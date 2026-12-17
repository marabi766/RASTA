import { cleanup, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';

import type { OrderCommand, OrderListRole } from '@/lib/order-fields';
import { currentSession } from '@/server/current-session';
import { callGateway } from '@/server/gateway';
import { ORDERS_PER_PAGE } from '@/server/orders';
import { pageHref } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { actingAccessToken } from '@/test/session-token';
import OrdersPage from './page';
import OrderPage from './[id]/page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({ callGateway: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
  }),
}));

const session: WebSession = {
  subject: 'USR_TEST',
  username: 'test',
  organizationId: 'ORG_A',
  accessToken: actingAccessToken('ORG_B', [], {
    org_ids: ['ORG_A', 'ORG_B'],
    org_roles: ['ORG_A:SUPPLIER', 'ORG_A:PROCUREMENT_USER', 'ORG_B:PROCUREMENT_USER'],
  }),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_900_000_000,
};

function row(role: OrderListRole, status: string) {
  return {
    id: `ORD_${role}_${status}`,
    status,
    buyerOrganizationId: role === 'BUYER' ? 'ORG_A' : 'ORG_OTHER',
    supplierOrganizationId: role === 'SUPPLIER' ? 'ORG_A' : 'ORG_OTHER',
    createdAt: '2026-09-19T08:00:00.000Z',
    totalAmountMinor: '50000',
    currency: 'IRR',
    lines: [
      {
        offerId: 'OFR_TEST',
        productId: 'PRD_TEST',
        productName: 'فیلتر روغن',
        quantity: 1,
        unitPriceMinor: '50000',
        lineTotalMinor: '50000',
        currency: 'IRR',
      },
    ],
  };
}

const all = 'همهٔ وضعیت‌ها';
const filters = () => within(screen.getByRole('navigation', { name: 'فیلتر وضعیت سفارش' }));
const href = (link: HTMLElement) => link.getAttribute('href') ?? '';

async function visit(
  url: string,
  expected: string,
  items: ReturnType<typeof row>[],
  nextCursor: string | null = null,
  active: WebSession = session,
): Promise<void> {
  const target = new URL(url, 'http://portal.test');
  expect(target.pathname).toBe('/orders');
  jest.mocked(currentSession).mockResolvedValue(active);
  const gateway = jest.mocked(callGateway).mockClear();
  gateway
    .mockResolvedValueOnce({ data: { items, nextCursor }, correlationId: 'orders-test' })
    .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure-test' });
  const page = await OrdersPage({
    searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
  });
  expect(gateway).toHaveBeenCalledTimes(2);
  const [[request], [disclosure]] = gateway.mock.calls;
  expect(request.path).toBe(`/v1/orders?${expected}`);
  expect(disclosure.path).toBe('/v1/wallets/provider/disclosure');
  for (const { credential } of [request, disclosure]) {
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${active.accessToken}`,
      'x-organization-id': active.organizationId,
    });
  }
  const { children } = page.props as { children: ReactNode };
  cleanup();
  render(<>{children}</>);
}

describe.each(['SUPPLIER', 'BUYER'] as const)('orders as %s', (role) => {
  const first = `role=${role}&limit=${ORDERS_PER_PAGE}`;

  it.each([
    ['PENDING', 'در انتظار نگه‌داشت وجه'],
    ['FUNDS_HELD', 'در انتظار تأیید فروشنده'],
    ['CONFIRMED', 'پذیرفته‌شده توسط فروشنده'],
    ['AWAITING_RECEIPT_CONFIRMATION', 'در انتظار تأیید دریافت از سوی خریدار'],
    ['RECEIPT_CONFIRMED', 'دریافت تأیید شد'],
    ['SETTLING', 'در حال تسویه'],
    ['COMPLETED', 'تکمیل‌شده'],
    ['DISPUTED', 'در اختلاف'],
    ['CANCELLING', 'در حال لغو'],
    ['CANCELLED', 'لغوشده'],
    ['FAILED', 'ناموفق'],
  ])('selects %s from a later page and restores the entire queue', async (status, name) => {
    const match = row(role, status);
    const other = row(role, status === 'PENDING' ? 'FAILED' : 'PENDING');
    await visit(pageHref(session, '/orders', { role, cursor: 'old' }), `${first}&cursor=old`, [
      other,
    ]);
    const selected = href(filters().getByRole('link', { name }));
    expect(selected).toBe(pageHref(session, '/orders', { role, status }));
    await visit(selected, `${first}&status=${status}`, [match], 'more');
    expect(filters().getByRole('link', { current: true })).toHaveTextContent(name);
    expect(screen.getByText(match.id)).toBeInTheDocument();
    expect(screen.queryByText(other.id)).toBeNull();
    expect(document.querySelector('a[href*="#command-"]')).toBeNull();
    const next = href(screen.getByRole('link', { name: 'صفحهٔ بعد' }));
    expect(next).toBe(pageHref(session, '/orders', { role, status, cursor: 'more' }));
    await visit(next, `${first}&status=${status}&cursor=more`, [match]);
    const clear = href(filters().getByRole('link', { name: all }));
    expect(clear).toBe(pageHref(session, '/orders', { role }));
    await visit(clear, first, [match, other]);
    expect(filters().getByRole('link', { current: true })).toHaveTextContent(all);
    expect(screen.getByText(match.id)).toBeInTheDocument();
    expect(screen.getByText(other.id)).toBeInTheDocument();
  });

  it('recovers from an empty later page through an empty filtered queue', async () => {
    const status = role === 'BUYER' ? 'AWAITING_RECEIPT_CONFIRMATION' : 'FUNDS_HELD';
    const filtered = `${first}&status=${status}`;
    await visit(
      pageHref(session, '/orders', { role, status, cursor: 'old' }),
      `${filtered}&cursor=old`,
      [],
    );
    await visit(href(screen.getByRole('link', { name: 'بازگشت به صفحهٔ اول' })), filtered, []);
    expect(screen.getByText('سفارشی با این وضعیت پیدا نشد')).toBeInTheDocument();
    const restored = row(role, 'COMPLETED');
    await visit(href(screen.getByRole('link', { name: 'حذف فیلتر وضعیت' })), first, [restored]);
    expect(screen.getByText(restored.id)).toBeInTheDocument();
  });
});

async function followShortcut(
  url: string,
  current: ReturnType<typeof row> & { availableActions: OrderCommand[] },
  simulated = true,
): Promise<HTMLElement | null> {
  const target = new URL(url, 'http://portal.test');
  const id = decodeURIComponent(target.pathname.slice('/orders/'.length));
  const gateway = jest.mocked(callGateway).mockClear();
  gateway
    .mockResolvedValueOnce({ data: current, correlationId: 'detail-test' })
    .mockResolvedValueOnce({ data: { items: [], nextCursor: null }, correlationId: 'returns-test' })
    .mockResolvedValueOnce({ data: { simulated }, correlationId: 'disclosure-test' });
  const page = await OrderPage({
    params: Promise.resolve({ id }),
    searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
  });
  expect(gateway.mock.calls.map(([request]) => request.method ?? 'GET')).toEqual([
    'GET',
    'GET',
    'GET',
  ]);
  const [[request], , [disclosure]] = gateway.mock.calls;
  expect(request.path).toBe(`/v1/orders/${encodeURIComponent(current.id)}`);
  expect(disclosure.path).toBe('/v1/wallets/provider/disclosure');
  const { children } = page.props as { children: ReactNode };
  cleanup();
  render(<>{children}</>);
  expect(screen.getByText(current.id)).toBeVisible();
  return document.getElementById(target.hash.slice(1));
}

it.each([
  ['SUPPLIER', 'FUNDS_HELD', 'CONFIRM', 'پذیرش سفارش'],
  ['SUPPLIER', 'CONFIRMED', 'FULFILL', 'ثبت تحویل'],
  ['BUYER', 'AWAITING_RECEIPT_CONFIRMATION', 'CONFIRM_RECEIPT', 'تأیید دریافت'],
] as const)('opens each %s order’s own %s form for %s', async (role, status, command, name) => {
  const orders = ['ORD_FIRST', 'ORD_SECOND'].map((id) => ({
    ...row(role, status),
    id,
    availableActions: [command],
  }));
  await visit(
    pageHref(session, '/orders', { role }),
    `role=${role}&limit=${ORDERS_PER_PAGE}`,
    orders,
  );
  expect(document.querySelector('form')).toBeNull();
  const links = orders.map(({ id }) => {
    const link = screen.getByRole('link', { name, description: `سفارش ${id}` });
    expect(href(link)).toBe(`/orders/${id}#command-${command}`);
    return href(link);
  });
  for (const [index, order] of orders.entries()) {
    const heading = await followShortcut(links[index], order);
    expect(heading?.closest('form')).toHaveFormValues({ command });
  }
});

it('cannot execute stale acceptance after the supplier order has advanced', async () => {
  const prior = { ...row('SUPPLIER', 'FUNDS_HELD'), availableActions: ['CONFIRM'] };
  await visit(
    pageHref(session, '/orders', { role: 'SUPPLIER' }),
    `role=SUPPLIER&limit=${ORDERS_PER_PAGE}`,
    [prior],
  );
  const url = href(screen.getByRole('link', { name: 'پذیرش سفارش' }));
  expect(
    await followShortcut(url, { ...prior, status: 'CONFIRMED', availableActions: ['FULFILL'] }),
  ).toBeNull();
  expect(document.querySelector('input[value="CONFIRM"]')).toBeNull();
  expect(screen.getByRole('form', { name: 'ثبت تحویل' })).toHaveFormValues({ command: 'FULFILL' });
});

it('drops fulfilment when the service withdraws permission without a status change', async () => {
  const prior = { ...row('SUPPLIER', 'CONFIRMED'), availableActions: ['FULFILL'] };
  await visit(
    pageHref(session, '/orders', { role: 'SUPPLIER' }),
    `role=SUPPLIER&limit=${ORDERS_PER_PAGE}`,
    [prior],
  );
  const url = href(screen.getByRole('link', { name: 'ثبت تحویل' }));
  expect(await followShortcut(url, { ...prior, availableActions: [] })).toBeNull();
  expect(document.querySelector('form')).toBeNull();
});

it('withholds the receipt form when the fresh disclosure no longer permits settlement', async () => {
  const order = {
    ...row('BUYER', 'AWAITING_RECEIPT_CONFIRMATION'),
    availableActions: ['CONFIRM_RECEIPT', 'RAISE_DISPUTE'] as OrderCommand[],
  };
  await visit(
    pageHref(session, '/orders', { role: 'BUYER' }),
    `role=BUYER&limit=${ORDERS_PER_PAGE}`,
    [order],
  );
  const url = href(screen.getByRole('link', { name: 'تأیید دریافت' }));
  expect(await followShortcut(url, order, false)).toBeNull();
  expect(document.querySelector('input[value="CONFIRM_RECEIPT"]')).toBeNull();
  expect(screen.getByRole('form', { name: 'ثبت اختلاف' })).toHaveFormValues({
    command: 'RAISE_DISPUTE',
  });
});

it('drops the previous organization’s queue on a switch and withholds an out-of-scope result', async () => {
  const prior = { ...row('SUPPLIER', 'FUNDS_HELD'), availableActions: ['CONFIRM'] };
  await visit(
    pageHref(session, '/orders', { role: 'SUPPLIER' }),
    `role=SUPPLIER&limit=${ORDERS_PER_PAGE}`,
    [prior],
  );
  expect(screen.getByRole('link', { name: 'پذیرش سفارش' })).toBeVisible();
  const link = href(filters().getByRole('link', { name: 'در انتظار تأیید فروشنده' }));
  await visit(link, `role=BUYER&limit=${ORDERS_PER_PAGE}`, [row('BUYER', 'PENDING')], null, {
    ...session,
    organizationId: 'ORG_B',
  });
  expect(screen.getByText(/فهرست سفارش‌ها خوانده نشد/)).toBeInTheDocument();
  expect(screen.queryByText(/ORD_/)).toBeNull();
  expect(document.querySelector('a[href*="#command-"]')).toBeNull();
  expect(screen.queryByText('۵۰٬۰۰۰', { exact: false })).toBeNull();
});
