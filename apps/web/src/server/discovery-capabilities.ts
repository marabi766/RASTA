import { canUseDemands } from './demand-commands';
import { webServerEnv } from './env';
import { provinceDiscoveryEnabled } from './province';
import type { TokenAuthority } from './realm-roles';

interface DiscoveryCapabilities {
  readonly canReadDemands: boolean;
  readonly canReadBuyerRfqs: boolean;
  readonly canReadSupplierInvitations: boolean;
}

/**
 * Views to offer for sessionAuthority(session). The owning service still checks
 * membership, RFQ ownership and invitations on each request.
 */
export function discoveryCapabilities(authority: TokenAuthority | null): DiscoveryCapabilities {
  const roles = authority?.roles ?? [];
  if (!authority?.organizationId || roles.includes('AUDITOR') || roles.includes('SYSTEM_ADMIN')) {
    return {
      canReadDemands: false,
      canReadBuyerRfqs: false,
      canReadSupplierInvitations: false,
    };
  }
  const env = webServerEnv();
  const canReadDemands = provinceDiscoveryEnabled('aggregations') && canUseDemands(roles, env);
  return {
    canReadDemands,
    canReadBuyerRfqs:
      provinceDiscoveryEnabled('buyer') &&
      (canReadDemands || roles.some((role) => env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES.includes(role))),
    canReadSupplierInvitations:
      provinceDiscoveryEnabled('supplier') &&
      roles.some((role) => env.WEB_PROCUREMENT_SUPPLIER_ROLES.includes(role)),
  };
}
