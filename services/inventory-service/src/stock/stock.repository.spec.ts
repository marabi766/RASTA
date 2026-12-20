import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { InventoryAccess } from '../access/access';
import type { InventoryEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import { Prisma, type StockMovement } from '../generated/prisma';
import type { PrismaService } from '../prisma/prisma.service';
import { reserveStockSchema } from '../reservation/dto';
import { ReservationExpiry } from '../reservation/expiry';
import { ReservationRepository } from '../reservation/reservation.repository';
import { ReservationService } from '../reservation/reservation.service';
import { CommandRunner } from '../shared/command-runner';
import { WarehouseRepository } from '../warehouse/warehouse.repository';
import { receiveStockSchema } from './dto';
import { StockRepository, type StockItemRow } from './stock.repository';
import { StockService } from './stock.service';

const now = new Date('2026-03-01T10:00:00Z');
const locked: StockItemRow = {
  id: 'SKI_00000000000000000000000001',
  organizationId: 'ORG-A',
  warehouseId: 'WHS_00000000000000000000000001',
  productId: 'PRD_00000000000000000000000001',
  onHandQuantity: 10,
  reservedQuantity: 2,
  availableQuantity: 8,
  version: 5,
  createdAt: now,
  updatedAt: now,
};
const context: RequestContext = {
  organizationId: locked.organizationId,
  organizationIds: [locked.organizationId, 'ORG-B'],
  userId: 'USR_1',
  platformUserId: true,
  roles: ['ORGANIZATION_ADMIN'],
  authType: 'USER',
  requestId: 'req-test',
  correlationId: 'corr-test',
  startedAt: 0,
};
const receipt = receiveStockSchema.parse({
  warehouseId: locked.warehouseId,
  productId: locked.productId,
  quantity: 3,
  sourceReference: 'PO_00000000000000000000000001',
});
const reservation = reserveStockSchema.parse({ lines: [{ stockItemId: locked.id, quantity: 4 }] });

function setup(
  type: 'RECEIPT' | 'RESERVE',
  rows: unknown[],
  movementRows: (row: StockMovement) => unknown = (row) => [row],
) {
  const update = jest.fn(async (strings: TemplateStringsArray, ...args: unknown[]) => {
    const sql = Prisma.sql(strings, ...args);
    expect(sql.sql).toMatch(
      /UPDATE "stock_item".*WHERE "organization_id" = \? AND "id" = \?.*RETURNING/s,
    );
    expect(sql.values).toEqual([
      type === 'RECEIPT' ? 3 : 0,
      type === 'RESERVE' ? 4 : 0,
      now,
      context.userId,
      locked.organizationId,
      locked.id,
    ]);
    return rows;
  });
  const tx = {
    $queryRaw: jest.fn().mockResolvedValueOnce([]).mockImplementationOnce(update),
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ now }]),
  };
  const prisma = {
    transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
  } as unknown as PrismaService;
  const env = {
    INVENTORY_LOCK_TIMEOUT_MS: 1000,
    INVENTORY_RESERVATION_EXPIRY_BATCH_SIZE: 10,
    INVENTORY_OPERATOR_ROLES: context.roles,
    INVENTORY_READER_ROLES: context.roles,
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules: ['inventory'] }),
  } as InventoryEnv;
  const access = new InventoryAccess(env);
  const publisher = new EventPublisher(env);
  const stock = new StockRepository(prisma);
  const warehouses = new WarehouseRepository(prisma);
  const reservations = new ReservationRepository(prisma);
  const expiry = new ReservationExpiry(prisma, reservations, stock, publisher, env);
  const runner = new CommandRunner(prisma, expiry, env);
  const receipts = new StockService(stock, warehouses, expiry, access, publisher, runner);
  const holds = new ReservationService(reservations, stock, expiry, access, publisher, runner, env);

  jest.spyOn(warehouses, 'find').mockResolvedValue({
    id: locked.warehouseId,
    organizationId: locked.organizationId,
    name: 'Test warehouse',
    status: 'ACTIVE',
    latitude: null,
    longitude: null,
    createdBy: 'USR_1',
    createdAt: now,
    updatedAt: now,
    version: 1,
  });
  jest.spyOn(stock, 'ensureItem').mockResolvedValue(locked.id);
  jest.spyOn(stock, 'lock').mockResolvedValue({ ...locked });
  jest.spyOn(expiry, 'lockCandidates').mockResolvedValue([]);
  const insert = jest.spyOn(reservations, 'insert').mockImplementation(async (_, input) => ({
    ...input,
    status: 'ACTIVE' as const,
    createdBy: input.actor,
    createdAt: now,
    updatedAt: now,
    endedAt: null,
    endedBy: null,
    version: 1,
  }));
  const movement = jest.spyOn(stock, 'insertMovement');
  tx.$queryRaw.mockImplementationOnce(async (strings: TemplateStringsArray, ...args: unknown[]) => {
    const sql = Prisma.sql(strings, ...args);
    expect(sql.sql).toMatch(/INSERT INTO "stock_movement".*RETURNING/s);
    const projection = sql.sql.split('RETURNING')[1];
    expect(projection).toContain('"command_key_hash" AS "commandKeyHash"');
    expect(projection).toContain('"correlation_id" AS "correlationId"');
    const [, input] = movement.mock.calls[0];
    const row: StockMovement = {
      id: input.id,
      organizationId: locked.organizationId,
      warehouseId: locked.warehouseId,
      stockItemId: locked.id,
      type,
      onHandDelta: type === 'RECEIPT' ? 3 : 0,
      reservedDelta: type === 'RESERVE' ? 4 : 0,
      onHandAfter: input.item.onHandQuantity,
      reservedAfter: input.item.reservedQuantity,
      itemVersion: input.item.version,
      reservationId: type === 'RESERVE' ? insert.mock.calls[0][1].id : null,
      sourceReference: type === 'RECEIPT' ? (receipt.sourceReference ?? null) : null,
      commandKeyHash: 'test-hash',
      correlationId: context.correlationId,
      createdAt: new Date(now),
      createdBy: input.actor,
    };
    expect(sql.values).toEqual(Object.values(row));
    return movementRows(row);
  });
  const enqueue = jest.spyOn(publisher, 'enqueue').mockResolvedValue(undefined);
  const complete = jest.fn().mockImplementation(async (_tx: unknown, result: unknown) => result);
  const command = { fence: { hold: jest.fn(), complete }, keyHash: 'test-hash' };
  const execute = (): Promise<unknown> =>
    runWithContext(context, async () =>
      type === 'RECEIPT' ? receipts.receive(receipt, command) : holds.reserve(reservation, command),
    );
  return { execute, tx, update, insert, movement, enqueue, complete };
}

describe.each([
  {
    type: 'RECEIPT' as const,
    moved: { ...locked, onHandQuantity: 13, availableQuantity: 11, version: 6 },
  },
  {
    type: 'RESERVE' as const,
    moved: { ...locked, reservedQuantity: 6, availableQuantity: 4, version: 6 },
  },
])('StockRepository during $type', ({ type, moved }) => {
  it('records the verified balance exactly once', async () => {
    const p = setup(type, [moved]);
    const result = await p.execute();
    expect(p.update).toHaveBeenCalledTimes(1);
    expect(p.insert).toHaveBeenCalledTimes(type === 'RESERVE' ? 1 : 0);
    expect(p.movement).toHaveBeenCalledTimes(1);
    expect(p.movement).toHaveBeenCalledWith(p.tx, expect.objectContaining({ type, item: moved }));
    const verified = await p.movement.mock.results[0].value;
    expect(verified).not.toHaveProperty('commandKeyHash');
    expect(verified).not.toHaveProperty('correlationId');
    expect(p.enqueue).toHaveBeenCalledTimes(1);
    expect(p.enqueue.mock.calls[0][1].payload).toMatchObject({
      organizationId: locked.organizationId,
      movementId: p.movement.mock.calls[0][1].id,
      itemVersion: moved.version,
    });
    expect(p.complete).toHaveBeenCalledTimes(1);
    expect(p.complete).toHaveBeenCalledWith(p.tx, result);
  });

  it.each<[string, (row: StockMovement) => unknown]>([
    ['missing result', () => undefined],
    ['non-array result', (row) => ({ 0: row, length: 1 })],
    ['missing row', () => []],
    ['null row', () => [null]],
    ['duplicate rows', (row) => [row, { ...row }]],
    ['different movement', (row) => [{ ...row, id: 'other-movement' }]],
    ['foreign tenant', (row) => [{ ...row, organizationId: 'ORG-B' }]],
    ['different warehouse', (row) => [{ ...row, warehouseId: 'other-warehouse' }]],
    ['different item', (row) => [{ ...row, stockItemId: 'other-item' }]],
    ['different type', (row) => [{ ...row, type: 'ADJUSTMENT' }]],
    ['on-hand delta', (row) => [{ ...row, onHandDelta: row.onHandDelta + 1 }]],
    ['reserved delta', (row) => [{ ...row, reservedDelta: row.reservedDelta + 1 }]],
    ['on-hand balance', (row) => [{ ...row, onHandAfter: row.onHandAfter + 1 }]],
    ['reserved balance', (row) => [{ ...row, reservedAfter: row.reservedAfter + 1 }]],
    ['stale position', (row) => [{ ...row, itemVersion: locked.version }]],
    ['skipped position', (row) => [{ ...row, itemVersion: moved.version + 1 }]],
    ['non-numeric position', (row) => [{ ...row, itemVersion: String(moved.version) }]],
    ['reservation', (row) => [{ ...row, reservationId: 'other-reservation' }]],
    ['source', (row) => [{ ...row, sourceReference: 'other-source' }]],
    ['command hash', (row) => [{ ...row, commandKeyHash: 'other-hash' }]],
    ['correlation', (row) => [{ ...row, correlationId: 'other-correlation' }]],
    ['actor', (row) => [{ ...row, createdBy: 'other-actor' }]],
    ['timestamp', (row) => [{ ...row, createdAt: new Date(now.getTime() + 1) }]],
    ['malformed timestamp', (row) => [{ ...row, createdAt: now.toISOString() }]],
  ])(
    'rejects an unverified movement (%s) before enqueue or replay completion',
    async (_, result) => {
      const p = setup(type, [moved], result);
      await expect(p.execute()).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Stock movement insert could not be verified',
      });
      expect(p.movement).toHaveBeenCalledTimes(1);
      expect(p.enqueue).not.toHaveBeenCalled();
      expect(p.complete).not.toHaveBeenCalled();
    },
  );

  it.each<[string, unknown[]]>([
    ['missing row', []],
    ['null row', [null]],
    ['duplicate rows', [moved, { ...moved }]],
    ['foreign tenant', [{ ...moved, organizationId: 'ORG-B' }]],
    ['different item', [{ ...moved, id: 'other-item' }]],
    ['different warehouse', [{ ...moved, warehouseId: 'other-warehouse' }]],
    ['different product', [{ ...moved, productId: 'other-product' }]],
    ['incorrect on hand', [{ ...moved, onHandQuantity: moved.onHandQuantity + 1 }]],
    ['incorrect reserved', [{ ...moved, reservedQuantity: moved.reservedQuantity + 1 }]],
    ['incorrect available', [{ ...moved, availableQuantity: moved.availableQuantity + 1 }]],
    ['stale version', [{ ...moved, version: locked.version }]],
    ['skipped version', [{ ...moved, version: moved.version + 1 }]],
    ['non-numeric version', [{ ...moved, version: String(moved.version) }]],
  ])('rejects %s before any movement or completion', async (_reason, rows) => {
    const p = setup(type, rows);
    await expect(p.execute()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Stock balance update could not be verified',
    });
    expect(p.update).toHaveBeenCalledTimes(1);
    expect(p.insert).not.toHaveBeenCalled();
    expect(p.movement).not.toHaveBeenCalled();
    expect(p.enqueue).not.toHaveBeenCalled();
    expect(p.complete).not.toHaveBeenCalled();
  });
});
