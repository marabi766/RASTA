// After building @rasta/config, run `node scripts/province-bundle-plan.mjs`
// with RASTA_PROVINCE_PROFILE as in docs/province-profile.md. No .env file,
// credentials or running services are needed. Migrator settings belong only
// to provisioning and must never be supplied to the runtime services.
import { databaseServiceStems, registeredDatabaseSettings } from './database-services.mjs';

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

if (import.meta.main) {
  const plan =
    process.argv.length > 2
      ? { error: 'Expected RASTA_PROVINCE_PROFILE and no arguments.' }
      : await provinceBundlePlan(process.env).catch(() => ({
          error: 'Province bundle planning failed.',
        }));
  if ('error' in plan) {
    process.stderr.write(`${plan.error}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  }
}
