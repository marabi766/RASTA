import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { WORKFLOW, type PolicySnapshot } from '../policy/policy.state-machine';
import { prepareApprovalDecision } from './approval-round';
import { bindApprovalTerms, type VerifiedOpenedBid } from './approval-terms';

type Decide = Awaited<ReturnType<typeof prepareApprovalDecision>>;
type Round = Parameters<Decide>[0];
const env = {
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30000,
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 5000,
  PROCUREMENT_COI_RULES: ['SELECTOR_NOT_EVALUATOR'],
} as unknown as ProcurementEnv;
const access = new ProcurementAccess(env);
const now = new Date('2031-02-02T12:00:00Z');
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
const second = person('second');
const requester = person('requester');
const pending: Round = {
  id: 'approval-sample',
  policy,
  terms: bindApprovalTerms(selection, opened),
  requester,
  status: 'PENDING',
  currentStepOrder: 1,
  previous: [],
  bidderOrganizationIds: [supplier],
  selectorConflict: false,
};
const next: Round = {
  ...pending,
  currentStepOrder: 2,
  previous: [{ stepOrder: 1, actor: first, decision: 'APPROVED' }],
};
const stale = { status: 409, details: [{ code: 'APPROVAL_STALE' }] };

function decide(
  round: Round,
  actor = first,
  input: unknown = { decision: 'GRANT' },
  {
    expected = round.currentStepOrder ?? 1,
    bid = opened,
    chosen = selection,
    organizationId = authority,
  }: {
    expected?: number;
    bid?: VerifiedOpenedBid;
    chosen?: typeof selection;
    organizationId?: string;
  } = {},
): Promise<ReturnType<Decide>> {
  const grant = { organizationId, roles: [step.role] };
  const context: RequestContext = {
    ...grant,
    ...actor,
    organizationIds: [organizationId],
    authType: 'USER',
    platformUserId: true,
    startedAt: 0,
    requestId: 'sample',
    correlationId: 'sample',
  };
  return runWithContext(context, async () => {
    const read = jest.fn().mockResolvedValue({ memberships: [grant], asOf: now.toISOString() });
    const apply = await prepareApprovalDecision(
      { id: pending.id, organizationId: buyer, currentStepOrder: expected },
      input,
      access,
      { read },
      env,
    );
    return apply(round, chosen, bid, now);
  });
}

describe('ADR-070 §6 purchase order approval round', () => {
  it('requires both grants at the exact threshold and returns only decision evidence', async () => {
    const result = await decide(pending);
    expect(result).toStrictEqual({
      status: 'PENDING',
      currentStepOrder: 2,
      step: {
        stepOrder: 1,
        decision: 'APPROVED',
        actor: first,
        decidedAt: now.toISOString(),
        reason: null,
      },
    });
    if (result.status !== 'PENDING') throw new Error('Second step required');
    const round = {
      ...pending,
      currentStepOrder: result.currentStepOrder,
      previous: [result.step],
    };
    const final = await decide(round, second);
    expect(final).toStrictEqual({
      status: 'APPROVED',
      currentStepOrder: null,
      step: {
        stepOrder: 2,
        decision: 'APPROVED',
        actor: second,
        decidedAt: now.toISOString(),
        reason: null,
      },
    });
    await expect(decide({ ...round, ...final }, person('third'))).rejects.toMatchObject(stale);
  });

  it('finishes after one grant one rial below the threshold', async () => {
    const chosen = { ...selection, quantity: 1 };
    const bid = { ...opened, content: { ...opened.content, unitPriceMinor: '9007199254740992' } };
    const round = { ...pending, terms: bindApprovalTerms(chosen, bid) };
    await expect(
      decide(round, first, { decision: 'GRANT' }, { chosen, bid }),
    ).resolves.toMatchObject({
      status: 'APPROVED',
      currentStepOrder: null,
    });
  });

  it('skips an inapplicable middle step and stops at the last applicable one', async () => {
    const below = { ...step, maxAmountMinor: threshold };
    const steps = [
      policy.steps[0],
      { ...below, stepOrder: 2 },
      { ...policy.steps[1], stepOrder: 3 },
      { ...below, stepOrder: 4 },
    ];
    const round = { ...pending, policy: { ...policy, steps } };
    await expect(decide(round)).resolves.toMatchObject({ status: 'PENDING', currentStepOrder: 3 });
    await expect(
      decide({ ...next, policy: round.policy, currentStepOrder: 3 }, second),
    ).resolves.toMatchObject({ status: 'APPROVED', currentStepOrder: null });
  });

  it('preserves the prior grant when the final applicable step rejects after a skip', async () => {
    const round: Round = {
      ...pending,
      policy: {
        ...policy,
        steps: [
          policy.steps[0],
          { ...step, stepOrder: 2, maxAmountMinor: threshold },
          { ...policy.steps[1], stepOrder: 3 },
        ],
      },
    };
    const grant = await decide(round);
    expect(grant).toMatchObject({ status: 'PENDING', currentStepOrder: 3 });
    if (grant.status !== 'PENDING') throw new Error('Final applicable step required');
    const finalRound: Round = {
      ...round,
      currentStepOrder: grant.currentStepOrder,
      previous: [grant.step],
    };
    const expectedGrant = {
      stepOrder: 1,
      decision: 'APPROVED',
      actor: { ...first },
      decidedAt: now.toISOString(),
      reason: null,
    };
    expect(finalRound.previous).toStrictEqual([expectedGrant]);

    const rejection = { decision: 'REJECT', reason: 'رد درخواست' };
    const result = await decide(finalRound, second, rejection);
    const expectedRejection = {
      stepOrder: 3,
      decision: 'REJECTED',
      actor: { ...second },
      decidedAt: now.toISOString(),
      reason: rejection.reason,
    };
    expect(result).toStrictEqual({
      status: 'REJECTED',
      currentStepOrder: null,
      step: expectedRejection,
    });
    if (result.status !== 'REJECTED') throw new Error('Final rejection required');
    expect(finalRound.previous).toStrictEqual([expectedGrant]);

    const rejected: Round = {
      ...finalRound,
      status: result.status,
      currentStepOrder: result.currentStepOrder,
    };
    for (const input of [rejection, { decision: 'GRANT' }]) {
      await expect(decide(rejected, second, input, { expected: 3 })).rejects.toMatchObject(stale);
      expect(rejected).toMatchObject({ status: 'REJECTED', currentStepOrder: null });
      expect(rejected.previous).toStrictEqual([expectedGrant]);
      expect(result.step).toStrictEqual(expectedRejection);
    }
  });

  it.each([pending, next])('makes rejection terminal at step $currentStepOrder', async (round) => {
    const result = await decide(round, second, { decision: 'REJECT', reason: 'رد\r\nدرخواست' });
    expect(result).toMatchObject({
      status: 'REJECTED',
      currentStepOrder: null,
      step: { decision: 'REJECTED', actor: second, reason: 'رد\nدرخواست' },
    });
    await expect(decide({ ...round, ...result }, person('third'))).rejects.toMatchObject(stale);
  });

  it.each(['APPROVED', 'REJECTED', 'STALE', 'CONSUMED'] as const)(
    'refuses a %s round even if its step still matches',
    async (status) => {
      await expect(decide({ ...pending, status })).rejects.toMatchObject(stale);
    },
  );

  it.each(['GRANT', 'REJECT'])(
    'fences stale, skipped and repeated %s decisions',
    async (decision) => {
      const input = { decision };
      await expect(decide(next, second, input, { expected: 1 })).rejects.toMatchObject(stale);
      await expect(decide({ ...next, previous: [] }, second, input)).rejects.toMatchObject(stale);
      await expect(decide(next, first, input)).rejects.toMatchObject({ status: 403 });
      await expect(decide(next, requester, input)).rejects.toMatchObject({ status: 403 });
      const changed = { ...opened, content: { ...opened.content, unitPriceMinor: '1' } };
      await expect(decide(next, second, input, { bid: changed })).rejects.toMatchObject(stale);
      await expect(
        decide(next, second, input, { organizationId: 'ORG-OTHER' }),
      ).rejects.toMatchObject({
        status: 404,
      });
    },
  );

  it('refuses another request or tenant and a conflicted final actor', async () => {
    await expect(decide({ ...next, id: 'other' }, second)).rejects.toMatchObject({ status: 404 });
    const terms = { ...next.terms, organizationId: 'ORG-OTHER' };
    await expect(decide({ ...next, terms }, second)).rejects.toMatchObject({ status: 404 });
    await expect(decide({ ...next, selectorConflict: true }, second)).rejects.toMatchObject({
      status: 403,
    });
  });

  it.each([
    { decision: 'APPROVED' },
    { decision: 'GRANT', actor: first },
    { decision: 'REJECT', reason: 'x'.repeat(501) },
  ])('refuses malformed input', async (input) => {
    await expect(decide(pending, first, input)).rejects.toMatchObject({ status: 400 });
  });
});
