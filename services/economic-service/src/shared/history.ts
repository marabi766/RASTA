import type { HistoryDimensions } from '../config/province-profile';
import { Prisma, type BusinessLine } from '../generated/prisma';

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

/** SQL equivalent of transactionHistoryScope for tenant-scoped transactions aliased as t. */
export function transactionHistorySql({ types, lines }: HistoryDimensions): Prisma.Sql {
  const allowedTypes = Prisma.join(types.map((type) => Prisma.sql`${type}::"TransactionType"`));
  const allowedLines = lines.length
    ? Prisma.sql`OR t.business_line IN (${Prisma.join(lines.map((line) => Prisma.sql`${line}::"BusinessLine"`))})`
    : Prisma.empty;
  return Prisma.sql`t.transaction_type IN (${allowedTypes})
    AND (t.business_line IS NULL ${allowedLines})`;
}
