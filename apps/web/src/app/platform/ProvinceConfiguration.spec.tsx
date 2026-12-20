import {
  EnvValidationError,
  loadProvinceProfile,
  parseProvinceProfile,
  PROVINCE_MODULE_REGISTRY,
} from '@rasta/config';
import { render, screen } from '@testing-library/react';

import { provinceProfile } from '@/server/province';

import { ProvinceConfiguration } from './ProvinceConfiguration';

jest.mock('@/server/province', () => ({ provinceProfile: jest.fn() }));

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
