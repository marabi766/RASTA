import { Logger as NestLogger, type ArgumentsHost } from '@nestjs/common';
import type { Logger } from '@rasta/logging';
import {
  AllExceptionsFilter,
  RastaError,
  createSystemContext,
  runWithContext,
} from '@rasta/nest-common';
import { IdempotencyStore, hashRequestBody, targeted, type RecordResponse } from './idempotency';
import type { PrismaService } from '../prisma/prisma.service';
import type { MarketplaceEnv } from '../config/env';

const LEASE_SECONDS = 60;
const ENV = {
  MARKETPLACE_IDEMPOTENCY_TTL_HOURS: 24,
  MARKETPLACE_IDEMPOTENCY_CLAIM_LEASE_SECONDS: LEASE_SECONDS,
} as MarketplaceEnv;

/**
 * The hash a request with `body` has **for the caller in context** — the
 * caller is part of it (#253). Called from inside a mock, so it is evaluated
 * in the context of the claim that reads the row.
 */
const sameRequest = (body: unknown): string =>
  new IdempotencyStore(null as unknown as PrismaService, ENV).hash(body);

/** A guard that lets every replay through. */
const stillVisible = async (stored: unknown): Promise<{ id: string }> => {
  if (!stored || typeof stored !== 'object' || !('id' in stored) || typeof stored.id !== 'string')
    throw new Error('Invalid receipt');
  return { id: stored.id };
};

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
 * S-09 (review of #135, F1): the Idempotency-Key is client text, and a
 * refusal's `internalContext` is logged by the exception filter. Neither
 * conflict — a key in flight, a key reused with another body — may carry it.
 *
 * Driven through the real `AllExceptionsFilter`, so the assertion is about
 * what reaches the log and the client, not only the error object.
 */

const RAW_KEY = 'SENTINEL-marketplace-client-key-5820';

const uniqueViolation = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

function storeFinding(state: 'IN_PROGRESS' | 'COMPLETED'): IdempotencyStore {
  const idempotencyKey = {
    create: jest.fn().mockRejectedValue(uniqueViolation),
    findUnique: jest.fn(() =>
      Promise.resolve({
        requestHash: sameRequest({}),
        state,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      }),
    ),
  };
  const prisma = withTransaction(idempotencyKey);
  return new IdempotencyStore(prisma, ENV);
}

/** Everything a value carries, Errors included (`JSON.stringify` drops their message and stack). */
function dump(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) =>
    field instanceof Error
      ? { ...field, name: field.name, message: field.message, stack: field.stack }
      : field,
  );
}

function throughTheFilter(error: unknown): {
  logged: string;
  body: string;
  status: number;
  headers: Record<string, string>;
} {
  const lines: unknown[] = [];
  const record = (...args: unknown[]) => {
    lines.push(args);
  };
  const logger = { debug: record, warn: record, error: record } as unknown as Logger;
  const sent: { status: number; body: unknown; headers: Record<string, string> } = {
    status: 0,
    body: undefined,
    headers: {},
  };
  const response = {
    status: (code: number) => {
      sent.status = code;
      return response;
    },
    json: (body: unknown) => {
      sent.body = body;
    },
    setHeader: (name: string, value: string) => {
      sent.headers[name] = value;
    },
  };
  new AllExceptionsFilter(logger).catch(error, {
    switchToHttp: () => ({ getResponse: () => response }),
  } as unknown as ArgumentsHost);
  return {
    logged: dump(lines),
    body: dump(sent.body),
    status: sent.status,
    headers: sent.headers,
  };
}

describe('IdempotencyStore conflicts carry nothing of the key (S-09)', () => {
  it.each([
    ['in flight', 'IN_PROGRESS', {}, 'CONFLICT'],
    ['reused with another body', 'COMPLETED', { other: true }, 'IDEMPOTENCY_KEY_REUSED'],
  ] as const)(
    '%s: not in internalContext, the log line or the body',
    async (_case, state, body, code) => {
      const error = (await runWithContext(
        createSystemContext({ correlationId: 'unit-claim', organizationId: 'ORG-UNIT' }),
        () => storeFinding(state).claim('POST /v1/orders', RAW_KEY, body),
      ).catch((thrown: unknown) => thrown)) as { code: string; internalContext?: unknown };

      expect(error).toMatchObject({ code });
      const { logged, body: answered, status, headers } = throughTheFilter(error);
      expect(status).toBe(409);
      expect(logged).toContain(code); // the line was written
      for (const text of [dump(error.internalContext ?? {}), logged, answered, dump(headers)]) {
        expect(text).not.toContain(RAW_KEY);
        expect(text).not.toContain('SENTINEL');
      }
    },
  );

  it('still says which endpoint is in flight and when to retry', async () => {
    const error = (await runWithContext(
      createSystemContext({ correlationId: 'unit-claim', organizationId: 'ORG-UNIT' }),
      () => storeFinding('IN_PROGRESS').claim('POST /v1/orders', RAW_KEY, {}),
    ).catch((thrown: unknown) => thrown)) as { internalContext?: unknown };

    // The endpoint for the log; the wait as a typed field, never as context.
    expect(error.internalContext).toEqual({ endpoint: 'POST /v1/orders' });
    expect(error).toMatchObject({ retryAfterSeconds: 1 });
    expect(throughTheFilter(error).headers).toEqual({ 'Retry-After': '1' });
  });

  it('a key reused with another body is not a wait: no Retry-After', async () => {
    const error = await runWithContext(
      createSystemContext({ correlationId: 'unit-claim', organizationId: 'ORG-UNIT' }),
      () => storeFinding('COMPLETED').claim('POST /v1/orders', RAW_KEY, { other: true }),
    ).catch((thrown: unknown) => thrown);

    expect(throughTheFilter(error).headers).toEqual({});
  });
});

/**
 * The claim race (review of #141), with the database scripted so each
 * interleaving happens exactly, every run. The same race against the real
 * database and the real order route is `test/idempotency-claim-race.int-spec.ts`.
 *
 * The rule under test: `PROCEED` comes only from the insert that wrote the
 * reservation. Anything else that "finds nothing there" has reserved nothing.
 */
describe('IdempotencyStore.claim — who may proceed', () => {
  const hour = 60 * 60 * 1000;

  // Each attempt reads the clock once and decides "lapsed" against that one
  // reading. Frozen here, so a row's `expiresAt` sits at an exact instant
  // relative to it. A row built from the live clock inside the mock was read
  // a few milliseconds after the claim's own reading on a slow runner, and
  // "lapsed a millisecond ago" became "still in flight".
  const NOW = new Date('2026-10-13T12:00:00.000Z');
  const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(NOW);
  });
  afterEach(() => jest.useRealTimers());

  function storeWith(script: { create: jest.Mock; findUnique?: jest.Mock }) {
    const idempotencyKey = {
      create: script.create,
      findUnique: script.findUnique ?? jest.fn(),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      delete: jest.fn().mockResolvedValue({}),
    };
    const prisma = withTransaction(idempotencyKey);
    const store = new IdempotencyStore(prisma, ENV);
    return { store, idempotencyKey };
  }

  const asTenant = <T>(fn: () => Promise<T>) =>
    runWithContext(
      createSystemContext({ correlationId: 'unit-claim', organizationId: 'ORG-UNIT' }),
      fn,
    );

  it('retries the insert, rather than proceeding, when the row it lost to has vanished', async () => {
    // Lost the insert; the winner then released its failed attempt before
    // this read. Proceeding here reserved nothing — the next request with the
    // key could insert and place a second order.
    const { store, idempotencyKey } = storeWith({
      create: jest.fn().mockRejectedValueOnce(uniqueViolation).mockResolvedValueOnce({}),
      findUnique: jest.fn().mockResolvedValueOnce(null),
    });

    await expect(asTenant(() => store.claim('POST /v1/orders', 'K', {}))).resolves.toEqual({
      kind: 'PROCEED',
      token: expect.any(String),
    });
    expect(idempotencyKey.create).toHaveBeenCalledTimes(2);
  });

  it('answers 409 in flight with Retry-After, never PROCEED, when the key keeps vanishing', async () => {
    const { store, idempotencyKey } = storeWith({
      create: jest.fn().mockRejectedValue(uniqueViolation),
      findUnique: jest.fn().mockResolvedValue(null),
    });

    const error = await asTenant(() => store.claim('POST /v1/orders', 'K', {})).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toMatchObject({ code: 'CONFLICT', retryAfterSeconds: 1 });
    expect(idempotencyKey.create).toHaveBeenCalledTimes(3);
  });

  it('removes an expired row only while it is still expired, then retries the insert', async () => {
    const { store, idempotencyKey } = storeWith({
      create: jest.fn().mockRejectedValueOnce(uniqueViolation).mockResolvedValueOnce({}),
      findUnique: jest.fn().mockResolvedValueOnce({
        requestHash: 'whatever',
        state: 'COMPLETED',
        expiresAt: at(-hour),
      }),
    });

    await expect(asTenant(() => store.claim('POST /v1/orders', 'K', {}))).resolves.toEqual({
      kind: 'PROCEED',
      token: expect.any(String),
    });
    // Conditional on expiry, so a fresh claim a racer put in its place — or a
    // row a racer already deleted — is never touched and never a 500.
    expect(idempotencyKey.deleteMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'ORG-UNIT',
        endpoint: 'POST /v1/orders',
        key: 'K',
        expiresAt: { lte: NOW },
      },
    });
    expect(idempotencyKey.delete).not.toHaveBeenCalled();
    expect(idempotencyKey.create).toHaveBeenCalledTimes(2);
  });

  it('reserves the key for its lease only, not for the retention', async () => {
    const { store, idempotencyKey } = storeWith({ create: jest.fn().mockResolvedValue({}) });

    await asTenant(() => store.claim('POST /v1/orders', 'K', {}));

    const { data } = (idempotencyKey.create.mock.calls[0] as [{ data: { expiresAt: Date } }])[0];
    expect(data).toMatchObject({ state: 'IN_PROGRESS' });
    expect(data.expiresAt).toEqual(at(LEASE_SECONDS * 1000));
  });

  it('takes over a claim whose lease lapsed: removed while still lapsed, then a new insert', async () => {
    // The holder's release failed, or its process died: an IN_PROGRESS row
    // past its lease no longer blocks an identical retry (#253). Its lease
    // ends exactly now — the boundary, which counts as lapsed.
    const { store, idempotencyKey } = storeWith({
      create: jest.fn().mockRejectedValueOnce(uniqueViolation).mockResolvedValueOnce({}),
      findUnique: jest.fn(() =>
        Promise.resolve({
          requestHash: sameRequest({}),
          state: 'IN_PROGRESS',
          expiresAt: at(0),
        }),
      ),
    });

    await expect(asTenant(() => store.claim('POST /v1/orders', 'K', {}))).resolves.toEqual({
      kind: 'PROCEED',
      token: expect.any(String),
    });
    // Removed only while lapsed by the same reading that decided it lapsed.
    expect(idempotencyKey.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ expiresAt: { lte: NOW } }),
    });
    // A new token: the old holder's complete and release match nothing.
    const tokens = idempotencyKey.create.mock.calls.map(
      (call) => (call as [{ data: { claimToken: string } }])[0].data.claimToken,
    );
    expect(new Set(tokens).size).toBe(2);
  });

  it('refuses another caller’s identical request as a reused key, even in flight (#253)', async () => {
    // The row was written by user A; user B in the same organization sends the
    // same key and body. Never a replay of A's response, never news of A's
    // request being in flight.
    const asUser = <T>(userId: string, fn: () => Promise<T>) =>
      runWithContext(
        createSystemContext({
          correlationId: 'unit-claim',
          organizationId: 'ORG-UNIT',
          authType: 'USER',
          userId,
        }),
        fn,
      );
    for (const state of ['IN_PROGRESS', 'COMPLETED'] as const) {
      const writtenByA = await asUser('USR_A', () => Promise.resolve(sameRequest({})));
      const { store } = storeWith({
        create: jest.fn().mockRejectedValue(uniqueViolation),
        findUnique: jest.fn().mockResolvedValue({
          requestHash: writtenByA,
          state,
          responseStatus: state === 'COMPLETED' ? 200 : null,
          responseBody: { id: 'OFFER_OF_ANOTHER_ORG' },
          expiresAt: at(hour),
        }),
      });

      await expect(
        asUser('USR_B', () => store.claim('PATCH /v1/offers/:id', 'K', {})),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      // The same user is the same request: replayed, or told it is in flight.
      const own = asUser('USR_A', () => store.claim('PATCH /v1/offers/:id', 'K', {}));
      if (state === 'COMPLETED') await expect(own).resolves.toMatchObject({ kind: 'REPLAY' });
      else await expect(own).rejects.toMatchObject({ code: 'CONFLICT' });
    }
  });

  it.each([
    ['an hour', hour],
    ['a millisecond', 1],
  ])('still refuses a key in flight at once, %s before its lease lapses', async (_case, left) => {
    const { store, idempotencyKey } = storeWith({
      create: jest.fn().mockRejectedValue(uniqueViolation),
      findUnique: jest.fn(() =>
        Promise.resolve({
          requestHash: sameRequest({}),
          state: 'IN_PROGRESS',
          expiresAt: at(left),
        }),
      ),
    });

    await expect(asTenant(() => store.claim('POST /v1/orders', 'K', {}))).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(idempotencyKey.create).toHaveBeenCalledTimes(1);
    expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
  });

  it('passes through an error that is not a lost race', async () => {
    const { store } = storeWith({
      create: jest.fn().mockRejectedValue(new Error('connection reset')),
    });
    await expect(asTenant(() => store.claim('POST /v1/orders', 'K', {}))).rejects.toThrow(
      'connection reset',
    );
  });
});

/**
 * Where the response is stored, and which failure frees the key. The response
 * is written by the work's own transaction, as its last statement (docs/06
 * § 6.8), so a failure to store it is a failure of the work: the transaction
 * rolls back — no order — and the claim is released for a retry. Stored after
 * the commit, the same failure answered 500 for an order that existed. The
 * same faults against the real database and the real order route are
 * `test/idempotency-response-in-transaction.int-spec.ts`.
 */
describe('IdempotencyStore.execute — the response is stored in the work’s transaction', () => {
  function claimedStore() {
    const idempotencyKey = {
      create: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn(),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    const prisma = withTransaction(idempotencyKey);
    const store = new IdempotencyStore(prisma, ENV);
    // The work's own transaction: a delegate of its own, so a write through
    // the store's client instead of `tx` would not count.
    const workTx = { idempotencyKey: { updateMany: jest.fn() } };
    return { store, idempotencyKey, workTx };
  }

  const asTenant = <T>(fn: () => Promise<T>) =>
    runWithContext(
      createSystemContext({ correlationId: 'unit-execute', organizationId: 'ORG-UNIT' }),
      fn,
    );

  const released = {
    where: {
      organizationId: 'ORG-UNIT',
      endpoint: 'POST /v1/products',
      key: 'K',
      claimToken: expect.any(String),
      state: 'IN_PROGRESS',
    },
  };

  it('stores the response through the work’s transaction, on this claim’s own row', async () => {
    const { store, idempotencyKey, workTx } = claimedStore();
    workTx.idempotencyKey.updateMany.mockResolvedValue({ count: 1 });

    const guard = jest.fn(stillVisible);
    const before = Date.now();
    const outcome = await asTenant(() =>
      store.execute(
        'POST /v1/products',
        'K',
        {},
        201,
        async (record) => {
          await record(workTx as never, { id: 'ORD_UNIT' });
          return { id: 'ORD_UNIT' };
        },
        guard,
      ),
    );

    expect(outcome).toEqual({ result: { id: 'ORD_UNIT' }, executed: true });
    expect(workTx.idempotencyKey.updateMany).toHaveBeenCalledWith({
      where: released.where,
      data: {
        state: 'COMPLETED',
        responseStatus: 201,
        responseBody: { id: 'ORD_UNIT' },
        expiresAt: expect.any(Date),
      },
    });
    // The response lives the retention from now — the lease is over.
    const { data } = (
      workTx.idempotencyKey.updateMany.mock.calls[0] as [{ data: { expiresAt: Date } }]
    )[0];
    expect(data.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000);
    // The work ran: there was nothing to replay, so nothing to re-authorize.
    expect(guard).not.toHaveBeenCalled();
    // Nothing through the store's own client: no second, after-commit write.
    expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
  });

  it('a failure to store the response fails the work, and the claim is released', async () => {
    const { store, idempotencyKey, workTx } = claimedStore();
    workTx.idempotencyKey.updateMany.mockRejectedValue(
      new Error('connection reset while recording'),
    );

    await expect(
      asTenant(() =>
        store.execute(
          'POST /v1/products',
          'K',
          {},
          201,
          async (record) => {
            // A real transaction rolls the order back with this rejection.
            await record(workTx as never, { id: 'ORD_UNIT' });
            return { id: 'ORD_UNIT' };
          },
          stillVisible,
        ),
      ),
    ).rejects.toThrow('connection reset while recording');
    expect(idempotencyKey.deleteMany).toHaveBeenCalledWith(released);
  });

  it('a claim lost under the work refuses the commit with a retryable 409', async () => {
    // Expired and purged, perhaps re-taken: completing it would commit a
    // second execution under one key.
    const { store, idempotencyKey, workTx } = claimedStore();
    workTx.idempotencyKey.updateMany.mockResolvedValue({ count: 0 });

    const error = await asTenant(() =>
      store.execute(
        'POST /v1/products',
        'K',
        {},
        201,
        async (record) => {
          await record(workTx as never, { id: 'ORD_UNIT' });
          return { id: 'ORD_UNIT' };
        },
        stillVisible,
      ),
    ).catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({ code: 'CONFLICT', retryAfterSeconds: 1 });
    expect(dump(error)).not.toContain('"K"');
    expect(idempotencyKey.deleteMany).toHaveBeenCalledWith(released);
  });

  it('a work that returns without recording is a defect, and its claim is kept for the retention', async () => {
    const { store, idempotencyKey } = claimedStore();
    idempotencyKey.updateMany.mockResolvedValue({ count: 1 });
    const before = Date.now();

    await expect(
      asTenant(() =>
        store.execute(
          'POST /v1/products',
          'K',
          {},
          201,
          () => Promise.resolve({ id: 'ORD_UNIT' }),
          stillVisible,
        ),
      ),
    ).rejects.toThrow('did not record its response');
    // Released — or left to lapse with its lease — a retry would run the
    // committed work a second time.
    expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
    expect(idempotencyKey.updateMany).toHaveBeenCalledWith({
      where: released.where,
      data: { expiresAt: expect.any(Date) },
    });
    const { data } = (
      idempotencyKey.updateMany.mock.calls[0] as [{ data: { expiresAt: Date } }]
    )[0];
    expect(data.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000);
  });

  it('releases the claim when the work itself fails, so a corrected retry can run', async () => {
    const { store, idempotencyKey, workTx } = claimedStore();
    const work = jest.fn().mockRejectedValue(new Error('insufficient stock'));

    await expect(
      asTenant(() => store.execute('POST /v1/products', 'K', {}, 201, work, stillVisible)),
    ).rejects.toThrow('insufficient stock');
    expect(idempotencyKey.deleteMany).toHaveBeenCalledWith(released);
    expect(workTx.idempotencyKey.updateMany).not.toHaveBeenCalled();
  });

  it('a release that fails too keeps the original error, and logs nothing of the request (#253)', async () => {
    // The domain transaction rolled back and the database is now down: the
    // release fails as well. The caller must get the work's error, not the
    // release's; the claim lapses with its lease.
    const { store, idempotencyKey } = claimedStore();
    idempotencyKey.deleteMany.mockRejectedValue(
      Object.assign(new Error(`Can't reach database server: ${RAW_KEY}`), { code: 'P1001' }),
    );
    const original = RastaError.businessRule('Offer is not available in that quantity');
    const logged = jest.spyOn(NestLogger.prototype, 'error').mockImplementation(() => undefined);

    try {
      const error = await asTenant(() =>
        store.execute(
          'POST /v1/products',
          RAW_KEY,
          { note: 'SENTINEL-body' },
          201,
          () => Promise.reject(original),
          stillVisible,
        ),
      ).catch((thrown: unknown) => thrown);

      expect(error).toBe(original);
      expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);
      expect(logged).toHaveBeenCalledTimes(1);
      expect(logged.mock.calls[0]?.[0]).toEqual({
        endpoint: 'POST /v1/products',
        errorName: 'Error',
        errorCode: 'P1001',
      });
      expect(dump(logged.mock.calls)).not.toContain('SENTINEL');
    } finally {
      logged.mockRestore();
    }
  });

  function storeReplaying(responseBody: unknown, responseStatus = 201) {
    const idempotencyKey = {
      create: jest.fn().mockRejectedValue(uniqueViolation),
      findUnique: jest.fn(() =>
        Promise.resolve({
          requestHash: sameRequest({}),
          state: 'COMPLETED',
          claimToken: null,
          responseStatus,
          responseBody,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        }),
      ),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
    };
    return { store: new IdempotencyStore(withTransaction(idempotencyKey), ENV), idempotencyKey };
  }

  it('a replay runs nothing and stores nothing, once the guard has seen the stored response', async () => {
    const { store, idempotencyKey } = storeReplaying({ id: 'ORD_STORED', private: 'SENTINEL' });
    const work = jest.fn();
    const guard = jest.fn(stillVisible);

    await expect(
      asTenant(() => store.execute('POST /v1/products', 'K', {}, 201, work, guard)),
    ).resolves.toEqual({ result: { id: 'ORD_STORED' }, executed: false });
    expect(guard).toHaveBeenCalledWith({ id: 'ORD_STORED', private: 'SENTINEL' });
    expect(work).not.toHaveBeenCalled();
    expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
  });

  it('a replay the caller may no longer see answers the guard’s refusal, never the stored body (#253)', async () => {
    const { store } = storeReplaying({ id: 'OFFER_STORED', unitPriceMinor: 'SENTINEL-price' }, 200);
    const refusal = RastaError.notFound('Offer', 'OFFER_STORED');

    const error = await asTenant(() =>
      store.execute('PATCH /v1/offers/:id', 'K', {}, 200, jest.fn(), () => Promise.reject(refusal)),
    ).catch((thrown: unknown) => thrown);

    expect(error).toBe(refusal);
    expect(dump(error)).not.toContain('SENTINEL');
  });

  it('checks status before invoking a legacy visibility guard', async () => {
    const { store } = storeReplaying({ id: 'OFFER_STORED' }, 201);
    const guard = jest.fn(stillVisible);
    await expect(
      asTenant(() => store.execute('PATCH /v1/offers/:id', 'K', {}, 200, jest.fn(), guard)),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(guard).not.toHaveBeenCalled();
  });

  it('does not trust result IDs inside the view and returns only the projection', async () => {
    const view = { id: 'OFFER_STORED', resultId: 'UNBOUND', response: 'SENTINEL-price' };
    const { store } = storeReplaying(view, 200);
    const guard = jest.fn(stillVisible);
    await expect(
      asTenant(() => store.execute('PATCH /v1/offers/:id', 'K', {}, 200, jest.fn(), guard)),
    ).resolves.toStrictEqual({ result: { id: 'OFFER_STORED' }, executed: false });
    expect(guard).toHaveBeenCalledWith(view);
  });
});

describe('IdempotencyStore.execute — dispute result identity', () => {
  const endpoint = 'POST /v1/orders/:id/disputes';
  const view = { id: 'ORD_1', status: 'DISPUTED' };
  const original = 'DSP_ORIGINAL';
  type Row = Record<string, unknown>;

  // Recorded by cf0453a with this synthetic request. A writer and reader
  // changing their hash inputs together must still break this test.
  const checksum = '29e3d1fc1348452bb291fabefcee0b0ef91475123d74ad6507b61f0c55e5fe24';
  // Persisted by the Parts writer at 366f3eb for the same request.
  const partsToken =
    'result:v1:DSP_ORIGINAL:6aa6602d0395c1bbe22271027384c1bbb051a4233c4e769170f20fa10b837587';

  function useEnvelope(row: Row): void {
    row.claimToken = '00000000-0000-4000-8000-000000000001';
    row.responseBody = { recordedResponse: view, resultId: original, resultBinding: checksum };
  }

  function dispute() {
    // Deliberately return the same completion even for a crossed lookup.
    // The test checks the evidence independently of the unique index.
    let row: Row | undefined;
    const idempotencyKey = {
      create: async ({ data }: { data: Row }) => {
        if (row) throw uniqueViolation;
        row = data;
      },
      findUnique: jest.fn(async () => row),
      updateMany: jest.fn(async ({ data }: { data: Row }) => {
        row = { ...row, ...data };
        return { count: 1 };
      }),
    };
    const prisma = withTransaction(idempotencyKey);
    const signal = jest.fn();
    const work = jest.fn(async (record: RecordResponse<typeof view>) => {
      await record({ idempotencyKey } as never, view, original);
      return view;
    });
    const guard = jest.fn(async (stored: unknown, resultId?: string): Promise<typeof view> => {
      if (resultId !== original) throw RastaError.notFound('Dispute', original);
      const { id } = await stillVisible(stored);
      if (
        !stored ||
        typeof stored !== 'object' ||
        !('status' in stored) ||
        stored.status !== view.status
      ) {
        throw RastaError.internal('Invalid dispute receipt');
      }
      return { id, status: view.status };
    });
    const invoke = ({
      organizationId = 'ORG_A',
      route = endpoint,
      key = RAW_KEY,
      userId = 'USR_A',
      order = view.id,
    } = {}) =>
      runWithContext(
        createSystemContext({
          correlationId: 'unit-dispute',
          organizationId,
          authType: 'USER',
          userId,
        }),
        async () => {
          // A retry can land on another process with only the persisted row.
          const store = new IdempotencyStore(prisma, ENV);
          const outcome = await store.execute(route, key, targeted(order), 200, work, guard);
          if (outcome.executed) signal();
          return outcome;
        },
      );
    return {
      invoke,
      signal,
      guard,
      work,
      idempotencyKey,
      stored: () => row!,
      completion: () => row!.responseBody as Row,
    };
  }

  it('reauthorizes the original dispute after reopening, strips private fields and signals once', async () => {
    const { invoke, stored, completion, guard, signal, work, idempotencyKey } = dispute();
    await expect(invoke()).resolves.toStrictEqual({ result: view, executed: true });
    expect(stored()).toMatchObject({
      requestHash: '90bc1c6256a1b2bc38a84cd2a1352db9116292ecd621322cd46e286a9e78247b',
      claimToken: 'result:v2:' + original + ':' + checksum,
      responseBody: view,
    });
    await expect(invoke()).resolves.toStrictEqual({ result: view, executed: false });
    useEnvelope(stored());
    const reopened = {
      ...view,
      currentDisputeId: 'DSP_LATER',
      unitPriceMinor: '900',
      note: 'SENTINEL-private',
    };
    completion().recordedResponse = reopened;
    await expect(invoke()).resolves.toStrictEqual({ result: view, executed: false });
    expect(guard).toHaveBeenCalledWith(reopened, original);
    const denied = RastaError.notFound('Dispute', original);
    guard.mockRejectedValueOnce(denied);
    await expect(invoke()).rejects.toBe(denied);
    guard.mockResolvedValueOnce(undefined as never);
    await expect(invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(signal).toHaveBeenCalledTimes(1);
    expect(work).toHaveBeenCalledTimes(1);
    expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
  });

  it.each(['Parts v1', 'Core envelope'])(
    'preserves the %s receipt for rollback across repeated authorized retries',
    async (format) => {
      const { invoke, stored, guard, work, signal, idempotencyKey } = dispute();
      await invoke();
      const row = stored();
      if (format === 'Parts v1') row.claimToken = partsToken;
      else useEnvelope(row);
      const before = JSON.stringify(row);
      for (let retry = 0; retry < 2; retry++) {
        await expect(invoke()).resolves.toStrictEqual({ result: view, executed: false });
        expect(JSON.stringify(stored())).toBe(before);
      }
      expect(guard).toHaveBeenCalledTimes(2);
      expect(guard).toHaveBeenCalledWith(view, original);
      expect(work).toHaveBeenCalledTimes(1);
      expect(signal).toHaveBeenCalledTimes(1);
      expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects damaged or dual evidence even when both bindings are independently valid', async () => {
    const { invoke, stored, guard, work, signal } = dispute();
    await invoke();
    const row = stored();
    row.claimToken = partsToken + 'x';
    await expect(invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    useEnvelope(row);
    row.claimToken = partsToken;
    await expect(invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    const resultId = 'DSP_LATER';
    const digest = hashRequestBody({
      organizationId: 'ORG_A',
      endpoint,
      key: RAW_KEY,
      resultId,
    });
    row.claimToken = 'result:v1:' + resultId + ':' + digest;
    await expect(invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(guard).not.toHaveBeenCalled();
    expect(work).toHaveBeenCalledTimes(1);
    expect(signal).toHaveBeenCalledTimes(1);
  });

  it.each(['plain view', 'bound response'])(
    'rejects damaged claim metadata on a %s before replay, even on repeated retries',
    async (format) => {
      const { invoke, stored, guard, signal, work, idempotencyKey } = dispute();
      await invoke();
      const row = stored();
      if (format === 'bound response') useEnvelope(row);
      const nonce = row.claimToken;
      if (format === 'plain view') {
        row.responseBody = { ...view, resultId: original, unitPriceMinor: '900' };
      }
      for (const token of [`${String(nonce)}:SENTINEL-damaged`, '', 'SENTINEL-truncated']) {
        row.claimToken = token;
        const retry = invoke();
        await expect(retry).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
          message: 'Invalid completion claim token',
        });
        expect(await retry.catch((error: unknown) => dump(error))).not.toContain('SENTINEL');
      }
      expect(guard).not.toHaveBeenCalled();
      expect(work).toHaveBeenCalledTimes(1);
      expect(signal).toHaveBeenCalledTimes(1);
      expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    },
  );

  it.each([{ organizationId: 'ORG_B' }, { route: endpoint + '/resolve' }, { key: 'K2' }])(
    'rejects a completion copied across %j before authorization',
    async (change) => {
      const { invoke, stored, guard, signal, work, idempotencyKey } = dispute();
      await invoke();
      await expect(invoke(change)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      stored().claimToken = partsToken;
      await expect(invoke(change)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      useEnvelope(stored());
      await expect(invoke(change)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(idempotencyKey.findUnique).toHaveBeenCalledWith({
        where: {
          organizationId_endpoint_key: {
            organizationId: change.organizationId ?? 'ORG_A',
            endpoint: change.route ?? endpoint,
            key: change.key ?? RAW_KEY,
          },
        },
      });
      expect(guard).not.toHaveBeenCalled();
      expect(signal).toHaveBeenCalledTimes(1);
      expect(work).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects changed callers, targets, status and result metadata without a second effect', async () => {
    const { invoke, stored, completion, signal, work, guard } = dispute();
    await invoke();
    for (const change of [{ userId: 'USR_B' }, { order: 'ORD_2' }]) {
      await expect(invoke(change)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    }
    for (const responseStatus of [null, 201]) {
      stored().responseStatus = responseStatus;
      await expect(invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    }
    stored().responseStatus = 200;
    useEnvelope(stored());
    const valid = completion();
    for (const change of [
      { resultId: 'DSP_LATER' },
      { resultId: null },
      { resultBinding: 'changed' },
    ]) {
      stored().responseBody = { ...valid, ...change };
      await expect(invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    }
    expect(guard).not.toHaveBeenCalled();
    expect(signal).toHaveBeenCalledTimes(1);
    expect(work).toHaveBeenCalledTimes(1);
  });
});

describe('hashRequestBody — every own key, whatever its name (#194)', () => {
  // JSON.parse makes the name an own key, as the request body parser does.
  const body = (name: string, x: number): unknown =>
    JSON.parse(`{"note":"n","details":{"${name}":{"x":${x}}}}`);

  it.each(['__proto__', 'constructor'])(
    'tells bodies apart that differ only under a %s key',
    (name) => {
      expect(hashRequestBody(body(name, 1))).not.toBe(hashRequestBody(body(name, 2)));
      expect(hashRequestBody(body(name, 1))).toBe(hashRequestBody(body(name, 1)));
    },
  );

  it('tells a body with a __proto__ key from the same body without it', () => {
    expect(hashRequestBody(JSON.parse('{"a":1,"__proto__":{"b":2}}'))).not.toBe(
      hashRequestBody({ a: 1 }),
    );
  });
});
