import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { InventoryAccess } from '../access/access';
import type { InventoryEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import { ReservationExpiry } from '../reservation/expiry';
import { ReservationRepository } from '../reservation/reservation.repository';
import { CommandRunner } from '../shared/command-runner';
import { WarehouseRepository } from '../warehouse/warehouse.repository';
import { adjustStockSchema, receiveStockSchema, type StockChangeView } from './dto';
import { StockRepository, type StockItemRow } from './stock.repository';
import { StockService } from './stock.service';

const now = new Date('2026-03-01T10:00:00Z');
const item: StockItemRow = {
  id: 'SKI_00000000000000000000000001',
  organizationId: 'ORG-A',
  warehouseId: 'WHS_00000000000000000000000001',
  productId: 'PRD_00000000000000000000000001',
  onHandQuantity: 10,
  reservedQuantity: 2,
  availableQuantity: 8,
  version: 1,
  createdAt: now,
  updatedAt: now,
};
const context: RequestContext = {
  organizationId: item.organizationId,
  organizationIds: [item.organizationId, 'ORG-B'],
  userId: 'USR_1',
  platformUserId: true,
  roles: ['ORGANIZATION_ADMIN'],
  authType: 'USER',
  requestId: 'req-test',
  correlationId: 'corr-test',
  startedAt: 0,
};
const receipt = receiveStockSchema.parse({
  warehouseId: item.warehouseId,
  productId: item.productId,
  quantity: 3,
});
const adjustment = adjustStockSchema.parse({ stockItemId: item.id, quantityDelta: -2 });

function setup(row: StockItemRow | null) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ now }]),
  };
  const prisma = {
    transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
  } as unknown as PrismaService;
  const env = {
    INVENTORY_LOCK_TIMEOUT_MS: 1000,
    INVENTORY_OPERATOR_ROLES: context.roles,
    INVENTORY_READER_ROLES: context.roles,
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules: ['inventory'] }),
  } as InventoryEnv;
  const stock = new StockRepository(prisma);
  const warehouses = new WarehouseRepository(prisma);
  const publisher = new EventPublisher(env);
  const expiry = new ReservationExpiry(
    prisma,
    new ReservationRepository(prisma),
    stock,
    publisher,
    env,
  );
  const service = new StockService(
    stock,
    warehouses,
    expiry,
    new InventoryAccess(env),
    publisher,
    new CommandRunner(prisma, expiry, env),
  );
  jest.spyOn(warehouses, 'find').mockResolvedValue({
    id: item.warehouseId,
    organizationId: item.organizationId,
    name: 'Test warehouse',
    status: 'ACTIVE',
    latitude: null,
    longitude: null,
    createdBy: 'USR_1',
    createdAt: now,
    updatedAt: now,
    version: 1,
  });
  const ensure = jest.spyOn(stock, 'ensureItem').mockResolvedValue(item.id);
  const lock = jest.spyOn(stock, 'lock').mockResolvedValue(row);
  const candidates = jest.spyOn(expiry, 'lockCandidates').mockResolvedValue([]);
  const expire = jest.spyOn(expiry, 'expireDue').mockImplementation(async (_, locked) => ({
    item: locked,
    expired: 0,
    backlog: false,
    backlogQuantity: 0,
  }));
  const move = jest.spyOn(stock, 'move').mockImplementation(async (_, locked, delta) => ({
    ...item,
    ...locked,
    onHandQuantity: item.onHandQuantity + delta.onHand,
    availableQuantity: item.availableQuantity + delta.onHand,
    version: item.version + 1,
  }));
  const movement = jest.spyOn(stock, 'insertMovement').mockImplementation(async (_, input) => ({
    ...input,
    stockItemId: input.item.id,
    organizationId: input.item.organizationId,
    warehouseId: input.item.warehouseId,
    onHandAfter: input.item.onHandQuantity,
    reservedAfter: input.item.reservedQuantity,
    itemVersion: input.item.version,
    createdAt: input.at,
    createdBy: input.actor,
  }));
  const enqueue = jest.spyOn(publisher, 'enqueue').mockResolvedValue(undefined);
  const fence = {
    hold: jest.fn(),
    complete: jest.fn(async (_tx: unknown, result: StockChangeView) => result),
  };
  const command = { fence, keyHash: 'test-hash' };
  const receive = (): Promise<StockChangeView> =>
    runWithContext(context, () => service.receive(receipt, command));
  const adjust = (): Promise<StockChangeView> =>
    runWithContext(context, () => service.adjust(adjustment, command));
  return { receive, adjust, tx, ensure, lock, candidates, expire, move, movement, enqueue, fence };
}

const invalidLocks = [
  { reason: 'missing', row: null },
  { reason: 'other membership', row: { ...item, organizationId: 'ORG-B' } },
  { reason: 'other item', row: { ...item, id: 'SKI_00000000000000000000000002' } },
];

describe.each([
  { name: 'receive', delta: receipt.quantity, type: 'RECEIPT', eventName: 'STOCK_RECEIVED' },
  {
    name: 'adjust',
    delta: adjustment.quantityDelta,
    type: 'ADJUSTMENT',
    eventName: 'STOCK_ADJUSTED',
  },
] as const)('StockService.$name under lock', ({ name, delta, type, eventName }) => {
  const cases =
    name === 'adjust'
      ? invalidLocks
      : [
          ...invalidLocks,
          {
            reason: 'other warehouse',
            row: { ...item, warehouseId: 'WHS_00000000000000000000000002' },
          },
          {
            reason: 'other product',
            row: { ...item, productId: 'PRD_00000000000000000000000002' },
          },
        ];

  it.each(cases)('rejects $reason before expiry or movement', async ({ row }) => {
    const p = setup(row);
    await expect(p[name]()).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
      message: 'StockItem not found',
    });
    expect(p.lock).toHaveBeenCalledWith(p.tx, item.organizationId, item.id);
    expect(p.candidates).not.toHaveBeenCalled();
    expect(p.expire).not.toHaveBeenCalled();
    expect(p.move).not.toHaveBeenCalled();
    expect(p.movement).not.toHaveBeenCalled();
    expect(p.enqueue).not.toHaveBeenCalled();
    expect(p.fence.complete).not.toHaveBeenCalled();
  });

  it('applies the requested change once for a matching lock', async () => {
    const p = setup(item);
    const result = await p[name]();
    const onHandAfter = item.onHandQuantity + delta;
    expect(p.ensure).toHaveBeenCalledTimes(name === 'receive' ? 1 : 0);
    expect(p.lock).toHaveBeenCalledWith(p.tx, item.organizationId, item.id);
    expect(p.candidates).toHaveBeenCalledWith(p.tx, item);
    expect(p.expire).toHaveBeenCalledTimes(1);
    expect(p.move).toHaveBeenCalledTimes(1);
    expect(p.move).toHaveBeenCalledWith(
      p.tx,
      item,
      { onHand: delta, reserved: 0 },
      context.userId,
      now,
    );
    expect(p.movement).toHaveBeenCalledTimes(1);
    expect(result.movement).toMatchObject({
      type,
      stockItemId: item.id,
      onHandDelta: delta,
      onHandAfter,
    });
    expect(p.enqueue).toHaveBeenCalledTimes(1);
    expect(p.enqueue).toHaveBeenCalledWith(
      p.tx,
      expect.objectContaining({
        eventName,
        aggregateId: item.id,
        organizationId: item.organizationId,
        payload: expect.objectContaining({ movementId: result.movement.id, onHandAfter }),
      }),
    );
    expect(p.fence.complete).toHaveBeenCalledTimes(1);
    expect(p.fence.complete).toHaveBeenCalledWith(p.tx, result);
  });
});
