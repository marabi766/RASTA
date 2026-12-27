import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { generateSealingKeyPair } from '@rasta/sealing';
import { expectNotDisclosed } from '@rasta/testing';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import type { IdempotencyKey, Rfq } from '../generated/prisma';
import { recordWithdrawal, withdrawalScope } from '../quotation/withdrawal-evidence';
import { QUOTATION_SEALING } from '../quotation/sealing';
import { idempotentRequest, type ClaimFence, type IdempotentRequest } from '../shared/idempotency';
import { criteriaDigest, MAX_CRITERIA, type Criterion } from './dto';
import { EnvKekProvider } from './key-provider';
import { openingProposalSchema, type OpeningResult, type OpeningProposal } from './opening.dto';
import { confirmsEvaluation } from './opening-proof';
import { RfqOpeningService } from './opening.service';
import { RfqRepository } from './rfq.repository';

const id = 'RFQ_' + '1'.repeat(26);
const organizationId = 'ORG_' + '2'.repeat(26);
const supplier = 'ORG_' + '3'.repeat(26);
const issued: Criterion[] = [
  { code: 'QUALITY', label: 'کیفیت', weightBp: 6000, scoringMethod: 'MANUAL_SCORE', maxScore: 100 },
  { code: 'DELIVERY', label: 'تحویل', weightBp: 4000, scoringMethod: 'PASS_FAIL', maxScore: 1 },
];
const quotationId = 'QOT_' + '4'.repeat(26);
const keyId = 'RFK_1';
const roles = ['ORGANIZATION_ADMIN'];
const first = 'USR_FIRST';
const second = 'USR_SECOND';
const withdrawer = 'USR_SUPPLIER';
const receivedAt = new Date('2031-02-01T10:00:00.000Z');
const withdrawnAt = new Date('2031-02-01T10:30:00.000Z');
const price = '79797979797979';
let pair: Awaited<ReturnType<typeof generateSealingKeyPair>>;
beforeAll(async () => {
  pair = await generateSealingKeyPair();
}, 60000);

const closedAt = new Date('2031-02-01T11:00:00.000Z');
const openingTime = new Date('2031-02-01T12:00:00.000Z');
const later = new Date('2031-02-01T13:00:00.000Z');

const maxAge = 30_000;
const maxFuture = 5000;
const atOffset = (ms: number): string => new Date(openingTime.getTime() + ms).toISOString();
function snapshot(asOf = openingTime.toISOString(), memberships = [{ organizationId, roles }]) {
  return { asOf, memberships };
}

interface Fact {
  id: string;
  streamSeq: bigint;
  organizationId: string;
  aggregateId: string;
  createdAt: Date;
  publishedAt?: Date;
  eventName: string;
  eventVersion: number;
  payload: {
    tenantId: string;
    occurredAt: string;
    actor: { id: string };
    payload: Record<string, unknown>;
  };
}

type FactFilter = Pick<Fact, 'eventName' | 'organizationId' | 'aggregateId'> & {
  createdAt?: Date;
  payload?: { equals: unknown };
};

function fixture(forge = false) {
  const env = {
    RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
    PROCUREMENT_RFQ_OPEN_ROLES: roles,
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: maxAge,
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: maxFuture,
    PROCUREMENT_RFQ_ISSUER_ROLES: roles,
    PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER'],
  } as ProcurementEnv;
  const keys = new EnvKekProvider('v1:' + randomBytes(32).toString('base64'), 'v1');
  const wrapped = keys.wrap(pair.privateKeyDer, { rfqId: id, keyId });
  const unwrap = jest.spyOn(keys, 'unwrap');
  const sign = jest.spyOn(keys, 'requestDigest');
  const criteria = issued.map((criterion, index) => ({
    ...criterion,
    organizationId,
    rfqId: id,
    position: index + 1,
  }));
  const readCriteria = jest.fn().mockResolvedValue(criteria);
  const rfq = {
    id,
    organizationId,
    aggregationId: 'AGG_' + '5'.repeat(26),
    productId: 'PRD_' + '6'.repeat(26),
    procurementNature: 'INQUIRY',
    totalQuantity: 10,
    invitationCount: 1,
    criteriaCount: issued.length,
    criteriaDigest: criteriaDigest(issued),
    status: 'CLOSED',
    closedAt,
    closedBy: null,
    issuedAt: receivedAt,
    issuedBy: first,
    issuedCorrelationId: 'sample-issue',
    quotationClosingAt: closedAt,
    updatedAt: closedAt,
    cancelledAt: null as Date | null,
    version: 2,
    keyId,
    publicKeyPem: pair.publicKeyPem,
    kekId: wrapped.kekId,
    wrapNonce: wrapped.nonce,
    wrapTag: wrapped.tag,
    wrappedPrivateKey: wrapped.ciphertext,
  };
  const sealed = QUOTATION_SEALING.seal({
    publicKeyPem: pair.publicKeyPem,
    binding: { scopeId: id, entryId: quotationId, revision: 1, keyId, submitterId: supplier },
    content: {
      unitPriceMinor: price,
      answers: issued.map(({ code }) => ({ criterionCode: code, answer: 'پاسخ' })),
    },
  });
  const row = {
    ...sealed,
    sealVersion: sealed.version,
    receivedAt,
    submittedAt: receivedAt,
    updatedAt: receivedAt,
    updatedBy: 'USR_SUBMITTER',
    withdrawnAt: null as Date | null,
    organizationId,
    rfqId: id,
    id: quotationId,
    revision: 1,
    status: 'SUBMITTED',
    supplierOrganizationId: supplier,
  };
  if (forge) row.contentCommitment = 'a'.repeat(64);
  const genesis = QUOTATION_SEALING.genesisReceipt(id);
  const facts = {
    revision: 1,
    contentCommitment: row.contentCommitment,
    ciphertextSha256: row.ciphertextSha256,
  };
  const head = QUOTATION_SEALING.nextReceipt(id, genesis, {
    ...facts,
    entryId: quotationId,
    receivedAt,
  });
  const link = {
    ...facts,
    seq: 1,
    quotationId,
    receivedAt: receivedAt.toISOString(),
    previousReceipt: genesis,
    receipt: head,
  };
  const audit = { rfqId: id, genesis, head, links: [link] };
  const local = [{ ...link, rfqId: id, organizationId, receivedAt }];
  const fetchChain = jest.fn().mockResolvedValue(audit);
  const read = jest.fn().mockResolvedValue(snapshot());
  const now = jest.fn().mockResolvedValue(openingTime);
  const events: Fact[] = [];
  const proofs: IdempotencyKey[] = [];
  let sequence = 0;
  const publisher = new EventPublisher(env);
  const enqueue = jest.spyOn(publisher, 'enqueue');
  const tx = {
    $queryRawUnsafe: jest.fn(async () => [{ allocated: ++sequence }]),
    idempotencyKey: {
      createMany: jest.fn(async ({ data }: { data: IdempotencyKey[] }) => ({ count: data.length })),
      create: jest.fn(
        async ({ data }: { data: IdempotencyKey }): Promise<IdempotencyKey | null> => {
          const row = {
            ...data,
            createdAt: new Date(data.createdAt),
            expiresAt: new Date(data.expiresAt),
          };
          proofs.push(row);
          return row;
        },
      ),
      findMany: jest.fn(
        async ({
          where,
          take,
        }: {
          where: ReturnType<typeof withdrawalScope> & { key?: string };
          take: number;
        }) =>
          proofs
            .filter(
              (p) =>
                p.organizationId === where.organizationId &&
                p.endpoint === where.endpoint &&
                (!where.key || p.key === where.key),
            )
            .slice(0, take),
      ),
    },
    outboxMessage: {
      create: jest.fn(async ({ data }: { data: Omit<Fact, 'streamSeq'> & { streamSeq: number } }) =>
        events.push({ ...data, streamSeq: BigInt(data.streamSeq) }),
      ),
      findFirst: jest.fn(
        async ({ where }: { where: Pick<Fact, 'id' | 'organizationId'> }) =>
          events.find(
            (fact) => fact.organizationId === where.organizationId && fact.id === where.id,
          ) ?? null,
      ),
      findMany: jest.fn(async ({ where, take }: { where: FactFilter; take: number }) =>
        events
          .filter(
            (fact) =>
              fact.eventName === where.eventName &&
              fact.organizationId === where.organizationId &&
              fact.aggregateId === where.aggregateId &&
              (!where.createdAt || fact.createdAt.getTime() === where.createdAt.getTime()) &&
              (!where.payload || isDeepStrictEqual(fact.payload.payload, where.payload.equals)),
          )
          .slice(0, take),
      ),
    },
    $queryRaw: jest.fn(async (sql: TemplateStringsArray) =>
      /\bFROM rfq\b/.test(sql[0] ?? '') ? [{ organizationId, id }] : [],
    ),
    rfq: {
      findFirst: jest.fn((): typeof rfq => ({ ...rfq, wrapTag: Buffer.from(rfq.wrapTag) })),
    },
    rfqCriterion: { findMany: jest.fn().mockResolvedValue(criteria) },
    quotation: { findMany: jest.fn().mockResolvedValue([row]) },
    quotationReceipt: { findMany: jest.fn().mockResolvedValue(local) },
  };
  const moveRfq = jest
    .fn()
    .mockImplementation((_tx, _rfq, _status, { updatedAt }: { updatedAt: Date }) =>
      Object.assign(rfq, {
        status: 'EVALUATING',
        updatedAt: new Date(updatedAt),
        version: rfq.version + 1,
      }),
    );
  const prisma = {
    client: { ...tx, rfqCriterion: { findMany: readCriteria } },
    transaction: async (work: (t: typeof tx) => Promise<unknown>) => work(tx),
  };
  const repository = Object.assign(
    new RfqRepository(prisma as unknown as ConstructorParameters<typeof RfqRepository>[0]),
    { findRfq: jest.fn().mockResolvedValue(rfq), moveRfq },
  );
  const lockRfq = jest.spyOn(repository, 'lockRfq');
  const targets = new Map<string, string>();
  const saved = new Map<string, OpeningResult>();
  const complete = jest.fn(async (key: string, value: OpeningResult, target?: string) => {
    if (target) targets.set(key, target);
    return value;
  });
  const execute = async (
    _endpoint: string,
    { key }: IdempotentRequest,
    _body: unknown,
    _status: number,
    work: (fence: ClaimFence<OpeningResult>) => Promise<OpeningResult>,
    guard: { project: (stored: unknown, target?: string) => Promise<OpeningResult> },
  ): Promise<{ result: OpeningResult }> => {
    if (saved.has(key)) return { result: await guard.project(saved.get(key), targets.get(key)) };
    const result = await work({
      hold: jest.fn(),
      complete: (_tx, value, target) => complete(key, value, target),
    });
    saved.set(key, result);
    return { result };
  };
  const accessKey = jest.fn(execute);
  const receiptSnapshot = jest.fn().mockResolvedValue(null);
  const service = new RfqOpeningService(
    ...([
      new ProcurementAccess(env),
      repository,
      prisma,
      { read },
      { fetchChain },
      keys,
      { now },
      publisher,
      { execute: accessKey },
      env,
      { receiptSnapshot },
    ] as unknown as ConstructorParameters<typeof RfqOpeningService>),
  );
  const call = (
    userId: string,
    proposal?: OpeningProposal,
    overrides: Partial<RequestContext> = {},
    key = proposal ? 'confirm-key' : 'propose-key',
    expectedVersion = 2,
  ): Promise<OpeningResult> =>
    runWithContext(
      {
        requestId: 'req',
        correlationId: 'corr',
        startedAt: 0,
        authType: 'USER',
        userId,
        issuer: 'issuer',
        subject: 'sub-' + userId,
        platformUserId: true,
        roles,
        organizationId,
        organizationIds: [organizationId],
        ...overrides,
      } as RequestContext,
      () =>
        service.open(
          id,
          { expectedVersion, ...(proposal ? { proposal } : {}) },
          idempotentRequest({ 'idempotency-key': key }),
        ),
    );
  const propose = async (): Promise<OpeningProposal> =>
    openingProposalSchema.parse(await call(first));
  const withdraw = async (at = withdrawnAt): Promise<Fact> => {
    Object.assign(row, {
      status: 'WITHDRAWN',
      withdrawnAt: at,
      updatedAt: at,
      updatedBy: withdrawer,
    });
    await runWithContext(
      {
        requestId: 'withdraw',
        correlationId: 'corr',
        startedAt: 0,
        authType: 'USER',
        userId: withdrawer,
        organizationId: supplier,
        organizationIds: [supplier],
        roles,
      } as RequestContext,
      () =>
        recordWithdrawal(tx as unknown as Parameters<typeof recordWithdrawal>[0], publisher, keys, {
          rfqId: id,
          quotationId,
          organizationId,
          supplierOrganizationId: supplier,
          revision: row.revision,
          withdrawnBy: withdrawer,
          withdrawnAt: at.toISOString(),
        }),
    );
    sign.mockClear();
    return events[0]!;
  };
  const review = (overrides: Partial<RequestContext> = {}) =>
    runWithContext(
      {
        requestId: 'review',
        correlationId: 'corr',
        startedAt: 0,
        authType: 'USER',
        userId: first,
        issuer: 'issuer',
        subject: 'sub-' + first,
        platformUserId: true,
        roles,
        organizationId,
        organizationIds: [organizationId],
        ...overrides,
      } as RequestContext,
      () => service.review(id),
    );
  return {
    review,
    receiptSnapshot,
    repository,
    call,
    accessKey,
    complete,
    propose,
    withdraw,
    sign,
    keys,
    fetchChain,
    criteria,
    readCriteria,
    read,
    now,
    unwrap,
    enqueue,
    moveRfq,
    lockRfq,
    tx,
    rfq,
    row,
    local,
    audit,
    saved,
    events,
    proofs,
    targets,
  };
}

async function expectRefusal(
  f: ReturnType<typeof fixture>,
  proposal?: OpeningProposal,
): Promise<void> {
  const saved = new Map(f.saved);
  const targets = new Map(f.targets);
  f.enqueue.mockClear();
  await expect(f.call(proposal ? second : first, proposal)).rejects.toMatchObject({
    status: 422,
    code: 'BUSINESS_RULE_VIOLATION',
    message: expect.not.stringContaining(price),
  });
  expect(f.unwrap).not.toHaveBeenCalled();
  expect(f.moveRfq).not.toHaveBeenCalled();
  expect(f.rfq.status).toBe('CLOSED');
  expect(f.saved).toEqual(saved);
  expect(f.targets).toEqual(targets);
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(f.enqueue).toHaveBeenCalledWith(
    f.tx,
    expect.objectContaining({
      eventName: 'RFQ_OPENING',
      payload: {
        rfqId: id,
        organizationId,
        rfqVersion: 2,
        actorId: proposal ? second : first,
        outcome: 'DENIED',
        refusalCode: 'BUSINESS_RULE_VIOLATION',
      },
    }),
  );
}

describe('RFQ opening', () => {
  describe.each([false, true])('RFQ lock on confirm=%s', (confirm) => {
    const scope = { organizationId, id };
    it.each([
      ['absent', [], 404],
      ['duplicate', [scope, scope], 500],
      ['foreign buyer', [{ ...scope, organizationId: supplier }], 500],
      ['different RFQ', [{ ...scope, id: 'RFQ_OTHER' }], 500],
    ] as const)('stops before opening on a %s lock result', async (_, rows, status) => {
      const f = fixture();
      const proposal = confirm ? await f.propose() : undefined;
      const saved = new Map(f.saved);
      f.tx.$queryRaw.mockClear().mockResolvedValueOnce([...rows]);
      f.tx.rfq.findFirst.mockClear();
      f.sign.mockClear();
      f.enqueue.mockClear();
      f.complete.mockClear();

      await expect(f.call(confirm ? second : first, proposal)).rejects.toMatchObject({ status });
      expect(f.tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(f.tx.rfq.findFirst).not.toHaveBeenCalled();
      expect(f.sign).not.toHaveBeenCalled();
      expect(f.unwrap).not.toHaveBeenCalled();
      expect(f.moveRfq).not.toHaveBeenCalled();
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.saved).toEqual(saved);
      expect(f.rfq.status).toBe('CLOSED');
      if (status === 404) {
        expect(f.enqueue).toHaveBeenCalledTimes(1);
        expect(f.enqueue).toHaveBeenCalledWith(
          f.tx,
          expect.objectContaining({
            eventName: 'RFQ_OPENING',
            payload: expect.objectContaining({ outcome: 'DENIED' }),
          }),
        );
      } else expect(f.enqueue).not.toHaveBeenCalled();
    });
  });

  describe.each(['missing', 'altered'])('%s criteria', (change) => {
    function corrupt(f: ReturnType<typeof fixture>): void {
      if (change === 'missing') f.criteria.length = 0;
      else f.criteria[0]!.label = 'تغییر یافته';
    }

    it('refuses the proposal before signing or locking', async () => {
      const f = fixture();
      corrupt(f);
      await expectRefusal(f);
      expect(f.sign).not.toHaveBeenCalled();
      expect(f.lockRfq).not.toHaveBeenCalled();
    });

    it.each([false, true])('rechecks the locked rows on confirm=%s', async (confirm) => {
      const f = fixture();
      const proposal = confirm ? await f.propose() : undefined;
      f.tx.rfq.findFirst.mockImplementationOnce(() => {
        corrupt(f);
        return f.rfq;
      });
      await expectRefusal(f, proposal);
      if (!confirm) expect(f.sign).not.toHaveBeenCalled();
    });

    it('rejects both replays without repeating opening or replacing claims', async () => {
      const f = fixture();
      const proposal = await f.propose();
      await f.call(second, proposal);
      const saved = new Map(f.saved);
      const targets = new Map(f.targets);
      corrupt(f);
      await expect(f.propose()).rejects.toMatchObject({ status: 422 });
      await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 422 });
      expect(f.unwrap).toHaveBeenCalledTimes(1);
      expect(f.moveRfq).toHaveBeenCalledTimes(1);
      expect(f.saved).toEqual(saved);
      expect(f.targets).toEqual(targets);
      expect(f.events.map((event) => event.payload.payload.outcome)).toEqual([
        'PROPOSED',
        'OPENED',
        'DENIED',
        'DENIED',
      ]);
    });
  });

  it.each([{ organizationId: supplier }, { rfqId: 'RFQ_OTHER' }, { position: 3 }])(
    'refuses criteria with inconsistent scope or position %o',
    async (patch) => {
      const f = fixture();
      Object.assign(f.criteria[1]!, patch);
      await expectRefusal(f);
    },
  );

  it('refuses criteria inconsistent with the issued count', async () => {
    const f = fixture();
    f.rfq.criteriaCount++;
    await expectRefusal(f);
  });

  it('refuses reordered criteria even with consecutive positions and the issued count', async () => {
    const f = fixture();
    f.criteria.reverse().forEach((row, index) => {
      row.position = index + 1;
    });
    await expectRefusal(f);
  });

  it.each(['issuedAt', 'quotationClosingAt', 'closedAt', 'submittedAt', 'updatedAt'] as const)(
    'refuses impossible %s before signing or unwrapping',
    async (field) => {
      const f = fixture();
      if (field === 'closedAt') f.rfq.closedAt = new Date(closedAt.getTime() - 1);
      else if (field === 'quotationClosingAt') f.rfq.quotationClosingAt = receivedAt;
      else if (field === 'issuedAt') f.rfq.issuedAt = new Date(receivedAt.getTime() + 1);
      else f.row[field] = new Date(receivedAt.getTime() + 1);
      await expectRefusal(f);
      expect(f.sign).not.toHaveBeenCalled();
    },
  );

  it('refuses to sign without a recorded closure', async () => {
    const f = fixture();
    Object.assign(f.rfq, { closedAt: null });
    await expectRefusal(f);
    expect(f.sign).not.toHaveBeenCalled();
  });

  it('refuses to sign if the locked clock rolls back before closure', async () => {
    const f = fixture();
    f.read.mockResolvedValue(snapshot(closedAt.toISOString()));
    f.now
      .mockResolvedValueOnce(closedAt)
      .mockResolvedValueOnce(closedAt)
      .mockResolvedValue(new Date(closedAt.getTime() - 1));
    await expectRefusal(f);
    expect(f.sign).not.toHaveBeenCalled();
  });

  it('rejects a signed and evidenced legacy proposal made before closure', async () => {
    const f = fixture();
    const proposal = await f.propose();
    const [context, proof] = f.sign.mock.calls[0]!;
    const before = new Date(closedAt.getTime() - 1);
    const proposedAt = before.toISOString();
    const digest = f.keys.requestDigest(context, proof.replace(proposal.proposedAt, proposedAt));
    const event = f.events[0]!;
    event.createdAt = before;
    event.payload.occurredAt = proposedAt;
    await expectRefusal(f, { ...proposal, proposedAt, digest });
    expect(f.lockRfq).toHaveBeenCalledTimes(2);
  });

  it('refuses a rollback at confirmation and permits the same key once time recovers', async () => {
    const f = fixture();
    const proposal = await f.propose();
    f.now
      .mockResolvedValueOnce(openingTime)
      .mockResolvedValueOnce(openingTime)
      .mockResolvedValueOnce(openingTime)
      .mockResolvedValueOnce(new Date(atOffset(-1)));
    await expectRefusal(f, proposal);
    const result = await f.call(second, proposal);
    expect(await f.call(second, proposal)).toEqual(result);
    expect(f.unwrap).toHaveBeenCalledTimes(1);
    expect(f.moveRfq).toHaveBeenCalledTimes(1);
  });

  it('allows closure, proposal and confirmation in the same millisecond, including retries', async () => {
    const f = fixture();
    f.read.mockResolvedValue(snapshot(closedAt.toISOString()));
    f.now.mockResolvedValue(closedAt);
    const proposal = await f.propose();
    const result = await f.call(second, proposal);
    expect(await f.propose()).toEqual(proposal);
    expect(await f.call(second, proposal)).toEqual(result);
    expect(f.unwrap).toHaveBeenCalledTimes(1);
    expect(f.moveRfq).toHaveBeenCalledTimes(1);
    expect(f.enqueue).toHaveBeenCalledTimes(2);
  });

  it.each([
    'missing',
    'actor',
    'tenant',
    'organization',
    'rfq',
    'time',
    'other instant',
    'version',
    'extra',
    'ambiguous',
  ])(
    'refuses conflicting or missing committed proposal evidence under lock (%s)',
    async (conflict) => {
      const f = fixture();
      const proposal = await f.propose();
      f.tx.rfq.findFirst.mockImplementation(() => {
        const event = f.events[0]!;
        if (conflict === 'missing') f.events.shift();
        if (conflict === 'actor') event.payload.actor.id = second;
        if (conflict === 'tenant') event.payload.tenantId = supplier;
        if (conflict === 'organization') event.organizationId = supplier;
        if (conflict === 'rfq') event.aggregateId = 'RFQ_' + '5'.repeat(26);
        if (conflict === 'time') event.payload.occurredAt = later.toISOString();
        if (conflict === 'other instant') {
          event.createdAt = closedAt;
          event.payload.occurredAt = closedAt.toISOString();
        }
        if (conflict === 'version') event.payload.payload.rfqVersion = 3;
        if (conflict === 'extra') event.payload.payload.extra = price;
        if (conflict === 'ambiguous') f.events.push({ ...event, eventVersion: 2 });
        return f.rfq;
      });
      await expectRefusal(f, proposal);
    },
  );

  it.each([167, 169])(
    'confirms at hour %i and replays after the proposal relay row ages out',
    async (hour) => {
      const f = fixture();
      const proposal = await f.propose();
      const hourMs = 60 * 60 * 1000;
      const event = f.events[0]!;
      event.publishedAt = new Date(atOffset(1000));
      const advance = (hours: number): void => {
        const now = new Date(atOffset(hours * hourMs));
        f.now.mockResolvedValue(now);
        f.read.mockResolvedValue(snapshot(now.toISOString()));
        if (f.events.includes(event) && now.getTime() - event.publishedAt!.getTime() > 168 * hourMs)
          expect(f.events.shift()).toBe(event);
      };
      advance(hour);
      const opened = await f.call(second, proposal);
      advance(hour + 2);
      expect(f.events.map((row) => row.eventName)).toEqual(['QUOTATIONS_OPENED']);
      expect(await f.call(second, proposal)).toEqual(opened);
      expect(f.unwrap).toHaveBeenCalledTimes(1);
      expect(f.moveRfq).toHaveBeenCalledTimes(1);
      expect(f.enqueue).toHaveBeenCalledTimes(2);
    },
  );

  it.each<[string, Partial<Rfq>]>([
    ['RFQ', { id: 'RFQ_' + '7'.repeat(26) }],
    ['tenant', { organizationId: supplier }],
    ['aggregation', { aggregationId: 'AGG_' + '8'.repeat(26) }],
    ['product', { productId: 'PRD_' + '9'.repeat(26) }],
    ['nature', { procurementNature: 'RFP' }],
    ['quantity', { totalQuantity: 11 }],
    ['invitation count', { invitationCount: 2 }],
    ['criteria count', { criteriaCount: issued.length + 1 }],
    ['criteria digest', { criteriaDigest: 'a'.repeat(64) }],
    ['deadline', { quotationClosingAt: receivedAt }],
    ['issue time', { issuedAt: closedAt }],
    ['issuer', { issuedBy: second }],
    ['issue correlation', { issuedCorrelationId: 'sample-other' }],
    ['close time', { closedAt: null }],
    ['closer', { closedBy: second }],
    ['key ID', { keyId: 'RFK_2' }],
    ['public key', { publicKeyPem: 'sample-other' }],
    ['KEK', { kekId: 'v2' }],
    ['nonce', { wrapNonce: Buffer.alloc(12) }],
    ['tag', { wrapTag: Buffer.alloc(16) }],
    ['wrapped key', { wrappedPrivateKey: Buffer.alloc(1) }],
    ['cancellation', { cancelledAt: openingTime }],
    ['state', { status: 'CLOSED' }],
    ['stale version', { version: 2 }],
    ['skipped version', { version: 4 }],
    ['transaction time', { updatedAt: new Date(atOffset(1)) }],
    ['invalid timestamp', { updatedAt: new Date(NaN) }],
  ])('rejects a mismatched opening reload before confirmation: %s', async (_field, change) => {
    const f = fixture();
    const proposal = await f.propose();
    f.moveRfq.mockResolvedValueOnce({
      ...f.rfq,
      status: 'EVALUATING',
      version: f.rfq.version + 1,
      updatedAt: new Date(openingTime),
      ...change,
    });
    f.enqueue.mockClear();
    f.complete.mockClear();
    await expect(f.call(second, proposal)).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'Persisted RFQ opening is inconsistent',
    });
    expect(f.moveRfq).toHaveBeenCalledTimes(1);
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.tx.idempotencyKey.createMany).not.toHaveBeenCalled();
    expect(f.tx.idempotencyKey.create).toHaveBeenCalledTimes(1);
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.saved.has('confirm-key')).toBe(false);
  });

  describe.each(['proposal', 'confirmation'])('%s proof insert', (step) => {
    it.each<[string, Partial<IdempotencyKey> | null]>([
      ['missing result', null],
      ['tenant', { organizationId: supplier }],
      ['RFQ', { endpoint: 'internal:rfq-opening:v1:RFQ_' + '7'.repeat(26) }],
      ['key', { key: 'other-proof' }],
      ['event', { claimToken: 'other-event' }],
      ['digest', { requestHash: 'other-digest' }],
      ['state', { state: 'IN_PROGRESS' }],
      ['status', { responseStatus: 201 }],
      ['sequence or body', { responseBody: '9' }],
      ['event time', { createdAt: later }],
      ['expiry', { expiresAt: later }],
    ])('refuses %s before completing the claim', async (_field, change) => {
      const f = fixture();
      const proposal = step === 'confirmation' ? await f.propose() : undefined;
      const saved = new Map(f.saved);
      f.complete.mockClear();
      f.tx.idempotencyKey.create.mockImplementationOnce(async ({ data }) =>
        change === null ? null : { ...data, ...change },
      );
      await expect(f.call(proposal ? second : first, proposal)).rejects.toMatchObject({
        status: 500,
        code: 'INTERNAL_ERROR',
        message: 'Persisted RFQ opening proof is inconsistent',
      });
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.saved).toEqual(saved);
    });
  });

  it.each(['sequence', 'reviewDigest', 'proposalKey', 'digest'] as const)(
    'refuses a confirmation with substituted %s in the returned proof',
    async (field) => {
      const f = fixture();
      const proposal = await f.propose();
      f.complete.mockClear();
      f.tx.idempotencyKey.create.mockImplementationOnce(async ({ data }) => {
        const body = data.responseBody as {
          sequence: string;
          reviewDigest: string;
          evaluation: { proposalKey: string; digest: string };
        };
        if (field === 'sequence' || field === 'reviewDigest') body[field] += '1';
        else body.evaluation[field] += '1';
        return data;
      });
      await expect(f.call(second, proposal)).rejects.toMatchObject({
        status: 500,
        code: 'INTERNAL_ERROR',
        message: 'Persisted RFQ opening proof is inconsistent',
      });
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.saved.has('confirm-key')).toBe(false);
    },
  );

  it('refuses opening confirmation if qualification evidence is incomplete', async () => {
    const f = fixture();
    const proposal = await f.propose();
    expect(f.tx.idempotencyKey.createMany).not.toHaveBeenCalled();
    f.tx.idempotencyKey.createMany.mockResolvedValueOnce({ count: 0 });
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 500 });
    expect(f.proofs).toHaveLength(1);
  });

  it('replays both receipts after a short retention purge without exposing actors or prices', async () => {
    const f = fixture();
    const proposal = await f.propose();
    const result = await f.call(second, proposal);
    const delayed = new Date(atOffset(2 * 60 * 60 * 1000));
    f.now.mockResolvedValue(delayed);
    f.read.mockResolvedValue(snapshot(delayed.toISOString()));
    expect(f.events.splice(0)).toHaveLength(2);
    expect(f.proofs).toHaveLength(2);
    for (const proof of f.proofs) {
      expect(proof.expiresAt.getTime()).toBeGreaterThan(delayed.getTime());
      expectNotDisclosed(proof, [
        price,
        supplier,
        first,
        second,
        proposal.digest,
        proposal.subjectHash,
      ]);
    }
    expect(await f.propose()).toEqual(proposal);
    expect(await f.call(second, proposal)).toEqual(result);
    expect(f.moveRfq).toHaveBeenCalledTimes(1);
    expect(f.unwrap).toHaveBeenCalledTimes(1);
    expect(f.enqueue).toHaveBeenCalledTimes(2);
    expect(f.tx.idempotencyKey.create).toHaveBeenCalledTimes(2);
    expect(f.tx.idempotencyKey.createMany).toHaveBeenCalledTimes(1);
    const heads = f.tx.idempotencyKey.createMany.mock.calls[0]![0].data;
    expect(heads).toMatchObject([
      {
        organizationId,
        key: quotationId,
        endpoint: 'internal:rfq-qualification-head:v1:' + id,
        responseBody: 'PENDING',
      },
    ]);
    expectNotDisclosed(heads, [
      price,
      supplier,
      first,
      second,
      proposal.digest,
      proposal.subjectHash,
    ]);
  });

  it.each(['missing', 'tenant', 'digest', 'sequence', 'event', 'time', 'retained payload'])(
    'blocks delayed confirmation before unwrap with conflicting proposal evidence (%s)',
    async (change) => {
      const f = fixture();
      const proposal = await f.propose();
      const delayed = new Date(atOffset(169 * 60 * 60 * 1000));
      f.now.mockResolvedValue(delayed);
      f.read.mockResolvedValue(snapshot(delayed.toISOString()));
      const proof = f.proofs[0]!;
      if (change === 'retained payload') f.events[0]!.payload.payload.actorId = second;
      else f.events.shift();
      if (change === 'missing') f.proofs.shift();
      if (change === 'tenant') proof.organizationId = supplier;
      if (change === 'digest') proof.requestHash += 'x';
      if (change === 'sequence') proof.responseBody = '2';
      if (change === 'event') proof.claimToken += 'x';
      if (change === 'time') proof.createdAt = later;
      await expectRefusal(f, proposal);
    },
  );

  it.each(['missing', 'tenant', 'digest', 'sequence', 'time', 'expiry'])(
    'refuses a corrupt confirmation proof after relay cleanup (%s)',
    async (change) => {
      const f = fixture();
      const proposal = await f.propose();
      await f.call(second, proposal);
      const delayed = new Date(atOffset(2 * 60 * 60 * 1000));
      f.now.mockResolvedValue(delayed);
      f.read.mockResolvedValue(snapshot(delayed.toISOString()));
      f.events.length = 0;
      const proof = f.proofs[1]!;
      if (change === 'missing') f.proofs.pop();
      if (change === 'tenant') proof.organizationId = supplier;
      if (change === 'digest') proof.requestHash += 'x';
      if (change === 'sequence') proof.responseBody = '3';
      if (change === 'time') proof.createdAt = later;
      if (change === 'expiry') proof.expiresAt = later;
      await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 500 });
      expect(f.moveRfq).toHaveBeenCalledTimes(1);
      expect(f.unwrap).toHaveBeenCalledTimes(1);
      expect(f.enqueue).toHaveBeenCalledTimes(2);
    },
  );

  it('binds a purged opening to the selected proposal even without a receipt target', async () => {
    const f = fixture();
    const other = await f.propose();
    f.now.mockResolvedValue(new Date(atOffset(1)));
    const chosen = openingProposalSchema.parse(await f.call(first, undefined, {}, 'chosen-key'));
    const result = await f.call(second, chosen);
    const delayed = new Date(atOffset(2 * 60 * 60 * 1000));
    f.now.mockResolvedValue(delayed);
    f.read.mockResolvedValue(snapshot(delayed.toISOString()));
    f.events.length = 0;
    f.targets.clear();
    await expect(f.call(second, other)).rejects.toMatchObject({ status: 500 });
    expect(await f.call(second, chosen)).toEqual(result);
    expect(f.unwrap).toHaveBeenCalledTimes(1);
  });

  it('does not certify two indistinguishable proposal events for the same actor and instant', async () => {
    const f = fixture();
    await f.propose();
    await expect(f.call(first, undefined, {}, 'other-key')).rejects.toMatchObject({ status: 500 });
    expect(f.proofs).toHaveLength(1);
    expect(f.saved.has('other-key')).toBe(false);
    expect(f.unwrap).not.toHaveBeenCalled();
  });

  it('selects the exact committed proposal when several were issued', async () => {
    const f = fixture();
    await f.propose();
    f.now.mockResolvedValue(new Date(atOffset(1)));
    const proposal = openingProposalSchema.parse(await f.call(first, undefined, {}, 'later-key'));
    const result = await f.call(second, proposal);
    expect(f.tx.outboxMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId,
          aggregateId: id,
          eventName: 'RFQ_OPENING',
          createdAt: new Date(proposal.proposedAt),
          payload: { path: ['payload'], equals: f.events[1]!.payload.payload },
        }),
      }),
    );
    expect(await f.call(second, proposal)).toEqual(result);
    expect(f.unwrap).toHaveBeenCalledTimes(1);
  });

  it('conceals RFQs from service callers', async () => {
    const f = fixture();
    await expect(f.call(first, undefined, { authType: 'SERVICE' })).rejects.toMatchObject({
      status: 404,
    });
    expect(f.read).not.toHaveBeenCalled();
  });
  it.each([{ secret: price }, { version: 3 }, { proposedBy: second }])(
    'refuses corrupt stored proposals %#',
    async (change) => {
      const f = fixture();
      const proposal = await f.propose();
      f.saved.set('propose-key', { ...proposal, ...change });
      await expect(f.propose()).rejects.toMatchObject({
        status: 500,
        message: expect.not.stringContaining(price),
      });
      expect(f.unwrap).not.toHaveBeenCalled();
    },
  );
  it('rejects syntactically valid but unverifiable digests on either retry', async () => {
    const f = fixture();
    const proposal = await f.propose();
    await f.call(second, proposal);
    const forged = {
      ...proposal,
      digest: proposal.digest.replace(/.$/, (c) => (c === '0' ? '1' : '0')),
    };
    f.saved.set('propose-key', forged);
    await expect(f.propose()).rejects.toMatchObject({ status: 500 });
    await expect(f.call(second, forged)).rejects.toMatchObject({ status: 500 });
    expect(f.unwrap).toHaveBeenCalledTimes(1);
    expect(f.enqueue).toHaveBeenCalledTimes(2);
  });

  it('requires a committed proposal even for a valid signed proposal retry', async () => {
    const f = fixture();
    await f.propose();
    f.events.pop();
    await expect(f.propose()).rejects.toMatchObject({ status: 500 });
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    expect(f.unwrap).not.toHaveBeenCalled();
  });

  it('requires the command and its proposal to agree on the closed version', async () => {
    const f = fixture();
    const proposal = await f.propose();
    const opened = await f.call(second, proposal);
    f.saved.set('confirm-key', { ...opened, version: 4 });
    await expect(f.call(second, proposal, {}, 'confirm-key', 3)).rejects.toMatchObject({
      status: 500,
    });
    expect(f.moveRfq).toHaveBeenCalledTimes(1);
    expect(f.enqueue).toHaveBeenCalledTimes(2);
  });

  it('binds proposal retries to the identity, key and frozen snapshot', async () => {
    const f = fixture();
    const proposal = await f.propose();
    for (const changes of [{ issuer: 'another' }, { subject: 'another' }])
      await expect(f.call(first, undefined, changes)).rejects.toMatchObject({ status: 500 });
    f.now.mockResolvedValue(new Date(atOffset(1)));
    const other = await f.call(first, undefined, {}, 'other-key');
    f.saved.set('propose-key', other);
    await expect(f.propose()).rejects.toMatchObject({ status: 500 });
    f.saved.set('propose-key', proposal);
    f.rfq.wrapTag.fill(0);
    await expect(f.propose()).rejects.toMatchObject({ status: 500 });
    expect(f.unwrap).not.toHaveBeenCalled();
  });

  it.each([
    ['CLOSED', 2],
    ['CANCELLED', 3],
    ['EVALUATING', 4],
    ['EVALUATED', 3],
    ['CANCELLED', 6],
  ] as const)(
    'rejects opening against %s v%i even with an opening event',
    async (status, version) => {
      const f = fixture();
      const proposal = await f.propose();
      await f.call(second, proposal);
      Object.assign(f.rfq, {
        status,
        version,
        updatedAt: status === 'CLOSED' ? closedAt : later,
        cancelledAt: status === 'CANCELLED' ? later : null,
      });
      await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 500 });
      if (version === 2 || (status === 'CANCELLED' && version === 3))
        expect(await f.propose()).toEqual(proposal);
      expect(f.moveRfq).toHaveBeenCalledTimes(1);
      expect(f.enqueue).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['EVALUATED', 4],
    ['AWARDED', 5],
    ['CANCELLED', 4],
    ['CANCELLED', 5],
  ] as const)('preserves historical receipts after %s v%i', async (status, version) => {
    const f = fixture();
    const proposal = await f.propose();
    const opened = await f.call(second, proposal);
    f.targets.clear(); // Completions before the salt binding.
    Object.assign(f.rfq, {
      status,
      version,
      updatedAt: later,
      cancelledAt: status === 'CANCELLED' ? later : null,
    });
    expect(await f.propose()).toEqual(proposal);
    expect(await f.call(second, proposal)).toEqual(opened);
    expect(f.unwrap).toHaveBeenCalledTimes(1);
    expect(f.moveRfq).toHaveBeenCalledTimes(1);
    expect(f.enqueue).toHaveBeenCalledTimes(2);
    expect(f.tx.outboxMessage.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId,
          aggregateId: id,
          eventName: 'QUOTATIONS_OPENED',
        }),
      }),
    );
  });

  it.each([
    'missing',
    'duplicate',
    'eventVersion',
    'tenant',
    'actor',
    'proposedBy',
    'actorId',
    'quotationCount',
    'rfqVersion',
    'proposal',
  ])('refuses inconsistent opening evidence (%s)', async (field) => {
    const f = fixture();
    const proposal = await f.propose();
    await f.call(second, proposal);
    const event = f.events[1]!;
    switch (field) {
      case 'missing':
        f.events.pop();
        break;
      case 'duplicate':
        f.events.push(event);
        break;
      case 'eventVersion':
        event.eventVersion++;
        break;
      case 'tenant':
        event.payload.tenantId = supplier;
        break;
      case 'actor':
        event.payload.actor.id = first;
        break;
      case 'proposal':
        f.events[0]!.payload.actor.id = second;
        break;
      default:
        event.payload.payload[field] =
          field === 'actorId' ? first : field === 'proposedBy' ? second : 9;
    }
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 500 });
    expect(f.unwrap).toHaveBeenCalledTimes(1);
    expect(f.enqueue).toHaveBeenCalledTimes(2);
  });

  it('binds confirmation retries to the actual second actor and rechecks separation', async () => {
    const f = fixture();
    const proposal = await f.propose();
    await f.call(second, proposal);
    await expect(f.call('USR_THIRD', proposal)).rejects.toMatchObject({ status: 500 });
    await expect(f.call(first, proposal)).rejects.toMatchObject({ status: 403 });
    expect(f.moveRfq).toHaveBeenCalledTimes(1);
  });

  describe.each([
    ['proposal', first],
    ['confirmation', second],
  ] as const)('%s caller', (_step, actor) => {
    it.each(['token bidder', 'live bidder', 'revoked'])(
      'denies %s before key access for reused keys and fresh or stale versions',
      async (reason) => {
        const f = fixture();
        const signed = await f.propose();
        const proposal = actor === second ? signed : undefined;
        const context =
          reason === 'token bidder' ? { organizationIds: [organizationId, supplier] } : {};
        if (reason === 'revoked') f.read.mockResolvedValue(snapshot(undefined, []));
        if (reason === 'live bidder')
          f.read.mockResolvedValue(
            snapshot(undefined, [
              { organizationId, roles },
              { organizationId: supplier, roles: [] },
            ]),
          );
        for (const [key, version] of [
          ['propose-key', 2],
          ['fresh-key', 1],
          ['fresh-key', 2],
        ] as const) {
          for (const fn of [
            f.accessKey,
            f.fetchChain,
            f.sign,
            f.lockRfq,
            f.enqueue,
            f.tx.quotation.findMany,
          ])
            fn.mockClear();
          await expect(f.call(actor, proposal, context, key, version)).rejects.toMatchObject({
            status: 403,
            code: 'FORBIDDEN',
            ...(reason === 'revoked' ? {} : { details: [{ code: 'CONFLICT_OF_INTEREST' }] }),
          });
          expect(f.tx.quotation.findMany.mock.calls).toEqual([
            [
              {
                where: { organizationId, rfqId: id },
                select: { organizationId: true, rfqId: true, supplierOrganizationId: true },
              },
            ],
          ]);
          for (const fn of [f.accessKey, f.fetchChain, f.sign, f.unwrap, f.moveRfq, f.lockRfq])
            expect(fn).not.toHaveBeenCalled();
          expect(f.enqueue).toHaveBeenCalledTimes(1);
          expect(f.enqueue).toHaveBeenCalledWith(
            f.tx,
            expect.objectContaining({
              eventName: 'RFQ_OPENING',
              payload: {
                rfqId: id,
                organizationId,
                rfqVersion: f.rfq.version,
                actorId: actor,
                outcome: 'DENIED',
                refusalCode: 'FORBIDDEN',
              },
            }),
          );
        }
      },
    );
  });

  it.each(['token', 'live'])(
    'denies a first bid arriving during identity verification (%s conflict)',
    async (source) => {
      const f = fixture();
      f.rfq.status = 'PUBLISHED';
      f.tx.quotation.findMany.mockResolvedValueOnce([]);
      if (source === 'live')
        f.read.mockResolvedValue(
          snapshot(undefined, [
            { organizationId, roles },
            { organizationId: supplier, roles: [] },
          ]),
        );
      const context = source === 'token' ? { organizationIds: [organizationId, supplier] } : {};
      await expect(f.call(first, undefined, context)).rejects.toMatchObject({
        status: 403,
        details: [{ code: 'CONFLICT_OF_INTEREST' }],
      });
      expect(f.accessKey).not.toHaveBeenCalled();
      expect(f.enqueue).toHaveBeenCalledTimes(1);
    },
  );

  it('refuses a current-version opening while suppliers can still revise bids', async () => {
    const f = fixture();
    f.rfq.status = 'PUBLISHED';
    f.rfq.version = 1;
    await expect(f.call(first, undefined, {}, 'early-key', f.rfq.version)).rejects.toMatchObject({
      status: 409,
      code: 'INVALID_STATE_TRANSITION',
    });
    expect(f.fetchChain).not.toHaveBeenCalled();
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.unwrap).not.toHaveBeenCalled();
    expect(f.moveRfq).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.saved.size).toBe(0);
    expect(f.enqueue).toHaveBeenCalledTimes(1);
  });

  it('retains the stale version error for an authorized caller', async () => {
    const f = fixture();
    await expect(f.call(first, undefined, {}, 'fresh-key', 1)).rejects.toMatchObject({
      status: 409,
      code: 'OPTIMISTIC_LOCK_FAILED',
    });
    expect(f.accessKey).toHaveBeenCalledTimes(1);
    expect(f.fetchChain).not.toHaveBeenCalled();
    expect(f.saved.size).toBe(0);
  });

  it.each(['fresh-key', 'propose-key'])(
    'rechecks revocation before version checks after waiting on %s',
    async (key) => {
      const f = fixture();
      const proposal = await f.propose();
      const replay = key === 'propose-key';
      if (replay) f.saved.set(key, { ...proposal, version: 3 });
      f.accessKey.mockClear();
      f.read.mockResolvedValueOnce(snapshot()).mockResolvedValue(snapshot(undefined, []));
      await expect(f.call(first, undefined, {}, key, replay ? 2 : 1)).rejects.toMatchObject({
        status: 403,
        code: 'FORBIDDEN',
      });
      expect(f.accessKey).toHaveBeenCalledTimes(1);
      expect(f.enqueue).toHaveBeenLastCalledWith(
        f.tx,
        expect.objectContaining({
          payload: expect.objectContaining({ outcome: 'DENIED', refusalCode: 'FORBIDDEN' }),
        }),
      );
    },
  );

  describe.each([
    ['stale', snapshot('2001-01-01T00:00:00.000Z'), 503, 'UPSTREAM_UNAVAILABLE'],
    ['future', snapshot('2099-01-01T00:00:00.000Z'), 503, 'UPSTREAM_UNAVAILABLE'],
    ['too old by 1ms', snapshot(atOffset(-maxAge - 1)), 503, 'UPSTREAM_UNAVAILABLE'],
    ['ahead by 1ms over skew', snapshot(atOffset(maxFuture + 1)), 503, 'UPSTREAM_UNAVAILABLE'],
    ['revoked', snapshot(undefined, []), 403, 'FORBIDDEN'],
    [
      'conflicted',
      snapshot(undefined, [
        { organizationId, roles },
        { organizationId: supplier, roles: [] },
      ]),
      403,
      'FORBIDDEN',
    ],
  ] as const)('%s membership', (_label, rejected, status, code) => {
    it.each([
      ['proposal', first, first, false],
      ['proposal replay', first, first, true],
      ['confirmation', second, first, false],
      ['confirmation', second, second, false],
      ['confirmation replay', second, first, true],
      ['confirmation replay', second, second, true],
    ] as const)(
      'denies %s by %s for %s and audits only the closed code',
      async (_step, actor, who, replay) => {
        const f = fixture();
        const proposal = actor === second ? await f.propose() : undefined;
        if (replay) await f.call(actor, proposal);
        const saved = new Map(f.saved);
        f.accessKey.mockClear();
        f.unwrap.mockClear();
        f.moveRfq.mockClear();
        f.enqueue.mockClear();
        f.read.mockImplementation(async (user: string) => (user === who ? rejected : snapshot()));
        await expect(f.call(actor, proposal)).rejects.toMatchObject({ status, code });
        if (actor === who) expect(f.accessKey).not.toHaveBeenCalled();
        expect(f.unwrap).not.toHaveBeenCalled();
        expect(f.moveRfq).not.toHaveBeenCalled();
        expect(f.saved).toEqual(saved);
        expect(f.enqueue).toHaveBeenCalledTimes(1);
        expect(f.enqueue).toHaveBeenCalledWith(
          f.tx,
          expect.objectContaining({
            eventName: 'RFQ_OPENING',
            payload: {
              rfqId: id,
              organizationId,
              rfqVersion: f.rfq.version,
              actorId: actor,
              outcome: 'DENIED',
              refusalCode: code,
            },
          }),
        );
      },
    );
  });

  it.each([
    [first, false],
    [second, false],
    [first, true],
    [second, true],
  ] as const)(
    'rechecks %s after waiting for evidence or locks (replay=%s)',
    async (who, replay) => {
      const f = fixture();
      const proposal = await f.propose();
      if (replay) await f.call(second, proposal);
      f.unwrap.mockClear();
      f.moveRfq.mockClear();
      f.read.mockImplementation(async (user: string) =>
        user === who ? snapshot(atOffset(-maxAge)) : snapshot(),
      );
      f.now
        .mockResolvedValueOnce(openingTime)
        .mockResolvedValueOnce(openingTime)
        .mockResolvedValueOnce(openingTime)
        .mockResolvedValue(new Date(openingTime.getTime() + 1));
      await expect(f.call(second, proposal)).rejects.toMatchObject({
        status: 503,
        code: 'UPSTREAM_UNAVAILABLE',
      });
      expect(f.unwrap).not.toHaveBeenCalled();
      expect(f.moveRfq).not.toHaveBeenCalled();
      expect(f.enqueue).toHaveBeenLastCalledWith(
        f.tx,
        expect.objectContaining({
          payload: expect.objectContaining({
            outcome: 'DENIED',
            refusalCode: 'UPSTREAM_UNAVAILABLE',
          }),
        }),
      );
    },
  );

  it('replays each step under fresh authorization, verifies once and never returns the offer', async () => {
    const f = fixture();
    f.read.mockImplementation(async (user: string) =>
      snapshot(atOffset(user === first ? -maxAge : maxFuture)),
    );
    const proposal = await f.propose();
    expect(await f.propose()).toEqual(proposal);
    expect(f.unwrap).not.toHaveBeenCalled();
    const result = await f.call(second, proposal);
    expect(result).toEqual({ rfqId: id, status: 'EVALUATING', version: 3 });
    expect(await f.call(second, proposal)).toEqual(result);
    expect(f.unwrap).toHaveBeenCalledTimes(1);
    expect(f.moveRfq).toHaveBeenCalledTimes(1);
    expect(f.complete).toHaveBeenCalledTimes(2);
    expect(f.complete).toHaveBeenLastCalledWith('confirm-key', result, proposal.salt);
    expect(f.tx.idempotencyKey.create).toHaveBeenCalledTimes(2);
    expect(f.tx.idempotencyKey.createMany).toHaveBeenCalledTimes(1);
    expect(f.enqueue).toHaveBeenCalledTimes(2);
    expect(f.enqueue).toHaveBeenLastCalledWith(
      f.tx,
      expect.objectContaining({
        eventName: 'QUOTATIONS_OPENED',
        payload: {
          quotationCount: 1,
          actorId: second,
          proposedBy: first,
          rfqId: id,
          organizationId,
          rfqVersion: 3,
          outcome: 'OPENED',
        },
      }),
    );
    expect(f.fetchChain).toHaveBeenCalledWith(organizationId, id);
    expect(f.tx.quotation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId, rfqId: id } }),
    );
    const criteriaQuery = {
      where: { organizationId, rfqId: id },
      orderBy: { position: 'asc' },
      take: MAX_CRITERIA + 1,
    };
    expect(f.readCriteria).toHaveBeenCalledTimes(4);
    expect(f.readCriteria).toHaveBeenCalledWith(criteriaQuery);
    expect(f.tx.rfqCriterion.findMany).toHaveBeenCalledTimes(2);
    expect(f.tx.rfqCriterion.findMany).toHaveBeenCalledWith(criteriaQuery);
    const visible = JSON.stringify([
      proposal,
      result,
      f.enqueue.mock.calls.map(([, event]) => event),
    ]);
    for (const secret of [
      price,
      supplier,
      f.row.contentCommitment,
      f.row.ciphertextSha256,
      'sub-' + first,
    ])
      expect(visible).not.toContain(JSON.stringify(secret));
    f.read.mockResolvedValue(snapshot(undefined, []));
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 403 });
    expect(f.moveRfq).toHaveBeenCalledTimes(1);
  });
  it('hides another buyer before evidence, membership, sealed data and audit access', async () => {
    const f = fixture();
    await expect(f.call(first, undefined, { organizationId: supplier })).rejects.toMatchObject({
      status: 404,
    });
    for (const fn of [
      f.accessKey,
      f.fetchChain,
      f.read,
      f.enqueue,
      f.tx.quotation.findMany,
      f.readCriteria,
    ])
      expect(fn).not.toHaveBeenCalled();
  });
  it.each([
    { roles: ['PROCUREMENT_USER'] },
    { roles: [...roles, 'SUPPLIER'] },
    { organizationIds: [organizationId, supplier] },
  ])('denies token conflict or insufficient role %j', async (overrides) => {
    const f = fixture();
    await expect(f.call(first, undefined, overrides)).rejects.toMatchObject({ status: 403 });
    expect(f.fetchChain).not.toHaveBeenCalled();
    expect(f.enqueue).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({
        payload: expect.objectContaining({ outcome: 'DENIED', refusalCode: expect.any(String) }),
      }),
    );
  });
  it('refuses an unevidenced withdrawal before signing despite an intact receipt chain', async () => {
    const f = fixture();
    await f.withdraw();
    f.events.length = 0;
    f.proofs.length = 0;
    await expect(f.propose()).rejects.toMatchObject({ status: 422 });
    expect(f.lockRfq).not.toHaveBeenCalled();
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.events.map((e) => e.payload.payload.outcome)).toEqual(['DENIED']);
  });
  it.each([
    { organizationId: supplier },
    { rfqId: 'RFQ_' + '5'.repeat(26) },
    { supplierOrganizationId: organizationId },
    { quotationId: 'QOT_' + '6'.repeat(26) },
    { revision: 2 },
    { withdrawnBy: first },
    { withdrawnAt: receivedAt.toISOString() },
    { extra: price },
  ])('refuses conflicting withdrawal payload %#', async (change) => {
    const f = fixture();
    const fact = await f.withdraw();
    Object.assign(fact.payload.payload, change);
    await expect(f.propose()).rejects.toMatchObject({
      status: 422,
      message: expect.not.stringContaining(price),
    });
    expect(f.sign).not.toHaveBeenCalled();
  });
  it.each([
    'other organization',
    'tenant',
    'actor',
    'createdAt',
    'duplicate',
    'submitted',
    'updatedBy',
    'updatedAt',
  ])('refuses a conflicting withdrawal %s', async (conflict) => {
    const f = fixture();
    const fact = await f.withdraw();
    if (conflict === 'other organization') f.proofs[0]!.organizationId = supplier;
    if (conflict === 'tenant') fact.payload.tenantId = supplier;
    if (conflict === 'actor') fact.payload.actor.id = second;
    if (conflict === 'createdAt') fact.createdAt = receivedAt;
    if (conflict === 'duplicate') f.events.push(fact);
    if (conflict === 'submitted') Object.assign(f.row, { status: 'SUBMITTED', withdrawnAt: null });
    if (conflict === 'updatedBy') f.row.updatedBy = first;
    if (conflict === 'updatedAt') f.row.updatedAt = receivedAt;
    await expect(f.propose()).rejects.toMatchObject({ status: 422 });
    expect(f.sign).not.toHaveBeenCalled();
  });
  it.each([new Date(receivedAt.getTime() - 1), closedAt])(
    'refuses even matching withdrawal evidence outside the window at %s',
    async (at) => {
      const f = fixture();
      await f.withdraw(at);
      await expect(f.propose()).rejects.toMatchObject({ status: 422 });
    },
  );
  it.each([false, true])('rechecks withdrawals under lock on confirm=%s', async (confirm) => {
    const f = fixture();
    await f.withdraw();
    const proposal = confirm ? await f.propose() : undefined;
    f.sign.mockClear();
    f.tx.rfq.findFirst.mockImplementation(() => {
      f.proofs.shift();
      return f.rfq;
    });
    await expect(f.call(confirm ? second : first, proposal)).rejects.toMatchObject({ status: 422 });
    if (!confirm) expect(f.sign).not.toHaveBeenCalled();
    expect(f.unwrap).not.toHaveBeenCalled();
    expect(f.moveRfq).not.toHaveBeenCalled();
  });
  it('opens after publication and aged relay cleanup, then checks the proof on both replays', async () => {
    const f = fixture();
    const fact = await f.withdraw();
    fact.publishedAt = new Date(withdrawnAt.getTime() + 1000);
    const delayed = new Date('2031-02-11T12:00:00.000Z');
    const retentionMs = 168 * 60 * 60 * 1000;
    expect(fact.publishedAt.getTime()).toBeLessThan(delayed.getTime() - retentionMs);
    expect(f.events.shift()).toBe(fact);
    f.now.mockResolvedValue(delayed);
    f.read.mockResolvedValue(snapshot(delayed.toISOString()));
    const [proof] = f.proofs;
    expect(proof!.expiresAt.getTime()).toBeGreaterThan(delayed.getTime());
    for (const secret of [price, supplier, withdrawer])
      expect(JSON.stringify(proof)).not.toContain(JSON.stringify(secret));
    const proposal = await f.propose();
    const opened = await f.call(second, proposal);
    expect(f.events.at(-1)?.payload.payload.quotationCount).toBe(0);
    expect(await f.propose()).toEqual(proposal);
    expect(await f.call(second, proposal)).toEqual(opened);
    expect(f.tx.idempotencyKey.findMany).toHaveBeenCalledWith({
      where: withdrawalScope(organizationId, id),
      take: 2,
    });
    proof!.requestHash += 'x';
    await expect(f.propose()).rejects.toMatchObject({ status: 422 });
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 422 });
    expect(f.moveRfq).toHaveBeenCalledTimes(1);
    expect(f.unwrap).toHaveBeenCalledTimes(1);
  });
  it.each([
    'missing',
    'duplicate',
    'other RFQ',
    'token',
    'expiry',
    'actor',
    'timestamp',
    'restored',
  ])('refuses a conflicting permanent withdrawal record (%s)', async (change) => {
    const f = fixture();
    await f.withdraw();
    const proof = f.proofs[0]!;
    if (change !== 'missing') f.events.shift();
    if (change === 'missing') f.proofs.shift();
    if (change === 'duplicate') f.proofs.push(proof);
    if (change === 'other RFQ') proof.endpoint += '2';
    if (change === 'token') proof.claimToken += 'x';
    if (change === 'expiry') proof.expiresAt = later;
    if (change === 'actor') f.row.updatedBy = first;
    if (change === 'timestamp') {
      proof.createdAt = receivedAt;
      Object.assign(f.row, { withdrawnAt: receivedAt, updatedAt: receivedAt });
    }
    if (change === 'restored')
      Object.assign(f.row, { status: 'SUBMITTED', withdrawnAt: null, updatedAt: receivedAt });
    await expect(f.propose()).rejects.toMatchObject({ status: 422 });
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.unwrap).not.toHaveBeenCalled();
  });
  it('excludes a genuine withdrawal and verifies it again on both replays', async () => {
    const f = fixture();
    const fact = await f.withdraw();
    const proposal = await f.propose();
    const opened = await f.call(second, proposal);
    expect(f.events.at(-1)?.payload.payload.quotationCount).toBe(0);
    expect(await f.propose()).toEqual(proposal);
    expect(await f.call(second, proposal)).toEqual(opened);
    expect(f.tx.outboxMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId,
          aggregateId: id,
          eventName: 'QUOTATION_WITHDRAWN',
        }),
        take: 2,
      }),
    );
    fact.payload.actor.id = first;
    await expect(f.propose()).rejects.toMatchObject({ status: 422 });
    f.events.shift();
    f.proofs.shift();
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 422 });
    expect(f.moveRfq).toHaveBeenCalledTimes(1);
    expect(f.unwrap).toHaveBeenCalledTimes(1);
  });
  it.each([first, second])('excludes live supplier member %s even on withdrawal', async (who) => {
    const f = fixture();
    await f.withdraw();
    const proposal = await f.propose();
    f.read.mockImplementation(async (user: string) =>
      snapshot(undefined, [
        { organizationId, roles },
        ...(who === user ? [{ organizationId: supplier, roles: [] }] : []),
      ]),
    );
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 403 });
    expect(f.unwrap).not.toHaveBeenCalled();
  });
  it.each([{ userId: first }, { subject: 'sub-' + first }, { issuer: 'other' }])(
    'requires provably distinct people %j',
    async (overrides) => {
      const f = fixture();
      await expect(f.call(second, await f.propose(), overrides)).rejects.toMatchObject({
        status: 403,
      });
      expect(f.unwrap).not.toHaveBeenCalled();
    },
  );
  it('rejects a forged proposer before querying that identity', async () => {
    const f = fixture();
    await expect(
      f.call(second, { ...(await f.propose()), proposedBy: 'USR_OTHER' }),
    ).rejects.toMatchObject({ status: 403 });
    expect(f.read).not.toHaveBeenCalledWith('USR_OTHER');
    expect(f.unwrap).not.toHaveBeenCalled();
  });
  it.each(['audit', 'identity'])('fails closed on unavailable %s', async (source) => {
    const f = fixture();
    const proposal = await f.propose();
    (source === 'audit' ? f.fetchChain : f.read).mockRejectedValue(new Error(price));
    await expect(f.call(second, proposal)).rejects.toMatchObject({
      status: 503,
      message: expect.not.stringContaining(price),
    });
    expect(f.unwrap).not.toHaveBeenCalled();
    expect(f.moveRfq).not.toHaveBeenCalled();
  });
  it('checks that the proposer still holds the opening role at confirmation', async () => {
    const f = fixture();
    const proposal = await f.propose();
    f.read.mockImplementation(async (user: string) =>
      user === first ? snapshot(undefined, []) : snapshot(),
    );
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 403 });
    expect(f.unwrap).not.toHaveBeenCalled();
  });
  it('binds the proposal to the exact closed RFQ', async () => {
    const f = fixture();
    const proposal = await f.propose();
    f.rfq.wrapTag.fill(0);
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 403 });
    expect(f.unwrap).not.toHaveBeenCalled();
  });
  it.each(['SYSTEM_ADMIN', 'UNION_ADMIN', 'AUDITOR'])(
    'conceals the RFQ from %s with a buyer grant',
    async (role) => {
      const f = fixture();
      await expect(f.call(first, undefined, { roles: [...roles, role] })).rejects.toMatchObject({
        status: 404,
      });
      expect(f.read).not.toHaveBeenCalled();
      expect(f.enqueue).toHaveBeenCalledTimes(1);
    },
  );
  it('refuses missing links', async () => {
    const f = fixture();
    f.audit.links.length = 0;
    await expect(f.propose()).rejects.toMatchObject({ status: 422 });
    expect(f.lockRfq).not.toHaveBeenCalled();
  });
  it('rejects a commitment rewritten even in both chains', async () => {
    const f = fixture(true);
    const proposal = await f.propose();
    await expect(f.call(second, proposal)).rejects.toMatchObject({
      status: 422,
      message: expect.not.stringContaining(price),
    });
    expect(f.moveRfq).not.toHaveBeenCalled();
  });
  it.each([
    'version',
    'state',
    'receipt',
    'commitment',
    'ciphertext',
    'withdrawal',
    'supplier',
    'key',
  ])('rejects concurrent %s change under lock', async (field) => {
    const f = fixture();
    const proposal = await f.propose();
    f.tx.rfq.findFirst.mockImplementation(() => {
      switch (field) {
        case 'version':
          f.rfq.version++;
          break;
        case 'state':
          f.rfq.status = 'EVALUATING';
          break;
        case 'receipt':
          f.local.length = 0;
          break;
        case 'commitment':
          f.row.contentCommitment = 'b'.repeat(64);
          break;
        case 'ciphertext':
          f.row.ciphertext.fill(0);
          break;
        case 'withdrawal':
          f.row.status = 'WITHDRAWN';
          break;
        case 'supplier':
          f.row.supplierOrganizationId = organizationId;
          break;
        case 'key':
          f.rfq.wrapTag.fill(0);
          break;
      }
      return f.rfq;
    });
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: expect.any(Number) });
    expect(f.unwrap).not.toHaveBeenCalled();
    expect(f.moveRfq).not.toHaveBeenCalled();
  });
});

describe('buyer quotation review', () => {
  async function opened() {
    const f = fixture();
    await f.call(second, await f.propose());
    f.unwrap.mockClear();
    return f;
  }
  it.each(['PUBLISHED', 'CLOSED', 'CANCELLED'])(
    'projects receipt times only in %s',
    async (status) => {
      const f = fixture();
      f.rfq.status = status;
      expect(await f.review()).toStrictEqual({
        rfqId: id,
        opened: false,
        count: 1,
        items: [{ receivedAt: receivedAt.toISOString() }],
      });
      expect(f.tx.quotation.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { organizationId, rfqId: id },
          select: {
            organizationId: true,
            rfqId: true,
            supplierOrganizationId: true,
            receivedAt: true,
            status: true,
          },
        }),
      );
      expect(f.unwrap).not.toHaveBeenCalled();
      expect(f.fetchChain).not.toHaveBeenCalled();
      expectNotDisclosed([f.proofs, f.events], [price, supplier, quotationId, 'پاسخ']);
    },
  );
  it('authenticates both permanent opening decisions for evaluation without unsealing again', async () => {
    const f = await opened();
    const db = f.tx as unknown as Parameters<typeof confirmsEvaluation>[0];
    const bids = [f.row] as Parameters<typeof confirmsEvaluation>[3];
    await expect(confirmsEvaluation(db, f.keys, f.rfq, bids)).resolves.toBe(true);
    await expect(confirmsEvaluation(db, f.keys, f.rfq, [])).resolves.toBe(false);
    expect(f.unwrap).not.toHaveBeenCalled();
    expectNotDisclosed(f.proofs, [price, supplier, quotationId, 'پاسخ']);
  });
  it('discloses verified contents only after confirmation and keeps audit records minimal', async () => {
    const f = await opened();
    expect(await f.review()).toStrictEqual({
      rfqId: id,
      opened: true,
      count: 1,
      items: [
        {
          quotationId,
          supplierOrganizationId: supplier,
          status: 'SUBMITTED',
          receivedAt: receivedAt.toISOString(),
          content: {
            unitPriceMinor: price,
            answers: issued.map(({ code }) => ({ criterionCode: code, answer: 'پاسخ' })),
          },
        },
      ],
    });
    expect(f.events.at(-1)?.payload.payload).toMatchObject({
      action: 'READ_BUYER_QUOTATIONS',
      outcome: 'READ',
    });
    expect(f.proofs.at(-1)).toMatchObject({
      organizationId,
      endpoint: 'internal:quotation_access_log:v1:' + id,
      state: 'COMPLETED',
      responseStatus: 200,
      expiresAt: new Date('9999-12-31T23:59:59.999Z'),
      responseBody: {
        rfqId: id,
        organizationId,
        accessorOrganizationId: organizationId,
        accessorType: 'USER',
        accessorId: first,
        action: 'READ_BUYER_QUOTATIONS',
        outcome: 'READ',
        refusalCode: null,
      },
    });
    expectNotDisclosed([f.proofs, f.events], [price, supplier, quotationId, 'پاسخ']);
  });
  it.each([
    ['missing row', null],
    ['RFQ', { rfqId: 'other-rfq' }],
    ['owner', { organizationId: supplier }],
    ['accessor tenant', { accessorOrganizationId: supplier }],
    ['accessor type', { accessorType: 'SERVICE' }],
    ['accessor', { accessorId: second }],
    ['correlation', { correlationId: 'other-correlation' }],
    ['action', { action: 'READ_OWN_RECEIPT' }],
    ['outcome', { outcome: 'DENIED' }],
    ['refusal', { refusalCode: 'FORBIDDEN' }],
    ['time', { accessedAt: receivedAt.toISOString() }],
    ['unexpected content', { unitPriceMinor: price }],
  ] as const)(
    'withholds buyer quotations and the event on invalid access evidence (%s)',
    async (_field, change) => {
      const f = await opened();
      f.enqueue.mockClear();
      f.tx.idempotencyKey.create.mockImplementationOnce(async ({ data }) => {
        if (!change) return null;
        Object.assign(data.responseBody as object, change);
        return data;
      });
      await expect(f.review()).rejects.toMatchObject({
        status: 500,
        code: 'INTERNAL_ERROR',
        message: 'Persisted quotation access record is inconsistent',
      });
      expect(f.enqueue).not.toHaveBeenCalled();
    },
  );
  it('omits withdrawals but keeps them in the conflict check', async () => {
    const f = fixture();
    await f.withdraw();
    await f.call(second, await f.propose());
    expect(await f.review()).toStrictEqual({ rfqId: id, opened: true, count: 0, items: [] });
    await expect(f.review({ organizationIds: [organizationId, supplier] })).rejects.toMatchObject({
      status: 403,
    });
  });
  it('hides other tenants and only records denials of related callers', async () => {
    const f = fixture();
    f.repository.findRfq.mockResolvedValue(null);
    await expect(f.review()).rejects.toMatchObject({ status: 404 });
    expect(f.events).toHaveLength(0);
    f.receiptSnapshot.mockResolvedValue({ invited: true, organizationId });
    await expect(
      f.review({ organizationId: supplier, organizationIds: [supplier] }),
    ).rejects.toMatchObject({ status: 404 });
    expect(f.events.at(-1)?.payload.payload).toMatchObject({ outcome: 'DENIED', organizationId });
    expect(f.read).not.toHaveBeenCalled();
    expect(f.unwrap).not.toHaveBeenCalled();
  });
  it('denies revoked membership, missing role, excluded role and live or token conflict', async () => {
    const f = await opened();
    f.read
      .mockResolvedValueOnce(snapshot(undefined, []))
      .mockResolvedValueOnce(snapshot(undefined, [{ organizationId, roles: [] }]))
      .mockResolvedValueOnce(
        snapshot(undefined, [
          { organizationId, roles },
          { organizationId: supplier, roles: [] },
        ]),
      );
    for (const overrides of [
      {},
      {},
      {},
      { roles: [] },
      { roles: [...roles, 'AUDITOR'] },
      { organizationIds: [organizationId, supplier] },
    ]) {
      await expect(f.review(overrides)).rejects.toBeDefined();
      expect(f.events.at(-1)?.payload.payload).toMatchObject({ outcome: 'DENIED' });
    }
    expect(f.unwrap).not.toHaveBeenCalled();
  });
  it('checks membership freshness again under lock', async () => {
    const f = await opened();
    f.now.mockResolvedValueOnce(openingTime).mockResolvedValue(new Date(atOffset(maxAge + 1)));
    await expect(f.review()).rejects.toMatchObject({ status: 503 });
    expect(f.unwrap).not.toHaveBeenCalled();
  });
  it.each(['ciphertext', 'confirmation', 'receipt'])('blocks altered %s', async (target) => {
    const f = await opened();
    if (target === 'ciphertext') f.row.ciphertext[0] = f.row.ciphertext[0]! ^ 1;
    if (target === 'confirmation') f.proofs[1]!.responseBody = '2';
    if (target === 'receipt') f.local[0]!.receipt = 'corrupt';
    await expect(f.review()).rejects.toMatchObject({ status: 422 });
    expect(f.events.at(-1)?.payload.payload).toMatchObject({ outcome: 'INCONSISTENT' });
  });
  it.each(['idempotencyKey', 'outboxMessage'] as const)(
    'does not release results on failed %s write',
    async (store) => {
      const f = await opened();
      f.tx[store].create.mockRejectedValueOnce(new Error('audit failed'));
      await expect(f.review()).rejects.toThrow('audit failed');
    },
  );
});
