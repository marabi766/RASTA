import { createHash } from 'node:crypto';
import {
  EnvValidationError,
  loadProvinceProfile,
  parseProvinceProfile,
  PROVINCE_MODULE_REGISTRY,
} from '@rasta/config';
import { fireEvent, render, screen } from '@testing-library/react';

import { provinceProfile } from '@/server/province';

import { ProvinceConfiguration } from './ProvinceConfiguration';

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

it('preserves fail-closed validation when deployment configuration is absent', () => {
  jest.mocked(provinceProfile).mockImplementation(() => loadProvinceProfile({ NODE_ENV: 'test' }));
  expect(() => ProvinceConfiguration()).toThrow(EnvValidationError);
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

  function draftWithoutRfq(): string {
    openPlanner();
    fireEvent.click(screen.getByRole('checkbox', rfq));
    return screen.getByRole('link', download).getAttribute('href') ?? '';
  }

  function expectFreshPlanner(): void {
    expect(screen.queryByRole('link', download)).toBeNull();
    openPlanner();
    expect(screen.getByRole('checkbox', rfq)).toBeChecked();
    expect(screen.queryByRole('link', download)).toBeNull();
  }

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

  it('resets on companion removal without changing the canonical plan fingerprint', () => {
    jest.mocked(provinceProfile).mockReturnValue(
      loadProvinceProfile({
        RASTA_PROVINCE_PROFILE: JSON.stringify(profile),
        RASTA_INSTALLED_OPERATIONS_FOR: provinceId,
      }),
    );
    const { rerender } = render(<ProvinceConfiguration navigation={[buyer]} />);
    const href = draftWithoutRfq();
    const source = createHash('sha256')
      .update(JSON.stringify([provinceId, [...profile.modules].sort()]))
      .digest('hex');
    expect(JSON.parse(decodeURIComponent(href.split(',')[1] ?? ''))).toEqual({
      format: 'province-change-v1',
      source,
      modules: ['inventory', 'parts', 'procurement'],
    });

    jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(profile));
    rerender(<ProvinceConfiguration navigation={[buyer]} />);
    expectFreshPlanner();
    fireEvent.click(screen.getByRole('checkbox', rfq));
    expect(screen.getByRole('link', download)).toHaveAttribute('href', href);
  });

  it('retains the draft for equivalent modules and permitted navigation', () => {
    jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(profile));
    const { rerender } = render(<ProvinceConfiguration navigation={[orders, buyer]} />);
    const href = draftWithoutRfq();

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
    expect(screen.getByRole('link', download)).toHaveAttribute('href', href);
  });
});
