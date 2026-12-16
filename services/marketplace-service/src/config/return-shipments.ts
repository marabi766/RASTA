import { z } from 'zod';

// Local boundary for the deployment profile until @rasta/config ships the provincial registry.
const profileSchema = z.strictObject({
  provinceId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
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

/** Read only at startup. Never infer permission from a shipment, tenant or inventory access. */
export function returnShipmentsSelected(raw: string | undefined): boolean {
  if (!raw) return false;
  let input: unknown;
  try {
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
    selected.has('parts') &&
    selected.has('inventory') &&
    selected.has('return-shipments')
  );
}
