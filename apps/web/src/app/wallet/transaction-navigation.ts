import { z } from 'zod';
import { transactionStatusOptions } from '@/lib/labels';
import { contextHref, type InContext } from '@/lib/page-context';
import { transactionIdentity } from '@/server/financial-read';
import {
  fetchPaymentIntents,
  fetchPaymentSelection,
  paymentHistoryFields,
  paymentPosting,
  type PaymentDetail,
  type PaymentHistoryFields,
  type PaymentHistoryFilter,
  type PaymentHistoryNavigation,
  type PaymentPosting,
} from '@/server/payment-intents';
import { refundKind, type RefundPaymentFields } from '@/server/refund-reconciliation';
import type { WebSession } from '@/server/session';
import { actingOrganizationId } from '@/server/session-organization';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import type { ReadResult, Transaction } from '@/server/transactions';
import { requestDigest } from '@/server/unresolved-request';
import {
  fetchPaymentProvider,
  fetchWallet,
  fetchWalletTransactions,
  type WalletTransactionQuery,
} from '@/server/wallet';

export const REVERSAL_VIEW = 'reversal';

type History = WalletTransactionQuery & PaymentHistoryFields;

export function paymentHistoryParams(
  mode: PaymentHistoryFilter,
  position?: PaymentHistoryNavigation['current'],
): PaymentHistoryFields {
  return {
    unresolved: mode === 'unresolved' ? 'true' : undefined,
    pendingRefund: mode === 'pendingRefund' ? 'true' : undefined,
    paymentCursor: position?.paymentCursor,
    paymentTrail: position?.paymentTrail,
  };
}

export type PaymentSource =
  { paymentId: string } | { paymentTransactionId: string } | RefundPaymentFields;
export type PaymentContext = PaymentHistoryFields &
  Partial<PaymentSource> & { paymentView?: typeof REVERSAL_VIEW };
export type PostedPayment = Extract<PaymentDetail, { originalCredit: 'POSTED' }>;

const PAYMENT_HISTORY = '/wallet#payment-history';

// The sealed case already contains its private payment position. Only
// carry the separate, verified transaction position alongside it.
export function paymentSelectionHistory(history: History, source?: PaymentSource): History {
  if (!source || !('refundCase' in source)) return history;
  return history.transactionTrail
    ? { cursor: history.cursor, transactionTrail: history.transactionTrail }
    : {};
}

export function walletReviewHref(context: string, fields?: RefundPaymentFields): string {
  return fields ? contextHref(context, PAYMENT_HISTORY, fields) : PAYMENT_HISTORY;
}

const RETURN_PURPOSE = 'wallet-payment-return/v1';
const RETURN_TTL_SECONDS = 15 * 60;
// Nesting two full histories in one signed payload exceeds its 4 KiB limit.
// Keep the signed transaction trail alongside the ticket and bind the exact
// pair in the purpose. Neither signed token can contain the separator.
const RETURN_SEPARATOR = '~';
const MAX_RETURN_LENGTH = 2 * 4096 + RETURN_SEPARATOR.length;
const paymentReturn = z.object({
  credit: z.string(),
  history: paymentHistoryFields.extend({ paymentView: z.literal(REVERSAL_VIEW).optional() }),
  source: z.union([
    z.literal('payment'),
    z.literal('posting'),
    z.strictObject({ refundCase: z.string() }),
    z.strictObject({
      refundSelection: z.string(),
      refundCursor: z.string().optional(),
      refundKind: refundKind.optional(),
      refundReview: z.enum(['true', 'false']).optional(),
    }),
  ]),
});

// Carry only wallet list state, never a caller-provided return URL or a flash token.
export function walletFilters(query: {
  readonly status?: unknown;
  readonly transactionType?: unknown;
  readonly cursor?: unknown;
}): Record<string, string | undefined> {
  return {
    status: transactionStatusOptions.find(({ value }) => value === query.status)?.value,
    transactionType: transactionIdentity.shape.transactionType.safeParse(query.transactionType)
      .data,
    cursor: transactionIdentity.shape.id.safeParse(query.cursor).data,
  };
}

// Only the wallet adapter's verified position can carry a trail between
// panels. Transaction-detail return links also accept raw query parameters.
export function walletListFields(
  query: WalletTransactionQuery,
): Record<string, string | undefined> {
  return { ...walletFilters(query), transactionTrail: query.transactionTrail };
}

// Resolve the payment reference again from the scoped transaction list.
export function walletPaymentHref(
  query: InContext<WalletTransactionQuery>,
  transactionId: string,
): string {
  return contextHref(query.context, PAYMENT_HISTORY, {
    ...walletListFields(query),
    paymentTransactionId: transactionId,
  });
}

// Signed URLs are readable. Bind the verified credit without copying the
// callback, payment identifier, amount or capture time into the URL.
function creditDigest(
  session: WebSession,
  id: string,
  amountMinor: string,
  capturedAt: string,
): string {
  return requestDigest(session, RETURN_PURPOSE, {
    id,
    amountMinor,
    instant: Date.parse(capturedAt),
    fraction: /\.(\d+)/.exec(capturedAt)?.[1]?.replace(/0+$/, '') ?? '',
  });
}

function scopedPosting(
  session: WebSession,
  id: string,
  result: ReadResult<Transaction>,
): PaymentPosting | undefined {
  const posting = result.kind === 'OK' ? paymentPosting.safeParse(result.data).data : undefined;
  return posting?.transactionId === id && posting.organizationId === actingOrganizationId(session)
    ? posting
    : undefined;
}

function postingDigest(session: WebSession, posting: PaymentPosting): string {
  return creditDigest(session, posting.paymentId, posting.amountMinor, posting.capturedAt);
}

const REQUEST_TIMEOUT = 408;
const TOO_MANY_REQUESTS = 429;
const SERVER_ERROR = 500;

export type DirectPaymentReview = {
  readonly kind: 'MATCHED' | 'UNVERIFIED';
  readonly href: string;
};

// A direct entry supplies no payment selector. Resolve it against the same
// scoped page as the wallet, then check the owner detail against the entry.
export async function directPaymentReview(
  session: WebSession,
  context: string,
  id: string,
  result: ReadResult<Transaction>,
  filters: ReturnType<typeof walletFilters> | undefined,
  refresh: unknown,
): Promise<DirectPaymentReview | undefined> {
  const credit = scopedPosting(session, id, result);
  if (!credit) return undefined;

  const retry: DirectPaymentReview = {
    kind: 'UNVERIFIED',
    href: contextHref(context, `/transactions/${encodeURIComponent(id)}`, {
      from: filters ? 'wallet' : 'transaction',
      ...filters,
      paymentRefresh: refresh === 'true' ? undefined : 'true',
    }),
  };
  function failed(read: ReadResult<unknown>): DirectPaymentReview | undefined {
    return read.kind === 'UNAVAILABLE' &&
      (read.status >= SERVER_ERROR ||
        read.status === REQUEST_TIMEOUT ||
        read.status === TOO_MANY_REQUESTS)
      ? retry
      : undefined;
  }

  const wallet = await fetchWallet(session);
  if (wallet.kind !== 'OK') return failed(wallet);
  const [provider, list] = await Promise.all([
    fetchPaymentProvider(session),
    fetchWalletTransactions(session, wallet, filters ?? {}),
  ]);
  if (provider.kind !== 'OK') return failed(provider);
  if (!provider.data.simulated) return undefined;
  if (list.transactions.kind !== 'OK') return failed(list.transactions);
  if (!list.transactions.data.items.some((row) => row.id === id)) return undefined;

  const history = await fetchPaymentIntents(session, wallet.data);
  if (history.kind !== 'OK') return failed(history);
  const { posting } = await list.paymentPostings(history, 'all', id);
  if (!posting || postingDigest(session, posting) !== postingDigest(session, credit))
    return undefined;

  const selection = await fetchPaymentSelection(
    session,
    wallet.data,
    history,
    credit.paymentId,
    credit,
  );
  // The second transaction read can no longer attest to the original credit.
  if (!selection) return retry;
  if (selection.result.kind !== 'OK') return failed(selection.result);
  return { kind: 'MATCHED', href: walletPaymentHref({ context, ...list.query }, id) };
}

function returnSource(
  selection: PaymentSource | undefined,
  row: PostedPayment,
): z.infer<typeof paymentReturn>['source'] | undefined {
  if (!selection) return undefined;
  if ('paymentId' in selection) return selection.paymentId === row.id ? 'payment' : undefined;
  if ('paymentTransactionId' in selection) {
    return selection.paymentTransactionId === row.verifiedTransactionId ? 'posting' : undefined;
  }
  return selection;
}

function returnPurpose(
  id: string,
  filters: ReturnType<typeof walletFilters>,
  transactionTrail?: string,
): string {
  return `${RETURN_PURPOSE}:${JSON.stringify([id, { ...filters, transactionTrail }])}`;
}

export function paymentTransactionHref(
  session: WebSession,
  context: string,
  history: History,
  selection: PaymentSource | undefined,
  row: PostedPayment,
  reversal: boolean,
): string {
  const id = row.verifiedTransactionId;
  const filters = walletFilters(history);
  const source = returnSource(selection, row);
  const { unresolved, pendingRefund, paymentCursor, paymentTrail, transactionTrail } = history;
  const paymentView = reversal ? REVERSAL_VIEW : undefined;
  const ticket =
    source && row.capturedAt
      ? signPayload(
          session,
          returnPurpose(id, filters, transactionTrail),
          {
            credit: creditDigest(session, row.id, row.amountMinor, row.capturedAt),
            history: { unresolved, pendingRefund, paymentCursor, paymentTrail, paymentView },
            source,
          },
          RETURN_TTL_SECONDS,
        )
      : undefined;
  return contextHref(context, `/transactions/${encodeURIComponent(id)}`, {
    from: 'wallet',
    ...filters,
    paymentReturn:
      ticket && transactionTrail ? [ticket, transactionTrail].join(RETURN_SEPARATOR) : ticket,
  });
}

// A return ticket carries navigation only. Reconstruct the selector from the
// scoped owner read and let the wallet recheck it, including any opaque case.
export function paymentReturnLink(
  session: WebSession,
  context: string,
  id: string,
  filters: ReturnType<typeof walletFilters>,
  token: unknown,
  result: ReadResult<Transaction>,
): { href: string; selected: boolean; retry?: string } {
  const [signed, transactionTrail, extra] =
    typeof token === 'string' && token.length <= MAX_RETURN_LENGTH
      ? token.split(RETURN_SEPARATOR, 3)
      : [];
  const ticket =
    extra === undefined
      ? verifyPayload(session, returnPurpose(id, filters, transactionTrail), signed, paymentReturn)
      : null;
  const history = {
    ...filters,
    ...ticket?.history,
    transactionTrail: ticket ? transactionTrail : undefined,
  };
  const posting = scopedPosting(session, id, result);
  if (!ticket || !posting || ticket.credit !== postingDigest(session, posting)) {
    return {
      href: contextHref(
        context,
        PAYMENT_HISTORY,
        { ...history, paymentView: undefined },
        { bindPath: true },
      ),
      selected: false,
      retry:
        ticket && result.kind === 'UNAVAILABLE' && typeof token === 'string' ? token : undefined,
    };
  }
  const selection =
    ticket.source === 'payment'
      ? { paymentId: posting.paymentId }
      : ticket.source === 'posting'
        ? { paymentTransactionId: id }
        : ticket.source;
  return {
    href: contextHref(context, history.paymentView ? '/wallet#payment-reversal' : PAYMENT_HISTORY, {
      ...history,
      ...selection,
    }),
    selected: true,
  };
}

// A reversal is a journal for the same payment, not a second transaction.
// Reopen the scoped selection so the owner rechecks both postings. Preserve
// opaque review selections without substituting a payment or journal ID.
export function walletReversalHref(
  context: string,
  history: History,
  selection: PaymentSource,
): string {
  return contextHref(context, '/wallet#payment-reversal', {
    ...walletListFields(history),
    unresolved: history.unresolved,
    pendingRefund: history.pendingRefund,
    paymentCursor: history.paymentCursor,
    paymentTrail: history.paymentTrail,
    ...selection,
    paymentView: REVERSAL_VIEW,
  });
}
