import { legacyParse } from '@rasta/contracts';
import { z } from 'zod';
import { EnvValidationError } from './env';
import { envIssues } from './env-issues';

const moduleSchema = z.enum([
  'parts',
  'procurement',
  'rfq',
  'inventory',
  'return-shipments',
  'rewards',
  'insurance',
]);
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
    inventory: Object.freeze([]),
    // Inventory transports an existing parts return (ADR-048).
    'return-shipments': Object.freeze(['parts', 'inventory'] as const),
    rewards: Object.freeze([]),
    insurance: Object.freeze([]),
  });

const profileSchema = z.strictObject({
  // An opaque deployment identifier. Never normalize two distinct IDs into one.
  provinceId: z.string().regex(/^[^\s\p{Cc}\p{Cf}\p{Cs}]+$/u),
  modules: z.array(moduleSchema).min(1),
});

// Only a validated startup setting can select this companion installation.
// The marker is not part of the JSON shared with plans or portal clients.
const existingOperations = Symbol('installed-operations');
const operations: readonly ProvinceService[] = [
  'fleet',
  'maintenance',
  'analytics',
  'construction',
  'contract',
];
const operationModules: readonly ProvinceModule[] = [
  'parts',
  ...PROVINCE_MODULE_REGISTRY.rfq,
  'rfq',
  'inventory',
];

export interface ProvinceProfile {
  readonly [existingOperations]?: string;
  readonly provinceId: string;
  readonly modules: readonly ProvinceModule[];
}

export const PROVINCE_SERVICE_NAMES = [
  'identity',
  'organization',
  'asset',
  'fleet',
  'maintenance',
  'marketplace',
  'procurement',
  'supplier',
  'inventory',
  'construction',
  'contract',
  'economic',
  'notification',
  'document',
  'audit',
  'analytics',
] as const;

export type ProvinceService = (typeof PROVINCE_SERVICE_NAMES)[number];

// The provincial distribution only exposes shared services and the dependencies
// of explicitly selected modules. A URL in the host environment grants no access.
const SHARED_SERVICES: readonly ProvinceService[] = [
  'identity',
  'organization',
  'asset',
  'notification',
  'document',
  'audit',
];

const MODULE_SERVICES: Record<ProvinceModule, readonly ProvinceService[]> = {
  parts: ['marketplace', 'supplier', 'economic'],
  procurement: ['procurement', 'supplier'],
  rfq: ['procurement', 'economic'],
  inventory: ['inventory'],
  'return-shipments': ['inventory'],
  rewards: ['economic'],
  insurance: ['asset'],
};

/** Check a selection for an existing installation. A complete selection grants no access. */
export function missingInstalledOperationModules(
  modules: readonly ProvinceModule[],
): readonly ProvinceModule[] {
  return operationModules.filter((id) => !modules.includes(id));
}

function compatibleInstallation(
  profile: ProvinceProfile,
  installedFor: string | undefined,
): boolean {
  return (
    installedFor !== undefined &&
    installedFor === profile.provinceId &&
    missingInstalledOperationModules(profile.modules).length === 0
  );
}

export function provinceServices(profile: ProvinceProfile): ReadonlySet<ProvinceService> {
  return new Set([
    ...SHARED_SERVICES,
    ...profile.modules.flatMap((m) => MODULE_SERVICES[m]),
    ...(compatibleInstallation(profile, profile[existingOperations]) ? operations : []),
  ]);
}

/** Asset is shared, but only insurance notifications need the direct ownership lookup. */
export function provinceNotificationAssetSetting(
  profile: ProvinceProfile,
): 'ASSET_SERVICE_URL' | undefined {
  return profile.modules.includes('insurance') ? 'ASSET_SERVICE_URL' : undefined;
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

/**
 * In valid JSON each object member has one colon outside strings. Compare the
 * root count with the keys retained by JSON.parse, which collapses duplicates
 * after decoding escapes. Nested objects have their own key scope.
 */
function hasDuplicateProfileFields(raw: string, input: unknown): boolean {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return false;

  let depth = 0;
  let fields = 0;
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (inString && char === '\\') {
      i++; // Skip the escaped character, including a quote or another backslash.
    } else if (char === '"') {
      inString = !inString;
    } else if (!inString) {
      if (char === '{') depth++;
      if (char === '}') depth--;
      if (depth === 1 && char === ':') fields++;
    }
  }
  return fields !== Object.keys(input).length;
}

/** One explicit deployment selection, including in development. Never echo the JSON. */
export function loadProvinceProfile(
  source: Readonly<Record<string, string | undefined>> = process.env,
): ProvinceProfile {
  const raw = source.RASTA_PROVINCE_PROFILE ?? '';
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new EnvValidationError([
      { path: 'RASTA_PROVINCE_PROFILE', message: 'A JSON province profile is required' },
    ]);
  }
  if (hasDuplicateProfileFields(raw, input)) {
    throw new EnvValidationError([
      { path: 'RASTA_PROVINCE_PROFILE', message: 'Duplicate province profile field' },
    ]);
  }
  const profile = parseProvinceProfile(input);
  const installedFor = source.RASTA_INSTALLED_OPERATIONS_FOR;
  if (installedFor === undefined) return profile;
  // Do not infer installation from URLs. Bind to the exact province and require
  // the existing procurement + stock paths on which these companion pages rely.
  if (!compatibleInstallation(profile, installedFor)) {
    throw new EnvValidationError([
      { path: 'RASTA_INSTALLED_OPERATIONS_FOR', message: 'Incompatible companion deployment' },
    ]);
  }
  return Object.freeze({ ...profile, [existingOperations]: installedFor });
}

/** Classify a v1 pathname before either proxy sends a request. Queries carry no authority. */
export function provinceApiModule(pathname: string): ProvinceModule | undefined {
  const [version, resource, , operation] = apiSegments(pathname);
  if (version !== 'v1') return undefined;
  const required = apiModule(resource, operation);
  // Keep encoded slashes inside asset IDs, but also check the route a proxy
  // that treats them as separators would see.
  if (required || !/%2f/i.test(pathname)) return required;
  const [, separatedResource, , separatedOperation] = apiSegments(pathname.replace(/%2f/gi, '/'));
  return separatedResource === 'assets'
    ? apiModule(separatedResource, separatedOperation)
    : undefined;
}

function apiSegments(pathname: string): string[] {
  return pathname
    .split('/')
    .filter(Boolean)
    .map((segment) =>
      segment
        .replace(/%([\da-f]{2})/gi, (_, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        )
        .toLowerCase(),
    );
}

export function provinceAssetOperation(pathname: string): string | undefined {
  const [version, resource, , operation] = apiSegments(pathname);
  return version === 'v1' && resource === 'assets' ? operation : undefined;
}

function apiModule(resource?: string, operation?: string): ProvinceModule | undefined {
  switch (resource) {
    case 'products':
    case 'offers':
    case 'cart':
    case 'orders':
      return 'parts';
    case 'returns':
      return operation === 'dispatch-reconciliation' ? 'return-shipments' : 'parts';
    case 'settlements':
      return operation === 'returns' ? 'parts' : undefined;
    case 'aggregations':
      return operation === 'rfq' ? 'rfq' : 'procurement';
    case 'demand-requests':
    case 'aggregation-settings':
      return 'procurement';
    case 'rfqs':
    case 'purchase-orders':
    case 'purchase-order-approvals':
      return 'rfq';
    case 'warehouses':
    case 'stock':
    case 'shipments':
      return 'inventory';
    case 'return-shipments':
      return 'return-shipments';
    case 'rewards':
      return 'rewards';
    case 'insurance-policies':
      return 'insurance';
    case 'assets':
      return operation === 'insurance-policies' ||
        operation === 'insurance-claims' ||
        operation === 'insurance-quotes' ||
        operation === 'insurance-simulations'
        ? 'insurance'
        : undefined;
    default:
      return undefined;
  }
}
