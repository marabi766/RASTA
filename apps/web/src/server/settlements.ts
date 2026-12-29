import {
  ID_PREFIXES,
  MAX_AMOUNT_MINOR,
  ULID_REGEX,
  amountMinorSchema,
  currencySchema,
  organizationIdSchema,
  seedIdSchema,
} from '@rasta/contracts';
import { z } from 'zod';

import { callGateway, GatewayRequestError } from './gateway';
import { positiveMinor } from './finance-amounts';
import { utcInstant } from './instant';
import { rolesGuardAdmits } from './roles-guard';
import {
  actingOrganizationId,
  NoActingOrganization,
  sessionAuthority,
  tenantCredential,
  UnresolvedSessionOrganization,
} from './session-organization';
import { webServerEnv } from './env';
import type { WebSession } from './session';
import type { ReadResult } from './assets';
import { SETTLEMENT_READ_ROLES, SETTLEMENT_VIEWS } from '@/lib/settlement-fields';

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
 * Amounts stay decimal strings (ADR-022). Check the final split with bigint
 * on every row, including the lookahead, before deriving a cursor.
 *
 * ## Paging
 *
 * The list answers `{ items }` with no `nextCursor`, and its cursor is the id
 * of the last row already seen. A page is therefore asked for with one row
 * more than it shows: the extra row proves there is more, and the last row
 * shown is the cursor. Guessing from a full page instead would offer a "next
 * page" that is empty whenever the total is a multiple of the page size.
 */

// Bound canonical digits before amountMinorSchema converts them to bigint.
const minorUnits = z
  .string()
  .max(MAX_AMOUNT_MINOR.toString().length, { abort: true })
  .regex(/^(0|[1-9]\d*)$/, { abort: true })
  .pipe(amountMinorSchema);

// economic-service issues STL_<ULID>. There is no shared settlement prefix yet.
const SETTLEMENT_PREFIX = 'STL_';
const settlementIdSchema = z
  .string()
  .startsWith(SETTLEMENT_PREFIX)
  .refine((id) => ULID_REGEX.test(id.slice(SETTLEMENT_PREFIX.length)));

// Only the original posting belongs here. Reject unrecognized fields rather
// than silently dropping a reversal and presenting the original split alone.
const settlementFields = z.strictObject({
  id: settlementIdSchema,
  transactionId: seedIdSchema(ID_PREFIXES.transaction),
  journalId: seedIdSchema(ID_PREFIXES.journal),
  payerOrganizationId: organizationIdSchema,
  payeeOrganizationId: organizationIdSchema,
  grossAmountMinor: minorUnits.refine((value) => value !== '0'),
  commissionAmountMinor: minorUnits,
  netAmountMinor: minorUnits,
  currency: currencySchema,
  settledAt: utcInstant.refine((value) => value.endsWith('Z')),
  settledBy: z.string().optional(),
});

const settlementSchema = settlementFields
  .refine(
    ({
      payerOrganizationId,
      payeeOrganizationId,
      grossAmountMinor,
      commissionAmountMinor,
      netAmountMinor,
    }) =>
      payerOrganizationId !== payeeOrganizationId &&
      BigInt(grossAmountMinor) - BigInt(commissionAmountMinor) === BigInt(netAmountMinor),
    { when: ({ issues }) => issues.length === 0 },
  )
  // Detail includes the acting user. Keep that identity out of the React tree.
  .transform(({ settledBy, ...visible }) => {
    void settledBy;
    return visible;
  });

export type Settlement = z.infer<typeof settlementSchema>;

export interface SettlementPage {
  readonly items: readonly Settlement[];
  readonly nextCursor: string | null;
}

export const SETTLEMENTS_PER_PAGE = 20;

// A cursor belongs to one side of the list. Discard an invalid position as a unit.
export const settlementListQuerySchema = z.object({
  view: z.enum(SETTLEMENT_VIEWS),
  cursor: settlementIdSchema.optional(),
});
export type SettlementListQuery = Readonly<z.infer<typeof settlementListQuerySchema>>;

async function read<S extends z.ZodTypeAny>(
  session: WebSession,
  path: string,
  schema: S,
): Promise<ReadResult<z.infer<S>>> {
  try {
    const authority = sessionAuthority(session);
    if (!authority) throw new UnresolvedSessionOrganization();
    if (authority.organizationId === null) throw new NoActingOrganization();
    if (!rolesGuardAdmits(authority.roles, SETTLEMENT_READ_ROLES)) {
      return { kind: 'FORBIDDEN' };
    }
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
  const incoming = query.view === 'RECEIVED';
  const party = incoming ? 'payeeOrganizationId' : 'payerOrganizationId';
  const organizationId = actingOrganizationId(session);
  const limit = SETTLEMENTS_PER_PAGE + 1;
  const settlementItemsSchema = z.object({
    items: z.array(settlementSchema.refine((item) => item[party] === organizationId)).max(limit),
  });
  const search = new URLSearchParams({ limit: String(limit), incoming: String(incoming) });
  if (query.cursor) search.set('cursor', query.cursor);

  // Even the extra row influences what the page discloses through nextCursor.
  const result = await read(session, `/v1/settlements?${search.toString()}`, settlementItemsSchema);
  if (result.kind !== 'OK') return result;

  const rows = result.data.items;
  const items = rows.slice(0, SETTLEMENTS_PER_PAGE);
  const last = items[items.length - 1];
  const hasMore = rows.length > SETTLEMENTS_PER_PAGE;
  return { kind: 'OK', data: { items, nextCursor: hasMore && last ? last.id : null } };
}

export async function fetchSettlement(
  session: WebSession,
  settlementId: string,
): Promise<ReadResult<Settlement>> {
  if (!settlementIdSchema.safeParse(settlementId).success) return { kind: 'NOT_FOUND' };
  const organizationId = actingOrganizationId(session);
  const detail = settlementSchema.refine(
    (item) =>
      item.id === settlementId &&
      (item.payerOrganizationId === organizationId || item.payeeOrganizationId === organizationId),
  );
  return read(session, `/v1/settlements/${encodeURIComponent(settlementId)}`, detail);
}

const returnIdSchema = z.string().regex(/^RET_[0-9A-HJKMNP-TV-Z]{26}$/);
const reversalIdSchema = z.string().regex(/^SRV_[0-9A-HJKMNP-TV-Z]{26}$/);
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
      z
        .object({
          status: z.literal('APPLIED'),
          grossMinor: positiveMinor,
          // Older payer responses establish the credit without a lookup reference.
          reversalId: reversalIdSchema.optional(),
        })
        .strict(),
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
  const organizationId = actingOrganizationId(session);
  return read(
    session,
    `/v1/settlements/${settlementId}/returns/${returnRequestId}`,
    reversalSchema.refine(
      (row) =>
        row.settlementId === settlementId &&
        row.returnRequestId === returnRequestId &&
        row.payerOrganizationId === organizationId &&
        row.payerOrganizationId !== row.payeeOrganizationId &&
        (row.outcome.status !== 'APPLIED' ||
          BigInt(row.outcome.grossMinor) <= BigInt(row.grossAmountMinor)),
      { when: ({ issues }) => issues.length === 0 },
    ),
  );
}
