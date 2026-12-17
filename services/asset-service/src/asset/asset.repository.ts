import { Injectable } from '@nestjs/common';
import { ASSET_DOCUMENT_CLASSES, loadProvinceProfile, provinceServices } from '@rasta/config';
import {
  allocateStreamSeqSql,
  buildOutboxRow,
  runUnscoped,
  type OutboxMessageInput,
} from '@rasta/nest-common';
import { canonicalIdentifier } from './identifier';
import { resolvePartitionKey } from './routing';
import { timelineProducers } from './timeline-sources';
import { ASSET_EVENTS, type AssetEventName, type InsuranceEventName } from './events';
import { Prisma, type AssetTimelineEntry } from '../generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { SERVICE_NAME } from '../config/env';
import type { ListAssetsQuery, NearbyQuery, TimelineQuery } from './dto';
import { TERMINAL_CLAIM_STATUSES } from '../insurance/claim-lifecycle';

/**
 * The policy amounts an UPDATE of the row can keep: exactly what
 * `ck_policy_premium_non_negative` and `ck_policy_insured_value_non_negative`
 * accept (NULL passes, as it does a CHECK). The expiry sweep claims only rows
 * that satisfy it, so one row the database would refuse cannot abort a whole
 * batch (#222 r1).
 */
const KEEPABLE_AMOUNTS = Prisma.sql`(COALESCE(premium_minor, 0) >= 0 AND COALESCE(insured_value_minor, 0) >= 0)`;

// Match restrictedAssetTimeline before either the page lookahead or the
// dossier limit. PostgreSQL LIKE treats an unescaped underscore as a wildcard.
const WITHOUT_INSURANCE: Prisma.AssetTimelineEntryWhereInput = {
  category: { not: 'INSURANCE' },
  eventName: { not: { startsWith: 'INSURANCE\\_' } },
  OR: [
    { category: { not: 'DOCUMENT' } },
    {
      sourceService: SERVICE_NAME,
      eventName: ASSET_EVENTS.ASSET_DOCUMENT_ATTACHED,
      // Only a missing key qualifies. A JSON null still identifies a claim attachment.
      detail: { path: ['claimId'], equals: Prisma.DbNull },
      OR: Object.entries(ASSET_DOCUMENT_CLASSES)
        .filter(([, documentClass]) => documentClass !== 'INSURANCE_POLICY')
        .map(([kind, documentClass]) => ({
          AND: [
            { detail: { path: ['kind'], equals: kind } },
            { detail: { path: ['documentClass'], equals: documentClass } },
          ],
        })),
    },
  ],
};

/**
 * Data access for assets.
 *
 * Tenant scoping is applied automatically by the Prisma extension, so the
 * queries here read as if they were single-tenant. The handful of places that
 * legitimately cross the boundary go through `runUnscoped` with a written
 * reason, which makes every one of them greppable.
 *
 * Raw SQL appears only where Prisma has no expression for what is needed:
 * PostGIS geography and the `Unsupported` point column.
 */
@Injectable()
export class AssetRepository {
  private readonly profile = loadProvinceProfile();
  private readonly visibleProducers = timelineProducers(provinceServices(this.profile));

  constructor(private readonly prisma: PrismaService) {}

  get client(): ExtendedPrismaClient {
    return this.prisma.client;
  }

  transaction<T>(
    fn: (tx: ExtendedPrismaClient) => Promise<T>,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    return this.prisma.transaction(fn, options);
  }

  async enqueueEvent(tx: ExtendedPrismaClient, input: OutboxMessageInput): Promise<string> {
    // ADR-051 B3, in the order the ADR requires: routing is final *first*, the
    // sequence is allocated against that exact `(topic, partitionKey)` pair
    // *second*, and only then is the row built and inserted. All three happen
    // inside the caller's transaction, so the counter row lock is held to its
    // commit — which is what makes allocation order equal commit order, and is
    // this service's only serialisation point on the stream boundary.
    const partition = resolvePartitionKey(
      input.eventName as AssetEventName | InsuranceEventName,
      input.aggregateId,
    );
    const streamSeq = await allocateStreamSeqSql(tx, input.topic, partition.key);

    const row = buildOutboxRow(
      { ...input, partitionKey: partition.key, streamSeq, streamKey: partition.key },
      {
        producer: SERVICE_NAME,
        producerVersion: process.env.SERVICE_VERSION ?? '0.1.0',
      },
    );

    await tx.outboxMessage.create({
      data: {
        id: row.id,
        aggregateType: row.aggregateType,
        aggregateId: row.aggregateId,
        eventName: row.eventName,
        eventVersion: row.eventVersion,
        topic: row.topic,
        partitionKey: row.partitionKey,
        payload: row.payload as object,
        headers: row.headers,
        organizationId: row.organizationId,
        correlationId: row.correlationId,
        createdAt: row.createdAt,
        streamSeq: row.streamSeq,
      },
    });

    return row.id;
  }

  // -------------------------------------------------------------------------
  // Assets
  // -------------------------------------------------------------------------

  async findById(id: string, tx?: ExtendedPrismaClient) {
    return (tx ?? this.client).asset.findFirst({ where: { id, deletedAt: null } });
  }

  /**
   * Looks up by manufacturer serial across every tenant.
   *
   * Unscoped deliberately: a serial number identifies one physical machine
   * worldwide, so the uniqueness check has to see rows the caller cannot
   * otherwise read. Only the existence of a match is ever exposed — never the
   * owning organization, which would leak another tenant's fleet.
   */
  async findBySerialNumber(serialNumber: string) {
    return runUnscoped(
      'serial number identifies one physical machine globally, so uniqueness spans tenants',
      () => this.client.asset.findFirst({ where: { serialNumber, deletedAt: null } }),
    );
  }

  /**
   * Whether an asset with this id exists in any organization.
   *
   * Unscoped, and answers only yes or no: the timeline consumer uses it to
   * tell an event that lost a race with a transfer from one about an unknown
   * asset, and never learns, logs or returns the other owner.
   */
  async assetExistsInAnyTenant(id: string): Promise<boolean> {
    const row = await runUnscoped(
      'classifies a skipped event: does the asset exist under another owner; the owner is not read',
      () => this.client.asset.findFirst({ where: { id, deletedAt: null }, select: { id: true } }),
    );
    return row !== null;
  }

  async findByAssetTag(organizationId: string, assetTag: string) {
    return this.client.asset.findFirst({
      where: { organizationId, assetTag, deletedAt: null },
    });
  }

  async list(query: ListAssetsQuery) {
    // Cursor and expiry both constrain `id`, so they are combined under AND
    // rather than merged — two `id` keys in one `where` would silently drop
    // the cursor and break pagination past page one.
    const constraints: object[] = [];
    if (query.cursor) constraints.push({ id: { gt: query.cursor } });

    if (query.expiringWithinDays !== undefined) {
      const cutoff = new Date(Date.now() + query.expiringWithinDays * 86_400_000);
      constraints.push({
        OR: [
          { policies: { some: { status: 'ACTIVE', validTo: { lte: cutoff }, deletedAt: null } } },
          { inspections: { some: { validTo: { lte: cutoff } } } },
        ],
      });
    }

    const rows = await this.client.asset.findMany({
      where: {
        deletedAt: null,
        ...(query.status ? { status: query.status } : {}),
        ...(query.type ? { type: query.type } : {}),
        ...(query.q
          ? {
              OR: [
                { name: { contains: query.q, mode: 'insensitive' as const } },
                // Identifiers are stored canonical (src/asset/identifier.ts,
                // and migration 20260925110000 for older rows), so they are
                // searched canonical: `ماشين-۱۲` finds `ماشین-12` (PR #108
                // review #5). Free text is searched as typed.
                {
                  assetTag: {
                    contains: canonicalIdentifier(query.q),
                    mode: 'insensitive' as const,
                  },
                },
                {
                  serialNumber: {
                    contains: canonicalIdentifier(query.q),
                    mode: 'insensitive' as const,
                  },
                },
                { manufacturer: { contains: query.q, mode: 'insensitive' as const } },
                { model: { contains: query.q, mode: 'insensitive' as const } },
              ],
            }
          : {}),
        ...(constraints.length > 0 ? { AND: constraints } : {}),
      },
      orderBy: { id: 'asc' },
      take: query.limit + 1,
    });

    const items = rows.slice(0, query.limit);
    return {
      items,
      nextCursor: rows.length > query.limit ? (items.at(-1)?.id ?? null) : null,
      hasMore: rows.length > query.limit,
    };
  }

  // -------------------------------------------------------------------------
  // Compliance — insurance and inspection
  // -------------------------------------------------------------------------

  /**
   * The policy currently in force, if any.
   *
   * "Currently" is checked against the clock rather than trusting the stored
   * status: the expiry sweep runs periodically, so a policy can be `ACTIVE`
   * in the row and already lapsed in reality. Compliance must not depend on a
   * background job having run recently.
   *
   * `ownerFilter` is which of the asset's policies count for its current
   * owner (src/insurance/ownership.ts, docs/24 Q-66). Under the project
   * owner's decision every coverage follows the vehicle, so it is normally
   * absent and the previous owner's in-force policy counts.
   */
  async findActivePolicy(
    assetId: string,
    at: Date = new Date(),
    ownerFilter: { OR: object[] } | undefined = undefined,
  ) {
    return this.client.insurancePolicy.findFirst({
      where: {
        assetId,
        deletedAt: null,
        status: { not: 'CANCELLED' },
        validFrom: { lte: at },
        validTo: { gt: at },
        ...(ownerFilter ?? {}),
      },
      orderBy: { validTo: 'desc' },
    });
  }

  async findLatestInspection(assetId: string) {
    return this.client.technicalInspection.findFirst({
      where: { assetId },
      orderBy: { inspectedAt: 'desc' },
    });
  }

  async findPoliciesExpiringWithin(days: number) {
    const cutoff = new Date(Date.now() + days * 86_400_000);
    return this.client.insurancePolicy.findMany({
      where: { status: 'ACTIVE', deletedAt: null, validTo: { lte: cutoff, gt: new Date() } },
      select: { id: true, assetId: true, organizationId: true },
      orderBy: [{ validTo: 'asc' }, { id: 'asc' }],
    });
  }

  async findInspectionsExpiringWithin(days: number) {
    const cutoff = new Date(Date.now() + days * 86_400_000);
    return this.client.technicalInspection.findMany({
      where: { validTo: { lte: cutoff, gt: new Date() }, result: { not: 'FAILED' } },
      select: { id: true, assetId: true, organizationId: true },
      orderBy: [{ validTo: 'asc' }, { id: 'asc' }],
    });
  }

  /**
   * Marks up to `limit` lapsed policies EXPIRED and returns them, in `tx`.
   *
   * One statement, so the status change and the caller's INSURANCE_EXPIRED
   * outbox rows commit together (audit L3-04). Before, the rows were flipped
   * and committed on their own, and the events were written later in a second
   * transaction: a crash in between left policies EXPIRED that no consumer
   * ever heard about, and fleet kept dispatching the uninsured machine.
   *
   * `FOR UPDATE SKIP LOCKED` lets two sweep replicas share the work. Each
   * claims different rows, and neither emits an event for a policy the other
   * expired. Raw SQL for the `RETURNING` and the skip-locked subselect, which
   * Prisma cannot express; it is outside the tenant extension, which this
   * platform-wide sweep would lift anyway.
   */
  /**
   * Lapsed ACTIVE policies the sweep leaves alone because the database would
   * refuse to update them: a negative premium or insured value stored before
   * the constraints (NOT VALID, audit L7-36), which PostgreSQL checks on every
   * UPDATE of the row (#222 r1). Up to `limit` of them, oldest first, and how
   * many there are; ids only, never amounts (S-09).
   */
  async findLapsedPoliciesWithInvalidAmount(
    limit: number,
    now: Date = new Date(),
  ): Promise<{ total: number; sample: { id: string; organizationId: string }[] }> {
    const rows = await this.client.$queryRaw<
      { id: string; organization_id: string; total: number }[]
    >`
      SELECT id, organization_id, count(*) OVER ()::int AS total
        FROM insurance_policy
       WHERE status = 'ACTIVE' AND valid_to < ${now} AND deleted_at IS NULL
         AND NOT ${KEEPABLE_AMOUNTS}
       ORDER BY valid_to, id
       LIMIT ${limit}
    `;
    return {
      total: rows[0]?.total ?? 0,
      sample: rows.map((row) => ({ id: row.id, organizationId: row.organization_id })),
    };
  }

  async claimLapsedPolicies(
    tx: ExtendedPrismaClient,
    limit: number,
    now: Date = new Date(),
  ): Promise<
    { id: string; assetId: string; organizationId: string; coverage: string; validTo: Date }[]
  > {
    const rows = await tx.$queryRaw<
      {
        id: string;
        asset_id: string;
        organization_id: string;
        coverage: string;
        valid_to: Date;
      }[]
    >`
      WITH picked AS MATERIALIZED (
         SELECT id AS picked_id FROM insurance_policy
          WHERE status = 'ACTIVE' AND valid_to < ${now} AND deleted_at IS NULL
            AND ${KEEPABLE_AMOUNTS}
          ORDER BY valid_to, id
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
       )
      UPDATE insurance_policy
         SET status = 'EXPIRED', updated_at = ${now}
        FROM picked WHERE insurance_policy.id = picked.picked_id
      RETURNING id, asset_id, organization_id, coverage::text AS coverage, valid_to
    `;
    return rows.map((row) => ({
      id: row.id,
      assetId: row.asset_id,
      organizationId: row.organization_id,
      coverage: row.coverage,
      validTo: row.valid_to,
    }));
  }

  // -------------------------------------------------------------------------
  // Location — PostGIS
  // -------------------------------------------------------------------------

  /**
   * Writes the point column.
   *
   * Prisma cannot write an `Unsupported` column, so the row is inserted
   * without a point and the geometry set immediately afterwards in the same
   * transaction.
   *
   * ST_MakePoint takes longitude first. Reversing the pair is the classic
   * PostGIS mistake and would place Yazd in the Indian Ocean.
   */
  async setLocationPoint(
    tx: ExtendedPrismaClient,
    locationId: string,
    organizationId: string,
    latitude: number,
    longitude: number,
  ): Promise<void> {
    await tx.$executeRaw`
      UPDATE asset_location
      SET point = ST_SetSRID(ST_MakePoint(${longitude}, ${latitude}), 4326)::geography
      WHERE id = ${locationId} AND organization_id = ${organizationId}
    `;
  }

  async readCoordinate(
    locationId: string,
    organizationId: string,
  ): Promise<{ latitude: number; longitude: number } | null> {
    const rows = await this.client.$queryRaw<
      { latitude: number | null; longitude: number | null }[]
    >`
      SELECT ST_Y(point::geometry)::float8 AS latitude,
             ST_X(point::geometry)::float8 AS longitude
      FROM asset_location WHERE id = ${locationId} AND organization_id = ${organizationId}
    `;
    const row = rows[0];
    if (!row || row.latitude === null || row.longitude === null) return null;
    return { latitude: row.latitude, longitude: row.longitude };
  }

  /**
   * Assets within a radius, nearest first.
   *
   * This is the query behind the product document's fleet-versus-outsourcing
   * decision (ch. 5.14.9): which machines are near this project and free to
   * dispatch.
   *
   * Tenant scoping is applied explicitly here because the extension cannot
   * reach into raw SQL — the caller's organization is passed in and filtered
   * on, and omitting it would expose another dehyari's fleet.
   */
  async findNearby(organizationId: string, query: NearbyQuery) {
    const availableStatuses = query.availableOnly
      ? ['ACTIVE', 'IDLE']
      : ['ACTIVE', 'IDLE', 'ASSIGNED', 'IN_MAINTENANCE', 'OUT_OF_SERVICE', 'REGISTERED'];

    return this.client.$queryRaw<NearbyAssetRow[]>`
      SELECT a.id, a.name, a.type::text AS type, a.status::text AS status,
             a.asset_tag,
             ST_Distance(
               l.point,
               ST_SetSRID(ST_MakePoint(${query.longitude}, ${query.latitude}), 4326)::geography
             )::float8 AS distance_meters
      FROM asset_location l
      JOIN asset a ON a.id = l.asset_id
      WHERE a.deleted_at IS NULL
        AND a.organization_id = ${organizationId}
        AND l.is_current = true
        AND l.point IS NOT NULL
        AND a.status::text = ANY(${availableStatuses}::text[])
        AND (${query.type ?? null}::text IS NULL OR a.type::text = ${query.type ?? null}::text)
        AND ST_DWithin(
              l.point,
              ST_SetSRID(ST_MakePoint(${query.longitude}, ${query.latitude}), 4326)::geography,
              ${query.radiusMeters}
            )
      ORDER BY distance_meters
      LIMIT ${query.limit}
    `;
  }

  // -------------------------------------------------------------------------
  // Timeline — the electronic dossier
  // -------------------------------------------------------------------------

  async listTimeline(
    assetId: string,
    query: TimelineQuery,
  ): Promise<{ items: AssetTimelineEntry[]; nextCursor: string | null; hasMore: boolean }> {
    const where: Prisma.AssetTimelineEntryWhereInput = {
      assetId,
      sourceService: { in: this.visibleProducers },
      ...(query.category ? { category: query.category } : {}),
      ...(query.from || query.to
        ? {
            occurredAt: {
              ...(query.from ? { gte: new Date(query.from) } : {}),
              ...(query.to ? { lte: new Date(query.to) } : {}),
            },
          }
        : {}),
      ...(this.profile.modules.includes('insurance') ? {} : { AND: [WITHOUT_INSURANCE] }),
    };
    if (query.cursor) {
      // Resolve the anchor under the same tenant, asset and visibility filters.
      // Late arrivals can have newer IDs than events that occurred after them.
      const anchor = await this.client.assetTimelineEntry.findFirst({
        where: { ...where, id: query.cursor },
        select: { occurredAt: true },
      });
      if (!anchor) return { items: [], nextCursor: null, hasMore: false };
      where.OR = [
        { occurredAt: { lt: anchor.occurredAt } },
        { occurredAt: anchor.occurredAt, id: { lt: query.cursor } },
      ];
    }

    const rows = await this.client.assetTimelineEntry.findMany({
      where,
      // Newest first: a dossier is read from the most recent event backwards.
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });

    const items = rows.slice(0, query.limit);
    return {
      items,
      nextCursor: rows.length > query.limit ? (items.at(-1)?.id ?? null) : null,
      hasMore: rows.length > query.limit,
    };
  }

  /**
   * Cost totals for the dossier.
   *
   * Aggregated in the database rather than by loading every row: an asset with
   * a decade of history would otherwise pull thousands of entries into memory
   * to add up a handful of numbers.
   *
   * Raw SQL, so outside the tenant extension: the organization is part of the predicate. It must
   * be — a transfer leaves the previous owner's DOCUMENT timeline rows (and their amounts) under the
   * previous owner's organization (docs/24 Q-99), and an asset-only filter would add them to the new
   * owner's totals (#234 round 1).
   */
  async costSummary(assetId: string, organizationId: string): Promise<CostSummaryRow[]> {
    return this.client.$queryRaw<CostSummaryRow[]>`
      SELECT category::text AS category,
             COALESCE(SUM(amount_minor), 0)::text AS total_minor,
             COUNT(*)::int AS entry_count
      FROM asset_timeline_entry
      WHERE asset_id = ${assetId} AND organization_id = ${organizationId}
      GROUP BY category
    `;
  }

  async countTransfers(assetId: string): Promise<number> {
    return this.client.assetTransfer.count({ where: { assetId } });
  }

  /**
   * Whether `transferId` moved `assetId` away from `fromOrganizationId` — the
   * answer an owner of the machine's work needs before it lifts an expired
   * transfer fence (ADR-062 § 3b).
   *
   * The asset row is locked first. A transfer holds that lock from its
   * compare-and-set until it commits, so a transfer still committing is
   * waited for, never read as absent: after the lock, the row is either
   * visible or never will be. A transfer that has not taken the lock yet can
   * no longer commit, because its fence has expired and the transfer refuses
   * to commit past half the fence's life (`AssetService.transfer`).
   *
   * Bounded by `lock_timeout`: an answer that cannot be given promptly is an
   * error, which the caller treats as no answer. Unscoped: the transfer row
   * belongs to the receiving organization and the asset may have moved; the
   * caller learns one boolean about its own organization's transfer.
   */
  async transferRecordedFrom(
    assetId: string,
    transferId: string,
    fromOrganizationId: string,
  ): Promise<boolean> {
    return runUnscoped(
      "whether one of the calling organization's transfers committed, for its fence (ADR-062)",
      () =>
        this.transaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
          await tx.$queryRaw`SELECT id FROM asset WHERE id = ${assetId} FOR UPDATE`;
          const rows = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM asset_transfer
            WHERE id = ${transferId}
              AND asset_id = ${assetId}
              AND from_organization_id = ${fromOrganizationId}`;
          return rows.length === 1;
        }),
    );
  }

  /**
   * The database's own clock, now, inside `tx`.
   *
   * A transfer is dated with this, under the asset's row lock, so that it and
   * every policy's `created_at` (the database's `now()`) are read from one
   * clock. Comparing an application timestamp with a database one let a skew
   * between the two hosts misfile a policy (PR #108 review #6).
   */
  async databaseClock(tx: ExtendedPrismaClient): Promise<Date> {
    const [row] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    if (!row) throw new Error('clock_timestamp() returned no row');
    return row.now;
  }

  /** How many times the asset has changed hands; 0 if it never has (or is not visible). */
  async ownershipGeneration(assetId: string): Promise<number> {
    const asset = await this.client.asset.findFirst({
      where: { id: assetId },
      select: { ownershipGeneration: true },
    });
    return asset?.ownershipGeneration ?? 0;
  }

  // -------------------------------------------------------------------------
  // Concurrency — compare-and-set and row locks
  // -------------------------------------------------------------------------

  /**
   * Compare-and-set on one asset's status.
   *
   * Matches on the status the caller decided from. A write computed from a
   * stale read then updates nothing instead of overwriting a newer state, and
   * in particular it can never turn a DECOMMISSIONED row back into anything
   * else (audit L3-07). Returns the number of rows changed, 0 or 1.
   *
   * `where` narrows the match further. A transfer, which runs unscoped, passes
   * the owning organization here so a concurrent transfer also counts as a
   * conflict; a user's status command passes the version it was made against,
   * so a replay of it counts as one too.
   */
  async compareAndSetStatus(
    tx: ExtendedPrismaClient,
    id: string,
    expected: string,
    data: Record<string, unknown>,
    where: { organizationId?: string; version?: number } = {},
  ): Promise<number> {
    const result = await tx.asset.updateMany({
      where: { id, status: expected as never, deletedAt: null, ...where },
      data: { ...data, version: { increment: 1 } },
    });
    return result.count;
  }

  /**
   * Locks the asset row for a write that hangs a record off it.
   *
   * A location, document or claim is written under the asset's organization,
   * read a moment earlier. A transfer that commits in between would leave the
   * new record with the previous owner. The transfer's compare-and-set takes
   * the row lock, so holding a lock here orders the two: either this write
   * lands first and the transfer moves it, or the transfer lands first and
   * this lookup finds no asset for the caller's organization.
   *
   * `SHARE` lets independent writes run side by side. `EXCLUSIVE` (`FOR NO KEY
   * UPDATE`) serialises writers on the same asset, which the current-location
   * swap needs: two concurrent swaps would both see the old row as current.
   *
   * Raw SQL, so outside the tenant extension. The organization is therefore
   * part of the predicate.
   */
  async lockAsset(
    tx: ExtendedPrismaClient,
    id: string,
    organizationId: string,
    mode: 'SHARE' | 'EXCLUSIVE',
  ): Promise<{ status: string; ownershipGeneration: number } | null> {
    // The generation is read under the lock, so a policy stamped with it
    // cannot straddle a transfer (PR #108 round 2 #5).
    const rows =
      mode === 'SHARE'
        ? await tx.$queryRaw<{ status: string; ownershipGeneration: number }[]>`
            SELECT status::text AS status, ownership_generation AS "ownershipGeneration" FROM asset
            WHERE id = ${id} AND organization_id = ${organizationId} AND deleted_at IS NULL
            FOR SHARE`
        : await tx.$queryRaw<{ status: string; ownershipGeneration: number }[]>`
            SELECT status::text AS status, ownership_generation AS "ownershipGeneration" FROM asset
            WHERE id = ${id} AND organization_id = ${organizationId} AND deleted_at IS NULL
            FOR NO KEY UPDATE`;
    return rows[0] ?? null;
  }

  /** Whether any claim on the asset is still open, meaning not REJECTED and not SETTLED. */
  async hasOpenClaims(tx: ExtendedPrismaClient, assetId: string): Promise<boolean> {
    const open = await tx.insuranceClaim.findFirst({
      where: { assetId, status: { notIn: [...TERMINAL_CLAIM_STATUSES] } },
      select: { id: true },
    });
    return open !== null;
  }

  async findOrganizationRef(id: string) {
    return runUnscoped('organization reference data is platform-wide, not tenant data', () =>
      this.client.organizationRef.findFirst({ where: { id } }),
    );
  }

  async upsertOrganizationRef(data: {
    id: string;
    name: string;
    type: string;
    status: string;
    sourceEvent: string;
  }) {
    return runUnscoped('organization reference replica is platform-wide', () =>
      this.client.organizationRef.upsert({
        where: { id: data.id },
        create: { ...data, syncedAt: new Date() },
        update: { ...data, syncedAt: new Date() },
      }),
    );
  }

  /**
   * Records that an event has been handled.
   *
   * Returns false when it was already recorded, which is the signal to skip.
   * Called inside the handler's transaction so the marker and the effect
   * commit together.
   */
  async markEventProcessed(
    tx: ExtendedPrismaClient,
    eventId: string,
    consumerName: string,
  ): Promise<boolean> {
    try {
      await tx.processedEvent.create({ data: { eventId, consumerName } });
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === 'P2002'
  );
}

export interface NearbyAssetRow {
  id: string;
  name: string;
  type: string;
  status: string;
  asset_tag: string | null;
  distance_meters: number;
}

export interface CostSummaryRow {
  category: string;
  total_minor: string;
  entry_count: number;
}
