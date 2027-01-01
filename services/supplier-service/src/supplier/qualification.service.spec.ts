import { isRastaError, runWithContext, type RequestContext } from '@rasta/nest-common';
import type { PrismaService } from '../prisma/prisma.service';
import { QualificationService } from './qualification.service';
import { SupplierRepository } from './supplier.repository';
import {
  aQualification,
  aSupplier,
  asOperatorOf,
  asOwner,
  asRole,
  FakeEvents,
  FakePrisma,
  FakeRepository,
  PARTS_ENV,
  OTHER_ORG,
  SUPPLIER_ORG,
} from './service-fakes';

/**
 * Qualification submission and decision, at the service level.
 *
 * `access.spec.ts` proves the individual checks. This proves the service
 * **applies** them, in the right order, before anything is written — which is a
 * different claim, and the one that would actually break if somebody wired a
 * command to the wrong gate.
 *
 * It also proves the two properties that only exist at this level: that the
 * reviewer's private note never reaches the event payload, and that a lost race
 * publishes nothing.
 */

function harness(supplier = aSupplier()) {
  const prisma = new FakePrisma();
  const repository = new FakeRepository();
  const events = new FakeEvents(prisma);
  repository.add(supplier);

  return {
    prisma,
    repository,
    supplier,
    service: new QualificationService(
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

// ---------------------------------------------------------------------------

describe('submitting', () => {
  it('lets the supplier organization submit for itself', async () => {
    const h = harness();

    const submitted = await asOwner(() =>
      h.service.submit('SUP_1', {
        capability: 'WORKSHOP_SERVICE',
        evidence: [{ documentId: 'DOC_1', label: 'Trade licence' }],
      }),
    );

    expect(submitted.state).toBe('SUBMITTED');
    expect(submitted.current).toBe(false);
    expect(submitted.evidence[0].documentId).toBe('DOC_1');
  });

  it('publishes nothing — a submission is not a platform fact', async () => {
    // Publishing one would put an organization's in-progress application on a
    // topic every service on the platform reads.
    const h = harness();

    await asOwner(() =>
      h.service.submit('SUP_1', { capability: 'WORKSHOP_SERVICE', evidence: [] }),
    );

    expect(h.prisma.committed).toEqual([]);
  });

  it('refuses a submission from another organization with 404', async () => {
    const h = harness();

    expect(
      await codeOf(() =>
        asRole(OTHER_ORG, ['SUPPLIER'], () =>
          h.service.submit('SUP_1', { capability: 'WORKSHOP_SERVICE', evidence: [] }),
        ),
      ),
    ).toBe('NOT_FOUND');
  });

  it('refuses a platform operator submitting on the supplier behalf', async () => {
    // The submitter would be the person who approves it, and the self-approval
    // check further down would have nothing left to catch.
    const h = harness();

    expect(
      await codeOf(() =>
        asOperatorOf(OTHER_ORG, () =>
          h.service.submit('SUP_1', { capability: 'WORKSHOP_SERVICE', evidence: [] }),
        ),
      ),
    ).toBe('FORBIDDEN');
  });

  it('refuses a second submission while one awaits a decision', async () => {
    const h = harness(aSupplier({ qualifications: [aQualification()] }));

    expect(
      await codeOf(() =>
        asOwner(() => h.service.submit('SUP_1', { capability: 'WORKSHOP_SERVICE', evidence: [] })),
      ),
    ).toBe('BUSINESS_RULE_VIOLATION');
  });

  it.each(
    [
      [],
      ['DOC_FIRST'],
      ['DOC_FRESH', 'DOC_FIRST'],
      ['DOC_LATEST', 'DOC_FRESH'],
      [' DOC_FIRST ', 'DOC_FRESH'],
    ].map((ids) => ({ ids })),
  )('refuses a correction with $ids without writing it', async ({ ids }) => {
    const qualifications = ['DOC_FIRST', 'DOC_LATEST'].map((documentId, index) =>
      aQualification({
        id: `QLF_${index}`,
        state: 'REJECTED',
        evidence: [{ documentId, label: null }],
      }),
    );
    const h = harness(aSupplier({ qualifications }));

    await expect(
      asOwner(() =>
        h.service.submit('SUP_1', {
          capability: 'WORKSHOP_SERVICE',
          evidence: ids.map((documentId) => ({ documentId, label: 'New label' })),
        }),
      ),
    ).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
    expect(h.supplier.qualifications).toHaveLength(2);
    expect(h.prisma.committed).toEqual([]);
  });

  it('accepts fresh references even if another capability used them and keeps the decision pending', async () => {
    const h = harness(
      aSupplier({
        status: 'SUSPENDED',
        qualifications: [
          aQualification({ state: 'REJECTED' }),
          aQualification({
            id: 'QLF_2',
            state: 'REJECTED',
            capability: 'GOODS_SUPPLY',
            evidence: [{ documentId: 'DOC_GOODS', label: null }],
          }),
        ],
      }),
    );

    await expect(
      asOwner(() =>
        h.service.submit('SUP_1', {
          capability: 'WORKSHOP_SERVICE',
          evidence: [{ documentId: 'DOC_GOODS' }],
        }),
      ),
    ).resolves.toMatchObject({ state: 'SUBMITTED', current: false });
    expect(h.supplier.status).toBe('SUSPENDED');
  });

  it('refuses a submission for an unknown supplier with 404', async () => {
    const h = harness();

    expect(
      await codeOf(() =>
        asOwner(() => h.service.submit('SUP_NOPE', { capability: 'GOODS_SUPPLY', evidence: [] })),
      ),
    ).toBe('NOT_FOUND');
  });
});

describe('a supplier can never decide its own case', () => {
  it.each([
    ['approve', 'APPROVED', 'SUPPLIER_QUALIFIED'],
    ['reject', 'REJECTED', 'SUPPLIER_REJECTED'],
  ])(
    'blocks the former member who submitted from trying to %s, then records one independent decision',
    async (action, state, eventName) => {
      const h = harness();
      const submitted = await asOwner(() =>
        h.service.submit(h.supplier.id, { capability: 'WORKSHOP_SERVICE', evidence: [] }),
      );
      const decide = () =>
        action === 'approve'
          ? h.service.approve(h.supplier.id, submitted.id, { note: 'Private review' })
          : h.service.reject(h.supplier.id, submitted.id, { reason: 'Missing evidence' });
      const write = jest.spyOn(h.repository, 'recordDecision');
      const formerMember: RequestContext = {
        requestId: 'req-former',
        correlationId: 'corr-former',
        authType: 'USER',
        userId: submitted.submittedBy,
        platformUserId: true,
        subject: 'sub-owner',
        roles: ['UNION_ADMIN'],
        organizationId: OTHER_ORG,
        organizationIds: [OTHER_ORG],
        startedAt: 0,
      };

      expect(await codeOf(() => runWithContext(formerMember, decide))).toBe('FORBIDDEN');
      expect(
        await codeOf(() =>
          runWithContext(
            {
              ...formerMember,
              userId: 'sub-owner',
              platformUserId: false,
            },
            decide,
          ),
        ),
      ).toBe('FORBIDDEN');
      expect(write).not.toHaveBeenCalled();
      expect(h.supplier.qualifications[0]).toMatchObject({
        state: 'SUBMITTED',
        decidedBy: null,
        decidedAt: null,
        decidedCorrelationId: null,
        decisionNote: null,
        rejectionReason: null,
      });
      expect(h.prisma.committed).toEqual([]);

      const independent = () => asOperatorOf(OTHER_ORG, decide);
      expect((await independent()).state).toBe(state);
      expect(await codeOf(independent)).toBe('BUSINESS_RULE_VIOLATION');
      expect(write).toHaveBeenCalledTimes(1);
      expect(h.supplier.qualifications[0]).toMatchObject({
        state,
        submittedBy: submitted.submittedBy,
        decidedBy: 'USR_OPERATOR',
        decidedAt: h.prisma.transactionInstant,
        decidedCorrelationId: 'corr-1',
      });
      expect(h.prisma.committed).toMatchObject([
        { eventName, aggregateId: submitted.id, organizationId: SUPPLIER_ORG },
      ]);
      expect(JSON.stringify(h.prisma.committed)).not.toContain('sub-operator');
    },
  );

  it('recognizes a prior submission recorded under the reviewer’s token subject', async () => {
    const qualification = aQualification({ submittedBy: 'sub-operator' });
    const h = harness(aSupplier({ qualifications: [qualification] }));
    const write = jest.spyOn(h.repository, 'recordDecision');
    expect(
      await codeOf(() =>
        asOperatorOf(OTHER_ORG, () => h.service.approve(h.supplier.id, qualification.id, {})),
      ),
    ).toBe('FORBIDDEN');
    expect(write).not.toHaveBeenCalled();
    expect(qualification.state).toBe('SUBMITTED');
    expect(h.prisma.committed).toEqual([]);
  });

  it.each(['USR_OPERATOR', 'sub-operator'])(
    'leaves no decision when the stored submitter %s matches only at write time',
    async (submittedBy) => {
      const qualification = aQualification({ submittedBy });
      const h = harness(aSupplier({ qualifications: [qualification] }));
      jest.spyOn(h.repository, 'findQualification').mockResolvedValueOnce(aQualification());
      const write = jest.spyOn(h.repository, 'recordDecision');
      expect(
        await codeOf(() =>
          asOperatorOf(OTHER_ORG, () =>
            h.service.reject(h.supplier.id, qualification.id, { reason: 'Missing evidence' }),
          ),
        ),
      ).toBe('BUSINESS_RULE_VIOLATION');
      expect(write).toHaveBeenCalledTimes(1);
      expect(qualification).toEqual(aQualification({ submittedBy }));
      expect(h.prisma.committed).toEqual([]);
    },
  );

  it('refuses the supplier organization approving itself', async () => {
    const h = harness(aSupplier({ qualifications: [aQualification()] }));

    expect(await codeOf(() => asOwner(() => h.service.approve('SUP_1', 'QLF_1', {})))).toBe(
      'FORBIDDEN',
    );
  });

  it.each(['UNION_ADMIN', 'SYSTEM_ADMIN'])(
    'refuses a %s who belongs to the supplier organization',
    async (role) => {
      // The case only the row can catch. This person holds a real operator role
      // and really belongs to the supplier's organization, so every role check
      // they face passes.
      const h = harness(aSupplier({ qualifications: [aQualification()] }));

      expect(
        await codeOf(() =>
          asRole(SUPPLIER_ORG, [role], () => h.service.approve('SUP_1', 'QLF_1', {})),
        ),
      ).toBe('FORBIDDEN');
    },
  );

  it('writes nothing and publishes nothing when it refuses', async () => {
    const h = harness(aSupplier({ qualifications: [aQualification()] }));

    await codeOf(() => asOwner(() => h.service.approve('SUP_1', 'QLF_1', {})));

    expect(h.supplier.qualifications[0].state).toBe('SUBMITTED');
    expect(h.supplier.qualifications[0].decidedBy).toBeNull();
    expect(h.prisma.committed).toEqual([]);
  });

  it('refuses the supplier rejecting its own submission too', async () => {
    const h = harness(aSupplier({ qualifications: [aQualification()] }));

    expect(
      await codeOf(() =>
        asOwner(
          () => h.service.reject('SUP_1', 'QLF_1', { reason: 'A convenient refusal' }),
          ['ORGANIZATION_ADMIN'],
        ),
      ),
    ).toBe('FORBIDDEN');
  });
});

describe('approving', () => {
  it('records the decision and publishes SUPPLIER_QUALIFIED', async () => {
    const h = harness(aSupplier({ qualifications: [aQualification()] }));

    const approved = await asOperatorOf(OTHER_ORG, () =>
      h.service.approve('SUP_1', 'QLF_1', { note: 'Called the referee listed on the licence' }),
    );

    expect(approved.state).toBe('APPROVED');
    expect(approved.current).toBe(true);
    expect(approved.decidedBy).toBe('USR_OPERATOR');
    expect(approved.decidedAt).toBeTruthy();

    expect(h.prisma.committed).toHaveLength(1);
    const event = h.prisma.committed[0];
    expect(event.eventName).toBe('SUPPLIER_QUALIFIED');
    // The aggregate is the qualification; the stream is the supplier.
    expect(event.aggregateId).toBe('QLF_1');
    expect(event.payload.supplierId).toBe('SUP_1');
    expect(event.payload.qualifiedFor).toEqual(['WORKSHOP_SERVICE']);
  });

  it("never publishes the reviewer's private note", async () => {
    // It is written for the platform's own record, and a seven-day log every
    // service reads is not where it belongs.
    const h = harness(aSupplier({ qualifications: [aQualification()] }));

    await asOperatorOf(OTHER_ORG, () =>
      h.service.approve('SUP_1', 'QLF_1', { note: 'Called the referee listed on the licence' }),
    );

    expect(JSON.stringify(h.prisma.committed)).not.toContain('referee');
  });

  it('never publishes an evidence document identifier', async () => {
    const h = harness(
      aSupplier({
        qualifications: [
          aQualification({ evidence: [{ documentId: 'DOC_PRIVATE', label: 'Licence' }] }),
        ],
      }),
    );

    await asOperatorOf(OTHER_ORG, () => h.service.approve('SUP_1', 'QLF_1', {}));

    expect(JSON.stringify(h.prisma.committed)).not.toContain('DOC_PRIVATE');
  });

  it('refuses re-deciding a decided qualification, and publishes nothing', async () => {
    const h = harness(
      aSupplier({
        qualifications: [
          aQualification({
            state: 'REJECTED',
            decidedBy: 'USR_OPERATOR',
            decidedAt: new Date('2026-03-01T00:00:00.000Z'),
          }),
        ],
      }),
    );

    expect(
      await codeOf(() => asOperatorOf(OTHER_ORG, () => h.service.approve('SUP_1', 'QLF_1', {}))),
    ).toBe('BUSINESS_RULE_VIOLATION');
    expect(h.prisma.committed).toEqual([]);
  });

  it("refuses deciding a qualification through another supplier's id", async () => {
    // Otherwise a caller could slip past the self-judgement check by naming an
    // unrelated profile in the path while acting on this qualification.
    const h = harness(aSupplier({ qualifications: [aQualification()] }));
    h.repository.add(aSupplier({ id: 'SUP_2', organizationId: OTHER_ORG, qualifications: [] }));

    expect(
      await codeOf(() =>
        asRole('ORG-THIRD', ['UNION_ADMIN'], () => h.service.approve('SUP_2', 'QLF_1', {})),
      ),
    ).toBe('NOT_FOUND');
  });

  it('hides a qualification whose organization differs from the checked supplier', async () => {
    const qualification = aQualification({ organizationId: OTHER_ORG });
    const h = harness(aSupplier({ qualifications: [qualification] }));
    expect(
      await codeOf(() =>
        asRole('ORG-THIRD', ['UNION_ADMIN'], () =>
          h.service.approve(h.supplier.id, qualification.id, {}),
        ),
      ),
    ).toBe('NOT_FOUND');
    expect(qualification.state).toBe('SUBMITTED');
    expect(h.prisma.committed).toEqual([]);
  });

  it('publishes nothing when the decision loses its race', async () => {
    // `recordDecision` returns zero, the service throws inside the transaction,
    // and the event rolls back with it.
    const h = harness(aSupplier({ qualifications: [aQualification()] }));
    h.repository.raceOn = 'decision';

    expect(
      await codeOf(() => asOperatorOf(OTHER_ORG, () => h.service.approve('SUP_1', 'QLF_1', {}))),
    ).toBe('BUSINESS_RULE_VIOLATION');
    expect(h.prisma.committed).toEqual([]);
  });

  it('refuses a caller whose token names no user, and writes nothing', async () => {
    // Every mutation records an actor (AGENTS.md S-06) and the database refuses
    // a blank one, so a request that cannot name a human is refused here with an
    // explanation rather than at the constraint with a driver error.
    const h = harness(aSupplier({ qualifications: [aQualification()] }));

    const withoutUser = () =>
      runWithContext(
        {
          requestId: 'req-1',
          correlationId: 'corr-1',
          organizationIds: [],
          authType: 'USER',
          roles: ['UNION_ADMIN'],
          organizationId: OTHER_ORG,
          startedAt: 0,
        } as RequestContext,
        () => h.service.approve('SUP_1', 'QLF_1', {}),
      );

    expect(await codeOf(withoutUser)).toBe('FORBIDDEN');
    expect(h.supplier.qualifications[0].state).toBe('SUBMITTED');
    expect(h.prisma.committed).toEqual([]);
  });
});

describe('rejecting', () => {
  it('publishes the stated reason so the supplier can act on it', async () => {
    const h = harness(aSupplier({ qualifications: [aQualification()] }));

    const rejected = await asOperatorOf(OTHER_ORG, () =>
      h.service.reject('SUP_1', 'QLF_1', {
        reason: 'The submission named no capability evidence',
        note: 'Third attempt from this organization',
      }),
    );

    expect(rejected.state).toBe('REJECTED');
    expect(rejected.current).toBe(false);

    const event = h.prisma.committed[0];
    expect(event.eventName).toBe('SUPPLIER_REJECTED');
    expect(event.payload.reason).toBe('The submission named no capability evidence');
    expect(event.payload.rejectedFor).toEqual(['WORKSHOP_SERVICE']);
    // The private note is not the published reason.
    expect(JSON.stringify(event)).not.toContain('Third attempt');
  });

  it('records the stated reason on the qualification, where the supplier reads it', async () => {
    // Codex review of PR 366, finding 4: the event is a seven-day log, the row
    // is the supplier's record of why.
    const h = harness(aSupplier({ qualifications: [aQualification()] }));

    const rejected = await asOperatorOf(OTHER_ORG, () =>
      h.service.reject('SUP_1', 'QLF_1', {
        reason: 'The submission named no capability evidence',
        note: 'Third attempt from this organization',
      }),
    );

    expect(rejected.rejectionReason).toBe('The submission named no capability evidence');
    expect(h.supplier.qualifications[0].rejectionReason).toBe(
      'The submission named no capability evidence',
    );
    // The answer goes to the deciding reviewer, who reads the note too.
    expect(rejected.decisionNote).toBe('Third attempt from this organization');
  });

  it('records no rejection reason on an approval', async () => {
    const h = harness(aSupplier({ qualifications: [aQualification()] }));

    const approved = await asOperatorOf(OTHER_ORG, () =>
      h.service.approve('SUP_1', 'QLF_1', { note: 'Checked against the registry' }),
    );

    expect(approved.rejectionReason).toBeNull();
    expect(h.supplier.qualifications[0].rejectionReason).toBeNull();
  });
});

describe('the review queue', () => {
  const reviewer: RequestContext = {
    requestId: 'req-review',
    correlationId: 'corr-review',
    authType: 'USER',
    userId: 'USR_OPERATOR',
    platformUserId: true,
    subject: 'sub-operator',
    roles: ['UNION_ADMIN'],
    organizationId: 'ORG_SELECTED',
    organizationIds: ['ORG_SECONDARY'],
    startedAt: 0,
  };

  function queueService(findMany: jest.Mock): QualificationService {
    const prisma = new FakePrisma();
    const repository = new SupplierRepository({
      client: { qualification: { findMany } },
    } as unknown as PrismaService);
    return new QualificationService(
      prisma.asPrismaService(),
      repository,
      new FakeEvents(prisma).asEventPublisher(),
      PARTS_ENV,
    );
  }

  it.each(['USR_OPERATOR', 'sub-operator'])(
    'keeps the former member’s submission (%s) in the unfiltered queue without its note',
    async (submittedBy) => {
      const supplier = aSupplier();
      const rejected = aQualification({
        state: 'REJECTED',
        submittedBy,
        decisionNote: 'Private assessment',
        rejectionReason: 'Replace the expired licence',
      });
      const other = aQualification({
        id: 'QLF_2',
        state: 'REJECTED',
        decisionNote: 'Independent assessment',
      });
      const findMany = jest.fn().mockResolvedValue([
        { ...rejected, supplier },
        { ...other, supplier },
      ]);
      const service = queueService(findMany);
      const query = { state: 'REJECTED', limit: 25 } as const;

      const page = await runWithContext(reviewer, () => service.reviewQueue(query));

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { state: 'REJECTED' } }),
      );
      expect(page.items).toMatchObject([
        { id: rejected.id, rejectionReason: rejected.rejectionReason },
        { id: other.id, decisionNote: other.decisionNote },
      ]);
      expect(page.items[0]).not.toHaveProperty('decisionNote');
      expect(JSON.stringify(page)).not.toContain(rejected.decisionNote);

      const independent = await asRole(OTHER_ORG, ['SYSTEM_ADMIN'], () =>
        service.reviewQueue(query),
      );
      expect(independent.items[0].decisionNote).toBe(rejected.decisionNote);
    },
  );

  it('keeps the reason but withholds the note when a platform submitter returns with only a subject', async () => {
    const rejected = aQualification({
      state: 'REJECTED',
      submittedBy: 'USR_OPERATOR',
      decisionNote: 'Private assessment',
      rejectionReason: 'Replace the expired licence',
    });
    const service = queueService(
      jest.fn().mockResolvedValue([{ ...rejected, supplier: aSupplier() }]),
    );

    const page = await runWithContext(
      { ...reviewer, userId: 'sub-operator', platformUserId: false },
      () => service.reviewQueue({ state: 'REJECTED', limit: 25 }),
    );

    expect(page.items[0]).toMatchObject({
      id: rejected.id,
      rejectionReason: rejected.rejectionReason,
    });
    expect(page.items[0]).not.toHaveProperty('decisionNote');
  });

  it('skips a full page of conflicts before the lookahead and continues from the last eligible row', async () => {
    const row = (id: string, organizationId: string, submittedBy = 'USR_OTHER') => {
      const supplier = aSupplier({ id: `SUP_${id}`, organizationId });
      return {
        ...aQualification({ id, supplierId: supplier.id, organizationId, submittedBy }),
        supplier,
      };
    };
    const rows = [
      row('QLF_1', 'ORG_SELECTED'),
      row('QLF_2', 'ORG_SECONDARY'),
      row('QLF_3', 'ORG_3', 'USR_OPERATOR'),
      row('QLF_4', 'ORG_4', 'sub-operator'),
      row('QLF_5', 'ORG_5'),
      row('QLF_6', 'ORG_6'),
      row('QLF_7', 'ORG_7', 'USR_OPERATOR'),
      row('QLF_8', 'ORG_8'),
      row('QLF_9', 'ORG_9', 'sub-operator'),
    ];
    // Exercise the service and repository together. Only the driver is in memory.
    type Exclusion = { notIn: string[] };
    type Where = {
      id?: { gt: string };
      organizationId?: Exclusion;
      supplier?: { organizationId: Exclusion };
      submittedBy?: Exclusion;
    };
    const findMany = jest.fn(({ where, take }: { where: Where; take: number }) =>
      rows
        .filter(
          (item) =>
            (!where.id || item.id > where.id.gt) &&
            !where.organizationId?.notIn.includes(item.organizationId) &&
            !where.supplier?.organizationId.notIn.includes(item.supplier.organizationId) &&
            !where.submittedBy?.notIn.includes(item.submittedBy),
        )
        .slice(0, take),
    );
    const service = queueService(findMany);
    const query = {
      state: 'SUBMITTED',
      actionable: 'true',
      capability: 'WORKSHOP_SERVICE',
      limit: 2,
    } as const;
    const first = await runWithContext(reviewer, () => service.reviewQueue(query));
    expect(first).toMatchObject({
      items: [{ id: 'QLF_5' }, { id: 'QLF_6' }],
      hasMore: true,
      nextCursor: 'QLF_6',
    });
    const excluded = { notIn: ['ORG_SECONDARY', 'ORG_SELECTED'] };
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          state: query.state,
          capability: query.capability,
          organizationId: excluded,
          supplier: { organizationId: excluded },
          submittedBy: { notIn: ['USR_OPERATOR', 'sub-operator'] },
        },
        take: 3,
        orderBy: { id: 'asc' },
      }),
    );
    const last = await runWithContext(reviewer, () =>
      service.reviewQueue({ ...query, cursor: 'QLF_6' }),
    );
    expect(last).toMatchObject({ items: [{ id: 'QLF_8' }], hasMore: false, nextCursor: null });
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('requires a platform identity for actionable work', async () => {
    const h = harness();
    expect(
      await codeOf(() =>
        runWithContext({ ...reviewer, platformUserId: false }, () =>
          h.service.reviewQueue({ state: 'SUBMITTED', actionable: 'true', limit: 2 }),
        ),
      ),
    ).toBe('FORBIDDEN');
  });

  it('is refused to a supplier-side caller', async () => {
    const h = harness();

    expect(
      await codeOf(() => asOwner(() => h.service.reviewQueue({ state: 'SUBMITTED', limit: 25 }))),
    ).toBe('FORBIDDEN');
  });

  it('is refused to the oversight role', async () => {
    const h = harness();

    expect(
      await codeOf(() =>
        asRole(OTHER_ORG, ['AUDITOR'], () =>
          h.service.reviewQueue({ state: 'SUBMITTED', limit: 25 }),
        ),
      ),
    ).toBe('FORBIDDEN');
  });
});
