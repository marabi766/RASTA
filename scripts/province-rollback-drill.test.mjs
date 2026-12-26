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
]);
for (const field of BACKUP_FIELDS) {
  test(`a changed ${field} on reselection prevents restart`, async (t) => {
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
        'exposed',
        {
          async restore(plan) {
            const receipt = {
              databases: plan.requiredRestores.map(({ database }) => database),
              dumpManifestSha256: 'a'.repeat(64),
              markerDigest: 'b'.repeat(64),
              async recheck() {
                rechecked = true;
              },
            };
            tamper = () => {
              if (field === 'profileDigest') plan.binding.profileDigest = 'c'.repeat(64);
              else if (field === 'databases') receipt.databases.pop();
              else receipt[field] = 'c'.repeat(64);
            };
            return receipt;
          },
        },
      ),
      { message: 'Province rollback drill failed during rollback.' },
    );
    assert.equal(selections, 3);
    assert.deepEqual(
      runs.map(({ step }) => step),
      ['previous', 'candidate'],
    );
    assert.equal(rechecked, false);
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
