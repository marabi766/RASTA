/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { expectNotDisclosed } from '@rasta/testing';
import { z } from 'zod';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type * as CredentialFetchModule from '@/server/credential-fetch';
import { credentialFetch } from '@/server/credential-fetch';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { verifyPayload } from '@/server/signed-payload';
import { isBoundSubmissionId } from '@/server/submission';
import { actingAccessToken } from '@/test/session-token';
import { submitOrderPurchaseLookup, type OrderPurchaseState } from './order-purchase-action';
import { OrderPurchaseForm } from './OrderPurchaseForm';
import { OrderPurchaseLookup } from './OrderPurchaseLookup';

jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: jest.fn(),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test:3000',
    WEB_SESSION_SECRET: 'test-only-order-purchase-lookup',
  }),
}));
jest.mock('@/server/credential-fetch', () => ({
  ...jest.requireActual<typeof CredentialFetchModule>('@/server/credential-fetch'),
  credentialFetch: jest.fn(),
}));
jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(url);
  },
  notFound: () => {
    throw new Error('not found');
  },
}));

const gateway = jest.mocked(credentialFetch);
const originalProfile = process.env.RASTA_PROVINCE_PROFILE;
const owner = { organizationId: 'ORG-A', userId: 'USR-A' };
const grantId = 'RWD_' + '2'.repeat(26);
const order = {
  id: 'ORD_' + '1'.repeat(26),
  status: 'COMPLETED',
  buyerOrganizationId: owner.organizationId,
  supplierOrganizationId: 'ORG-S',
};
const otherOrderId = 'ORD_' + '3'.repeat(26);
const completedOrder = {
  ...order,
  createdAt: '2026-01-01T00:00:00Z',
  totalAmountMinor: '25000',
  currency: 'IRR',
  lines: [
    {
      offerId: 'offer',
      productId: 'product',
      productName: 'فیلتر',
      quantity: 1,
      unitPriceMinor: '25000',
      lineTotalMinor: '25000',
      currency: 'IRR',
    },
  ],
};

function member(roles = ['DRIVER'], organizationId = owner.organizationId): WebSession {
  return {
    subject: 'subject',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles, {
      sub: 'subject',
      rasta_uid: owner.userId,
    }),
    accessTokenExpiresAt: 1900000600,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf-token',
    issuedAt: 1900000000,
  };
}

const buyer = member();
const switched = member(['DRIVER'], 'ORG-B');
const ready = { kind: 'READY' } as const;

beforeEach(() => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
    provinceId: 'test',
    modules: ['parts', 'rewards'],
  });
  jest.mocked(currentSession).mockReset().mockResolvedValue(buyer);
  jest.mocked(missingSessionReason).mockReset().mockResolvedValue('NO_SESSION');
  gateway.mockReset();
});

afterEach(() => {
  if (originalProfile === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
  else process.env.RASTA_PROVINCE_PROFILE = originalProfile;
});

function renderedForm(): { html: string; form: FormData } {
  const element = OrderPurchaseLookup({ session: buyer, order });
  expect(element?.type).toBe(OrderPurchaseForm);
  expect(element?.props).toEqual({
    orderProof: expect.any(String),
    csrfToken: buyer.csrfToken,
    submissionId: expect.any(String),
  });
  const html = renderToStaticMarkup(element);
  const form = new FormData();
  for (const [, name, value] of html.matchAll(
    /<input type="hidden" name="([^"]+)" value="([^"]*)"/g,
  )) {
    if (name && value !== undefined) form.append(name, value);
  }
  return { html, form };
}

async function unavailable(form: FormData): Promise<OrderPurchaseState> {
  jest.mocked(currentSession).mockResolvedValueOnce(null);
  jest.mocked(missingSessionReason).mockResolvedValueOnce('SESSION_UNAVAILABLE');
  const state = await submitOrderPurchaseLookup(ready, form);
  expect(state).toEqual({ kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' });
  expect(gateway).not.toHaveBeenCalled();
  return state;
}

async function submit(form: FormData, previous: OrderPurchaseState = ready): Promise<URL> {
  try {
    await submitOrderPurchaseLookup(previous, form);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('/rewards?')) {
      return new URL(error.message, 'http://portal.test');
    }
    throw error;
  }
  throw new Error('Expected rewards redirect');
}

it('renders a fresh protected form without displaying the reference or claiming an award', () => {
  const { html, form } = renderedForm();
  expect(html).toContain('dir="rtl"');
  expect(html).toMatch(/<button type="submit"[^>]*>جست‌وجوی امتیاز خرید<\/button>/);
  expect(html).toContain('تکمیل سفارش، ثبت امتیاز را تضمین نمی‌کند.');
  expect(html).not.toContain('href=');
  expectNotDisclosed(html.replace(/<input\b[^>]*>/g, ''), [buyer.csrfToken]);
  expectNotDisclosed(html, [
    order.id,
    buyer.accessToken,
    buyer.refreshToken,
    owner.userId,
    owner.organizationId,
    order.supplierOrganizationId,
  ]);
  expect([...form.keys()].sort()).toEqual([CSRF_FIELD, SUBMISSION_FIELD, 'orderProof'].sort());
  expect(form.get(CSRF_FIELD)).toBe(buyer.csrfToken);
  expect(isBoundSubmissionId(form.get(SUBMISSION_FIELD), buyer)).toBe(true);
  const next = renderedForm().form;
  expect(next.get(SUBMISSION_FIELD)).not.toBe(form.get(SUBMISSION_FIELD));
  expect(next.get('orderProof')).not.toBe(form.get('orderProof'));
  expect(gateway).not.toHaveBeenCalled();
});

function expectOrderRead(index: number, session: WebSession): void {
  const request = gateway.mock.calls[index];
  expect(String(request?.[0])).toBe('http://gateway.test:3000/v1/orders/' + order.id);
  expect(request?.[1].method).toBe('GET');
  expect(request?.[1].body).toBeUndefined();
  const headers = new Headers(request?.[1].headers);
  expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
  expect(headers.get('x-organization-id')).toBe(owner.organizationId);
  expect(headers.has('idempotency-key')).toBe(false);
}

function expectPersonalRead(index: number, session: WebSession): void {
  const request = gateway.mock.calls[index];
  expect(String(request?.[0])).toBe(
    'http://gateway.test:3000/v1/rewards/me/purchase/lookup?includeReservedPoints=true',
  );
  expect(request?.[1]).toMatchObject({
    method: 'POST',
    body: JSON.stringify({ orderId: order.id }),
  });
  const headers = new Headers(request?.[1].headers);
  expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
  expect(headers.get('x-organization-id')).toBe(owner.organizationId);
  expect(headers.has('idempotency-key')).toBe(false);
}

it.each(['stale', 'UNCONFIRMED'] as const)(
  'keeps a %s lookup blocked and reauthorizes the owner on a fresh submission',
  async (kind) => {
    const old = renderedForm().form;
    const previous: OrderPurchaseState =
      kind === 'stale'
        ? { kind }
        : {
            kind,
            correlationId: 'test-unconfirmed',
            submissionId: String(old.get(SUBMISSION_FIELD)),
          };
    expect(await submitOrderPurchaseLookup(previous, old)).toEqual(previous);
    expect(gateway).not.toHaveBeenCalled();

    const fresh = renderedForm().form;
    expect(fresh.get(SUBMISSION_FIELD)).not.toBe(old.get(SUBMISSION_FIELD));
    expect(fresh.get('orderProof')).not.toBe(old.get('orderProof'));
    gateway.mockResolvedValueOnce(Response.json(completedOrder));
    gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId }));
    const url = await submit(fresh);
    expect(gateway).toHaveBeenCalledTimes(2);
    expectOrderRead(0, buyer);
    expectPersonalRead(1, buyer);
    const detail = url.searchParams.get('detail');
    const schema = z.strictObject({ grantId: z.string() });
    expect(verifyPayload(buyer, 'reward-purchase', detail, schema)).toEqual({ grantId });
    expect(verifyPayload(switched, 'reward-purchase', detail, schema)).toBeNull();
  },
);

async function rewardUnavailable(form: FormData): Promise<OrderPurchaseState> {
  gateway.mockResolvedValueOnce(Response.json(completedOrder));
  gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId }, { status: 503 }));
  const state = await submitOrderPurchaseLookup(ready, form);
  expect(state).toEqual({ kind: 'REWARD_UNAVAILABLE' });
  expect(gateway).toHaveBeenCalledTimes(2);
  expectOrderRead(0, buyer);
  expectPersonalRead(1, buyer);
  return state;
}

const outages = [
  ['session outage', unavailable],
  ['rewards 503', rewardUnavailable],
] as const;

it.each(outages)('reauthorizes both reads after a %s', async (_, fail) => {
  const { form } = renderedForm();
  const previous = await fail(form);
  const offset = gateway.mock.calls.length;
  const refreshed = member(['OPERATOR']);
  jest.mocked(currentSession).mockResolvedValueOnce(refreshed);
  gateway.mockResolvedValueOnce(Response.json(completedOrder));
  gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId }));
  const url = await submit(form, previous);
  expect(gateway).toHaveBeenCalledTimes(offset + 2);
  expectOrderRead(offset, refreshed);
  expectPersonalRead(offset + 1, refreshed);
  expect(url.pathname + url.hash).toBe('/rewards#recent-grants');
  const detail = url.searchParams.get('detail');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    ctx: pageContext(refreshed),
    history: 'purchases',
    detail,
  });
  const schema = z.strictObject({ grantId: z.string() });
  expect(verifyPayload(refreshed, 'reward-purchase', detail, schema)).toEqual({ grantId });
  expect(verifyPayload(switched, 'reward-purchase', detail, schema)).toBeNull();
  expectNotDisclosed(url.href, [
    order.id,
    grantId,
    buyer.csrfToken,
    owner.userId,
    owner.organizationId,
  ]);
});

const ineligibleOrders = [
  ['awaiting receipt', { status: 'AWAITING_RECEIPT_CONFIRMATION' }],
  ['cancelled', { status: 'CANCELLED' }],
  ['foreign buyer', { buyerOrganizationId: 'ORG-B' }],
  ['seller', { buyerOrganizationId: 'ORG-B', supplierOrganizationId: owner.organizationId }],
  ['ambiguous parties', { supplierOrganizationId: owner.organizationId }],
  ['missing seller', { supplierOrganizationId: '' }],
  ['blank seller', { supplierOrganizationId: '  ' }],
  ['padded buyer as seller', { supplierOrganizationId: ` ${owner.organizationId} ` }],
  ['malformed reference', { id: 'ORD_INVALID' }],
] as const;

it.each(ineligibleOrders)('omits the form for an ineligible order (%s)', (_, changes) => {
  expect(OrderPurchaseLookup({ session: buyer, order: { ...order, ...changes } })).toBeNull();
});

it.each([
  ['non-reader', member(['PROCUREMENT_USER'])],
  ['auditor', member(['DRIVER', 'AUDITOR'])],
  ['missing actor', { ...buyer, accessToken: actingAccessToken(owner.organizationId, ['DRIVER']) }],
] as const)('rejects a %s both on render and after a role change', async (_, session) => {
  expect(OrderPurchaseLookup({ session, order })).toBeNull();
  jest.mocked(currentSession).mockResolvedValue(session);
  expect((await submit(renderedForm().form)).searchParams.get('lookup')).toBe('unavailable');
  expect(gateway).not.toHaveBeenCalled();
});

it.each(['parts', 'rewards'])('requires both modules when only %s is enabled', async (enabled) => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: [enabled] });
  await jest.isolateModulesAsync(async () => {
    const { OrderPurchaseLookup: lookup } = await import('./OrderPurchaseLookup');
    expect(lookup({ session: buyer, order })).toBeNull();
  });
});

it('redirects a signed-out retry to login without sending the order reference', async () => {
  const { form } = renderedForm();
  const previous = await unavailable(form);
  jest.mocked(currentSession).mockResolvedValueOnce(null);
  await expect(submitOrderPurchaseLookup(previous, form)).rejects.toThrow(
    new Error('/login?returnTo=/rewards'),
  );
  expect(gateway).not.toHaveBeenCalled();
});

it.each(outages)('discards a %s retry on organization switch', async (_, fail) => {
  const { form } = renderedForm();
  const previous = await fail(form);
  const reads = gateway.mock.calls.length;
  jest.mocked(currentSession).mockResolvedValueOnce(switched);
  const url = await submit(form, previous);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    ctx: pageContext(switched),
    history: 'purchases',
    lookup: 'stale',
  });
  expectNotDisclosed(url.href, [
    order.id,
    grantId,
    owner.organizationId,
    owner.userId,
    String(form.get('orderProof')),
  ]);
  expect(gateway).toHaveBeenCalledTimes(reads);
});

it.each([CSRF_FIELD, SUBMISSION_FIELD, 'orderProof'])(
  'refuses a tampered %s before the gateway',
  async (field) => {
    const { form } = renderedForm();
    form.set(field, 'tampered');
    expect((await submit(form)).searchParams.get('lookup')).toBe('stale');
    expect(gateway).not.toHaveBeenCalled();
  },
);

it.each([CSRF_FIELD, SUBMISSION_FIELD, 'orderProof'])(
  'rejects duplicate %s before the gateway',
  async (field) => {
    const { form } = renderedForm();
    form.append(field, 'other');
    expect((await submit(form)).searchParams.get('lookup')).toBe('stale');
    expect(gateway).not.toHaveBeenCalled();
  },
);

it.each(['orderId', 'recheck', 'purchaseReturn'])(
  'rejects an injected %s on retry',
  async (field) => {
    const { form } = renderedForm();
    const previous = await unavailable(form);
    form.append(field, 'other');
    expect((await submit(form, previous)).searchParams.get('lookup')).toBe('stale');
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('rejects a substituted well-formed order before either gateway read', async () => {
  const { form } = renderedForm();
  form.set('orderId', otherOrderId);
  gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId }));
  const url = await submit(form);
  expect(gateway).not.toHaveBeenCalled();
  expect(url.searchParams.get('lookup')).toBe('stale');
  expectNotDisclosed(url.href, [order.id, otherOrderId, grantId]);
});

it('rejects a proof from a different render even for the same order', async () => {
  const { form } = renderedForm();
  form.set('orderProof', String(renderedForm().form.get('orderProof')));
  expect((await submit(form)).searchParams.get('lookup')).toBe('stale');
  expect(gateway).not.toHaveBeenCalled();
});

it('expires the order proof during a rewards outage even when the session is still valid', async () => {
  const { form } = renderedForm();
  const previous = await rewardUnavailable(form);
  const afterExpiry = Date.now() + 60 * 60 * 1000 + 1;
  const now = jest.spyOn(Date, 'now').mockReturnValue(afterExpiry);
  try {
    expect((await submit(form, previous)).searchParams.get('lookup')).toBe('stale');
    expect(gateway).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
  }
});

it('rejects a changed actor with the same login, role, organization and CSRF token', async () => {
  const { form } = renderedForm();
  jest.mocked(currentSession).mockResolvedValueOnce({
    ...buyer,
    accessToken: actingAccessToken(owner.organizationId, ['DRIVER'], {
      sub: buyer.subject,
      rasta_uid: 'USR-B',
    }),
  });
  expect((await submit(form)).searchParams.get('lookup')).toBe('stale');
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  ...ineligibleOrders,
  ['another order', { id: otherOrderId }],
  ['different supplier', { supplierOrganizationId: 'ORG-C' }],
  ['inconsistent total', { totalAmountMinor: '25001' }],
] as const)('withholds rewards after reloading the order (%s)', async (_, changes) => {
  const { form } = renderedForm();
  const admin = member(['UNION_ADMIN']);
  jest.mocked(currentSession).mockResolvedValueOnce(admin);
  gateway.mockResolvedValueOnce(Response.json({ ...completedOrder, ...changes }));
  const url = await submit(form);
  expect(gateway).toHaveBeenCalledTimes(1);
  expectOrderRead(0, admin);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    ctx: pageContext(admin),
    history: 'purchases',
    lookup: 'unavailable',
  });
  expectNotDisclosed(url.href, [
    order.id,
    otherOrderId,
    order.supplierOrganizationId,
    'ORG-B',
    'ORG-C',
  ]);
});

it.each([401, 403, 404])('does not disclose or retry a denied order read (%s)', async (status) => {
  gateway.mockResolvedValueOnce(Response.json({ grantId }, { status }));
  const url = await submit(renderedForm().form);
  expect(gateway).toHaveBeenCalledTimes(1);
  expectOrderRead(0, buyer);
  expect(url.searchParams.get('lookup')).toBe('unavailable');
  expectNotDisclosed(url.href, [order.id, grantId]);
});

it.each([
  ['access revoked', 403, { grantId }],
  ['changed buyer', 200, { ...completedOrder, buyerOrganizationId: switched.organizationId }],
  ['changed supplier', 200, { ...completedOrder, supplierOrganizationId: 'ORG-C' }],
  ['cancelled order', 200, { ...completedOrder, status: 'CANCELLED' }],
] as const)('stops before the second reward read after a 503 (%s)', async (_, status, reply) => {
  const { form } = renderedForm();
  const previous = await rewardUnavailable(form);
  gateway.mockResolvedValueOnce(Response.json(reply, { status }));
  const url = await submit(form, previous);
  expect(gateway).toHaveBeenCalledTimes(3);
  expectOrderRead(2, buyer);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    ctx: pageContext(buyer),
    history: 'purchases',
    lookup: 'unavailable',
  });
  expectNotDisclosed(url.href, [
    order.id,
    grantId,
    owner.userId,
    owner.organizationId,
    'ORG-B',
    'ORG-C',
  ]);
});

it('keeps only the retry state when rewards rate limits a fresh check', async () => {
  const { form } = renderedForm();
  const previous = await rewardUnavailable(form);
  gateway.mockResolvedValueOnce(Response.json(completedOrder));
  gateway.mockResolvedValueOnce(
    Response.json({ code: 'RATE_LIMIT_EXCEEDED', message: grantId }, { status: 429 }),
  );
  expect(await submitOrderPurchaseLookup(previous, form)).toEqual({ kind: 'REWARD_UNAVAILABLE' });
  expect(gateway).toHaveBeenCalledTimes(4);
  expectOrderRead(2, buyer);
  expectPersonalRead(3, buyer);
});

it('checks the order again after a temporary outage before opening personal evidence', async () => {
  const { form } = renderedForm();
  gateway.mockResolvedValueOnce(Response.json({ grantId }, { status: 503 }));
  const previous = await submitOrderPurchaseLookup(ready, form);
  expect(previous).toEqual({ kind: 'ORDER_UNAVAILABLE' });
  expect(gateway).toHaveBeenCalledTimes(1);
  expectOrderRead(0, buyer);

  gateway.mockResolvedValueOnce(Response.json(completedOrder));
  gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId }));
  const url = await submit(form, previous);
  expect(gateway).toHaveBeenCalledTimes(3);
  expectOrderRead(1, buyer);
  expect(gateway.mock.calls[2]?.[1].body).toBe(JSON.stringify({ orderId: order.id }));
  expect(url.searchParams.has('detail')).toBe(true);
  expectNotDisclosed(url.href, [grantId, order.id, owner.userId]);
});

it('stops before another order read if membership is lost during a transport outage', async () => {
  const { form } = renderedForm();
  gateway.mockRejectedValueOnce(new Error('transport failed'));
  const previous = await submitOrderPurchaseLookup(ready, form);
  expect(previous).toEqual({ kind: 'ORDER_UNAVAILABLE' });
  jest
    .mocked(currentSession)
    .mockResolvedValueOnce({ ...buyer, accessToken: switched.accessToken });
  await expect(submitOrderPurchaseLookup(previous, form)).rejects.toThrow(new Error('not found'));
  expect(gateway).toHaveBeenCalledTimes(1);
  expectOrderRead(0, buyer);
});

it('returns no detail for a completed order with no award', async () => {
  gateway.mockResolvedValueOnce(Response.json(completedOrder));
  gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: null }));
  const url = await submit(renderedForm().form);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    ctx: pageContext(buyer),
    history: 'purchases',
    lookup: 'missing',
  });
});

it.each([
  [401, { code: 'UNAUTHENTICATED', message: grantId }],
  [403, { code: 'FORBIDDEN', message: grantId }],
  [404, { code: 'NOT_FOUND', message: grantId }],
  [200, { ...owner, organizationId: 'ORG-B', grantId }],
  [200, { ...owner, userId: 'USR-B', grantId }],
  [200, { ...owner, grantId: 'malformed' }],
] as const)('drops denied or invalid rewards after a 503 (%i %j)', async (status, body) => {
  const { form } = renderedForm();
  const previous = await rewardUnavailable(form);
  gateway.mockResolvedValueOnce(Response.json(completedOrder));
  gateway.mockResolvedValueOnce(Response.json(body, { status }));
  const url = await submit(form, previous);
  expect(gateway).toHaveBeenCalledTimes(4);
  expectOrderRead(2, buyer);
  expectPersonalRead(3, buyer);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    ctx: pageContext(buyer),
    history: 'purchases',
    lookup: 'unavailable',
  });
  expectNotDisclosed(url.href, [
    order.id,
    grantId,
    owner.organizationId,
    owner.userId,
    'ORG-B',
    'USR-B',
    String(form.get('orderProof')),
  ]);
});
