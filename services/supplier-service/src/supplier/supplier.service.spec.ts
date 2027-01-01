import { isRastaError, runWithContext, type RequestContext } from '@rasta/nest-common';
import { SupplierRepository } from './supplier.repository';
import { orderEligibilitySchema, supplierDirectoryViewSchema } from './dto';
import { SupplierService, toStandingSnapshotPage } from './supplier.service';
import {
  aQualification,
  aSupplier,
  asOperatorOf,
  asOwner,
  asRole,
  asService,
  FakeEvents,
  FakePrisma,
  FakeRepository,
  PARTS_ENV,
  OTHER_ORG,
  SUPPLIER_ORG,
  type FakeSupplier,
} from './service-fakes';

/**
 * Registration and the two directory queries.
 *
 * The directory is the only place this service deliberately crosses a tenant
 * boundary, so the assertions that matter most here are about what a stranger
 * gets back rather than whether they get anything: the projection, and the fact
 * that a suspended supplier is filtered out in the query rather than in the page.
 */

function harness(seed: FakeSupplier[] = []) {
  const prisma = new FakePrisma();
  const repository = new FakeRepository();
  const events = new FakeEvents(prisma);
  for (const supplier of seed) repository.add(supplier);

  return {
    prisma,
    repository,
    service: new SupplierService(
      prisma.asPrismaService(),
      repository.asRepository(),
      events.asEventPublisher(),
      PARTS_ENV,
    ),
  };
}

async function codeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    if (isRastaError(error)) return error.code;
    return `NOT_A_PLATFORM_ERROR: ${String(error)}`;
  }
  return 'NO_ERROR';
}

const APPROVED = aQualification({
  state: 'APPROVED',
  decidedBy: 'USR_OPERATOR',
  decidedAt: new Date('2026-03-01T00:00:00.000Z'),
  decisionNote: 'Called the referee listed on the licence',
  evidence: [{ documentId: 'DOC_PRIVATE', label: 'Trade licence' }],
});

// ---------------------------------------------------------------------------

describe('registering', () => {
  it('takes the organization from the token, never from the body', async () => {
    const h = harness();

    const supplier = await asOwner(() =>
      h.service.register({ displayName: 'A workshop', capabilities: ['WORKSHOP_SERVICE'] }),
    );

    expect(supplier.organizationId).toBe(SUPPLIER_ORG);
    expect(supplier.registeredBy).toBe('USR_OWNER');
  });

  it('grants nothing — a new profile is qualified for nothing', async () => {
    const h = harness();

    const supplier = await asOwner(() =>
      h.service.register({
        displayName: 'A workshop',
        capabilities: ['WORKSHOP_SERVICE', 'GOODS_SUPPLY'],
      }),
    );

    expect(supplier.capabilities).toEqual(['GOODS_SUPPLY', 'WORKSHOP_SERVICE']);
    expect(supplier.qualifiedFor).toEqual([]);
    expect(supplier.qualifications).toEqual([]);
  });

  it('publishes SUPPLIER_REGISTERED in the same transaction', async () => {
    const h = harness();

    const supplier = await asOwner(() =>
      h.service.register({ displayName: 'A workshop', capabilities: ['WORKSHOP_SERVICE'] }),
    );

    expect(h.prisma.committed).toHaveLength(1);
    const event = h.prisma.committed[0];
    expect(event.eventName).toBe('SUPPLIER_REGISTERED');
    expect(event.aggregateId).toBe(supplier.id);
    // Claimed, not qualified — and the payload names the field that way.
    expect(event.payload.capabilities).toEqual(['WORKSHOP_SERVICE']);
    expect(event.payload).not.toHaveProperty('qualifiedFor');
  });

  it('answers 409 for a second profile, and publishes nothing', async () => {
    // A 409 rather than returning the existing row: quietly handing back a
    // profile somebody else in the organization created would hide that the
    // second registration did nothing.
    const h = harness();
    await asOwner(() =>
      h.service.register({ displayName: 'First', capabilities: ['WORKSHOP_SERVICE'] }),
    );
    h.prisma.committed.length = 0;

    expect(
      await codeOf(() =>
        asOwner(() =>
          h.service.register({ displayName: 'Second', capabilities: ['GOODS_SUPPLY'] }),
        ),
      ),
    ).toBe('ALREADY_EXISTS');
    expect(h.prisma.committed).toEqual([]);
  });

  it('refuses a platform operator registering a supplier', async () => {
    const h = harness();

    expect(
      await codeOf(() =>
        asOperatorOf(OTHER_ORG, () =>
          h.service.register({ displayName: 'A workshop', capabilities: ['WORKSHOP_SERVICE'] }),
        ),
      ),
    ).toBe('FORBIDDEN');
  });

  it('refuses a token that names no user', async () => {
    const h = harness();

    const withoutUser = () =>
      runWithContext(
        {
          requestId: 'req-1',
          correlationId: 'corr-1',
          organizationIds: [],
          authType: 'USER',
          roles: ['SUPPLIER'],
          organizationId: SUPPLIER_ORG,
          startedAt: 0,
        } as RequestContext,
        () => h.service.register({ displayName: 'A workshop', capabilities: ['GOODS_SUPPLY'] }),
      );

    expect(await codeOf(withoutUser)).toBe('FORBIDDEN');
  });
});

describe('reading one profile', () => {
  const seeded = () => harness([aSupplier({ qualifications: [APPROVED] })]);

  it('gives the owning organization the private record, without the reviewer note', async () => {
    // Codex review of PR 366, finding 1: the reviewer's note is the platform's
    // record, and the supplier reads the rejection reason written for it instead.
    const h = seeded();

    const supplier = await asOwner(() => h.service.get('SUP_1'));

    expect(supplier.qualifications[0].evidence[0].documentId).toBe('DOC_PRIVATE');
    expect(Object.keys(supplier.qualifications[0])).not.toContain('decisionNote');
    expect(JSON.stringify(supplier)).not.toContain('referee');
  });

  it.each([['ORGANIZATION_ADMIN'], ['WORKSHOP'], ['CONTRACTOR']])(
    'gives no reviewer note to the owning organization as %s either',
    async (role) => {
      const h = seeded();

      const supplier = await asOwner(() => h.service.get('SUP_1'), [role]);

      expect(JSON.stringify(supplier)).not.toContain('referee');
    },
  );

  it('gives a platform operator the private record and the note, in order to review it', async () => {
    const h = seeded();

    const supplier = await asOperatorOf(OTHER_ORG, () => h.service.get('SUP_1'));

    expect(supplier.id).toBe('SUP_1');
    expect(supplier.qualifications[0].decisionNote).toContain('referee');
  });

  it.each(['USR_OPERATOR', 'sub-operator'])(
    'hides only the note on the operator’s own submission (%s) after membership ends',
    async (submittedBy) => {
      const rejected = aQualification({
        id: 'QLF_REJECTED',
        state: 'REJECTED',
        submittedBy,
        decisionNote: 'Private assessment',
        rejectionReason: 'Replace the expired licence',
      });
      const h = harness([aSupplier({ qualifications: [rejected, APPROVED] })]);

      const detail = await asOperatorOf(OTHER_ORG, () => h.service.get('SUP_1'));

      expect(detail.qualifications[0]).toMatchObject({
        id: rejected.id,
        rejectionReason: rejected.rejectionReason,
      });
      expect(detail.qualifications[0]).not.toHaveProperty('decisionNote');
      expect(JSON.stringify(detail)).not.toContain(rejected.decisionNote);
      expect(detail.qualifications[1].decisionNote).toBe(APPROVED.decisionNote);

      const independent = await asRole(OTHER_ORG, ['SYSTEM_ADMIN'], () => h.service.get('SUP_1'));
      expect(independent.qualifications[0].decisionNote).toBe(rejected.decisionNote);
    },
  );

  it.each([
    ['acting for the union, a member of the supplier', 'UNION_ADMIN', OTHER_ORG, [SUPPLIER_ORG]],
    ['acting for the supplier itself', 'SYSTEM_ADMIN', SUPPLIER_ORG, []],
  ])(
    'gives no reviewer note to a platform operator %s',
    async (_label, role, organizationId, organizationIds) => {
      // The membership-set rule of assertNotDecidingOwnCase: the supplier's side
      // reading its own file, whichever role the person holds.
      const h = seeded();

      const supplier = await runWithContext(
        {
          requestId: 'req-1',
          correlationId: 'corr-1',
          organizationIds: [organizationId, ...organizationIds],
          authType: 'USER',
          roles: [role],
          organizationId,
          userId: 'USR_BOTH',
          platformUserId: true,
          subject: 'sub-both',
          startedAt: 0,
        } as RequestContext,
        () => h.service.get('SUP_1'),
      );

      expect(supplier.qualifications[0].evidence[0].documentId).toBe('DOC_PRIVATE');
      expect(Object.keys(supplier.qualifications[0])).not.toContain('decisionNote');
    },
  );

  it('answers 404 for another tenant', async () => {
    const h = seeded();

    expect(await codeOf(() => asRole(OTHER_ORG, ['SUPPLIER'], () => h.service.get('SUP_1')))).toBe(
      'NOT_FOUND',
    );
  });

  it('answers 404 for an id that does not exist, in the same shape', async () => {
    // So a stranger cannot tell "missing" from "not yours" by comparing the two.
    const h = seeded();

    expect(await codeOf(() => asOwner(() => h.service.get('SUP_NOPE')))).toBe('NOT_FOUND');
  });

  it('refuses the oversight role', async () => {
    const h = seeded();

    expect(
      await codeOf(() => asRole(SUPPLIER_ORG, ['AUDITOR'], () => h.service.get('SUP_1'))),
    ).toBe('FORBIDDEN');
  });
});

describe('the directory', () => {
  function seeded() {
    return harness([
      aSupplier({ id: 'SUP_1', organizationId: SUPPLIER_ORG, qualifications: [APPROVED] }),
      aSupplier({
        id: 'SUP_2',
        organizationId: 'ORG-SECOND',
        displayName: 'A goods supplier',
        capabilities: [{ capability: 'GOODS_SUPPLY' }],
        qualifications: [],
      }),
    ]);
  }

  it('lets a caller from another organization find a supplier', async () => {
    const h = seeded();

    const page = await asRole(OTHER_ORG, ['PROCUREMENT_USER'], () =>
      h.service.search({ limit: 25 }),
    );

    expect(page.items.map((item) => item.id).sort()).toEqual(['SUP_1', 'SUP_2']);
  });

  it('returns the catalogue-safe projection and nothing more', async () => {
    const h = seeded();

    const page = await asRole(OTHER_ORG, ['PROCUREMENT_USER'], () =>
      h.service.search({ limit: 25 }),
    );
    const serialised = JSON.stringify(page.items);

    expect(serialised).not.toContain('DOC_PRIVATE');
    expect(serialised).not.toContain('referee');
    expect(serialised).not.toContain('USR_OPERATOR');
    expect(serialised).not.toContain('QLF_1');
  });

  it('refuses a role with no reason to browse it', async () => {
    const h = seeded();

    expect(
      await codeOf(() => asRole(OTHER_ORG, ['DRIVER'], () => h.service.search({ limit: 25 }))),
    ).toBe('FORBIDDEN');
  });

  it('refuses the oversight role', async () => {
    const h = seeded();

    expect(
      await codeOf(() => asRole(OTHER_ORG, ['AUDITOR'], () => h.service.search({ limit: 25 }))),
    ).toBe('FORBIDDEN');
  });

  it('filters by claimed capability', async () => {
    const h = seeded();

    const page = await asOperatorOf(OTHER_ORG, () =>
      h.service.search({ capability: 'GOODS_SUPPLY', limit: 25 }),
    );

    expect(page.items.map((item) => item.id)).toEqual(['SUP_2']);
  });

  it('pages with a cursor rather than an offset', async () => {
    // The set grows, and an offset silently skips or duplicates rows when it
    // does (packages/contracts pagination).
    const h = seeded();

    const first = await asOperatorOf(OTHER_ORG, () => h.service.search({ limit: 1 }));
    expect(first.items).toHaveLength(1);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBe('SUP_1');

    const second = await asOperatorOf(OTHER_ORG, () =>
      h.service.search({ limit: 1, cursor: first.nextCursor as string }),
    );
    expect(second.items.map((item) => item.id)).toEqual(['SUP_2']);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeNull();
  });

  it('narrows to the asked organizations, still with the directory projection only', async () => {
    const h = seeded();

    const page = await asRole(OTHER_ORG, ['PROCUREMENT_USER'], () =>
      h.service.search({ organizationId: ['ORG-SECOND', 'ORG-NO-PROFILE'], limit: 25 }),
    );

    // An organization with no profile is absent, never invented.
    expect(page.items.map((item) => item.id)).toEqual(['SUP_2']);
    expect(page.hasMore).toBe(false);
    expect(JSON.stringify(page.items)).not.toContain('DOC_PRIVATE');
  });

  it('applies the same role gate when narrowed', async () => {
    const h = seeded();

    expect(
      await codeOf(() =>
        asRole(OTHER_ORG, ['DRIVER'], () =>
          h.service.search({ organizationId: [SUPPLIER_ORG], limit: 25 }),
        ),
      ),
    ).toBe('FORBIDDEN');
  });
});

describe('ListQualifiedFor', () => {
  function seeded(status: 'ACTIVE' | 'SUSPENDED' = 'ACTIVE') {
    return harness([aSupplier({ status, qualifications: [APPROVED] })]);
  }

  it('returns a supplier with a current approval', async () => {
    const h = seeded();

    const page = await asOperatorOf(OTHER_ORG, () =>
      h.service.listQualifiedFor({ capability: 'WORKSHOP_SERVICE', limit: 25 }),
    );

    expect(page.items.map((item) => item.id)).toEqual(['SUP_1']);
    expect(page.items[0].qualifiedFor).toEqual(['WORKSHOP_SERVICE']);
  });

  it('excludes a suspended supplier', async () => {
    // Filtered in the query, before pagination — filtering the page afterwards
    // would return short pages and, past the first, drop rows entirely.
    const h = seeded('SUSPENDED');

    const page = await asOperatorOf(OTHER_ORG, () =>
      h.service.listQualifiedFor({ capability: 'WORKSHOP_SERVICE', limit: 25 }),
    );

    expect(page.items).toEqual([]);
  });

  it('excludes a supplier whose submission is still awaiting a decision', async () => {
    const h = harness([aSupplier({ qualifications: [aQualification()] })]);

    const page = await asOperatorOf(OTHER_ORG, () =>
      h.service.listQualifiedFor({ capability: 'WORKSHOP_SERVICE', limit: 25 }),
    );

    expect(page.items).toEqual([]);
  });

  it('excludes a supplier that was rejected', async () => {
    const h = harness([
      aSupplier({
        qualifications: [
          aQualification({
            state: 'REJECTED',
            decidedBy: 'USR_OPERATOR',
            decidedAt: new Date('2026-03-01T00:00:00.000Z'),
          }),
        ],
      }),
    ]);

    const page = await asOperatorOf(OTHER_ORG, () =>
      h.service.listQualifiedFor({ capability: 'WORKSHOP_SERVICE', limit: 25 }),
    );

    expect(page.items).toEqual([]);
  });

  it('carries no private material to the caller', async () => {
    const h = seeded();

    const page = await asOperatorOf(OTHER_ORG, () =>
      h.service.listQualifiedFor({ capability: 'WORKSHOP_SERVICE', limit: 25 }),
    );

    expect(JSON.stringify(page.items)).not.toContain('DOC_PRIVATE');
  });
});

describe('the standing reads check their caller in the service too, not only in @AllowService', () => {
  it('requires a valid signed seller and marketplace identity before the order read', async () => {
    const { service } = harness();
    const read = () => service.orderEligibility();
    for (const seller of [undefined, 'not-an-organization']) {
      expect(await codeOf(() => asService('marketplace-service', read, seller))).toBe('FORBIDDEN');
    }
    expect(await codeOf(() => asService('procurement-service', read, 'ORG-SELLER'))).toBe(
      'FORBIDDEN',
    );
    expect(await codeOf(() => asRole('ORG-SELLER', ['PLATFORM_ADMIN'], read))).toBe('FORBIDDEN');
  });

  describe('direct order eligibility', () => {
    const organizationId = 'ORG-SELLER';
    const registeredAt = new Date('2026-01-01T00:00:00Z');
    const submittedAt = new Date('2026-01-02T00:00:00Z');
    const suspendedAt = new Date('2026-01-03T00:00:00Z');
    const now = new Date('2026-01-04T00:00:00Z');
    const future = new Date('2026-01-04T00:00:00.001Z');
    const approval = { submittedAt, decidedAt: now };
    const seller = { organizationId, registeredAt, qualifications: [approval], suspensions: [] };

    function harness() {
      const findFirst = jest.fn().mockResolvedValue(seller);
      const findMany = jest.fn();
      const findUnique = jest.fn();
      const clock = jest.fn().mockResolvedValue([{ now }]);
      const tx = { supplier: { findFirst, findMany, findUnique }, $queryRawUnsafe: clock };
      const transaction = jest.fn((read: (client: typeof tx) => Promise<unknown>) => read(tx));
      const prisma = new FakePrisma();
      const repository = new SupplierRepository({ client: { $transaction: transaction } } as never);
      const service = new SupplierService(
        prisma.asPrismaService(),
        repository,
        new FakeEvents(prisma).asEventPublisher(),
        PARTS_ENV,
      );
      const read = () =>
        asService('marketplace-service', () => service.orderEligibility(), organizationId);
      return { read, service, findFirst, findMany, findUnique, clock, transaction };
    }

    function candidate(id: string) {
      const organizationId = `ORG-${id}`;
      const claim = { capability: 'GOODS_SUPPLY', organizationId };
      return {
        ...seller,
        id,
        organizationId,
        displayName: 'Parts seller',
        status: 'ACTIVE',
        capabilities: [claim],
        qualifications: [{ ...claim, ...approval, state: 'APPROVED' }],
      };
    }

    it('counts only eligible goods sellers for the page, lookahead and next cursor', async () => {
      const { service, findMany, clock, transaction } = harness();
      const first = candidate('SUP_A');
      const second = candidate('SUP_B');
      const third = candidate('SUP_C');
      const episode = { organizationId: first.organizationId, suspendedAt, reinstatedAt: null };
      findMany
        .mockResolvedValueOnce([{ ...first, suspensions: [episode] }, second])
        .mockResolvedValueOnce([third])
        .mockResolvedValueOnce([third]);
      const page = await asOperatorOf(OTHER_ORG, () =>
        service.listQualifiedFor({ capability: 'GOODS_SUPPLY', limit: 1 }),
      );
      expect(page.items.map(({ id }) => id)).toEqual([second.id]);
      expect(page.hasMore).toBe(true);
      expect(page.nextCursor).toBe(second.id);
      expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
      expect(clock).toHaveBeenCalledTimes(1);
      const query = findMany.mock.calls[0][0];
      expect(query).toMatchObject({
        where: {
          status: 'ACTIVE',
          qualifications: {
            some: { state: 'APPROVED', capability: 'GOODS_SUPPLY', decidedAt: { lte: now } },
          },
        },
        take: 2,
        orderBy: { id: 'asc' },
      });
      expect(query.select.qualifications.select).toEqual({
        organizationId: true,
        capability: true,
        state: true,
        submittedAt: true,
        decidedAt: true,
      });
      expect(query.select.suspensions.select).toEqual({
        organizationId: true,
        suspendedAt: true,
        reinstatedAt: true,
      });
      expect(findMany.mock.calls[1][0].where.id).toEqual({ gt: second.id });
      const next = await asOperatorOf(OTHER_ORG, () =>
        service.search({ qualifiedFor: 'GOODS_SUPPLY', cursor: second.id, limit: 1 }),
      );
      expect(findMany.mock.calls[2][0].where.id).toEqual({ gt: second.id });
      expect(next.items.map(({ id }) => id)).toEqual([third.id]);
      expect(next).toMatchObject({ hasMore: false, nextCursor: null });
    });

    it('scans past a whole batch of invalid histories and ignores foreign suspensions', async () => {
      const { service, findMany } = harness();
      const first = candidate('SUP_A');
      const second = candidate('SUP_B');
      const third = candidate('SUP_C');
      const episode = { organizationId: second.organizationId, suspendedAt, reinstatedAt: now };
      findMany
        .mockResolvedValueOnce([
          { ...first, qualifications: [...first.qualifications, ...first.qualifications] },
          { ...second, suspensions: [episode, episode] },
        ])
        .mockResolvedValueOnce([{ ...third, suspensions: [{ ...episode, reinstatedAt: null }] }]);
      const page = await asOperatorOf(OTHER_ORG, () =>
        service.search({ qualifiedFor: 'GOODS_SUPPLY', limit: 1 }),
      );
      expect(findMany.mock.calls[0][0].where).not.toHaveProperty('suspensions');
      expect(findMany.mock.calls[1][0].where.id).toEqual({ gt: second.id });
      expect(page.items.map(({ id }) => id)).toEqual([third.id]);
      expect(page).toMatchObject({ hasMore: false, nextCursor: null });
    });

    it('keeps claims visible and restores the badge only for a valid reinstatement', async () => {
      const { service, findMany } = harness();
      const first = candidate('SUP_A');
      const episode = { organizationId: first.organizationId, suspendedAt, reason: 'PRIVATE' };
      const browse = () => asOperatorOf(OTHER_ORG, () => service.search({ limit: 1 }));
      for (const reinstatedAt of [null, future, submittedAt, now]) {
        findMany.mockResolvedValueOnce([{ ...first, suspensions: [{ ...episode, reinstatedAt }] }]);
        const [item] = (await browse()).items;
        expect(supplierDirectoryViewSchema.parse(item)).toEqual(item);
        expect(item.capabilities).toEqual(['GOODS_SUPPLY']);
        expect(item.qualifiedFor).toEqual(reinstatedAt === now ? ['GOODS_SUPPLY'] : []);
      }
    });

    it('cannot qualify a seller with a different organization’s approval', async () => {
      const { service, findMany } = harness();
      const first = candidate('SUP_A');
      findMany.mockResolvedValueOnce([
        { ...first, qualifications: candidate('SUP_B').qualifications },
      ]);
      const page = await asOperatorOf(OTHER_ORG, () =>
        service.search({
          qualifiedFor: 'GOODS_SUPPLY',
          organizationId: [first.organizationId],
          limit: 1,
        }),
      );
      expect(findMany.mock.calls[0][0].where).toMatchObject({
        organizationId: { in: [first.organizationId] },
        suspensions: {
          none: {
            organizationId: first.organizationId,
            OR: [{ reinstatedAt: null }, { reinstatedAt: { gt: now } }],
          },
        },
      });
      expect(page.items).toEqual([]);
    });

    it('uses only owner evidence for the private badge and excludes unrelated claims', async () => {
      const { service, findUnique } = harness();
      const owner = aSupplier();
      const goods = { ...APPROVED, capability: 'GOODS_SUPPLY', ...approval };
      const evidence = APPROVED.evidence.map((item) => ({ ...item, organizationId: OTHER_ORG }));
      findUnique.mockResolvedValueOnce({
        ...owner,
        capabilities: [{ organizationId: OTHER_ORG, capability: 'WORKSHOP_SERVICE' }],
        qualifications: [
          { ...goods, evidence },
          { ...goods, organizationId: OTHER_ORG, evidence },
        ],
        suspensions: [{ organizationId: OTHER_ORG, suspendedAt, reinstatedAt: null }],
      });
      const detail = await asOwner(() => service.get(owner.id));
      expect(detail.capabilities).toEqual([]);
      expect(detail.qualifiedFor).toEqual(['GOODS_SUPPLY']);
      expect(detail.qualifications).toHaveLength(1);
      expect(detail.qualifications[0]).toMatchObject({ current: true, evidence: [] });
      expect(detail.suspensions).toEqual([]);
    });

    it('surfaces an unavailable directory clock instead of reporting an empty page', async () => {
      const { service, clock, findMany } = harness();
      clock.mockResolvedValueOnce([]);
      await expect(
        asOperatorOf(OTHER_ORG, () =>
          service.listQualifiedFor({ capability: 'GOODS_SUPPLY', limit: 1 }),
        ),
      ).rejects.toThrow('did not return a timestamp');
      expect(findMany).not.toHaveBeenCalled();
    });

    it('propagates an unavailable next batch without returning a partial page', async () => {
      const { service, findMany } = harness();
      const first = candidate('SUP_A');
      findMany
        .mockResolvedValueOnce([first, { ...candidate('SUP_B'), qualifications: [] }])
        .mockRejectedValueOnce(new Error('read unavailable'));
      await expect(
        asOperatorOf(OTHER_ORG, () => service.search({ qualifiedFor: 'GOODS_SUPPLY', limit: 1 })),
      ).rejects.toThrow('read unavailable');
    });

    it('uses one database instant and only the signed active seller’s standing dates', async () => {
      const { read, findFirst, clock, transaction } = harness();
      expect(orderEligibilitySchema.parse(await read())).toEqual({
        organizationId,
        eligible: true,
      });
      expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
      expect(clock).toHaveBeenCalledTimes(1);
      expect(clock).toHaveBeenCalledWith('SELECT now() AS now');
      expect(findFirst).toHaveBeenCalledWith({
        where: { organizationId, status: 'ACTIVE' },
        select: {
          organizationId: true,
          registeredAt: true,
          qualifications: {
            where: { organizationId, state: 'APPROVED', capability: 'GOODS_SUPPLY' },
            select: { submittedAt: true, decidedAt: true },
          },
          suspensions: {
            where: { organizationId },
            orderBy: [{ suspendedAt: 'asc' }, { reinstatedAt: 'asc' }],
            select: { suspendedAt: true, reinstatedAt: true },
          },
        },
      });
    });

    it.each([
      ['missing seller', null],
      ['another tenant', { ...seller, organizationId: 'ORG-OTHER' }],
      ['no approved goods qualification', { ...seller, qualifications: [] }],
      ['duplicate approvals', { ...seller, qualifications: [approval, approval] }],
      ['undated approval', { ...seller, qualifications: [{ submittedAt, decidedAt: null }] }],
      ['future approval', { ...seller, qualifications: [{ submittedAt, decidedAt: future }] }],
      [
        'decision before submission',
        { ...seller, qualifications: [{ submittedAt, decidedAt: registeredAt }] },
      ],
      ['submission before registration', { ...seller, registeredAt: suspendedAt }],
      [
        'open suspension despite active status',
        { ...seller, suspensions: [{ suspendedAt, reinstatedAt: null }] },
      ],
      ['future reinstatement', { ...seller, suspensions: [{ suspendedAt, reinstatedAt: future }] }],
      [
        'future suspension',
        { ...seller, suspensions: [{ suspendedAt: future, reinstatedAt: future }] },
      ],
      [
        'reinstatement before suspension',
        { ...seller, suspensions: [{ suspendedAt, reinstatedAt: submittedAt }] },
      ],
      [
        'overlapping suspensions',
        {
          ...seller,
          suspensions: [
            { suspendedAt: submittedAt, reinstatedAt: now },
            { suspendedAt, reinstatedAt: now },
          ],
        },
      ],
    ])('denies %s', async (_reason, row) => {
      const { read, findFirst } = harness();
      findFirst.mockResolvedValueOnce(row);
      await expect(read()).resolves.toEqual({ organizationId, eligible: false });
    });

    it('accepts approval and reinstatement effective at the database instant', async () => {
      const { read, findFirst } = harness();
      findFirst.mockResolvedValueOnce({
        ...seller,
        suspensions: [
          { suspendedAt: submittedAt, reinstatedAt: suspendedAt },
          { suspendedAt, reinstatedAt: now },
        ],
      });
      await expect(read()).resolves.toEqual({ organizationId, eligible: true });
    });

    it('propagates clock and seller read failures without guessing standing', async () => {
      const { read, findFirst, clock } = harness();
      clock.mockResolvedValueOnce([]);
      await expect(read()).rejects.toThrow('SELECT now() did not return a timestamp');
      expect(findFirst).not.toHaveBeenCalled();
      findFirst.mockRejectedValueOnce(new Error('offline'));
      await expect(read()).rejects.toThrow('offline');
    });
  });

  it('projects only standing identifiers and instants and uses the last visible supplier as cursor', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const row = {
      id: 'SUP_1',
      organizationId: SUPPLIER_ORG,
      displayName: 'Private',
      qualifications: [{ decidedAt: now }],
      suspensions: [{ id: 'SUS_1', suspendedAt: now, reinstatedAt: null, reason: 'Private' }],
    };
    const next = { ...row, id: 'SUP_2', organizationId: OTHER_ORG };
    expect(toStandingSnapshotPage([row, next], 1, now)).toEqual({
      items: [
        {
          organizationId: SUPPLIER_ORG,
          contractingApprovedAt: now.toISOString(),
          suspensions: [
            { suspensionId: 'SUS_1', suspendedAt: now.toISOString(), reinstatedAt: null },
          ],
        },
      ],
      hasMore: true,
      nextCursor: row.id,
      snapshotAt: now.toISOString(),
    });
    expect(toStandingSnapshotPage([next], 1, now)).toMatchObject({
      hasMore: false,
      nextCursor: null,
    });
  });

  it('refuses procurement-service the paged snapshot, before anything is read', async () => {
    const h = harness();
    expect(
      await codeOf(() =>
        asService('procurement-service', () => h.service.standingSnapshot({ limit: 10 })),
      ),
    ).toBe('FORBIDDEN');
  });

  it('refuses a tenant-signed procurement-service token, and another service, on one organization', async () => {
    const h = harness();
    expect(
      await codeOf(() =>
        asService('procurement-service', () => h.service.standingOf(SUPPLIER_ORG), OTHER_ORG),
      ),
    ).toBe('FORBIDDEN');
    expect(
      await codeOf(() =>
        asService('marketplace-service', () => h.service.standingOf(SUPPLIER_ORG)),
      ),
    ).toBe('FORBIDDEN');
  });
});
