import { createHash, webcrypto } from 'node:crypto';
import { parseProvinceProfile, provinceServices } from '@rasta/config';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { axe } from 'jest-axe';
import { ProvinceBackup } from './ProvinceBackup';
import { MAX_LIST_BYTES } from './province-backup';
import { inspectDrill } from './province-drill';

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
// province-restore-drill.mjs spreads the rollback result under report.province.
const province = {
  databases,
  candidateStatus: 200,
  failedRoute: '/v1/rewards/me',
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
};
const report = {
  version: 5,
  temporary: '/private/operator-directory',
  signals: [],
  startedAt: '2026-01-01T10:00:00.000Z',
  passed: true,
  fixture: 'synthetic provincial tenant markers',
  databases: [],
  cleanup: { passed: true },
  finishedAt: '2026-01-01T10:02:00.000Z',
  interrupted: false,
  province,
};
const raw = JSON.stringify(report, null, 2) + '\n';
const check = (text: string) => inspectDrill(text, hash(manifest), source, services);
const withProvince = (changes: Partial<typeof province>) =>
  JSON.stringify({ ...report, province: { ...province, ...changes } });

it('checks the restored build against the active profile and distinguishes the rejected build', () => {
  expect(check(raw)).toBe('matching');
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

it('requires complete, unique coverage in both copies of the database list', () => {
  const missing = databases.slice(1);
  expect(check(withProvince({ databases: missing }))).toBe('incomplete');
  expect(check(withProvince({ recovery: { ...recovery, databases: missing } }))).toBe('incomplete');
  expect(check(withProvince({ databases: [...databases].reverse() }))).toBe('matching');
  for (const extra of ['unexpected', databases[0]]) {
    expect(
      check(withProvince({ recovery: { ...recovery, databases: [...databases, extra] } })),
    ).toBe('mismatch');
  }
  const limited = services.filter(({ service }) => service !== 'procurement');
  const subset = databases.filter((db) => db !== 'rasta_procurement');
  const partial = withProvince({ databases: subset, recovery: { ...recovery, databases: subset } });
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
  const { input, rerender } = open();
  select(input, file(manifest));
  const picker = await screen.findByLabelText(reportLabel);
  select(picker, file(raw));
  await screen.findByText(matching);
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
  select(picker, file(withProvince({ databases: [] })));
  await screen.findByText(/پوشش سرویس‌ها در گزارش ناقص است/);
  await act(async () => resolve(raw));
  expect(screen.getByText(/پوشش سرویس‌ها در گزارش ناقص است/)).toBeVisible();
  select(picker, slow);
  fireEvent.click(screen.getByRole('button', { name: 'پاک کردن نتیجه' }));
  await act(async () => resolve(raw));
  expect(screen.queryByLabelText(reportLabel)).toBeNull();
  select(input, file(manifest));
  const next = await screen.findByLabelText(reportLabel);
  expect(screen.queryByText(matching)).toBeNull();
  select(next, file(raw));
  await screen.findByText(matching);
  rerender(<ProvinceBackup source={hash('new profile')} services={services} />);
  expect(screen.queryByText(matching)).toBeNull();
  expect(screen.queryByLabelText(reportLabel)).toBeNull();
});
