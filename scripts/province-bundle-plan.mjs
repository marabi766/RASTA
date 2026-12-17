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
import { databaseServiceStems, registeredDatabaseSettings } from './database-services.mjs';
import { profileDigest } from './province-start.mjs';
import { matchRestoreTargets } from './restore-targets.mjs';

const CHECK_RESTORE_TARGETS = '--check-restore-targets';
const CREATE_RESTORE_MANIFEST = '--create-restore-manifest';
const CHECK_RESTORE_MANIFEST = '--check-restore-manifest';
const RESTORE_MODES = [CHECK_RESTORE_TARGETS, CREATE_RESTORE_MANIFEST, CHECK_RESTORE_MANIFEST];
const MAX_RESTORE_BYTES = 64 * 1024;
const MANIFEST_FIELDS = ['profileDigest', 'targets'];

/**
 * @typedef {{
 *   modules: string[],
 *   services: string[],
 *   databaseSettings: {runtime: string[], migrator: string[]}
 * }} BundlePlan
 * @typedef {{profileDigest: string, targets: string[]}} RestoreManifest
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
  const plan = {
    modules: [...profile.modules].sort(),
    services,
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
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > MAX_RESTORE_BYTES) return '';
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * @param {string} raw
 * @param {string} digest
 * @returns {unknown}
 */
function manifestTargets(raw, digest) {
  const manifest = JSON.parse(raw);
  // JSON.parse collapses duplicate keys, including escaped spellings. Neither
  // valid field names, hex digests nor database names can contain a colon,
  // so every colon in a valid manifest must separate one required field.
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    raw.match(/:/g)?.length !== MANIFEST_FIELDS.length ||
    !MANIFEST_FIELDS.every((field) => Object.hasOwn(manifest, field)) ||
    manifest.profileDigest !== digest
  ) {
    throw new Error('Invalid restore manifest.');
  }
  return manifest.targets;
}

/**
 * @param {string[]} args
 * @returns {Promise<BundlePlan | RestoreManifest | {restoreTargets: ReturnType<typeof matchRestoreTargets>} | {error: string}>}
 */
async function run(args) {
  const [mode] = args;
  if (args.length > 1 || (args.length && !RESTORE_MODES.includes(mode)))
    return {
      error: `Expected RASTA_PROVINCE_PROFILE and no arguments or one of ${RESTORE_MODES.join(', ')}.`,
    };

  const selection = await prepareBundle(process.env);
  if ('error' in selection) return selection;
  if (!mode) return selection.plan;

  try {
    const raw = await readRestoreInput();
    const targets =
      mode === CHECK_RESTORE_MANIFEST ? manifestTargets(raw, selection.digest) : JSON.parse(raw);
    const restoreTargets = matchRestoreTargets(selection.plan.services, targets);
    if (mode === CREATE_RESTORE_MANIFEST) {
      return {
        profileDigest: selection.digest,
        targets: restoreTargets.map(({ database }) => database),
      };
    }
    return { restoreTargets };
  } catch {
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
