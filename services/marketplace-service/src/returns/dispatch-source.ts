import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { ERROR_CODES } from '@rasta/contracts';
import { RastaError, getContext, getOrganizationId } from '@rasta/nest-common';
import { assertReturnShipmentsEnabled } from '../config/return-shipments';
import { SERVICE_NAME, type MarketplaceEnv } from '../config/env';
import { ID_PREFIX, newId } from '../events/publisher';
import { returnRefusalsTotal } from '../observability/metrics';
import { PrismaService } from '../prisma/prisma.service';
import { ENV } from '../tokens';
import type { ReturnDispatchSourceView } from './dto';
import { ReturnRepository, type LockedReturnRow, type ReturnRequestRow } from './return.repository';
import { hasBoundLines } from './return.service';
import { toReturnDispatchSourceView } from './views';

/**
 * A return request as its owner states it, for the one service that records its goods
 * (inventory-service; ADR-048 § 2, ADR-061 § 4, A-13) — and the step that ends its cancellability
 * (Codex r1 on #336, findings 1 and 2).
 *
 * ## Why inventory asks
 *
 * A return shipment names a marketplace request, its order and its buyer. Taken on trust, an
 * operator of any organization could record a shipment naming another organization's return, and
 * its buyer would read that shipment's progress as its own. So before inventory writes one, it
 * reads the request here and checks it names the caller as supplier, the buyer, the order and the
 * lines it was told. This service's database is the only authority for that.
 *
 * ## Why it reserves
 *
 * marketplace learns a shipment exists from `RETURN_SHIPMENT_DISPATCHED` — later, or never while
 * the mirror consumer is off — and until then the request reads AUTHORIZED, which the buyer may
 * cancel, freeing its quantities to be asked for again while the goods are on the road. Asking
 * inventory before a cancellation would not close it: the shipment could be written between the
 * question and the cancellation. The one place both commands meet is this request's row lock, so
 * inventory reserves the dispatch under it, and a cancellation under the same lock refuses a
 * reserved request. Whichever commits first wins; the other is refused (Q-133 (5), D-058).
 *
 * ## The lock (contract-service's `settlement-fact.ts`, ADR-061 § 4)
 *
 * - `/v1/internal/…`, a first path segment the gateway routes nowhere.
 * - `@AllowService` admits no other service (403), and {@link assertDispatchSourceCaller} also
 *   refuses every *user* token (403): the auth guard admits a verified user to any authenticated
 *   route, so `@AllowService` alone would not.
 * - The tenant is the one **signed into** the internal token (ADR-035), never a header, and it must
 *   be the request's **supplier**: the organization that receives the goods (Q-133 (1)). A token
 *   with no organization is refused (403) before any query; a request of any other supplier — its
 *   buyer included — is not found (404), so the caller learns nothing about it.
 */

/** The only caller these routes answer. */
export const DISPATCH_SOURCE_CALLER = 'inventory-service';

export function assertDispatchSourceCaller(): void {
  const context = getContext();
  if (context.authType !== 'SERVICE' || context.callerService !== DISPATCH_SOURCE_CALLER) {
    throw RastaError.forbidden(
      'This endpoint is reserved for the service that records return goods',
    );
  }
}

/** The status whose goods may be dispatched: the supplier agreed to take them back. */
const DISPATCHABLE_STATUS = 'AUTHORIZED';

function unverifiedReservation(): RastaError {
  return new RastaError(
    ERROR_CODES.INTERNAL_ERROR,
    'Return dispatch reservation could not be verified',
  );
}

/** A retry must reuse the whole reservation, including its original audit attribution. */
export function hasConsistentReservation(row: ReturnRequestRow): boolean {
  if (row.dispatchReservedAt === null) {
    return (
      row.dispatchReservationId === null &&
      row.dispatchReservedBy === null &&
      row.dispatchReservedCorrelationId === null
    );
  }
  return (
    row.dispatchReservedAt instanceof Date &&
    Number.isFinite(row.dispatchReservedAt.getTime()) &&
    !!row.dispatchReservationId &&
    row.dispatchReservedBy === DISPATCH_SOURCE_CALLER &&
    !!row.dispatchReservedCorrelationId
  );
}

@Injectable()
export class ReturnDispatchSourceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: ReturnRepository,
    @Inject(ENV) private readonly env: MarketplaceEnv,
  ) {}

  /** The request as it stands, whatever its status: inventory decides, and refuses all but AUTHORIZED. */
  async read(id: string): Promise<ReturnDispatchSourceView> {
    const supplier = this.supplier();
    const row = this.ownRequest(await this.repository.findWithLines(id), supplier, id);
    if (!hasBoundLines(row)) throw RastaError.notFound('ReturnRequest', id);
    if (!hasConsistentReservation(row)) throw unverifiedReservation();
    return this.view(row);
  }

  /**
   * Reserves the dispatch of an AUTHORIZED request of the caller's: after this, the buyer cannot
   * cancel it. Idempotent — a request already reserved answers as it stands, under the same
   * reservation id, so a retried dispatch passes again; one shipment per return is inventory's own
   * rule, and a reservation inventory has since withdrawn is refused there. Anything but
   * AUTHORIZED is refused: not yet decided, refused, withdrawn, or moved on by its shipment's event.
   */
  async reserve(id: string): Promise<ReturnDispatchSourceView> {
    const supplier = this.supplier();
    const context = getContext();

    return this.prisma.transaction(async (tx) => {
      const locked = this.ownRequest(
        await this.repository.lockRequest(tx, id, { supplierOrganizationId: supplier }),
        supplier,
        id,
      );
      if (locked.status !== DISPATCHABLE_STATUS) {
        returnRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'NOT_DISPATCHABLE' });
        throw RastaError.businessRule(
          `Return request ${id} is ${locked.status}: only an AUTHORIZED return's goods are dispatched`,
          { returnRequestId: id, status: locked.status },
        );
      }
      // The lock projects lifecycle fields only. Capture the buyer's filing before any write.
      const before = await this.repository.snapshotForDecision(tx, locked);
      if (
        !before ||
        !isDeepStrictEqual(before, { ...before, ...locked }) ||
        !hasBoundLines(before) ||
        !hasConsistentReservation(before)
      ) {
        throw unverifiedReservation();
      }
      const expected = { ...before, lines: before.lines.map((line) => ({ ...line })) };
      if (locked.dispatchReservedAt === null) {
        // Never before what it follows, as every move of the request (`ReturnService.decide`).
        const at = new Date(Math.max(Date.now(), locked.updatedAt.getTime()));
        expected.dispatchReservationId = newId(ID_PREFIX.returnDispatchReservation);
        expected.dispatchReservedAt = at;
        expected.dispatchReservedBy = DISPATCH_SOURCE_CALLER;
        expected.dispatchReservedCorrelationId = context.correlationId;
        expected.updatedAt = at;
        const reserved = await this.repository.reserveDispatch(tx, locked, {
          reservationId: expected.dispatchReservationId,
          at,
          by: expected.dispatchReservedBy,
          correlationId: context.correlationId,
        });
        if (!reserved) throw RastaError.optimisticLockFailed('ReturnRequest', id);
      }
      // A retry changes nothing. A first reservation changes only the fields above.
      const row = await this.repository.findWithLines(id, tx, expected.organizationId);
      if (!row || !isDeepStrictEqual(row, expected)) throw unverifiedReservation();
      return this.view(row);
    });
  }

  /** Resolved before any query, so a token minted with no organization is a 403 that reads nothing. */
  private supplier(): string {
    assertDispatchSourceCaller();
    assertReturnShipmentsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    return getOrganizationId();
  }

  private ownRequest<T extends Pick<LockedReturnRow, 'id' | 'supplierOrganizationId'>>(
    row: T | null,
    supplier: string,
    id: string,
  ): T {
    if (!row || row.id !== id || row.supplierOrganizationId !== supplier)
      throw RastaError.notFound('ReturnRequest', id);
    return row;
  }

  private view(row: ReturnRequestRow): ReturnDispatchSourceView {
    return toReturnDispatchSourceView(row, this.env.MARKETPLACE_RETURN_PARTIAL_DISPATCH_ALLOWED);
  }
}
