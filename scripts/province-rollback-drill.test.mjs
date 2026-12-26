// @ts-check
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { rollbackProvinceDrill } from './province-rollback-drill.mjs';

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
const DISABLED = ['/v1/warehouses', '/v1/insurance-policies'];
const OFFLINE = '--offline-recovery';
const ROLLBACK = '--offline-rollback';
const CLI = join(import.meta.dirname, 'province-rollback-drill.mjs');
const CLI_TIMEOUT_MS = 60_000;

/** @param {string[]} args @param {string[]} [preload] */
function runCLI(args, preload = []) {
  const result = childProcess.spawnSync(process.execPath, [...preload, CLI, ...args], {
    env: {},
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    timeout: CLI_TIMEOUT_MS,
  });
  assert.ifError(result.error);
  return result;
}

/** @param {string} flag @returns {void} */
function checkOfflineReport(flag) {
  const planned = flag === ROLLBACK;
  const { status, stdout, stderr } = runCLI([flag]);
  assert.equal(stderr, '');
  assert.equal(status, 0);
  const result = JSON.parse(stdout);
  assert.equal(result.mode, planned ? 'offline-rollback' : 'offline-recovery');
  assert.equal(result.scenario, planned ? 'good' : 'misrouted');
  assert.equal(result.candidateStatus, 200);
  if (planned) assert.equal(Object.hasOwn(result, 'failedRoute'), false);
  else assert.equal(result.failedRoute, REWARDS);
  assert.equal(result.restored, 'previous');
  assert.equal(result.recheckedTenants, 2);
  assert.deepEqual(result.enabled, ENABLED);
  assert.deepEqual(result.disabled, [REWARDS, ...DISABLED]);
  const { recovery, restartRecommendation } = result;
  assert.equal(Object.hasOwn(recovery, planned ? 'rejected' : 'replaced'), false);
  const candidate = planned ? recovery.replaced : recovery.rejected;
  const revision = childProcess
    .execFileSync('git', ['--no-replace-objects', 'rev-parse', 'HEAD'], {
      cwd: import.meta.dirname,
      env: {},
      encoding: 'utf8',
    })
    .trim();
  assert.equal(recovery.revision, revision);
  assert.equal(candidate.revision, revision);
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
}

test('offline CLI binds the restored backup to the previous profile and rechecks both tenants', () => {
  checkOfflineReport(OFFLINE);
});

test('explicit offline rollback replaces a healthy candidate without reporting a fault', () => {
  checkOfflineReport(ROLLBACK);
});

test('CLI forbids paths, unknown switches and extra arguments without echo or fallback', () => {
  for (const args of [
    ['--unknown'],
    [OFFLINE, 'private.dump'],
    [OFFLINE, OFFLINE],
    [ROLLBACK, 'private.dump'],
    [ROLLBACK, ROLLBACK],
    [OFFLINE, ROLLBACK],
  ]) {
    const { status, stdout, stderr } = runCLI(args);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.equal(stderr, 'Invalid province rollback drill arguments.\n');
  }
});

// Intercept only the CLI process. Track real gateway starts on a separate pipe
// so every failure must leave stdout empty and stderr free of fixture values.
for (const [flag, fault, phase] of [
  [OFFLINE, 'archive', 'restore'],
  [OFFLINE, 'restore', 'restore'],
  [OFFLINE, 'quotation', 'recovery verification'],
  [OFFLINE, 'tenant', 'recovery verification'],
  [OFFLINE, 'retained backup', 'recovery verification'],
  [ROLLBACK, 'misrouted', 'candidate startup'],
  [ROLLBACK, '503', 'candidate startup'],
  [ROLLBACK, 'retained backup', 'rollback preflight'],
  [ROLLBACK, 'order', 'rollback preflight'],
  [ROLLBACK, 'group', 'rollback preflight'],
  [ROLLBACK, 'quotation', 'rollback preflight'],
  [ROLLBACK, 'journal', 'rollback preflight'],
  [ROLLBACK, 'tenant', 'rollback preflight'],
  [ROLLBACK, 'unhealthy quotation', 'rollback'],
  [ROLLBACK, 'quotation', 'recovery verification'],
]) {
  test(`${flag} withholds evidence on ${fault} damage during ${phase}`, () => {
    const observer = `
      import fs from 'node:fs';
      import child from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { basename, dirname } from 'node:path';
      const fault = ${JSON.stringify(fault)};
      const owner = { order: 'marketplace', journal: 'economic' }[fault] ?? 'procurement';
      const trace = (value) => fs.writeSync(3, value + '\\n');
      const { writeFileSync, renameSync } = fs;
      fs.renameSync = (from, to) => {
        renameSync(from, to);
        if (basename(to) === 'active.json') trace('select ' + JSON.parse(fs.readFileSync(to)).slot);
      };
      let restored, archive;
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
        }
        return writeFileSync(file, data, options);
      };
      const { spawnSync } = child;
      let checked = false;
      child.spawnSync = (command, args, options) => {
        if (args[0] !== 'start.mjs') return spawnSync(command, args, options);
        const slot = basename(dirname(dirname(options.cwd)));
        if (slot === 'candidate' && ['misrouted', '503'].includes(fault)) options.env.DRILL_CANDIDATE = fault;
        if (checked && fault === 'unhealthy quotation') options.env.DRILL_RESTORED_ROUTE = '503';
        const result = spawnSync(command, args, options);
        trace(slot + (args[1] || ''));
        const damage = ${phase === 'rollback preflight'} ? slot === 'candidate' : checked;
        if (damage && restored && fault !== 'unhealthy quotation') {
          if (fault === 'retained backup') {
            const bytes = fs.readFileSync(archive);
            bytes[0] ^= 1;
            writeFileSync(archive, bytes);
          } else {
            const data = JSON.parse(fs.readFileSync(restored, 'utf8'));
            if (fault === 'order') data.records[1][1].orderId = data.records[0][0].id;
            if (fault === 'group') data.records[1][1].requestId = data.records[0][0].id;
            if (fault === 'quotation') data.records[1][3].amountMinor = data.records[0][3].amountMinor;
            if (fault === 'journal') data.records[1][3].debitMinor = data.records[0][3].debitMinor;
            if (fault === 'tenant') data.rows[1][1] = data.rows[0][1];
            writeFileSync(restored, JSON.stringify(data));
          }
          trace('altered');
        }
        checked = args[1] === '--check';
        return result;
      };
      syncBuiltinESMExports();
    `;
    const { status, stdout, stderr, output } = runCLI(
      [flag],
      ['--import', 'data:text/javascript,' + encodeURIComponent(observer)],
    );
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.equal(stderr, `Province rollback drill failed during ${phase}.\n`);
    assert.ok(output[3]);
    const [root, ...steps] = output[3].trim().split('\n');
    assert.match(basename(root), /^\.province-offline-/);
    assert.equal(existsSync(root), false);
    const expected = fault === 'archive' ? [] : ['restore'];
    if (phase !== 'restore')
      expected.push('select previous', 'previous', 'select candidate', 'candidate');
    if (phase === 'rollback' || phase === 'recovery verification')
      expected.push('select previous', 'previous--check', 'previous');
    if (phase === 'rollback preflight' || phase === 'recovery verification')
      expected.push('altered');
    assert.deepEqual(steps, expected);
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
          async recheck() {
            checks.push(selection(directory).slot + '/' + runs.length);
          },
        };
      },
    },
  );
  assert.equal(existsSync(directory), false);
  assert.deepEqual(checks, ['candidate/2', 'previous/4']);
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
              async recheck() {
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
