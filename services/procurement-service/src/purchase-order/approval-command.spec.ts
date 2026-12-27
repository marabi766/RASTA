import { eventEnvelopeSchema } from '@rasta/contracts';
import {
  RastaError,
  runWithContext,
  type OutboxRow,
  type RequestContext,
} from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { WORKFLOW, type PolicySnapshot } from '../policy/policy.state-machine';
import type { prepareApprovalDecision } from './approval-round';
import { bindApprovalTerms, type VerifiedOpenedBid } from './approval-terms';

import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { IdempotencyStore, idempotentRequest } from '../shared/idempotency';
import { ApprovalCommand } from './approval-command';
import { createEnqueueDecisionAudit } from './approval-decision-audit';

import { createIssuePurchaseOrder } from './issue-purchase-order';

type Decide = Awaited<ReturnType<typeof prepareApprovalDecision>>;
type Round = Parameters<Decide>[0];
const env = {
  SERVICE_VERSION: '1.0.0',
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30000,
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 5000,
  PROCUREMENT_COI_RULES: ['SELECTOR_NOT_EVALUATOR'],
} as unknown as ProcurementEnv;
const access = new ProcurementAccess(env);
const now = new Date('2031-02-02T12:00:00Z');
const requestId = '1'.repeat(26);
const correlationId = '2'.repeat(26);
const topic = 'rasta.procurement.v1';
const priorSequence = 6;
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
const stale = { status: 409, details: [{ code: 'APPROVAL_STALE' }] };
const key = 'sample-key';
type Tx = ExtendedPrismaClient;
type Audit = Omit<OutboxRow, 'publishedAt' | 'attempts' | 'lastError'>;
type Replay = { hash: string; status: number; body: unknown; targetId: string | undefined };

class State {
  round = pending;
  steps: ReturnType<Decide>[] = [];
  sequence = priorSequence;
  audits: Audit[] = [];
  receipts = new Map<string, Replay>();
}

// Each transaction sees committed state only after acquiring the RFQ lock. All
// writes, including the real store's response, stay private until commit.
class Harness {
  state = new State();
  bid = opened;
  chosen = selection;
  time = now;
  liveRoles: string[] = [step.role];
  failure?: 'allocation' | 'insert' | 'receipt' | 'award' | 'event';
  readonly persist = jest.fn();
  readonly allocate = jest.fn();
  affected = 1;
  readonly refused = jest.fn().mockResolvedValue(undefined);
  private tail = Promise.resolve();
  private readonly working = new Map<Tx, State>();
  private readonly locked = new Set<Tx>();
  private readonly store = new IdempotencyStore({ client: {} } as PrismaService, env, {
    now: async () => now,
  });
  private readonly command: ApprovalCommand;

  constructor(auditPatch: Record<string, unknown> = {}) {
    const enqueue = createEnqueueDecisionAudit(env);
    jest.spyOn(this.store, 'claim').mockImplementation(async (_endpoint, id, body, hasher) => {
      const row = this.state.receipts.get(id);
      if (!row) return { kind: 'PROCEED', token: hasher.hash(body), claimedAt: now };
      if (!hasher.matches(row.hash, body)) throw RastaError.idempotencyKeyReused();
      return { kind: 'REPLAY', ...row };
    });
    jest.spyOn(this.store, 'release').mockResolvedValue(undefined);
    jest
      .spyOn(this.store, 'storeResponse')
      .mockImplementation(async (tx, _endpoint, id, hash, status, body, _deadline, targetId) => {
        this.draft(tx).receipts.set(id, { hash, status, body, targetId });
        if (this.failure === 'receipt') throw new Error('Receipt unavailable');
      });
    this.command = new ApprovalCommand({
      access,
      env,
      store: this.store,
      memberships: {
        read: async () => ({
          memberships: [{ organizationId: authority, roles: this.liveRoles }],
          asOf: now.toISOString(),
        }),
      },
      prisma: { transaction: (work) => this.transaction(work) },
      prepare: async () => ({
        lockRfq: async (tx) => {
          const prior = this.tail;
          this.tail = new Promise<void>((resolve) => this.unlock.set(tx, resolve));
          await prior;
          const { round, steps, audits, receipts, sequence } = this.state;
          this.working.set(tx, {
            round,
            sequence,
            steps: [...steps],
            audits: [...audits],
            receipts: new Map(receipts),
          });
          return true;
        },
        lockRoundAndVerify: async (tx) => {
          this.locked.add(tx);
          return {
            round: this.draft(tx).round,
            selection: this.chosen,
            opened: this.bid,
            evaluatedAt: now,
            standingAsOf: now.toISOString(),
            qualifiedIds: [identity.quotationId],
          };
        },
      }),
      clock: {
        now: async (tx) => {
          this.draft(tx);
          return this.time;
        },
      },
      record: async (tx, scope, transition) => {
        const draft = this.draft(tx);
        expect(scope).toMatchObject({
          organizationId: buyer,
          authorityOrganizationId: authority,
          id: pending.id,
          rfqId: identity.rfqId,
          currentStepOrder: draft.round.currentStepOrder,
          actor: transition.step.actor,
        });
        const { status, currentStepOrder, step: evidence } = transition;
        const previous = [...draft.round.previous];
        if (evidence.decision === 'APPROVED') previous.push({ ...evidence, decision: 'APPROVED' });
        draft.round = { ...draft.round, previous, status, currentStepOrder };
        draft.steps.push(transition);
        return this.affected;
      },
      issue: createIssuePurchaseOrder(env),
      enqueueAudit: (tx, audit) => enqueue(tx, { ...audit, ...auditPatch }),
      auditRefusal: this.refused,
    });
  }

  private readonly unlock = new Map<Tx, () => void>();

  private draft(tx: Tx): State {
    const draft = this.working.get(tx);
    if (!draft || !this.locked.has(tx)) throw new Error('Both locks required');
    return draft;
  }

  private async transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const hold = jest.fn().mockResolvedValue([{ held: 1 }]);
    const tx = {
      $queryRaw: hold,
      $executeRaw: async (_sql: TemplateStringsArray, ...values: unknown[]) => {
        const draft = this.draft(tx);
        expect(draft.round.status).toBe('APPROVED');
        this.persist(...values);
        if (this.failure === 'award') return 0;
        draft.round = { ...draft.round, status: 'CONSUMED' };
        return 1;
      },
      $queryRawUnsafe: async (_sql: string, streamTopic: string, partitionKey: string) => {
        this.allocate(streamTopic, partitionKey);
        if (partitionKey.startsWith('PO_')) return [{ allocated: 1n }];
        const draft = this.draft(tx);
        if (this.failure === 'allocation') return [];
        draft.sequence += 1;
        return [{ allocated: BigInt(draft.sequence) }];
      },
      outboxMessage: {
        create: async ({ data }: { data: Audit }) => {
          this.draft(tx).audits.push(data);
          if (this.failure === 'event' && data.eventName === 'PURCHASE_ORDER_ISSUED')
            throw new Error('Private database detail');
          if (this.failure === 'insert') throw new Error('Private database detail');
        },
      },
    } as unknown as Tx;
    try {
      const result = await work(tx);
      const draft = this.draft(tx);
      if (draft.steps.length > this.state.steps.length) expect(hold).toHaveBeenCalledTimes(1);
      this.state = draft;
      return result;
    } finally {
      this.working.delete(tx);
      this.locked.delete(tx);
      this.unlock.get(tx)?.();
      this.unlock.delete(tx);
    }
  }

  execute(
    input: unknown = grant,
    actor = first,
    requestKey = key,
    observed = target,
    organizationId = authority,
  ): ReturnType<ApprovalCommand['execute']> {
    const context: RequestContext = {
      ...actor,
      organizationId,
      organizationIds: [organizationId],
      roles: [step.role],
      authType: 'USER',
      platformUserId: true,
      startedAt: 0,
      requestId,
      correlationId,
    };
    return runWithContext(context, () =>
      this.command.execute(observed, input, idempotentRequest({ 'idempotency-key': requestKey })),
    );
  }
}

describe('ApprovalCommand', () => {
  it('serializes competing actors pinned to the same step even when the next role matches', async () => {
    const h = new Harness();
    const results = await Promise.allSettled([
      h.execute(),
      h.execute(grant, second, 'another-key'),
    ]);
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual(
      expect.objectContaining({
        status: 'rejected',
        reason: expect.objectContaining({ status: 409 }),
      }),
    );
    expect(h.state.round).toMatchObject({ status: 'PENDING', currentStepOrder: 2 });
    expect(h.state.steps).toHaveLength(1);
    expect(h.state.audits).toHaveLength(1);
    expect(h.state.receipts.size).toBe(1);
  });

  it.each([
    ['GRANT', 'APPROVED'],
    ['REJECT', 'REJECTED'],
  ] as const)(
    'records %s once on the locked buyer RFQ even on replay',
    async (command, decision) => {
      const h = new Harness();
      const input = { decision: command, reason: 'دلیل محرمانه' };
      const receipt = { approvalId: pending.id, stepOrder: 1, decision };
      expect(await h.execute(input)).toStrictEqual(receipt);
      expect(await h.execute(input)).toStrictEqual(receipt);
      expect(h.state.steps).toHaveLength(1);
      expect(h.state.receipts.size).toBe(1);
      expect(h.allocate).toHaveBeenCalledTimes(1);
      expect(h.allocate).toHaveBeenCalledWith(topic, identity.rfqId);
      const metadata = {
        aggregateType: 'PurchaseOrderApprovalRequest',
        aggregateId: pending.id,
        eventName: 'PURCHASE_ORDER_APPROVAL_ACTION',
        streamSeq: priorSequence + 1,
        correlationId,
      };
      expect(h.state.audits).toHaveLength(1);
      const [row] = h.state.audits;
      expect(row).toMatchObject({
        ...metadata,
        topic,
        partitionKey: identity.rfqId,
        organizationId: buyer,
        createdAt: now,
      });
      const envelope = eventEnvelopeSchema.parse(row?.payload);
      expect(envelope).toMatchObject({
        ...metadata,
        eventId: row?.id,
        tenantId: buyer,
        streamKey: identity.rfqId,
        producer: 'procurement-service',
        producerVersion: env.SERVICE_VERSION,
        actor: { type: 'USER', id: first.userId },
        occurredAt: now.toISOString(),
      });
      expect(envelope.payload).toStrictEqual({
        action: 'DECIDED',
        ...receipt,
        actorId: first.userId,
        organizationId: buyer,
        authorityOrganizationId: authority,
        rfqId: identity.rfqId,
        decidedAt: now.toISOString(),
        requestId,
        correlationId,
      });
    },
  );

  it('closes the active step on rejection and prevents a later approval', async () => {
    const h = new Harness();
    const input = { decision: 'REJECT', reason: 'دلیل محرمانه' };
    const receipt = { approvalId: pending.id, stepOrder: 1, decision: 'REJECTED' };

    expect(await h.execute(input)).toStrictEqual(receipt);
    expect(h.state.round).toMatchObject({ status: 'REJECTED', currentStepOrder: null });
    expect(h.state.steps).toMatchObject([
      { status: 'REJECTED', currentStepOrder: null, step: { stepOrder: 1, decision: 'REJECTED' } },
    ]);
    expect(h.state.audits).toHaveLength(1);
    expect(h.state.receipts.size).toBe(1);
    const rejected = h.state;

    expect(await h.execute(input)).toStrictEqual(receipt);
    await expect(h.execute(grant, second, 'later-approval-key')).rejects.toMatchObject(stale);
    expect(h.state).toEqual(rejected);
    expect(h.allocate).toHaveBeenCalledTimes(1);
  });

  it('replays canonical input after final approval without disclosing terms or advancing again', async () => {
    const h = new Harness();
    const receipt = { approvalId: pending.id, stepOrder: 1, decision: 'APPROVED' };
    expect(await h.execute({ ...grant, reason: 'دلیل\r\nمحرمانه' })).toEqual(receipt);
    await h.execute(grant, second, 'final-key', { ...target, currentStepOrder: 2 });
    expect(h.state.round.status).toBe('CONSUMED');
    expect(await h.execute({ ...grant, reason: 'دلیل\nمحرمانه' })).toEqual(receipt);
    expect(h.state.steps).toHaveLength(2);
    expect(h.state.audits.map((row) => row.streamSeq)).toEqual([
      priorSequence + 1,
      priorSequence + 2,
      1,
    ]);
    expect(h.persist).toHaveBeenCalledTimes(1);
    expect(h.persist.mock.calls[0]).toEqual(
      expect.arrayContaining([BigInt(threshold), BigInt(opened.content.unitPriceMinor)]),
    );
    const issued = h.state.audits[2]!;
    expect(issued.eventName).toBe('PURCHASE_ORDER_ISSUED');
    expect(eventEnvelopeSchema.parse(issued.payload).payload).toStrictEqual({
      purchaseOrderId: issued.partitionKey,
      rfqId: identity.rfqId,
      quotationId: identity.quotationId,
      quantity: 3,
      supplierOrganizationId: supplier,
      approvalRequestId: pending.id,
      issuedAt: now.toISOString(),
    });
    expect(h.state.receipts.get(key)?.body).toEqual(receipt);
  });

  it('refuses self-approval, serializes competing final grants and replays only the winner', async () => {
    const h = new Harness();
    await h.execute();
    const final = { ...target, currentStepOrder: 2 };
    const finalKey = 'final-key';
    const selfApprove = () => h.execute(grant, requester, finalKey, final);
    const before = h.state;
    await expect(selfApprove()).rejects.toMatchObject({ status: 403 });
    expect(h.refused).toHaveBeenCalledTimes(1);
    expect(h.state).toBe(before);
    expect(h.state.receipts.has(finalKey)).toBe(false);
    expect(h.persist).not.toHaveBeenCalled();

    const decide = () => h.execute(grant, second, finalKey, final);
    const [winner, other] = await Promise.allSettled([
      decide(),
      h.execute(grant, person('other'), 'other-key', final),
    ]);
    const receipt = { approvalId: pending.id, stepOrder: 2, decision: 'APPROVED' };
    expect(winner).toStrictEqual({ status: 'fulfilled', value: receipt });
    expect(other).toMatchObject({ status: 'rejected', reason: stale });
    const committed = h.state;
    await expect(selfApprove()).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await decide()).toStrictEqual(receipt);
    expect(h.state).toEqual(committed);
    expect(h.state.round.status).toBe('CONSUMED');
    const issued = h.state.audits.filter((row) => row.eventName === 'PURCHASE_ORDER_ISSUED');
    expect(issued).toHaveLength(1);
    expect(h.persist).toHaveBeenCalledTimes(1);
    expect(h.persist.mock.calls[0]).toEqual(
      expect.arrayContaining([
        issued[0]!.partitionKey,
        buyer,
        pending.id,
        identity.rfqId,
        identity.quotationId,
        supplier,
        selection.quantity,
        BigInt(opened.content.unitPriceMinor),
        BigInt(threshold),
        second.userId,
      ]),
    );
    expect(h.state.receipts.size).toBe(2);
    expect(h.state.audits).toHaveLength(3);
  });

  it.each(['award', 'event', 'receipt'] as const)(
    'rolls back final approval on %s failure',
    async (failure) => {
      const h = new Harness();
      await h.execute();
      const before = h.state;
      h.failure = failure;
      await expect(
        h.execute(grant, second, 'final-key', { ...target, currentStepOrder: 2 }),
      ).rejects.toBeDefined();
      expect(h.persist).toHaveBeenCalledTimes(1);
      expect(h.state).toBe(before);
      expect(h.state.round.status).toBe('PENDING');
      expect(h.state.audits).toHaveLength(1);
      expect(h.state.receipts.size).toBe(1);
    },
  );

  it('binds the key to actor, command and original step', async () => {
    const h = new Harness();
    await h.execute();
    const reused = { code: 'IDEMPOTENCY_KEY_REUSED' };
    await expect(h.execute(grant, second)).rejects.toMatchObject(reused);
    await expect(h.execute({ decision: 'REJECT' })).rejects.toMatchObject(reused);
    await expect(
      h.execute(grant, first, key, { ...target, currentStepOrder: 2 }),
    ).rejects.toMatchObject(reused);
    expect(h.state.steps).toHaveLength(1);
  });

  it('rechecks live membership, conflicts and verified terms on replay', async () => {
    const h = new Harness();
    await h.execute({ decision: 'REJECT' });
    expect(h.state.round.status).toBe('REJECTED');
    h.liveRoles = [];
    await expect(h.execute({ decision: 'REJECT' })).rejects.toMatchObject({ status: 404 });
    h.liveRoles = [step.role];
    h.state.round = {
      ...pending,
      status: 'REJECTED',
      currentStepOrder: null,
      selectorConflict: true,
    };
    await expect(h.execute({ decision: 'REJECT' })).rejects.toMatchObject({ status: 403 });
    h.state.round = { ...h.state.round, selectorConflict: false };
    h.chosen = { ...selection, matrixDigest: 'b'.repeat(64) };
    await expect(h.execute({ decision: 'REJECT' })).rejects.toMatchObject(stale);
    expect(h.state.audits).toHaveLength(1);
  });

  it('refuses self-approval and stale terms at the final step without issuing', async () => {
    const h = new Harness();
    await h.execute();
    const before = h.state;
    const final = { ...target, currentStepOrder: 2 };
    await expect(h.execute(grant, requester, 'self-key', final)).rejects.toMatchObject({
      status: 403,
    });
    h.chosen = { ...selection, matrixDigest: 'b'.repeat(64) };
    await expect(h.execute(grant, second, 'stale-key', final)).rejects.toMatchObject(stale);
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.state).toBe(before);
  });

  it.each(['price', 'matrix'])('refuses changed %s for the locked bid', async (field) => {
    const h = new Harness();
    if (field === 'price')
      h.bid = { ...opened, content: { ...opened.content, unitPriceMinor: '3002399751580332' } };
    else h.chosen = { ...selection, matrixDigest: 'b'.repeat(64) };
    await expect(h.execute()).rejects.toMatchObject(stale);
    expect(h.state).toEqual(new State());
  });

  it('conceals foreign buyer, RFQ and authority even on an over-broad repository read', async () => {
    const h = new Harness();
    for (const observed of [
      { ...target, organizationId: supplier },
      { ...target, rfqId: 'other' },
    ])
      await expect(h.execute(grant, first, key, observed)).rejects.toMatchObject({ status: 404 });
    await expect(h.execute(grant, first, key, target, 'other')).rejects.toMatchObject({
      status: 404,
    });
    expect(h.refused).toHaveBeenCalledTimes(3);
    expect(h.state).toEqual(new State());
  });

  it('refuses identity evidence that expired while waiting for locks', async () => {
    const h = new Harness();
    h.time = new Date(now.getTime() + env.PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS + 1);
    await expect(h.execute()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(h.state).toEqual(new State());
  });

  it('fails closed on a receipt containing extra confidential fields', async () => {
    const h = new Harness();
    const receipt = await h.execute();
    const row = h.state.receipts.get(key);
    if (!row) throw new Error('Missing receipt');
    row.body = { ...receipt, amountMinor: threshold };
    await expect(h.execute()).rejects.toMatchObject({ status: 500 });
    expect(h.state.steps).toHaveLength(1);
  });

  it('rejects injected terms and same-person approval of the next step', async () => {
    const h = new Harness();
    await expect(h.execute({ ...grant, amountMinor: threshold })).rejects.toMatchObject({
      status: 400,
    });
    await h.execute();
    await expect(
      h.execute(grant, first, 'second-key', { ...target, currentStepOrder: 2 }),
    ).rejects.toMatchObject({ status: 403 });
    expect(h.state.steps).toHaveLength(1);
    expect(h.state.audits).toHaveLength(1);
  });

  it('never acknowledges a missed conditional update', async () => {
    const h = new Harness();
    h.affected = 0;
    await expect(h.execute()).rejects.toMatchObject({ status: 409 });
    expect(h.state).toEqual(new State());
  });

  it.each([
    { authorityOrganizationId: buyer },
    { actorId: second.userId },
    { requestId: correlationId },
    { correlationId: requestId },
    { stepOrder: 0 },
    { decision: 'PENDING' },
    { reason: 'محرمانه' },
    { amountMinor: threshold },
    { supplierOrganizationId: supplier },
  ])('refuses mismatched or private evidence before allocation %#', async (patch) => {
    const h = new Harness(patch);
    await expect(h.execute()).rejects.toMatchObject({ status: 500 });
    expect(h.allocate).not.toHaveBeenCalled();
    expect(h.state).toEqual(new State());
  });

  it.each(['allocation', 'insert', 'receipt'] as const)(
    'rolls back the decision, sequence, outbox and receipt on %s failure and permits same-key retry',
    async (failure) => {
      const h = new Harness();
      h.failure = failure;
      await expect(h.execute()).rejects.toThrow(
        failure === 'receipt'
          ? 'Receipt unavailable'
          : 'Could not enqueue purchase order approval decision audit',
      );
      expect(h.state).toEqual(new State());
      delete h.failure;
      await h.execute();
      expect(h.state.steps).toHaveLength(1);
      expect(h.state.audits).toHaveLength(1);
      expect(h.state.sequence).toBe(priorSequence + 1);
      expect(h.state.receipts.size).toBe(1);
    },
  );
});
