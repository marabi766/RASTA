import { fireEvent, render, screen } from '@testing-library/react';

import { Agenda } from './Agenda';

const items = [
  { key: 'one', date: '۱۴۰۳/۰۱/۰۱', stamp: '۰۹:۰۰', title: 'نخست', body: 'پیام اول', unread: true },
  { key: 'two', date: '۱۴۰۳/۰۱/۰۲', stamp: '۱۰:۰۰', title: 'دوم', body: 'پیام دوم' },
  { key: 'old', date: '۱۴۰۲/۱۲/۲۹', stamp: '۱۱:۰۰', title: 'سال قبل', body: 'پیام پیشین' },
];

function click(name: string): void {
  fireEvent.click(screen.getByRole('button', { name }));
}

it('aligns Nowruz to Wednesday in a Saturday-first calendar and filters messages by day and state', () => {
  render(<Agenda items={items} personal calendar today={[1403, 1, 1]} />);
  const label = '۱ فروردین ۱۴۰۳، ۱ مورد';
  const first = screen.getByRole('button', { name: label });
  expect(first.getAttribute('aria-current')).toBe('date');
  expect(first.style.gridColumnStart).toBe('5');
  expect(screen.getAllByRole('article')).toHaveLength(2);
  click(label);
  expect(screen.queryByText('دوم')).toBeNull();
  click('کل ماه');
  expect(screen.getByText('دوم')).toBeTruthy();
  click('فقط خوانده‌نشده‌ها');
  expect(screen.queryByText('دوم')).toBeNull();
  expect(screen.getByRole('button', { name: '۲ فروردین ۱۴۰۳، ۰ مورد' })).toBeTruthy();
  expect(screen.getByText('نخست')).toBeTruthy();
});

it('crosses the year boundary, respects Esfand length and returns to today', () => {
  render(<Agenda items={items} personal calendar today={[1403, 1, 1]} />);
  click('ماه قبل');
  expect(screen.getByText('سال قبل')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^۳۰ اسفند/ })).toBeNull();
  click('ماه بعد');
  expect(screen.getAllByRole('article')).toHaveLength(2);
  click('امروز');
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(screen.getByText('نخست')).toBeTruthy();
});

it('counts registrations across counties and pages the groups without a personal filter', () => {
  const groups = Array.from({ length: 13 }, (_, index) => ({
    key: String(index),
    title: 'نمونه',
    body: 'درخواست',
    stamp: '۱۴۰۳/۱۲/۳۰',
    date: '۱۴۰۳/۱۲/۳۰',
    count: 2,
  }));
  render(<Agenda items={groups} personal={false} calendar today={[1403, 12, 1]} />);
  click('۳۰ اسفند ۱۴۰۳، ۲۶ مورد');
  expect(screen.queryByText('فقط خوانده‌نشده‌ها')).toBeNull();
  expect(screen.getAllByRole('article')).toHaveLength(12);
  click('نمایش بیشتر');
  expect(screen.getAllByRole('article')).toHaveLength(13);
});
