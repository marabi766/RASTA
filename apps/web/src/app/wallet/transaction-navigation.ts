import { z } from 'zod';
import { transactionStatusOptions } from '@/lib/labels';
import { contextHref, type InContext } from '@/lib/page-context';
import { transactionIdentity } from '@/server/financial-read';
import {
  paymentHistoryFields,
  paymentPosting,
  type PaymentDetail,
  type PaymentHistoryFields,
  type PaymentHistoryFilter,
  type PaymentHistoryNavigation,
} from '@/server/payment-intents';
import { refundKind, type RefundPaymentFields } from '@/server/refund-reconciliation';
import type { WebSession } from '@/server/session';
import { actingOrganizationId } from '@/server/session-organization';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import type { ReadResult, Transaction } from '@/server/transactions';
import { requestDigest } from '@/server/unresolved-request';
import type { WalletTransactionQuery } from '@/server/wallet';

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

// A wallet-origin case already seals its history. Do not copy the cursor
// into a readable URL or duplicate the signed trail in a transaction ticket.
export function paymentSelectionHistory(history: History, source?: PaymentSource): History {
  return source && 'refundCase' in source ? {} : history;
}

export function walletReviewHref(context: string, fields?: RefundPaymentFields): string {
  return fields ? contextHref(context, PAYMENT_HISTORY, fields) : PAYMENT_HISTORY;
}

const RETURN_PURPOSE = 'wallet-payment-return/v1';
const RETURN_TTL_SECONDS = 15 * 60;
const paymentReturn = z.object({
  credit: z.string(),
  history: paymentHistoryFields.extend({
    paymentView: z.literal(REVERSAL_VIEW).optional(),
  }),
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

function returnPurpose(id: string, filters: ReturnType<typeof walletFilters>): string {
  return `${RETURN_PURPOSE}:${JSON.stringify([id, filters])}`;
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
  const { unresolved, pendingRefund, paymentCursor, paymentTrail } = history;
  const paymentView = reversal ? REVERSAL_VIEW : undefined;
  return contextHref(context, `/transactions/${encodeURIComponent(id)}`, {
    from: 'wallet',
    ...filters,
    paymentReturn:
      source && row.capturedAt
        ? signPayload(
            session,
            returnPurpose(id, filters),
            {
              credit: creditDigest(session, row.id, row.amountMinor, row.capturedAt),
              history: { unresolved, pendingRefund, paymentCursor, paymentTrail, paymentView },
              source,
            },
            RETURN_TTL_SECONDS,
          )
        : undefined,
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
  const ticket = verifyPayload(session, returnPurpose(id, filters), token, paymentReturn);
  const history = { ...filters, ...ticket?.history };
  const posting = result.kind === 'OK' ? paymentPosting.safeParse(result.data).data : undefined;
  if (
    !ticket ||
    !posting ||
    posting.transactionId !== id ||
    posting.organizationId !== actingOrganizationId(session) ||
    ticket.credit !==
      creditDigest(session, posting.paymentId, posting.amountMinor, posting.capturedAt)
  ) {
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
