// Copied beside each application's production entry point.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const WEB_PACKAGE = '@rasta/web';
const DATABASE_PREFIX = 'DATABASE_URL_';
const TARGET_PARAMETERS = new Set([
  'user',
  'database',
  'dbname',
  'db',
  'service',
  'host',
  'hostaddr',
  'port',
]);

/**
 * @param {{provinceId: string, modules: readonly string[]}} profile
 * @returns {string}
 */
export function profileDigest(profile) {
  const canonical = JSON.stringify([profile.provinceId, [...profile.modules].sort()]);
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * @param {string} packageName
 * @param {ReadonlySet<string>} services
 * @returns {string | null}
 */
function runtimeDatabaseSetting(packageName, services) {
  if (packageName === WEB_PACKAGE || packageName === '@rasta/api-gateway') return null;
  for (const service of services) {
    if (packageName === '@rasta/' + service + '-service') {
      return DATABASE_PREFIX + service.replaceAll('-', '_').toUpperCase();
    }
  }
  throw new Error('Unexpected province application.');
}

/**
 * @param {typeof import('../packages/config/dist/index.js')} config
 * @param {string} packageName
 * @param {{digest: string, databaseSetting: string | null}} selection
 * @param {NodeJS.ProcessEnv} env
 * @returns {void}
 */
function checkRuntime(config, packageName, selection, env) {
  config.assertNoMigratorCredentials(env);
  const profile = config.loadProvinceProfile(env);
  if (profileDigest(profile) !== selection.digest) {
    throw new Error('Province profile mismatch.');
  }

  // Selection metadata must agree with the package, never grant it database access.
  const own = runtimeDatabaseSetting(packageName, config.provinceServices(profile));
  if (selection.databaseSetting !== own) throw new Error('Unexpected database setting.');
  if (packageName === '@rasta/marketplace-service') {
    // The internal client supplies the path. Do not let a query or fragment swallow it.
    const supplier = config.serviceUrlSchema.parse(env.SUPPLIER_SERVICE_URL);
    if (!/^https?:\/\/[^\s/?#@\\]+\/?$/i.test(supplier)) {
      throw new Error('Expected supplier service origin.');
    }
  }
  for (const [name, value] of Object.entries(env)) {
    if (name === own) continue;
    if (
      /^(DATABASE_URL|POSTGRES_PASSWORD|PGUSER|PGDATABASE|PGSERVICE|PGPASSFILE)/i.test(name) ||
      /^postgres(?:ql)?:/i.test(value?.trimStart() ?? '')
    ) {
      throw new Error('Unexpected database setting.');
    }
  }
  if (own !== null) {
    const value = env[own] ?? '';
    const url = config.readUrl(value);
    // matchRestoreTargets uses the same service stem for the database as for the role.
    const owner = 'rasta_' + own.slice(DATABASE_PREFIX.length).toLowerCase();
    // Check the literal path too. URL parsing collapses dot segments, including %2e%2e.
    const rawPath = /^postgres(?:ql)?:\/\/[^/?#]+(\/[^?#]*)/i.exec(value)?.[1];
    if (
      url.username !== owner ||
      rawPath !== '/' + owner ||
      url.pathname !== rawPath ||
      value.includes('#') ||
      [...url.searchParams.keys()].some((key) => TARGET_PARAMETERS.has(key.toLowerCase()))
    ) {
      throw new Error('Expected the service runtime role and database.');
    }
  }
}

if (import.meta.main) {
  const require = createRequire(import.meta.url);
  process.env.NODE_ENV = 'production';
  let packageName;
  try {
    if (process.cwd() !== import.meta.dirname) throw new Error('Unexpected working directory.');
    packageName = require('./package.json').name;
    const selection = JSON.parse(readFileSync('selection.json', 'utf8'));
    checkRuntime(require('@rasta/config'), packageName, selection, process.env);
  } catch {
    // Even URL parser errors can contain credentials.
    process.stderr.write('Invalid province runtime configuration.\n');
    process.exit(1);
  }
  if (packageName === WEB_PACKAGE) {
    const next = require.resolve('next/dist/bin/next');
    process.argv = [process.execPath, next, 'start', '--port', '3200'];
    require('next/dist/bin/next');
  } else {
    require('./dist/main.js');
  }
}
