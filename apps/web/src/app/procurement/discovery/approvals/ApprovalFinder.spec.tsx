/** @jest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { readApproverInbox } from '@/server/rfq-approver-inbox';
import { submitNextMatch, type MatchResult } from './actions';
import ApprovalsPage from './page';

jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/ui', () => ({ ...jest.requireActual('@/ui'), TopBar: () => null }));
jest.mock('./actions', () => ({ submitReview: jest.fn(), submitNextMatch: jest.fn() }));
jest.mock('@/server/current-session', () => ({
  currentSession: async () => ({ csrfToken: 'csrf' }),
}));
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
    returnHref: null,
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

const find = jest.mocked(submitNextMatch);
beforeEach(() => {
  find.mockReset();
});

const match: MatchResult = {
  kind: 'FOUND',
  nextHref: null,
  matches: [
    {
      buyerId: 'ORG-TARGET',
      rfqId: 'RFQ_77',
      approvalId: 'POA_TEST',
      refreshHref: inbox + '?refresh=sealed&ctx=scope',
    },
  ],
};

it('searches only on click from an empty filtered page and keeps normalized criteria out of links', async () => {
  render(await page(first));
  const before = window.location.href;
  expect(screen.queryByText('یافتن مورد بعدی')).toBeNull();
  fireEvent.change(screen.getByRole('searchbox', { name: /خریدار/ }), {
    target: { value: ' target ' },
  });
  fireEvent.change(screen.getByRole('searchbox', { name: /استعلام/ }), {
    target: { value: 'rfq_۷۷' },
  });
  expect(refreshLinks()).toEqual([]);
  expect(find).not.toHaveBeenCalled();
  find
    .mockResolvedValueOnce({ kind: 'MORE', nextHref: next + '2' })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(match);
  fireEvent.click(screen.getByText('یافتن مورد بعدی'));
  await screen.findByText(/در این سه صفحه/);
  fireEvent.click(screen.getByText('یافتن مورد بعدی'));
  fireEvent.click(await screen.findByText('تلاش دوباره'));
  const detail = await screen.findByRole('link', { name: /مشاهدهٔ درخواست/ });
  expect(detail.getAttribute('href')).toBe(inbox + '?refresh=sealed&ctx=scope');
  expect(find.mock.calls.map(([form]) => Object.fromEntries(form))).toEqual(
    [next, next + '2', next + '2'].map((href) => ({
      buyer: 'TARGET',
      rfq: 'RFQ_77',
      csrf: 'csrf',
      href,
    })),
  );
  expect(screen.queryByText('یافتن مورد بعدی')).toBeNull();
  expect(window.location.href).toBe(before);
  for (const link of screen.getAllByRole('link'))
    expect(link.getAttribute('href')).not.toMatch(/target|rfq_/i);
  fireEvent.click(screen.getByText('پاک کردن فیلترها'));
  expect(screen.queryByText('ORG-TARGET')).toBeNull();
});

it('allows retry after temporary session loss and stops at the end of the inbox', async () => {
  render(await page(first));
  fireEvent.change(screen.getByRole('searchbox', { name: /استعلام/ }), {
    target: { value: '۷۷' },
  });
  find
    .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' })
    .mockResolvedValueOnce({ kind: 'END' });
  fireEvent.click(screen.getByText('یافتن مورد بعدی'));
  fireEvent.click(await screen.findByText('تلاش دوباره'));
  await screen.findByText(/تا پایان کارتابل/);
  expect(find.mock.calls.map(([form]) => form.get('href'))).toEqual([next, next]);
  expect(screen.queryByText('یافتن مورد بعدی')).toBeNull();
  expect(screen.queryByText('تلاش دوباره')).toBeNull();
});

it('sends one search while pending and preserves the signed detail link', async () => {
  render(await page(first));
  fireEvent.change(screen.getByRole('searchbox', { name: /خریدار/ }), {
    target: { value: 'target' },
  });
  let resolveSearch!: (result: MatchResult) => void;
  const pendingSearch = new Promise<MatchResult>((resolve) => {
    resolveSearch = resolve;
  });
  find.mockReturnValueOnce(pendingSearch);

  const search = screen.getByRole('button', { name: 'یافتن مورد بعدی' });
  fireEvent.click(search);
  expect(search).toHaveProperty('disabled', true);
  fireEvent.click(search);
  expect(find).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('link', { name: /مشاهدهٔ درخواست/ })).toBeNull();

  resolveSearch(match);
  const detail = await screen.findByRole('link', { name: /مشاهدهٔ درخواست.*POA_TEST/ });
  expect(detail.getAttribute('href')).toBe(match.matches[0]!.refreshHref);
  expect(find).toHaveBeenCalledTimes(1);
});

it('discards late matches after editing and stops on expired scope', async () => {
  render(await page(first));
  const buyer = screen.getByRole('searchbox', { name: /خریدار/ });
  fireEvent.change(buyer, { target: { value: 'target' } });
  find.mockResolvedValueOnce(match).mockResolvedValueOnce({ kind: 'EXPIRED' });
  fireEvent.click(screen.getByText('یافتن مورد بعدی'));
  fireEvent.change(buyer, { target: { value: 'other' } });
  fireEvent.click(screen.getByText('یافتن مورد بعدی'));
  await screen.findByText(/کارتابل را دوباره باز کنید/);
  expect(screen.queryByText('ORG-TARGET')).toBeNull();
  expect(screen.queryByText('یافتن مورد بعدی')).toBeNull();
  expect(screen.queryByText('تلاش دوباره')).toBeNull();
});
