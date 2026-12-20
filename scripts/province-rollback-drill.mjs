// @ts-check
// After building @rasta/config: node scripts/province-rollback-drill.mjs
// Only generated builds, in a private directory. No deployment paths, inherited
// environment, database, or live upstreams. See docs/province-profile.md.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { credentialFetch } from './credential-fetch.mjs';
import { deploymentApps, deploymentDigest } from './province-build-digest.mjs';
import { prepareBundle } from './province-bundle-plan.mjs';

const TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 3_000;
const UNHEALTHY_EXIT = 75;
const GATEWAY = 'api-gateway';
const PREVIOUS = ['parts', 'procurement', 'rfq'];
const ENABLED = [
  '/v1/orders',
  '/v1/demand-requests',
  '/v1/aggregations',
  '/v1/rfqs',
  '/v1/rfqs/R1/quotations/mine',
];
const DISABLED = ['/v1/rewards/me', '/v1/warehouses', '/v1/insurance-policies'];
const HEALTH = '/health';
const FIXTURE = 'tenants.json';
const SEED = Buffer.from(
  JSON.stringify(
    ['ORG-DRILL-A', 'ORG-DRILL-B'].map((organizationId) => ({
      organizationId,
      marker: 'fixture/' + organizationId,
    })),
  ),
);
const WEB_ROUTES = [
  'login/page',
  'auth/login/route',
  'auth/callback/route',
  'auth/session/route',
  'auth/logout/route',
  'marketplace/page',
  'marketplace/[productId]/page',
  'marketplace/offers/page',
  'marketplace/products/new/page',
  'orders/page',
  'orders/[id]/page',
  'returns/page',
  'returns/[id]/page',
  'procurement/aggregation-settings/page',
  'procurement/demands/page',
  'procurement/demands/[id]/page',
  'procurement/discovery/page',
  'procurement/discovery/aggregations/[id]/page',
  'procurement/discovery/[id]/page',
  'procurement/discovery/approvals/page',
  'rewards/page',
  'rewards/rules/page',
];

/** @param {Buffer} bytes @returns {string} */
function checksum(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Called only by the generated gateway through the real start.mjs guard.
 * Exercise module selection over loopback. Never serve records or workflow responses.
 * @param {string} slot
 * @param {typeof import('../packages/config/dist/index.js')} config
 * @returns {Promise<void>}
 */
export async function probeFixture(slot, config) {
  const profile = config.loadProvinceProfile();
  const marker = checksum(readFileSync(process.env.DRILL_DATA ?? ''));
  const server = createServer((request, response) => {
    const path = request.url ?? '';
    const required = config.provinceApiModule(path);
    if (path === HEALTH) {
      response.statusCode = slot === 'candidate' ? 503 : 200;
      response.end(slot);
    } else if (required && profile.modules.includes(required)) {
      response.end(marker);
    } else {
      response.statusCode = required ? 403 : 404;
      response.end();
    }
  });
  const host = '127.0.0.1';
  server.listen(0, host);
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error();
    const results = [];
    for (const path of [HEALTH, ...ENABLED, ...DISABLED]) {
      const response = await credentialFetch(`http://${host}:${address.port}${path}`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      results.push([path, response.status, await response.text()]);
      if (path === HEALTH && !response.ok) {
        process.exitCode = UNHEALTHY_EXIT;
        break;
      }
    }
    process.stdout.write(JSON.stringify(results));
  } finally {
    server.close();
  }
}

/** @param {string} file @param {string} [value] @returns {void} */
function put(file, value = '') {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value, { flag: 'wx' });
}

/** @param {string} dir @returns {{name: string, version: string, dependencies: Record<string,string>}} */
function manifest(dir) {
  return JSON.parse(readFileSync(join(import.meta.dirname, '..', dir, 'package.json'), 'utf8'));
}

/** @param {string} stage @param {string} app @param {string} slot @returns {void} */
function stageFixture(stage, app, slot) {
  const dir = join(stage, app);
  const web = app === 'web';
  const { name, version, dependencies } = manifest(join(web ? 'apps' : 'services', app));
  put(join(dir, 'package.json'), JSON.stringify({ name, version }));
  for (const [dep, declared] of Object.entries(dependencies)) {
    const target = join(dir, 'node_modules', dep);
    const workspace = dep.startsWith('@rasta/');
    const version = workspace
      ? manifest(join('packages', dep.slice('@rasta/'.length))).version
      : declared;
    put(
      join(target, 'package.json'),
      JSON.stringify({ name: dep, version, main: 'dist/index.js' }),
    );
    if (workspace) {
      const config = join(import.meta.dirname, '../packages/config/dist/index.js');
      put(
        join(target, 'dist/index.js'),
        dep === '@rasta/config' ? `module.exports = require(${JSON.stringify(config)})` : '',
      );
    }
  }
  if (web) {
    for (const entry of [
      '.next/static/fixture.js',
      '.next/BUILD_ID',
      '.next/required-server-files.json',
      '.next/server/server-reference-manifest.json',
      'public/fixture.svg',
      'next.config.mjs',
      'discovery-pages.cjs',
      'upload-limit.cjs',
      'node_modules/next/dist/bin/next',
    ])
      put(join(dir, entry));
    const server = join(dir, '.next/server');
    const paths = WEB_ROUTES.map((route) => ['/' + route, 'app/' + route + '.js']);
    for (const [, file] of paths) put(join(server, file));
    put(join(server, 'app-paths-manifest.json'), JSON.stringify(Object.fromEntries(paths)));
  } else if (app === GATEWAY) {
    put(
      join(dir, 'dist/main.js'),
      `import(${JSON.stringify(import.meta.url)}).then(m => m.probeFixture(${JSON.stringify(slot)}, require('@rasta/config')))`,
    );
  } else {
    put(join(dir, 'dist/main.js'));
    put(join(dir, 'dist/generated/prisma/index.js'));
  }
}

/** @typedef {{selection: string, verify: () => void}} Bundle */

/** @param {string} root @param {string} slot @param {string[]} modules @returns {Promise<Bundle>} */
async function assemble(root, slot, modules) {
  const profile = JSON.stringify({ provinceId: 'آزمایش', modules });
  const env = { RASTA_PROVINCE_PROFILE: profile };
  const selection = await prepareBundle(env);
  if ('error' in selection) throw new Error();
  const apps = deploymentApps(selection.plan.services);
  const stage = join(root, slot + '-stage');
  for (const app of apps) stageFixture(stage, app, slot);
  const pin = deploymentDigest(stage, apps, selection.digest);
  const output = join(root, slot);
  const built = spawnSync(
    process.execPath,
    [join(import.meta.dirname, 'province-bundle.mjs'), stage, output],
    {
      env: { ...env, RASTA_PROVINCE_BUILD_SHA256: pin },
      timeout: TIMEOUT_MS,
    },
  );
  if (built.status !== 0 || built.error) throw new Error();
  const runtime = join(output, 'runtime');
  // The build pin intentionally excludes files generated by the assembler.
  const metadata = apps.flatMap((app) =>
    ['start.mjs', 'package.json', 'selection.json'].map((name) => {
      const file = join(runtime, app, name);
      return { file, bytes: readFileSync(file) };
    }),
  );
  return {
    selection: JSON.stringify({ slot, profile, pin }),
    verify() {
      if (
        deploymentDigest(runtime, apps, selection.digest) !== pin ||
        metadata.some(
          ({ file, bytes }) => !lstatSync(file).isFile() || !bytes.equals(readFileSync(file)),
        )
      )
        throw new Error();
    },
  };
}

/**
 * @param {(root: string) => void} [onSelection] Synchronous fault injection in the private fixture.
 * @returns {Promise<{candidateStatus: number, restored: string, enabled: string[], disabled: string[]}>}
 */
export async function rollbackProvinceDrill(onSelection) {
  const root = mkdtempSync(join(import.meta.dirname, '.province-rollback-'));
  let phase = 'assembly';
  try {
    const active = join(root, 'active.json');
    const data = join(root, FIXTURE);
    writeFileSync(data, SEED, { flag: 'wx' });
    const previous = await assemble(root, 'previous', PREVIOUS);
    const candidate = await assemble(root, 'candidate', [...PREVIOUS, 'rewards']);

    /** @param {Bundle} bundle */
    function select(bundle) {
      bundle.verify();
      const next = active + '.new';
      put(next, bundle.selection);
      renameSync(next, active);
      onSelection?.(root);
    }

    /** @param {Bundle} expected */
    function boot(expected) {
      const raw = readFileSync(active, 'utf8');
      if (raw !== expected.selection) throw new Error();
      expected.verify();
      const { slot, profile } = JSON.parse(raw);
      const child = spawnSync(process.execPath, ['start.mjs'], {
        cwd: join(root, slot, 'runtime', GATEWAY),
        env: { RASTA_PROVINCE_PROFILE: profile, DRILL_DATA: data },
        encoding: 'utf8',
        timeout: TIMEOUT_MS,
      });
      if (child.error || child.signal || !readFileSync(data).equals(SEED)) throw new Error();
      return { status: child.status, results: JSON.parse(child.stdout) };
    }

    function checkPrevious() {
      const observed = boot(previous);
      const expected = [
        [HEALTH, 200, 'previous'],
        ...ENABLED.map((path) => [path, 200, checksum(SEED)]),
        ...DISABLED.map((path) => [path, 403, '']),
      ];
      if (observed.status !== 0 || !isDeepStrictEqual(observed.results, expected))
        throw new Error();
    }

    phase = 'baseline';
    select(previous);
    checkPrevious();
    phase = 'candidate startup';
    try {
      select(candidate);
      const observed = boot(candidate);
      if (
        observed.status !== UNHEALTHY_EXIT ||
        !isDeepStrictEqual(observed.results, [[HEALTH, 503, 'candidate']])
      )
        throw new Error();
    } finally {
      phase = 'rollback';
      select(previous);
      checkPrevious();
      phase = 'candidate startup';
    }
    return {
      candidateStatus: 503,
      restored: 'previous',
      enabled: [...ENABLED],
      disabled: [...DISABLED],
    };
  } catch {
    throw new Error(`Province rollback drill failed during ${phase}.`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  rollbackProvinceDrill().then(
    (result) => process.stdout.write(JSON.stringify(result) + '\n'),
    (error) => {
      process.stderr.write(error.message + '\n');
      process.exitCode = 1;
    },
  );
}
