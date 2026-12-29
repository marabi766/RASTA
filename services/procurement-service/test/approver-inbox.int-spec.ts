import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import http from 'supertest';
import { ulid } from 'ulid';
import { ProcurementAccess } from '../src/access/access';
import type { ProcurementEnv } from '../src/config/env';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import type { ExtendedPrismaClient } from '../src/prisma/prisma.service';
import { createEnqueueDecisionAudit } from '../src/purchase-order/approval-decision-audit';
import { createRecordApprovalDecision } from '../src/purchase-order/approval-decision-store';
import {
  recordApprovalRequest,
  type ApprovalRequestPreview,
} from '../src/purchase-order/approval-request';
import { createEnqueueRequestAudit } from '../src/purchase-order/approval-request-audit';
import {
  getApproverInboxDetail,
  listApproverInbox,
  type ApproverInboxDependencies,
} from '../src/purchase-order/approver-inbox';
import { createApproverInboxReader } from '../src/purchase-order/approver-inbox.reader';
import * as opening from '../src/quotation/opening';
import { QUOTATION_SEALING } from '../src/quotation/sealing';
import * as evaluation from '../src/rfq/evaluation-record';
import * as proofs from '../src/rfq/opening-proof';
import * as scoring from '../src/rfq/scoring-record';
import { rfqViewSchema } from '../src/rfq/dto';
import type { RfqKeyProvider } from '../src/rfq/key-provider';
import { OpeningMemberships } from '../src/rfq/opening-memberships.client';
import { RfqEvidenceClient } from '../src/rfq/rfq-evidence.client';
import { ENV, RFQ_KEY_PROVIDER } from '../src/tokens';
import { actor, key } from './api-helpers';
import { newOrganizationId } from './helpers';
import { HOUR, startRfqApi, type RfqHarness } from './rfq-helpers';

// Expose writable copies for scoped spies. The PostgreSQL cases use the real implementations.
jest.mock('../src/quotation/opening', () => ({
  __esModule: true,
  ...jest.requireActual('../src/quotation/opening'),
}));
jest.mock('../src/rfq/evaluation-record', () => ({
  __esModule: true,
  ...jest.requireActual('../src/rfq/evaluation-record'),
}));
jest.mock('../src/rfq/opening-proof', () => ({
  __esModule: true,
  ...jest.requireActual('../src/rfq/opening-proof'),
}));
jest.mock('../src/rfq/scoring-record', () => ({
  __esModule: true,
  ...jest.requireActual('../src/rfq/scoring-record'),
}));

const unitPriceMinor = '9007199254740993';
const role = 'UNION_ADMIN';
const laterRole = 'ORGANIZATION_ADMIN';
const authority = newOrganizationId();
const supplier = newOrganizationId();
const withdrawn = newOrganizationId();
const grant = { organizationId: authority, roles: [role] };
const firstReviewer = { userId: 'USR_FIRST_REVIEWER', issuer: 'issuer', subject: 'first-reviewer' };
const caller: RequestContext = {
  ...grant,
  organizationIds: [authority],
  authType: 'USER',
  platformUserId: true,
  userId: 'USR_APPROVER',
  issuer: 'issuer',
  subject: 'approver',
  requestId: randomUUID(),
  correlationId: randomUUID(),
  startedAt: 0,
};
const requester = { userId: 'USR_SELECTOR', issuer: 'issuer', subject: 'selector' };
const now = new Date('2031-02-02T12:00:00Z');

function preview(
  organizationId = newOrganizationId(),
  rfqId = 'RFQ_' + ulid(),
  quotationId = 'QOT_' + ulid(),
  supplierOrganizationId = supplier,
  revision = 1,
  quantity = 3,
  authorityOrganizationId = authority,
  nextAuthority = authorityOrganizationId,
): ApprovalRequestPreview {
  const step = {
    authorityOrganizationId,
    role,
    label: 'بررسی سفارش',
    stepOrder: 2,
  } as const;
  const last = {
    ...step,
    authorityOrganizationId: nextAuthority,
    role: laterRole,
    stepOrder: 4,
  } as const;
  const belowThreshold = { ...step, maxAmountMinor: '100' };
  return {
    terms: {
      organizationId,
      rfqId,
      quotationId,
      supplierOrganizationId,
      revision,
      quantity,
      rfqVersion: 4,
      matrixDigest: 'a'.repeat(64),
      rank: 2,
      tied: false,
      justification: 'زمان تحویل کوتاه‌تر',
      unitPriceMinor,
      amountMinor: (BigInt(unitPriceMinor) * BigInt(quantity)).toString(),
    },
    policy: {
      organizationId,
      workflowKey: WORKFLOW,
      policyId: 'POP_' + ulid(),
      policyVersion: 2,
      hierarchyVersion: 1,
      steps: [{ ...belowThreshold, stepOrder: 1 }, step, { ...belowThreshold, stepOrder: 3 }, last],
    },
    steps: [step, last],
  };
}

function fixture() {
  const env = {
    SERVICE_VERSION: '1.0.0',
    RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30000,
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 5000,
    PROCUREMENT_COI_RULES: [],
  } as unknown as ProcurementEnv;
  const original = preview();
  const { organizationId, rfqId, quotationId, revision, matrixDigest, rank, tied, quantity } =
    original.terms;
  const row = {
    ...original,
    organizationId,
    rfqId,
    quotationId,
    requester,
    approvalId: 'POA_' + ulid(),
    currentStepOrder: 2,
  };
  const query = jest
    .fn<Promise<unknown[]>, [TemplateStringsArray, ...unknown[]]>()
    .mockResolvedValue([row]);
  const findFirst = jest.fn().mockResolvedValue({
    organizationId,
    id: rfqId,
    version: original.terms.rfqVersion,
    status: 'EVALUATED',
    issuedAt: new Date('2031-02-01T10:00:00Z'),
    quotationClosingAt: now,
    closedAt: now,
    totalQuantity: quantity,
  });
  const receivedAt = new Date('2031-02-01T11:00:00Z');
  const facts = {
    revision,
    receivedAt,
    ciphertextSha256: 'c'.repeat(64),
    contentCommitment: 'b'.repeat(64),
  };
  const previousReceipt = QUOTATION_SEALING.genesisReceipt(rfqId);
  const receipt = QUOTATION_SEALING.nextReceipt(rfqId, previousReceipt, {
    ...facts,
    entryId: quotationId,
  });
  const links = jest
    .fn()
    .mockResolvedValue([
      { ...facts, organizationId, rfqId, seq: 1, quotationId, previousReceipt, receipt },
    ]);
  const bid = {
    ...facts,
    organizationId,
    rfqId,
    id: quotationId,
    supplierOrganizationId: supplier,
    status: 'SUBMITTED',
    withdrawnAt: null,
  };
  const bids = jest.fn().mockResolvedValue([
    bid,
    {
      ...bid,
      id: 'QOT_' + ulid(),
      supplierOrganizationId: withdrawn,
      status: 'WITHDRAWN',
      withdrawnAt: now,
    },
  ]);
  const tx = {
    $queryRaw: query,
    rfq: { findFirst },
    quotation: { findMany: bids },
    quotationReceipt: { findMany: links },
  } as unknown as ExtendedPrismaClient;
  const rows = [{ quotationId, rank, tied, totalScaled: '100' }];
  const evidenceDigest = 'e'.repeat(64);
  jest.spyOn(evaluation, 'frozenEvaluation').mockResolvedValue({
    actorId: 'USR_EVALUATOR',
    openedAt: now.toISOString(),
    matrixDigest,
    rows,
    evidenceDigest,
  });
  jest.spyOn(proofs, 'confirmsEvaluation').mockResolvedValue(true);
  jest.spyOn(scoring, 'inspectEvaluation').mockResolvedValue({
    matrix: { rfqId, ready: true, readinessBlockedBy: null, ownScoring: [], rows },
    selectorConflict: false,
    evidenceDigest,
  });
  jest.spyOn(opening, 'openingSnapshot').mockResolvedValue('snapshot');
  const review = jest.spyOn(proofs, 'confirmsReview').mockResolvedValue(true);
  const open = jest
    .spyOn(opening, 'verifyEnvelopes')
    .mockImplementation((_keys, _rfq, selected, _chain, reviewed) => {
      expect(selected).toEqual([bid]);
      reviewed?.push({
        quotationId,
        supplierOrganizationId: supplier,
        status: 'SUBMITTED',
        receivedAt: receivedAt.toISOString(),
        content: { unitPriceMinor, answers: [{ criterionCode: 'FIT', answer: 'پاسخ محرمانه' }] },
      });
    });
  const read = jest.fn(async (_userId: string) => ({
    asOf: now.toISOString(),
    memberships: [grant],
  }));
  const audit = jest
    .fn<Promise<void>, Parameters<ApproverInboxDependencies['auditInboxRefusal']>>()
    .mockResolvedValue(undefined);
  const clock = jest.fn().mockResolvedValue(now);
  const deps: ApproverInboxDependencies = {
    env,
    access: new ProcurementAccess(env),
    keys: {} as RfqKeyProvider,
    memberships: { read },
    clock: { now: clock },
    auditInboxRefusal: audit,
    prisma: { transaction: async (run) => run(tx) },
  };
  const list = (overrides: Partial<RequestContext> = {}, cursor?: unknown) =>
    runWithContext({ ...caller, ...overrides }, () => listApproverInbox(deps, cursor));
  const detail = (overrides: Partial<RequestContext> = {}) =>
    runWithContext({ ...caller, ...overrides }, () => getApproverInboxDetail(deps, row.approvalId));
  return {
    deps,
    tx,
    row,
    list,
    detail,
    open,
    review,
    links,
    bids,
    bid,
    query,
    findFirst,
    read,
    audit,
    clock,
  };
}

describe('approver inbox', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('binds reads to the current caller and fails closed if the independent outbox write fails', async () => {
    const f = fixture();
    const insert = jest.fn().mockResolvedValue({});
    const tx = {
      ...f.tx,
      $queryRawUnsafe: async () => [{ allocated: 1n }],
      outboxMessage: { create: insert },
    } as unknown as ExtendedPrismaClient;
    const reader = createApproverInboxReader({
      ...f.deps,
      prisma: { transaction: async (run) => run(tx) },
    });
    const { approvalId, currentStepOrder, terms } = f.row;
    const detail = () => reader.detail(approvalId);
    await expect(runWithContext(caller, reader.list)).resolves.toStrictEqual({
      items: [{ approvalId, currentStepOrder, terms }],
      nextCursor: null,
    });
    await expect(runWithContext(caller, detail)).resolves.toStrictEqual({
      approvalId,
      currentStepOrder,
      terms,
    });
    expect(insert).not.toHaveBeenCalled();

    const bidder = { ...caller, organizationIds: [authority, supplier] };
    await expect(runWithContext(bidder, detail)).rejects.toMatchObject({ status: 404 });
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert.mock.calls[0]![0].data).toMatchObject({
      organizationId: authority,
      eventName: 'PURCHASE_ORDER_APPROVAL_DENIED',
      payload: {
        payload: {
          action: 'INBOX',
          organizationId: authority,
          actorId: caller.userId,
          requestId: caller.requestId,
          correlationId: caller.correlationId,
          refusalCode: 'FORBIDDEN',
        },
      },
    });
    insert.mockRejectedValueOnce(new Error(unitPriceMinor));
    const failure: unknown = await runWithContext(bidder, reader.list).catch(
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ status: 500 });
    expectNotDisclosed(
      [failure, insert.mock.calls],
      [approvalId, supplier, unitPriceMinor, terms.amountMinor],
    );
    expect(f.audit).not.toHaveBeenCalled();
  });

  const prior = {
    stepOrder: 2,
    authorityOrganizationId: authority,
    role,
    actor: firstReviewer,
    decision: 'APPROVED',
  };
  const later = { roles: [laterRole] };
  function advancedFixture(history: unknown[]) {
    const f = fixture();
    f.read.mockResolvedValue({
      asOf: now.toISOString(),
      memberships: [{ ...grant, roles: [role, laterRole] }],
    });
    const advanced = { ...f.row, currentStepOrder: 4 };
    f.query.mockImplementation(async (sql) =>
      sql.join('').includes('FROM purchase_order_approval_decision') ? history : [advanced],
    );
    return f;
  }

  it('advances from applicable step 2 to 4 with buyer and round scoped evidence', async () => {
    const f = advancedFixture([prior]);
    const { approvalId, terms, organizationId, rfqId } = f.row;
    const item = { approvalId, currentStepOrder: 4, terms };
    await expect(f.list(later)).resolves.toStrictEqual({ items: [item], nextCursor: null });
    await expect(f.detail(later)).resolves.toStrictEqual(item);
    expect(f.query.mock.calls[1]!.slice(1)).toEqual([organizationId, rfqId, approvalId, 2]);
  });

  it('excludes the former role and the former actor even with the new role', async () => {
    const f = advancedFixture([prior]);
    await expect(f.detail()).rejects.toMatchObject({ status: 404 });
    await expect(f.detail({ ...firstReviewer, ...later })).rejects.toMatchObject({ status: 404 });
    await expect(f.list({ ...firstReviewer, ...later })).rejects.toMatchObject({ status: 403 });
    expect(f.open).not.toHaveBeenCalled();
    expect(f.audit).toHaveBeenCalledTimes(3);
  });

  it.each([
    { kind: 'missing', history: [] },
    { kind: 'duplicate', history: [prior, prior] },
    { kind: 'skipped', history: [{ ...prior, stepOrder: 3 }] },
    { kind: 'foreign authority', history: [{ ...prior, authorityOrganizationId: supplier }] },
    { kind: 'wrong role', history: [{ ...prior, role: laterRole }] },
    { kind: 'rejected', history: [{ ...prior, decision: 'REJECTED' }] },
    { kind: 'unknown actor', history: [{ ...prior, actor: null }] },
  ])('withholds prices for $kind approval evidence', async ({ history }) => {
    const f = advancedFixture(history);
    await expect(f.detail(later)).rejects.toMatchObject({ status: 404 });
    expect(f.open).not.toHaveBeenCalled();
  });

  it('rejects duplicate current ordinals even when just one has the caller role', async () => {
    const f = fixture();
    const duplicate = { ...f.row.steps[0]!, role: laterRole };
    f.query.mockResolvedValue([{ ...f.row, steps: [...f.row.steps, duplicate] }]);
    await expect(f.detail()).rejects.toMatchObject({ status: 404 });
    await expect(f.list()).rejects.toMatchObject({ status: 404 });
    expect(f.open).not.toHaveBeenCalled();
  });

  it('rechecks the applicable step and the requester for every detail read', async () => {
    const f = fixture();
    const { approvalId, currentStepOrder, terms } = f.row;
    await expect(f.detail()).resolves.toStrictEqual({ approvalId, currentStepOrder, terms });
    await expect(f.detail({ subject: requester.subject })).rejects.toMatchObject({ status: 404 });
    f.query.mockResolvedValueOnce([{ ...f.row, currentStepOrder: 3 }]);
    await expect(f.detail()).rejects.toMatchObject({ status: 404 });
    f.query.mockResolvedValueOnce([{ ...f.row, terms: { ...terms, requester } }]);
    await expect(f.detail()).rejects.toMatchObject({ status: 404 });
    expect(f.read).toHaveBeenCalledTimes(4);
    expect(f.audit).toHaveBeenCalledTimes(3);
  });

  it.each(['signed', 'live'])(
    'hides detail for a %s membership of a withdrawn bidder',
    async (source) => {
      const f = fixture();
      if (source === 'live')
        f.read.mockResolvedValueOnce({
          asOf: now.toISOString(),
          memberships: [grant, { organizationId: withdrawn, roles: [] }],
        });
      await expect(
        f.detail(source === 'signed' ? { organizationIds: [authority, withdrawn] } : {}),
      ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
      expect(f.open).not.toHaveBeenCalled();
      expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ code: 'FORBIDDEN' }));
    },
  );

  it('withholds detail on identity expiry during the read, upstream failure or audit failure', async () => {
    const f = fixture();
    f.clock.mockResolvedValueOnce(now).mockResolvedValueOnce(new Date(now.getTime() + 30001));
    await expect(f.detail()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    f.read.mockRejectedValueOnce(new Error(unitPriceMinor));
    await expect(f.detail()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    f.audit.mockRejectedValueOnce(new Error(unitPriceMinor));
    await expect(f.detail({ organizationIds: [authority, supplier] })).rejects.toMatchObject({
      status: 500,
    });
    expect(f.audit).toHaveBeenCalledTimes(3);
    expectNotDisclosed(f.audit.mock.calls, [unitPriceMinor, f.row.approvalId, supplier]);
  });

  it('binds only intersecting roles and returns strictly frozen terms with exact rial strings', async () => {
    const f = fixture();
    const { approvalId, terms } = f.row;
    await expect(f.list({ roles: [role, laterRole] })).resolves.toStrictEqual({
      items: [{ approvalId, currentStepOrder: 2, terms }],
      nextCursor: null,
    });
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.read).toHaveBeenCalledWith(caller.userId);
    expect(f.query.mock.calls[0]!.slice(1, 3)).toEqual([authority, [role]]);
    expect(f.audit).not.toHaveBeenCalled();
  });

  it.each(['SUPPLIER', 'SYSTEM_ADMIN', 'AUDITOR'])(
    'excludes mixed %s roles before identity or storage',
    async (excluded) => {
      const f = fixture();
      await expect(f.list({ roles: [role, excluded] })).rejects.toMatchObject({ status: 404 });
      expect(f.read).not.toHaveBeenCalled();
      expect(f.query).not.toHaveBeenCalled();
      expect(f.audit).toHaveBeenCalledTimes(1);
    },
  );

  it('denies a revoked role and rechecks the signed step even for a misdirected row', async () => {
    const f = fixture();
    f.read.mockResolvedValueOnce({
      asOf: now.toISOString(),
      memberships: [{ ...grant, roles: [laterRole] }],
    });
    await expect(f.list()).rejects.toMatchObject({ status: 404 });
    expect(f.query).not.toHaveBeenCalled();
    const other = newOrganizationId();
    f.read.mockResolvedValueOnce({
      asOf: now.toISOString(),
      memberships: [{ ...grant, organizationId: other }],
    });
    await expect(
      f.list({ organizationId: other, organizationIds: [other, authority] }),
    ).rejects.toMatchObject({ status: 404 });
    expect(f.audit).toHaveBeenCalledTimes(2);
  });

  it.each(['signed', 'live'])(
    'omits only the conflicted request for a %s membership of a withdrawn bidder',
    async (source) => {
      const f = fixture();
      const eligible = { ...f.row, approvalId: 'POA_' + '0'.repeat(26) };
      f.query.mockResolvedValue([eligible, f.row]);
      f.bids.mockResolvedValueOnce([f.bid]);
      if (source === 'live')
        f.read.mockResolvedValueOnce({
          asOf: now.toISOString(),
          memberships: [grant, { organizationId: withdrawn, roles: [] }],
        });
      await expect(
        f.list(source === 'signed' ? { organizationIds: [authority, withdrawn] } : {}),
      ).resolves.toStrictEqual({
        items: [
          {
            approvalId: eligible.approvalId,
            currentStepOrder: eligible.currentStepOrder,
            terms: eligible.terms,
          },
        ],
        nextCursor: null,
      });
      expect(f.open).toHaveBeenCalledTimes(1);
      expect(f.audit).toHaveBeenCalledTimes(1);
      expect(f.audit).toHaveBeenCalledWith({
        organizationId: authority,
        userId: caller.userId,
        requestId: caller.requestId,
        correlationId: caller.correlationId,
        code: 'FORBIDDEN',
      });
    },
  );

  it('does not skip unknown identity even with a confirmed bidder membership', async () => {
    const f = fixture();
    f.bids.mockResolvedValueOnce([f.bid]);
    f.query.mockResolvedValueOnce([
      { ...f.row, approvalId: 'POA_' + '0'.repeat(26) },
      { ...f.row, requester: { ...requester, issuer: 'other' } },
    ]);
    await expect(f.list({ organizationIds: [authority, withdrawn] })).rejects.toMatchObject({
      code: 'ACTOR_IDENTITY_UNKNOWN',
    });
    expect(f.open).toHaveBeenCalledTimes(1);
    expect(f.audit).toHaveBeenCalledTimes(1);
    expectNotDisclosed(f.audit.mock.calls, [withdrawn, unitPriceMinor, f.row.approvalId]);
  });

  it('does not skip missing evaluator identity as a bidder conflict', async () => {
    const f = fixture();
    f.deps.env.PROCUREMENT_COI_RULES.push('SELECTOR_NOT_EVALUATOR');
    f.query.mockResolvedValueOnce(Array.from({ length: 20 }, () => f.row));
    await expect(f.list({ organizationIds: [authority, withdrawn] })).rejects.toMatchObject({
      status: 403,
    });
    expect(f.query).toHaveBeenCalledTimes(1);
    expect(f.open).not.toHaveBeenCalled();
    expect(f.audit).toHaveBeenCalledTimes(1);
  });

  it('withholds a mixed page if any amount is corrupt', async () => {
    const f = fixture();
    f.query.mockResolvedValueOnce([
      {
        ...f.row,
        approvalId: 'POA_' + '0'.repeat(26),
        requester: { ...requester, subject: caller.subject },
      },
      f.row,
      {
        ...f.row,
        approvalId: 'POA_7' + 'Z'.repeat(25),
        terms: { ...f.row.terms, amountMinor: '1' },
      },
    ]);
    await expect(f.list()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(f.open).toHaveBeenCalledTimes(1);
    expect(f.audit).toHaveBeenCalledTimes(1);
    expectNotDisclosed(f.audit.mock.calls, [f.row.approvalId, unitPriceMinor]);
  });

  it('withholds all items on unavailable or expiring identity, including through errors and audit', async () => {
    const f = fixture();
    f.read.mockRejectedValueOnce(new Error(unitPriceMinor));
    const error: unknown = await f.list().catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(f.query).not.toHaveBeenCalled();
    f.clock.mockResolvedValueOnce(now).mockResolvedValueOnce(new Date(now.getTime() + 30001));
    await expect(f.list()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(f.audit).toHaveBeenCalledTimes(2);
    expectNotDisclosed(
      [error, f.audit.mock.calls],
      [unitPriceMinor, f.row.terms.rfqId, f.row.approvalId],
    );
  });

  it('denies a later role even if storage returns a pending round for the current role', async () => {
    const f = fixture();
    f.read.mockResolvedValueOnce({
      asOf: now.toISOString(),
      memberships: [{ ...grant, roles: [laterRole] }],
    });
    await expect(f.list({ roles: [laterRole] })).rejects.toMatchObject({ status: 404 });
    expect(f.query.mock.calls[0]!.slice(1, 3)).toEqual([authority, [laterRole]]);
    expect(f.audit).toHaveBeenCalledTimes(1);
  });

  it('fails closed without leaking terms when refusal auditing fails', async () => {
    const f = fixture();
    f.audit.mockRejectedValueOnce(new Error(unitPriceMinor));
    const error: unknown = await f
      .list({ organizationIds: [authority, supplier] })
      .catch((failure: unknown) => failure);
    expect(error).toMatchObject({ status: 500 });
    expectNotDisclosed([error, f.audit.mock.calls], [unitPriceMinor, f.row.approvalId, supplier]);
  });

  it.each([
    ['buyer', { organizationId: newOrganizationId() }],
    ['RFQ', { rfqId: 'RFQ_' + ulid() }],
    ['quotation', { quotationId: 'QOT_' + ulid() }],
    ['supplier', { supplierOrganizationId: newOrganizationId() }],
    ['revision', { revision: 2 }],
    ['RFQ version', { rfqVersion: 5 }],
    ['quantity', { quantity: 4, amountMinor: '36028797018963972' }],
    ['rank', { rank: 1 }],
    ['tie', { tied: true }],
    ['matrix', { matrixDigest: 'f'.repeat(64) }],
    ['missing reason', { justification: null }],
    [
      'internally consistent price',
      { unitPriceMinor: '9007199254740994', amountMinor: '27021597764222982' },
    ],
  ] as const)(
    'rejects changed %s on both reads with evaluator exclusion disabled',
    async (_field, change) => {
      const f = fixture();
      f.query.mockResolvedValue([{ ...f.row, terms: { ...f.row.terms, ...change } }]);
      for (const read of [f.list, f.detail]) {
        const failure: unknown = await read().catch((error: unknown) => error);
        expect(failure).toMatchObject({ status: 404 });
        expectNotDisclosed(
          [failure, f.audit.mock.calls],
          [supplier, unitPriceMinor, f.row.approvalId, 'پاسخ محرمانه'],
        );
      }
      if (_field === 'internally consistent price') expect(f.open).toHaveBeenCalledTimes(2);
      expect(f.audit).toHaveBeenCalledTimes(2);
    },
  );

  it('rejects a receipt from another buyer before opening the bid', async () => {
    const f = fixture();
    const [receipt] = await f.links();
    f.links.mockResolvedValue([{ ...receipt, organizationId: newOrganizationId() }]);
    await expect(f.list()).rejects.toMatchObject({ status: 404 });
    await expect(f.detail()).rejects.toMatchObject({ status: 404 });
    expect(f.review).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
  });

  it('requires a signed opening before decrypting the selected bid', async () => {
    const f = fixture();
    f.review.mockResolvedValue(false);
    await expect(f.list()).rejects.toMatchObject({ status: 404 });
    await expect(f.detail()).rejects.toMatchObject({ status: 404 });
    expect(f.open).not.toHaveBeenCalled();
    const { organizationId, rfqId } = f.row;
    expect(f.links).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId, rfqId } }),
    );
  });

  it.each([false, true])(
    'requires buyer-scoped evaluation evidence with evaluator exclusion %s',
    async (enabled) => {
      const f = fixture();
      const { organizationId, rfqId } = f.row.terms;
      f.findFirst.mockResolvedValue(null);
      if (enabled) f.deps.env.PROCUREMENT_COI_RULES.push('SELECTOR_NOT_EVALUATOR');
      await expect(f.list()).rejects.toMatchObject({ status: 404 });
      await expect(f.detail()).rejects.toMatchObject({ status: 404 });
      expect(f.findFirst).toHaveBeenCalledTimes(2);
      expect(f.findFirst).toHaveBeenCalledWith({
        where: { organizationId, id: rfqId, version: 4, status: 'EVALUATED' },
      });
    },
  );

  it('fails closed on self-approval, modified steps, amount or extraneous terms', async () => {
    const f = fixture();
    await expect(f.list({ subject: requester.subject })).rejects.toMatchObject({ status: 403 });
    f.query.mockResolvedValueOnce([{ ...f.row, steps: f.row.steps.slice(1) }]);
    await expect(f.list()).rejects.toMatchObject({ status: 404 });
    f.query.mockResolvedValueOnce([
      { ...f.row, terms: { ...f.row.terms, amountMinor: unitPriceMinor } },
    ]);
    await expect(f.list()).rejects.toMatchObject({ status: 404 });
    f.query.mockResolvedValueOnce([{ ...f.row, terms: { ...f.row.terms, requester } }]);
    await expect(f.list()).rejects.toMatchObject({ status: 500 });
    expect(f.audit).toHaveBeenCalledTimes(4);
  });

  it('accepts only a composite cursor and reauthorizes each page', async () => {
    const f = fixture();
    await expect(f.list({}, { roles: [role] })).rejects.toMatchObject({ status: 400 });
    expect(f.query).not.toHaveBeenCalled();
    const rows = Array.from({ length: 20 }, () => ({ ...f.row, approvalId: 'POA_' + ulid() }));
    f.query.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
    const { nextCursor } = await f.list();
    expect(nextCursor).toEqual({
      approvalId: rows.at(-1)?.approvalId,
      organizationId: f.row.terms.organizationId,
    });
    await expect(f.list({}, nextCursor)).resolves.toEqual({ items: [], nextCursor: null });
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.query.mock.calls[1]!.slice(1)).toEqual([
      authority,
      [role],
      expect.objectContaining({ values: [nextCursor?.approvalId, nextCursor?.organizationId, 20] }),
    ]);
  });
});

describe('PostgreSQL approver inbox', () => {
  let h: RfqHarness;
  beforeAll(async () => {
    h = await startRfqApi({
      AUDIT_SERVICE_URL: 'http://audit.test',
      PROCUREMENT_RFQ_OPEN_FOUR_EYES: 'true',
      PROCUREMENT_COI_RULES: 'EVALUATOR_NOT_RFQ_ISSUER',
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('checks authority and live conflicts against an evaluated RFQ', () =>
    checkPendingRound('evaluated'));
  it('moves the inbox across a skipped threshold and excludes the former reviewer', () =>
    checkPendingRound('advanced'));
  it('rejects duplicate current ordinals at write or filters them on the request-only schema', () =>
    checkPendingRound('duplicate'));
  it('withholds open and withdrawn quotations', () => checkPendingRound('withdrawn'));

  async function checkPendingRound(
    state: 'evaluated' | 'withdrawn' | 'advanced' | 'duplicate',
  ): Promise<void> {
    h.clock.set(null);
    const { api, clock } = h;
    const now = await clock.now(api.prisma.client);
    // Keep the buyer's guarded history in the disposable database. The approval FK
    // prevents the RFQ harness from deleting its quotation at teardown.
    const { organizationId, aggregation } = await h.readyAggregation(
      newOrganizationId(),
      new Date(now.getTime() - 13 * HOUR),
    );
    const evaluated = state !== 'withdrawn';
    const biddingWindowMs = evaluated ? 8000 : HOUR;
    const deadline = new Date(now.getTime() + biddingWindowMs);
    const body = h.issueBody(aggregation, {
      quotationClosingAt: deadline.toISOString(),
      criteria: [
        {
          code: 'FIT',
          label: 'تناسب',
          scoringMethod: 'MANUAL_SCORE',
          weightBp: 10000,
          maxScore: 10,
        },
      ],
    });

    const reviewer = { organizationId: h.org(), roles: [role] };
    const foreign = { organizationId: h.org(), roles: [role] };
    const context = (scope = reviewer): RequestContext => ({
      ...caller,
      ...scope,
      organizationIds: [scope.organizationId],
      requestId: randomUUID(),
      correlationId: randomUUID(),
    });
    const first = h.admin(organizationId, 'U1');
    const { id: rfqId, totalQuantity } = rfqViewSchema.parse(
      (await first.issueRfq(aggregation.id, body).expect(201)).body,
    );
    clock.set(null);
    const bidder = body.invitedSupplierOrganizationIds[0]!;
    await http(h.api.app.getHttpServer())
      .put('/v1/rfqs/' + rfqId + '/quotations/mine')
      .set('authorization', 'Bearer ' + actor(bidder, ['SUPPLIER']))
      .set('idempotency-key', key())
      .send({
        content: {
          unitPriceMinor,
          answers: [{ criterionCode: 'FIT', answer: 'پاسخ محرمانه' }],
        },
      })
      .expect(200);
    const bid = quotationSubmittedPayloadSchema.parse(
      (await h.events(organizationId, 'QUOTATION_SUBMITTED')).find(
        (event) => event.rfqId === rfqId,
      ),
    );
    const { quotationId, revision } = bid;
    if (evaluated) {
      jest.spyOn(api.get(RfqEvidenceClient), 'fetchChain').mockResolvedValue({
        rfqId: rfqId,
        genesis: bid.previousReceipt,
        head: bid.receipt,
        links: [
          {
            seq: 1,
            quotationId,
            revision,
            receivedAt: bid.receivedAt,
            contentCommitment: bid.contentCommitment,
            ciphertextSha256: bid.ciphertextSha256,
            previousReceipt: bid.previousReceipt,
            receipt: bid.receipt,
          },
        ],
      });

      // PostgreSQL independently enforces the closing time.
      while ((await clock.now(api.prisma.client)) < deadline) await delay(50);
      const closed = rfqViewSchema.parse((await first.closeRfq(rfqId).expect(200)).body);
      const proposal = await first
        .openQuotations(rfqId, { expectedVersion: closed.version })
        .expect(202);
      await h
        .admin(organizationId, 'U2')
        .openQuotations(rfqId, { expectedVersion: closed.version, proposal: proposal.body })
        .expect(200);
      const evaluator = h.admin(organizationId, 'U3');
      await evaluator
        .recordEvaluation(rfqId, { kind: 'QUALIFICATION', quotationId, qualified: true })
        .expect(201);
      await evaluator
        .recordEvaluation(rfqId, {
          kind: 'SCORE',
          quotationId,
          criterionCode: 'FIT',
          scoreScaled: 100,
        })
        .expect(201);

      await evaluator.evaluate(rfqId, { expectedVersion: closed.version + 1 }).expect(200);
    }
    const original = preview(
      organizationId,
      rfqId,
      quotationId,
      bidder,
      revision,
      totalQuantity,
      reviewer.organizationId,
      foreign.organizationId,
    );
    const duplicate = { ...original.steps[0]!, role: laterRole } as const;
    const draft =
      state === 'duplicate'
        ? {
            ...original,
            steps: [...original.steps, duplicate],
            policy: { ...original.policy, steps: [...original.policy.steps, duplicate] },
          }
        : original;
    const buyer = {
      ...caller,
      ...requester,
      organizationId,
      organizationIds: [organizationId],
      roles: [laterRole],
    };
    const { prisma, app } = h.api;
    const env = app.get<ProcurementEnv>(ENV);
    const keys = app.get<RfqKeyProvider>(RFQ_KEY_PROVIDER);
    const write = () =>
      runWithContext(buyer, () =>
        prisma.transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM rfq WHERE organization_id=${organizationId} AND id=${rfqId} FOR UPDATE`;
          const rfq = await tx.rfq.findFirstOrThrow({ where: { organizationId, id: rfqId } });
          const stored = evaluated
            ? {
                ...draft,
                terms: {
                  ...draft.terms,
                  rank: 1,
                  rfqVersion: rfq.version,
                  matrixDigest: (await evaluation.frozenEvaluation(tx, keys, rfq)).matrixDigest,
                },
              }
            : draft;
          const result = await recordApprovalRequest(tx, stored, {
            clock: h.clock,
            enqueueAudit: createEnqueueRequestAudit(env),
          });
          return { ...result, stored };
        }),
      );
    if (state === 'duplicate') {
      // Run the same regression on both sides of the evidence migration. Legacy
      // requests can have two reviewers at one ordinal. New writes must fail
      // atomically, even though only one of the roles matches the caller.
      const [schema] = await runWithContext(buyer, () =>
        prisma.transaction(
          (tx) =>
            tx.$queryRaw<{ evidence: boolean }[]>`
            SELECT to_regclass('public.purchase_order_approval_decision') IS NOT NULL AS evidence`,
        ),
      );
      expect(schema).toBeDefined();
      if (schema!.evidence) {
        await expect(write()).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
          message: 'Could not store purchase order approval',
        });
        const requests = await runWithContext(buyer, () =>
          prisma.transaction(
            (tx) =>
              tx.$queryRaw`SELECT id FROM purchase_order_approval_request
               WHERE organization_id = ${organizationId} AND rfq_id = ${rfqId}`,
          ),
        );
        expect(requests).toEqual([]);
        await expect(h.events(organizationId, 'PURCHASE_ORDER_APPROVAL_ACTION')).resolves.toEqual(
          [],
        );
        return;
      }
    }
    const { approvalId, stored } = await write();
    const memberships = h.api.get(OpeningMemberships);
    const reader = createApproverInboxReader({
      access: h.api.get(ProcurementAccess),
      memberships,
      env,
      prisma,
      clock: h.clock,
      keys,
    });
    const detail = () => reader.detail(approvalId);
    const denied = 'PURCHASE_ORDER_APPROVAL_DENIED';
    const privateValues = [
      organizationId,
      approvalId,
      rfqId,
      quotationId,
      bidder,
      unitPriceMinor,
      stored.terms.amountMinor,
      stored.terms.matrixDigest,
      requester.userId,
      'پاسخ محرمانه',
    ];
    const expected = new Map<string, object[]>();
    async function refused(
      ctx: RequestContext,
      read: () => Promise<unknown>,
      refusalCode: 'NOT_FOUND' | 'FORBIDDEN' | 'UPSTREAM_UNAVAILABLE',
      status: number,
    ): Promise<void> {
      const result = runWithContext(ctx, read);
      await expect(result).rejects.toMatchObject({
        status,
        code: status === 404 ? 'NOT_FOUND' : refusalCode,
      });
      const failure: unknown = await result.catch((error: unknown) => error);
      expectNotDisclosed(failure, privateValues);
      const scope = ctx.organizationId!;
      const entries = expected.get(scope) ?? [];
      entries.push({
        action: 'INBOX',
        organizationId: scope,
        actorId: ctx.userId,
        requestId: ctx.requestId,
        correlationId: ctx.correlationId,
        refusalCode,
      });
      expected.set(scope, entries);
      const events = await h.events(scope, denied);
      expectNotDisclosed(events, privateValues);
      expect(events).toStrictEqual(entries);
    }

    await expect(h.events(reviewer.organizationId, denied)).resolves.toEqual([]);
    if (state === 'duplicate') {
      await refused(context(), detail, 'NOT_FOUND', 404);
      await expect(runWithContext(context(), reader.list)).resolves.toStrictEqual({
        items: [],
        nextCursor: null,
      });
      return;
    }
    if (state === 'withdrawn') {
      // A pending row alone cannot authorize an open or withdrawn quotation.
      await refused(context(), detail, 'NOT_FOUND', 404);
      await refused(context(), reader.list, 'NOT_FOUND', 404);
      await http(h.api.app.getHttpServer())
        .post('/v1/rfqs/' + rfqId + '/quotations/mine/withdraw')
        .set('authorization', 'Bearer ' + actor(bidder, ['SUPPLIER']))
        .set('idempotency-key', key())
        .send({ expectedRevision: revision })
        .expect(200);
      await refused(context(), detail, 'NOT_FOUND', 404);
      await expect(runWithContext(context(), reader.list)).resolves.toStrictEqual({
        items: [],
        nextCursor: null,
      });

      await expect(h.events(organizationId, denied)).resolves.toEqual([]);
      await expect(h.events(bidder, denied)).resolves.toEqual([]);
      return;
    }
    const item = { approvalId, currentStepOrder: 2, terms: stored.terms };
    await expect(runWithContext(context(), detail)).resolves.toStrictEqual(item);
    await expect(runWithContext(context(), reader.list)).resolves.toStrictEqual({
      items: [item],
      nextCursor: null,
    });

    if (state === 'advanced') {
      const former = { ...context(), ...firstReviewer };
      await runWithContext(former, () =>
        prisma.transaction(async (tx) => {
          const decidedAt = (await h.clock.now(tx)).toISOString();
          const authorityOrganizationId = reviewer.organizationId;
          const stepOrder = item.currentStepOrder;
          const decision = 'APPROVED' as const;
          const changed = await createRecordApprovalDecision()(
            tx,
            {
              organizationId,
              rfqId,
              id: approvalId,
              currentStepOrder: stepOrder,
              authorityOrganizationId,
              roles: reviewer.roles,
              actor: firstReviewer,
            },
            {
              status: 'PENDING',
              currentStepOrder: 4,
              step: { stepOrder, actor: firstReviewer, decision, reason: null, decidedAt },
            },
          );
          expect(changed).toBe(1);
          await createEnqueueDecisionAudit(env)(tx, {
            organizationId,
            rfqId,
            approvalId,
            authorityOrganizationId,
            stepOrder,
            decision,
            actorId: firstReviewer.userId,
            decidedAt,
            requestId: former.requestId,
            correlationId: former.correlationId,
          });
        }),
      );
      await refused({ ...context(), ...firstReviewer }, detail, 'NOT_FOUND', 404);
      await expect(
        runWithContext({ ...context(), ...firstReviewer }, reader.list),
      ).resolves.toStrictEqual({
        items: [],
        nextCursor: null,
      });
      await refused(context({ ...reviewer, roles: [laterRole] }), detail, 'NOT_FOUND', 404);
      const next = (): RequestContext => context({ ...foreign, roles: [laterRole] });
      await refused({ ...next(), ...firstReviewer }, detail, 'FORBIDDEN', 404);
      const advanced = { ...item, currentStepOrder: 4 };
      await expect(runWithContext(next(), detail)).resolves.toStrictEqual(advanced);
      await expect(runWithContext(next(), reader.list)).resolves.toStrictEqual({
        items: [advanced],
        nextCursor: null,
      });
      return;
    }

    await refused(context(), () => reader.detail('POA_' + ulid()), 'NOT_FOUND', 404);
    for (const outsider of [{ ...reviewer, roles: [laterRole] }, foreign]) {
      await refused(context(outsider), detail, 'NOT_FOUND', 404);
      await expect(runWithContext(context(outsider), reader.list)).resolves.toStrictEqual({
        items: [],
        nextCursor: null,
      });
    }

    const read = jest.spyOn(memberships, 'read');
    const instant = await h.clock.now(prisma.client);
    const conflict = {
      asOf: instant.toISOString(),
      memberships: [reviewer, { organizationId: bidder, roles: [] }],
    };
    read.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict);
    await refused(context(), detail, 'FORBIDDEN', 404);
    await refused(context(), reader.list, 'FORBIDDEN', 403);
    const stale = {
      asOf: new Date(
        instant.getTime() - env.PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS - 1,
      ).toISOString(),
      memberships: [reviewer],
    };
    read.mockResolvedValueOnce(stale).mockResolvedValueOnce(stale);
    await refused(context(), detail, 'UPSTREAM_UNAVAILABLE', 503);
    await refused(context(), reader.list, 'UPSTREAM_UNAVAILABLE', 503);
    read.mockRejectedValueOnce(new Error(unitPriceMinor));
    await refused(context(), reader.list, 'UPSTREAM_UNAVAILABLE', 503);
    read.mockRestore();
    await expect(h.events(organizationId, denied)).resolves.toEqual([]);
    await expect(h.events(bidder, denied)).resolves.toEqual([]);
  }
});
