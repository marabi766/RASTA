import { z } from 'zod';
import { parseProcurementProfile } from '@rasta/contracts/dist/common/procurement-profile';
import { canUseDemands, hasProcurementRole } from './demand-commands';
import { webServerEnv, type WebServerEnv } from './env';
import type { TokenAuthority } from './realm-roles';

// Mirror procurement-service's permitted tenant roles and ADR-070 defaults.
// An invalid override must never silently restore the default grant.
const grant = z.enum([
  'UNION_ADMIN',
  'ORGANIZATION_ADMIN',
  'FLEET_MANAGER',
  'DRIVER',
  'OPERATOR',
  'PROCUREMENT_USER',
  'SUPPLIER',
  'WORKSHOP',
  'CONTRACTOR',
]);
const roleList = z.array(grant).min(1);
type DiscoveryGrants = {
  WEB_PROCUREMENT_RFQ_ISSUER_ROLES?: readonly string[];
  WEB_PROCUREMENT_SUPPLIER_ROLES?: readonly string[];
  WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES?: readonly string[];
};

function splitRoles(value: string): string[] {
  return value
    .split(',')
    .map((role) => role.trim())
    .filter(Boolean);
}

function discoveryGrants(env: WebServerEnv & DiscoveryGrants): DiscoveryGrants {
  // Once the server supplies grants, never fill gaps from raw values or defaults.
  if (
    'WEB_PROCUREMENT_RFQ_ISSUER_ROLES' in env ||
    'WEB_PROCUREMENT_SUPPLIER_ROLES' in env ||
    'WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES' in env
  ) {
    return env;
  }
  // Compatibility with the web schema that only exposes demand roles.
  return {
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: splitRoles(
      process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES ?? 'ORGANIZATION_ADMIN',
    ),
    WEB_PROCUREMENT_SUPPLIER_ROLES: splitRoles(
      process.env.WEB_PROCUREMENT_SUPPLIER_ROLES ?? 'SUPPLIER',
    ),
    WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES: splitRoles(
      process.env.WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES ?? 'ORGANIZATION_ADMIN',
    ),
  };
}

function discoveryPolicy() {
  const modules = parseProcurementProfile(process.env.RASTA_PROVINCE_PROFILE)?.modules;
  if (!modules?.includes('procurement')) return null;
  const env = webServerEnv();
  const grants = discoveryGrants(env);
  const issuers = roleList.safeParse(grants.WEB_PROCUREMENT_RFQ_ISSUER_ROLES).data;
  const suppliers = roleList.safeParse(grants.WEB_PROCUREMENT_SUPPLIER_ROLES).data;
  const writers = roleList.safeParse(grants.WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES).data;
  const rfq = modules.includes('rfq') && issuers && suppliers ? { issuers, suppliers } : null;
  return { env, issuers, writers, rfq };
}

// Cancellation belongs to procurement even when the RFQ module is disabled.
export function canCancelAggregation(authority: TokenAuthority | null): boolean {
  if (!authority?.organizationId || authority.roles.includes('SUPPLIER')) return false;
  const policy = discoveryPolicy();
  return (
    !!policy?.issuers &&
    canUseDemands(authority.roles, policy.env) &&
    hasProcurementRole(authority.roles, policy.issuers)
  );
}

// Anonymous routes can reject a disabled target before redirecting to login.
export function provinceDiscoveryEnabled(): { procurement: boolean; rfq: boolean } {
  const policy = discoveryPolicy();
  return { procurement: policy !== null, rfq: !!policy?.rfq };
}

export function discoveryCapabilities(authority: TokenAuthority | null): {
  aggregations: boolean;
  buyer: boolean;
  supplier: boolean;
  issuer: boolean;
} {
  const policy = discoveryPolicy();
  const rfq = policy?.rfq;
  const roles = authority?.organizationId ? authority.roles : null;
  const aggregations = !!policy && canUseDemands(roles, policy.env);
  // ADR-070 §5 excludes SUPPLIER even alongside a configured buyer grant.
  const buyerEligible = !!rfq && !roles?.includes('SUPPLIER');
  const issuer = buyerEligible && hasProcurementRole(roles, rfq.issuers);
  return {
    aggregations,
    buyer: buyerEligible && (aggregations || issuer),
    supplier: !!rfq && hasProcurementRole(roles, rfq.suppliers),
    issuer,
  };
}

// Mirror PROCUREMENT_AGGREGATION_SETTING_ROLES independently of the RFQ module.
// A settings writer may read the effective version even without demand access.
export function aggregationSettingAccess(
  authority: TokenAuthority | null,
): 'read' | 'write' | null {
  if (!authority?.organizationId) return null;
  const policy = discoveryPolicy();
  if (!policy?.writers) return null;
  if (hasProcurementRole(authority.roles, policy.writers)) return 'write';
  return canUseDemands(authority.roles, policy.env) ? 'read' : null;
}
