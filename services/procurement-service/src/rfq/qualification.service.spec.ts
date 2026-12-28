import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { RastaError, runWithContext, type RequestContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import { MAX_INVITEES_LIMIT, type ProcurementEnv } from '../config/env';
import type { IdempotencyKey } from '../generated/prisma';
import {
  idempotentRequest,
  type ClaimFence,
  type RequestHasher,
  type IdempotentRequest,
} from '../shared/idempotency';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { writeOpeningProof } from './opening-proof';
import { recordIssuer } from './issuer-proof';
import { criteriaDigest, type Criterion } from './dto';
import { EnvKekProvider } from './key-provider';
import {
  EVALUATE_ENDPOINT,
  evaluationMatrixSchema,
  evaluationResultSchema,
  qualificationSchema,
  type Qualification,
  type Evaluation,
  type Scoring,
  type EvaluationResult,
  type StoredEvaluationResult,
} from './qualification.dto';
import { RfqQualificationService } from './qualification.service';
import type { StandingOfOrganization } from './supplier-standing.client';

const id = 'RFQ_' + '1'.repeat(26);
const organizationId = 'ORG_' + '2'.repeat(26);
const supplier = 'ORG_' + '3'.repeat(26);
const quotationId = 'QOT_' + '4'.repeat(26);
const absentId = 'QOT_' + '5'.repeat(26);
const withdrawnId = 'QOT_' + '6'.repeat(26);
const actorId = 'USR_ONE';
function expectedDecisionTag(
  key: string,
  evaluator: string,
  decision: string,
  reason: string | null,
): string {
  return createHmac('sha256', key)
    .update(
      JSON.stringify([
        'rfq-decision:v1',
        organizationId,
        evaluator,
        id,
        quotationId,
        decision,
        reason,
      ]),
    )
    .digest('hex');
}
const roles = ['ORGANIZATION_ADMIN'];
const at = new Date('2031-02-01T12:00:00.000Z');
const asOf = at.toISOString();
const approve: Qualification = { kind: 'QUALIFICATION', quotationId, qualified: true };
const score: Scoring = { kind: 'SCORE', quotationId, criterionCode: 'fit', scoreScaled: 750 };
const recusal: Scoring = { kind: 'RECUSAL', quotationId, reasonCode: 'CONFLICT_OF_INTEREST' };
const reject: Qualification = {
  kind: 'QUALIFICATION',
  quotationId,
  qualified: false,
  reasonCode: 'NOT_ELIGIBLE',
};

const secondSupplier = 'ORG_' + '7'.repeat(26);
const withdrawnSupplier = 'ORG_WITHDRAWN';
const pass: Scoring = { kind: 'SCORE', quotationId, criterionCode: 'pass', scoreScaled: 100 };

async function fixture(
  keys = new EnvKekProvider('v1:' + randomBytes(32).toString('base64'), 'v1'),
  two = false,
) {
  const env = {
    RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
    PROCUREMENT_RFQ_EVALUATOR_ROLES: roles,
    PROCUREMENT_RFQ_ISSUER_ROLES: roles,
    PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER'],
    PROCUREMENT_COI_RULES: ['SELECTOR_NOT_EVALUATOR'],
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30000,
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 5000,
    PROCUREMENT_SUPPLIER_STANDING_MAX_AGE_MS: 15000,
    PROCUREMENT_SUPPLIER_STANDING_MAX_FUTURE_MS: 5000,
  } as ProcurementEnv;

  const criteria: Criterion[] = [
    { code: 'fit', label: 'تناسب', scoringMethod: 'MANUAL_SCORE', weightBp: 8000, maxScore: 10 },
    { code: 'pass', label: 'پذیرش', scoringMethod: 'PASS_FAIL', weightBp: 2000, maxScore: 1 },
  ];
  const scope = { organizationId, rfqId: id };
  const invitees = two
    ? [supplier, secondSupplier, withdrawnSupplier]
    : [supplier, withdrawnSupplier];
  const rfq = {
    quotationClosingAt: at,
    invitationCount: invitees.length,
    criteriaCount: criteria.length,
    criteriaDigest: criteriaDigest(criteria),
    id,
    organizationId,
    issuedBy: actorId,
    issuedAt: at,
    kekId: 'v1',
    version: 3,
    status: 'EVALUATING',
    closedAt: at as Date | null,
    updatedAt: at,
    cancelledAt: null,
  };
  const bid = {
    id: quotationId,
    organizationId,
    rfqId: id,
    revision: 2,
    contentCommitment: 'digest',
    supplierOrganizationId: supplier,
    status: 'SUBMITTED' as 'SUBMITTED' | 'WITHDRAWN',
    withdrawnAt: null as Date | null,
  };
  const withdrawn = {
    ...bid,
    id: withdrawnId,
    supplierOrganizationId: withdrawnSupplier,
    status: 'WITHDRAWN' as const,
    withdrawnAt: at,
  };
  const siblings = two
    ? [{ ...bid, id: absentId, supplierOrganizationId: secondSupplier }, withdrawn]
    : [withdrawn];
  const locked = { ...rfq };
  const current = { ...bid };
  const proofs: IdempotencyKey[] = [];
  const records: IdempotencyKey[] = [];
  const evidence: IdempotencyKey[] = [];
  const heads: IdempotencyKey[] = [];
  let inTx = false;
  const outside = jest.fn();
  const now = jest.fn(async () => at);
  const enqueue = jest.fn();
  const hold = jest.fn();
  const complete = jest.fn();
  const tx = {
    quotation: { findMany: jest.fn(async () => [inTx ? current : bid, ...siblings]) },

    rfqCriterion: { findMany: jest.fn(async () => criteria) },
    idempotencyKey: {
      findMany: jest.fn(
        async ({
          where,
        }: {
          where: {
            organizationId: string;
            endpoint: string | { in: string[] };
            key?: string | { in: string[] };
          };
        }) =>
          [...proofs, ...records, ...evidence, ...heads].filter(
            (r) =>
              r.organizationId === where.organizationId &&
              (typeof where.endpoint === 'string'
                ? r.endpoint === where.endpoint
                : where.endpoint.in.includes(r.endpoint)) &&
              (where.key === undefined ||
                (typeof where.key === 'string'
                  ? r.key === where.key
                  : where.key.in.includes(r.key))),
          ),
      ),
      findFirst: jest.fn(
        async ({
          where,
        }: {
          where: Pick<IdempotencyKey, 'organizationId' | 'endpoint'> & { key?: string };
        }) =>
          [...records, ...heads].find(
            (r) =>
              r.organizationId === where.organizationId &&
              r.endpoint === where.endpoint &&
              (where.key === undefined || r.key === where.key),
          ) ?? null,
      ),
      create: jest.fn(
        async ({ data }: { data: IdempotencyKey }): Promise<IdempotencyKey | null> => {
          expect(inTx).toBe(true);
          if (data.endpoint === 'internal:rfq-scoring-head:v1:' + id) heads.push(data);
          else records.push(data);
          return data;
        },
      ),
      updateMany: jest.fn(
        async ({
          where,
          data,
        }: {
          where: Pick<
            IdempotencyKey,
            'organizationId' | 'endpoint' | 'key' | 'requestHash' | 'state'
          >;
          data: Pick<IdempotencyKey, 'requestHash' | 'responseBody'>;
        }) => {
          expect(inTx).toBe(true);
          const head = [...heads, ...evidence].find(
            (row) =>
              row.organizationId === where.organizationId &&
              row.endpoint === where.endpoint &&
              row.key === where.key &&
              row.requestHash === where.requestHash &&
              row.state === where.state,
          );
          if (!head) return { count: 0 };
          Object.assign(head, data);
          return { count: 1 };
        },
      ),
    },
  };
  let tail = Promise.resolve();
  const prisma = {
    client: tx,
    transaction: async (work: (db: typeof tx) => Promise<unknown>) => {
      // Model the database's serialized lock grants for competing transactions.
      const prior = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prior;
      inTx = true;
      // Both qualification and scoring replace head fields before inserting the entry.
      const before = evidence.map((row) => ({ ...row }));
      const recordCount = records.length;
      const priorHeads = heads.map((row) => ({ ...row }));
      try {
        return await work(tx);
      } catch (error) {
        evidence.splice(0, evidence.length, ...before);
        records.splice(recordCount);
        heads.splice(0, heads.length, ...priorHeads);
        throw error;
      } finally {
        inTx = false;
        release();
      }
    },
  };
  const repository = {
    findRfq: jest.fn(async () => ({ ...rfq })),
    lockRfq: jest.fn(async () => ({ ...locked })),
    moveRfq: jest.fn(
      async (db: typeof tx, before: typeof rfq, status: string, change: { updatedAt: Date }) => {
        expect(db).toBe(tx);
        expect(inTx).toBe(true);
        Object.assign(locked, change, { status, version: before.version + 1 });
        Object.assign(rfq, locked);
        return { ...locked };
      },
    ),
    buyerRecord: async (row: typeof rfq) => ({
      rfq: row,
      criteria: criteria.map((criterion, index) => ({
        ...scope,
        position: index + 1,
        ...criterion,
      })),
      invitations: invitees.map((supplierOrganizationId) => ({
        ...scope,
        supplierOrganizationId,
        invitedAt: rfq.issuedAt,
      })),
    }),
    bidderIds: jest.fn(),
  };
  const live = { asOf, memberships: [{ organizationId, roles }] };
  const read = jest.fn(async () => {
    outside(inTx);
    return live;
  });
  const standing: StandingOfOrganization = {
    organizationId: supplier,
    goodsSupplyApprovedAt: asOf,
    contractingApprovedAt: null,
    suspensions: [],
    asOf,
  };
  const fetchStanding = jest.fn(async (org: string) => {
    outside(inTx);
    return two && org === secondSupplier ? { ...standing, organizationId: org } : standing;
  });
  const openingDb = {
    idempotencyKey: {
      createMany: async ({ data }: { data: IdempotencyKey[] }) => {
        evidence.push(...data);
        return { count: data.length };
      },
      create: async ({ data }: { data: IdempotencyKey }) => {
        proofs.push(data);
        return data;
      },
    },
  } as unknown as ExtendedPrismaClient;
  const proposal = {
    rfqId: id,
    version: 2,
    proposedAt: asOf,
    proposedBy: 'USR_PROPOSER',
    salt: randomUUID(),
    issuerHash: 'a'.repeat(64),
    subjectHash: 'b'.repeat(64),
    digest: 'proposal-digest',
  };
  const fact = { eventId: randomUUID(), at, sequence: 1n };
  await writeOpeningProof(
    openingDb,
    keys,
    {
      organizationId,
      rfqId: id,
      rfqVersion: proposal.version,
      actorId: proposal.proposedBy,
      outcome: 'PROPOSED',
    },
    proposal,
    fact,
  );
  await writeOpeningProof(
    openingDb,
    keys,
    {
      organizationId,
      rfqId: id,
      rfqVersion: rfq.version,
      actorId: 'USR_CONFIRMER',
      proposedBy: proposal.proposedBy,
      quotationCount: two ? 2 : 1,
      outcome: 'OPENED',
    },
    proposal,
    { eventId: randomUUID(), at, sequence: 2n },
    {
      snapshot: 'snapshot',
      proposed: { ...fact, requestHash: proofs[0]!.requestHash },
      closedAt: at,
      bids: [bid, ...siblings],
    },
  );
  const digests = new Map<string, string>();
  const saved = new Map<string, StoredEvaluationResult>();
  const execute = jest.fn(
    async (
      _endpoint: string,
      { key }: IdempotentRequest,
      body: unknown,
      _status: number,
      work: (fence: ClaimFence<StoredEvaluationResult>) => Promise<StoredEvaluationResult>,
      guard: { project: (stored: unknown, target?: string) => Promise<StoredEvaluationResult> },
      hasher?: RequestHasher,
    ) => {
      if (hasher && saved.has(key) && !hasher.matches(digests.get(key)!, body))
        throw new RastaError('IDEMPOTENCY_KEY_REUSED', 'Key already used');
      if (saved.has(key))
        return {
          result: await guard.project(
            saved.get(key),
            _endpoint === EVALUATE_ENDPOINT ? id : quotationId,
          ),
        };
      const result = await work({
        hold,
        complete: async (db, value, target) => {
          complete(target);
          expect(db).toBe(tx);
          expect(target).toBe(_endpoint === EVALUATE_ENDPOINT ? id : value.quotationId);
          return value;
        },
      });
      if (hasher) digests.set(key, hasher.hash(body));
      saved.set(key, result);
      return { result };
    },
  );
  const service = new RfqQualificationService(
    ...([
      new ProcurementAccess(env),
      repository,
      prisma,
      { read },
      { fetchStanding },
      keys,
      { now },
      { enqueue },
      { execute },
      env,
    ] as unknown as ConstructorParameters<typeof RfqQualificationService>),
  );
  const context = (overrides: Partial<RequestContext>): RequestContext =>
    ({
      requestId: 'req',
      correlationId: 'corr',
      startedAt: 0,
      authType: 'USER',
      userId: actorId,
      issuer: 'issuer',
      subject: 'sub1',
      platformUserId: true,
      roles,
      organizationId,
      organizationIds: [organizationId],
      ...overrides,
    }) as RequestContext;
  const issue = async (overrides: Partial<RequestContext> = {}): Promise<void> => {
    rfq.issuedBy = locked.issuedBy = 'USR_ISSUER';
    env.PROCUREMENT_COI_RULES.push('EVALUATOR_NOT_RFQ_ISSUER');
    await runWithContext(
      context({ userId: rfq.issuedBy, subject: 'issuer-subject', ...overrides }),
      () =>
        prisma.transaction((db) => recordIssuer(db as unknown as ExtendedPrismaClient, keys, rfq)),
    );
  };
  const call = (
    command: Evaluation = approve,
    overrides: Partial<RequestContext> = {},
    key = 'first-key',
  ): Promise<EvaluationResult> =>
    runWithContext(context(overrides), () =>
      service.qualify(id, command, idempotentRequest({ 'idempotency-key': key.padEnd(8, '-') })),
    );
  return {
    call,
    evaluate: (overrides: Partial<RequestContext> = {}, key = 'freeze-key', version = 3) =>
      runWithContext(context(overrides), () =>
        service.evaluate(id, version, idempotentRequest({ 'idempotency-key': key })),
      ),
    matrix: (overrides: Partial<RequestContext> = {}, disqualification?: string) =>
      runWithContext(context(overrides), () => service.matrix(id, disqualification)),
    issue,
    criteria,
    env,
    rfq,
    bid,
    withdrawn,
    locked,
    current,
    records,
    heads,
    evidence,
    proofs,
    read,
    live,
    standing,
    fetchStanding,
    now,
    tx,
    repository,
    execute,
    enqueue,
    hold,
    complete,
    outside,
    saved,
  };
}

describe('EVALUATOR_NOT_RFQ_ISSUER', () => {
  const denied = { status: 403, details: [{ code: 'CONFLICT_OF_INTEREST' }] };
  it.each([
    { subject: 'issuer-subject' },
    { userId: 'USR_ISSUER' },
    { userId: 'issuer-subject' },
    { subject: 'USR_ISSUER' },
    { issuer: 'other-realm' },
    { issuer: '' },
    { subject: '  ' },
  ])('refuses same or uncertain identity %j before key access', async (ctx) => {
    const f = await fixture();
    await f.issue();
    await expect(f.call(approve, ctx)).rejects.toMatchObject(denied);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.records).toHaveLength(1);
    expect(f.enqueue.mock.calls[0]?.[1]).toMatchObject({
      payload: { outcome: 'DENIED', refusalCode: 'FORBIDDEN' },
    });
    expect(JSON.stringify(f.records)).not.toContain('issuer-subject');
    expect(f.enqueue.mock.calls[0]?.[1].payload).not.toHaveProperty('subject');
    expect(f.enqueue.mock.calls[0]?.[1].payload).not.toHaveProperty('issuer');
  });

  it('refuses incomplete issuer credentials at issuance', async () => {
    const f = await fixture();
    await expect(f.issue({ subject: '' })).rejects.toMatchObject({ status: 403 });
    expect(f.records).toHaveLength(0);
  });

  it.each(['legacy', 'tenant', 'rfq', 'modified', 'incomplete', 'expired'])(
    'fails closed on %s issuer evidence',
    async (condition) => {
      const f = await fixture();
      await f.issue();
      const row = f.records[0]!;
      if (condition === 'legacy') f.records.pop();
      if (condition === 'tenant') row.organizationId = supplier;
      if (condition === 'rfq') row.key = 'RFQ_OTHER';
      if (condition === 'modified')
        row.responseBody = { ...(row.responseBody as { issuer: string }), subject: 'b'.repeat(64) };
      if (condition === 'incomplete') row.responseBody = {};
      if (condition === 'expired') row.expiresAt = at;
      await expect(f.call()).rejects.toMatchObject(denied);
      expect(f.execute).not.toHaveBeenCalled();
    },
  );

  it('binds the locked RFQ to the original issuing user', async () => {
    const f = await fixture();
    await f.issue();
    f.locked.issuedBy = 'USR_CHANGED';
    await expect(f.call()).rejects.toMatchObject(denied);
    expect(f.records).toHaveLength(1);
    expect(f.saved.size).toBe(0);
  });

  it('allows a distinct evaluator once and checks evidence again after a replay wait', async () => {
    const f = await fixture();
    await f.issue();
    const receipt = await f.call();
    await expect(f.call()).resolves.toEqual(receipt);
    await expect(f.call(approve, { subject: 'issuer-subject' })).rejects.toMatchObject(denied);
    expect(f.execute).toHaveBeenCalledTimes(2);
    f.repository.findRfq
      .mockResolvedValueOnce(f.rfq)
      .mockResolvedValueOnce({ ...f.rfq, issuedBy: 'USR_CHANGED' });
    await expect(f.call()).rejects.toMatchObject(denied);
    expect(f.execute).toHaveBeenCalledTimes(3);
    expect(f.records).toHaveLength(2);
    expect(f.enqueue.mock.calls.map(([, event]) => event.payload.outcome)).toEqual([
      'QUALIFIED',
      'DENIED',
      'DENIED',
    ]);
  });
});

function expectConflictAudit(f: Awaited<ReturnType<typeof fixture>>, command: Evaluation): void {
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(f.enqueue).toHaveBeenCalledWith(f.tx, {
    eventName: command.kind === 'QUALIFICATION' ? 'RFQ_QUALIFICATION' : 'RFQ_SCORING',
    organizationId,
    aggregateId: id,
    occurredAt: at,
    payload: {
      organizationId,
      actorId,
      rfqId: id,
      rfqVersion: f.rfq.version,
      outcome: 'DENIED',
      refusalCode: 'CONFLICT',
    },
  });
}

const unverifiedOpening = {
  status: 409,
  code: 'CONFLICT',
  message: 'Evaluation requires verified opening evidence',
  details: undefined,
};

const sealedOpening = {
  ...unverifiedOpening,
  message: 'Evaluation requires an opened, standing quotation',
};

const bidderConflict = {
  status: 403,
  code: 'FORBIDDEN',
  details: [{ code: 'CONFLICT_OF_INTEREST' }],
};

describe.each(['PUBLISHED', 'CLOSED', 'invalid proof'])('bidder privacy with %s', (phase) => {
  const denial = phase === 'invalid proof' ? unverifiedOpening : sealedOpening;
  describe.each([
    ['submitted', supplier],
    ['withdrawn', 'ORG_WITHDRAWN'],
    ['absent', secondSupplier],
  ])('%s affiliation', (_, affiliation) => {
    it.each(['token', 'live'])(
      'redacts matrix, writes and retries for %s membership',
      async (source) => {
        const f = await fixture();
        await f.call();
        await f.call(score, {}, 'score-key');
        await f.call(recusal, {}, 'recuse-key');
        const saved = new Map(f.saved);
        if (phase === 'invalid proof') f.withdrawn.revision++;
        else {
          f.rfq.status = f.locked.status = phase;
          if (phase === 'PUBLISHED') f.rfq.closedAt = f.locked.closedAt = null;
        }
        const ctx = source === 'token' ? { organizationIds: [organizationId, affiliation] } : {};
        if (source === 'live') f.live.memberships.push({ organizationId: affiliation, roles: [] });
        f.enqueue.mockClear();
        f.execute.mockClear();
        f.fetchStanding.mockClear();
        f.tx.quotation.findMany.mockClear();
        f.tx.rfqCriterion.findMany.mockClear();
        f.tx.idempotencyKey.create.mockClear();
        f.tx.idempotencyKey.updateMany.mockClear();

        await expect(f.matrix(ctx)).rejects.toMatchObject(denial);
        expect(f.enqueue).toHaveBeenCalledTimes(1);
        expect(f.enqueue).toHaveBeenCalledWith(f.tx, {
          eventName: 'QUOTATION_ACCESSED',
          aggregateId: id,
          organizationId,
          occurredAt: at,
          payload: {
            rfqId: id,
            organizationId,
            action: 'READ_BUYER_QUOTATIONS',
            outcome: 'DENIED',
            accessedAt: asOf,
          },
        });
        // The matrix denial must append its access audit, even while sealed.
        expect(f.tx.idempotencyKey.create).toHaveBeenCalledTimes(1);
        expect(f.records.at(-1)?.endpoint).toBe('internal:quotation_access_log:v1:' + id);
        f.tx.idempotencyKey.create.mockClear();
        for (const [command, key] of [
          [approve, 'first-key'],
          [score, 'score-key'],
          [recusal, 'recuse-key'],
        ] as const) {
          for (const requestKey of [key, 'fresh-key']) {
            f.enqueue.mockClear();
            await expect(f.call(command, ctx, requestKey)).rejects.toMatchObject(denial);
            expectConflictAudit(f, command);
          }
        }
        if (phase !== 'invalid proof') expect(f.tx.quotation.findMany).not.toHaveBeenCalled();
        expect(f.repository.bidderIds).not.toHaveBeenCalled();
        expect(f.tx.rfqCriterion.findMany).not.toHaveBeenCalled();
        expect(f.execute).not.toHaveBeenCalled();
        expect(f.fetchStanding).not.toHaveBeenCalled();
        expect(f.tx.idempotencyKey.create).not.toHaveBeenCalled();
        expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
        expect(f.saved).toEqual(saved);
      },
    );
  });
});

describe.each([approve, score, recusal])('opening evidence for $kind', (command) => {
  it.each([quotationId, withdrawnId, absentId])(
    'conceals target %s when confirmation is missing',
    async (target) => {
      const f = await fixture();
      f.proofs.pop();
      await expect(f.call({ ...command, quotationId: target })).rejects.toMatchObject(
        unverifiedOpening,
      );
      expectConflictAudit(f, command);
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.fetchStanding).not.toHaveBeenCalled();
      expect(f.records).toHaveLength(0);
    },
  );

  it.each([false, true])(
    'denies a changed snapshot before resolving the locked target (replay %s)',
    async (replay) => {
      const f = await fixture();
      if (command.kind !== 'QUALIFICATION') await f.call();
      if (replay) await f.call(command, {}, 'decision');
      const saved = new Map(f.saved);
      f.enqueue.mockClear();
      f.tx.idempotencyKey.create.mockClear();
      f.tx.idempotencyKey.updateMany.mockClear();
      f.repository.lockRfq.mockImplementationOnce(async () => {
        if (replay) f.tx.quotation.findMany.mockResolvedValueOnce([f.withdrawn]);
        else f.current.status = 'WITHDRAWN';
        return f.locked;
      });

      await expect(f.call(command, {}, 'decision')).rejects.toMatchObject(unverifiedOpening);
      expectConflictAudit(f, command);
      expect(f.tx.idempotencyKey.create).not.toHaveBeenCalled();
      expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
      expect(f.saved).toEqual(saved);
    },
  );
});

describe.each(['PUBLISHED', 'CLOSED'])('sealed RFQ in %s', (status) => {
  async function sealed() {
    const f = await fixture();
    f.rfq.status = status;
    if (status === 'PUBLISHED') f.rfq.closedAt = null;
    return f;
  }

  describe.each([quotationId, absentId])('target %s', (target) => {
    it.each([approve, score, recusal])('conceals bid existence for $kind', async (command) => {
      const f = await sealed();
      await expect(f.call({ ...command, quotationId: target })).rejects.toMatchObject(
        sealedOpening,
      );
      expectConflictAudit(f, command);
      expect(f.tx.quotation.findMany).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.fetchStanding).not.toHaveBeenCalled();
    });

    it('returns a silent 404 for another tenant', async () => {
      const f = await sealed();
      f.rfq.organizationId = 'ORG_FOREIGN';
      await expect(f.call({ ...approve, quotationId: target })).rejects.toMatchObject({
        status: 404,
      });
      expect(f.read).not.toHaveBeenCalled();
      expect(f.tx.quotation.findMany).not.toHaveBeenCalled();
      expect(f.enqueue).not.toHaveBeenCalled();
    });
  });

  it('checks live evaluator access before disclosing the phase conflict', async () => {
    const f = await sealed();
    f.live.memberships = [];
    await expect(f.call()).rejects.toMatchObject({ status: 403 });
    expect(f.tx.quotation.findMany).not.toHaveBeenCalled();
    expect(f.enqueue.mock.calls[0]?.[1].payload.refusalCode).toBe('FORBIDDEN');
  });
});

describe('RFQ qualification (ADR-070 §§5,7)', () => {
  it('authenticates withdrawn siblings before looking up an unknown target', async () => {
    const f = await fixture();
    f.withdrawn.revision++;
    await expect(f.call({ ...approve, quotationId: absentId })).rejects.toMatchObject(
      unverifiedOpening,
    );
    expectConflictAudit(f, approve);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('rejects an oversized snapshot without searching the returned prefix', async () => {
    const f = await fixture();
    f.tx.quotation.findMany.mockResolvedValueOnce(
      Array.from({ length: MAX_INVITEES_LIMIT + 1 }, () => f.bid),
    );
    await expect(f.call({ ...approve, quotationId: absentId })).rejects.toMatchObject(
      unverifiedOpening,
    );
    expectConflictAudit(f, approve);
    expect(f.tx.idempotencyKey.findMany).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('distinguishes absent and withdrawn targets only after authenticating the set', async () => {
    const f = await fixture();
    await expect(f.call({ ...approve, quotationId: absentId })).rejects.toMatchObject({
      status: 404,
    });
    expect(f.enqueue).not.toHaveBeenCalled();
    await expect(f.call({ ...approve, quotationId: withdrawnId })).rejects.toMatchObject({
      status: 409,
      message: 'Evaluation requires an opened, standing quotation',
    });
    expectConflictAudit(f, approve);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each([
    'missing proposal',
    'missing confirmation',
    'proposal MAC',
    'confirmation MAC',
    'foreign proposal',
    'other RFQ',
    'duplicate',
    'legacy',
    'event ID',
    'timestamp',
    'supplier',
    'revision',
    'commitment',
  ])('rejects %s present before either bid read without creating a decision', async (change) => {
    const f = await fixture();
    const proposal = f.proofs[0]!;
    const confirmation = f.proofs[1]!;
    if (change === 'missing proposal') f.proofs.shift();
    if (change === 'missing confirmation') f.proofs.pop();
    if (change === 'proposal MAC') proposal.requestHash = 'altered';
    if (change === 'confirmation MAC') confirmation.requestHash = 'altered';
    if (change === 'foreign proposal') proposal.organizationId = supplier;
    if (change === 'other RFQ') confirmation.endpoint += '-other';
    if (change === 'duplicate') f.proofs.push(proposal);
    if (change === 'legacy') confirmation.responseBody = { sequence: '2', reviewDigest: 'legacy' };
    if (change === 'event ID') proposal.claimToken = randomUUID();
    if (change === 'timestamp') f.rfq.updatedAt = new Date(at.getTime() + 1);
    for (const row of [f.bid, f.current]) {
      if (change === 'supplier') row.supplierOrganizationId = 'ORG_OTHER';
      if (change === 'revision') row.revision++;
      if (change === 'commitment') row.contentCommitment = 'altered';
    }
    await expect(f.call()).rejects.toMatchObject(unverifiedOpening);
    expect(f.fetchStanding).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.records).toHaveLength(0);
    expectConflictAudit(f, approve);
  });
  it.each([false, true])(
    'revalidates both proofs after the lock wait (replay %s)',
    async (replay) => {
      const f = await fixture();
      if (replay) await f.call();
      f.repository.lockRfq.mockImplementationOnce(async () => {
        if (replay) f.proofs[0]!.requestHash = 'altered';
        else f.proofs.pop();
        return f.locked;
      });
      await expect(f.call()).rejects.toMatchObject({ status: 409 });
      expect(f.records).toHaveLength(replay ? 1 : 0);
      expect(f.saved.size).toBe(replay ? 1 : 0);
      expect(f.enqueue.mock.calls.map(([, event]) => event.payload.outcome)).toEqual(
        replay ? ['QUALIFIED', 'DENIED'] : ['DENIED'],
      );
    },
  );

  it('binds one permanent decision to the exact opened revision and emits a minimal event in the fenced transaction', async () => {
    const f = await fixture();
    const receipt = await f.call();
    expect(receipt).toEqual({
      rfqId: id,
      quotationId,
      revision: 2,
      decision: 'QUALIFIED',
      decisionCommandTag: expect.stringMatching(/^[0-9a-f]{64}$/),
      decidedAt: asOf,
    });
    expect(f.fetchStanding).toHaveBeenCalledWith(supplier);
    expect(f.outside).not.toHaveBeenCalledWith(true);
    expect(f.repository.lockRfq).toHaveBeenCalledWith(f.tx, organizationId, id);
    expect(f.hold.mock.invocationCallOrder[0]).toBeLessThan(
      f.repository.lockRfq.mock.invocationCallOrder[0]!,
    );
    expect(f.tx.quotation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId, rfqId: id },
        orderBy: { id: 'asc' },
        take: MAX_INVITEES_LIMIT + 1,
      }),
    );
    expect(f.records[0]).toMatchObject({
      organizationId,
      key: quotationId,
      responseBody: { actorId, command: approve, eligibleAsOf: asOf },
    });
    expect(f.enqueue).toHaveBeenCalledWith(f.tx, {
      organizationId,
      aggregateId: id,
      eventName: 'RFQ_QUALIFICATION',
      occurredAt: at,
      payload: {
        organizationId,
        actorId,
        rfqId: id,
        rfqVersion: 3,
        quotationId,
        outcome: 'QUALIFIED',
      },
    });
    await expect(f.call()).resolves.toEqual(receipt);
    await expect(f.call(approve, {}, 'after-expiry')).resolves.toEqual({
      ...receipt,
      decisionCommandTag: expectedDecisionTag('after-expiry', actorId, 'QUALIFIED', null),
    });
    expect(f.records).toHaveLength(1);
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    expect(f.fetchStanding).toHaveBeenCalledTimes(1);
  });
  it.each([approve, reject])(
    'fails closed after losing the $qualified decision',
    async (command) => {
      const f = await fixture();
      const first = await f.call(command);
      await expect(f.call(command)).resolves.toEqual(first);
      if (first.decision === 'SCORED') throw new Error('Expected qualification receipt');
      await expect(f.call(command, {}, 'fresh-key')).resolves.toEqual({
        ...first,
        decisionCommandTag: expectedDecisionTag(
          'fresh-key',
          actorId,
          first.decision,
          command.qualified ? null : command.reasonCode,
        ),
      });
      f.records.shift();
      const opposite = command.qualified ? reject : approve;
      await expect(f.call(opposite, {}, 'opposing-key')).rejects.toMatchObject({ status: 500 });
      await expect(f.call(command)).rejects.toMatchObject({ status: 500 });
      await expect(f.call(command, {}, 'retry-key')).rejects.toMatchObject({ status: 500 });
      await expect(f.call(score, {}, 'score-key')).rejects.toMatchObject({ status: 500 });
      expect(f.records).toHaveLength(0);
      expect(f.saved.size).toBe(2);
      expect(f.enqueue).toHaveBeenCalledTimes(1);
    },
  );
  it('serializes opposing commands to one receipt and one decision event', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([f.call(), f.call(reject, {}, 'opposing-key')]);
    const winners = results.filter((r) => r.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    expect(results).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining({ status: 409 }),
    });
    const winner = winners[0]!.value;
    if (!('decisionCommandTag' in winner)) throw new Error('Expected decision receipt');
    const { decisionCommandTag, ...stored } = winner;
    expect(decisionCommandTag).toMatch(/^[0-9a-f]{64}$/);
    expect([...f.saved.values()]).toEqual([stored]);
    expect(f.records).toHaveLength(1);
    expect(f.heads).toHaveLength(winner.decision === 'QUALIFIED' ? 1 : 0);
    expect(f.enqueue.mock.calls.map(([, event]) => event.payload.outcome).sort()).toEqual(
      ['DENIED', winner.decision].sort(),
    );
    expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
  });

  it('refuses a lost pending head under lock before any decision or claim completion', async () => {
    const f = await fixture();
    f.repository.lockRfq.mockImplementationOnce(async () => {
      f.evidence.pop();
      return f.locked;
    });
    await expect(f.call()).rejects.toMatchObject({ status: 500 });
    expect(f.fetchStanding).toHaveBeenCalledTimes(1);
    expect(f.records).toHaveLength(0);
    expect(f.saved.size).toBe(0);
    expect(f.enqueue).not.toHaveBeenCalled();
  });

  it('requires the authenticated pending hash when committing the decision', async () => {
    const f = await fixture();
    const head = f.evidence[0]!;
    f.tx.idempotencyKey.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(f.call(reject)).rejects.toMatchObject({ status: 500 });
    expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId,
          endpoint: head.endpoint,
          key: quotationId,
          requestHash: head.requestHash,
        }),
      }),
    );
    expect(f.records).toHaveLength(0);
    expect(f.saved.size).toBe(0);
    expect(f.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    'missing result',
    'missing tenant',
    'missing actor',
    'missing decision',
    'missing digest',
    'missing standing time',
    'missing decision time',
    'missing expiry',
    'tenant',
    'endpoint',
    'quotation',
    'claim',
    'digest',
    'state',
    'status',
    'actor',
    'decision',
    'reason',
    'standing time',
    'decision time',
    'expiry',
  ])(
    'rolls back a damaged qualification receipt before scoring or publication: %s',
    async (field) => {
      const f = await fixture();
      const pending = { ...f.evidence[0]! };
      const command = field === 'reason' ? reject : approve;
      f.tx.idempotencyKey.create.mockImplementationOnce(async ({ data }) => {
        f.records.push(data);
        if (field === 'missing result') return null;
        // Mutate the write input itself to catch shared command and Date references.
        const body = data.responseBody as {
          actorId: string;
          command: Qualification;
          eligibleAsOf: string | null;
        };
        if (field === 'missing tenant') Reflect.deleteProperty(data, 'organizationId');
        if (field === 'missing actor') Reflect.deleteProperty(body, 'actorId');
        if (field === 'missing decision') Reflect.deleteProperty(body.command, 'qualified');
        if (field === 'missing digest') Reflect.deleteProperty(data, 'requestHash');
        if (field === 'missing standing time') Reflect.deleteProperty(body, 'eligibleAsOf');
        if (field === 'missing decision time') Reflect.deleteProperty(data, 'createdAt');
        if (field === 'missing expiry') Reflect.deleteProperty(data, 'expiresAt');
        if (field === 'tenant') data.organizationId = supplier;
        if (field === 'endpoint') data.endpoint = EVALUATE_ENDPOINT;
        if (field === 'quotation') data.key = absentId;
        if (field === 'claim') data.claimToken = randomUUID();
        if (field === 'digest') data.requestHash += '1';
        if (field === 'state') data.state = 'IN_PROGRESS';
        if (field === 'status') data.responseStatus = 200;
        if (field === 'actor') body.actorId = 'USR_TWO';
        if (field === 'decision') body.command.qualified = false;
        if (field === 'reason' && !body.command.qualified) body.command.reasonCode = 'OTHER';
        if (field === 'standing time') body.eligibleAsOf = null;
        if (field === 'decision time') data.createdAt.setTime(at.getTime() + 1);
        if (field === 'expiry') data.expiresAt.setTime(at.getTime());
        return data;
      });

      await expect(f.call(command)).rejects.toMatchObject({
        status: 500,
        code: 'INTERNAL_ERROR',
        message: 'Persisted RFQ qualification receipt is inconsistent',
      });
      expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      expect(f.tx.idempotencyKey.create).toHaveBeenCalledTimes(1);
      expect(f.evidence).toEqual([pending]);
      expect(f.records).toHaveLength(0);
      expect(f.heads).toHaveLength(0);
      expect(f.enqueue).not.toHaveBeenCalled();
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.saved.size).toBe(0);

      const receipt = await f.call(command);
      await expect(f.call(command)).resolves.toEqual(receipt);
      expect(f.records).toHaveLength(1);
      expect(f.heads).toHaveLength(command.qualified ? 1 : 0);
      expect(f.enqueue).toHaveBeenCalledTimes(1);
      expect(f.complete).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['missing', 'both missing', 'foreign tenant', 'stale MAC', 'reset', 'body'])(
    'rejects %s qualification evidence on new keys, replay and scoring',
    async (damage) => {
      const f = await fixture();
      const head = f.evidence[0]!;
      const pending = { ...head };
      await f.call();
      await f.call(score, {}, 'score-key');
      if (damage === 'missing' || damage === 'both missing') f.evidence.pop();
      if (damage === 'both missing') f.records.shift();
      if (damage === 'foreign tenant') head.organizationId = supplier;
      if (damage === 'stale MAC') head.requestHash = pending.requestHash;
      if (damage === 'reset') Object.assign(head, pending);
      if (damage === 'body')
        f.records[0]!.responseBody = { actorId, command: reject, eligibleAsOf: null };
      await expect(f.call()).rejects.toMatchObject({ status: 500 });
      await expect(f.call(approve, {}, 'new-key')).rejects.toMatchObject({ status: 500 });
      await expect(f.call(reject, {}, 'opposing-key')).rejects.toMatchObject({ status: 500 });
      await expect(f.call(score, {}, 'score-key')).rejects.toMatchObject({ status: 500 });
      await expect(f.call(recusal, {}, 'recusal-key')).rejects.toMatchObject({ status: 500 });
      expect(f.saved.size).toBe(2);
      expect(f.enqueue).toHaveBeenCalledTimes(2);
    },
  );

  it('rejects a different authentic receipt for the same bid even with an intact MAC', async () => {
    const keys = new EnvKekProvider('v1:' + randomBytes(32).toString('base64'), 'v1');
    const f = await fixture(keys);
    const alternate = await fixture(keys);
    await f.call(reject);
    await alternate.call();
    f.records[0] = alternate.records[0]!;
    await expect(f.call(approve, {}, 'new-key')).rejects.toMatchObject({ status: 500 });
    await expect(f.call(reject)).rejects.toMatchObject({ status: 500 });
    expect(f.saved.size).toBe(1);
    expect(f.enqueue).toHaveBeenCalledTimes(1);
  });

  it('preserves a competing decision committed during the remote standing check', async () => {
    const f = await fixture();
    f.fetchStanding.mockImplementationOnce(async () => {
      await f.call(reject, { userId: 'USR_TWO' }, 'competing-key');
      return f.standing;
    });
    await expect(f.call()).rejects.toMatchObject({ status: 409 });
    expect(f.repository.lockRfq).toHaveBeenCalledTimes(2);
    expect(f.records).toHaveLength(1);
    expect(f.records[0]?.responseBody).toEqual({
      actorId: 'USR_TWO',
      identity: {
        issuer: expect.stringMatching(/^[0-9a-f]{64}$/),
        subject: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
      command: reject,
      eligibleAsOf: null,
    });
    expect(f.enqueue.mock.calls.map(([, event]) => event.payload.outcome)).toEqual([
      'DISQUALIFIED',
      'DENIED',
    ]);
  });
  it('does not replace a disqualification or let a different actor adopt it', async () => {
    const f = await fixture();
    await expect(f.call(reject)).resolves.toMatchObject({ decision: 'DISQUALIFIED' });
    await expect(f.call(approve, {}, 'second-key')).rejects.toMatchObject({ status: 409 });
    await expect(f.call(reject, { userId: 'USR_TWO' }, 'third-key')).rejects.toMatchObject({
      status: 409,
    });
    expect(f.records).toHaveLength(1);
    expect(f.records[0]?.responseBody).toEqual({
      actorId,
      identity: {
        issuer: expect.stringMatching(/^[0-9a-f]{64}$/),
        subject: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
      command: reject,
      eligibleAsOf: null,
    });
    expect(f.fetchStanding).not.toHaveBeenCalled();
  });
  it.each(['buyer', 'quotation', 'other RFQ', 'service'])(
    'returns a silent 404 for foreign %s',
    async (which) => {
      const f = await fixture();
      if (which === 'buyer') f.rfq.organizationId = supplier;
      if (which === 'quotation') f.bid.organizationId = supplier;
      if (which === 'other RFQ') f.bid.rfqId = 'another';
      await expect(
        f.call(approve, which === 'service' ? { authType: 'SERVICE' } : {}),
      ).rejects.toMatchObject({ status: 404 });
      expect(f.enqueue).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.fetchStanding).not.toHaveBeenCalled();
    },
  );
  it.each([
    'SUPPLIER',
    'UNION_ADMIN',
    'SYSTEM_ADMIN',
    'AUDITOR',
    'missing role',
    'live role',
    'token conflict',
    'live conflict',
    'issuer',
  ])('audits and blocks %s before key access', async (which) => {
    const f = await fixture();
    const ctx: { roles?: string[]; organizationIds?: string[] } = {};
    if (which === 'missing role') ctx.roles = ['PROCUREMENT_USER'];
    else if (which === 'live role') f.live.memberships = [];
    else if (which === 'token conflict') ctx.organizationIds = [organizationId, supplier];
    else if (which === 'live conflict')
      f.live.memberships.push({ organizationId: 'ORG_WITHDRAWN', roles: [] });
    else if (which === 'issuer') f.env.PROCUREMENT_COI_RULES.push('EVALUATOR_NOT_RFQ_ISSUER');
    else ctx.roles = [...roles, which];
    await expect(f.call(approve, ctx)).rejects.toMatchObject(
      which.endsWith(' conflict') ? bidderConflict : { status: 403 },
    );
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.enqueue).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({ payload: expect.objectContaining({ outcome: 'DENIED' }) }),
    );
  });
  it('rechecks live membership after a replay wait', async () => {
    const f = await fixture();
    await f.call();
    f.read.mockResolvedValueOnce(f.live).mockResolvedValueOnce({ asOf, memberships: [] });
    await expect(f.call()).rejects.toMatchObject({ status: 403 });
    expect(f.records).toHaveLength(1);
  });

  function delayQualificationRead(f: Awaited<ReturnType<typeof fixture>>, ageMs: number): Date {
    const finishedAt = new Date(at.getTime() + ageMs);
    const lookup = f.tx.idempotencyKey.findMany;
    const read = lookup.getMockImplementation()!;
    lookup.mockImplementation(async (args) => {
      const evidence = await read(args);
      // Membership is fresh through authorization and the lock, until the evidence read finishes.
      if (typeof args.where.endpoint !== 'string') f.now.mockResolvedValue(finishedAt);
      return evidence;
    });
    return finishedAt;
  }

  it.each([30_001, 60_001])(
    'audits and refuses replay when membership ages to %i ms during qualification lookup',
    async (ageMs) => {
      const f = await fixture();
      const receipt = await f.call();
      const finishedAt = delayQualificationRead(f, ageMs);
      await expect(f.call()).rejects.toMatchObject({ status: 503, code: 'UPSTREAM_UNAVAILABLE' });
      expect(f.enqueue).toHaveBeenLastCalledWith(f.tx, {
        eventName: 'RFQ_QUALIFICATION',
        organizationId,
        aggregateId: id,
        occurredAt: finishedAt,
        payload: {
          rfqId: id,
          organizationId,
          actorId,
          rfqVersion: f.rfq.version,
          outcome: 'DENIED',
          refusalCode: 'UPSTREAM_UNAVAILABLE',
        },
      });

      f.read.mockResolvedValue({ ...f.live, asOf: finishedAt.toISOString() });
      await expect(f.call()).resolves.toEqual(receipt);
      expect(f.records).toHaveLength(1);
      expect(f.saved.size).toBe(1);
      expect(f.fetchStanding).toHaveBeenCalledTimes(1);
      expect(f.enqueue).toHaveBeenCalledTimes(2);
    },
  );

  it.each([29_999, 30_000])(
    'returns the original receipt once membership reaches %i ms during qualification lookup',
    async (ageMs) => {
      const f = await fixture();
      const receipt = await f.call();
      delayQualificationRead(f, ageMs);
      await expect(f.call()).resolves.toEqual(receipt);
      expect(f.records).toHaveLength(1);
      expect(f.enqueue).toHaveBeenCalledTimes(1);
      expect(f.fetchStanding).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['suspended', 'contracting only'])(
    'refuses %s suppliers without writing a decision',
    async (which) => {
      const f = await fixture();
      if (which === 'suspended')
        f.standing.suspensions.push({ suspensionId: 'x', suspendedAt: asOf, reinstatedAt: null });
      else {
        f.standing.goodsSupplyApprovedAt = null;
        f.standing.contractingApprovedAt = asOf;
      }
      await expect(f.call()).rejects.toMatchObject({
        status: 422,
        details: [expect.objectContaining({ code: 'SUPPLIER_NOT_ELIGIBLE' })],
      });
      expect(f.repository.lockRfq).not.toHaveBeenCalled();
      expect(f.records).toHaveLength(0);
    },
  );
  it.each(['supplier', 'identity', 'wrong supplier', 'expired standing', 'expired membership'])(
    'fails closed on %s and permits retry',
    async (which) => {
      const f = await fixture();
      if (which === 'supplier')
        f.fetchStanding.mockRejectedValueOnce(RastaError.upstreamUnavailable('supplier-service'));
      if (which === 'identity') f.read.mockRejectedValueOnce(new Error('offline'));
      if (which === 'wrong supplier')
        f.fetchStanding.mockResolvedValueOnce({ ...f.standing, organizationId });
      if (which.startsWith('expired'))
        f.repository.lockRfq.mockImplementationOnce(async () => {
          f.now.mockResolvedValueOnce(
            new Date(at.getTime() + (which === 'expired standing' ? 16000 : 31000)),
          );
          return f.locked;
        });
      await expect(f.call()).rejects.toMatchObject({ status: 503 });
      expect(f.records).toHaveLength(0);
      await expect(f.call()).resolves.toMatchObject({ decision: 'QUALIFIED' });
    },
  );
  it.each([
    'withdrawn',
    'late withdrawal',
    'late close',
    'version',
    'revision',
    'supplier',
    'commitment',
  ])('blocks %s even across the lock wait', async (which) => {
    const f = await fixture();
    if (which === 'withdrawn') f.bid.status = 'WITHDRAWN';
    if (which === 'late withdrawal') f.current.withdrawnAt = at;
    if (which === 'late close') f.locked.status = 'EVALUATED';
    if (which === 'version') f.locked.version++;
    if (which === 'revision') f.current.revision++;
    if (which === 'supplier') f.current.supplierOrganizationId = 'ORG_OTHER';
    if (which === 'commitment') f.current.contentCommitment = 'changed';
    await expect(f.call()).rejects.toMatchObject({ status: 409 });
    if (which === 'late close') expect(f.tx.quotation.findMany).toHaveBeenCalledTimes(2);
    expect(f.records).toHaveLength(0);
  });
  describe.each([false, true])('affiliation after a claim wait (replay %s)', (replay) => {
    it.each([false, true])('checks proof before conflict (valid %s)', async (valid) => {
      const f = await fixture();
      if (replay) await f.call();
      const saved = new Map(f.saved);
      f.fetchStanding.mockClear();
      f.enqueue.mockClear();
      f.tx.idempotencyKey.create.mockClear();
      f.tx.idempotencyKey.updateMany.mockClear();
      f.read.mockResolvedValueOnce(f.live).mockImplementationOnce(async () => {
        if (!valid) f.withdrawn.revision++;
        return {
          asOf,
          memberships: [
            ...f.live.memberships,
            { organizationId: f.withdrawn.supplierOrganizationId, roles: [] },
          ],
        };
      });
      await expect(f.call()).rejects.toMatchObject(valid ? bidderConflict : unverifiedOpening);
      if (!valid) expectConflictAudit(f, approve);
      expect(f.fetchStanding).not.toHaveBeenCalled();
      expect(f.tx.idempotencyKey.create).not.toHaveBeenCalled();
      expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
      expect(f.saved).toEqual(saved);
    });
  });
  it('rechecks all bidder organizations under lock', async () => {
    const f = await fixture();
    f.repository.lockRfq.mockImplementationOnce(async () => {
      f.live.memberships.push({ organizationId: f.withdrawn.supplierOrganizationId, roles: [] });
      return f.locked;
    });
    await expect(f.call()).rejects.toMatchObject(bidderConflict);
    expect(f.records).toHaveLength(0);
  });
  it.each(['MAC', 'receipt', 'revision'])('rejects altered %s on replay', async (which) => {
    const f = await fixture();
    await f.call();
    if (which === 'MAC') f.records[0]!.requestHash = 'invalid';
    if (which === 'receipt') f.saved.get('first-key')!.decision = 'DISQUALIFIED';
    if (which === 'revision') f.bid.revision++;
    await expect(f.call()).rejects.toMatchObject({ status: which === 'revision' ? 409 : 500 });
    expect(f.records).toHaveLength(1);
  });
  it('accepts only closed reasons on negative decisions and no supplier or price override', () => {
    for (const value of [approve, reject]) expect(qualificationSchema.parse(value)).toEqual(value);
    for (const value of [
      { ...reject, reasonCode: undefined },
      { ...reject, reasonCode: 'free text' },
      { ...approve, reasonCode: 'OTHER' },
      { ...approve, supplier },
      { ...approve, price: '1' },
      { ...approve, kind: 'SCORE' },
    ])
      expect(qualificationSchema.safeParse(value).success).toBe(false);
  });
});

describe('RFQ scoring and recusal (ADR-070 §5)', () => {
  const other = { userId: 'USR_TWO', subject: 'sub2' };

  it('binds only the HTTP receipt to the authenticated evaluator and exact decision on commit and replay', async () => {
    const key = 'decision-key';
    const tags = new Set<string>();
    for (const [command, decision, reason] of [
      [approve, 'QUALIFIED', null],
      [reject, 'DISQUALIFIED', 'NOT_ELIGIBLE'],
      [{ ...reject, reasonCode: 'OTHER' }, 'DISQUALIFIED', 'OTHER'],
      [recusal, 'RECUSED', 'CONFLICT_OF_INTEREST'],
      [{ ...recusal, reasonCode: 'OTHER' }, 'RECUSED', 'OTHER'],
    ] as const) {
      for (const actor of [{ userId: actorId }, other]) {
        const f = await fixture();
        if (command.kind === 'RECUSAL') await f.call();
        const result = await f.call(command, actor, key);
        const decisionCommandTag = expectedDecisionTag(key, actor.userId, decision, reason);
        expect(evaluationResultSchema.parse(result)).toEqual({
          rfqId: id,
          quotationId,
          revision: 2,
          decidedAt: asOf,
          decision,
          decisionCommandTag,
        });
        expect(tags.has(decisionCommandTag)).toBe(false);
        tags.add(decisionCommandTag);
        await expect(f.call(command, actor, key)).resolves.toEqual(result);
        expect(f.saved.get(key)).not.toHaveProperty('decisionCommandTag');
        expect(f.enqueue).toHaveBeenCalledTimes(command.kind === 'RECUSAL' ? 2 : 1);
        expect(JSON.stringify(f.enqueue.mock.calls.map(([, event]) => event))).not.toContain(
          decisionCommandTag,
        );
      }
    }
  });

  const correction: Scoring = { ...score, expectedRevision: 1, scoreScaled: 900 };
  it.each([
    'missing result',
    'missing sequence',
    'missing tenant',
    'missing evaluator',
    'missing score',
    'missing digest',
    'sequence',
    'tenant',
    'endpoint',
    'claim',
    'digest',
    'state',
    'status',
    'evaluator',
    'issuer',
    'subject',
    'quotation',
    'criterion',
    'revision',
    'score',
    'recusal reason',
    'decision time',
    'expiry',
  ])(
    'rolls back a damaged scoring entry before publication or claim completion: %s',
    async (field) => {
      const f = await fixture();
      await f.call();
      await f.call(score, {}, 'original');
      const prior = { ...f.heads[0]! };
      const records = [...f.records];
      const command = field === 'recusal reason' ? { ...recusal } : { ...correction };
      const key = 'revision-key';
      f.enqueue.mockClear();
      f.complete.mockClear();
      f.tx.idempotencyKey.create.mockImplementationOnce(async ({ data }) => {
        expect(f.heads[0]!.responseBody).toMatchObject({ count: 2 });
        f.records.push(data);
        if (field === 'missing result') return null;
        // Return the same mutated input to catch shared command and Date references.
        const body = data.responseBody as {
          actorId: string;
          issuer: string;
          subject: string;
          command: Scoring;
        };
        if (field === 'missing sequence') Reflect.deleteProperty(data, 'key');
        if (field === 'missing tenant') Reflect.deleteProperty(data, 'organizationId');
        if (field === 'missing evaluator') Reflect.deleteProperty(body, 'actorId');
        if (field === 'missing score') Reflect.deleteProperty(body.command, 'scoreScaled');
        if (field === 'missing digest') Reflect.deleteProperty(data, 'requestHash');
        if (field === 'sequence') data.key = records[1]!.key;
        if (field === 'tenant') data.organizationId = supplier;
        if (field === 'endpoint') data.endpoint = EVALUATE_ENDPOINT;
        if (field === 'claim') data.claimToken = randomUUID();
        if (field === 'digest') data.requestHash += '1';
        if (field === 'state') data.state = 'IN_PROGRESS';
        if (field === 'status') data.responseStatus = 200;
        if (field === 'evaluator') body.actorId = other.userId;
        if (field === 'issuer') body.issuer = '0'.repeat(64);
        if (field === 'subject') body.subject = '0'.repeat(64);
        if (field === 'quotation') body.command.quotationId = absentId;
        if (body.command.kind === 'SCORE') {
          if (field === 'criterion') body.command.criterionCode = 'pass';
          if (field === 'revision') body.command.expectedRevision = 0;
          if (field === 'score') body.command.scoreScaled = 0;
        } else if (field === 'recusal reason') body.command.reasonCode = 'OTHER';
        if (field === 'decision time') data.createdAt.setTime(at.getTime() + 1);
        if (field === 'expiry') data.expiresAt.setTime(at.getTime());
        return data;
      });

      await expect(f.call(command, {}, key)).rejects.toMatchObject({
        status: 500,
        code: 'INTERNAL_ERROR',
        message: 'Persisted RFQ scoring entry is inconsistent',
      });
      expect(f.heads).toEqual([prior]);
      expect(f.records).toEqual(records);
      expect(f.enqueue).not.toHaveBeenCalled();
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.saved.has(key)).toBe(false);

      const receipt = await f.call(command, {}, key);
      expect(receipt).toMatchObject(
        command.kind === 'SCORE'
          ? { decision: 'SCORED', scoreRevision: 2 }
          : { decision: 'RECUSED' },
      );
      await expect(f.call(command, {}, key)).resolves.toEqual(receipt);
      expect(f.records).toHaveLength(records.length + 1);
      expect(f.enqueue).toHaveBeenCalledTimes(1);
      expect(f.complete).toHaveBeenCalledTimes(1);
    },
  );

  it.each([recusal, correction])(
    'rejects replay of a surviving score and reuse of sequence two after losing the last $kind',
    async (last) => {
      const f = await fixture();
      await f.call();
      const first = await f.call(score, {}, 'first');
      const second = await f.call(last, {}, 'second');
      await expect(f.call(score, {}, 'first')).resolves.toEqual(first);
      await expect(f.call(last, {}, 'second')).resolves.toEqual(second);
      expect(f.records.pop()?.responseBody).toMatchObject({ command: last });
      await expect(f.call(score, {}, 'first')).rejects.toMatchObject({ status: 500 });
      await expect(f.call(correction, {}, 'new')).rejects.toMatchObject({ status: 500 });
      expect(f.records).toHaveLength(2);
      expect(f.enqueue).toHaveBeenCalledTimes(3);
      expect(f.saved.has('new')).toBe(false);
    },
  );

  it('refuses to restart scoring after complete deletion of the decision log', async () => {
    const f = await fixture();
    await f.call();
    await f.call(score, {}, 'first');
    await f.call(recusal, {}, 'out');
    f.records.splice(1);
    await expect(f.call(score, {}, 'new')).rejects.toMatchObject({ status: 500 });
    await expect(f.call(recusal, {}, 'out')).rejects.toMatchObject({ status: 500 });
    expect(f.records).toHaveLength(1);
    expect(f.enqueue).toHaveBeenCalledTimes(3);
  });

  it('pins the exact tail even when another individually authentic decision has the same sequence', async () => {
    const f = await fixture();
    await f.call();
    const initial = { ...f.heads[0]! };
    await f.call(recusal, {}, 'out');
    const recused = { ...f.heads[0]! };
    // Simulate two valid branches from the same qualification, then mix their evidence.
    f.records.pop();
    f.heads[0] = initial;
    await f.call(score, {}, 'first');
    f.heads[0] = recused;
    await expect(f.call(score, {}, 'first')).rejects.toMatchObject({ status: 500 });
    await expect(f.call(correction, {}, 'new')).rejects.toMatchObject({ status: 500 });
  });

  it.each(['missing', 'foreign tenant', 'forged reset'])(
    'never seeds scoring from a %s head, including after a qualification retry',
    async (damage) => {
      const f = await fixture();
      await f.call();
      f.tx.idempotencyKey.updateMany.mockClear();
      expect(f.heads).toMatchObject([
        {
          organizationId,
          key: quotationId,
          responseBody: { count: 0, tailDigest: null },
        },
      ]);
      await f.call(recusal, {}, 'out');
      f.records.pop();
      if (damage === 'missing') f.heads.pop();
      if (damage === 'foreign tenant') f.heads[0]!.organizationId = supplier;
      if (damage === 'forged reset') f.heads[0]!.responseBody = { count: 0, tailDigest: null };
      await f.call(approve, {}, 'after-expiry');
      await expect(f.call(score, {}, 'new')).rejects.toMatchObject({ status: 500 });
      expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      expect(f.records).toHaveLength(1);
      expect(f.enqueue).toHaveBeenCalledTimes(2);
    },
  );

  it('requires exactly one matching head update before appending or completing a claim', async () => {
    const f = await fixture();
    await f.call();
    f.tx.idempotencyKey.updateMany.mockClear();
    const initial = { ...f.heads[0]! };
    f.tx.idempotencyKey.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(f.call(score, {}, 'first')).rejects.toMatchObject({ status: 500 });
    expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId,
          endpoint: initial.endpoint,
          key: quotationId,
          requestHash: initial.requestHash,
          state: 'COMPLETED',
        },
      }),
    );
    expect(f.records).toHaveLength(1);
    expect(f.saved.has('first')).toBe(false);
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    const receipt = await f.call(score, {}, 'first');
    const updated = { ...f.heads[0]! };
    expect(updated.responseBody).toEqual({
      count: 1,
      tailDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    await expect(f.call(score, {}, 'first')).resolves.toEqual(receipt);
    expect(f.heads).toEqual([updated]);
    expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(2);
  });

  it.each([score, recusal])('requires opening evidence on $kind replay', async (command) => {
    const f = await fixture();
    await f.call();
    await f.call(command, {}, 'scoring');
    f.repository.lockRfq.mockImplementationOnce(async () => {
      f.proofs.pop();
      return f.locked;
    });
    await expect(f.call(command, {}, 'scoring')).rejects.toMatchObject({ status: 409 });
    expect(f.enqueue.mock.calls.map(([, event]) => event.payload.outcome)).toEqual([
      'QUALIFIED',
      command.kind === 'SCORE' ? 'SCORED' : 'RECUSED',
      'DENIED',
    ]);
  });

  it.each([score, recusal])(
    'blocks the issuer from submitting $kind under a second ID',
    async (command) => {
      const f = await fixture();
      await f.issue();
      await f.call();
      await expect(f.call(command, { subject: 'issuer-subject' }, 'scoring')).rejects.toMatchObject(
        {
          status: 403,
          details: [{ code: 'CONFLICT_OF_INTEREST' }],
        },
      );
      expect(f.execute).toHaveBeenCalledTimes(1);
    },
  );

  it('binds same-revision receipts to the criterion, scaled score and submission without storing the tag', async () => {
    const tags = new Set<string>();
    for (const [criterionCode, scoreScaled, key] of [
      ['fit', 929, 'score-key'],
      ['fit', 100, 'score-key'],
      ['pass', 100, 'score-key'],
      ['fit', 929, 'other-key'],
    ] as const) {
      const f = await fixture();
      await f.call();
      const command = { ...score, criterionCode, scoreScaled, expectedRevision: 0 };
      const result = evaluationResultSchema.parse(await f.call(command, {}, key));
      if (result.decision !== 'SCORED') throw new Error('Expected score receipt');
      expect(result.scoreRevision).toBe(1);
      expect(result.scoreCommandTag).toBe(
        createHmac('sha256', key)
          .update(
            JSON.stringify([
              'rfq-score:v1',
              organizationId,
              id,
              quotationId,
              criterionCode,
              scoreScaled,
              0,
            ]),
          )
          .digest('hex'),
      );
      expect(tags.has(result.scoreCommandTag)).toBe(false);
      tags.add(result.scoreCommandTag);
      expect(f.saved.get(key)).not.toHaveProperty('scoreCommandTag');
      await expect(f.call(command, {}, key)).resolves.toEqual(result);
      expect(f.records).toHaveLength(2);
    }
  });

  it('serializes competing corrections, preserves the first score and replays its exact receipt', async () => {
    const f = await fixture();
    await f.call();
    const first = await f.call(score, {}, 'original');
    expect(first).toEqual({
      rfqId: id,
      quotationId,
      decision: 'SCORED',
      revision: 2,
      scoreRevision: 1,
      scoreCommandTag: '98480b1b94aaede533581592d82e787713f34daec9674aaedad0249e8d3a291b',
      decidedAt: asOf,
    });
    const results = await Promise.allSettled(
      [950, 1000].map((scoreScaled, index) =>
        f.call({ ...score, scoreScaled, expectedRevision: 1 }, {}, 'correction-' + index),
      ),
    );
    expect(results).toContainEqual({
      status: 'fulfilled',
      value: {
        ...first,
        scoreRevision: 2,
        scoreCommandTag: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect(results).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining({ status: 409, code: 'OPTIMISTIC_LOCK_FAILED' }),
    });
    expect(f.repository.lockRfq).toHaveBeenCalledTimes(4);
    await expect(f.call(score, {}, 'original')).resolves.toEqual(first);
    await expect(f.call(score, { subject: 'changed' }, 'original')).rejects.toMatchObject({
      status: 403,
    });
    // Both replays must lock the RFQ before reading the previous score.
    expect(f.repository.lockRfq).toHaveBeenCalledTimes(6);
    await expect(f.call({ ...score, scoreScaled: 600 }, {}, 'original')).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    await expect(f.call(score, other, 'original')).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    await expect(f.call(score, {}, 'new-key')).rejects.toMatchObject({ status: 409 });
    expect(f.records).toHaveLength(3);
    expect(f.records[1]?.responseBody).toMatchObject({ actorId, command: score });
    expect(f.tx.rfqCriterion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId, rfqId: id } }),
    );
    expect(f.tx.idempotencyKey.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId, endpoint: 'internal:rfq-scoring:v1:' + id + ':' + quotationId },
      }),
    );
    expect(f.enqueue.mock.calls.filter(([, e]) => e.payload.outcome === 'SCORED')).toHaveLength(2);
    expect(f.enqueue.mock.calls[1]?.[1]).toEqual({
      organizationId,
      aggregateId: id,
      eventName: 'RFQ_SCORING',
      occurredAt: at,
      payload: {
        rfqId: id,
        organizationId,
        quotationId,
        actorId,
        rfqVersion: 3,
        outcome: 'SCORED',
      },
    });
    expect(f.repository.lockRfq).toHaveBeenCalledTimes(7);
  });

  it('keeps the active slot when another person recuses and rejects cross-claim re-entry', async () => {
    const f = await fixture();
    await f.call();
    await f.call(score, {}, 'active');
    await f.call(recusal, other, 'out');
    await expect(
      f.call(score, { userId: 'sub2', subject: 'third' }, 'alias'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      f.call(score, { userId: 'USR_3', subject: 'third' }, 'third'),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      f.call({ ...score, expectedRevision: 1 }, {}, 'correction'),
    ).resolves.toMatchObject({ scoreRevision: 2 });
  });

  it('allows only one active person and releases only their own slot on irreversible recusal', async () => {
    const f = await fixture();
    await f.call();
    await f.call(score, {}, 'score');
    await expect(f.call(score, other, 'second')).rejects.toMatchObject({ status: 409 });
    await expect(f.call(recusal, { userId: 'ALIAS' }, 'alias')).rejects.toMatchObject({
      status: 403,
    });
    await expect(f.call(score, { ...other, issuer: 'unrelated' }, 'unknown')).rejects.toMatchObject(
      { status: 422 },
    );
    await expect(f.call(score, { subject: 'changed' }, 'changed')).rejects.toMatchObject({
      status: 403,
    });
    const receipt = await f.call(recusal, {}, 'out');
    expect(receipt.decision).toBe('RECUSED');
    await expect(f.call(recusal, {}, 'out')).resolves.toEqual(receipt);
    await expect(f.call(score, { userId: 'ALIAS' }, 'back')).rejects.toMatchObject({ status: 403 });
    await expect(f.call(recusal, {}, 'again')).rejects.toMatchObject({ status: 403 });
    await expect(f.call(score, other, 'new')).resolves.toMatchObject({ scoreRevision: 1 });
    expect(f.records).toHaveLength(4);
    expect(JSON.stringify(f.enqueue.mock.calls.map(([, e]) => e))).not.toContain(
      recusal.reasonCode,
    );
  });

  it.each([score, recusal])(
    'rejects $kind without verified qualification or after evaluation under lock',
    async (command) => {
      const f = await fixture();
      await expect(f.call(command)).rejects.toMatchObject({ status: 422 });
      await f.call(reject);
      await expect(f.call(command, {}, 'disqualified')).rejects.toMatchObject({ status: 422 });
      f.records[0]!.requestHash = 'invalid';
      await expect(f.call(command, {}, 'tampered')).rejects.toMatchObject({ status: 500 });
      const g = await fixture();
      await g.call();
      g.locked.status = 'EVALUATED';
      await expect(g.call(command, {}, 'late')).rejects.toMatchObject({ status: 409 });
      expect(g.records).toHaveLength(1);
      expect(f.records).toHaveLength(1);
    },
  );

  it.each([score, recusal])(
    'checks buyer, live bidder conflicts, platform identity and fresh membership for $kind',
    async (command) => {
      const f = await fixture();
      await f.call();
      await expect(f.call(command, { organizationId: supplier }, 'tenant')).rejects.toMatchObject({
        status: 404,
      });
      await expect(f.call(command, { platformUserId: false }, 'person')).rejects.toMatchObject({
        status: 403,
      });
      await expect(f.call(command, { subject: '' }, 'unknown')).rejects.toMatchObject({
        status: 422,
      });
      await expect(f.call(command, { roles: ['AUDITOR'] }, 'role')).rejects.toMatchObject({
        status: 403,
      });
      await expect(
        f.call(command, { organizationIds: [organizationId, supplier] }, 'bidder'),
      ).rejects.toMatchObject({ status: 403 });
      f.repository.lockRfq.mockImplementationOnce(async () => {
        f.now.mockResolvedValueOnce(new Date(at.getTime() + 31000));
        return f.locked;
      });
      await expect(f.call(command, {}, 'stale')).rejects.toMatchObject({ status: 503 });
      await f.call(command, {}, 'accepted');
      f.live.memberships.push({ organizationId: supplier, roles: [] });
      await expect(f.call(command, {}, 'accepted')).rejects.toMatchObject({ status: 403 });
      await expect(f.call(command, {}, 'new')).rejects.toMatchObject({ status: 403 });
      expect(f.records).toHaveLength(2);
      expect(f.enqueue.mock.calls.at(-1)?.[1]).toMatchObject({
        eventName: 'RFQ_SCORING',
        payload: { outcome: 'DENIED', refusalCode: 'FORBIDDEN' },
      });
    },
  );

  it('uses the frozen criteria and independent cell revisions and rejects altered history on replay or correction', async () => {
    const f = await fixture();
    await f.call();
    for (const [criterionCode, scoreScaled] of [
      ['unknown', 0],
      ['pass', 50],
      ['fit', 1001],
    ] as const) {
      await expect(
        f.call({ ...score, criterionCode, scoreScaled }, {}, criterionCode),
      ).rejects.toMatchObject({ status: 422 });
    }
    await f.call({ ...score, scoreScaled: 1000 }, {}, 'maximum');
    await f.call({ ...score, criterionCode: 'pass', scoreScaled: 0 }, {}, 'fail');
    await expect(
      f.call(
        { ...score, criterionCode: 'pass', scoreScaled: 100, expectedRevision: 1 },
        {},
        'pass',
      ),
    ).resolves.toMatchObject({ scoreRevision: 2 });
    f.criteria[0]!.maxScore++;
    await expect(f.call(score, {}, 'tampered')).rejects.toMatchObject({ status: 500 });
    f.criteria[0]!.maxScore--;
    f.records[1]!.requestHash = 'invalid';
    await expect(f.call({ ...score, scoreScaled: 1000 }, {}, 'maximum')).rejects.toMatchObject({
      status: 500,
    });
    await expect(f.call(recusal, {}, 'out')).rejects.toMatchObject({ status: 500 });
    expect(f.records).toHaveLength(4);
  });
});

describe('buyer evaluation matrix', () => {
  const tag = (bid = quotationId, actor = actorId) =>
    createHash('sha256')
      .update(JSON.stringify(['rfq-disqualification:v1', organizationId, actor, id, bid]))
      .digest('hex');
  const row = { quotationId, totalScaled: '6200000', rank: 1, tied: false };
  const empty = { rfqId: id, ready: false, rows: [], ownScoring: [] };
  const fit = (revision: number) => ({ criterionCode: 'fit', revision });
  const own = (bid = quotationId, revision = 1) => ({
    quotationId: bid,
    revisions: [fit(revision), { criterionCode: 'pass', revision: 1 }],
  });
  const other = { userId: 'USR_TWO', subject: 'sub2' };

  it('distinguishes pending, disqualified and incomplete without exposing any partial score', async () => {
    const f = await fixture();
    await expect(f.matrix()).resolves.toEqual({
      ...empty,
      readinessBlockedBy: 'PENDING_QUALIFICATION',
    });
    await f.call(reject);
    await expect(f.matrix()).resolves.toEqual({
      ...empty,
      readinessBlockedBy: 'NO_QUALIFIED_QUOTATIONS',
    });
    const g = await fixture();
    await g.call();
    await g.call(score, {}, 'fit');
    await expect(g.matrix()).resolves.toEqual({
      ...empty,
      ownScoring: [{ quotationId, revisions: [fit(1)] }],
      readinessBlockedBy: 'INCOMPLETE_SCORING',
    });
  });

  it('confirms only the requested disqualification for the original evaluator without a second write', async () => {
    const f = await fixture(undefined, true);
    const pending = {
      ...empty,
      readinessBlockedBy: 'PENDING_QUALIFICATION',
      ownDisqualification: null,
    };
    await expect(f.matrix({}, tag())).resolves.toEqual(pending);
    await f.call(reject);
    f.execute.mockClear();
    f.enqueue.mockClear();
    const confirmed = { ...pending, ownDisqualification: tag() };
    expect(evaluationMatrixSchema.parse(await f.matrix({}, tag()))).toEqual(confirmed);
    expect(f.enqueue.mock.calls.at(-1)?.[1].payload).toMatchObject({ outcome: 'READ' });
    await expect(f.matrix({}, tag(absentId))).resolves.toEqual(pending);
    await expect(f.matrix(other, tag(quotationId, other.userId))).resolves.toEqual(pending);
    for (const ctx of [other, { userId: 'USR_ALIAS' }, { subject: 'changed' }, { issuer: 'other' }])
      await expect(f.matrix(ctx, tag())).resolves.toEqual(pending);
    await expect(f.matrix({}, tag())).resolves.toEqual(confirmed);
    expect(f.execute).not.toHaveBeenCalled();
    for (const [, event] of f.enqueue.mock.calls) {
      expect(event.eventName).toBe('QUOTATION_ACCESSED');
      expect(JSON.stringify(event)).not.toContain(tag());
    }
    const decision = f.records.find((row) => row.key === quotationId)!;
    expect(decision.responseBody).toMatchObject({ actorId, command: reject });
    decision.requestHash = 'invalid';
    await expect(f.matrix({}, tag())).rejects.toMatchObject({ status: 500 });
  });

  it('requires live membership in the owning organization and a committed audit for a check', async () => {
    const f = await fixture();
    await f.call(reject);
    await expect(
      f.matrix({ organizationId: supplier, organizationIds: [supplier] }, tag()),
    ).rejects.toMatchObject({ status: 404 });
    f.enqueue.mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(f.matrix({}, tag())).rejects.toThrow('audit unavailable');
    f.live.memberships = [];
    await expect(f.matrix({}, tag())).rejects.toMatchObject({ status: 403 });
    expect(f.enqueue.mock.calls.at(-1)?.[1].payload).toMatchObject({ outcome: 'DENIED' });
  });

  it('recovers a lost receipt from verified history without disclosing it to another identity', async () => {
    const f = await fixture();
    await f.call();
    await expect(f.matrix({}, tag())).resolves.toMatchObject({ ownDisqualification: null });
    await f.call(score, {}, 'lost');
    const partial = { ...empty, readinessBlockedBy: 'INCOMPLETE_SCORING' };
    const recovered = { ...partial, ownScoring: [{ quotationId, revisions: [fit(1)] }] };
    await expect(f.matrix()).resolves.toEqual(recovered);
    expect(f.enqueue.mock.calls.at(-1)?.[1].payload).toMatchObject({ outcome: 'READ' });
    await expect(f.matrix(other)).resolves.toEqual(partial);
    await expect(f.matrix({ subject: 'changed' })).resolves.toEqual(partial);
    await expect(f.matrix({ userId: 'USR_ALIAS' })).resolves.toEqual(partial);
    await f.call(score, {}, 'lost');
    await expect(f.matrix()).resolves.toEqual(recovered);
    const correction = { ...score, expectedRevision: 1 };
    await f.call(correction, {}, 'first-tab');
    await expect(f.call({ ...correction, scoreScaled: 0 }, {}, 'stale-tab')).rejects.toMatchObject({
      status: 409,
      code: 'OPTIMISTIC_LOCK_FAILED',
    });
    await expect(f.matrix()).resolves.toEqual({
      ...partial,
      ownScoring: [{ quotationId, revisions: [fit(2)] }],
    });
  });

  it('uses the latest score, excludes withdrawals and resets readiness after recusal until a replacement is complete', async () => {
    const f = await fixture();
    await f.call();
    await f.call({ ...score, scoreScaled: 0 }, {}, 'zero');
    await f.call({ ...score, expectedRevision: 1 }, {}, 'update');
    await f.call(pass, {}, 'pass');
    await expect(f.matrix()).resolves.toEqual({
      rfqId: id,
      ready: true,
      readinessBlockedBy: null,
      ownScoring: [own(quotationId, 2)],
      rows: [row],
    });
    await f.call(recusal, {}, 'out');
    await expect(f.matrix()).resolves.toEqual({
      ...empty,
      ownScoring: [{ quotationId, revisions: null }],
      readinessBlockedBy: 'INCOMPLETE_SCORING',
    });
    await f.call({ ...score, scoreScaled: 0 }, other, 'next');
    await expect(f.matrix()).resolves.toEqual({
      ...empty,
      ownScoring: [{ quotationId, revisions: null }],
      readinessBlockedBy: 'INCOMPLETE_SCORING',
    });
    await f.call({ ...pass, scoreScaled: 0 }, other, 'zero-pass');
    await expect(f.matrix()).resolves.toEqual({
      rfqId: id,
      ready: true,
      readinessBlockedBy: null,
      ownScoring: [{ quotationId, revisions: null }],
      rows: [{ ...row, totalScaled: '0' }],
    });
  });

  it('keeps provisional ranks until all decisions are in, returns ties without choosing a winner, and audits each read', async () => {
    const f = await fixture(undefined, true);
    await f.call();
    await f.call(score, {}, 'fit');
    await f.call(pass, {}, 'pass');
    await expect(f.matrix()).resolves.toEqual({
      ...empty,
      readinessBlockedBy: 'PENDING_QUALIFICATION',
      ownScoring: [own()],
      rows: [row],
    });
    await f.call({ ...approve, quotationId: absentId }, {}, 'qualify2');
    await expect(f.matrix()).resolves.toEqual({
      ...empty,
      readinessBlockedBy: 'INCOMPLETE_SCORING',
      ownScoring: [own()],
      rows: [row],
    });
    await f.call({ ...score, quotationId: absentId }, {}, 'fit2');
    await f.call({ ...pass, quotationId: absentId }, {}, 'pass2');
    const view = {
      rfqId: id,
      ready: true,
      readinessBlockedBy: null,
      ownScoring: [own(), own(absentId)],
      rows: [
        { ...row, tied: true },
        { ...row, quotationId: absentId, tied: true },
      ],
    };
    f.enqueue.mockClear();
    f.execute.mockClear();
    f.fetchStanding.mockClear();
    const lookup = f.tx.idempotencyKey.findMany;
    lookup.mockClear();
    f.tx.idempotencyKey.findFirst.mockClear();
    expect(evaluationMatrixSchema.parse(await f.matrix())).toEqual(view);
    // One qualification and one scoring query across both bids, plus opening and issuer proofs.
    const batches = lookup.mock.calls.filter(([args]) => typeof args.where.endpoint !== 'string');
    expect(batches).toHaveLength(2);
    for (const [args] of batches) expect(args.where.organizationId).toBe(organizationId);
    expect(f.tx.idempotencyKey.findFirst).not.toHaveBeenCalled();
    await expect(f.matrix()).resolves.toEqual(view);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.fetchStanding).not.toHaveBeenCalled();
    expect(f.locked.status).toBe('EVALUATING');
    expect(f.enqueue).toHaveBeenCalledTimes(2);
    for (const [, event] of f.enqueue.mock.calls)
      expect(event).toEqual({
        eventName: 'QUOTATION_ACCESSED',
        aggregateId: id,
        organizationId,
        occurredAt: at,
        payload: {
          rfqId: id,
          organizationId,
          action: 'READ_BUYER_QUOTATIONS',
          outcome: 'READ',
          accessedAt: asOf,
        },
      });
    expect(f.tx.quotation.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { organizationId, rfqId: id } }),
    );
  });

  it('hides foreign RFQs and service callers before membership, audit or disclosure', async () => {
    const f = await fixture();
    await expect(
      f.matrix({ organizationId: supplier, organizationIds: [supplier] }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(f.matrix({ authType: 'SERVICE' })).rejects.toMatchObject({ status: 404 });
    expect(f.read).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.tx.quotation.findMany).not.toHaveBeenCalled();
    f.locked.organizationId = supplier;
    await expect(f.matrix()).rejects.toMatchObject({ status: 404 });
    expect(f.tx.quotation.findMany).not.toHaveBeenCalled();
  });

  it.each([
    'token bidder',
    'withdrawn live bidder',
    'issuer',
    'missing live role',
    'auditor',
    'supplier',
    'admin',
  ])('denies and audits %s before reading scores', async (which) => {
    const f = await fixture();
    let context: Partial<RequestContext> = {};
    if (which === 'token bidder') context = { organizationIds: [organizationId, supplier] };
    if (which === 'withdrawn live bidder') {
      f.live.memberships.push({ organizationId: f.withdrawn.supplierOrganizationId, roles: [] });
    }
    if (which === 'issuer') {
      await f.issue();
      context = { userId: f.rfq.issuedBy, subject: 'issuer-subject' };
    }
    if (which === 'missing live role') f.live.memberships = [];
    if (which === 'auditor') context = { roles: [...roles, 'AUDITOR'] };
    if (which === 'supplier') context = { roles: [...roles, 'SUPPLIER'] };
    if (which === 'admin') context = { roles: [...roles, 'SYSTEM_ADMIN'] };
    await expect(f.matrix(context)).rejects.toMatchObject(
      which.endsWith('bidder') ? bidderConflict : { status: 403 },
    );
    expect(f.tx.rfqCriterion.findMany).not.toHaveBeenCalled();
    expect(f.enqueue).toHaveBeenLastCalledWith(
      f.tx,
      expect.objectContaining({
        eventName: 'QUOTATION_ACCESSED',
        payload: expect.objectContaining({ outcome: 'DENIED' }),
      }),
    );
  });

  it('fails closed on unavailable or expired identity evidence and audit failure', async () => {
    const f = await fixture();
    f.read.mockRejectedValueOnce(new Error('offline'));
    await expect(f.matrix()).rejects.toMatchObject({ status: 503 });
    f.now.mockResolvedValueOnce(at).mockResolvedValueOnce(new Date(at.getTime() + 31000));
    await expect(f.matrix()).rejects.toMatchObject({ status: 503 });
    f.enqueue.mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(f.matrix()).rejects.toThrow('audit unavailable');
  });

  it.each([
    'opening',
    'withdrawal',
    'version',
    'phase',
    'criteria',
    'qualification',
    'score',
    'recusal',
    'truncated',
    'foreign head',
    'orphan',
  ])('rejects invalid %s even with another pending quotation', async (which) => {
    const f = await fixture(undefined, true);
    await f.call({ ...approve, quotationId: absentId });
    await f.call({ ...score, quotationId: absentId }, {}, 'fit');
    await f.call({ ...recusal, quotationId: absentId }, {}, 'out');
    if (which === 'opening') f.proofs.pop();
    if (which === 'withdrawal') f.withdrawn.revision++;
    if (which === 'version') f.locked.version++;
    if (which === 'phase') f.locked.status = 'EVALUATED';
    if (which === 'criteria') f.criteria[0]!.label = 'تغییر';
    if (which === 'qualification') f.records[0]!.requestHash = 'invalid';
    if (which === 'score') f.records[1]!.requestHash = 'invalid';
    if (which === 'recusal') f.records[2]!.requestHash = 'invalid';
    if (which === 'truncated') f.records.pop();
    if (which === 'foreign head') f.heads[0]!.organizationId = supplier;
    if (which === 'orphan') f.heads.push({ ...f.heads[0]!, key: quotationId });
    const conflict = ['opening', 'withdrawal', 'version', 'phase'].includes(which);
    await expect(f.matrix()).rejects.toMatchObject({ status: conflict ? 409 : 500 });
    expect(f.enqueue).toHaveBeenLastCalledWith(
      f.tx,
      expect.objectContaining({
        payload: expect.objectContaining({ outcome: conflict ? 'DENIED' : 'INCONSISTENT' }),
      }),
    );
  });
});

describe('freeze evaluation', () => {
  const evaluatedAt = new Date(at.getTime() + 1000);

  async function ready(
    keys?: EnvKekProvider,
    two = false,
  ): Promise<Awaited<ReturnType<typeof fixture>>> {
    const f = await fixture(keys, two);
    for (const target of two ? [quotationId, absentId] : [quotationId]) {
      for (const [command, key] of [
        [approve, 'approve'],
        [score, 'fit'],
        [pass, 'pass'],
      ] as const)
        await f.call({ ...command, quotationId: target }, {}, key + target);
    }
    f.enqueue.mockClear();
    f.complete.mockClear();
    f.tx.idempotencyKey.create.mockClear();
    f.now.mockResolvedValue(evaluatedAt);
    return f;
  }

  it.each([
    ['RFQ', { id: 'RFQ_OTHER' }],
    ['tenant', { organizationId: supplier }],
    ['issuer', { issuedBy: 'USR_OTHER' }],
    ['criteria count', { criteriaCount: 1 }],
    ['criteria digest', { criteriaDigest: '0'.repeat(64) }],
    ['sealing key', { kekId: 'v2' }],
    ['closing time', { closedAt: null }],
    ['state', { status: 'EVALUATING' }],
    ['stale version', { version: 3 }],
    ['skipped version', { version: 5 }],
    ['opening time reused', { updatedAt: at }],
    ['clock drift', { updatedAt: new Date(evaluatedAt.getTime() + 1) }],
    ['invalid timestamp', { updatedAt: new Date(NaN) }],
  ])('rejects a mismatched evaluation reload before freezing: %s', async (_field, change) => {
    const f = await ready();
    f.repository.moveRfq.mockResolvedValueOnce({
      ...f.locked,
      status: 'EVALUATED',
      version: f.locked.version + 1,
      updatedAt: new Date(evaluatedAt),
      ...change,
    });
    await expect(f.evaluate()).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'Persisted RFQ evaluation is inconsistent',
    });
    expect(f.repository.moveRfq).toHaveBeenCalledTimes(1);
    expect(f.tx.idempotencyKey.create).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.saved.has('freeze-key')).toBe(false);
  });

  it.each([
    'missing result',
    'tenant',
    'endpoint',
    'RFQ',
    'claim',
    'signature',
    'state',
    'status',
    'evaluator',
    'opening time',
    'matrix digest',
    'score',
    'evaluation time',
    'expiry',
  ])(
    'rejects a damaged evaluation receipt before publication or claim completion: %s',
    async (field) => {
      const f = await ready();
      f.tx.idempotencyKey.create.mockImplementationOnce(async ({ data }) => {
        if (field === 'missing result') return null;
        // Mutate the input itself to expose shared references in the expected receipt.
        const body = data.responseBody as {
          actorId: string;
          openedAt: string;
          matrixDigest: string;
          rows: { totalScaled: string }[];
        };
        if (field === 'tenant') data.organizationId = supplier;
        if (field === 'endpoint') data.endpoint = EVALUATE_ENDPOINT;
        if (field === 'RFQ') data.key = 'RFQ_OTHER';
        if (field === 'claim') data.claimToken = randomUUID();
        if (field === 'signature') data.requestHash += '1';
        if (field === 'state') data.state = 'IN_PROGRESS';
        if (field === 'status') data.responseStatus = 201;
        if (field === 'evaluator') body.actorId = 'USR_TWO';
        if (field === 'opening time') body.openedAt = evaluatedAt.toISOString();
        if (field === 'matrix digest') body.matrixDigest = '0'.repeat(64);
        if (field === 'score') body.rows[0]!.totalScaled = '0';
        if (field === 'evaluation time') data.createdAt.setTime(at.getTime());
        if (field === 'expiry') data.expiresAt.setTime(evaluatedAt.getTime());
        return data;
      });
      await expect(f.evaluate()).rejects.toMatchObject({
        status: 500,
        code: 'INTERNAL_ERROR',
        message: 'Persisted RFQ evaluation receipt is inconsistent',
      });
      expect(f.tx.idempotencyKey.create).toHaveBeenCalledTimes(1);
      expect(f.enqueue).not.toHaveBeenCalled();
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.saved.has('freeze-key')).toBe(false);
    },
  );

  it('freezes equal ranks once, independent of finalizer, without publishing scores or a winner', async () => {
    const keys = new EnvKekProvider('v1:' + randomBytes(32).toString('base64'), 'v1');
    const f = await ready(keys, true);
    const other = { userId: 'USR_TWO', subject: 'sub2' };
    // Exercise a move that updates the locked object in place.
    f.repository.lockRfq.mockResolvedValueOnce(f.locked);
    const view = await f.evaluate();
    expect(view).toMatchObject({ status: 'EVALUATED', version: 4 });
    await expect(f.evaluate()).resolves.toEqual(view);
    expect(f.repository.moveRfq).toHaveBeenCalledTimes(1);
    expect(f.tx.idempotencyKey.create).toHaveBeenCalledTimes(1);
    const receipt = f.tx.idempotencyKey.create.mock.calls[0]![0].data;
    expect(receipt).toMatchObject({
      endpoint: 'internal:rfq-evaluation:v1',
      organizationId,
      key: id,
      claimToken: expect.stringMatching(/.+/),
      state: 'COMPLETED',
      responseStatus: 200,
      createdAt: evaluatedAt,
      expiresAt: new Date('9999-12-31T23:59:59.999Z'),
      responseBody: { actorId, openedAt: asOf },
    });
    expect(f.complete).toHaveBeenCalledTimes(1);
    expect(f.complete).toHaveBeenCalledWith(id);
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    const event = f.enqueue.mock.calls[0]![1];
    expect(event.eventName).toBe('QUOTATIONS_EVALUATED');
    expect(receipt.responseBody).toMatchObject({ matrixDigest: event.payload.matrixDigest });
    expect(event.payload).toStrictEqual({
      organizationId,
      actorId,
      rfqId: id,
      rfqVersion: 4,
      quotationCount: 2,
      matrixDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    f.heads.length = 0;
    const frozen = {
      rfqId: id,
      ready: true,
      readinessBlockedBy: null,
      ownScoring: [],
      rows: [quotationId, absentId].map((targetId) => ({
        quotationId: targetId,
        totalScaled: '6200000',
        rank: 1,
        tied: true,
      })),
    };
    await expect(f.matrix()).resolves.toEqual(frozen);
    await expect(f.matrix({}, 'a'.repeat(64))).resolves.toEqual(frozen);
    await expect(f.matrix(other)).resolves.toEqual(frozen);
    const g = await ready(keys, true);
    await g.evaluate(other);
    expect(g.enqueue.mock.calls[0]![1].payload.matrixDigest).toBe(event.payload.matrixDigest);
  });
  it('serializes competing keys and rejects late qualifications, scores and recusals', async () => {
    const f = await ready();
    const results = await Promise.allSettled([f.evaluate(), f.evaluate({}, 'freeze-two')]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((x) => x.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    expect(f.repository.moveRfq).toHaveBeenCalledTimes(1);
    expect(
      f.enqueue.mock.calls.filter(([, event]) => event.eventName === 'QUOTATIONS_EVALUATED'),
    ).toHaveLength(1);
    for (const command of [approve, score, recusal])
      await expect(f.call(command)).rejects.toMatchObject({ status: 409 });
    await expect(f.call(score, {}, 'fit' + quotationId)).rejects.toMatchObject({ status: 409 });
  });
  it('refuses incomplete or empty rankings and stale versions without advancing', async () => {
    const f = await fixture();
    await expect(f.evaluate({}, 'old-version', 2)).rejects.toMatchObject({ status: 409 });
    await expect(f.evaluate()).rejects.toMatchObject({ status: 422 });
    await f.call(approve);
    await expect(f.evaluate()).rejects.toMatchObject({ status: 422 });
    expect(f.repository.moveRfq).not.toHaveBeenCalled();
    const g = await fixture();
    await g.call(reject);
    await expect(g.evaluate()).rejects.toMatchObject({ status: 422 });
    expect(g.repository.moveRfq).not.toHaveBeenCalled();
  });
  it('rechecks readiness when recusal wins the lock', async () => {
    const f = await ready();
    const head = f.heads[0]!;
    const before = { ...head };
    await f.call(recusal, {}, 'recuse-key');
    const after = { ...head };
    const recused = f.records.pop()!;
    Object.assign(head, before);
    await expect(f.matrix()).resolves.toMatchObject({ ready: true });
    f.repository.lockRfq.mockImplementationOnce(async () => {
      f.records.push(recused);
      Object.assign(head, after);
      return { ...f.locked };
    });
    await expect(f.evaluate()).rejects.toMatchObject({ status: 422 });
    expect(f.repository.moveRfq).not.toHaveBeenCalled();
  });
  it('rejects a score that loses the lock to finalization', async () => {
    const f = await ready();
    f.hold.mockImplementationOnce(() => {
      f.locked.status = 'EVALUATED';
      f.locked.version++;
    });
    const count = f.records.length;
    await expect(f.call({ ...score, scoreScaled: 650 }, {}, 'late-score')).rejects.toMatchObject({
      status: 409,
    });
    expect(f.records).toHaveLength(count);
  });
  it('fails closed on a missing scoring head under lock', async () => {
    const f = await ready();
    f.repository.lockRfq.mockImplementationOnce(async () => {
      f.heads.length = 0;
      return { ...f.locked };
    });
    await expect(f.evaluate()).rejects.toMatchObject({ status: 500 });
    expect(f.repository.moveRfq).not.toHaveBeenCalled();
  });
  it('hides other tenants and service calls, audits role and conflict denials, rechecks on replay', async () => {
    const f = await ready();
    await expect(
      f.evaluate({ organizationId: supplier, organizationIds: [supplier] }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(f.evaluate({ authType: 'SERVICE' })).rejects.toMatchObject({ status: 404 });
    await expect(f.evaluate({ roles: [] })).rejects.toMatchObject({ status: 403 });
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    expect(f.enqueue.mock.calls[0]![1].eventName).toBe('RFQ_EVALUATION_DENIED');
    f.hold.mockImplementationOnce(() =>
      f.live.memberships.push({ organizationId: supplier, roles }),
    );
    await expect(f.evaluate()).rejects.toMatchObject({ status: 403 });
    expect(f.repository.moveRfq).not.toHaveBeenCalled();
    f.live.memberships.pop();
    await f.evaluate();
    f.live.memberships.push({ organizationId: supplier, roles });
    await expect(f.evaluate()).rejects.toMatchObject({ status: 403 });
    await expect(f.matrix()).rejects.toMatchObject({ status: 403 });
    expect(f.repository.moveRfq).toHaveBeenCalledTimes(1);
  });
  it('fails closed on corrupt frozen evidence on read and retry', async () => {
    const f = await ready();
    await f.evaluate();
    const record = f.records.find((entry) => entry.endpoint === 'internal:rfq-evaluation:v1')!;
    const body = record.responseBody as { rows: { rank: number }[] };
    body.rows[0]!.rank++;
    await expect(f.matrix()).rejects.toMatchObject({ status: 500 });
    await expect(f.evaluate()).rejects.toMatchObject({ status: 500 });
  });
});
