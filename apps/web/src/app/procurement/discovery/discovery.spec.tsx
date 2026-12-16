import { render, screen } from '@testing-library/react';
import { DiscoveryScreen } from './DiscoveryScreen';
it('offers the next page when an empty page has a cursor', () => {
  render(
    <DiscoveryScreen
      view="buyer"
      context="tenant-tag"
      result={{ kind: 'OK', data: { items: [], nextCursor: 'next' } }}
    />,
  );
  expect(screen.getByText(/ممکن است در صفحه بعد/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'صفحه بعد' }).getAttribute('href')).toContain(
    'ctx=tenant-tag',
  );
});
it('does not present a refusal as an empty list', () => {
  render(<DiscoveryScreen view="supplier" context="tenant-tag" result={{ kind: 'FORBIDDEN' }} />);
  expect(screen.getByText(/برای نقش شما در دسترس نیست/)).toBeTruthy();
});
it('links an aggregation to its RFQ with buyer context', () => {
  render(
    <DiscoveryScreen
      view="aggregations"
      context="tenant-tag"
      result={{
        kind: 'OK',
        data: {
          items: [
            {
              id: 'A',
              organizationId: 'O',
              productId: 'P',
              status: 'RFQ_ISSUED',
              totalQuantity: 3,
              demandCount: 1,
              extensionCount: 0,
              setting: {
                windowHours: 24,
                minQuantity: 3,
                shortfallPolicy: 'EXTEND',
                settingVersion: null,
              },
              openedAt: '2026-12-19T08:00:00.000Z',
              closesAt: '2026-12-20T08:00:00.000Z',
              rfqId: 'R',
            },
          ],
          nextCursor: null,
        },
      }}
    />,
  );
  expect(screen.getByRole('link', { name: 'مشاهده استعلام' }).getAttribute('href')).toContain(
    '/procurement/discovery/R?side=BUYER&ctx=tenant-tag',
  );
});
