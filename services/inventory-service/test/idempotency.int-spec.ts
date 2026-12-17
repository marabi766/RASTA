import { createSystemContext, runWithContext } from '@rasta/nest-common';
import type { PrismaClient } from '../src/generated/prisma';
import { PrismaClient as Owner } from '../src/generated/prisma';
import { PrismaService } from '../src/prisma/prisma.service';
import { databaseClock } from '../src/shared/clock';
import { IdempotencyStore, hashRequest, idempotentRequest } from '../src/shared/idempotency';
import { CREATE_WAREHOUSE_ENDPOINT } from '../src/warehouse/warehouse.controller';
import { WarehouseService } from '../src/warehouse/warehouse.service';
import { actor, client, key, orgAdmin, seedStock, startApi, type ApiHarness } from './api-helpers';
import {
  TEST_POOL_CONNECTIONS,
  cleanup,
  databaseUrl,
  expectReconciled,
  newOrganizationId,
  ownerDatabaseUrl,
  runtimeClient,
} from './helpers';

/**
 * Idempotent commands (docs/06 § 6.8; ADR-056 plan step 4): one key, one effect — the same
 * request replays the first answer and moves nothing again; another request under the key is
 * refused; concurrent duplicates make one effect; and a key whose record has expired still cannot
 * apply its command a second time (the `command_key_hash` backstop).
 */
describe('idempotent stock commands', () => {
  let api: ApiHarness;
  let raw: PrismaClient;
  const organizations: string[] = [];

  const org = (): string => {
    const id = newOrganizationId();
    organizations.push(id);
    return id;
  };
  const movementsOf = async (stockItemId: string) =>
    Number(
      (
        await raw.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM "stock_movement" WHERE "stock_item_id" = ${stockItemId}`
      )[0]?.n,
    );

  beforeAll(async () => {
    api = await startApi();
    raw = runtimeClient();
  });

  afterAll(async () => {
    await cleanup(organizations);
    await raw.$disconnect();
    await api.close();
  });

  it('replays a warehouse through JSONB and PostGIS and refuses a substituted response', async () => {
    const organizationId = org();
    const owner = client(api, orgAdmin(organizationId));
    const k = key();
    const body = { name: 'انبار نمونه', location: { latitude: 35.6892, longitude: 51.389 } };
    const first = await owner.createWarehouse(body, k);
    expect(first.status).toBe(201);
    const retry = await owner.createWarehouse(body, k);
    expect(retry.status).toBe(201);
    expect(retry.body).toStrictEqual(first.body);
    expect(retry.body).not.toHaveProperty('createdBy');

    const second = await owner.createWarehouse(body, key());
    expect(second.status).toBe(201);
    expect(second.body.id).not.toBe(first.body.id);
    const changed = await raw.idempotencyKey.updateMany({
      where: { organizationId, endpoint: CREATE_WAREHOUSE_ENDPOINT, key: k },
      data: { responseBody: second.body },
    });
    expect(changed.count).toBe(1);
    const rejected = await owner.createWarehouse(body, k);
    expect(rejected.status).toBe(500);
    expect(JSON.stringify(rejected.body)).not.toContain(body.name);
    expect(await raw.warehouse.count({ where: { organizationId } })).toBe(2);
    expect(
      await raw.outboxMessage.count({ where: { organizationId, eventName: 'WAREHOUSE_CREATED' } }),
    ).toBe(2);
  });

  it('replays the same request’s answer and moves nothing again', async () => {
    const a = org();
    const { stockItemId, warehouseId, productId } = await seedStock(api, a, 5);
    const owner = client(api, orgAdmin(a));
    const k = key();

    const first = await owner.receive(warehouseId, 3, productId, k);
    const again = await owner.receive(warehouseId, 3, productId, k);
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect((await owner.stockItem(stockItemId)).body.onHandQuantity).toBe(8);
    expect(await movementsOf(stockItemId)).toBe(2);

    const reserveKey = key();
    const reserved = await owner.reserve([{ stockItemId, quantity: 2 }], {}, reserveKey);
    const replayed = await owner.reserve([{ stockItemId, quantity: 2 }], {}, reserveKey);
    expect(replayed.body).toEqual(reserved.body);
    expect((await owner.stockItem(stockItemId)).body.reservedQuantity).toBe(2);
  });

  it('replays historical receipts and adjustments after later stock changes', async () => {
    const a = org();
    const { stockItemId, warehouseId, productId } = await seedStock(api, a, 5);
    const owner = client(api, orgAdmin(a));
    const receiveKey = key();
    const adjustKey = key();
    const receipt = await owner.receive(warehouseId, 3, productId, receiveKey);
    expect(receipt.status).toBe(201);
    expect((await owner.reserve([{ stockItemId, quantity: 2 }])).status).toBe(201);
    const adjustment = await owner.adjust(stockItemId, -1, adjustKey);
    expect(adjustment.status).toBe(201);
    expect((await owner.adjust(stockItemId, 4)).status).toBe(201);

    const receivedAgain = await owner.receive(warehouseId, 3, productId, receiveKey);
    const adjustedAgain = await owner.adjust(stockItemId, -1, adjustKey);
    expect(receivedAgain.status).toBe(201);
    expect(receivedAgain.body).toEqual(receipt.body);
    expect(adjustedAgain.status).toBe(201);
    expect(adjustedAgain.body).toEqual(adjustment.body);
    expect(await raw.stockMovement.count({ where: { organizationId: a, stockItemId } })).toBe(5);
    await expectReconciled(raw, [a]);
  });

  it.each(['issue', 'release'] as const)(
    'replays reserve and %s after the terminal transition with one movement each',
    async (kind) => {
      const a = org();
      const { stockItemId } = await seedStock(api, a, 5);
      const owner = client(api, orgAdmin(a));
      const reserveKey = key();
      const endKey = key();
      const lines = [{ stockItemId, quantity: 2 }];
      const reserved = await owner.reserve(lines, {}, reserveKey);
      expect(reserved.status).toBe(201);
      const id = reserved.body.reservations[0].id;
      const ended = await owner[kind](id, endKey);
      expect(ended.status).toBe(200);
      expect(await owner.reserve(lines, {}, reserveKey)).toMatchObject({
        status: 201,
        body: reserved.body,
      });
      expect(await owner[kind](id, endKey)).toMatchObject({ status: 200, body: ended.body });
      expect(
        await raw.stockMovement.count({
          where: { organizationId: a, stockItemId, reservationId: id },
        }),
      ).toBe(2);
      await expectReconciled(raw, [a]);
    },
  );

  it('refuses the same key with another request (409 IDEMPOTENCY_KEY_REUSED)', async () => {
    const a = org();
    const { stockItemId } = await seedStock(api, a, 5);
    const owner = client(api, orgAdmin(a));
    const k = key();
    expect((await owner.adjust(stockItemId, 1, k)).status).toBe(201);
    const other = await owner.adjust(stockItemId, 2, k);
    expect(other.status).toBe(409);
    expect(other.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await owner.stockItem(stockItemId)).body.onHandQuantity).toBe(6);
  });

  it('makes one effect of ten concurrent duplicates', async () => {
    const a = org();
    const { stockItemId } = await seedStock(api, a, 20);
    const owner = client(api, orgAdmin(a));
    const k = key();

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => owner.reserve([{ stockItemId, quantity: 3 }], {}, k)),
    );
    const succeeded = responses.filter((response) => response.status === 201);
    // Each duplicate either waited for the first and replayed its answer, or was told to retry.
    for (const response of responses) expect([201, 409]).toContain(response.status);
    expect(succeeded.length).toBeGreaterThanOrEqual(1);
    const ids = new Set(succeeded.map((response) => response.body.reservations[0].id));
    expect(ids.size).toBe(1);
    expect((await owner.stockItem(stockItemId)).body.reservedQuantity).toBe(3);
    await expectReconciled(raw, [a]);
  });

  it('never applies a key twice, even after its record expired (the domain backstop)', async () => {
    const a = org();
    const { stockItemId } = await seedStock(api, a, 5);
    const owner = client(api, orgAdmin(a));
    const k = key();
    expect((await owner.adjust(stockItemId, 1, k)).status).toBe(201);

    // The 24-hour record is gone, as the upkeep timer removes it.
    const store = new Owner({ datasources: { db: { url: ownerDatabaseUrl() } } });
    try {
      await store.idempotencyKey.deleteMany({ where: { organizationId: a } });
    } finally {
      await store.$disconnect();
    }

    const late = await owner.adjust(stockItemId, 1, k);
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await owner.stockItem(stockItemId)).body.onHandQuantity).toBe(6);
    expect(await movementsOf(stockItemId)).toBe(2);
  });

  it('frees the key of a refused command, so the corrected retry runs', async () => {
    const a = org();
    const { stockItemId, warehouseId, productId } = await seedStock(api, a, 1);
    const owner = client(api, orgAdmin(a));
    const k = key();
    expect((await owner.reserve([{ stockItemId, quantity: 3 }], {}, k)).status).toBe(422);
    await owner.receive(warehouseId, 5, productId);
    expect((await owner.reserve([{ stockItemId, quantity: 3 }], {}, k)).status).toBe(201);
  });

  describe('a claim another request left behind', () => {
    const userId = 'USR-IDEM-HOLDER1';
    const asUser = (organizationId: string) =>
      client(api, actor(organizationId, ['ORGANIZATION_ADMIN'], { rastaUserId: userId }));

    async function plant(
      organizationId: string,
      endpoint: string,
      k: string,
      body: unknown,
      expiresAt: Date,
    ): Promise<void> {
      const store = new Owner({ datasources: { db: { url: ownerDatabaseUrl() } } });
      try {
        await store.idempotencyKey.create({
          data: {
            organizationId,
            endpoint,
            key: k,
            requestHash: hashRequest({ caller: userId, body }),
            claimToken: `planted-${key()}`,
            state: 'IN_PROGRESS',
            expiresAt,
          },
        });
      } finally {
        await store.$disconnect();
      }
    }

    it('is taken over once its lease has lapsed', async () => {
      const a = org();
      const { stockItemId } = await seedStock(api, a, 5);
      const k = key();
      const body = { stockItemId, quantityDelta: 2 };
      await plant(a, 'POST /v1/stock/adjustments', k, body, new Date(Date.now() - 1000));
      const taken = await asUser(a).adjust(stockItemId, 2, k);
      expect(taken.status).toBe(201);
      expect(taken.body.stockItem.onHandQuantity).toBe(7);
    });

    it('is waited for while live, then answered 409 CONFLICT with Retry-After', async () => {
      const a = org();
      const { stockItemId } = await seedStock(api, a, 5);
      const k = key();
      const body = { stockItemId, quantityDelta: 2 };
      await plant(a, 'POST /v1/stock/adjustments', k, body, new Date(Date.now() + 60_000));
      const waiting = await asUser(a).adjust(stockItemId, 2, k);
      expect(waiting.status).toBe(409);
      expect(waiting.body.code).toBe('CONFLICT');
      expect(waiting.headers['retry-after']).toBe('1');
      expect((await asUser(a).stockItem(stockItemId)).body.onHandQuantity).toBe(5);
    });
  });

  /**
   * Every connection of `prisma`'s pool, held by an open transaction until released. Returns only
   * once each holder is **inside** its transaction — its connection checked out and `BEGIN` run —
   * so whatever asks for a connection afterwards finds the pool exhausted, however long the pool
   * took to connect. A fixed sleep cannot promise that: a fresh client's first transaction took
   * 117–207 ms to begin on an idle machine and 189–563 ms on a busy one, and a claim that got the
   * connection first ran its work.
   */
  async function occupyPool(
    prisma: PrismaService,
    connections: number,
  ): Promise<() => Promise<void>> {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let started = 0;
    let allStarted: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      allStarted = resolve;
    });
    const holders = Array.from({ length: connections }, () =>
      prisma.transaction(
        async () => {
          started += 1;
          if (started === connections) allStarted();
          await gate;
        },
        { timeoutMs: 30_000, maxWaitMs: 10_000 },
      ),
    );
    // A holder that cannot start fails the test here rather than leaving it waiting.
    await Promise.race([ready, Promise.all(holders)]);
    return async () => {
      open();
      await Promise.all(holders);
    };
  }

  it('answers a claim that cannot get a connection (the pool exhausted) 409 CONFLICT with Retry-After, never a 500', async () => {
    const a = org();
    // One connection, held by another transaction for longer than the claim's whole budget.
    const url = new URL(databaseUrl());
    url.searchParams.set('connection_limit', '1');
    const narrow = new PrismaService(url.toString());
    const store = new IdempotencyStore(
      narrow,
      {
        INVENTORY_IDEMPOTENCY_TTL_HOURS: 24,
        INVENTORY_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 120,
        INVENTORY_CLOCK_SKEW_SECONDS: 30,
      },
      () => undefined,
      databaseClock,
    );
    const release = await occupyPool(narrow, 1);
    try {
      const work = jest.fn();
      const context = createSystemContext({
        correlationId: key(),
        organizationId: a,
        userId: 'USR-IDEM-POOL0001',
      });
      const outcome = await runWithContext(context, () =>
        store.execute(
          'POST /v1/stock/adjustments',
          idempotentRequest({ 'idempotency-key': key() }),
          { n: 1 },
          201,
          work,
          jest.fn(),
        ),
      ).catch((error: unknown) => error);

      expect(outcome).toMatchObject({ code: 'CONFLICT', retryAfterSeconds: 1 });
      expect(work).not.toHaveBeenCalled();
    } finally {
      await release();
      await narrow.stop();
    }
    expect(await raw.idempotencyKey.count({ where: { organizationId: a } })).toBe(0);
  }, 30_000);

  /**
   * Codex round 2, finding 2: creating a warehouse opened its own transaction, outside the
   * translation every stock command's goes through — a pool with no connection left once the
   * key was claimed was a 500, with no Retry-After.
   */
  describe('a warehouse whose transaction cannot get a connection after its key was claimed', () => {
    let quick: ApiHarness;

    beforeAll(async () => {
      quick = await startApi({ INVENTORY_LOCK_TIMEOUT_MS: '300' });
    });

    afterAll(async () => {
      await quick.close();
    });

    it('is answered 409 CONFLICT with Retry-After: no warehouse, no event, and the key free for the retry', async () => {
      const a = org();
      const owner = client(quick, orgAdmin(a));
      const service = quick.app.get(WarehouseService);
      const create = service.create.bind(service);
      let claimedBefore = -1;
      const spy = jest.spyOn(service, 'create').mockImplementationOnce(async (dto, fence) => {
        // The claim is committed by now; only the warehouse's own transaction is left to run.
        claimedBefore = await raw.idempotencyKey.count({
          where: { organizationId: a, state: 'IN_PROGRESS' },
        });
        const release = await occupyPool(quick.prisma, TEST_POOL_CONNECTIONS);
        try {
          return await create(dto, fence);
        } finally {
          await release();
        }
      });
      const k = key();
      try {
        const refused = await owner.createWarehouse({ name: 'Pool warehouse' }, k);
        expect(claimedBefore).toBe(1);
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('CONFLICT');
        expect(refused.headers['retry-after']).toBe('1');
      } finally {
        spy.mockRestore();
      }
      expect(await raw.warehouse.count({ where: { organizationId: a } })).toBe(0);
      expect(await raw.outboxMessage.count({ where: { organizationId: a } })).toBe(0);
      // The claim was released with the refusal: the same key runs the retry.
      expect(await raw.idempotencyKey.count({ where: { organizationId: a } })).toBe(0);

      const retried = await owner.createWarehouse({ name: 'Pool warehouse' }, k);
      expect(retried.status).toBe(201);
      expect(await raw.warehouse.count({ where: { organizationId: a } })).toBe(1);
      expect(
        await raw.outboxMessage.count({
          where: { organizationId: a, eventName: 'WAREHOUSE_CREATED' },
        }),
      ).toBe(1);
    }, 30_000);
  });

  it('purges expired records by age alone', async () => {
    const a = org();
    const { stockItemId } = await seedStock(api, a, 1);
    await client(api, orgAdmin(a)).adjust(stockItemId, 1);
    const store = new Owner({ datasources: { db: { url: ownerDatabaseUrl() } } });
    try {
      await store.idempotencyKey.updateMany({
        where: { organizationId: a },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
    } finally {
      await store.$disconnect();
    }
    expect(await api.app.get(IdempotencyStore).purgeExpired()).toBeGreaterThanOrEqual(2);
    expect(await raw.idempotencyKey.count({ where: { organizationId: a } })).toBe(0);
  });

  it('keeps the same key of two organizations apart', async () => {
    const a = org();
    const b = org();
    const one = await seedStock(api, a, 1);
    const two = await seedStock(api, b, 1);
    const k = key();
    expect((await client(api, orgAdmin(a)).adjust(one.stockItemId, 1, k)).status).toBe(201);
    expect((await client(api, orgAdmin(b)).adjust(two.stockItemId, 1, k)).status).toBe(201);
  });

  it('stores no raw key in a domain table or an event (S-09)', async () => {
    const a = org();
    const { stockItemId } = await seedStock(api, a, 2);
    const k = `visible-${key()}`;
    await client(api, orgAdmin(a)).reserve([{ stockItemId, quantity: 1 }], {}, k);
    const leaks = await raw.$queryRaw<{ n: bigint }[]>`
      SELECT (SELECT count(*) FROM "stock_movement" m WHERE m::text LIKE ${`%${k}%`})
           + (SELECT count(*) FROM "stock_reservation" r WHERE r::text LIKE ${`%${k}%`})
           + (SELECT count(*) FROM "outbox_message" o WHERE o::text LIKE ${`%${k}%`}) AS n`;
    expect(Number(leaks[0]?.n)).toBe(0);
  });
});
