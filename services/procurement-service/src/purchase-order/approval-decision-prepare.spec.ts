import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { WORKFLOW, type PolicySnapshot } from '../policy/policy.state-machine';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { verifyEnvelopes, lockOpeningRows } from '../quotation/opening';
import { QUOTATION_SEALING } from '../quotation/sealing';
import { frozenEvaluation } from '../rfq/evaluation-record';
import { distinctFromSelector } from '../rfq/evaluator-identity';
import type { RfqKeyProvider } from '../rfq/key-provider';
import { confirmsReview, confirmsEvaluation } from '../rfq/opening-proof';
import { inspectEvaluation } from '../rfq/scoring-record';
import { idempotentRequest } from '../shared/idempotency';
import { ApprovalCommand, type ApprovalDependencies } from './approval-command';
import { createPrepareApprovalDecision } from './approval-decision-prepare';
import { bindApprovalTerms, type VerifiedOpenedBid } from './approval-terms';

jest.mock('../quotation/opening', () => ({
  ...jest.requireActual('../quotation/opening'),
  lockOpeningRows: jest.fn(),
  openingSnapshot: jest.fn(),
  verifyEnvelopes: jest.fn(),
}));

jest.mock('../rfq/evaluation-record', () => ({ frozenEvaluation: jest.fn() }));
jest.mock('../rfq/evaluator-identity', () => ({ distinctFromSelector: jest.fn() }));
jest.mock('../rfq/opening-proof', () => ({
  confirmsReview: jest.fn(),
  confirmsEvaluation: jest.fn(),
}));
jest.mock('../rfq/scoring-record', () => ({ inspectEvaluation: jest.fn() }));

const env = {
  SERVICE_VERSION: '1.0.0',
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30000,
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 5000,
  PROCUREMENT_SUPPLIER_STANDING_MAX_AGE_MS: 30000,
  PROCUREMENT_SUPPLIER_STANDING_MAX_FUTURE_MS: 5000,
  PROCUREMENT_COI_RULES: ['SELECTOR_NOT_EVALUATOR'],
} as unknown as ProcurementEnv;
const access = new ProcurementAccess(env);
const now = new Date('2031-02-02T12:00:00Z');
const requestId = '1'.repeat(26);
const correlationId = '2'.repeat(26);
const buyer = 'ORG_' + '1'.repeat(26);
const supplier = 'ORG_' + '2'.repeat(26);
const authority = 'ORG-UNION';
const step = {
  authorityOrganizationId: authority,
  role: 'UNION_ADMIN',
  label: 'تأیید سفارش',
} as const;
const threshold = '9007199254740993';
const policy: PolicySnapshot = {
  organizationId: buyer,
  workflowKey: WORKFLOW,
  policyVersion: 3,
  hierarchyVersion: 2,
  policyId: 'POP_' + '1'.repeat(26),
  steps: [
    { ...step, stepOrder: 1 },
    { ...step, stepOrder: 2, minAmountMinor: threshold },
  ],
};
const identity = {
  organizationId: buyer,
  supplierOrganizationId: supplier,
  rfqId: 'RFQ_' + '3'.repeat(26),
  quotationId: 'QOT_' + '4'.repeat(26),
  revision: 1,
};
const selection = {
  ...identity,
  rfqVersion: 4,
  matrixDigest: 'a'.repeat(64),
  quantity: 3,
  rank: 1,
  tied: false,
  justification: null,
};
const opened: VerifiedOpenedBid = {
  ...identity,
  status: 'SUBMITTED',
  withdrawnAt: null,
  receivedAt: '2031-01-01T00:00:00.000Z',
  content: {
    unitPriceMinor: '3002399751580331',
    answers: [{ criterionCode: 'fit', answer: 'پاسخ محرمانه' }],
  },
};
function person(id: string): { userId: string; issuer: string; subject: string } {
  return { userId: 'user-' + id, issuer: 'realm', subject: 'sub-' + id };
}
const first = person('first');
const requester = person('requester');
const pending = {
  id: 'POA_' + '5'.repeat(26),
  policy,
  terms: bindApprovalTerms(selection, opened),
  requester,
  status: 'PENDING',
  currentStepOrder: 1,
  previous: [],
  bidderOrganizationIds: [supplier],
  selectorConflict: false,
};
const target = {
  id: pending.id,
  organizationId: buyer,
  rfqId: identity.rfqId,
  currentStepOrder: 1,
};
const grant = { decision: 'GRANT' };
const contentCommitment = 'a'.repeat(64);
const bid = {
  ...identity,
  id: identity.quotationId,
  status: 'SUBMITTED',
  withdrawnAt: null,
  contentCommitment,
};
const losing = 'ORG_' + '3'.repeat(26);
const withdrawn = 'ORG_' + '4'.repeat(26);
const bids = [
  bid,
  { ...bid, id: 'QOT_' + '5'.repeat(26), supplierOrganizationId: losing },
  {
    ...bid,
    id: 'QOT_' + '6'.repeat(26),
    supplierOrganizationId: withdrawn,
    status: 'WITHDRAWN',
    withdrawnAt: new Date('2031-01-01T04:00:00Z'),
  },
];
const rfq = {
  issuedAt: new Date('2030-12-31T00:00:00Z'),
  quotationClosingAt: new Date('2031-01-02T00:00:00Z'),
  id: identity.rfqId,
  organizationId: buyer,
  closedAt: new Date('2031-01-02T00:00:00Z'),
  cancelledAt: null,
  updatedAt: new Date('2031-01-04T00:00:00Z'),
  status: 'EVALUATED',
  version: 4,
  totalQuantity: 3,
};
const standing = {
  organizationId: supplier,
  asOf: now.toISOString(),
  goodsSupplyApprovedAt: opened.receivedAt,
  contractingApprovedAt: null,
  suspensions: [],
};

const genesis = QUOTATION_SEALING.genesisReceipt(rfq.id);
let head = genesis;
const links = bids.map(({ id: quotationId, revision, contentCommitment }, index) => {
  const previousReceipt = head;
  const ciphertextSha256 = 'c'.repeat(64);
  const receivedAt = opened.receivedAt;
  const receipt = QUOTATION_SEALING.nextReceipt(rfq.id, previousReceipt, {
    entryId: quotationId,
    revision,
    receivedAt: new Date(receivedAt),
    ciphertextSha256,
    contentCommitment,
  });
  head = receipt;
  return {
    seq: index + 1,
    quotationId,
    revision,
    receivedAt,
    ciphertextSha256,
    contentCommitment,
    previousReceipt,
    receipt,
  };
});
const audit = { rfqId: rfq.id, genesis, head, links };
const local = links.map((link) => ({
  ...link,
  organizationId: buyer,
  rfqId: rfq.id,
  receivedAt: new Date(link.receivedAt),
}));
const receipt = links[0].receipt;
const request = {
  ...pending,
  steps: policy.steps,
  quotationId: identity.quotationId,
  contentCommitment,
  receipt,
};
const frozen = {
  openedAt: '2031-01-03T00:00:00Z',
  matrixDigest: selection.matrixDigest,
  evidenceDigest: 'e'.repeat(64),
  rows: [{ quotationId: identity.quotationId, rank: 1, tied: false }],
};
const inspection = {
  matrix: { rows: frozen.rows, ready: true },
  evidenceDigest: frozen.evidenceDigest,
  selectorConflict: false,
};
const context: RequestContext = {
  ...first,
  organizationId: authority,
  organizationIds: [authority],
  roles: [step.role],
  authType: 'USER',
  platformUserId: true,
  startedAt: 0,
  requestId,
  correlationId,
};

class Harness {
  readonly lookup = jest.fn().mockResolvedValue([request]);
  readonly lockRequest = jest.fn().mockResolvedValue([request]);
  readonly readOrder = jest.fn().mockResolvedValue([{ evaluatedAt: rfq.updatedAt }]);
  readonly readPrevious = jest.fn().mockResolvedValue([]);
  readonly query = jest
    .fn()
    .mockImplementationOnce(this.lockRequest)
    .mockImplementation(this.readPrevious);
  readonly findMany = jest.fn().mockResolvedValue(bids);
  readonly receipts = jest.fn().mockResolvedValue(local);
  readonly tx = {
    quotationReceipt: { findMany: this.receipts },
    $queryRaw: this.query,
    quotation: { findMany: this.findMany },
  } as unknown as ExtendedPrismaClient;
  readonly transaction = jest.fn(async (work) => work(this.tx));
  readonly lockRfq = jest.fn().mockResolvedValue(rfq);
  readonly fetchChain = jest.fn().mockResolvedValue(audit);
  readonly fetchStanding = jest.fn().mockResolvedValue(standing);
  readonly read = jest.fn().mockResolvedValue({
    memberships: [{ organizationId: authority, roles: [step.role] }],
    asOf: now.toISOString(),
  });
  readonly record = jest.fn().mockResolvedValue(1);
  readonly complete = jest.fn(async (_tx, result) => result);
  readonly enqueueAudit = jest.fn().mockResolvedValue(undefined);
  readonly auditRefusal = jest.fn().mockResolvedValue(undefined);
  readonly deps = {
    access,
    env,
    clock: { now: async () => now },
    memberships: { read: this.read },
  };
  readonly prepare = createPrepareApprovalDecision({
    ...this.deps,
    prisma: { client: { $queryRaw: this.lookup } as unknown as ExtendedPrismaClient },
    repository: { lockRfq: this.lockRfq },
    keys: {} as RfqKeyProvider,
    evidence: { fetchChain: this.fetchChain },
    standing: { fetchStanding: this.fetchStanding },
  });
  replay: 'APPROVED' | 'REJECTED' | undefined;
  readonly executeStore = jest.fn(async (_endpoint, _request, _body, _status, work, options) => ({
    result: this.replay
      ? await options.project(
          { approvalId: target.id, stepOrder: 1, decision: this.replay },
          target.id,
        )
      : await work({ hold: jest.fn(), complete: this.complete }),
  }));
  readonly issue = jest.fn();
  readonly command = new ApprovalCommand({
    ...this.deps,
    prepare: this.prepare,
    prisma: { transaction: this.transaction },
    store: { execute: this.executeStore } as unknown as ApprovalDependencies['store'],
    issue: this.issue,
    record: this.record,
    enqueueAudit: this.enqueueAudit,
    auditRefusal: this.auditRefusal,
  });
  execute(
    caller = context,
    currentStepOrder = 1,
    input = grant,
  ): ReturnType<ApprovalCommand['execute']> {
    return runWithContext(caller, () =>
      this.command.execute(
        { ...target, currentStepOrder },
        input,
        idempotentRequest({ 'idempotency-key': 'sample-key' }),
      ),
    );
  }
  async denied(status: number, caller = context, currentStepOrder = 1): Promise<void> {
    await expect(this.execute(caller, currentStepOrder)).rejects.toMatchObject({ status });
    expect(this.issue).not.toHaveBeenCalled();
    expect(this.record).not.toHaveBeenCalled();
    expect(this.enqueueAudit).not.toHaveBeenCalled();
    expect(this.complete).not.toHaveBeenCalled();
    expect(this.auditRefusal).toHaveBeenCalledTimes(1);
  }
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(confirmsReview).mockResolvedValue(true);
  jest.mocked(confirmsEvaluation).mockResolvedValue(true);
  jest.mocked(distinctFromSelector).mockReturnValue(true);
  jest
    .mocked(frozenEvaluation)
    .mockResolvedValue(frozen as unknown as Awaited<ReturnType<typeof frozenEvaluation>>);
  jest
    .mocked(inspectEvaluation)
    .mockResolvedValue(inspection as unknown as Awaited<ReturnType<typeof inspectEvaluation>>);
  jest.mocked(verifyEnvelopes).mockImplementation((_keys, _rfq, _rows, _audit, items) => {
    items?.push(opened);
  });
});

describe('approval decision evidence', () => {
  const prior = {
    stepOrder: 1,
    authorityOrganizationId: authority,
    role: step.role,
    actor: person('earlier'),
    decision: 'APPROVED',
  };
  const { policyId, policyVersion, ...policyBody } = policy;
  function finalStep(
    pin: { policyId?: unknown; policyVersion?: unknown } = { policyId, policyVersion },
  ): Harness {
    const h = new Harness();
    const last = { ...policy.steps[1], stepOrder: 3 };
    const skipped = { ...step, stepOrder: 2, maxAmountMinor: threshold };
    const advanced = {
      ...request,
      policy: { ...policyBody, ...pin, steps: [policy.steps[0], skipped, last] },
      steps: [policy.steps[0], last],
      currentStepOrder: 3,
    };
    h.lookup.mockResolvedValue([advanced]);
    h.lockRequest.mockResolvedValue([advanced]);
    h.readPrevious.mockResolvedValue([prior]);
    return h;
  }
  it('uses only earlier decisions for the locked buyer, RFQ and request across a threshold gap', async () => {
    const h = finalStep();
    await expect(h.execute(context, 3)).resolves.toEqual({
      approvalId: target.id,
      stepOrder: 3,
      decision: 'APPROVED',
    });
    const query = h.readPrevious.mock.calls[0][0];
    expect(query.values).toEqual([buyer, identity.rfqId, target.id, 3]);
    expect(query.sql.replace(/\s+/gu, ' ')).toContain(
      'WHERE organization_id = ? AND rfq_id = ? AND approval_id = ? AND step_order < ? ORDER BY step_order',
    );
    expect(query.sql).not.toMatch(/reason|terms|amount/iu);
    expect(h.record.mock.calls[0][2]).toMatchObject({ status: 'APPROVED', currentStepOrder: null });
    expect(h.issue).toHaveBeenCalledTimes(1);
    expect(h.issue.mock.calls[0][2].round.policy).toMatchObject({ policyId, policyVersion });
  });
  it.each([
    ['missing ID', { policyVersion }],
    ['missing version', { policyId }],
    ['wrong ID prefix', { policyId: target.id, policyVersion }],
    ['malformed ID', { policyId: 'POP_invalid', policyVersion }],
    ['zero version', { policyId, policyVersion: 0 }],
    ['fractional version', { policyId, policyVersion: 1.5 }],
    ['oversized version', { policyId, policyVersion: 2_147_483_648 }],
    ['string version', { policyId, policyVersion: String(policyVersion) }],
  ] as const)('blocks a stored policy with %s before the final decision', async (_label, pin) => {
    const h = finalStep(pin);
    await h.denied(409, context, 3);
    expect(h.auditRefusal).toHaveBeenCalledWith(target.id, 'CONFLICT');
    expect(h.fetchChain).not.toHaveBeenCalled();
    expect(h.fetchStanding).not.toHaveBeenCalled();
    expect(verifyEnvelopes).not.toHaveBeenCalled();
  });
  it.each([
    ['invalid', 0, 409],
    ['changed', policyVersion + 1, 404],
  ] as const)('rejects %s policy versions under lock', async (_, version, status) => {
    const h = new Harness();
    const locked = { ...request, policy: { ...policy, policyVersion: version } };
    h.lockRequest.mockResolvedValue([locked]);
    await h.denied(status);
    expect(h.lockRequest).toHaveBeenCalledTimes(1);
    expect(verifyEnvelopes).not.toHaveBeenCalled();
  });
  it.each([
    ['missing', []],
    ['duplicate', [prior, prior]],
    ['skipped', [{ ...prior, stepOrder: 2 }]],
    ['foreign authority', [{ ...prior, authorityOrganizationId: buyer }]],
    ['wrong role', [{ ...prior, role: 'SUPPLIER' }]],
    ['rejection', [{ ...prior, decision: 'REJECTED' }]],
    ['incomplete identity', [{ ...prior, actor: { ...prior.actor, subject: ' ' } }]],
  ] as const)('blocks %s history before decryption', async (_label, rows) => {
    const h = finalStep();
    h.readPrevious.mockResolvedValue(rows);
    await h.denied(422, context, 3);
    expect(verifyEnvelopes).not.toHaveBeenCalled();
  });
  it('checks the earlier approver against the current actor before decryption', async () => {
    const h = finalStep();
    h.readPrevious.mockResolvedValue([{ ...prior, actor: first }]);
    await h.denied(403, context, 3);
    expect(verifyEnvelopes).not.toHaveBeenCalled();
  });
  it('conceals history read errors and stops before decryption', async () => {
    const h = finalStep();
    h.readPrevious.mockRejectedValue(new Error('private decision reason'));
    await expect(h.execute(context, 3)).rejects.toThrow(
      'Could not read purchase order approval history',
    );
    expect(verifyEnvelopes).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });
  it('fetches proofs before taking scoped RFQ, request and opening locks, then records only the verified step', async () => {
    const h = new Harness();
    const result = await h.execute();
    expect(result).toEqual({ approvalId: target.id, stepOrder: 1, decision: 'APPROVED' });
    expect(h.fetchChain).toHaveBeenCalledWith(buyer, identity.rfqId);
    expect(h.fetchStanding).toHaveBeenCalledWith(supplier);
    expect(h.lockRfq).toHaveBeenCalledWith(h.tx, buyer, identity.rfqId);
    const order = [
      h.lookup,
      h.fetchChain,
      h.fetchStanding,
      h.transaction,
      h.lockRfq,
      h.lockRequest,
      jest.mocked(lockOpeningRows),
      jest.mocked(verifyEnvelopes),
      h.record,
      h.enqueueAudit,
      h.complete,
    ].map((fn) => fn.mock.invocationCallOrder[0]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(Math.max(...h.read.mock.invocationCallOrder)).toBeLessThan(
      h.transaction.mock.invocationCallOrder[0],
    );
    expect(h.readPrevious).not.toHaveBeenCalled();
    for (const query of [h.lookup, h.lockRequest]) {
      expect(query).toHaveBeenCalledTimes(1);
      const sql = query.mock.calls[0][0];
      expect(sql.sql).not.toMatch(/\bpurchase_order\b/i);
      expect(sql.values).toEqual([buyer, identity.rfqId, target.id, 1, authority, [step.role]]);
      expect(sql.sql.includes('FOR UPDATE OF r')).toBe(query === h.lockRequest);
    }
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: buyer, rfqId: identity.rfqId } }),
    );
    expect(verifyEnvelopes).toHaveBeenCalledWith(
      expect.anything(),
      rfq,
      [bid],
      audit,
      expect.anything(),
    );
    expect(h.record).toHaveBeenCalledTimes(1);
    expect(h.complete).toHaveBeenCalledWith(h.tx, result, target.id);
  });
  it('rejects a changed quotation under lock', async () => {
    const h = new Harness();
    h.findMany.mockResolvedValue([{ ...bid, revision: 2 }]);
    await h.denied(422);
    expect(verifyEnvelopes).not.toHaveBeenCalled();
  });
  it('rejects changed price despite an unchanged selection', async () => {
    jest.mocked(verifyEnvelopes).mockImplementation((_keys, _rfq, _rows, _audit, items) => {
      items?.push({
        ...opened,
        content: { ...opened.content, unitPriceMinor: '3002399751580332' },
      });
    });
    await new Harness().denied(409);
  });
  it('denies a different authority before contacting the proof sources', async () => {
    const h = new Harness();
    await h.denied(404, { ...context, organizationId: buyer, organizationIds: [buyer] });
    expect(h.lookup).not.toHaveBeenCalled();
    expect(h.fetchChain).not.toHaveBeenCalled();
  });
  it.each([supplier, losing, withdrawn])(
    'prevents a bidder member from opening even when the affiliation is only live (%s)',
    async (organizationId) => {
      const h = new Harness();
      h.read.mockResolvedValue({
        memberships: [
          { organizationId: authority, roles: [step.role] },
          { organizationId, roles: [] },
        ],
        asOf: now.toISOString(),
      });
      await h.denied(403);
      expect(verifyEnvelopes).not.toHaveBeenCalled();
    },
  );
  it('rejects a stale live grant before the authority-scoped lookup', async () => {
    const h = new Harness();
    h.read.mockResolvedValue({
      memberships: [{ organizationId: authority, roles: [step.role] }],
      asOf: opened.receivedAt,
    });
    await h.denied(503);
    expect(h.lookup).not.toHaveBeenCalled();
  });
  it('denies terms from a different buyer before fetching evidence', async () => {
    const h = new Harness();
    h.lookup.mockResolvedValue([
      { ...request, terms: { ...request.terms, organizationId: losing } },
    ]);
    await h.denied(404);
    expect(h.fetchChain).not.toHaveBeenCalled();
  });
  it('rejects receipt substitution between observation and request lock', async () => {
    const h = new Harness();
    h.lockRequest.mockResolvedValue([{ ...request, receipt: 'e'.repeat(64) }]);
    await h.denied(404);
    expect(lockOpeningRows).not.toHaveBeenCalled();
  });
  it('requires the complete local chain including withdrawn quotations', async () => {
    const h = new Harness();
    h.receipts.mockResolvedValue(local.slice(0, 2));
    await h.denied(422);
    expect(verifyEnvelopes).not.toHaveBeenCalled();
  });
  it.each([
    [{ asOf: opened.receivedAt }, 503],
    [{ goodsSupplyApprovedAt: null }, 422],
    [
      { suspensions: [{ suspensionId: 's1', suspendedAt: opened.receivedAt, reinstatedAt: null }] },
      422,
    ],
  ] as const)('rejects invalid supplier proof %j', async (change, status) => {
    const h = new Harness();
    h.fetchStanding.mockResolvedValue({ ...standing, ...change });
    await h.denied(status);
    expect(verifyEnvelopes).not.toHaveBeenCalled();
  });
  it('rejects an evaluator conflict before opening', async () => {
    jest.mocked(distinctFromSelector).mockReturnValue(false);
    await new Harness().denied(403);
    expect(verifyEnvelopes).not.toHaveBeenCalled();
  });
  it('rejects changed scoring evidence before opening', async () => {
    jest
      .mocked(inspectEvaluation)
      .mockResolvedValue({ ...inspection, evidenceDigest: 'f'.repeat(64) } as unknown as Awaited<
        ReturnType<typeof inspectEvaluation>
      >);
    await new Harness().denied(422);
    expect(verifyEnvelopes).not.toHaveBeenCalled();
  });
  it('requires the signed review before opening', async () => {
    jest.mocked(confirmsReview).mockResolvedValue(false);
    await new Harness().denied(422);
    expect(verifyEnvelopes).not.toHaveBeenCalled();
  });
  it('blocks a fresh decision for an advanced round', async () => {
    const h = new Harness();
    h.lockRequest.mockResolvedValue([{ ...request, currentStepOrder: 2 }]);
    await h.denied(409);
  });
  it('rejects a competing grant after a pending observation loses the RFQ lock race', async () => {
    const h = new Harness();
    h.lockRequest.mockResolvedValue([{ ...request, status: 'CONSUMED', currentStepOrder: null }]);
    h.query.mockImplementationOnce(h.readOrder);
    h.lockRfq.mockResolvedValue({
      ...rfq,
      status: 'AWARDED',
      version: rfq.version + 1,
      updatedAt: now,
    });
    await h.denied(409);
    expect(h.readOrder).toHaveBeenCalledTimes(1);
  });

  function consumedReplay(): Harness {
    const h = new Harness();
    h.replay = 'APPROVED';
    const consumed = {
      ...request,
      status: 'CONSUMED',
      currentStepOrder: null,
    };
    h.lookup.mockResolvedValueOnce([consumed]).mockImplementationOnce(h.readOrder);
    h.lockRequest.mockResolvedValue([consumed]);
    h.query.mockImplementationOnce(h.readOrder);
    h.lockRfq.mockResolvedValue({
      ...rfq,
      status: 'AWARDED',
      version: rfq.version + 1,
      updatedAt: now,
    });
    return h;
  }

  it('revalidates the signed evaluation at its original time after award without reissuing', async () => {
    const h = consumedReplay();
    await expect(h.execute()).resolves.toMatchObject({ decision: 'APPROVED' });
    expect(h.readOrder).toHaveBeenCalledTimes(2);
    for (const [sql] of h.readOrder.mock.calls) {
      expect(sql.sql).toContain('FROM purchase_order po');
      expect(sql.values).toEqual([
        buyer,
        identity.rfqId,
        target.id,
        identity.quotationId,
        supplier,
        pending.terms.amountMinor,
      ]);
    }
    expect(frozenEvaluation).toHaveBeenCalledWith(h.tx, expect.anything(), rfq);
    expect(h.issue).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', []],
    ['ambiguous', [{ evaluatedAt: rfq.updatedAt }, { evaluatedAt: rfq.updatedAt }]],
    ['invalid', [{ evaluatedAt: null }]],
  ] as const)('refuses a consumed replay with %s locked order evidence', async (_, rows) => {
    const h = consumedReplay();
    h.readOrder.mockResolvedValueOnce([{ evaluatedAt: rfq.updatedAt }]).mockResolvedValueOnce(rows);
    await h.denied(404);
    expect(verifyEnvelopes).not.toHaveBeenCalled();
  });

  it('rechecks a rejected first step without reading an order or writing a second decision', async () => {
    const h = new Harness();
    h.replay = 'REJECTED';
    const rejected = { ...request, status: 'REJECTED', currentStepOrder: null };
    h.lookup.mockResolvedValue([rejected]);
    h.lockRequest.mockResolvedValue([rejected]);
    await expect(h.execute(context, 1, { decision: 'REJECT' })).resolves.toEqual({
      approvalId: target.id,
      stepOrder: 1,
      decision: 'REJECTED',
    });
    expect(h.lookup).toHaveBeenCalledTimes(1);
    expect(h.query).toHaveBeenCalledTimes(1);
    expect(verifyEnvelopes).toHaveBeenCalledTimes(1);
    expect(h.record).not.toHaveBeenCalled();
    expect(h.issue).not.toHaveBeenCalled();
    expect(h.enqueueAudit).not.toHaveBeenCalled();
  });

  it('rechecks the original step for a replay after advancement without writing again', async () => {
    const h = new Harness();
    h.replay = 'APPROVED';
    h.lockRequest.mockResolvedValue([{ ...request, currentStepOrder: 2 }]);
    await expect(h.execute()).resolves.toEqual({
      approvalId: target.id,
      stepOrder: 1,
      decision: 'APPROVED',
    });
    expect(verifyEnvelopes).toHaveBeenCalledTimes(1);
    expect(h.record).not.toHaveBeenCalled();
    expect(h.enqueueAudit).not.toHaveBeenCalled();
    expect(h.complete).not.toHaveBeenCalled();
  });
});
