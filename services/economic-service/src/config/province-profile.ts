import type { BusinessLine, TransactionType } from '../generated/prisma';
import { z } from 'zod';

// Local boundary for the deployment profile until @rasta/config ships the provincial registry.
// In Unicode mode Cs rejects lone surrogates while preserving valid pairs.
const provinceIdPattern = /^[^\s\p{Cc}\p{Cf}\p{Cs}]+$/u;
const profileSchema = z.strictObject({
  provinceId: z.string().regex(provinceIdPattern),
  modules: z.array(
    z.enum([
      'parts',
      'procurement',
      'rfq',
      'inventory',
      'return-shipments',
      'rewards',
      'insurance',
    ]),
  ),
});

// Core supplies a validated profile. Standalone economic deployments still
// supply JSON, where duplicate keys must be detected before decoding.
export type ProvinceProfileInput =
  { readonly provinceId: string; readonly modules: readonly string[] } | string | undefined;

function decodeProfile(raw: string): unknown {
  try {
    // The profile is flat. Scan whole strings so escaped quotes and colons in
    // values cannot become keys. Object parsing would discard earlier duplicates.
    const keys = new Set<string>();
    for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"(?:\s*:)?/gu)) {
      if (!token.endsWith(':')) continue;
      const key: string = JSON.parse(token.slice(0, -1));
      if (keys.has(key)) return undefined;
      keys.add(key);
    }
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Fail closed on an absent, malformed or inconsistent deployment selection. */
export function moduleSelected(
  input: ProvinceProfileInput,
  name: z.infer<typeof profileSchema>['modules'][number],
): boolean {
  const profile = profileSchema.safeParse(typeof input === 'string' ? decodeProfile(input) : input);
  if (!profile.success) return false;
  const { modules } = profile.data;
  const selected = new Set(modules);
  return (
    selected.size === modules.length &&
    (!selected.has('rfq') || selected.has('procurement')) &&
    (!selected.has('return-shipments') || (selected.has('parts') && selected.has('inventory'))) &&
    selected.has(name)
  );
}

/** Core payment history survives module changes. No legacy or unknown domain is implicit. */
export function visibleTransactionTypes(profile: ProvinceProfileInput): TransactionType[] {
  const types: TransactionType[] = ['WALLET_TOP_UP'];
  if (moduleSelected(profile, 'parts')) types.push('MARKETPLACE_ORDER');
  // Procurement alone enables demand aggregation. A valid RFQ selection includes procurement.
  if (moduleSelected(profile, 'rfq')) types.push('PROCUREMENT_ORDER');
  return types;
}

export interface HistoryDimensions {
  types: TransactionType[];
  lines: BusinessLine[];
}

/** A selected type never grants access to a separately disabled line (ADR-045). */
export function visibleHistoryDimensions(profile: ProvinceProfileInput): HistoryDimensions {
  const types = visibleTransactionTypes(profile);
  const lines: BusinessLine[] = [];
  if (types.includes('MARKETPLACE_ORDER')) lines.push('PARTS');
  if (types.includes('PROCUREMENT_ORDER')) lines.push('PROCUREMENT');
  if (moduleSelected(profile, 'insurance')) lines.push('INSURANCE');
  return { lines, types };
}
