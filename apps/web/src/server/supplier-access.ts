import { tokenMemberships } from './realm-roles';
import { sessionAuthority, type SessionTokens } from './session-organization';

/**
 * The supplier-service role sets (`access/access.ts`, pinned by the contract
 * spec). The service answers **no** `availableActions` or permission list, so
 * these are the portal's mirror of its rules, exactly as `canManageAssets` is
 * for assets: a form drawn for nobody who could use it is a lie, a form hidden
 * from somebody who could is a missing feature, and the service refuses again on
 * every send.
 */
export const SUPPLIER_SIDE_ROLES: readonly string[] = [
  'ORGANIZATION_ADMIN',
  'SUPPLIER',
  'WORKSHOP',
  'CONTRACTOR',
];
export const PLATFORM_ROLES: readonly string[] = ['SYSTEM_ADMIN', 'UNION_ADMIN'];

/** The oversight role is refused by every route here whatever else its holder has. */
const OVERSIGHT_ROLE = 'AUDITOR';

/** What the token says about who is acting. Null when it cannot be read. */
export interface SupplierActor {
  readonly roles: readonly string[];
  /** The organization the request acts for; null for a token with no `org_id`. */
  readonly organizationId: string | null;
  /** Every organization the person belongs to (`org_ids`). */
  readonly memberships: readonly string[];
}

export function supplierActor(session: SessionTokens): SupplierActor | null {
  const authority = sessionAuthority(session);
  if (!authority) return null;
  return {
    roles: authority.roles,
    organizationId: authority.organizationId,
    memberships: tokenMemberships(session.accessToken),
  };
}

/**
 * `hasAnyRole` of the service: **no** administrator bypass (unlike the route
 * guard's `rolesGuardAdmits`), because every command here checks the role set
 * again in `access.ts` — a `SYSTEM_ADMIN` is not a supplier-side role.
 */
export function holds(actor: SupplierActor, required: readonly string[]): boolean {
  if (actor.roles.includes(OVERSIGHT_ROLE)) return false;
  return required.some((role) => actor.roles.includes(role));
}

/** `assertCanRegisterSupplier`: a supplier-side role and an organization to own the profile. */
export const canRegisterSupplier = (actor: SupplierActor): boolean =>
  actor.organizationId !== null && holds(actor, SUPPLIER_SIDE_ROLES);

/**
 * `assertActingAsSupplier`: a supplier-side role **in the supplier's own
 * organization**. Platform scope does not exempt: an operator submitting for a
 * supplier would approve what they submitted.
 */
export const canActAsSupplier = (actor: SupplierActor, supplierOrganizationId: string): boolean =>
  actor.organizationId === supplierOrganizationId && holds(actor, SUPPLIER_SIDE_ROLES);

/**
 * `assertCanDecideAbout`: platform scope, and then — whatever the role — not a
 * member of the supplier's organization, judged on the whole membership set.
 */
export const canDecideAbout = (actor: SupplierActor, supplierOrganizationId: string): boolean =>
  holds(actor, PLATFORM_ROLES) &&
  actor.organizationId !== supplierOrganizationId &&
  !actor.memberships.includes(supplierOrganizationId);

/** Why a person holding a platform role is offered no decision: the one reason the page may say. */
export const isOwnCase = (actor: SupplierActor, supplierOrganizationId: string): boolean =>
  holds(actor, PLATFORM_ROLES) &&
  (actor.organizationId === supplierOrganizationId ||
    actor.memberships.includes(supplierOrganizationId));
