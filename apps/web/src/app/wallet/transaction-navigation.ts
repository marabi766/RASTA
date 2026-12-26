import { transactionStatusOptions } from '@/lib/labels';
import { contextHref, type InContext } from '@/lib/page-context';
import { transactionIdentity } from '@/server/financial-read';
import type { TransactionListQuery } from '@/server/wallet';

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
