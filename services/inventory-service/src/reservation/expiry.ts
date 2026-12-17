import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  RastaError,
  createSystemContext,
  runWithContext,
  tryGetContext,
  type RequestContext,
} from '@rasta/nest-common';
import { SERVICE_NAME, type InventoryEnv } from '../config/env';
import { assertInventoryEnabled, moduleSelected } from '../config/province-profile';
import { expiryTransactionTimeoutMs } from '../config/operation-budgets';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import { inventoryReservationsExpiredTotal } from '../observability/metrics';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { databaseClock } from '../shared/clock';
import { boundLockWaits, expiryKeyHash } from '../shared/command';
import { reservationFacts, stockFacts } from '../stock/facts';
import { StockRepository, type StockItemRow } from '../stock/stock.repository';
import { ENV } from '../tokens';
import { ReservationRepository, type ReservationRow } from './reservation.repository';
import { isDue } from './reservation.state-machine';

/** Who ends a reservation that expired: this service, not a person. */
export const EXPIRY_ACTOR = SERVICE_NAME;

/** `Retry-After` on a command refused while an expiry backlog is worked off. */
const BACKLOG_RETRY_AFTER_SECONDS = 1;

/** What one batch of expiry left behind. */
export interface ExpiryBatch {
  /** The stock item as it then stands. */
  item: StockItemRow;
  /** Reservations this batch expired. */
  expired: number;
  /**
   * Due reservations remain past the batch: still ACTIVE, still counted in `reserved`, and
   * expired by a later batch — the next command's, the sweeper's or {@link ReservationExpiry.expireBatch}.
   */
  backlog: boolean;
  /**
   * What those due reservations past the batch still hold, in all — the most expiring the
   * backlog could take off `reserved`. `0` without a backlog.
   */
  backlogQuantity: number;
}

/**
 * A command whose refusal the not-yet-expired part of a backlog could reverse: `reserved` still
 * counts reservations that are due, and once they are expired "not enough available" or "on hand
 * below reserved" would no longer be true. Answered `409 CONFLICT` with `Retry-After` — never a
 * 422 that might be wrong. A refusal the backlog could not reverse — what is asked for exceeds
 * what the item would have with every due reservation expired — is the final 422 at once.
 * `CommandRunner` expires a batch of each item in its own transaction before answering, so every
 * retry finds the backlog smaller.
 */
export class ExpiryBacklog extends RastaError {
  constructor(
    readonly organizationId: string,
    readonly stockItemIds: readonly string[],
  ) {
    super(
      'CONFLICT',
      'Expired reservations of this stock are still being released; retry shortly',
      {
        internalContext: { stockItemIds },
        retryAfterSeconds: BACKLOG_RETRY_AFTER_SECONDS,
      },
    );
  }
}

/**
 * Expiry of reservations past their `expiresAt` (Q-102; ADR-056 plan step 5 asked for the choice).
 *
 * **Not derived on read.** A reservation that merely *looked* expired would still be counted in
 * `reserved_quantity`, and the balance the database keeps — the one its CHECKs guard — would
 * disagree with the one shown. An expiry is therefore a real transition with its own RELEASE
 * movement and `STOCK_RELEASED { reason: EXPIRED }`, made in one of two places, both under the
 * stock item's lock:
 *
 *   1. by **any command that locks the item**, as the first thing it does with it — so a command
 *      never refuses for stock that a due reservation still holds;
 *   2. by the **sweeper** (`ReservationSweeper`), which bounds how long a due reservation of an
 *      item nobody touches keeps its stock.
 *
 * Due means `expires_at <= at`, with `at` sampled once from clock_timestamp() AFTER all stock
 * and bounded reservation locks (including the issue/release target) are held. Commands and
 * sweeper use that same rule, including equality, and reuse that instant for rows and events.
 * Transaction-start now() is stale after a lock wait. Refused commands roll their expiry back;
 * a later batch persists it. Reads never derive an EXPIRED status.
 *
 * ## A batch, never the whole backlog
 *
 * One transaction expires at most INVENTORY_RESERVATION_EXPIRY_BATCH_SIZE reservations of an
 * item, the longest overdue first. Expiring every due one at once made the work grow with the
 * backlog: past the transaction's budget it rolled back — and every later command on the item,
 * and every sweep, repeated it and rolled back too, so the item was blocked for good. A batch
 * fits the budget whatever the backlog, and the sweeper commits one after another.
 *
 * What a command does with what is left: expiring a reservation only ever **lowers** `reserved`,
 * never on hand. A decision that holds with the leftover due reservations still counted holds
 * without them — so a receipt, an adjustment that keeps on hand above reserved, a reservation
 * that fits what is available, a release and an issue all **proceed**. Only a refusal could be
 * wrong, and only one the backlog could reverse: "not enough available" or "on hand below
 * reserved" that would no longer hold with every due reservation expired
 * ({@link ExpiryBatch.backlogQuantity} given back) is {@link ExpiryBacklog}, a retryable 409.
 * One that would still hold — a line beyond on hand, an adjustment below zero, or below what
 * live reservations hold — is the final 422 at once, backlog or not.
 *
 * ## The service acts, under its own context
 *
 * Each expiry's event is built under a system context of this service — the tenant, correlation
 * and trace of the transaction it runs in, but not the person whose command happened to lock the
 * item: the envelope's actor is `SERVICE inventory-service`, as the payload's `releasedBy: null`
 * and the movement's `createdBy` say, on the command path and the sweeper's alike.
 */
@Injectable()
export class ReservationExpiry {
  private readonly logger = new Logger(ReservationExpiry.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly reservations: ReservationRepository,
    private readonly stock: StockRepository,
    private readonly publisher: EventPublisher,
    @Inject(ENV) private readonly env: InventoryEnv,
  ) {}

  get enabled(): boolean {
    return moduleSelected(this.env.RASTA_PROVINCE_PROFILE, 'inventory');
  }

  /** Called after stock locking, BEFORE the single decision instant is sampled. */
  async lockCandidates(tx: ExtendedPrismaClient, item: StockItemRow): Promise<ReservationRow[]> {
    assertInventoryEnabled(this.env.RASTA_PROVINCE_PROFILE);
    return this.reservations.lockExpirable(
      tx,
      item.organizationId,
      item.id,
      this.env.INVENTORY_RESERVATION_EXPIRY_BATCH_SIZE + 1,
    );
  }

  /**
   * Expires one batch of the due reservations of a stock item **the caller has locked**, and
   * reports the item as it then stands, whether a backlog remains and what it holds.
   */
  async expireDue(
    tx: ExtendedPrismaClient,
    item: StockItemRow,
    at: Date,
    correlationId: string,
    path: 'command' | 'sweeper',
    candidates: readonly ReservationRow[],
  ): Promise<ExpiryBatch> {
    assertInventoryEnabled(this.env.RASTA_PROVINCE_PROFILE);
    assertExpiryCandidates(item, candidates);
    const size = this.env.INVENTORY_RESERVATION_EXPIRY_BATCH_SIZE;
    // Candidates were locked before at; no reservation lock may wait after the clock sample.
    const due = candidates.filter((reservation) => isDue(reservation, at));
    // Verify the whole bounded batch before the first balance change or outbox write.
    const verified: ReservationRow[] = [];
    for (const reservation of due.slice(0, size)) {
      const { id, organizationId, version } = reservation;
      const ended = await this.reservations.end(
        tx,
        { id, organizationId, version },
        'EXPIRED',
        EXPIRY_ACTOR,
        new Date(at),
      );
      if (ended === null) continue;
      const expected: ReservationRow = {
        ...reservation,
        status: 'EXPIRED',
        version: version + 1,
        endedBy: EXPIRY_ACTOR,
        endedAt: at,
        updatedAt: at,
      };
      if (!isDeepStrictEqual(ended, expected)) {
        throw RastaError.internal('Reservation transition could not be verified');
      }
      verified.push(expected);
    }

    const context = expiryContext(item.organizationId, correlationId);
    let current = item;
    for (const ended of verified) {
      current = await this.stock.move(
        tx,
        current,
        { onHand: 0, reserved: -ended.quantity },
        EXPIRY_ACTOR,
        at,
      );
      const movement = await this.stock.insertMovement(tx, {
        id: newId(ID_PREFIX.movement),
        item: current,
        type: 'RELEASE',
        onHandDelta: 0,
        reservedDelta: -ended.quantity,
        reservationId: ended.id,
        sourceReference: null,
        commandKeyHash: expiryKeyHash(ended.id),
        correlationId,
        actor: EXPIRY_ACTOR,
        at,
      });
      const facts = { ...stockFacts(current, movement.id), ...reservationFacts(ended) };
      await runWithContext(context, () =>
        this.publisher.enqueue(tx, {
          eventName: 'STOCK_RELEASED',
          aggregateId: current.id,
          organizationId: current.organizationId,
          occurredAt: at,
          payload: { ...facts, reason: 'EXPIRED', releasedBy: null, releasedAt: at.toISOString() },
        }),
      );
      inventoryReservationsExpiredTotal.inc({ service: SERVICE_NAME, path });
    }
    const backlog = due.length > size;
    // Asked only when a backlog remains: what it holds is then what decides a refusal.
    const backlogQuantity = backlog
      ? await this.reservations.dueQuantity(tx, item.organizationId, item.id, at)
      : 0;
    return { item: current, expired: verified.length, backlog, backlogQuantity };
  }

  /**
   * One batch of a stock item's due reservations in a short transaction of its own, under this
   * service's context, committed whatever comes after it — the sweeper's step, and the progress
   * a command refused for a backlog leaves behind. `null` when another transaction holds the
   * item: it expires them itself, so there is nothing to wait for (`SKIP LOCKED`).
   */
  async expireBatch(
    organizationId: string,
    stockItemId: string,
    correlationId: string,
    path: 'command' | 'sweeper',
  ): Promise<ExpiryBatch | null> {
    assertInventoryEnabled(this.env.RASTA_PROVINCE_PROFILE);
    const lockTimeoutMs = this.env.INVENTORY_LOCK_TIMEOUT_MS;
    return runWithContext(expiryContext(organizationId, correlationId), () =>
      this.prisma.transaction(
        async (tx) => {
          await boundLockWaits(tx, lockTimeoutMs);
          const item = await this.stock.lock(tx, organizationId, stockItemId, {
            skipLocked: true,
          });
          if (!item) return null;
          if (item.organizationId !== organizationId || item.id !== stockItemId) {
            throw RastaError.notFound('StockItem', stockItemId);
          }
          const candidates = await this.lockCandidates(tx, item);
          const at = await databaseClock(tx);
          return this.expireDue(tx, item, at, correlationId, path, candidates);
        },
        { timeoutMs: expiryTransactionTimeoutMs(lockTimeoutMs), maxWaitMs: lockTimeoutMs },
      ),
    );
  }

  /**
   * After {@link ExpiryBacklog} rolled a command back: one committed batch per item, so the
   * retry finds less due. Never throws — the 409 is the answer whatever happens here, and the
   * sweeper takes over what this could not do.
   */
  async workOff(backlog: ExpiryBacklog, correlationId: string): Promise<void> {
    for (const stockItemId of backlog.stockItemIds) {
      try {
        await this.expireBatch(backlog.organizationId, stockItemId, correlationId, 'command');
      } catch (error) {
        this.logger.warn(
          `Could not expire a batch of a stock item's due reservations (${
            error instanceof RastaError ? error.code : 'INTERNAL'
          }); the sweeper retries`,
        );
      }
    }
  }
}

/** Check the entire locked set, including the backlog probe, before the first transition. */
function assertExpiryCandidates(item: StockItemRow, candidates: readonly ReservationRow[]): void {
  const seen = new Set<string>();
  for (const row of candidates) {
    if (
      row.organizationId !== item.organizationId ||
      row.holderOrganizationId !== item.organizationId ||
      row.stockItemId !== item.id ||
      row.warehouseId !== item.warehouseId ||
      seen.has(row.id)
    ) {
      throw RastaError.notFound('StockReservation');
    }
    seen.add(row.id);
  }
}

/**
 * The context an expiry runs and is recorded under: this service, for the tenant of the item —
 * keeping the correlation, the request and the trace of whatever triggered it, and none of its
 * caller's identity.
 */
function expiryContext(organizationId: string, correlationId: string): RequestContext {
  const current = tryGetContext();
  return createSystemContext({
    correlationId,
    organizationId,
    callerService: SERVICE_NAME,
    ...(current?.requestId === undefined ? {} : { requestId: current.requestId }),
    ...(current?.traceId === undefined ? {} : { traceId: current.traceId }),
    ...(current?.spanId === undefined ? {} : { spanId: current.spanId }),
  });
}
