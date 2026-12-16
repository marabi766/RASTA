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

// This flat schema requires every field and permits no nested objects. Each
// member contributes one unquoted colon, even when its name uses JSON escapes.
// Count before JSON.parse loses overwritten members. Zod checks the field names.
const requiredFields = Object.keys(selection.shape).length;

function hasExpectedMemberCount(raw: string): boolean {
  let members = 0;
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (inString && char === '\\') {
      i++; // Skip an escaped quote or backslash. JSON.parse validates the escape.
    } else if (char === '"') {
      inString = !inString;
    } else if (!inString && char === ':') {
      members++;
      if (members > requiredFields) return false;
    }
  }
  return members === requiredFields;
}

/** Server environment only. Invalid selections disable RFQ and reward processing together. */
export function parseProcurementProfile(
  raw: string | undefined,
): z.infer<typeof selection> | undefined {
  if (!raw || !hasExpectedMemberCount(raw)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return selection.safeParse(value).data;
}
