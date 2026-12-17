import { getContext } from '@rasta/nest-common';
import { SERVICE_NAME, type InventoryEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { expiryKeyHash } from '../shared/command';
import { StockRepository, type StockItemRow } from '../stock/stock.repository';
import { EXPIRY_ACTOR, ReservationExpiry } from './expiry';
import { ReservationRepository, type ReservationRow } from './reservation.repository';

const at = new Date('2026-03-01T10:00:00Z');
const correlationId = 'corr-test-expiry';
const item: StockItemRow = {
  id: 'stock-a',
  organizationId: 'ORG-A',
  warehouseId: 'warehouse-a',
  productId: 'product-a',
  onHandQuantity: 10,
  reservedQuantity: 6,
  availableQuantity: 4,
  version: 1,
  createdAt: at,
  updatedAt: at,
};
const first: ReservationRow = {
  id: 'reservation-a',
  organizationId: item.organizationId,
  holderOrganizationId: item.organizationId,
  stockItemId: item.id,
  warehouseId: item.warehouseId,
  orderReference: null,
  quantity: 2,
  status: 'ACTIVE',
  expiresAt: at,
  createdAt: new Date('2026-03-01T09:00:00Z'),
  createdBy: 'user-test',
  endedBy: null,
  endedAt: null,
  updatedAt: new Date('2026-03-01T09:00:00Z'),
  version: 1,
};
const second = { ...first, id: 'reservation-b' };
const third = { ...first, id: 'reservation-c' };
const batchSize = 2;

function expired(row: ReservationRow): ReservationRow {
  return {
    ...row,
    status: 'EXPIRED',
    endedBy: SERVICE_NAME,
    endedAt: new Date(at),
    updatedAt: new Date(at),
    version: row.version + 1,
  };
}

function setup() {
  const clock = jest.fn().mockResolvedValue([{ now: at }]);
  const tx = { $queryRaw: jest.fn(), $queryRawUnsafe: clock } as unknown as ExtendedPrismaClient;
  const prisma = {
    transaction: (work: (client: ExtendedPrismaClient) => Promise<unknown>) => work(tx),
  } as unknown as PrismaService;
  const env = {
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules: ['inventory'] }),
    INVENTORY_LOCK_TIMEOUT_MS: 1000,
    INVENTORY_RESERVATION_EXPIRY_BATCH_SIZE: batchSize,
  } as InventoryEnv;
  const reservations = new ReservationRepository(prisma);
  const stock = new StockRepository(prisma);
  const publisher = new EventPublisher(env);
  const expiry = new ReservationExpiry(prisma, reservations, stock, publisher, env);
  const lock = jest.spyOn(stock, 'lock').mockResolvedValue(item);
  const candidates = jest.spyOn(reservations, 'lockExpirable').mockResolvedValue([first]);
  const end = jest.spyOn(reservations, 'end').mockResolvedValue(expired(first));
  let balance = item;
  const move = jest.spyOn(stock, 'move').mockImplementation(async (_, identity, delta) => {
    balance = {
      ...balance,
      ...identity,
      reservedQuantity: balance.reservedQuantity + delta.reserved,
      availableQuantity: balance.availableQuantity - delta.reserved,
      version: balance.version + 1,
    };
    return balance;
  });
  const movement = jest.spyOn(stock, 'insertMovement').mockImplementation(async (_, input) => ({
    ...input,
    organizationId: input.item.organizationId,
    warehouseId: input.item.warehouseId,
    stockItemId: input.item.id,
    onHandAfter: input.item.onHandQuantity,
    reservedAfter: input.item.reservedQuantity,
    itemVersion: input.item.version,
    createdAt: input.at,
    createdBy: input.actor,
  }));
  const enqueue = jest.spyOn(publisher, 'enqueue').mockImplementation(async () => {
    expect(getContext()).toMatchObject({
      organizationId: item.organizationId,
      correlationId,
      callerService: SERVICE_NAME,
    });
  });
  const dueQuantity = jest.spyOn(reservations, 'dueQuantity').mockResolvedValue(third.quantity);
  const run = (path: 'command' | 'sweeper' = 'sweeper') =>
    path === 'command'
      ? expiry.expireDue(tx, item, at, correlationId, path, [first])
      : expiry.expireBatch(item.organizationId, item.id, correlationId, path);
  const expectNoEffects = (): void => {
    for (const effect of [end, move, movement, enqueue, dueQuantity]) {
      expect(effect).not.toHaveBeenCalled();
    }
  };
  return {
    expiry,
    tx,
    lock,
    candidates,
    clock,
    end,
    move,
    movement,
    enqueue,
    dueQuantity,
    run,
    expectNoEffects,
  };
}

describe('ReservationExpiry', () => {
  it.each([{ organizationId: 'ORG-B' }, { id: 'stock-b' }])(
    'rejects a substituted stock lock before locking reservations (%j)',
    async (patch) => {
      const p = setup();
      p.lock.mockResolvedValue({ ...item, ...patch });
      await expect(p.run()).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: 'StockItem not found',
      });
      expect(p.candidates).not.toHaveBeenCalled();
      expect(p.clock).not.toHaveBeenCalled();
      p.expectNoEffects();
    },
  );

  it('leaves a skipped stock lock for its owner', async () => {
    const p = setup();
    p.lock.mockResolvedValue(null);
    await expect(p.run()).resolves.toBeNull();
    expect(p.lock).toHaveBeenCalledWith(p.tx, item.organizationId, item.id, { skipLocked: true });
    expect(p.candidates).not.toHaveBeenCalled();
    expect(p.clock).not.toHaveBeenCalled();
    p.expectNoEffects();
  });

  it.each([
    { organizationId: 'ORG-B' },
    { holderOrganizationId: 'ORG-B' },
    { stockItemId: 'stock-b' },
    { warehouseId: 'warehouse-b' },
    { id: first.id, version: 2 },
  ])('rejects the entire batch for an invalid second candidate (%j)', async (patch) => {
    const p = setup();
    p.candidates.mockResolvedValue([first, { ...second, ...patch }]);
    await expect(p.run()).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'StockReservation not found',
    });
    p.expectNoEffects();
  });

  it('checks even a future duplicate beyond the batch limit on the command path', async () => {
    const p = setup();
    const future = new Date('2026-03-02T00:00:00Z');
    await expect(
      p.expiry.expireDue(p.tx, item, at, correlationId, 'command', [
        first,
        second,
        { ...first, expiresAt: future },
      ]),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    p.expectNoEffects();
  });

  describe.each(['command', 'sweeper'] as const)('%s expiry', (path) => {
    it.each<Partial<ReservationRow>>([
      { quantity: first.quantity - 1 },
      { quantity: first.quantity + 1 },
      { id: second.id },
      { organizationId: 'ORG-B' },
      { holderOrganizationId: 'ORG-B' },
      { stockItemId: 'stock-b' },
      { warehouseId: 'warehouse-b' },
      { orderReference: 'order-test-other' },
      { createdBy: 'user-test-other' },
      { createdAt: at },
      { expiresAt: null },
      { expiresAt: first.createdAt },
      { status: 'ACTIVE' },
      { status: 'RELEASED' },
      { status: 'CONSUMED' },
      { version: first.version },
      { version: first.version + 2 },
      { endedBy: null },
      { endedBy: first.createdBy },
      { endedAt: null },
      { endedAt: new Date(at.getTime() - 1) },
      { updatedAt: first.updatedAt },
    ])('refuses an altered end result before release (%j)', async (patch) => {
      const p = setup();
      p.end.mockResolvedValueOnce({ ...expired(first), ...patch });
      await expect(p.run(path)).rejects.toMatchObject({
        status: 500,
        code: 'INTERNAL_ERROR',
        message: 'Reservation transition could not be verified',
      });
      expect(p.end).toHaveBeenCalledTimes(1);
      for (const effect of [p.move, p.movement, p.enqueue, p.dueQuantity]) {
        expect(effect).not.toHaveBeenCalled();
      }
    });

    it('releases the locked quantity once even if a retry misses the transition', async () => {
      const p = setup();
      p.end.mockResolvedValueOnce(expired(first)).mockResolvedValueOnce(null);
      await expect(p.run(path)).resolves.toMatchObject({
        expired: 1,
        item: { reservedQuantity: item.reservedQuantity - first.quantity },
      });
      await expect(p.run(path)).resolves.toMatchObject({ expired: 0 });
      expect(p.end).toHaveBeenCalledTimes(2);
      for (const effect of [p.move, p.movement, p.enqueue]) {
        expect(effect).toHaveBeenCalledTimes(1);
      }
      expect(p.move).toHaveBeenCalledWith(
        p.tx,
        item,
        { onHand: 0, reserved: -first.quantity },
        SERVICE_NAME,
        at,
      );
      expect(p.movement).toHaveBeenCalledWith(
        p.tx,
        expect.objectContaining({
          type: 'RELEASE',
          reservationId: first.id,
          reservedDelta: -first.quantity,
          commandKeyHash: expiryKeyHash(first.id),
          actor: SERVICE_NAME,
          correlationId,
          at,
        }),
      );
      expect(p.enqueue).toHaveBeenCalledWith(
        p.tx,
        expect.objectContaining({
          eventName: 'STOCK_RELEASED',
          aggregateId: item.id,
          organizationId: item.organizationId,
          occurredAt: at,
          payload: expect.objectContaining({
            reservationId: first.id,
            holderOrganizationId: first.holderOrganizationId,
            quantity: first.quantity,
            releasedAt: at.toISOString(),
            releasedBy: null,
            reason: 'EXPIRED',
          }),
        }),
      );
    });
  });

  it('rejects a substituted second end result before releasing any stock', async () => {
    const p = setup();
    p.candidates.mockResolvedValue([first, second]);
    p.end.mockResolvedValueOnce(expired(first)).mockResolvedValueOnce(expired(first));
    await expect(p.run()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(p.end).toHaveBeenCalledTimes(2);
    expect(p.move).not.toHaveBeenCalled();
    expect(p.movement).not.toHaveBeenCalled();
    expect(p.enqueue).not.toHaveBeenCalled();
  });

  it('does not release stock again after a missed transition or expire a future row', async () => {
    const p = setup();
    p.candidates.mockResolvedValue([
      first,
      { ...second, expiresAt: new Date('2026-03-02T00:00:00Z') },
    ]);
    p.end.mockResolvedValueOnce(null);
    await expect(p.run()).resolves.toEqual({
      item,
      expired: 0,
      backlog: false,
      backlogQuantity: 0,
    });
    expect(p.end).toHaveBeenCalledTimes(1);
    expect(p.end).toHaveBeenCalledWith(
      p.tx,
      { id: first.id, organizationId: first.organizationId, version: first.version },
      'EXPIRED',
      EXPIRY_ACTOR,
      at,
    );
    expect(p.move).not.toHaveBeenCalled();
    expect(p.movement).not.toHaveBeenCalled();
    expect(p.enqueue).not.toHaveBeenCalled();
    expect(p.dueQuantity).not.toHaveBeenCalled();
  });

  it('expires only the bounded due batch at the post-lock instant and reports the backlog', async () => {
    const p = setup();
    p.candidates.mockResolvedValue([first, second, third]);
    p.end.mockResolvedValueOnce(expired(first)).mockResolvedValueOnce(expired(second));
    await expect(p.run()).resolves.toMatchObject({
      item: { ...item, reservedQuantity: 2, availableQuantity: 8, version: 3 },
      expired: 2,
      backlog: true,
      backlogQuantity: third.quantity,
    });
    expect(p.candidates).toHaveBeenCalledWith(p.tx, item.organizationId, item.id, batchSize + 1);
    expect(p.clock).toHaveBeenCalledTimes(1);
    expect(p.candidates.mock.invocationCallOrder[0]).toBeLessThan(
      p.clock.mock.invocationCallOrder[0]!,
    );
    expect(p.dueQuantity).toHaveBeenCalledWith(p.tx, item.organizationId, item.id, at);
    for (const effect of [p.end, p.move, p.movement, p.enqueue]) {
      expect(effect).toHaveBeenCalledTimes(batchSize);
    }
    for (const row of [first, second]) {
      expect(p.end).toHaveBeenCalledWith(
        p.tx,
        { id: row.id, organizationId: row.organizationId, version: row.version },
        'EXPIRED',
        EXPIRY_ACTOR,
        at,
      );
      expect(p.movement).toHaveBeenCalledWith(
        p.tx,
        expect.objectContaining({
          type: 'RELEASE',
          reservationId: row.id,
          onHandDelta: 0,
          reservedDelta: -row.quantity,
          at,
        }),
      );
      expect(p.enqueue).toHaveBeenCalledWith(
        p.tx,
        expect.objectContaining({
          eventName: 'STOCK_RELEASED',
          aggregateId: item.id,
          organizationId: item.organizationId,
          occurredAt: at,
          payload: expect.objectContaining({
            reservationId: row.id,
            releasedBy: null,
            reason: 'EXPIRED',
          }),
        }),
      );
    }
  });
});
