// Build asset-service, marketplace-service and economic-service from the same checkout first.
// node --test --test-concurrency=1 scripts/province-issuance-flow.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { assertCompensated, economic } from './__tests__/province-purchase-fixtures.mjs';
import {
  interruptedJournal,
  localJournalStore,
  provinceRewardScenario,
} from './__tests__/province-reward-journal.mjs';

const asset = createRequire(new URL('../services/asset-service/package.json', import.meta.url));
const { createInsuranceService } = asset('./dist/insurance/insurance.service.js');
const { OfflineInsuranceIssuance } = asset('./dist/insurance/issuance-evidence.js');
const { Test } = economic('@nestjs/testing');
const { loadProvinceProfile } = economic('@rasta/config');
const { insuranceIssuanceEvidenceSchema } = economic('@rasta/contracts');
const { createSystemContext, getContext, runWithContext } = economic('@rasta/nest-common');
const { LocalIntegrationModule } = economic('./dist/local-integration.module.js');
const { RewardFixtureJournal } = economic('./dist/reward/fixture-journal.js');
const { RewardFixtureRecovery } = economic('./dist/reward/fixture-recovery.js');
const { LocalIssuanceDispatcher } = economic('./dist/reward/issuance-dispatcher.js');
const { IssuancePostingSimulation } = economic('./dist/reward/issuance-posting-simulation.js');
const { PurchasePostingSimulation } = economic('./dist/reward/purchase-posting-simulation.js');

const profile = (...modules) =>
  loadProvinceProfile({
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'issuance-test', modules }),
  });
const env = {
  NODE_ENV: 'test',
  RASTA_PROVINCE_PROFILE: profile('parts', 'insurance', 'rewards'),
};
const organizationId = 'ORG-ALPHA';
const otherTenant = 'ORG-BETA';
const beneficiaryUserId = 'USR-OWNER';
const otherUser = 'USR-OTHER';
const issuanceId = 'test-issuance';
const correlationId = 'test-issuance-flow';
const asOf = new Date('2026-04-02T00:00:00Z');
const system = (tenant = organizationId) =>
  createSystemContext({ organizationId: tenant, callerService: 'economic-service', correlationId });
const producer = (tenant = organizationId) =>
  createSystemContext({ organizationId: tenant, callerService: 'asset-service', correlationId });
const ownerRead = (id = issuanceId, tenant = organizationId) => ({
  authType: 'SERVICE',
  roles: ['SYSTEM'],
  callerService: 'economic-service',
  organizationId: tenant,
  lookup: { organizationId: tenant, issuanceId: id },
});
const user = (tenant = organizationId, userId = beneficiaryUserId) => ({
  requestId: 'request-issuance',
  correlationId,
  startedAt: 0,
  authType: 'USER',
  roles: ['FLEET_MANAGER'],
  platformUserId: true,
  organizationId: tenant,
  organizationIds: [tenant],
  userId,
});

// Synthetic ownership, issuance record and independent confirmation.
const key = { organizationId, issuanceId };
const owner = { organizationId, assetId: 'AST-ALPHA', ownershipGeneration: 3 };
const record = {
  ...owner,
  issuanceId,
  beneficiaryUserId,
  kind: 'NEW_SALE',
  issuedAt: '2026-03-31T23:59:59.000Z',
  revokedAt: null,
};
const issued = insuranceIssuanceEvidenceSchema.parse({
  organizationId,
  issuanceId,
  beneficiaryUserId,
  kind: 'NEW_SALE',
  issuedAt: '2026-03-31T23:59:59.000Z',
  status: 'ISSUED',
  verified: true,
  simulated: false,
  revokedAt: null,
});
const revoked = insuranceIssuanceEvidenceSchema.parse({
  ...issued,
  status: 'REVOKED',
  revokedAt: '2026-04-01T00:00:00.000Z',
});
const active = { owner, record, response: issued };
const cancelled = {
  owner,
  record: { ...record, revokedAt: revoked.revokedAt },
  response: revoked,
};

function insuranceSource(readSnapshot) {
  const adapter = new OfflineInsuranceIssuance(
    {
      async lookup(lookup) {
        if (lookup.organizationId !== organizationId || lookup.issuanceId !== issuanceId)
          return null;
        return readSnapshot();
      },
    },
    () => asOf,
    { NODE_ENV: env.NODE_ENV, profile: env.RASTA_PROVINCE_PROFILE },
  );
  return {
    produce: (caller = producer()) => runWithContext(caller, () => adapter.produceSignal(key)),
    readIssuance: adapter.readIssuance,
  };
}

async function signal(source, status) {
  const result = await source.produce();
  assert.deepEqual(result, { ...key, status });
  assert.ok(Object.isFrozen(result));
  return result;
}

const unconfirmed = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
const rule = {
  organizationId,
  ruleId: 'sample-rule',
  source: 'FIXTURE',
  status: 'ACTIVE',
  kind: 'NEW_SALE',
  validFrom: issued.issuedAt,
  validTo: null,
  points: 50,
  periodType: 'MONTH',
  periodCap: 100,
};
const usage = {
  organizationId,
  beneficiaryUserId,
  ruleId: rule.ruleId,
  periodKey: '2026-03',
  usedPoints: 70,
};

function unusedPurchase() {
  const unexpected = () => assert.fail('Unexpected purchase access');
  return {
    readDelivery: unexpected,
    readFrozen: unexpected,
    readReversal: unexpected,
    resolveSettlement: unexpected,
    reservation: { db: {}, marketplace: {} },
    reversalDb: {},
  };
}

async function rewards(
  t,
  readOwner,
  { restoreIssuances, options = env, createPurchase = unusedPurchase } = {},
) {
  const reads = [];
  const resolved = [];
  const wiring = LocalIntegrationModule.register(options, {
    createPurchase,
    restoreIssuances,
    async readIssuance(tenant, id) {
      const context = getContext();
      reads.push({
        authType: context.authType,
        roles: context.roles,
        callerService: context.callerService,
        organizationId: context.organizationId,
        lookup: { organizationId: tenant, issuanceId: id },
      });
      return readOwner(tenant, id);
    },
    resolveFixture(record) {
      resolved.push(record);
      return { rule, usage };
    },
  });
  const app = await Test.createTestingModule({ imports: [wiring] }).compile();
  let closing;
  const close = () => (closing ??= app.close());
  t.after(close);
  const simulation = app.get(IssuancePostingSimulation);
  const dispatcher = app.get(LocalIssuanceDispatcher);
  return {
    close,
    purchases: app.get(PurchasePostingSimulation),
    recovery: app.get(RewardFixtureRecovery),
    reads,
    resolved,
    deliver: (signal, caller = system()) =>
      runWithContext(caller, () => dispatcher.dispatch(signal, asOf)),
    statement: (caller = user(), id = issuanceId) =>
      runWithContext(caller, () => simulation.myStatement(id)),
    history: (caller = user()) =>
      runWithContext(caller, () =>
        simulation.history({
          organizationId: caller.organizationId,
          beneficiaryUserId: caller.userId,
        }),
      ),
  };
}

test('isolated reward wiring rejects production and incomplete module selections', () => {
  for (const options of [
    { ...env, NODE_ENV: 'production' },
    { ...env, RASTA_PROVINCE_PROFILE: profile('insurance', 'rewards') },
    { ...env, RASTA_PROVINCE_PROFILE: profile('parts', 'rewards') },
    { ...env, RASTA_PROVINCE_PROFILE: profile('parts', 'insurance') },
  ]) {
    assert.throws(() => LocalIntegrationModule.register(options, {}), /Local reward integration/);
  }
});

function assertOwnerAward(flow, compensationPoints = 0) {
  const remainingPoints = 30 + compensationPoints;
  assert.deepEqual(flow.statement(), {
    originalPoints: '30',
    compensationPoints: String(compensationPoints),
    remainingPoints: String(remainingPoints),
  });
  assert.deepEqual(flow.history(), [
    { issuanceId, originalPoints: 30, compensationPoints, remainingPoints },
  ]);
  for (const stranger of [user(otherTenant), user(organizationId, otherUser)]) {
    assert.equal(flow.statement(stranger), null);
    assert.deepEqual(flow.history(stranger), []);
  }
}

test('asset evidence credits only the owner once and compensates the capped grant once', async (t) => {
  let snapshot = active;
  const source = insuranceSource(() => snapshot);
  const issue = await signal(source, 'ISSUED');
  const flow = await rewards(t, source.readIssuance);
  assert.equal(flow.statement(), null);
  assert.deepEqual(await flow.deliver(issue), {
    status: 'SIMULATED',
    addedPoints: 30,
    frozenPoints: 30,
  });
  assert.deepEqual(await flow.deliver(issue), {
    status: 'REPLAY',
    addedPoints: 0,
    frozenPoints: 30,
  });
  assert.deepEqual(flow.reads, [ownerRead(), ownerRead()]);
  assert.deepEqual(flow.resolved, [issued]);
  assertOwnerAward(flow);
  for (const denied of [system(), { ...user(), roles: [] }, { ...user(), platformUserId: false }]) {
    assert.throws(() => flow.statement(denied), { status: 403 });
  }

  // The same lookup key under a different tenant cannot expose the frozen award on replay.
  assert.deepEqual(
    await flow.deliver({ ...issue, organizationId: otherTenant }, system(otherTenant)),
    unconfirmed,
  );
  assert.deepEqual(flow.reads[2], ownerRead(issuanceId, otherTenant));
  assert.deepEqual(flow.history(user(otherTenant)), []);

  // Neither a stale status nor a changed beneficiary can reverse the owner's grant.
  const revoke = await signal(
    insuranceSource(() => cancelled),
    'REVOKED',
  );
  assert.deepEqual(await flow.deliver(revoke), unconfirmed);
  snapshot = {
    ...cancelled,
    record: { ...cancelled.record, beneficiaryUserId: otherUser },
    response: { ...revoked, beneficiaryUserId: otherUser },
  };
  assert.deepEqual(await flow.deliver(revoke), unconfirmed);
  assertOwnerAward(flow);
  snapshot = cancelled;
  assert.deepEqual(await flow.deliver(revoke), { status: 'SIMULATED', addedPoints: -30 });
  assert.deepEqual(await flow.deliver(revoke), { status: 'REPLAY', addedPoints: 0 });
  assert.deepEqual(await flow.deliver(issue), unconfirmed);
  snapshot = active;
  assert.deepEqual(await flow.deliver(issue), unconfirmed);
  assert.deepEqual(flow.reads.slice(3), Array(6).fill(ownerRead()));
  assert.deepEqual(flow.resolved, [issued]);
  assertOwnerAward(flow, -30);
});

test('reopening the journal replays one pending award and preserves one compensation', async (t) => {
  const scope = { organizationId };
  const reopen = localJournalStore(t);
  const source = insuranceSource(() => active);
  const issue = await signal(source, 'ISSUED');
  const batch = { ...scope, purchases: [], issuances: [issue] };

  await runWithContext(system(), async () => {
    const first = await rewards(t, source.readIssuance);
    const initial = reopen();
    // Interrupt between saving the award and acknowledging the delivery.
    const interrupted = interruptedJournal(initial, env);
    assert.equal(interrupted.stage(batch, asOf), true);
    assert.deepEqual(await interrupted.resume(scope, first.recovery), {
      purchases: [],
      issuances: [{ status: 'SIMULATED', addedPoints: 30, frozenPoints: 30 }],
      retry: false,
      acknowledged: false,
    });
    const pending = initial.read(organizationId);
    const saved = initial.readIssuances(organizationId);
    assert.ok(pending);
    assert.ok(saved);
    assert.deepEqual(first.reads, [ownerRead()]);
    assert.deepEqual(first.resolved, [issued]);
    assertOwnerAward(first);
    await first.close();

    let snapshot = active;
    const rebound = insuranceSource(() => snapshot);
    const store = reopen();
    const restoreIssuances = { ...scope, store, asOf };
    const restart = (restore = restoreIssuances, options = env) =>
      rewards(t, rebound.readIssuance, { restoreIssuances: restore, options });
    const rejected = (...args) =>
      assert.rejects(restart(...args), { message: 'Cannot restore local issuance checkpoint' });
    for (const caller of [system(otherTenant), user(), producer(), { ...system(), roles: [] }]) {
      await runWithContext(caller, () => rejected());
    }
    await runWithContext(system(otherTenant), async () => {
      assert.equal(store.readIssuances(otherTenant), null);
      await rejected({ ...restoreIssuances, organizationId: otherTenant });
      // Even a misrouted, otherwise valid checkpoint cannot cross tenants.
      await rejected({
        ...restoreIssuances,
        organizationId: otherTenant,
        store: { ...store, readIssuances: () => saved },
      });
    });
    await rejected(null);
    await rejected({ ...restoreIssuances, asOf: new Date(NaN) });
    await rejected(restoreIssuances, {
      ...env,
      RASTA_PROVINCE_PROFILE: { ...env.RASTA_PROVINCE_PROFILE, provinceId: 'other-province' },
    });
    await rejected({ ...restoreIssuances, asOf: new Date('2026-03-30T00:00:00Z') });
    await rejected({ ...restoreIssuances, store: { ...store, readIssuances: () => 'corrupt' } });
    assert.equal(store.read(organizationId), pending);
    assert.equal(store.readIssuances(organizationId), saved);

    const second = await restart();
    assertOwnerAward(second);
    const journal = new RewardFixtureJournal(store, env);
    assert.deepEqual(await journal.resume(scope, second.recovery), {
      purchases: [],
      issuances: [{ status: 'REPLAY', addedPoints: 0, frozenPoints: 30 }],
      retry: false,
      acknowledged: true,
    });
    assert.equal(store.read(organizationId), null);
    assert.deepEqual(second.reads, [ownerRead()]);
    assertOwnerAward(second);

    snapshot = cancelled;
    const revoke = await signal(rebound, 'REVOKED');
    // The journal only stages initial deliveries. Revoke through the dispatcher,
    // then save the offset while refusing a late copy of the original signal.
    assert.equal(journal.stage({ ...batch, issuances: [revoke] }, asOf), false);
    snapshot = null;
    assert.deepEqual(await second.deliver(revoke), unconfirmed);
    assertOwnerAward(second);
    snapshot = cancelled;
    assert.deepEqual(await second.deliver(revoke), { status: 'SIMULATED', addedPoints: -30 });
    assert.deepEqual(await second.deliver(revoke), { status: 'REPLAY', addedPoints: 0 });
    // A new copy is filtered. Redeliver the original serialized legacy message.
    assert.equal(journal.stage(batch, asOf), false);
    assert.equal(store.create(organizationId, pending), true);
    assert.deepEqual(await journal.resume(scope, second.recovery), {
      purchases: [],
      issuances: [unconfirmed],
      retry: false,
      acknowledged: true,
    });
    assert.deepEqual(second.reads, Array(5).fill(ownerRead()));
    assert.deepEqual(second.resolved, []);
    assertOwnerAward(second, -30);
    await second.close();

    const restored = { ...scope, store: reopen(), asOf };
    assert.equal(restored.store.read(organizationId), null);
    assert.equal(restored.store.readPurchases(organizationId), null);
    await rejected({ ...restored, asOf: new Date(issued.issuedAt) });
    const third = await restart(restored);
    assertOwnerAward(third, -30);
    assert.deepEqual(await third.deliver(revoke), { status: 'REPLAY', addedPoints: 0 });
    snapshot = active;
    assert.deepEqual(await third.deliver(issue), unconfirmed);
    assert.deepEqual(third.reads, [ownerRead(), ownerRead()]);
    assert.deepEqual(third.resolved, []);
    assertOwnerAward(third, -30);
  });
});

function combinedRewards(t, order, source, store) {
  const restore = store && { ...order.tenant, store };
  return rewards(t, source.readIssuance, {
    createPurchase: () => order.createPurchase(restore),
    restoreIssuances: restore && { ...restore, asOf },
  });
}

test('one province restores both postings and compensates each exactly once across restarts', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: asOf.getTime() });
  const order = await provinceRewardScenario(t, env);
  const { tenant, scope, reopen } = order;
  let snapshot = active;
  const source = insuranceSource(() => snapshot);
  const batch = order.batch([await signal(source, 'ISSUED')]);
  const start = (store) =>
    combinedRewards(
      t,
      order,
      insuranceSource(() => snapshot),
      store,
    );
  const request = { ...tenant, purchaseLimit: 1, issuanceLimit: 1 };
  const assertScan = async (journal, flow, purchase, issuance) => {
    assert.deepEqual(await journal.run(tenant, flow.recovery, 1), {
      delivery: null,
      scan: {
        stopReason: 'EXHAUSTED',
        next: null,
        pages: [
          {
            purchases: [{ orderId: scope.orderId, ...purchase }],
            issuances: [{ issuanceId, ...issuance }],
          },
        ],
      },
    });
  };

  await runWithContext(system(), async () => {
    const first = await start();
    const initial = reopen();
    const delivery = new RewardFixtureJournal(initial, env);
    assert.equal(delivery.stage(batch, asOf), true);
    assert.equal(delivery.stage(batch, asOf), false);
    assert.deepEqual(await delivery.resume(tenant, first.recovery), {
      purchases: [{ addedPoints: 5 }],
      issuances: [{ status: 'SIMULATED', addedPoints: 30, frozenPoints: 30 }],
      retry: false,
      acknowledged: true,
    });
    const grants = first.purchases.reversal(scope).postedGrants(scope);
    assert.equal(grants.length, 1);
    assert.equal(first.purchases.statement(scope).netPoints, 5n);
    assertOwnerAward(first);
    assert.deepEqual(first.reads, [ownerRead()]);
    assert.deepEqual(first.resolved, [issued]);
    assert.equal(order.shop.owner.attempts, 1);
    assert.deepEqual(order.shop.reads, [{ organizationId, id: scope.orderId }]);
    assert.equal(order.fixture.commits.length, 1);
    assert.equal(initial.read(organizationId), null);
    assert.equal(delivery.stage(batch, asOf), false);
    assert.equal(delivery.startScan(request, asOf, first.recovery), true);
    await first.close();

    const store = reopen();
    const pending = store.read(organizationId);
    const purchases = store.readPurchases(organizationId);
    const issuances = store.readIssuances(organizationId);
    assert.ok(pending && purchases && issuances);
    await runWithContext(system(otherTenant), async () => {
      assert.equal(store.readPurchases(otherTenant), null);
      assert.equal(store.readIssuances(otherTenant), null);
      await assert.rejects(
        start(store),
        /^Error: Cannot restore local (purchase|issuance) checkpoint$/,
      );
    });
    const journal = new RewardFixtureJournal(store, env);
    // A restart missing either history must leave both histories and the scan untouched.
    const restore = { ...tenant, store };
    for (const purchaseOnly of [true, false]) {
      const partial = await rewards(t, source.readIssuance, {
        createPurchase: () => order.createPurchase(purchaseOnly ? restore : undefined),
        restoreIssuances: purchaseOnly ? undefined : { ...restore, asOf },
      });
      assert.equal(await journal.run(tenant, partial.recovery, 1), null);
      assert.equal(store.read(organizationId), pending);
      assert.equal(store.readPurchases(organizationId), purchases);
      assert.equal(store.readIssuances(organizationId), issuances);
      assert.deepEqual(partial.reads, []);
      await partial.close();
    }
    const second = await start(store);
    assert.deepEqual(second.purchases.reversal(scope).postedGrants(scope), grants);
    assert.equal(second.purchases.statement(scope).netPoints, 5n);
    assertOwnerAward(second);
    assert.deepEqual(second.reads, []);
    assert.equal(order.shop.owner.attempts, 1);
    assert.equal(journal.stage(batch, asOf), false);
    assert.deepEqual(await second.recovery.replayRetained(batch, asOf, env), {
      purchases: [{ addedPoints: 0 }],
      issuances: [{ status: 'REPLAY', addedPoints: 0, frozenPoints: 30 }],
      retry: false,
    });
    assert.deepEqual(second.reads, [ownerRead()]);
    assert.equal(order.shop.owner.attempts, 2);

    order.fixture.recordRefund(await order.readRefund(true), grants);
    snapshot = cancelled;
    await assertScan(
      journal,
      second,
      { status: 'COMPENSATED', compensatedGrants: 1 },
      { status: 'SIMULATED', addedPoints: -30 },
    );
    assertCompensated(second.purchases.statement(scope), grants[0]);
    assertOwnerAward(second, -30);
    assert.deepEqual(second.resolved, []);
    await second.close();

    const restored = reopen();
    assert.equal(restored.read(organizationId), null);
    const third = await start(restored);
    assertCompensated(third.purchases.statement(scope), grants[0]);
    assertOwnerAward(third, -30);
    const finalJournal = new RewardFixtureJournal(restored, env);
    assert.equal(finalJournal.startScan(request, asOf, third.recovery), true);
    await assertScan(
      finalJournal,
      third,
      { status: 'ALREADY_COMPENSATED', compensatedGrants: 0 },
      { status: 'REPLAY', addedPoints: 0 },
    );
    assert.deepEqual(await third.recovery.replayRetained(batch, asOf, env), {
      purchases: [{ addedPoints: 0 }],
      issuances: [unconfirmed],
      retry: false,
    });
    assertCompensated(third.purchases.statement(scope), grants[0]);
    assertOwnerAward(third, -30);
    assert.deepEqual(third.resolved, []);
    assert.equal(order.fixture.commits.length, 1);
    assert.equal(order.fixture.rewardBalance.lifetimeCreditMinor, 0n);
  });
});

for (const [label, evidence] of [
  ['unverified', { ...issued, verified: false }],
  ['foreign tenant', { ...issued, organizationId: otherTenant }],
]) {
  test(`reopened delivery with ${label} evidence leaves no grant`, async (t) => {
    const reopen = localJournalStore(t);
    const scope = { organizationId };
    const issue = await signal(
      insuranceSource(() => active),
      'ISSUED',
    );
    await runWithContext(system(), async () => {
      const first = await rewards(t, () => {
        throw new Error('Owner unavailable');
      });
      const journal = new RewardFixtureJournal(reopen(), env);
      assert.equal(journal.stage({ ...scope, purchases: [], issuances: [issue] }, asOf), true);
      assert.deepEqual(await journal.resume(scope, first.recovery), {
        purchases: [],
        issuances: [{ status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' }],
        retry: true,
        acknowledged: false,
      });
      assert.deepEqual(first.reads, [ownerRead()]);
      assert.deepEqual(first.resolved, []);
      assert.deepEqual(first.history(), []);
      await first.close();

      // Only a delivery survived the outage. Recheck its owner before any award.
      const store = reopen();
      assert.ok(store.read(organizationId));
      assert.equal(store.readIssuances(organizationId), null);
      const second = await rewards(t, () => evidence);
      const resumed = new RewardFixtureJournal(store, env);
      assert.deepEqual(await resumed.resume(scope, second.recovery), {
        purchases: [],
        issuances: [unconfirmed],
        retry: false,
        acknowledged: true,
      });
      assert.deepEqual(second.reads, [ownerRead()]);
      assert.deepEqual(second.resolved, []);
      for (const caller of [user(), user(otherTenant)]) {
        assert.equal(second.statement(caller), null);
        assert.deepEqual(second.history(caller), []);
      }
      await second.close();

      const final = reopen();
      assert.equal(final.read(organizationId), null);
      for (const tenant of [organizationId, otherTenant]) {
        runWithContext(system(tenant), () => assert.equal(final.readIssuances(tenant), null));
      }
    });
  });
}

test('duplicate revocations overtake an in-flight owner read without creating a grant', async (t) => {
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  let snapshot = active;
  const source = insuranceSource(() => {
    if (snapshot === delayed.promise) started.resolve();
    return snapshot;
  });
  const issue = await signal(source, 'ISSUED');
  const flow = await rewards(t, source.readIssuance);
  snapshot = delayed.promise;
  const pending = flow.deliver(issue);
  await started.promise;
  snapshot = cancelled;
  const revoke = await signal(source, 'REVOKED');
  const deliveries = await Promise.all([flow.deliver(revoke), flow.deliver(revoke)]);
  delayed.resolve(active);
  assert.deepEqual(await pending, unconfirmed);
  assert.deepEqual(
    new Set(deliveries),
    new Set([
      { status: 'RETAINED', addedPoints: 0 },
      { status: 'REPLAY', addedPoints: 0 },
    ]),
  );
  assert.deepEqual(flow.reads, Array(3).fill(ownerRead()));
  assert.equal(flow.statement(), null);
  assert.deepEqual(flow.history(), []);
});

test('cross-tenant delivery and payload-supplied beneficiaries or points cannot award', async (t) => {
  const source = insuranceSource(() => active);
  for (const caller of [producer(otherTenant), user(), { ...producer(), roles: [] }, system()]) {
    assert.equal(await source.produce(caller), null);
  }
  const issue = await signal(source, 'ISSUED');
  const revoke = await signal(
    insuranceSource(() => cancelled),
    'REVOKED',
  );
  const flow = await rewards(t, source.readIssuance);
  for (const caller of [
    system(otherTenant),
    user(),
    { ...system(), roles: [] },
    { ...system(), callerService: 'asset-service' },
  ]) {
    assert.deepEqual(await flow.deliver(issue, caller), unconfirmed);
    assert.deepEqual(await flow.deliver(revoke, caller), unconfirmed);
  }
  for (const extra of [{ beneficiaryUserId: otherUser }, { points: 100 }, { priceMinor: '10' }]) {
    assert.equal(await flow.deliver({ ...issue, ...extra }), null);
  }
  assert.deepEqual(flow.reads, []);
  assert.deepEqual(flow.resolved, []);
  assert.deepEqual(flow.history(), []);
  assert.deepEqual(flow.history(user(otherTenant)), []);
  assert.deepEqual(flow.history(user(organizationId, otherUser)), []);
});

test('missing or mismatched asset evidence blocks production and stale delivery', async (t) => {
  let snapshot = active;
  const source = insuranceSource(() => {
    if (snapshot instanceof Error) throw snapshot;
    return snapshot;
  });
  const issue = await signal(source, 'ISSUED');
  const flow = await rewards(t, source.readIssuance);
  const invalid = [
    null,
    { ...active, owner: { ...owner, organizationId: otherTenant } },
    { ...active, owner: { ...owner, ownershipGeneration: owner.ownershipGeneration + 1 } },
    { ...active, record: { ...record, assetId: 'AST-OTHER' } },
    { ...active, record: { ...record, issuanceId: 'another-issuance' } },
    { ...active, response: { ...issued, beneficiaryUserId: otherUser } },
    { ...active, response: { ...issued, organizationId: otherTenant } },
    { ...active, response: { ...issued, verified: false } },
    { ...active, response: { ...issued, simulated: true } },
  ];
  for (snapshot of invalid) {
    assert.equal(await source.produce(), null);
    assert.deepEqual(await flow.deliver(issue), unconfirmed);
  }
  snapshot = new Error('private upstream detail');
  await assert.rejects(source.produce(), { code: 'UPSTREAM_UNAVAILABLE' });
  assert.deepEqual(await flow.deliver(issue), {
    status: 'REFUSED',
    reason: 'UPSTREAM_UNAVAILABLE',
  });
  assert.deepEqual(flow.reads, Array(invalid.length + 1).fill(ownerRead()));
  assert.deepEqual(flow.resolved, []);
  assert.equal(flow.statement(), null);
  assert.deepEqual(flow.history(), []);
});

test('a late insurance reply cannot award or reverse points without a fresh read', async (t) => {
  let lookup = () => active;
  const source = insuranceSource(() => lookup());
  const issue = await signal(source, 'ISSUED');
  const revoke = await signal(
    insuranceSource(() => cancelled),
    'REVOKED',
  );
  const flow = await rewards(t, source.readIssuance);
  t.mock.timers.enable({ apis: ['setTimeout'] });

  async function delayed(event, late) {
    const entered = Promise.withResolvers();
    const response = Promise.withResolvers();
    lookup = () => {
      entered.resolve();
      return response.promise;
    };
    const pending = flow.deliver(event);
    await entered.promise;
    // Advance the owner deadline before the delayed source becomes available.
    t.mock.timers.tick(1001);
    response.resolve(late);
    assert.deepEqual(await pending, { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' });
  }

  await delayed(issue, active);
  assert.deepEqual(flow.resolved, []);
  assert.equal(flow.statement(), null);
  assert.deepEqual(flow.history(), []);

  lookup = () => active;
  assert.deepEqual(await flow.deliver(issue), {
    status: 'SIMULATED',
    addedPoints: 30,
    frozenPoints: 30,
  });
  assert.deepEqual(await flow.deliver(issue), {
    status: 'REPLAY',
    addedPoints: 0,
    frozenPoints: 30,
  });
  assertOwnerAward(flow);

  await delayed(revoke, cancelled);
  assertOwnerAward(flow);
  lookup = () => cancelled;
  assert.deepEqual(await flow.deliver(revoke), { status: 'SIMULATED', addedPoints: -30 });
  assert.deepEqual(await flow.deliver(revoke), { status: 'REPLAY', addedPoints: 0 });
  assert.deepEqual(await flow.deliver(issue), unconfirmed);
  assertOwnerAward(flow, -30);
  assert.deepEqual(flow.resolved, [issued]);
  assert.deepEqual(flow.reads, Array(7).fill(ownerRead()));
});

test('unconfirmed and unavailable owner reads fail closed before rule selection', async (t) => {
  const issue = await signal(
    insuranceSource(() => active),
    'ISSUED',
  );
  const responses = [
    undefined,
    { ...issued, organizationId: otherTenant },
    { ...issued, issuanceId: 'another-issuance' },
    { ...issued, verified: false },
    { ...issued, simulated: true },
    { ...issued, issuedAt: '2026-04-03T00:00:00Z' },
    revoked,
  ];
  let evidence;
  const flow = await rewards(t, () => {
    if (evidence instanceof Error) throw evidence;
    return evidence;
  });
  for (evidence of responses) {
    assert.deepEqual(await flow.deliver(issue), unconfirmed);
  }
  evidence = new Error('private upstream detail');
  assert.deepEqual(await flow.deliver(issue), {
    status: 'REFUSED',
    reason: 'UPSTREAM_UNAVAILABLE',
  });
  assert.equal(flow.reads.length, responses.length + 1);
  assert.deepEqual(flow.resolved, []);
  assert.equal(flow.statement(), null);
  assert.deepEqual(flow.history(), []);
  assert.deepEqual(flow.history(user(otherTenant)), []);
});

// Storage only. Asset-service owns quote selection, ownership binding, submission and status.
function insuranceFor(assetId) {
  let row;
  const matches = (where) =>
    row && Object.entries(where).every(([key, value]) => row[key] === value);
  const client = {
    asset: {
      async findFirst({ where }) {
        assert.equal(where.organizationId, getContext().organizationId);
        if (where.organizationId !== organizationId || where.id !== assetId) return null;
        return {
          organizationId,
          status: 'ACTIVE',
          ownershipGeneration: 0,
          transfers: [],
          policies: [],
        };
      },
    },
    idempotencyKey: {
      async findFirst({ where }) {
        assert.equal(where.organizationId, organizationId);
        return matches(where) ? row : null;
      },
      async createMany({ data }) {
        assert.equal(data.organizationId, organizationId);
        if (row) return { count: 0 };
        row = { ...data, responseStatus: null, responseBody: null };
        return { count: 1 };
      },
      async updateMany({ where, data }) {
        assert.equal(where.organizationId, organizationId);
        if (!matches(where)) return { count: 0 };
        row = { ...row, ...data };
        return { count: 1 };
      },
    },
  };
  return createInsuranceService(
    { client },
    {},
    {
      EXPIRY_WARNING_DAYS: 30,
      RASTA_PROVINCE_PROFILE: env.RASTA_PROVINCE_PROFILE,
    },
  );
}

async function reviewedSale() {
  const assetId = 'AST-A';
  const insurance = insuranceFor(assetId);
  const { window, offers } = await runWithContext(user(), () => insurance.compareQuotes(assetId));
  const selection = { kind: 'REVIEWED', sample: 'sampleA', window, offer: offers.sampleA };
  return (operation, caller = user()) =>
    runWithContext(caller, () =>
      insurance.simulateNewSale(assetId, 'sample-key', selection, operation),
    );
}

test('asset-service simulation and status replay never establish a rewardable issuance', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: asOf.getTime() });
  const sale = await reviewedSale();
  let snapshot = active;
  const source = insuranceSource(() => snapshot);
  const issue = await signal(source, 'ISSUED');
  const flow = await rewards(t, source.readIssuance);
  const status = await sale('NEW_SALE_STATUS');
  assert.deepEqual(status, { status: 'UNVERIFIED' });
  snapshot = { ...active, response: status };
  assert.equal(await source.produce(), null);
  assert.deepEqual(await flow.deliver(issue), unconfirmed);
  const receipt = await sale('NEW_SALE_SIMULATION');
  assert.equal(receipt.status, 'SIMULATED');
  assert.match(receipt.reference, /^SIM-/);
  assert.deepEqual(await sale('NEW_SALE_SIMULATION'), receipt);
  await assert.rejects(sale('NEW_SALE_STATUS', user(otherTenant)), { status: 404 });
  await assert.rejects(sale('NEW_SALE_STATUS', user(organizationId, otherUser)), {
    code: 'IDEMPOTENCY_KEY_REUSED',
  });
  await assert.rejects(sale('NEW_SALE_STATUS', system()), { status: 403 });
  const replay = await sale('NEW_SALE_STATUS');
  assert.deepEqual(replay, receipt);
  snapshot = { ...active, response: replay };
  assert.equal(await source.produce(), null);
  assert.equal(await flow.deliver(receipt), null);
  assert.deepEqual(flow.reads, [ownerRead()]);
  assert.deepEqual(await flow.deliver(issue), unconfirmed);
  assert.deepEqual(await flow.deliver({ ...issue, issuanceId: receipt.reference }), unconfirmed);
  assert.deepEqual(flow.reads, [ownerRead(), ownerRead(), ownerRead(receipt.reference)]);
  assert.deepEqual(flow.resolved, []);
  assert.equal(flow.statement(user(), receipt.reference), null);
  assert.deepEqual(flow.history(), []);
});

test('a mixed delivery grants nothing for a foreign order and a simulated insurance sale', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: asOf.getTime() });
  const order = await provinceRewardScenario(t, env);
  const { tenant, scope, shop, fixture, reopen } = order;
  const sale = await reviewedSale();
  const receipt = await sale('NEW_SALE_SIMULATION');
  assert.equal(receipt.status, 'SIMULATED');
  let snapshot = active;
  const source = insuranceSource(() => snapshot);
  const issue = await signal(source, 'ISSUED');
  const batch = order.batch([issue]);
  // A once-valid signal is only a claim. Recheck both owners at delivery time.
  snapshot = { ...active, response: receipt };
  assert.equal(await source.produce(), null);
  shop.owner.foreignOnly = true;
  const flow = await combinedRewards(t, order, source);
  const store = reopen();
  const journal = new RewardFixtureJournal(store, env);
  for (const caller of [user(), system(otherTenant), producer()]) {
    assert.equal(
      runWithContext(caller, () => journal.stage(batch, asOf)),
      false,
    );
  }
  await runWithContext(system(), async () => {
    assert.equal(
      journal.stage(order.batch([{ ...issue, organizationId: otherTenant }]), asOf),
      false,
    );
    assert.equal(journal.stage(order.batch([receipt]), asOf), false);
    assert.equal(store.read(organizationId), null);
    assert.equal(shop.owner.attempts, 0);
    assert.deepEqual(flow.reads, []);
    assert.equal(journal.stage(batch, asOf), true);
    assert.deepEqual(await journal.resume(tenant, flow.recovery), {
      purchases: [null],
      issuances: [unconfirmed],
      retry: true,
      acknowledged: false,
    });
    assert.deepEqual(shop.reads, [{ organizationId, id: scope.orderId }]);
    assert.equal(shop.responses.at(-1).status, 404);
    assert.deepEqual(flow.reads, [ownerRead()]);
    assert.deepEqual(flow.resolved, []);
    assert.equal(flow.statement(), null);
    assert.deepEqual(flow.history(), []);
    assert.equal(flow.purchases.statement(scope), null);
    assert.equal(fixture.commits.length, 0);
    assert.equal(fixture.grants.length, 0);
    assert.equal(fixture.rewardRecords.length, 0);
    assert.equal(store.readPurchases(organizationId), null);
    assert.equal(store.readIssuances(organizationId), null);
    assert.ok(store.read(organizationId));
    await flow.close();

    // Only the unresolved order may retry, even if the asset owner later confirms issuance.
    snapshot = active;
    const restarted = await combinedRewards(t, order, source);
    const pending = new RewardFixtureJournal(reopen(), env);
    assert.deepEqual(await pending.resume(tenant, restarted.recovery), {
      purchases: [null],
      issuances: [],
      retry: true,
      acknowledged: false,
    });
    assert.equal(shop.owner.attempts, 2);
    assert.equal(shop.responses.at(-1).status, 404);
    assert.deepEqual(restarted.reads, []);
    assert.deepEqual(restarted.history(), []);
    assert.equal(restarted.purchases.statement(scope), null);
    assert.equal(fixture.commits.length, 0);
    assert.equal(fixture.rewardBalance.totalPoints, 0);
    assert.equal(fixture.rewardBalance.lifetimeCreditMinor, 0n);
  });
});
