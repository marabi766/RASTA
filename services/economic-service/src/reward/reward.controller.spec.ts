import 'reflect-metadata';
import { VersioningType } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { parseProcurementProfile } from '@rasta/contracts/dist/common/procurement-profile';
import profiles from '@rasta/contracts/src/common/__tests__/procurement-profiles.json';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  RequestContextMiddleware,
  RolesGuard,
} from '@rasta/nest-common';
import request from 'supertest';
import { LegacyRewardService } from '../../test/legacy-rewards.fixture';
import { PrismaService } from '../prisma/prisma.service';
import { IdempotentAnswer, IdempotencyStore } from '../shared/idempotency';
import { ENV } from '../tokens';
import {
  createParticipationRuleSchema,
  createRecognitionRuleSchema,
  createRewardRuleSchema,
  legacyCreateRewardRuleSchema,
} from './dto';
import { ParticipationService } from './participation.service';
import { RecognitionService } from './recognition.service';
import { RewardController } from './reward.controller';
import { RewardService } from './reward.service';

const root = '/v1/rewards';
const key = 'reward-profile-key';
const rule = { triggerEvent: 'USAGE_RECORDED', points: 2 };
const receipt = { id: 'retained-rule' };
const profile = (...modules: string[]): string => JSON.stringify({ provinceId: 'test', modules });

async function start(raw?: string, Service: typeof RewardService = RewardService) {
  const tokenVerifier = {
    verifyUserToken: async (sub: string) => {
      const organizationId = sub === 'other' ? 'ORG_B' : 'ORG_A';
      const roles =
        sub === 'driver'
          ? ['DRIVER']
          : sub === 'auditor'
            ? ['SYSTEM_ADMIN', 'AUDITOR']
            : ['SYSTEM_ADMIN'];
      return {
        sub,
        rastaUserId: 'USR_' + sub,
        organizationId,
        organizationIds: [organizationId],
        organizationRoles: roles.map((role) => organizationId + ':' + role),
        roles,
        username: 'test',
        expiresAt: Date.now() + 60_000,
      };
    },
  };
  const snapshot = {
    $queryRaw: jest.fn().mockResolvedValue([{ now: new Date() }]),
    participationRule: { findFirst: jest.fn().mockResolvedValue(null) },
    recognitionRule: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const db = {
    $transaction: (read: (tx: typeof snapshot) => Promise<unknown>) => read(snapshot),
    rewardRule: { findMany: jest.fn().mockResolvedValue([]) },
    participationRule: { findMany: jest.fn().mockResolvedValue([]) },
    recognitionRule: { findMany: jest.fn().mockResolvedValue([]) },
    rewardBalance: { findUnique: jest.fn().mockResolvedValue(null) },
    reward: { findMany: jest.fn().mockResolvedValue([]) },
    idempotencyKey: { findUnique: jest.fn() },
  };
  const storage = jest.fn(() => db);
  const module = await Test.createTestingModule({
    controllers: [RewardController],
    providers: [
      { provide: RewardService, useClass: Service },
      ParticipationService,
      RecognitionService,
      IdempotencyStore,
      AllExceptionsFilter,
      { provide: ENV, useValue: { RASTA_PROVINCE_PROFILE: parseProcurementProfile(raw) } },
      {
        provide: PrismaService,
        useValue: {
          get client() {
            return storage();
          },
        },
      },
      { provide: AUTH_OPTIONS, useValue: { serviceName: 'economic-service', tokenVerifier } },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
      {
        provide: EXCEPTION_FILTER_LOGGER,
        useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
    ],
  })
    .useMocker(() => ({}))
    .compile();
  const store = module.get(IdempotencyStore);
  db.idempotencyKey.findUnique.mockResolvedValue({
    expiresAt: new Date(Date.now() + 60_000),
    actorHash: store.hash({ authType: 'USER', issuer: null, subject: 'admin' }),
    requestHash: store.hash(legacyCreateRewardRuleSchema.parse(rule)),
    state: 'COMPLETED',
    responseBody: receipt,
    responseStatus: 201,
  });
  const replay = jest.spyOn(store, 'replayLegacy');
  const run = jest.spyOn(store, 'run');
  const app = module.createNestApplication({ logger: false });
  app.enableVersioning({ type: VersioningType.URI });
  app.useGlobalFilters(module.get(AllExceptionsFilter));
  const context = new RequestContextMiddleware();
  app.use(context.use.bind(context));
  await app.init();

  const api = (actor: string) =>
    request.agent(app.getHttpServer()).set('Authorization', 'Bearer ' + actor);
  return { app, api, storage, replay, run, db };
}

describe('reward module selection', () => {
  let harness: Awaited<ReturnType<typeof start>>;
  afterEach(async () => {
    await harness.app.close();
  });

  it.each([
    ...profiles.duplicateKeys.map<[string, string]>((raw, index) => [
      `duplicate key ${index}`,
      raw,
    ]),
    ['procurement only', profile('procurement')],
    ['missing', undefined],
    ['malformed', '{'],
    ['duplicate opt-in', profile('rewards', 'rewards')],
    ['missing inventory', profile('parts', 'return-shipments', 'rewards')],
    ['missing parts', profile('inventory', 'return-shipments', 'rewards')],
  ])('denies the entire API before storage or key access (%s)', async (_, raw) => {
    harness = await start(raw);
    const admin = harness.api('admin').set('Idempotency-Key', key);
    const responses = [
      await admin.get(root + '/me'),
      await admin.get(root + '/me/participation'),
      await admin.get(root + '/me/recognition'),
      await admin.get(root + '/rules'),
      await admin.get(root + '/participation-rules'),
      await admin.get(root + '/recognition-rules'),
      await admin.post(root + '/rules').send(rule),
      await admin.post(root + '/participation-rules').send({
        expectedCurrentVersion: 0,
        windowDays: 7,
        contributions: [{ triggerEvent: 'USAGE_RECORDED', weight: 1 }],
      }),
      await admin.post(root + '/recognition-rules').send({
        expectedCurrentVersion: 0,
        basis: 'REWARD_POINTS_CUMULATIVE',
        levels: [{ name: 'یک', threshold: 1 }],
        badges: [],
      }),
      await admin.patch(root + '/rules/RUL_1').send({ label: 'نمونه' }),
      await harness
        .api('admin')
        .post(root + '/rules')
        .send(rule),
    ];
    expect(responses.map((response) => response.status)).toEqual(responses.map(() => 403));
    for (const response of responses) expect(response.text).not.toContain('profile-probe');
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.replay).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
  });

  it('keeps authentication, role, auditor and tenant checks ahead of access when enabled', async () => {
    harness = await start(profile('procurement', 'inventory', 'rewards'));
    const { api, app, storage, replay, run } = harness;
    await request(app.getHttpServer())
      .get(root + '/me')
      .expect(401);
    await api('admin')
      .get(root + '/me')
      .set('x-organization-id', 'ORG_B')
      .expect(403);
    await api('auditor')
      .get(root + '/me')
      .expect(403);
    for (const path of ['/rules', '/participation-rules', '/recognition-rules']) {
      await api('driver')
        .get(root + path)
        .expect(403);
      await api('driver')
        .post(root + path)
        .set('Idempotency-Key', key)
        .send(rule)
        .expect(403);
    }
    await api('driver')
      .patch(root + '/rules/RUL_1')
      .send({ label: 'نمونه' })
      .expect(403);
    expect(storage).not.toHaveBeenCalled();
    expect(replay).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('scopes enabled standing to the authenticated person in the acting tenant', async () => {
    harness = await start(profile('inventory', 'rewards'));
    const { api, db } = harness;
    for (const [actor, organizationId] of [
      ['driver', 'ORG_A'],
      ['other', 'ORG_B'],
    ] as const) {
      await api(actor)
        .get(root + '/me')
        .expect(200);
      const scope = { organizationId, userId: 'USR_' + actor };
      expect(db.rewardBalance.findUnique).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { organizationId_userId: scope } }),
      );
      expect(db.reward.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: scope }),
      );
      for (const path of ['/me/participation', '/me/recognition']) {
        const response = await api(actor)
          .get(root + path)
          .expect(200);
        expect(response.body).toMatchObject(scope);
      }
    }
  });

  it('lets enabled admins list rule versions and only applicable reward rules', async () => {
    harness = await start(profile('procurement', 'rewards'));
    const { api, db } = harness;
    for (const path of ['/rules', '/participation-rules', '/recognition-rules']) {
      await api('other')
        .get(root + path)
        .expect(200, { items: [] });
    }
    expect(db.rewardRule.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { OR: [{ organizationId: null }, { organizationId: 'ORG_B' }] },
      }),
    );
  });

  it('refuses rule activation and retained success receipts before storage even for an opted-in admin', async () => {
    harness = await start(profile('rewards'));
    const { api, app, storage, replay, run } = harness;
    const admin = api('admin').set('Idempotency-Key', key);
    const participation = {
      expectedCurrentVersion: 0,
      windowDays: 7,
      contributions: [{ triggerEvent: 'USAGE_RECORDED', weight: 1 }],
    };
    const recognition = {
      expectedCurrentVersion: 0,
      basis: 'REWARD_POINTS_CUMULATIVE',
      levels: [{ name: 'یک', threshold: 1 }],
      badges: [],
    };
    const unavailable = 'تا زمان تأیید رویدادهای مجاز';
    for (const response of [
      await admin.post(root + '/rules').send(rule),
      await admin
        .post(root + '/rules')
        .send({ ...rule, triggerEvent: 'MAINTENANCE_COMPLETED', creditPerPointMinor: '10' }),
      await admin.post(root + '/participation-rules').send(participation),
      await admin.post(root + '/recognition-rules').send(recognition),
      await admin.patch(root + '/rules/RUL_1').send({ status: 'ACTIVE' }),
      await admin.patch(root + '/rules/RUL_1').send({ validTo: null }),
    ]) {
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ message: expect.stringContaining(unavailable) });
    }

    const rewards = app.get(RewardService);
    const store = jest.fn();
    await expect(
      rewards.createRule(createRewardRuleSchema.parse(rule), new IdempotentAnswer(store, store)),
    ).rejects.toThrow(unavailable);
    await expect(rewards.updateRule('RUL_1', { status: 'ACTIVE' })).rejects.toThrow(unavailable);
    await expect(
      app
        .get(ParticipationService)
        .createRule(
          createParticipationRuleSchema.parse(participation),
          new IdempotentAnswer(store, store),
        ),
    ).rejects.toThrow(unavailable);
    await expect(
      app
        .get(RecognitionService)
        .createRule(
          createRecognitionRuleSchema.parse(recognition),
          new IdempotentAnswer(store, store),
        ),
    ).rejects.toThrow(unavailable);
    expect(store).not.toHaveBeenCalled();
    expect(storage).not.toHaveBeenCalled();
    expect(replay).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('legacy engine control allows replay only under the scoped key, original actor and body', async () => {
    harness = await start(profile('rewards'), LegacyRewardService);
    const { api, db, run } = harness;
    const post = (actor: string) =>
      api(actor)
        .post(root + '/rules')
        .set('Idempotency-Key', key);
    await post('admin').send(rule).expect(201, receipt);
    expect(db.idempotencyKey.findUnique).toHaveBeenCalledWith({
      where: {
        organizationId_endpoint_key: {
          organizationId: 'ORG_A',
          endpoint: 'POST /v1/rewards/rules',
          key,
        },
      },
    });
    await post('second').send(rule).expect(409);
    await post('admin')
      .send({ ...rule, points: 3 })
      .expect(409);
    expect(run).not.toHaveBeenCalled();
  });
});
