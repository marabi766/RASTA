import { eventEnvelopeSchema } from '@rasta/contracts';
import {
  RastaError,
  runWithContext,
  type OutboxRow,
  type RequestContext,
} from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import { ProcurementAccess } from '../access/access';
import { PROCUREMENT_TOPIC, type ProcurementEnv } from '../config/env';
import { WORKFLOW } from '../policy/policy.state-machine';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { frozenEvaluation } from '../rfq/evaluation-record';
import type { RfqKeyProvider } from '../rfq/key-provider';
import { confirmsEvaluation } from '../rfq/opening-proof';
import { inspectEvaluation } from '../rfq/scoring-record';
import { idempotentRequest } from '../shared/idempotency';
import { ApprovalCommand, type ApprovalDependencies } from './approval-command';
import { createEnqueueDecisionAudit } from './approval-decision-audit';
import { createApprovalRefusalAudit } from './approval-refusal-audit';
import { bindApprovalTerms, type VerifiedOpenedBid } from './approval-terms';
import { getApproverInboxDetail } from './approver-inbox';

jest.mock('../rfq/evaluation-record', () => ({ frozenEvaluation: jest.fn() }));
jest.mock('../rfq/opening-proof', () => ({ confirmsEvaluation: jest.fn() }));
jest.mock('../rfq/scoring-record', () => ({ inspectEvaluation: jest.fn() }));

const env = {
  SERVICE_VERSION: '1.0.0',
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30000,
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 5000,
  PROCUREMENT_COI_RULES: [],
} as unknown as ProcurementEnv;
const now = new Date('2031-02-02T12:00:00Z');
const authority = 'ORG-AUTHORITY';
const buyer = 'ORG-BUYER';
const supplier = 'ORG-BIDDER';
const role = 'UNION_ADMIN';
const caller = {
  organizationId: authority,
  userId: 'user-reviewer',
  requestId: '1'.repeat(26),
  correlationId: '2'.repeat(26),
};
const context = {
  ...caller,
  roles: [role],
  organizationIds: [authority],
  authType: 'USER',
  platformUserId: true,
  issuer: 'realm',
  subject: 'private-subject',
  startedAt: 0,
} satisfies RequestContext;
const step = {
  authorityOrganizationId: authority,
  role,
  label: 'بررسی سفارش',
  stepOrder: 1,
} as const;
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
const answer = 'پاسخ محرمانه';
const unitPriceMinor = '3002399751580331';
const opened: VerifiedOpenedBid = {
  ...identity,
  status: 'SUBMITTED',
  withdrawnAt: null,
  receivedAt: '2031-01-01T00:00:00.000Z',
  content: { unitPriceMinor, answers: [{ criterionCode: 'fit', answer }] },
};
const id = 'POA_' + '5'.repeat(26);
const round = {
  id,
  approvalId: id,
  policy: {
    organizationId: buyer,
    workflowKey: WORKFLOW,
    policyId: 'POP_' + '6'.repeat(26),
    policyVersion: 3,
    hierarchyVersion: 2,
    steps: [step],
  },
  steps: [step],
  terms: bindApprovalTerms(selection, opened),
  requester: { issuer: 'realm', subject: 'sub-author', userId: 'user-author' },
  status: 'PENDING',
  currentStepOrder: 1,
  previous: [],
  bidderOrganizationIds: [supplier],
  selectorConflict: false,
} as const;
const reason = 'علت خصوصی';
const key = 'private-request-key';
const databaseError = 'private database detail';
type Audit = Omit<OutboxRow, 'publishedAt' | 'attempts' | 'lastError'>;
type Draft = { status: string; rows: Audit[] };
type Failure = 'allocation' | 'insert' | 'commit';

function harness(failure?: Failure) {
  let committed: Draft = { status: round.status, rows: [] };
  const history: string[] = [];
  const allocate = jest.fn(async (_sql: string, _topic: string, partition: string) => {
    if (failure === 'allocation' && partition === authority) return [];
    return [{ allocated: 1n }];
  });
  const prisma: ApprovalDependencies['prisma'] = {
    async transaction(work) {
      const draft = { ...committed, rows: [...committed.rows] };
      const tx = {
        draft,
        $queryRaw: async () => [{ ...round, ...identity }],
        rfq: {
          findFirst: async () => ({
            organizationId: buyer,
            id: identity.rfqId,
            version: selection.rfqVersion,
            status: 'EVALUATED',
            closedAt: now,
            totalQuantity: selection.quantity,
          }),
        },
        quotation: {
          findMany: async () => [
            { ...identity, id: identity.quotationId, status: 'SUBMITTED', withdrawnAt: null },
          ],
        },
        $queryRawUnsafe: allocate,
        outboxMessage: {
          create: async ({ data }: { data: Audit }) => {
            draft.rows.push(data);
            history.push(data.eventName);
            if (failure === 'insert' && data.organizationId === authority)
              throw new Error(databaseError);
          },
        },
      } as unknown as ExtendedPrismaClient;
      try {
        const result = await work(tx);
        if (failure === 'commit') throw new Error(databaseError);
        committed = draft;
        history.push('commit');
        return result;
      } catch (error) {
        history.push('rollback');
        throw error;
      }
    },
  };
  const deps = {
    env,
    prisma,
    access: new ProcurementAccess(env),
    clock: { now: async () => now },
    memberships: {
      read: async () => ({
        memberships: [{ organizationId: authority, roles: [role] }],
        asOf: now.toISOString(),
      }),
    },
  };
  const callbacks = createApprovalRefusalAudit(deps);
  const command = new ApprovalCommand({
    ...deps,
    ...callbacks,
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
    record: async (tx, _scope, transition) => {
      (tx as ExtendedPrismaClient & { draft: Draft }).draft.status = transition.status;
      history.push(transition.step.decision);
      return 1;
    },
    issue: jest.fn(),
    enqueueAudit: createEnqueueDecisionAudit(env),
    store: {
      async execute(_endpoint, _request, _body, _status, work) {
        const result = await work({
          hold: async () => undefined,
          complete: async () => {
            throw new RastaError('CONFLICT', 'Claim lost');
          },
        });
        return { result, executed: true };
      },
    },
  });
  return {
    callbacks,
    allocate,
    history,
    state: () => committed,
    detail: () => {
      const { quotationId, rfqId, rank, tied, matrixDigest } = selection;
      const rows = [{ quotationId, rank, tied, totalScaled: '100' }];
      const evidenceDigest = 'e'.repeat(64);
      jest.mocked(frozenEvaluation).mockResolvedValueOnce({
        actorId: 'USR_EVALUATOR',
        openedAt: now.toISOString(),
        matrixDigest,
        rows,
        evidenceDigest,
      });
      jest.mocked(confirmsEvaluation).mockResolvedValueOnce(true);
      jest.mocked(inspectEvaluation).mockResolvedValueOnce({
        matrix: { rfqId, ready: true, readinessBlockedBy: null, ownScoring: [], rows },
        selectorConflict: false,
        evidenceDigest,
      });
      return runWithContext({ ...context, organizationIds: [authority, supplier] }, () =>
        getApproverInboxDetail({ ...deps, ...callbacks, keys: {} as RfqKeyProvider }, id),
      );
    },
    decide: () =>
      runWithContext(context, () =>
        command.execute(
          { id, organizationId: buyer, rfqId: identity.rfqId, currentStepOrder: 1 },
          { decision: 'GRANT', reason },
          idempotentRequest({ 'idempotency-key': key }),
        ),
      ),
  };
}

async function refused(request: Promise<unknown>, code: RastaError['code']): Promise<void> {
  const error: unknown = await request.catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(RastaError);
  expect(error).toMatchObject({ code });
  expectRedacted([String(error), error]);
}

function expectRedacted(value: unknown): void {
  expectNotDisclosed(value, [
    buyer,
    supplier,
    id,
    identity.rfqId,
    identity.quotationId,
    unitPriceMinor,
    round.terms.amountMinor,
    selection.matrixDigest,
    answer,
    reason,
    key,
    context.subject,
    round.requester.userId,
    databaseError,
  ]);
}

const denied = 'PURCHASE_ORDER_APPROVAL_DENIED';
describe('independent approval refusal audit', () => {
  it.each([
    ['detail', 'INBOX', 'FORBIDDEN', 'NOT_FOUND', []],
    ['decide', 'DECISION', 'CONFLICT', 'CONFLICT', ['APPROVED', 'PURCHASE_ORDER_APPROVAL_ACTION']],
  ] as const)(
    'commits only the redacted refusal after %s rolls back',
    async (operation, action, refusalCode, publicCode, staged) => {
      const db = harness();
      await refused(db[operation](), publicCode);
      expect(db.history).toEqual([...staged, 'rollback', denied, 'commit']);
      expect(db.allocate).toHaveBeenLastCalledWith(
        expect.any(String),
        PROCUREMENT_TOPIC,
        authority,
      );
      const { rows, status } = db.state();
      expect(status).toBe('PENDING');
      expect(rows).toHaveLength(1);
      expectRedacted(rows);
      expect(rows[0]).toMatchObject({
        eventName: denied,
        aggregateType: 'Organization',
        aggregateId: authority,
        organizationId: authority,
        partitionKey: authority,
        topic: PROCUREMENT_TOPIC,
      });
      const envelope = eventEnvelopeSchema.parse(rows[0].payload);
      expect(envelope).toMatchObject({
        tenantId: authority,
        actor: { type: 'USER', id: caller.userId },
        streamKey: authority,
        streamSeq: 1,
        occurredAt: now.toISOString(),
        correlationId: caller.correlationId,
      });
      expect(envelope.payload).toEqual({
        action,
        refusalCode,
        organizationId: authority,
        actorId: caller.userId,
        requestId: caller.requestId,
        correlationId: caller.correlationId,
      });
    },
  );

  it.each(['allocation', 'insert', 'commit'] as const)(
    'fails closed on %s failure',
    async (failure) => {
      for (const operation of ['detail', 'decide'] as const) {
        const db = harness(failure);
        await refused(db[operation](), 'INTERNAL_ERROR');
        expect(db.history.filter((event) => event === 'rollback')).toHaveLength(2);
        expect(db.state()).toEqual({ status: 'PENDING', rows: [] });
      }
    },
  );

  it.each([
    { organizationId: buyer },
    { userId: 'user-other' },
    { requestId: '7'.repeat(26) },
    { correlationId: '6'.repeat(26) },
  ])('rejects mismatched inbox provenance %p', async (patch) => {
    const db = harness();
    await runWithContext(context, () =>
      refused(
        db.callbacks.auditInboxRefusal({ ...caller, ...patch, code: 'FORBIDDEN' }),
        'INTERNAL_ERROR',
      ),
    );
    expect(db.history).toEqual([]);
  });

  it('aborts if the outbox would take provenance from a different request', async () => {
    const insert = jest.fn();
    const tx = {
      $queryRawUnsafe: async () => [{ allocated: 1n }],
      outboxMessage: { create: insert },
    } as unknown as ExtendedPrismaClient;
    const callbacks = createApprovalRefusalAudit({
      env,
      clock: { now: async () => now },
      prisma: {
        transaction: (work) =>
          runWithContext({ ...context, organizationId: buyer, userId: 'other' }, () => work(tx)),
      },
    });
    await runWithContext(context, () =>
      refused(callbacks.auditRefusal(id, 'FORBIDDEN'), 'INTERNAL_ERROR'),
    );
    expect(insert).not.toHaveBeenCalled();
  });

  it('refuses unsigned actor IDs and unrecognized error codes before persistence', async () => {
    const db = harness();
    await runWithContext({ ...context, platformUserId: false }, () =>
      refused(db.callbacks.auditRefusal(id, 'FORBIDDEN'), 'INTERNAL_ERROR'),
    );
    await runWithContext(context, () =>
      refused(db.callbacks.auditRefusal(id, reason as RastaError['code']), 'INTERNAL_ERROR'),
    );
    expect(db.history).toEqual([]);
  });
});
