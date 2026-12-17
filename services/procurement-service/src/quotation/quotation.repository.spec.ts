import { isDeepStrictEqual } from 'node:util';
import { runWithContext } from '@rasta/nest-common';
import { generateSealingKeyPair } from '@rasta/sealing';
import { criterionRows, issuedCriteria } from '../../test/issued-criteria';
import { receiptLink } from '../../test/receipt-link';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import type { Quotation, QuotationReceipt } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { MAX_CRITERIA } from '../rfq/dto';
import type { QuotationReceiptView } from './dto';
import { QuotationRepository } from './quotation.repository';
import { QuotationService } from './quotation.service';
import { QUOTATION_SEALING } from './sealing';

const submittedAt = new Date('2031-01-10T07:00:00.000Z');
const receivedAt = new Date('2031-01-10T07:30:00.000Z');
const withdrawnAt = new Date('2031-01-10T07:45:00.000Z');
const envelope = {
  keyId: 'sample-key',
  nonce: Buffer.from('sample-nonce'),
  ciphertext: Buffer.from('sample-ciphertext'),
  tag: Buffer.from('sample-tag'),
  wrappedContentKey: Buffer.from('sample-wrapped-key'),
};
const revised: Quotation = {
  id: 'QOT_SAMPLE',
  organizationId: 'ORG_BUYER',
  supplierOrganizationId: 'ORG_INVITED',
  rfqId: 'RFQ_SAMPLE',
  status: 'SUBMITTED',
  revision: 2,
  sealVersion: 1,
  ...envelope,
  ciphertextSha256: QUOTATION_SEALING.ciphertextDigest(envelope),
  contentCommitment: 'b'.repeat(64),
  submittedAt,
  submittedBy: 'USR_SAMPLE',
  receivedAt,
  withdrawnAt: null,
  updatedAt: receivedAt,
  updatedBy: 'USR_SAMPLE',
};
const withdrawn = { ...revised, status: 'WITHDRAWN', withdrawnAt, updatedAt: withdrawnAt };

const first = { ...revised, revision: 1, submittedAt: receivedAt };
function linkFor(quotation: Quotation, predecessor?: { seq: number; receipt: string }) {
  return {
    organizationId: quotation.organizationId,
    rfqId: quotation.rfqId,
    quotationId: quotation.id,
    revision: quotation.revision,
    receivedAt: new Date(quotation.receivedAt),
    ...receiptLink(
      quotation.rfqId,
      quotation.id,
      quotation.revision,
      quotation.receivedAt,
      predecessor,
      quotation,
    ),
  };
}

// Apply only the equalities actually sent to Prisma. An omitted predicate lets a bad link through.
function receiptStore(...links: ReturnType<typeof linkFor>[]) {
  const findFirst = jest.fn(({ where }: { where: Record<string, unknown> }) => {
    const match = links.find((link) =>
      Object.entries(where).every(([field, value]) =>
        isDeepStrictEqual(link[field as keyof typeof link], value),
      ),
    );
    return Promise.resolve(match ?? null);
  });
  return { findFirst };
}

const evidence = {
  seq: true,
  previousReceipt: true,
  ciphertextSha256: true,
  receivedAt: true,
  contentCommitment: true,
  receipt: true,
};
const mismatches = [
  { seq: 37 },
  { receipt: '0'.repeat(64) },
  { organizationId: 'ORG_OTHER' },
  { quotationId: 'QOT_OTHER' },
  { revision: 1 },
  { rfqId: 'RFQ_OTHER' },
  { ciphertextSha256: 'd'.repeat(64) },
  { contentCommitment: 'e'.repeat(64) },
  { receivedAt: new Date('2031-01-10T07:30:00.001Z') },
];

describe('QuotationRepository.insertReceipt', () => {
  const supplier = first.supplierOrganizationId;
  const eligibleAsOf = new Date(receivedAt.getTime() - 1);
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

  function revise(difference: Partial<QuotationReceipt> | null) {
    const rfq = {
      ...issuedCriteria,
      id: first.rfqId,
      organizationId: first.organizationId,
      status: 'PUBLISHED',
      totalQuantity: 1,
      issuedAt: submittedAt,
      quotationClosingAt: withdrawnAt,
      keyId: first.keyId,
      publicKeyPem,
    };
    const criteria = criterionRows(rfq);
    const predecessor = linkFor(first);
    const saved = { ...first };
    const links = receiptStore(predecessor);
    const create = jest.fn(({ data }: { data: QuotationReceipt }) => {
      // The later read would confirm the intended receipt even if create returned a different row.
      links.findFirst.mockImplementation(receiptStore(predecessor, data).findFirst);
      return difference === null
        ? null
        : {
            ...data,
            receivedAt: new Date(data.receivedAt),
            eligibleAsOf: new Date(data.eligibleAsOf),
            ...difference,
          };
    });
    const tx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([rfq])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(criteria)
        .mockResolvedValueOnce([{ id: rfq.id }]),
      $executeRaw: jest.fn(),
      quotation: {
        findFirst: jest.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(saved),
        updateMany: ({ data }: { data: Partial<Quotation> }) => {
          Object.assign(saved, data);
          return { count: 1 };
        },
      },
      quotationReceipt: { ...links, findMany: async () => [predecessor], create },
    };
    const enqueue = jest.fn();
    const fence = {
      hold: jest.fn(),
      complete: jest.fn(async (_tx: unknown, view: QuotationReceiptView) => view),
    };
    const service = new QuotationService(
      ...([
        { transaction: (work: (t: object) => Promise<unknown>) => work(tx) },
        new QuotationRepository(),
        { invitedRecord: async () => ({ rfq, criteria }) },
        new ProcurementAccess(env),
        { enqueue },
        { now: () => receivedAt },
        {
          fetchStanding: async () => ({
            organizationId: supplier,
            asOf: eligibleAsOf.toISOString(),
            goodsSupplyApprovedAt: submittedAt.toISOString(),
            contractingApprovedAt: null,
            suspensions: [],
          }),
        },
        {},
        env,
      ] as unknown as ConstructorParameters<typeof QuotationService>),
    );
    const command = runWithContext(
      {
        requestId: 'req-sample',
        correlationId: 'corr-sample',
        authType: 'USER',
        roles: ['SUPPLIER'],
        startedAt: 0,
        organizationId: supplier,
        organizationIds: [supplier],
        userId: first.submittedBy,
        platformUserId: true,
      },
      () =>
        service.put(
          rfq.id,
          {
            expectedRevision: first.revision,
            content: {
              unitPriceMinor: '1',
              answers: criteria.map(({ code }) => ({ criterionCode: code, answer: 'yes' })),
            },
          },
          fence,
        ),
    );
    return { command, create, enqueue, fence, saved, tx };
  }

  it.each([
    null,
    ...mismatches,
    { previousReceipt: QUOTATION_SEALING.genesisReceipt(first.rfqId) },
    { receivedAt: undefined },
    { eligibleAsOf: undefined },
    { eligibleAsOf: receivedAt },
    { eligibleAsOf: new Date(NaN) },
  ])('aborts before publication and claim completion on %o', async (difference) => {
    const { command, create, enqueue, fence } = revise(difference);
    await expect(command).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Quotation receipt is inconsistent',
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
    expect(fence.complete).not.toHaveBeenCalled();
  });

  it('publishes and completes once for an exact insert with distinct Date instances', async () => {
    const { command, create, enqueue, fence, saved, tx } = revise({});
    const view = await command;
    const previousReceipt = linkFor(first).receipt;
    const { organizationId, rfqId, id: quotationId, ciphertextSha256, contentCommitment } = saved;
    const seal = { revision: 2, receivedAt, ciphertextSha256, contentCommitment };
    const receipt = QUOTATION_SEALING.nextReceipt(rfqId, previousReceipt, {
      entryId: quotationId,
      ...seal,
    });
    expect(create).toHaveBeenCalledWith({
      data: {
        organizationId,
        rfqId,
        quotationId,
        seq: 2,
        ...seal,
        previousReceipt,
        receipt,
        eligibleAsOf,
      },
    });
    expect(view).toMatchObject({ revision: 2, receipt });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventName: 'QUOTATION_REVISED',
        payload: expect.objectContaining({ receipt, previousReceipt }),
      }),
    );
    expect(fence.complete).toHaveBeenCalledTimes(1);
    expect(fence.complete).toHaveBeenCalledWith(tx, view);
  });
});

describe('immediate predecessor of a quotation receipt', () => {
  const repository = new QuotationRepository();
  const other = linkFor({
    ...first,
    id: 'QOT_OTHER',
    supplierOrganizationId: 'ORG_OTHER_SUPPLIER',
  });
  const link = linkFor(first, other);
  const where = {
    organizationId: first.organizationId,
    rfqId: first.rfqId,
    quotationId: first.id,
    revision: first.revision,
  };

  it.each([
    ['relocated genesis', [{ ...linkFor(first), seq: 37 }]],
    ['gap', [other, { ...link, seq: 3 }]],
    ['wrong digest', [{ ...other, receipt: '0'.repeat(64) }, link]],
    ['another buyer', [{ ...other, organizationId: 'ORG_OTHER' }, link]],
    ['another RFQ', [{ ...other, rfqId: 'RFQ_OTHER' }, link]],
  ] as const)('rejects %s on both confirmation and historical lookup', async (_, links) => {
    const tx = { quotationReceipt: receiptStore(...links) } as unknown as ExtendedPrismaClient;
    await expect(repository.receiptOf(tx, first)).resolves.toBeNull();
    await expect(repository.historicalReceipt(tx, where)).resolves.toBeNull();
  });

  it('accepts a first revision following another supplier without reading their content', async () => {
    const quotationReceipt = receiptStore(other, link);
    const tx = { quotationReceipt } as unknown as ExtendedPrismaClient;
    await expect(repository.receiptOf(tx, first)).resolves.toBe(link.receipt);
    await expect(repository.historicalReceipt(tx, where)).resolves.toMatchObject({
      receipt: link.receipt,
    });
    expect(quotationReceipt.findFirst).toHaveBeenCalledWith({
      where: {
        organizationId: first.organizationId,
        rfqId: first.rfqId,
        seq: 1,
        receipt: other.receipt,
      },
      select: { seq: true },
    });
  });
});

describe('QuotationRepository issued criteria locks', () => {
  it('locks the invited RFQ and reads only that buyer’s criteria in issue order', async () => {
    const rfq = { id: revised.rfqId, organizationId: revised.organizationId };
    const query = jest.fn().mockResolvedValueOnce([rfq]).mockResolvedValueOnce([]);
    const tx = { $queryRaw: query } as unknown as ExtendedPrismaClient;
    const repository = new QuotationRepository();
    const locked = await repository.lockInvitedRfq(tx, revised.supplierOrganizationId, rfq.id);
    expect(locked).toBe(rfq);
    await repository.lockCriteria(tx, locked!);
    const [invitation, ...scope] = query.mock.calls[0];
    const invitedSql = (invitation as TemplateStringsArray).join('?');
    expect(invitedSql).toContain('r.criteria_count AS "criteriaCount"');
    expect(invitedSql).toContain('r.criteria_digest AS "criteriaDigest"');
    expect(invitedSql).toContain('i.organization_id = r.organization_id AND i.rfq_id = r.id');
    expect(invitedSql).toContain('r.id = ? AND i.supplier_organization_id = ?');
    expect(invitedSql).toContain('FOR SHARE OF r');
    expect(scope).toEqual([rfq.id, revised.supplierOrganizationId]);
    const [parts, ...params] = query.mock.calls[1];
    const sql = (parts as TemplateStringsArray).join('?').replace(/\s+/g, ' ');
    expect(sql).toContain(
      'FROM rfq_criterion WHERE organization_id = ? AND rfq_id = ? ORDER BY position ASC LIMIT ? FOR SHARE',
    );
    expect(params).toEqual([rfq.organizationId, rfq.id, MAX_CRITERIA + 1]);
  });
});

describe('QuotationRepository.receiptSnapshot', () => {
  it('selects both RFQ bounds with the invited supplier’s receipt', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const tx = { $queryRaw: query } as unknown as ExtendedPrismaClient;
    await new QuotationRepository().receiptSnapshot(
      tx,
      revised.supplierOrganizationId,
      revised.rfqId,
      true,
    );
    const [parts, ...params] = query.mock.calls[0];
    const sql = (parts as TemplateStringsArray).join('?');
    expect(sql).toContain('link.seq, link.previous_receipt AS "previousReceipt"');
    expect(sql).toContain('link.ciphertext_sha256 AS "ciphertextSha256"');
    expect(sql).toContain('predecessor.organization_id = link.organization_id');
    expect(sql).toContain('predecessor.rfq_id = link.rfq_id');
    expect(sql).toContain(
      'predecessor.seq = link.seq - 1 AND predecessor.receipt = link.previous_receipt',
    );
    expect(sql).not.toMatch(/\b(ciphertext|wrapped_content_key|nonce|tag)\b/);
    expect(sql).toContain('r.issued_at AS "issuedAt"');
    expect(sql).toContain('r.quotation_closing_at AS "quotationClosingAt"');
    expect(sql).toContain('i.supplier_organization_id = ?');
    expect(sql).toContain('q.supplier_organization_id = i.supplier_organization_id');
    expect(sql).toContain(
      'LEFT JOIN idempotency_key proof ON proof.organization_id = q.organization_id',
    );
    expect(sql).toContain('proof.endpoint = ? AND proof.key = q.id');
    expect(sql).toContain('q.updated_at AS "updatedAt"');
    expect(sql).toContain('q.updated_by AS "updatedBy"');
    expect(params).toEqual([
      revised.supplierOrganizationId,
      true,
      `internal:quotation-withdrawal:v1:${revised.rfqId}`,
      revised.rfqId,
      revised.supplierOrganizationId,
    ]);
  });
});

describe('QuotationRepository.historicalReceipt', () => {
  it('scopes the metadata lookup to the verified buyer, RFQ, quotation and revision', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const tx = { quotationReceipt: { findFirst } } as unknown as ExtendedPrismaClient;
    const where = {
      organizationId: revised.organizationId,
      rfqId: revised.rfqId,
      quotationId: revised.id,
      revision: 1,
    };
    await new QuotationRepository().historicalReceipt(tx, where);
    expect(findFirst).toHaveBeenCalledWith({
      where,
      select: evidence,
    });
  });
});

describe('QuotationRepository.receiptOf', () => {
  it.each(mismatches)('returns null for a link differing only in %o', async (difference) => {
    const quotationReceipt = receiptStore(linkFor(first), { ...linkFor(revised), ...difference });
    const tx = { quotationReceipt } as unknown as ExtendedPrismaClient;
    await expect(new QuotationRepository().receiptOf(tx, revised)).resolves.toBeNull();
  });

  it.each([
    ['submission', { ...revised, revision: 1, receivedAt: submittedAt }],
    ['revision', revised],
    ['withdrawal', withdrawn],
  ] as const)('returns only the matching receipt after %s', async (_, quotation) => {
    const link = linkFor(quotation);
    const quotationReceipt =
      quotation.revision === 1 ? receiptStore(link) : receiptStore(linkFor(first), link);
    const tx = { quotationReceipt } as unknown as ExtendedPrismaClient;
    await expect(new QuotationRepository().receiptOf(tx, quotation)).resolves.toBe(link.receipt);
    expect(quotationReceipt.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ select: evidence }),
    );
  });

  it.each(mismatches)('aborts withdrawal confirmation on %o', async (difference) => {
    const rfq = {
      id: revised.rfqId,
      organizationId: revised.organizationId,
      status: 'PUBLISHED',
      issuedAt: submittedAt,
      quotationClosingAt: new Date('2031-01-10T08:00:00.000Z'),
    };
    const tx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([rfq])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: rfq.id }]),
      quotation: {
        findFirst: jest.fn().mockResolvedValueOnce(revised).mockResolvedValueOnce(withdrawn),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      quotationReceipt: receiptStore(linkFor(first), { ...linkFor(revised), ...difference }),
    };
    const enqueue = jest.fn();
    const service = new QuotationService(
      ...([
        { transaction: (work: (t: object) => Promise<unknown>) => work(tx) },
        new QuotationRepository(),
        { invitedRecord: async () => ({ rfq }) },
        new ProcurementAccess({ PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'] } as ProcurementEnv),
        { enqueue },
        { now: () => withdrawnAt },
        {},
        {},
        {},
      ] as unknown as ConstructorParameters<typeof QuotationService>),
    );
    const fence = { hold: jest.fn(), complete: jest.fn() };
    const command = runWithContext(
      {
        requestId: 'req-sample',
        correlationId: 'corr-sample',
        authType: 'USER',
        roles: ['SUPPLIER'],
        startedAt: 0,
        organizationId: revised.supplierOrganizationId,
        organizationIds: [revised.supplierOrganizationId],
        userId: revised.submittedBy,
        platformUserId: true,
      },
      () => service.withdraw(rfq.id, { expectedRevision: revised.revision }, fence),
    );
    await expect(command).rejects.toThrow(
      `quotation ${revised.id} has no receipt for its revision`,
    );
    expect(tx.quotation.updateMany).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
    expect(fence.complete).not.toHaveBeenCalled();
  });
});
