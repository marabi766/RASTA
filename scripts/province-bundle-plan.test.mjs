import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { databaseServiceStems } from './database-services.mjs';
import { provinceBundlePlan } from './province-bundle-plan.mjs';
import { profileDigest } from './province-start.mjs';

const script = fileURLToPath(new URL('./province-bundle-plan.mjs', import.meta.url));
const shared = ['asset', 'audit', 'document', 'identity', 'notification', 'organization'];
const provinceId = 'آزمایش';
const preflight = '--check-restore-targets';
const createManifest = '--create-restore-manifest';
const checkManifest = '--check-restore-manifest';
const createDumps = '--create-dump-manifest';
const checkDumps = '--check-dump-manifest';

/** @param {...string} modules */
function profile(...modules) {
  return JSON.stringify({ provinceId, modules });
}

/**
 * @param {string | undefined} raw
 * @param {string[]} args
 * @param {string} input
 */
function run(raw, args = [], input = '') {
  // No planning mode should need a writable filesystem or a child process.
  const result = spawnSync(
    process.execPath,
    ['--permission', '--allow-fs-read=.', script, ...args],
    {
      input,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        RASTA_PROVINCE_PROFILE: raw,
        DATABASE_URL_SUPPLIER: 'synthetic-runtime-value',
        DATABASE_URL_SUPPLIER_MIGRATOR: 'synthetic-migrator-value',
        POSTGRES_PASSWORD_SUPPLIER_MIGRATOR: 'synthetic-password-value',
        DATABASE_URL_CONSTRUCTION: 'synthetic-unselected-value',
      },
    },
  );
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
  const services = [...shared, ...dependencies].sort();
  test(`${modules.join('+')} lists only selected services and their setting names once`, () => {
    const stems = services.map((name) => name.toUpperCase());
    const result = run(profile(...modules));
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), {
      modules,
      services,
      ...(modules.includes('insurance') ? { notificationAssetSetting: 'ASSET_SERVICE_URL' } : {}),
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

  test(`${modules.join('+')} matches unordered restore targets to selected owners only`, () => {
    const restoreTargets = services.map((service) => ({ service, database: `rasta_${service}` }));
    const input = JSON.stringify(restoreTargets.map(({ database }) => database).reverse());
    const result = run(profile(...modules), [preflight], input);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), { restoreTargets });
  });
}

for (const mode of [preflight, createManifest]) {
  test(`${mode} rejects incomplete, duplicate, foreign or malformed targets without disclosure`, () => {
    const targets = [...shared, 'procurement', 'supplier'].map((name) => `rasta_${name}`);
    const missingSupplier = targets.slice(0, -1);
    for (const input of [
      JSON.stringify(missingSupplier),
      JSON.stringify([...missingSupplier, 'rasta_procurement']),
      JSON.stringify([...targets, 'rasta_supplier']),
      JSON.stringify([...missingSupplier, 'rasta_economic']),
      JSON.stringify([...targets, 'rasta_marketplace']),
      JSON.stringify([...targets, 'temporal']),
      JSON.stringify([
        ...missingSupplier,
        { database: 'rasta_supplier', url: 'synthetic-private' },
      ]),
      JSON.stringify([...missingSupplier, 'synthetic-private-url']),
      '["synthetic-private-input"',
      ' '.repeat(64 * 1024) + JSON.stringify(targets),
      '',
    ]) {
      const result = run(profile('procurement'), [mode], input);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, 'Invalid or mismatched restore targets.\n');
    }
  });

  test(`${mode} requires a validated profile even with an explicit target list`, () => {
    const result = run(profile('rfq'), [mode], '["rasta_procurement"]');
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'Invalid or missing RASTA_PROVINCE_PROFILE.\n');
  });
}

const modules = ['parts', 'procurement', 'rfq'];
const services = [...shared, 'economic', 'marketplace', 'procurement', 'supplier'].sort();
const targets = services.map((name) => 'rasta_' + name);
const digest = profileDigest({ provinceId, modules });
const manifest = { profileDigest: digest, targets };

test('creation produces a deterministic manifest that round-trips only for its source profile', () => {
  const source = profile(...modules);
  const created = run(source, [createManifest], JSON.stringify(targets));
  const reordered = run(
    profile(...modules.toReversed()),
    [createManifest],
    JSON.stringify(targets.toReversed(), null, 2),
  );
  for (const result of [created, reordered]) {
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, JSON.stringify(manifest, null, 2) + '\n');
  }

  const checked = run(source, [checkManifest], created.stdout);
  assert.equal(checked.status, 0);
  assert.equal(checked.stderr, '');
  assert.deepEqual(JSON.parse(checked.stdout), {
    restoreTargets: services.map((service) => ({ service, database: 'rasta_' + service })),
  });

  const other = JSON.stringify({ provinceId: 'آزمایش-دوم', modules });
  const rejected = run(other, [checkManifest], created.stdout);
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, '');
  assert.equal(rejected.stderr, 'Invalid or mismatched restore manifest.\n');
});

/** @param {string} input */
function assertManifestRejected(input) {
  const result = run(profile(...modules), [checkManifest], input);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'Invalid or mismatched restore manifest.\n');
}

test('manifest accepts reordered modules and targets and emits only planned restore targets', () => {
  const input = JSON.stringify({ targets: targets.toReversed(), profileDigest: digest }, null, 2);
  const result = run(profile(...modules.toReversed()), [checkManifest], input);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    restoreTargets: services.map((service) => ({ service, database: 'rasta_' + service })),
  });
});

test('manifest rejects a different province or module selection with identical services', () => {
  // Parts and procurement already cover both services required by RFQ.
  for (const source of [
    { provinceId: 'آزمایش-دوم', modules },
    { provinceId, modules: ['parts', 'procurement'] },
  ]) {
    const plan = run(JSON.stringify(source));
    assert.equal(plan.status, 0);
    assert.deepEqual(JSON.parse(plan.stdout).services, services);
    assertManifestRejected(JSON.stringify({ profileDigest: profileDigest(source), targets }));
  }
});

test('matching digest still requires exact coverage, with no duplicate or foreign targets', () => {
  const missing = targets.slice(1);
  for (const list of [
    missing,
    [...missing, missing[0]],
    [...missing, 'rasta_inventory'],
    [...targets, 'temporal'],
    [...missing, { database: targets[0], url: 'synthetic-private-url' }],
    [...missing, 'synthetic-private-url'],
    null,
    targets.join(','),
  ]) {
    assertManifestRejected(JSON.stringify({ ...manifest, targets: list }));
  }
});

test('malformed or ambiguous manifests fail closed without echoing input', () => {
  const valid = JSON.stringify(manifest);
  for (const input of [
    '',
    'null',
    '{"synthetic-private-input"',
    JSON.stringify(targets),
    JSON.stringify({ targets }),
    JSON.stringify({ profileDigest: digest }),
    JSON.stringify({ ...manifest, profileDigest: 'synthetic-private-digest' }),
    JSON.stringify({ ...manifest, profileDigest: [digest] }),
    JSON.stringify({ ...manifest, extra: 'synthetic-private-field' }),
    '{"profileDigest":"synthetic-private-digest",' + valid.slice(1),
    '{"t\\u0061rgets":[],' + valid.slice(1),
    ' '.repeat(64 * 1024) + valid,
  ]) {
    assertManifestRejected(input);
  }
});

test('manifest mode cannot bypass profile validation or replace the names-only list', () => {
  const input = JSON.stringify(manifest);
  const invalid = run(profile('rfq'), [checkManifest], input);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.equal(invalid.stderr, 'Invalid or missing RASTA_PROVINCE_PROFILE.\n');
  const namesOnly = run(profile(...modules), [preflight], input);
  assert.equal(namesOnly.status, 1);
  assert.equal(namesOnly.stdout, '');
  assert.equal(namesOnly.stderr, 'Invalid or mismatched restore targets.\n');
});

// Equal lengths force swaps and byte edits to be detected by the digest.
const contents = targets.map((_, index) => Buffer.alloc(128 * 1024 + 1, index));
const dumpManifest = {
  profileDigest: digest,
  dumps: targets.map((database, index) => ({
    database,
    bytes: contents[index].length,
    sha256: createHash('sha256').update(contents[index]).digest('hex'),
  })),
};
const trusted = JSON.stringify(dumpManifest);
const targetList = JSON.stringify(targets);

/** @param {import('node:test').TestContext} t */
function dumpFixture(t) {
  const root = mkdtempSync(join(process.cwd(), '.synthetic-private-dumps-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'source');
  mkdirSync(dir);
  const files = targets.map((database) => join(dir, database + '.dump'));
  files.forEach((file, index) => writeFileSync(file, contents[index]));
  return { root, dir, files };
}

/**
 * @param {string} dir
 * @param {string} mode
 * @param {string} input
 */
function rejectDumps(dir, mode, input, raw = profile(...modules)) {
  const result = run(raw, [mode, dir], input);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'Invalid or mismatched restore dumps or manifest.\n');
}

test('a separately retained manifest verifies relocated binary dumps in plan order', (t) => {
  const { root, dir } = dumpFixture(t);
  const created = run(
    profile(...modules),
    [createDumps, dir],
    JSON.stringify(targets.toReversed()),
  );
  assert.equal(created.status, 0);
  assert.equal(created.stderr, '');
  assert.equal(created.stdout, JSON.stringify(dumpManifest, null, 2) + '\n');
  const copy = join(root, 'relocated');
  cpSync(dir, copy, { recursive: true });
  renameSync(dir, join(root, 'offline'));
  const checked = run(profile(...modules.toReversed()), [checkDumps, copy], created.stdout);
  assert.equal(checked.status, 0);
  assert.equal(checked.stderr, '');
  assert.deepEqual(JSON.parse(checked.stdout), {
    restoreTargets: services.map((service) => ({ service, database: 'rasta_' + service })),
  });
  rejectDumps(copy, checkDumps, trusted, JSON.stringify({ provinceId: 'آزمایش-دوم', modules }));
  rejectDumps(copy, checkDumps, trusted, profile('parts', 'procurement'));
});

test('swapped, modified and truncated dumps fail even with unchanged names', (t) => {
  const { dir, files } = dumpFixture(t);
  writeFileSync(files[0], contents[1]);
  writeFileSync(files[1], contents[0]);
  rejectDumps(dir, checkDumps, trusted);
  writeFileSync(files[0], contents[0]);
  const modified = Buffer.from(contents[1]);
  modified[modified.length - 1] ^= 1;
  writeFileSync(files[1], modified);
  rejectDumps(dir, checkDumps, trusted);
  writeFileSync(files[1], modified.subarray(0, -1));
  rejectDumps(dir, checkDumps, trusted);
});

test('both modes require exactly the selected nonempty regular files without links', (t) => {
  const { root, dir, files } = dumpFixture(t);
  function rejectBoth(path = dir) {
    rejectDumps(path, createDumps, targetList);
    rejectDumps(path, checkDumps, trusted);
  }
  const alias = join(root, 'alias');
  symlinkSync(dir, alias);
  rejectBoth(alias);
  rejectBoth(alias + '/../source');
  const original = join(root, 'original');
  renameSync(files[0], original);
  rejectBoth();
  symlinkSync(original, files[0]);
  rejectBoth();
  rmSync(files[0]);
  linkSync(original, files[0]);
  rejectBoth();
  rmSync(files[0]);
  mkdirSync(files[0]);
  rejectBoth();
  rmSync(files[0], { recursive: true });
  writeFileSync(files[0], '');
  rejectBoth();
  writeFileSync(files[0], contents[0]);
  writeFileSync(join(dir, 'rasta_unselected.dump'), 'synthetic-private');
  rejectBoth();
});

test('dump inputs reject ambiguous fields, downgrade and incomplete or foreign selections', (t) => {
  const { dir } = dumpFixture(t);
  const [first, ...others] = dumpManifest.dumps;
  for (const names of [
    targets.slice(1),
    [targets[1], ...targets.slice(1)],
    ['../synthetic-private', ...targets.slice(1)],
  ]) {
    rejectDumps(dir, createDumps, JSON.stringify(names));
  }
  for (const change of [
    { database: others[0].database },
    { database: '../synthetic-private' },
    { bytes: first.bytes + 1 },
    { bytes: String(first.bytes) },
    { sha256: 'f'.repeat(64) },
    { sha256: [first.sha256] },
    { path: 'synthetic-private' },
  ]) {
    rejectDumps(
      dir,
      checkDumps,
      JSON.stringify({ profileDigest: digest, dumps: [{ ...first, ...change }, ...others] }),
    );
  }
  for (const input of [
    targetList,
    JSON.stringify(manifest),
    JSON.stringify({ profileDigest: digest, dumps: others }),
    trusted.replace('"bytes":', '"b\\u0079tes":1,"bytes":'),
    '{"dumps":[],' + trusted.slice(1),
    ' '.repeat(64 * 1024) + trusted,
  ])
    rejectDumps(dir, checkDumps, input);
  assertManifestRejected(trusted);
});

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
  for (const args of [
    ['synthetic-private-argument'],
    [preflight, 'synthetic-private-argument'],
    [checkManifest, preflight],
    [createManifest, checkManifest],
    [createDumps],
    [checkDumps, preflight],
    [checkDumps, 'dir', 'extra'],
  ]) {
    const result = run(profile('parts'), args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(
      result.stderr,
      'Expected RASTA_PROVINCE_PROFILE and no arguments or one of --check-restore-targets, --create-restore-manifest, --check-restore-manifest, --create-dump-manifest DIR, --check-dump-manifest DIR.\n',
    );
  }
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
