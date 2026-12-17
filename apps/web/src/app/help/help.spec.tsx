import { render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';

import { HelpScreen } from './HelpScreen';

it('explains platform scope and links only to routes supplied by the role-filtered menu', async () => {
  const { container } = render(
    <HelpScreen
      scope="platform"
      navigation={[
        { href: '/', label: 'خانه' },
        { href: '/organizations', label: 'سازمان و اعضا' },
        { href: '/platform', label: 'مدیریت سامانه' },
        { href: '/help', label: 'راهنما' },
      ]}
    />,
  );
  expect(
    screen.getByRole('heading', { level: 1, name: 'راهنمای کار با رستا' }),
  ).toBeInTheDocument();
  expect(screen.getByText(/این ورود سازمان فعال ندارد/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /مدیریت سامانه/ })).toHaveAttribute('href', '/platform');
  expect(screen.queryByRole('link', { name: /ماشین‌آلات/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'راهنما' })).not.toBeInTheDocument();
  expect(await axe(container)).toHaveNoViolations();
});

it('explains the active organization and adapts the workflow guide to scoped routes', () => {
  render(
    <HelpScreen
      scope="organization"
      navigation={[
        { href: '/assets', label: 'ماشین‌آلات' },
        { href: '/maintenance', label: 'نگهداری و تعمیرات' },
      ]}
    />,
  );
  expect(screen.getByText(/نام سازمان فعال را بالای صفحه بررسی کنید/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /^ماشین‌آلات/ })).toHaveAttribute('href', '/assets');
  const checklist = screen.getByRole('region', { name: 'پیش از ارائه' });
  expect(within(checklist).getByText(/یک رکورد واقعی را ببینید/)).toBeInTheDocument();
});

it('tells a personal account how to regain organization access', () => {
  render(<HelpScreen scope="personal" navigation={[{ href: '/', label: 'خانه' }]} />);
  expect(
    screen.getByText(/از مدیر سازمان بخواهید عضویت و نقش شما را بررسی کند/),
  ).toBeInTheDocument();
});
