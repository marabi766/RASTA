import { createHash, createHmac, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { EnvValidationError } from '@rasta/config';
import {
  ID_PREFIXES,
  insuranceIssuanceEvidenceSchema,
  prefixedIdSchema,
  ULID_REGEX,
} from '@rasta/contracts';
import { z } from 'zod';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { verifyCsrf } from './csrf';
import { currentSession } from './current-session';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { readFromGateway, type ReadResult } from './assets';
import { localDateFromIso } from './drivers';
import { webServerEnv } from './env';
import { utcInstant } from './instant';
import type { Order } from './orders';
import { type PageParams, pageContext, pageHref } from './page-context';
import { moduleEnabled } from './province';
import { tokenPerson } from './realm-roles';
import { open, seal, type WebSession } from './session';
import { signPayload, verifyPayload } from './signed-payload';
import { sessionAuthority, sessionOrganization } from './session-organization';
import { writeThroughGateway, type WriteResult } from './write';

const readerRoles = new Set([
  'SYSTEM_ADMIN',
  'UNION_ADMIN',
  'ORGANIZATION_ADMIN',
  'FLEET_MANAGER',
  'OPERATOR',
  'DRIVER',
]);

export function rewardsEnabled(): boolean {
  try {
    return moduleEnabled('rewards');
  } catch (error) {
    if (error instanceof EnvValidationError) return false;
    throw error;
  }
}

// Counts can exceed one grant or an individual member's balance, but must
// remain integers that can round-trip over JSON without losing precision.
const positiveCount = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nonnegativeCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
// Match the economic service's per-rule limit and cumulative integer ceiling.
const maxGrantPoints = 1_000_000;
const maxTotalPoints = 2_147_483_647;
const grantCursor = prefixedIdSchema(ID_PREFIXES.reward);
const participationTrigger = z.enum(['USAGE_RECORDED', 'MAINTENANCE_COMPLETED']);
export const PURCHASE_HISTORY = 'purchases';
export const POINT_DISCREPANCY = 'points';
export const EVALUATION_DISCREPANCY = 'evaluation';
export const purchaseDiscrepancies = [
  POINT_DISCREPANCY,
  'shortfall',
  'excess',
  EVALUATION_DISCREPANCY,
] as const;
export type PurchaseDiscrepancy = (typeof purchaseDiscrepancies)[number];
export function isPurchaseDiscrepancy(value: unknown): value is PurchaseDiscrepancy {
  return purchaseDiscrepancies.some((kind) => kind === value);
}

const purchaseTrigger = 'ORDER_COMPLETED';
const pendingReversal = z.strictObject({
  status: z.literal('PENDING'),
  hasPendingCase: z.literal(true),
});
// Only an applied reversal can coexist with a separate pending case.
const appliedReversal = z.strictObject({
  status: z.enum(['PARTIALLY_APPLIED', 'APPLIED']),
  hasPendingCase: z.boolean(),
});
const purchaseReversal = z.union([
  pendingReversal,
  z.strictObject({ status: z.literal('REJECTED'), hasPendingCase: z.literal(false) }),
  appliedReversal,
]);
const reversalComparisonSeconds = 5 * 60;
const comparisonReference = z.object({ sealed: z.string() });
const reversalSnapshot = z.strictObject({ reversal: purchaseReversal, padding: z.string() });
// A signed GET parameter is readable. Hide both the evidence and its variable length.
const longestReversal = { status: 'PARTIALLY_APPLIED', hasPendingCase: false };
const snapshotWidth = JSON.stringify(longestReversal).length;

function signReversal(
  session: WebSession,
  scope: string,
  reversal: z.infer<typeof purchaseReversal>,
): string {
  const padding = ' '.repeat(snapshotWidth - JSON.stringify(reversal).length);
  const sealed = seal({ reversal, padding }, webServerEnv().WEB_SESSION_SECRET);
  return signPayload(session, scope, { sealed }, reversalComparisonSeconds);
}

const maxOutstandingPurchases = 5;
export const PURCHASE_EVALUATION_LIMIT = 5;
const reviewBatchSize = 5;
// Both grant batch reads use the same limit in the economic service.
export const PURCHASE_DETAIL_LIMIT = reviewBatchSize;
// A keyed digest binds a signed position to its ordered page without exposing grant IDs.
const purchaseSnapshot = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const reviewLink = z.object({ start: z.int().nonnegative(), snapshot: purchaseSnapshot });
const reviewRefreshPurpose = 'reward-reversal-review:refresh:';
const reviewEvidence = z.union([purchaseReversal, z.enum(['MISSING', 'UNAVAILABLE'])]);
const reviewSnapshot = z.strictObject({
  evidence: z.array(reviewEvidence).min(1).max(reviewBatchSize),
  padding: z.string(),
});

function signReview(
  session: WebSession,
  scope: string,
  evidence: z.infer<typeof reviewEvidence>[],
): string {
  // Keep the length constant for a given batch, including gaps in reporting.
  const padding = evidence
    .map((item) => ' '.repeat(snapshotWidth - JSON.stringify(item).length))
    .join('');
  const sealed = seal({ evidence, padding }, webServerEnv().WEB_SESSION_SECRET);
  return signPayload(session, scope, { sealed }, reversalComparisonSeconds);
}

const comparisonChoice = z.object({ index: z.int().nonnegative(), snapshot: purchaseSnapshot });
const grantTrigger = z.enum([...participationTrigger.options, purchaseTrigger]);
const grant = z.object({
  points: z.number().int().positive().max(maxGrantPoints),
  grantedAt: utcInstant,
  triggerEvent: grantTrigger,
});
const ruleSubtotal = z
  .object({
    grossPoints: positiveCount,
    ruleGrantId: grantCursor,
    grantCount: positiveCount,
  })
  .strict();

const outstandingPurpose = 'reward-outstanding-page';
const outstandingCursorSchema = z.string().regex(/^[A-Za-z0-9_-]{32}[a-f0-9]{64}$/);
const outstandingStatusSchema = z.enum(['unposted', 'partial']);
export type OutstandingStatus = z.infer<typeof outstandingStatusSchema>;
export function isOutstandingStatus(value: unknown): value is OutstandingStatus {
  return outstandingStatusSchema.safeParse(value).success;
}
const outstandingLink = z.strictObject({
  cursor: outstandingCursorSchema,
  outstandingStatus: outstandingStatusSchema.optional(),
});
const rulePurpose = 'reward-purchase-rule';
const purchasePurpose = 'reward-purchase';
const purchaseLinkSeconds = 60 * 60;
const purchaseLink = z.object({ grantId: grantCursor });
const purchaseReturnPurpose = 'reward-purchase-return';
const purchaseReturnLink = z.strictObject({
  href: z.string().startsWith('/rewards?').endsWith('#recent-grants'),
});
const purchaseOrderId = prefixedIdSchema(ID_PREFIXES.order);
const evaluationPurpose = 'reward-purchase-evaluation';
const recheckPurpose = 'reward-purchase-recheck';
const evaluationRef = z.string().regex(/^[a-f0-9]{64}$/);
const evaluationSeconds = 5 * 60;

function validOutstandingPoints(count: number | undefined, points: number | undefined): boolean {
  return (
    points === undefined ||
    (count !== undefined && points >= count && points <= count * maxGrantPoints)
  );
}

const evaluationLink = z.strictObject({ sealed: z.string() });
const evaluationNotice = z
  .strictObject({
    evaluation: z.enum(['NO_RULE', 'EVALUATED']),
    outstandingRuleCount: positiveCount.optional(),
    outstandingPoints: positiveCount.optional(),
    reversal: appliedReversal.optional(),
  })
  .refine(
    ({ evaluation, outstandingRuleCount, outstandingPoints, reversal }) =>
      (evaluation === 'EVALUATED' || outstandingRuleCount === undefined) &&
      (reversal === undefined || outstandingRuleCount !== undefined) &&
      validOutstandingPoints(outstandingRuleCount, outstandingPoints),
  );
// Even the presence of a refund or reserved total must stay out of the redirect length.
const evaluationWidth = JSON.stringify({
  evaluation: 'EVALUATED',
  outstandingRuleCount: Number.MAX_SAFE_INTEGER,
  outstandingPoints: Number.MAX_SAFE_INTEGER,
  reversal: longestReversal,
}).length;

function purchaseToken(session: WebSession, grantId: string, purpose: string): string {
  return signPayload(session, purpose, { grantId }, purchaseLinkSeconds);
}

// Exact lookups span all purchases. Keep the validated list link separate from
// the new detail's scope, especially when returning to a signed review batch.
export function signPurchaseReturn(session: WebSession, href: string): string {
  return signPayload(session, purchaseReturnPurpose, { href }, purchaseLinkSeconds);
}

export function readPurchaseReturn(session: WebSession, token: unknown): string | undefined {
  if (!rewardOwner(session)) return undefined;
  return verifyPayload(session, purchaseReturnPurpose, token, purchaseReturnLink)?.href;
}

function purchaseRuleToken(session: WebSession, grantId: string): string {
  return signPayload(session, rulePurpose, { grantId }, purchaseLinkSeconds);
}

export interface PurchaseGroup {
  readonly detailToken?: string;
  readonly selectedRulePoints?: number;
  readonly reversal?: z.infer<typeof purchaseReversal>;
  readonly previousReversal?: z.infer<typeof purchaseReversal>;
  readonly outstandingRuleCount?: number;
  readonly outstandingPoints?: number;
  subtotal: number;
  grants: {
    points: number;
    grantedAt: string;
    ruleToken?: string;
    inspectionRef?: string;
    matchesEvaluation?: boolean;
    matchesReservationPoints?: boolean;
    reservedPoints?: number;
  }[];
}

export interface ReversalReview {
  readonly token: string;
  readonly start: number;
  readonly size: number;
  readonly previous?: string;
  readonly next?: string;
  readonly evidence?: z.infer<typeof reviewEvidence>[];
  readonly priorEvidence?: z.infer<typeof reviewEvidence>[];
  readonly refreshRef?: string;
  readonly receiptsHandle?: string;
}

export interface PurchaseComparison {
  readonly options: string[];
  readonly selected?: 'DUPLICATE' | { index: number; detail: PurchaseGroup | undefined }[];
}

interface MyRewards {
  readonly purchaseComparison?: PurchaseComparison;
  readonly review?: ReversalReview;
  readonly reversalRef?: string;
  readonly balance: number | null;
  readonly outstandingSummary?: { orderCount: number; outstandingPoints: number | null };
  readonly nextOutstandingCursor?: string;
  readonly outstandingPurchases?: {
    evaluatedAt: string;
    outstandingRuleCount: number;
    detailToken?: string;
    recheckToken?: string;
    lookupRef?: string;
  }[];
  readonly purchaseSummary?: {
    grossPoints: number;
    orderCount: number;
    byRule: { ruleToken: string; grossPoints: number; grantCount: number }[];
  };
  readonly purchaseGroups?: PurchaseGroup[];
  readonly rewards: z.infer<typeof grant>[];
  readonly nextCursor?: string;
  // null returns to the expanded first page. An absent link has no known predecessor.
  readonly previousCursor?: string | null;
}

// Only called for validated purchase pages. Keep the opaque source on the server
// and preserve first appearance and grant order even for interleaved rules.
function groupPurchases(
  session: WebSession,
  purpose: string,
  rows: readonly { id: string; sourceReference: unknown; points: number; grantedAt: string }[],
  inspectionOwner: string | undefined,
): PurchaseGroup[] {
  const batchId = randomUUID();
  const statements = inspectionOwner && purchaseStatementsEnabled(session);
  const positions = new Map<unknown, number>();
  const groups: PurchaseGroup[] = [];
  for (const { id, sourceReference, points, grantedAt } of rows) {
    const index = positions.get(sourceReference) ?? groups.length;
    let group = groups[index];
    if (!group) {
      group = {
        subtotal: 0,
        grants: [],
        detailToken: purchaseToken(session, id, purpose),
      };
      positions.set(sourceReference, index);
      groups.push(group);
    }
    group.subtotal += points;
    group.grants.push({
      points,
      grantedAt,
      ...(inspectionOwner && {
        inspectionRef: purchaseDetailLinks.issue(session, inspectionOwner, {
          batchId,
          purchaseNumber: index + 1,
          grantNumber: group.grants.length + 1,
          grantId: id,
          orderId: statements ? purchaseOrderId.safeParse(sourceReference).data : undefined,
          points,
          grantedAt,
        }),
      }),
    });
  }
  return groups;
}

// GET /me defaults to the latest 25 grants or 25 distinct purchases. Never derive the total from this window.
export const RECENT_GRANT_LIMIT = 25;
export const EXPANDED_GRANT_LIMIT = 100;
// Outstanding evaluations only appear on the first unfiltered purchase page.
const evaluationLookup = z.object({
  evaluationRef,
  evaluatedAt: z.iso.datetime({ precision: 3 }),
});
const recheckPage = z.object({
  limit: z.int().min(1).max(EXPANDED_GRANT_LIMIT).optional(),
  outstandingStatus: outstandingStatusSchema.optional(),
  outstandingCursor: z.string().optional(),
});
// Bind the return page to the detail signature without copying filters or nested
// tokens into its readable payload. Keep the original purpose for a bare lookup.
function detailPurpose(
  { limit, outstandingStatus, outstandingCursor }: z.infer<typeof recheckPage>,
  filters: {
    cursor?: string | undefined;
    rule?: string | undefined;
    discrepancy?: string | undefined;
    grantedFrom?: string | undefined;
    grantedThrough?: string | undefined;
    compareFrom?: string | undefined;
    compareThrough?: string | undefined;
  } = {},
): string {
  const scope = JSON.stringify({ limit, outstandingStatus, outstandingCursor, ...filters });
  return scope === '{}' ? purchasePurpose : purchasePurpose + ':' + scope;
}

const recheckLink = recheckPage.extend(evaluationLookup.shape);
const postedRecheckLink = recheckPage.extend({ detail: z.string() });

function rewardOwner(session: WebSession): {
  organizationId: z.ZodLiteral<string>;
  userId: z.ZodLiteral<string>;
} | null {
  const authority = sessionAuthority(session);
  const userId = tokenPerson(session.accessToken)?.actorId;
  if (
    !rewardsEnabled() ||
    !authority?.organizationId ||
    !userId ||
    authority.roles.includes('AUDITOR') ||
    !authority.roles.some((role) => readerRoles.has(role))
  ) {
    return null;
  }

  // Check both keys on every object before projecting away identifiers and credit details.
  return {
    organizationId: z.literal(authority.organizationId),
    userId: z.literal(userId),
  };
}

const issuanceReference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const positiveIssuancePoints = z
  .string()
  .max(String(maxGrantPoints).length, { abort: true })
  .regex(/^[1-9][0-9]*$/, { abort: true });
const issuanceBreakdown = z
  .strictObject({
    status: z.enum(['POSTED', 'COMPENSATED']),
    grantPoints: positiveIssuancePoints,
    capReductionPoints: z.string(),
    originalPoints: positiveIssuancePoints,
    compensationPoints: z.string(),
    remainingPoints: z.string(),
  })
  .refine(
    ({
      status,
      grantPoints,
      capReductionPoints,
      originalPoints,
      compensationPoints,
      remainingPoints,
    }) => {
      const grant = BigInt(grantPoints);
      const posted = BigInt(originalPoints);
      if (grant > BigInt(maxGrantPoints) || posted > grant) return false;
      if (capReductionPoints !== String(grant - posted)) return false;
      // Only the posted amount can be revoked. The cap was already applied at issuance.
      return status === 'POSTED'
        ? compensationPoints === '0' && remainingPoints === originalPoints
        : compensationPoints === '-' + originalPoints && remainingPoints === '0';
    },
  );

export type IssuanceBreakdown = z.infer<typeof issuanceBreakdown>;

const preAwardRevocation = z.strictObject({
  status: z.literal('REVOKED_BEFORE_AWARD'),
  addedPoints: z.literal('0'),
});
const listedIssuanceOutcome = z.discriminatedUnion('status', [
  issuanceBreakdown,
  preAwardRevocation,
]);
export type ListedIssuanceOutcome = z.infer<typeof listedIssuanceOutcome>;

const issuanceOutcome = z.strictObject({
  source: z.literal('FIXTURE'),
  outcome: listedIssuanceOutcome.nullable(),
});
const compensatedIssuance = issuanceBreakdown.safeExtend({ status: z.literal('COMPENSATED') });
const compensationReceipt = compensatedIssuance.safeExtend({
  receiptRef: z.string().regex(/^[a-f0-9]{64}$/),
});
const issuanceReceipt = z.strictObject({
  source: z.literal('FIXTURE'),
  receipt: compensationReceipt.nullable(),
});

const originalPosting = z.strictObject({
  issuanceId: issuanceReference,
  originalPoints: z.int().positive().max(maxGrantPoints),
});

const issuanceLimit = 25;
const issuanceReadLimit = 100; // Economic service's maximum history page size.
const revokedIssuanceOutcome = z.discriminatedUnion('status', [
  preAwardRevocation,
  compensatedIssuance,
]);
export type RevokedIssuanceOutcome = z.infer<typeof revokedIssuanceOutcome>;

const issuanceOutcomes = z.strictObject({
  source: z.literal('FIXTURE'),
  items: z
    .array(z.strictObject({ issuanceId: issuanceReference, outcome: listedIssuanceOutcome }))
    .max(issuanceReadLimit),
  nextCursor: issuanceReference.optional(),
});
const revokedOutcomes = issuanceOutcomes.extend({
  items: z
    .array(z.strictObject({ issuanceId: issuanceReference, outcome: revokedIssuanceOutcome }))
    .max(issuanceReadLimit),
});
const issuanceRevocations = z.strictObject({
  source: z.literal('FIXTURE'),
  revocations: z
    .array(preAwardRevocation.extend({ issuanceId: issuanceReference }))
    .max(issuanceLimit),
  nextCursor: issuanceReference.optional(),
});
const issuanceOrder = 'desc';
// An older link resumed in the opposite direction would revisit the same awards.
const issuancePagePurpose = 'reward-personal-issuance-page-' + issuanceOrder;

// The summary verifies the original postings only. It cannot establish a balance.
const originalOnlyIssuance = z
  .strictObject({
    source: z.literal('FIXTURE'),
    history: z.array(originalPosting).nonempty().max(issuanceLimit),
    summary: z.strictObject({ originalPoints: z.string() }),
  })
  .refine(({ history, summary }) => {
    const seen = new Set<string>();
    let original = 0n;
    for (const { issuanceId, originalPoints } of history) {
      if (seen.has(issuanceId)) return false;
      seen.add(issuanceId);
      original += BigInt(originalPoints);
    }
    return summary.originalPoints === original.toString();
  });

// Bound decimal parsing by the largest sum addressable with safe row indices.
const totalDigits = String(BigInt(Number.MAX_SAFE_INTEGER) * BigInt(maxGrantPoints)).length;
const issuanceTotal = z
  .string()
  .max(totalDigits, { abort: true })
  .regex(/^(0|[1-9]\d*)$/, { abort: true });
const issuanceSummary = z.strictObject({
  originalPoints: issuanceTotal,
  compensationPoints: z
    .string()
    .max(totalDigits + 1, { abort: true })
    .regex(/^(0|-[1-9]\d*)$/, { abort: true }),
  remainingPoints: issuanceTotal,
});
// An individual statement can only reverse the full posting, after the cap.
const issuanceStatement = issuanceSummary
  .extend({ originalPoints: positiveIssuancePoints })
  .refine(({ originalPoints, compensationPoints, remainingPoints }) =>
    compensationPoints === '0'
      ? remainingPoints === originalPoints
      : compensationPoints === '-' + originalPoints && remainingPoints === '0',
  );
const issuanceRow = originalPosting
  .extend({
    compensationPoints: z.int().nonpositive(),
    remainingPoints: z.int().nonnegative(),
  })
  .refine(
    ({ originalPoints, compensationPoints, remainingPoints }) =>
      (compensationPoints === 0 || compensationPoints === -originalPoints) &&
      remainingPoints === originalPoints + compensationPoints,
  );
const issuanceHistory = z.strictObject({
  source: z.literal('FIXTURE'),
  history: z.array(issuanceRow).max(issuanceLimit),
  summary: issuanceSummary,
  nextCursor: issuanceReference.optional(),
});

const issuanceDigest = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const issuancePosition = z.strictObject({
  cursor: issuanceReference,
  offset: positiveCount,
  seen: z.union([z.array(issuanceReference), issuanceDigest]),
  summary: issuanceSummary,
  unseenRetained: issuanceTotal,
  unseenRevoked: issuanceTotal,
});
// A return link fixes the ordered awards through the requested page, without
// carrying stale reversal evidence or a growing chain of earlier credentials.
const issuanceReturn = z.strictObject({
  offset: positiveCount.multipleOf(issuanceLimit),
  throughPage: issuanceDigest,
  originalPoints: issuanceTotal,
});
type IssuancePosition = z.infer<typeof issuancePosition>;
type IssuancePage = IssuancePosition | z.infer<typeof issuanceReturn>;
type IssuanceResponse = z.infer<typeof issuanceHistory>;
export interface IssuanceHistory {
  summary: IssuanceResponse['summary'];
  history: (Omit<IssuanceResponse['history'][number], 'issuanceId'> & {
    matchKey: string;
    recheckRef: string;
  })[];
  offset?: number;
  previousPage?: string;
  nextPage?: string;
  refreshPage?: string;
}

// Leave space for the cursor, totals, actor and both base64url envelopes under
// signed-payload's 4096-character limit. IDs are ASCII and stay inside the seal.
const inlineIssuanceBytes = 1500;
const issuancePath = '/v1/rewards/me/issuance';
type IssuancePageRead<T> = ReadResult<T> | { readonly kind: 'STALE' };

type IssuanceQuery = {
  cappedOnly?: true;
  status?: 'retainedOnly' | 'compensatedOnly';
};

// Each combination has its own signed page purpose. The original retained
// view still compares a mixed page locally before and after refresh.
const issuanceQueries = {
  retained: undefined,
  retainedOnly: { status: 'retainedOnly' },
  compensated: { status: 'compensatedOnly' },
  cappedOnly: { cappedOnly: true },
  cappedRetained: { cappedOnly: true, status: 'retainedOnly' },
  cappedCompensated: { cappedOnly: true, status: 'compensatedOnly' },
} as const satisfies Record<string, IssuanceQuery | undefined>;

function matchesIssuanceQuery(
  query: IssuanceQuery | undefined,
  { originalPoints, compensationPoints }: IssuanceResponse['history'][number],
): boolean {
  // Only the owner knows the grant, but a positive reduction cannot leave the maximum.
  if (query?.cappedOnly && originalPoints >= maxGrantPoints) return false;
  if (query?.status === 'retainedOnly') return compensationPoints === 0;
  if (query?.status === 'compensatedOnly') return compensationPoints < 0;
  return true;
}

async function readIssuancePage<S extends z.ZodType>(
  session: WebSession,
  limit: number,
  cursor: string | undefined,
  filter: IssuanceQuery | undefined,
  schema: S,
): Promise<IssuancePageRead<z.infer<S>>> {
  const query = new URLSearchParams({ limit: String(limit), sortDir: issuanceOrder });
  if (filter?.cappedOnly) query.set('cappedOnly', 'true');
  if (filter?.status) query.set(filter.status, 'true');
  if (cursor) query.set('cursor', cursor);
  const result = await readFromGateway(session, issuancePath + '?' + query.toString(), schema);
  if (cursor && result.kind === 'UNAVAILABLE' && result.status === 400) return { kind: 'STALE' };
  return result;
}

function issuanceHash(encoded: string): string {
  return createHash('sha256').update(encoded).digest('base64url');
}

function issuanceFingerprint(seen: IssuancePosition['seen']): string {
  return typeof seen === 'string' ? seen : issuanceHash(JSON.stringify(seen));
}

function issuanceProof(ids: string[]): IssuancePosition['seen'] {
  const encoded = JSON.stringify(ids);
  return encoded.length <= inlineIssuanceBytes ? ids : issuanceHash(encoded);
}

function sameIssuanceSummary(
  left: IssuanceResponse['summary'],
  right: IssuanceResponse['summary'],
): boolean {
  return (
    left.originalPoints === right.originalPoints &&
    left.compensationPoints === right.compensationPoints &&
    left.remainingPoints === right.remainingPoints
  );
}

interface IssuancePrefix {
  ids: string[];
  previous: IssuancePosition;
  verified?: { summary: IssuanceResponse['summary']; added: Set<string> };
}

// Original points only grow on new postings. Their exact increase identifies
// the rows prepended since page one, even when some have since been reversed.
// Keep them out of the signed page offsets, but account for them in live totals.
async function priorIssuances(
  session: WebSession,
  page: IssuancePage,
  filter: IssuanceQuery | undefined,
  target?: IssuanceResponse,
): Promise<IssuancePageRead<IssuancePrefix>> {
  const forward = 'seen' in page ? page : undefined;
  if (!target && forward && Array.isArray(forward.seen))
    return { kind: 'OK', data: { ids: forward.seen, previous: forward } };
  const originalPoints = 'summary' in page ? page.summary.originalPoints : page.originalPoints;
  const ids: string[] = [];
  const added = new Set<string>();
  const seen = new Set(target?.history.map((row) => row.issuanceId));
  let summary = target?.summary;
  let cursor: string | undefined;
  let retained = 0n;
  let revoked = 0n;
  let addedRetained = 0n;
  let addedRevoked = 0n;
  do {
    const limit = Math.min(issuanceReadLimit, page.offset - ids.length);
    const prefix = issuanceHistory
      .extend({ history: z.array(issuanceRow).length(limit), nextCursor: issuanceReference })
      .refine(({ history, nextCursor, summary: current }) => {
        const increase = BigInt(current.originalPoints) - BigInt(originalPoints);
        if (
          // A filtered prefix cannot account for new awards outside its selection.
          (filter && increase !== 0n) ||
          increase < 0n ||
          nextCursor !== history.at(-1)?.issuanceId ||
          (summary && !sameIssuanceSummary(current, summary))
        )
          return false;
        for (const row of history) {
          if (!matchesIssuanceQuery(filter, row) || seen.has(row.issuanceId)) return false;
          seen.add(row.issuanceId);
          if (addedRetained + addedRevoked < increase) {
            added.add(row.issuanceId);
            addedRetained += BigInt(row.remainingPoints);
            addedRevoked -= BigInt(row.compensationPoints);
            if (addedRetained + addedRevoked > increase) return false;
          } else {
            ids.push(row.issuanceId);
          }
          retained += BigInt(row.remainingPoints);
          revoked -= BigInt(row.compensationPoints);
        }
        return (
          retained <= BigInt(current.remainingPoints) &&
          revoked <= -BigInt(current.compensationPoints) &&
          (!forward ||
            ids.length < page.offset ||
            (nextCursor === forward.cursor &&
              issuanceFingerprint(ids) === issuanceFingerprint(forward.seen) &&
              addedRetained + BigInt(forward.summary.remainingPoints) ===
                BigInt(current.remainingPoints) &&
              addedRevoked - BigInt(forward.summary.compensationPoints) ===
                -BigInt(current.compensationPoints) &&
              retained + BigInt(forward.unseenRetained) === BigInt(current.remainingPoints) &&
              revoked + BigInt(forward.unseenRevoked) === -BigInt(current.compensationPoints)))
        );
      });
    const result = await readIssuancePage(session, limit, cursor, filter, prefix);
    if (result.kind !== 'OK') return result;
    // Don't let an untrusted total trigger an unbounded scan. A burst larger
    // than one service page requires a fresh traversal.
    if (added.size > issuanceReadLimit) return { kind: 'STALE' };
    summary = result.data.summary;
    cursor = result.data.nextCursor;
  } while (ids.length < page.offset);
  const previous = forward ?? {
    cursor,
    offset: page.offset,
    seen: issuanceProof(ids),
    summary: {
      originalPoints,
      remainingPoints: String(BigInt(summary.remainingPoints) - addedRetained),
      compensationPoints: String(BigInt(summary.compensationPoints) + addedRevoked),
    },
    unseenRetained: String(BigInt(summary.remainingPoints) - retained),
    unseenRevoked: String(-BigInt(summary.compensationPoints) - revoked),
  };
  return { kind: 'OK', data: { ids, previous, verified: { summary, added } } };
}

// Reconcile both kinds of award against the original traversal. Only an explicit
// refresh or return can rebuild its compensation evidence.
function reconcileIssuance(
  { history, summary, nextCursor }: IssuanceResponse,
  filter: IssuanceQuery | undefined,
  prior?: IssuancePrefix,
): IssuancePosition | null | false {
  const previous = prior?.previous;
  const offset = (previous?.offset ?? 0) + history.length;
  if (!Number.isSafeInteger(offset) || (previous && !history.length)) return false;
  if (prior?.verified && !sameIssuanceSummary(prior.verified.summary, summary)) return false;
  if (
    previous &&
    !prior?.verified &&
    !sameIssuanceSummary(previous.summary, summary) &&
    (filter || BigInt(summary.originalPoints) <= BigInt(previous.summary.originalPoints))
  )
    return false;
  const retained = BigInt(summary.remainingPoints);
  const revoked = -BigInt(summary.compensationPoints);
  if (retained + revoked !== BigInt(summary.originalPoints)) return false;
  let unseenRetained = previous ? BigInt(previous.unseenRetained) : retained;
  let unseenRevoked = previous ? BigInt(previous.unseenRevoked) : revoked;
  const seen = new Set(prior?.ids);
  for (const row of history) {
    if (!matchesIssuanceQuery(filter, row)) return false;
    const { issuanceId, compensationPoints, remainingPoints } = row;
    if (seen.has(issuanceId) || prior?.verified?.added.has(issuanceId)) return false;
    seen.add(issuanceId);
    unseenRetained -= BigInt(remainingPoints);
    unseenRevoked += BigInt(compensationPoints);
  }
  if (unseenRetained < 0n || unseenRevoked < 0n) return false;
  // Totals cover all awards. A capped traversal may leave uncapped awards
  // in either balance, even after its last page.
  const outstanding =
    (filter?.status === 'compensatedOnly' ? 0n : unseenRetained) +
    (filter?.status === 'retainedOnly' ? 0n : unseenRevoked);
  if (!nextCursor) return filter?.cappedOnly || outstanding === 0n ? null : false;
  if (
    history.length !== issuanceLimit ||
    history.at(-1)?.issuanceId !== nextCursor ||
    outstanding === 0n
  )
    return false;
  return {
    cursor: nextCursor,
    offset,
    seen: issuanceProof([...seen]),
    summary: previous?.summary ?? summary,
    unseenRetained: String(unseenRetained),
    unseenRevoked: String(unseenRevoked),
  };
}

type IssuanceRead =
  | IssuancePageRead<IssuanceHistory>
  | { readonly kind: 'ORIGINAL_ONLY'; readonly history: readonly { originalPoints: number }[] };

function issuanceOwner(session: WebSession): ReturnType<typeof rewardOwner> {
  const owner = rewardOwner(session);
  if (!owner || !moduleEnabled('insurance') || !tokenPerson(session.accessToken)?.platformUser)
    return null;
  return owner;
}

const offlineIssuance = z.strictObject({
  source: z.literal('OFFLINE'),
  issuance: insuranceIssuanceEvidenceSchema,
});
export type OfflineIssuanceEvidence = z.infer<typeof offlineIssuance>;

// Only the authenticated insurance resolver can establish the policy link. Its
// evidence selects a read target, never a posting, compensation or receipt.
export function issuanceHandoffRef(
  session: WebSession,
  evidence: unknown,
  submission: string,
): string | null {
  const owner = issuanceOwner(session);
  if (!owner || !isBoundSubmissionId(submission, session)) return null;
  const { data } = offlineIssuance.safeParse(evidence);
  if (!data) return null;
  const { organizationId, beneficiaryUserId, issuanceId, issuedAt, revokedAt } = data.issuance;
  if (organizationId !== owner.organizationId.value || beneficiaryUserId !== owner.userId.value)
    return null;
  const effective = Date.parse(revokedAt ?? issuedAt);
  if (!(Date.parse(issuedAt) <= effective && effective <= Date.now())) return null;
  return issuanceRecheckRef(session, owner.userId.value, issuanceId, undefined, {
    handoff: { submission: issuanceHash(submission), startedAt: Date.now() },
  });
}

function issuanceRoles(session: WebSession): string[] {
  return [...new Set(sessionAuthority(session)?.roles)].sort();
}

function issuanceScope(
  session: WebSession,
  owner: NonNullable<ReturnType<typeof rewardOwner>>,
): string {
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify([
        'rasta-web/issuance-refresh/v1',
        session.subject,
        session.csrfToken,
        session.issuedAt,
        owner.organizationId.value,
        owner.userId.value,
        issuanceRoles(session),
      ]),
    )
    .digest('base64url');
}

function personalReadDenied(result: ReadResult<unknown> | WriteResult<unknown, string>): boolean {
  return (
    result.kind === 'FORBIDDEN' ||
    result.kind === 'NOT_FOUND' ||
    (result.kind === 'UNAVAILABLE' && result.status === 401)
  );
}

function issuancePurpose(session: WebSession): string {
  // Even a switch between two eligible roles must retire the previous review.
  return 'reward-personal-issuance-statement:' + JSON.stringify(issuanceRoles(session));
}

const issuanceRecheckSeconds = 60 * 60;
export const ISSUANCE_OUTCOME_LIMIT = 5;

export function isIssuanceVisible(
  filter: IssuanceNavigation['issuance'],
  compensationPoints: number,
): boolean {
  return filter !== 'retained' || compensationPoints === 0;
}

// An offset may leave the retained list but still appear in the change summary.
// Keep its posting proof for the receipt. Only visible rows get a batch page ID.
const issuanceSelection = z.strictObject({
  pageId: z.uuid().nullable(),
  posting: issuanceDigest,
  compensated: z.boolean(),
  cappedOnly: z.boolean(),
});
type IssuanceSelection = z.infer<typeof issuanceSelection>;

// Each rendered policy has its own form. A new proof for a posting or receipt
// must stay on that form and must not extend the original handoff's lifetime.
const issuanceHandoff = z.strictObject({
  submission: issuanceDigest,
  startedAt: z.number().int().positive(),
});

function issuancePosting(issuanceId: string, originalPoints: string): string {
  return issuanceHash(JSON.stringify([issuanceId, originalPoints]));
}

function compensationProof(issuanceId: string, points: IssuanceBreakdown): string {
  // The validated grant and posting determine the cap, offset and remainder.
  return issuanceHash(JSON.stringify([issuanceId, points.grantPoints, points.originalPoints]));
}

function issuanceRecheckRef(
  session: WebSession,
  actor: string,
  issuanceId: string,
  evidence?: IssuanceSelection | ListedIssuanceOutcome | z.infer<typeof compensationReceipt>,
  previous?: Pick<IssuanceTarget, 'reviewPage' | 'compensation' | 'receipt' | 'handoff'>,
): string {
  // Keep the target and comparison digests sealed. Never cache points in the reference.
  const selection = evidence && 'pageId' in evidence ? evidence : undefined;
  const compensation =
    evidence && 'status' in evidence && evidence.status === 'COMPENSATED'
      ? compensationProof(issuanceId, evidence)
      : undefined;
  // Reading the same offset again must not unbind a receipt already checked for it.
  const receipt =
    evidence && 'receiptRef' in evidence
      ? issuanceHash(evidence.receiptRef)
      : compensation && compensation === previous?.compensation
        ? previous.receipt
        : undefined;
  const reviewPage = previous?.reviewPage;
  // Both retained and compensated statements must match the original posting.
  // A pre-award revocation has no posting. Only a compensation proves receipt eligibility.
  let reviewPosting: string | null | undefined;
  if (evidence && 'status' in evidence) {
    if (evidence.status === 'REVOKED_BEFORE_AWARD') reviewPosting = null;
    else reviewPosting = issuancePosting(issuanceId, evidence.originalPoints);
  }
  const sealed = seal(
    {
      actor,
      issuedAt: session.issuedAt,
      issuanceId,
      handoff: previous?.handoff,
      selection,
      compensation,
      receipt,
      reviewPage,
      reviewPosting,
    },
    webServerEnv().WEB_SESSION_SECRET,
  );
  return signPayload(
    session,
    issuancePurpose(session),
    { sealed },
    issuanceRecheckSeconds,
    previous?.handoff?.startedAt,
  );
}

type IssuanceTarget = {
  issuanceId: string;
  handoff?: z.infer<typeof issuanceHandoff> | undefined;
  selection?: IssuanceSelection | undefined;
  compensation?: string | undefined;
  receipt?: string | undefined;
  reviewPage?: string | undefined;
  reviewPosting?: string | null | undefined;
};

function openIssuanceTarget(
  session: WebSession,
  actor: string,
  reference: unknown,
  handoffSubmission?: string,
): IssuanceTarget | null {
  const link = verifyPayload(session, issuancePurpose(session), reference, comparisonReference);
  const target =
    link &&
    open(
      link.sealed,
      webServerEnv().WEB_SESSION_SECRET,
      z.strictObject({
        actor: z.literal(actor),
        issuedAt: z.literal(session.issuedAt),
        issuanceId: issuanceReference,
        handoff: issuanceHandoff.optional(),
        selection: issuanceSelection.optional(),
        compensation: issuanceDigest.optional(),
        receipt: issuanceDigest.optional(),
        reviewPage: z.uuid().optional(),
        reviewPosting: issuanceDigest.nullish(),
      }),
    );
  const binding = handoffSubmission === undefined ? undefined : issuanceHash(handoffSubmission);
  return target && target.handoff?.submission === binding ? target : null;
}

type BatchSelection = Omit<IssuanceSelection, 'posting'> & { posting: string | null };

function reviewedIssuances(
  session: WebSession,
  references: readonly unknown[],
  read: 'statements' | 'outcomes',
):
  | { issuanceIds: string[]; selections: BatchSelection[]; fromReview: boolean }
  | { kind: 'forbidden' | 'invalid' } {
  const actor = issuanceOwner(session)?.userId.value;
  if (!actor) return { kind: 'forbidden' };
  if (!references.length || references.length > ISSUANCE_OUTCOME_LIMIT) return { kind: 'invalid' };
  const issuanceIds: string[] = [];
  const selections: BatchSelection[] = [];
  const receipts = new Set<string>();
  let fromReview = false;
  for (const reference of references) {
    const target = openIssuanceTarget(session, actor, reference);
    if (!target || issuanceIds.includes(target.issuanceId)) return { kind: 'invalid' };
    if (!selections.length) fromReview = !!target.reviewPage;
    if (fromReview !== !!target.reviewPage) return { kind: 'invalid' };
    let selection: BatchSelection | undefined = target.selection;
    if (target.reviewPage) {
      if (read !== 'statements' || target.reviewPosting === undefined) return { kind: 'invalid' };
      if (target.receipt) {
        if (receipts.has(target.receipt)) return { kind: 'invalid' };
        receipts.add(target.receipt);
      }
      selection = {
        pageId: target.reviewPage,
        posting: target.reviewPosting,
        compensated: !!target.compensation,
        cappedOnly: false,
      };
    }
    if (!selection?.pageId || (selections[0] && selections[0].pageId !== selection.pageId))
      return { kind: 'invalid' };
    issuanceIds.push(target.issuanceId);
    selections.push(selection);
  }
  return { issuanceIds, selections, fromReview };
}

export type IssuanceStatementResult =
  | { kind: 'statement'; statement: z.infer<typeof issuanceStatement> }
  | { kind: 'forbidden' | 'statementMissing' | 'statementUnavailable' };

export async function readIssuanceStatement(
  session: WebSession,
  reference: unknown,
  handoffSubmission?: string,
): Promise<IssuanceStatementResult> {
  const actor = issuanceOwner(session)?.userId.value;
  if (!actor) return { kind: 'forbidden' };
  const target = openIssuanceTarget(session, actor, reference, handoffSubmission);
  if (!target?.reviewPosting || target.reviewPage || target.selection) return { kind: 'forbidden' };
  const { issuanceId, reviewPosting, compensation } = target;
  // Keep the identifier in the private POST body. An offset may have occurred
  // since the detail read, but a confirmed offset cannot disappear.
  const result = await writeThroughGateway(session, {
    path: issuancePath + '/statement',
    method: 'POST',
    idempotency: 'NONE',
    body: { issuanceId },
    mapping: { paths: {}, fallback: 'دریافت صورت‌حساب صدور ممکن نشد.' },
    schema: z.strictObject({
      source: z.literal('FIXTURE'),
      statement: issuanceStatement
        .nullable()
        .refine(
          (statement) =>
            !statement ||
            (issuancePosting(issuanceId, statement.originalPoints) === reviewPosting &&
              (!compensation || statement.compensationPoints !== '0')),
        ),
    }),
  });
  if (personalReadDenied(result)) return { kind: 'forbidden' };
  if (result.kind !== 'CREATED') return { kind: 'statementUnavailable' };
  const { statement } = result.data;
  return statement ? { kind: 'statement', statement } : { kind: 'statementMissing' };
}

type StatementEvidence =
  z.infer<typeof issuanceStatement> | z.infer<typeof preAwardRevocation> | null;

export type IssuanceStatementsResult =
  | { kind: 'statements'; statements: StatementEvidence[] }
  | { kind: 'forbidden' | 'invalid' | 'unavailable' };

export async function refreshIssuanceStatements(
  session: WebSession,
  references: readonly unknown[],
): Promise<IssuanceStatementsResult> {
  const reviewed = reviewedIssuances(session, references, 'statements');
  if ('kind' in reviewed) return reviewed;
  const { issuanceIds, selections } = reviewed;
  // This POST is a private read. A null slot discloses no posting or reason.
  const result = await writeThroughGateway(session, {
    path: issuancePath + '/statements',
    method: 'POST',
    idempotency: 'NONE',
    body: { issuanceIds },
    mapping: { paths: {}, fallback: 'دریافت صورت‌حساب صدور ممکن نشد.' },
    schema: z.strictObject({
      source: z.literal('FIXTURE'),
      items: z
        .array(
          z.strictObject({
            issuanceId: issuanceReference,
            statement: issuanceStatement.nullable(),
          }),
        )
        .length(issuanceIds.length)
        .refine((items) =>
          items.every(({ issuanceId, statement }, index) => {
            const expected = selections[index];
            if (!expected || issuanceId !== issuanceIds[index]) return false;
            return (
              !statement ||
              (issuancePosting(issuanceId, statement.originalPoints) === expected.posting &&
                (!expected.compensated || statement.compensationPoints !== '0'))
            );
          }),
        ),
    }),
  });
  if (personalReadDenied(result)) return { kind: 'forbidden' };
  if (result.kind !== 'CREATED') return { kind: 'unavailable' };
  const statements: StatementEvidence[] = result.data.items.map(({ statement }) => statement);
  // A missing statement alone cannot distinguish an absent record from a
  // pre-award revocation. Ask the owner only about those slots, in one read.
  const missing = statements.flatMap((statement, index) =>
    reviewed.fromReview && !statement ? [index] : [],
  );
  if (missing.length) {
    const evidence = await readIssuanceOutcomes(
      session,
      missing.map((index) => issuanceIds[index]!),
      missing.map((index) => selections[index]!),
    );
    if (evidence.kind !== 'batch') return evidence;
    for (const [index, outcome] of evidence.outcomes.entries()) {
      if (outcome && outcome.status !== 'REVOKED_BEFORE_AWARD') return { kind: 'unavailable' };
      statements[missing[index]!] = outcome;
    }
  }
  return { kind: 'statements', statements };
}

export type IssuanceOutcomesResult =
  | { kind: 'batch'; outcomes: z.infer<typeof issuanceOutcome>['outcome'][] }
  | { kind: 'forbidden' | 'invalid' | 'unavailable' };

export async function refreshIssuanceOutcomes(
  session: WebSession,
  references: readonly unknown[],
): Promise<IssuanceOutcomesResult> {
  const reviewed = reviewedIssuances(session, references, 'outcomes');
  if ('kind' in reviewed) return reviewed;
  return readIssuanceOutcomes(session, reviewed.issuanceIds, reviewed.selections);
}

async function readIssuanceOutcomes(
  session: WebSession,
  issuanceIds: string[],
  selections: BatchSelection[],
): Promise<IssuanceOutcomesResult> {
  // This owner read is ordered. Validate the entire reply before stripping
  // its identifiers. A posted award can be compensated, never un-compensated.
  const result = await writeThroughGateway(session, {
    path: issuancePath + '/outcomes',
    method: 'POST',
    idempotency: 'NONE',
    body: { issuanceIds },
    mapping: { paths: {}, fallback: 'دریافت امتیاز صدور ممکن نشد.' },
    schema: z.strictObject({
      source: z.literal('FIXTURE'),
      items: z
        .array(
          z.strictObject({
            issuanceId: issuanceReference,
            outcome: issuanceOutcome.shape.outcome,
          }),
        )
        .length(issuanceIds.length)
        .refine((items) =>
          items.every(({ issuanceId, outcome }, index) => {
            const expected = selections[index];
            if (!expected || issuanceId !== issuanceIds[index]) return false;
            if (!outcome || outcome.status === 'REVOKED_BEFORE_AWARD') return true;
            return (
              issuancePosting(issuanceId, outcome.originalPoints) === expected.posting &&
              (!expected.compensated || outcome.status === 'COMPENSATED') &&
              (!expected.cappedOnly || outcome.capReductionPoints !== '0')
            );
          }),
        ),
    }),
  });
  if (personalReadDenied(result)) return { kind: 'forbidden' };
  if (result.kind !== 'CREATED') return { kind: 'unavailable' };
  return { kind: 'batch', outcomes: result.data.items.map(({ outcome }) => outcome) };
}

// Keep each GET's schema and sealed cursor purpose bound to its own route.
const issuanceLists = {
  outcomes: { path: 'outcomes', schema: issuanceOutcomes },
  all: { path: 'revoked-outcomes', schema: revokedOutcomes },
  preAward: { path: 'revocations', schema: issuanceRevocations },
} as const;
type IssuanceList = (typeof issuanceLists)[keyof typeof issuanceLists];
type RevocationReadFailure = { kind: 'forbidden' | 'stale' | 'unavailable' | 'malformed' };
export type IssuanceRevocationsResult =
  | {
      kind: 'found';
      revocations: { recheckRef: string; outcome?: ListedIssuanceOutcome }[];
      nextPage?: string;
    }
  | RevocationReadFailure;

const revocationPosition = z.strictObject({
  cursor: issuanceReference,
  prefix: issuancePosition.pick({ offset: true, seen: true }).optional(),
});

async function readIssuanceList(
  session: WebSession,
  list: IssuanceList,
  cursor: string | undefined,
  seen: Set<string>,
  limit = issuanceLimit,
): Promise<
  | {
      kind: 'found';
      items: z.infer<typeof issuanceOutcomes>['items'];
      nextCursor: string | undefined;
    }
  | RevocationReadFailure
> {
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor) query.set('cursor', cursor);
  const result = await readFromGateway(
    session,
    issuancePath + '/' + list.path + '?' + query.toString(),
    list.schema,
  );
  if (personalReadDenied(result)) return { kind: 'forbidden' };
  if (result.kind === 'UNAVAILABLE' && result.status === 400 && cursor) return { kind: 'stale' };
  if (result.kind === 'MALFORMED') return { kind: 'malformed' };
  if (result.kind !== 'OK') return { kind: 'unavailable' };
  const { nextCursor } = result.data;
  const items =
    'items' in result.data
      ? result.data.items
      : result.data.revocations.map(({ issuanceId, ...outcome }) => ({ issuanceId, outcome }));
  if (items.length > limit || (cursor && !items.length)) return { kind: 'malformed' };
  if (nextCursor && (items.length !== limit || nextCursor !== items.at(-1)?.issuanceId))
    return { kind: 'malformed' };
  for (const { issuanceId } of items) {
    if (issuanceId === cursor || seen.has(issuanceId)) return { kind: 'malformed' };
    seen.add(issuanceId);
  }
  return { kind: 'found', items, nextCursor };
}

export async function fetchMyIssuanceRevocations(
  session: WebSession,
  scope: unknown,
  page?: unknown,
  view?: unknown,
): Promise<IssuanceRevocationsResult> {
  const owner = issuanceOwner(session);
  // Even the first read must still belong to the actor and login that opened this view.
  if (!owner || scope !== issuanceScope(session, owner)) return { kind: 'forbidden' };
  if (view !== undefined && view !== 'all' && view !== 'outcomes') return { kind: 'forbidden' };
  const list = issuanceLists[view ?? 'preAward'];
  const withOutcomes = view !== undefined;
  const purpose = 'reward-personal-issuance-' + list.path + '-' + scope;
  const secret = webServerEnv().WEB_SESSION_SECRET;
  const seen = new Set<string>();
  let cursor: string | undefined;
  if (page !== undefined) {
    const link = verifyPayload(session, purpose, page, comparisonReference);
    const position = link && open(link.sealed, secret, revocationPosition);
    if (!position || !!position.prefix !== withOutcomes) return { kind: 'stale' };
    const { prefix } = position;
    if (prefix && Array.isArray(prefix.seen)) {
      for (const id of prefix.seen) seen.add(id);
    } else if (prefix) {
      // Reconstruct long prefixes at the owner instead of growing the sealed page token.
      while (seen.size < prefix.offset) {
        const limit = Math.min(issuanceReadLimit, prefix.offset - seen.size);
        const prior = await readIssuanceList(session, list, cursor, seen, limit);
        if (prior.kind !== 'found') return prior;
        cursor = prior.nextCursor;
        if (!cursor) return { kind: 'stale' };
      }
      if (cursor !== position.cursor || issuanceFingerprint([...seen]) !== prefix.seen)
        return { kind: 'stale' };
    }
    cursor = position.cursor;
  }

  const result = await readIssuanceList(session, list, cursor, seen);
  if (result.kind !== 'found') return result;
  const { items, nextCursor } = result;
  const review = withOutcomes ? { reviewPage: randomUUID() } : undefined;
  return {
    kind: 'found',
    revocations: items.map(({ issuanceId, outcome }) => ({
      recheckRef: issuanceRecheckRef(session, owner.userId.value, issuanceId, outcome, review),
      ...(withOutcomes && { outcome }),
    })),
    ...(nextCursor && {
      nextPage: signPayload(
        session,
        purpose,
        {
          sealed: seal(
            {
              cursor: nextCursor,
              ...(withOutcomes && {
                prefix: { offset: seen.size, seen: issuanceProof([...seen]) },
              }),
            },
            secret,
          ),
        },
        issuanceRecheckSeconds,
      ),
    }),
  };
}

export type IssuanceLookupResult =
  | { kind: 'found'; points: IssuanceBreakdown; recheckRef: string }
  | { kind: 'revokedBeforeAward'; recheckRef: string }
  | { kind: 'unavailable'; retryHref: string }
  | { kind: 'invalid' | 'missing' | 'forbidden' };

export async function lookupIssuance(
  session: WebSession,
  request: { reference: unknown } | { recheckRef: unknown; handoffSubmission?: string },
): Promise<IssuanceLookupResult> {
  const actor = issuanceOwner(session)?.userId.value;
  if (!actor) return { kind: 'forbidden' };
  let issuanceId: string;
  let previous: IssuanceTarget | undefined;
  if ('recheckRef' in request) {
    const target = openIssuanceTarget(
      session,
      actor,
      request.recheckRef,
      request.handoffSubmission,
    );
    if (!target) return { kind: 'forbidden' };
    issuanceId = target.issuanceId;
    previous = target;
  } else {
    const parsed = issuanceReference.safeParse(request.reference);
    if (!parsed.success) return { kind: 'invalid' };
    issuanceId = parsed.data;
  }
  // Read-only POST keeps the reference out of URLs. Both owner keys come from the session.
  const result = await writeThroughGateway(session, {
    path: issuancePath + '/outcome',
    method: 'POST',
    idempotency: 'NONE',
    body: { issuanceId },
    mapping: { paths: {}, fallback: 'دریافت امتیاز صدور ممکن نشد.' },
    schema: issuanceOutcome,
  });
  if (personalReadDenied(result)) return { kind: 'forbidden' };
  if (result.kind !== 'CREATED') {
    // The policy form retries in place. Never issue an unbound navigation token.
    if (previous?.handoff) return { kind: 'unavailable', retryHref: '' };
    // Reseal on each outage so another click navigates even from a failed retry.
    return {
      kind: 'unavailable',
      retryHref: pageHref(session, '/rewards#issuance', {
        issuanceRef: issuanceRecheckRef(session, actor, issuanceId),
      }),
    };
  }
  const { outcome } = result.data;
  if (outcome === null) return { kind: 'missing' };
  const recheckRef = issuanceRecheckRef(session, actor, issuanceId, outcome, previous);
  return outcome.status === 'REVOKED_BEFORE_AWARD'
    ? { kind: 'revokedBeforeAward', recheckRef }
    : { kind: 'found', points: outcome, recheckRef };
}

type ConfirmedReceipt = {
  kind: 'receiptConfirmed';
  points: z.infer<typeof compensatedIssuance>;
  receiptRef: string;
  recheckRef: string;
};
type ReviewedReceipt = ConfirmedReceipt | { kind: 'receiptMissing' };
export type IssuanceReceiptResult = ReviewedReceipt | { kind: 'receiptUnavailable' | 'forbidden' };

function confirmIssuanceReceipt(
  session: WebSession,
  actor: string,
  target: IssuanceTarget,
  receipt: z.infer<typeof compensationReceipt>,
): ConfirmedReceipt | null {
  const { issuanceId, selection, compensation } = target;
  const { receiptRef, ...points } = receipt;
  // A repeat read must identify the same offset, even when the totals match.
  if (target.receipt && issuanceHash(receiptRef) !== target.receipt) return null;
  // History proves the posted amount only. Detail reads also prove the pre-cap grant.
  if (
    selection
      ? issuancePosting(issuanceId, points.originalPoints) !== selection.posting ||
        (selection.cappedOnly && points.capReductionPoints === '0')
      : compensationProof(issuanceId, points) !== compensation
  )
    return null;
  return {
    kind: 'receiptConfirmed',
    points,
    receiptRef,
    recheckRef: issuanceRecheckRef(session, actor, issuanceId, receipt, target),
  };
}

export async function readIssuanceReceipt(
  session: WebSession,
  reference: unknown,
  handoffSubmission?: string,
): Promise<IssuanceReceiptResult> {
  const actor = issuanceOwner(session)?.userId.value;
  if (!actor) return { kind: 'forbidden' };
  const target = openIssuanceTarget(session, actor, reference, handoffSubmission);
  if (!target || (!target.selection?.compensated && !target.compensation))
    return { kind: 'forbidden' };
  const result = await writeThroughGateway(session, {
    path: issuancePath + '/compensation-receipt',
    method: 'POST',
    idempotency: 'NONE',
    body: { issuanceId: target.issuanceId },
    mapping: { paths: {}, fallback: 'دریافت رسید کسر امتیاز ممکن نشد.' },
    schema: issuanceReceipt,
  });
  if (personalReadDenied(result)) return { kind: 'forbidden' };
  if (result.kind !== 'CREATED') return { kind: 'receiptUnavailable' };
  if (result.data.receipt === null) return { kind: 'receiptMissing' };
  return (
    confirmIssuanceReceipt(session, actor, target, result.data.receipt) ?? {
      kind: 'receiptUnavailable',
    }
  );
}

export type IssuanceReceiptsResult =
  | { kind: 'batch'; receipts: ReviewedReceipt[] }
  | { kind: 'forbidden' | 'invalid' | 'unavailable' };

export async function readIssuanceReceipts(
  session: WebSession,
  references: readonly unknown[],
): Promise<IssuanceReceiptsResult> {
  const actor = issuanceOwner(session)?.userId.value;
  if (!actor) return { kind: 'forbidden' };
  if (!references.length || references.length > ISSUANCE_OUTCOME_LIMIT) return { kind: 'invalid' };
  const targets: IssuanceTarget[] = [];
  for (const reference of references) {
    const target = openIssuanceTarget(session, actor, reference);
    if (
      !target?.reviewPage ||
      !target.compensation ||
      (targets[0] && targets[0].reviewPage !== target.reviewPage) ||
      targets.some(({ issuanceId }) => issuanceId === target.issuanceId)
    )
      return { kind: 'invalid' };
    targets.push(target);
  }
  const result = await writeThroughGateway(session, {
    path: issuancePath + '/compensation-receipts',
    method: 'POST',
    idempotency: 'NONE',
    body: { issuanceIds: targets.map(({ issuanceId }) => issuanceId) },
    mapping: { paths: {}, fallback: 'دریافت رسیدهای کسر امتیاز ممکن نشد.' },
    schema: z.strictObject({
      source: z.literal('FIXTURE'),
      items: z
        .array(
          z.strictObject({ issuanceId: issuanceReference, receipt: issuanceReceipt.shape.receipt }),
        )
        .length(targets.length),
    }),
  });
  if (personalReadDenied(result)) return { kind: 'forbidden' };
  if (result.kind !== 'CREATED') return { kind: 'unavailable' };

  // A null slot is an absent receipt. Any mismatch invalidates the entire ordered reply.
  const seen = new Set<string>();
  const receipts: ReviewedReceipt[] = [];
  for (const [index, { issuanceId, receipt }] of result.data.items.entries()) {
    const target = targets[index];
    if (!target || target.issuanceId !== issuanceId) return { kind: 'unavailable' };
    // Missing evidence on retry cannot release a pinned receipt to a different issuance.
    const identity = receipt ? issuanceHash(receipt.receiptRef) : target.receipt;
    if (identity) {
      if (seen.has(identity)) return { kind: 'unavailable' };
      seen.add(identity);
    }
    if (receipt === null) {
      receipts.push({ kind: 'receiptMissing' });
      continue;
    }
    const confirmed = confirmIssuanceReceipt(session, actor, target, receipt);
    if (!confirmed) return { kind: 'unavailable' };
    receipts.push(confirmed);
  }
  return { kind: 'batch', receipts };
}

function isIssuanceFilter(value: PageParams['issuance']): value is keyof typeof issuanceQueries {
  return typeof value === 'string' && Object.hasOwn(issuanceQueries, value);
}

export async function fetchMyIssuance(
  session: WebSession,
  page?: string | string[],
  selection?: PageParams['issuance'],
): Promise<IssuanceRead | null> {
  const owner = issuanceOwner(session);
  if (!owner) return null;
  const actor = owner.userId.value;
  const secret = webServerEnv().WEB_SESSION_SECRET;
  const filter = isIssuanceFilter(selection) ? selection : undefined;
  const query: IssuanceQuery | undefined = filter && issuanceQueries[filter];
  const purpose = issuancePagePurpose + '-' + (filter ?? 'all');
  let prior: IssuancePrefix | undefined;
  let throughPage: string | undefined;
  if (page !== undefined) {
    const link = verifyPayload(session, purpose, page, comparisonReference);
    const binding = { actor: z.literal(actor), issuedAt: z.literal(session.issuedAt) };
    const position =
      link &&
      open(
        link.sealed,
        secret,
        z.union([issuancePosition.extend(binding), issuanceReturn.extend(binding)]),
      );
    if (!position) return { kind: 'STALE' };
    const prefix = await priorIssuances(session, position, query);
    if (prefix.kind !== 'OK') return prefix;
    prior = prefix.data;
    if ('throughPage' in position) throughPage = position.throughPage;
  }
  const previous = prior?.previous;
  // A return link always has a successor. Bind a refresh of the last page
  // separately so neither a truncated history nor an appended page can pass.
  const pageFingerprint = (data: IssuanceResponse, next: IssuancePosition | null): string =>
    next
      ? issuanceFingerprint(next.seen)
      : issuanceHash(
          JSON.stringify({
            last: [...(prior?.ids ?? []), ...data.history.map((row) => row.issuanceId)],
          }),
        );
  // Keep the gateway correlation ID on any reconciliation failure. This
  // schema and its continuation are local to this one response.
  let continuation: IssuancePosition | null = null;
  const full = issuanceHistory
    .refine((data) => {
      const next = reconcileIssuance(data, query, prior);
      if (next === false) return false;
      if (throughPage && pageFingerprint(data, next) !== throughPage) return false;
      continuation = next;
      return true;
    })
    .transform((data) => ({ ...data, next: continuation }));
  const result = await readIssuancePage(
    session,
    issuanceLimit,
    previous?.cursor,
    query,
    // Older responses cannot establish retained or capped membership.
    previous || query?.cappedOnly || query?.status === 'retainedOnly'
      ? full
      : z.union([full, originalOnlyIssuance]),
  );
  if (result.kind !== 'OK') return result;
  if (!('next' in result.data)) {
    return {
      kind: 'ORIGINAL_ONLY',
      history: result.data.history.map(({ originalPoints }) => ({ originalPoints })),
    };
  }
  const { next, summary } = result.data;
  // An inline continuation normally needs one read. If totals grew, verify
  // the leading awards and the entire signed prefix before disclosing the page.
  if (previous && !prior?.verified && !sameIssuanceSummary(previous.summary, summary)) {
    const checked = await priorIssuances(session, previous, query, result.data);
    if (checked.kind !== 'OK') return checked;
  }
  const pageRef = (position: IssuancePage): string =>
    signPayload(
      session,
      purpose,
      {
        sealed: seal({ ...position, actor, issuedAt: session.issuedAt }, secret),
      },
      issuanceRecheckSeconds,
    );
  // On page two the existing first-page link already goes back one page.
  const previousPage =
    previous && previous.offset > issuanceLimit
      ? pageRef({
          offset: previous.offset - issuanceLimit,
          throughPage: issuanceFingerprint(previous.seen),
          originalPoints: previous.summary.originalPoints,
        })
      : undefined;
  // Only a forward cursor pins old totals. Once a page has been verified,
  // an explicit refresh can pin its ordered awards instead, even on retry.
  const refreshPage =
    previous && !throughPage
      ? pageRef({
          offset: previous.offset,
          throughPage: pageFingerprint(result.data, next),
          originalPoints: previous.summary.originalPoints,
        })
      : undefined;
  // Stable within this login as seals rotate. Rechecks still require the sealed reference.
  const scope = issuanceScope(session, owner);
  const pageId = randomUUID();
  const history = result.data.history.map(
    ({ issuanceId, originalPoints, compensationPoints, remainingPoints }) => ({
      originalPoints,
      compensationPoints,
      remainingPoints,
      matchKey: createHmac('sha256', secret)
        .update(JSON.stringify(['rasta-web/issuance-match/v1', scope, issuanceId]))
        .digest('base64url'),
      recheckRef: issuanceRecheckRef(session, actor, issuanceId, {
        pageId: isIssuanceVisible(filter, compensationPoints) ? pageId : null,
        posting: issuancePosting(issuanceId, String(originalPoints)),
        compensated: compensationPoints < 0,
        cappedOnly: !!query?.cappedOnly,
      }),
    }),
  );
  return {
    kind: 'OK',
    data: {
      summary,
      history,
      ...(previous && { offset: previous.offset }),
      ...(previousPage && { previousPage }),
      ...(refreshPage && { refreshPage }),
      ...(next && { nextPage: pageRef(next) }),
    },
  };
}

export type IssuanceNavigation = {
  context: string;
  issuance: keyof typeof issuanceQueries | undefined;
  issuancePage: string | undefined;
  cappedOnly: boolean;
};

export function issuanceNavigation(
  session: WebSession,
  result: IssuanceRead | null,
  params: PageParams,
): IssuanceNavigation {
  const filter = isIssuanceFilter(params.issuance) ? params.issuance : undefined;
  const query: IssuanceQuery | undefined = filter && issuanceQueries[filter];
  // Invalid page credentials yield STALE before any owner read. Even a malformed
  // owner response needs the page position to offer a restart on page one.
  // Only the latest statement response may supply the separate issuance reference.
  return {
    context: pageContext(session),
    issuance: filter,
    cappedOnly: !!query?.cappedOnly,
    issuancePage:
      result && result.kind !== 'STALE' && typeof params.issuancePage === 'string'
        ? params.issuancePage
        : undefined,
  };
}

// Keep the comparison in this browser view only. Losing access unmounts it, even
// if the same person later recovers access. Token rotation within a login is fine.
export function issuanceRefresh(
  session: WebSession,
  result: IssuanceRead,
): { scope: string; readId: string; summary: IssuanceHistory['summary'] | null } | null {
  if (result.kind === 'STALE') return null;
  const owner = issuanceOwner(session);
  if (!owner || (result.kind !== 'ORIGINAL_ONLY' && personalReadDenied(result))) return null;

  // Original postings can host an independent lookup but never establish a comparison baseline.
  // An unchanged response is still a new read. No totals go into the key or URL.
  return {
    scope: issuanceScope(session, owner),
    readId: randomUUID(),
    summary: result.kind === 'OK' ? result.data.summary : null,
  };
}

export function readPurchaseEvaluation(
  session: WebSession,
  token: unknown,
): z.infer<typeof evaluationNotice> | undefined {
  const owner = rewardOwner(session);
  if (!token || !owner) return undefined;
  const link = verifyPayload(session, evaluationPurpose, token, evaluationLink);
  if (!link) return undefined;
  return open(
    link.sealed,
    webServerEnv().WEB_SESSION_SECRET,
    z.strictObject({ actor: owner.userId, notice: evaluationNotice, padding: z.string() }),
  )?.notice;
}

type PurchaseMatch = { detail: string } | { evaluation: string };
type LookupResult = PurchaseMatch | { lookup: 'invalid' | 'missing' | 'unavailable' | 'stale' };

export type PurchaseOrder = Pick<
  Order,
  'id' | 'status' | 'buyerOrganizationId' | 'supplierOrganizationId'
>;
const orderPurchasePurpose = 'reward-completed-order';
const orderSupplierId = z.string().regex(/^\S+$/);
const temporaryPurchaseStatuses = new Set([408, 429, 500, 502, 503, 504]);

export function isTemporaryPurchaseFailure(status: number): boolean {
  return temporaryPurchaseStatuses.has(status);
}

function orderPurchaseActor(session: WebSession): string | null {
  if (!moduleEnabled('parts')) return null;
  return rewardOwner(session)?.userId.value ?? null;
}

/** The parts shortcut uses the same personal read as a manual search in rewards. */
export function orderPurchaseLookupEnabled(session: WebSession, orderId: string): boolean {
  return purchaseOrderId.safeParse(orderId).success && orderPurchaseActor(session) !== null;
}

export function isCompletedBuyerOrder(session: WebSession, order: PurchaseOrder): boolean {
  return (
    order.status === 'COMPLETED' &&
    order.buyerOrganizationId === sessionOrganization(session) &&
    orderSupplierId.safeParse(order.supplierOrganizationId).success &&
    order.supplierOrganizationId !== order.buyerOrganizationId
  );
}

export function orderPurchaseFields(
  session: WebSession,
  order: PurchaseOrder,
): { submissionId: string; orderProof: string } | null {
  const actor = orderPurchaseActor(session);
  if (
    !actor ||
    !purchaseOrderId.safeParse(order.id).success ||
    !isCompletedBuyerOrder(session, order)
  )
    return null;

  const submissionId = mintSubmissionId(session);
  // The signature binds the buyer session. Keep all identifiers inside the sealed proof.
  const sealed = seal(
    {
      actor,
      submissionId,
      orderId: order.id,
      supplierOrganizationId: order.supplierOrganizationId,
    },
    webServerEnv().WEB_SESSION_SECRET,
  );
  return {
    submissionId,
    orderProof: signPayload(session, orderPurchasePurpose, { sealed }, purchaseLinkSeconds),
  };
}

export function readOrderPurchaseFields(
  session: WebSession,
  submissionId: string,
  proof: unknown,
): { lookup: 'unavailable' | 'stale' } | { orderId: string; supplierOrganizationId: string } {
  const actor = orderPurchaseActor(session);
  if (!actor) return { lookup: 'unavailable' };
  const link = verifyPayload(session, orderPurchasePurpose, proof, comparisonReference);
  const bound =
    link &&
    open(
      link.sealed,
      webServerEnv().WEB_SESSION_SECRET,
      z.strictObject({
        actor: z.literal(actor),
        submissionId: z.literal(submissionId),
        orderId: purchaseOrderId,
        supplierOrganizationId: orderSupplierId,
      }),
    );
  if (!bound) return { lookup: 'stale' };
  return { orderId: bound.orderId, supplierOrganizationId: bound.supplierOrganizationId };
}

export async function lookupPurchase(session: WebSession, orderId: unknown): Promise<LookupResult> {
  const result = await lookupOrderPurchase(session, orderId);
  return 'kind' in result ? { lookup: 'unavailable' } : result;
}

export async function lookupOrderPurchase(
  session: WebSession,
  orderId: unknown,
): Promise<LookupResult | { kind: 'REWARD_UNAVAILABLE' }> {
  const parsed = purchaseOrderId.safeParse(orderId);
  if (!parsed.success) return { lookup: 'invalid' };
  const evidence = await requestPurchaseEvidence(session, { orderId: parsed.data });
  if (evidence.kind === 'temporary') return { kind: 'REWARD_UNAVAILABLE' };
  return purchaseLookupResult(session, evidence);
}

const statementTotals = z
  .strictObject({
    originalPoints: z.string().regex(/^[1-9][0-9]*$/, { abort: true }),
    compensationPoints: z.string().regex(/^(0|-[1-9][0-9]*)$/, { abort: true }),
    netPoints: z.string().regex(/^(0|[1-9][0-9]*)$/, { abort: true }),
  })
  .refine(({ originalPoints, compensationPoints, netPoints }) => {
    return BigInt(originalPoints) + BigInt(compensationPoints) === BigInt(netPoints);
  });

const purchaseEvidenceRef = z.string().regex(/^[a-f0-9]{64}$/);
const purchaseStatementLine = statementTotals.safeExtend({ lineRef: purchaseEvidenceRef });

const purchaseBreakdown = statementTotals
  .safeExtend({ lines: z.array(purchaseStatementLine).min(1) })
  .refine(({ lines }) => new Set(lines.map((line) => line.lineRef)).size === lines.length)
  .refine(({ lines, ...totals }) =>
    (['originalPoints', 'compensationPoints', 'netPoints'] as const).every(
      (field) =>
        lines.reduce((sum, line) => sum + BigInt(line[field]), 0n) === BigInt(totals[field]),
    ),
  );

const compensatedPurchase = {
  status: z.literal('COMPENSATED'),
  receiptRef: purchaseEvidenceRef,
  netPoints: z.literal('0'),
};
// Nonnegative line balances must each be zero when their validated sum is zero.
const purchaseReceipt = purchaseBreakdown.safeExtend(compensatedPurchase);
const purchaseOutcomePath = '/v1/rewards/me/purchase/outcome';
const awardedPurchase = statementTotals.safeExtend({
  eligible: z.literal(true),
  grantCount: positiveCount,
});
const confirmedOutcome = awardedPurchase.safeExtend(compensatedPurchase);
const purchaseOutcome = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('NO_ELIGIBLE_RULE'),
    eligible: z.literal(false),
    addedPoints: z.literal('0'),
  }),
  z.strictObject({
    status: z.literal('REVERSED_BEFORE_AWARD'),
    eligible: z.literal(true),
    addedPoints: z.literal('0'),
  }),
  awardedPurchase.safeExtend({ status: z.literal('POSTED'), compensationPoints: z.literal('0') }),
  awardedPurchase
    .safeExtend({ status: z.literal('COMPENSATED'), receiptRef: purchaseEvidenceRef.optional() })
    .refine((row) => row.compensationPoints !== '0'),
]);

function purchaseLineDigest(lines: z.infer<typeof purchaseStatementLine>[]): string {
  // Match by grant even when the response order changes or two awards are equal.
  const entries = lines.map(({ lineRef, originalPoints }) => [lineRef, originalPoints] as const);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

// Bind the points already displayed on the page without growing the signed
// handle with the number of grants awarded to each order.
function grantPointsDigest(points: number[] | string[]): string {
  return createHash('sha256').update(JSON.stringify(points)).digest('hex');
}

function matchesReviewedGrants(
  grants: number[],
  lines: z.infer<typeof purchaseStatementLine>[],
  filtered: boolean,
): boolean {
  // Filters may hide grants. Each visible grant still needs its own line,
  // even when several grants have the same value.
  if (!filtered && lines.length !== grants.length) return false;
  const remaining = new Map<string, number>();
  for (const { originalPoints } of lines) {
    remaining.set(originalPoints, (remaining.get(originalPoints) ?? 0) + 1);
  }
  return grants.every((points) => {
    const key = String(points);
    const count = remaining.get(key);
    if (!count) return false;
    remaining.set(key, count - 1);
    return true;
  });
}

const purchaseStatementReads = {
  statement: {
    path: '/v1/rewards/me/purchase/statement',
    schema: statementTotals.transform((totals) => ({ totals })),
  },
  breakdown: {
    path: '/v1/rewards/me/purchase/breakdown',
    schema: purchaseBreakdown.transform(({ lines, ...totals }) => ({ totals, lines })),
  },
} as const;

export type PurchaseStatementIntent = keyof typeof purchaseStatementReads;
export type PurchaseLookupIntent = PurchaseStatementIntent | 'outcome';
type StatementTotals = z.infer<typeof statementTotals>;
export type HistoryReadFailure = { kind: 'invalid' | 'missing' | 'forbidden' | 'unavailable' };
export type PurchaseStatementResult =
  | {
      kind: 'found';
      totals: StatementTotals;
      lines?: z.infer<typeof purchaseStatementLine>[];
      receiptHandle?: string;
    }
  | HistoryReadFailure;
type PurchaseReadFailure = { kind: 'forbidden' | 'invalid' | 'unavailable' };
type PurchaseOutcomeRow =
  | { kind: 'missing' }
  | { kind: 'unposted'; status: 'NO_ELIGIBLE_RULE' | 'REVERSED_BEFORE_AWARD' }
  | {
      kind: 'found';
      status: 'POSTED' | 'COMPENSATED';
      grantCount: number;
      totals: StatementTotals;
    };
type PurchaseOutcomeResult = PurchaseOutcomeRow | PurchaseReadFailure;
export type PurchaseLookupResult = PurchaseStatementResult | PurchaseOutcomeResult;
export type PurchaseReceiptResult =
  | { kind: 'confirmed'; receiptRef: string; recheckRef: string }
  | { kind: 'more'; recheckRef: string }
  | HistoryReadFailure;
export type PurchaseReceiptsResult =
  | { kind: 'batch'; receipts: (string | null)[]; recheckRef: string }
  | { kind: 'more'; recheckRef: string }
  | PurchaseReadFailure;

function personalPurchaseOwner(session: WebSession): ReturnType<typeof rewardOwner> {
  const owner = rewardOwner(session);
  if (!owner || !moduleEnabled('parts') || !tokenPerson(session.accessToken)?.platformUser)
    return null;
  return owner;
}

function purchaseStatementOwner(session: WebSession): ReturnType<typeof personalPurchaseOwner> {
  // Only a deployment with PurchasePostingSimulation registered may opt in.
  return process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE === 'true'
    ? personalPurchaseOwner(session)
    : null;
}

export function purchaseStatementsEnabled(session: WebSession): boolean {
  return purchaseStatementOwner(session) !== null;
}

export function purchaseReversalLookupEnabled(session: WebSession): boolean {
  return personalPurchaseOwner(session) !== null;
}

const refundLimit = 5;
const refundRow = z.strictObject({ ...evaluationLookup.shape, reversal: appliedReversal });
const refundBoundary = z.strictObject({
  cursor: outstandingCursorSchema,
  evaluatedAt: evaluationLookup.shape.evaluatedAt,
  refs: z.array(evaluationRef).length(refundLimit),
});
const refundTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('page'), after: refundBoundary.optional() }),
  refundRow.extend({ kind: z.literal('lookup') }),
]);
type RefundSummary = Omit<z.infer<typeof refundRow>, 'evaluationRef'>;
type RefundFailure = { kind: 'forbidden' | 'stale' | 'malformed' | 'unavailable' | 'changed' };
type EvaluationDetail = {
  kind: 'detail';
  evaluatedAt: string;
  outstandingRuleCount: number;
  outstandingPoints?: number;
};
export type UnpostedRefundResult =
  | { kind: 'page'; items: (RefundSummary & { lookupRef: string })[]; nextPage?: string }
  | (RefundSummary & EvaluationDetail)
  | RefundFailure;

// Keep grant IDs, evaluation pairs and cursors private. Bind even the first
// page to its original login, actor and history.
function refundLinks<T>(purpose: string, target: z.ZodType<T>) {
  return {
    issue(session: WebSession, actor: string, value: T): string {
      const sealed = seal(
        { actor, issuedAt: session.issuedAt, target: value },
        webServerEnv().WEB_SESSION_SECRET,
      );
      return signPayload(session, purpose, { sealed }, purchaseLinkSeconds);
    },
    read(session: WebSession, actor: z.ZodLiteral<string>, reference: string) {
      const link = verifyPayload(session, purpose, reference, comparisonReference);
      return (
        link &&
        open(
          link.sealed,
          webServerEnv().WEB_SESSION_SECRET,
          z.strictObject({ actor, issuedAt: z.literal(session.issuedAt), target }),
        )
      );
    },
  };
}

const unpostedLinks = refundLinks('reward-personal-unposted-refund', refundTarget);
const evaluationLinks = refundLinks(
  'reward-personal-evaluation-selection',
  z.strictObject({ batchId: z.uuid(), ...evaluationLookup.shape }),
);
const evaluationStatementLinks = refundLinks(
  'reward-personal-evaluation-statement',
  z.strictObject({
    source: purchaseEvidenceRef,
    grantId: grantCursor,
    orderId: purchaseOrderId,
    pointsDigest: purchaseEvidenceRef,
  }),
);
const purchaseDetailTarget = z.strictObject({
  batchId: z.uuid(),
  purchaseNumber: positiveCount,
  grantNumber: positiveCount,
  grantId: grantCursor,
  orderId: purchaseOrderId.optional(),
  points: grant.shape.points,
  grantedAt: utcInstant,
});
const purchaseDetailLinks = refundLinks('reward-personal-purchase-details', purchaseDetailTarget);
const grantStatementLinks = refundLinks(
  'reward-personal-grant-statement',
  z.strictObject({ source: purchaseEvidenceRef, snapshot: purchaseSnapshot }),
);
const reversalReference = z.string().regex(new RegExp('^SRV_' + ULID_REGEX.source.slice(1)));
const receiptByReversal = z.strictObject({ reversalId: reversalReference });
const receiptPosition = z.strictObject({
  cursor: purchaseOrderId,
  orderId: purchaseOrderId.optional(),
});
const receiptOrder = z.strictObject({
  orderId: purchaseOrderId,
  reversalId: reversalReference.optional(),
  lineDigest: purchaseEvidenceRef,
  receiptRef: purchaseEvidenceRef.optional(),
});
const postedReceiptSelection = z.strictObject({
  grantId: grantCursor,
  snapshot: purchaseSnapshot,
  grantedFrom: z.iso.date(),
  grantedThrough: z.iso.date(),
  after: grantCursor.optional(),
});
const purchaseReceiptLinks = refundLinks(
  'reward-personal-purchase-compensation-receipt',
  z.union([
    receiptOrder,
    postedReceiptSelection,
    receiptPosition.extend({
      reversalId: reversalReference,
      lineDigest: purchaseEvidenceRef,
      receiptRef: purchaseEvidenceRef,
    }),
  ]),
);

const reviewedOrders = z
  .array(
    z.strictObject({
      orderId: purchaseOrderId,
      pointsDigest: purchaseEvidenceRef,
      filtered: z.boolean(),
      confirmed: z
        .strictObject({
          receiptRef: purchaseEvidenceRef,
          lineDigest: purchaseEvidenceRef,
        })
        .optional(),
    }),
  )
  .min(1)
  .max(reviewBatchSize)
  .refine((rows) => new Set(rows.map(({ orderId }) => orderId)).size === rows.length);
const purchaseReceiptsLinks = refundLinks('reward-reviewed-purchase-receipts', reviewedOrders);

const evaluationItem = z.union([
  z.strictObject({ grantId: grantCursor, reversal: purchaseReversal.optional() }),
  z.strictObject({ grantId: z.null() }),
  evaluationNotice.safeExtend({ grantId: z.null() }),
]);

export type PurchaseEvaluationItem =
  | {
      kind: 'posted';
      reversal?: z.infer<typeof purchaseReversal>;
      statementHandle?: string;
      statementUnavailable?: true;
    }
  | { kind: 'missing' }
  | { kind: 'evaluated'; notice: z.infer<typeof evaluationNotice> };
export type PurchaseEvaluationsResult =
  | { kind: 'batch'; items: PurchaseEvaluationItem[] }
  | { kind: 'invalid' | 'forbidden' | 'unavailable' };

function purchaseSelectionDigest(reference: string): string {
  return createHash('sha256').update(reference).digest('hex');
}

// Check availability in one read. Keep the order, award and original selection
// private, and leave the mutable compensation for the explicit statement read.
async function evaluationStatements(
  session: WebSession,
  posted: Map<string, string>,
): Promise<{ kind: 'ready'; handles: Map<string, string> } | PurchaseReadFailure> {
  const handles = new Map<string, string>();
  const owner = purchaseStatementOwner(session);
  if (!owner || !posted.size) return { kind: 'ready', handles };
  const orders = new Map<string, { grantId: string; source: string; originalPoints: string }>();
  const result = await readPurchaseSources(session, owner, undefined, (grants) => {
    for (const { id, sourceReference: orderId } of grants) {
      const source = posted.get(id);
      if (!source) continue;
      if (orders.has(orderId)) return 'unavailable';
      const original = grants
        .filter((grant) => grant.sourceReference === orderId)
        .reduce((sum, grant) => sum + BigInt(grant.points), 0n);
      orders.set(orderId, { grantId: id, source, originalPoints: original.toString() });
    }
    return orders.size === posted.size ? 'resolved' : 'continue';
  });
  if (result.kind !== 'resolved') return result.kind === 'more' ? { kind: 'unavailable' } : result;
  const batch = await readPurchaseBatch(session, [...orders.keys()], statementBatchRead);
  if (batch.kind !== 'batch') return batch;
  for (const { orderId, statement } of batch.items) {
    if (!statement) continue;
    const target = orders.get(orderId);
    if (!target || target.originalPoints !== statement.originalPoints)
      return { kind: 'unavailable' };
    handles.set(
      target.grantId,
      evaluationStatementLinks.issue(session, owner.userId.value, {
        orderId,
        grantId: target.grantId,
        source: target.source,
        pointsDigest: grantPointsDigest([target.originalPoints]),
      }),
    );
  }
  return { kind: 'ready', handles };
}

export async function readEvaluationStatement(
  session: WebSession,
  evaluationHandle: string,
  statementHandle: string,
): Promise<PurchaseStatementResult> {
  const owner = purchaseStatementOwner(session);
  if (!owner) return { kind: 'forbidden' };
  // A later recheck must not extend the lifetime of the original selection.
  const selection = evaluationLinks.read(session, owner.userId, evaluationHandle);
  const link = evaluationStatementLinks.read(session, owner.userId, statementHandle);
  if (!selection || !link || link.target.source !== purchaseSelectionDigest(evaluationHandle))
    return { kind: 'invalid' };
  const { evaluatedAt, evaluationRef } = selection.target;
  const { grantId, orderId, pointsDigest } = link.target;
  const evidence = await readPurchaseEvidence(session, { evaluatedAt, evaluationRef });
  if (evidence.kind === 'forbidden' || evidence.kind === 'unavailable') return evidence;
  if (evidence.kind !== 'posted' || evidence.grantId !== grantId) return { kind: 'missing' };
  const statement = await lookupPurchaseStatement(session, orderId);
  if (
    statement.kind === 'found' &&
    grantPointsDigest([statement.totals.originalPoints]) !== pointsDigest
  )
    return { kind: 'unavailable' };
  return statement;
}

export async function lookupPurchaseEvaluations(
  session: WebSession,
  references: readonly unknown[],
): Promise<PurchaseEvaluationsResult> {
  const owner = personalPurchaseOwner(session);
  if (!owner) return { kind: 'forbidden' };
  if (!references.length || references.length > PURCHASE_EVALUATION_LIMIT)
    return { kind: 'invalid' };
  const evaluations: z.infer<typeof evaluationLookup>[] = [];
  const sources: string[] = [];
  let batchId: string | undefined;
  for (const reference of references) {
    if (typeof reference !== 'string') return { kind: 'invalid' };
    const link = evaluationLinks.read(session, owner.userId, reference);
    if (!link || (batchId && link.target.batchId !== batchId)) return { kind: 'invalid' };
    const { evaluatedAt, evaluationRef } = link.target;
    if (evaluations.some((row) => row.evaluationRef === evaluationRef)) return { kind: 'invalid' };
    batchId = link.target.batchId;
    sources.push(purchaseSelectionDigest(reference));
    evaluations.push({ evaluationRef, evaluatedAt });
  }

  // This read-only POST returns an ordered snapshot. A missing item occupies its
  // own position and must never be treated as a zero-point evaluation.
  const reply = await writeThroughGateway(session, {
    method: 'POST',
    path: '/v1/rewards/me/purchase/lookups?includeReservedPoints=true',
    idempotency: 'NONE',
    body: { evaluations },
    schema: z.strictObject({
      ...owner,
      items: z.array(evaluationItem).length(evaluations.length),
    }),
    mapping: { paths: {}, fallback: 'بررسی امتیاز خرید انجام نشد.' },
  });
  if (personalReadDenied(reply)) return { kind: 'forbidden' };
  if (reply.kind !== 'CREATED') return { kind: 'unavailable' };
  const posted = new Map<string, string>();
  for (const [index, { grantId }] of reply.data.items.entries()) {
    if (!grantId) continue;
    if (posted.has(grantId)) return { kind: 'unavailable' };
    posted.set(grantId, sources[index]!);
  }
  const statements = await evaluationStatements(session, posted);
  if (statements.kind === 'forbidden') return { kind: 'forbidden' };
  return {
    kind: 'batch',
    items: reply.data.items.map((item): PurchaseEvaluationItem => {
      if (item.grantId !== null) {
        const handle = statements.kind === 'ready' && statements.handles.get(item.grantId);
        return {
          kind: 'posted',
          ...(item.reversal && { reversal: item.reversal }),
          ...(handle && { statementHandle: handle }),
          ...(statements.kind !== 'ready' && { statementUnavailable: true }),
        };
      }
      if (!('evaluation' in item)) return { kind: 'missing' };
      const { evaluation, outstandingRuleCount, outstandingPoints, reversal } = item;
      return {
        kind: 'evaluated',
        notice: { evaluation, outstandingRuleCount, outstandingPoints, reversal },
      };
    }),
  };
}

async function readRefundEvaluation<
  T extends z.infer<typeof appliedReversal | typeof pendingReversal>,
>(
  session: WebSession,
  { evaluatedAt, evaluationRef }: z.infer<typeof evaluationLookup>,
  reversal: T,
): Promise<(EvaluationDetail & { reversal: T }) | RefundFailure> {
  const match = await readPurchaseEvidence(session, { evaluatedAt, evaluationRef });
  if (match.kind !== 'evaluated') {
    return { kind: match.kind === 'posted' || match.kind === 'missing' ? 'changed' : match.kind };
  }
  // The lookup exposes only applied reversals. Pending evidence must come
  // from a fresh pending page, and a newly applied reversal invalidates it.
  const applied = reversal.status === 'PENDING' ? undefined : reversal;
  const notice = match.notice;
  if (
    notice.evaluation !== 'EVALUATED' ||
    !notice.outstandingRuleCount ||
    notice.reversal?.status !== applied?.status ||
    notice.reversal?.hasPendingCase !== applied?.hasPendingCase
  )
    return { kind: 'changed' };
  return {
    kind: 'detail',
    evaluatedAt,
    reversal,
    outstandingRuleCount: notice.outstandingRuleCount,
    ...(notice.outstandingPoints !== undefined && {
      outstandingPoints: notice.outstandingPoints,
    }),
  };
}

export function startUnpostedRefunds(session: WebSession): string | undefined {
  const owner = personalPurchaseOwner(session);
  return owner ? unpostedLinks.issue(session, owner.userId.value, { kind: 'page' }) : undefined;
}

export async function readUnpostedRefund(
  session: WebSession,
  reference: string,
): Promise<UnpostedRefundResult> {
  const owner = personalPurchaseOwner(session);
  if (!owner) return { kind: 'forbidden' };
  const position = unpostedLinks.read(session, owner.userId, reference);
  if (!position) return { kind: 'stale' };
  const { target } = position;
  if (target.kind === 'lookup') return readRefundEvaluation(session, target, target.reversal);

  const { after } = target;
  const query = new URLSearchParams({ limit: String(refundLimit) });
  if (after) query.set('cursor', after.cursor);
  const result = await readFromGateway(
    session,
    '/v1/rewards/me/purchase/reversals/unposted?' + query.toString(),
    z
      .strictObject({
        ...owner,
        items: z
          .array(refundRow.extend({ grantId: z.null(), evaluation: z.literal('EVALUATED') }))
          .max(refundLimit),
        nextCursor: outstandingCursorSchema.optional(),
      })
      .refine(
        ({ items, nextCursor }) =>
          (!nextCursor || (items.length === refundLimit && nextCursor !== after?.cursor)) &&
          new Set(items.map((item) => item.evaluationRef)).size === items.length &&
          items.every(({ evaluatedAt, evaluationRef }, index) => {
            const previous = items[index - 1]?.evaluatedAt ?? after?.evaluatedAt;
            return (!previous || evaluatedAt <= previous) && !after?.refs.includes(evaluationRef);
          }),
      ),
  );
  if (personalReadDenied(result)) return { kind: 'forbidden' };
  if (result.kind === 'UNAVAILABLE' && result.status === 400 && after) return { kind: 'stale' };
  if (result.kind === 'MALFORMED') return { kind: 'malformed' };
  if (result.kind !== 'OK') return { kind: 'unavailable' };
  const { items, nextCursor } = result.data;
  const last = items.at(-1);
  return {
    kind: 'page',
    items: items.map(({ evaluatedAt, evaluationRef, reversal }) => ({
      evaluatedAt,
      reversal,
      lookupRef: unpostedLinks.issue(session, position.actor, {
        kind: 'lookup',
        evaluatedAt,
        evaluationRef,
        reversal,
      }),
    })),
    ...(last &&
      nextCursor && {
        nextPage: unpostedLinks.issue(session, position.actor, {
          kind: 'page',
          after: {
            cursor: nextCursor,
            evaluatedAt: last.evaluatedAt,
            refs: items.map((item) => item.evaluationRef),
          },
        }),
      }),
  };
}

const reversalLookupLimit = 5;
const reversalLinks = refundLinks(
  'reward-personal-reversal-selection',
  z.strictObject({ batchId: z.uuid(), reversalId: reversalReference }),
);
const reversalDetailTarget = z.strictObject({
  batchId: z.uuid(),
  reversalId: reversalReference,
  grantId: grantCursor,
  snapshot: purchaseSnapshot,
});
const reversalDetailLinks = refundLinks('reward-personal-reversal-details', reversalDetailTarget);
const reversalStatementPages = refundLinks(
  'reward-personal-reversal-statement-page',
  z.strictObject({ source: purchaseEvidenceRef, after: grantCursor }),
);
// Seal the entire ordered selection together. A detail or lookup retry handle can
// include unresolved cases and must never authorize a receipt lookup.
const reversalReceiptTarget = z.strictObject({
  reversalId: reversalReference,
  pointsDigest: purchaseEvidenceRef,
});
// Replace a resolved grant snapshot with its order, keeping five confirmed
// slots within the signed payload limit even on subsequent retries.
const reversalReceiptSelection = z.strictObject({
  targets: z
    .array(
      z.union([
        reversalReceiptTarget.extend({ grantId: grantCursor, snapshot: purchaseSnapshot }),
        reversalReceiptTarget.extend({
          orderId: purchaseOrderId,
          confirmed: reviewedOrders.element.shape.confirmed,
        }),
      ]),
    )
    .min(1)
    .max(reversalLookupLimit)
    .refine((rows) => new Set(rows.map(({ reversalId }) => reversalId)).size === rows.length),
  after: grantCursor.optional(),
});
const reversalReceiptLinks = refundLinks(
  'reward-personal-reversal-receipts',
  reversalReceiptSelection,
);

function validCompensation({
  points,
  compensationPoints,
}: {
  points: number;
  compensationPoints: number | null;
}): boolean {
  return compensationPoints === null || compensationPoints >= -points;
}

const reversalGrant = z
  .strictObject({
    grantId: grantCursor,
    points: z.int().positive().max(maxGrantPoints),
    compensationPoints: z.int().negative().nullable(),
  })
  .refine(validCompensation);

const postedRefundRow = z
  .strictObject({
    grantId: grantCursor,
    reversal: appliedReversal,
    grants: z.array(reversalGrant).nonempty(),
  })
  .refine(
    ({ grantId, grants }) =>
      grants[0]?.grantId === grantId &&
      new Set(grants.map((grant) => grant.grantId)).size === grants.length,
  );

export type PurchasePoints = Omit<StatementTotals, 'compensationPoints'> & {
  compensationPoints: string | null;
};
type ReversalOutcome =
  | { kind: 'missing' }
  | { kind: 'pending'; hasGrant: boolean }
  | { kind: 'unposted'; reversal: z.infer<typeof appliedReversal> }
  | {
      kind: 'found';
      detailRef: string;
      reversal: z.infer<typeof appliedReversal>;
      totals: PurchasePoints;
      lines: PurchasePoints[];
    };
type ReceiptSelection = { receiptHandle?: string };
export type PurchaseReversalResult = (ReversalOutcome & ReceiptSelection) | HistoryReadFailure;
export type PurchaseReversalsResult =
  | ({ kind: 'batch'; items: ReversalOutcome[]; references?: string[] } & ReceiptSelection)
  | { kind: 'unavailable'; references?: string[] }
  | { kind: 'invalid' | 'forbidden' };

function purchasePoints(original: bigint, offset: bigint): PurchasePoints {
  return {
    originalPoints: original.toString(),
    // Recorded offsets are strictly negative. Zero means no offset was reported.
    compensationPoints: offset === 0n ? null : offset.toString(),
    netPoints: (original + offset).toString(),
  };
}

function refundPoints(grants: z.infer<typeof reversalGrant>[]): {
  totals: PurchasePoints;
  lines: PurchasePoints[];
} {
  // Sibling reversals share this purchase's offsets. Count each verified grant once
  // and return a single snapshot without owner, grant or reversal references.
  let original = 0n;
  let offset = 0n;
  const lines = grants.map(({ points, compensationPoints }) => {
    const gross = BigInt(points);
    const deduction = BigInt(compensationPoints ?? 0);
    original += gross;
    offset += deduction;
    return purchasePoints(gross, deduction);
  });
  return {
    totals: purchasePoints(original, offset),
    lines,
  };
}

const postedLinks = refundLinks(
  'reward-personal-posted-refund',
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('page'),
      after: z
        .strictObject({
          cursor: outstandingCursorSchema,
          refs: z.array(grantCursor).length(refundLimit),
        })
        .optional(),
    }),
    z.strictObject({
      kind: z.literal('lookup'),
      grantId: grantCursor,
      reversal: appliedReversal,
      snapshot: purchaseSnapshot,
    }),
  ]),
);
const postedStatementLinks = refundLinks(
  'reward-personal-posted-statement',
  z.strictObject({ source: purchaseEvidenceRef, after: grantCursor.optional() }),
);

type PostedSummary = { reversal: z.infer<typeof appliedReversal> };
type GrantDetail = { kind: 'detail'; grants: { points: number; grantedAt: string }[] };
export type PostedRefundResult =
  | {
      kind: 'page';
      items: (PostedSummary & ReturnType<typeof refundPoints> & { lookupRef: string })[];
      nextPage?: string;
    }
  | (PostedSummary & GrantDetail & { receiptHandle?: string; statementHandle?: string })
  | RefundFailure;

// Detail confirms the original grants, not their offsets. Never carry cached
// deductions forward as if they were confirmed by the second read.
function grantSnapshot(grants: { grantId: string; points: number }[]): string {
  const keys = grants.map(({ grantId, points }) => grantId + ':' + points).sort();
  return createHash('sha256').update(JSON.stringify(keys)).digest('base64url');
}

async function readRefundGrants(
  session: WebSession,
  owner: NonNullable<ReturnType<typeof personalPurchaseOwner>>,
  target:
    | { grantId: string; reversal: z.infer<typeof appliedReversal>; snapshot: string }
    | { grantId: string; reversal: z.infer<typeof pendingReversal> },
): Promise<GrantDetail | RefundFailure> {
  const result = await readGrantPurchase(session, owner, { grantId: target.grantId });
  if (personalReadDenied(result)) return { kind: 'forbidden' };
  if (result.kind === 'UNAVAILABLE' && result.status === 400) return { kind: 'stale' };
  if (result.kind === 'MALFORMED') return { kind: 'malformed' };
  if (result.kind !== 'OK') return { kind: 'unavailable' };
  const { grants, reversal } = result.data;
  if (
    reversal?.status !== target.reversal.status ||
    reversal.hasPendingCase !== target.reversal.hasPendingCase ||
    // Unlike general purchase detail, refunds require every grant to match.
    grants.some(
      (row) => row.matchesEvaluation !== true || row.matchesReservationPoints === false,
    ) ||
    // Only the applied history supplies original grant amounts for comparison.
    ('snapshot' in target &&
      grantSnapshot(grants.map(({ id, points }) => ({ grantId: id, points }))) !== target.snapshot)
  )
    return { kind: 'changed' };
  return {
    kind: 'detail',
    grants: grants.map(({ points, grantedAt }) => ({ points, grantedAt })),
  };
}

export function startPostedRefunds(session: WebSession): string | undefined {
  const owner = personalPurchaseOwner(session);
  return owner ? postedLinks.issue(session, owner.userId.value, { kind: 'page' }) : undefined;
}

function grantDateRange({
  grants,
}: GrantDetail): { grantedFrom: string; grantedThrough: string } | undefined {
  const days = grants.map(({ grantedAt }) => localDateFromIso(grantedAt)).sort();
  const grantedFrom = days[0];
  const grantedThrough = days.at(-1);
  return grantedFrom && grantedThrough ? { grantedFrom, grantedThrough } : undefined;
}

export async function readPostedRefund(
  session: WebSession,
  reference: string,
): Promise<PostedRefundResult> {
  const owner = personalPurchaseOwner(session);
  if (!owner) return { kind: 'forbidden' };
  const position = postedLinks.read(session, owner.userId, reference);
  if (!position) return { kind: 'stale' };
  const { target } = position;
  if (target.kind === 'lookup') {
    const result = await readRefundGrants(session, owner, target);
    if (result.kind !== 'detail') return result;
    const detail = { ...result, reversal: target.reversal };
    if (!purchaseStatementsEnabled(session)) return detail;
    const range = grantDateRange(result);
    if (!range) return detail;
    return {
      ...detail,
      statementHandle: postedStatementLinks.issue(session, owner.userId.value, {
        source: purchaseSelectionDigest(reference),
      }),
      receiptHandle: purchaseReceiptLinks.issue(session, owner.userId.value, {
        grantId: target.grantId,
        snapshot: target.snapshot,
        ...range,
      }),
    };
  }

  const { after } = target;
  const query = new URLSearchParams({ limit: String(refundLimit) });
  if (after) query.set('cursor', after.cursor);
  const result = await readFromGateway(
    session,
    '/v1/rewards/me/purchase/reversals/posted?' + query.toString(),
    z
      .strictObject({
        ...owner,
        items: z.array(postedRefundRow).max(refundLimit),
        nextCursor: outstandingCursorSchema.optional(),
      })
      .refine(({ items, nextCursor }) => {
        if (nextCursor && (items.length !== refundLimit || nextCursor === after?.cursor))
          return false;
        const ids = items.flatMap(({ grants }) => grants.map(({ grantId }) => grantId));
        return new Set(ids).size === ids.length && ids.every((id) => !after?.refs.includes(id));
      }),
  );
  if (personalReadDenied(result)) return { kind: 'forbidden' };
  if (result.kind === 'UNAVAILABLE' && result.status === 400 && after) return { kind: 'stale' };
  if (result.kind === 'MALFORMED') return { kind: 'malformed' };
  if (result.kind !== 'OK') return { kind: 'unavailable' };
  const { items, nextCursor } = result.data;
  return {
    kind: 'page',
    items: items.map(({ grantId, grants, reversal }) => ({
      reversal,
      ...refundPoints(grants),
      lookupRef: postedLinks.issue(session, position.actor, {
        kind: 'lookup',
        grantId,
        reversal,
        snapshot: grantSnapshot(grants),
      }),
    })),
    ...(nextCursor && {
      nextPage: postedLinks.issue(session, position.actor, {
        kind: 'page',
        after: { cursor: nextCursor, refs: items.map((item) => item.grantId) },
      }),
    }),
  };
}

const pendingGrant = z.strictObject({ grantId: grantCursor, reversal: pendingReversal });
const pendingRow = z.union([
  pendingGrant,
  z.strictObject({
    grantId: z.null(),
    evaluation: z.literal('EVALUATED'),
    ...evaluationLookup.shape,
    reversal: pendingReversal,
  }),
]);
const pendingBoundary = z.strictObject({
  cursor: outstandingCursorSchema,
  refs: z.array(z.union([grantCursor, evaluationRef])).length(refundLimit),
  evaluatedAt: evaluationLookup.shape.evaluatedAt.optional(),
});
const pendingLinks = refundLinks(
  'reward-personal-pending-refund',
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('page'), after: pendingBoundary.optional() }),
    pendingGrant.extend({ kind: z.literal('grant') }),
    z.strictObject({
      kind: z.literal('evaluation'),
      ...evaluationLookup.shape,
      after: pendingBoundary.optional(),
    }),
  ]),
);

type PendingSummary = { reversal: z.infer<typeof pendingReversal> };
export type PendingRefundResult =
  | {
      kind: 'page';
      items: (PendingSummary & { lookupRef: string; evaluatedAt?: string })[];
      nextPage?: string;
    }
  | (PendingSummary & (GrantDetail | EvaluationDetail))
  | RefundFailure;

export function startPendingRefunds(session: WebSession): string | undefined {
  const owner = personalPurchaseOwner(session);
  return owner ? pendingLinks.issue(session, owner.userId.value, { kind: 'page' }) : undefined;
}

export async function readPendingRefund(
  session: WebSession,
  reference: string,
): Promise<PendingRefundResult> {
  const owner = personalPurchaseOwner(session);
  if (!owner) return { kind: 'forbidden' };
  const position = pendingLinks.read(session, owner.userId, reference);
  if (!position) return { kind: 'stale' };
  const { target } = position;
  if (target.kind === 'grant') {
    const result = await readRefundGrants(session, owner, target);
    return result.kind === 'detail' ? { ...result, reversal: target.reversal } : result;
  }

  const { after } = target;
  const query = new URLSearchParams({ limit: String(refundLimit) });
  if (after) query.set('cursor', after.cursor);
  const result = await readFromGateway(
    session,
    '/v1/rewards/me/purchase/reversals/pending?' + query.toString(),
    z.strictObject({
      ...owner,
      items: z.array(pendingRow).max(refundLimit),
      nextCursor: outstandingCursorSchema.optional(),
    }),
  );
  if (personalReadDenied(result)) return { kind: 'forbidden' };
  if (result.kind === 'UNAVAILABLE' && result.status === 400 && after) return { kind: 'stale' };
  if (result.kind === 'MALFORMED') return { kind: 'malformed' };
  if (result.kind !== 'OK') return { kind: 'unavailable' };
  const { items, nextCursor } = result.data;
  if (nextCursor && (items.length !== refundLimit || nextCursor === after?.cursor))
    return { kind: 'malformed' };

  // Posted rows carry no evaluation time. Preserve the last visible time
  // across intervening grants, even when a whole page consists of grants.
  let evaluatedAt = after?.evaluatedAt;
  const refs = new Set<string>();
  for (const row of items) {
    const ref = row.grantId === null ? row.evaluationRef : row.grantId;
    if (refs.has(ref) || after?.refs.includes(ref)) return { kind: 'malformed' };
    refs.add(ref);
    if (row.grantId === null) {
      if (evaluatedAt && row.evaluatedAt > evaluatedAt) return { kind: 'malformed' };
      evaluatedAt = row.evaluatedAt;
    }
  }

  if (target.kind === 'evaluation') {
    const current = items.find(
      (row) =>
        row.grantId === null &&
        row.evaluatedAt === target.evaluatedAt &&
        row.evaluationRef === target.evaluationRef,
    );
    if (!current) return { kind: 'changed' };
    return readRefundEvaluation(session, target, current.reversal);
  }
  return {
    kind: 'page',
    items: items.map((row) => {
      const { grantId, reversal } = row;
      if (grantId !== null) {
        return {
          reversal,
          lookupRef: pendingLinks.issue(session, position.actor, {
            kind: 'grant',
            grantId,
            reversal,
          }),
        };
      }
      return {
        reversal,
        evaluatedAt: row.evaluatedAt,
        lookupRef: pendingLinks.issue(session, position.actor, {
          kind: 'evaluation',
          evaluatedAt: row.evaluatedAt,
          evaluationRef: row.evaluationRef,
          after,
        }),
      };
    }),
    ...(nextCursor && {
      nextPage: pendingLinks.issue(session, position.actor, {
        kind: 'page',
        after: { cursor: nextCursor, refs: [...refs], evaluatedAt },
      }),
    }),
  };
}

const missingReversal = z.strictObject({ grantId: z.null() });
const evaluatedReversal = missingReversal.extend({
  evaluation: z.literal('EVALUATED'),
  reversal: z.union([pendingReversal, appliedReversal]),
});
const reversalItem = z.union([missingReversal, evaluatedReversal, pendingGrant, postedRefundRow]);

function reversalReceiptsFor(
  session: WebSession,
  items: z.infer<typeof reversalItem>[],
  reversalIds: string[],
): ReceiptSelection {
  const owner = purchaseStatementOwner(session);
  if (!owner) return {};
  const targets = items.flatMap((row, index) =>
    'grants' in row && row.reversal.status === 'APPLIED' && !row.reversal.hasPendingCase
      ? [
          {
            reversalId: reversalIds[index]!,
            grantId: row.grantId,
            snapshot: grantSnapshot(row.grants),
            pointsDigest: grantPointsDigest(row.grants.map(({ points }) => String(points)).sort()),
          },
        ]
      : [],
  );
  return targets.length
    ? { receiptHandle: reversalReceiptLinks.issue(session, owner.userId.value, { targets }) }
    : {};
}

function reversalOutcome(
  data: z.infer<typeof reversalItem>,
  session: WebSession,
  actor: string,
  batchId: string,
  reversalId: string,
): ReversalOutcome {
  if (!('reversal' in data)) return { kind: 'missing' };
  if ('grants' in data) {
    // Bind only settled evidence to its original awards. Offsets can change before the next read.
    const detailRef = reversalDetailLinks.issue(session, actor, {
      batchId,
      reversalId,
      grantId: data.grantId,
      snapshot: grantSnapshot(data.grants),
    });
    return { kind: 'found', detailRef, reversal: data.reversal, ...refundPoints(data.grants) };
  }
  // A pending reference carries no amounts, even when a sibling has already applied.
  if (data.reversal.status === 'PENDING')
    return { kind: 'pending', hasGrant: data.grantId !== null };
  return { kind: 'unposted', reversal: data.reversal };
}

export async function lookupPurchaseReversal(
  session: WebSession,
  reversalId: unknown,
): Promise<PurchaseReversalResult> {
  const owner = personalPurchaseOwner(session);
  if (!owner) return { kind: 'forbidden' };
  const parsed = reversalReference.safeParse(reversalId);
  if (!parsed.success) return { kind: 'invalid' };
  const reply = await writeThroughGateway(session, {
    method: 'POST',
    path: '/v1/rewards/me/purchase/reversals/lookup?includeUnposted=true&includePending=true',
    idempotency: 'NONE',
    body: { reversalId: parsed.data },
    schema: z.union([
      missingReversal.extend(owner),
      evaluatedReversal.extend(owner),
      pendingGrant.extend(owner),
      postedRefundRow.safeExtend(owner),
    ]),
    mapping: { paths: {}, fallback: 'بررسی امتیاز خرید انجام نشد.' },
  });
  if (personalReadDenied(reply)) return { kind: 'forbidden' };
  if (reply.kind !== 'CREATED') return { kind: 'unavailable' };
  return {
    ...reversalOutcome(reply.data, session, owner.userId.value, randomUUID(), parsed.data),
    ...reversalReceiptsFor(session, [reply.data], [parsed.data]),
  };
}

export async function lookupPurchaseReversals(
  session: WebSession,
  selection: { ids: string } | { references: readonly unknown[] },
): Promise<PurchaseReversalsResult> {
  const owner = personalPurchaseOwner(session);
  if (!owner) return { kind: 'forbidden' };
  const reversalIds: string[] = [];
  if ('ids' in selection) {
    const lines = selection.ids.replace(/\r?\n$/, '').split(/\r?\n/, reversalLookupLimit + 1);
    if (lines.length > reversalLookupLimit) return { kind: 'invalid' };
    for (const line of lines) {
      if (!reversalReference.safeParse(line).success) return { kind: 'invalid' };
      reversalIds.push(line);
    }
  } else {
    if (selection.references.length > reversalLookupLimit) return { kind: 'invalid' };
    let batchId: string | undefined;
    for (const reference of selection.references) {
      if (typeof reference !== 'string') return { kind: 'invalid' };
      const link = reversalLinks.read(session, owner.userId, reference);
      if (!link || (batchId && link.target.batchId !== batchId)) return { kind: 'invalid' };
      batchId = link.target.batchId;
      reversalIds.push(link.target.reversalId);
    }
  }
  if (!reversalIds.length || new Set(reversalIds).size !== reversalIds.length)
    return { kind: 'invalid' };

  // The endpoint never echoes IDs. Validate the entire ordered snapshot before
  // associating positions, including missing items, with the selected rows.
  const reply = await writeThroughGateway(session, {
    method: 'POST',
    path: '/v1/rewards/me/purchase/reversals/lookups?includeUnposted=true&includePending=true',
    idempotency: 'NONE',
    body: { reversalIds },
    schema: z.strictObject({
      ...owner,
      items: z.array(reversalItem).length(reversalIds.length),
    }),
    mapping: { paths: {}, fallback: 'بررسی امتیاز خرید انجام نشد.' },
  });
  if (personalReadDenied(reply)) return { kind: 'forbidden' };
  // Only the initial read issues recheck handles. Retries never extend their lifetime.
  const batchId = randomUUID();
  const links =
    'ids' in selection
      ? {
          references: reversalIds.map((reversalId) =>
            reversalLinks.issue(session, owner.userId.value, { batchId, reversalId }),
          ),
        }
      : {};
  if (reply.kind !== 'CREATED') return { kind: 'unavailable', ...links };
  const items = reply.data.items.map((row, index) =>
    reversalOutcome(row, session, owner.userId.value, batchId, reversalIds[index]!),
  );
  return {
    kind: 'batch',
    items,
    ...links,
    ...reversalReceiptsFor(session, reply.data.items, reversalIds),
  };
}

export async function lookupPurchaseStatement(
  session: WebSession,
  orderId: unknown,
  intent: PurchaseStatementIntent = 'statement',
): Promise<PurchaseStatementResult> {
  const owner = purchaseStatementOwner(session);
  if (!owner) return { kind: 'forbidden' };
  const parsed = purchaseOrderId.safeParse(orderId);
  if (!parsed.success) return { kind: 'invalid' };
  const read = purchaseStatementReads[intent];
  // The personal endpoint derives both owner keys from the authenticated request.
  const reply = await writeThroughGateway(session, {
    method: 'POST',
    path: read.path,
    idempotency: 'NONE',
    body:
      intent === 'breakdown'
        ? { orderId: parsed.data, includeLineRefs: true }
        : { orderId: parsed.data },
    schema: z.strictObject({
      source: z.literal('FIXTURE'),
      statement: read.schema.nullable(),
    }),
    mapping: { paths: {}, fallback: 'دریافت صورت‌حساب امتیاز خرید انجام نشد.' },
  });
  if (personalReadDenied(reply)) return { kind: 'forbidden' };
  if (reply.kind !== 'CREATED') return { kind: 'unavailable' };
  const statement = reply.data.statement;
  if (!statement) return { kind: 'missing' };
  const result: PurchaseStatementResult = { kind: 'found', ...statement };
  if (!result.lines || result.totals.netPoints !== '0') return result;
  const receiptHandle = purchaseReceiptLinks.issue(session, owner.userId.value, {
    orderId: parsed.data,
    lineDigest: purchaseLineDigest(result.lines),
  });
  return { ...result, receiptHandle };
}

export async function lookupPurchaseOutcome(
  session: WebSession,
  orderId: unknown,
): Promise<PurchaseOutcomeResult> {
  if (!purchaseStatementOwner(session)) return { kind: 'forbidden' };
  const parsed = purchaseOrderId.safeParse(orderId);
  if (!parsed.success) return { kind: 'invalid' };
  const reply = await writeThroughGateway(session, {
    method: 'POST',
    path: purchaseOutcomePath,
    idempotency: 'NONE',
    body: { orderId: parsed.data },
    schema: z.strictObject({ source: z.literal('FIXTURE'), outcome: purchaseOutcome.nullable() }),
    mapping: { paths: {}, fallback: 'دریافت نتیجهٔ امتیاز خرید انجام نشد.' },
  });
  if (personalReadDenied(reply)) return { kind: 'forbidden' };
  if (reply.kind !== 'CREATED') return { kind: 'unavailable' };
  return purchaseOutcomeRow(reply.data.outcome);
}

function purchaseOutcomeRow(outcome: z.infer<typeof purchaseOutcome> | null): PurchaseOutcomeRow {
  if (!outcome) return { kind: 'missing' };
  if ('addedPoints' in outcome) return { kind: 'unposted', status: outcome.status };
  // Receipt evidence stays private until the signed breakdown is independently matched.
  const { status, grantCount, originalPoints, compensationPoints, netPoints } = outcome;
  return {
    kind: 'found',
    status,
    grantCount,
    totals: { originalPoints, compensationPoints, netPoints },
  };
}

const receiptRead = {
  method: 'POST',
  idempotency: 'NONE',
  mapping: { paths: {}, fallback: 'دریافت رسید کسر امتیاز انجام نشد.' },
} as const;
const receiptPageSize = 100;
const receiptPagesPerRequest = 10;
const receiptHistory = z.strictObject({
  source: z.literal('FIXTURE'),
  items: z
    .array(z.strictObject({ orderId: purchaseOrderId, outcome: purchaseOutcome }))
    .max(receiptPageSize),
  nextCursor: purchaseOrderId.optional(),
});

// The reversal receipt deliberately omits orderId. Resolve it only inside this
// buyer's confirmed history. An ambiguous or incomplete search proves nothing.
async function findReceiptOrder(
  session: WebSession,
  expected: z.infer<typeof confirmedOutcome>,
  position?: z.infer<typeof receiptPosition>,
): Promise<{ orderId: string } | z.infer<typeof receiptPosition> | HistoryReadFailure> {
  const seen = new Set<string>();
  let match = position?.orderId;
  let cursor = position?.cursor;
  if (match) seen.add(match);
  if (cursor) seen.add(cursor);
  let remaining = receiptPagesPerRequest;
  do {
    const reply = await writeThroughGateway(session, {
      ...receiptRead,
      path: '/v1/rewards/me/purchase/outcomes',
      body: { limit: receiptPageSize, ...(cursor && { cursor }) },
      schema: receiptHistory,
    });
    if (personalReadDenied(reply)) return { kind: 'forbidden' };
    if (reply.kind !== 'CREATED') return { kind: 'unavailable' };
    const { items, nextCursor } = reply.data;
    if (cursor && !items.length) return { kind: 'unavailable' };
    for (const { orderId, outcome } of items) {
      if (seen.has(orderId)) return { kind: 'unavailable' };
      seen.add(orderId);
      if (outcome.status !== 'COMPENSATED' || outcome.receiptRef !== expected.receiptRef) continue;
      if (match || !isDeepStrictEqual(outcome, expected)) return { kind: 'unavailable' };
      match = orderId;
    }
    if (!nextCursor) return match ? { orderId: match } : { kind: 'unavailable' };
    if (items.at(-1)?.orderId !== nextCursor) return { kind: 'unavailable' };
    cursor = nextCursor;
  } while (--remaining > 0);
  // Never publish an early match. Resume with only a sealed cursor and candidate.
  return { cursor, orderId: match };
}

// Posted refunds identify a grant. Only the buyer's own grant history links
// it to an order. Dates narrow that search, never establish a match.
async function resolvePostedStatement(
  session: WebSession,
  owner: NonNullable<ReturnType<typeof purchaseStatementOwner>>,
  selection: z.infer<typeof postedReceiptSelection>,
): Promise<
  | {
      kind: 'found';
      orderId: string;
      totals: StatementTotals;
      lines: z.infer<typeof purchaseStatementLine>[];
    }
  | HistoryReadFailure
  | { kind: 'more'; after: string }
> {
  const { grantedFrom, grantedThrough } = selection;
  const query = new URLSearchParams({
    limit: String(receiptPageSize),
    triggerEvent: purchaseTrigger,
    grantedFrom,
    grantedThrough,
  });
  const history = z.object({
    balance: z.object({ ...owner, totalPoints: nonnegativeCount.max(maxTotalPoints) }),
    purchaseSummary: z.object({ ...owner, triggerEvent: z.literal(purchaseTrigger) }),
    rewards: z.array(
      grant.extend({
        ...owner,
        id: grantCursor,
        triggerEvent: z.literal(purchaseTrigger),
        sourceReference: purchaseOrderId,
      }),
    ),
    nextCursor: grantCursor.optional(),
  });
  const seen = new Set<string>();
  const previousOrders = new Set<string>();
  let cursor = selection.after;
  if (cursor) seen.add(cursor);
  let remaining = receiptPagesPerRequest;
  do {
    if (cursor) query.set('cursor', cursor);
    const reply = await readFromGateway(session, '/v1/rewards/me?' + query, history);
    if (personalReadDenied(reply)) return { kind: 'forbidden' };
    if (reply.kind !== 'OK') return { kind: 'unavailable' };
    const { rewards, nextCursor } = reply.data;
    // Purchase pages count whole orders, with the last order's first grant as cursor.
    const heads = new Map<string, string>();
    for (const { id, sourceReference, grantedAt } of rewards) {
      const day = localDateFromIso(grantedAt);
      if (
        previousOrders.has(sourceReference) ||
        seen.has(id) ||
        day < grantedFrom ||
        day > grantedThrough
      )
        return { kind: 'unavailable' };
      seen.add(id);
      if (!heads.has(sourceReference)) heads.set(sourceReference, id);
    }
    if (
      heads.size > receiptPageSize ||
      (nextCursor && (heads.size !== receiptPageSize || [...heads.values()].at(-1) !== nextCursor))
    )
      return { kind: 'unavailable' };
    const orderId = rewards.find(({ id }) => id === selection.grantId)?.sourceReference;
    if (orderId) {
      const grants = rewards.filter((row) => row.sourceReference === orderId);
      if (
        grantSnapshot(grants.map(({ id, points }) => ({ grantId: id, points }))) !==
        selection.snapshot
      )
        return { kind: 'unavailable' };
      const statement = await lookupPurchaseStatement(session, orderId, 'breakdown');
      if (statement.kind !== 'found') return statement;
      if (
        !statement.lines ||
        !matchesReviewedGrants(
          grants.map(({ points }) => points),
          statement.lines,
          false,
        )
      )
        return { kind: 'unavailable' };
      return { kind: 'found', orderId, totals: statement.totals, lines: statement.lines };
    }
    if (!nextCursor) return { kind: 'unavailable' };
    for (const id of heads.keys()) previousOrders.add(id);
    cursor = nextCursor;
  } while (--remaining > 0);
  return { kind: 'more', after: cursor };
}

async function resolvePostedReceipt(
  session: WebSession,
  owner: NonNullable<ReturnType<typeof purchaseStatementOwner>>,
  selection: z.infer<typeof postedReceiptSelection>,
): Promise<
  z.infer<typeof receiptOrder> | HistoryReadFailure | { kind: 'more'; recheckRef: string }
> {
  const result = await resolvePostedStatement(session, owner, selection);
  if (result.kind === 'more')
    return {
      kind: 'more',
      recheckRef: purchaseReceiptLinks.issue(session, owner.userId.value, {
        ...selection,
        after: result.after,
      }),
    };
  if (result.kind !== 'found') return result;
  if (result.totals.netPoints !== '0') return { kind: 'missing' };
  return { orderId: result.orderId, lineDigest: purchaseLineDigest(result.lines) };
}

export async function readPostedRefundStatement(
  session: WebSession,
  reference: string,
  statementHandle: string,
): Promise<PurchaseReversalStatementResult> {
  const owner = purchaseStatementOwner(session);
  if (!owner) return { kind: 'forbidden' };
  const target = postedLinks.read(session, owner.userId, reference)?.target;
  const proof = postedStatementLinks.read(session, owner.userId, statementHandle)?.target;
  if (target?.kind !== 'lookup' || !proof || proof.source !== purchaseSelectionDigest(reference))
    return { kind: 'invalid' };
  const detail = await readRefundGrants(session, owner, target);
  if (detail.kind === 'forbidden') return { kind: 'forbidden' };
  if (detail.kind === 'changed' || detail.kind === 'stale') return { kind: 'invalid' };
  if (detail.kind !== 'detail') return { kind: 'unavailable' };
  const range = grantDateRange(detail);
  if (!range) return { kind: 'unavailable' };
  const result = await resolvePostedStatement(session, owner, {
    grantId: target.grantId,
    snapshot: target.snapshot,
    ...range,
    after: proof.after,
  });
  if (result.kind === 'more')
    return {
      kind: 'more',
      recheckRef: postedStatementLinks.issue(session, owner.userId.value, {
        source: proof.source,
        after: result.after,
      }),
    };
  return result.kind === 'found' ? { kind: 'found', totals: result.totals } : result;
}

export async function readPurchaseReceipt(
  session: WebSession,
  reference: string | { reversalId: string },
): Promise<PurchaseReceiptResult> {
  const owner = purchaseStatementOwner(session);
  if (!owner) return { kind: 'forbidden' };
  const selection =
    typeof reference === 'string'
      ? purchaseReceiptLinks.read(session, owner.userId, reference)?.target
      : undefined;
  const target =
    selection && 'grantId' in selection
      ? await resolvePostedReceipt(session, owner, selection)
      : selection;
  if (target && 'kind' in target) return target;
  const reversalId =
    typeof reference === 'string'
      ? target?.reversalId
      : receiptByReversal.safeParse(reference).data?.reversalId;
  const body = reversalId ? { reversalId } : target && { orderId: target.orderId };
  if (!body) return { kind: 'invalid' };
  const reply = await writeThroughGateway(session, {
    ...receiptRead,
    body,
    path: '/v1/rewards/me/purchase/compensation-receipt',
    schema: z.strictObject({ source: z.literal('FIXTURE'), receipt: purchaseReceipt.nullable() }),
  });
  if (personalReadDenied(reply)) return { kind: 'forbidden' };
  if (reply.kind !== 'CREATED') return { kind: 'unavailable' };
  if (!reply.data.receipt) return { kind: 'missing' };
  const { lines, ...receipt } = reply.data.receipt;
  const lineDigest = purchaseLineDigest(lines);
  if (
    target &&
    (lineDigest !== target.lineDigest ||
      (target.receiptRef && target.receiptRef !== receipt.receiptRef))
  )
    return { kind: 'unavailable' };

  const expected = { ...receipt, eligible: true, grantCount: lines.length } as const;
  const match =
    target && !('cursor' in target) ? target : await findReceiptOrder(session, expected, target);
  if ('kind' in match) return match;
  if ('cursor' in match) {
    if (!reversalId) return { kind: 'invalid' };
    return {
      kind: 'more',
      recheckRef: purchaseReceiptLinks.issue(session, owner.userId.value, {
        ...match,
        reversalId,
        lineDigest,
        receiptRef: receipt.receiptRef,
      }),
    };
  }
  const { orderId } = match;
  if (reversalId) {
    // Re-read the order's lines even on a pinned recheck. Neither a receipt
    // nor equal order totals alone establish the identity of every grant.
    const breakdown = await lookupPurchaseStatement(session, orderId, 'breakdown');
    if (breakdown.kind === 'forbidden') return breakdown;
    if (
      breakdown.kind !== 'found' ||
      !breakdown.lines ||
      breakdown.totals.netPoints !== '0' ||
      purchaseLineDigest(breakdown.lines) !== lineDigest
    )
      return { kind: 'unavailable' };
  }

  // A matching breakdown alone cannot identify the confirmed settlement reversal.
  const outcome = await writeThroughGateway(session, {
    ...receiptRead,
    body: { orderId },
    path: purchaseOutcomePath,
    schema: z.strictObject({ source: z.literal('FIXTURE'), outcome: confirmedOutcome.nullable() }),
  });
  if (personalReadDenied(outcome)) return { kind: 'forbidden' };
  if (outcome.kind !== 'CREATED' || !isDeepStrictEqual(outcome.data.outcome, expected))
    return { kind: 'unavailable' };
  return {
    kind: 'confirmed',
    receiptRef: receipt.receiptRef,
    recheckRef: purchaseReceiptLinks.issue(session, owner.userId.value, {
      orderId,
      reversalId,
      lineDigest,
      receiptRef: receipt.receiptRef,
    }),
  };
}

const historySortDir = 'desc';
// Resuming an ascending page in reverse would repeat purchases.
const historyPurpose = 'reward-personal-purchase-history-' + historySortDir;
const statementPurpose = 'reward-personal-purchase-statement';
const historyLimit = 5;
const historyFilter = z.array(z.enum(['true', 'false'])).max(1);
const historyPosition = z.strictObject({
  actor: z.string(),
  compensatedOnly: z.boolean(),
  cursor: purchaseOrderId.nullable(),
  fromFirst: z.boolean().optional(),
});

export type PurchaseHistoryResume = {
  token: string;
  compensatedOnly: boolean;
  page: 'first' | 'second' | 'later';
};

function openHistoryPosition(
  session: WebSession,
  actor: string,
  token: string,
): z.infer<typeof historyPosition> | null {
  const link = verifyPayload(
    session,
    historyPurpose,
    token,
    z.strictObject({ sealed: z.string() }),
  );
  const position = link && open(link.sealed, webServerEnv().WEB_SESSION_SECRET, historyPosition);
  return position?.actor === actor ? position : null;
}

// Only the opaque continuation crosses the page boundary. Recheck it on the
// subsequent personal read, including a return to the first (cursorless) page.
export function readPurchaseHistoryResume(
  session: WebSession,
  token: unknown,
): PurchaseHistoryResume | null {
  if (typeof token !== 'string' || !purchaseStatementsEnabled(session)) return null;
  const actor = tokenPerson(session.accessToken)?.actorId;
  const position = actor && openHistoryPosition(session, actor, token);
  if (!position) return null;
  return {
    token,
    compensatedOnly: position.compensatedOnly,
    page: !position.cursor ? 'first' : position.fromFirst ? 'second' : 'later',
  };
}

const historyItem = statementTotals.safeExtend({ orderId: purchaseOrderId });
const historyResponse = z
  .strictObject({
    source: z.literal('FIXTURE'),
    items: z.array(historyItem).max(historyLimit),
    nextCursor: purchaseOrderId.optional(),
  })
  .refine(
    ({ items, nextCursor }) =>
      new Set(items.map((item) => item.orderId)).size === items.length &&
      (!nextCursor || nextCursor === items.at(-1)?.orderId),
  );

export type PurchaseHistoryResult =
  | {
      kind: 'page';
      items: (z.infer<typeof statementTotals> & { suffix: string; refreshRef: string })[];
      next?: string;
    }
  | { kind: 'forbidden' | 'stale' | 'unavailable' };

function historyActor(
  session: WebSession | null,
  form: FormData,
  field: 'continuation' | 'refreshRef',
): string | null {
  const allowed = new Set<string>([CSRF_FIELD, SUBMISSION_FIELD, field]);
  if (field === 'continuation') allowed.add('compensatedOnly');
  if (
    !session ||
    !purchaseStatementsEnabled(session) ||
    !(form instanceof FormData) ||
    Array.from(form.keys()).some((key) => !allowed.has(key)) ||
    [CSRF_FIELD, SUBMISSION_FIELD].some((field) => form.getAll(field).length !== 1) ||
    !verifyCsrf(session, form).ok ||
    !isBoundSubmissionId(form.get(SUBMISSION_FIELD), session)
  )
    return null;
  return tokenPerson(session.accessToken)?.actorId ?? null;
}

const historyOrderTarget = z.strictObject({
  actor: z.string(),
  orderId: purchaseOrderId,
  position: z.string().optional(),
  pageId: z.uuid().optional(),
});

function openHistoryOrder(
  session: WebSession,
  actor: string,
  reference: unknown,
): z.infer<typeof historyOrderTarget> | null {
  const link = verifyPayload(
    session,
    statementPurpose,
    reference,
    z.object({ sealed: z.string() }),
  );
  const target = link && open(link.sealed, webServerEnv().WEB_SESSION_SECRET, historyOrderTarget);
  return target?.actor === actor ? target : null;
}

function historyOrder(
  session: WebSession,
  form: FormData,
): { kind: 'order'; orderId: string; position?: string } | { kind: 'forbidden' | 'invalid' } {
  const actor = historyActor(session, form, 'refreshRef');
  if (!actor) return { kind: 'forbidden' };
  const references = form.getAll('refreshRef');
  if (references.length !== 1) return { kind: 'invalid' };
  const target = openHistoryOrder(session, actor, references[0]);
  return target
    ? { kind: 'order', orderId: target.orderId, position: target.position }
    : { kind: 'invalid' };
}

export async function refreshHistoryStatement(
  session: WebSession,
  form: FormData,
): Promise<PurchaseStatementResult> {
  const target = historyOrder(session, form);
  return target.kind === 'order' ? lookupPurchaseStatement(session, target.orderId) : target;
}

export type PurchaseStatementsResult =
  | {
      kind: 'batch';
      statements: ({ kind: 'found'; totals: StatementTotals } | { kind: 'missing' })[];
    }
  | PurchaseReadFailure;

export type PurchaseOutcomesResult =
  { kind: 'batch'; outcomes: PurchaseOutcomeRow[] } | PurchaseReadFailure;

type PurchaseBatchRead<T> = {
  path: string;
  item: z.ZodType<T>;
  fallback: string;
  includeLineRefs?: true;
};

async function readHistoryBatch<T extends { orderId: string }>(
  session: WebSession,
  form: FormData,
  request: PurchaseBatchRead<T>,
): Promise<{ kind: 'batch'; items: T[] } | PurchaseReadFailure> {
  const actor = historyActor(session, form, 'refreshRef');
  if (!actor) return { kind: 'forbidden' };
  const references = form.getAll('refreshRef');
  if (!references.length || references.length > historyLimit) return { kind: 'invalid' };
  const orderIds: string[] = [];
  let pageId: string | undefined;
  for (const reference of references) {
    const target = openHistoryOrder(session, actor, reference);
    if (
      !target?.pageId ||
      (pageId && pageId !== target.pageId) ||
      orderIds.includes(target.orderId)
    )
      return { kind: 'invalid' };
    pageId = target.pageId;
    orderIds.push(target.orderId);
  }
  return readPurchaseBatch(session, orderIds, request);
}

async function readPurchaseBatch<T extends { orderId: string }>(
  session: WebSession,
  orderIds: string[],
  { path, item, fallback, includeLineRefs }: PurchaseBatchRead<T>,
): Promise<{ kind: 'batch'; items: T[] } | PurchaseReadFailure> {
  const reply = await writeThroughGateway(session, {
    method: 'POST',
    path,
    idempotency: 'NONE',
    body: { orderIds, ...(includeLineRefs && { includeLineRefs }) },
    schema: z.strictObject({
      source: z.literal('FIXTURE'),
      // Check every association before stripping the private IDs for the browser.
      items: z
        .array(item)
        .length(orderIds.length)
        .refine((items) => items.every((item, index) => item.orderId === orderIds[index])),
    }),
    mapping: { paths: {}, fallback },
  });
  if (personalReadDenied(reply)) return { kind: 'forbidden' };
  if (reply.kind !== 'CREATED') return { kind: 'unavailable' };
  return { kind: 'batch', items: reply.data.items };
}

export async function readPurchaseReceipts(
  session: WebSession,
  reference: string,
  visibleGrants: unknown,
): Promise<PurchaseReceiptsResult> {
  const owner = purchaseStatementOwner(session);
  if (!owner) return { kind: 'forbidden' };
  const orders = purchaseReceiptsLinks.read(session, owner.userId, reference)?.target;
  if (!orders) return { kind: 'invalid' };
  const grants = z
    .array(z.array(positiveCount).min(1))
    .length(orders.length)
    .safeParse(visibleGrants);
  if (
    !grants.success ||
    grants.data.some((points, index) => grantPointsDigest(points) !== orders[index]?.pointsDigest)
  )
    return { kind: 'invalid' };

  const fallback = 'تطبیق رسیدهای کسر امتیاز خریدها انجام نشد.';
  const result = await readPurchaseBatch(
    session,
    orders.map(({ orderId }) => orderId),
    {
      path: '/v1/rewards/me/purchase/compensation-receipts',
      item: z.strictObject({ orderId: purchaseOrderId, receipt: purchaseReceipt.nullable() }),
      fallback,
    },
  );
  if (result.kind !== 'batch') return result;

  for (const [index, { receipt }] of result.items.entries()) {
    const visible = grants.data[index];
    const order = orders[index];
    if (
      receipt &&
      (!visible || !order || !matchesReviewedGrants(visible, receipt.lines, order.filtered))
    )
      return { kind: 'unavailable' };
  }
  const check = await verifyReceiptBatch(session, orders, result.items, fallback);
  if (check.kind !== 'verified') return check;
  return {
    kind: 'batch',
    receipts: result.items.map(({ receipt }) => receipt?.receiptRef ?? null),
    recheckRef: purchaseReceiptsLinks.issue(session, owner.userId.value, orders),
  };
}

type ReceiptOrder = Pick<z.infer<typeof reviewedOrders>[number], 'orderId' | 'confirmed'>;
type ReceiptSlot = { receipt: z.infer<typeof purchaseReceipt> | null };

async function verifyReceiptBatch(
  session: WebSession,
  orders: ReceiptOrder[],
  items: ReceiptSlot[],
  fallback: string,
): Promise<{ kind: 'verified' } | PurchaseReadFailure> {
  // A missing receipt is not evidence that a previous confirmation has changed.
  // Retain its identity across retries, without returning stale evidence to the page.
  const seenReceipts = new Set<string>();
  const seenLines = new Set<string>();
  const confirmed: {
    orderId: string;
    lineDigest: string;
    expected: z.infer<typeof confirmedOutcome>;
  }[] = [];
  for (const [index, { receipt }] of items.entries()) {
    const order = orders[index];
    if (!order) return { kind: 'unavailable' };
    if (receipt) {
      const { lines, ...summary } = receipt;
      const identity = { receiptRef: receipt.receiptRef, lineDigest: purchaseLineDigest(lines) };
      if (order.confirmed && !isDeepStrictEqual(order.confirmed, identity))
        return { kind: 'unavailable' };
      for (const { lineRef } of lines) {
        if (seenLines.has(lineRef)) return { kind: 'unavailable' };
        seenLines.add(lineRef);
      }
      order.confirmed = identity;
      confirmed.push({
        orderId: order.orderId,
        lineDigest: identity.lineDigest,
        expected: { ...summary, eligible: true, grantCount: lines.length },
      });
    }
    if (order.confirmed) {
      if (seenReceipts.has(order.confirmed.receiptRef)) return { kind: 'unavailable' };
      seenReceipts.add(order.confirmed.receiptRef);
    }
  }

  // Only confirmed slots need corroboration. Preserve their order across both reads.
  if (confirmed.length) {
    const ids = confirmed.map(({ orderId }) => orderId);
    const breakdowns = await readPurchaseBatch(session, ids, {
      path: '/v1/rewards/me/purchase/breakdowns',
      includeLineRefs: true,
      item: z.strictObject({ orderId: purchaseOrderId, statement: purchaseBreakdown.nullable() }),
      fallback,
    });
    if (breakdowns.kind !== 'batch') return breakdowns;
    for (const [index, { statement }] of breakdowns.items.entries()) {
      if (
        statement?.netPoints !== '0' ||
        purchaseLineDigest(statement.lines) !== confirmed[index]?.lineDigest
      )
        return { kind: 'unavailable' };
    }
    const outcomes = await readPurchaseBatch(session, ids, {
      path: '/v1/rewards/me/purchase/outcomes/batch',
      item: z.strictObject({ orderId: purchaseOrderId, outcome: confirmedOutcome.nullable() }),
      fallback,
    });
    if (outcomes.kind !== 'batch') return outcomes;
    if (
      outcomes.items.some(
        ({ outcome }, index) => !isDeepStrictEqual(outcome, confirmed[index]?.expected),
      )
    )
      return { kind: 'unavailable' };
  }
  return { kind: 'verified' };
}

type ReversalReceiptSelection = z.infer<typeof reversalReceiptSelection>;

type PurchaseSourceGrant = { id: string; sourceReference: string; points: number };

// Neither evaluations nor reversals disclose order IDs. Resolve grants against
// the buyer's whole-order pages once per selection, never by amount or time.
async function readPurchaseSources(
  session: WebSession,
  owner: NonNullable<ReturnType<typeof purchaseStatementOwner>>,
  after: string | undefined,
  visit: (grants: PurchaseSourceGrant[]) => 'resolved' | 'continue' | 'unavailable',
): Promise<{ kind: 'resolved' } | { kind: 'more'; after: string } | PurchaseReadFailure> {
  const query = new URLSearchParams({
    limit: String(receiptPageSize),
    triggerEvent: purchaseTrigger,
  });
  const history = z.object({
    balance: z.object({ ...owner, totalPoints: nonnegativeCount.max(maxTotalPoints) }),
    purchaseSummary: z.object({ ...owner, triggerEvent: z.literal(purchaseTrigger) }),
    rewards: z.array(
      grant.extend({
        ...owner,
        id: grantCursor,
        triggerEvent: z.literal(purchaseTrigger),
        sourceReference: purchaseOrderId,
      }),
    ),
    nextCursor: grantCursor.optional(),
  });
  const seen = new Set<string>();
  const previousOrders = new Set<string>();
  let cursor = after;
  if (cursor) seen.add(cursor);
  let remaining = receiptPagesPerRequest;
  do {
    if (cursor) query.set('cursor', cursor);
    const reply = await readFromGateway(session, '/v1/rewards/me?' + query, history);
    if (personalReadDenied(reply)) return { kind: 'forbidden' };
    if (reply.kind !== 'OK') return { kind: 'unavailable' };
    const { rewards, nextCursor } = reply.data;
    const heads = new Map<string, string>();
    for (const { id, sourceReference } of rewards) {
      if (previousOrders.has(sourceReference) || seen.has(id)) return { kind: 'unavailable' };
      seen.add(id);
      if (!heads.has(sourceReference)) heads.set(sourceReference, id);
    }
    if (
      heads.size > receiptPageSize ||
      (nextCursor && (heads.size !== receiptPageSize || [...heads.values()].at(-1) !== nextCursor))
    )
      return { kind: 'unavailable' };
    const state = visit(rewards);
    if (state !== 'continue') return { kind: state };
    if (!nextCursor) return { kind: 'unavailable' };
    for (const orderId of heads.keys()) previousOrders.add(orderId);
    cursor = nextCursor;
  } while (--remaining > 0);
  return { kind: 'more', after: cursor };
}

function matchReversalOrder(
  rewards: PurchaseSourceGrant[],
  target: Pick<z.infer<typeof reversalDetailTarget>, 'grantId' | 'snapshot'>,
): { kind: 'resolved'; orderId: string } | { kind: 'continue' } | { kind: 'unavailable' } {
  const orderId = rewards.find(({ id }) => id === target.grantId)?.sourceReference;
  if (!orderId) return { kind: 'continue' };
  const grants = rewards.filter((row) => row.sourceReference === orderId);
  const snapshot = grantSnapshot(grants.map(({ id, points }) => ({ grantId: id, points })));
  return snapshot === target.snapshot ? { kind: 'resolved', orderId } : { kind: 'unavailable' };
}

async function resolveReversalOrders(
  session: WebSession,
  owner: NonNullable<ReturnType<typeof purchaseStatementOwner>>,
  selection: ReversalReceiptSelection,
  items: ReceiptSlot[],
): Promise<{ kind: 'resolved' } | { kind: 'more'; recheckRef: string } | PurchaseReadFailure> {
  const resolved = (): boolean =>
    selection.targets.every((target, i) => 'orderId' in target || !items[i]?.receipt);
  if (resolved()) return { kind: 'resolved' };
  const result = await readPurchaseSources(session, owner, selection.after, (rewards) => {
    // Remember matches for empty slots too. Their receipt may arrive after this page.
    for (const [index, target] of selection.targets.entries()) {
      if ('orderId' in target) continue;
      const match = matchReversalOrder(rewards, target);
      if (match.kind === 'continue') continue;
      if (match.kind === 'unavailable') return 'unavailable';
      const { reversalId, pointsDigest } = target;
      selection.targets[index] = { orderId: match.orderId, reversalId, pointsDigest };
    }
    return resolved() ? 'resolved' : 'continue';
  });
  if (result.kind !== 'more') return result;
  return {
    kind: 'more',
    recheckRef: reversalReceiptLinks.issue(session, owner.userId.value, {
      targets: selection.targets,
      after: result.after,
    }),
  };
}

export async function readPurchaseReversalReceipts(
  session: WebSession,
  reference: string,
): Promise<PurchaseReceiptsResult> {
  const owner = purchaseStatementOwner(session);
  if (!owner) return { kind: 'forbidden' };
  const selection = reversalReceiptLinks.read(session, owner.userId, reference)?.target;
  if (!selection) return { kind: 'invalid' };
  const { targets } = selection;
  const reply = await writeThroughGateway(session, {
    ...receiptRead,
    path: '/v1/rewards/me/purchase/compensation-receipts',
    body: { reversalIds: targets.map(({ reversalId }) => reversalId) },
    schema: z.strictObject({
      source: z.literal('FIXTURE'),
      items: z
        .array(z.strictObject({ receipt: purchaseReceipt.nullable() }))
        .length(targets.length),
    }),
  });
  if (personalReadDenied(reply)) return { kind: 'forbidden' };
  if (reply.kind !== 'CREATED') return { kind: 'unavailable' };
  const { items } = reply.data;
  if (
    items.some(
      ({ receipt }, index) =>
        receipt &&
        grantPointsDigest(receipt.lines.map(({ originalPoints }) => originalPoints).sort()) !==
          targets[index]?.pointsDigest,
    )
  )
    return { kind: 'unavailable' };
  const resolution = await resolveReversalOrders(session, owner, selection, items);
  if (resolution.kind !== 'resolved') return resolution;

  // Sibling reversals can share a purchase. Corroborate it once, without
  // copying a positive result to an empty slot for the same purchase.
  const purchases = new Map<string, ReceiptOrder & ReceiptSlot>();
  for (const [index, target] of targets.entries()) {
    if (!('orderId' in target)) continue;
    const { orderId } = target;
    const { receipt } = items[index]!;
    const confirmed = receipt
      ? { receiptRef: receipt.receiptRef, lineDigest: purchaseLineDigest(receipt.lines) }
      : target.confirmed;
    if (target.confirmed && !isDeepStrictEqual(target.confirmed, confirmed))
      return { kind: 'unavailable' };
    const previous = purchases.get(orderId);
    if (previous?.confirmed && confirmed && !isDeepStrictEqual(previous.confirmed, confirmed))
      return { kind: 'unavailable' };
    purchases.set(orderId, {
      orderId,
      confirmed: previous?.confirmed ?? confirmed,
      receipt: previous?.receipt ?? receipt,
    });
  }
  const orders = [...purchases.values()];
  const check = await verifyReceiptBatch(session, orders, orders, receiptRead.mapping.fallback);
  if (check.kind !== 'verified') return check;
  for (const target of targets) {
    if ('orderId' in target) target.confirmed = purchases.get(target.orderId)?.confirmed;
  }
  return {
    kind: 'batch',
    receipts: items.map(({ receipt }) => receipt?.receiptRef ?? null),
    recheckRef: reversalReceiptLinks.issue(session, owner.userId.value, { targets }),
  };
}

const statementBatchRead = {
  path: '/v1/rewards/me/purchase/statements',
  item: z.strictObject({ orderId: purchaseOrderId, statement: statementTotals.nullable() }),
  fallback: 'دریافت صورت‌حساب‌های خرید انجام نشد.',
};

export async function refreshHistoryStatements(
  session: WebSession,
  form: FormData,
): Promise<PurchaseStatementsResult> {
  const result = await readHistoryBatch(session, form, statementBatchRead);
  if (result.kind !== 'batch') return result;
  return {
    kind: 'batch',
    statements: result.items.map(({ statement }) =>
      statement ? { kind: 'found', totals: statement } : { kind: 'missing' },
    ),
  };
}

export async function refreshHistoryOutcomes(
  session: WebSession,
  form: FormData,
): Promise<PurchaseOutcomesResult> {
  const result = await readHistoryBatch(session, form, {
    path: '/v1/rewards/me/purchase/outcomes/batch',
    item: z.strictObject({ orderId: purchaseOrderId, outcome: purchaseOutcome.nullable() }),
    fallback: 'دریافت نتیجهٔ امتیاز خریدها انجام نشد.',
  });
  if (result.kind !== 'batch') return result;
  return {
    kind: 'batch',
    outcomes: result.items.map(({ outcome }) => purchaseOutcomeRow(outcome)),
  };
}

export async function lookupHistoryPurchase(
  session: WebSession,
  form: FormData,
): Promise<(PurchaseMatch & { purchaseReturn?: string }) | HistoryReadFailure> {
  const target = historyOrder(session, form);
  if (target.kind !== 'order') return target;
  const evidence = await readPurchaseEvidence(session, { orderId: target.orderId });
  const match = resolvePurchaseLookup(session, evidence);
  if (!('detail' in match) || !target.position) return match;
  const href = pageHref(session, '/rewards#recent-grants', {
    history: PURCHASE_HISTORY,
    personalPage: target.position,
  });
  return { ...match, purchaseReturn: signPurchaseReturn(session, href) };
}

export async function readPurchaseHistory(form: FormData): Promise<PurchaseHistoryResult> {
  const session = await currentSession();
  const actor = historyActor(session, form, 'continuation');
  if (!session || !actor) return { kind: 'forbidden' };
  const filter = historyFilter.safeParse(form.getAll('compensatedOnly'));
  if (!filter.success) return { kind: 'forbidden' };
  const compensatedOnly = filter.data[0] === 'true';
  const secret = webServerEnv().WEB_SESSION_SECRET;
  const continuation = form.get('continuation');
  let cursor: string | null = null;
  if (continuation !== null) {
    if (typeof continuation !== 'string' || form.getAll('continuation').length !== 1)
      return { kind: 'stale' };
    const position = openHistoryPosition(session, actor, continuation);
    if (!position || position.compensatedOnly !== compensatedOnly) return { kind: 'stale' };
    cursor = position.cursor;
  }

  const reply = await writeThroughGateway(session, {
    method: 'POST',
    path: '/v1/rewards/me/purchase/history',
    idempotency: 'NONE',
    body: {
      limit: historyLimit,
      sortDir: historySortDir,
      ...(compensatedOnly && { compensatedOnly }),
      ...(cursor && { cursor }),
    },
    schema: historyResponse,
    mapping: { paths: {}, fallback: 'دریافت سابقهٔ آزمایشی خرید انجام نشد.' },
  });
  if (personalReadDenied(reply)) return { kind: 'forbidden' };
  if (reply.kind === 'INVALID') return { kind: 'stale' };
  if (reply.kind !== 'CREATED') return { kind: 'unavailable' };
  const { items, nextCursor } = reply.data;
  // The owner filters before pagination. Dropping rows locally would hide a broken page.
  if (
    items.some(
      (item) => item.orderId === cursor || (compensatedOnly && item.compensationPoints === '0'),
    )
  )
    return { kind: 'unavailable' };
  // The last order ID doubles as the upstream cursor. Never return it to the browser.
  const suffixLength = 6;
  const signPosition = (boundary: string | null): string => {
    const sealed = seal({ actor, compensatedOnly, cursor: boundary, fromFirst: !cursor }, secret);
    return signPayload(session, historyPurpose, { sealed }, purchaseLinkSeconds);
  };
  // Keep the original cursor's expiry even when the row or award is read again.
  const position = continuation ?? signPosition(null);
  // Reloading the same cursor can return a different set of orders.
  const pageId = randomUUID();
  return {
    kind: 'page',
    items: items.map(({ orderId, ...totals }) => ({
      ...totals,
      suffix: orderId.slice(-suffixLength),
      refreshRef: signPayload(
        session,
        statementPurpose,
        { sealed: seal({ actor, orderId, position, pageId }, secret) },
        purchaseLinkSeconds,
      ),
    })),
    ...(nextCursor && { next: signPosition(nextCursor) }),
  };
}

export async function recheckPurchase(
  session: WebSession,
  token: unknown,
): Promise<
  LookupResult & {
    limit?: string;
    outstandingStatus?: OutstandingStatus;
    outstandingCursor?: string;
  }
> {
  const link =
    verifyPayload(session, recheckPurpose, token, recheckLink) ??
    verifyPayload(session, recheckPurpose, token, postedRecheckLink);
  if (!link) return { lookup: 'stale' };
  const { limit, outstandingStatus, outstandingCursor } = link;
  // The page link may expire before the form. Keep its original signature and expiry.
  if (outstandingCursor !== undefined) {
    const continuation = verifyPayload(
      session,
      outstandingPurpose,
      outstandingCursor,
      outstandingLink,
    );
    if (!continuation || continuation.outstandingStatus !== outstandingStatus)
      return { lookup: 'stale' };
  }
  const purpose = detailPurpose(link);
  const page = {
    ...(limit !== undefined && { limit: String(limit) }),
    ...(outstandingStatus && { outstandingStatus }),
    ...(outstandingCursor !== undefined && { outstandingCursor }),
  };
  if ('detail' in link) {
    // The detail GET resolves all current grants from one owned grant. Keep its original expiry.
    if (!verifyPayload(session, purpose, link.detail, purchaseLink)) return { lookup: 'stale' };
    if (!rewardOwner(session)) return { lookup: 'unavailable' };
    return { ...page, detail: link.detail };
  }
  const { evaluationRef, evaluatedAt } = link;
  const evidence = await readPurchaseEvidence(session, { evaluationRef, evaluatedAt });
  return { ...page, ...purchaseLookupResult(session, evidence, purpose) };
}

function purchaseLookupResult(
  session: WebSession,
  evidence: PurchaseEvidence,
  purpose = purchasePurpose,
): LookupResult {
  const result = resolvePurchaseLookup(session, evidence, purpose);
  // Manual lookups keep their generic error. A history read must also clear rows on denial.
  if ('kind' in result)
    return { lookup: result.kind === 'forbidden' ? 'unavailable' : result.kind };
  return result;
}

type PurchaseQuery = { orderId: string } | z.infer<typeof evaluationLookup>;
type PurchaseEvidence =
  | { kind: 'posted'; grantId: string }
  | { kind: 'evaluated'; notice: z.infer<typeof evaluationNotice>; userId: string }
  | { kind: 'missing' | 'forbidden' | 'unavailable' };

async function readPurchaseEvidence(
  session: WebSession,
  body: PurchaseQuery,
): Promise<PurchaseEvidence> {
  const evidence = await requestPurchaseEvidence(session, body);
  return evidence.kind === 'temporary' ? { kind: 'unavailable' } : evidence;
}

async function requestPurchaseEvidence(
  session: WebSession,
  body: PurchaseQuery,
): Promise<PurchaseEvidence | { kind: 'temporary' }> {
  const owner = rewardOwner(session);
  if (!owner) return { kind: 'forbidden' };
  // This read uses POST solely to keep purchase references out of request URLs.
  const reply = await writeThroughGateway(session, {
    method: 'POST',
    path: '/v1/rewards/me/purchase/lookup?includeReservedPoints=true',
    idempotency: 'NONE',
    body,
    // The writer normally folds invalid 2xx replies into UNKNOWN_OUTCOME alongside 5xx.
    // For this read, discard foreign or invalid evidence without offering a retry.
    schema: z
      .union([
        // Posted grants re-read the reversal in detail. A reservation has no grant to open.
        z.strictObject({ ...owner, grantId: grantCursor, reversal: purchaseReversal.optional() }),
        z.object({ ...owner, grantId: z.null() }).strict(),
        evaluationNotice.safeExtend({ ...owner, grantId: z.null() }),
      ])
      .nullable()
      .catch(null),
    mapping: { paths: {}, fallback: 'جست‌وجوی امتیاز خرید انجام نشد.' },
  });
  if (personalReadDenied(reply)) return { kind: 'forbidden' };
  // The writer hides the status for 5xx and unproven refusals. This POST is read-only.
  // An inconclusive reply can only offer a fresh check, never authorize a detail.
  if (
    reply.kind === 'UNKNOWN_OUTCOME' ||
    (reply.kind === 'UNAVAILABLE' && isTemporaryPurchaseFailure(reply.status))
  ) {
    return { kind: 'temporary' };
  }
  if (reply.kind !== 'CREATED' || reply.data === null) return { kind: 'unavailable' };
  if (reply.data.grantId !== null) return { kind: 'posted', grantId: reply.data.grantId };
  if (!('evaluation' in reply.data)) return { kind: 'missing' };
  const { evaluation, outstandingRuleCount, outstandingPoints, reversal, userId } = reply.data;
  return {
    kind: 'evaluated',
    userId,
    notice: { evaluation, outstandingRuleCount, outstandingPoints, reversal },
  };
}

function resolvePurchaseLookup(
  session: WebSession,
  match: PurchaseEvidence,
  purpose = purchasePurpose,
): PurchaseMatch | { kind: 'missing' | 'forbidden' | 'unavailable' } {
  if (match.kind === 'posted') return { detail: purchaseToken(session, match.grantId, purpose) };
  if (match.kind !== 'evaluated') return match;
  const { notice, userId } = match;
  const padding = ' '.repeat(evaluationWidth - JSON.stringify(notice).length);
  const sealed = seal({ actor: userId, notice, padding }, webServerEnv().WEB_SESSION_SECRET);
  return {
    evaluation: signPayload(session, evaluationPurpose, { sealed }, evaluationSeconds),
  };
}

const grantDay = z.iso.date().refine((day) => !day.startsWith('0000-'));
const grantRange = z
  .object({
    grantedFrom: grantDay.optional(),
    grantedThrough: grantDay.optional(),
  })
  .strict()
  .refine(
    ({ grantedFrom, grantedThrough }) =>
      !grantedFrom || !grantedThrough || grantedFrom <= grantedThrough,
  );

export function comparisonRange(
  compareFrom: unknown,
  compareThrough: unknown,
): { compareFrom: string; compareThrough: string } | 'INVALID' | undefined {
  if (!compareFrom && !compareThrough) return undefined;
  const parsed = grantRange.safeParse({ grantedFrom: compareFrom, grantedThrough: compareThrough });
  if (!parsed.success || !parsed.data.grantedFrom || !parsed.data.grantedThrough) return 'INVALID';
  return { compareFrom: parsed.data.grantedFrom, compareThrough: parsed.data.grantedThrough };
}

const maxGrantBackSteps = 8;
const grantPosition = z.strictObject({
  cursor: grantCursor,
  previous: z.array(grantCursor.nullable()).max(maxGrantBackSteps),
});
type GrantPosition = z.infer<typeof grantPosition>;

function readGrantPosition(
  session: WebSession,
  scope: string,
  reference: string,
): GrantPosition | null {
  // Existing bookmarks have a single anchor and no authenticated path back.
  const legacy = grantCursor.safeParse(reference);
  if (legacy.success) return { cursor: legacy.data, previous: [] };
  const link = verifyPayload(session, scope, reference, comparisonReference);
  return link && open(link.sealed, webServerEnv().WEB_SESSION_SECRET, grantPosition);
}

function grantPageLinks(
  session: WebSession,
  scope: string,
  position: GrantPosition | undefined,
  nextCursor: string | undefined,
): Pick<MyRewards, 'nextCursor' | 'previousCursor'> {
  // Store only anchors, never nested tokens. Drop the oldest step at the bound.
  const link = (cursor: string, previous: GrantPosition['previous']): string =>
    signPayload(
      session,
      scope,
      { sealed: seal({ cursor, previous }, webServerEnv().WEB_SESSION_SECRET) },
      purchaseLinkSeconds,
    );
  const previous = position?.previous ?? [];
  const back = previous.at(-1);
  return {
    ...(back !== undefined && {
      previousCursor: back === null ? null : link(back, previous.slice(0, -1)),
    }),
    ...(nextCursor && {
      nextCursor: link(
        nextCursor,
        [...previous, position?.cursor ?? null].slice(-maxGrantBackSteps),
      ),
    }),
  };
}

type PurchaseRetry = { pair: string[] } | { review: string; reviewRef?: string };

type HistoryRead =
  | (ReadResult<MyRewards> & { retrySelection?: PurchaseRetry })
  | { kind: 'INVALID_HISTORY'; correlationId?: string }
  | { kind: 'INVALID_RANGE' };

function purchaseDetailSchema(owner: NonNullable<ReturnType<typeof rewardOwner>>) {
  return z
    .object({
      ...owner,
      totalPoints: z.number().int().nonnegative().max(maxTotalPoints),
      grossPoints: positiveCount,
      outstandingRuleCount: nonnegativeCount.optional(),
      outstandingPoints: nonnegativeCount.optional(),
      reservationShortfallPoints: nonnegativeCount.optional(),
      reservationExcessPoints: nonnegativeCount.optional(),
      reversal: purchaseReversal.optional(),
      grants: z.array(
        grant
          .extend({
            ...owner,
            id: grantCursor,
            triggerEvent: z.literal(purchaseTrigger),
            matchesEvaluation: z.boolean().optional(),
            matchesReservationPoints: z.boolean().optional(),
            reservedPoints: grant.shape.points.optional(),
          })
          .strict(),
      ),
    })
    .strict()
    .refine(({ grossPoints, grants, outstandingRuleCount, outstandingPoints }) => {
      if (!validOutstandingPoints(outstandingRuleCount, outstandingPoints)) return false;
      if (
        grants.some(
          ({ matchesEvaluation, matchesReservationPoints, reservedPoints, points }) =>
            (matchesReservationPoints !== undefined && matchesEvaluation !== true) ||
            (reservedPoints !== undefined &&
              matchesReservationPoints !== (points === reservedPoints)),
        )
      )
        return false;
      // Older responses may include only the count. Never infer a grant match from it.
      if (grants.some((row) => row.matchesEvaluation !== undefined)) {
        if (
          outstandingRuleCount === undefined ||
          grants.some((row) => row.matchesEvaluation === undefined)
        )
          return false;
        if (outstandingRuleCount === 0 && !grants.some((row) => row.matchesEvaluation))
          return false;
      }
      const ids = new Set(grants.map((row) => row.id));
      return (
        ids.size === grants.length &&
        grants.reduce((sum, row) => sum + row.points, 0) === grossPoints
      );
    })
    .refine(({ grants, reservationShortfallPoints, reservationExcessPoints }) => {
      if (reservationShortfallPoints === undefined && reservationExcessPoints === undefined)
        return true;
      if (reservationShortfallPoints === undefined || reservationExcessPoints === undefined)
        return false;

      // Only posted matches contribute. Opposite differences must never cancel out.
      let matched = false;
      let shortfall = 0;
      let excess = 0;
      for (const { matchesEvaluation, points, reservedPoints } of grants) {
        if (!matchesEvaluation) continue;
        if (reservedPoints === undefined) return false;
        matched = true;
        const difference = points - reservedPoints;
        if (difference < 0) shortfall -= difference;
        else excess += difference;
      }
      return (
        matched && shortfall === reservationShortfallPoints && excess === reservationExcessPoints
      );
    });
}

type PurchaseDetail = z.infer<ReturnType<typeof purchaseDetailSchema>>;

function reversedPurchaseSchema(owner: NonNullable<ReturnType<typeof personalPurchaseOwner>>) {
  const detail = purchaseDetailSchema(owner);
  const award = detail.shape.grants.element
    .extend({
      matchesEvaluation: z.literal(true),
      matchesReservationPoints: z.literal(true),
      compensationPoints: reversalGrant.shape.compensationPoints,
    })
    .refine(validCompensation);
  return detail.safeExtend({
    reversal: appliedReversal,
    outstandingRuleCount: nonnegativeCount,
    grants: z.array(award).nonempty(),
  });
}

type ReversedPurchase = z.infer<ReturnType<typeof reversedPurchaseSchema>>;
type ReversalDetailItem =
  | { kind: 'missing' }
  | { kind: 'same'; index: number }
  | {
      kind: 'found';
      reversal: ReversedPurchase['reversal'];
      outstandingRuleCount: number;
      outstandingPoints?: number;
      totals: PurchasePoints;
      grants: (Pick<
        ReversedPurchase['grants'][number],
        'points' | 'grantedAt' | 'matchesEvaluation' | 'matchesReservationPoints' | 'reservedPoints'
      > & { line: PurchasePoints })[];
    };

export type PurchaseReversalDetailsResult =
  | { kind: 'batch'; balance?: number; items: ReversalDetailItem[] }
  | { kind: 'invalid' | 'forbidden' | 'unavailable' };

export async function lookupPurchaseReversalDetails(
  session: WebSession,
  references: readonly unknown[],
): Promise<PurchaseReversalDetailsResult> {
  const owner = personalPurchaseOwner(session);
  if (!owner) return { kind: 'forbidden' };
  if (!references.length || references.length > reversalLookupLimit) return { kind: 'invalid' };
  const targets: z.infer<typeof reversalDetailTarget>[] = [];
  for (const reference of references) {
    if (typeof reference !== 'string') return { kind: 'invalid' };
    const link = reversalDetailLinks.read(session, owner.userId, reference);
    if (
      !link ||
      (targets.length && targets[0]?.batchId !== link.target.batchId) ||
      targets.some((row) => row.reversalId === link.target.reversalId)
    )
      return { kind: 'invalid' };
    targets.push(link.target);
  }

  const reply = await writeThroughGateway(session, {
    method: 'POST',
    path: '/v1/rewards/me/purchase/reversals/details?includeReservedPoints=true',
    idempotency: 'NONE',
    body: { reversalIds: targets.map((target) => target.reversalId) },
    schema: z.strictObject({
      ...owner,
      items: z
        .array(
          z.union([
            missingReversal,
            z.strictObject({ grantId: grantCursor, detail: reversedPurchaseSchema(owner) }),
          ]),
        )
        .length(targets.length),
    }),
    mapping: { paths: {}, fallback: 'دریافت جزئیات پاداش خرید انجام نشد.' },
  });
  if (personalReadDenied(reply)) return { kind: 'forbidden' };
  if (reply.kind === 'INVALID') return { kind: 'invalid' };
  if (reply.kind !== 'CREATED') return { kind: 'unavailable' };

  const purchases = new Map<string, { index: number; detail: ReversedPurchase }>();
  const seen = new Set<string>();
  const items: ReversalDetailItem[] = [];
  let balance: number | undefined;
  for (const [index, item] of reply.data.items.entries()) {
    if (item.grantId === null) {
      items.push({ kind: 'missing' });
      continue;
    }
    const { grantId, detail } = item;
    const target = targets[index];
    const awards = detail.grants.map(({ id, points, compensationPoints }) => ({
      grantId: id,
      points,
      compensationPoints,
    }));
    balance ??= detail.totalPoints;
    if (
      !target ||
      target.grantId !== grantId ||
      awards[0]?.grantId !== grantId ||
      grantSnapshot(awards) !== target.snapshot ||
      detail.totalPoints !== balance
    )
      return { kind: 'unavailable' };

    // Applied cases may share a purchase. Show its entire snapshot and offsets only once.
    const previous = purchases.get(grantId);
    if (previous) {
      if (!isDeepStrictEqual(previous.detail, detail)) return { kind: 'unavailable' };
      items.push({ kind: 'same', index: previous.index });
      continue;
    }
    for (const award of awards) {
      if (seen.has(award.grantId)) return { kind: 'unavailable' };
      seen.add(award.grantId);
    }
    purchases.set(grantId, { index, detail });
    const { totals, lines } = refundPoints(awards);
    items.push({
      kind: 'found',
      reversal: detail.reversal,
      outstandingRuleCount: detail.outstandingRuleCount,
      outstandingPoints: detail.outstandingPoints,
      totals,
      grants: detail.grants.map(
        (
          { points, grantedAt, matchesEvaluation, matchesReservationPoints, reservedPoints },
          i,
        ) => ({
          points,
          grantedAt,
          matchesEvaluation,
          matchesReservationPoints,
          reservedPoints,
          line: lines[i]!,
        }),
      ),
    });
  }
  return { kind: 'batch', ...(balance !== undefined && { balance }), items };
}

export type PurchaseReversalStatementResult =
  | { kind: 'found'; totals: StatementTotals }
  | { kind: 'more'; recheckRef: string }
  | HistoryReadFailure;

// Statement lines carry private references, not grant IDs. Compare the full set
// of original/offset pairs with multiplicity, independent of presentation order.
function statementAmounts(lines: PurchasePoints[]): string[] {
  return lines
    .map(
      ({ originalPoints, compensationPoints }) =>
        originalPoints + ':' + (compensationPoints ?? '0'),
    )
    .sort();
}

export async function readPurchaseReversalStatement(
  session: WebSession,
  reference: string,
  continuation?: string,
): Promise<PurchaseReversalStatementResult> {
  const owner = purchaseStatementOwner(session);
  if (!owner) return { kind: 'forbidden' };
  const target = reversalDetailLinks.read(session, owner.userId, reference)?.target;
  if (!target) return { kind: 'invalid' };
  let after: string | undefined;
  if (continuation !== undefined) {
    const page = reversalStatementPages.read(session, owner.userId, continuation)?.target;
    if (!page || page.source !== purchaseSelectionDigest(reference)) return { kind: 'invalid' };
    after = page.after;
  }

  // The signed selection binds the original awards. Offsets can arrive later,
  // so recheck the posted reversal on every read, including retries.
  const details = await lookupPurchaseReversalDetails(session, [reference]);
  if (details.kind !== 'batch') return details;
  const item = details.items[0];
  if (item?.kind === 'missing') return item;
  if (item?.kind !== 'found') return { kind: 'unavailable' };
  let orderId: string | undefined;
  const result = await readPurchaseSources(session, owner, after, (rewards) => {
    const match = matchReversalOrder(rewards, target);
    if (match.kind === 'resolved') orderId = match.orderId;
    return match.kind;
  });
  if (result.kind === 'more')
    return {
      kind: 'more',
      recheckRef: reversalStatementPages.issue(session, owner.userId.value, {
        source: purchaseSelectionDigest(reference),
        after: result.after,
      }),
    };
  if (result.kind !== 'resolved') return result;
  if (!orderId) return { kind: 'unavailable' };
  const statement = await lookupPurchaseStatement(session, orderId, 'breakdown');
  if (statement.kind !== 'found') return statement;
  const awards = item.grants.map(({ line }) => line);
  if (
    !statement.lines ||
    !isDeepStrictEqual(statementAmounts(awards), statementAmounts(statement.lines))
  )
    return { kind: 'unavailable' };
  return { kind: 'found', totals: statement.totals };
}

function anchoredGrant(
  detail: PurchaseDetail,
  grantId: string,
): PurchaseDetail['grants'][number] | undefined {
  return detail.grants.find(
    (row) => row.id === grantId && (!detail.reversal || row.matchesEvaluation),
  );
}

function readGrantPurchase(
  session: WebSession,
  owner: NonNullable<ReturnType<typeof rewardOwner>>,
  link: z.infer<typeof purchaseLink>,
) {
  const detailSchema = purchaseDetailSchema(owner).refine(
    (detail) => !!anchoredGrant(detail, link.grantId),
  );
  return readFromGateway(
    session,
    '/v1/rewards/me/purchase?' + new URLSearchParams({ ...link, includeReservedPoints: 'true' }),
    detailSchema,
  );
}

type SelectedGrant = Pick<
  PurchaseGroup['grants'][number],
  'points' | 'grantedAt' | 'matchesEvaluation' | 'matchesReservationPoints' | 'reservedPoints'
> & { purchaseNumber: number; grantNumber: number; statementHandle?: string };

export type PurchaseDetailsResult =
  | {
      kind: 'batch';
      balance: number;
      purchases: { purchaseNumber: number; grossPoints: number; outstandingPoints?: number }[];
      items: SelectedGrant[];
    }
  | { kind: 'invalid' | 'forbidden' | 'unavailable' };

function readSelectedGrants(
  session: WebSession,
  owner: NonNullable<ReturnType<typeof personalPurchaseOwner>>,
  grantIds: string[],
) {
  return writeThroughGateway(session, {
    method: 'POST',
    path: '/v1/rewards/me/purchase/details?includeReservedPoints=true',
    idempotency: 'NONE',
    body: { grantIds },
    schema: z.strictObject({
      ...owner,
      items: z
        .array(z.strictObject({ grantId: grantCursor, detail: purchaseDetailSchema(owner) }))
        .length(grantIds.length),
    }),
    mapping: { paths: {}, fallback: 'بررسی پاداش‌های خرید انجام نشد.' },
  });
}

function detailSnapshot(detail: PurchaseDetail): string {
  return grantSnapshot(detail.grants.map(({ id, points }) => ({ grantId: id, points })));
}

export async function readGrantStatement(
  session: WebSession,
  grantHandle: string,
  statementHandle: string,
): Promise<PurchaseStatementResult> {
  const owner = purchaseStatementOwner(session);
  if (!owner) return { kind: 'forbidden' };
  const target = purchaseDetailLinks.read(session, owner.userId, grantHandle)?.target;
  const proof = grantStatementLinks.read(session, owner.userId, statementHandle)?.target;
  if (!target?.orderId || !proof || proof.source !== purchaseSelectionDigest(grantHandle))
    return { kind: 'invalid' };

  // The order lookup can name a sibling. Recheck the selected grant itself and
  // its purchase membership, allowing compensation to change since selection.
  const { grantId, orderId } = target;
  const evidence = await readPurchaseEvidence(session, { orderId });
  if (evidence.kind === 'forbidden' || evidence.kind === 'unavailable') return evidence;
  if (evidence.kind !== 'posted') return { kind: 'missing' };
  const reply = await readSelectedGrants(session, owner, [grantId]);
  if (personalReadDenied(reply)) return { kind: 'forbidden' };
  if (reply.kind !== 'CREATED') return { kind: 'unavailable' };
  const item = reply.data.items[0];
  if (item?.grantId !== grantId) return { kind: 'unavailable' };
  const { detail } = item;
  const grant = anchoredGrant(detail, grantId);
  if (
    !grant ||
    grant.grantedAt !== target.grantedAt ||
    !detail.grants.some((row) => row.id === evidence.grantId) ||
    detailSnapshot(detail) !== proof.snapshot
  )
    return { kind: 'unavailable' };
  const statement = await lookupPurchaseStatement(session, orderId);
  if (statement.kind === 'found' && statement.totals.originalPoints !== String(detail.grossPoints))
    return { kind: 'unavailable' };
  return statement;
}

export async function lookupPurchaseDetails(
  session: WebSession,
  references: readonly unknown[],
): Promise<PurchaseDetailsResult> {
  const owner = personalPurchaseOwner(session);
  if (!owner) return { kind: 'forbidden' };
  if (!references.length || references.length > PURCHASE_DETAIL_LIMIT) return { kind: 'invalid' };
  const targets: z.infer<typeof purchaseDetailTarget>[] = [];
  for (const reference of references) {
    if (typeof reference !== 'string') return { kind: 'invalid' };
    const link = purchaseDetailLinks.read(session, owner.userId, reference);
    if (
      !link ||
      (targets.length && targets[0]?.batchId !== link.target.batchId) ||
      targets.some((row) => row.grantId === link.target.grantId)
    )
      return { kind: 'invalid' };
    targets.push(link.target);
  }

  const reply = await readSelectedGrants(
    session,
    owner,
    targets.map((target) => target.grantId),
  );
  if (personalReadDenied(reply)) return { kind: 'forbidden' };
  if (reply.kind === 'INVALID') return { kind: 'invalid' };
  if (reply.kind !== 'CREATED') return { kind: 'unavailable' };

  const balance = reply.data.items[0]?.detail.totalPoints;
  if (balance === undefined) return { kind: 'unavailable' };
  const purchases = new Map<number, PurchaseDetail>();
  const seen = new Set<string>();
  const items: SelectedGrant[] = [];
  for (const [index, { grantId, detail }] of reply.data.items.entries()) {
    const target = targets[index];
    const reference = references[index];
    const grant = anchoredGrant(detail, grantId);
    if (
      !target ||
      typeof reference !== 'string' ||
      target.grantId !== grantId ||
      !grant ||
      grant.points !== target.points ||
      grant.grantedAt !== target.grantedAt ||
      detail.totalPoints !== balance
    )
      return { kind: 'unavailable' };
    const { purchaseNumber, grantNumber } = target;
    const previous = purchases.get(purchaseNumber);
    if (previous) {
      // Siblings share the purchase snapshot. Only the selected grant's reversal may differ.
      if (
        !isDeepStrictEqual({ ...previous, reversal: undefined }, { ...detail, reversal: undefined })
      )
        return { kind: 'unavailable' };
    } else {
      for (const row of detail.grants) {
        if (seen.has(row.id)) return { kind: 'unavailable' };
        seen.add(row.id);
      }
      purchases.set(purchaseNumber, detail);
    }
    const { points, grantedAt, matchesEvaluation, matchesReservationPoints, reservedPoints } =
      grant;
    items.push({
      purchaseNumber,
      grantNumber,
      points,
      grantedAt,
      matchesEvaluation,
      matchesReservationPoints,
      reservedPoints,
      ...(target.orderId &&
        purchaseStatementsEnabled(session) && {
          statementHandle: grantStatementLinks.issue(session, owner.userId.value, {
            source: purchaseSelectionDigest(reference),
            snapshot: detailSnapshot(detail),
          }),
        }),
    });
  }
  return {
    kind: 'batch',
    balance,
    purchases: Array.from(purchases, ([purchaseNumber, { grossPoints, outstandingPoints }]) => ({
      purchaseNumber,
      grossPoints,
      outstandingPoints,
    })),
    items,
  };
}

export async function fetchMyRewards(
  session: WebSession,
  requestedLimit?: number,
  requestedCursor?: string | string[],
  history?: string | string[],
  detail?: string | string[],
  range: {
    grantedFrom?: string | string[] | undefined;
    grantedThrough?: string | string[] | undefined;
  } = {},
  rule?: string | string[],
  outstandingCursor?: string | string[],
  discrepancy?: string | string[],
  outstandingStatus?: string | string[],
  comparison?: ReturnType<typeof comparisonRange>,
  review?: string | string[],
  reversalRef?: string | string[],
  pair?: string | string[],
  reviewRef?: string | string[],
): Promise<HistoryRead> {
  const owner = rewardOwner(session);
  if (!owner) return { kind: 'FORBIDDEN' };
  if (reversalRef !== undefined && typeof detail !== 'string') return { kind: 'INVALID_HISTORY' };
  if (
    reviewRef !== undefined &&
    (review === undefined || detail !== undefined || typeof reviewRef !== 'string')
  )
    return { kind: 'INVALID_HISTORY' };
  const dates = grantRange.safeParse(range);
  if (!dates.success) return { kind: detail === undefined ? 'INVALID_RANGE' : 'INVALID_HISTORY' };
  const { grantedFrom, grantedThrough } = dates.data;
  if ((grantedFrom || grantedThrough) && history !== PURCHASE_HISTORY)
    return { kind: 'INVALID_RANGE' };
  if (history !== undefined && history !== PURCHASE_HISTORY) return { kind: 'INVALID_HISTORY' };
  const purchases = history === PURCHASE_HISTORY;
  if (
    pair !== undefined &&
    (!purchases ||
      detail !== undefined ||
      review !== undefined ||
      comparison === 'INVALID' ||
      !Array.isArray(pair) ||
      pair.length !== 2)
  )
    return { kind: 'INVALID_HISTORY' };
  if (
    review !== undefined &&
    (!purchases || typeof review !== 'string' || comparison === 'INVALID')
  )
    return { kind: 'INVALID_HISTORY' };
  if (discrepancy !== undefined && (!purchases || !isPurchaseDiscrepancy(discrepancy)))
    return { kind: 'INVALID_HISTORY' };
  const selected =
    purchases && typeof rule === 'string'
      ? verifyPayload(session, rulePurpose, rule, purchaseLink)
      : undefined;
  if (rule !== undefined && (typeof rule !== 'string' || !selected))
    return { kind: 'INVALID_HISTORY' };
  const expanded = requestedLimit !== undefined;
  if (
    expanded &&
    (!Number.isInteger(requestedLimit) ||
      requestedLimit < 1 ||
      requestedLimit > EXPANDED_GRANT_LIMIT ||
      (!purchases && requestedLimit !== EXPANDED_GRANT_LIMIT))
  ) {
    return { kind: 'INVALID_HISTORY' };
  }
  if (requestedCursor !== undefined && (!expanded || typeof requestedCursor !== 'string')) {
    return { kind: 'INVALID_HISTORY' };
  }
  // The secondary comparison can be dismissed independently of the primary list.
  const filters = { rule, discrepancy, grantedFrom, grantedThrough };
  const pageScope =
    'reward-grant-page:' +
    JSON.stringify([owner.userId.value, session.issuedAt, history, requestedLimit, filters]);
  const position =
    requestedCursor === undefined
      ? undefined
      : readGrantPosition(session, pageScope, requestedCursor);
  if (position === null) return { kind: 'INVALID_HISTORY' };
  const cursor = position?.cursor;
  const canPageOutstanding =
    purchases && !cursor && !selected && !grantedFrom && !grantedThrough && !discrepancy;
  if (
    outstandingStatus !== undefined &&
    (!canPageOutstanding || !isOutstandingStatus(outstandingStatus))
  )
    return { kind: 'INVALID_HISTORY' };
  const continuation = canPageOutstanding
    ? verifyPayload(session, outstandingPurpose, outstandingCursor, outstandingLink)
    : null;
  if (
    outstandingCursor !== undefined &&
    (typeof outstandingCursor !== 'string' ||
      !continuation ||
      continuation.outstandingStatus !== outstandingStatus)
  )
    return { kind: 'INVALID_HISTORY' };
  if (detail !== undefined && comparison === 'INVALID') return { kind: 'INVALID_HISTORY' };
  const purpose = detailPurpose(
    { limit: requestedLimit, outstandingStatus, outstandingCursor },
    {
      cursor: requestedCursor,
      ...filters,
      ...(comparison !== 'INVALID' && comparison),
    },
  );
  const limit = requestedLimit ?? RECENT_GRANT_LIMIT;
  // Authenticate the original selections even when history is down. Check the
  // signed page against the live grants before using any position or evidence.
  const selectionScope = JSON.stringify([owner.userId.value, purpose]);
  const reviewScope = 'reward-reversal-review:' + selectionScope;
  const pairScope = 'reward-purchase-pair:' + selectionScope;
  const selection =
    review === undefined ? undefined : verifyPayload(session, reviewScope, review, reviewLink);
  if (review !== undefined && !selection) return { kind: 'INVALID_HISTORY' };
  const [first, second] = Array.isArray(pair)
    ? pair.map((token) => verifyPayload(session, pairScope, token, comparisonChoice))
    : [];
  if (pair !== undefined && (!first || !second || first.snapshot !== second.snapshot))
    return { kind: 'INVALID_HISTORY' };
  let priorEvidence: z.infer<typeof reviewSnapshot>['evidence'] | undefined;
  if (reviewRef !== undefined) {
    const ref = verifyPayload(
      session,
      reviewRefreshPurpose + review,
      reviewRef,
      comparisonReference,
    );
    const prior = ref && open(ref.sealed, webServerEnv().WEB_SESSION_SECRET, reviewSnapshot);
    if (!prior) return { kind: 'INVALID_HISTORY' };
    priorEvidence = prior.evidence;
  }
  // The detail and its refresh reference must not travel between review batches.
  const detailScope =
    review === undefined
      ? purpose
      : 'reward-reviewed-purchase:' + JSON.stringify([owner.userId.value, purpose, review]);
  // Validate both user-supplied links before any history read or retry link.
  const requestedLink =
    detail !== undefined && purchases && verifyPayload(session, detailScope, detail, purchaseLink);
  if (detail !== undefined && !requestedLink) return { kind: 'INVALID_HISTORY' };
  const reversalScope =
    'reward-reversal-comparison:' + JSON.stringify([owner.userId.value, detail]);
  let previousReversal: z.infer<typeof purchaseReversal> | undefined;
  if (reversalRef !== undefined) {
    const ref = verifyPayload(session, reversalScope, reversalRef, comparisonReference);
    if (!ref) return { kind: 'INVALID_HISTORY' };
    const snapshot = open(ref.sealed, webServerEnv().WEB_SESSION_SECRET, reversalSnapshot);
    if (!snapshot) return { kind: 'INVALID_HISTORY' };
    previousReversal = snapshot.reversal;
  }
  const readDetail = async (
    token: string | string[],
    comparedIds?: Set<string>,
    reviewedRows?: readonly { id: string; sourceReference: unknown }[],
  ): Promise<HistoryRead> => {
    const link =
      token === detail ? requestedLink : verifyPayload(session, detailScope, token, purchaseLink);
    if (!link) return { kind: 'INVALID_HISTORY' };
    const result = await readGrantPurchase(session, owner, link);
    if (result.kind === 'UNAVAILABLE' && result.status === 400)
      return { kind: 'INVALID_HISTORY', correlationId: result.correlationId };
    if (result.kind !== 'OK') return result;
    const { totalPoints, grossPoints, outstandingRuleCount, outstandingPoints, grants } =
      result.data;
    // Detail may include grants outside the filters. Every visible grant must
    // still be on exactly the purchase to which the history assigned it.
    if (reviewedRows) {
      const anchor = reviewedRows.find(({ id }) => id === link.grantId);
      const ids = new Set(grants.map(({ id }) => id));
      if (
        reviewedRows.some(
          ({ id, sourceReference }) =>
            ids.has(id) !== (anchor?.sourceReference === sourceReference),
        )
      )
        return { kind: 'INVALID_HISTORY' };
    }
    // Filtered history signs the one grant for this rule on this purchase.
    // The rule filter itself may refer to a grant on another page.
    const selectedGrant = selected ? grants.find(({ id }) => id === link.grantId) : undefined;
    // Two distinct purchase details cannot share even one posted grant.
    if (comparedIds) {
      for (const { id } of grants) {
        if (comparedIds.has(id)) return { kind: 'INVALID_HISTORY' };
        comparedIds.add(id);
      }
    }
    const rewards = grants.map(({ points, grantedAt, triggerEvent }) => ({
      points,
      grantedAt,
      triggerEvent,
    }));
    return {
      kind: 'OK',
      data: {
        balance: totalPoints,
        rewards,
        ...(detail !== undefined &&
          result.data.reversal && {
            reversalRef: signReversal(session, reversalScope, result.data.reversal),
          }),
        purchaseGroups: [
          {
            subtotal: grossPoints,
            ...(selectedGrant && { selectedRulePoints: selectedGrant.points }),
            reversal: result.data.reversal,
            previousReversal,
            outstandingRuleCount,
            outstandingPoints,
            grants: grants.map(
              ({
                id,
                points,
                grantedAt,
                matchesEvaluation,
                matchesReservationPoints,
                reservedPoints,
              }) => ({
                points,
                grantedAt,
                matchesEvaluation,
                matchesReservationPoints,
                reservedPoints,
                ruleToken: purchaseRuleToken(session, id),
              }),
            ),
          },
        ],
      },
    };
  };
  // A reviewed detail must also match the current signed history page.
  if (detail !== undefined && review === undefined) return readDetail(detail);
  const schema = z
    .object({
      balance: z
        .object({ ...owner, totalPoints: z.number().int().nonnegative().max(maxTotalPoints) })
        .nullable(),
      nextOutstandingCursor: canPageOutstanding
        ? outstandingCursorSchema.optional()
        : z.never().optional(),
      outstandingSummary: purchases
        ? z
            .strictObject({
              ...owner,
              triggerEvent: z.literal(purchaseTrigger),
              orderCount: nonnegativeCount,
              outstandingPoints: nonnegativeCount.nullable(),
            })
            .optional()
        : z.never().optional(),
      outstandingPurchases: canPageOutstanding
        ? z
            .array(
              z
                .object({
                  ...owner,
                  triggerEvent: z.literal(purchaseTrigger),
                  outcome: z.literal('EVALUATED'),
                  evaluatedAt: utcInstant,
                  outstandingRuleCount: positiveCount,
                  matchedGrantId: grantCursor.nullable(),
                  evaluationRef: evaluationRef.optional(),
                })
                .strict(),
            )
            .max(maxOutstandingPurchases)
            .optional()
        : z.never().optional(),
      purchaseSummary: z
        .object({
          ...owner,
          triggerEvent: z.literal(purchaseTrigger),
          grossPoints: nonnegativeCount,
          orderCount: nonnegativeCount,
          byRule: z.array(ruleSubtotal),
        })
        .optional(),
      rewards: z.array(
        grant.extend({
          ...owner,
          id: purchases ? grantCursor : z.string().regex(/^\S+$/u),
          ruleId: selected ? z.string().min(1) : z.unknown(),
          sourceReference: purchases ? z.string().regex(/^\S+$/u) : z.unknown(),
        }),
      ),
      nextCursor: grantCursor.optional(),
    })
    .refine(
      ({
        balance,
        rewards,
        nextCursor,
        purchaseSummary,
        outstandingSummary,
        outstandingPurchases,
        nextOutstandingCursor,
      }) => {
        if ((continuation || outstandingStatus) && !outstandingPurchases) return false;
        if (outstandingSummary) {
          const { orderCount, outstandingPoints } = outstandingSummary;
          const visible = outstandingPurchases?.length ?? 0;
          const unseen = orderCount - visible;
          // Totals cover both statuses. A continuation anchor may already have posted.
          if (
            unseen < Number(!!nextOutstandingCursor) ||
            (outstandingPurchases &&
              !outstandingStatus &&
              !continuation &&
              !nextOutstandingCursor &&
              unseen !== 0)
          )
            return false;
          const visibleRules =
            outstandingPurchases?.reduce((sum, row) => sum + row.outstandingRuleCount, 0) ?? 0;
          if (orderCount === 0 && outstandingPoints !== 0) return false;
          if (
            outstandingPoints !== null &&
            (outstandingPoints < visibleRules + unseen ||
              (unseen === 0 && !validOutstandingPoints(visibleRules, outstandingPoints)))
          )
            return false;
        }
        if (
          nextOutstandingCursor &&
          (outstandingPurchases?.length !== maxOutstandingPurchases ||
            nextOutstandingCursor === continuation?.cursor)
        )
          return false;
        if (purchases !== (purchaseSummary !== undefined)) return false;
        // The first appearance of each order is its newest matching grant.
        // Later rows may belong to any of the orders already on this page.
        const heads = new Map<unknown, string>();
        if (purchases) {
          for (const { sourceReference, id } of rewards) {
            if (!heads.has(sourceReference)) heads.set(sourceReference, id);
          }
        }
        const size = purchases ? heads.size : rewards.length;
        if (size > limit) return false;
        if (nextCursor !== undefined) {
          const last = purchases ? [...heads.values()].at(-1) : rewards.at(-1)?.id;
          if (size !== limit || last !== nextCursor) return false;
        }
        if (!balance && rewards.length > 0) return false;
        const ids = new Set(rewards.map(({ id }) => id));
        if (ids.size !== rewards.length || (cursor && ids.has(cursor))) return false;
        if (position?.previous.some((anchor) => anchor !== null && ids.has(anchor))) return false;
        // Purchase reversals debit the net balance while preserving the original grants.
        if (!purchaseSummary) return true;
        if (rewards.some((row) => row.triggerEvent !== purchaseTrigger)) return false;
        if (
          (grantedFrom || grantedThrough) &&
          rewards.some(({ grantedAt }) => {
            const day = localDateFromIso(grantedAt);
            return (grantedFrom && day < grantedFrom) || (grantedThrough && day > grantedThrough);
          })
        )
          return false;
        const { grossPoints, orderCount, byRule } = purchaseSummary;
        const anchors = new Set<string>();
        let previousTime = Infinity;
        const references = new Set<string>();
        for (const { evaluatedAt, matchedGrantId, evaluationRef } of outstandingPurchases ?? []) {
          if (outstandingStatus === 'unposted' && (matchedGrantId !== null || !evaluationRef))
            return false;
          if (outstandingStatus === 'partial' && matchedGrantId === null) return false;
          const time = Date.parse(evaluatedAt);
          if (time > previousTime) return false;
          previousTime = time;
          if (evaluationRef) {
            if (
              matchedGrantId ||
              references.has(evaluationRef) ||
              new Date(time).toISOString() !== evaluatedAt
            )
              return false;
            references.add(evaluationRef);
          }
          if (matchedGrantId === null) continue;
          if (!balance || anchors.has(matchedGrantId) || (!nextCursor && !ids.has(matchedGrantId)))
            return false;
          anchors.add(matchedGrantId);
        }
        if (anchors.size > orderCount) return false;
        if (new Set(byRule.map((row) => row.ruleGrantId)).size !== byRule.length) return false;
        if (
          selected &&
          (byRule.length !== (orderCount ? 1 : 0) ||
            (orderCount &&
              (byRule[0]?.ruleGrantId !== selected.grantId ||
                byRule[0].grantCount !== orderCount)) ||
            rewards.length !== heads.size ||
            rewards.some((row) => row.ruleId !== rewards[0]?.ruleId))
        )
          return false;
        let totalPoints = 0;
        let totalGrants = 0;
        let previousPoints = grossPoints;
        for (const rule of byRule) {
          if (
            rule.grantCount > orderCount ||
            rule.grossPoints < rule.grantCount ||
            rule.grossPoints > rule.grantCount * maxGrantPoints ||
            rule.grossPoints > previousPoints
          )
            return false;
          previousPoints = rule.grossPoints;
          totalPoints += rule.grossPoints;
          totalGrants += rule.grantCount;
        }
        if (totalPoints !== grossPoints || totalGrants < orderCount) return false;
        const recentPoints = rewards.reduce((sum, { points }) => sum + points, 0);
        const orders = heads.size;
        if (!cursor && !nextCursor)
          return (
            grossPoints === recentPoints && orderCount === orders && totalGrants === rewards.length
          );
        // Every adjacent page needs another distinct order and at least one grant.
        const unseenPoints = grossPoints - recentPoints;
        const unseenGrants = totalGrants - rewards.length;
        return (
          !!balance &&
          orderCount - orders >= Number(!!cursor) + Number(!!nextCursor) &&
          unseenPoints >= unseenGrants &&
          unseenPoints <= unseenGrants * maxGrantPoints &&
          orderCount - orders <= unseenGrants
        );
      },
    );

  const path = '/v1/rewards/me';
  const query = new URLSearchParams();
  if (expanded) query.set('limit', String(limit));
  if (purchases) {
    query.set('triggerEvent', purchaseTrigger);
    query.set('includeReservedPoints', 'true');
  }
  if (discrepancy) query.set('discrepancy', discrepancy);
  if (grantedFrom) query.set('grantedFrom', grantedFrom);
  if (grantedThrough) query.set('grantedThrough', grantedThrough);
  if (selected) query.set('ruleGrantId', selected.grantId);
  if (cursor) query.set('cursor', cursor);
  if (outstandingStatus) query.set('outstandingStatus', outstandingStatus);
  if (continuation) query.set('outstandingCursor', continuation.cursor);
  const result = await readFromGateway(session, query.size ? `${path}?${query}` : path, schema);
  if (
    (cursor || selected || continuation) &&
    result.kind === 'UNAVAILABLE' &&
    result.status === 400
  )
    return { kind: 'INVALID_HISTORY', correlationId: result.correlationId };
  if (result.kind === 'UNAVAILABLE' && detail === undefined) {
    if (Array.isArray(pair)) return { ...result, retrySelection: { pair } };
    if (typeof review === 'string')
      return {
        ...result,
        retrySelection: { review, ...(typeof reviewRef === 'string' && { reviewRef }) },
      };
  }
  if (result.kind !== 'OK') return result;
  const {
    balance,
    rewards,
    nextCursor,
    purchaseSummary,
    outstandingPurchases,
    outstandingSummary,
  } = result.data;
  // Both comparisons and reviews depend on ordered purchase membership, even
  // when the same grant IDs appear in the same order after a regrouping.
  const snapshot =
    purchaseSummary && rewards.length
      ? createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
          .update(
            JSON.stringify([
              'rasta-web/purchase-page/v1',
              session.csrfToken,
              owner.organizationId.value,
              selectionScope,
              rewards.map(({ id, sourceReference }) => [id, sourceReference]),
            ]),
          )
          .digest('base64url')
      : undefined;
  const requestedSnapshot = selection?.snapshot ?? first?.snapshot;
  if (requestedSnapshot !== undefined && requestedSnapshot !== snapshot)
    return { kind: 'INVALID_HISTORY' };
  const purchaseGroups = purchaseSummary
    ? groupPurchases(
        session,
        detailScope,
        rewards,
        review === undefined && detail === undefined
          ? personalPurchaseOwner(session)?.userId.value
          : undefined,
      )
    : [];
  if (selection && selection.start >= purchaseGroups.length) return { kind: 'INVALID_HISTORY' };
  if (detail !== undefined && requestedLink) {
    // Outstanding purchases may be outside the visible history window.
    if (
      !rewards.some(({ id }) => id === requestedLink.grantId) &&
      !outstandingPurchases?.some(({ matchedGrantId }) => matchedGrantId === requestedLink.grantId)
    )
      return { kind: 'INVALID_HISTORY' };
    return readDetail(detail, undefined, rewards);
  }
  let purchaseComparison: PurchaseComparison | undefined;
  if (snapshot && purchaseGroups.length >= 2 && comparison !== 'INVALID') {
    const options = purchaseGroups.map((_, index) =>
      signPayload(session, pairScope, { index, snapshot }, purchaseLinkSeconds),
    );
    purchaseComparison = { options };
    if (first && second) {
      if (first.index === second.index) {
        purchaseComparison = { options, selected: 'DUPLICATE' };
      } else {
        const left = purchaseGroups[first.index]?.detailToken;
        const right = purchaseGroups[second.index]?.detailToken;
        if (!left || !right) return { kind: 'INVALID_HISTORY' };
        const ids = new Set<string>();
        const reads = await Promise.all([readDetail(left, ids), readDetail(right, ids)]);
        if (reads.some((read) => read.kind === 'FORBIDDEN')) return { kind: 'FORBIDDEN' };
        if (reads.some((read) => read.kind === 'INVALID_HISTORY'))
          return { kind: 'INVALID_HISTORY' };
        purchaseComparison = {
          options,
          selected: [first, second].map(({ index }, position) => {
            const read = reads[position];
            return {
              index,
              detail: read?.kind === 'OK' ? read.data.purchaseGroups?.[0] : undefined,
            };
          }),
        };
      }
    }
  } else if (pair !== undefined) return { kind: 'INVALID_HISTORY' };
  let reversalReview: ReversalReview | undefined;
  if (snapshot && purchaseGroups.length) {
    // Bind the batch to this ordered page and its filters. Only the position is readable.
    const sign = (start: number): string =>
      signPayload(session, reviewScope, { start, snapshot }, purchaseLinkSeconds);
    const start = selection?.start ?? 0;
    const batch = purchaseGroups.slice(start, start + reviewBatchSize);
    reversalReview = { start, size: batch.length, token: sign(start) };
    if (review !== undefined) {
      if (priorEvidence) {
        if (priorEvidence.length !== batch.length) return { kind: 'INVALID_HISTORY' };
        reversalReview = { ...reversalReview, priorEvidence };
      }
      const grantIds: string[] = [];
      for (const { detailToken } of batch) {
        const link = detailToken && verifyPayload(session, detailScope, detailToken, purchaseLink);
        if (!link || grantIds.includes(link.grantId)) return { kind: 'INVALID_HISTORY' };
        grantIds.push(link.grantId);
      }
      // This read-only POST keeps the signed selection's grant IDs out of URLs.
      const reply = await writeThroughGateway(session, {
        method: 'POST',
        path: '/v1/rewards/me/purchase/reversals',
        idempotency: 'NONE',
        body: { grantIds },
        schema: z.strictObject({
          ...owner,
          items: z
            .array(z.strictObject({ grantId: grantCursor, reversal: purchaseReversal.optional() }))
            .length(grantIds.length)
            .refine((items) => items.every(({ grantId }, index) => grantId === grantIds[index])),
        }),
        mapping: { paths: {}, fallback: 'بررسی برگشت تسویه انجام نشد.' },
      });
      if (reply.kind === 'FORBIDDEN') return { kind: 'FORBIDDEN' };
      if (reply.kind === 'INVALID') return { kind: 'INVALID_HISTORY' };
      // A bare ID can also mean an unknown grant. It cannot confirm absence of a reversal.
      const evidence: z.infer<typeof reviewEvidence>[] =
        reply.kind === 'CREATED'
          ? reply.data.items.map(({ reversal }) => reversal ?? 'UNAVAILABLE')
          : grantIds.map(() => 'UNAVAILABLE');
      const receiptOwner = purchaseStatementOwner(session);
      const orders = reviewedOrders.safeParse(
        batch.map(({ grants }, index) => ({
          orderId: rewards.find(({ id }) => id === grantIds[index])?.sourceReference,
          pointsDigest: grantPointsDigest(grants.map(({ points }) => points)),
          filtered: Boolean(selected || grantedFrom || grantedThrough),
        })),
      );
      reversalReview = {
        ...reversalReview,
        ...(start > 0 && { previous: sign(start - reviewBatchSize) }),
        ...(start + batch.length < purchaseGroups.length && { next: sign(start + batch.length) }),
        evidence,
        refreshRef: signReview(session, reviewRefreshPurpose + reversalReview.token, evidence),
        ...(receiptOwner &&
          orders.success && {
            receiptsHandle: purchaseReceiptsLinks.issue(
              session,
              receiptOwner.userId.value,
              orders.data,
            ),
          }),
      };
    }
  }
  const evaluationBatch =
    outstandingPurchases?.some((row) => row.evaluationRef) && personalPurchaseOwner(session)
      ? randomUUID()
      : undefined;
  return {
    kind: 'OK',
    data: {
      ...(reversalReview && { review: reversalReview }),
      ...(purchaseComparison && { purchaseComparison }),
      balance: balance?.totalPoints ?? null,
      ...(outstandingSummary && {
        outstandingSummary: {
          orderCount: outstandingSummary.orderCount,
          outstandingPoints: outstandingSummary.outstandingPoints,
        },
      }),
      ...(result.data.nextOutstandingCursor && {
        nextOutstandingCursor: signPayload(
          session,
          outstandingPurpose,
          { cursor: result.data.nextOutstandingCursor, outstandingStatus },
          purchaseLinkSeconds,
        ),
      }),
      ...(outstandingPurchases
        ? {
            outstandingPurchases: outstandingPurchases.map(
              ({ evaluatedAt, outstandingRuleCount, matchedGrantId, evaluationRef }) => {
                const row = { evaluatedAt, outstandingRuleCount };
                if (!matchedGrantId && !evaluationRef) return row;
                const detailToken =
                  matchedGrantId && purchaseToken(session, matchedGrantId, purpose);
                return {
                  ...row,
                  ...(evaluationBatch &&
                    !matchedGrantId &&
                    evaluationRef && {
                      lookupRef: evaluationLinks.issue(session, owner.userId.value, {
                        batchId: evaluationBatch,
                        evaluationRef,
                        evaluatedAt,
                      }),
                    }),
                  ...(matchedGrantId &&
                    detailToken && {
                      detailToken:
                        review === undefined
                          ? detailToken
                          : purchaseToken(session, matchedGrantId, detailScope),
                    }),
                  recheckToken: signPayload(
                    session,
                    recheckPurpose,
                    {
                      ...(detailToken ? { detail: detailToken } : { evaluationRef, evaluatedAt }),
                      limit: requestedLimit,
                      outstandingStatus,
                      ...(continuation && { outstandingCursor }),
                    },
                    purchaseLinkSeconds,
                  ),
                };
              },
            ),
          }
        : {}),
      ...(purchaseSummary
        ? {
            purchaseGroups,
            purchaseSummary: {
              grossPoints: purchaseSummary.grossPoints,
              orderCount: purchaseSummary.orderCount,
              byRule: purchaseSummary.byRule.map(({ ruleGrantId, grossPoints, grantCount }) => ({
                grossPoints,
                grantCount,
                ruleToken: purchaseRuleToken(session, ruleGrantId),
              })),
            },
          }
        : {}),
      ...(expanded
        ? grantPageLinks(session, pageScope, position, nextCursor)
        : nextCursor && { nextCursor }),
      rewards: rewards.map(({ points, grantedAt, triggerEvent }) => ({
        points,
        grantedAt,
        triggerEvent,
      })),
    },
  };
}

// ADR-047. Verify the explanation against the returned rule, never the recent facts page.
const dayMs = 24 * 60 * 60 * 1000;
const maxWindowDays = 366;
const maxWeight = 1000;
const maxPerWindow = 100_000;
const term = z.object({
  triggerEvent: participationTrigger,
  weight: z.number().int().positive().max(maxWeight),
  maxPerWindow: z.number().int().positive().max(maxPerWindow).nullable(),
});

// Platform configuration has no owner. Keep only scoring terms and version metadata.
const platformOnly = { organizationId: z.never().optional(), userId: z.never().optional() };
const participationVersion = z.object({
  ...platformOnly,
  version: z.int32().positive(),
  createdAt: utcInstant,
  windowDays: z.int().positive().max(maxWindowDays),
  contributions: z
    .array(term.extend(platformOnly))
    .min(1)
    .max(participationTrigger.options.length)
    .refine((items) => new Set(items.map((item) => item.triggerEvent)).size === items.length),
});

// The API identifies the version in force by position. Never guess from a reordered list.
export const participationRulesSchema = z.object({
  ...platformOnly,
  items: z.array(participationVersion).refine((items) =>
    items.every((rule, i) => {
      const previous = items[i - 1];
      return i === 0 || (previous !== undefined && rule.version < previous.version);
    }),
  ),
});

const count = z.int().nonnegative();
// The service returns count(*)::int per event. Their sum fits a safe integer.
const line = term.extend({ facts: z.int32().nonnegative(), counted: count, contribution: count });
// GET /me/participation defaults to the latest 25 facts, independently of grant history.
export const RECENT_PARTICIPATION_LIMIT = 25;
export const EXPANDED_PARTICIPATION_LIMIT = 100;
const recentFact = z.object({
  triggerEvent: participationTrigger,
  sourceReference: z.string().min(1),
  occurredAt: utcInstant,
  counted: z.boolean(),
  effect: count.max(maxWeight),
  // The API binds ownership on the envelope only. Refuse per-row overrides.
  organizationId: z.never().optional(),
  userId: z.never().optional(),
});

function validRecentFacts(
  facts: z.infer<typeof recentFact>[],
  breakdown: z.infer<typeof line>[],
  from: number,
  to: number,
): boolean {
  // The service applies caps oldest first, then returns the newest rows first.
  // The full count gives the newest ordinal even when history is truncated.
  const remaining = new Map(
    breakdown.map(({ triggerEvent, facts, counted, weight }) => [
      triggerEvent,
      { ordinal: facts, counted, weight },
    ]),
  );
  const seen = new Set<string>();
  let latest = to;
  for (const fact of facts) {
    const time = Date.parse(fact.occurredAt);
    const key = `${fact.triggerEvent}:${fact.sourceReference}`;
    if (time <= from || time > latest || seen.has(key)) return false;
    const row = remaining.get(fact.triggerEvent);
    if (!row || row.ordinal === 0) return false;
    const shouldCount = row.ordinal <= row.counted;
    if (fact.counted !== shouldCount) return false;
    if (fact.effect !== (fact.counted ? row.weight : 0)) return false;
    row.ordinal -= 1;
    seen.add(key);
    latest = time;
  }
  return true;
}

// A preview carries aggregates only. Reject any additional fields, including fact references.
export const participationPreviewScore = z.strictObject({
  status: z.literal('SCORED'),
  score: count,
  window: z.strictObject({ from: utcInstant, to: utcInstant }),
  breakdown: z.array(line.strict()).min(1).max(participationTrigger.options.length),
});

export function matchesParticipationScore(
  { window, score, breakdown }: z.infer<typeof participationPreviewScore>,
  asOf: string,
  rule: {
    windowDays: number;
    contributions: (Omit<z.infer<typeof term>, 'maxPerWindow'> & {
      maxPerWindow?: number | null;
    })[];
  },
): boolean {
  const start = Date.parse(window.from);
  const end = Date.parse(window.to);
  if (end !== Date.parse(asOf) || end - start !== rule.windowDays * dayMs) return false;
  const terms = new Map(rule.contributions.map((item) => [item.triggerEvent, item]));
  if (terms.size !== rule.contributions.length || terms.size !== breakdown.length) return false;
  let total = 0;
  for (const row of breakdown) {
    const expected = terms.get(row.triggerEvent);
    if (
      !expected ||
      expected.weight !== row.weight ||
      (expected.maxPerWindow ?? null) !== row.maxPerWindow
    )
      return false;
    terms.delete(row.triggerEvent);
    const counted = Math.min(row.facts, row.maxPerWindow ?? row.facts);
    if (row.counted !== counted || row.contribution !== counted * row.weight) return false;
    total += row.contribution;
  }
  return total === score;
}

const scored = z
  .object({
    status: z.literal('SCORED'),
    asOf: utcInstant,
    score: count,
    window: z.object({ from: utcInstant, to: utcInstant }),
    rule: z.object({
      windowDays: z.number().int().positive().max(maxWindowDays),
      contributions: z.array(term).min(1).max(participationTrigger.options.length),
    }),
    breakdown: z.array(line).min(1).max(participationTrigger.options.length),
    recentFacts: z.array(recentFact).max(RECENT_PARTICIPATION_LIMIT),
  })
  .refine(
    (data) =>
      matchesParticipationScore(data, data.asOf, data.rule) &&
      validRecentFacts(
        data.recentFacts,
        data.breakdown,
        Date.parse(data.window.from),
        Date.parse(data.window.to),
      ),
  );
const expandedScored = scored.safeExtend({
  recentFacts: z.array(recentFact).max(EXPANDED_PARTICIPATION_LIMIT),
});
const noRule = z.object({
  status: z.literal('NO_RULE'),
  asOf: utcInstant,
  score: z.null(),
  rule: z.null(),
  window: z.null(),
  breakdown: z.tuple([]),
  recentFacts: z.tuple([]),
});

type Participation =
  | { status: 'NO_RULE' }
  | (Pick<z.infer<typeof scored>, 'status' | 'score' | 'window' | 'breakdown'> & {
      recentFacts: Pick<
        z.infer<typeof recentFact>,
        'triggerEvent' | 'occurredAt' | 'counted' | 'effect'
      >[];
    });

export async function fetchMyParticipation(
  session: WebSession,
  requestedLimit?: typeof EXPANDED_PARTICIPATION_LIMIT,
): Promise<ReadResult<Participation>> {
  const owner = rewardOwner(session);
  if (!owner) return { kind: 'FORBIDDEN' };
  const expanded = requestedLimit === EXPANDED_PARTICIPATION_LIMIT;
  const path = expanded
    ? `/v1/rewards/me/participation?limit=${EXPANDED_PARTICIPATION_LIMIT}`
    : '/v1/rewards/me/participation';
  const schema = z
    .object({ ...owner, spendable: z.literal(false) })
    .and(z.discriminatedUnion('status', [noRule, expanded ? expandedScored : scored]));
  const result = await readFromGateway(session, path, schema);
  if (result.kind !== 'OK') return result;
  if (result.data.status === 'NO_RULE') return { kind: 'OK', data: { status: 'NO_RULE' } };
  const { status, score, window, breakdown, recentFacts } = result.data;
  return {
    kind: 'OK',
    data: {
      status,
      score,
      window,
      breakdown,
      recentFacts: recentFacts.map(({ triggerEvent, occurredAt, counted, effect }) => ({
        triggerEvent,
        occurredAt,
        counted,
        effect,
      })),
    },
  };
}

// ADR-047. Compare only against the recognition snapshot. The other two reads
// can straddle a grant or a change to the participation window.
const maxLevels = 50;
const maxBadges = 100;
const maxRecognitionName = 80;
const recognitionValue = count.max(maxTotalPoints);
const held = z.object({
  name: z.string().trim().min(1).max(maxRecognitionName),
  threshold: recognitionValue,
});
const badge = held.extend({ code: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/) });
const participationBasis = z.literal('PARTICIPATION_SCORE');
const pointsBasis = z.literal('REWARD_POINTS_CUMULATIVE');
const version = z.int().positive();
const noRecognition = z.object({
  status: z.literal('NO_RULE'),
  rule: z.null(),
  basis: z.null(),
  level: z.null(),
  badges: z.tuple([]),
});
const noBasis = noRecognition.extend({
  status: z.literal('NO_BASIS'),
  rule: z.object({ version, basis: participationBasis }),
  basis: z.object({
    kind: participationBasis,
    value: z.null(),
    participationRuleVersion: z.null(),
  }),
});
const evaluated = z
  .object({
    status: z.literal('EVALUATED'),
    rule: z.object({ version, basis: z.union([participationBasis, pointsBasis]) }),
    basis: z.discriminatedUnion('kind', [
      z.object({
        kind: participationBasis,
        value: recognitionValue,
        participationRuleVersion: version,
      }),
      z.object({ kind: pointsBasis, value: recognitionValue, participationRuleVersion: z.null() }),
    ]),
    level: held.extend({ rank: z.int().positive().max(maxLevels) }).nullable(),
    badges: z.array(badge).max(maxBadges),
  })
  .refine(
    ({ rule, basis, level, badges }) =>
      rule.basis === basis.kind &&
      (!level || level.threshold <= basis.value) &&
      badges.every((item) => item.threshold <= basis.value) &&
      new Set(badges.map((item) => item.code)).size === badges.length,
  );

type MyRecognition =
  | { status: 'NO_RULE' }
  | { status: 'NO_BASIS' }
  | {
      status: 'EVALUATED';
      asOf: string;
      version: number;
      basis: z.infer<typeof evaluated>['basis'];
      level: z.infer<typeof held> | null;
      badges: z.infer<typeof held>[];
    };

export async function fetchMyRecognition(session: WebSession): Promise<ReadResult<MyRecognition>> {
  const owner = rewardOwner(session);
  if (!owner) return { kind: 'FORBIDDEN' };
  const schema = z
    .object({ ...owner, asOf: utcInstant })
    .and(z.discriminatedUnion('status', [noRecognition, noBasis, evaluated]));
  const result = await readFromGateway(session, '/v1/rewards/me/recognition', schema);
  if (result.kind !== 'OK') return result;
  if (result.data.status !== 'EVALUATED')
    return { kind: 'OK', data: { status: result.data.status } };
  const { status, asOf, rule, basis, level, badges } = result.data;
  return {
    kind: 'OK',
    data: {
      status,
      asOf,
      version: rule.version,
      basis,
      level: level && { name: level.name, threshold: level.threshold },
      badges: badges.map(({ name, threshold }) => ({ name, threshold })),
    },
  };
}
