import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { databaseServiceStems } from './database-services.mjs';
import { provinceBundlePlan } from './province-bundle-plan.mjs';

const script = fileURLToPath(new URL('./province-bundle-plan.mjs', import.meta.url));
const shared = ['asset', 'audit', 'document', 'identity', 'notification', 'organization'];
const provinceId = 'آزمایش';

/** @param {...string} modules */
function profile(...modules) {
  return JSON.stringify({ provinceId, modules });
}

/**
 * @param {string | undefined} raw
 * @param {string[]} args
 */
function run(raw, args = []) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      RASTA_PROVINCE_PROFILE: raw,
      DATABASE_URL_SUPPLIER: 'synthetic-runtime-value',
      DATABASE_URL_SUPPLIER_MIGRATOR: 'synthetic-migrator-value',
      POSTGRES_PASSWORD_SUPPLIER_MIGRATOR: 'synthetic-password-value',
      DATABASE_URL_CONSTRUCTION: 'synthetic-unselected-value',
    },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

for (const { modules, dependencies } of [
  { modules: ['parts'], dependencies: ['economic', 'marketplace', 'supplier'] },
  { modules: ['procurement'], dependencies: ['procurement', 'supplier'] },
  { modules: ['procurement', 'rfq'], dependencies: ['economic', 'procurement', 'supplier'] },
  {
    modules: ['parts', 'procurement', 'rfq'],
    dependencies: ['economic', 'marketplace', 'procurement', 'supplier'],
  },
  { modules: ['insurance'], dependencies: [] },
]) {
  test(`${modules.join('+')} lists only selected services and their setting names once`, () => {
    const services = [...shared, ...dependencies].sort();
    const stems = services.map((name) => name.toUpperCase());
    const result = run(profile(...modules));
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), {
      modules,
      services,
      databaseSettings: {
        runtime: stems.map((stem) => `DATABASE_URL_${stem}`),
        migrator: stems
          .flatMap((stem) => [
            `DATABASE_URL_${stem}_MIGRATOR`,
            `POSTGRES_PASSWORD_${stem}_MIGRATOR`,
          ])
          .sort(),
      },
    });
  });
}

test('module order does not change the manifest bytes', () => {
  const first = run(profile('parts', 'procurement', 'rfq'));
  const second = run(profile('rfq', 'procurement', 'parts'));
  assert.equal(first.status, 0);
  assert.equal(second.status, 0);
  assert.equal(first.stdout, second.stdout);
});

for (const [label, raw] of Object.entries({
  missing: undefined,
  malformed: '{"provinceId":"synthetic-private-input"',
  empty: profile(),
  duplicate: profile('parts', 'parts'),
  unknown: profile('synthetic-private-module'),
  incomplete: profile('rfq'),
  extra: JSON.stringify({
    provinceId,
    modules: ['parts'],
    privateField: 'synthetic-private-field',
  }),
})) {
  test(`${label} profile fails without disclosing input or returning a partial plan`, () => {
    const result = run(raw);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'Invalid or missing RASTA_PROVINCE_PROFILE.\n');
  });
}

test('unexpected arguments cannot silently select a different profile', () => {
  const result = run(profile('parts'), ['synthetic-private-argument']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'Expected RASTA_PROVINCE_PROFILE and no arguments.\n');
});

test('missing shared or module mappings and ambiguous owners refuse the entire plan', async () => {
  const source = { RASTA_PROVINCE_PROFILE: profile('parts', 'procurement', 'rfq') };
  const owners = databaseServiceStems();
  for (const inventory of [
    owners.filter((stem) => stem !== 'IDENTITY'),
    owners.filter((stem) => stem !== 'PROCUREMENT'),
    owners.filter((stem) => stem !== 'ECONOMIC'),
    [...owners, 'SUPPLIER'],
  ]) {
    assert.deepEqual(await provinceBundlePlan(source, () => inventory), {
      error: 'Missing or ambiguous province database mapping.',
    });
  }
});
