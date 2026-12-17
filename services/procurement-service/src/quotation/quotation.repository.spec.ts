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
import { QuotationRepository, QuotationWindowClosed } from './quotation.repository';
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
const scope = {
  organizationId: first.organizationId,
  rfqId: first.rfqId,
  supplierOrganizationId: first.supplierOrganizationId,
};
const lockedIdentity = { id: first.id, ...scope };
const inconsistent = { code: 'INTERNAL_ERROR', message: 'Quotation identity is inconsistent' };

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

describe('QuotationRepository.lockOwnQuotation', () => {
  const rfq = { id: scope.rfqId, organizationId: scope.organizationId };

  function lock(rows: readonly unknown[], reread: Quotation | null = revised) {
    const query = jest.fn().mockResolvedValue(rows);
    const findFirst = jest.fn().mockResolvedValue(reread);
    const tx = { $queryRaw: query, quotation: { findFirst } } as unknown as ExtendedPrismaClient;
    const result = new QuotationRepository().lockOwnQuotation(
      tx,
      rfq,
      scope.supplierOrganizationId,
    );
    return { result, query, findFirst };
  }

  it('does not adopt a concurrent submission after locking no rows', async () => {
    const { result, findFirst } = lock([]);
    await expect(result).resolves.toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('locks only the scoped identity and rereads the matching quotation', async () => {
    const { result, query, findFirst } = lock([lockedIdentity]);
    await expect(result).resolves.toBe(revised);
    const [parts, ...params] = query.mock.calls[0];
    const sql = (parts as TemplateStringsArray).join('?').replace(/\s+/g, ' ').trim();
    expect(sql).toBe(
      'SELECT id, organization_id AS "organizationId", rfq_id AS "rfqId", ' +
        'supplier_organization_id AS "supplierOrganizationId" FROM quotation ' +
        'WHERE organization_id = ? AND rfq_id = ? AND supplier_organization_id = ? FOR UPDATE',
    );
    expect(params).toEqual([scope.organizationId, scope.rfqId, scope.supplierOrganizationId]);
    expect(findFirst).toHaveBeenCalledWith({ where: scope });
  });

  it.each([
    ['duplicate', [lockedIdentity, lockedIdentity]],
    ['missing ID', [scope]],
    ['empty ID', [{ ...lockedIdentity, id: '' }]],
    ['buyer', [{ ...lockedIdentity, organizationId: 'ORG_OTHER' }]],
    ['RFQ', [{ ...lockedIdentity, rfqId: 'RFQ_OTHER' }]],
    ['supplier', [{ ...lockedIdentity, supplierOrganizationId: 'ORG_OTHER' }]],
  ] as const)('rejects a bad lock before rereading (%s)', async (_label, rows) => {
    const { result, findFirst } = lock(rows);
    await expect(result).rejects.toMatchObject(inconsistent);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', null],
    ['ID', { ...revised, id: 'QOT_OTHER' }],
    ['buyer', { ...revised, organizationId: 'ORG_OTHER' }],
    ['RFQ', { ...revised, rfqId: 'RFQ_OTHER' }],
    ['supplier', { ...revised, supplierOrganizationId: 'ORG_OTHER' }],
  ] as const)('rejects an inconsistent reread (%s)', async (_label, reread) => {
    const { result } = lock([lockedIdentity], reread);
    await expect(result).rejects.toMatchObject(inconsistent);
  });
});

describe.each(['insert', 'reseal', 'withdraw'] as const)('QuotationRepository.%s', (method) => {
  function write(rows: readonly unknown[]) {
    const query = jest.fn().mockResolvedValue(rows);
    const create = jest.fn();
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const tx = {
      $queryRaw: query,
      quotation: { create, updateMany },
    } as unknown as ExtendedPrismaClient;
    const repository = new QuotationRepository();
    const input = {
      actor: first.submittedBy,
      at: receivedAt,
      sealed: {
        ...envelope,
        version: first.sealVersion,
        contentCommitment: first.contentCommitment,
        ciphertextSha256: first.ciphertextSha256,
      },
    };
    const commands = {
      insert: () =>
        repository.insert(tx, {
          ...input,
          id: first.id,
          supplierOrganizationId: scope.supplierOrganizationId,
          rfq: {
            ...issuedCriteria,
            id: scope.rfqId,
            organizationId: scope.organizationId,
            status: 'PUBLISHED',
            issuedAt: submittedAt,
            quotationClosingAt: withdrawnAt,
            totalQuantity: 1,
            keyId: first.keyId,
            publicKeyPem: 'sample',
          },
        }),
      reseal: () => repository.reseal(tx, first, input),
      withdraw: () => repository.withdraw(tx, first, input),
    };
    return { result: commands[method](), query, create, updateMany };
  }

  it.each([
    ['buyer', [{ ...scope, organizationId: 'ORG_OTHER' }]],
    ['RFQ', [{ ...scope, rfqId: 'RFQ_OTHER' }]],
    ['supplier', [{ ...scope, supplierOrganizationId: 'ORG_OTHER' }]],
    ['incomplete', [{ id: scope.rfqId }]],
    ['duplicate', [scope, scope]],
  ] as const)('rejects inconsistent guard evidence (%s) before writing', async (_label, rows) => {
    const { result, create, updateMany } = write(rows);
    await expect(result).rejects.toMatchObject(inconsistent);
    expect(create).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('preserves the closed-window error on an empty guard result', async () => {
    const { result, create, updateMany } = write([]);
    await expect(result).rejects.toBeInstanceOf(QuotationWindowClosed);
    expect(create).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('writes once for the exact invitation inside the window', async () => {
    const { result, query, create, updateMany } = write([scope]);
    const inserting = method === 'insert';
    await expect(result).resolves.toBe(inserting ? undefined : 1);
    expect(create).toHaveBeenCalledTimes(inserting ? 1 : 0);
    expect(updateMany).toHaveBeenCalledTimes(inserting ? 0 : 1);
    const [parts, ...params] = query.mock.calls[0];
    const sql = (parts as TemplateStringsArray).join('?').replace(/\s+/g, ' ').trim();
    expect(sql).toContain(
      'SELECT r.organization_id AS "organizationId", r.id AS "rfqId", ' +
        'i.supplier_organization_id AS "supplierOrganizationId" FROM rfq r ' +
        'JOIN rfq_invitation i ON i.organization_id = r.organization_id AND i.rfq_id = r.id ' +
        'WHERE r.organization_id = ? AND r.id = ? AND i.supplier_organization_id = ?',
    );
    expect(sql).toContain(
      "r.status = 'PUBLISHED' AND r.issued_at <= ? AND ? < r.quotation_closing_at",
    );
    expect(sql).toContain('FOR SHARE OF r');
    const quotationId = inserting ? null : first.id;
    expect(params).toEqual([
      scope.organizationId,
      scope.rfqId,
      scope.supplierOrganizationId,
      receivedAt,
      receivedAt,
      quotationId,
      quotationId,
      receivedAt,
    ]);
  });
});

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

  function put(difference: Partial<QuotationReceipt> | null, mode: 'submit' | 'revise' = 'revise') {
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
    const revising = mode === 'revise';
    const tail = revising ? [linkFor(first)] : [];
    const saved = { ...first };
    const links = receiptStore(...tail);
    const create = jest.fn(({ data }: { data: QuotationReceipt }) => {
      // The later read would confirm the intended receipt even if create returned a different row.
      links.findFirst.mockImplementation(receiptStore(...tail, data).findFirst);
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
        .mockResolvedValueOnce([{ ...rfq, supplierOrganizationId: first.supplierOrganizationId }])
        .mockResolvedValueOnce(revising ? [lockedIdentity] : [])
        .mockResolvedValueOnce(criteria)
        .mockResolvedValueOnce([scope]),
      $executeRaw: jest.fn(),
      quotation: {
        findFirst: revising
          ? jest.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(saved)
          : jest.fn().mockResolvedValueOnce(saved),
        create: jest.fn(({ data }: { data: Partial<Quotation> }) =>
          Promise.resolve(Object.assign(saved, data)),
        ),
        updateMany: ({ data }: { data: Partial<Quotation> }) => {
          Object.assign(saved, data);
          return { count: 1 };
        },
      },
      quotationReceipt: { ...links, findMany: async () => tail, create },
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
            ...(revising ? { expectedRevision: first.revision } : {}),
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

  it('inserts a first submission and confirms it with one post-write read', async () => {
    const { command, tx, enqueue, fence } = put({}, 'submit');
    await expect(command).resolves.toMatchObject({ revision: 1 });
    expect(tx.quotation.create).toHaveBeenCalledTimes(1);
    expect(tx.quotation.findFirst).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ eventName: 'QUOTATION_SUBMITTED' }),
    );
    expect(fence.complete).toHaveBeenCalledTimes(1);
  });

  it('maps a racing supplier insert to conflict without a receipt or completion', async () => {
    const { command, tx, create, enqueue, fence } = put({}, 'submit');
    tx.quotation.create.mockRejectedValueOnce({
      code: 'P2002',
      meta: { modelName: 'Quotation', target: 'ux_quotation_rfq_supplier' },
    });
    await expect(command).rejects.toMatchObject({ code: 'ALREADY_EXISTS', status: 409 });
    expect(tx.quotation.create).toHaveBeenCalledTimes(1);
    expect(tx.quotation.findFirst).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(fence.complete).not.toHaveBeenCalled();
  });

  it('does not classify a different unique violation as a concurrent submission', async () => {
    const { command, tx, enqueue, fence } = put({}, 'submit');
    const error = {
      code: 'P2002',
      meta: { modelName: 'Quotation', target: 'ux_quotation_org_id' },
    };
    tx.quotation.create.mockRejectedValueOnce(error);
    await expect(command).rejects.toBe(error);
    expect(enqueue).not.toHaveBeenCalled();
    expect(fence.complete).not.toHaveBeenCalled();
  });

  it.each([
    null,
    ...mismatches,
    { previousReceipt: QUOTATION_SEALING.genesisReceipt(first.rfqId) },
    { receivedAt: undefined },
    { eligibleAsOf: undefined },
    { eligibleAsOf: receivedAt },
    { eligibleAsOf: new Date(NaN) },
  ])('aborts before publication and claim completion on %o', async (difference) => {
    const { command, create, enqueue, fence } = put(difference);
    await expect(command).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Quotation receipt is inconsistent',
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
    expect(fence.complete).not.toHaveBeenCalled();
  });

  it('publishes and completes once for an exact insert with distinct Date instances', async () => {
    const { command, create, enqueue, fence, saved, tx } = put({});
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

  describe.each([
    { organizationId: 'ORG_OTHER' },
    { rfqId: 'RFQ_OTHER' },
    { seq: link.seq },
    { receipt: '0'.repeat(64) },
  ])('when the returned predecessor differs in %o', (difference) => {
    function transaction(): ExtendedPrismaClient {
      // Return the inconsistent row even though the query requested an exact match.
      const findFirst = jest
        .fn()
        .mockResolvedValueOnce(link)
        .mockResolvedValueOnce({
          ...other,
          ...difference,
        });
      return { quotationReceipt: { findFirst } } as unknown as ExtendedPrismaClient;
    }

    it('rejects confirmation', async () => {
      await expect(repository.receiptOf(transaction(), first)).resolves.toBeNull();
    });

    it('rejects historical lookup', async () => {
      await expect(repository.historicalReceipt(transaction(), where)).resolves.toBeNull();
    });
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
      select: { organizationId: true, rfqId: true, seq: true, receipt: true },
    });
  });
});

describe('QuotationRepository issued criteria locks', () => {
  const rfq = { id: revised.rfqId, organizationId: revised.organizationId };
  const invitationRow = { ...rfq, supplierOrganizationId: revised.supplierOrganizationId };
  const repository = new QuotationRepository();

  it('returns null when the supplier has no invitation', async () => {
    const tx = { $queryRaw: jest.fn().mockResolvedValue([]) } as unknown as ExtendedPrismaClient;
    await expect(
      repository.lockInvitedRfq(tx, revised.supplierOrganizationId, rfq.id),
    ).resolves.toBeNull();
  });

  it.each([
    ['duplicate', [invitationRow, invitationRow]],
    ['RFQ', [{ ...invitationRow, id: 'RFQ_OTHER' }]],
    ['supplier', [{ ...invitationRow, supplierOrganizationId: 'ORG_OTHER' }]],
    ['missing supplier', [rfq]],
    ['missing row', [null]],
  ] as const)('rejects inconsistent invitation locks (%s)', async (_label, rows) => {
    const tx = { $queryRaw: jest.fn().mockResolvedValue(rows) } as unknown as ExtendedPrismaClient;
    await expect(
      repository.lockInvitedRfq(tx, revised.supplierOrganizationId, rfq.id),
    ).rejects.toMatchObject(inconsistent);
  });

  it('locks the invited RFQ and reads only that buyer’s criteria in issue order', async () => {
    const query = jest.fn().mockResolvedValueOnce([invitationRow]).mockResolvedValueOnce([]);
    const tx = { $queryRaw: query } as unknown as ExtendedPrismaClient;
    const locked = await repository.lockInvitedRfq(tx, revised.supplierOrganizationId, rfq.id);
    expect(locked).toStrictEqual(rfq);
    await repository.lockCriteria(tx, locked!);
    const [invitation, ...scope] = query.mock.calls[0];
    const invitedSql = (invitation as TemplateStringsArray).join('?');
    expect(invitedSql).toContain('i.supplier_organization_id AS "supplierOrganizationId"');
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
        .mockResolvedValueOnce([{ ...rfq, supplierOrganizationId: revised.supplierOrganizationId }])
        .mockResolvedValueOnce([lockedIdentity])
        .mockResolvedValueOnce([scope]),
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
