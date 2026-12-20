import { ApplicationFailure } from '@temporalio/activity';
import { RastaError, getContext, runUnscoped } from '@rasta/nest-common';
import { ulid } from 'ulid';
import { createActivities, type OrderActivities } from '../src/temporal/activities';
import { SagaStartStore } from '../src/temporal/saga-start.store';
import { OrderRepository } from '../src/order/order.repository';
import { EconomicClient, OBLIGATION_LOOKUP_PAGES } from '../src/economic/economic.client';
import type { PrismaService } from '../src/prisma/prisma.service';
import {
  asActor,
  cleanup,
  key,
  newPrisma,
  publishOffer,
  resolveOpenDispute,
  sagaStep,
  settledResult,
  tenants,
  wire,
  type Wiring,
} from './helpers';

/**
 * The saga's activities, against the real domain and the real database.
 *
 * `workflows.spec.ts` runs the workflow with recorded activities, because what
 * it asserts is the *sequence* of calls. That leaves the activities themselves
 * — the layer that decides which tenant a saga step acts for, whether a retry
 * repeats a financial call, and whether a refusal is worth retrying at all —
 * with no test at all. Those three decisions are where a saga silently does
 * the wrong thing, so they are asserted here rather than assumed.
 *
 * ## What is real and what is not
 *
 * The `OrderService`, the repository, the state machine, the constraints and
 * the outbox are the real ones, running against PostgreSQL. The **only** stub
 * is `EconomicClient`, which is an HTTP client to a service in another
 * process: there is nothing of this service's logic inside it to test here,
 * and its own request shaping, retries and error mapping are covered by
 * `economic.client.spec.ts`. Stubbing it is also what makes the failure cases
 * reachable — a real economic-service does not fail on demand.
 */
describe('order saga activities (real database)', () => {
  jest.setTimeout(60_000);

  let prisma: PrismaService;
  let wiring: Wiring;
  const org = tenants();

  beforeAll(() => {
    prisma = newPrisma();
    wiring = wire(prisma);
  });

  afterAll(async () => {
    await cleanup(prisma, [org.buyer, org.supplier, org.other]);
    await prisma.stop();
  });

  // -------------------------------------------------------------------------
  // A stub that records what it was asked, so the tenant on each call can be
  // asserted rather than taken on trust.
  // -------------------------------------------------------------------------

  interface Recorded {
    method: string;
    input: Record<string, unknown>;
    /** The organization the *ambient context* named at the moment of the call. */
    contextOrganizationId: string | undefined;
    contextCorrelationId: string;
  }

  function stubEconomic(overrides: Partial<Record<string, () => Promise<unknown>>> = {}) {
    const calls: Recorded[] = [];

    const method =
      (name: string, result: unknown) =>
      async (input: Record<string, unknown>): Promise<unknown> => {
        const context = getContext();
        calls.push({
          method: name,
          input,
          contextOrganizationId: context.organizationId,
          contextCorrelationId: context.correlationId,
        });
        const override = overrides[name];
        if (override) return override();
        return typeof result === 'function'
          ? (result as (i: typeof input) => unknown)(input)
          : result;
      };

    const economic = {
      createObligation: method('createObligation', { id: `TXN_${ulid().slice(-8)}` }),
      // economic-service with the D-150 rule, which the row's proof needs (FU-233).
      requiresOrderHoldDeadline: async () => true,
      authoriseSettlement: method('authoriseSettlement', undefined),
      settle: method('settle', (input: Record<string, unknown>) => ({
        transactionId: input.transactionId,
        grossAmountMinor: '500000',
        currency: 'IRR',
        settlementId: `STL_${ulid().slice(-8)}`,
        commissionAmountMinor: '12500',
        netAmountMinor: '487500',
      })),
      refund: method('refund', undefined),
      cancel: method('cancel', undefined),
      dispute: method('dispute', { disputeId: 'TXD_STUB' }),
      resolveDispute: method('resolveDispute', undefined),
      findObligations: method('findObligations', []),
      // The obligation as economic-service has it now: the one asked about,
      // this order's, HELD — what `createObligation` checks before answering.
      readObligation: method('readObligation', (input: Record<string, unknown>) =>
        obligation(String(input.orderId), { id: input.transactionId }),
      ),
      // JUSTIFIED-ANY: only the nine methods the activities call are needed,
      // and naming the class would drag its HTTP internals into a suite about
      // the activities. The client's own behaviour has its own spec.
    } as any as EconomicClient;

    return { calls, economic };
  }

  function activitiesWith(economic: EconomicClient): OrderActivities {
    // Outside a worker there is no activity context to take a step key from.
    // Every call here stands for a separately scheduled activity, so each gets
    // its own; retries of one step are `saga-activity-replay.int-spec.ts`.
    return createActivities({ orders: wiring.orders, economic, currentStep: sagaStep });
  }

  /** A real PENDING order, placed through the real service by a real buyer. */
  async function placeOrder(): Promise<{
    orderId: string;
    correlationId: string;
    offerId: string;
  }> {
    const { offerId } = await publishOffer(wiring, org.supplier, { unitPriceMinor: '500000' });

    const order = await asActor(
      { organizationId: org.buyer, roles: ['PROCUREMENT_USER'], userId: 'USR-ACT-BUYER' },
      () => wiring.orders.place({ lines: [{ offerId, offerVersion: 1, quantity: 1 }] }, key('ACT')),
    );

    const row = await runUnscoped('the suite reads the order it just placed', () =>
      prisma.client.order.findUniqueOrThrow({ where: { id: order.id } }),
    );

    return { orderId: order.id, correlationId: row.correlationId, offerId };
  }

  const availableOf = async (offerId: string): Promise<number> =>
    (
      await runUnscoped('the suite reads what the offer has left', () =>
        prisma.client.offer.findUniqueOrThrow({ where: { id: offerId } }),
      )
    ).availableQuantity;

  // -------------------------------------------------------------------------

  describe('the tenant a saga step acts for', () => {
    it('adopts the buyer organization from the order row, not from the caller', async () => {
      // The activity is invoked by a Temporal worker, which has no request and
      // no tenant behind it. If it acted for nobody the domain would refuse;
      // if it acted for a tenant a workflow argument named, a workflow could
      // choose its own tenant. It reads the organization off the order.
      const { orderId } = await placeOrder();
      const { calls, economic } = stubEconomic();

      await activitiesWith(economic).createObligation(orderId);

      // The creation and the read of its funds, both for the buyer.
      expect(calls).toHaveLength(2);
      expect(calls.map((c) => c.contextOrganizationId)).toEqual([org.buyer, org.buyer]);
      expect(calls[0].input.buyerOrganizationId).toBe(org.buyer);
      expect(calls[0].input.supplierOrganizationId).toBe(org.supplier);
    });

    it("carries the order's own correlation id rather than minting a fresh one", async () => {
      // A saga step and the HTTP request that started the order share one
      // identifier through the logs, the outbox and Kafka. A new id per
      // activity would break the trail at exactly the point an operator needs
      // it — the money moving.
      const { orderId, correlationId } = await placeOrder();
      const { calls, economic } = stubEconomic();

      await activitiesWith(economic).createObligation(orderId);

      expect(calls[0].contextCorrelationId).toBe(correlationId);
      expect(calls[0].input.correlationId).toBe(correlationId);
    });

    it('reports an order that does not exist rather than acting for no tenant', async () => {
      const { economic } = stubEconomic();
      // Classified, like every platform error an activity raises, so the
      // workflow stops on it instead of retrying a lookup that cannot succeed.
      await expect(activitiesWith(economic).createObligation('ORD_NOT_REAL')).rejects.toMatchObject(
        { type: 'NOT_FOUND', nonRetryable: true },
      );
    });
  });

  describe('createObligation', () => {
    it('creates the obligation once and reports its transaction', async () => {
      const { orderId } = await placeOrder();
      const { calls, economic } = stubEconomic();

      const held = await activitiesWith(economic).createObligation(orderId);

      expect(held.transactionId).toMatch(/^TXN_/);
      expect(calls.map((c) => c.method)).toEqual(['createObligation', 'readObligation']);
      expect(calls[0].input.totalAmountMinor).toBe(500000n);
      expect(calls[1].input.transactionId).toBe(held.transactionId);
      expect(calls[0].input.currency).toBe('IRR');
    });

    it('does not create a second obligation when the order already carries one', async () => {
      // The retry that matters: the call succeeded, the worker died before the
      // result was recorded, and Temporal runs the activity again. A second
      // obligation would hold the buyer's funds twice for one order.
      const { orderId } = await placeOrder();
      const first = stubEconomic();
      const acts = activitiesWith(first.economic);

      const held = await acts.createObligation(orderId);
      await acts.markFundsHeld(orderId, held.transactionId);

      const second = stubEconomic();
      const replay = await activitiesWith(second.economic).createObligation(orderId);

      expect(replay.transactionId).toBe(held.transactionId);
      // Not created again — only read, to see the funds are still held.
      expect(second.calls.map((c) => c.method)).toEqual(['readObligation']);
    });

    it.each(['REFUNDED', 'SETTLED', 'CANCELLED', 'PENDING_SETTLEMENT'])(
      'the exact case (#334 r3 F2): the stored answer of a hold the supplier then left %s is not adopted',
      async (status) => {
        // The hold committed, its answer was lost, the supplier refunded it,
        // and the retry got economic-service's stored answer: the same id.
        const { orderId } = await placeOrder();
        const { calls, economic } = stubEconomic({
          // The stored answer, as it was when the hold committed.
          createObligation: async () => ({ id: 'TXN_REPLAYED', status: 'HELD' }),
          readObligation: async () => obligation(orderId, { id: 'TXN_REPLAYED', status }),
        });

        await expect(activitiesWith(economic).createObligation(orderId)).rejects.toMatchObject({
          type: 'OBLIGATION_NOT_HELD',
          nonRetryable: true,
        });
        expect(calls.map((c) => c.method)).toEqual(['createObligation', 'readObligation']);
        const row = await runUnscoped('the suite reads the order', () =>
          prisma.client.order.findUniqueOrThrow({ where: { id: orderId } }),
        );
        expect(row.status).toBe('PENDING');
        expect(row.economicTransactionId).toBeNull();
      },
    );

    it('checks the funds on the shortcut too: an order that carries a refunded obligation is not re-adopted', async () => {
      const { orderId } = await placeOrder();
      const first = stubEconomic();
      const held = await activitiesWith(first.economic).createObligation(orderId);
      await activitiesWith(first.economic).markFundsHeld(orderId, held.transactionId);

      const second = stubEconomic({
        readObligation: async () =>
          obligation(orderId, { id: held.transactionId, status: 'REFUNDED' }),
      });
      await expect(activitiesWith(second.economic).createObligation(orderId)).rejects.toMatchObject(
        { type: 'OBLIGATION_NOT_HELD', nonRetryable: true },
      );
      expect(second.calls.map((c) => c.method)).toEqual(['readObligation']);
    });

    it('does not adopt an id economic-service does not answer as this order’s own', async () => {
      const { orderId } = await placeOrder();
      const { economic } = stubEconomic({ readObligation: async () => null });

      await expect(activitiesWith(economic).createObligation(orderId)).rejects.toMatchObject({
        type: 'OBLIGATION_NOT_HELD',
        nonRetryable: true,
      });
    });
  });

  describe('how a failure from economic-service is classified', () => {
    /**
     * The classification decides whether Temporal retries. Getting it wrong in
     * one direction retries a refusal that will never change its answer — the
     * order sits PENDING for the whole retry policy before failing. In the
     * other direction it gives up on an outage that would have healed.
     */
    async function failWith(error: unknown): Promise<unknown> {
      const { orderId } = await placeOrder();
      const { economic } = stubEconomic({
        createObligation: () => Promise.reject(error),
      });
      return activitiesWith(economic)
        .createObligation(orderId)
        .then(
          () => {
            throw new Error('the activity was expected to fail');
          },
          (caught: unknown) => caught,
        );
    }

    it('marks a business-rule refusal non-retryable, under its platform code', async () => {
      const caught = (await failWith(
        RastaError.businessRule('The buyer wallet is closed'),
      )) as ApplicationFailure;

      expect(caught).toBeInstanceOf(ApplicationFailure);
      expect(caught.nonRetryable).toBe(true);
      // The `type` is what the workflow's `nonRetryableErrorTypes` matches on,
      // so it must be the platform code and not the class name.
      expect(caught.type).toBe('BUSINESS_RULE_VIOLATION');
    });

    it('marks an insufficient balance non-retryable', async () => {
      const caught = (await failWith(
        RastaError.insufficientBalance('WAL_1'),
      )) as ApplicationFailure;

      expect(caught.nonRetryable).toBe(true);
      expect(caught.type).toBe('INSUFFICIENT_BALANCE');
    });

    it('marks an upstream outage retryable', async () => {
      // economic-service being down is the case retrying exists for.
      const caught = (await failWith(
        RastaError.upstreamUnavailable('economic-service'),
      )) as ApplicationFailure;

      expect(caught).toBeInstanceOf(ApplicationFailure);
      expect(caught.nonRetryable).toBe(false);
      expect(caught.type).toBe('UPSTREAM_UNAVAILABLE');
    });

    it('marks a timeout retryable', async () => {
      const caught = (await failWith(
        RastaError.upstreamTimeout('economic-service', 5000),
      )) as ApplicationFailure;

      expect(caught.nonRetryable).toBe(false);
    });

    it('passes a plain error through, so its stack survives', async () => {
      // Not a platform error: a socket reset, a JSON parse failure. Wrapping it
      // in an ApplicationFailure would classify something the code does not
      // understand, and Temporal's default policy already retries it.
      const raw = new TypeError('fetch failed');
      const caught = await failWith(raw);

      expect(caught).toBe(raw);
      expect(caught).not.toBeInstanceOf(ApplicationFailure);
    });

    it('turns a thrown non-error into one, rather than crashing the handler', async () => {
      // A `catch` binds `unknown`, and a library that rejects with a string is
      // not hypothetical. Reaching for `.code` on it here would replace the
      // upstream failure with a TypeError from inside the error handler.
      const caught = (await failWith('economic said no')) as Error;

      expect(caught).toBeInstanceOf(Error);
      expect(caught.message).toBe('The financial service call failed');
    });
  });

  describe('the state transitions a saga drives', () => {
    it('walks an order from held funds to completed', async () => {
      const { orderId } = await placeOrder();
      const { calls, economic } = stubEconomic();
      const acts = activitiesWith(economic);

      const held = await acts.createObligation(orderId);
      await acts.markFundsHeld(orderId, held.transactionId);

      await asActor(
        { organizationId: org.supplier, roles: ['SUPPLIER'], userId: 'USR-ACT-SUP' },
        async () => {
          await wiring.orders.confirm(orderId);
          await wiring.orders.fulfill(orderId, {});
        },
      );
      await asActor(
        { organizationId: org.buyer, roles: ['PROCUREMENT_USER'], userId: 'USR-ACT-BUYER' },
        () => wiring.orders.confirmReceipt(orderId, {}),
      );

      await acts.authoriseSettlement(orderId, held.transactionId);
      await acts.markSettling(orderId);
      const settled = await acts.settle(orderId, held.transactionId);
      await acts.markCompleted(orderId, settledResult(settled));

      const row = await runUnscoped('the suite reads the order it drove', () =>
        prisma.client.order.findUniqueOrThrow({ where: { id: orderId } }),
      );
      expect(row.status).toBe('COMPLETED');
      expect(row.economicSettlementId).toMatch(/^STL_/);
      // The commission is deliberately *not* a column here. This service does
      // not know a rate and must not appear to (ADR-040), so the figures reach
      // the outside only as economic-service reported them, on the event.
      const completed = await runUnscoped('the suite reads the completion event', () =>
        prisma.client.outboxMessage.findFirstOrThrow({
          where: { aggregateId: orderId, eventName: 'ORDER_COMPLETED' },
        }),
      );
      const payload = (completed.payload as { payload: Record<string, unknown> }).payload;
      expect(payload.commissionAmountMinor).toBe('12500');
      expect(payload.netAmountMinor).toBe('487500');
      expect(calls.map((c) => c.method)).toEqual([
        'createObligation',
        'readObligation',
        // Outside a worker no attempt can be named, so it counts as a retry: in
        // doubt, the obligation is asked before anything is sent (FU-178).
        'readObligation',
        'authoriseSettlement',
        'readObligation',
        'settle',
      ]);
      // Every economic call acted for the buyer, none for whoever happened to
      // be ambient when the activity ran.
      expect(new Set(calls.map((c) => c.contextOrganizationId))).toEqual(new Set([org.buyer]));
    });

    it('fails an order whose obligation could not be created', async () => {
      const { orderId } = await placeOrder();
      const { economic } = stubEconomic();

      await activitiesWith(economic).markFailed(orderId, 'INSUFFICIENT_BALANCE');

      const row = await runUnscoped('the suite reads the failed order', () =>
        prisma.client.order.findUniqueOrThrow({ where: { id: orderId } }),
      );
      expect(row.status).toBe('FAILED');
    });

    it('a hold given up on, nobody having cancelled: the stock comes back, an attempt running on sends nothing, and a late hold is still refunded', async () => {
      const { orderId, offerId } = await placeOrder();
      const reserved = await availableOf(offerId);
      const { calls, economic } = stubEconomic();
      const acts = activitiesWith(economic);

      await expect(acts.markFailed(orderId, 'INSUFFICIENT_BALANCE')).resolves.toBe('FAILED');
      expect(await availableOf(offerId)).toBe(reserved + 1);

      await expect(acts.createObligation(orderId)).rejects.toMatchObject({
        type: 'ORDER_ALREADY_CLOSED',
      });
      expect(calls.some((c) => c.method === 'createObligation')).toBe(false);

      await acts.compensate(orderId, 'TXN_LATE', 'A hold arrived after the saga gave up', true);
      const refund = calls.find((c) => c.method === 'refund');
      expect(refund?.input.transactionId).toBe('TXN_LATE');
    });

    it('a hold given up on, the buyer having cancelled: the failure yields, and closing returns the stock once', async () => {
      const { orderId, offerId } = await placeOrder();
      const reserved = await availableOf(offerId);
      const { economic } = stubEconomic();
      const acts = activitiesWith(economic);
      await asActor(
        { organizationId: org.buyer, roles: ['PROCUREMENT_USER'], userId: 'USR-ACT-BUYER' },
        () => wiring.orders.cancel(orderId, { reason: 'no longer needed' }),
      );

      await expect(acts.markFailed(orderId, 'INSUFFICIENT_BALANCE')).resolves.toBe('CANCELLING');
      expect(await availableOf(offerId)).toBe(reserved);

      await acts.markCancelled(orderId, 'no longer needed');
      expect(await availableOf(offerId)).toBe(reserved + 1);
    });

    it('returns the held funds and cancels, in the order the saga does it', async () => {
      const { orderId } = await placeOrder();
      const { calls, economic } = stubEconomic();
      const acts = activitiesWith(economic);

      const held = await acts.createObligation(orderId);
      await acts.markFundsHeld(orderId, held.transactionId);

      await asActor(
        { organizationId: org.buyer, roles: ['PROCUREMENT_USER'], userId: 'USR-ACT-BUYER' },
        () => wiring.orders.cancel(orderId, { reason: 'no longer needed' }),
      );

      await acts.compensate(orderId, held.transactionId, 'no longer needed');
      await acts.markCancelled(orderId, 'no longer needed');

      const row = await runUnscoped('the suite reads the cancelled order', () =>
        prisma.client.order.findUniqueOrThrow({ where: { id: orderId } }),
      );
      expect(row.status).toBe('CANCELLED');
      // The refund carries the transaction the hold created, so economic can
      // release the exact funds this order reserved.
      const refund = calls.find((c) => c.method === 'refund');
      expect(refund?.input.transactionId).toBe(held.transactionId);
      expect(refund?.input.reason).toBe('no longer needed');
    });

    it('tells economic-service about a dispute and about its resolution', async () => {
      // Both sides have to know: with only marketplace informed, a settlement
      // command sent straight to economic-service would still succeed.
      const { orderId } = await placeOrder();
      const { calls, economic } = stubEconomic();
      const acts = activitiesWith(economic);

      const held = await acts.createObligation(orderId);
      await acts.markFundsHeld(orderId, held.transactionId);
      await asActor(
        { organizationId: org.supplier, roles: ['SUPPLIER'], userId: 'USR-ACT-SUP' },
        async () => {
          await wiring.orders.confirm(orderId);
          await wiring.orders.fulfill(orderId, {});
        },
      );
      await asActor(
        { organizationId: org.buyer, roles: ['PROCUREMENT_USER'], userId: 'USR-ACT-BUYER' },
        () => wiring.orders.raiseDispute(orderId, { reason: 'the part does not fit' }),
      );

      const { dispute } = await acts.readOrder(orderId);
      await acts.disputeObligation(
        orderId,
        held.transactionId,
        dispute!.id,
        'the part does not fit',
      );
      await acts.resolveObligationDispute(
        orderId,
        held.transactionId,
        dispute!.id,
        'RELEASE_TO_SUPPLIER',
      );

      expect(calls.map((c) => c.method)).toEqual([
        'createObligation',
        'readObligation',
        'dispute',
        'resolveDispute',
      ]);
      expect(calls[2].input.reason).toBe('the part does not fit');
      expect(calls[3].input.resolution).toBe('RELEASE_TO_SUPPLIER');
      // Keyed by the dispute, so a second dispute on this order is its own call.
      expect(calls[2].input.disputeId).toBe(dispute!.id);
      expect(calls[3].input.disputeId).toBe(dispute!.id);
    });

    const openReleases = async (orderId: string) =>
      (await new SagaStartStore(prisma).openUnconfirmedCalls(1_000_000)).calls.filter(
        (call) => call.orderId === orderId && call.operation === 'resolveObligationDispute',
      ).length;

    it('holds a told dispute on record, decided or not, until the release is confirmed (FU-104)', async () => {
      const { orderId } = await placeOrder();
      const { economic } = stubEconomic();
      const acts = activitiesWith(economic);

      const held = await acts.createObligation(orderId);
      await acts.markFundsHeld(orderId, held.transactionId);
      await asActor(
        { organizationId: org.supplier, roles: ['SUPPLIER'], userId: 'USR-ACT-SUP' },
        () => wiring.orders.confirm(orderId),
      );
      await asActor(
        { organizationId: org.buyer, roles: ['PROCUREMENT_USER'], userId: 'USR-ACT-BUYER' },
        () => wiring.orders.raiseDispute(orderId, { reason: 'the part does not fit' }),
      );
      const { dispute } = await acts.readOrder(orderId);
      expect(await openReleases(orderId)).toBe(0);
      await acts.disputeObligation(
        orderId,
        held.transactionId,
        dispute!.id,
        'the part does not fit',
      );
      expect(await openReleases(orderId)).toBe(1);

      await asActor(
        { organizationId: org.other, roles: ['SYSTEM_ADMIN'], userId: 'USR-ACT-OPS' },
        () =>
          resolveOpenDispute(wiring, orderId, {
            outcome: 'REFUND',
            resolution: 'the part does not fit',
            responsibility: 'SUPPLIER',
          }),
      );
      // No saga has called: the decision closes nothing.
      expect(await openReleases(orderId)).toBe(1);

      await acts.resolveObligationDispute(orderId, held.transactionId, dispute!.id, 'REFUND');
      expect(await openReleases(orderId)).toBe(0);
    });

    /** A decided dispute economic-service was told of, as the saga has it at the release. */
    async function decidedRelease() {
      const { orderId } = await placeOrder();
      const { economic } = stubEconomic();
      const acts = activitiesWith(economic);
      const held = await acts.createObligation(orderId);
      await acts.markFundsHeld(orderId, held.transactionId);
      await asActor(
        { organizationId: org.supplier, roles: ['SUPPLIER'], userId: 'USR-ACT-SUP' },
        () => wiring.orders.confirm(orderId),
      );
      await asActor(
        { organizationId: org.buyer, roles: ['PROCUREMENT_USER'], userId: 'USR-ACT-BUYER' },
        () => wiring.orders.raiseDispute(orderId, { reason: 'the part does not fit' }),
      );
      const { dispute } = await acts.readOrder(orderId);
      await acts.disputeObligation(
        orderId,
        held.transactionId,
        dispute!.id,
        'the part does not fit',
      );
      await asActor(
        { organizationId: org.other, roles: ['SYSTEM_ADMIN'], userId: 'USR-ACT-OPS' },
        () =>
          resolveOpenDispute(wiring, orderId, {
            outcome: 'REFUND',
            resolution: 'the part does not fit',
            responsibility: 'SUPPLIER',
          }),
      );
      const count = () => openReleases(orderId);
      return { orderId, transactionId: held.transactionId, disputeId: dispute!.id, count };
    }

    // A newer dispute there, and the first command's stored answer long expired.
    const refusingEconomic = (orderId: string, transactionId: string) =>
      stubEconomic({
        resolveDispute: async () => {
          throw new RastaError('INVALID_STATE_TRANSITION', 'held by another dispute');
        },
        readObligation: async () =>
          obligation(orderId, {
            id: transactionId,
            status: 'DISPUTED',
            disputeId: 'TXD_NEWER',
            disputedAt: new Date().toISOString(),
          }),
      }).economic;

    it('a retry past a confirmed release is back on record when it is refused (#769 r1 F3)', async () => {
      const { orderId, transactionId, disputeId, count } = await decidedRelease();
      const before = await count();
      const step = sagaStep();
      const attempt = (economic: EconomicClient) =>
        createActivities({
          orders: wiring.orders,
          economic,
          currentStep: () => step,
        }).resolveObligationDispute(orderId, transactionId, disputeId, 'REFUND', 'TXD_STUB');

      // It succeeds, its receipt is lost, the confirmation persists, and Temporal
      // never hears: the same step runs again, with nothing recorded to answer it.
      const lost = jest
        .spyOn(OrderRepository.prototype, 'recordSagaStep')
        .mockRejectedValueOnce(new Error('connection lost'));
      try {
        await attempt(stubEconomic().economic);
      } finally {
        lost.mockRestore();
      }
      expect(await count()).toBe(before - 1);

      await expect(attempt(refusingEconomic(orderId, transactionId))).rejects.toThrow();
      expect(await count()).toBe(before);

      // Answered at last, it closes again.
      await attempt(stubEconomic().economic);
      expect(await count()).toBe(before - 1);
    });

    it('an overtaken attempt confirming late does not close a newer refused one (#769 r1 F3)', async () => {
      const { orderId, transactionId, disputeId, count } = await decidedRelease();
      const before = await count();
      let answer!: () => void;
      let reached!: () => void;
      const calling = new Promise<void>((resolve) => (reached = resolve));
      const slow = stubEconomic({
        resolveDispute: () =>
          new Promise((resolve) => {
            answer = () => resolve(undefined);
            reached();
          }),
      }).economic;
      const attempt = (economic: EconomicClient) =>
        activitiesWith(economic).resolveObligationDispute(
          orderId,
          transactionId,
          disputeId,
          'REFUND',
          'TXD_STUB',
        );

      const overtaken = attempt(slow);
      await calling;
      await expect(attempt(refusingEconomic(orderId, transactionId))).rejects.toThrow();

      answer();
      await overtaken;

      expect(await count()).toBe(before);
    });

    it('records a settlement that will not complete, without moving money', async () => {
      const { orderId } = await placeOrder();
      const { calls, economic } = stubEconomic();
      const acts = activitiesWith(economic);

      const held = await acts.createObligation(orderId);
      await acts.markFundsHeld(orderId, held.transactionId);
      await asActor(
        { organizationId: org.supplier, roles: ['SUPPLIER'], userId: 'USR-ACT-SUP' },
        async () => {
          await wiring.orders.confirm(orderId);
          await wiring.orders.fulfill(orderId, {});
        },
      );
      await asActor(
        { organizationId: org.buyer, roles: ['PROCUREMENT_USER'], userId: 'USR-ACT-BUYER' },
        () => wiring.orders.confirmReceipt(orderId, {}),
      );
      await acts.markSettling(orderId);

      await acts.markSettlementFailed(orderId);

      const row = await runUnscoped('the suite reads the stalled order', () =>
        prisma.client.order.findUniqueOrThrow({ where: { id: orderId } }),
      );
      // The buyer has the goods and the money is still held. `docs/08` § 8.4
      // forbids automatic compensation after receipt, so the saga's last act
      // is to put the order back where an operator can retry it — RECEIPT
      // _CONFIRMED, the state settlement is attempted from — rather than to
      // roll anything back. There is deliberately no terminal "settlement
      // failed" status: that would read as finished, and the money is not.
      expect(row.status).toBe('RECEIPT_CONFIRMED');
      // The only assertion that really matters here: nothing was refunded.
      // Returning the funds after the buyer has the goods would hand them both.
      expect(calls.some((c) => c.method === 'refund')).toBe(false);
    });

    it('records an elapsed window without moving money or notifying anyone', async () => {
      // ADR-043: the reminder is a history row and a counter. There is no
      // notification-service to call, and pretending to send one would claim a
      // capability the platform does not have.
      const { orderId } = await placeOrder();
      const { calls, economic } = stubEconomic();
      const acts = activitiesWith(economic);

      const held = await acts.createObligation(orderId);
      await acts.markFundsHeld(orderId, held.transactionId);

      await acts.recordReminder(orderId, 'FUNDS_HELD');

      const row = await runUnscoped('the suite reads the reminded order', () =>
        prisma.client.order.findUniqueOrThrow({ where: { id: orderId } }),
      );
      expect(row.status).toBe('FUNDS_HELD');
      expect(calls.map((c) => c.method)).toEqual(['createObligation', 'readObligation']);
    });
  });

  // -------------------------------------------------------------------------
  // The saga acts on what it last read, and a party can commit in between.
  // Each case below is one of those interleavings, reproduced against the
  // real state machine and the real row lock.
  // -------------------------------------------------------------------------

  describe('when a party commits between the saga reading and acting', () => {
    const asBuyer = <T>(fn: () => Promise<T>) =>
      asActor(
        { organizationId: org.buyer, roles: ['PROCUREMENT_USER'], userId: 'USR-ACT-BUYER' },
        fn,
      );
    const asSupplier = <T>(fn: () => Promise<T>) =>
      asActor({ organizationId: org.supplier, roles: ['SUPPLIER'], userId: 'USR-ACT-SUP' }, fn);

    async function statusOf(orderId: string): Promise<string> {
      const row = await runUnscoped('the suite reads the order it drove', () =>
        prisma.client.order.findUniqueOrThrow({ where: { id: orderId } }),
      );
      return row.status;
    }

    /** An order whose buyer has confirmed receipt: the saga's settlement entry. */
    async function receiptConfirmed(acts: OrderActivities): Promise<string> {
      const { orderId } = await placeOrder();
      const held = await acts.createObligation(orderId);
      await acts.markFundsHeld(orderId, held.transactionId);
      await asSupplier(async () => {
        await wiring.orders.confirm(orderId);
        await wiring.orders.fulfill(orderId, {});
      });
      await asBuyer(() => wiring.orders.confirmReceipt(orderId, {}));
      return orderId;
    }

    it('records a hold placed while the buyer cancelled, and reports CANCELLING', async () => {
      // Finding 1: the hold committed in economic-service, the buyer's cancel
      // committed here, and markFundsHeld found CANCELLING. It used to refuse,
      // the saga took its "nothing moved" branch, and markFailed refused too:
      // the order stuck in CANCELLING with the money held.
      const { orderId } = await placeOrder();
      const { economic } = stubEconomic();
      const acts = activitiesWith(economic);

      const held = await acts.createObligation(orderId);
      await asBuyer(() => wiring.orders.cancel(orderId, { reason: 'no longer needed' }));

      await expect(acts.markFundsHeld(orderId, held.transactionId)).resolves.toBe('CANCELLING');

      const row = await runUnscoped('the suite reads the order the hold landed on', () =>
        prisma.client.order.findUniqueOrThrow({ where: { id: orderId } }),
      );
      expect(row.status).toBe('CANCELLING');
      // Recorded, so the refund can name exactly what to release.
      expect(row.economicTransactionId).toBe(held.transactionId);
    });

    it('does not fail an order the buyer cancelled, when the hold was refused', async () => {
      const { orderId } = await placeOrder();
      const acts = activitiesWith(stubEconomic().economic);

      await asBuyer(() => wiring.orders.cancel(orderId, { reason: 'no longer needed' }));

      await expect(acts.markFailed(orderId, 'INSUFFICIENT_BALANCE')).resolves.toBe('CANCELLING');
      expect(await statusOf(orderId)).toBe('CANCELLING');

      // And it closes as a cancellation, with nothing to refund.
      await expect(acts.markCancelled(orderId, 'no longer needed')).resolves.toBe('CANCELLED');
    });

    it('yields to a dispute that committed before settlement began', async () => {
      // Finding 2, first half: the saga read RECEIPT_CONFIRMED, the buyer
      // disputed, and then the saga tried to begin settlement.
      const acts = activitiesWith(stubEconomic().economic);
      const orderId = await receiptConfirmed(acts);

      await asBuyer(() =>
        wiring.orders.raiseDispute(orderId, { reason: 'the delivered part is the wrong size' }),
      );

      await expect(acts.markSettling(orderId)).resolves.toBe('DISPUTED');
      expect(await statusOf(orderId)).toBe('DISPUTED');
    });

    it('never moves a disputed order back to RECEIPT_CONFIRMED as a failed settlement', async () => {
      // Finding 2, second half: the edge the saga borrowed. DISPUTED to
      // RECEIPT_CONFIRMED is in the table for an operator's resolution. The
      // saga's "settlement attempt failed" step may only leave SETTLING.
      const acts = activitiesWith(stubEconomic().economic);
      const orderId = await receiptConfirmed(acts);
      await asBuyer(() =>
        wiring.orders.raiseDispute(orderId, { reason: 'the delivered part is the wrong size' }),
      );

      await expect(acts.markSettlementFailed(orderId)).rejects.toMatchObject({
        type: 'BUSINESS_RULE_VIOLATION',
        nonRetryable: true,
      });
      expect(await statusOf(orderId)).toBe('DISPUTED');
    });

    it('completes only an order that is settling', async () => {
      const acts = activitiesWith(stubEconomic().economic);
      const orderId = await receiptConfirmed(acts);

      await expect(
        acts.markCompleted(orderId, {
          settlementId: `STL_${ulid()}`,
          commissionAmountMinor: '0',
          netAmountMinor: '500000',
        }),
      ).rejects.toMatchObject({ type: 'BUSINESS_RULE_VIOLATION' });
      expect(await statusOf(orderId)).toBe('RECEIPT_CONFIRMED');
    });

    it('reads the order, its cancellation and its dispute from the database', async () => {
      // Layer (c): every decision and every reason the saga passes on comes
      // from here, never from a signal's arguments.
      const acts = activitiesWith(stubEconomic().economic);
      const orderId = await receiptConfirmed(acts);
      await asBuyer(() =>
        wiring.orders.raiseDispute(orderId, { reason: 'the delivered part is the wrong size' }),
      );

      const view = await acts.readOrder(orderId);

      expect(view.status).toBe('DISPUTED');
      expect(view.economicTransactionId).toMatch(/^TXN_/);
      expect(view.dispute).toEqual({
        id: expect.any(String),
        reason: 'the delivered part is the wrong size',
        resolution: null,
      });
    });

    it('asks economic-service for the order obligation as the buyer', async () => {
      const { orderId } = await placeOrder();
      const { calls, economic } = stubEconomic({
        findObligations: async () => [obligation(orderId, { id: 'TXN_FOUND' })],
      });

      await expect(activitiesWith(economic).findObligation(orderId)).resolves.toEqual({
        transactionId: 'TXN_FOUND',
      });
      expect(calls[0].method).toBe('findObligations');
      expect(calls[0].input.orderId).toBe(orderId);
      expect(calls[0].contextOrganizationId).toBe(org.buyer);
    });
  });

  // -------------------------------------------------------------------------
  // Review of #334 round 1, F1 — an obligation is adopted on its terms, never
  // on its key
  // -------------------------------------------------------------------------

  /** The order's obligation exactly as `createObligation` records it (500 000 IRR, buyer → supplier). */
  function obligation(orderId: string, overrides: Record<string, unknown> = {}) {
    return {
      id: `TXN_${ulid()}`,
      organizationId: org.buyer,
      counterpartyOrganizationId: org.supplier,
      transactionType: 'MARKETPLACE_ORDER',
      status: 'HELD',
      heldProven: true,
      grossAmountMinor: '500000',
      commissionAmountMinor: '0',
      netAmountMinor: '500000',
      currency: 'IRR',
      sourceType: 'ORDER',
      sourceReference: orderId,
      ...overrides,
    };
  }

  describe('adopting an obligation the saga did not see created', () => {
    const original = globalThis.fetch;
    afterEach(() => {
      globalThis.fetch = original;
    });

    /** The capability question, answered as the D-150 release does (FU-233). */
    const capabilities = (url: string): Response | undefined =>
      new URL(url).pathname === '/v1/transactions/capabilities'
        ? new Response(JSON.stringify({ heldProven: true, orderHoldDeadlineRequired: true }))
        : undefined;

    /**
     * economic-service without the reservation (main before #334), over HTTP
     * to the real `EconomicClient`: the buyer's administrator's row already
     * holds `ORDER/<order id>`, so the saga's creation is answered 409 and the
     * lookup lists that row.
     *
     * The list answers as `GET /v1/transactions` does: `rows` newest first,
     * narrowed by the exact `transactionType`, `sourceType` and
     * `sourceReference` asked for, `limit` rows a page (25 unless asked),
     * `cursor` = the id of the last row of the page before.
     */
    function economicHolding(rows: Record<string, unknown>[]) {
      const requests: string[] = [];
      const queries: Record<string, string>[] = [];
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        const capable = capabilities(url);
        if (capable) return capable;
        const asked = new URL(url);
        requests.push(`${init.method} ${asked.pathname}`);
        const [status, body] =
          init.method === 'POST'
            ? [
                409,
                {
                  code: 'CONFLICT',
                  message:
                    'An obligation for this source is already recorded for this organization',
                },
              ]
            : [200, listed(rows, Object.fromEntries(asked.searchParams), queries)];
        return new Response(JSON.stringify(body), { status });
      }) as typeof fetch;
      const economic = new EconomicClient(
        {
          ECONOMIC_SERVICE_URL: 'http://economic.test',
          ECONOMIC_REQUEST_TIMEOUT_MS: 5_000,
        } as never,
        { issue: async () => 'minted-token' } as never,
      );
      return { requests, queries, economic };
    }

    function listed(
      rows: Record<string, unknown>[],
      query: Record<string, string>,
      queries: Record<string, string>[],
    ) {
      queries.push(query);
      const window = rows.filter((row) =>
        (['transactionType', 'sourceType', 'sourceReference'] as const).every(
          (field) => query[field] === undefined || row[field] === query[field],
        ),
      );
      const start = query.cursor ? window.findIndex((row) => row.id === query.cursor) + 1 : 0;
      const limit = Number(query.limit ?? 25);
      const items = window.slice(start, start + limit);
      const hasMore = window.length > start + limit;
      return { items, nextCursor: hasMore ? items[items.length - 1]!.id : null, hasMore };
    }

    /** The hold committed and its answer was lost: the POST fails, the row is there. */
    function economicLostAnswer(rows: Record<string, unknown>[]) {
      const queries: Record<string, string>[] = [];
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        const capable = capabilities(url);
        if (capable) return capable;
        if (init.method === 'POST') throw new TypeError('fetch failed');
        const body = listed(rows, Object.fromEntries(new URL(url).searchParams), queries);
        return new Response(JSON.stringify(body), { status: 200 });
      }) as typeof fetch;
      const economic = new EconomicClient(
        {
          ECONOMIC_SERVICE_URL: 'http://economic.test',
          ECONOMIC_REQUEST_TIMEOUT_MS: 5_000,
        } as never,
        { issue: async () => 'minted-token' } as never,
      );
      return { queries, economic };
    }

    it('the exact attack: 1 rial to an accomplice under the pending order’s key is not adopted', async () => {
      const { orderId } = await placeOrder();
      const attacker = obligation(orderId, {
        id: 'TXN_PRE_RECORDED',
        counterpartyOrganizationId: org.other,
        grossAmountMinor: '1',
        netAmountMinor: '1',
      });
      const { requests, economic } = economicHolding([attacker]);
      const acts = activitiesWith(economic);

      await expect(acts.createObligation(orderId)).rejects.toMatchObject({ type: 'CONFLICT' });
      // Before: { transactionId: 'TXN_PRE_RECORDED' }, which the saga then
      // recorded on the order, authorised and settled.
      await expect(acts.findObligation(orderId)).resolves.toEqual({
        mismatch: true,
        transactionIds: ['TXN_PRE_RECORDED'],
        differ: ['payee', 'amount'],
      });
      expect(requests).toEqual(['POST /v1/transactions', 'GET /v1/transactions']);

      // Nothing recorded on the order: it is still PENDING, with no transaction.
      const view = await acts.readOrder(orderId);
      expect(view.status).toBe('PENDING');
      expect(view.economicTransactionId).toBeNull();
    });

    const terms: [string, Record<string, unknown>][] = [
      ['payer', { organizationId: org.other }],
      ['payee', { counterpartyOrganizationId: org.other }],
      ['payee', { counterpartyOrganizationId: null }],
      ['amount', { grossAmountMinor: '499999' }],
      ['amount', { grossAmountMinor: '0500000' }],
      ['currency', { currency: 'USD' }],
      ['transactionType', { transactionType: 'LOGISTICS' }],
      ['sourceType', { sourceType: 'E2E' }],
      ['sourceType', { sourceType: null }],
      ['sourceReference', { sourceReference: 'ORD_SOMETHING_ELSE' }],
    ];

    it.each(terms)('a row differing only in %s (%j) is not adopted', async (differ, overrides) => {
      const { orderId } = await placeOrder();
      const { economic } = economicHolding([obligation(orderId, overrides)]);
      const found = await activitiesWith(economic).findObligation(orderId);
      // A row under another key — another source type, another order — or of
      // another type is not even a candidate: the lookup asks for exactly
      // ORDER/<order id> as MARKETPLACE_ORDER.
      if (['sourceType', 'sourceReference', 'transactionType'].includes(differ)) {
        expect(found).toBeNull();
      } else {
        expect(found).toMatchObject({ mismatch: true, differ: [differ] });
      }
    });

    // Review of #334 round 2, F2: asked by reference and type only, the first
    // page — 25, newest first — was all decoys, and the saga stopped on a
    // mismatch with the genuine obligation's funds held.
    it('adopts the genuine obligation behind 30 newer rows naming the order under other source types', async () => {
      const { orderId } = await placeOrder();
      const own = obligation(orderId);
      const decoys = [
        'ORDER_UNCONFIRMED',
        'order',
        ...Array.from({ length: 28 }, (_, n) => `DECOY-${n}`),
      ].map((sourceType) =>
        obligation(orderId, { sourceType, counterpartyOrganizationId: org.other }),
      );
      const { queries, economic } = economicHolding([...decoys, own]);

      await expect(activitiesWith(economic).findObligation(orderId)).resolves.toEqual({
        transactionId: own.id,
      });
      expect(queries).toEqual([
        {
          transactionType: 'MARKETPLACE_ORDER',
          sourceType: 'ORDER',
          sourceReference: orderId,
          limit: '100',
        },
      ]);
    });

    it('stops on an answer that does not end, concluding nothing from part of it', async () => {
      const { orderId } = await placeOrder();
      let pages = 0;
      globalThis.fetch = (async () => {
        pages += 1;
        const body = { items: [], nextCursor: `C${pages}`, hasMore: true };
        return new Response(JSON.stringify(body), { status: 200 });
      }) as typeof fetch;
      const economic = new EconomicClient(
        {
          ECONOMIC_SERVICE_URL: 'http://economic.test',
          ECONOMIC_REQUEST_TIMEOUT_MS: 5_000,
        } as never,
        { issue: async () => 'minted-token' } as never,
      );

      await expect(activitiesWith(economic).findObligation(orderId)).rejects.toMatchObject({
        type: 'OBLIGATION_LOOKUP_INCOMPLETE',
        nonRetryable: true,
      });
      expect(pages).toBe(OBLIGATION_LOOKUP_PAGES);
      expect((await activitiesWith(economic).readOrder(orderId)).status).toBe('PENDING');
    });

    // Review of #334 round 2, F1: equal terms say whose obligation it is, not
    // where the money is.
    it('the exact case: the hold committed, its answer was lost, the supplier refunded it — not adopted', async () => {
      const { orderId } = await placeOrder();
      const refunded = obligation(orderId, { id: 'TXN_REFUNDED', status: 'REFUNDED' });
      const { economic } = economicLostAnswer([refunded]);
      const acts = activitiesWith(economic);

      await expect(acts.createObligation(orderId)).rejects.toMatchObject({
        type: 'UPSTREAM_UNAVAILABLE',
      });
      // Before: { transactionId: 'TXN_REFUNDED' }, which the saga then recorded
      // as FUNDS_HELD and announced as ORDER_FUNDS_HELD.
      await expect(acts.findObligation(orderId)).resolves.toEqual({
        notHeld: true,
        transactionId: 'TXN_REFUNDED',
        status: 'REFUNDED',
        funds: 'RETURNED',
      });

      const view = await acts.readOrder(orderId);
      expect(view.status).toBe('PENDING');
      expect(view.economicTransactionId).toBeNull();
    });

    const statuses: [string, string][] = [
      ['CREATED', 'NEVER_HELD'],
      ['PENDING_SETTLEMENT', 'UNPROVEN'],
      ['DISPUTED', 'UNPROVEN'],
      ['SETTLED', 'PAID_OUT'],
      ['REFUNDED', 'RETURNED'],
      ['CANCELLED', 'NEVER_HELD'],
      ['FAILED', 'NEVER_HELD'],
      ['A_STATUS_ADDED_LATER', 'UNPROVEN'],
    ];

    it.each(statuses)(
      'the order’s own obligation, %s, is not adopted: funds %s',
      async (status, funds) => {
        const { orderId } = await placeOrder();
        const own = obligation(orderId, { status });
        const { economic } = economicHolding([own]);

        await expect(activitiesWith(economic).findObligation(orderId)).resolves.toEqual({
          notHeld: true,
          transactionId: own.id,
          status,
          funds,
        });
      },
    );

    it('adopts the order’s own obligation while it is HELD', async () => {
      const { orderId } = await placeOrder();
      const own = obligation(orderId, { status: 'HELD' });
      const { economic } = economicLostAnswer([own]);
      await expect(activitiesWith(economic).findObligation(orderId)).resolves.toEqual({
        transactionId: own.id,
      });
    });

    it('adopts the row on exactly the order’s terms, and only that one, beside a look-alike', async () => {
      const { orderId } = await placeOrder();
      const own = obligation(orderId);
      const decoy = obligation(orderId, {
        sourceType: 'E2E',
        counterpartyOrganizationId: org.other,
      });
      const { economic } = economicHolding([decoy, own]);
      await expect(activitiesWith(economic).findObligation(orderId)).resolves.toEqual({
        transactionId: own.id,
      });
    });

    // #762 r3, F2: the reviewer's probe. Every term equal, the status HELD, and nothing in
    // escrow: unresolved history. Only an answer stops the saga (a missing one: below).
    describe.each([
      ['economic-service says it is not proven', false],
      ['economic-service answers a word for yes', 'true'],
    ])('HELD, and %s', (_case, heldProven) => {
      async function nothingAdopted(orderId: string) {
        const order = await runUnscoped('the suite reads the order', () =>
          prisma.client.order.findUniqueOrThrow({ where: { id: orderId } }),
        );
        expect(order.status).toBe('PENDING');
        expect(order.economicTransactionId).toBeNull();
        const announced = await runUnscoped('the suite reads the outbox', () =>
          prisma.client.outboxMessage.count({
            where: { aggregateId: orderId, eventName: 'ORDER_FUNDS_HELD' },
          }),
        );
        expect(announced).toBe(0);
      }

      it('findObligation answers not held, as a restored row does', async () => {
        const { orderId } = await placeOrder();
        const own = obligation(orderId, { heldProven });
        const { economic } = economicHolding([own]);
        await expect(activitiesWith(economic).findObligation(orderId)).resolves.toEqual({
          notHeld: true,
          transactionId: own.id,
          status: 'HELD',
          funds: 'UNPROVEN',
        });
        await nothingAdopted(orderId);
      });

      it('createObligation adopts nothing from the stored answer', async () => {
        const { orderId } = await placeOrder();
        const { economic } = economicHolding([]);
        Object.assign(economic, {
          createObligation: async () => ({ id: 'TXN_STORED', status: 'HELD', heldProven: true }),
          readObligation: async () => obligation(orderId, { id: 'TXN_STORED', heldProven }),
        });
        await expect(activitiesWith(economic).createObligation(orderId)).rejects.toMatchObject({
          type: 'OBLIGATION_NOT_HELD',
          nonRetryable: true,
        });
        await nothingAdopted(orderId);
      });
    });

    // #824 r1, F3: the hold exists, and an older economic-service does not speak of proof.
    // Retried (never `nonRetryable`), nothing adopted, and carried on once it does.
    describe('HELD, from an economic-service too old to say whether it is proven', () => {
      const WAITS = { type: 'ECONOMIC_HELD_PROOF_UNAVAILABLE', nonRetryable: false };
      const pending = async (orderId: string) =>
        expect(
          await runUnscoped('the suite reads the order', () =>
            prisma.client.order.findUniqueOrThrow({ where: { id: orderId } }),
          ),
        ).toMatchObject({ status: 'PENDING', economicTransactionId: null });

      it('findObligation waits, and answers once economic-service is upgraded', async () => {
        const { orderId } = await placeOrder();
        const own = obligation(orderId);
        const { heldProven: _proof, ...older } = own;
        const acts = activitiesWith(economicHolding([older]).economic);
        await expect(acts.findObligation(orderId)).rejects.toMatchObject(WAITS);
        await pending(orderId);

        const upgraded = activitiesWith(economicHolding([own]).economic);
        await expect(upgraded.findObligation(orderId)).resolves.toEqual({
          transactionId: own.id,
        });
      });

      it('createObligation waits after the hold exists: retried, and nothing adopted', async () => {
        const { orderId } = await placeOrder();
        const { economic } = economicHolding([]);
        const { heldProven: _proof, ...older } = obligation(orderId, { id: 'TXN_OLD' });
        Object.assign(economic, {
          createObligation: async () => ({ id: 'TXN_OLD', status: 'HELD' }),
          readObligation: async () => older,
        });
        await expect(activitiesWith(economic).createObligation(orderId)).rejects.toMatchObject(
          WAITS,
        );
        await pending(orderId);
      });
    });

    it('the restored control still answers not held, whatever proof it carries', async () => {
      const { orderId } = await placeOrder();
      const own = obligation(orderId, { status: 'PENDING_SETTLEMENT', heldProven: true });
      const { economic } = economicHolding([own]);
      await expect(activitiesWith(economic).findObligation(orderId)).resolves.toEqual({
        notHeld: true,
        transactionId: own.id,
        status: 'PENDING_SETTLEMENT',
        funds: 'UNPROVEN',
      });
    });

    it('answers null when economic-service holds nothing for the order', async () => {
      const { orderId } = await placeOrder();
      const { economic } = economicHolding([]);
      await expect(activitiesWith(economic).findObligation(orderId)).resolves.toBeNull();
    });
  });
});
