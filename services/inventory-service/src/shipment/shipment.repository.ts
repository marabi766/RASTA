import { Injectable } from '@nestjs/common';
import { RastaError } from '@rasta/nest-common';
import { Prisma } from '../generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import type { ShipmentSide, ShipmentStatus } from './dto';

export interface ShipmentRow {
  id: string;
  organizationId: string;
  originWarehouseId: string;
  consigneeOrganizationId: string;
  orderReference: string | null;
  status: ShipmentStatus;
  legCount: number;
  commandKeyHash: string;
  createdAt: Date;
  createdBy: string;
  dispatchedAt: Date | null;
  deliveredAt: Date | null;
  updatedAt: Date;
  version: number;
}

export interface ShipmentLegRow {
  id: string;
  sequence: number;
  carrierName: string;
  carrierReference: string | null;
}

export interface TrackingEventRow {
  id: string;
  shipmentId: string;
  type: ShipmentStatus;
  /** The shipment version this event records: its place in the lifecycle (1, 2, 3). */
  shipmentVersion: number;
  occurredAt: Date;
  recordedAt: Date;
}

/**
 * Who reads, and from which sides (ADR-056 § 5): the acting organization as owner of the origin
 * warehouse, as consignee, or both — as its roles open them (`InventoryAccess.assertShipmentReader`).
 */
export interface Visibility {
  organizationId: string;
  asOrigin: boolean;
  asConsignee: boolean;
}

const COLUMNS = Prisma.sql`
  "id", "organization_id" AS "organizationId", "origin_warehouse_id" AS "originWarehouseId",
  "consignee_organization_id" AS "consigneeOrganizationId", "order_reference" AS "orderReference",
  "status", "leg_count" AS "legCount", "command_key_hash" AS "commandKeyHash",
  "created_at" AS "createdAt", "created_by" AS "createdBy",
  "dispatched_at" AS "dispatchedAt", "delivered_at" AS "deliveredAt",
  "updated_at" AS "updatedAt", "version"`;

const LEG_COLUMNS = Prisma.sql`
  "id", "sequence", "carrier_name" AS "carrierName", "carrier_reference" AS "carrierReference"`;

const EVENT_COLUMNS = Prisma.sql`
  "id", "shipment_id" AS "shipmentId", "type", "shipment_version" AS "shipmentVersion",
  "occurred_at" AS "occurredAt", "recorded_at" AS "recordedAt"`;

/**
 * The rows a reader may see, as one predicate that names the organization in each column it
 * reads by — `organization_id` for the owner's side, `consignee_organization_id` for the
 * consignee's — or `null` when no side is open (nothing is visible). `side` narrows it further.
 */
export function visibleTo(reader: Visibility, side?: ShipmentSide): Prisma.Sql | null {
  const parts: Prisma.Sql[] = [];
  if (reader.asOrigin && side !== 'consignee') {
    parts.push(Prisma.sql`"organization_id" = ${reader.organizationId}`);
  }
  if (reader.asConsignee && side !== 'origin') {
    parts.push(Prisma.sql`"consignee_organization_id" = ${reader.organizationId}`);
  }
  return parts.length === 0 ? null : Prisma.sql`(${Prisma.join(parts, ' OR ')})`;
}

/**
 * Shipments, their legs and their tracking history (ADR-056 § 2, § 5).
 *
 * Everything is SQL. The writes run in the command's transaction and are the owner's, each naming
 * `organization_id` in its own predicate. The reads cross tenants **by design** — a shipment is
 * read by its owner and by its consignee — which the tenant guard can neither see nor express:
 * each read names, in its own predicate, the organization in the column it is read by
 * ({@link visibleTo}), and the legs and history are read only for a shipment found that way,
 * through its owner's `organization_id`.
 */
@Injectable()
export class ShipmentRepository {
  constructor(private readonly prisma: PrismaService) {}

  // -- writes (the owner's, in the command's transaction) ----------------------------------

  async insert(
    tx: ExtendedPrismaClient,
    input: {
      id: string;
      organizationId: string;
      originWarehouseId: string;
      consigneeOrganizationId: string;
      orderReference: string | null;
      legCount: number;
      commandKeyHash: string;
      actor: string;
      correlationId: string;
      at: Date;
    },
  ): Promise<ShipmentRow> {
    const rows = await tx.$queryRaw<ShipmentRow[]>`
      INSERT INTO "shipment" ("id", "organization_id", "origin_warehouse_id",
                              "consignee_organization_id", "order_reference", "status",
                              "leg_count", "command_key_hash", "created_at", "created_by",
                              "created_correlation_id", "updated_at", "version")
      VALUES (${input.id}, ${input.organizationId}, ${input.originWarehouseId},
              ${input.consigneeOrganizationId}, ${input.orderReference}, 'CREATED',
              ${input.legCount}::integer, ${input.commandKeyHash}, ${input.at}, ${input.actor},
              ${input.correlationId}, ${input.at}, 1)
      RETURNING ${COLUMNS}`;
    return rows[0] as ShipmentRow;
  }

  async insertLeg(
    tx: ExtendedPrismaClient,
    input: {
      id: string;
      organizationId: string;
      shipmentId: string;
      sequence: number;
      carrierName: string;
      carrierReference: string | null;
      at: Date;
    },
  ): Promise<ShipmentLegRow> {
    type InsertedLeg = ShipmentLegRow & { organizationId: string; shipmentId: string };
    const rows = await tx.$queryRaw<InsertedLeg[]>`
      INSERT INTO "shipment_leg" ("id", "organization_id", "shipment_id", "sequence",
                                  "carrier_name", "carrier_reference", "created_at")
      VALUES (${input.id}, ${input.organizationId}, ${input.shipmentId}, ${input.sequence}::integer,
              ${input.carrierName}, ${input.carrierReference}, ${input.at})
      RETURNING ${LEG_COLUMNS}, "organization_id" AS "organizationId", "shipment_id" AS "shipmentId"`;

    const [leg] = rows;
    if (
      rows.length !== 1 ||
      !leg ||
      leg.id !== input.id ||
      leg.organizationId !== input.organizationId ||
      leg.shipmentId !== input.shipmentId ||
      leg.sequence !== input.sequence ||
      leg.carrierName !== input.carrierName ||
      leg.carrierReference !== input.carrierReference
    ) {
      throw RastaError.internal('Shipment leg could not be verified');
    }
    const { id, sequence, carrierName, carrierReference } = leg;
    return { id, sequence, carrierName, carrierReference };
  }

  /**
   * Records the status the shipment has just reached — after it reached it, with the version that
   * gave it: the event's place in the history, which the database checks against the shipment.
   */
  async insertTrackingEvent(
    tx: ExtendedPrismaClient,
    input: {
      id: string;
      organizationId: string;
      shipmentId: string;
      type: ShipmentStatus;
      shipmentVersion: number;
      commandKeyHash: string;
      actor: string;
      correlationId: string;
      at: Date;
    },
  ): Promise<TrackingEventRow> {
    const rows = await tx.$queryRaw<TrackingEventRow[]>`
      INSERT INTO "tracking_event" ("id", "organization_id", "shipment_id", "type",
                                    "shipment_version", "occurred_at", "recorded_at",
                                    "recorded_by", "correlation_id", "command_key_hash")
      VALUES (${input.id}, ${input.organizationId}, ${input.shipmentId}, ${input.type},
              ${input.shipmentVersion}::integer, ${input.at}, ${input.at}, ${input.actor},
              ${input.correlationId}, ${input.commandKeyHash})
      RETURNING ${EVENT_COLUMNS}`;

    // The outbox will cite this event as evidence of the shipment transition.
    const [event] = rows;
    const at = input.at.getTime();
    if (
      rows.length !== 1 ||
      !event ||
      event.id !== input.id ||
      event.shipmentId !== input.shipmentId ||
      event.type !== input.type ||
      event.shipmentVersion !== input.shipmentVersion ||
      !(event.occurredAt instanceof Date) ||
      event.occurredAt.getTime() !== at ||
      !(event.recordedAt instanceof Date) ||
      event.recordedAt.getTime() !== at
    ) {
      throw RastaError.internal('Shipment tracking event could not be verified');
    }
    return event;
  }

  /** Locks one of the owner's shipments — the only row a shipment command locks. */
  async lock(
    tx: ExtendedPrismaClient,
    organizationId: string,
    id: string,
  ): Promise<ShipmentRow | null> {
    const rows = await tx.$queryRaw<ShipmentRow[]>`
      SELECT ${COLUMNS} FROM "shipment"
       WHERE "organization_id" = ${organizationId} AND "id" = ${id}
       FOR UPDATE`;
    return rows[0] ?? null;
  }

  /**
   * Moves a locked shipment to its next status — compare-and-set on its status and version, the
   * time and actor of that status recorded beside it. `null` when it is no longer where it was.
   */
  async advance(
    tx: ExtendedPrismaClient,
    shipment: Pick<ShipmentRow, 'organizationId' | 'id' | 'status' | 'version'>,
    to: 'DISPATCHED' | 'DELIVERED',
    actor: string,
    at: Date,
  ): Promise<ShipmentRow | null> {
    const stamp =
      to === 'DISPATCHED'
        ? Prisma.sql`"dispatched_at" = ${at}, "dispatched_by" = ${actor}`
        : Prisma.sql`"delivered_at" = ${at}, "delivered_by" = ${actor}`;
    const rows = await tx.$queryRaw<ShipmentRow[]>`
      UPDATE "shipment"
         SET "status" = ${to}, ${stamp}, "updated_at" = ${at},
             "version" = "version" + 1
       WHERE "organization_id" = ${shipment.organizationId} AND "id" = ${shipment.id}
         AND "status" = ${shipment.status} AND "version" = ${shipment.version}::integer
       RETURNING ${COLUMNS}`;
    return rows[0] ?? null;
  }

  // -- reads (owner or consignee) ------------------------------------------------------------

  /** One shipment, if the reader may see it from a side its roles open. */
  async findVisible(
    reader: Visibility,
    id: string,
    client: ExtendedPrismaClient = this.prisma.client,
  ): Promise<ShipmentRow | null> {
    const visible = visibleTo(reader);
    if (visible === null) return null;
    const rows = await client.$queryRaw<ShipmentRow[]>`
      SELECT ${COLUMNS} FROM "shipment" WHERE "id" = ${id} AND ${visible}`;
    return rows[0] ?? null;
  }

  /** Newest first, `limit + 1` rows so the caller can tell whether there is more. */
  async listVisible(
    reader: Visibility,
    filter: {
      side?: ShipmentSide;
      orderReference?: string;
      status?: ShipmentStatus;
      cursor?: string;
      limit: number;
    },
  ): Promise<ShipmentRow[]> {
    const scope = visibleTo(reader, filter.side);
    if (scope === null) return [];
    const visible =
      filter.orderReference === undefined
        ? scope
        : Prisma.sql`${scope} AND "order_reference" = ${filter.orderReference}`;
    const status =
      filter.status === undefined ? Prisma.empty : Prisma.sql`AND "status" = ${filter.status}`;
    const after =
      filter.cursor === undefined ? Prisma.empty : Prisma.sql`AND "id" < ${filter.cursor}`;
    return this.prisma.client.$queryRaw<ShipmentRow[]>`
      SELECT ${COLUMNS} FROM "shipment"
       WHERE ${visible} ${status} ${after}
       ORDER BY "id" DESC
       LIMIT ${filter.limit + 1}`;
  }

  /** The legs of shipments already found visible, through their owner, in order. */
  async legsOf(
    shipments: readonly Pick<ShipmentRow, 'organizationId' | 'id'>[],
    client: ExtendedPrismaClient = this.prisma.client,
  ): Promise<Map<string, ShipmentLegRow[]>> {
    const legs = new Map<string, ShipmentLegRow[]>(shipments.map((s) => [s.id, []]));
    if (shipments.length === 0) return legs;
    const pairs = shipments.map((s) => Prisma.sql`(${s.organizationId}, ${s.id})`);
    const rows = await client.$queryRaw<(ShipmentLegRow & { shipmentId: string })[]>`
      SELECT ${LEG_COLUMNS}, "shipment_id" AS "shipmentId" FROM "shipment_leg"
       WHERE ("organization_id", "shipment_id") IN (${Prisma.join(pairs)})
       ORDER BY "shipment_id", "sequence"`;
    for (const { shipmentId, ...leg } of rows) legs.get(shipmentId)?.push(leg);
    return legs;
  }

  /**
   * One shipment the reader may see and its tracking history, in lifecycle order — **one
   * statement**, so one snapshot: the status and the history are what a single instant held, never
   * a status read before a move committed beside a history read after it. The history is read
   * through the owner's `organization_id` of the shipment found.
   */
  async findTracked(
    reader: Visibility,
    id: string,
  ): Promise<{ shipment: ShipmentRow; events: TrackingEventRow[] } | null> {
    const visible = visibleTo(reader);
    if (visible === null) return null;
    const rows = await this.prisma.client.$queryRaw<TrackedRow[]>`
      WITH "s" AS (SELECT ${COLUMNS} FROM "shipment" WHERE "id" = ${id} AND ${visible})
      SELECT "s".*, "e"."id" AS "eventId", "e"."type" AS "eventType",
             "e"."shipment_version" AS "eventShipmentVersion",
             "e"."occurred_at" AS "eventOccurredAt", "e"."recorded_at" AS "eventRecordedAt"
        FROM "s"
        LEFT JOIN "tracking_event" "e"
          ON "e"."organization_id" = "s"."organizationId" AND "e"."shipment_id" = "s"."id"
       ORDER BY "e"."shipment_version"`;
    const first = rows[0];
    if (first === undefined) return null;
    const {
      eventId: _id,
      eventType: _type,
      eventShipmentVersion: _version,
      eventOccurredAt: _occurredAt,
      eventRecordedAt: _recordedAt,
      ...shipment
    } = first;
    const events: TrackingEventRow[] = [];
    for (const row of rows) {
      if (row.eventId === null) continue;
      events.push({
        id: row.eventId,
        shipmentId: row.id,
        type: row.eventType as ShipmentStatus,
        shipmentVersion: row.eventShipmentVersion as number,
        occurredAt: row.eventOccurredAt as Date,
        recordedAt: row.eventRecordedAt as Date,
      });
    }
    return { shipment, events };
  }
}

/** A shipment beside one of its tracking events (all `null` for a shipment without any). */
type TrackedRow = ShipmentRow & {
  eventId: string | null;
  eventType: string | null;
  eventShipmentVersion: number | null;
  eventOccurredAt: Date | null;
  eventRecordedAt: Date | null;
};
