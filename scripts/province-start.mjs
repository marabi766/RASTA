// Copied beside each application's production entry point.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

/**
 * @param {{provinceId: string, modules: readonly string[]}} profile
 * @returns {string}
 */
export function profileDigest(profile) {
  const canonical = JSON.stringify([profile.provinceId, [...profile.modules].sort()]);
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * @param {typeof import('../packages/config/dist/index.js')} config
 * @param {{digest: string, databaseSetting: string | null}} selection
 * @param {NodeJS.ProcessEnv} env
 * @returns {void}
 */
function checkRuntime(config, selection, env) {
  config.assertNoMigratorCredentials(env);
  if (profileDigest(config.loadProvinceProfile(env)) !== selection.digest) {
    throw new Error('Province profile mismatch.');
  }

  const own = selection.databaseSetting;
  for (const [name, value] of Object.entries(env)) {
    if (name === own) continue;
    if (
      /^(DATABASE_URL|POSTGRES_PASSWORD|PGUSER|PGSERVICE|PGPASSFILE)/i.test(name) ||
      /^postgres(?:ql)?:/i.test(value?.trimStart() ?? '')
    ) {
      throw new Error('Unexpected database setting.');
    }
  }
  if (own !== null) {
    const url = new URL(env[own] ?? '');
    const role = 'rasta_' + own.slice('DATABASE_URL_'.length).toLowerCase();
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      url.username !== role ||
      url.searchParams.has('user')
    ) {
      throw new Error('Expected the service runtime role.');
    }
  }
}

if (import.meta.main) {
  const require = createRequire(import.meta.url);
  process.env.NODE_ENV = 'production';
  try {
    if (process.cwd() !== import.meta.dirname) throw new Error('Unexpected working directory.');
    const selection = JSON.parse(readFileSync('selection.json', 'utf8'));
    checkRuntime(require('@rasta/config'), selection, process.env);
  } catch {
    // Even URL parser errors can contain credentials.
    process.stderr.write('Invalid province runtime configuration.\n');
    process.exit(1);
  }
  if (require('./package.json').name === '@rasta/web') {
    const next = require.resolve('next/dist/bin/next');
    process.argv = [process.execPath, next, 'start', '--port', '3200'];
    require('next/dist/bin/next');
  } else {
    require('./dist/main.js');
  }
}
