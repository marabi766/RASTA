import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import { ERROR_CODES } from '@rasta/contracts';
import { getOrganizationId, RastaError, runUnscoped } from '@rasta/nest-common';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma';
import type { OrderParties } from '../access/access';
import { PARTY_SELECT, partyWhere, readOrderParties } from '../access/party-lookup';
import type { ReturnParties } from './return-access';
import { versionAfter, type ReturnStatus } from './state-machine';

/**
 * Data access for return requests.
 *
 * A request is scoped to the **buyer**, as the order it returns is (ADR-037 § 8), so the buyer's
 * own reads go through the tenant guard. The supplier is the named counterparty: its reads and its
 * decisions cross the guard once each, with a written reason, narrowed to its own organization id,
 * and land in `return-access.ts`, where the check is explicit.
 */

/** A request with its lines, as the views and the events are built from it. */
export type ReturnRequestRow = Prisma.ReturnRequestGetPayload<{ include: { lines: true } }>;

/** The order a request is made against, as read under its lock. */
export interface LockedOrderForReturn {
  id: string;
  organizationId: string;
  supplierOrganizationId: string;
  status: string;
  completedAt: Date | null;
}

interface RawLockedOrder {
  id: string;
  organization_id: string;
  supplier_organization_id: string;
  status: string;
  completed_at: Date | null;
}

/** A request row as `FOR UPDATE` returns it: the parties, the status and the version. */
export interface LockedReturnRow {
  id: string;
  organizationId: string;
  supplierOrganizationId: string;
  orderId: string;
  status: ReturnStatus;
  version: number;
  authorizedAt: Date | null;
  /** The inventory shipment mirrored onto it, once goods are on the road (RUN-005 PR 3). */
  returnShipmentId: string | null;
  /** inventory-service reserved its dispatch (Q-133 (5)): it can no longer be cancelled. */
  dispatchReservationId: string | null;
  dispatchReservedAt: Date | null;
  dispatchReservedBy: string | null;
  dispatchReservedCorrelationId: string | null;
  updatedAt: Date;
}

interface RawLockedReturn {
  id: string;
  organization_id: string;
  supplier_organization_id: string;
  order_id: string;
  status: ReturnStatus;
  version: number;
  authorized_at: Date | null;
  return_shipment_id: string | null;
  dispatch_reservation_id: string | null;
  dispatch_reserved_at: Date | null;
  dispatch_reserved_by: string | null;
  dispatch_reserved_correlation_id: string | null;
  updated_at: Date;
}

@Injectable()
export class ReturnRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Read just the parties before key access and again before replay. */
  findOrderParties(id: string): Promise<OrderParties | null> {
    return readOrderParties(this.prisma.client, id);
  }

  async findReturnParties(id: string): Promise<ReturnParties | null> {
    const where = partyWhere(id);
    return runUnscoped(
      'a return is visible to either named organization and platform operators',
      () =>
        this.prisma.client.returnRequest.findUnique({
          where,
          select: { ...PARTY_SELECT, orderId: true },
        }),
    );
  }

  /** Bind a receipt to the authorized parties and the command committed alongside it. */
  async findRecordedReturn(
    parties: ReturnParties,
    commandKeyHash: string,
    actor: string,
    outcome: { status: ReturnStatus; version: number } | 'release',
  ): Promise<ReturnRequestRow | null> {
    const { id, organizationId, supplierOrganizationId, orderId } = parties;
    const proof = { organizationId, returnRequestId: id, commandKeyHash };
    const recorded =
      outcome === 'release'
        ? { releases: { some: { ...proof, releasedBy: actor } } }
        : {
            history: {
              some: {
                ...proof,
                actorId: actor,
                toStatus: outcome.status,
                version: outcome.version,
              },
            },
          };
    return runUnscoped(
      'a supplier may verify a command only on its authorized buyer-owned return',
      () =>
        this.prisma.client.returnRequest.findUnique({
          where: { id, organizationId, supplierOrganizationId, orderId, ...recorded },
          include: { lines: { where: { organizationId }, orderBy: { id: 'asc' } } },
        }),
    );
  }

  /**
   * Locks the order a request is made against, so two requests for one order serialise — and an
   * order that moves on (a dispute, say) is read in the state the request is judged against.
   * Unscoped: the buyer's own order is reachable by the guard, but the lock is by id and the
   * party check is the caller's, in `return-access.ts`.
   */
  async lockOrder(tx: ExtendedPrismaClient, orderId: string): Promise<LockedOrderForReturn | null> {
    const rows = await runUnscoped(
      'an order is locked for a return request by its buyer; the party check follows in access',
      () => tx.$queryRaw<RawLockedOrder[]>`
        SELECT id, organization_id, supplier_organization_id, status::text AS status, completed_at
        FROM "order"
        WHERE id = ${orderId}
        FOR UPDATE
      `,
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      organizationId: row.organization_id,
      supplierOrganizationId: row.supplier_organization_id,
      status: row.status,
      completedAt: row.completed_at,
    };
  }

  /** The lines of an order, as sold — read for the buyer, inside the order's tenant. */
  async orderLines(tx: ExtendedPrismaClient, orderId: string, organizationId: string) {
    return tx.orderLine.findMany({
      where: { orderId, organizationId },
      select: { id: true, productId: true, quantity: true },
      orderBy: { id: 'asc' },
    });
  }

  /**
   * Pin the known buyer, or the signed supplier when inventory reserves a dispatch.
   * The caller checks visibility and the acting party before writing.
   */
  async lockRequest(
    tx: ExtendedPrismaClient,
    id: string,
    tenant?: string | Pick<LockedReturnRow, 'supplierOrganizationId'>,
  ): Promise<LockedReturnRow | null> {
    let scope = Prisma.empty;
    if (typeof tenant === 'string') scope = Prisma.sql`AND organization_id = ${tenant}`;
    else if (tenant)
      scope = Prisma.sql`AND supplier_organization_id = ${tenant.supplierOrganizationId}`;
    const rows = await runUnscoped(
      'a return request names two organizations and its supplier decides it; the party check follows in access',
      () => tx.$queryRaw<RawLockedReturn[]>`
        SELECT id, organization_id, supplier_organization_id, order_id, status, version,
               authorized_at, return_shipment_id, dispatch_reservation_id, dispatch_reserved_at,
               dispatch_reserved_by, dispatch_reserved_correlation_id, updated_at
        FROM "return_request"
        WHERE id = ${id} ${scope}
        FOR UPDATE
      `,
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      organizationId: row.organization_id,
      supplierOrganizationId: row.supplier_organization_id,
      orderId: row.order_id,
      status: row.status,
      version: row.version,
      authorizedAt: row.authorized_at,
      returnShipmentId: row.return_shipment_id,
      dispatchReservationId: row.dispatch_reservation_id,
      dispatchReservedAt: row.dispatch_reserved_at,
      dispatchReservedBy: row.dispatch_reserved_by,
      dispatchReservedCorrelationId: row.dispatch_reserved_correlation_id,
      updatedAt: row.updated_at,
    };
  }

  /** Capture the original filing under the request lock before a decision, reservation or release. */
  async snapshotForDecision(
    tx: ExtendedPrismaClient,
    locked: LockedReturnRow,
  ): Promise<ReturnRequestRow | null> {
    const { id, organizationId, supplierOrganizationId, orderId, status, version } = locked;
    return runUnscoped(
      'an authorized party reads the buyer filing scoped to the locked request and both parties',
      () =>
        tx.returnRequest.findUnique({
          where: { id, organizationId, supplierOrganizationId, orderId, status, version },
          include: { lines: { where: { organizationId }, orderBy: { id: 'asc' } } },
        }),
    );
  }

  async insertRequest(
    tx: ExtendedPrismaClient,
    data: Prisma.ReturnRequestUncheckedCreateInput,
  ): Promise<void> {
    await tx.returnRequest.create({ data });
  }

  async insertLine(
    tx: ExtendedPrismaClient,
    data: Prisma.ReturnLineUncheckedCreateInput,
  ): Promise<void> {
    await tx.returnLine.create({ data });
  }

  async mirrorLineHash(
    tx: ExtendedPrismaClient,
    locked: LockedReturnRow,
    toStatus: 'IN_TRANSIT' | 'RECEIVED',
  ): Promise<string | null> {
    const row = await runUnscoped(
      'the verified supplier event needs the locked buyer request’s own shipment history',
      () =>
        tx.returnStatusHistory.findFirst({
          where: {
            organizationId: locked.organizationId,
            returnRequestId: locked.id,
            toStatus,
            version: versionAfter(toStatus, toStatus),
          },
          select: { commandKeyHash: true },
        }),
    );
    return row?.commandKeyHash ?? null;
  }

  async insertHistory(
    tx: ExtendedPrismaClient,
    data: Prisma.ReturnStatusHistoryUncheckedCreateInput,
  ): Promise<void> {
    // Snapshot before create, including the mutable Date shared with the request update.
    const expected = {
      ...data,
      fromStatus: data.fromStatus ?? null,
      occurredAt: new Date(data.occurredAt),
    };
    const saved = await runUnscoped(
      'history mirrors the request it belongs to, whichever party moved it, and carries the buyer tenant',
      () => tx.returnStatusHistory.create({ data }),
    );
    if (!isDeepStrictEqual(saved, expected)) {
      throw new RastaError(
        ERROR_CODES.INTERNAL_ERROR,
        'Return status history could not be verified',
      );
    }
  }

  /**
   * Moves a request, compare-and-set on its version: the row was locked, so this only fails if the
   * lock was somehow not held — in which case nothing changes and the caller fails the command.
   * Crosses the guard with the same reason as {@link lockRequest}.
   */
  async advance(
    tx: ExtendedPrismaClient,
    locked: LockedReturnRow,
    data: Prisma.ReturnRequestUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await runUnscoped(
      'the supplier decides, or the buyer withdraws, a request locked above under its version',
      () =>
        tx.returnRequest.updateMany({
          where: { id: locked.id, organizationId: locked.organizationId, version: locked.version },
          data,
        }),
    );
    return count === 1;
  }

  /**
   * Reserves the dispatch of a request locked above: the one write that moves no status and no
   * version (the trigger allows it on an AUTHORIZED request, once). Compare-and-set on the version
   * and on there being no reservation yet, so it fails — and the caller fails the command — only if
   * the lock was somehow not held. Crosses the guard because the request is the buyer's and the
   * supplier's inventory reserves it; the supplier check is the caller's, made on the locked row.
   */
  async reserveDispatch(
    tx: ExtendedPrismaClient,
    locked: LockedReturnRow,
    data: { reservationId: string; at: Date; by: string; correlationId: string },
  ): Promise<boolean> {
    const { count } = await runUnscoped(
      'the supplier’s inventory reserves the dispatch of a request locked above under its version',
      () =>
        tx.returnRequest.updateMany({
          where: {
            id: locked.id,
            organizationId: locked.organizationId,
            supplierOrganizationId: locked.supplierOrganizationId,
            orderId: locked.orderId,
            status: locked.status,
            version: locked.version,
            dispatchReservationId: null,
            dispatchReservedAt: null,
          },
          data: {
            dispatchReservationId: data.reservationId,
            dispatchReservedAt: data.at,
            dispatchReservedBy: data.by,
            dispatchReservedCorrelationId: data.correlationId,
            updatedAt: data.at,
          },
        }),
    );
    return count === 1;
  }

  /**
   * Releases the reservation a request locked above holds, after inventory withdrew it (Q-133
   * (9)(a)): its record first — the trigger checks it copies the reservation the request holds —
   * then the request's reservation columns, which the trigger clears only beside that record.
   * Compare-and-set on the version and on the reservation id, so a reservation that changed under
   * a lock somehow not held releases nothing. Crosses the guard as {@link advance} does: either
   * party may ask, and the record carries the buyer's tenant, as the history does.
   */
  async releaseDispatch(
    tx: ExtendedPrismaClient,
    locked: LockedReturnRow & {
      dispatchReservationId: string;
      dispatchReservedAt: Date;
      dispatchReservedBy: string;
      dispatchReservedCorrelationId: string;
    },
    data: {
      id: string;
      withdrawnAt: Date;
      at: Date;
      by: string;
      correlationId: string;
      commandKeyHash: string;
    },
  ): Promise<boolean> {
    return runUnscoped(
      'a party reconciles the dispatch of a request locked above, on inventory’s answer',
      async () => {
        const expected = {
          id: data.id,
          organizationId: locked.organizationId,
          returnRequestId: locked.id,
          reservationId: locked.dispatchReservationId,
          reservedAt: locked.dispatchReservedAt,
          reservedBy: locked.dispatchReservedBy,
          reservedCorrelationId: locked.dispatchReservedCorrelationId,
          withdrawnAt: data.withdrawnAt,
          releasedAt: data.at,
          releasedBy: data.by,
          releasedCorrelationId: data.correlationId,
          commandKeyHash: data.commandKeyHash,
        };
        // Keep the insert independent of the dates used for verification and the audit event.
        const saved = await tx.returnDispatchRelease.create({
          data: {
            ...expected,
            reservedAt: new Date(expected.reservedAt),
            withdrawnAt: new Date(expected.withdrawnAt),
            releasedAt: new Date(expected.releasedAt),
          },
        });
        if (!isDeepStrictEqual(saved, expected)) {
          throw new RastaError(
            ERROR_CODES.INTERNAL_ERROR,
            'Return dispatch release could not be verified',
          );
        }
        const { count } = await tx.returnRequest.updateMany({
          where: {
            id: locked.id,
            organizationId: locked.organizationId,
            status: locked.status,
            version: locked.version,
            dispatchReservationId: locked.dispatchReservationId,
          },
          data: {
            dispatchReservationId: null,
            dispatchReservedAt: null,
            dispatchReservedBy: null,
            dispatchReservedCorrelationId: null,
            updatedAt: data.at,
          },
        });
        return count === 1;
      },
    );
  }

  /** One request with its lines, for either party — the caller checks which. */
  async findWithLines(
    id: string,
    tx?: ExtendedPrismaClient,
    organizationId?: string,
  ): Promise<ReturnRequestRow | null> {
    const client = tx ?? this.prisma.client;
    const scope = organizationId === undefined ? {} : { organizationId };
    const where = tx ? { id, ...scope } : { ...partyWhere(id), ...scope };
    return runUnscoped(
      'a return request names two organizations and the seller is one of them; the party check follows in access',
      () =>
        client.returnRequest.findUnique({
          where,
          include: { lines: { where: scope, orderBy: { id: 'asc' } } },
        }),
    );
  }

  /** The caller's requests, on whichever side, newest first. */
  async list(query: {
    status?: ReturnStatus;
    orderId?: string;
    role: 'BUYER' | 'SUPPLIER';
    cursor?: string;
    limit: number;
  }): Promise<ReturnRequestRow[]> {
    const organizationId = getOrganizationId();
    const where: Prisma.ReturnRequestWhereInput =
      query.role === 'BUYER' ? { organizationId } : { supplierOrganizationId: organizationId };
    if (query.status) where.status = query.status;
    if (query.orderId) where.orderId = query.orderId;
    if (query.cursor) where.id = { lt: query.cursor };

    return runUnscoped(
      'a supplier lists the requests where it is the named counterparty, narrowed to its own id',
      () =>
        this.prisma.client.returnRequest.findMany({
          where,
          include: { lines: { orderBy: { id: 'asc' } } },
          orderBy: { id: 'desc' },
          take: query.limit,
        }),
    );
  }
}
