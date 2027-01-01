import { createHash } from 'node:crypto';
import {
  EnvValidationError,
  loadProvinceProfile,
  parseProvinceProfile,
  PROVINCE_MODULE_REGISTRY,
} from '@rasta/config';
import { fireEvent, render, screen, within } from '@testing-library/react';

import { prospectivePortalNavigation } from '@/app/PortalSidebar';
import { currentSession } from '@/server/current-session';
import { callGateway } from '@/server/gateway';
import { provinceProfile } from '@/server/province';
import { canActAsSupplier, canRegisterSupplier, supplierActor } from '@/server/supplier-commands';
import { actingAccessToken, pinnedTokens } from '@/test/session-token';

import PlatformPage from './page';
import { ProvinceConfiguration } from './ProvinceConfiguration';
import { ReviewedPlanDownload } from './ReviewedPlanDownload';

jest.mock('./ReviewedPlanDownload', () =>
  jest.requireActual('./__mocks__/ReviewedPlanDownload.mock'),
);

jest.mock('@/app/PortalSidebar', () => ({
  PortalSidebar: () => null,
  prospectivePortalNavigation: jest.fn(),
  visiblePortalNavigation: jest.fn(() => []),
}));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => {
  const key = jest.requireActual<typeof import('node:crypto')>('node:crypto').randomBytes(32);
  return { webServerEnv: () => ({ WEB_SESSION_SECRET: key.toString('hex') }) };
});
jest.mock('@/server/gateway', () => ({ callGateway: jest.fn() }));
jest.mock('@/server/province-overview', () => ({
  fetchProvinceAdministration: async () => ({ board: null, canViewConfiguration: true }),
}));
jest.mock('@/server/province', () => ({
  ...jest.requireActual<typeof import('@/server/province')>('@/server/province'),
  provinceProfile: jest.fn(),
}));

const provinceId = 'private-test-deployment';

it('shows only proven missing prerequisites for a direct-orders-only profile', () => {
  jest
    .mocked(provinceProfile)
    .mockReturnValue(parseProvinceProfile({ provinceId, modules: ['parts'] }));
  const { container } = render(<ProvinceConfiguration />);
  expect(screen.getAllByRole('listitem')).toHaveLength(
    Object.keys(PROVINCE_MODULE_REGISTRY).length,
  );
  expect(screen.getAllByText('فعال')).toHaveLength(1);
  expect(screen.getByText('فعال').closest('li')).toHaveTextContent('سفارش مستقیم قطعات');
  const rfq = screen.getByText('استعلام محرمانهٔ قیمت').closest('li');
  expect(rfq).toHaveTextContent('غیرفعال');
  expect(rfq).toHaveTextContent('ابتدا تجمیع تقاضاها را فعال کنید');
  expect(screen.getByText('حمل مرجوعی قطعات').closest('li')).toHaveTextContent(
    'ابتدا مدیریت موجودی انبار را فعال کنید',
  );
  expect(screen.getAllByText(/برای فعال‌سازی/)).toHaveLength(2);
  expect(container.innerHTML).not.toMatch(
    /private-test-deployment|RASTA_|provinceId|return-shipments/,
  );
});

it('distinguishes a disabled module from a missing dependency across purchasing groups', () => {
  jest
    .mocked(provinceProfile)
    .mockReturnValue(
      parseProvinceProfile({ provinceId, modules: ['procurement', 'rfq', 'parts', 'inventory'] }),
    );
  render(<ProvinceConfiguration />);
  expect(screen.getAllByText('فعال')).toHaveLength(4);
  expect(screen.getByText('استعلام محرمانهٔ قیمت').closest('li')).not.toHaveTextContent('غیرفعال');
  expect(screen.getByText('حمل مرجوعی قطعات').closest('li')).toHaveTextContent('غیرفعال');
  expect(screen.queryByText(/برای فعال‌سازی/)).not.toBeInTheDocument();
});

it.each([
  ['an absent profile', undefined],
  ['malformed JSON', '{'],
  ['a duplicate supplier provider', JSON.stringify({ provinceId, modules: ['parts', 'parts'] })],
  ['RFQ without grouped demands', JSON.stringify({ provinceId, modules: ['parts', 'rfq'] })],
] as const)('rejects %s before preview', (_, raw) => {
  jest.mocked(callGateway).mockClear();
  jest
    .mocked(provinceProfile)
    .mockImplementation(() =>
      loadProvinceProfile({ NODE_ENV: 'test', RASTA_PROVINCE_PROFILE: raw }),
    );
  expect(() => ProvinceConfiguration()).toThrow(EnvValidationError);
  expect(callGateway).not.toHaveBeenCalled();
});

describe('planner scope within the same province and modules', () => {
  const profile = { provinceId, modules: ['procurement', 'rfq', 'parts', 'inventory'] };
  const buyer = { label: 'استعلام‌های خرید', href: '/procurement/discovery?view=buyer' };
  const orders = { label: 'سفارش‌ها', href: '/orders' };
  const rfq = { name: 'استعلام محرمانهٔ قیمت' };
  const download = { name: 'دریافت فایل طرح' };

  function openPlanner(): void {
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  }

  function proposal(): string {
    expect(screen.getByRole('button', download)).not.toHaveAttribute('href');
    return jest.mocked(ReviewedPlanDownload).mock.lastCall?.[0].contents ?? '';
  }

  function draftWithoutRfq(): string {
    openPlanner();
    fireEvent.click(screen.getByRole('checkbox', rfq));
    return proposal();
  }

  function expectFreshPlanner(): void {
    expect(screen.queryByRole('button', download)).toBeNull();
    openPlanner();
    expect(screen.getByRole('checkbox', rfq)).toBeChecked();
    expect(screen.queryByRole('button', download)).toBeNull();
  }

  function administrator(subject: string, id: string, tokenId = 'initial'): void {
    const organizationId = 'ORG-TEST-A';
    jest.mocked(currentSession).mockResolvedValue({
      subject,
      username: 'same-login',
      organizationId,
      accessToken: actingAccessToken(organizationId, ['ORGANIZATION_ADMIN'], {
        sub: subject,
        jti: tokenId,
        realm_access: { roles: ['SYSTEM_ADMIN'] },
      }),
      accessTokenExpiresAt: 2_000_000_000,
      issuedAt: 1_900_000_000,
      refreshToken: 'test-refresh',
      csrfToken: 'test-csrf',
    });
    jest.mocked(callGateway).mockResolvedValue({
      correlationId: 'test-profile',
      data: { id, username: 'same-login', status: 'ACTIVE' },
    });
  }

  it.each([
    [' ', 'user-a'],
    ['subject-a', ' '],
  ])('withholds the planner without a nonblank operator identity (%#)', async (subject, id) => {
    jest.mocked(prospectivePortalNavigation).mockClear();
    administrator(subject, id);
    render(await PlatformPage());
    expect(screen.queryByRole('button', { name: 'بررسی تغییر ماژول‌ها' })).toBeNull();
    expect(prospectivePortalNavigation).not.toHaveBeenCalled();
  });

  it.each([
    ['subject-b', 'user-b'],
    ['subject-a', 'user-b'],
    ['subject-b', 'user-a'],
  ])(
    'isolates drafts and imported evidence for equally authorized admins (%#)',
    async (subject, id) => {
      jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(profile));
      jest.mocked(prospectivePortalNavigation).mockReturnValue([orders, buyer]);
      administrator('subject-a', 'user-a');
      const { container, rerender } = render(await PlatformPage());
      const original = draftWithoutRfq();
      const modules = ['inventory', 'parts', 'procurement'];
      const targetDigest = createHash('sha256')
        .update(JSON.stringify([provinceId, modules]))
        .digest('hex');
      const evidence = JSON.stringify({
        format: 'province-change-evidence-v1',
        targetDigest,
        modules,
      });
      fireEvent.change(screen.getByLabelText('انتخاب فایل طرح'), {
        target: { files: [new File([evidence], 'private.json', { type: 'application/json' })] },
      });
      const review = { name: 'مقایسهٔ پیش‌نویس با مقصد طرح' };
      expect(await screen.findByRole('region', review)).toHaveTextContent(
        'فهرست ماژول‌های پیش‌نویس با مقصد طرح یکسان است.',
      );

      jest
        .mocked(provinceProfile)
        .mockReturnValue(
          parseProvinceProfile({ ...profile, modules: [...profile.modules].reverse() }),
        );
      jest.mocked(prospectivePortalNavigation).mockReturnValue([buyer, orders]);
      administrator('subject-a', 'user-a', 'refreshed');
      rerender(await PlatformPage());
      expect(screen.getByRole('checkbox', rfq)).not.toBeChecked();
      expect(proposal()).toBe(original);
      expect(screen.getByRole('region', review)).toBeInTheDocument();
      expect(container.innerHTML).not.toMatch(/subject-a|user-a|same-login|private\.json/);

      administrator(subject, id, 'refreshed');
      rerender(await PlatformPage());
      expectFreshPlanner();
      expect(screen.queryByRole('region', review)).toBeNull();
      expect(screen.queryByLabelText('انتخاب نمایهٔ مقصد طرح')).toBeNull();
      expect(screen.queryByRole('button', { name: 'کنار گذاشتن فایل' })).toBeNull();
      fireEvent.click(screen.getByRole('checkbox', rfq));
      expect(proposal()).toBe(original);
    },
  );

  it('keeps the operator scope out of the client props and the exported source', () => {
    jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(profile));
    const first = ProvinceConfiguration({ operatorScope: 'first-operator' });
    const second = ProvinceConfiguration({ operatorScope: 'second-operator' });
    expect(first.key).toMatch(/^[a-f0-9]{64}$/);
    expect(first.key).not.toEqual(second.key);
    expect(first.props).not.toHaveProperty('operatorScope');
    expect(first.props).toHaveProperty(
      'source',
      createHash('sha256')
        .update(JSON.stringify([provinceId, [...profile.modules].sort()]))
        .digest('hex'),
    );
  });

  it('discards the export when buyer access is revoked while orders remain permitted', () => {
    jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(profile));
    const { rerender } = render(<ProvinceConfiguration navigation={[orders, buyer]} />);
    draftWithoutRfq();
    expect(screen.getByRole('group', { name: 'اثر بر فهرست فعلی شما' })).toHaveTextContent(
      buyer.label,
    );

    rerender(<ProvinceConfiguration navigation={[orders]} />);
    expectFreshPlanner();
    fireEvent.click(screen.getByRole('checkbox', rfq));
    expect(screen.getByRole('group', { name: 'اثر بر فهرست فعلی شما' })).not.toHaveTextContent(
      buyer.label,
    );
  });

  it('resets when the same menu label switches from confidential RFQs to grouped demands', () => {
    jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(profile));
    const discovery = { label: 'خرید', href: '/procurement/discovery' };
    const { rerender } = render(
      <ProvinceConfiguration navigation={[{ ...discovery, href: buyer.href }]} />,
    );
    draftWithoutRfq();
    rerender(<ProvinceConfiguration navigation={[discovery]} />);
    expectFreshPlanner();
  });

  it('retains distinct supplier operations across a provider switch without granting authority', () => {
    const modules = ['insurance', 'parts'];
    jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile({ provinceId, modules }));
    jest.mocked(callGateway).mockClear();
    const running = provinceProfile();
    const directory = 'مشاهدهٔ فهرست تأمین‌کنندگان';
    const registration = 'ثبت تأمین‌کننده';
    const receipt = 'پیگیری رسید ثبت تأمین‌کننده';
    const required = [
      directory,
      registration,
      receipt,
      'مشاهدهٔ جزئیات تأمین‌کننده',
      'مشاهدهٔ عملکرد تأمین‌کنندهٔ سازمان خود',
    ];
    function expectOwnerScope(): void {
      const owner = supplierActor(pinnedTokens(actingAccessToken('ORG-A', ['SUPPLIER'])));
      const admin = supplierActor(
        pinnedTokens(
          actingAccessToken('ORG-A', ['OPERATOR'], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
        ),
      );
      const auditor = supplierActor(
        pinnedTokens(actingAccessToken('ORG-A', ['SUPPLIER', 'AUDITOR'])),
      );
      expect(owner && canRegisterSupplier(owner)).toBe(true);
      expect(admin && canRegisterSupplier(admin)).toBe(false);
      expect(auditor && canRegisterSupplier(auditor)).toBe(false);
      expect(owner && canActAsSupplier(owner, 'ORG-A')).toBe(true);
      expect(owner && canActAsSupplier(owner, 'ORG-B')).toBe(false);
      expect(admin && canActAsSupplier(admin, 'ORG-A')).toBe(false);
    }

    expectOwnerScope();
    render(<ProvinceConfiguration />);
    openPlanner();
    expect(screen.getByRole('checkbox', { name: directory })).toHaveAttribute(
      'value',
      'GET /v1/suppliers',
    );
    expect(screen.getByRole('checkbox', { name: registration })).toHaveAttribute(
      'value',
      'POST /v1/suppliers',
    );
    expect(screen.getByRole('checkbox', { name: receipt })).toHaveAttribute(
      'value',
      'POST /v1/suppliers/registrations/lookup',
    );
    for (const name of required) fireEvent.click(screen.getByRole('checkbox', { name }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' }));
    const missing = within(screen.getByRole('alert')).getAllByRole('listitem');
    expect(missing.map((item) => item.textContent?.split(' — ')[0])).toEqual(
      expect.arrayContaining(required),
    );
    expect(missing).toHaveLength(required.length);
    expect(screen.queryByRole('button', download)).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' }));
    const review = screen.getByRole('group', { name: 'اثر طرح بر عملیات استان' });
    expect(review).toHaveAttribute('dir', 'rtl');
    expect(review).toHaveTextContent('مجوز هر کاربر همچنان به نقش و سازمان او بستگی دارد.');
    const retained = within(review).getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
    for (const name of required) {
      expect(retained?.textContent?.split('، ')).toContain(name);
      expect(screen.getByRole('checkbox', { name })).toBeChecked();
    }
    expect(JSON.parse(proposal()).modules).toEqual(['insurance', 'procurement']);
    expect(provinceProfile()).toBe(running);
    expect(running.modules).toEqual(modules);
    expectOwnerScope();
    expect(callGateway).not.toHaveBeenCalled();
  });

  it('previews new insurance operations without granting access or changing the active profile', () => {
    jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(profile));
    jest.mocked(callGateway).mockClear();
    const running = provinceProfile();
    render(<ProvinceConfiguration navigation={[buyer]} />);
    const activeInsurance = screen.getByText('بیمه').closest('li');
    openPlanner();
    fireEvent.click(screen.getByRole('checkbox', { name: 'بیمه' }));
    const review = screen.getByRole('group', { name: 'اثر طرح بر عملیات استان' });
    expect(review).toHaveAttribute('dir', 'rtl');
    expect(review).toHaveTextContent('مجوز هر کاربر همچنان به نقش و سازمان او بستگی دارد.');
    const added = within(review).getByText('عملیاتی که فعال می‌شوند').nextElementSibling;
    const required = within(screen.getByRole('group', { name: 'عملیات ضروری استان' }));
    for (const name of [
      'پیگیری خسارت بیمه',
      'ثبت درخواست خسارت بیمه',
      'مقایسهٔ پیشنهادهای بیمه',
      'شبیه‌سازی خرید و تمدید بیمه‌نامه',
      'بررسی وضعیت صدور بیمه‌نامه',
    ]) {
      expect(added).toHaveTextContent(name);
      expect(required.queryByRole('checkbox', { name })).toBeNull();
    }
    expect(activeInsurance).toHaveTextContent('غیرفعال');
    expect(provinceProfile()).toBe(running);
    expect(running.modules).toEqual(profile.modules);
    expect(callGateway).not.toHaveBeenCalled();
  });

  it('resets on companion removal without changing the canonical plan fingerprint', () => {
    jest.mocked(provinceProfile).mockReturnValue(
      loadProvinceProfile({
        RASTA_PROVINCE_PROFILE: JSON.stringify(profile),
        RASTA_INSTALLED_OPERATIONS_FOR: provinceId,
      }),
    );
    const { rerender } = render(<ProvinceConfiguration navigation={[buyer]} />);
    const insurance = { name: 'بیمه' };
    openPlanner();
    fireEvent.click(screen.getByRole('checkbox', insurance));
    const original = proposal();
    const source = createHash('sha256')
      .update(JSON.stringify([provinceId, [...profile.modules].sort()]))
      .digest('hex');
    expect(JSON.parse(original)).toEqual({
      format: 'province-change-v1',
      source,
      modules: ['insurance', 'inventory', 'parts', 'procurement', 'rfq'],
    });

    jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(profile));
    rerender(<ProvinceConfiguration navigation={[buyer]} />);
    expectFreshPlanner();
    fireEvent.click(screen.getByRole('checkbox', insurance));
    expect(proposal()).toBe(original);
    fireEvent.click(screen.getByRole('checkbox', insurance));
    fireEvent.click(screen.getByRole('checkbox', rfq));
    const standalone = proposal();
    expect(JSON.parse(standalone)).toEqual({
      format: 'province-change-v1',
      source,
      modules: ['inventory', 'parts', 'procurement'],
    });
  });

  it('retains the draft for equivalent modules and permitted navigation', () => {
    jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(profile));
    const { rerender } = render(<ProvinceConfiguration navigation={[orders, buyer]} />);
    const original = draftWithoutRfq();

    jest
      .mocked(provinceProfile)
      .mockReturnValue(
        parseProvinceProfile({ provinceId, modules: [...profile.modules].reverse() }),
      );
    rerender(
      <ProvinceConfiguration
        navigation={[{ ...buyer, href: buyer.href + '&ctx=refreshed' }, { ...orders }]}
      />,
    );
    expect(screen.getByRole('checkbox', rfq)).not.toBeChecked();
    expect(proposal()).toBe(original);
  });
});
