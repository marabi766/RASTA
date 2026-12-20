import { render, screen } from '@testing-library/react';
import { axe } from 'jest-axe';

import { FleetInsightsScreen } from './FleetInsightsScreen';
import type { FleetInsights, FleetInsightsRange } from '@/server/fleet-insights';

const RANGE: FleetInsightsRange = {
  kind: 'OK',
  calendar: { start: '2026-11-13', end: '2026-11-18' },
  window: { from: '2026-11-12T20:30:00.000Z', to: '2026-11-18T20:30:00.000Z' },
};
const CONTEXT = 'current-tenant';
it('associates the two date labels with distinct controls', () => {
  render(<FleetInsightsScreen context={CONTEXT} range={RANGE} result={null} />);
  expect(screen.getByLabelText('از تاریخ')).toHaveAttribute('id', 'fleet-start');
  expect(screen.getByLabelText('تا تاریخ')).toHaveAttribute('id', 'fleet-end');
});

const DATA: FleetInsights = {
  organizationId: 'ORG_1',
  ...RANGE.window,
  earliestCompletionAt: '2026-11-14T08:00:00.000Z',
  maintenance: { completed: [] },
};

it('reports a lack of received records rather than a zero count', () => {
  render(
    <FleetInsightsScreen
      context={CONTEXT}
      range={RANGE}
      result={{ kind: 'OK', data: { ...DATA, earliestCompletionAt: null } }}
    />,
  );
  expect(screen.getByText('هنوز داده‌ای برای تحلیل دریافت نشده است')).toBeInTheDocument();
  expect(screen.queryByText('کار تکمیل‌شده')).not.toBeInTheDocument();
});

it('distinguishes a range before coverage from an empty range within received data', () => {
  const { rerender } = render(
    <FleetInsightsScreen
      context={CONTEXT}
      range={RANGE}
      result={{ kind: 'OK', data: { ...DATA, earliestCompletionAt: '2026-11-20T00:00:00Z' } }}
    />,
  );
  expect(screen.getByText('این بازه پیش از نخستین رکورد دریافت‌شده است')).toBeInTheDocument();
  rerender(
    <FleetInsightsScreen context={CONTEXT} range={RANGE} result={{ kind: 'OK', data: DATA }} />,
  );
  expect(
    screen.getByText('در داده‌های دریافت‌شده رکوردی برای این بازه پیدا نشد'),
  ).toBeInTheDocument();
});

it('renders only evidence received, exact separate currencies, and unknown downtime', async () => {
  const { container } = render(
    <main>
      <FleetInsightsScreen
        context={CONTEXT}
        range={RANGE}
        result={{
          kind: 'OK',
          data: {
            ...DATA,
            maintenance: {
              completed: [
                {
                  type: 'PREVENTIVE',
                  count: 2,
                  downtime: { knownCount: 0, totalMinutes: '0' },
                  cost: [
                    { currency: 'IRR', amountMinor: '10000000000000027' },
                    { currency: 'USD', amountMinor: '1234' },
                  ],
                },
              ],
            },
          },
        }}
      />
    </main>,
  );
  expect(screen.getByRole('heading', { name: 'پیشگیرانه' })).toBeInTheDocument();
  expect(screen.getByText('۱۰٬۰۰۰٬۰۰۰٬۰۰۰٬۰۰۰٬۰۲۷ ریال')).toBeInTheDocument();
  expect(screen.getByText('USD')).toBeInTheDocument();
  expect(screen.getAllByText('نامشخص')).toHaveLength(2);
  expect(screen.getByText(/بخش آغازین بازه پیش از این تاریخ است/)).toBeInTheDocument();
  expect(await axe(container)).toHaveNoViolations();
});

it('keeps the retry link in the current organization and date context', () => {
  render(
    <FleetInsightsScreen
      context={CONTEXT}
      range={RANGE}
      result={{ kind: 'UNAVAILABLE', status: 503, correlationId: 'support-code' }}
    />,
  );
  expect(screen.getByText('support-code')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'تلاش دوباره' })).toHaveAttribute(
    'href',
    '/fleet-insights?start=2026-11-13&end=2026-11-18&ctx=current-tenant',
  );
});
