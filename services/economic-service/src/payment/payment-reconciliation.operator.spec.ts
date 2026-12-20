import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { ECONOMIC_EVENTS } from '../events/events';
import { Prisma } from '../generated/prisma';
import { IdempotentAnswer } from '../shared/idempotency';
import { listEscalatedReconciliationsQuerySchema } from './dto';
import { MockPaymentProvider } from './mock.provider';
import {
  PaymentReconciliationOperator,
  type ResolutionView,
} from './payment-reconciliation.operator';

const organizationId = 'sample-organization';
const issuer = 'https://issuer.test';
const resolver = createSystemContext({
  correlationId: 'sample-reconciliation',
  authType: 'USER',
  roles: ['SYSTEM_ADMIN'],
  organizationId,
  organizationIds: [organizationId],
  userId: 'sample-resolver',
  platformUserId: true,
  issuer,
  subject: 'sample-resolver-subject',
});
const intent = {
  id: 'sample-intent',
  organizationId,
  status: 'CAPTURED',
  createdBy: 'sample-creator',
  createdByIssuer: issuer,
  createdBySubject: 'sample-creator-subject',
  walletId: 'sample-wallet',
  amountMinor: 2300n,
  currency: 'IRR',
};
const proposed = {
  id: 'sample-resolution',
  paymentIntentId: intent.id,
  organizationId,
  taskId: 'sample-task',
  status: 'PENDING_APPROVAL',
  fourEyes: true,
  proposedBy: 'sample-proposer',
  proposedByIssuer: issuer,
  proposedBySubject: 'sample-proposer-subject',
  proposedAt: new Date(),
  providerOutcome: 'REFUNDED',
  evidenceReference: 'sample-evidence',
  reason: 'Refund confirmed',
};
const binding = { id: proposed.taskId, organizationId, paymentIntentId: intent.id };

function fixture(taskBinding: typeof binding | null = binding) {
  const task = { ...taskBinding, kind: 'REFUND', attempts: 1 };
  const findTask = jest.fn().mockResolvedValue(task);
  if (!taskBinding) {
    findTask.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('No matching task', {
        code: 'P2025',
        clientVersion: 'sample',
      }),
    );
  }
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const tx = {
    paymentIntent: { findFirstOrThrow: jest.fn().mockResolvedValue(intent) },
    paymentReconciliationResolution: {
      findFirst: jest.fn().mockResolvedValue(proposed),
      updateMany,
    },
    paymentReconciliationTask: { findFirstOrThrow: findTask },
  };
  const apply = jest.fn().mockResolvedValue({ action: 'RECORD_REFUNDED', resolution: 'REFUNDED' });
  const enqueue = jest.fn();
  const respond = jest.fn();
  const answer = new IdempotentAnswer<ResolutionView>(respond, jest.fn());
  const tasks = { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) };
  const operator = new PaymentReconciliationOperator(
    ...([
      {
        client: { paymentReconciliationTask: tasks },
        transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
      },
      { lockIntent: jest.fn().mockResolvedValue(intent.status) },
      { apply },
      { operatorOwnershipOf: jest.fn().mockReturnValue({}) },
      {},
      { enqueue },
      new MockPaymentProvider(),
      { ECONOMIC_PAYMENT_RECONCILIATION_RESOLVER_ROLES: resolver.roles },
    ] as unknown as ConstructorParameters<typeof PaymentReconciliationOperator>),
  );
  const decide = (action: 'approve' | 'reject') =>
    runWithContext(resolver, () => operator[action](intent.id, proposed.id, 'Reviewed', answer));
  const list = (query: unknown, actor = resolver) =>
    runWithContext(actor, () =>
      operator.listEscalated(listEscalatedReconciliationsQuerySchema.parse(query)),
    );
  return { list, tasks, decide, tx, task, findTask, updateMany, apply, enqueue, respond };
}

describe('escalations awaiting review', () => {
  it.each(['REFUND', 'UNCREDITED_REFUND'])(
    'scopes both cursor and page to pending %s tasks',
    async (kind) => {
      const { list, tasks } = fixture();
      const cursor = proposed.taskId;
      tasks.findFirst.mockResolvedValue({ id: cursor, escalatedAt: new Date() });
      await list({ kind, awaitingReview: 'true', cursor, limit: '1' });
      const scope = {
        kind,
        organizationId,
        status: 'ESCALATED',
        resolutions: { some: { organizationId, status: 'PENDING_APPROVAL' } },
      };
      expect(tasks.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ ...scope, id: cursor }) }),
      );
      expect(tasks.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining(scope), take: 2 }),
      );
    },
  );

  it('stops before paging when a cursor no longer matches', async () => {
    const { list, tasks } = fixture();
    tasks.findFirst.mockResolvedValue(null);
    await expect(list({ awaitingReview: 'true', cursor: proposed.taskId })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    expect(tasks.findMany).not.toHaveBeenCalled();
  });

  it.each([{}, { awaitingReview: 'false' }])('keeps the full queue for %j', async (query) => {
    const { list, tasks } = fixture();
    await list(query);
    expect(tasks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.not.objectContaining({ resolutions: expect.anything() }),
      }),
    );
  });

  it('rejects invalid or repeated kinds instead of widening the queue', () => {
    for (const kind of ['', 'refund', 'CAPTURE', ['REFUND', 'UNCREDITED_REFUND']]) {
      expect(listEscalatedReconciliationsQuerySchema.safeParse({ kind }).success).toBe(false);
    }
  });

  it('rejects ambiguous flags instead of returning the full queue', () => {
    for (const awaitingReview of ['', '1', 'TRUE', ['true', 'false']]) {
      expect(listEscalatedReconciliationsQuerySchema.safeParse({ awaitingReview }).success).toBe(
        false,
      );
    }
  });

  it('denies a resolver with the auditor role even before looking up a cursor', async () => {
    const { list, tasks } = fixture();
    const actor = { ...resolver, roles: [...resolver.roles, 'AUDITOR'] };
    await expect(
      list({ kind: 'REFUND', awaitingReview: 'true', cursor: proposed.taskId }, actor),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(tasks.findFirst).not.toHaveBeenCalled();
    expect(tasks.findMany).not.toHaveBeenCalled();
  });
});

describe.each(['approve', 'reject'] as const)('reconciliation operator %s', (action) => {
  it.each([
    ['another intent in the same organization', { ...binding, paymentIntentId: 'other-intent' }],
    ['another organization', { ...binding, organizationId: 'other-organization' }],
    ['another task on the same intent', { ...binding, id: 'other-task' }],
    ['a missing task', null],
  ] as const)('refuses %s before any effect', async (_, taskBinding) => {
    const { decide, findTask, updateMany, apply, enqueue, respond } = fixture(taskBinding);
    await expect(decide(action)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(findTask).toHaveBeenCalledWith({ where: binding });
    expect(updateMany).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
  });

  it('decides a matching pending proposal once and stores its answer', async () => {
    const { decide, tx, task, findTask, updateMany, apply, enqueue, respond } = fixture();
    const status = action === 'approve' ? 'APPROVED' : 'REJECTED';
    const result = await decide(action);
    expect(findTask).toHaveBeenCalledWith({ where: binding });
    expect(result).toMatchObject({
      id: proposed.id,
      taskId: task.id,
      paymentIntentId: intent.id,
      status,
      decidedBy: resolver.userId,
    });
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: proposed.id, organizationId, status: 'PENDING_APPROVAL' },
      data: expect.objectContaining({ status, decidedBy: resolver.userId }),
    });
    expect(respond).toHaveBeenCalledWith(tx, result);
    if (action === 'approve') {
      expect(apply).toHaveBeenCalledTimes(1);
      expect(apply).toHaveBeenCalledWith(
        tx,
        task,
        expect.anything(),
        null,
        expect.anything(),
        intent,
      );
      expect(enqueue).not.toHaveBeenCalled();
    } else {
      expect(apply).not.toHaveBeenCalled();
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          eventName: ECONOMIC_EVENTS.PAYMENT_RECONCILIATION_OPERATOR_ACTION,
          organizationId,
          aggregateId: intent.id,
          payload: expect.objectContaining({
            action: status,
            resolutionId: proposed.id,
            kind: task.kind,
          }),
        }),
      );
    }
  });
});
