import { Injectable } from '@nestjs/common';
import { RastaError } from '@rasta/nest-common';
import { Prisma } from '../generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';

/** A warehouse row as this service reads it, its point unpacked. */
export interface WarehouseRow {
  id: string;
  organizationId: string;
  name: string;
  latitude: number | null;
  longitude: number | null;
  status: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  version: number;
}

const INITIAL_STATUS = 'ACTIVE';
const INITIAL_VERSION = 1;

const COLUMNS = Prisma.sql`
  "id", "organization_id" AS "organizationId", "name",
  ST_Y("location"::geometry) AS "latitude", ST_X("location"::geometry) AS "longitude",
  "status", "created_by" AS "createdBy", "created_at" AS "createdAt", "updated_at" AS "updatedAt", "version"`;

/**
 * Warehouse persistence. In SQL, because Prisma has no geography type: every statement names
 * `organization_id` in its own predicate, since the tenant guard does not see raw SQL.
 */
@Injectable()
export class WarehouseRepository {
  constructor(private readonly prisma: PrismaService) {}

  async insert(
    tx: ExtendedPrismaClient,
    input: {
      id: string;
      organizationId: string;
      name: string;
      location: { latitude: number; longitude: number } | null;
      actor: string;
      correlationId: string;
      at: Date;
    },
  ): Promise<WarehouseRow> {
    const point =
      input.location === null
        ? Prisma.sql`NULL`
        : Prisma.sql`ST_SetSRID(ST_MakePoint(${input.location.longitude}::float8, ${input.location.latitude}::float8), 4326)::geography`;
    const rows = await tx.$queryRaw<WarehouseRow[]>`
      INSERT INTO "warehouse" ("id", "organization_id", "name", "location", "status",
                               "created_at", "created_by", "created_correlation_id",
                               "updated_at", "version")
      VALUES (${input.id}, ${input.organizationId}, ${input.name}, ${point}, ${INITIAL_STATUS},
              ${input.at}, ${input.actor}, ${input.correlationId}, ${input.at}, ${INITIAL_VERSION}::integer)
      RETURNING ${COLUMNS}`;
    const row = rows[0];
    if (
      rows.length !== 1 ||
      !row ||
      row.id !== input.id ||
      row.organizationId !== input.organizationId ||
      row.name !== input.name ||
      row.createdBy !== input.actor ||
      row.status !== INITIAL_STATUS ||
      row.version !== INITIAL_VERSION
    ) {
      throw RastaError.internal('Warehouse creation could not be verified');
    }
    return row;
  }

  async find(
    organizationId: string,
    id: string,
    client: ExtendedPrismaClient = this.prisma.client,
  ): Promise<WarehouseRow | null> {
    const rows = await client.$queryRaw<WarehouseRow[]>`
      SELECT ${COLUMNS} FROM "warehouse"
       WHERE "organization_id" = ${organizationId} AND "id" = ${id}`;
    return rows[0] ?? null;
  }

  /** Newest first, `limit + 1` rows so the caller can tell whether there is more. */
  async list(
    organizationId: string,
    filter: { cursor?: string; limit: number },
  ): Promise<WarehouseRow[]> {
    const after =
      filter.cursor === undefined ? Prisma.empty : Prisma.sql`AND "id" < ${filter.cursor}`;
    return this.prisma.client.$queryRaw<WarehouseRow[]>`
      SELECT ${COLUMNS} FROM "warehouse"
       WHERE "organization_id" = ${organizationId} ${after}
       ORDER BY "id" DESC
       LIMIT ${filter.limit + 1}`;
  }
}
