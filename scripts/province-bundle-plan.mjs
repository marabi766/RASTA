// After building @rasta/config, run `node scripts/province-bundle-plan.mjs`
// with RASTA_PROVINCE_PROFILE as in docs/province-profile.md. No .env file,
// credentials or running services are needed. Migrator settings belong only
// to provisioning and must never be supplied to the runtime services.
// For offline recovery preflight, pipe a JSON array of database names
// (e.g. "rasta_identity" for identity) to this command with --check-restore-targets.
// Supply exactly the selected names, never URLs. No dump or restore is performed.
import { databaseServiceStems, registeredDatabaseSettings } from './database-services.mjs';

const CHECK_RESTORE_TARGETS = '--check-restore-targets';
const MAX_TARGET_BYTES = 64 * 1024;

/**
 * @typedef {{
 *   modules: string[],
 *   services: string[],
 *   databaseSettings: {runtime: string[], migrator: string[]}
 * }} BundlePlan
 */

/**
 * @param {NodeJS.ProcessEnv} source
 * @param {() => string[]} readStems
 * @returns {Promise<BundlePlan | {error: string}>}
 */
export async function provinceBundlePlan(source, readStems = databaseServiceStems) {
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
  return {
    modules: [...profile.modules].sort(),
    services,
    databaseSettings: {
      runtime: settings.filter((name) => !name.endsWith('_MIGRATOR')),
      migrator: settings.filter((name) => name.endsWith('_MIGRATOR')),
    },
  };
}

/** @returns {Promise<unknown>} */
async function readRestoreTargets() {
  if (process.stdin.isTTY) return null;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > MAX_TARGET_BYTES) return null;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * @param {string[]} args
 * @returns {Promise<BundlePlan | {restoreTargets: {service: string, database: string}[]} | {error: string}>}
 */
async function run(args) {
  if (args.length && (args.length !== 1 || args[0] !== CHECK_RESTORE_TARGETS))
    return {
      error: 'Expected RASTA_PROVINCE_PROFILE and no arguments or --check-restore-targets.',
    };

  const plan = await provinceBundlePlan(process.env);
  if ('error' in plan || !args.length) return plan;

  const { matchRestoreTargets } = await import('./backup-restore-drill-lib.mjs');
  try {
    return { restoreTargets: matchRestoreTargets(plan.services, await readRestoreTargets()) };
  } catch {
    // JSON parser diagnostics may include the supplied credentials.
    return { error: 'Invalid or mismatched restore targets.' };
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
