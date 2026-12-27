import { createHash } from 'node:crypto';
import { parseProvinceProfile, type ProvinceModule } from '@rasta/config';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import { provinceProfile } from '@/server/province';
import { ProvinceConfiguration } from './ProvinceConfiguration';
import { ProvincePlanner } from './ProvincePlanner';

jest.mock('@/server/province', () => ({ provinceProfile: jest.fn() }));
const provinceId = 'test-only-organization-setting';
function boot(modules: ProvinceModule[]) {
  jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile({ provinceId, modules }));
  const view = render(<ProvinceConfiguration />);
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  return view;
}
function toggle(name: string) {
  fireEvent.click(screen.getByRole('checkbox', { name }));
}
const getPlan = () => screen.queryByRole('link', { name: 'دریافت فایل طرح' });
const download = () => decodeURIComponent(getPlan()?.getAttribute('href')?.split(',')[1] ?? '');
const file = (text: string) => ({
  name: 'private-file-name.json',
  size: new TextEncoder().encode(text).length,
  text: async () => text,
});
const picker = () => screen.getByLabelText('انتخاب فایل طرح');
const preview = () => screen.queryByRole('button', { name: 'پیش‌نمایش طرح فایل' });
const reset = () => fireEvent.click(screen.getByRole('button', { name: 'بازنشانی انتخاب‌ها' }));
function pick(...files: ReturnType<typeof file>[]): void {
  fireEvent.change(picker(), { target: { files } });
}

it('completes dependencies explicitly, previews actual service deltas and exports only the selection', async () => {
  const { container } = boot(['insurance']);
  expect(getPlan()).toBeNull();
  toggle('حمل مرجوعی قطعات');
  toggle('استعلام محرمانهٔ قیمت');
  expect(screen.getByRole('status')).toHaveTextContent('پیش‌نیاز');
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'افزودن پیش‌نیازها' }));
  expect(screen.getByRole('status')).toHaveTextContent('۶ ماژول و ۱۱ سرویس');
  const preview = within(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' }));
  expect(preview.getByText('سرویس‌های موردنیاز جدید').parentElement).toHaveTextContent(
    'تأمین‌کنندگان',
  );
  const href = getPlan()?.getAttribute('href') ?? '';
  expect(href).toMatch(/^data:application\/json;charset=utf-8,/);
  const file = decodeURIComponent(href.split(',')[1] ?? '');
  expect(JSON.parse(file)).toEqual({
    format: 'province-change-v1',
    source: createHash('sha256')
      .update(JSON.stringify([provinceId, ['insurance']]))
      .digest('hex'),
    modules: ['insurance', 'inventory', 'parts', 'procurement', 'return-shipments', 'rfq'],
  });
  expect(file).not.toContain(provinceId);
  for (const value of [provinceId, 'DATABASE_URL', 'RASTA_', 'http://gateway', 'https://gateway']) {
    expect(container.innerHTML).not.toContain(value);
  }
  expect(await axe(container)).toHaveNoViolations();
});
it('keeps the original selection, prevents an empty plan and makes removal impact explicit', () => {
  boot(['parts', 'inventory']);
  toggle('سفارش مستقیم قطعات');
  const scope = screen.getByText('سرویس‌هایی که دیگر لازم نیستند').parentElement;
  expect(scope).toHaveTextContent('بازارگاه');
  expect(scope).not.toHaveTextContent('انبار');
  toggle('مدیریت موجودی انبار');
  expect(screen.getByRole('status')).toHaveTextContent('دست‌کم یک ماژول');
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'بازنشانی انتخاب‌ها' }));
  expect(screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' })).toBeChecked();
  expect(getPlan()).toBeNull();
  toggle('پاداش‌ها');
  expect(getPlan()).toBeInTheDocument();
  expect(screen.queryByText('سرویس‌های موردنیاز جدید')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
  expect(screen.getByText('پاداش‌ها').closest('li')).toHaveTextContent('غیرفعال');
  expect(getPlan()).toBeNull();
});
it('invalidates export after a prerequisite is removed and resets drafts across deployments', () => {
  const { rerender } = boot(['procurement', 'rfq']);
  toggle('بیمه');
  expect(getPlan()).toBeInTheDocument();
  toggle('تجمیع تقاضاها');
  expect(getPlan()).toBeNull();
  jest
    .mocked(provinceProfile)
    .mockReturnValue(
      parseProvinceProfile({ provinceId: 'another', modules: ['procurement', 'rfq'] }),
    );
  rerender(<ProvinceConfiguration />);
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  expect(screen.getByRole('checkbox', { name: 'بیمه' })).not.toBeChecked();
  expect(getPlan()).toBeNull();
});

it('reviews the actual download locally before replacing a draft, then resets to the live modules', async () => {
  const { container } = boot(['inventory']);
  toggle('مدیریت موجودی انبار');
  toggle('سفارش مستقیم قطعات');
  toggle('تجمیع تقاضاها');
  toggle('استعلام محرمانهٔ قیمت');
  const exported = download();
  reset();
  toggle('بیمه');
  const draft = download();
  const previousFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const fetch = jest.fn();
  Object.defineProperty(globalThis, 'fetch', { value: fetch, configurable: true });
  const send = jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => undefined);
  const store = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => undefined);
  try {
    pick(file(exported));
    const review = within(screen.getByRole('region', { name: 'بررسی فایل طرح' }));
    const apply = await review.findByRole('button', { name: 'پیش‌نمایش طرح فایل' });
    expect(review.getByText('فعال‌سازی').parentElement).toHaveTextContent(
      'سفارش مستقیم قطعات، تجمیع تقاضاها، استعلام محرمانهٔ قیمت',
    );
    expect(review.getByText('غیرفعال‌سازی').parentElement).toHaveTextContent('مدیریت موجودی انبار');
    const services = review.getByText('سرویس‌های موردنیاز جدید').parentElement;
    for (const label of ['بازارگاه', 'تأمین‌کنندگان', 'تدارکات', 'مالی']) {
      expect(services).toHaveTextContent(label);
    }
    expect(review.getByText('سرویس‌هایی که دیگر لازم نیستند').parentElement).toHaveTextContent(
      'انبار',
    );
    expect(review.queryByRole('link')).toBeNull();
    expect(download()).toBe(draft);
    expect(screen.getByRole('checkbox', { name: 'بیمه' })).toBeChecked();
    expect(container.innerHTML).not.toContain('private-file-name');
    expect(await axe(container)).toHaveNoViolations();

    fireEvent.click(apply);
    expect(preview()).toBeNull();
    expect(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' })).toHaveFocus();
    expect(download()).toBe(exported);
    expect(screen.getByRole('checkbox', { name: 'استعلام محرمانهٔ قیمت' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'بیمه' })).not.toBeChecked();
    reset();
    expect(getPlan()).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'مدیریت موجودی انبار' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
    expect(screen.getByText('استعلام محرمانهٔ قیمت').closest('li')).toHaveTextContent('غیرفعال');
    expect(fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  } finally {
    if (previousFetch) Object.defineProperty(globalThis, 'fetch', previousFetch);
    else Reflect.deleteProperty(globalThis, 'fetch');
    send.mockRestore();
    store.mockRestore();
  }
});

it.each([
  { provinceId: 'another-province', modules: ['insurance'] },
  { provinceId, modules: ['inventory'] },
])(
  'rejects a plan after a change to the source profile ($provinceId, $modules)',
  async (profile) => {
    const { rerender } = boot(['insurance']);
    toggle('سفارش مستقیم قطعات');
    const exported = download();
    jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(profile));
    rerender(<ProvinceConfiguration />);
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    pick(file(exported));
    expect(await screen.findByRole('alert')).toHaveTextContent('نمایهٔ فعلی این استان');
    expect(preview()).toBeNull();
    expect(getPlan()).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' })).not.toBeChecked();
  },
);

const plan = {
  format: 'province-change-v1',
  source: createHash('sha256')
    .update(JSON.stringify([provinceId, ['insurance']]))
    .digest('hex'),
  modules: ['parts'],
};
const raw = JSON.stringify(plan);

it.each([
  ['malformed JSON', '{"private-value"'],
  ['non-object', 'null'],
  ['extra field', JSON.stringify({ ...plan, token: 'private-value' })],
  ['duplicate field', raw.replace('"modules":', '"modules":["private-value"],"modules":')],
  ['escaped ID', raw.replace('parts', 'p\\u0061rts')],
  ['invalid version', JSON.stringify({ ...plan, format: 'province-change-v2' })],
  ['invalid source', JSON.stringify({ ...plan, source: 'private-value' })],
  ['missing source', JSON.stringify({ format: plan.format, modules: plan.modules })],
  ['wrong type', JSON.stringify({ ...plan, modules: 'parts' })],
  ['unknown ID', JSON.stringify({ ...plan, modules: ['private-value'] })],
  ['duplicate ID', JSON.stringify({ ...plan, modules: ['parts', 'parts'] })],
  ['unsorted IDs', JSON.stringify({ ...plan, modules: ['parts', 'inventory'] })],
  ['empty selection', JSON.stringify({ ...plan, modules: [] })],
])('rejects %s without echoing file data or replacing the draft', async (_, text) => {
  const { container } = boot(['insurance']);
  toggle('پاداش‌ها');
  const draft = download();
  pick(file(text));
  expect(await screen.findByRole('alert')).toHaveTextContent('فایل طرح معتبر نیست');
  expect(container.innerHTML).not.toContain('private');
  expect(preview()).toBeNull();
  expect(download()).toBe(draft);
});

it.each([
  { modules: ['rfq'] },
  { modules: ['inventory', 'return-shipments'] },
  { modules: ['parts', 'return-shipments'] },
])(
  'rejects missing prerequisites for $modules without silently adding them',
  async ({ modules }) => {
    boot(['insurance']);
    pick(file(JSON.stringify({ ...plan, modules })));
    expect(await screen.findByRole('alert')).toHaveTextContent('پیش‌نیازهای ماژول');
    expect(preview()).toBeNull();
    expect(getPlan()).toBeNull();
  },
);

it('rejects unchanged plans and clears an earlier review even when the new file cannot be read', async () => {
  const { container } = boot(['insurance']);
  pick(file(JSON.stringify({ ...plan, modules: ['insurance'] })));
  expect(await screen.findByRole('alert')).toHaveTextContent('با وضعیت فعلی یکسان');
  pick(file(raw));
  expect(await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' })).toBeEnabled();
  pick({ ...file(raw), text: jest.fn().mockRejectedValue(new Error('private-error')) });
  expect(await screen.findByRole('alert')).toHaveTextContent('خواندن فایل ممکن نشد');
  expect(container.innerHTML).not.toContain('private');
  expect(preview()).toBeNull();
  reset();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(getPlan()).toBeNull();
});

it('fails closed if a required module is missing from the available options', async () => {
  render(
    <ProvincePlanner
      source={plan.source}
      options={[
        { id: 'insurance', label: 'بیمه', selected: true, requires: [], services: [] },
        {
          id: 'rfq',
          label: 'استعلام محرمانهٔ قیمت',
          selected: false,
          requires: ['procurement'],
          services: [],
        },
      ]}
    >
      وضعیت فعلی
    </ProvincePlanner>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  pick(file(JSON.stringify({ ...plan, modules: ['rfq'] })));
  expect(await screen.findByRole('alert')).toHaveTextContent('پیش‌نیازهای ماژول');
  expect(preview()).toBeNull();
  toggle('استعلام محرمانهٔ قیمت');
  expect(screen.getByRole('status')).toHaveTextContent('در فهرست ماژول‌ها موجود نیست');
  expect(getPlan()).toBeNull();
});

it('shows shared services unchanged for an RFQ and drops the open review on a province change', async () => {
  const modules: ProvinceModule[] = ['parts', 'procurement'];
  const { rerender } = boot(modules);
  toggle('استعلام محرمانهٔ قیمت');
  const exported = download();
  reset();
  pick(file(exported));
  const review = within(screen.getByRole('region', { name: 'بررسی فایل طرح' }));
  expect(await review.findByText('سرویس‌های موردنیاز تغییری نمی‌کنند.')).toBeInTheDocument();
  expect(review.getByText('فعال‌سازی').parentElement).toHaveTextContent('استعلام محرمانهٔ قیمت');
  expect(getPlan()).toBeNull();
  jest
    .mocked(provinceProfile)
    .mockReturnValue(parseProvinceProfile({ provinceId: 'another', modules }));
  rerender(<ProvinceConfiguration />);
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  expect(preview()).toBeNull();
  expect(getPlan()).toBeNull();
});

it('bounds a single file in bytes before reading and lets the operator discard a review', async () => {
  boot(['insurance']);
  const limit = 4096;
  const atLimit = file(raw.padEnd(limit));
  const read = jest.fn().mockResolvedValue(raw);
  const multibyte = file(raw.padEnd(limit - 1) + 'آ');
  const oversized = { ...multibyte, text: read };
  for (const files of [
    [oversized],
    [{ ...oversized, size: 0 }],
    [{ ...atLimit, text: read }, oversized],
  ]) {
    pick(...files);
    expect(await screen.findByRole('alert')).toHaveTextContent('۴۰۹۶ بایت');
  }
  expect(read).not.toHaveBeenCalled();
  pick({ ...multibyte, size: limit });
  expect(await screen.findByRole('alert')).toHaveTextContent('۴۰۹۶ بایت');
  pick(atLimit);
  expect(await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' })).toBeEnabled();
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'کنار گذاشتن فایل' }));
  expect(picker()).toHaveFocus();
  expect(preview()).toBeNull();
  pick(atLimit);
  expect(await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' })).toBeEnabled();
  reset();
  expect(preview()).toBeNull();
  expect(getPlan()).toBeNull();
});

it.each(['reset', 'close', 'replace'])('ignores a late file read after %s', async (action) => {
  boot(['insurance']);
  let resolve!: (value: string) => void;
  const pending = new Promise<string>((done) => {
    resolve = done;
  });
  pick({ ...file(raw), text: () => pending });
  expect(screen.getByText('در حال بررسی فایل طرح…')).toBeInTheDocument();
  if (action === 'reset') reset();
  if (action === 'close') {
    fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  }
  if (action === 'replace') {
    pick(file('null'));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  }
  await act(async () => resolve(raw));
  if (action === 'replace') expect(screen.getByRole('alert')).toHaveTextContent('معتبر نیست');
  else expect(screen.queryByRole('alert')).toBeNull();
  expect(preview()).toBeNull();
  expect(getPlan()).toBeNull();
});
