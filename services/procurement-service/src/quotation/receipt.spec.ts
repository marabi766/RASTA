import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { QuotationService } from './quotation.service';

const rfqId = 'RFQ_01H00000000000000000000000';
const receivedAt = new Date('2031-01-10T07:59:59.999Z');
const now = new Date('2031-01-11T08:00:00.000Z');
const snapshot = {
  organizationId: 'ORG_BUYER',
  invited: true,
  quotationId: 'QOT_01H00000000000000000000000',
  status: 'SUBMITTED',
  revision: 2,
  receivedAt,
  withdrawnAt: null,
  receipt: 'a'.repeat(64),
  contentCommitment: 'b'.repeat(64),
  ciphertext: Buffer.from('private'),
  unitPriceMinor: '123456789',
  note: 'sealed',
};

function setup() {
  const tx = {};
  const receiptSnapshot = jest.fn().mockResolvedValue(snapshot);
  const invitedRecord = jest.fn().mockResolvedValue({ rfq: { id: rfqId } });
  const findOwn = jest.fn().mockResolvedValue({ id: snapshot.quotationId });
  const enqueue = jest.fn();
  const access = new ProcurementAccess({
    PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
  } as ProcurementEnv);
  const service = new QuotationService(
    ...([
      { client: {}, transaction: async (work: (t: object) => Promise<unknown>) => work(tx) },
      { receiptSnapshot, findOwn },
      { invitedRecord },
      access,
      { enqueue },
      { now: () => now },
      {},
      {},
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
    asCaller(overrides, () => service.readOwnReceipt(id));
  return { tx, read, receiptSnapshot, enqueue, service, asCaller, invitedRecord, findOwn };
}

describe('quotation command and replay authorization', () => {
  const excluded = [
    ...['UNION_ADMIN', 'SYSTEM_ADMIN', 'AUDITOR'].map((role) => ({ roles: ['SUPPLIER', role] })),
    { roles: ['SUPPLIER'], authType: 'SERVICE' as const },
  ];
  it.each(excluded)(
    'rechecks replay for the same invited user after a change to %o',
    async (context) => {
      const { read, asCaller, service, invitedRecord, findOwn } = setup();
      const stored = await read();
      if (!stored) throw new Error('Expected the invited supplier’s receipt');
      await asCaller({}, () => service.assertReplayVisible(stored));
      expect(invitedRecord).toHaveBeenCalledWith('ORG_INVITED', rfqId);
      expect(findOwn).toHaveBeenCalledWith(expect.anything(), { id: rfqId }, 'ORG_INVITED');
      invitedRecord.mockClear();
      findOwn.mockClear();
      await expect(
        asCaller(context, () => service.assertReplayVisible(stored)),
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(invitedRecord).not.toHaveBeenCalled();
      expect(findOwn).not.toHaveBeenCalled();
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

describe('supplier receipt recovery after closing', () => {
  it('projects only the latest receipt and audits every read without sealed data', async () => {
    const { read, receiptSnapshot, enqueue, tx } = setup();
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
    await expect(read()).resolves.toStrictEqual(expected);
    await expect(read()).resolves.toStrictEqual(expected);
    expect(receiptSnapshot).toHaveBeenCalledWith(tx, 'ORG_INVITED', rfqId, true);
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
  it('retains the revision on withdrawal', async () => {
    const { read, receiptSnapshot } = setup();
    receiptSnapshot.mockResolvedValue({ ...snapshot, status: 'WITHDRAWN', withdrawnAt: now });
    await expect(read()).resolves.toMatchObject({
      status: 'WITHDRAWN',
      revision: 2,
      withdrawnAt: now.toISOString(),
    });
  });
  it('only treats a missing quotation for an invited supplier as empty', async () => {
    const { read, receiptSnapshot, enqueue } = setup();
    receiptSnapshot.mockResolvedValue({ ...snapshot, quotationId: null });
    await expect(read()).resolves.toBeNull();
    expect(enqueue.mock.calls[0][1].payload.outcome).toBe('EMPTY');
  });
  it.each([
    { receipt: null },
    { quotationId: 'private' },
    { revision: 0 },
    { status: 'WITHDRAWN' },
    { contentCommitment: 'private' },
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
    { roles: ['SUPPLIER'], authType: 'SERVICE' as const },
  ])('conceals the invitation from unauthorized callers %o', async (context) => {
    const { read, receiptSnapshot, enqueue, tx } = setup();
    await expect(read(context)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(receiptSnapshot).toHaveBeenCalledWith(tx, 'ORG_INVITED', rfqId, false);
    expect(enqueue.mock.calls[0][1].payload.outcome).toBe('DENIED');
  });
  it('never gives the buyer a supplier receipt', async () => {
    const { read, receiptSnapshot, enqueue } = setup();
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
  });
  it('leaves no record under a foreign tenant after loss of invitation', async () => {
    const { read, receiptSnapshot, enqueue, tx } = setup();
    receiptSnapshot.mockResolvedValue(null);
    await expect(read({ organizationId: 'ORG_OTHER' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(receiptSnapshot).toHaveBeenCalledWith(tx, 'ORG_OTHER', rfqId, true);
    expect(enqueue).not.toHaveBeenCalled();
  });
  it('withholds the receipt when the audit cannot commit', async () => {
    const { read, enqueue } = setup();
    enqueue.mockRejectedValue(new Error('outbox unavailable'));
    await expect(read()).rejects.toThrow('outbox unavailable');
  });
});
