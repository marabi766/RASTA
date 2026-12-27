import { createHash, webcrypto } from 'node:crypto';
import { parseProvinceProfile, provinceServices } from '@rasta/config';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import { provinceProfile } from '@/server/province';
import { ProvinceConfiguration } from './ProvinceConfiguration';
import { inspectBackup, MAX_LIST_BYTES } from './province-backup';

jest.mock('@/server/province', () => ({ provinceProfile: jest.fn() }));

const profile = parseProvinceProfile({ provinceId: 'private-example', modules: ['parts'] });
const source = createHash('sha256')
  .update(JSON.stringify([profile.provinceId, ['parts']]))
  .digest('hex');
const services = [...provinceServices(profile)].map((service) => ({
  service,
  label: service.toUpperCase(),
}));
const targets = services.map(({ service }) => 'rasta_' + service.replaceAll('-', '_'));
const dumps = targets.map((database) => ({ database, bytes: 42, sha256: 'b'.repeat(64) }));
const restore = JSON.stringify({ profileDigest: source, targets });
const backup = JSON.stringify({ profileDigest: source, dumps });
const file = (text: string) => ({
  size: text.length,
  text: async () => text,
  name: 'never-render-operator-file.json',
});
const match = (contents: string[]) => inspectBackup(contents, source, services);

function open(active = profile) {
  jest.mocked(provinceProfile).mockReturnValue(active);
  const view = render(<ProvinceConfiguration />);
  const summary = screen.getByText('بررسی پوشش پشتیبان');
  fireEvent.click(summary);
  const input = screen.getByLabelText('انتخاب دو فهرست') as HTMLInputElement;
  return {
    ...view,
    input,
    summary,
    select: (...files: unknown[]) => fireEvent.change(input, { target: { files } }),
  };
}

it('counts all expected databases, in either order, without losing integer precision', () => {
  const large = JSON.stringify({
    profileDigest: source,
    dumps: dumps.map((x) => ({ ...x, bytes: Number.MAX_SAFE_INTEGER })).reverse(),
  });
  const result = {
    kind: 'listed',
    count: targets.length,
    bytes: BigInt(Number.MAX_SAFE_INTEGER) * BigInt(targets.length),
  };
  expect(match([restore, large])).toEqual(result);
  expect(match([large, restore])).toEqual(result);
  expect(inspectBackup([backup, restore], 'c'.repeat(64), services)).toEqual({ kind: 'mismatch' });
});

it.each(
  [
    [restore],
    [restore, backup, backup],
    [restore, restore],
    [backup, backup],
    ['null', restore],
    [restore, backup.replace('"bytes":42', '"bytes":1.2')],
    [restore, backup.replace('"bytes":42', '"bytes":9007199254740992')],
    [restore, backup.replace('"bytes":42', '"bytes":0')],
    [restore, backup.replace('"bytes":42', '"bytes":-1')],
    [restore, backup.replace('"bytes":42', '"bytes":"42"')],
    [restore, backup.replace('"bytes":42', '"byt\\u0065s":17,"bytes":42')],
    [restore.replace('"targets":', '"targets":[],"targets":'), backup],
    [restore, backup.replace('b'.repeat(64), 'A'.repeat(64))],
    [restore, backup.replace('b'.repeat(64), 'bad')],
    [restore, backup.replace('{"database":', '{"extra":false,"database":')],
    [restore, backup.replace(targets[0], targets[1])],
    [restore.replace(targets[0], targets[1]), backup],
    [restore.replace(targets[0], 'other-connection'), backup],
    [restore, backup.replace(targets[0], '__proto__')],
    [restore, backup.replace('{"profileDigest"', '{"password":"never-reveal","profileDigest"')],
    [restore, backup + ' '.repeat(MAX_LIST_BYTES)],
    [restore, '[broken'],
  ].map((contents) => ({ contents })),
)('rejects invalid pair %#', ({ contents }) => {
  expect(match(contents)).toEqual({ kind: 'invalid' });
});

it('compares in the browser, forgets filenames and never attests to the archive', async () => {
  const { container, select } = open();
  select(file(backup), file(restore));
  await screen.findByText(/سرویس موردنیاز را پوشش/);
  const status = within(
    screen.getByText(/سرویس موردنیاز را پوشش/).closest('[role=status]') as HTMLElement,
  );
  expect(status.getByText(/بازیابی را در محیط جداگانه/)).toBeVisible();
  expect(container.innerHTML).not.toMatch(
    /never-render|private-example|rasta_identity|sha256|profileDigest/,
  );
  expect(await axe(container)).toHaveNoViolations();
  select(file(backup), file(restore.replace(source, 'a'.repeat(64))));
  expect(await screen.findByText(/با پیکربندی فعلی این استان هم‌خوانی ندارد/)).toBeVisible();
  expect(screen.queryByText(/سرویس موردنیاز را پوشش/)).toBeNull();
});

it('names only expected services for incomplete lists, never file inputs', async () => {
  const { container, select } = open();
  select(
    file(
      JSON.stringify({
        profileDigest: source,
        targets: targets.filter((x) => x !== 'rasta_marketplace'),
      }),
    ),
    file(
      JSON.stringify({
        profileDigest: source,
        dumps: dumps.filter((x) => x.database !== 'rasta_identity'),
      }),
    ),
  );
  expect(await screen.findByText(/بازارگاه در فهرست بازیابی/)).toBeVisible();
  expect(screen.getByText(/هویت در فهرست پشتیبان/)).toBeVisible();
  select(file(restore), file(backup.replace(targets[0], 'forged-database')));
  expect(await screen.findByText(/دو فهرست معتبر/)).toBeVisible();
  expect(container.innerHTML).not.toContain('forged-database');
  expect(screen.queryByText(/بازارگاه در فهرست بازیابی/)).toBeNull();
});

it('never reads oversize files and handles a failed reader without exposing diagnostics', async () => {
  const { select, container } = open();
  const text = jest.fn().mockRejectedValue(new Error('secret-file-path'));
  select(file(restore), { size: MAX_LIST_BYTES + 1, text });
  expect(text).not.toHaveBeenCalled();
  select(file(restore), { size: 34, text });
  await screen.findByText(/خواندن فایل‌ها ممکن نشد/);
  expect(container.innerHTML).not.toContain('secret-file-path');
});

it('ignores a late result after replacement or reset', async () => {
  const { select, input } = open();
  let resolve!: (value: string) => void;
  const slow = {
    size: 37,
    text: () =>
      new Promise<string>((done) => {
        resolve = done;
      }),
  };
  select(slow, file(backup));
  select(file(restore), file('null'));
  await screen.findByText(/دو فهرست معتبر/);
  await act(async () => resolve(restore));
  expect(screen.getByText(/دو فهرست معتبر/)).toBeInTheDocument();
  select(slow, file(backup));
  fireEvent.click(screen.getByRole('button', { name: 'پاک کردن نتیجه' }));
  expect(input).toHaveFocus();
  await act(async () => resolve(restore));
  expect(screen.queryByText(/سرویس موردنیاز را پوشش/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'پاک کردن نتیجه' })).toBeNull();
});

describe('restore evidence for the active province', () => {
  const active = parseProvinceProfile({
    provinceId: profile.provinceId,
    modules: ['parts', 'procurement', 'rfq'],
  });
  const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
  const missing = { name: 'سرویس‌های دارای شواهد ناقص' };
  const matched = /شواهد تمرین با فهرست پشتیبان و نمایهٔ فعال هم‌خوان است/;

  beforeEach(() => {
    jest.spyOn(window, 'crypto', 'get').mockReturnValue(webcrypto as unknown as Crypto);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function openDrill(current = active) {
    const profileDigest = hash(JSON.stringify([current.provinceId, [...current.modules].sort()]));
    const requiredRestores: { service: string; database: string }[] = [
      ...provinceServices(current),
    ].map((service) => ({
      service,
      database: 'rasta_' + service.replaceAll('-', '_'),
    }));
    const databases = requiredRestores.map(({ database }) => database);
    const manifest = JSON.stringify({
      profileDigest,
      dumps: databases.map((database) => ({ database, bytes: 42, sha256: hash(database) })),
    });
    const revision = 'f'.repeat(40);
    const recovery = {
      pin: hash('previous'),
      profileDigest,
      revision,
      rejected: { pin: hash('candidate'), profileDigest: hash('other'), revision },
      databases,
      dumpManifestSha256: hash(manifest),
    };
    const restartRecommendation = {
      scope: 'isolated-rehearsal',
      slot: 'previous',
      requiredRestores,
    };
    const province = {
      databases,
      recovery,
      restartRecommendation,
      restored: 'previous',
      candidateStatus: 503,
      enabled: [
        '/v1/orders',
        '/v1/demand-requests',
        '/v1/aggregations',
        '/v1/rfqs',
        '/v1/rfqs/R1/quotations/mine',
      ],
      disabled: ['/v1/rewards/me', '/v1/warehouses', '/v1/insurance-policies'],
    };
    const { select, container } = open(current);
    select(file(manifest));
    const picker = await screen.findByLabelText('انتخاب گزارش تمرین');
    function importReport(changes: Partial<typeof province> = {}): void {
      const report = JSON.stringify({
        version: 5,
        fixture: 'synthetic provincial tenant markers',
        startedAt: '2026-01-01T10:00:00Z',
        finishedAt: '2026-01-01T10:01:00Z',
        passed: true,
        interrupted: false,
        databases: [],
        signals: [],
        cleanup: { passed: true },
        province: { ...province, ...changes },
      });
      fireEvent.change(picker, { target: { files: [file(report)] } });
    }
    return { container, importReport, databases, recovery, restartRecommendation };
  }

  it('names each missing service once, then replaces the findings on corrected reimport', async () => {
    const { importReport, databases, recovery, restartRecommendation, container } =
      await openDrill();
    const partial = databases.filter((db) => db !== 'rasta_marketplace');
    importReport({
      databases: partial,
      recovery: { ...recovery, databases: partial.filter((db) => db !== 'rasta_economic') },
      restartRecommendation: {
        ...restartRecommendation,
        requiredRestores: restartRecommendation.requiredRestores.filter(
          ({ service }) => service !== 'procurement',
        ),
      },
    });
    const gaps = within(await screen.findByRole('list', missing));
    expect(gaps.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'مالی در بخش بازیابی ثبت نشده است.',
      'بازارگاه در فهرست پایگاه‌های دادهٔ تمرین و بخش بازیابی ثبت نشده است.',
      'تدارکات در پیشنهاد راه‌اندازی دوباره ثبت نشده است.',
    ]);
    expect(screen.queryByText(matched)).toBeNull();
    expect(container.innerHTML).not.toMatch(/rasta_|never-render|private-example|profileDigest/);
    expect(await axe(container)).toHaveNoViolations();

    importReport();
    expect(await screen.findByText(matched)).toBeVisible();
    expect(screen.queryByRole('list', missing)).toBeNull();
    expect(screen.queryByText(/پوشش سرویس‌ها در گزارش ناقص است/)).toBeNull();

    importReport({ restartRecommendation: { ...restartRecommendation, requiredRestores: [] } });
    const allMissing = within(await screen.findByRole('list', missing));
    expect(allMissing.getAllByRole('listitem')).toHaveLength(databases.length);
    expect(screen.queryByText(matched)).toBeNull();
  });

  it('suppresses missing labels and untrusted names on any conflicting evidence', async () => {
    const { importReport, databases, recovery, restartRecommendation, container } =
      await openDrill();
    importReport({ databases: [] });
    expect(await screen.findByRole('list', missing)).toBeVisible();
    for (const conflict of [
      { recovery: { ...recovery, databases: ['forged-database'] } },
      { recovery: { ...recovery, databases: [databases[0], databases[0]] } },
      { recovery: { ...recovery, dumpManifestSha256: hash('other-manifest') } },
      {
        restartRecommendation: {
          ...restartRecommendation,
          requiredRestores: [{ service: 'forged-service', database: databases[0] }],
        },
      },
    ]) {
      importReport({ databases: [], ...conflict });
      expect(await screen.findByText(/شواهد با فهرست، نمایه یا مشخصات ساخت‌ها/)).toBeVisible();
      expect(container.innerHTML).not.toMatch(/forged-|rasta_|never-render/);
      expect(screen.queryByRole('list', missing)).toBeNull();
      expect(screen.queryByText(matched)).toBeNull();
    }
  });

  it('withholds a match when the active profile itself lacks a required transaction owner', async () => {
    const { importReport } = await openDrill(profile);
    importReport();
    expect(await screen.findByText(/پوشش سرویس‌ها در گزارش ناقص است/)).toBeVisible();
    expect(screen.queryByRole('list', missing)).toBeNull();
    expect(screen.queryByText(matched)).toBeNull();
  });
});
