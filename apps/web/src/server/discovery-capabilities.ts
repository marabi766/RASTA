import { canUseDemands } from './demand-commands';
import { webServerEnv } from './env';
import { provinceDiscoveryEnabled } from './province';
import type { TokenAuthority } from './realm-roles';

interface DiscoveryCapabilities {
  readonly canReadDemands: boolean;
  readonly canReadAggregationSettings: boolean;
  readonly canWriteAggregationSettings: boolean;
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
      canReadAggregationSettings: false,
      canWriteAggregationSettings: false,
      canReadBuyerRfqs: false,
      canReadSupplierInvitations: false,
    };
  }
  const env = webServerEnv();
  const procurementEnabled = provinceDiscoveryEnabled('aggregations');
  const canReadDemands = procurementEnabled && canUseDemands(roles, env);
  const canWriteAggregationSettings =
    procurementEnabled &&
    roles.some((role) => env.WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES.includes(role));
  return {
    canReadDemands,
    canReadAggregationSettings: canReadDemands || canWriteAggregationSettings,
    canWriteAggregationSettings,
    // ADR-070 §5: the SUPPLIER conflict overrides both buyer grants, as in rfq-discovery-policy.
    canReadBuyerRfqs:
      provinceDiscoveryEnabled('buyer') &&
      !roles.includes('SUPPLIER') &&
      (canReadDemands || roles.some((role) => env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES.includes(role))),
    canReadSupplierInvitations:
      provinceDiscoveryEnabled('supplier') &&
      roles.some((role) => env.WEB_PROCUREMENT_SUPPLIER_ROLES.includes(role)),
  };
}
