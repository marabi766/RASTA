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
const rejected = {
  pin: hash('candidate'),
  profileDigest: hash(JSON.stringify([profile.provinceId, [...profile.modules, 'rewards'].sort()])),
  revision,
};
const recovery = {
  pin: hash('previous'),
  profileDigest: source,
  revision,
  rejected,
  databases,
  dumpManifestSha256: hash(manifest),
};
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

it.each([
  { fault: 'misrouted', evidence: province },
  { fault: 'exposed', evidence: exposed },
  { fault: '503', evidence: unhealthy },
])('compares only the previous pin for a verified $fault drill', ({ evidence, fault }) => {
  const result = inspectDrillDetails(writeReport(evidence), hash(manifest), source, services);
  expect(result.kind).toBe(fault);
  if (!('comparePreviousPin' in result)) throw new Error('Missing previous build comparison');
  expect(result.comparePreviousPin(recovery.pin)).toBe('match');
  expect(result.comparePreviousPin(rejected.pin)).toBe('mismatch');
  expect(result.comparePreviousPin(hash('same revision, different artifact'))).toBe('mismatch');
  expect(result.comparePreviousPin(revision)).toBe('invalid');
  expect(JSON.stringify(result)).not.toContain(recovery.pin);
});

it('withholds the pin check until the exact manifest, profile, cleanup and restore lists pass', () => {
  for (const result of [
    inspectDrillDetails(raw, hash(manifest.trimEnd()), source, services),
    inspectDrillDetails(raw, hash(manifest), hash('other profile'), services),
    inspectDrillDetails(
      JSON.stringify({ ...report, cleanup: { passed: false } }),
      hash(manifest),
      source,
      services,
    ),
    inspectDrillDetails(withProvince({ databases: [] }), hash(manifest), source, services),
  ]) {
    expect(result).not.toHaveProperty('comparePreviousPin');
  }
});

it('checks the restored build against the active profile and distinguishes the rejected build', () => {
  expect(check(raw)).toBe('misrouted');
  for (const change of [
    { ...rejected, rejected: { pin: recovery.pin, profileDigest: source, revision } },
    { rejected: { ...rejected, profileDigest: source } },
    { rejected: { ...rejected, revision: 'a'.repeat(40) } },
    { pin: rejected.pin },
    { dumpManifestSha256: hash('another dump list') },
  ]) {
    expect(check(withProvince({ recovery: { ...recovery, ...change } }))).toBe('mismatch');
  }
  expect(inspectDrill(raw, hash(manifest), hash('new profile'), services)).toBe('mismatch');
});

it('rejects contradictions between candidate health, failed route and restored routes', () => {
  for (const invalid of [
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
      { ...recovery, rejected: { ...rejected, pin: 'z'.repeat(64) } },
      { ...recovery, rejected: { ...rejected, profileDigest: '' } },
    ]) {
      expect(check(writeReport({ ...evidence, recovery: invalid }))).toBe('unverified');
    }
    expect(inspectDrill(writeReport(evidence), hash('other'), source, services)).toBe('mismatch');
    expect(
      inspectDrill(writeReport(evidence), hash(manifest), rejected.profileDigest, services),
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

function open() {
  const view = render(<ProvinceBackup source={source} services={services} />);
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
    for (const secret of [
      report.temporary,
      report.recoveryId,
      report.project,
      exposed.failedRoute,
      source,
      rejected.pin,
    ]) {
      expect(container.innerHTML).not.toContain(secret);
    }
    select(
      picker,
      file(JSON.stringify({ ...report, province: evidence, cleanup: { passed: false } })),
    );
    expect(await screen.findByText(/شواهد تأیید نشد/)).toBeVisible();
    expect(screen.queryByText(/ساخت قبلی بازگردانده شد/)).toBeNull();
  },
);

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
  for (const value of [source, recovery.pin, rejected.pin, revision, hash(manifest)]) {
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
  const expectedPin = 'شناسهٔ مورد انتظار ساخت قبلی';
  const pinMatched = /شناسهٔ ساخت قبلی با شناسهٔ مورد انتظار هم‌خوان است/;
  const { input, rerender } = open();
  select(input, file(manifest));
  const picker = await screen.findByLabelText(reportLabel);
  select(picker, file(raw));
  await screen.findByText(matching);
  fireEvent.change(screen.getByLabelText(expectedPin), { target: { value: recovery.pin } });
  expect(screen.getByText(pinMatched)).toBeVisible();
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
  select(picker, file(withProvince({ databases: [] })));
  await screen.findByText(/پوشش سرویس‌ها در گزارش ناقص است/);
  await act(async () => resolve(raw));
  expect(screen.getByText(/پوشش سرویس‌ها در گزارش ناقص است/)).toBeVisible();
  expect(screen.queryByLabelText(expectedPin)).toBeNull();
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
  expect(screen.getByText(pinMatched)).toBeVisible();
  rerender(<ProvinceBackup source={hash('new profile')} services={services} />);
  expect(screen.queryByText(pinMatched)).toBeNull();
  expect(screen.queryByLabelText(expectedPin)).toBeNull();
  expect(screen.queryByText(matching)).toBeNull();
  expect(screen.queryByLabelText(reportLabel)).toBeNull();
});
