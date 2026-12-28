import { PROVINCE_MODULE_REGISTRY, type ProvinceModule, type ProvinceService } from '@rasta/config';
import { z } from 'zod';
import { databaseName, MAX_LIST_BYTES, type BackupTarget } from './province-backup';

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const MAX_TARGET_BYTES = 4096;
const targetEvidence = z.strictObject({
  format: z.literal('province-change-evidence-v1'),
  targetDigest: sha256,
  modules: z.array(z.enum(Object.keys(PROVINCE_MODULE_REGISTRY) as ProvinceModule[])).min(1),
});

// Match the planner's canonical export. Never pass the file contents to the view.
export async function compareTargetFile(file: File, check: DigestCheck): Promise<PinComparison> {
  try {
    const { size } = file;
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_TARGET_BYTES) return 'invalid';
    const part = file.slice(0, size + 1);
    if (part.size !== size) return 'invalid';
    const bytes = await new Promise<ArrayBuffer | null>((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result instanceof ArrayBuffer ? reader.result : null);
      reader.readAsArrayBuffer(part);
    });
    if (bytes?.byteLength !== size) return 'invalid';
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const { format, targetDigest, modules } = targetEvidence.parse(JSON.parse(raw));
    const selected = new Set(modules);
    if (raw.trim() !== JSON.stringify({ format, targetDigest, modules: [...selected].sort() }))
      return 'invalid';
    if (modules.some((id) => PROVINCE_MODULE_REGISTRY[id].some((dep) => !selected.has(dep))))
      return 'invalid';
    return check(targetDigest);
  } catch {
    return 'invalid';
  }
}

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
});
const rejection = restored.extend({
  recovery: recoveryEvidence.extend({ rejected: build }),
});
// A healthy response alone cannot distinguish a route failure from a planned rollback.
const unavailable = rejection.extend({ candidateStatus: z.literal(HEALTH_UNAVAILABLE) });
const failedRoute = rejection.extend({
  candidateStatus: z.literal(HEALTH_OK),
  failedRoute: z.enum([REWARDS, WAREHOUSES]),
});
const planned = restored.extend({
  candidateStatus: z.literal(HEALTH_OK),
  recovery: recoveryEvidence.extend({ replaced: build }),
});
// Only successful cleanup releases this field. The strict rollback shapes above forbid it.
const recommendation = {
  restartRecommendation: z.strictObject({
    scope: z.literal('isolated-rehearsal'),
    slot: z.literal('previous'),
    requiredRestores: z.array(z.strictObject({ service: z.string(), database: z.string() })),
  }),
};

// scripts/province-rollback-drill.mjs prints a single isolated rehearsal, without
// the versioned drill's top-level database readback or its cleanup envelope.
const rehearsal = { ...recommendation, recheckedTenants: z.literal(2) };
const standalone = z.discriminatedUnion('mode', [
  planned.omit({ databases: true }).extend({
    ...rehearsal,
    mode: z.literal('offline-rollback'),
    scenario: z.literal('good'),
  }),
  failedRoute.omit({ databases: true }).extend({
    ...rehearsal,
    mode: z.literal('offline-recovery'),
    scenario: z.literal('misrouted'),
    failedRoute: z.literal(REWARDS),
  }),
]);

// Public fixture only. SHA-256 of JSON.stringify(['آزمایش', sortedModules])
// for parts + procurement + rfq, then the same set with rewards enabled.
const fixturePrevious = '02949fc1fdbc86aecf4ca13026113656906527318a1ea2cd2d70794b0ff6d965';
const fixtureCandidate = 'b0994500afc6fe64aabe35fe3437b2497964811b32f98e7bcfd40ad9c7660f36';
const fixtureServices = [
  'asset',
  'audit',
  'document',
  'economic',
  'identity',
  'marketplace',
  'notification',
  'organization',
  'procurement',
  'supplier',
] as const satisfies readonly ProvinceService[];

// The standalone rollback output and legacy database list cannot bind a dump.
const envelope = z.object({
  version: z.literal(5),
  fixture: z.literal('synthetic provincial tenant markers'),
  startedAt: z.iso.datetime(),
  databases: z.tuple([]),
  // Never strip a second, standalone rollback outcome alongside the versioned one.
  mode: z.never().optional(),
  scenario: z.never().optional(),
  recheckedTenants: z.never().optional(),
  enabled: z.never().optional(),
  disabled: z.never().optional(),
  candidateStatus: z.never().optional(),
  failedRoute: z.never().optional(),
  failedCheck: z.never().optional(),
  restored: z.never().optional(),
  recovery: z.never().optional(),
  restartRecommendation: z.never().optional(),
});
const successful = envelope.extend({
  finishedAt: z.iso.datetime(),
  passed: z.literal(true),
  interrupted: z.literal(false),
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
  province: z.union([
    unavailable.extend(recommendation),
    failedRoute.extend(recommendation),
    planned.extend(recommendation),
  ]),
});

// backup-restore-drill-main checkpoints the current check, then replaces it with
// a failure on an unsuccessful final write. Never forward private diagnostics.
const restoreCheck = z.strictObject({
  phase: z.string().trim().min(1),
  database: z.string().min(1).optional(),
});
const unsuccessful = envelope.extend({
  passed: z.literal(false),
  signals: z.array(
    z.strictObject({ signal: z.enum(['SIGINT', 'SIGTERM', 'SIGHUP']), duringCleanup: z.boolean() }),
  ),
  // An interruption during cleanup may already have the rollback readback.
  province: z.union([unavailable, failedRoute, planned]).optional(),
});
const checkpoint = unsuccessful.extend({
  finishedAt: z.never().optional(),
  interrupted: z.never().optional(),
  cleanup: z.object({ passed: z.literal(false) }),
  provinceCheck: restoreCheck,
  provinceFailure: z.never().optional(),
});
const failure = unsuccessful.extend({
  finishedAt: z.iso.datetime(),
  interrupted: z.boolean(),
  cleanup: z.object({ passed: z.boolean() }),
  provinceCheck: z.never().optional(),
  provinceFailure: restoreCheck.extend({ steps: z.array(z.string()).min(1) }),
});
const report = z.union([successful, checkpoint, failure]);

export type EvidenceSection = 'drill' | 'recovery' | 'restart';
export type PinComparison = 'invalid' | 'mismatch' | 'match';
type DigestCheck = (expected: string) => PinComparison;
type PinChecks = {
  comparePreviousPin: DigestCheck;
  compareCandidatePin: DigestCheck;
};
export type StandaloneRollback = PinChecks & { kind: z.infer<typeof standalone>['mode'] };
export type MatchedDrill = PinChecks & {
  kind: 'planned' | 'misrouted' | 'exposed' | '503';
  compareCandidateProfileDigest: DigestCheck;
};
export type DrillInspection =
  | MatchedDrill
  | { kind: 'unverified' | 'mismatch' | 'unfinished' }
  | {
      kind: 'incomplete';
      missingOwners: TransactionOwner[];
      missing: { label: string; sections: EvidenceSection[] }[];
    };
export type Evidence = DrillInspection['kind'];

// Expose comparisons only. Neither build pins nor the target digest should prefill the view.
function digestCheck(digest: string): DigestCheck {
  return (expected) => {
    if (!sha256.safeParse(expected).success) return 'invalid';
    return expected === digest ? 'match' : 'mismatch';
  };
}

function readReport(raw: string): unknown {
  if (!raw || raw.length > MAX_LIST_BYTES) return null;
  try {
    const value: unknown = JSON.parse(raw);
    // Compare with the writer's serialization, ignoring formatting but never
    // accepting duplicate keys (including escaped spellings) lost by JSON.parse.
    const compact = raw.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (s) => (s.startsWith('"') ? s : ''));
    return JSON.stringify(value) === compact ? value : null;
  } catch {
    return null;
  }
}

// This result cannot enter the dump-bound DrillInspection path. The fixture
// manifest hash is only a format check, never a comparison against a real dump.
export function inspectStandaloneRollback(
  raw: string,
): StandaloneRollback | { kind: 'unverified' } {
  const parsed = standalone.safeParse(readReport(raw));
  const unverified = { kind: 'unverified' } as const;
  if (!parsed.success) return unverified;
  const { mode, recovery, restartRecommendation } = parsed.data;
  const candidate = 'replaced' in recovery ? recovery.replaced : recovery.rejected;
  const { requiredRestores } = restartRecommendation;
  if (
    recovery.profileDigest !== fixturePrevious ||
    candidate.profileDigest !== fixtureCandidate ||
    candidate.pin === recovery.pin ||
    candidate.revision !== recovery.revision ||
    recovery.databases.length !== fixtureServices.length ||
    requiredRestores.length !== fixtureServices.length
  )
    return unverified;
  for (const [index, service] of fixtureServices.entries()) {
    const target = requiredRestores[index];
    const database = databaseName({ service, label: service });
    if (
      recovery.databases[index] !== database ||
      target.service !== service ||
      target.database !== database
    )
      return unverified;
  }
  return {
    kind: mode,
    comparePreviousPin: digestCheck(recovery.pin),
    compareCandidatePin: digestCheck(candidate.pin),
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
  try {
    const parsed = report.safeParse(readReport(raw));
    if (!parsed.success) return unverified;
    const { passed, province, startedAt, finishedAt, interrupted, signals } = parsed.data;
    if (finishedAt && Date.parse(finishedAt) < Date.parse(startedAt)) return unverified;
    if (interrupted !== undefined && interrupted !== Boolean(signals.length)) return unverified;
    const expected = new Map(services.map((target) => [databaseName(target), target]));
    if (!expected.size || expected.size !== services.length) return unverified;
    const stoppedAt = parsed.data.provinceCheck ?? parsed.data.provinceFailure;
    if (stoppedAt?.database && !expected.has(stoppedAt.database)) return mismatch;
    // Early checkpoints have no dump binding. Never infer one from the current selection.
    if (!province) return { kind: 'unfinished' };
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

    const requiredRestores = passed ? province.restartRecommendation.requiredRestores : [];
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
    if (!passed) return { kind: 'unfinished' };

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
      comparePreviousPin: digestCheck(recovery.pin),
      compareCandidatePin: digestCheck(candidate.pin),
      compareCandidateProfileDigest: digestCheck(candidate.profileDigest),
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
