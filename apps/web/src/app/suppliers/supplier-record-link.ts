import { canonicalQuantity, PLACE_ORDER_LIMITS } from '@/lib/place-order-fields';
import { OFFER_SORTS } from '@/server/marketplace';
import type { PageParams } from '@/server/page-context';
import { canReadSuppliers } from '@/server/portal-nav';
import { sessionAuthority, type SessionTokens } from '@/server/session-organization';
import { PLATFORM_ROLES } from '@/server/supplier-commands';
import type { SupplierSummary } from '@/server/suppliers';

export type SupplierRecordScope =
  | { readonly kind: 'PLATFORM' }
  | { readonly kind: 'ORGANIZATION'; readonly organizationId: string };

// Mirror assertSupplierReadable for navigation only. The detail route needs a
// tenant credential even for platform readers. Membership alone grants no link.
export function supplierRecordScope(session: SessionTokens): SupplierRecordScope | undefined {
  const viewer = sessionAuthority(session);
  if (!viewer?.organizationId || !canReadSuppliers(viewer.roles)) return undefined;
  return viewer.roles.some((role) => PLATFORM_ROLES.includes(role))
    ? { kind: 'PLATFORM' }
    : { kind: 'ORGANIZATION', organizationId: viewer.organizationId };
}

export function supplierRecordHref(
  scope: SupplierRecordScope | undefined,
  supplier: SupplierSummary,
): string | null {
  if (!scope || !supplier.organizationId) return null;
  if (scope.kind === 'ORGANIZATION' && scope.organizationId !== supplier.organizationId)
    return null;
  const id = supplier.id;
  if (!id?.trim() || id === '.' || id === '..') return null;
  return `/suppliers/${encodeURIComponent(id)}`;
}

// Match the product segments used for comparison links on order lines.
const PRODUCT_SEGMENT = /^PRD[_-][A-Za-z0-9_-]{1,60}$/;
const COMPARISON_FIELDS = new Set(['fromProduct', 'sort', 'quantity']);

export interface SupplierComparison {
  readonly fromProduct: string;
  readonly sort?: (typeof OFFER_SORTS)[number];
  readonly quantity?: string;
}

/** Project the same bounded selection on both legs. Never carry a destination URL. */
export function supplierComparison(params: PageParams): SupplierComparison | undefined {
  const { fromProduct, quantity } = params;
  if (typeof fromProduct !== 'string' || !PRODUCT_SEGMENT.test(fromProduct)) return undefined;
  if (Object.keys(params).some((key) => !COMPARISON_FIELDS.has(key))) return undefined;
  const sort = OFFER_SORTS.find((option) => option === params.sort);
  if (params.sort !== undefined && !sort) return undefined;
  if (
    quantity !== undefined &&
    (typeof quantity !== 'string' ||
      quantity.length > String(PLACE_ORDER_LIMITS.quantity.max).length ||
      canonicalQuantity(quantity) !== quantity)
  ) {
    return undefined;
  }
  return { fromProduct, sort, quantity };
}
