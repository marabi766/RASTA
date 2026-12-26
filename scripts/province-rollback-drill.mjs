// @ts-check
// After building @rasta/config: node scripts/province-rollback-drill.mjs
// Only generated builds, in a private directory. No deployment paths, inherited
// environment, database, or live upstreams. See docs/province-profile.md.
import { execFileSync, spawnSync } from 'node:child_process';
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
import { recoveryPreflight } from './province-start.mjs';

const TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 3_000;
const UNHEALTHY_EXIT = 75;
const GATEWAY = 'api-gateway';
const PREVIOUS = ['parts', 'procurement', 'rfq'];
const MY_QUOTATIONS = '/v1/rfqs/R1/quotations/mine';
const ENABLED = [
  '/v1/orders',
  '/v1/demand-requests',
  '/v1/aggregations',
  '/v1/rfqs',
  MY_QUOTATIONS,
];
const REWARDS = '/v1/rewards/me';
const WAREHOUSES = '/v1/warehouses';
const INSURANCE = '/v1/insurance-policies';
const CANDIDATE_ENABLED = [...ENABLED, REWARDS];
const CANDIDATE_DISABLED = [WAREHOUSES, INSURANCE];
const DISABLED = [REWARDS, ...CANDIDATE_DISABLED];
const SCENARIOS = /** @type {const} */ (['good', 'misrouted', 'exposed', '503']);
/** @typedef {typeof SCENARIOS[number]} Scenario */
/** @typedef {Exclude<Scenario, 'good'>} ProvinceFault */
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
  const scenario = slot === 'candidate' ? process.env.DRILL_CANDIDATE : undefined;
  const server = createServer((request, response) => {
    const path = request.url ?? '';
    // Misapply one module gate in the synthetic candidate only.
    let route = path;
    if (scenario === 'misrouted' && path === REWARDS) route = WAREHOUSES;
    if (scenario === 'exposed' && path === WAREHOUSES) route = REWARDS;
    const required = config.provinceApiModule(route);
    if (path === HEALTH) {
      response.statusCode = scenario === '503' ? 503 : 200;
      response.end(slot);
    } else if (path === MY_QUOTATIONS && process.env.DRILL_RESTORED_ROUTE === '503') {
      response.statusCode = 503;
      response.end();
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
      // Loopback probes carry small route summaries. Bound bytes even for a chunked reply.
      const bytes = Buffer.alloc(64 * 1024);
      let used = 0;
      if (response.body)
        for await (const part of response.body) {
          if (part.byteLength > bytes.length - used) throw new Error('Probe response too large');
          bytes.set(part, used);
          used += part.byteLength;
        }
      results.push([path, response.status, bytes.toString('utf8', 0, used)]);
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

/**
 * @typedef {import('./province-restore-drill.mjs').Binding} Binding
 * @typedef {ReturnType<typeof recoveryPreflight>} Restores
 * @typedef {{selection: string, binding: Binding, verify: () => void, preflight: () => Restores}} Bundle
 * @typedef {Binding & {databases: string[], dumpManifestSha256: string, rejected: Binding}} Recovery
 * @typedef {{scope: 'isolated-rehearsal', slot: 'previous', requiredRestores: Restores}} Recommendation
 */

/** Resolve the checkout independently of the snapshot and the runner's cwd.
 * @returns {string} */
function checkoutRevision() {
  const revision = execFileSync(
    'git',
    ['--no-replace-objects', 'rev-parse', '--verify', 'HEAD^{commit}'],
    {
      cwd: new URL('../', import.meta.url),
      env: {
        GIT_DIR: '.git',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: TIMEOUT_MS,
    },
  ).trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error();
  return revision;
}

/** @param {string} root @param {string} slot @param {string[]} modules @param {string} revision @returns {Promise<Bundle>} */
async function assemble(root, slot, modules, revision) {
  const profile = JSON.stringify({ provinceId: 'آزمایش', modules });
  const env = { RASTA_PROVINCE_PROFILE: profile };
  const selection = await prepareBundle(env);
  if ('error' in selection) throw new Error();
  const apps = deploymentApps(selection.plan.services);
  const stage = join(root, slot + '-stage');
  for (const app of apps) stageFixture(stage, app, slot);
  put(join(stage, GATEWAY, 'dist/revision.txt'), revision);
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
    selection: JSON.stringify({ slot, profile, pin, revision }),
    binding: { pin, profileDigest: selection.digest, revision },
    preflight() {
      return recoveryPreflight(selection.plan.services, selection.digest, (app) => ({
        name: JSON.parse(readFileSync(join(runtime, app, 'package.json'), 'utf8')).name,
        selection: JSON.parse(readFileSync(join(runtime, app, 'selection.json'), 'utf8')),
      }));
    },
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

class DrillError extends Error {}

/** @param {string[]} enabled @param {string[]} disabled @param {Buffer} data @returns {(string | number)[][]} */
function routeChecks(enabled, disabled, data) {
  const marker = checksum(data);
  return [
    ...enabled.map((path) => [path, 200, marker]),
    ...disabled.map((path) => [path, 403, '']),
  ];
}

/**
 * With recovery inputs the isolated runner owns destination setup and cleanup.
 * Only a verified rollback can return recovery evidence. The gateway gets a
 * digest of the pinned readbacks, never database access or raw tenant rows.
 * @param {(root: string) => void} [onSelection] Synchronous fault injection in the private fixture.
 * @param {Scenario} [scenario]
 * @param {{restore: (plan: import('./province-restore-drill.mjs').RecoveryPlan) => ReturnType<typeof import('./province-restore-drill.mjs').restoreProvinceFixtures>, unhealthyRestoredRoute?: boolean}} [recovery]
 * @returns {Promise<{candidateStatus: number, restored: string | null, failedRoute?: string, enabled: string[], disabled: string[], recovery?: Recovery, restartRecommendation?: Recommendation}>}
 */
export async function rollbackProvinceDrill(onSelection, scenario = '503', recovery) {
  const root = mkdtempSync(join(import.meta.dirname, '.province-rollback-'));
  let phase = 'assembly';
  try {
    const active = join(root, 'active.json');
    const data = join(root, FIXTURE);
    const revision = checkoutRevision();
    const previous = await assemble(root, 'previous', PREVIOUS, revision);
    const candidate = await assemble(root, 'candidate', [...PREVIOUS, 'rewards'], revision);

    phase = 'restore';
    let restored;
    let requiredRestores;
    if (recovery !== undefined) {
      if (scenario === 'good' || !SCENARIOS.includes(scenario)) throw new Error();
      previous.verify();
      requiredRestores = previous.preflight();
      restored = await recovery.restore({ binding: previous.binding, requiredRestores });
      if (
        !isDeepStrictEqual(
          restored.databases,
          requiredRestores.map(({ database }) => database),
        )
      )
        throw new Error();
    }
    const seed = restored ? Buffer.from(restored.markerDigest, 'hex') : SEED;
    writeFileSync(data, seed, { flag: 'wx' });

    /** @param {Bundle} bundle */
    function select(bundle) {
      bundle.verify();
      const next = active + '.new';
      put(next, bundle.selection);
      renameSync(next, active);
      onSelection?.(root);
    }

    /** @param {Bundle} expected @param {boolean} [unhealthyRoute] @returns {{status: number | null, results: unknown}} */
    function boot(expected, unhealthyRoute = false) {
      const raw = readFileSync(active, 'utf8');
      if (raw !== expected.selection) throw new Error();
      expected.verify();
      const { slot, profile } = JSON.parse(raw);
      const child = spawnSync(process.execPath, ['start.mjs'], {
        cwd: join(root, slot, 'runtime', GATEWAY),
        env: {
          RASTA_PROVINCE_PROFILE: profile,
          DRILL_DATA: data,
          DRILL_CANDIDATE: scenario,
          ...(unhealthyRoute ? { DRILL_RESTORED_ROUTE: '503' } : {}),
        },
        encoding: 'utf8',
        timeout: TIMEOUT_MS,
      });
      if (child.error || child.signal || !readFileSync(data).equals(seed)) throw new Error();
      return { status: child.status, results: JSON.parse(child.stdout) };
    }

    const previousRoutes = routeChecks(ENABLED, DISABLED, seed);
    function checkPrevious(unhealthyRoute = false) {
      const observed = boot(previous, unhealthyRoute);
      const expected = [[HEALTH, 200, 'previous'], ...previousRoutes];
      if (observed.status !== 0 || !isDeepStrictEqual(observed.results, expected))
        throw new Error();
    }

    phase = 'baseline';
    select(previous);
    checkPrevious();
    phase = 'candidate startup';
    let accepted = false;
    /** @type {ReturnType<typeof boot>} */
    let observed;
    try {
      select(candidate);
      observed = boot(candidate);
      const expected = [
        [HEALTH, 200, 'candidate'],
        ...routeChecks(CANDIDATE_ENABLED, CANDIDATE_DISABLED, seed),
      ];
      accepted = observed.status === 0 && isDeepStrictEqual(observed.results, expected);
    } finally {
      if (!accepted) {
        phase = 'rollback';
        select(previous);
        checkPrevious(recovery?.unhealthyRestoredRoute);
        phase = 'candidate startup';
      }
    }

    // Validate the injected fault separately from the decision to keep the candidate.
    if (accepted) {
      if (scenario !== 'good') throw new Error();
      return {
        candidateStatus: 200,
        restored: null,
        enabled: [...CANDIDATE_ENABLED],
        disabled: [...CANDIDATE_DISABLED],
      };
    }
    const candidateStatus = scenario === '503' ? 503 : 200;
    const expectedFailure = [[HEALTH, candidateStatus, 'candidate']];
    let failedRoute;
    if (scenario === 'misrouted') {
      failedRoute = REWARDS;
      expectedFailure.push(...previousRoutes);
    } else if (scenario === 'exposed') {
      failedRoute = WAREHOUSES;
      expectedFailure.push(...routeChecks([...CANDIDATE_ENABLED, WAREHOUSES], [INSURANCE], seed));
    } else if (scenario !== '503') throw new Error();
    if (
      observed.status !== (scenario === '503' ? UNHEALTHY_EXIT : 0) ||
      !isDeepStrictEqual(observed.results, expectedFailure)
    )
      throw new Error();
    /** @type {Recovery | undefined} */
    let evidence;
    if (restored) {
      phase = 'recovery verification';
      await restored.recheck();
      previous.verify();
      if (checkoutRevision() !== revision) throw new Error();
      if (readFileSync(active, 'utf8') !== previous.selection || !readFileSync(data).equals(seed))
        throw new Error();
      evidence = {
        ...previous.binding,
        rejected: candidate.binding,
        databases: restored.databases,
        dumpManifestSha256: restored.dumpManifestSha256,
      };
    }
    return {
      candidateStatus,
      ...(failedRoute && { failedRoute }),
      restored: 'previous',
      ...(evidence &&
        requiredRestores && {
          recovery: evidence,
          restartRecommendation: {
            scope: 'isolated-rehearsal',
            slot: 'previous',
            requiredRestores,
          },
        }),
      enabled: [...ENABLED],
      disabled: [...DISABLED],
    };
  } catch {
    throw new DrillError(`Province rollback drill failed during ${phase}.`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  for (const scenario of SCENARIOS) {
    try {
      const result = await rollbackProvinceDrill(undefined, scenario);
      process.stdout.write(JSON.stringify({ scenario, ...result }) + '\n');
    } catch (error) {
      const message =
        error instanceof DrillError ? error.message : 'Province rollback drill failed.';
      process.stderr.write(`${scenario}: ${message}\n`);
      process.exitCode = 1;
      break;
    }
  }
}
