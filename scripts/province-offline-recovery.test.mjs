// @ts-check
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureGitEnv } from './fixture-git-env.mjs';
import { prepareBundle } from './province-bundle-plan.mjs';
import { createPreviousProfile, createReverseSelection } from './province-change-plan.mjs';
import { createReviewedPreviousProfile, offlineRecovery } from './province-offline-recovery.mjs';
import { provinceRestoreFailure } from './province-restore-drill.mjs';

const script = fileURLToPath(new URL('./province-offline-recovery.mjs', import.meta.url));
const planner = fileURLToPath(new URL('./province-change-plan.mjs', import.meta.url));
const previous = { provinceId: 'private-province', modules: ['inventory', 'parts'] };
const active = { ...previous, modules: ['parts', 'procurement', 'rfq'] };
const privateFile = { mode: 0o600 };

test('offline recheck binds both tenants’ declarations and private attachments without replay or repair', async (t) => {
  const root = mkdtempSync(join(process.cwd(), '.synthetic-private-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = JSON.stringify(active);
  const bundle = await prepareBundle({ RASTA_PROVINCE_PROFILE: profile });
  assert.ok(!('error' in bundle));
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: fixtureGitEnv(),
    encoding: 'utf8',
  }).trim();
  const adapter = await offlineRecovery(root, profile, revision);
  const restored = await adapter.restore({
    binding: { revision, pin: 'a'.repeat(64), profileDigest: bundle.digest },
    requiredRestores: bundle.plan.services.map((service) => ({
      service,
      database: 'rasta_' + service.replaceAll('-', '_'),
    })),
  });
  await restored.recheck();
  const file = join(root, 'restored', 'rasta_supplier', 'rows.json');
  const original = readFileSync(file, 'utf8');
  const {
    rows,
    records: [a, b],
  } = JSON.parse(original);
  assert.deepEqual([a[1].state, b[1].state], ['APPROVED', 'REJECTED']);
  for (const [supplier, submission] of [a, b]) {
    assert.equal(supplier.capabilities.length, 2);
    for (const row of supplier.capabilities) {
      assert.ok(row.organizationId === supplier.organizationId);
      assert.ok(row.supplierId === supplier.id);
      assert.ok(row.declaredBy === supplier.registeredBy);
      assert.ok(row.declaredAt === supplier.registeredAt);
    }
    assert.notEqual(supplier.capabilities[1].capability, submission.capability);
    assert.equal(submission.evidence.length, 2);
    const [labelled, unlabelled] = submission.evidence;
    assert.ok(labelled.label);
    assert.equal(unlabelled.label, null);
    for (const row of submission.evidence) {
      assert.ok(row.documentId);
      assert.equal(row.organizationId, submission.organizationId);
      assert.equal(row.qualificationId, submission.id);
      assert.equal(row.attachedBy, submission.submittedBy);
      assert.equal(row.attachedAt, submission.submittedAt);
    }
  }
  const privateDetails =
    /declaration-[01]|registrar-[01]|declaredBy|declaredAt|WORKSHOP_SERVICE|CONTRACTING|GOODS_SUPPLY|attachment-[01]|private-document-|برچسب خصوصی|documentId|qualificationId|attachedBy|attachedAt/;
  assert.doesNotMatch(JSON.stringify(restored), privateDetails);
  const [goods, extra] = a[0].capabilities;
  const [foreignGoods, foreignExtra] = b[0].capabilities;
  const reordered = JSON.stringify({
    rows,
    records: [a.with(0, { ...a[0], capabilities: [extra, goods] }), b],
  });
  writeFileSync(file, reordered);
  await restored.recheck();
  assert.ok(readFileSync(file, 'utf8') === reordered);

  // Leave both qualification decisions untouched, even when the removed
  // declaration has no corresponding submission.
  const changedDeclarations = [
    [undefined, b[0].capabilities],
    [[], b[0].capabilities],
    [[goods], b[0].capabilities],
    [a[0].capabilities, [foreignGoods]],
    [[goods, { ...extra, capability: foreignExtra.capability }], b[0].capabilities],
    [b[0].capabilities, a[0].capabilities],
    [
      [goods, { ...extra, id: foreignExtra.id }],
      [foreignGoods, { ...foreignExtra, id: extra.id }],
    ],
  ].map(([first, second]) => [
    a.with(0, { ...a[0], capabilities: first }),
    b.with(0, { ...b[0], capabilities: second }),
  ]);
  const [left, right] = a[1].evidence;
  const [foreign, other] = b[1].evidence;
  // Keep all other rows and the pinned source intact. Swap just the opaque
  // references as well as entire attachment sets across tenant boundaries.
  const changedAttachments = [
    [undefined, b[1].evidence],
    [[], b[1].evidence],
    [[left], b[1].evidence],
    [a[1].evidence, [other]],
    [b[1].evidence, a[1].evidence],
    [[left, { ...right, organizationId: foreign.organizationId }], b[1].evidence],
    [[left, { ...right, qualificationId: foreign.qualificationId }], b[1].evidence],
    [[{ ...left, label: foreign.label }, right], b[1].evidence],
    [
      [{ ...left, documentId: foreign.documentId }, right],
      [{ ...foreign, documentId: left.documentId }, other],
    ],
  ].map(([first, second]) => [
    a.with(1, { ...a[1], evidence: first }),
    b.with(1, { ...b[1], evidence: second }),
  ]);
  for (const records of [...changedDeclarations, ...changedAttachments]) {
    const damaged = JSON.stringify({ rows, records });
    writeFileSync(file, damaged);
    await assert.rejects(restored.recheck(), (error) => {
      assert.ok(error instanceof Error && 'provinceFailure' in error);
      assert.equal(error.message, 'Province restore drill failed during transaction check.');
      assert.deepEqual(
        error.provinceFailure,
        provinceRestoreFailure({
          phase: 'transaction check',
          database: 'rasta_supplier',
        }),
      );
      assert.doesNotMatch(String(error.stack) + JSON.stringify(error), privateDetails);
      return true;
    });
    assert.ok(readFileSync(file, 'utf8') === damaged);
  }
  writeFileSync(file, original);
  await restored.recheck();
});

/** @param {string | Buffer} value */
function sha(value) {
  return createHash('sha256').update(value).digest('hex');
}

/** @param {string} root @param {string} name @param {typeof previous} profile */
async function backup(root, name, profile) {
  const bundle = await prepareBundle({ RASTA_PROVINCE_PROFILE: JSON.stringify(profile) });
  assert.ok(!('error' in bundle));
  const directory = join(root, name + '-dumps');
  const trusted = join(root, name + '-manifests');
  mkdirSync(directory, { mode: 0o700 });
  mkdirSync(trusted, { mode: 0o700 });
  const targets = bundle.plan.services.map((service) => 'rasta_' + service.replaceAll('-', '_'));
  const profileDigest = bundle.digest;
  const restore = join(trusted, 'restore-manifest.json');
  writeFileSync(restore, JSON.stringify({ profileDigest, targets }), privateFile);
  for (const [index, database] of targets.entries()) {
    const bytes = Buffer.alloc(512 + index, index);
    bytes[0] = 0xff;
    writeFileSync(join(directory, database + '.dump'), bytes, privateFile);
  }
  function record() {
    const dumps = targets
      .slice()
      .sort()
      .reverse()
      .map((database) => {
        const contents = readFileSync(join(directory, database + '.dump'));
        return { database, bytes: contents.length, sha256: sha(contents) };
      });
    writeFileSync(
      join(trusted, 'dump-manifest.json'),
      JSON.stringify({ profileDigest, dumps }),
      privateFile,
    );
  }
  record();
  return { directory, trusted, restore, targets, profileDigest, record };
}

/**
 * The UI computes the companion from selected files independently of the
 * order of the destination manifest. Recreate that export from fixture bytes.
 * @param {string} plan
 * @param {Awaited<ReturnType<typeof backup>>} destination
 */
function companion(plan, { targets, directory }) {
  const planDigest = sha(plan);
  let total = 0;
  const entries = targets
    .slice()
    .sort()
    .map((database) => {
      const bytes = readFileSync(join(directory, database + '.dump'));
      total += bytes.length;
      return [database, bytes.length, sha(bytes)];
    });
  const reference = sha(JSON.stringify(['rasta-province-reverse-review-v1', planDigest, entries]));
  return `گزارش تطبیق پشتیبان مقصد با طرح بازگشت رستا — نسخهٔ ۱
اندازه و اثر انگشت همهٔ فایل‌های انتخابی با فهرست پشتیبان مقصد هم‌خوان است.
حجم کل ${entries.length.toLocaleString('fa-IR')} فایل بررسی‌شده ${total.toLocaleString('fa-IR')} بایت است.
اثر انگشت فایل طرح بازگشت (SHA-256)
${planDigest}
شناسهٔ تطبیق طرح و مجموعهٔ پشتیبان مقصد (SHA-256)
${reference}
برای مقایسه، طرح و همهٔ فایل‌ها را دوباره بررسی کنید. این گزارش اصالت یا تازگی فایل‌ها را ثابت نمی‌کند.
این بررسی محلی موفقیت بازیابی، مجوز بازگشت یا فعال‌سازی ماژول‌ها را تأیید نمی‌کند.`;
}

/** @param {import('node:test').TestContext} t */
async function fixture(t, before = previous) {
  const root = mkdtempSync(join(process.cwd(), '.synthetic-private-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const current = { ...active, provinceId: before.provinceId };
  const original = await backup(root, 'original', before);
  const destination = await backup(root, 'destination', current);
  const forward = JSON.stringify({
    format: 'province-change-v1',
    source: original.profileDigest,
    modules: current.modules,
  });
  const reverseEnv = {
    RASTA_PROVINCE_CHANGE_OUTPUT: 'reverse',
    RASTA_PROVINCE_PROFILE: JSON.stringify(before),
    RASTA_PROVINCE_TRUSTED_MANIFESTS: original.trusted,
    RASTA_PROVINCE_DUMPS: original.directory,
  };
  const reverse = await createReverseSelection(forward, reverseEnv);
  assert.ok('selection' in reverse);
  const plan = reverse.selection;
  const review = join(root, 'rasta-province-reverse-review.txt');
  const report = companion(plan, destination);
  writeFileSync(review, report, privateFile);
  const env = {
    RASTA_PROVINCE_PROFILE: JSON.stringify(current),
    RASTA_PROVINCE_CHANGE_OUTPUT: 'previous',
    RASTA_PROVINCE_REVERSE_REVIEW: review,
    RASTA_PROVINCE_TRUSTED_MANIFESTS: destination.trusted,
    RASTA_PROVINCE_DUMPS: destination.directory,
    RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS: original.trusted,
    RASTA_PROVINCE_ORIGINAL_DUMPS: original.directory,
  };
  return { root, forward, reverseEnv, plan, report, review, env, original, destination };
}

/**
 * @param {string | number} input Text or an open input descriptor.
 * @param {NodeJS.ProcessEnv} env
 * @param {{ command?: string, stdout?: number }} [options]
 */
function run(input, env, { command = script, stdout } = {}) {
  const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=.', command], {
    input: typeof input === 'string' ? input : undefined,
    stdio: [typeof input === 'number' ? input : 'pipe', stdout ?? 'pipe', 'pipe'],
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

const reviewRefusal =
  /^Previous profile withheld\. Recheck the exact reverse plan and destination backup against the local review\.\n$/;

/**
 * @param {string} plan
 * @param {NodeJS.ProcessEnv} env
 * @param {RegExp} [diagnostic]
 * @param {string} [command]
 */
function refused(plan, env, diagnostic = reviewRefusal, command = script) {
  const result = run(plan, env, { command });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, diagnostic);
}

test('a matching companion exports only the previous profile with read-only permissions', async (t) => {
  const { plan, env } = await fixture(t);
  const result = run(plan, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, JSON.stringify(previous) + '\n');
  assert.equal(result.stderr, '');
});

test('a planner calling the review guard must supply the same exact evidence', async (t) => {
  const { plan, env, review, report } = await fixture(t);
  const verify = t.mock.fn(createPreviousProfile);
  const missing = { ...env, RASTA_PROVINCE_REVERSE_REVIEW: undefined };
  assert.ok('error' in (await createReviewedPreviousProfile(plan, missing, verify)));
  assert.equal(verify.mock.callCount(), 0);
  assert.deepEqual(await createReviewedPreviousProfile(plan, env, verify), {
    profile: JSON.stringify(previous),
  });
  assert.equal(verify.mock.callCount(), 1);
  writeFileSync(review, report + '\n');
  assert.ok('error' in (await createReviewedPreviousProfile(plan, env, verify)));
  assert.equal(verify.mock.callCount(), 1);
});

test('a tampered reference with the exact plan digest cannot trigger profile creation', async (t) => {
  const { plan, env, review, report } = await fixture(t);
  const verify = t.mock.fn(createPreviousProfile);
  const lines = report.split('\n');
  const referenceLine = 6;
  const reference = lines[referenceLine];
  assert.match(reference, /^[a-f0-9]{64}$/);
  lines[referenceLine] = (reference[0] === '0' ? '1' : '0') + reference.slice(1);
  const tampered = lines.join('\n');
  assert.ok(tampered.includes(sha(plan)));
  assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(report));
  writeFileSync(review, tampered);
  refused(plan, env);
  assert.ok('error' in (await createReviewedPreviousProfile(plan, env, verify)));
  assert.equal(verify.mock.callCount(), 0);
});

test('a review changed while verifying the backups still withholds the profile', async (t) => {
  const { plan, env, review, report } = await fixture(t);
  let verified = false;
  const result = await createReviewedPreviousProfile(plan, env, async (raw, settings) => {
    const previousProfile = await createPreviousProfile(raw, settings);
    verified = 'profile' in previousProfile;
    writeFileSync(review, report + '\n');
    return previousProfile;
  });
  assert.ok(verified);
  assert.ok('error' in result && result.error.startsWith('Previous profile withheld.'));
  refused(plan, env);
});

/** @param {import('node:test').TestContext} t */
async function provinceBackupFixture(t) {
  const before = { provinceId: 'private-example', modules: ['parts'] };
  const data = await fixture(t, before);
  const { plan, env, review, destination } = data;
  const { loadProvinceProfile, provinceServices } =
    await import('../packages/config/dist/index.js');
  // The browser fixture assigns the last byte in display order, not manifest order.
  const services = [...provinceServices(loadProvinceProfile(env))];
  for (const [index, service] of services.entries()) {
    const path = join(destination.directory, 'rasta_' + service.replaceAll('-', '_') + '.dump');
    writeFileSync(path, Buffer.from([0, 255, 13, 10, 128, 42, index]));
  }
  destination.record();
  const report = companion(plan, destination);
  assert.equal(
    sha(JSON.stringify([plan, report])),
    'fc0e345b80ad5ba1ac9f5bfb94e3f505f95c88bb9da735eaae1f6be8c9d00397',
  );
  writeFileSync(review, report);
  return { ...data, before, report, staleReport: data.report };
}

test('the exact v1 pair from ProvinceBackup.spec.tsx permits read-only export', async (t) => {
  const { plan, env, before } = await provinceBackupFixture(t);
  const result = run(plan, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, JSON.stringify(before) + '\n');
  assert.equal(result.stderr, '');
});

test('redirected offline reverse output passes the planner with the exact ProvinceBackup review', async (t) => {
  const { root, forward, reverseEnv, plan, env, before, review, staleReport } =
    await provinceBackupFixture(t);
  const path = join(root, 'rasta-province-reverse.json');
  const output = openSync(path, 'wx', privateFile.mode);
  try {
    const reverse = run(forward, reverseEnv, { stdout: output });
    assert.equal(reverse.status, 0, reverse.stderr);
    assert.equal(reverse.stderr, '');
  } finally {
    closeSync(output);
  }
  assert.deepEqual(readFileSync(path), Buffer.from(plan));

  const input = openSync(path, 'r');
  try {
    const result = run(input, env, { command: planner });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, JSON.stringify(before) + '\n');
    assert.equal(result.stderr, '');
  } finally {
    closeSync(input);
  }

  for (const altered of [plan + '\n', plan + '\r\n', plan.replace('{', '{ ')])
    refused(altered, env, reviewRefusal, planner);

  // A review of the same plan with the earlier dump set is still invalid.
  assert.ok(staleReport.includes(sha(plan)));
  writeFileSync(review, staleReport);
  refused(plan, env, reviewRefusal, planner);
});

test('offline reverse export requires a matching profile and verified original backup', async (t) => {
  const { forward, reverseEnv, original, env } = await fixture(t);
  refused(forward, { ...reverseEnv, RASTA_PROVINCE_CHANGE_OUTPUT: undefined });
  refused(
    'x'.repeat(4097),
    reverseEnv,
    /^Reverse proposal withheld\. Recheck the proposal and current province backup\.\n$/,
  );
  refused(
    forward,
    { ...reverseEnv, RASTA_PROVINCE_PROFILE: env.RASTA_PROVINCE_PROFILE },
    /^The proposal does not match this deployment selection\.\n$/,
  );
  const invalidBackup = /^Invalid or mismatched current province backup\.\n$/;
  refused(forward, { ...reverseEnv, RASTA_PROVINCE_DUMPS: undefined }, invalidBackup);
  writeFileSync(join(original.directory, original.targets[0] + '.dump'), 'private-synthetic');
  refused(forward, reverseEnv, invalidBackup);
});

test('a changed destination still needs a new review after its manifest is regenerated', async (t) => {
  const { plan, env, destination, review } = await fixture(t);
  const path = join(destination.directory, destination.targets[0] + '.dump');
  const bytes = readFileSync(path);
  bytes[0] ^= 1;
  writeFileSync(path, bytes);
  assert.deepEqual(await createReviewedPreviousProfile(plan, env), {
    error: 'Invalid or mismatched current province backup.',
  });
  refused(plan, env, /^Invalid or mismatched current province backup\.\n$/);
  destination.record();
  assert.deepEqual(await createPreviousProfile(plan, env), { profile: JSON.stringify(previous) });
  refused(plan, env);
  const verify = t.mock.fn(createPreviousProfile);
  assert.ok('error' in (await createReviewedPreviousProfile(plan, env, verify)));
  assert.equal(verify.mock.callCount(), 0);
  writeFileSync(review, companion(plan, destination));
  assert.deepEqual(await createReviewedPreviousProfile(plan, env), {
    profile: JSON.stringify(previous),
  });
  assert.deepEqual(await createReviewedPreviousProfile(plan, env, verify), {
    profile: JSON.stringify(previous),
  });
  assert.equal(verify.mock.callCount(), 1);
  const result = run(plan, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, JSON.stringify(previous) + '\n');
  assert.equal(result.stderr, '');
});

test('a valid substitute plan and original backup cannot reuse the same destination review', async (t) => {
  const { root, plan, report, review, env } = await fixture(t);
  const other = { ...previous, modules: ['parts'] };
  const alternate = await backup(root, 'alternate', other);
  const changed = JSON.stringify({ ...JSON.parse(plan), modules: other.modules });
  env.RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS = alternate.trusted;
  env.RASTA_PROVINCE_ORIGINAL_DUMPS = alternate.directory;
  assert.deepEqual(await createPreviousProfile(changed, env), { profile: JSON.stringify(other) });
  refused(changed, env);
  writeFileSync(review, report.replace(sha(plan), sha(changed)));
  refused(changed, env);
});

test('a destination changed during the original check cannot escape the review', async (t) => {
  const { plan, env, original, destination } = await fixture(t);
  const path = join(destination.directory, destination.targets[0] + '.dump');
  const open = fsPromises.open;
  let changed = false;
  // Use real reads and hashes. Change just the fixture as the planner moves
  // on to the original backup, after it has closed the destination dumps.
  /** @type {typeof fsPromises.open} */
  const observeOpen = (pathToOpen, flags, mode) => {
    if (pathToOpen === original.restore) {
      writeFileSync(path, Buffer.alloc(readFileSync(path).length));
      changed = true;
    }
    return open(pathToOpen, flags, mode);
  };
  const hook = t.mock.method(fsPromises, 'open', observeOpen);
  syncBuiltinESMExports();
  try {
    const result = await createReviewedPreviousProfile(plan, env);
    assert.ok(changed);
    assert.ok('error' in result && result.error.startsWith('Previous profile withheld.'));
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test('changing an already hashed original dump before export withholds the profile', async (t) => {
  const { plan, env, original } = await fixture(t);
  const path = join(original.directory, original.targets[0] + '.dump');
  let changed = false;
  const result = await createReviewedPreviousProfile(plan, env, async (raw, settings) => {
    const checked = await createPreviousProfile(raw, settings);
    if ('profile' in checked) {
      const bytes = readFileSync(path);
      bytes[0] ^= 1;
      writeFileSync(path, bytes);
      changed = true;
    }
    return checked;
  });
  assert.ok(changed);
  assert.ok('error' in result && result.error.startsWith('Previous profile withheld.'));
});

test('a report cannot override the province, the canonical plan or either destination manifest', async (t) => {
  const { plan, env, destination, review, report } = await fixture(t);
  const foreign = { ...active, provinceId: 'other-province' };
  assert.ok(
    'error' in
      (await createReviewedPreviousProfile(plan, {
        ...env,
        RASTA_PROVINCE_PROFILE: JSON.stringify(foreign),
      })),
  );
  const duplicate = plan.replace('{', '{"format":"province-change-v1",');
  writeFileSync(review, companion(duplicate, destination));
  assert.deepEqual(await createReviewedPreviousProfile(duplicate, env), {
    error: 'Invalid province change proposal.',
  });
  writeFileSync(review, report);
  const mismatch = { error: 'Invalid or mismatched current province backup.' };
  writeFileSync(join(destination.trusted, 'dump-manifest.json'), '{}');
  assert.deepEqual(await createReviewedPreviousProfile(plan, env), mismatch);
  destination.record();
  writeFileSync(destination.restore, '{}');
  assert.deepEqual(await createReviewedPreviousProfile(plan, env), mismatch);
});

test('the original backup remains mandatory and independently verified', async (t) => {
  const { plan, env, original } = await fixture(t);
  const error = { error: 'Invalid or mismatched original province backup.' };
  assert.deepEqual(
    await createReviewedPreviousProfile(plan, {
      ...env,
      RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS: undefined,
      RASTA_PROVINCE_ORIGINAL_DUMPS: undefined,
    }),
    error,
  );
  assert.deepEqual(
    await createReviewedPreviousProfile(plan, {
      ...env,
      RASTA_PROVINCE_ORIGINAL_DUMPS: env.RASTA_PROVINCE_DUMPS,
    }),
    error,
  );
  writeFileSync(join(original.directory, original.targets[0] + '.dump'), 'private-synthetic');
  assert.deepEqual(await createReviewedPreviousProfile(plan, env), error);
  refused(plan, env, /^Invalid or mismatched original province backup\.\n$/);
  original.record();
  writeFileSync(original.restore, '{}');
  assert.deepEqual(await createReviewedPreviousProfile(plan, env), error);
});

test('partial, malformed or indirect reviews and non-exact plan bytes fail closed', async (t) => {
  const { root, plan, report, review, env } = await fixture(t);
  const linked = join(root, 'link');
  symlinkSync(review, linked);
  refused(plan, { ...env, RASTA_PROVINCE_REVERSE_REVIEW: linked });
  refused(plan, { ...env, RASTA_PROVINCE_REVERSE_REVIEW: undefined });
  refused(plan, { ...env, RASTA_PROVINCE_REVERSE_REVIEW: join(root, 'missing-review') });
  refused(plan, { ...env, RASTA_PROVINCE_CHANGE_OUTPUT: 'forward' });
  refused(plan + '\n', env);
  refused('x'.repeat(4097), env);
  for (const value of ['', report.slice(0, -1), report + '\nprivate-synthetic', 'x'.repeat(4097)]) {
    writeFileSync(review, value);
    assert.ok('error' in (await createReviewedPreviousProfile(plan, env)));
    refused(plan, env);
  }
  writeFileSync(review, report);
  linkSync(review, join(root, 'hardlink'));
  refused(plan, env);
});
