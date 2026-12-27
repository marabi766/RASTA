import { isSupplierCapability, isSupplierStatus } from '@/lib/supplier-fields';
import type { PageParams } from '@/server/page-context';
import type { SupplierListQuery } from '@/server/suppliers';

// Supplier pages currently issue URL-safe IDs. Keep the token opaque and
// bounded by the cursor pagination contract on both incoming and outgoing URLs.
const SUPPLIER_CURSOR = /^[A-Za-z0-9_-]{1,512}$/;

export function isSupplierCursor(value: unknown): value is string {
  return typeof value === 'string' && SUPPLIER_CURSOR.test(value);
}

/** Project only directory state, after the page has checked the acting context. */
export function supplierDirectoryParams(
  params: PageParams | SupplierListQuery,
): Pick<SupplierListQuery, 'status' | 'capability' | 'cursor'> {
  const status = typeof params.status === 'string' ? params.status.trim() : undefined;
  const capability = typeof params.capability === 'string' ? params.capability.trim() : undefined;
  const validStatus = isSupplierStatus(status) ? status : undefined;
  const validCapability = isSupplierCapability(capability) ? capability : undefined;
  // A repeated or unknown filter changes the result set. Restart it at page one.
  const keepCursor =
    (params.status === undefined || validStatus !== undefined) &&
    (params.capability === undefined || validCapability !== undefined);
  return {
    status: validStatus,
    capability: validCapability,
    cursor: keepCursor && isSupplierCursor(params.cursor) ? params.cursor : undefined,
  };
}
