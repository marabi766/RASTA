import { randomBytes } from 'node:crypto';
import * as vector from '../../../../packages/contracts/testing/order-review.json';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { OrderController } from './order.controller';
import {
  IdempotencyStore,
  hashRequestBody,
  targeted,
  type RecordResponse,
} from '../shared/idempotency';
import type { OrderService } from './order.service';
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
      where: { organizationId: string; endpoint: string; key: string; state: string };
      data: Partial<Row>;
    }) => {
      const row = rows.get(id(where.organizationId, where.endpoint, where.key));
      if (row && row.state === where.state) Object.assign(row, data);
      return { count: row ? 1 : 0 };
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
    assertReplayVisible: jest.fn(async (_id: string, _command: string) => undefined),
  };
  return { orders, ran };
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
    controller: new OrderController(orders as unknown as OrderService, saga, store),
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
  subject = vector.claims.sub,
): Promise<T> {
  const context = {
    requestId: `req-${organizationId}`,
    correlationId: `corr-${organizationId}`,
    organizationId,
    organizationIds: [organizationId],
    authType: 'USER',
    subject,
    roles: ['PROCUREMENT_USER'],
    userId: userId ?? `USR-${organizationId}`,
    startedAt: 0,
  } as unknown as RequestContext;
  return runWithContext(context, fn);
}

/** Generated, not written down: a literal assigned to `KEY` reads as a secret to a scanner. */
const KEY = `replay-${randomBytes(8).toString('hex')}`;
const REVIEW_ID = 'REV_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const bearer = { authorization: `Bearer ${randomBytes(32).toString('hex')}` };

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

      // The attack: same caller, same key, same body — a different order,
      // here another tenant's.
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
      orders.assertReplayVisible.mockRejectedValueOnce(refusal);

      await expect(as(BUYER_ORG, () => call(controller, OWN_ORDER))).rejects.toBe(refusal);
      expect(orders.assertReplayVisible).toHaveBeenCalledWith(OWN_ORDER, expect.any(String));
      expect(ran).toHaveLength(1);
      expect(signal).not.toHaveBeenCalled();
    });

    it('signals nothing when the command itself is refused', async () => {
      const { controller, orders, signal } = setup();
      const refused = Object.assign(new Error('not a party to this order'), { code: 'NOT_FOUND' });
      // Every command refuses, as the party check does for a stranger.
      for (const fn of Object.values(orders)) fn.mockRejectedValueOnce(refused);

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
      as(BUYER_ORG, () => controller.review(OWN_ORDER, body, KEY, bearer), undefined, ''),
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
