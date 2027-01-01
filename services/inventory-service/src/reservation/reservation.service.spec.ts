import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { InventoryAccess } from '../access/access';
import type { InventoryEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import { CommandRunner } from '../shared/command-runner';
import { StockRepository, type StockItemRow } from '../stock/stock.repository';
import {
  listReservationsQuerySchema,
  reserveStockSchema,
  type EndReservationDto,
  type ReservationBatchView,
  type ReservationView,
} from './dto';
import { ReservationExpiry } from './expiry';
import { ReservationRepository, type ReservationRow } from './reservation.repository';
import { ReservationService } from './reservation.service';

const acting = { organizationId: 'ORG-A', userId: 'USR-1' };
const context: RequestContext = {
  ...acting,
  organizationIds: [acting.organizationId, 'ORG-B'],
  roles: ['ORGANIZATION_ADMIN'],
  authType: 'USER',
  requestId: 'req-test',
  correlationId: 'corr-test',
  startedAt: 0,
};
const now = new Date('2026-03-01T10:00:00Z');
const first: StockItemRow = {
  id: 'SKI_00000000000000000000000001',
  organizationId: acting.organizationId,
  warehouseId: 'WHS_00000000000000000000000001',
  productId: 'product-1',
  onHandQuantity: 10,
  reservedQuantity: 0,
  availableQuantity: 10,
  version: 1,
  createdAt: now,
  updatedAt: now,
};
const second = { ...first, id: 'SKI_00000000000000000000000002', productId: 'product-2' };
const other = { ...first, id: 'SKI_00000000000000000000000003', productId: 'product-3' };
const request = reserveStockSchema.parse({
  lines: [
    { stockItemId: second.id, quantity: 3 },
    { stockItemId: first.id, quantity: 2 },
  ],
});
const fullOrder = reserveStockSchema.parse({
  ...request,
  orderReference: 'ORD_00000000000000000000000001',
  requireUnreservedOrder: true,
});

function setup(rows: StockItemRow[]) {
  const tx = {
    stockReservation: { findFirst: jest.fn().mockResolvedValue(null) },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ now }]),
  };
  const findMany = jest.fn();
  const prisma = {
    client: { stockReservation: { findMany } },
    transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
  } as unknown as PrismaService;
  const env = { INVENTORY_LOCK_TIMEOUT_MS: 1000 } as InventoryEnv;
  const access = {
    assertOperator: () => acting,
    assertReader: () => ({ organizationId: acting.organizationId }),
  } as InventoryAccess;
  const stock = new StockRepository(prisma);
  const reservations = new ReservationRepository(prisma);
  const publisher = new EventPublisher(env);
  const expiry = new ReservationExpiry(prisma, reservations, stock, publisher, env);
  const runner = new CommandRunner(prisma, expiry, env);
  const service = new ReservationService(
    reservations,
    stock,
    expiry,
    access,
    publisher,
    runner,
    env,
  );

  const lock = jest.spyOn(stock, 'lockInOrder').mockResolvedValue(rows);
  const candidates = jest.spyOn(expiry, 'lockCandidates').mockResolvedValue([]);
  const expire = jest.spyOn(expiry, 'expireDue').mockImplementation(async (_, item) => ({
    item,
    expired: 0,
    backlog: false,
    backlogQuantity: 0,
  }));
  const move = jest.spyOn(stock, 'move').mockImplementation(async (_, item, delta) => {
    const row = rows.find((candidate) => candidate.id === item.id);
    if (!row) throw new Error('Missing stock fixture');
    const onHandQuantity = row.onHandQuantity + delta.onHand;
    const reservedQuantity = row.reservedQuantity + delta.reserved;
    return {
      ...row,
      onHandQuantity,
      reservedQuantity,
      availableQuantity: onHandQuantity - reservedQuantity,
      version: row.version + 1,
    };
  });
  const insert = jest.spyOn(reservations, 'insert').mockImplementation(async (_, input) => ({
    ...input,
    status: 'ACTIVE' as const,
    createdAt: now,
    updatedAt: now,
    createdBy: input.actor,
    endedAt: null,
    endedBy: null,
    version: 1,
  }));
  const movement = jest.spyOn(stock, 'insertMovement').mockImplementation(async (_, input) => ({
    ...input,
    organizationId: input.item.organizationId,
    warehouseId: input.item.warehouseId,
    stockItemId: input.item.id,
    onHandAfter: input.item.onHandQuantity,
    reservedAfter: input.item.reservedQuantity,
    itemVersion: input.item.version,
    createdAt: now,
    createdBy: input.actor,
  }));
  const enqueue = jest.spyOn(publisher, 'enqueue').mockResolvedValue(undefined);
  const fence = {
    hold: jest.fn(),
    complete: jest.fn(async (_tx: unknown, result: ReservationBatchView) => result),
  };
  const reserve = (dto = request): Promise<ReservationBatchView> =>
    runWithContext(context, () => service.reserve(dto, { fence, keyHash: 'test-hash' }));
  return {
    service,
    access,
    findMany,
    reservations,
    stock,
    reserve,
    lock,
    tx,
    candidates,
    expire,
    move,
    insert,
    movement,
    enqueue,
    fence,
  };
}

describe('ReservationService.reserve under stock locks', () => {
  it.each([
    { orderReference: undefined },
    { orderReference: 'ORD_invalid' },
    { requireUnreservedOrder: false },
    { requireUnreservedOrder: 'true' },
    { requireUnreservedOrder: null },
  ])('rejects an invalid full-order request %j', (change) => {
    expect(reserveStockSchema.safeParse({ ...fullOrder, ...change }).success).toBe(false);
  });

  it('checks all locked items for a live hold in the owner transaction before any effect', async () => {
    const p = setup([first, second]);
    const lookup = p.tx.stockReservation.findFirst.mockResolvedValue({ id: 'existing' });
    await expect(p.reserve(fullOrder)).rejects.toMatchObject({
      status: 409,
      code: 'INVALID_STATE_TRANSITION',
      details: [{ path: 'reservation', code: 'ORDER_ALREADY_RESERVED' }],
    });
    expect(p.candidates.mock.invocationCallOrder[1]).toBeLessThan(
      lookup.mock.invocationCallOrder[0]!,
    );
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith({
      where: {
        organizationId: acting.organizationId,
        orderReference: fullOrder.orderReference,
        stockItemId: { in: [first.id, second.id] },
        status: 'ACTIVE',
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      select: { id: true },
    });
    expect(p.expire).not.toHaveBeenCalled();
    expect(p.move).not.toHaveBeenCalled();
    expect(p.insert).not.toHaveBeenCalled();
    expect(p.movement).not.toHaveBeenCalled();
    expect(p.enqueue).not.toHaveBeenCalled();
    expect(p.fence.complete).not.toHaveBeenCalled();
  });

  it('allows both lines of an unreserved order and skips the check for split holds', async () => {
    const p = setup([first, second]);
    const lookup = p.tx.stockReservation.findFirst;
    const result = await p.reserve(fullOrder);
    expect(result.reservations).toMatchObject(
      request.lines.map((line) => ({ ...line, orderReference: fullOrder.orderReference })),
    );
    expect(lookup).toHaveBeenCalledTimes(1);
    lookup.mockResolvedValue({ id: 'existing' });
    await p.reserve({ ...request, orderReference: fullOrder.orderReference });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('does not look up an order if a lock belongs to a different owner', async () => {
    const p = setup([first, { ...second, organizationId: 'ORG-B' }]);
    await expect(p.reserve(fullOrder)).rejects.toMatchObject({ status: 404 });
    expect(p.tx.stockReservation.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'duplicate', rows: [first, { ...first }] },
    { reason: 'substituted', rows: [first, other] },
    { reason: 'foreign', rows: [first, { ...second, organizationId: 'ORG-B' }] },
    { reason: 'missing', rows: [first] },
    { reason: 'extra', rows: [first, second, other] },
  ])('rejects invalid locks ($reason row) before expiry or writes', async ({ rows }) => {
    const p = setup(rows);
    await expect(p.reserve()).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
      message: 'StockItem not found',
    });
    expect(p.lock).toHaveBeenCalledWith(p.tx, acting.organizationId, [first.id, second.id]);
    expect(p.candidates).not.toHaveBeenCalled();
    expect(p.expire).not.toHaveBeenCalled();
    expect(p.move).not.toHaveBeenCalled();
    expect(p.insert).not.toHaveBeenCalled();
    expect(p.movement).not.toHaveBeenCalled();
    expect(p.enqueue).not.toHaveBeenCalled();
    expect(p.fence.complete).not.toHaveBeenCalled();
  });

  it('locks ascending but preserves the caller’s descending line order', async () => {
    const p = setup([first, second]);
    const result = await p.reserve();
    expect(p.lock).toHaveBeenCalledWith(p.tx, acting.organizationId, [first.id, second.id]);
    expect(result.reservations).toMatchObject([
      { stockItemId: second.id, quantity: 3, organizationId: acting.organizationId },
      { stockItemId: first.id, quantity: 2, organizationId: acting.organizationId },
    ]);
    expect(p.enqueue).toHaveBeenCalledTimes(2);
    expect(p.fence.complete).toHaveBeenCalledWith(p.tx, result);
  });
});

const reservedAt = new Date('2026-03-01T09:00:00Z');
const active = {
  id: 'SRV_00000000000000000000000001',
  organizationId: acting.organizationId,
  holderOrganizationId: acting.organizationId,
  stockItemId: first.id,
  warehouseId: first.warehouseId,
  quantity: 3,
  orderReference: null,
  status: 'ACTIVE' as const,
  expiresAt: null,
  commandKeyHash: 'reserve-hash',
  createdAt: reservedAt,
  createdBy: 'USR-2',
  createdCorrelationId: context.correlationId,
  endedAt: null,
  endedBy: null,
  updatedAt: reservedAt,
  version: 1,
};
const held = {
  ...first,
  reservedQuantity: active.quantity,
  availableQuantity: first.onHandQuantity - active.quantity,
};
const otherWarehouse = 'WHS_00000000000000000000000002';
const notFound = { status: 404, code: 'NOT_FOUND', message: 'StockReservation not found' };

describe('list reservations by exact order reference', () => {
  const orderReference = 'ORD_00000000000000000000000001';
  const otherOrder = 'PO_00000000000000000000000001';
  const filter = { stockItemId: first.id, status: 'ACTIVE', limit: '20' };

  it('refuses a denied reader before querying for an order', async () => {
    const { service, access, findMany } = setup([]);
    const denied = new Error('Reader access denied');
    jest.spyOn(access, 'assertReader').mockImplementation(() => {
      throw denied;
    });
    await expect(service.list(listReservationsQuerySchema.parse({ orderReference }))).rejects.toBe(
      denied,
    );
    expect(findMany).not.toHaveBeenCalled();
  });

  it('finds both holds behind five pages of other orders and seeks within the matches', async () => {
    const { service, findMany } = setup([]);
    const id = (n: number): string => `SRV_${String(n).padStart(26, '0')}`;
    const pageCount = 5;
    const unrelated = pageCount * Number(filter.limit);
    const rows = [
      {
        ...active,
        id: id(unrelated + 3),
        orderReference,
        organizationId: 'ORG-B',
        holderOrganizationId: 'ORG-B',
      },
      ...Array.from({ length: unrelated }, (_, i) => ({
        ...active,
        id: id(unrelated + 2 - i),
        orderReference: otherOrder,
      })),
      { ...active, id: id(2), orderReference },
      { ...active, id: id(1), orderReference },
    ];
    type Where = { organizationId: string; orderReference?: string; id?: { lt: string } };
    findMany.mockImplementation(({ where, take }: { where: Where; take: number }) =>
      rows
        .filter(
          (row) =>
            row.organizationId === where.organizationId &&
            (where.orderReference === undefined || row.orderReference === where.orderReference) &&
            (!where.id || row.id < where.id.lt),
        )
        .slice(0, take),
    );
    const list = (query: unknown) => service.list(listReservationsQuerySchema.parse(query));
    let cursor: string | null = null;
    for (let page = 0; page < pageCount; page++) {
      const result = await list({ ...filter, cursor: cursor ?? undefined });
      expect(result.items).toHaveLength(Number(filter.limit));
      expect(result.items.every((row) => row.orderReference === otherOrder)).toBe(true);
      expect(result.hasMore).toBe(true);
      cursor = result.nextCursor;
    }

    const query = { ...filter, orderReference, limit: '1' };
    const match = await list(query);
    const where = {
      organizationId: acting.organizationId,
      stockItemId: first.id,
      status: 'ACTIVE',
      orderReference,
    };
    expect(findMany).toHaveBeenLastCalledWith({ where, orderBy: { id: 'desc' }, take: 2 });
    expect(match).toMatchObject({
      items: [{ id: id(2), orderReference }],
      hasMore: true,
      nextCursor: id(2),
    });
    const rest = await list({ ...query, cursor: match.nextCursor });
    expect(findMany).toHaveBeenLastCalledWith({
      where: { ...where, id: { lt: id(2) } },
      orderBy: { id: 'desc' },
      take: 2,
    });
    expect(rest).toMatchObject({
      items: [{ id: id(1), orderReference }],
      hasMore: false,
      nextCursor: null,
    });
  });

  it('accepts purchase order references and rejects ambiguous or invalid filters', () => {
    expect(listReservationsQuerySchema.parse({ orderReference: otherOrder })).toMatchObject({
      orderReference: otherOrder,
    });
    for (const value of [
      '',
      orderReference.slice(0, -1),
      orderReference.toLowerCase(),
      [orderReference, otherOrder],
    ]) {
      expect(listReservationsQuerySchema.safeParse({ orderReference: value }).success).toBe(false);
    }
    expect(
      listReservationsQuerySchema.safeParse({ orderReference, organizationId: 'ORG-B' }).success,
    ).toBe(false);
  });
});

function setupEnd(kind: 'release' | 'issue') {
  const p = setup([held, second]);
  const find = jest.spyOn(p.reservations, 'find').mockResolvedValue(active);
  const stockLock = jest.spyOn(p.stock, 'lock').mockResolvedValue(held);
  const reservationLock = jest.spyOn(p.reservations, 'lock').mockResolvedValue(active);
  const transition: ReservationRow = {
    ...active,
    status: kind === 'issue' ? 'CONSUMED' : 'RELEASED',
    endedAt: new Date(now),
    endedBy: acting.userId,
    updatedAt: new Date(now),
    version: active.version + 1,
  };
  const end = jest.spyOn(p.reservations, 'end').mockResolvedValue(transition);
  const fence = {
    hold: jest.fn(),
    complete: jest.fn(async (_tx: unknown, result: ReservationView) => result),
  };
  const invoke = (
    dto: EndReservationDto = { expectedVersion: active.version },
  ): Promise<ReservationView> =>
    runWithContext(context, () => p.service[kind](active.id, dto, { fence, keyHash: 'end-hash' }));
  const expectNoEffects = (): void => {
    expect(p.insert).not.toHaveBeenCalled();
    expect(p.move).not.toHaveBeenCalled();
    expect(p.movement).not.toHaveBeenCalled();
    expect(p.enqueue).not.toHaveBeenCalled();
    expect(fence.complete).not.toHaveBeenCalled();
  };
  const expectRefused = async (): Promise<void> => {
    await expect(invoke()).rejects.toMatchObject(notFound);
    expect(p.candidates).not.toHaveBeenCalled();
    expect(p.expire).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
    expectNoEffects();
  };
  return {
    ...p,
    find,
    stockLock,
    reservationLock,
    transition,
    end,
    fence,
    invoke,
    expectRefused,
    expectNoEffects,
  };
}

const wrongIdentity = [
  { id: 'SRV_00000000000000000000000002' },
  { organizationId: 'ORG-B' },
  { holderOrganizationId: 'ORG-B' },
];

describe.each(['release', 'issue'] as const)('ReservationService.%s', (kind) => {
  it.each(wrongIdentity)(
    'rejects a substituted lookup before key access or locks (%j)',
    async (patch) => {
      const p = setupEnd(kind);
      p.find.mockResolvedValue({ ...active, ...patch });
      await expect(p.service.assertCanEnd(active.id)).rejects.toMatchObject(notFound);
      await p.expectRefused();
      expect(p.find).toHaveBeenCalledWith(acting.organizationId, active.id);
      expect(p.fence.hold).not.toHaveBeenCalled();
      expect(p.stockLock).not.toHaveBeenCalled();
      expect(p.reservationLock).not.toHaveBeenCalled();
    },
  );

  it.each([{ id: second.id }, { organizationId: 'ORG-B' }, { warehouseId: otherWarehouse }])(
    'rejects a mismatched stock lock before locking the reservation (%j)',
    async (patch) => {
      const p = setupEnd(kind);
      p.stockLock.mockResolvedValue({ ...held, ...patch });
      await p.expectRefused();
      expect(p.reservationLock).not.toHaveBeenCalled();
    },
  );

  it.each([...wrongIdentity, { stockItemId: second.id }, { warehouseId: otherWarehouse }])(
    'rejects a substituted reservation lock before expiry (%j)',
    async (patch) => {
      const p = setupEnd(kind);
      p.reservationLock.mockResolvedValue({ ...active, ...patch });
      await p.expectRefused();
    },
  );

  it('refuses a lost compare-and-set without completing the claim', async () => {
    const p = setupEnd(kind);
    p.end.mockResolvedValue(null);
    await expect(p.invoke()).rejects.toMatchObject({ status: 409, code: 'OPTIMISTIC_LOCK_FAILED' });
    expect(p.end).toHaveBeenCalledTimes(1);
    p.expectNoEffects();
  });

  it.each<Partial<ReservationRow>>([
    ...wrongIdentity,
    { stockItemId: second.id },
    { warehouseId: otherWarehouse },
    { orderReference: 'ORD_00000000000000000000000001' },
    { quantity: active.quantity - 1 },
    { status: 'ACTIVE' },
    { status: 'EXPIRED' },
    { status: kind === 'issue' ? 'RELEASED' : 'CONSUMED' },
    { version: active.version },
    { version: active.version + 2 },
    { endedBy: null },
    { endedBy: active.createdBy },
    { endedAt: null },
    { endedAt: new Date(now.getTime() - 1) },
    { updatedAt: active.updatedAt },
    { createdBy: acting.userId },
    { createdAt: now },
    { expiresAt: new Date(now.getTime() + 1) },
  ])('refuses an altered end result even without expectedVersion (%j)', async (patch) => {
    const p = setupEnd(kind);
    p.end.mockResolvedValue({ ...p.transition, ...patch });
    await expect(p.invoke({})).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'Reservation transition could not be verified',
    });
    expect(p.end).toHaveBeenCalledTimes(1);
    p.expectNoEffects();
  });

  it('ends the requested reservation and records the matching balance and event once', async () => {
    const p = setupEnd(kind);
    p.find.mockResolvedValue({ ...active, quantity: active.quantity + 1 });
    const result = await p.invoke();
    const issue = kind === 'issue';
    const status = issue ? 'CONSUMED' : 'RELEASED';
    const onHandDelta = issue ? -active.quantity : 0;
    expect(p.stockLock).toHaveBeenCalledWith(p.tx, acting.organizationId, held.id);
    expect(p.reservationLock).toHaveBeenCalledWith(p.tx, acting.organizationId, active.id);
    expect(p.candidates).toHaveBeenCalledWith(p.tx, held);
    expect(p.expire).toHaveBeenCalledWith(p.tx, held, now, context.correlationId, 'command', []);
    expect(p.end).toHaveBeenCalledTimes(1);
    expect(p.end).toHaveBeenCalledWith(
      p.tx,
      { id: active.id, organizationId: acting.organizationId, version: active.version },
      status,
      acting.userId,
      now,
    );
    expect(result).toMatchObject({
      id: active.id,
      status,
      version: 2,
      endedBy: acting.userId,
      endedAt: now.toISOString(),
    });
    expect(p.move).toHaveBeenCalledTimes(1);
    expect(p.move).toHaveBeenCalledWith(
      p.tx,
      held,
      { onHand: onHandDelta, reserved: -active.quantity },
      acting.userId,
      now,
    );
    expect(p.movement).toHaveBeenCalledTimes(1);
    expect(p.movement).toHaveBeenCalledWith(
      p.tx,
      expect.objectContaining({
        reservationId: active.id,
        commandKeyHash: 'end-hash',
        type: issue ? 'ISSUE' : 'RELEASE',
        onHandDelta,
        reservedDelta: -active.quantity,
        actor: acting.userId,
        correlationId: context.correlationId,
      }),
    );
    expect(p.enqueue).toHaveBeenCalledTimes(1);
    expect(p.enqueue).toHaveBeenCalledWith(
      p.tx,
      expect.objectContaining({
        eventName: issue ? 'STOCK_ISSUED' : 'STOCK_RELEASED',
        aggregateId: held.id,
        organizationId: acting.organizationId,
        payload: expect.objectContaining({
          reservationId: active.id,
          quantity: active.quantity,
          stockItemId: held.id,
          warehouseId: held.warehouseId,
          onHandAfter: held.onHandQuantity + onHandDelta,
          reservedAfter: 0,
        }),
      }),
    );
    expect(p.fence.complete).toHaveBeenCalledTimes(1);
    expect(p.fence.complete).toHaveBeenCalledWith(p.tx, result);
  });
});
