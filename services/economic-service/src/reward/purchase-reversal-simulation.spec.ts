import { createSystemContext, runWithContext } from '@rasta/nest-common';
import {
  PurchasePostingFixtureStore,
  PurchasePostingSimulation,
} from './purchase-posting-simulation';
import { PurchaseReversalSimulation } from './purchase-reversal-simulation';

const scope = {
  organizationId: 'ORG-TEST-BUYER',
  userId: 'USR-TEST-BUYER',
  orderId: `ORD_${'1'.repeat(26)}`,
  settlementId: `STL_${'2'.repeat(26)}`,
};
const { orderId, settlementId, userId } = scope;
const principal = createSystemContext({
  organizationId: scope.organizationId,
  callerService: 'economic-service',
  correlationId: 'test-reversal-simulation',
});
const first = `SRV_${'3'.repeat(26)}`;
const sibling = `SRV_${'4'.repeat(26)}`;
const target = { orderId, settlementId, reversalId: first, status: 'APPLIED' };
const a = { id: `RWD_${'5'.repeat(26)}`, ruleId: `RWR_${'6'.repeat(26)}`, points: 7 };
const b = { id: `RWD_${'7'.repeat(26)}`, ruleId: `RWR_${'8'.repeat(26)}`, points: 11 };
const postedA = { id: a.id, ruleId: a.ruleId, userId, points: 7 };
const postedB = { id: b.id, ruleId: b.ruleId, userId, points: 11 };
const ruleA = { ruleId: a.ruleId, reservedPoints: 7 };
const ruleB = { ruleId: b.ruleId, reservedPoints: 11 };
const full = {
  status: 'REVERSED',
  fullyReversed: true,
  cases: ['APPLIED', 'REJECTED'],
  grants: [postedB, postedA],
  evaluation: { userId, rules: [ruleA, ruleB] },
};
const opening = { netPoints: 18n, compensations: [] };
const unresolved = { status: 'UNRESOLVED', compensatedGrants: null };
const closing = {
  netPoints: 0n,
  compensations: [
    { grantId: a.id, points: -7n },
    { grantId: b.id, points: -11n },
  ],
};

function fixture() {
  const db = { $queryRaw: jest.fn() };
  const simulation = runWithContext(principal, () =>
    PurchaseReversalSimulation.seed(db, scope, [a, b]),
  );
  if (!simulation) throw new Error('test fixture rejected');
  return { db, simulation };
}

describe('purchase reversal simulation', () => {
  it('only restores an empty offset set or the exact inverse of every grant', () =>
    runWithContext(principal, () => {
      const db = { $queryRaw: jest.fn() };
      const restore = (offsets: unknown) =>
        PurchaseReversalSimulation.restore(db, scope, [a, b], offsets);
      const left = { grantId: a.id, points: '-7' };
      const right = { grantId: b.id, points: '-11' };
      const other = { grantId: `RWD_${'9'.repeat(26)}` };
      for (const corrupt of [
        null,
        { length: 0 },
        [left],
        [left, left],
        [left, other],
        [left, { ...other, points: '-11' }],
        [left, { ...right, points: '-12' }],
        [
          { ...left, points: '-6' },
          { ...right, points: '-12' },
        ],
        [left, right, right],
      ])
        expect(restore(corrupt)).toBeNull();
      expect(restore([])?.balance(scope)).toEqual(opening);
      expect(restore([right, left])?.balance(scope)).toEqual(closing);
      expect(restore([right, left])?.compensationReference(scope)).toBeNull();
      expect(db.$queryRaw).not.toHaveBeenCalled();
    }));

  it('rechecks cumulative coverage after each restart without counting partial deliveries', () =>
    runWithContext(principal, async () => {
      const db = { $queryRaw: jest.fn() };
      const last = `SRV_${'9'.repeat(26)}`;
      // The evidence reader returns distinct statuses, regardless of case count.
      const partial = { ...full, status: 'PARTIALLY_REVERSED', fullyReversed: false };
      const { organizationId } = scope;
      const settledAt = '2026-03-01T00:00:00.000Z';
      const claim = {
        organizationId,
        settlementId,
        transactionId: `TXN_${'1'.repeat(26)}`,
        journalId: `JRN_${'2'.repeat(26)}`,
        settledAt,
        payerOrganizationId: organizationId,
        payeeOrganizationId: 'ORG-TEST-SUPPLIER',
        grossAmountMinor: '100',
        commissionAmountMinor: '1',
        netAmountMinor: '99',
        currency: 'IRR',
      };
      let saved = JSON.stringify({
        purchase: scope,
        claim,
        details: [a, b].map(({ ruleId, points }) => ({ ruleId, points, periodKey: '2026-03' })),
        grants: [a, b],
        offsets: [],
      });
      const read = jest.fn(async () => null);
      const buyer = {
        ...principal,
        authType: 'USER' as const,
        platformUserId: true,
        roles: ['DRIVER'],
        userId,
      };
      let verified: ReturnType<PurchasePostingSimulation['myCompensationReceipt']> = null;
      let lineRefs: (string | undefined)[] | undefined;
      const observed = new Set<string>();
      for (const [reversalId, evidence, count, balance] of [
        [first, partial, null, opening],
        [first, partial, null, opening],
        [sibling, partial, null, opening],
        [first, partial, null, opening],
        [sibling, full, 2, closing],
        [last, full, 0, closing],
        [first, full, 0, closing],
        [sibling, partial, null, closing],
        [last, partial, null, closing],
      ] as const) {
        const store = PurchasePostingFixtureStore.restore(db, scope, JSON.parse(saved));
        if (!store) throw new Error('Rejected a valid checkpoint');
        const handler = new PurchasePostingSimulation(
          read,
          () => null,
          store,
          async () => null,
        );
        const receipt = () => runWithContext(buyer, () => handler.myCompensationReceipt(orderId));
        expect(receipt()).toStrictEqual(verified);
        lineRefs ??= runWithContext(buyer, () => handler.myBreakdown(orderId, true))?.lines.map(
          (line) => line.lineRef,
        );
        const appliedCase = [{ ...target, reversalId }];
        db.$queryRaw
          .mockResolvedValueOnce(appliedCase)
          .mockResolvedValueOnce(appliedCase)
          .mockResolvedValueOnce([evidence]);
        const delivery = await handler.deliver({
          eventId: 'test-' + reversalId,
          eventName: 'SETTLEMENT_REVERSAL_APPLIED',
          eventVersion: 1,
          producer: 'economic-service',
          aggregateType: 'SettlementReversal',
          aggregateId: reversalId,
          tenantId: organizationId,
          correlationId: principal.correlationId,
          occurredAt: settledAt,
          actor: { type: 'USER', id: userId },
          payload: { reversalId, status: 'APPLIED' },
        });
        expect(delivery).toEqual(count === null ? null : { compensatedGrants: count });
        expect(store.reversal(scope)?.balance(scope)).toEqual(balance);
        if (count === 2) {
          verified = receipt();
          expect(verified).toStrictEqual({
            status: 'COMPENSATED',
            receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
            originalPoints: '18',
            compensationPoints: '-18',
            netPoints: '0',
            lines: [
              {
                lineRef: lineRefs?.[0],
                originalPoints: '7',
                compensationPoints: '-7',
                netPoints: '0',
              },
              {
                lineRef: lineRefs?.[1],
                originalPoints: '11',
                compensationPoints: '-11',
                netPoints: '0',
              },
            ],
          });
        }
        expect(receipt()).toStrictEqual(verified);
        if (evidence === partial && !verified) observed.add(reversalId);
        const checkpoint = store.checkpoint(scope);
        expect(checkpoint?.partialRefunds).toStrictEqual(
          [...observed].map((id) => ({
            reversalId: id,
            receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
          })),
        );
        expect(new Set(checkpoint?.partialRefunds?.map((row) => row.receiptRef)).size).toBe(
          observed.size,
        );
        const reversal = store.reversal(scope);
        expect(runWithContext(buyer, () => reversal?.partialRefundReceipts(scope))).toBeNull();
        saved = JSON.stringify(checkpoint);
      }
      expect(read).not.toHaveBeenCalled();
    }));

  it('rejects duplicated, altered and transplanted partial receipts without reading the owner', () =>
    runWithContext(principal, async () => {
      const { simulation, db } = fixture();
      db.$queryRaw
        .mockResolvedValueOnce([target])
        .mockResolvedValueOnce([{ ...full, status: 'PARTIALLY_REVERSED', fullyReversed: false }]);
      expect(await simulation.simulate(scope, first)).toBeNull();
      const receipt = simulation.partialRefundReceipts(scope)?.[0];
      if (!receipt) throw new Error('Missing partial receipt');
      const restore = (receipts: unknown, purchase = scope, grants = [a, b], rules = grants) =>
        PurchaseReversalSimulation.restore(db, purchase, grants, [], rules, undefined, receipts);
      expect(restore([receipt], scope, [b, a])?.balance(scope)?.netPoints).toBe(18n);
      for (const corrupt of [
        [],
        [receipt, receipt],
        [{ ...receipt, reversalId: sibling }],
        [{ ...receipt, receiptRef: '0'.repeat(64) }],
        [{ ...receipt, amount: '1' }],
      ])
        expect(restore(corrupt)).toBeNull();
      const other = { ...scope, organizationId: 'ORG-TEST-OTHER' };
      expect(
        runWithContext({ ...principal, organizationId: other.organizationId }, () =>
          restore([receipt], other),
        ),
      ).toBeNull();
      expect(restore([receipt], { ...scope, userId: 'USR-OTHER' })).toBeNull();
      expect(restore([receipt], { ...scope, settlementId: `STL_${'9'.repeat(26)}` })).toBeNull();
      expect(restore([receipt], scope, [a], [a, b])).toBeNull();
      expect(
        restore([receipt], scope, [a, b], [a, b, { ...b, ruleId: `RWR_${'9'.repeat(26)}` }]),
      ).toBeNull();
      receipt.reversalId = sibling;
      expect(simulation.partialRefundReceipts(scope)?.[0].reversalId).toBe(first);
      expect(db.$queryRaw).toHaveBeenCalledTimes(2);
    }));

  it('requires both the exact posted subset and the entire frozen reservation on retry', () =>
    runWithContext(principal, async () => {
      const db = { $queryRaw: jest.fn() };
      const restore = (rules: (typeof a)[]) =>
        PurchaseReversalSimulation.restore(db, scope, [a], [], rules);
      expect(restore([b])).toBeNull();
      expect(restore([a, b, b])).toBeNull();
      expect(restore([{ ...a, points: 6 }, b])).toBeNull();
      const simulation = restore([a, b]);
      if (!simulation) throw new Error('Rejected partial posting');
      const snapshot = { ...full, grants: [postedA] };
      for (const change of [
        { grants: [postedA, postedB] },
        { grants: [postedB] },
        { grants: [] },
        { evaluation: { userId, rules: [ruleA] } },
        { evaluation: { userId, rules: [ruleA, ruleA] } },
        { evaluation: { userId, rules: [ruleA, { ...ruleB, reservedPoints: null }] } },
        { evaluation: { userId, rules: [ruleA, { ...ruleB, reservedPoints: 12 }] } },
        { cases: ['APPLIED', 'OPEN'] },
        { status: 'PARTIALLY_REVERSED', fullyReversed: false },
      ]) {
        db.$queryRaw
          .mockResolvedValueOnce([target])
          .mockResolvedValueOnce([{ ...snapshot, ...change }]);
        expect(await simulation.simulate(scope, first)).toBeNull();
        expect(simulation.balance(scope)).toEqual({ netPoints: 7n, compensations: [] });
      }
      db.$queryRaw.mockResolvedValueOnce([target]).mockResolvedValueOnce([snapshot]);
      expect(await simulation.simulate(scope, first)).toBe(1);
      expect(simulation.balance(scope)).toEqual({
        netPoints: 0n,
        compensations: [{ grantId: a.id, points: -7n }],
      });
    }));

  it('rechecks discovered cases, pending siblings and frozen buyer evidence on every retry', () =>
    runWithContext(principal, async () => {
      const { db, simulation } = fixture();
      const otherBeneficiary = { ...scope, userId: 'USR-TEST-OTHER' };
      expect(simulation.statement(otherBeneficiary)).toBeNull();
      const discovery = [{ reversalId: first }, { reversalId: sibling }];
      for (const change of [
        { cases: ['APPLIED', 'OPEN'] },
        { cases: ['APPLIED', 'PROPOSED'] },
        { status: 'PARTIALLY_REVERSED', fullyReversed: false },
        { evaluation: { ...full.evaluation, userId: 'USR-TEST-OTHER' } },
        { grants: [postedA, { ...postedB, userId: 'USR-TEST-OTHER' }] },
        {
          grants: [
            { ...postedA, id: b.id },
            { ...postedB, id: a.id },
          ],
        },
        { evaluation: { userId, rules: [ruleA, { ...ruleB, reservedPoints: 10 }] } },
      ]) {
        db.$queryRaw
          .mockResolvedValueOnce(discovery)
          .mockResolvedValueOnce([target])
          .mockResolvedValueOnce([{ ...full, ...change }]);
        await expect(simulation.reconcile(scope)).resolves.toEqual(unresolved);
        expect(simulation.balance(scope)).toEqual(opening);
        expect(simulation.compensationReference(scope)).toBeNull();
      }
      db.$queryRaw
        .mockResolvedValueOnce(discovery)
        .mockResolvedValueOnce([{ ...target, orderId: `ORD_${'9'.repeat(26)}` }]);
      await expect(simulation.reconcile(scope)).resolves.toEqual(unresolved);
      expect(simulation.balance(scope)).toEqual(opening);
      db.$queryRaw
        .mockResolvedValueOnce(discovery)
        .mockResolvedValueOnce([target])
        .mockResolvedValueOnce([full]);
      await expect(simulation.reconcile(scope)).resolves.toEqual({
        status: 'COMPENSATED',
        compensatedGrants: 2,
      });
      expect(simulation.balance(scope)).toEqual(closing);
      const receiptRef = simulation.compensationReference(scope);
      expect(receiptRef).toMatch(/^[a-f0-9]{64}$/);
      expect(simulation.compensationReference(otherBeneficiary)).toBeNull();
      const compensatedStatement = simulation.statement(scope);
      expect(compensatedStatement?.lines).toMatchObject([
        { grantId: a.id, compensationPoints: -7n },
        { grantId: b.id, compensationPoints: -11n },
      ]);
      expect(simulation.statement(otherBeneficiary)).toBeNull();
      for (const snapshot of [{ ...full, grants: [postedA] }, full]) {
        db.$queryRaw
          .mockResolvedValueOnce(discovery)
          .mockResolvedValueOnce([target])
          .mockResolvedValueOnce([snapshot]);
        await expect(simulation.reconcile(scope)).resolves.toEqual(
          snapshot === full ? { status: 'ALREADY_COMPENSATED', compensatedGrants: 0 } : unresolved,
        );
        expect(simulation.balance(scope)).toEqual(closing);
        expect(simulation.compensationReference(scope)).toBe(receiptRef);
        expect(simulation.statement(scope)).toEqual(compensatedStatement);
        expect(simulation.statement(otherBeneficiary)).toBeNull();
      }
      db.$queryRaw.mockResolvedValueOnce([]);
      await expect(simulation.reconcile(scope)).resolves.toEqual(unresolved);
      expect(simulation.balance(scope)).toEqual(closing);
    }));

  it('requires clear evidence for the original buyer, settlement and order', () =>
    runWithContext(principal, async () => {
      const { db, simulation } = fixture();
      const settled = {
        id: settlementId,
        organizationId: scope.organizationId,
        payerOrganizationId: scope.organizationId,
        sourceType: 'ORDER',
        grossAmountMinor: 100n,
        netAmountMinor: 100n,
        commissionAmountMinor: 0n,
        legCount: 2n,
        payerLegs: 1n,
        payeeLegs: 1n,
        commissionLegs: 0n,
        sourceReference: orderId,
        transactionType: 'MARKETPLACE_ORDER',
        businessLine: 'PARTS',
        status: 'SETTLED',
      };
      for (const rows of [
        [],
        [settled, settled],
        [{ ...settled, id: `STL_${'9'.repeat(26)}` }],
        [{ ...settled, organizationId: 'ORG-TEST-OTHER' }],
        [{ ...settled, payerOrganizationId: 'ORG-TEST-OTHER' }],
        [{ ...settled, sourceReference: `ORD_${'9'.repeat(26)}` }],
        [{ ...settled, status: 'REVERSED' }],
      ]) {
        db.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(rows);
        await expect(simulation.reconcile(scope)).resolves.toEqual(unresolved);
        expect(simulation.balance(scope)).toEqual(opening);
      }
      db.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([settled]);
      await expect(simulation.reconcile(scope)).resolves.toEqual({
        status: 'NO_APPLIED_REVERSAL',
        compensatedGrants: 0,
      });

      const partial = { ...full, status: 'PARTIALLY_REVERSED', fullyReversed: false };
      db.$queryRaw.mockResolvedValueOnce([target]).mockResolvedValueOnce([partial]);
      expect(await simulation.simulate(scope, first)).toBeNull();
      expect(simulation.partialRefundReceipts(scope)).toHaveLength(1);
      db.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([settled]);
      await expect(simulation.reconcile(scope)).resolves.toEqual(unresolved);
      expect(simulation.balance(scope)).toEqual(opening);
    }));

  it('leaves grants unchanged when discovery, clearance, case or grant reads fail', () =>
    runWithContext(principal, async () => {
      const { db, simulation } = fixture();
      const discovery = [{ reversalId: first }];
      for (const prefix of [[], [[]], [discovery], [discovery, [target]]]) {
        for (const rows of prefix) db.$queryRaw.mockResolvedValueOnce(rows);
        db.$queryRaw.mockRejectedValueOnce(new Error('reader unavailable'));
        await expect(simulation.reconcile(scope)).resolves.toEqual(unresolved);
        expect(simulation.balance(scope)).toEqual(opening);
        expect(db.$queryRaw).toHaveBeenCalledTimes(prefix.length + 1);
        db.$queryRaw.mockClear();
      }
    }));

  it.each([
    [first, sibling],
    [sibling, first],
  ])(
    'offsets each grant once across concurrent deliveries and siblings (order %#)',
    (left, right) =>
      runWithContext(principal, async () => {
        const { db, simulation } = fixture();
        expect(simulation.balance(scope)).toEqual(opening);
        const ids = [left, right, left];
        for (const reversalId of ids)
          db.$queryRaw.mockResolvedValueOnce([{ ...target, reversalId }]);
        db.$queryRaw.mockResolvedValue([full]);
        const results = await Promise.all(ids.map((id) => simulation.simulate(scope, id)));
        expect(results.sort()).toEqual([0, 0, 2]);
        expect(simulation.balance(scope)).toEqual(closing);
        db.$queryRaw.mockResolvedValueOnce([{ ...target, reversalId: right }]);
        await expect(simulation.simulate(scope, right)).resolves.toBe(0);
        db.$queryRaw
          .mockResolvedValueOnce([target])
          .mockResolvedValueOnce([{ ...full, grants: [] }]);
        await expect(simulation.simulate(scope, first)).resolves.toBeNull();
        expect(simulation.balance(scope)).toEqual(closing);
      }),
  );

  it.each([
    { status: 'OPEN' },
    { status: 'PROPOSED' },
    { status: 'REJECTED' },
    { reversalId: sibling },
    { orderId: `ORD_${'9'.repeat(26)}` },
    { settlementId: `STL_${'9'.repeat(26)}` },
  ])('requires the exact applied case before reading grants (case %#)', (change) =>
    runWithContext(principal, async () => {
      const { db, simulation } = fixture();
      db.$queryRaw.mockResolvedValueOnce([{ ...target, ...change }]).mockResolvedValue([full]);
      await expect(simulation.simulate(scope, first)).resolves.toBeNull();
      expect(db.$queryRaw).toHaveBeenCalledTimes(1);
      expect(simulation.balance(scope)).toEqual(opening);
    }),
  );

  it.each([
    { status: 'PARTIALLY_REVERSED', fullyReversed: false },
    { status: 'SETTLED', cases: ['OPEN'], fullyReversed: false },
    { cases: ['APPLIED', 'PROPOSED'] },
    { cases: ['APPLIED', 'OPEN'] },
    { fullyReversed: false },
    { evaluation: null },
    { evaluation: { ...full.evaluation, userId: 'USR-TEST-OTHER' } },
    { evaluation: { userId, rules: [ruleA, ruleB, { ruleId: 'missing', reservedPoints: 1 }] } },
    { evaluation: { userId, rules: [ruleA, ruleA] } },
    { evaluation: { userId, rules: [ruleA, { ...ruleB, reservedPoints: null }] } },
    { evaluation: { userId, rules: [ruleA, { ...ruleB, reservedPoints: 10 }] } },
    { grants: [postedA] },
    { grants: [postedA, { ...postedB, userId: 'USR-TEST-OTHER' }] },
    { grants: [postedA, { ...postedB, id: `RWD_${'9'.repeat(26)}` }] },
    { grants: [postedA, { ...postedB, ruleId: a.ruleId }] },
    {
      grants: [
        { ...postedA, points: 11 },
        { ...postedB, points: 7 },
      ],
    },
    { grants: [postedA, postedB, { ...postedB, id: `RWD_${'9'.repeat(26)}` }] },
  ])('leaves the entire purchase unresolved until evidence matches (case %#)', (change) =>
    runWithContext(principal, async () => {
      const { db, simulation } = fixture();
      db.$queryRaw.mockResolvedValueOnce([target]).mockResolvedValueOnce([{ ...full, ...change }]);
      await expect(simulation.simulate(scope, first)).resolves.toBeNull();
      expect(simulation.balance(scope)).toEqual(opening);
      db.$queryRaw.mockResolvedValueOnce([target]).mockResolvedValueOnce([full]);
      await expect(simulation.simulate(scope, first)).resolves.toBe(2);
      expect(simulation.balance(scope)).toEqual(closing);
    }),
  );

  it('keeps unavailable evidence unresolved and isolates the seed and returned entries', () =>
    runWithContext(principal, async () => {
      const db = {
        $queryRaw: jest.fn().mockResolvedValueOnce([target]).mockRejectedValueOnce(new Error()),
      };
      const seed = { ...a };
      const simulation = PurchaseReversalSimulation.seed(db, scope, [seed, b]);
      if (!simulation) throw new Error('test fixture rejected');
      seed.points++;
      await expect(simulation.simulate(scope, first)).resolves.toBeNull();
      expect(simulation.balance(scope)).toEqual(opening);
      db.$queryRaw.mockResolvedValueOnce([target]).mockResolvedValueOnce([full]);
      await expect(simulation.simulate(scope, first)).resolves.toBe(2);
      simulation.balance(scope)?.compensations.pop();
      const statement = simulation.statement(scope);
      if (!statement) throw new Error('Expected closing statement');
      statement.lines[0]!.awardedPoints = 99n;
      statement.lines[0]!.compensationPoints = -99n;
      statement.lines.pop();
      expect(simulation.statement(scope)?.lines).toEqual([
        {
          grantId: a.id,
          ruleId: a.ruleId,
          awardedPoints: 7n,
          compensationPoints: -7n,
          netPoints: 0n,
        },
        {
          grantId: b.id,
          ruleId: b.ruleId,
          awardedPoints: 11n,
          compensationPoints: -11n,
          netPoints: 0n,
        },
      ]);
      expect(simulation.balance(scope)).toEqual(closing);
    }));

  it('rejects invalid or ambiguous fixture grants', () =>
    runWithContext(principal, () => {
      const db = { $queryRaw: jest.fn() };
      for (const grants of [
        [],
        [a, { ...b, id: a.id }],
        [a, { ...b, ruleId: a.ruleId }],
        [{ ...a, points: 0 }],
      ]) {
        expect(PurchaseReversalSimulation.seed(db, scope, grants)).toBeNull();
      }
    }));

  it.each([
    undefined,
    { ...principal, organizationId: 'ORG-TEST-OTHER' },
    { ...principal, authType: 'USER' as const },
    { ...principal, roles: [] },
    { ...principal, callerService: 'marketplace-service' },
  ])('denies unauthorized seed, balance and replay before reading (case %#)', async (caller) => {
    const { db, simulation } = fixture();
    const check = async (): Promise<void> => {
      expect(PurchaseReversalSimulation.seed(db, scope, [a])).toBeNull();
      expect(simulation.balance(scope)).toBeNull();
      expect(simulation.statement(scope)).toBeNull();
      await expect(simulation.reconcile(scope)).resolves.toBeNull();
      await expect(simulation.simulate(scope, first)).resolves.toBeNull();
    };
    await (caller ? runWithContext(caller, check) : check());
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it('binds the fixture to the original purchase and subject even for SYSTEM', () =>
    runWithContext(principal, async () => {
      const { db, simulation } = fixture();
      for (const change of [
        { userId: 'USR-TEST-OTHER' },
        { orderId: `ORD_${'9'.repeat(26)}` },
        { settlementId: `STL_${'9'.repeat(26)}` },
      ]) {
        const other = { ...scope, ...change };
        expect(simulation.balance(other)).toBeNull();
        expect(simulation.statement(other)).toBeNull();
        await expect(simulation.reconcile(other)).resolves.toBeNull();
        await expect(simulation.simulate(other, first)).resolves.toBeNull();
      }
      expect(db.$queryRaw).not.toHaveBeenCalled();
    }));
});
