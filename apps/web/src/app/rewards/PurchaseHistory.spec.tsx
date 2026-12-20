import { fireEvent, render, screen } from '@testing-library/react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { currentSession } from '@/server/current-session';
import { callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { purchaseStatementsEnabled, readPurchaseHistory } from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { mintSubmissionId } from '@/server/submission';
import { actingAccessToken } from '@/test/session-token';
import { PurchaseHistory } from './PurchaseHistory';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test:3000',
    WEB_SESSION_SECRET: 'test-only-purchase-history',
  }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGatewayWrite: jest.fn(),
}));

const gateway = jest.mocked(callGatewayWrite);
const session = jest.mocked(currentSession);
const orderId = 'ORD_' + '1'.repeat(26);
const item = {
  orderId,
  originalPoints: '9007199254740997',
  compensationPoints: '-4',
  netPoints: '9007199254740993',
};
const first = { source: 'FIXTURE', items: [item], nextCursor: orderId };
const start = 'نمایش سابقهٔ آزمایشی خرید';
const more = 'صفحهٔ بعدی خریدها';

function member(organizationId = 'ORG-A', roles = ['DRIVER'], userId = 'USR-A'): WebSession {
  return {
    subject: 'subject',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles, { sub: 'subject', rasta_uid: userId }),
    accessTokenExpiresAt: 1900000600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}

function request(owner = member(), next?: string): FormData {
  const form = new FormData();
  form.set(CSRF_FIELD, owner.csrfToken);
  form.set(SUBMISSION_FIELD, mintSubmissionId(owner));
  if (next) form.set('continuation', next);
  return form;
}

function reply(data: unknown): void {
  gateway.mockResolvedValueOnce({ correlationId: 'test', data });
}

async function showFirst(): Promise<void> {
  const owner = member();
  reply(first);
  render(
    <PurchaseHistory
      csrf={owner.csrfToken}
      submission={mintSubmissionId(owner)}
      loadAction={readPurchaseHistory}
    />,
  );
  expect(gateway).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(start));
  await screen.findByText(more);
}

const originalProfile = process.env.RASTA_PROVINCE_PROFILE;
const originalFixture = process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;

beforeEach(() => {
  process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'true';
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
    provinceId: 'test',
    modules: ['rewards', 'parts'],
  });
  gateway.mockReset();
  session.mockReset().mockResolvedValue(member());
});
afterEach(() => {
  jest.restoreAllMocks();
  if (originalFixture === undefined) delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
  else process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = originalFixture;
  if (originalProfile === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
  else process.env.RASTA_PROVINCE_PROFILE = originalProfile;
});

it('discards an expired continuation locally and restarts with a clean, empty first page', async () => {
  await showFirst();
  const later = Date.now() + 2 * 60 * 60 * 1000;
  jest.spyOn(Date, 'now').mockReturnValue(later);
  fireEvent.click(screen.getByText(more));
  expect(await screen.findByRole('alert')).toHaveTextContent(/معتبر نیست/);
  expect(gateway).toHaveBeenCalledTimes(1);
  reply({ source: 'FIXTURE', items: [] });
  fireEvent.click(screen.getByText('نمایش از ابتدا'));
  await screen.findByText('سفارش آزمایشی ثبت نشده است.');
  expect(gateway.mock.calls[1]![0].body).toEqual({ limit: 5 });
  expect(screen.queryByText(more)).toBeNull();
});

it('shows exact personal fixture points outside the balance and retries the same POST page', async () => {
  await showFirst();
  const call = gateway.mock.calls[0]![0];
  expect(call.path).toBe('/v1/rewards/me/purchase/history');
  expect(call.method).toBe('POST');
  expect(call.idempotencyKey).toBeUndefined();
  expect(call.body).toEqual({ limit: 5 });
  expect(credentialHeaders(call.credential)).toEqual({
    authorization: 'Bearer ' + member().accessToken,
    'x-organization-id': 'ORG-A',
  });
  expect(screen.getByText(/به موجودی پاداش شما اضافه نمی‌شوند/)).toBeInTheDocument();
  expect(screen.getByText('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۷')).toBeInTheDocument();
  expect(screen.getByText('−۴')).toBeInTheDocument();
  expect(screen.getByText('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳')).toBeInTheDocument();
  expect(document.body.innerHTML).not.toContain(orderId);

  gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test'));
  fireEvent.click(screen.getByText(more));
  await screen.findByRole('alert');
  expect(screen.queryByText('−۴')).toBeNull();
  reply({
    source: 'FIXTURE',
    items: [
      {
        orderId: 'ORD_' + '2'.repeat(26),
        originalPoints: '5',
        compensationPoints: '-5',
        netPoints: '0',
      },
    ],
  });
  fireEvent.click(screen.getByText('تلاش دوباره'));
  await screen.findByText('۰');
  const purchase = screen.getByRole('listitem');
  expect(purchase).toContainElement(screen.getByText('۵'));
  expect(purchase).toContainElement(screen.getByText('−۵'));
  expect(purchase).toContainElement(screen.getByText('۰'));
  expect(screen.queryByText('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۷')).toBeNull();
  expect(screen.queryByText('−۴')).toBeNull();
  expect(screen.queryByText('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳')).toBeNull();
  expect(screen.queryByText(more)).toBeNull();
  expect(gateway.mock.calls.slice(1).map(([input]) => input.body)).toEqual([
    { limit: 5, cursor: orderId },
    { limit: 5, cursor: orderId },
  ]);
});

it('clears the previous page when access is revoked without reflecting the upstream message', async () => {
  await showFirst();
  gateway.mockRejectedValueOnce(
    new GatewayRequestError(403, 'test', { code: 'FORBIDDEN', message: orderId }),
  );
  fireEvent.click(screen.getByText(more));
  expect(await screen.findByRole('alert')).toHaveTextContent(/دسترسی/);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(document.body.innerHTML).not.toContain(orderId);
});

it.each([member('ORG-B'), member('ORG-A', ['DRIVER'], 'USR-B')])(
  'rejects a continuation after a change of tenant or actor (#%#)',
  async (other) => {
    reply(first);
    const result = await readPurchaseHistory(request());
    if (result.kind !== 'page' || !result.next) throw new Error('Expected a continuation');
    expect(JSON.stringify(result)).not.toContain(orderId);
    expect(Buffer.from(result.next.split('.')[0]!, 'base64url').toString()).not.toContain(orderId);
    session.mockResolvedValue(other);
    expect(await readPurchaseHistory(request(other, result.next))).toEqual({ kind: 'stale' });
    expect(gateway).toHaveBeenCalledTimes(1);
  },
);

it('refuses the old form after a tenant switch, even when starting over', async () => {
  session.mockResolvedValue(member('ORG-B'));
  expect(await readPurchaseHistory(request())).toEqual({ kind: 'forbidden' });
  expect(gateway).not.toHaveBeenCalled();
});

it('rechecks the fixture gate and role before every request', async () => {
  await showFirst();
  delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
  expect(purchaseStatementsEnabled(member())).toBe(false);
  fireEvent.click(screen.getByText(more));
  expect(await screen.findByRole('alert')).toHaveTextContent(/دسترسی/);
  expect(screen.queryByRole('listitem')).toBeNull();
  process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'true';
  session.mockResolvedValue(member('ORG-A', ['AUDITOR', 'DRIVER']));
  expect(await readPurchaseHistory(request())).toEqual({ kind: 'forbidden' });
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('rejects bad CSRF, client-supplied scope and raw or repeated cursors before dispatch', async () => {
  for (const key of [CSRF_FIELD, 'organizationId', 'userId', 'cursor']) {
    const form = request();
    form.set(key, orderId);
    expect(await readPurchaseHistory(form)).toEqual({ kind: 'forbidden' });
  }
  const raw = request(member(), orderId);
  expect(await readPurchaseHistory(raw)).toEqual({ kind: 'stale' });
  raw.append('continuation', orderId);
  expect(await readPurchaseHistory(raw)).toEqual({ kind: 'stale' });
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  { ...first, source: 'LIVE' },
  { ...first, items: [{ ...item, netPoints: '1' }] },
  { ...first, items: [{ ...item, amount: '1' }] },
  { ...first, items: [item, item] },
  { ...first, nextCursor: 'ORD_' + '3'.repeat(26) },
])('rejects malformed or non-fixture pages (#%#)', async (data) => {
  reply(data);
  expect(await readPurchaseHistory(request())).toEqual({ kind: 'unavailable' });
});
