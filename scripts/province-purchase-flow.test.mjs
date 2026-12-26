// Build marketplace-service and economic-service from the same checkout first.
// node --test --test-concurrency=1 scripts/province-purchase-flow.test.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import {
  amount,
  economic,
  env,
  marketplace,
  profile,
  purchase,
  reservations,
  reversalId,
  ruleId,
  settleHeldOrder,
} from './__tests__/province-purchase-fixtures.mjs';

const { Test } = economic('@nestjs/testing');
const { InternalTokenService, createSystemContext, runWithContext } =
  economic('@rasta/nest-common');
const { LocalIntegrationModule } = economic('./dist/local-integration.module.js');
const { LocalPurchaseDispatcher } = economic('./dist/reward/purchase-dispatcher.js');
const { PurchasePostingSimulation } = economic('./dist/reward/purchase-posting-simulation.js');
const { organizationId, orderId, userId } = purchase;
const signer = () => new InternalTokenService(randomBytes(32).toString('hex'), 'test-issuer', 60);
const system = (tenant) =>
  createSystemContext({
    organizationId: tenant,
    callerService: 'economic-service',
    correlationId: 'test-purchase-flow',
  });

test('isolated purchase wiring requires test, parts, rewards, a signer and explicit transport', () => {
  const adapters = {
    tokens: signer(),
    fetch: () => assert.fail(),
    createPurchase: () => assert.fail(),
  };
  for (const options of [
    { ...env, NODE_ENV: 'production' },
    { ...env, RASTA_PROVINCE_PROFILE: profile('parts') },
    { ...env, RASTA_PROVINCE_PROFILE: profile('rewards') },
  ]) {
    assert.throws(
      () => LocalIntegrationModule.registerPurchase(options, adapters),
      /Local purchase/,
    );
  }
  for (const missing of ['tokens', 'fetch']) {
    assert.throws(
      () => LocalIntegrationModule.registerPurchase(env, { ...adapters, [missing]: undefined }),
      /Local purchase/,
    );
  }
});

test('confirmed parts order settles once, awards only its verified buyer and compensates once', async (t) => {
  const tokens = signer();
  const shop = await marketplace(t, tokens);
  await shop.unsigned();
  assert.equal(await shop.confirm(), 'SETTLING');
  const { result, records, settlement, readRefund } = await settleHeldOrder(
    shop.records.at(-1).payload,
  );
  const matching = records.filter((row) => row.eventName === 'SETTLEMENT_COMPLETED');
  assert.equal(matching.length, 1);
  const [record] = matching;
  assert.equal(record.payload.payload.grossAmountMinor, amount.toString());
  const fixture = reservations(settlement);
  const ref = await Test.createTestingModule({
    imports: [
      LocalIntegrationModule.registerPurchase(env, {
        tokens,
        fetch: shop.fetch,
        createPurchase: fixture.createPurchase,
      }),
    ],
  }).compile();
  t.after(() => ref.close());
  const dispatcher = ref.get(LocalPurchaseDispatcher);
  const simulation = ref.get(PurchasePostingSimulation);
  const scope = { ...purchase, settlementId: settlement.id };
  // Settlement can arrive before the order's completion event.
  await runWithContext(system(organizationId), async () => {
    assert.equal(await dispatcher.dispatch(record), null);
    assert.equal(fixture.commits.length, 0);
    assert.equal(simulation.statement(scope), null);
  });
  assert.equal(await shop.complete(result), 'COMPLETED');
  assert.equal(await shop.complete(result), 'COMPLETED');
  assert.deepEqual(
    shop.history.map((step) => step.toStatus),
    ['CONFIRMED', 'AWAITING_RECEIPT_CONFIRMATION', 'RECEIPT_CONFIRMED', 'SETTLING', 'COMPLETED'],
  );
  assert.deepEqual(
    shop.records.map((record) => record.eventName),
    [
      'ORDER_CONFIRMED',
      'ORDER_FULFILLED',
      'ORDER_RECEIPT_CONFIRMED',
      'ORDER_SETTLEMENT_STARTED',
      'ORDER_COMPLETED',
    ],
  );
  fixture.receiveCompletion(shop.records.at(-1).payload);
  assert.equal(await dispatcher.dispatch(record), null);
  await runWithContext(system('ORG-BETA'), async () => {
    assert.equal(await dispatcher.dispatch(record), null);
  });
  await runWithContext(system(organizationId), async () => {
    assert.equal(await dispatcher.dispatch({ ...record, organizationId: 'ORG-BETA' }), null);
    const inflated = structuredClone(record);
    inflated.payload.payload.grossAmountMinor = (amount + 1n).toString();
    assert.equal(await dispatcher.dispatch(inflated), null);
    assert.equal(shop.owner.attempts, 0);
    shop.owner.mismatch = true;
    assert.equal(await dispatcher.dispatch(record), null);
    assert.equal(shop.responses.at(-1)?.status, 403);
    assert.equal(shop.reads.length, 0);
    shop.owner.mismatch = false;
    shop.owner.foreignOnly = true;
    assert.equal(await dispatcher.dispatch(record), null);
    assert.equal(shop.responses.at(-1)?.status, 404);
    assert.deepEqual(shop.reads, [{ organizationId, id: orderId }]);
    shop.owner.foreignOnly = false;
    shop.owner.available = false;
    assert.equal(await dispatcher.dispatch(record), null);
    assert.equal(shop.owner.attempts, 3);
    assert.equal(fixture.commits.length, 0);
    assert.equal(simulation.statement(scope), null);
    shop.owner.available = true;
    assert.deepEqual(await dispatcher.dispatch(record), { addedPoints: 5 });
    shop.owner.available = false;
    assert.equal(await dispatcher.dispatch(record), null);
    assert.equal(simulation.statement(scope).netPoints, 5n);
    shop.owner.available = true;
    assert.deepEqual(await dispatcher.dispatch(record), { addedPoints: 0 });
    assert.equal(shop.owner.attempts, 6);
    assert.equal(fixture.commits.length, 1);
    const { status, body, cache } = shop.responses.at(-1);
    assert.equal(status, 200);
    assert.equal(cache, 'private, no-store');
    assert.equal(body.placedBy, userId);
    assert.equal(body.totalAmountMinor, amount.toString());
    assert.equal(body.economicSettlementId, settlement.id);
    assert.doesNotMatch(JSON.stringify(body), /private-|USR-RECEIVER/);
    const grants = simulation.reversal(scope).postedGrants(scope);
    assert.equal(grants.length, 1);
    assert.equal(simulation.statement(scope).netPoints, 5n);
    const applied = {
      eventId: 'test-applied',
      eventName: 'SETTLEMENT_REVERSAL_APPLIED',
      eventVersion: 1,
      producer: 'economic-service',
      aggregateType: 'SettlementReversal',
      aggregateId: reversalId,
      tenantId: organizationId,
      correlationId: record.correlationId,
      occurredAt: new Date().toISOString(),
      actor: { type: 'SYSTEM', id: 'economic-service' },
      payload: { reversalId, status: 'APPLIED' },
    };
    // A signal alone cannot reverse the grant.
    await assert.rejects(() => readRefund(false), { code: 'NOT_FOUND' });
    assert.equal(await dispatcher.dispatch(applied), null);
    assert.equal(simulation.statement(scope).netPoints, 5n);
    fixture.recordRefund(await readRefund(true), grants);
    assert.equal(await dispatcher.dispatch({ ...applied, tenantId: 'ORG-BETA' }), null);
    assert.equal(simulation.statement(scope).netPoints, 5n);
    for (const compensatedGrants of [1, 0]) {
      assert.deepEqual(await dispatcher.dispatch(applied), { compensatedGrants });
      assert.deepEqual(fixture.lookups.slice(-3), ['case', 'case', 'grants']);
    }
    assert.deepEqual(await dispatcher.dispatch(record), { addedPoints: 0 });
    const statement = simulation.statement(scope);
    assert.equal(statement.awardedPoints, 5n);
    assert.equal(statement.compensationPoints, -5n);
    assert.equal(statement.netPoints, 0n);
    assert.equal(statement.lines.length, 1);
    assert.equal(statement.lines[0].grantId, grants[0].id);
    assert.equal(statement.lines[0].ruleId, ruleId);
    assert.equal(fixture.commits.length, 1);
  });
});
