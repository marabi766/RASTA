import { createHmac } from 'node:crypto';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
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
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { returnBinding, receiptProof } from '../../test/fixtures/return-write';
import { IdempotencyStore } from '../shared/idempotency';
import { ReturnReceiptInterceptor } from '../shared/return-receipt';
import { ENV } from '../tokens';
import { ReturnDispatchSourceService } from './dispatch-source';
import { InternalReturnController } from './internal-return.controller';
import { RETURN_GOODS_OWNER } from './return-goods';
import { ReturnMirrorConsumer } from './return-mirror.consumer';
import { OrderReturnsController, ReturnController } from './return.controller';
import { ReturnRepository } from './return.repository';
import { commandKeyHash, ReturnService } from './return.service';

const parts = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
const buyer = 'PROCUREMENT_USER';
const otherBuyer = 'ORGANIZATION_ADMIN';
const supplier = 'SUPPLIER';
const base = '/v1/returns';
const id = 'RET_' + '2'.repeat(26);
const item = base + '/' + id;
const key = 'return-test-key';
const cancel = { expectedStatus: 'REQUESTED' };
const decision = { decision: 'AUTHORIZE' };
const row = {
  id,
  orderId: 'ORD_' + '1'.repeat(26),
  organizationId: 'ORG-BUYER',
  supplierOrganizationId: 'ORG-SELLER',
  status: 'REQUESTED',
  requestedAt: new Date('2026-01-01T00:00:00Z'),
  lines: [
    { orderLineId: 'LINE_B', productId: 'PART_B', quantity: 2 },
    { orderLineId: 'LINE_A', productId: 'PART_A', quantity: 1 },
  ],
};

const receipt = {
  id,
  orderId: row.orderId,
  status: 'AUTHORIZED',
  version: 2,
  buyerOrganizationId: row.organizationId,
  supplierOrganizationId: row.supplierOrganizationId,
  reason: 'stored-private-reason',
  lines: row.lines,
  requestedAt: row.requestedAt.toISOString(),
  requestedBy: 'USR_TEST',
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

const order = {
  id: row.orderId,
  organizationId: row.organizationId,
  supplierOrganizationId: row.supplierOrganizationId,
};
const creation = {
  reason: receipt.reason,
  lines: [
    { orderLineId: 'LINE_A', quantity: 1 },
    { orderLineId: 'LINE_B', quantity: 2 },
  ],
};
const requested = {
  ...receipt,
  status: 'REQUESTED',
  version: 1,
  authorizedAt: null,
  authorizedBy: null,
};

function readRow(overrides: Partial<typeof row> = {}) {
  const request = { ...requested, ...row, ...overrides };
  return {
    ...request,
    lines: request.lines.map((line) => ({
      ...line,
      organizationId: request.organizationId,
      returnRequestId: request.id,
    })),
  };
}

const current = {
  ...receipt,
  ...row,
  lines: readRow().lines,
  status: 'IN_TRANSIT',
  version: 3,
  authorizedAt: new Date(receipt.authorizedAt),
  returnShipmentId: 'SHIP_LATER',
  inTransitAt: new Date('2026-01-03T00:00:00Z'),
};

// Use the real guards, service and replay path. A prior response is available if a
// command gets as far as claiming its key, even when the deployment has changed.
describe('direct return HTTP access', () => {
  const env = {
    MARKETPLACE_IDEMPOTENCY_TTL_HOURS: 24,
    MARKETPLACE_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 60,
    RASTA_PROVINCE_PROFILE: parts as string | undefined,
  };
  const findUnique = jest.fn().mockResolvedValue(current);
  const repository = new ReturnRepository({
    client: { returnRequest: { findUnique } },
  } as unknown as PrismaService);
  const repo = {
    findOrderParties: jest.fn().mockResolvedValue(order),
    findRecordedReturn: jest.fn(repository.findRecordedReturn.bind(repository)),
    list: jest.fn().mockResolvedValue([readRow()]),
    findWithLines: jest.fn().mockResolvedValue(readRow()),
    findReturnParties: jest.fn().mockResolvedValue(row),
    lockRequest: jest.fn(),
    advance: jest.fn(),
    insertHistory: jest.fn(),
  };
  const transaction = jest.fn();
  const reserve = jest.fn();
  const lookup = jest.fn();
  const idempotencyKey = { create: reserve, findUnique: lookup };
  const keyTx = { idempotencyKey, $queryRaw: jest.fn().mockResolvedValue([]) };
  const client = {
    idempotencyKey,
    $transaction: (fn: (tx: typeof keyTx) => Promise<unknown>) => fn(keyTx),
  };
  const enqueue = jest.fn();
  const goods = {
    shipmentOf: jest.fn(),
    withdraw: jest.fn(),
    mirrorFacts: jest.fn(),
    receiptEvidence: jest.fn().mockResolvedValue(null),
  };
  const mirror = new ReturnMirrorConsumer(
    jest.fn(),
    { transaction } as unknown as PrismaService,
    repo as unknown as ReturnRepository,
    { enqueue } as unknown as EventPublisher,
    { partialDispatchAllowed: false },
    { info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    goods,
  );
  let app: INestApplication;
  let store: IdempotencyStore;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ReturnController, OrderReturnsController, InternalReturnController],
      providers: [
        ReturnService,
        IdempotencyStore,
        { provide: ENV, useValue: env },
        { provide: PrismaService, useValue: { transaction, client } },
        { provide: ReturnRepository, useValue: repo },
        { provide: EventPublisher, useValue: { enqueue } },
        { provide: RETURN_GOODS_OWNER, useValue: goods },
        { provide: ReturnMirrorConsumer, useValue: mirror },
        { provide: ReturnDispatchSourceService, useValue: { read: jest.fn(), reserve: jest.fn() } },
        {
          provide: AUTH_OPTIONS,
          useValue: {
            serviceName: 'marketplace-service',
            internalTokens: {
              verify: async (token: string) => ({
                callerService: token === 'other' ? 'other-service' : 'inventory-service',
                organizationId:
                  token === 'unscoped'
                    ? undefined
                    : token === 'buyer'
                      ? row.organizationId
                      : row.supplierOrganizationId,
              }),
            },
            tokenVerifier: {
              verifyUserToken: async (token: string) => {
                const role = token === 'global-only' ? 'SYSTEM_ADMIN' : token;
                const tenantRole = token === 'SYSTEM_ADMIN' ? 'OPERATOR' : role;
                const org = role === supplier ? row.supplierOrganizationId : row.organizationId;
                return {
                  sub: 'test-user',
                  rastaUserId: role === otherBuyer ? 'USR_OTHER' : 'USR_TEST',
                  organizationId: org,
                  organizationIds: [org],
                  organizationRoles: [org + ':' + tenantRole],
                  roles: [role],
                  expiresAt: Date.now() + 60_000,
                };
              },
            },
          },
        },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_INTERCEPTOR, useClass: ReturnReceiptInterceptor },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
        {
          provide: EXCEPTION_FILTER_LOGGER,
          useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
        },
      ],
    }).compile();
    store = moduleRef.get(IdempotencyStore);
    jest.spyOn(store, 'execute');
    jest.spyOn(store, 'claim');
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI });
    const context = new RequestContextMiddleware();
    app.use(context.use.bind(context));
    await app.init();
  });

  afterAll(async () => app.close());

  beforeEach(() => {
    env.RASTA_PROVINCE_PROFILE = parts;
    reserve.mockReset();
    lookup.mockReset();
    retained({
      ...receipt,
      binding: returnBinding(key, receipt, creation),
      privateNote: 'SENTINEL',
    });
  });

  function expectNoEffects(): void {
    for (const effect of [
      store.execute,
      store.claim,
      reserve,
      lookup,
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

  it('requires tenant membership even with a global administrator role', async () => {
    const response = await request(app.getHttpServer())
      .get(base)
      .set('Authorization', 'Bearer global-only')
      .expect(403);
    expect(response.body).toMatchObject({ code: 'TENANT_MISMATCH' });
    expectNoEffects();
  });

  describe('internal receipt reconciliation', () => {
    const route = '/v1/internal/returns/' + id + '/receipt-reconciliation';

    it('refuses anonymous, user, unrelated and unscoped service calls before a lookup', async () => {
      const client = request(app.getHttpServer());
      await client.post(route).expect(401);
      await client
        .post(route)
        .set('Authorization', 'Bearer ' + supplier)
        .expect(403);
      for (const token of ['other', 'unscoped'])
        await client.post(route).set('X-Internal-Token', token).expect(403);
      await client
        .post(route)
        .set('X-Internal-Token', 'supplier')
        .set('X-Organization-Id', row.organizationId)
        .expect(403);
      expectNoEffects();
    });

    it('hides another supplier’s request and ignores receipt claims in the POST body', async () => {
      const client = request(app.getHttpServer());
      await client.post(route).set('X-Internal-Token', 'buyer').expect(404);
      expect(goods.receiptEvidence).not.toHaveBeenCalled();
      repo.findWithLines.mockResolvedValueOnce(current);
      const result = await client
        .post(route)
        .set('X-Internal-Token', 'supplier')
        .send({ receivedAt: '2026-01-03T00:00:00Z', privateNote: 'SENTINEL' })
        .expect(422);
      expect(result.text).not.toContain('SENTINEL');
      expect(goods.receiptEvidence).toHaveBeenCalledWith(row.supplierOrganizationId, id);
      expect(transaction).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('acknowledges an already mirrored receipt with no second effect or data', async () => {
      repo.findWithLines.mockResolvedValueOnce({
        ...current,
        status: 'RECEIVED',
        version: 4,
        receivedAt: new Date('2026-01-04T00:00:00Z'),
      });
      await request(app.getHttpServer())
        .post(route)
        .set('X-Internal-Token', 'supplier')
        .expect(204, '');
      expect(goods.receiptEvidence).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('keeps in-transit reads side-effect free even on repeat visits', async () => {
      const client = request(app.getHttpServer());
      for (const actor of [buyer, supplier]) {
        repo.findWithLines.mockResolvedValueOnce(current);
        await client
          .get(item)
          .set('Authorization', 'Bearer ' + actor)
          .expect(200);
      }
      expect(goods.receiptEvidence).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });
  });

  function commandProof(
    command: 'AUTHORIZE' | 'REJECT' | 'CANCEL',
    status: string,
    from = 'REQUESTED',
  ): string {
    const withdrawal = command === 'CANCEL';
    return createHmac('sha256', key)
      .update(
        JSON.stringify([
          withdrawal ? 'POST /v1/returns/:id/cancellation' : 'POST /v1/returns/:id/decisions',
          withdrawal ? row.organizationId : row.supplierOrganizationId,
          'USER',
          'USR_TEST',
          null,
          id,
          command,
          from,
          status,
          row.orderId,
          row.organizationId,
          row.supplierOrganizationId,
        ]),
      )
      .digest('hex');
  }

  describe('private return reads', () => {
    it.each([
      [buyer, 'BUYER', row.organizationId],
      [supplier, 'SUPPLIER', row.supplierOrganizationId],
    ])(
      'scopes the lookup and projects the receipt for the named %s',
      async (actor, role, organizationId) => {
        const client = request(app.getHttpServer());
        const auth = 'Bearer ' + actor;
        findUnique.mockResolvedValueOnce(readRow());
        repo.findWithLines.mockImplementationOnce(repository.findWithLines.bind(repository));
        await client.get(item).set('Authorization', auth).expect(200, requested);
        expect(findUnique).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id, OR: [{ organizationId }, { supplierOrganizationId: organizationId }] },
          }),
        );
        await client
          .get(base)
          .query({ role, limit: 1 })
          .set('Authorization', auth)
          .expect(200, { items: [requested], nextCursor: id });
        repo.list.mockResolvedValueOnce([]);
        await client
          .get(base)
          .query({ role, cursor: id })
          .set('Authorization', auth)
          .expect(200, { items: [], nextCursor: null });
      },
    );

    it.each([{ orderId: 'ORD_' + '0'.repeat(26) }, { status: 'REJECTED' }])(
      'rejects rows outside the requested filter %p',
      async (filter) => {
        const response = await request(app.getHttpServer())
          .get(base)
          .query(filter)
          .set('Authorization', 'Bearer ' + buyer)
          .expect(500);
        expect(response.text).not.toContain(requested.reason);
      },
    );

    it('hides a matching ID owned by unrelated parties', async () => {
      repo.findWithLines.mockResolvedValueOnce(readRow({ organizationId: 'OTHER' }));
      const response = await request(app.getHttpServer())
        .get(item)
        .set('Authorization', 'Bearer ' + buyer)
        .expect(404);
      expect(response.text).not.toContain(requested.reason);
    });

    it.each([
      [buyer, 'BUYER', { organizationId: 'OTHER' }],
      [supplier, 'SUPPLIER', { supplierOrganizationId: 'OTHER' }],
      [buyer, 'BUYER', { organizationId: 'OTHER', supplierOrganizationId: row.organizationId }],
      [
        supplier,
        'SUPPLIER',
        { supplierOrganizationId: 'OTHER', organizationId: row.supplierOrganizationId },
      ],
      ['SYSTEM_ADMIN', 'BUYER', { organizationId: 'OTHER' }],
    ] as const)('rejects the entire mixed page for %s as %s (#%#)', async (actor, role, change) => {
      const projected = jest.fn(() => requested.reason);
      const first = {
        ...readRow(),
        get reason() {
          return projected();
        },
      };
      const last = { ...readRow({ ...change, id: 'RET_PRIVATE' }), reason: 'SENTINEL' };
      repo.list.mockResolvedValueOnce([first, last]);
      const response = await request(app.getHttpServer())
        .get(base)
        .query({ role, limit: 2 })
        .set('Authorization', 'Bearer ' + actor)
        .expect(500);
      expect(projected).not.toHaveBeenCalled();
      expect(response.text).not.toMatch(/SENTINEL|RET_PRIVATE|stored-private-reason|nextCursor/);
    });

    it.each([buyer, supplier, 'SYSTEM_ADMIN'])('hides a substituted ID from %s', async (actor) => {
      repo.findWithLines.mockResolvedValueOnce(readRow({ id: 'RET_PRIVATE' }));
      const response = await request(app.getHttpServer())
        .get(item)
        .set('Authorization', 'Bearer ' + actor)
        .expect(404);
      expect(response.text).not.toMatch(/RET_PRIVATE|stored-private-reason/);
    });

    it.each([{ organizationId: row.supplierOrganizationId }, { returnRequestId: 'RET_PRIVATE' }])(
      'withholds a request with a foreign second line (%p)',
      async (change) => {
        const crossed = readRow();
        crossed.lines = crossed.lines.map((line, index) =>
          index === 1 ? { ...line, ...change, productId: 'SENTINEL' } : line,
        );
        repo.findWithLines.mockResolvedValueOnce(crossed);
        repo.list.mockResolvedValueOnce([crossed]);
        const client = request(app.getHttpServer());
        const detail = await client
          .get(item)
          .set('Authorization', 'Bearer ' + buyer)
          .expect(404);
        const page = await client
          .get(base + '?role=SUPPLIER')
          .set('Authorization', 'Bearer ' + supplier)
          .expect(500);
        for (const response of [detail, page]) {
          expect(response.text).not.toMatch(/SENTINEL|RET_PRIVATE|stored-private-reason/);
        }
      },
    );

    it('refuses a substituted party lookup before claiming a replay key', async () => {
      repo.findReturnParties.mockResolvedValueOnce({ ...row, id: 'RET_PRIVATE' });
      const response = await retry(item + '/decisions', supplier)
        .send(decision)
        .expect(404);
      expect(response.text).not.toMatch(/RET_PRIVATE|stored-private-reason/);
      expect(store.claim).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
    });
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
      .expect(200, {
        ...receipt,
        receiptProof: proof(supplier, receipt),
        returnProof: commandProof('AUTHORIZE', 'AUTHORIZED'),
      });
    expect(repo.list).toHaveBeenCalledTimes(1);
    expect(repo.findWithLines).toHaveBeenCalledTimes(1);
    expect(repo.findReturnParties).toHaveBeenCalledTimes(2);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    { id: 'RET_OTHER', status: 'REJECTED', buyerOrganizationId: 'OTHER', privateNote: 'SENTINEL' },
    { id: 'RET_OTHER' },
    { buyerOrganizationId: 'OTHER' },
    { supplierOrganizationId: 'OTHER' },
    { status: 'REJECTED' },
    { orderId: 'OTHER' },
    { version: 3 },
    { lines: [] },
    { lines: receipt.lines.map((line) => ({ ...line, unitPrice: 'SENTINEL' })) },
    { lines: [row.lines[0], row.lines[0]] },
    { lines: row.lines.map((line) => ({ ...line, productId: 'OTHER' })) },
    { reason: 'SENTINEL' },
    { authorizedBy: 'OTHER' },
    { requestedBy: 'OTHER' },
    { authorizedAt: null },
    { rejectedAt: receipt.authorizedAt },
    { inspectionReportDocumentId: 'SENTINEL' },
    { returnShipmentId: current.returnShipmentId },
    { dispatchReservedAt: receipt.authorizedAt },
  ])('withholds a mismatched decision %p', async (change) => {
    retained({ ...receipt, binding: returnBinding(key, receipt, creation), ...change });
    const response = await request(app.getHttpServer())
      .post(item + '/decisions')
      .set('Authorization', 'Bearer ' + supplier)
      .set('Idempotency-Key', key)
      .send(decision)
      .expect(500);
    expect(response.text).not.toContain(receipt.reason);
    expect(response.text).not.toContain('SENTINEL');
    expect(response.text).not.toMatch(/receiptProof|returnProof/);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
  });

  function retry(path: string, role: string) {
    return request(app.getHttpServer())
      .post(path)
      .set('Authorization', 'Bearer ' + role)
      .set('Idempotency-Key', key);
  }

  function retained(responseBody: object, responseStatus = 200): void {
    reserve.mockImplementation(async ({ data }: { data: object }) => {
      lookup.mockResolvedValue({ ...data, state: 'COMPLETED', responseBody, responseStatus });
      throw Object.assign(new Error('duplicate key'), { code: 'P2002' });
    });
  }

  type Snapshot = Parameters<typeof returnBinding>[1];
  function replay(view: Snapshot, status = 200): void {
    retained({ ...view, binding: returnBinding(key, view, creation) }, status);
  }

  function proof(role: string, view: Snapshot, submission = creation): string {
    return receiptProof(role, returnBinding(key, view, submission));
  }

  it.each([{}, { binding: '0'.repeat(64) }])(
    'withholds a decision without a matching binding %#',
    async (change) => {
      retained({ ...receipt, ...change });
      const response = await retry(item + '/decisions', supplier)
        .send(decision)
        .expect(500);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(response.text).not.toMatch(/stored-private-reason|receiptProof|returnProof/);
      expect(transaction).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  const createPath = '/v1/orders/' + row.orderId + '/returns';
  const returnProof = createHmac('sha256', key)
    .update(
      JSON.stringify([
        'POST /v1/orders/:id/returns',
        row.organizationId,
        'USER',
        'USR_TEST',
        null,
        row.orderId,
        id,
        row.supplierOrganizationId,
        creation.reason,
        [
          ['LINE_A', 1],
          ['LINE_B', 2],
        ],
      ]),
    )
    .digest('hex');

  it('canonicalizes reversed input lines without storing the proof in the receipt', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const tx = { idempotencyKey: { updateMany } } as unknown as ExtendedPrismaClient;
    reserve.mockResolvedValueOnce(undefined);
    const service = jest.spyOn(app.get(ReturnService), 'request');
    service.mockImplementationOnce(async (_orderId, _dto, _key, record) => {
      await record?.(tx, requested);
      return requested;
    });
    const reversed = { ...creation, lines: [...creation.lines].reverse() };
    try {
      await retry(createPath, buyer)
        .send(reversed)
        .expect(201, {
          ...requested,
          returnProof,
          receiptProof: proof(buyer, requested, reversed),
        });
      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            responseBody: { ...requested, binding: returnBinding(key, requested, reversed) },
          }),
        }),
      );
      expect(requested).not.toHaveProperty('returnProof');
    } finally {
      service.mockRestore();
    }
  });

  it('regenerates the proof after dispatch only for the recorded creation key and parties', async () => {
    replay(requested, 201);
    await retry(createPath, buyer)
      .send(creation)
      .expect(201, { ...requested, returnProof, receiptProof: proof(buyer, requested) });
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ...order,
          id,
          orderId: row.orderId,
          history: {
            some: {
              organizationId: row.organizationId,
              returnRequestId: id,
              actorId: 'USR_TEST',
              toStatus: 'REQUESTED',
              version: 1,
              commandKeyHash: commandKeyHash('POST /v1/orders/:id/returns', row.orderId, key),
            },
          },
        },
      }),
    );
    expect(transaction).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'different reason' },
    { lines: creation.lines.slice(1) },
    { lines: creation.lines.map((line) => ({ ...line, quantity: 3 })) },
    {
      lines: creation.lines.map((line) => ({ ...line, orderLineId: line.orderLineId + '_OTHER' })),
    },
  ])('checks the actual creation submission %p', async (change) => {
    replay(requested, 201);
    const response = await retry(createPath, buyer)
      .send({ ...creation, ...change })
      .expect(500);
    expect(response.text).not.toContain(receipt.reason);
    expect(findUnique).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('withholds the proof when a different buyer actor has no matching history', async () => {
    replay(requested, 201);
    findUnique.mockResolvedValueOnce(null);
    const response = await retry(createPath, otherBuyer).send(creation).expect(500);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          history: { some: expect.objectContaining({ actorId: 'USR_OTHER' }) },
        }),
      }),
    );
    expect(response.text).not.toContain('returnProof');
    expect(response.text).not.toContain(receipt.reason);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('withholds another request on the same order without matching command history', async () => {
    replay({ ...requested, id: 'RET_' + '4'.repeat(26) }, 201);
    findUnique.mockResolvedValueOnce(null);
    const response = await retry(createPath, buyer).send(creation).expect(500);
    expect(response.text).not.toContain(receipt.reason);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('checks order access again after claiming a creation receipt', async () => {
    replay(requested, 201);
    repo.findOrderParties.mockResolvedValueOnce(order).mockResolvedValueOnce(null);
    await retry(createPath, buyer).send(creation).expect(404);
    expect(findUnique).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('rejects wrong stored success codes before reading command history', async () => {
    replay(requested, 200);
    await retry(createPath, buyer).send(creation).expect(500);
    replay(receipt, 201);
    await retry(item + '/decisions', supplier)
      .send(decision)
      .expect(500);
    expect(findUnique).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  const withdrawn = {
    ...requested,
    status: 'CANCELLED',
    version: 2,
    cancelledFrom: 'REQUESTED',
    cancelledBy: 'USR_TEST',
    cancelledAt: receipt.authorizedAt,
  };
  const recordedWithdrawal = {
    ...withdrawn,
    ...row,
    status: withdrawn.status,
    lines: readRow().lines,
    cancelledAt: new Date(withdrawn.cancelledAt),
  };
  const rejected = {
    ...requested,
    status: 'REJECTED',
    version: 2,
    rejectedAt: receipt.authorizedAt,
    rejectedBy: 'USR_TEST',
  };
  const recordedRejection = {
    ...rejected,
    ...row,
    status: rejected.status,
    lines: readRow().lines,
    rejectedAt: new Date(rejected.rejectedAt),
  };

  describe.each([
    {
      command: 'request',
      path: createPath,
      role: buyer,
      body: creation,
      view: requested,
      recorded: current,
    },
    {
      command: 'authorize',
      path: item + '/decisions',
      role: supplier,
      body: decision,
      view: receipt,
      recorded: current,
    },
    {
      command: 'reject',
      path: item + '/decisions',
      role: supplier,
      body: { decision: 'REJECT' },
      view: rejected,
      recorded: recordedRejection,
    },
    {
      command: 'cancel',
      path: item + '/cancellation',
      role: buyer,
      body: cancel,
      view: withdrawn,
      recorded: recordedWithdrawal,
    },
    {
      command: 'reconcile',
      path: item + '/dispatch-reconciliation',
      role: buyer,
      body: undefined,
      view: receipt,
      recorded: current,
    },
  ])('$command retry', ({ command, path, role, body, view, recorded }) => {
    it.each([{ organizationId: row.supplierOrganizationId }, { returnRequestId: 'RET_PRIVATE' }])(
      'refuses a crossed second line before projecting the filing (%p)',
      async (change) => {
        if (command === 'reconcile') {
          env.RASTA_PROVINCE_PROFILE = JSON.stringify({
            provinceId: 'test',
            modules: ['parts', 'inventory', 'return-shipments'],
          });
          retained(view);
        } else {
          replay(view, command === 'request' ? 201 : 200);
        }
        const projected = jest.fn(() => recorded.reason);
        findUnique.mockResolvedValueOnce({
          ...recorded,
          get reason() {
            return projected();
          },
          lines: recorded.lines.map((line, index) => (index === 1 ? { ...line, ...change } : line)),
        });
        const response = await retry(path, role).send(body).expect(500);
        expect(findUnique).toHaveBeenCalledTimes(1);
        expect(projected).not.toHaveBeenCalled();
        expect(response.text).not.toMatch(
          /stored-private-reason|RET_PRIVATE|receiptProof|returnProof/,
        );
        expect(transaction).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        expect(goods.withdraw).not.toHaveBeenCalled();
        expect(goods.shipmentOf).not.toHaveBeenCalled();
      },
    );
  });

  it.each([
    { id: 'RET_PRIVATE' },
    { orderId: 'ORD_PRIVATE' },
    { organizationId: 'ORG_PRIVATE' },
    { supplierOrganizationId: 'ORG_PRIVATE' },
  ])(
    'checks the recorded filing against the expected parties before projection (%p)',
    async (change) => {
      const projected = jest.fn(() => current.reason);
      findUnique.mockResolvedValueOnce({
        ...current,
        ...change,
        lines: readRow(change).lines,
        get reason() {
          return projected();
        },
      });
      replay(requested, 201);
      const response = await retry(createPath, buyer).send(creation).expect(500);
      expect(findUnique).toHaveBeenCalledTimes(1);
      expect(projected).not.toHaveBeenCalled();
      expect(response.text).not.toMatch(/stored-private-reason|PRIVATE|receiptProof|returnProof/);
      expect(transaction).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      command: 'AUTHORIZE',
      role: supplier,
      route: '/decisions',
      body: decision,
      snapshot: receipt,
    },
    { command: 'CANCEL', role: buyer, route: '/cancellation', body: cancel, snapshot: withdrawn },
  ] as const)(
    'proves fresh and replayed $command identically without persisting the proof',
    async ({ command, role, route, body, snapshot }) => {
      const updateMany = jest.fn().mockResolvedValue({ count: 1 });
      const tx = { idempotencyKey: { updateMany } } as unknown as ExtendedPrismaClient;
      reserve.mockResolvedValueOnce(undefined);
      const service = app.get(ReturnService);
      const fresh =
        command === 'AUTHORIZE'
          ? jest.spyOn(service, 'authorize').mockImplementationOnce(async (_id, _key, record) => {
              await record?.(tx, receipt);
              return receipt;
            })
          : jest
              .spyOn(service, 'cancel')
              .mockImplementationOnce(async (_id, _dto, _key, record) => {
                await record?.(tx, withdrawn);
                return withdrawn;
              });
      try {
        const expected = {
          ...snapshot,
          receiptProof: proof(role, snapshot),
          returnProof: commandProof(command, snapshot.status),
        };
        await retry(item + route, role)
          .send(body)
          .expect(200, expected);
        expect(updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              responseBody: { ...snapshot, binding: returnBinding(key, snapshot, creation) },
            }),
          }),
        );
        expect(snapshot).not.toHaveProperty('returnProof');
        if (command === 'CANCEL') {
          findUnique.mockResolvedValueOnce(recordedWithdrawal);
        }
        replay(snapshot);
        await retry(item + route, role)
          .send(body)
          .expect(200, expected);
        expect(fresh).toHaveBeenCalledTimes(1);
      } finally {
        fresh.mockRestore();
      }
    },
  );

  it('replays rejection with the original decision stamps', async () => {
    findUnique.mockResolvedValueOnce(recordedRejection);
    replay(rejected);
    await retry(item + '/decisions', supplier)
      .send({ decision: 'REJECT' })
      .expect(200, {
        ...rejected,
        receiptProof: proof(supplier, rejected),
        returnProof: commandProof('REJECT', 'REJECTED'),
      });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('requires the cancellation predecessor the buyer actually submitted', async () => {
    const cancelled = {
      ...receipt,
      status: 'CANCELLED',
      version: 3,
      cancelledFrom: 'AUTHORIZED',
      cancelledAt: '2026-01-03T00:00:00.000Z',
      cancelledBy: 'USR_TEST',
    };
    replay(cancelled);
    await retry(item + '/cancellation', buyer)
      .send(cancel)
      .expect(500);
    expect(findUnique).not.toHaveBeenCalled();
    findUnique.mockResolvedValueOnce({
      ...row,
      ...cancelled,
      lines: readRow().lines,
      requestedAt: row.requestedAt,
      authorizedAt: current.authorizedAt,
      cancelledAt: new Date(cancelled.cancelledAt),
    });
    replay(cancelled);
    await retry(item + '/cancellation', buyer)
      .send({ expectedStatus: 'AUTHORIZED' })
      .expect(200, {
        ...cancelled,
        receiptProof: proof(buyer, cancelled),
        returnProof: commandProof('CANCEL', 'CANCELLED', 'AUTHORIZED'),
      });
    expect(goods.shipmentOf).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('verifies a recorded release independently of a later dispatch', async () => {
    env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'test',
      modules: ['parts', 'inventory', 'return-shipments'],
    });
    retained({
      ...receipt,
      privateNote: 'SENTINEL',
      lines: receipt.lines.map((line) => ({ ...line, unitPrice: 'SENTINEL' })),
    });
    await retry(item + '/dispatch-reconciliation', buyer).expect(200, receipt);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          releases: {
            some: {
              returnRequestId: id,
              organizationId: row.organizationId,
              releasedBy: 'USR_TEST',
              commandKeyHash: commandKeyHash(
                'POST /v1/returns/:id/dispatch-reconciliation',
                id,
                key,
              ),
            },
          },
        }),
      }),
    );
    findUnique.mockResolvedValueOnce(null);
    await retry(item + '/dispatch-reconciliation', buyer).expect(500);
    expect(goods.withdraw).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('withholds a stored cancellation if the return no longer belongs to the buyer', async () => {
    replay(withdrawn);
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
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});
