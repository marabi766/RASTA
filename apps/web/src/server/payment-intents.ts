import { ID_PREFIXES, seedIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import { IRR } from '@/lib/format';
import { webServerEnv } from './env';
import { positiveMinor } from './finance-amounts';
import { financialReader } from './financial-read';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import type { WebSession } from './session';
import { tenantCredential } from './session-organization';
import { fetchTransaction } from './transactions';
import type { ReadResult, Wallet } from './wallet';

export const PAYMENT_PAGE_SIZE = 10;
const filterFlag = z.enum(['true', 'false']).optional();
export type PaymentHistoryFilter = 'all' | 'unresolved' | 'pendingRefund';
export const paymentHistoryFilter = z
  .object({ unresolved: filterFlag, pendingRefund: filterFlag })
  .refine(({ unresolved, pendingRefund }) => !(unresolved === 'true' && pendingRefund === 'true'))
  .transform(({ unresolved, pendingRefund }): PaymentHistoryFilter => {
    if (pendingRefund === 'true') return 'pendingRefund';
    return unresolved === 'true' ? 'unresolved' : 'all';
  });

export const paymentId = seedIdSchema(ID_PREFIXES.payment);
const walletId = seedIdSchema(ID_PREFIXES.wallet);
const pendingRefund = z.enum([
  'REFUND_REQUESTED',
  'REFUND_UNKNOWN',
  'REFUNDED_NOT_REVERSED',
  'REFUND_DECLINED_RELEASE_PENDING',
]);

function precedes(left: string, right: string): boolean {
  const delta = Date.parse(left) - Date.parse(right);
  if (delta !== 0 || left === right) return delta < 0;
  // utcInstant allows more fractional digits than Date.parse preserves.
  const a = /\.(\d+)/.exec(left)?.[1] ?? '';
  const b = /\.(\d+)/.exec(right)?.[1] ?? '';
  const precision = Math.max(a.length, b.length);
  return a.padEnd(precision, '0') < b.padEnd(precision, '0');
}

// ADR-064: a provider refund can precede the ledger reversal. Only the
// service's final transition clears the marker and records refundedAt.
const intent = z
  .object({
    id: paymentId,
    organizationId: seedIdSchema(ID_PREFIXES.organization),
    walletId,
    provider: z.literal('mock'),
    simulated: z.literal(true),
    currency: z.literal(IRR.code),
    amountMinor: positiveMinor,
    createdAt: utcInstant,
    capturedAt: utcInstant.nullable(),
    transactionId: seedIdSchema(ID_PREFIXES.transaction).nullable(),
    status: z.enum(['CREATED', 'AUTHORIZED', 'CAPTURED', 'FAILED', 'REFUNDED']),
    failureReason: z.string().nullable(),
    refundedAt: utcInstant.nullable(),
    refundJournal: z.enum(['POSTED', 'UNVERIFIED']).catch('UNVERIFIED'),
    failedAt: utcInstant.nullable().optional(),
  })
  .refine(
    ({ createdAt, capturedAt, refundedAt, failedAt }) =>
      (capturedAt === null || !precedes(capturedAt, createdAt)) &&
      (refundedAt === null || (capturedAt !== null && !precedes(refundedAt, capturedAt))) &&
      (failedAt == null || !precedes(failedAt, createdAt)),
    { message: 'Inconsistent payment chronology' },
  )
  .transform(({ status, failureReason, refundedAt, capturedAt, transactionId, ...row }, ctx) => {
    const marker = pendingRefund.safeParse(failureReason);
    const credited = status === 'CAPTURED' || status === 'REFUNDED';
    if (
      credited !== (capturedAt !== null) ||
      credited !== (transactionId !== null) ||
      (status === 'REFUNDED') !== (refundedAt !== null) ||
      (row.failedAt != null && status !== 'FAILED') ||
      (status === 'REFUNDED' && failureReason !== null) ||
      (status === 'CAPTURED' && failureReason !== null && !marker.success)
    ) {
      ctx.addIssue({ code: 'custom', message: 'Inconsistent payment state' });
      return z.NEVER;
    }
    return {
      ...row,
      capturedAt,
      refundedAt,
      transactionId,
      progress: status === 'CAPTURED' && marker.success ? marker.data : status,
    };
  });

type Payment = z.infer<typeof intent>;
type PaymentWallet = Pick<Wallet, 'id' | 'organizationId' | 'currency'>;
export type PaymentRow = Pick<Payment, 'id' | 'createdAt' | 'amountMinor' | 'progress'>;
type PostingEvidence =
  | {
      readonly originalCredit: 'POSTED';
      readonly verifiedTransactionId: string;
      readonly refundJournal: Payment['refundJournal'] | null;
    }
  | { readonly originalCredit: 'UNVERIFIED'; readonly refundJournal: 'UNVERIFIED' | null }
  | { readonly originalCredit: null; readonly refundJournal: null };
export type PaymentDetail = PaymentRow &
  Pick<Payment, 'capturedAt' | 'refundedAt'> &
  PostingEvidence;
export interface PaymentPage {
  readonly items: readonly PaymentRow[];
  readonly cursor?: string;
  readonly nextCursor?: string;
}

type ListedPayment = PaymentRow & Pick<Payment, 'transactionId' | 'capturedAt' | 'refundedAt'>;
// Keep posting references and the lookahead row off the display DTO. The key
// is this exact validated response, never an ID shared across requests.
const pageEvidence = new WeakMap<PaymentPage, readonly ListedPayment[]>();

export function paymentPage(rows: readonly ListedPayment[], cursor?: string): PaymentPage {
  const items = rows.slice(0, PAYMENT_PAGE_SIZE).map(displayRow);
  const page = {
    items,
    cursor,
    nextCursor: rows.length > PAYMENT_PAGE_SIZE ? items.at(-1)?.id : undefined,
  };
  pageEvidence.set(page, rows);
  return page;
}

export interface PaymentSelection {
  readonly id: string;
  readonly result: ReadResult<PaymentDetail>;
}

function canRead(session: WebSession, wallet: PaymentWallet): boolean {
  const reader = financialReader(session);
  return (
    !!reader &&
    reader.organizationId === wallet.organizationId &&
    walletId.safeParse(wallet.id).success &&
    wallet.currency === IRR.code
  );
}

function belongsTo(row: Payment, wallet: PaymentWallet): boolean {
  return row.organizationId === wallet.organizationId && row.walletId === wallet.id;
}

function displayRow({ id, createdAt, amountMinor, progress }: PaymentRow): PaymentRow {
  return { id, createdAt, amountMinor, progress };
}

function sameInstant(left: string, right: string): boolean {
  return !precedes(left, right) && !precedes(right, left);
}

// A later owner read may confirm a pending attempt or complete a reversal.
// It cannot replace a credit, undo a final outcome or change the original terms.
function agreesWithListing(listed: PaymentRow | ListedPayment, detail: Payment): boolean {
  if (
    listed.id !== detail.id ||
    listed.amountMinor !== detail.amountMinor ||
    !sameInstant(listed.createdAt, detail.createdAt) ||
    (listed.progress === 'FAILED' && detail.progress !== 'FAILED') ||
    (listed.progress === 'REFUNDED' && detail.progress !== 'REFUNDED') ||
    (listed.progress === 'REFUNDED_NOT_REVERSED' &&
      detail.progress !== 'REFUNDED_NOT_REVERSED' &&
      detail.progress !== 'REFUNDED') ||
    (listed.progress === 'AUTHORIZED' && detail.progress === 'CREATED')
  )
    return false;
  if (!('transactionId' in listed)) return true;
  return (
    (listed.transactionId === null || listed.transactionId === detail.transactionId) &&
    (listed.capturedAt === null ||
      (detail.capturedAt !== null && sameInstant(listed.capturedAt, detail.capturedAt))) &&
    (listed.refundedAt === null ||
      (detail.refundedAt !== null && sameInstant(listed.refundedAt, detail.refundedAt)))
  );
}

// ADR-064: a refund reverses the journal. The original top-up remains SETTLED.
// Even a platform reader must prove the credit belongs to this wallet's tenant.
async function postingEvidence(session: WebSession, payment: Payment): Promise<PostingEvidence> {
  const { transactionId, capturedAt } = payment;
  if (!transactionId || !capturedAt) return { originalCredit: null, refundJournal: null };
  const refunded = payment.progress === 'REFUNDED';
  const unverified: PostingEvidence = {
    originalCredit: 'UNVERIFIED',
    refundJournal: refunded ? 'UNVERIFIED' : null,
  };
  const result = await fetchTransaction(session, transactionId);
  if (result.kind !== 'OK') return unverified;
  const tx = result.data;
  return tx.organizationId === payment.organizationId &&
    tx.counterpartyOrganizationId === null &&
    tx.transactionType === 'WALLET_TOP_UP' &&
    tx.businessLine === null &&
    tx.sourceType === 'PAYMENT_INTENT' &&
    tx.sourceReference === payment.id &&
    tx.status === 'SETTLED' &&
    tx.currency === payment.currency &&
    tx.grossAmountMinor === payment.amountMinor &&
    tx.netAmountMinor === payment.amountMinor &&
    tx.commissionAmountMinor === '0' &&
    tx.settledAt !== null &&
    sameInstant(tx.settledAt, capturedAt) &&
    sameInstant(tx.occurredAt, capturedAt)
    ? {
        originalCredit: 'POSTED',
        verifiedTransactionId: tx.id,
        refundJournal: refunded ? payment.refundJournal : null,
      }
    : unverified;
}

function readFailure(error: unknown): ReadResult<never> {
  if (!(error instanceof GatewayRequestError)) throw error;
  if (error.status === 401 || error.status === 403) return { kind: 'FORBIDDEN' };
  if (error.status === 404) return { kind: 'NOT_FOUND' };
  return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
}

export async function fetchPaymentIntent(
  session: WebSession,
  wallet: PaymentWallet,
  id: string,
  listed?: PaymentRow | ListedPayment,
): Promise<ReadResult<PaymentDetail>> {
  if (!canRead(session, wallet) || !paymentId.safeParse(id).success) return { kind: 'FORBIDDEN' };
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `/v1/payment-intents/${encodeURIComponent(id)}`,
      method: 'GET',
      credential: tenantCredential(session),
    });
    const parsed = intent.safeParse(response.data);
    // Progress can change between the two reads. The payment's identity,
    // original amount and creation time cannot.
    if (
      !parsed.success ||
      parsed.data.id !== id ||
      !belongsTo(parsed.data, wallet) ||
      (listed && !agreesWithListing(listed, parsed.data))
    ) {
      return { kind: 'MALFORMED', correlationId: response.correlationId };
    }
    const { capturedAt, refundedAt } = parsed.data;
    const evidence = await postingEvidence(session, parsed.data);
    return {
      kind: 'OK',
      data: {
        ...displayRow(parsed.data),
        capturedAt,
        refundedAt,
        ...evidence,
      },
    };
  } catch (error) {
    return readFailure(error);
  }
}

const SERVER_ERROR_STATUS = 500;

export function canReadPaymentDetail(history: ReadResult<PaymentPage>): boolean {
  // A filtered row may disappear on settlement, or the list may be down.
  // Keep the independent owner read closed on rejected or inconsistent lists.
  return (
    history.kind === 'OK' ||
    (history.kind === 'UNAVAILABLE' && history.status >= SERVER_ERROR_STATUS)
  );
}

export async function fetchPaymentSelection(
  session: WebSession,
  wallet: PaymentWallet,
  history: ReadResult<PaymentPage>,
  requestedId: unknown,
): Promise<PaymentSelection | undefined> {
  if (!canReadPaymentDetail(history)) return undefined;
  const id = paymentId.safeParse(requestedId).data;
  if (!id) return undefined;
  const listed =
    history.kind === 'OK'
      ? (pageEvidence.get(history.data) ?? history.data.items).find((row) => row.id === id)
      : undefined;
  return { id, result: await fetchPaymentIntent(session, wallet, id, listed) };
}

export async function fetchPaymentIntents(
  session: WebSession,
  wallet: PaymentWallet,
  cursor?: string,
  filter: 'all' | 'pendingRefund' = 'all',
): Promise<ReadResult<PaymentPage>> {
  if (!canRead(session, wallet) || !paymentId.optional().safeParse(cursor).success)
    return { kind: 'FORBIDDEN' };

  // The list has no hasMore field. Validate the extra row too, then advance
  // from the last visible one so the next page never skips a payment.
  const limit = PAYMENT_PAGE_SIZE + 1;
  const query = new URLSearchParams({ limit: String(limit) });
  if (filter === 'pendingRefund') query.set('pendingRefund', 'true');
  if (cursor) query.set('cursor', cursor);
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `/v1/payment-intents?${query}`,
      method: 'GET',
      credential: tenantCredential(session),
    });
    const parsed = z.object({ items: z.array(intent).max(limit) }).safeParse(response.data);
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    const { items } = parsed.data;
    const seen = new Set(cursor ? [cursor] : []);
    for (const row of items) {
      if (
        !belongsTo(row, wallet) ||
        seen.has(row.id) ||
        (filter === 'pendingRefund' && !pendingRefund.safeParse(row.progress).success)
      ) {
        return { kind: 'MALFORMED', correlationId: response.correlationId };
      }
      seen.add(row.id);
    }
    return { kind: 'OK', data: paymentPage(items, cursor) };
  } catch (error) {
    // A reversal can remove the boundary while the user is paging.
    if (
      filter === 'pendingRefund' &&
      cursor &&
      error instanceof GatewayRequestError &&
      error.status === 400 &&
      error.problem?.code === 'VALIDATION_FAILED' &&
      error.problem.details?.length === 1 &&
      error.problem.details[0]?.path === 'cursor'
    ) {
      return fetchPaymentIntents(session, wallet, undefined, filter);
    }
    return readFailure(error);
  }
}
