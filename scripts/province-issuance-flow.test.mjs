// Build asset-service and economic-service from the same checkout first.
// node --test --test-concurrency=1 scripts/province-issuance-flow.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const asset = createRequire(new URL('../services/asset-service/package.json', import.meta.url));
const economic = createRequire(
  new URL('../services/economic-service/package.json', import.meta.url),
);
const { createInsuranceService } = asset('./dist/insurance/insurance.service.js');
const { Test } = economic('@nestjs/testing');
const { loadProvinceProfile } = economic('@rasta/config');
const { insuranceIssuanceEvidenceSchema, insuranceIssuanceSignalSchema } =
  economic('@rasta/contracts');
const { createSystemContext, getContext, runWithContext } = economic('@rasta/nest-common');
const { LocalIntegrationModule } = economic('./dist/local-integration.module.js');
const { LocalIssuanceDispatcher } = economic('./dist/reward/issuance-dispatcher.js');
const { IssuancePostingSimulation } = economic('./dist/reward/issuance-posting-simulation.js');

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

// Independent contract examples. A simulated asset receipt cannot supply verified evidence.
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
const issue = insuranceIssuanceSignalSchema.parse({ organizationId, issuanceId, status: 'ISSUED' });
const revoke = insuranceIssuanceSignalSchema.parse({
  organizationId,
  issuanceId,
  status: 'REVOKED',
});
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

async function rewards(t, readOwner) {
  const reads = [];
  const resolved = [];
  const wiring = LocalIntegrationModule.register(env, {
    createPurchase: unusedPurchase,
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
  t.after(() => app.close());
  const simulation = app.get(IssuancePostingSimulation);
  const dispatcher = new LocalIssuanceDispatcher(simulation, env);
  return {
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

test('bound contract evidence credits only the owner once and compensates the capped grant once', async (t) => {
  let evidence = issued;
  const flow = await rewards(t, () => evidence);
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
  const credited = { originalPoints: '30', compensationPoints: '0', remainingPoints: '30' };
  assert.deepEqual(flow.statement(), credited);
  assert.deepEqual(flow.history(), [
    { issuanceId, originalPoints: 30, compensationPoints: 0, remainingPoints: 30 },
  ]);
  for (const stranger of [user(otherTenant), user(organizationId, otherUser)]) {
    assert.equal(flow.statement(stranger), null);
    assert.deepEqual(flow.history(stranger), []);
  }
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
  assert.deepEqual(await flow.deliver(revoke), unconfirmed);
  evidence = { ...revoked, beneficiaryUserId: otherUser };
  assert.deepEqual(await flow.deliver(revoke), unconfirmed);
  assert.deepEqual(flow.statement(), credited);
  evidence = revoked;
  assert.deepEqual(await flow.deliver(revoke), { status: 'SIMULATED', addedPoints: -30 });
  assert.deepEqual(await flow.deliver(revoke), { status: 'REPLAY', addedPoints: 0 });
  assert.deepEqual(await flow.deliver(issue), unconfirmed);
  evidence = issued;
  assert.deepEqual(await flow.deliver(issue), unconfirmed);
  assert.deepEqual(flow.reads.slice(3), Array(6).fill(ownerRead()));
  assert.deepEqual(flow.resolved, [issued]);
  assert.deepEqual(flow.statement(), {
    originalPoints: '30',
    compensationPoints: '-30',
    remainingPoints: '0',
  });
  assert.deepEqual(flow.history(), [
    { issuanceId, originalPoints: 30, compensationPoints: -30, remainingPoints: 0 },
  ]);
});

test('duplicate revocations overtake an in-flight owner read without creating a grant', async (t) => {
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  let evidence = delayed.promise;
  const flow = await rewards(t, () => {
    started.resolve();
    return evidence;
  });
  const pending = flow.deliver(issue);
  await started.promise;
  evidence = revoked;
  const deliveries = await Promise.all([flow.deliver(revoke), flow.deliver(revoke)]);
  delayed.resolve(issued);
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
  const flow = await rewards(t, () => issued);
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

test('unconfirmed and unavailable owner reads fail closed before rule selection', async (t) => {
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
        return { organizationId, status: 'ACTIVE', ownershipGeneration: 0, transfers: [] };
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

test('asset-service simulation and status replay never establish a rewardable issuance', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: asOf.getTime() });
  const assetId = 'AST-A';
  const insurance = insuranceFor(assetId);
  const { window, offers } = await runWithContext(user(), () => insurance.compareQuotes(assetId));
  const selection = { kind: 'REVIEWED', sample: 'sampleA', window, offer: offers.sampleA };
  const sale = (operation, caller = user()) =>
    runWithContext(caller, () =>
      insurance.simulateNewSale(assetId, 'sample-key', selection, operation),
    );
  let status = await sale('NEW_SALE_STATUS');
  assert.deepEqual(status, { status: 'UNVERIFIED' });
  const flow = await rewards(t, () => status);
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
  status = await sale('NEW_SALE_STATUS');
  assert.deepEqual(status, receipt);
  assert.equal(await flow.deliver(receipt), null);
  assert.deepEqual(flow.reads, [ownerRead()]);
  assert.deepEqual(await flow.deliver({ ...issue, issuanceId: receipt.reference }), unconfirmed);
  assert.deepEqual(flow.reads, [ownerRead(), ownerRead(receipt.reference)]);
  assert.deepEqual(flow.resolved, []);
  assert.equal(flow.statement(user(), receipt.reference), null);
  assert.deepEqual(flow.history(), []);
});
