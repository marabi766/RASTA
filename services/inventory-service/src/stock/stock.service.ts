import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import { RastaError, getContext } from '@rasta/nest-common';
import { InventoryAccess, type Acting } from '../access/access';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import { ExpiryBacklog, ReservationExpiry } from '../reservation/expiry';
import type { Command } from '../shared/command';
import { transactionNow } from '../shared/clock';
import { stockOverdrawn } from '../shared/command';
import { CommandRunner } from '../shared/command-runner';
import { MAX_QUANTITY, pageOf, type CursorPage } from '../shared/dto';
import { refusal } from '../shared/refusal';
import { WarehouseRepository } from '../warehouse/warehouse.repository';
import type {
  AdjustStockDto,
  ListMovementsQuery,
  ListStockQuery,
  ReceiveStockDto,
  StockChangeView,
  StockItemView,
  StockMovementView,
} from './dto';
import { stockChangeViewSchema } from './dto';
import { stockFacts } from './facts';
import { type StockItemRow, StockRepository } from './stock.repository';
import { toStockItemView, toStockMovementView } from './views';

/**
 * Stock balances and the two commands that change on hand without a reservation (ADR-056 § 3):
 * `ReceiveStock` and `AdjustStock` — the latter also ADR-056's "direct issue without a
 * reservation". Each is one transaction under the stock item's row lock (`CommandRunner`); the
 * reads are the owner's, tenant-guarded.
 */
@Injectable()
export class StockService {
  constructor(
    private readonly stock: StockRepository,
    private readonly warehouses: WarehouseRepository,
    private readonly expiry: ReservationExpiry,
    private readonly access: InventoryAccess,
    private readonly publisher: EventPublisher,
    private readonly runner: CommandRunner,
  ) {}

  // -- commands -----------------------------------------------------------------------------

  /** Check the warehouse before key access and again on execution, including first receipts. */
  async assertCanReceive(warehouseId: string): Promise<Acting> {
    const acting = this.access.assertOperator();
    const warehouse = await this.warehouses.find(acting.organizationId, warehouseId);
    if (
      !warehouse ||
      warehouse.organizationId !== acting.organizationId ||
      warehouse.id !== warehouseId
    ) {
      throw RastaError.notFound('Warehouse', warehouseId);
    }
    return acting;
  }

  /** Check ownership before key access. Execution still locks the tenant's item independently. */
  async assertCanAdjust(stockItemId: string): Promise<void> {
    const { organizationId } = this.access.assertOperator();
    const item = await this.stock.findItem(organizationId, stockItemId);
    assertStockIdentity(item, organizationId, stockItemId);
  }

  /** Stock arrived: on hand grows. The stock item is created on its product's first receipt. */
  async receive(dto: ReceiveStockDto, command: Command<StockChangeView>): Promise<StockChangeView> {
    const acting = await this.assertCanReceive(dto.warehouseId);
    const correlationId = getContext().correlationId;

    return this.runner.runLocked(
      'receive',
      command.fence,
      stockOverdrawn,
      async (tx) => {
        // Empty-item creation has no expiry decision. Keep its creation metadata unchanged.
        const createdAt = await transactionNow(tx);
        const itemId = await this.stock.ensureItem(tx, {
          id: newId(ID_PREFIX.stockItem),
          organizationId: acting.organizationId,
          warehouseId: dto.warehouseId,
          productId: dto.productId,
          actor: acting.userId,
          at: createdAt,
        });
        const locked = await this.stock.lock(tx, acting.organizationId, itemId);
        assertStockIdentity(locked, acting.organizationId, itemId);
        // The receipt names the warehouse and product independently of ensureItem's ID.
        if (locked.warehouseId !== dto.warehouseId || locked.productId !== dto.productId) {
          throw RastaError.notFound('StockItem', itemId);
        }
        const candidates = await this.expiry.lockCandidates(tx, locked);
        return { locked, candidates };
      },
      async (tx, at, { locked, candidates }) => {
        // A backlog left past the batch cannot change a receipt: it is about reserved, not on hand.
        const { item } = await this.expiry.expireDue(
          tx,
          locked,
          at,
          correlationId,
          'command',
          candidates,
        );

        if (item.onHandQuantity + dto.quantity > MAX_QUANTITY) {
          throw refusal(
            'stock',
            'QUANTITY_OUT_OF_RANGE',
            'On hand would pass the largest quantity stored',
            {
              stockItemId: item.id,
            },
          );
        }
        const moved = await this.stock.move(
          tx,
          item,
          { onHand: dto.quantity, reserved: 0 },
          acting.userId,
          at,
        );
        const movement = await this.stock.insertMovement(tx, {
          id: newId(ID_PREFIX.movement),
          item: moved,
          type: 'RECEIPT',
          onHandDelta: dto.quantity,
          reservedDelta: 0,
          reservationId: null,
          sourceReference: dto.sourceReference ?? null,
          commandKeyHash: command.keyHash,
          correlationId,
          actor: acting.userId,
          at,
        });
        await this.publisher.enqueue(tx, {
          eventName: 'STOCK_RECEIVED',
          aggregateId: moved.id,
          organizationId: moved.organizationId,
          occurredAt: at,
          payload: {
            ...stockFacts(moved, movement.id),
            quantity: dto.quantity,
            sourceReference: dto.sourceReference ?? null,
            receivedBy: acting.userId,
            receivedAt: at.toISOString(),
          },
        });
        return { stockItem: toStockItemView(moved), movement: toStockMovementView(movement) };
      },
    );
  }

  /**
   * On hand corrected by a signed delta. Never below what is reserved — a reservation is a
   * promise the stock must still keep — and never past the largest quantity stored. No reason
   * code and no second approval: none is decided (Q-109); the operator, the movement and its
   * event are the record.
   */
  async adjust(dto: AdjustStockDto, command: Command<StockChangeView>): Promise<StockChangeView> {
    const acting = this.access.assertOperator();
    const correlationId = getContext().correlationId;

    return this.runner.runLocked(
      'adjust',
      command.fence,
      stockOverdrawn,
      async (tx) => {
        const locked = await this.stock.lock(tx, acting.organizationId, dto.stockItemId);
        assertStockIdentity(locked, acting.organizationId, dto.stockItemId);
        const candidates = await this.expiry.lockCandidates(tx, locked);
        return { locked, candidates };
      },
      async (tx, at, { locked, candidates }) => {
        // Below zero, on hand is refused whatever expires: expiry gives back reserved, never on
        // hand. Final, before any expiry runs.
        if (locked.onHandQuantity + dto.quantityDelta < 0) throw onHandBelowReserved(locked.id);
        const { item, backlogQuantity } = await this.expiry.expireDue(
          tx,
          locked,
          at,
          correlationId,
          'command',
          candidates,
        );

        const onHandAfter = item.onHandQuantity + dto.quantityDelta;
        if (onHandAfter < item.reservedQuantity) {
          // Below what live reservations hold, even with every due one past the batch expired:
          // the refusal is final.
          if (onHandAfter < item.reservedQuantity - backlogQuantity) {
            throw onHandBelowReserved(item.id);
          }
          // Below reserved only while the backlog still counts in it: expired, it makes room —
          // not sure yet.
          throw new ExpiryBacklog(item.organizationId, [item.id]);
        }
        if (onHandAfter > MAX_QUANTITY) {
          throw refusal(
            'stock',
            'QUANTITY_OUT_OF_RANGE',
            'On hand would pass the largest quantity stored',
            {
              stockItemId: item.id,
            },
          );
        }
        const moved = await this.stock.move(
          tx,
          item,
          { onHand: dto.quantityDelta, reserved: 0 },
          acting.userId,
          at,
        );
        const movement = await this.stock.insertMovement(tx, {
          id: newId(ID_PREFIX.movement),
          item: moved,
          type: 'ADJUSTMENT',
          onHandDelta: dto.quantityDelta,
          reservedDelta: 0,
          reservationId: null,
          sourceReference: dto.sourceReference ?? null,
          commandKeyHash: command.keyHash,
          correlationId,
          actor: acting.userId,
          at,
        });
        await this.publisher.enqueue(tx, {
          eventName: 'STOCK_ADJUSTED',
          aggregateId: moved.id,
          organizationId: moved.organizationId,
          occurredAt: at,
          payload: {
            ...stockFacts(moved, movement.id),
            quantityDelta: dto.quantityDelta,
            sourceReference: dto.sourceReference ?? null,
            adjustedBy: acting.userId,
            adjustedAt: at.toISOString(),
          },
        });
        return { stockItem: toStockItemView(moved), movement: toStockMovementView(movement) };
      },
    );
  }

  // -- reads --------------------------------------------------------------------------------

  async get(id: string): Promise<StockItemView> {
    const { organizationId } = this.access.assertReader();
    const row = await this.stock.findItem(organizationId, id);
    if (!row) throw RastaError.notFound('StockItem', id);
    return toStockItemView(row);
  }

  async list(query: ListStockQuery): Promise<CursorPage<StockItemView>> {
    const { organizationId } = this.access.assertReader();
    const rows = await this.stock.listItems(organizationId, {
      ...(query.warehouseId === undefined ? {} : { warehouseId: query.warehouseId }),
      ...(query.productId === undefined ? {} : { productId: query.productId }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      limit: query.limit,
    });
    return pageOf(rows, query.limit, toStockItemView);
  }

  /** The ledger, newest first: of one item, of one warehouse, or of the owner's every item. */
  async movements(query: ListMovementsQuery): Promise<CursorPage<StockMovementView>> {
    const { organizationId } = this.access.assertReader();
    const rows = await this.stock.listMovements(organizationId, {
      ...(query.stockItemId === undefined ? {} : { stockItemId: query.stockItemId }),
      ...(query.warehouseId === undefined ? {} : { warehouseId: query.warehouseId }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      limit: query.limit,
    });
    return pageOf(rows, query.limit, toStockMovementView);
  }

  /** Resolve from the request alone. The retained JSON is never an object lookup authority. */
  async verifyReplay(
    dto: ReceiveStockDto | AdjustStockDto,
    keyHash: string,
    stored: unknown,
  ): Promise<void> {
    const { organizationId, userId } = this.access.assertOperator();
    const receipt = 'warehouseId' in dto;
    const target = receipt
      ? { warehouseId: dto.warehouseId, productId: dto.productId }
      : { id: dto.stockItemId };
    const item = await this.stock.findCommandItem(organizationId, target);
    if (
      !item ||
      item.organizationId !== organizationId ||
      (receipt
        ? item.warehouseId !== dto.warehouseId || item.productId !== dto.productId
        : item.id !== dto.stockItemId)
    ) {
      throw invalidReplay();
    }

    const movement = await this.stock.findCommandMovement(organizationId, item.id, keyHash);
    if (
      !movement ||
      movement.organizationId !== organizationId ||
      movement.stockItemId !== item.id ||
      movement.warehouseId !== item.warehouseId ||
      movement.commandKeyHash !== keyHash ||
      movement.createdBy !== userId ||
      movement.type !== (receipt ? 'RECEIPT' : 'ADJUSTMENT') ||
      movement.onHandDelta !== (receipt ? dto.quantity : dto.quantityDelta) ||
      movement.sourceReference !== (dto.sourceReference ?? null) ||
      movement.reservationId !== null ||
      movement.reservedDelta !== 0 ||
      movement.itemVersion < 1 ||
      movement.itemVersion > item.version ||
      movement.reservedAfter < 0 ||
      movement.onHandAfter < movement.reservedAfter
    ) {
      throw invalidReplay();
    }

    // Only the latest version can use the current updatedAt. Rebuild an older
    // version's GREATEST clamp from creation and the append-only ledger prefix.
    let updatedAt = item.updatedAt;
    if (movement.itemVersion < item.version) {
      const latest = await this.stock.latestMovementTime(
        organizationId,
        item.id,
        movement.itemVersion,
      );
      if (!latest || latest < movement.createdAt) throw invalidReplay();
      updatedAt = latest < item.createdAt ? item.createdAt : latest;
    } else if (
      item.onHandQuantity !== movement.onHandAfter ||
      item.reservedQuantity !== movement.reservedAfter ||
      updatedAt < movement.createdAt
    ) {
      throw invalidReplay();
    }
    const expected: StockChangeView = {
      stockItem: toStockItemView({
        ...item,
        onHandQuantity: movement.onHandAfter,
        reservedQuantity: movement.reservedAfter,
        availableQuantity: movement.onHandAfter - movement.reservedAfter,
        version: movement.itemVersion,
        updatedAt,
      }),
      movement: toStockMovementView(movement),
    };
    if (!stockChangeViewSchema.safeParse(stored).success || !isDeepStrictEqual(stored, expected)) {
      throw invalidReplay();
    }
  }
}

type StockIdentity = Pick<StockItemRow, 'organizationId' | 'id'>;

function assertStockIdentity(
  item: StockIdentity | null,
  organizationId: string,
  stockItemId: string,
): asserts item is StockIdentity {
  if (!item || item.organizationId !== organizationId || item.id !== stockItemId) {
    throw RastaError.notFound('StockItem', stockItemId);
  }
}

function invalidReplay(): RastaError {
  return RastaError.internal('Stored stock response could not be verified');
}

/** The final refusal of an adjustment that would leave on hand below what is reserved. */
function onHandBelowReserved(stockItemId: string): RastaError {
  return refusal(
    'stock',
    'ON_HAND_WOULD_BE_NEGATIVE',
    'On hand would fall below what is reserved',
    {
      stockItemId,
    },
  );
}
