import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { redirect } from 'next/navigation';

import { MAX_QUANTITY } from '@/lib/demand-commands';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { currentSession } from '@/server/current-session';
import { submitDemand } from '@/server/demand-commands';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import type { WebSession } from '@/server/session';
import { useUnresolvedStore } from '@/server/unresolved-request';
import { memoryUnresolvedStore } from '@/server/unresolved-request-store';
import { fetchDemands, type AggregationRecord, type DemandRecord } from '@/server/demands';
import type { PageParams } from '@/server/page-context';
import { moduleEnabled } from '@/server/province';
import { procurementProfile } from '@/test/procurement/profiles';
import { boundQuery } from '@/test/page-context';
import { actingAccessToken } from '@/test/session-token';
import AggregationPage from '../discovery/aggregations/[id]/page';
import DemandPage from './[id]/page';
import { aggregationProduct } from './aggregation-product';
import { submitContributionRequest } from './demand-actions';
import { CONTRIBUTION_FIELD, IDLE_DEMAND_FORM } from './demand-form-state';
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
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: jest.fn() }),
  redirect: jest.fn(() => {
    throw new Error('redirect');
  }),
  notFound: () => {
    throw new Error('not found');
  },
}));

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
const backName = 'بازگشت به خرید تجمیعی';
const retryName = 'تلاش دوباره برای خواندن نیاز';
const source = { fromAggregation: open.id };
const contribution: DemandRecord = {
  id: 'DMD_01J00000000000000000000001',
  organizationId: open.organizationId,
  productId: open.productId,
  aggregationId: open.id,
  status: 'SUBMITTED',
  quantity: 12,
  note: 'یادداشت داخلی',
  submittedAt: new Date(now).toISOString(),
  withdrawnAt: null,
  withdrawReason: null,
  version: 1,
};

function detail(params?: PageParams): Promise<React.JSX.Element> {
  return AggregationPage({
    params: Promise.resolve({ id: open.id }),
    searchParams: Promise.resolve(params ?? {}),
  });
}

function saved(params: PageParams): Promise<React.JSX.Element> {
  return DemandPage({
    params: Promise.resolve({ id: contribution.id }),
    searchParams: Promise.resolve(params),
  });
}

function linkUrl(name: string): URL {
  return new URL(screen.getByRole('link', { name }).getAttribute('href')!, 'http://localhost');
}

function expectHiddenDemand(): void {
  expect(screen.queryByText(contribution.note!)).toBeNull();
  expect(screen.queryByText(open.productId)).toBeNull();
  expect(screen.queryByText(/درخواست نیاز ثبت شد/)).toBeNull();
  expect(screen.queryByRole('heading', { name: 'پس گرفتن نیاز' })).toBeNull();
  expect(screen.queryByRole('link', { name: backName })).toBeNull();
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
  expect(callGateway).toHaveBeenCalledTimes(3);
  const held = new FormData(form());
  expect(held.get('productId')).toBe('');
  for (const field of [SUBMISSION_FIELD, REPLAY_FIELD]) {
    expect(held.get(field)).toBe(data.get(field));
  }
});

it.each([undefined, 'members+/=&page'])(
  'returns from a confirmed demand to the same contributor page (%s)',
  async (cursor) => {
    const original = boundQuery(session, {
      status: 'OPEN',
      listCursor: 'groups+/=&page',
      contributions: '1',
      cursor,
    });
    const view = render(await detail(original));
    const entry = linkUrl(actionName);
    view.rerender(await page(Object.fromEntries(entry.searchParams)));
    expect(fetchDemands).toHaveBeenLastCalledWith(session, {
      status: undefined,
      cursor: undefined,
    });
    const back = linkUrl(backName);
    expect(back.pathname).toBe('/procurement/discovery/aggregations/AGG-1');
    expect(back.hash).toBe('#contributions');
    expect(Object.fromEntries(back.searchParams)).toEqual(original);

    editQuantity('۱۲');
    const data = new FormData(form());
    data.set('note', contribution.note!);
    jest.mocked(submitDemand).mockResolvedValueOnce({
      kind: 'CREATED',
      data: { id: contribution.id },
      correlationId: 'submitted',
    });
    await expect(submitContributionRequest(IDLE_DEMAND_FORM, data)).rejects.toThrow('redirect');
    expect(submitDemand).toHaveBeenCalledWith(
      session,
      { productId: open.productId, quantity: 12, note: contribution.note },
      data.get(SUBMISSION_FIELD),
      expect.any(Number),
    );
    const receipt = new URL(jest.mocked(redirect).mock.calls[0]![0], 'http://localhost');
    expect(receipt.pathname).toBe(`/procurement/demands/${contribution.id}`);
    for (const field of [
      'productId',
      'quantity',
      'note',
      CSRF_FIELD,
      SUBMISSION_FIELD,
      REPLAY_FIELD,
      CONTRIBUTION_FIELD,
    ]) {
      expect(receipt.searchParams.has(field)).toBe(false);
    }
    jest
      .mocked(callGateway)
      .mockResolvedValueOnce({ data: contribution, correlationId: 'receipt' });
    view.rerender(await saved(Object.fromEntries(receipt.searchParams)));
    expect(screen.getByText(/درخواست نیاز ثبت شد/)).toBeTruthy();
    const returned = linkUrl(backName);
    expect(returned.href).toBe(back.href);
    view.rerender(await detail(Object.fromEntries(returned.searchParams)));
    expect(fetchDemands).toHaveBeenLastCalledWith(session, {
      aggregation: open,
      ...(cursor ? { cursor } : {}),
    });
    expect(submitDemand).toHaveBeenCalledTimes(1);
  },
);

it.each(['unavailable', 'malformed'])(
  'recovers the %s demand receipt with separate queue cursors and no second submission',
  async (failure) => {
    const list = { status: contribution.status, cursor: 'demands+/=&page' };
    const origin = {
      ...source,
      fromStatus: 'OPEN',
      fromListCursor: 'groups+/=&page',
      fromContributions: '1',
      fromCursor: 'members+/=&page',
    };
    const view = render(await page(boundQuery(session, origin)));
    editQuantity('۱۲');
    const data = new FormData(form());
    data.set('note', contribution.note!);
    jest.mocked(submitDemand).mockResolvedValueOnce({
      kind: 'CREATED',
      data: { id: contribution.id },
      correlationId: 'submitted',
    });
    await expect(submitContributionRequest(IDLE_DEMAND_FORM, data)).rejects.toThrow('redirect');
    const receipt = new URL(jest.mocked(redirect).mock.calls[0]![0], 'http://localhost');
    const gateway = jest.mocked(callGateway).mockClear();
    if (failure === 'unavailable') {
      gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'demand-read'));
    } else {
      gateway.mockResolvedValueOnce({
        data: { ...contribution, quantity: 0 },
        correlationId: 'demand-read',
      });
    }
    view.rerender(
      await saved({
        ...Object.fromEntries(receipt.searchParams),
        ...list,
        [CSRF_FIELD]: 'private',
        [SUBMISSION_FIELD]: 'key',
        [REPLAY_FIELD]: 'held',
        [CONTRIBUTION_FIELD]: 'token',
        returnTo: '//foreign.test',
        note: contribution.note!,
      }),
    );
    expectHiddenDemand();
    expect(screen.getByText('demand-read')).toBeTruthy();
    expect(gateway).toHaveBeenCalledTimes(1);
    const retry = linkUrl(retryName);
    expect(retry.origin).toBe(receipt.origin);
    expect(retry.pathname).toBe(`/procurement/demands/${contribution.id}`);
    expect(Object.fromEntries(retry.searchParams)).toEqual(
      boundQuery(session, { ...list, ...origin }),
    );

    gateway.mockResolvedValueOnce({ data: contribution, correlationId: 'read-again' });
    view.rerender(await saved(Object.fromEntries(retry.searchParams)));
    expect(screen.getByText(contribution.note!)).toBeTruthy();
    expect(screen.queryByText(/درخواست نیاز ثبت شد/)).toBeNull();
    expect(screen.queryByRole('link', { name: retryName })).toBeNull();
    const demands = linkUrl('بازگشت به فهرست نیازها');
    expect(Object.fromEntries(demands.searchParams)).toEqual(boundQuery(session, list));
    const back = linkUrl(backName);
    expect(back.pathname).toBe(`/procurement/discovery/aggregations/${open.id}`);
    expect(back.hash).toBe('#contributions');
    expect(Object.fromEntries(back.searchParams)).toEqual(
      boundQuery(session, {
        status: origin.fromStatus,
        listCursor: origin.fromListCursor,
        contributions: '1',
        cursor: origin.fromCursor,
      }),
    );
    view.rerender(await detail(Object.fromEntries(back.searchParams)));
    expect(fetchDemands).toHaveBeenLastCalledWith(session, {
      aggregation: open,
      cursor: origin.fromCursor,
    });
    expect(gateway.mock.calls.map(([request]) => [request.method ?? 'GET', request.path])).toEqual([
      ['GET', `/v1/demand-requests/${contribution.id}`],
      ['GET', `/v1/demand-requests/${contribution.id}`],
      ['GET', `/v1/aggregations/${open.id}`],
      ['GET', `/v1/aggregations/${open.id}`],
    ]);
    expect(submitDemand).toHaveBeenCalledTimes(1);
  },
);

it.each([401, 403, 404, 'foreign'] as const)(
  'hides demand details when retry returns %s',
  async (failure) => {
    const gateway = jest.mocked(callGateway);
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'unavailable'));
    const view = render(await saved(boundQuery(session, source)));
    const retry = linkUrl(retryName);
    gateway.mockClear();
    if (failure === 'foreign') {
      gateway.mockResolvedValueOnce({
        data: { ...contribution, organizationId: 'ORG-B' },
        correlationId: 'foreign',
      });
    } else {
      gateway.mockRejectedValueOnce(new GatewayRequestError(failure, 'denied'));
    }
    view.rerender(await saved(Object.fromEntries(retry.searchParams)));
    expectHiddenDemand();
    expect(view.container.innerHTML).not.toContain(contribution.id);
    expect(view.container.innerHTML).not.toContain(open.id);
    expect(screen.queryByRole('link', { name: retryName })).toBeNull();
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(submitDemand).not.toHaveBeenCalled();
  },
);

it('drops invalid queue fields and rechecks the demand role on retry', async () => {
  jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(408, 'timeout'));
  render(
    await saved(
      boundQuery(session, {
        ...source,
        fromCursor: 'orphan',
        status: ['SUBMITTED', 'WITHDRAWN'],
        cursor: 'x'.repeat(513),
        returnTo: '//foreign.test',
      }),
    ),
  );
  const retry = linkUrl(retryName);
  expect(Object.fromEntries(retry.searchParams)).toEqual(boundQuery(session));
  jest.mocked(currentSession).mockResolvedValue({
    ...session,
    accessToken: actingAccessToken('ORG-A', [], { sub: session.subject, rasta_uid: 'USR_1' }),
  });
  await expect(saved(Object.fromEntries(retry.searchParams))).rejects.toThrow('not found');
  expect(callGateway).toHaveBeenCalledTimes(1);
  expect(submitDemand).not.toHaveBeenCalled();
});

it.each(['..', 'DMD-1/withdraw'])('rejects unsafe demand path %s before reading', async (id) => {
  render(
    await DemandPage({
      params: Promise.resolve({ id }),
      searchParams: Promise.resolve(boundQuery(session, source)),
    }),
  );
  expectHiddenDemand();
  expect(screen.queryByRole('link', { name: retryName })).toBeNull();
  expect(callGateway).not.toHaveBeenCalled();
});

it('binds a bare retry to its organization and rejects it before any read after a switch', async () => {
  jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(429, 'limited'));
  const view = render(await saved({}));
  const retry = linkUrl(retryName);
  expect(Object.fromEntries(retry.searchParams)).toEqual(boundQuery(session));
  jest.mocked(currentSession).mockResolvedValue(buyer('ORG-B'));
  view.rerender(await saved(Object.fromEntries(retry.searchParams)));
  expectHiddenDemand();
  expect(screen.queryByRole('link', { name: retryName })).toBeNull();
  expect(callGateway).toHaveBeenCalledTimes(1);
  expect(submitDemand).not.toHaveBeenCalled();
});

it.each([
  ['expired window', expired],
  ['different product', { ...open, productId: 'PRD_01J00000000000000000000002' }],
  ['different organization', { ...open, organizationId: 'ORG-B' }],
] as const)('blocks a %s at dispatch and leaves no unresolved write', async (_label, row) => {
  const view = render(await page());
  editQuantity('۱۲');
  jest.mocked(callGateway).mockResolvedValueOnce({ data: row, correlationId: 'recheck' });
  await act(async () => {
    fireEvent.submit(form());
  });
  expect(screen.getByText(/باز بودن پنجرهٔ تجمیع برای این کالا تأیید نشد/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'ثبت نیاز' }).hasAttribute('disabled')).toBe(true);
  expect(screen.queryByRole('region', previewName)).toBeNull();
  expect(Object.fromEntries(linkUrl(backName).searchParams)).toEqual(boundQuery(session));
  expect(submitDemand).not.toHaveBeenCalled();
  expect(redirect).not.toHaveBeenCalled();
  view.unmount();
  render(await page());
  expect(new FormData(form()).get('productId')).toBe(open.productId);
});

it('rejects missing, modified, repeated and transplanted contribution tokens before lookup', async () => {
  const first = render(await page());
  const previous = new FormData(form()).get(CONTRIBUTION_FIELD)!;
  first.unmount();
  render(await page());
  editQuantity('۱۲');
  const data = new FormData(form());
  const token = data.get(CONTRIBUTION_FIELD)!;
  jest.mocked(callGateway).mockClear();
  for (const fields of [[], [`${token}x`], [token, token], [previous]]) {
    data.delete(CONTRIBUTION_FIELD);
    for (const field of fields) data.append(CONTRIBUTION_FIELD, field);
    await expect(submitContributionRequest(IDLE_DEMAND_FORM, data)).resolves.toEqual({
      kind: 'REFUSED',
      reason: 'SUBMISSION',
    });
  }
  expect(callGateway).not.toHaveBeenCalled();
  expect(submitDemand).not.toHaveBeenCalled();
});

it('keeps the original key and return page for an in-progress retry after closure', async () => {
  jest.useFakeTimers({ now });
  try {
    const deadline = now + 10_000;
    const closesAt = new Date(deadline).toISOString();
    const openedAt = new Date(deadline - open.setting.windowHours * hour).toISOString();
    jest.mocked(callGateway).mockResolvedValue({
      data: { ...open, openedAt, closesAt },
      correlationId: 'almost-closed',
    });
    render(
      await page(boundQuery(session, { ...source, fromContributions: '1', fromCursor: 'p2' })),
    );
    editQuantity('۱۲');
    const original = new FormData(form());
    await act(async () => {
      fireEvent.submit(form());
    });
    act(() => {
      jest.advanceTimersByTime(30_000);
    });
    expect(screen.getByRole('button', { name: 'ثبت نیاز' }).hasAttribute('disabled')).toBe(false);
    const retry = new FormData(form());
    for (const field of [SUBMISSION_FIELD, REPLAY_FIELD, CONTRIBUTION_FIELD]) {
      expect(retry.get(field)).toBe(original.get(field));
    }
    jest
      .mocked(callGateway)
      .mockClear()
      .mockResolvedValue({ data: expired, correlationId: 'closed' });
    jest.mocked(submitDemand).mockResolvedValueOnce({
      kind: 'CREATED',
      data: { id: contribution.id },
      correlationId: 'confirmed',
    });
    await expect(submitContributionRequest(IDLE_DEMAND_FORM, retry)).rejects.toThrow('redirect');
    expect(callGateway).not.toHaveBeenCalled();
    expect(jest.mocked(submitDemand).mock.calls[1]).toEqual(
      jest.mocked(submitDemand).mock.calls[0],
    );
    const receipt = new URL(jest.mocked(redirect).mock.calls[0]![0], 'http://localhost');
    expect(receipt.searchParams.get('fromCursor')).toBe('p2');
  } finally {
    jest.useRealTimers();
  }
});

it('distinguishes the assigned window from the verified return destination', async () => {
  const assigned = { ...open, id: 'AGG-2' };
  const savedDemand = { ...contribution, aggregationId: assigned.id };
  const params = boundQuery(session, source);
  const readReceipt = (origin: AggregationRecord): Promise<React.JSX.Element> => {
    jest
      .mocked(callGateway)
      .mockResolvedValueOnce({ data: savedDemand, correlationId: 'receipt' })
      .mockResolvedValueOnce({ data: assigned, correlationId: 'assigned' })
      .mockResolvedValueOnce({ data: origin, correlationId: 'original' });
    return saved(params);
  };
  const view = render(await readReceipt(expired));
  expect(linkUrl(backName).pathname).toBe(`/procurement/discovery/aggregations/${open.id}`);
  expect(screen.getByText(assigned.id)).toBeTruthy();
  expect(screen.getByText(/پنجرهٔ دیگری/)).toBeTruthy();
  expect(screen.queryByText(/درخواست نیاز ثبت شد/)).toBeNull();
  view.rerender(await readReceipt({ ...open, organizationId: 'ORG-B' }));
  expect(screen.queryByRole('link', { name: backName })).toBeNull();
  expect(screen.queryByText(/پنجرهٔ دیگری/)).toBeNull();
});

it('drops the previous organization’s form, rows, links and cursors before any lookup by id', async () => {
  const original = boundQuery(session, { contributions: '1', cursor: 'prior-page' });
  jest.mocked(fetchDemands).mockResolvedValueOnce({
    kind: 'OK',
    data: { items: [contribution], nextCursor: null },
  });
  const view = render(await detail(original));
  expect(view.container.textContent).toContain(contribution.id);
  const entry = Object.fromEntries(linkUrl(actionName).searchParams);
  view.rerender(await page(entry));
  editQuantity('۱۲');
  const stale = new FormData(form());
  const other = buyer('ORG-B');
  jest.mocked(currentSession).mockResolvedValue(other);
  jest.mocked(callGateway).mockClear();
  jest.mocked(fetchDemands).mockClear();
  await expect(submitContributionRequest(IDLE_DEMAND_FORM, stale)).resolves.toMatchObject({
    kind: 'REFUSED',
  });
  view.rerender(await page(entry));
  expect(new FormData(form()).get('productId')).toBe('');
  expect(new FormData(form()).get('quantity')).toBe('');
  expect(screen.queryByRole('link', { name: backName })).toBeNull();
  expect(view.container.innerHTML).not.toContain('prior-page');
  expect(view.container.innerHTML).not.toContain(open.productId);
  view.rerender(await saved(entry));
  expect(view.container.innerHTML).not.toContain(contribution.id);
  expect(screen.queryByRole('link', { name: backName })).toBeNull();
  await expect(detail(original)).rejects.toThrow('not found');
  expect(fetchDemands).toHaveBeenCalledTimes(1);
  expect(fetchDemands).toHaveBeenCalledWith(other, { status: undefined, cursor: undefined });
  expect(callGateway).not.toHaveBeenCalled();
  expect(submitDemand).not.toHaveBeenCalled();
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
    expect(screen.getByRole('button', { name: 'ثبت نیاز' }).hasAttribute('disabled')).toBe(true);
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

it.each([
  { fromAggregation: [open.id, 'AGG-2'] },
  { ...source, fromCursor: 'orphan' },
  { ...source, fromContributions: '1', fromCursor: ['a', 'b'] },
  { ...source, fromListCursor: ' ' },
])('rejects ambiguous or malformed window references %j', async (params) => {
  render(await page(boundQuery(session, params)));
  expect(callGateway).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'ثبت نیاز' })).toBeNull();
});
