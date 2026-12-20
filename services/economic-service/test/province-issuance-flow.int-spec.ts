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
import { AppModule } from '../src/app.module';
import { loadEconomicEnv, SERVICE_NAME } from '../src/config/env';
import { LedgerService } from '../src/ledger/ledger.service';
import { EconomicGaugeSampler } from '../src/observability/gauge-sampler';
import { KafkaEventPublisher } from '../src/outbox/kafka.publisher';
import { PaymentReconciliationSweeper } from '../src/payment/payment-reconciliation.sweeper';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  issuancePostingFixtureProvider,
  IssuancePostingSimulation,
} from '../src/reward/issuance-posting-simulation';
import { LOGGER } from '../src/tokens';
import { LedgerBalanceAudit } from '../src/wallet/balance-audit';
import { apiTokenVerifier, bearer } from './api-helpers';
import { silentLogger } from './helpers';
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
): { history: () => request.Test; statement: () => request.Test } {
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
  };
}

async function start() {
  const env = loadEconomicEnv({
    ...ECONOMIC_TEST_SOURCE,
    NODE_ENV: 'test',
    KAFKA_ALLOW_PLAINTEXT: 'true',
    RASTA_PROVINCE_PROFILE: provinceJson('insurance', 'rewards'),
    MAINTENANCE_SERVICE_URL: undefined,
    CONTRACT_SERVICE_URL: undefined,
    FLEET_SERVICE_URL: undefined,
  });
  const readIssuance = jest.fn<Promise<unknown>, [string, string]>();
  const root = AppModule.forRoot(env);
  const provider = issuancePostingFixtureProvider({
    profile: env.RASTA_PROVINCE_PROFILE,
    readIssuance,
  });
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
  return { app, readIssuance, databaseAccess, enqueue };
}

describe('provincial issuance reconciliation through AppModule', () => {
  it.each(['delivery', 'sweep'])('%s wins the capped revocation race', async (winner) => {
    const { app, readIssuance, databaseAccess, enqueue } = await start();
    try {
      const simulation = app.get(IssuancePostingSimulation);
      const issued = {
        beneficiaryUserId,
        kind,
        issuedAt,
        verified: true,
        simulated: false,
        status: 'ISSUED',
        revokedAt: null,
      };
      const post = async (tenant: string, id: string, points: number): Promise<void> => {
        const scope = { organizationId: tenant, beneficiaryUserId, issuanceId: id };
        const rule = {
          organizationId: tenant,
          ruleId,
          source: 'FIXTURE',
          status: 'ACTIVE',
          kind,
          validFrom: issuedAt,
          validTo: null,
          points: 50,
          periodType: 'MONTH',
          periodCap: 80,
        };
        const usage = {
          organizationId: tenant,
          beneficiaryUserId,
          ruleId,
          periodKey: '2026-03',
          usedPoints: 0,
        };
        readIssuance.mockResolvedValueOnce({ ...issued, ...scope });
        await expect(
          runWithContext(system(tenant), () =>
            simulation.simulate(scope, { rule, usage }, new Date(issuedAt)),
          ),
        ).resolves.toStrictEqual({
          status: 'SIMULATED',
          addedPoints: points,
          frozenPoints: points,
        });
      };
      await post(organizationId, activeId, 50);
      await post(organizationId, issuanceId, 30);
      await post(foreign, issuanceId, 50);
      expect(readIssuance.mock.calls).toStrictEqual([
        [organizationId, activeId],
        [organizationId, issuanceId],
        [foreign, issuanceId],
      ]);
      readIssuance.mockClear();

      const buyer = reader(app);
      const otherTenant = reader(app, foreign);
      const peer = reader(app, organizationId, 'USR-PEER');
      const supplier = reader(app, organizationId, beneficiaryUserId, 'SUPPLIER');
      await request(app.getHttpServer()).get(path).expect(401);
      await request(app.getHttpServer()).post(statementPath).send({ issuanceId }).expect(401);
      await supplier.history().expect(403);
      await supplier.statement().expect(403);
      await otherTenant.history().set('X-Organization-Id', organizationId).expect(403);
      await otherTenant.statement().set('X-Organization-Id', organizationId).expect(403);
      await buyer.history().query({ organizationId: foreign }).expect(400);
      await buyer.statement().send({ organizationId: foreign }).expect(400);
      await peer.statement().expect('Cache-Control', 'private, no-store').expect(200, {
        source: 'FIXTURE',
        statement: null,
      });
      await peer.history().expect(200, {
        source: 'FIXTURE',
        history: [],
        summary: { originalPoints: '0', compensationPoints: '0', remainingPoints: '0' },
      });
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
          simulation.deliverRevocation({ organizationId, issuanceId }, asOf),
        );
      readIssuance.mockRejectedValueOnce(new Error('private owner outage'));
      await expect(sweep()).resolves.toStrictEqual({
        items: [{ issuanceId, status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' }],
        retryPage: { cursor: activeId, limit: 1 },
      });
      await buyer.history().expect(200, original);
      await buyer.statement().expect(200, before);
      expect(readIssuance.mock.calls).toStrictEqual([[organizationId, issuanceId]]);

      const revoked = {
        ...issued,
        organizationId,
        issuanceId,
        status: 'REVOKED',
        revokedAt,
      };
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
      const checkBalances = async (): Promise<void> => {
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
      await checkBalances();
      expect(readIssuance.mock.calls).toStrictEqual([
        [organizationId, issuanceId],
        [organizationId, issuanceId],
        [organizationId, issuanceId],
        [organizationId, issuanceId],
        [organizationId, issuanceId],
      ]);
    } finally {
      await app.close();
    }
    expect(enqueue).not.toHaveBeenCalled();
    expect(databaseAccess).not.toHaveBeenCalled();
  });
});
