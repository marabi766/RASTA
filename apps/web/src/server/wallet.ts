import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  ID_PREFIXES,
  MAX_AMOUNT_MINOR,
  MIN_SIGNED_AMOUNT_MINOR,
  amountMinorSchema,
  prefixedIdSchema,
  seedIdSchema,
  signedAmountMinorSchema,
  topUpReceiptMessage,
  topUpReceiptProof,
} from '@rasta/contracts';
import { z } from 'zod';
import { credentialFetch } from './credential-fetch';
import { callGateway, GatewayRequestError } from './gateway';
import { financialReader, transactionIdentity } from './financial-read';
import { signPayload, verifyPayload } from './signed-payload';
import { actingOrganizationId, tenantCredential } from './session-organization';
import { webServerEnv } from './env';
import { renderableDate, utcInstant } from './instant';
import {
  PAYMENT_PAGE_SIZE,
  allowsPaymentPosting,
  paymentPage,
  paymentPosting,
  type PaymentHistoryFilter,
  type PaymentPage,
  type PaymentPosting,
} from './payment-intents';
import { writeThroughGateway, type FieldMapping, type WriteResult } from './write';
import { IRR, MoneyInputError, moneyInputMessage, parseMoneyInput } from '@/lib/format';
import { transactionStatusOptions } from '@/lib/labels';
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
 * **This MVP moves no real money** (ADR-024). The page and the submit action
 * both require the simulated provider disclosed by economic-service.
 */

const walletIdSchema = seedIdSchema(ID_PREFIXES.wallet);

// Bound the input before converting it to bigint, including on malformed reads.
const boundedMinor = z
  .string()
  .max(MAX_AMOUNT_MINOR.toString().length, { abort: true })
  .regex(/^(0|[1-9]\d*)$/, { abort: true })
  .pipe(amountMinorSchema);
const boundedPositiveMinor = boundedMinor.refine((value) => value !== '0');
const boundedSignedMinor = z
  .string()
  .max(MIN_SIGNED_AMOUNT_MINOR.toString().length, { abort: true })
  .pipe(signedAmountMinorSchema);

const balancesSchema = z
  .object({
    ledgerBalanceMinor: boundedMinor,
    pendingBalanceMinor: boundedMinor,
    availableBalanceMinor: boundedMinor,
  })
  .refine(
    ({ ledgerBalanceMinor, pendingBalanceMinor, availableBalanceMinor }) =>
      BigInt(ledgerBalanceMinor) === BigInt(pendingBalanceMinor) + BigInt(availableBalanceMinor),
    { when: ({ issues }) => issues.length === 0 },
  );

const walletSchema = balancesSchema.safeExtend({
  id: walletIdSchema,
  organizationId: z.string(),
  currency: z.literal(IRR.code),
  status: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type Wallet = z.infer<typeof walletSchema>;

const holdSchema = z.object({
  id: z.string(),
  walletId: walletIdSchema,
  amountMinor: boundedPositiveMinor,
  currency: z.literal(IRR.code),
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

const transactionSchema = transactionIdentity.extend({
  status: z.string(),
  /** Whether HELD is proven (`presentTransactionStatus`). Absent from an older service: not proven. */
  heldProven: z.boolean().optional(),
  /**
   * What the transaction is for, fixed at creation (economic-service
   * `grossAmountMinor`; `views.ts` `toTransactionView`). A non-negative BIGINT
   * in minor units, encoded as a string. It is **not** the net amount and **not** a statement
   * that a hold is active: the net is zero until settlement, and whether funds
   * are held is the wallet's holds list. Absent: `null`, shown as a dash.
   */
  grossAmountMinor: boundedMinor.nullable().prefault(null),
  commissionAmountMinor: z.literal('0').optional().catch(undefined),
  netAmountMinor: boundedSignedMinor,
  currency: z.literal(IRR.code),
  occurredAt: renderableDate,
  sourceType: z.string().nullable().prefault(null),
  sourceReference: z.string().nullable().prefault(null),
  disputeReason: z.string().nullable().prefault(null),
  settledAt: z.string().nullable().prefault(null),
  failureReason: z.string().nullable().prefault(null),
});

// Bind the evidence to this response only. Party IDs, business line and fee
// stay out of the display DTO even when a transaction has no payment link.
const rowPostings = new WeakMap<object, PaymentPosting>();
const orderSuppliers = new WeakMap<object, string>();

const transactionPageSchema = (organizationId: string, includeIncoming: boolean, type?: string) => {
  const visibleRow = transactionSchema.transform((tx, ctx) => {
    const {
      organizationId: payer,
      counterpartyOrganizationId: payee,
      businessLine,
      commissionAmountMinor,
      ...row
    } = tx;
    void commissionAmountMinor;
    const party = payer === organizationId || (includeIncoming && payee === organizationId);
    if (!party || (type && row.transactionType !== type)) {
      ctx.addIssue({ code: 'custom', message: 'Transaction outside the requested scope' });
      return z.NEVER;
    }
    if (row.sourceType === 'PAYMENT_INTENT') {
      const posting = paymentPosting.safeParse(tx).data;
      if (posting) rowPostings.set(row, posting);
    } else if (
      row.sourceType === 'ORDER' &&
      row.transactionType === 'MARKETPLACE_ORDER' &&
      (businessLine === null || businessLine === 'PARTS') &&
      payer === organizationId &&
      payee &&
      payee !== payer
    ) {
      orderSuppliers.set(row, payee);
    }
    return row;
  });

  return z
    .object({
      items: z.array(visibleRow),
      nextCursor: transactionIdentity.shape.id.nullable(),
      hasMore: z.boolean(),
    })
    .refine(({ items, nextCursor, hasMore }) =>
      hasMore ? nextCursor !== null && nextCursor === items.at(-1)?.id : nextCursor === null,
    );
};

export type TransactionPage = z.infer<ReturnType<typeof transactionPageSchema>>;
export type WalletTransaction = TransactionPage['items'][number];

export function walletOrderSupplier(row: WalletTransaction): string | undefined {
  return orderSuppliers.get(row);
}

// Strip the service's English notice. The screen renders its own Persian disclosure.
const providerSchema = z.object({
  provider: z.literal('mock'),
  simulated: z.literal(true),
});

export type PaymentProviderDisclosure = z.infer<typeof providerSchema>;

// Re-exported so a screen needs one import for both this module's results and
// `assets.ts`'s — the shape is identical, and only one module should define it.
export type { ReadResult };

async function read<S extends z.ZodTypeAny>(
  session: WebSession,
  path: string,
  schemaFor: (organizationId: string) => S,
): Promise<ReadResult<z.infer<S>>> {
  const reader = financialReader(session);
  if (!reader) return { kind: 'FORBIDDEN' };
  const schema = schemaFor(reader.organizationId);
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
  return read(
    session,
    `/v1/wallets/me?currency=${encodeURIComponent(currency)}`,
    (organizationId) =>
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
  if (!walletIdSchema.safeParse(walletId).success) return Promise.resolve({ kind: 'FORBIDDEN' });
  if (status) params.set('status', status);
  const query = params.toString();
  return read(
    session,
    `/v1/wallets/${encodeURIComponent(walletId)}/holds${query ? `?${query}` : ''}`,
    () =>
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

export function walletPaymentPostings(
  wallet: Wallet,
  transactions: ReadResult<TransactionPage>,
  history: ReadResult<PaymentPage>,
  filter: PaymentHistoryFilter,
): ReadonlyMap<string, PaymentPosting> {
  const postings = new Map<string, PaymentPosting>();
  if (transactions.kind !== 'OK' || history.kind !== 'OK') return postings;
  const rows = transactions.data.items;
  if (rows.length > TRANSACTIONS_PER_PAGE) return postings;
  for (const row of rows) {
    const posting = rowPostings.get(row);
    if (!posting || !allowsPaymentPosting(history.data, wallet, posting, filter)) continue;
    // A second claim on either end makes the association ambiguous, even
    // when the second transaction itself would not qualify as a credit.
    const conflicting = rows.some(
      (other) =>
        other !== row &&
        (other.id === row.id ||
          (other.sourceType === 'PAYMENT_INTENT' && other.sourceReference === posting.paymentId)),
    );
    if (!conflicting) postings.set(row.id, posting);
  }
  return postings;
}

export async function fetchTransactions(
  session: WebSession,
  query: TransactionListQuery = {},
): Promise<ReadResult<TransactionPage>> {
  const includeIncoming = query.includeIncoming === true;
  const params = new URLSearchParams({ limit: String(TRANSACTIONS_PER_PAGE) });
  if (includeIncoming) params.set('includeIncoming', 'true');
  if (query.status) params.set('status', query.status);
  if (query.transactionType) {
    if (!transactionSchema.shape.transactionType.safeParse(query.transactionType).success) {
      return { kind: 'FORBIDDEN' };
    }
    params.set('transactionType', query.transactionType);
  }
  if (query.cursor !== undefined) {
    if (!transactionIdentity.shape.id.safeParse(query.cursor).success) return { kind: 'FORBIDDEN' };
    params.set('cursor', query.cursor);
  }

  return read(session, `/v1/transactions?${params.toString()}`, (organizationId) =>
    transactionPageSchema(organizationId, includeIncoming, query.transactionType).refine(
      ({ items }) =>
        items.length <= TRANSACTIONS_PER_PAGE &&
        new Set(items.map(({ id }) => id)).size === items.length &&
        items.every(
          ({ id, status }) => id !== query.cursor && (!query.status || status === query.status),
        ),
    ),
  );
}

// The service seeks towards older rows only. Null is the first page, which
// must be reachable from page two without manufacturing a transaction ID.
const RETURN_DEPTH = 16;
const TRANSACTION_TRAIL_TTL_SECONDS = 15 * 60;
const REQUEST_TIMEOUT = 408;
const TOO_MANY_REQUESTS = 429;
const SERVER_ERROR = 500;
const boundary = transactionIdentity.shape.id.nullable();
const transactionTrail = z.object({
  cursors: z.array(boundary).max(RETURN_DEPTH),
  origin: z.object({ id: transactionIdentity.shape.id, cursor: boundary }).optional(),
});

export interface TransactionPosition {
  readonly cursor?: string;
  readonly transactionTrail?: string;
}

export type WalletTransactionQuery = Pick<TransactionListQuery, 'status' | 'transactionType'> &
  TransactionPosition;

export interface TransactionNavigation {
  readonly restarted: boolean;
  readonly previous?: TransactionPosition;
  readonly newest?: TransactionPosition;
  readonly next?: TransactionPosition;
}

interface WalletPaymentPostings {
  readonly postings?: ReadonlyMap<string, PaymentPosting>;
  readonly posting?: PaymentPosting;
}

interface WalletTransactions {
  readonly query: WalletTransactionQuery;
  readonly transactions: ReadResult<TransactionPage>;
  readonly paymentPostings: (
    history: ReadResult<PaymentPage>,
    filter: PaymentHistoryFilter,
    transactionId?: string,
  ) => Promise<WalletPaymentPostings>;
  readonly navigation: (posting?: PaymentPosting) => TransactionNavigation;
}

/** A trail carries only scoped list boundaries. Never sign a payment ID or credit evidence. */
export async function fetchWalletTransactions(
  session: WebSession,
  wallet: ReadResult<Wallet>,
  params: {
    status?: string;
    transactionType?: string;
    cursor?: unknown;
    transactionTrail?: unknown;
  },
): Promise<WalletTransactions> {
  const status = transactionStatusOptions.find(({ value }) => value === params.status)?.value;
  const { transactionType } = params;
  const walletId = wallet.kind === 'OK' ? wallet.data.id : undefined;
  const purpose = (target: string | null): string =>
    `wallet-transactions/v1:${JSON.stringify([walletId, status, transactionType, target])}`;
  const cursor = transactionIdentity.shape.id.safeParse(params.cursor).data;
  const token = typeof params.transactionTrail === 'string' ? params.transactionTrail : undefined;
  const verified = verifyPayload(session, purpose(cursor ?? null), token, transactionTrail);
  // Existing deep links can start a walk at a single service-scoped cursor.
  // Never downgrade a mismatched signed walk to such a link.
  const restarted =
    (params.cursor !== undefined && !cursor) ||
    (params.transactionTrail !== undefined && !verified);
  const filters = { status, transactionType };
  const transactions = await fetchTransactions(session, {
    ...filters,
    cursor: restarted ? undefined : cursor,
  });
  // Keep the boundary for a transient retry, never after the owner rejects it.
  const retryable =
    transactions.kind === 'UNAVAILABLE' &&
    (transactions.status >= SERVER_ERROR ||
      transactions.status === REQUEST_TIMEOUT ||
      transactions.status === TOO_MANY_REQUESTS);
  const query: WalletTransactionQuery =
    !restarted && (transactions.kind === 'OK' || retryable)
      ? { ...filters, cursor, transactionTrail: token }
      : filters;
  const trail = restarted ? [] : (verified?.cursors ?? []);
  const origin =
    !restarted &&
    transactions.kind === 'OK' &&
    verified?.origin &&
    !transactions.data.items.some(({ id }) => id === verified.origin?.id)
      ? verified.origin
      : undefined;

  async function paymentPostings(
    history: ReadResult<PaymentPage>,
    filter: PaymentHistoryFilter,
    transactionId?: string,
  ): Promise<WalletPaymentPostings> {
    if (wallet.kind !== 'OK' || transactions.kind !== 'OK' || history.kind !== 'OK') return {};
    const postings = walletPaymentPostings(wallet.data, transactions, history, filter);
    if (!transactionId) return { postings };
    if (origin?.id !== transactionId) {
      return { postings, posting: postings.get(transactionId) };
    }

    // A signed origin locates a page, never a payment. Re-read the scoped
    // source and reject conflicting claims on either page before any detail read.
    const original = await fetchTransactions(session, {
      ...filters,
      cursor: origin.cursor ?? undefined,
    });
    const posting = walletPaymentPostings(wallet.data, original, history, filter).get(
      transactionId,
    );
    const conflict =
      posting &&
      transactions.data.items.some(
        (row) => row.sourceType === 'PAYMENT_INTENT' && row.sourceReference === posting.paymentId,
      );
    return { postings, posting: conflict ? undefined : posting };
  }

  function navigation(posting?: PaymentPosting): TransactionNavigation {
    if (transactions.kind !== 'OK') return { restarted };
    const { nextCursor } = transactions.data;
    const previous = trail.at(-1);
    const source = posting
      ? origin?.id === posting.transactionId
        ? origin
        : { id: posting.transactionId, cursor: query.cursor ?? null }
      : undefined;
    const position = (target: string | null, cursors: (string | null)[]): TransactionPosition => {
      const payload = { cursors, origin: source?.cursor === target ? undefined : source };
      return {
        cursor: target ?? undefined,
        transactionTrail:
          cursors.length || payload.origin
            ? signPayload(session, purpose(target), payload, TRANSACTION_TRAIL_TTL_SECONDS)
            : undefined,
      };
    };
    return {
      restarted,
      previous: previous === undefined ? undefined : position(previous, trail.slice(0, -1)),
      newest: query.cursor && previous !== null ? position(null, []) : undefined,
      next:
        nextCursor && !trail.includes(nextCursor)
          ? position(nextCursor, [...trail, query.cursor ?? null].slice(-RETURN_DEPTH))
          : undefined,
    };
  }
  return { query, transactions, paymentPostings, navigation };
}

export function fetchPaymentProvider(
  session: WebSession,
): Promise<ReadResult<PaymentProviderDisclosure>> {
  return read(session, '/v1/wallets/provider', () => providerSchema);
}

const REFERENCE_PURPOSE = 'rasta:wallet-top-up-reference:v1';
const TOP_UP_SUBMISSION = /^sub_[A-Za-z0-9_-]{38}$/;
const topUpReferenceSchema = z.strictObject({
  paymentIntentId: prefixedIdSchema(ID_PREFIXES.payment),
  referenceProof: topUpReceiptProof.schema,
});

/**
 * Resolve only a just-validated submission or its sealed snapshot. The owner
 * binds the reference to this reader and the original request on every read.
 * A reference can select a payment for inspection. It cannot settle the hold.
 */
export async function readTopUpReference(
  session: WebSession,
  walletId: string,
  submissionId: string,
  amountMinor: string,
): Promise<ReadResult<string>> {
  const reader = financialReader(session);
  if (
    !reader ||
    reader.organizationId !== actingOrganizationId(session) ||
    !session.subject ||
    !session.accessToken ||
    !walletIdSchema.safeParse(walletId).success ||
    !boundedPositiveMinor.safeParse(amountMinor).success ||
    !TOP_UP_SUBMISSION.test(submissionId)
  )
    return { kind: 'FORBIDDEN' };

  try {
    const env = webServerEnv();
    const response = await callGateway<unknown>({
      baseUrl: env.API_GATEWAY_URL,
      path: '/v1/wallets/' + encodeURIComponent(walletId) + '/top-up/reference',
      credential: tenantCredential(session),
      fetchImpl: (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set('x-top-up-submission', submissionId);
        return credentialFetch(url, { ...init, headers });
      },
    });
    const parsed = topUpReferenceSchema.safeParse(response.data);
    const malformed = { kind: 'MALFORMED', correlationId: response.correlationId } as const;
    if (!parsed.success) return malformed;
    const { paymentIntentId, referenceProof } = parsed.data;
    const expected = createHmac(topUpReceiptProof.algorithm, session.accessToken)
      .update(
        JSON.stringify([
          REFERENCE_PURPOSE,
          reader.organizationId,
          env.OIDC_ISSUER_URL.replace(/\/+$/, ''),
          session.subject,
          walletId,
          submissionId,
          paymentIntentId,
          amountMinor,
          IRR.code,
        ]),
      )
      .digest();
    return timingSafeEqual(Buffer.from(referenceProof, topUpReceiptProof.encoding), expected)
      ? { kind: 'OK', data: paymentIntentId }
      : malformed;
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 401 || error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 404) return { kind: 'NOT_FOUND' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}

/** The submit action can attach only a verified ID to its unconfirmed outcome. */
export async function fetchTopUpReference(
  session: WebSession,
  walletId: string,
  submissionId: string,
  amountMinor: string,
): Promise<string | undefined> {
  const result = await readTopUpReference(session, walletId, submissionId, amountMinor);
  return result.kind === 'OK' ? result.data : undefined;
}

const paymentId = seedIdSchema(ID_PREFIXES.payment);
const unresolvedBase = providerSchema.extend({
  id: paymentId,
  organizationId: seedIdSchema(ID_PREFIXES.organization),
  walletId: walletIdSchema,
  currency: z.literal(IRR.code),
  amountMinor: boundedPositiveMinor,
  createdAt: utcInstant,
  refundedAt: z.null(),
  failedAt: z.null().optional(),
});

// ADR-064: a capture is still open only while the refund has an unfinished step.
// Check the filtered contract even on the extra row used to detect another page.
const unresolvedIntent = z.discriminatedUnion('status', [
  unresolvedBase.extend({
    status: z.enum(['CREATED', 'AUTHORIZED']),
    capturedAt: z.null(),
    transactionId: z.null(),
    failureReason: z.string().nullable(),
  }),
  unresolvedBase.extend({
    status: z.literal('CAPTURED'),
    capturedAt: utcInstant,
    transactionId: seedIdSchema(ID_PREFIXES.transaction),
    failureReason: z.enum([
      'REFUND_REQUESTED',
      'REFUND_UNKNOWN',
      'REFUNDED_NOT_REVERSED',
      'REFUND_DECLINED_RELEASE_PENDING',
    ]),
  }),
]);
const unresolvedPage = z.object({ items: z.array(unresolvedIntent).max(PAYMENT_PAGE_SIZE + 1) });

export async function fetchUnresolvedPaymentIntents(
  session: WebSession,
  wallet: Pick<Wallet, 'id' | 'organizationId' | 'currency'>,
  cursor?: string,
): Promise<ReadResult<PaymentPage>> {
  const reader = financialReader(session);
  if (
    !reader ||
    reader.organizationId !== wallet.organizationId ||
    !walletIdSchema.safeParse(wallet.id).success ||
    wallet.currency !== IRR.code ||
    !paymentId.optional().safeParse(cursor).success
  ) {
    return { kind: 'FORBIDDEN' };
  }
  const query = new URLSearchParams({ limit: String(PAYMENT_PAGE_SIZE + 1), unresolved: 'true' });
  if (cursor) query.set('cursor', cursor);
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `/v1/payment-intents?${query}`,
      method: 'GET',
      credential: tenantCredential(session),
    });
    const parsed = unresolvedPage.safeParse(response.data);
    const malformed = { kind: 'MALFORMED', correlationId: response.correlationId } as const;
    if (!parsed.success) return malformed;
    const { items } = parsed.data;
    const seen = new Set(cursor ? [cursor] : []);
    for (const row of items) {
      if (
        row.organizationId !== reader.organizationId ||
        row.walletId !== wallet.id ||
        seen.has(row.id)
      ) {
        return malformed;
      }
      seen.add(row.id);
    }
    const rows = items.map((row) => ({
      id: row.id,
      organizationId: row.organizationId,
      walletId: row.walletId,
      createdAt: row.createdAt,
      amountMinor: row.amountMinor,
      transactionId: row.transactionId,
      capturedAt: row.capturedAt,
      refundedAt: row.refundedAt,
      progress: row.status === 'CAPTURED' ? row.failureReason : row.status,
    }));
    return { kind: 'OK', data: paymentPage(rows, cursor) };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    // A resolved, unknown or foreign boundary has the same refusal. Restart once
    // in the same scope without looking up the intent or revealing why it left.
    if (
      cursor &&
      error.status === 400 &&
      error.problem?.code === 'VALIDATION_FAILED' &&
      error.problem.details?.length === 1 &&
      error.problem.details[0]?.path === 'cursor'
    ) {
      return fetchUnresolvedPaymentIntents(session, wallet);
    }
    if (error.status === 401 || error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 404) return { kind: 'NOT_FOUND' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}

// ---------------------------------------------------------------------------
// Top-up — the one write in this module
// ---------------------------------------------------------------------------

// Only a capture from the enabled MVP provider confirms this write. A contradictory
// 2xx must stay unresolved, even if the credit has already been posted.
const topUpReceipt = z.strictObject({
  ...providerSchema.shape,
  receiptProof: topUpReceiptProof.schema,
  paymentIntentId: prefixedIdSchema(ID_PREFIXES.payment),
  amountMinor: boundedPositiveMinor,
  currency: z.literal(IRR.code),
  // The service binds these through the authenticated route and key. Check any echoes too.
  organizationId: z.string().optional(),
  walletId: z.string().optional(),
  submissionId: z.string().optional(),
  idempotencyKey: z.string().optional(),
});

// Only a terminal mock failure can release the submission. Timeout and
// availability codes here are explicit mock replies, never transport errors.
const terminalMockFailure = z.enum([
  // Failed legacy mock intents replay their stored reason verbatim.
  'DECLINED',
  // MockPaymentProvider directives and PaymentService decline fallbacks.
  'PROVIDER_DECLINED',
  'INSUFFICIENT_FUNDS',
  'ISSUER_TIMEOUT',
  'NOT_PERMITTED',
  'PROVIDER_UNAVAILABLE',
  'UNSUPPORTED_DIRECTIVE',
  'CAPTURE_DECLINED',
  // Confirmed compensation only. CAPTURED_NOT_CREDITED can still credit (ADR-064).
  'WALLET_BALANCE_LIMIT',
  'CAPTURE_NOT_CREDITED',
]);

const topUpResultSchema = z.discriminatedUnion('status', [
  topUpReceipt.extend({
    status: z.literal('CAPTURED'),
    transactionId: prefixedIdSchema(ID_PREFIXES.transaction),
    journalId: prefixedIdSchema(ID_PREFIXES.journal),
    failureReason: z.null().prefault(null),
    balances: balancesSchema,
  }),
  topUpReceipt.extend({
    status: z.literal('FAILED'),
    transactionId: z.null(),
    journalId: z.null(),
    failureReason: terminalMockFailure,
    balances: z.null(),
  }),
]);

function publicReceipt({ receiptProof, ...receipt }: z.infer<typeof topUpResultSchema>) {
  void receiptProof;
  return receipt;
}

export type TopUpResult = ReturnType<typeof publicReceipt>;
type TopUpOutcome =
  | WriteResult<Extract<TopUpResult, { status: 'CAPTURED' }>, TopUpFormField>
  | { readonly kind: 'DECLINED'; readonly correlationId: string };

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
    if (minor > MAX_AMOUNT_MINOR) {
      return { ok: false, fieldErrors: { amountMinor: 'مبلغ از حد مجاز بیشتر است' } };
    }
    return { ok: true, request: { amountMinor: minor.toString() } };
  } catch (cause) {
    if (cause instanceof MoneyInputError) {
      return { ok: false, fieldErrors: { amountMinor: moneyInputMessage(cause.failure, IRR) } };
    }
    throw cause;
  }
}

export async function topUpWallet(
  session: WebSession,
  walletId: string,
  request: TopUpRequest,
  submissionId: string,
  fetchImpl?: typeof fetch,
): Promise<TopUpOutcome> {
  const { amountMinor } = request;
  const organizationId = actingOrganizationId(session);
  const result = await writeThroughGateway(session, {
    path: `/v1/wallets/${encodeURIComponent(walletId)}/top-up`,
    body: request,
    submissionId,
    unresolvedOn422: true,
    schema: topUpResultSchema
      .refine(
        (receipt) =>
          organizationId !== null &&
          !!session.subject &&
          !!session.accessToken &&
          receipt.amountMinor === amountMinor &&
          (receipt.organizationId === undefined || receipt.organizationId === organizationId) &&
          (receipt.walletId === undefined || receipt.walletId === walletId) &&
          (receipt.submissionId === undefined || receipt.submissionId === submissionId) &&
          (receipt.idempotencyKey === undefined || receipt.idempotencyKey === submissionId) &&
          timingSafeEqual(
            Buffer.from(receipt.receiptProof, topUpReceiptProof.encoding),
            createHmac(topUpReceiptProof.algorithm, session.accessToken)
              .update(
                topUpReceiptMessage(
                  {
                    organizationId,
                    issuer: webServerEnv().OIDC_ISSUER_URL.replace(/\/+$/, ''),
                    subject: session.subject,
                    walletId,
                    idempotencyKey: submissionId,
                  },
                  receipt,
                ),
              )
              .digest(),
          ),
        { when: ({ issues }) => issues.length === 0 },
      )
      .transform(publicReceipt),
    mapping: TOP_UP_FIELD_MAPPING,
    fetchImpl,
  });
  if (result.kind !== 'CREATED') return result;
  if (result.data.status === 'FAILED') {
    return { kind: 'DECLINED', correlationId: result.correlationId };
  }
  return { ...result, data: result.data };
}
