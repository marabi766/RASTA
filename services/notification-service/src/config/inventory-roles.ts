import { PLATFORM_ROLES } from '@rasta/nest-common';
import { z } from 'zod';

// Q-103. Only the owner's operators can reassess allocations. The same
// exclusions apply even when a user also holds an operator role.
export const INVENTORY_EXCLUDED_ROLES: readonly string[] = ['AUDITOR', 'SYSTEM_ADMIN'];

export function inventoryOperatorRoles(source: NodeJS.ProcessEnv = process.env): readonly string[] {
  const configured = source.INVENTORY_OPERATOR_ROLES ?? 'ORGANIZATION_ADMIN';
  const roles = configured
    .split(',')
    .map((role) => role.trim())
    .filter(Boolean);
  const parsed = z.array(z.enum(PLATFORM_ROLES)).min(1).safeParse(roles);
  if (!parsed.success || parsed.data.some((role) => INVENTORY_EXCLUDED_ROLES.includes(role))) {
    throw new Error('Invalid INVENTORY_OPERATOR_ROLES');
  }
  return [...new Set(parsed.data)];
}
