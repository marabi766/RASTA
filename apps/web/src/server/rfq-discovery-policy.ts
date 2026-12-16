import { z } from 'zod';
import { canUseDemands, hasProcurementRole } from './demand-commands';
import { webServerEnv } from './env';
import type { TokenAuthority } from './realm-roles';

// This isolated branch predates the shared province loader. Keep its provisional
// server profile contract confined here. No client input or implicit enablement.
const profile = z
  .object({
    provinceId: z.string().regex(/^[a-z][a-z0-9-]*$/),
    modules: z
      .array(z.enum(['procurement', 'rfq']))
      .refine((modules) => new Set(modules).size === modules.length),
  })
  .strict();

function discoveryProfile(): z.infer<typeof profile>['modules'] | undefined {
  const raw = process.env.RASTA_PROVINCE_PROFILE;
  if (!raw) return undefined;
  try {
    return profile.safeParse(JSON.parse(raw)).data?.modules;
  } catch {
    return undefined;
  }
}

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

function discoveryPolicy(): { procurement: boolean; rfq: z.infer<typeof rfqGrants> | undefined } {
  const modules = discoveryProfile();
  const procurement = modules?.includes('procurement') === true;
  if (!procurement || !modules?.includes('rfq')) return { procurement, rfq: undefined };
  const rfq = rfqGrants.safeParse({
    issuers: splitRoles(process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES ?? 'ORGANIZATION_ADMIN'),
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
