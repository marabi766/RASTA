import 'reflect-metadata';
import { RastaError, runWithContext } from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { WORKFLOW, type PolicySnapshot } from '../policy/policy.state-machine';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { IdempotencyStore } from '../shared/idempotency';
import { ApprovalCommand, type ApprovalDependencies } from './approval-command';
import { ApprovalDecisionController } from './approval-decision.controller';
import {
  createResolveApprovalDecisionTarget,
  type ReadApprovalDecisionObservations,
} from './approval-decision-target';
import type { prepareApprovalDecision } from './approval-round';
import { bindApprovalTerms, type VerifiedOpenedBid } from './approval-terms';

const profile = { provinceId: 'test', modules: ['procurement', 'rfq'] };
type Decide = Awaited<ReturnType<typeof prepareApprovalDecision>>;
type Round = Parameters<Decide>[0];
const env = {
  SERVICE_VERSION: '1.0.0',
  RASTA_PROVINCE_PROFILE: profile,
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
const pending: Round = {
  id: 'POA_' + '5'.repeat(26),
  policy,
  terms: bindApprovalTerms(selection, opened),
  requester: { userId: 'USR-SELECTOR', issuer: 'test', subject: 'selector' },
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
const key = 'sample-key';
type Replay = { hash: string; status: number; body: unknown; targetId: string | undefined };

const { id } = target;
const role = step.role;
const actor = { userId: 'USR-APPROVER', issuer: 'test', subject: 'approver' };
const scope = { actor, roles: [role], authorityOrganizationId: authority, key, id };
const detail = { approvalId: id, currentStepOrder: 1, terms: pending.terms };
const original = {
  id,
  organizationId: buyer,
  rfqId: selection.rfqId,
  terms: pending.terms,
  step: { stepOrder: 1, authorityOrganizationId: authority, role },
};
const observation = { scope, detail, request: original };

describe('ApprovalDecisionController with the original approval observation', () => {
  let round: Round;
  const receipts = new Map<string, Replay>();
  const tx = { $queryRaw: async () => [{ held: 1 }] } as unknown as ExtendedPrismaClient;
  const store = new IdempotencyStore({ client: {} } as PrismaService, env, {
    now: async () => now,
  });
  const read = jest.fn<
    ReturnType<ReadApprovalDecisionObservations>,
    Parameters<ReadApprovalDecisionObservations>
  >();
  const audit = jest.fn().mockResolvedValue(undefined);
  const refused = jest.fn().mockResolvedValue(undefined);
  const record = jest.fn(
    async (...[, , transition]: Parameters<ApprovalDependencies['record']>) => {
      round = {
        ...round,
        status: transition.status,
        currentStepOrder: transition.currentStepOrder,
      };
      return 1;
    },
  );
  const deps: ApprovalDependencies = {
    env,
    access,
    store,
    memberships: {
      read: async () => ({
        memberships: [{ organizationId: authority, roles: [role] }],
        asOf: now.toISOString(),
      }),
    },
    prisma: { transaction: (work) => work(tx) },
    clock: { now: async () => now },
    prepare: async () => ({
      lockRfq: async () => true,
      lockRoundAndVerify: async () => ({
        round,
        selection,
        opened,
        evaluatedAt: new Date(opened.receivedAt),
        standingAsOf: opened.receivedAt,
        qualifiedIds: [selection.quotationId],
      }),
    }),
    record,
    issue: jest.fn(),
    enqueueAudit: audit,
    auditRefusal: refused,
  };
  const command = new ApprovalCommand(deps);
  const controller = new ApprovalDecisionController(
    command,
    createResolveApprovalDecisionTarget(read),
    deps,
  );
  const execute = jest.spyOn(command, 'execute');
  const claim = jest.spyOn(store, 'claim');
  beforeEach(() => {
    jest.clearAllMocks();
    receipts.clear();
    round = pending;
    read.mockResolvedValue([observation]);
    claim.mockImplementation(async (_endpoint, id, body, hasher) => {
      const row = receipts.get(id);
      if (!row) return { kind: 'PROCEED', token: hasher.hash(body), claimedAt: now };
      if (!hasher.matches(row.hash, body)) throw RastaError.idempotencyKeyReused();
      return { kind: 'REPLAY', ...row };
    });
    jest.spyOn(store, 'release').mockResolvedValue(undefined);
    jest
      .spyOn(store, 'storeResponse')
      .mockImplementation(async (_tx, _endpoint, id, hash, status, body, _deadline, targetId) => {
        receipts.set(id, { hash, status, body, targetId });
      });
  });

  function decide(roles: string[] = [role]): ReturnType<ApprovalDecisionController['decide']> {
    return runWithContext(
      {
        ...actor,
        organizationId: authority,
        organizationIds: [authority],
        roles,
        authType: 'USER',
        platformUserId: true,
        startedAt: 0,
        requestId: '1'.repeat(26),
        correlationId: '2'.repeat(26),
      },
      () => controller.decide(id, { 'idempotency-key': key }, {}, grant),
    );
  }

  it('replays step one after advancement to the same authority and role at step two', async () => {
    const receipt = { approvalId: id, stepOrder: 1, decision: 'APPROVED' };
    await expect(decide()).resolves.toEqual(receipt);
    expect(round.currentStepOrder).toBe(2);
    await expect(decide()).resolves.toEqual(receipt);
    expect(read.mock.calls).toEqual([[scope], [scope]]);
    expect(execute.mock.calls.map(([resolved]) => resolved)).toEqual([target, target]);
    expect(record).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(receipts.size).toBe(1);
    expect(refused).not.toHaveBeenCalled();
  });

  it('compares the complete role set independently of order', async () => {
    read.mockResolvedValue([
      { ...observation, scope: { ...scope, roles: ['PROCUREMENT_USER', role] } },
    ]);
    await expect(decide([role, 'PROCUREMENT_USER'])).resolves.toMatchObject({ stepOrder: 1 });
  });

  function noDecision(): void {
    expect(execute).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(receipts.size).toBe(0);
  }

  const otherId = 'POA_' + '6'.repeat(26);
  const otherBuyer = 'ORG_' + '7'.repeat(26);
  const otherRfq = 'RFQ_' + '8'.repeat(26);
  const terms = pending.terms;
  const inconsistent = { ...terms, amountMinor: '9007199254740992' };
  type Rows = Awaited<ReturnType<ReadApprovalDecisionObservations>>;
  type Observation = Rows[number];
  const withScope = (change: Partial<Observation['scope']>): Observation => ({
    ...observation,
    scope: { ...scope, ...change },
  });
  const withRequest = (change: Partial<Observation['request']>): Observation => ({
    ...observation,
    request: { ...original, ...change },
  });
  const withDetail = (change: Partial<Observation['detail']>): Observation => ({
    ...observation,
    detail: { ...detail, ...change },
  });
  const foreign = withRequest({ organizationId: otherBuyer });
  const otherTerms = { ...terms, organizationId: otherBuyer };
  const secondBuyer = {
    scope,
    detail: { ...detail, terms: otherTerms },
    request: { ...original, organizationId: otherBuyer, terms: otherTerms },
  };
  const invalidCases: [string, Rows][] = [
    ['missing', []],
    ['duplicate', [observation, observation]],
    ['ambiguous buyer', [observation, secondBuyer]],
    ['foreign buyer', [foreign]],
    ['foreign RFQ', [withRequest({ rfqId: otherRfq })]],
    ['foreign request', [withRequest({ id: otherId })]],
    ['foreign detail', [withDetail({ approvalId: otherId })]],
    ['foreign key', [withScope({ key: 'other-key' })]],
    ['foreign approval', [withScope({ id: otherId })]],
    ['foreign user', [withScope({ actor: { ...actor, userId: 'USR-OTHER' } })]],
    ['foreign issuer', [withScope({ actor: { ...actor, issuer: 'elsewhere' } })]],
    ['foreign subject', [withScope({ actor: { ...actor, subject: 'other' } })]],
    ['foreign authority', [withScope({ authorityOrganizationId: otherBuyer })]],
    ['changed roles', [withScope({ roles: [role, 'PROCUREMENT_USER'] })]],
    ['advanced ordinal', [withDetail({ currentStepOrder: 2 })]],
    [
      'foreign step authority',
      [withRequest({ step: { ...original.step, authorityOrganizationId: otherBuyer } })],
    ],
    [
      'foreign step role',
      [withRequest({ step: { ...original.step, role: 'ORGANIZATION_ADMIN' } })],
    ],
    ['changed revision', [withDetail({ terms: { ...terms, revision: 2 } })]],
    ['changed matrix', [withDetail({ terms: { ...terms, matrixDigest: 'b'.repeat(64) } })]],
    [
      'inexact total',
      [
        {
          scope,
          detail: { ...detail, terms: inconsistent },
          request: { ...original, terms: inconsistent },
        },
      ],
    ],
  ];
  it.each(invalidCases)('conceals %s observations before claiming a key', async (_, rows) => {
    read.mockResolvedValue(rows);
    await expect(decide()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(refused.mock.calls).toEqual([[id, 'NOT_FOUND']]);
    noDecision();
  });

  it.each(['SUPPLIER', 'SYSTEM_ADMIN', 'AUDITOR'])(
    'rejects mixed %s standing before lookup',
    async (excluded) => {
      await expect(decide([role, excluded])).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(read).not.toHaveBeenCalled();
      expect(refused.mock.calls).toEqual([[id, 'NOT_FOUND']]);
      noDecision();
    },
  );

  it('never falls back to the pending step or cached receipt after loss of the observation', async () => {
    await decide();
    read.mockResolvedValue([]);
    await expect(decide()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(refused.mock.calls).toEqual([[id, 'NOT_FOUND']]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it('conceals reader errors and audits only the refusal', async () => {
    read.mockRejectedValue(new Error([buyer, supplier, threshold, key].join(' ')));
    const failure = await decide().catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'INTERNAL_ERROR', message: 'Approval lookup failed' });
    expect(refused.mock.calls).toEqual([[id, 'INTERNAL_ERROR']]);
    expectNotDisclosed([failure, refused.mock.calls], [buyer, supplier, threshold, key]);
    noDecision();
  });
});
