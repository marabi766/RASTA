import { randomUUID } from 'node:crypto';
import {
  eventEnvelopeSchema,
  PROCUREMENT_APPROVAL_EVENT_SCHEMAS,
  PROCUREMENT_APPROVAL_EVENTS,
  PURCHASE_ORDER_APPROVAL_AGGREGATE,
} from '@rasta/contracts';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { ulid } from 'ulid';
import { ProcurementAccess } from '../src/access/access';
import { PROCUREMENT_TOPIC, SERVICE_NAME, type ProcurementEnv } from '../src/config/env';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import type { ExtendedPrismaClient } from '../src/prisma/prisma.service';
import { ApprovalCommand, type ApprovalDependencies } from '../src/purchase-order/approval-command';
import { createEnqueueDecisionAudit } from '../src/purchase-order/approval-decision-audit';
import type { prepareApprovalDecision } from '../src/purchase-order/approval-round';
import { bindApprovalTerms, type VerifiedOpenedBid } from '../src/purchase-order/approval-terms';
import { IdempotencyStore, idempotentRequest } from '../src/shared/idempotency';
import { ENV } from '../src/tokens';
import { key } from './api-helpers';
import { newOrganizationId } from './helpers';
import { startRfqApi, T0, type RfqHarness } from './rfq-helpers';

type Transition = Parameters<ApprovalDependencies['record']>[2];
type Decide = Awaited<ReturnType<typeof prepareApprovalDecision>>;
type Round = Parameters<Decide>[0];
const role = 'UNION_ADMIN';
const action = PROCUREMENT_APPROVAL_EVENTS.PURCHASE_ORDER_APPROVAL_ACTION;

function fixture(h: RfqHarness) {
  const { api, clock } = h;
  const { prisma } = api;
  const env = api.app.get<ProcurementEnv>(ENV);
  const organizationId = h.org();
  const authorityOrganizationId = h.org();
  const supplierOrganizationId = newOrganizationId();
  const rfqId = 'RFQ_' + ulid();
  const target = { id: 'POA_' + ulid(), organizationId, rfqId, currentStepOrder: 1 };
  const identity = {
    organizationId,
    supplierOrganizationId,
    rfqId,
    quotationId: 'QOT_' + ulid(),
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
    receivedAt: T0.toISOString(),
    content: {
      unitPriceMinor: '3002399751580331',
      answers: [{ criterionCode: 'fit', answer: 'پاسخ محرمانه' }],
    },
  };
  const round: Round = {
    id: target.id,
    status: 'PENDING',
    currentStepOrder: target.currentStepOrder,
    terms: bindApprovalTerms(selection, opened),
    policy: {
      organizationId,
      workflowKey: WORKFLOW,
      policyVersion: 1,
      hierarchyVersion: 1,
      policyId: 'POP_' + ulid(),
      steps: [{ authorityOrganizationId, stepOrder: 1, role, label: 'تأیید سفارش' }],
    },
    requester: { issuer: 'realm', subject: 'requester', userId: 'USR_' + ulid() },
    bidderOrganizationIds: [supplierOrganizationId],
    previous: [],
    selectorConflict: false,
  };
  const context = {
    organizationId: authorityOrganizationId,
    organizationIds: [authorityOrganizationId],
    roles: [role],
    authType: 'USER',
    platformUserId: true,
    startedAt: 0,
    userId: 'USR_' + ulid(),
    issuer: 'realm',
    subject: 'approver',
    requestId: randomUUID(),
    correlationId: randomUUID(),
  } satisfies RequestContext;
  const requestKey = key();
  const stream = { topic: PROCUREMENT_TOPIC, partitionKey: rfqId };
  const where = { organizationId, aggregateId: target.id };
  const enqueue = createEnqueueDecisionAudit(env);

  // The request is immutable. Associate each synthetic step with its actual PostgreSQL
  // transaction, so only a committed decision can change the round observed on replay.
  const attempts: { xid: string; transition: Transition }[] = [];
  async function decisions(): Promise<Transition[]> {
    const committed: Transition[] = [];
    for (const { xid, transition } of attempts) {
      const [transaction] = await prisma.client.$queryRaw<{ status: string }[]>`
        SELECT pg_xact_status(${xid}::text::xid8) AS status`;
      if (transaction.status === 'committed') committed.push(transition);
      else expect(transaction.status).toBe('aborted');
    }
    return committed;
  }

  const afterInsert = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
  let writer: ExtendedPrismaClient | undefined;
  const command = new ApprovalCommand({
    env,
    prisma,
    clock,
    access: api.get(ProcurementAccess),
    store: api.get(IdempotencyStore),
    memberships: {
      read: async () => ({
        memberships: [{ organizationId: authorityOrganizationId, roles: [role] }],
        asOf: T0.toISOString(),
      }),
    },
    prepare: async (scope) => {
      const [prior] = await decisions();
      const observed = prior
        ? {
            ...round,
            status: prior.status,
            currentStepOrder: prior.currentStepOrder,
            previous: prior.step.decision === 'APPROVED' ? [prior.step] : [],
          }
        : round;
      return {
        lockRfq: async () => scope.organizationId === organizationId && scope.rfqId === rfqId,
        lockRoundAndVerify: async () =>
          scope.id === target.id && scope.authorityOrganizationId === authorityOrganizationId
            ? {
                round: observed,
                selection,
                opened,
                evaluatedAt: new Date(opened.receivedAt),
                standingAsOf: opened.receivedAt,
                qualifiedIds: [selection.quotationId],
              }
            : null,
      };
    },
    record: async (tx, scope, transition) => {
      expect(scope).toMatchObject({
        ...target,
        authorityOrganizationId,
        actor: transition.step.actor,
      });
      const [transaction] = await tx.$queryRaw<
        { xid: string }[]
      >`SELECT pg_current_xact_id()::text AS xid`;
      attempts.push({ xid: transaction.xid, transition });
      writer = tx;
      return 1;
    },
    issue: jest.fn(),
    enqueueAudit: async (tx, audit) => {
      expect(tx).toBe(writer);
      await enqueue(tx, audit);
      expect(await tx.outboxMessage.count({ where })).toBe(1);
      await afterInsert();
    },
    auditRefusal: jest.fn().mockResolvedValue(undefined),
  });

  function execute(
    decision: 'GRANT' | 'REJECT',
    actor: RequestContext = context,
  ): ReturnType<ApprovalCommand['execute']> {
    return runWithContext(actor, () =>
      command.execute(
        target,
        { decision, reason: 'دلیل محرمانه' },
        idempotentRequest({ 'idempotency-key': requestKey }),
      ),
    );
  }

  return {
    organizationId,
    authorityOrganizationId,
    rfqId,
    target,
    context,
    execute,
    decisions,
    afterInsert,
    events: () =>
      prisma.client.outboxMessage.findMany({
        where: {
          organizationId: { in: [organizationId, authorityOrganizationId] },
          OR: [{ aggregateId: target.id }, { partitionKey: rfqId }],
        },
      }),
    sequence: () =>
      prisma.client.outboxStreamSequence.findUnique({ where: { topic_partitionKey: stream } }),
    claims: (actor: RequestContext & { organizationId: string } = context) =>
      // Resolve the lazy Prisma query while the acting organization is still in scope.
      runWithContext(
        actor,
        async () =>
          await prisma.client.idempotencyKey.findMany({
            where: { organizationId: actor.organizationId, key: requestKey },
            select: { state: true, responseStatus: true },
          }),
      ),
  };
}

describe('isolated approval decisions on the buyer RFQ stream', () => {
  let h: RfqHarness;
  beforeAll(async () => {
    h = await startRfqApi();
    h.clock.set(T0);
  });
  afterAll(async () => {
    await h?.close();
  });

  it.each([
    ['GRANT', 'APPROVED'],
    ['REJECT', 'REJECTED'],
  ] as const)('replays %s without another step, receipt or event', async (input, decision) => {
    const f = fixture(h);
    const { context, organizationId, authorityOrganizationId, rfqId } = f;
    const receipt = { approvalId: f.target.id, stepOrder: 1, decision };
    await expect(f.execute(input)).resolves.toStrictEqual(receipt);
    await expect(
      f.execute(input, { ...context, requestId: ulid(), correlationId: ulid() }),
    ).resolves.toStrictEqual(receipt);
    expect(await f.decisions()).toMatchObject([{ status: decision, step: { decision } }]);
    expect(await f.claims()).toStrictEqual([{ state: 'COMPLETED', responseStatus: 200 }]);
    expect(await f.sequence()).toMatchObject({ nextSeq: 2n });
    const rows = await f.events();
    expect(rows).toHaveLength(1);
    const [row] = rows;
    const metadata = {
      eventName: action,
      aggregateType: PURCHASE_ORDER_APPROVAL_AGGREGATE,
      aggregateId: receipt.approvalId,
      correlationId: context.correlationId,
    };
    expect(row).toMatchObject({
      ...metadata,
      organizationId,
      topic: PROCUREMENT_TOPIC,
      partitionKey: rfqId,
      streamSeq: 1n,
      createdAt: T0,
      publishedAt: null,
    });
    const envelope = eventEnvelopeSchema.parse(row.payload);
    expect(envelope).toMatchObject({
      ...metadata,
      eventId: row.id,
      tenantId: organizationId,
      streamKey: rfqId,
      streamSeq: 1,
      occurredAt: T0.toISOString(),
      producer: SERVICE_NAME,
      actor: { type: 'USER', id: context.userId },
    });
    expect(PROCUREMENT_APPROVAL_EVENT_SCHEMAS[action].parse(envelope.payload)).toStrictEqual({
      action: 'DECIDED',
      ...receipt,
      organizationId,
      authorityOrganizationId,
      rfqId,
      actorId: context.userId,
      decidedAt: T0.toISOString(),
      requestId: context.requestId,
      correlationId: context.correlationId,
    });
  });

  it('denies a same-key replay from the buyer without authority membership', async () => {
    const f = fixture(h);
    await f.execute('GRANT');
    const buyer = {
      ...f.context,
      organizationId: f.organizationId,
      organizationIds: [f.organizationId],
      requestId: ulid(),
      correlationId: ulid(),
    };
    await expect(f.execute('GRANT', buyer)).rejects.toMatchObject({ status: 404 });
    expect(await f.claims(buyer)).toEqual([]);
    expect(await f.claims()).toHaveLength(1);
    expect(await f.decisions()).toHaveLength(1);
    expect(await f.events()).toMatchObject([{ organizationId: f.organizationId, streamSeq: 1n }]);
    expect(await f.sequence()).toMatchObject({ nextSeq: 2n });
  });

  it('rolls back the step, claim, outbox insert and allocation together before same-key retry', async () => {
    const f = fixture(h);
    const failure = new Error('test enqueue failure');
    f.afterInsert.mockRejectedValueOnce(failure);
    await expect(f.execute('GRANT')).rejects.toBe(failure);
    expect(await f.decisions()).toEqual([]);
    expect(await f.claims()).toEqual([]);
    expect(await f.events()).toEqual([]);
    expect(await f.sequence()).toBeNull();

    await expect(f.execute('GRANT')).resolves.toStrictEqual({
      approvalId: f.target.id,
      stepOrder: 1,
      decision: 'APPROVED',
    });
    expect(await f.decisions()).toHaveLength(1);
    expect(await f.events()).toMatchObject([{ streamSeq: 1n }]);
    expect(await f.sequence()).toMatchObject({ nextSeq: 2n });
  });
});
