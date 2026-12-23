// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  assert.equal(value.rollbackBackup, 'unchecked');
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
    assert.ok('error' in check);
    assert.equal(check.error, 'The proposal does not match this deployment selection.');
  }
  const same = await checkProvinceChange(file, {
    RASTA_PROVINCE_PROFILE: JSON.stringify({ ...base, modules: ['inventory', 'parts'] }),
  });
  assert.deepEqual(same, value);
});

const upgrade = JSON.stringify({ ...example, modules: ['parts', 'procurement', 'rfq'] });
const retained = [
  'rasta_asset',
  'rasta_audit',
  'rasta_document',
  'rasta_economic',
  'rasta_identity',
  'rasta_marketplace',
  'rasta_notification',
  'rasta_organization',
  'rasta_supplier',
];
const retiring = 'rasta_inventory';
const required = 'rasta_procurement';
const invalidBackup = { error: 'Invalid or mismatched current province backup.' };
const planner = fileURLToPath(new URL('./province-bundle-plan.mjs', import.meta.url));

/**
 * @param {string[]} args
 * @param {string} input
 * @param {NodeJS.ProcessEnv} env
 * @param {number} [status]
 */
function offline(args, input, env, status = 0) {
  const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=.', ...args], {
    env,
    input,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status);
  assert.equal(result.stderr, status === 0 ? '' : invalidBackup.error + '\n');
  if (status !== 0) assert.equal(result.stdout, '');
  return result.stdout;
}

/** @param {import('node:test').TestContext} t */
function fixture(t) {
  const root = mkdtempSync(join(process.cwd(), '.synthetic-private-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const trusted = join(root, 'trusted');
  const directory = join(root, 'dumps');
  mkdirSync(trusted, { mode: 0o700 });
  mkdirSync(directory);
  const names = [...retained, retiring].reverse();
  for (const name of names) {
    writeFileSync(join(directory, name + '.dump'), Buffer.from('synthetic-private-' + name));
  }
  const restore = offline([planner, '--create-restore-manifest'], JSON.stringify(names), config);
  const dumps = offline(
    [planner, '--create-dump-manifest', directory],
    JSON.stringify(names),
    config,
  );
  function install(targets = restore, backup = dumps) {
    writeFileSync(join(trusted, 'restore-manifest.json'), targets, { mode: 0o600 });
    writeFileSync(join(trusted, 'dump-manifest.json'), backup, { mode: 0o600 });
  }
  install();
  return {
    env: { ...config, RASTA_PROVINCE_TRUSTED_MANIFESTS: trusted, RASTA_PROVINCE_DUMPS: directory },
    root,
    directory,
    trusted,
    restore,
    dumps,
    install,
  };
}

test('offline upgrade verifies the current bundle and separates provisioning from retirement', (t) => {
  const { env } = fixture(t);
  const output = offline([script], upgrade, env);
  const preview = JSON.parse(output);
  assert.equal(preview.rollbackBackup, 'verified');
  assert.deepEqual(preview.databases, {
    retained,
    newlyRequired: [required],
    retiring: [retiring],
  });
  assert.deepEqual(preview.enable, ['procurement', 'rfq']);
  assert.deepEqual(preview.disable, ['inventory']);
  assert.doesNotMatch(output, /private-province|synthetic-private|[0-9a-f]{64}/);
});

test('both trusted manifests must match the current province and selection even with identical owners', async (t) => {
  const { env, install, restore, dumps } = fixture(t);
  for (const profile of [
    { ...base, provinceId: 'foreign-province' },
    { ...base, modules: [...base.modules, 'insurance'] },
    { ...base, modules: JSON.parse(upgrade).modules },
  ]) {
    const digest = profileDigest(profile);
    const wrongRestore = restore.replace(example.source, digest);
    const wrongDumps = dumps.replace(example.source, digest);
    for (const pair of [
      [wrongRestore, dumps],
      [restore, wrongDumps],
      [wrongRestore, wrongDumps],
    ]) {
      install(...pair);
      assert.deepEqual(await checkProvinceChange(upgrade, env), invalidBackup);
    }
  }
  offline([script], upgrade, env, 1);
});

test('omitted, substituted, duplicated or ambiguous manifest entries cannot establish coverage', async (t) => {
  const { env, install, restore, dumps, trusted, directory } = fixture(t);
  for (const partial of [
    { ...config, RASTA_PROVINCE_TRUSTED_MANIFESTS: trusted },
    { ...config, RASTA_PROVINCE_DUMPS: directory },
    { ...env, RASTA_PROVINCE_TRUSTED_MANIFESTS: directory },
  ])
    assert.deepEqual(await checkProvinceChange(upgrade, partial), invalidBackup);
  const incomplete = JSON.parse(dumps);
  incomplete.dumps = incomplete.dumps.filter(
    (/** @type {{database:string}} */ entry) => entry.database !== retiring,
  );
  for (const pair of [
    [JSON.stringify({ profileDigest: example.source, targets: retained }), dumps],
    [restore, JSON.stringify(incomplete)],
    [restore.replace(retiring, required), dumps],
    [restore, dumps.replace(retiring, required)],
    [restore.replace(retiring, retained[0]), dumps],
    [restore, dumps.replace(retiring, retained[0])],
    [restore.replace('{', '{"targets":[], '), dumps],
    [restore, dumps.replace('"bytes"', '"bytes":0,"bytes"')],
    [restore, ' '.repeat(65536) + dumps],
    [restore, '{'],
  ]) {
    install(...pair);
    assert.deepEqual(await checkProvinceChange(upgrade, env), invalidBackup);
  }
});

test('retiring dump must remain present, unlinked and byte-identical to the trusted copy', async (t) => {
  const { env, directory, root } = fixture(t);
  const dump = join(directory, retiring + '.dump');
  const original = join(root, 'original');
  renameSync(dump, original);
  assert.deepEqual(await checkProvinceChange(upgrade, env), invalidBackup);
  writeFileSync(dump, 'synthetic-private-' + retiring.toUpperCase());
  offline([script], upgrade, env, 1);
  renameSync(dump, join(root, 'altered'));
  symlinkSync(original, dump);
  assert.deepEqual(await checkProvinceChange(upgrade, env), invalidBackup);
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
