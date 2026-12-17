import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { InventoryAccess } from '../access/access';
import type { InventoryEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import { CommandRunner } from '../shared/command-runner';
import { StockRepository, type StockItemRow } from '../stock/stock.repository';
import { reserveStockSchema, type ReservationBatchView } from './dto';
import { ReservationExpiry } from './expiry';
import { ReservationRepository } from './reservation.repository';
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

function setup(rows: StockItemRow[]) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ now }]),
  };
  const prisma = {
    transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
  } as unknown as PrismaService;
  const env = { INVENTORY_LOCK_TIMEOUT_MS: 1000 } as InventoryEnv;
  const access = { assertOperator: () => acting } as InventoryAccess;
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
  const move = jest.spyOn(stock, 'move').mockImplementation(async (_, item, delta) => ({
    ...first,
    ...item,
    reservedQuantity: delta.reserved,
    availableQuantity: first.onHandQuantity - delta.reserved,
    version: 2,
  }));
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
  const reserve = (): Promise<ReservationBatchView> =>
    runWithContext(context, () => service.reserve(request, { fence, keyHash: 'test-hash' }));
  return { reserve, lock, tx, candidates, expire, move, insert, movement, enqueue, fence };
}

describe('ReservationService.reserve under stock locks', () => {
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
