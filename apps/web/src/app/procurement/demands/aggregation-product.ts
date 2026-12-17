import { PRODUCT_ID_PATTERN } from '@/lib/demand-commands';
import type { AggregationRecord } from '@/server/demands';
import { compareRfqInstants } from '@/server/rfq-instant';

// An OPEN snapshot can outlive its deadline until the sweep. This only gates
// the shortcut. Procurement assigns the actual window at submission time.
export function aggregationProduct(
  row: AggregationRecord,
  at = new Date().toISOString(),
): string | null {
  return row.status === 'OPEN' &&
    compareRfqInstants(row.openedAt, at) <= 0 &&
    compareRfqInstants(at, row.closesAt) < 0 &&
    PRODUCT_ID_PATTERN.test(row.productId)
    ? row.productId
    : null;
}
