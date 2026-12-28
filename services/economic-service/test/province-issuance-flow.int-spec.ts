import { randomUUID } from 'node:crypto';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AUTH_OPTIONS,
  type AuthGuardOptions,
  createSystemContext,
  OutboxPurgeScheduler,
  OutboxRelay,
  runWithContext,
} from '@rasta/nest-common';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../src/app.module';
import { loadEconomicEnv, SERVICE_NAME } from '../src/config/env';
import { Prisma, PrismaClient } from '../src/generated/prisma';
import { LedgerService } from '../src/ledger/ledger.service';
import { EconomicGaugeSampler } from '../src/observability/gauge-sampler';
import { KafkaEventPublisher } from '../src/outbox/kafka.publisher';
import { PaymentReconciliationSweeper } from '../src/payment/payment-reconciliation.sweeper';
import { PrismaService } from '../src/prisma/prisma.service';
import { LocalIssuanceDispatcher } from '../src/reward/issuance-dispatcher';
import {
  issuancePostingFixtureProvider,
  IssuancePostingFixtureStore,
  IssuancePostingSimulation,
} from '../src/reward/issuance-posting-simulation';
import { IssuanceReversalSimulation } from '../src/reward/issuance-reversal-simulation';
import { LOGGER } from '../src/tokens';
import { LedgerBalanceAudit } from '../src/wallet/balance-audit';
import { apiTokenVerifier, bearer } from './api-helpers';
import { id as fixtureId, ITEST_ACTOR, ownerDatabaseUrl, silentLogger, tenants } from './helpers';
import { ECONOMIC_TEST_SOURCE, provinceJson } from './province';

const path = '/v1/rewards/me/issuance';
const statementPath = `${path}/statement`;
const organizationId = 'ORG-ALPHA';
const foreign = 'ORG-BETA';
const beneficiaryUserId = 'USR-BUYER';
const activeId = 'test-active';
const issuanceId = 'test-capped';
const ruleId = 'test-rule';
const issuedAt = '2026-03-31T23:59:59Z';
const revokedAt = '2026-04-01T00:00:00Z';
const asOf = new Date('2026-04-02T00:00:00Z');
const kind = 'NEW_SALE';
const compensatedBreakdown = {
  grantPoints: '50',
  capReductionPoints: '20',
  originalPoints: '30',
  compensationPoints: '-30',
  remainingPoints: '0',
};

function system(tenant: string) {
  return createSystemContext({
    organizationId: tenant,
    callerService: SERVICE_NAME,
    correlationId: 'test-issuance-flow',
  });
}

function reader(
  app: INestApplication,
  tenant = organizationId,
  user = beneficiaryUserId,
  role = 'DRIVER',
): {
  history: () => request.Test;
  statement: () => request.Test;
  breakdowns: (issuanceIds: string[]) => request.Test;
} {
  const token = bearer({
    sub: user,
    rastaUserId: user,
    organizationId: tenant,
    organizationIds: [tenant],
    roles: [role],
  });
  const api = request(app.getHttpServer());
  return {
    history: () => api.get(path).auth(token, { type: 'bearer' }),
    statement: () => api.post(statementPath).auth(token, { type: 'bearer' }).send({ issuanceId }),
    breakdowns: (issuanceIds) =>
      api.post(`${path}/breakdowns`).auth(token, { type: 'bearer' }).send({ issuanceIds }),
  };
}

function testEnvironment(
  profile = provinceJson('insurance', 'rewards'),
): ReturnType<typeof loadEconomicEnv> {
  return loadEconomicEnv({
    ...ECONOMIC_TEST_SOURCE,
    NODE_ENV: 'test',
    KAFKA_ALLOW_PLAINTEXT: 'true',
    RASTA_PROVINCE_PROFILE: profile,
    MAINTENANCE_SERVICE_URL: undefined,
    CONTRACT_SERVICE_URL: undefined,
    FLEET_SERVICE_URL: undefined,
  });
}

async function start(saved?: { tenant: string; snapshot: unknown }) {
  const env = testEnvironment();
  const readIssuance = jest.fn<Promise<unknown>, [string, string]>();
  const root = AppModule.forRoot(env);
  const resolveFixture = jest.fn(
    (owner: { organizationId: string; beneficiaryUserId: string }) => ({
      rule: {
        organizationId: owner.organizationId,
        ruleId,
        source: 'FIXTURE',
        status: 'ACTIVE',
        kind,
        validFrom: issuedAt,
        validTo: null,
        points: 50,
        periodType: 'MONTH',
        periodCap: 80,
      },
      usage: {
        organizationId: owner.organizationId,
        beneficiaryUserId: owner.beneficiaryUserId,
        ruleId,
        periodKey: '2026-03',
        usedPoints: 0,
      },
    }),
  );
  const owner = { profile: env.RASTA_PROVINCE_PROFILE, readIssuance };
  const provider = issuancePostingFixtureProvider(owner, resolveFixture);
  root.providers = [...(root.providers ?? []), provider];

  // Keep the application guards, context and controller. No DB, broker or live verifier.
  const databaseAccess = jest.fn((): never => {
    throw new Error('Issuance fixture must not access the financial database');
  });
  const builder = Test.createTestingModule({ imports: [root] })
    .overrideProvider(LOGGER)
    .useValue(silentLogger)
    .overrideProvider(PrismaService)
    .useValue({
      assertRuntimeRole: jest.fn(),
      stop: jest.fn().mockResolvedValue(undefined),
      transaction: databaseAccess,
      get client(): never {
        return databaseAccess();
      },
    });
  for (const worker of [
    OutboxRelay,
    OutboxPurgeScheduler,
    PaymentReconciliationSweeper,
    LedgerBalanceAudit,
    EconomicGaugeSampler,
    KafkaEventPublisher,
  ]) {
    builder
      .overrideProvider(worker)
      .useValue({ start: jest.fn(), stop: jest.fn().mockResolvedValue(undefined) });
  }
  if (saved) {
    const restored = IssuancePostingFixtureStore.restore(
      owner,
      { organizationId: saved.tenant },
      saved.snapshot,
      asOf,
    );
    if (!restored) throw new Error('Invalid stored award breakdown');
    builder
      .overrideProvider(IssuancePostingSimulation)
      .useValue(new IssuancePostingSimulation(restored));
  }
  const moduleRef = await builder.compile();
  const ledger = moduleRef.get(LedgerService);
  jest.spyOn(ledger, 'ensurePlatformAccounts').mockResolvedValue(undefined);
  const enqueue = jest
    .spyOn(ledger, 'enqueue')
    .mockRejectedValue(new Error('Unexpected ledger enqueue'));
  jest
    .spyOn(moduleRef.get<AuthGuardOptions>(AUTH_OPTIONS).tokenVerifier, 'verifyUserToken')
    .mockImplementation(apiTokenVerifier(env).verifyUserToken);
  const app = moduleRef.createNestApplication();
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  await app.init();
  const dispatcher = new LocalIssuanceDispatcher(app.get(IssuancePostingSimulation), env);
  return { app, dispatcher, readIssuance, resolveFixture, databaseAccess, enqueue };
}

async function checkRestoredBreakdowns(
  tenant: string,
  other: string,
  snapshot: unknown,
): Promise<void> {
  const { app, readIssuance, resolveFixture, databaseAccess, enqueue } = await start({
    tenant,
    snapshot,
  });
  try {
    const ids = ['test-absent', issuanceId];
    const buyer = reader(app, tenant);
    await buyer.breakdowns(ids).expect(200, {
      source: 'FIXTURE',
      items: [
        { issuanceId: 'test-absent', statement: null },
        { issuanceId, statement: compensatedBreakdown },
      ],
    });
    await buyer.breakdowns([issuanceId, issuanceId]).expect(400);
    for (const denied of [reader(app, other), reader(app, tenant, 'USR-PEER')]) {
      await denied.breakdowns(ids).expect(200, {
        source: 'FIXTURE',
        items: ids.map((id) => ({ issuanceId: id, statement: null })),
      });
    }
    expect(readIssuance).not.toHaveBeenCalled();
    expect(resolveFixture).not.toHaveBeenCalled();
    expect(databaseAccess).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
}

describe('provincial issuance reconciliation through AppModule', () => {
  const key = { organizationId, issuanceId };
  const issued = {
    ...key,
    beneficiaryUserId,
    kind,
    issuedAt,
    verified: true,
    simulated: false,
    status: 'ISSUED',
    revokedAt: null,
  };
  const revoked = { ...issued, status: 'REVOKED', revokedAt };
  const unconfirmed = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };

  it('rejects disabled, unauthorized and enriched signals before owner lookup', async () => {
    const { app, dispatcher, readIssuance, resolveFixture, databaseAccess, enqueue } =
      await start();
    try {
      const simulation = app.get(IssuancePostingSimulation);
      const disabled = [
        { ...testEnvironment(), NODE_ENV: 'production' as const },
        testEnvironment(provinceJson('insurance')),
        testEnvironment(provinceJson('rewards')),
      ].map((env) => new LocalIssuanceDispatcher(simulation, env));
      for (const status of ['ISSUED', 'REVOKED']) {
        const signal = { ...key, status };
        const deliver = () => dispatcher.dispatch(signal, asOf);
        await expect(deliver()).resolves.toStrictEqual(unconfirmed);
        await expect(runWithContext(system(foreign), deliver)).resolves.toStrictEqual(unconfirmed);
        await expect(
          runWithContext({ ...system(organizationId), roles: [] }, deliver),
        ).resolves.toStrictEqual(unconfirmed);
        await runWithContext(system(organizationId), async () => {
          for (const adapter of disabled) {
            await expect(adapter.dispatch(signal, asOf)).resolves.toBeNull();
          }
          for (const invalid of [
            { ...signal, points: 999 },
            { ...signal, beneficiaryUserId: 'USR-PEER' },
            { ...signal, verified: true },
            { ...signal, status: 'PENDING' },
            { ...signal, issuanceId: '' },
          ]) {
            await expect(dispatcher.dispatch(invalid, asOf)).resolves.toBeNull();
          }
        });
      }
      expect(readIssuance).not.toHaveBeenCalled();
      expect(resolveFixture).not.toHaveBeenCalled();
      expect(databaseAccess).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('retains only a confirmed early revocation and blocks replay and late issuance', async () => {
    const { app, dispatcher, readIssuance, resolveFixture, databaseAccess, enqueue } =
      await start();
    try {
      const deliver = (status: 'REVOKED' | 'ISSUED') =>
        runWithContext(system(organizationId), () => dispatcher.dispatch({ ...key, status }, asOf));
      readIssuance
        .mockRejectedValueOnce(new Error('private owner outage'))
        .mockResolvedValueOnce({ ...revoked, verified: false })
        .mockResolvedValueOnce(issued)
        .mockResolvedValue(revoked);
      await expect(deliver('REVOKED')).resolves.toStrictEqual({
        status: 'REFUSED',
        reason: 'UPSTREAM_UNAVAILABLE',
      });
      await expect(deliver('REVOKED')).resolves.toStrictEqual(unconfirmed);
      await expect(deliver('REVOKED')).resolves.toStrictEqual(unconfirmed);
      await expect(deliver('REVOKED')).resolves.toStrictEqual({
        status: 'RETAINED',
        addedPoints: 0,
      });
      await expect(deliver('REVOKED')).resolves.toStrictEqual({ status: 'REPLAY', addedPoints: 0 });
      expect(resolveFixture).not.toHaveBeenCalled();
      readIssuance.mockResolvedValueOnce(issued);
      await expect(deliver('ISSUED')).resolves.toStrictEqual(unconfirmed);
      expect(readIssuance.mock.calls).toStrictEqual(Array(6).fill([organizationId, issuanceId]));
      const buyer = reader(app);
      await buyer.statement().expect(200, { source: 'FIXTURE', statement: null });
      await buyer.history().expect(200, {
        source: 'FIXTURE',
        history: [],
        summary: { originalPoints: '0', compensationPoints: '0', remainingPoints: '0' },
      });
      expect(databaseAccess).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each(['delivery', 'sweep'])('%s wins the capped revocation race', async (winner) => {
    const { app, dispatcher, readIssuance, resolveFixture, databaseAccess, enqueue } =
      await start();
    try {
      const simulation = app.get(IssuancePostingSimulation);
      const post = (tenant = organizationId, id = issuanceId) =>
        runWithContext(system(tenant), () =>
          dispatcher.dispatch({ organizationId: tenant, issuanceId: id, status: 'ISSUED' }, asOf),
        );
      const buyer = reader(app);
      const foreignIssued = { ...issued, organizationId: foreign };
      readIssuance
        .mockRejectedValueOnce(new Error('private owner outage'))
        .mockResolvedValueOnce({ ...issued, verified: false })
        .mockResolvedValueOnce({ ...issued, simulated: true })
        .mockResolvedValueOnce({ ...issued, issuanceId: activeId })
        .mockResolvedValueOnce(foreignIssued);
      await expect(post()).resolves.toStrictEqual({
        status: 'REFUSED',
        reason: 'UPSTREAM_UNAVAILABLE',
      });
      await expect(post()).resolves.toStrictEqual(unconfirmed);
      await expect(post()).resolves.toStrictEqual(unconfirmed);
      await expect(post()).resolves.toStrictEqual(unconfirmed);
      await expect(post()).resolves.toStrictEqual(unconfirmed);
      expect(resolveFixture).not.toHaveBeenCalled();
      await buyer.statement().expect(200, { source: 'FIXTURE', statement: null });
      expect(readIssuance.mock.calls).toStrictEqual(Array(5).fill([organizationId, issuanceId]));
      readIssuance.mockClear();

      // Only the owner supplies the beneficiary. Both retries race for the same remaining 30.
      const activeIssued = { ...issued, issuanceId: activeId };
      const full = { status: 'SIMULATED', addedPoints: 50, frozenPoints: 50 };
      readIssuance.mockResolvedValueOnce(activeIssued).mockResolvedValue(issued);
      await expect(post(organizationId, activeId)).resolves.toStrictEqual(full);
      const results = await Promise.all([post(), post()]);
      expect(results).toEqual(
        expect.arrayContaining([
          { status: 'SIMULATED', addedPoints: 30, frozenPoints: 30 },
          { status: 'REPLAY', addedPoints: 0, frozenPoints: 30 },
        ]),
      );
      readIssuance.mockResolvedValueOnce(foreignIssued);
      await expect(post(foreign)).resolves.toStrictEqual(full);
      expect(resolveFixture.mock.calls).toStrictEqual([
        [activeIssued],
        [issued],
        [issued],
        [foreignIssued],
      ]);
      expect(readIssuance.mock.calls).toStrictEqual([
        [organizationId, activeId],
        [organizationId, issuanceId],
        [organizationId, issuanceId],
        [foreign, issuanceId],
      ]);
      readIssuance.mockClear();

      const otherTenant = reader(app, foreign);
      const peer = reader(app, organizationId, 'USR-PEER');
      const supplier = reader(app, organizationId, beneficiaryUserId, 'SUPPLIER');
      await request(app.getHttpServer()).get(path).expect(401);
      await request(app.getHttpServer()).post(statementPath).send({ issuanceId }).expect(401);
      await supplier.history().expect(403);
      await supplier.statement().expect(403);
      await otherTenant.history().set('X-Organization-Id', organizationId).expect(403);
      await otherTenant.statement().set('X-Organization-Id', organizationId).expect(403);
      await otherTenant
        .breakdowns([issuanceId])
        .set('X-Organization-Id', organizationId)
        .expect(403);
      await buyer.history().query({ organizationId: foreign }).expect(400);
      await buyer.statement().send({ organizationId: foreign }).expect(400);
      const checkPeer = async (): Promise<void> => {
        await peer.statement().expect('Cache-Control', 'private, no-store').expect(200, {
          source: 'FIXTURE',
          statement: null,
        });
        await peer
          .history()
          .expect('Cache-Control', 'private, no-store')
          .expect(200, {
            source: 'FIXTURE',
            history: [],
            summary: { originalPoints: '0', compensationPoints: '0', remainingPoints: '0' },
          });
      };
      await checkPeer();
      const page = { organizationId, cursor: activeId, limit: 1 };
      await expect(
        runWithContext(system(foreign), () => simulation.reconcileTenant(page, asOf)),
      ).resolves.toBeNull();

      const active = {
        issuanceId: activeId,
        originalPoints: 50,
        compensationPoints: 0,
        remainingPoints: 50,
      };
      const capped = { issuanceId, originalPoints: 30, compensationPoints: 0, remainingPoints: 30 };
      const original = {
        source: 'FIXTURE',
        history: [active, capped],
        summary: { originalPoints: '80', compensationPoints: '0', remainingPoints: '80' },
      };
      const before = {
        source: 'FIXTURE',
        statement: { originalPoints: '30', compensationPoints: '0', remainingPoints: '30' },
      };
      const foreignAward = {
        source: 'FIXTURE',
        statement: { originalPoints: '50', compensationPoints: '0', remainingPoints: '50' },
      };
      await buyer.history().expect('Cache-Control', 'private, no-store').expect(200, original);
      await buyer.statement().expect('Cache-Control', 'private, no-store').expect(200, before);
      await otherTenant.statement().expect(200, foreignAward);
      expect(readIssuance).not.toHaveBeenCalled();

      // The owner revoked the second issuance without delivering a notification.
      // Only a successful owner read can authorize an offset against the frozen 30.
      const sweep = () =>
        runWithContext(system(organizationId), () => simulation.reconcileTenant(page, asOf));
      const deliver = () =>
        runWithContext(system(organizationId), () =>
          dispatcher.dispatch({ ...key, status: 'REVOKED' }, asOf),
        );
      readIssuance.mockRejectedValueOnce(new Error('private owner outage'));
      await expect(sweep()).resolves.toStrictEqual({
        items: [{ issuanceId, status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' }],
        retryPage: { cursor: activeId, limit: 1 },
      });
      await buyer.history().expect(200, original);
      await buyer.statement().expect(200, before);
      expect(readIssuance.mock.calls).toStrictEqual([[organizationId, issuanceId]]);

      // Hold the first owner response until the competing path has applied the offset.
      let release!: () => void;
      const delayed = new Promise((resolve) => {
        release = () => resolve(revoked);
      });
      readIssuance.mockReturnValueOnce(delayed).mockResolvedValue(revoked);
      const pending = winner === 'delivery' ? sweep() : deliver();
      expect(readIssuance).toHaveBeenCalledTimes(2);
      const applied = { status: 'SIMULATED', addedPoints: -30 };
      const replay = { status: 'REPLAY', addedPoints: 0 };
      const swept = { items: [{ issuanceId, ...applied }] };
      const sweptAgain = { items: [{ issuanceId, ...replay }] };
      const result = await (winner === 'delivery' ? deliver() : sweep());
      release();
      await expect(pending).resolves.toStrictEqual(winner === 'delivery' ? sweptAgain : replay);
      expect(result).toStrictEqual(winner === 'delivery' ? applied : swept);

      const summary = { originalPoints: '80', compensationPoints: '-30', remainingPoints: '50' };
      const uncapped = { ...foreignAward.statement, grantPoints: '50', capReductionPoints: '0' };
      const checkBalances = async (): Promise<void> => {
        await buyer.breakdowns([issuanceId, activeId]).expect(200, {
          source: 'FIXTURE',
          items: [
            { issuanceId, statement: compensatedBreakdown },
            { issuanceId: activeId, statement: uncapped },
          ],
        });
        await otherTenant.breakdowns([issuanceId, activeId]).expect(200, {
          source: 'FIXTURE',
          items: [
            { issuanceId, statement: uncapped },
            { issuanceId: activeId, statement: null },
          ],
        });
        await buyer
          .statement()
          .expect('Cache-Control', 'private, no-store')
          .expect(200, {
            source: 'FIXTURE',
            statement: { originalPoints: '30', compensationPoints: '-30', remainingPoints: '0' },
          });
        await buyer
          .history()
          .expect('Cache-Control', 'private, no-store')
          .expect(200, {
            source: 'FIXTURE',
            history: [active, { ...capped, compensationPoints: -30, remainingPoints: 0 }],
            summary,
          });
        await otherTenant.statement().expect(200, foreignAward);
        await otherTenant.history().expect(200, {
          source: 'FIXTURE',
          history: [{ ...active, issuanceId }],
          summary: foreignAward.statement,
        });
      };
      await checkBalances();
      await buyer
        .history()
        .query({ limit: 1 })
        .expect(200, {
          source: 'FIXTURE',
          history: [active],
          nextCursor: activeId,
          summary,
        });
      await expect(deliver()).resolves.toStrictEqual(replay);
      await expect(sweep()).resolves.toStrictEqual(sweptAgain);
      // A stale ISSUED snapshot must not resurrect the compensated award.
      readIssuance.mockResolvedValueOnce(issued);
      await expect(post()).resolves.toStrictEqual(unconfirmed);
      await checkBalances();
      await checkPeer();
      expect(readIssuance.mock.calls).toStrictEqual(Array(6).fill([organizationId, issuanceId]));
      await runWithContext(system(organizationId), () => {
        const { provinceId } = testEnvironment().RASTA_PROVINCE_PROFILE;
        const snapshot = simulation.checkpointTenant({ organizationId }, provinceId);
        return checkRestoredBreakdowns(organizationId, foreign, snapshot);
      });
    } finally {
      await app.close();
    }
    expect(enqueue).not.toHaveBeenCalled();
    expect(databaseAccess).not.toHaveBeenCalled();
  });
});

it('recovers a missed issuance revocation from PostgreSQL with one linked fixture offset', async () => {
  const { a: tenant, b: other } = tenants();
  const scope = { organizationId: tenant, issuanceId, beneficiaryUserId };
  const key = { organizationId: tenant, issuanceId };
  const issued = {
    ...scope,
    kind,
    issuedAt,
    verified: true,
    simulated: false,
    status: 'ISSUED',
    revokedAt: null,
  };
  const revoked = { ...issued, status: 'REVOKED', revokedAt };
  const readIssuance = jest.fn<Promise<unknown>, [string, string]>();
  const owner = {
    profile: { provinceId: 'test', modules: ['insurance', 'rewards'] },
    readIssuance,
  };
  const refused = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
  const grantId = fixtureId('RWD');
  const storedRuleId = fixtureId('RWR');
  const triggerEvent = `FIXTURE_ISSUANCE_${kind}`;
  const periodKey = '2026-03';
  const where = { organizationId: tenant, ruleId: storedRuleId };
  const db = new PrismaClient({ datasources: { db: { url: ownerDatabaseUrl() } } });

  // Reward holds positive grants only. Keep the simulation offset in a private
  // test schema across commits, outside the wallet, journals and outbox.
  const schema = Prisma.raw('issuance_' + randomUUID().replaceAll('-', ''));
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`CREATE SCHEMA ${schema}`;
      await tx.$executeRaw`CREATE TABLE ${schema}.offsets (
        organization_id text, grant_id text, snapshot jsonb NOT NULL,
        PRIMARY KEY (organization_id, grant_id)
      )`;
    });
    try {
      await runWithContext(system(tenant), async () => {
        const rule = await db.rewardRule.create({
          data: {
            id: storedRuleId,
            organizationId: tenant,
            triggerEvent,
            points: 50,
            periodCap: 80,
            periodType: 'MONTH',
            validFrom: new Date(issuedAt),
            createdBy: ITEST_ACTOR,
            updatedBy: ITEST_ACTOR,
          },
        });
        const store = new IssuancePostingFixtureStore(owner, () => ({
          rule: {
            ...where,
            source: 'FIXTURE',
            status: rule.status,
            kind,
            validFrom: rule.validFrom.toISOString(),
            validTo: null,
            points: rule.points,
            periodType: rule.periodType,
            periodCap: rule.periodCap,
          },
          usage: { ...where, beneficiaryUserId, periodKey, usedPoints: 50 },
        }));
        async function post() {
          const result = await store.deliverIssuance(key, asOf);
          if (result.status === 'SIMULATED') {
            const original = store.reversal(scope)?.checkpoint(scope)?.original;
            if (!original) throw new Error('Missing fixture grant');
            await db.reward.create({
              data: {
                id: grantId,
                organizationId: original.organizationId,
                ruleId: original.ruleId,
                sourceReference: original.issuanceId,
                userId: original.beneficiaryUserId,
                points: original.frozenPoints,
                triggerEvent,
                periodKey,
                occurredAt: new Date(original.issuedAt),
                grantedAt: asOf,
              },
            });
          }
          return result;
        }

        for (const invalid of [
          null,
          { ...issued, issuanceId: 'unknown' },
          { ...issued, organizationId: other },
        ]) {
          readIssuance.mockResolvedValueOnce(invalid);
          expect(await post()).toStrictEqual(refused);
          expect(store.reversal(scope)).toBeNull();
        }
        expect(await db.reward.findMany({ where })).toStrictEqual([]);
        readIssuance.mockResolvedValue(issued);
        expect(await post()).toStrictEqual({
          status: 'SIMULATED',
          addedPoints: 30,
          frozenPoints: 30,
        });
        expect(await post()).toStrictEqual({ status: 'REPLAY', addedPoints: 0, frozenPoints: 30 });
        const before = await db.reward.findMany({ where });
        expect(before).toMatchObject([
          {
            ...where,
            id: grantId,
            sourceReference: issuanceId,
            userId: beneficiaryUserId,
            points: 30,
            occurredAt: new Date(issuedAt),
            monetised: false,
            creditAmountMinor: 0n,
            journalId: null,
          },
        ]);

        // Each recovery starts solely from committed rows. Lock the grant before
        // reading offsets so a competing restart observes the first commit.
        const recover = () =>
          db.$transaction(async (tx) => {
            const [original] = await tx.$queryRaw<{ issuedAt: Date | null }[]>`
            SELECT organization_id AS "organizationId", source_reference AS "issuanceId",
                   user_id AS "beneficiaryUserId", rule_id AS "ruleId", points AS "frozenPoints",
                   occurred_at AS "issuedAt"
            FROM reward
            WHERE organization_id = ${tenant} AND id = ${grantId} AND rule_id = ${storedRuleId}
              AND trigger_event = ${triggerEvent} AND source_reference = ${issuanceId}
              AND user_id = ${beneficiaryUserId} AND NOT monetised
              AND credit_amount_minor = 0 AND journal_id IS NULL
            FOR UPDATE`;
            if (!original?.issuedAt) throw new Error('Missing stored fixture grant');
            const rows = await tx.$queryRaw<{ snapshot: unknown }[]>`
            SELECT snapshot FROM ${schema}.offsets
            WHERE organization_id = ${tenant} AND grant_id = ${grantId}`;
            const fresh = IssuanceReversalSimulation.restore(
              owner,
              scope,
              {
                original: {
                  ...original,
                  source: 'FIXTURE',
                  kind,
                  issuedAt: original.issuedAt.toISOString(),
                },
                offsets: rows.map((row) => row.snapshot),
              },
              asOf,
            );
            if (!fresh) throw new Error('Invalid stored fixture');
            const result = await fresh.reconcile(scope, asOf);
            if (result.status === 'SIMULATED') {
              const offset = fresh.checkpoint(scope)?.offsets[0];
              if (!offset) throw new Error('Missing fixture offset');
              await tx.$executeRaw`INSERT INTO ${schema}.offsets (organization_id, grant_id, snapshot)
              VALUES (${tenant}, ${grantId}, ${JSON.stringify(offset)}::jsonb)`;
            }
            return result;
          });
        const offsets = () => db.$queryRaw`SELECT grant_id AS "grantId", snapshot
          FROM ${schema}.offsets WHERE organization_id = ${tenant}`;
        for (const invalid of [
          null,
          { ...revoked, organizationId: other },
          { ...revoked, beneficiaryUserId: 'USR-OTHER' },
        ]) {
          readIssuance.mockResolvedValueOnce(invalid);
          expect(await recover()).toStrictEqual(refused);
        }
        expect(await offsets()).toStrictEqual([]);
        readIssuance.mockResolvedValue(revoked);
        const replay = { status: 'REPLAY', addedPoints: 0 };
        expect(await Promise.all([recover(), recover()])).toEqual(
          expect.arrayContaining([{ status: 'SIMULATED', addedPoints: -30 }, replay]),
        );
        expect(await recover()).toStrictEqual(replay);
        readIssuance.mockResolvedValueOnce(issued);
        expect(await recover()).toStrictEqual(refused);
        expect(await db.reward.findMany({ where })).toStrictEqual(before);
        const persisted = await offsets();
        expect(persisted).toStrictEqual([
          {
            grantId,
            snapshot: { ...scope, ruleId: storedRuleId, revokedAt, points: -30 },
          },
        ]);
        // The committed grant and linked offsets provide the point amounts.
        // Only the frozen cap calculation comes from the original fixture.
        const partition = { organizationId: tenant };
        const grant = store.checkpoint(partition)?.awards[0]?.grant;
        const row = before[0];
        if (!grant || !row?.occurredAt) throw new Error('Missing fixture award');
        const original = {
          source: 'FIXTURE',
          kind,
          organizationId: row.organizationId,
          issuanceId: row.sourceReference,
          beneficiaryUserId: row.userId,
          ruleId: row.ruleId,
          frozenPoints: row.points,
          issuedAt: row.occurredAt.toISOString(),
        };
        const linked = z.array(z.object({ snapshot: z.unknown() })).parse(persisted);
        const evidence = { original, offsets: linked.map(({ snapshot }) => snapshot) };
        await checkRestoredBreakdowns(tenant, other, {
          ...partition,
          retained: [],
          awards: [{ grant: { ...grant, issuedAt: original.issuedAt }, evidence }],
        });
        expect(await db.reward.findMany({ where })).toStrictEqual(before);
        expect(await offsets()).toStrictEqual(persisted);
      });
    } finally {
      await db.$transaction(async (tx) => {
        // ISOLATION-ALLOW-UNBOUNDED: both drops target only this run’s UUID-named fixture schema, without CASCADE.
        await tx.$executeRaw`DROP TABLE ${schema}.offsets`;
        await tx.$executeRaw`DROP SCHEMA ${schema}`;
        await tx.reward.deleteMany({ where });
        await tx.rewardRule.deleteMany({ where: { organizationId: tenant, id: storedRuleId } });
      });
    }
  } finally {
    await db.$disconnect();
  }
});
