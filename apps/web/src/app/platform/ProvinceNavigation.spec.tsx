import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { fireEvent, render, screen, within, type RenderResult } from '@testing-library/react';

import {
  PortalSidebar,
  prospectivePortalNavigation,
  visiblePortalNavigation,
} from '@/app/PortalSidebar';
import { REVIEW_PATH, reviewsHref } from '@/app/suppliers/reviews/review-navigation';
import { pageContext } from '@/server/page-context';
import { provinceApiEnabled, provincePageEnabled, provinceProfile } from '@/server/province';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { ProvinceConfiguration } from './ProvinceConfiguration';
import { ReviewedPlanDownload } from './ReviewedPlanDownload';

jest.mock('./ReviewedPlanDownload', () =>
  jest.requireActual('./__mocks__/ReviewedPlanDownload.mock'),
);

const profile = { provinceId: 'test-scope', modules: ['parts', 'procurement', 'rfq'] };
function digest({ provinceId, modules }: typeof profile): string {
  return createHash('sha256')
    .update(JSON.stringify([provinceId, modules]))
    .digest('hex');
}
const source = digest(profile);
const impact = { name: 'اثر بر فهرست فعلی شما' };
const fileImpact = { name: 'اثر فایل بر فهرست فعلی شما' };
const keepParts = { name: 'حفظ «سفارش مستقیم قطعات» در پیش‌نویس' };
const download = { name: 'دریافت فایل طرح' };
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

function actor(
  roles: string[],
  global: string[] = [],
  organizationId: string | null = 'ORG-A',
): WebSession {
  return {
    subject: 'test-reader',
    username: 'test-reader',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles, { realm_access: { roles: global } }),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
}

function navigation(
  ...args: Parameters<typeof actor>
): ReturnType<typeof prospectivePortalNavigation> {
  return prospectivePortalNavigation(actor(...args));
}

it('scopes both reviewer menus to the acting membership, even for a directory reader elsewhere', () => {
  const reviewerInbox = 'صف بررسی صلاحیت تأمین‌کنندگان';
  const reviewer = {
    ...actor(['UNION_ADMIN']),
    accessToken: actingAccessToken('ORG-A', ['UNION_ADMIN'], {
      org_ids: ['ORG-A', 'ORG-B'],
      org_roles: ['ORG-A:UNION_ADMIN', 'ORG-B:SUPPLIER'],
    }),
  };
  const other = { ...reviewer, organizationId: 'ORG-B' };
  const href = reviewsHref(pageContext(reviewer));
  for (const menu of [visiblePortalNavigation, prospectivePortalNavigation]) {
    expect(menu(reviewer)).toContainEqual({ label: reviewerInbox, destination: REVIEW_PATH, href });
    expect(menu(other).some(({ href }) => href === '/suppliers')).toBe(true);
    for (const denied of [
      other,
      actor(['UNION_ADMIN', 'AUDITOR']),
      actor([], ['SYSTEM_ADMIN'], null),
    ]) {
      expect(menu(denied).some(({ destination }) => destination === REVIEW_PATH)).toBe(false);
    }
  }
  const view = render(<PortalSidebar session={reviewer} currentHref={REVIEW_PATH} />);
  const link = screen.getByRole('link', { name: reviewerInbox });
  expect(link).toHaveAttribute('href', href);
  expect(link).toHaveAttribute('aria-current', 'page');
  view.rerender(<PortalSidebar session={other} currentHref={REVIEW_PATH} />);
  expect(screen.queryByRole('link', { name: reviewerInbox })).toBeNull();
  expect(view.container.innerHTML).not.toContain(href);
});

function openFreshPlanner(): void {
  expect(screen.queryByRole('button', download)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  expect(screen.queryByRole('button', download)).toBeNull();
}

function openPlanner(menu = navigation(['PROCUREMENT_USER'])): RenderResult {
  const view = render(<ProvinceConfiguration navigation={menu} />);
  openFreshPlanner();
  return view;
}

function choosePlan(modules: string[], fingerprint = source): ReturnType<typeof within> {
  const data = JSON.stringify({ format: 'province-change-v1', source: fingerprint, modules });
  fireEvent.change(screen.getByLabelText('انتخاب فایل طرح'), {
    target: { files: [new File([data], 'plan.json', { type: 'application/json' })] },
  });
  return within(screen.getByRole('region', { name: 'بررسی فایل طرح' }));
}

async function compareDestination(
  provinceId: string,
  modules = ['procurement', 'rfq'],
): Promise<void> {
  jest.spyOn(globalThis, 'crypto', 'get').mockReturnValue(webcrypto as unknown as Crypto);
  const targetDigest = digest({ provinceId, modules });
  const evidence = JSON.stringify({ format: 'province-change-evidence-v1', targetDigest, modules });
  fireEvent.change(screen.getByLabelText('انتخاب فایل طرح'), {
    target: { files: [new File([evidence], 'target.json', { type: 'application/json' })] },
  });
  const picker = await screen.findByLabelText('انتخاب نمایهٔ مقصد طرح');
  expect(screen.queryByRole('group', fileImpact)).toBeNull();
  const destination = JSON.stringify({ provinceId, modules });
  fireEvent.change(picker, {
    target: { files: [new File([destination], 'profile.json', { type: 'application/json' })] },
  });
}

it('projects an additions-only destination after verification without changing the draft', async () => {
  openPlanner(navigation(['ORGANIZATION_ADMIN']));
  await compareDestination(profile.provinceId, ['inventory', ...profile.modules]);
  const reference = await screen.findByRole('group', fileImpact);
  const added = within(reference).getByText('گزینه‌هایی که با اجرای طرح اضافه می‌شوند');
  expect(added.nextElementSibling).toHaveTextContent('انبار');
  expect(within(reference).queryByRole('link')).toBeNull();
  expect(screen.queryByRole('group', impact)).toBeNull();
  expect(provincePageEnabled('/inventory')).toBe(false);
});

it('projects an older plan only after source verification and keeps its removal reversible', async () => {
  jest.spyOn(globalThis, 'crypto', 'get').mockReturnValue(webcrypto as unknown as Crypto);
  openPlanner();
  const origin = { provinceId: profile.provinceId, modules: ['parts'] };
  choosePlan(['procurement', 'rfq'], digest(origin));
  const picker = await screen.findByLabelText('انتخاب نمایهٔ مبدأ طرح');
  expect(screen.queryByRole('group', fileImpact)).toBeNull();
  fireEvent.change(picker, {
    target: { files: [new File([JSON.stringify(origin)], 'origin.json')] },
  });
  expect(await screen.findByRole('group', fileImpact)).toHaveTextContent('سفارش‌ها');
  fireEvent.click(
    screen.getByRole('button', { name: 'پیش‌نمایش حذف «سفارش مستقیم قطعات» از پیش‌نویس' }),
  );
  expect(screen.queryByRole('button', keepParts)).toBeNull();
  expect(screen.queryByRole('button', download)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'تأیید حذف از پیش‌نویس' }));
  expect(screen.getByRole('button', download)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', keepParts));
  expect(screen.getByRole('checkbox', parts)).toBeChecked();
  expect(screen.queryByRole('button', download)).toBeNull();
});

it.each([
  { role: 'buyer', global: [], showsDiscovery: true },
  { role: 'system administrator', global: ['SYSTEM_ADMIN'], showsDiscovery: false },
])(
  'previews the selected portal and gateway changes together for a $role and undoes both in one step',
  async ({ global, showsDiscovery }) => {
    jest.spyOn(globalThis, 'crypto', 'get').mockReturnValue(webcrypto as unknown as Crypto);
    const session = actor(['PROCUREMENT_USER', 'ORGANIZATION_ADMIN'], global);
    render(
      <ProvinceConfiguration
        operatorScope="synthetic-admin"
        navigation={[
          ...prospectivePortalNavigation(session),
          { href: '/orders', label: 'سفارش پنهان' },
        ]}
        visibleNavigation={visiblePortalNavigation(session)}
      />,
    );
    openFreshPlanner();
    const origin = { provinceId: profile.provinceId, modules: ['insurance'] };
    choosePlan(['insurance', 'inventory'], digest(origin));
    const picker = await screen.findByLabelText('انتخاب نمایهٔ مبدأ طرح');
    const addInsurance = { name: 'افزودن «بیمه»' };
    expect(screen.queryByRole('checkbox', addInsurance)).toBeNull();
    fireEvent.change(picker, {
      target: { files: [new File([JSON.stringify(origin)], 'origin.json')] },
    });
    fireEvent.click(await screen.findByRole('checkbox', addInsurance));
    const previewMix = { name: 'پیش‌نمایش افزودن و حذف موارد انتخاب‌شده' };
    expect(screen.getByRole('button', previewMix)).toBeDisabled();
    expect(
      screen.getByRole('checkbox', { name: 'افزودن «مدیریت موجودی انبار»' }),
    ).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'حذف «سفارش مستقیم قطعات»' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: 'حذف «تجمیع تقاضاها»' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'حذف «استعلام محرمانهٔ قیمت»' }));
    fireEvent.click(screen.getByRole('button', previewMix));

    const menu = within(screen.getByRole('group', impact));
    if (showsDiscovery) {
      const lost = menu.getByText('گزینه‌هایی که با اجرای طرح حذف می‌شوند').nextElementSibling;
      expect(lost).toHaveTextContent('تجمیع نیازهای خرید');
      expect(lost).toHaveTextContent('استعلام‌های خرید');
    } else {
      expect(screen.getByRole('group', impact)).not.toHaveTextContent(
        /تجمیع نیازهای خرید|استعلام‌های خرید/,
      );
    }
    expect(menu.getByText('گزینه‌هایی که در دسترس می‌مانند').nextElementSibling).toHaveTextContent(
      'سفارش‌ها',
    );
    expect(
      menu.getByText('گزینه‌هایی که با اجرای طرح اضافه می‌شوند').nextElementSibling,
    ).toHaveTextContent('بیمهٔ ماشین‌آلات (انتخاب ماشین)');
    expect(screen.getByRole('group', impact)).not.toHaveTextContent(/سفارش پنهان|انبار/);
    const gateway = within(screen.getByRole('group', { name: 'اثر طرح بر عملیات استان' }));
    expect(gateway.getByText('عملیاتی که مسدود می‌شوند').nextElementSibling).toHaveTextContent(
      'تجمیع نیازهای خرید گروهی، بررسی استعلام محرمانهٔ قیمت',
    );
    expect(gateway.getByText('عملیاتی که فعال می‌مانند').nextElementSibling).toHaveTextContent(
      'ثبت سفارش مستقیم قطعات',
    );
    const added = gateway.getByText('عملیاتی که فعال می‌شوند').nextElementSibling;
    expect(added).toHaveTextContent('فهرست بیمه‌نامه‌ها');
    expect(added).not.toHaveTextContent('مشاهدهٔ انبارها');
    const demands = { name: 'تجمیع تقاضاها' };
    const insurance = { name: 'بیمه' };
    const undo = { name: 'لغو افزودن و حذف هم‌زمان' };
    expect(screen.getByRole('checkbox', demands)).toBeChecked();
    expect(screen.getByRole('checkbox', insurance)).not.toBeChecked();
    expect(screen.queryByRole('button', download)).toBeNull();
    expect(screen.queryByRole('button', undo)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'تأیید افزودن و حذف در پیش‌نویس' }));
    expect(screen.getByRole('button', download)).toBeInTheDocument();
    expect(jest.mocked(ReviewedPlanDownload).mock.lastCall?.[0].contents).toEqual(
      JSON.stringify({
        format: 'province-change-v1',
        source,
        modules: ['insurance', 'parts'],
      }),
    );
    expect(provinceProfile().modules).toEqual(profile.modules);
    expect(provincePageEnabled('/orders')).toBe(true);
    expect(provinceApiEnabled('/v1/aggregations')).toBe(true);
    expect(provinceApiEnabled('/v1/insurance-policies')).toBe(false);
    fireEvent.click(screen.getByRole('button', undo));
    expect(screen.getByRole('checkbox', parts)).toBeChecked();
    expect(screen.getByRole('checkbox', demands)).toBeChecked();
    expect(screen.getByRole('checkbox', rfq)).toBeChecked();
    expect(screen.getByRole('checkbox', insurance)).not.toBeChecked();
    expect(screen.queryByRole('button', download)).toBeNull();
    expect(screen.queryByRole('button', undo)).toBeNull();
  },
);

it('projects buyer access for only the selected extra modules and retains direct parts orders', async () => {
  jest.spyOn(globalThis, 'crypto', 'get').mockReturnValue(webcrypto as unknown as Crypto);
  openPlanner();
  const origin = { provinceId: profile.provinceId, modules: ['insurance'] };
  choosePlan(['inventory'], digest(origin));
  const picker = await screen.findByLabelText('انتخاب نمایهٔ مبدأ طرح');
  const selection = { name: 'انتخاب ماژول‌های اضافی برای حذف' };
  expect(screen.queryByRole('group', selection)).toBeNull();
  fireEvent.change(picker, {
    target: { files: [new File([JSON.stringify(origin)], 'origin.json')] },
  });
  const choices = within(await screen.findByRole('group', selection));
  expect(choices.getAllByRole('checkbox')).toHaveLength(3);
  const previewSelected = choices.getByRole('button', { name: 'پیش‌نمایش حذف موارد انتخاب‌شده' });
  expect(previewSelected).toBeDisabled();
  fireEvent.click(choices.getByRole('checkbox', { name: 'حذف «تجمیع تقاضاها»' }));
  fireEvent.click(choices.getByRole('checkbox', { name: 'حذف «استعلام محرمانهٔ قیمت»' }));
  fireEvent.click(previewSelected);

  const group = screen.getByRole('group', impact);
  const removed = within(group).getByText(
    'گزینه‌هایی که با اجرای طرح حذف می‌شوند',
  ).nextElementSibling;
  expect(removed).toHaveTextContent('تجمیع نیازهای خرید');
  expect(removed).toHaveTextContent('استعلام‌های خرید');
  expect(removed).not.toHaveTextContent(/سفارش‌ها|بازار|کیف پول/);
  expect(group).toHaveTextContent('کیف پول (سرویس مالی با سفارش مستقیم قطعات)');
  expect(group).not.toHaveTextContent(/دعوت‌نامه‌های استعلام قیمت|انبار/);
  expect(screen.getByRole('checkbox', rfq)).toBeChecked();
  expect(screen.queryByRole('button', download)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'تأیید حذف از پیش‌نویس' }));
  expect(screen.getByRole('button', download)).toBeInTheDocument();
  expect(jest.mocked(ReviewedPlanDownload).mock.lastCall?.[0].contents).toEqual(
    JSON.stringify({ format: 'province-change-v1', source, modules: ['parts'] }),
  );
  expect(provincePageEnabled('/rfqs')).toBe(true);
});

it('checks removal-only evidence against the current province and revalidates the edited export', async () => {
  openPlanner(navigation(['ORGANIZATION_ADMIN'], ['SYSTEM_ADMIN']));
  await compareDestination(profile.provinceId);
  const reference = await screen.findByRole('group', fileImpact);
  expect(reference).toHaveTextContent('سفارش‌ها');
  expect(reference).toHaveTextContent('کیف پول (سرویس مالی با استعلام محرمانهٔ قیمت)');
  expect(screen.getByRole('checkbox', parts)).toBeChecked();
  expect(screen.queryByRole('button', download)).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', parts));
  const reverse = { name: 'دریافت فایل طرح بازگشت' };
  expect(screen.getByRole('link', reverse)).toBeInTheDocument();
  const draft = within(screen.getByRole('group', impact));
  expect(draft.getByRole('button', keepParts)).toBeInTheDocument();
  fireEvent.click(draft.getByRole('button', keepParts));
  expect(screen.getByRole('checkbox', parts)).toBeChecked();
  expect(screen.queryByRole('group', impact)).toBeNull();
  expect(screen.queryByRole('link', reverse)).toBeNull();
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(screen.getByRole('group', fileImpact)).toHaveTextContent('سفارش‌ها');

  fireEvent.click(screen.getByRole('button', { name: 'لغو افزودن ماژول' }));
  expect(screen.getByRole('link', reverse)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('checkbox', { name: 'پاداش‌ها' }));
  fireEvent.click(screen.getByRole('button', keepParts));
  expect(screen.getByRole('group', impact)).not.toHaveTextContent('سفارش‌ها');
  expect(screen.queryByRole('link', reverse)).toBeNull();
  expect(screen.getByRole('button', download)).not.toHaveAttribute('href');
  expect(jest.mocked(ReviewedPlanDownload).mock.lastCall?.[0].contents).toEqual(
    JSON.stringify({
      format: 'province-change-v1',
      source,
      modules: ['parts', 'procurement', 'rewards', 'rfq'],
    }),
  );
  expect(provinceProfile().modules).toEqual(profile.modules);
  expect(provincePageEnabled('/orders')).toBe(true);
  expect(provincePageEnabled('/wallet')).toBe(true);
});

it('rejects a matching destination digest from another province without revealing the profile', async () => {
  openPlanner();
  await compareDestination('foreign-province');
  expect(await screen.findByText(/نمایهٔ مقصد معتبر نیست/)).toBeInTheDocument();
  expect(screen.queryByRole('group', fileImpact)).toBeNull();
  expect(screen.queryByRole('button', keepParts)).toBeNull();
  expect(screen.getByRole('checkbox', parts)).toBeChecked();
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(document.body).not.toHaveTextContent('foreign-province');
  expect(provinceProfile().modules).toEqual(profile.modules);
});

it('keeps the affected parts workflow in the replacement preview until explicit acceptance', async () => {
  openPlanner();
  const review = choosePlan(['procurement']);
  fireEvent.click(
    await review.findByRole('button', {
      name: 'حفظ «سفارش مستقیم قطعات» در پیش‌نمایش جایگزینی',
    }),
  );
  expect(review.getByRole('checkbox', { name: 'حفظ سفارش مستقیم قطعات' })).toBeChecked();
  expect(review.getByRole('group', impact)).not.toHaveTextContent('سفارش‌ها');
  expect(review.getByRole('group', impact)).toHaveTextContent('استعلام‌های خرید');
  expect(review.getByRole('group', impact)).toHaveTextContent(
    'کیف پول (سرویس مالی با سفارش مستقیم قطعات)',
  );
  expect(screen.getByRole('checkbox', rfq)).toBeChecked();
  expect(screen.queryByRole('button', download)).toBeNull();
  fireEvent.click(review.getByRole('button', { name: 'جایگزینی پیش‌نویس' }));
  expect(screen.getByRole('checkbox', parts)).toBeChecked();
  expect(screen.getByRole('checkbox', rfq)).not.toBeChecked();
  expect(screen.getByRole('button', download)).toBeInTheDocument();
});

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
  expect(screen.queryByRole('button', { name: 'دریافت فایل طرح' })).toBeNull();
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
  async function reviewReplacement(): Promise<ReturnType<typeof within>> {
    openFreshPlanner();
    expect(screen.queryByRole('button', preview)).toBeNull();
    const review = choosePlan(['procurement']);
    fireEvent.click(await review.findByRole('button', { name: 'انتخاب ماژول‌های فعلی برای حفظ' }));
    return review;
  }

  const retainParts = { name: 'حفظ سفارش مستقیم قطعات' };
  const buyer = navigation(['PROCUREMENT_USER']);
  expect(buyer.some(({ href }) => href.includes('view=buyer'))).toBe(true);
  const projected = ProvinceConfiguration({ navigation: buyer }).props as { navigation: unknown };
  expect(JSON.stringify(projected.navigation)).not.toMatch(/href|destination|ORG-A|ctx|view=|\//);
  const { rerender } = render(<ProvinceConfiguration navigation={buyer} />);
  let review = await reviewReplacement();
  expect(review.getByRole('group', impact)).toHaveTextContent('کیف پول');
  fireEvent.click(review.getByRole('checkbox', retainParts));
  const selected = review.getByRole('group', impact);
  expect(selected).toHaveTextContent('استعلام‌های خرید');
  expect(selected).not.toHaveTextContent(/سفارش‌ها|تجمیع نیازهای خرید|دعوت‌نامه‌های استعلام قیمت/);
  expect(selected).toHaveTextContent('کیف پول (سرویس مالی با سفارش مستقیم قطعات)');
  expect(screen.getByRole('checkbox', rfq)).toBeChecked();
  rerender(<ProvinceConfiguration navigation={navigation(['SUPPLIER'])} />);
  review = await reviewReplacement();
  fireEvent.click(review.getByRole('checkbox', retainParts));
  expect(review.getByRole('group', impact)).toHaveTextContent('دعوت‌نامه‌های استعلام قیمت');
  expect(review.getByRole('group', impact)).not.toHaveTextContent('استعلام‌های خرید');
  rerender(<ProvinceConfiguration navigation={navigation([], ['SYSTEM_ADMIN'], null)} />);
  review = await reviewReplacement();
  fireEvent.click(review.getByRole('checkbox', retainParts));
  expect(review.getByRole('group', impact)).toHaveTextContent('هیچ گزینه‌ای');
  expect(review.getByRole('group', impact)).not.toHaveTextContent(
    /دعوت‌نامه|کیف پول|استعلام‌های خرید/,
  );
});

it('reports grouped demand removals and skips modules with no eligible menu entry', () => {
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
  fireEvent.click(
    within(group).getByRole('button', {
      name: 'پیش‌نمایش حفظ «استعلام محرمانهٔ قیمت» در پیش‌نویس',
    }),
  );
  expect(screen.queryByRole('button', download)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'افزودن ماژول و پیش‌نیازها به پیش‌نویس' }));
  expect(screen.getByRole('checkbox', rfq)).toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' })).toBeChecked();
  expect(screen.getByRole('group', impact)).toHaveTextContent('هیچ گزینه‌ای');
  expect(screen.getByRole('button', download)).toBeInTheDocument();
});

it('keeps hidden financial links and invalid drafts out of the preview', () => {
  process.env.WEB_ECONOMIC_NAV_AVAILABLE = 'false';
  const { rerender } = openPlanner();
  fireEvent.click(screen.getByRole('checkbox', parts));
  expect(screen.getByRole('group', impact)).toHaveTextContent('سفارش‌ها');
  expect(screen.getByRole('group', impact)).not.toHaveTextContent(/کیف پول|تسویه‌ها/);
  rerender(<ProvinceConfiguration navigation={navigation(['AUDITOR', 'PROCUREMENT_USER'])} />);
  openFreshPlanner();
  expect(screen.getByRole('checkbox', parts)).toBeChecked();
  fireEvent.click(screen.getByRole('checkbox', parts));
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
