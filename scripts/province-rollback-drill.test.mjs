// @ts-check
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

for (const scenario of /** @type {const} */ (['good', 'misrouted', 'exposed', '503'])) {
  test(`${scenario} candidate selects the expected profile and routes without changing tenant bytes`, async () => {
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
    if (!accepted) assert.deepEqual(restored, before);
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

test('misrouted rollback rejects even a whitespace-only tenant change after reselection', async () => {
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
});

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
