import 'reflect-metadata';
import { VersioningType } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { EnvValidationError, loadProvinceProfile } from '@rasta/config';
import { DUPLICATE_PROFILE_KEYS } from '../../test/province';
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
import { Prisma, type IdempotencyKey } from '../generated/prisma';
import { LedgerService } from '../ledger/ledger.service';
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

const profile = (...modules: string[]): string => JSON.stringify({ provinceId: 'test', modules });

async function start(raw?: string, Service: typeof RewardService = RewardService) {
  // Probe the controller's fail-closed behavior even if boot validation is bypassed.
  let selection;
  try {
    selection = loadProvinceProfile({ RASTA_PROVINCE_PROFILE: raw });
  } catch (error) {
    if (!(error instanceof EnvValidationError)) throw error;
  }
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
        organizationRoles: [
          organizationId + ':' + (roles.includes('AUDITOR') ? 'AUDITOR' : 'DRIVER'),
        ],
        roles,
        username: 'test',
        expiresAt: Date.now() + 60_000,
      };
    },
  };
  let reservation: IdempotencyKey | undefined;
  const receipt = (): IdempotencyKey => {
    if (!reservation) throw new Error('Missing test reservation');
    return reservation;
  };
  function rules() {
    const findUnique = jest.fn();
    const create = jest.fn().mockImplementation(({ data }) => {
      const row = { ...data, createdAt: new Date(), updatedAt: new Date() };
      findUnique.mockResolvedValue(row);
      return row;
    });
    return {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique,
      create,
    };
  }
  const rewardRule = rules();
  const snapshot = {
    $queryRaw: jest.fn().mockResolvedValue([{ now: new Date() }]),
    participationRule: rules(),
    recognitionRule: rules(),
    rewardRule: { ...rewardRule, findFirst: rewardRule.findUnique },
    rewardRuleStatusHistory: { create: jest.fn() },
    outboxMessage: { findMany: jest.fn() },
    idempotencyKey: {
      findUnique: jest.fn(() => reservation ?? null),
      findUniqueOrThrow: jest.fn(receipt),
      create: jest.fn().mockImplementation(({ data }) => {
        if (reservation)
          throw new Prisma.PrismaClientKnownRequestError('duplicate', {
            code: 'P2002',
            clientVersion: 'test',
          });
        reservation = { ...data, createdAt: new Date() };
        return reservation;
      }),
      updateMany: jest.fn().mockImplementation(({ data }) => {
        Object.assign(receipt(), data);
        return { count: 1 };
      }),
      deleteMany: jest.fn(),
    },
  };
  const enqueue = jest.fn().mockImplementation((_tx, input) => {
    snapshot.outboxMessage.findMany.mockResolvedValue([
      { aggregateId: input.aggregateId, payload: { ...input, tenantId: input.organizationId } },
    ]);
  });
  const db = {
    ...snapshot,
    $transaction: (read: (tx: typeof snapshot) => Promise<unknown>) => read(snapshot),
    rewardBalance: { findUnique: jest.fn().mockResolvedValue(null) },
    reward: { findMany: jest.fn().mockResolvedValue([]) },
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
      {
        provide: ENV,
        useValue: {
          ECONOMIC_IDEMPOTENCY_TTL_HOURS: 24,
          RASTA_PROVINCE_PROFILE: selection,
        },
      },
      { provide: LedgerService, useValue: { enqueue } },
      {
        provide: PrismaService,
        useValue: {
          transaction: db.$transaction,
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
  expect(module.get(RewardService).moduleEnabled).toBe(
    selection?.modules.includes('rewards') === true,
  );
  const store = module.get(IdempotencyStore);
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
  return { app, api, storage, replay, run, db, receipt, enqueue, store };
}

describe('reward module selection', () => {
  let harness: Awaited<ReturnType<typeof start>>;
  afterEach(async () => {
    await harness.app.close();
  });

  it.each([
    ...DUPLICATE_PROFILE_KEYS.map<[string, string]>((raw, index) => [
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

  const paid = {
    ...rule,
    creditPerPointMinor: '10',
    organizationId: 'ORG-TARGET',
    validFrom: '2027-01-01T12:00:00.000Z',
  };
  const condition = { field: 'hours', op: 'gte', value: '7.5' };
  it.each([
    [
      '/recognition-rules',
      { ...recognition, label: 'الف\r\nدوم' },
      'recognitionRule',
      { levels: [] },
      false,
    ],
    [
      '/participation-rules',
      { ...participation, label: 'الف\r\nدوم' },
      'participationRule',
      { windowDays: 9 },
      false,
    ],
    ['/rules', paid, 'rewardRule', { creditPerPointMinor: '999' }, false],
    ['/rules', paid, 'rewardRule', { organizationId: 'ORG_B' }, true],
    [
      '/rules',
      { ...rule, condition },
      'rewardRule',
      { condition: { ...condition, private: 'hidden' } },
      false,
    ],
  ] as const)(
    'checks the committed %s receipt (body %j, table %s, substitution %j, legacy %s)',
    async (path, body, table, substitution, legacy) => {
      harness = await start(profile('rewards'), LegacyRewardService);
      const { api, db, receipt, enqueue, store } = harness;
      const post = (actor = 'admin') =>
        api(actor)
          .post(root + path)
          .set('Idempotency-Key', key);
      const first = await post().send(body).expect(201);
      const record = receipt();
      const row = await db[table].findUnique();
      if (legacy) {
        record.requestHash = store.hash(legacyCreateRewardRuleSchema.parse(body));
        record.claimToken = null;
        const input = enqueue.mock.calls[0][1];
        const event = {
          aggregateId: input.aggregateId,
          payload: {
            tenantId: input.organizationId,
            eventName: input.eventName,
            aggregateId: input.aggregateId,
            payload: input.payload,
          },
        };
        db.outboxMessage.findMany.mockResolvedValue([event]);
        db.outboxMessage.findMany.mockResolvedValueOnce([event, event]);
        await post().send(body).expect(409);
      }
      await post().send(body).expect(201, first.body);
      expect(db.idempotencyKey.findUnique).toHaveBeenCalledWith({
        where: {
          organizationId_endpoint_key: {
            organizationId: 'ORG_A',
            endpoint: 'POST ' + root + path,
            key,
          },
        },
      });
      if (table !== 'rewardRule') {
        await post()
          .send({ ...body, label: 'الف\nدوم' })
          .expect(201, first.body);
        const changed = { ...row, label: 'different' };
        db[table].findUnique.mockResolvedValueOnce(changed);
        record.responseBody = { ...first.body, label: changed.label };
        await post().send(body).expect(409);
        record.responseBody = first.body;
      } else {
        if (!legacy) {
          const token = record.claimToken;
          record.claimToken = 'different';
          await post().send(body).expect(409);
          record.claimToken = token;
        }
        if ('validFrom' in body) {
          await post()
            .send({ ...body, validFrom: '2027-01-01T12:00Z', creditPerPointMinor: '0010' })
            .expect(201, first.body);
        }
        db.rewardRule.findFirst.mockResolvedValue({
          ...row,
          label: 'later',
          status: 'INACTIVE',
          updatedBy: 'another',
          updatedAt: new Date(),
        });
        db.outboxMessage.findMany.mockResolvedValueOnce([]);
        if (!legacy) db.outboxMessage.findMany.mockResolvedValueOnce([]);
        await post().send(body).expect(409);
        await post()
          .send({ ...body, points: 3 })
          .expect(409);
      }
      record.responseBody = { ...first.body, private: 'hidden' };
      await post().send(body).expect(201, first.body);
      for (const change of [{ id: 'substituted' }, { createdBy: 'another' }, substitution]) {
        record.responseBody = { ...first.body, ...change, private: 'hidden' };
        const error = await post().send(body).expect(409);
        expect(error.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
        expect(error.text).not.toContain('hidden');
      }
      record.responseBody = first.body;
      await post('second').send(body).expect(409);
      await post('driver').send(body).expect(403);
      record.organizationId = 'ORG_B';
      await post().send(body).expect(409);
      record.organizationId = 'ORG_A';
      db[table].findUnique.mockResolvedValueOnce({ ...row, createdBy: 'another' });
      await post().send(body).expect(409);
      db[table].findUnique.mockResolvedValueOnce(null);
      await post().send(body).expect(409);
      record.actorHash = null;
      await post().send(body).expect(409);
      expect(db[table].create).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(db.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    },
  );
});
