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
const HEALTH_OK = 200;
const REWARDS = '/v1/rewards/me';
const WAREHOUSES = '/v1/warehouses';

const recoveryEvidence = build.extend({ databases, dumpManifestSha256: sha256 });

// Both planned rollbacks and rejected candidates require the same previous-build readback.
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
  // The writer releases this recommendation only after successful cleanup.
  restartRecommendation: z.strictObject({
    scope: z.literal('isolated-rehearsal'),
    slot: z.literal('previous'),
    requiredRestores: z.array(z.strictObject({ service: z.string(), database: z.string() })),
  }),
});
const rejection = restored.extend({
  recovery: recoveryEvidence.extend({ rejected: build }),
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
  // Never strip a second, standalone rollback outcome alongside the versioned one.
  mode: z.never().optional(),
  scenario: z.never().optional(),
  candidateStatus: z.never().optional(),
  failedRoute: z.never().optional(),
  failedCheck: z.never().optional(),
  restored: z.never().optional(),
  recovery: z.never().optional(),
  restartRecommendation: z.never().optional(),
  // A healthy response alone cannot distinguish a route failure from a planned rollback.
  province: z.union([
    rejection.extend({ candidateStatus: z.literal(HEALTH_UNAVAILABLE) }),
    rejection.extend({
      candidateStatus: z.literal(HEALTH_OK),
      failedRoute: z.enum([REWARDS, WAREHOUSES]),
    }),
    restored.extend({
      candidateStatus: z.literal(HEALTH_OK),
      recovery: recoveryEvidence.extend({ replaced: build }),
    }),
  ]),
});

export type EvidenceSection = 'drill' | 'recovery' | 'restart';
export type PinComparison = 'invalid' | 'mismatch' | 'match';
type PinCheck = (expected: string) => PinComparison;
export type MatchedDrill = {
  kind: 'planned' | 'misrouted' | 'exposed' | '503';
  comparePreviousPin: PinCheck;
  compareCandidatePin: PinCheck;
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

// Keep both report pins out of the view. A revision can identify several builds.
function pinCheck(pin: string): PinCheck {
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
    const candidate = 'replaced' in recovery ? recovery.replaced : recovery.rejected;
    if (
      recovery.dumpManifestSha256 !== manifestHash ||
      recovery.profileDigest !== source ||
      candidate.profileDigest === source ||
      candidate.pin === recovery.pin ||
      candidate.revision !== recovery.revision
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
    const checks = {
      comparePreviousPin: pinCheck(recovery.pin),
      compareCandidatePin: pinCheck(candidate.pin),
    };
    if (province.candidateStatus === HEALTH_UNAVAILABLE) return { kind: '503', ...checks };
    if (!('failedRoute' in province)) return { kind: 'planned', ...checks };
    return {
      kind: province.failedRoute === WAREHOUSES ? 'exposed' : 'misrouted',
      ...checks,
    };
  } catch {
    return unverified;
  }
}
