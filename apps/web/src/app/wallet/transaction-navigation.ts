import { transactionStatusOptions } from '@/lib/labels';
import { contextHref, type InContext } from '@/lib/page-context';
import { transactionIdentity } from '@/server/financial-read';
import type { RefundPaymentFields } from '@/server/refund-reconciliation';
import type { TransactionListQuery } from '@/server/wallet';

export const REVERSAL_VIEW = 'reversal';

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

// Resolve the payment reference again from the scoped transaction list.
export function walletPaymentHref(
  query: InContext<TransactionListQuery>,
  transactionId: string,
): string {
  return contextHref(query.context, '/wallet#payment-history', {
    ...walletFilters(query),
    paymentTransactionId: transactionId,
  });
}

// A reversal is a journal for the same payment, not a second transaction.
// Reopen the scoped selection so the owner rechecks both postings. Preserve
// opaque review selections without substituting a payment or journal ID.
export function walletReversalHref(
  context: string,
  history: TransactionListQuery & {
    readonly unresolved?: string;
    readonly pendingRefund?: string;
    readonly paymentCursor?: string;
    readonly paymentTrail?: string;
  },
  selection: { paymentId: string } | { paymentTransactionId: string } | RefundPaymentFields,
): string {
  return contextHref(context, '/wallet#payment-reversal', {
    ...walletFilters(history),
    unresolved: history.unresolved,
    pendingRefund: history.pendingRefund,
    paymentCursor: history.paymentCursor,
    paymentTrail: history.paymentTrail,
    ...selection,
    paymentView: REVERSAL_VIEW,
  });
}
