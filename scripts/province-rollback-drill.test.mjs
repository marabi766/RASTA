// @ts-check
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fixtureGitEnv } from './fixture-git-env.mjs';
import { offlineRecovery } from './province-offline-recovery.mjs';
import { rollbackProvinceDrill } from './province-rollback-drill.mjs';
import { profileDigest } from './province-start.mjs';

const PREVIOUS = ['parts', 'procurement', 'rfq'];
const ENTRY = 'previous/runtime/api-gateway/dist/main.js';

/** @param {string} root @returns {{slot: string, profile: string, pin: string, revision: string}} */
function selection(root) {
  return JSON.parse(readFileSync(join(root, 'active.json'), 'utf8'));
}

const ENABLED = [
  '/v1/orders',
  '/v1/demand-requests',
  '/v1/aggregations',
  '/v1/rfqs',
  '/v1/rfqs/R1/quotations/mine',
];
const REWARDS = '/v1/rewards/me';
const INSURANCE = '/v1/insurance-policies';
const DISABLED = ['/v1/warehouses', INSURANCE];
const OFFLINE = '--offline-recovery';
const ROLLBACK = '--offline-rollback';
const PAYMENT = '--offline-payment-reconciliation';
const GUIDED = '--offline-health-recheck';
const GUIDED_INSURANCE = '--offline-insurance-health-recheck';
const STOPPED = 'STOPPED — راه‌اندازی و اعمال مجدد تغییرات ممنوع است. ';
const EXPECTED_ACTION = {
  rollback:
    'به‌صورت آفلاین، نسخه و نمایهٔ ساخت قبلی را با پشتیبان تطبیق دهید و تنظیمات مسیرهای باز و بسته را بررسی کنید.',
  'reward journal recovery':
    'پشتیبان دفتر پاداش را دست‌نخورده نگه دارید. جبران‌های معوق هر مستأجر را آفلاین با ثبت‌های دفتر تطبیق دهید. جبران را دوباره ثبت نکنید.',
  'health recheck':
    'فرصت بررسی دوبارهٔ سلامت پایان یافت. به‌صورت آفلاین، ثبات نسخه و داده‌ها و علت اختلال مسیر را بررسی کنید.',
  'recovery verification':
    'به‌صورت آفلاین، اثر انگشت پشتیبان را با فهرست ثبت‌شده و نشانگرها و تراکنش‌های هر دو مستأجر را جداگانه با مبدأ تطبیق دهید.',
};
/** @typedef {keyof typeof EXPECTED_ACTION} StoppedPhase */
const ROUTE_FAILURE =
  'STOPPED — تمرین محلی متوقف شد. مسیر /v1/rfqs/R1/quotations/mine در نسخهٔ قبلی پاسخ 503 داد.\n';
const POLICY_FAILURE =
  'STOPPED — تمرین محلی متوقف شد. مسیر /v1/insurance-policies در نسخهٔ قبلی پاسخ 503 داد.\n';
const PROMPT =
  'راه‌اندازی و اعمال مجدد تغییرات مجاز نیست. برای یک بار بررسی دوبارهٔ داده‌ها و مسیرها تا 60 ثانیه recheck را وارد کنید. برای پایان، Enter بزنید.\n';
const CLI = join(import.meta.dirname, 'province-rollback-drill.mjs');
const CLI_TIMEOUT_MS = 60_000;

/** @returns {string} */
function checkoutRevision() {
  return childProcess
    .execFileSync('git', ['--no-replace-objects', 'rev-parse', 'HEAD'], {
      cwd: import.meta.dirname,
      env: fixtureGitEnv(),
      encoding: 'utf8',
    })
    .trim();
}

/** @param {string[]} args @param {string[]} [preload] @param {string} [input] */
function runCLI(args, preload = [], input) {
  const result = childProcess.spawnSync(process.execPath, [...preload, CLI, ...args], {
    env: {},
    encoding: 'utf8',
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe', 'pipe'],
    timeout: CLI_TIMEOUT_MS,
  });
  assert.ifError(result.error);
  return result;
}

/**
 * Exact output excludes fixture data, child errors and any further prompt.
 * @param {ReturnType<typeof runCLI>} run
 * @param {StoppedPhase} phase
 * @param {string} [prefix]
 * @returns {void}
 */
function assertStopped(run, phase, prefix = '') {
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  const failure = `Province rollback drill failed during ${phase}.\n`;
  assert.equal(run.stderr, prefix + failure + STOPPED + EXPECTED_ACTION[phase] + '\n');
}

/** @param {string} flag @param {ReturnType<typeof runCLI>} [run] @returns {void} */
function checkOfflineReport(flag, run = runCLI([flag])) {
  const planned = flag === ROLLBACK;
  const payment = flag === PAYMENT;
  const insurance = flag === GUIDED_INSURANCE;
  const { status, stdout, stderr } = run;
  const failure = insurance ? POLICY_FAILURE : ROUTE_FAILURE;
  assert.equal(stderr, flag === GUIDED || insurance ? failure + PROMPT : '');
  assert.equal(status, 0);
  const result = JSON.parse(stdout);
  assert.equal(result.mode, flag.slice(2));
  if (flag === GUIDED || insurance)
    assert.deepEqual(result.healthRecheck, {
      route: insurance ? INSURANCE : ENABLED.at(-1),
      status: 200,
    });
  else assert.equal(Object.hasOwn(result, 'healthRecheck'), false);
  assert.equal(
    result.scenario,
    planned ? 'good' : payment ? 'payment-reconciliation' : 'misrouted',
  );
  assert.equal(result.candidateStatus, 200);
  if (planned || payment) assert.equal(Object.hasOwn(result, 'failedRoute'), false);
  else assert.equal(result.failedRoute, REWARDS);
  if (payment) {
    assert.equal(result.failedCheck, 'payment-reconciliation');
    assert.deepEqual(result.verifiedReferences, ['payment-reconciliation', 'return-refund']);
    assert.equal(Object.hasOwn(result, 'rewardJournal'), false);
  } else {
    assert.equal(Object.hasOwn(result, 'failedCheck'), false);
    assert.equal(Object.hasOwn(result, 'verifiedReferences'), false);
  }
  assert.equal(result.restored, 'previous');
  assert.equal(result.recheckedTenants, 2);
  assert.deepEqual(result.enabled, insurance ? [...ENABLED, INSURANCE] : ENABLED);
  assert.deepEqual(result.disabled, insurance ? [REWARDS, DISABLED[0]] : [REWARDS, ...DISABLED]);
  const { recovery, restartRecommendation } = result;
  assert.equal(Object.hasOwn(recovery, planned ? 'rejected' : 'replaced'), false);
  const candidate = planned ? recovery.replaced : recovery.rejected;
  const revision = checkoutRevision();
  assert.equal(recovery.revision, revision);
  assert.equal(candidate.revision, revision);
  const modules = insurance ? [...PREVIOUS, 'insurance'] : PREVIOUS;
  assert.equal(recovery.profileDigest, profileDigest({ provinceId: 'آزمایش', modules }));
  assert.equal(
    candidate.profileDigest,
    profileDigest({ provinceId: 'آزمایش', modules: [...modules, 'rewards'] }),
  );
  for (const field of ['pin', 'profileDigest']) {
    assert.match(recovery[field], /^[a-f0-9]{64}$/);
    assert.match(candidate[field], /^[a-f0-9]{64}$/);
    assert.notEqual(recovery[field], candidate[field]);
  }
  assert.match(recovery.dumpManifestSha256, /^[a-f0-9]{64}$/);
  const services = [
    'asset',
    'audit',
    'document',
    'economic',
    'identity',
    'marketplace',
    'notification',
    'organization',
    'procurement',
    'supplier',
  ];
  assert.deepEqual(
    recovery.databases,
    services.map((service) => 'rasta_' + service),
  );
  assert.deepEqual(restartRecommendation, {
    scope: 'isolated-rehearsal',
    slot: 'previous',
    requiredRestores: services.map((service) => ({ service, database: 'rasta_' + service })),
  });
  assert.doesNotMatch(stdout, /ORG-DRILL|90071992547|quote-|amountMinor|ready|\.province-/i);
  assert.doesNotMatch(
    stdout,
    /(?:intent|wallet|task|resolution|journal|entry|account|return|reversal|transaction|settlement)-[01]|journalId|accountId|walletId|paymentIntentId|taskId|sourceReference|transactionId|settlementId|debitMinor|creditMinor/i,
  );
  assert.doesNotMatch(
    stdout,
    /policy-[01]|claim-[01]|asset-[01]|policyId|assetId|premiumMinor|claimedAmountMinor|attachment-[01]|document-[01]|documentId|documentRemovedAt|validFrom|validTo|2026-01-01T|2027-01-01T|2026-12-02T12:00:00/i,
  );
  assert.doesNotMatch(
    stdout,
    /fixture-submission|claim-v1|response_body|request_hash|claim_token/i,
  );
  assert.doesNotMatch(
    stdout,
    /po-[01]|supplier-[01]|purchaseOrderId|unitPriceMinor|18014398509481986|27021597764222982/,
  );
}

test('offline CLI binds the restored backup to the previous profile and rechecks both tenants', () => {
  checkOfflineReport(OFFLINE);
});

test('explicit offline rollback replaces a healthy candidate without reporting a fault', () => {
  checkOfflineReport(ROLLBACK);
});

test('reward journal requires test mode and one explicit offline rollback or recovery', () => {
  for (const [mode, args] of /** @type {const} */ ([
    ['production', [OFFLINE]],
    ['production', [ROLLBACK]],
    ['development', [OFFLINE]],
    ['development', [ROLLBACK]],
    ['test', []],
    ['test', [OFFLINE, 'private.sqlite']],
    ['test', [OFFLINE, ROLLBACK]],
    ['test', [PAYMENT]],
    ['test', [GUIDED]],
    ['test', [GUIDED_INSURANCE]],
  ])) {
    const setup = `process.env.NODE_ENV = '${mode}';
      process.env.RASTA_PROVINCE_REWARD_JOURNAL_DRILL = '1';`;
    const { status, stdout, stderr } = runCLI(
      [...args],
      ['--import', 'data:text/javascript,' + encodeURIComponent(setup)],
    );
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.equal(stderr, 'Invalid province rollback drill arguments.\n');
  }
});

// Observe the actual SQLite restore before cleanup. Faults affect only the
// child process, never the source journal or the CLI's public arguments.
/** @param {string} [fault] @param {typeof OFFLINE | typeof ROLLBACK} [mode] */
function rewardRollback(fault = '', mode = ROLLBACK) {
  const observer = `
    import child from 'node:child_process';
    import fs from 'node:fs';
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    import { basename, dirname } from 'node:path';
    import { isDeepStrictEqual } from 'node:util';
    process.env.NODE_ENV = 'test';
    process.env.RASTA_PROVINCE_REWARD_JOURNAL_DRILL = '1';
    const require = createRequire(process.argv[1]);
    const api = require('../services/economic-service/dist/reward/fixture-store.js');
    const { RewardFixtureJournal } = require('../services/economic-service/dist/reward/fixture-journal.js');
    const { PurchasePostingFixtureStore } = require('../services/economic-service/dist/reward/purchase-posting-simulation.js');
    const { IssuancePostingFixtureStore } = require('../services/economic-service/dist/reward/issuance-posting-simulation.js');
    const { getContext } = require('../packages/nest-common/dist/index.js');
    const fault = ${JSON.stringify(fault)};
    const trace = (value) => fs.writeSync(3, value + '\\n');
    const { writeFileSync, renameSync, rmSync, readFileSync } = fs;
    let backup, pinned, working, restoredEconomic, checkedOwner;
    let restarted = false;
    const { spawnSync } = child;
    child.spawnSync = (command, args, options) => {
      if (args[0] !== 'start.mjs' || args.length !== 1) return spawnSync(command, args, options);
      const slot = basename(dirname(dirname(options.cwd)));
      if (slot === 'candidate' && fault === 'healthy') options.env.DRILL_CANDIDATE = 'good';
      if (slot === 'candidate' && fault === 'outage') options.env.DRILL_CANDIDATE = '503';
      const result = spawnSync(command, args, options);
      if (slot === 'previous' && working && result.status === 0) {
        restarted = true;
        trace('restarted');
        if (fault === 'changed journal') fs.appendFileSync(working, 'drift');
      }
      return result;
    };
    for (const [kind, Store] of [
      ['purchase', PurchasePostingFixtureStore],
      ['issuance', IssuancePostingFixtureStore],
    ]) {
      const { myStatement } = Store.prototype;
      Store.prototype.myStatement = function(id) {
        const result = myStatement.call(this, id);
        if (!restarted) return result;
        const { organizationId, userId, authType } = getContext();
        const key = organizationId.slice(-1);
        if (userId === 'USR-TEST-OTHER') {
          if (fault === 'non-owner' && kind === 'issuance') return { remainingPoints: '0' };
          if (kind === 'issuance' && result === null) checkedOwner = organizationId;
          if (result === null) trace(key + ' private ' + kind);
          return result;
        }
        const points = key === 'A' ? '5' : '7';
        const expected = {
          originalPoints: points,
          compensationPoints: '-' + points,
          [kind === 'purchase' ? 'netPoints' : 'remainingPoints']: '0',
        };
        if (authType === 'USER' && userId === 'USR-TEST-BUYER' && isDeepStrictEqual(result, expected))
          trace(key + ' owner ' + kind);
        // A zero balance alone cannot distinguish the two owners' histories.
        if (fault === kind && key === 'B')
          return { ...result, originalPoints: '5', compensationPoints: '-5' };
        return result;
      };
    }
    fs.writeFileSync = (file, data, options) => {
      if (basename(file) === 'rows.json' && basename(dirname(file)) === 'rasta_economic')
        restoredEconomic = file;
      if (basename(file) === api.pendingFixtureFile && data.length) {
        if (basename(dirname(file)) === 'retained') {
          backup = file;
          pinned = Buffer.from(fault === 'occupied' ? 'existing backup' : data);
          if (fault === 'occupied') writeFileSync(file, pinned, { mode: 0o600, flag: 'wx' });
        } else working = file;
      }
      const written = writeFileSync(file, data, options);
      if (file === working && readFileSync(file).equals(pinned)) trace('copied');
      return written;
    };
    fs.renameSync = (from, to) => {
      renameSync(from, to);
      if (basename(to) !== 'active.json') return;
      const slot = JSON.parse(readFileSync(to)).slot;
      trace(slot);
      if (slot === 'candidate' && fault === 'changed backup') fs.appendFileSync(backup, 'drift');
      // Only after journal recovery and reselection, leave the pinned dump,
      // payment rows and ledger intact and damage a restored purchase detail.
      if (slot !== 'previous' || !working ||
          !['missing purchase detail', 'foreign purchase detail'].includes(fault)) return;
      const data = JSON.parse(readFileSync(restoredEconomic));
      const [a, b] = data.records;
      if (fault === 'missing purchase detail') a[5].pop();
      else a[5][0].organizationId = b[5][0].organizationId;
      writeFileSync(restoredEconomic, JSON.stringify(data));
      trace(fault);
    };
    fs.rmSync = (path, options) => {
      if (working && path === dirname(working))
        trace(readFileSync(working).equals(pinned) ? 'unchanged' : 'advanced');
      if (backup && path === dirname(dirname(backup)))
        trace(readFileSync(backup).equals(pinned) ? 'retained' : 'overwritten');
      return rmSync(path, options);
    };
    syncBuiltinESMExports();
    const open = api.openPendingFixtureStore;
    api.openPendingFixtureStore = (dir) => {
      const store = open(dir);
      if (working && fault === 'leak') store.readPurchases = () => 'private posting';
      if (restarted && fault === 'posting detail') {
        // Diverge on readback only, after both owner statements matched.
        const { readPurchases } = store;
        store.readPurchases = (id) => {
          const history = readPurchases(id);
          if (id !== checkedOwner || !history) return history;
          return history.replaceAll('2026-03', '2026-02');
        };
      }
      const { recoveryCandidate, savePostings } = store;
      store.recoveryCandidate = (id, env, include) => {
        const key = id.slice(-1);
        if (fault === key) env = { ...env, RASTA_PROVINCE_PROFILE: {
          ...env.RASTA_PROVINCE_PROFILE, provinceId: 'other-province'
        }};
        const candidate = recoveryCandidate(id, env, include);
        trace(key + ' ' + (candidate?.kind ?? 'rejected'));
        return candidate;
      };
      store.savePostings = (...args) => {
        if (working) {
          trace('save ' + args[0].slice(-1));
          if (fault === 'write') return false;
        }
        return savePostings(...args);
      };
      return store;
    };
    const { run } = RewardFixtureJournal.prototype;
    RewardFixtureJournal.prototype.run = async function(scope, ...args) {
      const result = await run.call(this, scope, ...args);
      if (working) trace(scope.organizationId.slice(-1) + ' ' + (result?.scan?.stopReason ?? 'idle'));
      if (working && fault === 'after write')
        throw new Error('private posting amountMinor=9007199254740993 ' + scope.organizationId + ' ' + working);
      return result;
    };
  `;
  const run = runCLI(
    [mode],
    [
      '--disable-warning=ExperimentalWarning',
      '--import',
      'data:text/javascript,' + encodeURIComponent(observer),
    ],
  );
  assert.ok(run.output[3]);
  return { run, steps: run.output[3].trim().split('\n') };
}

for (const mode of /** @type {const} */ ([ROLLBACK, OFFLINE])) {
  test(
    mode + ' resumes only the interrupted compensation, stays idle and restores owner statements',
    () => {
      const { run, steps } = rewardRollback('', mode);
      assert.equal(run.stderr, '');
      assert.equal(run.status, 0);
      assert.deepEqual(steps, [
        'previous',
        'candidate',
        'copied',
        'A pending',
        'B postings',
        'save A',
        'A EXHAUSTED',
        'A postings',
        'A idle',
        'B postings',
        'B idle',
        'previous',
        'restarted',
        'A postings',
        'A owner purchase',
        'A owner issuance',
        'A private purchase',
        'A private issuance',
        'B postings',
        'B owner purchase',
        'B owner issuance',
        'B private purchase',
        'B private issuance',
        'advanced',
        'retained',
      ]);
      const report = JSON.parse(run.stdout);
      const planned = mode === ROLLBACK;
      assert.equal(report.mode, mode.slice(2));
      assert.equal(report.scenario, planned ? 'good' : 'misrouted');
      assert.equal(report.candidateStatus, 200);
      if (planned) assert.equal(Object.hasOwn(report, 'failedRoute'), false);
      else assert.equal(report.failedRoute, DISABLED[0]);
      assert.equal(report.restored, 'previous');
      assert.equal(report.recheckedTenants, 2);
      assert.equal(report.recovery.revision, checkoutRevision());
      assert.equal(Object.hasOwn(report.recovery, planned ? 'rejected' : 'replaced'), false);
      const candidate = planned ? report.recovery.replaced : report.recovery.rejected;
      const modules = [...PREVIOUS, 'rewards', 'insurance'];
      assert.equal(report.recovery.profileDigest, profileDigest({ provinceId: 'آزمایش', modules }));
      assert.equal(
        candidate.profileDigest,
        profileDigest({ provinceId: 'آزمایش', modules: [...modules, 'inventory'] }),
      );
      assert.equal(candidate.revision, report.recovery.revision);
      assert.notEqual(candidate.pin, report.recovery.pin);
      assert.equal(report.restartRecommendation.scope, 'isolated-rehearsal');
      assert.equal(report.restartRecommendation.slot, 'previous');
      assert.deepEqual(report.enabled, [...ENABLED, REWARDS, DISABLED[1]]);
      assert.deepEqual(report.disabled, [DISABLED[0]]);
      assert.deepEqual(report.rewardJournal, {
        tenants: 2,
        purchasePostings: 2,
        issuancePostings: 2,
        pendingCompensations: 1,
        resumed: 1,
      });
      assert.doesNotMatch(
        run.stdout,
        /ORG-DRILL|USR-TEST|RWR_|ORD_|amountMinor|\.sqlite|\.province-/i,
      );
      assert.doesNotMatch(
        run.stdout,
        /synthetic-buyer-|order-[01]|event-[01]|rule-[12]|periodKey|subjectUserId/,
      );
      assert.doesNotMatch(
        run.stdout,
        /originalPoints|compensationPoints|remainingPoints|netPoints/,
      );
    },
  );
}

for (const fault of ['missing purchase detail', 'foreign purchase detail']) {
  test('reward rollback withholds restart on ' + fault + ' after reselection', () => {
    const { run, steps } = rewardRollback(fault);
    assertStopped(run, 'rollback');
    assert.ok(!steps.includes('restarted'));
    assert.deepEqual(steps.slice(-5), ['B idle', 'previous', fault, 'advanced', 'retained']);
  });
}

for (const fault of ['healthy', 'outage']) {
  test('reward recovery requires the expected candidate fault before copying: ' + fault, () => {
    const { run, steps } = rewardRollback(fault, OFFLINE);
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr, 'Province rollback drill failed during candidate startup.\n');
    assert.deepEqual(steps, ['previous', 'candidate', 'retained']);
  });
}

test('reward recovery stops before copying a changed retained journal', () => {
  const { run, steps } = rewardRollback('changed backup', OFFLINE);
  assertStopped(run, 'reward journal recovery');
  assert.deepEqual(steps, ['previous', 'candidate', 'overwritten']);
});

for (const fault of ['changed journal', 'posting detail', 'purchase', 'issuance', 'non-owner']) {
  test('reward recovery withholds the recommendation on divergence after restart: ' + fault, () => {
    const { run, steps } = rewardRollback(fault, OFFLINE);
    assertStopped(run, 'reward journal recovery');
    assert.ok(steps.includes('restarted'));
    if (fault === 'posting detail') assert.ok(steps.includes('A private issuance'));
    assert.deepEqual(
      steps.filter((step) => step.startsWith('save ')),
      ['save A'],
    );
    assert.deepEqual(steps.slice(-2), ['advanced', 'retained']);
  });
}

for (const [fault, description, expected] of /** @type {const} */ ([
  [
    'A',
    'incompatible pending scan',
    ['previous', 'candidate', 'copied', 'A rejected', 'unchanged'],
  ],
  [
    'B',
    'incompatible retained postings',
    ['previous', 'candidate', 'copied', 'A pending', 'B rejected', 'unchanged'],
  ],
  [
    'write',
    'failed compensation write',
    ['previous', 'candidate', 'copied', 'A pending', 'B postings', 'save A', 'A idle', 'unchanged'],
  ],
  [
    'after write',
    'private journal error after compensation',
    [
      'previous',
      'candidate',
      'copied',
      'A pending',
      'B postings',
      'save A',
      'A EXHAUSTED',
      'advanced',
    ],
  ],
  ['leak', 'cross-tenant read', ['previous', 'candidate', 'copied', 'unchanged']],
  ['occupied', 'existing retained backup', []],
])) {
  for (const mode of /** @type {const} */ ([ROLLBACK, OFFLINE])) {
    test(mode + ' stops before switching on ' + description, () => {
      const { run, steps } = rewardRollback(fault, mode);
      assertStopped(run, 'reward journal recovery');
      assert.deepEqual(steps, [...expected, 'retained']);
    });
  }
}

test('CLI forbids paths, unknown switches and extra arguments without echo or fallback', () => {
  for (const args of [
    ['--unknown'],
    [OFFLINE, 'private.dump'],
    [OFFLINE, OFFLINE],
    [ROLLBACK, 'private.dump'],
    [ROLLBACK, ROLLBACK],
    [PAYMENT, 'private.dump'],
    [PAYMENT, ROLLBACK],
    [PAYMENT, GUIDED],
    [OFFLINE, ROLLBACK],
    [GUIDED, 'private.dump'],
    [GUIDED, ROLLBACK],
    [GUIDED_INSURANCE, 'private.dump'],
    [GUIDED_INSURANCE, GUIDED],
    [GUIDED_INSURANCE, INSURANCE],
  ]) {
    const { status, stdout, stderr } = runCLI(args);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.equal(stderr, 'Invalid province rollback drill arguments.\n');
  }
});

const ECONOMIC_LINK_FAULTS = [
  'missing journal',
  'detached account',
  'foreign account',
  'wrong currency',
  'missing wallet',
  'detached wallet',
  'foreign wallet',
  'wallet currency',
];

// Intercept only the CLI process. Track real gateway starts on a separate pipe
// so every failure must leave stdout empty and stderr free of fixture values.
/** @param {string} flag @param {string} fault @param {string} phase @param {string} [input] */
function traceCLI(flag, fault, phase, input) {
  const guided = flag === GUIDED || flag === GUIDED_INSURANCE;
  const observer = `
    import fs from 'node:fs';
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename, dirname } from 'node:path';
    import { PassThrough } from 'node:stream';
    const fault = ${JSON.stringify(fault)};
    const phase = ${JSON.stringify(phase)};
    const payment = ${flag === PAYMENT};
    const policy = ${JSON.stringify(INSURANCE)};
    if (phase === 'timeout' || phase === 'interrupt') {
      // Keep input open until the real prompt registers its deadline and interrupt handler.
      Object.defineProperty(process, 'stdin', { value: new PassThrough() });
      const schedule = globalThis.setTimeout;
      globalThis.setTimeout = (fn, delay, ...args) =>
        delay === 60_000
          ? schedule(phase === 'interrupt' ? () => process.emit('SIGINT') : fn, 1)
          : schedule(fn, delay, ...args);
    }
    const assetFault = ['missing asset', 'swapped asset owners', 'missing receipt', 'foreign receipt binding'].includes(fault);
    const economicFault = ${ECONOMIC_LINK_FAULTS.includes(fault)};
    const owner = assetFault ? 'asset' : economicFault ? 'economic' : payment ? (fault === 'marketplace return' ? 'marketplace' : 'economic') :
      { order: 'marketplace', journal: 'economic', premium: 'asset', claim: 'asset', tombstone: 'asset' }[fault] ?? 'procurement';
    function damageLinks(data) {
      const [a, b] = data.records;
      if (fault === 'missing journal') delete b[3].journal;
      else if (fault === 'detached account') a[3].account.id = 'detached';
      else if (fault === 'foreign account') a[3].account.organizationId = b[3].account.organizationId;
      else if (fault === 'wrong currency') a[3].account.currency = 'USD';
      else if (fault === 'missing wallet') delete a[0].wallet;
      else if (fault === 'detached wallet') a[0].wallet.id = 'detached';
      else if (fault === 'foreign wallet') a[0].wallet.organizationId = b[0].organizationId;
      else if (fault === 'wallet currency') a[0].wallet.currency = 'USD';
      else if (fault === 'missing asset') a.splice(3, 1);
      else if (fault === 'missing receipt') b[4] = [];
      else if (fault === 'foreign receipt binding') b[4][0].claim_token = a[4][0].claim_token;
      else [a[3].organizationId, b[3].organizationId] = [b[3].organizationId, a[3].organizationId];
    }
    const trace = (value) => fs.writeSync(3, value + '\\n');
    const { writeFileSync, renameSync } = fs;
    fs.renameSync = (from, to) => {
      renameSync(from, to);
      if (basename(to) !== 'active.json') return;
      trace('select ' + JSON.parse(fs.readFileSync(to)).slot);
      if ((assetFault || economicFault) && phase === 'baseline') {
        const rows = JSON.parse(fs.readFileSync(restored, 'utf8'));
        damageLinks(rows);
        writeFileSync(restored, JSON.stringify(rows));
        trace('altered');
      }
    };
    let restored, archive, originalChecks, originalInput;
    const originals = new Map();
    fs.writeFileSync = (file, data, options) => {
      if (file.endsWith('/rasta_procurement.dump')) {
        archive = file;
        trace(dirname(dirname(file)));
        if (fault === 'archive') data[0] ^= 1;
      }
      if (file.endsWith('/rasta_' + owner + '/rows.json')) {
        restored = file;
        trace('restore');
        if (fault === 'restore') throw new Error('private fixture failure');
        if ((assetFault || economicFault) && phase === 'restore') {
          const rows = JSON.parse(data.toString());
          damageLinks(rows);
          data = JSON.stringify(rows);
          trace('altered');
        }
      }
      if (payment && (file.endsWith('/rasta_economic/rows.json') || file.endsWith('/rasta_marketplace/rows.json'))) {
        if (originals.has(file)) trace('replayed write');
        originals.set(file, Buffer.from(data));
      }
      return writeFileSync(file, data, options);
    };
    const { spawnSync } = child;
    let checks = 0;
    child.spawnSync = (command, args, options) => {
      if (args[0] !== 'start.mjs') return spawnSync(command, args, options);
      const slot = basename(dirname(dirname(options.cwd)));
      if (slot === 'candidate' && ['misrouted', '503'].includes(fault)) options.env.DRILL_CANDIDATE = fault;
      const check = args[1] === '--check';
      if (check) checks++;
      const probe = !check && checks > 0;
      if (probe && fault === 'unhealthy quotation') options.env.DRILL_RESTORED_ROUTE = ${JSON.stringify(ENABLED.at(-1))};
      if (probe && ['unhealthy policy', 'disabled policy', 'disabled outage'].includes(fault))
        options.env.DRILL_RESTORED_ROUTE = policy;
      if (probe && fault === 'missing outage') delete options.env.DRILL_RESTORED_ROUTE;
      const result = spawnSync(command, args, options);
      trace(slot + (args[1] || ''));
      if (payment && !check && !['misrouted', '503'].includes(fault)) {
        const rows = JSON.parse(result.stdout);
        const links = rows.slice(-2);
        if (/ORG-DRILL|intent-|wallet-|walletId|task-|resolution-|amountMinor|90071992547|transaction-|settlement-|reversal-|journal-|account-|entry-/.test(options.input))
          trace('unsafe projection');
        if (originalInput && originalInput !== options.input) trace('changed gateway input');
        if (slot === 'candidate') {
          if (fault === 'wrong tenant') links.reverse();
          if (fault === 'missing fault') links.splice(0, 2, ...originalChecks);
          if (fault === 'open candidate gate') rows.find(([path]) => path === policy)[1] = 200;
          if (['wrong tenant', 'missing fault', 'open candidate gate'].includes(fault))
            result.stdout = JSON.stringify([...rows.slice(0, -2), ...links]);
          if (!fault) {
            const intact = JSON.stringify(links[0]) === JSON.stringify(originalChecks[0]);
            const broken = ['payment-reconciliation', originalChecks[1][1], '', ''];
            if (result.status === 0 && rows[0][1] === 200 && intact && JSON.stringify(links[1]) === JSON.stringify(broken))
              trace('healthy boot lost one task link');
          }
        } else if (probe) {
          if (fault === 'stale read') {
            links[1][2] = '';
            result.stdout = JSON.stringify(rows);
          }
          if (!fault && JSON.stringify(links) === JSON.stringify(originalChecks) &&
              originals.size === 2 && [...originals].every(([file, bytes]) => fs.readFileSync(file).equals(bytes)))
            trace('original links and both stores unchanged');
        } else {
          originalChecks = links;
          originalInput = options.input;
        }
      }
      if (probe && phase === 'policy trace') {
        const row = JSON.parse(result.stdout).find(([path]) => path === policy);
        trace('policy ' + row[1]);
      }
      if (probe && (fault === 'disabled outage' || (checks === 2 && fault === 'closed policy'))) {
        const routes = JSON.parse(result.stdout);
        const row = routes.find(([path]) => path === policy);
        row[1] = fault === 'disabled outage' ? 503 : 403;
        row[2] = '';
        result.stdout = JSON.stringify(routes);
        return result;
      }
      if (check && fault === 'launcher' && checks === (phase === 'second check' ? 2 : 1))
        throw new Error('private launcher failure ' + options.cwd + '\\nrecheck');
      if (probe && checks === 1 && ['two outages', 'order outage'].includes(fault)) {
        const routes = JSON.parse(result.stdout);
        const failed = routes.findIndex((row) => row[1] === 503);
        if (fault === 'order outage') routes[failed] = [routes[failed][0], ...routes[1].slice(1)];
        routes[1] = [routes[1][0], 503, ''];
        result.stdout = JSON.stringify(routes);
        return result;
      }
      if (probe && ['wrong marker', 'open gate', 'private route', 'private body'].includes(fault)) {
        const routes = JSON.parse(result.stdout);
        if (fault === 'wrong marker') routes[1][2] = 'private marker';
        if (fault === 'open gate') routes.at(-1)[1] = 200;
        if (fault === 'private route') routes.find((row) => row[1] === 503)[0] = 'private name';
        if (fault === 'private body') routes.find((row) => row[1] === 503)[2] = 'private response';
        result.stdout = JSON.stringify(routes);
        return result;
      }
      const damage = phase === 'before candidate' ? slot === 'previous' && checks === 0
        : phase === 'rollback preflight' ? slot === 'candidate'
        : phase === 'first check' ? checks === 1 && check
        : phase === 'second check' ? checks === 2 && check
        : probe && checks === ${guided && phase === 'recovery verification' ? 2 : 1};
      if (damage && restored && (assetFault || economicFault || ['retained backup', 'order', 'group', 'quotation', 'PO quantity', 'PO unit price', 'journal', 'tenant', 'premium', 'claim', 'tombstone', 'intent', 'task', 'resolution', 'refund', 'transaction', 'settlement', 'marketplace return'].includes(fault))) {
        if (fault === 'retained backup') {
          const bytes = fs.readFileSync(archive);
          bytes[0] ^= 1;
          writeFileSync(archive, bytes);
        } else {
          const data = JSON.parse(fs.readFileSync(restored, 'utf8'));
          if (assetFault || economicFault) damageLinks(data);
          if (fault === 'order') data.records[1][1].orderId = data.records[0][0].id;
          if (fault === 'group') data.records[1][1].requestId = data.records[0][0].id;
          if (fault === 'quotation') data.records[1][3].amountMinor = data.records[0][3].amountMinor;
          if (fault === 'PO quantity') data.records[1][5].quantity++;
          if (fault === 'PO unit price') {
            const line = data.records[0][5];
            line.unitPriceMinor = (BigInt(line.unitPriceMinor) - 1n).toString();
          }
          if (fault === 'journal') data.records[1][3].entries[1].amountMinor = data.records[0][3].entries[0].amountMinor;
          if (fault === 'intent') data.records[1][0].amountMinor = data.records[0][0].amountMinor;
          if (fault === 'task') data.records[1][1].paymentIntentId = data.records[0][0].id;
          if (fault === 'resolution') data.records[1][2].taskId = data.records[0][1].id;
          if (fault === 'refund') data.records[1].at(-1).sourceReference = data.records[0].at(-1).sourceReference;
          if (fault === 'transaction') data.records[1].at(-1).transactionId = data.records[0].at(-1).transactionId;
          if (fault === 'settlement') data.records[1].at(-1).settlementId = data.records[0].at(-1).settlementId;
          if (fault === 'marketplace return') data.records[1][2].orderId = data.records[0][0].id;
          if (fault === 'premium') {
            const policy = data.records[1][0];
            policy.premiumMinor = (BigInt(policy.premiumMinor) + 1n).toString();
          }
          if (fault === 'claim') data.records[1][1].policyId = data.records[0][0].id;
          if (fault === 'tombstone') data.records[1][2][1].documentRemovedAt = null;
          if (fault === 'tenant') data.rows[1][1] = data.rows[0][1];
          writeFileSync(restored, JSON.stringify(data));
        }
        trace('altered');
      }
      return result;
    };
    syncBuiltinESMExports();
  `;
  const run = runCLI(
    [flag],
    ['--import', 'data:text/javascript,' + encodeURIComponent(observer)],
    input,
  );
  assert.ok(run.output[3]);
  const [root, ...steps] = run.output[3].trim().split('\n');
  assert.match(basename(root), /^\.province-offline-/);
  assert.equal(existsSync(root), false);
  return { run, steps };
}

for (const [flag, fault, phase] of [
  [OFFLINE, 'archive', 'restore'],
  [OFFLINE, 'restore', 'restore'],
  ...ECONOMIC_LINK_FAULTS.flatMap((fault) => [
    [ROLLBACK, fault, 'restore'],
    [ROLLBACK, fault, 'baseline'],
  ]),
  [GUIDED_INSURANCE, 'missing asset', 'restore'],
  [GUIDED_INSURANCE, 'swapped asset owners', 'restore'],
  [GUIDED_INSURANCE, 'swapped asset owners', 'baseline'],
  [GUIDED_INSURANCE, 'missing receipt', 'restore'],
  [GUIDED_INSURANCE, 'foreign receipt binding', 'baseline'],
  [OFFLINE, 'quotation', 'recovery verification'],
  [OFFLINE, 'PO quantity', 'recovery verification'],
  [OFFLINE, 'PO unit price', 'recovery verification'],
  [OFFLINE, 'tenant', 'recovery verification'],
  [OFFLINE, 'retained backup', 'recovery verification'],
  [ROLLBACK, 'misrouted', 'candidate startup'],
  [ROLLBACK, '503', 'candidate startup'],
  [ROLLBACK, 'retained backup', 'rollback preflight'],
  [ROLLBACK, 'order', 'rollback preflight'],
  [ROLLBACK, 'group', 'rollback preflight'],
  [ROLLBACK, 'quotation', 'rollback preflight'],
  [ROLLBACK, 'PO quantity', 'rollback preflight'],
  [ROLLBACK, 'PO unit price', 'rollback preflight'],
  [ROLLBACK, 'journal', 'rollback preflight'],
  [ROLLBACK, 'tenant', 'rollback preflight'],
  [ROLLBACK, 'unhealthy quotation', 'rollback'],
  [ROLLBACK, 'quotation', 'recovery verification'],
]) {
  test(`${flag} withholds evidence on ${fault} damage during ${phase}`, () => {
    const { run, steps } = traceCLI(flag, fault, phase, 'recheck\n');
    const stopped = phase === 'rollback' || phase === 'recovery verification';
    if (stopped) {
      assertStopped(run, phase, fault === 'unhealthy quotation' ? ROUTE_FAILURE : '');
    } else {
      assert.equal(run.status, 1);
      assert.equal(run.stdout, '');
      assert.equal(run.stderr, `Province rollback drill failed during ${phase}.\n`);
    }
    const expected = fault === 'archive' ? [] : ['restore'];
    if (phase === 'restore' && (flag === GUIDED_INSURANCE || flag === ROLLBACK))
      expected.push('altered');
    if (phase === 'baseline') expected.push('select previous', 'altered');
    else if (phase !== 'restore')
      expected.push('select previous', 'previous', 'select candidate', 'candidate');
    if (stopped) expected.push('select previous', 'previous--check', 'previous');
    if (phase === 'rollback preflight' || phase === 'recovery verification')
      expected.push('altered');
    assert.deepEqual(steps, expected);
  });
}

const STOPPED_STEPS = [
  'restore',
  'select previous',
  'previous',
  'select candidate',
  'candidate',
  'select previous',
  'previous--check',
  'previous',
];

test('foreign ledger ownership after baseline blocks candidate and rollback startup', () => {
  const { run, steps } = traceCLI(OFFLINE, 'foreign account', 'before candidate');
  assertStopped(run, 'rollback');
  assert.deepEqual(steps, [
    ...STOPPED_STEPS.slice(0, 3),
    'altered',
    'select candidate',
    'select previous',
  ]);
});

test('a journal lost during the launcher check blocks the previous gateway', () => {
  const { run, steps } = traceCLI(ROLLBACK, 'missing journal', 'first check');
  assertStopped(run, 'rollback');
  assert.deepEqual(steps, [...STOPPED_STEPS.slice(0, -1), 'altered']);
});

test('a healthy candidate losing one restored payment link rolls back without replaying financial writes', () => {
  const { run, steps } = traceCLI(PAYMENT, '', '');
  checkOfflineReport(PAYMENT, run);
  assert.deepEqual(steps, [
    ...STOPPED_STEPS.slice(0, 5),
    'healthy boot lost one task link',
    ...STOPPED_STEPS.slice(5),
    'original links and both stores unchanged',
  ]);
});

for (const fault of ['503', 'misrouted', 'open candidate gate', 'wrong tenant', 'missing fault']) {
  test(`payment rehearsal withholds recovery evidence on ${fault}`, () => {
    const { run, steps } = traceCLI(PAYMENT, fault, '');
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr, 'Province rollback drill failed during candidate startup.\n');
    assert.deepEqual(steps, fault === 'missing fault' ? STOPPED_STEPS.slice(0, 5) : STOPPED_STEPS);
  });
}

test('the restored gateway must reproduce both original payment readbacks', () => {
  const { run, steps } = traceCLI(PAYMENT, 'stale read', '');
  assertStopped(run, 'rollback');
  assert.deepEqual(steps, STOPPED_STEPS);
});

test('changed refund evidence during the candidate read cannot qualify as a read-only fault', () => {
  const { run, steps } = traceCLI(PAYMENT, 'refund', 'rollback preflight');
  assertStopped(run, 'rollback');
  assert.deepEqual(steps, [...STOPPED_STEPS.slice(0, 5), 'altered', 'select previous']);
});

for (const fault of [
  'intent',
  'task',
  'resolution',
  'journal',
  'refund',
  'transaction',
  'settlement',
  'marketplace return',
]) {
  test(`payment rollback stops if the original ${fault} changes after the restored probe`, () => {
    const { run, steps } = traceCLI(PAYMENT, fault, 'recovery verification');
    assertStopped(run, 'recovery verification');
    assert.deepEqual(steps, [...STOPPED_STEPS, 'altered']);
  });
}

test('rollback stops on a private launcher error before the restored probe or prompt', () => {
  const { run, steps } = traceCLI(GUIDED, 'launcher', 'rollback', 'recheck\n');
  assertStopped(run, 'rollback');
  assert.deepEqual(steps, STOPPED_STEPS.slice(0, -1));
});

test('final verification rejects a rechecked route outside the guided scenario', () => {
  const { run, steps } = traceCLI(GUIDED, 'order outage', '', 'recheck\n');
  const orderFailure = ROUTE_FAILURE.replace('/v1/rfqs/R1/quotations/mine', '/v1/orders');
  assertStopped(run, 'recovery verification', orderFailure + PROMPT);
  assert.deepEqual(steps, [...STOPPED_STEPS, 'previous--check', 'previous']);
});

test('guided recovery verifies the same restored selection without applying it again', () => {
  const { run, steps } = traceCLI(GUIDED, '', '', 'recheck\r\n');
  checkOfflineReport(GUIDED, run);
  assert.deepEqual(steps, [...STOPPED_STEPS, 'previous--check', 'previous']);
});

test('a missing asset after baseline blocks the candidate and rollback gateways', () => {
  const { run, steps } = traceCLI(
    GUIDED_INSURANCE,
    'missing asset',
    'before candidate',
    'recheck\n',
  );
  assertStopped(run, 'rollback');
  assert.deepEqual(steps, [
    ...STOPPED_STEPS.slice(0, 3),
    'altered',
    'select candidate',
    'select previous',
  ]);
});

test('a missing asset after the candidate stops insurance rollback before launcher validation', () => {
  const { run, steps } = traceCLI(
    GUIDED_INSURANCE,
    'missing asset',
    'rollback preflight',
    'recheck\n',
  );
  assertStopped(run, 'rollback');
  assert.deepEqual(steps, [...STOPPED_STEPS.slice(0, 5), 'altered', 'select previous']);
});

test('swapped asset owners stop insurance rollback before the previous gateway boots', () => {
  const { run, steps } = traceCLI(
    GUIDED_INSURANCE,
    'swapped asset owners',
    'first check',
    'recheck\n',
  );
  assertStopped(run, 'rollback');
  assert.deepEqual(steps, [...STOPPED_STEPS.slice(0, -1), 'altered']);
});

test('guided insurance recovery confirms one fresh policy read on the same restored selection', () => {
  const { run, steps } = traceCLI(GUIDED_INSURANCE, '', 'policy trace', 'recheck\n');
  checkOfflineReport(GUIDED_INSURANCE, run);
  assert.deepEqual(steps, [
    ...STOPPED_STEPS,
    'policy 503',
    'previous--check',
    'previous',
    'policy 200',
  ]);
});

for (const [reason, input] of [
  ['refusal', '\n'],
  ['invalid confirmation', 'private-value\n'],
  ['repeated confirmation', 'recheck\nrecheck\n'],
]) {
  test(`guided insurance recovery stops on ${reason} without another launch`, () => {
    const { run, steps } = traceCLI(GUIDED_INSURANCE, '', '', input);
    assertStopped(run, 'rollback', POLICY_FAILURE + PROMPT);
    assert.deepEqual(steps, STOPPED_STEPS);
  });
}

test('a persistent policy outage exhausts the single confirmed recheck', () => {
  const { run, steps } = traceCLI(
    GUIDED_INSURANCE,
    'unhealthy policy',
    'policy trace',
    'recheck\n',
  );
  assertStopped(run, 'health recheck', POLICY_FAILURE + PROMPT);
  assert.deepEqual(steps, [
    ...STOPPED_STEPS,
    'policy 503',
    'previous--check',
    'previous',
    'policy 503',
  ]);
});

test('insurance disabled in the restored profile stays forbidden even under outage injection', () => {
  const { run, steps } = traceCLI(GUIDED, 'disabled policy', 'policy trace', 'recheck\n');
  assertStopped(run, 'recovery verification');
  assert.deepEqual(steps, [...STOPPED_STEPS, 'policy 403']);
});

test('a substituted 503 on a disabled policy route is never eligible for confirmation', () => {
  const { run, steps } = traceCLI(GUIDED, 'disabled outage', 'policy trace', 'recheck\n');
  assertStopped(run, 'rollback');
  assert.deepEqual(steps, [...STOPPED_STEPS, 'policy 403']);
});

test('a guided insurance report requires the expected policy outage', () => {
  const { run, steps } = traceCLI(GUIDED_INSURANCE, 'missing outage', 'policy trace', 'recheck\n');
  assertStopped(run, 'recovery verification');
  assert.deepEqual(steps, [...STOPPED_STEPS, 'policy 200']);
});

for (const fault of ['order outage', 'two outages', 'private body', 'private route']) {
  test(`guided insurance recovery rejects ${fault} before confirmation`, () => {
    const { run, steps } = traceCLI(GUIDED_INSURANCE, fault, '', 'recheck\n');
    assertStopped(run, 'rollback');
    assert.deepEqual(steps, STOPPED_STEPS);
  });
}

for (const [fault, when, ...extra] of [
  ['closed policy', 'probe', 'previous--check', 'previous'],
  ['premium', 'pause', 'altered'],
  ['missing asset', 'second check', 'previous--check', 'altered'],
  ['swapped asset owners', 'recovery verification', 'previous--check', 'previous', 'altered'],
  ['claim', 'recovery verification', 'previous--check', 'previous', 'altered'],
  ['missing receipt', 'recovery verification', 'previous--check', 'previous', 'altered'],
  ['foreign receipt binding', 'recovery verification', 'previous--check', 'previous', 'altered'],
  ['tombstone', 'recovery verification', 'previous--check', 'previous', 'altered'],
]) {
  test(`guided insurance recovery stops on ${fault} during ${when}`, () => {
    const { run, steps } = traceCLI(GUIDED_INSURANCE, fault, when, 'recheck\n');
    assertStopped(
      run,
      when === 'recovery verification' ? when : 'health recheck',
      POLICY_FAILURE + PROMPT,
    );
    assert.deepEqual(steps, [...STOPPED_STEPS, ...extra]);
  });
}

for (const [reason, input] of /** @type {const} */ ([
  ['timeout', undefined],
  ['interrupt', undefined],
  ['end of input', undefined],
  ['cancel', '\n'],
  ['incomplete input', 'recheck'],
  ['unknown input', 'private-value\n'],
  ['extra input', 'recheck\nrecheck\n'],
])) {
  test(`guided recovery stops on ${reason} without a second launch`, () => {
    const { run, steps } = traceCLI(GUIDED, '', reason, input);
    assertStopped(run, 'rollback', ROUTE_FAILURE + PROMPT);
    assert.deepEqual(steps, STOPPED_STEPS);
  });
}

for (const fault of [
  'wrong marker',
  'open gate',
  'private route',
  'private body',
  'two outages',
  '503',
]) {
  test(`guided recovery offers no retry or child output on ${fault}`, () => {
    const { run, steps } = traceCLI(GUIDED, fault, '', 'recheck\n');
    assertStopped(run, 'rollback');
    assert.deepEqual(steps, STOPPED_STEPS);
  });
}

for (const [fault, when, ...extra] of [
  ['tenant', 'pause', 'altered'],
  ['retained backup', 'pause', 'altered'],
  ['quotation', 'pause', 'altered'],
  ['launcher', 'second check', 'previous--check'],
  ['tenant', 'second check', 'previous--check', 'altered'],
  ['unhealthy quotation', 'probe', 'previous--check', 'previous'],
  ['order', 'recovery verification', 'previous--check', 'previous', 'altered'],
  ['group', 'recovery verification', 'previous--check', 'previous', 'altered'],
  ['quotation', 'recovery verification', 'previous--check', 'previous', 'altered'],
  ['journal', 'recovery verification', 'previous--check', 'previous', 'altered'],
]) {
  test(`guided recovery stops on ${fault} during ${when} without reapplying the backup`, () => {
    const { run, steps } = traceCLI(GUIDED, fault, when, 'recheck\n');
    const phase = when === 'recovery verification' ? when : 'health recheck';
    assertStopped(run, phase, ROUTE_FAILURE + PROMPT);
    assert.deepEqual(steps, [...STOPPED_STEPS, ...extra]);
  });
}

/**
 * Observe the generated launcher, including attempts that fail before any probe.
 * @param {import('node:test').TestContext} t
 * @param {{rejectCheck?: boolean, afterCheck?: () => void}} [fault]
 */
function watchGateway(t, { rejectCheck, afterCheck } = {}) {
  const { spawnSync } = childProcess;
  /** @type {Array<{step: string, status: number | null, stdout: string}>} */
  const attempts = [];
  /** @param {Parameters<typeof spawnSync>} invocation */
  function observe(...invocation) {
    const [command, args, options] = invocation;
    if (args?.[0] !== 'start.mjs') return spawnSync(...invocation);
    const check = args[1] === '--check';
    if (check) assert.deepEqual(Object.keys(options?.env ?? {}), ['RASTA_PROVINCE_PROFILE']);
    const slot = basename(dirname(dirname(String(options?.cwd))));
    const result =
      check && rejectCheck
        ? spawnSync(command, args, { ...options, env: { RASTA_PROVINCE_PROFILE: '{}' } })
        : spawnSync(...invocation);
    attempts.push({
      step: check ? slot + ' --check' : slot,
      status: result.status,
      stdout: result.stdout.toString(),
    });
    if (check) afterCheck?.();
    return result;
  }
  const spy = t.mock.method(childProcess, 'spawnSync', observe);
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
  return attempts;
}

for (const scenario of /** @type {const} */ (['good', 'misrouted', 'exposed', '503'])) {
  test(`${scenario} candidate selects the expected profile and routes without changing tenant bytes`, async (t) => {
    const runs = watchGateway(t);
    /** @type {Array<{active: ReturnType<typeof selection>, entry: number, data: Buffer}>} */
    const states = [];
    let directory = '';
    const report = await rollbackProvinceDrill((root) => {
      directory = root;
      states.push({
        active: selection(root),
        entry: statSync(join(root, ENTRY)).ino,
        data: readFileSync(join(root, 'tenants.json')),
      });
    }, scenario);
    assert.equal(existsSync(directory), false);
    const accepted = scenario === 'good';
    assert.deepEqual(
      states.map(({ active }) => active.slot),
      accepted ? ['previous', 'candidate'] : ['previous', 'candidate', 'previous'],
    );
    const [before, upgrade, restored] = states;
    assert.deepEqual(JSON.parse(before.active.profile).modules, PREVIOUS);
    assert.deepEqual(JSON.parse(upgrade.active.profile).modules, [...PREVIOUS, 'rewards']);
    for (const { active } of states) {
      assert.match(active.pin, /^[a-f0-9]{64}$/);
      assert.match(active.revision, /^[a-f0-9]{40}$/);
      assert.equal(active.revision, before.active.revision);
    }
    assert.notEqual(before.active.pin, upgrade.active.pin);
    assert.equal(upgrade.entry, before.entry);
    assert.deepEqual(upgrade.data, before.data);
    assert.deepEqual(
      runs.map(({ step }) => step),
      accepted
        ? ['previous', 'candidate']
        : ['previous', 'candidate', 'previous --check', 'previous'],
    );
    if (!accepted) {
      assert.deepEqual(restored, before);
      assert.deepEqual(JSON.parse(restored.data.toString()), [
        { organizationId: 'ORG-DRILL-A', marker: 'fixture/ORG-DRILL-A' },
        { organizationId: 'ORG-DRILL-B', marker: 'fixture/ORG-DRILL-B' },
      ]);
      const marker = createHash('sha256').update(before.data).digest('hex');
      assert.equal(runs[2].status, 0);
      assert.equal(runs[3].status, 0);
      assert.deepEqual(JSON.parse(runs[3].stdout), [
        ['/health', 200, 'previous'],
        ...ENABLED.map((path) => [path, 200, marker]),
        ...[REWARDS, ...DISABLED].map((path) => [path, 403, '']),
      ]);
    }
    assert.deepEqual(report, {
      candidateStatus: scenario === '503' ? 503 : 200,
      restored: accepted ? null : 'previous',
      ...(scenario === 'misrouted' ? { failedRoute: REWARDS } : {}),
      ...(scenario === 'exposed' ? { failedRoute: '/v1/warehouses' } : {}),
      enabled: accepted ? [...ENABLED, REWARDS] : ENABLED,
      disabled: accepted ? DISABLED : [REWARDS, ...DISABLED],
    });
  });
}

test('planned rollback requires a backup and cannot fall back to the unbacked seed', async () => {
  let selections = 0;
  await assert.rejects(
    rollbackProvinceDrill(() => {
      selections++;
    }, 'planned-rollback'),
    { message: 'Province rollback drill failed during restore.' },
  );
  assert.equal(selections, 0);
});

test('planned rollback rechecks data on both sides of the switch and boots the pinned original', async (t) => {
  const runs = watchGateway(t);
  const digest = 'b'.repeat(64);
  const marker = createHash('sha256').update(Buffer.from(digest, 'hex')).digest('hex');
  /** @type {ReturnType<typeof selection>[]} */
  const slots = [];
  /** @type {string[]} */
  const checks = [];
  let directory = '';
  const report = await rollbackProvinceDrill(
    (root) => {
      directory = root;
      slots.push(selection(root));
    },
    'planned-rollback',
    {
      async restore(plan) {
        return {
          databases: plan.requiredRestores.map(({ database }) => database),
          dumpManifestSha256: 'a'.repeat(64),
          markerDigest: digest,
          /** @param {'insurance'|'economic'} [scope] */
          async recheck(scope) {
            checks.push((scope ? scope + '/' : '') + selection(directory).slot + '/' + runs.length);
          },
        };
      },
    },
  );
  assert.equal(existsSync(directory), false);
  assert.deepEqual(checks, [
    'economic/previous/0',
    'economic/candidate/1',
    'candidate/2',
    'economic/previous/2',
    'economic/previous/3',
    'previous/4',
  ]);
  assert.deepEqual(
    slots.map(({ slot }) => slot),
    ['previous', 'candidate', 'previous'],
  );
  assert.deepEqual(slots[2], slots[0]);
  assert.ok(report.recovery && 'replaced' in report.recovery);
  assert.equal(report.recovery.pin, slots[0].pin);
  assert.equal(report.recovery.replaced.pin, slots[1].pin);
  assert.deepEqual(
    runs.map(({ step }) => step),
    ['previous', 'candidate', 'previous --check', 'previous'],
  );
  assert.deepEqual(JSON.parse(runs[1].stdout), [
    ['/health', 200, 'candidate'],
    ...[...ENABLED, REWARDS].map((path) => [path, 200, marker]),
    ...DISABLED.map((path) => [path, 403, '']),
  ]);
  assert.deepEqual(JSON.parse(runs[3].stdout), [
    ['/health', 200, 'previous'],
    ...ENABLED.map((path) => [path, 200, marker]),
    ...[REWARDS, ...DISABLED].map((path) => [path, 403, '']),
  ]);
});

test('misrouted rollback rejects even a whitespace-only tenant change after reselection', async (t) => {
  const runs = watchGateway(t);
  let selections = 0;
  await assert.rejects(
    rollbackProvinceDrill((root) => {
      if (++selections === 3) {
        const file = join(root, 'tenants.json');
        writeFileSync(file, readFileSync(file, 'utf8') + '\n');
      }
    }, 'misrouted'),
    { message: 'Province rollback drill failed during rollback.' },
  );
  assert.equal(selections, 3);
  assert.deepEqual(
    runs.map(({ step }) => step),
    ['previous', 'candidate'],
  );
});

test('a rejected runtime preflight prevents a fresh gateway start', async (t) => {
  const runs = watchGateway(t, { rejectCheck: true });
  await assert.rejects(rollbackProvinceDrill(undefined, '503'), {
    message: 'Province rollback drill failed during rollback.',
  });
  assert.deepEqual(
    runs.map(({ step }) => step),
    ['previous', 'candidate', 'previous --check'],
  );
  assert.equal(runs[2].status, 1);
});

test('swapping tenant markers after a successful preflight still blocks restart', async (t) => {
  let directory = '';
  let swapped = false;
  const runs = watchGateway(t, {
    afterCheck() {
      const file = join(directory, 'tenants.json');
      const [a, b] = JSON.parse(readFileSync(file, 'utf8'));
      [a.marker, b.marker] = [b.marker, a.marker];
      writeFileSync(file, JSON.stringify([a, b]));
      swapped = true;
    },
  });
  await assert.rejects(
    rollbackProvinceDrill((root) => {
      directory = root;
    }, 'misrouted'),
    { message: 'Province rollback drill failed during rollback.' },
  );
  assert.equal(swapped, true);
  assert.deepEqual(
    runs.map(({ step }) => step),
    ['previous', 'candidate', 'previous --check'],
  );
  assert.equal(runs[2].status, 0);
  assert.equal(existsSync(directory), false);
});

test('rejects a malformed readback digest before starting even the baseline', async (t) => {
  const runs = watchGateway(t);
  let selections = 0;
  await assert.rejects(
    rollbackProvinceDrill(
      () => {
        selections++;
      },
      '503',
      {
        async restore(plan) {
          return {
            databases: plan.requiredRestores.map(({ database }) => database),
            dumpManifestSha256: 'a'.repeat(64),
            // A permissive hex decoder would silently drop the suffix.
            markerDigest: 'b'.repeat(64) + 'private-suffix',
            async recheck() {
              assert.fail('Unexpected readback');
            },
          };
        },
      },
    ),
    { message: 'Province rollback drill failed during restore.' },
  );
  assert.equal(selections, 0);
  assert.deepEqual(runs, []);
});

const BACKUP_FIELDS = /** @type {const} */ ([
  'dumpManifestSha256',
  'markerDigest',
  'databases',
  'profileDigest',
  'pin',
  'revision',
  'requiredRestores',
]);
/** @param {typeof BACKUP_FIELDS[number]} field @param {boolean} planned */
function checkBackupChange(field, planned) {
  const phase = planned ? 'rollback preflight' : 'rollback';
  test(`a changed ${field} during ${phase} prevents restart`, async (t) => {
    const runs = watchGateway(t);
    let selections = 0;
    let rechecked = false;
    /** @type {() => void} */
    let tamper;
    await assert.rejects(
      rollbackProvinceDrill(
        () => {
          if (++selections === 3) tamper();
        },
        planned ? 'planned-rollback' : 'exposed',
        {
          async restore(plan) {
            const receipt = {
              databases: plan.requiredRestores.map(({ database }) => database),
              dumpManifestSha256: 'a'.repeat(64),
              markerDigest: 'b'.repeat(64),
              /** @param {'insurance'|'economic'} [scope] */
              async recheck(scope) {
                if (scope === 'economic') return;
                rechecked = true;
                if (planned) tamper();
              },
            };
            tamper = () => {
              if (field === 'profileDigest' || field === 'pin' || field === 'revision')
                plan.binding[field] = 'c'.repeat(plan.binding[field].length);
              else if (field === 'requiredRestores') plan.requiredRestores.pop();
              else if (field === 'databases') receipt.databases.pop();
              else receipt[field] = 'c'.repeat(64);
            };
            return receipt;
          },
        },
      ),
      { message: `Province rollback drill failed during ${phase}.` },
    );
    assert.equal(selections, planned ? 2 : 3);
    assert.deepEqual(
      runs.map(({ step }) => step),
      ['previous', 'candidate'],
    );
    assert.equal(rechecked, planned);
  });
}
for (const field of BACKUP_FIELDS) {
  checkBackupChange(field, false);
  checkBackupChange(field, true);
}

// Simulate a source that already contains bad dates. Pin the changed policy
// before compression so the restored row matches its source fingerprint.
/**
 * @param {string} label
 * @param {number} tenant
 * @param {unknown} validFrom
 * @param {unknown} validTo
 * @returns {Promise<typeof offlineRecovery>}
 */
async function pinnedPolicyRecovery(label, tenant, validFrom, validTo) {
  const fixture = new URL('./province-offline-recovery.mjs', import.meta.url);
  fixture.searchParams.set('policy', label);
  const hooks = registerHooks({
    load(url, context, next) {
      if (url !== fixture.href) return next(url, context);
      const original = readFileSync(fixture, 'utf8');
      const marker = 'const archive = gzipSync(';
      assert.ok(original.includes(marker));
      const source = original.replace(
        marker,
        `
        if (database === ASSET) {
          const policy = records[${tenant}][0];
          delete policy.validFrom;
          delete policy.validTo;
          Object.assign(policy, ${JSON.stringify({ validFrom, validTo })});
          expected[database][${tenant}][1] = rowDigest(policy);
        }
        ${marker}`,
      );
      return { format: 'module', shortCircuit: true, source };
    },
  });
  try {
    return (await import(fixture.href)).offlineRecovery;
  } finally {
    hooks.deregister();
  }
}

const policyStart = '2026-01-01T00:00:00.000Z';
const policyEnd = '2027-01-01T00:00:00.000Z';
for (const [label, tenant, validFrom, validTo] of /** @type {const} */ ([
  ['valid', 0, '2026-11-30T23:59:59.999Z', '2026-12-01T00:00:00.000Z'],
  ['missing start', 0, undefined, policyEnd],
  ['missing end', 1, policyStart, undefined],
  ['null start', 0, null, policyEnd],
  ['impossible start', 1, '2026-02-30T00:00:00.000Z', policyEnd],
  ['invalid end', 0, policyStart, 'not-a-date'],
  ['local end', 1, policyStart, '2027-01-01T00:00:00.000'],
  ['empty period', 1, policyStart, policyStart],
  ['inverted period', 0, policyEnd, policyStart],
])) {
  test('insurance rollback with matching source and backup dates — ' + label, async (t) => {
    const root = mkdtempSync(join(import.meta.dirname, '.province-offline-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const recovery = await pinnedPolicyRecovery(label, tenant, validFrom, validTo);
    const profile = JSON.stringify({ provinceId: 'آزمایش', modules: [...PREVIOUS, 'insurance'] });
    const adapter = await recovery(root, profile, checkoutRevision());
    const runs = watchGateway(t);
    /** @type {string[]} */
    const slots = [];
    const attempt = rollbackProvinceDrill(
      (dir) => {
        slots.push(selection(dir).slot);
      },
      'planned-rollback',
      { ...adapter, insuranceProfile: true },
    );
    if (label === 'valid') {
      const report = await attempt;
      assert.equal(report.restored, 'previous');
      assert.ok(report.recovery && 'replaced' in report.recovery);
      assert.deepEqual(slots, ['previous', 'candidate', 'previous']);
      assert.deepEqual(
        runs.map(({ step }) => step),
        ['previous', 'candidate', 'previous --check', 'previous'],
      );
      assert.doesNotMatch(JSON.stringify(report), /validFrom|validTo|2026-|2027-/);
    } else {
      await assert.rejects(attempt, { message: 'Province rollback drill failed during restore.' });
      assert.deepEqual(slots, []);
      assert.deepEqual(runs, []);
    }
    const file = join(root, 'restored', 'rasta_asset', 'rows.json');
    const policy = JSON.parse(readFileSync(file, 'utf8')).records[tenant][0];
    assert.equal(policy.validFrom, validFrom);
    assert.equal(policy.validTo, validTo);
  });
}

// The public CLI profile omits inventory. Select a stocked previous build in
// this test only, and optionally vary one shipment before any pins are made.
/** @param {import('node:test').TestContext} t @param {boolean} [lateDelivery] */
async function stockedRollback(t, lateDelivery = false) {
  const root = mkdtempSync(join(import.meta.dirname, '.province-offline-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const modules = [...PREVIOUS, 'inventory'];
  const fixture = new URL('./province-rollback-drill.mjs?stocked', import.meta.url);
  const delayed = new URL('./province-offline-recovery.mjs?late-delivery', import.meta.url);
  const hooks = registerHooks({
    load(url, context, next) {
      if (url === delayed.href) {
        const source = readFileSync(delayed, 'utf8').replace(
          "deliveredAt: '2026-11-30T11:00:00.000Z'",
          "deliveredAt: buyer === 0 ? '2026-11-30T12:00:00.001Z' : '2026-11-30T11:00:00.000Z'",
        );
        return { format: 'module', shortCircuit: true, source };
      }
      if (url !== fixture.href) return next(url, context);
      const source = readFileSync(fixture, 'utf8').replace(
        "const PREVIOUS = ['parts', 'procurement', 'rfq'];",
        'const PREVIOUS = ' + JSON.stringify(modules) + ';',
      );
      return { format: 'module', shortCircuit: true, source };
    },
  });
  try {
    /** @type {typeof rollbackProvinceDrill} */
    const rollback = (await import(fixture.href)).rollbackProvinceDrill;
    /** @type {typeof offlineRecovery} */
    const recovery = lateDelivery ? (await import(delayed.href)).offlineRecovery : offlineRecovery;
    const profile = JSON.stringify({ provinceId: 'آزمایش', modules });
    const adapter = await recovery(root, profile, checkoutRevision());
    const marketplace = join(root, 'restored', 'rasta_marketplace', 'rows.json');
    const inventory = join(root, 'restored', 'rasta_inventory', 'rows.json');
    return { rollback, adapter, marketplace, inventory };
  } finally {
    hooks.deregister();
  }
}

test('guided rollback rejects a pinned delivery after receipt before any launch', async (t) => {
  const { rollback, adapter, marketplace, inventory } = await stockedRollback(t, true);
  const runs = watchGateway(t);
  let selections = 0;
  await assert.rejects(
    rollback(
      () => {
        selections++;
      },
      'planned-rollback',
      {
        ...adapter,
        unhealthyRestoredRoute: true,
        async confirmHealthRecheck() {
          return true;
        },
      },
    ),
    { message: 'Province rollback drill failed during restore.' },
  );
  const order = JSON.parse(readFileSync(marketplace, 'utf8')).records[0][0];
  const shipment = JSON.parse(readFileSync(inventory, 'utf8')).records[1][2];
  assert.equal(shipment.orderReference, order.id);
  assert.equal(shipment.consigneeOrganizationId, order.organizationId);
  assert.equal(Date.parse(shipment.deliveredAt) - Date.parse(order.receiptConfirmedAt), 1);
  assert.equal(selections, 0);
  assert.deepEqual(runs, []);
});

for (const early of [false, true]) {
  const timing = early ? 'before' : 'after';
  test('guided rollback checks buyer receipt ' + timing + ' inventory delivery', async (t) => {
    const { rollback, adapter, marketplace, inventory } = await stockedRollback(t);
    const runs = watchGateway(t);
    let selections = 0;
    let beforeProbe = '';
    const result = rollback(
      () => {
        selections++;
      },
      'planned-rollback',
      {
        ...adapter,
        unhealthyRestoredRoute: true,
        async confirmHealthRecheck(route) {
          assert.equal(route, ENABLED.at(-1));
          const purchases = JSON.parse(readFileSync(marketplace, 'utf8'));
          const order = purchases.records[0][0];
          const shipment = JSON.parse(readFileSync(inventory, 'utf8')).records[1][2];
          assert.equal(shipment.orderReference, order.id);
          assert.equal(shipment.consigneeOrganizationId, order.organizationId);
          const delivered = Date.parse(shipment.deliveredAt);
          if (early) {
            order.receiptConfirmedAt = new Date(delivered - 1).toISOString();
            writeFileSync(marketplace, JSON.stringify(purchases));
          }
          const confirmed = Date.parse(order.receiptConfirmedAt);
          assert.ok(Date.parse(shipment.dispatchedAt) <= delivered);
          assert.ok(
            Date.parse(order.fulfilledAt) <= confirmed &&
              confirmed <= Date.parse(order.completedAt),
          );
          assert.equal(confirmed < delivered, early);
          beforeProbe = JSON.stringify(purchases);
          return true;
        },
      },
    );
    const steps = ['previous', 'candidate', 'previous --check', 'previous'];
    if (early) {
      await assert.rejects(result, {
        stopped: true,
        message: 'Province rollback drill failed during health recheck.',
        action: EXPECTED_ACTION['health recheck'],
      });
    } else {
      const report = await result;
      assert.deepEqual(report.healthRecheck, { route: ENABLED.at(-1), status: 200 });
      assert.ok(report.recovery?.databases.includes('rasta_inventory'));
      steps.push('previous --check', 'previous');
    }
    assert.equal(selections, 3);
    assert.equal(readFileSync(marketplace, 'utf8'), beforeProbe);
    assert.deepEqual(
      runs.map(({ step }) => step),
      steps,
    );
  });
}

for (const field of /** @type {const} */ ([
  'markerDigest',
  'dumpManifestSha256',
  'tenant file',
  'runtime',
  'selection',
])) {
  test(`a changed ${field} while stopped prevents a second launch or restore`, async (t) => {
    const root = mkdtempSync(join(import.meta.dirname, '.province-offline-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const profile = JSON.stringify({ provinceId: 'آزمایش', modules: PREVIOUS });
    const adapter = await offlineRecovery(root, profile, checkoutRevision());
    const runs = watchGateway(t);
    let selectedRoot = '';
    let selections = 0;
    let changed = false;
    /** @type {() => Promise<void>} */
    let tamper;
    await assert.rejects(
      rollbackProvinceDrill(
        (directory) => {
          selectedRoot = directory;
          selections++;
        },
        'planned-rollback',
        {
          unhealthyRestoredRoute: true,
          async restore(plan) {
            const first = adapter.restore(plan);
            const repeated = { message: 'Offline restore already attempted.' };
            await assert.rejects(adapter.restore(plan), repeated);
            const receipt = await first;
            tamper = async () => {
              await assert.rejects(adapter.restore(plan), repeated);
              if (field === 'tenant file')
                writeFileSync(join(selectedRoot, 'tenants.json'), Buffer.alloc(32));
              else if (field === 'runtime') writeFileSync(join(selectedRoot, ENTRY), 'changed');
              else if (field === 'selection')
                writeFileSync(join(selectedRoot, 'active.json'), '{}');
              else receipt[field] = 'c'.repeat(64);
              changed = true;
            };
            return receipt;
          },
          async confirmHealthRecheck(route) {
            assert.equal(route, ENABLED.at(-1));
            await tamper();
            return true;
          },
        },
      ),
      { stopped: true, message: 'Province rollback drill failed during health recheck.' },
    );
    assert.equal(changed, true);
    assert.equal(selections, 3);
    assert.deepEqual(
      runs.map(({ step }) => step),
      ['previous', 'candidate', 'previous --check', 'previous'],
    );
  });
}

test('an unexpected candidate selection error still restores the original and fails the drill', async () => {
  /** @type {string[]} */
  const switches = [];
  await assert.rejects(
    rollbackProvinceDrill((root) => {
      const { slot } = selection(root);
      switches.push(slot);
      if (slot === 'candidate') writeFileSync(join(root, 'active.json'), '{}');
    }),
    { message: 'Province rollback drill failed during candidate startup.' },
  );
  assert.deepEqual(switches, ['previous', 'candidate', 'previous']);
});

for (const file of [
  ENTRY,
  'previous/runtime/api-gateway/dist/revision.txt',
  'previous/runtime/api-gateway/selection.json',
  'tenants.json',
]) {
  test(`rejects corruption of ${file} during upgrade without disclosing contents`, async () => {
    let directory = '';
    /** @type {string[]} */
    const switches = [];
    await assert.rejects(
      rollbackProvinceDrill((root) => {
        directory = root;
        const { slot } = selection(root);
        switches.push(slot);
        if (slot === 'candidate') writeFileSync(join(root, file), 'synthetic-private-marker');
      }),
      { message: 'Province rollback drill failed during rollback.' },
    );
    // A corrupted bundle must never be selected. Data damage must survive detection,
    // even when the previous bundle is intact and can be selected again.
    assert.deepEqual(
      switches,
      file === 'tenants.json' ? ['previous', 'candidate', 'previous'] : ['previous', 'candidate'],
    );
    assert.equal(existsSync(directory), false);
  });
}
