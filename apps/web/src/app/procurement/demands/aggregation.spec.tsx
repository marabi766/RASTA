import { act, fireEvent, render, screen, within } from '@testing-library/react';

import { MAX_QUANTITY } from '@/lib/demand-commands';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { currentSession } from '@/server/current-session';
import { submitDemand } from '@/server/demand-commands';
import { callGateway } from '@/server/gateway';
import type { WebSession } from '@/server/session';
import { useUnresolvedStore } from '@/server/unresolved-request';
import { memoryUnresolvedStore } from '@/server/unresolved-request-store';
import type { AggregationRecord } from '@/server/demands';
import { moduleEnabled } from '@/server/province';
import { procurementProfile } from '@/test/procurement/profiles';
import { boundQuery } from '@/test/page-context';
import { actingAccessToken } from '@/test/session-token';
import AggregationPage from '../discovery/aggregations/[id]/page';
import { aggregationProduct } from './aggregation-product';
import DemandsPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/demands', () => ({
  ...jest.requireActual('@/server/demands'),
  fetchDemands: jest.fn().mockResolvedValue({ kind: 'OK', data: { items: [], nextCursor: null } }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
}));
jest.mock('@/server/demand-commands', () => ({
  ...jest.requireActual('@/server/demand-commands'),
  submitDemand: jest.fn(),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn() }) }));

Object.assign(process.env, {
  RASTA_PROVINCE_PROFILE: procurementProfile,
  WEB_PROCUREMENT_DEMAND_ROLES: 'PROCUREMENT_USER',
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 's'.repeat(32),
});

function buyer(organizationId: string): WebSession {
  return {
    subject: 'user-1',
    username: 'buyer',
    organizationId,
    accessToken: actingAccessToken(organizationId, ['PROCUREMENT_USER'], {
      sub: 'user-1',
      rasta_uid: 'USR_1',
    }),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
}

const session = buyer('ORG-A');
const now = Date.now();
const hour = 3_600_000;
const open: AggregationRecord = {
  id: 'AGG-1',
  organizationId: 'ORG-A',
  productId: 'PRD_01J00000000000000000000001',
  status: 'OPEN',
  openedAt: new Date(now - hour).toISOString(),
  closesAt: new Date(now + hour).toISOString(),
  totalQuantity: 3,
  demandCount: 1,
  extensionCount: 0,
  setting: { windowHours: 2, minQuantity: 3, shortfallPolicy: 'CLOSE', settingVersion: 1 },
  closedAt: null,
  cancelledAt: null,
  cancelReason: null,
  rfqId: null,
  version: 1,
};
const short = {
  ...open,
  totalQuantity: 7,
  setting: { ...open.setting, minQuantity: 10 },
};
const expired = {
  ...short,
  openedAt: new Date(now - 3 * hour).toISOString(),
  closesAt: open.openedAt,
};
const actionName = 'ثبت نیاز برای همین کالا';
const source = { fromAggregation: open.id };

function detail(): Promise<React.JSX.Element> {
  return AggregationPage({ params: Promise.resolve({ id: open.id }) });
}

function page(params = boundQuery(session, source)): Promise<React.JSX.Element> {
  return DemandsPage({ searchParams: Promise.resolve(params) });
}

function form(): HTMLFormElement {
  return screen.getByRole('button', { name: 'ثبت نیاز' }).closest('form')!;
}

function editQuantity(value: string): void {
  fireEvent.change(form().querySelector('[name="quantity"]')!, { target: { value } });
}

const previewName = { name: 'برآورد تجمیع' };
const fillName = { name: /درج مقدار باقی‌مانده تا آستانه/ };

beforeEach(() => {
  jest.clearAllMocks();
  useUnresolvedStore(memoryUnresolvedStore());
  jest.mocked(currentSession).mockResolvedValue(session);
  jest.mocked(callGateway).mockResolvedValue({ data: open, correlationId: 'detail' });
  jest.mocked(submitDemand).mockResolvedValue({
    kind: 'IN_PROGRESS',
    retryAfterSeconds: 30,
    correlationId: 'submit',
  });
});

it('follows the scoped link without parts, sends only product and entered quantity and preserves the held retry', async () => {
  expect(moduleEnabled('parts')).toBe(false);
  const view = render(await detail());
  const link = screen.getByRole('link', { name: actionName });
  const url = new URL(link.getAttribute('href')!, 'http://localhost');
  expect(url.pathname).toBe('/procurement/demands');
  expect(url.hash).toBe('#demand-create');
  const params = Object.fromEntries(url.searchParams);
  expect(params).toEqual(boundQuery(session, source));
  view.rerender(
    await page({
      ...params,
      q: 'لنت',
      productId: 'PRD_01J00000000000000000000000',
      quantity: '999',
    }),
  );
  expect(screen.queryByRole('searchbox')).toBeNull();
  expect(callGateway).toHaveBeenCalledTimes(2);
  expect(callGateway).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: '/v1/aggregations/AGG-1' }),
  );

  const fresh = form();
  expect(new FormData(fresh).get('quantity')).toBe('');
  expect(fresh.querySelector<HTMLInputElement>('[name="productId"]')!.readOnly).toBe(true);
  fireEvent.change(fresh.querySelector('[name="quantity"]')!, { target: { value: '۱۲' } });
  const data = new FormData(fresh);
  expect(data.getAll('productId')).toEqual([open.productId]);
  expect(data.get(CSRF_FIELD)).toBe(session.csrfToken);
  await act(async () => {
    fireEvent.submit(fresh);
  });
  expect(submitDemand).toHaveBeenCalledTimes(1);
  expect(submitDemand).toHaveBeenCalledWith(
    session,
    { productId: open.productId, quantity: 12 },
    data.get(SUBMISSION_FIELD),
    expect.any(Number),
  );
  expect(new FormData(fresh).getAll('productId')).toEqual([open.productId]);
  expect(new FormData(fresh).getAll('quantity')).toEqual(['12']);
  expect(screen.queryByRole('region', previewName)).toBeNull();

  view.rerender(await page(boundQuery(session, { fromAggregation: 'AGG-2' })));
  expect(callGateway).toHaveBeenCalledTimes(2);
  const held = new FormData(form());
  expect(held.get('productId')).toBe('');
  for (const field of [SUBMISSION_FIELD, REPLAY_FIELD]) {
    expect(held.get(field)).toBe(data.get(field));
  }
});

it('projects below, at and above the authorized threshold without sending a command', async () => {
  jest.mocked(callGateway).mockResolvedValue({
    data: { ...open, setting: { ...open.setting, minQuantity: 10 } },
    correlationId: 'detail',
  });
  render(
    await page({
      ...boundQuery(session, source),
      totalQuantity: '90',
      minQuantity: '99',
      quantity: '1',
    }),
  );
  const panel = within(screen.getByRole('region', previewName));
  const status = panel.getByRole('status');
  expect(panel.getByText('جمع هنگام بارگذاری').nextElementSibling?.textContent).toBe('۳');
  expect(panel.getByText('آستانه').nextElementSibling?.textContent).toBe('۱۰');
  expect(status.textContent).toBe('');
  for (const [quantity, total, remaining] of [
    [' ۲ ', '۵', '۵'],
    ['٧', '۱۰', '۰'],
    ['9', '۱۲', '۰'],
  ] as const) {
    editQuantity(quantity);
    expect(panel.getByText('جمع برآوردی با نیاز شما').nextElementSibling?.textContent).toBe(total);
    expect(panel.getByText('مقدار باقی‌مانده تا آستانه').nextElementSibling?.textContent).toBe(
      remaining,
    );
  }
  editQuantity(String(MAX_QUANTITY));
  expect(status.textContent).toContain('از سقف مجاز پنجره');
  for (const value of ['0', '1.5', '1e3', String(MAX_QUANTITY + 1), '']) {
    editQuantity(value);
    expect(status.textContent).toBe('');
  }
  expect(callGateway).toHaveBeenCalledTimes(1);
  expect(submitDemand).not.toHaveBeenCalled();
});

it('fills the editable shortfall from 7 to 10 without submitting or changing the retry fields', async () => {
  jest.mocked(callGateway).mockResolvedValue({ data: short, correlationId: 'detail' });
  render(await page());
  const draft = form();
  const before = new FormData(draft);
  expect(before.get('quantity')).toBe('');
  const submit = jest.fn();
  draft.addEventListener('submit', submit);
  const panel = within(screen.getByRole('region', previewName));
  const fill = panel.getByRole('button', fillName);
  expect(fill.textContent).toContain('۳');
  fireEvent.click(fill);
  expect(new FormData(draft).getAll('quantity')).toEqual(['3']);
  expect(panel.getByText('جمع برآوردی با نیاز شما').nextElementSibling?.textContent).toBe('۱۰');
  expect(panel.getByText('مقدار باقی‌مانده تا آستانه').nextElementSibling?.textContent).toBe('۰');
  editQuantity('۲');
  expect(new FormData(draft).get('quantity')).toBe('۲');
  expect(panel.getByText('جمع برآوردی با نیاز شما').nextElementSibling?.textContent).toBe('۹');
  fireEvent.click(fill);
  const after = new FormData(draft);
  expect(after.get('quantity')).toBe('3');
  for (const field of ['productId', CSRF_FIELD, SUBMISSION_FIELD, REPLAY_FIELD]) {
    expect(after.getAll(field)).toEqual(before.getAll(field));
  }
  expect(submit).not.toHaveBeenCalled();
  expect(submitDemand).not.toHaveBeenCalled();
  expect(callGateway).toHaveBeenCalledTimes(1);
});

it.each([10, 11])('offers no fill when the total %i meets or exceeds 10', async (totalQuantity) => {
  jest.mocked(callGateway).mockResolvedValue({
    data: { ...short, totalQuantity },
    correlationId: 'detail',
  });
  render(await page());
  expect(screen.getByRole('region', previewName)).toBeTruthy();
  expect(screen.queryByRole('button', fillName)).toBeNull();
  expect(new FormData(form()).get('quantity')).toBe('');
});

it('rechecks the actual form product on click even without a change event', async () => {
  jest.mocked(callGateway).mockResolvedValue({ data: short, correlationId: 'detail' });
  render(await page());
  const draft = form();
  draft.querySelector<HTMLInputElement>('[name="productId"]')!.value =
    'PRD_01J00000000000000000000002';
  fireEvent.click(screen.getByRole('button', fillName));
  expect(new FormData(draft).get('quantity')).toBe('');
  expect(screen.queryByRole('region', previewName)).toBeNull();
  expect(submitDemand).not.toHaveBeenCalled();
});

it('drops the estimate on a product mismatch and starts a fresh draft for a changed product', async () => {
  jest.mocked(callGateway).mockResolvedValue({ data: short, correlationId: 'detail' });
  const view = render(await page());
  editQuantity('2');
  expect(screen.getByRole('button', fillName)).toBeTruthy();
  expect(screen.getByText('جمع برآوردی با نیاز شما')).toBeTruthy();
  const productId = 'PRD_01J00000000000000000000002';
  fireEvent.change(form().querySelector('[name="productId"]')!, { target: { value: productId } });
  expect(screen.queryByRole('button', fillName)).toBeNull();
  editQuantity('4');
  expect(screen.queryByRole('region', previewName)).toBeNull();
  jest
    .mocked(callGateway)
    .mockResolvedValue({ data: { ...open, productId }, correlationId: 'detail' });
  view.rerender(await page());
  expect(new FormData(form()).get('productId')).toBe(productId);
  expect(new FormData(form()).get('quantity')).toBe('');
  expect(within(screen.getByRole('region', previewName)).getByRole('status').textContent).toBe('');
  expect(submitDemand).not.toHaveBeenCalled();
});

it('ignores a fill click at the deadline before the timer runs', async () => {
  jest.useFakeTimers({ now });
  try {
    jest.mocked(callGateway).mockResolvedValue({ data: short, correlationId: 'detail' });
    render(await page());
    editQuantity('1');
    const fill = screen.getByRole('button', fillName);
    jest.setSystemTime(new Date(short.closesAt));
    fireEvent.click(fill);
    expect(new FormData(form()).get('quantity')).toBe('1');
    expect(submitDemand).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

it('retires the estimate at the closing instant even if the buyer stops typing', async () => {
  jest.useFakeTimers({ now });
  try {
    jest.mocked(callGateway).mockResolvedValue({ data: short, correlationId: 'detail' });
    render(await page());
    editQuantity('۱');
    expect(screen.getByText('جمع برآوردی با نیاز شما')).toBeTruthy();
    act(() => {
      jest.advanceTimersByTime(hour);
    });
    expect(screen.queryByRole('region', previewName)).toBeNull();
    expect(screen.queryByRole('button', fillName)).toBeNull();
    expect(screen.getByText(/مهلت این پنجره گذشته است/)).toBeTruthy();
    editQuantity('2');
    expect(screen.queryByRole('region', previewName)).toBeNull();
    expect(callGateway).toHaveBeenCalledTimes(1);
    expect(submitDemand).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

it('includes the opening instant and excludes the closing instant', () => {
  expect(aggregationProduct(open, open.openedAt)).toBe(open.productId);
  expect(aggregationProduct(open, open.closesAt)).toBeNull();
});

it('gates an OPEN aggregation whose window lasts two microseconds', () => {
  const aggregation = {
    ...open,
    openedAt: '2026-12-01T10:00:00.000001Z',
    closesAt: '2026-12-01T10:00:00.000003Z',
  };

  expect(aggregationProduct(aggregation, '2026-12-01T10:00:00.000000Z')).toBeNull();
  expect(aggregationProduct(aggregation, '2026-12-01T10:00:00.000002Z')).toBe(open.productId);
  expect(aggregationProduct(aggregation, aggregation.closesAt)).toBeNull();
});

it('honors sub-millisecond boundaries with equivalent padded fractions', () => {
  const aggregation = {
    ...open,
    openedAt: '2026-12-01T10:00:00.0000010Z',
    closesAt: '2026-12-01T10:00:00.000003Z',
  };

  expect(aggregationProduct(aggregation, '2026-12-01T10:00:00.000001Z')).toBe(open.productId);
  expect(aggregationProduct(aggregation, '2026-12-01T10:00:00.0000030Z')).toBeNull();
});

it.each([
  ['expired before sweep', expired],
  ['closed', { ...expired, totalQuantity: 10, status: 'READY', closedAt: expired.closesAt }],
  ['lapsed', { ...expired, status: 'LAPSED', closedAt: expired.closesAt }],
  [
    'future',
    { ...open, openedAt: open.closesAt, closesAt: new Date(now + 3 * hour).toISOString() },
  ],
  ['invalid product', { ...open, productId: 'other' }],
  ['foreign organization', { ...short, organizationId: 'ORG-B' }],
  ['another window', { ...short, id: 'AGG-2' }],
] as const)('suppresses the shortcut and rejects a stale link for %s', async (_label, row) => {
  jest.mocked(callGateway).mockResolvedValue({ data: row, correlationId: 'detail' });
  const view = render(await detail());
  expect(screen.queryByRole('link', { name: actionName })).toBeNull();
  view.rerender(await page());
  expect(screen.queryByRole('button', { name: 'ثبت نیاز' })).toBeNull();
  expect(screen.queryByRole('button', fillName)).toBeNull();
  expect(screen.queryByRole('region', previewName)).toBeNull();
  expect(screen.getByText('باز بودن پنجرهٔ تجمیع برای این کالا تأیید نشد.')).toBeTruthy();
  expect(view.container.textContent).not.toContain(row.productId);
});

it.each(['missing', 'foreign'])('discards %s organization context before lookup', async (kind) => {
  const params = kind === 'missing' ? source : boundQuery(buyer('ORG-B'), source);
  render(await page(params));
  expect(callGateway).not.toHaveBeenCalled();
  expect(new FormData(form()).get('productId')).toBe('');
  expect(screen.queryByRole('region', previewName)).toBeNull();
});

it('does not resolve ambiguous window references', async () => {
  render(await page(boundQuery(session, { fromAggregation: [open.id, 'AGG-2'] })));
  expect(callGateway).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'ثبت نیاز' })).toBeNull();
});
