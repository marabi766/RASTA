import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { RastaError, getContext } from '@rasta/nest-common';
import { InventoryAccess, type ReturnShipmentReader } from '../access/access';
import { assertReturnShipmentsEnabled } from '../config/return-shipments';
import type { InventoryEnv } from '../config/env';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { Command } from '../shared/command';
import { CommandRunner } from '../shared/command-runner';
import { pageOf, quantitySchema, type CursorPage } from '../shared/dto';
import { refusal } from '../shared/refusal';
import { ENV } from '../tokens';
import { WarehouseRepository, type WarehouseRow } from '../warehouse/warehouse.repository';
import type {
  CreateReturnShipmentDto,
  InspectReturnShipmentDto,
  ListReturnShipmentsQuery,
  ReceiveReturnShipmentDto,
  ResolveReturnShipmentDto,
  ReturnShipmentView,
  ReturnTrackingView,
} from './dto';
import {
  ReturnShipmentRepository,
  type ReturnDispositionRow,
  type ReturnShipmentLineRow,
  type ReturnShipmentRow,
  type ReturnTrackingEventRow,
} from './return-shipment.repository';
import {
  dispatchReservationIdSchema,
  MAX_RETURN_SHIPMENT_LINES,
  RETURN_SHIPMENT_STATES,
  returnShipmentViewSchema,
} from './dto';
import { assertShipmentMatchesRequest } from './return-request-check';
import {
  MARKETPLACE_SERVICE,
  RETURN_REQUEST_SOURCE,
  type ReturnRequestSource,
} from './return-request-source';
import { RETURN_SHIPMENT_VERSION_OF, canMove } from './return-shipment.state-machine';
import { toReturnShipmentView, toReturnTrackingView } from './views';

/**
 * Return shipments (ADR-048 § 2, § 3; RUN-005 PR 2): `DispatchReturnShipment` (goods of a return
 * are on their way back), `ReceiveReturnShipment` (they arrived), `InspectReturnShipment` (the
 * received goods were examined), `ResolveReturnShipment` (every received unit was given an
 * outcome), and the reads.
 *
 * ## What this service does and does not say
 *
 * It records what happened to goods — nothing else. Whether the return was *allowed* is
 * marketplace's, which owns the request: before a shipment is recorded, the request is read there
 * and the shipment checked against it — this organization its supplier, its buyer, its order, its
 * lines and quantities, AUTHORIZED — and its dispatch reserved there, which ends the buyer's right
 * to cancel it (A-13, Q-133 (5); Codex r1 on #336). Marketplace still verifies every event
 * published here against the request before mirroring it. It moves no stock — returned goods are not
 * sellable until inspection ends (ADR-048 § 4), and a RESTOCK disposition is a record, not a
 * receipt into a balance — and no money: a refund is economic's, and cannot be asked for here
 * (Q-76). Which dispositions may be recorded is configuration with no default (Q-133).
 *
 * ## Who
 *
 * Every command is an operator's of the organization that owns the destination warehouse (Q-133,
 * temporary decision: the order's supplier). The sender reads the return shipment and its tracking
 * and moves nothing: a command of its is `403` — it can see the shipment, so a `404` would hide
 * nothing — while any third organization gets `404` for everything.
 *
 * ## One transaction per command
 *
 * `CommandRunner`, as every stock and shipment command — the dispatch's two exchanges with
 * marketplace run before it, never inside: the return shipment (created, or locked and
 * moved by compare-and-set), its lines, its tracking event, its outbox event and the stored
 * response commit together or not at all. A command locks one row — the return shipment — and no
 * stock item.
 */
@Injectable()
export class ReturnShipmentService {
  constructor(
    private readonly shipments: ReturnShipmentRepository,
    private readonly warehouses: WarehouseRepository,
    private readonly access: InventoryAccess,
    private readonly publisher: EventPublisher,
    private readonly runner: CommandRunner,
    @Inject(ENV) private readonly env: InventoryEnv,
    @Inject(RETURN_REQUEST_SOURCE) private readonly requests: ReturnRequestSource,
  ) {}

  // -- dispatch -----------------------------------------------------------------------------

  /** Check only ownership before key access. A successful dispatch must remain replayable. */
  async assertDestination(id: string): Promise<void> {
    const { organizationId } = this.access.assertOperator();
    await this.requireDestination(organizationId, id);
  }

  private async requireDestination(
    organizationId: string,
    id: string,
    tx?: ExtendedPrismaClient,
  ): Promise<WarehouseRow> {
    const warehouse = await this.warehouses.find(organizationId, id, tx);
    if (!warehouse) throw RastaError.notFound('Warehouse', id);
    return warehouse;
  }

  /** Records goods of a return as on their way to one of the owner's warehouses: IN_TRANSIT. */
  async dispatch(
    dto: CreateReturnShipmentDto,
    command: Command<ReturnShipmentView>,
  ): Promise<ReturnShipmentView> {
    const acting = this.access.assertOperator();
    assertReturnShipmentsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    const correlationId = getContext().correlationId;

    if (dto.buyerOrganizationId === acting.organizationId) {
      throw RastaError.validation(
        [
          {
            path: 'buyerOrganizationId',
            code: 'sender_is_receiver',
            message: 'Goods are not returned to the organization they come from',
          },
        ],
        'A return shipment comes from another organization',
      );
    }

    // What this service can refuse on its own is refused first, before marketplace is asked: a
    // reservation taken for a dispatch that then fails here would leave the buyer unable to cancel
    // a return whose goods never left (Q-133 (5)).
    await this.assertDispatchable(undefined, acting.organizationId, dto);

    // Then the owner of the return request (A-13): read it and check the shipment against it, then
    // reserve its dispatch there — under the lock a cancellation takes, so the buyer cannot cancel
    // once the goods may be on the road, whether or not marketplace has heard of this shipment
    // yet. Both exchanges run before the transaction, never inside it, and an owner that cannot be
    // asked refuses the dispatch (503/504) with nothing written.
    const request = await this.requests.read(acting.organizationId, dto.returnRequestId);
    if (!request) throw RastaError.notFound('ReturnRequest', dto.returnRequestId);
    assertShipmentMatchesRequest(dto, acting.organizationId, request);
    const reserved = await this.requests.reserve(acting.organizationId, dto.returnRequestId);
    if (!reserved) throw RastaError.notFound('ReturnRequest', dto.returnRequestId);
    // Cancelled (or otherwise moved on) between the read and the reservation.
    if (reserved === 'NOT_DISPATCHABLE') {
      throw refusal(
        'returnShipment',
        'RETURN_REQUEST_NOT_AUTHORIZED',
        'Only an AUTHORIZED return request’s goods are dispatched',
        { returnRequestId: dto.returnRequestId },
      );
    }
    assertShipmentMatchesRequest(dto, acting.organizationId, reserved);
    // A reservation answer that names no reservation reserved nothing this service can record a
    // shipment under: no answer (fail closed).
    const reservationId = reserved.dispatchReservationId;
    if (reservationId === null || !dispatchReservationIdSchema.safeParse(reservationId).success) {
      throw RastaError.upstreamUnavailable(MARKETPLACE_SERVICE);
    }

    return this.runner.run('create_return_shipment', command.fence, null, async (tx, at) => {
      // Under the lock a withdrawal takes (Q-133 (9)(a)): a reservation marketplace's
      // reconciliation withdrew here — after this command reserved it, however long this
      // transaction was delayed — records nothing. The trigger refuses it as well.
      await this.shipments.lockDispatch(tx, acting.organizationId, dto.returnRequestId);
      if (await this.shipments.findWithdrawal(tx, acting.organizationId, reservationId)) {
        throw refusal(
          'returnShipment',
          'RETURN_DISPATCH_WITHDRAWN',
          'The dispatch reservation of this return was withdrawn by a reconciliation',
          { returnRequestId: dto.returnRequestId },
        );
      }
      const warehouse = await this.assertDispatchable(tx, acting.organizationId, dto);

      const shipment = await this.shipments.insert(tx, {
        id: newId(ID_PREFIX.returnShipment),
        organizationId: acting.organizationId,
        destinationWarehouseId: warehouse.id,
        buyerOrganizationId: dto.buyerOrganizationId,
        returnRequestId: dto.returnRequestId,
        orderId: dto.orderId,
        carrierName: dto.carrierName ?? null,
        carrierReference: dto.carrierReference ?? null,
        lineCount: dto.lines.length,
        dispatchReservationId: reservationId,
        commandKeyHash: command.keyHash,
        actor: acting.userId,
        correlationId,
        at,
      });
      const lines: ReturnShipmentLineRow[] = [];
      for (const line of dto.lines) {
        lines.push(
          await this.shipments.insertLine(tx, {
            id: newId(ID_PREFIX.returnShipmentLine),
            organizationId: shipment.organizationId,
            returnShipmentId: shipment.id,
            orderLineId: line.orderLineId,
            productId: line.productId,
            expectedQuantity: line.quantity,
            at,
          }),
        );
      }
      const tracked = await this.shipments.insertTrackingEvent(tx, {
        id: newId(ID_PREFIX.returnTrackingEvent),
        organizationId: shipment.organizationId,
        returnShipmentId: shipment.id,
        type: 'IN_TRANSIT',
        shipmentVersion: shipment.version,
        commandKeyHash: command.keyHash,
        actor: acting.userId,
        correlationId,
        at,
      });
      await this.publisher.enqueue(tx, {
        eventName: 'RETURN_SHIPMENT_DISPATCHED',
        aggregateId: shipment.id,
        organizationId: shipment.organizationId,
        occurredAt: at,
        payload: {
          ...returnShipmentFacts(shipment, tracked.id),
          returnShipmentVersion: RETURN_SHIPMENT_VERSION_OF.IN_TRANSIT,
          lines: lines.map((line) => ({
            orderLineId: line.orderLineId,
            productId: line.productId,
            expectedQuantity: line.expectedQuantity,
          })),
          dispatchedBy: acting.userId,
          dispatchedAt: at.toISOString(),
        },
      });
      return toReturnShipmentView(shipment, lines);
    });
  }

  /**
   * The destination warehouse, and that the request has no shipment yet: checked ahead of asking
   * marketplace (no `tx`) and again in the command's transaction, where it counts.
   */
  private async assertDispatchable(
    tx: ExtendedPrismaClient | undefined,
    organizationId: string,
    dto: CreateReturnShipmentDto,
  ) {
    // Another organization's warehouse, or none: 404 — a return arrives in its owner's
    // warehouse and no other (the composite foreign key says the same).
    const warehouse = await this.requireDestination(organizationId, dto.destinationWarehouseId, tx);

    // One consignment per return (Q-133): a second dispatch under another key is refused, with
    // the unique index behind this read for two that race.
    const existing = await this.shipments.findByRequest(tx, organizationId, dto.returnRequestId);
    if (existing) {
      throw refusal(
        'returnShipment',
        'RETURN_ALREADY_DISPATCHED',
        'This return request already has a return shipment',
        { returnShipmentId: existing.id },
      );
    }
    return warehouse;
  }

  /** Check authority before claiming a key and again on replay. State and version require the lock. */
  async assertCanMove(id: string): Promise<void> {
    const { organizationId } = this.access.assertOperator();
    const reader = this.access.assertReturnShipmentReader();
    const row = await this.shipments.findVisible(reader, id);
    if (!row) throw RastaError.notFound('ReturnShipment', id);
    if (row.organizationId !== organizationId) throw senderCannotMove();
  }

  /** A retry proves the original transition without running the live workflow again. */
  async assertReplay(command: ReplayCommand, keyHash: string, stored: unknown): Promise<void> {
    const { organizationId, userId } = this.access.assertOperator();
    const reader = this.access.assertReturnShipmentReader();
    if (!reader.asDestination || reader.organizationId !== organizationId) throw senderCannotMove();

    const { status } = command;
    const version = RETURN_SHIPMENT_VERSION_OF[status];
    const parsed = returnShipmentViewSchema.safeParse(stored);
    requireEvidence(
      parsed.success && parsed.data.status === status && parsed.data.version === version,
    );
    const receiptId = parsed.data.id;
    if (command.status !== 'IN_TRANSIT') {
      const { expectedVersion } = command.dto;
      requireEvidence(
        command.id === receiptId &&
          (expectedVersion === undefined || expectedVersion === version - 1),
      );
    }

    await this.shipments.inSnapshot(async (tx) => {
      const event = await tx.returnTrackingEvent.findFirst({
        where: { organizationId, commandKeyHash: keyHash },
      });
      requireEvidence(
        event &&
          event.organizationId === organizationId &&
          event.commandKeyHash === keyHash &&
          event.type === status &&
          event.shipmentVersion === version &&
          event.recordedBy === userId &&
          event.returnShipmentId === receiptId,
      );
      const id = event.returnShipmentId;
      const row = await tx.returnShipment.findFirst({ where: { organizationId, id } });
      requireEvidence(
        row &&
          row.organizationId === organizationId &&
          row.id === id &&
          row.version >= version &&
          RETURN_SHIPMENT_STATES[row.version - 1] === row.status,
      );
      const destination = await this.requireDestination(
        organizationId,
        row.destinationWarehouseId,
        tx,
      );
      requireEvidence(
        destination.organizationId === organizationId &&
          destination.id === row.destinationWarehouseId,
      );
      const [at, actor] = (
        {
          IN_TRANSIT: [row.createdAt, row.createdBy],
          RECEIVED: [row.receivedAt, row.receivedBy],
          INSPECTED: [row.inspectedAt, row.inspectedBy],
          RESOLVED: [row.resolvedAt, row.resolvedBy],
        } as const
      )[status];
      requireEvidence(
        at &&
          actor === userId &&
          event.occurredAt.getTime() === at.getTime() &&
          event.recordedAt.getTime() === at.getTime(),
      );

      const lines = (await this.shipments.linesOf([row], tx)).get(id) ?? [];
      requireEvidence(lines.length > 0 && lines.length === row.lineCount);
      const dispositions =
        status === 'RESOLVED'
          ? ((await this.shipments.dispositionsOf([row], tx)).get(id) ?? [])
          : [];

      // The row accumulates fields once per transition. Expose only those present at this step.
      const received = status !== 'IN_TRANSIT';
      const inspected = status === 'INSPECTED' || status === 'RESOLVED';
      if (received)
        requireEvidence(
          row.receivedAt &&
            lines.every(
              (line) =>
                line.receivedQuantity !== null &&
                line.receivedQuantity >= 0 &&
                line.receivedQuantity <= line.expectedQuantity,
            ),
        );
      if (inspected) requireEvidence(row.inspectedAt);
      const receipt = toReturnShipmentView(
        {
          ...row,
          status,
          version,
          updatedAt: at,
          receivedAt: received ? row.receivedAt : null,
          inspectedAt: inspected ? row.inspectedAt : null,
          inspectionNote: inspected ? row.inspectionNote : null,
          inspectionReportDocumentId: inspected ? row.inspectionReportDocumentId : null,
          resolvedAt: status === 'RESOLVED' ? row.resolvedAt : null,
        },
        lines,
        dispositions,
      );
      if (!received) requireEvidence(row.commandKeyHash === keyHash);
      verifyTerms(command, receipt);
      requireEvidence(isDeepStrictEqual(stored, receipt));
    });
  }

  private async lockForMove(
    tx: ExtendedPrismaClient,
    organizationId: string,
    id: string,
  ): Promise<ReturnShipmentRow> {
    const locked = await this.shipments.lock(tx, organizationId, id);
    if (!locked) throw await this.notMovable(tx, organizationId, id);
    // Never reveal the state of a different shipment or use its keys for subsequent writes.
    if (locked.organizationId !== organizationId || locked.id !== id) {
      throw RastaError.notFound('ReturnShipment', id);
    }
    return locked;
  }

  // -- receive ------------------------------------------------------------------------------

  /** IN_TRANSIT → RECEIVED: the goods arrived at the destination warehouse. They are not stock. */
  async receive(
    id: string,
    dto: ReceiveReturnShipmentDto,
    command: Command<ReturnShipmentView>,
  ): Promise<ReturnShipmentView> {
    const acting = this.access.assertOperator();
    const correlationId = getContext().correlationId;

    return this.runner.run('receive_return_shipment', command.fence, null, async (tx, at) => {
      const locked = await this.lockForMove(tx, acting.organizationId, id);
      if (!canMove(locked.status, 'RECEIVED')) {
        throw refusal(
          'returnShipment',
          'RETURN_SHIPMENT_NOT_IN_TRANSIT',
          'The return shipment has already been received',
          { returnShipmentId: id, status: locked.status },
        );
      }
      if (dto.expectedVersion !== undefined && dto.expectedVersion !== locked.version) {
        throw RastaError.optimisticLockFailed('ReturnShipment', id);
      }

      const dispatched = (await this.shipments.linesOf([locked], tx)).get(locked.id) ?? [];
      const expected = new Map(dispatched.map((line) => [line.orderLineId, line]));
      const arrived = new Map(dto.lines.map((line) => [line.orderLineId, line.receivedQuantity]));
      if (
        arrived.size !== dto.lines.length ||
        arrived.size !== expected.size ||
        [...arrived.keys()].some((orderLineId) => !expected.has(orderLineId))
      ) {
        throw refusal(
          'returnShipment',
          'RECEIPT_LINES_MISMATCH',
          'A receipt names exactly the lines the return shipment was dispatched with, each once',
          { returnShipmentId: id },
        );
      }
      for (const line of dispatched) {
        if ((arrived.get(line.orderLineId) as number) > line.expectedQuantity) {
          throw refusal(
            'returnShipment',
            'RECEIVED_EXCEEDS_EXPECTED',
            'A line cannot arrive in a larger quantity than it was dispatched in',
            { returnShipmentId: id, orderLineId: line.orderLineId },
          );
        }
      }

      // Never before what it follows: a command whose transaction began before the previous
      // move committed (it then waited on the row) still records its step after that one.
      const when = new Date(Math.max(at.getTime(), locked.updatedAt.getTime()));
      const moved = await this.shipments.markReceived(tx, locked, acting.userId, when);
      if (!moved) throw RastaError.optimisticLockFailed('ReturnShipment', id);
      await verifyMove(tx, locked, moved, acting.userId, when, { status: 'RECEIVED' });

      const lines: ReturnShipmentLineRow[] = [];
      for (const line of dispatched) {
        const received = arrived.get(line.orderLineId) as number;
        const updated = await this.shipments.receiveLine(tx, {
          organizationId: moved.organizationId,
          returnShipmentId: moved.id,
          orderLineId: line.orderLineId,
          received,
        });
        if (!updated) throw RastaError.optimisticLockFailed('ReturnShipment', id);
        if (
          updated.id !== line.id ||
          updated.orderLineId !== line.orderLineId ||
          updated.productId !== line.productId ||
          updated.expectedQuantity !== line.expectedQuantity ||
          updated.receivedQuantity !== received
        ) {
          throw RastaError.internal('Return shipment receipt line could not be verified');
        }
        lines.push(updated);
      }
      const tracked = await this.shipments.insertTrackingEvent(tx, {
        id: newId(ID_PREFIX.returnTrackingEvent),
        organizationId: moved.organizationId,
        returnShipmentId: moved.id,
        type: 'RECEIVED',
        shipmentVersion: moved.version,
        commandKeyHash: command.keyHash,
        actor: acting.userId,
        correlationId,
        at: when,
      });
      await this.publisher.enqueue(tx, {
        eventName: 'RETURN_SHIPMENT_RECEIVED',
        aggregateId: moved.id,
        organizationId: moved.organizationId,
        occurredAt: when,
        payload: {
          ...returnShipmentFacts(moved, tracked.id),
          returnShipmentVersion: RETURN_SHIPMENT_VERSION_OF.RECEIVED,
          lines: lines.map((line) => ({
            orderLineId: line.orderLineId,
            productId: line.productId,
            expectedQuantity: line.expectedQuantity,
            receivedQuantity: line.receivedQuantity as number,
          })),
          receivedBy: acting.userId,
          receivedAt: when.toISOString(),
        },
      });
      return toReturnShipmentView(moved, lines);
    });
  }

  // -- inspect ------------------------------------------------------------------------------

  /**
   * RECEIVED → INSPECTED: the received goods were examined. The note (words) stays here; the
   * report is a file in document-service, referenced by id. The goods are still not stock.
   */
  async inspect(
    id: string,
    dto: InspectReturnShipmentDto,
    command: Command<ReturnShipmentView>,
  ): Promise<ReturnShipmentView> {
    const acting = this.access.assertOperator();
    const correlationId = getContext().correlationId;

    return this.runner.run('inspect_return_shipment', command.fence, null, async (tx, at) => {
      const locked = await this.lockForMove(tx, acting.organizationId, id);
      if (!canMove(locked.status, 'INSPECTED')) {
        throw refusal(
          'returnShipment',
          'RETURN_SHIPMENT_NOT_RECEIVED',
          'A return shipment is inspected once, after it was received',
          { returnShipmentId: id, status: locked.status },
        );
      }
      if (dto.expectedVersion !== undefined && dto.expectedVersion !== locked.version) {
        throw RastaError.optimisticLockFailed('ReturnShipment', id);
      }

      const when = new Date(Math.max(at.getTime(), locked.updatedAt.getTime()));
      const moved = await this.shipments.markInspected(
        tx,
        locked,
        { note: dto.note ?? null, reportDocumentId: dto.reportDocumentId ?? null },
        acting.userId,
        when,
      );
      if (!moved) throw RastaError.optimisticLockFailed('ReturnShipment', id);
      await verifyMove(tx, locked, moved, acting.userId, when, {
        status: 'INSPECTED',
        inspectionNote: dto.note ?? null,
        inspectionReportDocumentId: dto.reportDocumentId ?? null,
      });

      const tracked = await this.shipments.insertTrackingEvent(tx, {
        id: newId(ID_PREFIX.returnTrackingEvent),
        organizationId: moved.organizationId,
        returnShipmentId: moved.id,
        type: 'INSPECTED',
        shipmentVersion: moved.version,
        commandKeyHash: command.keyHash,
        actor: acting.userId,
        correlationId,
        at: when,
      });
      await this.publisher.enqueue(tx, {
        eventName: 'RETURN_SHIPMENT_INSPECTED',
        aggregateId: moved.id,
        organizationId: moved.organizationId,
        occurredAt: when,
        payload: {
          ...returnShipmentFacts(moved, tracked.id),
          returnShipmentVersion: RETURN_SHIPMENT_VERSION_OF.INSPECTED,
          reportDocumentId: moved.inspectionReportDocumentId,
          inspectedBy: acting.userId,
          inspectedAt: when.toISOString(),
        },
      });
      const lines = (await this.shipments.linesOf([moved], tx)).get(moved.id) ?? [];
      return toReturnShipmentView(moved, lines);
    });
  }

  // -- resolve ------------------------------------------------------------------------------

  /**
   * INSPECTED → RESOLVED: every received unit is given an outcome, from the dispositions the
   * deployment allows (Q-133). Per line the quantities add up to exactly what was received. Only
   * a record: no stock moves and no money (ADR-048 § 2, § 4; Q-76).
   */
  async resolve(
    id: string,
    dto: ResolveReturnShipmentDto,
    command: Command<ReturnShipmentView>,
  ): Promise<ReturnShipmentView> {
    const acting = this.access.assertOperator();
    const correlationId = getContext().correlationId;

    return this.runner.run('resolve_return_shipment', command.fence, null, async (tx, at) => {
      const locked = await this.lockForMove(tx, acting.organizationId, id);
      if (!canMove(locked.status, 'RESOLVED')) {
        throw refusal(
          'returnShipment',
          'RETURN_SHIPMENT_NOT_INSPECTED',
          'A return shipment is resolved once, after it was inspected',
          { returnShipmentId: id, status: locked.status },
        );
      }
      if (dto.expectedVersion !== undefined && dto.expectedVersion !== locked.version) {
        throw RastaError.optimisticLockFailed('ReturnShipment', id);
      }

      // Policy first: no disposition is allowed unless the deployment named it (Q-133) — and with
      // none named, nothing is resolved at all, an empty set of dispositions included.
      const allowed = new Set<string>(this.env.INVENTORY_RETURN_DISPOSITIONS_ALLOWED);
      const refused = [...new Set(dto.dispositions.map((row) => row.disposition))].filter(
        (disposition) => !allowed.has(disposition),
      );
      if (allowed.size === 0 || refused.length > 0) {
        throw refusal(
          'returnShipment',
          'DISPOSITION_NOT_ALLOWED',
          allowed.size === 0
            ? 'No disposition is allowed: INVENTORY_RETURN_DISPOSITIONS_ALLOWED is not configured'
            : 'A disposition named is not allowed by this deployment',
          { returnShipmentId: id, refused },
        );
      }

      // Only a complete receipt can establish that nothing arrived.
      const lines = (await this.shipments.linesOf([locked], tx)).get(locked.id) ?? [];
      const received = verifiedReceipts(lines, locked.lineCount);

      // Nothing arrived: what that resolves to is not decided (Q-133 (4)), so it is resolved —
      // with no disposition — only where the deployment says so, and otherwise refused by name.
      const nothingReceived = [...received.values()].every((quantity) => quantity === 0);
      if (nothingReceived && !this.env.INVENTORY_RETURN_RESOLVE_NOTHING_RECEIVED) {
        throw refusal(
          'returnShipment',
          'NOTHING_RECEIVED_TO_RESOLVE',
          'Nothing of this return arrived, and this deployment does not resolve such a return ' +
            '(INVENTORY_RETURN_RESOLVE_NOTHING_RECEIVED, Q-133)',
          { returnShipmentId: id },
        );
      }

      const sent = new Map<string, number>();
      for (const row of dto.dispositions) {
        sent.set(row.orderLineId, (sent.get(row.orderLineId) ?? 0) + row.quantity);
      }
      const balanced =
        [...sent.keys()].every((orderLineId) => received.has(orderLineId)) &&
        [...received].every(([orderLineId, quantity]) => (sent.get(orderLineId) ?? 0) === quantity);
      if (!balanced) {
        throw refusal(
          'returnShipment',
          'DISPOSITIONS_DO_NOT_BALANCE',
          'For every line, the dispositions add up to exactly what was received',
          { returnShipmentId: id },
        );
      }

      const when = new Date(Math.max(at.getTime(), locked.updatedAt.getTime()));
      const moved = await this.shipments.markResolved(tx, locked, acting.userId, when);
      if (!moved) throw RastaError.optimisticLockFailed('ReturnShipment', id);
      await verifyMove(tx, locked, moved, acting.userId, when, { status: 'RESOLVED' });

      const written: ReturnDispositionRow[] = [];
      for (const row of dto.dispositions) {
        written.push(
          await this.shipments.insertDisposition(tx, {
            id: newId(ID_PREFIX.returnDisposition),
            organizationId: moved.organizationId,
            returnShipmentId: moved.id,
            orderLineId: row.orderLineId,
            disposition: row.disposition,
            quantity: row.quantity,
            at: when,
          }),
        );
      }
      const tracked = await this.shipments.insertTrackingEvent(tx, {
        id: newId(ID_PREFIX.returnTrackingEvent),
        organizationId: moved.organizationId,
        returnShipmentId: moved.id,
        type: 'RESOLVED',
        shipmentVersion: moved.version,
        commandKeyHash: command.keyHash,
        actor: acting.userId,
        correlationId,
        at: when,
      });
      await this.publisher.enqueue(tx, {
        eventName: 'RETURN_SHIPMENT_RESOLVED',
        aggregateId: moved.id,
        organizationId: moved.organizationId,
        occurredAt: when,
        payload: {
          ...returnShipmentFacts(moved, tracked.id),
          returnShipmentVersion: RETURN_SHIPMENT_VERSION_OF.RESOLVED,
          dispositions: written.map((row) => ({
            orderLineId: row.orderLineId,
            disposition: row.disposition,
            quantity: row.quantity,
          })),
          resolvedBy: acting.userId,
          resolvedAt: when.toISOString(),
        },
      });
      return toReturnShipmentView(moved, lines, written);
    });
  }

  /**
   * Why a return shipment the acting organization does not own cannot be moved: its sender — one
   * whose roles let it read the shipment — is told it may not (`403`); anybody else learns
   * nothing (`404`).
   */
  private async notMovable(
    tx: ExtendedPrismaClient,
    organizationId: string,
    id: string,
  ): Promise<RastaError> {
    if (this.access.readsAsConsignee()) {
      const asSender = await this.shipments.findVisible(
        { organizationId, asDestination: false, asSender: true },
        id,
        tx,
      );
      if (asSender) return senderCannotMove();
    }
    return RastaError.notFound('ReturnShipment', id);
  }

  // -- reads --------------------------------------------------------------------------------

  /**
   * The shipment, its lines and its dispositions, read in one snapshot: a view the database held at
   * one instant.
   */
  async get(id: string): Promise<ReturnShipmentView> {
    const reader = this.access.assertReturnShipmentReader();
    return this.shipments.inSnapshot(async (tx) => {
      const row = await this.shipments.findVisible(reader, id, tx);
      if (!row || !canReadShipment(reader, id, row)) {
        throw RastaError.notFound('ReturnShipment', id);
      }
      const lines = await this.shipments.linesOf([row], tx);
      const dispositions = await this.shipments.dispositionsOf([row], tx);
      return toReturnShipmentView(row, lines.get(row.id) ?? [], dispositions.get(row.id) ?? []);
    });
  }

  /** The status and the tracking history, in lifecycle order, read together in one statement. */
  async tracking(id: string): Promise<ReturnTrackingView> {
    const reader = this.access.assertReturnShipmentReader();
    const tracked = await this.shipments.findTracked(reader, id);
    const shipment = tracked?.shipment;
    if (!tracked || !shipment || !canReadShipment(reader, id, shipment)) {
      throw RastaError.notFound('ReturnShipment', id);
    }
    const { events } = tracked;
    if (!matchesTrackingHistory(shipment, events)) {
      throw RastaError.internal('Return shipment tracking history could not be verified');
    }
    return toReturnTrackingView(shipment, events);
  }

  /** A page of shipments with their lines and dispositions, read in one snapshot, as {@link get}. */
  async list(query: ListReturnShipmentsQuery): Promise<CursorPage<ReturnShipmentView>> {
    const reader = this.access.assertReturnShipmentReader();
    return this.shipments.inSnapshot(async (tx) => {
      const rows = await this.shipments.listVisible(
        reader,
        {
          ...(query.side === undefined ? {} : { side: query.side }),
          ...(query.status === undefined ? {} : { status: query.status }),
          ...(query.returnRequestId === undefined
            ? {}
            : { returnRequestId: query.returnRequestId }),
          ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
          limit: query.limit,
        },
        tx,
      );
      const page = rows.slice(0, query.limit);
      const lines = await this.shipments.linesOf(page, tx);
      const dispositions = await this.shipments.dispositionsOf(page, tx);
      return pageOf(rows, query.limit, (row) =>
        toReturnShipmentView(row, lines.get(row.id) ?? [], dispositions.get(row.id) ?? []),
      );
    });
  }
}

/** Bind the returned row to the requested shipment and a granted side before reading details. */
function canReadShipment(
  reader: ReturnShipmentReader,
  id: string,
  row: ReturnShipmentRow,
): boolean {
  if (row.id !== id) return false;
  return (
    (reader.asDestination && row.organizationId === reader.organizationId) ||
    (reader.asSender && row.buyerOrganizationId === reader.organizationId)
  );
}

/** Every move adds exactly one event. Verify the entire ordered prefix before exposing any of it. */
function matchesTrackingHistory(
  shipment: ReturnShipmentRow,
  events: readonly ReturnTrackingEventRow[],
): boolean {
  if (
    !Array.isArray(events) ||
    events.length !== shipment.version ||
    RETURN_SHIPMENT_VERSION_OF[shipment.status] !== shipment.version
  ) {
    return false;
  }
  const seen = new Set<string>();
  for (const [index, event] of events.entries()) {
    if (
      !event ||
      event.returnShipmentId !== shipment.id ||
      event.shipmentVersion !== index + 1 ||
      event.type !== RETURN_SHIPMENT_STATES[index] ||
      typeof event.id !== 'string' ||
      !event.id.trim() ||
      seen.has(event.id)
    ) {
      return false;
    }
    seen.add(event.id);
  }
  return true;
}

type ReturnMove =
  | { status: 'RECEIVED' }
  | {
      status: 'INSPECTED';
      inspectionNote: string | null;
      inspectionReportDocumentId: string | null;
    }
  | { status: 'RESOLVED' };

/** Only this step's fields may change before its lines, tracking and outbox are written. */
async function verifyMove(
  tx: ExtendedPrismaClient,
  locked: ReturnShipmentRow,
  moved: ReturnShipmentRow,
  actor: string,
  when: Date,
  change: ReturnMove,
): Promise<void> {
  const [at, by] = (
    {
      RECEIVED: ['receivedAt', 'receivedBy'],
      INSPECTED: ['inspectedAt', 'inspectedBy'],
      RESOLVED: ['resolvedAt', 'resolvedBy'],
    } as const
  )[change.status];
  const version = locked.version + 1;
  if (
    version !== RETURN_SHIPMENT_VERSION_OF[change.status] ||
    !isDeepStrictEqual(moved, { ...locked, ...change, version, updatedAt: when, [at]: when })
  ) {
    throw RastaError.internal('Return shipment transition could not be verified');
  }

  // UPDATE RETURNING omits the operator. Read it under the same lock, using only trusted keys.
  const { organizationId, id } = locked;
  const stored = await tx.returnShipment.findFirst({
    where: { organizationId, id },
    select: {
      organizationId: true,
      id: true,
      status: true,
      version: true,
      receivedBy: true,
      inspectedBy: true,
      resolvedBy: true,
    },
  });
  if (
    !stored ||
    stored.organizationId !== organizationId ||
    stored.id !== id ||
    stored.status !== change.status ||
    stored.version !== version ||
    stored[by] !== actor
  ) {
    throw RastaError.internal('Return shipment operator could not be verified');
  }
}

function senderCannotMove(): RastaError {
  return RastaError.forbidden(
    'A return shipment is moved by the owner of its destination warehouse; its sender reads it',
  );
}

function verifiedReceipts(
  lines: readonly ReturnShipmentLineRow[],
  lineCount: number,
): ReadonlyMap<string, number> {
  const received = new Map<string, number>();
  const ids = new Set<string>();
  if (lines.length !== lineCount || lineCount < 1 || lineCount > MAX_RETURN_SHIPMENT_LINES) {
    throw RastaError.internal('Return shipment receipt could not be verified');
  }
  for (const { id, orderLineId, expectedQuantity, receivedQuantity } of lines) {
    if (
      ids.has(id) ||
      received.has(orderLineId) ||
      !quantitySchema.safeParse(expectedQuantity).success ||
      receivedQuantity === null ||
      !Number.isInteger(receivedQuantity) ||
      receivedQuantity < 0 ||
      receivedQuantity > expectedQuantity
    ) {
      throw RastaError.internal('Return shipment receipt could not be verified');
    }
    ids.add(id);
    received.set(orderLineId, receivedQuantity);
  }
  return received;
}

/** What every return-shipment event says about the shipment (`@rasta/contracts`, inventory-returns). */
function returnShipmentFacts(row: ReturnShipmentRow, trackingEventId: string) {
  return {
    returnShipmentId: row.id,
    organizationId: row.organizationId,
    returnRequestId: row.returnRequestId,
    orderId: row.orderId,
    buyerOrganizationId: row.buyerOrganizationId,
    destinationWarehouseId: row.destinationWarehouseId,
    trackingEventId,
  };
}

type ReplayCommand =
  | { status: 'IN_TRANSIT'; dto: CreateReturnShipmentDto }
  | { status: 'RECEIVED'; id: string; dto: ReceiveReturnShipmentDto }
  | { status: 'INSPECTED'; id: string; dto: InspectReturnShipmentDto }
  | { status: 'RESOLVED'; id: string; dto: ResolveReturnShipmentDto };

function requireEvidence(valid: unknown): asserts valid {
  if (!valid) throw RastaError.internal('Stored return shipment response could not be verified');
}

// Dispatch and resolution return insertion order. Receipt and inspection read in order-line order.
function verifyTerms(command: ReplayCommand, receipt: ReturnShipmentView): void {
  const { status, dto } = command;
  const lines = new Map(receipt.lines.map((line) => [line.orderLineId, line]));
  requireEvidence(lines.size === receipt.lines.length);
  switch (status) {
    case 'IN_TRANSIT':
      requireEvidence(
        receipt.destinationWarehouseId === dto.destinationWarehouseId &&
          receipt.returnRequestId === dto.returnRequestId &&
          receipt.orderId === dto.orderId &&
          receipt.buyerOrganizationId === dto.buyerOrganizationId &&
          receipt.carrierName === (dto.carrierName ?? null) &&
          receipt.carrierReference === (dto.carrierReference ?? null) &&
          lines.size === dto.lines.length,
      );
      receipt.lines = dto.lines.map(({ orderLineId, productId, quantity }) => {
        const line = lines.get(orderLineId);
        requireEvidence(line && line.productId === productId && line.expectedQuantity === quantity);
        lines.delete(orderLineId);
        return { ...line, receivedQuantity: null };
      });
      break;
    case 'RECEIVED':
      requireEvidence(lines.size === dto.lines.length);
      for (const { orderLineId, receivedQuantity } of dto.lines) {
        requireEvidence(lines.get(orderLineId)?.receivedQuantity === receivedQuantity);
        lines.delete(orderLineId);
      }
      break;
    case 'INSPECTED':
      requireEvidence(
        receipt.inspectionNote === (dto.note ?? null) &&
          receipt.inspectionReportDocumentId === (dto.reportDocumentId ?? null),
      );
      break;
    case 'RESOLVED': {
      const unallocated = new Map(
        receipt.lines.map((line) => [line.orderLineId, line.receivedQuantity ?? 0]),
      );
      const remaining = new Map(
        receipt.dispositions.map((row) => [row.orderLineId + '|' + row.disposition, row]),
      );
      requireEvidence(
        remaining.size === receipt.dispositions.length &&
          remaining.size === dto.dispositions.length,
      );
      receipt.dispositions = dto.dispositions.map(({ orderLineId, disposition, quantity }) => {
        const key = orderLineId + '|' + disposition;
        const row = remaining.get(key);
        const available = unallocated.get(orderLineId);
        requireEvidence(row && row.quantity === quantity && available !== undefined);
        unallocated.set(orderLineId, available - quantity);
        remaining.delete(key);
        return row;
      });
      requireEvidence([...unallocated.values()].every((quantity) => quantity === 0));
    }
  }
}
