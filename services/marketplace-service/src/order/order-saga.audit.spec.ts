import { createSystemContext, RastaError, runWithContext } from '@rasta/nest-common';
import { MockActivityEnvironment } from '@temporalio/testing';
import type { EconomicClient } from '../economic/economic.client';
import { createActivities } from '../temporal/activities';
import { FINAL_ANSWER_CONTRACT } from '../temporal/economic-refusal';
import type { EventPublisher } from '../events/publisher';
import { MARKETPLACE_EVENTS, validateMarketplacePayload } from '../events/events';
import type { PrismaService } from '../prisma/prisma.service';
import { ECONOMIC_SERVICE, type MarketplaceEnv } from '../config/env';
import type { HierarchyQuestion } from '../organization/organization-hierarchy';
import type { OrderStatus, OrderStatusHistory, Prisma } from '../generated/prisma';
import { type LockedOrderRow, OrderRepository, type SagaStep } from './order.repository';
import { OrderService, SAGA_CLOCK_SKEW_MS } from './order.service';

/**
 * The saga's internal transitions are audited (AGENTS.md S-06, global audit
 * L7-14): holding funds, failing to, starting a settlement attempt and
 * failing one. Each moved the order and published nothing; each now records
 * exactly one event in the transition's own transaction, under the buyer's
 * tenant — and none when the step changed nothing.
 *
 * That the event and the row commit together is proven against PostgreSQL in
 * `test/audit-records.int-spec.ts`.
 */

const BUYER = 'ORG-BUYER';
type HistoryWrite = Omit<OrderStatusHistory, 'occurredAt'>;
type DisputeWrite = Prisma.OrderDisputeUncheckedCreateInput;

function order(overrides: Partial<LockedOrderRow> = {}): LockedOrderRow {
  return {
    id: 'ORD_1',
    organizationId: BUYER,
    supplierOrganizationId: 'ORG-SUPPLIER',
    status: 'PENDING',
    totalAmountMinor: 500000n,
    currency: 'IRR',
    economicTransactionId: null,
    correlationId: 'COR_1',
    cancellationCause: null,
    fulfilledAt: null,
    receiptConfirmed: false,
    ...overrides,
  };
}

let steps = 0;
/** A step of its own, as each separately scheduled activity has (D-053). */
const sagaStep = (): SagaStep => ({
  key: `order-ORD_1/run-1/${++steps}`,
  scheduledAt: new Date('2026-10-15T10:00:00Z'),
});

function harness(
  row: LockedOrderRow,
  recorded: { result: unknown } | null = null,
  /** Whether the order's history holds the step's own row (D-053, old workers). */
  inHistory = false,
) {
  const enqueued: Array<{
    tx: unknown;
    eventName: string;
    organizationId: string;
    payload: unknown;
  }> = [];
  // Keep attempted writes visible to Jest, but expose effects to a retry only on commit.
  const pending: (() => void)[] = [];
  const committed = {
    updates: [] as Prisma.OrderUpdateArgs[],
    releases: 0,
    events: 0,
    history: [] as HistoryWrite[],
    steps: new Map<string, { result: unknown }>(),
  };
  const historyReply = jest.fn((data: HistoryWrite): HistoryWrite | null => ({ ...data }));
  const tx = {
    order: {
      update: jest.fn(async (args: Prisma.OrderUpdateArgs) => {
        pending.push(() => committed.updates.push(args));
      }),
    },
    orderStatusHistory: {
      create: jest.fn(async ({ data }: { data: HistoryWrite }) => {
        pending.push(() => committed.history.push(data));
        return historyReply(data);
      }),
    },
    orderDispute: {
      create: jest.fn(({ data }: { data: DisputeWrite }): DisputeWrite | null => ({
        ...data,
        raisedFromStatus: row.status,
      })),
      update: jest.fn(async () => undefined),
    },
    fulfillment: { findFirst: jest.fn(async (): Promise<{ id: string } | null> => null) },
    orderLine: { findMany: jest.fn(async () => [{ offerId: 'OFR_1', quantity: 3 }]) },
  };
  const prisma = {
    transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => {
      try {
        const result = await fn(tx);
        for (const commit of pending) commit();
        return result;
      } finally {
        pending.length = 0;
      }
    }),
  } as unknown as PrismaService;
  const orders = new OrderRepository(prisma);
  const repository = {
    lockOrder: jest.fn(async () => row),
    openSagaCall: jest.fn(async () => ({ generation: 1, started: true })),
    recordHistory: jest.fn(orders.recordHistory.bind(orders)),
    restoreAvailability: jest.fn(async () => {
      pending.push(() => committed.releases++);
    }),
    findSagaStep: jest.fn(
      async (_tx: unknown, _order: unknown, step: SagaStep) =>
        recorded ?? committed.steps.get(step.key) ?? null,
    ),
    recordSagaStep: jest.fn(
      async (...[, , step, , result]: Parameters<OrderRepository['recordSagaStep']>) => {
        pending.push(() => committed.steps.set(step.key, { result }));
      },
    ),
    hasSagaHistorySince: jest.fn(async () => inHistory),
  } as unknown as OrderRepository;
  const events = {
    enqueue: jest.fn(
      async (
        client: unknown,
        input: { eventName: string; organizationId: string; payload: unknown },
      ) => {
        validateMarketplacePayload(input.eventName as never, input.payload);
        enqueued.push({ tx: client, ...input });
        pending.push(() => committed.events++);
      },
    ),
  } as unknown as EventPublisher;

  const assertSimulated = jest.fn(async (_organizationId: string): Promise<void> => undefined);
  const withinVersion = jest.fn<ReturnType<HierarchyQuestion['withinVersion']>, [string, string]>(
    () => Promise.reject(new Error('unexpected hierarchy question')),
  );
  const service = new OrderService(
    prisma,
    repository,
    events,
    {} as MarketplaceEnv,
    { withinVersion },
    { assertEligible: () => Promise.reject(new Error('unexpected standing read')) },
    { assertSimulated },
  );
  const asSaga = <T>(fn: () => Promise<T>) =>
    runWithContext(
      createSystemContext({
        correlationId: 'COR_1',
        callerService: 'marketplace-service',
        organizationId: BUYER,
      }),
      fn,
    );

  return {
    tx,
    committed,
    historyReply,
    enqueued,
    service,
    asSaga,
    repository,
    assertSimulated,
    withinVersion,
  };
}

const parties = {
  orderId: 'ORD_1',
  buyerOrganizationId: BUYER,
  supplierOrganizationId: 'ORG-SUPPLIER',
  totalAmountMinor: '500000',
  currency: 'IRR',
};

describe('mirrored obligation dispute', () => {
  const reason = 'The delivered parts do not match the order.';
  const economicId = 'DSP_ECONOMIC';

  it.each([
    ['missing row', null],
    ['id', { id: economicId }],
    ['orderId', { orderId: 'ORD_OTHER' }],
    ['organizationId', { organizationId: 'ORG-OTHER' }],
    ['origin', { raisedFromStatus: 'CONFIRMED' }],
    ['missing origin', { raisedFromStatus: null }],
    ['status', { status: 'RESOLVED_SETTLE' }],
    ['reason', { reason: 'Different private reason' }],
    ['actor', { raisedBy: 'USR_OTHER' }],
  ] as const)('rejects a bad insert (%s) before registering a call', async (_, mismatch) => {
    const row = order({ status: 'RECEIPT_CONFIRMED', receiptConfirmed: true });
    const h = harness(row);
    h.tx.orderDispute.create.mockImplementationOnce(
      ({ data }) => mismatch && Object.assign(data, { raisedFromStatus: row.status }, mismatch),
    );
    await expect(
      h.asSaga(() => h.service.markObligationDisputed(row.id, reason, sagaStep(), economicId)),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(h.tx.orderDispute.create).toHaveBeenCalledTimes(1);
    expect(h.repository.openSagaCall).not.toHaveBeenCalled();
    expect(h.tx.order.update).not.toHaveBeenCalled();
    expect(h.repository.recordHistory).not.toHaveBeenCalled();
    expect(h.repository.recordSagaStep).not.toHaveBeenCalled();
    expect(h.enqueued).toHaveLength(0);
  });

  it('registers and publishes the local dispute once across a step retry', async () => {
    const row = order({ status: 'RECEIPT_CONFIRMED', receiptConfirmed: true });
    const h = harness(row);
    const step = sagaStep();
    const run = () =>
      h.asSaga(() => h.service.markObligationDisputed(row.id, reason, step, economicId));
    const filed = await run();
    await expect(run()).resolves.toStrictEqual(filed);
    expect(h.tx.orderDispute.create).toHaveBeenCalledTimes(1);
    const { id } = h.tx.orderDispute.create.mock.calls[0]![0].data;
    expect(id).toMatch(/^DSP_/);
    expect(id).not.toEqual(economicId);
    expect(filed).toEqual({ status: 'DISPUTED', disputeId: id, economicDisputeId: economicId });
    expect(h.repository.openSagaCall).toHaveBeenCalledTimes(1);
    expect(h.repository.openSagaCall).toHaveBeenCalledWith(
      h.tx,
      { id: row.id, organizationId: BUYER },
      'resolveObligationDispute',
      id,
      step,
    );
    expect(h.committed.events).toBe(1);
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]).toMatchObject({
      tx: h.tx,
      eventName: MARKETPLACE_EVENTS.ORDER_DISPUTED,
      organizationId: BUYER,
      payload: {
        orderId: row.id,
        buyerOrganizationId: BUYER,
        supplierOrganizationId: row.supplierOrganizationId,
        disputeId: id,
        reason,
        raisedBy: ECONOMIC_SERVICE,
      },
    });
  });
});

describe.each(['TRANSITION', 'REMINDER'] as const)('%s history integrity', (kind) => {
  const transition = kind === 'TRANSITION';
  const fromStatus = transition ? 'PENDING' : 'CONFIRMED';
  const toStatus = transition ? 'FAILED' : fromStatus;
  const reason = transition
    ? 'private refusal'
    : 'The configured window elapsed and the order is still waiting';

  it.each<[string, Partial<HistoryWrite> | null]>([
    ['missing row', null],
    ['id', { id: 'OSH_OTHER' }],
    ['organizationId', { organizationId: 'ORG-OTHER' }],
    ['orderId', { orderId: 'ORD_OTHER' }],
    ['kind', { kind: transition ? 'REMINDER' : 'TRANSITION' }],
    ['fromStatus', { fromStatus: 'DISPUTED' }],
    ['toStatus', { toStatus: 'COMPLETED' }],
    ['reason', { reason: null }],
    ['actorId', { actorId: 'OTHER' }],
    ['actorType', { actorType: 'USER' }],
    ['correlationId', { correlationId: 'COR_OTHER' }],
  ])('rolls back on %s and commits once across retries', async (_, mismatch) => {
    const row = order({ status: fromStatus });
    const h = harness(row);
    const step = sagaStep();
    const run = () =>
      h.asSaga<OrderStatus | boolean>(() =>
        transition
          ? h.service.markFailed(row.id, reason, step)
          : h.service.recordReminder(row.id, step, 'CONFIRMED'),
      );
    // Mutate the very object passed to Prisma to catch an aliased expectation.
    h.historyReply.mockImplementationOnce((data) => mismatch && Object.assign(data, mismatch));

    await expect(run()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Order history could not be verified',
    });
    expect(h.tx.order.update).toHaveBeenCalledTimes(1);
    expect(h.repository.recordSagaStep).not.toHaveBeenCalled();
    expect(h.repository.restoreAvailability).toHaveBeenCalledTimes(transition ? 1 : 0);
    expect(h.enqueued).toHaveLength(transition ? 1 : 0);
    expect(h.committed).toEqual({
      updates: [],
      releases: 0,
      events: 0,
      history: [],
      steps: new Map(),
    });

    const answer = transition ? toStatus : true;
    await expect(run()).resolves.toBe(answer);
    await expect(run()).resolves.toBe(answer);
    expect(h.tx.orderStatusHistory.create).toHaveBeenCalledTimes(2);
    expect(h.committed.history).toEqual([
      {
        id: expect.stringMatching(/^OSH_/),
        organizationId: BUYER,
        orderId: row.id,
        kind,
        fromStatus,
        toStatus,
        reason,
        actorId: 'marketplace-service',
        actorType: 'SERVICE',
        correlationId: 'COR_1',
      },
    ]);
    expect(h.committed.updates).toHaveLength(1);
    expect(h.committed.updates[0]).toMatchObject({
      where: { id: row.id, organizationId: BUYER },
      data: transition ? { status: toStatus } : { reminderCount: { increment: 1 } },
    });
    expect(h.committed.releases).toBe(transition ? 1 : 0);
    expect(h.committed.events).toBe(transition ? 1 : 0);
    expect(h.repository.recordSagaStep).toHaveBeenCalledTimes(1);
    expect(h.committed.steps.get(step.key)).toEqual({
      result: transition ? { status: toStatus } : true,
    });
  });
});

describe('stock under compensation', () => {
  const fulfilledAt = new Date('2026-10-14T10:00:00Z');

  it('releases the reservation when funding fails before fulfillment', async () => {
    const row = order();
    const h = harness(row);
    await expect(h.asSaga(() => h.service.markFailed(row.id, 'refused', sagaStep()))).resolves.toBe(
      'FAILED',
    );
    expect(h.repository.restoreAvailability).toHaveBeenCalledWith(
      h.tx,
      [{ offerId: 'OFR_1', quantity: 3 }],
      row.supplierOrganizationId,
    );
  });

  it('propagates a failed fulfillment lookup without recording a completed step', async () => {
    const row = order({ status: 'CANCELLING' });
    const h = harness(row);
    const failure = new Error('lookup unavailable');
    h.tx.fulfillment.findFirst.mockRejectedValue(failure);
    await expect(
      h.asSaga(() => h.service.markCancelled(row.id, 'cancel', sagaStep())),
    ).rejects.toBe(failure);
    expect(h.repository.restoreAvailability).not.toHaveBeenCalled();
    expect(h.repository.recordSagaStep).not.toHaveBeenCalled();
    expect(h.enqueued).toEqual([]);
  });

  it.each(['BUYER', 'SUPPLIER'])('releases an unfulfilled %s cancellation once', async (cause) => {
    const row = order({ status: 'CANCELLING', cancellationCause: cause });
    const h = harness(row);
    const step = sagaStep();
    const cancel = () => h.asSaga(() => h.service.markCancelled(row.id, 'cancel', step));
    await expect(cancel()).resolves.toBe('CANCELLED');
    jest.mocked(h.repository.findSagaStep).mockResolvedValue({ result: { status: 'CANCELLED' } });
    await expect(cancel()).resolves.toBe('CANCELLED');

    const where = { orderId: row.id, organizationId: BUYER };
    expect(h.tx.fulfillment.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(h.tx.orderLine.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(h.repository.restoreAvailability).toHaveBeenCalledTimes(1);
    expect(h.repository.restoreAvailability).toHaveBeenCalledWith(
      h.tx,
      [{ offerId: 'OFR_1', quantity: 3 }],
      row.supplierOrganizationId,
    );
    expect(h.enqueued).toHaveLength(1);
    expect(h.repository.recordHistory).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['before receipt', fulfilledAt, false],
    ['after receipt', fulfilledAt, true],
    ['with only receipt evidence', null, true],
    ['with only the fulfillment record', null, false],
  ] as const)('closes a dispute refund %s without restocking', async (_, timestamp, received) => {
    const row = order({
      status: 'CANCELLING',
      cancellationCause: 'SUPPLIER',
      fulfilledAt: timestamp,
      receiptConfirmed: received,
    });
    const h = harness(row);
    if (!timestamp && !received) h.tx.fulfillment.findFirst.mockResolvedValue({ id: 'FUL_1' });
    const cancel = () => h.asSaga(() => h.service.markCancelled(row.id, 'RESTOCK', sagaStep()));
    await expect(cancel()).resolves.toBe('CANCELLED');
    row.status = 'CANCELLED';
    await expect(cancel()).resolves.toBe('CANCELLED');
    expect(h.tx.orderLine.findMany).not.toHaveBeenCalled();
    expect(h.repository.restoreAvailability).not.toHaveBeenCalled();
    expect(h.repository.recordHistory).toHaveBeenCalledTimes(1);
    expect(h.enqueued).toEqual([
      expect.objectContaining({
        eventName: MARKETPLACE_EVENTS.ORDER_CANCELLED,
        organizationId: BUYER,
      }),
    ]);
  });
});

describe('the saga’s transitions are audited', () => {
  it('rejects a reason added only to the returned row when the transition has none', async () => {
    const h = harness(order({ status: 'RECEIPT_CONFIRMED' }));
    h.historyReply.mockImplementationOnce((data) => ({ ...data, reason: 'unexpected text' }));
    await expect(h.asSaga(() => h.service.markSettling('ORD_1', sagaStep()))).rejects.toMatchObject(
      {
        code: 'INTERNAL_ERROR',
        message: 'Order history could not be verified',
      },
    );
    expect(h.historyReply).toHaveBeenCalledWith(expect.objectContaining({ reason: null }));
    expect(h.committed.history).toEqual([]);
    expect(h.committed.events).toBe(0);
  });

  it.each<
    [
      string,
      OrderStatus,
      (s: OrderService) => Promise<OrderStatus>,
      string,
      Record<string, unknown>,
    ]
  >([
    [
      'markFundsHeld',
      'PENDING',
      (s) => s.markFundsHeld('ORD_1', 'TXN_1', sagaStep()),
      MARKETPLACE_EVENTS.ORDER_FUNDS_HELD,
      { transactionId: 'TXN_1', status: 'FUNDS_HELD' },
    ],
    [
      'markFailed',
      'PENDING',
      (s) => s.markFailed('ORD_1', 'wallet empty', sagaStep()),
      MARKETPLACE_EVENTS.ORDER_FAILED,
      {},
    ],
    [
      'markSettling',
      'RECEIPT_CONFIRMED',
      (s) => s.markSettling('ORD_1', sagaStep()),
      MARKETPLACE_EVENTS.ORDER_SETTLEMENT_STARTED,
      {},
    ],
    [
      'markSettlementFailed',
      'SETTLING',
      (s) => s.markSettlementFailed('ORD_1', sagaStep()),
      MARKETPLACE_EVENTS.ORDER_SETTLEMENT_FAILED,
      {},
    ],
  ])(
    '%s records exactly one event, in its transaction, under the buyer',
    async (_step, from, step, eventName, extra) => {
      const h = harness(order({ status: from }));

      await h.asSaga(() => step(h.service));

      expect(h.enqueued).toEqual([
        {
          tx: h.tx,
          eventName,
          aggregateId: 'ORD_1',
          organizationId: BUYER,
          payload: expect.objectContaining({ ...parties, ...extra }),
        },
      ]);
    },
  );

  it('does not put the failure reason on ORDER_FAILED', async () => {
    const h = harness(order({ status: 'PENDING' }));

    await h.asSaga(() =>
      h.service.markFailed('ORD_1', 'connect ECONNREFUSED economic:3112', sagaStep()),
    );

    expect(JSON.stringify(h.enqueued[0].payload)).not.toContain('ECONNREFUSED');
  });

  it('records the hold on an order the buyer cancelled meanwhile, as CANCELLING', async () => {
    // The money is held either way, and that is the fact recorded.
    const h = harness(order({ status: 'CANCELLING' }));

    await expect(
      h.asSaga(() => h.service.markFundsHeld('ORD_1', 'TXN_1', sagaStep())),
    ).resolves.toBe('CANCELLING');

    expect(h.enqueued).toEqual([
      expect.objectContaining({
        eventName: MARKETPLACE_EVENTS.ORDER_FUNDS_HELD,
        payload: expect.objectContaining({ transactionId: 'TXN_1', status: 'CANCELLING' }),
      }),
    ]);
  });

  it('records nothing when a retry re-runs a hold already recorded on a cancelling order', async () => {
    const h = harness(order({ status: 'CANCELLING', economicTransactionId: 'TXN_1' }));

    await h.asSaga(() => h.service.markFundsHeld('ORD_1', 'TXN_1', sagaStep()));

    expect(h.enqueued).toEqual([]);
  });

  it.each<[string, OrderStatus, (s: OrderService) => Promise<OrderStatus>]>([
    ['a retried hold', 'FUNDS_HELD', (s) => s.markFundsHeld('ORD_1', 'TXN_1', sagaStep())],
    ['a retried failure', 'FAILED', (s) => s.markFailed('ORD_1', 'wallet empty', sagaStep())],
    [
      'a settlement that yields to a dispute',
      'DISPUTED',
      (s) => s.markSettling('ORD_1', sagaStep()),
    ],
  ])('records nothing for %s', async (_label, current, step) => {
    const h = harness(order({ status: current }));

    await h.asSaga(() => step(h.service));

    expect(h.enqueued).toEqual([]);
  });
});

describe('reminders under the order lock', () => {
  it.each([true, false])(
    'replays the reminder activity decision %s across attempts',
    async (recorded) => {
      const row = order({ status: recorded ? 'CONFIRMED' : 'DISPUTED' });
      const h = harness(row);
      jest.spyOn(h.service, 'describe').mockImplementation(async () => ({
        ...parties,
        id: row.id,
        status: row.status,
        receiptConfirmed: false,
        economicTransactionId: 'TXN_TEST',
        correlationId: row.correlationId,
      }));
      const activities = createActivities({ orders: h.service, economic: {} as EconomicClient });
      const scheduledAt = new Date('2026-10-14T10:00:00Z');
      const step = { key: `order-${row.id}/run-1/saga-step-4`, scheduledAt };
      const run = (attempt: number): Promise<boolean> =>
        new MockActivityEnvironment({
          workflowExecution: { workflowId: `order-${row.id}`, runId: 'run-1' },
          activityId: 'saga-step-4',
          scheduledTimestampMs: scheduledAt.getTime(),
          attempt,
        }).run(() => activities.recordReminder(row.id, 'CONFIRMED'));

      await expect(run(1)).resolves.toBe(recorded);
      expect(h.repository.recordSagaStep).toHaveBeenCalledWith(
        h.tx,
        row,
        step,
        'recordReminder',
        recorded,
      );
      row.status = recorded ? 'COMPLETED' : 'CONFIRMED';
      jest.mocked(h.repository.findSagaStep).mockResolvedValue({ result: recorded });
      await expect(run(2)).resolves.toBe(recorded);
      expect(h.repository.findSagaStep).toHaveBeenLastCalledWith(h.tx, row, step, 'recordReminder');
      expect(h.repository.recordSagaStep).toHaveBeenCalledTimes(1);
      expect(h.repository.recordHistory).toHaveBeenCalledTimes(recorded ? 1 : 0);
      expect(h.tx.order.update).toHaveBeenCalledTimes(recorded ? 1 : 0);
    },
  );

  it.each(['CONFIRMED', 'DISPUTED', 'RECEIPT_CONFIRMED', 'COMPLETED', 'CANCELLING'] as const)(
    'persists a skip at %s even if the order returns to the scheduled stage before retry',
    async (status) => {
      const row = order({ status });
      const h = harness(row);
      const step = sagaStep();
      const attempt = (): Promise<boolean> =>
        h.asSaga(() => h.service.recordReminder(row.id, step, 'FUNDS_HELD'));

      await expect(attempt()).resolves.toBe(false);
      expect(h.repository.lockOrder).toHaveBeenCalledWith(h.tx, row.id, BUYER);
      expect(h.repository.recordSagaStep).toHaveBeenCalledWith(
        h.tx,
        row,
        step,
        'recordReminder',
        false,
      );
      row.status = 'FUNDS_HELD';
      jest.mocked(h.repository.findSagaStep).mockResolvedValue({ result: false });
      await expect(attempt()).resolves.toBe(false);
      expect(h.repository.recordSagaStep).toHaveBeenCalledTimes(1);
      expect(h.repository.hasSagaHistorySince).not.toHaveBeenCalled();
      expect(h.tx.order.update).not.toHaveBeenCalled();
      expect(h.repository.recordHistory).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
    },
  );

  it.each(['FUNDS_HELD', 'CONFIRMED', 'AWAITING_RECEIPT_CONFIRMATION'] as const)(
    'records %s once and replays success after the order moves on',
    async (stage) => {
      const row = order({ status: stage });
      const h = harness(row);
      const step = sagaStep();
      const attempt = (): Promise<boolean> =>
        h.asSaga(() => h.service.recordReminder(row.id, step, stage));

      await expect(attempt()).resolves.toBe(true);
      expect(h.repository.recordSagaStep).toHaveBeenCalledWith(
        h.tx,
        row,
        step,
        'recordReminder',
        true,
      );
      row.status = 'DISPUTED';
      jest.mocked(h.repository.findSagaStep).mockResolvedValue({ result: true });
      await expect(attempt()).resolves.toBe(true);
      expect(h.repository.recordSagaStep).toHaveBeenCalledTimes(1);
      expect(h.tx.order.update).toHaveBeenCalledTimes(1);
      expect(h.tx.order.update).toHaveBeenCalledWith({
        where: { id: row.id, organizationId: BUYER },
        data: { reminderCount: { increment: 1 }, lastReminderAt: expect.any(Date) },
      });
      expect(h.repository.recordHistory).toHaveBeenCalledTimes(1);
      expect(h.repository.recordHistory).toHaveBeenCalledWith(
        h.tx,
        expect.objectContaining({
          organizationId: BUYER,
          orderId: row.id,
          kind: 'REMINDER',
          fromStatus: stage,
          toStatus: stage,
        }),
      );
      expect(h.enqueued).toHaveLength(0);
    },
  );

  it('replays a legacy void result without another write', async () => {
    const h = harness(order({ status: 'COMPLETED' }), { result: null });
    await expect(
      h.asSaga(() => h.service.recordReminder('ORD_1', sagaStep(), 'CONFIRMED')),
    ).resolves.toBe(true);
    expect(h.repository.recordSagaStep).not.toHaveBeenCalled();
    expect(h.tx.order.update).not.toHaveBeenCalled();
  });

  it('does not expose another buyer’s step or change their order', async () => {
    const h = harness(order({ status: 'CONFIRMED', organizationId: 'ORG-OTHER' }), {
      result: true,
    });
    await expect(
      h.asSaga(() => h.service.recordReminder('ORD_1', sagaStep(), 'CONFIRMED')),
    ).rejects.toMatchObject({ status: 404 });
    expect(h.repository.findSagaStep).not.toHaveBeenCalled();
    expect(h.repository.recordSagaStep).not.toHaveBeenCalled();
    expect(h.tx.order.update).not.toHaveBeenCalled();
    expect(h.repository.recordHistory).not.toHaveBeenCalled();
  });
});

describe('a retried saga step answers what its first attempt answered (D-053)', () => {
  it.each<[string, OrderStatus, (s: OrderService, step: SagaStep) => Promise<OrderStatus>]>([
    ['markFundsHeld', 'FUNDS_HELD', (s, step) => s.markFundsHeld('ORD_1', 'TXN_1', step)],
    ['markFailed', 'FAILED', (s, step) => s.markFailed('ORD_1', 'wallet empty', step)],
    ['markSettling', 'SETTLING', (s, step) => s.markSettling('ORD_1', step)],
    [
      'markSettlementFailed',
      'RECEIPT_CONFIRMED',
      (s, step) => s.markSettlementFailed('ORD_1', step),
    ],
    [
      'markCompleted',
      'COMPLETED',
      (s, step) =>
        s.markCompleted(
          'ORD_1',
          { settlementId: 'STL_1', commissionAmountMinor: '0', netAmountMinor: '500000' },
          step,
        ),
    ],
    ['markCancelled', 'CANCELLED', (s, step) => s.markCancelled('ORD_1', 'changed', step)],
  ])(
    '%s returns its record, wherever the order has moved since, and writes nothing',
    async (activity, recordedStatus, run) => {
      // An order no step of the saga may leave: only the record can answer.
      const h = harness(order({ status: 'DISPUTED' }), { result: { status: recordedStatus } });
      const step = sagaStep();

      await expect(h.asSaga(() => run(h.service, step))).resolves.toBe(recordedStatus);

      expect(h.repository.findSagaStep).toHaveBeenCalledWith(
        h.tx,
        expect.objectContaining({ id: 'ORD_1' }),
        step,
        activity,
      );
      expect(h.tx.order.update).not.toHaveBeenCalled();
      expect(h.repository.restoreAvailability).not.toHaveBeenCalled();
      expect(h.repository.recordHistory).not.toHaveBeenCalled();
      expect(h.repository.recordSagaStep).not.toHaveBeenCalled();
      expect(h.enqueued).toEqual([]);
    },
  );

  it.each<[string, OrderStatus, OrderStatus]>([
    ['a move', 'PENDING', 'FUNDS_HELD'],
    ['a yield', 'CANCELLING', 'CANCELLING'],
    ['an order already there', 'FUNDS_HELD', 'FUNDS_HELD'],
  ])('records %s, in the step’s own transaction', async (_label, current, answered) => {
    const h = harness(order({ status: current }));
    const step = sagaStep();

    await expect(h.asSaga(() => h.service.markFundsHeld('ORD_1', 'TXN_1', step))).resolves.toBe(
      answered,
    );

    expect(h.repository.recordSagaStep).toHaveBeenCalledWith(
      h.tx,
      expect.objectContaining({ id: 'ORD_1', organizationId: BUYER }),
      step,
      'markFundsHeld',
      { status: answered },
    );
  });

  it('records no step that was refused, so its retry is judged again', async () => {
    const h = harness(order({ status: 'CONFIRMED' }));

    await expect(h.asSaga(() => h.service.markSettling('ORD_1', sagaStep()))).rejects.toMatchObject(
      { code: 'BUSINESS_RULE_VIOLATION' },
    );
    expect(h.repository.recordSagaStep).not.toHaveBeenCalled();
  });

  it('recognises an unrecorded hold by its obligation once the order has moved on', async () => {
    // A retry whose first attempt ran before the record existed: the supplier
    // confirmed in between. economic_transaction_id is unique and written
    // only by this step, so the hold is this step's own.
    const h = harness(order({ status: 'CONFIRMED', economicTransactionId: 'TXN_1' }));

    await expect(
      h.asSaga(() => h.service.markFundsHeld('ORD_1', 'TXN_1', sagaStep())),
    ).resolves.toBe('CONFIRMED');
    expect(h.tx.order.update).not.toHaveBeenCalled();
    expect(h.enqueued).toEqual([]);
  });

  it('still refuses a hold of another obligation on an order that moved on', async () => {
    const h = harness(order({ status: 'CONFIRMED', economicTransactionId: 'TXN_1' }));

    await expect(
      h.asSaga(() => h.service.markFundsHeld('ORD_1', 'TXN_OTHER', sagaStep())),
    ).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
  });

  describe('a step applied before its record existed (old workers; Codex on #283, finding 3)', () => {
    // Each order is in a state its step would refuse, and the only evidence
    // is the history row the old worker wrote in the step's transaction.
    it.each<
      [
        string,
        OrderStatus,
        OrderStatus,
        { from: OrderStatus[]; reason: string | null },
        (s: OrderService, step: SagaStep) => Promise<OrderStatus>,
      ]
    >([
      [
        'markFundsHeld',
        'CONFIRMED',
        'FUNDS_HELD',
        { from: ['PENDING'], reason: null },
        (s, step) => s.markFundsHeld('ORD_1', 'TXN_1', step),
      ],
      [
        'markFailed',
        'CONFIRMED',
        'FAILED',
        { from: ['PENDING'], reason: 'wallet empty' },
        (s, step) => s.markFailed('ORD_1', 'wallet empty', step),
      ],
      [
        'markSettling',
        'CONFIRMED',
        'SETTLING',
        { from: ['RECEIPT_CONFIRMED'], reason: null },
        (s, step) => s.markSettling('ORD_1', step),
      ],
      [
        'markSettlementFailed',
        'DISPUTED',
        'RECEIPT_CONFIRMED',
        { from: ['SETTLING'], reason: null },
        (s, step) => s.markSettlementFailed('ORD_1', step),
      ],
      [
        'markCompleted',
        'DISPUTED',
        'COMPLETED',
        { from: ['SETTLING'], reason: null },
        (s, step) =>
          s.markCompleted(
            'ORD_1',
            { settlementId: 'STL_1', commissionAmountMinor: '0', netAmountMinor: '500000' },
            step,
          ),
      ],
      [
        'markCancelled',
        'DISPUTED',
        'CANCELLED',
        { from: ['CANCELLING'], reason: 'changed' },
        (s, step) => s.markCancelled('ORD_1', 'changed', step),
      ],
    ])(
      '%s answers from its own history row, records that answer and writes nothing else',
      async (activity, current, to, edge, run) => {
        const h = harness(order({ status: current }), null, true);
        const step = sagaStep();

        await expect(h.asSaga(() => run(h.service, step))).resolves.toBe(to);

        expect(h.repository.hasSagaHistorySince).toHaveBeenCalledWith(
          h.tx,
          expect.objectContaining({ id: 'ORD_1', organizationId: BUYER }),
          {
            kind: 'TRANSITION',
            from: edge.from,
            to,
            reason: edge.reason,
            // The activity's first scheduling, less the clock allowance.
            since: new Date(step.scheduledAt.getTime() - SAGA_CLOCK_SKEW_MS),
          },
        );
        expect(h.repository.recordSagaStep).toHaveBeenCalledWith(
          h.tx,
          expect.objectContaining({ id: 'ORD_1' }),
          step,
          activity,
          { status: to },
        );
        expect(h.tx.order.update).not.toHaveBeenCalled();
        expect(h.repository.recordHistory).not.toHaveBeenCalled();
        expect(h.enqueued).toEqual([]);
      },
    );

    it('still refuses when the history holds no row of the step since it was scheduled', async () => {
      const h = harness(order({ status: 'DISPUTED' }), null, false);

      await expect(
        h.asSaga(() => h.service.markSettlementFailed('ORD_1', sagaStep())),
      ).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
      expect(h.repository.recordSagaStep).not.toHaveBeenCalled();
    });

    it('still refuses a finished order as finished, whatever the history holds', async () => {
      // Only a later saga step finishes an order, and none runs while the saga
      // waits on this one.
      const h = harness(order({ status: 'COMPLETED' }), null, true);

      await expect(
        h.asSaga(() => h.service.markSettling('ORD_1', sagaStep())),
      ).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
      expect(h.repository.hasSagaHistorySince).not.toHaveBeenCalled();
    });

    it('does not look at the history for a step the order’s state already answers', async () => {
      const h = harness(order({ status: 'RECEIPT_CONFIRMED' }), null, true);

      await expect(h.asSaga(() => h.service.markSettling('ORD_1', sagaStep()))).resolves.toBe(
        'SETTLING',
      );
      expect(h.repository.hasSagaHistorySince).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(1);
    });

    it('counts a reminder once when its history row predates its record', async () => {
      const h = harness(order({ status: 'FUNDS_HELD' }), null, true);
      const step = sagaStep();

      await expect(
        h.asSaga(() => h.service.recordReminder('ORD_1', step, 'FUNDS_HELD')),
      ).resolves.toBe(true);

      expect(h.repository.hasSagaHistorySince).toHaveBeenCalledWith(h.tx, expect.anything(), {
        kind: 'REMINDER',
        to: 'FUNDS_HELD',
        since: new Date(step.scheduledAt.getTime() - SAGA_CLOCK_SKEW_MS),
      });
      expect(h.tx.order.update).not.toHaveBeenCalled();
      expect(h.repository.recordHistory).not.toHaveBeenCalled();
      expect(h.repository.recordSagaStep).toHaveBeenCalledWith(
        h.tx,
        expect.anything(),
        step,
        'recordReminder',
        true,
      );
    });
  });

  it('a settlement attempt yields to a dispute already resolved as a refund', async () => {
    // The step ran late: the dispute it would have yielded to has become
    // CANCELLING. The saga reads it and compensates.
    const h = harness(order({ status: 'CANCELLING' }));

    await expect(h.asSaga(() => h.service.markSettling('ORD_1', sagaStep()))).resolves.toBe(
      'CANCELLING',
    );
    expect(h.tx.order.update).not.toHaveBeenCalled();
    expect(h.enqueued).toEqual([]);
  });

  it('refuses a record that holds no order status rather than guessing one', async () => {
    const h = harness(order({ status: 'CONFIRMED' }), { result: null });

    await expect(h.asSaga(() => h.service.markSettling('ORD_1', sagaStep()))).rejects.toThrow(
      /holds no order status/,
    );
  });
});

describe.each(['SETTLE', 'REFUND'] as const)('union dispute decision %s', (outcome) => {
  const union = 'ORG-UNION';

  function decision() {
    const h = harness(order({ status: 'DISPUTED' }));
    const record = jest.fn(async () => undefined);
    const resolve = () =>
      runWithContext(
        {
          requestId: 'req',
          correlationId: 'COR_1',
          organizationId: union,
          organizationIds: [union],
          authType: 'USER',
          roles: ['UNION_ADMIN'],
          userId: 'USR-1',
          startedAt: 0,
        },
        () =>
          h.service.resolveDispute(
            'ORD_1',
            {
              disputeId: 'DSP_01JAAAAAAAAAAAAAAAAAAAAAAA',
              outcome,
              resolution: 'Parts inspected',
              responsibility: 'SUPPLIER',
            },
            record,
          ),
      );
    const expectUntouched = () => {
      expect(h.tx.orderDispute.update).not.toHaveBeenCalled();
      expect(h.tx.order.update).not.toHaveBeenCalled();
      expect(h.repository.recordHistory).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
      expect(record).not.toHaveBeenCalled();
    };
    return { ...h, resolve, expectUntouched };
  }

  it('refuses an unrelated union before probing the unavailable provider', async () => {
    const h = decision();
    h.withinVersion.mockResolvedValue(null);
    h.assertSimulated.mockRejectedValue(RastaError.upstreamUnavailable(ECONOMIC_SERVICE));

    await expect(h.resolve()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(h.withinVersion.mock.calls).toEqual([[union, BUYER]]);
    expect(h.assertSimulated).not.toHaveBeenCalled();
    h.expectUntouched();
  });

  it('propagates provider unavailability for an authorised union', async () => {
    const h = decision();
    h.withinVersion.mockResolvedValue({ hierarchyVersion: 1 });
    const refusal = RastaError.upstreamUnavailable(ECONOMIC_SERVICE);
    h.assertSimulated.mockRejectedValue(refusal);

    await expect(h.resolve()).rejects.toBe(refusal);
    expect(h.withinVersion.mock.calls).toEqual([[union, BUYER]]);
    expect(h.assertSimulated.mock.calls).toEqual([[BUYER]]);
    h.expectUntouched();
  });

  it('refuses the decision if the buyer leaves the union during the probe', async () => {
    const h = decision();
    h.withinVersion.mockResolvedValue({ hierarchyVersion: 1 });
    h.assertSimulated.mockImplementation(async () => {
      h.withinVersion.mockResolvedValue(null);
    });

    await expect(h.resolve()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(h.withinVersion.mock.calls).toEqual([
      [union, BUYER],
      [union, BUYER],
    ]);
    expect(h.assertSimulated.mock.calls).toEqual([[BUYER]]);
    h.expectUntouched();
  });
});

describe('financial order commands after a provider change', () => {
  it.each(['CONFIRM_RECEIPT', 'CANCEL', 'RESOLVE_DISPUTE'] as const)(
    'blocks %s before mutation',
    async (command) => {
      const status = {
        CONFIRM_RECEIPT: 'AWAITING_RECEIPT_CONFIRMATION',
        CANCEL: 'FUNDS_HELD',
        RESOLVE_DISPUTE: 'DISPUTED',
      } as const;
      const h = harness(order({ status: status[command] }));
      const refusal = new Error('simulation unavailable');
      h.assertSimulated.mockRejectedValue(refusal);
      const attempt = runWithContext(
        {
          requestId: 'req',
          correlationId: 'COR_1',
          organizationId: BUYER,
          organizationIds: [BUYER],
          authType: 'USER',
          roles: ['SYSTEM_ADMIN'],
          userId: 'USR-1',
          startedAt: 0,
        },
        async () => {
          if (command === 'CONFIRM_RECEIPT') return h.service.confirmReceipt('ORD_1', {});
          if (command === 'CANCEL')
            return h.service.cancel('ORD_1', { reason: 'No longer needed' });
          return h.service.resolveDispute('ORD_1', {
            disputeId: 'DSP_01JAAAAAAAAAAAAAAAAAAAAAAA',
            outcome: 'REFUND',
            resolution: 'Parts returned',
            responsibility: 'SUPPLIER',
          });
        },
      );
      await expect(attempt).rejects.toBe(refusal);
      expect(h.assertSimulated).toHaveBeenCalledWith(BUYER);
      expect(h.tx.order.update).not.toHaveBeenCalled();
      expect(h.repository.recordHistory).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
    },
  );
});

describe('an economic-service step runs once per scheduled activity (D-053)', () => {
  const buyerOrder = { id: 'ORD_1', organizationId: BUYER };
  const settled = { settlementId: 'STL_1', commissionAmountMinor: '0', netAmountMinor: '500000' };

  it.each([
    'createObligation',
    'authoriseSettlement',
    'settle',
    'compensate',
    'resolveObligationDispute',
  ] as const)('does not send or record %s without simulation', async (activity) => {
    const h = harness(order());
    const refusal = new Error('simulation unavailable');
    h.assertSimulated.mockRejectedValue(refusal);
    const call = jest.fn(async () => settled);
    await expect(h.service.onceForSaga(buyerOrder, sagaStep(), activity, call)).rejects.toBe(
      refusal,
    );
    expect(h.assertSimulated).toHaveBeenCalledWith(BUYER);
    expect(call).not.toHaveBeenCalled();
    expect(h.repository.recordSagaStep).not.toHaveBeenCalled();
  });

  it('calls once and records the answer under the step', async () => {
    const h = harness(order());
    const call = jest.fn(async () => settled);
    const step = sagaStep();

    await expect(h.service.onceForSaga(buyerOrder, step, 'settle', call)).resolves.toEqual(settled);

    expect(call).toHaveBeenCalledTimes(1);
    expect(h.repository.recordSagaStep).toHaveBeenCalledWith(
      undefined,
      buyerOrder,
      step,
      'settle',
      settled,
    );
  });

  it('answers a retry from the record, without calling economic-service', async () => {
    const h = harness(order(), { result: settled });
    h.assertSimulated.mockRejectedValue(new Error('simulation unavailable'));
    const call = jest.fn(async () => ({ ...settled, settlementId: 'STL_SECOND' }));

    await expect(h.service.onceForSaga(buyerOrder, sagaStep(), 'settle', call)).resolves.toEqual(
      settled,
    );
    expect(call).not.toHaveBeenCalled();
    expect(h.repository.recordSagaStep).not.toHaveBeenCalled();
  });

  it('answers a retry of a step that returns nothing with nothing', async () => {
    const h = harness(order(), { result: null });
    const call = jest.fn(async () => undefined);

    await expect(
      h.service.onceForSaga(buyerOrder, sagaStep(), 'authoriseSettlement', call),
    ).resolves.toBeUndefined();
    expect(call).not.toHaveBeenCalled();
  });

  it('still returns an answer it could not record: the money moved', async () => {
    const h = harness(order());
    jest.mocked(h.repository.recordSagaStep).mockRejectedValueOnce(new Error('connection lost'));

    await expect(
      h.service.onceForSaga(buyerOrder, sagaStep(), 'settle', async () => settled),
    ).resolves.toEqual(settled);
  });

  it('records nothing when economic-service refuses, so the retry asks again', async () => {
    const h = harness(order());

    await expect(
      h.service.onceForSaga(buyerOrder, sagaStep(), 'settle', async () => {
        throw new Error('economic-service unavailable');
      }),
    ).rejects.toThrow('economic-service unavailable');
    expect(h.repository.recordSagaStep).not.toHaveBeenCalled();
  });
});

describe('economic step recovery across a provider change', () => {
  const transactionId = 'TXN_1';
  const subject = { id: parties.orderId, organizationId: BUYER };
  const request = {
    orderId: parties.orderId,
    buyerOrganizationId: BUYER,
    transactionId,
    correlationId: 'COR_1',
  };

  const terms = {
    id: transactionId,
    organizationId: BUYER,
    counterpartyOrganizationId: parties.supplierOrganizationId,
    transactionType: 'MARKETPLACE_ORDER',
    sourceType: 'ORDER',
    sourceReference: subject.id,
    grossAmountMinor: '9007199254741116',
    currency: parties.currency,
  };

  function worker(
    step: SagaStep,
    attempt: number,
    economic: EconomicClient,
    started = attempt === 1,
  ) {
    const row = order({ status: 'RECEIPT_CONFIRMED', receiptConfirmed: true });
    const h = harness(row);
    jest.spyOn(h.service, 'describe').mockResolvedValue({
      ...parties,
      totalAmountMinor: terms.grossAmountMinor,
      id: row.id,
      status: row.status,
      receiptConfirmed: true,
      economicTransactionId: transactionId,
      correlationId: row.correlationId,
    });
    jest.spyOn(h.service, 'openSagaCall').mockResolvedValue({ generation: 1, started });
    const confirmRelated = jest.spyOn(h.service, 'confirmSagaCallsOn').mockResolvedValue(undefined);
    const confirm = jest.spyOn(h.service, 'confirmSagaCall').mockResolvedValue(undefined);
    jest.spyOn(h.service, 'whileOrderHeld').mockImplementation(async (_id, fn) => fn(row));
    const activities = createActivities({
      orders: h.service,
      economic,
      currentStep: () => step,
      currentAttempt: () => attempt,
    });
    return { ...h, confirm, confirmRelated, activities };
  }

  const amounts = { commissionAmountMinor: '123', netAmountMinor: '9007199254740993' };
  describe.each([
    {
      activity: 'settle',
      evidence: { status: 'SETTLED', settlement: { id: 'SET_1' }, ...amounts },
      expected: { settlementId: 'SET_1', ...amounts },
    },
    { activity: 'compensate', evidence: { status: 'REFUNDED' }, expected: undefined },
  ] as const)('$activity', ({ activity, evidence, expected }) => {
    const run = ({ activities }: ReturnType<typeof worker>) =>
      activity === 'settle'
        ? activities.settle(subject.id, transactionId)
        : activities.compensate(
            subject.id,
            transactionId,
            'cancelled',
            false,
            FINAL_ANSWER_CONTRACT,
          );

    it.each([
      ['worker restart', 2, true],
      ['new command with an unanswered predecessor', 1, false],
    ] as const)(
      'recovers a lost reply after a provider change and %s',
      async (_case, attempt, started) => {
        const step = sagaStep();
        let committed = false;
        const send = jest.fn(async () => {
          committed = true;
          throw new Error('reply lost');
        });
        const readObligation = jest.fn(async () => (committed ? { ...terms, ...evidence } : null));
        const economic = {
          settle: send,
          refund: send,
          readObligation,
        } as unknown as EconomicClient;
        const first = worker(step, 1, economic);
        await expect(run(first)).rejects.toThrow('reply lost');
        expect(first.assertSimulated).toHaveBeenCalledWith(BUYER);
        expect(readObligation).not.toHaveBeenCalled();
        expect(first.repository.recordSagaStep).not.toHaveBeenCalled();
        expect(first.confirm).not.toHaveBeenCalled();
        expect(first.confirmRelated).not.toHaveBeenCalled();

        const command = attempt === 1 ? sagaStep() : step;
        const retry = worker(command, attempt, economic, started);
        retry.assertSimulated.mockRejectedValue(new Error('simulation unavailable'));
        await expect(run(retry)).resolves.toEqual(expected);
        expect(readObligation).toHaveBeenCalledTimes(1);
        expect(readObligation).toHaveBeenCalledWith(request);
        expect(retry.assertSimulated).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(expect.objectContaining(request));
        expect(retry.repository.recordSagaStep).toHaveBeenCalledWith(
          undefined,
          subject,
          command,
          activity,
          expected,
        );
        expect(retry.confirm).toHaveBeenCalledWith(subject, activity, transactionId, {
          command,
          generation: 1,
          started,
        });
        expect(retry.confirmRelated).toHaveBeenCalledTimes(activity === 'compensate' ? 1 : 0);
      },
    );

    it('uses the step record before reading the obligation or checking the provider', async () => {
      const readObligation = jest.fn();
      const send = jest.fn();
      const retry = worker(sagaStep(), 2, {
        settle: send,
        refund: send,
        readObligation,
      } as unknown as EconomicClient);
      jest.mocked(retry.repository.findSagaStep).mockResolvedValue({ result: expected ?? null });
      await expect(run(retry)).resolves.toEqual(expected);
      expect(readObligation).not.toHaveBeenCalled();
      expect(retry.assertSimulated).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(retry.repository.recordSagaStep).not.toHaveBeenCalled();
    });

    const valid = { ...terms, ...evidence };
    it.each([
      ['foreign obligation', null],
      ['missing status', { status: undefined }],
      ['unknown status', { status: 'UNKNOWN' }],
      ['transaction', { id: 'TXN_OTHER' }],
      ['buyer', { organizationId: 'OTHER' }],
      ['seller', { counterpartyOrganizationId: 'OTHER' }],
      ['missing seller', { counterpartyOrganizationId: undefined }],
      ['amount', { grossAmountMinor: '9007199254741117' }],
      ['missing amount', { grossAmountMinor: undefined }],
      ['currency', { currency: 'OTHER' }],
      ['missing currency', { currency: undefined }],
      ['type', { transactionType: 'OTHER' }],
      ['source', { sourceType: 'OTHER' }],
      ['missing source', { sourceType: undefined }],
      ['order', { sourceReference: 'ORD_OTHER' }],
      ['foreign held', { status: 'HELD', counterpartyOrganizationId: 'OTHER' }],
      ...(activity === 'settle'
        ? [
            ['missing settlement', { settlement: null }],
            ['blank settlement id', { settlement: { id: ' ' } }],
            ['missing commission', { commissionAmountMinor: undefined }],
            [
              'negative commission',
              { commissionAmountMinor: '-1', netAmountMinor: '9007199254741117' },
            ],
            ['missing net', { netAmountMinor: undefined }],
            ['numeric commission', { commissionAmountMinor: 123 }],
            ['fractional net', { netAmountMinor: '9007199254740993.0' }],
            ['unbalanced split', { netAmountMinor: '9007199254740994' }],
          ]
        : [['foreign final', { status: 'SETTLED', currency: 'OTHER' }]]),
    ] as [string, Record<string, unknown> | null][])(
      'leaves a lost reply open on %s and recovers without resending',
      async (_case, override) => {
        const step = sagaStep();
        const send = jest.fn().mockRejectedValue(new Error('reply lost'));
        const readObligation = jest
          .fn()
          .mockResolvedValueOnce(override && { ...valid, ...override })
          .mockResolvedValue(valid);
        const economic = {
          settle: send,
          refund: send,
          readObligation,
        } as unknown as EconomicClient;
        await expect(run(worker(step, 1, economic))).rejects.toThrow('reply lost');
        const retry = worker(step, 2, economic);
        await expect(run(retry)).rejects.toMatchObject({
          type: 'RECONCILIATION_READ_FAILED',
          nonRetryable: false,
        });
        expect(retry.assertSimulated).not.toHaveBeenCalled();
        expect(retry.repository.recordSagaStep).not.toHaveBeenCalled();
        expect(retry.confirm).not.toHaveBeenCalled();
        expect(retry.confirmRelated).not.toHaveBeenCalled();

        const replay = worker(step, 3, economic);
        await expect(run(replay)).resolves.toEqual(expected);
        expect(replay.confirm).toHaveBeenCalledTimes(1);
        expect(readObligation).toHaveBeenCalledTimes(2);
        expect(send).toHaveBeenCalledTimes(1);
      },
    );

    it('checks the terms again after a state refusal', async () => {
      const send = jest
        .fn()
        .mockRejectedValue(
          RastaError.invalidStateTransition('Transaction', 'HELD', evidence.status),
        );
      const readObligation = jest.fn().mockResolvedValue({ ...valid, sourceType: 'OTHER' });
      const first = worker(sagaStep(), 1, {
        settle: send,
        refund: send,
        readObligation,
      } as unknown as EconomicClient);
      await expect(run(first)).rejects.toMatchObject({ type: 'RECONCILIATION_READ_FAILED' });
      expect(send).toHaveBeenCalledTimes(1);
      expect(first.repository.recordSagaStep).not.toHaveBeenCalled();
      expect(first.confirm).not.toHaveBeenCalled();
      expect(first.confirmRelated).not.toHaveBeenCalled();
    });

    it('keeps new sends gated when still held', async () => {
      const send = jest.fn();
      const readObligation = jest.fn(async () => ({ ...terms, status: 'HELD' }));
      const retry = worker(sagaStep(), 2, {
        settle: send,
        refund: send,
        readObligation,
      } as unknown as EconomicClient);
      retry.assertSimulated.mockRejectedValue(new Error('simulation unavailable'));
      await expect(run(retry)).rejects.toThrow('simulation unavailable');
      expect(readObligation).toHaveBeenCalledWith(request);
      expect(retry.assertSimulated).toHaveBeenCalledWith(BUYER);
      expect(send).not.toHaveBeenCalled();
      expect(retry.repository.recordSagaStep).not.toHaveBeenCalled();
      expect(retry.confirm).not.toHaveBeenCalled();
      expect(retry.confirmRelated).not.toHaveBeenCalled();
    });

    it('leaves a failed read unanswered without sending', async () => {
      const send = jest.fn();
      const readObligation = jest.fn().mockRejectedValue(new Error('offline'));
      const retry = worker(sagaStep(), 2, {
        settle: send,
        refund: send,
        readObligation,
      } as unknown as EconomicClient);
      await expect(run(retry)).rejects.toMatchObject({ type: 'RECONCILIATION_READ_FAILED' });
      expect(readObligation).toHaveBeenCalledWith(request);
      expect(retry.assertSimulated).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(retry.repository.recordSagaStep).not.toHaveBeenCalled();
      expect(retry.confirm).not.toHaveBeenCalled();
    });
  });

  const receipt = {
    transactionId,
    grossAmountMinor: terms.grossAmountMinor,
    currency: terms.currency,
    settlementId: 'SET_1',
    ...amounts,
  };
  it.each([
    { transactionId: 'OTHER' },
    { grossAmountMinor: '1' },
    { currency: 'OTHER' },
    { settlementId: '' },
    { netAmountMinor: '9007199254740992' },
  ])('does not record a malformed settlement reply (%j)', async (override) => {
    const settle = jest.fn().mockResolvedValue({ ...receipt, ...override });
    const first = worker(sagaStep(), 1, { settle } as unknown as EconomicClient);
    await expect(first.activities.settle(subject.id, transactionId)).rejects.toMatchObject({
      type: 'RECONCILIATION_READ_FAILED',
    });
    expect(first.repository.recordSagaStep).not.toHaveBeenCalled();
    expect(first.confirm).not.toHaveBeenCalled();
  });

  it('records only the settlement result on a valid first reply', async () => {
    const settle = jest.fn().mockResolvedValue(receipt);
    const first = worker(sagaStep(), 1, { settle } as unknown as EconomicClient);
    await expect(first.activities.settle(subject.id, transactionId)).resolves.toEqual({
      settlementId: 'SET_1',
      ...amounts,
    });
    expect(first.confirm).toHaveBeenCalledTimes(1);
  });

  it.each(['REFUNDED', 'SETTLED'])(
    'a legacy refund in doubt on attempt one only accepts its own effect (%s)',
    async (status) => {
      const refund = jest.fn();
      const readObligation = jest.fn(async () => ({ ...terms, status }));
      const retry = worker(sagaStep(), 1, { refund, readObligation } as unknown as EconomicClient);
      retry.assertSimulated.mockRejectedValue(new Error('simulation unavailable'));
      const result = retry.activities.compensate(subject.id, transactionId, 'cancelled', true);
      if (status === 'REFUNDED') {
        await expect(result).resolves.toBeUndefined();
        expect(retry.assertSimulated).not.toHaveBeenCalled();
        expect(retry.confirmRelated).toHaveBeenCalledWith(
          subject,
          ['authoriseSettlement', 'settle'],
          transactionId,
        );
      } else {
        await expect(result).rejects.toThrow('simulation unavailable');
        expect(retry.repository.recordSagaStep).not.toHaveBeenCalled();
        expect(retry.confirm).not.toHaveBeenCalled();
        expect(retry.confirmRelated).not.toHaveBeenCalled();
      }
      expect(readObligation).toHaveBeenCalledWith(request);
      expect(refund).not.toHaveBeenCalled();
    },
  );

  it('recovers a committed send after losing the reply and restarting, without a second send', async () => {
    const step = sagaStep();
    let status = 'HELD';
    const authoriseSettlement = jest.fn(async () => {
      status = 'PENDING_SETTLEMENT';
      throw new Error('reply lost');
    });
    const readObligation = jest.fn(async () => ({ status }));
    const economic = { authoriseSettlement, readObligation } as unknown as EconomicClient;
    const first = worker(step, 1, economic);
    await expect(first.activities.authoriseSettlement(subject.id, transactionId)).rejects.toThrow(
      'reply lost',
    );
    expect(first.assertSimulated).toHaveBeenCalledWith(BUYER);
    expect(first.repository.recordSagaStep).not.toHaveBeenCalled();
    expect(first.confirm).not.toHaveBeenCalled();
    expect(readObligation).not.toHaveBeenCalled();

    const retry = worker(step, 2, economic);
    retry.assertSimulated.mockRejectedValue(new Error('simulation unavailable'));
    await expect(
      retry.activities.authoriseSettlement(subject.id, transactionId),
    ).resolves.toBeUndefined();
    expect(readObligation).toHaveBeenCalledTimes(1);
    expect(readObligation).toHaveBeenCalledWith(request);
    expect(retry.assertSimulated).not.toHaveBeenCalled();
    expect(authoriseSettlement).toHaveBeenCalledTimes(1);
    expect(authoriseSettlement).toHaveBeenCalledWith(request);
    expect(retry.repository.recordSagaStep).toHaveBeenCalledWith(
      undefined,
      subject,
      step,
      'authoriseSettlement',
      undefined,
    );
    expect(retry.confirm).toHaveBeenCalledWith(subject, 'authoriseSettlement', transactionId, {
      command: step,
      generation: 1,
      started: false,
    });
  });

  it.each([
    ['still held', { status: 'HELD' }],
    ['foreign obligation', null],
  ] as const)(
    'blocks a new send after a mode change when the read proves nothing (%s)',
    async (_reason, evidence) => {
      const authoriseSettlement = jest.fn();
      const readObligation = jest.fn(async () => evidence);
      const retry = worker(sagaStep(), 1, {
        authoriseSettlement,
        readObligation,
      } as unknown as EconomicClient);
      retry.assertSimulated.mockRejectedValue(new Error('simulation unavailable'));
      await expect(
        retry.activities.authoriseSettlement(subject.id, transactionId, true),
      ).rejects.toThrow('simulation unavailable');
      expect(readObligation).toHaveBeenCalledWith(request);
      expect(retry.assertSimulated).toHaveBeenCalledWith(BUYER);
      expect(authoriseSettlement).not.toHaveBeenCalled();
      expect(retry.repository.recordSagaStep).not.toHaveBeenCalled();
      expect(retry.confirm).not.toHaveBeenCalled();
    },
  );
});
