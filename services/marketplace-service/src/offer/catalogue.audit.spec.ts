import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { MarketplaceEnv } from '../config/env';
import type { EventPublisher } from '../events/publisher';
import { MARKETPLACE_EVENTS, validateMarketplacePayload } from '../events/events';
import { priceOrder } from '../order/pricing';
import type { PrismaService } from '../prisma/prisma.service';
import { IdempotencyStore, targeted } from '../shared/idempotency';
import { OfferController, ProductController } from './catalogue.controller';
import { CatalogueService, toOfferView } from './catalogue.service';
import { createOfferSchema, createProductSchema, updateOfferSchema } from './dto';

/**
 * Catalogue changes that used to publish nothing are audited (AGENTS.md S-06,
 * global audit L7-14): a product, a draft offer, and an offer change that
 * leaves it unpublished. One event each, in the write's transaction, under
 * the owning supplier's tenant.
 *
 * That the event and the row really commit together is proven against
 * PostgreSQL in `test/audit-records.int-spec.ts`.
 */

const SUPPLIER = 'ORG-SUPPLIER';
const sharedProduct = { id: 'PRD_1', status: 'ACTIVE', organizationId: 'ORG-CATALOGUE' };
const T0 = new Date('2026-09-25T10:00:00.000Z');

function asSupplier<T>(fn: () => Promise<T>, userId = 'USR_SUP', role = 'SUPPLIER'): Promise<T> {
  const context = {
    correlationId: 'COR_1',
    requestId: 'REQ_1',
    organizationId: SUPPLIER,
    userId,
    roles: [role],
    organizationIds: [],
    authType: 'USER',
    startedAt: 0,
  } as RequestContext;
  return runWithContext(context, fn);
}

function offerRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'OFR_1',
    organizationId: SUPPLIER,
    productId: 'PRD_1',
    unitPriceMinor: 250000n,
    currency: 'IRR',
    availableQuantity: 10,
    leadTimeDays: 3,
    minimumQuantity: 1,
    status: 'PUBLISHED',
    version: 1,
    publishedAt: T0,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function offerLock({ id, organizationId }: ReturnType<typeof offerRow>) {
  return { id, organizationId };
}

function harness(existingOffer = offerRow()) {
  const returning = jest.fn((row: Record<string, unknown>) => row);
  const committed: Record<string, unknown>[] = [];
  let staged: Record<string, unknown> | undefined;
  function write(row: Record<string, unknown>): Record<string, unknown> {
    staged = row;
    return returning(row);
  }
  const enqueued: Array<{
    tx: unknown;
    eventName: string;
    organizationId: string;
    payload: unknown;
  }> = [];
  const tx = {
    $queryRaw: jest
      .fn()
      .mockImplementation(async ({ sql }: { sql: string }) =>
        sql.includes('FROM "product"') ? [sharedProduct] : [offerLock(existingOffer)],
      ),
    idempotencyKey: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    product: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) =>
        write({ ...data, status: 'ACTIVE', createdAt: T0, updatedAt: T0, updatedBy: null }),
      ),
      findUnique: jest.fn(async () => ({ id: 'PRD_1', status: 'ACTIVE' })),
    },
    offer: {
      findMany: jest
        .fn<
          Promise<Record<string, unknown>[]>,
          [{ where: { productId: string; status: string } }]
        >()
        .mockResolvedValue([]),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) =>
        write({
          minimumQuantity: 1,
          version: 1,
          updatedBy: null,
          updatedAt: T0,
          ...data,
          createdAt: T0,
        }),
      ),
      findUnique: jest.fn(async () => existingOffer),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) =>
        write({
          ...existingOffer,
          ...data,
        }),
      ),
    },
    offerPriceHistory: {
      create: jest.fn(
        async ({
          data,
        }: {
          data: Record<string, unknown>;
        }): Promise<Record<string, unknown> | null> => ({ ...data, changedAt: T0 }),
      ),
      findMany: jest.fn(),
    },
  };
  const prisma = {
    client: { ...tx, $queryRaw: jest.fn() },
    transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => {
      staged = undefined;
      const result = await fn(tx);
      if (staged) committed.push(staged);
      return result;
    }),
  } as unknown as PrismaService;
  const events = {
    enqueue: jest.fn(
      async (
        client: unknown,
        input: { eventName: string; organizationId: string; payload: unknown },
      ) => {
        validateMarketplacePayload(input.eventName as never, input.payload);
        enqueued.push({ tx: client, ...input });
      },
    ),
  } as unknown as EventPublisher;

  return {
    tx,
    returning,
    committed,
    enqueued,
    service: new CatalogueService(prisma, events, { isEligible: async () => false }),
  };
}

function replayHarness(initial = offerRow()) {
  const h = harness(initial);
  const idempotencyKey = {
    create: jest.fn().mockResolvedValueOnce({}).mockRejectedValue({ code: 'P2002' }),
    findUnique: jest.fn(),
    deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const claimTx = { idempotencyKey, $queryRaw: jest.fn() };
  const prisma = {
    client: {
      idempotencyKey,
      $transaction: (fn: (tx: typeof claimTx) => Promise<unknown>) => fn(claimTx),
    },
  } as unknown as PrismaService;
  const store = new IdempotencyStore(prisma, {
    MARKETPLACE_IDEMPOTENCY_TTL_HOURS: 24,
    MARKETPLACE_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 60,
  } as MarketplaceEnv);
  const enabled = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
  const env = { RASTA_PROVINCE_PROFILE: enabled };
  const controller = new OfferController(h.service, store, env);
  const completed = (index = 0) => ({
    ...idempotencyKey.create.mock.calls[index][0].data,
    ...h.tx.idempotencyKey.updateMany.mock.calls[index][0].data,
  });
  return { ...h, controller, store, idempotencyKey, completed, env, enabled };
}

describe('offer write integrity', () => {
  const key = 'supplier-offer-write';
  const unitPriceMinor = '9007199254740993';
  const create = createOfferSchema.parse({
    productId: 'PRD_1',
    unitPriceMinor,
    availableQuantity: 0,
    leadTimeDays: 0,
    publish: true,
  });
  const patch = updateOfferSchema.parse({
    unitPriceMinor,
    expectedRevision: T0.toISOString(),
    expectedVersion: 1,
  });

  it.each([10_000_000, 10_000_001])(
    'enforces the declaration ceiling for %i units',
    (availableQuantity) => {
      const allowed = availableQuantity === 10_000_000;
      expect(createOfferSchema.safeParse({ ...create, availableQuantity }).success).toBe(allowed);
      expect(
        updateOfferSchema.safeParse({ availableQuantity, expectedRevision: T0.toISOString() })
          .success,
      ).toBe(allowed);
    },
  );

  it.each([
    {
      action: 'suspension',
      patch: { status: 'SUSPENDED' },
      status: 'SUSPENDED',
      version: 1,
      event: MARKETPLACE_EVENTS.OFFER_UPDATED,
    },
    {
      action: 'repricing',
      patch,
      status: 'PUBLISHED',
      version: 2,
      event: MARKETPLACE_EVENTS.OFFER_PUBLISHED,
    },
  ])(
    'replays $action with restored stock above the declaration ceiling exactly once',
    async ({ patch, status, version, event }) => {
      const initial = offerRow({ availableQuantity: 10_000_001 });
      const h = replayHarness(initial);
      const dto = updateOfferSchema.parse(patch);
      const submit = () => asSupplier(() => h.controller.update(initial.id, dto, key));
      const first = await submit();
      expect(first).toMatchObject({
        availableQuantity: initial.availableQuantity,
        status,
        version,
      });
      h.idempotencyKey.findUnique.mockResolvedValue(h.completed());
      h.tx.offer.findUnique.mockResolvedValue(offerRow(h.committed[0]));
      h.tx.offerPriceHistory.findMany.mockResolvedValue([
        initial,
        ...h.tx.offerPriceHistory.create.mock.calls.map(([write]) => write.data),
      ]);
      await expect(submit()).resolves.toEqual(first);
      expect(h.tx.offer.update).toHaveBeenCalledTimes(1);
      expect(h.tx.offerPriceHistory.create).toHaveBeenCalledTimes(version - 1);
      expect(h.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      expect(h.enqueued.map((entry) => entry.eventName)).toEqual([event]);
    },
  );

  it.each([
    ['missing', [], 'NOT_FOUND'],
    ['archived', [{ ...sharedProduct, status: 'ARCHIVED' }], 'NOT_FOUND'],
    ['substituted', [{ ...sharedProduct, id: 'PRD_OTHER' }], 'INTERNAL_ERROR'],
    ['duplicate', [sharedProduct, sharedProduct], 'INTERNAL_ERROR'],
    ['malformed', null, 'INTERNAL_ERROR'],
  ] as const)('rejects the %s product lock before creating an offer', async (_, rows, code) => {
    const h = replayHarness();
    h.tx.$queryRaw.mockResolvedValueOnce(rows);
    await expect(asSupplier(() => h.controller.create(create, key))).rejects.toMatchObject({
      code,
    });
    expect(h.tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(h.tx.product.findUnique).not.toHaveBeenCalled();
    expect(h.tx.offer.create).not.toHaveBeenCalled();
    expect(h.tx.offerPriceHistory.create).not.toHaveBeenCalled();
    expect(h.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(h.idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);
    expect(h.committed).toHaveLength(0);
    expect(h.enqueued).toHaveLength(0);
  });

  it.each([{ version: 2 }, { updatedAt: T0 }, { unitPriceMinor: 250001n }])(
    'refuses a stock edit that returns incorrect quote or revision %p',
    async (change) => {
      const h = harness();
      const stock = updateOfferSchema.parse({
        availableQuantity: 0,
        expectedRevision: T0.toISOString(),
      });
      h.returning.mockImplementationOnce((row) => ({ ...row, ...change }));
      await expect(asSupplier(() => h.service.updateOffer('OFR_1', stock))).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(h.tx.offer.update).toHaveBeenCalledWith({
        where: { id: 'OFR_1', organizationId: SUPPLIER },
        data: expect.objectContaining({ availableQuantity: 0 }),
      });
      expect(h.committed).toHaveLength(0);
      expect(h.enqueued).toHaveLength(0);
    },
  );

  it.each(['250000', unitPriceMinor])(
    'rejects a different locked ID even on a no-op (%s)',
    async (price) => {
      const h = replayHarness();
      h.tx.offer.findUnique
        .mockResolvedValueOnce(offerRow())
        .mockResolvedValueOnce(offerRow({ id: 'OFR_OTHER' }));
      const submit = () =>
        asSupplier(() => h.controller.update('OFR_1', { ...patch, unitPriceMinor: price }, key));
      await expect(submit()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(h.tx.offer.update).not.toHaveBeenCalled();
      expect(h.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
      h.idempotencyKey.create.mockResolvedValueOnce({});
      await expect(submit()).resolves.toMatchObject({ id: 'OFR_1', unitPriceMinor: price });
    },
  );

  it('requires history for a draft and a delivery-only revision even at the same price', async () => {
    const h = replayHarness(offerRow({ status: 'DRAFT', publishedAt: null }));
    h.tx.offerPriceHistory.create.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await expect(
      asSupplier(() => h.controller.create({ ...create, publish: false }, key)),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    h.idempotencyKey.create.mockResolvedValueOnce({});
    const delivery = { leadTimeDays: 60, expectedVersion: 1, expectedRevision: T0.toISOString() };
    await expect(
      asSupplier(() => h.controller.update('OFR_1', delivery, key)),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(h.tx.offerPriceHistory.create).toHaveBeenCalledTimes(2);
    expect(h.committed).toHaveLength(0);
    expect(h.enqueued).toHaveLength(0);
    expect(h.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
  });

  const target = offerLock(offerRow());
  it.each([
    ['missing', [], 'NOT_FOUND'],
    ['malformed', null, 'INTERNAL_ERROR'],
    ['duplicate', [target, target], 'INTERNAL_ERROR'],
    ['wrong offer', [{ ...target, id: 'OFR_OTHER' }], 'INTERNAL_ERROR'],
    ['missing owner', [{ id: target.id }], 'INTERNAL_ERROR'],
    ['foreign owner', [{ ...target, organizationId: 'ORG_OTHER' }], 'NOT_FOUND'],
    ['blank owner', [{ ...target, organizationId: ' ' }], 'INTERNAL_ERROR'],
  ] as const)('rejects a %s lock before rereading or recording an edit', async (_, rows, code) => {
    const h = replayHarness();
    h.tx.$queryRaw.mockResolvedValueOnce(rows);
    await expect(
      asSupplier(() => h.controller.update(target.id, patch, key)),
    ).rejects.toMatchObject({
      code,
    });
    // Only the controller's visibility check, never an unlocked transaction read.
    expect(h.tx.offer.findUnique).toHaveBeenCalledTimes(1);
    expect(h.tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(h.tx.offer.update).not.toHaveBeenCalled();
    expect(h.tx.offerPriceHistory.create).not.toHaveBeenCalled();
    expect(h.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(h.enqueued).toHaveLength(0);
    expect(h.committed).toHaveLength(0);
  });

  it.each([{ id: 'OFR_OTHER' }, { organizationId: 'ORG_OTHER' }])(
    'rejects a platform reread that differs from the lock by %p',
    async (change) => {
      const h = replayHarness(offerRow(change));
      h.tx.offer.findUnique.mockResolvedValueOnce(offerRow());
      h.tx.$queryRaw.mockResolvedValueOnce([target]);
      await expect(
        asSupplier(
          () => h.controller.update(target.id, patch, key),
          'USR_OPERATOR',
          'SYSTEM_ADMIN',
        ),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(h.tx.offer.findUnique).toHaveBeenLastCalledWith({ where: target });
      expect(h.tx.offer.update).not.toHaveBeenCalled();
      expect(h.tx.offerPriceHistory.create).not.toHaveBeenCalled();
      expect(h.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
      expect(h.committed).toHaveLength(0);
    },
  );

  it('pins an operator correction to the verified seller', async () => {
    const owner = 'ORG-OTHER';
    const h = replayHarness(offerRow({ organizationId: owner }));
    const submit = () =>
      asSupplier(() => h.controller.update('OFR_1', patch, key), 'USR_OPERATOR', 'SYSTEM_ADMIN');
    h.tx.offerPriceHistory.create.mockImplementationOnce(async ({ data }) => ({
      ...data,
      organizationId: SUPPLIER,
      changedAt: T0,
    }));
    await expect(submit()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(h.committed).toHaveLength(0);
    expect(h.enqueued).toHaveLength(0);
    expect(h.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();

    h.idempotencyKey.create.mockResolvedValueOnce({});
    await expect(submit()).resolves.toMatchObject({ supplierOrganizationId: owner });
    expect(h.tx.$queryRaw).toHaveBeenCalledWith(
      expect.objectContaining({
        sql: expect.stringMatching(/WHERE id = \?\s+FOR UPDATE/),
        values: ['OFR_1'],
      }),
    );
    expect(h.tx.offer.findUnique).toHaveBeenCalledWith({
      where: { id: 'OFR_1', organizationId: owner },
    });
    expect(h.tx.offer.update).toHaveBeenCalledWith({
      where: { id: 'OFR_1', organizationId: owner },
      data: expect.objectContaining({ updatedBy: 'USR_OPERATOR' }),
    });
    expect(h.tx.offerPriceHistory.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        organizationId: owner,
        offerId: 'OFR_1',
        changedBy: 'USR_OPERATOR',
      }),
    });
    expect(h.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(h.enqueued).toMatchObject([
      { organizationId: owner, payload: { supplierOrganizationId: owner } },
    ]);
  });

  describe.each(['create', 'update'])('%s', (action) => {
    it.each([
      ['row', null],
      ['id', 'OPH_OTHER'],
      ['organizationId', 'ORG-OTHER'],
      ['offerId', 'OFR_OTHER'],
      ['version', 8],
      ['unitPriceMinor', 9007199254740992n],
      ['currency', 'USD'],
      ['changedBy', 'USR_OTHER'],
      ['changedAt', undefined],
      ['changedAt', T0.toISOString()],
      ['changedAt', new Date(NaN)],
    ] as const)(
      'rejects invalid price history %s (%s) before publication',
      async (field, value) => {
        const h = replayHarness();
        h.tx.offerPriceHistory.create.mockImplementationOnce(async ({ data }) =>
          field === 'row' ? null : { ...data, changedAt: T0, [field]: value },
        );
        const submit = () =>
          asSupplier(() =>
            action === 'create'
              ? h.controller.create(create, key)
              : h.controller.update('OFR_1', patch, key),
          );
        await expect(submit()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
        expect(h.committed).toHaveLength(0);
        expect(h.enqueued).toHaveLength(0);
        expect(h.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
        expect(h.idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);

        h.idempotencyKey.create.mockResolvedValueOnce({});
        const receipt = await submit();
        expect(h.tx.offerPriceHistory.create).toHaveBeenLastCalledWith({
          data: {
            id: expect.stringMatching(/^OPH_/),
            organizationId: SUPPLIER,
            offerId: receipt.id,
            version: action === 'create' ? 1 : 2,
            unitPriceMinor: BigInt(unitPriceMinor),
            currency: 'IRR',
            changedBy: 'USR_SUP',
          },
        });
        expect(h.committed).toHaveLength(1);
        expect(h.enqueued).toHaveLength(1);
        expect(h.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      ['id', 'OFR_OTHER'],
      ['organizationId', 'ORG-OTHER'],
      ['productId', 'PRD_OTHER'],
      ['unitPriceMinor', 9007199254740992n],
      ['currency', 'USD'],
      ['availableQuantity', 99],
      ['leadTimeDays', 22],
      ['minimumQuantity', 2],
      ['status', 'WITHDRAWN'],
      ['publishedAt', null],
      ['version', 8],
      ['createdBy', 'USR_OTHER'],
      ['updatedBy', 'USR_OTHER'],
      ['createdAt', new Date(NaN)],
      ['updatedAt', new Date(NaN)],
    ] as const)('rolls back a mismatched %s and accepts one clean retry', async (field, value) => {
      const h = replayHarness();
      h.returning.mockImplementationOnce((row) => ({ ...row, [field]: value }));
      const submit = () =>
        asSupplier(() =>
          action === 'create'
            ? h.controller.create(create, key)
            : h.controller.update('OFR_1', patch, key),
        );
      await expect(submit()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(h.returning).toHaveBeenCalledTimes(1);
      expect(h.committed).toHaveLength(0);
      expect(h.tx.offerPriceHistory.create).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
      expect(h.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
      expect(h.idempotencyKey.deleteMany).toHaveBeenCalledWith({
        where: {
          organizationId: SUPPLIER,
          endpoint: expect.any(String),
          key,
          claimToken: h.idempotencyKey.create.mock.calls[0][0].data.claimToken,
          state: 'IN_PROGRESS',
        },
      });

      h.idempotencyKey.create.mockResolvedValueOnce({});
      const receipt = await submit();
      expect(receipt).toMatchObject({
        supplierOrganizationId: SUPPLIER,
        productId: create.productId,
        unitPriceMinor,
        version: action === 'create' ? 1 : 2,
      });
      expect(h.committed).toMatchObject([
        { id: receipt.id, organizationId: SUPPLIER, unitPriceMinor: BigInt(unitPriceMinor) },
      ]);
      expect(h.tx.offerPriceHistory.create).toHaveBeenCalledTimes(1);
      expect(h.enqueued).toMatchObject([
        { organizationId: SUPPLIER, payload: { offerId: receipt.id, unitPriceMinor } },
      ]);
      expect(h.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    });
  });
});

describe('createProduct — audit', () => {
  const key = 'test-product-create';
  const dto = createProductSchema.parse({
    sku: 'TEST-1',
    name: 'فیلتر',
    category: 'قطعه',
    unit: 'عدد',
  });

  it.each([
    ['id', 'PRD_OTHER'],
    ['organizationId', 'ORG-OTHER'],
    ['createdBy', 'USR_OTHER'],
    ['sku', 'TEST-2'],
    ['name', 'واشر'],
    ['description', 'شرح دیگر'],
    ['category', 'لوازم'],
    ['kind', 'SERVICE'],
    ['unit', 'جعبه'],
    ['searchText', 'فیلتر قطعه TEST-1 '],
    ['status', 'ARCHIVED'],
    ['updatedBy', 'USR_OTHER'],
    ['createdAt', new Date(NaN)],
    ['updatedAt', new Date(NaN)],
    ['createdAt', T0.toISOString()],
    ['updatedAt', null],
    ['unexpected', 'extra'],
  ] as const)('rejects a mismatched product %s before audit or receipt', async (field, value) => {
    const h = replayHarness();
    const controller = new ProductController(h.service, h.store, h.env);
    const submit = () => asSupplier(() => controller.create(dto, key));
    h.returning.mockImplementationOnce((row) => ({ ...row, [field]: value }));

    await expect(submit()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Invalid created product',
    });
    expect(h.returning).toHaveBeenCalledTimes(1);
    expect(h.committed).toHaveLength(0);
    expect(h.enqueued).toHaveLength(0);
    expect(h.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(h.idempotencyKey.deleteMany).toHaveBeenCalledWith({
      where: {
        organizationId: SUPPLIER,
        endpoint: 'POST /v1/products',
        key,
        claimToken: h.idempotencyKey.create.mock.calls[0][0].data.claimToken,
        state: 'IN_PROGRESS',
      },
    });

    h.idempotencyKey.create.mockResolvedValueOnce({});
    const receipt = await submit();
    expect(h.committed).toMatchObject([{ id: receipt.id, organizationId: SUPPLIER }]);
    expect(h.enqueued).toMatchObject([{ aggregateId: receipt.id, organizationId: SUPPLIER }]);
    expect(h.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
  });

  it('keeps duplicate SKU refusals private and records no success', async () => {
    const h = replayHarness();
    const controller = new ProductController(h.service, h.store, h.env);
    h.tx.product.create.mockRejectedValueOnce({ code: 'P2002', message: dto.sku });

    await expect(asSupplier(() => controller.create(dto, key))).rejects.toMatchObject({
      code: 'ALREADY_EXISTS',
      message: 'A product with this sku already exists',
    });
    expect(h.committed).toHaveLength(0);
    expect(h.enqueued).toHaveLength(0);
    expect(h.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
  });

  it('pins the created product and terms to one key and replays without a second event', async () => {
    const h = replayHarness();
    const controller = new ProductController(h.service, h.store, h.env);
    const submit = (body = dto, requestKey = key) =>
      asSupplier(() => controller.create(body, requestKey));
    const first = await submit();
    expect(first).toEqual({ ...dto, id: expect.any(String), description: null, status: 'ACTIVE' });
    expect(h.committed).toMatchObject([{ id: first.id, searchText: 'فیلتر قطعه TEST-1' }]);
    const committed = h.completed();
    const row = { ...first, organizationId: SUPPLIER, createdBy: 'USR_SUP' };
    h.tx.product.findUnique.mockResolvedValue(row);
    h.idempotencyKey.findUnique.mockResolvedValue(committed);
    await expect(submit(dto, 'test-other-key')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    const changed = { ...dto, sku: 'TEST-2' };
    await expect(submit(changed)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    const requestHash = await asSupplier(async () => h.store.hash(changed));
    for (const corruption of [
      { requestHash },
      { claimToken: 'legacy' },
      { responseBody: { ...first, id: 'PRD_OTHER' } },
      { responseBody: { ...first, sku: changed.sku } },
      { responseBody: { ...first, id: 'PRD_FOREIGN', sku: changed.sku } },
    ]) {
      h.idempotencyKey.findUnique.mockResolvedValue({ ...committed, ...corruption });
      await expect(submit('requestHash' in corruption ? changed : dto)).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
    }
    expect(h.tx.product.findUnique).not.toHaveBeenCalled();

    h.idempotencyKey.findUnique.mockResolvedValue(committed);
    await expect(submit()).resolves.toEqual(first);
    expect(h.tx.product.findUnique).toHaveBeenCalledWith({
      where: { id: first.id, organizationId: SUPPLIER },
    });
    expect(h.tx.product.create).toHaveBeenCalledTimes(1);
    expect(h.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]).toMatchObject({
      eventName: MARKETPLACE_EVENTS.PRODUCT_CREATED,
      aggregateId: first.id,
      organizationId: SUPPLIER,
    });
  });

  it('records exactly one PRODUCT_CREATED, in the create transaction, under the supplier', async () => {
    const h = harness();

    const product = await asSupplier(() =>
      h.service.createProduct(
        createProductSchema.parse({
          sku: 'SKU-1',
          name: 'فیلتر روغن',
          description: 'موتور',
          category: 'PARTS',
          kind: 'GOOD',
          unit: 'EA',
        }),
      ),
    );

    expect(h.committed).toMatchObject([{ searchText: 'فیلتر روغن PARTS SKU-1 موتور' }]);
    expect(h.enqueued).toEqual([
      {
        tx: h.tx,
        eventName: MARKETPLACE_EVENTS.PRODUCT_CREATED,
        aggregateId: product.id,
        organizationId: SUPPLIER,
        payload: {
          productId: product.id,
          organizationId: SUPPLIER,
          sku: 'SKU-1',
          category: 'PARTS',
          kind: 'GOOD',
          unit: 'EA',
          createdBy: 'USR_SUP',
          createdAt: T0.toISOString(),
        },
      },
    ]);
  });
});

describe('createOffer — audit', () => {
  const dto = {
    productId: 'PRD_1',
    unitPriceMinor: '250000',
    currency: 'IRR',
    availableQuantity: 10,
    leadTimeDays: 3,
    minimumQuantity: 1,
  };

  it('replays a lost draft once and exposes that same offer to buyers only after publication', async () => {
    const row = offerRow();
    const h = replayHarness(row);
    const submit = (publish: boolean) =>
      asSupplier(() =>
        h.controller.create(createOfferSchema.parse({ ...dto, publish }), 'draft-once'),
      );
    h.tx.offer.findMany.mockImplementation(async ({ where }) => {
      const current = h.committed.at(-1);
      return current && current.productId === where.productId && current.status === where.status
        ? [{ ...current, product: { ...sharedProduct, kind: 'GOOD' } }]
        : [];
    });
    const compare = () =>
      runWithContext(
        {
          correlationId: 'COR_BUY',
          requestId: 'REQ_BUY',
          organizationId: 'ORG_BUYER',
          userId: 'USR_BUY',
          roles: ['PROCUREMENT_USER'],
          organizationIds: [],
          authType: 'USER',
          startedAt: 0,
        } as RequestContext,
        () => h.service.offersFor(dto.productId, 'PRICE_ASC'),
      );

    // The transaction committed but its caller never received the response.
    await submit(false);
    expect(h.committed).toMatchObject([
      { status: 'DRAFT', organizationId: SUPPLIER, publishedAt: null },
    ]);
    Object.assign(row, h.committed[0]);
    h.idempotencyKey.findUnique.mockResolvedValue(h.completed());
    h.tx.offerPriceHistory.findMany.mockResolvedValue(
      h.tx.offerPriceHistory.create.mock.calls.map(([write]) => write.data),
    );
    await expect(submit(true)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    const draft = await submit(false);
    expect(draft).toMatchObject({
      id: row.id,
      status: 'DRAFT',
      unitPriceMinor: dto.unitPriceMinor,
    });
    expect(h.committed).toHaveLength(1);
    expect(h.tx.offer.create).toHaveBeenCalledTimes(1);
    await expect(compare()).resolves.toEqual([]);

    h.idempotencyKey.create.mockResolvedValueOnce({});
    const published = await asSupplier(() =>
      h.controller.update(
        draft.id,
        { status: 'PUBLISHED', expectedRevision: draft.revision },
        'publish-draft',
      ),
    );
    expect(published).toMatchObject({ id: draft.id, status: 'PUBLISHED', version: draft.version });
    await expect(compare()).resolves.toMatchObject([
      { id: draft.id, status: 'PUBLISHED', unitPriceMinor: dto.unitPriceMinor },
    ]);
    expect(h.enqueued.map(({ eventName }) => eventName)).toEqual([
      MARKETPLACE_EVENTS.OFFER_DRAFTED,
      MARKETPLACE_EVENTS.OFFER_PUBLISHED,
    ]);
  });

  it('binds identical creates to their own committed IDs even after edits', async () => {
    const h = replayHarness();
    h.idempotencyKey.create.mockResolvedValueOnce({});
    const submit = (key: string) =>
      asSupplier(() => h.controller.create(createOfferSchema.parse(dto), key));
    const retry = () => submit('first-draft');
    const first = await retry();
    const second = await submit('second-draft');
    expect(second.id).not.toBe(first.id);
    h.tx.offer.findUnique.mockResolvedValue(
      offerRow({ ...second, createdBy: 'USR_SUP', unitPriceMinor: 250000n }),
    );
    h.tx.offerPriceHistory.findMany.mockResolvedValue([offerRow()]);
    h.idempotencyKey.findUnique.mockResolvedValue({ ...h.completed(), responseBody: second });
    await expect(retry()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    h.idempotencyKey.findUnique.mockResolvedValue(h.completed(1));
    await expect(retry()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(h.tx.offer.findUnique).not.toHaveBeenCalled();

    h.tx.offer.findUnique.mockResolvedValue(
      offerRow({
        id: first.id,
        createdBy: 'USR_SUP',
        version: 2,
        unitPriceMinor: 900n,
        updatedAt: new Date(T0.getTime() + 1),
      }),
    );
    h.idempotencyKey.findUnique.mockResolvedValue(h.completed());
    await expect(retry()).resolves.toEqual(first);
    expect(h.tx.offer.create).toHaveBeenCalledTimes(2);
    expect(h.enqueued).toHaveLength(2);
  });

  it.each([
    [false, 'DRAFT', MARKETPLACE_EVENTS.OFFER_DRAFTED],
    [true, 'PUBLISHED', MARKETPLACE_EVENTS.OFFER_PUBLISHED],
  ] as const)(
    'locks a shared product before creating a supplier offer (publish=%s)',
    async (publish, status, eventName) => {
      const h = harness();
      const offer = await asSupplier(() =>
        h.service.createOffer(createOfferSchema.parse({ ...dto, publish })),
      );

      expect(h.tx.product.findUnique).not.toHaveBeenCalled();
      expect(h.tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(h.tx.$queryRaw).toHaveBeenCalledWith(
        expect.objectContaining({
          sql: expect.stringMatching(
            /^\s*SELECT id, status::text AS status FROM "product"\s+WHERE id = \? AND status = 'ACTIVE' FOR SHARE\s*$/u,
          ),
          values: [sharedProduct.id],
        }),
      );
      expect(h.tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        h.tx.offer.create.mock.invocationCallOrder[0]!,
      );
      expect(h.committed).toMatchObject([
        { id: offer.id, productId: sharedProduct.id, organizationId: SUPPLIER, status },
      ]);
      expect(h.enqueued).toMatchObject([
        {
          tx: h.tx,
          eventName,
          organizationId: SUPPLIER,
          payload: {
            offerId: offer.id,
            productId: sharedProduct.id,
            supplierOrganizationId: SUPPLIER,
            version: 1,
          },
        },
      ]);
    },
  );
});

describe('committed seller revision', () => {
  const initial = offerRow({ unitPriceMinor: 900n, availableQuantity: 4, version: 2 });
  const withdraw = { status: 'WITHDRAWN' } as const;
  const stock = { availableQuantity: 5, expectedRevision: T0.toISOString() };
  const key = 'supplier-edit';

  it.each([
    {
      field: 'price and quantity',
      patch: withdraw,
      change: { version: 1, unitPriceMinor: '100', availableQuantity: 5678 },
    },
    { field: 'historical quote', patch: withdraw, change: { version: 1, unitPriceMinor: '100' } },
    { field: 'quantity', patch: withdraw, change: { availableQuantity: 5678 } },
    { field: 'status', patch: stock, change: { status: 'SUSPENDED' } },
    { field: 'revision', patch: withdraw, change: { revision: T0.toISOString() } },
  ])('rejects altered $field after another edit', async ({ patch, change }) => {
    const h = replayHarness(initial);
    const submit = () => asSupplier(() => h.controller.update(initial.id, patch, key));
    const first = await submit();
    h.tx.offer.findUnique.mockResolvedValue(
      offerRow({
        ...initial,
        status: 'WITHDRAWN',
        updatedAt: new Date(Date.parse(first.revision) + 1),
      }),
    );
    h.tx.offerPriceHistory.findMany.mockResolvedValue([
      offerRow({ unitPriceMinor: 100n }),
      initial,
    ]);
    const committed = h.completed();
    h.idempotencyKey.findUnique.mockResolvedValue({
      ...committed,
      responseBody: { ...first, ...change },
    });
    await expect(submit()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    h.idempotencyKey.findUnique.mockResolvedValue(committed);
    await expect(submit()).resolves.toEqual(first);
    expect(h.tx.offer.update).toHaveBeenCalledTimes(1);
    expect(h.tx.offerPriceHistory.create).not.toHaveBeenCalled();
    expect(h.enqueued).toHaveLength(1);
  });

  it('binds a no-op to its original caller and request even if the request hash is replaced', async () => {
    const h = replayHarness(offerRow({ ...initial, ...withdraw }));
    const submit = (userId?: string, patch = updateOfferSchema.parse(withdraw)) =>
      asSupplier(() => h.controller.update(initial.id, patch, key), userId);
    const first = await submit();
    h.tx.offerPriceHistory.findMany.mockResolvedValue([initial]);
    const committed = h.completed();
    h.idempotencyKey.findUnique.mockResolvedValue({ ...committed, claimToken: 'legacy' });
    await expect(submit()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    for (const [user, patch] of [
      ['USR_OTHER', withdraw],
      ['USR_SUP', { ...withdraw, expectedVersion: 2 }],
    ] as const) {
      const requestHash = await asSupplier(
        async () => h.store.hash(targeted(initial.id, patch)),
        user,
      );
      h.idempotencyKey.findUnique.mockResolvedValue({ ...committed, requestHash });
      await expect(submit(user, patch)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    }
    h.idempotencyKey.findUnique.mockResolvedValue(committed);
    await expect(submit()).resolves.toEqual(first);
    expect(h.tx.offer.update).not.toHaveBeenCalled();
    expect(h.enqueued).toHaveLength(0);
  });
});

describe('updateOffer — audit', () => {
  it('records withdrawing a published offer as exactly one OFFER_UPDATED', async () => {
    const h = harness();

    await asSupplier(() => h.service.updateOffer('OFR_1', { status: 'WITHDRAWN' } as never));

    expect(h.enqueued).toEqual([
      expect.objectContaining({
        tx: h.tx,
        eventName: MARKETPLACE_EVENTS.OFFER_UPDATED,
        organizationId: SUPPLIER,
        payload: expect.objectContaining({
          previousStatus: 'PUBLISHED',
          status: 'WITHDRAWN',
          changedFields: ['status'],
          updatedBy: 'USR_SUP',
        }),
      }),
    ]);
  });

  it('names only the fields that actually changed on a draft', async () => {
    const h = harness(offerRow({ status: 'DRAFT', publishedAt: null }));

    await asSupplier(() =>
      h.service.updateOffer('OFR_1', {
        unitPriceMinor: '300000',
        leadTimeDays: 3,
        expectedVersion: 1,
        expectedRevision: T0.toISOString(),
      }),
    );

    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0].payload).toMatchObject({
      changedFields: ['unitPriceMinor'],
      unitPriceMinor: '300000',
      version: 2,
    });
  });

  it('writes nothing and records nothing for an update that changed nothing', async () => {
    // Codex #115 R1-2: no updatedBy/updatedAt either — and that holds for a
    // published offer too, which is not re-announced with terms nobody changed.
    for (const status of ['DRAFT', 'PUBLISHED']) {
      const h = harness(offerRow({ status, publishedAt: status === 'PUBLISHED' ? T0 : null }));

      await asSupplier(() =>
        h.service.updateOffer('OFR_1', {
          expectedVersion: 1,
          expectedRevision: T0.toISOString(),
          leadTimeDays: 3,
          unitPriceMinor: '250000',
        }),
      );

      expect(h.tx.offer.update).not.toHaveBeenCalled();
      expect(h.tx.offerPriceHistory.create).not.toHaveBeenCalled();
      expect(h.enqueued).toEqual([]);
    }
  });

  it('locks the offer before reading the snapshot it compares against', async () => {
    // Codex #115 R1-1: read unlocked, a concurrent withdrawal was attributed
    // to this caller.
    const h = harness();

    await asSupplier(() =>
      h.service.updateOffer('OFR_1', { availableQuantity: 4, expectedRevision: T0.toISOString() }),
    );

    expect(h.tx.$queryRaw).toHaveBeenCalledWith(
      expect.objectContaining({
        sql: expect.stringMatching(/WHERE id = \? AND organization_id = \? FOR UPDATE/),
        values: ['OFR_1', SUPPLIER],
      }),
    );
    expect(h.tx.offer.findUnique).toHaveBeenCalledWith({
      where: { id: 'OFR_1', organizationId: SUPPLIER },
    });
    const [locked] = h.tx.$queryRaw.mock.invocationCallOrder;
    const [read] = h.tx.offer.findUnique.mock.invocationCallOrder;
    expect(locked).toBeLessThan(read!);
  });

  it('leaves a change to a published offer to OFFER_PUBLISHED, as before', async () => {
    const h = harness();

    await asSupplier(() =>
      h.service.updateOffer('OFR_1', { availableQuantity: 4, expectedRevision: T0.toISOString() }),
    );

    expect(h.enqueued.map((event) => event.eventName)).toEqual([
      MARKETPLACE_EVENTS.OFFER_PUBLISHED,
    ]);
  });
});

it('compares only published offers for active products across suppliers', async () => {
  const h = harness();
  await asSupplier(() => h.service.offersFor('PRD_1', 'PRICE_ASC'));
  expect(h.tx.offer.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { productId: 'PRD_1', status: 'PUBLISHED', product: { status: 'ACTIVE' } },
    }),
  );
});

describe('reviewed seller changes', () => {
  const draft = offerRow({ status: 'DRAFT', publishedAt: null, unitPriceMinor: 100n });
  const publish = { status: 'PUBLISHED', expectedRevision: T0.toISOString() } as const;
  const later = new Date(T0.getTime() + 1);

  it('requires the seller revision at both the HTTP and service boundaries', async () => {
    const body = { status: 'PUBLISHED' } as const;
    expect(updateOfferSchema.safeParse(body).success).toBe(false);
    expect(updateOfferSchema.parse(publish)).toEqual(publish);
    const h = harness(draft);
    await expect(asSupplier(() => h.service.updateOffer(draft.id, body))).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(h.tx.offer.update).not.toHaveBeenCalled();
    expect(h.enqueued).toEqual([]);
  });

  it.each([{ unitPriceMinor: '1' }, { leadTimeDays: 0 }, { unitPriceMinor: '100' }])(
    'rejects draft terms %j after publication under the lock even at the same version',
    async (patch) => {
      const row = { ...draft };
      const h = harness(row);
      const record = jest.fn();
      h.tx.$queryRaw.mockImplementationOnce(async () => {
        Object.assign(row, { status: 'PUBLISHED', publishedAt: later, updatedAt: later });
        return [offerLock(row)];
      });
      for (const expectedRevision of [publish.expectedRevision, undefined]) {
        await expect(
          asSupplier(() =>
            h.service.updateOffer(
              draft.id,
              { ...patch, expectedVersion: draft.version, expectedRevision },
              record,
            ),
          ),
        ).rejects.toMatchObject({
          code: 'CONFLICT',
          details: [
            expect.objectContaining({ path: 'expectedRevision', code: 'OFFER_REVISION_STALE' }),
          ],
        });
      }
      expect(h.tx.offer.update).not.toHaveBeenCalled();
      expect(h.tx.offerPriceHistory.create).not.toHaveBeenCalled();
      expect(h.enqueued).toEqual([]);
      expect(record).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['concurrent repricing', { unitPriceMinor: 900n, updatedAt: later }],
    ['concurrent stock change', { availableQuantity: 0, updatedAt: later }],
    ['concurrent delivery change', { leadTimeDays: 60, updatedAt: later }],
    [
      'concurrent withdrawal and repricing',
      { status: 'WITHDRAWN', unitPriceMinor: 900n, updatedAt: later },
    ],
    ['withdrawal with matching revision', { status: 'WITHDRAWN' }],
    ['suspension with matching revision', { status: 'SUSPENDED' }],
    ['prior publication with matching revision', { status: 'PUBLISHED' }],
  ] as const)('rejects %s under the lock without recording a success', async (_, change) => {
    const h = harness(draft);
    const record = jest.fn();
    h.tx.$queryRaw.mockImplementationOnce(async () => {
      h.tx.offer.findUnique.mockResolvedValue(offerRow({ ...draft, ...change }));
      return [offerLock(draft)];
    });
    await expect(
      asSupplier(() => h.service.updateOffer(draft.id, publish, record)),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      details: [
        expect.objectContaining({ path: 'expectedRevision', code: 'OFFER_REVISION_STALE' }),
      ],
    });
    expect(h.tx.offer.update).not.toHaveBeenCalled();
    expect(h.tx.offerPriceHistory.create).not.toHaveBeenCalled();
    expect(h.enqueued).toEqual([]);
    expect(record).not.toHaveBeenCalled();
  });

  it.each([
    { action: 'publication', initial: draft, patch: publish, price: '100', version: 1 },
    {
      action: 'delivery edit',
      initial: offerRow({ unitPriceMinor: 100n, leadTimeDays: 1 }),
      patch: { leadTimeDays: 0, expectedVersion: 1, expectedRevision: T0.toISOString() },
      price: '100',
      version: 2,
    },
    {
      action: 'repricing',
      initial: offerRow({ unitPriceMinor: 100n }),
      patch: { unitPriceMinor: '110', expectedVersion: 1, expectedRevision: T0.toISOString() },
      price: '110',
      version: 2,
    },
  ])(
    'replays committed $action after a newer quote only while visible to its owner',
    async ({ initial, patch, price, version }) => {
      const h = replayHarness(initial);
      const { controller, idempotencyKey, env, enabled } = h;
      const submit = () =>
        asSupplier(() => controller.update(initial.id, patch, 'seller-edit-once'));
      const first = await submit();
      expect(first).toMatchObject({ status: 'PUBLISHED', unitPriceMinor: price, version });
      idempotencyKey.findUnique.mockResolvedValue(h.completed());
      h.tx.offerPriceHistory.findMany.mockResolvedValue([
        initial,
        ...h.tx.offerPriceHistory.create.mock.calls.map(([write]) => write.data),
      ]);
      h.tx.offer.findUnique.mockResolvedValue(
        offerRow({
          status: 'WITHDRAWN',
          updatedAt: new Date(Date.parse(first.revision) + 1),
          version: version + 1,
          unitPriceMinor: 900n,
        }),
      );
      // Even a completed response must be inaccessible after parts is deselected.
      env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['insurance'] });
      await expect(submit()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(idempotencyKey.create).toHaveBeenCalledTimes(1);
      expect(idempotencyKey.findUnique).not.toHaveBeenCalled();

      env.RASTA_PROVINCE_PROFILE = enabled;
      await expect(submit()).resolves.toEqual(first);
      h.tx.offer.findUnique.mockResolvedValue(offerRow({ organizationId: 'ORG_OTHER' }));
      await expect(submit()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(h.tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(h.tx.offer.update).toHaveBeenCalledTimes(1);
      expect(h.tx.offerPriceHistory.create).toHaveBeenCalledTimes(version - initial.version);
      expect(h.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      expect(h.enqueued.map((event) => event.eventName)).toEqual([
        MARKETPLACE_EVENTS.OFFER_PUBLISHED,
      ]);
    },
  );
});

describe('supplier catalogue edits', () => {
  it('requires a precise revision for absolute stock, even zero or a mixed edit', () => {
    const patch = { availableQuantity: 0, unitPriceMinor: '2', expectedVersion: 1 };
    for (const expectedRevision of [undefined, 'not-a-date', '2026-10-20T12:00:00Z']) {
      expect(updateOfferSchema.safeParse({ ...patch, expectedRevision }).success).toBe(false);
    }
    const expectedRevision = T0.toISOString();
    expect(updateOfferSchema.safeParse({ ...patch, expectedRevision }).success).toBe(true);
    expect(updateOfferSchema.safeParse({ expectedRevision }).success).toBe(false);
    expect(
      updateOfferSchema.safeParse({ ...patch, expectedVersion: undefined, expectedRevision })
        .success,
    ).toBe(false);
    expect(toOfferView(offerRow())).not.toHaveProperty('revision');
  });

  it.each([
    ['concurrent price change', 900n, 2, { unitPriceMinor: '110', expectedVersion: 1 }],
    ['price changed back', 100n, 3, { unitPriceMinor: '110', expectedVersion: 1 }],
    ['stale no-op', 110n, 2, { unitPriceMinor: '110', expectedVersion: 1 }],
    ['stale delivery edit', 900n, 2, { leadTimeDays: 60, expectedVersion: 1 }],
    ['missing price version', 100n, 1, { unitPriceMinor: '110' }],
  ] as const)(
    'rejects %s under the lock without side effects',
    async (_, unitPriceMinor, version, patch) => {
      const h = harness(offerRow({ unitPriceMinor: 100n }));
      const record = jest.fn();
      // Hold the timestamp constant to isolate the version precondition.
      h.tx.$queryRaw.mockImplementationOnce(async () => {
        h.tx.offer.findUnique.mockResolvedValue(offerRow({ unitPriceMinor, version }));
        return [offerLock(offerRow())];
      });
      await expect(
        asSupplier(() =>
          h.service.updateOffer('OFR_1', { ...patch, expectedRevision: T0.toISOString() }, record),
        ),
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        details: [
          expect.objectContaining({ path: 'expectedVersion', code: 'OFFER_VERSION_STALE' }),
        ],
      });
      expect(h.tx.offer.update).not.toHaveBeenCalled();
      expect(h.tx.offerPriceHistory.create).not.toHaveBeenCalled();
      expect(h.enqueued).toEqual([]);
      expect(record).not.toHaveBeenCalled();
    },
  );

  it('advances even ahead of the clock and rejects a second editor before history, replay or audit', async () => {
    const updatedAt = new Date('2099-10-20T12:00:00.000Z');
    const h = harness(offerRow({ updatedAt }));
    const expectedRevision = updatedAt.toISOString();
    const saved = await asSupplier(() =>
      h.service.updateOffer('OFR_1', { availableQuantity: 4, expectedRevision }),
    );
    expect(saved).toMatchObject({
      availableQuantity: 4,
      revision: '2099-10-20T12:00:00.001Z',
      version: 1,
    });
    h.tx.offer.findUnique.mockResolvedValue(
      offerRow({ updatedAt: new Date(saved.revision), availableQuantity: 4 }),
    );
    const record = jest.fn();
    for (const patch of [
      { availableQuantity: 10 },
      { availableQuantity: 10, expectedRevision, expectedVersion: 1, unitPriceMinor: '1' },
      { availableQuantity: 4, expectedRevision },
      { status: 'WITHDRAWN' as const, expectedRevision },
    ]) {
      await expect(
        asSupplier(() => h.service.updateOffer('OFR_1', patch, record)),
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        details: [expect.objectContaining({ code: 'OFFER_REVISION_STALE' })],
      });
    }
    expect(record).not.toHaveBeenCalled();
    expect(h.tx.offer.update).toHaveBeenCalledTimes(1);
    expect(h.tx.offerPriceHistory.create).not.toHaveBeenCalled();
    expect(h.enqueued).toHaveLength(1);
  });

  it('refuses a foreign offer before mutating stock, price history or outbox', async () => {
    const h = harness(offerRow({ organizationId: 'ORG_OTHER' }));
    for (const expectedRevision of [T0.toISOString(), '2026-01-01T00:00:00.000Z']) {
      await expect(
        asSupplier(() =>
          h.service.updateOffer('OFR_1', {
            availableQuantity: 0,
            unitPriceMinor: '1',
            expectedVersion: 2,
            leadTimeDays: 60,
            status: 'PUBLISHED',
            expectedRevision,
          }),
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    expect(h.tx.offer.update).not.toHaveBeenCalled();
    expect(h.tx.offerPriceHistory.create).not.toHaveBeenCalled();
    expect(h.enqueued).toHaveLength(0);
  });

  it('invalidates a one-day quote at the same price when delivery changes to 60 days', async () => {
    const initial = {
      ...offerRow({ leadTimeDays: 1 }),
      productStatus: 'ACTIVE',
      productKind: 'GOOD',
      productName: 'واشر',
    };
    const line = { offerId: initial.id, offerVersion: initial.version, quantity: 2 };
    const h = harness(initial);
    const changed = await asSupplier(() =>
      h.service.updateOffer(initial.id, {
        leadTimeDays: 60,
        expectedVersion: 1,
        expectedRevision: T0.toISOString(),
      }),
    );
    const locked = new Map([
      [
        initial.id,
        {
          ...initial,
          version: changed.version,
          leadTimeDays: changed.leadTimeDays,
          unitPriceMinor: BigInt(changed.unitPriceMinor),
        },
      ],
    ]);
    expect(() => priceOrder([line], locked)).toThrow(
      expect.objectContaining({
        code: 'OPTIMISTIC_LOCK_FAILED',
        details: [
          expect.objectContaining({ path: 'lines[0].offerVersion', code: 'OFFER_VERSION_CHANGED' }),
        ],
      }),
    );
    expect(h.tx.offerPriceHistory.create).toHaveBeenCalledTimes(1);
    expect(h.tx.offerPriceHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: SUPPLIER,
        offerId: initial.id,
        version: 2,
        unitPriceMinor: 250000n,
        currency: 'IRR',
      }),
    });
    expect(h.enqueued[0]?.payload).toMatchObject({
      version: 2,
      leadTimeDays: 60,
      unitPriceMinor: '250000',
    });
    expect(priceOrder([{ ...line, offerVersion: 2 }], locked)).toMatchObject({
      maxLeadTimeDays: 60,
      totalAmountMinor: 500000n,
    });
  });

  it('advances once when price and delivery change together', async () => {
    const h = harness();
    const changed = await asSupplier(() =>
      h.service.updateOffer('OFR_1', {
        unitPriceMinor: '300000',
        leadTimeDays: 0,
        expectedVersion: 1,
        expectedRevision: T0.toISOString(),
      }),
    );
    expect(changed).toMatchObject({ version: 2, unitPriceMinor: '300000', leadTimeDays: 0 });
    expect(h.tx.offerPriceHistory.create).toHaveBeenCalledTimes(1);
  });

  it('retains the agreed order price and requires the new version on subsequent purchases', async () => {
    const initial = {
      ...offerRow(),
      productStatus: 'ACTIVE',
      productKind: 'GOOD',
      productName: 'واشر',
    };
    const catalogue = new Map([[initial.id, initial]]);
    const line = { offerId: initial.id, offerVersion: initial.version, quantity: 2 };
    const placed = priceOrder([line], catalogue);
    const h = harness(initial);
    const changed = await asSupplier(() =>
      h.service.updateOffer(initial.id, {
        unitPriceMinor: '9007199254740993',
        expectedVersion: 1,
        expectedRevision: T0.toISOString(),
      }),
    );
    expect(h.tx.offerPriceHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: SUPPLIER,
        offerId: initial.id,
        version: 2,
        unitPriceMinor: 9007199254740993n,
      }),
    });
    initial.unitPriceMinor = BigInt(changed.unitPriceMinor);
    initial.version = changed.version;
    expect(placed.lines[0]).toMatchObject({
      unitPriceMinor: 250000n,
      offerVersion: 1,
      lineTotalMinor: 500000n,
    });
    expect(placed.totalAmountMinor).toBe(500000n);
    expect(() => priceOrder([line], catalogue)).toThrow();
    expect(priceOrder([{ ...line, offerVersion: 2 }], catalogue).totalAmountMinor).toBe(
      18014398509481986n,
    );
  });
});
