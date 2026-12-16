import 'reflect-metadata';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  AllExceptionsFilter,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  RastaError,
  RolesGuard,
  runWithContext,
  type RequestContext,
} from '@rasta/nest-common';
import request from 'supertest';
import {
  ECONOMIC_TEST_SOURCE,
  provinceJson,
  PURCHASING_PROVINCE,
  TEST_PROVINCE,
} from '../test/province';
import { AppModule } from './app.module';
import { loadEconomicEnv } from './config/env';
import { PrismaService } from './prisma/prisma.service';
import { ProvinceGuard } from './province.guard';
import { ParticipationService } from './reward/participation.service';
import { RecognitionService } from './reward/recognition.service';
import { RewardController } from './reward/reward.controller';
import { RewardService } from './reward/reward.service';
import { IdempotencyStore } from './shared/idempotency';
import { ENV, PAYMENT_PROVIDER } from './tokens';
import { TransactionController } from './transaction/transaction.controller';
import { TransactionService } from './transaction/transaction.service';

it('checks deployment access after authentication and roles', () => {
  const providers: { provide?: unknown; useClass?: unknown }[] = Reflect.getMetadata(
    'providers',
    AppModule,
  );
  expect(providers.filter((p) => p.provide === APP_GUARD).map((p) => p.useClass)).toEqual([
    AuthGuard,
    RolesGuard,
    ProvinceGuard,
  ]);
});

const actor: RequestContext = {
  organizationId: 'org-test',
  organizationIds: ['org-test'],
  userId: 'user-test',
  correlationId: 'test',
  requestId: 'test',
  roles: ['SYSTEM_ADMIN'],
  authType: 'USER',
  issuer: 'test',
  subject: 'user-test',
  startedAt: 0,
};
const rule = { triggerEvent: 'USAGE_RECORDED', points: 1, rewardType: 'POINTS', status: 'ACTIVE' };
const order = {
  transactionType: 'MARKETPLACE_ORDER',
  sourceType: 'ORDER',
  sourceReference: 'test-order',
  grossAmountMinor: '1',
  holdFunds: true,
  holdNotAfter: '2100-01-01T00:00:00.000Z',
};
const key = 'province-test-key';

describe.each([
  { name: 'parts', json: provinceJson('parts'), parts: true, rewards: false },
  { name: 'rewards', json: provinceJson('rewards'), parts: false, rewards: true },
  { name: 'purchasing', json: PURCHASING_PROVINCE, parts: true, rewards: false },
  { name: 'mixed', json: TEST_PROVINCE, parts: true, rewards: true },
  { name: 'RFQ', json: provinceJson('procurement', 'rfq'), parts: false, rewards: false },
  { name: 'grouped demands only', json: provinceJson('procurement'), parts: false, rewards: false },
])('$name deployment', ({ json, parts, rewards }) => {
  let app: INestApplication;
  let store: IdempotencyStore;
  let caller: RequestContext;
  // Stop new work at the domain boundary. No payment, grant or transaction is simulated.
  const create = jest.fn().mockRejectedValue(RastaError.notFound('Transaction'));
  const creationReplayEvidence = jest.fn().mockRejectedValue(RastaError.notFound('Transaction'));
  const assertNoCreationForKey = jest.fn().mockResolvedValue(undefined);
  const createRule = jest.fn().mockRejectedValue(RastaError.notFound('Rule'));
  const listRules = jest.fn().mockResolvedValue([]);
  const findUnique = jest.fn();

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [TransactionController, RewardController],
      providers: [
        {
          provide: ENV,
          useValue: loadEconomicEnv({ ...ECONOMIC_TEST_SOURCE, RASTA_PROVINCE_PROFILE: json }),
        },
        { provide: PAYMENT_PROVIDER, useValue: { simulated: true } },
        TransactionService,
        RewardService,
        { provide: ParticipationService, useValue: {} },
        { provide: RecognitionService, useValue: {} },
        { provide: PrismaService, useValue: { client: { idempotencyKey: { findUnique } } } },
        IdempotencyStore,
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: ProvinceGuard },
        {
          provide: EXCEPTION_FILTER_LOGGER,
          useValue: { warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
        },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    Object.assign(module.get(TransactionService), {
      create,
      creationReplayEvidence,
      assertNoCreationForKey,
    });
    Object.assign(module.get(RewardService), { createRule, listRules });
    app = module.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI });
    app.use((_req: unknown, _res: unknown, next: () => void) => runWithContext(caller, next));
    store = module.get(IdempotencyStore);
    await app.init();
  });

  beforeEach(() => {
    caller = actor;
    findUnique.mockReset().mockResolvedValue(null);
    jest.spyOn(store, 'claim').mockResolvedValue({ kind: 'PROCEED', token: 'test' });
    jest.spyOn(store, 'release').mockResolvedValue(undefined);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => app.close());

  it.each([false, true])(
    'gates an order before the key and retains object checks (replay %s)',
    async (replay) => {
      caller = { ...actor, authType: 'SERVICE', callerService: 'marketplace-service', roles: [] };
      if (replay) {
        jest
          .mocked(store.claim)
          .mockResolvedValue({ kind: 'REPLAY', status: 201, body: { id: 'outside-tenant' } });
      }
      const response = await request(app.getHttpServer())
        .post('/v1/transactions')
        .set('Idempotency-Key', key)
        .send(order)
        .expect(parts ? 404 : 403);
      expect(response.text).not.toContain('outside-tenant');
      expect(store.claim).toHaveBeenCalledTimes(parts ? 1 : 0);
      expect(create).toHaveBeenCalledTimes(parts && !replay ? 1 : 0);
      expect(creationReplayEvidence).toHaveBeenCalledTimes(parts && replay ? 1 : 0);
      if (parts && replay)
        expect(creationReplayEvidence).toHaveBeenCalledWith(
          key,
          expect.objectContaining({
            transactionType: order.transactionType,
            sourceReference: order.sourceReference,
          }),
        );
    },
  );

  it.each([false, true])(
    'checks stored refusals without amount disclosure (tampered %s)',
    async (tampered) => {
      caller = { ...actor, authType: 'SERVICE', callerService: 'marketplace-service', roles: [] };
      const refusal = 'HOLD_DEADLINE_PASSED';
      const storedAmount = '987654321';
      jest.mocked(store.claim).mockResolvedValue({
        kind: 'REPLAY',
        status: 422,
        body: tampered ? { refusal, grossAmountMinor: storedAmount } : { refusal },
      });
      const response = await request(app.getHttpServer())
        .post('/v1/transactions')
        .set('Idempotency-Key', key)
        .send(order)
        .expect(parts ? (tampered ? 500 : 422) : 403);
      expect(assertNoCreationForKey).toHaveBeenCalledTimes(parts && !tampered ? 1 : 0);
      if (parts && !tampered) expect(response.body.code).toBe(refusal);
      else expect(response.text).not.toContain(refusal);
      expect(response.text).not.toContain(storedAmount);
      expect(store.claim).toHaveBeenCalledTimes(parts ? 1 : 0);
      expect(create).not.toHaveBeenCalled();
      expect(creationReplayEvidence).not.toHaveBeenCalled();
    },
  );

  it('does not let even a system administrator claim an ORDER key', async () => {
    await request(app.getHttpServer())
      .post('/v1/transactions')
      .set('Idempotency-Key', key)
      .send(order)
      .expect(parts ? 400 : 403);
    expect(store.claim).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('checks the module before reading reward rules', async () => {
    await request(app.getHttpServer())
      .get('/v1/rewards/rules')
      .expect(rewards ? 200 : 403);
    expect(listRules).toHaveBeenCalledTimes(rewards ? 1 : 0);
  });

  it.each(['new', 'current', 'legacy', 'legacy-other-actor'])(
    'blocks %s reward writes before either key lookup',
    async (mode) => {
      const body = { id: 'stored-rule' };
      const legacy = mode === 'legacy' || mode === 'legacy-other-actor';
      if (legacy) {
        findUnique.mockResolvedValueOnce({
          expiresAt: new Date('2100-01-01'),
          state: 'COMPLETED',
          responseStatus: 201,
          responseBody: body,
          requestHash: store.hash(rule),
          actorHash: store.hash({
            authType: actor.authType,
            issuer: actor.issuer,
            subject: mode === 'legacy-other-actor' ? 'other-user' : actor.subject,
          }),
        });
      }
      if (mode === 'current') {
        jest.mocked(store.claim).mockResolvedValue({ kind: 'REPLAY', status: 201, body });
      }
      const response = await request(app.getHttpServer())
        .post('/v1/rewards/rules')
        .set('Idempotency-Key', key)
        .send(rule)
        .expect(403);
      expect(findUnique).not.toHaveBeenCalled();
      expect(store.claim).not.toHaveBeenCalled();
      expect(createRule).not.toHaveBeenCalled();
      expect(response.text).not.toContain(body.id);
    },
  );

  it('blocks unverified procurement origination and rejects unauthorized reward administrators', async () => {
    await request(app.getHttpServer())
      .post('/v1/transactions')
      .set('Idempotency-Key', key)
      .send({ transactionType: 'PROCUREMENT_ORDER', grossAmountMinor: '1' })
      .expect(403);
    expect(create).not.toHaveBeenCalled();
    caller = { ...actor, roles: ['OPERATOR'] };
    await request(app.getHttpServer())
      .post('/v1/rewards/rules')
      .set('Idempotency-Key', key)
      .send(rule)
      .expect(403);
    expect(findUnique).not.toHaveBeenCalled();
    expect(store.claim).not.toHaveBeenCalled();
  });
});
