import { discoveryCapabilities } from './rfq-discovery-policy';
import type { WebSession } from './session';
import { sessionAuthority } from './session-organization';

export { procurementEnabled, rfqEnabled } from './rfq-discovery-policy';

const VIEWS = ['aggregations', 'buyer', 'supplier'] as const;
export type DiscoveryView = (typeof VIEWS)[number];

// Use the current pin for every read, including the first render after login or a switch.
export function discoveryViews(session: WebSession): readonly DiscoveryView[] {
  const grants = discoveryCapabilities(sessionAuthority(session));
  return VIEWS.filter((view) => grants[view] === true);
}
