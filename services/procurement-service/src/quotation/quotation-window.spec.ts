import { criterionRows, issuedCriteria } from '../../test/issued-criteria';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { generateSealingKeyPair, SealingScheme } from '@rasta/sealing';
import { receiptLink } from '../../test/receipt-link';
import { criteriaDigest } from '../rfq/dto';
import type { StandingOfOrganization } from '../rfq/supplier-standing.client';
import { toCriterionView } from '../rfq/views';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import type { IdempotencyKey, Quotation, QuotationReceipt } from '../generated/prisma';
import type { QuotationReceiptView } from './dto';
import { QuotationRepository } from './quotation.repository';
import { QuotationService } from './quotation.service';
import { QUOTATION_SEALING } from './sealing';
import { verifyReceipts } from './verify-receipts';

const supplier = 'ORG_SUPPLIER';
const rfqId = 'RFQ_1';
const issuedAt = new Date('2031-02-01T10:00:00Z');
const at = (ms: number): Date => new Date(issuedAt.getTime() + ms);
const quotationClosingAt = at(10);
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
    quotationClosingAt,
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
    submittedBy: 'USR_SUBMITTER',
    receivedAt: at(2),
    sealVersion: 1,
    contentCommitment: 'b'.repeat(64),
    ciphertextSha256: 'c'.repeat(64),
    withdrawnAt: null,
    updatedAt: at(2),
    updatedBy: 'USR_SUBMITTER',
  };
  const reloaded: Partial<Quotation> = { ...own };
  const tx = {
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn().mockResolvedValue([
      {
        organizationId: rfq.organizationId,
        rfqId: rfq.id,
        supplierOrganizationId: supplier,
      },
    ]),
    idempotencyKey: {
      create: jest.fn(
        async ({ data }: { data: IdempotencyKey }): Promise<IdempotencyKey | null> => ({
          ...data,
          createdAt: new Date(data.createdAt),
          expiresAt: new Date(data.expiresAt),
        }),
      ),
    },
    quotation: { create: jest.fn(), updateMany: jest.fn() },
    quotationReceipt: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  };
  const onCommit = jest.fn();
  const prisma = {
    client: {},
    transaction: async (work: (db: typeof tx) => Promise<unknown>) => {
      const result = await work(tx);
      onCommit();
      return result;
    },
  };
  const repository = Object.assign(new QuotationRepository(), {
    lockCriteria: jest.fn(async () => locked),
    lockInvitedRfq: async () => rfq,
    lockOwnQuotation: jest.fn(async () => (command === 'submit' ? null : own)),
    insertReceipt: jest.fn(),
    findOwn: jest.fn().mockResolvedValue(reloaded),
  });
  tx.quotation.create.mockImplementation(({ data }: { data: Partial<Quotation> }) => {
    Object.assign(reloaded, data, { withdrawnAt: null });
  });
  tx.quotation.updateMany.mockImplementation(({ data }: { data: Partial<Quotation> }) => {
    Object.assign(reloaded, own, data);
    return { count: 1 };
  });
  const receiptOf = jest.spyOn(repository, 'receiptOf').mockResolvedValue('a'.repeat(64));
  repository.insertReceipt.mockImplementation((_tx: unknown, link: QuotationReceipt) => {
    receiptOf.mockResolvedValue(link.receipt);
  });
  const rfqs = { invitedRecord: async () => seen };
  const fetchStanding = jest.fn(async (): Promise<StandingOfOrganization> => ({
    organizationId: supplier,
    asOf: now.toISOString(),
    goodsSupplyApprovedAt: now.toISOString(),
    contractingApprovedAt: null,
    suspensions: [],
  }));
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
      { fetchStanding },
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
          ? service.withdraw(rfqId, { expectedRevision: revision }, fence)
          : service.put(
              rfqId,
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
    fetchStanding,
    seen,
    locked,
    expectRefusal,
    expectNoEffects,
    tx,
    onCommit,
    publisher,
    fence,
    own,
    reloaded,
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

  it('only seals after reinstatement and records the fresh standing on the first receipt', async () => {
    const f = fixture('submit', 9);
    const seal = jest.spyOn(SealingScheme.prototype, 'seal');
    const suspension = {
      suspensionId: 'SUS_1',
      suspendedAt: at(3).toISOString(),
      reinstatedAt: null,
    };
    const suspended = {
      organizationId: supplier,
      asOf: at(4).toISOString(),
      goodsSupplyApprovedAt: issuedAt.toISOString(),
      contractingApprovedAt: null,
      suspensions: [suspension],
    };
    const restoredAt = at(8);
    f.fetchStanding.mockResolvedValueOnce(suspended).mockResolvedValueOnce({
      ...suspended,
      asOf: restoredAt.toISOString(),
      suspensions: [{ ...suspension, reinstatedAt: at(7).toISOString() }],
    });

    await expect(f.run()).rejects.toMatchObject({
      status: 422,
      message: 'Quotation refused: SUPPLIER_NOT_ELIGIBLE',
    });
    expect(f.fence.hold).not.toHaveBeenCalled();
    expect(seal).not.toHaveBeenCalled();
    f.expectNoEffects();

    const view = await f.run();
    expect(f.fetchStanding.mock.calls).toEqual([[supplier], [supplier]]);
    expect(seal).toHaveBeenCalledTimes(1);
    expect(f.tx.quotation.create).toHaveBeenCalledTimes(1);
    expect(f.repository.insertReceipt).toHaveBeenCalledTimes(1);
    expect(f.repository.insertReceipt).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({
        organizationId: f.rfq.organizationId,
        rfqId,
        quotationId: view.quotationId,
        seq: 1,
        revision: 1,
        eligibleAsOf: restoredAt,
        receivedAt: at(9),
        receipt: view.receipt,
      }),
    );
    expect(f.publisher.enqueue).toHaveBeenCalledTimes(1);
    expect(f.fence.complete).toHaveBeenCalledWith(f.tx, view);
  });

  function otherLink(
    quotationId: string,
    predecessor?: { seq: number; receipt: string },
    receivedAt = at(2),
  ) {
    return {
      quotationId,
      revision: 1,
      receivedAt,
      ...receiptLink(rfqId, quotationId, 1, receivedAt, predecessor),
    };
  }

  function tailAt(predecessorAt: Date, lastAt: Date) {
    const predecessor = otherLink('QOT_A', undefined, predecessorAt);
    return [otherLink('QOT_B', predecessor, lastAt), predecessor] as const;
  }

  const [second, first] = tailAt(at(2), at(2));
  it.each([
    ['corrupt ciphertext hash', [{ ...first, ciphertextSha256: 'c'.repeat(64) }]],
    ['foreign genesis', [otherLink('QOT_A', { seq: 0, receipt: '0'.repeat(64) })]],
    ['missing predecessor', [second]],
    ['sequence gap', [{ ...second, seq: 3 }, first]],
    ['unrelated predecessor', [second, otherLink('QOT_C')]],
    ['corrupt predecessor', [second, { ...first, contentCommitment: 'c'.repeat(64) }]],
    ['newest link before issuance', tailAt(at(2), at(-1))],
    ['newest link at closing', tailAt(at(2), quotationClosingAt)],
    ['predecessor before issuance', tailAt(at(-1), at(2))],
    ['predecessor at closing', tailAt(quotationClosingAt, at(2))],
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
    expect(f.onCommit).not.toHaveBeenCalled();
  });

  it('appends after two other suppliers’ links received exactly at issuance', async () => {
    const f = fixture('submit', 4, 1);
    const tail = tailAt(issuedAt, issuedAt);
    f.tx.quotationReceipt.findMany.mockResolvedValue(tail);

    const view = await f.run();
    expect(f.repository.insertReceipt).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({ seq: 3, previousReceipt: tail[0].receipt, receipt: view.receipt }),
    );
    expect(f.publisher.enqueue).toHaveBeenCalledTimes(1);
    expect(f.fence.complete).toHaveBeenCalledWith(f.tx, view);
    expect(f.onCommit).toHaveBeenCalledTimes(1);
  });

  function sealedFixture(command: Command = 'revise') {
    const f = fixture(command, 4, 1);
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
    const links: QuotationReceipt[] = command === 'submit' ? [] : [current];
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
    return { ...f, lockedQuote, current, links };
  }

  it.each(['submit', 'revise'] as const)(
    'links, publishes and completes exactly once on %s',
    async (command) => {
      const f = sealedFixture(command);
      const revision = command === 'submit' ? 1 : 2;
      const previousReceipt = f.links.at(-1)?.receipt ?? QUOTATION_SEALING.genesisReceipt(rfqId);
      const view = await f.run();
      const { id, organizationId, contentCommitment, ciphertextSha256 } = f.reloaded;
      const receivedAt = at(4).toISOString();
      expect(f.repository.findOwn).toHaveBeenCalledTimes(1);
      expect(f.repository.insertReceipt).toHaveBeenCalledTimes(1);
      expect(f.repository.insertReceipt).toHaveBeenCalledWith(
        f.tx,
        expect.objectContaining({ quotationId: id, revision, receipt: view.receipt }),
      );
      expect(view).toEqual({
        rfqId,
        quotationId: id,
        status: 'SUBMITTED',
        revision,
        receivedAt,
        withdrawnAt: null,
        contentCommitment,
        receipt: expect.any(String),
      });
      expect(f.publisher.enqueue).toHaveBeenCalledTimes(1);
      expect(f.publisher.enqueue).toHaveBeenCalledWith(f.tx, {
        eventName: command === 'submit' ? 'QUOTATION_SUBMITTED' : 'QUOTATION_REVISED',
        aggregateId: rfqId,
        organizationId,
        occurredAt: at(4),
        payload: {
          rfqId,
          quotationId: id,
          organizationId,
          supplierOrganizationId: supplier,
          revision,
          receivedAt,
          contentCommitment,
          ciphertextSha256,
          previousReceipt,
          receipt: view.receipt,
          submittedBy: 'USR_1',
        },
      });
      expect(f.fence.complete).toHaveBeenCalledTimes(1);
      expect(f.fence.complete).toHaveBeenCalledWith(f.tx, view);
    },
  );

  it('preserves the verified receipt and sealed revision on withdrawal', async () => {
    const f = sealedFixture('withdraw');
    await expect(f.run()).resolves.toEqual({
      quotationId: f.own.id,
      rfqId,
      status: 'WITHDRAWN',
      revision: f.current.revision,
      receivedAt: f.current.receivedAt.toISOString(),
      contentCommitment: f.current.contentCommitment,
      receipt: f.current.receipt,
      withdrawnAt: at(4).toISOString(),
    });
    expect(f.repository.insertReceipt).not.toHaveBeenCalled();
  });

  it.each([
    'missing receipt',
    'corrupt receipt',
    'ciphertext',
    'tag',
    'nonce',
    'wrappedContentKey',
    'keyId',
  ] as const)('rejects damaged evidence (%s) before any write or reseal', async (fault) => {
    const f = sealedFixture();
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
    const f = sealedFixture();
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
    const { current, links, run, rfq, publisher, fence, tx } = sealedFixture();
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
  it('rejects an invitation for another RFQ before holding the claim', async () => {
    const f = fixture(command, 3);
    f.seen.rfq.id = 'RFQ_OTHER';
    await expect(f.run()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'RFQ identity is inconsistent',
    });
    expect(f.fence.hold).not.toHaveBeenCalled();
    f.expectNoEffects();
  });

  it.each([
    ['RFQ', { id: 'RFQ_OTHER' }],
    ['buyer', { organizationId: 'ORG_OTHER_BUYER' }],
  ] as const)('rejects a different locked %s even with a matching quotation', async (_, change) => {
    const f = fixture(command, 3);
    Object.assign(f.rfq, change);
    f.own.rfqId = f.rfq.id;
    f.own.organizationId = f.rfq.organizationId;
    await expect(f.run()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'RFQ identity is inconsistent',
    });
    expect(f.repository.lockOwnQuotation).not.toHaveBeenCalled();
    expect(f.repository.lockCriteria).not.toHaveBeenCalled();
    expect(f.tx.$queryRaw).not.toHaveBeenCalled();
    f.expectNoEffects();
  });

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

describe.each(['submit', 'revise'] as const)('confirmation of %s', (command) => {
  const revision = command === 'submit' ? 1 : 3;
  const offset = 4;

  it.each([
    ['missing row', null],
    ['quotation', { id: 'QOT_OTHER' }],
    ['RFQ', { rfqId: 'RFQ_OTHER' }],
    ['buyer', { organizationId: 'ORG_OTHER_BUYER' }],
    ['supplier', { supplierOrganizationId: 'ORG_OTHER_SUPPLIER' }],
    ['stale revision', { revision: revision - 1 }],
    ['future revision', { revision: revision + 1 }],
    ['status', { status: 'WITHDRAWN' }],
    ['withdrawal time', { withdrawnAt: at(offset) }],
    ['submitter', { submittedBy: command === 'submit' ? 'USR_OTHER' : 'USR_1' }],
    ['submission time', { submittedAt: command === 'submit' ? issuedAt : at(offset) }],
    ['actor', { updatedBy: 'USR_SUBMITTER' }],
    ['update time', { updatedAt: at(2) }],
    ['receipt time', { receivedAt: at(2) }],
    ['seal version', { sealVersion: 2 }],
    ['key', { keyId: 'RFK_OTHER' }],
    ['commitment', { contentCommitment: 'd'.repeat(64) }],
    ['ciphertext digest', { ciphertextSha256: 'e'.repeat(64) }],
    ['nonce', { nonce: new Uint8Array() }],
    ['ciphertext', { ciphertext: new Uint8Array() }],
    ['tag', { tag: new Uint8Array() }],
    ['wrapped key', { wrappedContentKey: new Uint8Array() }],
  ] as const)('rejects a mismatched reload (%s) before linking', async (_, change) => {
    const f = fixture(command, offset);
    f.repository.findOwn.mockImplementationOnce(async () =>
      change === null ? null : { ...f.reloaded, ...change },
    );
    await expect(f.run()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Quotation receipt is inconsistent',
    });
    const write = command === 'submit' ? f.tx.quotation.create : f.tx.quotation.updateMany;
    expect(write).toHaveBeenCalledTimes(1);
    expect(f.repository.findOwn).toHaveBeenCalledWith(f.tx, f.rfq, supplier);
    expect(f.receiptOf).toHaveBeenCalledTimes(command === 'submit' ? 0 : 1);
    expect(f.tx.$executeRaw).not.toHaveBeenCalled();
    expect(f.repository.insertReceipt).not.toHaveBeenCalled();
    expect(f.publisher.enqueue).not.toHaveBeenCalled();
    expect(f.fence.complete).not.toHaveBeenCalled();
  });

  it('refuses a different receipt before publication or claim completion', async () => {
    const f = fixture(command, offset);
    f.repository.insertReceipt.mockImplementationOnce(() => {
      f.receiptOf.mockResolvedValue('d'.repeat(64));
    });
    await expect(f.run()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Quotation receipt is inconsistent',
    });
    expect(f.repository.insertReceipt).toHaveBeenCalledTimes(1);
    expect(f.publisher.enqueue).not.toHaveBeenCalled();
    expect(f.fence.complete).not.toHaveBeenCalled();
  });
});

describe('withdrawal evidence', () => {
  async function expectRejectedConfirmation(
    f: ReturnType<typeof fixture>,
    message = 'Quotation receipt is inconsistent',
  ): Promise<void> {
    await expect(f.run()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message,
    });
    expect(f.tx.quotation.updateMany).toHaveBeenCalledTimes(1);
    expect(f.repository.insertReceipt).not.toHaveBeenCalled();
    expect(f.publisher.enqueue).not.toHaveBeenCalled();
    expect(f.tx.idempotencyKey.create).not.toHaveBeenCalled();
    expect(f.fence.complete).not.toHaveBeenCalled();
  }

  it.each([
    ['missing row', null],
    [
      'stale row',
      { status: 'SUBMITTED', withdrawnAt: null, updatedAt: at(2), updatedBy: 'USR_SUBMITTER' },
    ],
    ['status', { status: 'SUBMITTED' }],
    ['quotation', { id: 'QOT_OTHER' }],
    ['RFQ', { rfqId: 'RFQ_OTHER' }],
    ['buyer', { organizationId: 'ORG_OTHER_BUYER' }],
    ['supplier', { supplierOrganizationId: 'ORG_OTHER_SUPPLIER' }],
    ['revision', { revision: 1 }],
    ['actor', { updatedBy: 'USR_OTHER' }],
    ['update time', { updatedAt: at(2) }],
    ['missing withdrawal time', { withdrawnAt: null }],
    ['withdrawal time', { withdrawnAt: at(4) }],
    ['submission time', { submittedAt: at(1) }],
    ['submitter', { submittedBy: 'USR_OTHER' }],
    ['receipt time', { receivedAt: at(1) }],
    ['seal version', { sealVersion: 2 }],
    ['commitment', { contentCommitment: 'd'.repeat(64) }],
    ['ciphertext digest', { ciphertextSha256: 'e'.repeat(64) }],
  ] as const)(
    'rejects an inconsistent reload (%s) before recording evidence',
    async (_, change) => {
      const f = fixture('withdraw', 3);
      f.repository.findOwn.mockImplementationOnce(async () =>
        change === null ? null : { ...f.reloaded, ...change },
      );
      await expectRejectedConfirmation(f);
      expect(f.repository.findOwn).toHaveBeenCalledTimes(1);
      expect(f.receiptOf).toHaveBeenCalledTimes(1);
      expect(f.receiptOf).toHaveBeenCalledWith(f.tx, f.own);
    },
  );

  it.each([null, 'd'.repeat(64)])('rejects a missing or changed receipt (%#)', async (receipt) => {
    const f = fixture('withdraw', 3);
    f.receiptOf.mockResolvedValueOnce('a'.repeat(64)).mockResolvedValueOnce(receipt);
    await expectRejectedConfirmation(
      f,
      receipt === null ? `quotation ${f.own.id} has no receipt for its revision` : undefined,
    );
    expect(f.repository.findOwn).toHaveBeenCalledTimes(1);
  });

  it('aborts confirmation when the locked revision lacks a receipt', async () => {
    const f = fixture('withdraw', 3);
    f.receiptOf.mockResolvedValueOnce(null);
    await expectRejectedConfirmation(f, `quotation ${f.own.id} has no receipt for its revision`);
    expect(f.repository.findOwn).not.toHaveBeenCalled();
  });

  async function expectRejectedProof(f: ReturnType<typeof fixture>): Promise<void> {
    await expect(f.run()).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'Persisted quotation withdrawal proof is inconsistent',
    });
    expect(f.fence.hold).toHaveBeenCalledWith(f.tx);
    expect(f.tx.quotation.updateMany).toHaveBeenCalledTimes(1);
    expect(f.publisher.enqueue).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({ eventName: 'QUOTATION_WITHDRAWN' }),
    );
    expect(f.tx.idempotencyKey.create).toHaveBeenCalledTimes(1);
    expect(f.fence.complete).not.toHaveBeenCalled();
    expect(f.onCommit).not.toHaveBeenCalled();
  }

  it.each([
    ['missing result', null],
    ['buyer', { organizationId: supplier }],
    ['RFQ', { endpoint: 'internal:quotation-withdrawal:v1:RFQ_OTHER' }],
    ['quotation', { key: 'QOT_OTHER' }],
    ['claim token', { claimToken: 'other-claim' }],
    ['digest', { requestHash: 'other-digest' }],
    ['state', { state: 'IN_PROGRESS' }],
    ['status', { responseStatus: null }],
    ['acknowledgement', { responseBody: false }],
  ] as const)('aborts the transaction on an invalid withdrawal proof (%s)', async (_, change) => {
    const f = fixture('withdraw', 3);
    f.tx.idempotencyKey.create.mockImplementationOnce(async ({ data }) =>
      change === null ? null : Object.assign(data, change),
    );
    await expectRejectedProof(f);
  });

  it.each(['createdAt', 'expiresAt'] as const)(
    'aborts the transaction on an in-place change to withdrawal proof %s',
    async (field) => {
      const f = fixture('withdraw', 3);
      f.tx.idempotencyKey.create.mockImplementationOnce(async ({ data }) => {
        data[field].setTime(data[field].getTime() - 1);
        return data;
      });
      await expectRejectedProof(f);
    },
  );
});

it('withdraws the invited supplier’s locked quotation and completes its claim once', async () => {
  const f = fixture('withdraw', 3);
  const scope = {
    rfqId,
    organizationId: f.seen.rfq.organizationId,
    supplierOrganizationId: supplier,
  };
  const receipt = await f.run();
  expect(receipt).toMatchObject({
    quotationId: f.own.id,
    rfqId,
    status: 'WITHDRAWN',
    withdrawnAt: at(3).toISOString(),
  });
  expect(f.tx.quotation.updateMany).toHaveBeenCalledTimes(1);
  expect(f.tx.quotation.updateMany).toHaveBeenCalledWith({
    where: expect.objectContaining({ ...scope, id: f.own.id, revision: f.own.revision }),
    data: { status: 'WITHDRAWN', withdrawnAt: at(3), updatedAt: at(3), updatedBy: 'USR_1' },
  });
  expect(f.publisher.enqueue).toHaveBeenCalledTimes(1);
  expect(f.publisher.enqueue).toHaveBeenCalledWith(
    f.tx,
    expect.objectContaining({
      eventName: 'QUOTATION_WITHDRAWN',
      payload: {
        ...scope,
        quotationId: f.own.id,
        revision: f.own.revision,
        withdrawnBy: 'USR_1',
        withdrawnAt: at(3).toISOString(),
      },
    }),
  );
  expect(f.tx.idempotencyKey.create).toHaveBeenCalledTimes(1);
  expect(f.tx.idempotencyKey.create).toHaveBeenCalledWith({
    data: {
      organizationId: scope.organizationId,
      endpoint: `internal:quotation-withdrawal:v1:${rfqId}`,
      key: f.own.id,
      claimToken: expect.any(String),
      requestHash: 'digest',
      state: 'COMPLETED',
      responseStatus: 200,
      responseBody: true,
      createdAt: at(3),
      expiresAt: new Date('9999-12-31T23:59:59.999Z'),
    },
  });
  expect(f.fence.complete).toHaveBeenCalledTimes(1);
  expect(f.fence.complete).toHaveBeenCalledWith(f.tx, receipt);
  expect(f.onCommit).toHaveBeenCalledTimes(1);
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

describe.each(['revise', 'withdraw'] as const)('locked quotation on %s', (command) => {
  it.each([
    ['rfqId', 'RFQ_OTHER'],
    ['organizationId', 'ORG_OTHER_BUYER'],
    ['supplierOrganizationId', 'ORG_OTHER_SUPPLIER'],
  ] as const)('rejects a locked quotation with a different %s', async (field, value) => {
    const f = fixture(command, 3);
    f.own[field] = value;
    await expect(f.run()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Quotation identity is inconsistent',
    });
    expect(f.tx.$queryRaw).not.toHaveBeenCalled();
    expect(f.receiptOf).not.toHaveBeenCalled();
    f.expectNoEffects();
  });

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
