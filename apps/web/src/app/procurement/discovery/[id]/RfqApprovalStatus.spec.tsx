import { fireEvent, render, screen } from '@testing-library/react';
import { expectNotDisclosed } from '@rasta/testing';
import { formatMoney } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import * as approvalStatus from '@/server/rfq-approval-status';
import { rankedQuotationTag, type RfqDetail } from '@/server/rfqs';
import type { WebSession } from '@/server/session';
import { startDeployment } from '@/test/procurement/deployment';
import { procurementProfile, rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import RfqPage from './page';
import {
  submitRfqApprovalPreview,
  submitRfqApprovalReceiptLookup,
  submitRfqApprovalRequest,
} from './selection-actions';

jest.mock('@/server/province', () => ({ ...jest.requireActual('@/server/province') }));
jest.mock('./selection-actions', () => ({
  submitRfqApprovalPreview: jest.fn(),
  submitRfqApprovalReceiptLookup: jest.fn(),
  submitRfqApprovalRequest: jest.fn(),
}));
jest.mock('next/navigation', () => ({
  ...jest.requireActual('next/navigation'),
  notFound: () => {
    throw new Error('not found');
  },
  useRouter: () => ({ refresh: jest.fn() }),
}));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/rfq-approval-status', () => ({
  __esModule: true,
  ...jest.requireActual<typeof approvalStatus>('@/server/rfq-approval-status'),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));

const buyer: WebSession = {
  subject: 'test',
  username: 'buyer',
  organizationId: 'ORG-A',
  accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER'], { rasta_uid: 'USR-test' }),
  accessTokenExpiresAt: 2000000000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1900000000,
};
const rfq: RfqDetail = {
  id: 'RFQ_01J00000000000000000000000',
  version: 4,
  status: 'EVALUATED',
  organizationId: 'ORG-A',
  aggregationId: 'AGG-1',
  productId: 'part',
  totalQuantity: 3,
  procurementNature: 'INQUIRY',
  issuedAt: '2026-12-10T08:00:00.000Z',
  quotationClosingAt: '2026-12-15T08:00:00.000Z',
  closedAt: '2026-12-15T08:00:00.000Z',
  cancelledAt: null,
  buyerFields: false,
  criteria: [
    {
      code: 'QUALITY',
      label: 'کیفیت',
      weightBp: 10000,
      scoringMethod: 'MANUAL_SCORE',
      maxScore: 10,
    },
  ],
};
const step = {
  stepOrder: 2,
  authorityOrganizationId: 'ORG-D',
  role: 'ORGANIZATION_ADMIN',
  label: 'تأیید مدیر',
};
const read = jest.mocked(callGateway);
const write = jest.mocked(callGatewayWrite);
const root = '/v1/rfqs/' + rfq.id;
beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'synthetic-test-session-key-for-preview-only',
    WEB_PROCUREMENT_DEMAND_ROLES: 'ORGANIZATION_ADMIN,PROCUREMENT_USER',
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: 'ORGANIZATION_ADMIN',
  });
  startDeployment(rfqProfile);
  read.mockReset();
  write.mockReset();
  jest.mocked(submitRfqApprovalPreview).mockReset();
  jest.mocked(submitRfqApprovalReceiptLookup).mockReset();
  jest.mocked(submitRfqApprovalRequest).mockReset();
  jest.mocked(currentSession).mockResolvedValue(buyer);
  window.history.replaceState(null, '', '/procurement/discovery/' + rfq.id);
});
function reply(data: unknown): void {
  read.mockResolvedValueOnce({ data, correlationId: 'COR-test' });
}

const endpoint = root + '/purchase-order-approvals';
const later = { ...step, stepOrder: 4, label: 'بررسی نهایی', role: 'PROCUREMENT_USER' };
const terms = {
  rfqId: rfq.id,
  rfqVersion: rfq.version,
  quotationId: 'QOT_01J00000000000000000000001',
  revision: 2,
  supplierOrganizationId: 'ORG-B',
  quantity: rfq.totalQuantity,
  unitPriceMinor: '9007199254740993',
  amountMinor: '27021597764222979',
};
const pending = { status: 'PENDING', currentStepOrder: 2, steps: [step, later], terms: null };
const rejected = { ...pending, status: 'REJECTED' as const, currentStepOrder: null, terms };
const awarded = { ...rfq, status: 'AWARDED' as const, version: rfq.version + 1 };
const receipt = {
  purchaseOrderId: 'PO_' + '4'.repeat(26),
  approvalRequestId: 'POA_' + '3'.repeat(26),
  issuedAt: '2026-12-16T08:30:12.345Z',
};
const issued = { ...rejected, status: 'APPROVED' as const, receipt };
const receiptTitle = 'رسید صدور سفارش خرید';
const openTerms = 'مشاهدهٔ شرایط ثبت‌شدهٔ این سفارش';
const backToHistory = 'بازگشت به همهٔ درخواست‌های تأیید';
const missingReceipt = 'شرایط ثبت‌شده برای این رسید در دسترس نیست.';
const redacted = { ...rejected, terms: null };
const confidentialTerms = [
  ...Object.values(receipt),
  terms.quotationId,
  terms.supplierOrganizationId,
  terms.unitPriceMinor,
  terms.amountMinor,
];
const comparison = 'مقایسه با درخواست ردشدهٔ';
const empty = 'درخواست تأییدی برای این استعلام ثبت نشده است.';
const unavailable = 'مراحل تأیید خوانده نشد.';
const retryStages = 'بررسی دوباره مراحل تأیید';

function query(session = buyer): Record<string, string> {
  return { ctx: pageContext(session), side: 'BUYER', approvals: '1' };
}

function page(
  params: Record<string, string | string[] | undefined> = query(),
  id = rfq.id,
): Promise<React.JSX.Element> {
  return RfqPage({
    params: Promise.resolve({ id }),
    searchParams: Promise.resolve(params),
  });
}

function linkUrl(name: string | RegExp): URL {
  const link = screen.getByRole('link', { name });
  return new URL(link.getAttribute('href') ?? '', window.location.href);
}

async function issuedLink(): Promise<URL> {
  reply(awarded);
  reply({ items: [issued, redacted] });
  const view = render(
    await page({ ...query(), status: awarded.status, cursor: 'saved-cursor', next: '/private' }),
  );
  const url = linkUrl(openTerms);
  view.unmount();
  return url;
}

afterEach(() => {
  jest.restoreAllMocks();
  expect(write).not.toHaveBeenCalled();
});

it('blocks approval deep links and direct reads when RFQs are disabled', async () => {
  startDeployment(procurementProfile);
  await expect(page()).rejects.toThrow('not found');
  for (const detail of [rfq, awarded]) {
    expect(await approvalStatus.fetchRfqApprovalStatus(buyer, detail)).toEqual({
      kind: 'FORBIDDEN',
    });
  }
  expect(read).not.toHaveBeenCalled();
});

it('keeps approval history out of links and deep links for an unlinked buyer', async () => {
  const unlinked = { ...buyer, accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER']) };
  jest.mocked(currentSession).mockResolvedValue(unlinked);
  for (const params of [{}, query(unlinked)]) {
    reply(rfq);
    const view = render(await page(params));
    expect(screen.getByText('مشخصات استعلام')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'مشاهده مراحل تأیید' })).toBeNull();
    expect(screen.queryByText('پیگیری تأیید سفارش خرید')).toBeNull();
    expect(screen.queryByText('دسترسی به مراحل تأیید این استعلام امکان‌پذیر نیست.')).toBeNull();
    view.unmount();
  }
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([root, root]);
});

it('opens an awarded buyer receipt with the exact frozen terms and both stored identities', async () => {
  reply(awarded);
  const view = render(await page({}));
  expect(screen.getByRole('link', { name: /بررسی رسید صدور/ })).toBeInTheDocument();
  expect(screen.queryByText(receiptTitle)).toBeNull();
  reply(awarded);
  reply({ items: [issued, { ...rejected, terms: null }] });
  view.rerender(await page());
  expect(screen.getByRole('heading', { name: receiptTitle })).toBeInTheDocument();
  expect(screen.getByText(receipt.purchaseOrderId)).toBeInTheDocument();
  expect(screen.getByText(receipt.approvalRequestId)).toBeInTheDocument();
  expect(view.container.querySelector(`time[datetime="${receipt.issuedAt}"]`)).toBeInTheDocument();
  expect(screen.getByText(terms.quotationId)).toBeInTheDocument();
  expect(screen.getByText(terms.supplierOrganizationId)).toBeInTheDocument();
  expect(view.container).toHaveTextContent('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال');
  expect(view.container).toHaveTextContent('۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۹ ریال');
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([root, root, endpoint]);
});

it('reopens only the issued round across refresh and returns to the scoped history without replay', async () => {
  const url = await issuedLink();
  const params = Object.fromEntries(url.searchParams);
  const history = { ...query(), status: awarded.status, cursor: 'saved-cursor' };
  expect(url.pathname).toBe('/procurement/discovery/' + rfq.id);
  expect(url.hash).toBe('#rfq-approvals');
  expect(params).toEqual({ ...history, approvals: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
  expectNotDisclosed(decodeURIComponent(url.href), confidentialTerms, { input: issued });

  for (const items of [
    [issued, redacted],
    [redacted, issued, redacted],
  ]) {
    reply(awarded);
    reply({ items });
    const view = render(await page(params));
    expect(screen.getByRole('heading', { name: 'درخواست ۲' })).toBeInTheDocument();
    expect(screen.getByText(receipt.purchaseOrderId)).toBeInTheDocument();
    expect(screen.getByText(receipt.approvalRequestId)).toBeInTheDocument();
    expect(screen.getByText(terms.quotationId)).toBeInTheDocument();
    expect(view.container).toHaveTextContent('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال');
    expect(view.container).toHaveTextContent('۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۹ ریال');
    expect(screen.queryByText('درخواست رد شد.')).toBeNull();
    expect(screen.queryByRole('link', { name: openTerms })).toBeNull();
    expect(Object.fromEntries(linkUrl(backToHistory).searchParams)).toEqual(history);
    view.unmount();
  }
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([
    root,
    endpoint,
    root,
    endpoint,
    root,
    endpoint,
  ]);
  expect(submitRfqApprovalPreview).not.toHaveBeenCalled();
  expect(submitRfqApprovalRequest).not.toHaveBeenCalled();
  expect(submitRfqApprovalReceiptLookup).not.toHaveBeenCalled();
});

it.each([
  ['empty history', []],
  ['no receipt', [{ ...redacted, status: 'APPROVED' }]],
  [
    'another order',
    [{ ...issued, receipt: { ...receipt, purchaseOrderId: 'PO_' + '5'.repeat(26) } }],
  ],
  [
    'another approval',
    [{ ...issued, receipt: { ...receipt, approvalRequestId: 'POA_' + '6'.repeat(26) } }],
  ],
  [
    'different issue time',
    [{ ...issued, receipt: { ...receipt, issuedAt: '2026-12-16T08:30:12.346Z' } }],
  ],
  ['another quotation', [{ ...issued, terms: { ...terms, quotationId: 'QOT_' + '7'.repeat(26) } }]],
  ['changed prices', [{ ...issued, terms: { ...terms, unitPriceMinor: '2', amountMinor: '6' } }]],
  ['changed revision', [{ ...issued, terms: { ...terms, revision: terms.revision + 1 } }]],
] as const)('never falls back to another round on receipt refresh with %s', async (_, items) => {
  const params = Object.fromEntries((await issuedLink()).searchParams);
  reply(awarded);
  reply({ items: [issued, redacted] });
  const view = render(await page(params));
  expect(view.container).toHaveTextContent('ریال');
  reply(awarded);
  reply({ items });
  view.rerender(await page(params));
  expect(screen.getByText(missingReceipt)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: backToHistory })).toBeInTheDocument();
  expect(view.container).not.toHaveTextContent(/ریال|PO_|POA_|QOT_/);
  expectNotDisclosed(view.container.innerHTML, confidentialTerms, { input: issued });
  expect(screen.queryByText(receiptTitle)).toBeNull();
});

it('rejects a receipt copied into another buyer context even when the identifiers coincide', async () => {
  const params = Object.fromEntries((await issuedLink()).searchParams);
  const other = {
    ...buyer,
    organizationId: 'ORG-C',
    accessToken: actingAccessToken('ORG-C', ['PROCUREMENT_USER'], { rasta_uid: 'USR-test' }),
  };
  jest.mocked(currentSession).mockResolvedValue(other);
  const otherAward = { ...awarded, organizationId: other.organizationId };
  reply(otherAward);
  const view = render(await page(params));
  expect(screen.queryByText(step.label)).toBeNull();
  reply(otherAward);
  reply({ items: [issued] });
  view.rerender(await page({ ...params, ctx: pageContext(other) }));
  expect(screen.getByText(missingReceipt)).toBeInTheDocument();
  expect(view.container).not.toHaveTextContent(/ریال|PO_|POA_|QOT_/);
  expectNotDisclosed(view.container.innerHTML, confidentialTerms, { input: issued });
  expect(
    read.mock.calls
      .filter(([request]) => request.path === endpoint)
      .map(([request]) => request.credential.organizationId),
  ).toEqual(['ORG-A', 'ORG-C']);
});

it('does not open a receipt against a different RFQ in the same organization', async () => {
  const params = Object.fromEntries((await issuedLink()).searchParams);
  const id = 'RFQ_' + '2'.repeat(26);
  reply({ ...awarded, id });
  reply({ items: [{ ...issued, terms: { ...terms, rfqId: id } }] });
  const view = render(await page(params, id));
  expect(screen.getByText(missingReceipt)).toBeInTheDocument();
  expectNotDisclosed(view.container.innerHTML, confidentialTerms, { input: issued });
  expect(view.container).not.toHaveTextContent('ریال');
});

const frozenPrices = ['۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳', '۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۹'];

function expectReceiptWithheld(container: HTMLElement): void {
  expectNotDisclosed(container.innerHTML, confidentialTerms, { input: issued });
  for (const price of frozenPrices) expect(container.innerHTML).not.toContain(price);
  expect(container).not.toHaveTextContent('ریال');
  expect(screen.queryByText(receiptTitle)).toBeNull();
  expect(screen.queryByRole('link', { name: openTerms })).toBeNull();
  expect(container.querySelector('a[download], a[href*="/download"]')).toBeNull();
  expect(screen.queryByRole('link', { name: /دانلود|بارگیری|دریافت رسید/ })).toBeNull();
  expect(container.querySelector('[name="decision"]')).toBeNull();
  expect(screen.queryByRole('button', { name: /تصمیم|تأیید این گام|رد این گام/ })).toBeNull();
}

async function retryIssuedLink(): Promise<URL> {
  const selected = await issuedLink();
  const params = Object.fromEntries(selected.searchParams);
  reply(awarded);
  read.mockRejectedValueOnce(new GatewayRequestError(503, 'COR-test'));
  const view = render(
    await page({
      ...params,
      next: '/private',
      resumeEvaluation: 'invalid',
      approvalId: receipt.approvalRequestId,
    }),
  );
  expect(screen.getByText(unavailable)).toBeInTheDocument();
  expectReceiptWithheld(view.container);
  const retry = linkUrl(retryStages);
  expect(retry.origin).toBe(window.location.origin);
  expect(retry.pathname).toBe(selected.pathname);
  expect(retry.hash).toBe('#rfq-approvals');
  expect(Object.fromEntries(retry.searchParams)).toEqual({ ...params, retryApprovals: '1' });
  expectNotDisclosed(decodeURIComponent(retry.href), confidentialTerms, { input: issued });
  view.unmount();
  return retry;
}

it('retries the same RFQ and issued approval with fresh GETs even on a second failure', async () => {
  const retry = await retryIssuedLink();
  reply(awarded);
  read.mockRejectedValueOnce(new GatewayRequestError(429, 'COR-test'));
  const view = render(await page(Object.fromEntries(retry.searchParams)));
  expectReceiptWithheld(view.container);
  const again = linkUrl(retryStages);
  expect(again.pathname).toBe(retry.pathname);
  expect(again.hash).toBe('#rfq-approvals');
  expect(again.search).not.toBe(retry.search);
  expect(Object.fromEntries(again.searchParams)).toEqual({
    ...query(),
    status: awarded.status,
    cursor: 'saved-cursor',
    approvals: retry.searchParams.get('approvals'),
  });

  reply(awarded);
  reply({ items: [issued, redacted] });
  view.rerender(await page(Object.fromEntries(again.searchParams)));
  expect(screen.getByText(receipt.approvalRequestId)).toBeInTheDocument();
  expect(screen.getByText(receipt.purchaseOrderId)).toBeInTheDocument();
  expect(screen.queryByText('درخواست رد شد.')).toBeNull();
  expect(screen.queryByRole('link', { name: retryStages })).toBeNull();
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([
    root,
    endpoint,
    root,
    endpoint,
    root,
    endpoint,
    root,
    endpoint,
  ]);
  expect(submitRfqApprovalPreview).not.toHaveBeenCalled();
  expect(submitRfqApprovalRequest).not.toHaveBeenCalled();
  expect(submitRfqApprovalReceiptLookup).not.toHaveBeenCalled();
});

it('refuses to substitute another approval for the selected request during recovery', async () => {
  const retry = await retryIssuedLink();
  reply(awarded);
  reply({
    items: [{ ...issued, receipt: { ...receipt, approvalRequestId: 'POA_' + '6'.repeat(26) } }],
  });
  const view = render(await page(Object.fromEntries(retry.searchParams)));
  expect(screen.getByText(missingReceipt)).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: retryStages })).toBeNull();
  expectReceiptWithheld(view.container);
});

it('clears the receipt on a denied refresh without showing a cached price', async () => {
  const params = Object.fromEntries((await issuedLink()).searchParams);
  reply(awarded);
  reply({ items: [issued] });
  const view = render(await page(params));
  expect(screen.getByText(receipt.purchaseOrderId)).toBeInTheDocument();
  for (const price of frozenPrices) expect(view.container).toHaveTextContent(price);
  reply(awarded);
  read.mockRejectedValueOnce(new GatewayRequestError(403, 'COR-test'));
  view.rerender(await page(params));
  expect(
    screen.getByText('دسترسی به مراحل تأیید این استعلام امکان‌پذیر نیست.'),
  ).toBeInTheDocument();
  expectReceiptWithheld(view.container);
});

it.each(['saved', 'retry'])(
  'withholds a %s issued receipt when the same buyer loses approval access',
  async (source) => {
    const url = source === 'retry' ? await retryIssuedLink() : await issuedLink();
    const params = Object.fromEntries(url.searchParams);
    read.mockClear();
    jest.mocked(currentSession).mockResolvedValue({
      ...buyer,
      accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER', 'UNION_ADMIN'], {
        rasta_uid: 'USR-test',
      }),
    });
    reply(awarded);
    const view = render(await page(params));
    expect(screen.getByText('مشخصات استعلام')).toBeInTheDocument();
    expect(screen.queryByText('پیگیری تأیید سفارش خرید')).toBeNull();
    expect(screen.queryByRole('link', { name: backToHistory })).toBeNull();
    expect(screen.queryByRole('link', { name: retryStages })).toBeNull();
    expectReceiptWithheld(view.container);
    expect(read.mock.calls.map(([request]) => request.path)).toEqual([root]);
  },
);

it('avoids reading other prices for pre-award, malformed, repeated or mixed receipt links', async () => {
  const params = Object.fromEntries((await issuedLink()).searchParams);
  if (!params.approvals) throw new Error('Missing receipt selection');
  reply(rfq);
  const view = render(await page(params));
  expect(screen.getByText(missingReceipt)).toBeInTheDocument();
  for (const extra of [
    { approvals: receipt.approvalRequestId },
    { approvals: [params.approvals, '1'] },
    { evaluation: '1' },
    { review: '1' },
  ]) {
    reply(awarded);
    view.rerender(await page({ ...params, ...extra }));
    expect(view.container).not.toHaveTextContent(/ریال|PO_|POA_|QOT_/);
  }
  expect(read.mock.calls.slice(2).map(([request]) => request.path)).toEqual([
    root,
    root,
    root,
    root,
    root,
  ]);
});

it('shows approval alone without disclosing any proof or money on an award', async () => {
  reply(awarded);
  reply({ items: [{ ...rejected, status: 'APPROVED', terms: null }] });
  const view = render(await page());
  expect(screen.getByText('درخواست تأیید شد.')).toBeInTheDocument();
  expect(screen.queryByText(receiptTitle)).toBeNull();
  expect(screen.queryByRole('link', { name: openTerms })).toBeNull();
  expect(view.container).not.toHaveTextContent('ریال');
});

it.each([
  ['unavailable storage', awarded, null],
  ['before award', rfq, [issued]],
  ['foreign RFQ', awarded, [{ ...issued, terms: { ...terms, rfqId: 'RFQ_' + '2'.repeat(26) } }]],
  ['stale award', awarded, [{ ...issued, terms: { ...terms, rfqVersion: 3 } }]],
  ['wrong total', awarded, [{ ...issued, terms: { ...terms, amountMinor: '27021597764222978' } }]],
  ['missing terms', awarded, [{ ...issued, terms: null }]],
  ['missing proof', awarded, [{ ...rejected, status: 'APPROVED' }]],
  [
    'invalid identity',
    awarded,
    [{ ...issued, receipt: { ...receipt, purchaseOrderId: receipt.approvalRequestId } }],
  ],
  ['premature issuance', awarded, [{ ...issued, receipt: { ...receipt, issuedAt: rfq.issuedAt } }]],
  ['rejected round', awarded, [{ ...rejected, receipt }]],
  ['unredacted rejected round', awarded, [issued, rejected]],
  ['duplicate proof', awarded, [issued, issued]],
] as const)('withholds the receipt and prices for %s', async (_reason, detail, items) => {
  reply(detail);
  if (items) reply({ items });
  else read.mockRejectedValueOnce(new GatewayRequestError(503, 'COR-test'));
  const view = render(await page());
  expect(screen.getByText(unavailable)).toBeInTheDocument();
  expect(screen.queryByText(receiptTitle)).toBeNull();
  expect(view.container).not.toHaveTextContent(receipt.purchaseOrderId);
  expect(view.container).not.toHaveTextContent(receipt.approvalRequestId);
  expect(view.container).not.toHaveTextContent('ریال');
});

const alternate = {
  ...terms,
  quotationId: 'QOT_01J00000000000000000000002',
  supplierOrganizationId: 'ORG-C',
  unitPriceMinor: '60',
  amountMinor: '180',
};
const issuer = {
  ...buyer,
  accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR-test' }),
};
const historyLink = 'مشاهده مراحل تأیید';
const resumeBid = 'بازگشت به جزئیات پیشنهاد (مشاهده ثبت می‌شود)';
const evaluationReads = [root, root + '/evaluation', root + '/quotations'];

function frozenRanks(bids: (typeof terms)[]): void {
  reply(rfq);
  reply({
    rfqId: rfq.id,
    ready: true,
    readinessBlockedBy: null,
    ownScoring: [],
    rows: bids.map(({ quotationId }, index) => ({
      quotationId,
      rank: index + 1,
      tied: false,
      totalScaled: index === 0 ? '10000000' : '5000000',
    })),
  });
}

function frozenBids(bids: (typeof terms)[]): void {
  frozenRanks(bids);
  reply({
    rfqId: rfq.id,
    opened: true,
    count: bids.length,
    items: bids
      .map(({ quotationId, supplierOrganizationId, unitPriceMinor }) => ({
        quotationId,
        supplierOrganizationId,
        status: 'SUBMITTED',
        receivedAt: '2026-12-12T08:00:00.000Z',
        content: {
          unitPriceMinor,
          answers: [
            {
              criterionCode: 'QUALITY',
              answer: quotationId === terms.quotationId ? 'مناسب' : 'درجه دو',
            },
          ],
        },
      }))
      .reverse(),
  });
}

function selectedBid(): string {
  frozenBids([terms]);
  jest.mocked(submitRfqApprovalPreview).mockResolvedValueOnce({
    kind: 'PREVIEW',
    confirmation: 'signed-review',
    data: {
      ...terms,
      steps: [step],
    },
  });
  return rankedQuotationTag(rfq, terms.quotationId);
}

it.each([
  ['compare', 'بازگشت به مقایسه مبلغ کل'],
  ['finalists', 'بازگشت به مقایسه پاسخ‌ها و مبلغ کل'],
])(
  'returns from history to the audited %s comparison with only current terms',
  async (evaluation, label) => {
    const origin = {
      ctx: pageContext(buyer),
      side: 'BUYER',
      status: rfq.status,
      cursor: 'saved-cursor',
    };
    frozenBids([terms, alternate]);
    const view = render(await page({ ...origin, evaluation, next: '/private' }));
    expect(view.container).toHaveTextContent(formatMoney(terms.amountMinor));
    const history = Object.fromEntries(linkUrl(historyLink).searchParams);
    expect(history).toEqual({ ...origin, approvals: '1', resumeEvaluation: expect.any(String) });
    const body = Buffer.from(history.resumeEvaluation.split('.')[0], 'base64url').toString();
    expect(JSON.parse(body)).toEqual({ panel: { evaluation }, exp: expect.any(Number) });

    reply(rfq);
    reply({ items: [pending] });
    view.rerender(await page(history));
    expect(screen.getByText(step.label)).toBeInTheDocument();
    expect(view.container).not.toHaveTextContent(/ریال|QOT_|مناسب|درجه دو/);
    const back = linkUrl(label + ' (مشاهده ثبت می‌شود)');
    expect(back.hash).toBe('#rfq-evaluation');
    expect(Object.fromEntries(back.searchParams)).toEqual({ ...origin, evaluation });
    frozenBids([{ ...terms, unitPriceMinor: '70' }, alternate]);
    view.rerender(await page(Object.fromEntries(back.searchParams)));
    expect(view.container).not.toHaveTextContent(formatMoney(terms.amountMinor));
    expect(view.container).toHaveTextContent(formatMoney('210'));
    expect(view.container).toHaveTextContent(formatMoney(alternate.amountMinor));
    expect(view.container).not.toHaveTextContent(/ORG-B|ORG-C/);
    if (evaluation === 'finalists') expect(view.container).toHaveTextContent('درجه دو');
    else expect(view.container).not.toHaveTextContent(/مناسب|درجه دو/);
    expect(read.mock.calls.map(([request]) => request.path)).toEqual([
      ...evaluationReads,
      root,
      endpoint,
      ...evaluationReads,
    ]);
    expect(submitRfqApprovalRequest).not.toHaveBeenCalled();
  },
);

it('resumes only the last opened finalist and rechecks the buyer role and current ranks', async () => {
  jest.mocked(currentSession).mockResolvedValue(issuer);
  const origin = { ctx: pageContext(issuer), side: 'BUYER', evaluation: '1' };
  frozenBids([terms, alternate]);
  const view = render(await page({ ...origin, evaluation: 'finalists' }));
  const first = linkUrl(new RegExp('بررسی پیشنهاد رتبه .*' + terms.quotationId));
  frozenBids([terms, alternate]);
  view.rerender(await page(Object.fromEntries(first.searchParams)));
  expect(view.container).toHaveTextContent(terms.supplierOrganizationId);
  const change = linkUrl(new RegExp('مشاهده .* پیشنهاد ' + alternate.quotationId));
  frozenBids([terms, alternate]);
  view.rerender(await page(Object.fromEntries(change.searchParams)));
  expect(view.container).toHaveTextContent('درجه دو');
  const history = Object.fromEntries(linkUrl(historyLink).searchParams);
  const ranked = rankedQuotationTag(rfq, alternate.quotationId);
  const body = Buffer.from(history.resumeEvaluation.split('.')[0], 'base64url').toString();
  expect(JSON.parse(body)).toEqual({ panel: { evaluation: '1', ranked }, exp: expect.any(Number) });

  reply(rfq);
  reply({ items: [pending] });
  view.rerender(await page(history));
  expect(view.container).not.toHaveTextContent(/ریال|درجه دو|مناسب|QOT_|ORG-B|ORG-C/);
  const back = linkUrl(resumeBid);
  expect(back.hash).toBe('#rfq-ranked-quotation');
  const params = Object.fromEntries(back.searchParams);
  expect(params).toEqual({ ...origin, ranked });
  jest.mocked(currentSession).mockResolvedValue(buyer);
  frozenBids([terms, alternate]);
  view.rerender(await page(params));
  const selected = view.container.querySelector('#rfq-ranked-quotation');
  expect(selected).toHaveTextContent(alternate.quotationId);
  expect(selected).toHaveTextContent(alternate.supplierOrganizationId);
  expect(selected).toHaveTextContent(formatMoney(alternate.amountMinor));
  expect(view.container).not.toHaveTextContent(/درجه دو|مناسب|ORG-B|پیش‌نمایش دلیل/);
  expect(view.container).not.toHaveTextContent(formatMoney(terms.amountMinor));

  frozenRanks([terms]);
  view.rerender(await page(params));
  expect(screen.getByText('جزئیات این پیشنهاد در دسترس نیست.')).toBeInTheDocument();
  expect(view.container).not.toHaveTextContent(/ریال|ORG-B|ORG-C/);
  expect(Object.fromEntries(linkUrl(historyLink).searchParams)).toEqual(query());
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([
    ...evaluationReads,
    ...evaluationReads,
    ...evaluationReads,
    root,
    endpoint,
    ...evaluationReads,
    root,
    root + '/evaluation',
  ]);
  expect(submitRfqApprovalPreview).not.toHaveBeenCalled();
  expect(submitRfqApprovalRequest).not.toHaveBeenCalled();
});

const foreignRfq = { ...rfq, id: 'RFQ_01J00000000000000000000001' };

it('drops a foreign finalist before reading quotations or constructing a history return', async () => {
  const ranked = rankedQuotationTag(foreignRfq, terms.quotationId);
  frozenRanks([terms, alternate]);
  const view = render(
    await page({ ctx: pageContext(buyer), side: 'BUYER', evaluation: '1', ranked }),
  );
  expect(screen.getByText('جزئیات این پیشنهاد در دسترس نیست.')).toBeInTheDocument();
  const history = Object.fromEntries(linkUrl(historyLink).searchParams);
  expect(history).toEqual(query());
  reply(rfq);
  reply({ items: [pending] });
  view.rerender(await page(history));
  expect(screen.queryByRole('link', { name: resumeBid })).toBeNull();
  expect(view.container.innerHTML).not.toContain(ranked);
  expect(view.container).not.toHaveTextContent(/ریال|QOT_|ORG-B|ORG-C/);
  const back = Object.fromEntries(linkUrl('مشاهده ارزیابی').searchParams);
  expect(back).toEqual({ ctx: pageContext(buyer), side: 'BUYER', evaluation: '1' });
  frozenRanks([terms, alternate]);
  view.rerender(await page(back));
  expect(view.container).toHaveTextContent(terms.quotationId);
  expect(view.container).toHaveTextContent(alternate.quotationId);
  expect(view.container).not.toHaveTextContent(/ریال|ORG-B|ORG-C|مناسب|درجه دو/);
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([
    root,
    root + '/evaluation',
    root,
    endpoint,
    root,
    root + '/evaluation',
  ]);
  expect(submitRfqApprovalRequest).not.toHaveBeenCalled();
});

it.each(['RFQ', 'award', 'organization', 'login', 'tampered', 'duplicate'])(
  'ignores a mismatched history return (%s) even with the current page context',
  async (change) => {
    frozenBids([terms, alternate]);
    const view = render(
      await page({
        ctx: pageContext(buyer),
        side: 'BUYER',
        evaluation: '1',
        ranked: rankedQuotationTag(rfq, alternate.quotationId),
      }),
    );
    const { resumeEvaluation: token } = Object.fromEntries(linkUrl(historyLink).searchParams);
    expect(token).toBeTruthy();
    const session = { ...buyer };
    const detail = change === 'award' ? { ...awarded } : { ...rfq };
    let resumeEvaluation: string | string[] = token;
    if (change === 'RFQ') detail.id = foreignRfq.id;
    if (change === 'login') session.csrfToken = 'new-test-login';
    if (change === 'organization') {
      detail.organizationId = session.organizationId = 'ORG-X';
      session.accessToken = actingAccessToken('ORG-X', ['PROCUREMENT_USER'], {
        rasta_uid: 'USR-test',
      });
    }
    if (change === 'tampered') resumeEvaluation = 'x' + token.slice(1);
    if (change === 'duplicate') resumeEvaluation = [token, token];
    jest.mocked(currentSession).mockResolvedValue(session);
    reply(detail);
    reply({ items: change === 'award' ? [issued] : [] });
    view.rerender(await page({ ...query(session), resumeEvaluation }, detail.id));
    expect(screen.queryByRole('link', { name: resumeBid })).toBeNull();
    if (change === 'award') {
      expect(screen.getByRole('link', { name: openTerms })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'مشاهده ارزیابی' })).toBeNull();
      expect(view.container).toHaveTextContent(issued.terms.quotationId);
      expect(view.container).toHaveTextContent(formatMoney(issued.terms.amountMinor));
    } else {
      expect(screen.getByText(empty)).toBeInTheDocument();
      expect(view.container).not.toHaveTextContent(/ریال|QOT_|ORG-B|ORG-C/);
      expect(Object.fromEntries(linkUrl('مشاهده ارزیابی').searchParams)).toEqual({
        side: 'BUYER',
        ctx: pageContext(session),
        evaluation: '1',
      });
    }
    expect(view.container.innerHTML).not.toContain(token);
    expect(view.container).not.toHaveTextContent(alternate.quotationId);
    expect(view.container).not.toHaveTextContent(alternate.supplierOrganizationId);
    expect(view.container).not.toHaveTextContent(formatMoney(alternate.amountMinor));
    expect(read.mock.calls.slice(3).map(([request]) => request.path)).toEqual([
      '/v1/rfqs/' + detail.id,
      '/v1/rfqs/' + detail.id + '/purchase-order-approvals',
    ]);
    expect(submitRfqApprovalRequest).not.toHaveBeenCalled();
  },
);

it('drops the stale selection after a refused write and reads only the persisted buyer decision', async () => {
  jest.mocked(currentSession).mockResolvedValue(issuer);
  const origin = { ctx: pageContext(issuer), side: 'BUYER', status: rfq.status };
  const view = render(await page({ ...origin, evaluation: '1', ranked: selectedBid() }));
  jest.mocked(submitRfqApprovalRequest).mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
  fireEvent.click(screen.getByRole('button', { name: 'پیش‌نمایش دلیل' }));
  fireEvent.click(screen.getByRole('button', { name: 'پیش‌نمایش مراحل تأیید' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: /شرایط ثابت پیشنهاد/ }));
  const submit = 'ارسال درخواست تأیید خرید';
  fireEvent.click(screen.getByRole('button', { name: submit }));

  const refresh = 'تازه‌سازی و مشاهده وضعیت ثبت‌شده';
  await screen.findByRole('link', { name: refresh });
  expect(screen.queryByRole('button', { name: submit })).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  const url = linkUrl(refresh);
  expect(url.pathname).toBe('/procurement/discovery/' + rfq.id);
  expect(url.hash).toBe('#rfq-approvals');
  expect(Object.fromEntries(url.searchParams)).toEqual({ ...origin, approvals: '1' });
  reply(rfq);
  reply({ items: [{ ...pending, terms: alternate }] });
  view.rerender(await page(Object.fromEntries(url.searchParams)));
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([
    ...evaluationReads,
    root,
    endpoint,
  ]);
  expect(screen.queryByRole('link', { name: resumeBid })).toBeNull();
  expect(view.container).toHaveTextContent(alternate.quotationId);
  expect(view.container).toHaveTextContent(alternate.supplierOrganizationId);
  expect(view.container).toHaveTextContent(formatMoney(alternate.amountMinor));
  expect(view.container).not.toHaveTextContent(terms.quotationId);
  expect(view.container).not.toHaveTextContent(terms.supplierOrganizationId);
  expect(view.container).not.toHaveTextContent(formatMoney(terms.amountMinor));
  expect(submitRfqApprovalRequest).toHaveBeenCalledTimes(1);
  expect(submitRfqApprovalReceiptLookup).not.toHaveBeenCalled();
});

it.each(['submitted', 'recovered'])(
  'opens buyer progress from a %s receipt without replay',
  async (path) => {
    jest.mocked(currentSession).mockResolvedValue(issuer);
    const approvalId = 'POA_01J00000000000000000000000';
    const origin = { ctx: pageContext(issuer), side: 'BUYER', status: rfq.status };
    const view = render(
      await page({
        ...origin,
        evaluation: '1',
        ranked: selectedBid(),
        next: '/private',
      }),
    );
    const recovered = path === 'recovered';
    jest
      .mocked(submitRfqApprovalRequest)
      .mockResolvedValueOnce(
        recovered ? { kind: 'UNKNOWN_OUTCOME' } : { kind: 'PENDING', approvalId },
      );
    fireEvent.click(screen.getByRole('button', { name: 'پیش‌نمایش دلیل' }));
    fireEvent.click(screen.getByRole('button', { name: 'پیش‌نمایش مراحل تأیید' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /شرایط ثابت پیشنهاد/ }));
    fireEvent.click(screen.getByRole('button', { name: 'ارسال درخواست تأیید خرید' }));
    const name = 'پیگیری مراحل تأیید این استعلام';
    if (recovered) {
      const lookup = await screen.findByRole('button', { name: 'بررسی رسید درخواست' });
      expect(screen.queryByRole('link', { name })).toBeNull();
      jest
        .mocked(submitRfqApprovalReceiptLookup)
        .mockResolvedValueOnce({ kind: 'SUBMITTED', approvalId });
      fireEvent.click(lookup);
    }
    const link = await screen.findByRole('link', { name });
    expect(screen.getByText(approvalId)).toBeInTheDocument();
    const url = new URL(link.getAttribute('href') ?? '', window.location.href);
    expect(url.pathname).toBe('/procurement/discovery/' + rfq.id);
    expect(url.hash).toBe('#rfq-approvals');
    expect(url.href).toBe(linkUrl(historyLink).href);
    expect(Array.from(url.searchParams)).toHaveLength(5);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ...origin,
      approvals: '1',
      resumeEvaluation: expect.any(String),
    });
    expect(read.mock.calls.map(([request]) => request.path)).toEqual([
      root,
      root + '/evaluation',
      root + '/quotations',
    ]);
    reply(rfq);
    if (recovered) read.mockRejectedValueOnce(new GatewayRequestError(503, 'COR-test'));
    else reply({ items: [pending] });
    view.rerender(await page(Object.fromEntries(url.searchParams)));
    expect(screen.getByText(recovered ? unavailable : step.label)).toBeInTheDocument();
    if (recovered) {
      const retry = linkUrl(retryStages);
      expect(retry.pathname).toBe(url.pathname);
      expect(retry.hash).toBe('#rfq-approvals');
      expect(Object.fromEntries(retry.searchParams)).toEqual({
        ...Object.fromEntries(url.searchParams),
        retryApprovals: '1',
      });
      expect(decodeURIComponent(retry.href)).not.toContain(approvalId);
      reply(rfq);
      reply({ items: [pending] });
      view.rerender(await page(Object.fromEntries(retry.searchParams)));
      expect(screen.getByText(step.label)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: retryStages })).toBeNull();
    }
    expect(view.container).not.toHaveTextContent(/تأیید شد|صادر شد|ریال/);
    const progressReads = recovered ? [root, endpoint, root, endpoint] : [root, endpoint];
    expect(read.mock.calls.slice(3).map(([request]) => request.path)).toEqual(progressReads);
    frozenBids([terms]);
    view.rerender(await page(Object.fromEntries(linkUrl(resumeBid).searchParams)));
    expect(view.container.querySelector('#rfq-ranked-quotation')).toHaveTextContent(
      terms.quotationId,
    );
    expect(view.container).not.toHaveTextContent(approvalId);
    expect(
      read.mock.calls.slice(3 + progressReads.length).map(([request]) => request.path),
    ).toEqual(evaluationReads);
    expect(submitRfqApprovalPreview).toHaveBeenCalledTimes(1);
    expect(submitRfqApprovalRequest).toHaveBeenCalledTimes(1);
    expect(submitRfqApprovalReceiptLookup).toHaveBeenCalledTimes(recovered ? 1 : 0);
  },
);

it('opens a context-bound panel for a buyer reader without reading bids or renumbering steps', async () => {
  reply(rfq);
  const view = render(await page({}));
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([root]);
  const link = screen.getByRole('link', { name: 'مشاهده مراحل تأیید' });
  const url = new URL(link.getAttribute('href') ?? '', window.location.href);
  expect(Object.fromEntries(url.searchParams)).toEqual(query());
  reply(rfq);
  reply({ items: [pending] });
  view.rerender(await page(Object.fromEntries(url.searchParams)));
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([root, root, endpoint]);
  expect(read.mock.calls[2]?.[0].credential).toMatchObject({
    organizationId: buyer.organizationId,
    accessToken: buyer.accessToken,
  });
  const current = screen.getByText(step.label).closest('li');
  expect(current).toHaveAttribute('aria-current', 'step');
  expect(current).toHaveTextContent('مرحله ۲');
  expect(current).toHaveTextContent('در انتظار بررسی');
  expect(current).toHaveTextContent('مدیر سازمان در سازمان ORG-D');
  const next = screen.getByText(later.label).closest('li');
  expect(next).toHaveTextContent('مرحله ۴');
  expect(next).toHaveTextContent('در نوبت');
  expect(next).not.toHaveAttribute('aria-current');
  expect(view.container).not.toHaveTextContent(/تأیید شد|صادر شد|ریال/);
  expect(view.container).toHaveTextContent('شرایط مالی این درخواست برای شما قابل نمایش نیست.');
  expect(view.container).not.toHaveTextContent(terms.quotationId);
  expect(screen.getByText(/تأیید درخواست به معنای صدور سفارش خرید نیست/)).toBeInTheDocument();
});

it.each(['APPROVED', 'REJECTED'])(
  'follows 1 → 3 → %s without claiming issuance',
  async (status) => {
    const steps = [
      { ...step, stepOrder: 1 },
      { ...later, stepOrder: 3 },
    ];
    reply(rfq);
    reply({ items: [{ status: 'PENDING', currentStepOrder: 1, steps, terms }] });
    const view = render(await page());
    const first = () => screen.getByText(step.label).closest('li');
    const last = () => screen.getByText(later.label).closest('li');
    expect(first()).toHaveAttribute('aria-current', 'step');
    expect(last()).toHaveTextContent('در نوبت');

    reply(rfq);
    reply({ items: [{ status: 'PENDING', currentStepOrder: 3, steps, terms }] });
    view.rerender(await page());
    expect(first()).toHaveTextContent('تأیید شد');
    expect(first()).not.toHaveAttribute('aria-current');
    expect(last()).toHaveAttribute('aria-current', 'step');
    expect(last()).toHaveTextContent('مرحله ۳');
    expect(last()).toHaveTextContent('در انتظار بررسی');

    reply(rfq);
    reply({ items: [{ status, currentStepOrder: null, steps, terms }] });
    view.rerender(await page());
    expect(view.container.querySelector('[aria-current="step"]')).toBeNull();
    expect(view.container).not.toHaveTextContent(/در نوبت|در انتظار بررسی|صادر شد/);
    expect(view.container).toHaveTextContent('۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۹ ریال');
    expect(screen.getByText(/تأیید درخواست به معنای صدور سفارش خرید نیست/)).toBeInTheDocument();
    if (status === 'APPROVED') {
      expect(screen.getByText('درخواست تأیید شد.')).toBeInTheDocument();
      expect(screen.getAllByText('تأیید شد')).toHaveLength(2);
    } else {
      expect(screen.getByText('درخواست رد شد.')).toBeInTheDocument();
      expect(first()).not.toHaveTextContent(/تأیید شد|رد شد/);
      expect(last()).not.toHaveTextContent(/تأیید شد|رد شد/);
    }
    expect(read.mock.calls.map(([request]) => request.path)).toEqual([
      root,
      endpoint,
      root,
      endpoint,
      root,
      endpoint,
    ]);
  },
);

it('distinguishes completed, current and remaining steps in a single request', async () => {
  const last = { ...step, stepOrder: 6, label: 'بررسی تکمیلی' };
  reply(rfq);
  reply({ items: [{ ...pending, currentStepOrder: 4, steps: [step, later, last] }] });
  render(await page());
  expect(screen.getByText(step.label).closest('li')).toHaveTextContent('تأیید شد');
  expect(screen.getByText(later.label).closest('li')).toHaveAttribute('aria-current', 'step');
  expect(screen.getByText(last.label).closest('li')).toHaveTextContent('در نوبت');
});

it('reloads a rejected round alongside a changed quotation without repricing it', async () => {
  reply(rfq);
  reply({ items: [rejected] });
  const view = render(await page());
  const original = () => screen.getByRole('heading', { name: 'درخواست ۱' }).parentElement;
  expect(original()).toHaveTextContent('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال');
  expect(screen.queryByText(new RegExp(comparison))).toBeNull();

  const revised = { ...terms, revision: 3, unitPriceMinor: '1200', amountMinor: '3600' };
  reply(rfq);
  reply({ items: [{ ...pending, terms: revised }, rejected] });
  view.rerender(await page());
  const latest = screen.getByRole('heading', { name: 'درخواست ۲' }).parentElement;
  expect(latest).toHaveTextContent('۱٬۲۰۰ ریال');
  expect(latest).toHaveTextContent('۳٬۶۰۰ ریال');
  expect(latest).toHaveTextContent('در انتظار بررسی');
  expect(latest).toHaveTextContent(comparison + ' ۱');
  expect(latest).toHaveTextContent('نسخه پیشنهاد تغییر کرده است.');
  expect(latest).toHaveTextContent('قیمت واحد تغییر کرده است.');
  expect(latest).toHaveTextContent('مبلغ کل تغییر کرده است.');
  expect(latest).not.toHaveTextContent(/نسخه استعلام تغییر|مقدار تغییر/);
  expect(latest).not.toHaveTextContent('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال');
  expect(original()).toHaveTextContent('درخواست رد شد.');
  expect(original()).toHaveTextContent(terms.quotationId);
  expect(original()).toHaveTextContent(terms.supplierOrganizationId);
  expect(original()).toHaveTextContent('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال');
  expect(original()).not.toHaveTextContent('۳٬۶۰۰ ریال');
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([
    root,
    endpoint,
    root,
    endpoint,
  ]);
});

it('distinguishes one rial beyond safe integer precision in both frozen prices', async () => {
  const current = { ...terms, quantity: 1, amountMinor: terms.unitPriceMinor };
  const previous = {
    ...current,
    unitPriceMinor: '9007199254740992',
    amountMinor: '9007199254740992',
  };
  reply({ ...rfq, totalQuantity: 1 });
  reply({
    items: [
      { ...pending, terms: current },
      { ...rejected, terms: previous },
    ],
  });
  render(await page());
  expect(screen.getByText('قیمت واحد تغییر کرده است.')).toBeInTheDocument();
  expect(screen.getByText('مبلغ کل تغییر کرده است.')).toBeInTheDocument();
  expect(screen.getAllByText('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۲ ریال')).toHaveLength(2);
  expect(screen.getAllByText('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال')).toHaveLength(2);
});

it('compares each resubmission only with its immediate rejection, including unchanged terms', async () => {
  const first = { ...rejected, terms: { ...terms, rfqVersion: 3 } };
  reply(rfq);
  reply({ items: [{ ...pending, terms }, rejected, first] });
  render(await page());
  const latest = screen.getByRole('heading', { name: 'درخواست ۳' }).parentElement;
  expect(latest).toHaveTextContent(comparison + ' ۲');
  expect(latest).toHaveTextContent('شرایط ثبت‌شده تغییری نکرده است.');
  expect(latest).not.toHaveTextContent('تغییر کرده است.');
  const second = screen.getByRole('heading', { name: 'درخواست ۲' }).parentElement;
  expect(second).toHaveTextContent(comparison + ' ۱');
  expect(second).toHaveTextContent('نسخه استعلام تغییر کرده است.');
});

it('compares quantities if both snapshots are disclosed, without inferring a unit price change', async () => {
  // The current gateway adapter rejects quantities different from the RFQ total.
  // Exercise rendering only. The wrong-quantity contract test below still uses the real adapter.
  reply(rfq);
  const earlier = { ...terms, quantity: 1, amountMinor: terms.unitPriceMinor };
  jest.spyOn(approvalStatus, 'fetchRfqApprovalStatus').mockResolvedValueOnce({
    kind: 'OK',
    data: {
      items: [
        { ...pending, status: 'PENDING', terms, requestNumber: 2 },
        { ...rejected, terms: earlier, requestNumber: 1 },
      ],
    },
  });
  render(await page());
  expect(screen.getByText('مقدار تغییر کرده است.')).toBeInTheDocument();
  expect(screen.getByText('مبلغ کل تغییر کرده است.')).toBeInTheDocument();
  expect(screen.queryByText('قیمت واحد تغییر کرده است.')).toBeNull();
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([root]);
});

it.each([
  ['hidden terms', { ...rejected, terms: null }],
  [
    'another quotation',
    { ...rejected, terms: { ...terms, quotationId: 'QOT_01J00000000000000000000002' } },
  ],
  ['another supplier', { ...rejected, terms: { ...terms, supplierOrganizationId: 'ORG-C' } }],
  ['pending', { ...pending, terms }],
  ['approved', { ...rejected, status: 'APPROVED' }],
])('does not skip an ambiguous predecessor (%s) to find an older match', async (_, previous) => {
  reply(rfq);
  reply({ items: [{ ...pending, terms }, previous, rejected] });
  render(await page());
  const latest = screen.getByRole('heading', { name: 'درخواست ۳' }).parentElement;
  expect(latest).toHaveTextContent(terms.quotationId);
  expect(latest).not.toHaveTextContent(comparison);
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([root, endpoint]);
});

it('does not carry comparison details into a redacted round', async () => {
  reply(rfq);
  reply({ items: [pending, rejected] });
  render(await page());
  const hidden = screen.getByRole('heading', { name: 'درخواست ۲' }).parentElement;
  expect(hidden).toHaveTextContent('شرایط مالی این درخواست برای شما قابل نمایش نیست.');
  expect(hidden).not.toHaveTextContent(/ریال|ORG-B|QOT_|مقایسه|تغییر/);
});

it('shows each pending request independently', async () => {
  reply(rfq);
  reply({ items: [pending, { ...pending, currentStepOrder: 4, steps: [later] }] });
  render(await page());
  expect(screen.getAllByText('در انتظار بررسی')).toHaveLength(2);
  expect(screen.getByRole('heading', { name: 'درخواست ۲' })).toBeInTheDocument();
});

it('renders an empty list without inferring an outcome', async () => {
  reply(rfq);
  reply({ items: [] });
  render(await page());
  expect(screen.getByText(empty)).toBeInTheDocument();
  expect(screen.queryByText('در انتظار بررسی')).toBeNull();
  expect(document.body).not.toHaveTextContent(/تأیید شد|صادر شد/);
});

it.each([
  ['empty chain', { steps: [] }],
  ['missing current', { currentStepOrder: 1 }],
  ['skipped step', { currentStepOrder: 3 }],
  ['pending without cursor', { currentStepOrder: null }],
  ['duplicate', { steps: [step, step] }],
  ['reversed', { currentStepOrder: 4, steps: [later, step] }],
  ['illegal order', { steps: [step, { ...later, stepOrder: 21 }] }],
  ['unknown role', { steps: [{ ...step, role: 'UNKNOWN' }] }],
  ['invisible direction override', { steps: [{ ...step, label: 'نام\u202e' }] }],
  ['approved with cursor', { status: 'APPROVED' }],
  ['rejected with cursor', { status: 'REJECTED' }],
  ['missing terminal cursor', { status: 'APPROVED', currentStepOrder: undefined }],
  ['unknown outcome', { status: 'UNKNOWN', currentStepOrder: null }],
  ['foreign request', { organizationId: 'ORG-B', status: 'APPROVED', currentStepOrder: null }],
  ['foreign snapshot', { terms: { ...terms, rfqId: 'RFQ_01J00000000000000000000001' } }],
  ['self supplier', { terms: { ...terms, supplierOrganizationId: rfq.organizationId } }],
  ['private rationale', { terms: { ...terms, justification: 'QOT_PRIVATE' } }],
  ['invalid price', { terms: { ...terms, unitPriceMinor: '1.5' } }],
  ['inconsistent total', { terms: { ...terms, amountMinor: '27021597764222978' } }],
  ['wrong quantity', { terms: { ...terms, quantity: 1, amountMinor: terms.unitPriceMinor } }],
  ['supplier data', { supplierOrganizationId: 'ORG-SUPPLIER', quotationId: 'QOT_PRIVATE' }],
  ['price data', { steps: [{ ...step, amountMinor: '9007199254740993' }] }],
] as const)('rejects the entire response for %s', async (_reason, overrides) => {
  reply(rfq);
  reply({ items: [pending, { ...pending, ...overrides }] });
  render(await page());
  expect(screen.getByText(unavailable)).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/ORG-SUPPLIER|9007199254740993|QOT_PRIVATE/);
  expect(screen.queryByText(step.label)).toBeNull();
  expect(screen.queryByText(empty)).toBeNull();
  expect(screen.queryByRole('link', { name: retryStages })).toBeNull();
  expect(screen.queryByRole('button', { name: 'تلاش دوباره' })).toBeNull();
});

it.each([401, 403, 404, 408, 429, 503])(
  'keeps status failure %i distinct from an empty list',
  async (status) => {
    reply(rfq);
    read.mockRejectedValueOnce(new GatewayRequestError(status, 'COR-test'));
    render(await page({ ...query(), resumeEvaluation: 'unverified', next: '/private' }));
    expect(
      screen.getByText(
        status === 403 || status === 404
          ? 'دسترسی به مراحل تأیید این استعلام امکان‌پذیر نیست.'
          : unavailable,
      ),
    ).toBeInTheDocument();
    if ([408, 429, 503].includes(status)) {
      const retry = linkUrl(retryStages);
      expect(Object.fromEntries(retry.searchParams)).toEqual({ ...query(), retryApprovals: '1' });
      expect(screen.getByText('COR-test')).toBeInTheDocument();
    } else {
      expect(screen.queryByRole('link', { name: retryStages })).toBeNull();
    }
    expect(screen.queryByRole('button', { name: 'تلاش دوباره' })).toBeNull();
    expect(screen.queryByText(empty)).toBeNull();
    expect(read.mock.calls.map(([request]) => request.path)).toEqual([root, endpoint]);
  },
);

it('discards the open panel on organization switch and binds fresh reads to the new tenant', async () => {
  reply(rfq);
  reply({ items: [{ ...pending, terms }] });
  const view = render(await page());
  expect(view.container).toHaveTextContent(terms.quotationId);
  expect(screen.getByText(step.label)).toBeInTheDocument();
  const other = {
    ...buyer,
    organizationId: 'ORG-B',
    accessToken: actingAccessToken('ORG-B', ['PROCUREMENT_USER'], { rasta_uid: 'USR-test' }),
  };
  jest.mocked(currentSession).mockResolvedValue(other);
  const otherDetail = { ...rfq, organizationId: 'ORG-B' };
  reply(otherDetail);
  view.rerender(await page(query(buyer)));
  expect(screen.queryByText(step.label)).toBeNull();
  expect(view.container).not.toHaveTextContent(terms.quotationId);
  expect(view.container).not.toHaveTextContent('ریال');
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([root, endpoint, root]);
  reply(otherDetail);
  reply({ items: [] });
  view.rerender(await page(query(other)));
  expect(screen.getByText(empty)).toBeInTheDocument();
  expect(
    read.mock.calls
      .filter(([request]) => request.path === endpoint)
      .map(([request]) => request.credential.organizationId),
  ).toEqual(['ORG-A', 'ORG-B']);
});

it.each([
  { review: '1' },
  { evaluation: 'compare' },
  { ranked: 'QOT_PRIVATE' },
  { assess: '1' },
  { ctx: 'stale' },
  { approvals: ['1', '1'] },
])('avoids combined or stale disclosures %p', async (extra) => {
  reply(rfq);
  render(await page({ ...query(), ...extra }));
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([root]);
});

it('keeps a supplier from opening approval progress or fetching a bid through this panel', async () => {
  const supplier = {
    ...buyer,
    organizationId: 'ORG-B',
    accessToken: actingAccessToken('ORG-B', ['SUPPLIER'], { rasta_uid: 'USR-supplier' }),
  };
  jest.mocked(currentSession).mockResolvedValue(supplier);
  reply(rfq);
  render(await page({ ...query(supplier), side: 'SUPPLIER' }));
  expect(screen.getByText('مشخصات استعلام')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'بازگشت به دعوت‌های تأمین‌کننده' })).toBeInTheDocument();
  expect(screen.queryByText('پیگیری تأیید سفارش خرید')).toBeNull();
  expect(screen.queryByRole('link', { name: /مراحل تأیید/ })).toBeNull();
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([root]);
});

it.each(['SUPPLIER', 'UNION_ADMIN', 'SYSTEM_ADMIN', 'AUDITOR'])(
  'blocks mixed %s access before the gateway',
  async (role) => {
    const global = role === 'SYSTEM_ADMIN';
    const session = {
      ...buyer,
      accessToken: actingAccessToken(
        'ORG-A',
        global ? ['PROCUREMENT_USER'] : ['PROCUREMENT_USER', role],
        {
          rasta_uid: 'USR-test',
          realm_access: { roles: global ? [role] : [] },
        },
      ),
    };
    expect(await approvalStatus.fetchRfqApprovalStatus(session, rfq)).toEqual({
      kind: 'FORBIDDEN',
    });
    expect(read).not.toHaveBeenCalled();
  },
);

it('refuses foreign, premature and unlinked reads before the gateway', async () => {
  expect(
    await approvalStatus.fetchRfqApprovalStatus(buyer, { ...awarded, organizationId: 'ORG-B' }),
  ).toEqual({ kind: 'FORBIDDEN' });
  expect(
    await approvalStatus.fetchRfqApprovalStatus(buyer, { ...rfq, organizationId: 'ORG-B' }),
  ).toEqual({
    kind: 'FORBIDDEN',
  });
  expect(
    await approvalStatus.fetchRfqApprovalStatus(buyer, { ...rfq, status: 'EVALUATING' }),
  ).toEqual({
    kind: 'FORBIDDEN',
  });
  const unlinked = { ...buyer, accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER']) };
  expect(await approvalStatus.fetchRfqApprovalStatus(unlinked, rfq)).toEqual({ kind: 'FORBIDDEN' });
  expect(read).not.toHaveBeenCalled();
});
