import { z } from 'zod';

// Keep the complete deployment selection. Dropping unknown or duplicate entries
// could turn an invalid profile into an enabled one.
const selection = z.strictObject({
  provinceId: z.string().regex(/^[a-zء-غف-يپچژکگۀی][a-zء-غف-يپچژکگۀی0-9۰-۹-]*$/u),
  modules: z
    .array(z.enum(['parts', 'procurement', 'rfq', 'rewards', 'insurance']))
    .refine((modules) => new Set(modules).size === modules.length)
    .refine((modules) => !modules.includes('rfq') || modules.includes('procurement')),
});

/** Server environment only. Invalid selections disable RFQ and reward processing together. */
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
