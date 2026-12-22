import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  RastaError,
  getContext,
  getOrganizationId,
  runUnscoped,
  runWithNestedTenantWrite,
  tryGetContext,
} from '@rasta/nest-common';
import {
  currencySchema,
  ERROR_CODES,
  ID_PREFIXES,
  MAX_AMOUNT_MINOR,
  organizationIdSchema,
  prefixedIdSchema,
  userIdSchema,
} from '@rasta/contracts';
import { RETURN_STATUSES_HOLDING_UNITS, RETURN_TERMINAL_STATUSES } from '../returns/state-machine';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import { MARKETPLACE_EVENTS } from '../events/events';
import {
  assertBuyer,
  assertDisputeResolver,
  assertNotAuditor,
  assertOrderVisible,
  viewerParties,
  assertSupplier,
  recordDisputeDecision,
  type DisputeAuthority,
  type OrderParties,
} from '../access/access';
import {
  OrganizationHierarchy,
  type HierarchyQuestion,
} from '../organization/organization-hierarchy';
import { EconomicClient } from '../economic/economic.client';
import { OrderSupplierStanding } from './order-supplier-standing';
import { ENV } from '../tokens';
import { ECONOMIC_SERVICE, SERVICE_NAME, type MarketplaceEnv } from '../config/env';
import { ORDER_HOLD_TRANSACTION_MS, ORDER_HOLD_WAIT_MS } from '../config/operation-budgets';
import {
  disputesRaisedTotal,
  orderRefusalsTotal,
  orderTransitionsTotal,
  ordersCreatedTotal,
  remindersRecordedTotal,
} from '../observability/metrics';
import { isUniqueViolation, violatedConstraint } from '../shared/prisma-errors';
import { z } from 'zod';
import {
  cancellationResult,
  filingResult,
  projectOrder,
  reminderBinding,
  transitionResult,
  type ReceiptStage,
} from './order-replay';
import {
  MAX_ORDER_LINES,
  MAX_ORDER_LINE_QUANTITY,
  cancelOrderSchema,
  fulfillOrderSchema,
  raiseDisputeSchema,
  resolveDisputeSchema,
} from './dto';
import { invalidReplay, type RecordResponse } from '../shared/idempotency';
import {
  OrderRepository,
  type ReviewSnapshot,
  type HeldOrderRow,
  type LockedOrderRow,
  ORDER_VIEW_INCLUDE,
  type PartyOrderRow,
  type SagaActivity,
  type SagaStep,
} from './order.repository';
import { DISPUTE_ORIGINS, ORDER_TRANSITIONS, assertTransition, isTerminal } from './state-machine';
import { COMMAND_FROM, availableOrderActions } from './order-actions';
import { priceOrder, type PriceableOffer, type PricedLine } from './pricing';
import type {
  CancelOrderDto,
  ConfirmReceiptDto,
  CreateOrderDto,
  FulfillOrderDto,
  ListOrdersQuery,
  OrderView,
  RaiseDisputeDto,
  ResolveDisputeDto,
  SubmitReviewDto,
} from './dto';
import type { Fulfillment, OrderStatus, Prisma } from '../generated/prisma';

const REMINDER_STAGES = [
  'FUNDS_HELD',
  'CONFIRMED',
  'AWAITING_RECEIPT_CONFIRMATION',
] as const satisfies readonly OrderStatus[];
export type ReminderStage = (typeof REMINDER_STAGES)[number];

const DAY_MS = 24 * 60 * 60 * 1000;

/** One Idempotency-Key, at most one order per organization (review of #141). */
const ORDER_KEY_INDEX = 'uq_order_org_idempotency_key';

const purchaseOrderId = prefixedIdSchema(ID_PREFIXES.order);
const clearedReturns = RETURN_TERMINAL_STATUSES.filter(
  (status) => !RETURN_STATUSES_HOLDING_UNITS.includes(status),
);

const completedPurchase = z
  .object({
    id: purchaseOrderId,
    organizationId: organizationIdSchema,
    supplierOrganizationId: organizationIdSchema,
    placedBy: userIdSchema,
    createdBy: userIdSchema,
    status: z.literal('COMPLETED'),
    linesSealed: z.literal(true),
    totalAmountMinor: z.bigint(),
    currency: z.literal('IRR'),
    economicSettlementId: z.string().regex(/^STL_[0-9A-HJKMNP-TV-Z]{26}$/),
    economicTransactionId: prefixedIdSchema(ID_PREFIXES.transaction),
    createdAt: z.date(),
    confirmedAt: z.date(),
    fulfilledAt: z.date(),
    receiptConfirmedAt: z.date(),
    receiptConfirmedBy: userIdSchema,
    completedAt: z.date(),
    cancelledAt: z.null(),
    cancellationCause: z.null(),
    cancellationReason: z.null(),
    failureReason: z.null(),
  })
  .refine(
    (row) =>
      row.createdBy === row.placedBy &&
      row.createdAt <= row.confirmedAt &&
      row.confirmedAt <= row.fulfilledAt &&
      row.fulfilledAt <= row.receiptConfirmedAt &&
      row.receiptConfirmedAt <= row.completedAt,
  );

export interface OrderPurchaseEvidence {
  id: string;
  buyerOrganizationId: string;
  supplierOrganizationId: string;
  placedBy: string;
  status: 'COMPLETED';
  totalAmountMinor: string;
  currency: 'IRR';
  economicSettlementId: string;
  economicTransactionId: string;
  confirmedAt: string;
  receiptConfirmedAt: string;
  completedAt: string;
  cancelledAt: null;
  openDisputeId: null;
  returnClear: true;
}

/**
 * Who may issue each party command on an order — the object check every
 * command runs after visibility, written once so the command and its replay
 * guard ({@link OrderService.assertReplayVisible}) cannot disagree. Placement always requires the original buyer.
 */
const COMMAND_AUTHORISATION = {
  place: (order: OrderParties) => assertBuyer(order, 'place an order'),
  confirm: (order: OrderParties) => assertSupplier(order, 'confirm this order'),
  fulfill: (order: OrderParties) => assertSupplier(order, 'record fulfilment for this order'),
  confirmReceipt: (order: OrderParties) => assertBuyer(order, 'confirm receipt'),
  raiseDispute: (order: OrderParties) => assertBuyer(order, 'raise a dispute'),
  // The one check that asks organization-service (docs/24 Q-136).
  resolveDispute: (order: OrderParties, hierarchy: HierarchyQuestion) =>
    assertDisputeResolver(order, hierarchy),
  cancel: (order: OrderParties) => assertBuyer(order, 'cancel this order'),
  review: (order: OrderParties) => assertBuyer(order, 'review this order'),
} satisfies Record<
  string,
  (order: OrderParties, hierarchy: HierarchyQuestion) => unknown | Promise<unknown>
>;

export type OrderCommand = keyof typeof COMMAND_AUTHORISATION;

function expectedReview(
  id: string,
  order: OrderParties,
  dto: SubmitReviewDto,
  submittedBy: string,
): ReviewSnapshot {
  return {
    id,
    organizationId: order.organizationId,
    orderId: order.id,
    supplierOrganizationId: order.supplierOrganizationId,
    rating: dto.rating,
    qualityRating: dto.qualityRating ?? null,
    comment: dto.comment ?? null,
    submittedBy,
  };
}

function assertPersistedReview(persisted: ReviewSnapshot | null, expected: ReviewSnapshot): void {
  for (const field of Object.keys(expected) as (keyof ReviewSnapshot)[]) {
    if (persisted?.[field] !== expected[field]) throw invalidReplay();
  }
}

function assertPersistedFulfillment(persisted: Fulfillment | null, expected: Fulfillment): void {
  if (
    !persisted ||
    persisted.id !== expected.id ||
    persisted.orderId !== expected.orderId ||
    persisted.organizationId !== expected.organizationId ||
    persisted.fulfilledByOrganizationId !== expected.fulfilledByOrganizationId ||
    persisted.fulfilledBy !== expected.fulfilledBy ||
    !(persisted.fulfilledAt instanceof Date) ||
    persisted.fulfilledAt.getTime() !== expected.fulfilledAt.getTime() ||
    persisted.trackingReference !== expected.trackingReference ||
    persisted.note !== expected.note
  )
    throw invalidReplay();
}

async function createOpenDispute(
  tx: ExtendedPrismaClient,
  order: LockedOrderRow,
  id: string,
  reason: string,
  raisedBy: string,
): Promise<void> {
  const { id: orderId, organizationId, status: origin } = order;
  const dispute = await runUnscoped('a dispute is filed under the locked buyer order', () =>
    tx.orderDispute.create({
      data: { id, organizationId, orderId, reason, status: 'OPEN', raisedBy },
    }),
  );
  // The trigger captures the locked origin for SETTLE. Verify it before
  // registering a saga call or moving the order out of that state.
  if (
    !dispute ||
    dispute.id !== id ||
    dispute.orderId !== orderId ||
    dispute.organizationId !== organizationId ||
    dispute.raisedFromStatus !== origin ||
    dispute.status !== 'OPEN' ||
    dispute.reason !== reason ||
    dispute.raisedBy !== raisedBy
  )
    throw invalidReplay();
}

/**
 * Whether a unique violation's target is that index. The driver names either
 * the index or its columns, depending on how it reports the violation.
 */
function isOrderKeyIndex(target: string | undefined): boolean {
  return (
    target !== undefined &&
    (target === ORDER_KEY_INDEX ||
      target.includes('idempotency_key') ||
      target.includes('idempotencyKey'))
  );
}

/**
 * The order aggregate's behaviour.
 *
 * Every method that changes status does the same four things in one database
 * transaction, and the order matters:
 *
 *   1. lock the order row, so two concurrent commands serialise;
 *   2. check the transition against the table (ADR-038);
 *   3. write the new state **and** its history row;
 *   4. write the domain event to the outbox.
 *
 * Steps 3 and 4 share the transaction, which is the whole reason a rolled-back
 * order cannot announce itself and a committed one cannot fail to (ADR-021).
 *
 * Money is not touched here at all. Every financial effect belongs to the saga
 * and goes out as a command to economic-service (ADR-040); this service only
 * ever records what that command reported.
 */
/**
 * The saga calls sent only from under the order's hold (`whileOrderHeld`, D-138):
 * their call record is opened behind the same bounded wait (#836 with #895).
 */
const HELD_SAGA_CALLS: ReadonlySet<SagaActivity> = new Set<SagaActivity>(['authoriseSettlement']);

@Injectable()
export class OrderService {
  private readonly logger = new Logger(OrderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: OrderRepository,
    private readonly events: EventPublisher,
    @Inject(ENV) private readonly env: MarketplaceEnv,
    @Inject(OrganizationHierarchy) private readonly hierarchy: HierarchyQuestion,
    @Inject(OrderSupplierStanding)
    private readonly standing: Pick<OrderSupplierStanding, 'assertEligible'>,
    @Inject(EconomicClient) private readonly economic: Pick<EconomicClient, 'assertSimulated'>,
  ) {}

  // =========================================================================
  // Placement
  // =========================================================================

  /**
   * Places an order at the price the buyer read — and only that one.
   *
   * Each line names the offer version the buyer read; `priceOrder` refuses
   * the order when the locked row is at any other (D-156). `updateOffer`
   * reprices under the same row lock, so the two serialise: an order that
   * locks first commits at the old price and the reprice follows it; a reprice
   * that commits first makes this order a `409` that writes nothing.
   *
   * The offers are locked before they are priced, so the price a buyer is
   * charged and the availability they consume come from the same read. Without
   * the lock, two buyers both see one unit available and both succeed — which
   * is the overselling claim this service would otherwise be making without
   * evidence (ADR-041 § 2).
   *
   * No money moves here. The order is `PENDING` until the saga's first
   * activity creates the obligation.
   */
  async place(
    dto: CreateOrderDto,
    idempotencyKey: string,
    record?: RecordResponse<OrderView>,
  ): Promise<OrderView> {
    const context = getContext();
    const buyerOrganizationId = getOrganizationId();
    await this.economic.assertSimulated(buyerOrganizationId);
    const actor = context.userId ?? context.callerService ?? SERVICE_NAME;

    let order: OrderView;
    try {
      order = await this.prisma.transaction(async (tx) => {
        const locked = await this.repository.lockOffers(
          tx,
          dto.lines.map((line) => line.offerId),
        );

        const offers = new Map<string, PriceableOffer>(
          locked.map((row) => [
            row.id,
            {
              id: row.id,
              organizationId: row.organization_id,
              productId: row.product_id,
              productStatus: row.product_status,
              productKind: row.product_kind,
              productName: row.product_name,
              unitPriceMinor: row.unit_price_minor,
              currency: row.currency,
              availableQuantity: row.available_quantity,
              minimumQuantity: row.minimum_quantity,
              version: row.version,
              status: row.status,
              leadTimeDays: row.lead_time_days,
            },
          ]),
        );

        const priced = priceOrder(dto.lines, offers);

        if (priced.supplierOrganizationId === buyerOrganizationId) {
          // The database refuses it too, but a CHECK violation reaches the
          // caller as an internal error; this reaches them as what it is.
          throw RastaError.businessRule('An organization cannot order from itself');
        }

        // Only a fresh placement reaches here. The locked rows establish the
        // single seller, whose standing may have changed since the page rendered.
        await this.standing.assertEligible(priced.supplierOrganizationId);

        const orderId = newId(ID_PREFIX.order);

        // The supplier's committed delivery date (ADR-052 § 1-a), fixed now
        // from the slowest lead time among the offers just priced. One instant
        // for the stored column and the event payload below, so the two can
        // never disagree about when "now" was.
        const createdAt = new Date();
        const promisedDeliveryAt = new Date(createdAt.getTime() + priced.maxLeadTimeDays * DAY_MS);

        const placement = {
          id: orderId,
          organizationId: buyerOrganizationId,
          supplierOrganizationId: priced.supplierOrganizationId,
          placedBy: actor,
          status: 'PENDING',
          // No send yet: the column's default says otherwise, for any other writer.
          holdSendClaims: 0,
          sagaStartRequestedAt: createdAt,
          totalAmountMinor: priced.totalAmountMinor,
          currency: priced.currency,
          idempotencyKey,
          correlationId: context.correlationId,
          createdBy: actor,
          createdAt,
          promisedDeliveryAt,
        } as const;
        const lines = priced.lines.map((line) => ({
          ...line,
          id: newId(ID_PREFIX.orderLine),
          organizationId: buyerOrganizationId,
        }));

        await runWithNestedTenantWrite(
          {
            relation: 'Order.lines',
            reason:
              'Order placement atomically snapshots its buyer-owned priced lines; each line carries the acting buyer',
          },
          () =>
            tx.order.create({
              data: {
                ...placement,
                lines: { create: lines.map((line) => ({ ...line })) },
              },
            }),
        );

        await this.repository.consumeAvailability(tx, priced.lines, priced.supplierOrganizationId);

        // Verify the exact write before either the outbox or the key can attest
        // to it. A mismatch must roll back the stock deduction as well.
        const saved = await tx.order.findUnique({
          where: { id: orderId, organizationId: buyerOrganizationId },
          include: ORDER_VIEW_INCLUDE,
        });
        if (
          !saved ||
          !matchesSnapshot(saved, { ...placement, ...INITIAL_ORDER_FIELDS }) ||
          !Array.isArray(saved.disputes) ||
          saved.disputes.length !== 0 ||
          !matchesPlacedLines(saved.lines, orderId, lines)
        ) {
          throw new RastaError('INTERNAL_ERROR', 'Stored order could not be verified');
        }
        const view = toView(saved);

        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.ORDER_CREATED,
          aggregateId: orderId,
          organizationId: buyerOrganizationId,
          payload: {
            orderId,
            buyerOrganizationId,
            supplierOrganizationId: priced.supplierOrganizationId,
            totalAmountMinor: priced.totalAmountMinor.toString(),
            currency: priced.currency,
            lines: priced.lines.map((line) => ({
              offerId: line.offerId,
              productId: line.productId,
              quantity: line.quantity,
              unitPriceMinor: line.unitPriceMinor.toString(),
              lineTotalMinor: line.lineTotalMinor.toString(),
              offerVersion: line.offerVersion,
            })),
            createdAt: createdAt.toISOString(),
            promisedDeliveryAt: promisedDeliveryAt.toISOString(),
          },
        });

        // The last statement: the order and its completed key commit together.
        await record?.(tx, view);
        return view;
      });
    } catch (error) {
      // The key already placed an order in this organization, and its
      // idempotency record — which would have replayed that order — is gone:
      // released after the order committed, or purged after it expired. The
      // index refuses a second order; the caller learns it as a conflict, not
      // a 500, and without Retry-After, because waiting will not change it.
      if (isUniqueViolation(error) && isOrderKeyIndex(violatedConstraint(error))) {
        throw new RastaError(
          'CONFLICT',
          'An order has already been placed with this Idempotency-Key',
          // The index, never the key (S-09).
          { internalContext: { constraint: ORDER_KEY_INDEX } },
        );
      }
      throw error;
    }

    ordersCreatedTotal.inc({ service: SERVICE_NAME });
    return order;
  }

  // =========================================================================
  // Reads
  // =========================================================================

  /**
   * ADR-061 owner evidence for economic-service. Only the authenticated buyer
   * tenant may obtain it. Absence or doubt yields null, storage errors propagate.
   * Clearance describes this snapshot alone and must be read afresh on retry.
   */
  async purchaseEvidence(orderId: string): Promise<OrderPurchaseEvidence | null> {
    const context = tryGetContext();
    if (
      context?.authType !== 'SERVICE' ||
      context.callerService !== ECONOMIC_SERVICE ||
      !Array.isArray(context.roles) ||
      context.roles.length !== 1 ||
      context.roles[0] !== 'SERVICE' ||
      !organizationIdSchema.safeParse(context.organizationId).success ||
      !purchaseOrderId.safeParse(orderId).success
    )
      return null;

    const organizationId = getOrganizationId();
    return this.prisma.client.$transaction(
      async (tx): Promise<OrderPurchaseEvidence | null> => {
        const row = await tx.order.findUnique({
          where: { id: orderId, organizationId },
          include: { lines: { where: { organizationId, orderId } } },
        });
        if (
          !row ||
          row.id !== orderId ||
          row.organizationId !== organizationId ||
          !hasVerifiedLines(row)
        )
          return null;
        const facts = completedPurchase.safeParse(row);
        if (!facts.success) return null;
        const order = facts.data;

        const dispute = await tx.orderDispute.findFirst({
          where: {
            organizationId,
            orderId,
            OR: [
              { status: { not: 'RESOLVED_SETTLE' } },
              { raisedFromStatus: null },
              { responsibility: null },
              { resolution: null },
              { resolvedAt: null },
              { resolvedBy: null },
              { resolvedAt: { gt: order.completedAt } },
            ],
          },
          select: { id: true },
        });
        if (dispute !== null) return null;

        // Even a RESOLVED return consumed units. Only refusal or withdrawal
        // before goods moved can clear a request. Unknown statuses block too.
        const blockingReturn = await tx.returnRequest.findFirst({
          where: {
            organizationId,
            orderId,
            OR: [
              { status: { notIn: clearedReturns } },
              { supplierOrganizationId: { not: order.supplierOrganizationId } },
              { status: 'REJECTED', rejectedAt: null },
              { status: 'REJECTED', rejectedBy: null },
              { status: 'REJECTED', cancelledAt: { not: null } },
              { status: 'CANCELLED', cancelledAt: null },
              { status: 'CANCELLED', cancelledBy: null },
              { status: 'CANCELLED', rejectedAt: { not: null } },
              { dispatchReservationId: { not: null } },
              { returnShipmentId: { not: null } },
              { inTransitAt: { not: null } },
              { receivedAt: { not: null } },
              { inspectedAt: { not: null } },
              { resolvedAt: { not: null } },
            ],
          },
          select: { id: true },
        });
        if (blockingReturn !== null) return null;

        return {
          id: order.id,
          buyerOrganizationId: order.organizationId,
          supplierOrganizationId: order.supplierOrganizationId,
          placedBy: order.placedBy,
          status: order.status,
          totalAmountMinor: order.totalAmountMinor.toString(),
          currency: order.currency,
          economicSettlementId: order.economicSettlementId,
          economicTransactionId: order.economicTransactionId,
          confirmedAt: order.confirmedAt.toISOString(),
          receiptConfirmedAt: order.receiptConfirmedAt.toISOString(),
          completedAt: order.completedAt.toISOString(),
          cancelledAt: order.cancelledAt,
          openDisputeId: null,
          returnClear: true,
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async get(orderId: string): Promise<OrderView & { trackingReference?: string }> {
    const row = await this.repository.findForParty(orderId);
    if (!row || row.id !== orderId || !hasBoundChildren(row)) {
      throw RastaError.notFound('Order', orderId);
    }

    assertOrderVisible(row);
    const [shipment] = row.fulfillments;
    if (!shipment) return projectVerifiedOrder(row);
    const reference = fulfillOrderSchema.shape.trackingReference.safeParse(
      shipment.trackingReference ?? undefined,
    );
    if (
      row.fulfillments.length !== 1 ||
      shipment.orderId !== row.id ||
      shipment.organizationId !== row.organizationId ||
      shipment.fulfilledByOrganizationId !== row.supplierOrganizationId ||
      !(shipment.fulfilledAt instanceof Date) ||
      shipment.fulfilledAt.getTime() !== row.fulfilledAt?.getTime() ||
      !reference.success
    ) {
      throw RastaError.notFound('Order', orderId);
    }
    const view = projectVerifiedOrder(row);
    return reference.data ? { ...view, trackingReference: reference.data } : view;
  }

  /**
   * Check targeted orders before key access and guard every replay (#253). Before a stored
   * response is returned, the caller must still pass the checks the command
   * itself runs before its transition — visibility (404 to a stranger, as
   * `get()` answers) and the command's party check (403) — by the rules and
   * the order as they are now. Nothing is locked or written and no transition
   * is checked: a replay answers what was done, not whether it could be done
   * again.
   */
  async assertReplayVisible(orderId: string, command: OrderCommand): Promise<string> {
    const row = await this.repository.findOrderParties(orderId);
    if (!row) throw RastaError.notFound('Order', orderId);

    assertOrderVisible(row);
    await COMMAND_AUTHORISATION[command](row, this.hierarchy);
    return row.organizationId;
  }

  async replayPlacement(key: string, stored: unknown): Promise<OrderView> {
    const row = await this.repository.findPlacement(key);
    if (!row || row.organizationId !== getOrganizationId()) throw RastaError.notFound('Order');
    COMMAND_AUTHORISATION.place(row);
    const context = getContext();
    if (
      row.idempotencyKey !== key ||
      row.placedBy !== (context.userId ?? context.callerService ?? SERVICE_NAME)
    )
      throw invalidReplay();
    return projectOrder(stored, toView({ ...row, status: 'PENDING' }), { status: 'PENDING' });
  }

  private async authorizeReplay<T extends OrderParties>(
    row: T | null,
    id: string,
    command: OrderCommand,
    buyer: string,
  ): Promise<T> {
    if (!row || row.id !== id || row.organizationId !== buyer)
      throw RastaError.notFound('Order', id);
    assertOrderVisible(row);
    await COMMAND_AUTHORISATION[command](row, this.hierarchy);
    return row;
  }

  async replayReview(
    id: string,
    dto: SubmitReviewDto,
    stored: unknown,
    buyer: string,
  ): Promise<{ id: string; rating: number }> {
    const row = await this.authorizeReplay(
      await this.repository.findForReviewReplay(id, buyer),
      id,
      'review',
      buyer,
    );
    const review = z
      .object({ id: z.string().min(1), rating: z.number().int().min(1).max(5) })
      .safeParse(stored);
    if (!review.success || review.data.rating !== dto.rating) throw invalidReplay();
    assertPersistedReview(
      row.review,
      expectedReview(review.data.id, row, dto, getContext().userId ?? SERVICE_NAME),
    );
    return review.data;
  }

  async replayCommand(
    id: string,
    command: Exclude<OrderCommand, 'place' | 'review'>,
    body: unknown,
    stored: unknown,
    buyer: string,
    resultId?: string,
  ): Promise<OrderView> {
    const row = await this.authorizeReplay(
      await this.repository.findForReplay(id, buyer),
      id,
      command,
      buyer,
    );
    const stage = await this.receiptStage(row, command, body, resultId);
    return projectOrder(stored, toView({ ...row, status: stage.status }), stage);
  }

  private async receiptStage(
    row: OrderRow,
    command: Exclude<OrderCommand, 'place' | 'review'>,
    body: unknown,
    resultId?: string,
  ): Promise<ReceiptStage> {
    switch (command) {
      case 'confirm':
      case 'fulfill': {
        const status = command === 'confirm' ? 'CONFIRMED' : 'AWAITING_RECEIPT_CONFIRMATION';
        if (resultId !== undefined) return { status, reminderBinding: resultId };

        // Legacy claims have no snapshot. History records the phase but its DB time
        // is not the application's lastReminderAt. Never guess an overwritten time.
        const before =
          row.reminderCount === 0
            ? 0
            : await this.repository.countRemindersBefore(row.id, row.organizationId, command);
        if (before !== 0 && before !== row.reminderCount) throw invalidReplay();
        return {
          status,
          reminderBinding: reminderBinding({
            id: row.id,
            status,
            reminderCount: before,
            lastReminderAt: before === 0 ? null : (row.lastReminderAt?.toISOString() ?? null),
          }),
        };
      }
      case 'confirmReceipt':
        return { status: 'RECEIPT_CONFIRMED', reminderBinding: resultId };
      case 'cancel': {
        const dto = cancelOrderSchema.safeParse(body);
        if (
          !dto.success ||
          row.cancellationReason !== dto.data.reason ||
          (row.status !== 'CANCELLING' && row.status !== 'CANCELLED')
        )
          throw invalidReplay();
        // Reminders stop at cancellation. Only an in-flight hold can add a
        // transaction afterwards, and PENDING can never have had reminders.
        const reminders = reminderBinding({
          id: row.id,
          status: 'CANCELLING',
          reminderCount: row.reminderCount,
          lastReminderAt: row.lastReminderAt?.toISOString() ?? null,
        });
        let origin = priorStage(row);
        if (!COMMAND_FROM.CANCEL.includes(origin)) throw invalidReplay();
        const possibleLateHold = origin === 'FUNDS_HELD' && row.reminderCount === 0;
        if (resultId === undefined || resultId === reminders) {
          // Neither legacy format proves which side of a hold won the lock.
          if (possibleLateHold) throw invalidReplay();
        } else if (resultId !== cancellationResult(origin, row.economicTransactionId, reminders)) {
          if (!possibleLateHold || resultId !== cancellationResult('PENDING', null, reminders))
            throw invalidReplay();
          origin = 'PENDING';
        }
        return {
          status: 'CANCELLING',
          origin,
          cancellationReason: dto.data.reason,
          reminderBinding: reminders,
        };
      }
      case 'raiseDispute': {
        const dto = raiseDisputeSchema.safeParse(body);
        // A buyer can reopen for the same reason after SETTLE. Only the
        // completed claim identifies this filing, even after it was resolved.
        if (!dto.success || !resultId) throw invalidReplay();
        const { disputeId, binding } = filingResult(resultId);
        const dispute = await this.prisma.client.orderDispute.findFirst({
          where: {
            organizationId: row.organizationId,
            orderId: row.id,
            id: disputeId,
            raisedBy: getContext().userId ?? SERVICE_NAME,
            reason: dto.data.reason,
          },
          select: { id: true, raisedFromStatus: true, status: true },
        });
        if (
          dispute?.id !== disputeId ||
          !dispute.raisedFromStatus ||
          !DISPUTE_ORIGINS.includes(dispute.raisedFromStatus)
        )
          throw invalidReplay();
        if (
          binding === undefined &&
          dispute.status !== 'OPEN' &&
          dispute.status !== 'RESOLVED_REFUND'
        )
          await this.verifyLegacyResumption(row, dispute.raisedFromStatus);
        return {
          status: 'DISPUTED',
          origin: dispute.raisedFromStatus,
          disputeId,
          reminderBinding: binding,
        };
      }
      case 'resolveDispute': {
        const dto = resolveDisputeSchema.safeParse(body);
        if (!dto.success) throw invalidReplay();
        const { disputeId, outcome, resolution, responsibility } = dto.data;
        const refund = outcome === 'REFUND';
        const decision = await runUnscoped(
          'the authorized resolver verifies a decision scoped to the buyer and order',
          () =>
            this.prisma.client.orderDispute.findFirst({
              where: {
                organizationId: row.organizationId,
                orderId: row.id,
                id: disputeId,
                status: refund ? 'RESOLVED_REFUND' : 'RESOLVED_SETTLE',
                resolvedBy: getContext().userId ?? SERVICE_NAME,
                resolution,
                responsibility,
              },
              select: { raisedFromStatus: true },
            }),
        );
        if (!decision) throw invalidReplay();
        const origin = decision.raisedFromStatus;
        if (refund && row.cancellationReason !== resolution) throw invalidReplay();
        if (refund)
          return {
            status: 'CANCELLING',
            origin: origin ?? priorStage(row),
            cancellationReason: resolution,
            reminderBinding: resultId,
          };
        if (!origin || !DISPUTE_ORIGINS.includes(origin)) throw invalidReplay();
        if (resultId === undefined) await this.verifyLegacyResumption(row, origin);
        return { status: origin, reminderBinding: resultId };
      }
    }
  }

  // SETTLE resumes the same phase. Its history cannot order reminders within
  // that phase relative to a legacy filing or decision. Only earlier phases
  // can prove the current count and timestamp still belong to that receipt.
  private async verifyLegacyResumption(row: OrderRow, origin: OrderStatus): Promise<void> {
    if (row.reminderCount === 0 || origin === 'RECEIPT_CONFIRMED') return;
    if (origin !== 'CONFIRMED' && origin !== 'AWAITING_RECEIPT_CONFIRMATION') throw invalidReplay();
    const before = await this.repository.countRemindersBefore(
      row.id,
      row.organizationId,
      origin === 'CONFIRMED' ? 'confirm' : 'fulfill',
    );
    if (before !== row.reminderCount) throw invalidReplay();
  }

  async list(query: ListOrdersQuery): Promise<{ items: OrderView[]; nextCursor: string | null }> {
    assertNotAuditor();
    const organizationId = getOrganizationId();
    const side = query.role === 'BUYER' ? 'organizationId' : 'supplierOrganizationId';
    const rows = await this.repository.listForCaller(query);
    if (rows.length > query.limit + 1) throw invalidOrderPage();

    // Each ID tightens the exclusive bound, including for the lookahead.
    let upperBound = query.cursor || undefined; // listForCaller treats an empty cursor as absent.
    for (const row of rows) {
      if (
        row[side] !== organizationId ||
        (query.status !== undefined && row.status !== query.status) ||
        !hasBoundChildren(row) ||
        (upperBound !== undefined && row.id >= upperBound)
      ) {
        throw invalidOrderPage();
      }
      upperBound = row.id;
    }
    const visible = rows.slice(0, query.limit);
    return {
      items: visible.map(projectVerifiedOrder),
      nextCursor: rows.length > query.limit ? (visible.at(-1)?.id ?? null) : null,
    };
  }

  // =========================================================================
  // Commands from the two parties
  // =========================================================================

  /** The supplier accepts the order. */
  async confirm(orderId: string, record?: RecordResponse<OrderView>): Promise<OrderView> {
    return this.transition(orderId, 'CONFIRMED', {
      record,
      from: COMMAND_FROM.CONFIRM,
      authorise: COMMAND_AUTHORISATION.confirm,
      apply: async (tx, order) => {
        // The order row is scoped to the **buyer** (ADR-037 § 8) and the actor
        // here is the seller, so this write crosses the guard with its reason.
        // `assertSupplier` above has already established which seller.
        await runUnscoped('the supplier accepts an order the buyer owns', () =>
          tx.order.update({
            where: { id: order.id },
            data: { status: 'CONFIRMED', confirmedAt: new Date() },
          }),
        );
        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.ORDER_CONFIRMED,
          aggregateId: order.id,
          organizationId: order.organizationId,
          payload: {
            orderId: order.id,
            buyerOrganizationId: order.organizationId,
            supplierOrganizationId: order.supplierOrganizationId,
            confirmedAt: new Date().toISOString(),
          },
        });
      },
    });
  }

  /**
   * The supplier records delivery.
   *
   * The resulting state is `AWAITING_RECEIPT_CONFIRMATION`, not "fulfilled":
   * what matters next is that the platform is waiting for the buyer, and
   * nothing here releases money (ADR-038 § 2).
   */
  async fulfill(
    orderId: string,
    dto: FulfillOrderDto,
    record?: RecordResponse<OrderView>,
  ): Promise<OrderView> {
    const context = getContext();
    const fulfilledAt = new Date();
    const receiptDueAt = new Date(
      fulfilledAt.getTime() + this.env.MARKETPLACE_RECEIPT_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    );

    return this.transition(orderId, 'AWAITING_RECEIPT_CONFIRMATION', {
      record,
      from: COMMAND_FROM.FULFILL,
      authorise: COMMAND_AUTHORISATION.fulfill,
      apply: async (tx, order) => {
        const expected: Fulfillment = {
          id: newId(ID_PREFIX.fulfillment),
          organizationId: order.organizationId,
          orderId: order.id,
          trackingReference: dto.trackingReference ?? null,
          note: dto.note ?? null,
          fulfilledAt,
          fulfilledBy: context.userId ?? SERVICE_NAME,
          fulfilledByOrganizationId: order.supplierOrganizationId,
        };
        // Keep the intended instant independent of the mutable Date passed to Prisma.
        const persisted = await runUnscoped(
          'a fulfilment is filed under the order it belongs to',
          () =>
            tx.fulfillment.create({ data: { ...expected, fulfilledAt: new Date(fulfilledAt) } }),
        );
        assertPersistedFulfillment(persisted, expected);

        await runUnscoped('the supplier records delivery on an order the buyer owns', () =>
          tx.order.update({
            where: { id: order.id },
            data: { status: 'AWAITING_RECEIPT_CONFIRMATION', fulfilledAt },
          }),
        );

        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.ORDER_FULFILLED,
          aggregateId: order.id,
          organizationId: order.organizationId,
          payload: {
            orderId: order.id,
            fulfillmentId: expected.id,
            buyerOrganizationId: order.organizationId,
            supplierOrganizationId: order.supplierOrganizationId,
            trackingReference: expected.trackingReference,
            fulfilledAt: fulfilledAt.toISOString(),
            receiptDueAt: receiptDueAt.toISOString(),
          },
        });
      },
    });
  }

  /**
   * The buyer confirms receipt — the only fact that permits settlement.
   *
   * Only the buying organization may do it. Not the supplier, who would be
   * confirming their own delivery; not a platform operator, who was not there
   * (ADR-038 § 5).
   */
  async confirmReceipt(
    orderId: string,
    _dto: ConfirmReceiptDto,
    record?: RecordResponse<OrderView>,
  ): Promise<OrderView> {
    const context = getContext();
    const confirmedAt = new Date();

    return this.transition(orderId, 'RECEIPT_CONFIRMED', {
      record,
      // Never from DISPUTED. That edge belongs to `resolveDispute` and to a
      // platform operator; a buyer travelling it would be resolving their own
      // dispute in their own favour.
      from: COMMAND_FROM.CONFIRM_RECEIPT,
      authorise: async (order) => {
        COMMAND_AUTHORISATION.confirmReceipt(order);
        await this.economic.assertSimulated(order.organizationId);
      },
      apply: async (tx, order) => {
        await tx.order.update({
          where: { id: order.id },
          data: {
            status: 'RECEIPT_CONFIRMED',
            receiptConfirmedAt: confirmedAt,
            receiptConfirmedBy: context.userId ?? SERVICE_NAME,
          },
        });

        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.ORDER_RECEIPT_CONFIRMED,
          aggregateId: order.id,
          organizationId: order.organizationId,
          payload: {
            orderId: order.id,
            buyerOrganizationId: order.organizationId,
            supplierOrganizationId: order.supplierOrganizationId,
            totalAmountMinor: order.totalAmountMinor.toString(),
            currency: order.currency,
            confirmedBy: context.userId ?? SERVICE_NAME,
            confirmedAt: confirmedAt.toISOString(),
          },
        });
      },
    });
  }

  /** A dispute stops settlement completely, on both sides (ADR-040 § 5). */
  async raiseDispute(
    orderId: string,
    dto: RaiseDisputeDto,
    record?: RecordResponse<OrderView>,
  ): Promise<OrderView> {
    const context = getContext();

    const view = await this.transition(orderId, 'DISPUTED', {
      record,
      // Where the dispute finds the order is recorded on its row by the
      // database (`trg_order_dispute_origin`), from the order as it stands
      // under this lock — the status an operator's SETTLE resumes (D-083).
      from: COMMAND_FROM.RAISE_DISPUTE,
      authorise: COMMAND_AUTHORISATION.raiseDispute,
      apply: async (tx, order) => {
        const disputeId = newId(ID_PREFIX.dispute);
        const raisedBy = context.userId ?? SERVICE_NAME;
        const { reason } = dto;
        await createOpenDispute(tx, order, disputeId, reason, raisedBy);

        await tx.order.update({ where: { id: order.id }, data: { status: 'DISPUTED' } });

        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.ORDER_DISPUTED,
          aggregateId: order.id,
          organizationId: order.organizationId,
          payload: {
            orderId: order.id,
            disputeId,
            buyerOrganizationId: order.organizationId,
            supplierOrganizationId: order.supplierOrganizationId,
            reason,
            raisedBy,
            raisedAt: new Date().toISOString(),
          },
        });
        return { disputeId };
      },
    });

    disputesRaisedTotal.inc({ service: SERVICE_NAME });
    return view;
  }

  /**
   * A platform operator decides a dispute.
   *
   * The outcome re-enters the normal path rather than jumping to an end state.
   * `REFUND` moves the order to `CANCELLING` so the saga compensates. `SETTLE`
   * resumes the order where the dispute found it (D-083): a dispute raised
   * after the buyer confirmed receipt returns it to `RECEIPT_CONFIRMED`, and
   * the saga settles; one raised before — `FUNDS_HELD`, `CONFIRMED`,
   * `AWAITING_RECEIPT_CONFIRMATION` — returns it there, and the order goes on
   * exactly as it would have: the supplier still accepts and delivers, and
   * settlement still waits for the buyer's confirmation. A SETTLE is never a
   * receipt; it used to be written as one, with nobody's confirmation behind
   * it, and the order then could not settle (marketplace audit F1).
   *
   * The decision names the dispute it decides (`dto.disputeId`) and is
   * refused, `409 CONFLICT` with `details[].code` `DISPUTE_DECISION_STALE`,
   * unless that dispute is the one the order holds now: a form drawn for
   * dispute A never decides dispute B raised since. While an order is
   * DISPUTED nothing but this decision moves it, so the open dispute's
   * identity is the order's state as the operator saw it.
   *
   * Origin and destination are read under the order's row lock, after the
   * authority to decide and the source state are checked, and written in the
   * same transaction as the decision, its history row and its event. Neither
   * outcome moves money here — but each decides that money moves, on the
   * buyer's books, so a union administrator decides only for a buyer within
   * its union's subtree ({@link assertDisputeResolver}, docs/24 Q-136).
   */
  async resolveDispute(
    orderId: string,
    dto: ResolveDisputeDto,
    record?: RecordResponse<OrderView>,
  ): Promise<OrderView> {
    const context = getContext();
    const resolvedAt = new Date();
    let authority: DisputeAuthority | undefined;

    const view = await this.transition(
      orderId,
      async (tx, order) => {
        // The dispute the order holds now, read under the order's lock: a new
        // one is raised only under that lock too, so it cannot appear between
        // this read and the write below.
        const open = await runUnscoped(
          'an operator resolves the dispute open on either party’s order',
          () =>
            // The one OPEN dispute (`uq_dispute_one_open_per_order`), by status.
            tx.orderDispute.findFirst({
              where: { orderId: order.id, status: 'OPEN' },
              select: { id: true, raisedFromStatus: true },
            }),
        );
        if (open?.id !== dto.disputeId) throw staleDisputeDecision();
        return dto.outcome === 'REFUND'
          ? 'CANCELLING'
          : settledBackTo(order, open.raisedFromStatus);
      },
      {
        record,
        // The mirror of the restriction on `confirmReceipt`: an operator
        // resolves a dispute, and there is nothing to resolve on an order that
        // has none.
        from: COMMAND_FROM.RESOLVE_DISPUTE,
        authorise: async (order) => {
          // Check authority before contacting economic-service as the buyer.
          await COMMAND_AUTHORISATION.resolveDispute(order, this.hierarchy);
          await this.economic.assertSimulated(order.organizationId);
          // The order lock cannot prevent a hierarchy change during the probe.
          // Decide and audit against the latest answer (only a subtree check
          // calls organization-service).
          authority = await COMMAND_AUTHORISATION.resolveDispute(order, this.hierarchy);
          // After the authority check, so nobody unauthorised learns anything:
          // an order that holds no dispute holds not the one this decision
          // names either — already decided by someone else, or never raised.
          // The same typed refusal as a newer dispute, never a state error.
          if (order.status !== 'DISPUTED') throw staleDisputeDecision();
        },
        apply: async (tx, order, target) => {
          await runUnscoped('an operator resolves a dispute on either party’s order', () =>
            tx.orderDispute.update({
              where: { id: dto.disputeId },
              data: {
                status: dto.outcome === 'SETTLE' ? 'RESOLVED_SETTLE' : 'RESOLVED_REFUND',
                resolution: dto.resolution,
                // Chosen by the operator, never derived from `resolution`
                // (ADR-052 § 4 rule 14).
                responsibility: dto.responsibility,
                resolvedAt,
                resolvedBy: context.userId ?? SERVICE_NAME,
              },
            }),
          );

          await runUnscoped('an operator resolves a dispute on either party’s order', () =>
            tx.order.update({
              where: { id: order.id },
              // The status only: no receipt is written here. A dispute raised
              // after receipt returns to the evidence the buyer recorded; one
              // raised before it returns to waiting for it.
              data:
                target === 'CANCELLING'
                  ? {
                      status: target,
                      cancellationReason: dto.resolution,
                      // Propagated from the dispute's own structured
                      // attribution — not re-decided and not parsed from text.
                      cancellationCause: dto.responsibility,
                    }
                  : { status: target },
            }),
          );

          await this.events.enqueue(tx, {
            eventName: MARKETPLACE_EVENTS.ORDER_DISPUTE_RESOLVED,
            aggregateId: order.id,
            organizationId: order.organizationId,
            payload: {
              orderId: order.id,
              disputeId: dto.disputeId,
              buyerOrganizationId: order.organizationId,
              supplierOrganizationId: order.supplierOrganizationId,
              outcome: dto.outcome,
              orderStatus: target,
              responsibility: dto.responsibility,
              resolvedBy: context.userId ?? SERVICE_NAME,
              resolvedAt: resolvedAt.toISOString(),
            },
          });
        },
        reason: dto.resolution,
      },
    );
    if (authority) recordDisputeDecision(orderId, dto.outcome, authority);
    return view;
  }

  /** The buyer cancels. Compensation is the saga's job, not this method's. */
  async cancel(
    orderId: string,
    dto: CancelOrderDto,
    record?: RecordResponse<OrderView>,
  ): Promise<OrderView> {
    return this.transition(orderId, 'CANCELLING', {
      record,
      // Narrower than the transition table, for the same reason
      // `confirmReceipt` is. `ORDER_TRANSITIONS` has `DISPUTED → CANCELLING`
      // because a platform operator's `ResolveDispute(REFUND)` travels it
      // (ADR-038). Without this list the buyer's own `CancelOrder` travelled
      // it too: the party who raised the dispute could end it by cancelling,
      // the saga would refund the escrow, and a supplier who had delivered
      // would go unpaid. Leaving a dispute is the operator's decision, whichever
      // exit it takes.
      from: COMMAND_FROM.CANCEL,
      authorise: async (order) => {
        COMMAND_AUTHORISATION.cancel(order);
        await this.economic.assertSimulated(order.organizationId);
      },
      apply: async (tx, order) => {
        await tx.order.update({
          where: { id: order.id },
          data: {
            status: 'CANCELLING',
            cancellationReason: dto.reason,
            // The buyer's own self-service cancellation, with no dispute and
            // no operator ruling — never the supplier's fault (ADR-052 § 4
            // rule 13). Fixed by which command this is, not read from
            // `dto.reason` (rule 14).
            cancellationCause: 'BUYER',
          },
        });
      },
      reason: dto.reason,
    });
  }

  /** A buyer reviews a completed order. One review per order. */
  async submitReview(
    orderId: string,
    dto: SubmitReviewDto,
    record?: RecordResponse<{ id: string; rating: number }>,
  ): Promise<{ id: string; rating: number }> {
    const context = getContext();

    return this.prisma.transaction(async (tx) => {
      const order = await this.repository.lockOrder(tx, orderId);
      if (order.id !== orderId) throw invalidReplay();
      // As in `transition()`: a stranger learns nothing, a party learns why.
      assertOrderVisible(order);
      COMMAND_AUTHORISATION.review(order);

      if (!COMMAND_FROM.REVIEW.includes(order.status)) {
        // `docs/17`: a review is only possible after a completed order. A
        // rating on an order that was never delivered would be a rating of
        // nothing.
        orderRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'REVIEW_BEFORE_COMPLETION' });
        throw RastaError.businessRule('Only a completed order may be reviewed', {
          orderId,
          status: order.status,
        });
      }

      const expected = expectedReview(
        newId(ID_PREFIX.review),
        order,
        dto,
        context.userId ?? SERVICE_NAME,
      );
      // Keep the intended values independent of any mutation of the insert arguments.
      const persisted = await runUnscoped('a review is filed under the order it belongs to', () =>
        tx.review.create({ data: { ...expected } }),
      );
      assertPersistedReview(persisted, expected);

      const {
        id: reviewId,
        organizationId,
        supplierOrganizationId,
        rating,
        qualityRating,
      } = expected;
      await this.events.enqueue(tx, {
        eventName: MARKETPLACE_EVENTS.REVIEW_SUBMITTED,
        aggregateId: reviewId,
        organizationId,
        payload: {
          reviewId,
          orderId,
          buyerOrganizationId: organizationId,
          supplierOrganizationId,
          rating,
          ...(qualityRating !== null ? { qualityRating } : {}),
          submittedAt: new Date().toISOString(),
        },
      });

      const review = { id: reviewId, rating };
      await record?.(tx, review);
      return review;
    });
  }

  // =========================================================================
  // Transitions the saga drives
  // =========================================================================

  /**
   * The obligation exists and the money is held.
   *
   * Returns `CANCELLING` instead of refusing when the buyer cancelled while
   * the hold was being placed. The money is held either way, so the
   * transaction id is recorded on the order in both cases, and the saga
   * compensates. Refusing here used to send the saga into its "nothing has
   * moved" branch, which tried `CANCELLING -> FAILED`, failed on that too, and
   * left the order stuck in `CANCELLING` with the buyer's funds held.
   *
   * A retry is recognised by its step record and, failing that, by the
   * obligation itself: `economic_transaction_id` is unique and written only
   * here, so an order carrying this transaction has had this hold recorded,
   * whatever a party has done to it since (D-053).
   */
  async markFundsHeld(
    orderId: string,
    transactionId: string,
    saga: SagaStep,
  ): Promise<OrderStatus> {
    const recordHold = async (
      tx: ExtendedPrismaClient,
      order: LockedOrderRow,
      status: 'FUNDS_HELD' | 'CANCELLING',
    ) => {
      await runUnscoped('the saga records the hold on an order on behalf of neither party', () =>
        tx.order.update({
          where: { id: order.id },
          data: { status, economicTransactionId: transactionId },
        }),
      );

      // The audit record of the hold (L7-14), in the same transaction. Only
      // the write that first records this obligation announces it: a Temporal
      // retry of the yielding branch re-runs this with the id already stored.
      if (order.economicTransactionId === transactionId) return;
      await this.events.enqueue(tx, {
        eventName: MARKETPLACE_EVENTS.ORDER_FUNDS_HELD,
        aggregateId: order.id,
        organizationId: order.organizationId,
        payload: {
          ...this.partiesOf(order),
          transactionId,
          status,
          heldAt: new Date().toISOString(),
        },
      });
    };

    return this.systemTransition(orderId, 'FUNDS_HELD', saga, {
      activity: 'markFundsHeld',
      from: ['PENDING'],
      apply: (tx, order) => recordHold(tx, order, 'FUNDS_HELD'),
      yieldTo: ['CANCELLING'],
      onYield: (tx, order) => recordHold(tx, order, 'CANCELLING'),
      appliedTo: (order) => order.economicTransactionId === transactionId,
    });
  }

  /**
   * The obligation could not be created — usually an empty wallet.
   *
   * Returns `CANCELLING` without changing anything when the buyer cancelled
   * first: that order did not fail, it was cancelled, and the saga closes it
   * as cancelled. Nothing was held, so there is nothing to refund.
   */
  async markFailed(orderId: string, reason: string, saga: SagaStep): Promise<OrderStatus> {
    return this.systemTransition(orderId, 'FAILED', saga, {
      activity: 'markFailed',
      from: ['PENDING'],
      yieldTo: ['CANCELLING'],
      reason,
      apply: async (tx, order) => {
        await tx.order.update({
          where: { id: order.id, organizationId: order.organizationId },
          data: { status: 'FAILED', failureReason: reason },
        });
        // No reason on the wire: it is economic-service's refusal text. It
        // stays on the row, behind the API (L7-14).
        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.ORDER_FAILED,
          aggregateId: order.id,
          organizationId: order.organizationId,
          payload: { ...this.partiesOf(order), failedAt: new Date().toISOString() },
        });
        await this.releaseUnfulfilledReservation(tx, order);
      },
    });
  }

  /**
   * Settlement is about to be attempted.
   *
   * Returns `DISPUTED` without changing anything when a dispute committed
   * after the saga last looked. The saga then goes back to waiting on the
   * dispute rather than treating the refusal as a failed settlement attempt.
   *
   * Returns `CANCELLING` the same way when that dispute has since been
   * resolved as a refund: the saga reads the order and compensates. Reached
   * when the step runs late — a retry whose first attempt yielded on a worker
   * older than its record, or a worker down while the dispute was decided —
   * and refusing it ended the saga with the funds held (D-053).
   */
  async markSettling(orderId: string, saga: SagaStep): Promise<OrderStatus> {
    return this.systemTransition(orderId, 'SETTLING', saga, {
      activity: 'markSettling',
      from: ['RECEIPT_CONFIRMED'],
      yieldTo: ['DISPUTED', 'CANCELLING'],
      apply: async (tx, order) => {
        await runUnscoped('the saga records that settlement is in flight', () =>
          tx.order.update({ where: { id: order.id }, data: { status: 'SETTLING' } }),
        );
        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.ORDER_SETTLEMENT_STARTED,
          aggregateId: order.id,
          organizationId: order.organizationId,
          payload: { ...this.partiesOf(order), startedAt: new Date().toISOString() },
        });
      },
    });
  }

  /**
   * A settlement attempt failed; the order is still authorised.
   *
   * **From `SETTLING` only.** The transition table also has
   * `DISPUTED -> RECEIPT_CONFIRMED`, but that edge belongs to an operator's
   * `resolveDispute(SETTLE)`. Borrowed by this command, a dispute that
   * committed between the saga's check and `markSettling` was erased: the
   * refused `markSettling` counted as a failed attempt, and this call then
   * moved the order out of `DISPUTED` with nobody having decided anything.
   */
  async markSettlementFailed(orderId: string, saga: SagaStep): Promise<OrderStatus> {
    return this.systemTransition(orderId, 'RECEIPT_CONFIRMED', saga, {
      activity: 'markSettlementFailed',
      from: ['SETTLING'],
      apply: async (tx, order) => {
        await runUnscoped('the saga returns an order whose settlement attempt failed', () =>
          tx.order.update({ where: { id: order.id }, data: { status: 'RECEIPT_CONFIRMED' } }),
        );
        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.ORDER_SETTLEMENT_FAILED,
          aggregateId: order.id,
          organizationId: order.organizationId,
          payload: { ...this.partiesOf(order), failedAt: new Date().toISOString() },
        });
      },
    });
  }

  /**
   * economic-service has the obligation DISPUTED, and the saga authorised it
   * first: the order is disputed too, with the objection economic-service
   * holds (D-053; Codex on #287 round 4, finding 2).
   *
   * Someone with authority over the transaction disputed it there rather than
   * here, after the saga's authorisation committed. Settlement is refused for
   * as long as the dispute stands, so trying it only spends the saga's
   * attempts and ends it with the funds held. As the order's own dispute,
   * it takes the path every dispute takes: the saga mirrors it (economic
   * already holds it, with these words), waits, and mirrors an operator's
   * decision back — `SETTLE` settles, `REFUND` refunds.
   *
   * **From `RECEIPT_CONFIRMED` only**, the state the saga authorises and
   * returns a failed settlement attempt to. An order a party disputed here
   * meanwhile is already `DISPUTED`, and keeps that dispute; one whose dispute
   * an operator has since resolved as a refund is `CANCELLING`, and the step
   * yields to it — the saga refunds.
   *
   * **Returns the dispute it filed**, recorded with the step (Codex on #318
   * round 1, finding 1). economic-service already holds it, so the saga counts
   * it as mirrored from the moment it exists, not from the moment it next
   * reads the order DISPUTED. An operator can decide it before that read; the
   * saga then still mirrors that decision back, rather than finding economic
   * DISPUTED again and filing a second dispute over the same objection. Null
   * when the step filed nothing: it yielded, or a party's dispute was there.
   *
   * **Recorded with economic-service's identity of the dispute it takes**
   * (`economicDisputeId`, read with `reason`), and answered with it: the pair
   * is what the saga resolves by — this order's dispute, decided here, is that
   * one there and no other raised since (Codex on #318 round 2, N1). Null when
   * the step filed nothing, or economic-service gave no identity.
   */
  async markObligationDisputed(
    orderId: string,
    reason: string,
    saga: SagaStep,
    economicDisputeId: string | null = null,
  ): Promise<{ status: OrderStatus; disputeId: string | null; economicDisputeId: string | null }> {
    const disputeId = newId(ID_PREFIX.dispute);
    const { status, detail } = await this.systemStep(orderId, 'DISPUTED', saga, {
      activity: 'markObligationDisputed',
      from: ['RECEIPT_CONFIRMED'],
      yieldTo: ['CANCELLING'],
      reason: 'The obligation was disputed in economic-service',
      movedWith: economicDisputeId === null ? { disputeId } : { disputeId, economicDisputeId },
      apply: async (tx, order) => {
        await createOpenDispute(tx, order, disputeId, reason, ECONOMIC_SERVICE);
        // With the dispute, not after it: economic-service already holds it, and a
        // saga that died between the two would leave it on no record (FU-104).
        await this.repository.openSagaCall(
          tx,
          { id: order.id, organizationId: order.organizationId },
          'resolveObligationDispute',
          disputeId,
          saga,
        );
        await runUnscoped(
          'the saga records the dispute on an order on behalf of neither party',
          () => tx.order.update({ where: { id: order.id }, data: { status: 'DISPUTED' } }),
        );
        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.ORDER_DISPUTED,
          aggregateId: order.id,
          organizationId: order.organizationId,
          payload: {
            orderId: order.id,
            disputeId,
            buyerOrganizationId: order.organizationId,
            supplierOrganizationId: order.supplierOrganizationId,
            reason,
            raisedBy: ECONOMIC_SERVICE,
            raisedAt: new Date().toISOString(),
          },
        });
      },
    });
    return {
      status,
      disputeId: detail.disputeId ?? null,
      economicDisputeId: detail.economicDisputeId ?? null,
    };
  }

  /** Settlement succeeded. The only path to `COMPLETED`. */
  async markCompleted(
    orderId: string,
    settlement: {
      settlementId: string;
      commissionAmountMinor: string;
      netAmountMinor: string;
    },
    saga: SagaStep,
  ): Promise<OrderStatus> {
    return this.systemTransition(orderId, 'COMPLETED', saga, {
      activity: 'markCompleted',
      from: ['SETTLING'],
      apply: async (tx, order) => {
        const completedAt = new Date();
        await runUnscoped('the saga closes an order economic-service reported settled', () =>
          tx.order.update({
            where: { id: order.id },
            data: {
              status: 'COMPLETED',
              completedAt,
              economicSettlementId: settlement.settlementId,
            },
          }),
        );

        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.ORDER_COMPLETED,
          aggregateId: order.id,
          organizationId: order.organizationId,
          payload: {
            orderId: order.id,
            buyerOrganizationId: order.organizationId,
            supplierOrganizationId: order.supplierOrganizationId,
            totalAmountMinor: order.totalAmountMinor.toString(),
            // Echoed from economic-service, never computed here: this service
            // does not know a commission rate and must not appear to (ADR-040).
            commissionAmountMinor: settlement.commissionAmountMinor,
            netAmountMinor: settlement.netAmountMinor,
            currency: order.currency,
            settlementId: settlement.settlementId,
            completedAt: completedAt.toISOString(),
          },
        });
      },
    });
  }

  /**
   * Compensation finished, or there was nothing to compensate. Published only
   * after the refund, if one was owed, succeeded.
   */
  async markCancelled(orderId: string, reason: string, saga: SagaStep): Promise<OrderStatus> {
    return this.systemTransition(orderId, 'CANCELLED', saga, {
      activity: 'markCancelled',
      from: ['CANCELLING'],
      reason,
      apply: async (tx, order) => {
        const cancelledAt = new Date();
        await tx.order.update({
          where: { id: order.id, organizationId: order.organizationId },
          data: { status: 'CANCELLED', cancelledAt, cancellationReason: reason },
        });

        await this.releaseUnfulfilledReservation(tx, order);

        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.ORDER_CANCELLED,
          aggregateId: order.id,
          organizationId: order.organizationId,
          payload: {
            orderId: order.id,
            buyerOrganizationId: order.organizationId,
            supplierOrganizationId: order.supplierOrganizationId,
            totalAmountMinor: order.totalAmountMinor.toString(),
            currency: order.currency,
            reason,
            cancelledBy: getContext().callerService ?? SERVICE_NAME,
            cancelledAt: cancelledAt.toISOString(),
            // Fixed at `CANCELLING` by `cancel()` or `resolveDispute()`, never
            // parsed from `reason` (ADR-052 § 4 rule 14). `UNDETERMINED` is
            // the honest fallback for a row written before this column
            // existed — it excludes the order from a denominator, never
            // zeroes it (rule 13).
            cancellationCause: order.cancellationCause ?? 'UNDETERMINED',
          },
        });
      },
    });
  }

  /**
   * Called under the same order lock as fulfill(), which covers every line.
   * A refund cannot restock fulfilled goods. That requires an inspected inventory
   * disposition and a separate stock operation (ADR-048 § 4, Q-133).
   */
  private async releaseUnfulfilledReservation(
    tx: ExtendedPrismaClient,
    order: LockedOrderRow,
  ): Promise<void> {
    if (order.fulfilledAt !== null || order.receiptConfirmed) return;

    const where = { organizationId: order.organizationId, orderId: order.id };
    // A fulfillment record alone also rules out releasing the reservation.
    const fulfillment = await tx.fulfillment.findFirst({ where, select: { id: true } });
    if (fulfillment !== null) return;

    const lines = await tx.orderLine.findMany({
      where,
      select: { offerId: true, quantity: true },
      orderBy: { offerId: 'asc' },
    });
    await this.repository.restoreAvailability(tx, lines, order.supplierOrganizationId);
  }

  /**
   * Records that a window elapsed and the order is still waiting.
   *
   * **Moves no money and changes no state** (ADR-043). The history row has
   * `fromStatus === toStatus` and kind `REMINDER`, which the database enforces:
   * recording it as a transition would claim something happened that did not.
   *
   * Counted once per reminder, not once per attempt: a Temporal retry of a
   * reminder that committed finds its step record and changes nothing
   * (D-053). The next reminder is a different scheduled activity, so a
   * different step. A reminder counted before its record could exist is
   * recognised by its history row, written since the activity was scheduled:
   * the previous reminder is at least a day older.
   */
  async recordReminder(
    orderId: string,
    saga: SagaStep,
    expectedStage: ReminderStage,
  ): Promise<boolean> {
    const buyer = getOrganizationId();
    const outcome = await this.prisma.transaction(async (tx) => {
      const order = await this.repository.lockOrder(tx, orderId, buyer);
      if (order.organizationId !== buyer) throw RastaError.notFound('Order');
      const prior = await this.repository.findSagaStep(tx, order, saga, 'recordReminder');
      // A null result is a committed reminder from a worker that returned void.
      if (prior) return { recorded: prior.result === null || prior.result === true };

      // The workflow read may predate a transition. Persist the skip even if a
      // retry could see the original stage again. Old schedules with no stage
      // also fail closed.
      if (order.status !== expectedStage || !REMINDER_STAGES.includes(expectedStage)) {
        await this.repository.recordSagaStep(tx, order, saga, 'recordReminder', false);
        return { recorded: false };
      }

      const countedBefore = await this.repository.hasSagaHistorySince(tx, order, {
        kind: 'REMINDER',
        to: expectedStage,
        since: sagaWindowStart(saga),
      });
      if (!countedBefore) {
        await tx.order.update({
          where: { id: order.id, organizationId: buyer },
          data: { reminderCount: { increment: 1 }, lastReminderAt: new Date() },
        });
        await this.repository.recordHistory(tx, {
          orderId: order.id,
          organizationId: order.organizationId,
          kind: 'REMINDER',
          fromStatus: order.status,
          toStatus: order.status,
          reason: 'The configured window elapsed and the order is still waiting',
        });
      }
      await this.repository.recordSagaStep(tx, order, saga, 'recordReminder', true);
      return { recorded: true, incremented: !countedBefore };
    });
    if (outcome.incremented) {
      remindersRecordedTotal.inc({ service: SERVICE_NAME, status: expectedStage });
    }
    return outcome.recorded;
  }

  /**
   * Runs a saga step whose effect is in economic-service, once per scheduled
   * activity (D-053).
   *
   * economic-service keys each call on the order and replays its stored
   * answer to a repeat — for as long as it keeps that answer
   * (`ECONOMIC_IDEMPOTENCY_TTL_HOURS`). A retry that comes later, because the
   * worker was down for that long, would be judged against the transaction's
   * current state and refused. So the answer is also kept here, and a retry
   * that finds it does not call at all.
   *
   * Kept after the call, not with it: there is no transaction spanning two
   * services. A failure to keep it is logged and the answer still returned —
   * failing the step would report money that moved as money that did not —
   * and the retry, if one comes, is answered by economic-service's replay.
   */
  async onceForSaga<T>(
    order: { id: string; organizationId: string },
    saga: SagaStep,
    activity: SagaActivity,
    call: () => Promise<T>,
    reconcile?: () => Promise<{ result: T } | null>,
  ): Promise<T> {
    const recorded = await this.repository.findSagaStep(this.prisma.client, order, saga, activity);
    // Written below by this same activity from a value of type T, under a key
    // no other activity can hold (findSagaStep refuses a mismatch).
    if (recorded) return (recorded.result ?? undefined) as T;

    // Read-only evidence of a prior send survives a provider change. Even
    // a void answer is conclusive when wrapped in a result (D-138).
    const prior = await reconcile?.();
    let result: T;
    if (prior) {
      result = prior.result;
    } else {
      // A dispute freezes funds. Every other send, including a retry, must
      // still pass a fresh check for this buyer.
      if (activity !== 'disputeObligation')
        await this.economic.assertSimulated(order.organizationId);
      result = await call();
    }
    try {
      await this.repository.recordSagaStep(
        this.prisma.client,
        order,
        saga,
        activity,
        // The economic steps return plain records of strings, or nothing: JSON
        // is their own shape.
        result as Prisma.InputJsonValue | undefined,
      );
    } catch (error) {
      this.logger.warn(
        `Saga step ${activity} of order ${order.id} took effect but was not recorded ` +
          `(${error instanceof Error ? error.name : 'unknown error'}); a retry relies on economic-service's replay`,
      );
    }
    return result;
  }

  /**
   * Runs `fn` on the order as it stands, and keeps it so until `fn` has answered
   * (D-138): a saga step that asks another service for something a transition
   * here would forbid. A status that cannot change until the answer is in leaves
   * no gap between the check and the request. A dispute either commits first, and
   * `fn` reads it, or waits behind the request.
   *
   * Across a call, as an operator's decision is, so `fn`'s budget comes from the
   * commands waiting behind it (`ORDER_HOLD_SEND_DEADLINE_MS`). `fn` must not
   * use `this.prisma.client` for a write that needs this row's lock. Past its wait
   * it fails with nothing asked, and the activity's retry tries again.
   */
  async whileOrderHeld<T>(orderId: string, fn: (order: HeldOrderRow) => Promise<T>): Promise<T> {
    return this.prisma.client.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${ORDER_HOLD_WAIT_MS}ms`}, true)`;
        return fn(await this.repository.holdOrder(tx as ExtendedPrismaClient, orderId));
      },
      { timeout: ORDER_HOLD_TRANSACTION_MS },
    );
  }

  /**
   * See `OrderRepository.openSagaCall`.
   *
   * The record's foreign key takes a key-share lock on the order row, which a
   * transition's `lockOrder` (`FOR UPDATE`) blocks. For a call the saga sends
   * only from under the order's hold (`HELD_SAGA_CALLS`, D-138), the record is
   * therefore opened behind that same hold and its bounded wait, and committed
   * before anything is sent: behind a dispute in progress it waits for the
   * commit, which the hold then reads; past `ORDER_HOLD_WAIT_MS` it fails with
   * nothing opened or sent, and the activity's retry tries again (#836 with
   * #895). Unbounded, the record's wait outlasted the hold's and let a send out
   * after a transition that had held the row past it.
   */
  openSagaCall(
    order: { id: string; organizationId: string },
    operation: SagaActivity,
    subject: string,
    command: SagaStep,
  ): Promise<{ generation: number; started: boolean }> {
    if (!HELD_SAGA_CALLS.has(operation)) {
      return this.repository.openSagaCall(this.prisma.client, order, operation, subject, command);
    }
    return this.prisma.client.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${ORDER_HOLD_WAIT_MS}ms`}, true)`;
        await this.repository.holdOrder(tx as ExtendedPrismaClient, order.id);
        return this.repository.openSagaCall(
          tx as ExtendedPrismaClient,
          order,
          operation,
          subject,
          command,
        );
      },
      { timeout: ORDER_HOLD_TRANSACTION_MS },
    );
  }

  /** See `OrderRepository.confirmSagaCall`. */
  confirmSagaCall(
    order: { id: string; organizationId: string },
    operation: SagaActivity,
    subject: string,
    opening: { command: SagaStep; generation: number },
  ): Promise<void> {
    return this.repository.confirmSagaCall(this.prisma.client, order, operation, subject, opening);
  }

  /** See `OrderRepository.confirmSagaCallsOn`. */
  confirmSagaCallsOn(
    order: { id: string; organizationId: string },
    operations: readonly SagaActivity[],
    subject: string,
  ): Promise<void> {
    return this.repository.confirmSagaCallsOn(this.prisma.client, order, operations, subject);
  }

  /** See `OrderRepository.claimHoldSend`. */
  claimHoldSend(
    order: { id: string; organizationId: string },
    proposed: string | undefined,
  ): Promise<{ holdNotAfter: string | null; claims: number } | { closed: boolean }> {
    return this.repository.claimHoldSend(this.prisma.client, order, proposed);
  }

  /** See `OrderRepository.closeHoldSendsOnRefusal`. */
  closeHoldSendsOnRefusal(order: { id: string; organizationId: string }): Promise<boolean> {
    return this.repository.closeHoldSendsOnRefusal(this.prisma.client, order);
  }

  /** See `OrderRepository.closeHoldSendsIfNoneCanLand`. */
  closeHoldSendsIfNoneCanLand(
    order: { id: string; organizationId: string },
    marginMs: number,
  ): Promise<boolean> {
    return this.repository.closeHoldSendsIfNoneCanLand(this.prisma.client, order, marginMs);
  }

  /** What the saga needs to know to drive an order without re-reading it. */
  async describe(orderId: string): Promise<{
    id: string;
    status: OrderStatus;
    buyerOrganizationId: string;
    supplierOrganizationId: string;
    totalAmountMinor: string;
    currency: string;
    economicTransactionId: string | null;
    correlationId: string;
    /** The buyer's receipt is recorded: who confirmed it, and when. */
    receiptConfirmed: boolean;
  }> {
    const row = await this.repository.findForSaga(orderId);
    if (!row || row.id !== orderId) throw RastaError.notFound('Order', orderId);
    assertVerifiedLines(row);
    return {
      id: row.id,
      status: row.status,
      buyerOrganizationId: row.organizationId,
      supplierOrganizationId: row.supplierOrganizationId,
      totalAmountMinor: row.totalAmountMinor.toString(),
      currency: row.currency,
      economicTransactionId: row.economicTransactionId,
      correlationId: row.correlationId,
      receiptConfirmed: row.receiptConfirmedAt !== null && row.receiptConfirmedBy !== null,
    };
  }

  /**
   * What the saga acts on: the order as the database has it now (ADR-039).
   *
   * A signal only tells the saga to look. The decision, and every piece of
   * text passed on to economic-service, comes from here, so a signal that was
   * lost, repeated or sent to the wrong order can make the saga look sooner
   * but can never tell it something the order does not say.
   *
   * `mirroredDisputeId` is the dispute economic-service holds for the order
   * as far as the saga knows; its resolution is what the saga mirrors back.
   * It need not be the most recent one: an operator can decide it and a party
   * raise the next before the saga reads the order again.
   */
  async sagaView(
    orderId: string,
    mirroredDisputeId?: string,
  ): Promise<{
    status: OrderStatus;
    economicTransactionId: string | null;
    cancellationReason: string | null;
    /**
     * The order's OPEN dispute — one at most (`uq_dispute_one_open_per_order`) — or
     * null. Chosen by its status, never by when it was raised: with a clock
     * that went back, the latest-raised was an older, decided one (review of
     * #625 round 1, R2).
     */
    dispute: { id: string; reason: string; resolution: string | null } | null;
    /** `mirroredDisputeId`'s dispute on this order, when one was named. */
    mirroredDispute?: { id: string; resolution: string | null } | null;
    /** The hold's fence as any run left it (D-144). Absent from a read recorded before it. */
    holdNotAfter?: string | null;
    holdSendsClosed?: boolean;
    holdMayHaveSent?: boolean;
  }> {
    // One snapshot for all three reads: a resolution committing between them
    // would show the order DISPUTED with no OPEN dispute, and the saga stops
    // on that as inconsistent (review of #625 round 2's self-review). Read
    // only; it locks nothing and waits for nothing.
    const { row, dispute, mirroredDispute } = await this.prisma.client.$transaction(
      async (tx) => {
        const row = await this.repository.findForSaga(orderId, tx as ExtendedPrismaClient);
        if (!row || row.id !== orderId) throw RastaError.notFound('Order', orderId);
        assertVerifiedLines(row);
        const dispute = await runUnscoped('the saga reads the dispute on the order it drives', () =>
          tx.orderDispute.findFirst({
            where: { orderId: row.id, status: 'OPEN' },
            select: { id: true, reason: true, resolution: true },
          }),
        );
        const mirroredDispute =
          mirroredDisputeId === undefined
            ? undefined
            : await runUnscoped(
                'the saga reads the dispute it mirrored, on the order it drives',
                () =>
                  tx.orderDispute.findFirst({
                    where: { id: mirroredDisputeId, orderId: row.id },
                    select: { id: true, resolution: true },
                  }),
              );
        return { row, dispute, mirroredDispute };
      },
      { isolationLevel: 'RepeatableRead' },
    );

    return {
      status: row.status,
      economicTransactionId: row.economicTransactionId,
      cancellationReason: row.cancellationReason,
      dispute,
      ...(mirroredDispute === undefined ? {} : { mirroredDispute }),
      holdNotAfter: row.holdNotAfter?.toISOString() ?? null,
      holdSendsClosed: row.holdSendsClosedAt !== null,
      holdMayHaveSent: row.holdSendClaims > 0,
    };
  }

  // =========================================================================
  // Internals
  // =========================================================================

  /**
   * The shape every user-driven transition shares.
   *
   * Written once rather than per command, because the sequence — lock, check,
   * apply, record — is exactly the kind of thing that gets one step wrong when
   * it is repeated eight times.
   */
  private async transition(
    orderId: string,
    /**
     * Where the command takes the order — or, for a command whose destination
     * depends on the row, how to decide it: called under the row lock, after
     * the caller is authorised and the source state is checked, so the
     * decision and the write read the same row (`resolveDispute`, D-083).
     */
    to: OrderStatus | ((tx: ExtendedPrismaClient, order: LockedOrderRow) => Promise<OrderStatus>),
    handlers: {
      /** Stores the idempotent response, as the transaction's last statement. */
      record: RecordResponse<OrderView> | undefined;
      /** Awaited under the row lock, before the transition is checked or applied. */
      authorise: (order: LockedOrderRow) => unknown;
      apply: (
        tx: ExtendedPrismaClient,
        order: LockedOrderRow,
        to: OrderStatus,
      ) => Promise<void | { disputeId: string }>;
      reason?: string;
      /**
       * The states this particular command may be issued from.
       *
       * The transition table says which moves are legal; it does not say *who*
       * may make them, and two commands can legitimately target the same state
       * from different places. `DISPUTED → RECEIPT_CONFIRMED` exists for an
       * operator resolving a dispute — and without this restriction the buyer's
       * own `ConfirmReceipt` would travel the same edge, letting the party who
       * raised the dispute walk out of it and release the money. That is the
       * one invariant this service exists to keep, so the restriction is
       * declared per command rather than inferred.
       *
       * Required (D-083): the edges out of DISPUTED now lead back to every
       * pre-receipt status, and a command that named no source states would
       * travel them — the supplier's `confirm` resuming a disputed order. Only
       * `resolveDispute` names DISPUTED.
       */
      from: readonly OrderStatus[];
    },
  ): Promise<OrderView> {
    let target: OrderStatus | undefined;
    const view = await this.prisma.transaction(async (tx) => {
      const order = await this.repository.lockOrder(tx, orderId);
      if (order.id !== orderId) throw invalidReplay();

      // Visibility before the party check, as `get()` does. `lockOrder` is
      // unscoped — the supplier must be able to reach the buyer's row — so
      // without this an organization that is neither party reached
      // `assertSupplier`/`assertBuyer` and was refused with **403**: an answer
      // that confirms the order exists, and whose message ("only the supplying
      // organization may…") says it has one. The controller promises 404 to a
      // stranger for exactly that reason. Either real party still passes here
      // and gets the 403 below when they try the other side's command — they
      // can already see the order, so 404 would be a lie to them.
      assertOrderVisible(order);
      await handlers.authorise(order);

      if (!handlers.from.includes(order.status)) {
        orderRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'WRONG_SOURCE_STATE' });
        throw RastaError.businessRule(
          `Order ${order.id} cannot take this command while it is ${order.status}`,
          { orderId: order.id, status: order.status },
        );
      }

      const destination = typeof to === 'function' ? await to(tx, order) : to;
      try {
        assertTransition(order.id, order.status, destination);
      } catch (error) {
        orderRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'ILLEGAL_TRANSITION' });
        throw error;
      }

      const created = await handlers.apply(tx, order, destination);

      await this.repository.recordHistory(tx, {
        orderId: order.id,
        organizationId: order.organizationId,
        kind: 'TRANSITION',
        fromStatus: order.status,
        toStatus: destination,
        reason: handlers.reason ?? null,
      });

      const loaded = await this.loadTransition(tx, order, destination);
      if (
        destination === 'DISPUTED' &&
        (!created?.disputeId || loaded.openDisputeId !== created.disputeId)
      )
        throw invalidReplay();
      // Complete the claim with the snapshot read under this transaction's order lock.
      await handlers.record?.(tx, loaded, transitionResult(loaded, order, created?.disputeId));
      target = destination;
      return loaded;
    });

    if (target) orderTransitionsTotal.inc({ service: SERVICE_NAME, to: target });
    return view;
  }

  /**
   * A transition the saga performs, with no user in context.
   *
   * The authorisation step is absent rather than skipped: these are only
   * reachable from an activity inside this service's own process, and there is
   * no caller to check. What remains is the state machine, which is the part
   * that keeps a saga from settling an order twice.
   *
   * ## `from`: the table is not enough
   *
   * The table says which moves are legal, not which command may make them —
   * the lesson `transition()` records for the parties' commands. Each saga
   * step names the states it may leave, so a step can never borrow an edge
   * that exists for somebody else's decision.
   *
   * ## `yieldTo`: a party got there first
   *
   * The saga acts on what it last read, and a party's command can commit in
   * between. For a state a step lists in `yieldTo`, the step changes nothing
   * and returns the state it found, and the saga takes the path that state
   * calls for. Any other unexpected state is still refused.
   *
   * ## A retry answers what the first attempt answered (D-053)
   *
   * Temporal re-runs an activity whose completion it did not record — a worker
   * that crashed or shut down after the commit, a lost response — and by then
   * a party may have moved the order on. Recognising the retry by "the order
   * is already where this step sends it" stopped working at that moment: a
   * hold recorded, then confirmed by the supplier, then retried, was refused
   * `CONFIRMED -> FUNDS_HELD` as a business rule, and the saga failed with the
   * buyer's money held and nothing left to release it.
   *
   * So every outcome — moved, yielded or already there — is recorded under
   * the step's own key in the same transaction, and a retry that finds the
   * record returns it and does nothing else. The record is read under the
   * order's lock, so two attempts of one step cannot both act.
   *
   * ## A step older than its record (D-053, Codex on #283)
   *
   * A first attempt that ran on a worker older than `saga_step` left no
   * record, only its effect — and that effect includes the history row it
   * wrote in the same transaction. So a retry with no record that the order's
   * state would refuse looks for that row: this step's edge (`from` → `to`,
   * with its reason), written since Temporal first scheduled this activity.
   * Every edge a saga step takes is taken by that step alone, the workflow
   * runs one step at a time, and it waits on this one; so such a row is this
   * step's own. The same edge written by an earlier step is older than this
   * activity's scheduling by at least the settlement backoff (30 s), or is
   * an edge an order takes once; the allowance for clocks
   * (`SAGA_CLOCK_SKEW_MS`) is well inside that.
   *
   * Returns the order's status after the call — for a retry, after the first.
   */
  private async systemTransition(
    orderId: string,
    to: OrderStatus,
    saga: SagaStep,
    step: SystemStepOptions,
  ): Promise<OrderStatus> {
    return (await this.systemStep(orderId, to, saga, step)).status;
  }

  /**
   * `systemTransition`, with what the step recorded beside the status: its
   * `movedWith` when it moved the order — for a retry, when the first attempt
   * did — and nothing otherwise.
   */
  private async systemStep(
    orderId: string,
    to: OrderStatus,
    saga: SagaStep,
    step: SystemStepOptions,
  ): Promise<{ status: OrderStatus; detail: Record<string, string> }> {
    const outcome = await this.prisma.transaction(async (tx) => {
      const order = await this.repository.lockOrder(tx, orderId);

      const recorded = await this.repository.findSagaStep(tx, order, saga, step.activity);
      if (recorded) {
        return {
          status: recordedStatus(order.id, recorded.result),
          detail: recordedDetail(recorded.result),
          moved: false,
        };
      }

      const result = await this.applySystemStep(tx, order, to, saga, step);
      const detail = result.moved ? (step.movedWith ?? {}) : {};
      await this.repository.recordSagaStep(tx, order, saga, step.activity, {
        ...detail,
        status: result.status,
      });
      return { ...result, detail };
    });

    if (outcome.moved) orderTransitionsTotal.inc({ service: SERVICE_NAME, to });
    return { status: outcome.status, detail: outcome.detail };
  }

  /** The decision `systemTransition` records, taken under the order's lock. */
  private async applySystemStep(
    tx: ExtendedPrismaClient,
    order: LockedOrderRow,
    to: OrderStatus,
    saga: SagaStep,
    step: SystemStepOptions,
  ): Promise<{ status: OrderStatus; moved: boolean }> {
    if (order.status === to) {
      // Already there: a retry whose first attempt predates its record. Not an
      // error, and nothing to do.
      return { status: to, moved: false };
    }

    if (step.yieldTo?.includes(order.status)) {
      await step.onYield?.(tx, order);
      return { status: order.status, moved: false };
    }

    if (step.appliedTo?.(order)) return { status: order.status, moved: false };

    // Only for an order the step would refuse: from a state it acts on, it
    // acts. Never for a finished one: only a later saga step finishes an
    // order, and none runs while the saga waits on this one — so a replayed
    // command on a finished order is still refused as finished.
    const applied =
      !step.from.includes(order.status) &&
      !isTerminal(order.status) &&
      (await this.repository.hasSagaHistorySince(tx, order, {
        kind: 'TRANSITION',
        from: step.from,
        to,
        reason: step.reason ?? null,
        since: sagaWindowStart(saga),
      }));
    if (applied) {
      this.logger.log(
        `Saga step ${step.activity} of order ${order.id} was applied before its record existed; ` +
          `answering ${to} from the order's history`,
      );
      return { status: to, moved: false };
    }

    // The table first, so a finished order is refused as finished.
    assertTransition(order.id, order.status, to);
    if (!step.from.includes(order.status)) {
      orderRefusalsTotal.inc({ service: SERVICE_NAME, reason: 'WRONG_SOURCE_STATE' });
      throw RastaError.businessRule(
        `The order saga cannot move order ${order.id} from ${order.status} to ${to}`,
        { orderId: order.id, from: order.status, to },
      );
    }

    await step.apply(tx, order);

    await this.repository.recordHistory(tx, {
      orderId: order.id,
      organizationId: order.organizationId,
      kind: 'TRANSITION',
      fromStatus: order.status,
      toStatus: to,
      reason: step.reason ?? null,
    });
    return { status: to, moved: true };
  }

  /** The parties and amount every saga audit record names (L7-14). */
  private partiesOf(order: LockedOrderRow) {
    return {
      orderId: order.id,
      buyerOrganizationId: order.organizationId,
      supplierOrganizationId: order.supplierOrganizationId,
      totalAmountMinor: order.totalAmountMinor.toString(),
      currency: order.currency,
    };
  }

  private async loadTransition(
    tx: ExtendedPrismaClient,
    locked: LockedOrderRow,
    destination: OrderStatus,
  ): Promise<OrderView> {
    const row = await runUnscoped('either party may transition the locked buyer order', () =>
      tx.order.findUnique({
        where: { id: locked.id, organizationId: locked.organizationId },
        include: ORDER_VIEW_INCLUDE,
      }),
    );
    // Verify the raw row before projecting or recording it. A mismatch must
    // roll back the command, history and outbox together inside this transaction.
    if (
      !row ||
      row.id !== locked.id ||
      row.organizationId !== locked.organizationId ||
      row.supplierOrganizationId !== locked.supplierOrganizationId ||
      row.totalAmountMinor !== locked.totalAmountMinor ||
      row.currency !== locked.currency ||
      row.economicTransactionId !== locked.economicTransactionId ||
      row.status !== destination
    )
      throw invalidReplay();
    return toView(row);
  }
}

type PlacementRow = Prisma.OrderGetPayload<{ include: typeof ORDER_VIEW_INCLUDE }>;

// These defaults apply only inside the placing transaction. A committed
// order may already have progressed by the time its receipt is replayed.
const INITIAL_ORDER_FIELDS = {
  economicTransactionId: null,
  economicSettlementId: null,
  holdNotAfter: null,
  holdSendsClosedAt: null,
  sagaStartAttemptedAt: null,
  sagaStartDeliveredAt: null,
  sagaStartClaimToken: null,
  sagaStartClaimExpiresAt: null,
  reminderCount: 0,
  lastReminderAt: null,
  confirmedAt: null,
  fulfilledAt: null,
  receiptConfirmedAt: null,
  receiptConfirmedBy: null,
  completedAt: null,
  cancelledAt: null,
  cancellationReason: null,
  cancellationCause: null,
  failureReason: null,
  review: null,
} satisfies Partial<PlacementRow>;

function matchesSnapshot<T extends object>(row: T, expected: Partial<T>): boolean {
  return (Object.keys(expected) as (keyof T)[]).every((key) => {
    const actual = row[key];
    const value = expected[key];
    return value instanceof Date
      ? actual instanceof Date && actual.getTime() === value.getTime()
      : actual === value;
  });
}

function matchesPlacedLines(
  saved: PlacementRow['lines'],
  orderId: string,
  expected: readonly (PricedLine & { id: string; organizationId: string })[],
): boolean {
  if (!Array.isArray(saved) || saved.length !== expected.length) return false;
  // Relation order is unspecified. Consume each generated ID exactly once.
  const remaining = new Map(expected.map((line) => [line.id, line]));
  for (const line of saved) {
    const snapshot = remaining.get(line?.id);
    if (!snapshot || line.orderId !== orderId || !matchesSnapshot(line, snapshot)) return false;
    remaining.delete(line.id);
  }
  return remaining.size === 0;
}

/**
 * How far the clock that stamps order history may disagree with Temporal's,
 * which stamps an activity's scheduling (D-053).
 *
 * A history row a step wrote is newer than the step's scheduling; with clocks
 * that disagree it can read as slightly older, so the window opens this much
 * early. It must stay well below the shortest gap between two writes of the
 * same edge on one order — the settlement backoff, 30 s; reminders are days
 * apart.
 */
export const SAGA_CLOCK_SKEW_MS = 5_000;

/** Where a step's own history rows begin: its scheduling, less the clock allowance. */
function sagaWindowStart(saga: SagaStep): Date {
  return new Date(saga.scheduledAt.getTime() - SAGA_CLOCK_SKEW_MS);
}

/**
 * The status a recorded transition step returned. Written only by
 * `systemTransition`; anything else under its key is a broken invariant.
 */
function recordedStatus(orderId: string, result: Prisma.JsonValue): OrderStatus {
  const status =
    result !== null && typeof result === 'object' && !Array.isArray(result)
      ? result.status
      : undefined;
  if (typeof status === 'string' && Object.hasOwn(ORDER_TRANSITIONS, status)) {
    return status as OrderStatus;
  }
  throw new Error(`A saga step record of order ${orderId} holds no order status`);
}

/** What a recorded transition step kept beside its status: its `movedWith`. */
function recordedDetail(result: Prisma.JsonValue): Record<string, string> {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return {};
  return Object.fromEntries(
    Object.entries(result).filter(
      (entry): entry is [string, string] => entry[0] !== 'status' && typeof entry[1] === 'string',
    ),
  );
}

/** How one saga step moves the order (`systemTransition`). */
interface SystemStepOptions {
  activity: SagaActivity;
  from: readonly OrderStatus[];
  apply: (tx: ExtendedPrismaClient, order: LockedOrderRow) => Promise<unknown>;
  yieldTo?: readonly OrderStatus[];
  /** Runs inside the lock when the step yields. */
  onYield?: (tx: ExtendedPrismaClient, order: LockedOrderRow) => Promise<unknown>;
  /**
   * Recognises this step's own effect on an order that has moved on, for
   * a retry with no record: one whose first attempt ran before the record
   * existed. Only a step whose effect leaves a mark on the order nothing
   * else writes can say; every step also has its history row
   * (`hasSagaHistorySince`).
   */
  appliedTo?: (order: LockedOrderRow) => boolean;
  reason?: string;
  /**
   * Recorded with the status when the step moves the order, and answered to
   * a retry: what `apply` created that the saga goes on to name.
   */
  movedWith?: Record<string, string>;
}

type OrderRow = {
  id: string;
  status: OrderStatus;
  organizationId: string;
  supplierOrganizationId: string;
  totalAmountMinor: bigint;
  currency: string;
  economicTransactionId: string | null;
  economicSettlementId: string | null;
  reminderCount: number;
  lastReminderAt: Date | null;
  confirmedAt: Date | null;
  fulfilledAt: Date | null;
  receiptConfirmedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  cancellationReason: string | null;
  failureReason: string | null;
  createdAt: Date;
  placedBy: string;
  lines: (PricedLine & { id: string; orderId: string; organizationId: string })[];
  /**
   * Whether this order has been reviewed — `Review.orderId` is unique, so at
   * most one. Selected by **every** path that builds a view (both reads and
   * `load`, the read-back after a command), because `availableActions` offers
   * `REVIEW` only when it is absent: a path that forgot to select it would
   * read `undefined` as "no review" and offer a second one the unique
   * constraint then refuses. **Required** in this type for exactly that
   * reason: a query that forgets the include no longer typechecks, instead of
   * quietly offering a second review.
   */
  review: { id: string } | null;
  /** The open dispute, at most one ({@link ORDER_VIEW_INCLUDE}); required for the same reason. */
  disputes: { id: string }[];
};

function hasIdentifier(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

// Reconcile the original price snapshot before disclosure or use by the saga.
// Current offers may have changed since placement (ADR-037 § 5).
function hasVerifiedLines(
  row: Pick<
    OrderRow,
    'id' | 'organizationId' | 'supplierOrganizationId' | 'currency' | 'totalAmountMinor' | 'lines'
  >,
): boolean {
  if (
    !hasIdentifier(row.id) ||
    !hasIdentifier(row.organizationId) ||
    !hasIdentifier(row.supplierOrganizationId) ||
    row.organizationId === row.supplierOrganizationId ||
    !currencySchema.safeParse(row.currency).success ||
    typeof row.totalAmountMinor !== 'bigint' ||
    row.totalAmountMinor <= 0n ||
    row.totalAmountMinor > MAX_AMOUNT_MINOR ||
    !Array.isArray(row.lines) ||
    row.lines.length === 0 ||
    row.lines.length > MAX_ORDER_LINES
  )
    return false;

  const lineIds = new Set<string>();
  const offerIds = new Set<string>();
  let total = 0n;
  for (const line of row.lines) {
    if (
      !line ||
      line.orderId !== row.id ||
      line.organizationId !== row.organizationId ||
      !hasIdentifier(line.id) ||
      lineIds.has(line.id) ||
      !hasIdentifier(line.offerId) ||
      offerIds.has(line.offerId) ||
      !hasIdentifier(line.productId) ||
      line.currency !== row.currency ||
      !Number.isSafeInteger(line.quantity) ||
      line.quantity <= 0 ||
      line.quantity > MAX_ORDER_LINE_QUANTITY ||
      typeof line.unitPriceMinor !== 'bigint' ||
      line.unitPriceMinor <= 0n ||
      line.lineTotalMinor !== line.unitPriceMinor * BigInt(line.quantity)
    )
      return false;
    lineIds.add(line.id);
    offerIds.add(line.offerId);
    total += line.lineTotalMinor;
  }
  return total === row.totalAmountMinor;
}

function assertVerifiedLines(row: OrderRow): void {
  if (!hasVerifiedLines(row)) {
    throw new RastaError(ERROR_CODES.INTERNAL_ERROR, 'Order lines could not be verified');
  }
}

function invalidOrderPage(): RastaError {
  return new RastaError(ERROR_CODES.INTERNAL_ERROR, 'Order page could not be verified');
}

function hasBoundChildren(row: PartyOrderRow): boolean {
  const belongs = (child: { orderId: string; organizationId: string }): boolean =>
    child?.orderId === row.id && child.organizationId === row.organizationId;
  return (
    hasVerifiedLines(row) &&
    Array.isArray(row.disputes) &&
    row.disputes.length <= 1 &&
    row.disputes.every((dispute) => belongs(dispute) && dispute.status === 'OPEN') &&
    (row.review === null ||
      (belongs(row.review) && row.review.supplierOrganizationId === row.supplierOrganizationId))
  );
}

function priorStage(row: OrderRow): OrderStatus {
  if (row.receiptConfirmedAt) return 'RECEIPT_CONFIRMED';
  if (row.fulfilledAt) return 'AWAITING_RECEIPT_CONFIRMATION';
  if (row.confirmedAt) return 'CONFIRMED';
  return row.economicTransactionId ? 'FUNDS_HELD' : 'PENDING';
}

export function toView(row: OrderRow): OrderView {
  assertVerifiedLines(row);
  return projectVerifiedOrder(row);
}

function projectVerifiedOrder(row: OrderRow): OrderView {
  return {
    id: row.id,
    status: row.status,
    buyerOrganizationId: row.organizationId,
    supplierOrganizationId: row.supplierOrganizationId,
    totalAmountMinor: row.totalAmountMinor.toString(),
    currency: row.currency,
    lines: row.lines.map((line) => ({
      id: line.id,
      offerId: line.offerId,
      productId: line.productId,
      productName: line.productName,
      quantity: line.quantity,
      unitPriceMinor: line.unitPriceMinor.toString(),
      lineTotalMinor: line.lineTotalMinor.toString(),
      currency: line.currency,
      offerVersion: line.offerVersion,
    })),
    economicTransactionId: row.economicTransactionId,
    economicSettlementId: row.economicSettlementId,
    openDisputeId: row.disputes[0]?.id ?? null,
    // ADR-041: not `false`. A false says the check ran and failed.
    supplierQualification: 'UNAVAILABLE',
    reminderCount: row.reminderCount,
    lastReminderAt: row.lastReminderAt?.toISOString() ?? null,
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    fulfilledAt: row.fulfilledAt?.toISOString() ?? null,
    receiptConfirmedAt: row.receiptConfirmedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    cancellationReason: row.cancellationReason,
    failureReason: row.failureReason,
    createdAt: row.createdAt.toISOString(),
    placedBy: row.placedBy,
    // Computed per caller, from the request context — so the same order
    // answers differently to its buyer, its supplier and an operator, which
    // is the whole point. Not a permission check: every command re-checks its
    // own transition and its own `assert*` when it runs.
    availableActions: [
      ...availableOrderActions(
        { status: row.status, hasReview: row.review != null },
        viewerParties(row),
      ),
    ],
  };
}

/**
 * The closed reasons (`details[].code`, docs/06 § 6.7) a dispute decision is
 * refused for. Fixed words; no identifier, status or reason text in the
 * message or the log (S-09).
 */
export const DISPUTE_DECISION_REFUSALS = {
  /** The decision names a dispute the order no longer holds (or never did). */
  STALE: 'DISPUTE_DECISION_STALE',
  /**
   * SETTLE on a dispute whose origin is not recorded — raised before migration
   * 20261103130000 and not certain from the order's history. Resuming it
   * anywhere would be a guess; REFUND still decides it.
   */
  ORIGIN_UNKNOWN: 'DISPUTE_ORIGIN_UNKNOWN',
  /**
   * SETTLE on a dispute raised from RECEIPT_CONFIRMED where the order holds no
   * receipt — an order an earlier SETTLE left there without one. Returning it
   * would claim a receipt nobody confirmed; REFUND still decides it.
   */
  RECEIPT_EVIDENCE_MISSING: 'DISPUTE_RECEIPT_EVIDENCE_MISSING',
} as const;

function staleDisputeDecision(): RastaError {
  const message = 'This decision is about a dispute the order no longer holds; reload the order';
  return new RastaError(ERROR_CODES.CONFLICT, message, {
    details: [{ path: 'disputeId', code: DISPUTE_DECISION_REFUSALS.STALE, message }],
  });
}

function settleRefused(code: string, message: string): RastaError {
  return new RastaError(ERROR_CODES.BUSINESS_RULE_VIOLATION, message, {
    details: [{ path: 'outcome', code, message }],
  });
}

/**
 * Where SETTLE returns an order: where its dispute found it (D-083). Never a
 * receipt the buyer did not record, never a guess.
 */
function settledBackTo(order: LockedOrderRow, origin: OrderStatus | null): OrderStatus {
  if (origin === null || !DISPUTE_ORIGINS.includes(origin)) {
    throw settleRefused(
      DISPUTE_DECISION_REFUSALS.ORIGIN_UNKNOWN,
      'Where this dispute found the order is not recorded; it can be refunded, not settled',
    );
  }
  if (origin === 'RECEIPT_CONFIRMED' && !order.receiptConfirmed) {
    throw settleRefused(
      DISPUTE_DECISION_REFUSALS.RECEIPT_EVIDENCE_MISSING,
      'The order holds no confirmed receipt to return to; it can be refunded, not settled',
    );
  }
  return origin;
}
