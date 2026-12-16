import { discoveryCapabilities, provinceDiscoveryEnabled } from './rfq-discovery-policy';
import type { WebSession } from './session';
import { sessionAuthority } from './session-organization';

export function procurementEnabled(): boolean {
  return provinceDiscoveryEnabled().procurement;
}

export function rfqEnabled(): boolean {
  return provinceDiscoveryEnabled().rfq;
}

// A demand reader can see buyer RFQs without being allowed to close one.
export function canIssueRfq(session: WebSession): boolean {
  return discoveryCapabilities(sessionAuthority(session)).issuer;
}

const VIEWS = ['aggregations', 'buyer', 'supplier'] as const;
export type DiscoveryView = (typeof VIEWS)[number];

// Use the current pin for every read, including the first render after login or a switch.
export function discoveryViews(session: WebSession): readonly DiscoveryView[] {
  const grants = discoveryCapabilities(sessionAuthority(session));
  return VIEWS.filter((view) => grants[view] === true);
}
