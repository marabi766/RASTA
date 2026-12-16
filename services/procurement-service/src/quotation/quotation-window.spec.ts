import { criterionRows, issuedCriteria } from '../../test/issued-criteria';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { generateSealingKeyPair, SealingScheme } from '@rasta/sealing';
import { receiptLink } from '../../test/receipt-link';
import { criteriaDigest } from '../rfq/dto';
import { toCriterionView } from '../rfq/views';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import type { QuotationReceipt } from '../generated/prisma';
import type { QuotationReceiptView } from './dto';
import { QuotationRepository } from './quotation.repository';
import { QuotationService } from './quotation.service';
import { QUOTATION_SEALING } from './sealing';
import { verifyReceipts } from './verify-receipts';

const supplier = 'ORG_SUPPLIER';
const rfqId = 'RFQ_1';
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
function fixture(command: Command, offset: number, revision = 2) {
  const now = at(offset);
  const rfq = {
    ...issuedCriteria,
    id: rfqId,
    organizationId: 'ORG_BUYER',
    status: 'PUBLISHED',
    totalQuantity: 1,
    issuedAt,
    quotationClosingAt: at(10),
    keyId: 'RFK_1',
    publicKeyPem,
  };
  const seen = { rfq: { ...rfq, issuedAt: at(-5) }, criteria: criterionRows(rfq) };
  const locked = criterionRows(rfq);
  const own = {
    id: 'QOT_1',
    organizationId: rfq.organizationId,
    supplierOrganizationId: supplier,
    rfqId: rfq.id,
    status: 'SUBMITTED',
    revision,
    submittedAt: revision === 1 ? at(2) : issuedAt,
    receivedAt: at(2),
    updatedAt: at(2),
  };
  const tx = {
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn().mockResolvedValue([{ id: rfq.id }]),
    idempotencyKey: { create: jest.fn() },
    quotation: { create: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    quotationReceipt: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  };
  const prisma = {
    client: {},
    transaction: (work: (db: typeof tx) => Promise<unknown>) => work(tx),
  };
  const repository = Object.assign(new QuotationRepository(), {
    lockCriteria: jest.fn(async () => locked),
    lockInvitedRfq: async () => rfq,
    lockOwnQuotation: async () => (command === 'submit' ? null : own),
    insertReceipt: jest.fn(),
    findOwn: jest.fn().mockResolvedValue({ ...own, receivedAt: now }),
  });
  const receiptOf = jest.spyOn(repository, 'receiptOf').mockResolvedValue('a'.repeat(64));
  const rfqs = { invitedRecord: async () => seen };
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
  const fence = {
    hold: jest.fn(),
    complete: jest.fn(async (_tx: unknown, view: QuotationReceiptView) => view),
  };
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
          ? service.withdraw(rfq.id, { expectedRevision: revision }, fence)
          : service.put(
              rfq.id,
              {
                ...(command === 'revise' ? { expectedRevision: revision } : {}),
                content: {
                  unitPriceMinor: '1',
                  answers: ['PRICE', 'ISO'].map((criterionCode) => ({
                    criterionCode,
                    answer: 'yes',
                  })),
                },
              },
              fence,
            ),
    );
  const expectNoEffects = (): void => {
    for (const effect of [
      tx.quotation.create,
      tx.quotation.updateMany,
      tx.$executeRaw,
      repository.insertReceipt,
      tx.idempotencyKey.create,
      publisher.enqueue,
      fence.complete,
    ]) {
      expect(effect).not.toHaveBeenCalled();
    }
  };
  const expectRefusal = async (): Promise<void> => {
    await expect(run()).rejects.toMatchObject({
      status: 422,
      message: 'Quotation refused: QUOTATION_WINDOW_CLOSED',
    });
    expectNoEffects();
  };
  return {
    run,
    seen,
    locked,
    expectRefusal,
    expectNoEffects,
    tx,
    publisher,
    fence,
    own,
    rfq,
    repository,
    receiptOf,
  };
}

describe.each(['submit', 'revise'] as const)('issued criteria before %s', (command) => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe.each(['preflight', 'locked'] as const)('%s', (stage) => {
    type Rows = ReturnType<typeof criterionRows>;
    const changes: [string, (rows: Rows) => void][] = [
      [
        'label',
        (rows) => {
          rows[0]!.label = 'تغییر';
        },
      ],
      [
        'weights',
        (rows) => {
          rows[0]!.weightBp--;
          rows[1]!.weightBp++;
        },
      ],
      [
        'order',
        (rows) => {
          rows.reverse().forEach((row, index) => {
            row.position = index + 1;
          });
        },
      ],
      ['missing criterion', (rows) => rows.pop()],
      [
        'empty list',
        (rows) => {
          rows.length = 0;
        },
      ],
      [
        'position gap',
        (rows) => {
          rows[1]!.position++;
        },
      ],
      [
        'other buyer',
        (rows) => {
          rows[0]!.organizationId = 'ORG_OTHER';
        },
      ],
      [
        'other RFQ',
        (rows) => {
          rows[0]!.rfqId = 'RFQ_OTHER';
        },
      ],
      [
        'scoring method',
        (rows) => {
          rows[1]!.scoringMethod = 'MANUAL_SCORE';
        },
      ],
      [
        'maximum score',
        (rows) => {
          rows[0]!.maxScore++;
        },
      ],
    ];
    it.each(changes)('rejects %s before sealing or committing', async (_name, change) => {
      const f = fixture(command, 4);
      const seal = jest.spyOn(SealingScheme.prototype, 'seal');
      change(stage === 'preflight' ? f.seen.criteria : f.locked);
      await expect(f.run()).rejects.toMatchObject({
        status: 500,
        message: 'RFQ criteria are inconsistent',
      });
      expect(f.fence.hold).toHaveBeenCalledTimes(stage === 'locked' ? 1 : 0);
      expect(f.repository.lockCriteria).toHaveBeenCalledTimes(stage === 'locked' ? 1 : 0);
      expect(seal).not.toHaveBeenCalled();
      f.expectNoEffects();
    });
  });
  it('rejects a locked count inconsistent with the issued rows', async () => {
    const f = fixture(command, 4);
    const seal = jest.spyOn(SealingScheme.prototype, 'seal');
    f.rfq.criteriaCount++;
    await expect(f.run()).rejects.toMatchObject({
      status: 500,
      message: 'RFQ criteria are inconsistent',
    });
    expect(seal).not.toHaveBeenCalled();
    f.expectNoEffects();
  });
  it('rejects replacement of both criteria and digest during the lock wait', async () => {
    const f = fixture(command, 4);
    const seal = jest.spyOn(SealingScheme.prototype, 'seal');
    f.locked[0]!.label = 'تغییر';
    f.rfq.criteriaDigest = criteriaDigest(f.locked.map(toCriterionView));
    await expect(f.run()).rejects.toMatchObject({
      status: 500,
      message: 'RFQ criteria are inconsistent',
    });
    expect(seal).not.toHaveBeenCalled();
    f.expectNoEffects();
  });
});

describe('receipt evidence under the RFQ append lock', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function otherLink(quotationId: string, predecessor?: { seq: number; receipt: string }) {
    return {
      quotationId,
      revision: 1,
      receivedAt: at(2),
      ...receiptLink(rfqId, quotationId, 1, at(2), predecessor),
    };
  }

  const first = otherLink('QOT_A');
  const second = otherLink('QOT_B', first);
  it.each([
    ['corrupt ciphertext hash', [{ ...first, ciphertextSha256: 'c'.repeat(64) }]],
    ['foreign genesis', [otherLink('QOT_A', { seq: 0, receipt: '0'.repeat(64) })]],
    ['missing predecessor', [second]],
    ['sequence gap', [{ ...second, seq: 3 }, first]],
    ['unrelated predecessor', [second, otherLink('QOT_C')]],
    ['corrupt predecessor', [second, { ...first, contentCommitment: 'c'.repeat(64) }]],
  ] as const)('rejects a first submission after another supplier’s %s', async (_, tail) => {
    const f = fixture('submit', 4, 1);
    f.tx.quotationReceipt.findMany.mockResolvedValue(tail);
    f.tx.quotationReceipt.findFirst.mockResolvedValue(tail[0]);

    await expect(f.run()).rejects.toMatchObject({
      status: 500,
      message: 'Quotation receipt chain is inconsistent',
    });
    expect(f.tx.quotation.create).toHaveBeenCalledTimes(1);
    expect(f.repository.insertReceipt).not.toHaveBeenCalled();
    expect(f.publisher.enqueue).not.toHaveBeenCalled();
    expect(f.fence.complete).not.toHaveBeenCalled();
  });

  function revisionFixture() {
    const f = fixture('revise', 4, 1);
    const { own, repository, tx } = f;
    f.receiptOf.mockRestore();
    const sealed = QUOTATION_SEALING.seal({
      publicKeyPem,
      binding: {
        scopeId: own.rfqId,
        entryId: own.id,
        submitterId: own.supplierOrganizationId,
        revision: own.revision,
        keyId: f.rfq.keyId,
      },
      content: {
        unitPriceMinor: '2',
        answers: f.locked.map(({ code }) => ({ criterionCode: code, answer: 'yes' })),
      },
    });
    const lockedQuote = Object.assign(own, {
      sealVersion: sealed.version,
      keyId: sealed.keyId,
      nonce: new Uint8Array(sealed.nonce),
      ciphertext: new Uint8Array(sealed.ciphertext),
      tag: new Uint8Array(sealed.tag),
      wrappedContentKey: new Uint8Array(sealed.wrappedContentKey),
      contentCommitment: sealed.contentCommitment,
      ciphertextSha256: sealed.ciphertextSha256,
    });
    const current = {
      ...receiptLink(own.rfqId, own.id, own.revision, own.receivedAt, undefined, sealed),
      organizationId: own.organizationId,
      rfqId: own.rfqId,
      quotationId: own.id,
      revision: own.revision,
      receivedAt: own.receivedAt,
      eligibleAsOf: own.receivedAt,
    };
    const links: QuotationReceipt[] = [current];
    tx.quotationReceipt.findFirst.mockImplementation(
      ({ where }: { where: Partial<QuotationReceipt> }) =>
        links.find((link) =>
          (Object.keys(where) as (keyof QuotationReceipt)[]).every(
            (key) => link[key] === where[key],
          ),
        ) ?? null,
    );
    tx.quotationReceipt.findMany.mockImplementation(() => links.slice(-2).reverse());
    repository.insertReceipt.mockImplementation((_tx: unknown, link: QuotationReceipt) => {
      links.push(link);
    });
    tx.quotation.updateMany.mockImplementation(({ data }: { data: Partial<typeof own> }) => {
      repository.findOwn.mockResolvedValue({ ...own, ...data });
      return { count: 1 };
    });
    return { ...f, lockedQuote, current, links };
  }

  it.each([
    'missing receipt',
    'corrupt receipt',
    'ciphertext',
    'tag',
    'nonce',
    'wrappedContentKey',
    'keyId',
  ] as const)('rejects damaged evidence (%s) before any write or reseal', async (fault) => {
    const f = revisionFixture();
    const seal = jest.spyOn(SealingScheme.prototype, 'seal');
    if (fault === 'missing receipt') f.links.pop();
    else if (fault === 'corrupt receipt') f.current.receipt = '0'.repeat(64);
    else if (fault === 'keyId') f.lockedQuote.keyId = 'RFK_OTHER';
    else f.lockedQuote[fault][0]! ^= 1;

    await expect(f.run()).rejects.toMatchObject({
      status: 500,
      message: 'Quotation receipt is inconsistent',
    });
    expect(f.fence.hold).toHaveBeenCalledWith(f.tx);
    expect(seal).not.toHaveBeenCalled();
    expect(f.tx.$queryRaw).not.toHaveBeenCalled();
    f.expectNoEffects();
  });

  it('rejects a revision when only the intervening supplier’s receipt is corrupt', async () => {
    const f = revisionFixture();
    f.links.push({
      ...f.current,
      ...otherLink('QOT_OTHER', f.current),
      ciphertextSha256: 'c'.repeat(64),
    });

    await expect(f.run()).rejects.toMatchObject({
      status: 500,
      message: 'Quotation receipt chain is inconsistent',
    });
    expect(f.tx.quotation.updateMany).toHaveBeenCalledTimes(1);
    expect(f.repository.insertReceipt).not.toHaveBeenCalled();
    expect(f.publisher.enqueue).not.toHaveBeenCalled();
    expect(f.fence.complete).not.toHaveBeenCalled();
  });

  it('confirms the supplier’s revision but appends after the intervening supplier', async () => {
    const { current, links, run, rfq, publisher, fence, tx } = revisionFixture();
    const other = {
      ...current,
      quotationId: 'QOT_OTHER',
      receivedAt: at(3),
      ...receiptLink(rfq.id, 'QOT_OTHER', 1, at(3), current),
    };
    links.push(other);

    const view = await run();
    expect(tx.$executeRaw.mock.invocationCallOrder[0]!).toBeLessThan(
      tx.quotationReceipt.findMany.mock.invocationCallOrder[0]!,
    );
    expect(tx.quotationReceipt.findMany).toHaveBeenCalledWith({
      where: { organizationId: rfq.organizationId, rfqId: rfq.id },
      orderBy: { seq: 'desc' },
      take: 2,
      select: {
        seq: true,
        previousReceipt: true,
        ciphertextSha256: true,
        receivedAt: true,
        contentCommitment: true,
        receipt: true,
        quotationId: true,
        revision: true,
      },
    });
    expect(view).toMatchObject({ quotationId: current.quotationId, revision: 2 });
    expect(tx.quotation.updateMany).toHaveBeenCalledTimes(1);
    expect(links).toHaveLength(3);
    expect(publisher.enqueue).toHaveBeenCalledTimes(1);
    expect(publisher.enqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventName: 'QUOTATION_REVISED',
        payload: expect.objectContaining({ previousReceipt: other.receipt, receipt: view.receipt }),
      }),
    );
    expect(fence.complete).toHaveBeenCalledTimes(1);
    expect(fence.complete).toHaveBeenCalledWith(tx, view);
    expect(
      verifyReceipts(rfq, links, {
        rfqId: rfq.id,
        genesis: QUOTATION_SEALING.genesisReceipt(rfq.id),
        head: view.receipt,
        links: links.map((link) => ({ ...link, receivedAt: link.receivedAt.toISOString() })),
      }),
    ).toBe(true);
  });
});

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
    expect(f.repository.lockCriteria).toHaveBeenCalledTimes(command === 'withdraw' ? 0 : 1);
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
