import type { CurrentUser } from '../../src/server/identity';
import { BUYER, accessToken } from '../../src/test/return-fixtures';

const buyerRoles = ['ORGANIZATION_ADMIN'];
const supplierRoles = ['SUPPLIER'];
export const buyer = accessToken(BUYER, buyerRoles);
export const supplier = accessToken(BUYER, supplierRoles);

const memberships = new Map([
  ['Bearer ' + buyer, buyerRoles],
  ['Bearer ' + supplier, supplierRoles],
]);

// Home checks the pinned membership before resolving shortcuts from the session roles.
export function currentMember(
  organizationId: string | string[] | undefined,
  authorization: string | undefined,
): CurrentUser | undefined {
  if (organizationId !== BUYER || !authorization) return undefined;
  const roles = memberships.get(authorization);
  if (!roles) return undefined;

  const validFrom = '2026-01-01T00:00:00.000Z';
  const user = {
    id: 'fixture',
    username: 'operator',
    email: 'operator@example.invalid',
    firstName: 'کاربر',
    lastName: 'آزمایشی',
    phone: null,
    status: 'ACTIVE',
    createdAt: validFrom,
    updatedAt: validFrom,
    activeOrganizationId: organizationId,
    memberships: [
      {
        id: 'fixture-membership',
        organizationId,
        organizationName: 'سازمان آزمایشی',
        roles,
        status: 'ACTIVE',
        validFrom,
        validUntil: null,
      },
    ],
    effectiveRoles: roles,
    grantableRoles: [],
  };
  return user;
}
