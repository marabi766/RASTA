import { isRastaError, runWithContext, type RequestContext } from '@rasta/nest-common';
import type { Logger } from '@rasta/logging';
import { AuditQueryService } from './audit.query.service';
import { AuditRepository, type AuditReadScope, type AuditSearchFilters } from './audit.repository';
import type { PrismaService } from '../prisma/prisma.service';
import { decodeAuditCursor, encodeAuditCursor } from './audit.cursor';
import type { AuditEventQuery, AuditEventDetailQuery } from './audit.query.dto';
import type { AuditEventRow } from './audit.view';
import { AuditEventQueryPipe } from './audit.query.pipes';
import type { AuditEnv } from '../config/env';

/**
 * The read model, asserted where its authorization decision is actually taken.
 *
 * Three properties are under test and each one is the answer to a specific way
 * a query API leaks:
 *
 *   **Scope comes from the token.** `organizationId` in the query string is a
 *   request to narrow or to target, never a grant (ADR-053 § 10, defect D-2).
 *
 *   **A subtree is proved, never assumed.** The projection can only *extend*
 *   authority beyond the token's own organization, and it extends nothing it
 *   cannot prove — so a stale, missing or broken relation produces a missing
 *   result, never an extra one.
 *
 *   **The repository is never reached by a request that should not run.** A
 *   refused caller and an invalid window both cost zero queries, which is what
 *   makes the mandatory window a denial-of-service control rather than a
 *   formality.
 */

const UNION = 'ORG-UNION';
const CHILD = 'ORG-CHILD';
const SIBLING = 'ORG-SIBLING';

const FROM = new Date('2026-08-01T00:00:00.000Z');
const TO = new Date('2026-08-31T00:00:00.000Z');

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as unknown as Logger;

function context(overrides: Partial<RequestContext>): RequestContext {
  return {
    requestId: 'req-1',
    correlationId: 'corr-1',
    authType: 'USER',
    roles: [],
    startedAt: 0,
    ...overrides,
  } as RequestContext;
}

const as = <T>(overrides: Partial<RequestContext>, fn: () => Promise<T>): Promise<T> =>
  runWithContext(context(overrides), fn);

function auditRow(overrides: Partial<AuditEventRow> = {}): AuditEventRow {
  return {
    id: '01JAUDIT0000000000000001',
    occurredAt: new Date('2026-08-15T12:00:00.000Z'),
    recordedAt: new Date('2026-08-15T12:00:01.000Z'),
    actorType: 'USER',
    actorId: 'USR-1',
    actorRoles: [],
    organizationId: CHILD,
    action: 'asset.decommissioned',
    resourceType: 'Asset',
    resourceId: 'AST-1',
    outcome: 'SUCCESS',
    errorCode: null,
    reason: null,
    changes: null,
    occurrenceCount: 1,
    sourceService: 'asset-service',
    sourceServiceVersion: '1.0.0',
    sourceEventId: '01JEVENT0000000000000001',
    sourceEventName: 'ASSET_DECOMMISSIONED',
    sourceTopic: 'rasta.asset.v1',
    sourceIp: null,
    sourceUserAgent: null,
    correlationId: 'corr-1',
    causationId: null,
    traceparent: null,
    sourceStreamSeq: null,
    sequenceNo: 42n,
    // Selected on every read since AUD-003, and what `integrity` is derived
    // from. Stated on the fixture so these rows have the shape the repository
    // actually returns.
    recordHash: new Uint8Array(32).fill(0x2a),
    previousHash: null,
    // Selected since AUD-003 correction.
    correctionOf: null,
    ...overrides,
  };
}

interface RepositoryStub {
  readonly searchCalls: { scope: AuditReadScope; filters: AuditSearchFilters }[];
  readonly detailCalls: { scope: AuditReadScope; id: string }[];
  readonly subtreeCalls: { root: string; target: string }[];
  repository: AuditRepository;
}

function stubRepository(options: {
  rows?: AuditEventRow[];
  hasMore?: boolean;
  detail?: AuditEventRow | null;
  descendants?: readonly string[];
  subtreeThrows?: boolean;
}): RepositoryStub {
  const searchCalls: { scope: AuditReadScope; filters: AuditSearchFilters }[] = [];
  const detailCalls: { scope: AuditReadScope; id: string }[] = [];
  const subtreeCalls: { root: string; target: string }[] = [];

  const repository = {
    search: async (scope: AuditReadScope, filters: AuditSearchFilters) => {
      searchCalls.push({ scope, filters });
      return { rows: options.rows ?? [], hasMore: options.hasMore ?? false };
    },
    findById: async (scope: AuditReadScope, id: string) => {
      detailCalls.push({ scope, id });
      return options.detail ?? null;
    },
    // AUD-003 correction: no corrections unless a test says otherwise.
    findCorrectionIds: async () => new Map<string, string[]>(),
    isWithinProjectedSubtree: async (root: string, target: string) => {
      subtreeCalls.push({ root, target });
      if (options.subtreeThrows) throw new Error('projection unavailable');
      return (options.descendants ?? []).includes(target);
    },
  } as unknown as AuditRepository;

  return { searchCalls, detailCalls, subtreeCalls, repository };
}

/**
 * A repository that fails the test if it is touched at all.
 *
 * The positive assertion for "nothing runs before the decision": a refusal that
 * had already issued a query would still answer 403, and no status-code
 * assertion anywhere could tell the difference.
 */
const forbiddenRepository = new Proxy({} as AuditRepository, {
  get(_target, property) {
    return () => {
      throw new Error(`the repository was reached: ${String(property)}`);
    };
  },
});

const query = (overrides: Partial<AuditEventQuery> = {}): AuditEventQuery => ({
  from: FROM,
  to: TO,
  limit: 25,
  ...overrides,
});

const detailQuery = (overrides: Partial<AuditEventDetailQuery> = {}): AuditEventDetailQuery => ({
  from: FROM,
  to: TO,
  ...overrides,
});

async function codeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    if (isRastaError(error)) return error.code;
    return `NOT_A_PLATFORM_ERROR: ${String(error)}`;
  }
  return 'NO_ERROR';
}

describe('repository results at the audit read boundary', () => {
  // Exercise the real scope resolution, repository, cursor and error paths.
  // Only Prisma is simulated, deliberately returning rows its WHERE should exclude.
  const findMany = jest.fn();
  const findFirst = jest.fn();
  const client = { auditEvent: { findMany, findFirst } };
  const repository = new AuditRepository({ client } as unknown as PrismaService);
  const service = new AuditQueryService(repository, silentLogger);
  const own = auditRow({ organizationId: UNION });
  const other = auditRow({ id: '01JAUDIT0000000000000002', organizationId: SIBLING });
  const platform = auditRow({ id: '01JAUDIT0000000000000003', organizationId: null });
  const admin = { roles: ['SYSTEM_ADMIN'] };
  const missing = { code: 'NOT_FOUND', status: 404, message: 'AuditEvent not found' };

  beforeEach(() => {
    findMany.mockReset().mockResolvedValue([]); // No corrections.
    findFirst.mockReset().mockResolvedValue(null);
  });

  describe.each([
    {
      reader: 'organization',
      claims: { roles: ['UNION_ADMIN'], organizationId: UNION },
      target: undefined,
    },
    { reader: 'narrowed platform', claims: admin, target: UNION },
  ])('$reader', ({ claims, target }) => {
    it.each([
      ['foreign item', [other, own]],
      ['platform item', [platform, own]],
      ['foreign lookahead', [own, other]],
      ['platform lookahead', [own, platform]],
    ] as const)('rejects the entire page before cursor creation for a %s', async (_, rows) => {
      findMany.mockResolvedValueOnce(rows);
      await expect(
        as(claims, () => service.search(query({ organizationId: target, limit: 1 }))),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', status: 500, clientSafe: false });
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ organizationId: UNION }),
          take: 2,
        }),
      );
    });

    it.each([
      ['absent', null],
      ['foreign', { ...own, organizationId: SIBLING }],
      ['platform', { ...own, organizationId: null }],
      ['wrong id', { ...own, id: other.id }],
    ] as const)('returns the same 404 for a detail that is %s', async (_, row) => {
      findFirst.mockResolvedValueOnce(row);
      await expect(
        as(claims, () => service.findOne(own.id, detailQuery({ organizationId: target }))),
      ).rejects.toMatchObject(missing);
      expect(findMany).not.toHaveBeenCalled();
      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: own.id, organizationId: UNION }),
        }),
      );
    });

    it('keeps only the selected organization’s corrections on detail reads', async () => {
      findFirst.mockResolvedValueOnce(own);
      findMany.mockResolvedValueOnce([
        { organizationId: SIBLING, correctionOf: own.id, id: 'foreign' },
        { organizationId: UNION, correctionOf: own.id, id: 'first' },
        { organizationId: null, correctionOf: own.id, id: 'platform' },
        { organizationId: UNION, correctionOf: own.id, id: 'second' },
      ]);
      const view = await as(claims, () =>
        service.findOne(own.id, detailQuery({ organizationId: target })),
      );
      expect(view.correctedBy).toEqual(['first', 'second']);
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ organizationId: UNION, correctionOf: { in: [own.id] } }),
        }),
      );
    });

    it('keeps matching items, the cursor and the requested detail', async () => {
      const newest = { ...own, id: other.id };
      findMany.mockResolvedValueOnce([newest, own]);
      const page = await as(claims, () =>
        service.search(query({ organizationId: target, limit: 1 })),
      );
      expect(page.items.map((item) => item.id)).toEqual([newest.id]);
      expect(page.hasMore).toBe(true);
      expect(page.nextCursor).toBe(
        encodeAuditCursor({ occurredAt: newest.occurredAt, id: newest.id }),
      );
      findFirst.mockResolvedValueOnce(own);
      await expect(
        as(claims, () => service.findOne(own.id, detailQuery({ organizationId: target }))),
      ).resolves.toMatchObject({ id: own.id, organizationId: UNION });
    });
  });

  it('allows unrestricted platform reads across organizations and of platform events', async () => {
    findMany.mockResolvedValueOnce([platform, other, own]);
    const page = await as(admin, () => service.search(query()));
    expect(page.items.map((item) => item.organizationId)).toEqual([null, SIBLING, UNION]);
    expect(page.nextCursor).toBeNull();
    for (const { id, organizationId } of [platform, other]) {
      findFirst.mockResolvedValueOnce(auditRow({ id, organizationId }));
      await expect(as(admin, () => service.findOne(id, detailQuery()))).resolves.toMatchObject({
        id,
        organizationId,
      });
    }
  });

  it('links ordered corrections by organization and id across a mixed platform page', async () => {
    const shared = own.id;
    const oldest = { ...other, id: shared, occurredAt: FROM };
    const global = { ...platform, id: shared, occurredAt: TO };
    const second = { ...own, id: other.id, occurredAt: new Date('2026-08-02T00:00:00Z') };
    findMany.mockResolvedValueOnce([global, own, second, oldest]).mockResolvedValueOnce([
      { organizationId: UNION, correctionOf: shared, id: 'u2' },
      { organizationId: null, correctionOf: shared, id: 'p2' },
      { organizationId: SIBLING, correctionOf: shared, id: 's2' },
      { organizationId: UNION, correctionOf: second.id, id: 'second-only' },
      { organizationId: null, correctionOf: second.id, id: 'unrequested-pair' },
      { organizationId: SIBLING, correctionOf: shared, id: 's1' },
      { organizationId: UNION, correctionOf: shared, id: 'u1' },
      { organizationId: null, correctionOf: shared, id: 'p1' },
    ]);

    const page = await as(admin, () => service.search(query()));
    expect(page.items.map((item) => item.correctedBy)).toEqual([
      ['p2', 'p1'],
      ['u2', 'u1'],
      ['second-only'],
      ['s2', 's1'],
    ]);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany).toHaveBeenNthCalledWith(2, {
      where: {
        occurredAt: { gte: FROM },
        OR: [
          { organizationId: null, correctionOf: { in: [shared] } },
          { organizationId: UNION, correctionOf: { in: [shared, second.id] } },
          { organizationId: SIBLING, correctionOf: { in: [shared] } },
        ],
      },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      select: { id: true, organizationId: true, correctionOf: true },
    });
  });

  it('requires an explicit organization for platform-wide lookups and ignores unrequested pairs', async () => {
    findMany.mockResolvedValueOnce([
      { organizationId: SIBLING, correctionOf: own.id, id: 'foreign' },
      { organizationId: UNION, correctionOf: own.id, id: 'local' },
    ]);
    const links = await repository.findCorrectionIds({ kind: 'PLATFORM' }, [own]);
    expect(links.get(own.id)).toBeUndefined();
    expect(links.get(own.id, SIBLING)).toBeUndefined();
    expect(links.get(own.id, UNION)).toEqual(['local']);
  });

  it('refuses out-of-scope targets before querying for corrections', async () => {
    for (const target of [other, platform]) {
      await expect(
        repository.findCorrectionIds({ kind: 'ORGANIZATION', organizationId: UNION }, [
          own,
          target,
        ]),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', clientSafe: false });
    }
    expect(findMany).not.toHaveBeenCalled();
  });

  it('limits platform detail links to the returned event’s null organization', async () => {
    findFirst.mockResolvedValueOnce(platform);
    findMany.mockResolvedValueOnce([
      { organizationId: UNION, correctionOf: platform.id, id: 'foreign' },
      { organizationId: null, correctionOf: platform.id, id: 'platform' },
    ]);
    const view = await as(admin, () => service.findOne(platform.id, detailQuery()));
    expect(view.correctedBy).toEqual(['platform']);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ organizationId: null }) }),
    );
  });

  it('still requires the exact detail id for an unrestricted platform read', async () => {
    findFirst.mockResolvedValueOnce(platform);
    await expect(as(admin, () => service.findOne(own.id, detailQuery()))).rejects.toMatchObject(
      missing,
    );
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe('SYSTEM_ADMIN scope', () => {
  it('queries every tenant when it names no organization', async () => {
    const stub = stubRepository({});
    const service = new AuditQueryService(stub.repository, silentLogger);

    await as({ roles: ['SYSTEM_ADMIN'] }, () => service.search(query()));

    expect(stub.searchCalls[0]?.scope).toEqual({ kind: 'PLATFORM', organizationId: undefined });
  });

  it('narrows to exactly the organization it names', async () => {
    const stub = stubRepository({});
    const service = new AuditQueryService(stub.repository, silentLogger);

    await as({ roles: ['SYSTEM_ADMIN'] }, () => service.search(query({ organizationId: SIBLING })));

    expect(stub.searchCalls[0]?.scope).toEqual({ kind: 'PLATFORM', organizationId: SIBLING });
  });

  it('consults no projection at all', async () => {
    // Platform authority has no root, so there is no subtree to prove. A
    // projection lookup here would make a cross-tenant read depend on a replica.
    const stub = stubRepository({ descendants: [] });
    const service = new AuditQueryService(stub.repository, silentLogger);

    await as({ roles: ['SYSTEM_ADMIN'] }, () => service.search(query({ organizationId: SIBLING })));

    expect(stub.subtreeCalls).toHaveLength(0);
  });
});

describe('UNION_ADMIN scope', () => {
  it('defaults to its own organization when it names none', async () => {
    // The narrow reading that satisfies both ADR-053 § 10 ("its own
    // organization and its subtree") and § 6.4 of the implementation plan (a
    // search *without* `organizationId` succeeds and contains no other
    // tenant's rows). Widening a silent default is how a convenience becomes a
    // disclosure.
    const stub = stubRepository({ descendants: [CHILD] });
    const service = new AuditQueryService(stub.repository, silentLogger);

    await as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () => service.search(query()));

    expect(stub.searchCalls[0]?.scope).toEqual({ kind: 'ORGANIZATION', organizationId: UNION });
    expect(stub.subtreeCalls).toHaveLength(0);
  });

  it('answers its own organization from the token, not from the projection', async () => {
    // The fail-closed hinge: a caller's authority over their own organization
    // must not evaporate because an event for it has not been consumed yet.
    const stub = stubRepository({ descendants: [] });
    const service = new AuditQueryService(stub.repository, silentLogger);

    await as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
      service.search(query({ organizationId: UNION })),
    );

    expect(stub.searchCalls[0]?.scope).toEqual({ kind: 'ORGANIZATION', organizationId: UNION });
    expect(stub.subtreeCalls).toHaveLength(0);
  });

  it('reaches a child the projection proves is beneath it', async () => {
    const stub = stubRepository({ descendants: [CHILD] });
    const service = new AuditQueryService(stub.repository, silentLogger);

    await as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
      service.search(query({ organizationId: CHILD })),
    );

    expect(stub.subtreeCalls).toEqual([{ root: UNION, target: CHILD }]);
    expect(stub.searchCalls[0]?.scope).toEqual({ kind: 'ORGANIZATION', organizationId: CHILD });
  });

  it('refuses a sibling, and issues no query for it', async () => {
    const stub = stubRepository({ descendants: [CHILD] });
    const service = new AuditQueryService(stub.repository, silentLogger);

    const code = await codeOf(() =>
      as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
        service.search(query({ organizationId: SIBLING })),
      ),
    );

    expect(code).toBe('FORBIDDEN');
    expect(stub.searchCalls).toHaveLength(0);
  });

  it('refuses an organization the projection has never heard of', async () => {
    // A missing projection is a refusal, never a wider answer. This is the
    // stale-replica property ADR-053 § 10 states, asserted from the direction
    // that would be a disclosure if it were wrong.
    const stub = stubRepository({ descendants: [] });
    const service = new AuditQueryService(stub.repository, silentLogger);

    expect(
      await codeOf(() =>
        as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
          service.search(query({ organizationId: 'ORG-NEVER-SEEN' })),
        ),
      ),
    ).toBe('FORBIDDEN');
    expect(stub.searchCalls).toHaveLength(0);
  });

  it('refuses every out-of-subtree target with the same error', async () => {
    // A sibling, a stranger and one that moved out must be indistinguishable.
    // Telling them apart lets a caller map the hierarchy by probing.
    const stub = stubRepository({ descendants: [CHILD] });
    const service = new AuditQueryService(stub.repository, silentLogger);

    const messages: string[] = [];
    for (const target of [SIBLING, 'ORG-STRANGER', 'ORG-MOVED-OUT']) {
      try {
        await as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
          service.search(query({ organizationId: target })),
        );
      } catch (error) {
        messages.push((error as Error).message);
      }
    }

    expect(messages).toHaveLength(3);
    expect(new Set(messages).size).toBe(1);
    expect(messages[0]).not.toContain(SIBLING);
  });

  it('never produces a scope that could match a null-tenant row', async () => {
    // The specific mistake ADR-053 § 10 names: `organizationId = $1 OR
    // organizationId IS NULL`. A subtree caller always resolves to exactly one
    // organization, so there is no shape here that could admit one.
    const stub = stubRepository({ descendants: [CHILD] });
    const service = new AuditQueryService(stub.repository, silentLogger);

    for (const requested of [undefined, UNION, CHILD]) {
      await as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
        service.search(query({ organizationId: requested })),
      );
    }

    for (const call of stub.searchCalls) {
      expect(call.scope.kind).toBe('ORGANIZATION');
      expect(typeof call.scope.organizationId).toBe('string');
    }
  });

  it('lets a projection failure refuse rather than widen', async () => {
    // If the projection cannot answer, nothing is proved, so nothing is
    // granted. The error surfaces; it does not become an allow.
    const stub = stubRepository({ subtreeThrows: true });
    const service = new AuditQueryService(stub.repository, silentLogger);

    await expect(
      as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
        service.search(query({ organizationId: CHILD })),
      ),
    ).rejects.toThrow('projection unavailable');
    expect(stub.searchCalls).toHaveLength(0);
  });
});

describe('roles that reach nothing', () => {
  const REFUSED: { label: string; claims: Partial<RequestContext> }[] = [
    { label: 'AUDITOR', claims: { roles: ['AUDITOR'], organizationId: UNION } },
    { label: 'AUDITOR beside an allowed role', claims: { roles: ['SYSTEM_ADMIN', 'AUDITOR'] } },
    {
      label: 'ORGANIZATION_ADMIN',
      claims: { roles: ['ORGANIZATION_ADMIN'], organizationId: UNION },
    },
    { label: 'a service token', claims: { authType: 'SERVICE', roles: ['SYSTEM_ADMIN'] } },
    { label: 'an unlisted role', claims: { roles: ['FLEET_MANAGER'], organizationId: UNION } },
    { label: 'no role at all', claims: { roles: [] } },
    {
      label: 'a UNION_ADMIN whose token names no organization',
      claims: { roles: ['UNION_ADMIN'] },
    },
  ];

  it.each(REFUSED)('refuses $label without touching the repository', async ({ claims }) => {
    const service = new AuditQueryService(forbiddenRepository, silentLogger);

    expect(await codeOf(() => as(claims, () => service.search(query())))).toBe('FORBIDDEN');
    expect(await codeOf(() => as(claims, () => service.findOne('01JAUDIT', detailQuery())))).toBe(
      'FORBIDDEN',
    );
  });
});

describe('paging', () => {
  it('mints a cursor only when another page exists', async () => {
    // A cursor handed out at the end of a result set invites a client to loop
    // forever on an empty page.
    const last = auditRow({ id: '01JLAST', occurredAt: new Date('2026-08-10T00:00:00.000Z') });
    const service = new AuditQueryService(
      stubRepository({ rows: [auditRow(), last], hasMore: true }).repository,
      silentLogger,
    );

    const page = await as({ roles: ['SYSTEM_ADMIN'] }, () => service.search(query()));

    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).not.toBeNull();
    expect(decodeAuditCursor(page.nextCursor as string)).toEqual({
      occurredAt: last.occurredAt,
      id: last.id,
    });
  });

  it('returns a null cursor on the last page', async () => {
    const service = new AuditQueryService(
      stubRepository({ rows: [auditRow()], hasMore: false }).repository,
      silentLogger,
    );

    const page = await as({ roles: ['SYSTEM_ADMIN'] }, () => service.search(query()));

    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
  });

  it('returns a null cursor for an empty result', async () => {
    const service = new AuditQueryService(stubRepository({}).repository, silentLogger);

    const page = await as({ roles: ['SYSTEM_ADMIN'] }, () => service.search(query()));

    expect(page.nextCursor).toBeNull();
  });

  it('passes a supplied cursor to the repository unchanged', async () => {
    const position = { occurredAt: new Date('2026-08-10T00:00:00.000Z'), id: '01JLAST' };
    const stub = stubRepository({});
    const service = new AuditQueryService(stub.repository, silentLogger);

    await as({ roles: ['SYSTEM_ADMIN'] }, () => service.search(query({ cursor: position })));

    expect(stub.searchCalls[0]?.filters.cursor).toEqual(position);
  });

  it('does not let a cursor change the scope it pages within', async () => {
    // A cursor is a value the client holds and can edit. Scope is recomputed
    // from the verified token on every request, so a cursor minted from another
    // tenant's page moves the caller inside their own result set and nowhere
    // else.
    const foreign = encodeAuditCursor({
      occurredAt: new Date('2026-08-10T00:00:00.000Z'),
      id: '01JFOREIGN',
    });
    const stub = stubRepository({ descendants: [] });
    const service = new AuditQueryService(stub.repository, silentLogger);

    await as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
      service.search(query({ cursor: decodeAuditCursor(foreign) })),
    );

    expect(stub.searchCalls[0]?.scope).toEqual({ kind: 'ORGANIZATION', organizationId: UNION });
  });
});

describe('reading one record', () => {
  it('returns the record inside the caller scope', async () => {
    const stub = stubRepository({ detail: auditRow({ organizationId: UNION }) });
    const service = new AuditQueryService(stub.repository, silentLogger);

    const view = await as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
      service.findOne('01JAUDIT0000000000000001', detailQuery()),
    );

    expect(view.id).toBe('01JAUDIT0000000000000001');
    // The 64-bit column leaves as a string, from the same mapper the list uses.
    expect(view.sequenceNo).toBe('42');
    expect(stub.detailCalls[0]?.scope).toEqual({ kind: 'ORGANIZATION', organizationId: UNION });
  });

  it('answers 404 for a record another tenant owns, exactly as for an unknown id', async () => {
    // The repository returns null for both, so a 403 here is not merely
    // discouraged — it is unreachable. A 403 would confirm the record exists.
    const stub = stubRepository({ detail: null });
    const service = new AuditQueryService(stub.repository, silentLogger);

    expect(
      await codeOf(() =>
        as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
          service.findOne('01JSOMEONEELSES', detailQuery()),
        ),
      ),
    ).toBe('NOT_FOUND');
    expect(
      await codeOf(() =>
        as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
          service.findOne('01JDOESNOTEXIST', detailQuery()),
        ),
      ),
    ).toBe('NOT_FOUND');
  });

  it('puts no identifier in the message a client sees', async () => {
    const stub = stubRepository({ detail: null });
    const service = new AuditQueryService(stub.repository, silentLogger);

    try {
      await as({ roles: ['SYSTEM_ADMIN'] }, () => service.findOne('01JSECRETID', detailQuery()));
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as Error).message).not.toContain('01JSECRETID');
    }
  });

  it('refuses a detail lookup outside the subtree before any lookup runs', async () => {
    const stub = stubRepository({ descendants: [CHILD], detail: auditRow() });
    const service = new AuditQueryService(stub.repository, silentLogger);

    expect(
      await codeOf(() =>
        as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
          service.findOne('01JAUDIT', detailQuery({ organizationId: SIBLING })),
        ),
      ),
    ).toBe('FORBIDDEN');
    expect(stub.detailCalls).toHaveLength(0);
  });
});

describe('what a query writes down', () => {
  it('logs shape and never a filter value', async () => {
    // AGENTS.md S-09 and ADR-053 § 13. A log aggregator has none of the audit
    // store's access controls, so "who searched for whom" written into it would
    // be a second, unprotected copy of the sensitive half of the question.
    const lines: string[] = [];
    const logger = {
      ...silentLogger,
      info: (line: string) => lines.push(line),
    } as unknown as Logger;
    const stub = stubRepository({ rows: [auditRow()] });
    const service = new AuditQueryService(stub.repository, logger);

    await as({ roles: ['SYSTEM_ADMIN'] }, () =>
      service.search(
        query({
          organizationId: 'ORG-SENSITIVE',
          actorId: 'USR-SENSITIVE',
          resourceType: 'Asset',
          resourceId: 'AST-SENSITIVE',
          correlationId: 'CORR-SENSITIVE',
        }),
      ),
    );

    const text = lines.join('\n');
    expect(text).not.toBe('');
    for (const value of ['ORG-SENSITIVE', 'USR-SENSITIVE', 'AST-SENSITIVE', 'CORR-SENSITIVE']) {
      expect(text).not.toContain(value);
    }
    expect(text).toContain('scope=platform');
    expect(text).toContain('rows=1');
  });
});

/**
 * Only `AUDIT_MAX_QUERY_WINDOW_DAYS` is read by these pipes, so the rest of the
 * environment is not invented here — a partial object cast once, in one place,
 * rather than a fake deployment config each test would have to keep in step.
 */
function envWithWindow(days: number): AuditEnv {
  return { AUDIT_MAX_QUERY_WINDOW_DAYS: days } as AuditEnv;
}

describe('validation finishes before the repository is reachable', () => {
  /**
   * The ordering is structural rather than conventional: Nest runs the pipe
   * before the handler is entered, so a handler either receives an already
   * valid value or is never called. Asserted here from the pipe's side, and
   * again in `test/authorization.int-spec.ts` through the real router.
   */
  // The pipe reads its ceiling off the injected environment rather than a bare
  // constructor number — a `number` parameter has no injection token, so Nest
  // could not construct the pipe it resolves from `@Query(AuditEventQueryPipe)`.
  const pipe = new AuditEventQueryPipe(envWithWindow(90));
  const metadata = { type: 'query' as const };

  it('refuses an over-wide window with a validation failure naming the ceiling', () => {
    try {
      pipe.transform(
        { from: '2026-01-01T00:00:00.000Z', to: '2026-08-01T00:00:00.000Z' },
        metadata,
      );
      throw new Error('expected a validation failure');
    } catch (error) {
      expect(isRastaError(error) && error.code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(isRastaError(error) ? error.details : [])).toContain(
        'AUDIT_MAX_QUERY_WINDOW_DAYS',
      );
    }
  });

  it('refuses a missing window', () => {
    expect(() => pipe.transform({}, metadata)).toThrow();
  });

  it('passes a valid window through as parsed values', () => {
    const parsed = pipe.transform(
      { from: '2026-08-01T00:00:00.000Z', to: '2026-08-31T00:00:00.000Z' },
      metadata,
    );

    expect(parsed.from).toEqual(FROM);
    expect(parsed.to).toEqual(TO);
    expect(parsed.limit).toBe(25);
  });

  it('names the deployment ceiling rather than the default', () => {
    try {
      new AuditEventQueryPipe(envWithWindow(7)).transform(
        { from: '2026-08-01T00:00:00.000Z', to: '2026-08-31T00:00:00.000Z' },
        metadata,
      );
      throw new Error('expected a validation failure');
    } catch (error) {
      const details = JSON.stringify(isRastaError(error) ? error.details : []);
      expect(details).toContain('7 days');
      expect(details).not.toContain('90 days');
    }
  });
});

describe('correction links (AUD-003 correction, ADR-053 § 7)', () => {
  function withLinks(
    stub: ReturnType<typeof stubRepository>,
    links: Map<string, string[]>,
  ): { scope: AuditReadScope; ids: string[] }[] {
    const calls: { scope: AuditReadScope; ids: string[] }[] = [];
    Object.assign(stub.repository, {
      findCorrectionIds: async (scope: AuditReadScope, targets: { id: string }[]) => {
        calls.push({ scope, ids: targets.map((target) => target.id) });
        return links;
      },
    });
    return calls;
  }

  const ORIGINAL = '01JAUDIT00000000000000A1';
  const CORRECTION = '01JAUDIT00000000000000C1';

  it('publishes both directions, fetched once for the page under the page’s own scope', async () => {
    const stub = stubRepository({
      rows: [
        auditRow({ id: CORRECTION, organizationId: UNION, correctionOf: ORIGINAL }),
        auditRow({ id: ORIGINAL, organizationId: UNION }),
      ],
    });
    const calls = withLinks(stub, new Map([[ORIGINAL, [CORRECTION]]]));
    const service = new AuditQueryService(stub.repository, silentLogger);

    const page = await as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
      service.search(query()),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.ids).toEqual([CORRECTION, ORIGINAL]);
    // Tenant scoping applies to the link exactly as to the page.
    expect(calls[0]!.scope).toEqual(stub.searchCalls[0]!.scope);
    expect(calls[0]!.scope).toEqual({ kind: 'ORGANIZATION', organizationId: UNION });

    const [correction, original] = page.items;
    expect(correction).toMatchObject({ correctionOf: ORIGINAL, correctedBy: [] });
    expect(original).toMatchObject({ correctionOf: null, correctedBy: [CORRECTION] });
  });

  it('resolves the detail view’s links under the detail read’s scope', async () => {
    const stub = stubRepository({ detail: auditRow({ id: ORIGINAL, organizationId: UNION }) });
    const calls = withLinks(stub, new Map([[ORIGINAL, [CORRECTION]]]));
    const service = new AuditQueryService(stub.repository, silentLogger);

    const view = await as({ roles: ['UNION_ADMIN'], organizationId: UNION }, () =>
      service.findOne(ORIGINAL, detailQuery()),
    );

    expect(view.correctedBy).toEqual([CORRECTION]);
    expect(calls[0]!.scope).toEqual(stub.detailCalls[0]!.scope);
  });

  it('passes a SYSTEM_ADMIN’s platform scope through unchanged', async () => {
    const stub = stubRepository({ rows: [auditRow({ id: ORIGINAL, organizationId: null })] });
    const calls = withLinks(stub, new Map());
    const service = new AuditQueryService(stub.repository, silentLogger);

    await as({ roles: ['SYSTEM_ADMIN'] }, () => service.search(query()));

    expect(calls[0]!.scope).toEqual({ kind: 'PLATFORM', organizationId: undefined });
  });

  it('never looks a link up for a caller it refuses', async () => {
    const service = new AuditQueryService(forbiddenRepository, silentLogger);

    expect(await codeOf(() => as({ roles: ['AUDITOR'] }, () => service.search(query())))).toBe(
      'FORBIDDEN',
    );
  });
});
