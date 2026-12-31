import { randomBytes } from 'node:crypto';
import { fireEvent, render, screen, within } from '@testing-library/react';

import { prospectivePortalNavigation, visiblePortalNavigation } from '@/app/PortalSidebar';
import { provinceApiEnabled, provincePageEnabled, provinceProfile } from '@/server/province';
import type { WebSession } from '@/server/session';
import { UnresolvedSessionOrganization } from '@/server/session-organization';
import { actingAccessToken } from '@/test/session-token';
import { ProvinceConfiguration } from './ProvinceConfiguration';
import type { NavigationFunction } from './ProvincePlanner';

const profile = { provinceId: 'test-scope', modules: ['insurance'] };
const impact = { name: 'اثر بر فهرست فعلی شما' };
const additions = 'گزینه‌هایی که با اجرای طرح اضافه می‌شوند';
const parts = { name: 'سفارش مستقیم قطعات' };
const procurement = { name: 'تجمیع تقاضاها' };
const rfq = { name: 'استعلام محرمانهٔ قیمت' };
const reviewerInbox = 'صف بررسی صلاحیت تأمین‌کنندگان';
const procurementLabels =
  /نیازهای تدارکات|تجمیع نیازهای خرید|استعلام‌های خرید|دعوت‌نامه‌های استعلام قیمت/;

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'test',
    RASTA_PROVINCE_PROFILE: JSON.stringify(profile),
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: randomBytes(32).toString('hex'),
    WEB_HAS_DISCOVERY_PAGES: 'true',
  });
});
afterEach(() => jest.restoreAllMocks());

function actor(roles: string[], global: string[] = []): WebSession {
  return {
    subject: 'test-reader',
    username: 'test-reader',
    organizationId: 'ORG-A',
    accessToken: actingAccessToken('ORG-A', roles, { realm_access: { roles: global } }),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
}

function openPlanner(session: WebSession): void {
  render(<ProvinceConfiguration navigation={prospectivePortalNavigation(session)} />);
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
}

it('previews newly eligible parts destinations until deselected, leaving live access closed', () => {
  const session = actor(['ORGANIZATION_ADMIN'], ['SYSTEM_ADMIN']);
  openPlanner(session);
  fireEvent.click(screen.getByRole('checkbox', parts));
  const group = screen.getByRole('group', impact);
  const added = within(group).getByText(additions).nextElementSibling;
  expect(added).toHaveTextContent('سفارش‌ها');
  expect(added).toHaveTextContent('بازار');
  expect(added).toHaveTextContent('ثبت کالا یا خدمت جدید');
  expect(added).toHaveTextContent('تأمین‌کنندگان');
  expect(added).toHaveTextContent(reviewerInbox);
  expect(added).toHaveTextContent('کیف پول');
  expect(within(group).queryByRole('link')).toBeNull();
  expect(visiblePortalNavigation(session).some(({ href }) => href === '/orders')).toBe(false);
  expect(visiblePortalNavigation(session).some(({ label }) => label === reviewerInbox)).toBe(false);
  expect(provinceApiEnabled('/v1/suppliers/qualifications')).toBe(false);
  expect(provincePageEnabled('/orders')).toBe(false);
  expect(provinceApiEnabled('/v1/orders')).toBe(false);
  fireEvent.click(screen.getByRole('checkbox', parts));
  expect(screen.queryByText(additions)).toBeNull();
  expect(screen.queryByText(/سفارش‌ها/)).toBeNull();
  expect(screen.queryByText(new RegExp(reviewerInbox))).toBeNull();
});

it('projects only the supplier providers for an acting union reviewer without exposing its link', () => {
  const navigation = prospectivePortalNavigation(actor(['UNION_ADMIN']));
  const { props } = ProvinceConfiguration({ navigation });
  const projected = (props as { navigation: readonly NavigationFunction[] }).navigation;
  expect(projected).toContainEqual({
    label: reviewerInbox,
    providers: ['parts', 'procurement'],
    service: 'تأمین‌کنندگان',
  });
  expect(JSON.stringify(projected)).not.toMatch(/ctx=|ORG-A|UNION_ADMIN|\/suppliers/);
});

it('shows province-wide receipt availability without granting supplier access to an auditor', () => {
  const session = actor(['SUPPLIER', 'UNION_ADMIN', 'AUDITOR']);
  openPlanner(session);
  fireEvent.click(screen.getByRole('checkbox', procurement));
  const operations = screen.getByRole('group', { name: 'اثر طرح بر عملیات استان' });
  const added = within(operations).getByText('عملیاتی که فعال می‌شوند').nextElementSibling;
  expect(added).toHaveTextContent('پیگیری رسید ثبت تأمین‌کننده');
  expect(added).toHaveTextContent('پیگیری رسید تعلیق یا رفع تعلیق تأمین‌کننده');
  expect(within(operations).queryByRole('link')).toBeNull();
  expect(screen.getByRole('group', impact)).not.toHaveTextContent(/تأمین‌کنندگان/);
  expect(provinceApiEnabled('/v1/suppliers/registrations/lookup')).toBe(false);
  expect(provinceApiEnabled('/v1/suppliers/sample/suspensions/lookup')).toBe(false);
  expect(provinceProfile()).toEqual(profile);
});

it('only previews buyer views after confirming the RFQ dependency and drops them on undo', () => {
  const session = actor(['PROCUREMENT_USER']);
  openPlanner(session);
  fireEvent.click(screen.getByRole('checkbox', rfq));
  expect(screen.queryByText(procurementLabels)).toBeNull();
  expect(screen.queryByRole('button', { name: 'دریافت فایل طرح' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'افزودن پیش‌نیازها' }));
  const group = screen.getByRole('group', impact);
  const added = within(group).getByText(additions).nextElementSibling;
  expect(added).toHaveTextContent('نیازهای تدارکات');
  expect(added).toHaveTextContent('تجمیع نیازهای خرید');
  expect(added).toHaveTextContent('استعلام‌های خرید');
  expect(group).not.toHaveTextContent('دعوت‌نامه‌های استعلام قیمت');
  expect(within(group).queryByRole('link')).toBeNull();
  expect(
    visiblePortalNavigation(session)
      .map(({ label }) => label)
      .join(' '),
  ).not.toMatch(procurementLabels);
  expect(provincePageEnabled('/procurement/discovery?view=buyer')).toBe(false);
  expect(provinceApiEnabled('/v1/rfqs/R1')).toBe(false);
  expect(provinceApiEnabled('/v1/aggregations')).toBe(false);
  expect(provinceProfile().modules).toEqual(profile.modules);
  fireEvent.click(screen.getByRole('button', { name: 'لغو تکمیل پیش‌نیازها' }));
  expect(screen.queryByText(procurementLabels)).toBeNull();
});

it('keeps supplier and buyer views separate as grouped demands and RFQ are enabled in turn', () => {
  const session = actor(['SUPPLIER', 'PROCUREMENT_USER']);
  const navigation = prospectivePortalNavigation(session);
  const { props } = ProvinceConfiguration({ navigation });
  const projected = (props as { navigation: readonly NavigationFunction[] }).navigation;
  expect(projected).toContainEqual({ label: 'دعوت‌نامه‌های استعلام قیمت', providers: ['rfq'] });
  expect(projected.some(({ label }) => label === 'استعلام‌های خرید')).toBe(false);
  expect(projected.some(({ label }) => label === reviewerInbox)).toBe(false);
  expect(JSON.stringify(projected)).not.toMatch(/href|destination|ORG-A|SUPPLIER|context|view=/);
  openPlanner(session);
  fireEvent.click(screen.getByRole('checkbox', procurement));
  const group = screen.getByRole('group', impact);
  expect(group).toHaveTextContent('تجمیع نیازهای خرید');
  expect(group).not.toHaveTextContent(/دعوت‌نامه‌های استعلام قیمت|استعلام‌های خرید/);
  fireEvent.click(screen.getByRole('checkbox', rfq));
  expect(group).toHaveTextContent('دعوت‌نامه‌های استعلام قیمت');
  expect(group).not.toHaveTextContent('استعلام‌های خرید');
  expect(provincePageEnabled('/procurement/discovery?view=supplier')).toBe(false);
});

it('keeps independent deployment flags and the platform role exclusion in force', () => {
  process.env.WEB_ECONOMIC_NAV_AVAILABLE = 'false';
  const session = actor(['ORGANIZATION_ADMIN', 'PROCUREMENT_USER'], ['SYSTEM_ADMIN']);
  openPlanner(session);
  for (const module of [parts, procurement, rfq]) {
    fireEvent.click(screen.getByRole('checkbox', module));
  }
  const group = screen.getByRole('group', impact);
  expect(group).toHaveTextContent('سفارش‌ها');
  expect(group).not.toHaveTextContent(/کیف پول|تسویه‌ها/);
  expect(group).not.toHaveTextContent(procurementLabels);
  process.env.WEB_HAS_DISCOVERY_PAGES = 'false';
  const labels = prospectivePortalNavigation(actor(['PROCUREMENT_USER'])).map(({ label }) => label);
  expect(labels).toContain('نیازهای تدارکات');
  expect(labels).not.toContain('تجمیع نیازهای خرید');
  expect(labels).not.toContain('استعلام‌های خرید');
});

it('fails closed for a session pinned outside its token membership', () => {
  const buyer = actor(['PROCUREMENT_USER']);
  expect(() => prospectivePortalNavigation({ ...buyer, organizationId: 'ORG-B' })).toThrow(
    UnresolvedSessionOrganization,
  );
});

it('rejects tenant candidates for auditors and for a session acting for no organization', () => {
  const buyer = actor(['PROCUREMENT_USER']);
  for (const session of [
    actor(['AUDITOR', 'PROCUREMENT_USER']),
    { ...buyer, organizationId: null },
  ]) {
    const labels = prospectivePortalNavigation(session)
      .map(({ label }) => label)
      .join(' ');
    expect(labels).not.toMatch(procurementLabels);
    expect(labels).not.toMatch(/سفارش‌ها|بازار|کیف پول|ثبت کالا/);
    expect(labels).not.toMatch(/تأمین‌کنندگان/);
  }
});
