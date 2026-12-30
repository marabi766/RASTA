import { PLATFORM_ROLES } from '@rasta/nest-common';
import { z } from 'zod';

// Q-103 and Q-113. Oversight roles veto even a simultaneous eligible role.
export const INVENTORY_EXCLUDED_ROLES: readonly string[] = ['AUDITOR', 'SYSTEM_ADMIN'];

export function inventoryOperatorRoles(source: NodeJS.ProcessEnv = process.env): readonly string[] {
  return inventoryRoles(source, 'INVENTORY_OPERATOR_ROLES');
}

export function inventoryConsigneeReaderRoles(
  source: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  return inventoryRoles(source, 'INVENTORY_CONSIGNEE_READER_ROLES');
}

function inventoryRoles(
  source: NodeJS.ProcessEnv,
  key: 'INVENTORY_OPERATOR_ROLES' | 'INVENTORY_CONSIGNEE_READER_ROLES',
): readonly string[] {
  const configured = source[key] ?? 'ORGANIZATION_ADMIN';
  const roles = configured
    .split(',')
    .map((role) => role.trim())
    .filter(Boolean);
  const parsed = z.array(z.enum(PLATFORM_ROLES)).min(1).safeParse(roles);
  if (!parsed.success || parsed.data.some((role) => INVENTORY_EXCLUDED_ROLES.includes(role))) {
    throw new Error(`Invalid ${key}`);
  }
  return [...new Set(parsed.data)];
}
