import { fireEvent, render, screen } from '@testing-library/react';
import { DiscoveryScreen } from './DiscoveryScreen';

const mockRefresh = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mockRefresh }) }));

it.each([
  ['aggregations', 'خریدهای تجمیعی', /پنجره تجمیعی یافت نشد/],
  ['buyer', 'استعلام‌های سازمان', /استعلامی یافت نشد/],
  ['supplier', 'دعوت‌های تأمین‌کننده', /دعوت‌نامه‌ای برای سازمان فعال یافت نشد/],
] as const)('identifies the active %s list even when empty', (view, name, message) => {
  render(
    <DiscoveryScreen
      views={['aggregations', 'buyer', 'supplier']}
      view={view}
      context="tenant-tag"
      result={{ kind: 'OK', data: { items: [], nextCursor: null } }}
    />,
  );
  expect(screen.getByRole('link', { current: 'page' }).textContent).toBe(name);
  expect(screen.getByRole('heading', { name })).toBeTruthy();
  expect(screen.getByText(message)).toBeTruthy();
  if (view === 'aggregations') expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('link', { name: 'صفحه بعد' })).toBeNull();
});

it.each([
  ['buyer', 'EVALUATED', 'PUBLISHED'],
  ['supplier', 'PUBLISHED', 'EVALUATED'],
] as const)(
  'keeps the %s status across pages and resets the cursor on edits',
  (view, status, changed) => {
    const context = 'tenant-tag';
    const queue = `/procurement/discovery?view=${view}&status=${status}`;
    const page = (cursor?: string): React.JSX.Element => (
      <DiscoveryScreen
        views={['aggregations', 'buyer', 'supplier']}
        view={view}
        context={context}
        status={status}
        cursor={cursor}
        result={{
          kind: 'OK',
          data: {
            items: [
              {
                id: cursor ? 'RFQ-10' : 'RFQ-11',
                organizationId: view === 'buyer' ? 'ORG-A' : 'ORG-B',
                aggregationId: null,
                buyerFields: false,
                productId: 'P1',
                status,
                totalQuantity: 3,
                issuedAt: '2026-12-16T08:00:00.000Z',
                quotationClosingAt: '2026-12-20T08:00:00.000Z',
              },
            ],
            nextCursor: cursor ? null : 'RFQ-11',
          },
        }}
      />
    );
    const select = (): HTMLSelectElement => screen.getByRole('combobox', { name: 'وضعیت استعلام' });
    const { rerender } = render(page());
    const side = view === 'buyer' ? 'BUYER' : 'SUPPLIER';
    expect(screen.getByRole('link', { name: /RFQ-11/ }).getAttribute('href')).toBe(
      `/procurement/discovery/RFQ-11?side=${side}&status=${status}&ctx=${context}`,
    );
    expect(select().value).toBe(status);
    expect(screen.getByRole('link', { name: 'صفحه بعد' }).getAttribute('href')).toBe(
      `${queue}&cursor=RFQ-11&ctx=${context}`,
    );
    fireEvent.change(select(), { target: { value: changed } });
    rerender(page('RFQ-11'));
    expect(screen.getByRole('link', { name: /RFQ-10/ }).getAttribute('href')).toBe(
      `/procurement/discovery/RFQ-10?side=${side}&status=${status}&cursor=RFQ-11&ctx=${context}`,
    );
    expect(select().value).toBe(status);
    expect(screen.queryByRole('link', { name: 'صفحه بعد' })).toBeNull();
    expect(screen.getByRole('link', { name: 'از ابتدای فهرست' }).getAttribute('href')).toBe(
      `${queue}&ctx=${context}`,
    );
    expect(screen.getByRole('link', { name: 'خریدهای تجمیعی' }).getAttribute('href')).toBe(
      '/procurement/discovery?view=aggregations&ctx=tenant-tag',
    );
    const form = screen.getByRole<HTMLFormElement>('form', { name: 'پالایش استعلام‌ها' });
    expect(form.method).toBe('get');
    expect(form.getAttribute('action')).toBe('/procurement/discovery');
    for (const value of [changed, '']) {
      fireEvent.change(select(), { target: { value } });
      expect(Object.fromEntries(new FormData(form))).toEqual({ ctx: context, view, status: value });
    }
  },
);

it('keeps the supplier path focusable and isolates long codes and precise Tehran deadlines', () => {
  const product = 'P'.repeat(120);
  const deadline = '2026-09-18T21:30:01.005Z';
  render(
    <DiscoveryScreen
      views={['aggregations', 'buyer', 'supplier']}
      view="supplier"
      context="tenant-tag"
      cursor="old"
      result={{
        kind: 'OK',
        data: {
          items: [
            {
              id: 'RFQ-7',
              organizationId: 'ORG-A',
              productId: product + '\u202e',
              buyerFields: false,
              aggregationId: 'AGG-private',
              status: 'PUBLISHED',
              totalQuantity: 2147483647,
              issuedAt: '2026-09-17T00:00:00.000Z',
              quotationClosingAt: deadline,
            },
          ],
          nextCursor: 'next',
        },
      }}
    />,
  );
  const row = screen.getByRole('listitem');
  expect(row.classList.contains('wrap-anywhere')).toBe(true);
  expect(screen.getByText(product).closest('bdi')?.dir).toBe('auto');
  expect(row.textContent).toContain('۲٬۱۴۷٬۴۸۳٬۶۴۷');
  expect(row.innerHTML).not.toContain('AGG-private');
  expect(screen.getByText(/به وقت تهران/)).toBeTruthy();
  const time = screen.getByText('۱۴۰۵/۰۶/۲۸ ۰۱:۰۰:۰۱.۰۰۵');
  expect(time.dir).toBe('ltr');
  expect(time.getAttribute('datetime')).toBe(deadline);
  const links = screen.getAllByRole('link');
  expect(links.slice(3).map((link) => link.getAttribute('href'))).toEqual([
    '/procurement/discovery/RFQ-7?side=SUPPLIER&cursor=old&ctx=tenant-tag',
    '/procurement/discovery?view=supplier&cursor=next&ctx=tenant-tag',
    '/procurement/discovery?view=supplier&ctx=tenant-tag',
  ]);
  for (const link of links) {
    expect(link.tabIndex).toBe(0);
    link.focus();
    expect(document.activeElement).toBe(link);
  }
});

it('retries a failed read in place with a native button', () => {
  render(
    <DiscoveryScreen
      views={['aggregations', 'buyer', 'supplier']}
      view="buyer"
      context="tenant-tag"
      result={{ kind: 'UNAVAILABLE', status: 503, correlationId: 'trace-1' }}
    />,
  );
  expect(screen.getByText('trace-1')).toBeTruthy();
  const retry = screen.getByRole('button', { name: 'تلاش دوباره' });
  expect(retry.getAttribute('type')).toBe('button');
  retry.focus();
  expect(document.activeElement).toBe(retry);
  fireEvent.click(retry);
  expect(mockRefresh).toHaveBeenCalledTimes(1);
});

it('offers the next page when an empty page has a cursor', () => {
  render(
    <DiscoveryScreen
      views={['aggregations', 'buyer', 'supplier']}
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
  render(
    <DiscoveryScreen
      views={['aggregations', 'buyer', 'supplier']}
      view="supplier"
      context="tenant-tag"
      result={{ kind: 'FORBIDDEN' }}
    />,
  );
  expect(screen.getByText(/برای نقش شما در دسترس نیست/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByText(/یافت نشد/)).toBeNull();
});
it('links an aggregation to its RFQ with buyer context', () => {
  render(
    <DiscoveryScreen
      views={['aggregations', 'buyer', 'supplier']}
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
  expect(screen.getByRole('link', { name: 'مشاهده استعلام R' }).getAttribute('href')).toContain(
    '/procurement/discovery/R?side=BUYER&ctx=tenant-tag',
  );
});
