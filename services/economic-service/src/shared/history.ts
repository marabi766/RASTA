import type { HistoryDimensions } from '../config/province-profile';
import type { BusinessLine, Prisma } from '../generated/prisma';

/** Legacy rows without a line still have to pass the transaction type check. */
export function historyLineScope(lines: BusinessLine[]): {
  OR: { businessLine: null | { in: BusinessLine[] } }[];
} {
  return { OR: [{ businessLine: null }, { businessLine: { in: lines } }] };
}

export function transactionHistoryScope({
  types,
  lines,
}: HistoryDimensions): Prisma.TransactionWhereInput {
  return { transactionType: { in: types }, ...historyLineScope(lines) };
}
