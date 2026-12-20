import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { prefixedIdSchema } from '@rasta/contracts';
import { RastaError, currentActor, getContext } from '@rasta/nest-common';
import type { DemandAggregation, DemandRequest } from '../generated/prisma';
import { ProcurementAccess, assertOwnedBy, type Acting } from '../access/access';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import { DatabaseClock } from '../shared/clock';
import type { ClaimFence } from '../shared/idempotency';
import { ruleRefusal } from '../shared/refusal';
import { ENV } from '../tokens';
import { SERVICE_NAME, type ProcurementEnv } from '../config/env';
import { aggregationCancelledTotal, demandCommandsTotal } from '../observability/metrics';
import { AggregationSettingService } from '../setting/setting.service';
import { DemandRepository, type PageFilter } from './demand.repository';
import {
  closingInstant,
  extendedClosingInstant,
  INITIAL_AGGREGATION_STATE,
  INITIAL_DEMAND_STATE,
  type WindowOutcome,
} from './demand.state-machine';
import { countWindowEnded, WindowEnd } from './window-end';
import {
  MAX_QUANTITY,
  aggregationViewSchema,
  demandViewSchema,
  type AggregationView,
  type CancelAggregationDto,
  type CursorPage,
  type DemandView,
  type ListAggregationsQuery,
  type ListDemandsQuery,
  type SubmitDemandDto,
  type WithdrawDemandDto,
} from './dto';
import { toAggregationView, toDemandView } from './views';

/** How many times a submission looks for or opens a window that another request keeps replacing. */
const WINDOW_ATTEMPTS = 3;
const INITIAL_WINDOW_VERSION = 1;
const SUBMISSION_VERSION = 1;
const submissionResponse = demandViewSchema.extend({
  id: prefixedIdSchema(ID_PREFIX.demandRequest),
});

/** Opening or extending a window determines the entire row the submission can join. */
function submissionWindow(
  window: DemandAggregation,
  acting: Acting,
  productId: string,
  expected?: DemandAggregation,
): DemandAggregation {
  if (
    (expected !== undefined && !isDeepStrictEqual(window, expected)) ||
    window.organizationId !== acting.organizationId ||
    window.productId !== productId ||
    window.status !== INITIAL_AGGREGATION_STATE ||
    !(window.openedAt.getTime() < window.closesAt.getTime()) ||
    !window.id
  ) {
    throw RastaError.internal('Inconsistent demand aggregation window');
  }
  return expected ?? window;
}

/** After handling a due window, a clock regression or stale reread must abort the transaction. */
function assertWindowContains(window: DemandAggregation, now: Date): void {
  const at = now.getTime();
  if (window.openedAt.getTime() <= at && at < window.closesAt.getTime()) return;
  throw RastaError.internal('Inconsistent demand aggregation window');
}

/** Cancellation preserves the entire window, including the settings it opened with. */
function sameFrozenWindow(ready: DemandAggregation, after: DemandAggregation): boolean {
  return (
    after.windowHours === ready.windowHours &&
    after.minQuantity === ready.minQuantity &&
    after.shortfallPolicy === ready.shortfallPolicy &&
    after.settingVersion === ready.settingVersion &&
    after.openedAt.getTime() === ready.openedAt.getTime() &&
    after.closesAt.getTime() === ready.closesAt.getTime() &&
    after.closedAt?.getTime() === ready.closedAt?.getTime() &&
    after.extensionCount === ready.extensionCount
  );
}

/** Fresh and replayed cancellation receipts require the same recorded decision. */
function matchesCancellation(
  row: DemandAggregation,
  dto: CancelAggregationDto,
  userId: string,
): boolean {
  return (
    row.status === 'CANCELLED' &&
    row.openedAt instanceof Date &&
    row.closesAt instanceof Date &&
    row.closedAt instanceof Date &&
    row.cancelledAt instanceof Date &&
    row.openedAt < row.closesAt &&
    row.closesAt <= row.closedAt &&
    row.closedAt <= row.cancelledAt &&
    row.rfqId === null &&
    row.cancelledBy === userId &&
    row.cancelReason === dto.reason &&
    row.version === dto.expectedVersion + 1
  );
}

function inconsistentReplay(): RastaError {
  return RastaError.internal('Demand response is inconsistent');
}

/** Match the entire retained JSON, including nested fields, and return only the rebuilt view. */
function verifiedReplay<T>(stored: unknown, expected: T): T {
  if (!isDeepStrictEqual(stored, expected)) throw inconsistentReplay();
  return expected;
}

/** The lookahead controls nextCursor, so validate the entire result before projecting any row. */
function buyerPage<Row extends DemandRequest | DemandAggregation, View>(
  rows: readonly Row[],
  acting: Acting,
  resource: 'DemandRequest' | 'DemandAggregation',
  filter: PageFilter<string>,
  view: (row: Row) => View,
): CursorPage<View> {
  if (rows.length > filter.limit + 1) throw RastaError.internal('Demand page is inconsistent');
  let upperBound = filter.cursor;
  for (const row of rows) {
    assertOwnedBy(row, acting, resource);
    if (
      !row.id?.trim() ||
      (upperBound !== undefined && row.id >= upperBound) ||
      (filter.status !== undefined && row.status !== filter.status) ||
      (filter.aggregationId !== undefined &&
        (!('aggregationId' in row) ||
          row.aggregationId !== filter.aggregationId ||
          row.status === 'WITHDRAWN' ||
          row.withdrawnAt !== null ||
          row.withdrawReason !== null ||
          row.withdrawnBy !== null))
    ) {
      throw RastaError.internal('Demand page is inconsistent');
    }
    upperBound = row.id;
  }

  const shown = rows.slice(0, filter.limit);
  return {
    items: shown.map(view),
    nextCursor: rows.length > filter.limit ? (shown.at(-1)?.id ?? null) : null,
  };
}

/**
 * Demands and the windows they join (ADR-070 § 2, COM-007 PR 1).
 *
 * ## Joining and the end of a window do not race
 *
 * A submission locks the OPEN window of (organization, product) — or opens one, the partial unique
 * index deciding between two first demands — and only then reads the database clock
 * (`DatabaseClock`). The window is half-open, `[openedAt, closesAt)`: a demand at or after
 * `closesAt` never joins it, whatever its status still says. That same transaction ends the window
 * (`WindowEnd`, the transition the sweeper makes too) and the demand joins the window that follows
 * — the same one, moved on, under EXTEND; a new one otherwise. Correctness never waits for a sweep.
 *
 * Every change is a compare-and-set in one transaction with its event (A-08), and so with its
 * audit record; the idempotency claim's fence is the transaction's first and last statement.
 */
@Injectable()
export class DemandService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: DemandRepository,
    private readonly access: ProcurementAccess,
    private readonly publisher: EventPublisher,
    private readonly clock: DatabaseClock,
    private readonly windowEnd: WindowEnd,
    private readonly settings: AggregationSettingService,
    @Inject(ENV) private readonly env: ProcurementEnv,
  ) {}

  async submit(dto: SubmitDemandDto, fence: ClaimFence<DemandView>): Promise<DemandView> {
    const acting = this.access.assertBuyer();
    const actor = currentActor({ requirePlatformUserId: true });
    const correlationId = getContext().correlationId;

    const done: { ended?: WindowOutcome; refused?: RastaError; opened: boolean } = {
      opened: false,
    };
    const view = await this.prisma.transaction(async (tx) => {
      await fence.hold(tx);

      let { window, opened } = await this.lockOrOpenWindow(tx, acting, dto.productId);
      const now = await this.clock.now(tx);

      if (now.getTime() >= window.closesAt.getTime()) {
        // The window ended before this demand: end it here, then join what follows it.
        // Keep the locked values independent of both the transition and its reread.
        const ending = structuredClone(window);
        const { outcome } = await this.windowEnd.end(tx, ending, new Date(now));
        done.ended = outcome;
        if (outcome.to === 'OPEN') {
          // One write advances the version once, even when several intervals elapsed.
          const expected = {
            ...window,
            closesAt: extendedClosingInstant(window.closesAt, window.windowHours, outcome.windows),
            extensionCount: window.extensionCount + outcome.windows,
            updatedAt: now,
            version: window.version + 1,
          };
          const extended = await this.repository.aggregationAfter(tx, ending);
          window = submissionWindow(extended, acting, dto.productId, expected);
        } else {
          window = await this.openWindowAt(tx, acting, dto.productId, now);
          opened = true;
        }
      }

      // Check the final locked row before even the capacity refusal that can commit an extension.
      assertWindowContains(window, now);

      // The window's total becomes the quantity of an RFQ and a purchase order: it stays within
      // what they can state (ADR-070 § 2). Refused here, under the lock, so nothing is written —
      // a window this transaction ended stays as it was too.
      if (window.totalQuantity + BigInt(dto.quantity) > BigInt(MAX_QUANTITY)) {
        throw ruleRefusal(
          'This demand would take the window past the largest quantity an order can state',
          'submission',
          ['AGGREGATION_QUANTITY_LIMIT_EXCEEDED'],
          { aggregationId: window.id },
        );
      }
      // A technical limit (Q-119 note of 2026-10-17): no window holds more than one close can
      // digest (`DEFAULT_MAX_LIVE_DEMANDS`, from a measured digest time). Every transaction of the
      // close is bounded anyway — the end and each sweeper step move and digest one batch — so
      // this bounds how long a window's end takes. `demandCount` counts the live demands (the
      // totals check holds it), read under the same lock.
      if (window.demandCount >= this.env.PROCUREMENT_WINDOW_MAX_LIVE_DEMANDS) {
        const refusal = ruleRefusal(
          'The window this demand would join holds as many demands as it can take',
          'submission',
          ['AGGREGATION_DEMAND_LIMIT_REACHED'],
          { aggregationId: window.id },
        );
        // Unlike a quantity that does not fit, this refuses every demand: an end this transaction
        // made (EXTEND, the one end that keeps the full window) is committed without the demand —
        // it was due at closesAt whatever arrived, as the sweeper would have made it — and the
        // window, open again, lets a demand be withdrawn to make room.
        if (!done.ended) throw refusal;
        done.refused = refusal;
        return null;
      }

      const submission = {
        id: newId(ID_PREFIX.demandRequest),
        organizationId: acting.organizationId,
        aggregationId: window.id,
        productId: dto.productId,
        quantity: dto.quantity,
        note: dto.note ?? null,
        submittedAt: now,
        submittedBy: actor.userId,
        submittedCorrelationId: correlationId,
      };
      // Bind the entire initial row to this command before joining or retaining a private receipt.
      const demand: DemandRequest = {
        ...submission,
        status: INITIAL_DEMAND_STATE,
        version: SUBMISSION_VERSION,
        createdAt: now,
        updatedAt: now,
        closedAt: null,
        withdrawnAt: null,
        withdrawnBy: null,
        withdrawReason: null,
      };
      const inserted = await this.repository.insertDemand(tx, {
        ...submission,
        submittedAt: new Date(now),
      });
      if (!isDeepStrictEqual(inserted, demand)) {
        throw RastaError.internal('Inconsistent demand submission');
      }
      await this.repository.join(tx, window, dto.quantity, now);

      await this.publisher.enqueue(tx, {
        eventName: 'DEMAND_SUBMITTED',
        aggregateId: demand.id,
        organizationId: acting.organizationId,
        occurredAt: now,
        payload: {
          demandId: demand.id,
          aggregationId: window.id,
          organizationId: acting.organizationId,
          productId: dto.productId,
          quantity: dto.quantity,
          aggregationOpened: opened,
          closesAt: window.closesAt.toISOString(),
          submittedBy: actor.userId,
          submittedAt: now.toISOString(),
        },
      });

      done.opened = opened;
      return fence.complete(tx, toDemandView(demand), demand.id);
    });

    // Counted once committed: a rolled-back command changed nothing.
    if (done.ended) countWindowEnded(done.ended, 'demand');
    // Refused after its window's end committed: the claim is released like any refusal's.
    if (view === null) throw done.refused;
    demandCommandsTotal.inc({
      service: SERVICE_NAME,
      command: 'submit',
      outcome: done.ended ? 'after_end' : done.opened ? 'opened' : 'joined',
    });
    return view;
  }

  async withdraw(
    id: string,
    dto: WithdrawDemandDto,
    fence: ClaimFence<DemandView>,
  ): Promise<DemandView> {
    const acting = this.access.assertBuyer();
    const actor = currentActor({ requirePlatformUserId: true });

    const view = await this.prisma.transaction(async (tx) => {
      await fence.hold(tx);

      const found = await this.repository.findDemand(id, tx);
      if (!found || found.id !== id) throw RastaError.notFound('DemandRequest', id);
      assertOwnedBy(found, acting, 'DemandRequest');

      // The window first, then the demand: the one lock order of this service.
      const window = await this.repository.lockWindow(
        tx,
        acting.organizationId,
        found.aggregationId,
      );
      // Bind both locks to the original lookup, even if a different pair agrees internally.
      // A mismatch must reveal neither the other row nor its lifecycle state.
      if (
        !window ||
        window.organizationId !== acting.organizationId ||
        window.id !== found.aggregationId ||
        window.productId !== found.productId
      ) {
        throw RastaError.notFound('DemandRequest', id);
      }
      const demand = await this.repository.lockDemand(tx, acting.organizationId, id);
      if (
        !demand ||
        demand.organizationId !== acting.organizationId ||
        demand.id !== id ||
        demand.aggregationId !== found.aggregationId ||
        demand.productId !== found.productId
      ) {
        throw RastaError.notFound('DemandRequest', id);
      }

      if (demand.status !== 'SUBMITTED') {
        throw ruleRefusal('Only a submitted demand is withdrawn', 'withdrawal', [
          'DEMAND_NOT_SUBMITTED',
        ]);
      }
      if (demand.version !== dto.expectedVersion) {
        throw RastaError.optimisticLockFailed('DemandRequest', id);
      }

      const now = await this.clock.now(tx);
      if (window.status !== 'OPEN' || now.getTime() >= window.closesAt.getTime()) {
        throw ruleRefusal(
          'The window this demand joined has ended: its demands are final',
          'withdrawal',
          ['AGGREGATION_WINDOW_ENDED'],
          { demandId: id, aggregationId: window.id },
        );
      }

      assertWindowContains(window, now);

      // Only the withdrawal fields may change. Bind the entire reread to the locked row
      // before releasing quantity, publishing the event or retaining a private response.
      const expected: DemandRequest = {
        ...demand,
        status: 'WITHDRAWN',
        withdrawnBy: actor.userId,
        withdrawnAt: now,
        withdrawReason: dto.reason,
        updatedAt: now,
        version: demand.version + 1,
      };
      const withdrawn = await this.repository.withdraw(tx, demand, {
        by: actor.userId,
        reason: dto.reason,
        at: now,
      });
      if (!isDeepStrictEqual(withdrawn, expected)) {
        throw RastaError.internal('Inconsistent demand withdrawal');
      }
      await this.repository.leave(tx, window, demand.quantity, now);

      await this.publisher.enqueue(tx, {
        eventName: 'DEMAND_WITHDRAWN',
        aggregateId: demand.id,
        organizationId: acting.organizationId,
        occurredAt: now,
        payload: {
          demandId: demand.id,
          aggregationId: window.id,
          organizationId: acting.organizationId,
          productId: demand.productId,
          quantity: demand.quantity,
          withdrawnBy: actor.userId,
          withdrawnAt: now.toISOString(),
        },
      });

      return fence.complete(tx, toDemandView(expected));
    });
    demandCommandsTotal.inc({ service: SERVICE_NAME, command: 'withdraw', outcome: 'withdrawn' });
    return view;
  }

  /**
   * READY → CANCELLED with a reason, by a role of the RFQ issuer (ADR-070 § 2; Q-119 (4): the one
   * way out for the requesters of a window that ended). Its demands stay as they are: the window
   * ended READY with them, and they are final with it. The reason stays here; the event carries
   * the demands by count and digest and who cancelled.
   */
  async cancelAggregation(
    id: string,
    dto: CancelAggregationDto,
    fence: ClaimFence<AggregationView>,
  ): Promise<AggregationView> {
    const acting = this.access.assertRfqIssuer();
    const actor = currentActor({ requirePlatformUserId: true });

    const view = await this.prisma.transaction(async (tx) => {
      await fence.hold(tx);

      const window = await this.repository.lockWindow(tx, acting.organizationId, id);
      if (!window || window.id !== id) throw RastaError.notFound('DemandAggregation', id);
      assertOwnedBy(window, acting, 'DemandAggregation');

      // The version the caller read first (plan PR 6): a READY aggregation an RFQ issue moved
      // meanwhile is a stale view — 409, whichever of the two commands won the lock — and only a
      // caller that read the current version is told the lifecycle's rule (422).
      if (window.version !== dto.expectedVersion) {
        throw RastaError.optimisticLockFailed('DemandAggregation', id);
      }
      if (window.status !== 'READY') {
        throw ruleRefusal('Only a READY aggregation is cancelled', 'cancellation', [
          'AGGREGATION_NOT_READY',
        ]);
      }
      // The window's end is still being carried on: its digest, and so its DEMAND_AGGREGATED, are
      // not out yet, and nothing moves a window on before its end's event (WindowEnd). The next
      // sweeper steps finish it, a batch a transaction.
      const digest = window.demandIdsSha256;
      if (digest === null) {
        throw new RastaError(
          'CONFLICT',
          'The end of this aggregation is still being recorded; retry',
          { retryAfterSeconds: 1 },
        );
      }

      const now = await this.clock.now(tx);
      await this.repository.cancelWindow(tx, window, {
        by: actor.userId,
        reason: dto.reason,
        at: now,
      });
      // The event and the receipt must describe the same transition or the transaction aborts.
      const after = await this.repository.aggregationAfter(tx, window);
      if (
        after.id !== id ||
        after.organizationId !== acting.organizationId ||
        after.productId !== window.productId ||
        after.totalQuantity !== window.totalQuantity ||
        after.demandCount !== window.demandCount ||
        after.demandIdsSha256 !== digest ||
        !matchesCancellation(after, dto, actor.userId) ||
        !sameFrozenWindow(window, after) ||
        after.cancelledAt?.getTime() !== now.getTime()
      ) {
        throw RastaError.internal('Inconsistent aggregation cancellation');
      }
      const result = toAggregationView(after, this.env.RASTA_PROVINCE_PROFILE);
      await this.publisher.enqueue(tx, {
        eventName: 'AGGREGATION_CANCELLED',
        aggregateId: window.id,
        organizationId: window.organizationId,
        occurredAt: now,
        payload: {
          aggregationId: window.id,
          organizationId: window.organizationId,
          productId: window.productId,
          totalQuantity: Number(window.totalQuantity),
          demandCount: window.demandCount,
          demandIdsSha256: digest,
          cancelledBy: actor.userId,
          cancelledAt: now.toISOString(),
        },
      });

      return fence.complete(tx, result);
    });
    aggregationCancelledTotal.inc({ service: SERVICE_NAME });
    return view;
  }

  /**
   * Cancellation requires the issuer's role and ownership before key lookup.
   * Leave status and version to fresh commands so a retry can see its own completed operation.
   */
  async assertIssuerAggregationVisible(id: string): Promise<void> {
    await this.issuerAggregation(id);
  }

  private async issuerAggregation(id: string): Promise<DemandAggregation> {
    const acting = this.access.assertRfqIssuer();
    const aggregation = await this.repository.findAggregation(id);
    if (!aggregation || aggregation.id !== id) throw RastaError.notFound('DemandAggregation', id);
    assertOwnedBy(aggregation, acting, 'DemandAggregation');
    return aggregation;
  }

  private async buyerDemand(id: string): Promise<DemandRequest> {
    const acting = this.access.assertBuyer();
    const demand = await this.repository.findDemand(id);
    if (!demand || demand.id !== id) throw RastaError.notFound('DemandRequest', id);
    assertOwnedBy(demand, acting, 'DemandRequest');
    return demand;
  }

  async getDemand(id: string): Promise<DemandView> {
    return toDemandView(await this.buyerDemand(id));
  }

  /** Identical submissions can join different windows. Only the claim identifies this one. */
  async replaySubmission(
    dto: SubmitDemandDto,
    stored: unknown,
    targetId: string | undefined,
  ): Promise<DemandView> {
    const parsed = submissionResponse.safeParse(stored);
    if (!parsed.success || !targetId || parsed.data.id !== targetId) throw inconsistentReplay();
    const row = await this.buyerDemand(targetId);
    if (
      row.submittedBy !== currentActor({ requirePlatformUserId: true }).userId ||
      row.productId !== dto.productId ||
      row.quantity !== dto.quantity ||
      row.note !== (dto.note ?? null)
    )
      throw inconsistentReplay();
    return verifiedReplay(stored, {
      ...toDemandView(row),
      status: INITIAL_DEMAND_STATE,
      version: SUBMISSION_VERSION,
      withdrawnAt: null,
      withdrawReason: null,
    });
  }

  async replayWithdrawal(id: string, dto: WithdrawDemandDto, stored: unknown): Promise<DemandView> {
    const row = await this.buyerDemand(id);
    if (
      row.status !== 'WITHDRAWN' ||
      !row.withdrawnAt ||
      row.withdrawnBy !== currentActor({ requirePlatformUserId: true }).userId ||
      row.withdrawReason !== dto.reason ||
      row.version !== dto.expectedVersion + 1 ||
      !demandViewSchema.safeParse(stored).success
    )
      throw inconsistentReplay();
    return verifiedReplay(stored, toDemandView(row));
  }

  async replayCancellation(
    id: string,
    dto: CancelAggregationDto,
    stored: unknown,
  ): Promise<AggregationView> {
    const row = await this.issuerAggregation(id);
    if (
      !matchesCancellation(row, dto, currentActor({ requirePlatformUserId: true }).userId) ||
      !aggregationViewSchema.safeParse(stored).success
    )
      throw inconsistentReplay();
    return verifiedReplay(stored, toAggregationView(row, this.env.RASTA_PROVINCE_PROFILE));
  }

  async listDemands(query: ListDemandsQuery): Promise<CursorPage<DemandView>> {
    const acting = this.access.assertBuyer();
    const filter = {
      ...(query.aggregationId !== undefined ? { aggregationId: query.aggregationId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      limit: query.limit,
    };
    const rows = await this.repository.listDemands(filter);
    return buyerPage(rows, acting, 'DemandRequest', filter, toDemandView);
  }

  async getAggregation(id: string): Promise<AggregationView> {
    const acting = this.access.assertBuyer();
    const aggregation = await this.repository.findAggregation(id);
    if (!aggregation || aggregation.id !== id) throw RastaError.notFound('DemandAggregation', id);
    assertOwnedBy(aggregation, acting, 'DemandAggregation');
    return toAggregationView(aggregation, this.env.RASTA_PROVINCE_PROFILE);
  }

  async listAggregations(query: ListAggregationsQuery): Promise<CursorPage<AggregationView>> {
    const acting = this.access.assertBuyer();
    const filter = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      limit: query.limit,
    };
    const rows = await this.repository.listAggregations(filter);
    return buyerPage(rows, acting, 'DemandAggregation', filter, (row) =>
      toAggregationView(row, this.env.RASTA_PROVINCE_PROFILE),
    );
  }

  /**
   * Whether the caller may still see this demand: the check a stored response must pass before it
   * is replayed (the same rule a fresh request applies now).
   */
  async assertDemandVisible(id: string): Promise<void> {
    await this.getDemand(id);
  }

  /**
   * The OPEN window of (organization, product), locked; or a new one this transaction opened. A
   * window another request opens or ends in between sends this one round again — a bounded number
   * of times, then the retryable 409.
   */
  private async lockOrOpenWindow(
    tx: ExtendedPrismaClient,
    acting: Acting,
    productId: string,
  ): Promise<{ window: DemandAggregation; opened: boolean }> {
    for (let attempt = 0; attempt < WINDOW_ATTEMPTS; attempt += 1) {
      const open = await this.repository.lockOpenWindow(tx, acting.organizationId, productId);
      if (open) return { window: submissionWindow(open, acting, productId), opened: false };
      const openedAt = await this.clock.now(tx);
      const window = await this.tryOpenWindow(tx, acting, productId, openedAt);
      if (window) return { window, opened: true };
    }
    throw new RastaError('CONFLICT', 'The window for this product changed meanwhile; retry', {
      retryAfterSeconds: 1,
    });
  }

  /** A window opened at `at` by this transaction, which already holds the one it replaces. */
  private async openWindowAt(
    tx: ExtendedPrismaClient,
    acting: Acting,
    productId: string,
    at: Date,
  ): Promise<DemandAggregation> {
    const window = await this.tryOpenWindow(tx, acting, productId, at);
    if (!window) {
      throw new RastaError('CONFLICT', 'The window for this product changed meanwhile; retry', {
        retryAfterSeconds: 1,
      });
    }
    return window;
  }

  private async tryOpenWindow(
    tx: ExtendedPrismaClient,
    acting: Acting,
    productId: string,
    openedAt: Date,
  ): Promise<DemandAggregation | null> {
    const id = newId(ID_PREFIX.aggregation);
    // The organization's setting in force, read in this transaction, or the environment defaults
    // (plan PR 3): the window keeps it whatever is recorded later.
    const snapshot = await this.settings.snapshotFor(tx, acting.organizationId);
    // Nothing else can have joined or swept our uncommitted insert. Keep the expected row
    // independent of the mutable dates and snapshot passed to the repository.
    const closesAt = closingInstant(openedAt, snapshot.windowHours);
    const expected: DemandAggregation = {
      id,
      organizationId: acting.organizationId,
      productId,
      status: INITIAL_AGGREGATION_STATE,
      ...snapshot,
      openedAt,
      closesAt,
      version: INITIAL_WINDOW_VERSION,
      createdAt: openedAt,
      updatedAt: openedAt,
      totalQuantity: 0n,
      demandCount: 0,
      extensionCount: 0,
      closedAt: null,
      rfqId: null,
      cancelledAt: null,
      cancelledBy: null,
      cancelReason: null,
      demandsToFollow: 0,
      demandIdsSha256: null,
      endDigestState: null,
      endDigestCursor: null,
      endDigestCounted: 0,
      sweepLeaseUntil: null,
      sweepFence: null,
      sweepAttempts: 0,
      sweepNextAttemptAt: null,
    };
    const inserted = await this.repository.openWindow(tx, {
      id,
      organizationId: acting.organizationId,
      productId,
      openedAt: new Date(openedAt),
      closesAt: new Date(closesAt),
      snapshot: { ...snapshot },
    });
    if (!inserted) return null;
    const window = await this.repository.lockWindow(tx, acting.organizationId, id);
    if (!window) throw RastaError.internal('Missing demand aggregation window');
    return submissionWindow(window, acting, productId, expected);
  }
}
