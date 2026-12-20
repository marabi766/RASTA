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
