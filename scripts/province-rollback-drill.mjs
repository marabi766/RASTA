// @ts-check
// After building @rasta/config: node scripts/province-rollback-drill.mjs
// --offline-recovery rejects a misrouted candidate. --offline-rollback
// deliberately replaces a healthy candidate using the verified local backup.
// --offline-payment-reconciliation rejects a healthy gateway that loses a
// restored task's payment link. The original payment and refund stay read-only.
// --offline-health-recheck exercises a transient quotation outage.
// --offline-insurance-health-recheck exercises the policy read on an insurance profile.
// With economic-service built, NODE_ENV=test RASTA_PROVINCE_REWARD_JOURNAL_DRILL=1
// adds a disposable SQLite journal to --offline-rollback or --offline-recovery. Only generated builds
// and synthetic records. No deployment paths or live upstreams. See docs/province-profile.md.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readRegularFile } from './backup-restore-drill-lib.mjs';
import { credentialFetch } from './credential-fetch.mjs';
import { deploymentApps, deploymentDigest } from './province-build-digest.mjs';
import { prepareBundle } from './province-bundle-plan.mjs';
import { recoveryPreflight } from './province-start.mjs';

const TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 3_000;
const UNHEALTHY_EXIT = 75;
const GATEWAY = 'api-gateway';
const PREVIOUS = ['parts', 'procurement', 'rfq'];
const INSURANCE_MODULE = 'insurance';
const INSURANCE_MODULES = [...PREVIOUS, INSURANCE_MODULE];
const REWARD_MODULES = [...PREVIOUS, 'rewards', INSURANCE_MODULE];
const ROLLBACK = 'rollback';
const REWARD_RECOVERY = 'reward journal recovery';
const HEALTH_RECHECK = 'health recheck';
const RECOVERY_VERIFICATION = 'recovery verification';
const MAX_JOURNAL_BYTES = 64 * 1024 * 1024;
const MAX_ROWS_BYTES = 64 * 1024;
const ONE_PAGE = 1;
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
const RETURN_SHIPMENTS = '/v1/return-shipments';
const INSURANCE = '/v1/insurance-policies';
const PROBED_ROUTES = [...ENABLED, REWARDS, WAREHOUSES, INSURANCE];
const SCENARIOS = /** @type {const} */ (['good', 'misrouted', 'exposed', '503']);
const OFFLINE_RECOVERY = '--offline-recovery';
const OFFLINE_ROLLBACK = '--offline-rollback';
const OFFLINE_PAYMENT = '--offline-payment-reconciliation';
const OFFLINE_RECHECK = '--offline-health-recheck';
const OFFLINE_INSURANCE_RECHECK = '--offline-insurance-health-recheck';
const PLANNED_ROLLBACK = 'planned-rollback';
const RECOVERY_FAULT = 'misrouted';
const PAYMENT_FAULT = 'payment-reconciliation';
const AFFECTED_TENANT = 1;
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
  'assets/page',
  'assets/[id]/page',
  'assets/[id]/timeline/page',
];

/** @param {Buffer} bytes @returns {string} */
function checksum(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** @typedef {{organizationId: string, id: string, paymentIntentId?: string, taskId?: string}[][]} PaymentLinks */
/**
 * Project only the three payment rows from the private offline restore. Scope
 * opaque references by tenant so a cross-tenant substitution cannot match.
 * @param {string} root
 * @param {readonly string[]} tenants
 * @returns {PaymentLinks}
 */
function readPaymentLinks(root, tenants) {
  const file = join(root, 'restored', 'rasta_economic', 'rows.json');
  const options = {
    maxBytes: MAX_ROWS_BYTES,
    noFollow: true,
    /** @param {import('node:fs').Stats} stat */
    inspect(stat) {
      if (stat.nlink !== 1 || (stat.mode & 0o077) !== 0) throw new Error();
    },
  };
  const { records } = JSON.parse(readRegularFile(file, options));
  if (!Array.isArray(records) || records.length !== tenants.length) throw new Error();
  return tenants.map((tenant, index) => {
    const [intent, task, resolution] = records[index];
    if (![intent, task, resolution].every((row) => row.organizationId === tenant))
      throw new Error();
    /** @param {unknown} value @returns {string} */
    function token(value) {
      if (typeof value !== 'string' || !value.trim()) throw new Error();
      return checksum(Buffer.from(JSON.stringify([tenant, value])));
    }
    const organizationId = String(index);
    return [
      { organizationId, id: token(intent.id) },
      { organizationId, id: token(task.id), paymentIntentId: token(task.paymentIntentId) },
      {
        organizationId,
        id: token(resolution.id),
        taskId: token(resolution.taskId),
        paymentIntentId: token(resolution.paymentIntentId),
      },
    ];
  });
}

/** Reuse the restore verifier's intent → task → resolution checks.
 * @param {PaymentLinks} links @returns {Promise<string[][]>} */
async function paymentChecks(links) {
  const { reconciliationFingerprints } = await import('./province-offline-recovery.mjs');
  return links.map((rows, index) => [
    PAYMENT_FAULT,
    ...reconciliationFingerprints(String(index), rows).map((digest) => digest ?? ''),
  ]);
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
    if (scenario === RECOVERY_FAULT) {
      // The journal profile already has rewards. Misroute the newly enabled gate.
      const inventory = profile.modules.includes('inventory');
      if (path === (inventory ? WAREHOUSES : REWARDS))
        route = inventory ? RETURN_SHIPMENTS : WAREHOUSES;
    }
    if (scenario === 'exposed' && path === WAREHOUSES) route = REWARDS;
    const required = config.provinceApiModule(route);
    if (path === HEALTH) {
      response.statusCode = scenario === '503' ? 503 : 200;
      response.end(slot);
    } else if (!required || !profile.modules.includes(required)) {
      response.statusCode = required ? 403 : 404;
      response.end();
    } else if (
      slot === 'previous' &&
      (path === MY_QUOTATIONS || path === INSURANCE) &&
      path === process.env.DRILL_RESTORED_ROUTE
    ) {
      response.statusCode = 503;
      response.end();
    } else {
      response.end(marker);
    }
  });
  const host = '127.0.0.1';
  server.listen(0, host);
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error();
    const results = [];
    for (const path of [HEALTH, ...PROBED_ROUTES]) {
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
    if (process.env.DRILL_CANDIDATE === PAYMENT_FAULT) {
      // Only the candidate's in-memory read loses the foreign key. Never
      // change the restored database or give the gateway a path to it.
      /** @type {PaymentLinks} */
      const links = JSON.parse(readFileSync(0, 'utf8'));
      if (scenario === PAYMENT_FAULT) {
        const [, task] = links[AFFECTED_TENANT];
        delete task.paymentIntentId;
      }
      results.push(...(await paymentChecks(links)));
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
 * @typedef {{tenants: number, purchasePostings: number, issuancePostings: number, pendingCompensations: number, resumed: number}} RewardReport
 * @typedef {object} RecoveryAdapter
 * @property {(plan: import('./province-restore-drill.mjs').RecoveryPlan, candidate: Binding) => ReturnType<typeof import('./province-restore-drill.mjs').restoreProvinceFixtures>} restore
 * @property {boolean} [rewardJournal] Test-only offline recovery with retained reward histories.
 * @property {boolean} [insuranceProfile] Include policy, claim, document and asset evidence in the previous profile.
 * @property {() => PaymentLinks} [readPaymentLinks] Read-only projection from the offline restore.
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

/** @param {Pick<RecoveryAdapter, 'rewardJournal' | 'insuranceProfile'>} [options] @returns {string[]} */
function fixtureModules(options) {
  if (options?.rewardJournal === true) return REWARD_MODULES;
  return options?.insuranceProfile === true ? INSURANCE_MODULES : PREVIOUS;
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

// Terminal guidance is fixed. Only confirmHealthRecheck can offer a live prompt.
const STOPPED_ACTIONS = Object.freeze({
  [ROLLBACK]:
    'به‌صورت آفلاین، نسخه و نمایهٔ ساخت قبلی را با پشتیبان تطبیق دهید و تنظیمات مسیرهای باز و بسته را بررسی کنید.',
  [REWARD_RECOVERY]:
    'پشتیبان دفتر پاداش را دست‌نخورده نگه دارید. جبران‌های معوق هر مستأجر را آفلاین با ثبت‌های دفتر تطبیق دهید. جبران را دوباره ثبت نکنید.',
  [HEALTH_RECHECK]:
    'فرصت بررسی دوبارهٔ سلامت پایان یافت. به‌صورت آفلاین، ثبات نسخه و داده‌ها و علت اختلال مسیر را بررسی کنید.',
  [RECOVERY_VERIFICATION]:
    'به‌صورت آفلاین، اثر انگشت پشتیبان را با فهرست ثبت‌شده و نشانگرها و تراکنش‌های هر دو مستأجر را جداگانه با مبدأ تطبیق دهید.',
});

/** @param {string} phase @returns {phase is keyof typeof STOPPED_ACTIONS} */
function isStoppedPhase(phase) {
  return Object.hasOwn(STOPPED_ACTIONS, phase);
}

class DrillError extends Error {}
class StoppedError extends DrillError {
  stopped = true;

  /** @param {keyof typeof STOPPED_ACTIONS} phase */
  constructor(phase) {
    super(`Province rollback drill failed during ${phase}.`);
    this.action = STOPPED_ACTIONS[phase];
  }
}

// Predict the complete matrix from the requested modules, independently of
// the generated gateway's route mapping and observed responses.
/** @param {string[]} modules @param {Buffer} data @returns {{enabled: string[], disabled: string[], rows: (string | number)[][]}} */
function routeChecks(modules, data) {
  const enabled = [...ENABLED];
  if (modules.includes('rewards')) enabled.push(REWARDS);
  if (modules.includes('inventory')) enabled.push(WAREHOUSES);
  if (modules.includes(INSURANCE_MODULE)) enabled.push(INSURANCE);
  const marker = checksum(data);
  return {
    enabled,
    disabled: PROBED_ROUTES.filter((path) => !enabled.includes(path)),
    rows: PROBED_ROUTES.map((path) =>
      enabled.includes(path) ? [path, 200, marker] : [path, 403, ''],
    ),
  };
}

/** @param {string} path @returns {Buffer} */
function readJournal(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      stat.size < 1 ||
      stat.size > MAX_JOURNAL_BYTES
    )
      throw new Error();
    const bytes = Buffer.alloc(stat.size);
    if (
      readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length ||
      fstatSync(fd).size !== bytes.length
    )
      throw new Error();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/**
 * Use the real local fixture journal and synthetic owner reads only. Both tenants
 * deliberately share all business keys. The first scan saves a purchase offset
 * but can't reach the issuance owner. The other has already cleared its head.
 * @param {string} root
 * @param {string} serializedProfile
 */
async function prepareRewardJournal(root, serializedProfile) {
  const { TENANTS } = await import('./province-restore-drill.mjs');
  const { loadProvinceProfile, parseProvinceProfile } =
    await import('../packages/config/dist/index.js');
  const { createSystemContext, runWithContext } =
    await import('../packages/nest-common/dist/index.js');
  const { createPendingFixtureDirectory, openPendingFixtureStore, pendingFixtureFile } =
    await import('../services/economic-service/dist/reward/fixture-store.js');
  const { RewardFixtureJournal } =
    await import('../services/economic-service/dist/reward/fixture-journal.js');
  const { RewardFixtureRecovery } =
    await import('../services/economic-service/dist/reward/fixture-recovery.js');
  const { PurchasePostingFixtureStore, PurchasePostingSimulation } =
    await import('../services/economic-service/dist/reward/purchase-posting-simulation.js');
  const { IssuancePostingFixtureStore, IssuancePostingSimulation } =
    await import('../services/economic-service/dist/reward/issuance-posting-simulation.js');
  const profile = loadProvinceProfile({ RASTA_PROVINCE_PROFILE: serializedProfile });
  const otherProfile = parseProvinceProfile({
    ...profile,
    provinceId: profile.provinceId + '-other',
  });
  const env = { NODE_ENV: /** @type {const} */ ('test'), RASTA_PROVINCE_PROFILE: profile };
  const asOf = new Date('2026-04-02T00:00:00Z');
  const issuedAt = '2026-03-31T23:59:59Z';
  const userId = 'USR-TEST-BUYER';
  const ruleId = 'RWR_00000000000000000000000001';
  // Identical owner and record IDs, distinct credits even when both nets are zero.
  const pendingPoints = 5;
  const settledPoints = 7;
  const suffix = '1'.repeat(26);
  const orderId = 'ORD_' + suffix;
  const settlementId = 'STL_' + suffix;
  const reversalId = 'SRV_' + suffix;

  /**
   * @param {InstanceType<typeof PurchasePostingFixtureStore>} purchases
   * @param {InstanceType<typeof IssuancePostingFixtureStore>} issuances
   */
  function recovery(purchases, issuances) {
    return new RewardFixtureRecovery(
      new PurchasePostingSimulation(
        async () => null,
        () => null,
        purchases,
      ),
      new IssuancePostingSimulation(issuances),
    );
  }

  /** @param {string} organizationId */
  async function seed(organizationId) {
    const context = createSystemContext({
      organizationId,
      callerService: 'economic-service',
      correlationId: 'test-reward-rollback',
    });
    const scope = { organizationId };
    const purchase = { organizationId, userId, orderId, settlementId };
    const award = { organizationId, beneficiaryUserId: userId, issuanceId: 'test-1' };
    const issued = { ...award, kind: 'NEW_SALE', issuedAt, verified: true, simulated: false };
    const pending = organizationId === TENANTS[0];
    const points = pending ? pendingPoints : settledPoints;
    const detail = { ruleId, points, periodKey: '2026-03' };
    return runWithContext(context, async () => {
      // Snapshot the original grants for a scoped, read-only synthetic reversal source.
      const reader = {
        /** @param {TemplateStringsArray} sql @param {{values: unknown[]}} params */
        async $queryRaw(sql, { values }) {
          if (!values.includes(organizationId)) return [];
          if (values.includes(reversalId))
            return [{ reversalId, orderId, settlementId, status: 'APPLIED' }];
          if (!values.includes(orderId) || !values.includes(settlementId)) return [];
          if (!sql.join('').includes('jsonb_agg')) return [{ reversalId, grossMinor: 100n }];
          return [
            {
              status: 'REVERSED',
              cases: ['APPLIED'],
              fullyReversed: true,
              grants,
              evaluation: { userId, rules: [{ ruleId, reservedPoints: points }] },
            },
          ];
        },
      };
      const db =
        /** @type {import('../services/economic-service/dist/reward/purchase-reversal-simulation.js').ReversalReader} */ (
          /** @type {unknown} */ (reader)
        );
      const purchases = new PurchasePostingFixtureStore(db);
      const source = /** @type {const} */ ({
        organizationId,
        triggerEvent: 'ORDER_COMPLETED',
        sourceReference: orderId,
      });
      const added = await purchases.complete(
        { organizationId, userId, orderId },
        {
          organizationId,
          settlementId,
          transactionId: 'TXN_' + suffix,
          journalId: 'JRN_' + suffix,
          settledAt: issuedAt,
          payerOrganizationId: organizationId,
          payeeOrganizationId: 'ORG-TEST-SUPPLIER',
          grossAmountMinor: '100',
          commissionAmountMinor: '1',
          netAmountMinor: '99',
          currency: 'IRR',
        },
        async () => ({
          settlementId,
          decision: { eligible: true, source, userId, candidates: [detail] },
          evaluation: {
            ...source,
            origin: 'EVENT',
            outcome: 'EVALUATED',
            subjectUserId: userId,
            ruleIds: [ruleId],
          },
          details: [detail],
        }),
        (key) => ({ ...key, status: 'SETTLED', cases: [], fullyReversed: false }),
      );
      const grants = purchases
        .reversal(purchase)
        ?.postedGrants(purchase)
        ?.map((grant) => ({ ...grant, userId }));
      if (added !== points || grants?.length !== 1) throw new Error();

      let revoked = false;
      let unavailable = false;
      /** @type {InstanceType<typeof IssuancePostingFixtureStore>['owner']} */
      const owner = {
        profile,
        async readIssuance(tenant, id) {
          if (tenant !== organizationId || id !== award.issuanceId) return null;
          if (unavailable) throw new Error();
          return revoked
            ? { ...issued, status: 'REVOKED', revokedAt: '2026-04-01T00:00:00Z' }
            : { ...issued, status: 'ISSUED', revokedAt: null };
        },
      };
      const rule = {
        organizationId,
        ruleId,
        source: 'FIXTURE',
        status: 'ACTIVE',
        kind: issued.kind,
        validFrom: issuedAt,
        validTo: null,
        points,
        periodType: 'MONTH',
        periodCap: points,
      };
      const usage = {
        organizationId,
        beneficiaryUserId: userId,
        ruleId,
        periodKey: detail.periodKey,
        usedPoints: 0,
      };
      const issuances = new IssuancePostingFixtureStore(owner, () => ({ rule, usage }));
      const journal = new RewardFixtureJournal(openPendingFixtureStore(directory), env);
      // Commit both original histories before the owners report their reversals.
      const signal = { organizationId, issuanceId: award.issuanceId, status: 'ISSUED' };
      const before = new Date(issuedAt);
      if (
        !journal.stage({ organizationId, purchases: [], issuances: [signal] }, before) ||
        !(await journal.resume(scope, recovery(purchases, issuances)))?.acknowledged
      )
        throw new Error();
      revoked = true;
      // Start the scan from the durable checkpoints, as on a fresh process.
      const savedPurchases = journal.restorePurchases(scope, db);
      const savedIssuances = journal.restoreIssuances(scope, owner, asOf);
      if (!savedPurchases || !savedIssuances) throw new Error();
      const runner = recovery(savedPurchases, savedIssuances);
      const scan = { organizationId, purchaseLimit: 1, issuanceLimit: 1 };
      if (!journal.startScan(scan, asOf, runner)) throw new Error();
      unavailable = pending;
      const first = await journal.run(scope, runner, ONE_PAGE);
      unavailable = false;
      const completed = first?.scan?.pages[0]?.purchases?.[0];
      const offset = first?.scan?.pages[0]?.issuances?.[0];
      if (
        first?.scan?.stopReason !== (pending ? 'RETRY' : 'EXHAUSTED') ||
        completed?.status !== 'COMPENSATED' ||
        completed.compensatedGrants !== 1 ||
        (pending
          ? offset?.status !== 'REFUSED' || offset.reason !== 'UPSTREAM_UNAVAILABLE'
          : offset?.status !== 'SIMULATED' || offset.addedPoints !== -points)
      )
        throw new Error();
      return { context, scope, scan, pending, points, purchase, award, db, owner };
    });
  }

  /** @param {Awaited<ReturnType<typeof seed>>} tenant @param {boolean} pending */
  function reopen(tenant, pending) {
    const { scope, points, purchase, award, db, owner } = tenant;
    const store = openPendingFixtureStore(directory);
    for (const other of TENANTS) {
      if (other === scope.organizationId) continue;
      if (
        store.read(other) !== null ||
        store.readPurchases(other) !== undefined ||
        store.readIssuances(other) !== undefined
      )
        throw new Error();
    }
    const candidate = store.recoveryCandidate(scope.organizationId, env, true);
    if (candidate?.kind !== (pending ? 'pending' : 'postings')) throw new Error();
    const { journal } = candidate;
    const purchases = journal.restorePurchases(scope, db);
    const issuances = journal.restoreIssuances(scope, owner, asOf);
    if (!purchases || !issuances) throw new Error();
    // Keep the organization, readers and enabled modules identical across provinces.
    const foreign = new RewardFixtureJournal(store, {
      ...env,
      RASTA_PROVINCE_PROFILE: otherProfile,
    });
    if (
      foreign.restorePurchases(scope, db) !== null ||
      foreign.restoreIssuances(scope, { ...owner, profile: otherProfile }, asOf) !== null
    )
      throw new Error();
    const order = purchases.reversal(purchase)?.balance(purchase);
    const policy = issuances.reversal(award)?.balance(award);
    const net = pending ? points : 0;
    const offsets = pending ? 0 : 1;
    if (
      order?.netPoints !== 0n ||
      order.compensations.length !== 1 ||
      policy?.netPoints !== net ||
      policy.offsets.length !== offsets
    )
      throw new Error();
    // Reconstruct the owner's view from the journal, independently of the internal balance.
    const { correlationId, requestId, startedAt } = tenant.context;
    const buyer = /** @type {const} */ ({
      correlationId,
      requestId,
      startedAt,
      ...scope,
      organizationIds: [scope.organizationId],
      authType: 'USER',
      platformUserId: true,
      userId,
      roles: ['DRIVER'],
    });
    const statements = () => ({
      purchase: purchases.myStatement(orderId),
      issuance: issuances.myStatement(award.issuanceId),
    });
    const originalPoints = String(points);
    const compensationPoints = String(-points);
    if (
      !isDeepStrictEqual(runWithContext(buyer, statements), {
        purchase: { originalPoints, compensationPoints, netPoints: '0' },
        issuance: {
          originalPoints,
          compensationPoints: pending ? '0' : compensationPoints,
          remainingPoints: String(net),
        },
      }) ||
      !isDeepStrictEqual(runWithContext({ ...buyer, userId: 'USR-TEST-OTHER' }, statements), {
        purchase: null,
        issuance: null,
      })
    )
      throw new Error();
    const purchaseHistory = store.readPurchases(scope.organizationId);
    const issuanceHistory = store.readIssuances(scope.organizationId);
    if (!purchaseHistory || !issuanceHistory) throw new Error();
    return { journal, runner: recovery(purchases, issuances), purchaseHistory, issuanceHistory };
  }

  /**
   * Exercise both reversals even though the durable queue is empty after restart.
   * @param {Awaited<ReturnType<typeof seed>>} tenant
   * @param {InstanceType<typeof RewardFixtureRecovery>} runner
   */
  async function verifyReplay({ scope, scan, award }, runner) {
    const snapshot = () => {
      const purchases = runner.purchaseCheckpoint(scope);
      const issuances = runner.issuanceCheckpoint(scope, profile.provinceId);
      if (!purchases || !issuances) throw new Error();
      return { purchases, issuances };
    };
    const before = snapshot();
    const replay = await runner.runTenant(scan, asOf, ONE_PAGE);
    if (
      !isDeepStrictEqual(replay, {
        stopReason: 'EXHAUSTED',
        next: null,
        pages: [
          {
            purchases: [{ orderId, status: 'ALREADY_COMPENSATED', compensatedGrants: 0 }],
            issuances: [{ issuanceId: award.issuanceId, status: 'REPLAY', addedPoints: 0 }],
          },
        ],
      }) ||
      !isDeepStrictEqual(snapshot(), before)
    )
      throw new Error();
  }

  const directory = createPendingFixtureDirectory();
  const close = () => rmSync(directory, { recursive: true, force: true });
  try {
    /** @type {Awaited<ReturnType<typeof seed>>[]} */
    const tenants = [];
    for (const id of TENANTS) tenants.push(await seed(id));
    const file = join(directory, pendingFixtureFile);
    const backup = join(root, 'retained', pendingFixtureFile);
    const pinned = readJournal(file);
    mkdirSync(dirname(backup), { mode: 0o700 });
    // Closed, disposable fixture only. Neither copy may replace an existing file.
    const privateWrite = /** @type {const} */ ({ flag: 'wx', mode: 0o600, flush: true });
    writeFileSync(backup, pinned, privateWrite);
    if (!readJournal(backup).equals(pinned) || !readJournal(file).equals(pinned)) throw new Error();
    unlinkSync(file);
    /** @type {Buffer | undefined} */
    let recovered;
    /** @type {Map<string, {purchaseHistory: string, issuanceHistory: string}>} */
    const histories = new Map();
    function verify() {
      if (
        !readJournal(backup).equals(pinned) ||
        (recovered && !readJournal(file).equals(recovered))
      )
        throw new Error();
    }

    return {
      close,
      verify,
      async verifyRestart() {
        if (!recovered) throw new Error();
        verify();
        // The owner's totals omit details such as the reservation period.
        for (const tenant of tenants) {
          const expected = histories.get(tenant.scope.organizationId);
          const current = runWithContext(tenant.context, () => reopen(tenant, false));
          if (
            !expected ||
            current.purchaseHistory !== expected.purchaseHistory ||
            current.issuanceHistory !== expected.issuanceHistory
          )
            throw new Error();
          await runWithContext(tenant.context, () => verifyReplay(tenant, current.runner));
        }
        verify();
      },
      /** @returns {Promise<RewardReport>} */
      async resume() {
        const bytes = readJournal(backup);
        if (!bytes.equals(pinned)) throw new Error();
        writeFileSync(file, bytes, privateWrite);
        if (!readJournal(file).equals(pinned)) throw new Error();
        // Validate both scopes before changing either. Only the working copy is opened.
        const ready = tenants.map((tenant) => ({
          tenant,
          ...runWithContext(tenant.context, () => reopen(tenant, tenant.pending)),
        }));
        if (!readJournal(file).equals(pinned)) throw new Error();
        verify();
        let resumed = 0;
        for (const { tenant, journal, runner } of ready) {
          if (!tenant.pending) continue;
          const result = await runWithContext(tenant.context, () =>
            journal.run(tenant.scope, runner, ONE_PAGE),
          );
          const offset = result?.scan?.pages[0]?.issuances?.[0];
          if (
            result?.scan?.stopReason !== 'EXHAUSTED' ||
            result.scan.pages.length !== ONE_PAGE ||
            result.scan.pages[0]?.purchases?.length ||
            offset?.status !== 'SIMULATED' ||
            offset.issuanceId !== tenant.award.issuanceId ||
            offset.addedPoints !== -tenant.points ||
            result.delivery !== null ||
            result.completed ||
            result.queued
          )
            throw new Error();
          resumed++;
        }
        recovered = readJournal(file);
        for (const { tenant, purchaseHistory, issuanceHistory } of ready) {
          await runWithContext(tenant.context, async () => {
            const after = reopen(tenant, false);
            // Only the pending issuance may change. A second restart must be idle.
            if (
              after.purchaseHistory !== purchaseHistory ||
              (after.issuanceHistory !== issuanceHistory) !== tenant.pending ||
              (await after.journal.run(tenant.scope, after.runner, ONE_PAGE)) !== null
            )
              throw new Error();
            histories.set(tenant.scope.organizationId, {
              purchaseHistory: after.purchaseHistory,
              issuanceHistory: after.issuanceHistory,
            });
          });
        }
        verify();
        return {
          tenants: tenants.length,
          purchasePostings: ready.length,
          issuancePostings: ready.length,
          pendingCompensations: ready.filter(({ tenant }) => tenant.pending).length,
          resumed,
        };
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

/**
 * With recovery inputs the isolated runner owns destination setup and cleanup.
 * Only a verified rollback can return recovery evidence. The gateway gets
 * digests of the pinned readbacks, never database access or raw tenant rows.
 * @param {(root: string) => void} [onSelection] Synchronous fault injection in the private fixture.
 * @param {Scenario | typeof PLANNED_ROLLBACK | typeof PAYMENT_FAULT} [action] Only planned-rollback can reverse a healthy upgrade.
 * @param {RecoveryAdapter} [recovery]
 * @returns {Promise<{candidateStatus: number, restored: string | null, failedRoute?: string, failedCheck?: typeof PAYMENT_FAULT, enabled: string[], disabled: string[], recovery?: Recovery, rewardJournal?: RewardReport, restartRecommendation?: Recommendation, healthRecheck?: {route: string, status: number}}>}
 */
export async function rollbackProvinceDrill(onSelection, action = '503', recovery) {
  const root = mkdtempSync(join(import.meta.dirname, '.province-rollback-'));
  let phase = 'assembly';
  /** @type {Awaited<ReturnType<typeof prepareRewardJournal>> | undefined} */
  let journal;
  try {
    const withRewards = recovery?.rewardJournal === true;
    const insuranceProfile = recovery?.insuranceProfile === true;
    const outageRoute = insuranceProfile ? INSURANCE : MY_QUOTATIONS;
    const injectOutage = recovery?.unhealthyRestoredRoute === true;
    if (
      withRewards &&
      (process.env.NODE_ENV !== 'test' ||
        (action !== PLANNED_ROLLBACK && action !== RECOVERY_FAULT) ||
        insuranceProfile ||
        recovery.unhealthyRestoredRoute)
    )
      throw new Error();
    const active = join(root, 'active.json');
    const data = join(root, FIXTURE);
    const revision = checkoutRevision();
    const modules = fixtureModules(recovery);
    const candidateModules = [...modules, withRewards ? 'inventory' : 'rewards'];
    const previous = await assemble(root, 'previous', modules, revision);
    const candidate = await assemble(root, 'candidate', candidateModules, revision);

    phase = 'restore';
    const planned = action === PLANNED_ROLLBACK;
    const scenario = planned ? 'good' : action;
    const payment = scenario === PAYMENT_FAULT;
    const readLinks = payment ? recovery?.readPaymentLinks : undefined;
    if (
      (payment ? !readLinks || insuranceProfile || injectOutage : !SCENARIOS.includes(scenario)) ||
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
    const restored = await recovery?.restore(request, structuredClone(candidate.binding));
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
    /** @returns {Promise<void>} */
    async function checkBeforeBoot() {
      if (!backup) return;
      if (modules.includes(INSURANCE_MODULE)) await backup.recheck(INSURANCE_MODULE);
      await backup.recheck('economic');
    }
    const seed = backup ? Buffer.from(backup.markerDigest, 'hex') : SEED;
    writeFileSync(data, seed, { flag: 'wx' });
    if (withRewards) {
      phase = REWARD_RECOVERY;
      journal = await prepareRewardJournal(root, fixtureProfile(modules));
    }
    verifyBackup();
    const pinnedPayments = readLinks ? await paymentChecks(readLinks()) : [];
    if (
      payment &&
      (!pinnedPayments[AFFECTED_TENANT] || pinnedPayments.some((row) => row.includes('')))
    )
      throw new Error();

    function verifyBackup() {
      try {
        journal?.verify();
      } catch {
        phase = REWARD_RECOVERY;
        throw new Error();
      }
      if (
        !isDeepStrictEqual(request, plan) ||
        !isDeepStrictEqual(restored, backup) ||
        !matchesFile(data, seed)
      )
        throw new Error();
    }

    /** @param {Bundle} bundle @returns {Promise<void>} */
    async function select(bundle) {
      bundle.verify();
      if (backup) verifyBackup();
      if (bundle === previous && !isDeepStrictEqual(previous.preflight(), requiredRestores))
        throw new Error();
      const next = active + '.new';
      put(next, bundle.selection);
      renameSync(next, active);
      onSelection?.(root);
      // Re-read ownership and ledger links after selection. The pinned
      // receipt alone cannot detect a change since the previous boot.
      await checkBeforeBoot();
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
        ...(readLinks && { input: JSON.stringify(readLinks()) }),
        env: {
          ...env,
          DRILL_DATA: data,
          DRILL_CANDIDATE: scenario,
          ...(unhealthyRoute ? { DRILL_RESTORED_ROUTE: outageRoute } : {}),
        },
        encoding: 'utf8',
        timeout: TIMEOUT_MS,
      });
      if (child.error || child.signal) throw new Error();
      verifyBackup();
      return { status: child.status, results: JSON.parse(child.stdout) };
    }

    const previousRoutes = routeChecks(modules, seed);
    const candidateRoutes = routeChecks(candidateModules, seed);
    const expectedPrevious = [[HEALTH, 200, 'previous'], ...previousRoutes.rows, ...pinnedPayments];
    /** @returns {string | undefined} */
    function checkPrevious(firstRestore = false) {
      const observed = boot(previous, firstRestore && injectOutage);
      if (observed.status !== 0) throw new Error();
      if (isDeepStrictEqual(observed.results, expectedPrevious)) return;
      // Only a single empty 503 on an enabled route can be rechecked. Never
      // accept a wrong marker, open gate, or route name from the child.
      if (firstRestore && backup) {
        const recheckable = insuranceProfile ? [INSURANCE] : ENABLED;
        const failed = recheckable.find((path) =>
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

    /** @returns {Promise<string | undefined>} */
    async function restartPrevious() {
      await select(previous);
      checkLauncher();
      await checkBeforeBoot();
      return checkPrevious(true);
    }

    phase = 'baseline';
    await select(previous);
    checkPrevious();
    phase = 'candidate startup';
    let accepted = false;
    /** @type {string | undefined} */
    let stoppedRoute;
    /** @type {ReturnType<typeof boot>} */
    let observed;
    try {
      await select(candidate);
      observed = boot(candidate);
      if (payment && backup) {
        // A broken candidate read is only the intended fault if the original
        // payments, journal and refund references still match both dumps.
        phase = RECOVERY_VERIFICATION;
        await backup.recheck();
        runtime(candidate);
        phase = 'candidate startup';
      }
      const expected = [[HEALTH, 200, 'candidate'], ...candidateRoutes.rows, ...pinnedPayments];
      accepted = observed.status === 0 && isDeepStrictEqual(observed.results, expected);
    } finally {
      // Journal writes require an exact match for the injected fault first.
      if (!accepted && !planned && !journal) {
        const failedPhase = phase;
        phase = ROLLBACK;
        stoppedRoute = await restartPrevious();
        // An unexpected candidate result must not obscure a failed rollback
        // or authorize a recheck of an unverified scenario.
        if (!stoppedRoute) phase = failedPhase;
      }
    }

    // Validate the injected fault separately from the decision to keep the candidate.
    if (accepted && !planned) {
      if (scenario !== 'good') throw new Error();
      return {
        candidateStatus: 200,
        restored: null,
        enabled: candidateRoutes.enabled,
        disabled: candidateRoutes.disabled,
      };
    }
    const candidateStatus = scenario === '503' ? 503 : 200;
    let failedRoute;
    let rewardJournal;
    if (!planned) {
      const expectedFailure = [[HEALTH, candidateStatus, 'candidate']];
      if (payment) {
        // The intent must still match. Only the dependent task and its
        // resolution lose their fingerprints, for exactly one tenant.
        const broken = structuredClone(pinnedPayments);
        broken[AFFECTED_TENANT] = [PAYMENT_FAULT, pinnedPayments[AFFECTED_TENANT][1], '', ''];
        expectedFailure.push(...candidateRoutes.rows, ...broken);
      } else if (scenario === RECOVERY_FAULT) {
        failedRoute = withRewards ? WAREHOUSES : REWARDS;
        expectedFailure.push(...previousRoutes.rows);
      } else if (scenario === 'exposed') {
        failedRoute = WAREHOUSES;
        expectedFailure.push(...routeChecks([...candidateModules, 'inventory'], seed).rows);
      } else if (scenario !== '503') throw new Error();
      if (
        observed.status !== (scenario === '503' ? UNHEALTHY_EXIT : 0) ||
        !isDeepStrictEqual(observed.results, expectedFailure)
      )
        throw new Error();
    }
    if (planned || journal) {
      if ((planned && !accepted) || !backup) throw new Error();
      phase = 'rollback preflight';
      // Check the retained dumps and restored rows while the candidate is still
      // selected. Revalidate the selection and receipt after each await.
      await backup.recheck();
      runtime(candidate);
      if (journal) {
        phase = REWARD_RECOVERY;
        rewardJournal = await journal.resume();
        await backup.recheck();
        runtime(candidate);
      }
      phase = ROLLBACK;
      stoppedRoute = await restartPrevious();
    }
    if (stoppedRoute) {
      if (!backup || (await recovery?.confirmHealthRecheck?.(stoppedRoute)) !== true)
        throw new Error();
      // Stay on the same selection. Nothing from before the operator pause
      // authorizes another launch, including a previously successful --check.
      phase = HEALTH_RECHECK;
      runtime(previous);
      await backup.recheck();
      checkLauncher();
      await backup.recheck();
      checkPrevious();
    }
    /** @type {Recovery | undefined} */
    let evidence;
    if (backup) {
      phase = RECOVERY_VERIFICATION;
      if (injectOutage && stoppedRoute !== outageRoute) throw new Error();
      await backup.recheck();
      runtime(previous);
      if (journal) {
        phase = REWARD_RECOVERY;
        await journal.verifyRestart();
        await backup.recheck();
        runtime(previous);
      }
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
      ...(payment && { failedCheck: PAYMENT_FAULT }),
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
      ...(rewardJournal && { rewardJournal }),
      enabled: previousRoutes.enabled,
      disabled: previousRoutes.disabled,
    };
  } catch {
    if (isStoppedPhase(phase)) throw new StoppedError(phase);
    throw new DrillError(`Province rollback drill failed during ${phase}.`);
  } finally {
    journal?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

/** @param {typeof OFFLINE_RECOVERY | typeof OFFLINE_ROLLBACK | typeof OFFLINE_PAYMENT | typeof OFFLINE_RECHECK | typeof OFFLINE_INSURANCE_RECHECK} mode */
async function rehearseRecovery(mode) {
  // The restore library also calls rollbackProvinceDrill. Load the offline
  // transport only from this CLI, never when the library imports us.
  const { offlineRecovery, confirmHealthRecheck } = await import('./province-offline-recovery.mjs');
  const root = mkdtempSync(join(import.meta.dirname, '.province-offline-'));
  try {
    const rewardJournal = process.env.RASTA_PROVINCE_REWARD_JOURNAL_DRILL === '1';
    const insuranceProfile = mode === OFFLINE_INSURANCE_RECHECK;
    const options = { rewardJournal, insuranceProfile };
    const adapter = await offlineRecovery(
      root,
      fixtureProfile(fixtureModules(options)),
      checkoutRevision(),
    );
    const planned = mode === OFFLINE_ROLLBACK;
    const payment = mode === OFFLINE_PAYMENT;
    const { TENANTS } = await import('./province-restore-drill.mjs');
    const action = planned ? PLANNED_ROLLBACK : payment ? PAYMENT_FAULT : RECOVERY_FAULT;
    const guided = mode === OFFLINE_RECHECK || insuranceProfile;
    const report = await rollbackProvinceDrill(undefined, action, {
      ...adapter,
      ...options,
      ...(payment && { readPaymentLinks: () => readPaymentLinks(root, TENANTS) }),
      unhealthyRestoredRoute: guided,
      confirmHealthRecheck: (route) => confirmHealthRecheck(route, guided),
    });
    if (
      !report.recovery ||
      !report.restartRecommendation ||
      report.restored !== 'previous' ||
      (payment && report.failedCheck !== PAYMENT_FAULT) ||
      (rewardJournal && !report.rewardJournal) ||
      (guided && report.healthRecheck?.route !== (insuranceProfile ? INSURANCE : MY_QUOTATIONS))
    )
      throw new StoppedError(RECOVERY_VERIFICATION);
    return {
      mode: mode.slice(2),
      scenario: planned ? 'good' : action,
      ...(payment && { verifiedReferences: [PAYMENT_FAULT, 'return-refund'] }),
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
      process.env.RASTA_PROVINCE_REWARD_JOURNAL_DRILL === '1' &&
      (process.env.NODE_ENV !== 'test' ||
        (args[0] !== OFFLINE_ROLLBACK && args[0] !== OFFLINE_RECOVERY))
    )
      throw new DrillError('Invalid province rollback drill arguments.');
    if (
      args.length === 1 &&
      (args[0] === OFFLINE_RECOVERY ||
        args[0] === OFFLINE_ROLLBACK ||
        args[0] === OFFLINE_PAYMENT ||
        args[0] === OFFLINE_RECHECK ||
        args[0] === OFFLINE_INSURANCE_RECHECK)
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
        `STOPPED — راه‌اندازی و اعمال مجدد تغییرات ممنوع است. ${error.action}\n`,
      );
    process.exitCode = 1;
  }
}
