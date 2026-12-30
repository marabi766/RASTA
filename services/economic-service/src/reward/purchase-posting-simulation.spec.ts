import { createSystemContext, runWithContext } from '@rasta/nest-common';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import {
  purchasePostingFixtureProvider,
  PurchasePostingFixtureStore,
  PurchasePostingSimulation,
} from './purchase-posting-simulation';
import { reservePurchasePoints } from './purchase-reservation';

const organizationId = 'ORG-TEST-BUYER';
const supplier = 'ORG-TEST-SUPPLIER';
const userId = 'USR-TEST-BUYER';
const first = { organizationId, userId, orderId: 'ORD_00000000000000000000000001' };
const second = { ...first, orderId: 'ORD_00000000000000000000000002' };
const third = { ...first, orderId: 'ORD_00000000000000000000000003' };
const ruleId = `RWR_${'1'.repeat(26)}`;
const triggerEvent = 'ORDER_COMPLETED';
const completedAt = '2026-03-01T00:00:00.000Z';
const platformOrganizationId = 'ORG-TEST-PLATFORM';
const at = new Date(completedAt);
const principal = createSystemContext({
  organizationId,
  callerService: 'economic-service',
  correlationId: 'test-posting',
});
const buyer = {
  ...principal,
  authType: 'USER' as const,
  roles: ['DRIVER'],
  userId,
  platformUserId: true,
};

// Run the reservation path with synthetic owner/settlement responses. Capture
// the actual evaluation and detail insert parameters independently of its return.
function reservationFixture(
  { organizationId, orderId, userId }: typeof first,
  used: bigint,
  returnClear = true,
  additionalRules: { id: string; used: bigint }[] = [],
  evaluated = false,
) {
  const settlementId = orderId.replace('ORD', 'STL');
  const transactionId = orderId.replace('ORD', 'TXN');
  const payload = {
    orderId,
    settlementId,
    buyerOrganizationId: organizationId,
    supplierOrganizationId: supplier,
    totalAmountMinor: '100',
    commissionAmountMinor: '1',
    netAmountMinor: '99',
    currency: 'IRR',
    completedAt,
  };
  const event = {
    eventId: 'test-' + orderId,
    eventName: triggerEvent,
    eventVersion: 1,
    producer: 'marketplace-service',
    aggregateType: 'Order',
    aggregateId: orderId,
    tenantId: organizationId,
    correlationId: principal.correlationId,
    occurredAt: completedAt,
    actor: { type: 'USER', id: 'USR-TEST-OTHER' },
    payload,
  };
  const marketplace = {
    order: async () => ({
      ...payload,
      id: orderId,
      placedBy: userId,
      economicSettlementId: settlementId,
      economicTransactionId: transactionId,
      status: 'COMPLETED',
      confirmedAt: completedAt,
      receiptConfirmedAt: completedAt,
      cancelledAt: null,
      openDisputeId: null,
      returnClear,
    }),
  };
  const rules = [{ id: ruleId, used }, ...additionalRules];
  const tx = {
    $queryRaw: jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: transactionId }])
      .mockResolvedValueOnce([
        {
          id: settlementId,
          transactionId,
          organizationId,
          payerOrganizationId: organizationId,
          payeeOrganizationId: supplier,
          grossAmountMinor: 100n,
          commissionAmountMinor: 1n,
          legCount: 3n,
          payerLegs: 1n,
          payeeLegs: 1n,
          commissionLegs: 1n,
          netAmountMinor: 99n,
          currency: 'IRR',
          sourceType: 'ORDER',
          sourceReference: orderId,
          transactionType: 'MARKETPLACE_ORDER',
          businessLine: 'PARTS',
          status: 'SETTLED',
        },
      ])
      .mockResolvedValueOnce([{ user_id: userId }])
      .mockResolvedValueOnce(
        rules.map(({ id, used }, index) => ({
          id,
          organizationId,
          triggerEvent,
          rewardType: 'POINTS',
          points: 15,
          creditPerPointMinor: null,
          periodType: 'MONTH',
          periodCap: 20,
          condition: null,
          validFrom: at,
          validTo: null,
          historyId: BigInt(index + 1),
          effectiveAt: at,
          cutoverAt: at,
          evaluated,
          used,
          reservations: 0n,
        })),
      ),
    $executeRaw: jest
      .fn()
      .mockResolvedValueOnce(1) // subject lock
      .mockResolvedValueOnce(1) // source evaluation
      .mockImplementation(async (...args: unknown[]) => {
        const ids = args[4];
        return Array.isArray(ids) ? ids.length : 0;
      }),
  };
  const db = {
    transaction<T>(work: (client: ExtendedPrismaClient) => Promise<T>): Promise<T> {
      return work(tx as unknown as ExtendedPrismaClient);
    },
  };
  const profile = { provinceId: 'test', modules: ['parts', 'rewards'] };
  return { event, marketplace, db, profile, tx, settlementId };
}

async function reserve(
  scope: typeof first,
  used: bigint,
  returnClear = true,
  additionalRules: { id: string; used: bigint }[] = [],
) {
  const { event, marketplace, db, profile, tx, settlementId } = reservationFixture(
    scope,
    used,
    returnClear,
    additionalRules,
  );
  const decision = await reservePurchasePoints(
    event,
    { marketplace, db, platformOrganizationId, profile },
    at,
  );
  if (!decision.eligible) return { settlementId, decision, evaluation: null, details: [] };
  const [, tenant, trigger, reference, , outcome, ruleIds, subjectUserId] =
    tx.$executeRaw.mock.calls[1];
  const [, detailTenant, detailTrigger, detailOrder, ids, points, periods] =
    tx.$executeRaw.mock.calls[2];
  expect([detailTenant, detailTrigger, detailOrder]).toEqual([tenant, trigger, reference]);
  const details: typeof decision.candidates = ids.map((id: string, index: number) => ({
    ruleId: id,
    points: points[index],
    periodKey: periods[index],
  }));
  return {
    settlementId,
    decision,
    evaluation: {
      organizationId: tenant,
      triggerEvent: trigger,
      sourceReference: reference,
      origin: 'EVENT',
      outcome,
      ruleIds,
      subjectUserId,
    },
    details,
  };
}

type Purchase = typeof first & { settlementId: string };

function clear(purchase: Purchase) {
  return { ...purchase, status: 'SETTLED', cases: [], fullyReversed: false } as const;
}

function reversed(purchase: Purchase) {
  return {
    ...purchase,
    status: 'REVERSED',
    cases: ['REJECTED', 'APPLIED'],
    fullyReversed: true,
  } as const;
}

describe('isolated purchase posting simulation', () => {
  const caseId = `SRV_${'3'.repeat(26)}`;
  const applied = {
    reversalId: caseId,
    orderId: first.orderId,
    settlementId: first.orderId.replace('ORD', 'STL'),
    status: 'APPLIED',
  };
  const beforePosting = {
    status: 'REVERSED',
    cases: ['APPLIED', 'REJECTED'],
    fullyReversed: true,
    grants: [],
    evaluation: null,
  };

  function settlementFor(order: typeof first) {
    const { organizationId, userId, orderId } = order;
    const settlementId = orderId.replace('ORD', 'STL');
    const purchase = { ...order, settlementId };
    const route = {
      ...purchase,
      journalId: orderId.replace('ORD', 'JRN'),
      settledAt: completedAt,
    };
    const settled = {
      eventId: 'test-settled-' + orderId,
      eventName: 'SETTLEMENT_COMPLETED',
      eventVersion: 1,
      producer: 'economic-service',
      aggregateType: 'Settlement',
      aggregateId: settlementId,
      tenantId: organizationId,
      correlationId: principal.correlationId,
      occurredAt: completedAt,
      actor: { type: 'USER', id: userId },
      payload: {
        organizationId,
        settlementId,
        transactionId: orderId.replace('ORD', 'TXN'),
        journalId: route.journalId,
        settledAt: completedAt,
        payerOrganizationId: organizationId,
        payeeOrganizationId: supplier,
        grossAmountMinor: '100',
        commissionAmountMinor: '1',
        netAmountMinor: '99',
        currency: 'IRR',
      },
    };
    return { purchase, route, settled };
  }

  it('requires the original capped decision and matching frozen proof on duplicate deliveries', () =>
    runWithContext(principal, async () => {
      const { purchase, route, settled } = settlementFor(first);
      const { event, marketplace, db, profile, tx } = reservationFixture(first, 20n);
      const reservation = { db, marketplace, profile };
      const readFrozen = jest.fn().mockResolvedValueOnce(null);
      const reversalDb = { platformOrganizationId, $queryRaw: jest.fn() };
      const provider = (store?: PurchasePostingFixtureStore) =>
        purchasePostingFixtureProvider(() => ({
          ...(store && { store }),
          reservation,
          readDelivery: async () => ({ event, asOf: at }),
          resolveSettlement: async () => route,
          readFrozen,
          readReversal: clear,
          reversalDb,
        })).useFactory();
      const simulation = await provider();
      expect(await simulation.deliver(settled)).toBeNull();
      expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
      const source = { organizationId, triggerEvent, sourceReference: first.orderId };
      expect(readFrozen).toHaveBeenCalledWith(source);
      const [, tenant, trigger, reference, eventId, outcome, ruleIds, subjectUserId, occurredAt] =
        tx.$executeRaw.mock.calls[1];
      expect([
        tenant,
        trigger,
        reference,
        eventId,
        outcome,
        ruleIds,
        subjectUserId,
        occurredAt,
      ]).toEqual([
        organizationId,
        triggerEvent,
        first.orderId,
        event.eventId,
        'NO_RULE',
        [],
        userId,
        at,
      ]);
      const evaluation = {
        ...source,
        eventId,
        outcome,
        ruleIds,
        subjectUserId,
        occurredAt,
        origin: 'EVENT',
      };
      const duplicate = async (target = simulation) => {
        const retry = reservationFixture(first, 0n, true, [], true);
        reservation.db = retry.db;
        const result = await target.deliver(settled);
        expect(retry.tx.$executeRaw).toHaveBeenCalledTimes(1);
        return result;
      };
      readFrozen.mockResolvedValue({ evaluation, details: [] });
      // Another app has no authenticated original, even if the rows look valid.
      expect(await duplicate(await provider())).toBeNull();
      for (const mismatch of [
        { organizationId: supplier },
        { subjectUserId: 'USR-TEST-OTHER' },
        { sourceReference: second.orderId },
        { eventId: 'another-event' },
        { occurredAt: new Date(at.getTime() + 1) },
        { ruleIds: [ruleId] },
        { outcome: 'EVALUATED' },
      ]) {
        readFrozen.mockResolvedValueOnce({
          evaluation: { ...evaluation, ...mismatch },
          details: [],
        });
        expect(await duplicate()).toBeNull();
      }
      readFrozen.mockResolvedValueOnce({
        evaluation,
        details: [{ ruleId, points: 15, periodKey: '2026-03' }],
      });
      expect(await duplicate()).toBeNull();
      const outcomes = (
        target: Pick<PurchasePostingSimulation, 'myOutcomeHistory' | 'myOutcome'>,
      ) =>
        runWithContext(buyer, () => {
          const history = target.myOutcomeHistory({});
          expect(target.myOutcome(first.orderId)).toStrictEqual(history.items[0]?.outcome ?? null);
          return history;
        });
      expect(outcomes(simulation)).toStrictEqual({ items: [] });
      expect(await duplicate()).toStrictEqual({ status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' });
      expect(simulation.reversal(purchase)).toBeNull();
      const page = {
        items: [
          {
            orderId: first.orderId,
            outcome: { eligible: false, status: 'NO_ELIGIBLE_RULE', addedPoints: '0' },
          },
        ],
      };
      expect(outcomes(simulation)).toStrictEqual(page);
      const tenantScope = { organizationId };
      const saved = simulation.checkpointTenant(tenantScope);
      expect(saved?.postings).toStrictEqual([]);
      const restored = PurchasePostingFixtureStore.restoreTenant(
        reversalDb,
        tenantScope,
        JSON.parse(JSON.stringify(saved)),
      );
      if (!restored) throw new Error('Missing no-rule checkpoint');
      expect(outcomes(restored)).toStrictEqual(page);
      expect(await duplicate(await provider(restored))).toStrictEqual({
        status: 'REFUSED',
        reason: 'NO_ELIGIBLE_RULE',
      });
      expect(outcomes(restored)).toStrictEqual(page);
      expect(
        runWithContext({ ...buyer, organizationId: supplier }, () =>
          restored.myOutcome(first.orderId),
        ),
      ).toBeNull();
      expect(restored.checkpointTenant(tenantScope, saved)).toStrictEqual(saved);
      expect(reversalDb.$queryRaw).not.toHaveBeenCalled();
    }));

  async function reopenProvider() {
    const { route, settled } = settlementFor(first);
    const tenant = { organizationId };
    const initial = reservationFixture(first, 0n);
    const periodKey = '2026-03';
    const usage = { ...tenant, userId, ruleId, periodKey };
    const proof = {
      evaluation: {
        organizationId,
        triggerEvent,
        sourceReference: first.orderId,
        origin: 'EVENT',
        outcome: 'EVALUATED',
        subjectUserId: userId,
        ruleIds: [ruleId],
        eventId: initial.event.eventId,
        occurredAt: at,
      },
      details: [{ ruleId, points: 15, periodKey }],
    };
    const readFrozen = jest.fn().mockResolvedValue(proof);
    const reversalDb = { platformOrganizationId, $queryRaw: jest.fn() };
    const onReserved = jest.fn();
    const provider = (input: typeof initial, store?: PurchasePostingFixtureStore) =>
      purchasePostingFixtureProvider(() => ({
        ...(store && { store }),
        reservation: {
          db: input.db,
          marketplace: input.marketplace,
          profile: input.profile,
          onReserved,
        },
        readDelivery: async () => ({ event: input.event, asOf: at }),
        resolveSettlement: async () => route,
        readFrozen,
        readReversal: clear,
        reversalDb,
      })).useFactory();
    const original = await provider(initial);
    expect(await original.deliver(settled)).toStrictEqual({ addedPoints: 15 });
    const saved = JSON.stringify(original.checkpointTenant(tenant));
    const restored = PurchasePostingFixtureStore.restoreTenant(
      reversalDb,
      tenant,
      JSON.parse(saved),
    );
    if (!restored) throw new Error('Missing fixture checkpoint');
    const retry = async (input = reservationFixture(first, 15n, true, [], true)) => {
      const owner = jest.spyOn(input.marketplace, 'order');
      input.event.eventId = 'test-order-redelivery';
      const simulation = await provider(input, restored);
      const result = await simulation.deliver({
        ...settled,
        eventId: 'test-settlement-redelivery',
      });
      expect(owner).toHaveBeenCalledWith(organizationId, first.orderId);
      expect(input.tx.$executeRaw).toHaveBeenCalledTimes(1); // subject lock only
      expect(onReserved).toHaveBeenCalledTimes(1); // original award only
      expect(simulation.checkpointTenant(tenant)).toStrictEqual(JSON.parse(saved));
      return result;
    };
    return { retry, readFrozen, proof, restored, usage };
  }

  it('reopens the original reservation in a fresh provider and spends only the remaining cap', () =>
    runWithContext(principal, async () => {
      const { retry, restored, usage } = await reopenProvider();
      expect(await retry()).toStrictEqual({ addedPoints: 0 });
      const used = restored.usedPoints(usage);
      expect(used).toBe(15n);
      if (used === null) throw new Error('Missing fixture cap');
      const next = settlementFor(second);
      const simulation = new PurchasePostingSimulation(
        () => reserve(second, used),
        clear,
        restored,
        async () => next.route,
      );
      expect(await simulation.deliver(next.settled)).toStrictEqual({ addedPoints: 5 });
      expect(restored.usedPoints(usage)).toBe(20n);
    }));

  it('rejects missing reservations and conflicting frozen proof without reserving again', () =>
    runWithContext(principal, async () => {
      const { retry, readFrozen, proof } = await reopenProvider();
      expect(await retry(reservationFixture(first, 0n))).toBeNull();
      expect(await retry(reservationFixture(first, 20n))).toBeNull();
      expect(readFrozen).toHaveBeenCalledTimes(1);
      readFrozen.mockResolvedValueOnce({
        ...proof,
        evaluation: { ...proof.evaluation, eventId: 'test-order-redelivery' },
      });
      expect(await retry()).toBeNull();
      readFrozen.mockResolvedValueOnce({
        ...proof,
        details: [{ ruleId, points: 15, periodKey: '2026-04' }],
      });
      expect(await retry()).toBeNull();
      expect(await retry()).toStrictEqual({ addedPoints: 0 });
    }));

  async function postedSettlement() {
    const { purchase, route, settled } = settlementFor(first);
    const db = { $queryRaw: jest.fn(), $executeRaw: jest.fn() };
    const store = new PurchasePostingFixtureStore(db);
    const read = jest.fn(() => reserve(first, 15n));
    const resolve = jest
      .fn<Promise<typeof route | null>, [string, string]>()
      .mockResolvedValue(route);
    const state = jest
      .fn<ReturnType<typeof clear> | ReturnType<typeof reversed> | null, [Purchase]>()
      .mockImplementation(reversed)
      .mockImplementationOnce(clear);
    const handler = () => new PurchasePostingSimulation(read, state, store, resolve);
    expect(await handler().deliver(settled)).toEqual({ addedPoints: 5 });
    const grant = handler().reversal(purchase)?.postedGrants(purchase)?.[0];
    if (!grant) throw new Error('Expected a seeded grant');
    const full = {
      ...beforePosting,
      grants: [{ ...grant, userId }],
      evaluation: { userId, rules: [{ ruleId, reservedPoints: grant.points }] },
    };
    const discover = [{ reversalId: caseId, grossMinor: 100n, commissionMinor: 1n, netMinor: 99n }];
    db.$queryRaw.mockImplementation(
      async (sql: TemplateStringsArray, query: { values: unknown[] }) => {
        if (!query.values.includes(organizationId)) return [];
        if (query.values.includes(caseId)) return [applied];
        return sql.join('').includes('jsonb_agg') ? [full] : discover;
      },
    );
    return {
      store,
      handler,
      settled,
      purchase,
      grant,
      db,
      read,
      resolve,
      route,
      state,
      full,
      discover,
    };
  }

  it('matches each order to buyer history through a late offset, duplicate and restart', () =>
    runWithContext(principal, async () => {
      const { store, db, handler } = await postedSettlement();
      const excluded = settlementFor(second);
      const last = settlementFor(third);
      const simulation = new PurchasePostingSimulation(
        (order) => reserve(order, 15n),
        (purchase) => (purchase.orderId === second.orderId ? reversed(purchase) : clear(purchase)),
        store,
        async (_tenant, id) =>
          [excluded, last].find((row) => row.purchase.settlementId === id)?.route ?? null,
      );
      expect(await simulation.simulate(second)).toBe(0);
      expect(runWithContext(buyer, () => simulation.myOutcome(second.orderId))).toBeNull();
      expect(await simulation.deliver(excluded.settled)).toStrictEqual({ addedPoints: 0 });
      expect(await simulation.deliver(excluded.settled)).toStrictEqual({ addedPoints: 0 });
      expect(await simulation.deliver(last.settled)).toStrictEqual({ addedPoints: 5 });
      const page = (target: PurchasePostingFixtureStore, cursor?: string) =>
        runWithContext(buyer, () => {
          const history = target.myOutcomeHistory({ cursor, limit: 2 });
          for (const { orderId, outcome } of history.items) {
            expect(target.myOutcome(orderId)).toStrictEqual(outcome);
          }
          return history;
        });
      const posted = {
        eligible: true,
        status: 'POSTED',
        grantCount: 1,
        originalPoints: '5',
        compensationPoints: '0',
        netPoints: '5',
      };
      const reversedBeforeAward = {
        orderId: second.orderId,
        outcome: { eligible: true, status: 'REVERSED_BEFORE_AWARD', addedPoints: '0' },
      };
      const firstPage = page(store);
      expect(firstPage).toStrictEqual({
        items: [{ orderId: first.orderId, outcome: posted }, reversedBeforeAward],
        nextCursor: second.orderId,
      });
      db.$queryRaw.mockRejectedValueOnce(new Error('Fixture unavailable'));
      expect(await handler().compensate(organizationId, caseId)).toBeNull();
      expect(page(store)).toStrictEqual(firstPage);
      expect(await handler().compensate(organizationId, caseId)).toBe(1);
      expect(await handler().compensate(organizationId, caseId)).toBe(0);
      const after = page(store);
      expect(after).toStrictEqual({
        items: [
          {
            orderId: first.orderId,
            outcome: {
              ...posted,
              status: 'COMPENSATED',
              compensationPoints: '-5',
              netPoints: '0',
              receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
            },
          },
          reversedBeforeAward,
        ],
        nextCursor: second.orderId,
      });
      const tenant = { organizationId };
      const saved = store.checkpointTenant(tenant);
      if (!saved?.excluded) throw new Error('Missing exclusion checkpoint');
      const restore = (value: unknown) =>
        PurchasePostingFixtureStore.restoreTenant(db, tenant, value);
      const fresh = restore(JSON.parse(JSON.stringify(saved)));
      if (!fresh) throw new Error('Missing purchase outcomes');
      expect(page(fresh)).toStrictEqual(after);
      expect(page(fresh, firstPage.nextCursor)).toStrictEqual({
        items: [{ orderId: third.orderId, outcome: posted }],
      });
      expect(page(fresh, third.orderId)).toStrictEqual({ items: [] });
      for (const other of [
        { ...buyer, userId: 'USR-TEST-PEER' },
        { ...buyer, organizationId: supplier },
      ]) {
        runWithContext(other, () => {
          expect(fresh.myOutcome(first.orderId)).toBeNull();
          expect(fresh.myOutcome(second.orderId)).toBeNull();
          expect(fresh.myOutcomeHistory({})).toStrictEqual({ items: [] });
          expect(() => fresh.myOutcomeHistory({ cursor: second.orderId })).toThrow();
        });
      }
      const row = saved.excluded[0]!;
      expect(
        store.checkpointTenant(tenant, {
          ...saved,
          excluded: [{ ...row, afterPostings: 0 }],
        }),
      ).toBeNull();
      for (const invalid of [
        [row, row],
        [{ ...row, afterPostings: saved.postings.length + 1 }],
        [{ ...row, purchase: { ...row.purchase, userId: 'USR-TEST-PEER' } }],
        [{ ...row, purchase: { ...row.purchase, organizationId: supplier } }],
        [{ ...row, claim: saved.postings[0]?.claim }],
      ])
        expect(restore({ ...saved, excluded: invalid })).toBeNull();
    }));

  it('recovers a missed reversal on settlement replay without another reservation', () =>
    runWithContext(principal, async () => {
      const { handler, settled, purchase, grant, db, read } = await postedSettlement();
      const retry = { ...settled, eventId: 'test-redelivery' };
      expect(await handler().deliver(retry)).toEqual({ addedPoints: 0 });
      expect(handler().statement(purchase)?.netPoints).toBe(0n);
      expect(await handler().deliver(settled)).toEqual({ addedPoints: 0 });
      expect(handler().reversal(purchase)?.balance(purchase)).toEqual({
        netPoints: 0n,
        compensations: [{ grantId: grant.id, points: -5n }],
      });
      expect(runWithContext(buyer, () => handler().myStatement(first.orderId))).toEqual({
        originalPoints: '5',
        compensationPoints: '-5',
        netPoints: '0',
      });
      expect(read).toHaveBeenCalledTimes(1);
      expect(db.$executeRaw).not.toHaveBeenCalled();
    }));

  it('rechecks a retained partial refund when a completion replay sees stale clearance', () =>
    runWithContext(principal, async () => {
      const { handler, store, purchase, db, full, settled, state, read } = await postedSettlement();
      full.status = 'PARTIALLY_REVERSED';
      full.fullyReversed = false;
      expect(await handler().compensate(organizationId, caseId)).toBeNull();
      const observed = store.checkpoint(purchase);
      expect(observed?.partialRefunds).toHaveLength(1);

      state.mockImplementation(clear);
      db.$queryRaw.mockRejectedValueOnce(new Error('unavailable'));
      expect(await handler().deliver(settled)).toBeNull();
      expect(await handler().deliver(settled)).toBeNull();
      expect(store.checkpoint(purchase)).toStrictEqual(observed);

      full.status = 'REVERSED';
      full.fullyReversed = true;
      for (const signal of [settled, { ...settled, eventId: 'test-replay' }]) {
        expect(await handler().deliver(signal)).toEqual({ addedPoints: 0 });
        expect(store.checkpoint(purchase)?.offsets).toHaveLength(1);
      }
      expect(read).toHaveBeenCalledTimes(1);
    }));

  it('keeps the posted grant reference through partial evidence, full compensation and recovery', () =>
    runWithContext(principal, async () => {
      const { handler, store, purchase, db, full, grant } = await postedSettlement();
      const breakdown = (fixture: PurchasePostingFixtureStore) =>
        runWithContext(buyer, () => fixture.myBreakdown(purchase.orderId, true));
      const opening = breakdown(store);
      const lineRef = opening?.lines[0]?.lineRef;
      expect(lineRef).toMatch(/^[a-f0-9]{64}$/);
      const checkpoint = store.checkpoint(purchase);
      if (!checkpoint) throw new Error('Missing fixture posting');

      // The same rule, amount and position with a different grant is a different award.
      const replacement = PurchasePostingFixtureStore.restore(db, purchase, {
        ...checkpoint,
        grants: [{ ...grant, id: `RWD_${'5'.repeat(26)}` }],
      });
      if (!replacement) throw new Error('Missing replacement posting');
      const otherRef = breakdown(replacement)?.lines[0]?.lineRef;
      expect(otherRef).toMatch(/^[a-f0-9]{64}$/);
      expect(otherRef).not.toBe(lineRef);

      full.status = 'PARTIALLY_REVERSED';
      full.fullyReversed = false;
      expect(await handler().compensate(organizationId, caseId)).toBeNull();
      expect(breakdown(store)).toStrictEqual(opening);
      const observed = store.checkpoint(purchase);
      expect(observed).toStrictEqual({
        ...checkpoint,
        partialRefunds: [
          { reversalId: caseId, receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/) },
        ],
      });
      const tenant = { organizationId };
      const partial = { ...tenant, postings: [observed] };
      const initial = PurchasePostingFixtureStore.restore(db, purchase, checkpoint);
      expect(initial?.checkpointTenant(tenant, partial)).toBeNull();
      expect(
        store.checkpointTenant(tenant, { ...tenant, postings: [checkpoint] }, 'partial-only'),
      ).toStrictEqual(partial);

      full.status = 'REVERSED';
      full.fullyReversed = true;
      const offset = { originalPoints: '5', compensationPoints: '-5', netPoints: '0' };
      for (const added of [1, 0]) {
        expect(await handler().compensate(organizationId, caseId)).toBe(added);
        expect(breakdown(store)).toStrictEqual({ ...offset, lines: [{ ...offset, lineRef }] });
      }
      expect(store.checkpointTenant(tenant, partial, 'partial-only')).toBeNull();
      expect(store.checkpointTenant(tenant, partial)?.postings[0]?.partialRefunds).toStrictEqual(
        observed?.partialRefunds,
      );
      const restored = PurchasePostingFixtureStore.restore(
        db,
        purchase,
        store.checkpoint(purchase),
      );
      if (!restored) throw new Error('Missing compensated posting');
      expect(breakdown(restored)).toStrictEqual(breakdown(store));
    }));

  it('binds a receipt to exact offsets and requires confirmed replay for a legacy checkpoint', () =>
    runWithContext(principal, async () => {
      const { handler, store, purchase, db, full, grant } = await postedSettlement();
      const checkpoint = store.checkpoint(purchase);
      if (!checkpoint) throw new Error('Missing fixture posting');
      const restore = (saved: unknown) => PurchasePostingFixtureStore.restore(db, purchase, saved);
      const receipt = (fixture: PurchasePostingFixtureStore) =>
        runWithContext(buyer, () => fixture.myCompensationReceipt(purchase.orderId));
      expect(await handler().compensate(organizationId, caseId)).toBe(1);
      const saved = store.checkpoint(purchase);
      if (!saved?.compensationRef) throw new Error('Missing compensation reference');
      const original = receipt(store);
      expect(original?.receiptRef).toBe(saved.compensationRef);
      expect(restore({ ...checkpoint, compensationRef: saved.compensationRef })).toBeNull();
      expect(restore({ ...saved, compensationRef: '0'.repeat(64) })).toBeNull();
      const replacement = `RWD_${'5'.repeat(26)}`;
      expect(
        restore({
          ...saved,
          grants: [{ ...grant, id: replacement }],
          offsets: [{ grantId: replacement, points: '-5' }],
        }),
      ).toBeNull();

      const legacy = { ...checkpoint, offsets: saved.offsets };
      const recovered = restore(legacy);
      if (!recovered) throw new Error('Missing legacy posting');
      const tenant = { organizationId };
      const current = { ...tenant, postings: [saved] };
      expect(recovered.checkpointTenant(tenant, current)).toBeNull();
      expect(receipt(recovered)).toBeNull();
      full.status = 'PARTIALLY_REVERSED';
      full.fullyReversed = false;
      const replay = () => recovered.reversal(purchase)?.simulate(purchase, caseId);
      expect(await replay()).toBeNull();
      expect(receipt(recovered)).toBeNull();
      full.status = 'REVERSED';
      full.fullyReversed = true;
      expect(await replay()).toBe(0);
      expect(receipt(recovered)).toStrictEqual(original);
      expect(recovered.checkpointTenant(tenant, { ...tenant, postings: [legacy] })).toStrictEqual(
        current,
      );
    }));

  it('recovers a missed case after restart and retains the exact offset before any retry', () =>
    runWithContext(principal, async () => {
      const { store, settled, purchase, grant, db, read, resolve, state } =
        await postedSettlement();
      const restart = (previous: PurchasePostingFixtureStore): PurchasePostingFixtureStore => {
        const saved: unknown = JSON.parse(JSON.stringify(previous.checkpoint(purchase)));
        const fresh = PurchasePostingFixtureStore.restore(db, purchase, saved);
        if (!fresh) throw new Error('Missing fixture posting');
        return fresh;
      };
      const recovered = restart(store);
      const handler = new PurchasePostingSimulation(read, state, recovered, resolve);
      const duplicate = { ...settled, eventId: 'test-duplicate' };
      expect(await Promise.all([handler.deliver(settled), handler.deliver(duplicate)])).toEqual([
        { addedPoints: 0 },
        { addedPoints: 0 },
      ]);
      const committed = recovered.checkpoint(purchase);
      expect(committed?.offsets).toEqual([{ grantId: grant.id, points: '-5' }]);
      expect(store.checkpoint(purchase)?.offsets).toEqual([]);
      const fresh = restart(recovered);
      const retry = new PurchasePostingSimulation(read, state, fresh, resolve);
      expect(runWithContext(buyer, () => retry.myStatement(first.orderId))).toEqual({
        originalPoints: '5',
        compensationPoints: '-5',
        netPoints: '0',
      });
      db.$queryRaw.mockRejectedValueOnce(new Error('unavailable'));
      expect(await retry.deliver(duplicate)).toBeNull();
      expect(fresh.checkpoint(purchase)).toStrictEqual(committed);
      expect(await retry.deliver(settled)).toEqual({ addedPoints: 0 });
      expect(await retry.compensate(organizationId, caseId)).toBe(0);
      expect(fresh.checkpoint(purchase)).toStrictEqual(committed);
      expect(read).toHaveBeenCalledTimes(1);
      expect(db.$executeRaw).not.toHaveBeenCalled();
    }));

  async function checkpointBatch() {
    const original = await postedSettlement();
    const { store, handler, purchase } = original;
    expect(await handler().compensate(organizationId, caseId)).toBe(1);
    const peer = settlementFor({ ...second, userId: 'USR-TEST-PEER' });
    const last = settlementFor({ ...third, orderId: 'ORD_00000000000000000000000000' });
    const read = jest.fn((scope: typeof first) =>
      reserve(scope, 15n, true, [{ id: `RWR_${'2'.repeat(26)}`, used: 18n }]),
    );
    const resolve = async (_tenant: string, id: string) =>
      [peer, last].find(({ purchase }) => purchase.settlementId === id)?.route ?? null;
    const posting = new PurchasePostingSimulation(read, clear, store, resolve);
    for (const { settled } of [peer, last])
      expect(await posting.deliver(settled)).toEqual({ addedPoints: 7 });

    const entries = [purchase, peer.purchase, last.purchase].map((scope) => {
      const checkpoint = store.checkpoint(scope);
      if (!checkpoint) throw new Error('Missing fixture posting');
      return { scope, checkpoint };
    });
    original.db.$queryRaw.mockClear();
    return { original, entries, peer, last, read, resolve };
  }

  it('restores posting order, buyer cursors, frozen grants and offsets across duplicate deliveries', () =>
    runWithContext(principal, async () => {
      const { original, entries, peer, last, read, resolve } = await checkpointBatch();
      const { store, db, settled, state } = original;
      const page = runWithContext(buyer, () => store.myHistory({ limit: 1 }));
      expect(page).toStrictEqual({
        items: [
          { orderId: first.orderId, originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
        ],
        nextCursor: first.orderId,
      });
      const saved = entries.map(({ scope, checkpoint }) => ({
        scope,
        checkpoint: JSON.parse(JSON.stringify(checkpoint)) as unknown,
      }));
      const fresh = PurchasePostingFixtureStore.restoreMany(db, saved);
      if (!fresh) throw new Error('Missing restored store');
      expect(db.$queryRaw).not.toHaveBeenCalled();
      const history = (cursor?: string) =>
        runWithContext(buyer, () => fresh.myHistory({ cursor, limit: 1 }));
      expect(history()).toStrictEqual(page);
      const compensated = () =>
        runWithContext(buyer, () => fresh.myHistory({ compensatedOnly: true, limit: 1 }));
      expect(compensated()).toStrictEqual({ items: page.items });
      expect(db.$queryRaw).not.toHaveBeenCalled();
      const totals = { originalPoints: '7', compensationPoints: '0', netPoints: '7' };
      expect(history(page.nextCursor)).toStrictEqual({
        items: [{ orderId: last.purchase.orderId, ...totals }],
      });
      expect(() => history(peer.purchase.orderId)).toThrow();
      expect(
        runWithContext({ ...buyer, userId: peer.purchase.userId }, () => fresh.myHistory({})),
      ).toStrictEqual({ items: [{ orderId: peer.purchase.orderId, ...totals }] });
      for (const { scope, checkpoint } of entries)
        expect(fresh.checkpoint(scope)).toStrictEqual(checkpoint);

      const offset = new PurchasePostingSimulation(original.read, state, fresh, original.resolve);
      const open = new PurchasePostingSimulation(read, clear, fresh, resolve);
      expect(
        await Promise.all([
          offset.deliver(settled),
          open.deliver(last.settled),
          open.deliver({ ...last.settled, eventId: 'test-retry' }),
        ]),
      ).toEqual([{ addedPoints: 0 }, { addedPoints: 0 }, { addedPoints: 0 }]);
      expect(await offset.compensate(organizationId, caseId)).toBe(0);
      expect(compensated()).toStrictEqual({ items: page.items });
      expect(original.read).toHaveBeenCalledTimes(1);
      for (const { scope, checkpoint } of entries)
        expect(fresh.checkpoint(scope)).toStrictEqual(checkpoint);
      expect(db.$executeRaw).not.toHaveBeenCalled();
    }));

  it('rejects the entire restart on a late collision, foreign scope or inconsistent record', () =>
    runWithContext(principal, async () => {
      const {
        original: { store, db },
        entries,
      } = await checkpointBatch();
      const [head, peer, tail] = entries;
      const { scope, checkpoint } = tail;
      const { claim, grants } = checkpoint;
      const foreign = { ...scope, organizationId: 'ORG-TEST-FOREIGN' };
      const duplicateOrder = { ...scope, orderId: head.scope.orderId };
      const duplicateSettlement = { ...scope, settlementId: head.scope.settlementId };
      const restore = (batch: Parameters<typeof PurchasePostingFixtureStore.restoreMany>[1]) =>
        PurchasePostingFixtureStore.restoreMany(db, batch);
      expect(restore([])).toBeNull();
      expect(runWithContext(buyer, () => restore(entries))).toBeNull();
      for (const invalid of [
        head,
        { scope: duplicateOrder, checkpoint: { ...checkpoint, purchase: duplicateOrder } },
        {
          scope: duplicateSettlement,
          checkpoint: {
            ...checkpoint,
            purchase: duplicateSettlement,
            claim: { ...claim, settlementId: duplicateSettlement.settlementId },
          },
        },
        {
          scope: foreign,
          checkpoint: {
            ...checkpoint,
            purchase: foreign,
            claim: {
              ...claim,
              organizationId: foreign.organizationId,
              payerOrganizationId: foreign.organizationId,
            },
          },
        },
        { scope: { ...scope, userId: peer.scope.userId }, checkpoint },
        { scope, checkpoint: null },
        {
          scope,
          checkpoint: {
            ...checkpoint,
            claim: { ...claim, journalId: head.checkpoint.claim.journalId },
          },
        },
        {
          scope,
          checkpoint: {
            ...checkpoint,
            claim: { ...claim, transactionId: head.checkpoint.claim.transactionId },
          },
        },
        {
          scope,
          checkpoint: {
            ...checkpoint,
            grants: [grants[0], { ...grants[1], id: head.checkpoint.grants[0].id }],
          },
        },
        { scope, checkpoint: { ...checkpoint, offsets: head.checkpoint.offsets } },
      ])
        expect(restore([head, peer, invalid])).toBeNull();
      for (const entry of entries)
        expect(store.checkpoint(entry.scope)).toStrictEqual(entry.checkpoint);
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(db.$executeRaw).not.toHaveBeenCalled();
    }));

  it('rejects foreign, incomplete or inconsistent fixture records before recovery', () =>
    runWithContext(principal, async () => {
      const { store, purchase, grant, db, settled, handler } = await postedSettlement();
      const original = store.checkpoint(purchase);
      if (!original) throw new Error('Missing fixture posting');
      const foreign = 'ORG-TEST-OTHER';
      const restore = (input: unknown): PurchasePostingFixtureStore | null =>
        PurchasePostingFixtureStore.restore(db, purchase, input);
      for (const caller of [buyer, { ...principal, organizationId: foreign }]) {
        expect(runWithContext(caller, () => store.checkpoint(purchase))).toBeNull();
        expect(runWithContext(caller, () => restore(original))).toBeNull();
      }
      const offset = { grantId: grant.id, points: '-5' };
      const another = {
        ...grant,
        ruleId: `RWR_${'2'.repeat(26)}`,
        id: second.orderId.replace('ORD', 'RWD'),
      };
      for (const patch of [
        { purchase: { ...purchase, userId: 'USR-OTHER' } },
        { claim: { ...original.claim, payerOrganizationId: foreign } },
        { grants: [{ ...grant, points: 6 }] },
        { offsets: [{ ...offset, points: '-4' }] },
        { offsets: [{ ...offset, grantId: another.id }] },
        { offsets: [offset, offset] },
        {
          offsets: [offset],
          grants: [grant, another],
          details: [...original.details, { ...original.details[0], ruleId: another.ruleId }],
        },
      ])
        expect(restore({ ...original, ...patch })).toBeNull();
      db.$queryRaw.mockResolvedValueOnce([]);
      expect(await handler().deliver(settled)).toBeNull();
      expect(store.checkpoint(purchase)).toStrictEqual(original);
      expect(db.$executeRaw).not.toHaveBeenCalled();
    }));

  it('shares one offset across concurrent settlement replays and reversal delivery', () =>
    runWithContext(principal, async () => {
      const { handler, settled, purchase, grant, read, db } = await postedSettlement();
      const reversal = {
        ...settled,
        eventId: 'test-reversal',
        eventName: 'SETTLEMENT_REVERSAL_APPLIED',
        aggregateType: 'SettlementReversal',
        aggregateId: caseId,
        payload: { reversalId: caseId, status: 'APPLIED' },
      };
      const [a, b, offset] = await Promise.all(
        [settled, settled, reversal].map((event) => handler().deliver(event)),
      );
      expect([a, b]).toEqual([{ addedPoints: 0 }, { addedPoints: 0 }]);
      expect([{ compensatedGrants: 0 }, { compensatedGrants: 1 }]).toContainEqual(offset);
      expect(await handler().deliver(reversal)).toEqual({ compensatedGrants: 0 });
      expect(handler().reversal(purchase)?.balance(purchase)).toEqual({
        netPoints: 0n,
        compensations: [{ grantId: grant.id, points: -5n }],
      });
      expect(read).toHaveBeenCalledTimes(1);
      expect(db.$executeRaw).not.toHaveBeenCalled();
    }));

  it('rejects changed settlement claims, foreign routes and unconfirmed reversal evidence', () =>
    runWithContext(principal, async () => {
      const { handler, settled, purchase, read, db, resolve, route, state, full, discover } =
        await postedSettlement();
      const replay = () => handler().deliver(settled);
      const foreign = 'ORG-TEST-OTHER';
      expect(await runWithContext(buyer, replay)).toBeNull();
      expect(await runWithContext({ ...principal, organizationId: foreign }, replay)).toBeNull();
      expect(resolve).toHaveBeenCalledTimes(1);
      for (const change of [
        { transactionId: second.orderId.replace('ORD', 'TXN') },
        { payeeOrganizationId: foreign },
        { commissionAmountMinor: '2', netAmountMinor: '98' },
        { grossAmountMinor: '101', netAmountMinor: '100' },
        { journalId: second.orderId.replace('ORD', 'JRN') },
        { settledAt: '2026-03-02T00:00:00.000Z' },
      ]) {
        resolve.mockResolvedValueOnce({
          ...route,
          journalId: change.journalId ?? route.journalId,
          settledAt: change.settledAt ?? route.settledAt,
        });
        expect(
          await handler().deliver({ ...settled, payload: { ...settled.payload, ...change } }),
        ).toBeNull();
      }
      for (const owner of [
        null,
        { ...route, organizationId: foreign },
        { ...route, userId: 'USR-OTHER' },
        { ...route, orderId: second.orderId },
      ]) {
        resolve.mockResolvedValueOnce(owner);
        expect(await replay()).toBeNull();
      }
      state
        .mockReturnValueOnce(null)
        .mockReturnValueOnce(reversed({ ...purchase, organizationId: foreign }));
      expect(await replay()).toBeNull();
      expect(await replay()).toBeNull();
      expect(db.$queryRaw).not.toHaveBeenCalled();
      db.$queryRaw.mockRejectedValueOnce(new Error('Unavailable'));
      expect(await replay()).toBeNull();
      // Reversal projection and owner discovery must agree, even when
      // reconciliation would normally accept a confirmed clear settlement.
      db.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: purchase.settlementId,
          organizationId,
          payerOrganizationId: organizationId,
          payeeOrganizationId: supplier,
          sourceType: 'ORDER',
          grossAmountMinor: 100n,
          netAmountMinor: 100n,
          commissionAmountMinor: 0n,
          legCount: 2n,
          payerLegs: 1n,
          payeeLegs: 1n,
          commissionLegs: 0n,
          sourceReference: purchase.orderId,
          transactionType: 'MARKETPLACE_ORDER',
          businessLine: 'PARTS',
          status: 'SETTLED',
        },
      ]);
      expect(await replay()).toBeNull();
      for (const snapshot of [
        { ...full, cases: ['APPLIED', 'OPEN'] },
        { ...full, evaluation: { ...full.evaluation, userId: 'USR-OTHER' } },
        { ...full, grants: full.grants.map((grant) => ({ ...grant, points: 6 })) },
      ]) {
        db.$queryRaw
          .mockResolvedValueOnce(discover)
          .mockResolvedValueOnce([applied])
          .mockResolvedValueOnce([snapshot]);
        expect(await replay()).toBeNull();
      }
      expect(handler().statement(purchase)?.netPoints).toBe(5n);
      expect(await replay()).toEqual({ addedPoints: 0 });
      expect(handler().statement(purchase)?.netPoints).toBe(0n);
      db.$queryRaw.mockRejectedValueOnce(new Error('Unavailable'));
      expect(await replay()).toBeNull();
      expect(read).toHaveBeenCalledTimes(1);
      expect(db.$executeRaw).not.toHaveBeenCalled();
    }));

  it('bounds recovery to one buyer’s postings and rejects foreign or unposted cursors before reads', () =>
    runWithContext(principal, async () => {
      const other = { ...second, userId: 'USR-TEST-OTHER' };
      const suppressed = { ...first, orderId: 'ORD_00000000000000000000000004' };
      const query = jest.fn().mockResolvedValue([]);
      const store = new PurchasePostingFixtureStore({ $queryRaw: query });
      const handler = () =>
        new PurchasePostingSimulation(
          (scope) => reserve(scope, 15n),
          (purchase) =>
            purchase.orderId === suppressed.orderId ? reversed(purchase) : clear(purchase),
          store,
        );
      const page = { organizationId, userId, limit: 1 };
      expect(await handler().reconcile(page)).toEqual({ items: [] });
      expect(await handler().simulate(third)).toBe(5);
      expect(await handler().simulate(third)).toBe(0);
      expect(await handler().simulate(other)).toBe(5);
      expect(await handler().simulate(suppressed)).toBe(0);
      expect(await handler().simulate(first)).toBe(5);
      for (const change of [
        { organizationId: supplier },
        { limit: 0 },
        { limit: 101 },
        { limit: 1.5 },
        { sortDir: 'desc' },
        { compensatedOnly: true },
        { cursor: other.orderId },
        { cursor: suppressed.orderId },
        { cursor: 'invalid' },
        { settlementId: applied.settlementId },
      ]) {
        expect(await handler().reconcile({ ...page, ...change })).toBeNull();
      }
      for (const caller of [
        { ...principal, roles: [] },
        { ...principal, callerService: 'marketplace-service' },
        { ...principal, organizationId: supplier },
      ]) {
        await runWithContext(caller, async () => {
          expect(await handler().reconcile(page)).toBeNull();
        });
      }
      expect(query).not.toHaveBeenCalled();
      expect(await handler().reconcile(page)).toEqual({
        items: [{ orderId: third.orderId, status: 'UNRESOLVED', compensatedGrants: null }],
        nextCursor: third.orderId,
        retryPage: { limit: 1 },
      });
      expect(query).toHaveBeenCalledTimes(2);
      expect(await handler().reconcile({ ...page, cursor: third.orderId })).toEqual({
        items: [{ orderId: first.orderId, status: 'UNRESOLVED', compensatedGrants: null }],
        retryPage: { cursor: third.orderId, limit: 1 },
      });
      expect(query).toHaveBeenCalledTimes(4);
      for (const [index, order] of [third, first].entries()) {
        expect(query.mock.calls[index * 2][1].values).toEqual(
          expect.arrayContaining([
            organizationId,
            order.orderId,
            order.orderId.replace('ORD', 'STL'),
          ]),
        );
      }
      expect(await handler().reconcile({ ...page, cursor: first.orderId })).toEqual({ items: [] });
    }));

  it('rejects unauthorized tenant scans, supplied subjects and invalid anchors before reads', () =>
    runWithContext(principal, async () => {
      const query = jest.fn();
      const handler = new PurchasePostingSimulation(
        (scope) => reserve(scope, 15n),
        (purchase) => (purchase.orderId === second.orderId ? reversed(purchase) : clear(purchase)),
        { $queryRaw: query },
      );
      const page = { organizationId };
      expect(await handler.reconcileTenant(page)).toStrictEqual({ items: [] });
      expect(await handler.simulate(first)).toBe(5);
      expect(await handler.simulate(second)).toBe(0);
      expect(await handler.reconcile(page)).toBeNull();
      for (const change of [
        { organizationId: supplier },
        { userId },
        { settlementId: applied.settlementId },
        { sortDir: 'desc' },
        { compensatedOnly: true },
        { cursor: second.orderId },
        { cursor: 'invalid' },
        { limit: 0 },
        { limit: 101 },
        { limit: 1.5 },
      ]) {
        expect(await handler.reconcileTenant({ ...page, ...change })).toBeNull();
      }
      for (const caller of [
        buyer,
        { ...buyer, roles: ['SYSTEM'] },
        { ...principal, roles: [] },
        { ...principal, callerService: 'marketplace-service' },
        { ...principal, organizationId: supplier },
      ]) {
        await runWithContext(caller, async () => {
          expect(await handler.reconcileTenant(page)).toBeNull();
        });
      }
      expect(query).not.toHaveBeenCalled();
    }));

  it('pages seeded buyers in one tenant and offsets once across outage retry and duplicate delivery', () =>
    runWithContext(principal, async () => {
      const peer = { ...second, userId: 'USR-TEST-PEER' };
      const foreign = { ...third, organizationId: 'ORG-TEST-FOREIGN' };
      const query = jest.fn();
      const store = new PurchasePostingFixtureStore({ $queryRaw: query });
      const handler = () =>
        new PurchasePostingSimulation((scope) => reserve(scope, 15n), clear, store);
      const page = { organizationId, limit: 1 };
      const recover = () => handler().reconcileTenant(page);
      expect(await handler().simulate(peer)).toBe(5);
      await runWithContext({ ...principal, organizationId: foreign.organizationId }, async () => {
        expect(await handler().simulate(foreign)).toBe(5);
      });
      expect(await handler().simulate(peer)).toBe(0);
      expect(await handler().simulate(first)).toBe(5);
      expect(await handler().reconcileTenant({ ...page, cursor: foreign.orderId })).toBeNull();
      expect(await handler().reconcile({ ...page, userId, cursor: peer.orderId })).toBeNull();
      expect(query).not.toHaveBeenCalled();

      const peerCase = `SRV_${'4'.repeat(26)}`;
      const evidence = [peer, first].map((order) => {
        const { orderId, userId } = order;
        const settlementId = orderId.replace('ORD', 'STL');
        const scope = { ...order, settlementId };
        const grants = handler().reversal(scope)?.postedGrants(scope);
        const reversalId = order === peer ? peerCase : caseId;
        return {
          target: { ...applied, orderId, settlementId, reversalId },
          snapshot: {
            ...beforePosting,
            grants: grants?.map((grant) => ({ ...grant, userId })),
            evaluation: { userId, rules: [{ ruleId, reservedPoints: 5 }] },
          },
        };
      });
      query
        .mockRejectedValueOnce(new Error('reader unavailable'))
        .mockImplementation(
          async (sql: TemplateStringsArray, { values }: { values: unknown[] }) => {
            for (const { target, snapshot } of evidence) {
              if (values.includes(target.reversalId)) return [target];
              if (values.includes(target.orderId) && values.includes(target.settlementId)) {
                return sql.join('').includes('jsonb_agg')
                  ? [snapshot]
                  : [{ reversalId: target.reversalId, grossMinor: 100n }];
              }
            }
            return [];
          },
        );
      const initial = await recover();
      expect(initial).toStrictEqual({
        items: [{ orderId: peer.orderId, status: 'UNRESOLVED', compensatedGrants: null }],
        nextCursor: peer.orderId,
        retryPage: { limit: 1 },
      });
      expect(query).toHaveBeenCalledTimes(1);
      const personal = (owner: typeof first, orderId = owner.orderId) =>
        runWithContext(
          { ...buyer, organizationId: owner.organizationId, userId: owner.userId },
          () => handler().myStatement(orderId),
        );
      const awarded = { originalPoints: '5', compensationPoints: '0', netPoints: '5' };
      expect(personal(peer)).toStrictEqual(awarded);
      expect(personal(first)).toStrictEqual(awarded);
      expect(
        await handler().reconcileTenant({ ...page, cursor: initial?.nextCursor }),
      ).toStrictEqual({
        items: [{ orderId: first.orderId, status: 'COMPENSATED', compensatedGrants: 1 }],
      });
      const statements = () => [personal(peer), personal(first)];
      const afterNextPage = [
        awarded,
        { originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
      ];
      expect(statements()).toStrictEqual(afterNextPage);
      expect(
        await handler().reconcileTenant({ ...page, cursor: initial?.nextCursor }),
      ).toStrictEqual({
        items: [{ orderId: first.orderId, status: 'ALREADY_COMPENSATED', compensatedGrants: 0 }],
      });
      expect(statements()).toStrictEqual(afterNextPage);
      const deliver = () => handler().compensate(organizationId, peerCase);
      const [retry, delivery, duplicate] = await Promise.all([
        handler().reconcileTenant({ organizationId, ...initial?.retryPage }),
        deliver(),
        deliver(),
      ]);
      expect(retry?.nextCursor).toBe(peer.orderId);
      expect(retry?.retryPage).toBeUndefined();
      expect([retry?.items[0]?.compensatedGrants, delivery, duplicate].sort()).toEqual([0, 0, 1]);
      expect(await handler().reconcileTenant({ organizationId })).toStrictEqual({
        items: [peer, first].map(({ orderId }) => ({
          orderId,
          status: 'ALREADY_COMPENSATED',
          compensatedGrants: 0,
        })),
      });
      const offset = { originalPoints: '5', compensationPoints: '-5', netPoints: '0' };
      expect(personal(peer)).toStrictEqual(offset);
      expect(personal(first)).toStrictEqual(offset);
      expect(personal(first, peer.orderId)).toBeNull();
      expect(personal(peer, first.orderId)).toBeNull();
      expect(personal(foreign)).toStrictEqual(awarded);
      for (const [, { values }] of query.mock.calls) {
        expect(values).toContain(organizationId);
        expect(values).not.toContain(foreign.organizationId);
        expect(values).not.toContain(foreign.orderId);
      }
    }));

  it('retries a mixed page after a failed read without duplicate offsets or newly posted orders', () =>
    runWithContext(principal, async () => {
      const fourth = { ...first, orderId: 'ORD_00000000000000000000000004' };
      const orders = [first, second, third, fourth];
      const query = jest.fn();
      const handler = new PurchasePostingSimulation((scope) => reserve(scope, 15n), clear, {
        $queryRaw: query,
      });
      for (const order of orders) expect(await handler.simulate(order)).toBe(5);
      function purchase(order: typeof first): Purchase {
        return { ...order, settlementId: order.orderId.replace('ORD', 'STL') };
      }
      function queueApplied(order: typeof first, reversalId: string): void {
        const scope = purchase(order);
        const grants = handler.reversal(scope)?.postedGrants(scope);
        query
          .mockResolvedValueOnce([{ reversalId, grossMinor: 100n }])
          .mockResolvedValueOnce([
            { ...applied, orderId: scope.orderId, settlementId: scope.settlementId, reversalId },
          ])
          .mockResolvedValueOnce([
            {
              ...beforePosting,
              grants: grants?.map((grant) => ({ ...grant, userId })),
              evaluation: { userId, rules: [{ ruleId, reservedPoints: 5 }] },
            },
          ]);
      }
      const fourthCase = `SRV_${'4'.repeat(26)}`;
      function queueRemainingEvidence(): void {
        query.mockResolvedValueOnce([]).mockResolvedValueOnce([
          {
            id: purchase(third).settlementId,
            organizationId,
            payerOrganizationId: organizationId,
            payeeOrganizationId: supplier,
            sourceType: 'ORDER',
            grossAmountMinor: 100n,
            netAmountMinor: 100n,
            commissionAmountMinor: 0n,
            legCount: 2n,
            payerLegs: 1n,
            payeeLegs: 1n,
            commissionLegs: 0n,
            sourceReference: third.orderId,
            transactionType: 'MARKETPLACE_ORDER',
            businessLine: 'PARTS',
            status: 'SETTLED',
          },
        ]);
        queueApplied(fourth, fourthCase);
      }
      const page = { organizationId, userId };
      queueApplied(first, caseId);
      expect(await handler.reconcile({ ...page, limit: 1 })).toEqual({
        items: [{ orderId: first.orderId, status: 'COMPENSATED', compensatedGrants: 1 }],
        nextCursor: first.orderId,
      });
      queueApplied(first, caseId);
      query.mockRejectedValueOnce(new Error('reader unavailable'));
      queueRemainingEvidence();
      const partial = await handler.reconcile(page);
      expect(partial).toStrictEqual({
        retryPage: { limit: orders.length },
        items: [
          { orderId: first.orderId, status: 'ALREADY_COMPENSATED', compensatedGrants: 0 },
          { orderId: second.orderId, status: 'UNRESOLVED', compensatedGrants: null },
          { orderId: third.orderId, status: 'NO_APPLIED_REVERSAL', compensatedGrants: 0 },
          { orderId: fourth.orderId, status: 'COMPENSATED', compensatedGrants: 1 },
        ],
      });
      expect(orders.map((order) => handler.statement(purchase(order))?.netPoints)).toEqual([
        0n,
        5n,
        5n,
        0n,
      ]);
      const newest = (cursor?: string) =>
        runWithContext(buyer, () =>
          handler.myHistory({ compensatedOnly: true, sortDir: 'desc', limit: 1, cursor }),
        );
      const head = newest();
      expect(head.nextCursor).toBe(fourth.orderId);
      expect(newest(head.nextCursor).items.map((item) => item.orderId)).toEqual([first.orderId]);
      expect(() => newest(second.orderId)).toThrow('Request validation failed');

      const fifth = { ...first, orderId: 'ORD_00000000000000000000000005' };
      expect(await handler.simulate(fifth)).toBe(5);
      queueApplied(first, caseId);
      queueApplied(second, `SRV_${'2'.repeat(26)}`);
      queueRemainingEvidence();
      expect(await handler.reconcile({ ...page, ...partial?.retryPage })).toStrictEqual({
        items: [
          { orderId: first.orderId, status: 'ALREADY_COMPENSATED', compensatedGrants: 0 },
          { orderId: second.orderId, status: 'COMPENSATED', compensatedGrants: 1 },
          { orderId: third.orderId, status: 'NO_APPLIED_REVERSAL', compensatedGrants: 0 },
          { orderId: fourth.orderId, status: 'ALREADY_COMPENSATED', compensatedGrants: 0 },
        ],
        nextCursor: fourth.orderId,
      });
      const offsets = [...orders, fifth].map(
        (order) => handler.statement(purchase(order))?.compensationPoints,
      );
      expect(offsets).toEqual([-5n, -5n, 0n, -5n, 0n]);
      // The late offset moves the fourth posting's index, never its order ID cursor.
      expect(newest()).toStrictEqual(head);
      expect(newest(head.nextCursor).nextCursor).toBe(second.orderId);
      expect(newest(second.orderId).items.map((item) => item.orderId)).toEqual([first.orderId]);
    }));

  it('recovers missed deliveries across an outage and races event replay without financial writes', () =>
    runWithContext(principal, async () => {
      const bonus = { id: `RWR_${'2'.repeat(26)}`, used: 9n };
      const frozen = await reserve(first, 15n, true, [bonus]);
      const purchase = { ...first, settlementId: frozen.settlementId };
      const db = { $queryRaw: jest.fn(), $executeRaw: jest.fn() };
      const store = new PurchasePostingFixtureStore(db);
      const read = jest
        .fn()
        .mockResolvedValueOnce(frozen)
        .mockResolvedValueOnce(await reserve(second, 15n));
      const handler = () => new PurchasePostingSimulation(read, clear, store);
      expect(await handler().simulate(first)).toBe(16);
      expect(await handler().simulate(second)).toBe(5);
      const grants = handler().reversal(purchase)?.postedGrants(purchase);
      if (!grants) throw new Error('Expected posted grants');
      const full = {
        ...beforePosting,
        grants: grants.map((grant) => ({ ...grant, userId })),
        evaluation: {
          userId,
          rules: frozen.details.map(({ ruleId, points }) => ({ ruleId, reservedPoints: points })),
        },
      };
      const discover = [
        { reversalId: caseId, grossMinor: 100n, commissionMinor: 1n, netMinor: 99n },
      ];
      const recover = () => handler().reconcile({ organizationId, userId });
      db.$queryRaw
        .mockRejectedValueOnce(new Error('reader unavailable'))
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      const unresolved = {
        retryPage: { limit: 2 },
        items: [first, second].map(({ orderId }) => ({
          orderId,
          status: 'UNRESOLVED',
          compensatedGrants: null,
        })),
      };
      expect(await recover()).toEqual(unresolved);
      expect(db.$queryRaw).toHaveBeenCalledTimes(3);
      expect(handler().statement(purchase)?.netPoints).toBe(16n);

      db.$queryRaw.mockImplementation(
        async (sql: TemplateStringsArray, query: { values: unknown[] }) => {
          if (!query.values?.includes(organizationId) || query.values.includes(second.orderId))
            return [];
          if (query.values.includes(caseId)) return [applied];
          return sql.join('').includes('jsonb_agg') ? [full] : discover;
        },
      );
      const [recovery, event, retry] = await Promise.all([
        recover(),
        handler().compensate(organizationId, caseId),
        recover(),
      ]);
      expect(
        [recovery?.items[0]?.compensatedGrants, event, retry?.items[0]?.compensatedGrants].sort(),
      ).toEqual([0, 0, 2]);
      const replay = {
        retryPage: unresolved.retryPage,
        items: [
          { orderId: first.orderId, status: 'ALREADY_COMPENSATED', compensatedGrants: 0 },
          unresolved.items[1],
        ],
      };
      expect(await recover()).toEqual(replay);
      expect(handler().statement(purchase)?.lines).toEqual(
        grants.map(({ id, ruleId, points }) => ({
          grantId: id,
          ruleId,
          awardedPoints: BigInt(points),
          compensationPoints: -BigInt(points),
          netPoints: 0n,
        })),
      );
      expect(read).toHaveBeenCalledTimes(2);
      expect(db.$executeRaw).not.toHaveBeenCalled();
    }));

  it('blocks stale credit but keeps a refund unresolved until the posting is recovered', () =>
    runWithContext(principal, async () => {
      const frozen = await reserve(first, 15n);
      const { route, settled } = settlementFor(first);
      const db = { $queryRaw: jest.fn() };
      const handler = new PurchasePostingSimulation(
        async () => frozen,
        clear,
        db,
        async () => route,
      );
      const snapshot = {
        ...beforePosting,
        grants: [{ id: `RWD_${'5'.repeat(26)}`, userId, ruleId, points: 5 }],
        evaluation: { userId, rules: [{ ruleId, reservedPoints: 5 }] },
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        db.$queryRaw.mockResolvedValueOnce([applied]).mockResolvedValueOnce([snapshot]);
        expect(await handler.compensate(organizationId, caseId)).toBeNull();
        expect(await handler.simulate(first)).toBe(0);
        expect(handler.postedPoints(first, ruleId)).toBeUndefined();
        expect(await handler.deliver(settled)).toBeNull();
        expect(runWithContext(buyer, () => handler.myOutcome(first.orderId))).toBeNull();
        expect(runWithContext(buyer, () => handler.myOutcomeHistory({}))).toStrictEqual({
          items: [],
        });
      }
    }));

  it('retains a verified case across duplicate delivery and stale clearance in this tenant only', () =>
    runWithContext(principal, async () => {
      const frozen = await reserve(first, 15n);
      const purchase = { ...first, settlementId: frozen.settlementId };
      const read = jest.fn().mockResolvedValue(frozen);
      const query = jest.fn();
      query.mockImplementation(async (_sql: unknown, { values }: { values: unknown[] }) => {
        if (!values.includes(organizationId)) return [];
        if (values.includes(caseId)) return [applied];
        if (values.includes(first.orderId) && values.includes(frozen.settlementId))
          return [beforePosting];
        return [];
      });
      const store = new PurchasePostingFixtureStore({ $queryRaw: query });
      const handler = () => new PurchasePostingSimulation(read, clear, store);
      const deliver = () => handler().compensate(organizationId, caseId);
      expect(await Promise.all([deliver(), deliver()])).toEqual([0, 0]);
      expect(read).not.toHaveBeenCalled();
      query.mockResolvedValueOnce([applied]).mockResolvedValueOnce([]);
      expect(await deliver()).toBeNull();
      expect(await handler().simulate(first)).toBe(0);
      expect(await deliver()).toBe(0);
      expect(await handler().simulate(first)).toBe(0);
      expect(handler().postedPoints(first, ruleId)).toBeUndefined();
      expect(handler().statement(purchase)).toBeNull();
      expect(handler().reversal(purchase)).toBeNull();

      const tenant = { ...first, organizationId: 'ORG-TEST-SECOND-BUYER' };
      await runWithContext({ ...principal, organizationId: tenant.organizationId }, async () => {
        read.mockResolvedValueOnce(await reserve(tenant, 15n));
        expect(await handler().simulate(tenant)).toBe(5);
      });
    }));

  it('rechecks the posting after reading settlement totals and offsets a racing award once', () =>
    runWithContext(principal, async () => {
      const frozen = await reserve(first, 15n);
      const purchase = { ...first, settlementId: frozen.settlementId };
      const db = { $queryRaw: jest.fn() };
      const store = new PurchasePostingFixtureStore(db);
      const handler = () => new PurchasePostingSimulation(async () => frozen, clear, store);
      const deliver = () => handler().compensate(organizationId, caseId);
      let awarded: number | null = null;
      db.$queryRaw
        .mockResolvedValueOnce([applied])
        .mockImplementationOnce(async () => {
          // A separate handler posts while the pre-posting snapshot is in flight.
          awarded = await handler().simulate(first);
          return [beforePosting];
        })
        .mockImplementation(async (_sql: unknown, { values }: { values: unknown[] }) => {
          if (values.includes(caseId)) return [applied];
          return [
            {
              ...beforePosting,
              grants: handler()
                .reversal(purchase)
                ?.postedGrants(purchase)
                ?.map((grant) => ({
                  ...grant,
                  userId,
                })),
              evaluation: { userId, rules: [{ ruleId, reservedPoints: 5 }] },
            },
          ];
        });
      expect(await deliver()).toBe(1);
      expect(awarded).toBe(5);
      expect(await deliver()).toBe(0);
      expect(handler().statement(purchase)).toMatchObject({
        awardedPoints: 5n,
        compensationPoints: -5n,
        netPoints: 0n,
      });
    }));

  it('does not suppress a valid award for partial, pending, inconsistent or foreign evidence', () =>
    runWithContext(principal, async () => {
      const frozen = await reserve(first, 15n);
      const db = { $queryRaw: jest.fn() };
      const handler = new PurchasePostingSimulation(async () => frozen, clear, db);
      const deliver = () => handler.compensate(organizationId, caseId);
      await runWithContext({ ...principal, organizationId: supplier }, async () => {
        expect(await deliver()).toBeNull();
      });
      expect(db.$queryRaw).not.toHaveBeenCalled();
      for (const rows of [
        [],
        [{ ...beforePosting, status: 'PARTIALLY_REVERSED', fullyReversed: false }],
        [{ ...beforePosting, cases: ['APPLIED', 'OPEN'] }],
        [{ ...beforePosting, cases: ['APPLIED', 'PROPOSED'] }],
        [{ ...beforePosting, fullyReversed: false }],
      ]) {
        db.$queryRaw.mockResolvedValueOnce([applied]).mockResolvedValueOnce(rows);
        expect(await deliver()).toBeNull();
      }
      for (const target of [
        { ...applied, orderId: second.orderId },
        { ...applied, settlementId: `STL_${'9'.repeat(26)}` },
      ]) {
        db.$queryRaw.mockResolvedValueOnce([target]).mockResolvedValueOnce([beforePosting]);
        expect(await deliver()).toBe(0);
      }
      expect(await handler.simulate(first)).toBe(5);
      expect(handler.postedPoints(first, ruleId)).toBe(5);
    }));

  it('continues newest first from the last posting despite later purchases and replay', () =>
    runWithContext(principal, async () => {
      const query = jest.fn();
      const handler = new PurchasePostingSimulation((scope) => reserve(scope, 15n), clear, {
        $queryRaw: query,
      });
      const newest = (cursor?: string) =>
        runWithContext(buyer, () => handler.myHistory({ sortDir: 'desc', limit: 2, cursor }));
      const award = ({ orderId }: typeof first) => ({
        orderId,
        originalPoints: '5',
        compensationPoints: '0',
        netPoints: '5',
      });
      const fourth = { ...first, orderId: 'ORD_00000000000000000000000004' };
      expect(newest()).toStrictEqual({ items: [] });
      for (const order of [third, first, second]) expect(await handler.simulate(order)).toBe(5);
      const page = newest();
      expect(page).toStrictEqual({
        items: [award(second), award(first)],
        nextCursor: first.orderId,
      });
      expect(await handler.simulate(fourth)).toBe(5);
      expect(await handler.simulate(first)).toBe(0);
      expect(newest(page.nextCursor)).toStrictEqual({ items: [award(third)] });
      expect(newest(third.orderId)).toStrictEqual({ items: [] });
      const refreshed = newest();
      expect(refreshed).toStrictEqual({
        items: [award(fourth), award(second)],
        nextCursor: second.orderId,
      });
      expect(newest(refreshed.nextCursor)).toStrictEqual({
        items: [award(first), award(third)],
      });
      const oldest = runWithContext(buyer, () => handler.myHistory({ sortDir: 'asc' }));
      expect(oldest).toStrictEqual({ items: [third, first, second, fourth].map(award) });
      expect(query).not.toHaveBeenCalled();
    }));

  it('pages only seeded orders in posting order through replay, compensation and handler replacement', () =>
    runWithContext(principal, async () => {
      const query = jest.fn();
      const store = new PurchasePostingFixtureStore({ $queryRaw: query });
      const suppressed = { ...first, orderId: 'ORD_00000000000000000000000004' };
      const peer = { ...second, userId: 'USR-OTHER' };
      const handler = () =>
        new PurchasePostingSimulation(
          (scope) => reserve(scope, 15n),
          (purchase) =>
            purchase.orderId === suppressed.orderId ? reversed(purchase) : clear(purchase),
          store,
        );
      const history = (input: unknown) => runWithContext(buyer, () => handler().myHistory(input));
      expect(history({})).toStrictEqual({ items: [] });
      for (const order of [third, peer, first]) expect(await handler().simulate(order)).toBe(5);
      expect(await handler().simulate(suppressed)).toBe(0);
      expect(history({ compensatedOnly: true })).toStrictEqual({ items: [] });
      const awarded = { originalPoints: '5', compensationPoints: '0', netPoints: '5' };
      const page = history({ limit: 1 });
      expect(page).toStrictEqual({
        items: [{ orderId: third.orderId, ...awarded }],
        nextCursor: third.orderId,
      });
      for (const limit of [0, 1.5, 101]) {
        expect(() => history({ limit })).toThrow('Request validation failed');
      }
      expect(history({ limit: 1 })).toStrictEqual(page);
      for (const cursor of [peer.orderId, suppressed.orderId]) {
        expect(() => history({ cursor })).toThrow();
        expect(() => history({ cursor, sortDir: 'desc' })).toThrow('Request validation failed');
      }
      const foreign = { ...buyer, organizationId: supplier };
      expect(runWithContext(foreign, () => handler().myHistory({}))).toStrictEqual({ items: [] });
      expect(() =>
        runWithContext(foreign, () => handler().myHistory({ cursor: page.nextCursor })),
      ).toThrow();
      expect(() =>
        runWithContext(foreign, () =>
          handler().myHistory({ cursor: page.nextCursor, sortDir: 'desc' }),
        ),
      ).toThrow('Request validation failed');
      expect(() => history({ userId: peer.userId })).toThrow();
      expect(await handler().simulate(third)).toBe(0);
      expect(query).not.toHaveBeenCalled();

      const purchase = { ...first, settlementId: applied.settlementId };
      const grants = handler().reversal(purchase)?.postedGrants(purchase);
      const snapshot = {
        ...beforePosting,
        grants: grants?.map((grant) => ({ ...grant, userId })),
        evaluation: { userId, rules: [{ ruleId, reservedPoints: 5 }] },
      };
      for (const count of [1, 0]) {
        query
          .mockResolvedValueOnce([applied])
          .mockResolvedValueOnce([applied])
          .mockResolvedValueOnce([snapshot]);
        expect(await handler().compensate(organizationId, caseId)).toBe(count);
      }
      query.mockClear();
      expect(await handler().simulate(first)).toBe(0);
      const reversedItem = {
        orderId: first.orderId,
        originalPoints: '5',
        compensationPoints: '-5',
        netPoints: '0',
      };
      expect(history({ cursor: page.nextCursor, limit: 1 })).toStrictEqual({
        items: [reversedItem],
      });
      expect(history({ sortDir: 'desc' })).toStrictEqual({ items: [reversedItem, ...page.items] });
      expect(history({})).toStrictEqual({ items: [...page.items, reversedItem] });
      expect(history({ compensatedOnly: false })).toStrictEqual(history({}));
      expect(history({ compensatedOnly: true })).toStrictEqual({ items: [reversedItem] });
      expect(history({ compensatedOnly: true, cursor: first.orderId })).toStrictEqual({
        items: [],
      });
      expect(() => history({ compensatedOnly: 'false' })).toThrow('Request validation failed');
      expect(() =>
        runWithContext(foreign, () =>
          handler().myHistory({ compensatedOnly: true, cursor: first.orderId }),
        ),
      ).toThrow('Request validation failed');
      expect(history({ cursor: first.orderId })).toStrictEqual({ items: [] });
      expect(query).not.toHaveBeenCalled();
    }));

  it('binds personal totals to the authenticated tenant and buyer without granting service rights', () =>
    runWithContext(principal, async () => {
      const db = { $queryRaw: jest.fn() };
      const read = jest.fn().mockResolvedValue(await reserve(first, 15n));
      const simulation = new PurchasePostingSimulation(read, clear, db);
      const personal = () => simulation.myStatement(first.orderId);
      const breakdown = () => simulation.myBreakdown(first.orderId);
      expect(await simulation.simulate(first)).toBe(5);
      const purchase = { ...first, settlementId: applied.settlementId };
      const reversal = simulation.reversal(purchase);
      expect(reversal).not.toBeNull();
      expect(personal).toThrow();
      expect(breakdown).toThrow();
      const history = () => simulation.myHistory({});
      expect(history).toThrow();
      for (const change of [
        { roles: ['SUPPLIER'] },
        { roles: ['AUDITOR', 'DRIVER'] },
        { platformUserId: false },
      ]) {
        expect(() => runWithContext({ ...buyer, ...change }, personal)).toThrow();
        expect(() => runWithContext({ ...buyer, ...change }, breakdown)).toThrow();
        expect(() => runWithContext({ ...buyer, ...change }, history)).toThrow();
      }
      expect(runWithContext({ ...buyer, organizationId: supplier }, personal)).toBeNull();
      expect(runWithContext({ ...buyer, userId: 'USR-OTHER' }, personal)).toBeNull();
      expect(runWithContext({ ...buyer, organizationId: supplier }, breakdown)).toBeNull();
      expect(runWithContext({ ...buyer, userId: 'USR-OTHER' }, breakdown)).toBeNull();
      await runWithContext(buyer, async () => {
        expect(simulation.myStatement(second.orderId)).toBeNull();
        expect(simulation.myBreakdown(second.orderId)).toBeNull();
        const detail = breakdown();
        if (!detail) throw new Error('Missing fixture breakdown');
        detail.netPoints = '0';
        detail.lines[0]!.originalPoints = '0';
        detail.lines.pop();
        const points = { originalPoints: '5', compensationPoints: '0', netPoints: '5' };
        expect(breakdown()).toStrictEqual({ ...points, lines: [points] });
        const copy = personal();
        if (!copy) throw new Error('Missing fixture statement');
        copy.netPoints = '0';
        expect(await simulation.simulate(first)).toBeNull();
        expect(await simulation.compensate(organizationId, caseId)).toBeNull();
        expect(await simulation.reconcile({ organizationId, userId })).toBeNull();
        expect(simulation.statement(purchase)).toBeNull();
        expect(simulation.reversal(purchase)).toBeNull();
        expect(await reversal?.simulate(purchase, caseId)).toBeNull();
        expect(await reversal?.reconcile(purchase)).toBeNull();
        expect(personal()).toStrictEqual({
          originalPoints: '5',
          compensationPoints: '0',
          netPoints: '5',
        });
      });
      expect(read).toHaveBeenCalledTimes(1);
      expect(db.$queryRaw).not.toHaveBeenCalled();
    }));

  it('recovers by case ID and offsets each frozen grant once across concurrent applied siblings', () =>
    runWithContext(principal, async () => {
      const bonus = `RWR_${'2'.repeat(26)}`;
      const frozen = await reserve(first, 15n, true, [{ id: bonus, used: 9n }]);
      const purchase = { ...first, settlementId: frozen.settlementId };
      const db = { $queryRaw: jest.fn() };
      const store = new PurchasePostingFixtureStore(db);
      const read = jest.fn().mockResolvedValueOnce(frozen);
      const handler = () => new PurchasePostingSimulation(read, clear, store);
      expect(await handler().simulate(first)).toBe(16);
      const personal = () => runWithContext(buyer, () => handler().myStatement(first.orderId));
      const awarded = { originalPoints: '16', compensationPoints: '0', netPoints: '16' };
      const receipt = () =>
        runWithContext(buyer, () => handler().myCompensationReceipt(first.orderId));
      expect(personal()).toStrictEqual(awarded);
      const opening = handler().statement(purchase);
      if (!opening) throw new Error('Expected seeded posting');
      const reversalId = `SRV_${'1'.repeat(26)}`;
      const sibling = `SRV_${'2'.repeat(26)}`;
      const target = {
        orderId: first.orderId,
        settlementId: frozen.settlementId,
        status: 'APPLIED',
      };
      const full = {
        status: 'REVERSED',
        fullyReversed: true,
        cases: ['APPLIED'],
        grants: opening.lines.map(({ grantId, ruleId, awardedPoints }) => ({
          id: grantId,
          userId,
          ruleId,
          points: Number(awardedPoints),
        })),
        evaluation: {
          userId,
          rules: frozen.details.map(({ ruleId, points }) => ({ ruleId, reservedPoints: points })),
        },
      };
      const compensate = (id: string) => handler().compensate(organizationId, id);
      db.$queryRaw.mockRejectedValueOnce(new Error('case unavailable'));
      expect(await compensate(reversalId)).toBeNull();
      expect(handler().statement(purchase)).toEqual(opening);

      let snapshot: typeof full | null = null;
      db.$queryRaw.mockImplementation(async (_sql: unknown, query: { values: unknown[] }) => {
        if (!query.values.includes(organizationId)) return [];
        const id = [reversalId, sibling].find((key) => query.values.includes(key));
        if (id) return [{ ...target, reversalId: id }];
        if (!snapshot) throw new Error('grants unavailable');
        return [snapshot];
      });
      expect(await compensate(reversalId)).toBeNull();
      snapshot = { ...full, cases: ['APPLIED', 'OPEN'] };
      expect(await compensate(sibling)).toBeNull();
      const otherBuyer = 'USR-TEST-OTHER';
      snapshot = {
        ...full,
        grants: full.grants.map((grant) => ({ ...grant, userId: otherBuyer })),
        evaluation: { ...full.evaluation, userId: otherBuyer },
      };
      expect(await compensate(reversalId)).toBeNull();
      expect(handler().statement(purchase)).toEqual(opening);

      expect(personal()).toStrictEqual(awarded);
      const compensated = () =>
        runWithContext(buyer, () => handler().myHistory({ compensatedOnly: true }));
      expect(compensated()).toStrictEqual({ items: [] });
      expect(receipt()).toBeNull();
      snapshot = full;
      const results = await Promise.all([reversalId, sibling, reversalId].map(compensate));
      expect(results.sort()).toEqual([0, 0, 2]);
      const verified = receipt();
      expect(verified?.receiptRef).toMatch(/^[a-f0-9]{64}$/);
      receipt()?.lines.pop();
      expect(await compensate(sibling)).toBe(0);
      expect(receipt()).toStrictEqual(verified);
      for (const caller of [
        { ...buyer, userId: otherBuyer },
        { ...buyer, organizationId: 'ORG-TEST-OTHER' },
      ]) {
        expect(
          runWithContext(caller, () => handler().myCompensationReceipt(first.orderId)),
        ).toBeNull();
      }
      expect(personal()).toStrictEqual({ ...awarded, compensationPoints: '-16', netPoints: '0' });
      expect(compensated()).toStrictEqual({
        items: [{ orderId: first.orderId, ...awarded, compensationPoints: '-16', netPoints: '0' }],
      });
      const closing = {
        ...opening,
        compensationPoints: -16n,
        netPoints: 0n,
        lines: opening.lines.map((line) => ({
          ...line,
          compensationPoints: -line.awardedPoints,
          netPoints: 0n,
        })),
      };
      expect(handler().statement(purchase)).toEqual(closing);
      snapshot = null;
      expect(await compensate(reversalId)).toBeNull();
      expect(handler().statement(purchase)).toEqual(closing);
      expect(receipt()).toStrictEqual(verified);
      expect(read).toHaveBeenCalledTimes(1);
    }));

  it('keeps the opening balance for unauthorized, foreign, pending or conflicting cases', () =>
    runWithContext(principal, async () => {
      const frozen = await reserve(first, 15n);
      const purchase = { ...first, settlementId: frozen.settlementId };
      const db = { $queryRaw: jest.fn() };
      const handler = new PurchasePostingSimulation(async () => frozen, clear, db);
      expect(await handler.simulate(first)).toBe(5);
      const opening = handler.statement(purchase);
      expect(opening?.netPoints).toBe(5n);
      const reversalId = `SRV_${'1'.repeat(26)}`;
      const compensate = () => handler.compensate(organizationId, reversalId);
      for (const caller of [
        { ...principal, roles: [] },
        { ...principal, authType: 'USER' as const },
        { ...principal, callerService: 'marketplace-service' },
        { ...principal, organizationId: supplier },
      ]) {
        await runWithContext(caller, async () => {
          expect(await compensate()).toBeNull();
        });
      }
      expect(await handler.compensate(supplier, reversalId)).toBeNull();
      expect(await handler.compensate(organizationId, 'invalid')).toBeNull();
      expect(db.$queryRaw).not.toHaveBeenCalled();

      const target = {
        reversalId,
        orderId: first.orderId,
        settlementId: frozen.settlementId,
        status: 'APPLIED',
      };
      for (const rows of [
        [],
        [{ ...target, status: 'OPEN' }],
        [{ ...target, status: 'PROPOSED' }],
        [{ ...target, settlementId: `STL_${'9'.repeat(26)}` }],
        [{ ...target, reversalId: `SRV_${'2'.repeat(26)}` }],
      ]) {
        db.$queryRaw.mockClear().mockResolvedValueOnce(rows);
        expect(await compensate()).toBeNull();
        expect(db.$queryRaw).toHaveBeenCalledTimes(1);
      }
      db.$queryRaw
        .mockResolvedValueOnce([{ ...target, orderId: second.orderId }])
        .mockResolvedValueOnce([]);
      expect(await compensate()).toBeNull();
      db.$queryRaw
        .mockResolvedValueOnce([target])
        .mockResolvedValueOnce([{ ...target, status: 'OPEN' }]);
      expect(await compensate()).toBeNull();
      expect(handler.statement(purchase)).toEqual(opening);
    }));

  it('reconciles each capped award to its own compensation across reversal and replay', () =>
    runWithContext(principal, async () => {
      const bonus = `RWR_${'2'.repeat(26)}`;
      const frozen = await reserve(first, 15n, true, [{ id: bonus, used: 9n }]);
      const { settlementId } = frozen;
      const purchase = { ...first, settlementId };
      const db = { $queryRaw: jest.fn() };
      const store = new PurchasePostingFixtureStore(db);
      let applied = false;
      const handler = () =>
        new PurchasePostingSimulation(async () => frozen, applied ? reversed : clear, store);
      expect(handler().statement(purchase)).toBeNull();
      expect(await handler().simulate(first)).toBe(16);
      const reversal = handler().reversal(purchase);
      const grants = reversal?.postedGrants(purchase);
      if (!reversal || !grants) throw new Error('Expected seeded grants');
      expect(grants).toEqual([
        { id: expect.any(String), ruleId, points: 5 },
        { id: expect.any(String), ruleId: bonus, points: 11 },
      ]);
      const base = { orderId: first.orderId, settlementId, awardedPoints: 16n };
      const a = { grantId: grants[0]!.id, ruleId, awardedPoints: 5n };
      const b = { grantId: grants[1]!.id, ruleId: bonus, awardedPoints: 11n };
      const opening = {
        ...base,
        compensationPoints: 0n,
        netPoints: 16n,
        lines: [
          { ...a, compensationPoints: 0n, netPoints: 5n },
          { ...b, compensationPoints: 0n, netPoints: 11n },
        ],
      };
      const snapshot = handler().statement(purchase);
      expect(snapshot).toEqual(opening);
      const breakdown = () => runWithContext(buyer, () => handler().myBreakdown(first.orderId));
      const outcome = () =>
        runWithContext(buyer, () => handler().myOutcomeHistory({}).items[0]?.outcome);
      const original = {
        eligible: true,
        status: 'POSTED',
        grantCount: 2,
        originalPoints: '16',
        compensationPoints: '0',
        netPoints: '16',
      };
      expect(outcome()).toStrictEqual(original);
      const before = breakdown();
      expect(before).toStrictEqual({
        originalPoints: '16',
        compensationPoints: '0',
        netPoints: '16',
        lines: [
          { originalPoints: '5', compensationPoints: '0', netPoints: '5' },
          { originalPoints: '11', compensationPoints: '0', netPoints: '11' },
        ],
      });
      const otherBuyer = { ...purchase, userId: 'USR-TEST-OTHER' };
      const otherSettlement = { ...purchase, settlementId: `STL_${'9'.repeat(26)}` };
      expect(handler().statement(otherBuyer)).toBeNull();
      expect(handler().statement(otherSettlement)).toBeNull();
      expect(db.$queryRaw).not.toHaveBeenCalled();

      applied = true;
      const reversalId = `SRV_${'3'.repeat(26)}`;
      const target = { orderId: first.orderId, settlementId, reversalId, status: 'APPLIED' };
      const full = {
        status: 'REVERSED',
        fullyReversed: true,
        cases: ['APPLIED'],
        grants: grants.map((grant) => ({ ...grant, userId })).reverse(),
        evaluation: {
          userId,
          rules: frozen.details.map(({ ruleId, points }) => ({ ruleId, reservedPoints: points })),
        },
      };
      // An equal aggregate with the awards swapped is not a match.
      db.$queryRaw.mockResolvedValueOnce([target]).mockResolvedValueOnce([
        {
          ...full,
          evaluation: {
            userId,
            rules: [
              { ruleId, reservedPoints: 11 },
              { ruleId: bonus, reservedPoints: 5 },
            ],
          },
        },
      ]);
      expect(await reversal.simulate(purchase, reversalId)).toBeNull();
      expect(handler().statement(purchase)).toEqual(opening);
      expect(breakdown()).toStrictEqual(before);
      expect(outcome()).toStrictEqual(original);

      const closing = {
        ...base,
        compensationPoints: -16n,
        netPoints: 0n,
        lines: [
          { ...a, compensationPoints: -5n, netPoints: 0n },
          { ...b, compensationPoints: -11n, netPoints: 0n },
        ],
      };
      for (const added of [2, 0]) {
        db.$queryRaw.mockResolvedValueOnce([target]).mockResolvedValueOnce([full]);
        expect(await handler().reversal(purchase)?.simulate(purchase, reversalId)).toBe(added);
        expect(outcome()).toStrictEqual({
          ...original,
          status: 'COMPENSATED',
          compensationPoints: '-16',
          netPoints: '0',
          receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect(runWithContext(buyer, () => handler().myStatement(first.orderId))).toStrictEqual({
          originalPoints: '16',
          compensationPoints: '-16',
          netPoints: '0',
        });
        expect(await handler().simulate(first)).toBe(0);
        expect(handler().statement(purchase)).toEqual(closing);
        const after = breakdown();
        if (!after) throw new Error('Missing replayed breakdown');
        const { lines, ...totals } = after;
        expect(lines).toStrictEqual([
          { originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
          { originalPoints: '11', compensationPoints: '-11', netPoints: '0' },
        ]);
        expect(totals).toStrictEqual(
          runWithContext(buyer, () => handler().myStatement(first.orderId)),
        );
        for (const key of ['originalPoints', 'compensationPoints', 'netPoints'] as const) {
          expect(lines.reduce((sum, line) => sum + BigInt(line[key]), 0n)).toBe(
            BigInt(totals[key]),
          );
        }
        expect(handler().statement(otherBuyer)).toBeNull();
        expect(handler().statement(otherSettlement)).toBeNull();
        expect(reversal.postedGrants(purchase)).toEqual(grants);
        expect(handler().postedPoints(first, ruleId)).toBe(5);
        expect(handler().postedPoints(first, bonus)).toBe(11);
      }
      expect(snapshot).toEqual(opening);
    }));

  it('posts and offsets once across recreated handlers, concurrent retries and applied siblings', () =>
    runWithContext(principal, async () => {
      const frozen = await reserve(first, 15n);
      const purchase = { ...first, settlementId: frozen.settlementId };
      const db = { $queryRaw: jest.fn() };
      let applied = false;
      const store = new PurchasePostingFixtureStore(db);
      const handler = () =>
        new PurchasePostingSimulation(
          async () => frozen,
          (scope) => (applied ? reversed(scope) : clear(scope)),
          store,
        );
      expect(handler().reversal(purchase)).toBeNull();
      const attempts = await Promise.all([handler().simulate(first), handler().simulate(first)]);
      expect(attempts.sort()).toEqual([0, 5]);
      const reversal = handler().reversal(purchase);
      const grants = reversal?.postedGrants(purchase);
      if (!reversal || !grants) throw new Error('Expected simulated posting');
      expect(grants).toEqual([{ id: expect.any(String), ruleId, points: 5 }]);
      expect(reversal.balance(purchase)).toEqual({ netPoints: 5n, compensations: [] });
      applied = true;
      const target = {
        orderId: first.orderId,
        settlementId: purchase.settlementId,
        reversalId: `SRV_${'1'.repeat(26)}`,
        status: 'APPLIED',
      };
      const full = {
        status: 'REVERSED',
        fullyReversed: true,
        cases: ['APPLIED'],
        grants: grants.map((row) => ({ ...row, userId })),
        evaluation: {
          userId,
          rules: frozen.details.map(({ ruleId, points }) => ({ ruleId, reservedPoints: points })),
        },
      };
      const other = await reserve(second, 15n);
      const foreign = { ...purchase, settlementId: other.settlementId };
      expect(handler().reversal(foreign)).toBeNull();
      db.$queryRaw.mockResolvedValueOnce([{ ...target, settlementId: foreign.settlementId }]);
      await expect(reversal.simulate(purchase, target.reversalId)).resolves.toBeNull();
      expect(db.$queryRaw).toHaveBeenCalledTimes(1);
      expect(reversal.balance(purchase)?.netPoints).toBe(5n);

      // Same tenant, buyer, rule and points. Only the original grants can be offset.
      const otherLedger = new PurchasePostingSimulation(async () => other, clear, db);
      expect(await otherLedger.simulate(second)).toBe(5);
      const otherPurchase = { ...second, settlementId: other.settlementId };
      const otherGrants = otherLedger.reversal(otherPurchase)?.postedGrants(otherPurchase);
      if (!otherGrants) throw new Error('Expected other simulated posting');
      db.$queryRaw
        .mockResolvedValueOnce([target])
        .mockResolvedValueOnce([
          { ...full, grants: otherGrants.map((row) => ({ ...row, userId })) },
        ]);
      await expect(reversal.simulate(purchase, target.reversalId)).resolves.toBeNull();
      expect(reversal.balance(purchase)).toEqual({ netPoints: 5n, compensations: [] });

      const ids = [target.reversalId, `SRV_${'2'.repeat(26)}`, target.reversalId];
      for (const reversalId of ids) db.$queryRaw.mockResolvedValueOnce([{ ...target, reversalId }]);
      db.$queryRaw.mockResolvedValue([full]);
      const [posting, ...results] = await Promise.all([
        handler().simulate(first),
        ...ids.map((id) => handler().reversal(purchase)?.simulate(purchase, id)),
      ]);
      expect(posting).toBe(0);
      expect(results.sort()).toEqual([0, 0, 1]);
      const closing = {
        netPoints: 0n,
        compensations: [{ grantId: grants[0]!.id, points: -5n }],
      };
      expect(reversal.balance(purchase)).toEqual(closing);
      expect(await handler().simulate(first)).toBe(0);
      db.$queryRaw.mockResolvedValueOnce([target]);
      const replay = handler().reversal(purchase);
      await expect(replay?.simulate(purchase, target.reversalId)).resolves.toBe(0);
      expect(replay?.postedGrants(purchase)).toEqual(grants);
      expect(replay?.balance(purchase)).toEqual(closing);
    }));

  it('rejects conflicting buyer and settlement evidence without replacing the stored award', () =>
    runWithContext(principal, async () => {
      const frozen = await reserve(first, 15n);
      const purchase = { ...first, settlementId: frozen.settlementId };
      const otherBuyer = { ...first, userId: 'USR-TEST-OTHER' };
      const otherEvidence = await reserve(otherBuyer, 15n);
      const otherSettlement = (await reserve(second, 15n)).settlementId;
      const db = { $queryRaw: jest.fn() };
      const store = new PurchasePostingFixtureStore(db);
      const handler = (evidence = frozen) =>
        new PurchasePostingSimulation(async () => evidence, clear, store);
      expect(await handler().simulate(first)).toBe(5);
      const grants = handler().reversal(purchase)?.postedGrants(purchase);
      expect(grants).toHaveLength(1);
      const conflicts = await Promise.all([
        handler(otherEvidence).simulate(otherBuyer),
        handler({ ...frozen, settlementId: otherSettlement }).simulate(first),
        handler().simulate(first),
      ]);
      expect(conflicts).toEqual([null, null, 0]);
      expect(handler().postedPoints(otherBuyer, ruleId)).toBeUndefined();
      expect(handler().reversal({ ...purchase, userId: otherBuyer.userId })).toBeNull();
      expect(handler().reversal({ ...purchase, settlementId: otherSettlement })).toBeNull();
      expect(handler().reversal(purchase)?.postedGrants(purchase)).toEqual(grants);
      expect(handler().reversal(purchase)?.balance(purchase)).toEqual({
        netPoints: 5n,
        compensations: [],
      });
      const tenant = { ...first, organizationId: 'ORG-TEST-SECOND-BUYER' };
      await runWithContext({ ...principal, organizationId: tenant.organizationId }, async () => {
        expect(await handler().simulate(first)).toBeNull();
        expect(handler().postedPoints(first, ruleId)).toBeUndefined();
        expect(handler().reversal(purchase)).toBeNull();
        expect(handler().statement(purchase)).toBeNull();
        const sameOrder = { ...purchase, organizationId: tenant.organizationId };
        expect(handler().reversal(sameOrder)).toBeNull();
        expect(handler().postedPoints(tenant, ruleId)).toBeUndefined();
        expect(await handler(await reserve(tenant, 0n)).simulate(tenant)).toBe(15);
        expect(handler().reversal(sameOrder)?.balance(sameOrder)?.netPoints).toBe(15n);
      });
      expect(handler().reversal(purchase)?.balance(purchase)?.netPoints).toBe(5n);
      const separate = new PurchasePostingSimulation(async () => frozen, clear, db);
      expect(separate.reversal(purchase)).toBeNull();
      expect(await separate.simulate(first)).toBe(5);
      expect(separate.reversal(purchase)?.postedGrants(purchase)).not.toEqual(grants);
      expect(db.$queryRaw).not.toHaveBeenCalled();
    }));

  it('isolates posting evidence from callers, other purchases and mutable fixture rows', () =>
    runWithContext(principal, async () => {
      const frozen = await reserve(first, 0n);
      const purchase = { ...first, settlementId: frozen.settlementId };
      const db = { $queryRaw: jest.fn() };
      const ledger = new PurchasePostingSimulation(async () => frozen, clear, db);
      expect(await ledger.simulate(first)).toBe(15);
      const reversal = ledger.reversal(purchase);
      const rows = reversal?.postedGrants(purchase);
      if (!reversal || !rows) throw new Error('Expected simulated posting');
      rows[0]!.points++;
      frozen.details[0]!.points++;
      expect(reversal.postedGrants(purchase)?.[0]?.points).toBe(15);
      expect(reversal.balance(purchase)?.netPoints).toBe(15n);
      for (const change of [{ userId: 'USR-TEST-OTHER' }, { orderId: second.orderId }]) {
        const other = { ...purchase, ...change };
        expect(ledger.reversal(other)).toBeNull();
        expect(reversal.postedGrants(other)).toBeNull();
      }
      for (const caller of [
        { ...principal, organizationId: supplier },
        { ...principal, roles: [] },
      ]) {
        runWithContext(caller, () => {
          expect(ledger.reversal(purchase)).toBeNull();
          expect(reversal.postedGrants(purchase)).toBeNull();
        });
      }
      expect(db.$queryRaw).not.toHaveBeenCalled();
    }));

  it('suppresses reversal-first delivery and retries while posting the eligible control once', () =>
    runWithContext(principal, async () => {
      const reservations = new Map([
        [first.orderId, await reserve(first, 0n)],
        [second.orderId, await reserve(second, 15n)],
      ]);
      const reversal = jest.fn((purchase: Purchase) =>
        purchase.orderId === second.orderId ? reversed(purchase) : clear(purchase),
      );
      const store = new PurchasePostingFixtureStore({ $queryRaw: jest.fn() });
      const handler = () =>
        new PurchasePostingSimulation(
          async ({ orderId }) => reservations.get(orderId) ?? null,
          reversal,
          store,
        );
      const ledger = handler();
      const balance = () =>
        (ledger.postedPoints(first, ruleId) ?? 0) + (ledger.postedPoints(second, ruleId) ?? 0);
      expect(await ledger.simulate(second)).toBe(0);
      const suppressed = {
        ...second,
        settlementId: reservations.get(second.orderId)!.settlementId,
      };
      expect(ledger.reversal(suppressed)).toBeNull();
      expect(ledger.statement(suppressed)).toBeNull();
      expect(balance()).toBe(0);
      const controls = await Promise.all([ledger.simulate(first), ledger.simulate(first)]);
      expect(controls.sort()).toEqual([0, 15]);
      expect(await ledger.simulate(second)).toBe(0);
      expect(ledger.postedPoints(second, ruleId)).toBeUndefined();
      expect(balance()).toBe(15);
      reversal.mockImplementationOnce(clear);
      expect(await handler().simulate(second)).toBeNull();
      expect(handler().reversal(suppressed)).toBeNull();
      expect(balance()).toBe(15);
    }));

  it('checks reversal completion after a delayed reservation read', () =>
    runWithContext(principal, async () => {
      const frozen = await reserve(first, 0n);
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const read = jest.fn(async () => {
        await blocked;
        return frozen;
      });
      let completed = false;
      const reversal = jest.fn((purchase: Purchase) =>
        completed ? reversed(purchase) : clear(purchase),
      );
      const ledger = new PurchasePostingSimulation(read, reversal);
      const pending = ledger.simulate(first);
      expect(read).toHaveBeenCalledTimes(1);
      expect(reversal).not.toHaveBeenCalled();
      completed = true;
      release();
      expect(await pending).toBe(0);
      expect(reversal).toHaveBeenCalledWith({ ...first, settlementId: frozen.settlementId });
      expect(await ledger.simulate(first)).toBe(0);
      expect(ledger.postedPoints(first, ruleId)).toBeUndefined();
    }));

  it('leaves partial, pending, unavailable and conflicting evidence unresolved', () =>
    runWithContext(principal, async () => {
      const frozen = await reserve(first, 0n);
      const purchase = { ...first, settlementId: frozen.settlementId };
      const settled = clear(purchase);
      const full = reversed(purchase);
      const reversal = jest.fn().mockReturnValue({ ...settled, cases: ['REJECTED'] });
      const read = jest.fn().mockResolvedValue(frozen);
      const ledger = new PurchasePostingSimulation(read, reversal);
      reversal.mockImplementationOnce(() => {
        throw new Error('private reversal evidence');
      });
      expect(await ledger.simulate(first)).toBeNull();
      for (const invalid of [
        null,
        { ...settled, cases: undefined },
        { ...settled, cases: ['OPEN'] },
        { ...settled, cases: ['PROPOSED'] },
        { ...settled, cases: ['APPLIED'], status: 'PARTIALLY_REVERSED' },
        { ...settled, cases: ['APPLIED'] },
        { ...full, cases: ['APPLIED', 'OPEN'] },
        { ...full, cases: ['REJECTED'] },
        { ...full, fullyReversed: false },
        { ...full, status: 'SETTLED' },
        { ...full, cases: ['APPLIED', 'APPLIED'] },
        { ...settled, organizationId: supplier },
        { ...settled, userId: 'USR-TEST-OTHER' },
        { ...settled, orderId: second.orderId },
        { ...settled, settlementId: second.orderId.replace('ORD', 'STL') },
      ]) {
        reversal.mockReturnValueOnce(invalid);
        expect(await ledger.simulate(first)).toBeNull();
        expect(ledger.postedPoints(first, ruleId)).toBeUndefined();
      }
      expect(await ledger.simulate(first)).toBe(15);
      read.mockResolvedValueOnce({ ...frozen, settlementId: second.orderId.replace('ORD', 'STL') });
      reversal.mockImplementationOnce(clear);
      expect(await ledger.simulate(first)).toBeNull();
      reversal.mockReturnValueOnce(full);
      expect(await ledger.simulate(first)).toBe(0);
      expect(ledger.postedPoints(first, ruleId)).toBe(15);
    }));

  it('adds only the frozen five under cap 20 during concurrent retries of both orders', () =>
    runWithContext(principal, async () => {
      const fixture = new Map([[first.orderId, await reserve(first, 0n)]]);
      const ledger = new PurchasePostingSimulation(
        async ({ orderId }) => fixture.get(orderId) ?? null,
        clear,
      );
      expect(await ledger.simulate(first)).toBe(15);
      const posted = ledger.postedPoints(first, ruleId);
      expect(posted).toBe(15);
      fixture.set(second.orderId, await reserve(second, BigInt(posted!)));
      expect(fixture.get(second.orderId)?.details).toEqual([
        { ruleId, points: 5, periodKey: '2026-03' },
      ]);

      const attempts = [second, first, second, first, second, second];
      const deltas = await Promise.all(attempts.map((scope) => ledger.simulate(scope)));
      expect(deltas.sort()).toEqual([0, 0, 0, 0, 0, 5]);
      expect(ledger.postedPoints(first, ruleId)).toBe(15);
      expect(ledger.postedPoints(second, ruleId)).toBe(5);
      // This fixture has no grant identities for verifying offsets.
      expect(runWithContext(buyer, () => ledger.myOutcome(second.orderId))).toBeNull();
      expect(runWithContext(buyer, () => ledger.myStatement(second.orderId))).toBeNull();
      expect(runWithContext(buyer, () => ledger.myBreakdown(second.orderId))).toBeNull();
      expect(runWithContext(buyer, () => ledger.myHistory({}))).toStrictEqual({ items: [] });
      const exhausted = await reserve(third, 20n);
      expect(exhausted.decision).toEqual({ eligible: false, reason: 'NO_ELIGIBLE_RULE' });
      fixture.set(third.orderId, exhausted);
      expect(await ledger.simulate(third)).toBeNull();
      expect(ledger.postedPoints(third, ruleId)).toBeUndefined();
    }));

  it('requires complete matching evidence before any entry, including on replay', () =>
    runWithContext(principal, async () => {
      const evidence = await reserve(second, 15n);
      const { decision, evaluation, details } = evidence;
      const refused = await reserve(second, 15n, false);
      expect(refused.decision).toEqual({ eligible: false, reason: 'SOURCE_UNCONFIRMED' });
      const read = jest.fn().mockResolvedValue(evidence);
      const ledger = new PurchasePostingSimulation(read, clear);
      read.mockRejectedValueOnce(new Error('private owner response'));
      expect(await ledger.simulate(second)).toBeNull();
      for (const invalid of [
        null,
        decision,
        { ...evidence, decision: refused.decision },
        { ...evidence, evaluation: null },
        { ...evidence, details: [] },
        { ...evidence, details: [...details, ...details] },
        { ...evidence, details: [{ ...details[0], points: 15 }] },
        { ...evidence, details: [{ ...details[0], periodKey: '2026-04' }] },
        ...[
          { organizationId: supplier },
          { subjectUserId: 'USR-TEST-OTHER' },
          { sourceReference: first.orderId },
          { triggerEvent: 'ORDER_CONFIRMED' },
          { origin: 'BACKFILL' },
          { outcome: 'NO_RULE' },
          { ruleIds: [ruleId, 'missing'] },
        ].map((change) => ({ ...evidence, evaluation: { ...evaluation, ...change } })),
      ]) {
        read.mockResolvedValueOnce(invalid);
        expect(await ledger.simulate(second)).toBeNull();
        expect(ledger.postedPoints(second, ruleId)).toBeUndefined();
      }
      expect(await ledger.simulate(second)).toBe(5);
      read.mockResolvedValueOnce(await reserve(second, 0n));
      expect(await ledger.simulate(second)).toBeNull();
      expect(await ledger.simulate(second)).toBe(0);
      expect(ledger.postedPoints(second, ruleId)).toBe(5);
    }));

  it('posts the complete rule set atomically and refuses a different set on replay', () =>
    runWithContext(principal, async () => {
      const single = await reserve(first, 0n);
      if (!single.decision.eligible) throw new Error('Expected verified reservation');
      const extra = { ruleId: 'bonus', points: 2, periodKey: '2026-03' };
      const candidates = [...single.decision.candidates, extra];
      const both = {
        settlementId: single.settlementId,
        decision: { ...single.decision, candidates },
        evaluation: { ...single.evaluation, ruleIds: [ruleId, extra.ruleId] },
        details: [extra, ...single.details],
      };
      const read = jest.fn().mockResolvedValue(both);
      const ledger = new PurchasePostingSimulation(read, clear);
      read.mockResolvedValueOnce({ ...both, details: single.details });
      expect(await ledger.simulate(first)).toBeNull();
      expect(ledger.postedPoints(first, ruleId)).toBeUndefined();
      expect(await ledger.simulate(first)).toBe(17);
      read.mockResolvedValueOnce({ ...both, details: candidates });
      expect(await ledger.simulate(first)).toBe(0);
      read.mockResolvedValueOnce(single);
      expect(await ledger.simulate(first)).toBeNull();
      expect(ledger.postedPoints(first, ruleId)).toBe(15);
      expect(ledger.postedPoints(first, extra.ruleId)).toBe(2);
    }));

  it('isolates callers, buyers, orders and simulation instances', () =>
    runWithContext(principal, async () => {
      const read = jest.fn().mockResolvedValue(await reserve(first, 0n));
      const reversal = jest.fn(clear);
      const ledger = new PurchasePostingSimulation(read, reversal);
      expect(await ledger.simulate(first)).toBe(15);
      read.mockClear();
      reversal.mockClear();
      for (const caller of [
        { ...principal, organizationId: supplier },
        { ...principal, roles: [] },
        { ...principal, callerService: 'marketplace-service' },
      ]) {
        await runWithContext(caller, async () => {
          expect(await ledger.simulate(first)).toBeNull();
          expect(ledger.postedPoints(first, ruleId)).toBeUndefined();
        });
      }
      expect(read).not.toHaveBeenCalled();
      expect(reversal).not.toHaveBeenCalled();
      const other = { ...first, userId: 'USR-TEST-OTHER' };
      for (const scope of [second, other]) {
        expect(await ledger.simulate(scope)).toBeNull();
        expect(ledger.postedPoints(scope, ruleId)).toBeUndefined();
      }
      read.mockResolvedValueOnce(await reserve(other, 0n));
      expect(await ledger.simulate(other)).toBeNull();
      expect(ledger.postedPoints(other, ruleId)).toBeUndefined();
      expect(
        new PurchasePostingSimulation(read, clear).postedPoints(first, ruleId),
      ).toBeUndefined();
      expect(ledger.postedPoints(first, ruleId)).toBe(15);
    }));
});
