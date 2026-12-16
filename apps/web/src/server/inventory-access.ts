import type { WebServerEnv } from './env';
import { isTenantRole } from './realm-roles';

// Q-113 grants consignee reads independently of warehouse access. Mirror the
// inventory-service setting and its default, even when both parties coincide.
const DEFAULT_CONSIGNEE_READER = 'ORGANIZATION_ADMIN';

export function inventoryReadAccess(
  roles: readonly string[],
  settings: Pick<WebServerEnv, 'WEB_INVENTORY_ROLES' | 'WEB_INVENTORY_READER_ROLES'>,
): { readonly origin: boolean; readonly consignee: boolean } {
  if (roles.includes('AUDITOR') || roles.includes('SYSTEM_ADMIN')) {
    return { origin: false, consignee: false };
  }
  const { WEB_INVENTORY_ROLES, WEB_INVENTORY_READER_ROLES } = settings;
  const consigneeReaders = (
    process.env.INVENTORY_CONSIGNEE_READER_ROLES ?? DEFAULT_CONSIGNEE_READER
  )
    .split(',')
    .map((role) => role.trim())
    .filter((role) => role.length > 0);
  return {
    origin: roles.some(
      (role) => WEB_INVENTORY_ROLES.includes(role) || WEB_INVENTORY_READER_ROLES.includes(role),
    ),
    consignee:
      consigneeReaders.every((role) => isTenantRole(role) && role !== 'AUDITOR') &&
      consigneeReaders.some((role) => roles.includes(role)),
  };
}
