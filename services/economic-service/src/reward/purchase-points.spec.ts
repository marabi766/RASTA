import { runWithContext } from '@rasta/nest-common';
import { decidePurchasePoints, type PurchasePointsReader } from './purchase-points';
import { purchaseSettlementReader } from './purchase-settlement';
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

describe('purchase settlement reader', () => {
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

  it('refuses another buyer before querying', async () => {
    const $queryRaw = jest.fn();
    const read = purchaseSettlementReader({ $queryRaw });
    await expect(runWithContext(context, () => read(supplier, orderId))).resolves.toBeNull();
    expect($queryRaw).not.toHaveBeenCalled();
  });

  it('requires a single matching row and preserves both exact money views', async () => {
    const $queryRaw = jest
      .fn()
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([row, row])
      .mockResolvedValueOnce([]);
    const read = purchaseSettlementReader({ $queryRaw });
    await runWithContext(context, async () => {
      await expect(read(buyer, orderId)).resolves.toStrictEqual(settlement);
      await expect(read(buyer, orderId)).resolves.toBeNull();
      await expect(read(buyer, orderId)).resolves.toBeNull();
    });
  });

  it('keeps database errors retryable without exposing them or reading caps', async () => {
    const { reader } = fixture();
    const settlement = purchaseSettlementReader({
      $queryRaw: jest.fn().mockRejectedValue(new Error('private')),
    });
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
