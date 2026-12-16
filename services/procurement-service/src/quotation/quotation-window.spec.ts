import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { generateSealingKeyPair } from '@rasta/sealing';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { QuotationRepository } from './quotation.repository';
import { QuotationService } from './quotation.service';

const supplier = 'ORG_SUPPLIER';
const issuedAt = new Date('2031-02-01T10:00:00Z');
const at = (ms: number): Date => new Date(issuedAt.getTime() + ms);
const env = {
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
  PROCUREMENT_SUPPLIER_STANDING_MAX_AGE_MS: 1000,
  PROCUREMENT_SUPPLIER_STANDING_MAX_FUTURE_MS: 0,
  PROCUREMENT_QUOTATION_MAX_REVISIONS: 5,
} as ProcurementEnv;
let publicKeyPem: string;
beforeAll(async () => {
  ({ publicKeyPem } = await generateSealingKeyPair());
}, 60000);

type Command = 'submit' | 'revise' | 'withdraw';
function fixture(command: Command, offset: number) {
  const now = at(offset);
  const rfq = {
    id: 'RFQ_1',
    organizationId: 'ORG_BUYER',
    status: 'PUBLISHED',
    totalQuantity: 1,
    issuedAt,
    quotationClosingAt: at(10),
    keyId: 'RFK_1',
    publicKeyPem,
  };
  const own = {
    id: 'QOT_1',
    organizationId: rfq.organizationId,
    supplierOrganizationId: supplier,
    rfqId: rfq.id,
    status: 'SUBMITTED',
    revision: 2,
    submittedAt: issuedAt,
    receivedAt: at(2),
    updatedAt: at(2),
  };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: rfq.id }]),
    idempotencyKey: { create: jest.fn() },
    quotation: { create: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const prisma = {
    client: {},
    transaction: (work: (db: typeof tx) => Promise<unknown>) => work(tx),
  };
  const repository = Object.assign(new QuotationRepository(), {
    lockInvitedRfq: async () => rfq,
    lockOwnQuotation: async () => (command === 'submit' ? null : own),
    nextReceiptSlot: jest.fn().mockResolvedValue({ seq: 1, previousReceipt: null }),
    insertReceipt: jest.fn(),
    findOwn: async () => ({ ...own, receivedAt: now }),
    receiptOf: async () => 'a'.repeat(64),
  });
  const rfqs = {
    invitedRecord: async () => ({
      rfq: { ...rfq, issuedAt: at(-5) },
      criteria: [{ code: 'PRICE' }],
    }),
  };
  const standing = {
    fetchStanding: async () => ({
      organizationId: supplier,
      asOf: now.toISOString(),
      goodsSupplyApprovedAt: now.toISOString(),
      contractingApprovedAt: null,
      suspensions: [],
    }),
  };
  const publisher = { enqueue: jest.fn() };
  const fence = { hold: jest.fn(), complete: jest.fn() };
  const service = new QuotationService(
    ...([
      prisma,
      repository,
      rfqs,
      new ProcurementAccess(env),
      publisher,
      { now: async () => now },
      standing,
      { requestDigest: jest.fn().mockReturnValue('digest') },
      env,
    ] as unknown as ConstructorParameters<typeof QuotationService>),
  );
  const run = () =>
    runWithContext(
      {
        requestId: 'req',
        correlationId: 'corr',
        startedAt: 0,
        authType: 'USER',
        userId: 'USR_1',
        issuer: 'issuer',
        subject: 'sub',
        platformUserId: true,
        roles: ['SUPPLIER'],
        organizationId: supplier,
        organizationIds: [supplier],
      } as RequestContext,
      () =>
        command === 'withdraw'
          ? service.withdraw(rfq.id, { expectedRevision: 2 }, fence)
          : service.put(
              rfq.id,
              {
                ...(command === 'revise' ? { expectedRevision: 2 } : {}),
                content: {
                  unitPriceMinor: '1',
                  answers: [{ criterionCode: 'PRICE', answer: 'yes' }],
                },
              },
              fence,
            ),
    );
  const expectRefusal = async (): Promise<void> => {
    await expect(run()).rejects.toMatchObject({
      status: 422,
      message: 'Quotation refused: QUOTATION_WINDOW_CLOSED',
    });
    for (const effect of [
      tx.quotation.create,
      tx.quotation.updateMany,
      repository.nextReceiptSlot,
      repository.insertReceipt,
      tx.idempotencyKey.create,
      publisher.enqueue,
      fence.complete,
    ]) {
      expect(effect).not.toHaveBeenCalled();
    }
  };
  return { run, expectRefusal, tx, publisher, fence, own };
}

describe.each(['submit', 'revise', 'withdraw'] as const)('quotation %s', (command) => {
  it.each([-1, 10])('refuses outside the locked window at offset %i ms', async (offset) => {
    const f = fixture(command, offset);
    await f.expectRefusal();
    expect(f.tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('accepts equality with issuance or the most recent revision', async () => {
    const offset = command === 'submit' ? 0 : 2;
    const f = fixture(command, offset);
    await f.run();
    expect(f.publisher.enqueue).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({ occurredAt: at(offset) }),
    );
    expect(f.fence.complete).toHaveBeenCalledTimes(1);
  });

  it('fails closed if the database guard refuses the write', async () => {
    const f = fixture(command, 3);
    f.tx.$queryRaw.mockResolvedValueOnce([]);
    await f.expectRefusal();
    expect(f.tx.$queryRaw).toHaveBeenCalledTimes(1);
  });
});

it('aborts withdrawal before completing the client claim when proof insertion fails', async () => {
  const f = fixture('withdraw', 3);
  const conflict = new Error('proof already exists');
  f.tx.idempotencyKey.create.mockRejectedValueOnce(conflict);
  await expect(f.run()).rejects.toBe(conflict);
  expect(f.publisher.enqueue).toHaveBeenCalledWith(
    f.tx,
    expect.objectContaining({ eventName: 'QUOTATION_WITHDRAWN' }),
  );
  expect(f.fence.complete).not.toHaveBeenCalled();
});

describe.each(['revise', 'withdraw'] as const)('chronology on %s', (command) => {
  it('refuses rollback between the first and most recent receipts', async () => {
    const f = fixture(command, 1);
    await f.expectRefusal();
    expect(f.tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('refuses a first submission preceding issuance', async () => {
    const f = fixture(command, 3);
    f.own.submittedAt = at(-1);
    await f.expectRefusal();
    expect(f.tx.$queryRaw).not.toHaveBeenCalled();
  });
});
