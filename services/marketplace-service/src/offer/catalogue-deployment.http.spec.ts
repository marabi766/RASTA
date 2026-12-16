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
import { EventPublisher } from '../events/publisher';
import { PrismaService } from '../prisma/prisma.service';
import { IdempotencyStore } from '../shared/idempotency';
import { ENV } from '../tokens';
import { OfferController, ProductController } from './catalogue.controller';
import { CatalogueService } from './catalogue.service';

const disabled = JSON.stringify({ provinceId: 'test', modules: ['insurance'] });
const enabled = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
const buyer = 'PROCUREMENT_USER';
const seller = 'SUPPLIER';
const product = { sku: 'TEST', name: 'فیلتر', category: 'قطعه', unit: 'عدد' };
const offer = {
  productId: 'PRD_TEST',
  unitPriceMinor: '9007199254740993',
  availableQuantity: 2,
  leadTimeDays: 1,
};
const priceEdit = {
  unitPriceMinor: '110',
  expectedVersion: 1,
  expectedRevision: '2026-10-20T12:00:00.000Z',
};

// Direct service requests with the real guards, DTOs, catalogue and idempotency store.
describe('catalogue deployment access', () => {
  const env = { RASTA_PROVINCE_PROFILE: disabled };
  const findMany = jest.fn().mockResolvedValue([]);
  const readClient = jest.fn(() => ({ offer: { findMany } }));
  const transaction = jest.fn();
  const enqueue = jest.fn();
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProductController, OfferController],
      providers: [
        CatalogueService,
        IdempotencyStore,
        { provide: ENV, useValue: env },
        {
          provide: PrismaService,
          useValue: {
            get client() {
              return readClient();
            },
            transaction,
          },
        },
        { provide: EventPublisher, useValue: { enqueue } },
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

  function expectNoEffects(): void {
    expect(readClient).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  }

  it.each([
    { method: 'get', path: '/products', role: buyer },
    { method: 'get', path: '/products/PRD_TEST', role: buyer },
    { method: 'get', path: '/products/PRD_TEST/offers', role: buyer },
    { method: 'get', path: '/offers', role: seller },
    { method: 'post', path: '/products', role: seller, body: product },
    { method: 'post', path: '/offers', role: seller, body: offer },
    { method: 'patch', path: '/offers/OFR_TEST', role: seller, body: priceEdit },
  ] as const)('blocks $method $path before storage or publication', async (route) => {
    const call = request(app.getHttpServer())
      [route.method]('/v1' + route.path)
      .set('Authorization', 'Bearer ' + route.role)
      .set('X-Rasta-Province-Profile', enabled);
    if ('body' in route) call.set('Idempotency-Key', 'test-catalogue-request').send(route.body);
    const response = await call.expect(403);
    expect(response.body).toMatchObject({
      code: 'FORBIDDEN',
      message: 'Parts orders are disabled for this deployment',
    });
    expectNoEffects();
  });

  it.each([{ unitPriceMinor: '1' }, { leadTimeDays: 0 }])(
    'rejects %j without a revision before claiming the key',
    async (patch) => {
      env.RASTA_PROVINCE_PROFILE = enabled;
      await request(app.getHttpServer())
        .patch('/v1/offers/OFR_TEST')
        .set('Authorization', 'Bearer ' + seller)
        .set('Idempotency-Key', 'test-missing-revision')
        .send({ ...patch, expectedVersion: 1 })
        .expect(400);
      expectNoEffects();
    },
  );

  it('keeps seller reads authenticated, role restricted and tenant scoped with parts enabled', async () => {
    env.RASTA_PROVINCE_PROFILE = enabled;
    const client = request(app.getHttpServer());
    await client.get('/v1/offers').expect(401);
    await client
      .get('/v1/offers')
      .set('Authorization', 'Bearer ' + buyer)
      .expect(403);
    const foreign = await client
      .patch('/v1/offers/OFR_TEST')
      .set('Authorization', 'Bearer ' + seller)
      .set('X-Organization-Id', 'ORG_FOREIGN')
      .set('Idempotency-Key', 'test-catalogue-request')
      .send(priceEdit)
      .expect(403);
    expect(foreign.body).toMatchObject({ code: 'TENANT_MISMATCH' });
    expectNoEffects();
    await client
      .get('/v1/offers')
      .set('Authorization', 'Bearer ' + seller)
      .expect(200, { items: [], nextCursor: null });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'ORG_TEST' } }),
    );
  });
});
