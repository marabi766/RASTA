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

// Only these instructions may reach stderr. Even parser errors can contain credentials.
const ORIGIN_FORMAT = ' to an HTTP(S) origin without credentials, path, query or fragment.';
const CORRECTIONS = {
  usage: 'Run node start.mjs --check with no other arguments.',
  bundle:
    'Run from the application directory. Restore package.json, selection.json and @rasta/config from the same trusted bundle.',
  profile:
    'Set RASTA_PROVINCE_PROFILE to JSON with a provinceId and a nonempty modules array. Include each module once and include dependencies (rfq requires procurement).',
  mismatch:
    'Match RASTA_PROVINCE_PROFILE to the provinceId and modules used at build time or rebuild the bundle for the intended profile.',
  disabled:
    'Service disabled by RASTA_PROVINCE_PROFILE. Run only selected services or rebuild with the required modules.',
  credentials:
    'Remove privileged, migrator or malformed PostgreSQL credentials. Use only the assigned service runtime role.',
  inherited:
    'Remove inherited database settings such as DATABASE_URL and PGDATABASE. Keep only the service-specific URL and none for web or gateway.',
  database:
    'Set DATABASE_URL_<SERVICE> to a PostgreSQL URL with runtime role rasta_<service> and path /rasta_<service>. Remove fragments and target overrides.',
  SUPPLIER_SERVICE_URL: 'Set SUPPLIER_SERVICE_URL' + ORIGIN_FORMAT,
  ASSET_SERVICE_URL: 'Set ASSET_SERVICE_URL' + ORIGIN_FORMAT,
};

class PreflightFailure extends Error {
  /** @param {keyof typeof CORRECTIONS} reason */
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * @template T
 * @param {keyof typeof CORRECTIONS} reason
 * @param {() => T} validate
 * @returns {T}
 */
function checkedInput(reason, validate) {
  try {
    return validate();
  } catch {
    throw new PreflightFailure(reason);
  }
}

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
  throw new PreflightFailure('disabled');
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
  // Selection metadata must agree with the package, never grant it database access.
  const own = runtimeDatabaseSetting(packageName, services);
  if (digest !== selection.digest) throw new PreflightFailure('mismatch');
  if (selection.databaseSetting !== own) throw new PreflightFailure('bundle');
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
 * @param {NodeJS.ProcessEnv} env
 * @param {'SUPPLIER_SERVICE_URL' | 'ASSET_SERVICE_URL'} setting
 * @returns {void}
 */
function checkServiceOrigin(config, env, setting) {
  const result = config.serviceUrlSchema.safeParse(env[setting]);
  if (!result.success || !/^https?:\/\/[^\s/?#@\\]+\/?$/i.test(result.data)) {
    throw new PreflightFailure(setting);
  }
}

/**
 * @param {typeof import('../packages/config/dist/index.js')} config
 * @param {string} packageName
 * @param {Selection} selection
 * @param {NodeJS.ProcessEnv} env
 * @returns {void}
 */
function checkRuntime(config, packageName, selection, env) {
  checkedInput('credentials', () => config.assertNoMigratorCredentials(env));
  const profile = checkedInput('profile', () => config.loadProvinceProfile(env));
  const own = checkedSetting(
    config.provinceServices(profile),
    profileDigest(profile),
    packageName,
    selection,
  );
  if (packageName === '@rasta/marketplace-service') {
    checkServiceOrigin(config, env, 'SUPPLIER_SERVICE_URL');
  }
  const assetSetting =
    packageName === NOTIFICATION_PACKAGE
      ? config.provinceNotificationAssetSetting(profile)
      : undefined;
  if (selection.notificationAssetSetting !== assetSetting) {
    throw new PreflightFailure('bundle');
  }
  for (const [name, value] of Object.entries(env)) {
    if (name === own) continue;
    if (
      /^(DATABASE_URL|POSTGRES_PASSWORD|PGUSER|PGDATABASE|PGSERVICE|PGPASSFILE)/i.test(name) ||
      /^postgres(?:ql)?:/i.test(value?.trimStart() ?? '')
    ) {
      throw new PreflightFailure('inherited');
    }
  }
  if (own !== null) {
    const value = env[own] ?? '';
    const url = checkedInput('database', () => config.readUrl(value));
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
      throw new PreflightFailure('database');
    }
  }
  if (packageName === NOTIFICATION_PACKAGE) {
    // Ignore inherited endpoints outside insurance. A missing selected origin
    // leaves recording intents pending in the notification worker.
    if (!assetSetting) delete env.ASSET_SERVICE_URL;
    else if (env[assetSetting] !== undefined) checkServiceOrigin(config, env, assetSetting);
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
    if (args.length && !checkOnly) throw new PreflightFailure('usage');
    if (process.cwd() !== import.meta.dirname) throw new PreflightFailure('bundle');
    packageName = require('./package.json').name;
    const selection = JSON.parse(readFileSync('selection.json', 'utf8'));
    checkRuntime(require('@rasta/config'), packageName, selection, process.env);
  } catch (error) {
    const reason = error instanceof PreflightFailure ? error.reason : 'bundle';
    process.stderr.write('Invalid province runtime configuration. ' + CORRECTIONS[reason] + '\n');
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
