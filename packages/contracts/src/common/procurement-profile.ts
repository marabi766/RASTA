import { z } from 'zod';

// Keep the complete deployment selection. Dropping unknown or duplicate entries
// could turn an invalid profile into an enabled one.
const selection = z.strictObject({
  provinceId: z.string().regex(/^[a-z][a-z0-9-]*$/),
  modules: z
    .array(z.enum(['procurement', 'rfq', 'rewards']))
    .refine((modules) => new Set(modules).size === modules.length),
});

/** Server environment only. Invalid configuration withholds discovery and automatic closure. */
export function parseProcurementProfile(
  raw: string | undefined,
): z.infer<typeof selection> | undefined {
  if (!raw) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return selection.safeParse(value).data;
}
