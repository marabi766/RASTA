/** @jest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { readApproverInbox } from '@/server/rfq-approver-inbox';
import ApprovalsPage from './page';

jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/ui', () => ({ ...jest.requireActual('@/ui'), TopBar: () => null }));
jest.mock('./actions', () => ({ submitReview: jest.fn() }));
jest.mock('@/server/current-session', () => ({ currentSession: async () => ({}) }));
jest.mock('@/server/rfq-capability', () => ({ rfqEnabled: () => true }));
jest.mock('@/server/session-organization', () => ({
  actingScope: () => 'scope',
  sessionAuthority: () => ({ organizationId: 'ORG-A' }),
}));
jest.mock('@/server/page-context', () => ({
  pageParamsWithContext: async (_session: unknown, params: Promise<unknown>) => ({
    kind: 'valid',
    params: await params,
  }),
}));
jest.mock('@/server/rfq-approver-inbox', () => ({
  approverInboxHref: () => '/procurement/discovery/approvals?ctx=scope',
  readApproverInbox: jest.fn(),
}));

const inbox = '/procurement/discovery/approvals';
const first = inbox + '?ctx=scope';
const next = inbox + '?cursor=position&ctx=scope';
const rows = ['ORG-EAST', 'ORG-WEST', 'ORG-WEST'].map((organizationId, index) => ({
  approvalId: 'POA_' + (index === 2 ? '2' : '1').repeat(26),
  currentStepOrder: 1,
  refreshHref: inbox + '?refresh=sealed' + index + '&ctx=scope',
  terms: {
    organizationId,
    rfqId: 'RFQ_' + (index === 2 ? '3' : '1').repeat(26),
    rfqVersion: 1,
    supplierOrganizationId: 'ORG-SUPPLIER',
    quotationId: 'QOT_' + '2'.repeat(26),
    revision: 1,
    quantity: 1,
    rank: 1,
    tied: false,
    unitPriceMinor: '100',
    amountMinor: '100',
    matrixDigest: 'a'.repeat(64),
    justification: null,
  },
}));

async function page(href: string): Promise<React.JSX.Element> {
  const params = new URL(href, window.location.href).searchParams;
  jest.mocked(readApproverInbox).mockResolvedValueOnce({
    kind: 'OK',
    first: href === first,
    items: href === first ? rows : [rows[2]!],
    nextHref: href === first ? next : null,
  });
  return ApprovalsPage({ searchParams: Promise.resolve(Object.fromEntries(params)) });
}

function refreshLinks(): (string | null)[] {
  return screen
    .queryAllByRole('link', { name: 'به‌روزرسانی این گام' })
    .map((link) => link.getAttribute('href'));
}

it('keeps distinct buyer refresh links for identical RFQ and approval IDs and clears both fields', async () => {
  render(await page(first));
  const buyer = screen.getByRole('searchbox', { name: 'شناسهٔ سازمان خریدار' });
  const rfq = screen.getByRole('searchbox', { name: 'شناسهٔ استعلام' });
  expect(buyer.closest('form')).toBeNull();
  expect(rfq.closest('form')).toBeNull();
  fireEvent.change(rfq, { target: { value: ' rfq_۱۱ ' } });
  expect(refreshLinks()).toEqual([rows[0]!.refreshHref, rows[1]!.refreshHref]);
  fireEvent.change(buyer, { target: { value: 'west' } });
  expect(screen.getByRole('status').textContent).toContain('۱ از ۳');
  expect(screen.queryByText('ORG-EAST')).toBeNull();
  expect(screen.getByText('ORG-WEST')).toBeTruthy();
  expect(refreshLinks()).toEqual([rows[1]!.refreshHref]);

  fireEvent.click(screen.getByRole('button', { name: 'پاک کردن فیلترها' }));
  expect(document.activeElement).toBe(buyer);
  expect(screen.getAllByDisplayValue('')).toEqual([buyer, rfq]);
  expect(refreshLinks()).toEqual(rows.map(({ refreshHref }) => refreshHref));
});

it('keeps navigation independent of empty results and resets filters on each page', async () => {
  const { rerender } = render(await page(first));
  const before = window.location.href;
  fireEvent.change(screen.getByRole('searchbox', { name: /خریدار/ }), {
    target: { value: 'ORG-SUPPLIER' },
  });
  expect(screen.getByRole('status').textContent).toContain(
    'در این صفحه گامی با این مشخصات پیدا نشد',
  );
  expect(refreshLinks()).toEqual([]);
  expect(window.location.href).toBe(before);
  const forward = screen.getByRole('link', { name: 'صفحه بعد' }).getAttribute('href');
  expect(forward).toBe(next);
  rerender(await page(forward!));
  expect(refreshLinks()).toEqual([rows[2]!.refreshHref]);
  fireEvent.change(screen.getByRole('searchbox', { name: /استعلام/ }), {
    target: { value: 'RFQ_77' },
  });
  expect(refreshLinks()).toEqual([]);
  const back = screen.getByRole('link', { name: 'صفحه اول' }).getAttribute('href');
  expect(back).toBe(first);
  rerender(await page(back!));
  expect(refreshLinks()).toEqual(rows.map(({ refreshHref }) => refreshHref));
});
