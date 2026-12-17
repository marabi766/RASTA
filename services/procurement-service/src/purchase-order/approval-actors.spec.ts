import { getContext, runWithContext, type RequestContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { WORKFLOW, type PolicySnapshot } from '../policy/policy.state-machine';
import { prepareApprovalActor } from './approval-actors';

type Check = Awaited<ReturnType<typeof prepareApprovalActor>>;
type Round = Parameters<Check>[0];
const env = {
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30000,
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 5000,
  PROCUREMENT_COI_RULES: ['SELECTOR_NOT_EVALUATOR'],
} as unknown as ProcurementEnv;
const access = new ProcurementAccess(env);
const now = new Date('2031-02-02T12:00:00Z');
const buyer = 'ORG-BUYER';
const authority = 'ORG-UNION';
const supplier = 'ORG-WINNER';
const role = 'UNION_ADMIN';
const grant = { organizationId: authority, roles: [role] };
const context: RequestContext = {
  requestId: 'original',
  correlationId: 'corr',
  startedAt: 0,
  authType: 'USER',
  platformUserId: true,
  organizationIds: [authority],
  ...grant,
};
const identity = (id: string): { userId: string; issuer: string; subject: string } => ({
  userId: 'user-' + id,
  issuer: 'realm',
  subject: 'sub-' + id,
});
const first = identity('first');
const second = identity('second');
const requester = identity('requester');
const amountMinor = '9007199254740992';
const policy: PolicySnapshot = Object.freeze({
  organizationId: buyer,
  workflowKey: WORKFLOW,
  policyVersion: 3,
  hierarchyVersion: 2,
  policyId: 'POP_' + '1'.repeat(26),
  steps: Object.freeze(
    [1, 2, 3].map((stepOrder) =>
      Object.freeze({
        stepOrder,
        role,
        authorityOrganizationId: authority,
        label: 'بررسی سفارش',
        minAmountMinor: amountMinor,
        maxAmountMinor: '9007199254740993',
      }),
    ),
  ),
});
const pending: Round = {
  policy,
  requester,
  currentStepOrder: 1,
  previous: [],
  terms: { organizationId: buyer, supplierOrganizationId: supplier, amountMinor },
  bidderOrganizationIds: [supplier, 'ORG-WITHDRAWN'],
  selectorConflict: false,
};

function check(
  person: Partial<RequestContext>,
  round: Round = pending,
  memberships = [grant],
  asOf = now.toISOString(),
): Promise<ReturnType<Check>> {
  return runWithContext({ ...context, ...person }, async () => {
    const read = jest.fn().mockResolvedValue({ memberships, asOf });
    const authorize = await prepareApprovalActor(access, { read }, env);
    expect(read).toHaveBeenCalledWith(person.userId);
    return authorize(round, now);
  });
}

describe('purchase order approval actors (ADR-070 §6)', () => {
  const prior = { stepOrder: 1, decision: 'APPROVED' as const, actor: first };
  const next = { ...pending, currentStepOrder: 2, previous: [prior] };

  it('accepts distinct people in successive identical grants and returns only step evidence', async () => {
    let previous: Round['previous'] = [];
    for (const [index, actor] of [first, second, identity('third')].entries()) {
      const currentStepOrder = index + 1;
      const evidence = await check(actor, { ...pending, currentStepOrder, previous });
      expect(evidence).toStrictEqual({ stepOrder: currentStepOrder, actor });
      previous = [...previous, { ...evidence, decision: 'APPROVED' }];
    }
    await expect(check(identity('fourth'), { ...pending, previous })).rejects.toMatchObject({
      status: 409,
    });
  });

  it('rejects requester, same subject, cross-claim aliases and reuse beyond adjacent steps', async () => {
    for (const person of [
      requester,
      first,
      { ...second, subject: first.subject },
      { ...second, userId: first.subject },
    ])
      await expect(check(person, next)).rejects.toMatchObject({ status: 403 });
    const last = {
      ...pending,
      currentStepOrder: 3,
      previous: [prior, { ...prior, stepOrder: 2, actor: second }],
    };
    await expect(check(first, last)).rejects.toMatchObject({ status: 403 });
    await expect(
      check(identity('third'), { ...last, previous: [prior, { ...prior, stepOrder: 2 }] }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('fails closed on unknown identity or an incomplete history', async () => {
    await expect(check({ ...second, issuer: 'other' }, next)).rejects.toMatchObject({
      code: 'ACTOR_IDENTITY_UNKNOWN',
    });
    await expect(check(second, { ...next, previous: [] })).rejects.toMatchObject({ status: 409 });
    await expect(
      check(second, { ...next, previous: [{ ...prior, stepOrder: 2 }] }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('requires both grants in the exact authority organization and the matching policy owner', async () => {
    const other = { ...grant, organizationId: buyer };
    const revoked = { ...grant, roles: ['PROCUREMENT_USER'] };
    for (const live of [[], [other], [revoked, other]])
      await expect(check(first, pending, live)).rejects.toMatchObject({ status: 404 });
    for (const token of [other, revoked])
      await expect(check({ ...first, ...token }, pending, [grant, other])).rejects.toMatchObject({
        status: 404,
      });
    await expect(
      check(first, { ...pending, policy: { ...policy, organizationId: authority } }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it.each(['AUDITOR', 'SYSTEM_ADMIN', 'SUPPLIER'])(
    'hides the request from mixed %s grants',
    async (prohibited) => {
      const mixed = { ...grant, roles: [role, prohibited] };
      await expect(check({ ...first, ...mixed })).rejects.toMatchObject({ status: 404 });
      await expect(check(first, pending, [mixed])).rejects.toMatchObject({ status: 404 });
    },
  );

  it('rejects service tokens and unbound identities', async () => {
    await expect(check({ ...first, authType: 'SERVICE' })).rejects.toMatchObject({ status: 404 });
    await expect(check({ ...first, platformUserId: false })).rejects.toMatchObject({ status: 403 });
  });

  it('does not transfer a live grant to a different request', async () => {
    await runWithContext({ ...context, ...first }, async () => {
      const read = jest.fn().mockResolvedValue({ memberships: [grant], asOf: now.toISOString() });
      const authorize = await prepareApprovalActor(access, { read }, env);
      runWithContext({ ...getContext(), requestId: 'another', ...second }, () => {
        expect(() => authorize(pending, now)).toThrow(expect.objectContaining({ status: 404 }));
      });
    });
  });

  it.each([-30001, 5001])('rejects live evidence offset by %i ms at lock time', async (offset) => {
    await expect(
      check(first, pending, [grant], new Date(now.getTime() + offset).toISOString()),
    ).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
  });

  it('checks both membership sources against every bidder and the configured evaluator conflict', async () => {
    const conflict = { status: 403, details: [{ code: 'CONFLICT_OF_INTEREST' }] };
    await expect(check({ ...first, organizationIds: [authority, supplier] })).rejects.toMatchObject(
      conflict,
    );
    await expect(
      check(first, pending, [grant, { organizationId: 'ORG-WITHDRAWN', roles: [] }]),
    ).rejects.toMatchObject(conflict);
    await expect(check(first, { ...pending, selectorConflict: true })).rejects.toMatchObject(
      conflict,
    );
  });

  it.each(['0', '1.1', '9223372036854775808'])(
    'refuses invalid totals even for unbounded steps (%s)',
    async (total) => {
      const steps: PolicySnapshot['steps'] = [
        { stepOrder: 1, authorityOrganizationId: authority, role, label: 'تصویب' },
      ];
      await expect(
        check(first, {
          ...pending,
          terms: { ...pending.terms, amountMinor: total },
          policy: { ...policy, steps },
        }),
      ).rejects.toMatchObject({ status: 409 });
    },
  );

  it('applies exact inclusive lower and exclusive upper bounds without renumbering', async () => {
    const steps = policy.steps.map((step) =>
      step.stepOrder === 1 ? { ...step, minAmountMinor: '1', maxAmountMinor: amountMinor } : step,
    );
    const round = { ...pending, policy: { ...policy, steps } };
    await expect(check(first, round)).rejects.toMatchObject({ status: 409 });
    await expect(check(first, { ...round, currentStepOrder: 2 })).resolves.toEqual({
      stepOrder: 2,
      actor: first,
    });
    await expect(
      check(first, { ...pending, terms: { ...pending.terms, amountMinor: '9007199254740993' } }),
    ).rejects.toMatchObject({ status: 409 });
  });
});
