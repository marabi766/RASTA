import { createSystemContext, envelopeHeaders, runWithContext } from '@rasta/nest-common';
import type { z } from 'zod';
import { ECONOMIC_TOPIC, SERVICE_NAME } from '../src/config/env';
import type { RewardFixtureJournal } from '../src/reward/fixture-journal';
import type { PurchaseFixture } from '../src/reward/purchase-dispatcher';
import { RewardFixtureRecovery, type stagedSignals } from '../src/reward/fixture-recovery';
import {
  type IssuanceHistoryEntry,
  IssuancePostingFixtureStore,
  IssuancePostingSimulation,
} from '../src/reward/issuance-posting-simulation';
import {
  type PersonalPurchaseHistory,
  PurchasePostingFixtureStore,
  PurchasePostingSimulation,
} from '../src/reward/purchase-posting-simulation';

export const organizationId = 'ORG-TEST-BUYER';
export const userId = 'USR-TEST-BUYER';
export const system = createSystemContext({
  organizationId,
  callerService: 'economic-service',
  correlationId: 'test-fixture-recovery',
});
export const start = { organizationId, purchaseLimit: 1, issuanceLimit: 1 };
export const asOf = new Date('2026-04-02T00:00:00Z');
export const fixtureEnv = {
  NODE_ENV: 'test',
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['parts', 'insurance', 'rewards'] },
} as const;
const issuedAt = '2026-03-31T23:59:59Z';
const ruleId = 'RWR_00000000000000000000000001';
export const points = 5;
export const detail = { ruleId, points, periodKey: '2026-03' };
export const backlog = ['1', '2', '3'].map((digit) => {
  const suffix = digit.repeat(26);
  const orderId = 'ORD_' + suffix;
  const settlementId = 'STL_' + suffix;
  const purchase = { organizationId, userId, orderId, settlementId };
  const award = { organizationId, beneficiaryUserId: userId, issuanceId: 'test-' + digit };
  return { purchase, award, reversalId: 'SRV_' + suffix };
});

export const rows = backlog.slice(0, 2);

export async function setup(batch = rows): Promise<{
  recovery: RewardFixtureRecovery;
  query: jest.Mock;
  readIssuance: jest.Mock;
  purchases: PurchasePostingFixtureStore;
  issuances: IssuancePostingFixtureStore;
}> {
  const query = jest.fn();
  const purchases = new PurchasePostingFixtureStore({ $queryRaw: query });
  const readIssuance = jest.fn();
  const issuances = new IssuancePostingFixtureStore({
    profile: { provinceId: 'test', modules: ['insurance', 'rewards'] },
    readIssuance,
  });
  const recovery = new RewardFixtureRecovery(purchases, issuances);
  const issued = { kind: 'NEW_SALE', issuedAt, verified: true, simulated: false };
  for (const { purchase, award } of batch) {
    const { settlementId, ...scope } = purchase;
    const source = {
      organizationId,
      triggerEvent: 'ORDER_COMPLETED',
      sourceReference: scope.orderId,
    };
    expect(
      purchases.record(
        scope,
        {
          settlementId,
          decision: { eligible: true, source, userId, candidates: [detail] },
          evaluation: {
            ...source,
            origin: 'EVENT',
            outcome: 'EVALUATED',
            subjectUserId: userId,
            ruleIds: [ruleId],
          },
          details: [detail],
        },
        (key) => ({ ...key, status: 'SETTLED', cases: [], fullyReversed: false }),
      ),
    ).toBe(points);

    readIssuance.mockResolvedValueOnce({ ...issued, ...award, status: 'ISSUED', revokedAt: null });
    const rule = {
      organizationId,
      ruleId,
      source: 'FIXTURE',
      status: 'ACTIVE',
      kind: issued.kind,
      validFrom: issuedAt,
      validTo: null,
      points,
      periodType: 'MONTH',
      periodCap: points * batch.length,
    };
    const usage = {
      organizationId,
      beneficiaryUserId: userId,
      ruleId,
      periodKey: detail.periodKey,
      usedPoints: 0,
    };
    expect(await issuances.simulate(award, { rule, usage }, asOf)).toMatchObject({
      status: 'SIMULATED',
      addedPoints: points,
    });
  }

  readIssuance.mockClear().mockImplementation(async (tenant: string, issuanceId: string) => ({
    ...issued,
    organizationId: tenant,
    beneficiaryUserId: userId,
    issuanceId,
    status: 'REVOKED',
    revokedAt: '2026-04-01T00:00:00Z',
  }));
  query.mockImplementation(async (sql: TemplateStringsArray, { values }: { values: unknown[] }) => {
    if (!values.includes(organizationId)) return [];
    for (const { purchase, reversalId } of batch) {
      const { orderId, settlementId } = purchase;
      if (values.includes(reversalId))
        return [{ reversalId, orderId, settlementId, status: 'APPLIED' }];
      if (!values.includes(orderId) || !values.includes(settlementId)) continue;
      if (!sql.join('').includes('jsonb_agg')) return [{ reversalId, grossMinor: 100n }];
      const grants = purchases.reversal(purchase)?.postedGrants(purchase);
      return [
        {
          status: 'REVERSED',
          cases: ['APPLIED'],
          fullyReversed: true,
          grants: grants?.map((grant) => ({ ...grant, userId })),
          evaluation: { userId, rules: [{ ruleId, reservedPoints: points }] },
        },
      ];
    }
    return [];
  });
  return { recovery, query, readIssuance, purchases, issuances };
}

const settledAt = '2026-03-31T23:59:59.000Z';
type Batch = z.infer<typeof stagedSignals>;
type RetainedRecord = Batch['purchases'][number];

export function retainedRecord({
  orderId,
  settlementId,
}: (typeof rows)[number]['purchase']): RetainedRecord {
  const journalId = orderId.replace('ORD_', 'JRN_');
  const transactionId = orderId.replace('ORD_', 'TXN_');
  const event = {
    eventId: orderId.slice(4),
    eventName: 'SETTLEMENT_COMPLETED',
    eventVersion: 1,
    producer: SERVICE_NAME,
    producerVersion: '1.0.0',
    aggregateType: 'Settlement',
    aggregateId: settlementId,
    tenantId: organizationId,
    correlationId: system.correlationId,
    occurredAt: settledAt,
    streamKey: transactionId,
    streamSeq: 1,
    payload: {
      organizationId,
      settlementId,
      transactionId,
      journalId,
      settledAt,
      payerOrganizationId: organizationId,
      payeeOrganizationId: 'ORG-TEST-SUPPLIER',
      grossAmountMinor: '100',
      commissionAmountMinor: '1',
      netAmountMinor: '99',
      currency: 'IRR',
    },
  } satisfies RetainedRecord['payload'];
  return {
    id: event.eventId,
    aggregateType: event.aggregateType,
    aggregateId: settlementId,
    eventName: event.eventName,
    eventVersion: event.eventVersion,
    topic: ECONOMIC_TOPIC,
    partitionKey: event.streamKey,
    payload: event,
    headers: envelopeHeaders(event),
    organizationId,
    correlationId: event.correlationId,
    createdAt: new Date(settledAt),
    streamSeq: 1,
  };
}

export const owner = {
  ...system,
  authType: 'USER' as const,
  platformUserId: true,
  roles: ['DRIVER'],
  userId,
};

interface MissedAwardsFixture {
  batch: Batch;
  recovery: RewardFixtureRecovery;
  purchaseFixture: PurchaseFixture;
  readonly purchases: PurchasePostingSimulation;
  reopenPurchases(
    source: RewardFixtureJournal | PurchasePostingFixtureStore,
  ): PurchasePostingFixtureStore;
  detail: typeof detail;
  issuanceStore: IssuancePostingFixtureStore;
  issuances: IssuancePostingSimulation;
  resolveSettlement: jest.Mock;
  resolveFixture: NonNullable<ConstructorParameters<typeof IssuancePostingFixtureStore>[1]>;
  readIssuance: jest.Mock;
  interruptSecondIssuance(): void;
  query: jest.Mock;
  db: { $queryRaw: jest.Mock; $executeRaw: jest.Mock };
  histories(reader?: typeof owner): {
    orders: PersonalPurchaseHistory['items'];
    awards: readonly IssuanceHistoryEntry[] | undefined;
  };
}

// Start with empty stores. Each source first confirms the missed award, then
// exposes a later applied reversal or revocation to the compensation reader.
export function missedAwards(
  partial = new Set<string>(),
  sources = rows,
  interrupted?: Pick<
    NonNullable<ReturnType<PurchasePostingFixtureStore['checkpoint']>>,
    'details' | 'grants'
  >,
  issuanceOpening = 0,
): MissedAwardsFixture {
  const purchaseDetails = interrupted?.details ?? [{ ...detail }];
  const batch: Batch = {
    ...start,
    purchases: sources.map(({ purchase }) => retainedRecord(purchase)),
    issuances: sources.map(({ award }) => ({
      organizationId,
      issuanceId: award.issuanceId,
      status: 'ISSUED',
    })),
  };
  const query = jest.fn();
  const db = { $queryRaw: query, $executeRaw: jest.fn() };
  const reversed = new Set<string>();
  const splitOrders = new Set(partial);
  function reversalState(orderId: string) {
    const fullyReversed = !partial.has(orderId);
    return {
      status: fullyReversed ? 'REVERSED' : 'PARTIALLY_REVERSED',
      cases: ['APPLIED'],
      fullyReversed,
    } as const;
  }
  const resolveSettlement = jest.fn(async (tenantId: string, id: string) => {
    const order = sources.find(
      ({ purchase }) => purchase.organizationId === tenantId && purchase.settlementId === id,
    )?.purchase;
    return order ? { ...order, journalId: order.orderId.replace('ORD_', 'JRN_'), settledAt } : null;
  });
  type PurchaseInputs = ConstructorParameters<typeof PurchasePostingSimulation>;
  const purchaseReaders: [PurchaseInputs[0], PurchaseInputs[1]] = [
    async ({ orderId }) => {
      const row = sources.find(({ purchase }) => purchase.orderId === orderId);
      if (!row) return null;
      const source = {
        organizationId,
        triggerEvent: 'ORDER_COMPLETED',
        sourceReference: orderId,
      } as const;
      return {
        settlementId: row.purchase.settlementId,
        decision: { eligible: true, source, userId, candidates: purchaseDetails },
        evaluation: {
          ...source,
          origin: 'EVENT',
          outcome: 'EVALUATED',
          subjectUserId: userId,
          ruleIds: purchaseDetails.map((rule) => rule.ruleId),
        },
        details: purchaseDetails,
      };
    },
    (purchase) =>
      reversed.has(purchase.orderId)
        ? { ...purchase, ...reversalState(purchase.orderId) }
        : { ...purchase, status: 'SETTLED', cases: [], fullyReversed: false },
  ];
  let purchases = new PurchasePostingSimulation(...purchaseReaders, db, resolveSettlement);
  const issued = { kind: 'NEW_SALE', issuedAt: settledAt, verified: true, simulated: false };
  const readIssuance = jest.fn();
  const resolveFixture: NonNullable<
    ConstructorParameters<typeof IssuancePostingFixtureStore>[1]
  > = () => ({
    rule: {
      organizationId,
      ruleId,
      source: 'FIXTURE',
      status: 'ACTIVE',
      kind: issued.kind,
      validFrom: settledAt,
      validTo: null,
      points,
      periodType: 'MONTH',
      periodCap: points * sources.length,
    },
    usage: {
      organizationId,
      beneficiaryUserId: userId,
      ruleId,
      periodKey: detail.periodKey,
      usedPoints: issuanceOpening,
    },
  });
  const issuanceStore = new IssuancePostingFixtureStore(
    { profile: fixtureEnv.RASTA_PROVINCE_PROFILE, readIssuance },
    resolveFixture,
  );
  const issuances = new IssuancePostingSimulation(issuanceStore);
  const recovery = new RewardFixtureRecovery(purchases, issuances);
  const confirmed = new Set<string>();
  readIssuance.mockImplementation(async (tenantId: string, issuanceId: string) => {
    const award = sources.find(
      ({ award }) => award.organizationId === tenantId && award.issuanceId === issuanceId,
    )?.award;
    if (!award) return null;
    if (confirmed.has(issuanceId))
      return { ...issued, ...award, status: 'REVOKED', revokedAt: '2026-04-01T00:00:00Z' };
    confirmed.add(issuanceId);
    return { ...issued, ...award, status: 'ISSUED', revokedAt: null };
  });
  query.mockImplementation(async (sql: TemplateStringsArray, { values }: { values: unknown[] }) => {
    if (!values.includes(organizationId)) return [];
    for (const { purchase, reversalId } of sources) {
      const { orderId, settlementId } = purchase;
      if (values.includes(reversalId))
        return [{ reversalId, orderId, settlementId, status: 'APPLIED' }];
      if (!values.includes(orderId) || !values.includes(settlementId)) continue;
      reversed.add(orderId);
      // Discovery reads one applied sibling. Only the aggregate can confirm
      // that the remaining amount of a split refund has also been applied.
      if (!sql.join('').includes('jsonb_agg'))
        return [{ reversalId, grossMinor: splitOrders.has(orderId) ? 40n : 100n }];
      const grants = interrupted?.grants ?? purchases.reversal(purchase)?.postedGrants(purchase);
      return [
        {
          ...reversalState(orderId),
          grants: grants?.map((grant) => ({ ...grant, userId })),
          evaluation: {
            userId,
            rules: purchaseDetails.map(({ ruleId, points }) => ({
              ruleId,
              reservedPoints: points,
            })),
          },
        },
      ];
    }
    return [];
  });
  function histories(reader = owner) {
    return runWithContext(reader, () => ({
      orders: purchases.myHistory({}).items,
      awards: issuances.historyPage(
        { organizationId: reader.organizationId, beneficiaryUserId: reader.userId },
        {},
      )?.history,
    }));
  }
  return {
    batch,
    recovery,
    purchaseFixture: {
      readFixture: purchaseReaders[0],
      readReversal: purchaseReaders[1],
      reversalDb: db,
      async resolveSettlement(tenantId, id) {
        const source = await resolveSettlement(tenantId, id);
        return source && { ...source, claim: retainedRecord(source).payload.payload };
      },
    },
    get purchases() {
      return purchases;
    },
    reopenPurchases(source: RewardFixtureJournal | PurchasePostingFixtureStore) {
      const store =
        source instanceof PurchasePostingFixtureStore
          ? source
          : source.restorePurchases({ organizationId }, db);
      if (!store) throw new Error('Missing completed purchases');
      purchases = new PurchasePostingSimulation(...purchaseReaders, store, resolveSettlement);
      return store;
    },
    detail: purchaseDetails[0],
    issuanceStore,
    issuances,
    resolveSettlement,
    resolveFixture,
    readIssuance,
    interruptSecondIssuance(): void {
      const read = readIssuance.getMockImplementation();
      if (!read) throw new Error('Missing issuance reader');
      readIssuance.mockImplementationOnce(read).mockRejectedValueOnce(new Error('private outage'));
    },
    query,
    db,
    histories,
  };
}
