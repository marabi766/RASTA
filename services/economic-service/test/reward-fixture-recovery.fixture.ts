import { createSystemContext } from '@rasta/nest-common';
import { RewardFixtureRecovery } from '../src/reward/fixture-recovery';
import { IssuancePostingFixtureStore } from '../src/reward/issuance-posting-simulation';
import { PurchasePostingFixtureStore } from '../src/reward/purchase-posting-simulation';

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
const detail = { ruleId, points, periodKey: '2026-03' };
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
