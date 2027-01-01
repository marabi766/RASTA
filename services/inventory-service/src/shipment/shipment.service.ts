import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import { RastaError, getContext } from '@rasta/nest-common';
import { InventoryAccess } from '../access/access';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import type { Command } from '../shared/command';
import { CommandRunner } from '../shared/command-runner';
import { pageOf, type CursorPage } from '../shared/dto';
import { refusal } from '../shared/refusal';
import { WarehouseRepository, type WarehouseRow } from '../warehouse/warehouse.repository';
import {
  SHIPMENT_STATES,
  shipmentViewSchema,
  type CreateShipmentDto,
  type ListShipmentsQuery,
  type MoveShipmentDto,
  type ShipmentView,
  type TrackingView,
} from './dto';
import {
  ShipmentRepository,
  type ShipmentLegRow,
  type ShipmentRow,
  type TrackingEventRow,
} from './shipment.repository';
import { SHIPMENT_VERSION_OF, canMove } from './shipment.state-machine';
import { toShipmentView, toTrackingView } from './views';

/**
 * Shipments (ADR-056 § 2, § 5; plan steps 8–10): `CreateShipment`, `DispatchShipment` and
 * `DeliverShipment` (`ConfirmDelivery` in `docs/04` § 4.11), and the reads `GetShipment` and
 * `TrackShipment`.
 *
 * ## Who
 *
 * Every command is an operator's of the organization that owns the origin warehouse (plan step
 * 10). The consignee reads the shipment and its tracking and moves nothing (Q-113, Q-114): a
 * command of its is `403` — it can see the shipment, so a `404` would hide nothing — while any
 * third organization gets `404` for everything (ADR-056 § 5, negative 3).
 *
 * ## One transaction per command
 *
 * `CommandRunner`, as every stock command: the shipment (created, or locked and moved by
 * compare-and-set), its tracking event, its outbox event and the stored response commit together
 * or not at all. A shipment command locks one row — the shipment — and no stock item, so it can
 * never wait in a cycle with a stock command. A shipment moves no stock (Q-115).
 */
@Injectable()
export class ShipmentService {
  constructor(
    private readonly shipments: ShipmentRepository,
    private readonly warehouses: WarehouseRepository,
    private readonly access: InventoryAccess,
    private readonly publisher: EventPublisher,
    private readonly runner: CommandRunner,
    private readonly prisma: PrismaService,
  ) {}

  // -- create -------------------------------------------------------------------------------

  /** Authorize the origin before a key can reveal a conflict or a stored shipment. */
  async assertOrigin(id: string): Promise<void> {
    const { organizationId } = this.access.assertOperator();
    await this.requireOrigin(organizationId, id);
  }

  private async requireOrigin(
    organizationId: string,
    id: string,
    tx?: ExtendedPrismaClient,
  ): Promise<WarehouseRow> {
    const warehouse = await this.warehouses.find(organizationId, id, tx);
    if (!warehouse || warehouse.organizationId !== organizationId || warehouse.id !== id) {
      throw RastaError.notFound('Warehouse', id);
    }
    return warehouse;
  }

  /** Creates a CREATED shipment out of one of the owner's warehouses, with its legs. */
  async create(dto: CreateShipmentDto, command: Command<ShipmentView>): Promise<ShipmentView> {
    const acting = this.access.assertOperator();
    const correlationId = getContext().correlationId;

    return this.runner.run('create_shipment', command.fence, null, async (tx, at) => {
      // Recheck inside the transaction after any wait for the claim (ADR-056 § 2).
      const warehouse = await this.requireOrigin(acting.organizationId, dto.originWarehouseId, tx);

      const id = newId(ID_PREFIX.shipment);
      const orderReference = dto.orderReference ?? null;
      const shipment = await this.shipments.insert(tx, {
        id,
        organizationId: acting.organizationId,
        originWarehouseId: warehouse.id,
        consigneeOrganizationId: dto.consigneeOrganizationId,
        orderReference,
        legCount: dto.legs.length,
        commandKeyHash: command.keyHash,
        actor: acting.userId,
        correlationId,
        at,
      });
      if (
        !shipment ||
        shipment.id !== id ||
        shipment.organizationId !== acting.organizationId ||
        shipment.originWarehouseId !== warehouse.id ||
        shipment.consigneeOrganizationId !== dto.consigneeOrganizationId ||
        shipment.orderReference !== orderReference ||
        shipment.legCount !== dto.legs.length ||
        shipment.commandKeyHash !== command.keyHash ||
        shipment.createdBy !== acting.userId ||
        shipment.status !== 'CREATED' ||
        shipment.version !== SHIPMENT_VERSION_OF.CREATED
      ) {
        throw RastaError.internal('Shipment creation could not be verified');
      }

      const legs = [];
      for (const [index, leg] of dto.legs.entries()) {
        legs.push(
          await this.shipments.insertLeg(tx, {
            id: newId(ID_PREFIX.shipmentLeg),
            organizationId: shipment.organizationId,
            shipmentId: shipment.id,
            sequence: index + 1,
            carrierName: leg.carrierName,
            carrierReference: leg.carrierReference ?? null,
            at,
          }),
        );
      }
      const tracked = await this.shipments.insertTrackingEvent(tx, {
        id: newId(ID_PREFIX.trackingEvent),
        organizationId: shipment.organizationId,
        shipmentId: shipment.id,
        type: 'CREATED',
        shipmentVersion: shipment.version,
        commandKeyHash: command.keyHash,
        actor: acting.userId,
        correlationId,
        at,
      });
      await this.publisher.enqueue(tx, {
        eventName: 'SHIPMENT_CREATED',
        aggregateId: shipment.id,
        organizationId: shipment.organizationId,
        occurredAt: at,
        payload: {
          ...shipmentFacts(shipment, tracked.id),
          shipmentVersion: SHIPMENT_VERSION_OF.CREATED,
          legCount: shipment.legCount,
          createdBy: acting.userId,
          createdAt: at.toISOString(),
        },
      });
      return toShipmentView(shipment, legs);
    });
  }

  /** Resolve the creation by the tenant's command, independently of the cached shipment id. */
  async assertCreateReplay(
    dto: CreateShipmentDto,
    keyHash: string,
    stored: unknown,
  ): Promise<void> {
    const { organizationId, userId } = this.access.assertOperator();
    await this.requireOrigin(organizationId, dto.originWarehouseId);
    const parsed = shipmentViewSchema.safeParse(stored);
    requireEvidence(parsed.success && parsed.data.status === 'CREATED');
    const version = SHIPMENT_VERSION_OF.CREATED;
    const event = await this.prisma.client.trackingEvent.findFirst({
      where: { organizationId, commandKeyHash: keyHash },
    });
    requireEvidence(
      event &&
        event.organizationId === organizationId &&
        event.commandKeyHash === keyHash &&
        event.type === 'CREATED' &&
        event.shipmentVersion === version &&
        event.recordedBy === userId &&
        event.shipmentId === parsed.data.id,
    );
    const row = await this.owned(organizationId, event.shipmentId);
    requireEvidence(
      row.commandKeyHash === keyHash &&
        row.createdBy === userId &&
        row.originWarehouseId === dto.originWarehouseId &&
        row.consigneeOrganizationId === dto.consigneeOrganizationId &&
        row.orderReference === (dto.orderReference ?? null) &&
        row.legCount === dto.legs.length &&
        event.occurredAt.getTime() === row.createdAt.getTime() &&
        event.recordedAt.getTime() === row.createdAt.getTime(),
    );
    const legs = await this.replayLegs(row);
    requireEvidence(
      legs.every((leg, index) => {
        const submitted = dto.legs[index];
        return (
          submitted &&
          leg.carrierName === submitted.carrierName &&
          leg.carrierReference === (submitted.carrierReference ?? null)
        );
      }),
    );
    // Later moves change the live timestamps and status, never the original public receipt.
    const receipt = toShipmentView(
      {
        ...row,
        status: 'CREATED',
        version,
        dispatchedAt: null,
        deliveredAt: null,
        updatedAt: row.createdAt,
      },
      legs,
    );
    requireEvidence(isDeepStrictEqual(stored, receipt));
  }

  // -- dispatch and deliver -----------------------------------------------------------------

  /** Check origin authority before key access. State and version belong to the locked move. */
  async assertCanMove(id: string): Promise<void> {
    const { organizationId } = this.access.assertOperator();
    await this.owned(organizationId, id);
  }

  private async owned(organizationId: string, id: string): Promise<ShipmentRow> {
    const row = await this.visible(id);
    if (row.id !== id) throw RastaError.notFound('Shipment', id);
    if (row.organizationId !== organizationId) throw consigneeCannotMove();
    return row;
  }

  /** Reauthorize the requested shipment, then prove the receipt against its immutable move. */
  async assertMoveReplay(
    to: 'DISPATCHED' | 'DELIVERED',
    id: string,
    dto: MoveShipmentDto,
    keyHash: string,
    stored: unknown,
  ): Promise<void> {
    const { organizationId, userId } = this.access.assertOperator();
    const row = await this.owned(organizationId, id);
    await this.requireOrigin(organizationId, row.originWarehouseId);
    const version = SHIPMENT_VERSION_OF[to];
    requireEvidence(dto.expectedVersion === undefined || dto.expectedVersion === version - 1);
    requireEvidence(shipmentViewSchema.safeParse(stored).success);
    const event = await this.prisma.client.trackingEvent.findFirst({
      where: { organizationId, shipmentId: id, commandKeyHash: keyHash },
    });
    const at = to === 'DISPATCHED' ? row.dispatchedAt : row.deliveredAt;
    requireEvidence(
      event &&
        event.organizationId === organizationId &&
        event.shipmentId === id &&
        event.commandKeyHash === keyHash &&
        event.recordedBy === userId &&
        event.type === to &&
        event.shipmentVersion === version &&
        at &&
        event.occurredAt.getTime() === at.getTime() &&
        event.recordedAt.getTime() === at.getTime(),
    );

    // Delivery can follow the retained dispatch. The route and dispatch time never change.
    requireEvidence(row.status === to || canMove(to, row.status));
    const legs = await this.replayLegs(row);
    const receipt = toShipmentView(
      { ...row, status: to, version, updatedAt: at, deliveredAt: to === 'DELIVERED' ? at : null },
      legs,
    );
    // The store returns the original JSON only if it matches the complete public projection.
    requireEvidence(isDeepStrictEqual(stored, receipt));
  }

  /** CREATED → DISPATCHED: the shipment left its origin warehouse. */
  async dispatch(
    id: string,
    dto: MoveShipmentDto,
    command: Command<ShipmentView>,
  ): Promise<ShipmentView> {
    return this.move('DISPATCHED', id, dto, command);
  }

  /** DISPATCHED → DELIVERED, as the origin warehouse's owner records it (plan step 10). */
  async deliver(
    id: string,
    dto: MoveShipmentDto,
    command: Command<ShipmentView>,
  ): Promise<ShipmentView> {
    return this.move('DELIVERED', id, dto, command);
  }

  private async move(
    to: 'DISPATCHED' | 'DELIVERED',
    id: string,
    dto: MoveShipmentDto,
    command: Command<ShipmentView>,
  ): Promise<ShipmentView> {
    const acting = this.access.assertOperator();
    const correlationId = getContext().correlationId;
    const name = to === 'DISPATCHED' ? 'dispatch_shipment' : 'deliver_shipment';

    return this.runner.run(name, command.fence, null, async (tx, at) => {
      const locked = await this.shipments.lock(tx, acting.organizationId, id);
      if (!locked) throw await this.notMovable(tx, acting.organizationId, id);
      if (locked.id !== id || locked.organizationId !== acting.organizationId) {
        throw RastaError.notFound('Shipment', id);
      }
      if (!canMove(locked.status, to)) {
        throw refusal(
          'shipment',
          to === 'DISPATCHED' ? 'SHIPMENT_NOT_CREATED' : 'SHIPMENT_NOT_DISPATCHED',
          to === 'DISPATCHED'
            ? 'The shipment has already been dispatched'
            : 'The shipment has not been dispatched, or has already been delivered',
          { shipmentId: id, status: locked.status },
        );
      }
      if (dto.expectedVersion !== undefined && dto.expectedVersion !== locked.version) {
        throw RastaError.optimisticLockFailed('Shipment', id);
      }
      // Never before what it follows: a command whose transaction began before the previous
      // move committed (it then waited on the row) still records its step after that one.
      const when = new Date(Math.max(at.getTime(), locked.updatedAt.getTime()));
      // Keep the locked facts separate from the compare-and-set input. Both tracking and the
      // outbox must describe the same shipment and lifecycle step, even without expectedVersion.
      const { organizationId, status, version } = locked;
      if (version !== SHIPMENT_VERSION_OF[status]) {
        throw RastaError.internal('Invalid locked shipment version');
      }
      const moved = await this.shipments.advance(
        tx,
        { id, organizationId, status, version },
        to,
        acting.userId,
        when,
      );
      if (!moved) throw RastaError.optimisticLockFailed('Shipment', id);
      if (
        moved.id !== id ||
        moved.organizationId !== organizationId ||
        moved.originWarehouseId !== locked.originWarehouseId ||
        moved.consigneeOrganizationId !== locked.consigneeOrganizationId ||
        moved.orderReference !== locked.orderReference ||
        moved.status !== to ||
        moved.version !== version + 1
      ) {
        throw RastaError.internal('Shipment transition could not be verified');
      }

      const tracked = await this.shipments.insertTrackingEvent(tx, {
        id: newId(ID_PREFIX.trackingEvent),
        organizationId: moved.organizationId,
        shipmentId: moved.id,
        type: to,
        shipmentVersion: moved.version,
        commandKeyHash: command.keyHash,
        actor: acting.userId,
        correlationId,
        at: when,
      });
      const facts = shipmentFacts(moved, tracked.id);
      if (to === 'DISPATCHED') {
        await this.publisher.enqueue(tx, {
          eventName: 'SHIPMENT_DISPATCHED',
          aggregateId: moved.id,
          organizationId: moved.organizationId,
          occurredAt: when,
          payload: {
            ...facts,
            shipmentVersion: SHIPMENT_VERSION_OF.DISPATCHED,
            dispatchedBy: acting.userId,
            dispatchedAt: when.toISOString(),
          },
        });
      } else {
        await this.publisher.enqueue(tx, {
          eventName: 'SHIPMENT_DELIVERED',
          aggregateId: moved.id,
          organizationId: moved.organizationId,
          occurredAt: when,
          payload: {
            ...facts,
            shipmentVersion: SHIPMENT_VERSION_OF.DELIVERED,
            deliveredBy: acting.userId,
            deliveredAt: when.toISOString(),
          },
        });
      }
      const legs = await this.shipments.legsOf([moved], tx);
      return toShipmentView(moved, legs.get(moved.id) ?? []);
    });
  }

  /**
   * Why a shipment the acting organization does not own cannot be moved: its consignee — one
   * whose roles let it read the shipment — is told it may not (`403`); anybody else learns
   * nothing (`404`, ADR-056 § 5).
   */
  private async notMovable(
    tx: ExtendedPrismaClient,
    organizationId: string,
    id: string,
  ): Promise<RastaError> {
    if (this.access.readsAsConsignee()) {
      const asConsignee = await this.shipments.findVisible(
        { organizationId, asOrigin: false, asConsignee: true },
        id,
        tx,
      );
      if (asConsignee) return consigneeCannotMove();
    }
    return RastaError.notFound('Shipment', id);
  }

  // -- reads --------------------------------------------------------------------------------

  async get(id: string): Promise<ShipmentView> {
    const row = await this.visible(id);
    const legs = await this.shipments.legsOf([row]);
    return toShipmentView(row, legs.get(row.id) ?? []);
  }

  /** TrackShipment reads one snapshot and verifies the entire history before rendering it. */
  async tracking(id: string): Promise<TrackingView> {
    const reader = this.access.assertShipmentReader();
    const tracked = await this.shipments.findTracked(reader, id);
    if (!tracked || tracked.shipment.id !== id) throw RastaError.notFound('Shipment', id);
    const { shipment, events } = tracked;
    const origin = reader.asOrigin && shipment.organizationId === reader.organizationId;
    const consignee =
      reader.asConsignee && shipment.consigneeOrganizationId === reader.organizationId;
    if (!origin && !consignee) throw RastaError.notFound('Shipment', id);
    if (!hasCompleteHistory(shipment, events)) {
      throw RastaError.internal('Shipment tracking history could not be verified');
    }
    return toTrackingView(shipment, events);
  }

  async list(query: ListShipmentsQuery): Promise<CursorPage<ShipmentView>> {
    const reader = this.access.assertShipmentReader();
    const rows = await this.shipments.listVisible(reader, {
      ...(query.side === undefined ? {} : { side: query.side }),
      ...(query.orderReference === undefined ? {} : { orderReference: query.orderReference }),
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      limit: query.limit,
    });
    const legs = await this.shipments.legsOf(rows.slice(0, query.limit));
    return pageOf(rows, query.limit, (row) => toShipmentView(row, legs.get(row.id) ?? []));
  }

  private async replayLegs(row: ShipmentRow): Promise<ShipmentLegRow[]> {
    requireEvidence(
      row.version === SHIPMENT_VERSION_OF[row.status] &&
        row.updatedAt.getTime() ===
          (row.deliveredAt ?? row.dispatchedAt ?? row.createdAt).getTime(),
    );
    if (row.status === 'CREATED') {
      requireEvidence(row.dispatchedAt === null && row.deliveredAt === null);
    } else {
      requireEvidence(
        row.dispatchedAt &&
          row.dispatchedAt >= row.createdAt &&
          (row.status === 'DELIVERED'
            ? row.deliveredAt && row.deliveredAt >= row.dispatchedAt
            : row.deliveredAt === null),
      );
    }
    const legs = (await this.shipments.legsOf([row])).get(row.id);
    requireEvidence(
      legs &&
        legs.length > 0 &&
        legs.length === row.legCount &&
        legs.every((leg, index) => leg.sequence === index + 1),
    );
    return legs;
  }

  private async visible(id: string): Promise<ShipmentRow> {
    const reader = this.access.assertShipmentReader();
    const row = await this.shipments.findVisible(reader, id);
    if (!row) throw RastaError.notFound('Shipment', id);
    return row;
  }
}

function hasCompleteHistory(shipment: ShipmentRow, events: readonly TrackingEventRow[]): boolean {
  const version = SHIPMENT_VERSION_OF[shipment.status];
  if (shipment.version !== version || !Array.isArray(events) || events.length !== version) {
    return false;
  }

  // ADR-056: versions determine lifecycle order, even when two transitions share a timestamp.
  const seen = new Set<string>();
  for (const [index, event] of events.entries()) {
    if (
      !event?.id ||
      seen.has(event.id) ||
      event.shipmentId !== shipment.id ||
      event.type !== SHIPMENT_STATES[index] ||
      event.shipmentVersion !== index + 1
    ) {
      return false;
    }
    seen.add(event.id);
  }
  return true;
}

function requireEvidence(valid: unknown): asserts valid {
  if (!valid) throw RastaError.internal('Stored shipment response could not be verified');
}

function consigneeCannotMove(): RastaError {
  return RastaError.forbidden(
    'A shipment is moved by the owner of its origin warehouse; its consignee reads it',
  );
}

/** What every shipment event says about the shipment (`@rasta/contracts`, inventory-shipments). */
function shipmentFacts(row: ShipmentRow, trackingEventId: string) {
  return {
    shipmentId: row.id,
    organizationId: row.organizationId,
    originWarehouseId: row.originWarehouseId,
    consigneeOrganizationId: row.consigneeOrganizationId,
    orderReference: row.orderReference,
    trackingEventId,
  };
}
