import { legacyParse } from '@rasta/contracts';
import { z } from 'zod';
import { EnvValidationError } from './env';
import { envIssues } from './env-issues';

const moduleSchema = z.enum(['parts', 'procurement', 'rfq']);
export type ProvinceModule = z.infer<typeof moduleSchema>;

/**
 * Required selections per module. Direct parts orders and grouped demands
 * are independent. Confidential RFQs originate from a demand aggregation
 * (ADR-070 §3). Selection grants no role, invitation or organization access.
 */
export const PROVINCE_MODULE_REGISTRY: Readonly<Record<ProvinceModule, readonly ProvinceModule[]>> =
  Object.freeze({
    parts: Object.freeze([]),
    procurement: Object.freeze([]),
    rfq: Object.freeze(['procurement'] as const),
  });

const profileSchema = z.strictObject({
  // An opaque deployment identifier. Never normalize two distinct IDs into one.
  provinceId: z.string().regex(/^[^\s\p{Cc}\p{Cf}]+$/u),
  modules: z.array(moduleSchema).min(1),
});

export interface ProvinceProfile {
  readonly provinceId: string;
  readonly modules: readonly ProvinceModule[];
}

/** Validate an explicit profile at startup and retain exactly the requested modules. */
export function parseProvinceProfile(input: unknown): ProvinceProfile {
  if (
    typeof input !== 'object' ||
    input === null ||
    !Object.hasOwn(input, 'provinceId') ||
    !Object.hasOwn(input, 'modules')
  ) {
    throw new EnvValidationError([
      { path: 'profile', message: 'Expected explicit provinceId and modules fields' },
    ]);
  }

  const result = legacyParse(profileSchema, input);
  if (!result.success) throw new EnvValidationError(envIssues(result.refusal, new Set()));

  const { provinceId, modules } = result.data;
  const selected = new Set(modules);
  if (selected.size !== modules.length) {
    throw new EnvValidationError([{ path: 'modules', message: 'Duplicate province module' }]);
  }
  for (const id of selected) {
    for (const dependency of PROVINCE_MODULE_REGISTRY[id]) {
      if (!selected.has(dependency)) {
        throw new EnvValidationError([
          { path: 'modules', message: `${id} requires ${dependency}` },
        ]);
      }
    }
  }

  return Object.freeze({ provinceId, modules: Object.freeze(modules) });
}
