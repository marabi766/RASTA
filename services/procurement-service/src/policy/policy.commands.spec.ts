import { randomBytes } from 'node:crypto';
import type { EventEnvelope } from '@rasta/contracts';
import {
  createSystemContext,
  getContext,
  type EventHandler,
  UnprocessableEventError,
  InternalTokenService,
  runWithContext,
} from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import { SERVICE_NAME, type ProcurementEnv } from '../config/env';
import type { EventPublisher } from '../events/publisher';
import type { PurchaseOrderPolicy, PurchaseOrderPolicyAudit } from '../generated/prisma';
import type { PrismaService } from '../prisma/prisma.service';
import type { DatabaseClock } from '../shared/clock';
import {
  idempotentRequest,
  type IdempotencyStore,
  type IdempotentRequest,
  type ClaimFence,
} from '../shared/idempotency';
import { PolicyHierarchy } from './policy-hierarchy.client';
import { PolicyReconciliation } from './policy-reconciliation';
import { PolicyCommands } from './policy.commands';
import { PolicyRepository } from './policy.repository';
import { PurchaseOrderPolicies } from './policy.service';
import { WORKFLOW } from './policy.state-machine';

const buyer = 'ORG-BUYER';
const author = { userId: 'USR-ONE', roles: ['UNION_ADMIN'], organizationId: 'ORG-UNION' };
const approver = { userId: 'USR-THREE', roles: ['SYSTEM_ADMIN'], organizationId: 'ORG-PLATFORM' };
const step = {
  authorityOrganizationId: buyer,
  role: 'ORGANIZATION_ADMIN',
  label: 'بررسی سفارش',
  minAmountMinor: '9007199254740993',
};
const draft = { action: 'draft', input: { organizationId: buyer, steps: [step, step] } };
const now = new Date('2026-01-01T00:00:00Z');
const env = {
  PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER'],
  PROCUREMENT_RFQ_ISSUER_ROLES: ['ORGANIZATION_ADMIN'],
  PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
} as unknown as ProcurementEnv;
type Receipt = { id: string; version: number };
type Row = PurchaseOrderPolicy;
type Audit = PurchaseOrderPolicyAudit;

function matches<T extends object>(row: T, where: Partial<T>): boolean {
  return Object.keys(where).every((key) => row[key as keyof T] === where[key as keyof T]);
}

// Model transaction visibility at the advisory lock. No simulated row checks or
// unique constraints rescue a missing slot comparison in the repository.
function fixture() {
  const state = {
    rows: [] as Row[],
    audits: [] as Audit[],
    events: [] as Parameters<EventPublisher['enqueue']>[1][],
    receipts: new Map<string, Receipt>(),
  };
  type Eligible = Pick<Row, 'organizationId' | 'workflowKey' | 'authorRole'> & {
    status: { in: string[] };
  };
  function eligible({ status, ...scope }: Eligible): Row[] {
    return state.rows.filter((row) => matches(row, scope) && status.in.includes(row.status));
  }
  const findMany = jest.fn(
    async ({
      where,
      take,
    }: {
      where: Eligible & { policyVersion: { gt: number; lte: number } };
      take: number;
    }) => {
      const {
        policyVersion: { gt, lte },
        ...scope
      } = where;
      return eligible(scope)
        .filter((row) => row.policyVersion > gt && row.policyVersion <= lte)
        .sort((a, b) => a.policyVersion - b.policyVersion)
        .slice(0, take)
        .map(({ id, policyVersion }) => ({ id, policyVersion }));
    },
  );
  const delegates = {
    purchaseOrderPolicy: {
      findMany,
      findFirst({
        where,
        orderBy,
      }: {
        where: Partial<Row> | Eligible;
        orderBy?: { hierarchyVersion?: string; policyVersion?: string };
      }) {
        const rows =
          typeof where.status === 'object'
            ? eligible(where as Eligible)
            : state.rows.filter((r) => matches(r, where as Partial<Row>));
        if (orderBy?.hierarchyVersion)
          rows.sort((a, b) => Number(b.hierarchyVersion - a.hierarchyVersion));
        if (orderBy?.policyVersion) rows.sort((a, b) => b.policyVersion - a.policyVersion);
        return rows[0] ?? null;
      },
      create({ data }: { data: Partial<Row> }) {
        state.rows.push({
          active: null,
          submittedAt: null,
          submittedBy: null,
          decidedAt: null,
          decidedBy: null,
          rejectionReason: null,
          ...data,
        } as Row);
      },
      updateMany({ where, data }: { where: Partial<Row>; data: Partial<Row> }) {
        const rows = state.rows.filter((r) => matches(r, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
    },
    purchaseOrderPolicyAudit: {
      create({ data }: { data: Audit }) {
        state.audits.push(data);
      },
      findFirst({ where }: { where: Partial<Audit> }) {
        return state.audits.find((r) => matches(r, where));
      },
    },
  };
  let tail = Promise.resolve();
  let activeTx: unknown;
  const prisma = {
    client: delegates,
    async transaction<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
      let release: (() => void) | undefined;
      let saved: typeof state | undefined;
      const tx = {
        ...delegates,
        async $queryRaw(sql: TemplateStringsArray, slot: string) {
          expect(sql.join('?')).toContain('pg_advisory_xact_lock');
          expect(slot).toBe(JSON.stringify([WORKFLOW, buyer]));
          const previous = tail;
          tail = new Promise<void>((resolve) => {
            release = resolve;
          });
          await previous;
          activeTx = tx;
          saved = structuredClone(state);
        },
      };
      try {
        return await work(tx);
      } catch (error) {
        if (saved) Object.assign(state, saved);
        throw error;
      } finally {
        release?.();
      }
    },
  };
  const enqueue = jest.fn(async (tx: unknown, event: Parameters<EventPublisher['enqueue']>[1]) => {
    expect(tx).toBe(activeTx);
    state.events.push(event);
  });
  const complete = jest.fn(async (tx: unknown, key: string, result: Receipt) => {
    expect(tx).toBe(activeTx);
    state.receipts.set(key, result);
    return result;
  });
  const keys = {
    async execute(
      _endpoint: string,
      request: IdempotentRequest,
      _body: unknown,
      _status: number,
      work: (fence: ClaimFence<Receipt>) => Promise<Receipt>,
      guard: { project: (stored: unknown, id: string) => Promise<Receipt> },
    ) {
      const prior = state.receipts.get(request.key);
      if (prior) return { result: await guard.project(prior, prior.id) };
      return {
        result: await work({
          hold: async () => undefined,
          complete: async (tx, result, target) => {
            expect(result.id).toBe(target);
            return complete(tx, request.key, result);
          },
        }),
      };
    },
  };
  const withinVersion = jest.fn<Promise<number | null>, [string, string]>().mockResolvedValue(7);
  const commands = new PolicyCommands(
    prisma as unknown as PrismaService,
    new PurchaseOrderPolicies(new ProcurementAccess(env), { withinVersion }, env),
    new PolicyRepository({ enqueue } as unknown as EventPublisher),
    { now: async () => now } as DatabaseClock,
    keys as unknown as IdempotencyStore,
  );
  let counter = 0;
  function execute(
    actor: typeof author,
    raw: unknown,
    key = 'command-key-' + ++counter,
  ): Promise<Receipt> {
    return runWithContext(
      {
        authType: 'USER',
        requestId: 'req',
        organizationIds: [actor.organizationId],
        startedAt: now.getTime(),
        platformUserId: true,
        issuer: 'realm',
        subject: 'sub-' + actor.userId,
        correlationId: 'corr',
        ...actor,
      },
      () => commands.execute(raw, idempotentRequest({ 'idempotency-key': key })),
    );
  }
  async function pending(): Promise<string> {
    const { id } = await execute(author, draft);
    await execute(
      { ...author, userId: 'USR-TWO' },
      { action: 'submit', organizationId: buyer, id, input: { expectedVersion: 1 } },
    );
    return id;
  }
  function approve(id: string, key?: string): Promise<Receipt> {
    return execute(
      approver,
      { action: 'approve', organizationId: buyer, id, input: { expectedVersion: 2 } },
      key,
    );
  }
  function reconcile(id: string, organizationId = buyer): Promise<void> {
    return runWithContext(
      createSystemContext({ callerService: SERVICE_NAME, organizationId, correlationId: 'corr' }),
      () => commands.reconcile({ organizationId: buyer, id }),
    );
  }
  const logger = { warn: jest.fn(), error: jest.fn() };
  function worker(batchSize = 2, buyers = [buyer]): PolicyReconciliation {
    return new PolicyReconciliation(
      prisma as unknown as PrismaService,
      commands,
      { batchSize, intervalMs: 1000, buyers },
      logger,
    );
  }
  return {
    state,
    execute,
    pending,
    approve,
    reconcile,
    withinVersion,
    enqueue,
    complete,
    worker,
    findMany,
    logger,
  };
}

describe('policy command transactions', () => {
  it('rejects a buyer self-confirmation replayed for a union approval without committing', async () => {
    const { state, pending, approve, withinVersion } = fixture();
    await approve(await pending());
    const id = await pending();
    const before = structuredClone(state);
    const tokens = new InternalTokenService(randomBytes(24).toString('hex'), 'rasta-internal', 300);
    const transport = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
    const hierarchy = new PolicyHierarchy(
      {
        ...env,
        ORGANIZATION_SERVICE_URL: 'https://organization.test',
        PROCUREMENT_ORGANIZATION_REQUEST_TIMEOUT_MS: 5000,
      },
      tokens,
      transport,
    );
    withinVersion.mockImplementation(hierarchy.withinVersion.bind(hierarchy));
    const body = { id: buyer, hierarchyVersion: 7 };
    const self = Response.json(body, { headers: { 'x-correlation-id': 'corr-self' } });
    transport.mockResolvedValueOnce(self.clone()).mockResolvedValueOnce(self);
    await expect(
      runWithContext(
        createSystemContext({
          callerService: SERVICE_NAME,
          organizationId: buyer,
          correlationId: 'corr-self',
        }),
        () => hierarchy.withinVersion(buyer, buyer),
      ),
    ).resolves.toBe(7);
    await expect(approve(id, 'retry-approval')).rejects.toMatchObject({
      status: 503,
      code: 'UPSTREAM_UNAVAILABLE',
    });
    expect(structuredClone(state)).toEqual(before);
    const requests = await Promise.all(
      transport.mock.calls.map(async ([url, init]) => {
        const headers = new Headers(init?.headers);
        const claims = await tokens.verify(
          String(headers.get('x-internal-token')),
          'organization-service',
        );
        return [url, claims.organizationId, headers.get('x-correlation-id')];
      }),
    );
    const path = 'https://organization.test/v1/organizations/' + buyer;
    expect(requests).toEqual([
      [path, buyer, 'corr-self'],
      [path, author.organizationId, 'corr'],
    ]);

    transport.mockResolvedValueOnce(
      Response.json(body, { headers: { 'x-correlation-id': 'corr' } }),
    );
    await expect(approve(id, 'retry-approval')).resolves.toEqual({ id, version: 3 });
    expect(state.rows.map((row) => row.status)).toEqual(['RETIRED', 'ACTIVE']);
  });

  it.each([false, true])(
    'rejects a stale competing approval with existing active = %s',
    async (existing) => {
      const { state, pending, approve, withinVersion } = fixture();
      if (existing) await approve(await pending());
      const first = await pending();
      const second = await pending();
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      withinVersion
        .mockImplementationOnce(async () => {
          await barrier;
          return 7;
        })
        .mockImplementationOnce(async () => {
          release();
          return 7;
        });
      const results = await Promise.allSettled([approve(first), approve(second)]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((result) => result.status === 'rejected')).toMatchObject({
        reason: { status: 409 },
      });
      expect(state.rows.filter((r) => r.active)).toHaveLength(1);
      expect(state.rows.filter((r) => r.status === 'PENDING_PLATFORM_APPROVAL')).toHaveLength(1);
      expect(state.rows.map((r) => r.policyVersion)).toEqual(existing ? [1, 2, 3] : [1, 2]);
      expect(
        state.rows.every((r) => JSON.stringify(r.steps) === JSON.stringify(draft.input.steps)),
      ).toBe(true);
      expect(state.events).toHaveLength(state.audits.length);
      if (existing) {
        expect(state.events.slice(-2).map((e) => e.payload)).toEqual([
          expect.objectContaining({ status: 'RETIRED', version: 4 }),
          expect.objectContaining({ status: 'ACTIVE', version: 3 }),
        ]);
        expect(state.audits.slice(-2)).toEqual(
          ['replace', 'approve'].map((action) =>
            expect.objectContaining({
              action,
              actorId: approver.userId,
              actorOrganizationId: approver.organizationId,
              organizationId: buyer,
              occurredAt: now,
              correlationId: 'corr',
            }),
          ),
        );
      }
    },
  );

  it.each(['outbox', 'receipt'])(
    'rolls back replacement and permits retry on %s failure',
    async (failure) => {
      const { state, pending, approve, enqueue, complete } = fixture();
      await approve(await pending());
      const id = await pending();
      const before = structuredClone(state);
      const error = new Error('simulated failure');
      if (failure === 'outbox')
        enqueue
          .mockImplementationOnce(async (_tx, event) => {
            state.events.push(event);
          })
          .mockRejectedValueOnce(error);
      else complete.mockRejectedValueOnce(error);
      await expect(approve(id, 'retry-approval')).rejects.toBe(error);
      expect(state).toEqual(before);
      await expect(approve(id, 'retry-approval')).resolves.toEqual({ id, version: 3 });
      expect(state.rows.map((r) => r.status)).toEqual(['RETIRED', 'ACTIVE']);
    },
  );

  it('keeps the highest confirmation and suspends exactly once on confirmed departure', async () => {
    const { state, pending, approve, reconcile, withinVersion } = fixture();
    const id = await pending();
    await approve(id);
    withinVersion.mockResolvedValue(10);
    await reconcile(id);
    await reconcile(id);
    withinVersion.mockResolvedValue(9);
    await expect(reconcile(id)).rejects.toMatchObject({ status: 503 });
    expect(state.rows[0]).toMatchObject({ version: 4, hierarchyVersion: 10n, active: true });
    withinVersion.mockResolvedValue(null);
    await reconcile(id);
    await reconcile(id);
    expect(state.rows[0]).toMatchObject({
      version: 5,
      status: 'SUSPENDED',
      active: null,
      hierarchyVersion: 10n,
    });
    expect(state.events).toHaveLength(5);
    expect(state.audits).toHaveLength(5);
  });

  it('does not replace a more recently confirmed active policy with stale evidence', async () => {
    const { state, pending, approve, withinVersion } = fixture();
    const first = await pending();
    const second = await pending();
    withinVersion.mockResolvedValueOnce(12);
    await approve(first);
    await expect(approve(second)).rejects.toMatchObject({ status: 503 });
    expect(state.rows.map((r) => r.active)).toEqual([true, null]);
  });

  it('retains the buyer hierarchy floor after retirement without blocking revocation', async () => {
    const { state, pending, approve, execute, withinVersion } = fixture();
    const id = await pending();
    const next = await pending();
    withinVersion.mockResolvedValueOnce(12);
    await approve(id);
    await execute(author, {
      action: 'retire',
      organizationId: buyer,
      id,
      input: { expectedVersion: 3 },
    });
    const retired = structuredClone(state);
    await expect(approve(next)).rejects.toMatchObject({ status: 503 });
    await expect(execute(author, draft)).rejects.toMatchObject({ status: 503 });
    expect(state).toEqual(retired);
    withinVersion.mockResolvedValueOnce(13);
    await expect(approve(next)).resolves.toEqual({ id: next, version: 3 });
  });

  it('detects changed candidate evidence during preflight', async () => {
    const { state, pending, approve, withinVersion } = fixture();
    const id = await pending();
    withinVersion.mockImplementationOnce(async () => {
      state.rows[0]!.hierarchyVersion = 8n;
      return 9;
    });
    await expect(approve(id)).rejects.toMatchObject({ status: 409 });
    expect(state.audits).toHaveLength(2);
  });

  it('binds replay to the actor, buyer, audit and receipt without disclosing rejection text', async () => {
    const { state, pending, execute } = fixture();
    const id = await pending();
    const reject = {
      action: 'reject',
      organizationId: buyer,
      id,
      input: { expectedVersion: 2, reason: 'دلیل محرمانه' },
    };
    const key = 'reject-command';
    await execute(approver, reject, key);
    await expect(execute(approver, reject, key)).resolves.toEqual({ id, version: 3 });
    await expect(execute(author, reject, key)).rejects.toMatchObject({ status: 403 });
    await expect(execute({ ...approver, userId: 'USR-OTHER' }, reject, key)).rejects.toMatchObject({
      status: 500,
    });
    await expect(
      execute(approver, { ...reject, organizationId: 'ORG-OTHER' }, key),
    ).rejects.toMatchObject({ status: 404 });
    expect(state.events).toHaveLength(3);
    expect(state.events.at(-1)?.payload).toEqual({
      policyId: id,
      organizationId: buyer,
      version: 3,
      policyVersion: 1,
      hierarchyVersion: 7,
      status: 'REJECTED',
    });
    state.receipts.set(key, { id, version: 4 });
    await expect(execute(approver, reject, key)).rejects.toMatchObject({ status: 500 });
  });

  it('denies foreign actors, tenants, self-approval, auditor writes and foreign sweeps', async () => {
    const { state, pending, execute, reconcile } = fixture();
    const id = await pending();
    const approve = { action: 'approve', organizationId: buyer, id, input: { expectedVersion: 2 } };
    await expect(
      execute(approver, { ...approve, organizationId: 'ORG-OTHER' }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      execute({ ...author, organizationId: 'ORG-OTHER' }, { ...approve, action: 'retire' }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(execute({ ...approver, userId: author.userId }, approve)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      execute({ ...approver, roles: ['AUDITOR', 'SYSTEM_ADMIN'] }, approve),
    ).rejects.toMatchObject({ status: 403 });
    await expect(reconcile(id, 'ORG-OTHER')).rejects.toMatchObject({ status: 403 });
    expect(state.audits).toHaveLength(2);
    expect(state.receipts.size).toBe(2);
  });
});

function moved(version: number, organizationId = buyer): EventEnvelope {
  return {
    eventId: 'move-' + version,
    producer: 'organization-service',
    producerVersion: '1.0.0',
    eventName: 'ORGANIZATION_MOVED',
    eventVersion: 1,
    aggregateType: 'Organization',
    aggregateId: organizationId,
    tenantId: organizationId,
    correlationId: 'untrusted',
    occurredAt: now.toISOString(),
    payload: { organizationId, hierarchyVersion: version, reason: 'sensitive' },
  };
}

describe('union policy reconciliation', () => {
  afterEach(() => jest.useRealTimers());

  it('coalesces duplicate and reordered ancestor moves and uses only signed current evidence', async () => {
    const { pending, worker, state, withinVersion } = fixture();
    await pending();
    jest.useFakeTimers();
    const tokens = new InternalTokenService(randomBytes(24).toString('hex'), 'rasta-internal', 300);
    const transport = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockImplementation(async (_url, init) =>
        Response.json(
          { id: buyer, hierarchyVersion: 8 },
          {
            headers: { 'x-correlation-id': new Headers(init?.headers).get('x-correlation-id')! },
          },
        ),
      );
    const hierarchy = new PolicyHierarchy(
      {
        ...env,
        ORGANIZATION_SERVICE_URL: 'https://organization.test',
        PROCUREMENT_ORGANIZATION_REQUEST_TIMEOUT_MS: 5000,
      },
      tokens,
      transport,
    );
    withinVersion.mockImplementation(hierarchy.withinVersion.bind(hierarchy));
    const sweep = worker();
    sweep.start();
    sweep.start();
    const handler: EventHandler = sweep.handle;
    const ancestor = 'ORG-ANCESTOR';
    const delivery = { topic: 'rasta.organization.v1', partition: 0 };
    await Promise.all([
      handler(moved(90, ancestor), delivery),
      handler(moved(90, ancestor), delivery),
      handler(moved(4, ancestor), delivery),
    ]);
    expect(transport).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(500);
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0]!;
    expect(String(url)).toBe('https://organization.test/v1/organizations/' + buyer);
    const headers = new Headers(init?.headers);
    expect(headers.get('x-correlation-id')).not.toBe('untrusted');
    expect(
      await tokens.verify(headers.get('x-internal-token')!, 'organization-service'),
    ).toMatchObject({
      organizationId: author.organizationId,
    });
    expect(state.rows[0]).toMatchObject({
      status: 'PENDING_PLATFORM_APPROVAL',
      version: 3,
      hierarchyVersion: 8n,
    });
    await handler(moved(4, ancestor), delivery);
    await jest.advanceTimersByTimeAsync(1000);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(state.events).toHaveLength(3);
    expect(state.audits).toHaveLength(3);
    await sweep.stop();
    await jest.advanceTimersByTimeAsync(1000);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('does not start a timer or read policies without enrolled buyers', async () => {
    jest.useFakeTimers();
    const { worker, findMany } = fixture();
    const timers = jest.getTimerCount();
    const sweep = worker(1, []);
    sweep.start();
    await sweep.runOnce();
    expect(jest.getTimerCount()).toBe(timers);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('rejects mismatched provenance without disclosing move details or scheduling a wake-up', async () => {
    const { worker, pending, findMany } = fixture();
    await pending();
    jest.useFakeTimers();
    const sweep = worker();
    sweep.start();
    expect(await sweep.handle({ ...moved(1), eventName: 'ORGANIZATION_CREATED' })).toBe('SKIPPED');
    for (const change of [
      { tenantId: 'ORG-OTHER' },
      { aggregateId: 'ORG-OTHER' },
      { producer: 'other-service' },
      { eventVersion: 2 },
      { aggregateType: 'Other' },
      { payload: { reason: 'sensitive' } },
    ]) {
      await expect(sweep.handle({ ...moved(1), ...change })).rejects.toBeInstanceOf(
        UnprocessableEventError,
      );
    }
    await jest.advanceTimersByTimeAsync(500);
    expect(findMany).not.toHaveBeenCalled();
    await sweep.stop();
  });

  it('bounds each page and retries an outage even as new policies arrive, with no foreign reads', async () => {
    const { worker, pending, approve, state, withinVersion, findMany, logger } = fixture();
    const first = await pending();
    await approve(first);
    await pending();
    const template = state.rows[1]!;
    state.rows.push(
      { ...template, organizationId: 'ORG-OTHER' },
      { ...template, id: 'platform', policyVersion: 3, authorRole: 'SYSTEM_ADMIN' },
      { ...template, id: 'draft', policyVersion: 4, status: 'DRAFT' },
    );
    const sweep = worker(1);
    withinVersion.mockClear().mockRejectedValueOnce(new Error('sensitive')).mockResolvedValue(null);
    await sweep.runOnce();
    expect(logger.warn.mock.calls).toEqual([
      [expect.stringMatching(/^Policy reconciliation deferred correlationId=[0-9A-Z]{26}$/)],
    ]);
    expect(state.rows[0]).toMatchObject({ version: 3, status: 'ACTIVE' });
    expect(state.events).toHaveLength(5);
    state.rows.push({ ...template, policyVersion: 5, id: 'later' });
    await sweep.runOnce();
    expect(state.rows[1]).toMatchObject({ version: 3, status: 'SUSPENDED' });
    await sweep.runOnce();
    expect(state.rows[0]).toMatchObject({ version: 4, status: 'SUSPENDED', active: null });
    expect(state.rows.slice(2).map((row) => row.version)).toEqual([2, 2, 2, 2]);
    expect(withinVersion.mock.calls).toEqual(Array(3).fill([author.organizationId, buyer]));
    expect(findMany.mock.calls.map(([args]) => args.where.policyVersion)).toEqual([
      { gt: 0, lte: 2 },
      { gt: 1, lte: 2 },
      { gt: 0, lte: 5 },
    ]);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        organizationId: buyer,
        workflowKey: WORKFLOW,
        authorRole: 'UNION_ADMIN',
        status: { in: ['PENDING_PLATFORM_APPROVAL', 'ACTIVE'] },
        policyVersion: { gt: 0, lte: 2 },
      },
      take: 1,
      orderBy: { policyVersion: 'asc' },
      select: { id: true, policyVersion: true },
    });
  });

  it('rotates buyers, isolates lookup correlations and skips overlapping ticks', async () => {
    const { worker, pending, withinVersion, state, findMany } = fixture();
    await pending();
    await pending();
    const seen: string[] = [];
    withinVersion.mockClear().mockImplementation(async () => {
      seen.push(getContext().correlationId);
      return 7;
    });
    const sweep = worker(2, ['ORG-EMPTY', buyer]);
    await sweep.runOnce();
    expect(withinVersion).not.toHaveBeenCalled();
    await Promise.all([sweep.runOnce(), sweep.runOnce()]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(withinVersion).toHaveBeenCalledTimes(2);
    expect(new Set(seen).size).toBe(2);
    expect(state.events).toHaveLength(4);
  });

  it('locks competing decisions and retries a stale result without a second suspension', async () => {
    const { worker, pending, withinVersion, state, logger } = fixture();
    await pending();
    let resume!: () => void;
    const barrier = new Promise<void>((resolve) => {
      resume = resolve;
    });
    withinVersion
      .mockClear()
      .mockImplementationOnce(async () => {
        await barrier;
        return null;
      })
      .mockImplementationOnce(async () => {
        resume();
        return null;
      });
    const first = worker();
    const second = worker();
    await Promise.all([first.handle(moved(8)), second.handle(moved(9))]);
    await Promise.all([first.runOnce(), first.runOnce(), second.runOnce()]);
    expect(withinVersion).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    await second.runOnce();
    expect(state.rows[0]).toMatchObject({ status: 'SUSPENDED', version: 3 });
    expect(state.audits).toHaveLength(3);
    expect(state.events).toHaveLength(3);
  });

  it('refuses a late hierarchy decision after the shared shutdown deadline', async () => {
    const { worker, pending, withinVersion, state } = fixture();
    await pending();
    const sweep = worker();
    let resume!: () => void;
    const barrier = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let started!: (tenant: string | undefined) => void;
    const lookup = new Promise<string | undefined>((resolve) => {
      started = resolve;
    });
    withinVersion.mockImplementationOnce(async () => {
      started(getContext().organizationId);
      await barrier;
      return null;
    });
    const running = sweep.runOnce();
    expect(await lookup).toBe(buyer);
    await sweep.stop({ deadlineAt: Date.now() });
    resume();
    await running;
    expect(state.rows[0]).toMatchObject({ status: 'PENDING_PLATFORM_APPROVAL', version: 2 });
    expect(state.events).toHaveLength(2);
    expect(state.audits).toHaveLength(2);
  });
});
