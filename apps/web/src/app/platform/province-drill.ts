import type { ProvinceService } from '@rasta/config';
import { z } from 'zod';
import { databaseName, MAX_LIST_BYTES, type BackupTarget } from './province-backup';

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const build = z.strictObject({
  pin: sha256,
  profileDigest: sha256,
  revision: z.string().regex(/^[a-f0-9]{40}$/),
});
const databases = z.array(z.string());
// The versioned snapshot always checks transactions for these three owners.
const transactionOwners = [
  'marketplace',
  'procurement',
  'economic',
] as const satisfies readonly ProvinceService[];
export type TransactionOwner = (typeof transactionOwners)[number];
const HEALTH_UNAVAILABLE = 503;
const REWARDS = '/v1/rewards/me';
const WAREHOUSES = '/v1/warehouses';

// These routes are the readback of the previous build, common to all three faults.
const restored = z.strictObject({
  restored: z.literal('previous'),
  enabled: z.tuple([
    z.literal('/v1/orders'),
    z.literal('/v1/demand-requests'),
    z.literal('/v1/aggregations'),
    z.literal('/v1/rfqs'),
    z.literal('/v1/rfqs/R1/quotations/mine'),
  ]),
  disabled: z.tuple([
    z.literal(REWARDS),
    z.literal(WAREHOUSES),
    z.literal('/v1/insurance-policies'),
  ]),
  databases,
  recovery: build.extend({ rejected: build, databases, dumpManifestSha256: sha256 }),
  // The writer releases this recommendation only after successful cleanup.
  restartRecommendation: z.strictObject({
    scope: z.literal('isolated-rehearsal'),
    slot: z.literal('previous'),
    requiredRestores: z.array(z.strictObject({ service: z.string(), database: z.string() })),
  }),
});

// backup-restore-drill-main writes intermediate reports with passed=false.
// The standalone rollback output and legacy database list cannot bind a dump.
const report = z.object({
  version: z.literal(5),
  fixture: z.literal('synthetic provincial tenant markers'),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  passed: z.literal(true),
  interrupted: z.literal(false),
  databases: z.tuple([]),
  cleanup: z.strictObject({
    passed: z.literal(true),
    orphanRetry: z
      .strictObject({
        retried: z.array(z.int().positive()).min(1),
        remaining: z.tuple([]),
      })
      .optional(),
  }),
  processGroups: z.tuple([]).optional(),
  orphanProcessGroups: z.tuple([]).optional(),
  signals: z.tuple([]),
  error: z.never().optional(),
  reportWriteFailures: z.never().optional(),
  provinceCheck: z.never().optional(),
  provinceFailure: z.never().optional(),
  province: z.discriminatedUnion('candidateStatus', [
    restored.extend({ candidateStatus: z.literal(HEALTH_UNAVAILABLE) }),
    restored.extend({
      candidateStatus: z.literal(200),
      failedRoute: z.enum([REWARDS, WAREHOUSES]),
    }),
  ]),
});

export type EvidenceSection = 'drill' | 'recovery' | 'restart';
export type PinComparison = 'invalid' | 'mismatch' | 'match';
export type MatchedDrill = {
  kind: 'misrouted' | 'exposed' | '503';
  comparePreviousPin: (expected: string) => PinComparison;
};
export type DrillInspection =
  | MatchedDrill
  | { kind: 'unverified' | 'mismatch' }
  | {
      kind: 'incomplete';
      missingOwners: TransactionOwner[];
      missing: { label: string; sections: EvidenceSection[] }[];
    };
export type Evidence = DrillInspection['kind'];

// Keep the report's pin out of the view. A revision can identify several builds.
function previousPinCheck(pin: string): MatchedDrill['comparePreviousPin'] {
  return (expected) => {
    if (!sha256.safeParse(expected).success) return 'invalid';
    return expected === pin ? 'match' : 'mismatch';
  };
}

// Owner requirements come from the versioned drill, never from an imported file.
export function missingTransactionOwners(services: readonly BackupTarget[]): TransactionOwner[] {
  const active = new Set(services.map(({ service }) => service));
  return transactionOwners.filter((owner) => !active.has(owner));
}

export function inspectDrill(...args: Parameters<typeof inspectDrillDetails>): Evidence {
  return inspectDrillDetails(...args).kind;
}

export function inspectDrillDetails(
  raw: string,
  manifestHash: string,
  source: string,
  services: readonly BackupTarget[],
): DrillInspection {
  const unverified = { kind: 'unverified' } as const;
  const mismatch = { kind: 'mismatch' } as const;
  if (!raw || raw.length > MAX_LIST_BYTES) return unverified;
  try {
    const value: unknown = JSON.parse(raw);
    // Compare with the writer's serialization, ignoring formatting but never
    // accepting duplicate keys (including escaped spellings) lost by JSON.parse.
    const compact = raw.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (s) => (s.startsWith('"') ? s : ''));
    if (JSON.stringify(value) !== compact) return unverified;
    const parsed = report.safeParse(value);
    if (!parsed.success) return unverified;
    const { province, startedAt, finishedAt } = parsed.data;
    if (Date.parse(finishedAt) < Date.parse(startedAt)) return unverified;
    const { recovery } = province;
    const { rejected } = recovery;
    if (
      recovery.dumpManifestSha256 !== manifestHash ||
      recovery.profileDigest !== source ||
      rejected.profileDigest === source ||
      rejected.pin === recovery.pin ||
      rejected.revision !== recovery.revision
    )
      return mismatch;

    const expected = new Map(services.map((target) => [databaseName(target), target]));
    if (!expected.size || expected.size !== services.length) return unverified;
    const { requiredRestores } = province.restartRecommendation;
    if (
      requiredRestores.some(({ database, service }) => expected.get(database)?.service !== service)
    )
      return mismatch;
    const coverage: { section: EvidenceSection; seen: Set<string> }[] = [];
    for (const [section, list] of [
      ['drill', province.databases],
      ['recovery', recovery.databases],
      ['restart', requiredRestores.map((row) => row.database)],
    ] as const) {
      const seen = new Set(list);
      if (seen.size !== list.length || list.some((db) => !expected.has(db))) return mismatch;
      coverage.push({ section, seen });
    }

    // Only the active manifest supplies display names, after all lists have matched.
    const missing = [];
    for (const [database, { label }] of expected) {
      const sections = coverage
        .filter(({ seen }) => !seen.has(database))
        .map(({ section }) => section);
      if (sections.length) missing.push({ label, sections });
    }
    const missingOwners = missingTransactionOwners(services);
    if (missing.length || missingOwners.length)
      return { kind: 'incomplete', missing, missingOwners };
    const comparePreviousPin = previousPinCheck(recovery.pin);
    if (province.candidateStatus === HEALTH_UNAVAILABLE) return { kind: '503', comparePreviousPin };
    return {
      kind: province.failedRoute === WAREHOUSES ? 'exposed' : 'misrouted',
      comparePreviousPin,
    };
  } catch {
    return unverified;
  }
}
