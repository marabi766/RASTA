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
const { SourceFactsClient } = economic('./dist/provenance/source-facts.client.js');
const { RewardFixtureJournal } = economic('./dist/reward/fixture-journal.js');
const { RewardFixtureRecovery } = economic('./dist/reward/fixture-recovery.js');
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

function reversalApplied(record) {
  return {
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
}

function assertCompensated(statement, grant) {
  assert.equal(statement.awardedPoints, 5n);
  assert.equal(statement.compensationPoints, -5n);
  assert.equal(statement.netPoints, 0n);
  assert.equal(statement.lines.length, 1);
  assert.equal(statement.lines[0].grantId, grant.id);
  assert.equal(statement.lines[0].ruleId, ruleId);
}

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

async function settleConfirmedOrder(shop) {
  assert.equal(await shop.confirm(), 'SETTLING');
  const { result, records, settlement, readRefund } = await settleHeldOrder(
    shop.records.at(-1).payload,
  );
  const matching = records.filter((row) => row.eventName === 'SETTLEMENT_COMPLETED');
  assert.equal(matching.length, 1);
  const [record] = matching;
  assert.equal(record.payload.payload.grossAmountMinor, amount.toString());
  return { result, record, settlement, readRefund };
}

test('confirmed parts order settles once, awards only its verified buyer and compensates once', async (t) => {
  const tokens = signer();
  const shop = await marketplace(t, tokens);
  await shop.unsigned();
  const { result, record, settlement, readRefund } = await settleConfirmedOrder(shop);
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
    const applied = reversalApplied(record);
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
    assertCompensated(simulation.statement(scope), grants[0]);
    assert.equal(fixture.commits.length, 1);
  });
});

// Only serialized journal records survive the module restart alongside the owner fixtures.
function journalStorage() {
  let pending = null;
  let purchases = null;
  function replace(tenant, expected, next) {
    if (tenant !== organizationId || pending !== expected) return false;
    pending = next;
    return true;
  }
  return {
    read: (tenant) => (tenant === organizationId ? pending : null),
    readPurchases: (tenant) => (tenant === organizationId ? purchases : undefined),
    create: (tenant, next) => replace(tenant, null, next),
    replace,
    remove: (tenant, expected) => replace(tenant, expected, null),
    savePurchases(tenant, delivery, expected, next) {
      if (tenant !== organizationId || !pending || pending !== delivery || purchases !== expected)
        return false;
      purchases = next;
      return true;
    },
  };
}

async function withModule(wiring, verify) {
  const ref = await Test.createTestingModule({ imports: [wiring] }).compile();
  try {
    return await verify(ref);
  } finally {
    await ref.close();
  }
}

test('a journal restart retains one purchase grant and one verified compensation across replays', async (t) => {
  const tokens = signer();
  const shop = await marketplace(t, tokens);
  const { result, record, settlement, readRefund } = await settleConfirmedOrder(shop);
  const fixture = reservations(settlement);
  assert.equal(await shop.complete(result), 'COMPLETED');
  fixture.receiveCompletion(shop.records.at(-1).payload);
  const tenant = { organizationId };
  const scope = { ...purchase, settlementId: settlement.id };
  const batch = { ...tenant, purchases: [record], issuances: [] };
  const store = journalStorage();
  const restore = { ...tenant, store };
  const rewardsEnv = { ...env, RASTA_PROVINCE_PROFILE: profile('parts', 'insurance', 'rewards') };
  const rewards = (restorePurchases) =>
    LocalIntegrationModule.register(rewardsEnv, {
      createPurchase() {
        const readers = fixture.createPurchase();
        return {
          ...readers,
          restorePurchases,
          reservation: {
            ...readers.reservation,
            marketplace: new SourceFactsClient({
              marketplaceBaseUrl: 'http://marketplace.invalid',
              timeoutMs: env.ECONOMIC_SOURCE_REQUEST_TIMEOUT_MS,
              tokens,
              fetch: shop.fetch,
            }),
          },
        };
      },
      readIssuance: () => assert.fail(),
      resolveFixture: () => assert.fail(),
    });
  const standalone = (options, injection = { restorePurchases: restore }) =>
    LocalIntegrationModule.registerPurchase(options, {
      tokens,
      fetch: shop.fetch,
      createPurchase: () => ({ ...fixture.createPurchase(), ...injection }),
    });
  const rejected = (wiring) =>
    assert.rejects(() => withModule(wiring, () => assert.fail()), {
      message: 'Cannot restore local purchase checkpoint',
    });

  await runWithContext(system(organizationId), async () => {
    await rejected(standalone(env));
    const grants = await withModule(rewards(), async (ref) => {
      // Interrupt after persisting the credit, before acknowledging the delivery.
      const journal = new RewardFixtureJournal({ ...store, remove: () => false }, rewardsEnv);
      assert.equal(journal.stage(batch, new Date()), true);
      assert.deepEqual(await journal.resume(tenant, ref.get(RewardFixtureRecovery)), {
        purchases: [{ addedPoints: 5 }],
        issuances: [],
        retry: false,
        acknowledged: false,
      });
      const simulation = ref.get(PurchasePostingSimulation);
      assert.equal(simulation.statement(scope).netPoints, 5n);
      return simulation.reversal(scope).postedGrants(scope);
    });
    assert.equal(grants.length, 1);
    assert.equal(fixture.commits.length, 1);

    const other = {
      ...env,
      RASTA_PROVINCE_PROFILE: { ...env.RASTA_PROVINCE_PROFILE, provinceId: 'other-province' },
    };
    await rejected(standalone(other));
    // Neither replacing options nor mutating a caller-owned profile can rebind a registered module.
    const registered = standalone(other);
    other.RASTA_PROVINCE_PROFILE.provinceId = env.RASTA_PROVINCE_PROFILE.provinceId;
    other.RASTA_PROVINCE_PROFILE = env.RASTA_PROVINCE_PROFILE;
    await rejected(registered);
    await rejected(standalone(env, { store }));
    await rejected(rewards({ ...tenant, store: { ...store, readPurchases: () => 'corrupt' } }));
    await runWithContext(system('ORG-BETA'), () => rejected(rewards(restore)));
    assert.equal(shop.owner.attempts, 1);

    const applied = reversalApplied(record);
    await withModule(rewards(restore), async (ref) => {
      const simulation = ref.get(PurchasePostingSimulation);
      assert.deepEqual(simulation.reversal(scope).postedGrants(scope), grants);
      const journal = new RewardFixtureJournal(store, rewardsEnv);
      const recovery = ref.get(RewardFixtureRecovery);
      const replay = {
        purchases: [{ addedPoints: 0 }],
        issuances: [],
        retry: false,
        acknowledged: true,
      };
      assert.deepEqual(await journal.resume(tenant, recovery), replay);
      assert.equal(shop.owner.attempts, 2);
      assert.equal(store.read(organizationId), null);
      const dispatcher = new LocalPurchaseDispatcher(simulation, rewardsEnv);
      assert.equal(await dispatcher.dispatch(applied), null);
      assert.equal(simulation.statement(scope).netPoints, 5n);
      fixture.recordRefund(await readRefund(true), grants);
      assert.deepEqual(await dispatcher.dispatch(applied), { compensatedGrants: 1 });
      assert.deepEqual(await dispatcher.dispatch(applied), { compensatedGrants: 0 });
      assertCompensated(simulation.statement(scope), grants[0]);
      // Persist the offset while acknowledging a duplicate settlement delivery.
      assert.equal(journal.stage(batch, new Date()), true);
      assert.deepEqual(await journal.resume(tenant, recovery), replay);
    });

    await withModule(standalone(env), async (ref) => {
      const simulation = ref.get(PurchasePostingSimulation);
      assertCompensated(simulation.statement(scope), grants[0]);
      const dispatcher = ref.get(LocalPurchaseDispatcher);
      assert.deepEqual(await dispatcher.dispatch(applied), { compensatedGrants: 0 });
      assert.deepEqual(await dispatcher.dispatch(record), { addedPoints: 0 });
      assertCompensated(simulation.statement(scope), grants[0]);
      assert.equal(fixture.commits.length, 1);
    });
  });
});
