// After building @rasta/config, run `node scripts/province-bundle-plan.mjs`
// with RASTA_PROVINCE_PROFILE as in docs/province-profile.md. No .env file,
// credentials or running services are needed. Migrator settings belong only
// to provisioning and must never be supplied to the runtime services.
// For offline recovery preflight, pipe a JSON array of database names
// (e.g. "rasta_identity" for identity) to this command with --check-restore-targets.
// With the source profile, pipe the same array to --create-restore-manifest.
// Pipe its output to --check-restore-manifest with the destination profile
// to also check the province and modules.
// Keep the source manifest trusted independently. A digest is not a signature.
// Supply exactly the selected names, never URLs. No dump or restore is performed.
//
// To bind the actual bytes, use a dedicated, immutable directory containing
// exactly <database>.dump for each selected database. Use a direct path without
// symlinks or ".." components. With the source profile:
//   node scripts/province-bundle-plan.mjs --create-dump-manifest DIR < names.json
// Save stdout separately in trusted storage. At the destination, before restore:
//   node scripts/province-bundle-plan.mjs --check-dump-manifest DIR < trusted.json
// Keep the verified directory read-only through restore. Recreating the manifest
// from received dumps would defeat the check. Source labels must be trusted too.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { databaseServiceStems, registeredDatabaseSettings } from './database-services.mjs';
import { profileDigest } from './province-start.mjs';
import { matchRestoreTargets } from './restore-targets.mjs';

const CHECK_RESTORE_TARGETS = '--check-restore-targets';
const CREATE_RESTORE_MANIFEST = '--create-restore-manifest';
const CHECK_RESTORE_MANIFEST = '--check-restore-manifest';
const CREATE_DUMP_MANIFEST = '--create-dump-manifest';
const CHECK_DUMP_MANIFEST = '--check-dump-manifest';
const RESTORE_MODES = [CHECK_RESTORE_TARGETS, CREATE_RESTORE_MANIFEST, CHECK_RESTORE_MANIFEST];
const MAX_RESTORE_BYTES = 64 * 1024;
const DUMP_FIELDS = ['database', 'bytes', 'sha256'];
const INVALID_DUMPS = 'Invalid or mismatched restore dumps or manifest.';

/**
 * @typedef {{
 *   modules: string[],
 *   services: string[],
 *   notificationAssetSetting?: string,
 *   databaseSettings: {runtime: string[], migrator: string[]}
 * }} BundlePlan
 * @typedef {{profileDigest: string, targets: string[]}} RestoreManifest
 * @typedef {{database: string, bytes: number, sha256: string}} Dump
 * @typedef {{profileDigest: string, dumps: Dump[]}} DumpManifest
 * @typedef {ReturnType<typeof matchRestoreTargets>} RestoreTargets
 */

/**
 * @param {NodeJS.ProcessEnv} source
 * @param {() => string[]} readStems
 * @returns {Promise<BundlePlan | {error: string}>}
 */
export async function provinceBundlePlan(source, readStems = databaseServiceStems) {
  const selection = await prepareBundle(source, readStems);
  return 'error' in selection ? selection : selection.plan;
}

/**
 * @param {NodeJS.ProcessEnv} source
 * @param {() => string[]} readStems
 * @returns {Promise<{plan: BundlePlan, digest: string} | {error: string}>}
 */
export async function prepareBundle(source, readStems = databaseServiceStems) {
  // Root scripts have no workspace dependency on @rasta/config. Use its built
  // package entry point and keep import failures out of the CLI diagnostics.
  const config = await import('../packages/config/dist/index.js').catch(() => null);
  if (!config) return { error: 'Build @rasta/config before planning a province bundle.' };

  let profile;
  try {
    profile = config.loadProvinceProfile(source);
  } catch {
    return { error: 'Invalid or missing RASTA_PROVINCE_PROFILE.' };
  }

  const services = [...config.provinceServices(profile)].sort();
  const stems = services.map((name) => name.replaceAll('-', '_').toUpperCase());
  const owners = readStems();
  // Check before filtering. A missing or ambiguous owner must never turn
  // into a successful plan with fewer databases than selected services.
  const known = new Set(/** @type {readonly string[]} */ (config.DATABASE_SERVICES));
  for (const stem of stems) {
    if (!known.has(stem) || owners.filter((owner) => owner === stem).length !== 1) {
      return { error: 'Missing or ambiguous province database mapping.' };
    }
  }

  const settings = [...registeredDatabaseSettings(stems)].sort();
  const notificationAssetSetting = config.provinceNotificationAssetSetting(profile);
  const plan = {
    modules: [...profile.modules].sort(),
    services,
    ...(notificationAssetSetting ? { notificationAssetSetting } : {}),
    databaseSettings: {
      runtime: settings.filter((name) => !name.endsWith('_MIGRATOR')),
      migrator: settings.filter((name) => name.endsWith('_MIGRATOR')),
    },
  };
  return { plan, digest: profileDigest(profile) };
}

/** @returns {Promise<string>} */
async function readRestoreInput() {
  if (process.stdin.isTTY) return '';
  const input = Buffer.alloc(MAX_RESTORE_BYTES);
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > MAX_RESTORE_BYTES) return '';
    input.set(chunk, bytes - chunk.length);
  }
  return input.toString('utf8', 0, bytes);
}

/**
 * @param {string} raw
 * @param {string} digest
 * @param {'targets' | 'dumps'} field
 * @returns {unknown[]}
 */
function manifestEntries(raw, digest, field) {
  const manifest = JSON.parse(raw);
  const entries = manifest?.[field];
  // JSON.parse collapses duplicate keys, including escaped spellings. Neither
  // valid field names, hex digests nor database names can contain a colon,
  // so every colon in a valid manifest must separate one required field.
  if (
    !Array.isArray(entries) ||
    !Object.hasOwn(manifest, field) ||
    !Object.hasOwn(manifest, 'profileDigest') ||
    raw.match(/:/g)?.length !== 2 + (field === 'dumps' ? entries.length * DUMP_FIELDS.length : 0) ||
    manifest.profileDigest !== digest
  ) {
    throw new Error('Invalid restore manifest.');
  }
  return entries;
}

/**
 * @param {unknown} entry
 * @returns {Dump}
 */
function parseDump(entry) {
  const dump = /** @type {Dump} */ (entry);
  if (
    !dump ||
    !DUMP_FIELDS.every((field) => Object.hasOwn(dump, field)) ||
    typeof dump.database !== 'string' ||
    !Number.isSafeInteger(dump.bytes) ||
    dump.bytes <= 0 ||
    typeof dump.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(dump.sha256)
  )
    throw new Error(INVALID_DUMPS);
  return dump;
}

/**
 * @param {string} path
 * @param {string} database
 * @param {Dump | undefined} expected
 * @returns {Promise<Dump>}
 */
async function hashDump(path, database, expected) {
  const initial = await lstat(path, { bigint: true });
  const bytes = Number(initial.size);
  if (
    !initial.isFile() ||
    initial.nlink !== 1n ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    (expected && expected.bytes !== bytes)
  )
    throw new Error(INVALID_DUMPS);

  // Avoid following a substituted link or blocking on a FIFO. Stream a bounded
  // range from one descriptor, checking its identity and the final directory entry.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    /** @param {import('node:fs').BigIntStats} stat */
    const unchanged = (stat) =>
      stat.dev === initial.dev &&
      stat.ino === initial.ino &&
      stat.ctimeNs === initial.ctimeNs &&
      stat.size === initial.size;
    if (!unchanged(await file.stat({ bigint: true }))) throw new Error(INVALID_DUMPS);
    const hash = createHash('sha256');
    let read = 0;
    for await (const chunk of file.createReadStream({ autoClose: false, end: bytes - 1 })) {
      hash.update(chunk);
      read += chunk.length;
    }
    const sha256 = hash.digest('hex');
    if (
      read !== bytes ||
      !unchanged(await lstat(path, { bigint: true })) ||
      (expected && expected.sha256 !== sha256)
    )
      throw new Error(INVALID_DUMPS);
    return { database, bytes, sha256 };
  } finally {
    await file.close();
  }
}

/**
 * @param {string} directory
 * @param {string} raw
 * @param {string} digest
 * @param {string[]} services
 * @param {boolean} verify
 * @returns {Promise<DumpManifest | {restoreTargets: RestoreTargets}>}
 */
async function inspectDumps(directory, raw, digest, services, verify) {
  const expected = verify ? manifestEntries(raw, digest, 'dumps').map(parseDump) : undefined;
  const names = expected ? expected.map(({ database }) => database) : JSON.parse(raw);
  const restoreTargets = matchRestoreTargets(services, names);
  // Derive every filename from the validated plan, never from supplied paths.
  // Resolving ".." lexically across a link can select a different directory
  // from the one a subsequent restore opens.
  if (directory.split(sep).includes('..')) throw new Error(INVALID_DUMPS);
  const root = resolve(directory);
  if ((await realpath(root)) !== root || (await readdir(root)).length !== restoreTargets.length)
    throw new Error(INVALID_DUMPS);
  const dumps = [];
  for (const { database } of restoreTargets) {
    const reference = expected?.find((dump) => dump.database === database);
    if (verify && !reference) throw new Error(INVALID_DUMPS);
    dumps.push(await hashDump(join(root, database + '.dump'), database, reference));
  }
  return verify ? { restoreTargets } : { profileDigest: digest, dumps };
}

/**
 * @param {string[]} args
 * @returns {Promise<BundlePlan | RestoreManifest | DumpManifest | {restoreTargets: RestoreTargets} | {error: string}>}
 */
async function run(args) {
  const [mode, directory] = args;
  const dumpMode = mode === CREATE_DUMP_MANIFEST || mode === CHECK_DUMP_MANIFEST;
  if (
    dumpMode
      ? args.length !== 2 || !directory || directory.startsWith('--')
      : args.length > 1 || (args.length && !RESTORE_MODES.includes(mode))
  )
    return {
      error: `Expected RASTA_PROVINCE_PROFILE and no arguments or one of ${RESTORE_MODES.join(', ')}, ${CREATE_DUMP_MANIFEST} DIR, ${CHECK_DUMP_MANIFEST} DIR.`,
    };

  const selection = await prepareBundle(process.env);
  if ('error' in selection) return selection;
  if (!mode) return selection.plan;

  try {
    const raw = await readRestoreInput();
    if (dumpMode) {
      return await inspectDumps(
        directory,
        raw,
        selection.digest,
        selection.plan.services,
        mode === CHECK_DUMP_MANIFEST,
      );
    }
    const targets =
      mode === CHECK_RESTORE_MANIFEST
        ? manifestEntries(raw, selection.digest, 'targets')
        : JSON.parse(raw);
    const restoreTargets = matchRestoreTargets(selection.plan.services, targets);
    if (mode === CREATE_RESTORE_MANIFEST) {
      return {
        profileDigest: selection.digest,
        targets: restoreTargets.map(({ database }) => database),
      };
    }
    return { restoreTargets };
  } catch {
    if (dumpMode) return { error: INVALID_DUMPS };
    // JSON parser diagnostics may include the supplied credentials.
    return {
      error:
        mode === CHECK_RESTORE_MANIFEST
          ? 'Invalid or mismatched restore manifest.'
          : 'Invalid or mismatched restore targets.',
    };
  }
}

if (import.meta.main) {
  const result = await run(process.argv.slice(2)).catch(() => ({
    error: 'Province bundle planning failed.',
  }));
  if ('error' in result) {
    process.stderr.write(`${result.error}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
}
