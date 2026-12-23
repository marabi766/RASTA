import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { mintTestInternalToken } from '@rasta/testing';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  InternalTokenService,
  RequestContextMiddleware,
  RolesGuard,
  createSystemContext,
  runWithContext,
  type RequestContext,
} from '@rasta/nest-common';
import { InternalOrderController } from './internal-order.controller';
import { ENV } from '../tokens';
import { SERVICE_NAME, type MarketplaceEnv } from '../config/env';
import type { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import { OrderRepository } from './order.repository';
import { OrderService } from './order.service';

const orderId = 'ORD_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const organizationId = 'ORG-A';
const amount = 9_007_199_254_740_993n;
const line = {
  id: 'line-1',
  organizationId,
  orderId,
  productId: 'product-1',
  offerId: 'offer-1',
  quantity: 1,
  unitPriceMinor: amount,
  lineTotalMinor: amount,
  currency: 'IRR',
};
const row = {
  id: orderId,
  organizationId,
  supplierOrganizationId: 'ORG-B',
  status: 'COMPLETED',
  linesSealed: true,
  lines: [line],
  totalAmountMinor: amount,
  currency: 'IRR',
  economicSettlementId: 'STL_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  economicTransactionId: 'TXN_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  placedBy: 'USR-BUYER',
  createdBy: 'USR-BUYER',
  createdAt: new Date('2026-01-01T10:00:00Z'),
  confirmedAt: new Date('2026-01-01T10:01:00Z'),
  fulfilledAt: new Date('2026-01-01T10:02:00Z'),
  receiptConfirmedBy: 'USR-OTHER',
  receiptConfirmedAt: new Date('2026-01-01T10:03:00Z'),
  completedAt: new Date('2026-01-01T10:04:00Z'),
  cancelledAt: null,
  cancellationCause: null,
  cancellationReason: null,
  failureReason: null,
  trackingReference: 'private',
};

function harness() {
  const findOrder = jest.fn(async (): Promise<unknown> => row);
  const dispute = jest.fn(async (): Promise<unknown> => null);
  const returns = jest.fn(async (): Promise<unknown> => null);
  const tx = {
    order: { findUnique: findOrder },
    orderDispute: { findFirst: dispute },
    returnRequest: { findFirst: returns },
  };
  const transaction = jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx));
  const prisma = { client: { $transaction: transaction } } as unknown as PrismaService;
  const orders = new OrderService(
    prisma,
    new OrderRepository(prisma),
    {} as EventPublisher,
    {} as MarketplaceEnv,
    { withinVersion: jest.fn() },
    { assertEligible: jest.fn() },
    { assertSimulated: jest.fn() },
  );
  const read = (overrides: Partial<RequestContext> = {}, id = orderId) =>
    runWithContext(
      createSystemContext({
        correlationId: 'COR_1',
        callerService: 'economic-service',
        organizationId,
        roles: ['SERVICE'],
        ...overrides,
      }),
      () => orders.purchaseEvidence(id),
    );
  return { orders, read, transaction, findOrder, dispute, returns };
}

describe('OrderService.purchaseEvidence', () => {
  it('discloses only verified buyer facts and exact decimal money from a single tenant snapshot', async () => {
    const { read, transaction, findOrder, dispute, returns } = harness();
    await expect(read()).resolves.toStrictEqual({
      id: orderId,
      buyerOrganizationId: organizationId,
      supplierOrganizationId: row.supplierOrganizationId,
      placedBy: row.placedBy,
      status: 'COMPLETED',
      totalAmountMinor: '9007199254740993',
      currency: 'IRR',
      economicSettlementId: row.economicSettlementId,
      economicTransactionId: row.economicTransactionId,
      confirmedAt: row.confirmedAt.toISOString(),
      receiptConfirmedAt: row.receiptConfirmedAt.toISOString(),
      completedAt: row.completedAt.toISOString(),
      cancelledAt: null,
      openDisputeId: null,
      returnClear: true,
    });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: 'RepeatableRead',
    });
    expect(findOrder).toHaveBeenCalledWith({
      where: { id: orderId, organizationId },
      include: { lines: { where: { organizationId, orderId } } },
    });
    expect(dispute).toHaveBeenCalledWith({
      where: {
        organizationId,
        orderId,
        OR: expect.arrayContaining([
          { status: { not: 'RESOLVED_SETTLE' } },
          { resolvedAt: null },
          { resolvedBy: null },
        ]),
      },
      select: { id: true },
    });
    expect(returns).toHaveBeenCalledWith({
      where: {
        organizationId,
        orderId,
        OR: expect.arrayContaining([
          { status: { notIn: ['REJECTED', 'CANCELLED'] } },
          { supplierOrganizationId: { not: row.supplierOrganizationId } },
          { resolvedAt: { not: null } },
        ]),
      },
      select: { id: true },
    });
  });

  it('refuses absent context or malformed order identifiers before storage access', async () => {
    const { orders, read, transaction } = harness();
    await expect(orders.purchaseEvidence(orderId)).resolves.toBeNull();
    await expect(read({}, row.economicTransactionId)).resolves.toBeNull();
    expect(transaction).not.toHaveBeenCalled();
  });

  it.each<Partial<RequestContext>>([
    { authType: 'USER' },
    { authType: 'ANONYMOUS' },
    { roles: ['AUDITOR', 'SERVICE'] },
    { roles: ['SYSTEM'] },
    { callerService: 'inventory-service' },
    { organizationId: '' },
  ])('refuses an unauthorized context %j before reading', async (context) => {
    const { read, transaction } = harness();
    await expect(read(context)).resolves.toBeNull();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('denies a foreign buyer even if storage returns the requested order', async () => {
    const { read, findOrder, dispute } = harness();
    await expect(read({ organizationId: 'ORG-C' })).resolves.toBeNull();
    expect(findOrder).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: orderId, organizationId: 'ORG-C' } }),
    );
    expect(dispute).not.toHaveBeenCalled();
  });

  it.each([
    ['missing order', null],
    ['other order', { id: 'ORD_01ARZ3NDEKTSV4RRFFQ69G5FAX' }],
    ['same parties', { supplierOrganizationId: organizationId }],
    ['ambiguous placer', { createdBy: row.receiptConfirmedBy }],
    ['missing placer', { placedBy: null }],
    ['pending settlement', { status: 'SETTLING' }],
    ['cancelled order', { status: 'CANCELLED' }],
    ['cancellation marker', { cancelledAt: row.completedAt }],
    ['cancellation cause', { cancellationCause: 'REFUND' }],
    ['failure', { failureReason: 'failed' }],
    ['missing settlement', { economicSettlementId: null }],
    ['invalid transaction', { economicTransactionId: orderId }],
    ['missing receipt', { receiptConfirmedAt: null }],
    ['missing confirmer', { receiptConfirmedBy: null }],
    ['completion before receipt', { completedAt: row.fulfilledAt }],
    ['confirmation after fulfilment', { confirmedAt: row.completedAt }],
    ['unsealed lines', { linesSealed: false }],
    ['missing lines', { lines: [] }],
    ['foreign line', { lines: [{ ...line, organizationId: 'ORG-C' }] }],
    ['inconsistent total', { totalAmountMinor: amount - 1n }],
    ['inconsistent price', { lines: [{ ...line, unitPriceMinor: amount - 1n }] }],
    ['wrong currency', { currency: 'USD', lines: [{ ...line, currency: 'USD' }] }],
  ] as const)('withholds evidence for %s', async (_label, patch) => {
    const { read, findOrder } = harness();
    findOrder.mockResolvedValueOnce(patch === null ? null : { ...row, ...patch });
    await expect(read()).resolves.toBeNull();
  });

  it('requires explicit absence of conflicting disputes and pending or applied returns on every read', async () => {
    const { read, dispute, returns } = harness();
    dispute.mockResolvedValueOnce({ id: 'dispute' }).mockResolvedValueOnce(undefined);
    await expect(read()).resolves.toBeNull();
    await expect(read()).resolves.toBeNull();
    expect(returns).not.toHaveBeenCalled();
    returns.mockResolvedValueOnce({ id: 'return' }).mockResolvedValueOnce(undefined);
    await expect(read()).resolves.toBeNull();
    await expect(read()).resolves.toBeNull();
    await expect(read()).resolves.toMatchObject({ returnClear: true });
  });

  it('propagates unavailable storage so the consumer can retry', async () => {
    const { read, returns } = harness();
    const unavailable = new Error('unavailable');
    returns.mockRejectedValueOnce(unavailable);
    await expect(read()).rejects.toBe(unavailable);
  });
});

describe('internal order purchase evidence over HTTP', () => {
  const path = '/v1/internal/orders/' + orderId + '/purchase-evidence';
  const signing = {
    secret: randomBytes(32).toString('hex'),
    issuer: 'rasta-internal',
    ttlSeconds: 60,
  };
  const token = (buyer?: string, caller = 'economic-service') =>
    mintTestInternalToken(signing, caller, SERVICE_NAME, 'SERVICE', buyer);

  let app: INestApplication<Server>;
  let source: ReturnType<typeof harness>;
  let profile: { RASTA_PROVINCE_PROFILE: string };
  const read = () => request(app.getHttpServer()).get(path);

  beforeEach(async () => {
    source = harness();
    profile = {
      RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules: ['parts'] }),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [InternalOrderController],
      providers: [
        { provide: OrderService, useValue: source.orders },
        { provide: ENV, useValue: profile },
        {
          provide: AUTH_OPTIONS,
          useValue: {
            serviceName: SERVICE_NAME,
            internalTokens: new InternalTokenService(
              signing.secret,
              signing.issuer,
              signing.ttlSeconds,
            ),
            tokenVerifier: {
              verifyUserToken: async () => ({
                sub: 'buyer',
                rastaUserId: row.placedBy,
                organizationId,
                organizationIds: [organizationId],
                organizationRoles: [organizationId + ':PLATFORM_ADMIN'],
                roles: ['PLATFORM_ADMIN'],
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
    const middleware = new RequestContextMiddleware();
    app.use(middleware.use.bind(middleware));
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('serves exactly the verified view to the signed buyer without caching', async () => {
    const response = await read()
      .set('X-Internal-Token', await token(organizationId))
      .expect(200)
      .expect('Cache-Control', 'private, no-store');
    expect(response.body).toStrictEqual(await source.read());
  });

  it('rejects anonymous, user, other service, tenantless and conflicting requests before storage', async () => {
    await read().expect(401);
    await read().set('Authorization', 'Bearer test-user').expect(403);
    await read()
      .set('X-Internal-Token', await token(organizationId, 'inventory-service'))
      .expect(403);
    await read()
      .set('X-Internal-Token', await token())
      .expect(403);
    await read()
      .set('X-Internal-Token', await token('ORG-B'))
      .set('X-Organization-Id', organizationId)
      .expect(403);
    expect(source.transaction).not.toHaveBeenCalled();
  });

  it('requires parts in the deployment profile before reading', async () => {
    profile.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['rewards'] });
    await read()
      .set('X-Internal-Token', await token(organizationId))
      .expect(403);
    expect(source.transaction).not.toHaveBeenCalled();
  });

  it('returns the same order error for foreign, missing and disputed purchases', async () => {
    const foreign = await read()
      .set('X-Internal-Token', await token('ORG-B'))
      .expect(404);
    expect(source.findOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: orderId, organizationId: 'ORG-B' },
      }),
    );
    source.findOrder.mockResolvedValueOnce(null);
    const missing = await read()
      .set('X-Internal-Token', await token(organizationId))
      .expect(404);
    source.dispute.mockResolvedValueOnce({ id: 'dispute' });
    const blocked = await read()
      .set('X-Internal-Token', await token(organizationId))
      .expect(404);
    for (const response of [foreign, missing, blocked]) {
      expect(response.body).toStrictEqual({
        code: 'NOT_FOUND',
        message: 'Order not found',
        correlationId: expect.any(String),
        timestamp: expect.any(String),
        path,
      });
    }
  });

  it('does not turn a storage outage into absence or disclose its details', async () => {
    source.findOrder.mockRejectedValueOnce(new Error('private database detail'));
    const response = await read()
      .set('X-Internal-Token', await token(organizationId))
      .expect(500);
    expect(response.text).not.toContain('private database detail');
  });
});
