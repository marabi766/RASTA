import { z } from 'zod';
import { PLATFORM_ROLES, TRANSACTION_READ_ROLES } from '@/lib/transaction-dispute-fields';
import { rolesGuardAdmits } from './roles-guard';
import type { WebSession } from './session';
import { sessionAuthority } from './session-organization';

/** Both transaction views name the payer and explicitly report an absent payee. */
export const transactionIdentity = {
  id: z.string().min(1),
  organizationId: z.string().min(1),
  counterpartyOrganizationId: z.string().min(1).nullable(),
};

/** Mirror the two read routes, including the auditor veto, for the pinned tenant. */
export function transactionReader(session: WebSession): {
  readonly organizationId: string;
  readonly platform: boolean;
} | null {
  const authority = sessionAuthority(session);
  if (!authority?.organizationId || !rolesGuardAdmits(authority.roles, TRANSACTION_READ_ROLES)) {
    return null;
  }
  return {
    organizationId: authority.organizationId,
    platform: PLATFORM_ROLES.some((role) => authority.roles.includes(role)),
  };
}
