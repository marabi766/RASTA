// Explicit, offline test of a trusted production bundle (see docs/province-profile.md).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as httpServer } from 'node:http';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { assertLauncherError } from './__tests__/province-start-errors.mjs';
import { credentialFetch } from './credential-fetch.mjs';
import { profileDigest } from './province-start.mjs';

const workspace = realpathSync(join(import.meta.dirname, '..'));
const fullRoot = 'RASTA_PROVINCE_SMOKE_ROOT';
// Each reduced profile needs its own pinned bundle, even with the same services.
const partsRoot = 'RASTA_PROVINCE_PARTS_SMOKE_ROOT';
const rewardsRoot = 'RASTA_PROVINCE_REWARDS_SMOKE_ROOT';
const procurementRoot = 'RASTA_PROVINCE_PROCUREMENT_SMOKE_ROOT';
const insuranceRoot = 'RASTA_PROVINCE_INSURANCE_SMOKE_ROOT';
const preload = readFileSync(
  join(import.meta.dirname, '__tests__/province-smoke-preload.mjs'),
).toString('base64');
const policyProbe = readFileSync(
  join(import.meta.dirname, '__tests__/province-notification-smoke.mjs'),
).toString('base64');
const standingProbe = readFileSync(
  join(import.meta.dirname, '__tests__/province-asset-standing.mjs'),
).toString('base64');
// Assert the expected runtime independently of the deployment planner.
const sharedServices = ['asset', 'audit', 'document', 'identity', 'notification', 'organization'];
const partsServices = [...sharedServices, 'economic', 'marketplace', 'supplier'];
const purchasingServices = [...partsServices, 'procurement'];
const assetService = 'ASSET_SERVICE_URL';
const dossier = 'assets/A1/dossier';
const quotes = 'assets/A1/insurance-quotes';
const apiRoutes = {
  shared: {
    service: assetService,
    paths: ['assets', dossier, 'assets/A1/inspections', 'assets/A1/timeline'],
  },
  insurance: {
    service: assetService,
    paths: [
      'insurance-policies',
      'assets/A1/insurance-policies',
      'assets/A1/insurance-claims',
      quotes,
      'assets/A1/timeline?category=INSURANCE',
      'assets?expiringWithinDays=30',
    ],
  },
  parts: { service: 'MARKETPLACE_SERVICE_URL', paths: ['orders', 'returns'] },
  procurement: { service: 'PROCUREMENT_SERVICE_URL', paths: ['demand-requests', 'aggregations'] },
  rfq: { service: 'PROCUREMENT_SERVICE_URL', paths: ['rfqs', 'rfqs/R1/quotations/mine'] },
  inventory: { service: 'INVENTORY_SERVICE_URL', paths: ['warehouses'] },
  rewards: { service: 'ECONOMIC_SERVICE_URL', paths: ['rewards', 'rewards/me'] },
};
const approvalsPath = '/procurement/discovery/approvals';
const pagePaths = {
  parts: ['/orders', '/returns', '/returns/R1'],
  procurement: [
    '/procurement/aggregation-settings',
    '/procurement/demands',
    '/procurement/discovery',
    '/procurement/discovery?view=aggregations&cursor=next&ctx=abcdefghijklmnop',
  ],
  rfq: [
    approvalsPath,
    '/procurement/discovery?view=buyer&cursor=next&ctx=abcdefghijklmnop',
    '/procurement/discovery?view=supplier&cursor=next&ctx=abcdefghijklmnop',
  ],
  inventory: ['/inventory'],
  rewards: ['/rewards', '/rewards/rules'],
};
const host = '127.0.0.1';
const secret = () => randomBytes(32).toString('hex');
const launchTimeout = 30000;

function settings(app, port, dbPort, profile) {
  const address = host + ':' + port;
  const url = 'http://' + address;
  const redis = 'redis://' + address;
  const common = {
    NODE_ENV: 'production',
    RASTA_PROVINCE_PROFILE: profile,
    SMOKE_PORTS: String(port),
    OTEL_EXPORTER_OTLP_ENDPOINT: url,
    OIDC_ISSUER_URL: url,
  };
  if (app === 'web')
    return {
      ...common,
      NEXT_TELEMETRY_DISABLED: '1',
      API_GATEWAY_URL: url,
      OIDC_CLIENT_ID: 'sample',
      WEB_PUBLIC_ORIGIN: url,
      WEB_SESSION_SECRET: secret(),
      WEB_REDIS_URL: redis,
    };
  const auth = {
    ...common,
    OIDC_JWKS_URI: url,
    OIDC_AUDIENCE: 'sample',
    INTERNAL_TOKEN_SECRET: secret(),
  };
  if (app === 'api-gateway')
    return {
      ...auth,
      REDIS_URL: redis,
      GATEWAY_REVOCATION_LIST: 'off',
      KEYCLOAK_ATTRIBUTE_PROPAGATION_SECONDS: '10',
    };
  const name = app.replace(/-service$/, '');
  const owner = 'rasta_' + name;
  const database = 'DATABASE_URL_' + name.toUpperCase();
  const extra = {
    asset: { DOCUMENT_SERVICE_URL: url },
    document: {
      S3_ACCESS_KEY: 'sample',
      S3_SECRET_KEY: secret(),
      S3_ENDPOINT: url,
      DOCUMENT_CLAMAV_SOCKET_PATH: '/nonexistent/smoke.sock',
    },
    identity: {
      AUDIT_SERVICE_URL: url,
      KEYCLOAK_URL: url,
      KEYCLOAK_REALM: 'sample',
      KEYCLOAK_BACKEND_CLIENT_ID: 'sample',
      KEYCLOAK_BACKEND_CLIENT_SECRET: secret(),
    },
    economic: { ORGANIZATION_SERVICE_URL: url },
    marketplace: {
      TEMPORAL_ADDRESS: address,
      ECONOMIC_SERVICE_URL: url,
      ORGANIZATION_SERVICE_URL: url,
      SUPPLIER_SERVICE_URL: url,
    },
    notification: {
      IDENTITY_SERVICE_URL: url,
      ...(JSON.parse(profile).modules.includes('insurance') ? { [assetService]: url } : {}),
    },
    procurement: { SUPPLIER_SERVICE_URL: url },
  };
  return {
    ...auth,
    KAFKA_BROKERS: address,
    KAFKA_SSL: 'true',
    KAFKA_SASL_USERNAME: app,
    KAFKA_SASL_PASSWORD: secret(),
    SMOKE_DATABASE: database,
    [database]: `postgresql://${owner}:${secret()}@${host}:${dbPort}/${owner}?connect_timeout=2`,
    ...extra[name],
  };
}

function sandboxFlags(cwd) {
  return [
    '--permission',
    '--allow-fs-read=' + cwd,
    '--no-global-search-paths',
    '--import',
    'data:text/javascript;base64,' + preload,
  ];
}

function runIsolated(cwd, env, args, expectedStatus, issue) {
  const result = spawnSync(process.execPath, [...sandboxFlags(cwd), ...args], {
    cwd,
    // Suppress the preload's deliberate Prisma probe and allow no connections.
    env: { ...env, SMOKE_DATABASE: '', SMOKE_PORTS: '' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    timeout: launchTimeout,
    killSignal: 'SIGKILL',
  });
  assert.ok(!result.error, 'Launcher failed to run or timed out');
  assert.equal(result.signal, null);
  assert.equal(result.status, expectedStatus);
  // Never include captured settings in test diagnostics, even on regression.
  if (expectedStatus === 1) assertLauncherError(result.stderr, issue);
  else assert.ok(result.stderr === '', 'Unexpected launcher error');
  // The preload reports each listener, connection violation and Prisma attempt.
  const events = result.output[3].trim().split('\n');
  assert.equal(events.length, 1, 'Expected only the exit report');
  assert.ok(JSON.parse(events[0]).code === expectedStatus, 'Missing exit report');
  return result.stdout;
}

function assertInvocation(cwd, env, args, expectedStatus, { policyCase, issue } = {}) {
  const flags = policyCase ? ['--import', 'data:text/javascript;base64,' + policyProbe] : [];
  const output = runIsolated(
    cwd,
    { ...env, SMOKE_POLICY_CASE: policyCase },
    [...flags, 'start.mjs', ...args],
    expectedStatus,
    issue,
  );
  assert.ok(output === (policyCase ? 'policy checked\n' : ''), 'Unexpected launcher output');
}

test('packaged launcher --check validates settings without starting an application', async (t) => {
  const cwd = mkdtempSync(join(import.meta.dirname, '.province-check-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  copyFileSync(join(import.meta.dirname, 'province-start.mjs'), join(cwd, 'start.mjs'));
  // Keep the real configuration parser and its dependencies inside the sandbox.
  for (const name of ['config', 'contracts']) {
    cpSync(join(workspace, 'packages', name, 'dist'), join(cwd, 'node_modules/@rasta', name), {
      recursive: true,
    });
  }
  cpSync(
    realpathSync(join(workspace, 'packages/config/node_modules/zod')),
    join(cwd, 'node_modules/zod'),
    {
      recursive: true,
    },
  );

  // A normal start must reach the sentinel. No real service or database is involved.
  const started = 42;
  const sentinel = `process.exit(${started});`;
  mkdirSync(join(cwd, 'dist'));
  writeFileSync(join(cwd, 'dist/main.js'), sentinel);
  mkdirSync(join(cwd, 'node_modules/next/dist/bin'), { recursive: true });
  writeFileSync(join(cwd, 'node_modules/next/dist/bin/next'), sentinel);
  const profile = { provinceId: 'sample', modules: ['parts', 'procurement', 'rfq'] };
  const digest = profileDigest(profile);
  const selection = join(cwd, 'selection.json');
  for (const app of ['web', 'api-gateway', 'marketplace-service']) {
    const env = settings(app, 3200, 5432, JSON.stringify(profile));
    const databaseSetting = env.SMOKE_DATABASE ?? null;
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: '@rasta/' + app }));
    const metadata = JSON.stringify({ digest, databaseSetting });
    writeFileSync(selection, metadata);
    await t.test(app, () => {
      assertInvocation(cwd, env, [], started);
      if (app !== 'marketplace-service') assertInvocation(cwd, env, ['--check'], 0);
    });
    if (app !== 'marketplace-service') continue;

    const wrongRole = new URL(env.DATABASE_URL_MARKETPLACE);
    wrongRole.username = 'rasta_supplier';
    const marker = 'offline-private-canary';
    for (const [reason, issue, override] of [
      ['missing profile', 'profile', { RASTA_PROVINCE_PROFILE: undefined }],
      ['invalid profile JSON', 'profile', { RASTA_PROVINCE_PROFILE: '{"provinceId":"' + marker }],
      [
        'rfq without procurement',
        'profile',
        { RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: marker, modules: ['rfq'] }) },
      ],
      [
        'service disabled by the runtime profile',
        'disabled',
        {
          RASTA_PROVINCE_PROFILE: JSON.stringify({ ...profile, modules: ['procurement', 'rfq'] }),
        },
      ],
      [
        'different profile with the same services',
        'mismatch',
        {
          RASTA_PROVINCE_PROFILE: JSON.stringify({ ...profile, modules: ['parts', 'procurement'] }),
        },
      ],
      ['wrong database role', 'database', { DATABASE_URL_MARKETPLACE: wrongRole.href }],
      ['malformed database URL', 'database', { DATABASE_URL_MARKETPLACE: marker }],
      [
        'migrator role',
        'credentials',
        {
          DATABASE_URL_MARKETPLACE: wrongRole.href.replace(
            'rasta_supplier',
            'rasta_marketplace_migrator',
          ),
        },
      ],
      ['inherited database target', 'inherited', { PGDATABASE: marker }],
      [
        'supplier URL with a path',
        'supplier',
        { SUPPLIER_SERVICE_URL: 'https://supplier.invalid/' + marker },
      ],
    ]) {
      await t.test('rejects ' + reason, () =>
        assertInvocation(cwd, { ...env, ...override }, ['--check'], 1, { issue }),
      );
    }
    await t.test('rejects unexpected arguments without starting', () => {
      assertInvocation(cwd, env, ['--chek'], 1, { issue: 'usage' });
      assertInvocation(cwd, env, ['--check', marker], 1, { issue: 'usage' });
    });
    await t.test('rejects a foreign database selection', () => {
      writeFileSync(
        selection,
        JSON.stringify({ digest, databaseSetting: 'DATABASE_URL_SUPPLIER' }),
      );
      assertInvocation(cwd, env, ['--check'], 1, { issue: 'bundle' });
    });
    await t.test('suppresses parser details from broken bundle metadata', () => {
      writeFileSync(selection, marker);
      assertInvocation(cwd, env, ['--check'], 1, { issue: 'bundle' });
    });
    await t.test('accepts the corrected parts, procurement and rfq profile silently', () => {
      writeFileSync(selection, metadata);
      assertInvocation(cwd, env, ['--check'], 0);
    });
  }
});

function checkDependencies(app, cwd) {
  const manifest = join(workspace, app === 'web' ? 'apps' : 'services', app, 'package.json');
  const { dependencies } = JSON.parse(readFileSync(manifest, 'utf8'));
  const require = createRequire(join(cwd, 'start.mjs'));
  for (const name of Object.keys(dependencies)) {
    assert.ok(
      realpathSync(require.resolve(name)).startsWith(join(cwd, 'node_modules') + sep),
      name,
    );
  }
}

async function gatewayFixture(t, env, services) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const org = randomUUID();
  const requests = [];
  const ports = [env.SMOKE_PORTS];
  const upstreams = services.map((name) => name.toUpperCase() + '_SERVICE_URL');
  for (const name of ['OIDC_JWKS_URI', ...upstreams]) {
    const server = httpServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (name === 'OIDC_JWKS_URI' && request.url === '/') {
        response.end(
          JSON.stringify({
            keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'sample', alg: 'RS256' }],
          }),
        );
      } else {
        requests.push([
          name,
          request.method,
          request.url,
          Boolean(request.headers['x-internal-token']),
          request.headers['x-organization-id'] === org,
          Boolean(request.headers.authorization),
        ]);
        // A missing asset exercises private response headers without tripping
        // the upstream circuit breaker across repeated reads.
        response.writeHead(name === assetService ? 404 : 503).end('{}');
      }
    });
    server.listen(0, host);
    await once(server, 'listening');
    t.after(() => server.close());
    ports.push(server.address().port);
    env[name] = 'http://' + host + ':' + server.address().port;
  }
  env.SMOKE_PORTS = ports.join(',');
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    iss: env.OIDC_ISSUER_URL,
    aud: env.OIDC_AUDIENCE,
    sub: randomUUID(),
    rasta_uid: randomUUID(),
    org_id: org,
    org_ids: [org],
    org_roles: [org + ':FLEET_MANAGER'],
    iat,
    exp: iat + 60,
  };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const input = encode({ alg: 'RS256', kid: 'sample' }) + '.' + encode(claims);
  const token =
    input + '.' + sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
  return { requests, headers: { authorization: 'Bearer ' + token } };
}

async function probe(app, port, gateway, webOrigin, modules) {
  const get = (path, headers) => {
    const url = 'http://' + host + ':' + port + path;
    const signal = AbortSignal.timeout(5000);
    // Only the anonymous UI checks need to inspect a login redirect.
    return app === 'web'
      ? fetch(url, { redirect: 'manual', signal })
      : credentialFetch(url, { headers, signal });
  };
  if (app === 'api-gateway') {
    const routes = Object.entries(apiRoutes).flatMap(([name, { service, paths }]) =>
      paths.map((path) => ({
        path,
        service,
        enabled: name === 'shared' || modules.includes(name),
      })),
    );
    for (const { path } of routes) {
      const response = await get('/v1/' + path);
      assert.equal(response.status, 401, path);
      await response.body?.cancel();
    }
    assert.equal(gateway.requests.length, 0);
    for (const { path } of routes.filter((route) => route.enabled)) {
      const foreign = await get('/v1/' + path, {
        ...gateway.headers,
        'x-organization-id': randomUUID(),
      });
      assert.equal(foreign.status, 403, path);
      assert.equal((await foreign.json()).code, 'TENANT_MISMATCH', path);
      assert.equal(gateway.requests.length, 0, path);
    }
    for (const { path } of routes.filter((route) => !route.enabled)) {
      const response = await get('/v1/' + path, gateway.headers);
      assert.equal(response.status, 403, path);
      assert.equal((await response.json()).code, 'FORBIDDEN');
      assert.equal(gateway.requests.length, 0, path);
    }
    for (const { path, service } of routes.filter((route) => route.enabled)) {
      const response = await get('/v1/' + path, gateway.headers);
      await response.body?.cancel();
      assert.equal(response.status, service === assetService ? 404 : 503, path);
      if (path === dossier || path === quotes) {
        assert.equal(response.headers.get('cache-control'), 'private, no-store', path);
      }
      assert.deepEqual(gateway.requests.splice(0), [
        [service, 'GET', '/v1/' + path, true, true, true],
      ]);
    }
    return;
  }
  assert.equal(app, 'web');
  const enabled = ['/assets', '/assets/A1', '/assets/A1/timeline'];
  const disabled = [];
  for (const [name, paths] of Object.entries(pagePaths)) {
    const target = modules.includes(name) ? enabled : disabled;
    target.push(...paths);
  }
  // The preload binds an ephemeral internal port distinct from WEB_PUBLIC_ORIGIN.
  const login = new URL('/login', webOrigin);
  for (const path of enabled) {
    const response = await get(path);
    let target;
    if (response.status === 200 && (path === approvalsPath || pagePaths.rewards.includes(path))) {
      // Discovery and rewards loading boundaries can start streaming before the login redirect.
      const html = await response.text();
      const redirect =
        /<meta id="__next-page-redirect" http-equiv="refresh" content="1;url=([^"]+)"\/?>/.exec(
          html,
        );
      target = redirect?.[1];
    } else {
      assert.equal(response.status, 307, path);
      target = response.headers.get('location');
      await response.body?.cancel();
    }
    assert.ok(target, path);
    const location = new URL(target, webOrigin);
    assert.deepEqual([...location.searchParams], [['returnTo', path]], path);
    location.search = '';
    assert.equal(location.href, login.href, path);
  }
  for (const path of disabled) {
    const response = await get(path);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.has('location'), false, path);
    const cacheControl = response.headers.get('cache-control');
    assert.match(cacheControl, /(?:^|,)\s*private\s*(?:,|$)/i, path);
    assert.match(cacheControl, /(?:^|,)\s*no-store\s*(?:,|$)/i, path);
    const html = await response.text();
    assert.match(html, /dir="rtl"/);
    assert.match(html, /صفحه پیدا نشد/);
  }
}

async function boot(t, app, port, db, { runtime, profile, modules, services }) {
  const cwd = realpathSync(join(runtime, app));
  assert.equal(cwd, join(runtime, app));
  checkDependencies(app, cwd);
  const env = settings(app, port, db.port, profile);
  const initialConnections = db.connections;
  const gateway = app === 'api-gateway' ? await gatewayFixture(t, env, services) : undefined;
  // Prisma detects the host OpenSSL ABI before loading its packaged native engine.
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  const prismaFlags = env.SMOKE_DATABASE
    ? [
        '--allow-addons',
        '--allow-fs-read=/etc/os-release',
        '--allow-fs-read=/usr/lib/' + arch + '-linux-gnu',
      ]
    : [];
  assert.ok(
    process.platform === 'linux' && arch,
    'Expected a Debian Linux x64 or arm64 build host',
  );
  assertInvocation(cwd, env, ['--check'], 0);
  const started = performance.now();
  const child = spawn(process.execPath, [...sandboxFlags(cwd), ...prismaFlags, 'start.mjs'], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    timeout: launchTimeout,
    killSignal: 'SIGKILL',
  });
  const closed = once(child, 'close');
  // Never echo child output, which can include URLs or credentials.
  let output = '';
  const capture = (chunk) => {
    output = (output + chunk).slice(-65536);
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  let peak = 0;
  let listening = false;
  let prisma;
  try {
    for await (const line of createInterface({ input: child.stdio[3] })) {
      const event = JSON.parse(line);
      peak = Math.max(peak, event.maxRSS);
      assert.ok(!event.violation, event.violation);
      if (event.prisma) prisma = event.prisma;
      if (event.port) {
        assert.ok(
          !app.endsWith('-service'),
          'Service accepted traffic without database verification',
        );
        await probe(app, event.port, gateway, env.WEB_PUBLIC_ORIGIN, modules);
        listening = true;
        child.kill('SIGTERM');
      }
    }
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  } finally {
    await closed;
    if (output.includes('ERR_ACCESS_DENIED'))
      t.diagnostic('Node permission denied access outside the app');
    t.diagnostic(
      `elapsed=${Math.round(performance.now() - started)}ms peakRSS=${peak}KiB exit=${child.signalCode ?? child.exitCode} prisma=${prisma ?? '-'}`,
    );
  }
  if (!app.endsWith('-service')) {
    assert.ok(listening, 'HTTP probes did not run');
    if (gateway) assert.deepEqual(gateway.requests, [], 'Unexpected late dispatch');
    assert.equal(child.exitCode, 0);
    return;
  }
  assert.ok(prisma, 'Generated Prisma engine did not reach isolated database endpoint');
  assert.equal(child.exitCode, 1);
  assert.ok(
    db.connections - initialConnections >= 2,
    'Expected both Prisma and service bootstrap to contact the scoped database',
  );
  assert.ok(
    output.includes('RuntimeRoleUnverifiedError') && output.includes(env.SMOKE_DATABASE),
    'Unexpected bootstrap failure',
  );
  t.diagnostic('Database unavailable as designed. Service readiness untested.');
}

function trustedRuntime(rootVariable) {
  const root = process.env[rootVariable];
  assert.ok(root?.trim(), `Set ${rootVariable} to a trusted bundle`);
  const runtime = realpathSync(join(root, 'runtime'));
  assert.ok(
    !runtime.startsWith(workspace + sep) ||
      (process.env.RASTA_SMOKE_ALLOW_LOCAL_BUILD === '1' &&
        runtime.startsWith(join(workspace, 'build') + sep)),
    'Use a bundle outside the workspace',
  );
  return runtime;
}

// The two deployments share only a synthetic event and a checked wire response.
const recordedPolicy = JSON.stringify({
  organizationId: 'ORG-SEED-1',
  assetId: 'AST-SEED-1',
  policyId: 'INS_' + '0'.repeat(26),
  ownershipGeneration: 2,
});

function policyStanding(runtime, profile, scenario) {
  const cwd = join(runtime, 'asset-service');
  assert.equal(realpathSync(cwd), cwd);
  checkDependencies('asset-service', cwd);
  return runIsolated(
    cwd,
    {
      RASTA_PROVINCE_PROFILE: profile,
      SMOKE_POLICY_EVENT: recordedPolicy,
      SMOKE_POLICY_CASE: scenario,
    },
    ['--import', 'data:text/javascript;base64,' + standingProbe, '--eval', ''],
    0,
  );
}

for (const scenario of [
  'current',
  'transferred',
  'foreign',
  'stale',
  'detailed-negative',
  'missing',
  'refused',
  'unavailable',
  'directory-unavailable',
  'disabled',
]) {
  const enabled = scenario !== 'disabled';
  test(
    'recorded policy ownership in packaged notification-service / ' + scenario,
    {
      skip:
        enabled &&
        process.env[insuranceRoot] === undefined &&
        `Set ${insuranceRoot} for insurance coverage`,
    },
    () => {
      const app = 'notification-service';
      const runtime = trustedRuntime(enabled ? insuranceRoot : fullRoot);
      const cwd = join(runtime, app);
      assert.equal(realpathSync(cwd), cwd);
      checkDependencies(app, cwd);
      const modules = enabled ? ['insurance'] : ['parts', 'procurement', 'rfq'];
      const profile = JSON.stringify({ provinceId: 'sample', modules });
      const env = settings(app, 3200, 5432, profile);
      env.SMOKE_POLICY_EVENT = recordedPolicy;
      if (['current', 'transferred', 'foreign', 'stale', 'detailed-negative'].includes(scenario)) {
        env.SMOKE_POLICY_STANDING = policyStanding(runtime, profile, scenario);
      }
      assert.equal(Object.hasOwn(env, assetService), enabled);
      // Use a distinct origin from identity, including a stale inherited URL when disabled.
      if (scenario === 'missing') delete env[assetService];
      else env[assetService] = 'https://assets.example.invalid/';
      assertInvocation(cwd, env, ['--check'], 0, { policyCase: scenario });
    },
  );
}

async function smoke(t, rootVariable, modules, services) {
  const runtime = trustedRuntime(rootVariable);
  const profile = JSON.stringify({ provinceId: 'sample', modules });
  const apps = ['web', 'api-gateway', ...services.map((name) => name + '-service')];
  assert.deepEqual(readdirSync(runtime).sort(), [...apps].sort());
  const db = { connections: 0, port: 0 };
  const database = createServer((socket) => {
    db.connections++;
    socket.destroy();
  });
  database.listen(0, host);
  await once(database, 'listening');
  t.after(() => database.close());
  db.port = database.address().port;
  const unavailable = createServer((socket) => socket.destroy());
  unavailable.listen(0, host);
  await once(unavailable, 'listening');
  t.after(() => unavailable.close());
  const deployment = { runtime, profile, modules, services };
  for (const app of apps)
    await t.test(app, (child) => boot(child, app, unavailable.address().port, db, deployment));
  // Also catch stray dispatches when disabled upstreams happen to be configured.
  if (purchasingServices.some((name) => !services.includes(name))) {
    await t.test('gateway with disabled upstreams configured', (child) =>
      boot(child, 'api-gateway', unavailable.address().port, db, {
        ...deployment,
        services: [...purchasingServices, 'inventory'],
      }),
    );
  }
}

test('relocated production province deployment with full purchasing', (t) =>
  smoke(t, fullRoot, ['parts', 'procurement', 'rfq'], purchasingServices));

test(
  'relocated production province deployment with parts and procurement without RFQ',
  {
    skip:
      process.env[procurementRoot] === undefined &&
      `Set ${procurementRoot} for procurement without RFQ coverage`,
  },
  (t) => smoke(t, procurementRoot, ['parts', 'procurement'], purchasingServices),
);

test(
  'relocated production province deployment with parts and rewards',
  { skip: process.env[rewardsRoot] === undefined && `Set ${rewardsRoot} for rewards coverage` },
  (t) => smoke(t, rewardsRoot, ['parts', 'rewards'], partsServices),
);

test(
  'relocated production province deployment with parts only',
  { skip: process.env[partsRoot] === undefined && `Set ${partsRoot} for parts-only coverage` },
  (t) => smoke(t, partsRoot, ['parts'], partsServices),
);

test(
  'relocated production province deployment with insurance only',
  {
    skip: process.env[insuranceRoot] === undefined && `Set ${insuranceRoot} for insurance coverage`,
  },
  (t) => smoke(t, insuranceRoot, ['insurance'], sharedServices),
);
