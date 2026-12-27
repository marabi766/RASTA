import { render, screen } from '@testing-library/react';
import { axe } from 'jest-axe';
import type { SupplierDetail, SupplierPerformance } from '@/server/suppliers';
import { PerformancePanel } from './PerformancePanel';
const supplier: SupplierDetail = {
  id: 'SUP_1',
  organizationId: 'ORG_OWNER',
  displayName: 'البرز',
  status: 'ACTIVE',
  capabilities: [],
  qualifiedFor: [],
  registeredAt: '2026-05-01T00:00:00Z',
  qualifications: [],
  suspensions: [],
};
const score: SupplierPerformance = {
  supplierId: supplier.id,
  organizationId: supplier.organizationId,
  status: 'MEASURED',
  score: '92.40',
  formulaVersion: 2,
  windowStart: '2026-01-01T00:00:00.000Z',
  windowEnd: '2026-02-01T00:00:00.000Z',
  calculatedAt: '2026-02-01T00:00:00.000Z',
  eligibleSampleCount: 12,
  coverageBp: 8500,
  components: [
    {
      component: 'ON_TIME',
      configuredWeightBp: 8500,
      effectiveWeightBp: 10000,
      componentScoreCentis: 9240,
      sampleCount: 12,
    },
    {
      component: 'QUALITY',
      configuredWeightBp: 1500,
      effectiveWeightBp: null,
      componentScoreCentis: null,
      sampleCount: 0,
    },
  ],
};
it('shows the assessed window, finite coverage, and absent quality separately', async () => {
  const { container } = render(
    <PerformancePanel supplier={supplier} result={{ kind: 'OK', data: score }} />,
  );
  expect(screen.getByText(/پوشش شاخص‌ها ۸۵٪/)).toBeInTheDocument();
  expect(screen.getByText('بدون داده')).toBeInTheDocument();
  expect(screen.getAllByText('۹۲٫۴۰')).toHaveLength(2);
  expect(screen.getByRole('progressbar', { name: 'تحویل به‌موقع' })).toHaveAttribute(
    'value',
    '92.4',
  );
  expect(screen.getByText(/۱۲ سفارش واجد شرایط/)).toBeInTheDocument();
  expect(await axe(container)).toHaveNoViolations();
});
it('never renders another record or organization score', () => {
  const { rerender } = render(
    <PerformancePanel
      supplier={{ ...supplier, id: 'SUP_2' }}
      result={{ kind: 'OK', data: score }}
    />,
  );
  expect(screen.queryByText('۹۲٫۴۰')).toBeNull();
  rerender(
    <PerformancePanel
      supplier={{ ...supplier, organizationId: 'ORG_X' }}
      result={{ kind: 'OK', data: score }}
    />,
  );
  expect(screen.queryByRole('progressbar')).toBeNull();
});

const unavailable = {
  supplierId: supplier.id,
  organizationId: supplier.organizationId,
  status: 'UNAVAILABLE',
} as const;
const belowCoverage = {
  ...unavailable,
  reason: 'INSUFFICIENT_COVERAGE',
  eligibleSampleCount: 8,
  minSampleCount: 6,
  coverageBp: 7499,
  minCoverageBp: 7500,
} as const;

it.each([
  {
    data: {
      ...belowCoverage,
      reason: 'INSUFFICIENT_DATA',
      eligibleSampleCount: 2,
      minSampleCount: 7,
      coverageBp: 10000,
      minCoverageBp: 8325,
    },
    message: /تعداد سفارش‌های واجد شرایط.*کافی نیست/,
    orders: '۲ سفارش · حداقل لازم ۷ سفارش',
    coverage: '۱۰۰٪ · حداقل لازم ۸۳٫۲۵٪',
  },
  {
    data: { ...belowCoverage, reason: 'INSUFFICIENT_DATA', eligibleSampleCount: 0, coverageBp: 0 },
    message: /تعداد سفارش‌های واجد شرایط.*کافی نیست/,
    orders: '۰ سفارش · حداقل لازم ۶ سفارش',
    coverage: '۰٪ · حداقل لازم ۷۵٪',
  },
  {
    data: belowCoverage,
    message: /اطلاعات موجود برای ارزیابی شاخص‌ها/,
    orders: '۸ سفارش · حداقل لازم ۶ سفارش',
    coverage: '۷۴٫۹۹٪ · حداقل لازم ۷۵٪',
  },
  {
    data: { ...belowCoverage, eligibleSampleCount: 6, coverageBp: 0, minCoverageBp: 0 },
    message: /اطلاعات موجود برای ارزیابی شاخص‌ها/,
    orders: '۶ سفارش · حداقل لازم ۶ سفارش',
    coverage: '۰٪ · حداقل لازم ۰٪',
  },
] as const)(
  'shows observations without a score for $data.reason with $data.eligibleSampleCount orders',
  async ({ data, message, orders, coverage }) => {
    const { container } = render(
      <PerformancePanel supplier={supplier} result={{ kind: 'OK', data }} />,
    );
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.getByText('سفارش‌های واجد شرایط')).toBeInTheDocument();
    expect(screen.getByText('پوشش شاخص‌ها')).toBeInTheDocument();
    const definitions = screen.getAllByRole('definition');
    expect(definitions).toHaveLength(2);
    expect(definitions[0]).toHaveTextContent(orders);
    expect(definitions[1]).toHaveTextContent(coverage);
    expect(container).not.toHaveTextContent(/امتیاز کل|نسخهٔ فرمول|بدون داده/);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  },
);

it.each([
  ['INSUFFICIENT_DATA', /تعداد سفارش‌های واجد شرایط.*کافی نیست/],
  ['INSUFFICIENT_COVERAGE', /اطلاعات موجود برای ارزیابی شاخص‌ها/],
  ['NO_ACTIVE_FORMULA', /هنوز فرمول/],
  ['INCOMPATIBLE_FORMULA', /فرمول امتیازدهی نیاز به بررسی/],
  ['INCOMPATIBLE_EVIDENCE', /سوابق سفارش‌ها.*سازگار نیستند/],
] as const)('keeps %s reason-only when no observations were supplied', (reason, message) => {
  const { container } = render(
    <PerformancePanel
      supplier={supplier}
      result={{ kind: 'OK', data: { ...unavailable, reason } }}
    />,
  );
  expect(screen.getByText(message)).toBeInTheDocument();
  expect(container).not.toHaveTextContent(/[۰-۹0-9٪]|حداقل|پوشش شاخص‌ها|undefined|NaN/);
  expect(screen.queryByRole('progressbar')).toBeNull();
});

it.each([
  {
    data: { ...unavailable, reason: 'INSUFFICIENT_DATA', minSampleCount: 6 },
    message: /تعداد سفارش‌های واجد شرایط/,
  },
  {
    data: { ...belowCoverage, reason: 'INCOMPATIBLE_EVIDENCE' },
    message: /سوابق سفارش‌ها.*سازگار نیستند/,
  },
] as const)('omits incomplete or unrelated observations for $data.reason', ({ data, message }) => {
  const { container } = render(
    <PerformancePanel supplier={supplier} result={{ kind: 'OK', data }} />,
  );
  expect(screen.getByText(message)).toBeInTheDocument();
  expect(screen.queryByRole('definition')).toBeNull();
  expect(container).not.toHaveTextContent(/[۰-۹0-9٪]|حداقل|undefined|NaN/);
});

it.each([{ supplierId: 'SUP_OTHER' }, { organizationId: 'ORG_OTHER' }])(
  'withholds the reason and observations for a mismatched identity %j',
  (identity) => {
    const { container } = render(
      <PerformancePanel
        supplier={supplier}
        result={{ kind: 'OK', data: { ...belowCoverage, ...identity } }}
      />,
    );
    expect(screen.getByText(/در دسترس نیست/)).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/[۰-۹0-9٪]|شاخص‌ها|سفارش|حداقل/);
    expect(screen.queryByRole('progressbar')).toBeNull();
  },
);
