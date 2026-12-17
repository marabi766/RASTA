import { z } from 'zod';

import { callGateway, GatewayRequestError } from './gateway';
import { nonNegativeMinor, positiveMinor } from './finance-amounts';
import { utcInstant } from './instant';
import { actingOrganizationId, tenantCredential } from './session-organization';
import { webServerEnv } from './env';
import type { WebSession } from './session';
import type { ReadResult } from './assets';
import type { SettlementView } from '@/lib/settlement-fields';

export type { ReadResult };

/**
 * Reading settlements through the gateway (`GET /v1/settlements`, `/:id`).
 *
 * Read-only: a settlement is made by `POST /v1/settlements`, which only
 * marketplace-service and contract-service may call, so this portal has
 * nothing to write.
 *
 * ## Money
 *
 * Amounts travel as decimal strings (ADR-022). Every settlement, including
 * the paging lookahead, splits a positive gross into nonnegative fee and net.
 *
 * ## Paging
 *
 * The list answers `{ items }` with no `nextCursor`, and its cursor is the id
 * of the last row already seen. A page is therefore asked for with one row
 * more than it shows: the extra row proves there is more, and the last row
 * shown is the cursor. Guessing from a full page instead would offer a "next
 * page" that is empty whenever the total is a multiple of the page size.
 */

/**
 * `settledBy` (a user id) is on the detail response and not declared, so Zod
 * drops it: nothing renders it, and a React tree is serialized into the page.
 */
const settlementFields = z.object({
  id: z.string(),
  transactionId: z.string(),
  journalId: z.string(),
  payerOrganizationId: z.string(),
  payeeOrganizationId: z.string(),
  grossAmountMinor: positiveMinor,
  commissionAmountMinor: nonNegativeMinor,
  netAmountMinor: nonNegativeMinor,
  currency: z.string(),
  settledAt: utcInstant,
});

const settlementSchema = settlementFields.refine(
  ({ grossAmountMinor, commissionAmountMinor, netAmountMinor }) =>
    BigInt(grossAmountMinor) === BigInt(commissionAmountMinor) + BigInt(netAmountMinor),
  // Zod can continue after a failed pattern. Only convert validated strings.
  { when: ({ issues }) => issues.length === 0 },
);

export type Settlement = z.infer<typeof settlementSchema>;

const settlementItemsSchema = z.object({ items: z.array(settlementSchema) });

export interface SettlementPage {
  readonly items: readonly Settlement[];
  readonly nextCursor: string | null;
}

export const SETTLEMENTS_PER_PAGE = 20;

export interface SettlementListQuery {
  readonly view: SettlementView;
  readonly cursor?: string;
}

async function read<S extends z.ZodTypeAny>(
  session: WebSession,
  path: string,
  schema: S,
): Promise<ReadResult<z.infer<S>>> {
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path,
      credential: tenantCredential(session),
    });

    const parsed = schema.safeParse(response.data);
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (error instanceof GatewayRequestError) {
      if (error.status === 403) return { kind: 'FORBIDDEN' };
      // economic-service answers 404, never 403, for a settlement the caller
      // was not party to, so the screen renders it as absent.
      if (error.status === 404) return { kind: 'NOT_FOUND' };
      return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
    }
    throw error;
  }
}

export async function fetchSettlements(
  session: WebSession,
  query: SettlementListQuery,
): Promise<ReadResult<SettlementPage>> {
  const organizationId = actingOrganizationId(session);
  const incoming = query.view === 'RECEIVED';
  const search = new URLSearchParams({
    limit: String(SETTLEMENTS_PER_PAGE + 1),
    incoming: String(incoming),
  });
  if (query.cursor) search.set('cursor', query.cursor);

  // Even the extra row influences what the page discloses through nextCursor.
  const pageSchema = settlementItemsSchema.refine(({ items }) =>
    items.every(
      (row) => (incoming ? row.payeeOrganizationId : row.payerOrganizationId) === organizationId,
    ),
  );
  const result = await read(session, `/v1/settlements?${search.toString()}`, pageSchema);
  if (result.kind !== 'OK') return result;

  const rows = result.data.items;
  const items = rows.slice(0, SETTLEMENTS_PER_PAGE);
  const last = items[items.length - 1];
  const hasMore = rows.length > SETTLEMENTS_PER_PAGE;
  return { kind: 'OK', data: { items, nextCursor: hasMore && last ? last.id : null } };
}

export function fetchSettlement(
  session: WebSession,
  settlementId: string,
): Promise<ReadResult<Settlement>> {
  const organizationId = actingOrganizationId(session);
  const detailSchema = settlementSchema.refine(
    (row) =>
      row.id === settlementId &&
      (row.payerOrganizationId === organizationId || row.payeeOrganizationId === organizationId),
  );
  return read(session, `/v1/settlements/${encodeURIComponent(settlementId)}`, detailSchema);
}

// Keep this contract narrow. A proposal must never reach the page as a credit.
const settlementIdSchema = z.string().regex(/^STL_[0-9A-HJKMNP-TV-Z]{26}$/);
const returnIdSchema = z.string().regex(/^RET_[0-9A-HJKMNP-TV-Z]{26}$/);
const reversalSchema = z
  .object({
    settlementId: settlementIdSchema,
    transactionId: z.string().min(1),
    orderId: z.string().min(1),
    returnRequestId: returnIdSchema,
    payerOrganizationId: z.string().min(1),
    payeeOrganizationId: z.string().min(1),
    grossAmountMinor: positiveMinor,
    currency: z.literal('IRR'),
    simulated: z.literal(true),
    outcome: z.union([
      z.object({ status: z.enum(['UNLINKED', 'PENDING', 'REJECTED']) }).strict(),
      z.object({ status: z.literal('APPLIED'), grossMinor: positiveMinor }).strict(),
    ]),
  })
  .strict();

export type ReturnReversal = z.infer<typeof reversalSchema>;

export async function fetchReturnReversal(
  session: WebSession,
  settlementId: string,
  returnRequestId: string,
): Promise<ReadResult<ReturnReversal> | null> {
  if (
    !settlementIdSchema.safeParse(settlementId).success ||
    !returnIdSchema.safeParse(returnRequestId).success
  ) {
    return null;
  }
  return read(
    session,
    `/v1/settlements/${settlementId}/returns/${returnRequestId}`,
    reversalSchema,
  );
}
