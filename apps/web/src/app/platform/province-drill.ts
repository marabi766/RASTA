import { PROVINCE_MODULE_REGISTRY, type ProvinceModule, type ProvinceService } from '@rasta/config';
import { z } from 'zod';
import {
  databaseName,
  MAX_LIST_BYTES,
  readExactBytes,
  sha256 as hashBytes,
  type BackupTarget,
} from './province-backup';

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const MAX_TARGET_BYTES = 4096;
const targetModules = z
  .array(z.enum(Object.keys(PROVINCE_MODULE_REGISTRY) as ProvinceModule[]))
  .min(1)
  .refine((modules) => {
    const selected = new Set(modules);
    return (
      selected.size === modules.length &&
      modules.every((id) => PROVINCE_MODULE_REGISTRY[id].every((dep) => selected.has(dep)))
    );
  });
const candidateProfile = z.strictObject({
  provinceId: z.string().regex(/^[^\s\p{Cc}\p{Cf}\p{Cs}]+$/u),
  modules: targetModules,
});
const targetEvidence = z.strictObject({
  format: z.literal('province-change-evidence-v1'),
  targetDigest: sha256,
  modules: targetModules,
});

export type TargetFileKind = 'profile' | 'evidence';
type RollbackPair = {
  drillReference: string;
  rollbackReference: string;
  compareRollbackProfileDigest: DigestCheck;
};
type ProfileBinding = { manifestHash: string } | RollbackPair;

// Keep the two inputs distinct. A planner export cannot attest to the contents of a profile.
export async function compareTargetFile(
  file: File,
  check: DigestCheck,
  kind: TargetFileKind,
  binding?: ProfileBinding,
): Promise<{ status: PinComparison | 'unreadable'; profileReference?: string }> {
  const invalid = { status: 'invalid' } as const;
  let bytes: ArrayBuffer | null;
  try {
    const { size } = file;
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_TARGET_BYTES) return invalid;
    bytes = await readExactBytes(file, size);
  } catch {
    return { status: 'unreadable' };
  }
  // A byte-count mismatch, invalid content or failed digest requires a new selection.
  if (!bytes) return invalid;
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (kind === 'profile') {
      const profile = candidateProfile.parse(JSON.parse(raw));
      // A valid profile is flat. Count fields outside strings to catch duplicate
      // keys lost by JSON.parse, including escaped spellings, without changing IDs.
      const fields = raw.replace(/"(?:[^"\\]|\\.)*"/g, '').match(/:/g);
      if (fields?.length !== Object.keys(profile).length) return invalid;
      // scripts/province-start.mjs profileDigest hashes this UTF-8 tuple for the drill.
      const canonical = JSON.stringify([profile.provinceId, [...profile.modules].sort()]);
      const encoder = new TextEncoder();
      const digest = await hashBytes(encoder.encode(canonical));
      const status = check(digest);
      if (status !== 'match' || !binding) return { status };
      let context: string[];
      if ('manifestHash' in binding) {
        if (!sha256.safeParse(binding.manifestHash).success) return invalid;
        context = ['rasta-backup-source-profile-v1', binding.manifestHash];
      } else {
        if (binding.compareRollbackProfileDigest(digest) !== 'match') return { status };
        context = ['rasta-rollback-profile-v1', binding.drillReference, binding.rollbackReference];
      }
      // Bind the exact UTF-8 file from this same read, including its formatting.
      // Only the opaque reference leaves this function.
      const bundle = JSON.stringify([...context, raw]);
      const profileReference = await hashBytes(encoder.encode(bundle));
      return sha256.safeParse(profileReference).success ? { status, profileReference } : invalid;
    }
    const { format, targetDigest, modules } = targetEvidence.parse(JSON.parse(raw));
    if (raw.trim() !== JSON.stringify({ format, targetDigest, modules: [...modules].sort() }))
      return invalid;
    return { status: check(targetDigest) };
  } catch {
    return invalid;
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
const inputs = recoveryEvidence.extend({
  action: z.enum(['planned-rollback', 'misrouted', 'exposed', '503']),
  candidate: build,
});
const ROLLBACK_VERIFICATION = 'rollback verification';
const RECOVERY_VERIFICATION = 'recovery verification';
const CLEANUP = 'cleanup';
// Match the two independent run identifiers allocated by backup-restore-drill-main.
const runIdentity = z.object({
  project: z.string().regex(/^restore-drill-[0-9a-f]{16}$/),
  recoveryId: z.string().regex(/^[0-9a-f]{32}$/),
});
// Only database-scoped checkpoints from provinceRestoreFailure can select a local dump.
const databaseChecks = new Set([
  'preflight',
  'destination setup',
  'destination check',
  'archive restore',
  'tenant marker check',
  'transaction check',
  'stock reservation check',
  'shipment check',
  'purchase receipt check',
  'purchase fulfilment check',
  'payment reconciliation check',
  'insurance evidence check',
]);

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
const rollback = z.union([unavailable, failedRoute, planned]);
function rollbackInputs(province: z.infer<typeof rollback>): z.infer<typeof inputs> {
  const { recovery } = province;
  const candidate = 'replaced' in recovery ? recovery.replaced : recovery.rejected;
  if (province.candidateStatus === HEALTH_UNAVAILABLE)
    return { ...recovery, candidate, action: '503' };
  if (!('failedRoute' in province)) return { ...recovery, candidate, action: 'planned-rollback' };
  return {
    ...recovery,
    candidate,
    action: province.failedRoute === WAREHOUSES ? 'exposed' : 'misrouted',
  };
}
// Only successful cleanup releases this field. The strict rollback shapes above forbid it.
const restoreTarget = z.strictObject({ service: z.string(), database: z.string() });
const recommendation = {
  restartRecommendation: z.strictObject({
    scope: z.literal('isolated-rehearsal'),
    slot: z.literal('previous'),
    requiredRestores: z.array(restoreTarget),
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
  project: z.string().min(1).optional(),
  recoveryId: z.string().min(1).optional(),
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
  provinceInputs: z.never().optional(),
  provinceRecoveryInputs: z.never().optional(),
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

const cleanExit = successful.pick({
  cleanup: true,
  processGroups: true,
  orphanProcessGroups: true,
  reportWriteFailures: true,
});
// A signal after rollback can invalidate a run without an earlier execution error.
// Check the raw report because the failure envelope strips private diagnostics.
const interruptedExit = cleanExit.extend({
  ...runIdentity.shape,
  error: successful.shape.error,
});
// backup-restore-drill-main checkpoints the current check, then replaces it with
// a failure on an unsuccessful final write. Never forward private diagnostics.
const restoreCheck = z.strictObject({
  phase: z.string().refine((value) => value.trim().length > 0),
  database: z.string().min(1).optional(),
});
const unsuccessful = envelope.extend({
  passed: z.literal(false),
  signals: z.array(
    z.strictObject({ signal: z.enum(['SIGINT', 'SIGTERM', 'SIGHUP']), duringCleanup: z.boolean() }),
  ),
  // An interruption during cleanup may already have the rollback readback.
  province: rollback.optional(),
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
  provinceInputs: inputs.optional(),
  provinceRecoveryInputs: inputs.optional(),
  provinceFailure: restoreCheck.extend({ steps: z.array(z.string()).min(1) }),
});
const report = z.union([successful, checkpoint, failure]);

export type EvidenceSection = 'drill' | 'recovery' | 'restart';
export type PinComparison = 'invalid' | 'mismatch' | 'match';
export type DigestCheck = (expected: string) => PinComparison;
type PinChecks = {
  comparePreviousPin: DigestCheck;
  compareCandidatePin: DigestCheck;
};
type RestoreSet = {
  readonly requiredRestores: readonly Readonly<z.infer<typeof restoreTarget>>[];
};
export type StandaloneRollback = PinChecks &
  RestoreSet & {
    kind: z.infer<typeof standalone>['mode'];
    matchesRevision: (revision: string) => boolean;
    compareRollbackProfileDigest: DigestCheck;
  };
export type RollbackDifference =
  'scenario' | 'revision' | 'previousPin' | 'candidatePin' | 'source' | 'target';
type RestoreComparison = {
  differences: RollbackDifference[];
  missing: string[];
  extra: string[];
};
type BoundRestores = RestoreSet & {
  compareRollback: (rollback: StandaloneRollback) => RestoreComparison;
};
export type MatchedDrill = PinChecks &
  BoundRestores & {
    kind: 'planned' | 'misrouted' | 'exposed' | '503';
    compareCandidateProfileDigest: DigestCheck;
  };
export type DrillRecheck = {
  // A verification stop or a gap in report coverage requires the entire dump set.
  target: BackupTarget | null;
  accepts: (
    next: z.infer<typeof inputs>,
    attempt: Pick<z.infer<typeof envelope>, 'startedAt' | 'project' | 'recoveryId'>,
  ) => boolean;
};
export type DrillInspection =
  | MatchedDrill
  | { kind: 'unverified' }
  | { kind: 'mismatch'; compareManifest?: DigestCheck }
  | {
      kind: 'unfinished';
      recheck?: DrillRecheck;
      unreportedDatabases?: number;
      stoppedAtRecovery?: true;
      interruptedDuringCleanup?: true;
    }
  | (BoundRestores & {
      kind: 'incomplete';
      recheck?: DrillRecheck;
      missingOwners: TransactionOwner[];
      missing: { label: string; sections: EvidenceSection[] }[];
    });
export type BoundDrill = Extract<DrillInspection, BoundRestores>;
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
  const { revision } = recovery;
  return {
    kind: mode,
    requiredRestores,
    matchesRevision: (value) => value === revision,
    compareRollbackProfileDigest: digestCheck(candidate.profileDigest),
    comparePreviousPin: digestCheck(recovery.pin),
    compareCandidatePin: digestCheck(candidate.pin),
  };
}

function absentRestores(
  expected: RestoreSet['requiredRestores'],
  actual: RestoreSet['requiredRestores'],
): string[] {
  const databasesByService = new Map(actual.map(({ service, database }) => [service, database]));
  return expected
    .filter(({ service, database }) => databasesByService.get(service) !== database)
    .map(({ service }) => service);
}

// Only a versioned report bound to the selected manifest can compare against the
// independent fixture. Its comparison never supplies a build check or a dump match.
function bindRestores(
  requiredRestores: RestoreSet['requiredRestores'],
  { action, revision, pin, profileDigest, candidate }: z.infer<typeof inputs>,
): BoundRestores {
  return {
    requiredRestores,
    compareRollback(rollback): RestoreComparison {
      const differences: RollbackDifference[] = [];
      const scenario = rollback.kind === 'offline-rollback' ? 'planned-rollback' : 'misrouted';
      if (action !== scenario) differences.push('scenario');
      if (!rollback.matchesRevision(revision)) differences.push('revision');
      if (rollback.comparePreviousPin(pin) !== 'match') differences.push('previousPin');
      if (rollback.compareCandidatePin(candidate.pin) !== 'match') differences.push('candidatePin');
      if (profileDigest !== fixturePrevious) differences.push('source');
      if (rollback.compareRollbackProfileDigest(candidate.profileDigest) !== 'match')
        differences.push('target');
      return {
        differences,
        missing: absentRestores(rollback.requiredRestores, requiredRestores),
        extra: absentRestores(requiredRestores, rollback.requiredRestores),
      };
    },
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

function bindRecheck(
  requested: BackupTarget | null,
  recovery: z.infer<typeof inputs>,
  {
    project,
    recoveryId,
    finishedAt,
  }: Pick<z.infer<typeof successful>, 'project' | 'recoveryId' | 'finishedAt'>,
  previous?: DrillRecheck,
): DrillRecheck {
  // A subsequent attempt cannot narrow a full-set check or recycle an earlier run.
  const target = previous?.target === null ? null : requested;
  const endedAt = Date.parse(finishedAt);
  return {
    target,
    // Keep run identifiers and reviewed builds private. Coverage comes only from the new report.
    accepts: (next, attempt) =>
      runIdentity.safeParse(attempt).success &&
      Date.parse(attempt.startedAt) >= endedAt &&
      (!project || (!!attempt.project && attempt.project !== project)) &&
      (!recoveryId || (!!attempt.recoveryId && attempt.recoveryId !== recoveryId)) &&
      next.action === recovery.action &&
      next.dumpManifestSha256 === recovery.dumpManifestSha256 &&
      next.profileDigest === recovery.profileDigest &&
      next.revision === recovery.revision &&
      next.pin === recovery.pin &&
      next.candidate.pin === recovery.candidate.pin &&
      next.candidate.profileDigest === recovery.candidate.profileDigest &&
      (!previous || previous.accepts(next, attempt)),
  };
}

export function inspectDrillDetails(
  raw: string,
  manifestHash: string,
  source: string,
  services: readonly BackupTarget[],
  recheck?: DrillRecheck,
): DrillInspection {
  const unverified = { kind: 'unverified' } as const;
  const mismatch = { kind: 'mismatch' } as const;
  try {
    const value = readReport(raw);
    const parsed = report.safeParse(value);
    if (!parsed.success) return unverified;
    const { passed, province, startedAt, finishedAt, interrupted, signals } = parsed.data;
    if (finishedAt && Date.parse(finishedAt) < Date.parse(startedAt)) return unverified;
    if (interrupted !== undefined && interrupted !== Boolean(signals.length)) return unverified;
    const expected = new Map(services.map((target) => [databaseName(target), target]));
    if (!expected.size || expected.size !== services.length) return unverified;
    const { provinceFailure: failure, provinceInputs, provinceRecoveryInputs } = parsed.data;
    const stoppedAt = parsed.data.provinceCheck ?? failure;
    if (stoppedAt?.database && !expected.has(stoppedAt.database)) return mismatch;
    // A relabelled rollback, a database checkpoint or mixed evidence cannot bind recovery.
    if (
      provinceRecoveryInputs &&
      (provinceInputs || failure?.phase !== RECOVERY_VERIFICATION || failure.database !== undefined)
    )
      return unverified;
    // Early checkpoints have no dump binding. Never infer one from the current selection.
    const reviewed = provinceRecoveryInputs ?? provinceInputs;
    if (province && reviewed) return unverified;
    const recovery = province ? rollbackInputs(province) : reviewed;
    if (!recovery) return { kind: 'unfinished' };
    const { candidate } = recovery;
    if (
      recovery.profileDigest !== source ||
      candidate.profileDigest === source ||
      candidate.pin === recovery.pin ||
      candidate.revision !== recovery.revision ||
      (recheck && !recheck.accepts(recovery, parsed.data))
    )
      return mismatch;

    const requiredRestores = passed ? province.restartRecommendation.requiredRestores : [];
    if (
      requiredRestores.some(({ database, service }) => expected.get(database)?.service !== service)
    )
      return mismatch;
    const drillDatabases = province?.databases ?? recovery.databases;
    const coverage: { section: EvidenceSection; seen: Set<string> }[] = [];
    for (const [section, list] of [
      ['drill', drillDatabases],
      ['recovery', recovery.databases],
      ['restart', requiredRestores.map((row) => row.database)],
    ] as const) {
      const seen = new Set(list);
      if (seen.size !== list.length || list.some((db) => !expected.has(db))) return mismatch;
      coverage.push({ section, seen });
    }
    const missingOwners = missingTransactionOwners(services);
    if (recovery.dumpManifestSha256 !== manifestHash) {
      // Only offer another read for a local manifest mismatch. Never carry a replacement
      // across a stopped run's binding or expose the report's digest to the view.
      if (recheck || missingOwners.length) return mismatch;
      return { ...mismatch, compareManifest: digestCheck(recovery.dumpManifestSha256) };
    }
    if (!passed) {
      const { project, recoveryId } = parsed.data;
      const target =
        failure?.database && databaseChecks.has(failure.phase)
          ? expected.get(failure.database)
          : undefined;
      const stoppedVerification =
        (provinceRecoveryInputs !== undefined ||
          (failure?.phase === ROLLBACK_VERIFICATION &&
            failure.database === undefined &&
            provinceInputs !== undefined)) &&
        interrupted === false &&
        runIdentity.safeParse(parsed.data).success;
      const interruptedDuringCleanup =
        failure?.phase === CLEANUP &&
        failure.database === undefined &&
        province !== undefined &&
        interrupted === true &&
        signals.every(({ duringCleanup }) => duringCleanup);
      const exit = interruptedDuringCleanup ? interruptedExit : cleanExit;
      if (
        !finishedAt ||
        (!target && !stoppedVerification && !interruptedDuringCleanup) ||
        !exit.safeParse(value).success ||
        missingOwners.length
      )
        return { kind: 'unfinished' };

      // The planned inventory can be complete even when checks stopped early. Any
      // shorter list must follow the active plan exactly through the named failure.
      const partial = [drillDatabases, recovery.databases].filter(
        (list) => list.length < expected.size,
      );
      if (partial.length) {
        if (!target || !runIdentity.safeParse(parsed.data).success) return { kind: 'unfinished' };
        const prefix = services.slice(0, services.indexOf(target) + 1).map(databaseName);
        if (
          partial.some(
            (list) => list.length !== prefix.length || list.some((db, i) => db !== prefix[i]),
          )
        )
          return { kind: 'unfinished' };
      }
      return {
        kind: 'unfinished',
        ...(partial.length > 0 && { unreportedDatabases: expected.size - partial[0].length }),
        ...(provinceRecoveryInputs && { stoppedAtRecovery: true }),
        ...(interruptedDuringCleanup && { interruptedDuringCleanup: true }),
        recheck: bindRecheck(
          target ?? null,
          recovery,
          { project, recoveryId, finishedAt },
          recheck,
        ),
      };
    }

    // Only the active manifest supplies display names, after all lists have matched.
    const missing = [];
    for (const [database, { label }] of expected) {
      const sections = coverage
        .filter(({ seen }) => !seen.has(database))
        .map(({ section }) => section);
      if (sections.length) missing.push({ label, sections });
    }
    const restores = bindRestores(requiredRestores, recovery);
    if (missing.length || missingOwners.length) {
      const gaps = { kind: 'incomplete', missing, missingOwners, ...restores } as const;
      // Repeating a run cannot supply absent owners or prove freshness without both IDs.
      if (missingOwners.length || !runIdentity.safeParse(parsed.data).success) return gaps;
      return { ...gaps, recheck: bindRecheck(null, recovery, parsed.data, recheck) };
    }
    const checks = {
      comparePreviousPin: digestCheck(recovery.pin),
      compareCandidatePin: digestCheck(candidate.pin),
      compareCandidateProfileDigest: digestCheck(candidate.profileDigest),
    };
    return {
      kind: recovery.action === 'planned-rollback' ? 'planned' : recovery.action,
      ...restores,
      ...checks,
    };
  } catch {
    return unverified;
  }
}
