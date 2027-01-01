import { act, fireEvent, render, screen } from '@testing-library/react';

import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { currentSession } from '@/server/current-session';
import { submitDemand } from '@/server/demand-commands';
import { fetchDemands } from '@/server/demands';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import type { WebSession } from '@/server/session';
import { useUnresolvedStore } from '@/server/unresolved-request';
import {
  memoryUnresolvedStore,
  UnresolvedStoreUnavailable,
} from '@/server/unresolved-request-store';
import { boundQuery } from '@/test/page-context';
import { actingAccessToken } from '@/test/session-token';
import { submitDemandRequest } from './demand-actions';
import { IDLE_DEMAND_FORM } from './demand-form-state';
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
  redirect: (url: string): never => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

Object.assign(process.env, {
  RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules: ['procurement', 'parts'] }),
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
const first = {
  id: 'PRD_01J00000000000000000000000',
  name: 'لنت ترمز عقب',
  category: 'ترمز',
  sku: 'PAD-A',
  unit: 'جفت',
  offers: [{ unitPriceMinor: '9007199254740993' }],
};
const second = {
  ...first,
  id: 'PRD_01J00000000000000000000001',
  name: 'لنت ترمز جلو',
  sku: 'PAD-B',
};

function page(params = boundQuery(session, { q: 'لنت' })): Promise<React.JSX.Element> {
  return DemandsPage({ searchParams: Promise.resolve(params) });
}

function demandForm(): HTMLFormElement {
  return screen.getByRole('form', { name: 'ثبت نیاز' }) as HTMLFormElement;
}

const confirmButton = { name: 'تأیید و ثبت نیاز' };

function openReview(): HTMLElement {
  fireEvent.click(screen.getByRole('button', { name: 'بازبینی نیاز' }));
  return screen.getByRole('region', { name: 'بازبینی نیاز' });
}

function selectProduct(): void {
  fireEvent.click(screen.getByRole('radio', { name: /لنت ترمز جلو/ }));
  fireEvent.change(demandForm().querySelector('[name="quantity"]')!, { target: { value: '۱۲' } });
}

beforeEach(() => {
  jest.clearAllMocks();
  useUnresolvedStore(memoryUnresolvedStore());
  jest.mocked(currentSession).mockResolvedValue(session);
  jest.mocked(callGateway).mockResolvedValue({
    data: { items: [first, second] },
    correlationId: 'search',
  });
  jest.mocked(submitDemand).mockResolvedValue({
    kind: 'IN_PROGRESS',
    retryAfterSeconds: 30,
    correlationId: 'submit',
  });
});

it('reviews the exact ID despite a conflicting SKU and sends only one confirmed request', async () => {
  const conflict = { ...first, sku: second.id, unit: 'بسته' };
  jest
    .mocked(callGateway)
    .mockResolvedValueOnce({ data: { items: [conflict] }, correlationId: 'search' })
    .mockResolvedValueOnce({ data: second, correlationId: 'exact' });
  render(await page(boundQuery(session, { q: second.id })));
  expect(callGateway).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      path: `/v1/products/${second.id}`,
    }),
  );
  expect(screen.getByRole('radio', { name: /لنت ترمز عقب/ })).not.toBeChecked();
  const form = demandForm();
  expect(form.method).toBe('post');
  expect(new FormData(form).has('productId')).toBe(false);
  const sessionReads = jest.mocked(currentSession).mock.calls.length;
  selectProduct();
  fireEvent.change(form.querySelector('[name="quantity"]')!, { target: { value: '۰۰١۲' } });
  const review = openReview();
  expect(review).toHaveAttribute('dir', 'rtl');
  for (const text of [second.id, second.sku, second.name, '۱۲ جفت']) {
    expect(review).toHaveTextContent(text);
  }
  for (const text of [first.id, first.name, conflict.unit, '9007199254740993']) {
    expect(review).not.toHaveTextContent(text);
  }
  // Enter in a field must never act as confirmation, even with a review open.
  fireEvent.submit(form);
  expect(currentSession).toHaveBeenCalledTimes(sessionReads);
  expect(submitDemand).not.toHaveBeenCalled();
  const confirm = screen.getByRole('button', confirmButton);
  expect(confirm).toHaveAttribute('type', 'button');
  const key = new FormData(form).get(SUBMISSION_FIELD);
  await act(async () => {
    fireEvent.click(confirm);
    fireEvent.click(confirm);
  });
  expect(submitDemand).toHaveBeenCalledTimes(1);
  expect(submitDemand).toHaveBeenCalledWith(
    session,
    { productId: second.id, quantity: 12 },
    key,
    expect.any(Number),
  );
  expect(callGateway).toHaveBeenCalledTimes(2);
});

it('invalidates review on every edit, including edits that restore the old value', async () => {
  render(await page());
  selectProduct();
  const form = demandForm();
  const quantity = form.querySelector<HTMLInputElement>('[name="quantity"]')!;
  openReview();
  fireEvent.change(quantity, { target: { value: '۳' } });
  fireEvent.change(quantity, { target: { value: '۱۲' } });
  expect(screen.queryByRole('button', confirmButton)).toBeNull();
  openReview();
  fireEvent.change(form.querySelector('textarea')!, { target: { value: 'خصوصی' } });
  expect(screen.queryByRole('button', confirmButton)).toBeNull();
  openReview();
  fireEvent.click(screen.getByRole('radio', { name: /لنت ترمز عقب/ }));
  expect(screen.queryByRole('button', confirmButton)).toBeNull();
  expect(openReview()).toHaveTextContent(first.id);
  quantity.value = '۵';
  fireEvent.click(screen.getByRole('button', confirmButton));
  expect(screen.queryByRole('button', confirmButton)).toBeNull();
  expect(submitDemand).not.toHaveBeenCalled();
  expect(openReview()).toHaveTextContent('۵ جفت');
  await act(async () => {
    fireEvent.click(screen.getByRole('button', confirmButton));
  });
  expect(submitDemand).toHaveBeenCalledTimes(1);
  expect(submitDemand).toHaveBeenCalledWith(
    session,
    { productId: first.id, quantity: 5, note: 'خصوصی' },
    expect.any(String),
    expect.any(Number),
  );
});

it('requires a fresh review after the same search returns a different unit', async () => {
  const view = render(await page());
  selectProduct();
  expect(openReview()).toHaveTextContent('۱۲ جفت');
  jest.mocked(callGateway).mockResolvedValueOnce({
    data: { items: [{ ...second, unit: 'بسته' }] },
    correlationId: 'refresh',
  });
  view.rerender(await page());
  expect(screen.queryByRole('button', confirmButton)).toBeNull();
  selectProduct();
  expect(openReview()).toHaveTextContent('۱۲ بسته');
  expect(submitDemand).not.toHaveBeenCalled();
});

it('searches separately, sends the chosen ID and quantity and preserves the exact held retry', async () => {
  const view = render(await page({}));
  const search = screen.getByRole('form', { name: 'جست‌وجوی کالا' }) as HTMLFormElement;
  expect(search.method).toBe('get');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'لنت' } });
  const params = Object.fromEntries(new FormData(search).entries());
  expect(params).toEqual(boundQuery(session, { q: 'لنت' }));
  view.rerender(await page(boundQuery(session, { q: 'لنت' })));
  expect(callGateway).toHaveBeenCalledWith(
    expect.objectContaining({
      path: '/v1/products?' + new URLSearchParams({ q: 'لنت' }).toString(),
    }),
  );
  expect(view.container).not.toHaveTextContent('9007199254740993');
  const form = demandForm();
  fireEvent.change(form.querySelector('[name="quantity"]')!, { target: { value: '12' } });
  expect(form.checkValidity()).toBe(false);
  selectProduct();
  expect(form.checkValidity()).toBe(true);
  const data = new FormData(form);
  expect(data.getAll('productId')).toEqual([second.id]);
  expect(data.get(CSRF_FIELD)).toBe(session.csrfToken);
  fireEvent.submit(form);
  expect(screen.getByRole('heading', { name: 'بازبینی نیاز' })).toHaveFocus();
  expect(submitDemand).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', confirmButton));
  });
  expect(submitDemand).toHaveBeenCalledWith(
    session,
    { productId: second.id, quantity: 12 },
    data.get(SUBMISSION_FIELD),
    expect.any(Number),
  );
  expect(screen.queryByRole('radio')).toBeNull();
  const retry = new FormData(form);
  expect(retry.getAll('productId')).toEqual([second.id]);
  expect(retry.getAll('quantity')).toEqual(['12']);
  view.rerender(await page());
  expect(screen.queryByRole('searchbox')).toBeNull();
  expect(callGateway).toHaveBeenCalledTimes(1);
  const held = demandForm();
  for (const field of [SUBMISSION_FIELD, REPLAY_FIELD]) {
    expect(new FormData(held).get(field)).toBe(data.get(field));
  }
  fireEvent.change(held.querySelector('[name="productId"]')!, { target: { value: first.id } });
  fireEvent.change(held.querySelector('[name="quantity"]')!, { target: { value: '12' } });
  await act(async () => {
    fireEvent.submit(held);
  });
  expect(submitDemand).toHaveBeenCalledTimes(1);
});

it('recovers a lost creation response by GET in the acting organization and replays the original demand once', async () => {
  // Model the service committing before the first response is lost.
  const committed = new Map<string, string>();
  const demandId = 'DMD_01J00000000000000000000001';
  jest.mocked(submitDemand).mockImplementation(async (_session, _body, key) => {
    const id = committed.get(key);
    if (id) return { kind: 'CREATED', data: { id }, correlationId: 'replay' };
    committed.set(key, demandId);
    return { kind: 'UNKNOWN_OUTCOME', correlationId: 'lost' };
  });
  const view = render(
    await page(boundQuery(session, { q: 'لنت', status: 'WITHDRAWN', cursor: 'old' })),
  );
  selectProduct();
  const form = demandForm();
  const note = 'یادداشت خصوصی';
  fireEvent.change(form.querySelector('textarea')!, { target: { value: note } });
  const sent = new FormData(form);
  expect(openReview()).not.toHaveTextContent(note);
  expect(committed.size).toBe(0);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', confirmButton));
  });
  expect(committed.get(String(sent.get(SUBMISSION_FIELD)))).toBe(demandId);
  expect(screen.getByRole('button', { name: 'ثبت نیاز' })).toBeDisabled();
  const link = screen.getByRole('link', { name: 'بررسی وضعیت ثبت نیاز' });
  expect(link).toHaveAttribute('href', '/procurement/demands');
  const params = Object.fromEntries(new URL((link as HTMLAnchorElement).href).searchParams);

  // Follow the same link after switching organizations while A still has a hold.
  jest.mocked(currentSession).mockResolvedValue(buyer('ORG-B'));
  view.rerender(await page(params));
  expect(screen.queryByTestId('unresolved-demand')).toBeNull();
  for (const field of [SUBMISSION_FIELD, REPLAY_FIELD]) {
    expect(view.container.innerHTML).not.toContain(sent.get(field));
  }
  expect(view.container).not.toHaveTextContent(note);

  jest.mocked(currentSession).mockResolvedValue(session);
  view.rerender(await page(params));
  expect(fetchDemands).toHaveBeenLastCalledWith(session, { status: undefined, cursor: undefined });
  expect(screen.getByTestId('unresolved-demand')).toHaveTextContent(
    String(sent.get(SUBMISSION_FIELD)),
  );
  expect(submitDemand).toHaveBeenCalledTimes(1);
  const held = demandForm();
  for (const field of [SUBMISSION_FIELD, REPLAY_FIELD, CSRF_FIELD]) {
    expect(new FormData(held).get(field)).toBe(sent.get(field));
  }
  fireEvent.change(held.querySelector('[name="productId"]')!, { target: { value: second.id } });
  fireEvent.change(held.querySelector('[name="quantity"]')!, { target: { value: '12' } });
  fireEvent.change(held.querySelector('textarea')!, { target: { value: note } });
  await expect(submitDemandRequest(IDLE_DEMAND_FORM, new FormData(held))).rejects.toThrow(
    `NEXT_REDIRECT:/procurement/demands/${demandId}`,
  );
  expect(submitDemand).toHaveBeenCalledTimes(2);
  expect(jest.mocked(submitDemand).mock.calls[1]).toEqual(jest.mocked(submitDemand).mock.calls[0]);
  expect(committed.size).toBe(1);
  view.rerender(await page(params));
  expect(screen.queryByTestId('unresolved-demand')).toBeNull();
});

it('drops the old organization’s query and selection even when the new catalogue has the same IDs', async () => {
  const view = render(await page());
  selectProduct();
  openReview();
  const other = buyer('ORG-B');
  jest.mocked(currentSession).mockResolvedValue(other);
  view.rerender(await page(boundQuery(other, { q: 'لنت' })));
  expect(screen.queryByRole('button', confirmButton)).toBeNull();
  expect(screen.getByRole('radio', { name: /لنت ترمز جلو/ })).not.toBeChecked();
  expect(new FormData(demandForm()).get('quantity')).toBe('');
  view.rerender(await page());
  expect(callGateway).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('searchbox')).toHaveValue('');
  expect(screen.queryByRole('radio')).toBeNull();
  expect(new FormData(demandForm()).get('productId')).toBe('');
});

it('retains the selection after a quantity validation error without dispatching', async () => {
  render(await page());
  selectProduct();
  const form = demandForm();
  fireEvent.change(form.querySelector('[name="quantity"]')!, { target: { value: '۰' } });
  await act(async () => {
    fireEvent.submit(form);
  });
  expect(submitDemand).not.toHaveBeenCalled();
  expect(screen.getByText(/مقدار دست‌کم ۱ است/)).toBeVisible();
  expect(screen.queryByRole('button', confirmButton)).toBeNull();
  expect(new FormData(form).getAll('productId')).toEqual([second.id]);
});

it.each([403, 503])('retains manual entry when the catalogue answers %i', async (status) => {
  jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(status, 'search'));
  render(await page());
  expect(screen.getByText(/می‌توانید شناسه کالا را دستی وارد کنید/)).toBeVisible();
  const form = demandForm();
  fireEvent.change(form.querySelector('input[name="productId"]')!, { target: { value: first.id } });
  fireEvent.change(form.querySelector('[name="quantity"]')!, { target: { value: '۳' } });
  await act(async () => {
    fireEvent.submit(form);
  });
  expect(submitDemand).toHaveBeenCalledWith(
    session,
    { productId: first.id, quantity: 3 },
    expect.any(String),
    expect.any(Number),
  );
});

it('rejects repeated queries and keeps incompatible IDs out of the picker', async () => {
  const view = render(await page(boundQuery(session, { q: ['one', 'two'] })));
  expect(callGateway).not.toHaveBeenCalled();
  jest.mocked(callGateway).mockResolvedValueOnce({
    data: { items: [{ ...first, id: 'PRD_SHORT' }] },
    correlationId: 'search',
  });
  view.rerender(await page());
  expect(screen.queryByRole('radio')).toBeNull();
  expect(demandForm().querySelector('input[name="productId"]')).toBeEnabled();
});

it('offers neither search nor submission if a held request cannot be ruled out', async () => {
  useUnresolvedStore({
    ...memoryUnresolvedStore(),
    read: async () => {
      throw new UnresolvedStoreUnavailable();
    },
  });
  render(await page());
  expect(callGateway).not.toHaveBeenCalled();
  expect(screen.queryByRole('searchbox')).toBeNull();
  expect(screen.queryByRole('button', { name: 'ثبت نیاز' })).toBeNull();
});
