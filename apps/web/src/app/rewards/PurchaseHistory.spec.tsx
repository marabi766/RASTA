import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { z } from 'zod';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import {
  purchaseStatementsEnabled,
  readPurchaseEvaluation,
  readPurchaseHistory,
} from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import { mintSubmissionId } from '@/server/submission';
import { actingAccessToken } from '@/test/session-token';
import {
  purchaseHistoryAction,
  submitHistoryPurchaseLookup,
  submitPurchaseOutcomes,
  submitPurchaseStatementRefresh,
  submitPurchaseStatements,
} from './actions';
import RewardsPage from './page';
import { PurchaseHistory } from './PurchaseHistory';

const mockPush = jest.fn<void, [string]>();
jest.mock('next/navigation', () => ({
  ...jest.requireActual<typeof import('next/navigation')>('next/navigation'),
  useRouter: () => ({ push: mockPush }),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: jest.fn(),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test:3000',
    WEB_SESSION_SECRET: 'test-only-purchase-history',
  }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));

const gateway = jest.mocked(callGatewayWrite);
const session = jest.mocked(currentSession);
const historyRequest = { limit: 5, sortDir: 'desc' };
const compensatedRequest = { ...historyRequest, compensatedOnly: true };
const orderId = 'ORD_' + '1'.repeat(26);
const item = {
  orderId,
  originalPoints: '9007199254740997',
  compensationPoints: '-4',
  netPoints: '9007199254740993',
};
const first = { source: 'FIXTURE', items: [item], nextCursor: orderId };
const start = 'نمایش سابقهٔ آزمایشی خرید';
const deductions = 'فقط خریدهای دارای کسر امتیاز';
const more = 'صفحهٔ بعدی خریدها';
const back = 'صفحهٔ قبلی خریدها';
const refreshPage = 'به‌روزرسانی خریدهای این صفحه';
const checkPage = 'بررسی دوبارهٔ صورت‌حساب‌های این صفحه';
const restart = 'نمایش از ابتدا';
const secondOrder = {
  orderId: 'ORD_' + '2'.repeat(26),
  originalPoints: '75',
  compensationPoints: '0',
  netPoints: '75',
};
const second = { source: 'FIXTURE', items: [secondOrder], nextCursor: secondOrder.orderId };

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

function request(owner = member(), next?: string, compensatedOnly = false): FormData {
  const form = new FormData();
  form.set(CSRF_FIELD, owner.csrfToken);
  form.set(SUBMISSION_FIELD, mintSubmissionId(owner));
  if (compensatedOnly) form.set('compensatedOnly', 'true');
  if (next) form.set('continuation', next);
  return form;
}

function reply(data: unknown): void {
  gateway.mockResolvedValueOnce({ correlationId: 'test', data });
}

async function openHistory(): Promise<ReturnType<typeof render>> {
  const owner = member();
  const view = render(
    <PurchaseHistory
      csrf={owner.csrfToken}
      submission={mintSubmissionId(owner)}
      loadAction={purchaseHistoryAction}
    />,
  );
  expect(gateway).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(start));
  await screen.findByText(more);
  return view;
}

async function showFirst(data = first): Promise<void> {
  reply(data);
  await openHistory();
}

async function showSecond(): Promise<void> {
  await showFirst();
  expect(screen.queryByText(back)).toBeNull();
  reply(second);
  fireEvent.click(screen.getByText(more));
  await screen.findByText('222222');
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
  jest.mocked(callGateway).mockReset();
  mockPush.mockReset();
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
  expect(gateway.mock.calls[1]![0].body).toEqual(historyRequest);
  expect(screen.queryByText(more)).toBeNull();
  expect(screen.queryByText(checkPage)).toBeNull();
});

it('drops a cursor rejected by the owner and only offers a clean restart', async () => {
  await showFirst();
  gateway.mockRejectedValueOnce(
    new GatewayRequestError(400, 'test', { code: 'VALIDATION_FAILED', message: orderId }),
  );
  fireEvent.click(screen.getByText(more));
  expect(await screen.findByRole('alert')).toHaveTextContent(/معتبر نیست/);
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(document.body.innerHTML).not.toContain(orderId);
  expect(gateway.mock.calls[1]![0].body).toEqual({ ...historyRequest, cursor: orderId });
  reply({ source: 'FIXTURE', items: [secondOrder] });
  fireEvent.click(screen.getByText(restart));
  await screen.findByText('222222');
  expect(gateway).toHaveBeenCalledTimes(3);
  expectFirstPageRequest(gateway.mock.calls[2]![0]);
});

it('withholds the whole page if the service repeats the boundary purchase', async () => {
  await showFirst();
  reply({ source: 'FIXTURE', items: [item, secondOrder] });
  fireEvent.click(screen.getByText(more));
  await screen.findByRole('alert');
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(screen.queryByText(more)).toBeNull();
  expect(gateway.mock.calls[1]![0].body).toEqual({ ...historyRequest, cursor: orderId });
});

function expectFirstPageRequest(call: Parameters<typeof callGatewayWrite>[0]): void {
  expect(call.path).toBe('/v1/rewards/me/purchase/history');
  expect(call.method).toBe('POST');
  expect(call.idempotencyKey).toBeUndefined();
  expect(call.body).toEqual(historyRequest);
  expect(credentialHeaders(call.credential)).toEqual({
    authorization: 'Bearer ' + member().accessToken,
    'x-organization-id': 'ORG-A',
  });
}

function purchase(digit: string): typeof secondOrder {
  return { ...secondOrder, orderId: 'ORD_' + digit.repeat(26) };
}

function mockPostingHistory(postings: readonly (typeof secondOrder)[]): void {
  const query = z.strictObject({
    limit: z.number(),
    sortDir: z.enum(['asc', 'desc']).prefault('asc'),
    compensatedOnly: z.boolean().optional(),
    cursor: z.string().optional(),
  });
  gateway.mockImplementation(async ({ body }) => {
    const { limit, sortDir, cursor, compensatedOnly } = query.parse(body);
    const matches = compensatedOnly
      ? postings.filter((row) => row.compensationPoints !== '0')
      : postings;
    const ordered = sortDir === 'desc' ? [...matches].reverse() : matches;
    const offset = cursor ? ordered.findIndex((entry) => entry.orderId === cursor) + 1 : 0;
    const items = ordered.slice(offset, offset + limit);
    const nextCursor = offset + limit < ordered.length ? items.at(-1)?.orderId : undefined;
    return { correlationId: 'test', data: { source: 'FIXTURE', items, nextCursor } };
  });
}

it('pages past a fresh insert without repeating purchases and shows it first on restart', async () => {
  // Posting order deliberately differs from ID order. A correction does not move its purchase.
  const postings = [
    { ...item, compensationPoints: '0', netPoints: item.originalPoints },
    secondOrder,
    ...['7', '4', '8', '3', '6'].map(purchase),
  ];
  mockPostingHistory(postings);
  const suffixes = (): (string | null)[] =>
    screen.getAllByRole('listitem').map((row) => within(row).getByText(/^[0-9]{6}$/u).textContent);

  await openHistory();
  expect(screen.getByText(/از جدیدترین به قدیمی‌ترین/)).toBeInTheDocument();
  expect(suffixes()).toEqual(['666666', '333333', '888888', '444444', '777777']);
  postings.push(purchase('5'));
  postings[0] = item;
  fireEvent.click(screen.getByText(more));
  await screen.findByText('111111');
  expect(suffixes()).toEqual(['222222', '111111']);
  expect(screen.queryByText(more)).toBeNull();
  expect(screen.getByText(/برای دیدن خریدهای تازه/)).toBeInTheDocument();
  const oldest = within(screen.getAllByRole('listitem')[1]!);
  expect(oldest.getAllByRole('definition').map((field) => field.textContent)).toEqual([
    '۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۷',
    '−۴',
    '۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳',
  ]);
  fireEvent.click(screen.getByText(restart));
  await screen.findByText('555555');
  expect(suffixes()).toEqual(['555555', '666666', '333333', '888888', '444444']);
  expect(screen.queryByText(/برای دیدن خریدهای تازه/)).toBeNull();
  expect(gateway.mock.calls.map(([call]) => call.body)).toEqual([
    historyRequest,
    { ...historyRequest, cursor: purchase('7').orderId },
    historyRequest,
  ]);
});

it('shows exact personal fixture points outside the balance and retries the same POST page', async () => {
  await showFirst();
  expectFirstPageRequest(gateway.mock.calls[0]![0]);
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
    { ...historyRequest, cursor: orderId },
    { ...historyRequest, cursor: orderId },
  ]);
});

it('rereads page two from page three, retries the same position and shows a new reversal', async () => {
  await showSecond();
  reply({ source: 'FIXTURE', items: [{ ...item, orderId: 'ORD_' + '3'.repeat(26) }] });
  fireEvent.click(screen.getByText(more));
  await screen.findByText('333333');
  expect(screen.queryByText(more)).toBeNull();

  gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test'));
  fireEvent.click(screen.getByRole('button', { name: back }));
  await screen.findByRole('alert');
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(screen.queryByText(back)).toBeNull();

  reply({ ...second, items: [{ ...secondOrder, compensationPoints: '-75', netPoints: '0' }] });
  fireEvent.click(screen.getByText('تلاش دوباره'));
  await screen.findByText('222222');
  expect(screen.getAllByRole('definition').map((field) => field.textContent)).toEqual([
    '۷۵',
    '−۷۵',
    '۰',
  ]);
  expect(screen.getByText(more)).toBeInTheDocument();
  expect(document.body.innerHTML).not.toContain(secondOrder.orderId);

  reply(first);
  fireEvent.click(screen.getByText(back));
  await screen.findByText('111111');
  expect(screen.queryByText(back)).toBeNull();
  expect(gateway.mock.calls.map(([input]) => input.body)).toEqual([
    historyRequest,
    { ...historyRequest, cursor: orderId },
    { ...historyRequest, cursor: secondOrder.orderId },
    { ...historyRequest, cursor: orderId },
    { ...historyRequest, cursor: orderId },
    historyRequest,
  ]);
  expect(session).toHaveBeenCalledTimes(6);
});

it('drops all previous positions when starting over', async () => {
  await showSecond();
  expect(screen.getByText(back)).toBeInTheDocument();
  reply(first);
  fireEvent.click(screen.getByText(restart));
  await screen.findByText('111111');
  expect(screen.queryByText(back)).toBeNull();
  expect(gateway.mock.calls[2]![0].body).toEqual(historyRequest);
});

it('resets both trails when switching modes and retries the same filtered page after an outage', async () => {
  await showSecond();
  const filter = screen.getByRole('checkbox', { name: deductions });
  expect(filter).not.toBeChecked();
  reply(first);
  fireEvent.click(filter);
  await screen.findByText('−۴');
  expect(screen.queryByText(back)).toBeNull();
  expect(screen.queryByText('222222')).toBeNull();
  gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test'));
  fireEvent.click(screen.getByText(more));
  await screen.findByRole('alert');
  expect(filter).toBeChecked();
  expect(screen.queryByRole('listitem')).toBeNull();

  const older = { ...secondOrder, compensationPoints: '-75', netPoints: '0' };
  reply({ source: 'FIXTURE', items: [older] });
  fireEvent.click(screen.getByText('تلاش دوباره'));
  await screen.findByText('−۷۵');
  expect(screen.getByText(back)).toBeEnabled();
  reply({ source: 'FIXTURE', items: [older] });
  fireEvent.click(screen.getByText(refreshPage));
  await screen.findByText('−۷۵');
  reply(first);
  fireEvent.click(filter);
  await screen.findByText('−۴');
  expect(filter).not.toBeChecked();
  expect(screen.queryByText(back)).toBeNull();
  expect(gateway.mock.calls.slice(2).map(([call]) => call.body)).toEqual([
    compensatedRequest,
    { ...compensatedRequest, cursor: orderId },
    { ...compensatedRequest, cursor: orderId },
    { ...compensatedRequest, cursor: orderId },
    historyRequest,
  ]);
});

it.each([back, refreshPage])('blocks %s locally after a tenant switch', async (action) => {
  await showSecond();
  session.mockResolvedValue(member('ORG-B'));
  fireEvent.click(screen.getByRole('button', { name: action }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/دسترسی/);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(2);
});

it.each([more, refreshPage])('clears rows and masks a denied %s', async (action) => {
  await showSecond();
  gateway.mockRejectedValueOnce(
    new GatewayRequestError(403, 'test', { code: 'FORBIDDEN', message: orderId }),
  );
  fireEvent.click(screen.getByRole('button', { name: action }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/دسترسی/);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(document.body.innerHTML).not.toContain(orderId);
});

it('rejects legacy and ascending signatures over the same sealed cursor before dispatch', async () => {
  const owner = member();
  reply(first);
  const result = await readPurchaseHistory(request(owner));
  if (result.kind !== 'page' || !result.next) throw new Error('Expected a continuation');
  const purpose = 'reward-personal-purchase-history';
  const link = verifyPayload(
    owner,
    purpose + '-desc',
    result.next,
    z.object({ sealed: z.string() }),
  );
  if (!link) throw new Error('Expected a descending continuation');
  for (const other of [purpose, purpose + '-asc']) {
    const stale = signPayload(owner, other, link, 60);
    expect(await readPurchaseHistory(request(owner, stale))).toEqual({ kind: 'stale' });
  }
  const override = request(owner, result.next);
  override.set('sortDir', 'asc');
  expect(await readPurchaseHistory(override)).toEqual({ kind: 'forbidden' });
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each([
  member('ORG-B'),
  member('ORG-A', ['DRIVER'], 'USR-B'),
  { ...member(), csrfToken: 'new-login' },
])('rejects a continuation after a change of tenant, actor or login (#%#)', async (other) => {
  for (const compensatedOnly of [false, true]) {
    session.mockResolvedValue(member());
    reply(first);
    const result = await readPurchaseHistory(request(member(), undefined, compensatedOnly));
    if (result.kind !== 'page' || !result.next) throw new Error('Expected a continuation');
    expect(JSON.stringify(result)).not.toContain(orderId);
    expect(Buffer.from(result.next.split('.')[0]!, 'base64url').toString()).not.toContain(orderId);
    session.mockResolvedValue(other);
    expect(await readPurchaseHistory(request(other, result.next, compensatedOnly))).toEqual({
      kind: 'stale',
    });
  }
  expect(gateway).toHaveBeenCalledTimes(2);
});

it('rejects valid continuations in the opposite mode before dispatch even for the same order', async () => {
  for (const compensatedOnly of [false, true]) {
    reply(first);
    const result = await readPurchaseHistory(request(member(), undefined, compensatedOnly));
    if (result.kind !== 'page' || !result.next) throw new Error('Expected a continuation');
    const mismatch = request(member(), result.next, !compensatedOnly);
    expect(await readPurchaseHistory(mismatch)).toEqual({ kind: 'stale' });
    if (compensatedOnly) {
      mismatch.set('compensatedOnly', 'false');
      expect(await readPurchaseHistory(mismatch)).toEqual({ kind: 'stale' });
    }
  }
  expect(gateway.mock.calls.map(([call]) => call.body)).toEqual([
    historyRequest,
    compensatedRequest,
  ]);
});

it('rejects ambiguous filters locally and withholds an unfiltered reply in deductions mode', async () => {
  for (const values of [['1'], [''], ['true', 'true'], ['false', 'true']]) {
    const form = request();
    for (const value of values) form.append('compensatedOnly', value);
    expect(await readPurchaseHistory(form)).toEqual({ kind: 'forbidden' });
  }
  expect(gateway).not.toHaveBeenCalled();
  reply({ ...second, items: [item, secondOrder] });
  expect(await readPurchaseHistory(request(member(), undefined, true))).toEqual({
    kind: 'unavailable',
  });
  expect(gateway).toHaveBeenCalledTimes(1);
});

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
  for (const key of [
    CSRF_FIELD,
    'organizationId',
    'userId',
    'cursor',
    'sortDir',
    'compensatedOnly',
  ]) {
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
  {
    source: 'FIXTURE',
    items: Array.from({ length: 6 }, (_, index) => ({
      ...item,
      orderId: 'ORD_' + String(index + 1).repeat(26),
    })),
  },
  { ...first, nextCursor: 'ORD_' + '3'.repeat(26) },
])('rejects malformed or non-fixture pages (#%#)', async (data) => {
  reply(data);
  expect(await readPurchaseHistory(request())).toEqual({ kind: 'unavailable' });
});

const refresh = 'به‌روزرسانی صورت‌حساب';
const awards = 'مشاهدهٔ جزئیات پاداش';
const comparison = 'تغییر امتیازها از آخرین دریافت موفق';
const otherId = 'ORD_' + '2'.repeat(20) + orderId.slice(-6);
const sameSuffix = {
  ...first,
  items: [
    item,
    { orderId: otherId, originalPoints: '50', compensationPoints: '-1', netPoints: '49' },
  ],
  nextCursor: otherId,
};

const owner = { organizationId: 'ORG-A', userId: 'USR-A' };
const grantId = 'RWD_' + '1'.repeat(26);
const lookupPath = '/v1/rewards/me/purchase/lookup?includeReservedPoints=true';

it('retries only the selected purchase despite identical suffixes and opens its signed breakdown', async () => {
  await showFirst(sameSuffix);
  const row = within(screen.getAllByRole('listitem')[1]!);
  const selected = row.getByRole('button', { name: awards + ' برای سفارش ردیف ۲' });
  gateway.mockRejectedValueOnce(
    new GatewayRequestError(503, 'test', { code: 'UNAVAILABLE', message: otherId }),
  );
  fireEvent.click(selected);
  expect(selected).toBeDisabled();
  expect(screen.getByText(more)).toBeDisabled();
  fireEvent.click(selected);
  expect(await row.findByRole('alert')).toHaveTextContent(
    'دریافت جزئیات پاداش این سفارش انجام نشد.',
  );
  expect(row.getByText('۴۹')).toBeInTheDocument();
  expect(screen.getByText(more)).toBeEnabled();
  expect(document.body.innerHTML).not.toContain(otherId);
  expect(mockPush).not.toHaveBeenCalled();

  reply({ ...owner, grantId });
  fireEvent.click(row.getByText('تلاش دوباره برای جزئیات پاداش'));
  await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
  expect(gateway).toHaveBeenCalledTimes(3);
  expectFirstPageRequest(gateway.mock.calls[0]![0]);
  for (const [call] of gateway.mock.calls.slice(1)) {
    expect(call.path).toBe(lookupPath);
    expect(call.method).toBe('POST');
    expect(call.body).toEqual({ orderId: otherId });
    expect(call.idempotencyKey).toBeUndefined();
    expect(credentialHeaders(call.credential)).toEqual({
      authorization: 'Bearer ' + member().accessToken,
      'x-organization-id': owner.organizationId,
    });
  }
  await expectSignedBreakdownAfterOutage();
  expect(gateway).toHaveBeenCalledTimes(3);
});

async function expectSignedBreakdownAfterOutage(): Promise<Record<string, string>> {
  const url = new URL(mockPush.mock.calls[0]![0], 'https://test.invalid');
  expect(url.pathname).toBe('/rewards');
  expect(url.hash).toBe('#recent-grants');
  const params = Object.fromEntries(url.searchParams);
  expect(params).toEqual({
    ctx: pageContext(member()),
    history: 'purchases',
    detail: expect.any(String),
    purchaseReturn: expect.any(String),
  });
  expect(Buffer.from(params.detail!.split('.')[0]!, 'base64url').toString()).not.toContain(otherId);
  for (const id of [orderId, otherId, grantId]) {
    expect(url.href).not.toContain(id);
    expect(document.body.innerHTML).not.toContain(id);
  }

  const read = jest.mocked(callGateway);
  read.mockRejectedValue(new GatewayRequestError(503, 'test'));
  const view = render(await RewardsPage({ searchParams: Promise.resolve(params) }));
  expect(screen.getByText('دریافت امتیازها ممکن نشد')).toBeInTheDocument();
  const retry = within(document.getElementById('recent-grants')!).getByRole('link', {
    name: 'تلاش دوباره',
  });
  const retryUrl = new URL(retry.getAttribute('href')!, url);
  expect(retryUrl.searchParams.get('detail')).toBe(params.detail);
  expect(retryUrl.searchParams.get('purchaseReturn')).toBe(params.purchaseReturn);
  const grant = {
    ...owner,
    grantedAt: '2026-04-04T10:00:00.000Z',
    triggerEvent: 'ORDER_COMPLETED',
  };
  const grants = [
    { ...grant, id: grantId, points: 1 },
    { ...grant, id: 'RWD_' + '2'.repeat(26), points: 47 },
  ];
  read.mockImplementation(async ({ path }) => {
    if (path !== '/v1/rewards/me/purchase?grantId=' + grantId + '&includeReservedPoints=true')
      throw new GatewayRequestError(503, 'test');
    return {
      correlationId: 'test',
      data: { ...owner, totalPoints: 1234, grossPoints: 48, grants },
    };
  });
  view.rerender(
    await RewardsPage({ searchParams: Promise.resolve(Object.fromEntries(retryUrl.searchParams)) }),
  );
  const detail = screen.getByRole('region', { name: 'جزئیات امتیازهای خرید' });
  expect(detail).toHaveTextContent(/جمع ناخالص امتیازهای این خرید.*۴۸ امتیاز.*۱ امتیاز.*۴۷ امتیاز/);
  expect(document.body.innerHTML).not.toContain(otherId);
  expect(document.body.innerHTML).not.toContain(grantId);
  const link = within(detail).getByRole('link', { name: 'بازگشت به سابقهٔ خریدها' });
  const back = new URL(link.getAttribute('href')!, url);
  const destination = Object.fromEntries(back.searchParams);
  expect(destination).toEqual({
    ctx: pageContext(member()),
    history: 'purchases',
    personalPage: expect.any(String),
  });
  expect(
    JSON.parse(Buffer.from(destination.personalPage!.split('.')[0]!, 'base64url').toString()),
  ).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
  for (const id of [orderId, otherId, secondOrder.orderId, grantId]) {
    expect(back.href).not.toContain(id);
    expect(
      Buffer.from(params.purchaseReturn!.split('.')[0]!, 'base64url').toString(),
    ).not.toContain(id);
  }
  view.unmount();
  return destination;
}

it('keeps the statement without inventing a grant on a private miss', async () => {
  await showFirst();
  reply({ ...owner, grantId: null });
  fireEvent.click(screen.getByText(awards));
  await screen.findByText('پاداشی برای این سفارش پیدا نشد.');
  expect(screen.getByText('امتیاز خالص')).toBeInTheDocument();
  expect(mockPush).not.toHaveBeenCalled();
  expect(gateway).toHaveBeenCalledTimes(2);
});

it('retries malformed reservation evidence and opens only the confirmed refund notice', async () => {
  await showFirst();
  const notice = {
    evaluation: 'EVALUATED',
    outstandingRuleCount: 2,
    reversal: { status: 'APPLIED', hasPendingCase: false },
  };
  const reservation = { ...owner, grantId: null, ...notice };
  reply({ ...reservation, reversal: { ...notice.reversal, reversalId: 'private-refund' } });
  fireEvent.click(screen.getByText(awards));
  const retry = await screen.findByText('تلاش دوباره برای جزئیات پاداش');
  expect(mockPush).not.toHaveBeenCalled();
  expect(document.body.innerHTML).not.toContain('private-refund');
  reply(reservation);
  fireEvent.click(retry);
  await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
  const url = new URL(mockPush.mock.calls[0]![0], 'https://test.invalid');
  expect(readPurchaseEvaluation(member(), url.searchParams.get('evaluation'))).toEqual(notice);
  expect(url.searchParams.has('detail')).toBe(false);
  expect(gateway).toHaveBeenCalledTimes(3);
  for (const [call] of gateway.mock.calls.slice(1)) {
    expect(call).toMatchObject({ method: 'POST', path: lookupPath, body: { orderId } });
    expect(call.idempotencyKey).toBeUndefined();
  }
});

it('opens a pending evaluation without exposing reserved points or claiming an award', async () => {
  await showFirst();
  const notice = { evaluation: 'EVALUATED', outstandingRuleCount: 2, outstandingPoints: 20 };
  reply({ ...owner, grantId: null, ...notice });
  fireEvent.click(screen.getByText(awards));
  await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
  const url = new URL(mockPush.mock.calls[0]![0], 'https://test.invalid');
  const params = Object.fromEntries(url.searchParams);
  expect(params).toEqual({
    ctx: pageContext(member()),
    history: 'purchases',
    evaluation: expect.any(String),
  });
  expect(
    JSON.parse(Buffer.from(params.evaluation!.split('.')[0]!, 'base64url').toString()),
  ).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
  expect(readPurchaseEvaluation(member(), params.evaluation)).toEqual(notice);
  expect(gateway).toHaveBeenCalledTimes(2);
  expect(gateway.mock.calls[1]![0].path).toBe(lookupPath);
});

it.each([
  { ...owner, organizationId: 'ORG-B' },
  { ...owner, userId: 'USR-B' },
])('never opens a mismatched purchase lookup reply (#%#)', async (foreign) => {
  await showFirst();
  reply({ ...foreign, grantId });
  fireEvent.click(screen.getByText(awards));
  await screen.findByText('تلاش دوباره برای جزئیات پاداش');
  expect(mockPush).not.toHaveBeenCalled();
  expect(document.body.innerHTML).not.toContain(grantId);
  expect(gateway).toHaveBeenCalledTimes(2);
});

it.each([
  [401, 'UNAUTHENTICATED'],
  [403, 'FORBIDDEN'],
  [404, 'NOT_FOUND'],
] as const)('clears private rows when lookup is denied (%i)', async (status, code) => {
  await showFirst();
  gateway.mockRejectedValueOnce(
    new GatewayRequestError(status, 'test', { code, message: orderId }),
  );
  fireEvent.click(screen.getByText(awards));
  expect(await screen.findByRole('alert')).toHaveTextContent(/دسترسی/);
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(document.body.innerHTML).not.toContain(orderId);
  expect(mockPush).not.toHaveBeenCalled();
  expect(gateway).toHaveBeenCalledTimes(2);
});

it('refreshes every first-page total in one authenticated read despite identical suffixes', async () => {
  await showFirst(sameSuffix);
  reply({
    source: 'FIXTURE',
    items: [
      { ...item, compensationPoints: '-5', netPoints: '9007199254740992' },
      { ...sameSuffix.items[1]!, compensationPoints: '-50', netPoints: '0' },
    ],
  });
  fireEvent.click(screen.getByRole('button', { name: refreshPage }));
  expect(screen.getByRole('status')).toHaveTextContent('در حال دریافت سابقهٔ خرید');
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  await screen.findByText('−۵۰');
  expect(
    screen.getAllByRole('listitem').map((row) =>
      within(row)
        .getAllByRole('definition')
        .map((value) => value.textContent),
    ),
  ).toEqual([
    ['۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۷', '−۵', '۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۲'],
    ['۵۰', '−۵۰', '۰'],
  ]);
  expect(screen.queryByText(more)).toBeNull();
  expect(screen.queryByText(back)).toBeNull();
  expect(screen.queryByText(restart)).toBeNull();
  expect(screen.getByRole('button', { name: refreshPage })).toBeEnabled();
  expect(gateway).toHaveBeenCalledTimes(2);
  expectFirstPageRequest(gateway.mock.calls[1]![0]);
  for (const id of [orderId, otherId]) expect(document.body.innerHTML).not.toContain(id);
});

it('refreshes page two in place and follows its new next cursor', async () => {
  await showSecond();
  reply({
    source: 'FIXTURE',
    items: [
      { ...secondOrder, compensationPoints: '-12', netPoints: '63' },
      { ...item, orderId: otherId },
    ],
    nextCursor: otherId,
  });
  fireEvent.click(screen.getByRole('button', { name: refreshPage }));
  await screen.findByText('−۱۲');
  expect(screen.getByText('۶۳')).toBeInTheDocument();
  expect(screen.getByText(back)).toBeEnabled();
  expect(screen.getByText(restart)).toBeEnabled();

  reply({ source: 'FIXTURE', items: [{ ...item, orderId: 'ORD_' + '3'.repeat(26) }] });
  fireEvent.click(screen.getByText(more));
  await screen.findByText('333333');
  expect(gateway.mock.calls.slice(2).map(([call]) => call.body)).toEqual([
    { ...historyRequest, cursor: orderId },
    { ...historyRequest, cursor: otherId },
  ]);
});

it('retries a failed page refresh at the same position and keeps the full path back', async () => {
  await showSecond();
  reply({ source: 'FIXTURE', items: [{ ...item, orderId: otherId }] });
  fireEvent.click(screen.getByText(more));
  await screen.findByText('−۴');

  gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test'));
  fireEvent.click(screen.getByRole('button', { name: refreshPage }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/دریافت این صفحه/);
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(screen.queryByText(refreshPage)).toBeNull();
  expect(screen.getByText(restart)).toBeEnabled();

  reply({
    source: 'FIXTURE',
    items: [{ ...item, orderId: otherId, compensationPoints: '-7', netPoints: '9007199254740990' }],
  });
  fireEvent.click(screen.getByRole('button', { name: 'تلاش دوباره' }));
  await screen.findByText('−۷');
  expect(screen.getByText('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۰')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  reply(second);
  fireEvent.click(screen.getByText(back));
  await screen.findByText('222222');
  reply(first);
  fireEvent.click(screen.getByText(back));
  await screen.findByText('111111');
  expect(screen.queryByText(back)).toBeNull();
  expect(gateway.mock.calls.slice(3).map(([call]) => call.body)).toEqual([
    { ...historyRequest, cursor: secondOrder.orderId },
    { ...historyRequest, cursor: secondOrder.orderId },
    { ...historyRequest, cursor: orderId },
    historyRequest,
  ]);
});

function expectChanges(row: HTMLElement, expected: [string, string, string]): void {
  const changes = within(within(row).getByLabelText(comparison));
  expect(changes.getAllByRole('term').map((term) => term.textContent)).toEqual([
    'امتیاز اولیه',
    'اصلاح امتیاز',
    'امتیاز خالص',
  ]);
  expect(changes.getAllByRole('definition').map((value) => value.textContent)).toEqual(expected);
}

const retryFailed = /^تلاش دوباره فقط برای/;
const corrected = { originalPoints: '50', compensationPoints: '-10', netPoints: '40' };
const reversed = {
  originalPoints: item.originalPoints,
  compensationPoints: '-' + item.originalPoints,
  netPoints: '0',
};

it('returns from a retried award to fresh filtered page two and can still navigate back', async () => {
  const view = render(
    <PurchaseHistory
      csrf={member().csrfToken}
      submission={mintSubmissionId(member())}
      loadAction={purchaseHistoryAction}
    />,
  );
  fireEvent.click(screen.getByRole('checkbox', { name: deductions }));
  reply(first);
  fireEvent.click(screen.getByText(start));
  reply({ ...second, items: [{ ...secondOrder, ...corrected }] });
  fireEvent.click(await screen.findByText(more));
  await screen.findByText('۴۰');
  reply({ ...owner, grantId });
  fireEvent.click(screen.getByText(awards));
  await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
  view.unmount();
  const params = await expectSignedBreakdownAfterOutage();

  const finish = holdHistory();
  const returned = await RewardsPage({ searchParams: Promise.resolve(params) });
  render(<StrictMode>{returned}</StrictMode>);
  const history = within(screen.getByRole('region', { name: 'سابقهٔ آزمایشی خریدهای من' }));
  await waitFor(() => expect(gateway).toHaveBeenCalledTimes(4));
  expect(history.getByRole('checkbox', { name: deductions })).toBeChecked();
  expect(history.queryByRole('listitem')).toBeNull();
  await act(async () => finish({ ...second, items: [{ ...secondOrder, ...reversed }] }));
  expect(history.getByText('222222')).toBeInTheDocument();
  expect(history.getByText('۰')).toBeInTheDocument();
  expect(history.queryByText('۴۰')).toBeNull();
  expect(history.queryByLabelText(comparison)).toBeNull();
  reply(first);
  fireEvent.click(history.getByText(back));
  await history.findByText('111111');
  expect(history.getByRole('checkbox', { name: deductions })).toBeChecked();
  expect(history.queryByText(back)).toBeNull();
  expect(gateway.mock.calls.map(([call]) => call.body)).toEqual([
    compensatedRequest,
    { ...compensatedRequest, cursor: orderId },
    { orderId: secondOrder.orderId },
    { ...compensatedRequest, cursor: orderId },
    compensatedRequest,
  ]);
});

it('retains the previous hop on a deep return and never mistakes a missing hop for page one', async () => {
  const third = { source: 'FIXTURE', items: [purchase('3')] };
  reply(first);
  const view = await openHistory();
  reply(second);
  fireEvent.click(screen.getByText(more));
  await screen.findByText('222222');
  reply(third);
  fireEvent.click(screen.getByText(more));
  await screen.findByText('333333');
  reply({ ...owner, grantId });
  fireEvent.click(screen.getByText(awards));
  await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
  view.unmount();
  const params = await expectSignedBreakdownAfterOutage();

  reply(third);
  const returned = render(await resumePage(params.personalPage!));
  await screen.findByText('333333');
  reply(second);
  fireEvent.click(screen.getByText(back));
  await screen.findByText('222222');
  expect(gateway.mock.calls.slice(-2).map(([call]) => call.body)).toEqual([
    { ...historyRequest, cursor: secondOrder.orderId },
    { ...historyRequest, cursor: orderId },
  ]);
  returned.unmount();
  reply(third);
  render(await resumePage(params.personalPage!));
  await screen.findByText('333333');
  expect(screen.queryByText(back)).toBeNull();
  expect(screen.getByText(restart)).toBeEnabled();
});

function holdHistory(): (data: unknown) => void {
  let finish!: (data: unknown) => void;
  gateway.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = (data) => resolve({ correlationId: 'test', data });
    }),
  );
  return finish;
}

async function resumePage(
  personalPage: string | string[],
  user = member(),
): Promise<React.JSX.Element> {
  jest.mocked(callGateway).mockRejectedValue(new GatewayRequestError(503, 'test'));
  return RewardsPage({
    searchParams: Promise.resolve({ ctx: pageContext(user), history: 'purchases', personalPage }),
  });
}

it('drops an expired return between rendering and dispatch and restarts without its cursor', async () => {
  const { next } = await historyLinks();
  const page = await resumePage(next);
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
  render(page);
  const history = within(screen.getByRole('region', { name: 'سابقهٔ آزمایشی خریدهای من' }));
  expect(await history.findByRole('alert')).toHaveTextContent(/معتبر نیست/);
  expect(history.queryByRole('listitem')).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(1);
  reply(first);
  fireEvent.click(history.getByText(restart));
  await history.findByText('111111');
  expect(gateway.mock.calls[1]![0].body).toEqual(historyRequest);
});

it.each([member('ORG-A', ['DRIVER'], 'USR-B'), member('ORG-A', ['DRIVER', 'AUDITOR'])])(
  'rechecks the actor and permissions after rendering the return link (#%#)',
  async (other) => {
    const { next } = await historyLinks();
    const page = await resumePage(next);
    session.mockResolvedValue(other);
    render(page);
    const history = within(screen.getByRole('region', { name: 'سابقهٔ آزمایشی خریدهای من' }));
    expect(await history.findByRole('alert')).toHaveTextContent(/دسترسی|معتبر نیست/);
    expect(history.queryByRole('listitem')).toBeNull();
    expect(gateway).toHaveBeenCalledTimes(1);
  },
);

it('never resumes duplicate, forged, wrong-purpose or expired page links', async () => {
  const { next, ref } = await historyLinks();
  const later = Date.now() + 2 * 60 * 60 * 1000;
  for (const token of [[next, next], next + 'x', ref, next]) {
    if (token === next) jest.spyOn(Date, 'now').mockReturnValue(later);
    const view = render(await resumePage(token));
    expect(await screen.findByText(/این سابقه دیگر معتبر نیست/)).toBeInTheDocument();
    expect(screen.queryByText(more)).toBeNull();
    view.unmount();
  }
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each([
  member('ORG-B'),
  member('ORG-A', ['DRIVER'], 'USR-B'),
  { ...member(), csrfToken: 'new-login' },
])('discards a late return after a change of tenant, actor or login (#%#)', async (other) => {
  reply(first);
  const page = await readPurchaseHistory(request(member(), undefined, true));
  if (page.kind !== 'page' || !page.next) throw new Error('Expected a filtered continuation');
  const finish = holdHistory();
  const view = render(await resumePage(page.next));
  await waitFor(() => expect(gateway).toHaveBeenCalledTimes(2));
  session.mockResolvedValue(other);
  view.rerender(await resumePage(page.next, other));
  await act(async () => finish({ ...second, items: [{ ...secondOrder, ...corrected }] }));
  const history = within(screen.getByRole('region', { name: 'سابقهٔ آزمایشی خریدهای من' }));
  expect(history.getByRole('alert')).toHaveTextContent(/معتبر نیست/);
  expect(history.queryByRole('listitem')).toBeNull();
  expect(history.getByRole('checkbox', { name: deductions })).not.toBeChecked();
  expect(gateway).toHaveBeenCalledTimes(2);
});

it('finds an older reversal beyond page one and opens its own signed source through a detail outage', async () => {
  mockPostingHistory([
    { orderId: otherId, ...reversed },
    item,
    ...['3', '4', '5', '6', '7'].map(purchase),
  ]);
  const view = await openHistory();
  expect(screen.getAllByRole('listitem')).toHaveLength(historyRequest.limit);
  expect(screen.queryByText('111111')).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: deductions }));
  await screen.findByText('−۴');
  expect(screen.getAllByText('111111')).toHaveLength(2);
  expect(screen.queryByText(more)).toBeNull();
  const row = within(screen.getAllByRole('listitem')[1]!);
  expect(row.getByText('−۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۷')).toBeInTheDocument();
  expect(row.getByText('۰')).toBeInTheDocument();
  expect(gateway.mock.calls.map(([call]) => call.body)).toEqual([
    historyRequest,
    compensatedRequest,
  ]);

  reply({ ...owner, grantId });
  fireEvent.click(row.getByText(awards));
  await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
  expect(gateway.mock.calls[2]![0]).toMatchObject({
    method: 'POST',
    path: lookupPath,
    body: { orderId: otherId },
  });
  view.unmount();
  const params = await expectSignedBreakdownAfterOutage();
  gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test'));
  render(await resumePage(params.personalPage!));
  const history = within(screen.getByRole('region', { name: 'سابقهٔ آزمایشی خریدهای من' }));
  expect(await history.findByRole('alert')).toHaveTextContent(/دریافت این صفحه/);
  expect(history.getByRole('checkbox', { name: deductions })).toBeChecked();
  expect(history.queryByRole('listitem')).toBeNull();
  expect(gateway.mock.calls[3]![0].body).toEqual(compensatedRequest);
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
  fireEvent.click(history.getByText('تلاش دوباره'));
  expect(await history.findByRole('alert')).toHaveTextContent(/معتبر نیست/);
  expect(history.queryByRole('listitem')).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(4);
});

function holdStatement(): (statement: unknown) => void {
  let finish!: (statement: unknown) => void;
  gateway.mockReturnValueOnce(
    new Promise((resolve, reject) => {
      finish = (statement) => {
        if (statement instanceof GatewayRequestError) reject(statement);
        else resolve({ correlationId: 'test', data: { source: 'FIXTURE', statement } });
      };
    }),
  );
  return finish;
}

it('checks only the loaded signed rows in sequence and links late corrections despite identical suffixes', async () => {
  await showFirst(sameSuffix);
  const rows = screen.getAllByRole('listitem');
  const finish = holdStatement();
  reply({ source: 'FIXTURE', statement: corrected });
  const check = screen.getByRole('button', { name: checkPage });
  fireEvent.click(check);
  expect(check).toBeDisabled();
  for (const row of rows) {
    for (const button of within(row).getAllByRole('button')) expect(button).toBeDisabled();
  }
  fireEvent.click(check);
  await waitFor(() => expect(gateway).toHaveBeenCalledTimes(2));
  expect(screen.getByText(/۲ صورت‌حساب باقی مانده است/)).toBeInTheDocument();
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  await act(async () => finish(reversed));
  expect(check).toBeEnabled();
  expectChanges(rows[0]!, ['۰', '−۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳', '−۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳']);
  expect(within(rows[0]!).getByLabelText('امتیازهای فعلی سفارش')).toHaveTextContent('امتیاز خالص۰');
  expectChanges(rows[1]!, ['۰', '−۹', '−۹']);
  expect(within(rows[1]!).getByText(/بابت اصلاح این سفارش، ۹ امتیاز آزمایشی/)).toBeInTheDocument();
  expect(screen.getByText(more)).toBeEnabled();
  expectFirstPageRequest(gateway.mock.calls[0]![0]);
  expect(gateway.mock.calls.slice(1).map(([call]) => call.body)).toEqual([
    { orderId },
    { orderId: otherId },
  ]);
  for (const [call] of gateway.mock.calls.slice(1)) {
    expect(call.path).toBe('/v1/rewards/me/purchase/statement');
    expect(call.method).toBe('POST');
    expect(call.idempotencyKey).toBeUndefined();
    expect(credentialHeaders(call.credential)).toEqual({
      authorization: 'Bearer ' + member().accessToken,
      'x-organization-id': 'ORG-A',
    });
  }
  for (const id of [orderId, otherId]) expect(document.body.innerHTML).not.toContain(id);
});

it('retries only unavailable rows of a full page, keeping the last successful comparison per order', async () => {
  const fourth = { ...secondOrder, orderId: 'ORD_' + '3'.repeat(26) };
  const fifth = { ...secondOrder, orderId: 'ORD_' + '4'.repeat(26) };
  const items = [...sameSuffix.items, secondOrder, fourth, fifth];
  await showFirst({ ...first, items, nextCursor: fifth.orderId });
  const rows = screen.getAllByRole('listitem');
  reply({ source: 'FIXTURE', statement: corrected });
  fireEvent.click(within(rows[1]!).getByText(refresh));
  await screen.findByText('۴۰');

  reply({ source: 'FIXTURE', statement: null });
  gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test'));
  const unchanged = { originalPoints: '75', compensationPoints: '0', netPoints: '75' };
  reply({ source: 'FIXTURE', statement: unchanged });
  reply({ source: 'LIVE', statement: corrected });
  reply({
    source: 'FIXTURE',
    statement: { ...unchanged, compensationPoints: '-12', netPoints: '63' },
  });
  fireEvent.click(screen.getByText(checkPage));
  await within(rows[4]!).findByText('۶۳');
  expect(screen.getByText(/از ۵ سفارش بررسی‌شده، ۲ صورت‌حساب/)).toBeInTheDocument();
  expect(rows[0]).toHaveTextContent('پیدا نشد');
  for (const index of [1, 3]) expect(rows[index]).toHaveTextContent('دریافت صورت‌حساب انجام نشد');
  for (const index of [0, 1, 3]) expect(within(rows[index]!).queryByRole('definition')).toBeNull();
  expect(rows[2]).toHaveTextContent('تغییری نکرده‌اند');
  expectChanges(rows[4]!, ['۰', '−۱۲', '−۱۲']);

  reply({
    source: 'FIXTURE',
    statement: { ...corrected, compensationPoints: '-50', netPoints: '0' },
  });
  reply({ source: 'FIXTURE', statement: unchanged });
  const retry = screen.getByRole('button', { name: retryFailed });
  expect(retry).toHaveTextContent('۲ صورت‌حساب');
  fireEvent.click(retry);
  await within(rows[3]!).findByText(/تغییری نکرده‌اند/);
  expect(screen.getByText(/از ۵ سفارش بررسی‌شده، ۴ صورت‌حساب/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: retryFailed })).toBeNull();
  expectChanges(rows[1]!, ['۰', '−۴۰', '−۴۰']);
  expectChanges(rows[4]!, ['۰', '−۱۲', '−۱۲']);
  expect(rows[0]).toHaveTextContent('پیدا نشد');
  expect(gateway.mock.calls.slice(1).map(([call]) => call.body)).toEqual([
    { orderId: otherId },
    ...items.map(({ orderId }) => ({ orderId })),
    { orderId: otherId },
    { orderId: fourth.orderId },
  ]);
});

it.each([
  { kind: 'correction', response: reversed },
  {
    kind: 'denial',
    response: new GatewayRequestError(403, 'test', { code: 'FORBIDDEN', message: orderId }),
  },
])(
  'discards an old page $kind without dispatching its next row or unlocking a newer check',
  async ({ response }) => {
    await showFirst(sameSuffix);
    const late = holdStatement();
    fireEvent.click(screen.getByText(checkPage));
    await waitFor(() => expect(gateway).toHaveBeenCalledTimes(2));
    reply(second);
    fireEvent.click(screen.getByText(more));
    await screen.findByText('222222');
    const current = holdStatement();
    fireEvent.click(screen.getByText(checkPage));
    await waitFor(() => expect(gateway).toHaveBeenCalledTimes(4));
    await act(async () => late(response));
    expect(screen.getByText(checkPage)).toBeDisabled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByLabelText(comparison)).toBeNull();
    expect(screen.queryByText('111111')).toBeNull();
    await act(async () =>
      current({ originalPoints: '75', compensationPoints: '-5', netPoints: '70' }),
    );
    expectChanges(screen.getByRole('listitem'), ['۰', '−۵', '−۵']);
    expect(screen.getByText(back)).toBeEnabled();
    expect(gateway.mock.calls.map(([call]) => call.body)).toEqual([
      historyRequest,
      { orderId },
      { ...historyRequest, cursor: otherId },
      { orderId: secondOrder.orderId },
    ]);
  },
);

it.each([
  member('ORG-B'),
  member('ORG-A', ['DRIVER'], 'USR-B'),
  member('ORG-A', ['AUDITOR', 'DRIVER']),
  { ...member(), csrfToken: 'changed' },
  null,
])(
  'clears partial results and stops before another read when the owner is refused (#%#)',
  async (other) => {
    await showFirst({ ...second, items: [...sameSuffix.items, secondOrder] });
    session.mockResolvedValueOnce(member()).mockResolvedValueOnce(other);
    if (!other) jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
    reply({ source: 'FIXTURE', statement: reversed });
    fireEvent.click(screen.getByText(checkPage));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      other ? /دسترسی|معتبر نیست/ : SESSION_REFUSAL_MESSAGES.NO_SESSION,
    );
    expect(screen.queryByRole('listitem')).toBeNull();
    expect(screen.queryByText(checkPage)).toBeNull();
    expect(screen.queryByText(more)).toBeNull();
    expect(screen.queryByRole('button', { name: retryFailed })).toBeNull();
    expect(gateway.mock.calls.map(([call]) => call.body)).toEqual([historyRequest, { orderId }]);
  },
);

async function renderDuringOutage(): Promise<ReturnType<typeof within>> {
  jest.mocked(callGateway).mockReset().mockRejectedValue(new GatewayRequestError(503, 'test'));
  const searchParams = Promise.resolve({ ctx: pageContext(member()), history: 'purchases' });
  render(await RewardsPage({ searchParams }));
  expect(screen.getByText('دریافت امتیازها ممکن نشد')).toBeInTheDocument();
  expect(document.querySelector('input[name="orderId"]')).toHaveValue('');
  expect(gateway).not.toHaveBeenCalled();
  return within(screen.getByRole('region', { name: 'سابقهٔ آزمایشی خریدهای من' }));
}

it('allows a private filtered first read during a rewards outage and distinguishes no matches', async () => {
  const history = await renderDuringOutage();
  const filter = history.getByRole('checkbox', { name: deductions });
  expect(filter).toHaveAccessibleDescription(/در کل سابقهٔ آزمایشی خود/);
  fireEvent.click(filter);
  expect(gateway).not.toHaveBeenCalled();
  reply({ source: 'FIXTURE', items: [] });
  fireEvent.click(history.getByText(start));
  await history.findByText('خرید آزمایشی با کسر امتیاز پیدا نشد.');
  expect(filter).toBeChecked();
  expect(history.queryByText('سفارش آزمایشی ثبت نشده است.')).toBeNull();
  expect(history.queryByText(more)).toBeNull();
  expect(gateway.mock.calls.map(([call]) => call.body)).toEqual([compensatedRequest]);
});

async function showHistoryDuringOutage(): Promise<ReturnType<typeof within>> {
  const history = await renderDuringOutage();
  reply({ source: 'FIXTURE', items: [secondOrder] });
  fireEvent.click(history.getByText(start));
  await history.findByText('222222');
  expect(history.getByText(/به موجودی پاداش شما اضافه نمی‌شوند/)).toBeInTheDocument();
  expect(document.body.innerHTML).not.toContain(secondOrder.orderId);
  return history;
}

it('reads personal history without an order ID during a 503 and rechecks compensation without writes', async () => {
  const history = await showHistoryDuringOutage();
  reply({
    source: 'FIXTURE',
    statement: { originalPoints: '75', compensationPoints: '-12', netPoints: '63' },
  });
  fireEvent.click(history.getByText(refresh));
  await history.findByText('۶۳');
  const totals = within(history.getByLabelText('امتیازهای فعلی سفارش'));
  expect(totals.getAllByRole('definition').map((value) => value.textContent)).toEqual([
    '۷۵',
    '−۱۲',
    '۶۳',
  ]);
  expectChanges(history.getByRole('listitem'), ['۰', '−۱۲', '−۱۲']);
  expect(document.body.innerHTML).not.toContain(secondOrder.orderId);
  expect(gateway.mock.calls.map(([{ path, body }]) => ({ path, body }))).toEqual([
    { path: '/v1/rewards/me/purchase/history', body: historyRequest },
    { path: '/v1/rewards/me/purchase/statement', body: { orderId: secondOrder.orderId } },
  ]);
  for (const [call] of gateway.mock.calls) {
    expect(call.method).toBe('POST');
    expect(call.idempotencyKey).toBeUndefined();
    expect(credentialHeaders(call.credential)).toEqual({
      authorization: 'Bearer ' + member().accessToken,
      'x-organization-id': 'ORG-A',
    });
  }
});

it.each(['denial', 'tenant change', 'disabled fixtures'])(
  'clears personal history during a 503 on %s',
  async (reason) => {
    const history = await showHistoryDuringOutage();
    if (reason === 'denial') {
      gateway.mockRejectedValueOnce(
        new GatewayRequestError(403, 'test', { code: 'FORBIDDEN', message: secondOrder.orderId }),
      );
    } else if (reason === 'tenant change') {
      session.mockResolvedValue(member('ORG-B'));
    } else {
      delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
    }
    fireEvent.click(history.getByText(refresh));
    expect(await history.findByRole('alert')).toHaveTextContent(/دسترسی/);
    expect(history.queryByRole('listitem')).toBeNull();
    expect(history.queryByRole('button')).toBeNull();
    expect(history.queryByText('222222')).toBeNull();
    expect(history.queryByText('۷۵')).toBeNull();
    expect(document.body.innerHTML).not.toContain(secondOrder.orderId);
    expect(gateway).toHaveBeenCalledTimes(reason === 'denial' ? 2 : 1);
  },
);

it('reads just the selected order across later reversals even with identical masked suffixes', async () => {
  await showFirst(sameSuffix);
  expect(screen.getAllByText('111111')).toHaveLength(2);
  const rows = screen.getAllByRole('listitem');
  expect(screen.queryByLabelText(comparison)).toBeNull();
  for (const [compensationPoints, netPoints, expected, difference] of [
    ['-10', '40', '−۱۰', '−۹'],
    ['-50', '0', '−۵۰', '−۴۰'],
  ] as const) {
    reply({
      source: 'FIXTURE',
      statement: { originalPoints: '50', compensationPoints, netPoints },
    });
    fireEvent.click(
      screen.getByRole('button', { name: /به‌روزرسانی صورت‌حساب برای سفارش ردیف ۲/ }),
    );
    expect(screen.getByText(more)).toBeDisabled();
    expect(screen.getByText(refreshPage)).toBeDisabled();
    expect(screen.queryByText('۵۰')).toBeNull();
    expect(await screen.findByText(expected)).toBeInTheDocument();
    expectChanges(rows[1]!, ['۰', difference, difference]);
    expect(within(rows[0]!).queryByLabelText(comparison)).toBeNull();
    expect(screen.getByText('−۴')).toBeInTheDocument();
  }
  const totals = within(rows[1]!).getByLabelText('امتیازهای فعلی سفارش');
  expect(within(totals).getByText('۰')).toBeInTheDocument();
  expect(screen.queryByText('۴۰')).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(3);
  for (const [call] of gateway.mock.calls.slice(1)) {
    expect(call.path).toBe('/v1/rewards/me/purchase/statement');
    expect(call.method).toBe('POST');
    expect(call.body).toEqual({ orderId: otherId });
    expect(call.idempotencyKey).toBeUndefined();
    expect(credentialHeaders(call.credential)).toEqual({
      authorization: 'Bearer ' + member().accessToken,
      'x-organization-id': 'ORG-A',
    });
  }
  for (const id of [orderId, otherId]) expect(document.body.innerHTML).not.toContain(id);
});

it('keeps exact signed changes through a failed read and resets them on unchanged replay', async () => {
  await showFirst();
  const row = screen.getByRole('listitem');
  const statement = {
    originalPoints: '9007199254740998',
    compensationPoints: '-9007199254740997',
    netPoints: '1',
  };
  reply({ source: 'FIXTURE', statement });
  fireEvent.click(screen.getByText(refresh));
  await screen.findByText('−۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۷');
  expectChanges(row, ['+۱', '−۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳', '−۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۲']);

  gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test'));
  fireEvent.click(screen.getByText(refresh));
  const retry = await screen.findByText('تلاش دوباره');
  expect(screen.queryByRole('definition')).toBeNull();
  reply({ source: 'FIXTURE', statement });
  fireEvent.click(retry);
  await screen.findByText('امتیازهای این سفارش تغییری نکرده‌اند.');
  expectChanges(row, ['۰', '۰', '۰']);
});

it.each([
  [401, 'UNAUTHENTICATED'],
  [403, 'FORBIDDEN'],
] as const)('clears every row on a denied retry (%i)', async (status, code) => {
  await showFirst(sameSuffix);
  reply({
    source: 'FIXTURE',
    statement: { originalPoints: '50', compensationPoints: '-10', netPoints: '40' },
  });
  fireEvent.click(screen.getAllByText(refresh)[1]!);
  await screen.findByText('۴۰');
  expectChanges(screen.getAllByRole('listitem')[1]!, ['۰', '−۹', '−۹']);
  gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test'));
  fireEvent.click(screen.getAllByText(refresh)[0]!);
  const retry = await screen.findByText('تلاش دوباره');
  expect(screen.queryByText('−۴')).toBeNull();
  expect(screen.getByText('۴۰')).toBeInTheDocument();
  gateway.mockRejectedValueOnce(
    new GatewayRequestError(status, 'test', { code, message: orderId }),
  );
  fireEvent.click(retry);
  expect(await screen.findByRole('alert')).toHaveTextContent(/دسترسی/);
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(screen.queryByLabelText(comparison)).toBeNull();
  expect(screen.queryByText('۴۰')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect(document.body.innerHTML).not.toContain(orderId);
  expect(gateway.mock.calls.slice(2).map(([call]) => [call.path, call.body])).toEqual(
    Array(2).fill(['/v1/rewards/me/purchase/statement', { orderId }]),
  );
});

it.each([refresh, awards])('removes expired history without dispatching %s', async (label) => {
  await showFirst();
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
  fireEvent.click(screen.getByText(label));
  expect(await screen.findByRole('alert')).toHaveTextContent(/معتبر نیست/);
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(screen.getByText('نمایش از ابتدا')).toBeEnabled();
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('never substitutes zero or old totals when the owner no longer returns a statement', async () => {
  await showFirst();
  reply({ source: 'FIXTURE', statement: null });
  fireEvent.click(screen.getByText(refresh));
  await screen.findByText(/پیدا نشد/);
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
});

async function historyLinks(): Promise<{ ref: string; next: string }> {
  reply(first);
  const page = await readPurchaseHistory(request());
  if (page.kind !== 'page' || !page.next || !page.items[0])
    throw new Error('Expected history links');
  return { ref: page.items[0].refreshRef, next: page.next };
}

function refreshForm(ref: string, owner = member()): FormData {
  const form = request(owner);
  form.set('refreshRef', ref);
  return form;
}

it('keeps the order sealed and rejects swapped, repeated, tampered or unbound fields', async () => {
  const { ref, next } = await historyLinks();
  const body = Buffer.from(ref.split('.')[0]!, 'base64url').toString();
  expect(JSON.parse(body)).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
  expect(body).not.toContain(orderId);
  expect(await readPurchaseHistory(request(member(), ref))).toEqual({ kind: 'stale' });
  for (const token of [orderId, next, ref + 'x']) {
    expect(await submitPurchaseStatementRefresh(refreshForm(token))).toEqual({ kind: 'invalid' });
    expect(await submitHistoryPurchaseLookup(refreshForm(token))).toEqual({ kind: 'invalid' });
    const mixed = refreshForm(ref);
    mixed.append('refreshRef', token);
    expect(await submitPurchaseStatements(mixed)).toEqual({ kind: 'invalid' });
    expect(await submitPurchaseOutcomes(mixed)).toEqual({ kind: 'invalid' });
  }
  const repeated = refreshForm(ref);
  repeated.append('refreshRef', ref);
  expect(await submitPurchaseStatementRefresh(repeated)).toEqual({ kind: 'invalid' });
  expect(await submitHistoryPurchaseLookup(repeated)).toEqual({ kind: 'invalid' });
  expect(await submitPurchaseStatements(repeated)).toEqual({ kind: 'invalid' });
  expect(await submitPurchaseOutcomes(repeated)).toEqual({ kind: 'invalid' });
  for (const field of [
    CSRF_FIELD,
    SUBMISSION_FIELD,
    'orderId',
    'orderIds',
    'organizationId',
    'userId',
    'continuation',
    'compensatedOnly',
  ]) {
    const form = refreshForm(ref);
    form.set(field, orderId);
    expect(await submitPurchaseStatementRefresh(form)).toEqual({ kind: 'forbidden' });
    expect(await submitHistoryPurchaseLookup(form)).toEqual({ kind: 'forbidden' });
    expect(await submitPurchaseStatements(form)).toEqual({ kind: 'forbidden' });
    expect(await submitPurchaseOutcomes(form)).toEqual({ kind: 'forbidden' });
  }
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each([
  member('ORG-B'),
  member('ORG-A', ['DRIVER'], 'USR-B'),
  { ...member(), csrfToken: 'new-session' },
])('rejects a row in another tenant, actor or session with a fresh form (#%#)', async (other) => {
  const { ref } = await historyLinks();
  session.mockResolvedValue(other);
  expect(await submitPurchaseStatementRefresh(refreshForm(ref, other))).toEqual({
    kind: 'invalid',
  });
  expect(await submitHistoryPurchaseLookup(refreshForm(ref, other))).toEqual({ kind: 'invalid' });
  expect(await submitPurchaseStatements(refreshForm(ref, other))).toEqual({ kind: 'invalid' });
  expect(await submitPurchaseOutcomes(refreshForm(ref, other))).toEqual({ kind: 'invalid' });
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each([
  ['NO_SESSION', refresh],
  ['SESSION_UNAVAILABLE', refresh],
  ['NO_SESSION', awards],
  ['SESSION_UNAVAILABLE', awards],
] as const)('clears history on %s during %s', async (reason, label) => {
  await showSecond();
  session.mockResolvedValueOnce(null);
  jest.mocked(missingSessionReason).mockResolvedValueOnce(reason);
  fireEvent.click(screen.getByText(label));
  expect(await screen.findByRole('alert')).toHaveTextContent(SESSION_REFUSAL_MESSAGES[reason]);
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(screen.queryByText(back)).toBeNull();
  expect(screen.queryByText(more)).toBeNull();
  expect(screen.queryByText('تلاش دوباره')).toBeNull();
  expect(mockPush).not.toHaveBeenCalled();
  expect(gateway).toHaveBeenCalledTimes(2);
});

it('rechecks the fixture and current role for row and batch reads', async () => {
  const { ref } = await historyLinks();
  const form = refreshForm(ref);
  delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
  expect(await submitPurchaseStatementRefresh(form)).toEqual({ kind: 'forbidden' });
  expect(await submitHistoryPurchaseLookup(form)).toEqual({ kind: 'forbidden' });
  expect(await submitPurchaseStatements(form)).toEqual({ kind: 'forbidden' });
  expect(await submitPurchaseOutcomes(form)).toEqual({ kind: 'forbidden' });
  process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'true';
  session.mockResolvedValue(member('ORG-A', ['DRIVER', 'AUDITOR']));
  expect(await submitPurchaseStatementRefresh(form)).toEqual({ kind: 'forbidden' });
  expect(await submitHistoryPurchaseLookup(form)).toEqual({ kind: 'forbidden' });
  expect(await submitPurchaseStatements(form)).toEqual({ kind: 'forbidden' });
  expect(await submitPurchaseOutcomes(form)).toEqual({ kind: 'forbidden' });
  expect(gateway).toHaveBeenCalledTimes(1);
});

const statementsPath = '/v1/rewards/me/purchase/statements';
const selectRows = /انتخاب ردیف/;
const checkSelection = /بررسی هم‌زمان .* سفارش انتخاب‌شده/;
const posted = { originalPoints: '75', compensationPoints: '0', netPoints: '75' };
const batch = {
  source: 'FIXTURE',
  items: [
    { orderId, statement: reversed },
    { orderId: otherId, statement: corrected },
  ],
};

it('checks only selected rows together, including matching suffixes, a full deduction and a masked order', async () => {
  const untouched = purchase('3');
  await showFirst({ ...second, items: [item, untouched, sameSuffix.items[1]!, secondOrder] });
  const rows = screen.getAllByRole('listitem');
  const choices = screen.getAllByRole('checkbox', { name: selectRows });
  for (const index of [3, 2, 0]) fireEvent.click(choices[index]!);
  expect(screen.getByText(/اعتبار خرید ایجاد نمی‌کنند/)).toBeInTheDocument();
  reply({
    source: 'FIXTURE',
    items: [
      { orderId, statement: reversed },
      { orderId: otherId, statement: null },
      { orderId: secondOrder.orderId, statement: posted },
    ],
  });
  fireEvent.click(screen.getByRole('button', { name: 'بررسی هم‌زمان ۳ سفارش انتخاب‌شده' }));
  await within(rows[2]!).findByText(/پیدا نشد/);
  expect(within(rows[2]!).queryByText('امتیاز خالص')).toBeNull();
  expectChanges(rows[0]!, ['۰', '−۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳', '−۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳']);
  expectChanges(rows[3]!, ['۰', '۰', '۰']);
  expect(rows[3]).toHaveTextContent('امتیاز خالص۷۵');
  expect(rows[1]).toHaveTextContent('امتیاز خالص۷۵');
  expect(within(rows[1]!).queryByLabelText(comparison)).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(2);
  const call = gateway.mock.calls[1]![0];
  expect(call.path).toBe(statementsPath);
  expect(call.method).toBe('POST');
  expect(call.body).toEqual({ orderIds: [orderId, otherId, secondOrder.orderId] });
  expect(call.idempotencyKey).toBeUndefined();
  expect(credentialHeaders(call.credential)).toEqual({
    authorization: 'Bearer ' + member().accessToken,
    'x-organization-id': 'ORG-A',
  });
  for (const id of [orderId, otherId, secondOrder.orderId, untouched.orderId])
    expect(document.body.innerHTML).not.toContain(id);
  expect(within(rows[2]!).getByText(awards)).toBeEnabled();
  reply({ source: 'FIXTURE', statement: corrected });
  fireEvent.click(within(rows[2]!).getByText(refresh));
  await within(rows[2]!).findByText('۴۰');
  expectChanges(rows[2]!, ['۰', '−۹', '−۹']);
  expect(gateway.mock.calls[2]![0].body).toEqual({ orderId: otherId });
});

it('keeps the selection for one batch retry and compares against the last successful totals', async () => {
  await showFirst(sameSuffix);
  const choices = screen.getAllByRole('checkbox', { name: selectRows });
  for (const choice of choices) fireEvent.click(choice);
  gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test'));
  fireEvent.click(screen.getByRole('button', { name: checkSelection }));
  const retry = await screen.findByRole('button', { name: 'تلاش دوباره برای ۲ سفارش انتخاب‌شده' });
  for (const choice of choices) expect(choice).toBeChecked();
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(screen.getAllByText('دریافت صورت‌حساب انجام نشد.')).toHaveLength(2);
  reply(batch);
  fireEvent.click(retry);
  await screen.findByText('۴۰');
  expectChanges(screen.getAllByRole('listitem')[1]!, ['۰', '−۹', '−۹']);
  expect(gateway.mock.calls.slice(1).map(([call]) => [call.path, call.body])).toEqual(
    Array(2).fill([statementsPath, { orderIds: [orderId, otherId] }]),
  );
  fireEvent.click(screen.getByRole('button', { name: 'لغو انتخاب‌ها' }));
  for (const choice of choices) expect(choice).not.toBeChecked();
  expect(screen.getByText(checkPage)).toBeEnabled();
});

it('discards late selection results on navigation and never carries the selection forward', async () => {
  await showFirst(sameSuffix);
  const finish = holdHistory();
  const choice = screen.getAllByRole('checkbox', { name: selectRows })[0]!;
  fireEvent.click(choice);
  const check = screen.getByRole('button', { name: checkSelection });
  fireEvent.click(check);
  expect(choice).toBeDisabled();
  expect(check).toBeDisabled();
  fireEvent.click(check);
  await waitFor(() => expect(gateway).toHaveBeenCalledTimes(2));
  expect(gateway.mock.calls[1]![0].body).toEqual({ orderIds: [orderId] });
  reply(second);
  fireEvent.click(screen.getByText(more));
  await screen.findByText('222222');
  await act(async () => finish({ ...batch, items: batch.items.slice(0, 1) }));
  expect(screen.getByRole('checkbox', { name: selectRows })).not.toBeChecked();
  expect(screen.getByRole('listitem')).toHaveTextContent('امتیاز خالص۷۵');
  expect(screen.queryByLabelText(comparison)).toBeNull();
  expect(screen.queryByText('111111')).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(3);
});

it.each(['expired', 'signed out', 'denied'])(
  'clears all rows when the selection is %s',
  async (reason) => {
    await showFirst(sameSuffix);
    fireEvent.click(screen.getAllByRole('checkbox', { name: selectRows })[0]!);
    if (reason === 'expired')
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
    if (reason === 'signed out') {
      session.mockResolvedValueOnce(null);
      jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
    }
    if (reason === 'denied')
      gateway.mockRejectedValueOnce(
        new GatewayRequestError(403, 'test', { code: 'FORBIDDEN', message: orderId }),
      );
    fireEvent.click(screen.getByRole('button', { name: checkSelection }));
    await screen.findByRole('alert');
    expect(screen.queryByRole('listitem')).toBeNull();
    expect(screen.queryByText(more)).toBeNull();
    expect(document.body.innerHTML).not.toContain(orderId);
    expect(gateway).toHaveBeenCalledTimes(reason === 'denied' ? 2 : 1);
  },
);

async function selectionForm(data = sameSuffix): Promise<FormData> {
  reply(data);
  const page = await readPurchaseHistory(request());
  if (page.kind !== 'page') throw new Error('Expected signed rows');
  const form = request();
  for (const row of page.items) form.append('refreshRef', row.refreshRef);
  return form;
}

it('allows a full signed page, strips IDs and rejects empty, oversized and mixed selections locally', async () => {
  const items = [...sameSuffix.items, secondOrder, purchase('3'), purchase('4')];
  const form = await selectionForm({ ...first, items, nextCursor: items.at(-1)!.orderId });
  reply({ source: 'FIXTURE', items: items.map(({ orderId }) => ({ orderId, statement: posted })) });
  expect(await submitPurchaseStatements(form)).toEqual({
    kind: 'batch',
    statements: items.map(() => ({ kind: 'found', totals: posted })),
  });
  expect(await submitPurchaseStatements(request())).toEqual({ kind: 'invalid' });
  expect(await submitPurchaseOutcomes(request())).toEqual({ kind: 'invalid' });
  const extra = purchase('5');
  const fresh = await selectionForm({ ...second, items: [extra], nextCursor: extra.orderId });
  const another = fresh.get('refreshRef')!;
  form.append('refreshRef', another);
  expect(await submitPurchaseStatements(form)).toEqual({ kind: 'invalid' });
  expect(await submitPurchaseOutcomes(form)).toEqual({ kind: 'invalid' });
  fresh.append('refreshRef', form.get('refreshRef')!);
  expect(await submitPurchaseStatements(fresh)).toEqual({ kind: 'invalid' });
  expect(await submitPurchaseOutcomes(fresh)).toEqual({ kind: 'invalid' });
  expect(gateway).toHaveBeenCalledTimes(3);
});

it.each([
  { ...batch, source: 'LIVE' },
  { ...batch, credit: '75' },
  { ...batch, items: batch.items.slice(1) },
  { ...batch, items: [...batch.items].reverse() },
  { ...batch, items: [batch.items[0], batch.items[0]] },
  { ...batch, items: [batch.items[0], { orderId: secondOrder.orderId, statement: null }] },
  {
    ...batch,
    items: [batch.items[0], { orderId: otherId, statement: { ...posted, netPoints: '0' } }],
  },
  {
    ...batch,
    items: [batch.items[0], { orderId: otherId, statement: { ...posted, userId: 'USR-B' } }],
  },
])('rejects the entire mismatched batch without returning private fields (#%#)', async (data) => {
  const form = await selectionForm();
  reply(data);
  expect(await submitPurchaseStatements(form)).toEqual({ kind: 'unavailable' });
  expect(gateway).toHaveBeenCalledTimes(2);
});

const outcomesPath = '/v1/rewards/me/purchase/outcomes/batch';
const checkOutcomes = /بررسی نتیجهٔ امتیاز .* سفارش انتخاب‌شده/;
const postedOutcome = { ...posted, eligible: true, status: 'POSTED', grantCount: 1 };
const refundOutcome = {
  ...reversed,
  eligible: true,
  status: 'COMPENSATED',
  grantCount: 2,
  receiptRef: 'a'.repeat(64),
};
const refundRow = { orderId, outcome: refundOutcome };
const correctedRow = {
  orderId: otherId,
  outcome: { ...corrected, eligible: true, status: 'COMPENSATED', grantCount: 1 },
};
const noRule = { eligible: false, status: 'NO_ELIGIBLE_RULE', addedPoints: '0' };
const reversedBeforeAward = { eligible: true, status: 'REVERSED_BEFORE_AWARD', addedPoints: '0' };

it('refreshes only selected outcomes in page order, preserving a masked row between two confirmed orders', async () => {
  const untouched = purchase('3');
  await showFirst({ ...second, items: [item, untouched, sameSuffix.items[1]!, secondOrder] });
  const rows = screen.getAllByRole('listitem');
  const choices = screen.getAllByRole('checkbox', { name: selectRows });
  expect(screen.queryByRole('button', { name: checkOutcomes })).toBeNull();
  for (const index of [3, 2, 0]) fireEvent.click(choices[index]!);
  const results = {
    source: 'FIXTURE',
    items: [
      refundRow,
      { orderId: otherId, outcome: null },
      { orderId: secondOrder.orderId, outcome: postedOutcome },
    ],
  };
  reply(results);
  const check = screen.getByRole('button', { name: 'بررسی نتیجهٔ امتیاز ۳ سفارش انتخاب‌شده' });
  fireEvent.click(check);
  await within(rows[0]!).findByText('کسر امتیاز این خرید تأیید شد.');
  expect(rows[0]).toHaveTextContent('تعداد پاداش‌های ثبت‌شده: ۲');
  expectChanges(rows[0]!, ['۰', '−۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳', '−۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳']);
  expect(screen.getAllByText(/بابت اصلاح این سفارش،/)).toHaveLength(1);
  expect(rows[1]).toHaveTextContent('امتیاز خالص۷۵');
  expect(within(rows[1]!).queryByLabelText(comparison)).toBeNull();
  expect(rows[2]).toHaveTextContent('نتیجهٔ آزمایشی این سفارش قابل تأیید نیست.');
  expect(within(rows[2]!).queryByText('امتیاز خالص')).toBeNull();
  expect(within(rows[2]!).queryByLabelText(comparison)).toBeNull();
  expect(rows[3]).toHaveTextContent('ثبت امتیاز این خرید تأیید شد.');
  expect(rows[3]).toHaveTextContent('تعداد پاداش‌های ثبت‌شده: ۱');
  expectChanges(rows[3]!, ['۰', '۰', '۰']);
  expect(screen.getByText(/قابل خرج کردن نیستند/)).toBeInTheDocument();
  expect(gateway).toHaveBeenCalledTimes(2);
  const call = gateway.mock.calls[1]![0];
  expect(call.path).toBe(outcomesPath);
  expect(call.method).toBe('POST');
  expect(call.body).toEqual({ orderIds: [orderId, otherId, secondOrder.orderId] });
  expect(call.idempotencyKey).toBeUndefined();
  expect(credentialHeaders(call.credential)).toEqual({
    authorization: 'Bearer ' + member().accessToken,
    'x-organization-id': 'ORG-A',
  });
  for (const value of [
    orderId,
    otherId,
    secondOrder.orderId,
    untouched.orderId,
    refundOutcome.receiptRef,
  ])
    expect(document.body.innerHTML).not.toContain(value);

  reply(results);
  fireEvent.click(check);
  await within(rows[0]!).findByText('امتیازهای این سفارش تغییری نکرده‌اند.');
  expectChanges(rows[0]!, ['۰', '۰', '۰']);
  expect(screen.queryByText(/بابت اصلاح این سفارش،/)).toBeNull();
  expect(within(rows[0]!).getByLabelText('امتیازهای فعلی سفارش')).toHaveTextContent('امتیاز خالص۰');
  expect(gateway).toHaveBeenCalledTimes(3);
});

it('preserves the last confirmed totals through unavailability and applies a late refund once across retries', async () => {
  await showFirst(second);
  const choice = screen.getByRole('checkbox', { name: selectRows });
  fireEvent.click(choice);
  const check = screen.getByRole('button', { name: checkOutcomes });
  const outcomeOf = (outcome: unknown): void =>
    reply({ source: 'FIXTURE', items: [{ orderId: secondOrder.orderId, outcome }] });
  outcomeOf(postedOutcome);
  fireEvent.click(check);
  await screen.findByText('ثبت امتیاز این خرید تأیید شد.');
  gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test'));
  fireEvent.click(check);
  await screen.findByText(/دریافت نتیجهٔ امتیاز انجام نشد/);
  expect(choice).toBeChecked();
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(screen.queryByText('ثبت امتیاز این خرید تأیید شد.')).toBeNull();
  outcomeOf(null);
  fireEvent.click(check);
  await screen.findByText(/قابل تأیید نیست/);
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  const refunded = {
    ...postedOutcome,
    status: 'COMPENSATED',
    compensationPoints: '-75',
    netPoints: '0',
  };
  outcomeOf(refunded);
  fireEvent.click(check);
  await screen.findByText('بابت اصلاح این سفارش، ۷۵ امتیاز آزمایشی کسر شده است.');
  expectChanges(screen.getByRole('listitem'), ['۰', '−۷۵', '−۷۵']);
  outcomeOf(refunded);
  fireEvent.click(check);
  await screen.findByText('امتیازهای این سفارش تغییری نکرده‌اند.');
  expect(screen.queryByText(/بابت اصلاح این سفارش،/)).toBeNull();
  expectChanges(screen.getByRole('listitem'), ['۰', '۰', '۰']);
  expect(gateway.mock.calls.slice(1).map(([call]) => call.path)).toEqual(
    Array(5).fill(outcomesPath),
  );
});

it('distinguishes no eligible rule from reversal before award without inventing point totals', async () => {
  await showFirst(sameSuffix);
  for (const choice of screen.getAllByRole('checkbox', { name: selectRows }))
    fireEvent.click(choice);
  reply({
    source: 'FIXTURE',
    items: [
      { orderId, outcome: noRule },
      { orderId: otherId, outcome: reversedBeforeAward },
    ],
  });
  fireEvent.click(screen.getByRole('button', { name: checkOutcomes }));
  const rows = screen.getAllByRole('listitem');
  await within(rows[0]!).findByText(/هیچ قاعدهٔ امتیازدهی/);
  expect(rows[1]).toHaveTextContent(/پیش از ثبت پاداش برگشت خورد/);
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(screen.queryByLabelText(comparison)).toBeNull();
  expect(screen.queryByText(/بابت اصلاح این سفارش،/)).toBeNull();
});

it('projects all five ordered outcomes without identifiers, receipt evidence or grant authority', async () => {
  const third = purchase('3');
  const fourth = purchase('4');
  const items = [...sameSuffix.items, secondOrder, third, fourth];
  const form = await selectionForm({ ...first, items, nextCursor: fourth.orderId });
  reply({
    source: 'FIXTURE',
    items: [
      refundRow,
      correctedRow,
      { orderId: secondOrder.orderId, outcome: postedOutcome },
      { orderId: third.orderId, outcome: null },
      { orderId: fourth.orderId, outcome: reversedBeforeAward },
    ],
  });
  expect(await submitPurchaseOutcomes(form)).toStrictEqual({
    kind: 'batch',
    outcomes: [
      { kind: 'found', status: 'COMPENSATED', grantCount: 2, totals: reversed },
      { kind: 'found', status: 'COMPENSATED', grantCount: 1, totals: corrected },
      { kind: 'found', status: 'POSTED', grantCount: 1, totals: posted },
      { kind: 'missing' },
      { kind: 'unposted', status: 'REVERSED_BEFORE_AWARD' },
    ],
  });
  expect(gateway).toHaveBeenCalledTimes(2);
  expect(gateway.mock.calls[1]![0].body).toEqual({ orderIds: items.map((row) => row.orderId) });
});

const outcomeBatch = { source: 'FIXTURE', items: [refundRow, correctedRow] };
it.each([
  { ...outcomeBatch, source: 'LIVE' },
  { ...outcomeBatch, credit: '75' },
  { ...outcomeBatch, items: [refundRow] },
  { ...outcomeBatch, items: [refundRow, correctedRow, refundRow] },
  { ...outcomeBatch, items: [correctedRow, refundRow] },
  { ...outcomeBatch, items: [refundRow, refundRow] },
  { ...outcomeBatch, items: [refundRow, { orderId: secondOrder.orderId, outcome: null }] },
  { ...outcomeBatch, items: [refundRow, { ...correctedRow, organizationId: 'ORG-B' }] },
  ...[
    { ...postedOutcome, status: 'COMPENSATED' },
    { ...postedOutcome, grantCount: 0 },
    { ...postedOutcome, receiptRef: refundOutcome.receiptRef },
    { ...refundOutcome, receiptRef: 'invalid' },
    { ...refundOutcome, status: 'POSTED' },
    { ...refundOutcome, netPoints: '1' },
    { ...refundOutcome, userId: 'USR-B' },
    { ...noRule, eligible: true },
    { ...reversedBeforeAward, addedPoints: '75' },
  ].map((outcome) => ({ ...outcomeBatch, items: [refundRow, { orderId: otherId, outcome }] })),
])(
  'rejects a mismatched outcome batch in full without leaking valid siblings (#%#)',
  async (data) => {
    const form = await selectionForm();
    reply(data);
    expect(await submitPurchaseOutcomes(form)).toStrictEqual({ kind: 'unavailable' });
    expect(gateway).toHaveBeenCalledTimes(2);
  },
);

function expectNoPriorAwards(): void {
  expect(screen.queryByText('111111')).toBeNull();
  expect(screen.queryByText(/کسر امتیاز این خرید تأیید شد/)).toBeNull();
  expect(screen.queryByText(/تعداد پاداش‌های ثبت‌شده/)).toBeNull();
  expect(screen.queryByLabelText(comparison)).toBeNull();
  for (const value of [orderId, otherId, refundOutcome.receiptRef])
    expect(document.body.innerHTML).not.toContain(value);
}

it.each([checkSelection, checkOutcomes])(
  'restarts only the filtered first page after access returns for %s',
  async (check) => {
    const user = member();
    const submission = mintSubmissionId(user);
    const loadAction = jest.fn(purchaseHistoryAction);
    render(
      <PurchaseHistory csrf={user.csrfToken} submission={submission} loadAction={loadAction} />,
    );
    fireEvent.click(screen.getByRole('checkbox', { name: deductions }));
    const older = { ...secondOrder, compensationPoints: '-75', netPoints: '0' };
    reply({ ...second, items: [older] });
    fireEvent.click(screen.getByText(start));
    reply(sameSuffix);
    fireEvent.click(await screen.findByText(more));
    await screen.findByText(back);
    for (const choice of screen.getAllByRole('checkbox', { name: selectRows }))
      fireEvent.click(choice);
    reply(outcomeBatch);
    fireEvent.click(screen.getByRole('button', { name: checkOutcomes }));
    await screen.findAllByText('کسر امتیاز این خرید تأیید شد.');

    session.mockResolvedValueOnce(member('ORG-A', ['DRIVER', 'AUDITOR']));
    fireEvent.click(screen.getByRole('button', { name: check }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/دسترسی/);
    expectNoPriorAwards();
    expect(screen.queryByRole('listitem')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(loadAction).toHaveBeenCalledTimes(2);

    const finish = holdHistory();
    fireEvent.click(screen.getByRole('button', { name: restart }));
    await waitFor(() => expect(gateway).toHaveBeenCalledTimes(4));
    expectNoPriorAwards();
    expect(screen.queryByRole('button')).toBeNull();
    expect(Array.from(loadAction.mock.calls[2]![0].entries())).toEqual([
      [CSRF_FIELD, user.csrfToken],
      [SUBMISSION_FIELD, submission],
      ['compensatedOnly', 'true'],
    ]);
    const fresh = { ...purchase('3'), compensationPoints: '-1', netPoints: '74' };
    await act(async () => finish({ source: 'FIXTURE', items: [fresh] }));
    expect(screen.getByRole('listitem')).toHaveTextContent('333333');
    expect(screen.getByRole('checkbox', { name: deductions })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: selectRows })).not.toBeChecked();
    expect(screen.queryByText(back)).toBeNull();
    expect(screen.queryByText(more)).toBeNull();
    expect(screen.queryByRole('button', { name: checkOutcomes })).toBeNull();
    expectNoPriorAwards();
    const historyPath = '/v1/rewards/me/purchase/history';
    expect(gateway.mock.calls.map(([call]) => [call.path, call.body])).toEqual([
      [historyPath, compensatedRequest],
      [historyPath, { ...compensatedRequest, cursor: secondOrder.orderId }],
      [outcomesPath, { orderIds: [orderId, otherId] }],
      [historyPath, compensatedRequest],
    ]);
    for (const [call] of gateway.mock.calls) {
      expect(call.idempotencyKey).toBeUndefined();
      expect(credentialHeaders(call.credential)).toEqual({
        authorization: 'Bearer ' + user.accessToken,
        'x-organization-id': user.organizationId,
      });
    }
    expect(mockPush).not.toHaveBeenCalled();
  },
);

it.each(['organization changed', 'signed out', 'access denied'])(
  'clears reviewed outcomes and all page evidence on %s',
  async (reason) => {
    await showFirst(sameSuffix);
    for (const choice of screen.getAllByRole('checkbox', { name: selectRows }))
      fireEvent.click(choice);
    const check = screen.getByRole('button', { name: checkOutcomes });
    reply(outcomeBatch);
    fireEvent.click(check);
    await screen.findAllByText('کسر امتیاز این خرید تأیید شد.');
    if (reason === 'organization changed') session.mockResolvedValue(member('ORG-B'));
    if (reason === 'signed out') {
      session.mockResolvedValue(null);
      jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
    }
    if (reason === 'access denied')
      gateway.mockRejectedValue(
        new GatewayRequestError(403, 'test', { code: 'FORBIDDEN', message: otherId }),
      );
    fireEvent.click(check);
    await screen.findByRole('alert');
    expect(screen.queryByRole('listitem')).toBeNull();
    expect(screen.queryByText(more)).toBeNull();
    expect(screen.queryByRole('button', { name: checkOutcomes })).toBeNull();
    expect(document.body.innerHTML).not.toContain(otherId);
    expect(gateway).toHaveBeenCalledTimes(reason === 'access denied' ? 3 : 2);
    expectNoPriorAwards();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: restart }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/دسترسی/);
    expect(screen.queryByRole('listitem')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expectNoPriorAwards();
    expect(session).toHaveBeenCalledTimes(4);
    expect(gateway).toHaveBeenCalledTimes(reason === 'access denied' ? 4 : 2);
    if (reason === 'access denied') expectFirstPageRequest(gateway.mock.calls[3]![0]);
    expect(mockPush).not.toHaveBeenCalled();
  },
);

it('blocks duplicate outcome reads and discards results after navigation', async () => {
  await showFirst(sameSuffix);
  const finish = holdHistory();
  const choices = screen.getAllByRole('checkbox', { name: selectRows });
  for (const choice of choices) fireEvent.click(choice);
  const check = screen.getByRole('button', { name: checkOutcomes });
  fireEvent.click(check);
  expect(check).toBeDisabled();
  expect(screen.getByRole('button', { name: checkSelection })).toBeDisabled();
  for (const choice of choices) expect(choice).toBeDisabled();
  fireEvent.click(check);
  await waitFor(() => expect(gateway).toHaveBeenCalledTimes(2));
  reply(second);
  fireEvent.click(screen.getByText(more));
  await screen.findByText('222222');
  await act(async () => finish(outcomeBatch));
  expect(screen.getByRole('checkbox', { name: selectRows })).not.toBeChecked();
  expect(screen.getByRole('listitem')).toHaveTextContent('امتیاز خالص۷۵');
  expect(screen.queryByText(/کسر امتیاز این خرید تأیید شد/)).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(3);
});
