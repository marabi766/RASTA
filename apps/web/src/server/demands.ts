import { ID_PREFIXES, seedIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import { MAX_WINDOW_HOURS, SHORTFALL_OPTIONS } from '@/lib/aggregation-settings';
import { MAX_QUANTITY } from '@/lib/demand-commands';

import type { ReadResult } from './assets';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import { discoveryViews } from './rfq-capability';
import { compareRfqInstants } from './rfq-instant';
import {
  aggregationIdSchema,
  discoveryCursorSchema,
  hasConsistentRfqLink,
  rfqIdSchema,
} from './rfq-links';
import type { WebSession } from './session';
import { actingOrganizationId, tenantCredential } from './session-organization';

export type { ReadResult };

/**
 * Reading demands and the aggregation each joined, through the gateway
 * (EXP-004, COM-007; procurement-service `demand/demand.controller.ts`).
 * Read-only: the submission is `demand-commands.ts`.
 *
 * ## Whose demands
 *
 * The buyer's own organization only: procurement-service answers `404`, never
 * `403`, for another organization's demand or aggregation, and `403` before
 * reading anything for a role it does not grant (`AUDITOR`, `SYSTEM_ADMIN`
 * included). This module adds the portal's own wall behind it, failing closed:
 * a demand or aggregation whose `organizationId` is not the organization this
 * session acts for is **never rendered** — one record is answered as absent,
 * exactly like an id that does not exist, and a list page holding one is
 * refused whole (`MALFORMED`) rather than filtered, so nothing of it is shown.
 *
 * ## Nothing required is defaulted
 *
 * Every field the service's `demandViewSchema` / `aggregationViewSchema` mark
 * required is required here, nullable ones included: a missing `withdrawnAt`
 * would read as "never withdrawn", a missing `nextCursor` as the end of the list.
 */

const demandSchema = z.object({
  id: z.string().min(1),
  organizationId: z.string().min(1),
  productId: z.string(),
  quantity: z.number().int().min(1),
  /** Not narrowed to the known four: an unknown status is shown by its code (`labels.ts`). */
  status: z.string(),
  aggregationId: z.string().min(1),
  note: z.string().nullable(),
  submittedAt: utcInstant,
  withdrawnAt: utcInstant.nullable(),
  withdrawReason: z.string().nullable(),
  version: z.number().int().min(1),
});
export type DemandRecord = z.infer<typeof demandSchema>;

// Standalone links trim whitespace and URLSearchParams replaces lone surrogates.
// Either change would send a different cursor from the one bound to the history.
export const demandCursorSchema = discoveryCursorSchema.refine(
  (cursor) => cursor.trim() === cursor && !/\p{Surrogate}/u.test(cursor),
);

const demandPageSchema = z.object({
  items: z.array(demandSchema),
  nextCursor: demandCursorSchema.nullable(),
});

const aggregationFields = z.object({
  id: aggregationIdSchema,
  organizationId: z.string().min(1),
  productId: z.string(),
  status: z.enum(['OPEN', 'READY', 'RFQ_ISSUED', 'REFERRED', 'LAPSED', 'CANCELLED']),
  openedAt: utcInstant,
  closesAt: utcInstant,
  totalQuantity: z.number().int().min(0).max(MAX_QUANTITY),
  demandCount: z.number().int().min(0),
  extensionCount: z.number().int().min(0),
  setting: z.object({
    windowHours: z.number().int().min(1).max(MAX_WINDOW_HOURS),
    minQuantity: z.number().int().min(0).max(MAX_QUANTITY),
    shortfallPolicy: z.enum(SHORTFALL_OPTIONS),
    settingVersion: z.number().int().min(1).nullable(),
  }),
  closedAt: utcInstant.nullable(),
  cancelledAt: utcInstant.nullable(),
  cancelReason: z.string().nullable(),
  rfqId: rfqIdSchema.nullable(),
  version: z.number().int().min(1),
});
export type AggregationRecord = z.infer<typeof aggregationFields>;

/** ADR-070 § 2: validate the service outcome against its original window snapshot. */
function hasConsistentWindow(row: AggregationRecord): boolean {
  const { demandCount, totalQuantity, extensionCount, setting, status, closedAt } = row;
  const empty = demandCount === 0;
  if (demandCount > totalQuantity || (empty && totalQuantity !== 0)) return false;

  // Only a nonempty shortfall can extend, and each live demand contributes at least one.
  const { minQuantity, shortfallPolicy, windowHours } = setting;
  if (extensionCount > 0 && (shortfallPolicy !== 'EXTEND' || minQuantity <= 1)) return false;
  const duration = windowHours * (extensionCount + 1);
  if (compareRfqInstants(row.closesAt, row.openedAt, duration) !== 0) return false;
  if (status !== 'CANCELLED' && (row.cancelledAt !== null || row.cancelReason !== null))
    return false;
  if (status === 'OPEN') return closedAt === null;
  if (closedAt === null || compareRfqInstants(closedAt, row.closesAt) < 0) return false;

  const reached = !empty && totalQuantity >= minQuantity;
  switch (status) {
    case 'LAPSED':
      return empty || (!reached && shortfallPolicy === 'CLOSE');
    case 'REFERRED':
      return !empty && !reached && shortfallPolicy === 'REFER';
    case 'CANCELLED':
      return (
        reached &&
        !!row.cancelReason?.trim() &&
        row.cancelledAt !== null &&
        compareRfqInstants(row.cancelledAt, closedAt) >= 0
      );
    case 'READY':
    case 'RFQ_ISSUED':
      return reached;
  }
}

export const aggregationSchema = aggregationFields.refine(hasConsistentWindow);
export const readyAggregationSchema = aggregationSchema.safeExtend({
  status: z.literal('READY'),
  productId: z.string().min(1),
  rfqId: z.null(),
});

export const DEMANDS_PER_PAGE = 20;

/**
 * The most pages one render follows past an **empty** page that still has a
 * `nextCursor` (checklist D 8): an empty page is not proof that nothing follows.
 * Running out of pages is "more may exist" (`nextCursor` kept), never "none".
 */
export const DEMAND_LIST_MAX_PAGES = 5;

export interface DemandListQuery {
  readonly status?: string;
  readonly cursor?: string;
  /** From a successful buyer read of the selected window. */
  readonly aggregation?: Pick<AggregationRecord, 'id' | 'organizationId' | 'productId'>;
}

const contributionSchema = demandSchema.extend({
  id: seedIdSchema(ID_PREFIXES.demandRequest),
  status: z.enum(['SUBMITTED', 'REFERRED', 'LAPSED']),
  quantity: demandSchema.shape.quantity.max(MAX_QUANTITY),
  withdrawnAt: z.null(),
  withdrawReason: z.null(),
});

const contributionPageSchema = demandPageSchema
  .extend({
    items: z.array(contributionSchema).max(DEMANDS_PER_PAGE),
  })
  .refine(({ items }) => new Set(items.map((item) => item.id)).size === items.length);

export interface DemandPage {
  readonly items: readonly DemandRecord[];
  /** Where the next page starts; non-null with no items = more may exist, unread. */
  readonly nextCursor: string | null;
}

/**
 * One read, with the tenant wall applied before anything is returned: `owned`
 * must hold for the parsed answer, or the read ends as `foreign` — `NOT_FOUND`
 * for one record (absent and "not yours" read the same), `MALFORMED` for a page.
 */
async function readOwned<S extends z.ZodTypeAny>(
  session: WebSession,
  path: string,
  schema: S,
  owned: (data: z.infer<S>, organizationId: string) => boolean,
  foreign: 'NOT_FOUND' | 'MALFORMED',
  views = discoveryViews(session),
): Promise<ReadResult<z.infer<S>>> {
  const organizationId = actingOrganizationId(session);
  // No organization to be the buyer: nothing of any buyer's is this session's.
  if (organizationId === null) return { kind: 'NOT_FOUND' };
  // The aggregation grant requires procurement and the current pin's demand role.
  if (!views.includes('aggregations')) return { kind: 'FORBIDDEN' };
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path,
      credential: tenantCredential(session),
    });
    const parsed = schema.safeParse(response.data);
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    if (!owned(parsed.data, organizationId)) {
      return foreign === 'NOT_FOUND'
        ? { kind: 'NOT_FOUND' }
        : { kind: 'MALFORMED', correlationId: response.correlationId };
    }
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (error instanceof GatewayRequestError) {
      if (error.status === 403) return { kind: 'FORBIDDEN' };
      if (error.status === 404) return { kind: 'NOT_FOUND' };
      return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
    }
    throw error;
  }
}

export async function fetchDemands(
  session: WebSession,
  query: DemandListQuery = {},
): Promise<ReadResult<DemandPage>> {
  const { status, aggregation } = query;
  if (
    aggregation &&
    (actingOrganizationId(session) !== aggregation.organizationId ||
      !aggregationIdSchema.safeParse(aggregation.id).success ||
      !aggregation.productId.trim())
  )
    return { kind: 'NOT_FOUND' };
  let cursor = query.cursor ?? null;
  const requested = new Set<string>();
  // Validate the filter and cursor on every page before exposing any rows or continuation.
  const schema: z.ZodType<DemandPage> = aggregation ? contributionPageSchema : demandPageSchema;
  const pageSchema = schema.refine(
    ({ items, nextCursor }) =>
      (nextCursor === null || !requested.has(nextCursor)) &&
      (!status || items.every((item) => item.status === status)) &&
      (!aggregation ||
        items.every(
          (item) =>
            item.aggregationId === aggregation.id && item.productId === aggregation.productId,
        )),
  );
  for (let page = 1; ; page += 1) {
    const search = new URLSearchParams({ limit: String(DEMANDS_PER_PAGE) });
    if (aggregation) search.set('aggregationId', aggregation.id);
    if (status) search.set('status', status);
    if (cursor) {
      requested.add(cursor);
      search.set('cursor', cursor);
    }
    const result = await readOwned(
      session,
      `/v1/demand-requests?${search.toString()}`,
      pageSchema,
      // Another organization's row in this organization's list: show none of it.
      (data, organizationId) => data.items.every((item) => item.organizationId === organizationId),
      'MALFORMED',
    );
    if (result.kind !== 'OK') return result;
    const next = result.data.nextCursor;
    if (result.data.items.length > 0 || next === null || page >= DEMAND_LIST_MAX_PAGES) {
      return { kind: 'OK', data: { items: result.data.items, nextCursor: next } };
    }
    cursor = next;
  }
}

/** One demand; another organization's reads exactly as an id that does not exist. */
export function fetchDemand(
  session: WebSession,
  demandId: string,
): Promise<ReadResult<DemandRecord>> {
  return readOwned(
    session,
    `/v1/demand-requests/${encodeURIComponent(demandId)}`,
    demandSchema,
    (data, organizationId) => data.id === demandId && data.organizationId === organizationId,
    'NOT_FOUND',
  );
}

/** Standalone discovery identifies a window by its id in the acting organization. */
export async function fetchAggregation(
  session: WebSession,
  aggregationId: string,
): Promise<ReadResult<AggregationRecord>> {
  if (!aggregationIdSchema.safeParse(aggregationId).success) return { kind: 'NOT_FOUND' };
  const views = discoveryViews(session);
  const canReadRfq = views.includes('buyer');
  const result = await readOwned(
    session,
    `/v1/aggregations/${encodeURIComponent(aggregationId)}`,
    aggregationSchema.refine((row) => hasConsistentRfqLink(row, canReadRfq)),
    (data, organizationId) => data.id === aggregationId && data.organizationId === organizationId,
    'NOT_FOUND',
    views,
  );
  if (result.kind === 'OK' && !canReadRfq) result.data.rfqId = null;
  return result;
}

/** Only expose the window and its RFQ link for the product this demand joined. */
export async function fetchDemandAggregation(
  session: WebSession,
  demand: Pick<DemandRecord, 'aggregationId' | 'organizationId' | 'productId'>,
): Promise<ReadResult<AggregationRecord>> {
  if (actingOrganizationId(session) !== demand.organizationId) return { kind: 'NOT_FOUND' };
  const result = await fetchAggregation(session, demand.aggregationId);
  if (result.kind !== 'OK') return result;
  if (
    result.data.organizationId !== demand.organizationId ||
    result.data.productId !== demand.productId
  ) {
    return { kind: 'NOT_FOUND' };
  }
  return result;
}
