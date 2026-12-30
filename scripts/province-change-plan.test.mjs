// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import activation from '../packages/config/province-activation.fixture.json' with { type: 'json' };
import { assertLauncherError } from './__tests__/province-start-errors.mjs';
import {
  checkProvinceChange,
  createChangeEvidence,
  createForwardProfile,
  createPreviousProfile,
  createReverseSelection,
  verifyChangeEvidence,
} from './province-change-plan.mjs';
import { profileDigest, recoveryPreflight } from './province-start.mjs';
import { prepareBundle, provinceBundlePlan } from './province-bundle-plan.mjs';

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

const upgraded = { ...base, modules: ['parts', 'procurement', 'rfq'] };
const upgrade = JSON.stringify({ ...example, modules: upgraded.modules });
const forwardMode = { RASTA_PROVINCE_CHANGE_OUTPUT: 'forward' };
const evidenceMode = { RASTA_PROVINCE_CHANGE_OUTPUT: 'evidence' };
const verifyMode = { RASTA_PROVINCE_CHANGE_OUTPUT: 'verify' };
const mismatch = 'Change evidence does not match the active province profile.';
const exportMode = { RASTA_PROVINCE_CHANGE_OUTPUT: 'reverse' };
const invalidProposal = 'Invalid province change proposal.';
const staleProposal = 'The proposal does not match this deployment selection.';
const reviewFailure =
  'Previous profile withheld. Recheck the exact reverse plan and destination backup against the local review.';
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
const invalidOriginalBackup = { error: 'Invalid or mismatched original province backup.' };
const currentFailure = [
  invalidBackup.error,
  'Point RASTA_PROVINCE_TRUSTED_MANIFESTS and RASTA_PROVINCE_DUMPS to the trusted manifests and matching dumps for the active profile. Rerun the same command to recheck the current backup.',
].join('\n');
const originalFailure = [
  invalidOriginalBackup.error,
  'Point RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS and RASTA_PROVINCE_ORIGINAL_DUMPS to the preserved pre-upgrade manifests and dumps. Keep the dump directories separate. Rerun with RASTA_PROVINCE_CHANGE_OUTPUT=previous to recheck both backups.',
].join('\n');
const planner = fileURLToPath(new URL('./province-bundle-plan.mjs', import.meta.url));

/**
 * @param {string[]} args
 * @param {string | Buffer} input
 * @param {NodeJS.ProcessEnv} env
 * @param {'pipe' | number} [stdout]
 */
function runOffline(args, input, env, stdout = 'pipe') {
  const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=.', ...args], {
    env,
    input,
    stdio: ['pipe', stdout, 'pipe'],
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.ifError(result.error);
  return result;
}

/**
 * @param {string[]} args
 * @param {string | Buffer} input
 * @param {NodeJS.ProcessEnv} env
 * @param {number} [status]
 * @param {string} [error]
 */
function offline(args, input, env, status = 0, error = currentFailure) {
  const result = runOffline(args, input, env);
  assert.equal(result.status, status);
  assert.equal(result.stderr, status === 0 ? '' : error + '\n');
  if (status !== 0) assert.equal(result.stdout, '');
  return result.stdout;
}

/**
 * @param {import('node:test').TestContext} t
 * @param {typeof base} [profile]
 * @param {string[]} [databases]
 */
function fixture(t, profile = base, databases = [...retained, retiring]) {
  const settings = { RASTA_PROVINCE_PROFILE: JSON.stringify(profile) };
  const root = mkdtempSync(join(process.cwd(), '.synthetic-private-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const trusted = join(root, 'trusted');
  const directory = join(root, 'dumps');
  mkdirSync(trusted, { mode: 0o700 });
  mkdirSync(directory);
  const names = [...databases].reverse();
  for (const name of names) {
    writeFileSync(join(directory, name + '.dump'), Buffer.from('synthetic-private-' + name));
  }
  const restore = offline([planner, '--create-restore-manifest'], JSON.stringify(names), settings);
  const dumps = offline(
    [planner, '--create-dump-manifest', directory],
    JSON.stringify(names),
    settings,
  );
  function install(targets = restore, backup = dumps) {
    writeFileSync(join(trusted, 'restore-manifest.json'), targets, { mode: 0o600 });
    writeFileSync(join(trusted, 'dump-manifest.json'), backup, { mode: 0o600 });
  }
  install();
  return {
    env: {
      ...settings,
      RASTA_PROVINCE_TRUSTED_MANIFESTS: trusted,
      RASTA_PROVINCE_DUMPS: directory,
    },
    root,
    directory,
    trusted,
    restore,
    dumps,
    install,
  };
}

/** @param {string} root */
function backupFiles(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((path) => [path, readFileSync(path)]);
}

test('read-only actions protect shared databases and gate retirement in both directions', (t) => {
  // RFQ and procurement still use economic and supplier when parts is disabled.
  const shared = retained.filter((name) => name !== 'rasta_marketplace');
  const originalOnly = [retiring, 'rasta_marketplace'];
  const targetOnly = [required];
  const original = fixture(t);
  const next = fixture(t, { ...base, modules: example.modules }, [...shared, ...targetOnly]);
  const reverse = offline([script], file, { ...original.env, ...exportMode });
  const before = [backupFiles(original.root), backupFiles(next.root)];

  for (const { proposal, env, added, removed } of [
    { proposal: file, env: original.env, added: targetOnly, removed: originalOnly },
    { proposal: reverse, env: next.env, added: originalOnly, removed: targetOnly },
  ]) {
    const profileOnly = { RASTA_PROVINCE_PROFILE: env.RASTA_PROVINCE_PROFILE };
    for (const { settings, status, retirement } of [
      { settings: profileOnly, status: 'unchecked', retirement: 'hold-for-verified-backup' },
      { settings: env, status: 'verified', retirement: 'review-retirement-after-cutover' },
    ]) {
      const output = offline([script], proposal, settings);
      assert.doesNotMatch(output, /private-province|synthetic-private|[0-9a-f]{64}/);
      const preview = JSON.parse(output);
      assert.equal(preview.rollbackBackup, status);
      assert.deepEqual(preview.databases, {
        retained: shared,
        newlyRequired: added,
        retiring: removed,
      });
      assert.deepEqual(preview.operatorActions, [
        { action: 'protect-in-place', databases: shared, onRollback: 'reuse-compatible-live-data' },
        {
          action: 'prepare-without-overwrite',
          databases: added,
          onRollback: 'preserve-target-data',
        },
        {
          action: retirement,
          databases: removed,
          onRollback: 'validate-preserved-data-before-reuse',
        },
      ]);
      assert.deepEqual(preview.rollbackPrerequisites, {
        beforeChange: ['verify-current-backup', 'retain-current-bundle', 'save-reverse-proposal'],
        beforeRollback: ['verify-independent-target-backup', 'recheck-original-backup'],
      });
    }
  }
  assert.deepEqual([backupFiles(original.root), backupFiles(next.root)], before);

  // A damaged retained dump must suppress the entire preview, including retirement advice.
  const economic = 'rasta_economic';
  writeFileSync(
    join(next.directory, economic + '.dump'),
    'synthetic-private-' + economic.toUpperCase(),
  );
  offline([script], reverse, next.env, 1);
});

test('offline upgrade verifies the current bundle and separates provisioning from retirement', (t) => {
  const { env } = fixture(t);
  offline([script], upgrade, { ...env, RASTA_PROVINCE_TRUSTED_MANIFESTS: undefined }, 1);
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

/** @param {string} root */
function offlineLauncher(root) {
  const cwd = join(root, 'launcher');
  const scope = join(cwd, 'node_modules', '@rasta');
  mkdirSync(scope, { recursive: true });
  symlinkSync(new URL('../packages/config/', import.meta.url), join(scope, 'config'), 'dir');
  copyFileSync(new URL('./province-start.mjs', import.meta.url), join(cwd, 'start.mjs'));
  mkdirSync(join(cwd, 'dist'));
  // Only a valid normal invocation may reach the corresponding synthetic entry point.
  const entryLoaded = 42;
  const webLoaded = 43;
  const webBin = join(cwd, 'node_modules', 'next', 'dist', 'bin');
  mkdirSync(webBin, { recursive: true });
  writeFileSync(join(cwd, 'dist/main.js'), `process.exit(${entryLoaded});`);
  writeFileSync(join(webBin, 'next.js'), `process.exit(${webLoaded});`);

  /**
   * @param {string} profile
   * @param {string} digest
   * @param {string} app
   * @param {string | null} databaseSetting
   * @param {'mismatch' | 'disabled' | 'bundle' | 'database'} [issue]
   * @param {string} [notificationAssetSetting]
   */
  return function launch(profile, digest, app, databaseSetting, issue, notificationAssetSetting) {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: '@rasta/' + app }));
    writeFileSync(
      join(cwd, 'selection.json'),
      JSON.stringify({ digest, databaseSetting, notificationAssetSetting }),
    );
    const args = ['--permission', '--allow-fs-read=' + process.cwd(), 'start.mjs'];
    for (const flags of [['--check'], []]) {
      const result = spawnSync(process.execPath, [...args, ...flags], {
        cwd,
        env: { RASTA_PROVINCE_PROFILE: profile },
        encoding: 'utf8',
        timeout: 15_000,
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.ok(result.stdout === '', 'Unexpected launcher output');
      if (issue) {
        assert.equal(result.status, 1);
        assertLauncherError(result.stderr, issue);
      } else {
        const expectedEntry = app === 'web' ? webLoaded : entryLoaded;
        assert.equal(result.status, flags.length ? 0 : expectedEntry);
        assert.ok(result.stderr === '', 'Unexpected launcher error');
      }
    }
  };
}

/**
 * @param {{plan: import('./province-bundle-plan.mjs').BundlePlan, digest: string}} bundle
 * @param {string} selectionDigest
 */
function preflightTargets(bundle, selectionDigest) {
  const settings = new Map(
    bundle.plan.databaseSettings.runtime.map((setting) => [
      setting.slice('DATABASE_URL_'.length).toLowerCase() + '-service',
      setting,
    ]),
  );
  return recoveryPreflight(bundle.plan.services, bundle.digest, (app) => ({
    name: '@rasta/' + app,
    selection: { digest: selectionDigest, databaseSetting: settings.get(app) ?? null },
  }));
}

test('forward export feeds the exact target profile to the bundle planner and launcher', async (t) => {
  const { env, root } = fixture(t);
  const profile = offline([script], upgrade, { ...env, ...forwardMode });
  assert.equal(profile, JSON.stringify(upgraded) + '\n');

  const bundle = await prepareBundle({ RASTA_PROVINCE_PROFILE: profile });
  assert.ok(!('error' in bundle));
  assert.equal(bundle.digest, profileDigest(upgraded));
  assert.deepEqual(bundle.plan.modules, upgraded.modules);
  assert.deepEqual(
    bundle.plan.services,
    [...retained, required].map((database) => database.slice('rasta_'.length)).sort(),
  );
  const preview = await checkProvinceChange(upgrade, config);
  assert.ok(!('error' in preview));
  assert.deepEqual(bundle.plan, preview.target);
  assert.deepEqual(preview.start, ['procurement']);
  assert.deepEqual(preview.retireCandidates, ['inventory']);

  const targets = preflightTargets(bundle, profileDigest(upgraded));
  assert.deepEqual(
    targets.map(({ database }) => database),
    [...retained, required].sort(),
  );
  assert.equal(bundle.plan.databaseSettings.runtime.length, targets.length);

  const launch = offlineLauncher(root);
  launch(profile, bundle.digest, 'api-gateway', null);
  const otherProvince = JSON.stringify({ ...upgraded, provinceId: 'elsewhere' });
  launch(otherProvince, bundle.digest, 'api-gateway', null, 'mismatch');

  // Removing RFQ leaves the same service set. Only the full profile binds the bundle.
  const withoutRfq = await prepareBundle({
    RASTA_PROVINCE_PROFILE: JSON.stringify({ ...base, modules: ['parts', 'procurement'] }),
  });
  assert.ok(!('error' in withoutRfq));
  assert.deepEqual(withoutRfq.plan.services, bundle.plan.services);
  launch(profile, withoutRfq.digest, 'api-gateway', null, 'mismatch');
  launch(profile, bundle.digest, 'inventory-service', 'DATABASE_URL_INVENTORY', 'disabled');
  launch(profile, bundle.digest, 'procurement-service', 'DATABASE_URL_SUPPLIER', 'bundle');
});

for (const insurance of [true, false]) {
  test(`insurance ${insurance ? 'enablement' : 'removal'} invalidates stale launch metadata despite unchanged services`, async (t) => {
    const insured = { ...upgraded, modules: ['insurance', ...upgraded.modules] };
    const current = insurance ? upgraded : insured;
    const target = insurance ? insured : upgraded;
    const { env, root } = fixture(t, current, [...retained, required]);
    const before = await prepareBundle(env);
    assert.ok(!('error' in before));
    const proposal = JSON.stringify({ ...example, source: before.digest, modules: target.modules });
    const preview = JSON.parse(offline([script], proposal, env));
    assert.deepEqual(preview.enable, insurance ? ['insurance'] : []);
    assert.deepEqual(preview.disable, insurance ? [] : ['insurance']);
    assert.deepEqual(preview.start, []);
    assert.deepEqual(preview.retireCandidates, []);

    const profile = offline([script], proposal, { ...env, ...forwardMode });
    assert.equal(profile, JSON.stringify(target) + '\n');
    const active = { RASTA_PROVINCE_PROFILE: profile };
    const bundle = await prepareBundle(active);
    assert.ok(!('error' in bundle));
    assert.equal(bundle.digest, profileDigest(target));
    assert.deepEqual(bundle.plan, preview.target);
    assert.deepEqual(bundle.plan.services, before.plan.services);
    assert.deepEqual(bundle.plan.databaseSettings, before.plan.databaseSettings);
    assert.ok(bundle.plan.services.includes('asset'));
    assert.ok(bundle.plan.services.includes('notification'));
    assert.equal('notificationAssetSetting' in bundle.plan, insurance);
    assert.equal(bundle.plan.notificationAssetSetting, insurance ? 'ASSET_SERVICE_URL' : undefined);

    // Neither the old proposal nor its compiled selection can be reused after activation.
    offline([script], proposal, { ...env, ...active, ...forwardMode }, 1, staleProposal);
    const launch = offlineLauncher(root);
    launch(profile, before.digest, 'web', null, 'mismatch');
    launch(profile, bundle.digest, 'web', null);

    // Even with a fresh digest the notification package must carry the new dependency.
    // Correct metadata reaches the missing-database guard in this offline fixture.
    const app = 'notification-service';
    const setting = 'DATABASE_URL_NOTIFICATION';
    launch(profile, bundle.digest, app, setting, 'bundle', before.plan.notificationAssetSetting);
    launch(profile, bundle.digest, app, setting, 'database', bundle.plan.notificationAssetSetting);
  });
}

test('only the exact active province and module selection match the validated target evidence', (t) => {
  const { env, root } = fixture(t);
  const original = backupFiles(root);
  const target = offline([script], upgrade, { ...env, ...forwardMode });
  const evidence = offline([script], upgrade, { ...env, ...evidenceMode });
  const expected = {
    format: 'province-change-evidence-v1',
    targetDigest: profileDigest(JSON.parse(target)),
    modules: upgraded.modules,
  };
  assert.equal(evidence, JSON.stringify(expected) + '\n');
  assert.ok(!evidence.includes(example.source));
  const active = { ...upgraded, modules: [...upgraded.modules].reverse() };
  const source = { ...verifyMode, RASTA_PROVINCE_PROFILE: JSON.stringify(active) };
  assert.deepEqual(JSON.parse(offline([script], evidence, source)), {
    kind: 'active-profile-match',
  });
  for (const profile of [
    { ...upgraded, provinceId: 'other-private-province' },
    { ...upgraded, modules: ['parts', 'procurement'] }, // Same services, RFQ still disabled.
    { ...upgraded, modules: [...upgraded.modules, 'inventory'] },
    base,
  ]) {
    offline(
      [script],
      evidence,
      { ...verifyMode, RASTA_PROVINCE_PROFILE: JSON.stringify(profile) },
      1,
      mismatch,
    );
  }
  offline([script], JSON.stringify({ ...expected, modules: ['parts'] }), source, 1, mismatch);
  offline(
    [script],
    JSON.stringify({ ...expected, targetDigest: example.source }),
    source,
    1,
    mismatch,
  );
  offline([script], evidence, env, 1, invalidProposal);
  offline([script], upgrade, source, 1, mismatch);
  assert.deepEqual(backupFiles(root), original);
});

test('evidence export enforces the same source, target and backup gates as forward export', async (t) => {
  const { env } = fixture(t);
  offline([script], upgrade, { ...config, ...evidenceMode }, 1);
  const stale = JSON.stringify({ ...example, source: profileDigest(upgraded) });
  offline([script], stale, { ...env, ...evidenceMode }, 1, staleProposal);
  for (const proposal of [
    { ...example, modules: ['rfq'] },
    { ...example, targetDigest: profileDigest(upgraded) },
    { ...example, modules: [...base.modules].sort() },
  ]) {
    assert.deepEqual(await createChangeEvidence(JSON.stringify(proposal), env), {
      error: invalidProposal,
    });
  }
});

test('verification rejects malformed, noncanonical and mixed evidence without echoing input', async () => {
  const evidence = {
    format: 'province-change-evidence-v1',
    targetDigest: profileDigest(base),
    modules: [...base.modules].sort(),
  };
  const raw = JSON.stringify(evidence);
  for (const input of [
    '\uFEFF' + raw,
    raw + ' '.repeat(4096),
    raw.replace('{', '{"modules":[],'),
    JSON.stringify({ ...evidence, source: example.source }),
    JSON.stringify({ ...evidence, modules: base.modules }),
    JSON.stringify({ ...evidence, modules: ['inventory', 'parts', 'parts'] }),
    JSON.stringify({ ...evidence, targetDigest: 'private-value' }),
  ]) {
    assert.deepEqual(await verifyChangeEvidence(input, config), { error: mismatch });
  }
  assert.deepEqual(await verifyChangeEvidence(raw, {}), {
    error: 'Invalid or missing RASTA_PROVINCE_PROFILE.',
  });
});

test('a module-only forward export preserves the local province ID and still requires coverage', async (t) => {
  const current = { ...base, provinceId: 'استان-آزمایشی' };
  const { env } = fixture(t, current);
  const modules = ['insurance', 'inventory', 'parts'];
  const proposal = JSON.stringify({ ...example, source: profileDigest(current), modules });
  const unchecked = { RASTA_PROVINCE_PROFILE: env.RASTA_PROVINCE_PROFILE };
  const preview = JSON.parse(offline([script], proposal, unchecked));
  assert.deepEqual(preview.operatorActions, [
    {
      action: 'protect-in-place',
      databases: [...retained, retiring].sort(),
      onRollback: 'reuse-compatible-live-data',
    },
  ]);
  assert.deepEqual(await createForwardProfile(proposal, unchecked), invalidBackup);
  assert.deepEqual(await createForwardProfile(proposal, env), {
    profile: JSON.stringify({ ...current, modules }),
  });
});

test('enabling RFQ exports a new selection on the existing procurement bundle', async (t) => {
  const { withoutRfq: current, source: enabled } = activation;
  const databases = [...retained, required].sort();
  const { env } = fixture(t, current, databases);
  const proposal = JSON.stringify({
    ...example,
    source: profileDigest(current),
    modules: enabled.modules,
  });
  const preview = await checkProvinceChange(proposal, env);
  assert.ok(!('error' in preview));
  assert.deepEqual(preview.enable, ['rfq']);
  assert.deepEqual(preview.disable, []);
  assert.deepEqual(preview.start, []);
  assert.deepEqual(preview.retireCandidates, []);
  assert.deepEqual(preview.databases, { retained: databases, newlyRequired: [], retiring: [] });
  assert.equal(preview.rollbackBackup, 'verified');

  // The gateway bootstrap test consumes this same profile after the operator switches it in.
  const profile = offline([script], proposal, { ...env, ...forwardMode });
  assert.equal(profile, JSON.stringify(enabled) + '\n');
  const active = { RASTA_PROVINCE_PROFILE: profile };
  const evidence = offline([script], proposal, { ...env, ...evidenceMode });
  assert.deepEqual(await verifyChangeEvidence(evidence, env), { error: mismatch });
  assert.deepEqual(await verifyChangeEvidence(evidence, active), { kind: 'active-profile-match' });
  const before = await prepareBundle(env);
  assert.ok(!('error' in before));
  assert.deepEqual(preview.target, { ...before.plan, modules: enabled.modules });
  assert.deepEqual(await provinceBundlePlan(active), preview.target);
});

test('adding rewards to parts and rolling back keeps the economic database in place', (t) =>
  checkPartsActivation(t, 'rewards', activation.partsWithRewards));

test('adding insurance to parts and rolling back toggles the notification asset lookup in place', (t) =>
  checkPartsActivation(t, 'insurance', activation.partsWithInsurance));

/**
 * @param {import('node:test').TestContext} t
 * @param {'rewards' | 'insurance'} added
 * @param {{ provinceId: string, modules: string[] }} enabled
 * @returns {Promise<void>}
 */
async function checkPartsActivation(t, added, enabled) {
  const current = activation.partsOnly;
  assert.deepEqual(current.modules, ['parts']);
  assert.deepEqual(enabled.modules, ['parts', added].sort());
  const original = fixture(t, current, retained);
  const before = await prepareBundle(original.env);
  assert.ok(!('error' in before));
  assert.ok(!('notificationAssetSetting' in before.plan));
  const activated = {
    ...before.plan,
    modules: enabled.modules,
    ...(added === 'insurance' ? { notificationAssetSetting: 'ASSET_SERVICE_URL' } : {}),
  };
  const proposal = JSON.stringify({
    ...example,
    source: before.digest,
    modules: enabled.modules,
  });

  // Pin both profile exports consumed by the gateway bootstrap test.
  const profile = offline([script], proposal, { ...original.env, ...forwardMode });
  assert.equal(profile, JSON.stringify(enabled) + '\n');
  const reverse = offline([script], proposal, { ...original.env, ...exportMode });
  const activeDigest = profileDigest(enabled);
  assert.equal(
    reverse,
    JSON.stringify({ ...example, source: activeDigest, modules: current.modules }),
  );
  const evidence = offline([script], proposal, { ...original.env, ...evidenceMode });
  assert.deepEqual(await verifyChangeEvidence(evidence, original.env), { error: mismatch });

  // Identical database names do not make a parts-only backup valid for the new selection.
  const selection = { RASTA_PROVINCE_PROFILE: profile };
  assert.deepEqual(
    await checkProvinceChange(reverse, { ...original.env, ...selection }),
    invalidBackup,
  );
  const next = fixture(t, enabled, retained);
  const active = { ...next.env, ...selection };
  assert.deepEqual(await provinceBundlePlan(active), activated);
  assert.deepEqual(await verifyChangeEvidence(evidence, active), { kind: 'active-profile-match' });
  for (const { change, env, enable, disable, target } of [
    { change: proposal, env: original.env, enable: [added], disable: [], target: activated },
    { change: reverse, env: active, enable: [], disable: [added], target: before.plan },
  ]) {
    const preview = await checkProvinceChange(change, env);
    assert.ok(!('error' in preview));
    assert.deepEqual(preview.enable, enable);
    assert.deepEqual(preview.disable, disable);
    assert.deepEqual(preview.start, []);
    assert.deepEqual(preview.retireCandidates, []);
    assert.deepEqual(preview.target, target);
    assert.deepEqual(preview.databases, { retained, newlyRequired: [], retiring: [] });
    assert.deepEqual(preview.operatorActions, [
      { action: 'protect-in-place', databases: retained, onRollback: 'reuse-compatible-live-data' },
    ]);
    assert.equal(preview.rollbackBackup, 'verified');
  }

  const rollback = {
    ...active,
    RASTA_PROVINCE_CHANGE_OUTPUT: 'previous',
    RASTA_PROVINCE_REVERSE_REVIEW: writeReview(reverse, next),
    RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS: original.trusted,
    RASTA_PROVINCE_ORIGINAL_DUMPS: original.directory,
  };
  // Matching modules alone cannot authorize either export or verify activation.
  const foreign = { provinceId: 'other-test-deployment' };
  const foreignSource = JSON.stringify({ ...current, ...foreign });
  const foreignTarget = JSON.stringify({ ...enabled, ...foreign });
  offline(
    [script],
    proposal,
    { ...original.env, ...forwardMode, RASTA_PROVINCE_PROFILE: foreignSource },
    1,
    staleProposal,
  );
  offline(
    [script],
    reverse,
    { ...rollback, RASTA_PROVINCE_PROFILE: foreignTarget },
    1,
    staleProposal,
  );
  const neighbor = { RASTA_PROVINCE_PROFILE: foreignTarget };
  assert.deepEqual(await verifyChangeEvidence(evidence, neighbor), { error: mismatch });

  const previous = offline([script], reverse, rollback);
  assert.equal(previous, JSON.stringify(current) + '\n');
  const restored = { RASTA_PROVINCE_PROFILE: previous };
  assert.deepEqual(await provinceBundlePlan(restored), before.plan);
  assert.deepEqual(await verifyChangeEvidence(evidence, restored), { error: mismatch });

  // Both exports must bind to their own gateway bundle, even with identical service sets.
  const launch = offlineLauncher(original.root);
  launch(profile, activeDigest, 'api-gateway', null);
  launch(foreignTarget, activeDigest, 'api-gateway', null, 'mismatch');
  launch(previous, activeDigest, 'api-gateway', null, 'mismatch');
  launch(previous, before.digest, 'api-gateway', null);
  launch(foreignSource, before.digest, 'api-gateway', null, 'mismatch');
  launch(profile, before.digest, 'api-gateway', null, 'mismatch');
}

test('forward export rejects stale or invalid proposals without emitting a profile', (t) => {
  const { env } = fixture(t);
  const source = { ...env, ...forwardMode };
  for (const prior of [{ ...base, provinceId: 'another-province' }, upgraded]) {
    const stale = JSON.stringify({ ...example, source: profileDigest(prior) });
    offline([script], stale, source, 1, staleProposal);
  }
  for (const proposal of [
    { ...example, provinceId: 'another-province' },
    { ...example, modules: ['rfq'] },
    { ...example, modules: ['inventory', 'parts'] },
  ]) {
    offline([script], JSON.stringify(proposal), source, 1, invalidProposal);
  }
});

test('forward export requires verified current backups including the retiring database', (t) => {
  const { env, directory, install, restore, dumps } = fixture(t);
  const source = { ...env, ...forwardMode };
  offline([script], upgrade, { ...config, ...forwardMode }, 1);
  offline([script], upgrade, { ...source, RASTA_PROVINCE_DUMPS: undefined }, 1);

  const targetDigest = profileDigest(upgraded);
  install(
    restore.replace(example.source, targetDigest),
    dumps.replace(example.source, targetDigest),
  );
  offline([script], upgrade, source, 1);
  install();
  // Preserve the byte count so only the digest catches the edit.
  writeFileSync(join(directory, retiring + '.dump'), 'synthetic-private-' + retiring.toUpperCase());
  offline([script], upgrade, source, 1);
});

test('reverse export round-trips the exact module selection with independent backup coverage', async (t) => {
  const original = fixture(t);
  const next = fixture(t, upgraded, [...retained, required]);
  const reverse = offline([script], upgrade, { ...original.env, ...exportMode });
  assert.equal(
    reverse,
    JSON.stringify({
      format: 'province-change-v1',
      source: profileDigest(upgraded),
      modules: ['inventory', 'parts'],
    }),
  );
  const preview = await checkProvinceChange(reverse, next.env);
  assert.ok(!('error' in preview));
  assert.equal(preview.rollbackBackup, 'verified');
  assert.deepEqual(preview.target, await provinceBundlePlan(config));
  assert.deepEqual(preview.enable, ['inventory']);
  assert.deepEqual(preview.disable, ['procurement', 'rfq']);
  assert.deepEqual(preview.start, ['inventory']);
  assert.deepEqual(preview.retireCandidates, ['procurement']);
  assert.deepEqual(preview.databases, {
    retained,
    newlyRequired: [retiring],
    retiring: [required],
  });
  assert.equal(offline([script], reverse, { ...next.env, ...exportMode }), upgrade);

  // A matching upgraded digest cannot make an edited, incomplete selection valid.
  const edited = JSON.stringify({ ...JSON.parse(reverse), modules: ['rfq'] });
  offline([script], edited, next.env, 1, invalidProposal);

  // The old coverage is not valid for the upgraded selection.
  const oldBackup = { ...original.env, RASTA_PROVINCE_PROFILE: JSON.stringify(upgraded) };
  assert.deepEqual(await checkProvinceChange(reverse, oldBackup), invalidBackup);
  renameSync(join(next.directory, required + '.dump'), join(next.root, 'outside'));
  offline([script], reverse, { ...next.env, ...exportMode }, 1);
});

test('reverse proposal rejects replay before upgrade, across provinces or after module drift', async (t) => {
  const { env } = fixture(t);
  const reverse = await createReverseSelection(upgrade, env);
  assert.ok(!('error' in reverse));
  for (const profile of [
    base,
    { ...upgraded, provinceId: 'another-province' },
    { ...upgraded, modules: [...upgraded.modules, 'insurance'] },
  ]) {
    const source = { RASTA_PROVINCE_PROFILE: JSON.stringify(profile) };
    assert.deepEqual(await checkProvinceChange(reverse.selection, source), {
      error: staleProposal,
    });
  }
  offline([script], reverse.selection, { ...env, ...exportMode }, 1, staleProposal);
});

test('reverse export requires a valid change and a complete verified backup, even for module-only changes', async (t) => {
  const { env, directory } = fixture(t);
  const exportEnv = { ...env, ...exportMode };
  offline([script], upgrade, { ...config, ...exportMode }, 1);
  offline([script], upgrade, { ...env, RASTA_PROVINCE_CHANGE_OUTPUT: 'typo' }, 1, invalidProposal);
  const broken = { ...base, modules: ['rfq'] };
  offline(
    [script],
    JSON.stringify({ ...example, source: profileDigest(broken) }),
    { ...exportEnv, RASTA_PROVINCE_PROFILE: JSON.stringify(broken) },
    1,
    'Invalid or missing RASTA_PROVINCE_PROFILE.',
  );
  for (const modules of [['rfq'], ['parts', 'return-shipments'], ['inventory', 'parts']]) {
    const proposal = JSON.stringify({ ...example, modules });
    offline([script], proposal, exportEnv, 1, invalidProposal);
  }
  const modules = ['insurance', 'inventory', 'parts'];
  const moduleOnly = JSON.stringify({ ...example, modules });
  const result = await createReverseSelection(moduleOnly, env);
  assert.ok(!('error' in result));
  assert.equal(JSON.parse(result.selection).source, profileDigest({ ...base, modules }));
  writeFileSync(join(directory, retiring + '.dump'), 'synthetic-private-' + retiring.toUpperCase());
  offline([script], moduleOnly, exportEnv, 1);
});

/**
 * @param {string | Buffer} bytes
 * @returns {string}
 */
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Build the browser's companion independently from the selected fixture files.
 * @param {string | Buffer} plan
 * @param {ReturnType<typeof fixture>} destination
 * @returns {string}
 */
function writeReview(plan, { root, directory }) {
  const digest = sha256(plan);
  let total = 0;
  const rows = readdirSync(directory)
    .sort()
    .map((file) => {
      const bytes = readFileSync(join(directory, file));
      total += bytes.length;
      return [basename(file, '.dump'), bytes.length, sha256(bytes)];
    });
  const reference = sha256(JSON.stringify(['rasta-province-reverse-review-v1', digest, rows]));
  const report = `گزارش تطبیق پشتیبان مقصد با طرح بازگشت رستا — نسخهٔ ۱
اندازه و اثر انگشت همهٔ فایل‌های انتخابی با فهرست پشتیبان مقصد هم‌خوان است.
حجم کل ${rows.length.toLocaleString('fa-IR')} فایل بررسی‌شده ${total.toLocaleString('fa-IR')} بایت است.
اثر انگشت فایل طرح بازگشت (SHA-256)
${digest}
شناسهٔ تطبیق طرح و مجموعهٔ پشتیبان مقصد (SHA-256)
${reference}
برای مقایسه، طرح و همهٔ فایل‌ها را دوباره بررسی کنید. این گزارش اصالت یا تازگی فایل‌ها را ثابت نمی‌کند.
این بررسی محلی موفقیت بازیابی، مجوز بازگشت یا فعال‌سازی ماژول‌ها را تأیید نمی‌کند.`;
  const path = join(root, digest + '.txt');
  writeFileSync(path, report, { mode: 0o600 });
  return path;
}

/**
 * @param {import('node:test').TestContext} t
 * @param {string[]} [modules]
 * @param {string} [database]
 */
function previousFixture(t, modules = upgraded.modules, database = required) {
  const original = fixture(t);
  const proposal = JSON.stringify({ ...example, modules });
  const current = offline([script], proposal, { ...original.env, ...forwardMode });
  const path = join(original.root, 'reverse.json');
  const fd = openSync(path, 'wx', 0o600);
  try {
    const result = runOffline([script], proposal, { ...original.env, ...exportMode }, fd);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
  } finally {
    closeSync(fd);
  }
  const reverseBytes = readFileSync(path);
  const next = fixture(t, JSON.parse(current), [...retained, database]);
  const env = {
    ...next.env,
    RASTA_PROVINCE_PROFILE: current,
    RASTA_PROVINCE_CHANGE_OUTPUT: 'previous',
    RASTA_PROVINCE_REVERSE_REVIEW: writeReview(reverseBytes, next),
    RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS: original.trusted,
    RASTA_PROVINCE_ORIGINAL_DUMPS: original.directory,
  };
  return { env, original, next, reverseBytes, reverse: reverseBytes.toString('utf8') };
}

test('reviewed redirected bytes and both backups reproduce the exact previous profile and service plan', async (t) => {
  const { env, original, reverseBytes } = previousFixture(t);
  const profile = offline([script], reverseBytes, env);
  assert.equal(profile, JSON.stringify({ ...base, modules: ['inventory', 'parts'] }) + '\n');
  const prior = { RASTA_PROVINCE_PROFILE: profile };
  const bundle = await prepareBundle(prior);
  assert.ok(!('error' in bundle));
  assert.equal(bundle.digest, example.source);
  assert.deepEqual(bundle.plan, await provinceBundlePlan(config));
  assert.deepEqual(
    bundle.plan.services,
    [...retained, retiring].map((database) => database.slice('rasta_'.length)).sort(),
  );
  const targets = offline([planner, '--check-restore-manifest'], original.restore, prior);
  assert.equal(
    offline([planner, '--check-dump-manifest', original.directory], original.dumps, prior),
    targets,
  );
  const restoreTargets = preflightTargets(bundle, example.source);
  assert.deepEqual(JSON.parse(targets), { restoreTargets });
  assert.deepEqual(
    restoreTargets.map(({ database }) => database),
    [...retained, retiring].sort(),
  );
  assert.equal(bundle.plan.databaseSettings.runtime.length, restoreTargets.length);

  const launch = offlineLauncher(original.root);
  launch(profile, bundle.digest, 'api-gateway', null);
  launch(profile, bundle.digest, 'web', null);
  launch(profile, profileDigest(upgraded), 'api-gateway', null, 'mismatch');
  launch(profile, bundle.digest, 'procurement-service', 'DATABASE_URL_PROCUREMENT', 'disabled');
  launch(profile, bundle.digest, 'inventory-service', 'DATABASE_URL_PROCUREMENT', 'bundle');
  // Only the reinstated owner's setting reaches the database guard. No URL is supplied.
  launch(profile, bundle.digest, 'inventory-service', 'DATABASE_URL_INVENTORY', 'database');
});

test('previous export refuses a missing review even with two valid backups', (t) => {
  const { env, next, reverse } = previousFixture(t);
  for (const review of [undefined, '', join(next.root, 'missing-review.txt')]) {
    offline([script], reverse, { ...env, RASTA_PROVINCE_REVERSE_REVIEW: review }, 1, reviewFailure);
  }
});

test('previous export refuses a review for different plan bytes', (t) => {
  const { env, next, reverse } = previousFixture(t);
  offline([script], reverse.replace('{', '{ '), env, 1, reviewFailure);
  const other = JSON.stringify({ ...JSON.parse(reverse), modules: ['parts'] });
  const stale = { ...env, RASTA_PROVINCE_REVERSE_REVIEW: writeReview(other, next) };
  offline([script], reverse, stale, 1, reviewFailure);
  const padded = reverse + '\n';
  offline([script], padded, env, 1, reviewFailure);
  const paddedReview = { ...env, RASTA_PROVINCE_REVERSE_REVIEW: writeReview(padded, next) };
  offline([script], padded, paddedReview, 1, reviewFailure);
});

test('previous export refuses an edited review even when the digests are intact', (t) => {
  const { env, reverse } = previousFixture(t);
  const path = env.RASTA_PROVINCE_REVERSE_REVIEW;
  const report = readFileSync(path, 'utf8');
  writeFileSync(path, report.slice(0, -1));
  offline([script], reverse, env, 1, reviewFailure);
});

test('previous export refuses a stale review after replacing a dump and its manifest', async (t) => {
  const { env, next, reverse } = previousFixture(t);
  writeFileSync(
    join(next.directory, required + '.dump'),
    'synthetic-private-' + required.toUpperCase(),
  );
  const refreshed = offline(
    [planner, '--create-dump-manifest', next.directory],
    JSON.stringify([...retained, required]),
    next.env,
  );
  next.install(next.restore, refreshed);
  const profile = JSON.stringify({ ...base, modules: ['inventory', 'parts'] });
  assert.deepEqual(await createPreviousProfile(reverse, env), { profile });
  offline([script], reverse, env, 1, reviewFailure);
  const reviewed = { ...env, RASTA_PROVINCE_REVERSE_REVIEW: writeReview(reverse, next) };
  assert.equal(offline([script], reverse, reviewed), profile + '\n');
});

test('previous profile rejects the replaced bundle and backup evidence even with identical owners', async (t) => {
  const { env, original, next, reverse } = previousFixture(
    t,
    ['insurance', 'inventory', 'parts'],
    retiring,
  );
  const profile = offline([script], reverse, env);
  const prior = { RASTA_PROVINCE_PROFILE: profile };
  const previous = await prepareBundle(prior);
  const current = await prepareBundle(env);
  assert.ok(!('error' in previous) && !('error' in current));
  assert.deepEqual(previous.plan.services, current.plan.services);
  assert.notEqual(previous.digest, current.digest);
  const launch = offlineLauncher(original.root);
  launch(profile, current.digest, 'inventory-service', 'DATABASE_URL_INVENTORY', 'mismatch');

  // The target lists and dump bytes match. Only the profile digest distinguishes the evidence.
  assert.deepEqual(JSON.parse(next.restore).targets, JSON.parse(original.restore).targets);
  assert.deepEqual(JSON.parse(next.dumps).dumps, JSON.parse(original.dumps).dumps);
  offline(
    [planner, '--check-restore-manifest'],
    next.restore,
    prior,
    1,
    'Invalid or mismatched restore manifest.',
  );
  offline(
    [planner, '--check-dump-manifest', next.directory],
    next.dumps,
    prior,
    1,
    'Invalid or mismatched restore dumps or manifest.',
  );
  original.install(next.restore);
  offline([script], reverse, env, 1, originalFailure);
  original.install();
  next.install(next.restore, original.dumps);
  offline([script], reverse, env, 1, currentFailure);
});

test('previous export requires a valid reverse proposal and both independent backups', async (t) => {
  const { env, original, next, reverse } = previousFixture(t);
  // Supply matching reviews so these cases reach the planner's own proposal checks.
  const stale = { ...env, RASTA_PROVINCE_REVERSE_REVIEW: writeReview(upgrade, next) };
  offline([script], upgrade, stale, 1, staleProposal);
  const reverted = {
    ...env,
    ...original.env,
    RASTA_PROVINCE_REVERSE_REVIEW: writeReview(reverse, original),
  };
  offline([script], reverse, reverted, 1, staleProposal);
  const edited = JSON.stringify({ ...JSON.parse(reverse), provinceId: 'another-province' });
  const malformed = { ...env, RASTA_PROVINCE_REVERSE_REVIEW: writeReview(edited, next) };
  offline([script], edited, malformed, 1, invalidProposal);
  offline(
    [script],
    reverse,
    { ...env, RASTA_PROVINCE_DUMPS: original.directory },
    1,
    currentFailure,
  );
  for (const missing of [
    { RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS: undefined },
    { RASTA_PROVINCE_ORIGINAL_DUMPS: undefined },
    {
      RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS: undefined,
      RASTA_PROVINCE_ORIGINAL_DUMPS: undefined,
    },
  ]) {
    const incomplete = { ...env, ...missing };
    assert.deepEqual(await createPreviousProfile(reverse, incomplete), invalidOriginalBackup);
    offline([script], reverse, incomplete, 1, originalFailure);
  }
  offline(
    [script],
    reverse,
    {
      ...env,
      RASTA_PROVINCE_TRUSTED_MANIFESTS: undefined,
      RASTA_PROVINCE_DUMPS: undefined,
    },
    1,
  );
  writeFileSync(
    join(next.directory, required + '.dump'),
    'synthetic-private-' + required.toUpperCase(),
  );
  offline([script], reverse, env, 1);
});

test('rollback reports the first failing set and rechecks both after correcting private references', (t) => {
  // The same databases on both sides must not make swapped manifests valid.
  const { env, original, next, reverse } = previousFixture(
    t,
    ['insurance', 'inventory', 'parts'],
    retiring,
  );
  const complete = { ...env, SYNTHETIC_TOKEN: 'synthetic-private-credential' };
  const missingPath = join(next.root, 'synthetic-secret');
  for (const [currentPath, originalPath] of [
    [undefined, undefined],
    [missingPath, missingPath],
    [original.trusted, next.trusted],
  ]) {
    const broken = {
      ...complete,
      RASTA_PROVINCE_TRUSTED_MANIFESTS: currentPath,
      RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS: originalPath,
    };
    offline([script], reverse, broken, 1, currentFailure);
    const currentFixed = { ...broken, RASTA_PROVINCE_TRUSTED_MANIFESTS: next.trusted };
    offline([script], reverse, currentFixed, 1, originalFailure);
  }
  const prior = JSON.stringify({ ...base, modules: ['inventory', 'parts'] });
  assert.equal(offline([script], reverse, complete), prior + '\n');
});

test('previous export rejects substituted original targets, manifest digests and dump bytes', async (t) => {
  const { env, original, reverse } = previousFixture(t);
  const { restore, dumps, install, directory } = original;
  const foreign = profileDigest({ ...base, provinceId: 'another-province' });
  const wrongRestore = restore.replace(example.source, foreign);
  const wrongDumps = dumps.replace(example.source, foreign);
  for (const pair of [
    [restore.replace(retiring, required), dumps],
    [restore, dumps.replace(retiring, required)],
    [wrongRestore, dumps],
    [restore, wrongDumps],
    [wrongRestore, wrongDumps],
  ]) {
    install(...pair);
    assert.deepEqual(await createPreviousProfile(reverse, env), invalidOriginalBackup);
  }
  install();
  writeFileSync(join(directory, retiring + '.dump'), 'synthetic-private-' + retiring.toUpperCase());
  offline([script], reverse, env, 1, originalFailure);
});

test('matching services cannot disguise a different reverse destination or reused current dumps', async (t) => {
  const { env, reverse, next } = previousFixture(t, ['insurance', 'inventory', 'parts'], retiring);
  assert.deepEqual(await createPreviousProfile(reverse, env), {
    profile: JSON.stringify({ ...base, modules: ['inventory', 'parts'] }),
  });
  const reused = { ...env, RASTA_PROVINCE_ORIGINAL_DUMPS: next.directory + '/.' };
  offline([script], reverse, reused, 1, originalFailure);
  const edited = JSON.stringify({
    ...JSON.parse(reverse),
    modules: ['inventory', 'parts', 'rewards'],
  });
  const reviewed = { ...env, RASTA_PROVINCE_REVERSE_REVIEW: writeReview(edited, next) };
  offline([script], edited, reviewed, 1, originalFailure);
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
    JSON.stringify({ ...example, operatorActions: [], rollbackBackup: 'verified' }),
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
