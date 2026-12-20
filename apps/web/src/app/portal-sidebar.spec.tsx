import { fireEvent, render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';

import { PortalSidebar, visiblePortalNavigation } from './PortalSidebar';
import { portalNavForSession } from '@/server/portal-nav';
import { globalRealmRoles } from '@/server/realm-roles';
import type { WebSession } from '@/server/session';
import { actingOrganizationId, sessionAuthority, sessionRoles } from '@/server/session-organization';

jest.mock('@/server/portal-nav');
jest.mock('@/server/realm-roles');
jest.mock('@/server/session-organization');
jest.mock('./PageThemeOwner', () => ({ PageThemeOwner: () => null }));

const session = { subject: 'test-subject' } as WebSession;
const navLinks = [
  { href: '/', label: 'خانه' },
  { href: '/assets', label: 'ماشین‌آلات' },
  { href: '/organizations', label: 'سازمان و اعضا' },
];

beforeEach(() => {
  jest.mocked(portalNavForSession).mockReturnValue(navLinks);
  jest.mocked(globalRealmRoles).mockReturnValue([]);
  jest.mocked(actingOrganizationId).mockReturnValue(null);
  jest.mocked(sessionRoles).mockReturnValue([]);
  jest.mocked(sessionAuthority).mockReturnValue(null);
  localStorage.clear();
});

it('shows only personal routes and help outside an organization', () => {
  expect(visiblePortalNavigation(session).map(({ href }) => href)).toEqual([
    '/',
    '/my-forms',
    '/help',
  ]);
});

it('includes the platform link only for system admins and preserves scoped operational links', () => {
  jest.mocked(globalRealmRoles).mockReturnValue(['SYSTEM_ADMIN']);
  jest.mocked(sessionRoles).mockReturnValue(['SYSTEM_ADMIN']);
  expect(visiblePortalNavigation(session).map(({ href }) => href)).toEqual([
    '/',
    '/organizations',
    '/platform',
    '/platform/organizations',
    '/work-report',
    '/activity-center',
    '/calendar',
    '/my-forms',
    '/help',
  ]);

  jest.mocked(actingOrganizationId).mockReturnValue('ORG_test');
  jest.mocked(globalRealmRoles).mockReturnValue([]);
  jest.mocked(sessionRoles).mockReturnValue(['ORGANIZATION_ADMIN']);
  jest.mocked(sessionAuthority).mockReturnValue({ organizationId: 'ORG_test', roles: ['ORGANIZATION_ADMIN'] });
  expect(visiblePortalNavigation(session).map(({ href }) => href)).toEqual([
    '/',
    '/assets',
    '/organizations',
    '/activity-center',
    '/calendar',
    '/my-forms',
    '/help',
  ]);
});

it('offers the work report to scoped union admins and excludes auditors', () => {
  jest.mocked(sessionRoles).mockReturnValue(['UNION_ADMIN']);
  expect(visiblePortalNavigation(session).map(({ href }) => href)).not.toContain('/work-report');

  jest.mocked(actingOrganizationId).mockReturnValue('ORG_test');
  expect(visiblePortalNavigation(session).map(({ href }) => href)).toContain('/work-report');

  jest.mocked(globalRealmRoles).mockReturnValue(['SYSTEM_ADMIN']);
  jest.mocked(sessionRoles).mockReturnValue(['UNION_ADMIN', 'SYSTEM_ADMIN', 'AUDITOR']);
  expect(visiblePortalNavigation(session).map(({ href }) => href)).not.toContain('/work-report');
});

it('groups links with accessible labels and keeps them named after compacting and remounting', async () => {
  jest.mocked(actingOrganizationId).mockReturnValue('ORG_test');
  const { container, unmount } = render(<PortalSidebar session={session} currentHref="/assets" />);
  const rail = screen.getByRole('navigation', { name: 'ناوبری اصلی' });
  const compact = screen.getByRole('button', { name: 'نمای فشردهٔ منو' });
  const mobileToggle = screen.getByRole('button', { name: 'منوی ناوبری' });

  fireEvent.click(mobileToggle);
  expect(within(rail).getByRole('group', { name: 'ناوگان' })).toBeInTheDocument();
  expect(within(rail).getByRole('link', { name: 'ماشین‌آلات' })).toHaveAttribute(
    'aria-current',
    'page',
  );

  fireEvent.click(compact);
  expect(compact).toHaveAttribute('aria-pressed', 'true');
  expect(rail).toHaveAttribute('data-rail', 'compact');
  expect(within(rail).getByRole('link', { name: 'ماشین‌آلات' })).toHaveAttribute(
    'title',
    'ماشین‌آلات',
  );
  expect(await axe(container)).toHaveNoViolations();

  unmount();
  render(<PortalSidebar session={session} currentHref="/assets" />);
  const persistedCompact = screen.getByRole('button', { name: 'نمای فشردهٔ منو' });
  expect(persistedCompact).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(persistedCompact);
  expect(persistedCompact).toHaveAttribute('aria-pressed', 'false');
});
