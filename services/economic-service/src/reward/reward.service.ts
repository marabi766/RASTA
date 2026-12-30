import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { ulid } from 'ulid';
import {
  AUDIT_EVENT_RECORDED,
  AUDIT_EVENT_RECORDED_VERSION,
  AUDIT_TRAIL_TOPIC,
  auditTrailPayloadSchemaV1,
  ERROR_CODES,
  ID_PREFIXES,
  parseEnvelope,
  prefixedIdSchema,
  userIdSchema,
} from '@rasta/contracts';
import {
  RastaError,
  InternalTokenService,
  allocateStreamSeqSql,
  assertRolesAdmitted,
  buildOutboxRow,
  getContext,
  getOrganizationId,
  runUnscoped,
  runWithContext,
  WorkerAbandonedError,
  workerOperation,
} from '@rasta/nest-common';
import { assertNotAuditor, RULE_ADMIN_ROLES } from '../access/access';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { LedgerService } from '../ledger/ledger.service';
import { WalletService } from '../wallet/wallet.service';
import {
  applicableRules,
  evaluate,
  isRefusal,
  levelFor,
  periodKeyFor,
  isoWeekWindow,
  type RewardRuleView,
} from './rule-engine';
import { ECONOMIC_EVENTS } from '../events/events';
import { after, invalidCursor, resolveCursor, type KeysetBoundary } from '../shared/cursor';
import { formatMinor, isStorableMinor, parseMinor } from '../shared/money';
import { nextValidTo } from '../shared/rule-validity';
import type { IdempotentAnswer } from '../shared/idempotency';
import { rewardsGrantedTotal, rewardsSkippedTotal } from '../observability/metrics';
import { ENV } from '../tokens';
import { SERVICE_NAME, type EconomicEnv } from '../config/env';
import { moduleSelected, type ProvinceProfileInput } from '../config/province-profile';
import { Prisma, type Reward, type RewardBalance, type RewardLevel } from '../generated/prisma';
import { reportAfterCommit } from '../prisma/commit-reporting';
import { rewardChangeCause, RULE_ENDPOINT } from './rule-reservation';
import { lockRewardConfiguration } from './configuration-lock';
import { SourceFactsClient } from '../provenance/source-facts.client';
import {
  type IssuanceEvaluationTime,
  type PendingFixtureStore,
  RewardFixtureJournal,
} from './fixture-journal';
import {
  type FixtureHistoryScan,
  type LocalFixtureWorker,
  type LocalRecoveryResult,
  recoverPendingFixtures,
  RewardFixtureRecovery,
} from './fixture-recovery';
import type { LocalPendingFixtureStore } from './fixture-store';
import {
  type IssuanceHistoryPage,
  type IssuancePageRequest,
  type IssuancePostingFixtureStore,
  IssuancePostingSimulation,
  issuanceStatementRequest,
  type PersonalIssuanceBreakdown,
  type PersonalIssuanceCompensationReceipt,
  type PersonalIssuanceCompensationReceiptItem,
  type PersonalIssuanceEligibility,
  type PersonalIssuanceHistoryRequest,
  type PersonalIssuanceOutcome,
  type PersonalIssuanceOutcomePage,
  type PersonalIssuanceRevocation,
  type PersonalIssuanceRevocationPage,
  type PersonalIssuanceStatement,
  type PersonalRevokedIssuancePage,
} from './issuance-posting-simulation';
import { issuanceReaderRoles } from './issuance-reversal-simulation';
import {
  compensationRequest,
  lockPurchaseCompensation,
  type PurchaseCompensationAudit,
  type PurchaseCompensationEffect,
  type PurchaseCompensationEntry,
  type PurchaseCompensationRequest,
  type PurchaseCompensationResult,
  type PurchaseCompensationTransactionResult,
  type VerifiedPartialRefund,
} from './purchase-compensation';
import {
  type PersonalPurchaseBreakdown,
  type PersonalPurchaseCompensationReceipt,
  type PersonalPurchaseHistory,
  type PersonalPurchaseHistoryRequest,
  type PersonalPurchaseOutcome,
  type PersonalPurchaseOutcomeItem,
  type PersonalPurchaseOutcomePage,
  type PersonalPurchaseOutcomeRequest,
  type PersonalPurchaseStatement,
  PurchasePostingSimulation,
  purchaseStatementRoles,
} from './purchase-posting-simulation';
import type { PurchasePointsDecision } from './purchase-points';
import { previewPurchasePointsBreakdown } from './purchase-preview';
import { reservePurchasePoints } from './purchase-reservation';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';
import {
  readOwnedPendingReversals,
  readOwnedPostedReversals,
  readOwnedPurchaseByReversal,
  readOwnedPurchaseReversal,
  readOwnedReservationReversal,
  readOwnedReservationReversals,
  reversalIdSchema,
  type OwnedPurchaseByReversal,
  type OwnedReversedPurchase,
  type PendingPurchaseByReversal,
  type PurchaseReversal,
} from './purchase-reversal';
import type { ReversalReader } from './purchase-reversal-simulation';
import {
  createRewardRuleSchema,
  MAX_PURCHASE_REVERSALS,
  PURCHASE_TRIGGER,
  evaluationKeySchema,
  purchaseReversalsSchema,
  type CreateRewardRuleDto,
  type MyRewardsQuery,
  type PurchaseLookupDto,
  type UpdateRewardRuleDto,
} from './dto';

type StandingLevel = Pick<RewardLevel, 'id' | 'organizationId' | 'name' | 'rank' | 'minPoints'>;
interface RewardStanding {
  balance: (RewardBalance & { level: StandingLevel | null }) | null;
  purchaseSummary?: PurchaseSummary;
  outstandingSummary?: OutstandingSummary;
  outstandingPurchases?: OutstandingPurchase[];
  nextOutstandingCursor?: string;
  rewards: Reward[];
  hasMore: boolean;
  nextCursor?: string;
}

export type RewardOwner = Pick<Reward, 'organizationId' | 'userId'>;
const OUTSTANDING_PURCHASE_LIMIT = 5;
export interface OutstandingSummary extends RewardOwner {
  triggerEvent: typeof PURCHASE_TRIGGER;
  orderCount: number;
  outstandingPoints: number | null;
}
export interface OutstandingPurchase extends RewardOwner {
  triggerEvent: typeof PURCHASE_TRIGGER;
  outcome: 'EVALUATED';
  evaluatedAt: string;
  outstandingRuleCount: number;
  matchedGrantId: string | null;
  evaluationRef?: string;
}
export interface PurchaseReversals extends RewardOwner {
  items: { grantId: string; reversal?: PurchaseReversal }[];
}
export interface PostedPurchaseReversals extends RewardOwner {
  items: OwnedReversedPurchase[];
  nextCursor?: string;
}
export interface UnpostedPurchaseReversals extends RewardOwner {
  items: (EvaluationKey & Extract<OwnedPurchaseByReversal, { grantId: null }>)[];
  nextCursor?: string;
}
export interface PendingPurchaseReversals extends RewardOwner {
  items: (
    | Extract<PendingPurchaseByReversal, { grantId: string }>
    | (EvaluationKey & Extract<PendingPurchaseByReversal, { grantId: null }>)
  )[];
  nextCursor?: string;
}
export const reversalLookupIdsSchema = reversalIdSchema
  .array()
  .min(1)
  .max(MAX_PURCHASE_REVERSALS)
  .refine((ids) => new Set(ids).size === ids.length, 'Reversal IDs must be distinct');

function checkedReversalIds(reversalIds: readonly string[]): string[] {
  const ids = reversalLookupIdsSchema.safeParse(reversalIds);
  if (!ids.success) {
    const message = 'Invalid reversal ID list';
    throw RastaError.validation([{ path: 'reversalIds', message }], message);
  }
  return ids.data;
}

type PurchaseReversalLookupItem =
  | OwnedPurchaseByReversal
  | PendingPurchaseByReversal
  | { grantId: null; evaluation?: never; reversal?: never };
export type PurchaseReversalLookup = RewardOwner & PurchaseReversalLookupItem;
export interface PurchaseReversalLookups extends RewardOwner {
  items: PurchaseReversalLookupItem[];
}
export const MAX_ISSUANCE_LOOKUPS = 5;
export const issuanceLookupIdsSchema = issuanceStatementRequest.shape.issuanceId
  .array()
  .min(1)
  .max(MAX_ISSUANCE_LOOKUPS)
  .refine((ids) => new Set(ids).size === ids.length, 'Issuance IDs must be distinct');
export const MAX_PURCHASE_LOOKUPS = 5;
export const purchaseLookupIdsSchema = prefixedIdSchema(ID_PREFIXES.order)
  .array()
  .min(1)
  .max(MAX_PURCHASE_LOOKUPS)
  .refine((ids) => new Set(ids).size === ids.length, 'Order IDs must be distinct');

function validatedIssuanceLookupIds(issuanceIds: readonly string[]): string[] {
  const ids = issuanceLookupIdsSchema.safeParse(issuanceIds);
  if (!ids.success) {
    throw RastaError.validation([{ path: 'issuanceIds', message: 'Invalid issuance ID list' }]);
  }
  return ids.data;
}

function validatedPurchaseLookupIds(orderIds: readonly string[]): string[] {
  const ids = purchaseLookupIdsSchema.safeParse(orderIds);
  if (!ids.success) {
    throw RastaError.validation([{ path: 'orderIds', message: 'Invalid order ID list' }]);
  }
  return ids.data;
}

export const purchaseLookupEvaluationsSchema = evaluationKeySchema
  .array()
  .min(1)
  .max(MAX_PURCHASE_LOOKUPS)
  .refine(
    (keys) =>
      new Set(keys.map(({ evaluatedAt, evaluationRef }) => evaluatedAt + evaluationRef)).size ===
      keys.length,
    'Evaluation pairs must be distinct',
  );
type PurchaseLookupItem =
  | { grantId: string; reversal?: PurchaseReversal }
  | { grantId: null; evaluation?: 'NO_RULE' }
  | {
      grantId: null;
      evaluation: 'EVALUATED';
      reversal?: OwnedReversedPurchase['reversal'];
      outstandingRuleCount?: number;
      outstandingPoints?: number;
    };
export type PurchaseLookup = RewardOwner & PurchaseLookupItem;
export interface PurchaseLookups extends RewardOwner {
  items: PurchaseLookupItem[];
}
const purchaseIdentity = {
  id: true,
  organizationId: true,
  userId: true,
  triggerEvent: true,
  sourceReference: true,
} as const;

const purchaseEvaluation = {
  organizationId: true,
  subjectUserId: true,
  triggerEvent: true,
  sourceReference: true,
  origin: true,
  outcome: true,
  ruleIds: true,
} as const;

export type RuleUpdateScope = 'purchase-draft' | 'legacy';

export interface PurchaseDraftPreview {
  previewOnly: true;
  proposed: Pick<
    CreateRewardRuleDto,
    'points' | 'condition' | 'periodCap' | 'periodType' | 'validFrom' | 'validTo' | 'label'
  > & {
    organizationId: string;
    triggerEvent: typeof PURCHASE_TRIGGER;
    rewardType: 'POINTS';
    status: 'INACTIVE';
  };
}

export function isPurchaseDraft(row: RewardRuleRow, organizationId: string): boolean {
  return (
    row.organizationId === organizationId &&
    row.triggerEvent === PURCHASE_TRIGGER &&
    row.status === 'INACTIVE' &&
    row.rewardType === 'POINTS' &&
    row.creditPerPointMinor === null
  );
}

function frozenPurchaseRules(ruleIds: readonly string[]): Set<string> | undefined {
  if (!ruleIds.length || ruleIds.some((id) => !id || /\s/u.test(id))) return undefined;
  return new Set(ruleIds);
}

function matchesPurchaseEvaluation(
  row: Prisma.RewardSourceEvaluationGetPayload<{ select: typeof purchaseEvaluation }>,
  scope: RewardOwner,
  orderId: string,
): boolean {
  return (
    row.organizationId === scope.organizationId &&
    row.subjectUserId === scope.userId &&
    row.triggerEvent === PURCHASE_TRIGGER &&
    row.sourceReference === orderId &&
    row.origin === 'EVENT'
  );
}

export interface PurchaseDetail extends RewardOwner {
  reversal?: PurchaseReversal;
  totalPoints: number;
  grossPoints: number;
  outstandingRuleCount?: number;
  outstandingPoints?: number;
  reservationShortfallPoints?: number;
  reservationExcessPoints?: number;
  grants: (RewardOwner & {
    id: string;
    triggerEvent: typeof PURCHASE_TRIGGER;
    matchesEvaluation?: boolean;
    matchesReservationPoints?: boolean;
    reservedPoints?: number;
    points: number;
    grantedAt: string;
  })[];
}

export interface PurchaseDetails extends RewardOwner {
  items: { grantId: string; detail: PurchaseDetail }[];
}

type ReversedPurchaseDetail = Omit<PurchaseDetail, 'reversal' | 'grants'> & {
  reversal: OwnedReversedPurchase['reversal'];
  grants: (PurchaseDetail['grants'][number] & { compensationPoints: number | null })[];
};

export interface PurchaseReversalDetails extends RewardOwner {
  items: ({ grantId: null } | { grantId: string; detail: ReversedPurchaseDetail })[];
}

// Both readers order the complete grant set by grantedAt and id, newest first.
// Never attach an offset to a different grant or expose a partially verified purchase.
function reversedPurchaseDetail(
  purchase: OwnedReversedPurchase | null,
  details: PurchaseDetails['items'],
): PurchaseReversalDetails['items'][number] {
  if (!purchase) return { grantId: null };
  const detail = details.find(({ grantId }) => grantId === purchase.grantId)?.detail;
  if (!detail || detail.grants.length !== purchase.grants.length) return { grantId: null };
  const grants: ReversedPurchaseDetail['grants'] = [];
  for (const [index, grant] of detail.grants.entries()) {
    const verified = purchase.grants[index];
    if (
      !verified ||
      verified.grantId !== grant.id ||
      verified.points !== grant.points ||
      !grant.matchesEvaluation ||
      !grant.matchesReservationPoints
    )
      return { grantId: null };
    grants.push({ ...grant, compensationPoints: verified.compensationPoints });
  }
  return { grantId: purchase.grantId, detail: { ...detail, reversal: purchase.reversal, grants } };
}

export interface PurchaseSummary extends RewardOwner {
  triggerEvent: typeof PURCHASE_TRIGGER;
  grossPoints: number;
  orderCount: number;
  byRule: { ruleGrantId: string; grossPoints: number; grantCount: number }[];
}

interface PurchaseAggregate extends RewardOwner {
  triggerEvent: typeof PURCHASE_TRIGGER;
  isTotal: boolean;
  ruleGrantId: string;
  ruleId: string | null;
  grossPoints: bigint;
  count: bigint;
}

type GrantBounds = { gte?: Date; lt?: Date };
type PurchaseFilter = GrantBounds &
  Pick<MyRewardsQuery, 'discrepancy'> & { rule?: { id: string; grantId: string } };
const tehranDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran' });
const DAY_MS = 86_400_000;

// UTC midnight lies inside the same Tehran day. Find its first instant or
// the first instant after it, including historical days with a skipped midnight.
function grantBoundary(day: string, edge: 'start' | 'end'): Date {
  const midnight = Date.parse(day);
  const target = tehranDay.format(midnight);
  let low = edge === 'start' ? midnight - DAY_MS : midnight;
  let high = low + DAY_MS;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    const sameDay = tehranDay.format(mid) === target;
    if (edge === 'start' ? sameDay : !sameDay) high = mid;
    else low = mid + 1;
  }
  return new Date(low);
}

function inGrantRange(at: Date, bounds: GrantBounds): boolean {
  return (!bounds.gte || at >= bounds.gte) && (!bounds.lt || at < bounds.lt);
}

// Only frozen detail records the amount after clipping. Legacy evaluations
// can establish rule membership without establishing the number of points.
const frozenDetails = Prisma.sql`
    FROM reward_source_evaluation e
    JOIN reward_purchase_reservation_detail d
      ON d.organization_id = e.organization_id AND d.trigger_event = e.trigger_event
     AND d.source_reference = e.source_reference AND d.rule_id = ANY(e.rule_ids)`;

async function purchaseReservationPoints(
  tx: Pick<ExtendedPrismaClient, '$queryRaw'>,
  owner: RewardOwner,
  orderId: string,
  frozen: ReadonlySet<string>,
): Promise<Map<string, number>> {
  type Row = RewardOwner & { ruleId: string; points: number };
  const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
    SELECT e.organization_id AS "organizationId", e.subject_user_id AS "userId",
           d.rule_id AS "ruleId", d.points
    ${frozenDetails}
    WHERE e.organization_id = ${owner.organizationId} AND e.subject_user_id = ${owner.userId}
      AND e.trigger_event = ${PURCHASE_TRIGGER} AND e.source_reference = ${orderId}
      AND e.origin = 'EVENT' AND e.outcome = 'EVALUATED'
  `);
  assertOwnRewardRows(rows);
  const reserved = new Map<string, number>();
  for (const { ruleId, points } of rows) {
    if (
      !frozen.has(ruleId) ||
      reserved.has(ruleId) ||
      !createRewardRuleSchema.shape.points.safeParse(points).success
    )
      throw RastaError.forbidden();
    reserved.set(ruleId, points);
  }
  return reserved;
}

// A posted rule is discharged even if its grant differs from its reservation.
// Only missing evidence for a still-unposted rule makes the remainder unknown.
function outstandingReservationPoints(
  outstanding: ReadonlySet<string>,
  reserved: ReadonlyMap<string, number>,
): number | undefined {
  let total = 0;
  for (const id of outstanding) {
    const points = reserved.get(id);
    if (points === undefined) return undefined;
    total += points;
  }
  if (!Number.isSafeInteger(total)) throw RastaError.forbidden();
  return total;
}

// Compare only posted frozen rules. A missing amount makes both directions
// unknown, even when the remaining grants would cancel each other out.
function postedReservationDifferences(
  grants: PurchaseDetail['grants'],
): { reservationShortfallPoints: number; reservationExcessPoints: number } | undefined {
  let reservationShortfallPoints = 0;
  let reservationExcessPoints = 0;
  for (const { matchesEvaluation, points, reservedPoints } of grants) {
    if (!matchesEvaluation) continue;
    if (reservedPoints === undefined) return undefined;
    const difference = points - reservedPoints;
    if (difference < 0) reservationShortfallPoints -= difference;
    else reservationExcessPoints += difference;
  }
  if (
    !Number.isSafeInteger(reservationShortfallPoints) ||
    !Number.isSafeInteger(reservationExcessPoints)
  )
    throw RastaError.forbidden();
  return { reservationShortfallPoints, reservationExcessPoints };
}

type OutstandingStatus = MyRewardsQuery['outstandingStatus'];
const UNPOSTED_REVERSALS = 'unpostedReversals';
const POSTED_REVERSALS = 'postedReversals';
const PENDING_REVERSALS = 'pendingReversals';
type ReversalCursorScope =
  typeof UNPOSTED_REVERSALS | typeof POSTED_REVERSALS | typeof PENDING_REVERSALS;
type EvaluationCursorScope = OutstandingStatus | ReversalCursorScope;
const reversalViews = new Map<EvaluationCursorScope, string>([
  [UNPOSTED_REVERSALS, 'unposted'],
  [POSTED_REVERSALS, 'posted'],
  [PENDING_REVERSALS, 'pending'],
]);

// An opaque discriminator for simultaneous decisions, never an authorization credential.
function evaluationReference(
  owner: RewardOwner,
  evaluatedAt: Date,
  source: string,
  cursorScope?: EvaluationCursorScope,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        owner.organizationId,
        owner.userId,
        evaluatedAt,
        source,
        ...(cursorScope ? [cursorScope] : []),
      ]),
    )
    .digest('hex');
}

type EvaluationKey = Extract<PurchaseLookupDto, { evaluationRef: string }>;
type OwnedEvaluation = Prisma.RewardSourceEvaluationGetPayload<{
  select: typeof purchaseEvaluation & { evaluatedAt: true };
}>;

// Resolve an opaque reference without loading every rule list from a burst of
// simultaneous evaluations. The source is unique within this tenant and trigger.
const EVALUATION_TIE_BATCH = 64;

async function findOwnedEvaluation(
  tx: Pick<ExtendedPrismaClient, 'rewardSourceEvaluation'>,
  scope: RewardOwner,
  input: EvaluationKey,
  cursorScope?: EvaluationCursorScope,
): Promise<OwnedEvaluation | undefined> {
  let before: string | undefined;
  for (;;) {
    const ties: OwnedEvaluation[] = await tx.rewardSourceEvaluation.findMany({
      where: {
        organizationId: scope.organizationId,
        subjectUserId: scope.userId,
        triggerEvent: PURCHASE_TRIGGER,
        origin: 'EVENT',
        outcome: 'EVALUATED',
        evaluatedAt: new Date(input.evaluatedAt),
        ...(before !== undefined && { sourceReference: { lt: before } }),
      },
      orderBy: { sourceReference: 'desc' },
      take: EVALUATION_TIE_BATCH,
      select: { ...purchaseEvaluation, evaluatedAt: true },
    });
    const match = ties.find(
      (row) =>
        matchesPurchaseEvaluation(row, scope, row.sourceReference) &&
        row.outcome === 'EVALUATED' &&
        row.evaluatedAt.toISOString() === input.evaluatedAt &&
        evaluationReference(scope, row.evaluatedAt, row.sourceReference, cursorScope) ===
          input.evaluationRef,
    );
    const last = ties.at(-1);
    if (match || !last || ties.length < EVALUATION_TIE_BATCH) return match;
    before = last.sourceReference;
  }
}

// A millisecond UTC instant occupies 32 base64url characters. Never put the
// order reference in a URL. An anchor remains valid after its last grant posts.
const INSTANT_CHARS = 32;
function evaluationCursor(
  owner: RewardOwner,
  last: { evaluatedAt: Date; sourceReference: string },
  cursorScope: EvaluationCursorScope,
): string {
  const time = Buffer.from(last.evaluatedAt.toISOString()).toString('base64url');
  return time + evaluationReference(owner, last.evaluatedAt, last.sourceReference, cursorScope);
}

async function evaluationBoundary(
  tx: Pick<ExtendedPrismaClient, 'rewardSourceEvaluation'>,
  owner: RewardOwner,
  cursor: string,
  cursorScope: EvaluationCursorScope,
): Promise<Prisma.Sql> {
  const encoded = cursor.slice(0, INSTANT_CHARS);
  const input = evaluationKeySchema.safeParse({
    evaluatedAt: Buffer.from(encoded, 'base64url').toString('utf8'),
    evaluationRef: cursor.slice(INSTANT_CHARS),
  });
  const anchor = input.success && (await findOwnedEvaluation(tx, owner, input.data, cursorScope));
  if (!anchor) {
    const view = reversalViews.get(cursorScope);
    const path = view ? 'cursor' : 'outstandingCursor';
    const message = view
      ? `Invalid ${view} reversal cursor`
      : 'Invalid outstanding purchase cursor';
    throw RastaError.validation([{ path, message }], message);
  }
  return Prisma.sql`AND (e.evaluated_at, e.source_reference) < (${anchor.evaluatedAt}, ${anchor.sourceReference})`;
}

// Deduplicate by frozen rule before summing. Different rules may reserve
// the same amount. Only missing evidence on an unposted rule matters.
function outstandingEvaluations(owner: RewardOwner, withPoints: boolean): Prisma.Sql {
  // Match lookupPurchase's newest frozen grant. A reversal belongs to that
  // specific grant, even when several grants share the same order.
  const anchor = Prisma.sql`(array_agg(r.id ORDER BY r.granted_at DESC, r.id DESC)
                             FILTER (WHERE r.id IS NOT NULL))[1] AS anchor`;
  const amounts = Prisma.sql`CASE WHEN bool_and(d.points IS NOT NULL AND d.points BETWEEN 1 AND ${createRewardRuleSchema.shape.points.maxValue})
                           FILTER (WHERE r.id IS NULL)
                       THEN SUM(d.points) FILTER (WHERE r.id IS NULL) END AS points`;
  const details = Prisma.sql`LEFT JOIN reward_purchase_reservation_detail d
           ON d.organization_id = e.organization_id AND d.trigger_event = e.trigger_event
          AND d.source_reference = e.source_reference AND d.rule_id = f.rule_id`;
  return Prisma.sql`
    FROM reward_source_evaluation e
    CROSS JOIN LATERAL (
      SELECT (COUNT(*) FILTER (WHERE r.id IS NULL))::int AS remaining,
             ${withPoints ? amounts : anchor}
      FROM (SELECT DISTINCT rule_id FROM unnest(e.rule_ids) AS ids(rule_id)) f
      LEFT JOIN reward r ON r.organization_id = e.organization_id AND r.user_id = e.subject_user_id
           AND r.trigger_event = e.trigger_event AND r.source_reference = e.source_reference
           AND r.rule_id = f.rule_id
      ${withPoints ? details : Prisma.empty}
      HAVING bool_and(f.rule_id IS NOT NULL AND f.rule_id COLLATE "C" ~ ${frozenRuleIdPattern})
    ) rules
    WHERE e.organization_id = ${owner.organizationId} AND e.subject_user_id = ${owner.userId}
      AND e.trigger_event = ${PURCHASE_TRIGGER} AND e.origin = 'EVENT' AND e.outcome = 'EVALUATED'
      AND rules.remaining > 0`;
}

async function outstandingTotals(
  tx: Pick<ExtendedPrismaClient, '$queryRaw'>,
  owner: RewardOwner,
): Promise<OutstandingSummary> {
  type Row = RewardOwner & {
    triggerEvent: typeof PURCHASE_TRIGGER;
    orderCount: bigint;
    outstandingPoints: bigint | null;
  };
  const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
    SELECT e.organization_id AS "organizationId", e.subject_user_id AS "userId",
           e.trigger_event AS "triggerEvent", COUNT(*) AS "orderCount",
           CASE WHEN bool_and(rules.points IS NOT NULL) THEN SUM(rules.points)::bigint END AS "outstandingPoints"
    ${outstandingEvaluations(owner, true)}
    GROUP BY e.organization_id, e.subject_user_id, e.trigger_event
  `);
  const [row] = rows;
  if (!rows.length)
    return { ...owner, triggerEvent: PURCHASE_TRIGGER, orderCount: 0, outstandingPoints: 0 };
  if (
    !row ||
    rows.length !== 1 ||
    typeof row.orderCount !== 'bigint' ||
    row.orderCount <= 0n ||
    (row.outstandingPoints !== null && typeof row.outstandingPoints !== 'bigint')
  )
    throw RastaError.forbidden();
  return {
    organizationId: row.organizationId,
    userId: row.userId,
    triggerEvent: row.triggerEvent,
    orderCount: Number(row.orderCount),
    outstandingPoints: row.outstandingPoints === null ? null : Number(row.outstandingPoints),
  };
}

// Limit after subtracting owned grants so completed orders never crowd out open ones.
async function outstandingPage(
  tx: Pick<ExtendedPrismaClient, '$queryRaw'>,
  owner: RewardOwner,
  boundary: Prisma.Sql,
  status: OutstandingStatus,
): Promise<{ outstandingPurchases: OutstandingPurchase[]; nextOutstandingCursor?: string }> {
  // Match posted grants only against the evaluation's distinct frozen rules.
  const posted =
    status === 'unposted'
      ? Prisma.sql`AND rules.anchor IS NULL`
      : status === 'partial'
        ? Prisma.sql`AND rules.anchor IS NOT NULL`
        : Prisma.empty;
  type Row = Omit<OutstandingPurchase, 'evaluatedAt' | 'evaluationRef'> & {
    evaluatedAt: Date;
    sourceReference: string;
  };
  const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
    SELECT e.organization_id AS "organizationId", e.subject_user_id AS "userId",
           e.trigger_event AS "triggerEvent", e.outcome, e.evaluated_at AS "evaluatedAt",
           e.source_reference AS "sourceReference", rules.remaining AS "outstandingRuleCount", rules.anchor AS "matchedGrantId"
    ${outstandingEvaluations(owner, false)} ${posted} ${boundary}
    ORDER BY e.evaluated_at DESC, e.source_reference DESC
    LIMIT ${OUTSTANDING_PURCHASE_LIMIT + 1}
  `);
  assertOwnRewardRows(rows);
  const outstandingPurchases = rows
    .slice(0, OUTSTANDING_PURCHASE_LIMIT)
    .map(
      ({
        organizationId,
        userId,
        triggerEvent,
        outcome,
        evaluatedAt,
        outstandingRuleCount,
        matchedGrantId,
        sourceReference,
      }) => ({
        organizationId,
        userId,
        triggerEvent,
        outcome,
        evaluatedAt: evaluatedAt.toISOString(),
        outstandingRuleCount,
        matchedGrantId,
        ...(matchedGrantId === null && {
          evaluationRef: evaluationReference(owner, evaluatedAt, sourceReference),
        }),
      }),
    );
  const last = rows[OUTSTANDING_PURCHASE_LIMIT - 1];
  if (!last || rows.length <= OUTSTANDING_PURCHASE_LIMIT) return { outstandingPurchases };
  return {
    outstandingPurchases,
    nextOutstandingCursor: evaluationCursor(owner, last, status),
  };
}

// Match frozenPurchaseRules' ECMAScript whitespace set even under a C database
// locale, where [:space:] misses non-breaking spaces and other Unicode separators.
const frozenRuleIdPattern =
  '^[^\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$';

// Qualify the entire order before choosing its head or aggregating grants.
// Compare each grant independently so opposite differences never cancel.
// Only rule membership can be established without a frozen amount.
function purchaseDiscrepancy(kind: PurchaseFilter['discrepancy']): Prisma.Sql {
  if (!kind) return Prisma.empty;
  const comparison = {
    points: Prisma.sql`posted.points <> d.points`,
    shortfall: Prisma.sql`posted.points < d.points`,
    excess: Prisma.sql`posted.points > d.points`,
    evaluation: undefined,
  }[kind];
  return Prisma.sql`AND EXISTS (
    SELECT 1 ${comparison ? frozenDetails : Prisma.sql`FROM reward_source_evaluation e`}
    JOIN reward posted ON posted.organization_id = e.organization_id
      AND posted.user_id = e.subject_user_id AND posted.trigger_event = e.trigger_event
      AND posted.source_reference = e.source_reference
    WHERE e.organization_id = reward.organization_id AND e.subject_user_id = reward.user_id
      AND e.trigger_event = reward.trigger_event AND e.source_reference = reward.source_reference
      AND e.origin = 'EVENT' AND e.outcome = 'EVALUATED'
      AND cardinality(e.rule_ids) > 0
      ${
        comparison
          ? Prisma.sql`AND posted.rule_id = d.rule_id AND d.points > 0 AND posted.points > 0 AND ${comparison}`
          : Prisma.sql`AND posted.rule_id <> ALL(e.rule_ids)`
      }
      AND NOT EXISTS (
        SELECT 1 FROM unnest(e.rule_ids) AS f(rule_id)
        WHERE f.rule_id IS NULL OR f.rule_id COLLATE "C" !~ ${frozenRuleIdPattern}
      )
  )`;
}

function purchaseScope(owner: RewardOwner, bounds: PurchaseFilter): Prisma.Sql {
  return Prisma.sql`WHERE organization_id = ${owner.organizationId} AND user_id = ${owner.userId}
       AND trigger_event = ${PURCHASE_TRIGGER}
       ${bounds.rule ? Prisma.sql`AND rule_id = ${bounds.rule.id}` : Prisma.empty}
       ${bounds.gte ? Prisma.sql`AND granted_at >= ${bounds.gte}` : Prisma.empty}
       ${bounds.lt ? Prisma.sql`AND granted_at < ${bounds.lt}` : Prisma.empty}
       ${purchaseDiscrepancy(bounds.discrepancy)}`;
}

type PurchaseHead = Pick<Reward, keyof typeof purchaseIdentity | 'grantedAt' | 'ruleId'>;

// Pick each order's newest matching grant BEFORE applying the keyset. Otherwise
// an older sibling could become the head again on every subsequent page.
async function purchaseHeads(
  tx: Pick<ExtendedPrismaClient, '$queryRaw'>,
  owner: RewardOwner,
  bounds: PurchaseFilter,
  boundary: KeysetBoundary | undefined,
  limit: number,
): Promise<PurchaseHead[]> {
  const rows = await tx.$queryRaw<PurchaseHead[]>(Prisma.sql`
    SELECT * FROM (
      SELECT DISTINCT ON (source_reference) id, organization_id AS "organizationId",
             user_id AS "userId", trigger_event AS "triggerEvent",
             rule_id AS "ruleId", source_reference AS "sourceReference", granted_at AS "grantedAt"
        FROM reward
        ${purchaseScope(owner, bounds)}
       ORDER BY source_reference, granted_at DESC, id DESC
    ) AS heads
    ${boundary ? Prisma.sql`WHERE ("grantedAt", id) <= (${boundary.at}, ${boundary.id})` : Prisma.empty}
    ORDER BY "grantedAt" DESC, id DESC
    LIMIT ${limit + 1 + (boundary ? 1 : 0)}
  `);
  assertOwnRewardRows(rows);
  if (
    rows.some(
      (row) =>
        (bounds.rule && row.ruleId !== bounds.rule.id) ||
        row.triggerEvent !== PURCHASE_TRIGGER ||
        !inGrantRange(row.grantedAt, bounds),
    )
  ) {
    throw RastaError.forbidden();
  }
  // Include the anchor to reject a sibling or a cursor superseded by a new grant.
  if (!boundary) return rows;
  if (rows[0]?.id !== boundary.id) throw invalidCursor();
  return rows.slice(1);
}

// Each matching rule can grant points for the same order. Only the order count
// is distinct. The cursor and balance adjustments never narrow this aggregate.
async function purchaseTotals(
  tx: Pick<ExtendedPrismaClient, '$queryRaw'>,
  owner: RewardOwner,
  bounds: PurchaseFilter,
): Promise<PurchaseSummary> {
  // Number rules by contribution within this filter. Never read mutable rule
  // labels (including inaccessible legacy metadata) or project rule IDs.
  const rows = await tx.$queryRaw<PurchaseAggregate[]>(Prisma.sql`
    SELECT organization_id AS "organizationId", user_id AS "userId", trigger_event AS "triggerEvent",
           rule_id AS "ruleId", MIN(id) AS "ruleGrantId",
           GROUPING(rule_id) = 1 AS "isTotal", SUM(points) AS "grossPoints",
           CASE WHEN GROUPING(rule_id) = 1 THEN COUNT(DISTINCT source_reference)
                ELSE COUNT(*) END AS "count"
      FROM reward
     ${purchaseScope(owner, bounds)}
     GROUP BY organization_id, user_id, trigger_event, GROUPING SETS ((), (rule_id))
     ORDER BY "isTotal" DESC, "grossPoints" DESC, rule_id
  `);
  const summary = { ...owner, triggerEvent: PURCHASE_TRIGGER } as const;
  if (!rows.length) return { ...summary, grossPoints: 0, orderCount: 0, byRule: [] };
  assertOwnRewardRows(rows);
  const [total, ...rules] = rows;
  if (total?.isTotal !== true || rows.some((row) => row.triggerEvent !== PURCHASE_TRIGGER)) {
    throw RastaError.forbidden();
  }
  const grossPoints = Number(total.grossPoints);
  const orderCount = Number(total.count);
  if (!Number.isSafeInteger(grossPoints) || !Number.isSafeInteger(orderCount) || orderCount < 1) {
    throw RastaError.forbidden();
  }
  let points = 0n;
  let grants = 0n;
  const byRule = rules.map((row) => {
    // A rule grants at most once per source. Positive subtotals are bounded
    // by the checked grand total once the exact sums reconcile.
    if (
      row.isTotal !== false ||
      !row.ruleGrantId ||
      (bounds.rule &&
        (rules.length !== 1 || row.ruleId !== bounds.rule.id || row.count !== total.count)) ||
      row.count < 1n ||
      row.count > total.count ||
      row.grossPoints < row.count
    ) {
      throw RastaError.forbidden();
    }
    points += row.grossPoints;
    grants += row.count;
    return {
      ruleGrantId: bounds.rule?.grantId ?? row.ruleGrantId,
      grossPoints: Number(row.grossPoints),
      grantCount: Number(row.count),
    };
  });
  if (points !== total.grossPoints || grants < total.count) throw RastaError.forbidden();
  return { ...summary, grossPoints, orderCount, byRule };
}

function rewardReader(): RewardOwner {
  const organizationId = getOrganizationId();
  const userId = getContext().userId;
  if (!userId) throw RastaError.forbidden('This request has no user identity to read rewards for');
  return { organizationId, userId };
}

/** Bind every row to the authenticated reader, even if a scoped lookup returned a mixed set. */
export function assertOwnRewardRows(rows: readonly RewardOwner[]): void {
  const { organizationId, userId } = rewardReader();
  if (!Array.isArray(rows)) throw RastaError.forbidden();
  for (const row of rows) {
    if (!row || row.organizationId !== organizationId || row.userId !== userId) {
      throw RastaError.forbidden();
    }
  }
}

/** Check the entire snapshot before releasing any points, journal references or level details. */
export function assertOwnRewardStanding(
  {
    balance,
    rewards,
    purchaseSummary,
    outstandingPurchases,
    outstandingSummary,
    nextOutstandingCursor,
  }: RewardStanding,
  triggerEvent?: MyRewardsQuery['triggerEvent'],
): void {
  assertOwnRewardRows(rewards);
  if (outstandingSummary !== undefined) {
    assertOwnRewardRows([outstandingSummary]);
    const { triggerEvent: event, orderCount, outstandingPoints } = outstandingSummary;
    if (
      triggerEvent !== PURCHASE_TRIGGER ||
      event !== PURCHASE_TRIGGER ||
      !Number.isSafeInteger(orderCount) ||
      orderCount < (outstandingPurchases?.length ?? 0) + Number(!!nextOutstandingCursor) ||
      (orderCount === 0
        ? outstandingPoints !== 0
        : outstandingPoints !== null &&
          (!Number.isSafeInteger(outstandingPoints) || outstandingPoints < orderCount))
    )
      throw RastaError.forbidden();
  }
  if (triggerEvent === PURCHASE_TRIGGER) {
    if (purchaseSummary?.triggerEvent !== PURCHASE_TRIGGER) throw RastaError.forbidden();
    assertOwnRewardRows([purchaseSummary]);
    // The total covers every page in this snapshot. A posted grant rules out an empty statement.
    if (rewards.length > 0 && (purchaseSummary.orderCount < 1 || purchaseSummary.grossPoints < 1))
      throw RastaError.forbidden();
    if (outstandingPurchases !== undefined) {
      assertOwnRewardRows(outstandingPurchases);
      if (
        outstandingPurchases.length > OUTSTANDING_PURCHASE_LIMIT ||
        outstandingPurchases.some(
          (row) =>
            row.triggerEvent !== PURCHASE_TRIGGER ||
            row.outcome !== 'EVALUATED' ||
            !Number.isSafeInteger(row.outstandingRuleCount) ||
            row.outstandingRuleCount <= 0 ||
            (row.matchedGrantId !== null && !balance),
        )
      )
        throw RastaError.forbidden();
    }
  } else if (purchaseSummary !== undefined || outstandingPurchases !== undefined) {
    throw RastaError.forbidden();
  }
  if (triggerEvent !== undefined && rewards.some((row) => row.triggerEvent !== triggerEvent)) {
    throw RastaError.forbidden();
  }
  if (balance === null) return;
  assertOwnRewardRows([balance]);

  const { levelId, level } = balance;
  if (levelId === null && level === null) return;
  if (
    !levelId ||
    level?.id !== levelId ||
    (level.organizationId !== null && level.organizationId !== balance.organizationId)
  ) {
    throw RastaError.forbidden();
  }
}

/** Reject the whole list before exposing any credit rates or author identities. */
export function assertVisibleRewardRules(
  rows: readonly RewardRuleRow[],
  triggerEvent?: string,
): void {
  const organizationId = getOrganizationId();
  if (!Array.isArray(rows)) throw RastaError.forbidden();
  for (const row of rows) {
    if (
      !row ||
      (row.organizationId !== null && row.organizationId !== organizationId) ||
      (triggerEvent !== undefined && row.triggerEvent !== triggerEvent)
    ) {
      throw RastaError.forbidden();
    }
  }
}

export interface PersonalIssuanceStatementItem {
  issuanceId: string;
  statement: PersonalIssuanceStatement | null;
}

export interface PersonalIssuanceBreakdownItem {
  issuanceId: string;
  statement: PersonalIssuanceBreakdown | null;
}

export interface PersonalIssuanceOutcomeItem {
  issuanceId: string;
  outcome: PersonalIssuanceOutcome | null;
}

export interface PersonalPurchaseStatementItem {
  orderId: string;
  statement: PersonalPurchaseStatement | null;
}

export interface PersonalPurchaseReversalReceiptItem {
  receipt: PersonalPurchaseCompensationReceipt | null;
}

export interface PersonalPurchaseCompensationReceiptItem extends PersonalPurchaseReversalReceiptItem {
  orderId: string;
}

export interface PersonalPurchaseBreakdownItem {
  orderId: string;
  statement: PersonalPurchaseBreakdown | null;
}

type StatementFixtures = {
  readonly parts: Pick<
    PurchasePostingSimulation,
    | 'myStatement'
    | 'myBreakdown'
    | 'myOutcome'
    | 'myCompensationReceipt'
    | 'myCompensationReceiptByReversal'
    | 'myHistory'
    | 'myOutcomeHistory'
  > | null;
  readonly insurance: Pick<
    IssuancePostingSimulation,
    | 'myEligibility'
    | 'myStatement'
    | 'myBreakdown'
    | 'myOutcome'
    | 'myCompensationReceipt'
    | 'myRevocation'
    | 'myRevocations'
    | 'myOutcomeHistory'
    | 'myRevokedOutcomes'
    | 'historyPage'
  > | null;
};

type FixtureStatementReaders = {
  purchases?: ReversalReader;
  issuances?: { owner: IssuancePostingFixtureStore['owner']; asOf: IssuanceEvaluationTime };
};

type StatementReader = {
  readonly store: PendingFixtureStore;
  readonly profile: ProvinceProfileInput;
  readonly worker: ReturnType<typeof getContext>;
  readonly parts?: () => StatementFixtures['parts'];
  readonly insurance?: () => StatementFixtures['insurance'];
};

function snapshotStatementProfile(profile: ProvinceProfileInput): ProvinceProfileInput {
  if (!profile || typeof profile === 'string') return profile;
  if (!Array.isArray(profile.modules)) return undefined;
  return { ...profile, modules: [...profile.modules] };
}

/**
 * Rewards (docs/10 § 10.8, ADR-033).
 *
 * ## Points always; rial only when configured
 *
 * Every rule grants points. A rule grants *money* only when
 * `creditPerPointMinor` is set, and there is no default — the share of
 * commission that funds rewards is docs/24 Q-09 and still open. A points-only
 * reward posts **no journal**: a zero-amount ledger entry would break
 * `ck_ledger_entry_amount_positive` and would assert nothing anyway.
 *
 * ## The cap is enforced under a lock, not before one
 *
 * docs/10 § 10.12 requires that `periodCap` hold "even with parallel events".
 * A count taken before the write is a read-modify-write: two concurrent
 * triggers both see room and both grant. So every grant for a subject takes a
 * row lock on that subject's `reward_balance` first, which serialises grants
 * per subject and makes the count still true when it is acted on.
 *
 * ## A reward needs a person
 *
 * `Reward.userId` is not nullable. A trigger with no user actor grants nothing
 * and is counted in `rasta_economic_rewards_skipped_total{reason="no_actor"}`,
 * because the reward model in docs/10 § 10.8 is about rewarding *behaviour* —
 * and a level nobody holds is not an incentive. The event catalogue agrees:
 * `REWARD_GRANTED` carries `userId`.
 */
@Injectable()
export class RewardService {
  readonly moduleEnabled: boolean;

  private readonly purchaseOwner?: SourceFactsClient;
  readonly #restoredStatements = new Map<string, StatementReader | symbol>();

  /** Internal preview only. Never spend the result or infer the buyer from the caller. */
  async previewOrderRewards(event: unknown) {
    if (!this.purchaseOwner) return { eligible: false, reason: 'DISABLED' } as const;
    return previewPurchasePointsBreakdown(
      event,
      {
        marketplace: this.purchaseOwner,
        platformOrganizationId: this.env.ECONOMIC_PLATFORM_ORGANIZATION_ID,
        db: this.prisma.client,
        profile: this.env.RASTA_PROVINCE_PROFILE,
      },
      new Date(),
    );
  }

  /** Freeze verified eligibility only until the refund path is wired end to end. */
  async processOrderRewards(event: unknown): Promise<PurchasePointsDecision> {
    const mode = this.env.ECONOMIC_PURCHASE_REWARD_MODE;
    if (!this.purchaseOwner || (mode !== 'RESERVE' && mode !== 'POINTS'))
      return { eligible: false, reason: 'DISABLED' };
    return reservePurchasePoints(
      event,
      {
        db: this.prisma,
        marketplace: this.purchaseOwner,
        platformOrganizationId: this.env.ECONOMIC_PLATFORM_ORGANIZATION_ID,
        profile: this.env.RASTA_PROVINCE_PROFILE,
      },
      new Date(),
    );
  }

  private purchaseReversalClaim(
    request: unknown,
  ): PurchaseCompensationRequest | 'DISABLED' | 'SOURCE_UNCONFIRMED' {
    const mode = this.env.ECONOMIC_PURCHASE_REWARD_MODE;
    if (!this.purchaseOwner || (mode !== 'RESERVE' && mode !== 'POINTS')) return 'DISABLED';
    const claim = compensationRequest.safeParse(request);
    // Envelope provenance gives a user precedence over the service actor.
    if (!claim.success || getContext().userId) return 'SOURCE_UNCONFIRMED';
    return claim.data;
  }

  /**
   * Settlement calls this after journaling and marking the case APPLIED, under
   * the tenant's economic SYSTEM context. The caller owns commit and must abort
   * on SOURCE_UNCONFIRMED or a thrown error. COMPENSATED is provisional until
   * commit. Partial coverage, no grants and replay leave rewards unchanged.
   */
  async reconcilePurchaseReversalInTransaction(
    tx: ExtendedPrismaClient,
    request: unknown,
  ): Promise<PurchaseCompensationTransactionResult> {
    const claim = this.purchaseReversalClaim(request);
    if (typeof claim === 'string') return claim;
    try {
      const effect = await this.offsetPurchaseGrants(tx, claim);
      if (typeof effect === 'string') return effect;
      await this.auditPurchaseReversal(tx, effect);
      return 'COMPENSATED';
    } catch {
      // A returned failure could commit the offsets without their evidence.
      throw RastaError.upstreamUnavailable(SERVICE_NAME);
    }
  }

  /** Compatibility helper for isolated recovery fixtures. */
  async reconcilePurchaseReversal(
    request: unknown,
    appendAudit: PurchaseCompensationAudit,
  ): Promise<PurchaseCompensationResult> {
    const claim = this.purchaseReversalClaim(request);
    if (typeof claim === 'string') return claim;
    if (typeof appendAudit !== 'function') return 'UPSTREAM_UNAVAILABLE';
    try {
      return await this.prisma.transaction(async (tx) => {
        const effect = await this.offsetPurchaseGrants(tx, claim);
        if (typeof effect === 'string') return effect;
        if ((await appendAudit(tx, effect)) !== 1)
          throw RastaError.upstreamUnavailable(SERVICE_NAME);
        return 'COMPENSATED';
      });
    } catch {
      return 'UPSTREAM_UNAVAILABLE';
    }
  }

  private async offsetPurchaseGrants(
    tx: ExtendedPrismaClient,
    claim: PurchaseCompensationRequest,
  ): Promise<PurchaseCompensationEffect> {
    const plan = await lockPurchaseCompensation(
      tx,
      claim,
      this.env.ECONOMIC_PLATFORM_ORGANIZATION_ID,
    );
    if (typeof plan === 'string') return plan;
    if ('status' in plan) {
      await this.auditPurchaseReversal(tx, plan);
      return plan.status;
    }
    const { organizationId, orderId, userId, grants, points } = plan;
    const balance = await this.lockBalance(tx, organizationId, userId);
    if (balance.totalPoints < points) return 'SOURCE_UNCONFIRMED';

    // A sibling case and a redelivery share the same immutable award key.
    // An unexpected conflict must roll back every line in this batch.
    const inserted = await tx.$executeRaw`
      INSERT INTO reward_purchase_reservation_compensation_detail
        (organization_id, trigger_event, source_reference, rule_id,
         reserved_points, compensation_points)
      SELECT ${organizationId}, ${PURCHASE_TRIGGER}, ${orderId}, d.rule_id, d.points, -d.points
        FROM unnest(${grants.map((g) => g.ruleId)}::text[], ${grants.map((g) => g.points)}::integer[])
          AS d(rule_id, points)
      ON CONFLICT (organization_id, trigger_event, source_reference, rule_id) DO NOTHING
    `;
    if (inserted !== grants.length) throw RastaError.upstreamUnavailable(SERVICE_NAME);
    const totalPoints = balance.totalPoints - points;
    const at = new Date();
    const { levelId } = await this.applyLevel(
      tx,
      organizationId,
      userId,
      totalPoints,
      balance.levelId,
      0n,
      at,
      'reversal',
    );
    return {
      ...plan,
      actor: SERVICE_NAME,
      correlationId: getContext().correlationId,
      occurredAt: at.toISOString(),
      totalPoints,
      previousLevelId: balance.levelId,
      levelId,
    };
  }

  private async auditPurchaseReversal(
    tx: ExtendedPrismaClient,
    entry: PurchaseCompensationEntry | VerifiedPartialRefund,
  ): Promise<void> {
    const { organizationId, reversalId } = entry;
    const partial = 'status' in entry;
    const resourceType = partial ? 'PurchaseRewardPartialRefund' : 'PurchaseRewardCompensation';
    const partitionKey = partial
      ? `${organizationId}:${resourceType}:${reversalId}`
      : `${organizationId}:${entry.orderId}`;
    // The transaction and settlement locks serialize replays. A dedicated
    // one-event stream retains the receipt after published messages expire.
    // Its allocation and the audit row roll back together on any failure.
    const receiptSequence = 1;
    if (partial) {
      const stream = await tx.outboxStreamSequence.findUnique({
        where: { topic_partitionKey: { topic: AUDIT_TRAIL_TOPIC, partitionKey } },
        select: { nextSeq: true },
      });
      if (stream?.nextSeq === BigInt(receiptSequence + 1)) return;
      if (stream) throw RastaError.upstreamUnavailable(SERVICE_NAME);
    }
    const payload = {
      organizationId,
      actor: { type: 'SERVICE', id: partial ? SERVICE_NAME : entry.actor, roles: ['SYSTEM'] },
      action: partial ? 'reward.purchase.observe_partial_refund' : 'reward.purchase.compensate',
      resourceType,
      resourceId: reversalId,
      outcome: 'SUCCESS',
      ...(partial
        ? {}
        : {
            changes: [
              {
                field: 'totalPoints',
                from: entry.totalPoints + entry.points,
                to: entry.totalPoints,
              },
              ...(entry.previousLevelId === entry.levelId
                ? []
                : [{ field: 'levelId', from: entry.previousLevelId, to: entry.levelId }]),
            ],
          }),
    };
    const streamSeq = await allocateStreamSeqSql(tx, AUDIT_TRAIL_TOPIC, partitionKey);
    if (partial && streamSeq !== receiptSequence)
      throw RastaError.upstreamUnavailable(SERVICE_NAME);
    const row = buildOutboxRow(
      {
        aggregateType: resourceType,
        aggregateId: reversalId,
        eventName: AUDIT_EVENT_RECORDED,
        eventVersion: AUDIT_EVENT_RECORDED_VERSION,
        topic: AUDIT_TRAIL_TOPIC,
        organizationId,
        occurredAt: partial ? new Date() : new Date(entry.occurredAt),
        payload,
        partitionKey,
        streamSeq,
        streamKey: partitionKey,
      },
      { producer: SERVICE_NAME, producerVersion: this.env.SERVICE_VERSION },
    );
    const envelope = parseEnvelope(row.payload, auditTrailPayloadSchemaV1);
    const inserted = await tx.outboxMessage.create({
      data: { ...row, payload: envelope },
      select: { id: true },
    });
    if (inserted.id !== row.id) throw RastaError.upstreamUnavailable(SERVICE_NAME);
  }

  // The legacy worker subscribes to both fleet and maintenance. Neither is
  // eligible in this fork. Enabling awards requires approved, scoped sources
  // and a replay policy for retained events, independent of module selection.
  get grantsEnabled(): boolean {
    return false;
  }

  get grantsAvailable(): boolean {
    return this.moduleEnabled === true && this.grantsEnabled === true;
  }

  // POINTS must stay reservation-only while the worker only sees order completions.
  get purchasePostingAvailable(): boolean {
    return false;
  }

  // Configuration support is independent of permission to grant points.
  get purchaseTriggerAvailable(): boolean {
    return (
      this.moduleEnabled === true &&
      createRewardRuleSchema.shape.triggerEvent.safeParse(PURCHASE_TRIGGER).success
    );
  }

  get orderRuleCreationAvailable(): boolean {
    return this.purchaseTriggerAvailable;
  }

  private assertPurchaseDraftAdmin(): void {
    assertNotAuditor();
    const actor = getContext();
    if (!this.orderRuleCreationAvailable || actor.authType !== 'USER' || !actor.userId) {
      throw RastaError.forbidden('ویرایش پیش‌نویس پاداش خرید مجاز نیست.');
    }
    assertRolesAdmitted(actor.roles, { required: RULE_ADMIN_ROLES });
  }

  private assertPurchaseDraftWrite(key?: string): void {
    this.assertPurchaseDraftAdmin();
    if (!key) throw RastaError.forbidden('ویرایش پیش‌نویس پاداش خرید مجاز نیست.');
  }

  // A draft can never inherit a legacy trigger, platform-wide scope or ACTIVE default.
  private assertPurchaseDraftTerms(
    dto: CreateRewardRuleDto,
  ): asserts dto is PurchaseDraftPreview['proposed'] {
    if (
      dto.triggerEvent !== PURCHASE_TRIGGER ||
      !dto.organizationId ||
      dto.organizationId !== getOrganizationId() ||
      dto.status !== 'INACTIVE' ||
      dto.rewardType !== 'POINTS' ||
      dto.creditPerPointMinor !== undefined
    ) {
      throw RastaError.forbidden(
        'فقط پیش‌نویس غیرفعال پاداش امتیازی خرید برای سازمان جاری مجاز است.',
      );
    }
  }

  previewRule(dto: CreateRewardRuleDto): PurchaseDraftPreview {
    this.assertPurchaseDraftAdmin();
    if (getContext().platformUserId !== true) throw RastaError.forbidden();
    this.assertPurchaseDraftTerms(dto);
    // Keep an omitted start open until submission. No creation time or ID exists yet.
    return { previewOnly: true, proposed: dto };
  }

  // Check before receipt lookup and again at the write boundary.
  assertRuleCreationAllowed(dto: CreateRewardRuleDto, key?: string): void {
    if (dto.triggerEvent !== PURCHASE_TRIGGER) return this.assertAwardsAvailable();

    this.assertPurchaseDraftWrite(key);
    this.assertPurchaseDraftTerms(dto);
  }

  ruleUpdateScope(dto: UpdateRewardRuleDto, key?: string): RuleUpdateScope {
    if (this.grantsEnabled) return 'legacy';
    if (dto.status !== undefined || (dto.label === undefined && dto.validTo === undefined)) {
      throw RastaError.forbidden(
        'تا زمان تأیید رویدادهای مجاز، فقط اصلاح عنوان و پایان اعتبار پیش‌نویس پاداش خرید مجاز است.',
      );
    }
    this.assertPurchaseDraftWrite(key);
    return 'purchase-draft';
  }

  assertAwardsAvailable(): void {
    if (!this.grantsEnabled) {
      throw RastaError.forbidden(
        'تا زمان تأیید رویدادهای مجاز، اعطای پاداش و تغییر قواعد فعال در دسترس نیست.',
      );
    }
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly wallets: WalletService,
    @Inject(ENV) private readonly env: EconomicEnv,
    @Optional()
    @Inject(IssuancePostingSimulation)
    private readonly issuance?: IssuancePostingSimulation,
    @Optional()
    @Inject(PurchasePostingSimulation)
    private readonly purchaseFixture?: PurchasePostingSimulation,
    @Optional()
    @Inject(RewardFixtureRecovery)
    private readonly fixtureRecovery?: RewardFixtureRecovery,
  ) {
    this.moduleEnabled = env.RASTA_PROVINCE_PROFILE?.modules.includes('rewards') === true;
    if (
      this.moduleEnabled &&
      env.RASTA_PROVINCE_PROFILE.modules.includes('parts') &&
      env.MARKETPLACE_SERVICE_URL
    ) {
      this.purchaseOwner = new SourceFactsClient({
        marketplaceBaseUrl: env.MARKETPLACE_SERVICE_URL,
        maintenanceBaseUrl: undefined,
        contractBaseUrl: undefined,
        fleetBaseUrl: undefined,
        timeoutMs: env.ECONOMIC_SOURCE_REQUEST_TIMEOUT_MS,
        tokens: new InternalTokenService(
          env.INTERNAL_TOKEN_SECRET,
          env.INTERNAL_TOKEN_ISSUER,
          env.INTERNAL_TOKEN_TTL_SECONDS,
        ),
      });
    }
  }

  private fixtureOrganizationId({ organizationId }: ReturnType<typeof getContext>): string {
    if (
      this.env.NODE_ENV !== 'test' ||
      !this.moduleEnabled ||
      !moduleSelected(this.env.RASTA_PROVINCE_PROFILE, 'rewards') ||
      !organizationId ||
      !canAccessPurchaseReservation(organizationId)
    )
      throw RastaError.forbidden();
    return organizationId;
  }

  /** Explicit test-only startup for one tenant. A drained journal and a
   * paused retry can both contain committed statements. Only the worker
   * advances pending work, within the caller's single page budget. */
  async startLocalFixtures(
    store: LocalPendingFixtureStore,
    maxPages: number,
    readers: FixtureStatementReaders,
  ): Promise<LocalRecoveryResult | null> {
    return this.replaceFixtureStatements(store, readers, () =>
      this.resumePendingFixtures(store, maxPages),
    );
  }

  /** Explicit test-only restart after refunds or cancellations may have arrived
   * offline. Reconciliation handles pending work and posted history in one
   * budget, preserving any saved cutoff and cursors. Reads never trigger it. */
  async restartLocalFixtures(
    store: LocalPendingFixtureStore,
    maxPages: number,
    scan: FixtureHistoryScan,
    readers: FixtureStatementReaders,
  ): Promise<LocalRecoveryResult | null> {
    return this.replaceFixtureStatements(store, readers, () =>
      this.reconcilePostedFixtures(store, maxPages, scan),
    );
  }

  private async replaceFixtureStatements(
    store: LocalPendingFixtureStore,
    readers: FixtureStatementReaders,
    recover: () => Promise<LocalRecoveryResult | null>,
  ): Promise<LocalRecoveryResult | null> {
    const organizationId = this.fixtureOrganizationId(getContext());
    const previous = this.#restoredStatements.get(organizationId);
    // Deleting the reader would reopen injected simulations. Keep this tenant
    // closed even on rejection, and never publish over a newer registration.
    const pending = Symbol();
    this.#restoredStatements.set(organizationId, pending);
    const result = await recover();
    if (
      this.#restoredStatements.get(organizationId) === pending &&
      result?.unavailable === 0 &&
      result.scopes.every(({ stopReason }) => stopReason !== 'FAILED')
    )
      this.registerFixtureStatements(store, readers, previous);
    return result;
  }

  /** One explicit worker pass. Keep the scope stopReason for scheduling and
   * use streams for anonymous diagnostics. RETRY identifies a pinned range
   * or delivery, PENDING a sibling paused before its scan could finish.
   * REJECTED reports a terminal refusal seen this pass. EXHAUSTED describes
   * scan progress only. Never run recovery from a personal statement read. */
  async resumePendingFixtures(
    store: LocalPendingFixtureStore,
    maxPages: number,
  ): Promise<LocalRecoveryResult | null> {
    // Omit scan so an idle resume never reopens completed postings.
    return recoverPendingFixtures(store, this.fixtureWorkerOptions(maxPages));
  }

  /** Explicit local check for refunds and cancellations after delivery drains.
   * A saved head takes precedence and keeps its original cutoff and cursors. */
  async reconcilePostedFixtures(
    store: LocalPendingFixtureStore,
    maxPages: number,
    scan: FixtureHistoryScan,
  ): Promise<LocalRecoveryResult | null> {
    const worker = this.fixtureWorkerOptions(maxPages);
    // A missing scan must not turn a malformed request into a pending delivery.
    if (scan === undefined) return null;
    return recoverPendingFixtures(store, { ...worker, scan });
  }

  private fixtureWorkerOptions(maxPages: number): LocalFixtureWorker {
    const organizationId = this.fixtureOrganizationId(getContext());
    const recovery = this.fixtureRecovery;
    if (process.env.NODE_ENV !== 'test' || !recovery) throw RastaError.forbidden();
    const { NODE_ENV, RASTA_PROVINCE_PROFILE } = this.env;
    return {
      permitted: [{ organizationId, env: { NODE_ENV, RASTA_PROVINCE_PROFILE } }],
      maxPagesPerScope: maxPages,
      inScope: (_id, operation) => operation(),
      restore: () => recovery,
    };
  }

  /** Local fixture runner only. Another worker can commit compensation after
   * registration, so read the requested stream from the journal on each lookup. */
  restoreFixtureStatements(store: PendingFixtureStore, readers: FixtureStatementReaders): void {
    this.registerFixtureStatements(store, readers);
  }

  private registerFixtureStatements(
    store: PendingFixtureStore,
    readers: FixtureStatementReaders,
    prior?: StatementReader | symbol,
  ): void {
    const worker = getContext();
    const organizationId = this.fixtureOrganizationId(worker);
    const profile = this.env.RASTA_PROVINCE_PROFILE;
    const { purchases, issuances } = readers;
    const previous = prior ?? this.#restoredStatements.get(organizationId);
    // runWithContext copies the context on each call. Require the same worker
    // claims and live role grant, even when both workers are economic-service.
    const retained =
      previous &&
      typeof previous !== 'symbol' &&
      (purchases || issuances) &&
      previous.store === store &&
      previous.worker.roles === worker.roles &&
      isDeepStrictEqual(previous.worker, worker) &&
      isDeepStrictEqual(previous.profile, profile)
        ? previous
        : undefined;
    const journal = new RewardFixtureJournal(store, this.env);
    const scope = { organizationId };
    const owner = issuances?.owner;
    const ownerProfile = snapshotStatementProfile(owner?.profile);
    const readIssuance = owner?.readIssuance;
    const sameOwner = (): boolean =>
      issuances?.owner === owner &&
      owner?.readIssuance === readIssuance &&
      isDeepStrictEqual(owner?.profile, ownerProfile);
    // Capture the clock itself or a private copy of the historical date.
    // Only the journal runs as the worker. Projection runs as the requesting user.
    const time = issuances?.asOf;
    const asOf = time instanceof Date ? new Date(time) : time;
    const parts = purchases
      ? () => runWithContext(worker, () => journal.restorePurchases(scope, purchases))
      : undefined;
    const insurance =
      owner && ownerProfile && asOf
        ? () =>
            runWithContext(worker, () => {
              if (!sameOwner()) return null;
              const restored = journal.restoreIssuances(scope, owner, asOf);
              return sameOwner() ? restored : null;
            })
        : undefined;
    // Only an omitted sibling survives. An empty registration clears both.
    this.#restoredStatements.set(organizationId, {
      store,
      worker,
      profile: snapshotStatementProfile(profile),
      parts: Object.hasOwn(readers, 'purchases') ? parts : retained?.parts,
      insurance: Object.hasOwn(readers, 'issuances') ? insurance : retained?.insurance,
    });
  }

  private personalFixture<K extends keyof StatementFixtures>(
    sourceModule: K,
  ): NonNullable<StatementFixtures[K]> {
    assertNotAuditor();
    const { authType, organizationId, userId, platformUserId, roles } = getContext();
    const profile = this.env.RASTA_PROVINCE_PROFILE;
    if (
      authType !== 'USER' ||
      platformUserId !== true ||
      !organizationId ||
      !userId ||
      !this.moduleEnabled ||
      !moduleSelected(profile, 'rewards') ||
      !moduleSelected(profile, sourceModule)
    )
      throw RastaError.forbidden();

    const restored = this.#restoredStatements.get(organizationId);
    let fixtures: StatementFixtures;
    if (restored) {
      if (
        typeof restored === 'symbol' ||
        this.env.NODE_ENV !== 'test' ||
        !isDeepStrictEqual(restored.profile, profile) ||
        !userIdSchema.safeParse(userId).success
      )
        throw RastaError.forbidden();
      assertRolesAdmitted(roles, {
        required: sourceModule === 'parts' ? purchaseStatementRoles : issuanceReaderRoles,
      });
      // An unavailable stream cannot fall back to another simulation.
      fixtures = {
        parts: sourceModule === 'parts' ? (restored.parts?.() ?? null) : null,
        insurance: sourceModule === 'insurance' ? (restored.insurance?.() ?? null) : null,
      };
    } else {
      fixtures = {
        parts:
          this.purchaseFixture instanceof PurchasePostingSimulation ? this.purchaseFixture : null,
        insurance: this.issuance instanceof IssuancePostingSimulation ? this.issuance : null,
      };
    }
    const fixture = fixtures[sourceModule];
    if (!fixture) throw RastaError.forbidden();
    return fixture;
  }

  myPurchaseStatement(orderId: string): PersonalPurchaseStatement | null {
    return this.personalFixture('parts').myStatement(orderId);
  }

  myPurchaseStatements(orderIds: readonly string[]): PersonalPurchaseStatementItem[] {
    const ids = validatedPurchaseLookupIds(orderIds);
    // Restore once so a refund recorded during the read cannot split the batch across snapshots.
    const purchases = this.personalFixture('parts');
    return ids.map((orderId) => ({ orderId, statement: purchases.myStatement(orderId) }));
  }

  myPurchaseBreakdown(orderId: string, includeLineRefs = false): PersonalPurchaseBreakdown | null {
    return this.personalFixture('parts').myBreakdown(orderId, includeLineRefs);
  }

  myPurchaseCompensationReceipt(orderId: string): PersonalPurchaseCompensationReceipt | null {
    return this.personalFixture('parts').myCompensationReceipt(orderId);
  }

  myPurchaseCompensationReceiptByReversal(
    reversalId: string,
  ): Promise<PersonalPurchaseCompensationReceipt | null> {
    return this.personalFixture('parts').myCompensationReceiptByReversal(reversalId);
  }

  myPurchaseCompensationReceipts(
    orderIds: readonly string[],
  ): PersonalPurchaseCompensationReceiptItem[] {
    const ids = validatedPurchaseLookupIds(orderIds);
    const purchases = this.personalFixture('parts');
    return ids.map((orderId) => ({ orderId, receipt: purchases.myCompensationReceipt(orderId) }));
  }

  async myPurchaseCompensationReceiptsByReversal(
    reversalIds: readonly string[],
  ): Promise<PersonalPurchaseReversalReceiptItem[]> {
    const ids = checkedReversalIds(reversalIds);
    const purchases = this.personalFixture('parts');
    // Keep one posting snapshot and correlate private reversal evidence only by position.
    const items: PersonalPurchaseReversalReceiptItem[] = [];
    for (const id of ids) {
      items.push({ receipt: await purchases.myCompensationReceiptByReversal(id) });
    }
    return items;
  }

  myPurchaseBreakdowns(
    orderIds: readonly string[],
    includeLineRefs = false,
  ): PersonalPurchaseBreakdownItem[] {
    const ids = validatedPurchaseLookupIds(orderIds);
    // Pin one fixture snapshot for all orders, including their original lines and offsets.
    const purchases = this.personalFixture('parts');
    return ids.map((orderId) => ({
      orderId,
      statement: purchases.myBreakdown(orderId, includeLineRefs),
    }));
  }

  myPurchaseHistory(request: PersonalPurchaseHistoryRequest): PersonalPurchaseHistory {
    return this.personalFixture('parts').myHistory(request);
  }

  myPurchaseOutcomeHistory(request: PersonalPurchaseOutcomeRequest): PersonalPurchaseOutcomePage {
    // Eligibility, grants and offsets must all come from the same authorized snapshot.
    return this.personalFixture('parts').myOutcomeHistory(request);
  }

  myPurchaseOutcome(orderId: string): PersonalPurchaseOutcome | null {
    return this.personalFixture('parts').myOutcome(orderId);
  }

  myPurchaseOutcomes(orderIds: readonly string[]): PersonalPurchaseOutcomeItem[] {
    const ids = validatedPurchaseLookupIds(orderIds);
    // Keep every decision and any later compensation on one authorized checkpoint.
    const purchases = this.personalFixture('parts');
    return ids.map((orderId) => ({ orderId, outcome: purchases.myOutcome(orderId) }));
  }

  myIssuanceEligibility(issuanceId: string): Promise<PersonalIssuanceEligibility> {
    const fixture = this.personalFixture('insurance');
    return fixture.myEligibility(issuanceId, this.env.RASTA_PROVINCE_PROFILE.provinceId);
  }

  myIssuanceStatement(issuanceId: string): PersonalIssuanceStatement | null {
    return this.personalFixture('insurance').myStatement(issuanceId);
  }

  myIssuanceStatements(issuanceIds: readonly string[]): PersonalIssuanceStatementItem[] {
    const ids = validatedIssuanceLookupIds(issuanceIds);
    // A revocation arriving mid-batch belongs to the next refresh.
    const issuances = this.personalFixture('insurance');
    return ids.map((issuanceId) => ({
      issuanceId,
      statement: issuances.myStatement(issuanceId),
    }));
  }

  myIssuanceBreakdown(issuanceId: string): PersonalIssuanceBreakdown | null {
    return this.personalFixture('insurance').myBreakdown(issuanceId);
  }

  myIssuanceBreakdowns(issuanceIds: readonly string[]): PersonalIssuanceBreakdownItem[] {
    const ids = validatedIssuanceLookupIds(issuanceIds);
    // Pin one authorized snapshot so the grant and its offsets cannot drift between items.
    const issuances = this.personalFixture('insurance');
    return ids.map((issuanceId) => ({
      issuanceId,
      statement: issuances.myBreakdown(issuanceId),
    }));
  }

  myIssuanceOutcome(issuanceId: string): PersonalIssuanceOutcome | null {
    return this.personalFixture('insurance').myOutcome(issuanceId);
  }

  myIssuanceCompensationReceipt(issuanceId: string): PersonalIssuanceCompensationReceipt | null {
    return this.personalFixture('insurance').myCompensationReceipt(issuanceId);
  }

  myIssuanceCompensationReceipts(
    issuanceIds: readonly string[],
  ): PersonalIssuanceCompensationReceiptItem[] {
    const ids = validatedIssuanceLookupIds(issuanceIds);
    // Keep every grant and its confirmed offset on the same authorized checkpoint.
    const issuances = this.personalFixture('insurance');
    return ids.map((issuanceId) => ({
      issuanceId,
      receipt: issuances.myCompensationReceipt(issuanceId),
    }));
  }

  myIssuanceOutcomes(issuanceIds: readonly string[]): PersonalIssuanceOutcomeItem[] {
    // Restore once so every outcome uses the same authorized snapshot.
    const issuances = this.personalFixture('insurance');
    return issuanceIds.map((issuanceId) => ({
      issuanceId,
      outcome: issuances.myOutcome(issuanceId),
    }));
  }

  myIssuanceRevocation(issuanceId: string): PersonalIssuanceRevocation | null {
    return this.personalFixture('insurance').myRevocation(issuanceId);
  }

  myIssuanceRevocations(request: IssuancePageRequest): PersonalIssuanceRevocationPage {
    return this.personalFixture('insurance').myRevocations(request);
  }

  myIssuanceOutcomeHistory(request: IssuancePageRequest): PersonalIssuanceOutcomePage {
    return this.personalFixture('insurance').myOutcomeHistory(request);
  }

  myRevokedIssuanceOutcomes(request: IssuancePageRequest): PersonalRevokedIssuancePage {
    return this.personalFixture('insurance').myRevokedOutcomes(request);
  }

  /** Apply cap and compensation filters in the caller's single history scan, before paging. */
  myIssuanceHistory(request: PersonalIssuanceHistoryRequest): IssuanceHistoryPage {
    const issuances = this.personalFixture('insurance');
    const { organizationId, userId } = getContext();
    const page = issuances.historyPage({ organizationId, beneficiaryUserId: userId }, request);
    if (!page) throw RastaError.forbidden();
    return page;
  }

  // ==========================================================================
  // Granting
  // ==========================================================================

  /**
   * Evaluates every rule for a trigger and grants what they say.
   *
   * Runs in its own transactions, **never inside a settlement's**. docs/10 §
   * 10.10 is explicit: if the reward step fails, the settlement stays valid —
   * a reward must never roll back a settlement. Keeping the transactions
   * separate is what makes that true structurally rather than by convention.
   *
   * Nothing here retries. Every rule is attempted, each in its own
   * transaction, and if any of them failed the call throws a
   * {@link RewardGrantError} naming them, after the others have committed.
   * Retrying is the caller's to arrange: the reward consumer lets the event
   * be redelivered, and a redelivery grants only what is still missing,
   * because each grant is unique on `(rule_id, source_reference)`.
   */
  async grantFor(input: {
    organizationId: string;
    userId: string | null;
    triggerEvent: string;
    sourceReference: string;
    occurredAt: Date;
    payload: Record<string, unknown>;
    /**
     * When given, only these rules may pay — the ones an earlier evaluation of
     * the same fact found applicable (PR #110 round 2 #2). A rule activated
     * since is not among them. Saved evaluations resume those same rules
     * regardless of their current status (D-080).
     */
    onlyRuleIds?: readonly string[];
  }): Promise<GrantOutcome[]> {
    // Also covers the separate post-commit settlement hook.
    if (!this.grantsEnabled) return [];

    const userId = input.userId;
    if (!userId) {
      rewardsSkippedTotal.inc({ service: SERVICE_NAME, reason: 'no_actor' });
      return [];
    }

    const rules = await this.candidateRules(
      input.organizationId,
      input.triggerEvent,
      input.occurredAt,
    );
    const ruleIds =
      input.onlyRuleIds ??
      applicableRules(rules, input.organizationId, input.triggerEvent, input.occurredAt).map(
        (rule) => rule.id,
      );
    if (ruleIds.length === 0) {
      rewardsSkippedTotal.inc({ service: SERVICE_NAME, reason: 'no_rule' });
      return [];
    }

    // A failed rule does not stop the next one: they are independent grants,
    // and holding a healthy campaign's reward hostage to a broken one would
    // only delay money that is owed.
    const outcomes: GrantOutcome[] = [];
    const failures: RewardGrantFailure[] = [];
    // Walk the durable selection in order. Intersecting it with a partial
    // lookup could acknowledge the event with a grant still outstanding.
    const byId = new Map(rules.map((rule) => [rule.id, rule]));
    for (const ruleId of new Set(ruleIds)) {
      const rule = byId.get(ruleId);
      if (!rule) {
        failures.push({
          ruleId,
          error: RastaError.internal('An evaluated reward rule is unavailable'),
        });
        continue;
      }
      try {
        outcomes.push(await workerOperation(() => this.grantOne({ ...input, userId, rule })));
      } catch (error) {
        if (error instanceof WorkerAbandonedError) throw error;
        failures.push({ ruleId: rule.id, error });
      }
    }
    if (failures.length > 0) throw new RewardGrantError(outcomes, failures);
    return outcomes;
  }

  /** Only called under the buyer balance lock, after entitlement and cap checks. */
  private async recordGrant(
    tx: ExtendedPrismaClient,
    input: {
      organizationId: string;
      userId: string;
      triggerEvent: string;
      sourceReference: string;
      occurredAt: Date;
    },
    ruleId: string,
    periodKey: string,
    balance: { totalPoints: number; levelId: string | null; lifetimeCreditMinor: bigint },
    decision: { points: number; creditAmountMinor: bigint; monetised: boolean },
  ): Promise<GrantOutcome> {
    // Unreachable for a rule created since the check in `createRule`, and
    // kept for one created before it: a verdict, so the consumer
    // dead-letters it rather than retrying a number that will never fit.
    if (!isStorableMinor(decision.creditAmountMinor)) {
      throw RastaError.businessRule(
        'This reward rule would pay more than the largest storable amount',
        { ruleId },
      );
    }

    // The running totals, not only this grant (Codex review of PR #121,
    // finding 2): `total_points` is INTEGER and `lifetime_credit_minor` is
    // BIGINT, and a sum past either failed as a numeric overflow — which
    // the consumer took for transient and retried until the DLQ said
    // MAX_RETRIES_EXCEEDED. A verdict instead, so it is dead-lettered as
    // BUSINESS_RULE_VIOLATION at once. Checked under the balance lock,
    // so the totals are still true when written.
    if (
      balance.totalPoints + decision.points > MAX_TOTAL_POINTS ||
      !isStorableMinor(BigInt(balance.lifetimeCreditMinor) + decision.creditAmountMinor)
    ) {
      throw RastaError.businessRule(
        'This grant would take the subject past the largest reward balance it can hold',
        { ruleId },
      );
    }

    const rewardId = `${ID_PREFIXES.reward}_${ulid()}`;
    const grantedAt = new Date();

    // The monetised half: credit the organization's wallet against the
    // platform's reward expense account, exactly as docs/10 § 10.4's third
    // example does. A reward is a real recorded cost, not a display number.
    let journalId: string | null = null;
    if (decision.monetised) {
      const wallet = await this.wallets.resolveCounterpartyWallet(tx, input.organizationId, 'IRR');
      const credited = await this.wallets.credit(tx, {
        wallet,
        amountMinor: decision.creditAmountMinor,
        counterpartPurpose: 'REWARD_EXPENSE',
        journalType: 'REWARD_GRANT',
        description: `Reward ${rewardId} for ${input.triggerEvent}`,
        postedBy: SERVICE_NAME,
      });
      journalId = credited.journalId;
    }

    await runUnscoped('a reward is granted from an event whose tenant is on the envelope', () =>
      tx.reward.create({
        data: {
          id: rewardId,
          organizationId: input.organizationId,
          userId: input.userId,
          ruleId,
          triggerEvent: input.triggerEvent,
          sourceReference: input.sourceReference,
          points: decision.points,
          creditAmountMinor: decision.creditAmountMinor,
          currency: 'IRR',
          monetised: decision.monetised,
          journalId,
          periodKey,
          occurredAt: input.occurredAt,
          grantedAt,
        },
      }),
    );

    const totalPoints = balance.totalPoints + decision.points;
    const { levelChangedTo } = await this.applyLevel(
      tx,
      input.organizationId,
      input.userId,
      totalPoints,
      balance.levelId,
      decision.creditAmountMinor,
      grantedAt,
    );

    await this.ledger.enqueue(tx, {
      eventName: ECONOMIC_EVENTS.REWARD_GRANTED,
      aggregateId: rewardId,
      organizationId: input.organizationId,
      payload: {
        rewardId,
        organizationId: input.organizationId,
        userId: input.userId,
        ruleId,
        triggerEvent: input.triggerEvent,
        sourceReference: input.sourceReference,
        points: decision.points,
        creditAmountMinor: formatMinor(decision.creditAmountMinor),
        currency: 'IRR',
        monetised: decision.monetised,
        journalId,
        grantedAt: grantedAt.toISOString(),
      },
    });

    reportAfterCommit(tx, () =>
      rewardsGrantedTotal.inc({
        service: SERVICE_NAME,
        trigger: input.triggerEvent,
        monetised: String(decision.monetised),
      }),
    );

    return {
      kind: 'GRANTED',
      rewardId,
      ruleId,
      points: decision.points,
      creditAmountMinor: decision.creditAmountMinor,
      monetised: decision.monetised,
      levelChangedTo,
    } as GrantOutcome;
  }

  /**
   * One rule, one triggering fact, one transaction.
   *
   * Per rule rather than all rules in one transaction, so a cap reached on one
   * campaign does not roll back a grant from another. Each grant is
   * independently idempotent on `(ruleId, sourceReference)`.
   */
  private async grantOne(input: {
    organizationId: string;
    userId: string;
    rule: RewardRuleView;
    triggerEvent: string;
    sourceReference: string;
    occurredAt: Date;
    payload: Record<string, unknown>;
  }): Promise<GrantOutcome> {
    const { rule } = input;

    try {
      return await this.prisma.transaction(async (tx) => {
        await this.ensureBalanceRow(tx, input.organizationId, input.userId);
        const balance = await this.lockBalance(tx, input.organizationId, input.userId);

        // A committed grant wins over every mutable eligibility/capacity guard.
        // A settlement may reward the payee rather than the calling tenant.
        const existing = await runUnscoped('check the grant for the explicit reward tenant', () =>
          tx.reward.findUnique({
            where: {
              organizationId: input.organizationId,
              ruleId_sourceReference: { ruleId: rule.id, sourceReference: input.sourceReference },
            },
            select: { organizationId: true, userId: true, triggerEvent: true },
          }),
        );
        if (existing) {
          if (
            existing.organizationId !== input.organizationId ||
            existing.userId !== input.userId ||
            existing.triggerEvent !== input.triggerEvent
          ) {
            throw RastaError.idempotencyKeyReused();
          }
          rewardsSkippedTotal.inc({ service: SERVICE_NAME, reason: 'duplicate' });
          return { kind: 'SKIPPED', reason: 'duplicate', ruleId: rule.id } as GrantOutcome;
        }

        if (rule.rewardType === 'CASHBACK' && !this.env.ECONOMIC_REWARD_CASHBACK_ENABLED) {
          // Refused rather than silently skipped. A rule that exists, is ACTIVE,
          // and quietly does nothing is a control claiming something it does not
          // have (docs/24 Q-07).
          rewardsSkippedTotal.inc({ service: SERVICE_NAME, reason: 'cashback_disabled' });
          return { kind: 'SKIPPED', reason: 'cashback_disabled', ruleId: rule.id };
        }

        const periodKey = periodKeyFor(rule.periodType, input.occurredAt);
        const alreadyGranted = await this.pointsInPeriod(
          tx,
          input.organizationId,
          input.userId,
          rule.id,
          periodKey,
          rule.periodType,
          input.occurredAt,
        );

        const decision = evaluate(rule, input.payload, input.occurredAt, alreadyGranted);
        if (isRefusal(decision)) {
          rewardsSkippedTotal.inc({ service: SERVICE_NAME, reason: decision.reason });
          return { kind: 'SKIPPED', reason: decision.reason, ruleId: rule.id } as GrantOutcome;
        }

        return this.recordGrant(tx, input, rule.id, periodKey, balance, decision);
      });
    } catch (error) {
      // `(rule_id, source_reference)` is unique: a replayed event, or a second
      // consumer instance, cannot grant twice. That is the anti-fraud control
      // in docs/10 § 10.9 as much as it is idempotency.
      if (isRewardSourceConflict(error)) {
        const existing = await runUnscoped(
          'confirm the duplicate belongs to this tenant, subject and fact',
          () =>
            this.prisma.client.reward.findFirst({
              where: {
                organizationId: input.organizationId,
                userId: input.userId,
                ruleId: rule.id,
                triggerEvent: input.triggerEvent,
                sourceReference: input.sourceReference,
              },
            }),
        );
        if (!existing) throw error;
        rewardsSkippedTotal.inc({ service: SERVICE_NAME, reason: 'duplicate' });
        return { kind: 'SKIPPED', reason: 'duplicate', ruleId: rule.id };
      }
      throw error;
    }
  }

  /**
   * Creates the balance row if it is missing, without failing on a race.
   *
   * `ON CONFLICT DO NOTHING` rather than an upsert, because the only purpose is
   * to guarantee a row exists to lock: two concurrent first grants for the same
   * subject must both proceed to the lock, and exactly one of them creates it.
   */
  private ensureBalanceRow(tx: ExtendedPrismaClient, organizationId: string, userId: string) {
    return runUnscoped(
      'a reward balance is created for the event tenant, not the reader',
      () =>
        tx.$executeRaw`
        INSERT INTO reward_balance (organization_id, user_id, total_points, lifetime_credit_minor, updated_at)
        VALUES (${organizationId}, ${userId}, 0, 0, (now() AT TIME ZONE 'UTC'))
        ON CONFLICT (organization_id, user_id) DO NOTHING
      `,
    );
  }

  /**
   * Locks a subject's balance row.
   *
   * **This is the cap control.** Grants for one subject serialise here, so the
   * "how many points already this period" count below is still true when the
   * grant is written — which is what makes `periodCap` hold under parallel
   * events (docs/10 § 10.12).
   */
  private async lockBalance(
    tx: ExtendedPrismaClient,
    organizationId: string,
    userId: string,
  ): Promise<{ totalPoints: number; levelId: string | null; lifetimeCreditMinor: bigint }> {
    const rows = await runUnscoped(
      'the reward cap is enforced by locking the subject balance row',
      () =>
        tx.$queryRaw<
          { totalPoints: number; levelId: string | null; lifetimeCreditMinor: bigint }[]
        >`
          SELECT total_points AS "totalPoints", level_id AS "levelId",
                 lifetime_credit_minor AS "lifetimeCreditMinor"
            FROM reward_balance
           WHERE organization_id = ${organizationId} AND user_id = ${userId}
             FOR UPDATE
        `,
    );
    const row = rows[0];
    if (!row) throw RastaError.internal('Reward balance row vanished while locking it');
    return row;
  }

  private async pointsInPeriod(
    tx: ExtendedPrismaClient,
    organizationId: string,
    userId: string,
    ruleId: string,
    periodKey: string,
    periodType: string | null,
    occurredAt: Date,
  ): Promise<number> {
    if (periodType === 'WEEK') {
      const { start, end, legacyKeys } = isoWeekWindow(occurredAt);
      // Known occurrence time wins over a legacy key, which may conflate two
      // different ISO weeks (2018-W01). Never infer occurrence from grantedAt.
      const [row] = await runUnscoped(
        'weekly cap for this tenant and subject under the balance lock',
        () =>
          tx.$queryRaw<{ points: bigint }[]>`
          SELECT COALESCE(SUM(r.points), 0)::bigint AS points
            FROM reward r
            LEFT JOIN reward_source_evaluation e
              ON e.organization_id = r.organization_id
             AND e.trigger_event = r.trigger_event
             AND e.source_reference = r.source_reference
           WHERE r.organization_id = ${organizationId} AND r.user_id = ${userId}
             AND r.rule_id = ${ruleId}
             AND ((COALESCE(r.occurred_at, e.occurred_at) >= ${start}
                   AND COALESCE(r.occurred_at, e.occurred_at) < ${end})
                  OR (COALESCE(r.occurred_at, e.occurred_at) IS NULL
                      AND r.period_key = ANY(${legacyKeys}::text[])))
        `,
      );
      const total = row?.points ?? 0n;
      // Points, never money: saturate before converting to the engine's
      // bounded integer domain. Every configured cap is <= 10,000,000.
      return total > BigInt(MAX_TOTAL_POINTS) ? MAX_TOTAL_POINTS : Number(total);
    }
    const result = await runUnscoped('the cap count runs under the balance row lock', () =>
      tx.reward.aggregate({
        where: { organizationId, userId, ruleId, periodKey },
        _sum: { points: true },
      }),
    );
    return result._sum.points ?? 0;
  }

  /**
   * Updates the running total and, if a threshold was crossed, the level.
   *
   * Publishes `REWARD_LEVEL_CHANGED` only on an actual change. A level that has
   * not moved is not news, and notification-service would turn every reward
   * into a message.
   */
  private async applyLevel(
    tx: ExtendedPrismaClient,
    organizationId: string,
    userId: string,
    totalPoints: number,
    previousLevelId: string | null,
    creditDeltaMinor: bigint,
    at: Date,
    cause: 'grant' | 'reversal' = 'grant',
  ): Promise<{ levelId: string | null; levelChangedTo: string | null }> {
    const levels = await runUnscoped(
      'reward levels are platform-wide or organization-specific; the OR below is the scope',
      () =>
        tx.rewardLevel.findMany({
          where: { status: 'ACTIVE', OR: [{ organizationId: null }, { organizationId }] },
        }),
    );

    const level = levelFor(levels, totalPoints);
    const levelId = level?.id ?? (cause === 'grant' ? previousLevelId : null);

    await runUnscoped('the reward balance belongs to the event tenant, not the reader', () =>
      tx.rewardBalance.update({
        where: { organizationId_userId: { organizationId, userId } },
        data: {
          totalPoints,
          levelId,
          ...(cause === 'grant' ? { lifetimeCreditMinor: { increment: creditDeltaMinor } } : {}),
        },
      }),
    );

    if (!level || level.id === previousLevelId) return { levelId, levelChangedTo: null };

    const previous = levels.find((candidate) => candidate.id === previousLevelId) ?? null;

    await this.ledger.enqueue(tx, {
      eventName: ECONOMIC_EVENTS.REWARD_LEVEL_CHANGED,
      aggregateId: `${organizationId}:${userId}`,
      organizationId,
      payload: {
        organizationId,
        userId,
        from: previous?.name ?? null,
        to: level.name,
        totalPoints,
        changedAt: at.toISOString(),
      },
    });

    return { levelId, levelChangedTo: level.name };
  }

  /**
   * The ids of the rules applicable at the confirmed fact time, in a stable order.
   *
   * What the reward consumer records when it claims a fact, so that a
   * redelivery after a crash evaluates the same rules and no others (PR #110
   * round 2 #2). Rule terms cannot change once created — only the status, a
   * forward-moving `validTo` and the label can — so the ids are the whole of
   * what the first evaluation decided with.
   */
  async applicableRuleIds(
    organizationId: string,
    triggerEvent: string,
    occurredAt: Date,
    tx?: ExtendedPrismaClient,
  ): Promise<string[]> {
    if (!this.grantsEnabled) return [];
    const rules = await this.candidateRules(organizationId, triggerEvent, occurredAt, tx);
    return applicableRules(rules as RewardRuleView[], organizationId, triggerEvent, occurredAt)
      .map((rule) => rule.id)
      .sort();
  }

  /** Hold through selection AND the durable claim, never through grant transactions. */
  async withRuleSelection<T>(work: (tx: ExtendedPrismaClient) => Promise<T>): Promise<T> {
    return this.prisma.transaction(async (tx) => {
      await lockRewardConfiguration(tx, 'read');
      return work(tx);
    });
  }

  private candidateRules(
    organizationId: string,
    triggerEvent: string,
    occurredAt: Date,
    tx: ExtendedPrismaClient = this.prisma.client,
  ) {
    return runUnscoped(
      'reward rules are platform-wide or organization-specific; the OR below is the scope',
      () =>
        tx.rewardRule.findMany({
          where: {
            triggerEvent,
            OR: [{ organizationId: null }, { organizationId }],
          },
          include: {
            statusHistory: {
              where: { effectiveAt: { lte: occurredAt } },
              orderBy: [{ effectiveAt: 'desc' }, { id: 'desc' }],
              take: 1,
            },
          },
        }),
    );
  }

  // ==========================================================================
  // Configuration
  // ==========================================================================

  /**
   * Creates a reward rule, answering `answer` inside the transaction that
   * writes it and its `REWARD_RULE_CHANGED` record: a retry whose first
   * response was lost replays this rule, and never creates a second one that
   * would pay for the same fact again (economic audit F1).
   */
  async createRule(
    dto: CreateRewardRuleDto,
    answer: IdempotentAnswer<RewardRuleRow>,
    key?: string,
  ): Promise<RewardRuleRow> {
    this.assertRuleCreationAllowed(dto, key);
    const actor = getContext().userId ?? SERVICE_NAME;

    if (dto.rewardType === 'CASHBACK' && !this.env.ECONOMIC_REWARD_CASHBACK_ENABLED) {
      throw RastaError.businessRule(
        'Cashback rewards are disabled: the product document conditions them on a regulatory ' +
          'review that has not concluded (docs/24 Q-07)',
      );
    }

    const creditPerPointMinor = dto.creditPerPointMinor
      ? parseMinor(dto.creditPerPointMinor, 'creditPerPointMinor')
      : null;
    // A grant pays `points × creditPerPointMinor`, and each factor fitting a
    // BIGINT does not make the product fit. Refused where the terms are set,
    // since they never change afterwards (economic batch 2, item d).
    if (
      creditPerPointMinor !== null &&
      !isStorableMinor(BigInt(dto.points) * creditPerPointMinor)
    ) {
      throw RastaError.validation(
        [
          {
            path: 'creditPerPointMinor',
            message: 'points × creditPerPointMinor exceeds the largest storable amount',
          },
        ],
        'Reward value out of range',
      );
    }

    const data: Prisma.RewardRuleUncheckedCreateInput = {
      id: `RWR_${ulid()}`,
      organizationId: dto.organizationId ?? null,
      triggerEvent: dto.triggerEvent,
      rewardType: dto.rewardType ?? 'POINTS',
      condition: (dto.condition ?? null) as Prisma.InputJsonValue,
      points: dto.points,
      creditPerPointMinor,
      periodCap: dto.periodCap ?? null,
      periodType: dto.periodType ?? null,
      validFrom: dto.validFrom ? new Date(dto.validFrom) : new Date(),
      validTo: dto.validTo ? new Date(dto.validTo) : null,
      status: dto.status ?? 'ACTIVE',
      label: dto.label ?? null,
      createdBy: actor,
      updatedBy: actor,
    };

    return this.prisma.transaction(async (tx) => {
      await lockRewardConfiguration(tx, 'write');
      const expected = structuredClone(data);
      const created = await runUnscoped(
        'a reward rule may be platform-wide, which no tenant scope can express',
        () => tx.rewardRule.create({ data }),
      );
      // Only these two timestamps are generated by the database and Prisma.
      const { createdAt, updatedAt, ...saved } = created;
      if (
        !(createdAt instanceof Date && Number.isFinite(createdAt.getTime())) ||
        !(updatedAt instanceof Date && Number.isFinite(updatedAt.getTime())) ||
        !isDeepStrictEqual(structuredClone(saved), expected)
      ) {
        throw RastaError.internal('Reward rule creation could not be verified');
      }
      await runUnscoped('initial status history belongs to the newly created rule', () =>
        tx.rewardRuleStatusHistory.create({
          data: {
            ruleId: created.id,
            status: created.status,
            effectiveAt:
              created.validFrom < created.createdAt ? created.validFrom : created.createdAt,
          },
        }),
      );
      await this.recordRuleChange(tx, {
        rule: created,
        before: null,
        actor,
        ...(key ? { causationId: await this.ruleCause(tx, RULE_ENDPOINT.reward, key) } : {}),
      });
      await answer.respond(tx, created);
      return created;
    });
  }

  private async ruleCause(
    tx: ExtendedPrismaClient,
    endpoint: typeof RULE_ENDPOINT.reward | typeof RULE_ENDPOINT.update,
    key: string,
  ): Promise<string> {
    const reservation = await tx.idempotencyKey.findUniqueOrThrow({
      where: {
        organizationId_endpoint_key: { organizationId: getOrganizationId(), endpoint, key },
      },
      select: {
        organizationId: true,
        endpoint: true,
        key: true,
        claimToken: true,
        actorHash: true,
        requestHash: true,
        canonicalHash: true,
      },
    });
    return rewardChangeCause(reservation);
  }

  /**
   * Closes, deactivates or relabels a reward rule — and nothing else.
   *
   * `points`, `creditPerPointMinor` and `periodCap` are the rule's terms and
   * are fixed once it exists: a grant reads them when the triggering event is
   * processed, so an edit reached back to occurrences that had not been
   * granted yet. A new term is a new rule — close this one and create the
   * next from the same instant — which is also how docs/24 Q-09 is answered
   * when it is (ADR-033 § 3, as amended). The window only moves forward
   * ({@link nextValidTo}).
   */
  async updateRule(
    id: string,
    dto: UpdateRewardRuleDto,
    answer: IdempotentAnswer<RewardRuleRow>,
    key?: string,
  ): Promise<RewardRuleRow> {
    const scope = this.ruleUpdateScope(dto, key);
    const actor = getContext().userId ?? SERVICE_NAME;

    return this.prisma.transaction(async (tx) => {
      await lockRewardConfiguration(tx, 'write');
      const organizationId = getOrganizationId();
      const [locked] = await runUnscoped(
        'reward rules may be platform-wide',
        () =>
          tx.$queryRaw<Pick<RewardRuleRow, 'id' | 'organizationId'>[]>`
            SELECT id, organization_id AS "organizationId" FROM reward_rule
            WHERE id = ${id} AND (organization_id = ${organizationId}
              OR (${scope === 'legacy'} AND organization_id IS NULL))
            FOR UPDATE`,
      );
      if (!locked || (scope === 'purchase-draft' && locked.organizationId === null)) {
        throw RastaError.notFound('RewardRule', id);
      }
      if (
        locked.id !== id ||
        (locked.organizationId !== null && locked.organizationId !== organizationId)
      ) {
        throw RastaError.internal('Reward rule lock could not be verified');
      }

      const where = { id, organizationId: locked.organizationId };
      const existing = await runUnscoped('reward rules may be platform-wide', () =>
        tx.rewardRule.findUniqueOrThrow({ where }),
      );
      if (existing.id !== id || existing.organizationId !== locked.organizationId) {
        throw RastaError.internal('Locked reward rule could not be verified');
      }
      if (scope === 'purchase-draft' && !isPurchaseDraft(existing, organizationId)) {
        throw RastaError.forbidden('فقط پیش‌نویس غیرفعال پاداش امتیازی خرید قابل ویرایش است.');
      }
      if (existing.triggerEvent === PURCHASE_TRIGGER && dto.status === 'ACTIVE') {
        throw RastaError.forbidden('فعال‌سازی پاداش خرید مجاز نیست.');
      }

      const [clock] = await tx.$queryRaw<
        { at: Date }[]
      >`SELECT (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) AS at`;
      if (!clock) throw RastaError.internal('Rule change clock unavailable');
      const data = {
        ...(dto.status !== undefined ? { status: dto.status } : {}),
        ...(dto.validTo !== undefined
          ? { validTo: nextValidTo(existing, dto.validTo, clock.at) }
          : {}),
        ...(dto.label !== undefined ? { label: dto.label } : {}),
        updatedBy: actor,
        updatedAt: clock.at,
      };
      const expected = structuredClone({ ...existing, ...data });
      const updated = await runUnscoped('reward rules may be platform-wide', () =>
        tx.rewardRule.update({ where, data }),
      );
      if (!isDeepStrictEqual(structuredClone(updated), expected)) {
        throw RastaError.internal('Reward rule update could not be verified');
      }

      if (updated.status !== existing.status) {
        await runUnscoped('append a status transition under the rule lock', () =>
          tx.rewardRuleStatusHistory.create({
            data: { ruleId: id, status: updated.status, effectiveAt: clock.at },
          }),
        );
      }
      await this.recordRuleChange(tx, {
        rule: updated,
        before: existing,
        actor,
        ...(key ? { causationId: await this.ruleCause(tx, RULE_ENDPOINT.update, key) } : {}),
      });
      await answer.respond(tx, updated);
      return updated;
    });
  }

  /**
   * The audit record of a reward rule change (`REWARD_RULE_CHANGED`), in the
   * same transaction as the change. The envelope tenant is the rule's own
   * organization, or the one the administrator acted from for a platform-wide
   * rule.
   */
  private async recordRuleChange(
    tx: ExtendedPrismaClient,
    input: {
      rule: RewardRuleRow;
      before: RewardRuleRow | null;
      actor: string;
      causationId?: string;
    },
  ): Promise<void> {
    await this.ledger.enqueue(tx, {
      eventName: ECONOMIC_EVENTS.REWARD_RULE_CHANGED,
      aggregateId: input.rule.id,
      ...(input.causationId ? { causationId: input.causationId } : {}),
      organizationId: input.rule.organizationId ?? getOrganizationId(),
      payload: {
        ruleId: input.rule.id,
        change: input.before ? 'UPDATED' : 'CREATED',
        changedBy: input.actor,
        changedAt: input.rule.updatedAt.toISOString(),
        before: input.before ? rewardRuleTerms(input.before) : null,
        after: rewardRuleTerms(input.rule),
      },
    });
  }

  async listRules(triggerEvent?: string): Promise<RewardRuleRow[]> {
    if (!this.moduleEnabled) throw RastaError.forbidden();
    const organizationId = getOrganizationId();
    const rows = await runUnscoped(
      'a tenant sees platform-wide rules and its own; the OR below is the scope',
      () =>
        this.prisma.client.rewardRule.findMany({
          where: {
            ...(triggerEvent !== undefined ? { triggerEvent } : {}),
            OR: [{ organizationId: null }, { organizationId }],
          },
          orderBy: [{ triggerEvent: 'asc' }, { validFrom: 'desc' }],
        }),
    );
    assertVisibleRewardRules(rows, triggerEvent);
    return rows;
  }

  // ==========================================================================
  // Reads
  // ==========================================================================

  standingReader(): RewardOwner {
    if (this.moduleEnabled !== true) throw RastaError.forbidden();
    return rewardReader();
  }

  // One owned grant opens the existing detail read, independent of list filters or cursors.
  async lookupPurchase(
    input: string | EvaluationKey,
    includeReservedPoints = false,
  ): Promise<PurchaseLookup> {
    const scope = this.standingReader();
    return this.prisma.client.$transaction(
      async (tx) => ({
        ...scope,
        ...(await this.readPurchaseLookup(tx, scope, input, includeReservedPoints)),
      }),
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async lookupPurchases(
    inputs: readonly string[] | readonly EvaluationKey[],
    includeReservedPoints = false,
  ): Promise<PurchaseLookups> {
    const scope = this.verifiedPurchaseReader();
    const byEvaluation = Array.isArray(inputs) && typeof inputs[0] === 'object';
    const schema = byEvaluation ? purchaseLookupEvaluationsSchema : purchaseLookupIdsSchema;
    const keys = schema.safeParse(inputs);
    if (!keys.success) {
      const path = byEvaluation ? 'evaluations' : 'orderIds';
      const message = byEvaluation ? 'Invalid evaluation list' : 'Invalid order ID list';
      throw RastaError.validation([{ path, message }], message);
    }

    // Posting or compensation can race a read. Keep every position on the same snapshot.
    return this.prisma.client.$transaction(
      async (tx) => {
        const items: PurchaseLookupItem[] = [];
        for (const key of keys.data) {
          items.push(await this.readPurchaseLookup(tx, scope, key, includeReservedPoints));
        }
        return { ...scope, items };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  private async readPurchaseLookup(
    tx: Pick<ExtendedPrismaClient, 'reward' | 'rewardSourceEvaluation' | '$queryRaw'>,
    scope: RewardOwner,
    input: string | EvaluationKey,
    includeReservedPoints: boolean,
  ): Promise<PurchaseLookupItem> {
    const purchaseScope = { organizationId: scope.organizationId, triggerEvent: PURCHASE_TRIGGER };
    const evaluationScope = { ...purchaseScope, subjectUserId: scope.userId, origin: 'EVENT' };
    const missing = { grantId: null };
    // Resolve against the durable evaluation, even after it leaves the recent list.
    const decision =
      typeof input === 'string' ? undefined : await findOwnedEvaluation(tx, scope, input);
    const orderId = typeof input === 'string' ? input : decision?.sourceReference;
    if (!orderId) return missing;
    const source = { ...purchaseScope, sourceReference: orderId };
    const grantQuery = {
      where: { ...source, userId: scope.userId },
      orderBy: [{ grantedAt: 'desc' }, { id: 'desc' }],
      select: { ...purchaseIdentity, ruleId: true },
    } satisfies Prisma.RewardFindFirstArgs;
    const newest = await tx.reward.findFirst(grantQuery);
    const candidate =
      decision ??
      (await tx.rewardSourceEvaluation.findFirst({
        where: { ...evaluationScope, sourceReference: orderId },
        select: purchaseEvaluation,
      }));
    const evaluation =
      candidate && matchesPurchaseEvaluation(candidate, scope, orderId) ? candidate : undefined;
    const rules =
      evaluation?.outcome === 'EVALUATED' ? frozenPurchaseRules(evaluation.ruleIds) : undefined;
    // Only a newer legacy grant can mask the newest frozen grant.
    const frozen =
      newest && rules && !rules.has(newest.ruleId)
        ? await tx.reward.findFirst({
            ...grantQuery,
            where: { ...grantQuery.where, ruleId: { in: [...rules] } },
          })
        : null;
    const anchor = frozen ?? newest;
    if (anchor) {
      const matches =
        anchor.organizationId === scope.organizationId &&
        anchor.userId === scope.userId &&
        anchor.triggerEvent === PURCHASE_TRIGGER &&
        anchor.sourceReference === orderId;
      if (!matches) return missing;
      // A legacy grant still opens detail, but cannot inherit a sibling's reversal.
      const reversal = rules?.has(anchor.ruleId)
        ? await readOwnedPurchaseReversal(tx, anchor.id, orderId)
        : null;
      return { grantId: anchor.id, ...(reversal && { reversal }) };
    }
    if (!evaluation || (evaluation.outcome !== 'NO_RULE' && evaluation.outcome !== 'EVALUATED'))
      return missing;
    if (evaluation.outcome === 'NO_RULE') return { ...missing, evaluation: 'NO_RULE' };
    // A refund can precede posting. The reservation stays unposted and
    // cannot imply either a grant or an offset in this snapshot.
    const reversal = rules
      ? await readOwnedReservationReversal(tx, orderId, evaluation.ruleIds)
      : null;
    const outstandingPoints =
      rules && includeReservedPoints
        ? outstandingReservationPoints(
            rules,
            await purchaseReservationPoints(tx, scope, orderId, rules),
          )
        : undefined;
    return {
      ...missing,
      evaluation: 'EVALUATED',
      ...(reversal && { reversal }),
      ...(rules && { outstandingRuleCount: rules.size }),
      ...(outstandingPoints !== undefined && { outstandingPoints }),
    };
  }

  private verifiedPurchaseReader(): RewardOwner {
    assertNotAuditor();
    const scope = this.standingReader();
    const caller = getContext();
    if (caller.authType !== 'USER' || caller.platformUserId !== true) throw RastaError.forbidden();
    assertRolesAdmitted(caller.roles, { required: purchaseStatementRoles });
    return scope;
  }

  private async purchaseReversalPage<
    Row extends { evaluatedAt: Date; sourceReference: string },
    Item,
  >(
    limit: number,
    cursor: string | undefined,
    scope: ReversalCursorScope,
    read: (
      tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
      limit: number,
      boundary: Prisma.Sql,
    ) => Promise<Row[]>,
    project: (row: Row, owner: RewardOwner) => Item,
  ): Promise<RewardOwner & { items: Item[]; nextCursor?: string }> {
    const owner = this.verifiedPurchaseReader();
    return this.prisma.client.$transaction(
      async (tx) => {
        const boundary =
          cursor === undefined ? Prisma.empty : await evaluationBoundary(tx, owner, cursor, scope);
        const rows = await read(tx, limit, boundary);
        const last = rows[limit - 1];
        return {
          ...owner,
          items: rows.slice(0, limit).map((row) => project(row, owner)),
          ...(last && rows.length > limit
            ? { nextCursor: evaluationCursor(owner, last, scope) }
            : {}),
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async listPendingPurchaseReversals(
    limit: number,
    cursor?: string,
  ): Promise<PendingPurchaseReversals> {
    return this.purchaseReversalPage(
      limit,
      cursor,
      PENDING_REVERSALS,
      readOwnedPendingReversals,
      (
        { grantId, evaluatedAt, sourceReference },
        owner,
      ): PendingPurchaseReversals['items'][number] => {
        const reversal = { status: 'PENDING', hasPendingCase: true } as const;
        if (grantId !== null) return { grantId, reversal };
        return {
          grantId,
          evaluation: 'EVALUATED',
          evaluatedAt: evaluatedAt.toISOString(),
          evaluationRef: evaluationReference(owner, evaluatedAt, sourceReference),
          reversal,
        };
      },
    );
  }

  async listUnpostedPurchaseReversals(
    limit: number,
    cursor?: string,
  ): Promise<UnpostedPurchaseReversals> {
    return this.purchaseReversalPage(
      limit,
      cursor,
      UNPOSTED_REVERSALS,
      readOwnedReservationReversals,
      (
        { evaluatedAt, sourceReference, reversal },
        owner,
      ): UnpostedPurchaseReversals['items'][number] => ({
        evaluatedAt: evaluatedAt.toISOString(),
        evaluationRef: evaluationReference(owner, evaluatedAt, sourceReference),
        grantId: null,
        evaluation: 'EVALUATED',
        reversal,
      }),
    );
  }

  async listPostedPurchaseReversals(
    limit: number,
    cursor?: string,
  ): Promise<PostedPurchaseReversals> {
    return this.purchaseReversalPage(
      limit,
      cursor,
      POSTED_REVERSALS,
      readOwnedPostedReversals,
      ({ grantId, reversal, grants }) => ({ grantId, reversal, grants }),
    );
  }

  async lookupPurchaseReversal(
    reversalId: string,
    includeUnposted = false,
    includePending = false,
  ): Promise<PurchaseReversalLookup> {
    const scope = this.verifiedPurchaseReader();
    const purchase = await readOwnedPurchaseByReversal(
      this.prisma.client,
      reversalId,
      includeUnposted,
      includePending,
    );
    return { ...scope, ...(purchase ?? { grantId: null }) };
  }

  async lookupPurchaseReversals(
    reversalIds: readonly string[],
    includeUnposted = false,
    includePending = false,
  ): Promise<PurchaseReversalLookups> {
    const scope = this.verifiedPurchaseReader();
    const ids = checkedReversalIds(reversalIds);

    // Keep siblings on the same snapshot. Match by position without returning private references.
    return this.prisma.client.$transaction(
      async (tx) => {
        const items: PurchaseReversalLookupItem[] = [];
        for (const id of ids) {
          const purchase = await readOwnedPurchaseByReversal(
            tx,
            id,
            includeUnposted,
            includePending,
          );
          items.push(purchase ?? { grantId: null });
        }
        return { ...scope, items };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async myPurchaseReversalDetails(
    reversalIds: readonly string[],
    includeReservedPoints = false,
  ): Promise<PurchaseReversalDetails> {
    const scope = this.verifiedPurchaseReader();
    const ids = checkedReversalIds(reversalIds);
    return this.prisma.client.$transaction(
      async (tx) => {
        // Only the exact applied case authorizes recovery. A settled sibling cannot qualify it.
        const matches: (OwnedReversedPurchase | null)[] = [];
        const grantIds = new Set<string>();
        for (const id of ids) {
          const purchase = await readOwnedPurchaseByReversal(tx, id);
          matches.push(purchase);
          if (purchase) grantIds.add(purchase.grantId);
        }

        const details = grantIds.size
          ? await this.purchaseDetailsInSnapshot(
              tx,
              scope,
              [...grantIds],
              includeReservedPoints,
              'reversal',
            )
          : [];
        return {
          ...scope,
          items: matches.map((purchase) => reversedPurchaseDetail(purchase, details)),
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async myPurchaseReversals(grantIds: string[]): Promise<PurchaseReversals> {
    const scope = this.standingReader();
    return this.prisma.client.$transaction(
      async (tx) => {
        const grants = await tx.reward.findMany({
          where: { ...scope, triggerEvent: PURCHASE_TRIGGER, id: { in: grantIds } },
          select: { ...purchaseIdentity, ruleId: true },
        });
        const owned = grants.filter(
          (grant) =>
            grant.organizationId === scope.organizationId &&
            grant.userId === scope.userId &&
            grant.triggerEvent === PURCHASE_TRIGGER &&
            grantIds.includes(grant.id),
        );
        const evaluations = owned.length
          ? await tx.rewardSourceEvaluation.findMany({
              where: {
                organizationId: scope.organizationId,
                subjectUserId: scope.userId,
                triggerEvent: PURCHASE_TRIGGER,
                origin: 'EVENT',
                outcome: 'EVALUATED',
                sourceReference: { in: owned.map((grant) => grant.sourceReference) },
              },
              select: purchaseEvaluation,
            })
          : [];

        // Preserve request positions even for unknown grants. A sibling on the
        // same order cannot confer eligibility on a grant outside its frozen set.
        const items: PurchaseReversals['items'] = [];
        for (const grantId of grantIds) {
          const grant = owned.find((row) => row.id === grantId);
          const evaluation =
            grant &&
            evaluations.find((row) => matchesPurchaseEvaluation(row, scope, grant.sourceReference));
          const reversal =
            grant &&
            evaluation?.outcome === 'EVALUATED' &&
            frozenPurchaseRules(evaluation.ruleIds)?.has(grant.ruleId)
              ? await readOwnedPurchaseReversal(tx, grantId, grant.sourceReference)
              : null;
          items.push({ grantId, ...(reversal && { reversal }) });
        }
        return { ...scope, items };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async myPurchase(grantId: string, includeReservedPoints = false): Promise<PurchaseDetail> {
    const result = await this.readPurchaseDetails(
      this.standingReader(),
      [grantId],
      includeReservedPoints,
    );
    const [item] = result.items;
    if (!item) throw RastaError.forbidden();
    return item.detail;
  }

  async myPurchaseDetails(
    grantIds: readonly string[],
    includeReservedPoints = false,
  ): Promise<PurchaseDetails> {
    const scope = this.verifiedPurchaseReader();
    const ids = purchaseReversalsSchema.shape.grantIds.safeParse(grantIds);
    if (!ids.success) {
      const message = 'Invalid purchase grant list';
      throw RastaError.validation([{ path: 'grantIds', message }], message);
    }
    return this.readPurchaseDetails(scope, ids.data, includeReservedPoints);
  }

  private async readPurchaseDetails(
    scope: RewardOwner,
    grantIds: string[],
    includeReservedPoints: boolean,
  ): Promise<PurchaseDetails> {
    return this.prisma.client.$transaction(
      async (tx) => ({
        ...scope,
        items: await this.purchaseDetailsInSnapshot(
          tx,
          scope,
          grantIds,
          includeReservedPoints,
          'grant',
        ),
      }),
      { isolationLevel: 'RepeatableRead' },
    );
  }

  private async purchaseDetailsInSnapshot(
    tx: Pick<
      ExtendedPrismaClient,
      'reward' | 'rewardSourceEvaluation' | 'rewardBalance' | '$queryRaw'
    >,
    scope: RewardOwner,
    grantIds: string[],
    includeReservedPoints: boolean,
    lookup: 'grant' | 'reversal',
  ): Promise<PurchaseDetails['items']> {
    const [firstGrantId] = grantIds;
    if (!firstGrantId) throw RastaError.forbidden();
    const history = { ...scope, triggerEvent: PURCHASE_TRIGGER };
    // Resolve every private order from an owned grant before returning any detail.
    const anchors =
      grantIds.length === 1
        ? [
            await tx.reward.findFirst({
              where: { ...history, id: firstGrantId },
              select: purchaseIdentity,
            }),
          ]
        : await tx.reward.findMany({
            where: { ...history, id: { in: grantIds } },
            select: purchaseIdentity,
          });
    const ordered = grantIds.map((grantId) => {
      const anchor = anchors.find((row) => row?.id === grantId);
      if (
        anchors.length !== grantIds.length ||
        !anchor ||
        anchor.organizationId !== scope.organizationId ||
        anchor.userId !== scope.userId ||
        anchor.triggerEvent !== PURCHASE_TRIGGER ||
        !anchor.sourceReference ||
        /\s/u.test(anchor.sourceReference)
      ) {
        const message = 'Invalid purchase grant';
        throw RastaError.validation([{ path: 'grantId', message }], message);
      }
      return anchor;
    });

    const balance = await tx.rewardBalance.findUnique({
      where: { organizationId_userId: scope },
      select: { organizationId: true, userId: true, totalPoints: true },
    });
    if (!balance) throw RastaError.forbidden();
    assertOwnRewardRows([balance]);

    // Siblings share the frozen evidence, but reversal eligibility belongs to each grant.
    const orders = new Map<string, PurchaseDetail>();
    const items: PurchaseDetails['items'] = [];
    for (const anchor of ordered) {
      const { id: grantId, sourceReference } = anchor;
      let detail = orders.get(sourceReference);
      if (!detail) {
        detail = await this.readPurchaseOrder(
          tx,
          scope,
          anchor,
          balance.totalPoints,
          includeReservedPoints,
        );
        orders.set(sourceReference, detail);
      }
      const selected = detail.grants.find((grant) => grant.id === grantId);
      if (!selected) throw RastaError.forbidden();
      const reversal =
        lookup === 'grant' && selected.matchesEvaluation
          ? await readOwnedPurchaseReversal(tx, grantId, sourceReference)
          : null;
      items.push({ grantId, detail: reversal ? { ...detail, reversal } : detail });
    }
    return items;
  }

  private async readPurchaseOrder(
    tx: Pick<ExtendedPrismaClient, 'reward' | 'rewardSourceEvaluation' | '$queryRaw'>,
    scope: RewardOwner,
    anchor: Pick<Reward, 'id' | 'sourceReference'>,
    totalPoints: number,
    includeReservedPoints: boolean,
  ): Promise<PurchaseDetail> {
    const rows = await tx.reward.findMany({
      where: { ...scope, triggerEvent: PURCHASE_TRIGGER, sourceReference: anchor.sourceReference },
      orderBy: [{ grantedAt: 'desc' }, { id: 'desc' }],
      select: { ...purchaseIdentity, ruleId: true, points: true, grantedAt: true },
    });
    assertOwnRewardRows(rows);
    const ids = new Set(rows.map((row) => row.id));
    if (!ids.has(anchor.id) || ids.size !== rows.length) throw RastaError.forbidden();
    let grossPoints = 0;
    const grants = rows.map<PurchaseDetail['grants'][number]>(
      ({ id, triggerEvent, sourceReference, points, grantedAt }) => {
        if (
          triggerEvent !== PURCHASE_TRIGGER ||
          sourceReference !== anchor.sourceReference ||
          !Number.isSafeInteger(points) ||
          points <= 0
        )
          throw RastaError.forbidden();
        grossPoints += points;
        return { ...scope, id, triggerEvent, points, grantedAt: grantedAt.toISOString() };
      },
    );
    if (!Number.isSafeInteger(grossPoints)) throw RastaError.forbidden();
    const detail = { ...scope, totalPoints, grossPoints, grants };
    const evaluation = await tx.rewardSourceEvaluation.findFirst({
      where: {
        organizationId: scope.organizationId,
        subjectUserId: scope.userId,
        triggerEvent: PURCHASE_TRIGGER,
        sourceReference: anchor.sourceReference,
        origin: 'EVENT',
        outcome: 'EVALUATED',
      },
      select: purchaseEvaluation,
    });
    if (
      !evaluation ||
      !matchesPurchaseEvaluation(evaluation, scope, anchor.sourceReference) ||
      evaluation.outcome !== 'EVALUATED'
    )
      return detail;

    // Legacy grants outside the frozen set cannot satisfy a different rule.
    const frozen = frozenPurchaseRules(evaluation.ruleIds);
    if (!frozen) return detail;
    const outstanding = new Set(frozen);
    const matchedGrants = new Map<string, string>();
    for (const { id, ruleId } of rows) {
      if (frozen.has(ruleId)) matchedGrants.set(id, ruleId);
      outstanding.delete(ruleId);
    }
    const reserved =
      matchedGrants.size || includeReservedPoints
        ? await purchaseReservationPoints(tx, scope, anchor.sourceReference, frozen)
        : undefined;
    const outstandingPoints =
      includeReservedPoints && reserved
        ? outstandingReservationPoints(outstanding, reserved)
        : undefined;
    const compared = grants.map((grant) => {
      const ruleId = matchedGrants.get(grant.id);
      const expected = ruleId === undefined ? undefined : reserved?.get(ruleId);
      return {
        ...grant,
        matchesEvaluation: ruleId !== undefined,
        ...(expected !== undefined && {
          matchesReservationPoints: grant.points === expected,
          ...(includeReservedPoints && { reservedPoints: expected }),
        }),
      };
    });
    return {
      ...detail,
      outstandingRuleCount: outstanding.size,
      ...(outstandingPoints !== undefined && { outstandingPoints }),
      ...(includeReservedPoints &&
        matchedGrants.size > 0 &&
        postedReservationDifferences(compared)),
      grants: compared,
    };
  }

  /**
   * `GET /v1/rewards/me` — the caller's own points, level and recent grants.
   *
   * Scoped to the authenticated user within the active organization. There is
   * no endpoint that reads another user's reward standing: it is behavioural
   * data about a person, and nothing in the product document asks for it to be
   * visible to anyone else.
   */
  async myRewards(
    limit: number,
    cursor?: string,
    triggerEvent?: MyRewardsQuery['triggerEvent'],
    range: Pick<
      MyRewardsQuery,
      | 'grantedFrom'
      | 'grantedThrough'
      | 'ruleGrantId'
      | 'outstandingStatus'
      | 'outstandingCursor'
      | 'discrepancy'
      | 'includeReservedPoints'
    > = {},
  ): Promise<RewardStanding> {
    const scope = this.standingReader();
    const bounds: GrantBounds = {};
    if (range.grantedFrom) bounds.gte = grantBoundary(range.grantedFrom, 'start');
    if (range.grantedThrough) bounds.lt = grantBoundary(range.grantedThrough, 'end');
    // A grant committed between reads must never appear against an older balance.
    return this.prisma.client.$transaction(
      async (tx) => {
        const outstandingAfter = range.outstandingCursor
          ? await evaluationBoundary(tx, scope, range.outstandingCursor, range.outstandingStatus)
          : Prisma.empty;
        // Ranks change with the date range. Resolve the rule from an owned grant
        // in this snapshot, even when the new range excludes that grant.
        const filter: PurchaseFilter = { ...bounds, discrepancy: range.discrepancy };
        if (range.ruleGrantId) {
          const anchor = await tx.reward.findFirst({
            where: { ...scope, triggerEvent: PURCHASE_TRIGGER, id: range.ruleGrantId },
            select: {
              id: true,
              organizationId: true,
              userId: true,
              triggerEvent: true,
              ruleId: true,
            },
          });
          if (
            triggerEvent !== PURCHASE_TRIGGER ||
            !anchor ||
            anchor.id !== range.ruleGrantId ||
            anchor.organizationId !== scope.organizationId ||
            anchor.userId !== scope.userId ||
            anchor.triggerEvent !== PURCHASE_TRIGGER ||
            !anchor.ruleId
          ) {
            throw RastaError.validation(
              [{ path: 'ruleGrantId', message: 'Invalid purchase grant' }],
              'Invalid purchase grant',
            );
          }
          filter.rule = { id: anchor.ruleId, grantId: anchor.id };
        }
        const history = {
          ...scope,
          ...(triggerEvent ? { triggerEvent } : {}),
          ...(filter.rule ? { ruleId: filter.rule.id } : {}),
          ...(bounds.gte || bounds.lt ? { grantedAt: bounds } : {}),
        };
        const boundary = await resolveCursor(cursor, async (id) => {
          const row = await tx.reward.findFirst({
            where: { ...history, id },
            select: {
              id: true,
              organizationId: true,
              userId: true,
              grantedAt: true,
              ruleId: true,
              triggerEvent: true,
            },
          });
          if (
            !row ||
            row.id !== id ||
            row.organizationId !== scope.organizationId ||
            row.userId !== scope.userId ||
            (filter.rule && row.ruleId !== filter.rule.id) ||
            !inGrantRange(row.grantedAt, bounds) ||
            (triggerEvent !== undefined && row.triggerEvent !== triggerEvent)
          ) {
            return null;
          }
          return { id: row.id, at: row.grantedAt };
        });
        const balance = await tx.rewardBalance.findUnique({
          where: { organizationId_userId: scope },
        });
        // The legacy FK binds only the level ID. Never load a private ladder from another tenant.
        const level = balance?.levelId
          ? await tx.rewardLevel.findFirst({
              where: {
                id: balance.levelId,
                OR: [{ organizationId: null }, { organizationId: scope.organizationId }],
              },
              select: { id: true, organizationId: true, name: true, rank: true, minPoints: true },
            })
          : null;
        const heads =
          triggerEvent === PURCHASE_TRIGGER
            ? await purchaseHeads(tx, scope, filter, boundary, limit)
            : undefined;
        const page = heads?.slice(0, limit);
        const rewards = await tx.reward.findMany({
          where: page
            ? { ...history, sourceReference: { in: page.map((row) => row.sourceReference) } }
            : { ...history, ...(boundary ? after('grantedAt', boundary) : {}) },
          orderBy: [{ grantedAt: 'desc' }, { id: 'desc' }],
          ...(page ? {} : { take: limit + 1 }),
        });
        if (
          rewards.some(
            (row) =>
              (filter.rule && row.ruleId !== filter.rule.id) ||
              !inGrantRange(row.grantedAt, bounds),
          )
        )
          throw RastaError.forbidden();
        if (page) {
          const first = new Map<string, string>();
          for (const row of rewards) {
            if (!first.has(row.sourceReference)) first.set(row.sourceReference, row.id);
          }
          if (
            (filter.rule && rewards.length !== page.length) ||
            first.size !== page.length ||
            page.some((row) => first.get(row.sourceReference) !== row.id)
          ) {
            throw RastaError.forbidden();
          }
        }
        const units = heads ?? rewards;
        const hasMore = units.length > limit;
        const standing = {
          balance: balance === null ? null : { ...balance, level },
          ...(triggerEvent === PURCHASE_TRIGGER
            ? { purchaseSummary: await purchaseTotals(tx, scope, filter) }
            : {}),
          ...(triggerEvent === PURCHASE_TRIGGER &&
          !cursor &&
          !filter.rule &&
          !filter.discrepancy &&
          !bounds.gte &&
          !bounds.lt
            ? await outstandingPage(tx, scope, outstandingAfter, range.outstandingStatus)
            : {}),
          ...(triggerEvent === PURCHASE_TRIGGER && range.includeReservedPoints === 'true'
            ? { outstandingSummary: await outstandingTotals(tx, scope) }
            : {}),
          rewards,
          hasMore,
        };
        assertOwnRewardStanding(standing, triggerEvent);
        return {
          ...standing,
          rewards: page ? rewards : rewards.slice(0, limit),
          ...(hasMore ? { nextCursor: units[limit - 1]?.id } : {}),
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
}

export type GrantOutcome =
  | {
      kind: 'GRANTED';
      rewardId: string;
      ruleId: string;
      points: number;
      creditAmountMinor: bigint;
      monetised: boolean;
      levelChangedTo: string | null;
    }
  | { kind: 'SKIPPED'; reason: string; ruleId: string };

/** `reward_balance.total_points` is a PostgreSQL INTEGER: 2^31 − 1. */
const MAX_TOTAL_POINTS = 2_147_483_647;

export interface RewardGrantFailure {
  ruleId: string;
  error: unknown;
}

/**
 * Platform error codes that name a verdict on the grant itself: the rule's
 * terms, the amount they produce, or a journal they would post. Asking again
 * gives the same answer. Anything else — a lost connection, a deadlock, a
 * serialisation failure, an error nobody classified — may not, and is treated
 * as transient, because the cost of retrying a permanent failure is a delay
 * while the cost of abandoning a transient one is a reward lost for good.
 */
const PERMANENT_GRANT_FAILURES: ReadonlySet<string> = new Set([
  ERROR_CODES.VALIDATION_FAILED,
  ERROR_CODES.BUSINESS_RULE_VIOLATION,
  ERROR_CODES.LEDGER_UNBALANCED,
]);

/**
 * One or more rules failed to grant for a fact; the rest committed.
 *
 * `permanent` is true only when every failure is one a retry would repeat
 * (global audit L7-13). A single transient failure makes the whole error
 * transient: the retry that fixes it re-attempts the permanent ones too,
 * which costs nothing, while the reverse would abandon a grant that could
 * still succeed.
 */
export class RewardGrantError extends Error {
  readonly permanent: boolean;

  constructor(
    readonly outcomes: readonly GrantOutcome[],
    readonly failures: readonly RewardGrantFailure[],
  ) {
    // Rule ids and error codes only (S-09, review of #136): a transient
    // failure is rethrown as this error, and `EventConsumer` repeats its
    // message on every retry line and in `x-dlq-error`. The underlying errors
    // stay in `failures`, a typed field nothing logs.
    super(`${failures.length} reward rule(s) failed to grant: ${summariseFailures(failures)}`);
    this.name = 'RewardGrantError';
    this.permanent = failures.every(({ error }) => isPermanentGrantFailure(error));
  }
}

export function isPermanentGrantFailure(error: unknown): boolean {
  return error instanceof RastaError && PERMANENT_GRANT_FAILURES.has(error.code);
}

/** How many failed rules a summary names before it only counts the rest. */
const SUMMARY_MAX_RULES = 5;

/**
 * A grant failure in identifiers only (S-09): each failed rule's id and its
 * error's code — a platform `ErrorCode`, or an error's class name — and never
 * a message. An underlying message can be anything a driver or a downstream
 * wrote, and this text reaches `x-dlq-error` and the log.
 */
export function grantFailureCodes(error: unknown): string {
  return summariseFailures(error instanceof RewardGrantError ? error.failures : [{ error }]);
}

function summariseFailures(failures: readonly { ruleId?: string; error: unknown }[]): string {
  const named = failures
    .slice(0, SUMMARY_MAX_RULES)
    .map(({ ruleId, error: cause }) =>
      ruleId === undefined ? failureCode(cause) : `${ruleId} (${failureCode(cause)})`,
    );
  const more =
    failures.length > SUMMARY_MAX_RULES ? `; and ${failures.length - SUMMARY_MAX_RULES} more` : '';
  return `${named.join('; ')}${more}`;
}

function failureCode(error: unknown): string {
  if (error instanceof RastaError) return error.code;
  return error instanceof Error ? error.name : 'non-error value';
}

type RewardRuleRow = Prisma.RewardRuleGetPayload<Record<string, never>>;

/** A reward rule's terms as the change record carries them. */
function rewardRuleTerms(rule: RewardRuleRow) {
  return {
    organizationId: rule.organizationId,
    triggerEvent: rule.triggerEvent,
    rewardType: rule.rewardType,
    condition: (rule.condition ?? null) as Record<string, unknown> | null,
    points: rule.points,
    creditPerPointMinor:
      rule.creditPerPointMinor === null ? null : formatMinor(rule.creditPerPointMinor),
    periodCap: rule.periodCap,
    periodType: rule.periodType,
    validFrom: rule.validFrom.toISOString(),
    validTo: rule.validTo ? rule.validTo.toISOString() : null,
    status: rule.status,
    label: rule.label,
  };
}

/** Prisma PostgreSQL reports columns; some adapters report the constraint name. */
function isRewardSourceConflict(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002')
    return false;
  const target = error.meta?.target;
  return (
    target === 'reward_rule_id_source_reference_key' ||
    (Array.isArray(target) &&
      target.length === 2 &&
      target.includes('rule_id') &&
      target.includes('source_reference') &&
      (error.meta?.modelName === undefined || error.meta.modelName === 'Reward'))
  );
}
