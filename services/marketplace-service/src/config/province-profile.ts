import { RastaError } from '@rasta/nest-common';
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

/** Fail closed on an absent, malformed or inconsistent deployment selection. */
export function moduleSelected(
  raw: string | undefined,
  name: z.infer<typeof profileSchema>['modules'][number],
): boolean {
  if (!raw) return false;
  let input: unknown;
  try {
    // The profile is flat. Scan whole strings so escaped quotes and colons in
    // values cannot become keys. Object parsing would discard earlier duplicates.
    const keys = new Set<string>();
    for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"(?:\s*:)?/gu)) {
      if (!token.endsWith(':')) continue;
      const key: string = JSON.parse(token.slice(0, -1));
      if (keys.has(key)) return false;
      keys.add(key);
    }
    input = JSON.parse(raw);
  } catch {
    return false;
  }
  const profile = profileSchema.safeParse(input);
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

export function assertPartsEnabled(raw: string | undefined): void {
  if (!moduleSelected(raw, 'parts')) {
    throw RastaError.forbidden('Parts orders are disabled for this deployment');
  }
}
