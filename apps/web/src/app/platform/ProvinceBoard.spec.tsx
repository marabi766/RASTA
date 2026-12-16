import { fireEvent, render, screen } from '@testing-library/react';

import { ProvinceBoard } from './ProvinceBoard';

const offices = Array.from({ length: 10 }, (_, index) => ({
  id: 'ORG-TEST-' + index,
  name: 'دهیاری ' + index,
  county: index === 9 ? 'دیگر' : 'نمونه',
  district: 'مرکزی',
  grade: index === 9 ? null : 3,
  pending: index === 9 ? 1 : 0,
}));
const data = { offices, total: 12, pending: 1 };

function click(name: string | RegExp): void {
  fireEvent.click(screen.getByRole('button', { name }));
}

it('filters by county, grade and Persian text and resets pagination on each change', () => {
  render(<ProvinceBoard data={data} />);
  expect(screen.getAllByRole('link', { name: /اعضای/ })).toHaveLength(8);
  click('صفحه بعد');
  expect(screen.getAllByRole('link', { name: /اعضای/ })).toHaveLength(2);
  click(/دیگر،/);
  expect(screen.getByRole('link', { name: /اعضای/ })).toHaveAttribute(
    'href', '/platform/organizations/ORG-TEST-9/members',
  );
  click('درجه مصوب');
  click(/بدون درجه،/);
  const input = screen.getByRole('searchbox');
  fireEvent.change(input, { target: { value: 'مركزي' } });
  expect(screen.getByRole('link', { name: /اعضای/ })).toHaveAccessibleName('اعضای دهیاری 9');
  fireEvent.change(input, { target: { value: 'ناموجود' } });
  expect(screen.getByText('دهیاری با این مشخصات پیدا نشد.')).toBeVisible();
  click('پاک کردن فیلترها');
  expect(screen.getAllByRole('link', { name: /اعضای/ })).toHaveLength(8);
});

it('expands only the requested offices on the compact admin home', () => {
  render(<ProvinceBoard data={data} compact />);
  expect(screen.queryByRole('list')).toBeNull();
  click(/درخواست‌های عضویت/);
  expect(screen.getByRole('link', { name: /اعضای/ })).toHaveAccessibleName('اعضای دهیاری 9');
  click('پاک کردن فیلترها');
  expect(screen.queryByRole('list')).toBeNull();
});

it('keeps links usable without claiming zero pending requests', () => {
  render(<ProvinceBoard data={{ ...data, pending: null, offices: offices.map(o => ({ ...o, pending: null })) }} />);
  expect(screen.getAllByText('نامشخص')).toHaveLength(8);
  expect(screen.queryByRole('button', { name: /درخواست‌های عضویت/ })).toBeNull();
  expect(screen.queryByText(/بدون درخواست/)).toBeNull();
});

it('omits totals on incomplete directories and retains the management route', () => {
  render(<ProvinceBoard data={null} />);
  expect(screen.getByRole('link', { name: 'همه سازمان‌ها' })).toHaveAttribute('href', '/platform/organizations');
  expect(screen.getByText('فهرست کامل سازمان‌ها در دسترس نیست.')).toBeVisible();
});
