import { createHash, webcrypto } from 'node:crypto';
import { parseProvinceProfile, provinceServices } from '@rasta/config';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { axe } from 'jest-axe';
import { ProvinceBackup } from './ProvinceBackup';
import { MAX_LIST_BYTES, restoreDumpEntries, verifyDumpSet } from './province-backup';
import { inspectDrill, inspectDrillDetails, inspectStandaloneRollback } from './province-drill';

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const profile = parseProvinceProfile({
  provinceId: 'آزمایش',
  modules: ['parts', 'procurement', 'rfq'],
});
const source = hash(JSON.stringify([profile.provinceId, [...profile.modules].sort()]));
const services = [...provinceServices(profile)]
  .sort()
  .map((service) => ({ service, label: service }));
const databases = services.map(({ service }) => 'rasta_' + service.replaceAll('-', '_'));
const dumps = databases.map((database) => ({
  database,
  bytes: Buffer.byteLength(database),
  sha256: hash(database),
}));
const manifest = JSON.stringify({ profileDigest: source, dumps }, null, 2) + '\n';
const revision = 'f'.repeat(40);
const targetDigest = hash(
  JSON.stringify([profile.provinceId, [...profile.modules, 'rewards'].sort()]),
);
const candidate = {
  pin: hash('candidate'),
  profileDigest: targetDigest,
  revision,
};
const previous = {
  pin: hash('previous'),
  profileDigest: source,
  revision,
  databases,
  dumpManifestSha256: hash(manifest),
};
const recovery = { ...previous, rejected: candidate };
const requiredRestores = services.map(({ service }, index) => ({
  service,
  database: databases[index],
}));
const restartRecommendation = { scope: 'isolated-rehearsal', slot: 'previous', requiredRestores };
// province-restore-drill.mjs spreads the rollback result under report.province.
const restored = {
  databases,
  restored: 'previous',
  enabled: [
    '/v1/orders',
    '/v1/demand-requests',
    '/v1/aggregations',
    '/v1/rfqs',
    '/v1/rfqs/R1/quotations/mine',
  ],
  disabled: ['/v1/rewards/me', '/v1/warehouses', '/v1/insurance-policies'],
  recovery,
  restartRecommendation,
};
const province = { ...restored, candidateStatus: 200, failedRoute: '/v1/rewards/me' };
const exposed = { ...restored, candidateStatus: 200, failedRoute: '/v1/warehouses' };
const unhealthy = { ...restored, candidateStatus: 503 };
const planned = {
  ...restored,
  candidateStatus: 200,
  recovery: { ...previous, replaced: candidate },
};
const mixed = { ...planned.recovery, rejected: candidate };
const report = {
  project: 'restore-drill-0123456789abcdef',
  temporary: '/private/operator-directory/rasta-restore-drill-ABC123',
  recoveryId: 'b'.repeat(32),
  version: 5,
  signals: [],
  startedAt: '2026-01-01T10:00:00.000Z',
  passed: true,
  fixture: 'synthetic provincial tenant markers',
  databases: [],
  cleanup: { passed: true },
  temporaryIdentity: { dev: '1', ino: '2', kind: 'directory', birth: '3' },
  processGroups: [],
  province,
  finishedAt: '2026-01-01T10:02:00.000Z',
  interrupted: false,
};
const writeReport = (evidence: unknown): string =>
  JSON.stringify({ ...report, province: evidence }, null, 2) + '\n';
const raw = writeReport(province);
const check = (text: string) => inspectDrill(text, hash(manifest), source, services);
const withProvince = (changes: Partial<typeof province>) =>
  writeReport({ ...province, ...changes });

const checkpoint = {
  ...report,
  passed: false,
  finishedAt: undefined,
  interrupted: undefined,
  cleanup: { passed: false },
  province: undefined,
  provinceCheck: { phase: 'archive restore', database: databases[0] },
};
const interrupted = {
  ...report,
  passed: false,
  interrupted: true,
  signals: [{ signal: 'SIGTERM', duringCleanup: true }],
  province: { ...province, restartRecommendation: undefined },
  provinceFailure: { phase: 'cleanup', steps: ['private instruction <b>restart now</b>'] },
};

const boundFailure = {
  ...interrupted,
  province: undefined,
  provinceInputs: { ...previous, action: 'misrouted', candidate },
  provinceFailure: {
    ...interrupted.provinceFailure,
    phase: 'archive restore',
    database: databases[1],
  },
};
const earlyFailure = {
  ...boundFailure,
  interrupted: false,
  signals: [],
  provinceInputs: { ...boundFailure.provinceInputs, databases: databases.slice(0, 2) },
};
const rollbackFailure = {
  ...boundFailure,
  interrupted: false,
  signals: [],
  provinceFailure: { ...interrupted.provinceFailure, phase: 'rollback verification' },
};
const recoveryFailure = {
  ...rollbackFailure,
  provinceInputs: undefined,
  provinceRecoveryInputs: rollbackFailure.provinceInputs,
  provinceFailure: { ...interrupted.provinceFailure, phase: 'recovery verification' },
};
const later = {
  ...report,
  project: 'restore-drill-1234567890abcdef',
  recoveryId: 'c'.repeat(32),
  startedAt: report.finishedAt,
  finishedAt: '2026-01-01T10:06:00.000Z',
};
const thirdRun = {
  ...later,
  project: 'restore-drill-234567890abcdef0',
  recoveryId: 'd'.repeat(32),
  startedAt: later.finishedAt,
  finishedAt: '2026-01-01T10:09:00.000Z',
};
const coverageGap = { ...report, province: { ...province, databases: databases.slice(1) } };

it('offers only the trusted service for a bound database failure after complete cleanup', () => {
  const inspect = (value: unknown) =>
    inspectDrillDetails(JSON.stringify(value), hash(manifest), source, services);
  const action = {
    kind: 'unfinished',
    recheck: { target: services[1], accepts: expect.any(Function) },
  };
  expect(inspect(boundFailure)).toEqual(action);
  expect(
    inspect({ ...boundFailure, province: interrupted.province, provinceInputs: undefined }),
  ).toEqual(action);
  const inputs = boundFailure.provinceInputs;
  for (const changes of [
    { provinceInputs: undefined },
    { province: interrupted.province },
    { provinceInputs: { ...inputs, candidate: undefined } },
    { provinceInputs: { ...inputs, dumpManifestSha256: hash(manifest + ' ') } },
    { provinceInputs: { ...inputs, profileDigest: hash('other') } },
    { provinceInputs: { ...inputs, databases: databases.slice(1) } },
    { provinceInputs: { ...inputs, databases: [...databases, databases[0]] } },
    { provinceInputs: { ...inputs, action: 'unknown' } },
    { provinceInputs: { ...inputs, candidate: { ...candidate, revision: '1'.repeat(40) } } },
    { provinceFailure: { ...boundFailure.provinceFailure, database: 'private' } },
    { provinceFailure: { ...boundFailure.provinceFailure, database: undefined } },
    { provinceFailure: { ...boundFailure.provinceFailure, phase: 'cleanup' } },
    { provinceFailure: { ...boundFailure.provinceFailure, phase: 'archive restore ' } },
    { cleanup: { passed: false } },
    { cleanup: { passed: true, orphanRetry: { retried: [123], remaining: [123] } } },
    { processGroups: [123] },
    { orphanProcessGroups: [123] },
    { reportWriteFailures: ['private'] },
    { ...checkpoint, provinceFailure: undefined },
  ]) {
    expect(inspect({ ...boundFailure, ...changes })).not.toHaveProperty('recheck');
  }
});

it('allows a named early stop only through the failed database in the active service order', () => {
  const inspect = (changes: object) =>
    inspectDrillDetails(
      JSON.stringify({ ...earlyFailure, ...changes }),
      hash(manifest),
      source,
      services,
    );
  const { provinceInputs, provinceFailure } = earlyFailure;
  for (const index of [0, 1]) {
    const prefix = databases.slice(0, index + 1);
    const failure = { ...provinceFailure, database: databases[index] };
    const action = {
      kind: 'unfinished',
      unreportedDatabases: databases.length - prefix.length,
      recheck: { target: services[index], accepts: expect.any(Function) },
    };
    expect(
      inspect({
        provinceFailure: failure,
        provinceInputs: { ...provinceInputs, databases: prefix },
      }),
    ).toEqual(action);
    expect(
      inspect({
        provinceFailure: failure,
        provinceInputs: undefined,
        province: { ...interrupted.province, databases: prefix },
      }),
    ).toEqual(action);
  }
  for (const changes of [
    { project: undefined },
    { recoveryId: 'invalid' },
    { cleanup: { passed: false } },
    { provinceFailure: { ...provinceFailure, phase: 'rollback verification' } },
    { provinceFailure: { ...provinceFailure, database: 'foreign' } },
    { provinceInputs: { ...provinceInputs, dumpManifestSha256: hash('other') } },
    { provinceInputs: { ...provinceInputs, profileDigest: hash('other') } },
    { provinceInputs: { ...provinceInputs, candidate: { ...candidate, pin: previous.pin } } },
    ...[
      [],
      [databases[0]],
      [databases[1]],
      [databases[1], databases[0]],
      [databases[0], databases[1], databases[2]],
      [databases[1], databases[1]],
      ['foreign', databases[1]],
    ].map((list) => ({ provinceInputs: { ...provinceInputs, databases: list } })),
  ]) {
    expect(inspect(changes)).not.toHaveProperty('recheck');
  }
});

it('requires a clean rollback stop with complete private inputs and no claimed readback', () => {
  const { provinceInputs, provinceFailure } = rollbackFailure;
  const inspect = (changes: unknown) =>
    inspectDrillDetails(JSON.stringify(changes), hash(manifest), source, services);
  expect(inspect(rollbackFailure)).toEqual({
    kind: 'unfinished',
    recheck: { target: null, accepts: expect.any(Function) },
  });
  for (const changes of [
    { provinceInputs: undefined },
    { provinceInputs: undefined, province: interrupted.province },
    { province: interrupted.province },
    { provinceInputs: { ...provinceInputs, candidate: undefined } },
    { provinceInputs: { ...provinceInputs, pin: candidate.pin } },
    { provinceInputs: { ...provinceInputs, databases: databases.slice(1) } },
    { provinceInputs: { ...provinceInputs, action: undefined } },
    { provinceInputs: { ...provinceInputs, dumpManifestSha256: hash('other') } },
    { provinceInputs: { ...provinceInputs, profileDigest: hash('other') } },
    { provinceFailure: { ...provinceFailure, phase: 'recovery verification' } },
    { provinceFailure: { ...provinceFailure, phase: 'cleanup' } },
    { provinceFailure: { ...provinceFailure, database: databases[0] } },
    { provinceFailure: { ...provinceFailure, steps: [] } },
    { project: undefined },
    { recoveryId: undefined },
    { finishedAt: undefined },
    { interrupted: true, signals: interrupted.signals },
    { interrupted: true, signals: [{ signal: 'SIGTERM', duringCleanup: false }] },
    { signals: interrupted.signals },
    { cleanup: { passed: false } },
    { cleanup: { passed: true, orphanRetry: { retried: [123], remaining: [123] } } },
    { processGroups: [123] },
    { orphanProcessGroups: [123] },
    { reportWriteFailures: ['private'] },
    { ...checkpoint, provinceFailure: undefined },
  ]) {
    expect(inspect({ ...rollbackFailure, ...changes })).not.toHaveProperty('recheck');
  }
});

it('binds only a final, clean recovery verification stop with complete reviewed inputs', () => {
  const { provinceRecoveryInputs, provinceFailure } = recoveryFailure;
  const inspect = (changes: unknown) =>
    inspectDrillDetails(JSON.stringify(changes), hash(manifest), source, services);
  expect(inspect(recoveryFailure)).toEqual({
    kind: 'unfinished',
    stoppedAtRecovery: true,
    recheck: { target: null, accepts: expect.any(Function) },
  });
  for (const changes of [
    { provinceRecoveryInputs: undefined },
    { provinceInputs: rollbackFailure.provinceInputs },
    { province: interrupted.province },
    { provinceFailure: rollbackFailure.provinceFailure },
    { provinceFailure: boundFailure.provinceFailure },
    { provinceFailure: { ...provinceFailure, database: databases[0] } },
    { provinceFailure: { ...provinceFailure, steps: [] } },
    { project: undefined },
    { recoveryId: 'invalid' },
    { finishedAt: undefined },
    { interrupted: true, signals: interrupted.signals },
    { cleanup: { passed: false } },
    { cleanup: { passed: true, leftovers: ['volume'] } },
    { cleanup: { passed: true, orphanRetry: { retried: [123], remaining: [123] } } },
    { processGroups: [123] },
    { orphanProcessGroups: [123] },
    { reportWriteFailures: ['private'] },
    ...[
      { databases: databases.slice(1) },
      { databases: [...databases, databases[0]] },
      { databases: [...databases.slice(1), 'other'] },
      { candidate: undefined },
      { candidate: { ...candidate, revision: '1'.repeat(40) } },
      { action: undefined },
      { profileDigest: hash('other') },
      { dumpManifestSha256: hash('other') },
    ].map((change) => ({ provinceRecoveryInputs: { ...provinceRecoveryInputs, ...change } })),
  ]) {
    const result = inspect({ ...recoveryFailure, ...changes });
    expect(result).not.toHaveProperty('recheck');
    expect(result).not.toHaveProperty('comparePreviousPin');
  }
  expect(inspect({ ...checkpoint, provinceRecoveryInputs }).kind).toBe('unverified');
  expect(inspect({ ...report, provinceRecoveryInputs }).kind).toBe('unverified');
});

it.each([
  { reason: boundFailure.provinceFailure.phase, attempt: boundFailure, kind: 'unfinished' },
  { reason: 'an early database failure', attempt: earlyFailure, kind: 'unfinished' },
  { reason: rollbackFailure.provinceFailure.phase, attempt: rollbackFailure, kind: 'unfinished' },
  { reason: recoveryFailure.provinceFailure.phase, attempt: recoveryFailure, kind: 'unfinished' },
  { reason: interrupted.provinceFailure.phase, attempt: interrupted, kind: 'unfinished' },
  { reason: 'missing database checks', attempt: coverageGap, kind: 'incomplete' },
])(
  'binds a later complete replacement after $reason to the same inputs and rollback scenario',
  ({ attempt, kind }) => {
    const result = inspectDrillDetails(JSON.stringify(attempt), hash(manifest), source, services);
    expect(result.kind).toBe(kind);
    if (!('recheck' in result) || !result.recheck) throw new Error('Missing drill recheck');
    const replacement = (changes: unknown) =>
      inspectDrillDetails(
        JSON.stringify(changes),
        hash(manifest),
        source,
        services,
        result.recheck,
      );
    expect(replacement(later).kind).toBe('misrouted');
    for (const other of [
      report,
      { ...later, startedAt: report.startedAt },
      { ...later, project: report.project },
      { ...later, recoveryId: report.recoveryId },
      { ...later, recoveryId: undefined },
      { ...later, project: undefined },
      { ...later, recoveryId: undefined, project: undefined },
      { ...later, project: 'invalid' },
      { ...later, recoveryId: 'invalid' },
      { ...later, province: planned },
      { ...later, province: unhealthy },
      { ...later, province: exposed },
      { ...later, cleanup: { passed: false } },
      { ...later, interrupted: true, signals: interrupted.signals },
      { ...later, province: { ...province, databases: databases.slice(1) } },
      { ...later, province: { ...province, restartRecommendation: undefined } },
      { ...later, processGroups: [123] },
      { ...later, provinceInputs: boundFailure.provinceInputs },
      ...[
        { pin: hash('other') },
        { dumpManifestSha256: hash('other') },
        { rejected: { ...candidate, pin: hash('other') } },
        { rejected: { ...candidate, profileDigest: hash('other') } },
        { revision: '1'.repeat(40), rejected: { ...candidate, revision: '1'.repeat(40) } },
      ].map((changes) => ({
        ...later,
        province: { ...province, recovery: { ...recovery, ...changes } },
      })),
    ]) {
      expect(replacement(other)).not.toHaveProperty('compareCandidateProfileDigest');
    }
  },
);

it('keeps the full-set requirement and rejects reused identifiers across successive stops', () => {
  const first = inspectDrillDetails(
    JSON.stringify(rollbackFailure),
    hash(manifest),
    source,
    services,
  );
  if (first.kind !== 'unfinished' || !first.recheck) throw new Error('Missing rollback recheck');
  const second = inspectDrillDetails(
    JSON.stringify({
      ...later,
      passed: false,
      province: undefined,
      provinceInputs: boundFailure.provinceInputs,
      provinceFailure: boundFailure.provinceFailure,
    }),
    hash(manifest),
    source,
    services,
    first.recheck,
  );
  if (second.kind !== 'unfinished' || !second.recheck) throw new Error('Missing second recheck');
  expect(second.recheck.target).toBeNull();
  const inspect = (changes: Partial<typeof thirdRun>) =>
    inspectDrillDetails(
      JSON.stringify({ ...thirdRun, ...changes }),
      hash(manifest),
      source,
      services,
      second.recheck,
    );
  expect(inspect({ project: report.project }).kind).toBe('mismatch');
  expect(inspect({ recoveryId: report.recoveryId }).kind).toBe('mismatch');
  expect(inspect({ project: 'other' }).kind).toBe('mismatch');
  expect(inspect({ recoveryId: 'other' }).kind).toBe('mismatch');
  expect(inspect({}).kind).toBe('misrouted');
});

it('offers only a full recheck after a cleanup interruption with complete rollback readback', () => {
  for (const evidence of [province, planned, unhealthy, exposed]) {
    const attempt = {
      ...interrupted,
      province: { ...evidence, restartRecommendation: undefined },
    };
    const result = inspectDrillDetails(JSON.stringify(attempt), hash(manifest), source, services);
    expect(result).toEqual({
      kind: 'unfinished',
      interruptedDuringCleanup: true,
      recheck: { target: null, accepts: expect.any(Function) },
    });
    if (result.kind !== 'unfinished' || !result.recheck) throw new Error('Missing drill recheck');
    const replacement = inspectDrillDetails(
      JSON.stringify({ ...later, province: evidence }),
      hash(manifest),
      source,
      services,
      result.recheck,
    );
    expect(replacement).toHaveProperty('comparePreviousPin');
  }
});

it('requires an unambiguous cleanup interruption, both run IDs and a proven clean exit', () => {
  const { province: readback, provinceFailure } = interrupted;
  const early = { signal: 'SIGINT', duringCleanup: false };
  for (const changes of [
    { signals: [early] },
    { signals: [...interrupted.signals, early] },
    { signals: [] },
    { interrupted: false, signals: [] },
    { provinceFailure: rollbackFailure.provinceFailure },
    { provinceFailure: { ...provinceFailure, database: databases[0] } },
    { province: undefined },
    { province: undefined, provinceInputs: rollbackFailure.provinceInputs },
    { provinceInputs: rollbackFailure.provinceInputs },
    { province: { ...readback, databases: databases.slice(1) } },
    { province: { ...readback, recovery: { ...recovery, databases: databases.slice(1) } } },
    { project: 'invalid' },
    { recoveryId: undefined },
    { finishedAt: undefined },
    { error: { message: 'private' } },
    { cleanup: { passed: false } },
    { cleanup: { passed: true, foreign: true } },
    { cleanup: { passed: true, orphanRetry: { retried: [123], remaining: [123] } } },
    { processGroups: [123] },
    { orphanProcessGroups: [123] },
    { reportWriteFailures: ['private'] },
  ]) {
    const result = inspectDrillDetails(
      JSON.stringify({ ...interrupted, ...changes }),
      hash(manifest),
      source,
      services,
    );
    expect(result).not.toHaveProperty('recheck');
    expect(result).not.toHaveProperty('comparePreviousPin');
  }
});

it('recognizes checkpoints and unsuccessful finals without releasing recovery or build checks', () => {
  for (const evidence of [
    checkpoint,
    { ...interrupted, cleanup: { passed: false } },
    { ...interrupted, province: undefined, cleanup: { passed: false } },
    { ...interrupted, interrupted: false, signals: [], cleanup: { passed: false } },
  ]) {
    expect(inspectDrillDetails(JSON.stringify(evidence), hash(manifest), source, services)).toEqual(
      {
        kind: 'unfinished',
      },
    );
  }
});

it('keeps malformed and conflicting evidence distinct from unfinished drills', () => {
  for (const evidence of [
    { ...checkpoint, version: 4 },
    { ...checkpoint, fixture: 'unrelated' },
    { ...checkpoint, provinceCheck: undefined },
    { ...checkpoint, provinceCheck: { phase: ' ' } },
    { ...checkpoint, finishedAt: report.finishedAt },
    { ...checkpoint, cleanup: { passed: true } },
    { ...interrupted, provinceCheck: checkpoint.provinceCheck },
    { ...interrupted, provinceFailure: { phase: 'cleanup', steps: [123] } },
    { ...interrupted, interrupted: false },
    { ...interrupted, finishedAt: '2025-12-30T00:00:00.000Z' },
    { ...interrupted, province },
    { ...interrupted, restartRecommendation },
    { ...interrupted, recovery },
    { ...interrupted, province: { recovery } },
  ]) {
    expect(check(JSON.stringify(evidence))).toBe('unverified');
  }
  expect(
    check(JSON.stringify(checkpoint).replace('"passed":false', '"passed":true,"passed":false')),
  ).toBe('unverified');
});

it.each([
  { kind: 'misrouted', evidence: province },
  { kind: 'exposed', evidence: exposed },
  { kind: '503', evidence: unhealthy },
  { kind: 'planned', evidence: planned },
])('compares each pin only with its own build for a verified $kind drill', ({ evidence, kind }) => {
  const result = inspectDrillDetails(writeReport(evidence), hash(manifest), source, services);
  expect(result.kind).toBe(kind);
  if (!('comparePreviousPin' in result)) throw new Error('Missing previous build comparison');
  expect(result.comparePreviousPin(recovery.pin)).toBe('match');
  expect(result.comparePreviousPin(candidate.pin)).toBe('mismatch');
  expect(result.comparePreviousPin(hash('same revision, different artifact'))).toBe('mismatch');
  expect(result.comparePreviousPin(revision)).toBe('invalid');
  expect(result.compareCandidatePin(candidate.pin)).toBe('match');
  expect(result.compareCandidatePin(previous.pin)).toBe('mismatch');
  expect(result.compareCandidatePin(hash('same revision, different artifact'))).toBe('mismatch');
  expect(result.compareCandidateProfileDigest(targetDigest)).toBe('match');
  for (const other of [source, candidate.pin, previous.pin, hash('another target')]) {
    expect(result.compareCandidateProfileDigest(other)).toBe('mismatch');
  }
  for (const invalid of [
    revision,
    candidate.pin.toUpperCase(),
    candidate.pin.slice(1),
    candidate.pin + '0',
    ' ' + candidate.pin,
    candidate.pin + '\n',
  ]) {
    expect(result.compareCandidatePin(invalid)).toBe('invalid');
    expect(result.compareCandidateProfileDigest(invalid)).toBe('invalid');
  }
  expect(JSON.stringify(result)).not.toContain(recovery.pin);
  expect(JSON.stringify(result)).not.toContain(candidate.pin);
  expect(JSON.stringify(result)).not.toContain(candidate.profileDigest);
});

it.each([
  { kind: 'rejection', evidence: province },
  { kind: 'planned rollback', evidence: planned },
])('withholds pin and profile checks for a $kind until all evidence passes', ({ evidence }) => {
  const text = writeReport(evidence);
  const inspect = (raw: string, digest = hash(manifest), profile = source) =>
    inspectDrillDetails(raw, digest, profile, services);
  for (const result of [
    inspect(text, hash(manifest.trimEnd())),
    inspect(text, hash(manifest), hash('other profile')),
    inspect(text.replace(previous.pin, revision)),
    inspect(text.replace(candidate.pin, candidate.pin.toUpperCase())),
    inspect(text.replace(candidate.pin, previous.pin)),
    inspect(text.replace(candidate.profileDigest, source)),
    inspect(text.replace(candidate.profileDigest, candidate.profileDigest.toUpperCase())),
    inspect(JSON.stringify({ ...report, province: evidence, cleanup: { passed: false } })),
    inspect(writeReport({ ...evidence, databases: [] })),
    inspect(writeReport({ ...evidence, recovery: { ...evidence.recovery, databases: [] } })),
    inspect(
      writeReport({
        ...evidence,
        restartRecommendation: { ...restartRecommendation, requiredRestores: [] },
      }),
    ),
  ]) {
    expect(result).not.toHaveProperty('comparePreviousPin');
    expect(result).not.toHaveProperty('compareCandidatePin');
    expect(result).not.toHaveProperty('compareCandidateProfileDigest');
  }
});

it('offers only a private manifest comparison for a local drill with a different backup', () => {
  const inspect = (text: string) =>
    inspectDrillDetails(text, hash(manifest.trimEnd()), source, services);
  const result = inspect(raw);
  expect(result.kind).toBe('mismatch');
  if (result.kind !== 'mismatch') return;
  expect(result.compareManifest?.(hash(manifest))).toBe('match');
  expect(result.compareManifest?.(hash(manifest.trimEnd()))).toBe('mismatch');
  expect(result.compareManifest?.('')).toBe('invalid');
  expect(JSON.stringify(result)).toBe(JSON.stringify({ kind: 'mismatch' }));
  for (const text of [
    raw.replace(source, hash('foreign')),
    raw.replace(candidate.pin, previous.pin),
    withProvince({ databases: [...databases, 'foreign'] }),
  ]) {
    expect(inspect(text)).not.toHaveProperty('compareManifest');
  }
});

it('checks the restored build against the active profile and distinguishes the rejected build', () => {
  expect(check(raw)).toBe('misrouted');
  for (const change of [
    { ...candidate, rejected: { pin: recovery.pin, profileDigest: source, revision } },
    { rejected: { ...candidate, profileDigest: source } },
    { rejected: { ...candidate, revision: 'a'.repeat(40) } },
    { pin: candidate.pin },
    { dumpManifestSha256: hash('another dump list') },
  ]) {
    expect(check(withProvince({ recovery: { ...recovery, ...change } }))).toBe('mismatch');
  }
  expect(inspectDrill(raw, hash(manifest), hash('new profile'), services)).toBe('mismatch');
});

it('requires a distinct, well-formed replaced build from the same revision', () => {
  const withReplacement = (replaced: unknown) =>
    check(writeReport({ ...planned, recovery: { ...previous, replaced } }));
  for (const invalid of [
    undefined,
    null,
    { ...candidate, pin: revision },
    { ...candidate, profileDigest: '' },
  ]) {
    expect(withReplacement(invalid)).toBe('unverified');
  }
  for (const change of [
    { pin: previous.pin },
    { profileDigest: source },
    { revision: 'a'.repeat(40) },
  ]) {
    expect(withReplacement({ ...candidate, ...change })).toBe('mismatch');
  }
});

it('rejects contradictions between candidate health, failed route and restored routes', () => {
  for (const invalid of [
    { ...planned, recovery: mixed },
    { ...province, recovery: mixed },
    { ...unhealthy, recovery: mixed },
    { ...planned, candidateStatus: 503 },
    { ...planned, failedRoute: province.failedRoute },
    { ...planned, failedRoute: exposed.failedRoute },
    { ...planned, failedRoute: null },
    { ...planned, failedCheck: 'payment' },
    { ...unhealthy, failedRoute: province.failedRoute },
    { ...unhealthy, failedRoute: exposed.failedRoute },
    { ...unhealthy, failedRoute: null },
    { ...restored, candidateStatus: 200 },
    { ...exposed, candidateStatus: 502 },
    { ...exposed, failedRoute: '/v1/insurance-policies' },
    { ...exposed, failedRoute: '/v1/warehouses/other' },
    { ...exposed, disabled: restored.disabled.filter((route) => route !== exposed.failedRoute) },
    { ...unhealthy, enabled: [...restored.enabled, exposed.failedRoute] },
  ]) {
    expect(check(writeReport(invalid))).toBe('unverified');
  }
});

it.each([unhealthy, exposed])(
  'binds candidate status $candidateStatus to both builds and the exact dump',
  (evidence) => {
    for (const invalid of [
      { ...recovery, dumpManifestSha256: recovery.dumpManifestSha256.slice(1) },
      { ...recovery, profileDigest: source.toUpperCase() },
      { ...recovery, rejected: { ...candidate, pin: 'z'.repeat(64) } },
      { ...recovery, rejected: { ...candidate, profileDigest: '' } },
    ]) {
      expect(check(writeReport({ ...evidence, recovery: invalid }))).toBe('unverified');
    }
    expect(inspectDrill(writeReport(evidence), hash('other'), source, services)).toBe('mismatch');
    expect(
      inspectDrill(writeReport(evidence), hash(manifest), candidate.profileDigest, services),
    ).toBe('mismatch');
  },
);

it('accepts a completed cleanup retry and rejects unfinished or conflicting cleanup evidence', () => {
  const orphanRetry = { retried: [42], remaining: [] };
  const final = {
    ...report,
    province: exposed,
    orphanProcessGroups: [],
    cleanup: { passed: true, orphanRetry },
  };
  expect(check(JSON.stringify(final))).toBe('exposed');
  for (const change of [
    { cleanup: undefined },
    { cleanup: { passed: true, foreign: true } },
    { cleanup: { passed: true, leftovers: ['volume'] } },
    { cleanup: { passed: true, unverified: ['network'] } },
    { cleanup: { passed: true, orphanRetry: { ...orphanRetry, remaining: [42] } } },
    { processGroups: [42] },
    { orphanProcessGroups: [42] },
    { provinceCheck: { phase: 'cleanup' } },
    { provinceFailure: { phase: 'cleanup' } },
    { province: { ...exposed, restartRecommendation: undefined } },
    {
      province: {
        ...exposed,
        restartRecommendation: { ...restartRecommendation, slot: 'candidate' },
      },
    },
    {
      province: {
        ...unhealthy,
        restartRecommendation: { ...restartRecommendation, scope: 'live' },
      },
    },
  ]) {
    expect(check(JSON.stringify({ ...final, ...change }))).toBe('unverified');
  }
});

it('requires complete, unique coverage in the database lists and isolated restart recommendation', () => {
  const missing = databases.slice(1);
  expect(check(withProvince({ databases: missing }))).toBe('incomplete');
  expect(check(withProvince({ recovery: { ...recovery, databases: missing } }))).toBe('incomplete');
  expect(check(withProvince({ databases: [...databases].reverse() }))).toBe('misrouted');
  const withRestores = (rows: typeof requiredRestores) =>
    check(
      withProvince({ restartRecommendation: { ...restartRecommendation, requiredRestores: rows } }),
    );
  expect(withRestores(requiredRestores.slice(1))).toBe('incomplete');
  expect(withRestores([...requiredRestores, requiredRestores[0]])).toBe('mismatch');
  const [first, second, ...rest] = requiredRestores;
  expect(
    withRestores([
      { ...first, database: second.database },
      { ...second, database: first.database },
      ...rest,
    ]),
  ).toBe('mismatch');
  for (const extra of ['unexpected', databases[0]]) {
    expect(
      check(withProvince({ recovery: { ...recovery, databases: [...databases, extra] } })),
    ).toBe('mismatch');
  }
  const limited = services.filter(({ service }) => service !== 'procurement');
  const subset = databases.filter((db) => db !== 'rasta_procurement');
  const partial = withProvince({
    databases: subset,
    recovery: { ...recovery, databases: subset },
    restartRecommendation: {
      ...restartRecommendation,
      requiredRestores: requiredRestores.filter(({ service }) => service !== 'procurement'),
    },
  });
  expect(inspectDrill(partial, hash(manifest), source, limited)).toBe('incomplete');
});

it('offers a full-set recheck only for an identified run with all transaction owners', () => {
  const inspect = (attempt: unknown) =>
    inspectDrillDetails(JSON.stringify(attempt), hash(manifest), source, services);
  for (const change of [
    { databases: [] },
    { recovery: { ...planned.recovery, databases: databases.slice(1) } },
    { restartRecommendation: { ...restartRecommendation, requiredRestores: [] } },
  ]) {
    expect(inspect({ ...report, province: { ...planned, ...change } })).toMatchObject({
      kind: 'incomplete',
      recheck: { target: null, accepts: expect.any(Function) },
    });
  }
  for (const change of [
    { project: undefined },
    { project: 'untrusted' },
    { recoveryId: undefined },
    { recoveryId: 'untrusted' },
    { cleanup: { passed: false } },
    { interrupted: true, signals: interrupted.signals },
  ]) {
    expect(inspect({ ...coverageGap, ...change })).not.toHaveProperty('recheck');
  }
  for (const owner of ['marketplace', 'procurement', 'economic']) {
    const active = services.filter(({ service }) => service !== owner);
    const required = requiredRestores.filter(({ service }) => service !== owner);
    const subset = required.map(({ database }) => database);
    const partial = withProvince({
      databases: subset.slice(1),
      recovery: { ...recovery, databases: subset },
      restartRecommendation: { ...restartRecommendation, requiredRestores: required },
    });
    const result = inspectDrillDetails(partial, hash(manifest), source, active);
    expect(result).toMatchObject({ kind: 'incomplete', missingOwners: [owner] });
    expect(result).not.toHaveProperty('recheck');
    expect(result).not.toHaveProperty('comparePreviousPin');
  }
});

it('rejects conflicting standalone outcomes alongside a versioned drill', () => {
  for (const change of [
    { mode: 'offline-recovery' },
    { scenario: '503' },
    { candidateStatus: 503 },
    { failedRoute: province.failedRoute },
    { failedCheck: 'payment' },
    { restored: 'candidate' },
    { recovery },
    { restartRecommendation: { ...restartRecommendation, slot: 'candidate' } },
  ]) {
    expect(check(JSON.stringify({ ...report, province: planned, ...change }))).toBe('unverified');
  }
  expect(check(JSON.stringify({ ...report, recovery: planned.recovery }))).toBe('unverified');
});

it('never accepts a partial run, summary, legacy drill or ambiguous JSON as matching evidence', () => {
  for (const change of [
    { passed: false },
    { version: 4 },
    { fixture: 'unrelated' },
    { finishedAt: undefined },
    { finishedAt: '2025-12-30T00:00:00.000Z' },
    { cleanup: { passed: false } },
    { interrupted: true },
    { signals: [{ signal: 'SIGTERM' }] },
    { reportWriteFailures: ['write'] },
    { province: { databases } },
  ]) {
    expect(check(JSON.stringify({ ...report, ...change }))).toBe('unverified');
  }
  for (const text of [
    'not-json',
    JSON.stringify({ passed: true, databases: databases.length, cleanup: report.cleanup }),
    JSON.stringify({ scenario: '503', restored: 'previous', candidateStatus: 503 }),
    JSON.stringify({
      ...planned,
      databases: undefined,
      mode: 'offline-rollback',
      scenario: 'good',
      recheckedTenants: 2,
    }),
    withProvince({ restored: 'candidate' }),
    withProvince({ enabled: [] }),
    raw.replace('"pin":', '"p\\u0069n":"shadow","pin":'),
    raw.replace(recovery.pin, 'malformed'),
    raw + ' '.repeat(MAX_LIST_BYTES),
  ]) {
    expect(check(text)).toBe('unverified');
  }
});

const file = (text: string) => ({
  size: Buffer.byteLength(text),
  text: async () => text,
  name: 'sensitive-filename.json',
});
const retryableFile = (text: string) => ({
  ...file(text),
  text: jest.fn(async () => text).mockRejectedValueOnce(new Error('private-read-error')),
});
const select = (input: HTMLElement, ...files: unknown[]): void => {
  fireEvent.change(input, { target: { files } });
};
const files = databases.map((db) => new File([db], db + '.dump'));
const setPicker = 'انتخاب مجموعهٔ پشتیبان';
const verifySet = async (): Promise<void> => {
  select(screen.getByLabelText(setPicker), ...[...files].reverse());
  expect(await screen.findByText(/یکپارچگی مجموعه نسبت به فهرست پشتیبان تأیید شد/)).toBeVisible();
};
const reportLabel = 'انتخاب گزارش تمرین';
const retryDrill = { name: 'تلاش دوباره برای خواندن گزارش تمرین' };
const targetLabel = 'انتخاب فایل تطبیق مقصد';
const profileFileLabel = 'انتخاب فایل نمایهٔ پیشنهادی';
const previousFileLabel = 'انتخاب فایل چکیدهٔ ساخت قبلی';
const replacedFileLabel = 'انتخاب فایل چکیدهٔ ساخت جایگزین‌شده';
const rejectedFileLabel = 'انتخاب فایل چکیدهٔ ساخت ردشده';
const digestFile = (pin: string): File => new File([pin + '\n'], 'private-build.sha256');
const targetEvidence = {
  format: 'province-change-evidence-v1',
  targetDigest,
  modules: [...profile.modules, 'rewards'].sort(),
};
const candidateProfile = {
  modules: [...targetEvidence.modules].reverse(),
  provinceId: profile.provinceId,
};
const profileFile = (value: unknown = candidateProfile): File =>
  new File([JSON.stringify(value, null, 2) + '\n'], 'private-candidate.json');
const sourceLabel = 'انتخاب فایل نمایهٔ مبدأ';
const retrySource = { name: 'تلاش دوباره برای خواندن فایل نمایهٔ مبدأ' };
const sourceMatched = /نمایهٔ مبدأ با محدودهٔ مجاز و فهرست پشتیبان هم‌خوان است/;
const sourceMismatch = /نمایهٔ مبدأ با محدودهٔ مجاز و فهرست پشتیبان هم‌خوان نیست/;
const sourceProfileText =
  JSON.stringify({ ...profile, modules: [...profile.modules].reverse() }, null, 2) + '\n';
const sourceReference = (backup: string, raw = sourceProfileText): string =>
  hash(JSON.stringify(['rasta-backup-source-profile-v1', hash(backup), raw]));
const sourceFile = (raw = sourceProfileText): File => new File([raw], 'private-source.json');
const verifySource = async (raw = sourceProfileText): Promise<void> => {
  const selected = sourceFile(raw);
  const read = jest.spyOn(selected, 'slice');
  select(screen.getByLabelText(sourceLabel), selected);
  expect(await screen.findByText(sourceMatched)).toBeVisible();
  expect(read).toHaveBeenCalledTimes(1);
};
const matching = /ساخت پیشنهادی به‌دلیل خطای مسیر پاداش رد شد و ساخت قبلی بازگردانده شد/;
const plannedRollback = /بازگشت برنامه‌ریزی‌شده/;
const expectedPin = 'شناسهٔ مورد انتظار ساخت قبلی';
const replacedPin = 'شناسهٔ مورد انتظار ساخت جایگزین‌شده';
const rejectedPin = 'شناسهٔ مورد انتظار ساخت ردشده';
const expectedProfile = 'اثر انگشت مورد انتظار نمایهٔ مقصد';
const profilePending = /اثر انگشت نمایهٔ مقصد هنوز بررسی نشده است/;
const profileMatched = /با اثر انگشت نمایهٔ مقصد هم‌خوان است/;
const pinMatched = /شناسهٔ ساخت قبلی با شناسهٔ مورد انتظار هم‌خوان است/;
const replacedMatched = /شناسهٔ ساخت جایگزین‌شده با شناسهٔ مورد انتظار هم‌خوان است/;
const rejectedMatched = /شناسهٔ ساخت ردشده با شناسهٔ مورد انتظار هم‌خوان است/;

function open(targets = services) {
  const view = render(<ProvinceBackup source={source} services={targets} />);
  fireEvent.click(screen.getByText('بررسی پوشش پشتیبان'));
  const input = screen.getByLabelText('انتخاب دو فهرست');
  return { ...view, input };
}

beforeEach(() => {
  jest.spyOn(window, 'crypto', 'get').mockReturnValue(webcrypto as unknown as Crypto);
});
afterEach(() => {
  jest.restoreAllMocks();
});

const unfinished = /تمرین بازیابی ناتمام مانده/;
const rerun = 'مراحل تکرار تمرین بازیابی';

describe('standalone province-rollback-drill.mjs output', () => {
  // The CLI emits one object with the rehearsal mode, no versioned envelope or database readback.
  const rollback = {
    ...planned,
    databases: undefined,
    mode: 'offline-rollback',
    scenario: 'good',
    recheckedTenants: 2,
  };
  const rejection = {
    ...province,
    databases: undefined,
    mode: 'offline-recovery',
    scenario: 'misrouted',
    recheckedTenants: 2,
  };
  const plannedText = JSON.stringify(rollback) + '\n';
  const rejectedText = JSON.stringify(rejection, null, 2) + '\n';
  const summary = 'بررسی گزارش مستقل بازگشت';
  const label = 'انتخاب گزارش مستقل بازگشت';
  const retryStandalone = { name: 'تلاش دوباره برای خواندن گزارش مستقل بازگشت' };
  const standalonePin = expectedPin + ' در تمرین مستقل';
  const invalid = /گزارش مستقل قابل بررسی نیست/;
  const plannedResult = /طبق گزارش مستقل، بازگشت برنامه‌ریزی‌شده/;
  const rejectedResult = /طبق گزارش مستقل، ساخت پیشنهادی به‌دلیل خطای مسیر پاداش رد شد/;
  const comparison = { name: 'تطبیق دو گزارش تمرین' };
  const needsDrill = /گزارش نهایی نسخهٔ ۵ مربوط به همان فهرست/;
  const sameRequirements = /نیازهای بازیابی هر ۱۰ سرویس در دو گزارش یکسان است/;
  const restorePicker = 'انتخاب فایل‌های لازم برای بازیابی';

  describe('browser-local rollback comparison handoff', () => {
    const inventory = JSON.stringify({ profileDigest: source, targets: databases });
    const download = { name: 'دریافت گزارش تطبیق بازگشت' };
    const picker = 'انتخاب گزارش قبلی تطبیق بازگشت';
    const confirmed = /تمام محتوای گزارش قبلی تطبیق بازگشت با نتیجهٔ فعلی یکسان است/;
    const mismatch = /گزارش قبلی تطبیق بازگشت با شواهد فعلی یکسان نیست/;
    const needsProfile = /پس از انتخاب هر دو گزارش، فایل نمایهٔ پیشنهادی/;
    const suffix = ' در تمرین مستقل';
    const original = writeReport(planned);
    const sharedPrevious = previousFileLabel + ' برای هر دو گزارش';
    const sharedCandidate = 'انتخاب فایل چکیدهٔ ساخت پیشنهادی برای هر دو گزارش';
    const retryPrevious = { name: 'تلاش دوباره برای خواندن فایل چکیدهٔ ساخت قبلی' + suffix };
    const retryReplaced = { name: 'تلاش دوباره برای خواندن فایل چکیدهٔ ساخت جایگزین‌شده' + suffix };

    async function chooseReports(
      input: HTMLElement,
      local = original,
      standalone = plannedText,
      targets: string | null = inventory,
    ): Promise<void> {
      select(input, file(manifest), ...(targets ? [file(targets)] : []));
      select(await screen.findByLabelText(reportLabel), file(local));
      fireEvent.click(screen.getByText(summary));
      select(screen.getByLabelText(label), file(standalone));
      await screen.findByText(sameRequirements);
    }

    async function verifyCandidate(candidateFile = profileFile()): Promise<void> {
      const read = jest.spyOn(candidateFile, 'slice');
      select(screen.getByLabelText(profileFileLabel), candidateFile);
      await screen.findByText(profileMatched);
      expect(read).toHaveBeenCalledTimes(1);
    }

    async function loadReports(...inputs: Parameters<typeof chooseReports>): Promise<void> {
      await chooseReports(...inputs);
      await verifySource();
      await verifyCandidate();
    }

    function checkBuilds(
      next = replacedFileLabel,
      oldPin = previous.pin,
      nextPin = candidate.pin,
    ): void {
      for (const section of ['', suffix]) {
        select(screen.getByLabelText(previousFileLabel + section), digestFile(oldPin));
        select(screen.getByLabelText(next + section), digestFile(nextPin));
      }
    }

    function checkSharedBuilds(): void {
      for (const [field, pin] of [
        [sharedPrevious, previous.pin],
        [sharedCandidate, candidate.pin],
      ] as const) {
        const digest = digestFile(pin);
        const read = jest.spyOn(digest, 'slice');
        select(screen.getByLabelText(field), digest);
        expect(read).toHaveBeenCalledTimes(1);
      }
    }

    async function save(): Promise<string> {
      const link = await screen.findByRole('link', download);
      expect(link).toHaveAttribute('download', 'rasta-province-rollback-comparison.txt');
      const href = link.getAttribute('href') ?? '';
      const prefix = 'data:text/plain;charset=utf-8,';
      expect(href.startsWith(prefix)).toBe(true);
      return decodeURIComponent(href.slice(prefix.length));
    }

    function expectUnavailable(): void {
      expect(screen.queryByRole('link', download)).toBeNull();
      expect(screen.queryByLabelText(picker)).toBeNull();
      expect(screen.queryByText(confirmed)).toBeNull();
    }

    describe('manifest-backed verification of matched restore requirements', () => {
      const result = 'نتیجهٔ بررسی پشتیبان‌های لازم برای بازیابی';
      const verified =
        /اندازه و اثر انگشت هر ۱۰ فایل لازم برای بازیابی با فهرست پشتیبان تمرین محلی هم‌خوان است/;
      const reportOnly = 'تطبیق فایل‌های پشتیبان لازم برای بازیابی در این گزارش ثبت نشده است.';
      const linked = 'شناسهٔ تطبیق فایل‌های لازم برای بازیابی با فهرست پشتیبان و هر دو گزارش';
      const upload = (text: string): void =>
        select(screen.getByLabelText(picker), new File([text], 'comparison.txt'));
      const selectDumps = (...selection: File[]): void =>
        select(screen.getByLabelText(restorePicker), ...selection);

      it('takes exactly the requested entries from the manifest and rejects ambiguous bindings', async () => {
        const entries = dumps.map((entry, index) => ({ ...entry, label: services[index].label }));
        const [first, second] = requiredRestores;
        const subset = restoreDumpEntries(entries, [second, first]);
        expect(subset).toEqual([entries[1], entries[0]]);
        const verify = (selection: File[]): ReturnType<typeof verifyDumpSet> =>
          verifyDumpSet(selection, subset ?? [], () => true, jest.fn());
        await expect(verify(files.slice(0, 2))).resolves.toMatchObject({ kind: 'match' });
        await expect(verify(files)).resolves.toMatchObject({ kind: 'count-mismatch' });
        expect(restoreDumpEntries(entries, [])).toBeNull();
        expect(restoreDumpEntries(entries, [first, first])).toBeNull();
        expect(restoreDumpEntries(entries.slice(1), [first, second])).toBeNull();
        expect(restoreDumpEntries([...entries, entries[0]], [first])).toBeNull();
        expect(restoreDumpEntries(entries, [{ ...first, database: second.database }])).toBeNull();
      });

      it('checks unordered files against the local manifest without satisfying the full checklist', async () => {
        const { input } = open();
        const standalone = plannedText.replace(previous.dumpManifestSha256, hash('standalone'));
        await loadReports(input, original, standalone);
        checkSharedBuilds();
        await screen.findByRole('link', download);
        const basic = await save();
        expect(basic).toContain(reportOnly);
        expect(basic).not.toContain(linked);
        upload(basic);
        await screen.findByText(confirmed);
        const group = screen.getByRole('group', { name: 'بررسی پشتیبان‌های لازم برای بازیابی' });
        expect(group).toHaveAttribute('dir', 'rtl');
        expect(group).toHaveTextContent(/مجوز بازیابی یا استقرار نمی‌دهد/);
        selectDumps(...[...files].reverse());
        expectUnavailable();
        await screen.findByText(verified);
        const checked = await save();
        expect(checked).not.toContain(reportOnly);
        expect(checked).toContain('نسخهٔ ۴');
        expect(checked).toContain(linked);
        expect(checked).toMatch(verified);
        expect(checked).toContain('مجوز راه‌اندازی یا استقرار نیست');
        const drillRef = hash(
          JSON.stringify(['rasta-recovery-review-v1', manifest, inventory, original]),
        );
        const rollbackRef = hash(JSON.stringify(['rasta-standalone-rollback-v1', standalone]));
        const rows = dumps.map(({ database, bytes, sha256 }) => [database, bytes, sha256]);
        const dumpRef = hash(
          JSON.stringify(['rasta-rollback-dumps-v1', drillRef, rollbackRef, rows]),
        );
        expect(checked.match(/[a-f0-9]{32,}/g)).toEqual([
          ...(basic.match(/[a-f0-9]{32,}/g) ?? []),
          dumpRef,
        ]);
        for (const value of [...databases, ...dumps.map((dump) => dump.sha256), 'private', '.dump'])
          expect(checked).not.toContain(value);
        upload(basic);
        await screen.findByText(mismatch);
        upload(checked);
        await screen.findByText(confirmed);
        expect(group).not.toHaveTextContent(/private|rasta_/);
        expect(
          screen.getByText(/یکپارچگی مجموعهٔ کامل فایل‌های پشتیبان را بررسی کنید/),
        ).toBeVisible();
        const checklist = { name: 'دریافت چک‌لیست بازبینی بازیابی' };
        expect(screen.queryByRole('link', checklist)).toBeNull();
        await verifySet();
        expect(await screen.findByRole('link', checklist)).toBeVisible();
        expect(await save()).toBe(checked);
      });

      it('keeps dump evidence for the same rejected pair while the profile and builds are checked', async () => {
        const { input } = open();
        await chooseReports(input, raw, rejectedText);
        selectDumps(...files);
        await screen.findByText(verified);
        expectUnavailable();
        await verifySource();
        await verifyCandidate();
        expectUnavailable();
        checkBuilds(rejectedFileLabel);
        expectUnavailable();
        const checked = await save();
        expect(checked).toContain(linked);
        expect(checked).toContain('ساخت ردشده را به کار نبرید');
        expect(checked).toContain('این بررسی آمادگی بازیابی را ثابت نمی‌کند');
      });

      it('requires an explicit return to report-only after missing or corrupt replacement files', async () => {
        const { input } = open();
        await loadReports(input);
        checkSharedBuilds();
        await verifySet();
        const basic = await save();
        expect(basic).toContain(reportOnly);
        selectDumps(...files);
        await screen.findByText(verified);
        const checked = await save();
        upload(checked);
        await screen.findByText(confirmed);

        const [first, ...others] = files;
        selectDumps(...others);
        await screen.findByText(/دقیقاً ۱۰ فایل پشتیبان/);
        expectUnavailable();
        selectDumps(new File(['x'.repeat(first.size)], first.name), ...others);
        await screen.findByText(/اندازهٔ فایل یکسان است، اما اثر انگشت/);
        expectUnavailable();

        fireEvent.click(
          screen.getByRole('button', { name: 'بازگشت به گزارش بدون تطبیق فایل‌های پشتیبان' }),
        );
        expect(await save()).toBe(basic);
        upload(checked);
        await screen.findByText(mismatch);
        const finish = holdFileRead(() => upload(basic));
        selectDumps(...[...files].reverse());
        await screen.findByText(verified);
        await act(finish);
        expect(screen.queryByText(confirmed)).toBeNull();
        expect(await save()).toBe(checked);
        upload(checked);
        await screen.findByText(confirmed);
      });

      it('withholds the review if the final binding fails after all dumps matched', async () => {
        const { input, container } = open();
        await loadReports(input);
        checkSharedBuilds();
        await save();
        const digest = jest.spyOn(crypto.subtle, 'digest');
        for (const { sha256 } of dumps)
          digest.mockResolvedValueOnce(Uint8Array.from(Buffer.from(sha256, 'hex')).buffer);
        digest.mockRejectedValueOnce(new Error('private-binding-failure'));
        selectDumps(...files);
        await screen.findByText(/محاسبهٔ شناسهٔ تطبیق پشتیبان‌ها ممکن نشد/);
        expect(screen.queryByText(verified)).toBeNull();
        expect(container.innerHTML).not.toContain('private-binding-failure');
        expectUnavailable();
      });

      it('withdraws a match on missing, duplicate, foreign, truncated, altered or unreadable files', async () => {
        const { input, container } = open();
        await chooseReports(input, raw, rejectedText, null);
        selectDumps(...files);
        await screen.findByText(verified);
        const [first, ...others] = files;
        const feedback = screen.getByLabelText(result);
        selectDumps(...others);
        expect(feedback).not.toHaveTextContent(verified);
        await waitFor(() => expect(feedback).toHaveTextContent(/دقیقاً ۱۰ فایل پشتیبان/));
        selectDumps(others[0], ...others);
        await waitFor(() => expect(feedback).toHaveTextContent(/نام فایل تکراری است/));
        selectDumps(new File(['private'], 'private.dump'), ...others);
        await waitFor(() =>
          expect(feedback).toHaveTextContent(/نام فایل‌ها با فهرست پشتیبان هم‌خوان نیست/),
        );
        selectDumps(new File([], first.name), ...others);
        await waitFor(() => expect(feedback).toHaveTextContent(/در مرورگر پشتیبانی نمی‌شود/));
        selectDumps(new File([first.slice(0, -1)], first.name), ...others);
        await waitFor(() => expect(feedback).toHaveTextContent(/اندازهٔ فایل با اندازهٔ ثبت‌شده/));
        selectDumps(new File(['x'.repeat(first.size)], first.name), ...others);
        await waitFor(() =>
          expect(feedback).toHaveTextContent(/اندازهٔ فایل یکسان است، اما اثر انگشت/),
        );
        expect(feedback).toHaveTextContent(services[0].label);
        interruptRead();
        selectDumps(...files);
        await waitFor(() =>
          expect(feedback).toHaveTextContent(/خواندن فایل یا محاسبهٔ اثر انگشت ممکن نشد/),
        );
        expect(container).not.toHaveTextContent(/private|rasta_/);
        selectDumps(...files);
        await screen.findByText(verified);
      });

      it.each([
        [reportLabel, original],
        [label, plannedText],
      ])(
        'drops completed and pending evidence on identical replacement of %s',
        async (field, text) => {
          const { input } = open();
          await loadReports(input);
          checkSharedBuilds();
          await save();
          selectDumps(...files);
          await screen.findByText(verified);
          const checked = await save();
          expect(checked).toContain(linked);
          const replace = (): void => select(screen.getByLabelText(field), file(text));
          replace();
          expectUnavailable();
          expect(screen.queryByText(verified)).toBeNull();
          expect(await screen.findByLabelText(result)).toBeEmptyDOMElement();
          const nextRead = jest.spyOn(files[1], 'slice');
          const finish = holdFileRead(() => selectDumps(...files));
          expect(screen.getByLabelText(restorePicker)).toBeDisabled();
          replace();
          await screen.findByLabelText(restorePicker);
          await act(finish);
          expect(nextRead).not.toHaveBeenCalled();
          expect(screen.getByLabelText(result)).toBeEmptyDOMElement();
          await verifyCandidate();
          checkSharedBuilds();
          expect(await save()).toContain(reportOnly);
          upload(checked);
          await screen.findByText(mismatch);
        },
      );

      it('requires a new local report and checks the new manifest after its hashes change', async () => {
        const { input } = open();
        await chooseReports(input);
        selectDumps(...files);
        await screen.findByText(verified);
        const changed = manifest.replace(dumps[0].sha256, hash('replacement'));
        const finish = holdFileRead(() => selectDumps(...files));
        select(input, file(changed), file(inventory));
        expect(screen.queryByText(verified)).toBeNull();
        expect(screen.queryByLabelText(restorePicker)).toBeNull();
        const rebound = { ...planned.recovery, dumpManifestSha256: hash(changed) };
        select(
          await screen.findByLabelText(reportLabel),
          file(writeReport({ ...planned, recovery: rebound })),
        );
        expect(await screen.findByLabelText(result)).toBeEmptyDOMElement();
        await act(finish);
        expect(screen.getByLabelText(result)).toBeEmptyDOMElement();
        await verifySource();
        await verifyCandidate();
        checkSharedBuilds();
        expect(await save()).toContain(reportOnly);
        selectDumps(...files);
        await screen.findByText(/اندازهٔ فایل یکسان است، اما اثر انگشت/);
        expect(screen.queryByText(verified)).toBeNull();
        expectUnavailable();
      });

      it('hides the check and forgets its result when the two reports no longer match', async () => {
        const { input } = open();
        await chooseReports(input);
        selectDumps(...files);
        await screen.findByText(verified);
        select(screen.getByLabelText(label), file(rejectedText));
        await screen.findByText(rejectedResult);
        expect(screen.queryByLabelText(restorePicker)).toBeNull();
        expect(screen.queryByText(verified)).toBeNull();
        select(screen.getByLabelText(label), file(plannedText));
        expect(await screen.findByLabelText(result)).toBeEmptyDOMElement();
      });
    });

    it('requires the candidate file itself even after a matching digest or planner export', async () => {
      const { input } = open();
      await chooseReports(input);
      await verifySource();
      checkSharedBuilds();
      await waitFor(() => expect(screen.getAllByText(replacedMatched)).toHaveLength(2));
      expect(screen.getByText(needsProfile)).toBeVisible();
      expectUnavailable();

      await verifyCandidate();
      const saved = new File([await save()], 'comparison.txt');
      select(screen.getByLabelText(picker), saved);
      await screen.findByText(confirmed);
      fireEvent.change(screen.getByLabelText(expectedProfile), { target: { value: targetDigest } });
      expect(screen.getByText(profileMatched)).toBeVisible();
      expectUnavailable();

      await verifyCandidate();
      await save();
      select(
        screen.getByLabelText(targetLabel),
        new File([JSON.stringify(targetEvidence)], 'plan.json'),
      );
      await screen.findByText(profileMatched);
      expectUnavailable();
    });

    it('requires source evidence for both reviews and ignores a late source read after replacement', async () => {
      const { input, container } = open();
      await chooseReports(input);
      await verifyCandidate();
      checkSharedBuilds();
      await waitFor(() => expect(screen.getAllByText(replacedMatched)).toHaveLength(2));
      await verifySet();
      const checklist = { name: 'دریافت چک‌لیست بازبینی بازیابی' };
      const sourcePicker = screen.getByLabelText(sourceLabel);
      const sourceChecked = /فایل نمایهٔ مبدأ با فهرست پشتیبان تمرین محلی تطبیق داده شد/;
      const status = screen.getByRole('status', comparison);
      expect(status).not.toHaveTextContent(sourceChecked);
      expect(screen.getByText(/در بخش «بررسی پوشش پشتیبان»، فایل نمایهٔ مبدأ/)).toBeVisible();
      expectUnavailable();
      expect(screen.queryByRole('link', checklist)).toBeNull();

      await verifySource();
      expect(status).toHaveTextContent(sourceChecked);
      const saved = new File([await save()], 'comparison.txt');
      select(screen.getByLabelText(picker), saved);
      await screen.findByText(confirmed);
      expect(screen.getByRole('link', checklist)).toBeVisible();

      const finish = selectPendingFile(sourcePicker, sourceFile());
      expect(status).not.toHaveTextContent(sourceChecked);
      expectUnavailable();
      expect(screen.queryByRole('link', checklist)).toBeNull();
      const other = 'private-other';
      select(sourcePicker, sourceFile(JSON.stringify({ ...profile, provinceId: other })));
      await screen.findByText(sourceMismatch);
      await act(finish);
      expect(screen.getByText(sourceMismatch)).toBeVisible();
      expectUnavailable();
      expect(screen.queryByRole('link', checklist)).toBeNull();

      const reformatted = sourceProfileText.trimEnd();
      await verifySource(reformatted);
      const updated = await save();
      expect(updated).toContain(sourceReference(manifest, reformatted));
      expect(updated).not.toContain(sourceReference(manifest));
      for (const secret of [other, 'private-source', source, hash(reformatted)]) {
        expect(container.innerHTML + updated).not.toContain(secret);
      }
      select(screen.getByLabelText(picker), saved);
      await screen.findByText(mismatch);
      await verifySource();
      expect(screen.queryByText(confirmed)).toBeNull();
      select(screen.getByLabelText(picker), saved);
      expect(await screen.findByText(confirmed)).toBeVisible();
    });

    it('withholds both reviews if the source matches but its bound reference cannot be computed', async () => {
      const { input, container } = open();
      await loadReports(input);
      checkSharedBuilds();
      await verifySet();
      await save();
      const checklist = { name: 'دریافت چک‌لیست بازبینی بازیابی' };
      expect(screen.getByRole('link', checklist)).toBeVisible();
      jest
        .spyOn(crypto.subtle, 'digest')
        .mockResolvedValueOnce(Uint8Array.from(Buffer.from(source, 'hex')).buffer)
        .mockRejectedValueOnce(new Error('private-source-failure'));
      select(screen.getByLabelText(sourceLabel), sourceFile());
      await screen.findByText(/خواندن یا بررسی نمایهٔ مبدأ ممکن نشد/);
      expect(screen.queryByRole('button', retrySource)).toBeNull();
      expect(screen.queryByText(sourceMatched)).toBeNull();
      expect(container.innerHTML).not.toContain('private-source');
      expectUnavailable();
      expect(screen.queryByRole('link', checklist)).toBeNull();
    });

    it('requires a new source check when only the backup manifest bytes change', async () => {
      const { input } = open();
      await loadReports(input);
      checkSharedBuilds();
      const saved = new File([await save()], 'comparison.txt');
      const finish = selectPendingFile(screen.getByLabelText(sourceLabel), sourceFile());
      const changed = manifest.trimEnd();
      select(input, file(changed), file(inventory));
      const rebound = { ...planned.recovery, dumpManifestSha256: hash(changed) };
      select(
        await screen.findByLabelText(reportLabel),
        file(writeReport({ ...planned, recovery: rebound })),
      );
      await screen.findByText(sameRequirements);
      await verifyCandidate();
      checkSharedBuilds();
      await waitFor(() => expect(screen.getAllByText(replacedMatched)).toHaveLength(2));
      await act(finish);
      expect(screen.queryByText(sourceMatched)).toBeNull();
      expectUnavailable();
      await verifySource();
      const updated = await save();
      expect(updated).toContain(sourceReference(changed));
      expect(updated).not.toContain(sourceReference(manifest));
      select(screen.getByLabelText(picker), saved);
      expect(await screen.findByText(mismatch)).toBeVisible();
    });

    it('rejects a substituted profile and binds a reopened comparison to the exact file', async () => {
      const { input, container } = open();
      await loadReports(input);
      checkSharedBuilds();
      const text = await save();
      const saved = new File([text], 'comparison.txt');
      select(screen.getByLabelText(picker), saved);
      await screen.findByText(confirmed);

      select(
        screen.getByLabelText(profileFileLabel),
        profileFile({ ...candidateProfile, provinceId: 'private-other' }),
      );
      expectUnavailable();
      await screen.findByText(/اثر انگشت نمایهٔ مقصد.*در گزارش هم‌خوان نیست/);
      expect(container.innerHTML).not.toContain('private-other');
      expectUnavailable();

      await verifyCandidate(new File([JSON.stringify(candidateProfile)], 'private-candidate.json'));
      expect(await save()).not.toBe(text);
      select(screen.getByLabelText(picker), saved);
      await screen.findByText(mismatch);
      await verifyCandidate();
      expect(await save()).toBe(text);
      expect(screen.queryByText(confirmed)).toBeNull();
    });

    it.each([
      [reportLabel, original],
      [label, plannedText],
    ])('discards a late profile check after reselecting %s', async (field, report) => {
      const { input } = open();
      await loadReports(input);
      checkSharedBuilds();
      const text = await save();
      const finish = selectPendingFile(screen.getByLabelText(profileFileLabel), profileFile());
      expectUnavailable();
      select(screen.getByLabelText(field), file(report));
      await screen.findByLabelText(sharedPrevious);
      checkSharedBuilds();
      await waitFor(() => expect(screen.getAllByText(replacedMatched)).toHaveLength(2));
      await act(finish);
      await screen.findByText(needsProfile);
      expectUnavailable();
      await verifyCandidate();
      expect(await save()).toBe(text);
    });

    it.each([
      [reportLabel, original, previous.pin, expectedPin],
      [label, plannedText, previous.pin, expectedPin],
      [reportLabel, original, candidate.pin, replacedPin],
      [label, plannedText, candidate.pin, replacedPin],
    ])(
      'checks a shared digest against each report when only one differs (case %#)',
      async (report, text, pin, field) => {
        const { input, container } = open();
        await loadReports(input);
        const other = hash('another build');
        const name = pin === previous.pin ? 'ساخت قبلی' : 'ساخت پیشنهادی';
        select(screen.getByLabelText(report), file(text.replace(pin, other)));
        await screen.findByText(new RegExp('دو گزارش در شناسهٔ ' + name + ' تفاوت دارند'));
        checkSharedBuilds();
        await waitFor(() => {
          expect(screen.getAllByText(pinMatched)).toHaveLength(pin === previous.pin ? 1 : 2);
          expect(screen.getAllByText(replacedMatched)).toHaveLength(pin === candidate.pin ? 1 : 2);
        });
        const failed = field + (report === label ? suffix : '');
        const matched = field + (report === label ? '' : suffix);
        expect(screen.getByLabelText(failed)).toHaveAttribute('aria-invalid', 'true');
        expect(screen.getByLabelText(matched)).not.toHaveAttribute('aria-invalid', 'true');
        const status = screen.getByRole('status', { name });
        expect(status).toHaveTextContent(
          report === label ? /تمرین محلی — فایل هم‌خوان است/ : /بازگشت مستقل — فایل هم‌خوان است/,
        );
        expect(status).toHaveTextContent(/شناسه هم‌خوان نیست/);
        expectUnavailable();
        for (const value of [previous.pin, candidate.pin, other, 'private-build.sha256']) {
          expect(container.innerHTML).not.toContain(value);
        }
      },
    );

    it.each([
      [reportLabel, original, previousFileLabel],
      [label, plannedText, previousFileLabel + suffix],
    ])(
      'ignores a pending shared read for a replaced report only (case %#)',
      async (report, text, recheck) => {
        const { input } = open();
        await loadReports(input);
        checkSharedBuilds();
        const saved = await save();
        select(screen.getByLabelText(picker), new File([saved], 'comparison.txt'));
        await screen.findByText(confirmed);

        const finish = selectPendingFile(
          screen.getByLabelText(sharedPrevious),
          digestFile(previous.pin),
        );
        expectUnavailable();
        select(screen.getByLabelText(report), file(text));
        expect(screen.queryByLabelText(sharedPrevious)).toBeNull();
        select(await screen.findByLabelText(sharedCandidate), digestFile(candidate.pin));
        await waitFor(() => expect(screen.getAllByText(replacedMatched)).toHaveLength(2));
        await act(finish);
        expect(screen.getAllByText(pinMatched)).toHaveLength(1);
        expectUnavailable();
        select(screen.getByLabelText(recheck), digestFile(previous.pin));
        await screen.findByText(needsProfile);
        expectUnavailable();
        await verifyCandidate();
        expect(await save()).toBe(saved);
        expect(screen.queryByText(confirmed)).toBeNull();
      },
    );

    it('keeps later manual input separate and requires valid shared files for both builds', async () => {
      const { input } = open();
      await loadReports(input);
      const old = screen.getByLabelText(sharedPrevious);
      const next = screen.getByLabelText(sharedCandidate);
      select(next, digestFile(candidate.pin));
      const finish = selectPendingFile(old, digestFile(previous.pin));
      fireEvent.change(screen.getByLabelText(expectedPin), { target: { value: previous.pin } });
      await act(finish);
      await screen.findByText(sameRequirements);
      expect(screen.getByLabelText(expectedPin)).toHaveValue(previous.pin);
      expectUnavailable();

      fireEvent.change(screen.getByLabelText(standalonePin), { target: { value: previous.pin } });
      select(old, digestFile(previous.pin));
      await save();
      for (const field of [expectedPin, standalonePin])
        expect(screen.getByLabelText(field)).toHaveValue('');
      expect(screen.queryByText('دریافت چک‌لیست بازبینی بازیابی')).toBeNull();
      select(next, new File([candidate.pin + '\r\n'], 'invalid.sha256'));
      await waitFor(() =>
        expect(screen.getAllByText(/فایل چکیدهٔ ساخت جایگزین‌شده معتبر نیست/)).toHaveLength(2),
      );
      expectUnavailable();
      interruptRead();
      select(next, digestFile(candidate.pin));
      fireEvent.click(await screen.findByRole('button', retryReplaced));
      await screen.findByText(replacedMatched);
      expectUnavailable();
      select(next, digestFile(candidate.pin));
      await save();
    });

    it('withdraws both reviews on a shared candidate read and keeps the checklist gates separate', async () => {
      const { input } = open();
      await loadReports(input);
      checkSharedBuilds();
      const saved = await save();
      const checklist = { name: 'دریافت چک‌لیست بازبینی بازیابی' };
      const reviewed = /تمام محتوای چک‌لیست قبلی با چک‌لیست این بررسی یکسان است/;
      const link = (): HTMLElement | null => screen.queryByRole('link', checklist);
      expect(link()).toBeNull();
      await verifySet();
      const href = (await screen.findByRole('link', checklist)).getAttribute('href') ?? '';
      const text = decodeURIComponent(href.slice('data:text/plain;charset=utf-8,'.length));
      select(screen.getByLabelText('انتخاب چک‌لیست قبلی'), new File([text], 'checklist.txt'));
      await screen.findByText(reviewed);
      select(screen.getByLabelText(picker), new File([saved], 'comparison.txt'));
      await screen.findByText(confirmed);

      const finish = selectPendingFile(
        screen.getByLabelText(sharedCandidate),
        digestFile(candidate.pin),
      );
      expectUnavailable();
      expect(link()).toBeNull();
      expect(screen.queryByText(reviewed)).toBeNull();
      await act(finish);
      expect(await save()).toBe(saved);
      expect(link()).toHaveAttribute('href', href);
      expect(screen.queryByText(reviewed)).toBeNull();
      expect(screen.queryByText(confirmed)).toBeNull();
    });

    it('retries both interrupted standalone build files independently before allowing export again', async () => {
      const { input, container } = open();
      await loadReports(input);
      checkBuilds();
      const saved = await save();
      select(screen.getByLabelText(picker), new File([saved], 'comparison.txt'));
      await screen.findByText(confirmed);

      const old = screen.getByLabelText(previousFileLabel + suffix);
      const next = screen.getByLabelText(replacedFileLabel + suffix);
      const previousFile = digestFile(previous.pin);
      const candidateFile = digestFile(candidate.pin);
      const previousReads = jest.spyOn(previousFile, 'slice');
      const candidateReads = jest.spyOn(candidateFile, 'slice');
      interruptRead();
      select(old, previousFile);
      expectUnavailable();
      jest.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementationOnce(() => {
        throw new Error('private-read-error');
      });
      select(next, candidateFile);
      const retry = await screen.findByRole('button', retryPrevious);
      expect(await screen.findByRole('button', retryReplaced)).toBeVisible();
      expect(old).toHaveAccessibleDescription(/فقط در حافظهٔ این صفحه/);
      expect(next).toHaveAttribute('aria-invalid', 'true');
      expect(screen.queryByText(plannedResult)).toBeNull();
      expectUnavailable();
      for (const secret of [previousFile.name, previous.pin, candidate.pin, 'private-read-error'])
        expect(container.innerHTML).not.toContain(secret);

      fireEvent.click(retry);
      expect(old).toHaveFocus();
      await waitFor(() => expect(screen.getAllByText(pinMatched)).toHaveLength(2));
      expect(screen.queryByRole('button', retryPrevious)).toBeNull();
      expect(previousReads).toHaveBeenCalledTimes(2);
      expect(candidateReads).toHaveBeenCalledTimes(1);
      expectUnavailable();

      fireEvent.click(screen.getByRole('button', retryReplaced));
      expect(next).toHaveFocus();
      expect(await save()).toBe(saved);
      expect(candidateReads).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('button', retryReplaced)).toBeNull();
      expect(screen.getAllByText(replacedMatched)).toHaveLength(2);
      expect(screen.getByText(plannedResult)).toBeVisible();
      expect(screen.queryByText(confirmed)).toBeNull();
    });

    it('rejects mismatched and malformed standalone build bytes after an interrupted read', async () => {
      const { input, container } = open();
      await loadReports(input, writeReport(province), rejectedText);
      checkBuilds(rejectedFileLabel);
      await save();
      const next = screen.getByLabelText(rejectedFileLabel + suffix);
      const retry = { name: 'تلاش دوباره برای خواندن فایل چکیدهٔ ساخت ردشده' + suffix };
      const wrong = hash('unexpected build');
      interruptRead();
      select(next, digestFile(wrong));
      fireEvent.click(await screen.findByRole('button', retry));
      expect(await screen.findByText(/با شناسهٔ ساخت ردشده در گزارش هم‌خوان نیست/)).toBeVisible();
      expect(screen.queryByRole('button', retry)).toBeNull();
      expect(screen.queryByText(rejectedResult)).toBeNull();
      expect(container.innerHTML).not.toContain(wrong);
      expectUnavailable();

      const malformed = new File([wrong.slice(1), new Uint8Array([0xff]), '\n'], 'invalid.sha256');
      interruptRead();
      select(next, malformed);
      fireEvent.click(await screen.findByRole('button', retry));
      const invalidDigest = /فایل چکیدهٔ ساخت ردشده معتبر نیست/;
      expect(await screen.findByText(invalidDigest)).toBeVisible();
      expect(screen.queryByRole('button', retry)).toBeNull();
      const disguised = new File([rejectedText], 'private-build.sha256');
      Object.defineProperty(disguised, 'size', { value: malformed.size });
      select(next, disguised);
      expect(await screen.findByText(invalidDigest)).toBeVisible();
      expect(screen.queryByRole('button', retry)).toBeNull();
      expectUnavailable();
      select(next, digestFile(candidate.pin));
      expect(await screen.findByRole('link', download)).toBeVisible();
    });

    it('discards a late build retry when a replacement standalone report has the same pins', async () => {
      const { input } = open();
      await loadReports(input);
      checkBuilds();
      const saved = await save();
      interruptRead();
      select(screen.getByLabelText(previousFileLabel + suffix), digestFile(previous.pin));
      const retry = await screen.findByRole('button', retryPrevious);
      const finish = holdFileRead(() => fireEvent.click(retry));
      expect(screen.queryByRole('button', retryPrevious)).toBeNull();
      expectUnavailable();

      const replacement = plannedText.replace(previous.dumpManifestSha256, hash('new fixture'));
      select(screen.getByLabelText(label), file(replacement));
      await screen.findByText(sameRequirements);
      select(screen.getByLabelText(replacedFileLabel + suffix), digestFile(candidate.pin));
      await waitFor(() => expect(screen.getAllByText(replacedMatched)).toHaveLength(2));
      await act(finish);
      expect(screen.getAllByText(pinMatched)).toHaveLength(1);
      expectUnavailable();
      select(screen.getByLabelText(previousFileLabel + suffix), digestFile(previous.pin));
      await verifyCandidate();
      expect(await save()).not.toBe(saved);
    });

    it('keeps a later manual check in place of a pending standalone file retry', async () => {
      const { input } = open();
      await loadReports(input);
      checkBuilds();
      await save();
      interruptRead();
      select(screen.getByLabelText(previousFileLabel + suffix), digestFile(previous.pin));
      const retry = await screen.findByRole('button', retryPrevious);
      const finish = holdFileRead(() => fireEvent.click(retry));
      fireEvent.change(screen.getByLabelText(standalonePin), { target: { value: previous.pin } });
      await act(finish);
      expect(screen.getAllByText(pinMatched)).toHaveLength(2);
      expect(screen.queryByRole('button', retryPrevious)).toBeNull();
      expectUnavailable();
    });

    it.each([
      [planned, plannedText, replacedFileLabel, /برنامه‌ریزی‌شده بود/],
      [province, rejectedText, rejectedFileLabel, /ساخت ردشده را به کار نبرید/],
    ] as const)(
      'rechecks all restore pairs, both builds and the exact profile after reopening (case %#)',
      async (run, text, next, outcome) => {
        const local = writeReport({
          ...run,
          restartRecommendation: {
            ...restartRecommendation,
            requiredRestores: [...requiredRestores].reverse(),
          },
        });
        const standalone = text.replace(previous.dumpManifestSha256, hash('standalone fixture'));
        const first = open();
        await loadReports(first.input, local, standalone);
        expectUnavailable();
        checkBuilds(next);
        const saved = await save();
        expect(saved).toMatch(outcome);
        expect(saved).toMatch(/هر ۱۰ سرویس و پایگاه دادهٔ متناظر/);
        expect(saved).toMatch(/مجوز راه‌اندازی یا استقرار نیست/);
        const drillRef = hash(
          JSON.stringify(['rasta-recovery-review-v1', manifest, inventory, local]),
        );
        const rollbackRef = hash(JSON.stringify(['rasta-standalone-rollback-v1', standalone]));
        const profileText = JSON.stringify(candidateProfile, null, 2) + '\n';
        const profileRef = hash(
          JSON.stringify(['rasta-rollback-profile-v1', drillRef, rollbackRef, profileText]),
        );
        expect(saved).toMatch(/نسخهٔ ۳/);
        expect(saved.match(/[a-f0-9]{32,}/g)).toEqual([
          drillRef,
          rollbackRef,
          sourceReference(manifest),
          profileRef,
        ]);
        for (const value of [
          report.temporary,
          report.recoveryId,
          revision,
          previous.pin,
          candidate.pin,
          source,
          hash(manifest),
          hash(sourceProfileText),
          'private-source',
          targetDigest,
          hash(profileText),
          candidateProfile.provinceId,
          ...candidateProfile.modules,
          'private-candidate',
          ...databases,
          'private-build',
          'sensitive-filename',
        ]) {
          expect(saved).not.toContain(value);
        }
        first.unmount();

        const second = open();
        await loadReports(second.input, local, standalone);
        expectUnavailable();
        checkSharedBuilds();
        const upload = await screen.findByLabelText(picker);
        select(upload, new File([saved], 'comparison.txt'));
        expect(await screen.findByText(confirmed)).toHaveTextContent(
          /آمادگی بازیابی را ثابت نمی‌کند/,
        );
        expect(await axe(second.container)).toHaveNoViolations();
        const edited = new File([saved.replace('۱۰', '۲۰')], 'comparison.txt');
        jest.spyOn(edited, 'slice').mockReturnValueOnce(new Blob());
        select(upload, edited);
        const retry = { name: 'تلاش دوباره برای خواندن گزارش تطبیق بازگشت' };
        fireEvent.click(await screen.findByRole('button', retry));
        expect(await screen.findByText(mismatch)).toBeVisible();
        expect(screen.queryByRole('button', retry)).toBeNull();
        expect(screen.queryByText(confirmed)).toBeNull();
      },
    );

    it.each([previous.pin, candidate.pin])(
      'rejects a saved comparison when both reports switch to another checked build (case %#)',
      async (pin) => {
        const { input } = open();
        await loadReports(input);
        checkBuilds();
        const saved = new File([await save()], 'comparison.txt');
        const replacement = hash('different build');
        select(screen.getByLabelText(reportLabel), file(original.replace(pin, replacement)));
        select(screen.getByLabelText(label), file(plannedText.replace(pin, replacement)));
        expectUnavailable();
        await screen.findByText(sameRequirements);
        expectUnavailable();
        await verifyCandidate();
        checkBuilds(
          replacedFileLabel,
          pin === previous.pin ? replacement : previous.pin,
          pin === candidate.pin ? replacement : candidate.pin,
        );
        select(await screen.findByLabelText(picker), saved);
        expect(await screen.findByText(mismatch)).toBeVisible();
      },
    );

    it.each([
      [reportLabel, original.replace(report.recoveryId, 'c'.repeat(32))],
      [label, plannedText.replace(previous.dumpManifestSha256, hash('different fixture'))],
    ])(
      'binds the exact original evidence even with identical pins and restore pairs (case %#)',
      async (field, changed) => {
        const { input } = open();
        await loadReports(input);
        checkBuilds();
        const saved = new File([await save()], 'comparison.txt');
        select(screen.getByLabelText(field), file(changed));
        expectUnavailable();
        await screen.findByText(sameRequirements);
        checkBuilds();
        await screen.findByText(needsProfile);
        expectUnavailable();
        await verifyCandidate();
        select(await screen.findByLabelText(picker), saved);
        expect(await screen.findByText(mismatch)).toBeVisible();
      },
    );

    it('requires both original lists even when all build files match', async () => {
      const { input } = open();
      await loadReports(input, original, plannedText, null);
      checkBuilds();
      await screen.findByText(sameRequirements);
      expect(screen.getAllByText(replacedMatched)).toHaveLength(2);
      expect(screen.getByText(/هر دو فهرست پشتیبان و بازیابی و گزارش اصلی/)).toBeVisible();
      expectUnavailable();
    });

    it.each([expectedPin, standalonePin])(
      'invalidates an imported comparison when a check becomes manual or incorrect (case %#)',
      async (field) => {
        const { input } = open();
        await loadReports(input);
        checkBuilds();
        const saved = new File([await save()], 'comparison.txt');
        select(screen.getByLabelText(picker), saved);
        await screen.findByText(confirmed);
        fireEvent.change(screen.getByLabelText(field), { target: { value: previous.pin } });
        expectUnavailable();
        const build = screen.getByLabelText(
          previousFileLabel + (field === standalonePin ? suffix : ''),
        );
        select(build, digestFile(hash('unexpected')));
        await screen.findByRole('alert');
        expectUnavailable();
        select(build, digestFile(previous.pin));
        await screen.findByLabelText(picker);
        expect(screen.queryByText(confirmed)).toBeNull();
      },
    );

    it.each(['پاک کردن نتیجه', 'پاک کردن گزارش مستقل'])(
      'clears confirmed and pending imports on reset (case %#)',
      async (reset) => {
        const { input } = open();
        await loadReports(input);
        checkBuilds();
        const saved = new File([await save()], 'comparison.txt');
        const upload = screen.getByLabelText(picker);
        select(upload, saved);
        await screen.findByText(confirmed);
        const finish = selectPendingFile(upload, saved);
        fireEvent.click(screen.getByRole('button', { name: reset }));
        expectUnavailable();
        await act(finish);
        expectUnavailable();
        if (reset === 'پاک کردن نتیجه') {
          select(input, file(manifest), file(inventory));
          select(await screen.findByLabelText(reportLabel), file(original));
          await verifySource();
        } else {
          select(screen.getByLabelText(label), file(plannedText));
        }
        await screen.findByText(sameRequirements);
        await verifyCandidate();
        checkBuilds();
        await screen.findByLabelText(picker);
        expect(screen.queryByText(confirmed)).toBeNull();
      },
    );
  });

  it.each([
    [plannedText, planned],
    [rejectedText, province],
  ] as const)(
    'compares both builds and all restores without supplying release evidence (case %#)',
    async (text, local) => {
      const { input, container } = open();
      fireEvent.click(screen.getByText(summary));
      // The synthetic standalone run has its own manifest. Only the local report must bind ours.
      select(
        screen.getByLabelText(label),
        file(text.replace(previous.dumpManifestSha256, hash('fixture'))),
      );
      const status = await screen.findByRole('status', comparison);
      expect(status).toHaveTextContent(needsDrill);
      expect(status).not.toHaveTextContent(sameRequirements);
      expect(screen.queryByLabelText(restorePicker)).toBeNull();
      select(input, file(manifest));
      const reordered = {
        ...restartRecommendation,
        requiredRestores: [...requiredRestores].reverse(),
      };
      select(
        await screen.findByLabelText(reportLabel),
        file(writeReport({ ...local, restartRecommendation: reordered })),
      );
      expect(await screen.findByText(sameRequirements)).toBeVisible();
      expect(status).toHaveTextContent(/اصالت فایل‌ها یا آمادگی بازیابی را تأیید نمی‌کند/);
      expect(screen.getByLabelText(restorePicker)).toBeEnabled();
      expect(
        screen.getByText(/یکپارچگی مجموعهٔ کامل فایل‌های پشتیبان را بررسی کنید/),
      ).toBeVisible();
      expect(screen.queryByText('دریافت چک‌لیست بازبینی بازیابی')).toBeNull();
      for (const value of [
        revision,
        previous.pin,
        candidate.pin,
        source,
        targetDigest,
        hash('fixture'),
      ]) {
        expect(container.innerHTML).not.toContain(value);
      }
      expect(await axe(container)).toHaveNoViolations();

      for (const field of [standalonePin, expectedPin]) {
        fireEvent.change(screen.getByLabelText(field), { target: { value: candidate.pin } });
        expect(status).toHaveTextContent(/ابتدا بررسی شناسه‌ها و فایل‌های انتخابی/);
        expect(status).not.toHaveTextContent(sameRequirements);
        expect(screen.queryByLabelText(restorePicker)).toBeNull();
        fireEvent.change(screen.getByLabelText(field), { target: { value: '' } });
        expect(status).toHaveTextContent(sameRequirements);
      }
      fireEvent.click(screen.getByText('بررسی پوشش پشتیبان'));
      await waitFor(() => expect(status).toHaveTextContent(needsDrill));
      expect(status).not.toHaveTextContent(sameRequirements);
    },
  );

  it.each([
    {
      restartRecommendation: {
        ...restartRecommendation,
        requiredRestores: requiredRestores.filter(({ service }) => service !== 'procurement'),
      },
    },
    { databases: databases.slice(1) },
  ])(
    'keeps gaps in the restart list or readback actionable despite matching pins (case %#)',
    async (changes) => {
      const { input } = open();
      select(input, file(manifest));
      const picker = await screen.findByLabelText(reportLabel);
      select(picker, file(writeReport({ ...planned, ...changes })));
      await waitFor(() => expect(picker).toBeDisabled());
      fireEvent.click(screen.getByText(summary));
      select(screen.getByLabelText(label), file(plannedText));
      const status = await screen.findByRole('status', comparison);
      if ('restartRecommendation' in changes) {
        expect(status).toHaveTextContent(/بازیابی procurement ثبت نشده است/);
      }
      expect(status).toHaveTextContent(/پوشش سرویس‌ها را در «بررسی پوشش پشتیبان» بازبینی کنید/);
      expect(status).not.toHaveTextContent(sameRequirements);
      expect(screen.queryByLabelText(restorePicker)).toBeNull();
      expect(picker).toBeDisabled();
    },
  );

  it('distinguishes mixed revisions, pins, profiles and scenarios and drops unbound evidence', async () => {
    const { input } = open();
    select(input, file(manifest));
    const picker = await screen.findByLabelText(reportLabel);
    fireEvent.click(screen.getByText(summary));
    select(screen.getByLabelText(label), file(plannedText));
    const status = await screen.findByRole('status', comparison);
    const local = writeReport(planned);
    for (const [text, message] of [
      [local.replaceAll(revision, 'a'.repeat(40)), /دو گزارش در نسخهٔ کد تفاوت دارند/],
      [local.replace(previous.pin, hash('other')), /دو گزارش در شناسهٔ ساخت قبلی تفاوت دارند/],
      [local.replace(candidate.pin, hash('other')), /دو گزارش در شناسهٔ ساخت پیشنهادی تفاوت دارند/],
      [local.replace(targetDigest, hash('other')), /دو گزارش در نمایهٔ مقصد تفاوت دارند/],
      [raw, /دو گزارش در سناریوی بازگشت تفاوت دارند/],
    ] as const) {
      select(picker, file(text));
      expect(await screen.findByText(message)).toBeVisible();
      expect(status).not.toHaveTextContent(sameRequirements);
    }
    select(picker, file(local));
    expect(await screen.findByText(sameRequirements)).toBeVisible();
    select(picker, file(local.replace(previous.dumpManifestSha256, hash('unbound'))));
    expect(status).not.toHaveTextContent(sameRequirements);
    expect(
      await screen.findByText(/شواهد با فهرست، نمایه یا مشخصات ساخت‌ها هم‌خوانی ندارد/),
    ).toBeVisible();
    expect(status).toHaveTextContent(needsDrill);

    select(picker, file(local));
    expect(await screen.findByText(sameRequirements)).toBeVisible();
    const incomplete = {
      ...rollback,
      restartRecommendation: {
        ...restartRecommendation,
        requiredRestores: requiredRestores.slice(1),
      },
    };
    select(screen.getByLabelText(label), file(JSON.stringify(incomplete)));
    expect(screen.queryByRole('status', comparison)).toBeNull();
    expect(await screen.findByText(invalid)).toBeVisible();
    expect(screen.queryByText(sameRequirements)).toBeNull();
  });

  it('retains the validated pairs and detects equal counts with different service owners', () => {
    const standalone = inspectStandaloneRollback(rejectedText);
    const other = requiredRestores.map((entry) =>
      entry.service === 'asset'
        ? { service: 'inventory' as const, database: 'rasta_inventory' }
        : entry,
    );
    const dbs = other.map(({ database }) => database);
    const local = inspectDrillDetails(
      withProvince({
        databases: dbs,
        recovery: { ...recovery, databases: dbs },
        restartRecommendation: { ...restartRecommendation, requiredRestores: other },
      }),
      hash(manifest),
      source,
      other.map(({ service }) => ({ service, label: service })),
    );
    if (!('requiredRestores' in standalone) || !('compareRollback' in local))
      throw new Error('Expected valid evidence');
    expect(standalone.requiredRestores).toEqual(requiredRestores);
    expect(local.requiredRestores).toEqual(other);
    expect(local.compareRollback(standalone)).toEqual({
      differences: [],
      missing: ['asset'],
      extra: ['inventory'],
    });
  });

  it('keeps standalone and dump-bound evidence separate even with the same manifest and pins', () => {
    for (const text of [plannedText, rejectedText]) {
      expect(check(text)).toBe('unverified');
      expect(check(writeReport(JSON.parse(text)))).toBe('unverified');
    }
    for (const extra of [
      { recheckedTenants: 2 },
      { enabled: restored.enabled },
      { disabled: restored.disabled },
    ]) {
      expect(check(JSON.stringify({ ...report, ...extra }))).toBe('unverified');
    }
    for (const text of [
      raw,
      writeReport(planned),
      manifest,
      plannedText + rejectedText,
      plannedText.replace('"pin":', '"p\\u0069n":"shadow","pin":'),
      plannedText + ' '.repeat(MAX_LIST_BYTES),
    ]) {
      expect(inspectStandaloneRollback(text)).toEqual({ kind: 'unverified' });
    }
  });

  it('rejects inconsistent scenarios, ambiguous builds and incomplete fixture readbacks', () => {
    for (const change of [
      { scenario: 'misrouted' },
      { mode: 'offline-recovery' },
      { candidateStatus: 503 },
      { failedRoute: '/v1/rewards/me' },
      { restored: 'candidate' },
      { recheckedTenants: 1 },
      { enabled: restored.enabled.slice(0, -1) },
      { disabled: [] },
      { databases },
      { recovery },
      { recovery: mixed },
      { recovery: { ...planned.recovery, dumpManifestSha256: undefined } },
      { recovery: { ...planned.recovery, profileDigest: hash('other') } },
      { recovery: { ...planned.recovery, databases: databases.slice(1) } },
      { recovery: { ...planned.recovery, pin: candidate.pin } },
      { recovery: { ...planned.recovery, pin: previous.pin.toUpperCase() } },
      { recovery: { ...planned.recovery, replaced: { ...candidate, revision: 'a'.repeat(40) } } },
      { recovery: { ...planned.recovery, replaced: { ...candidate, profileDigest: source } } },
      { restartRecommendation: { ...restartRecommendation, scope: 'live' } },
      { restartRecommendation: { ...restartRecommendation, slot: 'candidate' } },
      {
        restartRecommendation: {
          ...restartRecommendation,
          requiredRestores: requiredRestores.slice(1),
        },
      },
      {
        restartRecommendation: {
          ...restartRecommendation,
          requiredRestores: requiredRestores.with(0, requiredRestores[1]),
        },
      },
    ]) {
      expect(inspectStandaloneRollback(JSON.stringify({ ...rollback, ...change }))).toEqual({
        kind: 'unverified',
      });
    }
    for (const change of [
      { failedRoute: undefined },
      { failedRoute: '/v1/warehouses' },
      { recovery: planned.recovery },
      { scenario: 'good' },
    ]) {
      expect(inspectStandaloneRollback(JSON.stringify({ ...rejection, ...change }))).toEqual({
        kind: 'unverified',
      });
    }
  });

  it.each([
    [plannedText, plannedResult, replacedPin, replacedMatched],
    [rejectedText, rejectedResult, rejectedPin, rejectedMatched],
  ] as const)(
    'compares both expected pins locally without a dump (case %#)',
    async (text, result, candidateLabel, matched) => {
      const { container } = render(
        <ProvinceBackup source={hash('different active profile')} services={[]} />,
      );
      fireEvent.click(screen.getByText(summary));
      const picker = screen.getByLabelText(label);
      select(picker, file(text));
      const status = screen.getByText(/در حال خواندن گزارش مستقل/).closest('[role="status"]');
      expect(await screen.findByText(result)).toHaveTextContent('دو مستأجر آزمایشی');
      expect(status).toHaveTextContent(result);
      expect(
        screen.getByText(/بازیابی پشتیبان استان را تأیید نمی‌کند و مجوز انتشار نیست/),
      ).toBeVisible();
      expect(screen.queryByLabelText(reportLabel)).toBeNull();
      expect(screen.queryByLabelText(expectedProfile)).toBeNull();
      const old = screen.getByLabelText(standalonePin);
      const next = screen.getByLabelText(candidateLabel + ' در تمرین مستقل');
      expect(old).toHaveValue('');
      expect(next).toHaveValue('');
      fireEvent.change(old, { target: { value: candidate.pin } });
      fireEvent.change(next, { target: { value: previous.pin } });
      expect(screen.getAllByText(/در گزارش هم‌خوان نیست/)).toHaveLength(2);
      expect(screen.queryByText(result)).toBeNull();
      fireEvent.change(old, { target: { value: previous.pin } });
      fireEvent.change(next, { target: { value: candidate.pin.toUpperCase() } });
      expect(screen.getByText(/باید دقیقاً ۶۴ نویسه/)).toBeVisible();
      expect(screen.queryByText(result)).toBeNull();
      fireEvent.change(next, { target: { value: candidate.pin } });
      expect(screen.getByText(pinMatched)).toHaveTextContent(matched);
      expect(status).toHaveTextContent(pinMatched);
      expect(screen.getByText(result)).toBeVisible();
      expect(screen.queryByText(/شواهد تمرین با فهرست پشتیبان/)).toBeNull();
      for (const secret of [
        previous.pin,
        candidate.pin,
        source,
        targetDigest,
        revision,
        previous.dumpManifestSha256,
        file(text).name,
      ]) {
        expect(container.innerHTML).not.toContain(secret);
      }
      expect(await axe(container)).toHaveNoViolations();
    },
  );

  it('keeps build files local to the standalone rehearsal without unlocking restore checks', async () => {
    open();
    fireEvent.click(screen.getByText(summary));
    const report = screen.getByLabelText(label);
    select(report, file(plannedText));
    const suffix = ' در تمرین مستقل';
    const old = await screen.findByLabelText(previousFileLabel + suffix);
    const next = screen.getByLabelText(replacedFileLabel + suffix);
    select(old, digestFile(previous.pin));
    select(next, digestFile(candidate.pin));
    await screen.findByText(pinMatched);
    expect(await screen.findByText(replacedMatched)).toHaveTextContent(
      /بازیابی در محیط عملیاتی را تأیید نمی‌کند/,
    );
    expect(screen.getByText(pinMatched)).toHaveTextContent(replacedMatched);
    expect(screen.getByText(plannedResult)).toBeVisible();
    expect(screen.getByText(/مجوز انتشار نیست/)).toBeVisible();
    expect(screen.queryByLabelText(targetLabel)).toBeNull();
    expect(screen.queryByLabelText(expectedProfile)).toBeNull();
    expect(screen.queryByLabelText(reportLabel)).toBeNull();
    expect(screen.queryByText(/شواهد تمرین با فهرست پشتیبان/)).toBeNull();

    select(next, new File([plannedText], 'private-build.sha256'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /فایل چکیدهٔ ساخت جایگزین‌شده معتبر نیست/,
    );
    expect(screen.queryByText(plannedResult)).toBeNull();
    expect(screen.queryByText(replacedMatched)).toBeNull();
    expect(screen.getByText(pinMatched)).toBeVisible();
    select(report, file(rejectedText));
    expect(await screen.findByLabelText(rejectedFileLabel + suffix)).toHaveValue('');
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not promote a standalone result through either picker or share comparison state', async () => {
    const { input } = open();
    fireEvent.click(screen.getByText(summary));
    const independent = screen.getByLabelText(label);
    expect(screen.queryByLabelText(targetLabel)).toBeNull();
    select(independent, file(plannedText));
    fireEvent.change(await screen.findByLabelText(standalonePin), {
      target: { value: previous.pin },
    });
    expect(screen.queryByLabelText(targetLabel)).toBeNull();
    select(input, file(manifest));
    const bound = await screen.findByLabelText(reportLabel);
    select(bound, file(plannedText));
    expect(await screen.findByText(/شواهد تأیید نشد/)).toBeVisible();
    expect(screen.getByText(plannedResult)).toBeVisible();
    select(bound, file(raw));
    expect(await screen.findByLabelText(expectedPin)).toHaveValue('');
    select(independent, file(raw));
    expect(await screen.findByText(invalid)).toBeVisible();
    expect(screen.getByText(matching)).toBeVisible();
    expect(screen.queryByText(pinMatched)).toBeNull();
  });

  it('retries only the chosen standalone file and requires new independent build checks', async () => {
    const { input, container } = open();
    select(input, file(manifest));
    const drill = retryableFile(raw);
    select(await screen.findByLabelText(reportLabel), drill);
    await screen.findByRole('button', retryDrill);
    fireEvent.click(screen.getByText(summary));
    const picker = screen.getByLabelText(label);
    select(picker, file(plannedText));
    fireEvent.change(await screen.findByLabelText(standalonePin), {
      target: { value: previous.pin },
    });
    expect(screen.getByText(pinMatched)).toBeVisible();
    const next = retryableFile(rejectedText);
    select(picker, next);
    const retry = await screen.findByRole('button', retryStandalone);
    expect(screen.queryByText(plannedResult)).toBeNull();
    expect(screen.queryByText(rejectedResult)).toBeNull();
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(container.innerHTML).not.toMatch(/sensitive-filename|private-read-error/);
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(retry);
    expect(await screen.findByText(rejectedResult)).toBeVisible();
    expect(picker).toHaveFocus();
    expect(next.text).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', retryStandalone)).toBeNull();
    expect(screen.getByLabelText(standalonePin)).toHaveValue('');
    expect(screen.getByLabelText(rejectedPin + ' در تمرین مستقل')).toHaveValue('');
    expect(screen.queryByLabelText(expectedProfile)).toBeNull();
    expect(screen.queryByText(matching)).toBeNull();
    const cleared = retryableFile(plannedText);
    select(picker, cleared);
    await screen.findByRole('button', retryStandalone);
    fireEvent.click(screen.getByRole('button', { name: 'پاک کردن گزارش مستقل' }));
    expect(screen.queryByRole('button', retryStandalone)).toBeNull();
    expect(screen.queryByText(invalid)).toBeNull();
    expect(cleared.text).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', retryDrill)).toBeVisible();
    expect(drill.text).toHaveBeenCalledTimes(1);
  });

  it('discards malformed standalone retries and ignores late read errors after replacement', async () => {
    const { container } = open();
    fireEvent.click(screen.getByText(summary));
    const picker = screen.getByLabelText(label);
    select(picker, retryableFile(JSON.stringify({ ...rollback, recheckedTenants: 1 })));
    fireEvent.click(await screen.findByRole('button', retryStandalone));
    expect(await screen.findByText(invalid)).toBeVisible();
    expect(screen.queryByRole('button', retryStandalone)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText(plannedResult)).toBeNull();

    let reject!: (error: Error) => void;
    const slow = retryableFile(plannedText);
    slow.text.mockImplementation(
      () =>
        new Promise<string>((_, fail) => {
          reject = fail;
        }),
    );
    select(picker, slow);
    fireEvent.click(await screen.findByRole('button', retryStandalone));
    expect(screen.queryByRole('button', retryStandalone)).toBeNull();
    select(picker, file(rejectedText));
    await screen.findByText(rejectedResult);
    await act(async () => reject(new Error('private-late-error')));
    expect(screen.getByText(rejectedResult)).toBeVisible();
    expect(screen.queryByRole('button', retryStandalone)).toBeNull();
    expect(container.innerHTML).not.toContain('private-late-error');
  });

  it('drops stale reads and private data on failure, replacement, clearing, collapse and profile change', async () => {
    const { container, rerender } = open();
    fireEvent.click(screen.getByText(summary));
    const picker = screen.getByLabelText(label);
    const text = jest.fn().mockRejectedValue(new Error('private-error'));
    select(picker, { size: MAX_LIST_BYTES + 1, text });
    select(picker, { size: 10, text }, file(plannedText));
    expect(text).not.toHaveBeenCalled();
    expect(screen.getByText(invalid)).toBeVisible();
    expect(screen.queryByRole('button', retryStandalone)).toBeNull();
    select(picker, { size: 10, text });
    expect(await screen.findByText(invalid)).toBeVisible();
    expect(container.innerHTML).not.toContain('private-error');
    expect(screen.getByRole('button', retryStandalone)).toBeVisible();
    let resolve!: (value: string) => void;
    const slow = {
      size: plannedText.length,
      text: () =>
        new Promise<string>((done) => {
          resolve = done;
        }),
    };
    select(picker, slow);
    select(picker, file(rejectedText));
    await screen.findByText(rejectedResult);
    await act(async () => resolve(plannedText));
    expect(screen.getByText(rejectedResult)).toBeVisible();
    fireEvent.change(screen.getByLabelText(standalonePin), { target: { value: previous.pin } });
    select(picker, file(plannedText));
    await screen.findByText(plannedResult);
    expect(screen.getByLabelText(standalonePin)).toHaveValue('');
    select(picker, file(JSON.stringify({ ...rollback, private: 'private-value' })));
    expect(await screen.findByText(invalid)).toBeVisible();
    expect(screen.queryByLabelText(standalonePin)).toBeNull();
    expect(container.innerHTML).not.toContain('private-value');
    select(picker, slow);
    fireEvent.click(screen.getByRole('button', { name: 'پاک کردن گزارش مستقل' }));
    await act(async () => resolve(plannedText));
    expect(picker).toHaveFocus();
    expect(screen.queryByText(plannedResult)).toBeNull();
    select(picker, file(plannedText));
    await screen.findByText(plannedResult);
    fireEvent.click(screen.getByText(summary));
    await waitFor(() => expect(screen.queryByLabelText(standalonePin)).toBeNull());
    fireEvent.click(screen.getByText(summary));
    select(picker, slow);
    rerender(<ProvinceBackup source={hash('other')} services={services} />);
    await act(async () => resolve(plannedText));
    expect(screen.queryByText(plannedResult)).toBeNull();
  });
});

it('guides a fresh isolated rerun and accepts only a valid replacement for the selected dump', async () => {
  const { input, container } = open();
  select(input, file(manifest));
  const picker = await screen.findByLabelText(reportLabel);
  select(picker, file(JSON.stringify(interrupted)));
  expect(await screen.findByText(unfinished)).toHaveTextContent('بازیابی را تأیید نمی‌کند');
  const steps = screen.getByRole('list', { name: rerun });
  expect(steps).toHaveTextContent('توقف تمرین و پاک‌سازی کامل');
  expect(steps).toHaveTextContent('فهرست پشتیبان انتخاب‌شده و بایگانی‌های اصلی آن');
  expect(steps).toHaveTextContent('از ابتدا در محیطی جداگانه و خالی');
  expect(steps).toHaveTextContent('گزارش نهایی جدید');
  expect(screen.queryByText(matching)).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(container.innerHTML).not.toMatch(
    /private instruction|restart now|operator-directory|SIGTERM/,
  );
  for (const value of [source, recovery.pin, candidate.pin, hash(manifest)]) {
    expect(container.innerHTML).not.toContain(value);
  }
  expect(await axe(container)).toHaveNoViolations();

  expect(picker).toBeDisabled();
  await verifySet();
  select(picker, file(JSON.stringify(later)));
  expect(await screen.findByText(matching)).toBeVisible();
  expect(screen.queryByRole('list', { name: rerun })).toBeNull();
  fireEvent.change(screen.getByLabelText(expectedPin), { target: { value: recovery.pin } });
  expect(screen.getByText(pinMatched)).toBeVisible();

  select(picker, file(JSON.stringify(checkpoint)));
  expect(await screen.findByText(unfinished)).toBeVisible();
  expect(screen.queryByText(pinMatched)).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  select(picker, file('{"passed":false}'));
  expect(await screen.findByText(/شواهد تأیید نشد/)).toBeVisible();
  expect(screen.queryByRole('list', { name: rerun })).toBeNull();
});

it('requires a new inventory before retrying without all transaction owners', async () => {
  const { input } = open(services.filter(({ service }) => service !== 'procurement'));
  const subset = dumps.filter(({ database }) => database !== 'rasta_procurement');
  select(input, file(JSON.stringify({ profileDigest: source, dumps: subset })));
  const picker = await screen.findByLabelText(reportLabel);
  select(picker, file(JSON.stringify({ ...checkpoint, provinceCheck: { phase: 'preflight' } })));
  const steps = await screen.findByRole('list', { name: rerun });
  expect(steps).toHaveTextContent('پس از تکمیل نمایهٔ فعال، با فهرست پشتیبان تازه');
  expect(steps).not.toHaveTextContent('فهرست پشتیبان انتخاب‌شده');
});

it('rejects a different inventory before or after rollback', async () => {
  const { input, container } = open();
  select(input, file(manifest.trimEnd()));
  const picker = await screen.findByLabelText(reportLabel);
  const foreign = {
    ...checkpoint,
    provinceCheck: { phase: 'private phase', database: 'private-db' },
  };
  for (const text of [JSON.stringify(foreign), JSON.stringify(interrupted), raw]) {
    select(picker, file(text));
    expect(await screen.findByText(/شواهد با فهرست/)).toBeVisible();
    expect(container.innerHTML).not.toMatch(/private phase|private-db|private instruction/);
    expect(screen.queryByText(unfinished)).toBeNull();
    expect(screen.queryByText(matching)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  }
});

it('ignores superseded reads in both directions across a drill retry', async () => {
  const { input } = open();
  select(input, file(manifest));
  const picker = await screen.findByLabelText(reportLabel);
  const failed = JSON.stringify(interrupted);
  let finish!: (value: string) => void;
  const slow = {
    size: failed.length,
    text: () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  };
  select(picker, slow);
  select(picker, file(failed));
  await screen.findByText(unfinished);
  await act(async () => finish(raw));
  expect(screen.getByText(unfinished)).toBeVisible();
  expect(screen.queryByRole('textbox')).toBeNull();

  expect(picker).toBeDisabled();
  await verifySet();
  select(picker, slow);
  select(picker, file(JSON.stringify(later)));
  await screen.findByText(matching);
  await act(async () => finish(failed));
  expect(screen.getByText(matching)).toBeVisible();
  expect(screen.getByLabelText(expectedPin)).toBeVisible();
  expect(screen.queryByText(unfinished)).toBeNull();
});

it.each([
  { fault: '503', evidence: unhealthy, reason: 'پاسخ ۵۰۳ در بررسی سلامت' },
  { fault: 'exposed', evidence: exposed, reason: 'باز بودن غیرمجاز مسیر انبارها' },
])(
  'shows the $fault failure and reported recovery only for final evidence',
  async ({ fault, evidence, reason }) => {
    const { input, container } = open();
    select(input, file(manifest));
    const picker = await screen.findByLabelText(reportLabel);
    const text = writeReport(evidence);
    expect(check(text)).toBe(fault);
    select(picker, file(text));
    const outcome = await screen.findByText(/ساخت قبلی بازگردانده شد/);
    expect(outcome).toHaveTextContent(
      `طبق گزارش تمرین، ساخت پیشنهادی به‌دلیل ${reason} رد شد و ساخت قبلی بازگردانده شد`,
    );
    expect(outcome).not.toHaveTextContent(/پاداش/);
    expect(screen.getByText(/بازیابی واقعی پایگاه داده را تأیید نمی‌کند/)).toBeVisible();
    expect(screen.queryByLabelText(replacedPin)).toBeNull();
    fireEvent.change(screen.getByLabelText(rejectedPin), { target: { value: candidate.pin } });
    expect(screen.getByText(rejectedMatched)).toBeVisible();
    expect(screen.getByLabelText(expectedPin)).toHaveValue('');
    for (const secret of [
      report.temporary,
      report.recoveryId,
      report.project,
      exposed.failedRoute,
      source,
      candidate.pin,
    ]) {
      expect(container.innerHTML).not.toContain(secret);
    }
    select(
      picker,
      file(JSON.stringify({ ...report, province: evidence, cleanup: { passed: false } })),
    );
    expect(await screen.findByText(/شواهد تأیید نشد/)).toBeVisible();
    expect(screen.queryByText(/ساخت قبلی بازگردانده شد/)).toBeNull();
    expect(screen.queryByLabelText(rejectedPin)).toBeNull();
    expect(screen.queryByText(rejectedMatched)).toBeNull();
  },
);

it('distinguishes a planned rollback from rejection and checks the replaced build independently', async () => {
  const { input, container } = open();
  select(input, file(manifest));
  const picker = await screen.findByLabelText(reportLabel);
  select(picker, file(writeReport(planned)));
  const outcome = await screen.findByText(plannedRollback);
  expect(outcome).toHaveTextContent(/طبق گزارش تمرین، ساخت پیشنهادی بررسی سلامت را گذراند/);
  expect(outcome).toHaveTextContent(/ساخت قبلی بازگردانده شد/);
  expect(outcome).not.toHaveTextContent(/رد شد|خطای مسیر|۵۰۳|انبارها/);
  expect(screen.getByText(/شناسهٔ ساخت قبلی هنوز بررسی نشده است/)).toBeVisible();
  expect(screen.queryByLabelText(rejectedPin)).toBeNull();
  const replaced = screen.getByRole('textbox', { name: replacedPin });
  expect(replaced).toHaveAttribute('dir', 'ltr');
  expect(replaced).toHaveAttribute('autocomplete', 'off');
  expect(replaced).toHaveValue('');
  fireEvent.change(replaced, { target: { value: candidate.pin } });
  expect(screen.getByText(replacedMatched)).toHaveTextContent(/تمرین آفلاین/);
  expect(screen.getByText(/شناسهٔ ساخت قبلی هنوز بررسی نشده است/)).toBeVisible();
  for (const value of [
    previous.pin,
    candidate.pin,
    candidate.profileDigest,
    previous.dumpManifestSha256,
  ]) {
    expect(container.innerHTML).not.toContain(value);
  }

  const pin = screen.getByLabelText(expectedPin);
  fireEvent.change(pin, { target: { value: previous.pin } });
  expect(screen.getByText(pinMatched)).toHaveTextContent(
    /بازیابی در محیط عملیاتی را تأیید نمی‌کند/,
  );
  fireEvent.change(pin, { target: { value: candidate.pin } });
  expect(screen.getByRole('alert')).toHaveTextContent(/با شناسهٔ ساخت قبلی در گزارش هم‌خوان نیست/);
  expect(screen.queryByText(plannedRollback)).toBeNull();
  expect(screen.queryByText(pinMatched)).toBeNull();
  expect(screen.getByText(replacedMatched)).toBeVisible();

  select(picker, file(raw));
  expect(await screen.findByText(matching)).toBeVisible();
  expect(screen.queryByText(plannedRollback)).toBeNull();
  expect(screen.getByLabelText(expectedPin)).toHaveValue('');
  expect(screen.queryByLabelText(replacedPin)).toBeNull();
  expect(screen.queryByText(replacedMatched)).toBeNull();
  expect(screen.getByLabelText(rejectedPin)).toHaveValue('');
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([
  { evidence: planned, label: replacedPin, matched: replacedMatched, outcome: plannedRollback },
  { evidence: province, label: rejectedPin, matched: rejectedMatched, outcome: matching },
])(
  'rejects swapped, mismatched and malformed pins independently for $label',
  async ({ evidence, label, matched, outcome }) => {
    const { input, container } = open();
    select(input, file(manifest));
    select(await screen.findByLabelText(reportLabel), file(writeReport(evidence)));
    const proposed = await screen.findByLabelText(label);
    const restored = screen.getByLabelText(expectedPin);
    fireEvent.change(restored, { target: { value: candidate.pin } });
    fireEvent.change(proposed, { target: { value: previous.pin } });
    expect(screen.getAllByRole('alert')).toHaveLength(2);
    expect(restored).toHaveAccessibleDescription(/با شناسهٔ ساخت قبلی در گزارش هم‌خوان نیست/);
    expect(proposed).toHaveAccessibleDescription(
      /با شناسهٔ ساخت (جایگزین‌شده|ردشده) در گزارش هم‌خوان نیست/,
    );
    expect(screen.queryByText(outcome)).toBeNull();
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(screen.queryByText(matched)).toBeNull();

    fireEvent.change(restored, { target: { value: previous.pin } });
    const unexpected = hash('another candidate');
    fireEvent.change(proposed, { target: { value: unexpected } });
    expect(screen.getByRole('alert')).toHaveTextContent(/در گزارش هم‌خوان نیست/);
    expect(screen.getByText(pinMatched)).toBeVisible();
    expect(screen.queryByText(outcome)).toBeNull();
    expect(container.innerHTML).not.toContain(unexpected);
    fireEvent.change(proposed, { target: { value: candidate.pin } });
    expect(screen.getByText(matched)).toBeVisible();
    expect(screen.getByText(pinMatched)).toBeVisible();
    expect(screen.getByText(outcome)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(container.innerHTML).not.toContain(candidate.pin);
    expect(container.innerHTML).not.toContain(previous.pin);

    for (const value of [revision, candidate.pin.toUpperCase(), candidate.pin + '0']) {
      fireEvent.change(proposed, { target: { value } });
      expect(proposed).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByRole('alert')).toHaveTextContent(/دقیقاً ۶۴ نویسه/);
      expect(screen.queryByText(matched)).toBeNull();
      expect(screen.getByText(pinMatched)).toBeVisible();
      expect(screen.queryByText(outcome)).toBeNull();
      expect(container.innerHTML).not.toContain(value);
    }
    fireEvent.change(proposed, { target: { value: '' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(/شناسهٔ ساخت (جایگزین‌شده|ردشده) هنوز بررسی نشده است/)).toBeVisible();
    expect(screen.getByText(pinMatched)).toBeVisible();
  },
);

const candidateCases = [
  {
    evidence: planned,
    slot: 'replaced',
    label: replacedPin,
    fileLabel: replacedFileLabel,
    matched: replacedMatched,
    outcome: plannedRollback,
  },
  {
    evidence: province,
    slot: 'rejected',
    label: rejectedPin,
    fileLabel: rejectedFileLabel,
    matched: rejectedMatched,
    outcome: matching,
  },
];

it.each(candidateCases)(
  'compares independent digest files for the previous and $slot builds and detects swaps',
  async ({ evidence, fileLabel, label, matched, outcome }) => {
    const { input, container } = open();
    select(input, file(manifest));
    expect(screen.queryByLabelText(previousFileLabel)).toBeNull();
    select(await screen.findByLabelText(reportLabel), file(writeReport(evidence)));
    const old = await screen.findByLabelText(previousFileLabel);
    const next = screen.getByLabelText(fileLabel);
    expect(old).toHaveAccessibleName(previousFileLabel);
    expect(next).toHaveAccessibleDescription(/province-build-digest\.mjs.*مستقل از گزارش تمرین/);
    expect(old).not.toHaveAccessibleDescription(/JSON|targetDigest/);
    expect(next).not.toHaveAccessibleDescription(/JSON|targetDigest/);
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(screen.queryByText(matched)).toBeNull();
    const previousFile = digestFile(previous.pin);
    const candidateFile = digestFile(candidate.pin);
    select(old, candidateFile);
    select(next, previousFile);
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    expect(old).toHaveAccessibleDescription(/با شناسهٔ ساخت قبلی در گزارش هم‌خوان نیست/);
    expect(next).toHaveAccessibleDescription(
      /با شناسهٔ ساخت (جایگزین‌شده|ردشده) در گزارش هم‌خوان نیست/,
    );
    expect(screen.queryByText(outcome)).toBeNull();

    select(old, previousFile);
    expect(await screen.findByText(pinMatched)).toBeVisible();
    expect(next).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText(outcome)).toBeNull();
    select(next, candidateFile);
    expect(await screen.findByText(matched)).toHaveTextContent(pinMatched);
    expect(screen.getByText(outcome)).toBeVisible();
    expect(screen.getByText(profilePending)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    for (const control of [
      old,
      next,
      screen.getByLabelText(expectedPin),
      screen.getByLabelText(label),
    ])
      expect(control).toHaveValue('');
    for (const secret of [previous.pin, candidate.pin, previousFile.name])
      expect(container.innerHTML).not.toContain(secret);
  },
);

it.each(candidateCases)(
  'checks the $slot profile independently even when both builds match',
  async ({ evidence, slot, label, matched, outcome }) => {
    const { input, container } = open();
    select(input, file(manifest));
    const picker = await screen.findByLabelText(reportLabel);
    select(picker, file(writeReport(evidence)));
    const target = await screen.findByRole('textbox', { name: expectedProfile });
    expect(target).toHaveValue('');
    expect(target).toHaveAttribute('dir', 'ltr');
    expect(target).toHaveAttribute('autocomplete', 'off');
    expect(target).toHaveAccessibleDescription(/targetDigest.*مستقل از گزارش تمرین/);
    fireEvent.change(screen.getByLabelText(expectedPin), { target: { value: previous.pin } });
    fireEvent.change(screen.getByLabelText(label), { target: { value: candidate.pin } });
    expect(screen.getByText(profilePending)).toBeVisible();
    expect(screen.queryByText(profileMatched)).toBeNull();

    fireEvent.change(target, { target: { value: targetDigest.toUpperCase() } });
    expect(target).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent(
      /اثر انگشت نمایهٔ مقصد باید دقیقاً ۶۴ نویسه/,
    );
    expect(screen.queryByText(outcome)).toBeNull();
    fireEvent.change(target, { target: { value: targetDigest } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(outcome)).toBeVisible();
    expect(screen.getByText(profileMatched)).toHaveTextContent(
      /تمرین آفلاین.*بازیابی در محیط عملیاتی را تأیید نمی‌کند/,
    );
    expect(screen.queryByText(profilePending)).toBeNull();
    expect(container.innerHTML).not.toContain(targetDigest);

    const other = hash('another candidate profile for the same build pins');
    const changed = { ...previous, [slot]: { ...candidate, profileDigest: other } };
    select(picker, file(writeReport({ ...evidence, recovery: changed })));
    expect(screen.queryByText(profileMatched)).toBeNull();
    const next = await screen.findByLabelText(expectedProfile);
    expect(next).toHaveValue('');
    expect(screen.getByText(profilePending)).toBeVisible();
    fireEvent.change(screen.getByLabelText(expectedPin), { target: { value: previous.pin } });
    fireEvent.change(screen.getByLabelText(label), { target: { value: candidate.pin } });
    fireEvent.change(next, { target: { value: targetDigest } });
    expect(screen.getByRole('alert')).toHaveTextContent(
      /اثر انگشت نمایهٔ مقصد.*در گزارش هم‌خوان نیست/,
    );
    expect(screen.queryByText(outcome)).toBeNull();
    expect(screen.queryByText(profileMatched)).toBeNull();
    expect(screen.getByText(pinMatched)).toBeVisible();
    expect(screen.getByText(matched)).toBeVisible();
    expect(container.innerHTML).not.toContain(targetDigest);
    expect(container.innerHTML).not.toContain(other);
    fireEvent.change(next, { target: { value: '' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(profilePending)).toBeVisible();
  },
);

it.each(candidateCases)(
  'withholds comparisons when the $slot profile is missing',
  async ({ evidence, slot, label, outcome }) => {
    const { input } = open();
    select(input, file(manifest));
    const picker = await screen.findByLabelText(reportLabel);
    const missing = { ...previous, [slot]: { pin: candidate.pin, revision } };
    select(picker, file(writeReport({ ...evidence, recovery: missing })));
    expect(await screen.findByText(/شواهد تأیید نشد/)).toBeVisible();
    expect(screen.queryByText(outcome)).toBeNull();
    expect(screen.queryByLabelText(expectedProfile)).toBeNull();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(screen.queryByLabelText(label)).toBeNull();
  },
);

it('clears both checks when another report rejects a different build of the same revision', async () => {
  const { input } = open();
  select(input, file(manifest));
  const picker = await screen.findByLabelText(reportLabel);
  select(picker, file(raw));
  fireEvent.change(await screen.findByLabelText(rejectedPin), { target: { value: candidate.pin } });
  fireEvent.change(screen.getByLabelText(expectedPin), { target: { value: previous.pin } });
  expect(screen.getByText(rejectedMatched)).toBeVisible();
  expect(screen.getByText(pinMatched)).toBeVisible();

  const rebuilt = { ...candidate, pin: hash('rebuilt candidate') };
  select(picker, file(withProvince({ recovery: { ...recovery, rejected: rebuilt } })));
  expect(screen.queryByText(rejectedMatched)).toBeNull();
  expect(screen.queryByText(pinMatched)).toBeNull();
  const next = await screen.findByLabelText(rejectedPin);
  expect(next).toHaveValue('');
  expect(screen.getByLabelText(expectedPin)).toHaveValue('');
  fireEvent.change(next, { target: { value: candidate.pin } });
  expect(screen.getByRole('alert')).toHaveTextContent(/با شناسهٔ ساخت ردشده در گزارش هم‌خوان نیست/);
  fireEvent.change(next, { target: { value: rebuilt.pin } });
  expect(screen.getByText(rejectedMatched)).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  select(input, file(manifest.trimEnd()));
  expect(screen.queryByText(rejectedMatched)).toBeNull();
  expect(screen.queryByLabelText(rejectedPin)).toBeNull();
});

it('withholds the outcome and pin fields for mixed evidence or a different manifest', async () => {
  const { input } = open();
  select(input, file(manifest));
  const picker = await screen.findByLabelText(reportLabel);
  select(picker, file(writeReport(planned)));
  await screen.findByText(plannedRollback);
  fireEvent.change(screen.getByLabelText(expectedPin), { target: { value: previous.pin } });
  fireEvent.change(screen.getByLabelText(replacedPin), { target: { value: candidate.pin } });
  expect(screen.getByText(pinMatched)).toBeVisible();
  expect(screen.getByText(replacedMatched)).toBeVisible();
  select(picker, file(writeReport({ ...planned, recovery: mixed })));
  expect(await screen.findByText(/شواهد تأیید نشد/)).toBeVisible();
  expect(screen.queryByText(/ساخت قبلی بازگردانده شد/)).toBeNull();
  expect(screen.queryByLabelText(expectedPin)).toBeNull();
  expect(screen.queryByText(pinMatched)).toBeNull();
  expect(screen.queryByLabelText(replacedPin)).toBeNull();
  expect(screen.queryByText(replacedMatched)).toBeNull();

  select(input, file(manifest.trimEnd()));
  select(await screen.findByLabelText(reportLabel), file(writeReport(planned)));
  expect(await screen.findByText(/شواهد با فهرست/)).toBeVisible();
  expect(screen.queryByText(/ساخت قبلی بازگردانده شد/)).toBeNull();
  expect(screen.queryByLabelText(expectedPin)).toBeNull();
  expect(screen.queryByLabelText(replacedPin)).toBeNull();
});

it('binds to the exact original bytes, alone or with a restore list, without disclosing file data', async () => {
  const { input, container } = open();
  select(input, file(manifest));
  expect(await screen.findByText(/فهرست بازیابی بررسی نشده است/)).toBeVisible();
  select(screen.getByLabelText(reportLabel), file(raw));
  expect(await screen.findByText(matching)).toBeVisible();
  expect(screen.getByText(/بازیابی واقعی پایگاه داده را تأیید نمی‌کند/)).toBeVisible();
  expect(container.innerHTML).not.toMatch(
    /sensitive-filename|operator-directory|rasta_|profileDigest|dumpManifestSha256/,
  );
  for (const value of [source, recovery.pin, candidate.pin, revision, hash(manifest)]) {
    expect(container.innerHTML).not.toContain(value);
  }
  expect(await axe(container)).toHaveNoViolations();
  const restore = file(JSON.stringify({ profileDigest: source, targets: databases }));
  select(input, restore, file(manifest.trimEnd()));
  expect(screen.queryByText(matching)).toBeNull();
  select(await screen.findByLabelText(reportLabel), file(raw));
  expect(await screen.findByText(/شواهد با فهرست/)).toBeVisible();
  select(input, file(manifest), restore);
  select(await screen.findByLabelText(reportLabel), file(raw));
  expect(await screen.findByText(matching)).toBeVisible();
});

it('preserves coverage without enabling evidence for changed encoding or unavailable Web Crypto', async () => {
  const { input } = open();
  // File.text() stripped a leading UTF-8 BOM.
  select(input, { ...file(manifest), size: Buffer.byteLength(manifest) + 3 });
  await screen.findByText(/محاسبهٔ اثر انگشت فهرست ممکن نشد/);
  expect(screen.queryByLabelText(reportLabel)).toBeNull();
  jest.spyOn(window, 'crypto', 'get').mockReturnValue({} as Crypto);
  select(input, file(manifest));
  await screen.findByText(/محاسبهٔ اثر انگشت فهرست ممکن نشد/);
  expect(screen.getByText(/فهرست بازیابی بررسی نشده است/)).toBeVisible();
  expect(screen.queryByLabelText(reportLabel)).toBeNull();
});

it('retries the same drill file and binds all comparisons to the newly read builds', async () => {
  const { input, container } = open();
  select(input, file(manifest));
  const picker = await screen.findByLabelText(reportLabel);
  select(picker, file(raw));
  fireEvent.change(await screen.findByLabelText(expectedPin), { target: { value: previous.pin } });
  fireEvent.change(screen.getByLabelText(expectedProfile), { target: { value: targetDigest } });
  expect(screen.getByText(pinMatched)).toHaveTextContent(profileMatched);
  const finish = selectPendingFile(
    screen.getByLabelText(rejectedFileLabel),
    digestFile(candidate.pin),
  );

  const next = { ...candidate, pin: hash('next'), profileDigest: hash('next-profile') };
  const restoredPin = hash('restored');
  const reportFile = retryableFile(
    writeReport({ ...planned, recovery: { ...previous, pin: restoredPin, replaced: next } }),
  );
  reportFile.text.mockRejectedValueOnce(new Error('private-second-error'));
  select(picker, reportFile);
  for (let attempt = 0; attempt < 2; attempt++) {
    const retry = await screen.findByRole('button', retryDrill);
    expect(screen.getByText(/شواهد تأیید نشد/)).toBeVisible();
    expect(screen.queryByText(matching)).toBeNull();
    expect(screen.queryByText(plannedRollback)).toBeNull();
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(container.innerHTML).not.toMatch(
      /sensitive-filename|private-read-error|private-second-error/,
    );
    fireEvent.click(retry);
    expect(picker).toHaveFocus();
    expect(screen.queryByRole('button', retryDrill)).toBeNull();
  }
  expect(await screen.findByText(plannedRollback)).toBeVisible();
  expect(reportFile.text).toHaveBeenCalledTimes(3);
  await act(finish);
  expect(screen.queryByText(rejectedMatched)).toBeNull();
  expect(screen.getByText(profilePending)).toBeVisible();
  for (const [label, old, current] of [
    [expectedPin, previous.pin, restoredPin],
    [replacedPin, candidate.pin, next.pin],
    [expectedProfile, targetDigest, next.profileDigest],
  ] as const) {
    const field = screen.getByLabelText(label);
    expect(field).toHaveValue('');
    fireEvent.change(field, { target: { value: old } });
    expect(screen.getByRole('alert')).toHaveTextContent(/در گزارش هم‌خوان نیست/);
    expect(screen.queryByText(plannedRollback)).toBeNull();
    fireEvent.change(field, { target: { value: current } });
  }
  expect(screen.getByText(pinMatched)).toHaveTextContent(replacedMatched);
  expect(screen.getByText(profileMatched)).toHaveTextContent(
    /بازیابی در محیط عملیاتی را تأیید نمی‌کند/,
  );
});

it('ends retry on a readable malformed drill without showing recovery or build checks', async () => {
  const { input } = open();
  select(input, file(manifest));
  const picker = await screen.findByLabelText(reportLabel);
  select(picker, retryableFile(raw + '{'));
  fireEvent.click(await screen.findByRole('button', retryDrill));
  expect(await screen.findByText(/شواهد تأیید نشد/)).toBeVisible();
  expect(screen.queryByRole('button', retryDrill)).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText(matching)).toBeNull();
});

it('drops failed and pending drill retries on inventory changes and rechecks the manifest', async () => {
  const { input } = open();
  const restore = file(JSON.stringify({ profileDigest: source, targets: databases }));
  select(input, file(manifest));
  const slow = retryableFile(raw);
  let resolve!: (value: string) => void;
  slow.text.mockImplementation(
    () =>
      new Promise<string>((done) => {
        resolve = done;
      }),
  );
  select(await screen.findByLabelText(reportLabel), slow);
  fireEvent.click(await screen.findByRole('button', retryDrill));
  expect(screen.getByText(/در حال بررسی گزارش تمرین/)).toBeVisible();
  select(input, restore, file(manifest.trimEnd()));
  const picker = await screen.findByLabelText(reportLabel);
  await act(async () => resolve(raw));
  expect(screen.queryByText(matching)).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  select(picker, retryableFile(raw));
  fireEvent.click(await screen.findByRole('button', retryDrill));
  expect(await screen.findByText(/شواهد با فهرست/)).toBeVisible();
  expect(screen.queryByRole('button', retryDrill)).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();

  const failed = retryableFile(raw);
  select(picker, failed);
  await screen.findByRole('button', retryDrill);
  select(input, restore, file(manifest));
  await screen.findByLabelText(reportLabel);
  expect(screen.queryByRole('button', retryDrill)).toBeNull();
  expect(screen.queryByText(matching)).toBeNull();
  expect(failed.text).toHaveBeenCalledTimes(1);
});

it('checks the byte limit again on retry before calling the local report reader', async () => {
  const { input, container } = open();
  select(input, file(manifest));
  const picker = await screen.findByLabelText(reportLabel);
  const text = jest.fn().mockRejectedValueOnce(new Error('private-report-error'));
  const report = { size: MAX_LIST_BYTES, text };
  select(picker, report);
  const retry = await screen.findByRole('button', retryDrill);
  expect(text).toHaveBeenCalledTimes(1);

  // A failed read must not carry its previous size check into a new attempt.
  report.size = MAX_LIST_BYTES + 1;
  fireEvent.click(retry);
  expect(text).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/شواهد تأیید نشد/)).toBeVisible();
  expect(screen.queryByRole('button', retryDrill)).toBeNull();
  expect(screen.queryByText(matching)).toBeNull();
  expect(container.innerHTML).not.toContain('private-report-error');
});

it('rejects oversize reports before reading and suppresses reader errors', async () => {
  const { input, container } = open();
  select(input, file(manifest));
  const picker = await screen.findByLabelText(reportLabel);
  const text = jest.fn().mockRejectedValue(new Error('private-error'));
  select(picker, { size: MAX_LIST_BYTES + 1, text });
  expect(text).not.toHaveBeenCalled();
  expect(screen.getByText(/شواهد تأیید نشد/)).toBeVisible();
  expect(screen.queryByRole('button', retryDrill)).toBeNull();
  select(picker, { size: 12, text });
  expect(await screen.findByText(/شواهد تأیید نشد/)).toBeVisible();
  expect(container.innerHTML).not.toContain('private-error');
});

it('forgets evidence across replacement, reset and profile changes even when reads finish late', async () => {
  const { input, rerender } = open();
  select(input, file(manifest));
  const picker = await screen.findByLabelText(reportLabel);
  select(picker, file(raw));
  await screen.findByText(matching);
  fireEvent.change(screen.getByLabelText(expectedPin), { target: { value: recovery.pin } });
  fireEvent.change(screen.getByLabelText(rejectedPin), { target: { value: candidate.pin } });
  expect(screen.getByText(pinMatched)).toBeVisible();
  expect(screen.getByText(rejectedMatched)).toBeVisible();
  fireEvent.change(screen.getByLabelText(expectedProfile), { target: { value: targetDigest } });
  expect(screen.getByText(profileMatched)).toBeVisible();
  let resolve!: (value: string) => void;
  const slow = {
    size: raw.length,
    text: () =>
      new Promise<string>((done) => {
        resolve = done;
      }),
  };
  select(picker, slow);
  expect(screen.queryByText(matching)).toBeNull();
  expect(screen.queryByText(pinMatched)).toBeNull();
  expect(screen.queryByLabelText(expectedPin)).toBeNull();
  expect(screen.queryByText(rejectedMatched)).toBeNull();
  expect(screen.queryByLabelText(rejectedPin)).toBeNull();
  expect(screen.queryByText(profileMatched)).toBeNull();
  expect(screen.queryByLabelText(expectedProfile)).toBeNull();
  select(picker, file(withProvince({ databases: [] })));
  await screen.findByText(/پوشش سرویس‌ها در گزارش ناقص است/);
  await act(async () => resolve(raw));
  expect(screen.getByText(/پوشش سرویس‌ها در گزارش ناقص است/)).toBeVisible();
  expect(screen.queryByLabelText(expectedPin)).toBeNull();
  expect(screen.queryByLabelText(rejectedPin)).toBeNull();
  expect(screen.queryByLabelText(expectedProfile)).toBeNull();
  select(picker, slow);
  fireEvent.click(screen.getByRole('button', { name: 'پاک کردن نتیجه' }));
  await act(async () => resolve(raw));
  expect(screen.queryByLabelText(reportLabel)).toBeNull();
  select(input, file(manifest));
  const next = await screen.findByLabelText(reportLabel);
  expect(screen.queryByText(matching)).toBeNull();
  select(next, file(raw));
  await screen.findByText(matching);
  fireEvent.change(screen.getByLabelText(expectedPin), { target: { value: recovery.pin } });
  fireEvent.change(screen.getByLabelText(rejectedPin), { target: { value: candidate.pin } });
  expect(screen.getByText(pinMatched)).toBeVisible();
  expect(screen.getByText(rejectedMatched)).toBeVisible();
  expect(screen.getByLabelText(expectedProfile)).toHaveValue('');
  fireEvent.change(screen.getByLabelText(expectedProfile), { target: { value: targetDigest } });
  expect(screen.getByText(profileMatched)).toBeVisible();
  rerender(<ProvinceBackup source={hash('new profile')} services={services} />);
  expect(screen.queryByText(pinMatched)).toBeNull();
  expect(screen.queryByLabelText(expectedPin)).toBeNull();
  expect(screen.queryByText(rejectedMatched)).toBeNull();
  expect(screen.queryByLabelText(rejectedPin)).toBeNull();
  expect(screen.queryByText(profileMatched)).toBeNull();
  expect(screen.queryByLabelText(expectedProfile)).toBeNull();
  expect(screen.queryByText(matching)).toBeNull();
  expect(screen.queryByLabelText(reportLabel)).toBeNull();
});

it('rejects invalid local profiles and never trusts an embedded or substituted digest', async () => {
  const { input, container } = open();
  select(input, file(manifest));
  select(await screen.findByLabelText(reportLabel), file(raw));
  const picker = await screen.findByLabelText(profileFileLabel);
  const invalid = /بررسی فایل نمایهٔ پیشنهادی ممکن نشد/;
  const oversized = new File([' '.repeat(4097)], 'private-oversized.json');
  const read = jest.spyOn(oversized, 'slice');
  const duplicate = JSON.stringify(candidateProfile).replace(
    '"provinceId"',
    '"provin\\u0063eId":"private-other","provinceId"',
  );
  for (const files of [
    [profileFile(targetEvidence)],
    [profileFile({ ...candidateProfile, targetDigest })],
    [profileFile({ ...candidateProfile, provinceId: 'private other' })],
    [profileFile({ ...candidateProfile, provinceId: 'private\u200fother' })],
    [profileFile({ ...candidateProfile, modules: [] })],
    [profileFile({ ...candidateProfile, modules: ['parts', 'parts'] })],
    [profileFile({ ...candidateProfile, modules: ['unknown'] })],
    [profileFile({ ...candidateProfile, modules: ['rfq'] })],
    [new File([duplicate], 'private-duplicate.json')],
    [new File([Uint8Array.of(0xff)], 'private-encoding.json')],
    [profileFile(), profileFile()],
    [oversized],
  ]) {
    select(picker, ...files);
    expect(await screen.findByText(invalid)).toBeVisible();
    expect(screen.queryByText(profileMatched)).toBeNull();
  }
  expect(read).not.toHaveBeenCalled();
  select(picker, profileFile());
  expect(await screen.findByText(profileMatched)).toBeVisible();
  jest.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new Error('private-failure'));
  select(picker, profileFile());
  expect(screen.queryByText(profileMatched)).toBeNull();
  expect(await screen.findByText(invalid)).toBeVisible();
  expect(container.innerHTML).not.toMatch(/private-|private other/);
  expect(container.innerHTML).not.toContain(targetDigest);
});

it('discards late profile reads after a different report or newer comparison is selected', async () => {
  const { input } = open();
  select(input, file(manifest));
  const report = await screen.findByLabelText(reportLabel);
  select(report, file(raw));
  const finish = selectPendingFile(await screen.findByLabelText(profileFileLabel), profileFile());
  expect(screen.getByText(/در حال بررسی فایل نمایهٔ پیشنهادی/)).toBeVisible();
  select(report, file(writeReport(planned)));
  expect(await screen.findByText(plannedRollback)).toBeVisible();
  const hashing = jest.spyOn(crypto.subtle, 'digest');
  await act(async () => {
    await finish();
    await waitFor(() => expect(hashing).toHaveBeenCalledTimes(1));
    await hashing.mock.results[0].value;
  });
  expect(screen.getByText(profilePending)).toBeVisible();
  expect(screen.queryByText(profileMatched)).toBeNull();

  const finishNext = selectPendingFile(screen.getByLabelText(profileFileLabel), profileFile());
  fireEvent.change(screen.getByLabelText(expectedProfile), { target: { value: hash('other') } });
  await act(async () => {
    await finishNext();
    await waitFor(() => expect(hashing).toHaveBeenCalledTimes(2));
    await hashing.mock.results[1].value;
  });
  expect(screen.getByRole('alert')).toHaveTextContent(/در گزارش هم‌خوان نیست/);
  expect(screen.queryByText(profileMatched)).toBeNull();
});

it('replaces independent target evidence without changing the build pins', async () => {
  const { input, container } = open();
  expect(screen.queryByLabelText(targetLabel)).toBeNull();
  select(input, file(manifest));
  const report = await screen.findByLabelText(reportLabel);
  select(report, file(raw));
  const picker = await screen.findByLabelText(targetLabel);
  expect(picker).toHaveAccessibleName(targetLabel);
  expect(picker).toHaveAccessibleDescription(/فقط در همین مرورگر.*JSON تا ۴ کیلوبایت/);
  expect(picker).not.toHaveAccessibleDescription(/province-build-digest\.mjs/);
  const load = (value: unknown): void =>
    select(picker, new File([JSON.stringify(value) + '\n'], 'private-target.json'));
  fireEvent.change(screen.getByLabelText(expectedPin), { target: { value: previous.pin } });
  load(targetEvidence);
  expect(await screen.findByText(profileMatched)).toBeVisible();
  expect(screen.getByLabelText(expectedProfile)).toHaveValue('');
  expect(screen.getByLabelText(rejectedPin)).toHaveValue('');
  load({ ...targetEvidence, targetDigest: hash('another') });
  expect(screen.queryByText(profileMatched)).toBeNull();
  expect(await screen.findByRole('alert')).toHaveTextContent(/در گزارش هم‌خوان نیست/);
  expect(screen.queryByText(matching)).toBeNull();
  for (const invalid of [
    { ...targetEvidence, modules: ['rfq'] },
    { ...targetEvidence, modules: ['parts', 'parts'] },
    { ...targetEvidence, modules: ['procurement', 'parts'] },
    { ...targetEvidence, targetDigest: targetDigest.toUpperCase() },
    { ...targetEvidence, extra: true },
    null,
  ]) {
    load(invalid);
    expect(await screen.findByText(/فایل تطبیق مقصد معتبر نیست/)).toBeVisible();
    expect(screen.queryByText(profileMatched)).toBeNull();
  }
  load(targetEvidence);
  expect(await screen.findByText(profileMatched)).toBeVisible();
  expect(screen.getByText(pinMatched)).toBeVisible();
  expect(container.innerHTML).not.toContain(targetDigest);
  expect(container.innerHTML).not.toContain('private-target');
  select(picker, new File(['{"targetDigest":'], 'broken.json'));
  expect(screen.queryByText(profileMatched)).toBeNull();
  expect(await screen.findByText(/فایل تطبیق مقصد معتبر نیست/)).toBeVisible();
  expect(screen.getByText(pinMatched)).toBeVisible();
  expect(screen.queryByText(matching)).toBeNull();
  load(targetEvidence);
  expect(await screen.findByText(profileMatched)).toBeVisible();
  select(report, file(raw));
  expect(await screen.findByText(profilePending)).toBeVisible();
});

it('rejects report-derived, malformed and unreadable digest files without disclosing their contents', async () => {
  const { input, container } = open();
  select(input, file(manifest));
  select(await screen.findByLabelText(reportLabel), file(raw));
  const picker = await screen.findByLabelText(previousFileLabel);
  const manual = screen.getByLabelText(expectedPin);
  fireEvent.change(manual, { target: { value: previous.pin } });
  fireEvent.change(screen.getByLabelText(rejectedPin), { target: { value: candidate.pin } });
  expect(screen.getByText(pinMatched)).toBeVisible();
  const invalid = /فایل چکیدهٔ ساخت قبلی معتبر نیست/;
  const read = jest.spyOn(FileReader.prototype, 'readAsArrayBuffer');
  const disguisedReport = new File([raw], 'private-build.sha256');
  Object.defineProperty(disguisedReport, 'size', { value: digestFile(previous.pin).size });
  for (const files of [
    [],
    [digestFile(previous.pin), digestFile(candidate.pin)],
    [new File([], 'empty')],
    [new File([raw], 'private-build.sha256')],
    [disguisedReport],
    [digestFile(JSON.stringify({ pin: previous.pin }))],
    [digestFile(previous.pin + '\n' + candidate.pin)],
    [digestFile('\uFEFF' + previous.pin)],
    [digestFile(previous.pin + '\r')],
    [new File([previous.pin], 'missing-lf')],
    [digestFile(revision)],
  ]) {
    select(picker, ...files);
    expect(await screen.findByText(invalid)).toBeVisible();
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(screen.queryByText(matching)).toBeNull();
  }
  expect(read).not.toHaveBeenCalled();
  expect(manual).toHaveValue('');
  const prefix = previous.pin.slice(0, -1);
  for (const malformed of [
    digestFile(previous.pin.toUpperCase()),
    digestFile(prefix + ' '),
    digestFile(prefix + 'g'),
    new File([previous.pin + '\0'], 'wrong-terminator'),
    new File([prefix, new Uint8Array([0xff]), '\n'], 'broken-utf8'),
  ]) {
    select(picker, malformed);
    expect(await screen.findByText(invalid)).toBeVisible();
    expect(picker).toHaveAttribute('aria-invalid', 'true');
  }
  read.mockImplementationOnce(() => {
    throw new Error('private-read-error');
  });
  const valid = digestFile(previous.pin);
  select(picker, valid);
  expect(await screen.findByText(invalid)).toBeVisible();
  expect(screen.getByText(rejectedMatched)).toBeVisible();
  expect(screen.queryByText(matching)).toBeNull();
  for (const secret of [previous.pin, valid.name, report.temporary, 'private-read-error'])
    expect(container.innerHTML).not.toContain(secret);
  select(picker, valid);
  expect(await screen.findByText(pinMatched)).toBeVisible();
  expect(screen.getByText(matching)).toBeVisible();
});

function selectPendingFile(picker: HTMLElement, evidence: File): () => Promise<void> {
  return holdFileRead(() => select(picker, evidence));
}

function interruptRead(): void {
  jest.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementationOnce(function (
    this: FileReader,
  ) {
    this.dispatchEvent(new ProgressEvent('abort'));
    this.dispatchEvent(new ProgressEvent('loadend'));
  });
}

function holdFileRead(start: () => void): () => Promise<void> {
  let finish!: () => Promise<void>;
  jest.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementationOnce(function (
    this: FileReader,
    part: Blob,
  ) {
    finish = () =>
      new Promise<void>((done) => {
        this.addEventListener('loadend', () => done(), { once: true });
        this.readAsArrayBuffer(part);
      });
  });
  start();
  return finish;
}

describe('local recovery review checklist', () => {
  const inventory = JSON.stringify({ profileDigest: source, targets: databases });
  const backup = JSON.stringify({ profileDigest: source, dumps });
  const bound = (run: typeof province | typeof planned): string =>
    writeReport({ ...run, recovery: { ...run.recovery, dumpManifestSha256: hash(backup) } });
  const reference = (text: string, targets = inventory): string =>
    hash(JSON.stringify(['rasta-recovery-review-v1', backup, targets, text]));
  const repairPicker = 'جایگزینی فایل پشتیبان مبدأ';
  const download = { name: 'دریافت چک‌لیست بازبینی بازیابی' };
  const reviewPicker = 'انتخاب چک‌لیست قبلی';
  const retryReview = { name: 'تلاش دوباره برای خواندن چک‌لیست قبلی' };
  const reviewMatch = /تمام محتوای چک‌لیست قبلی با چک‌لیست این بررسی یکسان است/;
  const reviewMismatch = /چک‌لیست قبلی با چک‌لیست این بررسی یکسان نیست/;
  const reviewFile = (text: string): File => new File([text], 'private-review.txt');
  const link = (): HTMLElement | null => screen.queryByRole('link', download);
  const contents = (): string => {
    const control = screen.getByRole('link', download);
    const prefix = 'data:text/plain;charset=utf-8,';
    expect(control).toHaveAttribute('download', 'rasta-province-recovery-review.txt');
    const href = control.getAttribute('href') ?? '';
    expect(href.startsWith(prefix)).toBe(true);
    return decodeURIComponent(href.slice(prefix.length));
  };
  const change = (label: string, value: string): void => {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  };
  const verifyBuildsAndTarget = async (label = rejectedFileLabel): Promise<void> => {
    select(screen.getByLabelText(previousFileLabel), digestFile(previous.pin));
    select(screen.getByLabelText(label), digestFile(candidate.pin));
    change(expectedProfile, targetDigest);
    await screen.findByText(pinMatched);
    await screen.findByText(label === replacedFileLabel ? replacedMatched : rejectedMatched);
  };
  const verifyBuildsAndProfile = async (label = rejectedFileLabel): Promise<void> => {
    await verifySource();
    await verifyBuildsAndTarget(label);
  };
  const load = async (input: HTMLElement, targets = inventory): Promise<HTMLElement> => {
    select(input, file(targets), file(backup));
    const picker = await screen.findByLabelText(reportLabel);
    select(picker, file(bound(province)));
    await screen.findByLabelText(expectedPin);
    return picker;
  };

  it('retries the same local source profile and binds its exact bytes to the current manifest', async () => {
    const { input, container } = open();
    await load(input);
    await verifySet();
    await verifyBuildsAndProfile();
    const original = contents();
    const picker = screen.getByLabelText(sourceLabel);
    const reformatted = sourceProfileText.trimEnd();
    const selected = sourceFile(reformatted);
    const reads = jest.spyOn(selected, 'slice');
    interruptRead();
    select(picker, selected);
    const retry = await screen.findByRole('button', retrySource);
    expect(retry).toHaveAccessibleDescription(/خواندن همین فایل/);
    expect(picker).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText(sourceMatched)).toBeNull();
    expect(link()).toBeNull();
    expect(container.innerHTML).not.toContain(selected.name);

    const finish = holdFileRead(() => fireEvent.click(retry));
    expect(picker).toHaveFocus();
    expect(screen.getByText(/در حال بررسی نمایهٔ مبدأ/)).toBeVisible();
    expect(screen.queryByRole('button', retrySource)).toBeNull();
    expect(link()).toBeNull();
    await act(finish);
    expect(await screen.findByText(sourceMatched)).toBeVisible();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(picker).toHaveAttribute('aria-invalid', 'false');
    expect(screen.queryByRole('button', retrySource)).toBeNull();
    expect(contents()).toBe(
      original.replace(sourceReference(backup), sourceReference(backup, reformatted)),
    );
  });

  it('blocks malformed and mismatched source profiles after a failed read and retry', async () => {
    const { input, container } = open();
    await load(input);
    await verifySet();
    await verifyBuildsAndTarget();
    const picker = screen.getByLabelText(sourceLabel);
    for (const [selected, message] of [
      [sourceFile('{"provinceId":"private-broken"'), /خواندن یا بررسی نمایهٔ مبدأ ممکن نشد/],
      [profileFile(), sourceMismatch],
    ] as const) {
      jest.spyOn(selected, 'slice').mockImplementationOnce(() => {
        throw new Error('private-read-error');
      });
      select(picker, selected);
      const retry = await screen.findByRole('button', retrySource);
      expect(container.innerHTML).not.toContain('private-read-error');
      fireEvent.click(retry);
      expect(await screen.findByText(message)).toBeVisible();
      expect(picker).toHaveAttribute('aria-invalid', 'true');
      expect(screen.queryByRole('button', retrySource)).toBeNull();
      expect(screen.queryByText(sourceMatched)).toBeNull();
      expect(link()).toBeNull();
      expect(container.innerHTML).not.toContain('private-broken');
      expect(container.innerHTML).not.toContain(selected.name);
    }
  });

  it('discards a late source profile retry when the manifest changes within the same scope', async () => {
    const { input } = open();
    const first = backup + '\n';
    select(input, file(first));
    const picker = await screen.findByLabelText(sourceLabel);
    interruptRead();
    select(picker, sourceFile());
    const retry = await screen.findByRole('button', retrySource);
    const finish = holdFileRead(() => fireEvent.click(retry));

    await load(input);
    await verifySet();
    await verifyBuildsAndTarget();
    // Wait for the real bound digest before asserting that its stale result was discarded.
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const lateReference = new Promise<ArrayBuffer>((resolve) => {
      jest
        .spyOn(crypto.subtle, 'digest')
        .mockImplementationOnce(digest)
        .mockImplementationOnce((algorithm, data) => {
          const result = digest(algorithm, data);
          resolve(result);
          return result;
        });
    });
    await act(async () => {
      await finish();
      expect(Buffer.from(await lateReference).toString('hex')).toBe(sourceReference(first));
    });
    expect(screen.queryByText(sourceMatched)).toBeNull();
    expect(screen.queryByRole('button', retrySource)).toBeNull();
    expect(link()).toBeNull();
    await verifySource();
    expect(contents()).toContain(sourceReference(backup));
    expect(contents()).not.toContain(sourceReference(first));
  });

  it('requires a local source profile before review and withdraws the match on changed bytes', async () => {
    const { input, container } = open();
    expect(screen.queryByLabelText(sourceLabel)).toBeNull();
    await load(input);
    await verifySet();
    await verifyBuildsAndTarget();
    expect(link()).toBeNull();
    expect(screen.getByText('فایل نمایهٔ مبدأ را با فهرست پشتیبان تطبیق دهید.')).toBeVisible();
    const picker = screen.getByLabelText(sourceLabel);
    expect(picker).toHaveAccessibleDescription(/فقط در همین مرورگر.*JSON تا ۴ کیلوبایت/);
    // The synthetic ID also occurs in the static Persian instructions.
    const mentions = (): number => container.innerHTML.split(profile.provinceId).length - 1;
    const before = mentions();
    await verifySource();
    const saved = contents();
    expect(mentions()).toBe(before);
    expect(saved).not.toContain(profile.provinceId);
    select(screen.getByLabelText(reviewPicker), reviewFile(saved));
    await screen.findByText(reviewMatch);

    const otherProvince = 'بیگانه';
    const wrongProvince = profileFile({ ...profile, provinceId: otherProvince });
    expect(wrongProvince.size).toBe(profileFile(profile).size);
    const finish = selectPendingFile(picker, wrongProvince);
    expect(screen.queryByText(sourceMatched)).toBeNull();
    expect(screen.queryByText(reviewMatch)).toBeNull();
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();
    expect(link()).toBeNull();
    await act(finish);
    expect(await screen.findByText(sourceMismatch)).toBeVisible();
    expect(picker).toHaveAttribute('aria-invalid', 'true');
    expect(link()).toBeNull();
    expect(mentions()).toBe(before);
    for (const secret of [wrongProvince.name, otherProvince, source]) {
      expect(container.innerHTML).not.toContain(secret);
      expect(saved).not.toContain(secret);
    }

    await verifySource();
    expect(contents()).toBe(saved);
    expect(screen.queryByText(reviewMatch)).toBeNull();
    select(picker, profileFile());
    expect(await screen.findByText(sourceMismatch)).toBeVisible();
    expect(link()).toBeNull();
  });

  it('compares the exact verified source bytes and drops a pending checklist import on change', async () => {
    const { input } = open();
    await load(input);
    await verifySet();
    await verifyBuildsAndProfile();
    const original = contents();
    const saved = reviewFile(original);
    const finish = selectPendingFile(screen.getByLabelText(reviewPicker), saved);
    const reformatted = sourceProfileText.trimEnd();
    await verifySource(reformatted);
    await act(finish);
    expect(screen.queryByText(reviewMatch)).toBeNull();
    expect(contents()).toBe(
      original.replace(sourceReference(backup), sourceReference(backup, reformatted)),
    );
    select(screen.getByLabelText(reviewPicker), saved);
    await screen.findByText(reviewMismatch);
    await verifySource();
    select(screen.getByLabelText(reviewPicker), saved);
    expect(await screen.findByText(reviewMatch)).toBeVisible();
  });

  it('rejects malformed or substitute source profile files even with the right digest', async () => {
    const { input } = open();
    select(input, file(backup));
    const picker = await screen.findByLabelText(sourceLabel);
    for (const files of [
      [profileFile({ ...targetEvidence, targetDigest: source, modules: profile.modules })],
      [profileFile({ ...profile, modules: [...profile.modules, 'parts'] })],
      [new File(['{"provinceId":"other",', JSON.stringify(profile).slice(1)], 'duplicate.json')],
      [new File([new Uint8Array([0xff]), JSON.stringify(profile)], 'invalid.json')],
      [new File([JSON.stringify(profile).padEnd(4097)], 'oversize.json')],
      [profileFile(profile), profileFile(profile)],
      [],
    ]) {
      await verifySource();
      select(picker, ...files);
      expect(screen.queryByText(sourceMatched)).toBeNull();
      await waitFor(() => expect(picker).toHaveAttribute('aria-invalid', 'true'));
      expect(screen.queryByRole('button', retrySource)).toBeNull();
    }
  });

  it('discards a late source profile hash after another selection or inventory replacement', async () => {
    const { input } = open();
    select(input, file(backup));
    const picker = await screen.findByLabelText(sourceLabel);
    for (const replaceInventory of [false, true]) {
      let finish!: (value: ArrayBuffer) => void;
      const pending = new Promise<ArrayBuffer>((resolve) => {
        finish = resolve;
      });
      const hashing = jest.spyOn(crypto.subtle, 'digest').mockClear().mockReturnValueOnce(pending);
      select(picker, profileFile(profile));
      await waitFor(() => expect(hashing).toHaveBeenCalledTimes(1));
      if (replaceInventory) {
        select(input, file(backup));
        await screen.findByLabelText(sourceLabel);
      } else {
        select(picker, profileFile());
        await screen.findByText(sourceMismatch);
      }
      await act(async () => finish(Uint8Array.from(Buffer.from(source, 'hex')).buffer));
      expect(screen.queryByText(sourceMatched)).toBeNull();
      if (!replaceInventory) expect(screen.getByText(sourceMismatch)).toBeVisible();
    }
  });

  const replacementLabel = 'انتخاب گزارش تمرین جایگزین';
  const failedAttempt = {
    ...boundFailure,
    interrupted: false,
    signals: [],
    provinceInputs: { ...boundFailure.provinceInputs, dumpManifestSha256: hash(backup) },
    error: 'private diagnostics',
  };
  const stopped = JSON.stringify(failedAttempt);
  const stoppedRecovery = {
    ...failedAttempt,
    provinceInputs: undefined,
    provinceRecoveryInputs: failedAttempt.provinceInputs,
    provinceFailure: recoveryFailure.provinceFailure,
  };
  const rerunEvidence = {
    ...province,
    recovery: { ...recovery, dumpManifestSha256: hash(backup) },
  };
  const stoppedCleanup = {
    ...interrupted,
    province: { ...rerunEvidence, restartRecommendation: undefined },
    signals: [...interrupted.signals, { signal: 'SIGHUP', duringCleanup: true }],
    cleanup: { passed: true, orphanRetry: { retried: [123], remaining: [] } },
  };
  const repeat = JSON.stringify({ ...later, province: rerunEvidence });
  const recheckReport = { name: 'بررسی دوبارهٔ گزارش تمرین' };
  const replaceBackup = 'جایگزینی فهرست پشتیبان';
  const mismatch = async (input: HTMLElement, text = bound(province)) => {
    select(input, file(inventory), file(backup + '\n'));
    const reportFile = { ...file(text), text: jest.fn(async () => text) };
    select(await screen.findByLabelText(reportLabel), reportFile);
    await screen.findByText(/شواهد با فهرست/);
    expect(screen.queryByRole('button', recheckReport)).toBeNull();
    return reportFile;
  };

  it('explicitly rechecks a retained report against the corrected pair with fresh evidence', async () => {
    const { input, container } = open();
    await load(input);
    await verifySet();
    await verifyBuildsAndProfile();
    const saved = reviewFile(contents());
    select(screen.getByLabelText(reviewPicker), saved);
    await screen.findByText(reviewMatch);
    const retained = await mismatch(input);
    expect(link()).toBeNull();
    expect(screen.queryByText(reviewMatch)).toBeNull();
    await verifySet();
    const correctedTargets = inventory + '\n';
    select(input, file(backup), file(correctedTargets));
    const button = await screen.findByRole('button', recheckReport);
    expect(retained.text).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(screen.queryByText(matching)).toBeNull();
    expect(screen.queryByText(/یکپارچگی مجموعه نسبت به فهرست پشتیبان تأیید شد/)).toBeNull();
    expect(link()).toBeNull();
    for (const secret of [source, hash(backup), previous.pin, retained.name, report.recoveryId]) {
      expect(container.innerHTML).not.toContain(secret);
    }
    expect(await axe(container)).toHaveNoViolations();
    await verifySet();
    fireEvent.click(button);
    expect(await screen.findByLabelText(expectedPin)).toHaveValue('');
    expect(screen.getByLabelText(reportLabel)).toHaveFocus();
    expect(retained.text).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText(rejectedPin)).toHaveValue('');
    expect(screen.getByLabelText(expectedProfile)).toHaveValue('');
    expect(screen.queryByRole('button', recheckReport)).toBeNull();
    expect(screen.getByText(profilePending)).toBeVisible();
    expect(screen.queryByText(profileMatched)).toBeNull();
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(screen.queryByText(rejectedMatched)).toBeNull();
    expect(screen.queryByText(/یکپارچگی مجموعه نسبت به فهرست پشتیبان تأیید شد/)).toBeNull();
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();
    await verifyBuildsAndProfile();
    expect(link()).toBeNull();
    await verifySet();
    expect(contents()).toContain(reference(bound(province), correctedTargets));
    select(screen.getByLabelText(reviewPicker), saved);
    expect(await screen.findByText(reviewMismatch)).toBeVisible();
  });

  it('withholds the retained report for foreign or still mismatched manifests and foreign reports', async () => {
    const { input } = open();
    const retained = await mismatch(input);
    await verifySource();
    select(screen.getByLabelText(replaceBackup), file(backup.replace(source, hash('foreign'))));
    await screen.findByText(/با پیکربندی فعلی این استان هم‌خوانی ندارد/);
    expect(screen.queryByLabelText(sourceLabel)).toBeNull();
    expect(screen.queryByText(sourceMatched)).toBeNull();
    expect(screen.queryByRole('button', recheckReport)).toBeNull();
    expect(screen.queryByLabelText(reportLabel)).toBeNull();
    select(input, file(inventory.replace(source, hash('foreign'))), file(backup));
    await screen.findByText(/با پیکربندی فعلی این استان هم‌خوانی ندارد/);
    expect(screen.queryByLabelText(sourceLabel)).toBeNull();
    expect(screen.queryByText(sourceMatched)).toBeNull();
    expect(screen.queryByRole('button', recheckReport)).toBeNull();
    expect(screen.queryByLabelText(reportLabel)).toBeNull();
    select(input, file(inventory), file(backup + ' '));
    await screen.findByLabelText(reportLabel);
    expect(screen.queryByRole('button', recheckReport)).toBeNull();
    select(screen.getByLabelText(replaceBackup), file(backup));
    await screen.findByRole('button', recheckReport);
    expect(retained.text).toHaveBeenCalledTimes(1);
    select(
      screen.getByLabelText(reportLabel),
      file(bound(province).replace(source, hash('other'))),
    );
    await screen.findByText(/شواهد با فهرست/);
    select(input, file(inventory), file(backup));
    await screen.findByLabelText(reportLabel);
    expect(screen.queryByRole('button', recheckReport)).toBeNull();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(link()).toBeNull();
  });

  it('revalidates the file contents and forgets the retained report when cleared', async () => {
    const { input } = open();
    const retained = await mismatch(input);
    select(screen.getByLabelText(replaceBackup), file(backup));
    retained.text.mockResolvedValueOnce(bound(province).replace(source, hash('foreign')));
    fireEvent.click(await screen.findByRole('button', recheckReport));
    await screen.findByText(/شواهد با فهرست/);
    expect(screen.queryByRole('button', recheckReport)).toBeNull();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(link()).toBeNull();

    await mismatch(input);
    fireEvent.click(screen.getByRole('button', { name: 'پاک کردن نتیجه' }));
    select(input, file(inventory), file(backup));
    await screen.findByLabelText(reportLabel);
    expect(screen.queryByRole('button', recheckReport)).toBeNull();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
  });

  it('ignores a stale retained file read after a new manifest selection and report', async () => {
    const { input } = open();
    const retained = await mismatch(input);
    select(screen.getByLabelText(replaceBackup), file(backup));
    let finish!: (value: string) => void;
    retained.text.mockImplementationOnce(() => new Promise<string>((done) => (finish = done)));
    fireEvent.click(await screen.findByRole('button', recheckReport));
    expect(retained.text).toHaveBeenCalledTimes(2);
    select(input, file(inventory), file(backup));
    select(await screen.findByLabelText(reportLabel), file(bound(planned)));
    await screen.findByLabelText(replacedPin);
    await act(async () => finish(bound(province)));
    expect(screen.queryByLabelText(rejectedPin)).toBeNull();
    expect(screen.queryByRole('button', recheckReport)).toBeNull();
    await verifyBuildsAndProfile(replacedFileLabel);
    await verifySet();
    expect(contents()).toContain(reference(bound(planned)));
  });

  it('requires fresh dumps and a new run after rechecking a retained stopped report', async () => {
    const { input } = open();
    await mismatch(input, JSON.stringify(stoppedRecovery));
    select(screen.getByLabelText(replaceBackup), file(backup));
    const button = await screen.findByRole('button', recheckReport);
    await verifySet();
    fireEvent.click(button);
    const replacement = await screen.findByLabelText(replacementLabel);
    expect(replacement).toBeDisabled();
    expect(screen.queryByRole('button', recheckReport)).toBeNull();
    expect(link()).toBeNull();
    await verifySet();
    select(replacement, file(bound(province)));
    await screen.findByText(/شواهد با فهرست/);
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(screen.queryByRole('button', recheckReport)).toBeNull();
    select(replacement, file(repeat));
    await screen.findByLabelText(expectedPin);
    expect(link()).toBeNull();
    await verifyBuildsAndProfile();
    expect(contents()).toContain(reference(repeat));
  });

  it.each([
    ['unbound', { ...failedAttempt, provinceInputs: undefined }, unfinished],
    ['unclean', { ...failedAttempt, cleanup: { passed: false } }, unfinished],
    ['unclean recovery', { ...stoppedRecovery, cleanup: { passed: false } }, unfinished],
    [
      'interrupted with leftover processes',
      { ...stoppedCleanup, processGroups: [123] },
      unfinished,
    ],
    [
      'rollback interrupted during cleanup',
      {
        ...failedAttempt,
        provinceFailure: rollbackFailure.provinceFailure,
        interrupted: true,
        signals: interrupted.signals,
      },
      unfinished,
    ],
    [
      'foreign',
      { ...failedAttempt, provinceInputs: boundFailure.provinceInputs },
      /شواهد با فهرست/,
    ],
  ] as const)('withholds recheck and review for a %s failure', async (_, attempt, message) => {
    const { input, container } = open();
    const picker = await load(input);
    await verifySet();
    await verifyBuildsAndProfile();
    expect(link()).toBeVisible();
    select(picker, file(JSON.stringify(attempt)));
    await screen.findByText(message);
    expect(screen.queryByLabelText(replacementLabel)).toBeNull();
    expect(screen.getByLabelText('سرویس فایل پشتیبان')).toBeEnabled();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(link()).toBeNull();
    expect(container.textContent).not.toMatch(/private|rasta_|restart now|archive restore/);
  });

  it.each([
    ['rollback', { ...failedAttempt, provinceFailure: rollbackFailure.provinceFailure }],
    ['recovery', stoppedRecovery],
    ['cleanup', stoppedCleanup],
  ] as const)('rechecks all dumps after a %s stop', async (phase, attempt) => {
    const { input, container } = open();
    const picker = await load(input);
    await verifyBuildsAndProfile();
    await verifySet();
    expect(link()).toBeVisible();
    select(picker, file(JSON.stringify(attempt)));
    const replacement = await screen.findByLabelText(replacementLabel);
    expect(replacement).toBeDisabled();
    if (phase === 'recovery') {
      expect(screen.getByText(/در مرحلهٔ بررسی بازیابی متوقف شد/)).toHaveTextContent(
        'هم شناسهٔ پروژه و هم شناسهٔ بازیابی باید تازه باشند',
      );
      expect(screen.getByText(unfinished)).toBeVisible();
      expect(container.textContent).not.toContain('recovery verification');
    }
    if (phase === 'cleanup') {
      expect(screen.getByText(/تمرین هنگام پاک‌سازی قطع شد/)).toHaveTextContent(
        'هم شناسهٔ پروژه و هم شناسهٔ بازیابی باید تازه باشند',
      );
      expect(screen.getByText(unfinished)).toBeVisible();
      expect(screen.queryByText(matching)).toBeNull();
      expect(container.innerHTML).not.toMatch(/SIGTERM|SIGHUP|cleanup/);
    }
    expect(screen.getByText(/ابتدا همهٔ فایل‌های پشتیبان/)).toBeVisible();
    expect(screen.queryByLabelText('سرویس فایل پشتیبان')).toBeNull();
    expect(screen.queryByLabelText('انتخاب فایل پشتیبان')).toBeNull();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(link()).toBeNull();
    expect(container.textContent).not.toMatch(
      /private|rasta_|restart now|rollback verification|sensitive-filename/,
    );
    expect(container.innerHTML).not.toContain(candidate.pin);
    expect(container.innerHTML).not.toContain(report.recoveryId);
    expect(await axe(container)).toHaveNoViolations();
    const forced = retryableFile(repeat);
    select(replacement, forced);
    expect(forced.text).not.toHaveBeenCalled();
    select(screen.getByLabelText(setPicker), ...files.slice(1));
    await screen.findByText(/فایل پشتیبان را با هم انتخاب کنید/);
    expect(replacement).toBeDisabled();
    await verifySet();
    expect(replacement).toBeEnabled();
    if (phase === 'cleanup') {
      expect(screen.getByText(/همین ساخت‌ها و سناریو/)).toHaveTextContent(
        'در محیطی جداگانه و خالی از ابتدا تکرار کنید',
      );
      for (const change of [
        { pin: hash('other') },
        { rejected: { ...candidate, pin: hash('other') } },
      ]) {
        const changed = { ...rerunEvidence, recovery: { ...rerunEvidence.recovery, ...change } };
        select(replacement, file(JSON.stringify({ ...later, province: changed })));
        await screen.findByText(/شواهد با فهرست/);
        expect(screen.queryByLabelText(expectedPin)).toBeNull();
        expect(link()).toBeNull();
      }
    }
    select(replacement, file(bound(province)));
    await screen.findByText(/شواهد با فهرست/);
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(link()).toBeNull();
    select(replacement, file(repeat));
    await screen.findByLabelText(expectedPin);
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(link()).toBeNull();
    await verifyBuildsAndProfile();
    expect(contents()).toContain(reference(repeat));
  });

  it('rechecks one complete rerun without combining partial reports or carrying over review', async () => {
    const { input, container } = open();
    const picker = await load(input);
    await verifyBuildsAndProfile();
    await verifySet();
    const saved = reviewFile(contents());
    select(screen.getByLabelText(reviewPicker), saved);
    expect(await screen.findByText(reviewMatch)).toBeVisible();

    select(picker, file(bound(coverageGap.province)));
    const replacement = await screen.findByLabelText(replacementLabel);
    const gaps = { name: 'سرویس‌های دارای شواهد ناقص' };
    expect(screen.getByRole('list', gaps)).toHaveTextContent('فهرست پایگاه‌های دادهٔ تمرین');
    expect(screen.getByText(/شواهد چند گزارش با هم ترکیب نمی‌شوند/)).toBeVisible();
    expect(replacement).toBeDisabled();
    expect(replacement).toHaveAccessibleDescription(/ابتدا همهٔ فایل‌های پشتیبان/);
    expect(screen.queryByText(/تأیید بازگشت ناتمام/)).toBeNull();
    expect(screen.queryByLabelText('انتخاب فایل پشتیبان')).toBeNull();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(link()).toBeNull();
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();
    expect(screen.queryByText(reviewMatch)).toBeNull();
    expect(container.innerHTML).not.toContain(candidate.pin);
    expect(container.innerHTML).not.toContain(report.recoveryId);
    expect(await axe(container)).toHaveNoViolations();

    await verifySet();
    expect(replacement).toBeEnabled();
    select(replacement, file(repeat.replace(candidate.pin, hash('unrelated build'))));
    expect(await screen.findByText(/شواهد با فهرست/)).toBeVisible();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(link()).toBeNull();

    const complement = {
      ...rerunEvidence,
      restartRecommendation: {
        ...restartRecommendation,
        requiredRestores: requiredRestores.slice(1),
      },
    };
    select(replacement, file(JSON.stringify({ ...later, province: complement })));
    const remaining = await screen.findByRole('list', gaps);
    expect(remaining).toHaveTextContent('پیشنهاد راه‌اندازی دوباره');
    expect(remaining).not.toHaveTextContent('فهرست پایگاه‌های دادهٔ تمرین');
    expect(replacement).toBeDisabled();
    expect(screen.queryByText(matching)).toBeNull();
    expect(link()).toBeNull();
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();

    await verifySet();
    select(replacement, file(repeat));
    expect(await screen.findByText(/شواهد با فهرست/)).toBeVisible();
    const complete = JSON.stringify({ ...thirdRun, province: rerunEvidence });
    select(replacement, file(complete));
    expect(await screen.findByLabelText(expectedPin)).toHaveValue('');
    expect(screen.queryByRole('list', gaps)).toBeNull();
    expect(screen.queryByLabelText(replacementLabel)).toBeNull();
    expect(link()).toBeNull();
    await verifyBuildsAndProfile();
    expect(contents()).toContain(reference(complete));
    expect(contents()).toContain('مجوز بازیابی، راه‌اندازی یا استقرار نیست');
    select(screen.getByLabelText(reviewPicker), saved);
    expect(await screen.findByText(reviewMismatch)).toBeVisible();
  });

  it('rechecks the corrected dump after an early stop and requires one complete local rehearsal', async () => {
    const { input, container } = open();
    select(input, file(inventory), file(backup));
    const attempt = {
      ...failedAttempt,
      provinceInputs: {
        ...failedAttempt.provinceInputs,
        databases: earlyFailure.provinceInputs.databases,
      },
    };
    select(await screen.findByLabelText(reportLabel), file(JSON.stringify(attempt)));
    expect(await screen.findByText(unfinished)).toBeVisible();
    const replacement = screen.getByLabelText(replacementLabel);
    expect(replacement).toBeDisabled();
    const remaining = (databases.length - attempt.provinceInputs.databases.length).toLocaleString(
      'fa-IR',
    );
    expect(replacement).toHaveAccessibleDescription(
      new RegExp(`برای ${remaining} پایگاه دادهٔ بعدی نتیجه‌ای ثبت نشده است`),
    );
    expect(screen.getByLabelText('سرویس فایل پشتیبان')).toBeDisabled();
    expect(screen.getByLabelText('سرویس فایل پشتیبان')).toHaveDisplayValue(services[1].label);
    expect(container.textContent).not.toMatch(/private|rasta_|archive restore|restart now/);
    expect(container.innerHTML).not.toContain(candidate.pin);
    expect(container.innerHTML).not.toContain(report.recoveryId);
    const single = screen.getByLabelText('انتخاب فایل پشتیبان');
    select(single, files[0]);
    expect(await screen.findByText(/نام فایل با سرویس/)).toBeVisible();
    expect(replacement).toBeDisabled();
    select(single, files[1]);
    await waitFor(() => expect(replacement).toBeEnabled());
    expect(replacement).toHaveAccessibleDescription(
      /برای همهٔ پایگاه‌های داده در محیطی جداگانه و خالی از ابتدا/,
    );
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(link()).toBeNull();

    select(replacement, file(repeat.replace(candidate.pin, hash('another build'))));
    expect(await screen.findByText(/شواهد با فهرست/)).toBeVisible();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    const suffix = { ...rerunEvidence, databases: databases.slice(2) };
    select(replacement, file(JSON.stringify({ ...later, province: suffix })));
    expect(await screen.findByText(/شواهد چند گزارش با هم ترکیب نمی‌شوند/)).toBeVisible();
    expect(replacement).toBeDisabled();
    expect(screen.queryByLabelText('انتخاب فایل پشتیبان')).toBeNull();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(link()).toBeNull();

    await verifySet();
    const complete = JSON.stringify({ ...thirdRun, province: rerunEvidence });
    select(replacement, file(complete));
    expect(await screen.findByLabelText(expectedPin)).toHaveValue('');
    expect(link()).toBeNull();
    await verifyBuildsAndProfile();
    expect(contents()).toContain(reference(complete));
  });

  it('requires a new local database check and fresh report before rebuilding the review', async () => {
    const { input, container } = open();
    const picker = await load(input);
    await verifyBuildsAndProfile();
    await verifySet();
    const saved = reviewFile(contents());
    select(screen.getByLabelText(reviewPicker), saved);
    await screen.findByText(reviewMatch);
    select(picker, file(stopped));
    const replacement = await screen.findByLabelText(replacementLabel);
    expect(replacement).toBeDisabled();
    expect(screen.getByLabelText('سرویس فایل پشتیبان')).toBeDisabled();
    expect(screen.getByLabelText('سرویس فایل پشتیبان')).toHaveDisplayValue(services[1].label);
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(screen.queryByText(reviewMatch)).toBeNull();
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(link()).toBeNull();
    expect(container.textContent).not.toMatch(
      /private|rasta_|restart now|archive restore|sensitive-filename/,
    );
    expect(container.innerHTML).not.toContain(hash(backup));
    expect(container.innerHTML).not.toContain(candidate.pin);
    expect(container.innerHTML).not.toContain(report.recoveryId);
    expect(await axe(container)).toHaveNoViolations();
    const forced = retryableFile(repeat);
    select(replacement, forced);
    expect(forced.text).not.toHaveBeenCalled();
    const single = screen.getByLabelText('انتخاب فایل پشتیبان');
    select(single, new File([databases[1]], 'private.dump'));
    expect(await screen.findByText(/نام فایل با سرویس/)).toBeVisible();
    expect(container.textContent).not.toContain('private.dump');
    expect(replacement).toBeDisabled();
    select(single, new File(['x'.repeat(files[1].size)], files[1].name));
    expect(await screen.findByText(/اندازهٔ فایل یکسان است/)).toBeVisible();
    expect(replacement).toBeDisabled();
    const interruptedDump = new File([files[1]], files[1].name);
    jest.spyOn(interruptedDump, 'slice').mockReturnValueOnce(interruptedDump.slice(1));
    select(single, interruptedDump);
    const retry = await screen.findByRole('button', {
      name: 'تلاش دوباره برای خواندن فایل پشتیبان',
    });
    expect(replacement).toBeDisabled();
    expect(link()).toBeNull();
    fireEvent.click(retry);
    await screen.findByText(/اندازه و اثر انگشت فایل با فهرست پشتیبان این سرویس/);
    expect(replacement).toBeEnabled();
    expect(link()).toBeNull();
    select(replacement, file(bound(province)));
    await screen.findByText(/شواهد با فهرست/);
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(link()).toBeNull();
    select(replacement, file(repeat));
    await screen.findByLabelText(expectedPin);
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(link()).toBeNull();
    await verifyBuildsAndProfile();
    expect(link()).toBeNull();
    await verifySet();
    expect(contents()).toContain(reference(repeat));
    select(screen.getByLabelText(reviewPicker), saved);
    await screen.findByText(reviewMismatch);
  });

  it('discards delayed rechecks on inventory change and accepts a fresh complete set', async () => {
    const { input } = open();
    select(await load(input), file(stopped));
    await screen.findByLabelText(replacementLabel);
    const finish = selectPendingFile(screen.getByLabelText('انتخاب فایل پشتیبان'), files[1]);
    select(input, file(inventory), file(backup));
    select(await screen.findByLabelText(reportLabel), file(stopped));
    const replacement = await screen.findByLabelText(replacementLabel);
    await act(finish);
    expect(replacement).toBeDisabled();
    await verifySet();
    expect(replacement).toBeEnabled();
    select(replacement, retryableFile(repeat));
    fireEvent.click(await screen.findByRole('button', retryDrill));
    await screen.findByLabelText(expectedPin);
    expect(link()).toBeNull();
    await verifyBuildsAndProfile();
    expect(contents()).toContain(reference(repeat));
  });

  it('keeps recovery blocked if a previously checked source sibling changes during repair', async () => {
    const { input } = open();
    select(await load(input), file(stopped));
    const replacement = await screen.findByLabelText(replacementLabel);
    const reads = files.map((item) => jest.spyOn(item, 'slice'));
    const corrupt = new File([databases[1].toUpperCase()], files[1].name);
    select(screen.getByLabelText(setPicker), ...files.slice(2).reverse(), corrupt, files[0]);
    expect(await screen.findByLabelText(repairPicker)).toHaveAccessibleDescription(/ردیف ۲/);
    expect(reads[0]).toHaveBeenCalledTimes(1);
    expect(replacement).toBeDisabled();
    expect(link()).toBeNull();

    reads[0].mockReturnValueOnce(new Blob([databases[0].toUpperCase()]));
    select(screen.getByLabelText(repairPicker), files[1]);
    expect(await screen.findByLabelText(repairPicker)).toHaveAccessibleDescription(/ردیف ۱/);
    expect(screen.getByText(/اندازهٔ فایل یکسان است، اما اثر انگشت/)).toBeVisible();
    expect(replacement).toBeDisabled();
    expect(link()).toBeNull();

    const finish = selectPendingFile(screen.getByLabelText(repairPicker), files[0]);
    expect(replacement).toBeDisabled();
    expect(screen.getByLabelText(setPicker)).toBeDisabled();
    await act(finish);
    await waitFor(() => expect(replacement).toBeEnabled());
    expect(reads[0]).toHaveBeenCalledTimes(3);
    for (const read of reads.slice(1)) expect(read).toHaveBeenCalledTimes(1);
    expect(link()).toBeNull();
    select(replacement, file(repeat));
    await screen.findByLabelText(expectedPin);
    await verifyBuildsAndProfile();
    expect(contents()).toContain(reference(repeat));
  });

  it('discards an in-flight source repair even when the same manifest is selected again', async () => {
    const { input } = open();
    await load(input);
    await verifyBuildsAndProfile();
    const corrupt = new File([databases[0].toUpperCase()], files[0].name);
    select(screen.getByLabelText(setPicker), corrupt, ...files.slice(1));
    const finish = selectPendingFile(await screen.findByLabelText(repairPicker), files[0]);
    expect(link()).toBeNull();
    const sibling = jest.spyOn(files[1], 'slice');
    await load(input);
    await verifyBuildsAndProfile();
    await act(finish);
    expect(sibling).not.toHaveBeenCalled();
    expect(screen.queryByLabelText(repairPicker)).toBeNull();
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();
    expect(link()).toBeNull();
    await verifySet();
    expect(contents()).toContain(reference(bound(province)));
  });

  it('requires both original build digest files even when both manual pins match', async () => {
    const { input } = open();
    await load(input);
    await verifySource();
    await verifySet();
    change(expectedProfile, targetDigest);
    change(expectedPin, previous.pin);
    change(rejectedPin, candidate.pin);
    expect(screen.getByText(pinMatched)).toHaveTextContent(rejectedMatched);
    expect(screen.getByText(/ورود دستی فقط برای مقایسه است/)).toBeVisible();
    expect(link()).toBeNull();
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();

    select(screen.getByLabelText(previousFileLabel), digestFile(previous.pin));
    await screen.findByText(pinMatched);
    expect(link()).toBeNull();
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();
    select(screen.getByLabelText(rejectedFileLabel), digestFile(candidate.pin));
    expect(await screen.findByRole('link', download)).toBeVisible();
    expect(screen.getByLabelText(reviewPicker)).toBeVisible();
  });

  it.each([
    ['previous', previousFileLabel, previous.pin],
    ['candidate', rejectedFileLabel, candidate.pin],
  ] as const)(
    'revokes a matched handoff on a substituted %s digest file',
    async (_, label, pin) => {
      const { input, container } = open();
      await load(input);
      await verifySet();
      await verifyBuildsAndProfile();
      const saved = reviewFile(contents());
      select(screen.getByLabelText(reviewPicker), saved);
      expect(await screen.findByText(reviewMatch)).toBeVisible();

      const substituted = hash('another build of the same revision');
      select(screen.getByLabelText(label), digestFile(substituted));
      expect(link()).toBeNull();
      expect(screen.queryByLabelText(reviewPicker)).toBeNull();
      expect(screen.queryByText(reviewMatch)).toBeNull();
      expect(await screen.findByText(/سوابق ساخت و گزارش تمرین را بررسی کنید/)).toBeVisible();
      expect(link()).toBeNull();
      expect(screen.queryByLabelText(reviewPicker)).toBeNull();
      expect(container.innerHTML).not.toContain(substituted);

      select(screen.getByLabelText(label), digestFile(pin));
      const picker = await screen.findByLabelText(reviewPicker);
      expect(screen.queryByText(reviewMatch)).toBeNull();
      select(picker, saved);
      expect(await screen.findByText(reviewMatch)).toBeVisible();
    },
  );

  it.each(['previous', 'candidate'] as const)(
    'rejects the old checklist if the %s pin changes in both the report and its digest file',
    async (slot) => {
      const { input } = open();
      const picker = await load(input);
      await verifySet();
      await verifyBuildsAndProfile();
      const original = contents();
      const changed = hash('another build of the same revision');
      const next = {
        ...recovery,
        pin: slot === 'previous' ? changed : previous.pin,
        rejected: { ...candidate, pin: slot === 'candidate' ? changed : candidate.pin },
      };
      const updated = bound({ ...province, recovery: next });
      select(picker, file(updated));
      expect(screen.queryByLabelText(reviewPicker)).toBeNull();
      select(await screen.findByLabelText(previousFileLabel), digestFile(next.pin));
      select(screen.getByLabelText(rejectedFileLabel), digestFile(next.rejected.pin));
      change(expectedProfile, targetDigest);
      const reimport = await screen.findByLabelText(reviewPicker);
      expect(contents()).toBe(original.replace(reference(bound(province)), reference(updated)));
      select(reimport, reviewFile(original));
      expect(await screen.findByText(reviewMismatch)).toBeVisible();
      expect(screen.queryByText(reviewMatch)).toBeNull();
    },
  );

  it('withdraws both handoff controls and the previous match when one dump is missing', async () => {
    const { input } = open();
    await load(input);
    await verifyBuildsAndProfile();
    await verifySet();
    select(screen.getByLabelText(reviewPicker), reviewFile(contents()));
    expect(await screen.findByText(reviewMatch)).toBeVisible();
    select(screen.getByLabelText(setPicker), ...files.slice(1));
    expect(link()).toBeNull();
    expect(screen.queryByText(reviewMatch)).toBeNull();
    expect(await screen.findByText(/فایل پشتیبان را با هم انتخاب کنید/)).toBeVisible();
    expect(link()).toBeNull();
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();
    await verifySet();
    expect(screen.getByLabelText(reviewPicker)).toBeVisible();
    expect(screen.queryByText(reviewMatch)).toBeNull();
  });

  it('matches the canonical local profile and withdraws a reviewed checklist on either profile change', async () => {
    const { input, container } = open();
    expect(screen.queryByLabelText(profileFileLabel)).toBeNull();
    await load(input);
    await verifySource();
    const picker = screen.getByLabelText(profileFileLabel);
    expect(picker).toHaveAccessibleDescription(/فقط در همین مرورگر.*JSON تا ۴ کیلوبایت/);
    change(expectedProfile, hash('other'));
    select(picker, profileFile());
    expect(screen.getByLabelText(expectedProfile)).toHaveValue('');
    expect(await screen.findByText(profileMatched)).toBeVisible();
    change(expectedPin, previous.pin);
    change(rejectedPin, candidate.pin);
    await verifySet();
    expect(link()).toBeNull();
    select(screen.getByLabelText(previousFileLabel), digestFile(previous.pin));
    select(screen.getByLabelText(rejectedFileLabel), digestFile(candidate.pin));
    await screen.findByRole('link', download);
    const saved = contents();
    for (const changed of [profile, { ...candidateProfile, provinceId: 'private-other' }]) {
      select(screen.getByLabelText(reviewPicker), reviewFile(saved));
      expect(await screen.findByText(reviewMatch)).toBeVisible();
      select(picker, profileFile(changed));
      expect(screen.queryByText(profileMatched)).toBeNull();
      expect(screen.queryByText(reviewMatch)).toBeNull();
      expect(link()).toBeNull();
      expect(await screen.findByRole('alert')).toHaveTextContent(/در گزارش هم‌خوان نیست/);
      expect(screen.getByText(pinMatched)).toBeVisible();
      expect(screen.getByText(rejectedMatched)).toBeVisible();
      expect(container.innerHTML).not.toContain('private-other');
      select(picker, profileFile());
      await screen.findByText(profileMatched);
      expect(contents()).toBe(saved);
      expect(screen.queryByText(reviewMatch)).toBeNull();
    }
    expect(saved).not.toContain(profile.provinceId);
    for (const value of ['private-candidate', targetDigest]) {
      expect(container.innerHTML + saved).not.toContain(value);
    }
  });

  it('exports only checked coverage, fixed outcomes, blockers and the exact local bundle reference', async () => {
    const { input, container } = open();
    const picker = await load(input);
    await verifySource();
    select(screen.getByLabelText(previousFileLabel), digestFile(previous.pin));
    select(screen.getByLabelText(rejectedFileLabel), digestFile(candidate.pin));
    select(
      screen.getByLabelText(targetLabel),
      new File([JSON.stringify(targetEvidence)], 'private-plan.json'),
    );
    await screen.findByText(pinMatched);
    await screen.findByText(rejectedMatched);
    await screen.findByText(profileMatched);
    expect(link()).toBeNull();
    expect(screen.getByText('یکپارچگی مجموعهٔ کامل فایل‌های پشتیبان را بررسی کنید.')).toBeVisible();
    await verifySet();
    const text = contents();
    expect(text).toContain('چک‌لیست بازبینی بازیابی رستا — نسخهٔ ۳');
    expect(text).toContain('فایل‌های چکیدهٔ ساخت قبلی و ساخت ردشده');
    expect(text).toContain('هر دو فایل چکیدهٔ ساخت');
    expect(text.match(/[a-f0-9]{32,}/g)).toEqual([
      reference(bound(province)),
      sourceReference(backup),
    ]);
    expect(text).toContain(
      'هر ' + new Intl.NumberFormat('fa-IR').format(files.length) + ' پایگاه داده',
    );
    expect(text).toContain('سفارش مستقیم قطعه، تقاضای گروهی و استعلام محرمانه');
    expect(text).toContain('اثر انگشت نمایهٔ مقصد');
    expect(text).toMatch(matching);
    expect(text).toContain('ساخت ردشده را به کار نبرید');
    expect(text).toContain('اگر شناسهٔ بسته متفاوت است، ادامه ندهید');
    expect(text).toContain('پشتیبان قدیمی را روی داده‌های جاری ننویسید');
    expect(text).toContain('مجوز بازیابی، راه‌اندازی یا استقرار نیست');
    expect(text).not.toMatch(/rasta_|\.dump|private|sensitive|restore-drill|آزمایش|\/v1\/|\{|\}/);
    expect(await axe(container)).toHaveNoViolations();

    select(picker, file(bound(planned)));
    expect(link()).toBeNull();
    await screen.findByLabelText(replacedPin);
    expect(link()).toBeNull();
    await verifyBuildsAndProfile(replacedFileLabel);
    expect(contents()).toContain(reference(bound(planned)));
    expect(contents()).toContain('فایل‌های چکیدهٔ ساخت قبلی و ساخت جایگزین‌شده');
    expect(contents()).toMatch(plannedRollback);
    expect(contents()).not.toContain('ساخت ردشده');
    select(picker, file(raw));
    expect(link()).toBeNull();
    expect(await screen.findByText(/شواهد با فهرست/)).toBeVisible();
    expect(link()).toBeNull();
  });

  it('matches the exact export in a new session only after fresh local checks', async () => {
    const first = open();
    await load(first.input);
    await verifyBuildsAndProfile();
    await verifySet();
    const saved = reviewFile(contents());
    first.unmount();

    const { input, container } = open();
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();
    await load(input);
    await verifySet();
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();
    await verifyBuildsAndProfile();
    const picker = screen.getByLabelText(reviewPicker);
    expect(screen.queryByText(reviewMatch)).toBeNull();
    select(picker, saved);
    expect(await screen.findByText(reviewMatch)).toHaveTextContent(
      'آمادگی برای بازیابی را ثابت نمی‌کند',
    );
    expect(screen.getByText(/مجوز بازیابی، راه‌اندازی یا استقرار نیست/)).toBeVisible();
    expect(container).not.toHaveTextContent(saved.name);
    expect(picker).toHaveAttribute('aria-invalid', 'false');
    change(expectedProfile, source);
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();
    expect(screen.queryByText(reviewMatch)).toBeNull();
    change(expectedProfile, targetDigest);
    expect(screen.getByLabelText(reviewPicker)).toBeVisible();
    expect(screen.queryByText(reviewMatch)).toBeNull();
  });

  it('compares every byte, including unchecked tasks, and ignores a late match', async () => {
    const { input } = open();
    await load(input);
    await verifyBuildsAndProfile();
    await verifySet();
    const picker = screen.getByLabelText(reviewPicker);
    const text = contents();
    const saved = reviewFile(text);
    const edited = reviewFile(text.replace('□', '☑'));
    expect(edited.size).toBe(saved.size);
    const finish = selectPendingFile(picker, saved);
    expect(screen.getByText(/در حال تطبیق چک‌لیست قبلی/)).toBeVisible();
    select(picker, edited);
    expect(await screen.findByText(reviewMismatch)).toHaveTextContent('ادامه ندهید');
    await act(finish);
    expect(screen.queryByText(reviewMatch)).toBeNull();
    expect(picker).toHaveAttribute('aria-invalid', 'true');
    expect(contents()).toBe(text);
    select(picker, saved);
    expect(await screen.findByText(reviewMatch)).toBeVisible();
    const extra = reviewFile(text + '\n');
    const slice = jest.spyOn(extra, 'slice');
    select(picker, extra);
    expect(screen.queryByText(reviewMatch)).toBeNull();
    expect(await screen.findByText(reviewMismatch)).toBeVisible();
    expect(slice).not.toHaveBeenCalled();
  });

  it('retries the same unreadable checklist privately and never retries ambiguous selections', async () => {
    const { input, container } = open();
    await load(input);
    await verifyBuildsAndProfile();
    await verifySet();
    const picker = screen.getByLabelText(reviewPicker);
    const saved = reviewFile(contents());
    const read = jest.spyOn(saved, 'slice').mockReturnValueOnce(new Blob());
    select(picker, saved);
    await screen.findByRole('button', retryReview);
    select(picker, saved, saved);
    expect(screen.getByText('فقط یک فایل چک‌لیست انتخاب کنید.')).toBeVisible();
    expect(screen.queryByRole('button', retryReview)).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    read.mockClear().mockImplementationOnce(() => {
      throw new Error('private-error');
    });
    select(picker, saved);
    expect(await screen.findByText(/خواندن چک‌لیست ممکن نشد/)).toBeVisible();
    expect(container).not.toHaveTextContent(/private-review|private-error/);
    expect(screen.queryByText(reviewMatch)).toBeNull();
    fireEvent.click(screen.getByRole('button', retryReview));
    expect(picker).toHaveFocus();
    expect(await screen.findByText(reviewMatch)).toHaveTextContent(
      'آمادگی برای بازیابی را ثابت نمی‌کند',
    );
    expect(read).toHaveBeenCalledTimes(2);
    expect(picker).toHaveAttribute('aria-invalid', 'false');
    expect(screen.queryByRole('button', retryReview)).toBeNull();
    expect(container).not.toHaveTextContent(/private-review|private-error/);
  });

  it('rechecks every checklist byte on retry and drops the failed file when evidence is revoked', async () => {
    const { input } = open();
    await load(input);
    await verifyBuildsAndProfile();
    await verifySet();
    const picker = screen.getByLabelText(reviewPicker);
    const text = contents();
    const saved = reviewFile(text);
    const edited = reviewFile(text.replace('□', '☑'));
    expect(edited.size).toBe(saved.size);
    const read = jest
      .spyOn(saved, 'slice')
      .mockReturnValueOnce(new Blob())
      .mockReturnValueOnce(edited);
    select(picker, saved);
    fireEvent.click(await screen.findByRole('button', retryReview));
    expect(await screen.findByText(reviewMismatch)).toHaveTextContent('ادامه ندهید');
    expect(screen.queryByText(reviewMatch)).toBeNull();
    expect(screen.queryByRole('button', retryReview)).toBeNull();
    expect(contents()).toBe(text);

    read.mockReturnValueOnce(new Blob());
    select(picker, saved);
    await screen.findByRole('button', retryReview);
    change(expectedProfile, source);
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();
    change(expectedProfile, targetDigest);
    expect(screen.getByLabelText(reviewPicker)).toBeVisible();
    expect(screen.queryByRole('button', retryReview)).toBeNull();
    expect(screen.queryByText(reviewMatch)).toBeNull();
  });

  it('revokes the checklist on mismatches and ignores a late build read after manual correction', async () => {
    const { input } = open();
    await load(input);
    await verifySet();
    await verifyBuildsAndProfile();
    expect(link()).toBeVisible();
    const finish = selectPendingFile(
      screen.getByLabelText(previousFileLabel),
      digestFile(previous.pin),
    );
    expect(link()).toBeNull();
    change(expectedPin, candidate.pin);
    await act(finish);
    expect(link()).toBeNull();
    change(expectedPin, previous.pin);
    expect(link()).toBeNull();
    select(screen.getByLabelText(previousFileLabel), digestFile(previous.pin));
    expect(await screen.findByRole('link', download)).toBeVisible();
    change(rejectedPin, previous.pin);
    expect(link()).toBeNull();
    change(rejectedPin, candidate.pin);
    expect(link()).toBeNull();
    select(screen.getByLabelText(rejectedFileLabel), digestFile(candidate.pin));
    expect(await screen.findByRole('link', download)).toBeVisible();
    change(expectedProfile, source);
    expect(link()).toBeNull();
    change(expectedProfile, targetDigest);
    expect(link()).toBeVisible();
    const corrupt = new File([databases[0]!.toUpperCase()], files[0]!.name);
    select(screen.getByLabelText(setPicker), corrupt, ...files.slice(1));
    expect(link()).toBeNull();
    expect(await screen.findByText(/اندازهٔ فایل یکسان است، اما اثر انگشت/)).toBeVisible();
    expect(link()).toBeNull();
    const finishRepair = selectPendingFile(screen.getByLabelText(repairPicker), files[0]);
    expect(link()).toBeNull();
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();
    await act(finishRepair);
    await screen.findByRole('link', download);
    expect(contents()).toContain(reference(bound(province)));
  });

  it('requires both inventories again after replacements and clears the review on profile changes', async () => {
    const { input, rerender } = open();
    select(input, file(backup));
    select(await screen.findByLabelText(reportLabel), file(bound(province)));
    await screen.findByLabelText(expectedPin);
    await verifyBuildsAndProfile();
    await verifySet();
    expect(link()).toBeNull();
    expect(screen.getByText('فهرست بازیابی همین بسته را هم انتخاب کنید.')).toBeVisible();
    await load(input);
    await verifyBuildsAndProfile();
    expect(link()).toBeNull();
    await verifySet();
    expect(contents()).toContain(reference(bound(province)));
    const saved = reviewFile(contents());
    select(screen.getByLabelText(reviewPicker), saved);
    expect(await screen.findByText(reviewMatch)).toBeVisible();
    const replacement = inventory + '\n';
    const reloading = load(input, replacement);
    expect(link()).toBeNull();
    expect(screen.queryByText(reviewMatch)).toBeNull();
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();
    await reloading;
    expect(screen.queryByText(sourceMatched)).toBeNull();
    await verifyBuildsAndProfile();
    expect(link()).toBeNull();
    expect(screen.queryByLabelText(reviewPicker)).toBeNull();
    await verifySet();
    expect(contents()).toContain(reference(bound(province), replacement));
    expect(screen.queryByText(reviewMatch)).toBeNull();
    select(screen.getByLabelText(reviewPicker), saved);
    expect(await screen.findByText(reviewMismatch)).toBeVisible();
    select(screen.getByLabelText(reviewPicker), reviewFile(contents()));
    expect(await screen.findByText(reviewMatch)).toBeVisible();
    rerender(<ProvinceBackup source={targetDigest} services={services} />);
    expect(screen.queryByLabelText(sourceLabel)).toBeNull();
    expect(screen.queryByText(sourceMatched)).toBeNull();
    expect(link()).toBeNull();
    expect(screen.queryByText(reviewMatch)).toBeNull();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
  });

  it('never restores an older report after a late hash or offers a lossy bundle reference', async () => {
    const { input } = open();
    const picker = await load(input);
    await verifySet();
    await verifyBuildsAndProfile();
    expect(link()).toBeVisible();
    let finish!: (value: ArrayBuffer) => void;
    const pending = new Promise<ArrayBuffer>((resolve) => {
      finish = resolve;
    });
    const hashing = jest.spyOn(crypto.subtle, 'digest').mockReturnValueOnce(pending);
    select(picker, file(bound(province)));
    expect(link()).toBeNull();
    await waitFor(() => expect(hashing).toHaveBeenCalledTimes(1));
    select(picker, file(bound(planned)));
    await screen.findByLabelText(replacedPin);
    await verifyBuildsAndProfile(replacedFileLabel);
    await act(async () => finish(new ArrayBuffer(32)));
    expect(contents()).toContain(reference(bound(planned)));
    const decoded = file(bound(province));
    select(picker, { ...decoded, size: decoded.size + 3 });
    expect(await screen.findByText(/شناسهٔ بسته محاسبه نشد/)).toBeVisible();
    await verifyBuildsAndProfile();
    expect(link()).toBeNull();
  });
});

it('isolates pending build reads across file, manual and report replacements', async () => {
  const { input } = open();
  select(input, file(manifest));
  const report = await screen.findByLabelText(reportLabel);
  select(report, file(raw));
  const old = await screen.findByLabelText(previousFileLabel);
  const next = screen.getByLabelText(rejectedFileLabel);
  const manual = screen.getByLabelText(expectedPin);
  const previousFile = digestFile(previous.pin);
  const candidateFile = digestFile(candidate.pin);
  const finishWrong = selectPendingFile(old, candidateFile);
  const finishCandidate = selectPendingFile(next, candidateFile);
  expect(screen.getByText(/در حال بررسی فایل چکیدهٔ ساخت قبلی/)).toBeVisible();
  expect(screen.getByText(/در حال بررسی فایل چکیدهٔ ساخت ردشده/)).toBeVisible();
  expect(screen.queryByText(matching)).toBeNull();
  select(
    screen.getByLabelText(targetLabel),
    new File([JSON.stringify(targetEvidence)], 'plan.json'),
  );
  expect(await screen.findByText(profileMatched)).toBeVisible();
  expect(screen.queryByText(matching)).toBeNull();
  select(old, previousFile);
  expect(await screen.findByText(pinMatched)).toBeVisible();
  expect(screen.queryByText(matching)).toBeNull();
  await act(finishCandidate);
  await act(finishWrong);
  expect(screen.getByText(pinMatched)).toHaveTextContent(rejectedMatched);
  expect(screen.getByText(pinMatched)).toHaveTextContent(profileMatched);
  expect(screen.getByText(matching)).toBeVisible();

  const finishManual = selectPendingFile(old, previousFile);
  expect(screen.queryByText(pinMatched)).toBeNull();
  fireEvent.change(manual, { target: { value: candidate.pin } });
  await act(finishManual);
  expect(screen.getByRole('alert')).toHaveTextContent(/با شناسهٔ ساخت قبلی در گزارش هم‌خوان نیست/);
  expect(screen.getByText(rejectedMatched)).toBeVisible();
  expect(screen.queryByText(matching)).toBeNull();
  select(old, previousFile);
  expect(await screen.findByText(pinMatched)).toBeVisible();
  expect(manual).toHaveValue('');

  const finishReport = selectPendingFile(next, candidateFile);
  select(report, file(raw));
  await screen.findByText(/شناسهٔ ساخت قبلی هنوز بررسی نشده است/);
  await act(finishReport);
  expect(screen.getByText(/شناسهٔ ساخت ردشده هنوز بررسی نشده است/)).toBeVisible();
  expect(screen.queryByText(pinMatched)).toBeNull();
  expect(screen.queryByText(rejectedMatched)).toBeNull();
  expect(screen.getByText(profilePending)).toBeVisible();
});

it('keeps the latest manual comparison when a planned rollback target file finishes late', async () => {
  const { input } = open();
  select(input, file(manifest));
  select(await screen.findByLabelText(reportLabel), file(writeReport(planned)));
  const picker = await screen.findByLabelText(targetLabel);
  const manual = screen.getByLabelText(expectedProfile);
  fireEvent.change(screen.getByLabelText(replacedPin), { target: { value: candidate.pin } });
  fireEvent.change(manual, { target: { value: targetDigest } });
  expect(screen.getByText(profileMatched)).toBeVisible();

  const evidence = new File([JSON.stringify(targetEvidence)], 'target.json');
  const finish = selectPendingFile(picker, evidence);
  expect(manual).toHaveValue('');
  expect(screen.getByText(/در حال بررسی فایل تطبیق مقصد/)).toBeVisible();
  expect(screen.queryByText(profilePending)).toBeNull();
  expect(screen.queryByText(profileMatched)).toBeNull();
  expect(screen.queryByText(plannedRollback)).toBeNull();
  fireEvent.change(manual, { target: { value: hash('other target') } });
  await act(finish);
  expect(screen.getByRole('alert')).toHaveTextContent(/در گزارش هم‌خوان نیست/);
  expect(screen.queryByText(profileMatched)).toBeNull();
  expect(screen.queryByText(plannedRollback)).toBeNull();
  expect(screen.getByText(replacedMatched)).toBeVisible();

  select(picker, evidence);
  expect(await screen.findByText(profileMatched)).toBeVisible();
  expect(screen.getByText(plannedRollback)).toBeVisible();
  expect(screen.getByText(replacedMatched)).toBeVisible();
  expect(manual).toHaveValue('');
});

it('ignores late matches after replacing the target file or the whole drill report', async () => {
  const { input } = open();
  select(input, file(manifest));
  const report = await screen.findByLabelText(reportLabel);
  select(report, file(raw));
  const status = screen.getByText(/در حال بررسی گزارش تمرین/).closest('[role="status"]');
  const picker = await screen.findByLabelText(targetLabel);
  const evidence = new File([JSON.stringify(targetEvidence)], 'target.json');
  const finishFirst = selectPendingFile(picker, evidence);
  const other = { ...targetEvidence, targetDigest: hash('other target') };
  select(picker, new File([JSON.stringify(other)], 'other.json'));
  expect(await screen.findByRole('alert')).toHaveTextContent(/در گزارش هم‌خوان نیست/);
  await act(finishFirst);
  expect(screen.getByRole('alert')).toHaveTextContent(/در گزارش هم‌خوان نیست/);
  expect(screen.queryByText(profileMatched)).toBeNull();

  const finishSecond = selectPendingFile(picker, evidence);
  expect(status).toHaveTextContent(/در حال بررسی فایل تطبیق مقصد/);
  select(report, file(writeReport(planned)));
  expect(await screen.findByText(plannedRollback)).toBeVisible();
  await act(finishSecond);
  expect(status).toHaveTextContent(profilePending);
  expect(screen.queryByText(profileMatched)).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});
