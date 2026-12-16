import { ID_PREFIXES, organizationIdSchema, seedIdSchema } from '@rasta/contracts';
import { z } from 'zod';

import { PLATFORM_ROLES, TRANSACTION_READ_ROLES } from '@/lib/transaction-dispute-fields';
import { rolesGuardAdmits } from './roles-guard';
import type { WebSession } from './session';
import { sessionAuthority } from './session-organization';

export const transactionIdentity = z.object({
  id: seedIdSchema(ID_PREFIXES.transaction),
  organizationId: organizationIdSchema,
  counterpartyOrganizationId: organizationIdSchema.nullable(),
});

/** Wallet and transaction reads share the route guard. Only detail allows a non-party. */
export function financialReader(
  session: WebSession,
): { readonly organizationId: string; readonly canReadAnyTransactionDetail: boolean } | null {
  const authority = sessionAuthority(session);
  if (!authority?.organizationId || !rolesGuardAdmits(authority.roles, TRANSACTION_READ_ROLES)) {
    return null;
  }
  return {
    organizationId: authority.organizationId,
    canReadAnyTransactionDetail: PLATFORM_ROLES.some((role) => authority.roles.includes(role)),
  };
}
