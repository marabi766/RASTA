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
  supplier,
} from './__tests__/province-purchase-fixtures.mjs';
import { interruptedJournal, localJournalStore } from './__tests__/province-reward-journal.mjs';
import { purchaseFunding } from './__tests__/province-purchase-payment.mjs';

const { Test } = economic('@nestjs/testing');
const { InternalTokenService, createSystemContext, runWithContext } =
  economic('@rasta/nest-common');
const { LocalIntegrationModule } = economic('./dist/local-integration.module.js');
const { SourceFactsClient } = economic('./dist/provenance/source-facts.client.js');
const { RewardFixtureJournal } = economic('./dist/reward/fixture-journal.js');
const { RewardFixtureRecovery } = economic('./dist/reward/fixture-recovery.js');
const { LocalPurchaseDispatcher } = economic('./dist/reward/purchase-dispatcher.js');
const { PurchasePostingFixtureStore, PurchasePostingSimulation } = economic(
  './dist/reward/purchase-posting-simulation.js',
);
const { PurchaseRewardConsumer } = economic('./dist/consumers/purchase-reward.consumer.js');
const { RewardService } = economic('./dist/reward/reward.service.js');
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

async function settleConfirmedOrder(shop, funding) {
  assert.equal(await shop.confirm(), 'SETTLING');
  const { result, records, settlement, readRefund } = await settleHeldOrder(
    shop.records.at(-1).payload,
    funding,
  );
  const matching = records.filter((row) => row.eventName === 'SETTLEMENT_COMPLETED');
  assert.equal(matching.length, 1);
  const [record] = matching;
  assert.equal(record.payload.payload.grossAmountMinor, amount.toString());
  return { result, record, settlement, readRefund };
}

const buyer = {
  authType: 'USER',
  organizationId,
  userId,
  platformUserId: true,
  roles: ['ORGANIZATION_ADMIN'],
  issuer: 'https://test.invalid',
  subject: 'test-buyer',
  correlationId: 'test-purchase-flow',
};

function assertOwnerStatements(service, expected) {
  runWithContext(buyer, () => {
    assert.deepEqual(service.myPurchaseStatement(orderId), expected);
    assert.deepEqual(service.myPurchaseHistory({}), { items: [{ orderId, ...expected }] });
  });
  for (const other of [{ organizationId: 'ORG-BETA' }, { userId: 'USR-OTHER' }]) {
    runWithContext({ ...buyer, ...other }, () => {
      assert.equal(service.myPurchaseStatement(orderId), null);
      assert.deepEqual(service.myPurchaseHistory({}), { items: [] });
    });
  }
  runWithContext({ ...buyer, roles: ['PROCUREMENT_USER'] }, () => {
    assert.throws(() => service.myPurchaseStatement(orderId), { code: 'INSUFFICIENT_ROLE' });
    assert.throws(() => service.myPurchaseHistory({}), { code: 'INSUFFICIENT_ROLE' });
  });
}

const unresolved = (error) =>
  error.code === 'BUSINESS_RULE_VIOLATION' && error.details[0].code === 'TOP_UP_UNRESOLVED';

async function purchaseFlow(t) {
  const secret = randomBytes(32).toString('hex');
  const tokens = new InternalTokenService(secret, 'test-issuer', 60);
  const shop = await marketplace(t, tokens, { pending: true });
  t.mock.method(globalThis, 'fetch', shop.fetch);
  const funding = purchaseFunding();
  const options = {
    ...env,
    INTERNAL_TOKEN_SECRET: secret,
    INTERNAL_TOKEN_ISSUER: 'test-issuer',
    INTERNAL_TOKEN_TTL_SECONDS: 60,
    MARKETPLACE_SERVICE_URL: 'http://marketplace.invalid',
    ECONOMIC_PURCHASE_REWARD_MODE: 'POINTS',
  };
  let fixture;
  const db = {
    transaction: (work) => {
      // The untrusted premature claim can read its owner. No settlement exists yet.
      return fixture
        ? fixture.createPurchase().reservation.db.transaction(work)
        : work(Object.freeze({}));
    },
  };
  const rewards = (simulation) =>
    new RewardService(db, funding.ledger, funding.wallets, options, undefined, simulation);
  const consumer = new PurchaseRewardConsumer(() => ({}), rewards());
  return {
    shop,
    funding,
    rewards,
    consumer,
    useSettlement(settlement) {
      fixture = reservations(settlement);
      return fixture;
    },
  };
}

async function assertUnfunded({ funding, consumer, shop }, reason) {
  await runWithContext(buyer, async () => {
    const intent = await funding.intent();
    assert.equal(intent.status, 'AUTHORIZED');
    assert.equal(intent.failureReason, reason);
    await assert.rejects(funding.topUp, unresolved);
    await assert.rejects(funding.placeHold, { code: 'INSUFFICIENT_BALANCE' });
    assert.equal(funding.payer.ledgerBalanceMinor, 0n);
    assert.equal(funding.payer.availableBalanceMinor, 0n);
    assert.equal(funding.journals.length, 0);
    assert.equal(funding.entries.length, 0);
    assert.equal(funding.hold, undefined);
    assert.equal(funding.obligation, undefined);
  });
  assert.deepEqual(
    funding.records.map(({ eventName }) => eventName),
    reason === null
      ? ['PAYMENT_AUTHORIZED']
      : ['PAYMENT_AUTHORIZED', 'PAYMENT_CAPTURE_UNRECONCILED'],
  );
  for (const { payload } of funding.records) {
    assert.equal(payload.tenantId, organizationId);
    assert.equal(await consumer.handle(payload), 'SKIPPED');
  }
  assert.equal(shop.records.length, 0);
  const premature = {
    ...funding.records[0].payload,
    eventName: 'ORDER_COMPLETED',
    producer: 'marketplace-service',
    aggregateType: 'Order',
    aggregateId: orderId,
    payload: {
      orderId,
      buyerOrganizationId: organizationId,
      supplierOrganizationId: supplier,
      totalAmountMinor: amount.toString(),
      commissionAmountMinor: '1',
      netAmountMinor: (amount - 1n).toString(),
      currency: 'IRR',
      settlementId: 'STL_00000000000000000000000001',
      completedAt: new Date().toISOString(),
    },
  };
  await assert.rejects(consumer.handle(premature), { message: 'Unverified purchase' });
  assert.equal(shop.responses.length, 1);
  // Pending orders are never disclosed by the completed purchase endpoint.
  assert.equal(shop.responses[0].status, 404);
}

test('a lost capture reply cannot fund a hold or start a purchase reward', async (t) => {
  const flow = await purchaseFlow(t);
  const { funding } = flow;
  const capture = funding.provider.capture.bind(funding.provider);
  const lost = t.mock.method(funding.provider, 'capture', async (request) => {
    const reply = await capture(request);
    assert.equal(reply.outcome, 'CAPTURED');
    throw new Error('test capture reply lost');
  });
  await assert.rejects(() => runWithContext(buyer, funding.topUp), {
    message: 'test capture reply lost',
  });
  await assertUnfunded(flow, null);
  assert.equal(lost.mock.callCount(), 1);
});

async function reconcileAndHold(flow) {
  const { funding, shop, consumer } = flow;
  await assert.rejects(() => runWithContext(buyer, funding.topUp), unresolved);
  await assertUnfunded(flow, 'CAPTURED_REFUND_UNKNOWN');
  assert.equal(await runWithContext(system('ORG-BETA'), funding.reconcile), 'lost_lease');
  assert.equal(
    await runWithContext(system(organizationId), funding.reconcile),
    'resolved_uncredited',
  );
  assert.equal(await runWithContext(system(organizationId), funding.reconcile), 'lost_lease');
  assert.deepEqual(funding.outcomes, ['DECLINED']);
  assert.deepEqual(funding.resolutions, ['UNCREDITED_DECLINED']);
  await runWithContext(buyer, async () => {
    assert.equal((await funding.intent()).failureReason, 'CAPTURED_NOT_CREDITED');
    assert.equal(funding.payer.availableBalanceMinor, 0n);
    const paid = await funding.topUp();
    assert.equal(paid.status, 'CAPTURED');
    assert.equal(paid.simulated, true);
    assert.equal(paid.amountMinor, amount);
    assert.deepEqual(await funding.topUp(), paid);
    assert.equal(funding.payer.availableBalanceMinor, amount);
    const held = await funding.placeHold();
    assert.equal(held.id, funding.hold.reference);
    assert.equal(held.status, 'HELD');
    assert.equal(held.heldProven, true);
    assert.equal(funding.payer.availableBalanceMinor, 0n);
    assert.equal(funding.payer.pendingBalanceMinor, amount);
  });
  const event = (name) => {
    const records = funding.records.filter(({ eventName }) => eventName === name);
    assert.equal(records.length, 1, name);
    const { payload } = records[0];
    assert.equal(payload.tenantId, organizationId);
    return payload;
  };
  const completed = event('PAYMENT_COMPLETED');
  assert.equal(completed.aggregateId, event('PAYMENT_AUTHORIZED').aggregateId);
  assert.equal(await consumer.handle(completed), 'SKIPPED');
  const held = event('FUNDS_HELD');
  assert.equal(held.aggregateId, funding.hold.id);
  assert.equal(held.payload.transactionId, funding.obligation.id);
  const created = event('TRANSACTION_STATUS_CHANGED');
  assert.equal(created.aggregateId, funding.obligation.id);
  assert.equal(created.payload.toStatus, 'HELD');
  assert.equal(await shop.recordHold(funding.hold), 'FUNDS_HELD');
  assert.equal(shop.records.at(-1).eventName, 'ORDER_FUNDS_HELD');
}

async function grantOnce(
  { shop, funding, consumer, useSettlement },
  { record, result, settlement },
) {
  assert.deepEqual(
    funding.journals.map(({ journalType }) => journalType),
    ['WALLET_TOP_UP', 'FUNDS_HELD', 'SETTLEMENT'],
  );
  for (const { id } of funding.journals) {
    const lines = funding.entries.filter(({ journalId }) => journalId === id);
    assert.ok(lines.length >= 2);
    assert.equal(
      lines.reduce(
        (sum, line) => sum + (line.direction === 'DEBIT' ? line.amountMinor : -line.amountMinor),
        0n,
      ),
      0n,
    );
  }
  const fixture = useSettlement(settlement);
  assert.equal(await consumer.handle(record.payload), 'SKIPPED');
  assert.equal(await shop.complete(result), 'COMPLETED');
  const completion = shop.records.at(-1).payload;
  fixture.receiveCompletion(completion);
  shop.owner.foreignOnly = true;
  await assert.rejects(consumer.handle(completion), { message: 'Unverified purchase' });
  assert.equal(shop.responses.at(-1).status, 404);
  assert.equal(fixture.commits.length, 0);
  assert.equal(fixture.grants.length, 0);
  assert.equal(fixture.rewardRecords.length, 0);
  shop.owner.foreignOnly = false;
  assert.equal(await consumer.handle(completion), undefined);
  assert.equal(shop.responses.at(-1).status, 200);
  assert.equal(await consumer.handle(completion), 'SKIPPED');
  assert.equal(await consumer.handle({ ...completion, eventId: 'test-redelivery' }), 'SKIPPED');
  assert.equal(fixture.commits.length, 1);
  const { evaluation } = fixture.commits[0];
  assert.equal(evaluation.eventId, completion.eventId);
  assert.equal(evaluation.occurredAt.toISOString(), completion.payload.completedAt);
  assert.equal(fixture.grants.length, 1);
  assert.equal(fixture.rewardBalance.totalPoints, 5);
  assert.equal(fixture.rewardBalance.lifetimeCreditMinor, 0n);
  assert.deepEqual(
    fixture.rewardRecords.map(({ eventName }) => eventName),
    ['REWARD_GRANTED'],
  );
  const [grant] = fixture.grants;
  const award = fixture.rewardRecords[0].payload;
  assert.equal(award.tenantId, organizationId);
  assert.equal(award.aggregateId, grant.id);
  assert.deepEqual(
    [
      award.payload.rewardId,
      award.payload.userId,
      award.payload.points,
      award.payload.creditAmountMinor,
      award.payload.journalId,
    ],
    [grant.id, userId, grant.points, '0', null],
  );
  assert.deepEqual(
    [
      grant.triggerEvent,
      grant.sourceReference,
      grant.ruleId,
      grant.points,
      grant.creditAmountMinor,
      grant.monetised,
    ],
    ['ORDER_COMPLETED', orderId, ruleId, 5, 0n, false],
  );
  return { fixture, grant };
}

async function compensateOnce({ rewards }, { record, settlement, readRefund }, { fixture, grant }) {
  const tenant = { organizationId };
  const scope = { ...purchase, settlementId: settlement.id };
  const { evaluation, details } = fixture.commits[0];
  const grants = [{ id: grant.id, ruleId: grant.ruleId, points: grant.points }];
  const applied = reversalApplied(record);
  // Compensation is fixture-only. Carry the consumer's actual grant, origin
  // and frozen reservation into its tenant checkpoint without granting again.
  const original = {
    organizationId,
    postings: [
      {
        purchase: scope,
        claim: record.payload.payload,
        orderOrigin: {
          eventId: evaluation.eventId,
          completedAt: evaluation.occurredAt.toISOString(),
        },
        details,
        grants,
        offsets: [],
      },
    ],
  };
  const restart = (checkpoint) => {
    const readers = fixture.createPurchase();
    const store = PurchasePostingFixtureStore.restoreTenant(readers.reversalDb, tenant, checkpoint);
    assert.ok(store);
    const simulation = new PurchasePostingSimulation(
      () => assert.fail('refund must not re-evaluate the order'),
      readers.readReversal,
      store,
      readers.resolveSettlement,
    );
    assert.deepEqual(simulation.checkpointTenant(tenant), checkpoint);
    return { simulation, dispatcher: new LocalPurchaseDispatcher(simulation, env) };
  };
  await runWithContext(system(organizationId), async () => {
    const first = restart(original);
    await assert.rejects(() => readRefund(false), { code: 'NOT_FOUND' });
    assert.equal(await first.dispatcher.dispatch(applied), null);
    assertOwnerStatements(rewards(first.simulation), {
      originalPoints: '5',
      compensationPoints: '0',
      netPoints: '5',
    });
    fixture.recordRefund(await readRefund(true), grants);
    assert.equal(await first.dispatcher.dispatch({ ...applied, tenantId: 'ORG-BETA' }), null);
    assert.equal(
      await runWithContext(system('ORG-BETA'), () => first.dispatcher.dispatch(applied)),
      null,
    );
    assert.deepEqual(await first.dispatcher.dispatch(applied), { compensatedGrants: 1 });
    assertCompensated(first.simulation.statement(scope), grant);
    const expected = { originalPoints: '5', compensationPoints: '-5', netPoints: '0' };
    assertOwnerStatements(rewards(first.simulation), expected);
    const checkpoint = JSON.parse(
      JSON.stringify(first.simulation.checkpointTenant(tenant, original)),
    );
    assert.deepEqual(checkpoint.postings[0].offsets, [{ grantId: grant.id, points: '-5' }]);
    runWithContext(system('ORG-BETA'), () => {
      const { reversalDb } = fixture.createPurchase();
      assert.equal(PurchasePostingFixtureStore.restoreTenant(reversalDb, tenant, checkpoint), null);
      assert.equal(
        PurchasePostingFixtureStore.restoreTenant(
          reversalDb,
          { organizationId: 'ORG-BETA' },
          checkpoint,
        ),
        null,
      );
    });
    const restored = restart(checkpoint);
    for (const delivery of [applied, { ...applied, eventId: 'test-replayed-refund' }]) {
      assert.deepEqual(await restored.dispatcher.dispatch(delivery), { compensatedGrants: 0 });
    }
    // A delayed completion still has valid marketplace evidence, but its
    // reversed settlement can no longer support a purchase reward.
    const restoredRewards = rewards(restored.simulation);
    const consumer = new PurchaseRewardConsumer(() => ({}), restoredRewards);
    const { event } = await fixture.createPurchase().readDelivery(scope);
    assert.equal(event.eventId, evaluation.eventId);
    await assert.rejects(consumer.handle(event), { message: 'Unverified purchase' });
    assert.deepEqual(restored.simulation.checkpointTenant(tenant, checkpoint), checkpoint);
    assertCompensated(restored.simulation.statement(scope), grant);
    assertOwnerStatements(restoredRewards, expected);
  });
}

test('reconciliation gates one purchase grant and duplicate refunds compensate once after a fixture restart', async (t) => {
  const flow = await purchaseFlow(t);
  await reconcileAndHold(flow);
  const settled = await settleConfirmedOrder(flow.shop, flow.funding);
  const posted = await grantOnce(flow, settled);
  await compensateOnce(flow, settled, posted);
  assert.deepEqual(posted.fixture.grants, [posted.grant]);
  assert.equal(posted.fixture.commits.length, 1);
  assert.equal(posted.fixture.rewardRecords.length, 1);
  assert.equal(flow.funding.journals.length, 3);
});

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
  const reopen = localJournalStore(t);
  const store = reopen();
  const restore = { ...tenant, store: reopen() };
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
      const journal = interruptedJournal(store, rewardsEnv);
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

    const pending = store.read(organizationId);
    assert.ok(pending);
    assert.ok(store.readPurchases(organizationId));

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
      // A new copy is filtered. Redeliver the original serialized legacy message.
      assert.equal(journal.stage(batch, new Date()), false);
      assert.equal(store.create(organizationId, pending), true);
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
