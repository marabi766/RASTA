// @ts-check
// After building @rasta/config: node scripts/province-rollback-drill.mjs
// --offline-recovery rejects a misrouted candidate. --offline-rollback
// deliberately replaces a healthy candidate using the verified local backup.
// --offline-health-recheck also exercises a transient restored-route outage.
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
const OFFLINE_RECOVERY = '--offline-recovery';
const OFFLINE_ROLLBACK = '--offline-rollback';
const OFFLINE_RECHECK = '--offline-health-recheck';
const PLANNED_ROLLBACK = 'planned-rollback';
const RECOVERY_FAULT = 'misrouted';
/** @typedef {typeof SCENARIOS[number]} Scenario */
/** @typedef {Exclude<Scenario, 'good'>} ProvinceFault */
const HEALTH = '/health';
const FIXTURE = 'tenants.json';
const SHA256 = /^[a-f0-9]{64}$/;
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

/** @param {string} file @param {Buffer} expected @returns {boolean} */
function matchesFile(file, expected) {
  const stat = lstatSync(file);
  return stat.isFile() && stat.size === expected.length && readFileSync(file).equals(expected);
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
 * @typedef {Binding & {databases: string[], dumpManifestSha256: string} & ({rejected: Binding} | {replaced: Binding})} Recovery
 * @typedef {{scope: 'isolated-rehearsal', slot: 'previous', requiredRestores: Restores}} Recommendation
 * @typedef {object} RecoveryAdapter
 * @property {(plan: import('./province-restore-drill.mjs').RecoveryPlan) => ReturnType<typeof import('./province-restore-drill.mjs').restoreProvinceFixtures>} restore
 * @property {boolean} [unhealthyRestoredRoute] Inject a synthetic outage on the first restored probe.
 * @property {(route: string) => Promise<boolean>} [confirmHealthRecheck] Explicit consent for a single fresh probe.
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

/** @param {string[]} modules @returns {string} */
function fixtureProfile(modules) {
  return JSON.stringify({ provinceId: 'آزمایش', modules });
}

/** @param {string} root @param {string} slot @param {string[]} modules @param {string} revision @returns {Promise<Bundle>} */
async function assemble(root, slot, modules, revision) {
  const profile = fixtureProfile(modules);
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
        metadata.some(({ file, bytes }) => !matchesFile(file, bytes))
      )
        throw new Error();
    },
  };
}

class DrillError extends Error {}
class StoppedError extends DrillError {
  stopped = true;
}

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
 * @param {Scenario | typeof PLANNED_ROLLBACK} [action] Only planned-rollback can reverse a healthy upgrade.
 * @param {RecoveryAdapter} [recovery]
 * @returns {Promise<{candidateStatus: number, restored: string | null, failedRoute?: string, enabled: string[], disabled: string[], recovery?: Recovery, restartRecommendation?: Recommendation, healthRecheck?: {route: string, status: number}}>}
 */
export async function rollbackProvinceDrill(onSelection, action = '503', recovery) {
  const root = mkdtempSync(join(import.meta.dirname, '.province-rollback-'));
  let phase = 'assembly';
  try {
    const active = join(root, 'active.json');
    const data = join(root, FIXTURE);
    const revision = checkoutRevision();
    const previous = await assemble(root, 'previous', PREVIOUS, revision);
    const candidate = await assemble(root, 'candidate', [...PREVIOUS, 'rewards'], revision);

    phase = 'restore';
    const planned = action === PLANNED_ROLLBACK;
    const scenario = planned ? 'good' : action;
    if (
      !SCENARIOS.includes(scenario) ||
      (planned && !recovery) ||
      (action === 'good' && recovery !== undefined)
    )
      throw new Error();
    previous.verify();
    const requiredRestores = previous.preflight();
    const plan = { binding: previous.binding, requiredRestores };
    // The restore adapter checks the source manifests and both tenants. Keep the
    // original runtime plan and its verified readback independent of mutable inputs.
    const request = structuredClone(plan);
    const restored = await recovery?.restore(request);
    if (
      recovery !== undefined &&
      (!restored ||
        typeof restored.recheck !== 'function' ||
        typeof restored.dumpManifestSha256 !== 'string' ||
        !SHA256.test(restored.dumpManifestSha256) ||
        typeof restored.markerDigest !== 'string' ||
        !SHA256.test(restored.markerDigest))
    )
      throw new Error();
    const backup = restored && {
      databases: requiredRestores.map(({ database }) => database),
      dumpManifestSha256: restored.dumpManifestSha256,
      markerDigest: restored.markerDigest,
      recheck: restored.recheck,
    };
    const seed = backup ? Buffer.from(backup.markerDigest, 'hex') : SEED;
    writeFileSync(data, seed, { flag: 'wx' });
    verifyBackup();

    function verifyBackup() {
      if (
        !isDeepStrictEqual(request, plan) ||
        !isDeepStrictEqual(restored, backup) ||
        !matchesFile(data, seed)
      )
        throw new Error();
    }

    /** @param {Bundle} bundle */
    function select(bundle) {
      bundle.verify();
      if (backup) verifyBackup();
      if (bundle === previous && !isDeepStrictEqual(previous.preflight(), requiredRestores))
        throw new Error();
      const next = active + '.new';
      put(next, bundle.selection);
      renameSync(next, active);
      onSelection?.(root);
    }

    /** @param {Bundle} expected @returns {{cwd: string, env: {RASTA_PROVINCE_PROFILE: string}}} */
    function runtime(expected) {
      verifyBackup();
      if (!matchesFile(active, Buffer.from(expected.selection)) || checkoutRevision() !== revision)
        throw new Error();
      expected.verify();
      const { slot, profile } = JSON.parse(expected.selection);
      return {
        cwd: join(root, slot, 'runtime', GATEWAY),
        env: { RASTA_PROVINCE_PROFILE: profile },
      };
    }

    /** @param {Bundle} expected @param {boolean} [unhealthyRoute] @returns {{status: number | null, results: unknown}} */
    function boot(expected, unhealthyRoute = false) {
      const { cwd, env } = runtime(expected);
      const child = spawnSync(process.execPath, ['start.mjs'], {
        cwd,
        env: {
          ...env,
          DRILL_DATA: data,
          DRILL_CANDIDATE: scenario,
          ...(unhealthyRoute ? { DRILL_RESTORED_ROUTE: '503' } : {}),
        },
        encoding: 'utf8',
        timeout: TIMEOUT_MS,
      });
      if (child.error || child.signal) throw new Error();
      verifyBackup();
      return { status: child.status, results: JSON.parse(child.stdout) };
    }

    const previousRoutes = routeChecks(ENABLED, DISABLED, seed);
    const expectedPrevious = [[HEALTH, 200, 'previous'], ...previousRoutes];
    /** @returns {string | undefined} */
    function checkPrevious(firstRestore = false) {
      const observed = boot(previous, firstRestore && recovery?.unhealthyRestoredRoute);
      if (observed.status !== 0) throw new Error();
      if (isDeepStrictEqual(observed.results, expectedPrevious)) return;
      // Only a single empty 503 on an enabled route can be rechecked. Never
      // accept a wrong marker, open gate, or route name from the child.
      if (firstRestore && backup) {
        const failed = ENABLED.find((path) =>
          isDeepStrictEqual(
            observed.results,
            expectedPrevious.map((row) => (row[0] === path ? [path, 503, ''] : row)),
          ),
        );
        if (failed) return failed;
      }
      throw new Error();
    }

    function checkLauncher() {
      const options = runtime(previous);
      // Check the generated entry point without the fixture or inherited settings.
      // boot() revalidates the selection and backup before the fresh gateway starts.
      const check = spawnSync(process.execPath, ['start.mjs', '--check'], {
        ...options,
        timeout: TIMEOUT_MS,
      });
      if (check.status !== 0 || check.signal || check.error) throw new Error();
    }

    function restartPrevious() {
      select(previous);
      checkLauncher();
      return checkPrevious(true);
    }

    phase = 'baseline';
    select(previous);
    checkPrevious();
    phase = 'candidate startup';
    let accepted = false;
    /** @type {string | undefined} */
    let stoppedRoute;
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
      if (!accepted && !planned) {
        phase = 'rollback';
        stoppedRoute = restartPrevious();
        // An unexpected candidate result must not obscure a failed rollback
        // or authorize a recheck of an unverified scenario.
        if (!stoppedRoute) phase = 'candidate startup';
      }
    }

    // Validate the injected fault separately from the decision to keep the candidate.
    if (accepted && !planned) {
      if (scenario !== 'good') throw new Error();
      return {
        candidateStatus: 200,
        restored: null,
        enabled: [...CANDIDATE_ENABLED],
        disabled: [...CANDIDATE_DISABLED],
      };
    }
    const candidateStatus = scenario === '503' ? 503 : 200;
    let failedRoute;
    if (planned) {
      if (!accepted || !backup) throw new Error();
      phase = 'rollback preflight';
      // Check the retained dumps and restored rows while the healthy candidate
      // is still selected. Revalidate the selection and receipt after the await.
      await backup.recheck();
      runtime(candidate);
      phase = 'rollback';
      stoppedRoute = restartPrevious();
    } else {
      const expectedFailure = [[HEALTH, candidateStatus, 'candidate']];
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
    }
    if (stoppedRoute) {
      if (!backup || (await recovery?.confirmHealthRecheck?.(stoppedRoute)) !== true)
        throw new Error();
      // Stay on the same selection. Nothing from before the operator pause
      // authorizes another launch, including a previously successful --check.
      phase = 'health recheck';
      runtime(previous);
      await backup.recheck();
      checkLauncher();
      await backup.recheck();
      checkPrevious();
    }
    /** @type {Recovery | undefined} */
    let evidence;
    if (backup) {
      phase = 'recovery verification';
      await backup.recheck();
      runtime(previous);
      evidence = {
        ...previous.binding,
        ...(planned ? { replaced: candidate.binding } : { rejected: candidate.binding }),
        databases: backup.databases,
        dumpManifestSha256: backup.dumpManifestSha256,
      };
    }
    return {
      candidateStatus,
      ...(failedRoute && { failedRoute }),
      ...(stoppedRoute && { healthRecheck: { route: stoppedRoute, status: 200 } }),
      restored: 'previous',
      ...(evidence && {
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
    const message = `Province rollback drill failed during ${phase}.`;
    if (phase === 'rollback' || phase === 'health recheck' || phase === 'recovery verification')
      throw new StoppedError(message);
    throw new DrillError(message);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** @param {typeof OFFLINE_RECOVERY | typeof OFFLINE_ROLLBACK | typeof OFFLINE_RECHECK} mode */
async function rehearseRecovery(mode) {
  // The restore library also calls rollbackProvinceDrill. Load the offline
  // transport only from this CLI, never when the library imports us.
  const { offlineRecovery, confirmHealthRecheck } = await import('./province-offline-recovery.mjs');
  const root = mkdtempSync(join(import.meta.dirname, '.province-offline-'));
  try {
    const adapter = await offlineRecovery(root, fixtureProfile(PREVIOUS), checkoutRevision());
    const planned = mode === OFFLINE_ROLLBACK;
    const guided = mode === OFFLINE_RECHECK;
    const report = await rollbackProvinceDrill(
      undefined,
      planned ? PLANNED_ROLLBACK : RECOVERY_FAULT,
      {
        ...adapter,
        unhealthyRestoredRoute: guided,
        confirmHealthRecheck: (route) => confirmHealthRecheck(route, guided),
      },
    );
    if (
      !report.recovery ||
      !report.restartRecommendation ||
      report.restored !== 'previous' ||
      (guided && report.healthRecheck?.route !== MY_QUOTATIONS)
    )
      throw new StoppedError('Province rollback drill failed during recovery verification.');
    return {
      mode: mode.slice(2),
      scenario: planned ? 'good' : RECOVERY_FAULT,
      recheckedTenants: adapter.tenantCount,
      ...report,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let prefix = '';
  try {
    if (
      args.length === 1 &&
      (args[0] === OFFLINE_RECOVERY || args[0] === OFFLINE_ROLLBACK || args[0] === OFFLINE_RECHECK)
    ) {
      const report = await rehearseRecovery(args[0]);
      process.stdout.write(JSON.stringify(report) + '\n');
    } else if (args.length) {
      throw new DrillError('Invalid province rollback drill arguments.');
    } else {
      for (const scenario of SCENARIOS) {
        prefix = scenario + ': ';
        const result = await rollbackProvinceDrill(undefined, scenario);
        process.stdout.write(JSON.stringify({ scenario, ...result }) + '\n');
      }
    }
  } catch (error) {
    const message = error instanceof DrillError ? error.message : 'Province rollback drill failed.';
    process.stderr.write(prefix + message + '\n');
    if (error instanceof StoppedError)
      process.stderr.write(
        'STOPPED — راه‌اندازی و اعمال مجدد تغییرات ممنوع است. نسخه، پشتیبان، نشانگرهای هر دو مستأجر و مسیرها را بررسی کنید.\n',
      );
    process.exitCode = 1;
  }
}
