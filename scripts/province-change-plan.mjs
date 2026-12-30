// @ts-check
// node scripts/province-change-plan.mjs < rasta-province-change.json
// For a rollback backup check, also set RASTA_PROVINCE_TRUSTED_MANIFESTS to
// the private operator directory containing the current bundle planner's original
// restore-manifest.json and dump-manifest.json, and RASTA_PROVINCE_DUMPS to the
// separate immutable dump directory. Never take these paths from the proposal.
// Verification covers selection and bytes only, not provenance, age or a restore.
//
// All exports require the current backup paths above. Use private storage
// and keep stdout only on exit 0. Exported profiles include the province ID.
// RASTA_PROVINCE_CHANGE_OUTPUT=forward node scripts/province-change-plan.mjs < change.json > target-profile.json
// Set RASTA_PROVINCE_PROFILE to the file contents for the bundle planner.
// Save the target evidence from the same proposal before changing the profile.
// RASTA_PROVINCE_CHANGE_OUTPUT=evidence node scripts/province-change-plan.mjs < change.json > evidence.json
// Compare it with the active profile later, without a backup or an import.
// RASTA_PROVINCE_CHANGE_OUTPUT=verify node scripts/province-change-plan.mjs < evidence.json
//
// Save the reverse proposal separately.
// RASTA_PROVINCE_CHANGE_OUTPUT=reverse node scripts/province-change-plan.mjs < change.json > reverse.json
// Before considering rollback, review reverse.json with the normal command
// against the upgraded profile and its own backup.
// Set RASTA_PROVINCE_REVERSE_REVIEW to the local review of the exact reverse
// plan and destination dumps. Pass the reviewed reverse.json through unchanged.
// Set RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS and RASTA_PROVINCE_ORIGINAL_DUMPS
// to the pre-upgrade backup paths.
// RASTA_PROVINCE_CHANGE_OUTPUT=previous node scripts/province-change-plan.mjs < reverse.json > previous-profile.json
// This only exports configuration. It cannot restore services or data.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { assertPrivateDirectory } from './backup-restore-drill-recovery.mjs';
import { prepareBundle } from './province-bundle-plan.mjs';
import { matchRestoreTargets } from './restore-targets.mjs';

const FORMAT = 'province-change-v1';
const EVIDENCE_FORMAT = 'province-change-evidence-v1';
const FORWARD_OUTPUT = 'forward';
const EVIDENCE_OUTPUT = 'evidence';
const VERIFY_OUTPUT = 'verify';
const REVERSE_OUTPUT = 'reverse';
const PREVIOUS_OUTPUT = 'previous';
const OUTPUTS = [FORWARD_OUTPUT, EVIDENCE_OUTPUT, VERIFY_OUTPUT, REVERSE_OUTPUT, PREVIOUS_OUTPUT];
const LIMIT = 4096;
const MANIFEST_LIMIT = 64 * 1024;
const DUMP_FIELDS = ['database', 'bytes', 'sha256'];
const GROUP_OR_OTHER_WRITE = 0o022n;
const invalid = 'Invalid province change proposal.';
const stale = 'The proposal does not match this deployment selection.';
const mismatch = 'Change evidence does not match the active province profile.';
const invalidBackup = 'Invalid or mismatched current province backup.';
const invalidOriginalBackup = 'Invalid or mismatched original province backup.';
// Keep recovery hints independent of private paths, environment values and filesystem errors.
const BACKUP_RECOVERY = new Map([
  [
    invalidBackup,
    'Point RASTA_PROVINCE_TRUSTED_MANIFESTS and RASTA_PROVINCE_DUMPS to the trusted manifests and matching dumps for the active profile. Rerun the same command to recheck the current backup.',
  ],
  [
    invalidOriginalBackup,
    'Point RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS and RASTA_PROVINCE_ORIGINAL_DUMPS to the preserved pre-upgrade manifests and dumps. Keep the dump directories separate. Rerun with RASTA_PROVINCE_CHANGE_OUTPUT=previous to recheck both backups.',
  ],
]);

/**
 * Read a bounded manifest or stream exactly the declared dump bytes. Reject
 * links, special files and replacements, including changes during hashing.
 * @param {string} path
 * @param {{bytes: number, sha256: string}} [dump]
 * @returns {Promise<string>}
 */
async function checkFile(path, dump) {
  const stat = await lstat(path, { bigint: true });
  const size = Number(stat.size);
  if (!stat.isFile() || stat.nlink !== 1n || !Number.isSafeInteger(size) || size <= 0)
    throw new Error(invalidBackup);
  if (dump) {
    if (
      size !== dump.bytes ||
      typeof dump.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(dump.sha256)
    )
      throw new Error(invalidBackup);
  } else if (
    size > MANIFEST_LIMIT ||
    (stat.uid !== 0n && Number(stat.uid) !== process.getuid?.()) ||
    stat.mode & GROUP_OR_OTHER_WRITE
  )
    throw new Error(invalidBackup);

  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    /** @param {import('node:fs').BigIntStats} current */
    const unchanged = (current) =>
      current.dev === stat.dev &&
      current.ino === stat.ino &&
      current.ctimeNs === stat.ctimeNs &&
      current.size === stat.size;
    if (!unchanged(await file.stat({ bigint: true }))) throw new Error(invalidBackup);
    const sink = dump ? { hash: createHash('sha256') } : { manifest: Buffer.alloc(size) };
    let read = 0;
    for await (const chunk of file.createReadStream({ autoClose: false, end: size - 1 })) {
      read += chunk.length;
      if (sink.hash) sink.hash.update(chunk);
      else sink.manifest.set(chunk, read - chunk.length);
    }
    if (
      read !== size ||
      !unchanged(await lstat(path, { bigint: true })) ||
      (sink.hash && sink.hash.digest('hex') !== dump?.sha256)
    )
      throw new Error(invalidBackup);
    return sink.manifest?.toString('utf8', 0, read) ?? '';
  } finally {
    await file.close();
  }
}

/** @typedef {'unchecked' | 'verified'} BackupStatus */

/**
 * @param {string | undefined} trusted
 * @param {string | undefined} directory
 * @param {{digest: string, plan: {services: string[]}}} bundle
 * @returns {Promise<BackupStatus>}
 */
async function checkBackup(trusted, directory, bundle) {
  const {
    digest,
    plan: { services },
  } = bundle;
  if (trusted === undefined && directory === undefined) return 'unchecked';
  if (
    !trusted?.trim() ||
    !directory?.trim() ||
    [trusted, directory].some((path) => path.split(sep).includes('..'))
  )
    throw new Error(invalidBackup);
  const root = resolve(directory);
  const manifests = assertPrivateDirectory(trusted, { what: 'manifest' });
  if (
    manifests !== resolve(trusted) ||
    (await realpath(root)) !== root ||
    manifests === root ||
    manifests.startsWith(root + sep) ||
    root.startsWith(manifests + sep) ||
    (await readdir(root)).length !== services.length
  )
    throw new Error(invalidBackup);

  const restoreRaw = await checkFile(join(manifests, 'restore-manifest.json'));
  const dumpRaw = await checkFile(join(manifests, 'dump-manifest.json'));
  const restore = JSON.parse(restoreRaw);
  const backup = JSON.parse(dumpRaw);
  // As in province-bundle-plan, count separators before trusting JSON.parse:
  // no valid value contains a colon, and shadowed keys would add separators.
  if (
    !Object.hasOwn(restore, 'profileDigest') ||
    !Object.hasOwn(backup, 'profileDigest') ||
    !Object.hasOwn(restore, 'targets') ||
    !Object.hasOwn(backup, 'dumps') ||
    restore.profileDigest !== digest ||
    backup.profileDigest !== digest ||
    restoreRaw.match(/:/g)?.length !== 2 ||
    dumpRaw.match(/:/g)?.length !== 2 + DUMP_FIELDS.length * services.length ||
    !Array.isArray(backup.dumps) ||
    backup.dumps.length !== services.length
  )
    throw new Error(invalidBackup);
  const targets = matchRestoreTargets(services, restore.targets);
  /** @type {Map<string, { bytes: number, sha256: string }>} */
  const dumps = new Map();
  for (const dump of backup.dumps) {
    if (!DUMP_FIELDS.every((key) => Object.hasOwn(dump, key))) throw new Error(invalidBackup);
    dumps.set(dump.database, dump);
  }
  // Only names derived from this backup's own bundle can become paths.
  for (const { database } of targets) {
    const dump = dumps.get(database);
    if (!dump) throw new Error(invalidBackup);
    await checkFile(join(root, database + '.dump'), dump);
  }
  return 'verified';
}

/** @param {string[]} services */
function databaseNames(services) {
  return services.map((name) => 'rasta_' + name.replaceAll('-', '_'));
}

/**
 * @param {string} raw
 * @param {NodeJS.ProcessEnv} source
 */
async function validateChange(raw, source) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > LIMIT) return { error: invalid };
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return { error: invalid };
  }
  // Only accept the exact exported envelope. This also rejects duplicate JSON
  // fields, non-canonical escapes, extra keys and reordered/duplicated modules.
  if (
    !input ||
    input.format !== FORMAT ||
    typeof input.source !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.source) ||
    !Array.isArray(input.modules) ||
    input.modules.some((/** @type {unknown} */ value) => typeof value !== 'string') ||
    raw.trim() !==
      JSON.stringify({ format: FORMAT, source: input.source, modules: [...input.modules].sort() })
  )
    return { error: invalid };
  const profile = source.RASTA_PROVINCE_PROFILE;
  const before = await prepareBundle({ RASTA_PROVINCE_PROFILE: profile });
  if ('error' in before) return before;
  if (before.digest !== input.source) return { error: stale };
  const current = JSON.parse(profile ?? '');
  const targetProfile = {
    RASTA_PROVINCE_PROFILE: JSON.stringify({
      provinceId: current.provinceId,
      modules: input.modules,
    }),
  };
  const after = await prepareBundle(targetProfile);
  if ('error' in after || after.digest === before.digest) return { error: invalid };
  const rollbackBackup = await checkBackup(
    source.RASTA_PROVINCE_TRUSTED_MANIFESTS,
    source.RASTA_PROVINCE_DUMPS,
    before,
  ).catch(() => null);
  if (!rollbackBackup) return { error: invalidBackup };
  return { before, after, targetProfile, rollbackBackup };
}

/**
 * @param {string} raw
 * @param {NodeJS.ProcessEnv} source
 */
async function validateExport(raw, source) {
  const change = await validateChange(raw, source);
  if ('error' in change) return change;
  if (change.rollbackBackup !== 'verified') return { error: invalidBackup };
  return change;
}

/**
 * @param {string} raw
 * @param {NodeJS.ProcessEnv} source
 * @returns {Promise<{profile: string} | {error: string}>}
 */
export async function createForwardProfile(raw, source) {
  const change = await validateExport(raw, source);
  if ('error' in change) return change;
  // Return the exact JSON used by prepareBundle, never the operator environment.
  return { profile: change.targetProfile.RASTA_PROVINCE_PROFILE };
}

/** @param {{digest: string, plan: {modules: readonly string[]}}} target */
function encodeEvidence(target) {
  return JSON.stringify({
    format: EVIDENCE_FORMAT,
    targetDigest: target.digest,
    modules: target.plan.modules,
  });
}

/**
 * @param {string} raw
 * @param {NodeJS.ProcessEnv} source
 * @returns {Promise<{evidence: string} | {error: string}>}
 */
export async function createChangeEvidence(raw, source) {
  const change = await validateExport(raw, source);
  if ('error' in change) return change;
  return { evidence: encodeEvidence(change.after) };
}

/**
 * @param {string} raw
 * @param {NodeJS.ProcessEnv} source
 * @returns {Promise<{kind: 'active-profile-match'} | {error: string}>}
 */
export async function verifyChangeEvidence(raw, source) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > LIMIT) return { error: mismatch };
  try {
    if (JSON.parse(raw)?.format !== EVIDENCE_FORMAT) return { error: mismatch };
  } catch {
    return { error: mismatch };
  }
  const active = await prepareBundle({ RASTA_PROVINCE_PROFILE: source.RASTA_PROVINCE_PROFILE });
  if ('error' in active) return active;
  // Compare the entire canonical envelope. Never derive the expected digest or
  // the module list from the file being checked.
  if (raw.trim() !== encodeEvidence(active)) return { error: mismatch };
  return { kind: 'active-profile-match' };
}

/**
 * @param {string} raw
 * @param {NodeJS.ProcessEnv} source
 * @returns {Promise<{selection: string} | {error: string}>}
 */
export async function createReverseSelection(raw, source) {
  const change = await validateExport(raw, source);
  if ('error' in change) return change;
  const { before, after, targetProfile } = change;

  const selection = JSON.stringify({
    format: FORMAT,
    source: after.digest,
    modules: before.plan.modules,
  });
  // Validate the exact bytes as a proposal from the upgraded selection. The
  // current dumps cover the original profile only, never the upgraded one.
  const reverse = await validateChange(selection, targetProfile);
  if ('error' in reverse || reverse.after.digest !== before.digest) return { error: invalid };
  return { selection };
}

/**
 * Bind the reverse proposal to the upgraded deployment and its destination
 * to the operator's original backup, even when both service lists coincide.
 * @param {string} raw
 * @param {NodeJS.ProcessEnv} source
 * @returns {Promise<{profile: string} | {error: string}>}
 */
export async function createPreviousProfile(raw, source) {
  const change = await validateExport(raw, source);
  if ('error' in change) return change;
  const currentDumps = source.RASTA_PROVINCE_DUMPS;
  const originalDumps = source.RASTA_PROVINCE_ORIGINAL_DUMPS;
  if (currentDumps && originalDumps && resolve(currentDumps) === resolve(originalDumps))
    return { error: invalidOriginalBackup };
  const originalBackup = await checkBackup(
    source.RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS,
    originalDumps,
    change.after,
  ).catch(() => null);
  if (originalBackup !== 'verified') return { error: invalidOriginalBackup };
  return { profile: change.targetProfile.RASTA_PROVINCE_PROFILE };
}

/**
 * @param {string} raw
 * @param {NodeJS.ProcessEnv} source
 * @returns {Promise<ReturnType<typeof changePreview> | {error: string}>}
 */
export async function checkProvinceChange(raw, source) {
  const change = await validateChange(raw, source);
  if ('error' in change) return change;
  return changePreview(change.before.plan, change.after.plan, change.rollbackBackup);
}

/**
 * @param {import('./province-bundle-plan.mjs').BundlePlan} prior
 * @param {import('./province-bundle-plan.mjs').BundlePlan} target
 * @param {BackupStatus} rollbackBackup
 */
function changePreview(prior, target, rollbackBackup) {
  const start = target.services.filter((name) => !prior.services.includes(name));
  const retireCandidates = prior.services.filter((name) => !target.services.includes(name));
  const databases = {
    retained: databaseNames(prior.services.filter((name) => target.services.includes(name))),
    newlyRequired: databaseNames(start),
    retiring: databaseNames(retireCandidates),
  };
  // Service membership says nothing about physical existence. A reverse proposal
  // can require databases that still hold data from before the change.
  const operatorActions = /** @type {const} */ ([
    {
      action: 'protect-in-place',
      databases: databases.retained,
      onRollback: 'reuse-compatible-live-data',
    },
    {
      action: 'prepare-without-overwrite',
      databases: databases.newlyRequired,
      onRollback: 'preserve-target-data',
    },
    {
      action:
        rollbackBackup === 'verified'
          ? 'review-retirement-after-cutover'
          : 'hold-for-verified-backup',
      databases: databases.retiring,
      onRollback: 'validate-preserved-data-before-reuse',
    },
  ]).filter((step) => step.databases.length > 0);
  return /** @type {const} */ ({
    kind: 'change-preview',
    enable: target.modules.filter((key) => !prior.modules.includes(key)),
    disable: prior.modules.filter((key) => !target.modules.includes(key)),
    start,
    retireCandidates,
    databases,
    operatorActions,
    rollbackBackup,
    rollbackPrerequisites: {
      beforeChange: ['verify-current-backup', 'retain-current-bundle', 'save-reverse-proposal'],
      beforeRollback: ['verify-independent-target-backup', 'recheck-original-backup'],
    },
    target,
  });
}

/**
 * The review guard can refuse while pinning inputs, before the planner can
 * identify a missing current backup. Diagnose paths only, never open dumps
 * or retry an export after a refusal.
 * @param {NodeJS.ProcessEnv} source
 * @returns {Promise<boolean>}
 */
async function missingCurrentInputs(source) {
  const trusted = source.RASTA_PROVINCE_TRUSTED_MANIFESTS;
  const directory = source.RASTA_PROVINCE_DUMPS;
  if (!trusted?.trim() || !directory?.trim()) return true;
  const active = await prepareBundle({ RASTA_PROVINCE_PROFILE: source.RASTA_PROVINCE_PROFILE });
  if ('error' in active) return false;
  for (const root of [trusted, directory]) {
    if (root.split(sep).includes('..') || (await realpath(root)) !== resolve(root)) return true;
  }
  const files = [
    join(trusted, 'restore-manifest.json'),
    join(trusted, 'dump-manifest.json'),
    ...databaseNames(active.plan.services).map((name) => join(directory, name + '.dump')),
  ];
  for (const file of files) {
    if (!(await lstat(file)).isFile()) return true;
  }
  return false;
}

async function cli() {
  if (process.argv.length !== 2 || process.stdin.isTTY) return { error: invalid };
  const output = process.env.RASTA_PROVINCE_CHANGE_OUTPUT;
  if (output !== undefined && !OUTPUTS.includes(output)) return { error: invalid };
  const input = Buffer.alloc(LIMIT);
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > LIMIT) return { error: invalid };
    input.set(chunk, bytes - chunk.length);
  }
  const raw = input.toString('utf8', 0, bytes);
  if (output === FORWARD_OUTPUT) return createForwardProfile(raw, process.env);
  if (output === EVIDENCE_OUTPUT) return createChangeEvidence(raw, process.env);
  if (output === VERIFY_OUTPUT) return verifyChangeEvidence(raw, process.env);
  if (output === REVERSE_OUTPUT) return createReverseSelection(raw, process.env);
  if (output === PREVIOUS_OUTPUT) {
    const { createReviewedPreviousProfile } = await import('./province-offline-recovery.mjs');
    const reviewed = await createReviewedPreviousProfile(raw, process.env, createPreviousProfile);
    if (
      'error' in reviewed &&
      process.env.RASTA_PROVINCE_REVERSE_REVIEW?.trim() &&
      (await missingCurrentInputs(process.env).catch(() => true))
    )
      return { error: invalidBackup };
    return reviewed;
  }
  return checkProvinceChange(raw, process.env);
}
if (import.meta.main) {
  const result = await cli().catch(() => ({ error: invalid }));
  if ('error' in result) {
    process.stderr.write(result.error + '\n');
    const recovery = BACKUP_RECOVERY.get(result.error);
    if (recovery) process.stderr.write(recovery + '\n');
    process.exitCode = 1;
  } else if ('profile' in result) {
    process.stdout.write(result.profile + '\n');
  } else if ('selection' in result) {
    // The review binds the exact bytes redirected to reverse.json.
    process.stdout.write(result.selection);
  } else if ('evidence' in result) {
    process.stdout.write(result.evidence + '\n');
  } else {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  }
}
