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
import { expectNotDisclosed } from '@rasta/testing';
import request from 'supertest';
import { EventPublisher } from '../events/publisher';
import { PrismaService } from '../prisma/prisma.service';
import { hashRequestBody, IdempotencyStore } from '../shared/idempotency';
import { ENV } from '../tokens';
import { OfferController, ProductController } from './catalogue.controller';
import { OrderSupplierStanding } from '../order/order-supplier-standing';
import { CatalogueService } from './catalogue.service';
import { createOfferSchema, createProductSchema, updateOfferSchema } from './dto';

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
  const env = { RASTA_PROVINCE_PROFILE: disabled, MARKETPLACE_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 60 };
  // Exercise the real reservation and result verification on a duplicate insert.
  const idempotencyKey = {
    create: jest.fn().mockRejectedValue(Object.assign(new Error('duplicate'), { code: 'P2002' })),
    findUnique: jest.fn(),
  };
  const tx = { idempotencyKey, $queryRaw: jest.fn().mockResolvedValue([]) };
  const productKey = 'test-product-retry';
  const offerKey = 'test-catalogue-retry';

  function completed(
    endpoint: string,
    key: string,
    status: number,
    dto: object,
    receipt: object,
    boundReceipt = receipt,
  ): void {
    const caller = { authType: 'USER', userId: 'USR_TEST', service: null };
    const body = endpoint === 'PATCH /v1/offers/:id' ? { id: 'OFR_TEST', body: dto } : dto;
    const requestHash = hashRequestBody({ caller, body });
    const resultId = hashRequestBody({ caller, body: { dto, receipt: boundReceipt } });
    const binding = hashRequestBody({
      organizationId: 'ORG_TEST',
      endpoint,
      key,
      requestHash,
      status,
      resultId,
    });
    idempotencyKey.findUnique.mockResolvedValue({
      state: 'COMPLETED',
      expiresAt: new Date('2100-01-01T00:00:00Z'),
      requestHash,
      claimToken: `result:v2:${resultId}:${binding}`,
      responseStatus: status,
      responseBody: { ...receipt, privateNote: 'SENTINEL' },
    });
  }

  const findMany = jest.fn().mockResolvedValue([]);
  const isEligible = jest.fn();
  const findUnique = jest.fn();
  const prices = jest.fn();
  const findProduct = jest.fn();
  const readClient = jest.fn(() => ({
    idempotencyKey,
    $transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
    product: { findUnique: findProduct },
    offer: { findMany, findUnique },
    offerPriceHistory: { findMany: prices },
  }));
  let store: IdempotencyStore;
  const transaction = jest.fn();
  const enqueue = jest.fn();
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProductController, OfferController],
      providers: [
        CatalogueService,
        { provide: OrderSupplierStanding, useValue: { isEligible } },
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
    store = moduleRef.get(IdempotencyStore);
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI });
    const context = new RequestContextMiddleware();
    app.use(context.use.bind(context));
    await app.init();
  });

  afterAll(async () => app.close());

  beforeEach(() => {
    jest.clearAllMocks();
    idempotencyKey.findUnique.mockReset();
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

  it.each(['', '0', '-1', '1.5', '1e2', ' 2', '1000001', ['1', '2']])(
    'rejects invalid quantities on both buyer routes before storage (case %#)',
    async (quantity) => {
      env.RASTA_PROVINCE_PROFILE = enabled;
      for (const path of ['/v1/products', '/v1/products/PRD_TEST/offers']) {
        const response = await request(app.getHttpServer())
          .get(path)
          .query({ quantity })
          .set('Authorization', 'Bearer ' + buyer)
          .expect(400);
        expect(response.body.code).toBe('VALIDATION_FAILED');
      }
      expectNoEffects();
      expect(isEligible).not.toHaveBeenCalled();
    },
  );

  it('only checks suppliers able to fill the requested quantity on product detail', async () => {
    env.RASTA_PROVINCE_PROFILE = enabled;
    const short = {
      ...offer,
      id: 'OFR_SHORT',
      organizationId: 'ORG_SHORT',
      product: { id: offer.productId, status: 'ACTIVE', kind: 'GOOD' },
      status: 'PUBLISHED',
      minimumQuantity: 1,
      unitPriceMinor: 1n,
    };
    findMany.mockResolvedValueOnce([
      short,
      {
        ...short,
        id: 'OFR_FULL',
        organizationId: 'ORG_FULL',
        availableQuantity: 1_000_000,
        unitPriceMinor: 2n,
      },
    ]);
    isEligible.mockResolvedValueOnce(true);
    const response = await request(app.getHttpServer())
      .get('/v1/products/PRD_TEST/offers')
      .query({ quantity: '1000000' })
      .set('Authorization', 'Bearer ' + buyer)
      .expect(200);
    expect(response.body.items).toMatchObject([
      { id: 'OFR_FULL', supplierQualification: 'QUALIFIED' },
      { id: 'OFR_SHORT', supplierQualification: 'UNAVAILABLE' },
    ]);
    expect(isEligible.mock.calls).toEqual([['ORG_FULL']]);
  });

  it.each([
    ['/v1/products', ''],
    ['/v1/products', 'PRD_TEST'],
    ['/v1/products', `${'a'.repeat(65)}.${'0'.repeat(64)}`],
    ['/v1/products', `PRD_TEST.${'0'.repeat(64)}`],
    ['/v1/products/PRD_TEST/offers', `PRD_TEST.${'0'.repeat(64)}`],
  ])('rejects invalid continuation on %s before storage (%#)', async (path, cursor) => {
    env.RASTA_PROVINCE_PROFILE = enabled;
    const response = await request(app.getHttpServer())
      .get(path)
      .query({ cursor })
      .set('Authorization', 'Bearer ' + buyer)
      .expect(400);
    expect(response.body.code).toBe('VALIDATION_FAILED');
    if (cursor) expect(JSON.stringify(response.body)).not.toContain(cursor);
    expectNoEffects();
  });

  describe.each([
    { command: 'draft', method: 'post', path: '/v1/offers', body: offer },
    { command: 'publish', method: 'post', path: '/v1/offers', body: { ...offer, publish: true } },
    { command: 'reprice', method: 'patch', path: '/v1/offers/OFR_TEST', body: priceEdit },
  ] as const)('$command', ({ method, path, body }) => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each(['0', '0000'])(
      'rejects zero price %s before key access or writes',
      async (unitPriceMinor) => {
        env.RASTA_PROVINCE_PROFILE = enabled;
        const run = jest.spyOn(store, 'run');
        await request(app.getHttpServer())
          [method](path)
          .set('Authorization', 'Bearer ' + seller)
          .set('Idempotency-Key', 'test-zero-price')
          .send({ ...body, unitPriceMinor })
          .expect(400);
        expect(run).not.toHaveBeenCalled();
        expectNoEffects();
      },
    );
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

  it.each(['WITHDRAWN', 'SUSPENDED'])(
    'guards the %s filter for the active organization',
    async (status) => {
      env.RASTA_PROVINCE_PROFILE = enabled;
      const client = request(app.getHttpServer());
      await client
        .get('/v1/offers?status=DRAFT&status=PUBLISHED')
        .set('Authorization', 'Bearer ' + seller)
        .expect(400);
      await client
        .get('/v1/offers')
        .query({ status })
        .set('Authorization', 'Bearer ' + buyer)
        .expect(403);
      expect(findMany).not.toHaveBeenCalled();
      await client
        .get('/v1/offers')
        .query({ status })
        .set('Authorization', 'Bearer ' + seller)
        .expect(200, { items: [], nextCursor: null });
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { organizationId: 'ORG_TEST', status } }),
      );
    },
  );

  it('keeps seller reads authenticated, role restricted and tenant scoped with parts enabled', async () => {
    env.RASTA_PROVINCE_PROFILE = enabled;
    const client = request(app.getHttpServer());
    const search = () => client.get('/v1/offers').query({ q: 'OFR_TEST', productId: 'PRD_TEST' });
    await search().expect(401);
    await search()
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
    await search()
      .set('Authorization', 'Bearer ' + seller)
      .expect(200, { items: [], nextCursor: null });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'ORG_TEST',
          productId: 'PRD_TEST',
          OR: expect.arrayContaining([{ id: 'OFR_TEST' }]),
        }),
      }),
    );
  });

  it.each([
    { path: '/v1/offers', role: seller },
    { path: '/v1/products/PRD_TEST/offers', role: buyer },
  ])('withholds substituted drafts from $path and its error body', async ({ path, role }) => {
    env.RASTA_PROVINCE_PROFILE = enabled;
    const privateStock = 987654;
    const correlationId = '01JABCDEFGHJKMNPQRSTVWXYZ0';
    findMany.mockResolvedValueOnce([
      {
        ...offer,
        availableQuantity: privateStock,
        id: 'OFR_PRIVATE',
        organizationId: 'ORG_FOREIGN',
        productId: 'PRD_OTHER',
        product: { id: 'PRD_OTHER', status: 'ACTIVE', kind: 'GOOD' },
        status: 'DRAFT',
        minimumQuantity: 1,
        unitPriceMinor: BigInt(offer.unitPriceMinor),
        updatedAt: new Date(priceEdit.expectedRevision),
      },
    ]);
    const response = await request(app.getHttpServer())
      .get(path)
      .set('x-correlation-id', correlationId)
      .set('Authorization', 'Bearer ' + role)
      .expect(500);
    expect(response.body).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(response.body).not.toHaveProperty('items');
    expectNotDisclosed(
      response.body,
      [
        'OFR_PRIVATE',
        'ORG_FOREIGN',
        'PRD_OTHER',
        offer.unitPriceMinor,
        String(privateStock),
        priceEdit.expectedRevision,
      ],
      { metadata: { correlationId } },
    );
  });

  it('treats a different active product as missing on the compare page', async () => {
    env.RASTA_PROVINCE_PROFILE = enabled;
    findProduct.mockResolvedValueOnce({
      ...product,
      id: 'PRD_OTHER',
      status: 'ACTIVE',
      kind: 'GOOD',
    });
    const response = await request(app.getHttpServer())
      .get('/v1/products/PRD_TEST')
      .set('Authorization', 'Bearer ' + buyer)
      .expect(404);
    expect(response.text).not.toContain('PRD_OTHER');
  });

  describe('completed product keys', () => {
    const dto = createProductSchema.parse({ ...product, description: 'فیلتر روغن' });
    const created = { ...dto, id: 'PRD_TEST', status: 'ACTIVE' };
    const row = { ...created, organizationId: 'ORG_TEST', createdBy: 'USR_TEST' };

    beforeEach(() => {
      env.RASTA_PROVINCE_PROFILE = enabled;
      findProduct.mockResolvedValue(row);
    });

    afterEach(() => {
      expect(transaction).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });

    function retry(receipt: object = created, role = seller, boundReceipt = receipt): request.Test {
      // A matching digest must still pass independent checks of the request and live row.
      completed('POST /v1/products', productKey, 201, dto, receipt, boundReceipt);
      return request(app.getHttpServer())
        .post('/v1/products')
        .set('Authorization', 'Bearer ' + role)
        .set('Idempotency-Key', productKey)
        .send(dto);
    }

    it('requires current permission and projects only the original catalogue fields', async () => {
      await retry(created, buyer).expect(403);
      expect(idempotencyKey.create).not.toHaveBeenCalled();
      expect(idempotencyKey.findUnique).not.toHaveBeenCalled();
      await retry().expect(201, created);
      expect(idempotencyKey.findUnique).toHaveBeenCalledWith({
        where: {
          organizationId_endpoint_key: {
            organizationId: row.organizationId,
            endpoint: 'POST /v1/products',
            key: productKey,
          },
        },
      });
    });

    it('refuses a substituted product before using its ID for a live lookup', async () => {
      const response = await retry({ ...created, id: 'PRD_OTHER' }, seller, created).expect(500);
      expect(response.body).toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(response.text).not.toContain('PRD_OTHER');
      expect(response.text).not.toContain('SENTINEL');
      expect(idempotencyKey.findUnique).toHaveBeenCalledTimes(1);
      expect(findProduct).not.toHaveBeenCalled();
    });

    it.each([
      { sku: 'OTHER' },
      { name: 'قطعه دیگر' },
      { description: null },
      { category: 'OTHER' },
      { kind: 'SERVICE' },
      { unit: 'بسته' },
    ])('refuses changed terms %j even if the row agrees with the receipt', async (change) => {
      findProduct.mockResolvedValue({ ...row, ...change });
      await retry({ ...created, ...change }).expect(500);
    });

    it.each([
      { organizationId: 'ORG_FOREIGN' },
      { createdBy: 'USR_OTHER' },
      { sku: 'OTHER' },
      { id: 'PRD_OTHER' },
    ])('rejects a conflicting live product %j even for an operator', async (change) => {
      findProduct.mockResolvedValue({ ...row, ...change });
      const response = await retry(created, 'SYSTEM_ADMIN').expect(500);
      expect(response.body).toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(response.text).not.toContain('ORG_FOREIGN');
      expect(response.text).not.toContain('SENTINEL');
      expect(findProduct).toHaveBeenCalledWith({
        where: { id: created.id, organizationId: row.organizationId },
      });
    });

    it.each([null, { ...row, status: 'ARCHIVED' }])(
      'returns 404 when the product is gone or archived',
      async (current) => {
        findProduct.mockResolvedValue(current);
        await retry().expect(404);
      },
    );
  });

  describe('completed seller offer keys', () => {
    const created = {
      ...offer,
      id: 'OFR_TEST',
      supplierOrganizationId: 'ORG_TEST',
      currency: 'IRR',
      minimumQuantity: 1,
      supplierQualification: 'UNAVAILABLE',
      status: 'DRAFT',
      version: 1,
      revision: priceEdit.expectedRevision,
    };
    const edited = {
      ...created,
      unitPriceMinor: priceEdit.unitPriceMinor,
      version: 2,
      revision: '2026-10-20T12:00:00.001Z',
    };
    const later = {
      ...created,
      organizationId: 'ORG_TEST',
      createdBy: 'USR_TEST',
      unitPriceMinor: 200n,
      leadTimeDays: 4,
      availableQuantity: 0,
      status: 'WITHDRAWN',
      version: 3,
      updatedAt: new Date('2026-10-20T12:00:00.003Z'),
    };
    const first = {
      version: 1,
      unitPriceMinor: BigInt(offer.unitPriceMinor),
      currency: 'IRR',
      changedBy: 'USR_TEST',
    };
    const second = { ...first, version: 2, unitPriceMinor: 110n };

    beforeEach(() => {
      env.RASTA_PROVINCE_PROFILE = enabled;
      findUnique.mockResolvedValue(later);
      prices.mockResolvedValue([first, second]);
    });

    afterEach(() => {
      expect(transaction).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });

    function retry(
      method: 'post' | 'patch',
      dto: object,
      receipt: object,
      status = method === 'post' ? 201 : 200,
      role = seller,
    ): request.Test {
      // Supply a matching binding so these cases still exercise authorization
      // and the independent checks against the offer and its price history.
      const schema = method === 'post' ? createOfferSchema : updateOfferSchema;
      const endpoint = method === 'post' ? 'POST /v1/offers' : 'PATCH /v1/offers/:id';
      completed(endpoint, offerKey, status, schema.parse(dto), receipt);
      return request(app.getHttpServer())
        [method](method === 'post' ? '/v1/offers' : '/v1/offers/OFR_TEST')
        .set('Authorization', 'Bearer ' + role)
        .set('Idempotency-Key', offerKey)
        .send(dto);
    }

    async function rejected(call: request.Test): Promise<void> {
      const response = await call.expect(500);
      expect(response.body).toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(response.text).not.toContain('SENTINEL');
      expect(response.text).not.toContain('ORG_FOREIGN');
    }

    it('rejects a substituted authorization row before claiming or disclosing a receipt', async () => {
      findUnique.mockResolvedValueOnce({ ...later, id: 'OFR_SENTINEL' });
      await rejected(retry('patch', priceEdit, edited));
      expect(idempotencyKey.create).not.toHaveBeenCalled();
      expect(idempotencyKey.findUnique).not.toHaveBeenCalled();
    });

    it('projects the original creation and repricing after further edits without rounding money', async () => {
      await retry('post', { ...offer, unitPriceMinor: '0' + offer.unitPriceMinor }, created).expect(
        201,
        created,
      );
      await retry('patch', priceEdit, edited).expect(200, edited);
      expect(prices).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { organizationId: 'ORG_TEST', offerId: created.id, version: { in: [1, 2] } },
        }),
      );
    });

    it('accepts padded positive prices with zero stock on publication and repricing', async () => {
      const published = { ...created, availableQuantity: 0, status: 'PUBLISHED' };
      await retry(
        'post',
        {
          ...offer,
          publish: true,
          availableQuantity: 0,
          unitPriceMinor: '00' + offer.unitPriceMinor,
        },
        published,
      ).expect(201, published);
      const repriced = { ...edited, availableQuantity: 0 };
      await retry(
        'patch',
        { ...priceEdit, availableQuantity: 0, unitPriceMinor: '00' + priceEdit.unitPriceMinor },
        repriced,
      ).expect(200, repriced);
    });

    it('requires the original success status for each command', async () => {
      await rejected(retry('post', offer, created, 200));
      await rejected(retry('patch', priceEdit, edited, 201));
    });

    it.each([
      { supplierOrganizationId: 'ORG_FOREIGN' },
      { productId: 'PRD_OTHER' },
      { currency: 'USD' },
      { unitPriceMinor: '9007199254740992' },
      { availableQuantity: 0 },
      { leadTimeDays: 2 },
      { minimumQuantity: undefined },
      { status: 'PUBLISHED' },
      { version: 2 },
      { revision: '2026-10-20T12:00:00.004Z' },
    ])('withholds inconsistent creation %p', async (change) => {
      await rejected(retry('post', offer, { ...created, ...change }));
    });

    it.each([
      { id: 'OFR_OTHER', supplierOrganizationId: 'ORG_FOREIGN', unitPriceMinor: '0', version: 99 },
      { id: 'OFR_OTHER' },
      { supplierOrganizationId: 'ORG_FOREIGN' },
      { productId: 'PRD_OTHER' },
      { unitPriceMinor: '0' },
      { minimumQuantity: 2 },
      { availableQuantity: -1 },
      { status: 'UNKNOWN' },
      { version: 1 },
      { version: 3 },
      { version: 99 },
      { revision: '2026-10-20T11:59:59.999Z' },
      { revision: created.revision },
      { revision: '2026-10-20T12:00:00.004Z' },
    ])('withholds inconsistent price edit %p', async (change) => {
      await rejected(retry('patch', priceEdit, { ...edited, ...change }));
    });

    it('binds requested stock, delivery and status even when the price is correct', async () => {
      for (const change of [{ availableQuantity: 1 }, { leadTimeDays: 3 }, { status: 'PUBLISHED' }])
        await rejected(retry('patch', { ...priceEdit, ...change }, edited));
    });

    it('requires an attributable historical price and a reason for a new quote version', async () => {
      for (const history of [
        [first],
        [second],
        [first, { ...second, changedBy: 'USR_OTHER' }],
        [first, { ...second, unitPriceMinor: 0n }],
      ]) {
        prices.mockResolvedValueOnce(history);
        await rejected(retry('patch', priceEdit, edited));
      }
      prices.mockResolvedValue([first, { ...first, version: 2 }]);
      const unchanged = { ...edited, unitPriceMinor: offer.unitPriceMinor };
      await rejected(
        retry('patch', { ...priceEdit, unitPriceMinor: offer.unitPriceMinor }, unchanged),
      );
      const delivery = { ...unchanged, leadTimeDays: 3 };
      await retry(
        'patch',
        { ...priceEdit, unitPriceMinor: undefined, leadTimeDays: 3 },
        delivery,
      ).expect(200, delivery);
    });

    it('distinguishes no-op, stock and publication revisions from a new quote', async () => {
      const same = { ...priceEdit, unitPriceMinor: offer.unitPriceMinor };
      const advanced = { ...created, revision: edited.revision };
      await retry('patch', same, created).expect(200, created);
      await rejected(retry('patch', same, advanced));
      const stock = { ...advanced, availableQuantity: 5 };
      await retry('patch', { ...same, availableQuantity: 5 }, stock).expect(200, stock);
      const publish = { expectedRevision: created.revision, status: 'PUBLISHED' };
      const published = { ...advanced, status: 'PUBLISHED' };
      await retry('patch', publish, published).expect(200, published);
      await rejected(retry('patch', publish, { ...published, revision: created.revision }));
    });

    it('requires an exact public snapshot at the current revision', async () => {
      findUnique.mockResolvedValue({
        ...later,
        ...edited,
        unitPriceMinor: 110n,
        updatedAt: new Date(edited.revision),
      });
      await retry('patch', priceEdit, edited).expect(200, edited);
      await rejected(retry('patch', priceEdit, { ...edited, availableQuantity: 0 }));
    });

    it('rejects a different creator or a missing original price on POST', async () => {
      findUnique.mockResolvedValueOnce({ ...later, createdBy: 'USR_OTHER' });
      await rejected(retry('post', offer, created));
      prices.mockResolvedValueOnce([]);
      await rejected(retry('post', offer, created));
    });

    it('rechecks access after claim and never reads a foreign seller’s price history on denial', async () => {
      findUnique.mockResolvedValueOnce(later).mockResolvedValueOnce(null);
      await retry('patch', priceEdit, edited).expect(404);
      expect(findUnique).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { id: created.id, organizationId: 'ORG_TEST' } }),
      );
      expect(prices).not.toHaveBeenCalled();
    });

    it('allows an operator to correct a foreign offer but keeps creation in the caller organization', async () => {
      findUnique.mockResolvedValue({ ...later, organizationId: 'ORG_FOREIGN' });
      const correction = { ...edited, supplierOrganizationId: 'ORG_FOREIGN' };
      await retry('patch', priceEdit, correction, 200, 'SYSTEM_ADMIN').expect(200, correction);
      expect(prices).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ organizationId: 'ORG_FOREIGN' }),
        }),
      );
      await rejected(
        retry(
          'post',
          offer,
          { ...created, supplierOrganizationId: 'ORG_FOREIGN' },
          201,
          'SYSTEM_ADMIN',
        ),
      );
    });
  });
});
