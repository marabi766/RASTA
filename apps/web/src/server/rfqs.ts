import { createHash, createHmac } from 'node:crypto';
import {
  ID_PREFIXES,
  seedIdSchema,
  RFQ_STATES,
  PROCUREMENT_NATURES,
  organizationIdSchema,
  plainText,
} from '@rasta/contracts';
import { MAX_QUANTITY } from '@/lib/demand-commands';
import { RFQ_SCORE_SCALE } from '@/lib/rfq-evaluation';
import { z } from 'zod';
import type { ReadResult } from './assets';
import { webServerEnv } from './env';
import { discoveryViews } from './rfq-capability';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import { compareRfqInstants, validRfqWindow } from './rfq-instant';
import { aggregationIdSchema, discoveryCursorSchema, rfqIdSchema } from './rfq-links';
import { attainableScore } from './rfq-score-totals';
import type { WebSession } from './session';
import { actingOrganizationId, sessionAuthority, tenantCredential } from './session-organization';

export type RfqSide = 'BUYER' | 'SUPPLIER';
// Project only fields shown in discovery. Quotes, free-text cancellation
// reasons and invitation lists must never reach the screens.
const summaryFields = z.object({
  id: rfqIdSchema,
  organizationId: organizationIdSchema,
  aggregationId: aggregationIdSchema,
  productId: z.string(),
  status: z.enum(RFQ_STATES),
  totalQuantity: z.number().int().min(1).max(MAX_QUANTITY),
  quotationClosingAt: utcInstant,
  issuedAt: utcInstant,
  invitedSupplierOrganizationIds: z.unknown().optional(),
  cancelReason: z.unknown().optional(),
});
const lifecycle = summaryFields
  .pick({ status: true, issuedAt: true, quotationClosingAt: true })
  .extend({
    version: z.number().int().positive(),
    closedAt: utcInstant.nullable(),
    cancelledAt: utcInstant.nullable(),
  });

// ADR-070 §3. Only transitions advance the RFQ version, once per edge.
const versions = { PUBLISHED: 1, CLOSED: 2, EVALUATING: 3, EVALUATED: 4, AWARDED: 5 } as const;

function validLifecycle(row: z.infer<typeof lifecycle>): boolean {
  const { status, version, issuedAt, quotationClosingAt, closedAt, cancelledAt } = row;
  if (!validRfqWindow(issuedAt, quotationClosingAt)) return false;
  if (closedAt !== null && compareRfqInstants(closedAt, quotationClosingAt) < 0) return false;

  if (status === 'CANCELLED') {
    if (cancelledAt === null || compareRfqInstants(cancelledAt, closedAt ?? issuedAt) < 0)
      return false;
    // The deadline alone does not close an RFQ. Cancellation preserves any recorded close.
    return closedAt === null
      ? version === versions.PUBLISHED + 1
      : version >= versions.CLOSED + 1 && version <= versions.EVALUATED + 1;
  }
  return (
    version === versions[status] &&
    cancelledAt === null &&
    (status === 'PUBLISHED') === (closedAt === null)
  );
}

export const rfqLifecycleSchema = lifecycle.refine(validLifecycle);

function project<T extends z.infer<typeof summaryFields>>({
  invitedSupplierOrganizationIds,
  cancelReason,
  aggregationId,
  ...row
}: T) {
  return {
    ...row,
    aggregationId: aggregationId as string | null,
    // A foreign buyer projection must never be treated as an invitation.
    buyerFields: invitedSupplierOrganizationIds !== undefined || cancelReason !== undefined,
  };
}

// Check the full lifecycle before projecting the smaller discovery row.
const item = summaryFields
  .extend(lifecycle.shape)
  .refine(validLifecycle)
  .transform((row) => {
    const summary = project(row);
    return {
      id: summary.id,
      organizationId: summary.organizationId,
      aggregationId: summary.aggregationId,
      productId: summary.productId,
      status: summary.status,
      totalQuantity: summary.totalQuantity,
      quotationClosingAt: summary.quotationClosingAt,
      issuedAt: summary.issuedAt,
      buyerFields: summary.buyerFields,
    };
  });

// Frozen at issue by procurement-service (rfq/dto.ts). These are the published
// requirements, never supplier answers, evaluations or quotation amounts.
export const MAX_CRITERIA = 50;
const MAX_LABEL_LENGTH = 200;
const MAX_SCORE = 1_000_000;
const TOTAL_WEIGHT_BP = 10_000;
const criterion = z
  .object({
    code: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,49}$/),
    label: plainText()
      .min(1)
      .refine((value) => Array.from(value).length <= MAX_LABEL_LENGTH),
    weightBp: z.number().int().min(1).max(TOTAL_WEIGHT_BP),
    scoringMethod: z.enum(['MANUAL_SCORE', 'PASS_FAIL']),
    maxScore: z.number().int().min(1).max(MAX_SCORE),
  })
  .refine((value) => value.scoringMethod !== 'PASS_FAIL' || value.maxScore === 1);

export const rfqDetailSchema = summaryFields
  .extend({
    version: lifecycle.shape.version,
    procurementNature: z.enum(PROCUREMENT_NATURES),
    closedAt: lifecycle.shape.closedAt,
    cancelledAt: lifecycle.shape.cancelledAt,
    criteria: z
      .array(criterion)
      .min(1)
      .max(MAX_CRITERIA)
      .refine((rows) => new Set(rows.map((row) => row.code)).size === rows.length)
      .refine((rows) => rows.reduce((sum, row) => sum + row.weightBp, 0) === TOTAL_WEIGHT_BP),
  })
  .refine(validLifecycle);

const detail = rfqDetailSchema.transform(project);
export type RfqDetail = z.infer<typeof detail>;

const RFQ_PAGE_LIMIT = 20;
const page = z.object({
  items: z.array(item).max(RFQ_PAGE_LIMIT),
  nextCursor: discoveryCursorSchema.nullable(),
});
export type RfqDiscoveryPage = z.infer<typeof page>;
export type RfqDiscovery = z.infer<typeof item>;

function validRfqPage(
  { items, nextCursor }: RfqDiscoveryPage,
  cursor?: string,
  status?: RfqDiscovery['status'],
): boolean {
  let upperBound = cursor;
  for (const { id, status: rowStatus } of items) {
    if (status !== undefined && rowStatus !== status) return false;
    if (upperBound !== undefined && id >= upperBound) return false;
    upperBound = id;
  }
  // Only the service sees the lookahead row. A full page can still be terminal.
  return nextCursor === null || (items.length === RFQ_PAGE_LIMIT && nextCursor === upperBound);
}

async function read<S extends z.ZodTypeAny>(
  session: WebSession,
  path: string,
  schema: S,
  side: RfqSide | undefined,
  valid: (data: z.infer<S>, authorizeAndRedact: (row: RfqDiscovery) => boolean) => boolean,
  foreign: 'NOT_FOUND' | 'MALFORMED',
): Promise<ReadResult<z.infer<S>>> {
  const org = actingOrganizationId(session);
  if (!org) return { kind: 'NOT_FOUND' };
  const views = discoveryViews(session);
  const buyer = (side === undefined || side === 'BUYER') && views.includes('buyer');
  const supplier = (side === undefined || side === 'SUPPLIER') && views.includes('supplier');
  if (!buyer && !supplier) return { kind: 'FORBIDDEN' };
  const authorizeAndRedact = (row: RfqDiscovery): boolean => {
    const own = row.organizationId === org;
    // Only the service can confirm invitations. Never accept a foreign buyer projection.
    if (own ? !buyer : !supplier || row.buyerFields) return false;
    if (!own || !views.includes('aggregations')) row.aggregationId = null;
    return true;
  };
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path,
      credential: tenantCredential(session),
    });
    const parsed = schema.safeParse(response.data);
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    if (!valid(parsed.data, authorizeAndRedact))
      return foreign === 'NOT_FOUND'
        ? { kind: 'NOT_FOUND' }
        : { kind: 'MALFORMED', correlationId: response.correlationId };
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 404) return { kind: 'NOT_FOUND' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}

export function fetchRfqs(
  session: WebSession,
  side: RfqSide,
  cursor?: string,
  status?: RfqDiscovery['status'],
): Promise<ReadResult<RfqDiscoveryPage>> {
  const query = new URLSearchParams({ side, limit: String(RFQ_PAGE_LIMIT) });
  if (status !== undefined) query.set('status', status);
  if (cursor) query.set('cursor', cursor);
  return read(
    session,
    `/v1/rfqs?${query}`,
    page,
    side,
    (data, authorizeAndRedact) =>
      validRfqPage(data, cursor, status) && data.items.every(authorizeAndRedact),
    'MALFORMED',
  );
}

// Keep the grouped demand out of the readable confirmation payload.
function groupTag(rfq: RfqDetail, aggregationId: string): string {
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify([
        'rfq-approval-group/v1',
        rfq.organizationId,
        rfq.id,
        aggregationId,
        rfq.productId,
        rfq.procurementNature,
        rfq.totalQuantity,
      ]),
    )
    .digest('base64url');
}

async function readDetail<T>(
  session: WebSession,
  id: string,
  side: RfqSide | undefined,
  projectDetail: (rfq: RfqDetail, aggregationId: string) => T,
): Promise<ReadResult<T>> {
  if (!rfqIdSchema.safeParse(id).success) return { kind: 'NOT_FOUND' };
  // Capture the validated ID before redaction. Project only an authorized result.
  let aggregationId: string | null = null;
  const result = await read(
    session,
    `/v1/rfqs/${encodeURIComponent(id)}`,
    detail,
    side,
    (row, authorizeAndRedact) => {
      aggregationId = row.aggregationId;
      return row.id === id && authorizeAndRedact(row);
    },
    'NOT_FOUND',
  );
  if (result.kind !== 'OK') return result;
  if (aggregationId === null) return { kind: 'NOT_FOUND' };
  return { kind: 'OK', data: projectDetail(result.data, aggregationId) };
}

export function fetchRfq(
  session: WebSession,
  id: string,
  side?: RfqSide,
): Promise<ReadResult<RfqDetail>> {
  return readDetail(session, id, side, (rfq) => rfq);
}

export function fetchRfqForApproval(
  session: WebSession,
  id: string,
): Promise<ReadResult<RfqDetail & { group: string }>> {
  return readDetail(session, id, 'BUYER', (rfq, aggregationId) => ({
    ...rfq,
    group: groupTag(rfq, aggregationId),
  }));
}

// ADR-070 §4. Reject unexpected fields, especially on the sealed projection.
const MAX_TOTAL_MINOR = 9_223_372_036_854_775_807n;
const MAX_RESPONSE_LENGTH = 2000;
const responseText = plainText()
  .min(1)
  .refine((text) => Array.from(text).length <= MAX_RESPONSE_LENGTH);
const receiptTime = z.strictObject({ receivedAt: utcInstant });
const reviewed = receiptTime.extend({
  quotationId: seedIdSchema(ID_PREFIXES.quotation),
  supplierOrganizationId: organizationIdSchema,
  status: z.literal('SUBMITTED'),
  content: z.strictObject({
    unitPriceMinor: z.string().regex(/^[1-9][0-9]{0,18}$/),
    answers: z
      .array(z.strictObject({ criterionCode: criterion.shape.code, answer: responseText }))
      .min(1)
      .max(MAX_CRITERIA),
    note: responseText.optional(),
  }),
});
const quotationList = z.strictObject({ rfqId: rfqIdSchema, count: z.number().int().nonnegative() });
const reviewSchema = z.discriminatedUnion('opened', [
  quotationList.extend({ opened: z.literal(false), items: z.array(receiptTime) }),
  quotationList.extend({ opened: z.literal(true), items: z.array(reviewed) }),
]);
export type BuyerReview = z.infer<typeof reviewSchema>;

// The service checks configured roles and fresh memberships on every request.
export function canRequestReview(
  session: WebSession,
  rfq: Pick<RfqDetail, 'organizationId'>,
): boolean {
  const authority = sessionAuthority(session);
  return (
    authority !== null &&
    actingOrganizationId(session) === rfq.organizationId &&
    discoveryViews(session).includes('buyer') &&
    !authority.roles.some((role) =>
      ['AUDITOR', 'UNION_ADMIN', 'SYSTEM_ADMIN', 'SUPPLIER'].includes(role),
    )
  );
}

export async function fetchBuyerQuotations(
  session: WebSession,
  rfq: RfqDetail,
): Promise<ReadResult<BuyerReview>> {
  if (!canRequestReview(session, rfq) || !rfqIdSchema.safeParse(rfq.id).success)
    return { kind: 'FORBIDDEN' };
  return read(
    session,
    `/v1/rfqs/${encodeURIComponent(rfq.id)}/quotations`,
    reviewSchema,
    'BUYER',
    (data) => {
      const opened = ['EVALUATING', 'EVALUATED', 'AWARDED'].includes(rfq.status);
      if (data.rfqId !== rfq.id || data.opened !== opened || data.count !== data.items.length)
        return false;
      const validReceipts = data.items.every(
        ({ receivedAt }) =>
          compareRfqInstants(receivedAt, rfq.issuedAt) >= 0 &&
          compareRfqInstants(receivedAt, rfq.quotationClosingAt) < 0,
      );
      if (!validReceipts) return false;
      if (!data.opened) return true;
      return (
        new Set(data.items.map((item) => item.quotationId)).size === data.count &&
        new Set(data.items.map((item) => item.supplierOrganizationId)).size === data.count &&
        data.items.every(({ content, supplierOrganizationId }) => {
          const codes = new Set(content.answers.map((answer) => answer.criterionCode));
          return (
            supplierOrganizationId !== rfq.organizationId &&
            BigInt(content.unitPriceMinor) * BigInt(rfq.totalQuantity) <= MAX_TOTAL_MINOR &&
            content.answers.length === rfq.criteria.length &&
            rfq.criteria.every((c) => codes.has(c.code))
          );
        })
      );
    },
    'MALFORMED',
  );
}

// ADR-070. The matrix is a separate audited read. It never needs the
// quotation contents, supplier identities or individual evaluator decisions.
const MAX_TOTAL_DIGITS = String(TOTAL_WEIGHT_BP * MAX_SCORE * RFQ_SCORE_SCALE).length;
const evaluationSchema = z.strictObject({
  rfqId: rfqIdSchema,
  ready: z.boolean(),
  readinessBlockedBy: z
    .enum(['PENDING_QUALIFICATION', 'NO_QUALIFIED_QUOTATIONS', 'INCOMPLETE_SCORING'])
    .nullable(),
  ownScoring: z.array(
    z.strictObject({
      quotationId: seedIdSchema(ID_PREFIXES.quotation),
      revisions: z
        .array(
          z.strictObject({
            criterionCode: criterion.shape.code,
            revision: z.number().int().positive(),
          }),
        )
        .min(1)
        .max(MAX_CRITERIA)
        .nullable(),
    }),
  ),
  rows: z.array(
    z.strictObject({
      quotationId: seedIdSchema(ID_PREFIXES.quotation),
      totalScaled: z
        .string()
        .refine((value) => value.length <= MAX_TOTAL_DIGITS && /^(0|[1-9][0-9]*)$/.test(value)),
      rank: z.number().int().positive(),
      tied: z.boolean(),
    }),
  ),
});
export type BuyerEvaluation = z.infer<typeof evaluationSchema>;

function consistentEvaluation(
  { ready, readinessBlockedBy, rows, ownScoring }: BuyerEvaluation,
  criteria: RfqDetail['criteria'],
): boolean {
  if (ready !== (readinessBlockedBy === null) || (ready && !rows.length)) return false;
  if (readinessBlockedBy === 'NO_QUALIFIED_QUOTATIONS' && (rows.length || ownScoring.length))
    return false;
  if (new Set(ownScoring.map((item) => item.quotationId)).size !== ownScoring.length) return false;
  const ranked = new Set(rows.map((row) => row.quotationId));
  if (ranked.size !== rows.length) return false;
  const codes = new Set(criteria.map((c) => c.code));
  for (const { quotationId, revisions } of ownScoring) {
    if (ready && !ranked.has(quotationId)) return false;
    if (revisions === null) continue;
    if (
      (revisions.length === criteria.length) !== ranked.has(quotationId) ||
      new Set(revisions.map((cell) => cell.criterionCode)).size !== revisions.length ||
      revisions.some((cell) => !codes.has(cell.criterionCode))
    )
      return false;
  }
  if (!rows.length) return true;
  const attainable = attainableScore(criteria);
  let ceiling: bigint | undefined;
  // Validate the service's competition ranks (1, 1, 3) without sorting or breaking ties.
  return rows.every(({ totalScaled, rank, tied }, index) => {
    const total = BigInt(totalScaled);
    if (ceiling !== undefined && total > ceiling) return false;
    if (total !== ceiling && !attainable(total)) return false;
    ceiling = total;
    const previous = rows[index - 1];
    const sameAsPrevious = previous?.totalScaled === totalScaled;
    return (
      rank === (sameAsPrevious ? previous.rank : index + 1) &&
      tied === (sameAsPrevious || rows[index + 1]?.totalScaled === totalScaled)
    );
  });
}

export function canRequestEvaluation(session: WebSession, rfq: RfqDetail): boolean {
  return rfq.status === 'EVALUATING' && canReadEvaluation(session, rfq);
}

export function canReadEvaluation(session: WebSession, rfq: RfqDetail): boolean {
  return (
    (rfq.status === 'EVALUATING' || rfq.status === 'EVALUATED') &&
    rfqIdSchema.safeParse(rfq.id).success &&
    canRequestReview(session, rfq)
  );
}

export async function fetchBuyerEvaluation(
  session: WebSession,
  rfq: RfqDetail,
): Promise<ReadResult<BuyerEvaluation>> {
  if (!canReadEvaluation(session, rfq)) return { kind: 'FORBIDDEN' };
  return read(
    session,
    `/v1/rfqs/${encodeURIComponent(rfq.id)}/evaluation`,
    evaluationSchema,
    'BUYER',
    (data) =>
      data.rfqId === rfq.id &&
      (rfq.status !== 'EVALUATED' || (data.ready && data.ownScoring.length === 0)) &&
      consistentEvaluation(data, rfq.criteria),
    'MALFORMED',
  );
}

export async function fetchOwnDisqualification(
  session: WebSession,
  rfq: RfqDetail,
  actorId: string,
  quotationId: string,
): Promise<ReadResult<boolean>> {
  if (!canRequestEvaluation(session, rfq)) return { kind: 'FORBIDDEN' };
  // The selector carries no reason, write key or raw quotation ID. Only a live,
  // authenticated matrix can return a match for the current evaluator.
  const tag = createHash('sha256')
    .update(
      JSON.stringify(['rfq-disqualification:v1', rfq.organizationId, actorId, rfq.id, quotationId]),
    )
    .digest('hex');
  const result = await read(
    session,
    `/v1/rfqs/${encodeURIComponent(rfq.id)}/evaluation?disqualification=${tag}`,
    evaluationSchema.extend({ ownDisqualification: z.literal(tag).nullable() }),
    'BUYER',
    (data) =>
      data.rfqId === rfq.id &&
      consistentEvaluation(data, rfq.criteria) &&
      (data.ownDisqualification === null ||
        (!data.rows.some((row) => row.quotationId === quotationId) &&
          !data.ownScoring.some((row) => row.quotationId === quotationId))),
    'MALFORMED',
  );
  return result.kind === 'OK'
    ? { kind: 'OK', data: result.data.ownDisqualification !== null }
    : result;
}

// Keep quotation identifiers out of URLs. This selects a row, never grants access.
export function rankedQuotationTag(rfq: RfqDetail, quotationId: string): string {
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(JSON.stringify(['rfq-ranked-quotation/v1', rfq.organizationId, rfq.id, quotationId]))
    .digest('base64url');
}

interface RankedQuotation {
  quotationId: string;
  supplierOrganizationId: string;
  unitPriceMinor: string;
}

export async function fetchEvaluationView(
  session: WebSession,
  rfq: RfqDetail,
  selection: unknown,
): Promise<{
  evaluation: ReadResult<BuyerEvaluation>;
  quotation?: ReadResult<RankedQuotation>;
}> {
  const evaluation = await fetchBuyerEvaluation(session, rfq);
  if (evaluation.kind !== 'OK' || rfq.status !== 'EVALUATED' || selection === undefined)
    return { evaluation };

  const { rows } = evaluation.data;
  const selected =
    typeof selection === 'string' &&
    rows.find(({ quotationId }) => rankedQuotationTag(rfq, quotationId) === selection);
  if (!selected) return { evaluation, quotation: { kind: 'NOT_FOUND' } };

  // Both audited reads independently check the RFQ. The opened list can also
  // include disqualified bids, but must account for every frozen ranking.
  const review = await fetchBuyerQuotations(session, rfq);
  if (review.kind !== 'OK') return { evaluation, quotation: review };
  if (!review.data.opened) return { evaluation, quotation: { kind: 'NOT_FOUND' } };
  const byId = new Map(review.data.items.map((item) => [item.quotationId, item]));
  const bid = byId.get(selected.quotationId);
  if (!bid || rows.some(({ quotationId }) => !byId.has(quotationId)))
    return { evaluation, quotation: { kind: 'NOT_FOUND' } };
  return {
    evaluation,
    quotation: {
      kind: 'OK',
      data: {
        quotationId: bid.quotationId,
        supplierOrganizationId: bid.supplierOrganizationId,
        unitPriceMinor: bid.content.unitPriceMinor,
      },
    },
  };
}
