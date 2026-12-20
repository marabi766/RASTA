import request from 'supertest';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { enrichOpenApiDocument } from '../src/openapi/document';
import type { Server } from 'node:http';
import { inspect } from 'node:util';
import { EXCEPTION_FILTER_LOGGER, runUnscoped } from '@rasta/nest-common';
import {
  actor,
  apiKey,
  apiTenant,
  auditor,
  buyer,
  internalToken,
  platformAdmin,
  startApi,
  supplier,
  type ApiHarness,
} from './api-helpers';
import { cleanup, sellerSnapshot, testEnv } from './helpers';
import { OTHER_SUPPLIER } from './order-upstreams';
import { expectNotDisclosed, recordCalls } from '@rasta/testing';
import { ORDER_NOTE_NOT_STORED, RECEIPT_NOTE_NOT_STORED } from '../src/order/dto';
import { OrderService } from '../src/order/order.service';
import { OrderSagaClient } from '../src/temporal/saga.client';
import { holdAcceptedOrder } from './fixtures/accepted-order-hold';

/**
 * The order HTTP surface, every path including the refusals.
 *
 * `docs/14` § 14.5: "پوشش الزامی به‌ازای هر Endpoint: مسیر موفق · ورودی نامعتبر
 * (۴۰۰) · بدون توکن (۴۰۱) · نقش نادرست (۴۰۳) · مستأجر دیگر (۴۰۴)". Each of
 * those is a row below, against a real database and the real state machine.
 *
 * The status a refusal carries is asserted every time, because in this domain
 * the difference is information: a stranger gets 404 so the attempt cannot
 * confirm the order exists, and a party on the wrong side of it gets 403
 * because they can already see it.
 */
describe('order API', () => {
  let harness: ApiHarness;
  let http: Server;

  const buyerOrg = apiTenant('ORD-BUY');
  const supplierOrg = apiTenant('ORD-SUP');
  const strangerOrg = apiTenant('ORD-OTH');

  beforeAll(async () => {
    harness = await startApi(supplierOrg);
    http = harness.app.getHttpServer() as Server;
  });

  afterEach(() => harness?.upstreams.reset());

  afterAll(async () => {
    if (!harness) return;
    try {
      await cleanup(harness.prisma, [buyerOrg, supplierOrg, strangerOrg]);
    } finally {
      await harness.close();
    }
  });

  /** A published offer from the supplier, ready to be ordered. */
  async function publishOffer(
    options: {
      price?: string;
      quantity?: number;
      leadTimeDays?: number;
      minimum?: number;
      kind?: 'GOOD' | 'SERVICE';
    } = {},
  ): Promise<string> {
    const product = await request(http)
      .post('/v1/products')
      .set('idempotency-key', apiKey('catalogue'))
      .set('authorization', `Bearer ${supplier(supplierOrg)}`)
      .send({
        sku: `API-SKU-${Date.now()}-${Math.trunc(Math.random() * 1e6)}`,
        name: 'قطعه یدکی آزمایشی',
        category: 'PARTS',
        kind: options.kind ?? 'GOOD',
        unit: 'عدد',
      })
      .expect(201);

    const offer = await request(http)
      .post('/v1/offers')
      .set('idempotency-key', apiKey('catalogue'))
      .set('authorization', `Bearer ${supplier(supplierOrg)}`)
      .send({
        productId: product.body.id,
        unitPriceMinor: options.price ?? '250000',
        currency: 'IRR',
        availableQuantity: options.quantity ?? 20,
        leadTimeDays: options.leadTimeDays ?? 3,
        minimumQuantity: options.minimum ?? 1,
        publish: true,
      })
      .expect(201);

    return offer.body.id as string;
  }

  async function placeOrder(offerId: string, quantity = 1) {
    return request(http)
      .post('/v1/orders')
      .set('authorization', `Bearer ${buyer(buyerOrg)}`)
      .set('idempotency-key', apiKey('api-order'))
      .send({ lines: [{ offerId, offerVersion: 1, quantity }] })
      .expect(201);
  }

  // -------------------------------------------------------------------------
  // Placement
  // -------------------------------------------------------------------------

  describe('POST /v1/orders', () => {
    /** Rows and stock affected by a placement, scoped to the two parties. */
    async function effects(key: string, offerIds: string[]) {
      return runUnscoped(
        'the suite checks buyer records and seller stock after placement',
        async () => ({
          orders: await harness.prisma.client.order.count({
            where: { organizationId: buyerOrg, idempotencyKey: key },
          }),
          lines: await harness.prisma.client.orderLine.findMany({
            where: { organizationId: buyerOrg, offerId: { in: offerIds } },
            select: {
              orderId: true,
              offerId: true,
              offerVersion: true,
              quantity: true,
              unitPriceMinor: true,
              lineTotalMinor: true,
              currency: true,
            },
          }),
          claims: await harness.prisma.client.idempotencyKey.findMany({
            where: { organizationId: buyerOrg, endpoint: 'POST /v1/orders', key },
            select: { state: true, responseStatus: true },
          }),
          available: (
            await harness.prisma.client.offer.findMany({
              where: { organizationId: supplierOrg, id: { in: offerIds } },
              select: { id: true, availableQuantity: true },
              orderBy: { id: 'asc' },
            })
          ).map((offer) => [offer.id, offer.availableQuantity]),
          outbox: await harness.prisma.client.outboxMessage.count({
            where: { organizationId: buyerOrg, eventName: 'ORDER_CREATED' },
          }),
        }),
      );
    }

    it('places an order priced from the server-side offer', async () => {
      const offerId = await publishOffer({ price: '250000' });

      const response = await request(http)
        .post('/v1/orders')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-place'))
        .send({ lines: [{ offerId, offerVersion: 1, quantity: 2 }] })
        .expect(201);

      expect(response.body.status).toBe('PENDING');
      expect(response.body.totalAmountMinor).toBe('500000');
      expect(harness.upstreams.capabilityChecks).toEqual([buyerOrg]);
      expect(harness.upstreams.eligibilityChecks).toEqual([supplierOrg]);
      expect(response.body.buyerOrganizationId).toBe(buyerOrg);
      expect(response.body.supplierOrganizationId).toBe(supplierOrg);
      // ADR-041: the check did not run, so this is not `false`.
      expect(response.body.supplierQualification).toBe('UNAVAILABLE');
    });

    it('refuses a body naming its own price with 400', async () => {
      const offerId = await publishOffer();
      const key = apiKey('api-price');
      const before = await effects(key, [offerId]);

      const response = await request(http)
        .post('/v1/orders')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', key)
        .send({ lines: [{ offerId, offerVersion: 1, quantity: 1, unitPriceMinor: '1' }] })
        .expect(400);

      expect(response.body.code).toBe('VALIDATION_FAILED');
      expect(await effects(key, [offerId])).toEqual(before);
      expect(harness.upstreams.capabilityChecks).toEqual([]);
      expect(harness.upstreams.eligibilityChecks).toEqual([]);
    });

    it('refuses a non-empty note with 400 and places nothing, rather than dropping it (Q-110)', async () => {
      // An order has nowhere to keep a note. Accepted, the buyer's text was
      // silently dropped; refused, the buyer learns it was not sent.
      const offerId = await publishOffer();
      const key = apiKey('api-note');

      const response = await request(http)
        .post('/v1/orders')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', key)
        .send({
          lines: [{ offerId, offerVersion: 1, quantity: 1 }],
          note: 'please deliver before noon',
        })
        .expect(400);

      expect(response.body.code).toBe('VALIDATION_FAILED');
      expect(response.body.details).toEqual([
        expect.objectContaining({ message: ORDER_NOTE_NOT_STORED }),
      ]);
      expect(JSON.stringify(response.body)).not.toContain('noon');
      const placed = await runUnscoped('the suite counts orders under the refused key', () =>
        harness.prisma.client.order.count({
          where: { organizationId: buyerOrg, idempotencyKey: key },
        }),
      );
      expect(placed).toBe(0);

      // An empty note has nothing to drop, and is accepted as before.
      await request(http)
        .post('/v1/orders')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-note-empty'))
        .send({ lines: [{ offerId, offerVersion: 1, quantity: 1 }], note: '' })
        .expect(201);
    });

    it('refuses a request with no Idempotency-Key with 400', async () => {
      const offerId = await publishOffer();

      const response = await request(http)
        .post('/v1/orders')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .send({ lines: [{ offerId, offerVersion: 1, quantity: 1 }] })
        .expect(400);

      expect(response.body.code).toBe('VALIDATION_FAILED');
    });

    it('refuses a key shorter than the minimum with 400', async () => {
      const offerId = await publishOffer();

      await request(http)
        .post('/v1/orders')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', 'short')
        .send({ lines: [{ offerId, offerVersion: 1, quantity: 1 }] })
        .expect(400);
    });

    it('refuses an unauthenticated request with 401', async () => {
      const offerId = await publishOffer();

      await request(http)
        .post('/v1/orders')
        .set('idempotency-key', apiKey('api-anon'))
        .send({ lines: [{ offerId, offerVersion: 1, quantity: 1 }] })
        .expect(401);
    });

    it('refuses a role that cannot commit the organization with 403', async () => {
      const offerId = await publishOffer();

      await request(http)
        .post('/v1/orders')
        .set('authorization', `Bearer ${supplier(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-wrongrole'))
        .send({ lines: [{ offerId, offerVersion: 1, quantity: 1 }] })
        .expect(403);
    });

    it('refuses the oversight role with 403', async () => {
      const offerId = await publishOffer();

      await request(http)
        .post('/v1/orders')
        .set('authorization', `Bearer ${auditor(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-auditor'))
        .send({ lines: [{ offerId, offerVersion: 1, quantity: 1 }] })
        .expect(403);
    });

    it('reports 404 for an offer that is not published', async () => {
      await request(http)
        .post('/v1/orders')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-missing'))
        .send({ lines: [{ offerId: 'OFR_DOES_NOT_EXIST', offerVersion: 1, quantity: 1 }] })
        .expect(404);
    });

    it('refuses more than the offer has with 422', async () => {
      const offerId = await publishOffer({ quantity: 2 });

      const response = await request(http)
        .post('/v1/orders')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-toomany'))
        .send({ lines: [{ offerId, offerVersion: 1, quantity: 9 }] })
        .expect(422);

      expect(response.body.code).toBe('BUSINESS_RULE_VIOLATION');
    });

    describe('a derived total past the largest storable amount (marketplace audit F4)', () => {
      const MAX = '9223372036854775807';

      /**
       * Every line the application could write: the filter's logger and the streams. `text()`
       * answers from a snapshot once `restore()` has run — a restored spy has no history.
       */
      function captureLogs(): { text: () => string; restore: () => void } {
        const logger = harness.app.get<Record<string, unknown>>(EXCEPTION_FILTER_LOGGER);
        const record = recordCalls([
          ...['fatal', 'error', 'warn', 'info', 'debug', 'trace']
            .filter((level) => typeof logger[level] === 'function')
            .map((level) => jest.spyOn(logger as Record<string, () => void>, level)),
          jest.spyOn(process.stdout, 'write'),
          jest.spyOn(process.stderr, 'write'),
        ]);
        return {
          text: () => inspect(record.calls(), { depth: null, maxStringLength: null }),
          restore: () => record.restore(),
        };
      }

      /**
       * Runs `act` with the application's writers and the saga start observed. What was observed
       * is read from snapshots taken before the spies are restored: a restored spy has an empty
       * history, and every "nothing was written / started" assertion would pass on it.
       */
      async function observing<T>(act: () => Promise<T>) {
        const saga = harness.app.get(OrderSagaClient);
        const starts = recordCalls([jest.spyOn(saga, 'start')]);
        const logs = captureLogs();
        let result: T;
        try {
          result = await act();
        } finally {
          logs.restore();
          starts.restore();
        }
        return { result, logs, sagaStarts: starts.calls() };
      }

      async function refusedPlacement(
        lines: { offerId: string; offerVersion: number; quantity: number }[],
      ) {
        const key = apiKey('api-amount-bound');
        const offerIds = lines.map((line) => line.offerId);
        const before = await effects(key, offerIds);
        const {
          result: response,
          logs,
          sagaStarts,
        } = await observing(() =>
          request(http)
            .post('/v1/orders')
            .set('authorization', `Bearer ${buyer(buyerOrg)}`)
            .set('idempotency-key', key)
            .send({ lines }),
        );
        return { response, before, after: await effects(key, offerIds), logs, sagaStarts, key };
      }

      /**
       * Positive control for `observing`: what it reads back after the restore is what happened
       * while it was active. A helper that lost its history (restore before read) or never
       * installed its spies fails here, so the "nothing logged / started" assertions below
       * cannot pass on an empty record.
       */
      it('the observation records a logged figure and a saga start, and still has them after the restore', async () => {
        const figure = '9223372036854775807';
        const logger =
          harness.app.get<Record<string, (message: string) => void>>(EXCEPTION_FILTER_LOGGER);
        const level = (['error', 'warn', 'info'] as const).find(
          (name) => typeof logger[name] === 'function',
        )!;
        const { logs, sagaStarts } = await observing(async () => {
          logger[level](`forbidden figure ${figure}`);
          // Whatever `start` then does is beside the point: the spy sees the call.
          await harness.app
            .get(OrderSagaClient)
            .start('ORD_POSITIVE_CONTROL')
            .catch(() => undefined);
        });
        expect(logs.text()).toContain(figure);
        expect(() => expectNotDisclosed(logs.text(), [figure])).toThrow();
        expect(sagaStarts).toEqual([['ORD_POSITIVE_CONTROL']]);
      });

      it('the observation of an act that does nothing is empty', async () => {
        const { logs, sagaStarts } = await observing(async () => undefined);
        expect(sagaStarts).toEqual([]);
        expect(() => expectNotDisclosed(logs.text(), ['9223372036854775807'])).not.toThrow();
      });

      it('places an order whose total is exactly the bound', async () => {
        const offerId = await publishOffer({ price: MAX, quantity: 2 });
        const response = await placeOrder(offerId, 1);
        expect(response.body.totalAmountMinor).toBe(MAX);
      });

      it('refuses the largest price times two with 422 and its closed reason, and changes nothing', async () => {
        const offerId = await publishOffer({ price: MAX, quantity: 2 });
        const { response, before, after, logs, sagaStarts } = await refusedPlacement([
          { offerId, offerVersion: 1, quantity: 2 },
        ]);

        expect(response.status).toBe(422);
        expect(response.body).toEqual({
          code: 'BUSINESS_RULE_VIOLATION',
          message: 'The order total exceeds the largest amount the platform can record',
          details: [
            {
              path: 'lines[0].quantity',
              code: 'ORDER_AMOUNT_EXCEEDS_LIMIT',
              message: 'The order total exceeds the largest amount the platform can record',
            },
          ],
          correlationId: expect.any(String),
          timestamp: expect.any(String),
          path: '/v1/orders',
        });
        // No figure — the price, the product of it or the overflow — in the
        // answer or in anything the application wrote while refusing.
        const figures = [MAX, (BigInt(MAX) * 2n).toString()];
        expectNotDisclosed(response.body, figures);
        expectNotDisclosed(logs.text(), figures);
        expect(after).toEqual(before);
        expect(after.orders).toBe(0);
        expect(sagaStarts).toEqual([]);
      });

      it('refuses two lines that are each storable but sum one past the bound, and changes nothing', async () => {
        const first = await publishOffer({ price: MAX, quantity: 1 });
        const second = await publishOffer({ price: '1', quantity: 1 });
        const { response, before, after, sagaStarts } = await refusedPlacement([
          { offerId: first, offerVersion: 1, quantity: 1 },
          { offerId: second, offerVersion: 1, quantity: 1 },
        ]);

        expect(response.status).toBe(422);
        expect(response.body.code).toBe('BUSINESS_RULE_VIOLATION');
        expect(response.body.details).toEqual([
          expect.objectContaining({ path: 'lines', code: 'ORDER_AMOUNT_EXCEEDS_LIMIT' }),
        ]);
        expect(after).toEqual(before);
        expect(after.available).toEqual(
          [
            [first, 1],
            [second, 1],
          ].sort(([a], [b]) => String(a).localeCompare(String(b))),
        );
        expect(sagaStarts).toEqual([]);
      });
    });

    it.each([
      ['simulated', 'suspended', 422, 'BUSINESS_RULE_VIOLATION'],
      ['simulated', 'wrong-tenant', 503, 'UPSTREAM_UNAVAILABLE'],
      ['simulated', 'unavailable', 503, 'UPSTREAM_UNAVAILABLE'],
      ['not-simulated', 'eligible', 503, 'UPSTREAM_UNAVAILABLE'],
      ['unavailable', 'eligible', 503, 'UPSTREAM_UNAVAILABLE'],
    ] as const)(
      'leaves no effects for economic=%s, supplier=%s',
      async (economic, supplierMode, status, code) => {
        const offerId = await publishOffer({ quantity: 10 });
        const key = apiKey('api-denied');
        const before = await effects(key, [offerId]);
        const { upstreams } = harness;
        upstreams.economic = economic;
        upstreams.supplier = supplierMode;
        const start = jest.spyOn(harness.app.get(OrderSagaClient), 'start');
        try {
          const response = await request(http)
            .post('/v1/orders')
            .set('authorization', `Bearer ${buyer(buyerOrg)}`)
            .set('idempotency-key', key)
            .send({ lines: [{ offerId, offerVersion: 1, quantity: 2 }] })
            .expect(status);
          expect(response.body.code).toBe(code);
          expectNotDisclosed(response.body, [OTHER_SUPPLIER, supplierOrg, '250000']);
          if (supplierMode === 'suspended') {
            expect(response.body.details).toEqual([
              expect.objectContaining({ path: 'lines', code: 'SUPPLIER_NOT_ELIGIBLE' }),
            ]);
          }
          expect(upstreams.capabilityChecks).toEqual([buyerOrg]);
          expect(upstreams.eligibilityChecks).toEqual(
            economic === 'simulated' ? [supplierOrg] : [],
          );
          expect(await effects(key, [offerId])).toEqual(before);
          expect(start).not.toHaveBeenCalled();
        } finally {
          start.mockRestore();
        }
      },
    );

    it.each(['service-only', 'mixed'])(
      'refuses a %s parts order without effects',
      async (basket) => {
        const offerIds = [await publishOffer({ kind: 'SERVICE' })];
        if (basket === 'mixed') offerIds.unshift(await publishOffer());
        const key = apiKey('parts-only');
        const before = await effects(key, offerIds);
        const start = jest.spyOn(harness.app.get(OrderSagaClient), 'start');
        try {
          const response = await request(http)
            .post('/v1/orders')
            .set('authorization', `Bearer ${buyer(buyerOrg)}`)
            .set('idempotency-key', key)
            .send({ lines: offerIds.map((offerId) => ({ offerId, offerVersion: 1, quantity: 1 })) })
            .expect(422);
          expect(response.body.code).toBe('BUSINESS_RULE_VIOLATION');
          expect(response.body.details).toEqual([
            expect.objectContaining({ path: 'lines', code: 'ORDER_REQUIRES_GOODS' }),
          ]);
          expectNotDisclosed(response.body, [
            ...offerIds,
            supplierOrg,
            '250000',
            'قطعه یدکی آزمایشی',
          ]);
          expect(harness.upstreams.eligibilityChecks).toEqual([]);
          expect(await effects(key, offerIds)).toEqual(before);
          expect(start).not.toHaveBeenCalled();
        } finally {
          start.mockRestore();
        }
      },
    );

    it('hides an archived product after display, refuses fresh orders and preserves replay', async () => {
      const offerId = await publishOffer({ quantity: 10 });
      const authorization = `Bearer ${buyer(buyerOrg)}`;
      const post = (key: string) =>
        request(http)
          .post('/v1/orders')
          .set('authorization', authorization)
          .set('idempotency-key', key)
          .send({ lines: [{ offerId, offerVersion: 1, quantity: 2 }] });
      const originalKey = apiKey('before-archive');
      const first = await post(originalKey).expect(201);
      const productId = first.body.lines[0].productId as string;
      const compare = () =>
        request(http).get(`/v1/products/${productId}/offers`).set('authorization', authorization);
      const displayed = await compare().expect(200);
      expect(displayed.body.items).toEqual([expect.objectContaining({ id: offerId, version: 1 })]);

      const archivedName = 'قطعه بایگانی شده';
      await runUnscoped('the fixture archives the supplier product after display', () =>
        harness.prisma.client.product.update({
          where: { id: productId, organizationId: supplierOrg },
          data: { status: 'ARCHIVED', name: archivedName },
        }),
      );
      await compare().expect(200, { items: [] });

      const freshKey = apiKey('after-archive');
      const before = await effects(freshKey, [offerId]);
      const start = jest.spyOn(harness.app.get(OrderSagaClient), 'start');
      try {
        const refused = await post(freshKey).expect(404);
        expect(refused.body.code).toBe('NOT_FOUND');
        expectNotDisclosed(refused.body, [supplierOrg, archivedName, '250000', '500000']);
        expect(start).not.toHaveBeenCalled();
        expect(await effects(freshKey, [offerId])).toEqual(before);
      } finally {
        start.mockRestore();
      }

      const replay = await post(originalKey).expect(201);
      expect(replay.body).toEqual(first.body);
      expect(await effects(freshKey, [offerId])).toEqual(before);
    });

    it('commits one priced reservation and replays only for the original buyer after standing changes', async () => {
      const offerId = await publishOffer({ price: '250000', quantity: 10 });
      const key = apiKey('api-replay');
      const post = (token: string) =>
        request(http)
          .post('/v1/orders')
          .set('authorization', `Bearer ${token}`)
          .set('idempotency-key', key)
          .send({ lines: [{ offerId, offerVersion: 1, quantity: 2 }] });
      const before = await effects(key, [offerId]);
      const first = await post(buyer(buyerOrg)).expect(201);
      const committed = await effects(key, [offerId]);
      expect(committed).toEqual({
        orders: 1,
        lines: [
          {
            orderId: first.body.id,
            offerId,
            offerVersion: 1,
            quantity: 2,
            unitPriceMinor: 250000n,
            lineTotalMinor: 500000n,
            currency: 'IRR',
          },
        ],
        claims: [{ state: 'COMPLETED', responseStatus: 201 }],
        available: [[offerId, 8]],
        outbox: before.outbox + 1,
      });

      harness.upstreams.economic = 'unavailable';
      harness.upstreams.supplier = 'suspended';
      const other = await post(actor(buyerOrg, ['PROCUREMENT_USER'], 'USR-OTHER-BUYER')).expect(
        409,
      );
      expect(other.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      const replay = await post(buyer(buyerOrg)).expect(201);
      expect(replay.body).toEqual(first.body);
      expect(harness.upstreams.capabilityChecks).toEqual([buyerOrg]);
      expect(harness.upstreams.eligibilityChecks).toEqual([supplierOrg]);
      expect(await effects(key, [offerId])).toEqual(committed);
    });

    describe('only at the offer version the buyer read (D-156)', () => {
      async function reprice(offerId: string, price: string) {
        const response = await request(http)
          .patch(`/v1/offers/${offerId}`)
          .set('idempotency-key', apiKey('reprice'))
          .set('authorization', `Bearer ${supplier(supplierOrg)}`)
          .send({
            ...(await sellerSnapshot(harness.prisma, supplierOrg, offerId)),
            unitPriceMinor: price,
          })
          .expect(200);
        return response.body.version as number;
      }

      const available = async (offerId: string) =>
        (
          await runUnscoped('the suite reads what the refusal left', () =>
            harness.prisma.client.offer.findUniqueOrThrow({
              where: { id: offerId, organizationId: supplierOrg },
            }),
          )
        ).availableQuantity;

      const ordersOf = () =>
        runUnscoped('the suite counts the buyer’s orders', () =>
          harness.prisma.client.order.count({ where: { organizationId: buyerOrg } }),
        );

      it('refuses a line naming no version with 400, rather than pricing at "current"', async () => {
        const offerId = await publishOffer();
        const before = await ordersOf();
        const response = await request(http)
          .post('/v1/orders')
          .set('authorization', `Bearer ${buyer(buyerOrg)}`)
          .set('idempotency-key', apiKey('api-noversion'))
          .send({ lines: [{ offerId, quantity: 1 }] })
          .expect(400);
        expect(response.body.code).toBe('VALIDATION_FAILED');
        expect(await ordersOf()).toBe(before);
      });

      it('refuses a stale version with 409 OFFER_VERSION_CHANGED, then holds and receipts the accepted price once', async () => {
        const offerId = await publishOffer({ price: '250000', quantity: 5 });
        expect(await reprice(offerId, '987654')).toBe(2);
        const key = apiKey('api-stale');
        const before = await effects(key, [offerId]);

        const response = await request(http)
          .post('/v1/orders')
          .set('authorization', `Bearer ${buyer(buyerOrg)}`)
          .set('idempotency-key', key)
          .send({ lines: [{ offerId, offerVersion: 1, quantity: 1 }] })
          .expect(409);
        expect(response.body).toMatchObject({
          code: 'OPTIMISTIC_LOCK_FAILED',
          details: [{ path: 'lines[0].offerVersion', code: 'OFFER_VERSION_CHANGED' }],
        });
        // Fixed words only: neither price, nor the version the offer is at now.
        const said = 'The offer has changed since it was read; read it again before ordering';
        expect(response.body.message).toBe(said);
        expect(response.body.details).toEqual([
          { path: 'lines[0].offerVersion', code: 'OFFER_VERSION_CHANGED', message: said },
        ]);
        // Nothing else that could carry a figure: the route, the time, the correlation id.
        expect(Object.keys(response.body).sort()).toEqual([
          'code',
          'correlationId',
          'details',
          'message',
          'path',
          'timestamp',
        ]);
        expect(response.body.path).toBe('/v1/orders');
        expect(await effects(key, [offerId])).toEqual(before);
        expect(harness.upstreams.eligibilityChecks).toEqual([]);

        // A refusal keeps no answer under its key (the claim is released): the
        // same key at the version read again places the order, at that price.
        const fresh = await request(http)
          .post('/v1/orders')
          .set('authorization', `Bearer ${buyer(buyerOrg)}`)
          .set('idempotency-key', key)
          .send({ lines: [{ offerId, offerVersion: 2, quantity: 1 }] })
          .expect(201);
        expect(fresh.body.lines[0]).toMatchObject({ offerVersion: 2, unitPriceMinor: '987654' });
        const orderId = fresh.body.id as string;
        const accepted = {
          buyerOrganizationId: buyerOrg,
          supplierOrganizationId: supplierOrg,
          totalAmountMinor: '987654',
          currency: 'IRR',
        };
        expect(fresh.body).toMatchObject({ ...accepted, status: 'PENDING' });
        const transactionId = await holdAcceptedOrder(harness.app.get(OrderService), {
          ...accepted,
          orderId,
          totalAmountMinor: BigInt(accepted.totalAmountMinor),
        });

        const confirmed = await request(http)
          .post(`/v1/orders/${orderId}/confirm`)
          .set('authorization', `Bearer ${supplier(supplierOrg)}`)
          .set('idempotency-key', apiKey('api-repriced-confirm'))
          .send({})
          .expect(200);
        expect(confirmed.body).toMatchObject({ id: orderId, status: 'CONFIRMED' });
        const dispatched = await request(http)
          .post(`/v1/orders/${orderId}/fulfill`)
          .set('authorization', `Bearer ${supplier(supplierOrg)}`)
          .set('idempotency-key', apiKey('api-repriced-fulfill'))
          .send({ trackingReference: 'WB-REPRICED' })
          .expect(200);
        expect(dispatched.body).toMatchObject({
          id: orderId,
          status: 'AWAITING_RECEIPT_CONFIRMATION',
        });

        const receiptKey = apiKey('api-repriced-receipt');
        const receive = (token: string) =>
          request(http)
            .post(`/v1/orders/${orderId}/confirm-receipt`)
            .set('authorization', `Bearer ${token}`)
            .set('idempotency-key', receiptKey)
            .send({});
        const receipt = await receive(buyer(buyerOrg)).expect(200);
        expect(receipt.body).toMatchObject({
          ...accepted,
          id: orderId,
          status: 'RECEIPT_CONFIRMED',
          economicTransactionId: transactionId,
          economicSettlementId: null,
          receiptConfirmedAt: expect.any(String),
          completedAt: null,
        });
        // Knowing the buyer's key must not reveal their saved receipt to another tenant.
        await receive(supplier(supplierOrg)).expect(403);
        await receive(buyer(strangerOrg)).expect(404);
        const replay = await receive(buyer(buyerOrg)).expect(200);
        expect(replay.body).toEqual(receipt.body);
        expect(await available(offerId)).toBe(4);

        await runUnscoped(
          'verify the buyer’s order and its transactional outbox after retries',
          async () => {
            const stored = await harness.prisma.client.order.findUniqueOrThrow({
              where: { id: orderId, organizationId: buyerOrg },
              select: {
                status: true,
                holdSendClaims: true,
                economicTransactionId: true,
                economicSettlementId: true,
                receiptConfirmedAt: true,
                completedAt: true,
              },
            });
            expect(stored).toEqual({
              status: 'RECEIPT_CONFIRMED',
              holdSendClaims: 1,
              economicTransactionId: transactionId,
              economicSettlementId: null,
              receiptConfirmedAt: new Date(receipt.body.receiptConfirmedAt),
              completedAt: null,
            });
            const events = await harness.prisma.client.outboxMessage.findMany({
              where: { organizationId: buyerOrg, aggregateId: orderId },
              select: { eventName: true, payload: true },
            });
            // Keep duplicates visible and exclude settlement or completion.
            expect(events.map((event) => event.eventName).sort()).toEqual([
              'ORDER_CONFIRMED',
              'ORDER_CREATED',
              'ORDER_FULFILLED',
              'ORDER_FUNDS_HELD',
              'ORDER_RECEIPT_CONFIRMED',
            ]);
            expect(
              events.find((event) => event.eventName === 'ORDER_FUNDS_HELD')?.payload,
            ).toMatchObject({
              payload: { orderId, transactionId },
            });
            expect(
              events.find((event) => event.eventName === 'ORDER_RECEIPT_CONFIRMED')?.payload,
            ).toMatchObject({
              payload: { ...accepted, orderId, confirmedAt: receipt.body.receiptConfirmedAt },
            });
          },
        );
      });

      it('preserves both prices and committed replay but rejects a new order on stale delivery', async () => {
        const offerId = await publishOffer({ quantity: 10, leadTimeDays: 1 });
        const send = (key: string, offerVersion: number) =>
          request(http)
            .post('/v1/orders')
            .set('authorization', `Bearer ${buyer(buyerOrg)}`)
            .set('idempotency-key', key)
            .send({ lines: [{ offerId, offerVersion, quantity: 2 }] });
        const committedKey = apiKey('api-replay-delivery');
        const first = await send(committedKey, 1).expect(201);
        await request(http)
          .patch(`/v1/offers/${offerId}`)
          .set('idempotency-key', apiKey('delivery'))
          .set('authorization', `Bearer ${supplier(supplierOrg)}`)
          .send({
            ...(await sellerSnapshot(harness.prisma, supplierOrg, offerId)),
            leadTimeDays: 60,
          })
          .expect(200);
        const key = apiKey('api-fresh-delivery');
        const before = await effects(key, [offerId]);
        const stale = await send(key, 1).expect(409);
        expect(stale.body).toMatchObject({
          code: 'OPTIMISTIC_LOCK_FAILED',
          details: [{ path: 'lines[0].offerVersion', code: 'OFFER_VERSION_CHANGED' }],
        });
        const replay = await send(committedKey, 1).expect(201);
        expect(replay.body).toEqual(first.body);
        expect(await effects(key, [offerId])).toEqual(before);
        const fresh = await send(key, 2).expect(201);
        expect(fresh.body.lines[0]).toMatchObject({ offerVersion: 2, unitPriceMinor: '250000' });
        expect(await available(offerId)).toBe(6);
        const history = await runUnscoped(
          'check the supplier price snapshots for both orders',
          () =>
            harness.prisma.client.offerPriceHistory.findMany({
              where: { organizationId: supplierOrg, offerId },
              select: { version: true, unitPriceMinor: true, currency: true },
              orderBy: { version: 'asc' },
            }),
        );
        expect(history).toEqual([
          { version: 1, unitPriceMinor: 250000n, currency: 'IRR' },
          { version: 2, unitPriceMinor: 250000n, currency: 'IRR' },
        ]);
      });

      it('answers a stranger to an unpublished offer 404 whatever version it names', async () => {
        const offerId = await publishOffer();
        await request(http)
          .patch(`/v1/offers/${offerId}`)
          .set('idempotency-key', apiKey('withdraw'))
          .set('authorization', `Bearer ${supplier(supplierOrg)}`)
          .send({ status: 'WITHDRAWN' })
          .expect(200);
        for (const offerVersion of [1, 2]) {
          const response = await request(http)
            .post('/v1/orders')
            .set('authorization', `Bearer ${buyer(strangerOrg)}`)
            .set('idempotency-key', apiKey('api-hidden'))
            .send({ lines: [{ offerId, offerVersion, quantity: 1 }] })
            .expect(404);
          expect(JSON.stringify(response.body)).not.toContain('offerVersion');
        }
      });

      it('replays the original order after a reprice; the same key at the new version is 409 IDEMPOTENCY_KEY_REUSED', async () => {
        const offerId = await publishOffer({ price: '250000', quantity: 10 });
        const key = apiKey('api-replay-reprice');
        const body = { lines: [{ offerId, offerVersion: 1, quantity: 2 }] };
        const send = (payload: object) =>
          request(http)
            .post('/v1/orders')
            .set('authorization', `Bearer ${buyer(buyerOrg)}`)
            .set('idempotency-key', key)
            .send(payload);

        const first = await send(body).expect(201);
        expect(await reprice(offerId, '300000')).toBe(2);

        // The stored answer, not a re-execution: no stale-version refusal, no second order.
        const replay = await send(body).expect(201);
        expect(replay.body).toEqual(first.body);
        expect(await available(offerId)).toBe(8);

        const reused = await send({ lines: [{ offerId, offerVersion: 2, quantity: 2 }] }).expect(
          409,
        );
        expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
        expect(await available(offerId)).toBe(8);
      });
    });

    it('refuses the same key with a different body with 409', async () => {
      const first = await publishOffer();
      const second = await publishOffer();
      const key = apiKey('api-reuse');

      await request(http)
        .post('/v1/orders')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', key)
        .send({ lines: [{ offerId: first, offerVersion: 1, quantity: 1 }] })
        .expect(201);

      const conflict = await request(http)
        .post('/v1/orders')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', key)
        .send({ lines: [{ offerId: second, offerVersion: 1, quantity: 1 }] })
        .expect(409);

      expect(conflict.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });
  });

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  describe('GET /v1/orders', () => {
    it('shows an order to both its parties', async () => {
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      await request(http)
        .get(`/v1/orders/${order.body.id}`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);

      await request(http)
        .get(`/v1/orders/${order.body.id}`)
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .expect(200);
    });

    it('reports 404 to a third organization, revealing nothing', async () => {
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      const response = await request(http)
        .get(`/v1/orders/${order.body.id}`)
        .set('authorization', `Bearer ${buyer(strangerOrg)}`)
        .expect(404);

      // Neither party is named in the refusal.
      const serialised = JSON.stringify(response.body);
      expect(serialised).not.toContain(buyerOrg);
      expect(serialised).not.toContain(supplierOrg);
    });

    it('reports 404 for an order that does not exist', async () => {
      await request(http)
        .get('/v1/orders/ORD_NOT_A_REAL_ORDER')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(404);
    });

    it('lists the caller’s own orders on each side', async () => {
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      const asBuyer = await request(http)
        .get('/v1/orders?role=BUYER&limit=50')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);
      expect(asBuyer.body.items.map((o: { id: string }) => o.id)).toContain(order.body.id);

      const asSupplier = await request(http)
        .get('/v1/orders?role=SUPPLIER&limit=50')
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .expect(200);
      expect(asSupplier.body.items.map((o: { id: string }) => o.id)).toContain(order.body.id);

      const asStranger = await request(http)
        .get('/v1/orders?role=BUYER&limit=50')
        .set('authorization', `Bearer ${buyer(strangerOrg)}`)
        .expect(200);
      expect(asStranger.body.items.map((o: { id: string }) => o.id)).not.toContain(order.body.id);
    });

    it('filters by status', async () => {
      const response = await request(http)
        .get('/v1/orders?status=PENDING&limit=5')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);

      expect(response.body.items.every((o: { status: string }) => o.status === 'PENDING')).toBe(
        true,
      );
    });

    it('refuses an unknown status with 400', async () => {
      await request(http)
        .get('/v1/orders?status=NOT_A_STATUS')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(400);
    });

    it('refuses a page size beyond the cap with 400', async () => {
      await request(http)
        .get('/v1/orders?limit=5000')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(400);
    });

    it('returns a cursor when the page is full', async () => {
      // Two orders and a page of one, so the cursor branch is reached rather
      // than the "fewer results than asked for" one.
      const offerId = await publishOffer({ quantity: 10 });
      await placeOrder(offerId);
      await placeOrder(offerId);

      const page = await request(http)
        .get('/v1/orders?role=BUYER&limit=1')
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);

      expect(page.body.items).toHaveLength(1);
      expect(page.body.nextCursor).toBeTruthy();

      const next = await request(http)
        .get(`/v1/orders?role=BUYER&limit=1&cursor=${page.body.nextCursor}`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);

      expect(next.body.items[0]?.id).not.toBe(page.body.items[0]?.id);
    });

    it('refuses the oversight role with 403', async () => {
      await request(http)
        .get('/v1/orders')
        .set('authorization', `Bearer ${auditor(buyerOrg)}`)
        .expect(403);
    });
  });

  // -------------------------------------------------------------------------
  // The supplier's half
  // -------------------------------------------------------------------------

  describe('supplier commands', () => {
    it('confirms and fulfils, answering 200 rather than 201', async () => {
      // These change an existing order rather than creating anything, and the
      // status recorded for an idempotent replay is 200 — Nest's POST default
      // would make a retry answer differently from the original call.
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      await request(http)
        .post(`/v1/orders/${order.body.id}/confirm`)
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .set('idempotency-key', apiKey('api-confirm'))
        .send({})
        .expect(422); // PENDING → CONFIRMED is not a legal transition

      // Funds must be held first, which the saga does. Drive it directly.
      await runUnscoped('the suite advances the order the saga would', () =>
        harness.prisma.client.$executeRawUnsafe(
          `UPDATE "order" SET status='FUNDS_HELD', economic_transaction_id=$2 WHERE id=$1`,
          order.body.id,
          `TXN_APITEST_${order.body.id}`,
        ),
      );

      const confirmed = await request(http)
        .post(`/v1/orders/${order.body.id}/confirm`)
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .set('idempotency-key', apiKey('api-confirm-2'))
        .send({})
        .expect(200);
      expect(confirmed.body.status).toBe('CONFIRMED');

      const fulfilled = await request(http)
        .post(`/v1/orders/${order.body.id}/fulfill`)
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .set('idempotency-key', apiKey('api-fulfill'))
        .send({ trackingReference: 'WB-API-1' })
        .expect(200);
      expect(fulfilled.body.status).toBe('AWAITING_RECEIPT_CONFIRMATION');
    });

    it('refuses the buyer the supplier’s commands with 403', async () => {
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      await request(http)
        .post(`/v1/orders/${order.body.id}/fulfill`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-buyer-fulfill'))
        .send({})
        .expect(403);
    });

    it('reports 404 to a third organization attempting a supplier command', async () => {
      // The name always said 404; the assertion said 403, because commands
      // skipped the visibility check `get()` makes and went straight to
      // `assertSupplier`. A 403 here confirms the order exists to somebody
      // who is not a party to it — the leak the controller's 404 rule exists
      // to prevent. Commands now check visibility first.
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      await request(http)
        .post(`/v1/orders/${order.body.id}/confirm`)
        .set('authorization', `Bearer ${supplier(strangerOrg)}`)
        .set('idempotency-key', apiKey('api-stranger-confirm'))
        .send({})
        .expect(404);
    });

    it('refuses a tracking reference longer than the schema allows with 400', async () => {
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      await request(http)
        .post(`/v1/orders/${order.body.id}/fulfill`)
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .set('idempotency-key', apiKey('api-long-ref'))
        .send({ trackingReference: 'x'.repeat(200) })
        .expect(400);
    });
  });

  // -------------------------------------------------------------------------
  // The buyer's half
  // -------------------------------------------------------------------------

  describe('buyer commands', () => {
    /** An order the supplier has delivered, awaiting the buyer. */
    async function deliveredOrder() {
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      await runUnscoped('the suite advances the order the saga would', () =>
        harness.prisma.client.$executeRawUnsafe(
          `UPDATE "order" SET status='FUNDS_HELD', economic_transaction_id=$2 WHERE id=$1`,
          order.body.id,
          `TXN_APITEST_${order.body.id}`,
        ),
      );
      await request(http)
        .post(`/v1/orders/${order.body.id}/confirm`)
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .set('idempotency-key', apiKey('api-c'))
        .send({})
        .expect(200);
      await request(http)
        .post(`/v1/orders/${order.body.id}/fulfill`)
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .set('idempotency-key', apiKey('api-f'))
        .send({})
        .expect(200);

      return order.body.id as string;
    }

    it('confirms receipt, which only the buying organization may do', async () => {
      const orderId = await deliveredOrder();

      // The supplier would be confirming their own delivery.
      await request(http)
        .post(`/v1/orders/${orderId}/confirm-receipt`)
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .set('idempotency-key', apiKey('api-sup-receipt'))
        .send({})
        .expect(403);

      // A platform operator was not there to witness it.
      await request(http)
        .post(`/v1/orders/${orderId}/confirm-receipt`)
        .set('authorization', `Bearer ${platformAdmin()}`)
        .set('idempotency-key', apiKey('api-ops-receipt'))
        .send({})
        .expect(403);

      const confirmed = await request(http)
        .post(`/v1/orders/${orderId}/confirm-receipt`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-receipt'))
        .send({})
        .expect(200);

      expect(confirmed.body.status).toBe('RECEIPT_CONFIRMED');
      expect(confirmed.body.receiptConfirmedAt).toBeTruthy();
    });

    it('refuses a non-empty receipt note with 400 and confirms nothing, rather than dropping it (Q-110)', async () => {
      // Confirming receipt has nowhere to keep a note. Accepted, the buyer's
      // text was silently dropped; refused, the buyer learns it was not sent.
      const orderId = await deliveredOrder();

      const response = await request(http)
        .post(`/v1/orders/${orderId}/confirm-receipt`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-receipt-note'))
        .send({ note: 'arrived with a dented casing' })
        .expect(400);

      expect(response.body.code).toBe('VALIDATION_FAILED');
      expect(response.body.details).toEqual([
        expect.objectContaining({ message: RECEIPT_NOTE_NOT_STORED }),
      ]);
      expect(JSON.stringify(response.body)).not.toContain('dented');

      // The refusal released nothing: the order still awaits the buyer.
      const unchanged = await request(http)
        .get(`/v1/orders/${orderId}`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .expect(200);
      expect(unchanged.body.status).toBe('AWAITING_RECEIPT_CONFIRMATION');
      expect(unchanged.body.receiptConfirmedAt ?? null).toBeNull();

      // An empty note has nothing to drop, and is accepted as before.
      const confirmed = await request(http)
        .post(`/v1/orders/${orderId}/confirm-receipt`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-receipt-note-empty'))
        .send({ note: '' })
        .expect(200);
      expect(confirmed.body.status).toBe('RECEIPT_CONFIRMED');
    });

    it('raises a dispute and refuses a one-word reason with 400', async () => {
      const orderId = await deliveredOrder();

      await request(http)
        .post(`/v1/orders/${orderId}/disputes`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-short-reason'))
        .send({ reason: 'bad' })
        .expect(400);

      const disputed = await request(http)
        .post(`/v1/orders/${orderId}/disputes`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-dispute'))
        .send({ reason: 'the delivered part does not match the published offer' })
        .expect(200);

      expect(disputed.body.status).toBe('DISPUTED');
    });

    it('does not let the buyer walk out of their own dispute', async () => {
      // The transition table permits DISPUTED → RECEIPT_CONFIRMED because that
      // is how an operator resolves a dispute; the buyer's own command must not
      // travel the same edge.
      const orderId = await deliveredOrder();

      await request(http)
        .post(`/v1/orders/${orderId}/disputes`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-d2'))
        .send({ reason: 'the goods arrived damaged beyond use' })
        .expect(200);

      const escape = await request(http)
        .post(`/v1/orders/${orderId}/confirm-receipt`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-escape'))
        .send({})
        .expect(422);

      expect(escape.body.code).toBe('BUSINESS_RULE_VIOLATION');
    });

    it('cancels, reporting CANCELLING until the refund has happened', async () => {
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      const cancelled = await request(http)
        .post(`/v1/orders/${order.body.id}/cancel`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-cancel'))
        .send({ reason: 'no longer needed' })
        .expect(200);

      expect(cancelled.body.status).toBe('CANCELLING');
    });

    it('refuses a cancellation reason that is too short with 400', async () => {
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      await request(http)
        .post(`/v1/orders/${order.body.id}/cancel`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-short-cancel'))
        .send({ reason: 'x' })
        .expect(400);
    });
  });

  // -------------------------------------------------------------------------
  // Dispute resolution
  // -------------------------------------------------------------------------

  describe('POST /v1/orders/:id/disputes/resolve', () => {
    async function disputedOrder() {
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      await runUnscoped('the suite advances the order the saga would', () =>
        harness.prisma.client.$executeRawUnsafe(
          `UPDATE "order" SET status='FUNDS_HELD', economic_transaction_id=$2 WHERE id=$1`,
          order.body.id,
          `TXN_APITEST_${order.body.id}`,
        ),
      );
      const raised = await request(http)
        .post(`/v1/orders/${order.body.id}/disputes`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-raise'))
        .send({ reason: 'the supplier has not delivered anything at all' })
        .expect(200);
      // The view names the dispute the order now holds: what a decision names.
      expect(raised.body.openDisputeId).toMatch(/^DSP_[0-9A-HJKMNP-TV-Z]{26}$/);
      disputeOf.set(order.body.id as string, raised.body.openDisputeId as string);

      return order.body.id as string;
    }
    const disputeOf = new Map<string, string>();
    const naming = (orderId: string, body: Record<string, unknown>) => ({
      disputeId: disputeOf.get(orderId),
      ...body,
    });

    it('refuses either party with 403', async () => {
      const orderId = await disputedOrder();

      await request(http)
        .post(`/v1/orders/${orderId}/disputes/resolve`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-self-resolve'))
        .send(naming(orderId, { outcome: 'SETTLE', resolution: 'I decided in my own favour here' }))
        .expect(403);

      await request(http)
        .post(`/v1/orders/${orderId}/disputes/resolve`)
        .set('authorization', `Bearer ${supplier(supplierOrg)}`)
        .set('idempotency-key', apiKey('api-sup-resolve'))
        .send(
          naming(orderId, { outcome: 'SETTLE', resolution: 'the supplier decides for themselves' }),
        )
        .expect(403);
    });

    it('resolves in the supplier’s favour, returning the order to the settlement path', async () => {
      const orderId = await disputedOrder();

      const resolved = await request(http)
        .post(`/v1/orders/${orderId}/disputes/resolve`)
        .set('authorization', `Bearer ${platformAdmin()}`)
        .set('idempotency-key', apiKey('api-resolve-settle'))
        .send(
          naming(orderId, {
            outcome: 'SETTLE',
            resolution: 'the supplier evidenced correct delivery',
            responsibility: 'BUYER',
          }),
        )
        .expect(200);

      // Disputed from FUNDS_HELD, before any receipt: resumed there, and no
      // receipt is written on the buyer's behalf (D-083).
      expect(resolved.body).toMatchObject({
        status: 'FUNDS_HELD',
        receiptConfirmedAt: null,
        openDisputeId: null,
      });
    });

    it('refuses a decision about a dispute the order no longer holds with 409, deciding nothing', async () => {
      const orderId = await disputedOrder();
      const first = disputeOf.get(orderId)!;
      await request(http)
        .post(`/v1/orders/${orderId}/disputes/resolve`)
        .set('authorization', `Bearer ${platformAdmin()}`)
        .set('idempotency-key', apiKey('api-resolve-a'))
        .send(
          naming(orderId, {
            outcome: 'SETTLE',
            resolution: 'decided A in the supplier’s favour',
            responsibility: 'BUYER',
          }),
        )
        .expect(200);
      const again = await request(http)
        .post(`/v1/orders/${orderId}/disputes`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-raise-b'))
        .send({ reason: 'still nothing has been delivered to us' })
        .expect(200);
      const second = again.body.openDisputeId as string;
      expect(second).not.toBe(first);

      // A form still open on A: refused, and B stands as it was.
      const stale = await request(http)
        .post(`/v1/orders/${orderId}/disputes/resolve`)
        .set('authorization', `Bearer ${platformAdmin()}`)
        .set('idempotency-key', apiKey('api-resolve-stale'))
        .send({
          disputeId: first,
          outcome: 'REFUND',
          resolution: 'a refund decided on the stale form',
          responsibility: 'SUPPLIER',
        })
        .expect(409);
      expect(stale.body).toMatchObject({
        code: 'CONFLICT',
        details: [{ path: 'disputeId', code: 'DISPUTE_DECISION_STALE' }],
      });
      expectNotDisclosed(stale.body, [first, second]);
      const now = await request(http)
        .get(`/v1/orders/${orderId}`)
        .set('authorization', `Bearer ${platformAdmin()}`)
        .expect(200);
      expect(now.body).toMatchObject({ status: 'DISPUTED', openDisputeId: second });
    });

    it('resolves in the buyer’s favour, moving the order to compensation', async () => {
      const orderId = await disputedOrder();

      const resolved = await request(http)
        .post(`/v1/orders/${orderId}/disputes/resolve`)
        .set('authorization', `Bearer ${platformAdmin()}`)
        .set('idempotency-key', apiKey('api-resolve-refund'))
        .send(
          naming(orderId, {
            outcome: 'REFUND',
            resolution: 'the goods were never delivered to the buyer',
            responsibility: 'SUPPLIER',
          }),
        )
        .expect(200);

      expect(resolved.body.status).toBe('CANCELLING');
      expect(resolved.body.cancellationReason).toContain('never delivered');
    });

    it('refuses an outcome the platform does not have with 400', async () => {
      const orderId = await disputedOrder();

      await request(http)
        .post(`/v1/orders/${orderId}/disputes/resolve`)
        .set('authorization', `Bearer ${platformAdmin()}`)
        .set('idempotency-key', apiKey('api-bad-outcome'))
        .send(
          naming(orderId, {
            outcome: 'SPLIT_THE_DIFFERENCE',
            resolution: 'a compromise nobody defined',
            responsibility: 'PLATFORM',
          }),
        )
        .expect(400);
    });

    it('refuses a responsibility outside the closed enum with 400', async () => {
      // ADR-052 § 4 rule 14: an invalid value is rejected, never coerced.
      const orderId = await disputedOrder();

      await request(http)
        .post(`/v1/orders/${orderId}/disputes/resolve`)
        .set('authorization', `Bearer ${platformAdmin()}`)
        .set('idempotency-key', apiKey('api-bad-responsibility'))
        .send(
          naming(orderId, {
            outcome: 'SETTLE',
            resolution: 'a resolution with an invalid attribution',
            responsibility: 'WEATHER',
          }),
        )
        .expect(400);
    });

    it('refuses a resolution with no responsibility at all, with 400', async () => {
      const orderId = await disputedOrder();

      await request(http)
        .post(`/v1/orders/${orderId}/disputes/resolve`)
        .set('authorization', `Bearer ${platformAdmin()}`)
        .set('idempotency-key', apiKey('api-missing-responsibility'))
        .send(
          naming(orderId, {
            outcome: 'SETTLE',
            resolution: 'a resolution missing its attribution',
          }),
        )
        .expect(400);
    });

    it('refuses a decision that names no dispute with 400', async () => {
      const orderId = await disputedOrder();

      const refused = await request(http)
        .post(`/v1/orders/${orderId}/disputes/resolve`)
        .set('authorization', `Bearer ${platformAdmin()}`)
        .set('idempotency-key', apiKey('api-unnamed'))
        .send({
          outcome: 'SETTLE',
          resolution: 'a decision about whichever dispute is open',
          responsibility: 'BUYER',
        })
        .expect(400);
      expect(refused.body.code).toBe('VALIDATION_FAILED');
    });

    it('refuses to resolve an order that has no dispute with 409 DISPUTE_DECISION_STALE', async () => {
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      await request(http)
        .post(`/v1/orders/${order.body.id}/disputes/resolve`)
        .set('authorization', `Bearer ${platformAdmin()}`)
        .set('idempotency-key', apiKey('api-nothing-to-resolve'))
        .send({
          disputeId: 'DSP_00000000000000000000000000',
          outcome: 'SETTLE',
          resolution: 'resolving something never disputed',
          responsibility: 'UNDETERMINED',
        })
        .expect(409)
        .expect((response) => {
          expect(response.body.details).toEqual([
            expect.objectContaining({ path: 'disputeId', code: 'DISPUTE_DECISION_STALE' }),
          ]);
        });
    });
  });

  // -------------------------------------------------------------------------
  // Reviews
  // -------------------------------------------------------------------------

  describe('POST /v1/orders/:id/reviews', () => {
    it('publishes the registered review OpenAPI contract', () => {
      const document = enrichOpenApiDocument(
        SwaggerModule.createDocument(harness.app, new DocumentBuilder().build()),
        { idempotencyTtlHours: testEnv().MARKETPLACE_IDEMPOTENCY_TTL_HOURS },
      );
      expect(document.paths['/v1/orders/{id}/reviews']).toMatchSnapshot();
    });

    it.each([0, 6, 2.5, '3', null])(
      'refuses invalid qualityRating %s at HTTP ingress',
      async (qualityRating) => {
        await request(http)
          .post('/v1/orders/ORD_BAD_QUALITY/reviews')
          .set('authorization', `Bearer ${buyer(buyerOrg)}`)
          .set('idempotency-key', apiKey('bad-quality'))
          .send({ rating: 4, qualityRating })
          .expect(400);
      },
    );

    it('refuses a review before the order completed with 422', async () => {
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      const response = await request(http)
        .post(`/v1/orders/${order.body.id}/reviews`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-early-review'))
        .send({ rating: 5 })
        .expect(422);

      expect(response.body.code).toBe('BUSINESS_RULE_VIOLATION');
    });

    it('refuses a rating outside one to five with 400', async () => {
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      await request(http)
        .post(`/v1/orders/${order.body.id}/reviews`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-bad-rating'))
        .send({ rating: 9 })
        .expect(400);
    });

    it('accepts one review on a completed order and refuses a second', async () => {
      const offerId = await publishOffer();
      const order = await placeOrder(offerId);

      // Drive the order to COMPLETED the way the saga would, satisfying every
      // CHECK the table carries.
      await runUnscoped('the suite completes the order the saga would', () =>
        harness.prisma.client.$executeRawUnsafe(
          `UPDATE "order"
             SET status='COMPLETED',
                 economic_transaction_id=$2,
                 economic_settlement_id=$3,
                 receipt_confirmed_at=now(),
                 receipt_confirmed_by='USR-APITEST',
                 completed_at=now()
           WHERE id=$1`,
          order.body.id,
          `TXN_APITEST_${order.body.id}`,
          `STL_APITEST_${order.body.id}`,
        ),
      );

      const reviewKey = apiKey('api-review');
      const reviewer = buyer(buyerOrg);
      const review = await request(http)
        .post(`/v1/orders/${order.body.id}/reviews`)
        .set('authorization', `Bearer ${reviewer}`)
        .set('idempotency-key', reviewKey)
        .send({ rating: 4, qualityRating: 2, comment: 'تحویل به‌موقع' })
        .expect(201);

      expect(review.body.rating).toBe(4);
      expect(review.body.receiptProof).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const replay = await request(http)
        .post(`/v1/orders/${order.body.id}/reviews`)
        .set('authorization', `Bearer ${reviewer}`)
        .set('idempotency-key', reviewKey)
        .send({ rating: 4, qualityRating: 2, comment: 'تحویل به‌موقع' })
        .expect(201);
      expect(replay.body).toEqual(review.body);
      await request(http)
        .post(`/v1/orders/${order.body.id}/reviews`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', reviewKey)
        .send({ rating: 4, qualityRating: 5, comment: 'تحویل به‌موقع' })
        .expect(409);

      const second = await request(http)
        .post(`/v1/orders/${order.body.id}/reviews`)
        .set('authorization', `Bearer ${buyer(buyerOrg)}`)
        .set('idempotency-key', apiKey('api-review-2'))
        .send({ rating: 1 });

      expect(second.status).toBeGreaterThanOrEqual(400);
    });
  });

  // -------------------------------------------------------------------------
  // Service-to-service
  // -------------------------------------------------------------------------

  describe('internal callers', () => {
    it('refuses a service token on a route with no @AllowService', async () => {
      // Nothing on this controller is open to services: an order is placed by
      // a person, and the saga reaches the domain in-process rather than over
      // HTTP.
      const token = await internalToken('economic-service', { organizationId: buyerOrg });

      await request(http).get('/v1/orders').set('x-internal-token', token).expect(403);
    });

    it('refuses a token minted for another service with 401', async () => {
      const token = await internalToken('economic-service', {
        organizationId: buyerOrg,
        targetService: 'notification-service',
      });

      await request(http).get('/v1/orders').set('x-internal-token', token).expect(401);
    });

    it('refuses an expired token with 401', async () => {
      const token = await internalToken('economic-service', {
        organizationId: buyerOrg,
        ttlSeconds: -120,
      });

      await request(http).get('/v1/orders').set('x-internal-token', token).expect(401);
    });

    it('refuses a malformed token with 401', async () => {
      await request(http).get('/v1/orders').set('x-internal-token', 'not-a-token').expect(401);
    });
  });
});
