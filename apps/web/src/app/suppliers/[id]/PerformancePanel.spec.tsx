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
it('shows why there is no score without a placeholder value', () => {
  render(
    <PerformancePanel
      supplier={supplier}
      result={{
        kind: 'OK',
        data: {
          supplierId: supplier.id,
          organizationId: supplier.organizationId,
          status: 'UNAVAILABLE',
          reason: 'NO_ACTIVE_FORMULA',
        },
      }}
    />,
  );
  expect(screen.getByText(/هنوز فرمول/)).toBeInTheDocument();
  expect(screen.queryByRole('progressbar')).toBeNull();
});
