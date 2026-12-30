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
    orderId: order.id,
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
  expectNotDisclosed(html.replace(/<input\b[^>]*>/g, ''), [order.id, buyer.csrfToken]);
  expectNotDisclosed(html, [
    buyer.accessToken,
    buyer.refreshToken,
    owner.userId,
    owner.organizationId,
    order.supplierOrganizationId,
  ]);
  expect([...form.keys()].sort()).toEqual([CSRF_FIELD, SUBMISSION_FIELD, 'orderId'].sort());
  expect(form.get('orderId')).toBe(order.id);
  expect(form.get(CSRF_FIELD)).toBe(buyer.csrfToken);
  expect(isBoundSubmissionId(form.get(SUBMISSION_FIELD), buyer)).toBe(true);
  expect(renderedForm().form.get(SUBMISSION_FIELD)).not.toBe(form.get(SUBMISSION_FIELD));
  expect(gateway).not.toHaveBeenCalled();
});

it('retries the same form with the refreshed session and opens a signed detail for its owner', async () => {
  const { form } = renderedForm();
  const previous = await unavailable(form);
  const refreshed = member(['OPERATOR']);
  jest.mocked(currentSession).mockResolvedValueOnce(refreshed);
  gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId }));
  const url = await submit(form, previous);
  expect(gateway).toHaveBeenCalledTimes(1);
  const request = gateway.mock.calls[0];
  expect(String(request?.[0])).toBe(
    'http://gateway.test:3000/v1/rewards/me/purchase/lookup?includeReservedPoints=true',
  );
  expect(request?.[1]).toMatchObject({
    method: 'POST',
    body: JSON.stringify({ orderId: order.id }),
  });
  const headers = new Headers(request?.[1].headers);
  expect(headers.get('authorization')).toBe('Bearer ' + refreshed.accessToken);
  expect(headers.get('x-organization-id')).toBe(owner.organizationId);
  expect(headers.has('idempotency-key')).toBe(false);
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

it.each([
  ['awaiting receipt', { status: 'AWAITING_RECEIPT_CONFIRMATION' }],
  ['cancelled', { status: 'CANCELLED' }],
  ['foreign buyer', { buyerOrganizationId: 'ORG-B' }],
  ['seller', { buyerOrganizationId: 'ORG-B', supplierOrganizationId: owner.organizationId }],
  ['ambiguous parties', { supplierOrganizationId: owner.organizationId }],
  ['missing seller', { supplierOrganizationId: '' }],
  ['malformed reference', { id: 'ORD_INVALID' }],
] as const)('omits the form for an ineligible order (%s)', (_, changes) => {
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

it('rejects a retry across organizations even with the same login and CSRF token', async () => {
  const { form } = renderedForm();
  const previous = await unavailable(form);
  jest.mocked(currentSession).mockResolvedValueOnce(switched);
  const url = await submit(form, previous);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    ctx: pageContext(switched),
    history: 'purchases',
    lookup: 'stale',
  });
  expectNotDisclosed(url.href, [order.id, grantId, owner.organizationId, owner.userId]);
  expect(gateway).not.toHaveBeenCalled();
});

it.each([CSRF_FIELD, SUBMISSION_FIELD])(
  'refuses a tampered %s before the gateway',
  async (field) => {
    const { form } = renderedForm();
    form.set(field, 'tampered');
    expect((await submit(form)).searchParams.get('lookup')).toBe('stale');
    expect(gateway).not.toHaveBeenCalled();
  },
);

it.each([CSRF_FIELD, SUBMISSION_FIELD, 'orderId'])(
  'rejects duplicate %s before the gateway',
  async (field) => {
    const { form } = renderedForm();
    form.append(field, 'other');
    expect((await submit(form)).searchParams.get('lookup')).toBe('stale');
    expect(gateway).not.toHaveBeenCalled();
  },
);

it.each(['recheck', 'purchaseReturn'])('rejects an injected %s on retry', async (field) => {
  const { form } = renderedForm();
  const previous = await unavailable(form);
  form.append(field, 'other');
  expect((await submit(form, previous)).searchParams.get('lookup')).toBe('stale');
  expect(gateway).not.toHaveBeenCalled();
});

it('returns no detail for a completed order with no award', async () => {
  gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: null }));
  const url = await submit(renderedForm().form);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    ctx: pageContext(buyer),
    history: 'purchases',
    lookup: 'missing',
  });
});

it.each([
  { ...owner, organizationId: 'ORG-B' },
  { ...owner, userId: 'USR-B' },
])('withholds a result belonging to another owner (%j)', async (foreign) => {
  const { form } = renderedForm();
  const previous = await unavailable(form);
  gateway.mockResolvedValueOnce(Response.json({ ...foreign, grantId }));
  const url = await submit(form, previous);
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    ctx: pageContext(buyer),
    history: 'purchases',
    lookup: 'unavailable',
  });
  expectNotDisclosed(url.href, [order.id, grantId, foreign.organizationId, foreign.userId]);
});
