import { RFQ_STATES, PROCUREMENT_NATURES, organizationIdSchema, plainText } from '@rasta/contracts';
import { MAX_QUANTITY } from '@/lib/demand-commands';
import { z } from 'zod';
import type { ReadResult } from './assets';
import { webServerEnv } from './env';
import { discoveryViews } from './rfq-capability';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import { aggregationIdSchema, discoveryCursorSchema, rfqIdSchema } from './rfq-links';
import type { WebSession } from './session';
import { actingOrganizationId, tenantCredential } from './session-organization';

export type RfqSide = 'BUYER' | 'SUPPLIER';
// Project only fields shown in discovery. Quotes, free-text cancellation
// reasons and invitation lists must never reach the screens.
const summary = z.object({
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

function project<T extends z.infer<typeof summary>>({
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

const item = summary.transform(project);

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

export const rfqDetailSchema = summary.extend({
  version: z.number().int().positive(),
  procurementNature: z.enum(PROCUREMENT_NATURES),
  closedAt: utcInstant.nullable(),
  cancelledAt: utcInstant.nullable(),
  criteria: z
    .array(criterion)
    .min(1)
    .max(MAX_CRITERIA)
    .refine((rows) => new Set(rows.map((row) => row.code)).size === rows.length)
    .refine((rows) => rows.reduce((sum, row) => sum + row.weightBp, 0) === TOTAL_WEIGHT_BP),
});

// utcInstant accepts offsets and fractions finer than Date.parse's milliseconds.
function isBefore(left: string, right: string): boolean {
  const difference = Date.parse(left) - Date.parse(right);
  if (difference !== 0) return difference < 0;
  const a = /\.(\d+)/.exec(left)?.[1] ?? '';
  const b = /\.(\d+)/.exec(right)?.[1] ?? '';
  const precision = Math.max(a.length, b.length);
  return a.padEnd(precision, '0') < b.padEnd(precision, '0');
}

function validLifecycle(row: z.infer<typeof rfqDetailSchema>): boolean {
  const { status, issuedAt, quotationClosingAt, closedAt, cancelledAt } = row;
  if (!isBefore(issuedAt, quotationClosingAt)) return false;
  if (closedAt !== null && isBefore(closedAt, quotationClosingAt)) return false;

  // ADR-070 §3 permits cancellation both before and after the close transition.
  switch (status) {
    case 'PUBLISHED':
      return closedAt === null && cancelledAt === null;
    case 'CANCELLED':
      return cancelledAt !== null && !isBefore(cancelledAt, closedAt ?? issuedAt);
    case 'CLOSED':
    case 'EVALUATING':
    case 'EVALUATED':
    case 'AWARDED':
      return closedAt !== null && cancelledAt === null;
  }
}

const detail = rfqDetailSchema.refine(validLifecycle).transform(project);
export type RfqDetail = z.infer<typeof detail>;

const page = z.object({ items: z.array(item), nextCursor: discoveryCursorSchema.nullable() });
export type RfqDiscoveryPage = z.infer<typeof page>;
export type RfqDiscovery = z.infer<typeof item>;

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
): Promise<ReadResult<RfqDiscoveryPage>> {
  const query = new URLSearchParams({ side, limit: '20' });
  if (cursor) query.set('cursor', cursor);
  return read(
    session,
    `/v1/rfqs?${query}`,
    page,
    side,
    (data, authorizeAndRedact) =>
      data.nextCursor !== cursor && data.items.every(authorizeAndRedact),
    'MALFORMED',
  );
}
export function fetchRfq(
  session: WebSession,
  id: string,
  side?: RfqSide,
): Promise<ReadResult<RfqDetail>> {
  if (!rfqIdSchema.safeParse(id).success) return Promise.resolve({ kind: 'NOT_FOUND' });
  return read(
    session,
    `/v1/rfqs/${encodeURIComponent(id)}`,
    detail,
    side,
    (row, authorizeAndRedact) => row.id === id && authorizeAndRedact(row),
    'NOT_FOUND',
  );
}
