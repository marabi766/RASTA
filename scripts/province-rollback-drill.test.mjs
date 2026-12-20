// @ts-check
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { rollbackProvinceDrill } from './province-rollback-drill.mjs';

const PREVIOUS = ['parts', 'procurement', 'rfq'];
const ENTRY = 'previous/runtime/api-gateway/dist/main.js';

/** @param {string} root @returns {{slot: string, profile: string, pin: string}} */
function selection(root) {
  return JSON.parse(readFileSync(join(root, 'active.json'), 'utf8'));
}

test('503 restores the exact retained startup selection, routes and persistent tenant fixture', async () => {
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
  });
  assert.equal(existsSync(directory), false);
  assert.deepEqual(
    states.map(({ active }) => active.slot),
    ['previous', 'candidate', 'previous'],
  );
  const [before, upgrade, restored] = states;
  assert.deepEqual(JSON.parse(before.active.profile).modules, PREVIOUS);
  assert.deepEqual(JSON.parse(upgrade.active.profile).modules, [...PREVIOUS, 'rewards']);
  assert.match(before.active.pin, /^[a-f0-9]{64}$/);
  assert.notEqual(before.active.pin, upgrade.active.pin);
  assert.equal(upgrade.entry, before.entry);
  assert.deepEqual(upgrade.data, before.data);
  assert.deepEqual(restored, before);
  assert.deepEqual(report, {
    candidateStatus: 503,
    restored: 'previous',
    enabled: [
      '/v1/orders',
      '/v1/demand-requests',
      '/v1/aggregations',
      '/v1/rfqs',
      '/v1/rfqs/R1/quotations/mine',
    ],
    disabled: ['/v1/rewards/me', '/v1/warehouses', '/v1/insurance-policies'],
  });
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

for (const file of [ENTRY, 'previous/runtime/api-gateway/selection.json', 'tenants.json']) {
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
