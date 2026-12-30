import { createHash, randomBytes } from 'node:crypto';
import { fireEvent, render, screen, within, type RenderResult } from '@testing-library/react';

import { visiblePortalNavigation } from '@/app/PortalSidebar';
import { provincePageEnabled } from '@/server/province';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { ProvinceConfiguration } from './ProvinceConfiguration';

const profile = { provinceId: 'test-scope', modules: ['parts', 'procurement', 'rfq'] };
const source = createHash('sha256')
  .update(JSON.stringify([profile.provinceId, profile.modules]))
  .digest('hex');
const impact = { name: 'اثر بر فهرست فعلی شما' };
const preview = { name: 'پیش‌نمایش طرح فایل' };
const parts = { name: 'سفارش مستقیم قطعات' };
const rfq = { name: 'استعلام محرمانهٔ قیمت' };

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

function navigation(
  roles: string[],
  global: string[] = [],
  organizationId: string | null = 'ORG-A',
): ReturnType<typeof visiblePortalNavigation> {
  const session: WebSession = {
    subject: 'test-reader',
    username: 'test-reader',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles, { realm_access: { roles: global } }),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
  return visiblePortalNavigation(session);
}

function openPlanner(menu = navigation(['PROCUREMENT_USER'])): RenderResult {
  const view = render(<ProvinceConfiguration navigation={menu} />);
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  return view;
}

function choosePlan(modules: string[], fingerprint = source): ReturnType<typeof within> {
  const data = JSON.stringify({ format: 'province-change-v1', source: fingerprint, modules });
  fireEvent.change(screen.getByLabelText('انتخاب فایل طرح'), {
    target: { files: [new File([data], 'plan.json', { type: 'application/json' })] },
  });
  return within(screen.getByRole('region', { name: 'بررسی فایل طرح' }));
}

it('previews real admin links before acceptance and recomputes shared services on edit and reset', async () => {
  openPlanner(navigation(['ORGANIZATION_ADMIN'], ['SYSTEM_ADMIN']));
  const review = choosePlan(['procurement', 'rfq']);
  const apply = await review.findByRole('button', preview);
  const group = review.getByRole('group', impact);
  expect(group).toHaveAttribute('dir', 'rtl');
  const removed = within(group).getByText(
    'گزینه‌هایی که با اجرای طرح حذف می‌شوند',
  ).nextElementSibling;
  expect(removed).toHaveTextContent('سفارش‌ها');
  expect(removed).toHaveTextContent('بازار');
  expect(removed).not.toHaveTextContent(/کیف پول|تأمین‌کنندگان/);
  const retained = within(group).getByText(
    'گزینه‌هایی که با سرویس مشترک می‌مانند',
  ).nextElementSibling;
  expect(retained).toHaveTextContent('کیف پول (سرویس مالی با استعلام محرمانهٔ قیمت)');
  expect(retained).toHaveTextContent('تأمین‌کنندگان (سرویس تأمین‌کنندگان با تجمیع تقاضاها)');
  expect(screen.getByRole('checkbox', parts)).toBeChecked();
  expect(screen.queryByRole('link', { name: 'دریافت فایل طرح' })).toBeNull();
  fireEvent.click(apply);
  expect(screen.getByRole('checkbox', parts)).not.toBeChecked();
  fireEvent.click(screen.getByRole('checkbox', rfq));
  const updated = within(screen.getByRole('group', impact));
  expect(
    updated.getByText('گزینه‌هایی که با اجرای طرح حذف می‌شوند').nextElementSibling,
  ).toHaveTextContent('کیف پول');
  expect(
    updated.getByText('گزینه‌هایی که با سرویس مشترک می‌مانند').nextElementSibling,
  ).not.toHaveTextContent('کیف پول');
  expect(updated.queryByText(/استعلام‌های خرید|دعوت‌نامه‌های استعلام قیمت/)).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: 'پاداش‌ها' }));
  expect(screen.getByRole('group', impact)).toHaveTextContent('کیف پول (سرویس مالی با پاداش‌ها)');
  expect(screen.getByRole('group', impact)).not.toHaveTextContent('پاداش خریدهای تکمیل‌شده');
  fireEvent.click(screen.getByRole('button', { name: 'بازنشانی انتخاب‌ها' }));
  expect(screen.queryByRole('group', impact)).toBeNull();
  expect(screen.getByRole('checkbox', parts)).toBeChecked();
  expect(screen.getByRole('checkbox', rfq)).toBeChecked();
  expect(provincePageEnabled('/orders')).toBe(true);
  expect(provincePageEnabled('/wallet')).toBe(true);
});

it('rechecks the replacement selection and never projects other discovery views or contextual URLs', async () => {
  const buyer = navigation(['PROCUREMENT_USER']);
  expect(buyer.some(({ href }) => href.includes('view=buyer'))).toBe(true);
  const projected = ProvinceConfiguration({ navigation: buyer }).props as { navigation: unknown };
  expect(JSON.stringify(projected.navigation)).not.toMatch(/href|destination|ORG-A|ctx|view=|\//);
  const { rerender } = openPlanner(buyer);
  const review = choosePlan(['procurement']);
  fireEvent.click(await review.findByRole('button', { name: 'انتخاب ماژول‌های فعلی برای حفظ' }));
  expect(review.getByRole('group', impact)).toHaveTextContent('کیف پول');
  fireEvent.click(review.getByRole('checkbox', { name: 'حفظ سفارش مستقیم قطعات' }));
  const selected = review.getByRole('group', impact);
  expect(selected).toHaveTextContent('استعلام‌های خرید');
  expect(selected).not.toHaveTextContent(/سفارش‌ها|تجمیع نیازهای خرید|دعوت‌نامه‌های استعلام قیمت/);
  expect(selected).toHaveTextContent('کیف پول (سرویس مالی با سفارش مستقیم قطعات)');
  expect(screen.getByRole('checkbox', rfq)).toBeChecked();
  rerender(<ProvinceConfiguration navigation={navigation(['SUPPLIER'])} />);
  expect(review.getByRole('group', impact)).toHaveTextContent('دعوت‌نامه‌های استعلام قیمت');
  expect(review.getByRole('group', impact)).not.toHaveTextContent('استعلام‌های خرید');
  rerender(<ProvinceConfiguration navigation={navigation([], ['SYSTEM_ADMIN'], null)} />);
  expect(review.getByRole('group', impact)).toHaveTextContent('هیچ گزینه‌ای');
  expect(review.getByRole('group', impact)).not.toHaveTextContent(
    /دعوت‌نامه|کیف پول|استعلام‌های خرید/,
  );
});

it('only reports current links, including grouped demand functions, and never predicts a grant', () => {
  openPlanner();
  fireEvent.click(screen.getByRole('checkbox', { name: 'بیمه' }));
  expect(screen.getByRole('group', impact)).toHaveTextContent('هیچ گزینه‌ای');
  expect(screen.getByRole('group', impact)).not.toHaveTextContent('بیمه');
  fireEvent.click(screen.getByRole('checkbox', rfq));
  fireEvent.click(screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' }));
  const group = screen.getByRole('group', impact);
  expect(group).toHaveTextContent('نیازهای تدارکات');
  expect(group).toHaveTextContent('تجمیع نیازهای خرید');
  expect(group).toHaveTextContent('استعلام‌های خرید');
  expect(group).not.toHaveTextContent('دعوت‌نامه‌های استعلام قیمت');
});

it('keeps hidden financial links and invalid drafts out of the preview', () => {
  process.env.WEB_ECONOMIC_NAV_AVAILABLE = 'false';
  const { rerender } = openPlanner();
  fireEvent.click(screen.getByRole('checkbox', parts));
  expect(screen.getByRole('group', impact)).toHaveTextContent('سفارش‌ها');
  expect(screen.getByRole('group', impact)).not.toHaveTextContent(/کیف پول|تسویه‌ها/);
  rerender(<ProvinceConfiguration navigation={navigation(['AUDITOR', 'PROCUREMENT_USER'])} />);
  expect(screen.getByRole('group', impact)).not.toHaveTextContent(/سفارش‌ها|بازار|کیف پول/);
  fireEvent.click(screen.getByRole('checkbox', { name: 'حمل مرجوعی قطعات' }));
  const completion = within(screen.getByRole('region', { name: 'پیش‌نمایش تکمیل پیش‌نیازها' }));
  expect(completion.getByRole('group', impact)).toHaveTextContent('هیچ گزینه‌ای');
  fireEvent.click(completion.getByRole('button', { name: 'انصراف' }));
  expect(screen.queryByRole('group', impact)).toBeNull();
});

it.each<[string[], string, string]>([
  [['procurement'], '0'.repeat(64), 'نمایهٔ فعلی این استان'],
  [['unknown'], source, 'فایل طرح معتبر نیست'],
])(
  'clears a pending preview when replaced by an unusable file (%s)',
  async (modules, fingerprint, message) => {
    openPlanner();
    const review = choosePlan(['procurement']);
    expect(await review.findByRole('group', impact)).toHaveTextContent('سفارش‌ها');
    choosePlan(modules, fingerprint);
    expect(await review.findByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByRole('group', impact)).toBeNull();
    expect(review.queryByRole('button', preview)).toBeNull();
    expect(screen.getByRole('checkbox', parts)).toBeChecked();
    expect(screen.getByRole('checkbox', rfq)).toBeChecked();
  },
);
