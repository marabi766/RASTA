import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';

import { RETURN_LIST_SIDE_LABELS } from '@/lib/return-fields';
import { currentSession } from '@/server/current-session';
import { callGateway } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { BUYER, ORDER_ID, REQUESTED, RETURN_ID, STRANGER, SUPPLIER } from '@/test/return-fixtures';
import { actingAccessToken } from '@/test/session-token';

import ReturnsPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({ callGateway: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
  }),
}));

const buyer: WebSession = {
  subject: 'USR_TEST',
  username: 'test',
  organizationId: BUYER,
  accessToken: actingAccessToken(BUYER, [], {
    org_ids: [BUYER, SUPPLIER],
    org_roles: [`${BUYER}:PROCUREMENT_USER`, `${SUPPLIER}:SUPPLIER`],
  }),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_900_000_000,
};
const supplier = { ...buyer, organizationId: SUPPLIER };
const second = {
  ...REQUESTED,
  id: 'RET_01J0000000000000000000000C',
  orderId: 'ORD_01J0000000000000000000000D',
};
const gateway = jest.mocked(callGateway);

async function visit(
  session: WebSession,
  params: Record<string, string | string[] | undefined>,
): Promise<void> {
  jest.mocked(currentSession).mockResolvedValue(session);
  const page = await ReturnsPage({ searchParams: Promise.resolve(params) });
  const { children } = page.props as { children: ReactNode };
  cleanup();
  render(<>{children}</>);
}

function link(name: string): Record<string, string> {
  const anchor = screen.getByRole<HTMLAnchorElement>('link', { name });
  const url = new URL(anchor.href);
  expect(url.pathname).toBe('/returns');
  return Object.fromEntries(url.searchParams);
}

beforeEach(() => gateway.mockReset());

it.each([
  { role: 'BUYER', session: buyer },
  { role: 'SUPPLIER', session: supplier },
] as const)(
  'keeps the pinned $role and status, resetting the cursor when changing orders',
  async ({ role, session }) => {
    const base = { ctx: pageContext(session), role, status: 'REQUESTED' };
    const query = { ...base, orderId: ORDER_ID };
    gateway
      .mockResolvedValueOnce({
        data: { items: [REQUESTED], nextCursor: RETURN_ID },
        correlationId: 'first',
      })
      .mockResolvedValueOnce({ data: { items: [], nextCursor: null }, correlationId: 'next' })
      .mockResolvedValueOnce({
        data: { items: [second], nextCursor: null },
        correlationId: 'second',
      });

    await visit(session, { ...query, orderId: ` ${ORDER_ID} ` });
    expect(screen.getByRole('listitem')).toHaveTextContent(RETURN_ID);
    const next = link('صفحهٔ بعد');
    expect(next).toEqual({ ...query, cursor: RETURN_ID });
    await visit(session, next);
    expect(link('پاک کردن فیلتر سفارش')).toEqual(base);
    expect(link('همه')).toEqual({ ctx: base.ctx, role, orderId: ORDER_ID });
    const other = role === 'BUYER' ? 'SUPPLIER' : 'BUYER';
    expect(link(RETURN_LIST_SIDE_LABELS[other])).toEqual({ ...query, role: other });

    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'شناسهٔ سفارش' });
    expect(input).toHaveValue(ORDER_ID);
    input.value = 'ORD_short';
    expect(input).toBeInvalid();
    input.value = second.orderId;
    expect(input).toBeValid();
    const form = screen.getByRole<HTMLFormElement>('form');
    expect(form).toHaveAttribute('action', '/returns');
    expect(form.method).toBe('get');
    const submitted = Object.fromEntries(new FormData(form)) as Record<string, string>;
    expect(submitted).toEqual({ ...base, orderId: second.orderId });
    await visit(session, submitted);
    expect(screen.getByRole('listitem')).toHaveTextContent(second.id);
    expect(document.body).not.toHaveTextContent(RETURN_ID);

    const prefix = `/v1/returns?role=${role}&limit=20&status=REQUESTED&orderId=`;
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
      prefix + ORDER_ID,
      prefix + ORDER_ID + '&cursor=' + RETURN_ID,
      prefix + second.orderId,
    ]);
    for (const [{ credential }] of gateway.mock.calls) {
      expect(credentialHeaders(credential)).toEqual({
        authorization: `Bearer ${session.accessToken}`,
        'x-organization-id': session.organizationId,
      });
    }
  },
);

it.each([
  { orderId: ' ' },
  { orderId: 'private-value' },
  { orderId: ORDER_ID.replace(/A$/, 'I') },
  { orderId: ORDER_ID + '&role=SUPPLIER' },
  { orderId: [ORDER_ID, second.orderId] },
  { orderId: [ORDER_ID, ORDER_ID] },
  { role: ['BUYER', 'SUPPLIER'] },
  { status: ['REQUESTED', 'AUTHORIZED'] },
  { status: 'INVALID' },
  { cursor: ['one', 'two'] },
  { ctx: pageContext(supplier) },
])('does not broaden an invalid or foreign query %#', async (invalid) => {
  await visit(buyer, { ctx: pageContext(buyer), orderId: ORDER_ID, ...invalid });
  expect(gateway).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent('بازنشانی فیلترها');
  expect(document.body).not.toHaveTextContent(/private-value|ORD_/);
});

it.each([
  { orderId: second.orderId },
  { buyerOrganizationId: STRANGER },
  { status: 'AUTHORIZED' },
  { orderId: null },
  { id: RETURN_ID },
])('withholds the entire mixed page and cursor %#', async (change) => {
  const bad = { ...REQUESTED, id: second.id, ...change };
  gateway.mockResolvedValueOnce({
    data: { items: [REQUESTED, bad], nextCursor: second.id },
    correlationId: 'mixed',
  });
  await visit(buyer, { ctx: pageContext(buyer), orderId: ORDER_ID, status: 'REQUESTED' });
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/فهرست درخواست‌های بازگشت خوانده نشد/)).toBeInTheDocument();
  expect(document.body.innerHTML).not.toContain('RET_');
});
