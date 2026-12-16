import { z } from 'zod';
import { parseProcurementProfile } from '@rasta/contracts/dist/common/procurement-profile';
import { canUseDemands, hasProcurementRole } from './demand-commands';
import { webServerEnv } from './env';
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
const rfqGrants = z.object({ issuers: roleList, suppliers: roleList });

function splitRoles(value: string): string[] {
  return value
    .split(',')
    .map((role) => role.trim())
    .filter(Boolean);
}

function issuerRoles(): string[] {
  return splitRoles(process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES ?? 'ORGANIZATION_ADMIN');
}

// Cancellation belongs to procurement even when the RFQ module is disabled.
export function canCancelAggregation(authority: TokenAuthority | null): boolean {
  const grants = roleList.safeParse(issuerRoles());
  return (
    grants.success &&
    discoveryCapabilities(authority).aggregations &&
    hasProcurementRole(authority?.roles ?? null, grants.data)
  );
}

function discoveryPolicy(): { procurement: boolean; rfq: z.infer<typeof rfqGrants> | undefined } {
  const modules = parseProcurementProfile(process.env.RASTA_PROVINCE_PROFILE)?.modules;
  const procurement = modules?.includes('procurement') === true;
  if (!procurement || !modules?.includes('rfq')) return { procurement, rfq: undefined };
  const rfq = rfqGrants.safeParse({
    issuers: issuerRoles(),
    suppliers: splitRoles(process.env.WEB_PROCUREMENT_SUPPLIER_ROLES ?? 'SUPPLIER'),
  });
  return { procurement: true, rfq: rfq.data };
}

// Anonymous routes can reject a disabled target before redirecting to login.
export function provinceDiscoveryEnabled(): { procurement: boolean; rfq: boolean } {
  const { procurement, rfq } = discoveryPolicy();
  return { procurement, rfq: rfq !== undefined };
}

export function discoveryCapabilities(authority: TokenAuthority | null): {
  aggregations: boolean;
  buyer: boolean;
  supplier: boolean;
  issuer: boolean;
} {
  const { procurement, rfq } = discoveryPolicy();
  const roles = authority?.organizationId ? authority.roles : null;
  const aggregations = procurement && canUseDemands(roles, webServerEnv());
  const issuer = !!rfq && hasProcurementRole(roles, rfq.issuers);
  return {
    aggregations,
    buyer: !!rfq && (aggregations || issuer),
    supplier: !!rfq && hasProcurementRole(roles, rfq.suppliers),
    issuer,
  };
}

// Mirror PROCUREMENT_AGGREGATION_SETTING_ROLES independently of the RFQ module.
// A settings writer may read the effective version even without demand access.
export function aggregationSettingAccess(
  authority: TokenAuthority | null,
): 'read' | 'write' | null {
  if (!authority?.organizationId || !discoveryPolicy().procurement) return null;
  const writers = roleList.safeParse(
    splitRoles(process.env.WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES ?? 'ORGANIZATION_ADMIN'),
  );
  if (!writers.success) return null;
  if (hasProcurementRole(authority.roles, writers.data)) return 'write';
  return canUseDemands(authority.roles, webServerEnv()) ? 'read' : null;
}
