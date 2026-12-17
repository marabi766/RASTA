import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { ERROR_CODES } from '@rasta/contracts';
import { RastaError, getContext, getOrganizationId } from '@rasta/nest-common';
import { assertNotAuditor, assertOrderVisible, type OrderParties } from '../access/access';
import { assertReturnShipmentsEnabled } from '../config/return-shipments';
import { SERVICE_NAME, type MarketplaceEnv } from '../config/env';
import { MARKETPLACE_EVENTS } from '../events/events';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import { returnRefusalsTotal, returnTransitionsTotal } from '../observability/metrics';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { invalidReplay, type RecordResponse } from '../shared/idempotency';
import { isUniqueViolation, violatedConstraint } from '../shared/prisma-errors';
import { ENV } from '../tokens';
import type {
  CancelReturnDto,
  CreateReturnDto,
  DecideReturnDto,
  ListReturnsQuery,
  ReturnRequestView,
} from './dto';
import {
  RETURN_AUTHORISATION,
  assertReturnVisible,
  type ReturnCommand,
  type ReturnParties,
} from './return-access';
import { RETURN_GOODS_OWNER, type ReturnGoodsOwner } from './return-goods';
import { ReturnRepository, type ReturnRequestRow } from './return.repository';
import {
  RETURN_STATUSES_HOLDING_UNITS,
  assertReturnTransition,
  versionAfter,
  type ReturnStatus,
} from './state-machine';

/** What a party's command can move a request to; the physical states are inventory's events. */
type DecidedStatus = 'AUTHORIZED' | 'REJECTED' | 'CANCELLED';
import { toReturnView } from './views';

const DAY_MS = 24 * 60 * 60 * 1000;

/** One request per (buyer, command key): the database backstop of the creation key. */
const REQUEST_COMMAND_INDEX = 'ux_return_request_command';

function unverifiedDecision(): RastaError {
  return new RastaError(ERROR_CODES.INTERNAL_ERROR, 'Return decision could not be verified');
}

function unverifiedRelease(): RastaError {
  return new RastaError(
    ERROR_CODES.INTERNAL_ERROR,
    'Return dispatch release could not be verified',
  );
}

/** Even on supplier reads, the buyer owns every line of the filing. */
export function hasBoundLines(row: ReturnRequestRow): boolean {
  return (
    Array.isArray(row.lines) &&
    row.lines.length > 0 &&
    row.lines.every(
      (line) => line.organizationId === row.organizationId && line.returnRequestId === row.id,
    )
  );
}

/** The database orders lines by generated id, independently of the buyer's submission order. */
function byLineId(row: ReturnRequestRow): ReturnRequestRow {
  return { ...row, lines: row.lines.toSorted((a, b) => a.id.localeCompare(b.id)) };
}

/** Whether a unique violation is the creation key's, by index name or by its column. */
function isRequestCommandIndex(target: string | undefined): boolean {
  return (
    target !== undefined &&
    (target === REQUEST_COMMAND_INDEX ||
      target.includes('command_key_hash') ||
      target.includes('commandKeyHash'))
  );
}

/** The order status a return may be asked of (Q-132, temporary decision): only a settled order. */
const RETURNABLE_ORDER_STATUS = 'COMPLETED';

/**
 * The return request's commands (ADR-048 § 2, § 3; RUN-005): the buyer asks and withdraws, the
 * supplier authorizes or rejects. Marketplace owns the request and this commercial decision; it
 * moves no goods (inventory-service's) and no money (economic-service's).
 *
 * Every command is one database transaction doing the same things in the same order:
 *
 *   1. lock the row — the order for a new request, the request for a decision — so two commands
 *      on one aggregate serialise;
 *   2. check who may (`return-access.ts`), then whether the move is legal (`state-machine.ts`);
 *   3. write the new state, its history row and its outbox event together, and the idempotent
 *      response last (ADR-021).
 *
 * The database holds the same lifecycle in a trigger, so a command that forgets a step is refused
 * there too; the checks here exist to answer with the right status code and a useful message.
 */
@Injectable()
export class ReturnService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: ReturnRepository,
    private readonly events: EventPublisher,
    @Inject(ENV) private readonly env: MarketplaceEnv,
    @Inject(RETURN_GOODS_OWNER) private readonly goods: ReturnGoodsOwner,
  ) {}

  /** Check the parent order before key access, even if a stored return exists. */
  async assertRequestAllowed(orderId: string): Promise<void> {
    this.assertRequestBuyer(await this.repository.findOrderParties(orderId), orderId);
  }

  private assertRequestBuyer(
    order: OrderParties | null,
    orderId: string,
  ): asserts order is OrderParties {
    if (!order || order.id !== orderId) throw RastaError.notFound('Order', orderId);
    assertOrderVisible(order);
    RETURN_AUTHORISATION.request(order);
  }

  // -- the buyer asks ---------------------------------------------------------------------------

  /**
   * Asks to return goods of a completed order, inside the return window.
   *
   * The window is configuration and has no default (Q-132): unset, returns are refused outright
   * rather than judged against a number nobody decided. Quantities are checked against what the
   * order sold, less what other open requests already take — under the order's lock, so two
   * requests cannot both take the last unit; the line trigger says the same in the database.
   */
  async request(
    orderId: string,
    dto: CreateReturnDto,
    idempotencyKey: string,
    record?: RecordResponse<ReturnRequestView>,
  ): Promise<ReturnRequestView> {
    const context = getContext();
    const actor = context.userId ?? context.callerService ?? SERVICE_NAME;
    const keyHash = returnCommandHash('request', orderId, idempotencyKey);

    try {
      return await this.fileRequest(orderId, dto, keyHash, actor, record);
    } catch (error) {
      // The key already filed a request on this order, and its idempotency record — which would
      // have replayed that request — is gone: expired and claimed afresh, or purged. The command
      // index refuses a second request; the caller learns it as a conflict, not a 500, and without
      // Retry-After, because waiting will not change it (as `OrderService.place`).
      if (isUniqueViolation(error) && isRequestCommandIndex(violatedConstraint(error))) {
        returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'COMMAND_ALREADY_APPLIED' });
        throw new RastaError(
          'CONFLICT',
          'A return has already been requested on this order with this Idempotency-Key',
          // The index, never the key or its hash (S-09).
          { internalContext: { constraint: REQUEST_COMMAND_INDEX } },
        );
      }
      throw error;
    }
  }

  private fileRequest(
    orderId: string,
    dto: CreateReturnDto,
    keyHash: string,
    actor: string,
    record?: RecordResponse<ReturnRequestView>,
  ): Promise<ReturnRequestView> {
    const context = getContext();
    return this.prisma.transaction(async (tx) => {
      const order = await this.repository.lockOrder(tx, orderId);
      this.assertRequestBuyer(order, orderId);

      const at = new Date();
      this.assertReturnable(order, at);

      const sold = await this.repository.orderLines(tx, order.id, order.organizationId);
      const byId = new Map(sold.map((line) => [line.id, line]));
      const open = await this.openQuantities(tx, [...byId.keys()]);
      const lines = dto.lines.map((wanted) => {
        const line = byId.get(wanted.orderLineId);
        if (!line) {
          throw RastaError.validation(
            [
              {
                path: 'lines',
                code: 'unknown_order_line',
                message: `Order line ${wanted.orderLineId} is not a line of order ${order.id}`,
              },
            ],
            'A return names lines of its own order',
          );
        }
        const available = line.quantity - (open.get(line.id) ?? 0);
        if (wanted.quantity > available) {
          returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'QUANTITY_EXCEEDS_SOLD' });
          throw RastaError.businessRule(
            `Order line ${line.id} has ${available} unit(s) left to return, ${wanted.quantity} asked`,
            { orderLineId: line.id, available, requested: wanted.quantity },
          );
        }
        return { id: line.id, productId: line.productId, quantity: wanted.quantity };
      });

      const id = newId(ID_PREFIX.returnRequest);
      const request: Omit<ReturnRequestRow, 'lines'> = {
        id,
        organizationId: order.organizationId,
        supplierOrganizationId: order.supplierOrganizationId,
        orderId: order.id,
        status: 'REQUESTED',
        version: 1,
        reason: dto.reason,
        commandKeyHash: keyHash,
        requestedAt: at,
        requestedBy: actor,
        requestedCorrelationId: context.correlationId,
        updatedAt: at,
        authorizedAt: null,
        authorizedBy: null,
        rejectedAt: null,
        rejectedBy: null,
        cancelledAt: null,
        cancelledBy: null,
        cancelledFrom: null,
        returnShipmentId: null,
        inTransitAt: null,
        receivedAt: null,
        inspectedAt: null,
        inspectionReportDocumentId: null,
        resolvedAt: null,
        dispatchReservationId: null,
        dispatchReservedAt: null,
        dispatchReservedBy: null,
        dispatchReservedCorrelationId: null,
      };
      await this.repository.insertRequest(tx, { ...request });
      const filedLines = lines.map((line) => ({
        id: newId(ID_PREFIX.returnLine),
        organizationId: order.organizationId,
        returnRequestId: id,
        orderLineId: line.id,
        productId: line.productId,
        quantity: line.quantity,
        createdAt: at,
      }));
      for (const line of filedLines) {
        await this.repository.insertLine(tx, { ...line });
      }
      await this.repository.insertHistory(tx, {
        id: newId(ID_PREFIX.returnHistory),
        organizationId: order.organizationId,
        returnRequestId: id,
        fromStatus: null,
        toStatus: 'REQUESTED',
        version: 1,
        actorId: actor,
        correlationId: context.correlationId,
        commandKeyHash: keyHash,
        occurredAt: at,
      });
      const row = await this.repository.findWithLines(id, tx);
      // Bind the event and private receipt to these exact writes before either leaves the service.
      if (
        !row ||
        !Array.isArray(row.lines) ||
        !row.lines.every((line) => typeof line?.id === 'string') ||
        !isDeepStrictEqual(byLineId(row), byLineId({ ...request, lines: filedLines }))
      ) {
        throw new RastaError(ERROR_CODES.INTERNAL_ERROR, 'Filed return could not be verified');
      }
      const view = toReturnView(row);

      await this.events.enqueue(tx, {
        eventName: MARKETPLACE_EVENTS.RETURN_REQUESTED,
        aggregateId: id,
        organizationId: row.organizationId,
        payload: {
          ...facts(row),
          returnVersion: 1,
          requestedBy: actor,
          requestedAt: at.toISOString(),
        },
      });
      returnTransitionsTotal.inc({ service: SERVICE_NAME, to: 'REQUESTED' });

      await record?.(tx, view);
      return view;
    });
  }

  // -- the supplier decides, the buyer withdraws ------------------------------------------------

  /** REQUESTED → AUTHORIZED. The supplier agrees to take the goods back; nothing physical moves. */
  authorize(
    id: string,
    idempotencyKey: string,
    record?: RecordResponse<ReturnRequestView>,
  ): Promise<ReturnRequestView> {
    return this.decide(id, 'AUTHORIZED', 'authorize', idempotencyKey, record);
  }

  /** REQUESTED → REJECTED. The supplier refuses; the request is over. */
  reject(
    id: string,
    idempotencyKey: string,
    record?: RecordResponse<ReturnRequestView>,
  ): Promise<ReturnRequestView> {
    return this.decide(id, 'REJECTED', 'reject', idempotencyKey, record);
  }

  assertDispatchEnabled(): void {
    assertReturnShipmentsEnabled(this.env.RASTA_PROVINCE_PROFILE);
  }

  /**
   * REQUESTED|AUTHORIZED → CANCELLED. The buyer withdraws it, before any goods moved:
   *
   * - only from the status it saw (`expectedStatus`), judged under the row lock — a request the
   *   supplier authorized after the buyer's read is refused, `409`, nothing written (Codex r1 on
   *   #339, finding 1);
   * - never once inventory has reserved its dispatch, even while it still reads AUTHORIZED (Q-133
   *   (5));
   * - and from AUTHORIZED only once inventory, the owner of the goods, has said it holds no
   *   shipment for it (Q-133 (9), PM ruling): a request authorized before reservations existed —
   *   or dispatched without one — may have goods on the road this service never heard of. Asked
   *   before the transaction; no definite answer refuses the cancellation (fail closed).
   */
  async cancel(
    id: string,
    dto: CancelReturnDto,
    idempotencyKey: string,
    record?: RecordResponse<ReturnRequestView>,
  ): Promise<ReturnRequestView> {
    const goodsAbsent = await this.confirmNoGoods(id, dto.expectedStatus);
    return this.decide(id, 'CANCELLED', 'cancel', idempotencyKey, record, {
      expectedStatus: dto.expectedStatus,
      goodsAbsent,
    });
  }

  /**
   * Whether inventory confirmed it holds no shipment for an AUTHORIZED, unreserved request the
   * buyer means to cancel. `false` when the question does not arise — the caller expects REQUESTED,
   * or the request is not (or no longer) unreserved AUTHORIZED: the checks under the lock answer
   * those, and a request found AUTHORIZED there without this confirmation is refused.
   */
  private async confirmNoGoods(
    id: string,
    expected: CancelReturnDto['expectedStatus'],
  ): Promise<boolean> {
    if (expected !== 'AUTHORIZED') return false;
    // The parties first: nobody else makes this service ask inventory anything.
    const row = await this.visible(id);
    RETURN_AUTHORISATION.cancel(row);
    if (row.status !== 'AUTHORIZED' || row.dispatchReservedAt !== null) return false;

    // A historical dispatch may predate reservations. A disabled lookup cannot prove absence.
    this.assertDispatchEnabled();
    const shipment = await this.goods.shipmentOf(row.supplierOrganizationId, row.id);
    if (shipment) {
      returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'DISPATCHED' });
      throw dispatchedRefusal(row.id, shipment.id);
    }
    return true;
  }

  // -- either party reconciles a dispatch reservation ------------------------------------------

  /**
   * Releases a dispatch reservation whose dispatch never happened — inventory's transaction
   * failed or its process died after reserving (Codex r1 on #339, finding 2; Q-133 (9)(a), PM
   * ruling: no clock releases one). Either party asks; inventory answers (A-13):
   *
   * 1. outside any transaction, inventory is asked to withdraw **this** reservation. Under its own
   *    lock it either names a shipment that exists for the request — the reservation stands, 422
   *    `RETURN_DISPATCHED` — or records the reservation id as withdrawn, after which a dispatch
   *    carrying it is refused there however late it arrives. No definite answer: 503/504, nothing
   *    written;
   * 2. on "withdrawn", under the request's row lock, the reservation is cleared beside its release
   *    record (who asked, when, inventory's answer) — once: a second reconciliation finds nothing
   *    reserved, and the record is unique per reservation. The trigger clears a reservation on no
   *    other path.
   *
   * After it the buyer may cancel (inventory is asked again), and the supplier may dispatch again
   * under a new reservation.
   */
  async reconcileDispatch(
    id: string,
    idempotencyKey: string,
    record?: RecordResponse<ReturnRequestView>,
  ): Promise<ReturnRequestView> {
    this.assertDispatchEnabled();
    const context = getContext();
    const actor = context.userId ?? context.callerService ?? SERVICE_NAME;
    const keyHash = returnCommandHash('reconcile', id, idempotencyKey);

    const row = await this.visible(id);
    RETURN_AUTHORISATION.reconcile(row);
    const reservationId = row.status === 'AUTHORIZED' ? row.dispatchReservationId : null;
    if (reservationId === null) {
      returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'NOT_RESERVED' });
      throw notReservedRefusal(id);
    }

    const answer = await this.goods.withdraw(row.supplierOrganizationId, row.id, reservationId);
    if (answer.outcome === 'DISPATCHED') {
      returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'DISPATCHED' });
      throw dispatchedRefusal(row.id, answer.returnShipment.id);
    }

    return this.prisma.transaction(async (tx) => {
      const locked = await this.repository.lockRequest(tx, id, row.organizationId);
      if (!locked) throw RastaError.notFound('ReturnRequest', id);
      assertReturnVisible(locked);
      RETURN_AUTHORISATION.reconcile(locked);
      // Released by another reconciliation meanwhile (or moved on): exactly once.
      if (
        locked.status !== 'AUTHORIZED' ||
        locked.dispatchReservationId !== reservationId ||
        locked.dispatchReservedAt === null ||
        locked.dispatchReservedBy === null ||
        locked.dispatchReservedCorrelationId === null
      ) {
        returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'NOT_RESERVED' });
        throw notReservedRefusal(id);
      }

      // Bind the filing and its lines to both the withdrawal and the row now locked.
      if (!isDeepStrictEqual(row, { ...row, ...locked })) throw unverifiedRelease();
      const before = await this.repository.snapshotForDecision(tx, locked);
      if (!before || !isDeepStrictEqual(before, row)) throw unverifiedRelease();

      const at = new Date(Math.max(Date.now(), locked.updatedAt.getTime()));
      const expected: ReturnRequestRow = {
        ...before,
        dispatchReservationId: null,
        dispatchReservedAt: null,
        dispatchReservedBy: null,
        dispatchReservedCorrelationId: null,
        updatedAt: at,
      };
      const releaseId = newId(ID_PREFIX.returnDispatchRelease);
      const released = await this.repository.releaseDispatch(
        tx,
        {
          ...locked,
          dispatchReservationId: reservationId,
          dispatchReservedAt: locked.dispatchReservedAt,
          dispatchReservedBy: locked.dispatchReservedBy,
          dispatchReservedCorrelationId: locked.dispatchReservedCorrelationId,
        },
        {
          id: releaseId,
          withdrawnAt: answer.withdrawnAt,
          at,
          by: actor,
          correlationId: context.correlationId,
          commandKeyHash: keyHash,
        },
      );
      if (!released) throw RastaError.optimisticLockFailed('ReturnRequest', id);
      const after = await this.repository.findWithLines(id, tx, locked.organizationId);
      if (!after || !isDeepStrictEqual(after, expected)) throw unverifiedRelease();

      // The release's audit record, with it (AGENTS.md S-06; Codex r2 on #339, finding 1): the
      // person who reconciled, inventory's withdrawal, the reservation that ended. The request's
      // status and version do not move.
      await this.events.enqueue(tx, {
        aggregateId: locked.id,
        organizationId: locked.organizationId,
        eventName: MARKETPLACE_EVENTS.RETURN_DISPATCH_RELEASED,
        payload: {
          returnRequestId: locked.id,
          orderId: locked.orderId,
          buyerOrganizationId: locked.organizationId,
          supplierOrganizationId: locked.supplierOrganizationId,
          releaseId,
          reservationId,
          reservedAt: locked.dispatchReservedAt.toISOString(),
          withdrawnAt: answer.withdrawnAt.toISOString(),
          releasedBy: actor,
          releasedAt: at.toISOString(),
        },
      });
      returnTransitionsTotal.inc({ service: SERVICE_NAME, to: 'DISPATCH_RELEASED' });

      const view = toReturnView(after);
      await record?.(tx, view);
      return view;
    });
  }

  private async decide(
    id: string,
    to: DecidedStatus,
    command: Exclude<ReturnCommand, 'request' | 'reconcile'>,
    idempotencyKey: string,
    record?: RecordResponse<ReturnRequestView>,
    cancellation?: { expectedStatus: ReturnStatus; goodsAbsent: boolean },
  ): Promise<ReturnRequestView> {
    const context = getContext();
    const actor = context.userId ?? context.callerService ?? SERVICE_NAME;
    const keyHash = returnCommandHash(command, id, idempotencyKey);

    return this.prisma.transaction(async (tx) => {
      const locked = await this.repository.lockRequest(tx, id);
      if (!locked || locked.id !== id) throw RastaError.notFound('ReturnRequest', id);
      // Visibility before the party check, as for orders: a stranger gets 404, never the 403
      // that would confirm the request exists. A real party who tries the other side's command
      // can already see the request, so for it 403 is the truth.
      assertReturnVisible(locked);
      RETURN_AUTHORISATION[command](locked);

      // Conditional: the status the buyer saw, judged here, under the lock — not by a read the
      // supplier's authorization can overtake (Codex r1 on #339, finding 1). Before the transition
      // check: a request the buyer saw REQUESTED and the supplier has since rejected — or saw
      // AUTHORIZED and its goods have since moved it IN_TRANSIT — is a stale command, 409, not an
      // illegal one, 422 (Codex r2 on #339, finding 2).
      if (cancellation && locked.status !== cancellation.expectedStatus) {
        returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'STALE_EXPECTED_STATUS' });
        throw RastaError.optimisticLockFailed('ReturnRequest', id);
      }
      try {
        assertReturnTransition(locked.id, locked.status, to);
      } catch (error) {
        returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'ILLEGAL_TRANSITION' });
        throw error;
      }
      if (cancellation) {
        // The goods may be on the road while the request still reads AUTHORIZED: inventory
        // reserved the dispatch here before recording its shipment, and the shipment's own event
        // moves the request on later — or not at all while the mirror is off (Q-133 (5)). Read
        // under the same lock the reservation takes, so the two never both succeed.
        if (locked.dispatchReservedAt !== null) {
          returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'DISPATCH_RESERVED' });
          throw dispatchReservedRefusal(locked.id);
        }
        // AUTHORIZED and unreserved: only on inventory's word that it holds no shipment. A request
        // that became so after the question was skipped (a reservation released meanwhile) was not
        // asked about: refused, and the buyer retries.
        if (locked.status === 'AUTHORIZED' && !cancellation.goodsAbsent) {
          returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'GOODS_NOT_CONFIRMED' });
          throw RastaError.optimisticLockFailed('ReturnRequest', id);
        }
      }

      // The lock projects only lifecycle fields. Bind the private filing and its immutable lines
      // to that lock before advancing, so a crossed reread cannot supply either to the receipt.
      const before = await this.repository.snapshotForDecision(tx, locked);
      const version = versionAfter(to, locked.status);
      if (
        !before ||
        !isDeepStrictEqual(before, { ...before, ...locked }) ||
        version !== locked.version + 1 ||
        !hasBoundLines(before)
      ) {
        throw unverifiedDecision();
      }

      // Never before what it follows: a command whose transaction began before the previous move
      // committed (it then waited on the row) still records its step after that one.
      const at = new Date(Math.max(Date.now(), locked.updatedAt.getTime()));
      const change = {
        status: to,
        version,
        updatedAt: at,
        ...(to === 'AUTHORIZED' ? { authorizedAt: at, authorizedBy: actor } : {}),
        ...(to === 'REJECTED' ? { rejectedAt: at, rejectedBy: actor } : {}),
        ...(to === 'CANCELLED'
          ? {
              cancelledAt: at,
              cancelledBy: actor,
              cancelledFrom: locked.status as 'REQUESTED' | 'AUTHORIZED',
            }
          : {}),
      };
      const expected = { ...before, ...change, lines: before.lines.map((line) => ({ ...line })) };
      const moved = await this.repository.advance(tx, locked, { ...change });
      if (!moved) throw RastaError.optimisticLockFailed('ReturnRequest', id);

      await this.repository.insertHistory(tx, {
        id: newId(ID_PREFIX.returnHistory),
        organizationId: locked.organizationId,
        returnRequestId: locked.id,
        fromStatus: locked.status,
        toStatus: to,
        version,
        actorId: actor,
        correlationId: context.correlationId,
        commandKeyHash: keyHash,
        occurredAt: at,
      });

      // Both reads order lines by id. Every field outside this decision must be unchanged.
      const row = await this.repository.findWithLines(id, tx, locked.organizationId);
      if (!row || !isDeepStrictEqual(row, expected)) throw unverifiedDecision();
      await this.publish(tx, row, to, locked.status, actor, at);
      returnTransitionsTotal.inc({ service: SERVICE_NAME, to });

      const view = toReturnView(row);
      await record?.(tx, view);
      return view;
    });
  }

  private async publish(
    tx: ExtendedPrismaClient,
    row: ReturnRequestRow,
    to: DecidedStatus,
    from: ReturnStatus,
    actor: string,
    at: Date,
  ): Promise<void> {
    const common = { aggregateId: row.id, organizationId: row.organizationId };
    switch (to) {
      case 'AUTHORIZED':
        return this.events.enqueue(tx, {
          ...common,
          eventName: MARKETPLACE_EVENTS.RETURN_AUTHORIZED,
          payload: {
            ...facts(row),
            returnVersion: 2,
            authorizedBy: actor,
            authorizedAt: at.toISOString(),
          },
        });
      case 'REJECTED':
        return this.events.enqueue(tx, {
          ...common,
          eventName: MARKETPLACE_EVENTS.RETURN_REJECTED,
          payload: {
            ...facts(row),
            returnVersion: 2,
            rejectedBy: actor,
            rejectedAt: at.toISOString(),
          },
        });
      case 'CANCELLED':
        return this.events.enqueue(tx, {
          ...common,
          eventName: MARKETPLACE_EVENTS.RETURN_CANCELLED,
          payload: {
            ...facts(row),
            returnVersion: versionAfter('CANCELLED', from),
            cancelledFrom: from,
            cancelledBy: actor,
            cancelledAt: at.toISOString(),
          },
        });
    }
  }

  // -- reads ------------------------------------------------------------------------------------

  async get(id: string): Promise<ReturnRequestView> {
    const row = await this.visible(id);
    return toReturnView(row);
  }

  async list(
    query: ListReturnsQuery,
  ): Promise<{ items: ReturnRequestView[]; nextCursor: string | null }> {
    assertNotAuditor();
    const organizationId = getOrganizationId();
    const side = query.role === 'BUYER' ? 'organizationId' : 'supplierOrganizationId';
    const rows = await this.repository.list(query);
    // Verify the whole page before projecting private reasons or deriving a cursor.
    if (
      rows.some(
        (row) =>
          row[side] !== organizationId ||
          (query.orderId !== undefined && row.orderId !== query.orderId) ||
          (query.status !== undefined && row.status !== query.status) ||
          !hasBoundLines(row),
      )
    ) {
      throw new RastaError(ERROR_CODES.INTERNAL_ERROR, 'Return page could not be verified');
    }
    return {
      items: rows.map(toReturnView),
      nextCursor: rows.length === query.limit ? (rows[rows.length - 1]?.id ?? null) : null,
    };
  }

  /**
   * Whether the caller may still do what a stored response says it did (#253): the request is
   * still visible to it, and — for a decision — it is still the party that command requires.
   */
  async assertReplayVisible(
    id: string,
    command: Exclude<ReturnCommand, 'request'>,
    retry?: {
      key: string;
      body: DecideReturnDto | CancelReturnDto | undefined;
      receipt: ReturnRequestView;
    },
  ): Promise<void> {
    if (command === 'reconcile') this.assertDispatchEnabled();
    const row = await this.visibleParties(id);
    RETURN_AUTHORISATION[command](row);
    if (!retry) return;
    const { key, body, receipt } = retry;
    if (
      command === 'cancel' &&
      (!body || !('expectedStatus' in body) || body.expectedStatus !== receipt.cancelledFrom)
    )
      throw invalidReplay();
    await this.checkReceipt(row, command, key, receipt);
  }

  async assertRequestReplayVisible(
    orderId: string,
    dto: CreateReturnDto,
    key: string,
    receipt: ReturnRequestView,
  ): Promise<void> {
    const order = await this.repository.findOrderParties(orderId);
    this.assertRequestBuyer(order, orderId);
    // Stored lines follow their generated ids, not necessarily the submission order.
    const submitted = new Map(dto.lines.map((line) => [line.orderLineId, line.quantity]));
    if (receipt.reason !== dto.reason || receipt.lines.length !== submitted.size)
      throw invalidReplay();
    for (const { orderLineId, quantity } of receipt.lines) {
      if (submitted.get(orderLineId) !== quantity) throw invalidReplay();
      submitted.delete(orderLineId);
    }
    await this.checkReceipt({ ...order, id: receipt.id, orderId }, 'request', key, receipt);
  }

  private async checkReceipt(
    parties: ReturnParties,
    command: ReturnCommand,
    key: string,
    receipt: ReturnRequestView,
  ): Promise<void> {
    const status = (
      {
        request: 'REQUESTED',
        authorize: 'AUTHORIZED',
        reject: 'REJECTED',
        cancel: 'CANCELLED',
        reconcile: 'AUTHORIZED',
      } as const
    )[command];
    const from = receipt.cancelledFrom === 'AUTHORIZED' ? 'AUTHORIZED' : 'REQUESTED';
    const version = versionAfter(status, from);
    if (
      receipt.status !== status ||
      receipt.version !== version ||
      receipt.id !== parties.id ||
      receipt.orderId !== parties.orderId ||
      receipt.buyerOrganizationId !== parties.organizationId ||
      receipt.supplierOrganizationId !== parties.supplierOrganizationId
    )
      throw invalidReplay();

    const context = getContext();
    const target = command === 'request' ? parties.orderId : parties.id;
    const row = await this.repository.findRecordedReturn(
      parties,
      returnCommandHash(command, target, key),
      context.userId ?? context.callerService ?? SERVICE_NAME,
      command === 'reconcile' ? 'release' : { status, version },
    );
    // The receipt projection drops the buyer and request IDs on each line.
    // Verify the whole filing against the authorized parties while those IDs are available.
    if (
      !row ||
      row.id !== parties.id ||
      row.orderId !== parties.orderId ||
      row.organizationId !== parties.organizationId ||
      row.supplierOrganizationId !== parties.supplierOrganizationId ||
      !hasBoundLines(row)
    )
      throw invalidReplay();

    // Reconstruct the original view. Later decisions and physical progress must neither
    // invalidate a genuine retry nor disclose anything from after the recorded command.
    const authorized = status === 'AUTHORIZED' || (status === 'CANCELLED' && from === 'AUTHORIZED');
    const expected = toReturnView({
      ...row,
      status,
      version,
      authorizedAt: authorized ? row.authorizedAt : null,
      authorizedBy: authorized ? row.authorizedBy : null,
      rejectedAt: status === 'REJECTED' ? row.rejectedAt : null,
      rejectedBy: status === 'REJECTED' ? row.rejectedBy : null,
      cancelledAt: status === 'CANCELLED' ? row.cancelledAt : null,
      cancelledBy: status === 'CANCELLED' ? row.cancelledBy : null,
      cancelledFrom: status === 'CANCELLED' ? row.cancelledFrom : null,
      returnShipmentId: null,
      inTransitAt: null,
      receivedAt: null,
      inspectedAt: null,
      inspectionReportDocumentId: null,
      resolvedAt: null,
      dispatchReservedAt: null,
    });
    if (!isDeepStrictEqual(receipt, expected)) throw invalidReplay();
  }

  private async visibleParties(id: string): Promise<ReturnParties> {
    const row = await this.repository.findReturnParties(id);
    if (!row || row.id !== id) throw RastaError.notFound('ReturnRequest', id);
    assertReturnVisible(row);
    return row;
  }

  private async visible(id: string): Promise<ReturnRequestRow> {
    const row = await this.repository.findWithLines(id);
    if (!row || row.id !== id || !hasBoundLines(row))
      throw RastaError.notFound('ReturnRequest', id);
    assertReturnVisible(row);
    return row;
  }

  // -- rules ------------------------------------------------------------------------------------

  /**
   * Whether the order may be asked about at all: settled, and inside the configured window. Both
   * are Q-132's temporary decision (docs/24) — no window is invented, so with none configured the
   * answer is no.
   */
  private assertReturnable(
    order: { id: string; status: string; completedAt: Date | null },
    now: Date,
  ): void {
    if (order.status !== RETURNABLE_ORDER_STATUS || !order.completedAt) {
      returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'ORDER_NOT_COMPLETED' });
      throw RastaError.businessRule(
        `Order ${order.id} is ${order.status}: goods are returned only from a COMPLETED order`,
        { orderId: order.id, status: order.status },
      );
    }
    const windowDays = this.env.MARKETPLACE_RETURN_WINDOW_DAYS;
    if (windowDays === undefined) {
      returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'WINDOW_NOT_CONFIGURED' });
      throw RastaError.businessRule(
        'Returns are not open: no return window is configured (open question Q-132)',
        { orderId: order.id },
      );
    }
    if (now.getTime() - order.completedAt.getTime() > windowDays * DAY_MS) {
      returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'WINDOW_ELAPSED' });
      throw RastaError.businessRule(
        `The ${windowDays}-day return window for order ${order.id} has elapsed`,
        { orderId: order.id, windowDays },
      );
    }
  }

  /**
   * What other requests of these order lines already take: every one not REJECTED or CANCELLED.
   * Goods on the road, received or resolved were returned and are not returnable again.
   */
  private async openQuantities(
    tx: ExtendedPrismaClient,
    orderLineIds: readonly string[],
  ): Promise<Map<string, number>> {
    const taken = await tx.returnLine.findMany({
      where: {
        orderLineId: { in: [...orderLineIds] },
        returnRequest: { status: { in: [...RETURN_STATUSES_HOLDING_UNITS] } },
      },
      select: { orderLineId: true, quantity: true },
    });
    const sums = new Map<string, number>();
    for (const line of taken) {
      sums.set(line.orderLineId, (sums.get(line.orderLineId) ?? 0) + line.quantity);
    }
    return sums;
  }
}

/** What every return event says about the request: which, for what, between whom. */
export function facts(row: ReturnRequestRow) {
  return {
    returnRequestId: row.id,
    orderId: row.orderId,
    buyerOrganizationId: row.organizationId,
    supplierOrganizationId: row.supplierOrganizationId,
    lines: row.lines.map((line) => ({
      orderLineId: line.orderLineId,
      productId: line.productId,
      quantity: line.quantity,
    })),
  };
}

/**
 * A cancellation of a request whose dispatch inventory reserved: the platform's business-rule code
 * (`422`, as any other move the request's state refuses), with the closed reason in `details` so a
 * client can say why without reading the message.
 */
export function dispatchReservedRefusal(returnRequestId: string): RastaError {
  return new RastaError(
    ERROR_CODES.BUSINESS_RULE_VIOLATION,
    `Return request ${returnRequestId} is being dispatched and can no longer be cancelled`,
    {
      details: [
        {
          path: 'returnRequest',
          code: 'RETURN_DISPATCH_RESERVED',
          message: 'The goods of this return are being dispatched',
        },
      ],
      internalContext: { returnRequestId },
    },
  );
}

/**
 * A cancellation or reconciliation refused because inventory, the owner of the goods, holds a
 * shipment for the request (Q-133 (9)): the goods may be on the road, whatever this service's
 * mirror has heard. The shipment's id stays in the log; the buyer reads it from inventory.
 */
export function dispatchedRefusal(returnRequestId: string, returnShipmentId: string): RastaError {
  return new RastaError(
    ERROR_CODES.BUSINESS_RULE_VIOLATION,
    `Return request ${returnRequestId} has a return shipment and can no longer be cancelled`,
    {
      details: [
        {
          path: 'returnRequest',
          code: 'RETURN_DISPATCHED',
          message: 'The goods of this return have been dispatched',
        },
      ],
      internalContext: { returnRequestId, returnShipmentId },
    },
  );
}

/** A reconciliation of a request with no dispatch reservation standing: nothing to release. */
export function notReservedRefusal(returnRequestId: string): RastaError {
  return new RastaError(
    ERROR_CODES.BUSINESS_RULE_VIOLATION,
    `Return request ${returnRequestId} has no dispatch reservation to reconcile`,
    {
      details: [
        {
          path: 'returnRequest',
          code: 'RETURN_DISPATCH_NOT_RESERVED',
          message: 'No dispatch of this return is reserved',
        },
      ],
      internalContext: { returnRequestId },
    },
  );
}

/**
 * The database backstop of an Idempotency-Key: the route, the resource and the key, hashed. The raw
 * key never reaches a table of this service's own (S-09).
 */
export function commandKeyHash(route: string, target: string, key: string): string {
  return createHash('sha256').update(`${route}\n${target}\n${key}`).digest('hex');
}

function returnCommandHash(command: ReturnCommand, target: string, key: string): string {
  if (command === 'request') return commandKeyHash('POST /v1/orders/:id/returns', target, key);
  const action = command === 'reconcile' ? 'dispatch-reconciliation' : command;
  return commandKeyHash(`POST /v1/returns/:id/${action}`, target, key);
}
