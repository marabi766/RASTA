import { discoveryCapabilities, provinceDiscoveryEnabled } from './rfq-discovery-policy';
import type { WebSession } from './session';
import { sessionAuthority } from './session-organization';

export function procurementEnabled(): boolean {
  return provinceDiscoveryEnabled().procurement;
}

export function rfqEnabled(): boolean {
  return provinceDiscoveryEnabled().rfq;
}

// ADR-070 §6. AppModule mounts only the buyer status GET with the RFQ profile.
// This capability never authorizes an approval request or an order command.
export function rfqApprovalStatusRegistered(): boolean {
  return rfqEnabled();
}

// A demand reader can see buyer RFQs without being allowed to close one.
export function canIssueRfq(session: WebSession): boolean {
  return discoveryCapabilities(sessionAuthority(session)).issuer;
}

// ADR-066 §4: union administrators may discover invitations but cannot access quotations.
const UNION_ADMIN_ROLE = 'UNION_ADMIN';

export function canAccessQuotation(session: WebSession): boolean {
  const authority = sessionAuthority(session);
  return (
    authority !== null &&
    !authority.roles.includes(UNION_ADMIN_ROLE) &&
    discoveryCapabilities(authority).supplier
  );
}

const VIEWS = ['aggregations', 'buyer', 'supplier'] as const;
export type DiscoveryView = (typeof VIEWS)[number];

// Use the current pin for every read, including the first render after login or a switch.
export function discoveryViews(session: WebSession): readonly DiscoveryView[] {
  const grants = discoveryCapabilities(sessionAuthority(session));
  return VIEWS.filter((view) => grants[view] === true);
}
