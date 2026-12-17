import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { InventoryAccess } from '../access/access';
import type { InventoryEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import { Prisma, type StockReservation } from '../generated/prisma';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { CommandRunner } from '../shared/command-runner';
import { StockRepository, type StockItemRow } from '../stock/stock.repository';
import { reserveStockSchema, type ReservationBatchView } from './dto';
import { ReservationExpiry } from './expiry';
import { ReservationRepository } from './reservation.repository';
import { ReservationService } from './reservation.service';

const at = new Date('2026-03-01T10:00:00.123Z');
const later = new Date(at.getTime() + 1);
const organizationId = 'owner-sample';
const userId = 'operator-sample';
const operator = 'ORGANIZATION_ADMIN';
const correlationId = 'req-sample-correlation';
const keyHash = 'sample-command-hash';
const order = 'ORD_00000000000000000000000001';
const expiryTime = new Date('2026-03-01T10:05:00.456Z');
const quantity = 2;
const item: StockItemRow = {
  id: 'SKI_00000000000000000000000001',
  organizationId,
  warehouseId: 'WHS_00000000000000000000000001',
  productId: 'sample-product',
  onHandQuantity: 10,
  reservedQuantity: 0,
  availableQuantity: 10,
  version: 1,
  createdAt: at,
  updatedAt: at,
};

type ReturnRows = (row: StockReservation) => unknown;

function setup(returnRows: ReturnRows, withDetails = true) {
  const config: Partial<InventoryEnv> = {
    INVENTORY_OPERATOR_ROLES: [operator],
    INVENTORY_READER_ROLES: [],
    INVENTORY_CONSIGNEE_READER_ROLES: [],
    INVENTORY_LOCK_TIMEOUT_MS: 1000,
    INVENTORY_RESERVATION_EXPIRY_BATCH_SIZE: 10,
    INVENTORY_RESERVATION_MAX_TTL_SECONDS: 3600,
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules: ['parts', 'inventory'] }),
  };
  const env = config as InventoryEnv;
  const context: RequestContext = {
    requestId: 'req-sample',
    correlationId,
    authType: 'USER',
    roles: [operator],
    startedAt: 0,
    organizationId,
    organizationIds: [organizationId],
    userId,
    platformUserId: true,
  };
  const orderReference = withDetails ? order : null;
  const expiresAt = withDetails ? expiryTime : null;
  const dto = reserveStockSchema.parse({
    lines: [{ stockItemId: item.id, quantity }],
    ...(withDetails ? { orderReference, expiresAt: expiresAt?.toISOString() } : {}),
  });
  const query = jest
    .fn()
    .mockResolvedValueOnce([]) // lock timeout
    .mockResolvedValueOnce([item]) // owner stock lock
    .mockResolvedValueOnce([]) // no expiry candidates
    .mockResolvedValueOnce([
      { ...item, reservedQuantity: quantity, availableQuantity: 8, version: 2 },
    ])
    .mockImplementationOnce(async (strings: TemplateStringsArray, ...args: unknown[]) => {
      const sql = Prisma.sql(strings, ...args);
      expect(sql.sql).toMatch(/INSERT INTO "stock_reservation".*'ACTIVE'.*RETURNING/s);
      expect(sql.sql).toContain('"command_key_hash" AS "commandKeyHash"');
      expect(sql.sql).toContain('"created_correlation_id" AS "createdCorrelationId"');
      const [id] = sql.values;
      if (typeof id !== 'string') throw new Error('Expected generated reservation ID');
      expect(id).toMatch(/^SRV_/);
      expect(sql.values).toStrictEqual([
        id,
        organizationId,
        item.warehouseId,
        item.id,
        organizationId,
        orderReference,
        quantity,
        expiresAt,
        keyHash,
        at,
        userId,
        correlationId,
        at,
      ]);
      return returnRows({
        id,
        organizationId,
        warehouseId: item.warehouseId,
        stockItemId: item.id,
        holderOrganizationId: organizationId,
        orderReference,
        quantity,
        expiresAt,
        status: 'ACTIVE',
        version: 1,
        endedAt: null,
        endedBy: null,
        commandKeyHash: keyHash,
        createdCorrelationId: correlationId,
        createdBy: userId,
        createdAt: new Date(at),
        updatedAt: new Date(at),
      });
    });
  const tx = {
    $queryRaw: query,
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ now: at }]),
  } as unknown as ExtendedPrismaClient;
  const prisma = {
    transaction: (work: (client: ExtendedPrismaClient) => Promise<ReservationBatchView>) =>
      work(tx),
  } as unknown as PrismaService;
  const stock = new StockRepository(prisma);
  const reservations = new ReservationRepository(prisma);
  const publisher = new EventPublisher(env);
  const expiry = new ReservationExpiry(prisma, reservations, stock, publisher, env);
  const service = new ReservationService(
    reservations,
    stock,
    expiry,
    new InventoryAccess(env),
    publisher,
    new CommandRunner(prisma, expiry, env),
    env,
  );
  const insert = jest.spyOn(reservations, 'insert');
  const movement = jest.spyOn(stock, 'insertMovement').mockImplementation(async (_, input) => ({
    ...input,
    organizationId,
    warehouseId: item.warehouseId,
    stockItemId: item.id,
    onHandAfter: input.item.onHandQuantity,
    reservedAfter: input.item.reservedQuantity,
    itemVersion: input.item.version,
    createdAt: at,
    createdBy: userId,
  }));
  const enqueue = jest.spyOn(publisher, 'enqueue').mockResolvedValue(undefined);
  const complete = jest.fn(async (_tx: ExtendedPrismaClient, view: ReservationBatchView) => view);
  const reserve = (): Promise<ReservationBatchView> =>
    runWithContext(context, () =>
      service.reserve(dto, { keyHash, fence: { hold: jest.fn(), complete } }),
    );
  return { reserve, insert, movement, enqueue, complete, tx };
}

describe('ReservationRepository.insert during reserve', () => {
  it.each([true, false])(
    'records a verified reservation once (order and expiry: %s)',
    async (details) => {
      const { reserve, insert, movement, enqueue, complete, tx } = setup((row) => [row], details);
      const view = await reserve();
      const [reservation] = view.reservations;
      const id = reservation?.id;
      const orderReference = details ? order : null;
      const expiresAt = details ? expiryTime.toISOString() : null;
      expect(id).toMatch(/^SRV_/);
      expect(reservation).toMatchObject({
        organizationId,
        orderReference,
        expiresAt,
        quantity,
        status: 'ACTIVE',
        version: 1,
      });
      const verified = await insert.mock.results[0]?.value;
      expect(verified).not.toHaveProperty('commandKeyHash');
      expect(verified).not.toHaveProperty('createdCorrelationId');
      expect(movement).toHaveBeenCalledTimes(1);
      expect(movement).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          type: 'RESERVE',
          reservationId: id,
          reservedDelta: quantity,
          sourceReference: orderReference,
        }),
      );
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          eventName: 'STOCK_RESERVED',
          organizationId,
          payload: expect.objectContaining({
            reservationId: id,
            quantity,
            expiresAt,
            orderReference,
          }),
        }),
      );
      expect(complete).toHaveBeenCalledTimes(1);
      expect(complete).toHaveBeenCalledWith(tx, view);
    },
  );

  it.each<[string, ReturnRows, boolean?]>([
    ['no result', () => null],
    ['no rows', () => []],
    ['null row', () => [null]],
    ['duplicate rows', (row) => [row, { ...row }]],
    ['different ID', (row) => [{ ...row, id: 'another-id' }]],
    ['other tenant', (row) => [{ ...row, organizationId: 'another-owner' }]],
    ['other warehouse', (row) => [{ ...row, warehouseId: 'another-warehouse' }]],
    ['other item', (row) => [{ ...row, stockItemId: 'another-item' }]],
    ['other holder', (row) => [{ ...row, holderOrganizationId: 'another-holder' }]],
    ['other order', (row) => [{ ...row, orderReference: 'another-order' }]],
    ['missing order', (row) => [{ ...row, orderReference: null }]],
    ['unexpected order', (row) => [{ ...row, orderReference: order }], false],
    ['changed quantity', (row) => [{ ...row, quantity: quantity + 1 }]],
    ['inactive status', (row) => [{ ...row, status: 'RELEASED' }]],
    ['later version', (row) => [{ ...row, version: 2 }]],
    ['end time', (row) => [{ ...row, endedAt: at }]],
    ['end actor', (row) => [{ ...row, endedBy: userId }]],
    ['changed expiry', (row) => [{ ...row, expiresAt: later }]],
    ['missing expiry', (row) => [{ ...row, expiresAt: null }]],
    ['unexpected expiry', (row) => [{ ...row, expiresAt: expiryTime }], false],
    ['malformed expiry', (row) => [{ ...row, expiresAt: expiryTime.toISOString() }]],
    ['other command', (row) => [{ ...row, commandKeyHash: 'another-hash' }]],
    ['other actor', (row) => [{ ...row, createdBy: 'another-actor' }]],
    ['other correlation', (row) => [{ ...row, createdCorrelationId: 'another-request' }]],
    ['changed creation time', (row) => [{ ...row, createdAt: later }]],
    ['invalid creation time', (row) => [{ ...row, createdAt: new Date(NaN) }]],
    ['changed update time', (row) => [{ ...row, updatedAt: later }]],
  ])('rejects %s before recording a movement, event or receipt', async (...[, rows, details]) => {
    const { reserve, movement, enqueue, complete } = setup(rows, details);
    await expect(reserve()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Reservation insert could not be verified',
    });
    expect(movement).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });
});
