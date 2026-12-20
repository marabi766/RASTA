import { createHash } from 'node:crypto';
import { parseProvinceProfile, type ProvinceModule } from '@rasta/config';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import { provinceProfile } from '@/server/province';
import { ProvinceConfiguration } from './ProvinceConfiguration';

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
