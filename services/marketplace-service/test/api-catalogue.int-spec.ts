import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import request from 'supertest';
import type { Server } from 'node:http';
import { runUnscoped } from '@rasta/nest-common';
import {
  apiKey,
  apiTenant,
  auditor,
  buyer,
  platformAdmin,
  startApi,
  supplier,
  type ApiHarness,
} from './api-helpers';
import { cleanup } from './helpers';

/**
 * The catalogue HTTP surface.
 *
 * The one place in this service where a tenant deliberately reads another's
 * rows — a marketplace in which you can only see your own listings is not a
 * marketplace (ADR-042 § 3) — so the tests here are as much about the width of
 * that crossing as about the happy path: published offers and catalogue
 * columns, never an order.
 */
describe('catalogue API', () => {
  let harness: ApiHarness;
  let http: Server;

  const supplierOrg = apiTenant('CAT-SUP');
  const suspendedOrg = apiTenant('CAT-SUSPENDED');
  const otherSupplierOrg = apiTenant('CAT-SUP2');
  const buyerOrg = apiTenant('CAT-BUY');

  beforeAll(async () => {
    harness = await startApi([supplierOrg, otherSupplierOrg]);
    http = harness.app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await cleanup(harness.prisma, [supplierOrg, otherSupplierOrg, suspendedOrg, buyerOrg]);
    await harness.close();
  });

  const sku = () => `CAT-SKU-${Date.now()}-${Math.trunc(Math.random() * 1e6)}`;

  async function createProduct(org = supplierOrg, overrides: Record<string, unknown> = {}) {
    return request(http)
      .post('/v1/products')
      .set('idempotency-key', apiKey('catalogue'))
      .set('authorization', `Bearer ${supplier(org)}`)
      .send({
        sku: sku(),
        name: 'شیلنگ هیدرولیک صنعتی',
        category: 'PARTS',
        kind: 'GOOD',
        unit: 'عدد',
        ...overrides,
      });
  }

  async function publish(
    productId: string,
    org = supplierOrg,
    overrides: Record<string, unknown> = {},
  ) {
    return request(http)
      .post('/v1/offers')
      .set('idempotency-key', apiKey('catalogue'))
      .set('authorization', `Bearer ${supplier(org)}`)
      .send({
        productId,
        unitPriceMinor: '300000',
        currency: 'IRR',
        availableQuantity: 15,
        leadTimeDays: 5,
        minimumQuantity: 1,
        publish: true,
        ...overrides,
      });
  }

  // -------------------------------------------------------------------------

  describe('POST /v1/products', () => {
    it('defines a catalogue entry', async () => {
      const response = await createProduct();
      expect(response.status).toBe(201);
      expect(response.body.status).toBe('ACTIVE');
      expect(response.body.kind).toBe('GOOD');
    });

    it('refuses a duplicate SKU within one organization with 409', async () => {
      const shared = sku();
      expect((await createProduct(supplierOrg, { sku: shared })).status).toBe(201);

      const conflict = await createProduct(supplierOrg, { sku: shared });
      expect(conflict.status).toBe(409);
      expect(conflict.body.code).toBe('ALREADY_EXISTS');
      // Names the field, never the client's value (S-09).
      expect(conflict.body.message).toBe('A product with this sku already exists');
      expect(JSON.stringify(conflict.body)).not.toContain(shared);
    });

    it('lets a different organization use the same SKU', async () => {
      // The uniqueness is per organization: two suppliers may each have their
      // own part numbered the same way, and a platform-wide unique would make
      // one of them unable to list it at all.
      const shared = sku();
      expect((await createProduct(supplierOrg, { sku: shared })).status).toBe(201);
      expect((await createProduct(otherSupplierOrg, { sku: shared })).status).toBe(201);
    });

    it('refuses a missing required field with 400', async () => {
      const response = await request(http)
        .post('/v1/products')
        .set('idempotency-key', apiKey('catalogue'))
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .send({ sku: sku(), name: 'no category or unit' });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_FAILED');
    });

    it('refuses an unknown kind with 400', async () => {
      const response = await createProduct(supplierOrg, { kind: 'SOMETHING_ELSE' });
      expect(response.status).toBe(400);
    });

    it('refuses the oversight role with 403', async () => {
      await request(http)
        .post('/v1/products')
        .set('idempotency-key', apiKey('catalogue'))
        .set('authorization', `Bearer ${auditor(supplierOrg)}`)
        .send({ sku: sku(), name: 'n', category: 'c', kind: 'GOOD', unit: 'u' })
        .expect(403);
    });

    it('refuses an unauthenticated request with 401', async () => {
      await request(http)
        .post('/v1/products')
        .set('idempotency-key', apiKey('catalogue'))
        .send({ sku: sku(), name: 'n', category: 'c', kind: 'GOOD', unit: 'u' })
        .expect(401);
    });
  });

  describe('POST /v1/offers', () => {
    it('publishes an offer and reports the qualification as unavailable', async () => {
      const product = await createProduct();
      const response = await publish(product.body.id);

      expect(response.status).toBe(201);
      expect(response.body.status).toBe('PUBLISHED');
      expect(response.body.version).toBe(1);
      // ADR-041: not `false`. A false would claim the supplier failed a check
      // that never ran.
      expect(response.body.supplierQualification).toBe('UNAVAILABLE');
    });

    it('leaves an unpublished offer as a draft', async () => {
      const product = await createProduct();
      const response = await publish(product.body.id, supplierOrg, { publish: false });

      expect(response.status).toBe(201);
      expect(response.body.status).toBe('DRAFT');
    });

    it('lets one supplier offer against another organization’s product', async () => {
      // The catalogue entry is shared; the offer against it is not. A supplier
      // that could only sell what it had defined itself would make the
      // catalogue a set of private lists.
      const product = await createProduct(supplierOrg);
      const response = await publish(product.body.id, otherSupplierOrg);
      expect(response.status).toBe(201);
      expect(response.body.supplierOrganizationId).toBe(otherSupplierOrg);
    });

    it('reports 404 for a product that does not exist', async () => {
      const response = await publish('PRD_NOT_REAL');
      expect(response.status).toBe(404);
    });

    it('reports 404 for a product that has been archived', async () => {
      const product = await createProduct();
      await runUnscoped('the suite archives the product it created', () =>
        harness.prisma.client.$executeRawUnsafe(
          `UPDATE product SET status='ARCHIVED' WHERE id=$1`,
          product.body.id,
        ),
      );

      const response = await publish(product.body.id);
      expect(response.status).toBe(404);
    });

    it('refuses a price as a JSON number with 400', async () => {
      const product = await createProduct();
      const response = await publish(product.body.id, supplierOrg, { unitPriceMinor: 300000 });
      expect(response.status).toBe(400);
    });

    it('refuses a buyer role with 403', async () => {
      const product = await createProduct();
      const response = await request(http)
        .post('/v1/offers')
        .set('idempotency-key', apiKey('catalogue'))
        .set('authorization', `Bearer ${buyer(supplierOrg)}`)
        .send({
          productId: product.body.id,
          unitPriceMinor: '1000',
          availableQuantity: 1,
          leadTimeDays: 1,
        });
      expect(response.status).toBe(403);
    });
  });

  describe('PATCH /v1/offers/:id', () => {
    it('reprices, increments the version and records the history', async () => {
      const product = await createProduct();
      const offer = await publish(product.body.id, supplierOrg, { unitPriceMinor: '100000' });

      const updated = await request(http)
        .patch(`/v1/offers/${offer.body.id}`)
        .set('idempotency-key', apiKey('catalogue'))
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .send({
          expectedVersion: 1,
          expectedRevision: offer.body.revision,
          unitPriceMinor: '175000',
        })
        .expect(200);

      expect(updated.body.unitPriceMinor).toBe('175000');
      expect(updated.body.version).toBe(2);

      const history = await runUnscoped('the suite reads the price history it produced', () =>
        harness.prisma.client.offerPriceHistory.findMany({
          where: { offerId: offer.body.id },
          orderBy: { version: 'asc' },
        }),
      );
      expect(history.map((row) => row.unitPriceMinor)).toEqual([100_000n, 175_000n]);
    });

    it('changes availability without incrementing the version', async () => {
      // Restocking is not a repricing: an `OrderLine` records the version it
      // agreed a *price* at, and bumping it for a stock change would make that
      // record say something it does not mean.
      const product = await createProduct();
      const offer = await publish(product.body.id);

      const updated = await request(http)
        .patch(`/v1/offers/${offer.body.id}`)
        .set('idempotency-key', apiKey('catalogue'))
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .send({ availableQuantity: 99, expectedRevision: offer.body.revision })
        .expect(200);

      expect(updated.body.revision).not.toBe(offer.body.revision);
      expect(updated.body.availableQuantity).toBe(99);
      expect(updated.body.version).toBe(1);
    });

    it('withdraws an offer, which removes it from the catalogue', async () => {
      const product = await createProduct();
      const offer = await publish(product.body.id);

      const withdrawn = await request(http)
        .patch(`/v1/offers/${offer.body.id}`)
        .set('idempotency-key', apiKey('catalogue'))
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .send({ status: 'WITHDRAWN' })
        .expect(200);

      expect(withdrawn.body.status).toBe('WITHDRAWN');

      const offers = await request(http)
        .get(`/v1/products/${product.body.id}/offers`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);
      expect(offers.body.items.map((o: { id: string }) => o.id)).not.toContain(offer.body.id);
    });

    it('refuses an empty patch with 400', async () => {
      const product = await createProduct();
      const offer = await publish(product.body.id);

      await request(http)
        .patch(`/v1/offers/${offer.body.id}`)
        .set('idempotency-key', apiKey('catalogue'))
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .send({})
        .expect(400);
    });

    it('reports 404 to another supplier, so the attempt confirms nothing', async () => {
      const product = await createProduct();
      const offer = await publish(product.body.id);

      const response = await request(http)
        .patch(`/v1/offers/${offer.body.id}`)
        .set('idempotency-key', apiKey('catalogue'))
        .set('authorization', `Bearer ${supplier(otherSupplierOrg)}`)
        .send({ expectedVersion: 1, expectedRevision: offer.body.revision, unitPriceMinor: '1' });

      expect(response.status).toBe(404);

      const unchanged = await runUnscoped('the suite verifies nothing was repriced', () =>
        harness.prisma.client.offer.findUnique({ where: { id: offer.body.id } }),
      );
      expect(unchanged?.unitPriceMinor).toBe(300_000n);
    });

    it('reports 404 for an offer that does not exist', async () => {
      await request(http)
        .patch('/v1/offers/OFR_NOT_REAL')
        .set('idempotency-key', apiKey('catalogue'))
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .send({
          expectedVersion: 1,
          expectedRevision: '2026-10-20T12:00:00.000Z',
          unitPriceMinor: '1000',
        })
        .expect(404);
    });

    it('lets a platform operator reprice any supplier’s offer', async () => {
      // The one exemption in `assertOfferOwner`, and it is deliberate: an
      // operator correcting a mispriced listing is an operational act, and it
      // is recorded in the price history like any other.
      const product = await createProduct();
      const offer = await publish(product.body.id);

      await request(http)
        .patch(`/v1/offers/${offer.body.id}`)
        .set('idempotency-key', apiKey('catalogue'))
        .set('authorization', `Bearer ${platformAdmin()}`)
        .send({ expectedVersion: 1, expectedRevision: offer.body.revision, unitPriceMinor: '1000' })
        .expect(200);

      // The correction must not move the offer, or the history it writes, into
      // the operator's organization. The write crosses the tenant guard, so
      // this is the assertion that keeps the crossing narrow rather than wide.
      const rows = await runUnscoped('the suite verifies where the rows landed', () =>
        harness.prisma.client.$queryRawUnsafe<{ org: string; hist: string }[]>(
          `SELECT o.organization_id AS org, h.organization_id AS hist
             FROM "offer" o JOIN offer_price_history h ON h.offer_id = o.id
            WHERE o.id = $1 AND h.version = 2`,
          offer.body.id,
        ),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].org).toBe(supplierOrg);
      expect(rows[0].hist).toBe(supplierOrg);
    });
  });

  describe('GET /v1/offers', () => {
    it('pages only the seller’s published low stock and removes a replenished offer', async () => {
      const marker = sku();
      const create = async (availableQuantity: number, org = supplierOrg, published = true) => {
        const product = await createProduct(org, { name: marker });
        expect(product.status).toBe(201);
        const result = await publish(product.body.id, org, {
          availableQuantity,
          minimumQuantity: 3,
          publish: published,
        });
        expect(result.status).toBe(201);
        return {
          id: String(result.body.id),
          revision: String(result.body.revision),
          availableQuantity,
        };
      };
      const zero = await create(0);
      const low = await create(2);
      const excluded = [
        await create(3),
        await create(0, supplierOrg, false),
        await create(0, otherSupplierOrg),
      ];
      const [first, last] = zero.id > low.id ? ([zero, low] as const) : ([low, zero] as const);
      const read = () =>
        request(http)
          .get('/v1/offers')
          .query({ status: 'LOW_STOCK', q: marker, limit: 1 })
          .set('authorization', `Bearer ${supplier(supplierOrg)}`);
      expect((await read().expect(200)).body).toMatchObject({
        items: [{ ...first, status: 'PUBLISHED', supplierOrganizationId: supplierOrg }],
        nextCursor: first.id,
      });
      expect((await read().query({ cursor: first.id }).expect(200)).body).toMatchObject({
        items: [{ ...last, status: 'PUBLISHED', supplierOrganizationId: supplierOrg }],
        nextCursor: null,
      });
      for (const { id } of excluded) await read().query({ cursor: id }).expect(400);

      const key = apiKey('catalogue');
      const save = () =>
        request(http)
          .patch(`/v1/offers/${zero.id}`)
          .set('idempotency-key', key)
          .set('authorization', `Bearer ${supplier(supplierOrg)}`)
          .send({ availableQuantity: 3, expectedRevision: zero.revision });
      const saved = await save().expect(200);
      expect(saved.body).toMatchObject({ id: zero.id, availableQuantity: 3, version: 1 });
      expect((await save().expect(200)).body).toEqual(saved.body);
      await read().query({ cursor: zero.id }).expect(400);
      expect((await read().expect(200)).body).toMatchObject({ items: [low], nextCursor: null });
    });

    it('finds a later-page draft by name or SKU within the seller and status', async () => {
      const marker = sku();
      const createDraft = async (part: string, code: string) => {
        const name = `فیلتر ${part} ${marker}`;
        const productSku = `${marker}-${code}-01`;
        const product = await createProduct(otherSupplierOrg, { name, sku: productSku });
        expect(product.status).toBe(201);
        const draft = await publish(product.body.id, supplierOrg, { publish: false });
        expect(draft.status).toBe(201);
        return { id: String(draft.body.id), productId: String(product.body.id), part, code };
      };
      const oil = await createDraft('روغن', 'OIL');
      const air = await createDraft('هوا', 'AIR');
      const [first, later] = oil.id > air.id ? ([oil, air] as const) : ([air, oil] as const);
      const rival = await publish(later.productId, otherSupplierOrg, { publish: false });
      const published = await publish(later.productId);
      expect(rival.status).toBe(201);
      expect(published.status).toBe(201);

      const read = (q: string) =>
        request(http)
          .get('/v1/offers')
          .query({ status: 'DRAFT', q, limit: 1 })
          .set('authorization', `Bearer ${supplier(supplierOrg)}`);
      const page = await read(marker).expect(200);
      expect(page.body).toMatchObject({ items: [{ id: first.id }], nextCursor: first.id });
      const target = {
        items: [{ id: later.id, supplierOrganizationId: supplierOrg }],
        nextCursor: null,
      };
      const next = await read(marker).query({ cursor: first.id }).expect(200);
      expect(next.body).toMatchObject(target);
      const byName = `${later.part} ${marker}`;
      const bySku = `${marker}-${later.code}`.toLowerCase();
      for (const q of [byName, bySku]) {
        expect((await read(q).expect(200)).body).toMatchObject(target);
      }
      for (const cursor of [first.id, rival.body.id, published.body.id]) {
        await read(byName).query({ cursor }).expect(400);
      }
      expect((await read(`${marker}-%_`).expect(200)).body).toEqual({
        items: [],
        nextCursor: null,
      });
    });

    it('restricts filtered rows and cursors to the same seller and status', async () => {
      const product = await createProduct();
      const draft = await publish(product.body.id, supplierOrg, { publish: false });
      const foreign = await publish(product.body.id, otherSupplierOrg, { publish: false });
      const published = await publish((await createProduct()).body.id);
      const readDrafts = () =>
        request(http)
          .get('/v1/offers')
          .query({ status: 'DRAFT' })
          .set('authorization', `Bearer ${supplier(supplierOrg)}`);
      const response = await readDrafts().expect(200);
      expect(response.body.items).toContainEqual(expect.objectContaining({ id: draft.body.id }));
      for (const row of response.body.items) {
        expect(row).toMatchObject({ status: 'DRAFT', supplierOrganizationId: supplierOrg });
      }
      for (const cursor of [foreign.body.id, published.body.id]) {
        await readDrafts().query({ cursor }).expect(400);
      }
    });

    it('shows a supplier its own offers, drafts included', async () => {
      const product = await createProduct();
      const draft = await publish(product.body.id, supplierOrg, { publish: false });

      const response = await request(http)
        .get('/v1/offers')
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .expect(200);

      expect(response.body.items.map((o: { id: string }) => o.id)).toContain(draft.body.id);
      expect(
        response.body.items.every(
          (o: { supplierOrganizationId: string }) => o.supplierOrganizationId === supplierOrg,
        ),
      ).toBe(true);
    });

    it('rejects another supplier’s cursor and out-of-range limits', async () => {
      const product = await createProduct();
      const foreign = await publish(product.body.id, otherSupplierOrg);
      for (const query of [{ cursor: foreign.body.id }, { limit: '101' }]) {
        await request(http)
          .get('/v1/offers')
          .query(query)
          .set('authorization', `Bearer ${supplier(supplierOrg)}`)
          .expect(400);
      }
    });

    it('refuses a buyer role with 403', async () => {
      await request(http)
        .get('/v1/offers')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(403);
    });
  });

  describe('GET /v1/products', () => {
    it('finds a published product by free text, across organizations', async () => {
      const product = await createProduct(supplierOrg, { name: 'واشر مخصوص گیربکس' });
      await publish(product.body.id);

      const response = await request(http)
        .get('/v1/products?q=گیربکس')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);

      expect(response.body.items.map((p: { id: string }) => p.id)).toContain(product.body.id);
      // The offers come with it, so a buyer can compare without a second call.
      const found = response.body.items.find((p: { id: string }) => p.id === product.body.id);
      expect(found.offers.length).toBeGreaterThan(0);
    });

    it.each([
      ['B_12', 'BX12'],
      ['B%12', 'BXYZ12'],
      ['B\\12', 'B12'],
    ])('matches %s literally before ranking and limiting, excluding %s', async (q, decoy) => {
      const category = sku();
      const list = async (
        code: string,
        unitPriceMinor: string,
        visible = true,
      ): Promise<string> => {
        const product = await createProduct(supplierOrg, { category, name: `قطعه مدل ${code}-A` });
        expect(product.status).toBe(201);
        const offer = await publish(product.body.id, supplierOrg, {
          unitPriceMinor,
          publish: visible,
        });
        expect(offer.status).toBe(201);
        return String(product.body.id);
      };

      // Both a wildcard hit and a private offer would displace the real minimum.
      await list(decoy, '1');
      await list(q, '2', false);
      const expensive = await list(q, '400000');
      const cheap = await list(q.toLowerCase(), '300000');
      const draft = await publish(expensive, otherSupplierOrg, {
        unitPriceMinor: '3',
        publish: false,
      });
      expect(draft.status).toBe(201);

      const search = (limit: number) =>
        request(http)
          .get('/v1/products')
          .query({ q, category, sort: 'PRICE_ASC', limit })
          .set('authorization', `Bearer ${buyer(buyerOrg)}`)
          .expect(200);
      const expected = [
        { id: cheap, offers: [{ unitPriceMinor: '300000' }] },
        { id: expensive, offers: [{ unitPriceMinor: '400000' }] },
      ];
      expect((await search(1)).body.items).toMatchObject(expected.slice(0, 1));
      expect((await search(4)).body.items).toMatchObject(expected);
    });

    it('filters by category', async () => {
      const product = await createProduct(supplierOrg, { category: 'LUBRICANTS' });
      await publish(product.body.id);

      const response = await request(http)
        .get('/v1/products?category=LUBRICANTS')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);

      expect(
        response.body.items.every((p: { category: string }) => p.category === 'LUBRICANTS'),
      ).toBe(true);
    });

    it('omits a product whose offers are all unpublished', async () => {
      // A product nobody is selling is not a search result, however well its
      // name matches.
      const product = await createProduct(supplierOrg, { name: 'قطعه بدون عرضه منتشرشده' });
      await publish(product.body.id, supplierOrg, { publish: false });

      const response = await request(http)
        .get('/v1/products?q=بدون')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);

      expect(response.body.items.map((p: { id: string }) => p.id)).not.toContain(product.body.id);
    });

    it('pages attainable minima, ties and unavailable products without gaps or repeats', async () => {
      const category = sku();
      const ids: string[] = [];
      for (let i = 0; i < 6; i++) {
        const product = await createProduct(supplierOrg, { category });
        expect(product.status).toBe(201);
        ids.push(product.body.id);
      }
      const [a, b, c, d, e, f] = ids.sort();
      // The cheapest product also has the most expensive and fastest offer.
      // A private draft on the costliest product must affect neither ranking nor output.
      const low = '9007199254740995';
      const mid = '9007199254740996';
      const high = '9007199254740997';
      const premium = '10000000000000000';
      for (const [id, org, unitPriceMinor, leadTimeDays, visible] of [
        // The lowest price and fastest delivery belong to an ineligible seller.
        // On c this must not displace b at limit one or lower c's descending rank.
        [c, suspendedOrg, '1', 0, true],
        [e, suspendedOrg, '1', 0, true],
        [a, supplierOrg, mid, 3, true],
        [b, supplierOrg, low, 5, true],
        [b, otherSupplierOrg, premium, 1, true],
        [c, supplierOrg, high, 4, true],
        [c, otherSupplierOrg, '1', 0, false],
        [d, supplierOrg, mid, 2, true],
      ] as const) {
        const offer = await publish(id, org, { unitPriceMinor, leadTimeDays, publish: visible });
        expect(offer.status).toBe(201);
      }

      for (const [id, unitPriceMinor, availableQuantity, minimumQuantity] of [
        [a, '1', 0, 1],
        [d, '2', 2, 3],
        [e, premium, 4, 5],
        [f, '1', 0, 1],
      ] as const) {
        const offer = await publish(id, otherSupplierOrg, {
          unitPriceMinor,
          leadTimeDays: 0,
          availableQuantity,
          minimumQuantity,
        });
        expect(offer.status).toBe(201);
      }

      for (const [sort, expected] of [
        ['PRICE_ASC', [b, a, d, c, e, f]],
        ['PRICE_DESC', [c, a, d, b, e, f]],
        ['LEAD_TIME_ASC', [b, d, a, c, e, f]],
      ] as const) {
        for (const limit of [1, 2, 4, 5, 6]) {
          const response = await request(http)
            .get('/v1/products')
            .query({ category, sort, limit })
            .set('authorization', `Bearer ${buyer(buyerOrg)}`)
            .expect(200);
          const items: { id: string; offers: { unitPriceMinor: string }[] }[] = response.body.items;
          expect(items.map(({ id }) => id)).toEqual(expected.slice(0, limit));
          let cursor: string | null = response.body.nextCursor;
          for (let offset = limit; offset < expected.length; offset += limit) {
            expect(cursor).toEqual(expect.any(String));
            const next = await request(http)
              .get('/v1/products')
              .query({ category, sort, limit, cursor })
              .set('authorization', `Bearer ${buyer(buyerOrg)}`)
              .expect(200);
            expect(next.body.items.map(({ id }: { id: string }) => id)).toEqual(
              expected.slice(offset, offset + limit),
            );
            cursor = next.body.nextCursor;
          }
          expect(cursor).toBeNull();
          if (limit === 4) {
            const prices = (id: string) =>
              items.find((item) => item.id === id)?.offers.map((offer) => offer.unitPriceMinor);
            expect(prices(a)).toEqual([mid, '1']);
            expect(prices(d)).toEqual([mid, '2']);
            expect(prices(b)).toEqual(sort === 'PRICE_ASC' ? [low, premium] : [premium, low]);
            expect(prices(c)).toEqual([high, '1']);
            expect(items.find(({ id }) => id === c)?.offers).toMatchObject([
              { supplierOrganizationId: supplierOrg, supplierQualification: 'QUALIFIED' },
              { supplierOrganizationId: suspendedOrg, supplierQualification: 'UNAVAILABLE' },
            ]);
          }
        }
      }
    });

    it('refuses changed search scope, a foreign buyer and a withdrawn anchor alike', async () => {
      const category = sku();
      const anchor = await createProduct(supplierOrg, { category });
      const other = await createProduct(supplierOrg, { category });
      const offer = await publish(anchor.body.id, supplierOrg, { unitPriceMinor: '1' });
      expect(offer.status).toBe(201);
      expect((await publish(other.body.id, supplierOrg)).status).toBe(201);
      const first = await request(http)
        .get('/v1/products')
        .query({ category, limit: 1 })
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);
      expect(first.body.items).toMatchObject([{ id: anchor.body.id }]);
      const cursor: string = first.body.nextCursor;
      expect(cursor).toEqual(expect.any(String));

      async function expectInvalid(org: string, filters: Record<string, string>): Promise<void> {
        const response = await request(http)
          .get('/v1/products')
          .query({ ...filters, limit: 1, cursor })
          .set('authorization', `Bearer ${buyer(org)}`)
          .expect(400);
        expect(response.body).toMatchObject({
          code: 'VALIDATION_FAILED',
          details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
        });
        expect(JSON.stringify(response.body)).not.toContain(cursor);
      }

      // These filters would still match the anchor. Membership alone is insufficient.
      await expectInvalid(buyerOrg, { category, q: 'شیلنگ' });
      await expectInvalid(buyerOrg, {});
      await expectInvalid(buyerOrg, { category, sort: 'PRICE_DESC' });
      await expectInvalid(otherSupplierOrg, { category });

      await request(http)
        .patch(`/v1/offers/${offer.body.id}`)
        .set('idempotency-key', apiKey('catalogue'))
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .send({ status: 'WITHDRAWN' })
        .expect(200);
      await expectInvalid(buyerOrg, { category });
    });

    it('ranks goods from other suppliers before LIMIT while retaining all published comparisons', async () => {
      const category = sku();
      const service = (await createProduct(supplierOrg, { category, kind: 'SERVICE' })).body.id;
      const own = (await createProduct(supplierOrg, { category })).body.id;
      const mixed = (await createProduct(supplierOrg, { category })).body.id;
      const single = (await createProduct(supplierOrg, { category })).body.id;
      for (const [id, org, unitPriceMinor, leadTimeDays] of [
        [service, otherSupplierOrg, '1', 0],
        [own, supplierOrg, '2', 1],
        [mixed, supplierOrg, '3', 2],
        [mixed, otherSupplierOrg, '9', 6],
        [single, otherSupplierOrg, '6', 4],
      ] as const) {
        expect((await publish(id, org, { unitPriceMinor, leadTimeDays })).status).toBe(201);
      }

      for (const [org, other, first, second, unavailable] of [
        [supplierOrg, otherSupplierOrg, single, mixed, own],
        [otherSupplierOrg, supplierOrg, own, mixed, single],
      ] as const) {
        const authorization = `Bearer ${buyer(org)}`;
        const comparison = [{ supplierOrganizationId: other }, { supplierOrganizationId: org }];
        for (const sort of ['PRICE_ASC', 'PRICE_DESC', 'LEAD_TIME_ASC']) {
          const ranked = sort === 'PRICE_DESC' ? [second, first] : [first, second];
          const expected = [...ranked, ...[unavailable, service].sort()];
          for (const limit of [1, 2, 4]) {
            const response = await request(http)
              .get('/v1/products')
              .query({ category, sort, limit })
              .set('authorization', authorization)
              .expect(200);
            const items: { id: string; offers: { supplierOrganizationId: string }[] }[] =
              response.body.items;
            expect(items.map(({ id }) => id)).toEqual(expected.slice(0, limit));
            if (limit === 4) {
              const offers = (id: string) => items.find((item) => item.id === id)?.offers;
              expect(offers(mixed)).toMatchObject(comparison);
              expect(offers(unavailable)).toMatchObject([{ supplierOrganizationId: org }]);
              expect(offers(service)).toMatchObject([{ supplierOrganizationId: otherSupplierOrg }]);
            }
          }
        }
        const detail = await request(http)
          .get(`/v1/products/${mixed}/offers`)
          .set('authorization', authorization)
          .expect(200);
        expect(detail.body.items).toMatchObject(comparison);
      }
    });

    it('ranks a one-product page at the requested quantity and binds continuation to it', async () => {
      const category = sku();
      const mixed = (await createProduct(supplierOrg, { category })).body.id;
      const stocked = (await createProduct(supplierOrg, { category })).body.id;
      // The short seller also has eligible stock elsewhere in the same search.
      for (const [id, org, unitPriceMinor, availableQuantity, leadTimeDays] of [
        [mixed, supplierOrg, '1', 2, 1],
        [mixed, otherSupplierOrg, '9', 3, 6],
        [stocked, supplierOrg, '5', 3, 3],
      ] as const) {
        const response = await publish(id, org, {
          unitPriceMinor,
          availableQuantity,
          leadTimeDays,
        });
        expect(response.status).toBe(201);
      }
      const authorization = `Bearer ${buyer(buyerOrg)}`;
      const page = (filters: Record<string, string | number>) =>
        request(http)
          .get('/v1/products')
          .query({ category, limit: 1, ...filters })
          .set('authorization', authorization);
      const original = await page({}).expect(200);
      expect(original.body.items).toMatchObject([{ id: mixed }]);
      expect(original.body.items[0].offers[0]).toMatchObject({
        unitPriceMinor: '1',
        supplierQualification: 'QUALIFIED',
      });

      const detail = await request(http)
        .get(`/v1/products/${mixed}/offers`)
        .query({ quantity: 3 })
        .set('authorization', authorization)
        .expect(200);
      expect(detail.body.items).toMatchObject([
        { unitPriceMinor: '9', supplierQualification: 'QUALIFIED' },
        { unitPriceMinor: '1', supplierQualification: 'UNAVAILABLE' },
      ]);
      for (const sort of ['PRICE_ASC', 'LEAD_TIME_ASC']) {
        const first = await page({ sort, quantity: 3 }).expect(200);
        expect(first.body.items).toMatchObject([
          { id: stocked, offers: [{ unitPriceMinor: '5', supplierQualification: 'QUALIFIED' }] },
        ]);
        const cursor: string = first.body.nextCursor;
        expect(cursor).toEqual(expect.any(String));
        const rejected = await page({ sort, quantity: 2, cursor }).expect(400);
        expect(rejected.body).toMatchObject({
          code: 'VALIDATION_FAILED',
          details: [{ path: 'cursor' }],
        });
        expect(JSON.stringify(rejected.body)).not.toContain(cursor);
        const last = await page({ sort, quantity: 3, cursor }).expect(200);
        expect(last.body.items).toMatchObject([{ id: mixed, offers: detail.body.items }]);
        expect(last.body.nextCursor).toBeNull();
      }
    });

    it('ranks by orderable offers before LIMIT even at the BIGINT boundary', async () => {
      const category = sku();
      const mixed = (await createProduct(supplierOrg, { category })).body.id;
      const single = (await createProduct(supplierOrg, { category })).body.id;
      const unavailable = (await createProduct(supplierOrg, { category })).body.id;
      const tooHigh = '5000000000000000000';
      const ceiling = String(MAX_AMOUNT_MINOR);
      for (const [id, org, unitPriceMinor, minimumQuantity, leadTimeDays] of [
        [mixed, supplierOrg, tooHigh, 2, 0],
        [mixed, otherSupplierOrg, ceiling, 1, 4],
        [single, supplierOrg, '6000000000000000000', 1, 2],
        [unavailable, supplierOrg, String(MAX_AMOUNT_MINOR / 2n + 1n), 2, 0],
      ] as const) {
        const response = await publish(id, org, { unitPriceMinor, minimumQuantity, leadTimeDays });
        expect(response.status).toBe(201);
      }
      const comparison = [{ unitPriceMinor: ceiling }, { unitPriceMinor: tooHigh }];
      for (const [sort, expected] of [
        ['PRICE_ASC', [single, mixed, unavailable]],
        ['PRICE_DESC', [mixed, single, unavailable]],
        ['LEAD_TIME_ASC', [single, mixed, unavailable]],
      ] as const) {
        for (const limit of [1, 3]) {
          const response = await request(http)
            .get('/v1/products')
            .query({ category, sort, limit })
            .set('authorization', `Bearer ${buyer(buyerOrg)}`)
            .expect(200);
          const items: { id: string; offers: { unitPriceMinor: string }[] }[] = response.body.items;
          expect(items.map(({ id }) => id)).toEqual(expected.slice(0, limit));
          if (limit === 3)
            expect(items.find(({ id }) => id === mixed)?.offers).toMatchObject(comparison);
        }
      }
      const detail = await request(http)
        .get(`/v1/products/${mixed}/offers`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);
      expect(detail.body.items).toMatchObject(comparison);
    });

    it('orders offers cheapest first by default', async () => {
      const product = await createProduct();
      await publish(product.body.id, supplierOrg, { unitPriceMinor: '900000' });
      await publish(product.body.id, otherSupplierOrg, { unitPriceMinor: '400000' });

      const response = await request(http)
        .get(`/v1/products/${product.body.id}/offers`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);

      const prices = response.body.items.map((o: { unitPriceMinor: string }) =>
        BigInt(o.unitPriceMinor),
      );
      expect(prices[0]).toBeLessThanOrEqual(prices[1]);
    });

    it('refuses a sort the platform cannot honestly perform with 400', async () => {
      const response = await request(http)
        .get('/v1/products?sort=RATING')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`);

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_FAILED');
    });

    it('refuses the oversight role with 403', async () => {
      await request(http)
        .get('/v1/products')
        .set('authorization', `Bearer ${auditor(buyerOrg)}`)
        .expect(403);
    });

    it('returns an empty list rather than 404 when nothing matches', async () => {
      const response = await request(http)
        .get('/v1/products?q=zzzzzzzzzznothingmatchesthis')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);

      expect(response.body.items).toEqual([]);
    });
  });

  describe('GET /v1/products/:id', () => {
    it('reads one product, across organizations, the same open read as search', async () => {
      const product = await createProduct(supplierOrg, { name: 'شیر فشارشکن' });

      const response = await request(http)
        .get(`/v1/products/${product.body.id}`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);

      expect(response.body.id).toBe(product.body.id);
      expect(response.body.name).toBe('شیر فشارشکن');
    });

    it('answers even for a product with no published offer', async () => {
      // A compare page reached from an older link should still say what the
      // product is, even if nobody is currently offering it — unlike search,
      // which only ever returns what is for sale right now.
      const product = await createProduct(supplierOrg, { name: 'بدون عرضهٔ فعال' });

      await request(http)
        .get(`/v1/products/${product.body.id}`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);
    });

    it('reports 404 for a product that does not exist', async () => {
      await request(http)
        .get('/v1/products/PRD_does_not_exist')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(404);
    });

    it('reports 404 for a product that has been archived, matching createOffer’s own precedent', async () => {
      // ARCHIVED is not "no current offer" — it is the catalogue's own
      // removal state, and `createOffer` already answers 404 for it. A
      // second endpoint disagreeing would let a caller tell "gone" from
      // "never existed" by comparing the two.
      const product = await createProduct(supplierOrg, { name: 'محصول بایگانی‌شده' });
      await runUnscoped('the suite archives the product it created', () =>
        harness.prisma.client.$executeRawUnsafe(
          `UPDATE product SET status='ARCHIVED' WHERE id=$1`,
          product.body.id,
        ),
      );

      await request(http)
        .get(`/v1/products/${product.body.id}`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(404);
    });

    it('crosses organizations the same narrow way search does — catalogue columns only, never an order', async () => {
      // ADR-042 § 3: the open read is scoped to what `toProductView` actually
      // whitelists. It does not carry `organizationId` — this asserts the
      // shape, not merely that the request succeeded.
      const product = await createProduct(supplierOrg);

      const response = await request(http)
        .get(`/v1/products/${product.body.id}`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);

      expect(response.body).not.toHaveProperty('organizationId');
      // No `offers` key at all here — `getProduct` calls `toProductView`
      // without a second argument, unlike search. A buyer comparing offers
      // uses `GET /v1/products/:id/offers`, which is where that list lives.
      expect(Object.keys(response.body).sort()).toEqual(
        ['category', 'description', 'id', 'kind', 'name', 'sku', 'status', 'unit'].sort(),
      );
    });

    it('refuses the oversight role with 403', async () => {
      const product = await createProduct();
      await request(http)
        .get(`/v1/products/${product.body.id}`)
        .set('authorization', `Bearer ${auditor(buyerOrg)}`)
        .expect(403);
    });

    it('refuses an unauthenticated request with 401', async () => {
      const product = await createProduct();
      await request(http).get(`/v1/products/${product.body.id}`).expect(401);
    });
  });
});
