// Local service builds only. Customer requests get a new service with no posting simulations.
import assert from 'node:assert/strict';
import { amount, economic, logger, profile, purchase } from './province-purchase-fixtures.mjs';
import { localJournalStore, provinceRewardScenario } from './province-reward-journal.mjs';

const { Test } = economic('@nestjs/testing');
const { APP_FILTER, APP_GUARD } = economic('@nestjs/core');
const { VersioningType } = economic('@nestjs/common');
const {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  RequestContextMiddleware,
  RolesGuard,
  createSystemContext,
  getContext,
  runWithContext,
} = economic('@rasta/nest-common');
const { parseProvinceProfile } = economic('@rasta/config');
const { insuranceIssuanceEvidenceSchema } = economic('@rasta/contracts');
const request = economic('supertest');
const { LocalIntegrationModule } = economic('./dist/local-integration.module.js');
const { RewardFixtureJournal } = economic('./dist/reward/fixture-journal.js');
const { RewardFixtureRecovery } = economic('./dist/reward/fixture-recovery.js');
const { PurchasePostingSimulation } = economic('./dist/reward/purchase-posting-simulation.js');
const { RewardController } = economic('./dist/reward/reward.controller.js');
const { RewardService } = economic('./dist/reward/reward.service.js');

const modules = ['parts', 'insurance', 'rewards'];
const env = { NODE_ENV: 'test', RASTA_PROVINCE_PROFILE: profile(...modules) };
const { organizationId, orderId } = purchase;
const beneficiaryUserId = 'USR-OWNER';
const issuanceId = 'test-restore-issuance';
const asOf = new Date('2026-04-02T00:00:00Z');
const worker = createSystemContext({
  organizationId,
  callerService: 'economic-service',
  correlationId: 'test-reward-restore',
});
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
const rule = {
  organizationId,
  ruleId: 'test-restore-rule',
  source: 'FIXTURE',
  status: 'ACTIVE',
  kind: issued.kind,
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

export async function compensatedRewards(t) {
  t.mock.timers.enable({ apis: ['Date'], now: asOf.getTime() });
  const order = await provinceRewardScenario(t, env);
  const { scope, tenant } = order;
  const batch = order.batch([{ organizationId, issuanceId, status: 'ISSUED' }]);
  const scan = { ...tenant, purchaseLimit: 1, issuanceLimit: 1 };
  let evidence = issued;

  async function start(store) {
    const restore = store && { ...tenant, store };
    const wiring = LocalIntegrationModule.register(env, {
      createPurchase: () => order.createPurchase(restore),
      restoreIssuances: restore && { ...restore, asOf },
      async readIssuance(tenantId, id) {
        const caller = getContext();
        assert.equal(caller.authType, 'SERVICE');
        assert.equal(caller.callerService, 'economic-service');
        assert.equal(caller.organizationId, tenantId);
        return tenantId === organizationId && id === issuanceId ? evidence : null;
      },
      resolveFixture: () => ({ rule, usage }),
    });
    return Test.createTestingModule({ imports: [wiring] }).compile();
  }

  async function finishScan(journal, recovery, purchaseResult, issuanceResult) {
    assert.deepEqual(await journal.run(tenant, recovery, 1), {
      delivery: null,
      scan: {
        stopReason: 'EXHAUSTED',
        next: null,
        pages: [
          {
            purchases: [{ orderId, ...purchaseResult }],
            issuances: [{ issuanceId, ...issuanceResult }],
          },
        ],
      },
    });
  }

  await runWithContext(worker, async () => {
    const app = await start();
    try {
      const recovery = app.get(RewardFixtureRecovery);
      const journal = new RewardFixtureJournal(order.reopen(), env);
      assert.equal(journal.stage(batch, asOf), true);
      assert.deepEqual(await journal.resume(tenant, recovery), {
        purchases: [{ addedPoints: 5 }],
        issuances: [{ status: 'SIMULATED', addedPoints: 30, frozenPoints: 30 }],
        retry: false,
        acknowledged: true,
      });
      const grants = app.get(PurchasePostingSimulation).reversal(scope).postedGrants(scope);
      assert.equal(grants.length, 1);
      await assert.rejects(() => order.readRefund(false), { code: 'NOT_FOUND' });
      order.fixture.recordRefund(await order.readRefund(true), grants);
      evidence = insuranceIssuanceEvidenceSchema.parse({
        ...issued,
        status: 'REVOKED',
        revokedAt: '2026-04-01T00:00:00.000Z',
      });
      assert.equal(journal.startScan(scan, asOf, recovery), true);
      await finishScan(
        journal,
        recovery,
        { status: 'COMPENSATED', compensatedGrants: 1 },
        { status: 'SIMULATED', addedPoints: -30 },
      );
      // Stop after persisting the next scan, before acknowledging any replay.
      assert.equal(journal.startScan(scan, asOf, recovery), true);
    } finally {
      await app.close();
    }
  });

  function histories(store) {
    return runWithContext(worker, () => {
      const purchases = store.readPurchases(organizationId);
      const issuances = store.readIssuances(organizationId);
      assert.ok(purchases && issuances, 'Both compensated histories must be retained');
      return { purchases, issuances };
    });
  }
  const original = histories(order.reopen());
  const reopen = order.restoreCopy();
  async function verifyCopy() {
    const store = reopen();
    const current = histories(store);
    assert.ok(current.purchases === original.purchases, 'Purchase history changed');
    assert.ok(current.issuances === original.issuances, 'Issuance history changed');
    // The same owners and organization must not recover this copy in another province.
    const read = await statementApi(t, store, { otherProvince: true });
    await read('purchase', 'buyer', { orderId }).expect(403);
    await read('issuance', 'owner', { issuanceId }).expect(403);
  }
  await verifyCopy();
  return {
    reopen,
    orderId,
    issuanceId,
    replay: async () => {
      await runWithContext(worker, async () => {
        const store = reopen();
        assert.ok(store.read(organizationId));
        const app = await start(store);
        try {
          const recovery = app.get(RewardFixtureRecovery);
          await finishScan(
            new RewardFixtureJournal(store, env),
            recovery,
            { status: 'ALREADY_COMPENSATED', compensatedGrants: 0 },
            { status: 'REPLAY', addedPoints: 0 },
          );
          assert.deepEqual(await recovery.replayRetained(batch, asOf, env), {
            purchases: [{ addedPoints: 0 }],
            issuances: [{ status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' }],
            retry: false,
          });
          assert.equal(store.read(organizationId), null);
          assert.equal(order.fixture.commits.length, 1);
          assert.equal(order.fixture.rewardBalance.lifetimeCreditMinor, 0n);
        } finally {
          await app.close();
        }
      });
      await verifyCopy();
    },
    withoutHistory: (missing) =>
      runWithContext(worker, async () => {
        const source = order.reopen();
        const pending = source.read(organizationId);
        const purchaseMissing = missing === 'purchase';
        const record = purchaseMissing
          ? source.readIssuances(organizationId)
          : source.readPurchases(organizationId);
        assert.ok(pending && record);
        const open = localJournalStore(t);
        const store = open();
        assert.equal(store.create(organizationId, pending), true);
        assert.equal(
          store.savePostings(organizationId, pending, {
            [purchaseMissing ? 'issuances' : 'purchases']: { expected: null, record },
          }),
          true,
        );
        await assert.rejects(start(open()), {
          message: 'Cannot restore local ' + missing + ' checkpoint',
        });
        assert.ok(open().read(organizationId) === pending);
        return open;
      }),
  };
}

// Replace only the identity provider. The real guards derive roles and scope from these claims.
const actors = new Map([
  ['buyer', [purchase.userId, organizationId, 'DRIVER']],
  ['owner', [beneficiaryUserId, organizationId, 'DRIVER']],
  ['foreign-buyer', [purchase.userId, 'ORG-BETA', 'DRIVER']],
  ['foreign-owner', [beneficiaryUserId, 'ORG-BETA', 'DRIVER']],
  ['auditor', [purchase.userId, organizationId, 'AUDITOR']],
]);
const tokenVerifier = {
  async verifyUserToken(sub) {
    const actor = actors.get(sub);
    if (!actor) throw new Error('Unknown fixture actor');
    const [rastaUserId, tenant, role] = actor;
    return {
      sub,
      rastaUserId,
      organizationId: tenant,
      organizationIds: [tenant],
      organizationRoles: [tenant + ':' + role],
      roles: [],
      username: 'test',
      expiresAt: Date.now() + 60_000,
    };
  },
};

/**
 * @param {import('node:test').TestContext} t
 * @param {import('../../services/economic-service/dist/reward/fixture-store.js').LocalPendingFixtureStore} store
 * @param {{disabled?: string, missing?: string, otherProvince?: boolean}} [options]
 */
export async function statementApi(t, store, { disabled, missing, otherProvince = false } = {}) {
  const selected = modules.filter((name) => name !== disabled);
  const local = profile(...selected);
  const selection = otherProvince
    ? parseProvinceProfile({ ...local, provinceId: local.provinceId + '-other' })
    : local;
  const service = new RewardService(
    {},
    {},
    {},
    { NODE_ENV: 'test', RASTA_PROVINCE_PROFILE: selection },
  );
  const unexpected = t.mock.fn(() => assert.fail('Statements must only read restored evidence'));
  const reads = [];
  const observe = (stream, lookup) => (tenant) => {
    reads.push([stream, tenant]);
    return lookup(tenant);
  };
  const journal = {
    ...store,
    readPurchases: observe('purchase', store.readPurchases),
    readIssuances: observe('issuance', store.readIssuances),
  };
  const register = () =>
    runWithContext(worker, () =>
      service.restoreFixtureStatements(journal, {
        purchases: { $queryRaw: unexpected },
        issuances: { owner: { profile: selection, readIssuance: unexpected }, asOf },
      }),
    );
  if (selected.includes('rewards')) register();
  else assert.throws(register, { code: 'FORBIDDEN' });
  const ref = await Test.createTestingModule({
    controllers: [RewardController],
    providers: [
      { provide: RewardService, useValue: service },
      { provide: AUTH_OPTIONS, useValue: { serviceName: 'economic-service', tokenVerifier } },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
      { provide: APP_FILTER, useClass: AllExceptionsFilter },
      { provide: EXCEPTION_FILTER_LOGGER, useValue: logger },
    ],
  })
    .useMocker(() => ({}))
    .compile();
  const app = ref.createNestApplication({ logger: false });
  t.after(async () => {
    await app.close();
    assert.equal(unexpected.mock.callCount(), 0);
  });
  const middleware = new RequestContextMiddleware();
  app.use(middleware.use.bind(middleware));
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  await app.listen(0, '127.0.0.1');
  return (stream, actor, body) => {
    const post = request(app.getHttpServer()).post('/v1/rewards/me/' + stream + '/statement');
    if (actor) post.set('Authorization', 'Bearer ' + actor);
    return post.send(body).expect(({ status, body: result }) => {
      // Valid owners reach their scoped stream even when the evidence cannot be restored.
      const lookup = status === 200 || stream === missing || otherProvince;
      assert.deepEqual(reads.splice(0), lookup ? [[stream, organizationId]] : []);
      if (status >= 400) {
        const payload = JSON.stringify(result);
        const privateValues = [
          orderId,
          issuanceId,
          organizationId,
          purchase.userId,
          beneficiaryUserId,
          amount.toString(),
        ];
        assert.ok(
          !privateValues.some((value) => payload.includes(value)),
          'Private value in error',
        );
        assert.doesNotMatch(payload, /"statement"|points"|minor"/i);
      }
    });
  };
}
