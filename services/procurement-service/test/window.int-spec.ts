import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { eventEnvelopeSchema } from '@rasta/contracts';
import { DemandRepository } from '../src/demand/demand.repository';
import { demandIdsDigest } from '../src/events/events';
import { PrismaClient } from '../src/generated/prisma';
import { buyer, client, key, startApi, TestClock, type ApiHarness } from './api-helpers';
import { cleanup, databaseUrl, newOrganizationId, newProductId } from './helpers';

/**
 * The window of an aggregation, deterministically (ADR-070 § 2 and Compliance): no sleep, the
 * database clock pinned where the service reads it — after the aggregation's row lock.
 *
 * - A demand at `closesAt − 1 ms` joins; at `closesAt` exactly it does not: it ends the window
 *   (READY, EXTEND, REFER or CLOSE by the window's own snapshot, or LAPSED with nothing left) and
 *   joins the window that follows, in one transaction with every event.
 * - A demand that waits on the window's lock past its end sees that it did: the clock is read
 *   after the lock.
 * - Two first demands at once make one window; many make one window with the exact total.
 * - Withdrawing is refused once the window has ended, by the clock even while the status is OPEN.
 */
const HOUR = 3_600_000;
const MAX_QUANTITY = 2_147_483_647;
const T0 = new Date('2031-03-01T08:00:00.000Z');

describe('the window of an aggregation', () => {
  const organizations: string[] = [];
  const org = (): string => {
    const id = newOrganizationId();
    organizations.push(id);
    return id;
  };
  const harnesses: ApiHarness[] = [];

  /** An API whose clock this suite pins, with the given window settings. */
  async function api(settings: {
    hours?: number;
    min?: number;
    policy?: 'EXTEND' | 'REFER' | 'CLOSE';
    maxLiveDemands?: number;
  }) {
    const clock = new TestClock();
    const harness = await startApi(
      {
        PROCUREMENT_AGGREGATION_WINDOW_HOURS: String(settings.hours ?? 24),
        PROCUREMENT_AGGREGATION_MIN_QUANTITY: String(settings.min ?? 0),
        PROCUREMENT_AGGREGATION_SHORTFALL_POLICY: settings.policy ?? 'EXTEND',
        PROCUREMENT_WINDOW_MAX_LIVE_DEMANDS: String(settings.maxLiveDemands ?? 5_000),
      },
      { clock },
    );
    harnesses.push(harness);
    return { harness, clock };
  }

  /** The events of one window's stream (its partition key), in stream order (ADR-051 B3). */
  const streamOf = async (harness: ApiHarness, organizationId: string, aggregationId: string) =>
    (
      await harness.prisma.client.outboxMessage.findMany({
        where: { organizationId, partitionKey: aggregationId },
        orderBy: { streamSeq: 'asc' },
      })
    ).map((row) => eventEnvelopeSchema.parse(row.payload).eventName);

  const lastEvent = async (harness: ApiHarness, organizationId: string, eventName: string) => {
    const rows = await harness.prisma.client.outboxMessage.findMany({
      where: { organizationId, eventName },
      orderBy: { createdAt: 'desc' },
      take: 1,
    });
    return eventEnvelopeSchema.parse(rows[0]?.payload).payload as Record<string, unknown>;
  };

  afterAll(async () => {
    await cleanup(organizations);
    for (const harness of harnesses) await harness.close();
  });

  it('a demand at closesAt − 1 ms joins; at closesAt it ends the window READY and opens the next', async () => {
    const { harness, clock } = await api({ hours: 24, min: 0 });
    const a = org();
    const as = client(harness, buyer(a));
    const productId = newProductId();

    clock.set(T0);
    const first = await as.submit({ productId, quantity: 2 });
    const window = first.body.aggregationId as string;

    clock.set(new Date(T0.getTime() + 24 * HOUR - 1));
    const last = await as.submit({ productId, quantity: 3 });
    expect(last.body.aggregationId).toBe(window);

    clock.set(new Date(T0.getTime() + 24 * HOUR));
    const late = await as.submit({ productId, quantity: 5 });
    expect(late.status).toBe(201);
    expect(late.body.aggregationId).not.toBe(window);

    const ended = await as.aggregation(window);
    expect(ended.body).toMatchObject({
      status: 'READY',
      totalQuantity: 5,
      demandCount: 2,
      closedAt: new Date(T0.getTime() + 24 * HOUR).toISOString(),
    });
    const next = await as.aggregation(late.body.aggregationId);
    expect(next.body).toMatchObject({
      status: 'OPEN',
      totalQuantity: 5,
      demandCount: 1,
      openedAt: new Date(T0.getTime() + 24 * HOUR).toISOString(),
      closesAt: new Date(T0.getTime() + 48 * HOUR).toISOString(),
    });
    // The demands of the window it ended stay SUBMITTED: READY freezes them, it does not end them.
    expect((await as.demand(first.body.id)).body.status).toBe('SUBMITTED');

    expect(await streamOf(harness, a, window)).toEqual([
      'DEMAND_SUBMITTED',
      'DEMAND_SUBMITTED',
      'DEMAND_AGGREGATED',
    ]);
    expect(await streamOf(harness, a, late.body.aggregationId)).toEqual(['DEMAND_SUBMITTED']);
    expect(await lastEvent(harness, a, 'DEMAND_AGGREGATED')).toMatchObject({
      aggregationId: window,
      demandCount: 2,
      demandIdsSha256: demandIdsDigest([first.body.id, last.body.id]),
      totalQuantity: 5,
      settingVersion: null,
    });
    expect(await lastEvent(harness, a, 'DEMAND_SUBMITTED')).toMatchObject({
      demandId: late.body.id,
      aggregationOpened: true,
    });
  });

  it('EXTEND moves a short window on by its own length, as many times as it is late, and the demand joins it', async () => {
    const { harness, clock } = await api({ hours: 10, min: 100, policy: 'EXTEND' });
    const a = org();
    const as = client(harness, buyer(a));
    const productId = newProductId();

    clock.set(T0);
    const first = await as.submit({ productId, quantity: 1 });
    // 25 hours later: the window ended 15 hours ago — two more lengths reach past now.
    clock.set(new Date(T0.getTime() + 25 * HOUR));
    const late = await as.submit({ productId, quantity: 1 });

    expect(late.body.aggregationId).toBe(first.body.aggregationId);
    const window = await as.aggregation(first.body.aggregationId);
    expect(window.body).toMatchObject({
      status: 'OPEN',
      totalQuantity: 2,
      demandCount: 2,
      extensionCount: 2,
      closesAt: new Date(T0.getTime() + 30 * HOUR).toISOString(),
    });
    expect(await lastEvent(harness, a, 'AGGREGATION_WINDOW_EXTENDED')).toMatchObject({
      previousClosesAt: new Date(T0.getTime() + 10 * HOUR).toISOString(),
      closesAt: new Date(T0.getTime() + 30 * HOUR).toISOString(),
      windows: 2,
      extensionCount: 2,
      totalQuantity: 1,
    });
  });

  it('rolls back EXTEND and its event on a changed reread, then accepts the same key once', async () => {
    const { harness, clock } = await api({ hours: 24, min: 100, policy: 'EXTEND' });
    const a = org();
    const as = client(harness, buyer(a));
    const productId = newProductId();
    clock.set(T0);
    const first = await as.submit({ productId, quantity: 11 }).expect(201);
    const id = first.body.aggregationId as string;
    const before = (await as.aggregation(id).expect(200)).body;
    const k = key();
    const submit = () => as.submit({ productId, quantity: 1 }, k);
    clock.set(new Date(T0.getTime() + 24 * HOUR));

    const repository = harness.app.get(DemandRepository);
    const read = repository.aggregationAfter.bind(repository);
    const reread = jest
      .spyOn(repository, 'aggregationAfter')
      .mockImplementationOnce(async (...args) => ({
        ...(await read(...args)),
        totalQuantity: 2n,
        closesAt: new Date(T0.getTime() + 25 * HOUR),
      }));
    try {
      const failed = await submit().expect(500);
      expect(failed.body.code).toBe('INTERNAL_ERROR');
      expect(reread).toHaveBeenCalledTimes(1);
    } finally {
      reread.mockRestore();
    }

    expect((await as.aggregation(id).expect(200)).body).toEqual(before);
    expect(await streamOf(harness, a, id)).toEqual(['DEMAND_SUBMITTED']);
    const accepted = await submit().expect(201);
    await submit().expect(201, accepted.body);
    expect((await as.aggregation(id).expect(200)).body).toMatchObject({
      totalQuantity: 12,
      demandCount: 2,
      extensionCount: 1,
      closesAt: new Date(T0.getTime() + 48 * HOUR).toISOString(),
    });
    expect(await streamOf(harness, a, id)).toEqual([
      'DEMAND_SUBMITTED',
      'AGGREGATION_WINDOW_EXTENDED',
      'DEMAND_SUBMITTED',
    ]);
  });

  it.each([
    ['READY', 'CLOSE', 5, 'DEMAND_AGGREGATED'],
    ['REFERRED', 'REFER', 10, 'AGGREGATION_REFERRED'],
    ['LAPSED', 'CLOSE', 10, 'AGGREGATION_LAPSED'],
  ] as const)(
    'rolls back a corrupt %s reread, then commits the same key once',
    async (status, policy, min, eventName) => {
      const { harness, clock } = await api({ hours: 24, min, policy });
      const organizationId = org();
      const as = client(harness, buyer(organizationId));
      const productId = newProductId();
      clock.set(T0);
      const first = await as.submit({ productId, quantity: 5 }).expect(201);
      const id = first.body.aggregationId as string;
      const stored = () =>
        runWithContext(
          createSystemContext({
            correlationId: key(),
            organizationId,
            organizationIds: [organizationId],
          }),
          async () =>
            harness.prisma.client.demandAggregation.findFirstOrThrow({
              where: { organizationId, id },
            }),
        );
      const before = await stored();
      const k = key();
      const submit = () => as.submit({ productId, quantity: 1 }, k);
      clock.set(new Date(T0.getTime() + 24 * HOUR));

      const repository = harness.app.get(DemandRepository);
      const read = repository.aggregationAfter.bind(repository);
      const reread = jest
        .spyOn(repository, 'aggregationAfter')
        .mockImplementationOnce(async (...args) => ({
          ...(await read(...args)),
          ...(status === 'READY'
            ? { productId: newProductId(), totalQuantity: 500n, settingVersion: 2 }
            : status === 'REFERRED'
              ? { endDigestState: null }
              : { demandsToFollow: 0 }),
        }));
      try {
        const failed = await submit().expect(500);
        expect(failed.body.code).toBe('INTERNAL_ERROR');
        expect(reread).toHaveBeenCalledTimes(1);
      } finally {
        reread.mockRestore();
      }

      expect(await stored()).toEqual(before);
      expect((await as.demand(first.body.id).expect(200)).body).toMatchObject({
        status: 'SUBMITTED',
        version: 1,
      });
      expect(await streamOf(harness, organizationId, id)).toEqual(['DEMAND_SUBMITTED']);

      const accepted = await submit().expect(201);
      await submit().expect(201, accepted.body);
      expect(accepted.body.aggregationId).not.toBe(id);
      expect(await stored()).toMatchObject({
        status,
        productId,
        totalQuantity: 5n,
        demandCount: 1,
        version: before.version + 1,
        demandsToFollow: 0,
        endDigestState: null,
        demandIdsSha256: demandIdsDigest([first.body.id]),
      });
      expect((await as.demand(first.body.id).expect(200)).body).toMatchObject(
        status === 'READY' ? { status: 'SUBMITTED', version: 1 } : { status, version: 2 },
      );
      expect(await streamOf(harness, organizationId, id)).toEqual(['DEMAND_SUBMITTED', eventName]);
      expect(await streamOf(harness, organizationId, accepted.body.aggregationId)).toEqual([
        'DEMAND_SUBMITTED',
      ]);
    },
  );

  it('REFER ends a short window and its demands REFERRED — a fact only — and the late demand opens a new one', async () => {
    const { harness, clock } = await api({ hours: 10, min: 100, policy: 'REFER' });
    const a = org();
    const as = client(harness, buyer(a));
    const productId = newProductId();

    clock.set(T0);
    const first = await as.submit({ productId, quantity: 4 });
    clock.set(new Date(T0.getTime() + 10 * HOUR));
    const late = await as.submit({ productId, quantity: 1 });

    expect(late.body.aggregationId).not.toBe(first.body.aggregationId);
    expect((await as.aggregation(first.body.aggregationId)).body).toMatchObject({
      status: 'REFERRED',
      totalQuantity: 4,
    });
    expect((await as.demand(first.body.id)).body).toMatchObject({ status: 'REFERRED', version: 2 });
    expect(await lastEvent(harness, a, 'AGGREGATION_REFERRED')).toMatchObject({
      demandCount: 1,
      demandIdsSha256: demandIdsDigest([first.body.id]),
      totalQuantity: 4,
    });
  });

  it('CLOSE ends a short window and its demands LAPSED', async () => {
    const { harness, clock } = await api({ hours: 10, min: 100, policy: 'CLOSE' });
    const a = org();
    const as = client(harness, buyer(a));
    const productId = newProductId();

    clock.set(T0);
    const first = await as.submit({ productId, quantity: 4 });
    clock.set(new Date(T0.getTime() + 11 * HOUR));
    await as.submit({ productId, quantity: 1 });

    expect((await as.aggregation(first.body.aggregationId)).body.status).toBe('LAPSED');
    expect((await as.demand(first.body.id)).body.status).toBe('LAPSED');
    expect(await lastEvent(harness, a, 'AGGREGATION_LAPSED')).toMatchObject({
      demandCount: 1,
      demandIdsSha256: demandIdsDigest([first.body.id]),
      reasonCode: 'SHORTFALL_CLOSED',
    });
  });

  it('a window left with no live demand lapses at its end, whatever the policy', async () => {
    const { harness, clock } = await api({ hours: 10, min: 0, policy: 'EXTEND' });
    const a = org();
    const as = client(harness, buyer(a));
    const productId = newProductId();

    clock.set(T0);
    const only = await as.submit({ productId, quantity: 4 });
    clock.set(new Date(T0.getTime() + HOUR));
    expect((await as.withdraw(only.body.id, 1)).status).toBe(200);
    // Still OPEN with nothing in it: a demand within the window would still join it.
    expect((await as.aggregation(only.body.aggregationId)).body).toMatchObject({
      status: 'OPEN',
      demandCount: 0,
    });

    clock.set(new Date(T0.getTime() + 10 * HOUR));
    const late = await as.submit({ productId, quantity: 1 });
    expect(late.body.aggregationId).not.toBe(only.body.aggregationId);
    expect((await as.aggregation(only.body.aggregationId)).body).toMatchObject({
      status: 'LAPSED',
      totalQuantity: 0,
    });
    expect((await as.demand(only.body.id)).body.status).toBe('WITHDRAWN');
    expect(await lastEvent(harness, a, 'AGGREGATION_LAPSED')).toMatchObject({
      demandCount: 0,
      demandIdsSha256: demandIdsDigest([]),
      reasonCode: 'NO_LIVE_DEMAND',
    });
  });

  it('holds a window’s total to MAX_QUANTITY: exactly it joins, one unit more is 422 AGGREGATION_QUANTITY_LIMIT_EXCEEDED and writes nothing', async () => {
    const { harness, clock } = await api({ hours: 10 });
    const a = org();
    const as = client(harness, buyer(a));
    const productId = newProductId();

    clock.set(T0);
    const first = await as.submit({ productId, quantity: MAX_QUANTITY - 1 });
    const last = await as.submit({ productId, quantity: 1 });
    expect(last.status).toBe(201);
    const full = await as.aggregation(first.body.aggregationId);
    expect(full.body).toMatchObject({ totalQuantity: MAX_QUANTITY, demandCount: 2 });

    const refused = await as.submit({ productId, quantity: 1 });
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('BUSINESS_RULE_VIOLATION');
    expect(refused.body.details).toEqual([
      expect.objectContaining({ path: 'submission', code: 'AGGREGATION_QUANTITY_LIMIT_EXCEEDED' }),
    ]);
    expect((await as.aggregation(first.body.aggregationId)).body).toEqual(full.body);
    const raw = new PrismaClient({ datasources: { db: { url: databaseUrl() } } });
    try {
      const [row] = await raw.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM demand_request WHERE organization_id = ${a}`;
      expect(row!.n).toBe(2n);
    } finally {
      await raw.$disconnect();
    }
    expect(await streamOf(harness, a, first.body.aggregationId)).toEqual([
      'DEMAND_SUBMITTED',
      'DEMAND_SUBMITTED',
    ]);
  });

  it('a demand past the limit after the window ended leaves that window as it was; READY then opens a new window it fits in', async () => {
    const extend = await api({ hours: 10, min: MAX_QUANTITY, policy: 'EXTEND' });
    const a = org();
    const asA = client(extend.harness, buyer(a));
    const productA = newProductId();
    extend.clock.set(T0);
    const short = await asA.submit({ productId: productA, quantity: MAX_QUANTITY - 1 });
    const before = await asA.aggregation(short.body.aggregationId);

    // EXTEND would keep the same window: the demand would take it past the limit, so the whole
    // transaction — the extension included — is refused.
    extend.clock.set(new Date(T0.getTime() + 10 * HOUR));
    const refused = await asA.submit({ productId: productA, quantity: 2 });
    expect(refused.status).toBe(422);
    expect(refused.body.details).toEqual([
      expect.objectContaining({ code: 'AGGREGATION_QUANTITY_LIMIT_EXCEEDED' }),
    ]);
    expect((await asA.aggregation(short.body.aggregationId)).body).toEqual(before.body);
    expect(await streamOf(extend.harness, a, short.body.aggregationId)).toEqual([
      'DEMAND_SUBMITTED',
    ]);

    // READY ends the full window and the late demand opens the next one, which it fits in.
    const ready = await api({ hours: 10, min: 0 });
    const b = org();
    const asB = client(ready.harness, buyer(b));
    const productB = newProductId();
    ready.clock.set(T0);
    const full = await asB.submit({ productId: productB, quantity: MAX_QUANTITY });
    ready.clock.set(new Date(T0.getTime() + 10 * HOUR));
    const next = await asB.submit({ productId: productB, quantity: 1 });
    expect(next.status).toBe(201);
    expect(next.body.aggregationId).not.toBe(full.body.aggregationId);
    expect((await asB.aggregation(full.body.aggregationId)).body).toMatchObject({
      status: 'READY',
      totalQuantity: MAX_QUANTITY,
    });
  });

  it('holds a window to PROCUREMENT_WINDOW_MAX_LIVE_DEMANDS live demands: one more is 422 AGGREGATION_DEMAND_LIMIT_REACHED and writes nothing; a withdrawal frees a place; the next window takes the late demand', async () => {
    const { harness, clock } = await api({
      hours: 10,
      min: 100,
      policy: 'REFER',
      maxLiveDemands: 3,
    });
    const a = org();
    const as = client(harness, buyer(a));
    const productId = newProductId();

    clock.set(T0);
    const joined = [];
    for (let n = 0; n < 3; n += 1) joined.push(await as.submit({ productId, quantity: 1 }));
    const window = joined[0]!.body.aggregationId as string;
    expect(joined.map((r) => [r.status, r.body.aggregationId])).toEqual([
      [201, window],
      [201, window],
      [201, window],
    ]);
    const full = await as.aggregation(window);
    expect(full.body).toMatchObject({ demandCount: 3, totalQuantity: 3 });

    const refused = await as.submit({ productId, quantity: 1 });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({
      code: 'BUSINESS_RULE_VIOLATION',
      message: 'The window this demand would join holds as many demands as it can take',
      details: [
        {
          path: 'submission',
          code: 'AGGREGATION_DEMAND_LIMIT_REACHED',
          message: 'Demand cannot be submitted: AGGREGATION_DEMAND_LIMIT_REACHED',
        },
      ],
    });
    expect((await as.aggregation(window)).body).toEqual(full.body);
    expect(await streamOf(harness, a, window)).toEqual([
      'DEMAND_SUBMITTED',
      'DEMAND_SUBMITTED',
      'DEMAND_SUBMITTED',
    ]);

    // The limit counts live demands: a withdrawn one frees its place.
    expect((await as.withdraw(joined[0]!.body.id, 1)).status).toBe(200);
    const again = await as.submit({ productId, quantity: 1 });
    expect([again.status, again.body.aggregationId]).toEqual([201, window]);

    // A full window still ends; the late demand opens the window that follows.
    clock.set(new Date(T0.getTime() + 10 * HOUR));
    const late = await as.submit({ productId, quantity: 1 });
    expect(late.status).toBe(201);
    expect(late.body.aggregationId).not.toBe(window);
    expect((await as.aggregation(window)).body).toMatchObject({
      status: 'REFERRED',
      demandCount: 3,
    });
  });

  it('a full window that EXTEND keeps still moves on: the late demand is refused, the extension commits, and a withdrawal makes room again', async () => {
    const { harness, clock } = await api({
      hours: 10,
      min: 100,
      policy: 'EXTEND',
      maxLiveDemands: 2,
    });
    const a = org();
    const as = client(harness, buyer(a));
    const productId = newProductId();

    clock.set(T0);
    const first = await as.submit({ productId, quantity: 1 });
    const window = first.body.aggregationId as string;
    expect((await as.submit({ productId, quantity: 1 })).status).toBe(201);

    // Past closesAt the window extends — the same window, still full — and the demand is refused.
    clock.set(new Date(T0.getTime() + 10 * HOUR));
    const refused = await as.submit({ productId, quantity: 1 });
    expect(refused.status).toBe(422);
    expect(refused.body.details).toEqual([
      expect.objectContaining({ path: 'submission', code: 'AGGREGATION_DEMAND_LIMIT_REACHED' }),
    ]);
    expect((await as.aggregation(window)).body).toMatchObject({
      status: 'OPEN',
      demandCount: 2,
      extensionCount: 1,
      closesAt: new Date(T0.getTime() + 20 * HOUR).toISOString(),
    });
    expect(await streamOf(harness, a, window)).toEqual([
      'DEMAND_SUBMITTED',
      'DEMAND_SUBMITTED',
      'AGGREGATION_WINDOW_EXTENDED',
    ]);

    // Open again, so a demand can be withdrawn and its place taken.
    expect((await as.withdraw(first.body.id, 1)).status).toBe(200);
    const joined = await as.submit({ productId, quantity: 1 });
    expect([joined.status, joined.body.aggregationId]).toEqual([201, window]);
  });

  it('a threshold of exactly MAX_QUANTITY is reachable: a full window ends READY (PR-300 r2 R2-1)', async () => {
    const { harness, clock } = await api({ hours: 10, min: MAX_QUANTITY, policy: 'EXTEND' });
    const a = org();
    const as = client(harness, buyer(a));
    const productId = newProductId();

    clock.set(T0);
    const full = await as.submit({ productId, quantity: MAX_QUANTITY });
    expect((await as.aggregation(full.body.aggregationId)).body).toMatchObject({
      setting: { minQuantity: MAX_QUANTITY, shortfallPolicy: 'EXTEND' },
      totalQuantity: MAX_QUANTITY,
    });
    clock.set(new Date(T0.getTime() + 10 * HOUR));
    const next = await as.submit({ productId, quantity: 1 });
    expect(next.status).toBe(201);
    expect(next.body.aggregationId).not.toBe(full.body.aggregationId);
    expect((await as.aggregation(full.body.aggregationId)).body).toMatchObject({
      status: 'READY',
      extensionCount: 0,
    });
  });

  it('refuses a withdrawal at closesAt, while the status still says OPEN (422 AGGREGATION_WINDOW_ENDED)', async () => {
    const { harness, clock } = await api({ hours: 10 });
    const a = org();
    const as = client(harness, buyer(a));

    clock.set(T0);
    const demand = await as.submit({ quantity: 4 });
    clock.set(new Date(T0.getTime() + 10 * HOUR - 1));
    const before = await as.submit({ productId: demand.body.productId, quantity: 1 });
    expect((await as.withdraw(before.body.id, 1)).status).toBe(200);

    clock.set(new Date(T0.getTime() + 10 * HOUR));
    const refused = await as.withdraw(demand.body.id, 1);
    expect(refused.status).toBe(422);
    expect(refused.body.details).toEqual([
      expect.objectContaining({ path: 'withdrawal', code: 'AGGREGATION_WINDOW_ENDED' }),
    ]);
    expect((await as.aggregation(demand.body.aggregationId)).body.status).toBe('OPEN');
    expect((await as.demand(demand.body.id)).body.status).toBe('SUBMITTED');
  });

  it('a demand that waits on the window’s lock past its end does not join it: the clock is read after the lock', async () => {
    const { harness, clock } = await api({ hours: 10, min: 0 });
    const a = org();
    const as = client(harness, buyer(a));
    const productId = newProductId();

    clock.set(T0);
    const first = await as.submit({ productId, quantity: 2 });
    clock.set(new Date(T0.getTime() + 10 * HOUR - 1));

    const holder = new PrismaClient({ datasources: { db: { url: databaseUrl() } } });
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: (pid: number) => void;
    const lockHeld = new Promise<number>((resolve) => (locked = resolve));
    const hold = holder.$transaction(
      async (tx) => {
        const [row] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await tx.$queryRaw`SELECT 1 FROM demand_aggregation
          WHERE organization_id = ${a} AND id = ${first.body.aggregationId} FOR UPDATE`;
        locked(row!.pid);
        await released;
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
    try {
      const holderPid = await lockHeld;
      const waiting = as.submit({ productId, quantity: 3 }).then((response) => response);
      // Until the request is parked on the holder's lock, by the catalogue — then time passes.
      // Bounded by wall-clock time, not by a count of event-loop turns: under coverage
      // instrumentation and CI load 500 setImmediate turns ended before the request reached
      // the lock (train run 41820102199), a false failure.
      const parkDeadline = Date.now() + 20_000;
      for (;;) {
        const [row] = await holder.$queryRaw<{ blocked: bigint }[]>`
          SELECT count(*) AS blocked FROM pg_stat_activity
           WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
        if (Number(row?.blocked ?? 0) > 0) break;
        if (Date.now() > parkDeadline)
          throw new Error('the request never waited on the window lock');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      clock.set(new Date(T0.getTime() + 10 * HOUR));
      release();
      await hold;

      const late = await waiting;
      expect(late.status).toBe(201);
      expect(late.body.aggregationId).not.toBe(first.body.aggregationId);
      expect((await as.aggregation(first.body.aggregationId)).body).toMatchObject({
        status: 'READY',
        totalQuantity: 2,
      });
    } finally {
      release();
      await hold.catch(() => undefined);
      await holder.$disconnect();
    }
  });

  it('two first demands at once make one window, and twenty make one window with the exact total', async () => {
    const { harness, clock } = await api({ hours: 24 });
    clock.set(T0);
    const a = org();
    const as = client(harness, buyer(a));

    const pairProduct = newProductId();
    const pair = await Promise.all([
      as.submit({ productId: pairProduct, quantity: 1 }),
      as.submit({ productId: pairProduct, quantity: 2 }),
    ]);
    expect(pair.map((r) => r.status)).toEqual([201, 201]);
    expect(pair[0]!.body.aggregationId).toBe(pair[1]!.body.aggregationId);

    const crowdProduct = newProductId();
    const crowd = await Promise.all(
      Array.from({ length: 20 }, (_, i) => as.submit({ productId: crowdProduct, quantity: i + 1 })),
    );
    expect(crowd.map((r) => r.status)).toEqual(Array.from({ length: 20 }, () => 201));
    const windows = new Set(crowd.map((r) => r.body.aggregationId as string));
    expect(windows.size).toBe(1);
    const [window] = [...windows];
    expect((await as.aggregation(window!)).body).toMatchObject({
      status: 'OPEN',
      totalQuantity: (20 * 21) / 2,
      demandCount: 20,
    });
    const open = await as.aggregations('?status=OPEN');
    expect(
      open.body.items.filter((agg: { productId: string }) => agg.productId === crowdProduct),
    ).toHaveLength(1);
  });
});
