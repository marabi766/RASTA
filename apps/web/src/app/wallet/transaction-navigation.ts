import { transactionStatusOptions } from '@/lib/labels';
import { transactionIdentity } from '@/server/financial-read';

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
