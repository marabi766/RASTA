import { z } from 'zod';
import { canUseDemands, hasProcurementRole } from './demand-commands';
import { webServerEnv } from './env';
import type { TokenAuthority } from './realm-roles';

// This isolated branch predates the shared province loader. Keep its provisional
// server profile contract confined here. No client input or implicit enablement.
const profile = z
  .object({
    capabilities: z.object({ procurement: z.boolean(), rfq: z.boolean() }).strict(),
  })
  .strict();

function discoveryProfile(): z.infer<typeof profile>['capabilities'] | undefined {
  const raw = process.env.RASTA_PROVINCE_PROFILE;
  if (!raw) return undefined;
  try {
    return profile.safeParse(JSON.parse(raw)).data?.capabilities;
  } catch {
    return undefined;
  }
}

// Anonymous routes use these only to refuse a disabled destination before login.
export function procurementEnabled(): boolean {
  return discoveryProfile()?.procurement === true;
}

export function rfqEnabled(): boolean {
  const flags = discoveryProfile();
  return flags?.procurement === true && flags.rfq;
}

// ADR-070 defaults. Object authorization and invitation checks remain with the service.
const ISSUER_ROLES = ['ORGANIZATION_ADMIN'];
const SUPPLIER_ROLES = ['SUPPLIER'];

export function discoveryCapabilities(authority: TokenAuthority | null): {
  aggregations: boolean;
  buyer: boolean;
  supplier: boolean;
} {
  const flags = discoveryProfile();
  const roles = authority?.organizationId ? authority.roles : null;
  const aggregations = !!flags?.procurement && canUseDemands(roles, webServerEnv());
  const rfq = !!flags?.procurement && flags.rfq;
  return {
    aggregations,
    buyer: rfq && (aggregations || hasProcurementRole(roles, ISSUER_ROLES)),
    supplier: rfq && hasProcurementRole(roles, SUPPLIER_ROLES),
  };
}
