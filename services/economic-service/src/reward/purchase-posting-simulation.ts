import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FactoryProvider } from '@nestjs/common';
import {
  eventEnvelopeSchema,
  ID_PREFIXES,
  isoDateTime,
  organizationIdSchema,
  prefixedIdSchema,
  userIdSchema,
} from '@rasta/contracts';
import { assertRolesAdmitted, RastaError, tryGetContext } from '@rasta/nest-common';
import { ulid } from 'ulid';
import { z } from 'zod';
import { SERVICE_NAME } from '../config/env';
import { moduleSelected } from '../config/province-profile';
import { ECONOMIC_EVENTS, settlementCompletedPayload } from '../events/events';
import type { SettlementReversalStatus, TransactionStatus } from '../generated/prisma';
import { settlementIdSchema } from '../settlement/dto';
import { invalidCursor } from '../shared/cursor';
import { createRewardRuleSchema } from './dto';
import {
  orderedPostingEvidence,
  type PostingEvidence,
  type PostingRange,
} from './fixture-posting-evidence';
import type { PurchasePointsDecision } from './purchase-points';
import { reservePurchasePoints } from './purchase-reservation';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';
import {
  readOwnedPurchaseByReversal,
  readPurchaseReversalCase,
  readPurchaseReversalGrants,
} from './purchase-reversal';
import {
  partialRefundReceipts,
  purchaseFixtureGrant,
  type PurchasePointsStatement,
  type PurchaseReconciliation,
  type PurchaseRefusal,
  PurchaseReversalSimulation,
  type ReversalReader,
} from './purchase-reversal-simulation';

const scopeSchema = z.strictObject({
  organizationId: organizationIdSchema,
  userId: userIdSchema,
  orderId: prefixedIdSchema(ID_PREFIXES.order),
});
type Scope = z.infer<typeof scopeSchema>;

export const purchaseStatementRequest = scopeSchema.pick({ orderId: true });
export const purchaseBreakdownRequest = purchaseStatementRequest.extend({
  includeLineRefs: z.boolean().optional(),
});
export const purchaseStatementRoles = [
  'SYSTEM_ADMIN',
  'UNION_ADMIN',
  'ORGANIZATION_ADMIN',
  'FLEET_MANAGER',
  'OPERATOR',
  'DRIVER',
] as const;
export type PersonalPurchaseStatement = {
  originalPoints: string;
  compensationPoints: string;
  netPoints: string;
};
export type PersonalPurchaseBreakdown = PersonalPurchaseStatement & {
  lines: (PersonalPurchaseStatement & { lineRef?: string })[];
};
export type PersonalPurchaseCompensationReceipt = PersonalPurchaseStatement & {
  readonly status: 'COMPENSATED';
  readonly receiptRef: string;
  lines: (PersonalPurchaseStatement & { lineRef: string })[];
};

const buyerSchema = scopeSchema.omit({ orderId: true });
export const purchaseHistoryDefaultLimit = 25;
export const purchaseHistoryMaxLimit = 100;
export const purchaseHistoryRequest = z.strictObject({
  cursor: scopeSchema.shape.orderId.optional(),
  limit: z.number().int().min(1).max(purchaseHistoryMaxLimit).prefault(purchaseHistoryDefaultLimit),
});
// Reconciliation and persisted recovery cursors always advance in posting order.
export const personalPurchaseHistoryRequest = purchaseHistoryRequest.extend({
  sortDir: z.enum(['asc', 'desc']).optional(),
  compensatedOnly: z.boolean().optional(),
});
export type PersonalPurchaseHistoryRequest = z.input<typeof personalPurchaseHistoryRequest>;
export type PersonalPurchaseHistory = {
  items: ({ orderId: string } & PersonalPurchaseStatement)[];
  nextCursor?: string;
};
export type PersonalPurchaseOutcomeRequest = z.input<typeof purchaseHistoryRequest>;
export type PersonalPurchaseOutcome =
  | { eligible: false; status: 'NO_ELIGIBLE_RULE'; addedPoints: '0' }
  | { eligible: true; status: 'REVERSED_BEFORE_AWARD'; addedPoints: '0' }
  | (PersonalPurchaseStatement & {
      eligible: true;
      grantCount: number;
      status: 'POSTED' | 'COMPENSATED';
      receiptRef?: string;
    });
export type PersonalPurchaseOutcomeItem = {
  orderId: string;
  outcome: PersonalPurchaseOutcome | null;
};
export type PersonalPurchaseOutcomePage = {
  items: { orderId: string; outcome: PersonalPurchaseOutcome }[];
  nextCursor?: string;
};
const reconciliationPage = buyerSchema.extend(purchaseHistoryRequest.shape);
const tenantPage = reconciliationPage.omit({ userId: true });
type PostingPage = z.infer<typeof reconciliationPage> | z.infer<typeof tenantPage>;
type PostingPosition = { buyer: number; tenant: number };
type BuyerPostings = {
  ids: string[];
  compensated: number[];
  compensatedGrants: Map<string, { orderId: string; points: bigint } | null>;
};
type ReconciliationResult = {
  items: ({ orderId: string } & PurchaseReconciliation)[];
  nextCursor?: string;
  /** Replay in the same SYSTEM scope before advancing. No cursor means the first page. */
  retryPage?: z.infer<typeof purchaseHistoryRequest>;
};

function buyerKey(organizationId: string, userId: string): string {
  return JSON.stringify([organizationId, userId]);
}

// Offsets can arrive out of posting order. Locate the same posting for insertion,
// replay and cursor validation without scanning the buyer's intervening orders.
function lowerBound(positions: readonly number[], target: number): number {
  let low = 0;
  let high = positions.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (positions[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function personalBuyer(): z.infer<typeof buyerSchema> {
  const caller = tryGetContext();
  if (caller?.authType !== 'USER' || caller.platformUserId !== true) throw RastaError.forbidden();
  assertRolesAdmitted(caller.roles, { required: purchaseStatementRoles });
  const { organizationId, userId } = caller;
  const buyer = buyerSchema.safeParse({ organizationId, userId });
  if (!buyer.success) throw RastaError.forbidden();
  return buyer.data;
}

function authorizedScope(scope: Scope): Scope | null {
  const parsed = scopeSchema.safeParse(scope);
  return parsed.success && canAccessPurchaseReservation(parsed.data.organizationId)
    ? parsed.data
    : null;
}

const source = z.strictObject({
  organizationId: organizationIdSchema,
  triggerEvent: z.literal('ORDER_COMPLETED'),
  sourceReference: scopeSchema.shape.orderId,
});
const ruleId = z.string().regex(/^\S+$/u);
const detail = z.strictObject({
  ruleId,
  points: createRewardRuleSchema.shape.points,
  periodKey: z.string().regex(/^\S+$/u),
});
const orderOrigin = z.strictObject({
  eventId: eventEnvelopeSchema.shape.eventId,
  completedAt: z.string().check(isoDateTime()),
});
type OrderOrigin = z.infer<typeof orderOrigin>;
const evidenceSchema = z.strictObject({
  settlementId: settlementIdSchema,
  orderOrigin: orderOrigin.optional(),
  decision: z.strictObject({
    eligible: z.literal(true),
    source,
    userId: userIdSchema,
    candidates: z.array(detail).nonempty(),
  }),
  evaluation: source.extend({
    origin: z.literal('EVENT'),
    outcome: z.literal('EVALUATED'),
    subjectUserId: userIdSchema,
    ruleIds: z.array(ruleId).nonempty(),
  }),
  details: z.array(detail).nonempty(),
});
const noRuleEvidence = evidenceSchema.extend({
  decision: z.strictObject({
    eligible: z.literal(false),
    reason: z.literal('NO_ELIGIBLE_RULE'),
  }),
  evaluation: evidenceSchema.shape.evaluation.extend({
    outcome: z.literal('NO_RULE'),
    ruleIds: z.tuple([]),
  }),
  details: z.tuple([]),
});

// Return the original verified reservePurchasePoints result together with its
// frozen evaluation and source-scoped detail rows. A preview alone cannot post.
type ReadFixture = (
  scope: Readonly<Scope>,
  settlement?: SettlementClaim,
) => Promise<{
  settlementId: string;
  decision: PurchasePointsDecision;
  orderOrigin?: OrderOrigin;
  evaluation: unknown;
  details: unknown;
} | null>;

const purchaseSchema = scopeSchema.extend({ settlementId: settlementIdSchema });
type Purchase = z.infer<typeof purchaseSchema>;
export const earlyRefund = purchaseSchema.omit({ userId: true }).extend({
  status: z.enum(['BEFORE_AWARD', 'MISSING_POSTING']),
});
export type EarlyRefund = z.infer<typeof earlyRefund>;

const settlementClaim = settlementCompletedPayload
  .extend({
    settlementId: settlementIdSchema,
    journalId: prefixedIdSchema(ID_PREFIXES.journal),
    transactionId: prefixedIdSchema(ID_PREFIXES.transaction),
    settledAt: z.string().check(isoDateTime()),
  })
  .strict();
type SettlementClaim = z.infer<typeof settlementClaim>;
// Internal, single-purchase fixture storage. Never accepted by deliver().
const fixtureCheckpoint = z.strictObject({
  purchase: purchaseSchema,
  claim: settlementClaim,
  orderOrigin: orderOrigin.optional(),
  details: z.array(detail).nonempty(),
  grants: z.array(purchaseFixtureGrant).nonempty(),
  offsets: z.array(z.strictObject({ grantId: purchaseFixtureGrant.shape.id, points: z.string() })),
  partialRefunds: partialRefundReceipts.optional(),
  compensationRef: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
type FixtureCheckpoint = z.infer<typeof fixtureCheckpoint>;
// Keep proof of a terminal non-award separate from the grant/offset stream.
// The posting count preserves interleaving without changing posting cursors.
const frozenEvidence = z.union([evidenceSchema, noRuleEvidence]);
const exclusion = fixtureCheckpoint.pick({ purchase: true, claim: true }).extend({
  afterPostings: z.number().int().nonnegative(),
});
const excludedCheckpoint = z.discriminatedUnion('status', [
  exclusion.extend({ status: z.literal('NO_ELIGIBLE_RULE'), evidence: noRuleEvidence }),
  exclusion.extend({ status: z.literal('REVERSED_BEFORE_AWARD'), evidence: evidenceSchema }),
]);
type ExcludedCheckpoint = z.infer<typeof excludedCheckpoint>;
const tenant = buyerSchema.pick({ organizationId: true });
const purchaseUsage = buyerSchema.extend({ ruleId, periodKey: detail.shape.periodKey });
const tenantCheckpoint = tenant.extend({
  postings: z.array(fixtureCheckpoint),
  excluded: z.array(excludedCheckpoint).nonempty().optional(),
});
type TenantCheckpoint = z.infer<typeof tenantCheckpoint>;

// These IDs have distinct domain prefixes. Buyers and rules may recur.
function uniquePosting(row: FixtureCheckpoint | ExcludedCheckpoint, seen: Set<string>): boolean {
  const { purchase, claim } = row;
  for (const id of [
    purchase.orderId,
    purchase.settlementId,
    claim.transactionId,
    claim.journalId,
    ...('grants' in row ? row.grants.map((grant) => grant.id) : []),
    ...('partialRefunds' in row
      ? (row.partialRefunds?.map((refund) => refund.reversalId) ?? [])
      : []),
  ]) {
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

const scopedCheckpoint = z.strictObject({ scope: purchaseSchema, checkpoint: z.unknown() });
const checkpointBatch = z.array(scopedCheckpoint).nonempty();
const settlementRoute = purchaseSchema.extend(
  settlementClaim.pick({ journalId: true, settledAt: true }).shape,
);
const economicDelivery = eventEnvelopeSchema.extend({
  producer: z.literal(SERVICE_NAME),
  tenantId: organizationIdSchema,
  eventVersion: z.literal(1),
});
export const purchaseSettlementDelivery = economicDelivery.extend({
  eventName: z.literal(ECONOMIC_EVENTS.SETTLEMENT_COMPLETED),
  aggregateType: z.literal('Settlement'),
  payload: settlementClaim,
});
// Local fixture signal only. Never accept a buyer, order or amount on a reversal:
// the economic case reader resolves the affected settlement in the SYSTEM tenant.
export const purchaseReversalSignal = economicDelivery.extend({
  eventName: z.literal('SETTLEMENT_REVERSAL_APPLIED'),
  aggregateType: z.literal('SettlementReversal'),
  payload: z.strictObject({ reversalId: z.string().min(1), status: z.literal('APPLIED') }),
});
const fixtureEvent = z.discriminatedUnion('eventName', [
  purchaseSettlementDelivery,
  purchaseReversalSignal,
]);
const noRule = Object.freeze({ status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' } as const);
export type PurchaseCompletionResult = { addedPoints: number } | typeof noRule | null;
type DeliveryResult = PurchaseCompletionResult | { compensatedGrants: number };
export interface DirectPurchaseDelivery {
  beforeAward(refund: EarlyRefund): void;
  refuse(reason: PurchaseRefusal['reason']): void;
}

function unconfirmed(direct?: DirectPurchaseDelivery): null {
  direct?.refuse('SOURCE_UNCONFIRMED');
  return null;
}

// Synchronous projection of the fixture's current verified economic evidence.
// As in purchase-reversal, cases are distinct statuses across all siblings.
// An explicit empty list means no cases. A failed lookup never means clear.
type ReadReversal = (purchase: Readonly<Purchase>) =>
  | (Purchase & {
      status: TransactionStatus;
      cases: readonly SettlementReversalStatus[];
      fullyReversed: boolean;
    })
  | null;

/** Only isolated owner readers. No rule evaluation or grant authority here. */
export interface PurchaseFixture {
  readFixture: ReadFixture;
  readReversal: ReadReversal;
  reversalDb: ReversalReader;
  resolveSettlement(
    organizationId: string,
    settlementId: string,
  ): Promise<(z.infer<typeof settlementRoute> & { claim: SettlementClaim }) | null>;
}

const reversalSchema = purchaseSchema.extend({
  status: z.enum(['SETTLED', 'PARTIALLY_REVERSED', 'REVERSED']),
  cases: z.array(z.enum(['APPLIED', 'REJECTED'])),
  fullyReversed: z.boolean(),
});

function postingState(
  purchase: Purchase,
  read: ReadReversal,
  direct?: DirectPurchaseDelivery,
): z.infer<typeof reversalSchema>['status'] | null {
  try {
    const row = reversalSchema.parse(read({ ...purchase }));
    if (
      row.organizationId !== purchase.organizationId ||
      row.userId !== purchase.userId ||
      row.orderId !== purchase.orderId ||
      row.settlementId !== purchase.settlementId ||
      new Set(row.cases).size !== row.cases.length ||
      row.cases.includes('APPLIED') !== (row.status !== 'SETTLED') ||
      (row.status === 'REVERSED') !== row.fullyReversed
    )
      return unconfirmed(direct);
    return row.status;
  } catch {
    return null;
  }
}

type Rules = ReadonlyMap<string, z.infer<typeof detail>>;

function frozenRules(
  { organizationId, userId, orderId, settlementId }: Purchase,
  evidence: z.infer<typeof frozenEvidence>,
): Rules | null {
  const { decision, evaluation, details } = evidence;
  if (
    evidence.settlementId !== settlementId ||
    evaluation.organizationId !== organizationId ||
    evaluation.subjectUserId !== userId ||
    evaluation.sourceReference !== orderId
  )
    return null;
  if (!decision.eligible) return new Map();
  const rules = new Map(details.map((row) => [row.ruleId, row]));
  const frozen = new Set(evaluation.ruleIds);
  if (
    decision.source.organizationId !== organizationId ||
    decision.userId !== userId ||
    decision.source.sourceReference !== orderId ||
    frozen.size !== evaluation.ruleIds.length ||
    frozen.size !== rules.size ||
    rules.size !== details.length ||
    details.some((row) => !frozen.has(row.ruleId)) ||
    !matches(rules, decision.candidates)
  )
    return null;
  return rules;
}

function matches(rules: Rules, rows: readonly z.infer<typeof detail>[]): boolean {
  if (new Set(rows.map((row) => row.ruleId)).size !== rules.size || rows.length !== rules.size)
    return false;
  return rows.every(({ ruleId, points, periodKey }) => {
    const frozen = rules.get(ruleId);
    return frozen?.points === points && frozen.periodKey === periodKey;
  });
}

type Reversal = Pick<PurchaseReversalSimulation, keyof PurchaseReversalSimulation>;

type PurchaseProjection = {
  totals: PersonalPurchaseStatement;
  status: 'POSTED' | 'COMPENSATED';
  receiptRef: string | null;
  lines: { points: PersonalPurchaseStatement; lineRef: string }[];
};

// Compensation targets the frozen grant even when several awards have the same value.
// Keep its identity scoped to one buyer and posting across replays and checkpoint restores.
function purchaseLineReference(
  { organizationId, userId, orderId, settlementId }: Purchase,
  grantId: string,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(['purchase-line-v1', organizationId, userId, orderId, settlementId, grantId]),
    )
    .digest('hex');
}

function personalPoints(
  points: Pick<PurchasePointsStatement, 'awardedPoints' | 'compensationPoints' | 'netPoints'>,
): PersonalPurchaseStatement {
  return {
    originalPoints: points.awardedPoints.toString(),
    compensationPoints: points.compensationPoints.toString(),
    netPoints: points.netPoints.toString(),
  };
}

// Project under the posting service's authority. Every compensation path,
// including direct fixture deliveries and recovery, passes through this handle.
// A personal read never acquires the service identity or the reversal handle.
function trackPosting(
  seed: PurchaseReversalSimulation,
  purchase: Purchase,
  onCompensated: (lines: PurchasePointsStatement['lines']) => void,
): {
  reversal: Reversal;
  points: () => PurchaseProjection | null;
} {
  function project(): PurchaseProjection | null {
    const snapshot = seed.statement(purchase);
    if (!snapshot) return null;
    if (snapshot.compensationPoints < 0n) onCompensated(snapshot.lines);
    return {
      totals: personalPoints(snapshot),
      status: snapshot.compensationPoints < 0n ? 'COMPENSATED' : 'POSTED',
      receiptRef: seed.compensationReference(purchase),
      lines: snapshot.lines.map((line) => ({
        points: personalPoints(line),
        lineRef: purchaseLineReference(purchase, line.grantId),
      })),
    };
  }
  let current = project();
  return {
    reversal: Object.freeze<Reversal>({
      postedGrants: (scope) => seed.postedGrants(scope),
      statement: (scope) => seed.statement(scope),
      balance: (scope) => seed.balance(scope),
      compensationReference: (scope) => seed.compensationReference(scope),
      partialRefundReceipts: (scope) => seed.partialRefundReceipts(scope),
      simulate: async (scope, id, refuse) => {
        const result = await seed.simulate(scope, id, refuse);
        if (result !== null) current = project();
        return result;
      },
      reconcile: async (scope, refuse) => {
        const result = await seed.reconcile(scope, refuse);
        if (result?.status === 'COMPENSATED' || result?.status === 'ALREADY_COMPENSATED')
          current = project();
        return result;
      },
    }),
    points: () => current,
  };
}

/** In-memory lifetime of one fixture. Keep each seeded reversal and its
 * read-only evidence source together across handler replacements. */
export class PurchasePostingFixtureStore {
  // A case can precede both the buyer evaluation and the simulated grant IDs.
  private readonly reversedSettlements = new Map<string, EarlyRefund['status']>();
  private readonly heldOrders = new Map<string, string>();
  private readonly heldSettlements = new Map<string, string>();
  // A verified settlement cannot be rerouted to another order on redelivery.
  private readonly completions = new Map<
    string,
    { orderId: string; claim: SettlementClaim; orderOrigin?: OrderOrigin }
  >();
  private readonly postingsByBuyer = new Map<string, BuyerPostings>();
  private readonly postedIdsByTenant = new Map<string, string[]>();
  private readonly outcomeIdsByBuyer = new Map<string, string[]>();
  private readonly excludedByTenant = new Map<string, ExcludedCheckpoint[]>();

  // A tenant/order has exactly one frozen buyer. Bind that buyer and the entire
  // rule map in one insertion so a retry cannot switch subjects or append rules.
  private readonly orders = new Map<
    string,
    {
      userId: string;
      settlementId: string;
      rules: Rules;
      posted: boolean;
      outcomePosition: number | undefined;
      position: PostingPosition | undefined;
      posting: ReturnType<typeof trackPosting> | null;
    }
  >();

  constructor(private readonly reversalDb?: ReversalReader) {}

  // Only a journal hold binds the two IDs before a completion. Standalone
  // simulation evidence can suppress the exact purchase pair only.
  private refundStatus({
    organizationId,
    orderId,
    settlementId,
  }: Omit<EarlyRefund, 'status'>): EarlyRefund['status'] | 'CONFLICT' | undefined {
    const settlement = this.heldOrders.get(JSON.stringify([organizationId, orderId]));
    const order = this.heldSettlements.get(JSON.stringify([organizationId, settlementId]));
    if ((settlement && settlement !== settlementId) || (order && order !== orderId))
      return 'CONFLICT';
    return this.reversedSettlements.get(JSON.stringify([organizationId, orderId, settlementId]));
  }

  private rememberRefund(refund: EarlyRefund): void {
    const { organizationId, orderId, settlementId } = refund;
    this.reversedSettlements.set(
      JSON.stringify([organizationId, orderId, settlementId]),
      refund.status,
    );
  }

  /** A verified early refund can only suppress an award for the same purchase. */
  restoreRefunds(organizationId: string, refunds: readonly EarlyRefund[]): boolean {
    if (!canAccessPurchaseReservation(organizationId)) return false;
    for (const refund of refunds) {
      const { orderId, settlementId } = refund;
      const order = this.orders.get(JSON.stringify([organizationId, orderId]));
      if (refund.organizationId !== organizationId) return false;
      const completion = this.completions.get(JSON.stringify([organizationId, settlementId]));
      const prior = this.refundStatus(refund);
      if (
        order?.posted ||
        (order && order.settlementId !== settlementId) ||
        (completion && completion.orderId !== orderId) ||
        prior === 'CONFLICT'
      )
        return false;
      this.heldOrders.set(JSON.stringify([organizationId, orderId]), settlementId);
      this.heldSettlements.set(JSON.stringify([organizationId, settlementId]), orderId);
      if (prior !== 'MISSING_POSTING') this.rememberRefund(refund);
    }
    return true;
  }

  postedPoints(scope: Scope, ruleId: string): number | undefined {
    const authorized = authorizedScope(scope);
    if (!authorized) return undefined;
    const { organizationId, userId, orderId } = authorized;
    const order = this.orders.get(JSON.stringify([organizationId, orderId]));
    if (!order?.posted || order.userId !== userId) return undefined;
    if (!order.posting) return order.rules.get(ruleId)?.points;
    return order.posting.reversal
      .postedGrants({ ...authorized, settlementId: order.settlementId })
      ?.find((grant) => grant.ruleId === ruleId)?.points;
  }

  /** Count each frozen rule once, including outstanding reservations. Offsets
   * never release the original buyer/rule/period cap. */
  usedPoints(input: unknown): bigint | null {
    const scope = purchaseUsage.safeParse(input).data;
    if (!scope || !canAccessPurchaseReservation(scope.organizationId)) return null;
    const { organizationId, userId, ruleId, periodKey } = scope;
    let used = 0n;
    for (const orderId of this.postingsByBuyer.get(buyerKey(organizationId, userId))?.ids ?? []) {
      const order = this.orders.get(JSON.stringify([organizationId, orderId]));
      if (!order?.posted || order.userId !== userId) return null;
      const award = order.rules.get(ruleId);
      if (award?.periodKey === periodKey) used += BigInt(award.points);
    }
    return used;
  }

  myStatement(orderId: string): PersonalPurchaseStatement | null {
    const points = this.ownedPoints(orderId);
    return points && { ...points.totals };
  }

  myBreakdown(orderId: string, includeLineRefs = false): PersonalPurchaseBreakdown | null {
    const points = this.ownedPoints(orderId);
    if (!points) return null;
    return {
      ...points.totals,
      lines: points.lines.map(({ points: line, lineRef }) =>
        includeLineRefs === true ? { ...line, lineRef } : { ...line },
      ),
    };
  }

  myCompensationReceipt(orderId: string): PersonalPurchaseCompensationReceipt | null {
    const points = this.ownedPoints(orderId);
    if (!points?.receiptRef) return null;
    return {
      status: 'COMPENSATED',
      receiptRef: points.receiptRef,
      ...points.totals,
      lines: points.lines.map(({ points: line, lineRef }) => ({ ...line, lineRef })),
    };
  }

  async myCompensationReceiptByReversal(
    reversalId: string,
  ): Promise<PersonalPurchaseCompensationReceipt | null> {
    const { organizationId, userId } = personalBuyer();
    if (!this.reversalDb) return null;
    const purchase = await readOwnedPurchaseByReversal(this.reversalDb, reversalId).catch(
      () => null,
    );
    if (purchase?.reversal.status !== 'APPLIED' || purchase.reversal.hasPendingCase) return null;

    // The owner reader verifies unique grants. Match the entire set to one frozen
    // posting, even when evidence arrives in a different order. Never mint a receipt.
    const indexed = this.postingsByBuyer.get(buyerKey(organizationId, userId))?.compensatedGrants;
    const orderId = indexed?.get(purchase.grantId)?.orderId;
    if (!indexed || !orderId) return null;
    for (const { grantId, points, compensationPoints } of purchase.grants) {
      const grant = indexed.get(grantId);
      if (
        grant?.orderId !== orderId ||
        grant.points !== BigInt(points) ||
        (compensationPoints !== null && compensationPoints !== -points)
      )
        return null;
    }
    const receipt = this.myCompensationReceipt(orderId);
    return receipt?.lines.length === purchase.grants.length ? receipt : null;
  }

  private ownedPoints(
    orderId: string,
    { organizationId, userId } = personalBuyer(),
  ): PurchaseProjection | null {
    if (!scopeSchema.shape.orderId.safeParse(orderId).success) throw RastaError.forbidden();
    const order = this.orders.get(JSON.stringify([organizationId, orderId]));
    return order && order.userId === userId ? (order.posting?.points() ?? null) : null;
  }

  myHistory(input: unknown): PersonalPurchaseHistory {
    const buyer = personalBuyer();
    const request = personalPurchaseHistoryRequest.safeParse(input);
    if (!request.success)
      throw RastaError.validation([{ path: 'body', message: 'Invalid purchase history request' }]);
    const page = this.postingPage({ ...buyer, ...request.data });
    if (!page) throw invalidCursor();
    const { batch, ...continuation } = page;
    const items = batch.map((orderId) => {
      const totals = this.ownedPoints(orderId, buyer)?.totals;
      if (!totals) throw RastaError.forbidden();
      return { orderId, ...totals };
    });
    return { items, ...continuation };
  }

  myOutcome(orderId: string): PersonalPurchaseOutcome | null {
    const { organizationId, userId } = personalBuyer();
    if (!scopeSchema.shape.orderId.safeParse(orderId).success) throw RastaError.forbidden();
    return this.ownedOutcome(organizationId, userId, orderId);
  }

  /** One append-only buyer index. A later offset changes the totals, never the cursor.
   * Absence, a failed owner read or a preview is not a decision about eligibility. */
  myOutcomeHistory(input: unknown): PersonalPurchaseOutcomePage {
    const { organizationId, userId } = personalBuyer();
    const request = purchaseHistoryRequest.safeParse(input);
    if (!request.success)
      throw RastaError.validation([{ path: 'body', message: 'Invalid purchase outcomes request' }]);
    const { cursor, limit } = request.data;
    const ids = this.outcomeIdsByBuyer.get(buyerKey(organizationId, userId)) ?? [];
    let start = 0;
    if (cursor) {
      const anchor = this.orders.get(JSON.stringify([organizationId, cursor]));
      if (
        anchor?.userId !== userId ||
        anchor.outcomePosition === undefined ||
        ids[anchor.outcomePosition] !== cursor
      )
        throw invalidCursor();
      start = anchor.outcomePosition + 1;
    }
    const items = ids.slice(start, start + limit).map((orderId) => {
      const outcome = this.ownedOutcome(organizationId, userId, orderId);
      if (!outcome) throw RastaError.forbidden();
      return { orderId, outcome };
    });
    return {
      items,
      ...(start + limit < ids.length && { nextCursor: ids[start + limit - 1] }),
    };
  }

  private ownedOutcome(
    organizationId: string,
    userId: string,
    orderId: string,
  ): PersonalPurchaseOutcome | null {
    const order = this.orders.get(JSON.stringify([organizationId, orderId]));
    // A retained reversal can precede confirmation of its settlement claim.
    if (
      order?.userId !== userId ||
      order.outcomePosition === undefined ||
      this.outcomeIdsByBuyer.get(buyerKey(organizationId, userId))?.[order.outcomePosition] !==
        orderId
    )
      return null;
    if (!order.posted) {
      // Only a verified NO_RULE evaluation can freeze an empty rule set.
      return order.rules.size === 0
        ? { eligible: false, status: 'NO_ELIGIBLE_RULE', addedPoints: '0' }
        : { eligible: true, status: 'REVERSED_BEFORE_AWARD', addedPoints: '0' };
    }
    const points = order.posting?.points();
    if (!points) return null;
    return {
      eligible: true,
      status: points.status,
      grantCount: points.lines.length,
      ...points.totals,
      ...(points.receiptRef && { receiptRef: points.receiptRef }),
    };
  }

  /** All deliveries for a posting share its original compensation state. */
  reversal(scope: Purchase): Reversal | null {
    const parsed = purchaseSchema.safeParse(scope);
    if (!parsed.success || !canAccessPurchaseReservation(parsed.data.organizationId)) return null;
    const { organizationId, userId, orderId, settlementId } = parsed.data;
    const order = this.orders.get(JSON.stringify([organizationId, orderId]));
    return order?.userId === userId && order.settlementId === settlementId
      ? (order.posting?.reversal ?? null)
      : null;
  }

  restoreForEvidence(scope: unknown, checkpoint: unknown): PurchasePostingFixtureStore | null {
    return this.reversalDb
      ? PurchasePostingFixtureStore.restoreTenant(this.reversalDb, scope, checkpoint)
      : null;
  }

  postingEvidence(scope: unknown, range: PostingRange): PostingEvidence | null {
    const target = tenant.safeParse(scope).data;
    if (!target || !this.reversalDb || !canAccessPurchaseReservation(target.organizationId))
      return null;
    const { organizationId } = target;
    const ids = this.postedIdsByTenant.get(organizationId) ?? [];
    return orderedPostingEvidence(ids, range, (orderId, consumed) => {
      const order = this.orders.get(JSON.stringify([organizationId, orderId]));
      if (!order?.posting) return null;
      const { userId, settlementId, posting } = order;
      const purchase = { organizationId, orderId, userId, settlementId };
      const completion = this.completions.get(JSON.stringify([organizationId, settlementId]));
      const grants = posting.reversal.postedGrants(purchase);
      const offsets = consumed
        ? posting.reversal
            .balance(purchase)
            ?.compensations.map(({ grantId, points }) => [grantId, points.toString()])
        : null;
      if (!grants || offsets === undefined) return null;
      const receiptRef = consumed && posting.reversal.compensationReference(purchase);
      const partialRefunds = consumed && posting.reversal.partialRefundReceipts(purchase);
      return [
        userId,
        settlementId,
        completion?.claim,
        completion?.orderOrigin,
        [...order.rules.values()],
        grants,
        offsets,
        ...(receiptRef ? [receiptRef] : []),
        ...(partialRefunds ? [partialRefunds] : []),
      ];
    });
  }

  /** Detached, JSON-safe snapshot of one verified settlement fixture. */
  checkpoint(scope: Purchase): FixtureCheckpoint | null {
    const reversal = this.reversal(scope);
    const grants = reversal?.postedGrants(scope);
    const balance = reversal?.balance(scope);
    const compensationRef = reversal?.compensationReference(scope);
    const partialRefunds = reversal?.partialRefundReceipts(scope);
    if (!grants || !balance) return null;
    const { organizationId, orderId, settlementId } = scope;
    const completion = this.completions.get(JSON.stringify([organizationId, settlementId]));
    const order = this.orders.get(JSON.stringify([organizationId, orderId]));
    if (!order || completion?.orderId !== orderId) return null;
    return fixtureCheckpoint.parse({
      purchase: scope,
      claim: completion.claim,
      ...(completion.orderOrigin && { orderOrigin: completion.orderOrigin }),
      details: [...order.rules.values()],
      grants,
      ...(compensationRef && { compensationRef }),
      ...(partialRefunds && { partialRefunds }),
      offsets: balance.compensations.map(({ grantId, points }) => ({
        grantId,
        points: points.toString(),
      })),
    });
  }

  /** SYSTEM replay still has to recheck the owner, event and frozen rows. */
  originalEvaluation(
    scope: Purchase,
  ): Pick<FixtureCheckpoint, 'claim' | 'orderOrigin' | 'details'> | null {
    const parsed = purchaseSchema.safeParse(scope).data;
    if (!parsed || !canAccessPurchaseReservation(parsed.organizationId)) return null;
    const { organizationId, userId, orderId, settlementId } = parsed;
    const order = this.orders.get(JSON.stringify([organizationId, orderId]));
    const completion = this.completions.get(JSON.stringify([organizationId, settlementId]));
    if (
      !order ||
      order.userId !== userId ||
      order.settlementId !== settlementId ||
      completion?.orderId !== orderId ||
      (order.posted && !order.posting)
    )
      return null;
    return {
      claim: { ...completion.claim },
      ...(completion.orderOrigin && { orderOrigin: { ...completion.orderOrigin } }),
      details: [...order.rules.values()].map((item) => ({ ...item })),
    };
  }

  /** Preserve posting order, including fully offset purchases. Never
   * acknowledge a grant without its verified settlement and original IDs. */
  checkpointTenant(
    scope: unknown,
    previous?: unknown,
    mode: 'postings' | 'partial-only' = 'postings',
  ): TenantCheckpoint | null {
    const target = tenant.safeParse(scope).data;
    if (!target || !this.reversalDb || !canAccessPurchaseReservation(target.organizationId))
      return null;
    const { organizationId } = target;
    const postings: FixtureCheckpoint[] = [];
    const seen = new Set<string>();
    for (const orderId of this.postedIdsByTenant.get(organizationId) ?? []) {
      const order = this.orders.get(JSON.stringify([organizationId, orderId]));
      if (!order) return null;
      const { userId, settlementId } = order;
      const row = this.checkpoint({ organizationId, userId, orderId, settlementId });
      if (!row || !uniquePosting(row, seen)) return null;
      postings.push(row);
    }
    const excluded = z
      .array(excludedCheckpoint)
      .parse(this.excludedByTenant.get(organizationId) ?? []);
    if (excluded.some((row) => !uniquePosting(row, seen))) return null;
    // A failed save can leave this instance ahead. Permit new postings and
    // newly verified offsets, never a missing or rewritten durable award.
    const partialOnly = mode === 'partial-only';
    if (previous !== undefined || partialOnly) {
      const saved = tenantCheckpoint.safeParse(previous).data;
      if (!saved || saved.organizationId !== organizationId) return null;
      const prior = saved.excluded ?? [];
      if (
        partialOnly &&
        (saved.postings.length !== postings.length || prior.length !== excluded.length)
      )
        return null;
      if (!isDeepStrictEqual(prior, excluded.slice(0, prior.length))) return null;
      const next = excluded[prior.length];
      if (next && next.afterPostings < saved.postings.length) return null;
      for (const [index, original] of saved.postings.entries()) {
        const current = postings[index];
        if (!current) return null;
        const priorRefunds = original.partialRefunds ?? [];
        const { partialRefunds } = current;
        if (!isDeepStrictEqual(priorRefunds, (partialRefunds ?? []).slice(0, priorRefunds.length)))
          return null;
        if (original.offsets.length && partialRefunds?.length !== original.partialRefunds?.length)
          return null;
        const offsets = partialOnly || original.offsets.length ? original.offsets : current.offsets;
        const compensationRef = partialOnly
          ? original.compensationRef
          : (original.compensationRef ?? current.compensationRef);
        const expected = {
          ...original,
          offsets,
          ...(compensationRef && { compensationRef }),
          ...(partialRefunds && { partialRefunds }),
        };
        if (!isDeepStrictEqual(expected, current)) return null;
      }
    }
    return { organizationId, postings, ...(excluded.length && { excluded }) };
  }

  static restoreTenant(
    db: ReversalReader,
    scope: unknown,
    input: unknown,
  ): PurchasePostingFixtureStore | null {
    const target = tenant.safeParse(scope).data;
    if (!target || !canAccessPurchaseReservation(target.organizationId)) return null;
    const saved = tenantCheckpoint.safeParse(input).data;
    if (
      !saved ||
      saved.organizationId !== target.organizationId ||
      saved.postings.some(({ purchase }) => purchase.organizationId !== target.organizationId) ||
      saved.excluded?.some(({ purchase }) => purchase.organizationId !== target.organizationId)
    )
      return null;
    return this.restoreRows(db, saved.postings, saved.excluded);
  }

  /** Restart an isolated fixture from trusted storage, never from event data.
   * Require an independently supplied scope and preserve the original claim. */
  static restore(
    db: ReversalReader,
    scope: Purchase,
    input: unknown,
  ): PurchasePostingFixtureStore | null {
    return PurchasePostingFixtureStore.restoreMany(db, [{ scope, checkpoint: input }]);
  }

  /** Supply independent scopes in original posting order. Only expose the new
   * tenant store after every posting and compensation has been validated. */
  static restoreMany(
    db: ReversalReader,
    entries: readonly z.infer<typeof scopedCheckpoint>[],
  ): PurchasePostingFixtureStore | null {
    const batch = checkpointBatch.safeParse(entries).data;
    if (!batch) return null;
    const postings: FixtureCheckpoint[] = [];
    for (const { scope, checkpoint } of batch) {
      const row = fixtureCheckpoint.safeParse(checkpoint).data;
      if (!row || !isDeepStrictEqual(scope, row.purchase)) return null;
      postings.push(row);
    }
    return this.restoreRows(db, postings);
  }

  private static restoreRows(
    db: ReversalReader,
    postings: FixtureCheckpoint[],
    excluded: ExcludedCheckpoint[] = [],
  ): PurchasePostingFixtureStore | null {
    if (!postings.length && !excluded.length) return null;
    const store = new PurchasePostingFixtureStore(db);
    const seen = new Set<string>();
    let posted = 0;
    let skipped = 0;
    while (posted < postings.length || skipped < excluded.length) {
      const row =
        excluded[skipped]?.afterPostings === posted ? excluded[skipped++] : postings[posted++];
      // An exclusion cannot precede a posting already consumed or follow a missing one.
      if (!row) return null;
      const { purchase: scope, claim } = row;
      const { organizationId, orderId, settlementId } = scope;
      if (
        !canAccessPurchaseReservation(organizationId) ||
        claim.organizationId !== organizationId ||
        claim.payerOrganizationId !== organizationId ||
        claim.settlementId !== settlementId ||
        !uniquePosting(row, seen)
      )
        return null;

      const origin = 'evidence' in row ? row.evidence.orderOrigin : row.orderOrigin;
      if ('evidence' in row) {
        const rules = frozenRules(scope, row.evidence);
        if (!rules) return null;
        store.retain(scope, rules, false, null);
        store.rememberExclusion(row);
      } else {
        const { details, grants, offsets } = row;
        const rules = new Map(details.map((item) => [item.ruleId, item]));
        const seed = PurchaseReversalSimulation.restore(
          db,
          scope,
          grants,
          offsets,
          details,
          row.compensationRef,
          row.partialRefunds,
        );
        if (!seed) return null;
        store.retain(scope, rules, true, seed);
      }
      store.completions.set(JSON.stringify([organizationId, settlementId]), {
        orderId,
        claim,
        ...(origin && { orderOrigin: origin }),
      });
    }
    return store;
  }

  /** Seed order is append-only. Replay and compensation never move an anchor. */
  private postingPage(
    page: PostingPage & Pick<PersonalPurchaseHistoryRequest, 'sortDir' | 'compensatedOnly'>,
  ): { batch: string[]; nextCursor?: string } | null {
    const { organizationId, cursor, limit } = page;
    const newestFirst = page.sortDir === 'desc';
    const buyer =
      'userId' in page
        ? this.postingsByBuyer.get(buyerKey(organizationId, page.userId))
        : undefined;
    const ids = ('userId' in page ? buyer?.ids : this.postedIdsByTenant.get(organizationId)) ?? [];
    const positions = page.compensatedOnly ? (buyer?.compensated ?? []) : undefined;
    let start = 0;
    let end = positions?.length ?? ids.length;
    if (cursor !== undefined) {
      const previous = this.orders.get(JSON.stringify([organizationId, cursor]));
      if (!previous?.position || ('userId' in page && previous.userId !== page.userId)) return null;
      const anchor = 'userId' in page ? previous.position.buyer : previous.position.tenant;
      if (ids[anchor] !== cursor) return null;
      const position = positions ? lowerBound(positions, anchor) : anchor;
      if (positions && positions[position] !== anchor) return null;
      if (newestFirst) end = position;
      else start = position + 1;
    }

    // Freeze the page before any reads. Only reverse the bounded copy before the anchor.
    const from = newestFirst ? Math.max(0, end - limit) : start;
    const to = newestFirst ? end : start + limit;
    const batch = positions
      ? positions.slice(from, to).map((position) => ids[position])
      : ids.slice(from, to);
    if (newestFirst) batch.reverse();
    const last = batch.at(-1);
    return end - start > limit && last ? { batch, nextCursor: last } : { batch };
  }

  /** SYSTEM only. Retry unresolved items by replaying the buyer's bounded page.
   * A failed evidence read does not block later purchases on the same page. */
  async reconcile(input: unknown): Promise<ReconciliationResult | null> {
    const page = reconciliationPage.safeParse(input).data;
    return page ? this.reconcilePage(page) : null;
  }

  /** SYSTEM only. A tenant scan accepts no buyer or settlement claims. */
  async reconcileTenant(input: unknown): Promise<ReconciliationResult | null> {
    const page = tenantPage.safeParse(input).data;
    return page ? this.reconcilePage(page) : null;
  }

  private async reconcilePage(page: PostingPage): Promise<ReconciliationResult | null> {
    const { organizationId } = page;
    if (!this.reversalDb || !canAccessPurchaseReservation(organizationId)) return null;
    const selection = this.postingPage(page);
    if (!selection) return null;
    const { batch, ...continuation } = selection;
    const items: ReconciliationResult['items'] = [];
    for (const orderId of batch) {
      const order = this.orders.get(JSON.stringify([organizationId, orderId]));
      if (!order?.posting || ('userId' in page && order.userId !== page.userId)) return null;
      const result = await order.posting.reversal.reconcile({
        organizationId,
        userId: order.userId,
        orderId,
        settlementId: order.settlementId,
      });
      if (!result || !canAccessPurchaseReservation(organizationId)) return null;
      items.push({ orderId, ...result });
    }
    if (items.some(({ status }) => status === 'UNRESOLVED')) {
      // Pin the actual range so later postings cannot enlarge a short final page.
      const { cursor } = page;
      const limit = batch.length;
      const retryPage = cursor === undefined ? { limit } : { cursor, limit };
      return { items, ...continuation, retryPage };
    }
    return { items, ...continuation };
  }

  /** Resolve the posting without accepting buyer or settlement claims from delivery. */
  async compensate(
    organizationId: string,
    reversalId: string,
    direct?: DirectPurchaseDelivery,
  ): Promise<number | null> {
    if (
      !this.reversalDb ||
      !organizationIdSchema.safeParse(organizationId).success ||
      !canAccessPurchaseReservation(organizationId)
    )
      return null;
    try {
      const target = await readPurchaseReversalCase(this.reversalDb, organizationId, reversalId);
      if (target?.status !== 'APPLIED') return unconfirmed(direct);
      const { orderId, settlementId } = target;
      const key = JSON.stringify([organizationId, orderId]);
      let order = this.orders.get(key);
      if (order && order.settlementId !== settlementId) return unconfirmed(direct);
      if (!order?.posted) {
        // APPLIED describes one case. Verify aggregate coverage and all siblings
        // before retaining a settlement with no posting to compensate.
        const snapshot = await readPurchaseReversalGrants(
          this.reversalDb,
          organizationId,
          orderId,
          settlementId,
        );
        if (!snapshot || snapshot.status === 'REJECTED') return unconfirmed(direct);
        if (
          snapshot.status !== 'APPLIED' ||
          snapshot.hasPendingCase ||
          !canAccessPurchaseReservation(organizationId)
        )
          return null;

        // record() may have won the race during the snapshot read. Check and
        // retain synchronously or reconcile the actual grants below.
        order = this.orders.get(key);
        if (order && order.settlementId !== settlementId) return null;
        if (!order?.posted) {
          // Block stale credit, but never acknowledge grants without their
          // original posting. Recovery must restore it before compensating.
          const prior = this.refundStatus({ organizationId, orderId, settlementId });
          const completion = this.completions.get(JSON.stringify([organizationId, settlementId]));
          if (prior === 'CONFLICT' || (completion && completion.orderId !== orderId))
            return unconfirmed(direct);
          const missing = snapshot.grants.length > 0 || prior === 'MISSING_POSTING';
          const status = missing ? 'MISSING_POSTING' : 'BEFORE_AWARD';
          if (direct && order?.outcomePosition === undefined) {
            // Persist only the suppression. The delivery still needs a
            // durable settlement outcome before it can be acknowledged.
            direct.beforeAward({ organizationId, orderId, settlementId, status });
            return null;
          }
          this.rememberRefund({ organizationId, orderId, settlementId, status });
          return missing ? null : 0;
        }
      }

      // The first read only routes the case. Revalidate it against the frozen
      // purchase and all grants before touching shared compensation state.
      if (!order.posting) return null;
      const { userId } = order;
      return order.posting.reversal.simulate(
        { organizationId, orderId, userId, settlementId },
        reversalId,
        direct?.refuse,
      );
    } catch {
      direct?.refuse('UPSTREAM_UNAVAILABLE');
      return null;
    }
  }

  async complete(
    scope: Scope,
    inputClaim: SettlementClaim,
    readFixture: ReadFixture,
    readReversal: ReadReversal,
    direct?: DirectPurchaseDelivery,
  ): Promise<number | typeof noRule | null> {
    const authorized = authorizedScope(scope);
    const claim = settlementClaim.safeParse(inputClaim).data;
    if (!authorized || !claim) return null;
    const { organizationId, orderId, userId } = authorized;
    if (claim.organizationId !== organizationId || claim.payerOrganizationId !== organizationId)
      return null;
    const { settlementId } = claim;
    const purchase = { ...authorized, settlementId };
    const key = JSON.stringify([organizationId, settlementId]);
    const orderKey = JSON.stringify([organizationId, orderId]);

    // A fully reversed order can no longer pass reservation. Only a posting
    // verified against this exact completion may take the reconciliation path.
    const route = (): 'VERIFY' | Reversal | null => {
      const refund = this.refundStatus(purchase);
      if (refund === 'CONFLICT') return unconfirmed(direct);
      if (refund === 'MISSING_POSTING') return null;
      const original = this.completions.get(key);
      if (original && (original.orderId !== orderId || !isDeepStrictEqual(original.claim, claim)))
        return unconfirmed(direct);
      const prior = this.orders.get(orderKey);
      if (!prior) return 'VERIFY';
      if (prior.userId !== userId || prior.settlementId !== settlementId)
        return unconfirmed(direct);
      if (!prior.posted) return 'VERIFY';
      const state = postingState(purchase, readReversal, direct);
      if (!state) return null;
      // Local clearance can lag a verified partial refund or a committed
      // offset. Recheck coverage against the frozen posting in either case.
      if (
        state === 'SETTLED' &&
        prior.posting?.points()?.status !== 'COMPENSATED' &&
        !prior.posting?.reversal.partialRefundReceipts(purchase)
      )
        return 'VERIFY';
      return original && prior.posting ? prior.posting.reversal : null;
    };

    let target = route();
    if (target === 'VERIFY') {
      const evidence = await readFixture({ ...authorized }, { ...claim });
      if (evidence?.settlementId !== settlementId || !canAccessPurchaseReservation(organizationId))
        return null;
      // Another delivery may have posted or reversed during the owner read.
      target = route();
      if (target === 'VERIFY') {
        const frozen = frozenEvidence.safeParse(evidence).data;
        if (!frozen) return unconfirmed(direct);
        const original = this.completions.get(key);
        if (original && !isDeepStrictEqual(original.orderOrigin, frozen.orderOrigin))
          return unconfirmed(direct);
        const added = this.recordFrozen(purchase, frozen, readReversal, direct);
        if (added === null || original) return added;
        const order = this.orders.get(orderKey);
        if (!order || (order.posted && added === 0)) return added;
        this.completions.set(key, {
          orderId,
          claim: { ...claim },
          ...(frozen.orderOrigin && { orderOrigin: frozen.orderOrigin }),
        });
        if (!order.posted) {
          const row = excludedCheckpoint.parse({
            purchase,
            claim,
            afterPostings: this.postedIdsByTenant.get(organizationId)?.length ?? 0,
            status: frozen.decision.eligible ? 'REVERSED_BEFORE_AWARD' : 'NO_ELIGIBLE_RULE',
            evidence: frozen,
          });
          this.rememberExclusion(row);
        }
        return added;
      }
    }
    if (!target) return null;
    const result = await target.reconcile(purchase, direct?.refuse);
    return result?.status === 'COMPENSATED' || result?.status === 'ALREADY_COMPENSATED' ? 0 : null;
  }

  /** Recheck scope and current reversal state after the asynchronous read.
   * Validation, replay comparison and insertion form one synchronous step. */
  record(scope: Scope, evidence: unknown, readReversal: ReadReversal): number | null {
    const authorized = authorizedScope(scope);
    const parsed = evidenceSchema.safeParse(evidence);
    if (!authorized || !parsed.success) return null;
    const purchase = { ...authorized, settlementId: parsed.data.settlementId };
    const added = this.recordFrozen(purchase, parsed.data, readReversal);
    return typeof added === 'number' ? added : null;
  }

  private rememberExclusion(row: ExcludedCheckpoint): void {
    const { organizationId, userId, orderId, settlementId } = row.purchase;
    const order = this.orders.get(JSON.stringify([organizationId, orderId]));
    if (!order || order.posted || order.userId !== userId || order.outcomePosition !== undefined)
      throw new Error('Invalid purchase exclusion');
    // Rebuild the same suppression on restore. A stale SETTLED projection
    // cannot undo a verified reversal, and a missing posting still needs recovery.
    if (row.status === 'REVERSED_BEFORE_AWARD' && !this.refundStatus(row.purchase))
      this.rememberRefund({ organizationId, orderId, settlementId, status: 'BEFORE_AWARD' });
    // A standalone reversal check has no verified settlement claim. Only
    // index a non-award once we can also preserve its place across restart.
    order.outcomePosition = this.appendOutcome(buyerKey(organizationId, userId), orderId);
    const excluded = this.excludedByTenant.get(organizationId) ?? [];
    excluded.push(row);
    this.excludedByTenant.set(organizationId, excluded);
  }

  private appendOutcome(buyer: string, orderId: string): number {
    const ids = this.outcomeIdsByBuyer.get(buyer) ?? [];
    const position = ids.length;
    ids.push(orderId);
    this.outcomeIdsByBuyer.set(buyer, ids);
    return position;
  }

  private recordFrozen(
    purchase: Purchase,
    evidence: z.infer<typeof frozenEvidence>,
    readReversal: ReadReversal,
    direct?: DirectPurchaseDelivery,
  ): number | typeof noRule | null {
    const { organizationId, orderId, settlementId, userId } = purchase;
    const { decision, details } = evidence;
    const rules = frozenRules(purchase, evidence);
    if (!rules) return unconfirmed(direct);
    const key = JSON.stringify([organizationId, orderId]);
    const prior = this.orders.get(key);
    if (
      prior &&
      (prior.userId !== userId ||
        prior.settlementId !== settlementId ||
        !matches(prior.rules, details))
    )
      return unconfirmed(direct);
    const retained = this.refundStatus(purchase);
    if (retained === 'CONFLICT') return unconfirmed(direct);
    if (!decision.eligible) {
      if (!prior) this.retain(purchase, rules, false, null);
      return noRule;
    }

    const state = postingState(purchase, readReversal, direct);
    // A partial refund alone authorizes neither a grant nor a final exclusion.
    if (!state || state === 'PARTIALLY_REVERSED') return null;
    if (retained === 'MISSING_POSTING') return 0;
    const posted = state === 'SETTLED' && !retained;
    if (prior) return !prior.posted && posted ? null : 0;
    // Generate simulated identities once, from the validated frozen rows.
    // Never reconstruct the opening balance from a later reversal snapshot.
    let reversal: PurchaseReversalSimulation | null = null;
    if (posted && this.reversalDb) {
      reversal = PurchaseReversalSimulation.seed(
        this.reversalDb,
        purchase,
        details.map(({ ruleId, points }) => ({
          id: `${ID_PREFIXES.reward}_${ulid()}`,
          ruleId,
          points,
        })),
      );
      if (!reversal) return null;
    }
    this.retain(purchase, rules, posted, reversal);
    if (!posted) return 0;
    return details.reduce((sum, row) => sum + row.points, 0);
  }

  private retain(
    purchase: Purchase,
    rules: Rules,
    posted: boolean,
    reversal: PurchaseReversalSimulation | null,
  ): void {
    const { organizationId, userId, orderId, settlementId } = purchase;
    const key = JSON.stringify([organizationId, orderId]);
    // Remember reversal-first delivery so stale clearance cannot reopen it.
    let position: PostingPosition | undefined;
    let posting: ReturnType<typeof trackPosting> | null = null;
    const buyer = buyerKey(organizationId, userId);
    if (reversal) {
      const postings: BuyerPostings = this.postingsByBuyer.get(buyer) ?? {
        ids: [],
        compensated: [],
        compensatedGrants: new Map(),
      };
      const tenantIds = this.postedIdsByTenant.get(organizationId) ?? [];
      const buyerPosition = postings.ids.length;
      position = { buyer: buyerPosition, tenant: tenantIds.length };
      postings.ids.push(orderId);
      tenantIds.push(orderId);
      this.postingsByBuyer.set(buyer, postings);
      this.postedIdsByTenant.set(organizationId, tenantIds);
      posting = trackPosting(reversal, purchase, (lines) => {
        const { compensated, compensatedGrants } = postings;
        const index = lowerBound(compensated, buyerPosition);
        if (compensated[index] === buyerPosition) return;
        compensated.splice(index, 0, buyerPosition);
        for (const { grantId, awardedPoints } of lines) {
          // A grant shared across postings cannot identify either purchase.
          compensatedGrants.set(
            grantId,
            compensatedGrants.has(grantId) ? null : { orderId, points: awardedPoints },
          );
        }
      });
    }
    this.orders.set(key, {
      userId,
      settlementId,
      rules,
      posted,
      posting,
      position,
      outcomePosition: reversal ? this.appendOutcome(buyer, orderId) : undefined,
    });
  }
}

/** Per-fixture points only. No grant, wallet, journal or outbox writes. */
export class PurchasePostingSimulation {
  private readonly store: PurchasePostingFixtureStore;

  constructor(
    private readonly readFixture: ReadFixture,
    private readonly readReversal: ReadReversal,
    fixture?: PurchasePostingFixtureStore | ReversalReader,
    private readonly resolveSettlement?: PurchaseFixtureAdapters['resolveSettlement'],
  ) {
    // A standalone reader still creates a fresh, isolated simulation.
    this.store =
      fixture instanceof PurchasePostingFixtureStore
        ? fixture
        : new PurchasePostingFixtureStore(fixture);
  }

  postedPoints(scope: Scope, ruleId: string): number | undefined {
    return this.store.postedPoints(scope, ruleId);
  }

  restoreForEvidence(scope: unknown, checkpoint: unknown): PurchasePostingFixtureStore | null {
    return this.store.restoreForEvidence(scope, checkpoint);
  }

  restoreRefunds(organizationId: string, refunds: readonly EarlyRefund[]): boolean {
    return this.store.restoreRefunds(organizationId, refunds);
  }

  postingEvidence(scope: unknown, range: PostingRange): PostingEvidence | null {
    return this.store.postingEvidence(scope, range);
  }

  checkpointTenant(scope: unknown, previous?: unknown): TenantCheckpoint | null {
    return this.store.checkpointTenant(scope, previous);
  }

  myStatement(orderId: string): PersonalPurchaseStatement | null {
    return this.store.myStatement(orderId);
  }

  myBreakdown(orderId: string, includeLineRefs = false): PersonalPurchaseBreakdown | null {
    return this.store.myBreakdown(orderId, includeLineRefs);
  }

  myCompensationReceipt(orderId: string): PersonalPurchaseCompensationReceipt | null {
    return this.store.myCompensationReceipt(orderId);
  }

  myCompensationReceiptByReversal(
    reversalId: string,
  ): Promise<PersonalPurchaseCompensationReceipt | null> {
    return this.store.myCompensationReceiptByReversal(reversalId);
  }

  myHistory(input: unknown): PersonalPurchaseHistory {
    return this.store.myHistory(input);
  }

  myOutcomeHistory(input: unknown): PersonalPurchaseOutcomePage {
    return this.store.myOutcomeHistory(input);
  }

  myOutcome(orderId: string): PersonalPurchaseOutcome | null {
    return this.store.myOutcome(orderId);
  }

  reversal(scope: Purchase): Reversal | null {
    return this.store.reversal(scope);
  }

  /** SYSTEM only. Newly offset grant count, zero on verified replay, null if unresolved. */
  compensate(organizationId: string, reversalId: string): Promise<number | null> {
    return this.store.compensate(organizationId, reversalId);
  }

  reconcile(input: unknown): Promise<ReconciliationResult | null> {
    return this.store.reconcile(input);
  }

  reconcileTenant(input: unknown): Promise<ReconciliationResult | null> {
    return this.store.reconcileTenant(input);
  }

  /** Only a seeded posting has grant identities to reconcile. */
  statement(scope: Purchase): PurchasePointsStatement | null {
    return this.reversal(scope)?.statement(scope) ?? null;
  }

  /** Added fixture points, zero on replay or full reversal, null if unresolved. */
  async simulate(scope: Scope): Promise<number | null> {
    const authorized = authorizedScope(scope);
    if (!authorized) return null;
    try {
      const evidence = await this.readFixture({ ...authorized });
      return this.store.record(authorized, evidence, this.readReversal);
    } catch {
      return null;
    }
  }

  /** Opt-in, in-process delivery only. A replay must pass the owner checks again. */
  async deliver(input: unknown, direct?: DirectPurchaseDelivery): Promise<DeliveryResult> {
    if (!this.resolveSettlement) return null;
    try {
      const event = fixtureEvent.parse(input);
      const { tenantId, aggregateId } = event;
      if (!canAccessPurchaseReservation(tenantId)) return null;
      if (event.eventName === 'SETTLEMENT_REVERSAL_APPLIED') {
        if (aggregateId !== event.payload.reversalId) return null;
        const compensatedGrants = await this.store.compensate(tenantId, aggregateId, direct);
        return compensatedGrants === null ? null : { compensatedGrants };
      }

      const claim = event.payload;
      if (
        aggregateId !== claim.settlementId ||
        tenantId !== claim.organizationId ||
        tenantId !== claim.payerOrganizationId
      )
        return null;
      const { settlementId, journalId, settledAt, ...scope } = settlementRoute.parse(
        await this.resolveSettlement(tenantId, aggregateId),
      );
      if (
        scope.organizationId !== tenantId ||
        settlementId !== aggregateId ||
        journalId !== claim.journalId ||
        settledAt !== claim.settledAt
      )
        return null;
      const completion = await this.store.complete(
        scope,
        claim,
        this.readFixture,
        this.readReversal,
        direct,
      );
      return typeof completion === 'number' ? { addedPoints: completion } : completion;
    } catch {
      return null;
    }
  }
}

interface PurchaseFixtureAdapters {
  reservation: Omit<Parameters<typeof reservePurchasePoints>[1], 'platformOrganizationId'>;
  /** Reopen only from a tenant-validated checkpoint for these isolated adapters. */
  store?: PurchasePostingFixtureStore;
  /** Tenant-scoped fixture owner lookup, independent of the delivered payload. */
  resolveSettlement?(
    organizationId: string,
    settlementId: string,
  ): Promise<z.infer<typeof settlementRoute> | null>;
  readDelivery(scope: Readonly<Scope>): Promise<{ event: unknown; asOf: Date } | null>;
  readFrozen(key: Readonly<z.infer<typeof source>>): Promise<{
    evaluation: unknown;
    details: unknown;
  } | null>;
  readReversal: ReadReversal;
  reversalDb: ReversalReader;
}

// Bind the delivery to the requested order before taking any reservation locks.
// reservePurchasePoints validates the complete claim against both owners.
const delivery = eventEnvelopeSchema.extend({
  payload: z.looseObject({ settlementId: settlementIdSchema, completedAt: z.string() }),
});
const provenance = {
  eventId: eventEnvelopeSchema.shape.eventId,
  occurredAt: z.date(),
};
const frozenEvaluation = evidenceSchema.shape.evaluation.extend(provenance);
const frozenNoRule = noRuleEvidence.shape.evaluation.extend(provenance);

function reservationReader(
  { reservation, reversalDb, readDelivery, readFrozen }: PurchaseFixtureAdapters,
  store: PurchasePostingFixtureStore,
): ReadFixture {
  // A duplicate verifies the owners again but returns no candidates. Only the
  // original decision or its checkpoint can authenticate the frozen rows.
  const originals = new Map<
    string,
    {
      decision: Extract<
        PurchasePointsDecision,
        { eligible: true } | { reason: 'NO_ELIGIBLE_RULE' }
      >;
      userId: string;
      eventId: string;
      payload: z.infer<typeof delivery>['payload'];
    }
  >();
  return async (scope, settlement) => {
    const input = await readDelivery({ ...scope });
    if (!input) return null;
    const event = delivery.parse(input.event);
    const { organizationId, orderId, userId } = scope;
    if (event.tenantId !== organizationId || event.aggregateId !== orderId) return null;
    // The trigger remains ORDER_COMPLETED. Bind both deliveries before reserving,
    // then verify this completion against the order and locked settlement as usual.
    if (
      settlement &&
      (event.payload.settlementId !== settlement.settlementId ||
        event.payload.supplierOrganizationId !== settlement.payeeOrganizationId ||
        event.payload.totalAmountMinor !== settlement.grossAmountMinor ||
        event.payload.commissionAmountMinor !== settlement.commissionAmountMinor ||
        event.payload.netAmountMinor !== settlement.netAmountMinor ||
        event.payload.currency !== settlement.currency)
    )
      return null;
    const key = JSON.stringify([organizationId, orderId]);
    const saved =
      settlement && store.originalEvaluation({ ...scope, settlementId: settlement.settlementId });
    // The verified settlement and scope bind every other field of the strict
    // order payload. Compare the original completion timestamp verbatim too.
    if (
      saved &&
      (!saved.orderOrigin ||
        !isDeepStrictEqual(saved.claim, settlement) ||
        saved.orderOrigin.completedAt !== event.payload.completedAt)
    )
      return null;
    const decision = await reservePurchasePoints(
      event,
      {
        ...reservation,
        platformOrganizationId: reversalDb.platformOrganizationId,
        ...((saved || originals.has(key)) && { requireExisting: true }),
        marketplace: {
          async order(tenant, id) {
            const order = await reservation.marketplace.order(tenant, id);
            return z
              .object({
                placedBy: z.literal(userId),
                ...(settlement && { economicTransactionId: z.literal(settlement.transactionId) }),
              })
              .safeParse(order).success
              ? order
              : null;
          },
        },
      },
      z.date().parse(input.asOf),
    );

    if (decision.eligible || decision.reason === 'NO_ELIGIBLE_RULE') {
      if (originals.has(key) || (decision.eligible && decision.userId !== userId)) return null;
      originals.set(key, { decision, userId, eventId: event.eventId, payload: event.payload });
    } else if (decision.reason !== 'ALREADY_EVALUATED') return null;

    const sourceKey = {
      organizationId,
      triggerEvent: 'ORDER_COMPLETED',
      sourceReference: orderId,
    } as const;
    const original =
      originals.get(key) ??
      (saved?.orderOrigin && {
        userId,
        eventId: saved.orderOrigin.eventId,
        payload: event.payload,
        decision: saved.details.length
          ? ({ eligible: true, source: sourceKey, userId, candidates: saved.details } as const)
          : ({ eligible: false, reason: 'NO_ELIGIBLE_RULE' } as const),
      });
    if (
      !original ||
      original.userId !== userId ||
      !isDeepStrictEqual(original.payload, event.payload)
    )
      return null;
    const frozen = await readFrozen(sourceKey);
    if (!frozen) return null;
    const schema = original.decision.eligible ? frozenEvaluation : frozenNoRule;
    const { eventId, occurredAt, ...evaluation } = schema.parse(frozen.evaluation);
    if (
      eventId !== original.eventId ||
      occurredAt.getTime() !== Date.parse(event.payload.completedAt)
    )
      return null;
    return {
      settlementId: event.payload.settlementId,
      ...(settlement && { orderOrigin: { eventId, completedAt: event.payload.completedAt } }),
      decision: original.decision,
      evaluation,
      details: frozen.details,
    };
  };
}

/** Opt in only with isolated adapters. Never register in the production module. */
export function purchasePostingFixtureProvider(
  createAdapters: () => PurchaseFixtureAdapters,
): FactoryProvider<PurchasePostingSimulation> {
  return {
    provide: PurchasePostingSimulation,
    useFactory: () => {
      const fixture = createAdapters();
      const { profile } = fixture.reservation;
      // A reopened store also exposes statements and compensation without delivery.
      // Leave both the store and its owner readers detached for disabled profiles.
      if (!moduleSelected(profile, 'parts') || !moduleSelected(profile, 'rewards'))
        return new PurchasePostingSimulation(
          async () => null,
          () => null,
        );
      const store = fixture.store ?? new PurchasePostingFixtureStore(fixture.reversalDb);
      return new PurchasePostingSimulation(
        reservationReader(fixture, store),
        fixture.readReversal,
        store,
        fixture.resolveSettlement?.bind(fixture),
      );
    },
  };
}
