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
import { RETURN_GOODS_OWNER } from './return-goods';
import { ReturnController } from './return.controller';
import { ReturnRepository } from './return.repository';
import { ReturnService } from './return.service';

const parts = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
const buyer = 'PROCUREMENT_USER';
const supplier = 'SUPPLIER';
const base = '/v1/returns';
const id = 'RET_TEST';
const item = base + '/' + id;
const key = 'return-test-key';
const cancel = { expectedStatus: 'REQUESTED' };
const decision = { decision: 'AUTHORIZE' };
const row = {
  id,
  orderId: 'ORD_TEST',
  organizationId: 'ORG_BUYER',
  supplierOrganizationId: 'ORG_SELLER',
  status: 'REQUESTED',
  requestedAt: new Date('2026-01-01T00:00:00Z'),
  lines: [],
};

const receipt = {
  id,
  orderId: row.orderId,
  status: 'AUTHORIZED',
  version: 2,
  buyerOrganizationId: row.organizationId,
  supplierOrganizationId: row.supplierOrganizationId,
  reason: 'stored-private-reason',
  lines: [],
  requestedAt: row.requestedAt.toISOString(),
  requestedBy: 'USR_BUYER',
  authorizedAt: '2026-01-02T00:00:00.000Z',
  authorizedBy: 'USR_TEST',
  rejectedAt: null,
  rejectedBy: null,
  cancelledAt: null,
  cancelledBy: null,
  cancelledFrom: null,
  returnShipmentId: null,
  inTransitAt: null,
  receivedAt: null,
  inspectedAt: null,
  inspectionReportDocumentId: null,
  resolvedAt: null,
  dispatchReservedAt: null,
};

// Use the real guards, service and replay path. A prior response is available if a
// command gets as far as claiming its key, even when the deployment has changed.
describe('direct return HTTP access', () => {
  const env = { RASTA_PROVINCE_PROFILE: parts as string | undefined };
  const repo = {
    list: jest.fn().mockResolvedValue([row]),
    findWithLines: jest.fn().mockResolvedValue(row),
    findReturnParties: jest.fn().mockResolvedValue(row),
    lockRequest: jest.fn(),
    advance: jest.fn(),
    insertHistory: jest.fn(),
  };
  const transaction = jest.fn();
  const enqueue = jest.fn();
  const goods = { shipmentOf: jest.fn(), withdraw: jest.fn() };
  let app: INestApplication;
  let store: IdempotencyStore;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ReturnController],
      providers: [
        ReturnService,
        IdempotencyStore,
        { provide: ENV, useValue: env },
        { provide: PrismaService, useValue: { transaction } },
        { provide: ReturnRepository, useValue: repo },
        { provide: EventPublisher, useValue: { enqueue } },
        { provide: RETURN_GOODS_OWNER, useValue: goods },
        {
          provide: AUTH_OPTIONS,
          useValue: {
            serviceName: 'marketplace-service',
            tokenVerifier: {
              verifyUserToken: async (role: string) => {
                const org = role === supplier ? row.supplierOrganizationId : row.organizationId;
                return {
                  sub: 'test-user',
                  rastaUserId: 'USR_TEST',
                  organizationId: org,
                  organizationIds: [org],
                  organizationRoles: [org + ':' + role],
                  roles: [role],
                  expiresAt: Date.now() + 60_000,
                };
              },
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
    store = moduleRef.get(IdempotencyStore);
    jest.spyOn(store, 'execute');
    jest.spyOn(store, 'claim').mockResolvedValue({
      kind: 'REPLAY',
      status: 200,
      body: { ...receipt, privateNote: 'SENTINEL' },
    });
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI });
    const context = new RequestContextMiddleware();
    app.use(context.use.bind(context));
    await app.init();
  });

  afterAll(async () => app.close());

  beforeEach(() => {
    env.RASTA_PROVINCE_PROFILE = parts;
  });

  function expectNoEffects(): void {
    for (const effect of [
      store.execute,
      store.claim,
      transaction,
      ...Object.values(repo),
      ...Object.values(goods),
      enqueue,
    ]) {
      expect(effect).not.toHaveBeenCalled();
    }
  }

  describe.each([
    ['inventory only', JSON.stringify({ provinceId: 'test', modules: ['inventory'] })],
    ['missing', undefined],
    ['invalid JSON', '{'],
    [
      'inconsistent shipment selection',
      JSON.stringify({ provinceId: 'test', modules: ['parts', 'return-shipments'] }),
    ],
  ])('%s', (_label, profile) => {
    it.each([
      { url: base, role: buyer },
      { url: base + '?role=SUPPLIER', role: supplier },
      { url: item, role: buyer },
      { url: item + '/decisions', role: supplier, body: decision },
      { url: item + '/decisions', role: supplier, body: { decision: 'REJECT' } },
      { url: item + '/cancellation', role: buyer, body: cancel },
      { url: item + '/cancellation', role: buyer, body: { expectedStatus: 'AUTHORIZED' } },
    ])('denies $role on $url before reads or replay (#$#)', async ({ url, role, body }) => {
      env.RASTA_PROVINCE_PROFILE = profile;
      const client = request(app.getHttpServer());
      const call = body ? client.post(url).set('Idempotency-Key', key).send(body) : client.get(url);
      const response = await call
        .set('Authorization', 'Bearer ' + role)
        .set('X-Rasta-Province-Profile', parts)
        .expect(403);
      expect(response.body).toMatchObject({
        code: 'FORBIDDEN',
        message: 'Parts orders are disabled for this deployment',
      });
      expect(response.text).not.toContain('stored-private-reason');
      expectNoEffects();
    });
  });

  it('keeps role, organization and shipment checks ahead of key claims', async () => {
    const client = request(app.getHttpServer());
    await client.get(base).expect(401);
    await client
      .post(item + '/cancellation')
      .set('Authorization', 'Bearer ' + supplier)
      .set('Idempotency-Key', key)
      .send(cancel)
      .expect(403);
    await client
      .get(item)
      .set('Authorization', 'Bearer ' + buyer)
      .set('X-Organization-Id', 'ORG_OTHER')
      .expect(403);
    await client
      .post(item + '/dispatch-reconciliation')
      .set('Authorization', 'Bearer ' + buyer)
      .set('Idempotency-Key', key)
      .expect(403);
    expectNoEffects();
  });

  it('allows party reads and reauthorizes a stored response with parts alone', async () => {
    const client = request(app.getHttpServer());
    await client
      .get(base)
      .set('Authorization', 'Bearer ' + buyer)
      .expect(200);
    await client
      .get(item)
      .set('Authorization', 'Bearer ' + supplier)
      .expect(200);
    await client
      .post(item + '/decisions')
      .set('Authorization', 'Bearer ' + supplier)
      .set('Idempotency-Key', key)
      .send(decision)
      .expect(200, receipt);
    expect(repo.list).toHaveBeenCalledTimes(1);
    expect(repo.findWithLines).toHaveBeenCalledTimes(1);
    expect(repo.findReturnParties).toHaveBeenCalledTimes(2);
    expect(store.claim).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([{ buyerOrganizationId: 'OTHER' }, { status: 'REJECTED' }, { orderId: 'OTHER' }])(
    'withholds a mismatched decision %p',
    async (change) => {
      jest
        .mocked(store.claim)
        .mockResolvedValueOnce({ kind: 'REPLAY', status: 200, body: { ...receipt, ...change } });
      const response = await request(app.getHttpServer())
        .post(item + '/decisions')
        .set('Authorization', 'Bearer ' + supplier)
        .set('Idempotency-Key', key)
        .send(decision)
        .expect(500);
      expect(response.text).not.toContain(receipt.reason);
      expect(transaction).not.toHaveBeenCalled();
    },
  );

  it('withholds a stored cancellation if the return no longer belongs to the buyer', async () => {
    repo.findReturnParties
      .mockResolvedValueOnce(row)
      .mockResolvedValueOnce({ ...row, organizationId: 'ORG_OTHER' });
    const response = await request(app.getHttpServer())
      .post(item + '/cancellation')
      .set('Authorization', 'Bearer ' + buyer)
      .set('Idempotency-Key', key)
      .send(cancel)
      .expect(404);
    expect(response.text).not.toContain('stored-private-reason');
    expect(store.claim).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});
