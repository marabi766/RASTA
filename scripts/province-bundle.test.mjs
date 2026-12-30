import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { assertLauncherError } from './__tests__/province-start-errors.mjs';
import { profileDigest, recoveryPreflight } from './province-start.mjs';

const shared = ['asset', 'audit', 'document', 'identity', 'notification', 'organization'];
const combined = [...shared, 'economic', 'marketplace', 'procurement', 'supplier'];
const marker = 'offline-private-canary';
const maxEvidenceBytes = 4096;
const readOnlyFlags = ['--permission', '--allow-fs-read=' + resolve(import.meta.dirname, '..')];
const assetServer = 'postgresql://rasta_asset:' + marker + '@db.invalid';
const url = assetServer + '/rasta_asset';
const config = resolve(import.meta.dirname, '../packages/config/dist/index.js');
const appPathsManifest = 'web/.next/server/app-paths-manifest.json';
const webFailure = 'Incomplete or unsafe province deployment (web).';
const routesFailure =
  webFailure +
  ' Rebuild web for the selected modules and restore .next/server/app-paths-manifest.json with its compiled routes.\n';
const digestFailure =
  'Incomplete or unsafe province deployment (build digest). Build digest mismatch. ' +
  'Restore the trusted build and set RASTA_PROVINCE_BUILD_SHA256 from the independent build record for the same revision and profile. Never derive it from staging.\n';
const treeFailure =
  webFailure +
  ' Restore the complete production node_modules including workspace packages and their relative link targets.\n';

/** @param {string} asset @returns {string} */
function webAssetFailure(asset) {
  return `${webFailure} Restore web asset ${asset} from the complete web build for the selected modules.\n`;
}

/** @param {string} app @param {string} dependency @returns {string} */
function dependencyFailure(app, dependency) {
  const heading = `Incomplete or unsafe province deployment (${app}).`;
  return dependency.startsWith('@rasta/')
    ? `${heading} Rebuild workspace dependency ${dependency} at the matching revision and restore its package.json and dist/index.js in production node_modules.\n`
    : `${heading} Restore production dependency ${dependency} in node_modules from the same trusted build.\n`;
}

const loginPage = 'app/login/page.js';
const ordersPage = 'app/orders/page.js';
const demandsPage = 'app/procurement/demands/page.js';
const sellerPages = {
  '/marketplace/offers/page': 'app/marketplace/offers/page.js',
  '/marketplace/products/new/page': 'app/marketplace/products/new/page.js',
};
const returnPages = {
  '/returns/page': 'app/returns/page.js',
  '/returns/[id]/page': 'app/returns/[id]/page.js',
};
const rewardPages = {
  '/rewards/page': 'app/rewards/page.js',
  '/rewards/rules/page': 'app/rewards/rules/page.js',
};
const settingsPages = {
  '/procurement/aggregation-settings/page': 'app/procurement/aggregation-settings/page.js',
};
const rfqPages = {
  '/procurement/discovery/[id]/page': 'app/procurement/discovery/[id]/page.js',
  '/procurement/discovery/approvals/page': 'app/procurement/discovery/approvals/page.js',
};
const routeCode = 'throw Error("must not load route");';

/** @param {string[]} modules @returns {Record<string, string>} */
function appPathsFor(modules) {
  /** @type {Record<string, string>} */
  const paths = {
    '/login/page': loginPage,
    '/auth/login/route': 'app/auth/login/route.js',
    '/auth/callback/route': 'app/auth/callback/route.js',
    '/auth/session/route': 'app/auth/session/route.js',
    '/auth/logout/route': 'app/auth/logout/route.js',
  };
  if (modules.includes('parts')) {
    paths['/marketplace/page'] = 'app/marketplace/page.js';
    paths['/marketplace/[productId]/page'] = 'app/marketplace/[productId]/page.js';
    Object.assign(paths, sellerPages, returnPages);
    paths['/orders/page'] = ordersPage;
    paths['/orders/[id]/page'] = 'app/orders/[id]/page.js';
  }
  if (modules.includes('procurement')) {
    Object.assign(paths, settingsPages);
    paths['/procurement/demands/page'] = demandsPage;
    paths['/procurement/demands/[id]/page'] = 'app/procurement/demands/[id]/page.js';
    paths['/procurement/discovery/page'] = 'app/procurement/discovery/page.js';
    paths['/procurement/discovery/aggregations/[id]/page'] =
      'app/procurement/discovery/aggregations/[id]/page.js';
  }
  if (modules.includes('rfq')) Object.assign(paths, rfqPages);
  if (modules.includes('rewards')) Object.assign(paths, rewardPages);
  if (modules.includes('insurance')) {
    paths['/assets/page'] = 'app/assets/page.js';
    paths['/assets/[id]/page'] = 'app/assets/[id]/page.js';
    paths['/assets/[id]/timeline/page'] = 'app/assets/[id]/timeline/page.js';
  }
  return paths;
}

/** @param {string} name */
function workspaceVersion(name) {
  const file = resolve(
    import.meta.dirname,
    '../packages',
    name.slice('@rasta/'.length),
    'package.json',
  );
  return JSON.parse(readFileSync(file, 'utf8')).version;
}

/** @param {string[]} modules @param {string} [provinceId] */
function profile(modules, provinceId = 'آزمایش') {
  return JSON.stringify({ provinceId, modules });
}

/** @param {string[]} modules @param {string} [provinceId] @returns {string} */
function targetEvidence(modules, provinceId) {
  const targetDigest = profileDigest(JSON.parse(profile(modules, provinceId)));
  return (
    JSON.stringify({
      format: 'province-change-evidence-v1',
      targetDigest,
      modules: [...modules].sort(),
    }) + '\n'
  );
}

/** @param {string} path @param {string} data */
function put(path, data = '') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

/**
 * @param {string} script
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {string} [input]
 * @param {string[]} [flags]
 */
function run(script, args, env, input, flags = []) {
  const result = spawnSync(process.execPath, [...flags, script, ...args], {
    cwd: dirname(script),
    env,
    input,
    timeout: 15_000,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stdout + result.stderr, /offline-private-canary|آزمایش/);
  return result;
}

/** @param {string} build @param {string} selection */
function measure(build, selection) {
  const measured = run(join(import.meta.dirname, 'province-build-digest.mjs'), [build], {
    RASTA_PROVINCE_PROFILE: selection,
  });
  assert.equal(measured.status, 0, measured.stderr);
  assert.match(measured.stdout, /^[a-f0-9]{64}\n$/);
  return measured.stdout.trim();
}

/**
 * @param {import('node:test').TestContext} t
 * @param {string[]} buildModules
 * @param {(build: string) => void} [prepareBuild]
 */
function fixture(t, buildModules = ['parts', 'procurement', 'rfq'], prepareBuild) {
  const root = mkdtempSync(join(import.meta.dirname, '.province-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const build = join(root, 'trusted-build');
  const stage = join(root, 'staging');
  const output = join(root, 'bundle');
  const runtime = join(output, 'runtime');
  const apps = ['web', 'api-gateway', ...combined.map((name) => name + '-service')];
  for (const app of apps) {
    const dir = join(build, app);
    const web = app === 'web';
    const manifest = JSON.parse(
      readFileSync(
        resolve(import.meta.dirname, '..', web ? 'apps' : 'services', app, 'package.json'),
        'utf8',
      ),
    );
    put(
      join(dir, 'package.json'),
      JSON.stringify({
        name: manifest.name,
        version: manifest.version,
        scripts: { start: marker },
      }),
    );
    put(join(dir, '.env.migrator'), marker);
    put(join(dir, 'prisma/migrations/fixture.sql'), marker);
    const deps = join(dir, 'node_modules');
    for (const name of Object.keys(manifest.dependencies)) {
      if (name === '@rasta/config') continue;
      const workspace = name.startsWith('@rasta/');
      let version = workspace ? workspaceVersion(name) : undefined;
      if (web && name === 'next') version = manifest.dependencies.next;
      put(join(deps, name, 'package.json'), JSON.stringify({ name, version }));
      if (workspace) put(join(deps, name, 'dist/index.js'));
    }
    // A portable pnpm link and a synthetic entry point. Only the guard loads real config.
    put(
      join(deps, '.pnpm/config/dist/index.js'),
      'module.exports = require(process.env.FIXTURE_CONFIG);',
    );
    const configManifest = JSON.stringify({
      name: '@rasta/config',
      version: workspaceVersion('@rasta/config'),
      main: 'dist/index.js',
    });
    put(join(deps, '.pnpm/config/package.json'), configManifest);
    symlinkSync('../.pnpm/config', join(deps, '@rasta/config'));
    const sentinel = 'process.stdout.write(process.env.NODE_ENV)';
    if (web) {
      for (const file of [
        '.next/BUILD_ID',
        '.next/required-server-files.json',
        '.next/server/server-reference-manifest.json',
        '.next/static/fixture.js',
        'public/fixture.svg',
        'next.config.mjs',
        'discovery-pages.cjs',
        'upload-limit.cjs',
      ])
        put(join(dir, file));
      const paths = appPathsFor(buildModules);
      put(join(build, appPathsManifest), JSON.stringify(paths));
      for (const page of Object.values(paths))
        put(join(build, dirname(appPathsManifest), page), routeCode);
      put(join(dir, '.next/cache/fixture'), marker);
      put(join(deps, 'next/dist/bin/next'), sentinel);
    } else {
      put(join(dir, 'dist/main.js'), sentinel);
      if (app === 'api-gateway') {
        put(join(dir, 'dist/proxy/gateway.controller.js'), 'throw Error("must not load");');
        put(join(deps, '.pnpm/other/package.json'), configManifest);
        put(join(deps, '.pnpm/other/dist/index.js'), 'throw Error("other build");');
      } else put(join(dir, 'dist/generated/prisma/index.js'));
    }
  }
  prepareBuild?.(build);
  const pin = measure(build, profile(buildModules));
  renameSync(build, stage);
  put(join(stage, 'construction-service/dist/main.js'), marker);
  /** @param {string[]} modules @param {string | null} digest @param {string} [provinceId] */
  function pack(modules = buildModules, digest = pin, provinceId) {
    return run(join(import.meta.dirname, 'province-bundle.mjs'), [stage, output], {
      RASTA_PROVINCE_PROFILE: profile(modules, provinceId),
      RASTA_PROVINCE_BUILD_SHA256: digest ?? undefined,
      ASSET_SERVICE_URL: 'https://' + marker + '.invalid',
      DATABASE_URL_ASSET: url,
      DATABASE_URL_ASSET_MIGRATOR: marker,
      POSTGRES_PASSWORD_ASSET_MIGRATOR: marker,
    });
  }
  /** @param {string} [input] @param {{digest?: string | null, readOnly?: boolean}} [options] */
  function reviewed(input, { digest = pin, readOnly = false } = {}) {
    // Refusals must give the expected error even with writes and child processes denied.
    // Normal copying needs fs.symlink for workspace dependencies.
    return run(
      join(import.meta.dirname, 'province-bundle.mjs'),
      ['--reviewed', stage, output],
      {
        RASTA_PROVINCE_PROFILE: profile(buildModules),
        RASTA_PROVINCE_BUILD_SHA256: digest ?? undefined,
      },
      input,
      readOnly ? readOnlyFlags : [],
    );
  }
  /** @param {string} app @param {NodeJS.ProcessEnv} env */
  function start(app, env) {
    return run(join(runtime, app, 'start.mjs'), [], {
      FIXTURE_CONFIG: config,
      RASTA_PROVINCE_PROFILE: profile(['rfq', 'parts', 'procurement']),
      ...env,
    });
  }
  return { stage, output, runtime, pack, reviewed, start, pin };
}

test('reviewed staging matches the configured target and only packages its selected apps', (t) => {
  const modules = ['rfq', 'procurement'];
  const { reviewed, stage, output, runtime } = fixture(t, modules);
  const crlf = '\r\n';
  const evidence =
    targetEvidence(modules)
      .trimEnd()
      .padEnd(maxEvidenceBytes - crlf.length) + crlf;
  assert.equal(Buffer.byteLength(evidence), maxEvidenceBytes);
  const result = reviewed(evidence);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, '');
  assert.deepEqual(readdirSync(dirname(stage)).sort(), ['bundle', 'staging']);
  assert.deepEqual(readdirSync(output).sort(), ['provisioning.json', 'runtime']);
  const services = [...shared, 'economic', 'procurement', 'supplier'];
  assert.deepEqual(
    readdirSync(runtime).sort(),
    ['web', 'api-gateway', ...services.map((name) => name + '-service')].sort(),
  );
  for (const app of readdirSync(runtime)) {
    const selection = JSON.parse(readFileSync(join(runtime, app, 'selection.json'), 'utf8'));
    assert.equal(selection.digest, JSON.parse(evidence).targetDigest);
  }
  assert.deepEqual(
    JSON.parse(readFileSync(join(runtime, appPathsManifest), 'utf8')),
    appPathsFor(modules),
  );
});

test('reviewed staging requires a configured profile and two paths', (t) => {
  const modules = ['parts'];
  const { stage, output, pin } = fixture(t, modules);
  const script = join(import.meta.dirname, 'province-bundle.mjs');
  const env = { RASTA_PROVINCE_BUILD_SHA256: pin };
  const evidence = targetEvidence(modules);
  const missing = run(script, ['--reviewed', stage, output], env, evidence, readOnlyFlags);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.equal(missing.stderr, 'Invalid or missing RASTA_PROVINCE_PROFILE.\n');
  for (const args of [
    ['--reviewed', stage],
    [stage, '--reviewed'],
    ['--reviewed', stage, output, marker],
  ]) {
    const configured = { ...env, RASTA_PROVINCE_PROFILE: profile(modules) };
    const result = run(script, args, configured, evidence, readOnlyFlags);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Expected \[--reviewed\]/);
  }
  assert.equal(existsSync(output), false);
});

test('reviewed staging refuses missing, foreign, stale or altered evidence before writing', (t) => {
  const modules = ['parts', 'procurement', 'rfq'];
  const { reviewed, stage, output } = fixture(t, modules);
  const evidence = targetEvidence(modules);
  // An untrusted staging tree cannot supply evidence when stdin is empty.
  put(join(stage, 'target-evidence.json'), evidence);
  const stale = ['parts', 'procurement']; // Same services, different RFQ selection.
  for (const input of [
    undefined,
    marker,
    targetEvidence(modules, 'دیگر'),
    targetEvidence(stale),
    JSON.stringify({ ...JSON.parse(evidence), modules: stale }),
    JSON.stringify({ ...JSON.parse(evidence), note: marker }),
    evidence.padEnd(maxEvidenceBytes + 1),
  ]) {
    const result = reviewed(input, { readOnly: true });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'Change evidence does not match the active province profile.\n');
    assert.equal(existsSync(output), false);
    assert.deepEqual(readdirSync(dirname(stage)), ['staging']);
  }
});

test('matching evidence still requires an independent pin for the staged bytes', (t) => {
  const modules = ['parts'];
  const { reviewed, stage, output } = fixture(t, modules);
  const evidence = targetEvidence(modules);
  const missing = reviewed(evidence, { digest: null, readOnly: true });
  assert.equal(missing.status, 1);
  assert.equal(missing.stderr, 'Missing or invalid province build digest.\n');
  assert.equal(existsSync(output), false);
  put(join(stage, 'api-gateway/dist/main.js'), 'throw Error("must not run");');
  const changed = reviewed(evidence);
  assert.equal(changed.status, 1);
  assert.equal(changed.stdout, '');
  assert.equal(changed.stderr, digestFailure);
  assert.equal(existsSync(output), false);
});

for (const [modules, services] of [
  [['procurement'], [...shared, 'procurement', 'supplier']],
  [
    ['procurement', 'rfq'],
    [...shared, 'economic', 'procurement', 'supplier'],
  ],
  [['parts'], [...shared, 'economic', 'marketplace', 'supplier']],
  [['parts', 'procurement'], combined],
  [
    ['parts', 'rewards'],
    [...shared, 'economic', 'marketplace', 'supplier'],
  ],
  [['rfq', 'procurement', 'parts'], combined],
]) {
  test(modules.join('+') + ' ships only selected applications and splits settings', (t) => {
    const { pack, stage, output, runtime } = fixture(t, modules);
    const result = pack(modules);
    assert.equal(result.status, 0, result.stderr);
    const relocatedManifest = join(runtime, appPathsManifest);
    assert.ok(lstatSync(relocatedManifest).isFile());
    const paths = appPathsFor(modules);
    assert.equal(readFileSync(relocatedManifest, 'utf8'), JSON.stringify(paths));
    for (const page of Object.values(paths)) {
      const relocatedPage = join(dirname(relocatedManifest), page);
      assert.ok(lstatSync(relocatedPage).isFile());
      assert.equal(readFileSync(relocatedPage, 'utf8'), routeCode);
    }
    const next = join(runtime, 'web/node_modules/next/package.json');
    const web = resolve(import.meta.dirname, '../apps/web/package.json');
    assert.equal(
      JSON.parse(readFileSync(next, 'utf8')).version,
      JSON.parse(readFileSync(web, 'utf8')).dependencies.next,
    );
    assert.deepEqual(
      readdirSync(runtime).sort(),
      ['web', 'api-gateway', ...services.map((name) => name + '-service')].sort(),
    );
    assert.deepEqual(
      JSON.parse(readFileSync(join(output, 'provisioning.json'), 'utf8')),
      services
        .flatMap((name) =>
          ['DATABASE_URL_', 'POSTGRES_PASSWORD_'].map(
            (prefix) => prefix + name.toUpperCase() + '_MIGRATOR',
          ),
        )
        .sort(),
    );
    for (const file of readdirSync(output, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const path = join(file.parentPath, file.name);
      const data = readFileSync(path, 'utf8');
      assert.doesNotMatch(data, /offline-private-canary|آزمایش/);
      if (relative(output, path) !== 'provisioning.json') assert.doesNotMatch(data, /_MIGRATOR/);
    }
    const applications = new Map();
    for (const app of readdirSync(runtime)) {
      const staged = JSON.parse(readFileSync(join(stage, app, 'package.json'), 'utf8'));
      const bundled = JSON.parse(readFileSync(join(runtime, app, 'package.json'), 'utf8'));
      assert.equal(bundled.version, staged.version);
      const linked = join(runtime, app, 'node_modules/@rasta/config');
      assert.ok(lstatSync(linked).isSymbolicLink());
      assert.equal(
        JSON.parse(readFileSync(join(linked, 'package.json'), 'utf8')).version,
        workspaceVersion('@rasta/config'),
      );
      const selection = JSON.parse(readFileSync(join(runtime, app, 'selection.json'), 'utf8'));
      applications.set(app, { name: bundled.name, selection });
      assert.equal(
        selection.databaseSetting,
        app.endsWith('-service') ? 'DATABASE_URL_' + app.split('-')[0].toUpperCase() : null,
      );
    }
    const digest = profileDigest(JSON.parse(profile(modules)));
    assert.deepEqual(
      recoveryPreflight(services, digest, (app) => applications.get(app)),
      services.map((service) => ({ service, database: 'rasta_' + service })),
    );
    assert.equal(pack(['insurance']).status, 1);
    assert.ok(existsSync(join(runtime, 'supplier-service/dist/main.js')));
  });
}

for (const modules of [['insurance'], ['parts', 'procurement', 'rfq']]) {
  test(modules.join('+') + ' scopes the notification asset origin to insurance', (t) => {
    const app = 'notification-service';
    const enabled = modules.includes('insurance');
    const origin = 'https://asset.invalid/';
    const { pack, runtime, start } = fixture(t, modules, (build) => {
      put(
        join(build, app, 'dist/main.js'),
        "process.stdout.write(process.env.ASSET_SERVICE_URL === 'https://asset.invalid/' ? 'selected' : process.env.ASSET_SERVICE_URL === undefined ? 'absent' : 'unexpected');",
      );
    });
    const result = pack();
    assert.equal(result.status, 0, result.stderr);
    for (const name of readdirSync(runtime)) {
      const selection = readFileSync(join(runtime, name, 'selection.json'), 'utf8');
      assert.doesNotMatch(selection, /offline-private-canary/);
      assert.equal(
        JSON.parse(selection).notificationAssetSetting,
        enabled && name === app ? 'ASSET_SERVICE_URL' : undefined,
      );
    }

    const env = {
      RASTA_PROVINCE_PROFILE: profile(modules),
      DATABASE_URL_NOTIFICATION: 'postgresql://rasta_notification@db.invalid/rasta_notification',
    };
    const absent = start(app, env);
    assert.equal(absent.status, 0, absent.stderr);
    assert.equal(absent.stdout, 'absent');
    const configured = start(app, { ...env, ASSET_SERVICE_URL: origin });
    assert.equal(configured.status, 0, configured.stderr);
    assert.equal(configured.stdout, enabled ? 'selected' : 'absent');
    if (enabled) {
      for (const invalid of [
        'https://' + marker + '@asset.invalid',
        origin + 'v1/..',
        origin + '?' + marker,
        origin + '#' + marker,
        'ftp://asset.invalid',
      ]) {
        const rejected = start(app, { ...env, ASSET_SERVICE_URL: invalid });
        assert.equal(rejected.status, 1);
        assert.equal(rejected.stdout, '');
        assertLauncherError(rejected.stderr, 'asset');
      }
    }
    const path = join(runtime, app, 'selection.json');
    const changed = JSON.parse(readFileSync(path, 'utf8'));
    changed.notificationAssetSetting = enabled ? 'IDENTITY_SERVICE_URL' : 'ASSET_SERVICE_URL';
    put(path, JSON.stringify(changed));
    assert.equal(start(app, { ...env, ASSET_SERVICE_URL: origin }).status, 1);
  });
}

for (const { change, modules, provinceId } of [
  { change: 'province', modules: ['parts', 'rewards'], provinceId: marker },
  { change: 'modules', modules: ['parts'] },
]) {
  test('a change of ' + change + ' invalidates the pin even with identical services', (t) => {
    const { pack, stage, output, pin } = fixture(t, ['parts', 'rewards']);
    const changed = measure(stage, profile(modules, provinceId));
    assert.notEqual(changed, pin);
    const result = pack(modules, pin, provinceId);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, digestFailure);
    assert.equal(existsSync(output), false);
    const matching = pack(modules, changed, provinceId);
    assert.equal(matching.status, 0, matching.stderr);
  });
}

test('only an independent, well-formed matching build pin authorizes assembly', (t) => {
  const { pack, stage, output, pin } = fixture(t);
  const wrongPin = '0'.repeat(64);
  put(join(stage, 'RASTA_PROVINCE_BUILD_SHA256'), wrongPin);
  for (const digest of [null, marker, wrongPin]) {
    const result = pack(undefined, digest);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(
      result.stderr,
      digest === wrongPin ? digestFailure : 'Missing or invalid province build digest.\n',
    );
    assert.equal(existsSync(output), false);
  }
  // Neither module order nor ignored build cache is part of the shipped tree.
  put(join(stage, 'web/.next/cache/fixture'), 'different');
  const reordered = ['rfq', 'procurement', 'parts'];
  assert.equal(measure(stage, profile(reordered)), pin);
  const result = pack(reordered);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

for (const path of [
  'api-gateway/dist/main.js',
  'api-gateway/dist/proxy/gateway.controller.js',
  'web/.next/static/fixture.js',
  join(dirname(appPathsManifest), ordersPage),
  'marketplace-service/dist/main.js',
  'procurement-service/dist/generated/prisma/index.js',
  'api-gateway/node_modules/@rasta/contracts/dist/index.js',
  'web/node_modules/.pnpm/config/dist/index.js',
  'supplier-service/node_modules/.pnpm/config/dist/extra.js',
]) {
  test('same-version mixed build fails without loading ' + path, (t) => {
    const { pack, stage, output } = fixture(t);
    put(join(stage, path), 'process.stdout.write("' + marker + '"); process.exit(93);');
    const result = pack();
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, digestFailure);
    assert.equal(existsSync(output), false);
  });
}

test('retargeting a workspace link to another internal copy invalidates the pin', (t) => {
  const { pack, stage, output } = fixture(t);
  const link = join(stage, 'api-gateway/node_modules/@rasta/config');
  rmSync(link);
  symlinkSync('../.pnpm/other', link);
  const result = pack();
  assert.equal(result.status, 1);
  assert.equal(result.stderr, digestFailure);
  assert.equal(existsSync(output), false);
});

test('parts marketplace requires a supplier origin without disclosing invalid settings', (t) => {
  const modules = ['parts'];
  const { pack, start } = fixture(t, modules);
  assert.equal(pack().status, 0);
  const env = {
    RASTA_PROVINCE_PROFILE: profile(modules),
    DATABASE_URL_MARKETPLACE: url.replaceAll('rasta_asset', 'rasta_marketplace'),
  };
  for (const supplier of [
    undefined,
    marker,
    'ftp://supplier.invalid',
    'https://user:' + marker + '@supplier.invalid',
    'https://supplier.invalid/v1',
    'https://supplier.invalid/?' + marker,
    'https://supplier.invalid/#' + marker,
  ]) {
    const result = start('marketplace-service', { ...env, SUPPLIER_SERVICE_URL: supplier });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assertLauncherError(result.stderr, 'supplier');
  }
  const result = start('marketplace-service', {
    ...env,
    SUPPLIER_SERVICE_URL: 'https://supplier.invalid/',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'production');
});

test('launch guard binds the province and accepts only its own runtime role', (t) => {
  const { pack, start } = fixture(t);
  assert.equal(pack(['parts', 'procurement', 'rfq']).status, 0);
  for (const app of ['api-gateway', 'web']) {
    const result = start(app, {});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'production');
  }
  for (const service of combined) {
    const result = start(service + '-service', {
      ...(service === 'marketplace'
        ? { SUPPLIER_SERVICE_URL: 'http://supplier.invalid:3108' }
        : {}),
      ['DATABASE_URL_' + service.toUpperCase()]: url.replaceAll('rasta_asset', 'rasta_' + service),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'production');
  }
  const web = start('web', { DATABASE_URL_ASSET: url });
  assert.equal(web.status, 1);
  assertLauncherError(web.stderr, 'inherited');
  for (const [issue, extra] of [
    ['database', { DATABASE_URL_ASSET: undefined }],
    ['database', { DATABASE_URL_ASSET: marker }],
    ['database', { DATABASE_URL_ASSET: url.replace('postgresql:', 'https:') }],
    ['database', { DATABASE_URL_ASSET: url.replace('rasta_asset', 'rasta_identity') }],
    ['inherited', { PGDATABASE: 'rasta_identity' }],
    ['inherited', { DATABASE_URL: url }],
    ['inherited', { DATABASE_URL_INVENTORY: url }],
    ['credentials', { OTHER: url.replace('rasta_asset', 'rasta_asset_migrator') }],
    ['credentials', { POSTGRES_PASSWORD_ASSET_MIGRATOR: marker }],
    ['mismatch', { RASTA_PROVINCE_PROFILE: profile(['parts']) }],
    ['mismatch', { RASTA_PROVINCE_PROFILE: profile(['parts', 'procurement', 'rfq'], marker) }],
  ]) {
    const result = start('asset-service', { DATABASE_URL_ASSET: url, ...extra });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assertLauncherError(result.stderr, issue);
  }
});

test('launch guard requires one explicit restore target for the runtime role', async (t) => {
  const { pack, start } = fixture(t);
  assert.equal(pack(['parts', 'procurement', 'rfq']).status, 0);
  for (const target of [
    '',
    '/',
    '/rasta_identity',
    '/unlisted',
    '/rasta_asset/',
    '/rasta_asset/rasta_identity',
    '/rasta_asset%2Frasta_identity',
    '/rasta_identity/../rasta_asset',
    '/unlisted/%2e%2e/rasta_asset',
    '/rasta_asset#rasta_identity',
    '/rasta_asset?dbname=rasta_identity',
    '/rasta_asset?db=unlisted',
    '/rasta_asset?database=rasta_asset&data%62ase=unlisted',
    '/rasta_asset?DBNAME=rasta_asset',
    '/rasta_asset?service=other',
    '/rasta_asset?user=rasta_asset',
    '/rasta_asset?host=other.invalid',
    '/rasta_asset?hostaddr=192.0.2.1',
    '/rasta_asset?port=6543',
    '/rasta_asset?HoSt=db.invalid',
    '/rasta_asset?HostAddr=192.0.2.1',
    '/rasta_asset?PoRt=5432',
    '/rasta_asset?schema=public&h%6Fst=other.invalid',
    '/rasta_asset?host%61ddr=192.0.2.1',
    '/rasta_asset?sslmode=require&%70ort=6543',
    '/rasta_asset?host=db.invalid&host=other.invalid',
    '/rasta_asset?hostaddr=192.0.2.1&hostaddr=192.0.2.2',
    '/rasta_asset?port=6543&port=5432',
  ]) {
    await t.test(target || 'absent path', () => {
      const result = start('asset-service', { DATABASE_URL_ASSET: assetServer + target });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assertLauncherError(result.stderr, 'database');
    });
  }
  const matching = start('asset-service', {
    DATABASE_URL_ASSET: url.replace('postgresql:', 'postgres:') + '?schema=public&sslmode=require',
  });
  assert.equal(matching.status, 0, matching.stderr);
  assert.equal(matching.stdout, 'production');
});

const assetEnv = { DATABASE_URL_ASSET: url };
const identityEnv = { DATABASE_URL_IDENTITY: url.replaceAll('rasta_asset', 'rasta_identity') };
for (const { app, databaseSetting, forgedEnv, validEnv } of [
  {
    app: 'asset-service',
    databaseSetting: 'DATABASE_URL_IDENTITY',
    forgedEnv: identityEnv,
    validEnv: assetEnv,
  },
  { app: 'identity-service', databaseSetting: null, forgedEnv: {}, validEnv: identityEnv },
  { app: 'web', databaseSetting: 'DATABASE_URL_ASSET', forgedEnv: assetEnv, validEnv: {} },
  { app: 'api-gateway', databaseSetting: 'DATABASE_URL_ASSET', forgedEnv: assetEnv, validEnv: {} },
]) {
  test(app + ' refuses inconsistent database metadata before loading its entry point', (t) => {
    const { pack, runtime, start } = fixture(t);
    assert.equal(pack(['parts', 'procurement', 'rfq']).status, 0);
    const path = join(runtime, app, 'selection.json');
    const selection = JSON.parse(readFileSync(path, 'utf8'));
    put(path, JSON.stringify({ ...selection, databaseSetting }));
    // Neither honoring the forgery nor silently ignoring it is safe.
    for (const env of [forgedEnv, validEnv]) {
      const result = start(app, env);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assertLauncherError(result.stderr, 'bundle');
    }
  });
}

test('a matching database setting cannot enable a service outside the profile', (t) => {
  const { pack, runtime, start } = fixture(t);
  assert.equal(pack(['parts', 'procurement', 'rfq']).status, 0);
  const dir = join(runtime, 'asset-service');
  put(join(dir, 'package.json'), JSON.stringify({ name: '@rasta/inventory-service' }));
  const path = join(dir, 'selection.json');
  const { digest } = JSON.parse(readFileSync(path, 'utf8'));
  put(path, JSON.stringify({ digest, databaseSetting: 'DATABASE_URL_INVENTORY' }));
  const result = start('asset-service', {
    DATABASE_URL_INVENTORY: url.replaceAll('rasta_asset', 'rasta_inventory'),
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assertLauncherError(result.stderr, 'disabled');
});

for (const app of ['web', 'api-gateway', 'procurement-service']) {
  for (const problem of ['missing', 'mismatched']) {
    test(`${app} with a ${problem} version leaves no output`, (t) => {
      const { pack, stage, output } = fixture(t);
      const path = join(stage, app, 'package.json');
      const staged = JSON.parse(readFileSync(path, 'utf8'));
      if (problem === 'missing') delete staged.version;
      else staged.version = '0.0.0-' + marker;
      put(path, JSON.stringify(staged));

      const result = pack(['parts', 'procurement', 'rfq']);
      assert.equal(result.status, 1);
      assert.equal(result.stderr, `Incomplete or unsafe province deployment (${app}).\n`);
      assert.equal(existsSync(output), false);
    });
  }
}

for (const [app, dependency] of [
  ['web', 'next'],
  ['web', '@rasta/config'],
  ['api-gateway', '@rasta/contracts'],
  ['procurement-service', '@rasta/sealing'],
]) {
  for (const problem of ['missing', 'mismatched']) {
    test(`${app} rejects a ${problem} ${dependency} version even with a matching pin`, (t) => {
      const { pack, output } = fixture(t, ['procurement'], (build) => {
        const path = join(build, app, 'node_modules', dependency, 'package.json');
        const staged = JSON.parse(readFileSync(path, 'utf8'));
        if (problem === 'missing') delete staged.version;
        else staged.version = '0.0.0-' + marker;
        put(path, JSON.stringify(staged));
      });
      const result = pack();
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, dependencyFailure(app, dependency));
      assert.equal(existsSync(output), false);
    });
  }
}

for (const modules of [['parts'], ['rewards'], ['procurement'], ['parts', 'procurement', 'rfq']]) {
  for (const route of Object.keys(appPathsFor(modules))) {
    test(`${modules.join('+')} rejects a pinned manifest missing ${route}`, (t) => {
      const { pack, output } = fixture(t, modules, (build) => {
        // Keep the compiled file and remove only its manifest entry before measuring the pin.
        const paths = appPathsFor(modules);
        delete paths[route];
        put(join(build, appPathsManifest), JSON.stringify(paths));
      });
      const result = pack();
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, routesFailure);
      assert.equal(existsSync(output), false);
    });
  }
}

for (const { modules, pages } of [
  { modules: ['parts'], pages: { ...sellerPages, ...returnPages } },
  { modules: ['parts', 'rewards'], pages: rewardPages },
  { modules: ['procurement'], pages: settingsPages },
  { modules: ['procurement', 'rfq'], pages: rfqPages },
]) {
  for (const [route, page] of Object.entries(pages)) {
    for (const problem of ['missing', 'swapped']) {
      test(`${modules.join('+')} rejects a pinned build with a ${problem} ${page}`, (t) => {
        const { pack, output } = fixture(t, modules, (build) => {
          const server = join(build, dirname(appPathsManifest));
          if (problem === 'missing') {
            rmSync(join(server, page));
            return;
          }
          // Swap with an unselected page so only the required route can catch the mismatch.
          const paths = appPathsFor(modules);
          const optional = modules.includes('parts') ? '/procurement/demands/page' : '/orders/page';
          paths[route] = `app${optional}.js`;
          paths[optional] = page;
          put(join(server, paths[route]), routeCode);
          put(join(build, appPathsManifest), JSON.stringify(paths));
        });
        const result = pack();
        assert.equal(result.status, 1);
        assert.equal(result.stdout, '');
        assert.equal(result.stderr, routesFailure);
        assert.equal(existsSync(output), false);
      });
    }
  }
}

/** @param {unknown} target @returns {string} */
function withDemandsTarget(target) {
  return JSON.stringify({
    ...appPathsFor(['parts', 'procurement']),
    '/procurement/demands/page': target,
  });
}

/** @type {[string, string | ((manifest: string) => void), string?][]} */
const invalidAppPaths = [
  ['missing', (path) => rmSync(path)],
  [
    'directory',
    (path) => {
      rmSync(path);
      mkdirSync(path);
    },
  ],
  [
    'linked parent outside server',
    (path) => {
      symlinkSync('../static', join(dirname(path), 'linked'));
      put(path, withDemandsTarget('linked/fixture.js'));
    },
    webFailure + '\n', // Unsafe links are rejected during copy, before route validation.
  ],
  ['malformed JSON', '{'],
  ['null', 'null'],
  ['array', JSON.stringify([ordersPage])],
  ['empty object', '{}'],
  [
    'swapped login and orders pages',
    JSON.stringify({
      ...appPathsFor(['parts', 'procurement']),
      '/login/page': ordersPage,
      '/orders/page': loginPage,
    }),
  ],
  ['demands page aliases orders page', withDemandsTarget(ordersPage)],
  [
    'swapped seller pages',
    JSON.stringify({
      ...appPathsFor(['parts', 'procurement']),
      '/marketplace/offers/page': sellerPages['/marketplace/products/new/page'],
      '/marketplace/products/new/page': sellerPages['/marketplace/offers/page'],
    }),
  ],
  [
    'session handler aliases logout handler',
    JSON.stringify({
      ...appPathsFor(['parts', 'procurement']),
      '/auth/session/route': 'app/auth/logout/route.js',
    }),
  ],
  [
    'invalid route key',
    JSON.stringify({ ...appPathsFor(['parts', 'procurement']), '': ordersPage }),
  ],
  ['non-string target', withDemandsTarget([ordersPage])],
  ['blank target', withDemandsTarget(' ')],
  ['missing target', withDemandsTarget('app/procurement/demands/missing.js')],
  ['directory target', withDemandsTarget('app/orders')],
  ['absolute target', withDemandsTarget('/' + ordersPage)],
  ['escaping target', withDemandsTarget('../static/fixture.js')],
];

for (const [problem, change, expected = routesFailure] of invalidAppPaths) {
  test(`web rejects app paths manifest with matching pin: ${problem}`, (t) => {
    const { pack, output } = fixture(t, ['parts', 'procurement'], (build) => {
      const path = join(build, appPathsManifest);
      if (typeof change === 'string') put(path, change);
      else change(path);
    });
    const result = pack();
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, expected);
    assert.equal(existsSync(output), false);
  });
}

test('missing module, artifact or production dependency leaves no output', (t) => {
  const { pack, stage, output } = fixture(t, ['procurement']);
  assert.equal(pack(['rfq']).status, 1);
  assert.equal(existsSync(output), false);
  for (const [entry, expected] of [
    ['supplier-service', 'Incomplete or unsafe province deployment (supplier-service).\n'],
    [
      'asset-service/dist/generated/prisma/index.js',
      'Incomplete or unsafe province deployment (asset-service).\n',
    ],
    ['web/.next', webAssetFailure('.next')],
    ['web/public', webAssetFailure('public')],
    ['web/next.config.mjs', webAssetFailure('next.config.mjs')],
    ['web/.next/static', webAssetFailure('.next/static')],
    ['web/.next/required-server-files.json', webAssetFailure('.next/required-server-files.json')],
    [
      'web/.next/server/server-reference-manifest.json',
      webAssetFailure('.next/server/server-reference-manifest.json'),
    ],
    ['web/node_modules/next/dist/bin/next', webAssetFailure('node_modules/next/dist/bin/next')],
    ['web/node_modules', treeFailure],
    ['web/node_modules/.pnpm/config', treeFailure],
    ['web/node_modules/@rasta/config', dependencyFailure('web', '@rasta/config')],
    [
      'api-gateway/node_modules/@rasta/contracts/dist/index.js',
      dependencyFailure('api-gateway', '@rasta/contracts'),
    ],
    ['api-gateway/node_modules/helmet/package.json', dependencyFailure('api-gateway', 'helmet')],
  ]) {
    renameSync(join(stage, entry), join(stage, 'removed'));
    const result = pack(['procurement']);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, expected);
    assert.equal(existsSync(output), false);
    renameSync(join(stage, 'removed'), join(stage, entry));
  }
});

test('a pinned file cannot stand in for the public asset directory', (t) => {
  const { pack, output } = fixture(t, ['parts'], (build) => {
    const assets = join(build, 'web/public');
    renameSync(assets, join(build, 'removed'));
    put(assets, marker);
  });
  const result = pack();
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, webAssetFailure('public'));
  assert.equal(existsSync(output), false);
});

for (const { modules, service, dependency } of [
  { modules: ['parts'], service: 'api-gateway', dependency: '@rasta/contracts' },
  { modules: ['procurement', 'rfq'], service: 'procurement-service', dependency: '@rasta/sealing' },
]) {
  test(`${modules.join('+')} publishes only after correcting staged inputs against the original pin`, (t) => {
    const { pack, stage, output, runtime } = fixture(t, modules);
    /** @type {[string, string | null, string][]} */
    const faults = [
      ['web/.next/BUILD_ID', null, webAssetFailure('.next/BUILD_ID')],
      [
        `${service}/node_modules/${dependency}/package.json`,
        marker,
        dependencyFailure(service, dependency),
      ],
      ['web/.next/static/fixture.js', marker, digestFailure],
    ];
    for (const [entry, replacement, expected] of faults) {
      const path = join(stage, entry);
      const original = readFileSync(path);
      if (replacement === null) rmSync(path);
      else put(path, replacement);
      const result = pack();
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, expected);
      assert.equal(existsSync(output), false);
      writeFileSync(path, original);
    }
    const retry = pack();
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(retry.stdout, '');
    assert.equal(retry.stderr, '');
    assert.deepEqual(readdirSync(output).sort(), ['provisioning.json', 'runtime']);
    const selected = modules.includes('parts') ? 'marketplace' : 'procurement';
    const services = [...shared, 'economic', 'supplier', selected];
    assert.deepEqual(
      readdirSync(runtime).sort(),
      ['web', 'api-gateway', ...services.map((name) => name + '-service')].sort(),
    );
  });
}

test('rejects credentials in copied trees and links escaping a deployment', (t) => {
  const { pack, stage, output } = fixture(t, ['parts']);
  const hidden = join(stage, 'asset-service/dist/.env.production');
  put(hidden, marker);
  assert.equal(pack(['parts']).status, 1);
  assert.equal(existsSync(output), false);
  rmSync(hidden);
  const nested = join(stage, 'asset-service/node_modules/@rasta/construction-service');
  put(join(nested, 'dist/main.js'), marker);
  assert.equal(pack(['parts']).status, 1);
  assert.equal(existsSync(output), false);
  rmSync(nested, { recursive: true });
  symlinkSync('../../construction-service', join(stage, 'asset-service/node_modules/other'));
  assert.equal(pack(['parts']).status, 1);
  assert.equal(existsSync(output), false);
});
