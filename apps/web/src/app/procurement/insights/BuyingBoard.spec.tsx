/** @jest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { aggregationStatusLabel } from '@/lib/labels';
import type { BuyWindow } from '@/server/work-insights';
import { BuyingBoard } from './BuyingBoard';

const now = Date.parse('2026-01-01T00:00:00Z');
const openGroup: BuyWindow = {
  id: 'group-test-open',
  product: 'product-test-filter',
  title: 'فیلتر روغن',
  amount: 4,
  needs: 2,
  threshold: 8,
  closes: '2026-01-03T00:00:00Z',
  opened: '2026-01-01T00:00:00Z',
  status: 'OPEN',
  href: '/procurement/demands/demand-test-filter',
};
const readyGroup: BuyWindow = {
  ...openGroup,
  id: 'group-test-ready',
  product: 'product-test-tire',
  title: 'لاستیک',
  amount: 12,
  needs: 5,
  status: 'READY',
  href: '/procurement/demands/demand-test-tire',
};

it('clears search and status together and restores all results in the chosen order', () => {
  render(<BuyingBoard groups={[openGroup, readyGroup]} now={now} entries={7} />);

  const search = screen.getByRole('searchbox', { name: 'جست‌وجوی گروه خرید' });
  const label = screen.getByText('جست‌وجوی گروه خرید').closest('label');
  expect(search.id).toBeTruthy();
  expect(label?.htmlFor).toBe(search.id);

  const sort = screen.getByRole('combobox', { name: 'ترتیب گروه‌ها' });
  fireEvent.change(sort, { target: { value: 'count' } });
  fireEvent.click(screen.getByRole('button', { name: new RegExp(aggregationStatusLabel('OPEN')) }));
  fireEvent.change(search, { target: { value: readyGroup.title } });

  expect(screen.queryAllByRole('article')).toHaveLength(0);
  expect(screen.getByText('هیچ گروه خریدی با جست‌وجو و وضعیت انتخابی مطابقت ندارد.')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'پاک کردن فیلترها' }));

  expect(search).toHaveValue('');
  expect(search).toHaveFocus();
  expect(sort).toHaveValue('count');
  expect(screen.getByRole('button', { name: 'همه', pressed: true })).toBeVisible();
  expect(screen.getAllByRole('heading', { level: 3 }).map((row) => row.textContent)).toEqual([
    readyGroup.title,
    openGroup.title,
  ]);
  expect(screen.queryByRole('button', { name: 'پاک کردن فیلترها' })).toBeNull();
});

it('shows the empty board without a filter reset when there are no buying groups', () => {
  render(<BuyingBoard groups={[]} now={now} entries={0} />);

  const search = screen.getByRole('searchbox', { name: 'جست‌وجوی گروه خرید' });
  fireEvent.change(search, { target: { value: 'لاستیک' } });

  expect(screen.getByText('گروه خریدی برای نمایش وجود ندارد.')).toBeVisible();
  expect(screen.queryAllByRole('article')).toHaveLength(0);
  expect(screen.queryByRole('button', { name: 'پاک کردن فیلترها' })).toBeNull();
});
