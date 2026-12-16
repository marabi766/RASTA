import { z } from 'zod';

const provinceModule = z.enum([
  'parts',
  'procurement',
  'rfq',
  'rewards',
  'insurance',
  'inventory',
  'return-shipments',
]);

// Validate the full selection before any consumer tests its own opt-in.
// Filtering unknown or duplicate modules could enable an invalid deployment.
const selection = z.strictObject({
  // Opaque deployment key. Preserve punctuation and Unicode verbatim, but
  // reject whitespace, controls, format characters and unpaired surrogates.
  provinceId: z.string().regex(/^[^\s\p{Cc}\p{Cf}\p{Cs}]+$/u),
  modules: z
    .array(provinceModule)
    .min(1)
    .refine((modules) => {
      const selected = new Set(modules);
      if (selected.size !== modules.length) return false;
      if (selected.has('rfq') && !selected.has('procurement')) return false;
      return (
        !selected.has('return-shipments') || (selected.has('parts') && selected.has('inventory'))
      );
    }),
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
