// @ts-check
// Copied beside each application's production entry point.
// Run `node start.mjs --check` there to validate the selection and runtime
// settings without loading the application or testing service readiness.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const WEB_PACKAGE = '@rasta/web';
const GATEWAY_PACKAGE = '@rasta/api-gateway';
const NOTIFICATION_PACKAGE = '@rasta/notification-service';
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
  if (packageName === WEB_PACKAGE || packageName === GATEWAY_PACKAGE) return null;
  for (const service of services) {
    if (packageName === '@rasta/' + service + '-service') {
      return DATABASE_PREFIX + service.replaceAll('-', '_').toUpperCase();
    }
  }
  throw new Error('Unexpected province application.');
}

/** @param {string} setting @returns {string} */
function databaseOwner(setting) {
  return 'rasta_' + setting.slice(DATABASE_PREFIX.length).toLowerCase();
}

/**
 * @typedef {{digest: string, databaseSetting: string | null, notificationAssetSetting?: string}} Selection
 * @param {ReadonlySet<string>} services
 * @param {string} digest
 * @param {string} packageName
 * @param {Selection} selection
 * @returns {string | null}
 */
function checkedSetting(services, digest, packageName, selection) {
  if (digest !== selection.digest) throw new Error('Province profile mismatch.');
  // Selection metadata must agree with the package, never grant it database access.
  const own = runtimeDatabaseSetting(packageName, services);
  if (selection.databaseSetting !== own) throw new Error('Unexpected database setting.');
  return own;
}

/**
 * Inspect a validated bundle offline. No runtime environment or connections are needed.
 * @param {readonly string[]} services
 * @param {string} digest
 * @param {(app: string) => {name: string, selection: Selection}} readApplication
 * @returns {{service: string, database: string}[]}
 */
export function recoveryPreflight(services, digest, readApplication) {
  const selected = new Set(services);
  if (!selected.size || selected.size !== services.length) throw new Error('Invalid service list.');
  /** @param {string} app @returns {string | null} */
  function inspect(app) {
    const { name, selection } = readApplication(app);
    if (name !== '@rasta/' + app) throw new Error('Unexpected province application.');
    return checkedSetting(selected, digest, name, selection);
  }
  inspect('web');
  inspect('api-gateway');
  return services.map((service) => {
    const setting = inspect(service + '-service');
    if (!setting) throw new Error('Missing database setting.');
    return { service, database: databaseOwner(setting) };
  });
}

/** Internal clients supply the whole path. Reject even paths a URL parser normalizes away.
 * @param {typeof import('../packages/config/dist/index.js')} config
 * @param {string | undefined} value
 */
function checkServiceOrigin(config, value) {
  const url = config.serviceUrlSchema.parse(value);
  if (!/^https?:\/\/[^\s/?#@\\]+\/?$/i.test(url)) throw new Error('Expected service origin.');
}

/**
 * @param {typeof import('../packages/config/dist/index.js')} config
 * @param {string} packageName
 * @param {Selection} selection
 * @param {NodeJS.ProcessEnv} env
 * @returns {void}
 */
function checkRuntime(config, packageName, selection, env) {
  config.assertNoMigratorCredentials(env);
  const profile = config.loadProvinceProfile(env);
  const own = checkedSetting(
    config.provinceServices(profile),
    profileDigest(profile),
    packageName,
    selection,
  );
  if (packageName === '@rasta/marketplace-service') {
    checkServiceOrigin(config, env.SUPPLIER_SERVICE_URL);
  }
  const assetSetting =
    packageName === NOTIFICATION_PACKAGE
      ? config.provinceNotificationAssetSetting(profile)
      : undefined;
  if (selection.notificationAssetSetting !== assetSetting) {
    throw new Error('Unexpected notification asset setting.');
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
    const owner = databaseOwner(own);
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
  if (packageName === NOTIFICATION_PACKAGE) {
    // Ignore inherited endpoints outside insurance. A missing selected origin
    // leaves recording intents pending in the notification worker.
    if (!assetSetting) delete env.ASSET_SERVICE_URL;
    else if (env[assetSetting] !== undefined) checkServiceOrigin(config, env[assetSetting]);
  }
}

/** @param {string[]} args @returns {void} */
function main(args) {
  const checkOnly = args.length === 1 && args[0] === '--check';
  const require = createRequire(import.meta.url);
  process.env.NODE_ENV = 'production';
  let packageName;
  try {
    // A mistyped or combined check flag must never start the application.
    if (args.length && !checkOnly) throw new Error('Unexpected arguments.');
    if (process.cwd() !== import.meta.dirname) throw new Error('Unexpected working directory.');
    packageName = require('./package.json').name;
    const selection = JSON.parse(readFileSync('selection.json', 'utf8'));
    checkRuntime(require('@rasta/config'), packageName, selection, process.env);
  } catch {
    // Even URL parser errors can contain credentials.
    process.stderr.write('Invalid province runtime configuration.\n');
    process.exit(1);
  }
  if (checkOnly) return;
  if (packageName === WEB_PACKAGE) {
    const next = require.resolve('next/dist/bin/next');
    process.argv = [process.execPath, next, 'start', '--port', '3200'];
    require('next/dist/bin/next');
  } else {
    require('./dist/main.js');
  }
}

if (import.meta.main) main(process.argv.slice(2));
