import { getOrganizationId, runUnscoped } from '@rasta/nest-common';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { hasPlatformScope, type OrderParties } from './access';

/** Orders and returns name the same two parties. Never fetch lines or amounts for access checks. */
export const PARTY_SELECT = {
  id: true,
  organizationId: true,
  supplierOrganizationId: true,
} as const;

export function partyWhere(id: string): {
  id: string;
  OR?: ({ organizationId: string } | { supplierOrganizationId: string })[];
} {
  if (hasPlatformScope()) return { id };
  const organizationId = getOrganizationId();
  return { id, OR: [{ organizationId }, { supplierOrganizationId: organizationId }] };
}

export async function readOrderParties(
  client: ExtendedPrismaClient,
  id: string,
): Promise<OrderParties | null> {
  const where = partyWhere(id);
  return runUnscoped(
    'an order is visible to either named organization and platform operators',
    () => client.order.findUnique({ where, select: PARTY_SELECT }),
  );
}
