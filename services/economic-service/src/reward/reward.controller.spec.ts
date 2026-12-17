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
  const revoked = new Set<string>();
  const tokenVerifier = {
    verifyUserToken: async (sub: string) => {
      const organizationId = sub === 'other' ? 'ORG-B' : 'ORG-A';
      const roles =
        sub === 'driver' || revoked.has(sub)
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
  const reservations = new Map<string, IdempotencyKey>();
  const address = ({
    organizationId,
    endpoint,
    key,
  }: Pick<IdempotencyKey, 'organizationId' | 'endpoint' | 'key'>): string =>
    JSON.stringify([organizationId, endpoint, key]);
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
    $queryRaw: jest.fn().mockImplementation(async (sql: TemplateStringsArray, id, tenant) => {
      if (sql.join('').includes('FROM reward_rule')) {
        const row = await rewardRule.findUnique();
        return row?.id === id && (row.organizationId === null || row.organizationId === tenant)
          ? [{ id }]
          : [];
      }
      return [{ now: new Date(), at: new Date() }];
    }),
    participationRule: rules(),
    recognitionRule: rules(),
    rewardRule: {
      ...rewardRule,
      findFirst: rewardRule.findUnique,
      findUniqueOrThrow: rewardRule.findUnique,
      update: jest.fn().mockImplementation(async ({ data }) => {
        const row = { ...(await rewardRule.findUnique()), ...data };
        rewardRule.findUnique.mockResolvedValue(row);
        return row;
      }),
    },
    rewardRuleStatusHistory: { create: jest.fn() },
    outboxMessage: { findMany: jest.fn() },
    idempotencyKey: {
      findUnique: jest
        .fn()
        .mockImplementation(
          ({ where }) => reservations.get(address(where.organizationId_endpoint_key)) ?? null,
        ),
      findUniqueOrThrow: jest.fn(receipt),
      create: jest.fn().mockImplementation(({ data }) => {
        if (reservations.has(address(data)))
          throw new Prisma.PrismaClientKnownRequestError('duplicate', {
            code: 'P2002',
            clientVersion: 'test',
          });
        reservation = { ...data, createdAt: new Date() };
        reservations.set(address(data), receipt());
        return reservation;
      }),
      updateMany: jest.fn().mockImplementation(({ data }) => {
        Object.assign(receipt(), data);
        return { count: 1 };
      }),
      deleteMany: jest.fn().mockImplementation(({ where }) => ({
        count: Number(reservations.delete(address(where))),
      })),
    },
  };
  const enqueue = jest.fn();
  const audits = () =>
    enqueue.mock.calls.map(([, input]) => ({
      aggregateId: input.aggregateId,
      payload: { ...input, tenantId: input.organizationId },
    }));
  snapshot.outboxMessage.findMany.mockImplementation(({ where }) =>
    audits().filter(
      ({ aggregateId, payload }) =>
        payload.tenantId === where.organizationId &&
        payload.eventName === where.eventName &&
        (!where.aggregateId || aggregateId === where.aggregateId) &&
        (!where.payload || payload.causationId === where.payload.equals),
    ),
  );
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
  return { app, api, storage, replay, run, db, receipt, enqueue, store, revoked, audits };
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
      .set('x-organization-id', 'ORG-B')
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
      ['driver', 'ORG-A'],
      ['other', 'ORG-B'],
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
        where: { OR: [{ organizationId: null }, { organizationId: 'ORG-B' }] },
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
  async function patchFixture(platform = false) {
    harness = await start(profile('rewards'), LegacyRewardService);
    const { api } = harness;
    const created = await api('admin')
      .post(root + '/rules')
      .set('Idempotency-Key', key)
      .send({ ...paid, organizationId: platform ? undefined : 'ORG-A' })
      .expect(201);
    const path = root + '/rules/' + created.body.id;
    const patch = (actor = 'admin', token = key, target = path) =>
      api(actor).patch(target).set('Idempotency-Key', token);
    const a = { status: 'INACTIVE', label: 'الف\r\nدوم', validTo: '2099-01-01T00:00:00Z' };
    const first = await patch().send(a).expect(200);
    const [, audit] = harness.audits();
    if (!audit) throw new Error('Missing PATCH event');
    return { ...harness, path, patch, a, first, audit, record: harness.receipt() };
  }

  it('replays PATCH A after B without rewriting the rule, the audit or status history', async () => {
    const { api, db, enqueue, patch, path, a, first, audit } = await patchFixture();
    await api('admin').patch(path).send(a).expect(400);
    expect(first.body).toMatchObject({
      ...a,
      validTo: '2099-01-01T00:00:00.000Z',
      creditPerPointMinor: '10',
    });
    expect(audit.payload.causationId).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(audit)).not.toContain(key);
    const b = { status: 'ACTIVE', label: 'ب', validTo: null };
    await patch('admin', 'reward-profile-B').send(b).expect(200);
    await patch()
      .send({ ...a, label: 'الف\nدوم', validTo: first.body.validTo })
      .expect(200, first.body);
    expect(db.outboxMessage.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'ORG-A',
          aggregateId: first.body.id,
          payload: { path: ['causationId'], equals: audit.payload.causationId },
        }),
      }),
    );
    expect(await db.rewardRule.findUnique()).toMatchObject(b);
    expect(db.rewardRule.update).toHaveBeenCalledTimes(2);
    expect(db.rewardRuleStatusHistory.create).toHaveBeenCalledTimes(3);
    expect(db.idempotencyKey.updateMany).toHaveBeenCalledTimes(3);
    expect(enqueue).toHaveBeenCalledTimes(3);
  });

  it('separates same-key platform updates by acting tenant', async () => {
    const { patch, a, first, db } = await patchFixture(true);
    const b = { label: 'ب' };
    const second = await patch('other').send(b).expect(200);
    expect(second.body).toMatchObject({ organizationId: null, updatedBy: 'USR_other', ...b });
    await patch().send(a).expect(200, first.body);
    await patch('other').send(b).expect(200, second.body);
    expect(db.rewardRule.update).toHaveBeenCalledTimes(2);
  });

  it('binds PATCH to the target, body and current actor and rejects a foreign tenant', async () => {
    const { patch, a, path, db } = await patchFixture();
    await patch().send({ label: 'ب' }).expect(409);
    await patch('admin', key, path + '2')
      .send(a)
      .expect(409);
    await patch('second').send(a).expect(409);
    await patch('other').send(a).expect(404);
    db.rewardRule.findFirst.mockResolvedValueOnce({
      ...(await db.rewardRule.findUnique()),
      organizationId: 'ORG-B',
    });
    await patch().send(a).expect(409);
    expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
  });

  it('requires unique, matching PATCH evidence and projects only verified fields', async () => {
    const { patch, a, db, audit, first, record } = await patchFixture();
    for (const change of [
      { causationId: 'wrong' },
      { tenantId: 'ORG-B' },
      { payload: { ...audit.payload.payload, changedBy: 'USR_other' } },
      {
        payload: {
          ...audit.payload.payload,
          after: { ...audit.payload.payload.after, points: 999 },
        },
      },
    ]) {
      db.outboxMessage.findMany.mockResolvedValueOnce([
        { ...audit, payload: { ...audit.payload, ...change } },
      ]);
      await patch().send(a).expect(409);
    }
    db.outboxMessage.findMany.mockResolvedValueOnce([audit, audit]);
    await patch().send(a).expect(409);
    db.outboxMessage.findMany.mockResolvedValueOnce([]);
    await patch().send(a).expect(409);
    record.responseBody = { ...first.body, creditPerPointMinor: '999', private: 'hidden' };
    const refused = await patch().send(a).expect(409);
    expect(refused.text).not.toContain('hidden');
    record.responseBody = { ...first.body, private: 'hidden' };
    await patch().send(a).expect(200, first.body);
    record.claimToken = null;
    await patch().send(a).expect(409);
    expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
  });

  it('checks revoked access, auditor status and award availability before PATCH replay', async () => {
    const { patch, a, app, run, revoked, db } = await patchFixture();
    run.mockClear();
    revoked.add('admin');
    await patch().send(a).expect(403);
    revoked.clear();
    await patch('auditor').send(a).expect(403);
    jest.spyOn(app.get(RewardService), 'grantsEnabled', 'get').mockReturnValue(false);
    await patch().send(a).expect(403);
    expect(run).not.toHaveBeenCalled();
    expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
  });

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
    ['/rules', paid, 'rewardRule', { organizationId: 'ORG-B' }, true],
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
            organizationId: 'ORG-A',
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
      record.organizationId = 'ORG-B';
      await post().send(body).expect(409);
      record.organizationId = 'ORG-A';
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
