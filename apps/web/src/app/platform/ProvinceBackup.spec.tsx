import { createHash, webcrypto } from 'node:crypto';
import { parseProvinceProfile, provinceServices } from '@rasta/config';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import { provinceProfile } from '@/server/province';
import { DestinationBackup, RollbackReview } from './ProvinceBackup';
import { ProvinceConfiguration } from './ProvinceConfiguration';
import { inspectBackup, MAX_DUMP_BYTES, MAX_LIST_BYTES, verifyRestoreSet } from './province-backup';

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
const singlePicker = 'انتخاب یک فهرست';
const chooseBackup = 'انتخاب فهرست پشتیبان';
const chooseRestore = 'انتخاب فهرست بازیابی';
const replaceRestore = 'جایگزینی فهرست بازیابی';
const replaceBackup = 'جایگزینی فهرست پشتیبان';
const reportPicker = 'انتخاب گزارش تمرین';
const dumpService = 'سرویس فایل پشتیبان';
const dumpPicker = 'انتخاب فایل پشتیبان';
const dumpSetPicker = 'انتخاب مجموعهٔ پشتیبان';
const replaceSource = 'جایگزینی فایل پشتیبان مبدأ';

function replace(label: string, ...files: unknown[]): void {
  fireEvent.change(screen.getByLabelText(label), { target: { files } });
}

function delayedFile(raw: string) {
  let resolve!: (value: string) => void;
  const pending = new Promise<string>((done) => {
    resolve = done;
  });
  return {
    input: { ...file(raw), text: () => pending },
    finish: async (): Promise<void> => {
      await act(async () => resolve(raw));
    },
  };
}

function delayNextByteRead(): () => Promise<void> {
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
  return () => finish();
}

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

it.each([
  { label: replaceRestore, pair: [file(backup), file('[broken')], correction: restore },
  {
    label: replaceBackup,
    pair: [file(backup.replace(targets[0], 'foreign')), file(restore)],
    correction: backup,
  },
])(
  'corrects one rejected inventory via $label without trusting file order or names',
  async ({ label, pair, correction }) => {
    const { select, container } = open();
    select(...pair);
    await screen.findByText(/دو فهرست معتبر/);
    expect(screen.queryByLabelText(reportPicker)).toBeNull();
    replace(label, file(correction));
    expect(await screen.findByText(/سرویس موردنیاز را پوشش/)).toBeVisible();
    expect(container.innerHTML).not.toMatch(/never-render|foreign|rasta_|profileDigest/);
  },
);

it('keeps only the validated partner through wrong roles, profiles, services and failed reads', async () => {
  const { select, container } = open();
  const text = jest.fn().mockResolvedValue(backup);
  const oversized = { size: MAX_LIST_BYTES + 1, text: jest.fn() };
  select(oversized, { ...file(backup), text });
  await screen.findByLabelText(replaceRestore);
  expect(screen.getByText(/فهرست پشتیبان در این صفحه نگه داشته شد/)).toBeVisible();
  expect(oversized.text).not.toHaveBeenCalled();
  expect(screen.queryByLabelText(replaceBackup)).toBeNull();

  replace(replaceRestore, file(restore.replace(source, 'c'.repeat(64))));
  await screen.findByText(/با پیکربندی فعلی این استان هم‌خوانی ندارد/);
  replace(replaceRestore, {
    size: 50,
    text: jest.fn().mockRejectedValue(new Error('private-path')),
  });
  await screen.findByText(/خواندن فایل‌ها ممکن نشد/);
  for (const files of [
    [file(restore.replace(targets[0], 'foreign-service'))],
    [file(backup)],
    [file(backup), file(restore)],
  ]) {
    replace(replaceRestore, ...files);
    await screen.findByText(/دو فهرست معتبر/);
    expect(screen.queryByLabelText(replaceBackup)).toBeNull();
    expect(screen.queryByText(/فهرست بازیابی بررسی نشده است/)).toBeNull();
    expect(screen.queryByLabelText(reportPicker)).toBeNull();
    expect(container.innerHTML).not.toMatch(/foreign-service|private-path|never-render/);
  }
  replace(replaceRestore, file(restore));
  await screen.findByText(/سرویس موردنیاز را پوشش/);
  expect(text).toHaveBeenCalledTimes(1);
});

it('rechecks missing services on both sides until both inventories are complete', async () => {
  const { select } = open();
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
  await screen.findByText(/بازارگاه در فهرست بازیابی/);
  replace(replaceRestore, file(restore));
  await screen.findByText(/هویت در فهرست پشتیبان/);
  expect(screen.queryByText(/بازارگاه در فهرست بازیابی/)).toBeNull();
  expect(screen.queryByLabelText(reportPicker)).toBeNull();
  replace(replaceBackup, file(backup));
  await screen.findByText(/سرویس موردنیاز را پوشش/);
  expect(screen.queryByText(/پوشش فهرست‌ها ناقص است/)).toBeNull();
});

it('drops the old pair on a fresh selection and never guesses between two valid dump lists', async () => {
  const { select } = open();
  select(file(restore), file(backup));
  await screen.findByLabelText(replaceBackup);
  select(file(backup), file(backup + '\n'));
  await screen.findByText(/دو فهرست معتبر/);
  expect(screen.queryByLabelText(replaceRestore)).toBeNull();
  expect(screen.queryByLabelText(replaceBackup)).toBeNull();
  expect(screen.queryByLabelText(reportPicker)).toBeNull();
});

it('forgets both inventories when the panel closes during a repair', async () => {
  const { select, summary } = open();
  select(file(restore), file('null'));
  await screen.findByLabelText(replaceBackup);
  const slow = delayedFile(backup);
  replace(replaceBackup, slow.input);
  fireEvent.click(summary);
  await waitFor(() => expect(screen.queryByLabelText(replaceBackup)).toBeNull());
  await slow.finish();
  fireEvent.click(summary);
  expect(screen.queryByLabelText(replaceRestore)).toBeNull();
  expect(screen.queryByLabelText(replaceBackup)).toBeNull();
  expect(screen.queryByText(/سرویس موردنیاز را پوشش/)).toBeNull();
});

it('discards late repairs after a newer attempt, reset or profile change', async () => {
  const { select, rerender } = open();
  select(file(restore), file('null'));
  await screen.findByLabelText(replaceBackup);
  const stale = delayedFile(backup);
  replace(replaceBackup, stale.input);
  replace(replaceBackup, file(backup.replace(targets[0], 'foreign-service')));
  await screen.findByText(/دو فهرست معتبر/);
  await stale.finish();
  expect(screen.getByText(/دو فهرست معتبر/)).toBeVisible();
  expect(screen.queryByLabelText(replaceRestore)).toBeNull();

  const discarded = delayedFile(backup);
  replace(replaceBackup, discarded.input);
  fireEvent.click(screen.getByRole('button', { name: 'پاک کردن نتیجه' }));
  await discarded.finish();
  expect(screen.queryByLabelText(replaceBackup)).toBeNull();
  expect(screen.queryByText(/سرویس موردنیاز را پوشش/)).toBeNull();

  select(file(restore), file(backup));
  await screen.findByLabelText(replaceBackup);
  const old = delayedFile(backup);
  replace(replaceBackup, old.input);
  jest
    .mocked(provinceProfile)
    .mockReturnValue(parseProvinceProfile({ ...profile, provinceId: 'other-example' }));
  rerender(<ProvinceConfiguration />);
  await old.finish();
  expect(screen.queryByLabelText(replaceBackup)).toBeNull();
  expect(screen.queryByLabelText(replaceRestore)).toBeNull();
  expect(screen.queryByText(/سرویس موردنیاز را پوشش/)).toBeNull();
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

describe('province recovery evidence', () => {
  const active = parseProvinceProfile({
    provinceId: profile.provinceId,
    modules: ['parts', 'procurement', 'rfq'],
  });
  const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
  const missing = { name: 'سرویس‌های دارای شواهد ناقص' };
  const configure = { name: 'بازگشت به پیکربندی استان' };
  const matched = /شواهد تمرین با فهرست پشتیبان و نمایهٔ فعال هم‌خوان است/;
  const expectedPin = 'شناسهٔ مورد انتظار ساخت قبلی';
  const expectedCandidatePin = 'شناسهٔ مورد انتظار ساخت ردشده';
  const previousFile = 'انتخاب فایل چکیدهٔ ساخت قبلی';
  const candidateFile = 'انتخاب فایل چکیدهٔ ساخت ردشده';
  const digestFile = (pin: string): File => new File([pin, '\n'], 'never-render-build.sha256');
  const reversedDigests = /چکیده‌های دو ساخت جابه‌جا شده‌اند/;
  const pinMatched = /شناسهٔ ساخت قبلی با شناسهٔ مورد انتظار هم‌خوان است/;
  const pinMismatch = /شناسهٔ مورد انتظار با شناسهٔ ساخت قبلی در گزارش هم‌خوان نیست/;
  const expectedProfile = 'اثر انگشت مورد انتظار نمایهٔ مقصد';
  const profileMatched = /اثر انگشت نمایهٔ ساخت ردشده با اثر انگشت نمایهٔ مقصد هم‌خوان است/;

  // jsdom supplies Crypto but may omit SubtleCrypto. Leave all other globals intact.
  const originalSubtle = Object.getOwnPropertyDescriptor(crypto, 'subtle');
  beforeEach(() => {
    Object.defineProperty(crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
  });
  afterEach(() => {
    if (originalSubtle) Object.defineProperty(crypto, 'subtle', originalSubtle);
    else Reflect.deleteProperty(crypto, 'subtle');
    jest.restoreAllMocks();
  });

  describe('repairing only the required rollback dumps', () => {
    const select = 'انتخاب فایل‌های لازم برای بازیابی';
    const repair = 'جایگزینی فایل پشتیبان لازم برای بازیابی';
    const download = { name: 'دریافت گزارش تطبیق بازگشت' };
    const changed = /اندازهٔ فایل یکسان است، اما اثر انگشت آن/;
    const verified = /اندازه و اثر انگشت هر ۲ فایل لازم برای بازیابی/;
    const contents = ['aa', 'bb'];
    const entries = contents.map((text, index) => ({
      database: targets[index],
      label: services[index].label,
      bytes: text.length,
      sha256: hash(text),
    }));
    const dump = (index: number, text = contents[index]): File =>
      new File([text], entries[index].database + '.dump');
    const pair = { drillReference: hash('drill'), rollbackReference: hash('rollback') };
    const common = {
      requiredRestores: entries.map(({ database }, i) => ({
        database,
        service: services[i].service,
      })),
      comparePreviousPin: jest.fn(),
      compareCandidatePin: jest.fn(),
      comparisons: {
        comparePreviousPin: 'build-file-match',
        compareCandidatePin: 'build-file-match',
      } as const,
      retainedFiles: {},
    };
    const props: Parameters<typeof RollbackReview>[0] = {
      enabled: true,
      entries,
      sourceReference: hash('source'),
      drill: {
        ...common,
        kind: 'planned',
        selection: 1,
        reference: pair.drillReference,
        profileBinding: { rollbackSelection: 2, reference: hash('profile') },
        compareRollback: jest.fn(),
        compareCandidateProfileDigest: jest.fn(),
      },
      rollback: {
        ...common,
        kind: 'offline-rollback',
        selection: 2,
        reference: pair.rollbackReference,
        matchesRevision: jest.fn(),
        compareRollbackProfileDigest: jest.fn(),
      },
    };
    const report = (): string => {
      const href = screen.getByRole('link', download).getAttribute('href')!;
      return decodeURIComponent(href.slice(href.indexOf(',') + 1));
    };
    const blocked = (): void => {
      expect(screen.queryByRole('link', download)).toBeNull();
      expect(screen.queryByLabelText('انتخاب گزارش قبلی تطبیق بازگشت')).toBeNull();
    };

    it('binds a single repair to both reports without rereading or exporting the other dump', async () => {
      const { container } = render(<RollbackReview {...props} />);
      const sibling = dump(1);
      const read = jest.spyOn(sibling, 'slice');
      replace(select, sibling, dump(0, 'xx'));
      blocked();
      expect(await screen.findByText(changed)).toHaveTextContent(entries[0].label);
      expect(screen.getByLabelText(repair)).not.toHaveAttribute('multiple');
      expect(read).toHaveBeenCalledTimes(1);
      blocked();
      replace(repair, dump(0), sibling);
      await screen.findByText(/فقط یک فایل پشتیبان انتخاب کنید/);
      blocked();
      replace(repair, sibling);
      await screen.findByText(/نام فایل با سرویس مشخص‌شده هم‌خوان نیست/);
      blocked();
      replace(repair, dump(0, 'x'));
      await screen.findByText(/اندازهٔ فایل با اندازهٔ ثبت‌شده/);
      blocked();
      replace(repair, dump(0, contents[1]));
      await screen.findByText(changed);
      blocked();
      replace(repair, dump(0));
      blocked();
      await screen.findByText(verified);
      expect(read).toHaveBeenCalledTimes(1);
      expect(screen.queryByLabelText(repair)).toBeNull();
      const checked = report();
      const rows = entries.map(({ database, bytes, sha256 }) => [database, bytes, sha256]);
      expect(checked).toContain('نسخهٔ ۴');
      expect(checked).toContain(
        hash(
          JSON.stringify([
            'rasta-rollback-dumps-v1',
            pair.drillReference,
            pair.rollbackReference,
            rows,
          ]),
        ),
      );
      for (const { database, sha256 } of entries) {
        expect(container.innerHTML).not.toContain(database);
        expect(checked).not.toContain(database);
        expect(checked).not.toContain(sha256);
      }
      replace(select, dump(0), dump(1));
      await screen.findByText(verified);
      expect(report()).toBe(checked);
    });

    it('requires both swapped contents to be repaired and still enforces the profile gate', async () => {
      const { rerender } = render(<RollbackReview {...props} sourceReference={null} />);
      replace(select, dump(0, contents[1]), dump(1, contents[0]));
      expect(await screen.findByText(changed)).toHaveTextContent(entries[0].label);
      replace(repair, dump(0));
      expect(await screen.findByText(changed)).toHaveTextContent(entries[1].label);
      blocked();
      rerender(<RollbackReview {...props} enabled={false} sourceReference={null} />);
      expect(screen.queryByLabelText(repair)).toBeNull();
      blocked();
      rerender(<RollbackReview {...props} sourceReference={null} />);
      replace(repair, dump(1));
      await screen.findByText(verified);
      blocked();
      rerender(<RollbackReview {...props} />);
      expect(report()).toContain('نسخهٔ ۴');
    });

    it('retains only verified rows and refuses to reuse them with a changed manifest or report', async () => {
      const current = (): boolean => true;
      const result = await verifyRestoreSet(
        [dump(0, 'x'), dump(1)],
        entries,
        pair,
        current,
        jest.fn(),
      );
      expect(result).toStrictEqual({
        kind: 'repair',
        entries,
        pair,
        verified: new Set([entries[1]]),
        failed: { index: 0, issue: 'size-mismatch' },
        remaining: [],
      });
      if (result?.kind !== 'repair') throw new Error('Expected a rollback repair');
      const next = [entries[0], { ...entries[1], sha256: hash('cc') }];
      const other = { ...pair, drillReference: hash('other') };
      const file = dump(0);
      const read = jest.spyOn(file, 'slice');
      await expect(
        verifyRestoreSet([file], next, pair, current, jest.fn(), result),
      ).resolves.toEqual({ kind: 'unbound' });
      await expect(
        verifyRestoreSet([file], entries, other, current, jest.fn(), result),
      ).resolves.toEqual({ kind: 'unbound' });
      expect(read).not.toHaveBeenCalled();
    });

    it('discards repair state on changed evidence and ignores late reads after report reselection', async () => {
      const { rerender } = render(<RollbackReview {...props} />);
      replace(select, dump(0, 'xx'), dump(1));
      await screen.findByLabelText(repair);
      const next = [entries[0], { ...entries[1], sha256: hash('cc') }];
      rerender(<RollbackReview {...props} entries={next} />);
      expect(screen.queryByLabelText(repair)).toBeNull();
      expect(report()).toContain('نسخهٔ ۳');
      replace(select, dump(0), dump(1));
      expect(await screen.findByText(changed)).toHaveTextContent(entries[1].label);
      let finish!: (value: ArrayBuffer) => void;
      const pending = new Promise<ArrayBuffer>((resolve) => {
        finish = resolve;
      });
      const hashing = jest.spyOn(crypto.subtle, 'digest').mockReturnValueOnce(pending);
      replace(repair, dump(1, 'cc'));
      await waitFor(() => expect(hashing).toHaveBeenCalledTimes(1));
      blocked();
      rerender(
        <RollbackReview {...props} entries={next} drill={{ ...props.drill, selection: 3 }} />,
      );
      await act(async () => finish(Uint8Array.from(Buffer.from(next[1].sha256, 'hex')).buffer));
      expect(hashing).toHaveBeenCalledTimes(1);
      expect(screen.queryByLabelText(repair)).toBeNull();
      expect(screen.queryByText(verified)).toBeNull();
      expect(report()).toContain('نسخهٔ ۳');
    });
  });

  describe('local integrity of selected dumps', () => {
    const bytes = Uint8Array.of(0, 255, 13, 10, 128, 42);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const original = new File([bytes], 'never-render-private.dump');
    const altered = new File([Uint8Array.of(0, 255, 13, 10, 128, 43)], original.name);
    const verified = /اندازه و اثر انگشت فایل با فهرست پشتیبان این سرویس هم‌خوان است/;
    const setVerified = /یکپارچگی مجموعه نسبت به فهرست پشتیبان تأیید شد/;
    const changed = /اندازهٔ فایل یکسان است، اما اثر انگشت آن/;
    const unsupported = /اندازهٔ فایل برای بررسی در مرورگر پشتیبانی نمی‌شود/;
    const unreadable = /خواندن فایل یا محاسبهٔ اثر انگشت ممکن نشد/;
    const manifest = dumpManifest();
    const originalFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
    const fetchRequest = jest.fn();
    beforeEach(() => {
      fetchRequest.mockClear();
      Object.defineProperty(globalThis, 'fetch', { configurable: true, value: fetchRequest });
    });
    afterEach(() => {
      if (originalFetch) Object.defineProperty(globalThis, 'fetch', originalFetch);
      else Reflect.deleteProperty(globalThis, 'fetch');
    });

    function dumpManifest(size = bytes.length): string {
      return JSON.stringify({
        profileDigest: source,
        dumps: dumps
          .map(({ database, sha256 }) => ({
            database,
            bytes: size,
            sha256: database === 'rasta_identity' ? digest : sha256,
          }))
          .reverse(),
      });
    }

    async function chooseService(name = 'هویت'): Promise<void> {
      const select = await screen.findByLabelText(dumpService);
      const option = within(select).getByRole('option', { name }) as HTMLOptionElement;
      fireEvent.change(select, { target: { value: option.value } });
    }

    describe('initial inventory retries', () => {
      const retry = { name: 'تلاش دوباره برای خواندن فهرست‌ها' };
      const mismatch = /با پیکربندی فعلی این استان هم‌خوانی ندارد/;
      const { manifest: list, databases, recovery, importReport } = drillFiles();
      const inventory = JSON.stringify({
        profileDigest: recovery.profileDigest,
        targets: databases,
      });
      const foreign = inventory.replace(recovery.profileDigest, hash('another profile'));

      function transient(raw: string) {
        return {
          ...file(raw),
          text: jest.fn().mockRejectedValueOnce(new Error('private-path')).mockResolvedValue(raw),
        };
      }

      it.each(['dumps', 'targets'])('rereads both lists when %s becomes readable', async (role) => {
        const { container, select, input } = open(active);
        const request = jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
        const store = jest.spyOn(Storage.prototype, 'setItem');
        const failed = transient(role === 'dumps' ? list : inventory);
        const partner = role === 'dumps' ? inventory : list;
        const read = jest.fn().mockResolvedValue(partner);
        const good = { ...file(partner), text: read };
        if (role === 'dumps') {
          replace(singlePicker, good);
          await screen.findByLabelText(chooseBackup);
          replace(chooseBackup, failed);
        } else {
          select(failed, good);
        }
        await screen.findByText(/خواندن فایل‌ها ممکن نشد/);
        expect(
          screen.getByLabelText(role === 'dumps' ? replaceBackup : replaceRestore),
        ).toBeVisible();
        expect(screen.queryByLabelText(reportPicker)).toBeNull();
        expect(container.innerHTML).not.toMatch(/private-path|never-render|rasta_|profileDigest/);
        fireEvent.click(screen.getByRole('button', retry));
        expect(input).toHaveFocus();
        await screen.findByText(/سرویس موردنیاز را پوشش/);
        expect(failed.text).toHaveBeenCalledTimes(2);
        expect(read).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole('button', retry)).toBeNull();
        expect(screen.queryByText(matched)).toBeNull();
        importReport();
        expect(await screen.findByText(matched)).toBeVisible();
        expect(screen.getByText(/این بررسی داده‌ای را بازیابی نمی‌کند/)).toBeVisible();
        expect(request).not.toHaveBeenCalled();
        expect(fetchRequest).not.toHaveBeenCalled();
        expect(store).not.toHaveBeenCalled();
      });

      it('keeps individual picks in pairing mode and retries only transient failures', async () => {
        const { select } = open(active);
        replace(singlePicker, transient(list));
        fireEvent.click(await screen.findByRole('button', retry));
        await screen.findByLabelText(chooseRestore);
        expect(screen.queryByLabelText(reportPicker)).toBeNull();
        const oversized = { size: MAX_LIST_BYTES + 1, text: jest.fn() };
        select(transient(list), oversized);
        await screen.findByText(/دو فهرست معتبر/);
        expect(oversized.text).not.toHaveBeenCalled();
        expect(screen.queryByRole('button', retry)).toBeNull();
      });

      it('rejects a changed profile digest on the retained side and allows manual repair', async () => {
        const read = jest.fn().mockResolvedValueOnce(inventory).mockResolvedValue(foreign);
        open(active);
        replace(singlePicker, { ...file(inventory), text: read });
        await screen.findByLabelText(chooseBackup);
        replace(chooseBackup, transient(list));
        fireEvent.click(await screen.findByRole('button', retry));
        await screen.findByText(mismatch);
        expect(screen.queryByRole('button', retry)).toBeNull();
        expect(screen.queryByLabelText(reportPicker)).toBeNull();
        replace(replaceRestore, file(inventory));
        await screen.findByLabelText(reportPicker);
        importReport();
        expect(await screen.findByText(matched)).toBeVisible();
      });

      it('keeps the original validated dump when the retried file duplicates its role', async () => {
        const { select } = open(active);
        const duplicate = list.replace(hash(databases[0]!), hash('wrong dump'));
        select(transient(duplicate), file(list));
        fireEvent.click(await screen.findByRole('button', retry));
        await screen.findByText(/دو فهرست معتبر/);
        expect(screen.queryByRole('button', retry)).toBeNull();
        expect(screen.queryByLabelText(reportPicker)).toBeNull();
        replace(replaceRestore, file(inventory));
        await screen.findByLabelText(reportPicker);
        importReport();
        expect(await screen.findByText(matched)).toBeVisible();
      });

      it('binds the report to the newly read dump digest after repeated read errors', async () => {
        const { select } = open(active);
        const changed = list.replace(hash(databases[0]!), hash('different dump'));
        const read = jest.fn().mockResolvedValueOnce(list).mockResolvedValue(changed);
        const failed = transient(inventory);
        failed.text.mockRejectedValueOnce(new Error('still unavailable'));
        select({ ...file(list), text: read }, failed);
        fireEvent.click(await screen.findByRole('button', retry));
        fireEvent.click(await screen.findByRole('button', retry));
        await screen.findByLabelText(reportPicker);
        importReport();
        await screen.findByText(/شواهد با فهرست، نمایه یا مشخصات ساخت‌ها/);
        expect(screen.queryByText(matched)).toBeNull();
        expect(screen.queryByLabelText(expectedPin)).toBeNull();
      });

      it('keeps new evidence when a retry of two unreadable lists finishes late', async () => {
        const { select } = open(active);
        const late = delayedFile(foreign);
        const targets = transient(foreign);
        targets.text.mockImplementationOnce(late.input.text);
        select(transient(list), targets);
        fireEvent.click(await screen.findByRole('button', retry));
        expect(targets.text).toHaveBeenCalledTimes(2);
        expect(screen.queryByLabelText(reportPicker)).toBeNull();
        select(file(list), file(inventory));
        await screen.findByLabelText(reportPicker);
        importReport();
        await screen.findByText(matched);
        await late.finish();
        expect(screen.getByText(matched)).toBeVisible();
        expect(screen.queryByText(mismatch)).toBeNull();
      });

      it.each(['replacement', 'reset'])(
        'discards a delayed retry digest after %s',
        async (action) => {
          const { select } = open(active);
          select(file(inventory), file(list));
          await screen.findByLabelText(reportPicker);
          importReport();
          await screen.findByText(matched);
          replace(replaceRestore, transient(inventory));
          const button = await screen.findByRole('button', retry);
          expect(screen.queryByText(matched)).toBeNull();
          let finish!: (value: ArrayBuffer) => void;
          const pending = new Promise<ArrayBuffer>((resolve) => {
            finish = resolve;
          });
          const hashing = jest.spyOn(crypto.subtle, 'digest').mockReturnValueOnce(pending);
          fireEvent.click(button);
          await waitFor(() => expect(hashing).toHaveBeenCalledTimes(1));
          expect(screen.queryByRole('button', retry)).toBeNull();
          expect(screen.queryByLabelText(reportPicker)).toBeNull();
          if (action === 'replacement') {
            replace(replaceRestore, file(foreign));
            await screen.findByText(mismatch);
          } else {
            fireEvent.click(screen.getByRole('button', { name: 'پاک کردن نتیجه' }));
          }
          await act(async () =>
            finish(Uint8Array.from(createHash('sha256').update(list).digest()).buffer),
          );
          if (action === 'replacement') expect(screen.getByText(mismatch)).toBeVisible();
          else expect(screen.getByLabelText(singlePicker)).toBeInTheDocument();
          expect(screen.queryByLabelText(reportPicker)).toBeNull();
          expect(screen.queryByText(matched)).toBeNull();
          expect(screen.queryByRole('button', retry)).toBeNull();
        },
      );
    });

    it('checks binary bytes only against the chosen service, without uploading or asserting a restore', async () => {
      const { container } = open();
      const request = jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
      const store = jest.spyOn(Storage.prototype, 'setItem');
      replace(singlePicker, file(manifest));
      await screen.findByLabelText(dumpService);
      expect(screen.queryByLabelText(dumpPicker)).toBeNull();
      await chooseService();
      expect(screen.getByLabelText(dumpPicker)).not.toHaveAttribute('multiple');
      replace(dumpPicker, original);
      expect(await screen.findByText(verified)).toBeVisible();
      expect(screen.queryByText(setVerified)).toBeNull();
      expect(screen.getByText(/اصالت فهرست یا موفقیت بازیابی را تأیید نمی‌کند/)).toBeVisible();
      expect(screen.queryByText(matched)).toBeNull();
      expect(screen.queryByLabelText(reportPicker)).toBeNull();
      expect(container.innerHTML).not.toMatch(/never-render|private-example|rasta_|[a-f0-9]{64}/);
      expect(await axe(container)).toHaveNoViolations();

      replace(dumpPicker, altered);
      expect(screen.queryByText(verified)).toBeNull();
      await screen.findByText(changed);
      await chooseService('بازارگاه');
      expect(screen.queryByText(changed)).toBeNull();
      replace(dumpPicker, original);
      await screen.findByText(changed);
      expect(fetchRequest).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      expect(store).not.toHaveBeenCalled();
    });

    it('never offers entries from an incomplete or unrecognized inventory', async () => {
      const { select, container } = open();
      select(file(restore), file(JSON.stringify({ profileDigest: source, dumps: dumps.slice(1) })));
      await screen.findByText(/پوشش فهرست‌ها ناقص است/);
      expect(screen.queryByLabelText(dumpService)).toBeNull();
      expect(screen.queryByLabelText(dumpSetPicker)).toBeNull();
      replace(replaceBackup, file(manifest.replace('rasta_identity', 'forged-database')));
      await screen.findByText(/دو فهرست معتبر/);
      expect(screen.queryByLabelText(dumpService)).toBeNull();
      expect(screen.queryByLabelText(dumpSetPicker)).toBeNull();
      expect(container.innerHTML).not.toContain('forged-database');
    });

    it('rejects unsupported, wrong-sized and multiple files before reading or hashing', async () => {
      const { select } = open();
      select(file(manifest));
      await chooseService();
      const read = jest.spyOn(FileReader.prototype, 'readAsArrayBuffer');
      const hashFile = jest.spyOn(crypto.subtle, 'digest');
      const slice = jest.fn();
      for (const size of [0, -1, 1.5, NaN, MAX_DUMP_BYTES + 1, Number.MAX_SAFE_INTEGER + 1]) {
        replace(dumpPicker, { size, slice });
        await screen.findByText(unsupported);
      }
      replace(dumpPicker, { size: bytes.length + 1, slice });
      await screen.findByText(/اندازهٔ فایل با اندازهٔ ثبت‌شده/);
      replace(dumpPicker, original, altered);
      expect(screen.getByText(/فقط یک فایل پشتیبان انتخاب کنید/)).toBeVisible();
      expect(slice).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(hashFile).not.toHaveBeenCalled();
      select(file(dumpManifest(MAX_DUMP_BYTES + 1)));
      await chooseService();
      expect(screen.getByText(unsupported)).toBeVisible();
      expect(screen.queryByLabelText(dumpPicker)).toBeNull();
    });

    it('fails closed for short reads and unavailable hashing without disclosing diagnostics', async () => {
      const { container, select } = open();
      select(file(manifest));
      await chooseService();
      const hashFile = jest.spyOn(crypto.subtle, 'digest');
      replace(dumpPicker, { size: bytes.length, slice: () => original.slice(1) });
      await screen.findByText(unreadable);
      expect(hashFile).not.toHaveBeenCalled();
      hashFile.mockRejectedValueOnce(new Error('private-path'));
      replace(dumpPicker, original);
      await screen.findByText(unreadable);
      expect(container.innerHTML).not.toMatch(/private-path|never-render/);
      expect(screen.queryByText(verified)).toBeNull();
      replace(dumpPicker, original);
      await screen.findByText(verified);
    });

    describe('single-service dump retry', () => {
      const retry = { name: 'تلاش دوباره برای خواندن فایل پشتیبان' };

      async function interruptRead(): Promise<HTMLElement> {
        jest.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementationOnce(function (
          this: FileReader,
        ) {
          this.dispatchEvent(new ProgressEvent('loadend'));
        });
        replace(dumpPicker, original);
        return screen.findByRole('button', retry);
      }

      it('rereads the same file locally after an interruption without verifying the set', async () => {
        const { container, select } = open();
        select(file(manifest));
        await chooseService();
        const slice = jest.spyOn(original, 'slice');
        const hashFile = jest.spyOn(crypto.subtle, 'digest');
        const request = jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
        const store = jest.spyOn(Storage.prototype, 'setItem');
        const button = await interruptRead();
        expect(button).toHaveAccessibleDescription(unreadable);
        expect(hashFile).not.toHaveBeenCalled();
        expect(await axe(container)).toHaveNoViolations();

        hashFile.mockRejectedValueOnce(new Error('private-path'));
        fireEvent.click(button);
        expect(screen.getByLabelText(dumpPicker)).toBeDisabled();
        expect(screen.queryByRole('button', retry)).toBeNull();
        const again = await screen.findByRole('button', retry);
        expect(container.innerHTML).not.toMatch(/private-path|never-render|[a-f0-9]{64}/);
        fireEvent.click(again);
        expect(await screen.findByText(verified)).toBeVisible();
        expect(slice).toHaveBeenCalledTimes(3);
        expect(hashFile).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole('button', retry)).toBeNull();
        expect(screen.queryByText(setVerified)).toBeNull();
        expect(screen.queryByText(matched)).toBeNull();
        expect(fetchRequest).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        expect(store).not.toHaveBeenCalled();
      });

      it('rejects different bytes of the same size on a fresh read after hashing failed', async () => {
        const { select } = open();
        select(file(manifest));
        await chooseService();
        jest.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new Error('interrupted'));
        replace(dumpPicker, original);
        const button = await screen.findByRole('button', retry);
        jest.spyOn(original, 'slice').mockReturnValueOnce(altered.slice());
        fireEvent.click(button);
        expect(await screen.findByText(changed)).toBeVisible();
        expect(screen.queryByRole('button', retry)).toBeNull();
        expect(screen.queryByText(verified)).toBeNull();
        expect(screen.queryByText(setVerified)).toBeNull();
      });

      it('drops the interrupted file on a new selection, service change or set check', async () => {
        const { select } = open();
        select(file(manifest));
        await chooseService();
        await interruptRead();
        replace(dumpPicker, altered);
        await screen.findByText(changed);
        expect(screen.queryByRole('button', retry)).toBeNull();

        await interruptRead();
        await chooseService('بازارگاه');
        await chooseService();
        expect(screen.queryByRole('button', retry)).toBeNull();
        expect(screen.queryByText(unreadable)).toBeNull();

        await interruptRead();
        replace(dumpSetPicker, original);
        await waitFor(() => expect(screen.getByLabelText(dumpService)).toBeEnabled());
        await chooseService();
        expect(screen.queryByRole('button', retry)).toBeNull();
      });

      it('forgets a failed read even on identical manifest replacement and ignores late retries', async () => {
        const { select } = open();
        select(file(restore), file(manifest));
        await chooseService();
        await interruptRead();
        replace(replaceBackup, file(manifest));
        await chooseService();
        expect(screen.queryByRole('button', retry)).toBeNull();

        const button = await interruptRead();
        let finish!: (value: ArrayBuffer) => void;
        const pending = new Promise<ArrayBuffer>((resolve) => {
          finish = resolve;
        });
        const hashing = jest.spyOn(crypto.subtle, 'digest').mockReturnValueOnce(pending);
        fireEvent.click(button);
        await waitFor(() => expect(hashing).toHaveBeenCalledTimes(1));
        replace(replaceBackup, file(manifest.replace(digest, hash('different'))));
        await chooseService();
        replace(dumpPicker, original);
        await screen.findByText(changed);
        await act(async () =>
          finish(Uint8Array.from(createHash('sha256').update(bytes).digest()).buffer),
        );
        expect(screen.getByText(changed)).toBeVisible();
        expect(screen.queryByText(verified)).toBeNull();
        expect(screen.queryByRole('button', retry)).toBeNull();
      });
    });

    it('clears the selection on manifest replacement and ignores an earlier pending digest', async () => {
      const { select } = open();
      select(file(restore), file(manifest));
      await chooseService();
      replace(dumpPicker, original);
      await screen.findByText(verified);
      const replacement = delayedFile(manifest.replace(digest, hash('different')));
      replace(replaceBackup, replacement.input);
      expect(screen.queryByText(verified)).toBeNull();
      expect(screen.queryByLabelText(dumpService)).toBeNull();
      await replacement.finish();
      expect(await screen.findByLabelText(dumpService)).toHaveValue('');
      await chooseService();
      replace(dumpPicker, original);
      await screen.findByText(changed);

      let finish!: (value: ArrayBuffer) => void;
      const pending = new Promise<ArrayBuffer>((resolve) => {
        finish = resolve;
      });
      const hashing = jest.spyOn(crypto.subtle, 'digest').mockReturnValueOnce(pending);
      replace(dumpPicker, original);
      await waitFor(() => expect(hashing).toHaveBeenCalledTimes(1));
      expect(screen.getByLabelText(dumpPicker)).toBeDisabled();
      replace(replaceBackup, file(manifest));
      await chooseService();
      replace(dumpPicker, original);
      await screen.findByText(verified);
      await act(async () =>
        finish(Uint8Array.from(createHash('sha256').update(bytes).digest()).buffer),
      );
      expect(screen.queryByText(changed)).toBeNull();
      expect(screen.getByText(verified)).toBeVisible();
      replace(replaceBackup, file(manifest.replace(source, hash('other province'))));
      await screen.findByText(/با پیکربندی فعلی این استان هم‌خوانی ندارد/);
      expect(screen.queryByText(verified)).toBeNull();
      expect(screen.queryByLabelText(dumpService)).toBeNull();
    });

    const { databases, recovery } = drillFiles();
    const inventory = JSON.stringify({ profileDigest: recovery.profileDigest, targets: databases });
    const contents = databases.map((_, index) => Uint8Array.of(...bytes, index));
    const files = databases.map((name, index) => new File([contents[index]], `${name}.dump`));
    const setEntries = databases.map((database, index) => ({
      database,
      bytes: contents[index].length,
      sha256: createHash('sha256').update(contents[index]).digest('hex'),
    }));
    const setManifest = JSON.stringify({
      profileDigest: recovery.profileDigest,
      dumps: setEntries,
    });

    it('matches an unordered binary set locally and keeps restore evidence independent of altered bytes', async () => {
      const { select, container } = open(active);
      const request = jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
      const store = jest.spyOn(Storage.prototype, 'setItem');
      select(file(setManifest));
      const picker = await screen.findByLabelText(dumpSetPicker);
      expect(picker).toHaveAttribute('multiple');
      expect(picker).toHaveAccessibleDescription(/جایگزین آزمایش بازیابی نیست/);
      replace(dumpSetPicker, ...[...files].reverse());
      expect(await screen.findByText(setVerified)).toBeVisible();
      expect(screen.queryByText(verified)).toBeNull();
      expect(screen.queryByText(matched)).toBeNull();
      expect(await axe(container)).toHaveNoViolations();

      drillFiles().importReport({
        recovery: { ...recovery, dumpManifestSha256: hash(setManifest) },
      });
      await screen.findByText(matched);
      const last = files[files.length - 1];
      replace(dumpSetPicker, ...files.slice(0, -1), new File([contents[0]], last.name));
      expect(screen.queryByText(setVerified)).toBeNull();
      await screen.findByText(changed);
      expect(screen.queryByText(setVerified)).toBeNull();
      expect(screen.getByText(matched)).toBeVisible();
      expect(container.innerHTML).not.toMatch(/never-render|private-example|rasta_|[a-f0-9]{64}/);
      expect(fetchRequest).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      expect(store).not.toHaveBeenCalled();
    });

    it('rejects missing, extra, duplicate, renamed and invalid-sized dumps before any read', async () => {
      const { container } = open(active);
      replace(singlePicker, file(setManifest));
      await screen.findByLabelText(dumpSetPicker);
      const read = jest.spyOn(FileReader.prototype, 'readAsArrayBuffer');
      const hashing = jest.spyOn(crypto.subtle, 'digest');
      const last = files[files.length - 1];
      const rest = files.slice(0, -1);
      const count = /دقیقاً .* فایل پشتیبان را با هم انتخاب کنید/;
      replace(dumpSetPicker, ...rest);
      await screen.findByText(count);
      replace(dumpSetPicker, ...files, original);
      await screen.findByText(count);
      replace(dumpSetPicker, ...rest, new File([last], files[0].name));
      await screen.findByText(/نام فایل تکراری است/);
      replace(dumpSetPicker, ...rest, new File([last], 'never-render.dump'));
      await screen.findByText(/نام فایل‌ها با فهرست پشتیبان هم‌خوان نیست/);
      expect(screen.queryByLabelText(replaceSource)).toBeNull();
      replace(dumpSetPicker, ...rest, new File([bytes], last.name));
      await screen.findByText(/اندازهٔ فایل با اندازهٔ ثبت‌شده/);
      replace(dumpSetPicker, ...rest, { name: last.name, size: MAX_DUMP_BYTES + 1 });
      await screen.findByText(unsupported);
      expect(read).not.toHaveBeenCalled();
      expect(hashing).not.toHaveBeenCalled();
      expect(screen.queryByText(setVerified)).toBeNull();
      expect(container.innerHTML).not.toMatch(/never-render|rasta_/);
    });

    it('retains the source selection through invalid replacements and checks only local bytes', async () => {
      const { select, container } = open(active);
      select(file(inventory), file(setManifest));
      await screen.findByLabelText(dumpSetPicker);
      const read = jest.spyOn(FileReader.prototype, 'readAsArrayBuffer');
      const request = jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
      const store = jest.spyOn(Storage.prototype, 'setItem');
      replace(dumpSetPicker, ...files.slice(1).reverse(), new File([bytes], files[0].name));
      const picker = await screen.findByLabelText(replaceSource);
      expect(picker).not.toHaveAttribute('multiple');
      expect(picker).toHaveAttribute('accept', '.dump');
      expect(picker).toHaveAccessibleDescription(/ردیف ۱/);
      expect(await axe(container)).toHaveNoViolations();

      replace(replaceSource, files[0], files[1]);
      await screen.findByText(/فقط یک فایل پشتیبان انتخاب کنید/);
      replace(replaceSource, new File([contents[0]], 'never-render.dump'));
      await screen.findByText(/نام فایل با سرویس مشخص‌شده هم‌خوان نیست/);
      expect(container.innerHTML).not.toMatch(/never-render|rasta_|[a-f0-9]{64}/);
      replace(replaceSource, { name: files[0].name, size: MAX_DUMP_BYTES + 1 });
      await screen.findByText(unsupported);
      expect(read).not.toHaveBeenCalled();
      expect(screen.queryByText(setVerified)).toBeNull();

      replace(replaceSource, files[0]);
      await screen.findByText(setVerified);
      expect(read).toHaveBeenCalledTimes(files.length);
      expect(screen.queryByLabelText(replaceSource)).toBeNull();
      expect(fetchRequest).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      expect(store).not.toHaveBeenCalled();
    });

    it('stops at the first unreadable dump and clears a completed check on backup replacement', async () => {
      const { select, container } = open(active);
      select(file(inventory), file(setManifest));
      await screen.findByLabelText(dumpSetPicker);
      const read = jest.spyOn(FileReader.prototype, 'readAsArrayBuffer');
      jest.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new Error('never-render-error'));
      replace(dumpSetPicker, ...files);
      await screen.findByText(unreadable);
      expect(read).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(setVerified)).toBeNull();
      expect(container.innerHTML).not.toContain('never-render-error');
      replace(dumpSetPicker, ...files);
      await screen.findByText(setVerified);
      const replacement = delayedFile(setManifest.replace(setEntries[0].sha256, hash('changed')));
      replace(replaceBackup, replacement.input);
      expect(screen.queryByText(setVerified)).toBeNull();
      expect(screen.queryByLabelText(dumpSetPicker)).toBeNull();
      await replacement.finish();
      await screen.findByLabelText(dumpSetPicker);
      replace(dumpSetPicker, ...files);
      await screen.findByText(changed);
      expect(screen.queryByText(setVerified)).toBeNull();
      expect(screen.getByLabelText(replaceSource)).toBeEnabled();
      replace(replaceBackup, file(setManifest));
      expect(screen.queryByLabelText(replaceSource)).toBeNull();
      await screen.findByLabelText(dumpSetPicker);
      expect(screen.queryByLabelText(replaceSource)).toBeNull();
      expect(screen.queryByText(setVerified)).toBeNull();
    });

    it('reads one dump at a time and cancels pending work when the restore list is replaced', async () => {
      const { select } = open(active);
      select(file(inventory), file(setManifest));
      const picker = await screen.findByLabelText(dumpSetPicker);
      const read = jest.spyOn(FileReader.prototype, 'readAsArrayBuffer');
      let finish!: (value: ArrayBuffer) => void;
      const pending = new Promise<ArrayBuffer>((resolve) => {
        finish = resolve;
      });
      const hashing = jest.spyOn(crypto.subtle, 'digest').mockReturnValueOnce(pending);
      replace(dumpSetPicker, ...files);
      await waitFor(() => expect(hashing).toHaveBeenCalledTimes(1));
      expect(read).toHaveBeenCalledTimes(1);
      expect(picker).toBeDisabled();
      expect(screen.getByLabelText(dumpService)).toBeDisabled();
      expect(screen.getByText(/در حال بررسی فایل ۱ از/)).toBeVisible();
      expect(screen.queryByText(setVerified)).toBeNull();
      replace(replaceRestore, file(inventory));
      expect(await screen.findByLabelText(dumpSetPicker)).toBeEnabled();
      await act(async () =>
        finish(Uint8Array.from(Buffer.from(setEntries[0].sha256, 'hex')).buffer),
      );
      expect(read).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(setVerified)).toBeNull();
      replace(dumpSetPicker, ...files);
      await screen.findByText(setVerified);
    });

    describe('staged destination dump verification', () => {
      const listsPicker = 'انتخاب فهرست‌های پشتیبان و بازیابی مقصد';
      const replaceRestore = 'جایگزینی فهرست بازیابی مقصد';
      const replaceBackup = 'جایگزینی فهرست پشتیبان مقصد';
      const retryRestore = { name: 'تلاش دوباره برای خواندن فهرست بازیابی مقصد' };
      const retryBackup = { name: 'تلاش دوباره برای خواندن فهرست پشتیبان مقصد' };
      const destinationPicker = 'انتخاب مجموعهٔ پشتیبان مقصد';
      const repairPicker = 'جایگزینی فایل پشتیبان مقصد';
      const drillPicker = 'انتخاب گزارش تمرین بازیابی مقصد';
      const recheckDrill = { name: 'بررسی دوبارهٔ گزارش تمرین مقصد' };
      const clearDrill = { name: 'پاک کردن گزارش تمرین مقصد' };
      const drillPrevious = previousFile + ' در تمرین مقصد';
      const drillCandidate = candidateFile + ' در تمرین مقصد';
      const drillProfile = 'اثر انگشت مورد انتظار نمایهٔ پیشنهادی در تمرین مقصد';
      const drillProfileFile = 'انتخاب فایل تطبیق مقصد در تمرین مقصد';
      const candidateMatched = /شناسهٔ ساخت ردشده با شناسهٔ مورد انتظار هم‌خوان است/;
      const drillProfileMatched =
        /اثر انگشت نمایهٔ ساخت ردشده با اثر انگشت نمایهٔ پیشنهادی هم‌خوان است/;
      const drillMatched = /شواهد تمرین با فهرست پشتیبان، نمایه و سرویس‌های مقصد هم‌خوان است/;
      const drillMismatch = /شواهد با فهرست، نمایه یا مشخصات ساخت‌ها/;
      const drillPending = /گزارش تمرین بازیابی مقصد هنوز بررسی نشده است/;
      const { reportText } = drillFiles();
      const reviewedRecovery = { ...recovery, dumpManifestSha256: hash(setManifest) };
      const rehearsal = reportText({ recovery: reviewedRecovery });
      const unchecked = /فهرست‌های پشتیبان مقصد بررسی نشده‌اند/;
      const unverified = /فایل‌های پشتیبان مقصد هنوز بررسی نشده‌اند/;
      const planning = /فقط برای برنامه‌ریزی/;
      const reverse = { name: 'دریافت فایل طرح بازگشت' };
      const reversePicker = 'انتخاب فایل دریافتی طرح بازگشت';
      const reverseMatched = /فایل انتخابی بایت‌به‌بایت با طرح بازگشت این بررسی یکسان است/;
      const reverseMismatch = /فایل انتخابی با طرح بازگشت این بررسی یکسان نیست/;
      const report = { name: 'دریافت گزارش تطبیق پشتیبان مقصد' };
      const reviewPicker = 'انتخاب گزارش قبلی تطبیق پشتیبان مقصد';
      const retryReview = { name: 'تلاش دوباره برای خواندن گزارش تطبیق پشتیبان مقصد' };
      const reviewMatched = /تمام محتوای گزارش قبلی با گزارش تطبیق فعلی پشتیبان مقصد یکسان است/;
      const reviewMismatch = /گزارش قبلی با گزارش تطبیق فعلی پشتیبان مقصد یکسان نیست/;
      const reset = { name: 'پاک کردن بررسی پشتیبان مقصد' };
      const confirmed =
        /اندازه و اثر انگشت همهٔ فایل‌های انتخابی با فهرست پشتیبان مقصد هم‌خوان است/;

      function downloadText(link: HTMLElement): string {
        const href = link.getAttribute('href') ?? '';
        return decodeURIComponent(href.slice(href.indexOf(',') + 1));
      }

      function reviewFile(body: string): File {
        return new File([body], 'never-render-review.txt', { type: 'text/plain' });
      }

      function reverseFile(body: string): File {
        return new File([body], 'never-render-reverse.json', { type: 'application/json' });
      }

      async function reopenReverse(): Promise<void> {
        await screen.findByLabelText(reversePicker);
        expect(screen.queryByLabelText(drillPicker)).toBeNull();
        replace(reversePicker, reverseFile(downloadText(screen.getByRole('link', reverse))));
        await screen.findByText(reverseMatched);
      }

      function chooseLists(manifest = setManifest): void {
        replace(
          listsPicker,
          new File([inventory], 'never-render-targets.json'),
          new File([manifest], 'never-render-dumps.json'),
        );
      }

      async function verifyDestinationDumps(manifest = setManifest): Promise<void> {
        chooseLists(manifest);
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, ...files);
        await screen.findByText(confirmed);
      }

      async function matchDestinationRehearsal(input = file(rehearsal)): Promise<void> {
        await verifyDestinationDumps();
        if (screen.queryByRole('link', reverse)) await reopenReverse();
        expect(screen.queryByRole('button', recheckDrill)).toBeNull();
        replace(drillPicker, input);
        await screen.findByText(drillMatched);
      }

      function evidenceFile(targetDigest: string, modules: readonly string[]): File {
        const evidence = JSON.stringify({
          format: 'province-change-evidence-v1',
          targetDigest,
          modules,
        });
        return new File([evidence], 'never-render-plan.json');
      }

      function destination(
        digest = recovery.profileDigest,
        plan: string | null = null,
      ): React.ReactElement {
        return (
          <DestinationBackup
            source={digest}
            services={[...provinceServices(active)]}
            statusId="destination-review"
            plan={plan}
          />
        );
      }

      const drillRecord = { name: 'دریافت سابقهٔ تمرین بازیابی مقصد' };
      const recordPicker = 'انتخاب سابقهٔ قبلی تمرین بازیابی مقصد';
      const recordMatch = /تمام محتوای سابقهٔ قبلی تمرین مقصد با بررسی محلی فعلی یکسان است/;
      const recordMismatch = /سابقهٔ قبلی تمرین مقصد با بررسی فعلی یکسان نیست/;

      function expectRecordPending(): void {
        expect(screen.queryByRole('link', drillRecord)).toBeNull();
        expect(screen.queryByLabelText(recordPicker)).toBeNull();
        expect(screen.queryByText(recordMatch)).toBeNull();
      }

      function compareDrillBuilds(): void {
        replace(drillPrevious, digestFile(recovery.pin));
        replace(drillCandidate, digestFile(recovery.rejected.pin));
        fireEvent.change(screen.getByLabelText(drillProfile), {
          target: { value: recovery.rejected.profileDigest },
        });
      }

      async function saveDrillRecord(): Promise<string> {
        compareDrillBuilds();
        return downloadText(await screen.findByRole('link', drillRecord));
      }

      it('binds a destination drill to the local candidate profile without replacing build checks', async () => {
        const label = 'انتخاب فایل نمایهٔ پیشنهادی در تمرین مقصد';
        const profileDigest = hash(JSON.stringify([active.provinceId, ['parts']]));
        const rejected = { ...recovery.rejected, profileDigest };
        const text = reportText({ recovery: { ...reviewedRecovery, rejected } });
        render(destination());
        await matchDestinationRehearsal(file(text));
        const localProfile = (provinceId: string): File =>
          new File([JSON.stringify({ provinceId, modules: ['parts'] })], 'private-candidate.json');
        replace(label, localProfile(active.provinceId));
        expect(await screen.findByText(drillProfileMatched)).toBeVisible();
        expectRecordPending();
        replace(drillPrevious, digestFile(recovery.pin));
        replace(drillCandidate, digestFile(recovery.rejected.pin));
        const saved = downloadText(await screen.findByRole('link', drillRecord));
        expect(saved).not.toContain(profileDigest);
        expect(saved).not.toContain('private-candidate');
        replace(recordPicker, reviewFile(saved));
        expect(await screen.findByText(recordMatch)).toBeVisible();
        replace(label, localProfile('private-other'));
        expectRecordPending();
        expect(await screen.findByText(/در گزارش هم‌خوان نیست/)).toBeVisible();
        expectRecordPending();
      });

      it('reopens a private destination drill record only after fresh local checks of both build files', async () => {
        const view = render(destination());
        await matchDestinationRehearsal();
        const saved = await saveDrillRecord();
        const reference = hash(
          JSON.stringify([
            'rasta-province-destination-drill-v1',
            setManifest,
            inventory,
            rehearsal,
          ]),
        );
        expect(saved.match(/[a-f0-9]{64}/g)).toEqual([reference]);
        expect(saved).toContain('بازیابی واقعی انجام نشده');
        expect(saved).not.toMatch(
          /never-render|private-example|rasta_|\.dump|tenant markers|\/v1\//,
        );
        expect(screen.getByRole('link', drillRecord)).toHaveAttribute(
          'download',
          'rasta-province-destination-drill.txt',
        );
        view.unmount();

        const { container } = render(destination());
        expectRecordPending();
        replace(
          listsPicker,
          new File([setManifest], 'dumps.json'),
          new File([inventory], 'targets.json'),
        );
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, ...[...files].reverse());
        await screen.findByLabelText(drillPicker);
        replace(drillPicker, file(rehearsal));
        await screen.findByText(drillMatched);
        fireEvent.change(screen.getByLabelText(expectedPin + ' در تمرین مقصد'), {
          target: { value: recovery.pin },
        });
        replace(drillCandidate, digestFile(recovery.rejected.pin));
        replace(drillProfileFile, evidenceFile(recovery.rejected.profileDigest, ['parts']));
        await screen.findByText(candidateMatched);
        await screen.findByText(drillProfileMatched);
        expectRecordPending();
        replace(drillPrevious, digestFile(recovery.pin));
        expect(downloadText(await screen.findByRole('link', drillRecord))).toBe(saved);
        const record = reviewFile(saved);
        const read = jest.spyOn(record, 'slice');
        jest.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementationOnce(function (
          this: FileReader,
        ) {
          this.dispatchEvent(new ProgressEvent('abort'));
          this.dispatchEvent(new ProgressEvent('loadend'));
        });
        const retry = { name: 'تلاش دوباره برای خواندن سابقهٔ تمرین مقصد' };
        replace(recordPicker, record);
        const button = await screen.findByRole('button', retry);
        expect(button).toHaveAccessibleDescription(/خواندن سابقهٔ تمرین مقصد ممکن نشد/);
        expect(screen.queryByText(recordMatch)).toBeNull();
        expect(await axe(container)).toHaveNoViolations();
        fireEvent.click(button);
        expect(await screen.findByText(recordMatch)).toHaveTextContent(
          'اصالت یا تازگی شواهد را ثابت نمی‌کند',
        );
        expect(read).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole('button', retry)).toBeNull();
        expect(container.textContent).not.toMatch(
          /never-render|private-example|rasta_|[a-f0-9]{64}/,
        );
        expect(await axe(container)).toHaveNoViolations();
        replace(recordPicker, reviewFile(saved.replace('نسخهٔ ۱', 'نسخهٔ ۲')));
        expect(screen.queryByText(recordMatch)).toBeNull();
        await screen.findByText(recordMismatch);
        expect(fetchRequest).not.toHaveBeenCalled();
      });

      it('rejects a saved record when the report swaps pins even after confirming the reversed build files', async () => {
        render(destination());
        await matchDestinationRehearsal();
        const saved = await saveDrillRecord();
        const swapped = {
          ...reviewedRecovery,
          pin: recovery.rejected.pin,
          rejected: { ...recovery.rejected, pin: recovery.pin },
        };
        replace(drillPicker, file(reportText({ recovery: swapped })));
        await screen.findByText(drillMatched);
        compareDrillBuilds();
        const confirm = await screen.findByRole('button', reassign);
        expectRecordPending();
        fireEvent.click(confirm);
        await screen.findByLabelText(recordPicker);
        replace(recordPicker, reviewFile(saved));
        await screen.findByText(recordMismatch);
        expect(screen.queryByText(recordMatch)).toBeNull();
      });

      it('rejects the old record after a changed dump with a matching new manifest and rehearsal', async () => {
        render(destination());
        await matchDestinationRehearsal();
        const saved = await saveDrillRecord();
        const changed = Uint8Array.from(contents[0]);
        changed[0] ^= 1;
        const digest = createHash('sha256').update(changed).digest('hex');
        const manifest = setManifest.replace(setEntries[0].sha256, digest);
        chooseLists(manifest);
        expectRecordPending();
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, new File([changed], files[0].name), ...files.slice(1));
        await screen.findByLabelText(drillPicker);
        const updated = { ...reviewedRecovery, dumpManifestSha256: hash(manifest) };
        replace(drillPicker, file(reportText({ recovery: updated })));
        await screen.findByText(drillMatched);
        expect(await saveDrillRecord()).not.toBe(saved);
        replace(recordPicker, reviewFile(saved));
        await screen.findByText(recordMismatch);
      });

      it('binds the drill record to the exact restore list and reverse plan independently', async () => {
        const digest = recovery.profileDigest;
        const plan = JSON.stringify({
          format: 'province-change-v1',
          source: digest,
          modules: ['parts'],
        });
        const view = render(destination(digest, plan));
        await matchDestinationRehearsal();
        const saved = reviewFile(await saveDrillRecord());
        replace(recordPicker, reviewFile(downloadText(screen.getByRole('link', report))));
        await screen.findByText(recordMismatch);
        replace(recordPicker, saved);
        await screen.findByText(recordMatch);

        replace(
          listsPicker,
          new File([inventory + '\n'], 'targets.json'),
          new File([setManifest], 'dumps.json'),
        );
        expectRecordPending();
        expect(screen.queryByText(reverseMatched)).toBeNull();
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, ...files);
        await reopenReverse();
        fireEvent.click(await screen.findByRole('button', recheckDrill));
        await screen.findByText(drillMatched);
        await saveDrillRecord();
        replace(recordPicker, saved);
        await screen.findByText(recordMismatch);

        view.rerender(destination(digest, plan + '\n'));
        expectRecordPending();
        expect(screen.queryByText(reverseMatched)).toBeNull();
        await matchDestinationRehearsal();
        await saveDrillRecord();
        replace(recordPicker, saved);
        await screen.findByText(recordMismatch);
      });

      it('withholds the record if the report text cannot account for every input byte', async () => {
        render(destination());
        await matchDestinationRehearsal({ ...file(rehearsal), size: rehearsal.length + 1 });
        compareDrillBuilds();
        await waitFor(() =>
          expect(screen.getByText(pinMatched)).toHaveTextContent(candidateMatched),
        );
        expect(screen.getByText(/شناسهٔ سابقهٔ تمرین مقصد محاسبه نشد/)).toBeVisible();
        expectRecordPending();
      });

      it('clears a failed read on plan change and retries against the current destination report', async () => {
        const source = recovery.profileDigest;
        const selection = (modules: string[]) =>
          JSON.stringify({ format: 'province-change-v1', source, modules });
        const first = selection(['parts', 'procurement', 'rfq']);
        const next = selection(['parts', 'procurement']);
        const view = render(destination(source, first));
        chooseLists();
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, ...files);
        const body = downloadText(await screen.findByRole('link', report));
        expect(body).toContain(hash(first));
        expect(downloadText(screen.getByRole('link', reverse))).toBe(first);
        const saved = reviewFile(body);
        replace(reviewPicker, saved);
        await screen.findByText(reviewMatched);
        const read = jest.spyOn(saved, 'slice').mockReturnValueOnce(new Blob());
        replace(reviewPicker, saved);
        await screen.findByRole('button', retryReview);
        expect(screen.queryByText(reviewMatched)).toBeNull();

        view.rerender(destination(source, next));
        expect(screen.queryByRole('button', retryReview)).toBeNull();
        expect(screen.queryByText(reviewMatched)).toBeNull();
        expect(screen.queryByLabelText(reviewPicker)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(screen.queryByText(confirmed)).toBeNull();
        expect(screen.getByRole('link', reverse)).toHaveAccessibleDescription(planning);
        expect(downloadText(screen.getByRole('link', reverse))).toBe(next);
        chooseLists();
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, ...files);
        const current = downloadText(await screen.findByRole('link', report));
        expect(current).toContain(hash(next));
        expect(reviewFile(current).size).toBe(saved.size);
        expect(screen.queryByRole('button', retryReview)).toBeNull();
        read.mockReturnValueOnce(new Blob());
        replace(reviewPicker, saved);
        fireEvent.click(await screen.findByRole('button', retryReview));
        await screen.findByText(reviewMismatch);
        expect(screen.queryByRole('button', retryReview)).toBeNull();
        expect(screen.queryByText(reviewMatched)).toBeNull();
        expect(downloadText(screen.getByRole('link', report))).toBe(current);
        expect(downloadText(screen.getByRole('link', reverse))).toBe(next);
        view.rerender(destination(source, first));
        expect(screen.queryByText(reviewMismatch)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(screen.getByRole('link', reverse)).toHaveAccessibleDescription(unchecked);
      });

      async function openReverse() {
        const { container } = open();
        const request = jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
        const store = jest.spyOn(Storage.prototype, 'setItem');
        const toggle = (name: string): void => {
          fireEvent.click(screen.getByRole('checkbox', { name }));
        };
        fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
        toggle('تجمیع تقاضاها');
        toggle('استعلام محرمانهٔ قیمت');
        const modules = [...active.modules].sort();
        replace('انتخاب فایل طرح', evidenceFile(recovery.profileDigest, modules));
        const target = 'انتخاب نمایهٔ مقصد طرح';
        await screen.findByLabelText(target);
        const staged = JSON.stringify({ provinceId: active.provinceId, modules });
        replace(target, new File([staged], 'never-render-staged.json'));
        const href = (await screen.findByRole('link', reverse)).getAttribute('href');
        return { container, request, store, toggle, href };
      }

      it('requires the exact reverse JSON for the staged destination and rejects the forward direction and byte edits', async () => {
        const { container, request, store } = await openReverse();
        expect(screen.queryByLabelText(reversePicker)).toBeNull();
        await verifyDestinationDumps();
        const picker = screen.getByLabelText(reversePicker);
        expect(picker).toHaveAttribute('accept', '.json,application/json');
        expect(picker).toHaveAccessibleDescription(/در همین مرورگر.*به سرور فرستاده نمی‌شود/);
        expect(screen.queryByLabelText(drillPicker)).toBeNull();
        const body = downloadText(screen.getByRole('link', reverse));
        const format = 'province-change-v1';
        expect(body).toBe(
          JSON.stringify({ format, source: recovery.profileDigest, modules: ['parts'] }),
        );
        const forward = JSON.stringify({ format, source, modules: [...active.modules].sort() });
        replace(reversePicker, reverseFile(forward));
        await screen.findByText(reverseMismatch);
        expect(picker).toHaveAttribute('aria-invalid', 'true');
        expect(screen.queryByLabelText(drillPicker)).toBeNull();

        await reopenReverse();
        expect(picker).toHaveAccessibleDescription(reverseMatched);
        expect(picker).toHaveAttribute('aria-invalid', 'false');
        expect(screen.getByText(reverseMatched)).toHaveTextContent('مجوز بازیابی نیست');
        replace(drillPicker, file(rehearsal));
        await screen.findByText(drillMatched);

        const reordered = JSON.stringify({
          format,
          modules: ['parts'],
          source: recovery.profileDigest,
        });
        expect(reordered).toHaveLength(body.length);
        replace(reversePicker, reverseFile(reordered));
        expect(screen.queryByText(reverseMatched)).toBeNull();
        expect(screen.queryByText(drillMatched)).toBeNull();
        await screen.findByText(reverseMismatch);
        expect(screen.queryByLabelText(drillPicker)).toBeNull();
        const extra = reverseFile(body + '\n');
        const read = jest.spyOn(extra, 'slice');
        replace(reversePicker, extra);
        await screen.findByText(reverseMismatch);
        expect(read).not.toHaveBeenCalled();
        await reopenReverse();
        expect(screen.getByText(drillPending)).toBeVisible();
        expect(screen.getByRole('button', recheckDrill)).toBeVisible();
        expect(container.textContent).not.toMatch(
          /never-render|private-example|rasta_|[a-f0-9]{64}/,
        );
        expect(fetchRequest).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        expect(store).not.toHaveBeenCalled();
      });

      it('discards a late reverse JSON retry when identical destination evidence is reselected', async () => {
        const { container } = await openReverse();
        await verifyDestinationDumps();
        await reopenReverse();
        const saved = reverseFile(downloadText(screen.getByRole('link', reverse)));
        const read = jest.spyOn(saved, 'slice');
        replace(reversePicker, saved, saved);
        expect(screen.getByText(/فقط یک فایل طرح بازگشت/)).toBeVisible();
        expect(read).not.toHaveBeenCalled();
        expect(screen.queryByLabelText(drillPicker)).toBeNull();
        read.mockImplementationOnce(() => {
          throw new Error('never-render-read-error');
        });
        replace(reversePicker, saved);
        const retry = await screen.findByRole('button', {
          name: 'تلاش دوباره برای خواندن فایل طرح بازگشت',
        });
        expect(container.textContent).not.toContain('never-render');
        expect(screen.queryByText(reverseMatched)).toBeNull();
        const finish = delayNextByteRead();
        fireEvent.click(retry);
        expect(screen.getByLabelText(reversePicker)).toHaveFocus();
        expect(screen.getByText(/در حال تطبیق فایل طرح بازگشت/)).toBeVisible();
        replace(destinationPicker, ...files);
        expect(screen.queryByLabelText(reversePicker)).toBeNull();
        await screen.findByLabelText(reversePicker);
        await act(finish);
        expect(screen.queryByText(reverseMatched)).toBeNull();
        await reopenReverse();
        expect(screen.getByText(drillPending)).toBeVisible();
      });

      it('retries a destination report privately and ignores a late match after replacement', async () => {
        const { container, request, store } = await openReverse();
        chooseLists();
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, ...files);
        const body = downloadText(await screen.findByRole('link', report));
        const saved = reviewFile(body);
        const slice = jest.spyOn(saved, 'slice');
        replace(reviewPicker, saved, saved);
        expect(screen.getByText(/فقط یک فایل گزارش تطبیق پشتیبان مقصد/)).toBeVisible();
        expect(screen.queryByRole('button', retryReview)).toBeNull();
        expect(slice).not.toHaveBeenCalled();
        slice.mockImplementationOnce(() => {
          throw new Error('never-render-read-error');
        });
        replace(reviewPicker, saved);
        await screen.findByText(/خواندن گزارش تطبیق پشتیبان مقصد ممکن نشد/);
        expect(screen.getByLabelText(reviewPicker)).toHaveAttribute('aria-invalid', 'true');

        const finish = delayNextByteRead();
        fireEvent.click(screen.getByRole('button', retryReview));
        expect(screen.getByText(/در حال تطبیق گزارش قبلی پشتیبان مقصد/)).toBeVisible();
        expect(screen.queryByRole('button', retryReview)).toBeNull();
        const extra = reviewFile(body + '\n');
        const readExtra = jest.spyOn(extra, 'slice');
        replace(reviewPicker, extra);
        await screen.findByText(reviewMismatch);
        expect(readExtra).not.toHaveBeenCalled();
        await act(finish);
        expect(screen.queryByText(reviewMatched)).toBeNull();
        expect(screen.queryByRole('button', retryReview)).toBeNull();
        expect(screen.getByLabelText(reviewPicker)).toHaveAccessibleDescription(reviewMismatch);
        slice.mockReturnValueOnce(new Blob());
        replace(reviewPicker, saved);
        fireEvent.click(await screen.findByRole('button', retryReview));
        expect(await screen.findByText(reviewMatched)).toHaveTextContent(
          'آمادگی برای بازیابی را ثابت نمی‌کند',
        );
        expect(screen.queryByRole('button', retryReview)).toBeNull();
        expect(downloadText(screen.getByRole('link', report))).toBe(body);
        expect(container.textContent).not.toMatch(
          /never-render|private-example|rasta_|[a-f0-9]{64}/,
        );
        expect(fetchRequest).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        expect(store).not.toHaveBeenCalled();
      });

      it('keeps saved reverse reviews independent of exact manifest, build and candidate profile comparisons in the drill', async () => {
        const { container, request, store, href } = await openReverse();
        const padded = setManifest + '\n';
        const reviewed = {
          ...recovery,
          rejected: { ...recovery.rejected, profileDigest: source },
          dumpManifestSha256: hash(padded),
        };
        chooseLists(padded);
        await screen.findByLabelText(destinationPicker);
        expect(screen.queryByLabelText(drillPicker)).toBeNull();
        replace(destinationPicker, ...files);
        const before = downloadText(await screen.findByRole('link', report));
        const saved = reviewFile(before);
        replace(reviewPicker, saved);
        await screen.findByText(reviewMatched);
        await reopenReverse();
        expect(screen.getByText(drillPending)).toBeVisible();
        expect(screen.queryByLabelText(drillPrevious)).toBeNull();
        replace(drillPicker, file(reportText({ recovery: reviewed })));
        expect(await screen.findByText(drillMatched)).toHaveTextContent(/پاسخ ۵۰۳/);
        expect(screen.queryByLabelText(expectedPin)).toBeNull();
        replace(drillPrevious, digestFile(reviewed.pin));
        replace(drillCandidate, digestFile(reviewed.rejected.pin));
        replace(drillProfileFile, evidenceFile(source, ['parts']));
        await waitFor(() => {
          const matches = screen.getByText(pinMatched);
          expect(matches).toHaveTextContent(candidateMatched);
          expect(matches).toHaveTextContent(drillProfileMatched);
        });
        expect(screen.getByText(drillMatched)).toBeVisible();
        expect(screen.getByText(reviewMatched)).toBeVisible();
        // Keep the digests and length intact. The saved text must match in full.
        replace(reviewPicker, reviewFile(before.replace('نسخهٔ ۱', 'نسخهٔ ۲')));
        expect(screen.queryByText(reviewMatched)).toBeNull();
        await screen.findByText(reviewMismatch);
        expect(screen.getByLabelText(reviewPicker)).toHaveAttribute('aria-invalid', 'true');
        expect(screen.getByText(drillMatched)).toBeVisible();
        expect(screen.getByText(pinMatched)).toHaveTextContent(candidateMatched);
        expect(screen.getByText(pinMatched)).toHaveTextContent(drillProfileMatched);
        replace(reviewPicker, saved);
        await screen.findByText(reviewMatched);
        expect(screen.queryByText(matched)).toBeNull();
        expect(screen.queryByText(/برای دریافت یا تطبیق چک‌لیست/)).toBeNull();
        expect(screen.queryByRole('link', { name: /چک‌لیست/ })).toBeNull();
        expect(screen.queryByLabelText('انتخاب چک‌لیست قبلی')).toBeNull();
        expect(container.textContent).not.toMatch(
          /never-render|private-example|rasta_|[a-f0-9]{64}/,
        );
        expect(downloadText(screen.getByRole('link', report))).toBe(before);
        expect(screen.getByRole('link', reverse)).toHaveAttribute('href', href);

        replace(drillPicker, file(rehearsal));
        expect(screen.queryByText(drillMatched)).toBeNull();
        expect(screen.queryByText(pinMatched)).toBeNull();
        await screen.findByText(drillMismatch);
        expect(screen.queryByLabelText(drillPrevious)).toBeNull();
        expect(screen.getByText(reviewMatched)).toBeVisible();
        expect(downloadText(screen.getByRole('link', report))).toBe(before);
        expect(screen.getByRole('link', reverse)).toHaveAttribute('href', href);
        expect(fetchRequest).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        expect(store).not.toHaveBeenCalled();
      });

      it('requires confirmation for swapped build files and checks the candidate profile independently', async () => {
        render(destination());
        await matchDestinationRehearsal();
        replace(drillPrevious, digestFile(recovery.rejected.pin));
        replace(drillCandidate, digestFile(recovery.pin));
        const confirm = await screen.findByRole('button', reassign);
        expect(screen.getByText(reversedDigests)).toBeVisible();
        expect(screen.queryByText(pinMatched)).toBeNull();
        expect(screen.queryByText(candidateMatched)).toBeNull();
        expect(screen.queryByText(drillMatched)).toBeNull();

        const target = screen.getByLabelText(drillProfile);
        fireEvent.change(target, { target: { value: recovery.profileDigest } });
        fireEvent.click(confirm);
        await waitFor(() =>
          expect(screen.getByText(pinMatched)).toHaveTextContent(candidateMatched),
        );
        expect(screen.queryByText(reversedDigests)).toBeNull();
        expect(target).toHaveAttribute('aria-invalid', 'true');
        expect(screen.queryByText(drillMatched)).toBeNull();
        fireEvent.change(target, { target: { value: recovery.rejected.profileDigest } });
        expect(screen.getByText(drillProfileMatched)).toBeVisible();
        expect(screen.getByText(drillMatched)).toBeVisible();
        expect(screen.queryByText(matched)).toBeNull();
      });

      it('forgets comparisons and late file reads when switching destinations and returning', async () => {
        const view = render(destination());
        await matchDestinationRehearsal();
        replace(drillPrevious, digestFile(recovery.pin));
        await screen.findByText(pinMatched);
        fireEvent.change(screen.getByLabelText(drillProfile), {
          target: { value: recovery.rejected.profileDigest },
        });
        expect(screen.getByText(drillProfileMatched)).toBeVisible();
        replace(drillCandidate, digestFile(recovery.rejected.pin));
        expect(screen.getByText(/در حال بررسی فایل چکیدهٔ ساخت ردشده/)).toBeVisible();
        view.rerender(destination(source));
        expect(screen.queryByText(pinMatched)).toBeNull();
        expect(screen.queryByLabelText(drillProfile)).toBeNull();
        view.rerender(destination());
        await matchDestinationRehearsal();
        expect(screen.getByLabelText(drillProfile)).toHaveValue('');
        expect(screen.getByText(/شناسهٔ ساخت قبلی هنوز بررسی نشده است/)).toBeVisible();
        expect(screen.getByText(/شناسهٔ ساخت ردشده هنوز بررسی نشده است/)).toBeVisible();
        expect(screen.getByText(/اثر انگشت نمایهٔ پیشنهادی هنوز بررسی نشده است/)).toBeVisible();
      });

      it('rejects a different profile or missing services on selection and after dump rechecks', async () => {
        render(destination());
        await verifyDestinationDumps();
        replace(
          drillPicker,
          file(reportText({ recovery: { ...reviewedRecovery, profileDigest: source } })),
        );
        await screen.findByText(drillMismatch);
        replace(destinationPicker, ...files);
        fireEvent.click(await screen.findByRole('button', recheckDrill));
        await screen.findByText(drillMismatch);
        expect(screen.queryByLabelText(drillPrevious)).toBeNull();
        replace(
          drillPicker,
          file(reportText({ recovery: reviewedRecovery, databases: databases.slice(1) })),
        );
        await screen.findByText(/پوشش سرویس‌ها در گزارش ناقص است/);
        replace(destinationPicker, ...files);
        fireEvent.click(await screen.findByRole('button', recheckDrill));
        await screen.findByText(/پوشش سرویس‌ها در گزارش ناقص است/);
        expect(screen.queryByText(drillMatched)).toBeNull();
        expect(screen.queryByLabelText(drillCandidate)).toBeNull();
        expect(screen.getByText(confirmed)).toBeVisible();
      });

      it('keeps a swapped source report rejected when the previous destination hash arrives late', async () => {
        await openReverse();
        replace(
          listsPicker,
          new File([setManifest], 'never-render-dumps.json'),
          new File([inventory], 'never-render-targets.json'),
        );
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, ...files);
        await reopenReverse();
        let finish!: (value: ArrayBuffer) => void;
        const pending = new Promise<ArrayBuffer>((resolve) => {
          finish = resolve;
        });
        const hashing = jest.spyOn(crypto.subtle, 'digest').mockReturnValueOnce(pending);
        replace(drillPicker, file(rehearsal));
        await waitFor(() => expect(hashing).toHaveBeenCalledTimes(1));
        replace(drillPicker, file(drillFiles(profile).reportText()));
        await screen.findByText(drillMismatch);
        await act(async () =>
          finish(Uint8Array.from(Buffer.from(reviewedRecovery.dumpManifestSha256, 'hex')).buffer),
        );
        expect(screen.getByText(drillMismatch)).toBeVisible();
        expect(screen.queryByText(drillMatched)).toBeNull();
        replace(drillPicker, file(rehearsal));
        expect(await screen.findByText(drillMatched)).toBeVisible();
      });

      it('limits report reads, retries locally and fails closed if manifest hashing fails', async () => {
        render(destination());
        await matchDestinationRehearsal();
        const text = jest
          .fn()
          .mockRejectedValueOnce(new Error('never-render'))
          .mockResolvedValueOnce(rehearsal);
        replace(drillPicker, { size: MAX_LIST_BYTES + 1, text });
        expect(screen.getByText(/گزارش نهایی تمرین نسخه‌دار/)).toBeVisible();
        replace(destinationPicker, ...files);
        await screen.findByText(drillPending);
        expect(screen.queryByRole('button', recheckDrill)).toBeNull();
        expect(text).not.toHaveBeenCalled();
        replace(drillPicker, { ...file(rehearsal), text });
        await screen.findByText(/خواندن گزارش تمرین ممکن نشد/);
        fireEvent.click(
          screen.getByRole('button', { name: 'تلاش دوباره برای خواندن گزارش تمرین مقصد' }),
        );
        await screen.findByText(drillMatched);
        expect(text).toHaveBeenCalledTimes(2);
        jest.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new Error('never-render'));
        replace(drillPicker, file(rehearsal));
        await screen.findByText(/گزارش نهایی تمرین نسخه‌دار/);
        expect(screen.queryByText(drillMatched)).toBeNull();
        expect(screen.queryByText(/never-render/)).toBeNull();
        expect(screen.getByText(confirmed)).toBeVisible();
      });

      it('rereads the retained drill only on request after repair and requires all comparisons anew', async () => {
        const { container, request, store, href } = await openReverse();
        const input = file(rehearsal);
        const read = jest.spyOn(input, 'text');
        await matchDestinationRehearsal(input);
        const before = downloadText(screen.getByRole('link', report));
        const saved = reviewFile(await saveDrillRecord());
        replace(recordPicker, saved);
        await screen.findByText(recordMatch);
        expect(screen.getByText(pinMatched)).toHaveTextContent(candidateMatched);
        expect(screen.getByText(pinMatched)).toHaveTextContent(drillProfileMatched);

        replace(destinationPicker, new File([contents[1]], files[0].name), ...files.slice(1));
        expectRecordPending();
        expect(screen.queryByText(reverseMatched)).toBeNull();
        expect(screen.queryByText(drillMatched)).toBeNull();
        expect(screen.queryByText(pinMatched)).toBeNull();
        expect(screen.queryByLabelText(drillProfile)).toBeNull();
        await screen.findByLabelText(repairPicker);
        expect(screen.queryByLabelText(drillPicker)).toBeNull();
        expect(screen.queryByRole('button', recheckDrill)).toBeNull();
        expect(screen.queryByRole('link', reverse)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        replace(repairPicker, files[0]);
        await reopenReverse();
        await screen.findByText(drillPending);
        expect(read).toHaveBeenCalledTimes(1);
        const recheck = screen.getByRole('button', recheckDrill);
        expect(recheck).toHaveAccessibleDescription(/فهرست پشتیبان، نمایه و سرویس‌های فعلی مقصد/);
        fireEvent.click(recheck);
        expect(screen.getByLabelText(drillPicker)).toHaveFocus();
        await screen.findByText(drillMatched);
        expect(read).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole('button', recheckDrill)).toBeNull();
        expect(screen.getByText(/شناسهٔ ساخت قبلی هنوز بررسی نشده است/)).toBeVisible();
        expect(screen.getByText(/شناسهٔ ساخت ردشده هنوز بررسی نشده است/)).toBeVisible();
        expect(screen.getByLabelText(drillProfile)).toHaveValue('');
        expect(screen.getByText(/اثر انگشت نمایهٔ پیشنهادی هنوز بررسی نشده است/)).toBeVisible();
        expectRecordPending();
        await saveDrillRecord();
        expect(screen.queryByText(recordMatch)).toBeNull();
        replace(recordPicker, saved);
        await screen.findByText(recordMatch);
        expect(screen.queryByRole('link', { name: /چک‌لیست/ })).toBeNull();
        expect(downloadText(screen.getByRole('link', report))).toBe(before);
        expect(screen.getByRole('link', reverse)).toHaveAttribute('href', href);
        expect(container.textContent).not.toMatch(
          /never-render|private-example|rasta_|[a-f0-9]{64}/,
        );
        expect(fetchRequest).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        expect(store).not.toHaveBeenCalled();
      });

      it('binds a retained drill to the exact newly checked manifest even for identical dumps', async () => {
        render(destination());
        await matchDestinationRehearsal();
        replace(drillPrevious, digestFile(recovery.pin));
        await screen.findByText(pinMatched);
        await verifyDestinationDumps(setManifest + '\n');
        expect(screen.queryByText(pinMatched)).toBeNull();
        expect(screen.queryByLabelText(drillPrevious)).toBeNull();
        fireEvent.click(screen.getByRole('button', recheckDrill));
        await screen.findByText(drillMismatch);
        expect(screen.queryByText(drillMatched)).toBeNull();
        expect(screen.queryByLabelText(drillCandidate)).toBeNull();
        expect(screen.getByText(confirmed)).toBeVisible();

        await verifyDestinationDumps();
        fireEvent.click(screen.getByRole('button', recheckDrill));
        await screen.findByText(drillMatched);
        expect(screen.queryByText(pinMatched)).toBeNull();
      });

      it('discards late drill reads across dump replacement and forgets the file on clear or reset', async () => {
        render(destination());
        await matchDestinationRehearsal();
        const late = delayedFile(rehearsal);
        const read = jest.spyOn(late.input, 'text');
        replace(drillPicker, late.input);
        replace(destinationPicker, ...files);
        await screen.findByText(drillPending);
        await late.finish();
        expect(screen.queryByText(drillMatched)).toBeNull();
        expect(screen.getByText(drillPending)).toBeVisible();
        fireEvent.click(screen.getByRole('button', recheckDrill));
        await screen.findByText(drillMatched);
        expect(read).toHaveBeenCalledTimes(2);
        fireEvent.click(screen.getByRole('button', clearDrill));
        expect(screen.getByText(drillPending)).toBeVisible();
        expect(screen.getByLabelText(drillPicker)).toHaveFocus();
        expect(screen.getByText(confirmed)).toBeVisible();
        expect(screen.queryByRole('button', recheckDrill)).toBeNull();

        replace(drillPicker, file(rehearsal));
        await screen.findByText(drillMatched);
        fireEvent.click(screen.getByRole('button', reset));
        await verifyDestinationDumps();
        expect(screen.queryByRole('button', recheckDrill)).toBeNull();
        expect(screen.getByText(drillPending)).toBeVisible();
      });

      it('checks the complete unordered set, blocks a corrupt retry and forgets evidence on draft edits', async () => {
        const { container, request, store, toggle, href } = await openReverse();
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();
        expect(screen.queryByLabelText(reviewPicker)).toBeNull();
        expect(screen.getByRole('link', reverse)).toHaveAccessibleDescription(planning);
        expect(screen.queryByRole('link', report)).toBeNull();
        chooseLists();
        const picker = await screen.findByLabelText(destinationPicker);
        expect(picker).toHaveAttribute('multiple');
        expect(picker).toHaveAccessibleDescription(/جایگزین آزمایش بازیابی نیست/);
        expect(screen.getByRole('link', reverse)).toHaveAccessibleDescription(unverified);
        expect(screen.getByRole('link', reverse)).toHaveAccessibleDescription(planning);
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(screen.queryByLabelText(reviewPicker)).toBeNull();
        replace(destinationPicker, ...[...files].reverse());
        expect(await screen.findByText(confirmed)).toBeVisible();
        expect(screen.getByRole('link', reverse)).toHaveAccessibleDescription(confirmed);
        expect(screen.getByRole('link', reverse)).toHaveAttribute('href', href);
        expect(screen.getByRole('link', reverse)).not.toHaveAccessibleDescription(planning);
        const review = screen.getByRole('link', report);
        expect(review).toHaveAccessibleDescription(confirmed);
        expect(review).toHaveAttribute('download', 'rasta-province-reverse-review.txt');
        expect(review).toHaveAttribute(
          'href',
          expect.stringMatching(/^data:text\/plain;charset=utf-8,/),
        );
        const body = downloadText(review);
        const plan = downloadText(screen.getByRole('link', reverse));
        // The read-only CLI consumes this exact v1 pair in province-offline-recovery.test.mjs.
        expect(hash(JSON.stringify([plan, body]))).toBe(
          'fc0e345b80ad5ba1ac9f5bfb94e3f505f95c88bb9da735eaae1f6be8c9d00397',
        );
        const planDigest = hash(plan);
        const rows = [...databases].sort().map((database) => {
          const bytes = contents[databases.indexOf(database)];
          return [database, bytes.length, createHash('sha256').update(bytes).digest('hex')];
        });
        const reference = hash(
          JSON.stringify(['rasta-province-reverse-review-v1', planDigest, rows]),
        );
        expect(body.match(/[a-f0-9]{64}/g)).toEqual([planDigest, reference]);
        const fa = new Intl.NumberFormat('fa-IR');
        expect(body).toContain(fa.format(files.length) + ' فایل');
        expect(body).toContain(
          fa.format(files.reduce((sum, file) => sum + file.size, 0)) + ' بایت',
        );
        expect(body).toContain('مجوز بازگشت یا فعال‌سازی ماژول‌ها را تأیید نمی‌کند');
        expect(body).not.toMatch(/never-render|private-example|rasta_|\.dump/);
        expect(screen.queryByText(setVerified)).toBeNull();
        const saved = reviewFile(body);
        const importPicker = screen.getByLabelText(reviewPicker);
        expect(importPicker).toHaveAccessibleDescription(/در همین مرورگر.*به سرور فرستاده نمی‌شود/);
        replace(reviewPicker, saved);
        expect(await screen.findByText(reviewMatched)).toHaveTextContent(
          /آمادگی برای بازیابی را ثابت نمی‌کند/,
        );
        expect(importPicker).toHaveAccessibleDescription(reviewMatched);
        expect(importPicker).toHaveAttribute('aria-invalid', 'false');
        expect(await axe(container)).toHaveNoViolations();

        const last = files[files.length - 1];
        replace(destinationPicker, ...files.slice(0, -1), new File([contents[0]], last.name));
        expect(screen.queryByText(reviewMatched)).toBeNull();
        expect(screen.queryByLabelText(reviewPicker)).toBeNull();
        expect(screen.queryByText(confirmed)).toBeNull();
        expect(screen.queryByRole('link', reverse)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(await screen.findByText(changed)).toBeVisible();
        expect(screen.queryByLabelText(reviewPicker)).toBeNull();
        expect(screen.queryByText(confirmed)).toBeNull();
        expect(screen.queryByRole('link', reverse)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(container.textContent).not.toMatch(
          /never-render|private-example|rasta_|[a-f0-9]{64}/,
        );
        replace(destinationPicker, ...files);
        await screen.findByText(confirmed);
        expect(downloadText(screen.getByRole('link', report))).toBe(body);
        expect(screen.queryByText(reviewMatched)).toBeNull();
        replace(reviewPicker, saved);
        await screen.findByText(reviewMatched);
        toggle('بیمه');
        expect(screen.queryByText(reviewMatched)).toBeNull();
        expect(screen.queryByLabelText(listsPicker)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        toggle('بیمه');
        expect(screen.getByText(unchecked)).toBeVisible();
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();
        expect(screen.queryByText(confirmed)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(fetchRequest).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        expect(store).not.toHaveBeenCalled();
      });

      it.each(['backup', 'restore'])(
        'rereads both destination inventories locally after a transient %s read failure',
        async (role) => {
          const { container, request, store, href } = await openReverse();
          const backup = new File([setManifest], 'never-render-dumps.json');
          const restore = new File([inventory], 'never-render-targets.json');
          const backupRead = jest.spyOn(backup, 'slice');
          const restoreRead = jest.spyOn(restore, 'slice');
          const retry = role === 'backup' ? retryBackup : retryRestore;
          const failed = role === 'backup' ? backupRead : restoreRead;
          failed.mockImplementationOnce(() => {
            throw new Error('never-render-read-failure');
          });
          replace(listsPicker, backup, restore);
          const button = await screen.findByRole('button', retry);
          expect(button).toHaveAccessibleDescription(/هر دو فهرست دوباره بررسی می‌شوند/);
          expect(screen.queryByLabelText(destinationPicker)).toBeNull();
          expect(screen.queryByRole('link', reverse)).toBeNull();
          expect(container.textContent).not.toMatch(/never-render|rasta_|[a-f0-9]{64}/);

          fireEvent.click(button);
          expect(screen.getByLabelText(listsPicker)).toHaveFocus();
          expect(screen.queryByRole('button', retry)).toBeNull();
          await screen.findByText(unverified);
          expect(backupRead).toHaveBeenCalledTimes(2);
          expect(restoreRead).toHaveBeenCalledTimes(2);
          expect(screen.queryByLabelText(replaceBackup)).toBeNull();
          expect(screen.queryByLabelText(replaceRestore)).toBeNull();
          expect(screen.getByRole('link', reverse)).toHaveAccessibleDescription(planning);
          expect(screen.queryByRole('link', report)).toBeNull();
          expect(screen.queryByLabelText(drillPicker)).toBeNull();
          replace(destinationPicker, ...files);
          await screen.findByRole('link', report);
          expect(screen.getByRole('link', reverse)).toHaveAttribute('href', href);
          expect(screen.queryByLabelText(drillPicker)).toBeNull();
          expect(fetchRequest).not.toHaveBeenCalled();
          expect(request).not.toHaveBeenCalled();
          expect(store).not.toHaveBeenCalled();
        },
      );

      it('blocks readiness when a retried destination inventory belongs to another profile', async () => {
        const { container } = await openReverse();
        const other = setManifest.replace(recovery.profileDigest, hash('other-profile'));
        const backup = new File([other], 'never-render-other.json');
        jest.spyOn(backup, 'slice').mockReturnValueOnce(new Blob());
        replace(listsPicker, new File([inventory], 'never-render-targets.json'), backup);
        fireEvent.click(await screen.findByRole('button', retryBackup));
        await screen.findByText(/با نمایهٔ مقصد مطابقت ندارد/);
        expect(screen.queryByRole('button', retryBackup)).toBeNull();
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();
        expect(screen.queryByRole('link', reverse)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(screen.queryByLabelText(drillPicker)).toBeNull();
        expect(container.textContent).not.toMatch(/never-render|rasta_|[a-f0-9]{64}/);
        replace(replaceBackup, new File([setManifest], 'never-render-dumps.json'));
        await screen.findByText(unverified);
      });

      it.each(['reset', 'profile change', 'new pair'])(
        'discards a pending destination retry after a %s',
        async (change) => {
          const view = render(destination());
          const restore = new File([inventory], 'never-render-targets.json');
          jest.spyOn(restore, 'slice').mockReturnValueOnce(new Blob());
          replace(listsPicker, restore, new File([setManifest], 'never-render-dumps.json'));
          const retry = await screen.findByRole('button', retryRestore);
          const finishPartner = delayNextByteRead();
          const finishRestore = delayNextByteRead();
          fireEvent.click(retry);
          await act(finishPartner);
          expect(screen.getByText(/در حال بررسی فهرست‌های مقصد/)).toBeVisible();
          expect(screen.queryByRole('button', retryRestore)).toBeNull();
          if (change === 'reset') {
            fireEvent.click(screen.getByRole('button', reset));
          } else if (change === 'profile change') {
            view.rerender(destination(hash('another-profile')));
            view.rerender(destination());
          } else {
            chooseLists(setManifest.replace(recovery.profileDigest, hash('other-profile')));
            await screen.findByLabelText(replaceBackup);
          }
          await act(finishRestore);
          const expected = change === 'new pair' ? /با نمایهٔ مقصد مطابقت ندارد/ : unchecked;
          expect(screen.getByText(expected)).toBeVisible();
          expect(screen.queryByRole('button', retryRestore)).toBeNull();
          expect(screen.queryByLabelText(replaceRestore)).toBeNull();
          expect(screen.queryByLabelText(destinationPicker)).toBeNull();
          expect(screen.queryByLabelText(drillPicker)).toBeNull();
        },
      );

      it('replaces only the unreadable destination restore list and rechecks the pair and all dumps', async () => {
        const { container, request, store, href } = await openReverse();
        chooseLists();
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, ...files);
        await screen.findByRole('link', report);

        const backup = new File([setManifest], 'never-render-dumps.json');
        const read = jest.spyOn(backup, 'slice');
        replace(listsPicker, new File([Uint8Array.of(0xff)], 'never-render-bad.json'), backup);
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(screen.queryByText(confirmed)).toBeNull();
        await screen.findByText(/خواندن فهرست‌های مقصد ممکن نشد/);
        const retry = screen.getByLabelText(replaceRestore);
        expect(retry).not.toHaveAttribute('multiple');
        expect(retry).toHaveAccessibleDescription(/فهرست پشتیبان مقصد/);
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();
        expect(screen.queryByRole('link', reverse)).toBeNull();
        expect(read).toHaveBeenCalledTimes(1);

        replace(replaceRestore, new File([inventory], 'never-render-targets.json'));
        await screen.findByText(unverified);
        expect(read).toHaveBeenCalledTimes(2);
        expect(screen.queryByLabelText(replaceRestore)).toBeNull();
        expect(screen.getByRole('link', reverse)).toHaveAccessibleDescription(planning);
        expect(screen.queryByRole('link', report)).toBeNull();
        replace(destinationPicker, new File([contents[1]], files[0].name), ...files.slice(1));
        await screen.findByText(changed);
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(screen.queryByRole('link', reverse)).toBeNull();
        const reads = files.map((file) => jest.spyOn(file, 'slice'));
        replace(repairPicker, files[0]);
        await screen.findByText(confirmed);
        for (const slice of reads) expect(slice).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('link', reverse)).toHaveAttribute('href', href);
        expect(screen.getByRole('link', report)).toBeVisible();
        expect(container.textContent).not.toMatch(/never-render|rasta_|[a-f0-9]{64}/);
        expect(fetchRequest).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        expect(store).not.toHaveBeenCalled();
      });

      it('rejects mismatched, incomplete and wrong-role replacements without losing the restore list', async () => {
        render(destination());
        const restore = new File([inventory], 'never-render-targets.json');
        const backup = new File([setManifest], 'never-render-dumps.json');
        replace(listsPicker, restore, new File(['{'], 'never-render-invalid.json'));
        await screen.findByLabelText(replaceBackup);
        const other = setManifest.replace(recovery.profileDigest, hash('other-profile'));
        replace(replaceBackup, new File([other], backup.name));
        await screen.findByText(/با نمایهٔ مقصد مطابقت ندارد/);
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();
        const partial = JSON.stringify({ profileDigest: recovery.profileDigest, dumps: [] });
        replace(replaceBackup, new File([partial], backup.name));
        await screen.findByText(/همهٔ پایگاه‌های دادهٔ مقصد را پوشش نمی‌دهند/);
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();
        replace(replaceBackup, restore);
        await screen.findByText(/دو فهرست معتبر و متفاوت/);
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();
        replace(replaceBackup, backup);
        await screen.findByText(unverified);
        expect(screen.queryByLabelText(replaceBackup)).toBeNull();
      });

      it('bounds destination retries and discards the old partner when a fresh pair fails', async () => {
        const { container } = render(destination());
        const backup = new File([setManifest], 'never-render-dumps.json');
        const bad = new File(['{'], 'never-render-invalid.json');
        replace(listsPicker, backup, bad);
        await screen.findByLabelText(replaceRestore);
        expect(screen.queryByRole('button', retryRestore)).toBeNull();
        expect(await axe(container)).toHaveNoViolations();

        const read = jest.spyOn(FileReader.prototype, 'readAsArrayBuffer');
        const oversized = new File([new Uint8Array(MAX_LIST_BYTES + 1)], 'never-render-large.json');
        replace(replaceRestore, oversized);
        await screen.findByLabelText(replaceRestore);
        replace(replaceRestore, backup, bad);
        await screen.findByLabelText(replaceRestore);
        expect(read).not.toHaveBeenCalled();
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();

        const partial = JSON.stringify({ profileDigest: recovery.profileDigest, targets: [] });
        replace(listsPicker, new File([partial], 'never-render-partial.json'), bad);
        await screen.findByText(/همهٔ پایگاه‌های دادهٔ مقصد را پوشش نمی‌دهند/);
        expect(screen.queryByLabelText(replaceBackup)).toBeNull();
        expect(screen.queryByLabelText(replaceRestore)).toBeNull();
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();

        const unreadable = new File([Uint8Array.of(0xff)], 'never-render-unreadable.json');
        replace(listsPicker, unreadable, bad);
        await screen.findByText(/خواندن فهرست‌های مقصد ممکن نشد/);
        expect(screen.queryByRole('button', retryBackup)).toBeNull();
        expect(screen.queryByRole('button', retryRestore)).toBeNull();
      });

      it('never trusts a stale partner or carries a destination retry across reset or profile changes', async () => {
        const view = render(destination());
        const backup = new File([setManifest], 'never-render-dumps.json');
        const bad = new File([Uint8Array.of(0xff)], 'never-render-invalid.json');
        replace(listsPicker, backup, bad);
        await screen.findByLabelText(replaceRestore);
        jest.spyOn(backup, 'slice').mockImplementationOnce(() => {
          throw new Error('never-render-read-failure');
        });
        replace(replaceRestore, new File([inventory], 'never-render-targets.json'));
        await screen.findByText(/خواندن فهرست‌های مقصد ممکن نشد/);
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();
        expect(screen.queryByLabelText(replaceRestore)).toBeNull();
        expect(view.container.textContent).not.toContain('never-render');
        fireEvent.click(screen.getByRole('button', retryBackup));
        await screen.findByText(unverified);

        replace(listsPicker, backup, bad);
        await screen.findByLabelText(replaceRestore);
        fireEvent.click(screen.getByRole('button', reset));
        expect(screen.queryByLabelText(replaceRestore)).toBeNull();
        expect(screen.queryByRole('button', retryRestore)).toBeNull();
        expect(screen.getByLabelText(listsPicker)).toHaveFocus();
        replace(listsPicker, bad, backup);
        await screen.findByLabelText(replaceRestore);
        view.rerender(destination(hash('another-profile')));
        expect(screen.getByText(unchecked)).toBeVisible();
        expect(screen.queryByLabelText(replaceRestore)).toBeNull();
        view.rerender(destination());
        expect(screen.queryByRole('button', retryRestore)).toBeNull();
        expect(screen.queryByLabelText(replaceRestore)).toBeNull();
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();
      });

      it('repairs one corrupt dump in manifest order and rereads every retained file before handoff', async () => {
        const { container, request, store, href } = await openReverse();
        chooseLists();
        await screen.findByLabelText(destinationPicker);
        const siblings = files.slice(1).map((file) => jest.spyOn(file, 'slice'));
        const corrupt = new File([contents[1]], files[0].name);
        replace(destinationPicker, ...files.slice(1).reverse(), corrupt);
        await screen.findByText(changed);
        const picker = screen.getByLabelText(repairPicker);
        expect(picker).not.toHaveAttribute('multiple');
        expect(picker).toHaveAttribute('accept', '.dump');
        expect(picker).toHaveAccessibleDescription(/ردیف ۱/);
        expect(screen.queryByRole('link', reverse)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(container.textContent).not.toMatch(
          /never-render|private-example|rasta_|[a-f0-9]{64}/,
        );
        for (const read of siblings) expect(read).toHaveBeenCalledTimes(1);
        expect(await axe(container)).toHaveNoViolations();

        replace(repairPicker, files[0]);
        expect(screen.queryByRole('link', reverse)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        await screen.findByText(confirmed);
        for (const read of siblings) expect(read).toHaveBeenCalledTimes(2);
        expect(screen.queryByLabelText(repairPicker)).toBeNull();
        expect(screen.getByRole('link', reverse)).toHaveAttribute('href', href);
        expect(screen.getByRole('link', report)).toHaveAccessibleDescription(confirmed);
        expect(screen.queryByText(setVerified)).toBeNull();
        expect(fetchRequest).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        expect(store).not.toHaveBeenCalled();
      });

      it('blocks mixed backups and detects a retained dump changing during correction', async () => {
        await openReverse();
        chooseLists();
        await screen.findByLabelText(destinationPicker);
        const short = new File([bytes], files[0].name);
        const read = jest.spyOn(short, 'slice');
        replace(destinationPicker, short, ...files.slice(1));
        await screen.findByText(/اندازهٔ فایل با اندازهٔ ثبت‌شده/);
        expect(read).not.toHaveBeenCalled();
        replace(repairPicker, files[0], files[1]);
        await screen.findByText(/فقط یک فایل پشتیبان انتخاب کنید/);
        replace(repairPicker, files[1]);
        await screen.findByText(/نام فایل با سرویس مشخص‌شده هم‌خوان نیست/);
        replace(repairPicker, new File([contents[1]], files[0].name));
        await screen.findByText(changed);
        expect(screen.queryByRole('link', reverse)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();

        jest.spyOn(files[1], 'slice').mockReturnValueOnce(new Blob([contents[0]]));
        replace(repairPicker, files[0]);
        await screen.findByText(changed);
        expect(screen.getByLabelText(repairPicker)).toHaveAccessibleDescription(/ردیف ۲/);
        expect(screen.queryByRole('link', reverse)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        replace(repairPicker, files[1]);
        await screen.findByText(confirmed);
      });

      it('only advances past a failed row after its replacement matches and rechecks it at the end', async () => {
        await openReverse();
        chooseLists();
        await screen.findByLabelText(destinationPicker);
        const corrupt = new File([contents[0]], files[1].name);
        jest.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new Error('private-example'));
        replace(destinationPicker, files[0], corrupt, ...files.slice(2));
        await screen.findByText(unreadable);
        replace(repairPicker, new File([contents[1]], files[0].name));
        await screen.findByText(changed);
        expect(screen.getByLabelText(repairPicker)).toHaveAccessibleDescription(/ردیف ۱/);

        const read = jest.spyOn(files[0], 'slice');
        replace(repairPicker, files[0]);
        await screen.findByText(changed);
        expect(screen.getByLabelText(repairPicker)).toHaveAccessibleDescription(/ردیف ۲/);
        expect(screen.queryByRole('link', reverse)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(read).toHaveBeenCalledTimes(1);
        replace(repairPicker, files[1]);
        await screen.findByText(confirmed);
        expect(read).toHaveBeenCalledTimes(2);
      });

      it('forgets retained dumps on list reselection and ignores a correction finishing on new lists', async () => {
        await openReverse();
        const corrupt = new File([contents[1]], files[0].name);
        chooseLists();
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, corrupt, ...files.slice(1));
        await screen.findByLabelText(repairPicker);
        chooseLists();
        expect(screen.queryByLabelText(repairPicker)).toBeNull();
        await screen.findByText(unverified);
        expect(screen.queryByLabelText(repairPicker)).toBeNull();

        replace(destinationPicker, corrupt, ...files.slice(1));
        await screen.findByLabelText(repairPicker);
        let finish!: (value: ArrayBuffer) => void;
        const pending = new Promise<ArrayBuffer>((resolve) => {
          finish = resolve;
        });
        const hashing = jest.spyOn(crypto.subtle, 'digest').mockReturnValueOnce(pending);
        replace(repairPicker, files[0]);
        await waitFor(() => expect(hashing).toHaveBeenCalledTimes(1));
        chooseLists(setManifest.replace(setEntries[1].sha256, hash('another backup')));
        await screen.findByText(unverified);
        await act(async () =>
          finish(Uint8Array.from(Buffer.from(setEntries[0].sha256, 'hex')).buffer),
        );
        expect(hashing).toHaveBeenCalledTimes(1);
        expect(screen.queryByLabelText(repairPicker)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(screen.getByRole('link', reverse)).toHaveAccessibleDescription(planning);
        replace(destinationPicker, files[0]);
        await screen.findByText(/فایل پشتیبان را با هم انتخاب کنید/);
        expect(screen.queryByRole('link', reverse)).toBeNull();
      });

      it('requires a new byte check for reselected lists, rejects a substituted set and clears verification on reset', async () => {
        const { href } = await openReverse();
        chooseLists();
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, ...files);
        const first = downloadText(await screen.findByRole('link', report));
        const saved = reviewFile(first);
        replace(reviewPicker, saved);
        await screen.findByText(reviewMatched);
        chooseLists();
        expect(screen.queryByText(reviewMatched)).toBeNull();
        expect(screen.queryByLabelText(reviewPicker)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(screen.queryByRole('link', reverse)).toBeNull();
        await screen.findByText(unverified);
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(screen.getByRole('link', reverse)).toHaveAccessibleDescription(planning);

        const nextBytes = Uint8Array.of(...bytes, 255);
        const nextDigest = createHash('sha256').update(nextBytes).digest('hex');
        chooseLists(setManifest.replace(setEntries[0].sha256, nextDigest));
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, new File([nextBytes], files[0].name), ...files.slice(1));
        const second = downloadText(await screen.findByRole('link', report));
        expect(second).not.toBe(first);
        expect(second).not.toContain(nextDigest);
        expect(reviewFile(second).size).toBe(saved.size);
        replace(reviewPicker, saved);
        await screen.findByText(reviewMismatch);
        expect(screen.queryByText(reviewMatched)).toBeNull();
        replace(reviewPicker, reviewFile(second));
        await screen.findByText(reviewMatched);
        expect(screen.getByRole('link', reverse)).toHaveAttribute('href', href);
        fireEvent.click(screen.getByRole('button', reset));
        expect(screen.queryByText(reviewMatched)).toBeNull();
        expect(screen.queryByLabelText(reviewPicker)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(screen.queryByText(confirmed)).toBeNull();
        expect(screen.getByRole('link', reverse)).toHaveAccessibleDescription(planning);
        expect(screen.getByRole('link', reverse)).toHaveAttribute('href', href);
      });

      it('discards a late report digest after resetting the review', async () => {
        await openReverse();
        chooseLists();
        await screen.findByLabelText(destinationPicker);
        let finish!: (value: ArrayBuffer) => void;
        const pending = new Promise<ArrayBuffer>((resolve) => {
          finish = resolve;
        });
        const hashing = jest.spyOn(crypto.subtle, 'digest');
        for (const entry of setEntries) {
          hashing.mockResolvedValueOnce(Uint8Array.from(Buffer.from(entry.sha256, 'hex')).buffer);
        }
        hashing.mockResolvedValueOnce(new Uint8Array(32).buffer).mockReturnValueOnce(pending);
        replace(destinationPicker, ...files);
        await waitFor(() => expect(hashing).toHaveBeenCalledTimes(files.length + 2));
        expect(screen.queryByRole('link', reverse)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        fireEvent.click(screen.getByRole('button', reset));
        await act(async () => finish(new Uint8Array(32).buffer));
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(screen.queryByText(confirmed)).toBeNull();
        expect(screen.getByRole('link', reverse)).toHaveAccessibleDescription(unchecked);
      });

      it('withholds both downloads if hashing the plan fails after all dumps match', async () => {
        const { container } = await openReverse();
        const plan = downloadText(screen.getByRole('link', reverse));
        chooseLists();
        await screen.findByLabelText(destinationPicker);
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        const planSize = new TextEncoder().encode(plan).length;
        jest
          .spyOn(crypto.subtle, 'digest')
          .mockImplementation((algorithm, data) =>
            data.byteLength === planSize
              ? Promise.reject(new Error('never-render-failure'))
              : digest(algorithm, data),
          );
        replace(destinationPicker, ...files);
        expect(await screen.findByText(/ساخت گزارش تطبیق برای این طرح ممکن نشد/)).toBeVisible();
        expect(screen.queryByLabelText(reviewPicker)).toBeNull();
        expect(screen.queryByRole('link', reverse)).toBeNull();
        expect(screen.queryByRole('link', report)).toBeNull();
        expect(screen.queryByText(confirmed)).toBeNull();
        expect(container.innerHTML).not.toContain('never-render-failure');
      });

      it('drops a prior match immediately on an incomplete selection without reading any dumps', async () => {
        render(destination());
        chooseLists();
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, ...files);
        await screen.findByText(confirmed);
        expect(screen.queryByLabelText(reviewPicker)).toBeNull();
        const read = jest.spyOn(FileReader.prototype, 'readAsArrayBuffer');
        replace(destinationPicker, ...files.slice(1));
        expect(screen.queryByText(confirmed)).toBeNull();
        await screen.findByText(/دقیقاً .* فایل پشتیبان را با هم انتخاب کنید/);
        expect(read).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'پاک کردن بررسی پشتیبان مقصد' }));
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();
        expect(screen.getByLabelText(listsPicker)).toHaveFocus();
      });

      it('keeps the active handoff pending even for identical lists and resets on a new profile digest', async () => {
        const { select } = open(active);
        select(file(setManifest), file(inventory));
        await screen.findByLabelText(reportPicker);
        drillFiles().importReport({
          recovery: { ...recovery, dumpManifestSha256: hash(setManifest) },
        });
        await screen.findByText(matched);
        const pending = /یکپارچگی مجموعهٔ کامل فایل‌های پشتیبان را بررسی کنید/;
        expect(screen.getByText(pending)).toBeVisible();
        const view = render(destination());
        chooseLists();
        await screen.findByLabelText(destinationPicker);
        replace(destinationPicker, ...files);
        await screen.findByText(confirmed);
        replace(drillPicker, file(rehearsal));
        await screen.findByText(drillMatched);
        expect(screen.getByText(pending)).toBeVisible();
        expect(screen.queryByText(setVerified)).toBeNull();
        expect(view.container.innerHTML).not.toMatch(/never-render|rasta_|[a-f0-9]{64}/);
        view.rerender(destination(hash('another staged profile')));
        expect(screen.getByText(unchecked)).toBeVisible();
        expect(screen.queryByText(drillMatched)).toBeNull();
        expect(screen.queryByLabelText(drillPicker)).toBeNull();
        expect(screen.queryByText(confirmed)).toBeNull();
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();
        chooseLists();
        await screen.findByText(/با نمایهٔ مقصد مطابقت ندارد/);
        expect(screen.queryByLabelText(destinationPicker)).toBeNull();
        expect(screen.getByText(matched)).toBeVisible();
      });

      it('discards a late hash when the reviewed destination manifest is replaced', async () => {
        render(destination());
        chooseLists();
        const picker = await screen.findByLabelText(destinationPicker);
        let finish!: (value: ArrayBuffer) => void;
        const pending = new Promise<ArrayBuffer>((resolve) => {
          finish = resolve;
        });
        const hashing = jest.spyOn(crypto.subtle, 'digest').mockReturnValueOnce(pending);
        replace(destinationPicker, ...files);
        await waitFor(() => expect(hashing).toHaveBeenCalledTimes(1));
        expect(picker).toBeDisabled();
        expect(screen.getByText(/در حال بررسی فایل ۱ از/)).toBeVisible();
        chooseLists(setManifest.replace(setEntries[0].sha256, hash('changed')));
        await screen.findByText(unverified);
        await act(async () =>
          finish(Uint8Array.from(Buffer.from(setEntries[0].sha256, 'hex')).buffer),
        );
        expect(hashing).toHaveBeenCalledTimes(1);
        expect(screen.getByText(unverified)).toBeVisible();
        replace(destinationPicker, ...files);
        await screen.findByText(changed);
        expect(screen.queryByText(confirmed)).toBeNull();
      });
    });
  });

  function drillFiles(current = active, services = [...provinceServices(current)]) {
    const profileDigest = hash(JSON.stringify([current.provinceId, [...current.modules].sort()]));
    const requiredRestores: { service: string; database: string }[] = services.map((service) => ({
      service,
      database: 'rasta_' + service.replaceAll('-', '_'),
    }));
    const databases = requiredRestores.map(({ database }) => database);
    const manifest = JSON.stringify({
      profileDigest,
      dumps: databases.map((database) => ({
        database,
        bytes: Buffer.byteLength(database),
        sha256: hash(database),
      })),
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
    function reportText(changes: Partial<typeof province> = {}): string {
      return JSON.stringify({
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
    }
    function importReport(changes: Partial<typeof province> = {}): void {
      const report = reportText(changes);
      fireEvent.change(screen.getByLabelText('انتخاب گزارش تمرین'), {
        target: { files: [file(report)] },
      });
    }
    return {
      manifest,
      importReport,
      reportText,
      databases,
      recovery,
      restartRecommendation,
      province,
    };
  }

  async function openDrill(current = active) {
    const drill = drillFiles(current);
    const { select, container } = open(current);
    select(file(drill.manifest));
    await screen.findByLabelText('انتخاب گزارش تمرین');
    return { container, select, ...drill };
  }

  describe('retrying a shared build file', () => {
    const sourceProfile = parseProvinceProfile({ ...active, provinceId: 'آزمایش' });
    const candidate = { ...sourceProfile, modules: [...sourceProfile.modules, 'rewards'].sort() };
    const { manifest, province, reportText } = drillFiles(
      sourceProfile,
      [...provinceServices(sourceProfile)].sort(),
    );
    const recovery = {
      ...province.recovery,
      rejected: {
        ...province.recovery.rejected,
        profileDigest: hash(JSON.stringify([candidate.provinceId, candidate.modules])),
      },
    };
    const scenario = { ...province, recovery, candidateStatus: 200, failedRoute: '/v1/rewards/me' };
    const inventory = JSON.stringify({
      profileDigest: recovery.profileDigest,
      targets: province.databases,
    });
    const standalonePicker = 'انتخاب گزارش مستقل بازگشت';
    const sharedPrevious = previousFile + ' برای هر دو گزارش';
    const sharedCandidate = 'انتخاب فایل چکیدهٔ ساخت پیشنهادی برای هر دو گزارش';
    const download = { name: 'دریافت گزارش تطبیق بازگشت' };
    const checklist = { name: 'دریافت چک‌لیست بازبینی بازیابی' };
    const retryPrevious = {
      name: 'تلاش دوباره برای خواندن فایل چکیدهٔ ساخت قبلی برای هر دو گزارش',
    };
    const retryCandidate = {
      name: 'تلاش دوباره برای خواندن فایل چکیدهٔ ساخت پیشنهادی برای هر دو گزارش',
    };
    const previousStatus = (): HTMLElement => screen.getByRole('status', { name: 'ساخت قبلی' });
    const candidateStatus = (): HTMLElement =>
      screen.getByRole('status', { name: 'ساخت پیشنهادی' });

    function rollbackReport(pin = recovery.pin): string {
      return JSON.stringify({
        ...scenario,
        recovery: { ...recovery, pin },
        databases: undefined,
        mode: 'offline-recovery',
        scenario: 'misrouted',
        recheckedTenants: 2,
      });
    }

    async function loadReports(rollbackPin = recovery.pin): Promise<HTMLElement> {
      const { select, container } = open(sourceProfile);
      select(file(manifest), file(inventory));
      await screen.findByLabelText(reportPicker);
      replace(reportPicker, file(reportText(scenario)));
      await screen.findByText(matched);
      fireEvent.click(screen.getByText('بررسی گزارش مستقل بازگشت'));
      replace(standalonePicker, file(rollbackReport(rollbackPin)));
      await screen.findByLabelText(sharedPrevious);
      replace('انتخاب فایل نمایهٔ مبدأ', new File([JSON.stringify(sourceProfile)], 'source.json'));
      await screen.findByText(/نمایهٔ مبدأ با محدودهٔ مجاز و فهرست پشتیبان هم‌خوان است/);
      replace('انتخاب فایل نمایهٔ پیشنهادی', new File([JSON.stringify(candidate)], 'target.json'));
      await screen.findByText(profileMatched);
      return container;
    }

    function failNextRead(): void {
      jest.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementationOnce(() => {
        throw new Error('private-read-error');
      });
    }

    function expectBlocked(): void {
      expect(screen.queryByRole('link', download)).toBeNull();
      expect(screen.queryByRole('link', checklist)).toBeNull();
    }

    it('rereads once for both reports, preserving the other build and blocking download until verified', async () => {
      const container = await loadReports();
      replace(
        'انتخاب مجموعهٔ پشتیبان',
        ...province.databases.map((database) => new File([database], database + '.dump')),
      );
      await screen.findByText(/یکپارچگی مجموعه نسبت به فهرست پشتیبان تأیید شد/);
      const previous = digestFile(recovery.pin);
      const next = digestFile(recovery.rejected.pin);
      const readPrevious = jest.spyOn(previous, 'slice');
      const readNext = jest.spyOn(next, 'slice');
      replace(sharedCandidate, next);
      replace(sharedPrevious, digestFile(recovery.pin));
      expect(await screen.findByRole('link', download)).toBeVisible();
      expect(screen.getByRole('link', checklist)).toBeVisible();

      failNextRead();
      replace(sharedPrevious, previous);
      const retry = await screen.findByRole('button', retryPrevious);
      expect(retry).toHaveAccessibleDescription(
        /تمرین محلی — فایل خوانده نشد.*بازگشت مستقل — فایل خوانده نشد/,
      );
      expect(readPrevious).toHaveBeenCalledTimes(1);
      expect(container.innerHTML).not.toContain('private-read-error');
      expect(container.innerHTML).not.toContain(previous.name);
      expectBlocked();
      const finish = delayNextByteRead();
      fireEvent.click(retry);
      expect(screen.getByLabelText(sharedPrevious)).toHaveFocus();
      expect(screen.queryByRole('button', retryPrevious)).toBeNull();
      expect(previousStatus()).toHaveTextContent(
        /تمرین محلی — در حال بررسی.*بازگشت مستقل — در حال بررسی/,
      );
      expectBlocked();
      await act(finish);
      expect(await screen.findByRole('link', download)).toBeVisible();
      expect(screen.getByRole('link', checklist)).toBeVisible();
      expect(screen.getAllByText(pinMatched)).toHaveLength(2);
      expect(readPrevious).toHaveBeenCalledTimes(2);
      expect(readNext).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', retryPrevious)).toBeNull();
      for (const secret of [previous.name, recovery.pin, recovery.rejected.pin])
        expect(container.innerHTML).not.toContain(secret);
    });

    it('compares the single reread against each report’s own previous pin', async () => {
      const otherPin = hash('different previous');
      const container = await loadReports(otherPin);
      const previous = digestFile(recovery.pin);
      const read = jest.spyOn(previous, 'slice');
      replace(sharedCandidate, digestFile(recovery.rejected.pin));
      await waitFor(() =>
        expect(candidateStatus()).toHaveTextContent(/بازگشت مستقل — فایل هم‌خوان است/),
      );
      failNextRead();
      replace(sharedPrevious, previous);
      fireEvent.click(await screen.findByRole('button', retryPrevious));
      await screen.findByText(pinMismatch);
      expect(previousStatus()).toHaveTextContent(/تمرین محلی — فایل هم‌خوان است/);
      expect(previousStatus()).toHaveTextContent(/بازگشت مستقل — شناسه هم‌خوان نیست/);
      expect(screen.queryByRole('button', retryPrevious)).toBeNull();
      expect(read).toHaveBeenCalledTimes(2);
      expect(container.innerHTML).not.toContain(otherPin);
      expectBlocked();
    });

    it('keeps a newer independent file selection when a candidate retry finishes', async () => {
      await loadReports();
      replace(sharedPrevious, digestFile(recovery.pin));
      await waitFor(() => expect(screen.getAllByText(pinMatched)).toHaveLength(2));
      failNextRead();
      replace(sharedCandidate, digestFile(recovery.rejected.pin));
      const retry = await screen.findByRole('button', retryCandidate);
      const finish = delayNextByteRead();
      fireEvent.click(retry);
      replace(candidateFile, digestFile(hash('newer independent file')));
      await waitFor(() =>
        expect(candidateStatus()).toHaveTextContent(/تمرین محلی — شناسه هم‌خوان نیست/),
      );
      await act(finish);
      expect(candidateStatus()).toHaveTextContent(/تمرین محلی — شناسه هم‌خوان نیست/);
      expect(candidateStatus()).toHaveTextContent(/بازگشت مستقل — فایل هم‌خوان است/);
      expectBlocked();
      replace(candidateFile, digestFile(recovery.rejected.pin));
      expect(await screen.findByRole('link', download)).toBeVisible();
    });

    it('does not apply a pending retry to a replacement rollback report with identical pins', async () => {
      await loadReports();
      failNextRead();
      replace(sharedPrevious, digestFile(recovery.pin));
      const retry = await screen.findByRole('button', retryPrevious);
      const finish = delayNextByteRead();
      fireEvent.click(retry);
      replace(standalonePicker, file(rollbackReport()));
      expect(screen.queryByLabelText(sharedPrevious)).toBeNull();
      await screen.findByLabelText(sharedPrevious);
      await act(finish);
      expect(previousStatus()).toHaveTextContent(/تمرین محلی — فایل هم‌خوان است/);
      expect(previousStatus()).toHaveTextContent(/بازگشت مستقل — بررسی نشده/);
      expect(screen.queryByRole('button', retryPrevious)).toBeNull();
      expectBlocked();
    });

    it('keeps retries independent after a separate read of the same file fails', async () => {
      await loadReports();
      const previous = digestFile(recovery.pin);
      failNextRead();
      replace(sharedPrevious, previous);
      await screen.findByRole('button', retryPrevious);
      failNextRead();
      replace(previousFile + ' در تمرین مستقل', previous);
      await waitFor(() =>
        expect(previousStatus()).toHaveTextContent(/بازگشت مستقل — فایل خوانده نشد/),
      );
      expect(screen.queryByRole('button', retryPrevious)).toBeNull();
      const retryDrill = { name: 'تلاش دوباره برای خواندن فایل چکیدهٔ ساخت قبلی' };
      failNextRead();
      fireEvent.click(screen.getByRole('button', retryDrill));
      fireEvent.click(await screen.findByRole('button', retryDrill));
      await waitFor(() =>
        expect(previousStatus()).toHaveTextContent(/تمرین محلی — فایل هم‌خوان است/),
      );
      expect(previousStatus()).toHaveTextContent(/بازگشت مستقل — فایل خوانده نشد/);
      expect(screen.queryByRole('button', retryPrevious)).toBeNull();
      expectBlocked();
    });
  });

  it.each(['backup', 'restore'])(
    'retains a separately selected %s until the matching inventory arrives',
    async (first) => {
      const { manifest, databases, recovery, importReport } = drillFiles();
      const inventory = JSON.stringify({
        profileDigest: recovery.profileDigest,
        targets: databases,
      });
      const backupFirst = first === 'backup';
      const initial = backupFirst ? manifest : inventory;
      const counterpart = backupFirst ? inventory : manifest;
      const picker = backupFirst ? chooseRestore : chooseBackup;
      const read = jest.fn().mockResolvedValue(initial);
      const { container } = open(active);
      replace(singlePicker, { ...file(initial), text: read });
      await screen.findByLabelText(picker);
      expect(screen.getByText(/این بررسی داده‌ای را بازیابی نمی‌کند/)).toBeVisible();
      expect(
        screen.getByText(backupFirst ? /فهرست پشتیبان در این صفحه/ : /فهرست بازیابی در این صفحه/),
      ).toBeVisible();
      expect(screen.queryByText(/دو فهرست معتبر|سرویس موردنیاز را پوشش/)).toBeNull();
      expect(screen.queryByLabelText(reportPicker)).toBeNull();
      expect(await axe(container)).toHaveNoViolations();

      replace(picker, file(counterpart.replace(recovery.profileDigest, hash('another profile'))));
      await screen.findByText(/با پیکربندی فعلی این استان هم‌خوانی ندارد/);
      expect(screen.queryByText(/سرویس موردنیاز را پوشش/)).toBeNull();
      expect(screen.queryByLabelText(reportPicker)).toBeNull();
      replace(backupFirst ? replaceRestore : replaceBackup, file(counterpart));
      await screen.findByText(/سرویس موردنیاز را پوشش/);
      expect(read).toHaveBeenCalledTimes(1);
      importReport();
      expect(await screen.findByText(matched)).toBeVisible();
      expect(container.innerHTML).not.toMatch(
        /never-render|rasta_|profileDigest|dumpManifestSha256/,
      );
    },
  );

  it('uses the latest single manifest from the combined picker and requires fresh evidence for the pair', async () => {
    const { manifest, databases, recovery, importReport } = drillFiles();
    const { select } = open(active);
    select(file(manifest));
    await screen.findByLabelText(chooseRestore);
    expect(screen.queryByText(/سرویس موردنیاز را پوشش/)).toBeNull();
    const changed = manifest + '\n';
    select(file(changed));
    await screen.findByLabelText(reportPicker);
    importReport({ recovery: { ...recovery, dumpManifestSha256: hash(changed) } });
    await screen.findByText(matched);

    select(file(JSON.stringify({ profileDigest: recovery.profileDigest, targets: databases })));
    expect(screen.queryByText(matched)).toBeNull();
    await screen.findByText(/سرویس موردنیاز را پوشش/);
    importReport();
    await screen.findByText(/شواهد با فهرست، نمایه یا مشخصات ساخت‌ها/);
    importReport({ recovery: { ...recovery, dumpManifestSha256: hash(changed) } });
    expect(await screen.findByText(matched)).toBeVisible();
  });

  it('discards superseded independent reads and revokes comparison while replacing an inventory', async () => {
    const { manifest, databases, recovery, importReport } = drillFiles();
    const inventory = JSON.stringify({ profileDigest: recovery.profileDigest, targets: databases });
    const { select } = open(active);
    const old = delayedFile(manifest);
    replace(singlePicker, old.input);
    select(file(inventory));
    await screen.findByLabelText(chooseBackup);
    await old.finish();
    expect(screen.queryByLabelText(reportPicker)).toBeNull();
    expect(screen.queryByText(/سرویس موردنیاز را پوشش/)).toBeNull();

    select(file(manifest));
    await screen.findByText(/سرویس موردنیاز را پوشش/);
    importReport();
    await screen.findByText(matched);
    const obsolete = delayedFile(inventory);
    replace(replaceRestore, obsolete.input);
    expect(screen.queryByText(matched)).toBeNull();
    expect(screen.queryByLabelText(reportPicker)).toBeNull();
    replace(
      replaceRestore,
      file(JSON.stringify({ profileDigest: recovery.profileDigest, targets: [] })),
    );
    await screen.findByText(/پوشش فهرست‌ها ناقص است/);
    await obsolete.finish();
    expect(screen.queryByText(/سرویس موردنیاز را پوشش/)).toBeNull();
    expect(screen.queryByLabelText(reportPicker)).toBeNull();
    replace(replaceRestore, file(inventory));
    await screen.findByLabelText(reportPicker);
    expect(screen.queryByText(matched)).toBeNull();
  });

  it('compares the independent pin locally and never accepts the rejected build or a revision', async () => {
    const { importReport, recovery, container } = await openDrill();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    importReport();
    const status = screen.getByText(/در حال بررسی گزارش تمرین/).closest('[role="status"]');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    const input = await screen.findByRole('textbox', { name: expectedPin });
    expect(input).toHaveAttribute('dir', 'ltr');
    expect(input).toHaveAccessibleDescription(
      /اثر انگشت ۶۴ کاراکتری ساخت قبلی را از گزارش معتبر همان ساخت وارد کنید/,
    );
    expect(input).toHaveValue('');
    expect(status).toHaveTextContent(/شناسهٔ ساخت قبلی هنوز بررسی نشده است/);
    expect(screen.queryByText(pinMatched)).toBeNull();

    fireEvent.change(input, { target: { value: recovery.pin } });
    expect(status).toHaveTextContent(pinMatched);
    expect(screen.getByText(pinMatched)).toHaveTextContent(
      /تمرین آفلاین.*بازیابی در محیط عملیاتی را تأیید نمی‌کند/,
    );
    expect(container.innerHTML).not.toContain(recovery.pin);

    fireEvent.change(input, { target: { value: recovery.rejected.pin } });
    expect(screen.getByRole('alert')).toHaveTextContent(pinMismatch);
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(screen.queryByText(matched)).toBeNull();
    expect(container.innerHTML).not.toContain(recovery.rejected.pin);
    expect(await axe(container)).toHaveNoViolations();

    for (const value of [recovery.revision, recovery.pin.toUpperCase(), recovery.pin + '0']) {
      fireEvent.change(input, { target: { value } });
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByRole('alert')).toHaveTextContent(/دقیقاً ۶۴ نویسه/);
      expect(screen.queryByText(pinMatched)).toBeNull();
    }
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.getByText(/شناسهٔ ساخت قبلی هنوز بررسی نشده است/)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('flags reversed build files without accepting them and clears the hint on replacement', async () => {
    const { importReport, recovery, container } = await openDrill();
    importReport();
    const previous = await screen.findByLabelText(expectedPin);
    const candidate = screen.getByLabelText(expectedCandidatePin);
    replace(previousFile, digestFile(recovery.rejected.pin));
    expect(await screen.findByText(pinMismatch)).toBeVisible();
    expect(screen.queryByText(reversedDigests)).toBeNull();
    replace(candidateFile, digestFile(recovery.pin));
    const hint = await screen.findByText(reversedDigests);
    expect(hint).toHaveTextContent(/دوباره انتخاب کنید یا شناسهٔ درست را دستی وارد کنید/);
    expect(hint.closest('[role="status"]')).toHaveAttribute('aria-atomic', 'true');
    expect(screen.getAllByRole('alert')).toHaveLength(2);
    for (const input of [previous, candidate]) {
      expect(input).toHaveValue('');
      expect(input).toHaveAttribute('aria-invalid', 'true');
    }
    expect(screen.queryByText(matched)).toBeNull();
    expect(screen.queryByText(/با شناسهٔ مورد انتظار هم‌خوان است/)).toBeNull();
    expect(container.innerHTML).not.toContain(recovery.pin);
    expect(container.innerHTML).not.toContain(recovery.rejected.pin);
    expect(container.innerHTML).not.toContain('never-render');
    expect(await axe(container)).toHaveNoViolations();

    replace(previousFile, digestFile(recovery.pin));
    expect(screen.queryByText(reversedDigests)).toBeNull();
    expect(await screen.findByText(pinMatched)).toBeVisible();
    expect(candidate).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText(matched)).toBeNull();
    replace(candidateFile, digestFile(recovery.rejected.pin));
    expect(
      await screen.findByText(/شناسهٔ ساخت ردشده با شناسهٔ مورد انتظار هم‌خوان است/),
    ).toHaveTextContent(/بازیابی در محیط عملیاتی را تأیید نمی‌کند/);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(reversedDigests)).toBeNull();
  });

  const reassign = { name: /تأیید جابه‌جایی دو فایل چکیده و بررسی دوباره/ };

  async function reversedFiles() {
    const drill = await openDrill();
    drill.importReport();
    await screen.findByLabelText(expectedPin);
    const previous = digestFile(drill.recovery.pin);
    const candidate = digestFile(drill.recovery.rejected.pin);
    const reads = [previous, candidate].map((input) => jest.spyOn(input, 'slice'));
    replace(previousFile, candidate);
    replace(candidateFile, previous);
    const confirm = await screen.findByRole('button', reassign);
    return { ...drill, reads, confirm };
  }

  it('only reassigns on confirmation and rereads both files without granting review', async () => {
    const { reads, confirm, container, recovery } = await reversedFiles();
    for (const read of reads) expect(read).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(pinMatched)).toBeNull();
    fireEvent.click(confirm);
    expect(screen.queryByRole('button', reassign)).toBeNull();
    expect(screen.getAllByText(/در حال بررسی فایل چکیده/)).toHaveLength(2);
    for (const read of reads) expect(read).toHaveBeenCalledTimes(2);
    expect(await screen.findByText(matched)).toBeVisible();
    expect(screen.getByText(pinMatched)).toHaveTextContent(
      /شناسهٔ ساخت ردشده با شناسهٔ مورد انتظار هم‌خوان است/,
    );
    expect(screen.getByText(/اثر انگشت نمایهٔ مقصد را تطبیق دهید/)).toBeVisible();
    expect(screen.getByText(/یکپارچگی مجموعهٔ کامل فایل‌های پشتیبان را بررسی کنید/)).toBeVisible();
    expect(container.innerHTML).not.toContain('never-render');
    expect(container.innerHTML).not.toContain(recovery.pin);
    expect(container.innerHTML).not.toContain(recovery.rejected.pin);
  });

  it('rejects invalid bytes on reassignment even after a valid opposite match', async () => {
    const { reads, confirm } = await reversedFiles();
    reads[0].mockReturnValueOnce(digestFile('X'.repeat(64)));
    fireEvent.click(confirm);
    expect(await screen.findByText(/فایل چکیدهٔ ساخت قبلی معتبر نیست/)).toBeVisible();
    await screen.findByText(/شناسهٔ ساخت ردشده با شناسهٔ مورد انتظار هم‌خوان است/);
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(screen.queryByText(matched)).toBeNull();
    expect(screen.queryByRole('button', reassign)).toBeNull();
    expect(screen.getByText(/شناسهٔ ساخت قبلی را تطبیق دهید/)).toBeVisible();
  });

  it.each(['report', 'manifest'])(
    'discards a reassignment when the %s is replaced',
    async (change) => {
      const { confirm, importReport, manifest, select, recovery } = await reversedFiles();
      fireEvent.click(confirm);
      if (change === 'manifest') {
        const changed = manifest + '\n';
        select(file(changed));
        await screen.findByLabelText(reportPicker);
        importReport({ recovery: { ...recovery, dumpManifestSha256: hash(changed) } });
      } else {
        importReport();
      }
      expect(await screen.findByLabelText(expectedPin)).toHaveValue('');
      expect(screen.getByText(/شناسهٔ ساخت قبلی هنوز بررسی نشده است/)).toBeVisible();
      expect(screen.getByText(/شناسهٔ ساخت ردشده هنوز بررسی نشده است/)).toBeVisible();
      expect(screen.queryByText(pinMatched)).toBeNull();
      expect(screen.queryByRole('button', reassign)).toBeNull();
    },
  );

  it('does not infer reversal from equal inputs, one opposite match or unrelated mismatches', async () => {
    const { importReport, recovery } = await openDrill();
    importReport();
    const previous = await screen.findByLabelText(expectedPin);
    const candidate = screen.getByLabelText(expectedCandidatePin);
    for (const [left, right] of [
      [recovery.pin, recovery.pin],
      [recovery.rejected.pin, recovery.rejected.pin],
      [recovery.rejected.pin, hash('unrelated')],
      [hash('another'), recovery.pin],
      [hash('another'), hash('unrelated')],
    ]) {
      fireEvent.change(previous, { target: { value: left } });
      fireEvent.change(candidate, { target: { value: right } });
      expect(screen.queryByText(reversedDigests)).toBeNull();
      expect(screen.queryByText(matched)).toBeNull();
      expect(screen.getAllByRole('alert')).toHaveLength(left === right ? 1 : 2);
    }
  });

  it('rejects equal build pins in the report before offering a comparison', async () => {
    const { importReport, recovery } = await openDrill();
    importReport({
      recovery: { ...recovery, rejected: { ...recovery.rejected, pin: recovery.pin } },
    });
    expect(await screen.findByText(/شواهد با فهرست، نمایه یا مشخصات ساخت‌ها/)).toBeVisible();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(screen.queryByText(reversedDigests)).toBeNull();
  });

  it('keeps reversed manual values in place and forgets both comparisons on report reset', async () => {
    const { importReport, recovery } = await openDrill();
    importReport();
    const candidate = await screen.findByLabelText(expectedCandidatePin);
    const previous = screen.getByLabelText(expectedPin);
    fireEvent.change(candidate, { target: { value: recovery.pin } });
    fireEvent.change(previous, { target: { value: recovery.rejected.pin } });
    expect(screen.getByText(reversedDigests)).toBeVisible();
    expect(screen.queryByRole('button', reassign)).toBeNull();
    expect(candidate).toHaveValue(recovery.pin);
    expect(previous).toHaveValue(recovery.rejected.pin);
    fireEvent.change(previous, { target: { value: '' } });
    expect(screen.queryByText(reversedDigests)).toBeNull();
    fireEvent.change(previous, { target: { value: recovery.rejected.pin } });
    expect(screen.getByText(reversedDigests)).toBeVisible();
    importReport();
    expect(screen.queryByText(reversedDigests)).toBeNull();
    expect(await screen.findByLabelText(expectedPin)).toHaveValue('');
    expect(screen.getByLabelText(expectedCandidatePin)).toHaveValue('');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(screen.getByLabelText(expectedCandidatePin), {
      target: { value: recovery.pin },
    });
    expect(screen.queryByText(reversedDigests)).toBeNull();
    replace(previousFile, digestFile(recovery.rejected.pin));
    expect(await screen.findByText(reversedDigests)).toBeVisible();
    expect(screen.queryByRole('button', reassign)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'پاک کردن نتیجه' }));
    expect(screen.queryByText(reversedDigests)).toBeNull();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(screen.queryByLabelText(expectedCandidatePin)).toBeNull();
  });

  it('immediately revokes evidence and checks a new report and build pin against the repaired pair', async () => {
    const { manifest, importReport, databases, recovery } = drillFiles();
    const { select } = open(active);
    const inventory = JSON.stringify({ profileDigest: recovery.profileDigest, targets: databases });
    select(file(inventory), file(manifest));
    await screen.findByLabelText(reportPicker);
    importReport();
    fireEvent.change(await screen.findByLabelText(expectedPin), {
      target: { value: recovery.pin },
    });
    expect(screen.getByText(pinMatched)).toBeVisible();
    fireEvent.change(screen.getByLabelText(expectedProfile), {
      target: { value: recovery.rejected.profileDigest },
    });
    expect(screen.getByText(profileMatched)).toBeVisible();

    const changed = manifest + '\n';
    const next = delayedFile(changed);
    replace(replaceBackup, next.input);
    expect(screen.getByText(/در حال بررسی فهرست‌ها/)).toBeVisible();
    expect(screen.queryByText(matched)).toBeNull();
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(screen.queryByText(profileMatched)).toBeNull();
    expect(screen.queryByLabelText(expectedProfile)).toBeNull();
    expect(screen.queryByLabelText(reportPicker)).toBeNull();
    await next.finish();
    await screen.findByLabelText(reportPicker);
    importReport();
    await screen.findByText(/شواهد با فهرست، نمایه یا مشخصات ساخت‌ها/);
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(screen.queryByLabelText(expectedProfile)).toBeNull();

    const rebuilt = { ...recovery, dumpManifestSha256: hash(changed), pin: hash('new build') };
    importReport({ recovery: rebuilt });
    const field = await screen.findByLabelText(expectedPin);
    expect(field).toHaveValue('');
    fireEvent.change(field, { target: { value: recovery.pin } });
    expect(screen.getByRole('alert')).toHaveTextContent(pinMismatch);
    fireEvent.change(field, { target: { value: rebuilt.pin } });
    expect(screen.getByText(pinMatched)).toBeVisible();
    const target = screen.getByLabelText(expectedProfile);
    expect(target).toHaveValue('');
    fireEvent.change(target, { target: { value: rebuilt.rejected.profileDigest } });
    expect(screen.getByText(profileMatched)).toBeVisible();

    replace(replaceRestore, file(inventory.replace(databases[0], 'another-service')));
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(screen.queryByText(profileMatched)).toBeNull();
    expect(screen.queryByLabelText(expectedProfile)).toBeNull();
    await screen.findByText(/دو فهرست معتبر/);
    expect(screen.queryByLabelText(reportPicker)).toBeNull();
    replace(replaceRestore, file(inventory));
    await screen.findByLabelText(reportPicker);
    expect(screen.queryByText(matched)).toBeNull();
    importReport({ recovery: rebuilt });
    expect(await screen.findByLabelText(expectedPin)).toHaveValue('');
    expect(screen.getByLabelText(expectedProfile)).toHaveValue('');
    expect(screen.queryByText(profileMatched)).toBeNull();
  });

  it('cannot restore a late report or bind a byte-mismatched backup after replacing the restore list', async () => {
    const { manifest, reportText, databases, recovery } = drillFiles();
    const { select } = open(active);
    const inventory = JSON.stringify({ profileDigest: recovery.profileDigest, targets: databases });
    select(file(inventory), file(manifest));
    const delayed = delayedFile(reportText());
    fireEvent.change(await screen.findByLabelText(reportPicker), {
      target: { files: [delayed.input] },
    });
    replace(replaceRestore, file(inventory));
    await screen.findByLabelText(reportPicker);
    await delayed.finish();
    expect(screen.queryByText(matched)).toBeNull();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();

    select(file('null'), { ...file(manifest), size: manifest.length + 3 });
    await screen.findByText(/دو فهرست معتبر/);
    replace(replaceRestore, file(inventory));
    await screen.findByText(/محاسبهٔ اثر انگشت فهرست ممکن نشد/);
    expect(screen.queryByLabelText(reportPicker)).toBeNull();
    expect(screen.queryByLabelText(dumpService)).toBeNull();
  });

  it('resets the comparison on either file change and rejects another build of the same revision', async () => {
    const { importReport, recovery, select, manifest } = await openDrill();
    importReport();
    fireEvent.change(await screen.findByLabelText(expectedPin), {
      target: { value: recovery.pin },
    });
    expect(screen.getByText(pinMatched)).toBeVisible();

    const rebuilt = { ...recovery, pin: hash('rebuilt at same revision') };
    importReport({ recovery: rebuilt });
    expect(screen.queryByText(pinMatched)).toBeNull();
    const next = await screen.findByLabelText(expectedPin);
    expect(next).toHaveValue('');
    expect(screen.queryByText(pinMatched)).toBeNull();
    fireEvent.change(next, { target: { value: recovery.pin } });
    expect(screen.getByRole('alert')).toHaveTextContent(pinMismatch);
    expect(screen.queryByText(matched)).toBeNull();
    fireEvent.change(next, { target: { value: rebuilt.pin } });
    expect(screen.getByText(pinMatched)).toBeVisible();

    select(file(manifest));
    expect(screen.queryByText(pinMatched)).toBeNull();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    await screen.findByLabelText('انتخاب گزارش تمرین');
    importReport({ recovery: rebuilt });
    expect(await screen.findByLabelText(expectedPin)).toHaveValue('');
    expect(screen.queryByText(pinMatched)).toBeNull();
  });

  it.each([
    { modules: ['parts'], owners: ['تدارکات'] },
    { modules: ['procurement'], owners: ['بازارگاه', 'مالی'] },
    { modules: ['procurement', 'rfq'], owners: ['بازارگاه'] },
    { modules: ['inventory'], owners: ['بازارگاه', 'تدارکات', 'مالی'] },
  ])(
    'shows only absent transaction owners before file selection for $modules',
    ({ modules, owners }) => {
      const { input, container } = open(
        parseProvinceProfile({ provinceId: profile.provinceId, modules }),
      );
      const warning = screen.getByRole('alert');
      expect(within(warning).getByText(owners.join('، '))).toBeVisible();
      for (const owner of owners) {
        expect(input).toHaveAccessibleDescription(expect.stringContaining(owner));
      }
      expect(warning).toHaveTextContent(/پیش‌نویس/);
      expect(warning).toHaveTextContent(/بررسی تغییر ماژول‌ها/);
      expect(warning).toHaveTextContent(
        /سفارش مستقیم قطعات، تجمیع تقاضاها و استعلام محرمانهٔ قیمت/,
      );
      const heading = screen.getByRole('heading', { name: 'پیکربندی استان' });
      expect(within(warning).getByRole('link', configure)).toHaveAttribute(
        'href',
        '#' + heading.id,
      );
      expect(screen.queryByLabelText('انتخاب گزارش تمرین')).toBeNull();
      expect(container.innerHTML).not.toMatch(/rasta_|private-example|profileDigest/);
    },
  );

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
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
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
      expect(screen.queryByLabelText(expectedPin)).toBeNull();
      expect(container.innerHTML).not.toMatch(/forged-|rasta_|never-render/);
      expect(screen.queryByRole('list', missing)).toBeNull();
      expect(screen.queryByText(matched)).toBeNull();
    }
  });

  it('withholds a match when the active profile itself lacks a required transaction owner', async () => {
    const { importReport, container } = await openDrill(profile);
    expect(screen.getByLabelText('انتخاب گزارش تمرین')).toHaveAccessibleDescription(/تدارکات/);
    importReport();
    expect(await screen.findByText(/پوشش سرویس‌ها در گزارش ناقص است/)).toBeVisible();
    expect(screen.queryByLabelText(expectedPin)).toBeNull();
    expect(screen.queryByRole('list', missing)).toBeNull();
    expect(screen.queryByText(matched)).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('تدارکات');
    expect(screen.getByRole('link', configure)).toBeVisible();
    expect(screen.getByText(/انتخاب گزارش دیگری کافی نیست/)).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent(/فهرست پشتیبان و گزارش نهایی تمرین تازه/);
    expect(await axe(container)).toHaveNoViolations();

    importReport({ databases: [] });
    const gaps = await screen.findByRole('list', missing);
    expect(gaps).toHaveTextContent('بازارگاه');
    expect(gaps).not.toHaveTextContent('تدارکات');
    expect(screen.getByRole('alert')).toHaveTextContent('تدارکات');
    expect(screen.queryByText(matched)).toBeNull();
  });

  it.each([
    { previous: profile, priorResult: /پوشش سرویس‌ها در گزارش ناقص است/ },
    {
      previous: parseProvinceProfile({
        provinceId: profile.provinceId,
        modules: ['parts', 'procurement'],
      }),
      priorResult: matched,
    },
  ])(
    'requires a fresh manifest and report after revising $previous.modules',
    async ({ previous, priorResult }) => {
      const { rerender, select } = open(previous);
      const old = drillFiles(previous);
      select(file(old.manifest));
      await screen.findByLabelText('انتخاب گزارش تمرین');
      old.importReport();
      await screen.findByText(priorResult);

      jest.mocked(provinceProfile).mockReturnValue(active);
      rerender(<ProvinceConfiguration />);
      fireEvent.click(screen.getByText('بررسی پوشش پشتیبان'));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByRole('link', configure)).toBeNull();
      expect(screen.queryByLabelText('انتخاب گزارش تمرین')).toBeNull();
      expect(screen.queryByText(matched)).toBeNull();
      expect(screen.queryByText(/پوشش سرویس‌ها در گزارش ناقص است/)).toBeNull();

      const input = screen.getByLabelText('انتخاب دو فهرست');
      fireEvent.change(input, { target: { files: [file(old.manifest)] } });
      expect(await screen.findByText(/با پیکربندی فعلی این استان هم‌خوانی ندارد/)).toBeVisible();
      expect(screen.queryByLabelText('انتخاب گزارش تمرین')).toBeNull();
      const fresh = drillFiles();
      fireEvent.change(input, { target: { files: [file(fresh.manifest)] } });
      await screen.findByLabelText('انتخاب گزارش تمرین');
      old.importReport();
      expect(await screen.findByText(/شواهد با فهرست، نمایه یا مشخصات ساخت‌ها/)).toBeVisible();
      expect(screen.queryByText(matched)).toBeNull();
      fresh.importReport({ databases: [] });
      expect(await screen.findByRole('list', missing)).toBeVisible();
      expect(screen.queryByText(matched)).toBeNull();
      fresh.importReport();
      expect(await screen.findByText(matched)).toBeVisible();
      expect(screen.queryByRole('list', missing)).toBeNull();
    },
  );
});
