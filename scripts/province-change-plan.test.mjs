import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkProvinceChange } from './province-change-plan.mjs';
import { profileDigest } from './province-start.mjs';
import { provinceBundlePlan } from './province-bundle-plan.mjs';

const script = fileURLToPath(new URL('./province-change-plan.mjs', import.meta.url));
const base = { provinceId: 'private-province', modules: ['parts', 'inventory'] };
const config = { RASTA_PROVINCE_PROFILE: JSON.stringify(base) };
const example = {
  format: 'province-change-v1',
  source: profileDigest(base),
  modules: ['insurance', 'procurement', 'rfq'],
};
const file = JSON.stringify(example);
test('a plan from the platform is accepted only in its original province and selection', async () => {
  const value = await checkProvinceChange(file, config);
  assert.ok(!('error' in value));
  assert.deepEqual(value.enable, ['insurance', 'procurement', 'rfq']);
  assert.deepEqual(value.disable, ['inventory', 'parts']);
  assert.deepEqual(value.start, ['procurement']);
  assert.deepEqual(value.retireCandidates, ['inventory', 'marketplace']);
  assert.deepEqual(
    value.target,
    await provinceBundlePlan({
      RASTA_PROVINCE_PROFILE: JSON.stringify({ ...base, modules: example.modules }),
    }),
  );
  for (const profile of [
    { ...base, provinceId: 'elsewhere' },
    { ...base, modules: ['parts'] },
  ]) {
    const check = await checkProvinceChange(file, {
      RASTA_PROVINCE_PROFILE: JSON.stringify(profile),
    });
    assert.equal(check.error, 'The proposal does not match this deployment selection.');
  }
  const same = await checkProvinceChange(file, {
    RASTA_PROVINCE_PROFILE: JSON.stringify({ ...base, modules: ['inventory', 'parts'] }),
  });
  assert.deepEqual(same, value);
});
test('invalid, unchanged, ambiguous or oversized proposals and unmet prerequisites fail closed', async () => {
  for (const raw of [
    '',
    'null',
    '{',
    ' '.repeat(4096) + file,
    file.replace('{', '{"source":"other",'),
    JSON.stringify({ ...example, unexpected: 'not part of the selection' }),
    JSON.stringify({ ...example, format: 'other' }),
    JSON.stringify({ ...example, source: 'FAKE' }),
    ...[
      [],
      ['parts', 'parts'],
      ['unknown'],
      [0],
      ['rfq'],
      ['return-shipments'],
      ['inventory', 'parts'],
      ['parts', 'inventory', 'return-shipments'],
    ].map((modules) => JSON.stringify({ ...example, modules })),
  ]) {
    assert.ok('error' in (await checkProvinceChange(raw, config)));
  }
  assert.ok('error' in (await checkProvinceChange(file, {})));
});
test('the CLI works offline without write permission and never returns deployment IDs or secrets', () => {
  for (const [input, status] of [
    [file, 0],
    ['untrusted-note', 1],
    ['x'.repeat(10000), 1],
  ]) {
    const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=.', script], {
      input: String(input),
      encoding: 'utf8',
      timeout: 15000,
      env: {
        ...config,
        DATABASE_URL_ASSET: 'synthetic-secret',
        DATABASE_URL_ECONOMIC_MIGRATOR: 'synthetic-secret',
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, status);
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /private-province|synthetic-secret|untrusted-note/,
    );
    if (status === 0) {
      assert.equal(JSON.parse(result.stdout).kind, 'change-preview');
      assert.equal(result.stderr, '');
    } else assert.equal(result.stdout, '');
  }
});
