import { Injectable } from '@nestjs/common';
import { ERROR_CODES } from '@rasta/contracts';
import { RastaError, getContext, getOrganizationId, runUnscoped } from '@rasta/nest-common';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import type { OrderParties } from '../access/access';
import { partyWhere, readOrderParties } from '../access/party-lookup';
import { newId, ID_PREFIX } from '../events/publisher';
import { type OrderStatus, type OrderStatusHistory, Prisma } from '../generated/prisma';

/**
 * What every path that builds an order view selects (`toView`): its lines,
 * whether it was reviewed, and the dispute it holds now — the one an
 * operator's decision names (D-083). One constant, so no path can forget part
 * of it.
 */
export const ORDER_VIEW_INCLUDE = {
  lines: true,
  review: { select: { id: true } },
  // The one OPEN dispute (`uq_dispute_one_open_per_order`), by status, not by time.
  disputes: {
    where: { status: 'OPEN' },
    select: { id: true },
    take: 1,
  },
} as const satisfies Prisma.OrderInclude;

// Party reads verify the owning order and buyer even when viewed by the supplier.
const PARTY_READ_INCLUDE = {
  ...ORDER_VIEW_INCLUDE,
  review: {
    select: { id: true, orderId: true, organizationId: true, supplierOrganizationId: true },
  },
  disputes: {
    ...ORDER_VIEW_INCLUDE.disputes,
    select: { id: true, orderId: true, organizationId: true, status: true },
  },
} as const satisfies Prisma.OrderInclude;

export type PartyOrderRow = Prisma.OrderGetPayload<{ include: typeof PARTY_READ_INCLUDE }>;

const DETAIL_INCLUDE = {
  ...PARTY_READ_INCLUDE,
  fulfillments: {
    select: {
      organizationId: true,
      orderId: true,
      fulfilledByOrganizationId: true,
      fulfilledAt: true,
      trackingReference: true,
    },
    // Whole-order fulfilment. A second row makes the reference ambiguous.
    take: 2,
  },
} as const satisfies Prisma.OrderInclude;

type OrderDetailRow = Prisma.OrderGetPayload<{ include: typeof DETAIL_INCLUDE }>;

const REVIEW_REPLAY_SELECT = {
  ...PARTY_READ_INCLUDE.review.select,
  rating: true,
  qualityRating: true,
  comment: true,
  submittedBy: true,
} as const satisfies Prisma.ReviewSelect;

export type ReviewSnapshot = Prisma.ReviewGetPayload<{ select: typeof REVIEW_REPLAY_SELECT }>;
export type ReplayOrderRow = Prisma.OrderGetPayload<{ include: typeof ORDER_VIEW_INCLUDE }>;

/**
 * Data access for orders and offers.
 *
 * Two things here are load-bearing rather than plumbing.
 *
 * **`lockOffers` takes row locks in a deterministic order.** Two buyers
 * ordering the same two offers at the same time would otherwise be able to
 * deadlock each other; sorting the ids first means every transaction takes
 * them in the same sequence, which makes a deadlock structurally impossible —
 * the same reason economic-service locks wallets by ascending id (ADR-031).
 *
 * **A supplier's reads cross the tenant guard with a written reason.** An
 * `Order` is scoped to the buyer (ADR-037 § 8), so the seller — who is
 * legitimately a party to it — cannot see it through the automatic scope. Each
 * crossing is narrow, states its reason, and lands in `access.ts` where the
 * check is explicit.
 */
@Injectable()
export class OrderRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Locks the named offers `FOR UPDATE`, in a fixed order.
   *
   * Raw SQL because Prisma has no expression for `FOR UPDATE`, and the whole
   * correctness of concurrent ordering rests on it: without the lock, two
   * requests both read `availableQuantity: 1` and both succeed.
   * FOR SHARE keeps product status, kind and name stable until commit
   * while allowing orders for different offers of the same product to proceed.
   *
   * Crosses the tenant guard deliberately: a buyer prices offers belonging to
   * a *supplier*, so scoping this read to the caller would return nothing and
   * make the marketplace unable to sell anything.
   */
  async lockOffers(
    tx: ExtendedPrismaClient,
    offerIds: readonly string[],
  ): Promise<LockedOfferRow[]> {
    const ordered = [...new Set(offerIds)].sort();
    if (ordered.length === 0) return [];

    return runUnscoped(
      'a buyer prices offers owned by suppliers; the object-level check is in pricing and access',
      () => tx.$queryRaw<LockedOfferRow[]>`
        SELECT o.id, o.organization_id, o.product_id, o.unit_price_minor, o.currency,
               o.available_quantity, o.minimum_quantity, o.version, o.status::text AS status,
               o.lead_time_days, p.status::text AS product_status, p.kind::text AS product_kind,
               p.name AS product_name
        FROM "offer" o
        JOIN "product" p ON p.id = o.product_id
        WHERE o.id = ANY(${ordered}::text[])
        ORDER BY o.id
        FOR UPDATE OF o
        FOR SHARE OF p
      `,
    );
  }

  /** Debit only the priced supplier's locked stock, or abort the whole placement. */
  async consumeAvailability(
    tx: ExtendedPrismaClient,
    lines: readonly { offerId: string; quantity: number }[],
    supplierOrganizationId: string,
  ): Promise<void> {
    for (const line of lines) {
      const debited = await runUnscoped(
        'availability belongs to the supplier whose offer the buyer just bought',
        () => tx.$executeRaw`
          UPDATE "offer"
          SET available_quantity = available_quantity - ${line.quantity},
              updated_at = GREATEST(updated_at + INTERVAL '1 millisecond', clock_timestamp() AT TIME ZONE 'UTC')
          WHERE id = ${line.offerId}
            AND organization_id = ${supplierOrganizationId}
            AND available_quantity >= ${line.quantity}
        `,
      );
      if (debited !== 1) throw RastaError.notFound('Offer');
    }
  }

  /** Releases a reservation on the locked order's own supplier offers. */
  async restoreAvailability(
    tx: ExtendedPrismaClient,
    lines: readonly { offerId: string; quantity: number }[],
    supplierOrganizationId: string,
  ): Promise<void> {
    for (const line of lines) {
      const released = await runUnscoped(
        'the buyer saga releases its reservation on the supplier’s offer',
        () =>
          tx.$executeRaw`
          UPDATE "offer"
          SET available_quantity = available_quantity + ${line.quantity},
              updated_at = GREATEST(updated_at + INTERVAL '1 millisecond', clock_timestamp() AT TIME ZONE 'UTC')
          WHERE id = ${line.offerId} AND organization_id = ${supplierOrganizationId}
        `,
      );
      if (released !== 1) throw RastaError.notFound('Offer', line.offerId);
    }
  }

  /** Read just the parties before key access and again before replay. */
  findOrderParties(id: string): Promise<OrderParties | null> {
    return readOrderParties(this.prisma.client, id);
  }

  /** Bind the second read to the buyer authorized before the key was claimed. */
  async findForReplay(id: string, organizationId: string): Promise<ReplayOrderRow | null> {
    return runUnscoped('the authorized supplier or resolver reads the named buyer order', () =>
      this.prisma.client.order.findUnique({
        where: { id, organizationId },
        include: ORDER_VIEW_INCLUDE,
      }),
    );
  }

  /** Only a buyer replaying a review needs its private content. */
  findForReviewReplay(
    id: string,
    organizationId: string,
  ): Promise<(OrderParties & { review: ReviewSnapshot | null }) | null> {
    return this.prisma.client.order.findUnique({
      where: { id, organizationId },
      select: {
        id: true,
        organizationId: true,
        supplierOrganizationId: true,
        review: { select: REVIEW_REPLAY_SELECT },
      },
    });
  }

  /** Only needed for supplier receipts written before reminder snapshots were bound. */
  countRemindersBefore(
    orderId: string,
    organizationId: string,
    command: 'confirm' | 'fulfill',
  ): Promise<number> {
    return runUnscoped('the authorized supplier checks the named buyer order history', () =>
      this.prisma.client.orderStatusHistory.count({
        where: {
          organizationId,
          orderId,
          kind: 'REMINDER',
          fromStatus: command === 'confirm' ? 'FUNDS_HELD' : { in: ['FUNDS_HELD', 'CONFIRMED'] },
        },
      }),
    );
  }

  /** Resolve the durable buyer/key binding independently of the cached receipt. */
  findPlacement(
    idempotencyKey: string,
  ): Promise<Prisma.OrderGetPayload<{ include: typeof ORDER_VIEW_INCLUDE }> | null> {
    return this.prisma.client.order.findFirst({
      where: { organizationId: getOrganizationId(), idempotencyKey },
      include: ORDER_VIEW_INCLUDE,
    });
  }

  async findForParty(orderId: string): Promise<OrderDetailRow | null> {
    const where = partyWhere(orderId);
    return runUnscoped('either named organization or a platform operator may read the order', () =>
      this.prisma.client.order.findUnique({ where, include: DETAIL_INCLUDE }),
    );
  }

  /** The internal saga bootstraps its tenant from the order it drives. */
  async findForSaga(
    orderId: string,
    client: ExtendedPrismaClient = this.prisma.client,
  ): Promise<Prisma.OrderGetPayload<{ include: typeof ORDER_VIEW_INCLUDE }> | null> {
    return runUnscoped('the saga needs the parties to the order it drives', () =>
      client.order.findUnique({
        where: { id: orderId },
        include: ORDER_VIEW_INCLUDE,
      }),
    );
  }

  /**
   * Locks one order row for a state transition.
   *
   * Every command that changes status goes through this, so two concurrent
   * commands on the same order serialise rather than both reading the old
   * status and both deciding their transition is legal.
   */
  async lockOrder(
    tx: ExtendedPrismaClient,
    orderId: string,
    buyerOrganizationId?: string,
  ): Promise<LockedOrderRow> {
    const buyerScope =
      buyerOrganizationId === undefined
        ? Prisma.empty
        : Prisma.sql`AND organization_id = ${buyerOrganizationId}`;
    const rows = await runUnscoped(
      'an order is locked for transition by either of its two parties',
      () => tx.$queryRaw<RawLockedOrderRow[]>`
        SELECT id, organization_id, supplier_organization_id, status::text AS status,
               total_amount_minor, currency, economic_transaction_id, correlation_id,
               cancellation_cause::text AS cancellation_cause, fulfilled_at,
               (receipt_confirmed_at IS NOT NULL AND receipt_confirmed_by IS NOT NULL)
                 AS receipt_confirmed
        FROM "order"
        WHERE id = ${orderId} ${buyerScope}
        FOR UPDATE
      `,
    );

    const row = rows[0];
    if (!row) throw RastaError.notFound('Order', orderId);

    // Mapped to the domain's own casing here rather than at each call site.
    // `access.ts` takes the same shape a Prisma row has, so a caller can pass
    // either without thinking about which one it is holding.
    return {
      id: row.id,
      organizationId: row.organization_id,
      supplierOrganizationId: row.supplier_organization_id,
      status: row.status,
      totalAmountMinor: row.total_amount_minor,
      currency: row.currency,
      economicTransactionId: row.economic_transaction_id,
      correlationId: row.correlation_id,
      cancellationCause: row.cancellation_cause,
      fulfilledAt: row.fulfilled_at,
      receiptConfirmed: row.receipt_confirmed,
    };
  }

  /**
   * Holds one order row while something outside this database is asked of it
   * (`OrderService.whileOrderHeld`): `FOR SHARE`, which `lockOrder` and any
   * `UPDATE` of the row wait behind, while a child row's foreign key still passes.
   * Behind a transition in progress, this waits for its commit and reads what it
   * committed.
   */
  async holdOrder(tx: ExtendedPrismaClient, orderId: string): Promise<HeldOrderRow> {
    const rows = await runUnscoped(
      'the saga holds the order it drives, whichever organization is acting',
      () => tx.$queryRaw<RawHeldOrderRow[]>`
        SELECT status::text AS status,
               (receipt_confirmed_at IS NOT NULL AND receipt_confirmed_by IS NOT NULL)
                 AS receipt_confirmed
        FROM "order"
        WHERE id = ${orderId}
        FOR SHARE
      `,
    );
    const row = rows[0];
    if (!row) throw RastaError.notFound('Order', orderId);
    return { status: row.status, receiptConfirmed: row.receipt_confirmed };
  }

  /** Writes the audit row every transition and every reminder produces. */
  async recordHistory(
    tx: ExtendedPrismaClient,
    input: {
      orderId: string;
      organizationId: string;
      kind: 'TRANSITION' | 'REMINDER';
      fromStatus: OrderStatus;
      toStatus: OrderStatus;
      reason?: string | null;
    },
  ): Promise<void> {
    const context = getContext();
    // Keep the expected scalar values independent of the mutable Prisma arguments.
    const expected = {
      id: newId(ID_PREFIX.history),
      organizationId: input.organizationId,
      orderId: input.orderId,
      kind: input.kind,
      fromStatus: input.fromStatus,
      toStatus: input.toStatus,
      reason: input.reason ?? null,
      actorId: context.userId ?? context.callerService ?? 'unknown',
      actorType: context.authType,
      correlationId: context.correlationId,
    } satisfies Omit<OrderStatusHistory, 'occurredAt'>;
    const row = await runUnscoped(
      'history mirrors the order it belongs to and carries its own tenant',
      () => tx.orderStatusHistory.create({ data: { ...expected } }),
    );
    const fields = Object.keys(expected) as (keyof typeof expected)[];
    if (!row || fields.some((field) => row[field] !== expected[field])) {
      throw new RastaError(ERROR_CODES.INTERNAL_ERROR, 'Order history could not be verified');
    }
  }

  /**
   * What a saga step recorded when it took effect, or null if it has not
   * (D-053).
   *
   * A local transition reads this under the order's row lock, so another
   * attempt of the same step has either committed its record or not begun.
   * A key includes the workflow, run and activity ids: a restart or reset may
   * reuse activity ids, but belongs to a different run. A record for another
   * activity violates that identity and is refused rather than replayed.
   */
  async findSagaStep(
    client: ExtendedPrismaClient,
    order: { id: string; organizationId: string },
    step: SagaStep,
    activity: SagaActivity,
  ): Promise<{ result: Prisma.JsonValue } | null> {
    const row = await runUnscoped('a saga step reads its own record on the order it drives', () =>
      client.sagaStep.findUnique({
        where: {
          organizationId_orderId_stepKey: {
            organizationId: order.organizationId,
            orderId: order.id,
            stepKey: step.key,
          },
        },
        select: { activity: true, result: true },
      }),
    );
    if (!row) return null;
    if (row.activity !== activity) {
      throw new Error(
        `Saga step ${step.key} of order ${order.id} was recorded by ${row.activity}, not ${activity}`,
      );
    }
    return { result: row.result };
  }

  /**
   * Records that a saga step took effect and what it returned (D-053).
   *
   * `skipDuplicates`: two attempts of one economic call can overlap after a
   * timeout, and both reach here with the same answer from economic-service's
   * idempotent replay. A local transition never collides — it read the record
   * under the lock it still holds.
   */
  async recordSagaStep(
    client: ExtendedPrismaClient,
    order: { id: string; organizationId: string },
    step: SagaStep,
    activity: SagaActivity,
    result: Prisma.InputJsonValue | undefined,
  ): Promise<void> {
    await runUnscoped('a saga step records itself on the order it drives, under its tenant', () =>
      client.sagaStep.createMany({
        data: [
          {
            organizationId: order.organizationId,
            orderId: order.id,
            stepKey: step.key,
            activity,
            ...(result === undefined ? {} : { result }),
          },
        ],
        skipDuplicates: true,
      }),
    );
  }

  /**
   * A saga call to economic-service is about to be made (FU-104), by the
   * scheduled command `command` (#836 r1 R1). One statement, under the row's
   * lock, decides the whole opening, so a confirmation racing it lands wholly
   * before (the episode restarts) or after (it confirms an earlier generation,
   * which closes nothing):
   *
   * - the record names the command that owns it and when Temporal scheduled it.
   *   The owner, or a command scheduled strictly later, opens it: a new
   *   generation, which only this opening's own answer confirms. Every attempt
   *   opens it again, whatever an earlier one confirmed: only this attempt's
   *   outcome says anything about the funds now (#769 r1 F3);
   * - any other command, scheduled earlier or not provably later, is refused
   *   (`SagaCallSuperseded`) before it calls: the saga has moved past it, so its
   *   answer — a step record's cached one included — must not end the episode
   *   of a newer command (#836 r1 R1). A record no command owns yet (opened
   *   before this release) is taken by the first command that opens it;
   * - `opened_at` is when the episode began: kept while the record stays open,
   *   however many attempts or commands follow, so unconfirmed money never
   *   grows younger; restarted only when a confirmed record is opened again,
   *   a new call (#792 r2 F2). `episode_generation` is the generation that
   *   began it, so `started` says no earlier send in this episode is
   *   unanswered (NULL on a record from before this release: never started).
   *
   * @returns the generation this attempt confirms with, and whether this
   * opening began the episode.
   */
  async openSagaCall(
    client: ExtendedPrismaClient,
    order: { id: string; organizationId: string },
    operation: SagaActivity,
    subject: string,
    command: SagaStep,
  ): Promise<{ generation: number; started: boolean }> {
    const scheduledAt = command.scheduledAt.toISOString();
    const [opened] = await runUnscoped(
      'a saga step records its call on the order it drives, under its tenant',
      () => client.$queryRaw<{ generation: number; started: boolean }[]>`
        INSERT INTO saga_unconfirmed_call AS c
          (organization_id, order_id, operation, subject, command, command_scheduled_at,
            episode_generation)
        VALUES (${order.organizationId}, ${order.id}, ${operation}, ${subject}, ${command.key},
          ${scheduledAt}::timestamptz, 1)
        ON CONFLICT (organization_id, order_id, operation, subject) DO UPDATE SET
          opened_at = CASE WHEN c.confirmed_at IS NULL THEN c.opened_at ELSE CURRENT_TIMESTAMP END,
          episode_generation = CASE WHEN c.confirmed_at IS NULL THEN c.episode_generation
            ELSE c.generation + 1 END,
          confirmed_at = NULL,
          generation = c.generation + 1,
          command = EXCLUDED.command,
          command_scheduled_at = EXCLUDED.command_scheduled_at
        WHERE c.command IS NULL OR c.command = EXCLUDED.command
          OR c.command_scheduled_at < EXCLUDED.command_scheduled_at
        RETURNING generation, COALESCE(episode_generation = generation, false) AS started
      `,
    );
    if (!opened) throw new SagaCallSuperseded(order.id, operation, command.key);
    return opened;
  }

  /**
   * Counts a send of the order's hold before it leaves, and fixes its deadline if this is
   * the first (D-144). One statement, committed before the request exists, so a later run
   * or attempt learns of it whatever became of this one. The deadline never moves: a
   * later `proposed` is ignored, and an order that may have sent before this column
   * existed (claims above zero, no deadline) never gets one, as nothing fences that send.
   *
   * Null: no send may begin, as the order is closed or its sends are (`closed`).
   */
  async claimHoldSend(
    client: ExtendedPrismaClient,
    order: { id: string; organizationId: string },
    proposed: string | undefined,
  ): Promise<{ holdNotAfter: string | null; claims: number } | { closed: boolean }> {
    const [claim] = await runUnscoped(
      'a saga step records its hold send on the order it drives, under its tenant',
      () => client.$queryRaw<{ hold_not_after: Date | null; hold_send_claims: number }[]>`
        UPDATE "order"
        SET hold_not_after = COALESCE(
              hold_not_after,
              CASE WHEN hold_send_claims = 0 THEN ${proposed ?? null}::timestamptz END
            ),
            hold_send_claims = hold_send_claims + 1
        WHERE id = ${order.id} AND organization_id = ${order.organizationId}
          AND hold_sends_closed_at IS NULL
          AND status NOT IN ('FAILED', 'CANCELLED')
        RETURNING hold_not_after, hold_send_claims`,
    );
    if (claim) {
      return {
        holdNotAfter: claim.hold_not_after?.toISOString() ?? null,
        claims: claim.hold_send_claims,
      };
    }
    const row = await runUnscoped(
      'a saga step reads its hold send on the order it drives, under its tenant',
      () =>
        client.order.findFirst({
          where: { id: order.id, organizationId: order.organizationId },
          select: { holdSendsClosedAt: true },
        }),
    );
    return { closed: Boolean(row?.holdSendsClosedAt) };
  }

  /**
   * The only send there has been was refused: no send can follow it. Compared with
   * `claimHoldSend`'s count, so an older run's attempt that claimed since keeps this from
   * being proof, and one that comes later finds the sends closed and sends nothing.
   */
  async closeHoldSendsOnRefusal(
    client: ExtendedPrismaClient,
    order: { id: string; organizationId: string },
  ): Promise<boolean> {
    const { count } = await runUnscoped(
      'a saga step records its hold send on the order it drives, under its tenant',
      () =>
        client.order.updateMany({
          where: {
            id: order.id,
            organizationId: order.organizationId,
            holdSendClaims: 1,
            holdSendsClosedAt: null,
          },
          data: { holdSendsClosedAt: new Date() },
        }),
    );
    return count === 1;
  }

  /**
   * Whether no hold can land from here on, closing the sends if so: none was ever begun,
   * or they are closed, or this database's clock is past the deadline and `marginMs`
   * (economic-service refuses every request past it). A send with no deadline is never past
   * anything.
   */
  async closeHoldSendsIfNoneCanLand(
    client: ExtendedPrismaClient,
    order: { id: string; organizationId: string },
    marginMs: number,
  ): Promise<boolean> {
    const count = await runUnscoped(
      'a saga step records its hold send on the order it drives, under its tenant',
      () => client.$executeRaw`
        UPDATE "order"
        SET hold_sends_closed_at = COALESCE(hold_sends_closed_at, now())
        WHERE id = ${order.id} AND organization_id = ${order.organizationId}
          AND (
            hold_sends_closed_at IS NOT NULL
            OR hold_send_claims = 0
            OR now() >= hold_not_after + ${marginMs}::double precision * interval '1 millisecond'
          )`,
    );
    return count === 1;
  }

  /**
   * economic-service has answered that call (FU-104): only the opening's own
   * generation, of the command that opened it. An attempt overtaken by a newer
   * opening says nothing about the newer one's outcome.
   */
  async confirmSagaCall(
    client: ExtendedPrismaClient,
    order: { id: string; organizationId: string },
    operation: SagaActivity,
    subject: string,
    opening: { command: SagaStep; generation: number },
  ): Promise<void> {
    await runUnscoped('a saga step records its call on the order it drives, under its tenant', () =>
      client.sagaUnconfirmedCall.updateMany({
        where: {
          organizationId: order.organizationId,
          orderId: order.id,
          operation,
          subject,
          command: opening.command.key,
          generation: opening.generation,
          confirmedAt: null,
        },
        data: { confirmedAt: new Date() },
      }),
    );
  }

  /**
   * economic-service has shown a state of `subject` no call of `operations` can
   * change any more, so none of them is in doubt, whichever command made it:
   * the obligation REFUNDED, which is terminal (#792 r2 F2), or the order's own
   * obligation found, which a create's late commit cannot duplicate (#836 r1
   * R2). Closes every open row of theirs on it, whatever its generation or owner.
   */
  async confirmSagaCallsOn(
    client: ExtendedPrismaClient,
    order: { id: string; organizationId: string },
    operations: readonly SagaActivity[],
    subject: string,
  ): Promise<void> {
    await runUnscoped('a saga step records its call on the order it drives, under its tenant', () =>
      client.sagaUnconfirmedCall.updateMany({
        where: {
          organizationId: order.organizationId,
          orderId: order.id,
          operation: { in: [...operations] },
          subject,
          confirmedAt: null,
        },
        data: { confirmedAt: new Date() },
      }),
    );
  }

  /**
   * Whether the order's history holds a row a saga step wrote since `since`
   * (D-053): evidence of a step that took effect before its record could
   * exist — its first attempt ran on a worker older than `saga_step`.
   *
   * The history row is written in the step's own transaction, so it exists
   * exactly when the effect does. Read under the order's lock, like the record.
   */
  async hasSagaHistorySince(
    tx: ExtendedPrismaClient,
    order: { id: string; organizationId: string },
    row: {
      kind: 'TRANSITION' | 'REMINDER';
      from?: readonly OrderStatus[];
      to?: OrderStatus;
      /** Matched exactly when given; `null` matches a row written without one. */
      reason?: string | null;
      since: Date;
    },
  ): Promise<boolean> {
    const found = await runUnscoped(
      'a saga step looks for its own history row on the order it drives',
      () =>
        tx.orderStatusHistory.findFirst({
          where: {
            organizationId: order.organizationId,
            orderId: order.id,
            kind: row.kind,
            ...(row.from ? { fromStatus: { in: [...row.from] } } : {}),
            ...(row.to ? { toStatus: row.to } : {}),
            ...(row.reason === undefined ? {} : { reason: row.reason }),
            occurredAt: { gte: row.since },
          },
          select: { id: true },
        }),
    );
    return found !== null;
  }

  /** Includes one extra order on the requested side to detect a following page. */
  async listForCaller(query: {
    status?: OrderStatus;
    role: 'BUYER' | 'SUPPLIER';
    cursor?: string;
    limit: number;
  }): Promise<PartyOrderRow[]> {
    const organizationId = getOrganizationId();
    const where: Prisma.OrderWhereInput =
      query.role === 'BUYER' ? { organizationId } : { supplierOrganizationId: organizationId };

    if (query.status) where.status = query.status;
    if (query.cursor) where.id = { lt: query.cursor };

    return runUnscoped(
      'a supplier lists orders where it is the named counterparty, narrowed to its own id',
      () =>
        this.prisma.client.order.findMany({
          where,
          include: PARTY_READ_INCLUDE,
          orderBy: { id: 'desc' },
          take: query.limit + 1,
        }),
    );
  }
}

/**
 * A scheduled command opened a call record another command scheduled later owns
 * (#836 r1 R1): the saga has moved past it. Thrown before it calls
 * economic-service, so it changes nothing there or here.
 */
export class SagaCallSuperseded extends Error {
  constructor(orderId: string, operation: string, command: string) {
    super(
      `Saga command ${command} may not make ${operation} of order ${orderId}: ` +
        'a command scheduled later owns its call record',
    );
    this.name = 'SagaCallSuperseded';
  }
}

/**
 * One scheduled saga activity, the same on every Temporal retry of it (D-053).
 *
 * `key` is `<workflowId>/<runId>/<activityId>`. The activity id is the
 * workflow's own sequence for the call (legacy numeric or `saga-step-N`).
 * A second settlement attempt or reminder is a different step, while a retry
 * is not. Restarts and resets get a new run id. Continue-As-New is safe because
 * checkpoints occur only with no activity in flight; no step spans two runs.
 */
export interface SagaStep {
  key: string;
  /**
   * When the workflow first scheduled the activity — the same on every retry
   * of it. Anything the step wrote is newer; the same edge written by an
   * earlier step is older (D-053).
   */
  scheduledAt: Date;
}

/** The saga activities that leave a record: every one with an effect. */
export type SagaActivity =
  | 'createObligation'
  | 'markFundsHeld'
  | 'markFailed'
  | 'authoriseSettlement'
  | 'markSettling'
  | 'settle'
  | 'markSettlementFailed'
  | 'markObligationDisputed'
  | 'markCompleted'
  | 'compensate'
  | 'disputeObligation'
  | 'resolveObligationDispute'
  | 'markCancelled'
  | 'recordReminder';

export interface LockedOfferRow {
  id: string;
  organization_id: string;
  product_id: string;
  product_status: string;
  product_kind: string;
  product_name: string;
  unit_price_minor: bigint;
  currency: string;
  available_quantity: number;
  minimum_quantity: number;
  version: number;
  status: string;
  lead_time_days: number;
}

/** The raw shape `FOR UPDATE` returns, before it is mapped. */
interface RawLockedOrderRow {
  id: string;
  organization_id: string;
  supplier_organization_id: string;
  status: OrderStatus;
  total_amount_minor: bigint;
  currency: string;
  economic_transaction_id: string | null;
  correlation_id: string;
  cancellation_cause: string | null;
  fulfilled_at: Date | null;
  receipt_confirmed: boolean;
}

interface RawHeldOrderRow {
  status: OrderStatus;
  receipt_confirmed: boolean;
}

/** What `holdOrder` reads: the order as it stands for as long as the hold lasts. */
export interface HeldOrderRow {
  status: OrderStatus;
  receiptConfirmed: boolean;
}

export interface LockedOrderRow {
  id: string;
  organizationId: string;
  supplierOrganizationId: string;
  status: OrderStatus;
  totalAmountMinor: bigint;
  currency: string;
  economicTransactionId: string | null;
  correlationId: string;
  /**
   * Set at `CANCELLING` by whichever command got the order there (ADR-052
   * § 1-c); read back by `markCancelled` once the saga's compensation
   * finishes. Null for every order that never entered `CANCELLING`.
   */
  cancellationCause: string | null;
  fulfilledAt: Date | null;
  /**
   * The buyer's receipt is recorded — who and when (ADR-038 § 5). What lets
   * an operator's SETTLE return an order to RECEIPT_CONFIRMED (D-083).
   */
  receiptConfirmed: boolean;
}
