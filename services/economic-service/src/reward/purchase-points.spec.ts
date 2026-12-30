import { Test } from '@nestjs/testing';
import { createSystemContext, getContext, runWithContext } from '@rasta/nest-common';
import { LedgerService } from '../ledger/ledger.service';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { SourceFactsClient } from '../provenance/source-facts.client';
import { ENV } from '../tokens';
import { WalletService } from '../wallet/wallet.service';
import { decidePurchasePoints, type PurchasePointsReader } from './purchase-points';
import { RewardService } from './reward.service';
import { reservePurchasePoints } from './purchase-reservation';
import { inspectPurchaseReservationInTransaction } from './purchase-reservation-evidence';
import { PurchaseReservationRepository } from './purchase-reservation.repository';
import { previewPurchasePoints, previewPurchasePointsBreakdown } from './purchase-preview';
import { purchaseSettlementReader } from './purchase-settlement';
import { purchaseSnapshotReader } from './purchase-snapshot';
import type { RewardRuleView } from './rule-engine';

const profile = { provinceId: 'test', modules: ['parts', 'rewards'] };
const buyer = 'ORG-TEST-BUYER';
const supplier = 'ORG-TEST-SUPPLIER';
const placedBy = 'USR-TEST-BUYER';
const orderId = 'ORD_00000000000000000000000001';
const settlementId = 'STL_00000000000000000000000002';
const transactionId = 'TXN_00000000000000000000000003';
const completedAt = '2026-03-01T00:00:00.000Z';
const at = new Date(completedAt);
const before = new Date(at.getTime() - 1);
const after = new Date(at.getTime() + 1);
const platformOrganizationId = 'ORG-TEST-PLATFORM';
const payload = {
  orderId,
  settlementId,
  buyerOrganizationId: buyer,
  supplierOrganizationId: supplier,
  totalAmountMinor: '9007199254740993',
  commissionAmountMinor: '1',
  netAmountMinor: '9007199254740992',
  currency: 'IRR',
  completedAt,
};
const event = {
  eventId: 'test-event',
  eventName: 'ORDER_COMPLETED',
  eventVersion: 1,
  producer: 'marketplace-service',
  aggregateType: 'Order',
  aggregateId: orderId,
  tenantId: buyer,
  correlationId: 'test-correlation',
  occurredAt: after.toISOString(),
  actor: { type: 'USER', id: 'USR-TEST-OTHER' },
  payload,
};
const order = {
  id: orderId,
  buyerOrganizationId: buyer,
  supplierOrganizationId: supplier,
  placedBy,
  economicSettlementId: settlementId,
  economicTransactionId: transactionId,
  totalAmountMinor: payload.totalAmountMinor,
  currency: 'IRR',
  status: 'COMPLETED',
  confirmedAt: before.toISOString(),
  receiptConfirmedAt: before.toISOString(),
  completedAt,
  cancelledAt: null,
  openDisputeId: null,
  returnClear: true,
};
const amounts = {
  organizationId: buyer,
  currency: 'IRR',
  grossAmountMinor: 9007199254740993n,
  commissionAmountMinor: 1n,
  netAmountMinor: 9007199254740992n,
};
const transaction = {
  ...amounts,
  id: transactionId,
  counterpartyOrganizationId: supplier,
  sourceType: 'ORDER',
  sourceReference: orderId,
  transactionType: 'MARKETPLACE_ORDER',
  businessLine: 'PARTS',
  status: 'SETTLED',
};
const settlement = {
  ...amounts,
  id: settlementId,
  transactionId,
  payerOrganizationId: buyer,
  payeeOrganizationId: supplier,
  transaction,
  reversalClear: true,
};
const rule: RewardRuleView = {
  id: 'test-rule',
  organizationId: buyer,
  triggerEvent: 'ORDER_COMPLETED',
  rewardType: 'POINTS',
  points: 15,
  creditPerPointMinor: null,
  periodType: 'MONTH',
  periodCap: 20,
  condition: { field: 'totalCostMinor', op: 'gt', value: '9007199254740992' },
  validFrom: at,
  validTo: after,
  status: 'INACTIVE',
  statusHistory: [
    { id: 2n, effectiveAt: after, status: 'INACTIVE' },
    { id: 1n, effectiveAt: at, status: 'ACTIVE' },
  ],
};
function fixture() {
  const state = {
    cutoverAt: at,
    evaluated: false,
    rules: [rule],
    pointsInPeriod: jest.fn().mockReturnValue(13),
  };
  const reader: jest.Mocked<PurchasePointsReader> = {
    order: jest.fn().mockResolvedValue(order),
    settlement: jest.fn().mockResolvedValue(settlement),
    snapshot: jest.fn().mockResolvedValue(state),
  };
  return { reader, state };
}

const unconfirmed = { eligible: false, reason: 'SOURCE_UNCONFIRMED' };
const unavailable = { eligible: false, reason: 'UPSTREAM_UNAVAILABLE' };
const noRule = { eligible: false, reason: 'NO_ELIGIBLE_RULE' };

describe('purchase settlement reader and composed preview', () => {
  const context = {
    organizationId: buyer,
    organizationIds: [buyer],
    userId: placedBy,
    roles: [],
    authType: 'USER' as const,
    correlationId: event.correlationId,
    requestId: 'test-request',
    startedAt: at.getTime(),
  };
  const row = {
    ...amounts,
    legCount: 3n,
    payerLegs: 1n,
    payeeLegs: 1n,
    commissionLegs: 1n,
    id: settlementId,
    transactionId,
    payerOrganizationId: buyer,
    payeeOrganizationId: supplier,
    sourceType: transaction.sourceType,
    sourceReference: orderId,
    transactionType: transaction.transactionType,
    businessLine: transaction.businessLine,
    status: transaction.status,
  };

  const principal = createSystemContext({
    organizationId: buyer,
    callerService: 'economic-service',
    correlationId: event.correlationId,
  });

  describe('retained purchase evidence in a caller transaction', () => {
    const ruleId = 'RWR_00000000000000000000000001';
    const detail = {
      ruleId,
      points: 15,
      periodKey: '2026-03',
      granted: false,
      grantMatches: true,
      compensationPoints: null,
    };
    const snapshot = {
      ...rule,
      id: ruleId,
      historyId: 1n,
      effectiveAt: at,
      cutoverAt: at,
      evaluated: true,
      used: 0n,
      reservations: 5n,
    };

    function evidence(
      details: unknown[] = [detail],
      rules: unknown[] = [snapshot],
      facts: unknown[] = [row],
      subjects: unknown[] = [{ user_id: placedBy }],
    ) {
      const marketplace = { order: jest.fn().mockResolvedValue(order) };
      const tx = {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ id: transactionId }])
          .mockResolvedValueOnce(facts)
          .mockResolvedValueOnce(subjects)
          .mockResolvedValueOnce(details)
          .mockResolvedValueOnce(rules),
        $executeRaw: jest.fn(),
      };
      const inspect = (claim = event, key = ruleId) =>
        inspectPurchaseReservationInTransaction(
          tx as unknown as ExtendedPrismaClient,
          claim,
          key,
          { marketplace, platformOrganizationId, profile },
          after,
        );
      return { marketplace, tx, inspect, read: () => runWithContext(principal, inspect) };
    }

    it.each([
      [15, 0n, 5n],
      [5, 15n, 0n],
    ] as const)(
      'recovers %i frozen points with the original audit links and no writes',
      async (points, used, reservations) => {
        const { read, tx } = evidence(
          [{ ...detail, points }],
          [{ ...snapshot, used, reservations }],
        );
        await expect(read()).resolves.toEqual({
          status: 'RESERVATION_VERIFIED',
          organizationId: buyer,
          triggerEvent: event.eventName,
          sourceReference: orderId,
          eventId: event.eventId,
          correlationId: event.correlationId,
          occurredAt: completedAt,
          userId: placedBy,
          transactionId,
          settlementId,
          ruleId,
          points,
          periodKey: detail.periodKey,
        });
        expect(tx.$executeRaw).not.toHaveBeenCalled();
      },
    );

    it.each(
      [
        [],
        [detail, detail],
        [{ ...detail, points: 14 }],
        [{ ...detail, periodKey: '2026-02' }],
        [{ ...detail, ruleId: 'RWR_00000000000000000000000002' }],
        [{ ...detail, granted: true, grantMatches: false }],
        [{ ...detail, compensationPoints: -16 }],
      ].map((details) => ({ details })),
    )('rejects missing or inconsistent retained details %#', async ({ details }) => {
      await expect(evidence(details).read()).resolves.toBe('SOURCE_UNCONFIRMED');
    });

    it.each([
      { evaluated: false },
      { evaluated: 'true' },
      { id: null },
      { cutoverAt: after },
      { effectiveAt: after },
      { periodCap: 19 },
      { used: 20n },
      { organizationId: supplier },
      { validTo: at },
      { condition: { field: 'totalCostMinor', op: 'gt', value: payload.totalAmountMinor } },
    ])('refuses changed eligibility or cap %#', async (change) => {
      await expect(evidence([detail], [{ ...snapshot, ...change }]).read()).resolves.toBe(
        'SOURCE_UNCONFIRMED',
      );
    });

    it.each([
      [null, 'ALREADY_GRANTED'],
      [-1, 'ALREADY_COMPENSATED'],
      [-15, 'ALREADY_COMPENSATED'],
    ] as const)(
      'stops redelivery before rechecking the cap with offset %s',
      async (compensationPoints, expected) => {
        const { read, tx } = evidence([{ ...detail, granted: true, compensationPoints }], []);
        await expect(read()).resolves.toBe(expected);
        expect(tx.$queryRaw).toHaveBeenCalledTimes(5);
        expect(tx.$executeRaw).not.toHaveBeenCalled();
      },
    );

    it('rejects cross-tenant, user, unlinked or non-transactional reads before contacting either owner', async () => {
      const { tx, inspect, marketplace } = evidence();
      await expect(runWithContext(context, inspect)).resolves.toBe('SOURCE_UNCONFIRMED');
      await expect(runWithContext({ ...principal, userId: placedBy }, inspect)).resolves.toBe(
        'SOURCE_UNCONFIRMED',
      );
      await runWithContext(principal, async () => {
        await expect(inspect({ ...event, tenantId: supplier })).resolves.toBe('SOURCE_UNCONFIRMED');
        await expect(inspect({ ...event, correlationId: 'unlinked' })).resolves.toBe(
          'SOURCE_UNCONFIRMED',
        );
        await expect(inspect(event, 'invalid')).resolves.toBe('SOURCE_UNCONFIRMED');
        Object.assign(tx, { $transaction: jest.fn() });
        await expect(inspect()).resolves.toBe('SOURCE_UNCONFIRMED');
      });
      expect(marketplace.order).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });

    it('does not expose the retained cap snapshot to an ordinary buyer', async () => {
      const { tx } = evidence();
      const source = {
        organizationId: buyer,
        triggerEvent: 'ORDER_COMPLETED',
        sourceReference: orderId,
      } as const;
      await expect(
        runWithContext(context, () => purchaseSnapshotReader(tx, ruleId)(source, placedBy, at)),
      ).resolves.toBeNull();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });

    it.each([[], [{ user_id: 'USR-TEST-OTHER' }]].map((subjects) => ({ subjects })))(
      'never creates or substitutes an absent subject lock %#',
      async ({ subjects }) => {
        const { tx, read } = evidence([detail], [snapshot], [row], subjects);
        await expect(read()).resolves.toBe('SOURCE_UNCONFIRMED');
        expect(tx.$queryRaw).toHaveBeenCalledTimes(4);
        expect(tx.$executeRaw).not.toHaveBeenCalled();
      },
    );

    it.each([{ returnClear: false }, { cancelledAt: completedAt }, { status: 'CANCELLED' }])(
      'stops cancelled or returned orders before locking %#',
      async (change) => {
        const { marketplace, tx, read } = evidence();
        marketplace.order.mockResolvedValue({ ...order, ...change });
        await expect(read()).resolves.toBe('SOURCE_UNCONFIRMED');
        expect(tx.$queryRaw).not.toHaveBeenCalled();
      },
    );

    it.each(['PARTIALLY_REVERSED', 'REVERSED'])(
      'refuses a %s transaction after reservation',
      async (status) => {
        const { read, tx } = evidence([detail], [snapshot], [{ ...row, status }]);
        await expect(read()).resolves.toBe('SOURCE_UNCONFIRMED');
        expect(tx.$executeRaw).not.toHaveBeenCalled();
      },
    );

    it('discards upstream error details', async () => {
      const { read, marketplace } = evidence();
      marketplace.order.mockRejectedValue(new Error(payload.totalAmountMinor));
      await expect(read()).resolves.toBe('UPSTREAM_UNAVAILABLE');
    });
  });

  describe('internal purchase reservation', () => {
    it.each([
      undefined,
      context,
      { ...principal, organizationId: supplier },
      { ...principal, callerService: 'marketplace-service' },
      { ...principal, roles: [] },
    ])(
      'denies an unauthorized caller before owner or database access (case %#)',
      async (caller) => {
        const marketplace = { order: jest.fn() };
        const db = { transaction: jest.fn() };
        const run = (): ReturnType<typeof reservePurchasePoints> =>
          reservePurchasePoints(event, { marketplace, db, platformOrganizationId, profile }, after);
        await expect(caller ? runWithContext(caller, run) : run()).resolves.toStrictEqual(
          unconfirmed,
        );
        expect(db.transaction).not.toHaveBeenCalled();
        expect(marketplace.order).not.toHaveBeenCalled();
      },
    );

    // Exercise decisions and failure handling only. Lock contention requires PostgreSQL.
    function reservationFixture(reservations = 0n, used = 0n, inserted = 1) {
      const marketplace = { order: jest.fn().mockResolvedValue(order) };
      const onReserved = jest.fn().mockResolvedValue(undefined);
      const rollback = jest.fn();
      const tx = {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ id: transactionId }])
          .mockResolvedValueOnce([row])
          .mockResolvedValueOnce([{ user_id: placedBy }])
          .mockResolvedValueOnce([
            {
              ...rule,
              historyId: 1n,
              effectiveAt: at,
              cutoverAt: at,
              evaluated: false,
              used,
              reservations,
            },
          ]),
        $executeRaw: jest
          .fn()
          .mockResolvedValueOnce(1)
          .mockResolvedValueOnce(inserted)
          .mockResolvedValue(1),
      };
      const db = {
        transaction<T>(work: (client: ExtendedPrismaClient) => Promise<T>): Promise<T> {
          return work(tx as unknown as ExtendedPrismaClient).catch((error: unknown) => {
            rollback(error);
            throw error;
          });
        },
      };
      return {
        db,
        marketplace,
        tx,
        onReserved,
        rollback,
        reserve: (claim = event) =>
          runWithContext(principal, () =>
            reservePurchasePoints(
              claim,
              { marketplace, db, platformOrganizationId, profile, onReserved },
              after,
            ),
          ),
      };
    }

    it('freezes a verified POINTS decision without posting, levelling up or emitting a grant', async () => {
      const { db, tx, rollback } = reservationFixture();
      const enqueue = jest.fn();
      const module = await Test.createTestingModule({
        providers: [
          RewardService,
          { provide: PrismaService, useValue: db },
          { provide: LedgerService, useValue: { enqueue } },
          { provide: WalletService, useValue: {} },
          {
            provide: ENV,
            useValue: {
              RASTA_PROVINCE_PROFILE: profile,
              ECONOMIC_PLATFORM_ORGANIZATION_ID: platformOrganizationId,
              MARKETPLACE_SERVICE_URL: 'https://marketplace.invalid',
              ECONOMIC_PURCHASE_REWARD_MODE: 'POINTS',
              INTERNAL_TOKEN_SECRET: 'x'.repeat(40),
            },
          },
        ],
      }).compile();
      const owner = jest.spyOn(SourceFactsClient.prototype, 'order').mockResolvedValue({
        ...order,
        status: 'COMPLETED',
        currency: 'IRR',
        returnClear: true,
      });
      try {
        const rewards = module.get(RewardService);
        expect(rewards.purchasePostingAvailable).toBe(false);
        await expect(
          runWithContext(principal, () => rewards.processOrderRewards(event)),
        ).resolves.toMatchObject({
          eligible: true,
          userId: placedBy,
          candidates: [{ ruleId: rule.id, points: 15 }],
        });
        expect(owner).toHaveBeenCalledWith(buyer, orderId);
        expect(tx.$executeRaw).toHaveBeenCalledTimes(3);
        expect(tx.$executeRaw.mock.calls[2].slice(1)).toEqual([
          buyer,
          event.eventName,
          orderId,
          [rule.id],
          [15],
          ['2026-03'],
        ]);
        expect(rollback).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
      } finally {
        owner.mockRestore();
        await module.close();
      }
    });

    it.each([
      [0n, 0n, 15],
      [1n, 0n, 5],
      [1n, 4n, 1],
      [1n, 5n, 0],
      [2n, 0n, 0],
      [2n ** 60n, 0n, 0],
    ] as const)(
      'counts %s prior reservations plus %s points on fixed rules',
      async (count, used, points) => {
        const { reserve, tx } = reservationFixture(count, used);
        await expect(reserve()).resolves.toMatchObject(
          points
            ? {
                eligible: true,
                userId: placedBy,
                candidates: [{ ruleId: rule.id, points }],
              }
            : noRule,
        );
        expect(tx.$executeRaw).toHaveBeenCalledTimes(points ? 3 : 2);
        if (points) {
          expect(tx.$executeRaw.mock.calls[2].slice(1)).toEqual([
            buyer,
            event.eventName,
            orderId,
            [rule.id],
            [points],
            ['2026-03'],
          ]);
        }
        expect(tx.$executeRaw.mock.calls[1].slice(1)).toEqual([
          buyer,
          event.eventName,
          orderId,
          event.eventId,
          points ? 'EVALUATED' : 'NO_RULE',
          points ? [rule.id] : [],
          placedBy,
          at,
        ]);
      },
    );

    it.each([
      ['missing debit', { legCount: 2n, payerLegs: 0n }],
      ['diverted supplier credit', { payeeLegs: 0n }],
      ['diverted platform credit', { commissionLegs: 0n }],
      ['duplicate supplier credit', { legCount: 4n, payeeLegs: 2n }],
      ['extra unmatched leg', { legCount: 4n }],
      ['unbalanced split', { netAmountMinor: amounts.netAmountMinor - 1n }],
      ['missing posting evidence', { legCount: undefined }],
    ] as const)('rejects a %s before reserving, including on redelivery', async (_, patch) => {
      const { reserve, tx, onReserved, marketplace } = reservationFixture();
      tx.$queryRaw.mockReset();
      for (const claim of [event, { ...event, eventId: 'EVT_00000000000000000000000005' }]) {
        tx.$queryRaw
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ id: transactionId }])
          .mockResolvedValueOnce([{ ...row, ...patch }]);
        await expect(reserve(claim)).resolves.toStrictEqual(unconfirmed);
      }
      expect(marketplace.order).toHaveBeenCalledTimes(2);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(6);
      expect(tx.$executeRaw).not.toHaveBeenCalled();
      expect(onReserved).not.toHaveBeenCalled();
    });

    it('refuses two locked settlements before reserving or posting points', async () => {
      const { reserve, marketplace, tx, onReserved } = reservationFixture();
      tx.$queryRaw
        .mockReset()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'TXN_00000000000000000000000004' }, { id: transactionId }])
        .mockResolvedValueOnce([row]);
      await expect(reserve()).resolves.toEqual(unconfirmed);
      expect(marketplace.order).toHaveBeenCalledWith(buyer, orderId);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
      expect(tx.$executeRaw).not.toHaveBeenCalled();
      expect(onReserved).not.toHaveBeenCalled();
    });

    it.each(['PARTIALLY_REVERSED', 'REVERSED'])(
      'refuses a %s transaction before the first reservation',
      async (status) => {
        const { reserve, tx, onReserved } = reservationFixture();
        tx.$queryRaw
          .mockReset()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ id: transactionId }])
          .mockResolvedValueOnce([{ ...row, status }]);
        await expect(reserve()).resolves.toEqual(unconfirmed);
        expect(tx.$executeRaw).not.toHaveBeenCalled();
        expect(onReserved).not.toHaveBeenCalled();
      },
    );

    it('rechecks settlement clearance on redelivery and stops before writing again', async () => {
      const { reserve, marketplace, tx } = reservationFixture();
      await expect(reserve()).resolves.toMatchObject({ eligible: true });
      tx.$executeRaw.mockClear();
      for (const claim of [event, { ...event, eventId: 'redelivery' }]) {
        marketplace.order.mockClear();
        // The obligation still locks, but an applied reversal excludes it from settled evidence.
        tx.$queryRaw
          .mockClear()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ id: transactionId }])
          .mockResolvedValueOnce([]);
        await expect(reserve(claim)).resolves.toEqual(unconfirmed);
        expect(marketplace.order).toHaveBeenCalledWith(buyer, orderId);
        expect(tx.$queryRaw).toHaveBeenCalledTimes(3);
        expect(tx.$executeRaw).not.toHaveBeenCalled();
      }
    });

    it('propagates a clipped grant failure to the transaction before redacting it', async () => {
      const { reserve, tx, onReserved, rollback } = reservationFixture(0n, 15n);
      const error = new Error(payload.totalAmountMinor);
      onReserved.mockRejectedValueOnce(error);
      await expect(reserve()).resolves.toEqual(unavailable);
      expect(onReserved).toHaveBeenCalledTimes(1);
      expect(onReserved).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          userId: placedBy,
          candidates: [{ ruleId: rule.id, points: 5, periodKey: '2026-03' }],
        }),
        at,
      );
      expect(rollback).toHaveBeenCalledWith(error);
    });

    it('never posts or reports a lost source insert as reserved', async () => {
      const { reserve, tx, onReserved } = reservationFixture(0n, 0n, 0);
      await expect(reserve()).resolves.toEqual({ eligible: false, reason: 'ALREADY_EVALUATED' });
      expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
      expect(onReserved).not.toHaveBeenCalled();
    });

    it('fails closed on a short detail write or a private database error', async () => {
      const short = reservationFixture();
      short.tx.$executeRaw.mockResolvedValueOnce(0);
      await expect(short.reserve()).resolves.toEqual(unavailable);
      expect(short.onReserved).not.toHaveBeenCalled();
      const failed = reservationFixture();
      failed.tx.$executeRaw.mockRejectedValueOnce(new Error(payload.totalAmountMinor));
      await expect(failed.reserve()).resolves.toEqual(unavailable);
    });

    it('refuses a root client that could commit the evaluation alone', () => {
      const root = { $transaction: jest.fn() } as unknown as ExtendedPrismaClient;
      expect(() => new PurchaseReservationRepository(root)).toThrow('TRANSACTION_REQUIRED');
    });

    it('keeps each rule paired with its points and period while the evaluation insert waits', async () => {
      const tx = { $executeRaw: jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2) };
      const repo = new PurchaseReservationRepository(tx as unknown as ExtendedPrismaClient);
      const details = [
        { ruleId: 'monthly', points: 5, periodKey: '2026-03' },
        { ruleId: 'daily', points: 2, periodKey: '2026-03-01' },
      ];
      const pending = runWithContext(principal, () =>
        repo.insert(
          [
            { organizationId: buyer, triggerEvent: 'ORDER_COMPLETED', sourceReference: orderId },
            placedBy,
            at,
          ],
          event.eventId,
          details,
        ),
      );
      details.reverse();
      await expect(pending).resolves.toBe(true);
      expect(tx.$executeRaw.mock.calls[1].slice(1)).toEqual([
        buyer,
        event.eventName,
        orderId,
        ['monthly', 'daily'],
        [5, 2],
        ['2026-03', '2026-03-01'],
      ]);
    });

    it('binds reads and writes to the internal caller tenant before SQL', async () => {
      const tx = { $queryRaw: jest.fn(), $executeRaw: jest.fn() };
      const repo = new PurchaseReservationRepository(tx as unknown as ExtendedPrismaClient);
      const source = {
        organizationId: buyer,
        triggerEvent: 'ORDER_COMPLETED',
        sourceReference: orderId,
      } as const;
      for (const caller of [
        context,
        { ...principal, organizationId: supplier },
        { ...principal, roles: [] },
      ]) {
        await expect(runWithContext(caller, () => repo.read(source))).rejects.toThrow(
          'SOURCE_UNCONFIRMED',
        );
        await expect(
          runWithContext(caller, () => repo.insert([source, placedBy, at], event.eventId, [])),
        ).rejects.toThrow('SOURCE_UNCONFIRMED');
      }
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.$executeRaw).not.toHaveBeenCalled();
      const details = [{ ruleId: rule.id, points: 5, periodKey: '2026-03' }];
      tx.$queryRaw.mockResolvedValue(details);
      await expect(runWithContext(principal, () => repo.read(source))).resolves.toEqual(details);
      expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual([buyer, event.eventName, orderId]);
    });

    it('rejects a return or owner failure before any SQL and redacts errors', async () => {
      const { reserve, marketplace, tx } = reservationFixture();
      marketplace.order
        .mockResolvedValueOnce({ ...order, returnClear: false })
        .mockRejectedValueOnce(new Error(payload.totalAmountMinor));
      await expect(reserve()).resolves.toEqual(unconfirmed);
      await expect(reserve()).resolves.toEqual(unavailable);
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });
  });

  function previewFixture(callerService = 'economic-service') {
    const marketplace = {
      order: jest.fn(async (tenant: string, id: string) => {
        const caller = getContext();
        return caller.authType === 'SERVICE' &&
          caller.callerService === 'economic-service' &&
          caller.organizationId === tenant &&
          tenant === buyer &&
          id === orderId
          ? order
          : null;
      }),
    };
    const db = {
      $queryRaw: jest.fn(),
      $executeRaw: jest.fn(),
      reward: { create: jest.fn() },
      rewardSourceEvaluation: { create: jest.fn() },
    };
    const snapshot = {
      ...rule,
      historyId: 1n,
      effectiveAt: at,
      cutoverAt: at,
      evaluated: false,
      used: 0n,
      reservations: 0n,
    };
    function expectReadsOnly(count: number): void {
      expect(db.$queryRaw).toHaveBeenCalledTimes(count);
      for (const [parts] of db.$queryRaw.mock.calls) {
        expect(parts.join(' ')).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE|CALL|TRUNCATE)\b/i);
      }
      expect(db.$executeRaw).not.toHaveBeenCalled();
      expect(db.reward.create).not.toHaveBeenCalled();
      expect(db.rewardSourceEvaluation.create).not.toHaveBeenCalled();
    }
    return {
      marketplace,
      query: db.$queryRaw,
      snapshot,
      expectReadsOnly,
      breakdown: () =>
        previewPurchasePointsBreakdown(
          event,
          { db, marketplace, platformOrganizationId, profile },
          after,
        ),
      preview: (organizationId = buyer, claim = event) =>
        runWithContext(
          createSystemContext({
            organizationId,
            callerService,
            correlationId: event.correlationId,
          }),
          () =>
            previewPurchasePoints(
              claim,
              { db, marketplace, platformOrganizationId, profile },
              after,
            ),
        ),
    };
  }

  describe('internal purchase points breakdown', () => {
    const unmet = { field: 'totalCostMinor', op: 'lte', value: payload.netAmountMinor };

    it('sums only eligible points and explains a mixed snapshot without disclosing money', async () => {
      const { breakdown, marketplace, query, snapshot, expectReadsOnly } = previewFixture();
      query.mockResolvedValueOnce([row]).mockResolvedValueOnce([
        { ...snapshot, id: 'full', organizationId: null },
        { ...snapshot, id: 'partial', reservations: 1n, used: 2n },
        { ...snapshot, id: 'exhausted', used: 20n },
        { ...snapshot, id: 'unmet', condition: unmet, used: 20n },
        { ...snapshot, id: 'foreign', organizationId: supplier },
        { ...snapshot, id: 'monetised', creditPerPointMinor: 1n },
        { ...snapshot, id: 'invalid', condition: { field: 'unknown', op: 'absent' } },
      ]);
      await expect(runWithContext(principal, breakdown)).resolves.toStrictEqual({
        eligible: true,
        eligiblePoints: 18,
        awards: [
          { ruleId: 'full', points: 15, partial: false },
          { ruleId: 'partial', points: 3, partial: true },
        ],
        exclusions: [
          { ruleId: 'exhausted', reason: 'cap_reached' },
          { ruleId: 'unmet', reason: 'condition_unmet' },
        ],
      });
      expect(marketplace.order).toHaveBeenCalledTimes(1);
      expectReadsOnly(2);
    });

    it.each([
      [{ used: 20n }, 'cap_reached'],
      [{ condition: unmet }, 'condition_unmet'],
    ] as const)('explains a verified zero-point result (case %#)', async (patch, reason) => {
      const { breakdown, query, snapshot, expectReadsOnly } = previewFixture();
      query.mockResolvedValueOnce([row]).mockResolvedValueOnce([{ ...snapshot, ...patch }]);
      await expect(runWithContext(principal, breakdown)).resolves.toStrictEqual({
        ...noRule,
        eligiblePoints: 0,
        awards: [],
        exclusions: [{ ruleId: rule.id, reason }],
      });
      expectReadsOnly(2);
    });

    it.each([
      undefined,
      context,
      { ...principal, organizationId: supplier },
      { ...principal, callerService: 'marketplace-service' },
      { ...principal, roles: [] },
    ])('denies access before any reads (case %#)', async (caller) => {
      const { breakdown, marketplace, expectReadsOnly } = previewFixture();
      await expect(caller ? runWithContext(caller, breakdown) : breakdown()).resolves.toStrictEqual(
        unconfirmed,
      );
      expect(marketplace.order).not.toHaveBeenCalled();
      expectReadsOnly(0);
    });

    it('withholds rule details on owner denial, outage and settlement mismatch', async () => {
      const { breakdown, marketplace, query, expectReadsOnly } = previewFixture();
      marketplace.order
        .mockResolvedValueOnce({ ...order, returnClear: false })
        .mockRejectedValueOnce(new Error('private owner response'));
      query.mockResolvedValueOnce([{ ...row, grossAmountMinor: amounts.grossAmountMinor - 1n }]);
      await expect(runWithContext(principal, breakdown)).resolves.toStrictEqual(unconfirmed);
      await expect(runWithContext(principal, breakdown)).resolves.toStrictEqual(unavailable);
      expectReadsOnly(0);
      await expect(runWithContext(principal, breakdown)).resolves.toStrictEqual(unconfirmed);
      expectReadsOnly(1);
    });

    it('never returns partial evidence from an inconsistent snapshot or a replay', async () => {
      const { breakdown, query, snapshot, expectReadsOnly } = previewFixture();
      query
        .mockResolvedValueOnce([row])
        .mockResolvedValueOnce([snapshot, { ...snapshot, condition: unmet }])
        .mockResolvedValueOnce([row])
        .mockResolvedValueOnce([{ ...snapshot, evaluated: true }]);
      await expect(runWithContext(principal, breakdown)).resolves.toStrictEqual(unavailable);
      await expect(runWithContext(principal, breakdown)).resolves.toStrictEqual({
        eligible: false,
        reason: 'ALREADY_EVALUATED',
      });
      expectReadsOnly(4);
    });
  });

  it.each([
    [0n, 15],
    [13n, 7],
    [20n, 0],
  ] as const)('previews with %s points already used and no writes', async (used, points) => {
    const { preview, marketplace, query, snapshot, expectReadsOnly } = previewFixture();
    query.mockResolvedValueOnce([row]).mockResolvedValueOnce([{ ...snapshot, used }]);
    await expect(preview()).resolves.toStrictEqual(
      points
        ? {
            eligible: true,
            source: {
              organizationId: buyer,
              triggerEvent: event.eventName,
              sourceReference: orderId,
            },
            userId: placedBy,
            candidates: [{ ruleId: rule.id, points, periodKey: '2026-03' }],
          }
        : noRule,
    );
    expect(marketplace.order).toHaveBeenCalledWith(buyer, orderId);
    expect(query.mock.calls[0]).toEqual(expect.arrayContaining([buyer, orderId]));
    expect(query.mock.calls[1]).toEqual(expect.arrayContaining([buyer, orderId, placedBy, at]));
    expectReadsOnly(2);
  });

  it.each([
    [1n, 0n, 3],
    [0n, 7n, 3],
    [1n, 2n, 1],
    [1n, 3n, 0],
    [2n ** 60n, 0n, 0],
  ] as const)(
    'previews a cap of 10 with %s reservations and %s granted',
    async (reservations, used, points) => {
      const { preview, query, snapshot, expectReadsOnly } = previewFixture();
      query
        .mockResolvedValueOnce([row])
        .mockResolvedValueOnce([{ ...snapshot, points: 7, periodCap: 10, reservations, used }]);
      await expect(preview()).resolves.toMatchObject(
        points
          ? { eligible: true, candidates: [{ ruleId: rule.id, points, periodKey: '2026-03' }] }
          : noRule,
      );
      expectReadsOnly(2);
    },
  );

  it('refuses another tenant before contacting either owner', async () => {
    const { preview, marketplace, expectReadsOnly } = previewFixture();
    await expect(preview(supplier)).resolves.toStrictEqual(unconfirmed);
    expect(marketplace.order).not.toHaveBeenCalled();
    expectReadsOnly(0);
  });

  it('stops when the owner denies a different service in the same tenant', async () => {
    const { preview, marketplace, expectReadsOnly } = previewFixture('other-service');
    await expect(preview()).resolves.toStrictEqual(unconfirmed);
    expect(marketplace.order).toHaveBeenCalledWith(buyer, orderId);
    expectReadsOnly(0);
  });

  it('stops at the owner on a return or an unavailable response', async () => {
    const { preview, marketplace, expectReadsOnly } = previewFixture();
    marketplace.order
      .mockResolvedValueOnce({ ...order, returnClear: false })
      .mockRejectedValueOnce(new Error('private owner response'));
    await expect(preview()).resolves.toStrictEqual(unconfirmed);
    await expect(preview()).resolves.toStrictEqual(unavailable);
    expectReadsOnly(0);
  });

  it('requires a scoped original posting and excludes quarantined settlements before caps', async () => {
    const { preview, query, expectReadsOnly } = previewFixture();
    query.mockResolvedValueOnce([]);
    await expect(preview()).resolves.toStrictEqual(unconfirmed);
    const sql = query.mock.calls[0]?.[0].join('?');
    expect(sql).toContain('JOIN journal j ON j.id = s.journal_id AND j.organization_id = ?');
    expect(sql).toContain("j.transaction_id = t.id AND j.journal_type = 'SETTLEMENT'");
    expect(sql).toContain('j.posted_at = s.settled_at');
    expect(sql).toContain('reversal.organization_id = ? AND reversal.reverses_id = j.id');
    expect(sql).toMatch(
      /NOT EXISTS\s*\(\s*SELECT 1 FROM settlement_creation_quarantine q\s+WHERE q.transaction_id = t.id\s*\)/i,
    );
    expectReadsOnly(1);
  });

  it('rechecks the posting on replay and refuses missing or unavailable evidence before caps', async () => {
    const { preview, query, marketplace, snapshot, expectReadsOnly } = previewFixture();
    query
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([snapshot])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('private journal failure'));

    await expect(preview()).resolves.toMatchObject({ eligible: true });
    await expect(preview()).resolves.toStrictEqual(unconfirmed);
    await expect(preview()).resolves.toStrictEqual(unavailable);
    expect(marketplace.order).toHaveBeenCalledTimes(3);
    expectReadsOnly(4);
  });

  it('checks the order again under a new event ID and refuses a prior evaluation', async () => {
    const { preview, query, snapshot, marketplace, expectReadsOnly } = previewFixture();
    query.mockResolvedValueOnce([row]).mockResolvedValueOnce([snapshot]);
    await expect(preview()).resolves.toMatchObject({ eligible: true });
    query
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([{ cutoverAt: at, evaluated: true, id: null }]);
    await expect(preview(buyer, { ...event, eventId: 'redelivery' })).resolves.toStrictEqual({
      eligible: false,
      reason: 'ALREADY_EVALUATED',
    });
    expect(marketplace.order).toHaveBeenCalledTimes(2);
    expectReadsOnly(4);
  });

  it('refuses another buyer before querying', async () => {
    const $queryRaw = jest.fn();
    const read = purchaseSettlementReader({ $queryRaw }, platformOrganizationId);
    await expect(runWithContext(context, () => read(supplier, orderId))).resolves.toBeNull();
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it('requires a trusted platform for fees and no commission leg for a free settlement', async () => {
    const zeroFee = {
      ...row,
      netAmountMinor: amounts.grossAmountMinor,
      commissionAmountMinor: 0n,
      legCount: 2n,
      commissionLegs: 0n,
    };
    const $queryRaw = jest
      .fn()
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([{ ...zeroFee, legCount: 3n, commissionLegs: 1n }])
      .mockResolvedValueOnce([zeroFee]);
    const read = purchaseSettlementReader({ $queryRaw }, undefined);
    await runWithContext(context, async () => {
      await expect(read(buyer, orderId)).resolves.toBeNull();
      await expect(read(buyer, orderId)).resolves.toBeNull();
      await expect(read(buyer, orderId)).resolves.toMatchObject({
        netAmountMinor: amounts.grossAmountMinor,
        commissionAmountMinor: 0n,
      });
    });
  });

  it('requires a single matching row and preserves both exact money views', async () => {
    const $queryRaw = jest
      .fn()
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([row, row])
      .mockResolvedValueOnce([]);
    const read = purchaseSettlementReader({ $queryRaw }, platformOrganizationId);
    await runWithContext(context, async () => {
      await expect(read(buyer, orderId)).resolves.toStrictEqual(settlement);
      await expect(read(buyer, orderId)).resolves.toBeNull();
      await expect(read(buyer, orderId)).resolves.toBeNull();
    });
  });

  it('keeps database errors retryable without exposing them or reading caps', async () => {
    const { reader } = fixture();
    const settlement = purchaseSettlementReader(
      {
        $queryRaw: jest.fn().mockRejectedValue(new Error('private')),
      },
      platformOrganizationId,
    );
    await expect(
      runWithContext(context, () =>
        decidePurchasePoints(event, profile, { ...reader, settlement }, after),
      ),
    ).resolves.toStrictEqual(unavailable);
    expect(reader.snapshot).not.toHaveBeenCalled();
  });
});

describe('purchase points preview', () => {
  it('uses the owner subject, historical rules and exact capped points without disclosing money', async () => {
    const { reader, state } = fixture();
    const source = {
      organizationId: buyer,
      triggerEvent: 'ORDER_COMPLETED',
      sourceReference: orderId,
    };
    state.rules.push({
      ...rule,
      id: 'global',
      organizationId: null,
      periodType: null,
      periodCap: null,
    });
    await expect(decidePurchasePoints(event, profile, reader, after)).resolves.toStrictEqual({
      eligible: true,
      source,
      userId: placedBy,
      candidates: [
        { ruleId: rule.id, points: 7, periodKey: '2026-03' },
        { ruleId: 'global', points: 15, periodKey: 'ALL' },
      ],
    });
    expect(reader.order).toHaveBeenCalledWith(buyer, orderId);
    expect(reader.settlement).toHaveBeenCalledWith(buyer, orderId);
    expect(reader.snapshot).toHaveBeenCalledWith(source, placedBy, at);
    expect(state.pointsInPeriod).toHaveBeenCalledWith(rule.id, '2026-03');
  });

  it.each(['parts', 'rewards'])('requires both modules with %s alone', async (module) => {
    const { reader } = fixture();
    await expect(
      decidePurchasePoints(event, { ...profile, modules: [module] }, reader, at),
    ).resolves.toEqual({ eligible: false, reason: 'DISABLED' });
    expect(reader.order).not.toHaveBeenCalled();
  });

  it.each([
    { eventName: 'ORDER_CONFIRMED' },
    { producer: 'other-service' },
    { eventVersion: 2 },
    { aggregateId: 'other' },
    { tenantId: supplier },
    { payload: { ...payload, userId: placedBy } },
    { payload: { ...payload, commissionAmountMinor: '01' } },
    { payload: { ...payload, netAmountMinor: '9007199254740993' } },
  ])('ignores malformed or unrelated claims %# before owner reads', async (patch) => {
    const { reader } = fixture();
    await expect(
      decidePurchasePoints({ ...event, ...patch }, profile, reader, at),
    ).resolves.toEqual(unconfirmed);
    expect(reader.order).not.toHaveBeenCalled();
  });

  it.each([
    { id: 'another' },
    { buyerOrganizationId: supplier },
    { supplierOrganizationId: buyer },
    { status: 'CANCELLED' },
    { cancelledAt: completedAt },
    { openDisputeId: 'disputed' },
    { returnClear: false },
    { returnClear: undefined },
    { placedBy: null },
    { confirmedAt: null },
    { receiptConfirmedAt: after.toISOString() },
    { completedAt: before.toISOString() },
    { totalAmountMinor: '9007199254740992' },
    { economicSettlementId: 'another' },
  ])('refuses inconsistent or superseded owner facts %#', async (patch) => {
    const { reader } = fixture();
    reader.order.mockResolvedValue({ ...order, ...patch });
    await expect(decidePurchasePoints(event, profile, reader, at)).resolves.toEqual(unconfirmed);
    expect(reader.settlement).not.toHaveBeenCalled();
    expect(reader.snapshot).not.toHaveBeenCalled();
  });

  it.each([
    { organizationId: supplier },
    { payerOrganizationId: supplier },
    { payeeOrganizationId: buyer },
    { transactionId: 'other' },
    { grossAmountMinor: 9007199254740992n },
    { reversalClear: false },
    { reversalClear: undefined },
    { transaction: { ...transaction, sourceReference: 'other' } },
    { transaction: { ...transaction, transactionType: 'PROCUREMENT_ORDER' } },
    { transaction: { ...transaction, businessLine: null } },
    { transaction: { ...transaction, organizationId: supplier } },
    ...['REFUNDED', 'REVERSED', 'PARTIALLY_REVERSED', 'DISPUTED', 'CANCELLED'].map((status) => ({
      transaction: { ...transaction, status },
    })),
  ])('requires the matching settled parts obligation and reversal clearance %#', async (patch) => {
    const { reader } = fixture();
    reader.settlement.mockResolvedValue({ ...settlement, ...patch });
    await expect(decidePurchasePoints(event, profile, reader, at)).resolves.toEqual(unconfirmed);
    expect(reader.snapshot).not.toHaveBeenCalled();
  });

  it.each(['order', 'settlement', 'snapshot'] as const)(
    'fails closed on absent or unavailable %s',
    async (key) => {
      const { reader } = fixture();
      reader[key]
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error('private upstream details'));
      await expect(decidePurchasePoints(event, profile, reader, at)).resolves.toEqual(
        key === 'snapshot' ? unavailable : unconfirmed,
      );
      await expect(decidePurchasePoints(event, profile, reader, at)).resolves.toEqual(unavailable);
    },
  );

  it.each([
    { organizationId: supplier },
    { triggerEvent: 'USAGE_RECORDED' },
    { statusHistory: [] },
    { validFrom: after },
    { validTo: at },
    { rewardType: 'CASHBACK' },
    { creditPerPointMinor: 1n },
    { condition: { all: [] } },
    { condition: { field: 'constructor', op: 'present' } },
    { condition: { any: [{ field: 'returnStatus', op: 'absent' }] } },
    { condition: { field: 'totalCostMinor', op: 'lte', value: '9007199254740992' } },
    { periodCap: 13 },
    { periodType: null },
    { points: -1 },
  ])('excludes inapplicable or unsafe rules %#', async (patch) => {
    const { reader, state } = fixture();
    state.rules = [{ ...rule, ...patch }];
    await expect(decidePurchasePoints(event, profile, reader, at)).resolves.toEqual(noRule);
  });

  it('cannot move the purchase across cutover or into the future via envelope time', async () => {
    const { reader, state } = fixture();
    const outside = { eligible: false, reason: 'OUTSIDE_WINDOW' };
    await expect(decidePurchasePoints(event, profile, reader, before)).resolves.toEqual(outside);
    state.cutoverAt = after;
    await expect(decidePurchasePoints(event, profile, reader, after)).resolves.toEqual(outside);
  });

  it('keeps a no-rule evaluation final after configuration changes and re-emission', async () => {
    const { reader, state } = fixture();
    state.rules = [];
    await expect(decidePurchasePoints(event, profile, reader, at)).resolves.toEqual(noRule);
    state.evaluated = true;
    state.rules.push(rule);
    await expect(
      decidePurchasePoints({ ...event, eventId: 'replay' }, profile, reader, after),
    ).resolves.toEqual({ eligible: false, reason: 'ALREADY_EVALUATED' });
    expect(reader.snapshot.mock.calls[0]).toEqual(reader.snapshot.mock.calls[1]);
    expect(state.pointsInPeriod).not.toHaveBeenCalled();
  });

  it('withholds duplicate entitlements and refuses unknown cap usage', async () => {
    const { reader, state } = fixture();
    state.rules.push(rule);
    await expect(decidePurchasePoints(event, profile, reader, at)).resolves.toEqual(unavailable);
    state.rules = [rule];
    state.pointsInPeriod.mockReturnValue(undefined);
    await expect(decidePurchasePoints(event, profile, reader, at)).resolves.toEqual(unavailable);
  });
});
