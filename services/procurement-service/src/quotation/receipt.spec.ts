import { receiptLink } from '../../test/receipt-link';
import type { Response } from 'express';
import { createHmac, randomBytes } from 'node:crypto';
import { withdrawalProof } from '../../test/withdrawal-proof';
import { EnvKekProvider } from '../rfq/key-provider';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import type { IdempotencyKey } from '../generated/prisma';
import type { PrismaService } from '../prisma/prisma.service';
import { IdempotencyStore } from '../shared/idempotency';
import { QuotationController } from './quotation.controller';
import { QuotationRepository } from './quotation.repository';
import { QuotationService } from './quotation.service';

const keys = new EnvKekProvider('test:' + randomBytes(32).toString('base64'), 'test');
const rfqId = 'RFQ_01H00000000000000000000000';
const issuedAt = new Date('2031-01-09T08:00:00.000Z');
const receivedAt = new Date('2031-01-10T07:59:59.999Z');
const withdrawnAt = new Date('2031-01-10T08:00:00.000Z');
const quotationClosingAt = new Date('2031-01-10T08:00:00.001Z');
const now = new Date('2031-01-11T08:00:00.000Z');
const quotationId = 'QOT_01H00000000000000000000000';
const snapshot = {
  organizationId: 'ORG_BUYER',
  invited: true,
  key: null,
  updatedBy: 'USR_1',
  updatedAt: receivedAt,
  issuedAt,
  quotationClosingAt,
  quotationId,
  status: 'SUBMITTED',
  revision: 2,
  receivedAt,
  withdrawnAt: null,
  ...receiptLink(rfqId, quotationId, 2, receivedAt),
  ciphertext: Buffer.from('private'),
  unitPriceMinor: '123456789',
  note: 'sealed',
};

function setup() {
  const tx = {
    idempotencyKey: {
      create: jest.fn(
        async ({ data }: { data: IdempotencyKey }): Promise<IdempotencyKey | null> => data,
      ),
    },
  };
  const receiptSnapshot = jest.fn().mockResolvedValue(snapshot);
  const invitedRecord = jest
    .fn()
    .mockResolvedValue({ rfq: { id: rfqId, organizationId: snapshot.organizationId } });
  const historicalReceipt = jest.fn().mockResolvedValue(null);
  const quotationReceipt = { findFirst: jest.fn() };
  const enqueue = jest.fn();
  const access = new ProcurementAccess({
    PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
  } as ProcurementEnv);
  const service = new QuotationService(
    ...([
      {
        client: { quotationReceipt },
        transaction: async (work: (t: object) => Promise<unknown>) => work(tx),
      },
      { receiptSnapshot, historicalReceipt },
      { invitedRecord },
      access,
      { enqueue },
      { now: () => now },
      {},
      keys,
      {},
    ] as unknown as ConstructorParameters<typeof QuotationService>),
  );
  const asCaller = <T>(overrides: Partial<RequestContext>, work: () => T) =>
    runWithContext(
      {
        requestId: 'req',
        correlationId: 'corr',
        authType: 'USER',
        roles: ['SUPPLIER'],
        startedAt: 0,
        organizationId: 'ORG_INVITED',
        userId: 'USR_1',
        platformUserId: true,
        ...overrides,
      } as RequestContext,
      work,
    );
  const read = (overrides: Partial<RequestContext> = {}, id = rfqId) =>
    asCaller(overrides, async () => (await service.readOwnReceipt(id))?.receipt ?? null);
  return {
    tx,
    read,
    receiptSnapshot,
    enqueue,
    service,
    asCaller,
    invitedRecord,
    historicalReceipt,
    quotationReceipt,
  };
}

describe('quotation command and replay authorization', () => {
  const excluded = [
    ...['UNION_ADMIN', 'SYSTEM_ADMIN', 'AUDITOR'].map((role) => ({ roles: ['SUPPLIER', role] })),
    { roles: ['SUPPLIER'], authType: 'SERVICE' as const },
  ];
  it.each(excluded)(
    'rechecks replay for the same invited user after a change to %o',
    async (context) => {
      const { read, asCaller, service, receiptSnapshot } = setup();
      const stored = await read();
      const replay = () =>
        service.replayReceipt(rfqId, { command: 'PUT', expectedRevision: 1 }, stored);
      receiptSnapshot.mockClear();
      await expect(asCaller({}, replay)).resolves.toStrictEqual(stored);
      expect(receiptSnapshot).toHaveBeenCalledWith(expect.anything(), 'ORG_INVITED', rfqId, true);
      receiptSnapshot.mockClear();
      await expect(asCaller(context, replay)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(receiptSnapshot).not.toHaveBeenCalled();
    },
  );

  it.each(excluded)(
    'rejects all commands before looking up an invitation for %o',
    async (context) => {
      const { asCaller, service, invitedRecord } = setup();
      await asCaller(context, async () => {
        const forbidden = { code: 'FORBIDDEN' };
        const content = {
          unitPriceMinor: '123456789',
          answers: [{ criterionCode: 'PRICE', answer: 'sealed' }],
        };
        const fence = { hold: jest.fn(), complete: jest.fn() };
        await expect(service.put(rfqId, { content }, fence)).rejects.toMatchObject(forbidden);
        await expect(
          service.put(rfqId, { content, expectedRevision: 2 }, fence),
        ).rejects.toMatchObject(forbidden);
        await expect(service.withdraw(rfqId, { expectedRevision: 2 }, fence)).rejects.toMatchObject(
          forbidden,
        );
        expect(fence.hold).not.toHaveBeenCalled();
        expect(fence.complete).not.toHaveBeenCalled();
        expect(invitedRecord).not.toHaveBeenCalled();
      });
    },
  );
});

const expected = {
  rfqId,
  quotationId: snapshot.quotationId,
  revision: 2,
  status: 'SUBMITTED',
  receipt: snapshot.receipt,
  contentCommitment: snapshot.contentCommitment,
  receivedAt: receivedAt.toISOString(),
  withdrawnAt: null,
};

// Drive the actual duplicate-claim path with a matching digest and an untrusted JSON response.
function replaySetup(responseBody: unknown, responseStatus: number | null = 200) {
  const fixture = setup();
  let requestHash: string;
  const client = {
    idempotencyKey: {
      create: async ({ data }: { data: { requestHash: string } }) => {
        requestHash = data.requestHash;
        throw Object.assign(new Error('duplicate'), { code: 'P2002' });
      },
      findFirst: async () => ({
        requestHash,
        state: 'COMPLETED',
        responseBody,
        responseStatus,
        expiresAt: new Date('2099-01-01T00:00:00Z'),
      }),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(0),
  };
  const prisma = {
    client,
    transaction: (work: (tx: typeof client) => Promise<unknown>) => work(client),
  } as unknown as PrismaService;
  const store = new IdempotencyStore(
    prisma,
    {
      PROCUREMENT_IDEMPOTENCY_TTL_HOURS: 24,
      PROCUREMENT_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 120,
      PROCUREMENT_CLOCK_SKEW_SECONDS: 30,
    },
    { now: async () => now },
  );
  const controller = new QuotationController(fixture.service, store);
  const headers = { authorization: 'Bearer fixture', 'idempotency-key': 'key-abcdefgh' };
  const content = {
    unitPriceMinor: '123456789',
    answers: [{ criterionCode: 'PRICE', answer: 'sealed' }],
  };
  const put = (expectedRevision?: number, token = 'fixture') =>
    fixture.asCaller({}, () =>
      controller.put(
        rfqId,
        expectedRevision === undefined ? { content } : { content, expectedRevision },
        { ...headers, authorization: 'Bearer ' + token },
      ),
    );
  const withdraw = (expectedRevision: number) =>
    fixture.asCaller({}, () => controller.withdraw(rfqId, { expectedRevision }, headers));
  const get = (token = 'fixture') =>
    fixture.asCaller({}, () =>
      controller.readOwnReceipt(rfqId, {} as Response, { authorization: 'Bearer ' + token }),
    );
  return { ...fixture, put, withdraw, get };
}

const withdrawal = {
  organizationId: snapshot.organizationId,
  rfqId,
  quotationId: snapshot.quotationId,
  supplierOrganizationId: 'ORG_INVITED',
  revision: snapshot.revision,
  withdrawnBy: snapshot.updatedBy,
  withdrawnAt: withdrawnAt.toISOString(),
};

function withdrawnRow(at = withdrawnAt, revision = snapshot.revision, actor = snapshot.updatedBy) {
  return {
    ...snapshot,
    ...receiptLink(rfqId, quotationId, revision, receivedAt),
    status: 'WITHDRAWN',
    revision,
    withdrawnAt: at,
    updatedAt: at,
    updatedBy: actor,
    ...withdrawalProof(keys, {
      ...withdrawal,
      revision,
      withdrawnBy: actor,
      withdrawnAt: at.toISOString(),
    }),
  };
}

const invalidTimes = [
  { receivedAt: new Date(issuedAt.getTime() - 1), withdrawnAt: null },
  { receivedAt: quotationClosingAt, withdrawnAt: null },
  { receivedAt, withdrawnAt: new Date(receivedAt.getTime() - 1) },
  { receivedAt, withdrawnAt: quotationClosingAt },
];

describe('confidential quotation command replays after closing', () => {
  const withdrawn = { ...expected, status: 'WITHDRAWN', withdrawnAt: withdrawnAt.toISOString() };
  const finalRow = withdrawnRow();
  const invalid = { code: 'INTERNAL_ERROR' };
  const otherRfq = 'RFQ_01H00000000000000000000001';

  it.each([
    ['corrupt receipt', { receipt: '0'.repeat(64) }],
    ['missing proof', { key: null }],
    ['changed claim', { claimToken: 'changed' }],
    ['changed digest', { requestHash: 'invalid' }],
    ['changed actor', { updatedBy: 'USR_OTHER' }],
    ['changed update time', { updatedAt: receivedAt }],
    ['changed completion time', { createdAt: receivedAt }],
    ['changed acknowledgement', { responseBody: false }],
    ...Object.entries({
      organizationId: 'ORG_OTHER_BUYER',
      rfqId: otherRfq,
      quotationId: 'QOT_01H00000000000000000000001',
      supplierOrganizationId: 'ORG_OTHER_SUPPLIER',
      revision: 1,
    }).map(
      ([field, value]) =>
        [
          'swapped proof for another ' + field,
          { requestHash: withdrawalProof(keys, { ...withdrawal, [field]: value }).requestHash },
        ] as const,
    ),
  ] as const)(
    'audits inconsistent withdrawal and refuses GET and retry for %s',
    async (_label, patch) => {
      const { read, withdraw, receiptSnapshot, enqueue } = replaySetup(withdrawn);
      receiptSnapshot.mockResolvedValue({ ...finalRow, ...patch });
      await expect(read()).rejects.toMatchObject(invalid);
      expect(enqueue.mock.calls[0][1].payload).toMatchObject({
        action: 'READ_OWN_RECEIPT',
        outcome: 'INCONSISTENT',
      });
      await expect(withdraw(2)).rejects.toMatchObject(invalid);
      expect(enqueue).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects a rewritten time even if the stored response and timestamps all match', async () => {
    const { read, withdraw, receiptSnapshot } = replaySetup({
      ...withdrawn,
      withdrawnAt: receivedAt.toISOString(),
    });
    receiptSnapshot.mockResolvedValue({
      ...finalRow,
      withdrawnAt: receivedAt,
      updatedAt: receivedAt,
      createdAt: receivedAt,
    });
    await expect(read()).rejects.toMatchObject(invalid);
    await expect(withdraw(2)).rejects.toMatchObject(invalid);
  });

  it('rejects a quotation reverted to submitted despite a permanent withdrawal', async () => {
    const { read, put, receiptSnapshot } = replaySetup(expected);
    receiptSnapshot.mockResolvedValue({ ...finalRow, status: 'SUBMITTED', withdrawnAt: null });
    await expect(read()).rejects.toMatchObject(invalid);
    await expect(put(1)).rejects.toMatchObject(invalid);
  });

  it('allows a supplier colleague to read but binds the retry to the withdrawing user', async () => {
    const { read, withdraw, receiptSnapshot } = replaySetup(withdrawn);
    receiptSnapshot.mockResolvedValue(withdrawnRow(withdrawnAt, 2, 'USR_COLLEAGUE'));
    await expect(read()).resolves.toStrictEqual(withdrawn);
    await expect(withdraw(2)).rejects.toMatchObject(invalid);
  });

  it.each(invalidTimes)('rejects matching stored and current times %o', async (times) => {
    const status = times.withdrawnAt ? 'WITHDRAWN' : 'SUBMITTED';
    const { put, withdraw, receiptSnapshot, enqueue } = replaySetup({
      ...expected,
      status,
      receivedAt: times.receivedAt.toISOString(),
      withdrawnAt: times.withdrawnAt?.toISOString() ?? null,
    });
    receiptSnapshot.mockResolvedValue({ ...snapshot, status, ...times });
    await expect(times.withdrawnAt ? withdraw(2) : put(1)).rejects.toMatchObject(invalid);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([new Date(issuedAt.getTime() - 1), new Date(receivedAt.getTime() + 1)])(
    'rejects a matching historical link outside issuance through latest receipt at %s',
    async (time) => {
      const link = receiptLink(rfqId, quotationId, 1, time);
      const { put, historicalReceipt } = replaySetup({
        ...expected,
        revision: 1,
        receipt: link.receipt,
        receivedAt: time.toISOString(),
      });
      historicalReceipt.mockResolvedValue({ ...link, receivedAt: time });
      await expect(put()).rejects.toMatchObject(invalid);
    },
  );

  it('only projects the original submission fields after withdrawal', async () => {
    const { put, receiptSnapshot, enqueue, historicalReceipt } = replaySetup({
      ...snapshot,
      ...expected,
    });
    receiptSnapshot.mockResolvedValue(finalRow);
    await expect(put(1)).resolves.toStrictEqual({
      ...expected,
      receiptTag: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(historicalReceipt).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('replays a withdrawal only for the exact command and final revision', async () => {
    const { put, withdraw, receiptSnapshot } = replaySetup({ ...withdrawn, private: 'sealed' });
    receiptSnapshot.mockResolvedValue(finalRow);
    await expect(withdraw(2)).resolves.toStrictEqual({
      ...withdrawn,
      receiptTag: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    await expect(withdraw(1)).rejects.toMatchObject(invalid);
    await expect(put(1)).rejects.toMatchObject(invalid);
    receiptSnapshot.mockResolvedValue({ ...finalRow, withdrawnAt: receivedAt });
    await expect(withdraw(2)).rejects.toMatchObject(invalid);
    receiptSnapshot.mockResolvedValue(snapshot);
    await expect(withdraw(2)).rejects.toMatchObject(invalid);
  });

  it('rejects a submitted revision for create, a later revision, or withdrawal', async () => {
    const { put, withdraw, receiptSnapshot } = replaySetup(expected);
    receiptSnapshot.mockResolvedValue(finalRow);
    await expect(put()).rejects.toMatchObject(invalid);
    await expect(put(2)).rejects.toMatchObject(invalid);
    await expect(withdraw(2)).rejects.toMatchObject(invalid);
  });

  it('rejects a relocated genesis on historical PUT retry even when the cached digest matches', async () => {
    const link = { ...receiptLink(rfqId, quotationId, 1, receivedAt), receivedAt };
    const original = { ...expected, revision: 1, receipt: link.receipt };
    const { put, historicalReceipt, quotationReceipt, enqueue } = replaySetup(original);
    const repository = new QuotationRepository();
    historicalReceipt.mockImplementation(repository.historicalReceipt.bind(repository));
    quotationReceipt.findFirst
      .mockResolvedValueOnce(link)
      .mockResolvedValueOnce({ ...link, seq: 37 })
      .mockResolvedValue(null);
    await expect(put()).resolves.toStrictEqual({
      ...original,
      receiptTag: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    await expect(put()).rejects.toMatchObject(invalid);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects a corrupt historical digest even if the cached receipt agrees', async () => {
    const receipt = '0'.repeat(64);
    const { put, historicalReceipt } = replaySetup({ ...expected, revision: 1, receipt });
    historicalReceipt.mockResolvedValue({
      ...receiptLink(rfqId, quotationId, 1, receivedAt),
      receivedAt,
      receipt,
    });
    await expect(put()).rejects.toMatchObject(invalid);
  });

  it.each([1, 2])(
    'confirms historical revision %i against its own immutable link',
    async (revision) => {
      const at = revision === 1 ? issuedAt : receivedAt;
      const link = { ...receiptLink(rfqId, quotationId, revision, at), receivedAt: at };
      const original = {
        ...expected,
        receipt: link.receipt,
        contentCommitment: link.contentCommitment,
        receivedAt: link.receivedAt.toISOString(),
        revision,
      };
      const { put, receiptSnapshot, historicalReceipt } = replaySetup({
        ...original,
        private: 'sealed',
      });
      receiptSnapshot.mockResolvedValue(withdrawnRow(withdrawnAt, 3));
      historicalReceipt
        .mockResolvedValueOnce(link)
        .mockResolvedValueOnce({ ...link, receipt: '0'.repeat(64) });
      const replay = () => put(revision === 1 ? undefined : revision - 1);
      await expect(replay()).resolves.toStrictEqual({
        ...original,
        receiptTag: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(historicalReceipt).toHaveBeenCalledWith(expect.anything(), {
        organizationId: snapshot.organizationId,
        rfqId,
        quotationId: snapshot.quotationId,
        revision,
      });
      await expect(replay()).rejects.toMatchObject(invalid);
      await expect(replay()).rejects.toMatchObject(invalid);
    },
  );

  it.each([
    null,
    [],
    {},
    { ...expected, rfqId: otherRfq, revision: -1, private: 'sealed' },
    { ...expected, rfqId: otherRfq },
    { ...expected, quotationId: 'QOT_01H00000000000000000000001' },
    { ...expected, revision: -1 },
    { ...expected, revision: '2' },
    { ...expected, status: 'OPEN' },
    { ...expected, withdrawnAt: now.toISOString() },
    { ...expected, receivedAt: 'invalid' },
    { ...expected, receipt: 'private' },
    { ...expected, receipt: 'c'.repeat(64) },
    { ...expected, contentCommitment: 'd'.repeat(64) },
  ])('rejects corrupted receipt %# without following stored identifiers', async (body) => {
    const { put, receiptSnapshot, historicalReceipt } = replaySetup(body);
    await expect(put(1)).rejects.toMatchObject({
      ...invalid,
      message: 'Quotation receipt is inconsistent',
    });
    expect(receiptSnapshot).toHaveBeenCalledWith(expect.anything(), 'ORG_INVITED', rfqId, true);
    expect(historicalReceipt).not.toHaveBeenCalled();
  });

  it.each([null, 201, 409])('rejects stored HTTP status %s', async (status) => {
    await expect(replaySetup(expected, status).put(1)).rejects.toMatchObject(invalid);
  });

  it('refuses a future receipt even if the request and response revisions agree', async () => {
    const { put, historicalReceipt } = replaySetup({ ...expected, revision: 3 });
    await expect(put(2)).rejects.toMatchObject(invalid);
    expect(historicalReceipt).not.toHaveBeenCalled();
  });

  it('checks the caller tenant even for a valid receipt owned by another supplier', async () => {
    const { service, asCaller, receiptSnapshot } = setup();
    receiptSnapshot.mockResolvedValue({
      ...snapshot,
      quotationId: 'QOT_01H00000000000000000000001',
    });
    await expect(
      asCaller({ organizationId: 'ORG_OTHER' }, () =>
        service.replayReceipt(rfqId, { command: 'PUT', expectedRevision: 1 }, expected),
      ),
    ).rejects.toMatchObject(invalid);
    expect(receiptSnapshot).toHaveBeenCalledWith(expect.anything(), 'ORG_OTHER', rfqId, true);
  });

  it.each([null, { ...snapshot, invited: false }, { ...snapshot, quotationId: null }])(
    'withholds history after loss of invitation or ownership %#',
    async (row) => {
      const { put, receiptSnapshot, historicalReceipt } = replaySetup({ ...expected, revision: 1 });
      receiptSnapshot.mockResolvedValue(row);
      await expect(put()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(historicalReceipt).not.toHaveBeenCalled();
    },
  );
});

describe('supplier receipt recovery after closing', () => {
  it('projects only the latest receipt and audits every read without sealed data', async () => {
    const { read, receiptSnapshot, enqueue, tx } = setup();
    await expect(read()).resolves.toStrictEqual(expected);
    await expect(read()).resolves.toStrictEqual(expected);
    expect(receiptSnapshot).toHaveBeenCalledWith(tx, 'ORG_INVITED', rfqId, true);
    const inserts = tx.idempotencyKey.create.mock.calls;
    expect(inserts).toHaveLength(2);
    expect(inserts[0][0].data.key).not.toEqual(inserts[1][0].data.key);
    for (const [{ data }] of inserts) {
      expect(data).toStrictEqual({
        organizationId: 'ORG_BUYER',
        endpoint: `internal:quotation_access_log:v1:${rfqId}`,
        key: expect.any(String),
        claimToken: expect.any(String),
        requestHash: expect.stringMatching(/^hmac-v1:/),
        state: 'COMPLETED',
        responseStatus: 200,
        responseBody: {
          organizationId: 'ORG_BUYER',
          rfqId,
          accessorType: 'USER',
          accessorOrganizationId: 'ORG_INVITED',
          accessorId: 'USR_1',
          correlationId: 'corr',
          action: 'READ_OWN_RECEIPT',
          outcome: 'READ',
          refusalCode: null,
          accessedAt: now.toISOString(),
        },
        createdAt: now,
        expiresAt: new Date('9999-12-31T23:59:59.999Z'),
      });
    }
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith(tx, {
      eventName: 'QUOTATION_ACCESSED',
      aggregateId: rfqId,
      organizationId: 'ORG_BUYER',
      occurredAt: now,
      payload: {
        rfqId,
        organizationId: 'ORG_BUYER',
        action: 'READ_OWN_RECEIPT',
        outcome: 'READ',
        accessedAt: now.toISOString(),
      },
    });
  });
  it('rejects malformed identifiers before querying or auditing', async () => {
    const { read, receiptSnapshot, enqueue } = setup();
    await expect(read({}, 'malformed')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(receiptSnapshot).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
  it('retains the revision when withdrawal and receipt share a millisecond', async () => {
    const { read, receiptSnapshot } = setup();
    receiptSnapshot.mockResolvedValue(withdrawnRow(receivedAt));
    await expect(read()).resolves.toMatchObject({
      status: 'WITHDRAWN',
      revision: 2,
      withdrawnAt: receivedAt.toISOString(),
    });
  });
  it.each(invalidTimes)('audits inconsistent receipt times %o before refusing', async (times) => {
    const { read, receiptSnapshot, enqueue, tx } = setup();
    const status = times.withdrawnAt ? 'WITHDRAWN' : 'SUBMITTED';
    receiptSnapshot.mockResolvedValue({ ...snapshot, status, ...times });
    await expect(read()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Quotation receipt is inconsistent',
    });
    expect(tx.idempotencyKey.create.mock.calls[0][0].data.responseBody).toMatchObject({
      outcome: 'INCONSISTENT',
      refusalCode: 'INTERNAL_ERROR',
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(tx, {
      eventName: 'QUOTATION_ACCESSED',
      aggregateId: rfqId,
      organizationId: snapshot.organizationId,
      occurredAt: now,
      payload: {
        rfqId,
        organizationId: snapshot.organizationId,
        action: 'READ_OWN_RECEIPT',
        outcome: 'INCONSISTENT',
        accessedAt: now.toISOString(),
      },
    });
  });
  it('only treats a missing quotation for an invited supplier as empty', async () => {
    const { read, receiptSnapshot, enqueue, tx } = setup();
    receiptSnapshot.mockResolvedValue({ ...snapshot, quotationId: null });
    await expect(read()).resolves.toBeNull();
    expect(tx.idempotencyKey.create.mock.calls[0][0].data.responseBody).toMatchObject({
      outcome: 'EMPTY',
      refusalCode: null,
    });
    expect(enqueue.mock.calls[0][1].payload.outcome).toBe('EMPTY');
  });
  it('accepts a first revision following another supplier but rejects it as genesis', async () => {
    const { read, receiptSnapshot, enqueue } = setup();
    const previous = receiptLink(rfqId, 'QOT_01H00000000000000000000001', 1, issuedAt);
    const link = receiptLink(rfqId, quotationId, 1, receivedAt, previous);
    const row = { ...snapshot, revision: 1, ...link };
    receiptSnapshot.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...row, seq: 1 });
    await expect(read()).resolves.toStrictEqual({
      ...expected,
      revision: 1,
      receipt: link.receipt,
    });
    await expect(read()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(enqueue.mock.calls[1][1].payload.outcome).toBe('INCONSISTENT');
  });
  it.each([
    { receipt: null },
    { receipt: '0'.repeat(64) },
    { previousReceipt: '0'.repeat(64) },
    { ciphertextSha256: '0'.repeat(64) },
    { contentCommitment: '0'.repeat(64) },
    { receivedAt: issuedAt },
    { seq: null },
    { ...receiptLink('RFQ_01H00000000000000000000001', quotationId, 2, receivedAt) },
    { quotationId: 'private' },
    { revision: 0 },
    { status: 'WITHDRAWN' },
    { contentCommitment: 'private' },
    { issuedAt: null },
    { quotationClosingAt: null },
    { receivedAt: new Date(NaN) },
    { status: 'WITHDRAWN', withdrawnAt: new Date(NaN) },
  ])('fails closed for inconsistent metadata %o', async (patch) => {
    const { read, receiptSnapshot, enqueue } = setup();
    receiptSnapshot.mockResolvedValue({ ...snapshot, ...patch });
    await expect(read()).rejects.toThrow();
    expect(enqueue.mock.calls[0][1].payload.outcome).toBe('INCONSISTENT');
  });
  it.each([
    { roles: ['FLEET_MANAGER'] },
    ...['AUDITOR', 'UNION_ADMIN', 'SYSTEM_ADMIN'].map((role) => ({
      roles: ['SUPPLIER', role],
    })),
    {
      roles: ['SUPPLIER'],
      authType: 'SERVICE' as const,
      callerService: 'test-service',
      userId: undefined,
    },
  ])('conceals the invitation from unauthorized callers %o', async (context) => {
    const { read, receiptSnapshot, enqueue, tx } = setup();
    await expect(read(context)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(receiptSnapshot).toHaveBeenCalledWith(tx, 'ORG_INVITED', rfqId, false);
    expect(tx.idempotencyKey.create.mock.calls[0][0].data).toMatchObject({
      organizationId: 'ORG_BUYER',
      responseBody: {
        accessorOrganizationId: 'ORG_INVITED',
        accessorId: 'callerService' in context ? 'test-service' : 'USR_1',
        outcome: 'DENIED',
        refusalCode: context.roles.includes('FLEET_MANAGER') ? 'INSUFFICIENT_ROLE' : 'FORBIDDEN',
      },
    });
    expect(enqueue.mock.calls[0][1].payload.outcome).toBe('DENIED');
  });
  it.each(['AUDITOR', 'UNION_ADMIN', 'SYSTEM_ADMIN'])(
    'audits a prohibited buyer %s even with the supplier grant',
    async (role) => {
      const { read, receiptSnapshot, enqueue, tx } = setup();
      receiptSnapshot.mockResolvedValue({ ...snapshot, invited: false });
      await expect(
        read({ organizationId: 'ORG_BUYER', roles: ['SUPPLIER', role] }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(receiptSnapshot).toHaveBeenCalledWith(tx, 'ORG_BUYER', rfqId, false);
      expect(tx.idempotencyKey.create.mock.calls[0][0].data).toMatchObject({
        organizationId: 'ORG_BUYER',
        responseBody: {
          accessorOrganizationId: 'ORG_BUYER',
          outcome: 'DENIED',
          refusalCode: 'FORBIDDEN',
        },
      });
      expect(enqueue.mock.calls[0][1].payload.outcome).toBe('DENIED');
    },
  );
  it('never gives the buyer a supplier receipt', async () => {
    const { read, receiptSnapshot, enqueue, tx } = setup();
    receiptSnapshot.mockResolvedValue({ ...snapshot, invited: false });
    await expect(read({ organizationId: 'ORG_BUYER' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(enqueue.mock.calls[0][1].payload.outcome).toBe('DENIED');
    await expect(
      read({ organizationId: 'ORG_BUYER', roles: ['FLEET_MANAGER'] }),
    ).rejects.toMatchObject({
      code: 'INSUFFICIENT_ROLE',
    });
    expect(enqueue.mock.calls[1][1].payload.outcome).toBe('DENIED');
    expect(tx.idempotencyKey.create.mock.calls[1][0].data.responseBody).toMatchObject({
      refusalCode: 'INSUFFICIENT_ROLE',
    });
  });
  it('leaves no record under a foreign tenant after loss of invitation', async () => {
    const { read, receiptSnapshot, enqueue, tx } = setup();
    receiptSnapshot.mockResolvedValue(null);
    await expect(read({ organizationId: 'ORG_OTHER' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(receiptSnapshot).toHaveBeenCalledWith(tx, 'ORG_OTHER', rfqId, true);
    expect(tx.idempotencyKey.create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
  it.each([['SUPPLIER'], ['AUDITOR']])('fails closed on a log failure for %s', async (role) => {
    const { read, enqueue, tx } = setup();
    tx.idempotencyKey.create.mockRejectedValue(new Error('log unavailable'));
    await expect(read({ roles: [role] })).rejects.toThrow('log unavailable');
    expect(enqueue).not.toHaveBeenCalled();
  });
  it.each<[string, Partial<IdempotencyKey> | null]>([
    ['missing result', null],
    ['owner', { organizationId: 'ORG_INVITED' }],
    ['endpoint', { endpoint: 'internal:quotation_access_log:v1:other' }],
    ['key', { key: 'other-key' }],
    ['claim', { claimToken: 'other-claim' }],
    ['digest', { requestHash: 'other-digest' }],
    ['state', { state: 'IN_PROGRESS' }],
    ['status', { responseStatus: null }],
    ['body', { responseBody: null }],
  ])('withholds the receipt and event on an invalid access insert (%s)', async (_field, change) => {
    const { read, enqueue, tx } = setup();
    tx.idempotencyKey.create.mockImplementationOnce(async ({ data }) =>
      change === null ? null : Object.assign(data, change),
    );
    await expect(read()).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'Persisted quotation access record is inconsistent',
    });
    expect(enqueue).not.toHaveBeenCalled();
  });
  it.each(['createdAt', 'expiresAt'] as const)(
    'rejects in-place changes to the access record %s before enqueue',
    async (field) => {
      const { read, enqueue, tx } = setup();
      tx.idempotencyKey.create.mockImplementationOnce(async ({ data }) => {
        data[field].setTime(data[field].getTime() - 1);
        return data;
      });
      await expect(read()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(enqueue).not.toHaveBeenCalled();
    },
  );
  it('withholds the receipt when the audit cannot commit', async () => {
    const { read, enqueue, tx } = setup();
    enqueue.mockRejectedValue(new Error('outbox unavailable'));
    await expect(read()).rejects.toThrow('outbox unavailable');
    expect(tx.idempotencyKey.create).toHaveBeenCalledTimes(1);
  });
});

it('binds authorized reads and replay to their own wire context without changing the saved projection', async () => {
  const saved = { ...expected };
  const { get, put } = replaySetup(saved);
  const mac = (token: string, command: unknown[]) => {
    const key = createHmac('sha256', token).update('rfq-quotation-receipt:v1').digest();
    return createHmac('sha256', key)
      .update(
        JSON.stringify([
          'ORG_BUYER',
          'ORG_INVITED',
          rfqId,
          ...command,
          quotationId,
          'SUBMITTED',
          2,
          expected.receivedAt,
          expected.contentCommitment,
          expected.receipt,
          null,
        ]),
      )
      .digest('hex');
  };
  for (const token of ['fixture', 'refreshed']) {
    await expect(get(token)).resolves.toStrictEqual({
      ...expected,
      receiptTag: mac(token, ['READ', null, null, null, null, null]),
    });
    await expect(put(1, token)).resolves.toStrictEqual({
      ...expected,
      receiptTag: mac(token, [
        'REVISE',
        'key-abcdefgh',
        1,
        '123456789',
        [['PRICE', 'sealed']],
        null,
      ]),
    });
  }
  expect(saved).toStrictEqual(expected);
});

it('refuses an empty binding credential before reading or replaying a receipt', async () => {
  const { get, put, receiptSnapshot, invitedRecord } = replaySetup(expected);
  await expect(get('')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(put(1, '')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(receiptSnapshot).not.toHaveBeenCalled();
  expect(invitedRecord).not.toHaveBeenCalled();
});
