import { createHash, webcrypto } from 'node:crypto';
import { parseProvinceProfile, provinceServices } from '@rasta/config';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { axe } from 'jest-axe';
import { ProvinceBackup } from './ProvinceBackup';
import { MAX_LIST_BYTES } from './province-backup';
import { inspectDrill, inspectDrillDetails } from './province-drill';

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
const dumps = databases.map((database) => ({ database, bytes: 42, sha256: hash(database) }));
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

it('recognizes checkpoints and unsuccessful finals without releasing recovery or build checks', () => {
  for (const evidence of [
    checkpoint,
    interrupted,
    { ...interrupted, province: undefined, cleanup: { passed: false } },
    { ...interrupted, interrupted: false, signals: [], cleanup: { passed: false } },
    { ...interrupted, province: { ...planned, restartRecommendation: undefined } },
    { ...interrupted, province: { ...unhealthy, restartRecommendation: undefined } },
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
const select = (input: HTMLElement, ...files: unknown[]): void => {
  fireEvent.change(input, { target: { files } });
};
const reportLabel = 'انتخاب گزارش تمرین';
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

  select(picker, file(raw));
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

  select(picker, slow);
  select(picker, file(raw));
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
    matched: replacedMatched,
    outcome: plannedRollback,
  },
  {
    evidence: province,
    slot: 'rejected',
    label: rejectedPin,
    matched: rejectedMatched,
    outcome: matching,
  },
];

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

it('rejects oversize reports before reading and suppresses reader errors', async () => {
  const { input, container } = open();
  select(input, file(manifest));
  const picker = await screen.findByLabelText(reportLabel);
  const text = jest.fn().mockRejectedValue(new Error('private-error'));
  select(picker, { size: MAX_LIST_BYTES + 1, text });
  expect(text).not.toHaveBeenCalled();
  expect(screen.getByText(/شواهد تأیید نشد/)).toBeVisible();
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
