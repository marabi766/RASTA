// @ts-check
// node scripts/province-change-plan.mjs < rasta-province-change.json
// For a rollback backup check, also set RASTA_PROVINCE_TRUSTED_MANIFESTS to
// the private operator directory containing the current bundle planner's original
// restore-manifest.json and dump-manifest.json, and RASTA_PROVINCE_DUMPS to the
// separate immutable dump directory. Never take these paths from the proposal.
// Verification covers selection and bytes only, not provenance, age or a restore.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { assertPrivateDirectory } from './backup-restore-drill-recovery.mjs';
import { prepareBundle } from './province-bundle-plan.mjs';
import { matchRestoreTargets } from './restore-targets.mjs';

const FORMAT = 'province-change-v1';
const LIMIT = 4096;
const MANIFEST_LIMIT = 64 * 1024;
const DUMP_FIELDS = ['database', 'bytes', 'sha256'];
const GROUP_OR_OTHER_WRITE = 0o022n;
const invalid = 'Invalid province change proposal.';
const stale = 'The proposal does not match this deployment selection.';
const invalidBackup = 'Invalid or mismatched current province backup.';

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
    const hash = dump && createHash('sha256');
    const chunks = [];
    let read = 0;
    for await (const chunk of file.createReadStream({ autoClose: false, end: size - 1 })) {
      read += chunk.length;
      if (hash) hash.update(chunk);
      else chunks.push(chunk);
    }
    if (
      read !== size ||
      !unchanged(await lstat(path, { bigint: true })) ||
      (hash && hash.digest('hex') !== dump?.sha256)
    )
      throw new Error(invalidBackup);
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await file.close();
  }
}

/**
 * @param {NodeJS.ProcessEnv} source
 * @param {string} digest
 * @param {string[]} services
 * @returns {Promise<'unchecked' | 'verified'>}
 */
async function checkBackup(source, digest, services) {
  const trusted = source.RASTA_PROVINCE_TRUSTED_MANIFESTS;
  const directory = source.RASTA_PROVINCE_DUMPS;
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
  // Only names derived from the current plan can become paths. This includes
  // retiring databases and excludes those still to be provisioned.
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
export async function checkProvinceChange(raw, source) {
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
  const before = await prepareBundle(source);
  if ('error' in before) return before;
  if (before.digest !== input.source) return { error: stale };
  const current = JSON.parse(source.RASTA_PROVINCE_PROFILE ?? '');
  const after = await prepareBundle({
    RASTA_PROVINCE_PROFILE: JSON.stringify({
      provinceId: current.provinceId,
      modules: input.modules,
    }),
  });
  if ('error' in after || after.digest === before.digest) return { error: invalid };
  const prior = before.plan;
  const target = after.plan;
  const start = target.services.filter((name) => !prior.services.includes(name));
  const retireCandidates = prior.services.filter((name) => !target.services.includes(name));
  const rollbackBackup = await checkBackup(source, before.digest, prior.services).catch(() => null);
  if (!rollbackBackup) return { error: invalidBackup };
  return {
    kind: 'change-preview',
    enable: target.modules.filter((key) => !prior.modules.includes(key)),
    disable: prior.modules.filter((key) => !target.modules.includes(key)),
    start,
    retireCandidates,
    databases: {
      retained: databaseNames(prior.services.filter((name) => target.services.includes(name))),
      newlyRequired: databaseNames(start),
      retiring: databaseNames(retireCandidates),
    },
    rollbackBackup,
    target,
  };
}

async function cli() {
  if (process.argv.length !== 2 || process.stdin.isTTY) return { error: invalid };
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > LIMIT) return { error: invalid };
    chunks.push(chunk);
  }
  return checkProvinceChange(Buffer.concat(chunks).toString('utf8'), process.env);
}
if (import.meta.main) {
  const result = await cli().catch(() => ({ error: invalid }));
  if ('error' in result) {
    process.stderr.write(result.error + '\n');
    process.exitCode = 1;
  } else {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  }
}
