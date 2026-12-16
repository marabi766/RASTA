import { VersioningType, type INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  RequestContextMiddleware,
  RolesGuard,
} from '@rasta/nest-common';
import request from 'supertest';
import { OrderReturnsController } from '../returns/return.controller';
import { ReturnService } from '../returns/return.service';
import { IdempotencyStore } from '../shared/idempotency';
import { OrderSagaClient } from '../temporal/saga.client';
import { ENV } from '../tokens';
import { OrderController } from './order.controller';
import { OrderService } from './order.service';

const buyer = 'PROCUREMENT_USER';
const supplier = 'SUPPLIER';
const placement = { lines: [{ offerId: 'OFR_1', offerVersion: 1, quantity: 2 }] };
const reason = 'The delivered parts do not match the order.';
const disabled = JSON.stringify({ provinceId: 'test', modules: ['insurance'] });
const enabled = JSON.stringify({ provinceId: 'region:01', modules: ['parts'] });

// Exercise the service port without a gateway. Only token verification and downstream
// calls are doubles. Nest still applies request context, authentication, roles and DTOs.
describe('direct order HTTP access', () => {
  const env = { RASTA_PROVINCE_PROFILE: disabled };
  const orders = { list: jest.fn(), get: jest.fn(), place: jest.fn() };
  const returns = { request: jest.fn() };
  const store = { run: jest.fn(), execute: jest.fn() };
  const saga = { start: jest.fn(), signal: jest.fn() };
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [OrderController, OrderReturnsController],
      providers: [
        { provide: ENV, useValue: env },
        { provide: OrderService, useValue: orders },
        { provide: ReturnService, useValue: returns },
        { provide: IdempotencyStore, useValue: store },
        { provide: OrderSagaClient, useValue: saga },
        {
          provide: AUTH_OPTIONS,
          useValue: {
            serviceName: 'marketplace-service',
            tokenVerifier: {
              verifyUserToken: async (role: string) => ({
                sub: 'test-user',
                rastaUserId: 'USR_TEST',
                organizationId: 'ORG_TEST',
                organizationIds: ['ORG_TEST'],
                organizationRoles: [`ORG_TEST:${role}`],
                roles: [role],
                expiresAt: Date.now() + 60_000,
              }),
            },
          },
        },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
        {
          provide: EXCEPTION_FILTER_LOGGER,
          useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI });
    const context = new RequestContextMiddleware();
    app.use(context.use.bind(context));
    await app.init();
  });

  afterAll(async () => app.close());

  beforeEach(() => {
    jest.clearAllMocks();
    env.RASTA_PROVINCE_PROFILE = disabled;
  });

  it.each([
    {
      path: '',
      role: buyer,
      body: placement,
      profile: '{"provinceId":"a","modules":["procurement"],"mod\\u0075les":["parts"]}',
    },
    { path: '', role: buyer, profile: '{"provinceId":"\\ud800","modules":["parts"]}' },
    { path: '', role: buyer },
    { path: '/ORD_1', role: supplier },
    { path: '', role: buyer, body: placement },
    { path: '/ORD_1/confirm', role: supplier, body: {} },
    { path: '/ORD_1/fulfill', role: supplier, body: { trackingReference: 'WAYBILL-1' } },
    { path: '/ORD_1/confirm-receipt', role: buyer, body: {} },
    { path: '/ORD_1/disputes', role: buyer, body: { reason } },
    {
      path: '/ORD_1/disputes/resolve',
      role: 'SYSTEM_ADMIN',
      body: {
        disputeId: 'DSP_01JAAAAAAAAAAAAAAAAAAAAAAA',
        outcome: 'REFUND',
        resolution: 'The supplier agreed to take the parts back.',
        responsibility: 'SUPPLIER',
      },
    },
    { path: '/ORD_1/cancel', role: buyer, body: { reason } },
    { path: '/ORD_1/reviews', role: buyer, body: { rating: 5 } },
    {
      path: '/ORD_1/returns',
      role: buyer,
      body: { reason, lines: [{ orderLineId: 'LINE_1', quantity: 1 }] },
    },
  ])('blocks $role on /orders$path (#$#)', async ({ path, role, body, profile }) => {
    env.RASTA_PROVINCE_PROFILE = profile ?? disabled;
    const url = '/v1/orders' + path;
    const client = request(app.getHttpServer());
    const call = body
      ? client.post(url).set('Idempotency-Key', 'test-order-request').send(body)
      : client.get(url);
    const response = await call
      .set('Authorization', 'Bearer ' + role)
      .set('X-Rasta-Province-Profile', enabled)
      .expect(403);
    expect(response.body).toMatchObject({
      code: 'FORBIDDEN',
      message: 'Parts orders are disabled for this deployment',
    });
    for (const effect of Object.values({ ...orders, ...returns, ...store, ...saga })) {
      expect(effect).not.toHaveBeenCalled();
    }
  });

  it('rejects a foreign organization before lookup or replay when parts is selected', async () => {
    env.RASTA_PROVINCE_PROFILE = enabled;
    const response = await request(app.getHttpServer())
      .post('/v1/orders')
      .set('Authorization', 'Bearer ' + buyer)
      .set('X-Organization-Id', 'ORG_FOREIGN')
      .set('Idempotency-Key', 'test-order-request')
      .send(placement)
      .expect(403);
    expect(response.body).toMatchObject({ code: 'TENANT_MISMATCH' });
    expect(response.text).not.toContain('ORG_FOREIGN');
    expect(store.run).not.toHaveBeenCalled();
    expect(orders.place).not.toHaveBeenCalled();
    expect(saga.start).not.toHaveBeenCalled();
  });

  it('keeps authentication and roles mandatory when parts is selected', async () => {
    env.RASTA_PROVINCE_PROFILE =
      '{"mod\\u0075les":["parts"],"province\\u0049d":"نمونه:\\ud83d\\ude80"}';
    const client = request(app.getHttpServer());
    await client.get('/v1/orders').expect(401);
    await client
      .post('/v1/orders')
      .set('Authorization', 'Bearer ' + supplier)
      .send(placement)
      .expect(403);
    expect(store.run).not.toHaveBeenCalled();
    orders.list.mockResolvedValueOnce({ items: [], nextCursor: null });
    await client
      .get('/v1/orders')
      .set('Authorization', 'Bearer ' + buyer)
      .expect(200, { items: [], nextCursor: null });
    expect(orders.list).toHaveBeenCalledTimes(1);
  });
});
