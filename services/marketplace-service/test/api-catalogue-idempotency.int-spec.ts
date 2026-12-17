import request from 'supertest';
import type { Server } from 'node:http';
import { runUnscoped } from '@rasta/nest-common';
import { MARKETPLACE_EVENTS } from '../src/events/events';
import { apiKey, apiTenant, buyer, startApi, supplier, type ApiHarness } from './api-helpers';
import { cleanup } from './helpers';

/**
 * `Idempotency-Key` on every unsafe catalogue route (docs/06 § 6.8 lists
 * publishing an offer — ثبت پیشنهاد), against the real database.
 *
 * The defect: `POST /v1/products`, `POST /v1/offers` and `PATCH /v1/offers/{id}`
 * had no key at all, so a double submit — a double click, a client retry after
 * a timeout — published two offers. Now each route requires the key, a retry
 * with the same key and body replays the first response, a different body is
 * `409 IDEMPOTENCY_KEY_REUSED`, and two requests racing on one key commit once.
 */
describe('catalogue writes are idempotent (real database)', () => {
  let harness: ApiHarness;
  let http: Server;

  const supplierOrg = apiTenant('CAT-IDEM');
  const buyerOrg = apiTenant('CAT-IDEM-BUY');

  beforeAll(async () => {
    harness = await startApi(supplierOrg);
    http = harness.app.getHttpServer() as Server;
  });

  afterAll(async () => {
    if (!harness) return;
    await cleanup(harness.prisma, [supplierOrg, buyerOrg]);
    await harness.close();
  });

  const asSupplier = () => `Bearer ${supplier(supplierOrg)}`;

  const productBody = () => ({
    sku: `IDEM-SKU-${Date.now()}-${Math.trunc(Math.random() * 1e6)}`,
    name: 'قطعه یدکی آزمایشی',
    category: 'PARTS',
    kind: 'GOOD',
    unit: 'عدد',
  });

  const offerBody = (productId: string, overrides: Record<string, unknown> = {}) => ({
    productId,
    unitPriceMinor: '250000',
    currency: 'IRR',
    availableQuantity: 20,
    leadTimeDays: 3,
    minimumQuantity: 1,
    publish: true,
    ...overrides,
  });

  const postProduct = (body: unknown, key?: string) => {
    const call = request(http).post('/v1/products').set('authorization', asSupplier());
    return (key ? call.set('idempotency-key', key) : call).send(body as object);
  };

  const postOffer = (body: unknown, key?: string) => {
    const call = request(http).post('/v1/offers').set('authorization', asSupplier());
    return (key ? call.set('idempotency-key', key) : call).send(body as object);
  };

  const patchOffer = (id: string, body: unknown, key?: string) => {
    const call = request(http).patch(`/v1/offers/${id}`).set('authorization', asSupplier());
    return (key ? call.set('idempotency-key', key) : call).send(body as object);
  };

  async function newProduct(): Promise<string> {
    const response = await postProduct(productBody(), apiKey('idem-product')).expect(201);
    return response.body.id as string;
  }

  const count = {
    productsWithSku: (sku: string) =>
      runUnscoped('the suite counts products by SKU', () =>
        harness.prisma.client.product.count({ where: { organizationId: supplierOrg, sku } }),
      ),
    offersOn: (productId: string) =>
      runUnscoped('the suite counts offers on a product', () =>
        harness.prisma.client.offer.count({ where: { organizationId: supplierOrg, productId } }),
      ),
    eventsFor: (aggregateId: string) =>
      runUnscoped('the suite counts the events one aggregate wrote', () =>
        harness.prisma.client.outboxMessage.count({
          where: { organizationId: supplierOrg, aggregateId },
        }),
      ),
    priceVersions: (offerId: string) =>
      runUnscoped('the suite counts the price history of an offer', () =>
        harness.prisma.client.offerPriceHistory.count({
          where: { organizationId: supplierOrg, offerId },
        }),
      ),
  };

  describe('POST /v1/products', () => {
    it('refuses a request with no Idempotency-Key with 400, and creates nothing', async () => {
      const body = productBody();
      const response = await postProduct(body).expect(400);

      expect(response.body.code).toBe('VALIDATION_FAILED');
      expect(await count.productsWithSku(body.sku)).toBe(0);
    });

    it('replays the same key and body: one product, one event', async () => {
      const body = productBody();
      const key = apiKey('idem-product-replay');

      const first = await postProduct(body, key).expect(201);
      const replay = await postProduct(body, key).expect(201);

      expect(replay.body).toEqual(first.body);
      expect(await count.productsWithSku(body.sku)).toBe(1);
      expect(await count.eventsFor(first.body.id as string)).toBe(1);
    });

    it('refuses the same key with a different body with 409 IDEMPOTENCY_KEY_REUSED', async () => {
      const key = apiKey('idem-product-reused');
      await postProduct(productBody(), key).expect(201);

      const other = productBody();
      const response = await postProduct(other, key).expect(409);

      expect(response.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(response.headers['retry-after']).toBeUndefined();
      expect(await count.productsWithSku(other.sku)).toBe(0);
    });
  });

  describe('POST /v1/offers', () => {
    it('refuses a request with no Idempotency-Key with 400, and publishes nothing', async () => {
      const productId = await newProduct();
      const response = await postOffer(offerBody(productId)).expect(400);

      expect(response.body.code).toBe('VALIDATION_FAILED');
      expect(await count.offersOn(productId)).toBe(0);
    });

    it('replays the same key and body: one offer, one event', async () => {
      const productId = await newProduct();
      const key = apiKey('idem-offer-replay');

      const first = await postOffer(offerBody(productId), key).expect(201);
      const replay = await postOffer(offerBody(productId), key).expect(201);

      expect(replay.body).toEqual(first.body);
      expect(await count.offersOn(productId)).toBe(1);
      expect(await count.eventsFor(first.body.id as string)).toBe(1);
    });

    it('refuses the same key with a different body with 409 IDEMPOTENCY_KEY_REUSED', async () => {
      const productId = await newProduct();
      const key = apiKey('idem-offer-reused');
      await postOffer(offerBody(productId), key).expect(201);

      const response = await postOffer(offerBody(productId, { unitPriceMinor: '1' }), key).expect(
        409,
      );

      expect(response.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(await count.offersOn(productId)).toBe(1);
    });

    it('a concurrent double submit publishes one offer', async () => {
      // The double click. Every request carries the same key and body and
      // leaves together; whichever claims the key first publishes, and each
      // other one either finds it in flight (409 CONFLICT, Retry-After: 1) or,
      // if it arrives after the commit, replays it. Never a second offer.
      const productId = await newProduct();
      const key = apiKey('idem-offer-race');
      const body = offerBody(productId);

      const answers = await Promise.all(
        Array.from({ length: 4 }, () => postOffer(body, key).then((response) => response)),
      );

      expect(await count.offersOn(productId)).toBe(1);
      const created = answers.filter((answer) => answer.status === 201);
      const inFlight = answers.filter((answer) => answer.status === 409);
      expect(created.length).toBeGreaterThanOrEqual(1);
      expect(created.length + inFlight.length).toBe(answers.length);
      expect(new Set(created.map((answer) => answer.body.id as string)).size).toBe(1);
      for (const answer of inFlight) {
        expect(answer.body.code).toBe('CONFLICT');
        expect(answer.headers['retry-after']).toBe('1');
      }

      // The loser's retry, once the winner has committed, is the same offer.
      const retry = await postOffer(body, key).expect(201);
      expect(retry.body.id).toBe(created[0]?.body.id);
      expect(await count.offersOn(productId)).toBe(1);
      expect(await count.eventsFor(retry.body.id as string)).toBe(1);
    });
  });

  describe('PATCH /v1/offers/{id}', () => {
    async function newOffer(): Promise<{ id: string; revision: string }> {
      const productId = await newProduct();
      const response = await postOffer(offerBody(productId), apiKey('idem-patch-offer')).expect(
        201,
      );
      return { id: response.body.id as string, revision: response.body.revision as string };
    }

    it('refuses a request with no Idempotency-Key with 400, and changes nothing', async () => {
      const { id: offerId, revision } = await newOffer();
      const response = await patchOffer(offerId, {
        unitPriceMinor: '300000',
        expectedVersion: 1,
        expectedRevision: revision,
      }).expect(400);

      expect(response.body.code).toBe('VALIDATION_FAILED');
      expect(await count.priceVersions(offerId)).toBe(1);
    });

    it('replays a committed price edit but rejects a fresh stale edit after the price returns', async () => {
      const { id, revision } = await newOffer();
      const key = apiKey('idem-patch-replay');
      const body = { unitPriceMinor: '300000', expectedVersion: 1, expectedRevision: revision };
      await patchOffer(
        id,
        { unitPriceMinor: body.unitPriceMinor, expectedRevision: revision },
        apiKey('missing-version'),
      ).expect(400);
      const first = await patchOffer(id, body, key).expect(200);
      expect(first.body.version).toBe(2);
      const restored = await patchOffer(
        id,
        { unitPriceMinor: '250000', expectedVersion: 2, expectedRevision: first.body.revision },
        apiKey('restore'),
      ).expect(200);
      expect(restored.body.version).toBe(3);
      const stale = await patchOffer(id, body, apiKey('stale-price')).expect(409);
      expect(stale.body.details).toEqual([
        expect.objectContaining({ path: 'expectedVersion', code: 'OFFER_VERSION_STALE' }),
      ]);
      const replay = await patchOffer(id, body, key).expect(200);
      expect(replay.body).toEqual(first.body);
      const reused = await patchOffer(id, { ...body, expectedVersion: 3 }, key).expect(409);
      expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      const changedRevision = await patchOffer(
        id,
        { ...body, expectedRevision: restored.body.revision },
        key,
      ).expect(409);
      expect(changedRevision.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(await count.priceVersions(id)).toBe(3);
      expect(await count.eventsFor(id)).toBe(3);
    });

    it('hides only the reviewed listing once and keeps a fresh republication live on retry', async () => {
      const productId = await newProduct();
      const created = await postOffer(
        offerBody(productId, { publish: false }),
        apiKey('draft'),
      ).expect(201);
      const id = created.body.id as string;
      const publish = (expectedRevision: string) =>
        patchOffer(id, { status: 'PUBLISHED', expectedRevision }, apiKey('publish')).expect(200);
      const live = await publish(created.body.revision);

      async function expectListing(visible: boolean, events: number): Promise<void> {
        const page = await request(http)
          .get(`/v1/products/${productId}/offers`)
          .set('authorization', `Bearer ${buyer(buyerOrg)}`)
          .expect(200);
        expect(page.body.items).toEqual(
          visible
            ? [
                expect.objectContaining({
                  id,
                  status: 'PUBLISHED',
                  unitPriceMinor: '250000',
                  supplierQualification: 'QUALIFIED',
                }),
              ]
            : [],
        );
        if (visible) expect(page.body.items[0]).not.toHaveProperty('revision');
        expect(await count.eventsFor(id)).toBe(events);
      }

      await expectListing(true, 2);
      const missing = await patchOffer(id, { status: 'DRAFT' }, apiKey('missing')).expect(400);
      expect(missing.body.code).toBe('VALIDATION_FAILED');
      await expectListing(true, 2);
      const stale = await patchOffer(
        id,
        { status: 'DRAFT', expectedRevision: created.body.revision },
        apiKey('stale'),
      ).expect(409);
      expect(stale.body.details).toEqual([
        expect.objectContaining({ path: 'expectedRevision', code: 'OFFER_REVISION_STALE' }),
      ]);
      await expectListing(true, 2);

      const hide = { status: 'DRAFT', expectedRevision: live.body.revision };
      const key = apiKey('hide');
      await request(http)
        .patch(`/v1/offers/${id}`)
        .set('authorization', `Bearer ${supplier(buyerOrg)}`)
        .set('idempotency-key', key)
        .send(hide)
        .expect(404);
      await expectListing(true, 2);

      const hidden = await patchOffer(id, hide, key).expect(200);
      expect(hidden.body).toMatchObject({ status: 'DRAFT', version: live.body.version });
      expect(hidden.body.revision).not.toBe(live.body.revision);
      await expectListing(false, 3);
      const replay = await patchOffer(id, hide, key).expect(200);
      expect(replay.body).toEqual(hidden.body);
      await patchOffer(id, hide, apiKey('stale-noop')).expect(409);
      await expectListing(false, 3);

      await publish(hidden.body.revision);
      await expectListing(true, 4);
      const lateRetry = await patchOffer(id, hide, key).expect(200);
      expect(lateRetry.body).toEqual(hidden.body);
      await patchOffer(id, hide, apiKey('old-listing')).expect(409);
      await expectListing(true, 4);
      expect(await count.priceVersions(id)).toBe(1);
      const updates = await runUnscoped('verify the single return to draft', () =>
        harness.prisma.client.outboxMessage.findMany({
          where: {
            organizationId: supplierOrg,
            aggregateId: id,
            eventName: MARKETPLACE_EVENTS.OFFER_UPDATED,
          },
          select: { payload: true },
        }),
      );
      expect(updates).toMatchObject([
        {
          payload: {
            tenantId: supplierOrg,
            payload: { previousStatus: 'PUBLISHED', status: 'DRAFT', changedFields: ['status'] },
          },
        },
      ]);
    });

    it('requires a fresh draft and replays its committed publication without undoing withdrawal', async () => {
      const productId = await newProduct();
      const created = await postOffer(
        offerBody(productId, { publish: false, unitPriceMinor: '100' }),
        apiKey('draft'),
      ).expect(201);
      const id = created.body.id as string;
      const publish = { status: 'PUBLISHED' };
      await patchOffer(id, publish, apiKey('missing-revision')).expect(400);
      const repriceKey = apiKey('reprice');
      const reprice = {
        unitPriceMinor: '900',
        expectedVersion: 1,
        expectedRevision: created.body.revision,
      };
      const changed = await patchOffer(id, reprice, repriceKey).expect(200);
      const stale = await patchOffer(
        id,
        { ...publish, expectedRevision: created.body.revision },
        apiKey('old-draft'),
      ).expect(409);
      expect(stale.body.details).toEqual([
        expect.objectContaining({ code: 'OFFER_REVISION_STALE' }),
      ]);
      expect(await count.eventsFor(id)).toBe(2);

      const body = { ...publish, expectedRevision: changed.body.revision };
      const key = apiKey('publish');
      const first = await patchOffer(id, body, key).expect(200);
      expect(first.body).toMatchObject({
        status: 'PUBLISHED',
        unitPriceMinor: '900',
        version: changed.body.version,
      });
      const draftEdit = await patchOffer(
        id,
        {
          unitPriceMinor: '1',
          expectedVersion: changed.body.version,
          expectedRevision: changed.body.revision,
        },
        apiKey('draft-edit'),
      ).expect(409);
      expect(draftEdit.body.details).toEqual([
        expect.objectContaining({ code: 'OFFER_REVISION_STALE' }),
      ]);
      const replayEdit = await patchOffer(id, reprice, repriceKey).expect(200);
      expect(replayEdit.body).toEqual(changed.body);
      expect(await count.eventsFor(id)).toBe(3);
      expect(await count.priceVersions(id)).toBe(2);
      const withdrawn = await patchOffer(id, { status: 'WITHDRAWN' }, apiKey('withdraw')).expect(
        200,
      );
      const replay = await patchOffer(id, body, key).expect(200);
      expect(replay.body).toEqual(first.body);
      await patchOffer(
        id,
        { ...publish, expectedRevision: withdrawn.body.revision },
        apiKey('republish'),
      ).expect(409);
      const current = await patchOffer(id, { status: 'WITHDRAWN' }, apiKey('noop')).expect(200);
      expect(current.body).toEqual(withdrawn.body);
      expect(await count.eventsFor(id)).toBe(4);
      expect(await count.priceVersions(id)).toBe(2);
    });

    it('replays a stock edit without overwriting a later edit or accepting a changed revision', async () => {
      const { id, revision } = await newOffer();
      const key = apiKey('stock-replay');
      const body = { availableQuantity: 5, expectedRevision: revision };
      await patchOffer(id, { availableQuantity: 0 }, apiKey('missing-revision')).expect(400);
      const first = await patchOffer(id, body, key).expect(200);
      const later = await patchOffer(
        id,
        { availableQuantity: 0, expectedRevision: first.body.revision },
        apiKey('later'),
      ).expect(200);
      const replay = await patchOffer(id, body, key).expect(200);
      expect(replay.body).toEqual(first.body);
      const reused = await patchOffer(
        id,
        { ...body, expectedRevision: later.body.revision },
        key,
      ).expect(409);
      expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      const stale = await patchOffer(id, body, apiKey('stale')).expect(409);
      expect(stale.body).toMatchObject({
        code: 'CONFLICT',
        details: [expect.objectContaining({ code: 'OFFER_REVISION_STALE' })],
      });
      expect(stale.headers['retry-after']).toBeUndefined();
      const current = await patchOffer(
        id,
        { availableQuantity: 0, expectedRevision: later.body.revision },
        apiKey('unchanged'),
      ).expect(200);
      expect(current.body).toEqual(later.body);
      expect(await count.priceVersions(id)).toBe(1);
    });

    it('refuses the same key on another offer with 409 IDEMPOTENCY_KEY_REUSED, rather than replaying', async () => {
      const { id: mine, revision } = await newOffer();
      const { id: other } = await newOffer();
      const key = apiKey('idem-patch-target');
      await patchOffer(mine, { availableQuantity: 5, expectedRevision: revision }, key).expect(200);

      const response = await patchOffer(
        other,
        { availableQuantity: 5, expectedRevision: revision },
        key,
      ).expect(409);

      expect(response.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      const untouched = await runUnscoped('the suite reads the other offer', () =>
        harness.prisma.client.offer.findUnique({
          where: { organizationId: supplierOrg, id: other },
        }),
      );
      expect(untouched?.availableQuantity).toBe(20);
    });
  });
});
