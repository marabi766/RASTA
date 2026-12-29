import { fireEvent, render, screen, within } from '@testing-library/react';

import { currentSession } from '@/server/current-session';
import {
  callGateway,
  callGatewayWrite,
  GatewayOutcomeUnknownError,
  GatewayRequestError,
} from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import { rankedQuotationTag, type BuyerEvaluation, type RfqDetail } from '@/server/rfqs';
import type { WebSession } from '@/server/session';
import { rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import DiscoveryPage from '../page';
import RfqPage from './page';
import { RfqFinalizeForm } from './RfqFinalizeForm';
import { checkFinalization, submitFinalization } from './evaluation-actions';

jest.mock('./evaluation-actions', () => ({
  submitFinalization: jest.fn(),
  checkFinalization: jest.fn(),
}));

jest.mock('next/navigation', () => ({
  ...jest.requireActual('next/navigation'),
  notFound: () => {
    throw new Error('not found');
  },
  useRouter: () => ({ refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: () => 'NO_SESSION',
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
  version: 3,
  status: 'EVALUATING',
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
const read = jest.mocked(callGateway);
const actions = jest.requireActual<typeof import('./evaluation-actions')>('./evaluation-actions');
const originalUrl = window.location.href;
const detailPath = '/procurement/discovery/' + rfq.id;

function rankingHref(origin: Record<string, string> = {}): string {
  const query = new URLSearchParams({
    side: 'BUYER',
    ...origin,
    evaluation: '1',
    ctx: pageContext(buyer),
  });
  return detailPath + '?' + query;
}

beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'synthetic-test-session-key-for-preview-only',
    RASTA_PROVINCE_PROFILE: rfqProfile,
    WEB_PROCUREMENT_DEMAND_ROLES: 'ORGANIZATION_ADMIN,PROCUREMENT_USER',
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: 'ORGANIZATION_ADMIN',
  });
  jest.resetAllMocks();
  jest.mocked(currentSession).mockResolvedValue(buyer);
});

afterEach(() => {
  window.history.replaceState(null, '', originalUrl);
});

it('replaces uncertain finalization with read-only checks of the original target', async () => {
  const write = jest.mocked(submitFinalization);
  const check = jest.mocked(checkFinalization);
  write.mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'COR-1', baseline: 'signed' });
  const original = { kind: 'UNCONFIRMED', correlationId: 'COR-1' } as const;
  check
    .mockResolvedValueOnce({ ...original, status: 'PENDING' })
    .mockResolvedValueOnce({ ...original, status: 'UNAVAILABLE' });
  const props = { csrfToken: 'csrf', refreshHref: rankingHref() };
  const view = render(<RfqFinalizeForm {...props} baseline="signed" />);
  function expectStatusCheckOnly(): void {
    expectNoFinalization();
    const action = screen.getByRole('button');
    expect(action).toHaveAccessibleName('بررسی وضعیت ارزیابی بدون ارسال دوباره');
    expect(action).toBeEnabled();
    expect(screen.getByRole('link', { name: 'تازه‌سازی وضعیت ارزیابی' })).toHaveAttribute(
      'href',
      props.refreshHref,
    );
    expect(view.container.querySelectorAll('form')).toHaveLength(1);
    expect(view.container.querySelector('[name="confirm"]')).toBeNull();
    expect(view.container).not.toHaveTextContent(/رتبه موقت|رتبه نهایی|ارزیابی نهایی شده است/);
  }

  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button'));
  const button = await screen.findByRole('button', { name: /بررسی وضعیت ارزیابی/ });
  expectStatusCheckOnly();
  expect(button.closest('form')).toHaveAttribute('dir', 'rtl');
  view.rerender(<RfqFinalizeForm {...props} baseline="replacement" />);
  expectStatusCheckOnly();
  fireEvent.click(button);
  await screen.findByText(/هنوز نهایی نشده/);
  expectStatusCheckOnly();
  fireEvent.click(button);
  await screen.findByText(/بررسی وضعیت ممکن نشد/);
  expectStatusCheckOnly();
  expect(screen.queryByText(/هنوز نهایی نشده/)).toBeNull();
  expect(screen.getByText(/COR-1/)).toBeVisible();
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0]?.[1].get('confirm')).toBe('freeze');
  expect(check).toHaveBeenCalledTimes(2);
  for (const [previous, data] of check.mock.calls) {
    expect(previous).toMatchObject(original);
    expect([...data.entries()]).toEqual([
      ['csrf', 'csrf'],
      ['baseline', 'signed'],
    ]);
  }
});

const matrix: BuyerEvaluation = {
  rfqId: rfq.id,
  ready: true,
  readinessBlockedBy: null,
  ownScoring: [],
  rows: [{ quotationId: 'QOT-1', totalScaled: '0', rank: 1, tied: false }],
};

const latest: BuyerEvaluation = {
  ...matrix,
  rows: [{ quotationId: 'QOT-2', totalScaled: '0', rank: 1, tied: false }],
};
const renewedBuyer = { ...buyer, csrfToken: 'test-renewed-csrf' };
const otherReviewer = {
  ...buyer,
  accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER'], { rasta_uid: 'USR-other' }),
};
const forbiddenReviewer = {
  ...buyer,
  accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER', 'UNION_ADMIN'], {
    rasta_uid: 'USR-test',
  }),
};

function page(id = rfq.id): Promise<React.JSX.Element> {
  return RfqPage({
    params: Promise.resolve({ id }),
    searchParams: Promise.resolve(Object.fromEntries(new URLSearchParams(window.location.search))),
  });
}

function reply(data: RfqDetail | BuyerEvaluation): void {
  read.mockResolvedValueOnce({ data, correlationId: 'COR-test' });
}

function rankingPage(session: WebSession, detail = rfq): Promise<React.JSX.Element> {
  jest.mocked(currentSession).mockResolvedValue(session);
  reply(detail);
  reply({ ...matrix, rfqId: detail.id });
  return page(detail.id);
}

async function openRanking(origin: Record<string, string>): Promise<ReturnType<typeof render>> {
  const query = new URLSearchParams({
    side: 'BUYER',
    ...origin,
    evaluation: '1',
    ctx: pageContext(buyer),
    ranked: rankedQuotationTag(rfq, 'QOT-2'),
    returnTo: '/other',
  });
  window.history.replaceState(null, '', detailPath + '?' + query + '#rfq-evaluation');
  const view = render(await rankingPage(buyer));
  expect(screen.getByText('QOT-1')).toBeVisible();
  return view;
}

function signedBaseline(): string {
  const consent = screen.getByRole('checkbox', { name: 'تأیید نهایی شدن ارزیابی' });
  const baseline = new FormData(consent.closest('form')!).get('baseline');
  if (typeof baseline !== 'string' || !baseline) throw new Error('Missing finalization baseline');
  return baseline;
}

function confirmFinalization(): void {
  const confirm = screen.getByRole('checkbox');
  jest.mocked(submitFinalization).mockImplementationOnce(actions.submitFinalization);
  fireEvent.click(confirm);
  expect(confirm).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'نهایی کردن ارزیابی' }));
}

async function freshReviewLink(): Promise<HTMLAnchorElement> {
  const refresh = await screen.findByRole<HTMLAnchorElement>('link', {
    name: 'تازه‌سازی وضعیت ارزیابی',
  });
  expect(refresh.closest('[dir]')).toHaveAttribute('dir', 'rtl');
  expect(refresh.closest('form')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  return refresh;
}

async function submitForRefresh(): Promise<HTMLAnchorElement> {
  confirmFinalization();
  const refresh = await freshReviewLink();
  expect(screen.queryByText('نهایی کردن ارزیابی')).toBeNull();
  return refresh;
}

function followLink(view: ReturnType<typeof render>, link: HTMLAnchorElement): URL {
  // jsdom cannot navigate. Only follow the link if React allowed the native GET.
  let destination = '';
  window.addEventListener(
    'click',
    (event) => {
      if (!event.defaultPrevented) destination = link.href;
      event.preventDefault();
    },
    { once: true },
  );
  fireEvent.click(link);
  expect(destination).not.toBe('');
  view.unmount();
  window.history.replaceState(null, '', destination);
  return new URL(destination);
}

async function refreshAfterReload(
  detail: RfqDetail,
  evaluation?: BuyerEvaluation | 503 | 403,
): Promise<string> {
  const origin = { status: 'EVALUATING', cursor: 'next-page' };
  const view = await openRanking(origin);
  const original = signedBaseline();

  // The actual action must reject the stale CSRF before reaching the gateway.
  jest.mocked(currentSession).mockResolvedValue(renewedBuyer);
  const destination = followLink(view, await submitForRefresh());
  expect(destination.href).toBe(window.location.origin + rankingHref(origin));
  reply(detail);
  if (typeof evaluation === 'number')
    read.mockRejectedValueOnce(new GatewayRequestError(evaluation, 'COR-test'));
  else if (evaluation) reply(evaluation);
  render(await page());

  expect(screen.queryByText('تازه‌سازی وضعیت ارزیابی')).toBeNull();
  expect(screen.queryByText('QOT-1')).toBeNull();
  const rfqPath = '/v1/rfqs/' + rfq.id;
  const rankingPath = rfqPath + '/evaluation';
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([
    rfqPath,
    rankingPath,
    rfqPath,
    ...(evaluation ? [rankingPath] : []),
  ]);
  expect(submitFinalization).toHaveBeenCalledTimes(1);
  expect(checkFinalization).not.toHaveBeenCalled();
  expect(callGatewayWrite).not.toHaveBeenCalled();
  return original;
}

function expectNoFinalization(): void {
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByText('نهایی کردن ارزیابی')).toBeNull();
}

function expectFreshFinalization(session: WebSession, original: string): void {
  const consent = screen.getByRole('checkbox', { name: 'تأیید نهایی شدن ارزیابی' });
  expect(consent).toBeRequired();
  expect(consent).not.toBeChecked();
  expect(consent).toHaveAttribute('autocomplete', 'off');
  expect(screen.getByRole('button', { name: 'نهایی کردن ارزیابی' })).toBeEnabled();
  const fields = new FormData(consent.closest('form')!);
  expect(fields.has('confirm')).toBe(false);
  expect(fields.get('csrf')).toBe(session.csrfToken);
  expect(fields.get('baseline')).toBeTruthy();
  expect(fields.get('baseline')).not.toBe(original);
}

async function refuseFinalization(): Promise<void> {
  jest.mocked(currentSession).mockResolvedValueOnce(null);
  confirmFinalization();
  await screen.findByText(/نشست شما پایان یافته است/);
  expect(screen.getByRole('button', { name: 'نهایی کردن ارزیابی' })).toBeDisabled();
}

async function followRefusedReview(): Promise<{ original: string; refused: FormData }> {
  const origin = { status: 'EVALUATING', cursor: 'next-page' };
  const view = await openRanking(origin);
  const original = signedBaseline();
  await refuseFinalization();
  const evaluation = screen.getByRole('region', { name: 'ارزیابی پیشنهادها' });
  expect(evaluation.querySelector('form, [name="baseline"], [name="confirm"]')).toBeNull();
  const destination = followLink(view, await freshReviewLink());
  expect(destination.href).toBe(window.location.origin + rankingHref(origin));
  expect(submitFinalization).toHaveBeenCalledTimes(1);
  expect(checkFinalization).not.toHaveBeenCalled();
  expect(callGatewayWrite).not.toHaveBeenCalled();
  const refused = jest.mocked(submitFinalization).mock.calls[0]![1];
  expect(refused.get('csrf')).toBe(buyer.csrfToken);
  expect(refused.get('baseline')).toBe(original);
  expect(refused.get('confirm')).toBe('freeze');
  return { original, refused };
}

function expectFinalizationWrite(): void {
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
  expect(callGatewayWrite).toHaveBeenCalledWith(
    expect.objectContaining({
      path: '/v1/rfqs/' + rfq.id + '/evaluate',
      method: 'POST',
      body: { expectedVersion: rfq.version },
      credential: expect.objectContaining({ organizationId: buyer.organizationId }),
      idempotencyKey: expect.any(String),
    }),
  );
}

it('requires renewed consent for the current ranking after a refused finalization', async () => {
  const { original } = await followRefusedReview();
  jest.mocked(currentSession).mockResolvedValue(renewedBuyer);
  reply(rfq);
  reply(latest);
  render(await page());
  expect(screen.getByText('QOT-2')).toBeVisible();
  expect(document.body).not.toHaveTextContent(/QOT-1|نشست شما پایان یافته است/);
  expectFreshFinalization(renewedBuyer, original);
  const fresh = signedBaseline();
  fireEvent.click(screen.getByRole('button', { name: 'نهایی کردن ارزیابی' }));
  expect(submitFinalization).toHaveBeenCalledTimes(1);
  expect(callGatewayWrite).not.toHaveBeenCalled();

  jest
    .mocked(callGatewayWrite)
    .mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'COR-renewed', 'TRANSPORT'));
  await submitForRefresh();
  expect(screen.getByText(/COR-renewed/)).toBeVisible();
  expect(screen.queryByText(/ارزیابی نهایی شده است/)).toBeNull();
  expect(submitFinalization).toHaveBeenCalledTimes(2);
  const renewed = jest.mocked(submitFinalization).mock.calls[1]![1];
  expect(renewed.get('baseline')).toBe(fresh);
  expect(renewed.get('csrf')).toBe(renewedBuyer.csrfToken);
  expect(renewed.get('confirm')).toBe('freeze');
  expectFinalizationWrite();
});

function expectReviewDenied(): void {
  expectNoFinalization();
  expect(screen.queryByRole('button', { name: /بررسی وضعیت ارزیابی/ })).toBeNull();
  expect(document.body).not.toHaveTextContent(/QOT-1|تازه‌سازی وضعیت ارزیابی/);
  const path = '/v1/rfqs/' + rfq.id;
  expect(read.mock.calls.map(([request]) => request.path)).toEqual([
    path,
    path + '/evaluation',
    path,
  ]);
  expect(checkFinalization).not.toHaveBeenCalled();
  expect(submitFinalization).toHaveBeenCalledTimes(1);
}

it('blocks review and replay of the refused decision after losing review access', async () => {
  const { refused } = await followRefusedReview();
  // Keep the original buyer, organization and CSRF so only review permission changes.
  jest.mocked(currentSession).mockResolvedValue(forbiddenReviewer);
  reply(rfq);
  render(await page());
  expectReviewDenied();
  await expect(actions.submitFinalization(null, refused)).resolves.toEqual({ kind: 'RELOAD' });
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('requires fresh consent when the signed baseline rotates before submission', async () => {
  const view = await openRanking({});
  const consent = screen.getByRole('checkbox');
  fireEvent.click(consent);
  expect(consent).toBeChecked();
  const original = signedBaseline();
  view.rerender(await rankingPage(buyer));
  expectFreshFinalization(buyer, original);
  expect(submitFinalization).not.toHaveBeenCalled();
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it.each([
  ['reviewer', otherReviewer, rfq],
  ['subject', { ...buyer, subject: 'other' }, rfq],
  ['login', renewedBuyer, rfq],
  [
    'platform identity',
    {
      ...buyer,
      accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER'], { sub: 'USR-test' }),
    },
    rfq,
  ],
  [
    'membership set',
    {
      ...buyer,
      accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER'], {
        rasta_uid: 'USR-test',
        org_ids: ['ORG-A', 'ORG-B'],
      }),
    },
    rfq,
  ],
  [
    'role set',
    {
      ...buyer,
      accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR-test' }),
    },
    rfq,
  ],
  ['RFQ', buyer, { ...rfq, id: 'RFQ_01J00000000000000000000001' }],
] as const)('clears a refusal when the %s changes in place', async (_, session, detail) => {
  const view = await openRanking({});
  const original = signedBaseline();
  await refuseFinalization();
  view.rerender(await rankingPage(session, detail));
  expect(screen.queryByText(/نشست شما پایان یافته است/)).toBeNull();
  expectFreshFinalization(session, original);
  expect(submitFinalization).toHaveBeenCalledTimes(1);
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

async function unresolvedFinalization(): Promise<{
  view: ReturnType<typeof render>;
  original: string;
}> {
  const view = await openRanking({});
  const original = signedBaseline();
  jest
    .mocked(callGatewayWrite)
    .mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'COR-original', 'TRANSPORT'));
  await submitForRefresh();
  expect(screen.getByText(/COR-original/)).toBeVisible();
  return { view, original };
}

it('keeps only the original readback for the same authority and drops it for another reviewer', async () => {
  const { view, original } = await unresolvedFinalization();
  view.rerender(
    await rankingPage({
      ...buyer,
      accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER'], {
        rasta_uid: 'USR-test',
        iat: buyer.issuedAt,
      }),
    }),
  );
  expectNoFinalization();
  expect(screen.getByText(/COR-original/)).toBeVisible();
  jest.mocked(checkFinalization).mockImplementationOnce(actions.checkFinalization);
  reply(rfq);
  fireEvent.click(screen.getByRole('button', { name: /بررسی وضعیت ارزیابی بدون ارسال دوباره/ }));
  await screen.findByText(/هنوز نهایی نشده/);
  expectNoFinalization();
  expect([...jest.mocked(checkFinalization).mock.calls[0]![1].entries()]).toEqual([
    ['csrf', buyer.csrfToken],
    ['baseline', original],
  ]);
  view.rerender(await rankingPage(otherReviewer));
  expect(
    screen.queryAllByText(/COR-original|هنوز نهایی نشده|تازه‌سازی وضعیت ارزیابی/),
  ).toHaveLength(0);
  expect(screen.queryByRole('button', { name: /بررسی وضعیت ارزیابی/ })).toBeNull();
  expectFreshFinalization(otherReviewer, original);
  expect(checkFinalization).toHaveBeenCalledTimes(1);
  expect(submitFinalization).toHaveBeenCalledTimes(1);
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});

it('drops private readback when buyer detail remains accessible but review is forbidden', async () => {
  const { view } = await unresolvedFinalization();
  expect(screen.getByText('QOT-1')).toBeVisible();
  jest.mocked(currentSession).mockResolvedValue(forbiddenReviewer);
  reply(rfq);
  view.rerender(await page());
  expectReviewDenied();
  expect(document.body).not.toHaveTextContent(/COR-original/);
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});

it.each([
  { status: 'invalid', cursor: 'discard' },
  { status: 'EVALUATING', cursor: '  ' },
])('drops the entire invalid queue origin %j on reload', async (origin) => {
  const view = await openRanking(origin);
  jest.mocked(currentSession).mockResolvedValue(renewedBuyer);
  const destination = followLink(view, await submitForRefresh());
  expect(destination.href).toBe(window.location.origin + rankingHref());
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it.each([
  ['buyer', 'EVALUATING', 'بازگشت به استعلام‌های سازمان'],
  ['aggregations', 'OPEN', 'بازگشت به خریدهای تجمیعی'],
] as const)(
  'returns to the filtered %s queue after a lost response and rechecks access',
  async (view, status, backLabel) => {
    const cursor = 'page+2&ranked=other#tail';
    const origin: Record<string, string> =
      view === 'buyer' ? { status, cursor } : { from: view, status, cursor };
    const initial = await openRanking(origin);
    jest
      .mocked(callGatewayWrite)
      .mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'COR-lost', 'TRANSPORT'));
    const refresh = await submitForRefresh();
    expect(screen.getByText(/COR-lost/)).toBeVisible();
    expect(screen.queryByText(/ارزیابی نهایی شده است/)).toBeNull();
    const rfqPath = '/v1/rfqs/' + rfq.id;
    expectFinalizationWrite();

    const rankingUrl = followLink(initial, refresh);
    const ctx = pageContext(buyer);
    expect(rankingUrl.href).toBe(window.location.origin + rankingHref(origin));
    reply({ ...rfq, status: 'EVALUATED', version: rfq.version + 1 });
    reply(latest);
    const ranking = render(await page());
    expectNoFinalization();
    expect(screen.getByText('QOT-2')).toBeVisible();
    expect(document.body).not.toHaveTextContent(/QOT-1|COR-lost|پنهان کردن جزئیات/);

    const back = screen.getByRole<HTMLAnchorElement>('link', { name: backLabel });
    const queueUrl = followLink(ranking, back);
    const queueQuery = new URLSearchParams({ view, status, cursor, ctx });
    expect(queueUrl.href).toBe(window.location.origin + '/procurement/discovery?' + queueQuery);
    const queueProps = { searchParams: Promise.resolve(Object.fromEntries(queueUrl.searchParams)) };
    read.mockResolvedValueOnce({
      data: { items: [], nextCursor: null },
      correlationId: 'COR-list',
    });
    const queue = render(await DiscoveryPage(queueProps));
    expect(screen.getByRole('combobox')).toHaveValue(status);
    queue.unmount();

    jest.mocked(currentSession).mockResolvedValue({
      ...buyer,
      accessToken: actingAccessToken('ORG-A', ['SUPPLIER'], { rasta_uid: 'USR-test' }),
    });
    await expect(DiscoveryPage(queueProps)).rejects.toThrow('not found');
    window.history.replaceState(null, '', rankingUrl.href);
    await expect(page()).rejects.toThrow('not found');
    const listPath = view === 'buyer' ? '/v1/rfqs?side=BUYER&' : '/v1/aggregations?';
    const filters = new URLSearchParams({ limit: '20', status, cursor });
    expect(read.mock.calls.map(([request]) => request.path)).toEqual([
      rfqPath,
      rfqPath + '/evaluation',
      rfqPath,
      rfqPath + '/evaluation',
      listPath + filters,
    ]);
    expect(submitFinalization).toHaveBeenCalledTimes(1);
    expect(callGatewayWrite).toHaveBeenCalledTimes(1);
    expect(checkFinalization).not.toHaveBeenCalled();
  },
);

it('shows only the current frozen ranking when another evaluator has finalized', async () => {
  await refreshAfterReload({ ...rfq, status: 'EVALUATED', version: rfq.version + 1 }, latest);
  expectNoFinalization();
  const evaluation = screen.getByRole('region', { name: 'ارزیابی پیشنهادها' });
  const ranking = within(evaluation);
  expect(ranking.getByText(/ارزیابی نهایی شده است/)).toBeVisible();
  expect(evaluation).not.toHaveTextContent(/رتبه موقت|QOT-1/);
  expect(evaluation.querySelector('form, [name="baseline"], [name="confirm"]')).toBeNull();
  expect(ranking.queryByRole('button')).toBeNull();

  const row = within(ranking.getByRole('listitem'));
  expect(row.getByText('QOT-2')).toBeVisible();
  expect(row.getByText('رتبه نهایی')).toBeVisible();
  expect(row.getByText('۱')).toBeVisible();
  expect(row.getByRole('link')).toHaveAccessibleName(/^مشاهده .*پیشنهاد QOT-2$/);
});

it('requires a new confirmation with fresh signed fields when still eligible', async () => {
  const original = await refreshAfterReload(rfq, latest);
  expect(screen.getByText('QOT-2')).toBeVisible();
  expectFreshFinalization(renewedBuyer, original);
});

it('withholds the form when scoring is no longer complete', async () => {
  await refreshAfterReload(rfq, {
    ...matrix,
    ready: false,
    readinessBlockedBy: 'INCOMPLETE_SCORING',
    rows: [],
  });
  expectNoFinalization();
  expect(screen.getByText(/امتیازدهی به برخی پیشنهادهای واجد شرایط کامل نیست/)).toBeVisible();
});

it.each([
  [503, 'مشاهده ارزیابی ممکن نشد.'],
  [403, 'دسترسی به ارزیابی این استعلام امکان‌پذیر نیست.'],
] as const)('discards the previous ranking on refresh failure (%s)', async (status, message) => {
  await refreshAfterReload(rfq, status);
  expectNoFinalization();
  expect(screen.getByText(message)).toBeVisible();
  expect(document.body).not.toHaveTextContent(/رتبه موقت|رتبه نهایی|ارزیابی نهایی شده است/);
});

it('stops before reading the ranking for a foreign buyer projection', async () => {
  await refreshAfterReload({ ...rfq, organizationId: 'ORG-B' });
  expectNoFinalization();
  expect(screen.getByText('استعلام یافت نشد')).toBeVisible();
  expect(document.body).not.toHaveTextContent(/ORG-B|رتبه موقت|رتبه نهایی|ارزیابی نهایی شده است/);
});
