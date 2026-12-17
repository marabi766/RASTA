import { fork } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import {
  getOrganizationId,
  InternalHttpClient,
  InternalTokenService,
  runWithContext,
  type RequestContext,
} from '@rasta/nest-common';
import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import * as vector from '../../../../packages/contracts/testing/order-review.json';
import { OrderController } from './order.controller';
import { reminderBinding } from './order-replay';
import { OrderRepository, type ReviewSnapshot } from './order.repository';
import {
  IdempotencyStore,
  hashRequestBody,
  targeted,
  type RecordResponse,
} from '../shared/idempotency';
import { OrderSupplierStanding } from './order-supplier-standing';
import {
  MAX_ORDER_LINE_QUANTITY,
  type FulfillOrderDto,
  type OrderView,
  type SubmitReviewDto,
} from './dto';
import { OrderService, toView } from './order.service';
import { MARKETPLACE_EVENTS, orderDisputedPayload, orderFulfilledPayload } from '../events/events';
import type { Fulfillment, Prisma } from '../generated/prisma';
import type { EconomicClient, TransactionView } from '../economic/economic.client';
import { createActivities } from '../temporal/activities';
import type { OrderSagaClient } from '../temporal/saga.client';
import type { PrismaService } from '../prisma/prisma.service';
import type { MarketplaceEnv } from '../config/env';

/**
 * A claim-side statement runs in a short transaction of its own, its lock
 * wait bounded (#196): the fake hands that transaction the same delegate.
 */
function withTransaction(idempotencyKey: unknown): PrismaService {
  const tx = { idempotencyKey, $queryRaw: jest.fn().mockResolvedValue([]) };
  return {
    client: {
      idempotencyKey,
      $transaction: jest.fn((fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    },
  } as unknown as PrismaService;
}

/**
 * A replayed command must never reach an order it did not run on.
 *
 * The defect this file pins: every targeted order command stored its
 * `Idempotency-Key` under the route **template** and hashed the body alone,
 * then signalled the saga for whatever id the URL named — whether or not the
 * command had run. A buyer who confirmed receipt on its own order X with key K
 * could send K and the same body to `/orders/Y/confirm-receipt`. The store saw
 * a replay, returned X's response and ran nothing against Y — no party check,
 * no transition check — and the controller still told Y's saga
 * `receiptConfirmed`. Y could be any tenant's order. With `cancel`, the saga's
 * compensation then refunded Y's money while Y's order row never moved.
 *
 * What is real here: the controller, and the whole of {@link IdempotencyStore}
 * — the claim, the canonical hash, the replay and conflict decisions. What is
 * stubbed: the table under the store (an in-memory map keyed exactly like the
 * real unique index), the domain service, and the saga client, whose calls are
 * what these tests assert on.
 */

const BUYER_ORG = 'ORG-UNIT-BUYER';
const VICTIM_ORG = 'ORG-UNIT-VICTIM';
const OWN_ORDER = 'ORD_OWN';
const VICTIM_ORDER = 'ORD_VICTIM';

/** The idempotency table, keyed like `@@unique([organizationId, endpoint, key])`. */
function inMemoryKeyTable() {
  interface Row {
    key: string;
    organizationId: string;
    endpoint: string;
    requestHash: string;
    claimToken: string | null;
    state: 'IN_PROGRESS' | 'COMPLETED';
    expiresAt: Date;
    responseStatus?: number;
    responseBody?: unknown;
  }
  const rows = new Map<string, Row>();
  const id = (organizationId: string, endpoint: string, key: string) =>
    `${organizationId}|${endpoint}|${key}`;

  const idempotencyKey = {
    create: async ({ data }: { data: Row }) => {
      const k = id(data.organizationId, data.endpoint, data.key);
      if (rows.has(k)) throw Object.assign(new Error('unique'), { code: 'P2002' });
      rows.set(k, { ...data });
      return data;
    },
    findUnique: async ({
      where,
    }: {
      where: {
        organizationId_endpoint_key: { organizationId: string; endpoint: string; key: string };
      };
    }) => {
      const w = where.organizationId_endpoint_key;
      return rows.get(id(w.organizationId, w.endpoint, w.key)) ?? null;
    },
    delete: async ({
      where,
    }: {
      where: {
        organizationId_endpoint_key: { organizationId: string; endpoint: string; key: string };
      };
    }) => {
      const w = where.organizationId_endpoint_key;
      rows.delete(id(w.organizationId, w.endpoint, w.key));
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        organizationId: string;
        endpoint: string;
        key: string;
        state: string;
        claimToken: string;
      };
      data: Partial<Row>;
    }) => {
      const row = rows.get(id(where.organizationId, where.endpoint, where.key));
      if (!row || row.state !== where.state || row.claimToken !== where.claimToken)
        return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
    deleteMany: async ({
      where,
    }: {
      where: { organizationId: string; endpoint: string; key: string; state: string };
    }) => {
      const k = id(where.organizationId, where.endpoint, where.key);
      const row = rows.get(k);
      if (row && row.state === where.state) rows.delete(k);
      return { count: row ? 1 : 0 };
    },
  };

  return { prisma: withTransaction(idempotencyKey), tx: { idempotencyKey }, rows };
}

/**
 * The domain service, reduced to the one fact these tests need: which order
 * each command actually ran against. A review answers with its own id, other
 * commands with the order. Each stores that answer through `record` —
 * its last argument — in its "transaction" `tx`, as the real one does.
 */
function recordingOrders(tx: unknown) {
  const ran: Array<{ command: string; id: string }> = [];
  const answer = (command: string) =>
    jest.fn(async (id: string, ...rest: unknown[]) => {
      ran.push({ command, id });
      const view =
        command === 'submitReview'
          ? { id: REVIEW_ID, rating: (rest[0] as { rating: number }).rating }
          : { id, status: `AFTER_${command}` };
      const record = rest[rest.length - 1] as RecordResponse<typeof view> | undefined;
      await record?.(tx as never, view);
      return view;
    });
  const orders = {
    confirm: answer('confirm'),
    fulfill: answer('fulfill'),
    confirmReceipt: answer('confirmReceipt'),
    raiseDispute: answer('raiseDispute'),
    resolveDispute: answer('resolveDispute'),
    cancel: answer('cancel'),
    submitReview: answer('submitReview'),
    // The replay guard (#253): lets every replay through unless a test says not.
    async replayCommand(
      id: string,
      command: string,
      _body: unknown,
      stored: unknown,
    ): Promise<unknown> {
      await this.assertReplayVisible(id, command);
      return stored;
    },
    replayReview: jest.fn(async (_id: string, _dto: unknown, stored: unknown) => stored),
    assertReplayVisible: jest.fn(async (_id: string, _command: string) => getOrganizationId()),
  };
  return { orders, ran };
}

function profile(...modules: string[]): string {
  return JSON.stringify({ provinceId: 'test', modules });
}

function setup() {
  const table = inMemoryKeyTable();
  const store = new IdempotencyStore(table.prisma, {
    MARKETPLACE_IDEMPOTENCY_TTL_HOURS: 24,
    MARKETPLACE_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 60,
  } as MarketplaceEnv);
  const { orders, ran } = recordingOrders(table.tx);
  const signal = jest.fn(async (..._args: unknown[]) => undefined);
  const saga = { signal, start: jest.fn(async () => undefined) } as unknown as OrderSagaClient;
  return {
    controller: new OrderController(orders as unknown as OrderService, saga, store, {
      RASTA_PROVINCE_PROFILE: profile('parts'),
    }),
    orders,
    ran,
    signal,
    table,
  };
}

/**
 * Runs `fn` as a caller acting for `organizationId`, as the guard would set it
 * — by default the organization's one user, or `userId` when a test needs two.
 */
function as<T>(
  organizationId: string,
  fn: () => Promise<T>,
  userId?: string,
  roles = ['PROCUREMENT_USER'],
  subject = vector.claims.sub,
): Promise<T> {
  const context = {
    requestId: `req-${organizationId}`,
    correlationId: `corr-${organizationId}`,
    organizationId,
    organizationIds: [organizationId],
    authType: 'USER',
    subject,
    roles,
    userId: userId ?? `USR-${organizationId}`,
    startedAt: 0,
  } as unknown as RequestContext;
  return runWithContext(context, fn);
}

/** Generated, not written down: a literal assigned to `KEY` reads as a secret to a scanner. */
const KEY = `replay-${randomBytes(8).toString('hex')}`;
const REVIEW_ID = 'REV_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const bearer = { authorization: `Bearer ${randomBytes(32).toString('hex')}` };

function reviewProof(id: string, dto: SubmitReviewDto): string {
  const message = JSON.stringify([
    'rasta:order-review:v2',
    vector.claims.sub,
    BUYER_ORG,
    OWN_ORDER,
    KEY,
    id,
    dto.rating,
    dto.qualityRating ?? null,
    dto.comment ?? null,
  ]);
  return createHmac('sha256', bearer.authorization.slice('Bearer '.length))
    .update(message)
    .digest('base64url');
}

/**
 * Each targeted command, with the body a caller sends and the signal its saga
 * receives. `confirm` has no body — its identity was always `{ id }`.
 */
const COMMANDS = [
  {
    name: 'confirm',
    call: (c: OrderController, id: string) => c.confirm(id, KEY),
    signal: 'orderConfirmed',
  },
  {
    name: 'fulfill',
    call: (c: OrderController, id: string) =>
      c.fulfill(id, { trackingReference: 'WAYBILL-1' }, KEY),
    signal: 'orderFulfilled',
  },
  {
    name: 'confirm-receipt',
    call: (c: OrderController, id: string) => c.confirmReceipt(id, {}, KEY),
    signal: 'receiptConfirmed',
  },
  {
    name: 'dispute',
    call: (c: OrderController, id: string) =>
      c.dispute(id, { reason: 'The delivered parts do not match the order.' }, KEY),
    signal: 'orderDisputed',
  },
  {
    name: 'resolve',
    call: (c: OrderController, id: string) =>
      c.resolveDispute(
        id,
        {
          disputeId: 'DSP_01JAAAAAAAAAAAAAAAAAAAAAAA',
          outcome: 'REFUND',
          resolution: 'The supplier agreed to take the parts back.',
          responsibility: 'SUPPLIER',
        },
        KEY,
      ),
    signal: 'disputeResolved',
  },
  {
    name: 'cancel',
    call: (c: OrderController, id: string) =>
      c.cancel(id, { reason: 'Ordered against the wrong asset by mistake.' }, KEY),
    signal: 'orderCancelled',
  },
] as const;

describe('OrderController — a replay never reaches an order it did not run on', () => {
  describe.each(COMMANDS)('$name', ({ call, signal: signalName }) => {
    it('refuses the same key on another order with 409 and signals nothing for it', async () => {
      const { controller, ran, signal } = setup();

      await as(BUYER_ORG, () => call(controller, OWN_ORDER));
      signal.mockClear();

      // Both orders pass the party check in this fixture.
      await expect(as(BUYER_ORG, () => call(controller, VICTIM_ORDER))).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_REUSED',
      });

      expect(signal).not.toHaveBeenCalled();
      expect(ran.map((r) => r.id)).not.toContain(VICTIM_ORDER);
    });

    it('replays the same order idempotently: one run, one signal, the stored response', async () => {
      const { controller, ran, signal } = setup();

      const first = await as(BUYER_ORG, () => call(controller, OWN_ORDER));
      const replay = await as(BUYER_ORG, () => call(controller, OWN_ORDER));

      expect(replay).toEqual(first);
      expect(ran).toHaveLength(1);
      // Signalled once, by the request that ran — not again by the replay,
      // which approved nothing.
      expect(signal).toHaveBeenCalledTimes(1);
      expect(signal.mock.calls[0]?.slice(0, 2)).toEqual([OWN_ORDER, signalName]);
    });

    it('refuses another user’s identical request in the same organization as a reused key (#253)', async () => {
      const { controller, ran, signal } = setup();

      const first = await as(BUYER_ORG, () => call(controller, OWN_ORDER), 'USR-A');
      signal.mockClear();

      const other = as(BUYER_ORG, () => call(controller, OWN_ORDER), 'USR-B');
      await expect(other).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      expect(await other.catch((error: unknown) => JSON.stringify(error))).not.toContain(
        JSON.stringify(first),
      );
      expect(ran).toHaveLength(1);
      expect(signal).not.toHaveBeenCalled();
    });

    it('answers the guard’s refusal to an original caller who lost the party, and signals nothing (#253)', async () => {
      const { controller, orders, ran, signal } = setup();
      await as(BUYER_ORG, () => call(controller, OWN_ORDER));
      signal.mockClear();

      const refusal = Object.assign(new Error('Only the buying organization may do this'), {
        code: 'FORBIDDEN',
      });
      orders.assertReplayVisible.mockResolvedValueOnce(BUYER_ORG).mockRejectedValueOnce(refusal);

      await expect(as(BUYER_ORG, () => call(controller, OWN_ORDER))).rejects.toBe(refusal);
      expect(orders.assertReplayVisible).toHaveBeenCalledWith(OWN_ORDER, expect.any(String));
      expect(ran).toHaveLength(1);
      expect(signal).not.toHaveBeenCalled();
    });

    it('signals nothing when the command itself is refused', async () => {
      const { controller, orders, signal } = setup();
      const refused = Object.assign(new Error('not a party to this order'), { code: 'NOT_FOUND' });
      // Every command refuses, as the party check does for a stranger.
      for (const fn of Object.values(orders))
        if (jest.isMockFunction(fn)) fn.mockRejectedValueOnce(refused);

      await expect(as(BUYER_ORG, () => call(controller, VICTIM_ORDER))).rejects.toBe(refused);
      expect(signal).not.toHaveBeenCalled();
    });
  });

  it('keys another tenant apart even when it reuses the same key on its own order', async () => {
    // Keys are per organization. The victim's own, unrelated use of the same
    // key string runs and signals its own order, and nothing the first caller
    // did is replayed to it.
    const { controller, ran, signal } = setup();

    await as(BUYER_ORG, () =>
      controller.cancel(OWN_ORDER, { reason: 'Ordered by mistake, sorry.' }, KEY),
    );
    await as(VICTIM_ORG, () =>
      controller.cancel(VICTIM_ORDER, { reason: 'Ordered by mistake, sorry.' }, KEY),
    );

    expect(ran).toEqual([
      { command: 'cancel', id: OWN_ORDER },
      { command: 'cancel', id: VICTIM_ORDER },
    ]);
    expect(signal.mock.calls.map(([id]) => id)).toEqual([OWN_ORDER, VICTIM_ORDER]);
  });

  it('refuses a review reusing a key on another order rather than replaying the first', async () => {
    const { controller, ran } = setup();
    const review = { rating: 5, comment: 'Delivered on time and as described.' };

    await as(BUYER_ORG, () => controller.review(OWN_ORDER, review, KEY, bearer));
    await expect(
      as(BUYER_ORG, () => controller.review(VICTIM_ORDER, review, KEY, bearer)),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(ran).toEqual([{ command: 'submitReview', id: OWN_ORDER }]);
  });
});

describe('review completion', () => {
  const { body, claims, order, key, id } = vector;

  it('rechecks the buyer and issues a new proof after refresh without another write', async () => {
    const { controller, orders, ran, table } = setup();
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const submit = (version: string, subject = claims.sub) =>
      as(
        claims.org_id,
        () =>
          controller.review(order, body, key, {
            authorization: 'Bearer fixture.' + payload + '.' + version,
          }),
        undefined,
        undefined,
        subject,
      );
    const result = { id, rating: body.rating };
    await expect(submit('first')).resolves.toEqual({ ...result, receiptProof: vector.first });
    const row = [...table.rows.values()][0]!;
    expect(row.responseBody).toEqual({ ...result, binding: vector.binding });
    row.responseBody = JSON.parse(JSON.stringify(row.responseBody)) as unknown;
    await expect(submit('refreshed')).resolves.toEqual({
      ...result,
      receiptProof: vector.refreshed,
    });
    expect(orders.assertReplayVisible).toHaveBeenCalledWith(order, 'review');
    await expect(submit('refreshed', 'other-subject')).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    const refusal = new Error('Forbidden');
    orders.assertReplayVisible.mockRejectedValueOnce(refusal);
    await expect(submit('refreshed')).rejects.toBe(refusal);
    row.responseBody = { ...result, binding: vector.legacyBinding };
    await expect(submit('refreshed')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(ran).toHaveLength(1);
  });

  it('requires a verified subject before claiming a key', async () => {
    const { controller, ran, table } = setup();
    await expect(
      as(
        BUYER_ORG,
        () => controller.review(OWN_ORDER, body, KEY, bearer),
        undefined,
        undefined,
        '',
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(ran).toHaveLength(0);
    expect(table.rows.size).toBe(0);
  });

  it('requires a bearer before claiming a key', async () => {
    const { controller, ran, table } = setup();
    await expect(
      as(BUYER_ORG, () => controller.review(OWN_ORDER, body, KEY)),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(ran).toHaveLength(0);
    expect(table.rows.size).toBe(0);
  });

  it('rejects a changed rating or caller on a claimed key', async () => {
    const { controller, ran } = setup();
    const submit = (rating: number, user?: string) =>
      as(BUYER_ORG, () => controller.review(OWN_ORDER, { ...body, rating }, KEY, bearer), user);
    await submit(body.rating);
    await expect(submit(5)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    await expect(submit(body.rating, 'USR_OTHER')).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(ran).toHaveLength(1);
  });

  it.each([
    ['buyer', 'ORG_OTHER', OWN_ORDER, KEY, body],
    ['order', BUYER_ORG, VICTIM_ORDER, KEY, body],
    ['key', BUYER_ORG, OWN_ORDER, KEY + '-other', body],
    ['comment', BUYER_ORG, OWN_ORDER, KEY, { ...body, comment: 'دیگر' }],
    ['quality', BUYER_ORG, OWN_ORDER, KEY, { ...body, qualityRating: 1 }],
    ['rating', BUYER_ORG, OWN_ORDER, KEY, { ...body, rating: 1 }],
  ] as const)(
    'never signs a completion from a different %s',
    async (_label, org, order, key, dto) => {
      const other = setup();
      await as(org, () => other.controller.review(order, dto, key, bearer));
      const { controller, table, ran } = setup();
      const submit = () => as(BUYER_ORG, () => controller.review(OWN_ORDER, body, KEY, bearer));
      await submit();
      [...table.rows.values()][0]!.responseBody = [...other.table.rows.values()][0]!.responseBody;
      await expect(submit()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(ran).toHaveLength(1);
    },
  );

  it.each([
    { id: '' },
    { id: 'REV_01ARZ3NDEKTSV4RRFFQ69G5FAX' },
    { binding: undefined },
    { rating: 5 },
  ])('refuses a malformed or unbound replay %j', async (change) => {
    const { controller, table, ran } = setup();
    const submit = () => as(BUYER_ORG, () => controller.review(OWN_ORDER, body, KEY, bearer));
    await submit();
    const row = [...table.rows.values()][0]!;
    row.responseBody = { ...(row.responseBody as object), ...change };
    await expect(submit()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(ran).toHaveLength(1);
  });
});

describe('targeted — the request identity of a command on one order', () => {
  const reason = { reason: 'Ordered against the wrong asset by mistake.' };

  it('tells two orders apart even when the body is identical', () => {
    expect(hashRequestBody(targeted(OWN_ORDER, reason))).not.toBe(
      hashRequestBody(targeted(VICTIM_ORDER, reason)),
    );
  });

  it('is still a retry for the same order and the same body', () => {
    expect(hashRequestBody(targeted(OWN_ORDER, reason))).toBe(
      hashRequestBody(targeted(OWN_ORDER, { ...reason })),
    );
  });

  it('with no body, is exactly `{ id }`, the shape confirm always hashed', () => {
    // The store hashes it together with the caller since #253.
    expect(hashRequestBody(targeted(OWN_ORDER))).toBe(hashRequestBody({ id: OWN_ORDER }));
  });
});

describe('POST /orders — supplier standing at placement', () => {
  const seller = 'ORG-SELLER';
  const instant = '2026-01-01T00:00:00.000Z';
  const approved = { organizationId: seller, eligible: true };
  const suspended = { ...approved, eligible: false };
  const rendered = { lines: [{ offerId: 'OFR_1', offerVersion: 1, quantity: 2 }] };

  function placement(offerVersion = 1, supplier?: { url: string; key: string }) {
    const table = inMemoryKeyTable();
    const env = {
      RASTA_PROVINCE_PROFILE: profile('parts', 'procurement', 'rfq'),
      MARKETPLACE_IDEMPOTENCY_TTL_HOURS: 24,
      MARKETPLACE_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 60,
      MARKETPLACE_RECEIPT_WINDOW_DAYS: 7,
      SUPPLIER_SERVICE_URL: supplier?.url ?? 'http://supplier.invalid/',
      MARKETPLACE_SUPPLIER_REQUEST_TIMEOUT_MS: supplier ? 2000 : 100,
    } as MarketplaceEnv;
    const tokens = new InternalTokenService(
      supplier?.key ?? randomBytes(48).toString('hex'),
      'rasta-internal',
      300,
    );
    const standing = new OrderSupplierStanding(env, tokens);
    const row = {
      id: OWN_ORDER,
      organizationId: BUYER_ORG,
      supplierOrganizationId: seller,
      status: 'PENDING',
      totalAmountMinor: 400n,
      correlationId: 'corr-placement',
      economicTransactionId: null,
      receiptConfirmedAt: null,
      receiptConfirmedBy: null,
      currency: 'IRR',
      createdAt: new Date(instant),
      disputes: [],
      fulfillments: [],
      review: null,
      idempotencyKey: KEY,
      placedBy: `USR-${BUYER_ORG}`,
      economicSettlementId: null,
      cancellationReason: null,
      failureReason: null,
      reminderCount: 0,
      lines: [
        {
          id: 'LINE_1',
          orderId: OWN_ORDER,
          organizationId: BUYER_ORG,
          offerId: 'OFR_1',
          productId: 'PRD_1',
          productName: 'واشر',
          quantity: 2,
          unitPriceMinor: 200n,
          lineTotalMinor: 400n,
          currency: 'IRR',
          offerVersion: 1,
        },
      ],
    };
    const tx = {
      ...table.tx,
      $executeRaw: jest.fn().mockResolvedValue(1),
      order: { create: jest.fn(), update: jest.fn(), findUnique: jest.fn().mockResolvedValue(row) },
      fulfillment: {
        create: jest.fn(({ data }: { data: Fulfillment }): Fulfillment | null => ({
          ...data,
          fulfilledAt: new Date(data.fulfilledAt),
        })),
      },
      review: {
        create: jest.fn(({ data }: { data: ReviewSnapshot }): ReviewSnapshot | null => ({
          ...data,
        })),
      },
      orderDispute: {
        create: jest.fn<unknown, [{ data: Prisma.OrderDisputeUncheckedCreateInput }]>(),
        findFirst: jest.fn(),
        update: jest.fn(),
      },
    };
    // A fresh placement must read back the generated identities, including
    // the parent and buyer on each line. Other commands use the fixture above.
    tx.order.create.mockImplementation(
      ({ data }: { data: { id: string; lines: { create: typeof row.lines } } }) => {
        const { lines, ...header } = data;
        Object.assign(row, {
          confirmedAt: null,
          fulfilledAt: null,
          completedAt: null,
          cancelledAt: null,
          cancellationCause: null,
          lastReminderAt: null,
          holdNotAfter: null,
          holdSendsClosedAt: null,
          sagaStartAttemptedAt: null,
          sagaStartDeliveredAt: null,
          sagaStartClaimToken: null,
          sagaStartClaimExpiresAt: null,
          linesSealed: false,
          createdAt: new Date(instant),
          ...header,
          lines: lines.create.map((line) => ({ ...line, orderId: data.id })),
        });
      },
    );
    const disputes = { findFirst: jest.fn() };
    const transaction = jest.fn((fn: (client: typeof tx) => Promise<unknown>) => fn(tx));
    const prisma = {
      client: { orderDispute: disputes, order: tx.order },
      transaction,
    } as unknown as PrismaService;
    const offer = {
      id: 'OFR_1',
      organization_id: seller,
      product_id: 'PRD_1',
      product_status: 'ACTIVE',
      product_kind: 'GOOD',
      product_name: 'واشر',
      unit_price_minor: 200n,
      currency: 'IRR',
      available_quantity: 3,
      minimum_quantity: 1,
      version: offerVersion,
      status: 'PUBLISHED',
      lead_time_days: 1,
    };
    const orderRepository = new OrderRepository(prisma);
    const repository = {
      lockOffers: jest.fn().mockResolvedValue([offer]),
      lockOrder: jest.fn().mockImplementation(() => ({ ...row })),
      recordHistory: jest.fn(),
      consumeAvailability: jest.fn(orderRepository.consumeAvailability.bind(orderRepository)),
      findForParty: jest.fn().mockResolvedValue(row),
      findForSaga: jest.fn().mockResolvedValue(row),
      findForReplay: jest.fn().mockResolvedValue(row),
      findForReviewReplay: orderRepository.findForReviewReplay.bind(orderRepository),
      countRemindersBefore: jest.fn(),
      findPlacement: jest.fn().mockResolvedValue(row),
      findOrderParties: jest.fn().mockResolvedValue(row),
    };
    const events = { enqueue: jest.fn() };
    const saga = { start: jest.fn(), signal: jest.fn() };
    const assertSimulated = jest.fn(async (_organizationId: string): Promise<void> => undefined);
    const orders = new OrderService(
      prisma,
      repository as never,
      events as never,
      env,
      { withinVersion: () => Promise.reject(new Error('unexpected hierarchy question')) },
      standing,
      { assertSimulated },
    );
    const store = new IdempotencyStore(table.prisma, env);
    const controller = new OrderController(orders, saga as unknown as OrderSagaClient, store, env);
    const request = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    const lines = [...rendered.lines];
    const place = (org = BUYER_ORG, userId?: string) =>
      as(org, () => controller.place({ lines }, KEY), userId);
    function expectNoEffects(): void {
      expect(tx.order.create).not.toHaveBeenCalled();
      expect(repository.consumeAvailability).not.toHaveBeenCalled();
      expect(events.enqueue).not.toHaveBeenCalled();
      expect(saga.start).not.toHaveBeenCalled();
      expect(table.rows.size).toBe(0);
    }
    return {
      place,
      row,
      disputes,
      transaction,
      tx,
      receipt: () => [...table.rows.values()].at(-1)!,
      controller,
      env,
      store,
      lines,
      offer,
      orders,
      request,
      repository,
      events,
      saga,
      expectNoEffects,
      assertSimulated,
      tokens,
      create: tx.order.create,
    };
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['missing', undefined],
    ['malformed', '{'],
    ['insurance only', profile('insurance')],
    ['grouped demands and RFQ only', profile('procurement', 'rfq')],
    ['duplicate parts', profile('parts', 'parts')],
    ['unknown module', profile('parts', 'unknown')],
    ['RFQ without procurement', profile('parts', 'rfq')],
    ['return shipments without inventory', profile('parts', 'return-shipments')],
  ])('denies direct placement before key lookup with %s', async (_label, raw) => {
    const h = placement();
    h.env.RASTA_PROVINCE_PROFILE = raw;
    const run = jest.spyOn(h.store, 'run');
    await expect(h.place()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(run).not.toHaveBeenCalled();
    expect(h.assertSimulated).not.toHaveBeenCalled();
    expect(h.request).not.toHaveBeenCalled();
    h.expectNoEffects();
  });

  async function expectInvalidSnapshot(h: ReturnType<typeof placement>): Promise<void> {
    await expect(as(BUYER_ORG, () => h.orders.get(OWN_ORDER))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(h.orders.describe(OWN_ORDER)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    const hold = holdActivity(h, OWN_ORDER, h.row.totalAmountMinor);
    await expect(hold.send()).rejects.toMatchObject({ type: 'INTERNAL_ERROR' });
    expect(hold.findSagaStep).not.toHaveBeenCalled();
    expect(hold.createObligation).not.toHaveBeenCalled();
    expect(hold.readObligation).not.toHaveBeenCalled();
    h.expectNoEffects();
  }

  it.each<[string, object, object]>([
    ['inflated header', { totalAmountMinor: 900n }, {}],
    ['inflated line and header', { totalAmountMinor: 900n }, { lineTotalMinor: 900n }],
    ['wrong parent', {}, { orderId: 'ORD_OTHER' }],
    ['wrong tenant', {}, { organizationId: VICTIM_ORG }],
    ['empty line ID', {}, { id: ' ' }],
    ['missing offer', {}, { offerId: '' }],
    ['missing product', {}, { productId: '' }],
    ['different currency', {}, { currency: 'USD' }],
    ['unsupported currency', { currency: 'USD' }, { currency: 'USD' }],
    ['fractional quantity', {}, { quantity: 0.5, unitPriceMinor: 200n }],
    ['string quantity', {}, { quantity: '2' }],
    ['negative quantity and price', {}, { quantity: -2, unitPriceMinor: -50n }],
    ['number price', {}, { unitPriceMinor: 50 }],
    ['string line total', {}, { lineTotalMinor: '100' }],
    [
      'oversized quantity',
      { totalAmountMinor: BigInt(MAX_ORDER_LINE_QUANTITY + 1) },
      {
        quantity: MAX_ORDER_LINE_QUANTITY + 1,
        unitPriceMinor: 1n,
        lineTotalMinor: BigInt(MAX_ORDER_LINE_QUANTITY + 1),
      },
    ],
    [
      'overflow',
      { totalAmountMinor: MAX_AMOUNT_MINOR * 2n },
      { unitPriceMinor: MAX_AMOUNT_MINOR, lineTotalMinor: MAX_AMOUNT_MINOR * 2n },
    ],
  ])('blocks %s before disclosure or a hold', async (_, header, line) => {
    const h = placement();
    Object.assign(h.row, { totalAmountMinor: 100n }, header);
    Object.assign(h.row.lines[0]!, { unitPriceMinor: 50n, lineTotalMinor: 100n }, line);
    await expectInvalidSnapshot(h);
  });

  it.each([
    ['duplicate line ID', { id: 'LINE_1' }],
    ['duplicate offer ID', { offerId: 'OFR_1' }],
    ['zero price', { unitPriceMinor: 0n, lineTotalMinor: 0n }],
    ['zero quantity', { quantity: 0, lineTotalMinor: 0n }],
    ['negative price', { unitPriceMinor: -1n, lineTotalMinor: -2n }],
    ['negative quantity', { quantity: -1, lineTotalMinor: -200n }],
  ] as const)('rejects a balanced order with %s', async (_, change) => {
    const h = placement();
    const second = { ...h.row.lines[0]!, id: 'LINE_2', offerId: 'OFR_2', ...change };
    h.row.lines.push(second);
    h.row.totalAmountMinor += second.lineTotalMinor;
    await expectInvalidSnapshot(h);
  });

  it('checks the fresh snapshot again after the saga bootstraps the tenant', async () => {
    const h = placement();
    h.repository.findForSaga.mockResolvedValueOnce(h.row).mockResolvedValueOnce({
      ...h.row,
      totalAmountMinor: 900n,
    });
    const hold = holdActivity(h, OWN_ORDER, 400n);
    await expect(hold.send()).rejects.toMatchObject({ type: 'INTERNAL_ERROR' });
    expect(hold.createObligation).not.toHaveBeenCalled();
    expect(hold.readObligation).not.toHaveBeenCalled();
    expect(hold.recordSagaStep).not.toHaveBeenCalled();
  });

  it('discloses and holds the exact multi-line amount once across redelivery', async () => {
    const h = placement();
    const price = 9_007_199_254_740_993n;
    h.row.lines.push({
      ...h.row.lines[0]!,
      id: 'LINE_2',
      offerId: 'OFR_2',
      quantity: 1,
      unitPriceMinor: price,
      lineTotalMinor: price,
    });
    const total = price + 400n;
    h.row.totalAmountMinor = total;
    h.row.correlationId = `corr-${BUYER_ORG}`;
    await expect(as(BUYER_ORG, () => h.orders.get(OWN_ORDER))).resolves.toMatchObject({
      totalAmountMinor: total.toString(),
    });
    await expectSingleHoldRequest(h, OWN_ORDER, total);
  });

  it('blocks a one-rial mismatch before reusing a recorded hold', async () => {
    const h = placement();
    // These adjacent totals would be equal after conversion to Number.
    const total = 2n ** 53n;
    Object.assign(h.row.lines[0]!, { unitPriceMinor: total / 2n, lineTotalMinor: total });
    h.row.totalAmountMinor = total;
    const hold = holdActivity(h, OWN_ORDER, total);
    const result = await hold.send();
    hold.findSagaStep.mockResolvedValue({ result });
    h.row.totalAmountMinor += 1n;
    await expect(hold.retry()).rejects.toMatchObject({ type: 'INTERNAL_ERROR' });
    expect(hold.findSagaStep).toHaveBeenCalledTimes(1);
    expect(hold.createObligation).toHaveBeenCalledTimes(1);
    expect(hold.readObligation).toHaveBeenCalledTimes(1);
    expect(hold.recordSagaStep).toHaveBeenCalledTimes(1);
  });

  it('refuses placement replay when a line now belongs to another buyer', async () => {
    const h = placement();
    h.request.mockResolvedValueOnce(Response.json(approved));
    await h.place();
    h.row.lines[0]!.organizationId = VICTIM_ORG;
    await expect(h.place()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.saga.start).toHaveBeenCalledTimes(1);
  });

  it('refuses a substituted order before the saga reads its financial details', async () => {
    const h = placement();
    h.repository.findForSaga.mockResolvedValueOnce({ id: 'ORD_OTHER' });
    await expect(h.orders.describe('ORD_REQUESTED')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    h.expectNoEffects();
  });

  it('checks parts before a committed replay and still enforces the order’s tenant boundary', async () => {
    const h = placement();
    h.request.mockResolvedValueOnce(Response.json(approved));
    const committed = await h.place();
    const run = jest.spyOn(h.store, 'run');
    h.env.RASTA_PROVINCE_PROFILE = profile('insurance');
    await expect(h.place()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(run).not.toHaveBeenCalled();
    expect(h.repository.findForParty).not.toHaveBeenCalled();
    expect(h.repository.findOrderParties).not.toHaveBeenCalled();
    expect(h.saga.start).toHaveBeenCalledTimes(1);

    h.env.RASTA_PROVINCE_PROFILE = profile('parts');
    const read = () => h.controller.get(committed.id);
    // Even if the repository returns the buyer’s row, a stranger must learn nothing.
    await expect(as(VICTIM_ORG, read)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const detail = await as(BUYER_ORG, read);
    expect(detail).toMatchObject({ id: committed.id });
    expect(detail).not.toHaveProperty('placementProof');
    await expect(h.place()).resolves.toEqual(committed);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.repository.consumeAvailability).toHaveBeenCalledTimes(1);
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.saga.start.mock.calls).toEqual([[committed.id], [committed.id]]);
  });

  it.each([
    { id: VICTIM_ORDER },
    { organizationId: VICTIM_ORG },
    { supplierOrganizationId: VICTIM_ORG },
    { placedBy: 'SENTINEL' },
    { createdBy: 'SENTINEL' },
    { idempotencyKey: 'SENTINEL' },
    { status: 'CONFIRMED' },
    { economicTransactionId: 'SENTINEL' },
    { economicSettlementId: 'SENTINEL' },
    { holdSendClaims: 1 },
    { reminderCount: 1 },
    { receiptConfirmedBy: 'SENTINEL' },
    { review: { id: 'SENTINEL' } },
    { disputes: [{ id: 'SENTINEL' }] },
    { promisedDeliveryAt: null },
    { createdAt: new Date(0) },
    { totalAmountMinor: 800n },
    { currency: 'USD' },
    { lines: [] },
  ])('rejects a fresh order mismatch %p before enqueue or receipt', async (patch) => {
    const h = placement();
    h.tx.order.findUnique.mockImplementationOnce(() => ({ ...h.row, ...patch }));
    await expectRejectedPlacement(h);
  });

  it.each([
    { id: 'SENTINEL' },
    { organizationId: VICTIM_ORG },
    { orderId: VICTIM_ORDER },
    { offerId: 'SENTINEL' },
    { productId: 'SENTINEL' },
    { productName: 'SENTINEL' },
    { offerVersion: 2 },
    { quantity: 1 },
    { unitPriceMinor: 400n },
    { lineTotalMinor: 800n },
    { currency: 'USD' },
  ])('rejects a fresh line mismatch %p before enqueue or receipt', async (patch) => {
    const h = placement();
    h.tx.order.findUnique.mockImplementationOnce(() => ({
      ...h.row,
      lines: [{ ...h.row.lines[0], ...patch }],
    }));
    await expectRejectedPlacement(h);
  });

  it('rejects a fresh order repriced consistently after the lock', async () => {
    const h = placement();
    h.tx.order.findUnique.mockImplementationOnce(() => ({
      ...h.row,
      totalAmountMinor: 800n,
      lines: [{ ...h.row.lines[0], unitPriceMinor: 400n, lineTotalMinor: 800n }],
    }));
    await expectRejectedPlacement(h);
  });

  async function expectRejectedPlacement(h: ReturnType<typeof placement>): Promise<void> {
    h.request.mockResolvedValueOnce(Response.json(approved));
    const result = h.place();
    await expect(result).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(
      await result.catch((error: unknown) => String(error) + JSON.stringify(error)),
    ).not.toContain('SENTINEL');
    expect(h.events.enqueue).not.toHaveBeenCalled();
    expect(h.receipt()).toBeUndefined();
    expect(h.saga.start).not.toHaveBeenCalled();
  }

  it.each([
    { fault: 'foreign supplier', owner: VICTIM_ORG, available: 3 },
    { fault: 'short stock', owner: seller, available: 1 },
  ])(
    'rolls back a second debit with $fault and permits one same-key retry',
    async ({ owner, available }) => {
      const h = placement();
      const second = { ...h.offer, id: 'OFR_2', product_id: 'PRD_2' };
      h.lines.push({ offerId: second.id, offerVersion: 1, quantity: 2 });
      h.repository.lockOffers.mockResolvedValue([h.offer, second]);
      const complete = jest.spyOn(h.tx.idempotencyKey, 'updateMany');

      // Simulate a discrepancy at the write boundary after both offers passed pricing.
      // Publish staged stock only when the actual placement callback resolves.
      let stock = [
        { id: h.offer.id, owner: seller, available: 3 },
        { id: second.id, owner, available },
      ];
      const before = structuredClone(stock);
      h.transaction.mockImplementation(async (run) => {
        const staged = structuredClone(stock);
        h.tx.$executeRaw.mockImplementation(
          async (
            _sql: TemplateStringsArray,
            debit: number,
            id: string,
            supplier: string,
            minimum: number,
          ) => {
            const offer = staged.find((item) => item.id === id && item.owner === supplier);
            if (!offer || offer.available < minimum) return 0;
            offer.available -= debit;
            return 1;
          },
        );
        const result = await run(h.tx);
        stock = staged;
        return result;
      });

      h.request.mockResolvedValueOnce(Response.json(approved));
      await expect(h.place()).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: 'Offer not found',
      });
      expect(h.tx.$executeRaw).toHaveBeenCalledTimes(2);
      expect(stock).toEqual(before);
      expect(h.events.enqueue).not.toHaveBeenCalled();
      expect(complete).not.toHaveBeenCalled();
      expect(h.receipt()).toBeUndefined();
      expect(h.saga.start).not.toHaveBeenCalled();

      stock[1] = { id: second.id, owner: seller, available: 2 };
      h.request.mockResolvedValueOnce(Response.json(approved));
      const placed = await h.place();
      await expect(h.place()).resolves.toStrictEqual(placed);
      expect(stock.map((offer) => offer.available)).toEqual([1, 0]);
      expect(h.tx.$executeRaw).toHaveBeenCalledTimes(4);
      expect(h.events.enqueue).toHaveBeenCalledTimes(1);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(h.receipt().state).toBe('COMPLETED');
    },
  );

  it('releases the key after a missing order or duplicate line and replays a genuine unordered read', async () => {
    const h = placement();
    h.lines.push({ offerId: 'OFR_2', offerVersion: 1, quantity: 1 });
    h.repository.lockOffers.mockResolvedValue([
      h.offer,
      { ...h.offer, id: 'OFR_2', product_id: 'PRD_2' },
    ]);
    h.tx.order.findUnique
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(() => ({ ...h.row, lines: [h.row.lines[0], h.row.lines[0]] }))
      .mockImplementationOnce(() => ({ ...h.row, lines: [...h.row.lines].reverse() }));
    await expectRejectedPlacement(h);
    await expectRejectedPlacement(h);
    h.request.mockResolvedValueOnce(Response.json(approved));
    const order = await h.place();
    expect(h.tx.order.findUnique).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: order.id, organizationId: BUYER_ORG },
      }),
    );
    expect(order.totalAmountMinor).toBe('600');
    await expect(h.place()).resolves.toStrictEqual(order);
    expect(h.create).toHaveBeenCalledTimes(3);
    expect(h.repository.consumeAvailability).toHaveBeenCalledTimes(3);
    expect(h.events.enqueue).toHaveBeenCalledTimes(1);
    expect(h.repository.findPlacement).toHaveBeenCalledTimes(1);
  });

  it('binds the placement and replay to the key without returning it or storing the proof', async () => {
    const h = placement();
    h.request.mockResolvedValueOnce(Response.json(approved));
    const first = await h.place();
    expect(first.placementProof).toBe(
      createHmac('sha256', KEY)
        .update(JSON.stringify(['POST /v1/orders', BUYER_ORG, first.id]))
        .digest('hex'),
    );
    expect(JSON.stringify(first)).not.toContain(KEY);
    expect(h.receipt().responseBody).not.toHaveProperty('placementProof');
    expect(h.receipt().responseBody).not.toHaveProperty('receiptProof');
    expect(h.receipt().responseBody).toMatchObject({
      binding: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    await expect(h.place()).resolves.toStrictEqual(first);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.repository.consumeAvailability).toHaveBeenCalledTimes(1);
  });

  it('blocks reviews before buyer or key lookup when parts are disabled', async () => {
    const h = placement();
    h.env.RASTA_PROVINCE_PROFILE = profile('procurement');
    const lookup = jest.spyOn(h.orders, 'assertReplayVisible');
    await expect(
      as(BUYER_ORG, () => h.controller.review(OWN_ORDER, { rating: 5 }, KEY, bearer)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(lookup).not.toHaveBeenCalled();
    h.expectNoEffects();
  });

  it('refuses direct placement without effects, allows retry and preserves committed replay', async () => {
    const h = placement();
    const refusal = new Error('simulation unavailable');
    h.assertSimulated.mockRejectedValueOnce(refusal);
    await expect(h.place()).rejects.toBe(refusal);
    expect(h.assertSimulated).toHaveBeenCalledWith(BUYER_ORG);
    h.expectNoEffects();
    expect(h.request).not.toHaveBeenCalled();

    h.request.mockResolvedValueOnce(Response.json(approved));
    const committed = await h.place();
    h.assertSimulated.mockRejectedValue(refusal);
    await expect(h.place()).resolves.toEqual(committed);
    expect(h.assertSimulated).toHaveBeenCalledTimes(2);
    expect(h.repository.consumeAvailability).toHaveBeenCalledTimes(1);
    // Re-drive the same REJECT_DUPLICATE workflow in case its first start was lost.
    expect(h.saga.start.mock.calls).toEqual([[committed.id], [committed.id]]);
  });

  it('refuses a suspension after rendering even when the offer version still matches', async () => {
    const h = placement();
    h.request.mockResolvedValueOnce(Response.json(suspended));
    await expect(h.place()).rejects.toMatchObject({
      code: 'BUSINESS_RULE_VIOLATION',
      details: [expect.objectContaining({ code: 'SUPPLIER_NOT_ELIGIBLE' })],
    });
    const [url, init] = h.request.mock.calls[0]!;
    expect(url).toBe('http://supplier.invalid/v1/suppliers/order-eligibility');
    const headers = new Headers(init?.headers);
    expect(headers.get('x-organization-id')).toBeNull();
    expect(headers.get('authorization')).toBeNull();
    const token = headers.get('x-internal-token')!;
    await expect(h.tokens.verify(token, 'supplier-service')).resolves.toMatchObject({
      callerService: 'marketplace-service',
      purpose: 'SERVICE',
      organizationId: seller,
    });
    h.expectNoEffects();
  });

  it.each(['service-only', 'mixed'])(
    'refuses a %s basket before any reservation',
    async (basket) => {
      const h = placement();
      h.request.mockResolvedValueOnce(Response.json(approved));
      if (basket === 'mixed') {
        const service = { ...h.offer, id: 'OFR_2', product_id: 'PRD_2', product_kind: 'SERVICE' };
        h.lines.push({ offerId: service.id, offerVersion: 1, quantity: 1 });
        h.repository.lockOffers.mockResolvedValueOnce([service, h.offer]);
      } else {
        h.offer.product_kind = 'SERVICE';
      }
      await expect(h.place()).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        details: [expect.objectContaining({ path: 'lines', code: 'ORDER_REQUIRES_GOODS' })],
      });
      expect(h.request).not.toHaveBeenCalled();
      h.expectNoEffects();
    },
  );

  it('refuses a product archived after display before supplier checks or any reservation', async () => {
    const h = placement();
    h.offer.product_status = 'ARCHIVED';
    await expect(h.place()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(h.request).not.toHaveBeenCalled();
    h.expectNoEffects();
  });

  it.each([
    { change: 'archival', patch: { product_status: 'ARCHIVED', product_name: 'واشر بایگانی شده' } },
    { change: 'a delivery change', patch: { version: 2, lead_time_days: 60 } },
  ])(
    'replays a committed order after $change without pricing or reserving again',
    async ({ patch }) => {
      const h = placement();
      h.request.mockResolvedValueOnce(Response.json(approved));
      const committed = await h.place();
      expect(h.create.mock.calls[0]?.[0].data.lines.create).toEqual([
        expect.objectContaining({ productName: 'واشر', lineTotalMinor: 400n }),
      ]);
      Object.assign(h.offer, patch);
      await expect(h.place()).resolves.toEqual(committed);
      expect(h.repository.lockOffers).toHaveBeenCalledTimes(1);
      expect(h.repository.consumeAvailability).toHaveBeenCalledTimes(1);
      expect(h.create).toHaveBeenCalledTimes(1);
      expect(h.events.enqueue).toHaveBeenCalledTimes(1);
      const { createdAt, promisedDeliveryAt } = h.events.enqueue.mock.calls[0]![1].payload;
      const tomorrow = new Date(createdAt);
      tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
      expect(promisedDeliveryAt).toBe(tomorrow.toISOString());
      expect(h.create.mock.calls[0]?.[0].data.promisedDeliveryAt).toEqual(tomorrow);
      expect(h.saga.start.mock.calls).toEqual([[committed.id], [committed.id]]);
    },
  );

  it('refuses a stale price before asking for eligibility or reserving stock', async () => {
    const h = placement(2);
    await expect(h.place()).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
    expect(h.request).not.toHaveBeenCalled();
    h.expectNoEffects();
  });

  it('rejects stale delivery on the locked row before eligibility, writes or reservations', async () => {
    const h = placement(2);
    h.offer.lead_time_days = 60;
    await expect(h.place()).rejects.toMatchObject({
      code: 'OPTIMISTIC_LOCK_FAILED',
      details: [
        expect.objectContaining({ path: 'lines[0].offerVersion', code: 'OFFER_VERSION_CHANGED' }),
      ],
    });
    expect(h.repository.lockOffers).toHaveBeenCalledTimes(1);
    expect(h.request).not.toHaveBeenCalled();
    h.expectNoEffects();
  });

  it.each([
    ['access denied', () => new Response(null, { status: 403 })],
    ['outage', () => new Response(null, { status: 503 })],
    ['invalid JSON', () => new Response('invalid')],
    ['missing decision', () => Response.json({ organizationId: seller })],
    ['non-boolean decision', () => Response.json({ ...approved, eligible: 'false' })],
    ['another seller', () => Response.json({ ...approved, organizationId: 'ORG-OTHER' })],
    ['private fields', () => Response.json({ ...approved, reason: 'private' })],
  ] as const)('leaves no effects on unresolved standing (%s)', async (_label, response) => {
    const h = placement();
    h.request.mockResolvedValueOnce(response());
    await expect(h.place()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    h.expectNoEffects();
  });

  it('bounds the read while the offer is locked', async () => {
    const h = placement();
    h.request.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        }),
    );
    await expect(h.place()).rejects.toMatchObject({ code: 'UPSTREAM_TIMEOUT' });
    h.expectNoEffects();
  });

  it.each([
    { responseStatus: 500 },
    { responseStatus: 200 },
    { responseStatus: null },
    { responseBody: null },
    { responseBody: { id: VICTIM_ORDER, private: 'SENTINEL' } },
  ])('refuses corrupt placement %p before startup', async (patch) => {
    const h = placement();
    h.request.mockResolvedValueOnce(Response.json(approved));
    await h.place();
    Object.assign(h.receipt(), patch);
    const replay = h.place();
    await expect(replay).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await replay.catch((err: unknown) => JSON.stringify(err))).not.toContain('SENTINEL');
    expect(h.saga.start.mock.calls).toEqual([[h.row.id]]);
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    { binding: undefined },
    { binding: '0'.repeat(64) },
    { id: VICTIM_ORDER },
    { buyerOrganizationId: VICTIM_ORG },
    { supplierOrganizationId: VICTIM_ORG },
    { status: 'CONFIRMED' },
    { totalAmountMinor: '401' },
    { lines: [] },
    { economicTransactionId: 'TX_FOREIGN' },
  ])('checks each placement field %p', async (patch) => {
    const h = placement();
    h.request.mockResolvedValueOnce(Response.json(approved));
    const first = await h.place();
    h.receipt().responseBody = { ...(h.receipt().responseBody as object), ...patch };
    await expect(h.place()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(h.saga.start.mock.calls).toEqual([[first.id]]);
  });

  it('projects only the original placement after the order advances', async () => {
    const h = placement();
    h.request.mockResolvedValueOnce(Response.json(approved));
    const first = await h.place();
    h.receipt().responseBody = {
      ...(h.receipt().responseBody as object),
      placementProof: 'stale',
      private: 'SENTINEL',
      lines: first.lines.map((line) => ({ ...line, private: 'SENTINEL' })),
    };
    Object.assign(h.row, {
      status: 'COMPLETED',
      economicTransactionId: 'TX_1',
      economicSettlementId: 'SET_1',
      confirmedAt: new Date(),
      completedAt: new Date(),
    });
    await expect(h.place()).resolves.toStrictEqual(first);
    expect(h.saga.start.mock.calls).toEqual([[first.id], [first.id]]);
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    { organizationId: VICTIM_ORG },
    { placedBy: 'USR_OTHER' },
    { idempotencyKey: 'another-key' },
  ])('checks the original placement binding %p', async (patch) => {
    const h = placement();
    h.request.mockResolvedValueOnce(Response.json(approved));
    await h.place();
    Object.assign(h.row, patch);
    await expect(h.place()).rejects.toMatchObject({
      code: patch.organizationId ? 'NOT_FOUND' : 'INTERNAL_ERROR',
    });
    expect(h.saga.start.mock.calls).toEqual([[h.row.id]]);
  });

  function expectCommandProof(
    first: OrderView & { commandProof?: string },
    stored: unknown,
    organization: string,
    path: string,
    terms: readonly (string | null)[],
  ): void {
    const { commandProof, ...snapshot } = first;
    expect(stored).toStrictEqual(snapshot);
    expect(commandProof).toBe(
      createHmac('sha256', KEY)
        .update(
          JSON.stringify([
            `POST /v1/orders/:id/${path}`,
            organization,
            'USER',
            `USR-${organization}`,
            null,
            OWN_ORDER,
            BUYER_ORG,
            seller,
            first.status,
            ...terms,
          ]),
        )
        .digest('hex'),
    );
  }

  it('reloads only the persisted tracking reference for the buyer after seller fulfilment', async () => {
    const h = placement();
    Object.assign(h.row, { status: 'FUNDS_HELD', economicTransactionId: 'TX_1' });
    h.tx.order.update.mockImplementation(({ data }: { data: { status: string } }) =>
      Object.assign(h.row, data),
    );
    const delivery = { trackingReference: 'WAYBILL-1', note: 'یادداشت خصوصی انبار' };
    const read = () => h.controller.get(OWN_ORDER);
    await as(seller, () => h.controller.confirm(OWN_ORDER, KEY), undefined, ['SUPPLIER']);
    await expect(as(BUYER_ORG, read)).resolves.not.toHaveProperty('trackingReference');
    await as(seller, () => h.controller.fulfill(OWN_ORDER, delivery, KEY + '-ship'), undefined, [
      'SUPPLIER',
    ]);
    expect(h.tx.fulfillment.create).toHaveBeenCalledTimes(1);
    const persisted = h.tx.fulfillment.create.mock.calls[0]![0].data;
    h.repository.findForParty.mockResolvedValue({ ...h.row, fulfillments: [persisted] });
    const detail = await as(BUYER_ORG, read);
    expect(detail).toMatchObject({
      status: 'AWAITING_RECEIPT_CONFIRMATION',
      trackingReference: delivery.trackingReference,
      receiptConfirmedAt: null,
    });
    expect(JSON.stringify(detail)).not.toContain(delivery.note);
    await expect(as(VICTIM_ORG, read)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it.each(['confirm', 'fulfill'] as const)(
    'replays %s with exactly its committed reminders and no duplicate effects',
    async (command) => {
      const h = placement();
      const fulfillment = command === 'fulfill';
      Object.assign(h.row, {
        status: fulfillment ? 'CONFIRMED' : 'FUNDS_HELD',
        confirmedAt: fulfillment ? new Date(instant) : null,
        economicTransactionId: 'TX_1',
        reminderCount: 1,
        lastReminderAt: new Date(instant),
      });
      h.tx.order.update.mockImplementation(({ data }: { data: { status: string } }) =>
        Object.assign(h.row, data),
      );
      const send = () =>
        as(
          seller,
          () =>
            fulfillment
              ? h.controller.fulfill(
                  OWN_ORDER,
                  { trackingReference: 'WAYBILL-1', note: 'تحویل به انبار' },
                  KEY,
                )
              : h.controller.confirm(OWN_ORDER, KEY),
          undefined,
          ['SUPPLIER'],
        );
      const first = await send();
      expectCommandProof(
        first,
        h.receipt().responseBody,
        seller,
        command,
        fulfillment ? ['WAYBILL-1', 'تحویل به انبار'] : [],
      );
      expect(first).toMatchObject({ reminderCount: 1, lastReminderAt: instant });
      await expect(send()).resolves.toStrictEqual(first);
      const later = new Date(
        Date.parse(first.fulfilledAt ?? first.confirmedAt!) + 86_400_000,
      ).toISOString();
      Object.assign(h.row, { reminderCount: 3, lastReminderAt: new Date(later) });
      await expect(send()).resolves.toStrictEqual(first);
      for (const patch of [
        { lastReminderAt: '2026-01-01T00:00:00.001Z' },
        { reminderCount: 0, lastReminderAt: null },
        { reminderCount: 2 },
        { reminderCount: 3, lastReminderAt: later },
      ]) {
        h.receipt().responseBody = { ...first, ...patch };
        await expect(send()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      }
      h.receipt().responseBody = first;
      await expect(send()).resolves.toStrictEqual(first);
      expect(h.repository.countRemindersBefore).not.toHaveBeenCalled();
      expect(h.repository.lockOrder).toHaveBeenCalledTimes(1);
      expect(h.tx.order.update).toHaveBeenCalledTimes(1);
      expect(h.tx.fulfillment.create).toHaveBeenCalledTimes(fulfillment ? 1 : 0);
      expect(h.repository.recordHistory).toHaveBeenCalledTimes(1);
      expect(h.events.enqueue).toHaveBeenCalledTimes(1);
      expect(h.saga.signal).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['confirm', 'fulfill'] as const)(
    'verifies legacy %s reminders only from the authorized order and its earlier phases',
    async (command) => {
      const h = placement();
      const count = jest.fn().mockResolvedValue(1);
      const repository = new OrderRepository({
        client: { orderStatusHistory: { count } },
      } as unknown as PrismaService);
      h.repository.countRemindersBefore.mockImplementation(
        repository.countRemindersBefore.bind(repository),
      );
      const fulfillment = command === 'fulfill';
      Object.assign(h.row, {
        status: fulfillment ? 'AWAITING_RECEIPT_CONFIRMATION' : 'CONFIRMED',
        confirmedAt: new Date(instant),
        fulfilledAt: fulfillment ? new Date(instant) : null,
        economicTransactionId: 'TX_1',
        reminderCount: 1,
        lastReminderAt: new Date(instant),
      });
      const replay = (body: unknown, buyer = BUYER_ORG) =>
        as(seller, () => h.orders.replayCommand(OWN_ORDER, command, {}, body, buyer), undefined, [
          'SUPPLIER',
        ]);
      const stored = await as(seller, async () => toView(h.row as never), undefined, ['SUPPLIER']);
      await expect(replay(stored, VICTIM_ORG)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(count).not.toHaveBeenCalled();
      await expect(replay(stored)).resolves.toStrictEqual(stored);
      expect(count).toHaveBeenCalledWith({
        where: {
          organizationId: BUYER_ORG,
          orderId: OWN_ORDER,
          kind: 'REMINDER',
          fromStatus: fulfillment ? { in: ['FUNDS_HELD', 'CONFIRMED'] } : 'FUNDS_HELD',
        },
      });
      const empty = { ...stored, reminderCount: 0, lastReminderAt: null };
      await expect(replay(empty)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      Object.assign(h.row, { reminderCount: 2, lastReminderAt: new Date('2026-01-03T00:00:00Z') });
      await expect(replay(stored)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      count.mockResolvedValue(0);
      await expect(replay(empty)).resolves.toStrictEqual(empty);
      await expect(replay(stored)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    },
  );

  it('binds confirmation to its seller, target and historical receipt without signalling twice', async () => {
    const h = placement();
    Object.assign(h.row, {
      status: 'CONFIRMED',
      confirmedAt: new Date(instant),
      economicTransactionId: 'TX_1',
    });
    const work = jest.spyOn(h.orders, 'confirm').mockImplementation(async (_id, record) => {
      const view = toView(h.row as never);
      await record?.(h.tx as never, view);
      return view;
    });
    const call = (roles = ['SUPPLIER']) =>
      as(seller, () => h.controller.confirm(OWN_ORDER, KEY), undefined, roles);
    const first = await call();
    Object.assign(h.row, {
      status: 'AWAITING_RECEIPT_CONFIRMATION',
      fulfilledAt: new Date(instant),
    });
    h.receipt().responseBody = { ...first, private: 'SENTINEL' };
    await expect(call()).resolves.toStrictEqual(first);
    await expect(call(['PROCUREMENT_USER'])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const patch of [
      { id: VICTIM_ORDER },
      { buyerOrganizationId: VICTIM_ORG },
      { status: 'RECEIPT_CONFIRMED' },
      { confirmedAt: null },
      { lines: first.lines.map((line) => ({ ...line, unitPriceMinor: '201' })) },
    ]) {
      h.receipt().responseBody = { ...first, ...patch };
      await expect(call()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    }
    expect(h.repository.findForReplay).toHaveBeenCalledWith(OWN_ORDER, BUYER_ORG);
    h.repository.findForReplay.mockResolvedValueOnce({ ...h.row, organizationId: VICTIM_ORG });
    h.receipt().responseBody = { ...first, buyerOrganizationId: VICTIM_ORG };
    await expect(call()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(h.saga.signal).toHaveBeenCalledTimes(1);
    expect(work).toHaveBeenCalledTimes(1);
  });

  const reviewSubstitutions = [
    ['review ID', { id: 'REV_OTHER' }],
    ['order ID', { orderId: 'ORD_OTHER' }],
    ['buyer', { organizationId: VICTIM_ORG }],
    ['supplier', { supplierOrganizationId: VICTIM_ORG }],
    ['actor', { submittedBy: 'USR_OTHER' }],
    ['rating', { rating: 1 }],
    ['quality rating', { qualityRating: 4 }],
    ['missing quality rating', { qualityRating: null }],
    ['comment', { comment: 'تغییر یافته' }],
    ['missing comment', { comment: null }],
  ] as const;

  it.each([
    ['locked order', 'lock'],
    ['missing insert result', null],
    ...reviewSubstitutions,
  ] as const)(
    'rejects a substituted %s before publication and allows a clean same-key retry',
    async (_label, change) => {
      const h = placement();
      h.row.status = 'COMPLETED';
      const dto = { rating: 5, qualityRating: 2, comment: 'تحویل به‌موقع' };
      const send = () => as(BUYER_ORG, () => h.controller.review(OWN_ORDER, dto, KEY, bearer));
      const complete = jest.spyOn(h.store, 'complete');
      if (change === 'lock') {
        h.repository.lockOrder.mockResolvedValueOnce({ ...h.row, id: 'ORD_OTHER' });
      } else {
        h.tx.review.create.mockImplementationOnce(({ data }) =>
          change === null ? null : Object.assign(data, change, { submittedAt: new Date(instant) }),
        );
      }

      await expect(send()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      await expect(h.transaction.mock.results[0].value).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(h.tx.review.create).toHaveBeenCalledTimes(change === 'lock' ? 0 : 1);
      expect(complete).not.toHaveBeenCalled();
      h.expectNoEffects();

      const { id, rating, receiptProof } = await send();
      expect(receiptProof).toBe(reviewProof(id, dto));
      expect(rating).toBe(dto.rating);
      expect(h.receipt().responseBody).toStrictEqual({
        id,
        rating,
        binding: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(complete).toHaveBeenCalledTimes(1);
      expect(h.events.enqueue).toHaveBeenCalledTimes(1);
      expect(h.events.enqueue).toHaveBeenCalledWith(h.tx, {
        eventName: 'REVIEW_SUBMITTED',
        aggregateId: id,
        organizationId: BUYER_ORG,
        payload: {
          reviewId: id,
          orderId: OWN_ORDER,
          buyerOrganizationId: BUYER_ORG,
          supplierOrganizationId: seller,
          rating,
          qualityRating: dto.qualityRating,
          submittedAt: expect.any(String),
        },
      });
    },
  );

  it.each([['missing review', null], ...reviewSubstitutions] as const)(
    'refuses a substituted %s on replay and signs only the original review',
    async (_label, change) => {
      const h = placement();
      h.row.status = 'COMPLETED';
      const dto = { rating: 5, qualityRating: 2, comment: 'تحویل به‌موقع' };
      const send = () => as(BUYER_ORG, () => h.controller.review(OWN_ORDER, dto, KEY, bearer));
      const first = await send();
      const original = h.tx.review.create.mock.calls[0][0].data;
      Object.assign(h.row, { review: change === null ? null : { ...original, ...change } });
      await expect(send()).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Stored response could not be verified',
      });

      Object.assign(h.row, { review: original });
      await expect(send()).resolves.toStrictEqual(first);
      expect(h.tx.review.create).toHaveBeenCalledTimes(1);
      expect(h.events.enqueue).toHaveBeenCalledTimes(1);
    },
  );

  it('binds fresh and replayed review receipts without storing the proof or repeating effects', async () => {
    const h = placement();
    h.row.status = 'COMPLETED';
    const rating = 4;
    const dto = { rating, comment: 'تحویل به‌موقع' };
    const send = (org = BUYER_ORG) =>
      as(org, () => h.controller.review(OWN_ORDER, dto, KEY, bearer));
    const first = await send();
    const { id } = first;
    expect(id).toMatch(/^REV_/);
    expect(first).toStrictEqual({
      id,
      rating,
      receiptProof: reviewProof(id, dto),
    });
    expect(h.receipt().responseBody).toStrictEqual({
      id,
      rating,
      binding: expect.stringMatching(/^[a-f0-9]{64}$/),
    });

    const originalReview = h.tx.review.create.mock.calls[0][0].data;
    Object.assign(h.row, { review: originalReview });
    await expect(send()).resolves.toStrictEqual(first);
    expect(h.tx.order.findUnique).toHaveBeenCalledWith({
      where: { id: OWN_ORDER, organizationId: BUYER_ORG },
      select: {
        id: true,
        organizationId: true,
        supplierOrganizationId: true,
        review: {
          select: {
            id: true,
            orderId: true,
            organizationId: true,
            supplierOrganizationId: true,
            submittedBy: true,
            rating: true,
            qualityRating: true,
            comment: true,
          },
        },
      },
    });
    await expect(send(VICTIM_ORG)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    h.tx.order.findUnique.mockResolvedValueOnce({ ...h.row, organizationId: VICTIM_ORG });
    await expect(send()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    Object.assign(h.row, { review: { ...originalReview, qualityRating: 3 } });
    await expect(send()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    Object.assign(h.row, { review: originalReview });
    h.receipt().responseBody = { ...(h.receipt().responseBody as object), id: 'REV_OTHER' };
    await expect(send()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(h.tx.review.create).toHaveBeenCalledTimes(1);
    expect(h.events.enqueue).toHaveBeenCalledTimes(1);
  });

  it('returns only the review recorded against this order and submitted rating', async () => {
    const h = placement();
    Object.assign(h.row, {
      review: {
        id: 'REV_1',
        orderId: OWN_ORDER,
        organizationId: BUYER_ORG,
        supplierOrganizationId: seller,
        submittedBy: `USR-${BUYER_ORG}`,
        rating: 5,
        qualityRating: null,
        comment: null,
      },
      status: 'COMPLETED',
    });
    const replay = (stored: unknown) =>
      as(BUYER_ORG, () => h.orders.replayReview(OWN_ORDER, { rating: 5 }, stored, BUYER_ORG));
    await expect(replay({ id: 'REV_1', rating: 5, private: 'SENTINEL' })).resolves.toStrictEqual({
      id: 'REV_1',
      rating: 5,
    });
    for (const stored of [{ id: 'REV_OTHER', rating: 5 }, { id: 'REV_1', rating: 4 }, null])
      await expect(replay(stored)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  type WaitingStage = 'FUNDS_HELD' | 'CONFIRMED' | 'AWAITING_RECEIPT_CONFIRMATION';

  function waitingOrder(status: WaitingStage) {
    const h = placement();
    Object.assign(h.row, {
      status,
      confirmedAt: status === 'FUNDS_HELD' ? null : new Date(instant),
      fulfilledAt: status === 'AWAITING_RECEIPT_CONFIRMATION' ? new Date(instant) : null,
      economicTransactionId: 'TX_1',
      reminderCount: 1,
      lastReminderAt: new Date(instant),
    });
    h.tx.order.update.mockImplementation(({ data }: { data: { status: string } }) =>
      Object.assign(h.row, data),
    );
    return h;
  }

  const delivery = { trackingReference: 'WAYBILL-1', note: 'تحویل به انبار' };

  it.each([
    [VICTIM_ORG, 'SUPPLIER', 'NOT_FOUND'],
    [BUYER_ORG, 'SUPPLIER', 'FORBIDDEN'],
    [seller, 'PROCUREMENT_USER', 'FORBIDDEN'],
  ] as const)('rejects delivery by %s with role %s', async (org, role, code) => {
    const h = waitingOrder('CONFIRMED');
    await expect(
      as(org, () => h.controller.fulfill(OWN_ORDER, delivery, KEY), undefined, [role]),
    ).rejects.toMatchObject({ code });
    expect(h.tx.fulfillment.create).not.toHaveBeenCalled();
    expect(h.saga.signal).not.toHaveBeenCalled();
    h.expectNoEffects();
  });

  it.each([
    ['missing row', null],
    ['fulfillment ID', { id: 'FUL_OTHER' }],
    ['order', { orderId: VICTIM_ORDER }],
    ['buyer', { organizationId: VICTIM_ORG }],
    ['supplier', { fulfilledByOrganizationId: VICTIM_ORG }],
    ['actor', { fulfilledBy: 'USR_OTHER' }],
    ['timestamp', 'mutateTime'],
    ['invalid timestamp', { fulfilledAt: new Date(NaN) }],
    ['missing timestamp', { fulfilledAt: null }],
    ['tracking reference', { trackingReference: 'WAYBILL-2' }],
    ['missing reference', { trackingReference: null }],
    ['note', { note: 'تغییر یافته' }],
    ['missing note', { note: null }],
  ] as const)(
    'rejects a bad fulfillment insert (%s) before delivery effects',
    async (_, change) => {
      const h = waitingOrder('CONFIRMED');
      const complete = jest.spyOn(h.store, 'complete');
      const send = () =>
        as(seller, () => h.controller.fulfill(OWN_ORDER, delivery, KEY), undefined, ['SUPPLIER']);
      h.tx.fulfillment.create.mockImplementationOnce(({ data }) => {
        if (!change) return null;
        if (change === 'mutateTime') {
          data.fulfilledAt.setTime(data.fulfilledAt.getTime() + 1);
          return data;
        }
        return Object.assign(data, change);
      });

      await expect(send()).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Stored response could not be verified',
      });
      await expect(h.transaction.mock.results[0]!.value).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(h.tx.fulfillment.create).toHaveBeenCalledTimes(1);
      expect(h.tx.order.update).not.toHaveBeenCalled();
      expect(h.row.status).toBe('CONFIRMED');
      expect(h.repository.recordHistory).not.toHaveBeenCalled();
      expect(h.events.enqueue).not.toHaveBeenCalled();
      expect(complete).not.toHaveBeenCalled();
      expect(h.receipt()).toBeUndefined();
      expect(h.saga.signal).not.toHaveBeenCalled();

      const retry = await send();
      expect(retry.status).toBe('AWAITING_RECEIPT_CONFIRMATION');
      await expect(send()).resolves.toStrictEqual(retry);
      expect(h.tx.fulfillment.create).toHaveBeenCalledTimes(2);
      expect(h.tx.order.update).toHaveBeenCalledTimes(1);
      expect(h.repository.recordHistory).toHaveBeenCalledTimes(1);
      expect(h.events.enqueue).toHaveBeenCalledTimes(1);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(h.saga.signal).toHaveBeenCalledTimes(1);
    },
  );

  const deliveries: FulfillOrderDto[] = [delivery, {}];
  it.each(deliveries)(
    'publishes the verified delivery once without its private note %p',
    async (dto) => {
      const h = waitingOrder('CONFIRMED');
      const send = () =>
        as(seller, () => h.controller.fulfill(OWN_ORDER, dto, KEY), 'USR_COURIER', ['SUPPLIER']);
      const first = await send();
      await expect(send()).resolves.toStrictEqual(first);
      expect(h.tx.fulfillment.create).toHaveBeenCalledTimes(1);
      const { data } = h.tx.fulfillment.create.mock.calls[0]![0];
      expect(data).toStrictEqual({
        id: expect.stringMatching(/^FUL_/),
        orderId: OWN_ORDER,
        organizationId: BUYER_ORG,
        fulfilledByOrganizationId: seller,
        fulfilledBy: 'USR_COURIER',
        fulfilledAt: new Date(first.fulfilledAt!),
        trackingReference: dto.trackingReference ?? null,
        note: dto.note ?? null,
      });
      expect(h.events.enqueue).toHaveBeenCalledTimes(1);
      const payload = {
        orderId: OWN_ORDER,
        fulfillmentId: data.id,
        buyerOrganizationId: BUYER_ORG,
        supplierOrganizationId: seller,
        trackingReference: data.trackingReference,
        fulfilledAt: first.fulfilledAt,
        receiptDueAt: new Date(
          data.fulfilledAt.getTime() + h.env.MARKETPLACE_RECEIPT_WINDOW_DAYS * 86_400_000,
        ).toISOString(),
      };
      expect(h.events.enqueue).toHaveBeenCalledWith(h.tx, {
        eventName: 'ORDER_FULFILLED',
        aggregateId: OWN_ORDER,
        organizationId: BUYER_ORG,
        payload: orderFulfilledPayload.parse(payload),
      });
    },
  );

  it.each([
    null,
    { id: VICTIM_ORDER, organizationId: VICTIM_ORG, supplierOrganizationId: 'ORG-OTHER' },
    { id: VICTIM_ORDER },
    { organizationId: VICTIM_ORG },
    { supplierOrganizationId: VICTIM_ORG },
    { totalAmountMinor: 999n },
    { currency: 'USD' },
    { economicTransactionId: 'TX_OTHER' },
    { economicTransactionId: null },
    { status: 'FUNDS_HELD' },
  ])(
    'rejects a mismatched confirmation reread %p before completing or signalling',
    async (patch) => {
      const h = waitingOrder('FUNDS_HELD');
      const complete = jest.spyOn(h.store, 'complete');
      h.tx.order.findUnique.mockImplementationOnce(() => patch && { ...h.row, ...patch });
      await expect(
        as(seller, () => h.controller.confirm(OWN_ORDER, KEY), undefined, ['SUPPLIER']),
      ).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Stored response could not be verified',
      });
      expect(h.tx.order.update).toHaveBeenCalledTimes(1);
      expect(h.repository.recordHistory).toHaveBeenCalledTimes(1);
      expect(h.events.enqueue).toHaveBeenCalledWith(
        h.tx,
        expect.objectContaining({ aggregateId: OWN_ORDER, organizationId: BUYER_ORG }),
      );
      expect(h.tx.order.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: OWN_ORDER, organizationId: BUYER_ORG } }),
      );
      // The transaction callback itself must reject, before Prisma can commit the writes.
      await expect(h.transaction.mock.results[0]!.value).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(complete).not.toHaveBeenCalled();
      expect(h.receipt()).toBeUndefined();
      expect(h.saga.signal).not.toHaveBeenCalled();
    },
  );

  it('releases the key after a foreign reread and signs only the genuine retry and replay', async () => {
    const h = waitingOrder('FUNDS_HELD');
    const confirm = () =>
      as(seller, () => h.controller.confirm(OWN_ORDER, KEY), undefined, ['SUPPLIER']);
    // Keep the first write provisional so the retry sees the original held order.
    h.tx.order.update.mockResolvedValueOnce({ ...h.row, status: 'CONFIRMED' });
    h.tx.order.findUnique.mockResolvedValueOnce({
      ...h.row,
      id: VICTIM_ORDER,
      organizationId: VICTIM_ORG,
      status: 'CONFIRMED',
    });
    await expect(confirm()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(h.receipt()).toBeUndefined();
    expect(h.saga.signal).not.toHaveBeenCalled();

    const retried = await confirm();
    expect(retried).toMatchObject({
      id: OWN_ORDER,
      buyerOrganizationId: BUYER_ORG,
      status: 'CONFIRMED',
    });
    expectCommandProof(retried, h.receipt().responseBody, seller, 'confirm', []);
    await expect(confirm()).resolves.toStrictEqual(retried);
    expect(h.tx.order.update).toHaveBeenCalledTimes(2);
    expect(h.saga.signal.mock.calls).toEqual([[OWN_ORDER, 'orderConfirmed']]);
  });

  it('refuses a lock on a different order before applying the command', async () => {
    const h = waitingOrder('FUNDS_HELD');
    h.repository.lockOrder.mockResolvedValueOnce({ ...h.row, id: VICTIM_ORDER });
    await expect(
      as(seller, () => h.controller.confirm(OWN_ORDER, KEY), undefined, ['SUPPLIER']),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(h.tx.order.update).not.toHaveBeenCalled();
    expect(h.repository.recordHistory).not.toHaveBeenCalled();
    expect(h.events.enqueue).not.toHaveBeenCalled();
    expect(h.receipt()).toBeUndefined();
    expect(h.saga.signal).not.toHaveBeenCalled();
  });

  it.each([
    ['cancel', 'FUNDS_HELD'],
    ['cancel', 'CONFIRMED'],
    ['cancel', 'AWAITING_RECEIPT_CONFIRMATION'],
    ['confirmReceipt', 'AWAITING_RECEIPT_CONFIRMATION'],
  ] as const)('pins %s reminders from %s and verifies legacy evidence', async (command, status) => {
    const h = waitingOrder(status);
    const send = () =>
      as(BUYER_ORG, () =>
        command === 'cancel'
          ? h.controller.cancel(OWN_ORDER, { reason: 'Ordered against the wrong asset.' }, KEY)
          : h.controller.confirmReceipt(OWN_ORDER, {}, KEY),
      );
    const first = await send();
    expect(first).toMatchObject({ reminderCount: 1, lastReminderAt: instant });
    const receipt = h.receipt();
    expectCommandProof(
      first,
      receipt.responseBody,
      BUYER_ORG,
      command === 'cancel' ? 'cancel' : 'confirm-receipt',
      command === 'cancel' ? ['Ordered against the wrong asset.'] : [null],
    );
    expect(receipt.claimToken).toMatch(/^result:v2:/);
    // Matching the current row alone must not replace the locked snapshot.
    const changed = { reminderCount: 2, lastReminderAt: '2026-01-02T00:00:00.000Z' };
    Object.assign(h.row, { ...changed, lastReminderAt: new Date(changed.lastReminderAt) });
    receipt.responseBody = { ...first, ...changed };
    await expect(send()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    Object.assign(h.row, { reminderCount: 1, lastReminderAt: new Date(instant) });
    receipt.responseBody = first;

    for (const token of [receipt.claimToken, null]) {
      receipt.claimToken = token;
      await expect(send()).resolves.toStrictEqual(first);
      for (const patch of [
        { reminderCount: 0, lastReminderAt: null },
        { economicTransactionId: null },
        { reminderCount: 0, lastReminderAt: null, economicTransactionId: null },
        { lastReminderAt: '2026-01-01T00:00:00.001Z' },
        { reminderCount: 2 },
      ]) {
        receipt.responseBody = { ...first, ...patch };
        await expect(send()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      }
      receipt.responseBody = first;
    }
    await expect(send()).resolves.toStrictEqual(first);
    expect(h.repository.lockOrder).toHaveBeenCalledTimes(1);
    expect(h.tx.order.update).toHaveBeenCalledTimes(1);
    expect(h.repository.recordHistory).toHaveBeenCalledTimes(1);
    expect(h.events.enqueue).toHaveBeenCalledTimes(command === 'cancel' ? 0 : 1);
    expect(h.saga.signal).toHaveBeenCalledTimes(1);
    expect(h.assertSimulated).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['PENDING', null, 'TX_LATE'],
    ['FUNDS_HELD', 'TX_HELD', null],
  ] as const)(
    'pins a zero-reminder cancellation from %s before replay',
    async (status, tx, swap) => {
      const h = waitingOrder('FUNDS_HELD');
      Object.assign(h.row, {
        status,
        economicTransactionId: tx,
        reminderCount: 0,
        lastReminderAt: null,
      });
      const body = { reason: 'Ordered against the wrong asset by mistake.' };
      const send = () => as(BUYER_ORG, () => h.controller.cancel(OWN_ORDER, body, KEY));
      const first = await send();
      expect(first).toMatchObject({
        status: 'CANCELLING',
        economicTransactionId: tx,
        reminderCount: 0,
      });
      const receipt = h.receipt();
      expect(receipt.claimToken).toMatch(/^result:v2:/);
      await expect(send()).resolves.toStrictEqual(first);
      // A hold in flight at cancellation can still be recorded before compensation.
      Object.assign(h.row, { economicTransactionId: tx ?? 'TX_LATE' });
      await expect(send()).resolves.toStrictEqual(first);
      Object.assign(h.row, { status: 'CANCELLED', cancelledAt: new Date(instant) });
      await expect(send()).resolves.toStrictEqual(first);

      receipt.responseBody = { ...first, economicTransactionId: swap };
      await expect(send()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      if (tx !== null) {
        // Matching both the current row and the cached response cannot replace the locked ID.
        Object.assign(h.row, { economicTransactionId: 'TX_OTHER' });
        receipt.responseBody = { ...first, economicTransactionId: 'TX_OTHER' };
        await expect(send()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      }
      expect(h.repository.lockOrder).toHaveBeenCalledTimes(1);
      expect(h.tx.order.update).toHaveBeenCalledTimes(1);
      expect(h.repository.recordHistory).toHaveBeenCalledTimes(1);
      expect(h.saga.signal).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects ambiguous legacy cancellations even with a valid reminder digest', async () => {
    const h = placement();
    const reason = 'Ordered against the wrong asset by mistake.';
    await as(BUYER_ORG, async () => {
      const stored = toView({
        ...h.row,
        status: 'CANCELLING',
        cancellationReason: reason,
      } as never);
      Object.assign(h.row, { status: 'CANCELLING', cancellationReason: reason });
      const replay = (reason: string, receipt = stored, resultId?: string) =>
        h.orders.replayCommand(OWN_ORDER, 'cancel', { reason }, receipt, BUYER_ORG, resultId);
      await expect(replay('Different cancellation reason')).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      for (const binding of [undefined, reminderBinding(stored)]) {
        Object.assign(h.row, { economicTransactionId: null });
        await expect(replay(reason, stored, binding)).resolves.toStrictEqual(stored);
        Object.assign(h.row, { economicTransactionId: 'TX_LATE' });
        for (const economicTransactionId of [null, 'TX_LATE']) {
          await expect(
            replay(reason, { ...stored, economicTransactionId }, binding),
          ).rejects.toMatchObject({
            code: 'INTERNAL_ERROR',
          });
        }
      }
    });
  });

  it.each(['fulfill', 'confirmReceipt'] as const)(
    'projects %s before settlement and completion',
    async (command) => {
      const h = placement();
      const fulfillment = command === 'fulfill';
      Object.assign(h.row, {
        economicTransactionId: 'TX_1',
        confirmedAt: new Date(instant),
        fulfilledAt: new Date(instant),
        status: fulfillment ? 'AWAITING_RECEIPT_CONFIRMATION' : 'RECEIPT_CONFIRMED',
        receiptConfirmedAt: fulfillment ? null : new Date(instant),
      });
      await as(
        fulfillment ? seller : BUYER_ORG,
        async () => {
          const stored = toView(h.row as never);
          Object.assign(h.row, {
            status: 'COMPLETED',
            receiptConfirmedAt: new Date(instant),
            completedAt: new Date(instant),
            economicSettlementId: 'STL_1',
          });
          const replay = (body: unknown) =>
            h.orders.replayCommand(OWN_ORDER, command, {}, body, BUYER_ORG);
          await expect(replay(stored)).resolves.toStrictEqual(stored);
          await expect(replay({ ...stored, economicSettlementId: 'STL_1' })).rejects.toMatchObject({
            code: 'INTERNAL_ERROR',
          });
        },
        undefined,
        fulfillment ? ['SUPPLIER'] : ['PROCUREMENT_USER'],
      );
    },
  );

  it.each(['SETTLE', 'REFUND'])('requires the recorded %s dispute decision', async (outcome) => {
    const h = placement();
    const dto = {
      outcome,
      disputeId: 'DSP_01JAAAAAAAAAAAAAAAAAAAAAAA',
      responsibility: 'SUPPLIER',
      resolution: 'The supplier agreed to take the parts back.',
    };
    Object.assign(h.row, {
      economicTransactionId: 'TX_1',
      confirmedAt: new Date(instant),
      status: outcome === 'SETTLE' ? 'CONFIRMED' : 'CANCELLING',
      cancellationReason: outcome === 'SETTLE' ? null : dto.resolution,
    });
    await as(
      BUYER_ORG,
      async () => {
        const stored = toView(h.row as never);
        const replay = () =>
          h.orders.replayCommand(OWN_ORDER, 'resolveDispute', dto, stored, BUYER_ORG);
        h.disputes.findFirst.mockResolvedValueOnce({ raisedFromStatus: 'CONFIRMED' });
        await expect(replay()).resolves.toStrictEqual(stored);
        expect(h.disputes.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              organizationId: BUYER_ORG,
              orderId: OWN_ORDER,
              id: dto.disputeId,
              status: 'RESOLVED_' + outcome,
              resolution: dto.resolution,
              responsibility: dto.responsibility,
              resolvedBy: `USR-${BUYER_ORG}`,
            }),
          }),
        );
        await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      },
      undefined,
      ['SYSTEM_ADMIN'],
    );
  });

  it.each([
    ['missing row', null],
    ['id', { id: 'DSP_OTHER' }],
    ['orderId', { orderId: 'ORD_OTHER' }],
    ['organizationId', { organizationId: VICTIM_ORG }],
    ['origin', { raisedFromStatus: 'FUNDS_HELD' }],
    ['missing origin', { raisedFromStatus: null }],
    ['status', { status: 'RESOLVED_REFUND' }],
    ['reason', { reason: 'Different private reason' }],
    ['actor', { raisedBy: 'USR_OTHER' }],
  ] as const)('rejects a bad dispute insert (%s) before moving the order', async (_, mismatch) => {
    const { h, raise } = disputeCommands('CONFIRMED');
    // Mutate Prisma's input too, so comparing against the same object cannot pass.
    h.tx.orderDispute.create.mockImplementationOnce(
      ({ data }) => mismatch && Object.assign(data, { raisedFromStatus: 'CONFIRMED' }, mismatch),
    );
    const complete = jest.spyOn(h.store, 'complete');
    await expect(raise(KEY)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(h.tx.orderDispute.create).toHaveBeenCalledTimes(1);
    expect(h.tx.order.update).not.toHaveBeenCalled();
    expect(h.repository.recordHistory).not.toHaveBeenCalled();
    expect(h.events.enqueue).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(h.receipt()).toBeUndefined();
    expect(h.saga.signal).not.toHaveBeenCalled();
  });

  it('refuses to complete a claim when the loaded order names a different dispute', async () => {
    const { h, raise } = disputeCommands('CONFIRMED');
    h.tx.order.findUnique.mockResolvedValueOnce({
      ...h.row,
      status: 'DISPUTED',
      disputes: [{ id: 'DSP_OTHER' }],
    });
    const complete = jest.spyOn(h.store, 'complete');
    await expect(raise(KEY)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(h.tx.orderDispute.create).toHaveBeenCalledTimes(1);
    expect(h.tx.order.findUnique).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
    expect(h.receipt()).toBeUndefined();
    expect(h.saga.signal).not.toHaveBeenCalled();
  });

  function disputeCommands(status: WaitingStage) {
    const h = waitingOrder(status);
    const history = new Map<string, { id: string; raisedFromStatus: string; status: string }>();
    h.tx.orderDispute.create.mockImplementation(({ data }) => {
      const dispute = { status: 'OPEN', ...data, raisedFromStatus: h.row.status };
      history.set(data.id, dispute);
      Object.assign(h.row, { disputes: [dispute] });
      return dispute;
    });
    h.tx.orderDispute.update.mockImplementation(({ data }: { data: { status: string } }) => {
      Object.assign(h.row.disputes[0]!, data);
      Object.assign(h.row, { disputes: [] });
    });
    h.disputes.findFirst.mockImplementation(({ where }: { where: { id: string } }) =>
      history.get(where.id),
    );
    const reason = 'The delivered parts do not match the order.';
    const raise = (key: string, org = BUYER_ORG, userId?: string) =>
      as(org, () => h.controller.dispute(OWN_ORDER, { reason }, key), userId);
    const resolve = (disputeId: string, outcome: 'SETTLE' | 'REFUND') => {
      const dto = {
        disputeId,
        outcome,
        resolution: 'Evidence accepted.',
        responsibility: 'SUPPLIER',
      } as const;
      h.tx.orderDispute.findFirst.mockResolvedValue(history.get(disputeId));
      return () =>
        as(
          BUYER_ORG,
          () => h.controller.resolveDispute(OWN_ORDER, dto, KEY + '-decision'),
          'USR_OPERATOR',
          ['SYSTEM_ADMIN'],
        );
    };
    return { h, raise, resolve, reason };
  }

  it('publishes the persisted buyer dispute once across a retry', async () => {
    const { h, raise, reason } = disputeCommands('CONFIRMED');
    const filed = await raise(KEY);
    await expect(raise(KEY)).resolves.toStrictEqual(filed);
    expect(h.tx.orderDispute.create).toHaveBeenCalledTimes(1);
    const { id } = h.tx.orderDispute.create.mock.calls[0]![0].data;
    expect(id).toMatch(/^DSP_/);
    expect(filed.openDisputeId).toBe(id);
    expect(h.events.enqueue).toHaveBeenCalledTimes(1);
    const [tx, event] = h.events.enqueue.mock.calls[0]!;
    expect(tx).toBe(h.tx);
    expect(event).toMatchObject({
      eventName: MARKETPLACE_EVENTS.ORDER_DISPUTED,
      aggregateId: OWN_ORDER,
      organizationId: BUYER_ORG,
    });
    expect(orderDisputedPayload.parse(event.payload)).toMatchObject({
      orderId: OWN_ORDER,
      buyerOrganizationId: BUYER_ORG,
      supplierOrganizationId: seller,
      disputeId: id,
      reason,
      raisedBy: `USR-${BUYER_ORG}`,
    });
  });

  it.each([
    ['FUNDS_HELD', 'SETTLE'],
    ['CONFIRMED', 'SETTLE'],
    ['AWAITING_RECEIPT_CONFIRMATION', 'SETTLE'],
    ['AWAITING_RECEIPT_CONFIRMATION', 'REFUND'],
  ] as const)('pins filing and %s dispute reminders through %s', async (status, outcome) => {
    const { h, raise, resolve, reason } = disputeCommands(status);
    const file = () => raise(KEY);
    const { disputeProof: filingProof, ...filed } = await file();
    const filing = h.receipt();
    const id = filed.openDisputeId!;
    const legacyFiling = (body: unknown) =>
      as(BUYER_ORG, () =>
        h.orders.replayCommand(OWN_ORDER, 'raiseDispute', { reason }, body, BUYER_ORG, id),
      );
    const erased = { reminderCount: 0, lastReminderAt: null };
    const invalid = { code: 'INTERNAL_ERROR' };
    await expect(legacyFiling(filed)).resolves.toStrictEqual(filed);
    await expect(legacyFiling({ ...filed, ...erased })).rejects.toMatchObject(invalid);
    const decide = resolve(id, outcome);
    const { disputeProof: decisionProof, ...decided } = await decide();
    const decision = h.receipt();
    expect(filing.responseBody).toStrictEqual(filed);
    expect(decision.responseBody).toStrictEqual(decided);
    expect(filingProof).toBe(
      createHmac('sha256', KEY)
        .update(
          JSON.stringify([
            'POST /v1/orders/:id/disputes',
            BUYER_ORG,
            'USER',
            `USR-${BUYER_ORG}`,
            null,
            OWN_ORDER,
            BUYER_ORG,
            seller,
            'DISPUTED',
            id,
            reason,
          ]),
        )
        .digest('hex'),
    );
    expect(decisionProof).toBe(
      createHmac('sha256', KEY + '-decision')
        .update(
          JSON.stringify([
            'POST /v1/orders/:id/disputes/resolve',
            BUYER_ORG,
            'USER',
            'USR_OPERATOR',
            null,
            OWN_ORDER,
            BUYER_ORG,
            seller,
            outcome === 'REFUND' ? 'CANCELLING' : status,
            id,
            outcome,
            'Evidence accepted.',
            'SUPPLIER',
          ]),
        )
        .digest('hex'),
    );
    const later = { reminderCount: 3, lastReminderAt: '2026-01-03T00:00:00.000Z' };
    if (outcome === 'SETTLE')
      Object.assign(h.row, { ...later, lastReminderAt: new Date(later.lastReminderAt) });

    for (const [receipt, send, first, disputeProof] of [
      [filing, file, filed, filingProof],
      [decision, decide, decided, decisionProof],
    ] as const) {
      expect(receipt.claimToken).toMatch(/^result:v2:/);
      await expect(send()).resolves.toStrictEqual({ ...first, disputeProof });
      for (const patch of [
        erased,
        { reminderCount: 2 },
        { lastReminderAt: '2026-01-01T00:00:00.001Z' },
        later,
      ]) {
        receipt.responseBody = { ...first, ...patch };
        await expect(send()).rejects.toMatchObject(invalid);
      }
      receipt.responseBody = first;
      await expect(send()).resolves.toStrictEqual({ ...first, disputeProof });
    }
    expect(h.repository.countRemindersBefore).not.toHaveBeenCalled();

    decision.claimToken = null;
    if (outcome === 'REFUND') {
      await expect(legacyFiling(filed)).resolves.toStrictEqual(filed);
      await expect(decide()).resolves.toStrictEqual({ ...decided, disputeProof: decisionProof });
      decision.responseBody = { ...decided, ...erased };
      await expect(decide()).rejects.toMatchObject(invalid);
    } else {
      // The current pair is plausible but could have advanced after SETTLE.
      h.repository.countRemindersBefore.mockResolvedValue(1);
      await expect(legacyFiling({ ...filed, ...later })).rejects.toMatchObject(invalid);
      decision.responseBody = { ...decided, ...later };
      await expect(decide()).rejects.toMatchObject(invalid);
      if (status !== 'FUNDS_HELD') {
        // If every reminder is from an earlier phase, the current time is still provable.
        Object.assign(h.row, { reminderCount: 1, lastReminderAt: new Date(instant) });
        decision.responseBody = decided;
        await expect(legacyFiling(filed)).resolves.toStrictEqual(filed);
        await expect(decide()).resolves.toStrictEqual({ ...decided, disputeProof: decisionProof });
        expect(h.repository.countRemindersBefore).toHaveBeenCalledWith(
          OWN_ORDER,
          BUYER_ORG,
          status === 'CONFIRMED' ? 'confirm' : 'fulfill',
        );
      }
    }
    expect(h.repository.lockOrder).toHaveBeenCalledTimes(2);
    expect(h.tx.orderDispute.create).toHaveBeenCalledTimes(1);
    expect(h.tx.orderDispute.update).toHaveBeenCalledTimes(1);
    expect(h.tx.order.update).toHaveBeenCalledTimes(2);
    expect(h.repository.recordHistory).toHaveBeenCalledTimes(2);
    expect(h.events.enqueue).toHaveBeenCalledTimes(2);
    expect(h.saga.signal).toHaveBeenCalledTimes(2);
    expect(h.assertSimulated).toHaveBeenCalledTimes(1);
  });

  it('pins each dispute to its own claim across SETTLE and reopening with the same reason', async () => {
    const { h, raise, resolve } = disputeCommands('CONFIRMED');
    const first = await raise(KEY);
    const a = h.receipt();
    const disputeId = first.openDisputeId!;
    await resolve(disputeId, 'SETTLE')();
    const otherKey = KEY + '-again';
    const second = await raise(otherKey);
    const b = h.receipt();
    expect(second.openDisputeId).not.toBe(disputeId);

    const invalid = { code: 'INTERNAL_ERROR' };
    [a.responseBody, b.responseBody] = [b.responseBody, a.responseBody];
    await expect(raise(KEY)).rejects.toMatchObject(invalid);
    await expect(raise(otherKey)).rejects.toMatchObject(invalid);
    await expect(raise(KEY)).rejects.toMatchObject(invalid);
    const binding = a.claimToken;
    a.claimToken = b.claimToken;
    await expect(raise(KEY)).rejects.toMatchObject(invalid);
    [a.responseBody, b.responseBody] = [b.responseBody, a.responseBody];
    a.claimToken = null;
    await expect(raise(KEY)).rejects.toMatchObject(invalid);
    a.claimToken = '00000000-0000-4000-8000-000000000001';
    await expect(raise(KEY)).rejects.toMatchObject(invalid);
    a.claimToken = binding;
    await expect(raise(KEY)).resolves.toStrictEqual(first);
    await expect(raise(otherKey)).resolves.toStrictEqual(second);
    await expect(raise(KEY, BUYER_ORG, 'USR_OTHER')).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    await expect(raise(KEY, VICTIM_ORG)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect([a.state, b.state]).toEqual(['COMPLETED', 'COMPLETED']);
    expect(h.tx.orderDispute.create).toHaveBeenCalledTimes(2);
    expect(h.tx.orderDispute.update).toHaveBeenCalledTimes(1);
    expect(h.tx.order.update).toHaveBeenCalledTimes(3);
    expect(h.repository.recordHistory).toHaveBeenCalledTimes(3);
    expect(h.events.enqueue).toHaveBeenCalledTimes(3);
    expect(h.saga.signal).toHaveBeenCalledTimes(3);
    expect(h.assertSimulated).toHaveBeenCalledTimes(1);
  });

  it('requires the original dispute even after its resolution', async () => {
    const h = placement();
    const reason = 'The delivered parts do not match the order.';
    const id = 'DSP_01JAAAAAAAAAAAAAAAAAAAAAAA';
    Object.assign(h.row, {
      status: 'CONFIRMED',
      confirmedAt: new Date(instant),
      economicTransactionId: 'TX_1',
    });
    await as(BUYER_ORG, async () => {
      const stored = toView({ ...h.row, status: 'DISPUTED', disputes: [{ id }] } as never);
      const replay = () =>
        h.orders.replayCommand(OWN_ORDER, 'raiseDispute', { reason }, stored, BUYER_ORG, id);
      h.disputes.findFirst.mockResolvedValueOnce({ id, raisedFromStatus: 'CONFIRMED' });
      await expect(replay()).resolves.toStrictEqual(stored);
      expect(h.disputes.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organizationId: BUYER_ORG,
            orderId: OWN_ORDER,
            id,
            raisedBy: `USR-${BUYER_ORG}`,
            reason,
          }),
        }),
      );
      await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    });
  });

  it('keeps replay bound to the original user and current order visibility', async () => {
    const h = placement();
    h.request.mockResolvedValueOnce(Response.json(approved));
    await h.place();
    await expect(h.place(BUYER_ORG, 'USR_OTHER')).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    h.repository.findPlacement.mockResolvedValueOnce(null);
    await expect(h.place()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.saga.start).toHaveBeenCalledTimes(1);
    expect(h.repository.consumeAvailability).toHaveBeenCalledTimes(1);
  });

  async function withSupplierApi(
    run: (supplier: { url: string; key: string }) => Promise<void>,
  ): Promise<void> {
    const cwd = resolve(__dirname, '../../../supplier-service');
    const key = randomBytes(48).toString('hex');
    const supplier = fork(resolve(cwd, 'test/order-eligibility.fixture.ts'), [], {
      cwd,
      execArgv: ['-r', '@swc-node/register'],
      env: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'error',
        INTERNAL_TOKEN_SECRET: key,
        TEST_ELIGIBLE_SELLER: seller,
      },
    });
    try {
      const url = await new Promise<string>((ready, reject) => {
        const timer = setTimeout(() => reject(new Error('Supplier startup timed out')), 15000);
        supplier.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        supplier.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Supplier exited during startup (${code})`));
        });
        supplier.once('message', (message) => {
          clearTimeout(timer);
          if (typeof message !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(message)) {
            reject(new Error('Expected a loopback supplier URL'));
            return;
          }
          ready(message);
        });
      });
      await run({ url, key });
    } finally {
      supplier.kill();
    }
  }

  it('checks signed eligibility over HTTP before reserving and skips it on replay', async () => {
    await withSupplierApi(async (supplier) => {
      const send = globalThis.fetch;
      const h = placement(1, supplier);
      // The former unscoped caller is still denied both history and the new decision.
      const unscoped = await new InternalHttpClient(h.tokens).authorize({
        from: 'marketplace-service',
        to: 'supplier-service',
        purpose: 'SERVICE',
      });
      h.request.mockImplementation(send);
      for (const path of [`standing-snapshot/${seller}`, 'order-eligibility']) {
        const denied = await unscoped.send(`${supplier.url}/v1/suppliers/${path}`, {
          method: 'GET',
          signal: AbortSignal.timeout(2000),
        });
        await denied.body?.cancel();
        expect(denied.status).toBe(403);
      }

      const statuses: number[] = [];
      h.request.mockImplementation(async (input, init) => {
        const headers = new Headers(init?.headers);
        // A conflicting, unsigned tenant must never override the signed seller.
        if (statuses.length === 0) headers.set('x-organization-id', VICTIM_ORG);
        const response = await send(input, { ...init, headers });
        statuses.push(response.status);
        return response;
      });
      await expect(h.place()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
      expect(statuses).toEqual([403]);
      h.expectNoEffects();

      const ineligible = ['ORG-OTHER', 'ORG-FUTURE-APPROVAL', 'ORG-FUTURE-LIFT', 'ORG-OPEN'];
      for (const organizationId of ineligible) {
        h.repository.lockOffers.mockResolvedValueOnce([
          { ...h.offer, organization_id: organizationId },
        ]);
        await expect(h.place()).rejects.toMatchObject({
          code: 'BUSINESS_RULE_VIOLATION',
          details: [expect.objectContaining({ code: 'SUPPLIER_NOT_ELIGIBLE' })],
        });
        h.expectNoEffects();
      }

      const committed = await h.place();
      expect(committed).toMatchObject({ id: h.row.id, totalAmountMinor: '400' });
      // Replaying the committed goods order must not reprice against today's catalogue.
      h.offer.product_kind = 'SERVICE';
      h.repository.lockOffers.mockClear();
      await expect(h.place()).resolves.toEqual(committed);
      expect(h.repository.lockOffers).not.toHaveBeenCalled();
      expect(statuses).toEqual([403, ...ineligible.map(() => 200), 200]);
      const line = expect.objectContaining({
        ...rendered.lines[0],
        unitPriceMinor: 200n,
        lineTotalMinor: 400n,
        currency: 'IRR',
      });
      expect(h.repository.consumeAvailability).toHaveBeenCalledTimes(1);
      expect(h.repository.consumeAvailability).toHaveBeenCalledWith(
        expect.anything(),
        [line],
        seller,
      );
      expect(h.create).toHaveBeenCalledTimes(1);
      expect(h.create.mock.calls[0]?.[0]).toMatchObject({
        data: {
          organizationId: BUYER_ORG,
          supplierOrganizationId: seller,
          totalAmountMinor: 400n,
          currency: 'IRR',
          lines: { create: [line] },
        },
      });
      expect(h.events.enqueue).toHaveBeenCalledTimes(1);
      expect(h.saga.start.mock.calls).toEqual([[committed.id], [committed.id]]);
      await expectSingleHoldRequest(h, committed.id);
    });
  }, 30000);

  it('retries an outage and recovers a lost placement response even after suspension', async () => {
    const h = placement();
    h.request
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json(approved))
      .mockImplementation(async () => Response.json(suspended));
    await expect(h.place()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    h.expectNoEffects();
    // The HTTP response is lost after the durable commit. Only the retry reaches the buyer.
    await h.place();
    const replay = await h.place();
    expect(replay).toMatchObject({ id: h.row.id, status: 'PENDING', totalAmountMinor: '400' });
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.repository.findPlacement).toHaveBeenCalledWith(KEY);
    expect(h.request).toHaveBeenCalledTimes(2);
    // A different buyer's identical key is a fresh placement.
    await expect(h.place(VICTIM_ORG)).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
    expect(h.repository.consumeAvailability).toHaveBeenCalledTimes(1);
    expect(h.events.enqueue).toHaveBeenCalledTimes(1);
    expect(h.saga.start.mock.calls).toEqual([[replay.id], [replay.id]]);
    await expectSingleHoldRequest(h, replay.id);
  });

  function holdActivity(h: ReturnType<typeof placement>, orderId: string, amount: bigint) {
    const findSagaStep = jest.fn().mockResolvedValue(null);
    const recordSagaStep = jest.fn();
    Object.assign(h.repository, {
      findSagaStep,
      recordSagaStep,
      claimHoldSend: async (_db: unknown, _order: unknown, holdNotAfter: string) => ({
        holdNotAfter,
        claims: 1,
      }),
      openSagaCall: async () => ({ generation: 1, started: true }),
      confirmSagaCall: async () => undefined,
    });
    const createObligation = jest.fn(async () => ({ id: 'TXN_SIMULATED' }));
    const readObligation = jest.fn(async (): Promise<TransactionView> => ({
      id: 'TXN_SIMULATED',
      organizationId: BUYER_ORG,
      counterpartyOrganizationId: seller,
      transactionType: 'MARKETPLACE_ORDER',
      sourceType: 'ORDER',
      sourceReference: orderId,
      grossAmountMinor: amount.toString(),
      commissionAmountMinor: '0',
      netAmountMinor: amount.toString(),
      currency: 'IRR',
      status: 'HELD',
      heldProven: true,
    }));
    let attempt = 1;
    const activities = createActivities({
      orders: h.orders,
      economic: {
        requiresOrderHoldDeadline: async () => true,
        createObligation,
        readObligation,
      } as unknown as EconomicClient,
      currentStep: () => ({ key: 'hold-1', scheduledAt: new Date(instant) }),
      currentAttempt: () => attempt,
    });
    const deadline = '2026-01-02T00:00:00.000Z';
    return {
      createObligation,
      readObligation,
      recordSagaStep,
      findSagaStep,
      deadline,
      send: () => activities.createObligation(orderId, deadline),
      retry: () => {
        attempt++;
        return activities.createObligation(orderId, deadline);
      },
    };
  }

  async function expectSingleHoldRequest(
    h: ReturnType<typeof placement>,
    orderId: string,
    amount = 400n,
  ): Promise<void> {
    // Redelivery of the same scheduled activity after its completion response is lost.
    const {
      send,
      retry,
      createObligation,
      readObligation,
      recordSagaStep,
      findSagaStep,
      deadline,
    } = holdActivity(h, orderId, amount);
    await send();
    expect(recordSagaStep).toHaveBeenCalledTimes(1);
    const [db, owner, step, activity, result] = recordSagaStep.mock.calls[0]!;
    expect(owner).toEqual({ id: orderId, organizationId: BUYER_ORG });
    findSagaStep.mockResolvedValue({ result });
    await expect(retry()).resolves.toEqual({
      transactionId: 'TXN_SIMULATED',
    });
    expect(findSagaStep).toHaveBeenLastCalledWith(db, owner, step, activity);
    expect(createObligation).toHaveBeenCalledTimes(1);
    expect(createObligation).toHaveBeenCalledWith({
      orderId,
      buyerOrganizationId: BUYER_ORG,
      supplierOrganizationId: seller,
      totalAmountMinor: amount,
      currency: 'IRR',
      correlationId: `corr-${BUYER_ORG}`,
      holdNotAfter: deadline,
    });
    expect(readObligation).toHaveBeenCalledTimes(2);
  }
});
