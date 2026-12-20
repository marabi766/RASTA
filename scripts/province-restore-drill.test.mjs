// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createProcessRunner, DATABASES_SQL } from './backup-restore-drill-lib.mjs';
import { restoreProvinceDrill } from './province-restore-drill.mjs';

const planner = fileURLToPath(new URL('./province-bundle-plan.mjs', import.meta.url));
const project = 'restore-drill-0123456789abcdef';
const modules = ['parts', 'procurement', 'rfq'];
const profile = JSON.stringify({ provinceId: 'آزمایش', modules });
const databases = [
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
].map((name) => 'rasta_' + name);
const first = databases[0];
const last = databases[databases.length - 1];

/** @param {string[]} args @returns {string} */
function manifest(...args) {
  return execFileSync(process.execPath, [planner, ...args], {
    env: { RASTA_PROVINCE_PROFILE: profile },
    input: JSON.stringify([...databases].reverse()),
    encoding: 'utf8',
    timeout: 15_000,
  });
}

/** @param {import('node:test').TestContext} t @param {boolean} [swap] */
function fixture(t, swap = false) {
  const root = mkdtempSync(join(process.cwd(), '.province-drill-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'archives');
  mkdirSync(directory);
  for (const db of databases) {
    const rows = [
      ['ORG-DRILL-A', db + '/ORG-DRILL-A'],
      ['ORG-DRILL-B', db + '/ORG-DRILL-B'],
    ];
    if (swap && db === first) [rows[0][1], rows[1][1]] = [rows[1][1], rows[0][1]];
    writeFileSync(join(directory, db + '.dump'), gzipSync(JSON.stringify(rows)));
  }
  const bundle = {
    profile,
    directory,
    restoreManifest: manifest('--create-restore-manifest'),
    dumpManifest: manifest('--create-dump-manifest', directory),
  };

  // Only an offline gzip fixture transport runs. The real drill runner pipes
  // binary stdin to a local Node child, then readback inspects its output file.
  const runner = createProcessRunner({ report: {}, persist: () => {}, cwd: root, env: {} });
  const state = {
    inventory: [...databases].reverse(),
    calls: 0,
    /** @type {string[]} */
    restores: [],
    replaceAfterCheck: false,
    failRestore: false,
  };
  /** @type {Parameters<typeof restoreProvinceDrill>[1]['run']} */
  const run = async (command, args, { database, input, privateOutput }) => {
    state.calls++;
    assert.equal(command, 'docker');
    assert.deepEqual(args.slice(0, 3), ['exec', '-i', project + '-restored']);
    assert.equal(privateOutput, true);
    assert.deepEqual(args.slice(-4), ['-U', 'rasta', '-d', database]);
    if (args[3] === 'pg_restore') {
      state.restores.push(database);
      assert.ok(databases.includes(database));
      assert.ok(Buffer.isBuffer(input));
      assert.ok(args.includes('--single-transaction') && args.includes('--exit-on-error'));
      assert.ok(!args.includes('--create') && !args.includes('--clean'));
      if (state.failRestore) throw new Error('private child diagnostic');
      return runner.run(
        process.execPath,
        [
          '-e',
          `
        const fs = require('node:fs');
        const rows = require('node:zlib').gunzipSync(fs.readFileSync(0));
        fs.writeFileSync(process.argv[1], rows, { flag: 'wx' });
      `,
          database,
        ],
        { input, database, privateOutput },
      );
    }
    assert.equal(args[3], 'psql');
    assert.ok(typeof input === 'string');
    if (input === DATABASES_SQL) {
      assert.equal(database, 'postgres');
      if (state.replaceAfterCheck) writeFileSync(join(directory, last + '.dump'), 'changed');
      return JSON.stringify(state.inventory);
    }
    assert.ok(databases.includes(database));
    const file = join(root, database);
    if (input.includes('pg_catalog.pg_class')) return JSON.stringify([database, !existsSync(file)]);
    assert.match(
      input,
      /FROM public\.province_restore_marker\s+WHERE organization_id IN \('ORG-DRILL-A', 'ORG-DRILL-B'\)/,
    );
    return JSON.stringify([database, JSON.parse(readFileSync(file, 'utf8'))]);
  };
  return { bundle, drill: { project, run }, state, root };
}

test('round-trips both tenants for the selected owners using pinned binary stdin', async (t) => {
  const { bundle, drill, state } = fixture(t);
  state.replaceAfterCheck = true;
  assert.deepEqual(await restoreProvinceDrill(bundle, drill), { databases });
  assert.deepEqual(state.restores, databases);
});

test('same-length corruption of the final archive prevents all destination commands', async (t) => {
  const { bundle, drill, state } = fixture(t);
  const path = join(bundle.directory, last + '.dump');
  const bytes = readFileSync(path);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(path, bytes);
  await assert.rejects(restoreProvinceDrill(bundle, drill), /failed during preflight/);
  assert.equal(state.calls, 0);
});

test('both manifests must bind the destination profile even for identical services', async (t) => {
  const { bundle, drill, state } = fixture(t);
  const other = JSON.stringify({ provinceId: 'نمونه', modules });
  await assert.rejects(
    restoreProvinceDrill({ ...bundle, profile: other }, drill),
    /during preflight/,
  );
  const dumpManifest = bundle.dumpManifest.replace(
    /"profileDigest": "[^"]+"/,
    '"profileDigest": "wrong"',
  );
  await assert.rejects(
    restoreProvinceDrill({ ...bundle, dumpManifest }, drill),
    /during preflight/,
  );
  assert.equal(state.calls, 0);
});

test('unexpected source target, duplicate key or non-drill project never reaches runner', async (t) => {
  const { bundle, drill, state } = fixture(t);
  for (const restoreManifest of [
    bundle.restoreManifest.replace(last, 'rasta_insurance'),
    bundle.restoreManifest.replace('{', '{"targets": [],'),
  ]) {
    await assert.rejects(
      restoreProvinceDrill({ ...bundle, restoreManifest }, drill),
      /during preflight/,
    );
  }
  await assert.rejects(
    restoreProvinceDrill(bundle, { ...drill, project: 'other' }),
    /during preflight/,
  );
  assert.equal(state.calls, 0);
});

test('extra infrastructure database or occupied last target blocks every restore', async (t) => {
  const { bundle, drill, state, root } = fixture(t);
  state.inventory.push('keycloak');
  await assert.rejects(restoreProvinceDrill(bundle, drill), /destination check/);
  state.inventory.pop();
  writeFileSync(join(root, last), 'occupied');
  await assert.rejects(restoreProvinceDrill(bundle, drill), /destination check/);
  assert.deepEqual(state.restores, []);
});

test('valid archives with cross-tenant marker swaps fail closed on readback', async (t) => {
  const { bundle, drill, state } = fixture(t, true);
  await assert.rejects(restoreProvinceDrill(bundle, drill), {
    message: 'Province restore drill failed during tenant marker check.',
  });
  assert.deepEqual(state.restores, [first]);
});

test('failed command stops the drill and keeps diagnostics private', async (t) => {
  const { bundle, drill, state } = fixture(t);
  state.failRestore = true;
  await assert.rejects(restoreProvinceDrill(bundle, drill), {
    message: 'Province restore drill failed during archive restore.',
  });
  assert.deepEqual(state.restores, [first]);
});
