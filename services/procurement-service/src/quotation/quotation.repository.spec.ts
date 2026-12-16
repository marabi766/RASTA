import { receiptLink } from '../../test/receipt-link';
import { isDeepStrictEqual } from 'node:util';
import { runWithContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import type { Quotation } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { QuotationRepository } from './quotation.repository';
import { QuotationService } from './quotation.service';

const submittedAt = new Date('2031-01-10T07:00:00.000Z');
const receivedAt = new Date('2031-01-10T07:30:00.000Z');
const withdrawnAt = new Date('2031-01-10T07:45:00.000Z');
const revised: Quotation = {
  id: 'QOT_SAMPLE',
  organizationId: 'ORG_BUYER',
  supplierOrganizationId: 'ORG_INVITED',
  rfqId: 'RFQ_SAMPLE',
  status: 'SUBMITTED',
  revision: 2,
  sealVersion: 1,
  keyId: 'sample-key',
  nonce: new Uint8Array(),
  ciphertext: new Uint8Array(),
  tag: new Uint8Array(),
  wrappedContentKey: new Uint8Array(),
  ciphertextSha256: 'a'.repeat(64),
  contentCommitment: 'b'.repeat(64),
  submittedAt,
  submittedBy: 'USR_SAMPLE',
  receivedAt,
  withdrawnAt: null,
  updatedAt: receivedAt,
  updatedBy: 'USR_SAMPLE',
};
const withdrawn = { ...revised, status: 'WITHDRAWN', withdrawnAt, updatedAt: withdrawnAt };

function linkFor(quotation: Quotation) {
  return {
    organizationId: quotation.organizationId,
    rfqId: quotation.rfqId,
    quotationId: quotation.id,
    revision: quotation.revision,
    receivedAt: new Date(quotation.receivedAt),
    ...receiptLink(quotation.rfqId, quotation.id, quotation.revision, quotation.receivedAt),
  };
}

// Apply only the equalities actually sent to Prisma. An omitted predicate lets a bad link through.
function receiptStore(link: ReturnType<typeof linkFor>) {
  const findFirst = jest.fn(({ where }: { where: Record<string, unknown> }) => {
    const matches = Object.entries(where).every(([field, value]) =>
      isDeepStrictEqual(link[field as keyof typeof link], value),
    );
    return Promise.resolve(matches ? link : null);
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
  { receipt: '0'.repeat(64) },
  { organizationId: 'ORG_OTHER' },
  { quotationId: 'QOT_OTHER' },
  { revision: 1 },
  { rfqId: 'RFQ_OTHER' },
  { ciphertextSha256: 'd'.repeat(64) },
  { contentCommitment: 'e'.repeat(64) },
  { receivedAt: new Date('2031-01-10T07:30:00.001Z') },
];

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
    const quotationReceipt = receiptStore({ ...linkFor(revised), ...difference });
    const tx = { quotationReceipt } as unknown as ExtendedPrismaClient;
    await expect(new QuotationRepository().receiptOf(tx, revised)).resolves.toBeNull();
  });

  it.each([
    ['submission', { ...revised, revision: 1, receivedAt: submittedAt }],
    ['revision', revised],
    ['withdrawal', withdrawn],
  ] as const)('returns only the matching receipt after %s', async (_, quotation) => {
    const link = linkFor(quotation);
    const quotationReceipt = receiptStore(link);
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
      quotationReceipt: receiptStore({ ...linkFor(revised), ...difference }),
    };
    const service = new QuotationService(
      ...([
        { transaction: (work: (t: object) => Promise<unknown>) => work(tx) },
        new QuotationRepository(),
        { invitedRecord: async () => ({ rfq }) },
        new ProcurementAccess({ PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'] } as ProcurementEnv),
        { enqueue: jest.fn() },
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
    expect(fence.complete).not.toHaveBeenCalled();
  });
});
