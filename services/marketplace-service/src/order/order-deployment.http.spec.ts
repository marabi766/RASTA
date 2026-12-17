import { createHmac } from 'node:crypto';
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
import type { MarketplaceEnv } from '../config/env';
import type { PrismaService } from '../prisma/prisma.service';
import { OrderReturnsController } from '../returns/return.controller';
import { ReturnService } from '../returns/return.service';
import { IdempotencyStore } from '../shared/idempotency';
import { OrderSagaClient } from '../temporal/saga.client';
import { ENV } from '../tokens';
import { OrderController } from './order.controller';
import { OrderRepository } from './order.repository';
import { OrderService } from './order.service';

const buyer = 'PROCUREMENT_USER';
const supplier = 'SUPPLIER';
const placement = { lines: [{ offerId: 'OFR_1', offerVersion: 1, quantity: 2 }] };
const decision = {
  disputeId: 'DSP_01JAAAAAAAAAAAAAAAAAAAAAAA',
  outcome: 'REFUND',
  resolution: 'The supplier agreed to take the parts back.',
  responsibility: 'SUPPLIER',
};
const reason = 'The delivered parts do not match the order.';
const disabled = JSON.stringify({ provinceId: 'test', modules: ['insurance'] });
const enabled = JSON.stringify({ provinceId: 'region:01', modules: ['parts'] });

// Exercise the service port without a gateway. Only token verification and downstream
// calls are doubles. Nest still applies request context, authentication, roles and DTOs.
describe('direct order HTTP access', () => {
  const env = { RASTA_PROVINCE_PROFILE: disabled };
  const orders = {
    list: jest.fn(),
    get: jest.fn(),
    place: jest.fn(),
    assertReplayVisible: jest.fn(),
  };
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
                // SYSTEM_ADMIN is a realm grant. Membership needs a separate tenant role.
                organizationRoles: [
                  role === 'SYSTEM_ADMIN' ? 'ORG_TEST:DRIVER' : `ORG_TEST:${role}`,
                ],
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

  describe.each([
    { side: 'BUYER', role: buyer, field: 'organizationId' },
    { side: 'SUPPLIER', role: supplier, field: 'supplierOrganizationId' },
  ])('$side order isolation', ({ side, role, field }) => {
    const order = { findUnique: jest.fn(), findMany: jest.fn() };
    const prisma = { client: { order } } as unknown as PrismaService;
    const reads = new OrderService(
      prisma,
      new OrderRepository(prisma),
      {} as never,
      env as MarketplaceEnv,
      { withinVersion: jest.fn() },
      { assertEligible: jest.fn() },
      { assertSimulated: jest.fn() },
    );
    const organizationId = side === 'BUYER' ? 'ORG_TEST' : 'ORG_BUYER';
    const supplierOrganizationId = side === 'SUPPLIER' ? 'ORG_TEST' : 'ORG_SUPPLIER';
    const line = {
      id: 'LINE_1',
      orderId: 'ORD_2',
      organizationId,
      productName: 'واشر',
      offerId: 'OFR_1',
      productId: 'PRD_1',
      quantity: 1,
      offerVersion: 1,
      unitPriceMinor: 200n,
      lineTotalMinor: 200n,
      currency: 'IRR',
    };
    const row = {
      id: line.orderId,
      organizationId,
      supplierOrganizationId,
      lines: [line],
      review: null,
      disputes: [],
      fulfillments: [],
      status: 'CANCELLED',
      cancellationReason: 'علت خصوصی لغو سفارش',
      placedBy: 'USR_TEST',
      totalAmountMinor: 200n,
      currency: 'IRR',
      createdAt: new Date(0),
    };
    const read = (suffix: string): request.Test =>
      request(app.getHttpServer())
        .get('/v1/orders' + suffix)
        .set('Authorization', 'Bearer ' + role);
    const page = '?role=' + side + '&limit=2&status=CANCELLED';
    const continuation = page + '&cursor=ORD_5';
    const orderWithId = (id: string): typeof row => ({
      ...row,
      id,
      lines: [{ ...line, orderId: id }],
    });

    beforeEach(() => {
      env.RASTA_PROVINCE_PROFILE = enabled;
      orders.get.mockImplementation(reads.get.bind(reads));
      orders.list.mockImplementation(reads.list.bind(reads));
    });

    afterEach(() => {
      orders.get.mockReset();
      orders.list.mockReset();
    });

    it('reads the bound order and buyer-owned lines with the same disclosure on both routes', async () => {
      order.findUnique.mockResolvedValueOnce(row);
      order.findMany.mockResolvedValueOnce([row]);
      const detail = await read('/ORD_2').expect(200);
      expect(detail.body).toMatchObject({
        id: row.id,
        buyerOrganizationId: organizationId,
        supplierOrganizationId,
        cancellationReason: row.cancellationReason,
        totalAmountMinor: '200',
        lines: [{ productName: line.productName, unitPriceMinor: '200', lineTotalMinor: '200' }],
      });
      expect(detail.body.lines[0]).not.toHaveProperty('organizationId');
      expect(detail.body.lines[0]).not.toHaveProperty('orderId');
      await read('?role=' + side + '&limit=1').expect(200, {
        items: [detail.body],
        nextCursor: null,
      });
      expect(order.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: row.id,
            OR: [{ organizationId: 'ORG_TEST' }, { supplierOrganizationId: 'ORG_TEST' }],
          },
        }),
      );
      expect(order.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { [field]: 'ORG_TEST' },
          take: 2,
        }),
      );
    });

    const fulfilledAt = new Date('2026-09-21T08:00:00Z');
    const shipment = {
      orderId: row.id,
      organizationId,
      fulfilledByOrganizationId: supplierOrganizationId,
      fulfilledAt,
      trackingReference: 'WAYBILL-1',
    };
    const shipped = {
      ...row,
      status: 'AWAITING_RECEIPT_CONFIRMATION',
      cancellationReason: null,
      confirmedAt: new Date(1),
      fulfilledAt,
      fulfillments: [shipment],
    };

    it('selects only the shipment binding and reference on detail, never on the list', async () => {
      order.findUnique.mockResolvedValueOnce(shipped);
      const detail = await read('/ORD_2').expect(200);
      expect(detail.body.trackingReference).toBe(shipment.trackingReference);
      expect(detail.body).not.toHaveProperty('fulfillments');
      expect(order.findUnique.mock.calls.at(-1)?.[0].include.fulfillments).toEqual({
        select: {
          orderId: true,
          organizationId: true,
          fulfilledByOrganizationId: true,
          fulfilledAt: true,
          trackingReference: true,
        },
        take: 2,
      });
      order.findMany.mockResolvedValueOnce([shipped]);
      const list = await read('?role=' + side).expect(200);
      expect(list.body.items[0].id).toBe(row.id);
      expect(list.text).not.toContain(shipment.trackingReference);
      expect(order.findMany.mock.calls.at(-1)?.[0].include).not.toHaveProperty('fulfillments');
    });

    it.each([
      [{ ...shipment, orderId: 'ORD_OTHER' }],
      [{ ...shipment, organizationId: 'ORG_OTHER' }],
      [{ ...shipment, fulfilledByOrganizationId: 'ORG_OTHER' }],
      [{ ...shipment, fulfilledAt: new Date(0) }],
      [{ ...shipment, trackingReference: 'x'.repeat(129) }],
      [shipment, shipment],
    ])('refuses an unverified shipment on detail %#', async (...fulfillments) => {
      order.findUnique.mockResolvedValueOnce({ ...shipped, fulfillments });
      const response = await read('/ORD_2').expect(404);
      expect(response.text).not.toContain(shipment.trackingReference);
    });

    it('resumes at the extra order and ends on an exactly full second page', async () => {
      const ordersById = ['ORD_4', 'ORD_3', 'ORD_2', 'ORD_1'].map(orderWithId);
      order.findMany.mockResolvedValueOnce(ordersById.slice(0, 3));
      const first = await read(page).expect(200);
      expect(first.body.items).toMatchObject([{ id: 'ORD_4' }, { id: 'ORD_3' }]);
      expect(first.body.nextCursor).toBe('ORD_3');
      expect(first.text).not.toContain('ORD_2');

      order.findMany.mockResolvedValueOnce(ordersById.slice(2));
      const second = await read(page + '&cursor=' + first.body.nextCursor).expect(200);
      expect(second.body.items).toMatchObject([{ id: 'ORD_2' }, { id: 'ORD_1' }]);
      expect(second.body.nextCursor).toBeNull();
      const where = { [field]: 'ORG_TEST', status: 'CANCELLED' };
      const paging = { orderBy: { id: 'desc' }, take: 3 };
      expect(order.findMany).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ ...paging, where }),
      );
      expect(order.findMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ ...paging, where: { ...where, id: { lt: 'ORD_3' } } }),
      );
    });

    it('treats an empty cursor as the first page', async () => {
      order.findMany.mockResolvedValueOnce([row]);
      const response = await read(page + '&cursor=').expect(200);
      expect(response.body.items).toMatchObject([{ id: row.id }]);
      expect(response.body.nextCursor).toBeNull();
    });

    it('continues below the cursor and keeps the lookahead out of the response', async () => {
      order.findMany.mockResolvedValueOnce(['ORD_4', 'ORD_3', 'ORD_2'].map(orderWithId));
      const response = await read(continuation).expect(200);
      expect(response.body.items).toMatchObject([{ id: 'ORD_4' }, { id: 'ORD_3' }]);
      expect(response.body.nextCursor).toBe('ORD_3');
      expect(response.text).not.toContain('ORD_2');
    });

    it.each([
      { issue: 'cursor repeated', ids: ['ORD_5', 'ORD_4'], query: continuation },
      { issue: 'above cursor', ids: ['ORD_6', 'ORD_4'], query: continuation },
      { issue: 'duplicate visible ID', ids: ['ORD_4', 'ORD_4'], query: page },
      { issue: 'ascending visible IDs', ids: ['ORD_2', 'ORD_3'], query: page },
      { issue: 'duplicate lookahead', ids: ['ORD_4', 'ORD_3', 'ORD_3'], query: continuation },
      { issue: 'ascending lookahead', ids: ['ORD_4', 'ORD_2', 'ORD_3'], query: continuation },
      { issue: 'more than one extra row', ids: ['ORD_4', 'ORD_3', 'ORD_2', 'ORD_1'], query: page },
    ])('rejects $issue before projecting any order', async ({ ids, query }) => {
      const projected = jest.fn(() => row.cancellationReason);
      order.findMany.mockResolvedValueOnce(
        ids.map((id) =>
          Object.defineProperty(orderWithId(id), 'cancellationReason', { get: projected }),
        ),
      );
      const response = await read(query).expect(500);
      expect(projected).not.toHaveBeenCalled();
      expect(response.body).toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
      });
      expect(response.body).not.toHaveProperty('items');
      expect(response.body).not.toHaveProperty('nextCursor');
      expect(response.text).not.toContain('ORD_');
      expect(response.text).not.toContain(row.cancellationReason);
    });

    it.each([
      ['outsider', 'ORG_FOREIGN', 'ORG_OTHER', row.status, page],
      ['opposite side', supplierOrganizationId, organizationId, row.status, page],
      ['wrong status', organizationId, supplierOrganizationId, 'PENDING', page],
      ['foreign extra row', 'ORG_FOREIGN', 'ORG_OTHER', row.status, '?role=' + side + '&limit=1'],
    ])('rejects a mixed page (%s)', async (_, otherBuyer, otherSupplier, status, query) => {
      const projected = jest.fn(() => row.cancellationReason);
      const first = Object.defineProperty({ ...row }, 'cancellationReason', { get: projected });
      order.findMany.mockResolvedValueOnce([
        first,
        {
          ...row,
          id: 'ORD_1',
          organizationId: otherBuyer,
          supplierOrganizationId: otherSupplier,
          status,
          lines: [{ ...line, orderId: 'ORD_1', organizationId: otherBuyer }],
        },
      ]);
      const response = await read(query).expect(500);
      expect(projected).not.toHaveBeenCalled();
      expect(response.body).not.toHaveProperty('items');
      expect(response.body).not.toHaveProperty('nextCursor');
      expect(response.text).not.toContain('ORD_1');
      expect(response.text).not.toContain(row.cancellationReason);
    });

    it.each([
      ['different ID', { ...row, id: 'ORD_1', lines: [{ ...line, orderId: 'ORD_1' }] }],
      [
        'foreign party',
        {
          ...row,
          [field]: 'ORG_FOREIGN',
          lines: [{ ...line, organizationId: side === 'BUYER' ? 'ORG_FOREIGN' : organizationId }],
        },
      ],
    ] as const)('conceals a detail with a %s', async (_, result) => {
      order.findUnique.mockResolvedValueOnce(result);
      const response = await read('/ORD_2').expect(404);
      expect(response.text).not.toContain('ORD_1');
      expect(response.text).not.toContain(row.cancellationReason);
    });

    const child = { id: 'PRIVATE', orderId: row.id, organizationId };
    it('accepts a bound review or open dispute without disclosing the review ID', async () => {
      order.findUnique.mockResolvedValueOnce({
        ...row,
        status: 'COMPLETED',
        review: { ...child, supplierOrganizationId },
      });
      const reviewed = await read('/ORD_2').expect(200);
      expect(reviewed.text).not.toContain(child.id);
      expect(reviewed.body.availableActions).not.toContain('REVIEW');
      order.findUnique.mockResolvedValueOnce({
        ...row,
        status: 'DISPUTED',
        disputes: [{ ...child, status: 'OPEN' }],
      });
      const disputed = await read('/ORD_2').expect(200);
      expect(disputed.body.openDisputeId).toBe(child.id);
    });

    it.each([
      ['line order', { lines: [line, { ...line, ...child, orderId: 'ORD_X' }] }],
      [
        'line tenant',
        { lines: [line, { ...line, ...child, organizationId: supplierOrganizationId }] },
      ],
      ['header total', { totalAmountMinor: 900n }],
      ['missing lines', { lines: [] }],
      ['review order', { review: { ...child, supplierOrganizationId, orderId: 'ORD_X' } }],
      ['review supplier', { review: { ...child, supplierOrganizationId: 'ORG_X' } }],
      ['review tenant', { review: { ...child, supplierOrganizationId, organizationId: 'ORG_X' } }],
      ['dispute order', { disputes: [{ ...child, status: 'OPEN', orderId: 'ORD_X' }] }],
      ['dispute tenant', { disputes: [{ ...child, status: 'OPEN', organizationId: 'ORG_X' }] }],
      ['closed dispute', { disputes: [{ ...child, status: 'RESOLVED' }] }],
    ] as const)('rejects invalid %s on both routes', async (_, change) => {
      const invalid = { ...row, ...change };
      order.findUnique.mockResolvedValueOnce(invalid);
      order.findMany.mockResolvedValueOnce([invalid]);
      for (const response of [await read('/ORD_2').expect(404), await read(page).expect(500)]) {
        expect(response.text).not.toContain(child.id);
        expect(response.text).not.toContain(row.cancellationReason);
      }
    });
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
      body: decision,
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

  it('requires the realm grant to replay a decision and binds its proof without signalling again', async () => {
    env.RASTA_PROVINCE_PROFILE = enabled;
    const key = 'test-decision-replay';
    const result = {
      id: 'ORD_1',
      buyerOrganizationId: 'ORG_BUYER',
      supplierOrganizationId: 'ORG_SUPPLIER',
      status: 'CANCELLING',
    };
    const resolve = (role: string): request.Test =>
      request(app.getHttpServer())
        .post('/v1/orders/ORD_1/disputes/resolve')
        .set('Authorization', 'Bearer ' + role)
        .set('Idempotency-Key', key)
        .send(decision);

    await resolve('DRIVER').expect(403);
    expect(orders.assertReplayVisible).not.toHaveBeenCalled();
    expect(store.execute).not.toHaveBeenCalled();

    orders.assertReplayVisible.mockResolvedValueOnce(result.buyerOrganizationId);
    store.execute.mockResolvedValueOnce({ result, executed: false });
    const endpoint = 'POST /v1/orders/:id/disputes/resolve';
    const disputeProof = createHmac('sha256', key)
      .update(
        JSON.stringify([
          endpoint,
          'ORG_TEST',
          'USER',
          'USR_TEST',
          null,
          result.id,
          result.buyerOrganizationId,
          result.supplierOrganizationId,
          result.status,
          decision.disputeId,
          decision.outcome,
          decision.resolution,
          decision.responsibility,
        ]),
      )
      .digest('hex');
    await resolve('SYSTEM_ADMIN').expect(200, { ...result, disputeProof });
    expect(orders.assertReplayVisible).toHaveBeenCalledWith(result.id, 'resolveDispute');
    expect(store.execute).toHaveBeenCalledWith(
      endpoint,
      key,
      { id: result.id, body: decision },
      200,
      expect.any(Function),
      expect.any(Function),
    );
    expect(saga.signal).not.toHaveBeenCalled();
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
