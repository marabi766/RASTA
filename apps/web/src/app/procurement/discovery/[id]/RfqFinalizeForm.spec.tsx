import { fireEvent, render, screen, within } from '@testing-library/react';

import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import type { BuyerEvaluation, RfqDetail } from '@/server/rfqs';
import type { WebSession } from '@/server/session';
import { rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import RfqPage from './page';
import { RfqFinalizeForm } from './RfqFinalizeForm';
import { checkFinalization, submitFinalization } from './evaluation-actions';

jest.mock('./evaluation-actions', () => ({
  submitFinalization: jest.fn(),
  checkFinalization: jest.fn(),
}));

jest.mock('next/navigation', () => ({
  ...jest.requireActual('next/navigation'),
  useRouter: () => ({ refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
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
const originalUrl = window.location.href;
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
  const view = render(<RfqFinalizeForm csrfToken="csrf" baseline="signed" />);
  function expectStatusCheckOnly(): void {
    expectNoFinalization();
    const action = screen.getByRole('button');
    expect(action).toHaveAccessibleName('بررسی وضعیت ارزیابی بدون ارسال دوباره');
    expect(action).toBeEnabled();
    expect(view.container.querySelectorAll('form')).toHaveLength(1);
    expect(view.container.querySelector('[name="confirm"]')).toBeNull();
    expect(view.container).not.toHaveTextContent(/رتبه موقت|رتبه نهایی|ارزیابی نهایی شده است/);
  }

  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button'));
  const button = await screen.findByRole('button', { name: /بررسی وضعیت ارزیابی/ });
  expectStatusCheckOnly();
  expect(button.closest('form')).toHaveAttribute('dir', 'rtl');
  view.rerender(<RfqFinalizeForm csrfToken="csrf" baseline="replacement" />);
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

async function renderPage(): Promise<ReturnType<typeof render>> {
  const page = await RfqPage({
    params: Promise.resolve({ id: rfq.id }),
    searchParams: Promise.resolve(Object.fromEntries(new URLSearchParams(window.location.search))),
  });
  return render(page);
}

function reply(data: RfqDetail | BuyerEvaluation): void {
  read.mockResolvedValueOnce({ data, correlationId: 'COR-test' });
}

async function refreshAfterReload(
  detail: RfqDetail,
  evaluation?: BuyerEvaluation | 503 | 403,
): Promise<FormDataEntryValue | null> {
  const query = new URLSearchParams({ side: 'BUYER', evaluation: '1', ctx: pageContext(buyer) });
  const path = '/procurement/discovery/' + rfq.id + '?' + query.toString();
  window.history.replaceState(null, '', path + '&ranked=saved#rfq-evaluation');
  reply(rfq);
  reply(matrix);
  const view = await renderPage();
  expect(screen.getByText('QOT-1')).toBeVisible();
  const confirm = screen.getByRole('checkbox');
  const original = new FormData(confirm.closest('form')!).get('baseline');
  expect(original).toBeTruthy();

  // The actual action must reject the stale CSRF before reaching the gateway.
  jest.mocked(currentSession).mockResolvedValue(renewedBuyer);
  jest
    .mocked(submitFinalization)
    .mockImplementationOnce(
      jest.requireActual<typeof import('./evaluation-actions')>('./evaluation-actions')
        .submitFinalization,
    );
  fireEvent.click(confirm);
  expect(confirm).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'نهایی کردن ارزیابی' }));
  const refresh = await screen.findByRole<HTMLAnchorElement>('link', {
    name: 'تازه‌سازی وضعیت ارزیابی',
  });
  expect(refresh.closest('[dir]')).toHaveAttribute('dir', 'rtl');
  expect(refresh.closest('form')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByText('نهایی کردن ارزیابی')).toBeNull();

  // jsdom cannot navigate. Only follow the link if React allowed the native GET.
  let destination = '';
  window.addEventListener(
    'click',
    (event) => {
      if (!event.defaultPrevented) destination = refresh.href;
      event.preventDefault();
    },
    { once: true },
  );
  fireEvent.click(refresh);
  expect(destination).toBe(window.location.origin + path);
  view.unmount();
  window.history.replaceState(null, '', destination);
  reply(detail);
  if (typeof evaluation === 'number')
    read.mockRejectedValueOnce(new GatewayRequestError(evaluation, 'COR-test'));
  else if (evaluation) reply(evaluation);
  await renderPage();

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
  const fresh = screen.getByRole('checkbox');
  expect(fresh).not.toBeChecked();
  expect(fresh).toBeRequired();
  expect(fresh).toHaveAttribute('autocomplete', 'off');
  const fields = new FormData(fresh.closest('form')!);
  expect(fields.has('confirm')).toBe(false);
  expect(fields.get('csrf')).toBe(renewedBuyer.csrfToken);
  expect(fields.get('baseline')).toBeTruthy();
  expect(fields.get('baseline')).not.toBe(original);
  expect(screen.getByRole('button', { name: 'نهایی کردن ارزیابی' })).toBeEnabled();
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
