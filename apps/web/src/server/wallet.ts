import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  amountMinorSchema,
  ID_PREFIXES,
  MAX_AMOUNT_MINOR,
  prefixedIdSchema,
} from '@rasta/contracts';
import { z } from 'zod';
import { callGateway, GatewayRequestError } from './gateway';
import { actingOrganizationId, tenantCredential } from './session-organization';
import { transactionIdentity, transactionReader } from './transaction-access';
import { webServerEnv } from './env';
import { renderableDate } from './instant';
import { writeThroughGateway, type FieldMapping, type WriteResult } from './write';
import { IRR, MoneyInputError, moneyInputMessage, parseMoneyInput } from '@/lib/format';
import { TOP_UP_FIELDS, type TopUpFormField, type TopUpFormValues } from '@/lib/wallet-fields';
import type { WebSession } from './session';
import type { ReadResult } from './assets';

/**
 * Reading and topping up the organization wallet through the gateway
 * (ADR-058 § 3, ADR-059 § 3).
 *
 * Same shape as `assets.ts`/`maintenance.ts` for the reads. The one write —
 * top-up — exists because `economic-service` only ever credits a wallet
 * through the payment provider (`docs/06 § 6.10`); there is no endpoint that
 * conjures a balance, and this module does not pretend otherwise.
 *
 * **This MVP moves no real money** (`CLAUDE.md`, ADR-024). `provider()` below
 * reads the disclosure `economic-service` itself publishes — the UI shows
 * that sentence rather than writing its own, so the two can never disagree.
 */

// economic-service emits canonical decimals. Abort before either the contract
// or the wallet refinement can call BigInt on oversized or malformed text.
const balanceMinor = z
  .string()
  .max(MAX_AMOUNT_MINOR.toString().length, { abort: true })
  .regex(/^(0|[1-9]\d*)$/, { abort: true })
  .pipe(amountMinorSchema);

const balancesSchema = z
  .object({
    ledgerBalanceMinor: balanceMinor,
    pendingBalanceMinor: balanceMinor,
    availableBalanceMinor: balanceMinor,
  })
  .refine(
    ({ availableBalanceMinor, ledgerBalanceMinor, pendingBalanceMinor }) =>
      BigInt(availableBalanceMinor) === BigInt(ledgerBalanceMinor) - BigInt(pendingBalanceMinor),
  );

const walletSchema = balancesSchema.safeExtend({
  id: z.string(),
  organizationId: z.string(),
  currency: z.string(),
  status: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type Wallet = z.infer<typeof walletSchema>;

const holdSchema = z.object({
  id: z.string(),
  walletId: z.string(),
  amountMinor: balanceMinor.refine((amount) => amount !== '0'),
  currency: z.string(),
  status: z.string(),
  reference: z.string(),
  referenceType: z.string(),
  placedAt: renderableDate,
  resolvedAt: z.string().nullable().prefault(null),
  resolutionNote: z.string().nullable().prefault(null),
});

export type WalletHold = z.infer<typeof holdSchema>;

const holdsPageSchema = z.object({
  items: z.array(holdSchema),
});

export type HoldsPage = z.infer<typeof holdsPageSchema>;

const transactionSchema = z.object({
  ...transactionIdentity,
  transactionType: z.string(),
  status: z.string(),
  /** Whether HELD is proven (`presentTransactionStatus`). Absent from an older service: not proven. */
  heldProven: z.boolean().optional(),
  /**
   * What the transaction is for, fixed at creation (economic-service
   * `grossAmountMinor`; `views.ts` `toTransactionView`). A string of whole minor
   * units (the same shape the transaction detail accepts), never a number. It is **not** the net amount and **not** a statement
   * that a hold is active: the net is zero until settlement, and whether funds
   * are held is the wallet's holds list. Absent: `null`, shown as a dash.
   */
  grossAmountMinor: z
    .string()
    .regex(/^-?\d+$/, 'amount must be whole minor units')
    .nullable()
    .prefault(null),
  netAmountMinor: z.string(),
  currency: z.string(),
  occurredAt: renderableDate,
  sourceType: z.string().nullable().prefault(null),
  sourceReference: z.string().nullable().prefault(null),
  disputeReason: z.string().nullable().prefault(null),
  settledAt: z.string().nullable().prefault(null),
  failureReason: z.string().nullable().prefault(null),
});

// List scope is tenant-bound even for platform readers. Reject the whole page
// (including its cursor) before projecting away the parties for the screen.
const transactionPageSchema = (organizationId: string, includeIncoming: boolean) =>
  z.object({
    items: z.array(
      transactionSchema.transform((transaction, ctx) => {
        const { organizationId: payer, counterpartyOrganizationId: payee, ...row } = transaction;
        if (payer === organizationId || (includeIncoming && payee === organizationId)) return row;
        ctx.addIssue({ code: 'custom', message: 'Transaction outside requested scope' });
        return z.NEVER;
      }),
    ),
    nextCursor: z.string().nullable().prefault(null),
    hasMore: z.boolean().prefault(false),
  });

export type TransactionPage = z.infer<ReturnType<typeof transactionPageSchema>>;
export type WalletTransaction = TransactionPage['items'][number];

const providerSchema = z.object({
  provider: z.string(),
  simulated: z.boolean(),
  // The service also sends an English `notice`. It is deliberately not kept:
  // what the person reads is `providerNotice(simulated)` (lib/wallet-fields.ts),
  // worded here from the boolean, so a reworded or missing sentence cannot put
  // English on the page. `simulated` stays required — a read without it is
  // MALFORMED and the top-up is withheld (fail closed).
});

export type PaymentProviderDisclosure = z.infer<typeof providerSchema>;

// Re-exported so a screen needs one import for both this module's results and
// `assets.ts`'s — the shape is identical, and only one module should define it.
export type { ReadResult };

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
      if (error.status === 404) return { kind: 'NOT_FOUND' };
      return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
    }
    throw error;
  }
}

export async function fetchWallet(
  session: WebSession,
  currency = IRR.code,
): Promise<ReadResult<Wallet>> {
  const organizationId = actingOrganizationId(session);
  return read(
    session,
    `/v1/wallets/me?currency=${encodeURIComponent(currency)}`,
    walletSchema.refine(
      (wallet) => wallet.organizationId === organizationId && wallet.currency === currency,
    ),
  );
}

export function fetchHolds(
  session: WebSession,
  walletId: string,
  status?: string,
  currency = IRR.code,
): Promise<ReadResult<HoldsPage>> {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  const query = params.toString();
  return read(
    session,
    `/v1/wallets/${encodeURIComponent(walletId)}/holds${query ? `?${query}` : ''}`,
    holdsPageSchema.refine(({ items }) =>
      items.every((hold) => hold.walletId === walletId && hold.currency === currency),
    ),
  );
}

export interface TransactionListQuery {
  readonly includeIncoming?: boolean;
  readonly status?: string;
  readonly transactionType?: string;
  readonly cursor?: string;
}

/** How many rows one page shows. The service caps it far higher; this is a screen. */
export const TRANSACTIONS_PER_PAGE = 20;

export async function fetchTransactions(
  session: WebSession,
  query: TransactionListQuery = {},
): Promise<ReadResult<TransactionPage>> {
  const reader = transactionReader(session);
  if (!reader) return { kind: 'FORBIDDEN' };

  const includeIncoming = query.includeIncoming === true;
  const params = new URLSearchParams({ limit: String(TRANSACTIONS_PER_PAGE) });
  if (includeIncoming) params.set('includeIncoming', 'true');
  if (query.status) params.set('status', query.status);
  if (query.transactionType) params.set('transactionType', query.transactionType);
  if (query.cursor) params.set('cursor', query.cursor);

  return read(
    session,
    `/v1/transactions?${params.toString()}`,
    transactionPageSchema(reader.organizationId, includeIncoming),
  );
}

export function fetchPaymentProvider(
  session: WebSession,
): Promise<ReadResult<PaymentProviderDisclosure>> {
  return read(session, '/v1/wallets/provider', providerSchema);
}

// ---------------------------------------------------------------------------
// Top-up — the one write in this module
// ---------------------------------------------------------------------------

// Mirror payment-replay.ts's TERMINAL_FAILURE_REASONS. CAPTURE_NOT_CREDITED
// is compensated; CAPTURED_NOT_CREDITED can still credit the wallet (ADR-064).
const terminalFailureReason = z.enum([
  'PROVIDER_DECLINED',
  'INSUFFICIENT_FUNDS',
  'ISSUER_TIMEOUT',
  'NOT_PERMITTED',
  'PROVIDER_UNAVAILABLE',
  'UNSUPPORTED_DIRECTIVE',
  'DECLINED',
  'CAPTURE_DECLINED',
  'CAPTURE_NOT_CREDITED',
  'WALLET_BALANCE_LIMIT',
]);

// economic-service returns 201 for both terminal outcomes, including replays.
// A legacy receipt without authenticated binding cannot settle a held submission.
const topUpReceipt = z.strictObject({
  receiptProof: z.string().regex(/^[0-9a-f]{64}$/),
  paymentIntentId: prefixedIdSchema(ID_PREFIXES.payment),
  amountMinor: balanceMinor.refine((amount) => amount !== '0'),
  currency: z.literal(IRR.code),
  provider: z.literal('mock'),
  simulated: z.literal(true),
});

const topUpResultSchema = z.discriminatedUnion('status', [
  topUpReceipt.extend({
    status: z.literal('CAPTURED'),
    transactionId: prefixedIdSchema(ID_PREFIXES.transaction),
    journalId: prefixedIdSchema(ID_PREFIXES.journal),
    balances: balancesSchema.optional(),
    failureReason: z.null().optional(),
  }),
  topUpReceipt.extend({
    status: z.literal('FAILED'),
    transactionId: z.null(),
    journalId: z.null(),
    balances: z.null(),
    failureReason: terminalFailureReason,
  }),
]);

// Mirror economic-service's topUpProof. Never pass the proof through to form state.
const boundTopUpResult = (
  session: WebSession,
  walletId: string,
  submissionId: string,
  amountMinor: string,
  receipt: z.infer<typeof topUpResultSchema>,
) => {
  if (receipt.amountMinor !== amountMinor) return null;
  const organizationId = actingOrganizationId(session);
  const issuer = webServerEnv().OIDC_ISSUER_URL.replace(/\/+$/, '');
  const { subject, accessToken } = session;
  if (!organizationId || !issuer || !subject || !accessToken) return null;
  const { receiptProof, ...result } = receipt;
  const expected = createHmac('sha256', accessToken)
    .update(
      JSON.stringify([
        'rasta/wallet/top-up/v1',
        organizationId,
        issuer,
        subject,
        walletId,
        submissionId,
        result.amountMinor,
        result.currency,
        result.provider,
        result.simulated,
        result.paymentIntentId,
        result.status,
        result.transactionId,
        result.journalId,
        result.failureReason ?? null,
        result.balances
          ? [
              result.balances.ledgerBalanceMinor,
              result.balances.pendingBalanceMinor,
              result.balances.availableBalanceMinor,
            ]
          : null,
      ]),
    )
    .digest();
  return timingSafeEqual(expected, Buffer.from(receiptProof, 'hex')) ? result : null;
};

export type TopUpResult = NonNullable<ReturnType<typeof boundTopUpResult>>;

export interface TopUpRequest {
  readonly amountMinor: string;
}

export const TOP_UP_FIELD_MAPPING: FieldMapping<TopUpFormField> = {
  paths: { amountMinor: 'amountMinor' },
  messages: {
    'A top-up must be positive': 'مبلغ باید بیشتر از صفر باشد',
    'Missing Idempotency-Key': 'درخواست دوباره ارسال شد؛ صفحه را تازه کنید',
  },
};

export function topUpFormValues(form: FormData): TopUpFormValues {
  const values: Record<TopUpFormField, string> = { amountMinor: '' };
  for (const field of TOP_UP_FIELDS) {
    const raw = form.get(field);
    values[field] = typeof raw === 'string' ? raw : '';
  }
  return values;
}

export type ParsedTopUpForm =
  | { readonly ok: true; readonly request: TopUpRequest }
  | { readonly ok: false; readonly fieldErrors: Partial<Record<TopUpFormField, string>> };

/**
 * Reads what a person typed the same way `MoneyField` would, without the
 * client component: `parseMoneyInput` accepts Persian, Arabic-Indic and Latin
 * digits and every grouping mark a keyboard or a paste produces, and never
 * produces a `number` — a rial amount routinely exceeds
 * `Number.MAX_SAFE_INTEGER`.
 */
export function parseTopUpForm(values: TopUpFormValues): ParsedTopUpForm {
  const raw = values.amountMinor.trim();
  if (raw === '') {
    return { ok: false, fieldErrors: { amountMinor: 'مبلغ را وارد کنید' } };
  }
  try {
    const minor = parseMoneyInput(raw, IRR);
    if (minor <= 0n) {
      return { ok: false, fieldErrors: { amountMinor: 'مبلغ باید بیشتر از صفر باشد' } };
    }
    return { ok: true, request: { amountMinor: minor.toString() } };
  } catch (cause) {
    if (cause instanceof MoneyInputError) {
      return { ok: false, fieldErrors: { amountMinor: moneyInputMessage(cause.failure, IRR) } };
    }
    throw cause;
  }
}

// The shared writer maps 422 details to local text. Keep this closed code
// private to the adapter so the form retains the signed submission and amount.
const TOP_UP_UNRESOLVED = 'TOP_UP_UNRESOLVED';

export async function topUpWallet(
  session: WebSession,
  walletId: string,
  request: TopUpRequest,
  submissionId: string,
  fetchImpl?: typeof fetch,
): Promise<WriteResult<TopUpResult, TopUpFormField>> {
  const { amountMinor } = request;
  const result = await writeThroughGateway(session, {
    path: `/v1/wallets/${encodeURIComponent(walletId)}/top-up`,
    body: request,
    submissionId,
    schema: topUpResultSchema,
    mapping: {
      ...TOP_UP_FIELD_MAPPING,
      byDetailCode: { [TOP_UP_UNRESOLVED]: TOP_UP_UNRESOLVED },
    },
    fetchImpl,
  });
  if (result.kind === 'CREATED') {
    const data = boundTopUpResult(session, walletId, submissionId, amountMinor, result.data);
    return data
      ? { ...result, data }
      : { kind: 'UNKNOWN_OUTCOME', correlationId: result.correlationId };
  }
  if (
    result.kind === 'INVALID' &&
    (result.message?.includes(TOP_UP_UNRESOLVED) ||
      result.fieldErrors.amountMinor === TOP_UP_UNRESOLVED)
  ) {
    return { kind: 'UNKNOWN_OUTCOME', correlationId: result.correlationId };
  }
  return result;
}
