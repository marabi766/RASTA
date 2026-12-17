import { ID_PREFIXES, organizationIdSchema, seedIdSchema } from '@rasta/contracts';
import { z } from 'zod';

import { PLATFORM_ROLES, TRANSACTION_READ_ROLES } from '@/lib/transaction-dispute-fields';
import { transactionScope } from './province';
import { rolesGuardAdmits } from './roles-guard';
import type { WebSession } from './session';
import { sessionAuthority } from './session-organization';

export const transactionDimensions = z.object({
  transactionType: z.string().refine((type) => transactionScope().types.includes(type)),
  // Only an explicit null represents a legacy record without a business line.
  businessLine: z
    .string()
    .refine((line) => transactionScope().lines.includes(line))
    .nullable(),
});

export const transactionIdentity = transactionDimensions.extend({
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
