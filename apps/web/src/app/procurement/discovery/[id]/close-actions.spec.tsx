/** @jest-environment node */
import { expectNotDisclosed } from '@rasta/testing';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import type { AggregationRecord } from '@/server/demands';
import type * as serverEnv from '@/server/env';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { pageContext } from '@/server/page-context';
import { mintRfqClose } from '@/server/rfq-close';
import { mintQuotation, readQuotation, type QuotationReceipt } from '@/server/rfq-quotation';
import { fetchRfq } from '@/server/rfqs';
import type { WebSession } from '@/server/session';
import { startDeployment } from '@/test/procurement/deployment';
import { procurementProfile, rfqProfile } from '@/test/procurement/profiles';
import { taggedReceipt } from '@/test/procurement/quotation-receipt';
import { actingAccessToken } from '@/test/session-token';
import AggregationPage from '../aggregations/[id]/page';
import { loadRfqSuppliers, submitRfqIssue } from '../aggregations/[id]/issue-actions';
import DiscoveryPage from '../page';
import { checkQuotationStatus } from '../quotation-status-actions';
import { submitRfqCancel } from './cancel-actions';
import { checkRfqClose, submitRfqClose } from './close-actions';
import { checkQuotationReceipt, submitQuotation } from './quotation-actions';
import RfqPage from './page';

let mockDemandRoles: string | undefined;
jest.mock('@/server/province', () => ({ ...jest.requireActual('@/server/province') }));
jest.mock('@/server/env', () => {
  const env = jest.requireActual<typeof serverEnv>('@/server/env');
  return {
    ...env,
    webServerEnv: () =>
      env.loadWebServerEnv({ ...process.env, WEB_PROCUREMENT_DEMAND_ROLES: mockDemandRoles }),
  };
});
jest.mock('@/server/credential-fetch', () => {
  const actual = jest.requireActual<typeof transport>('@/server/credential-fetch');
  // Keep the redirect policy under test without replacing the process-wide fetch.
  const credentialFetch: typeof actual.credentialFetch = (input, init) =>
    actual.credentialFetch(input, init, gateway);
  return { ...actual, credentialFetch };
});
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: () => 'NO_SESSION',
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('not found');
  },
  useRouter: () => ({ refresh: jest.fn() }),
  redirect: (url: string) => {
    throw new Error(url);
  },
}));

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

function member(organizationId: string, ...roles: string[]): WebSession {
  return {
    subject: 'user',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}
const buyer = member('ORG-A', 'ORGANIZATION_ADMIN');
const supplier = member('ORG-B', 'SUPPLIER');
const rfq = {
  version: 1,
  id: 'RFQ-1',
  organizationId: 'ORG-A',
  aggregationId: 'AGG-1',
  productId: 'product-marker',
  procurementNature: 'INQUIRY',
  closedAt: null,
  cancelledAt: null,
  criteria: [
    {
      code: 'QUALITY',
      label: 'کیفیت کالا',
      weightBp: 10000,
      scoringMethod: 'MANUAL_SCORE',
      maxScore: 10,
    },
  ],
  status: 'PUBLISHED',
  totalQuantity: 3,
  quotationClosingAt: '2026-12-20T08:00:00.000Z',
  issuedAt: '2026-12-16T08:00:00.000Z',
  quotations: [{ price: 'sealed-marker' }],
};
const session = jest.mocked(currentSession);
const gateway = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
beforeEach(() => {
  delete process.env.WEB_PROCUREMENT_RFQ_CANCELLATION_CODES;
  delete process.env.PROCUREMENT_RFQ_CANCELLATION_CODES;
  delete process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES;
  delete process.env.WEB_PROCUREMENT_SUPPLIER_ROLES;
  mockDemandRoles = undefined;
  startDeployment(rfqProfile);
  session.mockResolvedValue(buyer);
});
afterEach(() => {
  jest.useRealTimers();
  gateway.mockReset();
});
function answer(data: unknown, status = 200): void {
  gateway.mockImplementationOnce(async (_, init) =>
    Response.json(
      status === 200 && data && typeof data === 'object' && 'quotationId' in data
        ? taggedReceipt(data, init)
        : data,
      { status },
    ),
  );
}
type Query = Record<string, string | string[] | undefined>;
const detail = (query: Query = {}): Promise<string> =>
  RfqPage({
    params: Promise.resolve({ id: rfq.id }),
    searchParams: Promise.resolve(query),
  }).then(renderToStaticMarkup);

const closed = { ...rfq, version: 2, status: 'CLOSED', closedAt: rfq.quotationClosingAt };
const privateText = 'sealed-marker';

async function closeForm(target = rfq): Promise<FormData> {
  answer(target);
  const html = await detail();
  expect(html).toContain('بستن استعلام');
  expect(html).not.toContain(privateText);
  return protectedFields(html);
}

function protectedFields(html: string): FormData {
  const form = new FormData();
  for (const field of [CSRF_FIELD, BASELINE_FIELD]) {
    const value = html.match(new RegExp(`name="${field}" value="([^"]+)"`))?.[1];
    if (!value) throw new Error(`Missing ${field}`);
    form.set(field, value);
  }
  gateway.mockClear();
  return form;
}

it('distinguishes a demand reader from a configured issuer and rechecks the grant before posting', async () => {
  const adminForm = await closeForm();
  process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'OPERATOR';
  expect(await checkRfqClose(adminForm)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await submitRfqClose(null, adminForm)).toMatchObject({ kind: 'RELOAD' });
  expect(gateway).not.toHaveBeenCalled();
  answer(rfq);
  const reader = await detail();
  expect(reader).toContain('product-marker');
  expect(reader).not.toContain('بستن استعلام');
  expect(reader).not.toContain(BASELINE_FIELD);

  session.mockResolvedValue(member('ORG-A', 'OPERATOR'));
  const form = await closeForm();
  process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'FLEET_MANAGER';
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  expect(gateway).not.toHaveBeenCalled();
});

it('rejects a custom issuer’s invalid CSRF or changed pin even with the grant in both organizations', async () => {
  process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'OPERATOR';
  const issuer = {
    ...buyer,
    accessToken: actingAccessToken('ORG-A', [], {
      org_ids: ['ORG-A', 'ORG-B'],
      org_roles: ['ORG-A:OPERATOR', 'ORG-B:OPERATOR'],
    }),
  };
  session.mockResolvedValue(issuer);
  const form = await closeForm();
  form.set(CSRF_FIELD, 'invalid');
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  form.set(CSRF_FIELD, issuer.csrfToken);
  session.mockResolvedValue({ ...issuer, organizationId: 'ORG-B' });
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  expect(gateway).not.toHaveBeenCalled();
});

it('will not sign a close on impossible published snapshots', async () => {
  answer(rfq);
  const read = await fetchRfq(buyer, rfq.id, 'BUYER');
  if (read.kind !== 'OK') throw new Error('Expected buyer detail');
  expect(mintRfqClose(buyer, read.data)).not.toBeNull();
  for (const patch of [
    { version: 999 },
    { issuedAt: rfq.quotationClosingAt },
    { issuedAt: 'invalid' },
  ]) {
    expect(mintRfqClose(buyer, { ...read.data, ...patch })).toBeNull();
  }
});

it.each([
  { status: 'CLOSED', version: 2, issuer: buyer, grant: undefined },
  { status: 'EVALUATED', version: 4, issuer: buyer, grant: undefined },
  { status: 'AWARDED', version: 5, issuer: buyer, grant: undefined },
  { status: 'EVALUATING', version: 3, issuer: buyer, grant: undefined },
  { status: 'CLOSED', version: 2, issuer: member('ORG-A', 'OPERATOR'), grant: 'OPERATOR' },
])(
  'posts only the signed target and replays one buyer key for $status (grant $grant)',
  async ({ status, version, issuer, grant }) => {
    if (grant) process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = grant;
    session.mockResolvedValue(issuer);
    const form = await closeForm();
    form.set('id', 'RFQ-2');
    form.set('organizationId', 'ORG-B');
    form.set('quotationClosingAt', rfq.issuedAt);
    form.set('submissionId', 'forged');
    const keys = new Set<string | null>();
    const deadlines = new Set<string | null>();
    for (let attempt = 0; attempt < 2; attempt++) {
      answer({ ...closed, status, version });
      await expect(submitRfqClose(null, form)).rejects.toThrow(
        '/procurement/discovery/RFQ-1?side=BUYER&ctx=' + pageContext(issuer),
      );
    }
    expect(gateway).toHaveBeenCalledTimes(2);
    for (const [url, init] of gateway.mock.calls) {
      expect(String(url)).toBe('http://gateway.test:3000/v1/rfqs/RFQ-1/close');
      expect(init?.method).toBe('POST');
      expect(init?.body).toBeUndefined();
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + issuer.accessToken);
      expect(headers.get('x-organization-id')).toBe(issuer.organizationId);
      expect(Number(headers.get('idempotency-replay-deadline'))).toBeGreaterThan(Date.now());
      deadlines.add(headers.get('idempotency-replay-deadline'));
      const key = headers.get('idempotency-key');
      expect(key).toBeTruthy();
      expect(key).not.toBe('forged');
      keys.add(key);
    }
    expect(keys.size).toBe(1);
    expect(deadlines.size).toBe(1);
    answer(closed);
    const html = await detail();
    expect(html).not.toContain('بستن استعلام');
    expect(html).not.toContain(privateText);
  },
);

it.each([
  [422, 'BUSINESS_RULE_VIOLATION', 'QUOTATION_DEADLINE_NOT_REACHED', 'هنوز به پایان نرسیده'],
  [422, 'BUSINESS_RULE_VIOLATION', 'RFQ_CANCELLED', 'لغو شده'],
  [403, 'INSUFFICIENT_ROLE', null, 'در دسترس نیست'],
  [404, 'NOT_FOUND', null, 'در دسترس نیست'],
] as const)('handles %i %s %s without disclosure', async (status, code, reason, message) => {
  const form = await closeForm();
  const details = reason ? [{ path: 'rfqClose', code: reason, message: privateText }] : undefined;
  answer({ code, message: privateText, details, correlationId: 'corr-1' }, status);
  const state = await submitRfqClose(null, form);
  expect(state).toEqual({ kind: 'RELOAD', message: expect.stringContaining(message) });
  expect(JSON.stringify(state)).not.toContain(privateText);
});

it('returns only the signed buyer destination after a confirmed document close', async () => {
  session.mockResolvedValue(buyer);
  const form = await closeForm();
  form.set('id', 'RFQ-2');
  form.set('detailHref', '/wrong-buyer-context');
  answer(closed);
  const receipt = await submitRfqClose(null, form, 'document');
  expect(receipt).toStrictEqual({
    kind: 'CLOSED',
    detailHref: '/procurement/discovery/RFQ-1?side=BUYER&ctx=' + pageContext(buyer),
  });
  const duplicate = await submitRfqClose(receipt, form, 'document');
  expect(duplicate.kind).toBe('RELOAD');
  expect(duplicate).not.toHaveProperty('detailHref');
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('does not confirm a gateway timeout or disclose its response body', async () => {
  const form = await closeForm();
  answer({ message: privateText }, 504);
  expect(await submitRfqClose(null, form)).toEqual({
    kind: 'UNCONFIRMED',
    correlationId: expect.any(String),
  });
});

it.each(['lost reply', 'in progress'])(
  'holds one close through session loss and queued submits until a fresh read (%s)',
  async (outcome) => {
    const form = await closeForm();
    gateway.mockImplementationOnce(async () => {
      if (outcome === 'lost reply') throw new Error(privateText);
      return Response.json(
        { code: 'CONFLICT', message: privateText, correlationId: 'corr-1' },
        { status: 409, headers: { 'Retry-After': '3' } },
      );
    });
    const first = await submitRfqClose(null, form);
    const headers = new Headers(gateway.mock.calls[0]?.[1]?.headers);
    const correlationId = headers.get('x-correlation-id');
    expect(correlationId).toBeTruthy();
    expect(headers.get('idempotency-key')).toBeTruthy();
    expect(first).toEqual({ kind: 'UNCONFIRMED', correlationId });

    session.mockResolvedValue(null);
    const held = await submitRfqClose(first, form);
    expect(held).toEqual(first);
    session.mockResolvedValue(buyer);
    answer(closed);
    expect(await submitRfqClose(held, form)).toEqual(first);
    form.delete(CSRF_FIELD);
    expect(await submitRfqClose(held, form)).toEqual(first);
    expect(gateway).toHaveBeenCalledTimes(1);

    const refreshed = await detail();
    expect(refreshed).toContain('product-marker');
    expect(refreshed).not.toContain('بستن استعلام');
    expect(refreshed).not.toContain(privateText);
  },
);

const openingQuery = (): Query => ({ side: 'BUYER', opening: '1', ctx: pageContext(buyer) });
const openingControl = 'درخواست بازگشایی و دریافت کد';

async function stillOpenAfterLostClose(): Promise<FormData> {
  const form = await closeForm();
  gateway.mockRejectedValueOnce(new Error(privateText));
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'UNCONFIRMED' });
  answer(rfq);
  expect(await checkRfqClose(form)).toEqual({ kind: 'PUBLISHED' });
  expect(gateway.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET']);
  return form;
}

it('replays the original buyer key and deadline when the buyer confirms the close again', async () => {
  const form = await stillOpenAfterLostClose();
  answer(closed);
  await expect(submitRfqClose(null, form)).rejects.toThrow(
    '/procurement/discovery/RFQ-1?side=BUYER&ctx=' + pageContext(buyer),
  );
  expect(gateway).toHaveBeenCalledTimes(3);
  expect(gateway.mock.calls[2]?.[0]).toEqual(gateway.mock.calls[0]?.[0]);
  expect(gateway.mock.calls[2]?.[1]?.method).toBe('POST');
  const original = new Headers(gateway.mock.calls[0]?.[1]?.headers);
  const retry = new Headers(gateway.mock.calls[2]?.[1]?.headers);
  for (const name of ['idempotency-key', 'idempotency-replay-deadline', 'x-organization-id']) {
    expect(original.get(name)).toBeTruthy();
    expect(retry.get(name)).toBe(original.get(name));
  }
});

it.each([member('ORG-A', 'PROCUREMENT_USER'), member('ORG-B', 'ORGANIZATION_ADMIN')])(
  'revalidates buyer access after the published read and before a retry (case %#)',
  async (viewer) => {
    const form = await stillOpenAfterLostClose();
    session.mockResolvedValue(viewer);
    expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
    expect(await checkRfqClose(form)).toEqual({ kind: 'UNAVAILABLE' });
    expect(gateway).toHaveBeenCalledTimes(2);
  },
);

it('reconciles a lost reply through PUBLISHED then CLOSED with one close and a separate audited read', async () => {
  const form = await closeForm();
  gateway.mockRejectedValueOnce(new Error(privateText));
  const first = await submitRfqClose(null, form);
  expect(first).toMatchObject({ kind: 'UNCONFIRMED' });
  form.set('id', 'RFQ-2');
  form.set('organizationId', 'ORG-B');
  form.set('status', 'CLOSED');
  answer(rfq);
  expect(await checkRfqClose(form)).toEqual({ kind: 'PUBLISHED' });
  expect(await submitRfqClose(first, form)).toEqual(first);
  answer(closed);
  const check = await checkRfqClose(form);
  expect(check).toEqual({
    kind: 'CLOSED',
    openingHref:
      '/procurement/discovery/RFQ-1?side=BUYER&opening=1&ctx=' + pageContext(buyer) + '#rfq-review',
  });
  expect(gateway).toHaveBeenCalledTimes(3);
  if (check.kind !== 'CLOSED') throw new Error('Missing opening link');
  const url = new URL(check.openingHref, 'https://portal.test');
  const query = Object.fromEntries(url.searchParams);
  answer(closed);
  answer({ rfqId: rfq.id, opened: false, count: 1, items: [{ receivedAt: rfq.issuedAt }] });
  const html = await detail(query);
  expect(html).toContain(openingControl);
  expect(html).not.toContain(privateText);
  expect(html).not.toContain('بستن استعلام');
  const path = '/v1/rfqs/RFQ-1';
  expect(
    gateway.mock.calls.map(([input, init]) => [
      init?.method ?? 'GET',
      new URL(String(input)).pathname,
    ]),
  ).toEqual([
    ['POST', path + '/close'],
    ['GET', path],
    ['GET', path],
    ['GET', path],
    ['GET', path + '/quotations'],
  ]);
  for (const [, init] of gateway.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + buyer.accessToken);
    expect(headers.get('x-organization-id')).toBe(buyer.organizationId);
  }

  session.mockResolvedValue(member('ORG-B', 'ORGANIZATION_ADMIN'));
  expect(await checkRfqClose(form)).toEqual({ kind: 'UNAVAILABLE' });
  expect(gateway).toHaveBeenCalledTimes(5);
  answer(closed);
  const switched = await detail(query);
  expect(switched).not.toContain(openingControl);
  expect(switched).not.toContain('product-marker');
  expect(gateway).toHaveBeenCalledTimes(6);
});

it.each([rfq, { ...closed, status: 'EVALUATING', version: 3 }])(
  'never follows a saved opening link into a close or a bid read for $status',
  async (snapshot) => {
    answer(snapshot);
    const html = await detail(openingQuery());
    expect(html).toContain('وضعیت استعلام تغییر کرده است');
    expect(html).not.toContain(openingControl);
    expect(html).not.toContain('بستن استعلام');
    expect(html).not.toContain(privateText);
    expect(gateway).toHaveBeenCalledTimes(1);
  },
);

it('blocks mixed panels and refuses unexpected sealed fields before offering opening controls', async () => {
  await expect(detail({ ...openingQuery(), review: '1' })).rejects.toThrow('not found');
  expect(gateway).not.toHaveBeenCalled();
  answer(closed);
  answer({
    rfqId: rfq.id,
    opened: false,
    count: 1,
    items: [{ receivedAt: rfq.issuedAt, price: privateText }],
  });
  const html = await detail(openingQuery());
  expect(html).not.toContain(openingControl);
  expect(html).not.toContain(privateText);
  expect(gateway).toHaveBeenCalledTimes(2);
});

it('withholds the opening link on denied, unavailable or superseded reads', async () => {
  const form = await closeForm();
  answer({ message: privateText }, 403);
  expect(await checkRfqClose(form)).toEqual({ kind: 'UNAVAILABLE' });
  gateway.mockRejectedValueOnce(new Error(privateText));
  expect(await checkRfqClose(form)).toEqual({ kind: 'UNAVAILABLE' });
  answer({ ...closed, status: 'EVALUATING', version: 3 });
  expect(await checkRfqClose(form)).toEqual({ kind: 'CHANGED' });
  answer({ ...closed, status: 'CANCELLED', version: 3, cancelledAt: closed.closedAt });
  expect(await checkRfqClose(form)).toEqual({ kind: 'CHANGED' });
  expect(gateway).toHaveBeenCalledTimes(4);
});

it.each(['UNKNOWN_OUTCOME', 'IN_PROGRESS', 'UNCONFIRMED'] as const)(
  'locks queued %s closes and returns only a validated tracking ID',
  async (kind) => {
    const form = await closeForm();
    const previous = { kind, correlationId: 'COR-ORIGINAL', values: { price: privateText } };
    expect(await submitRfqClose(previous, form)).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: previous.correlationId,
    });
    expect(await submitRfqClose({ ...previous, correlationId: privateText }, form)).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: '-',
    });
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('does not turn a configured demand grant into issuer authority after a tenant switch', async () => {
  mockDemandRoles = 'FLEET_MANAGER';
  const accessToken = actingAccessToken('ORG-B', [], {
    org_ids: ['ORG-A', 'ORG-B'],
    org_roles: ['ORG-A:FLEET_MANAGER', 'ORG-B:ORGANIZATION_ADMIN'],
  });
  const form = await closeForm();
  const viewer = { ...buyer, accessToken };
  session.mockResolvedValue(viewer);
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  expect(gateway).not.toHaveBeenCalled();
  answer(rfq);
  const html = await detail({ side: 'BUYER', ctx: pageContext(viewer) });
  expect(html).toContain('product-marker');
  expect(html).not.toContain('بستن استعلام');
});

it('withholds an early close and accepts the exact signed deadline across offsets', async () => {
  const quotationClosingAt = '2026-12-20T08:00:00.0009Z';
  const form = await closeForm({ ...rfq, quotationClosingAt });
  answer({ ...closed, quotationClosingAt, closedAt: '2026-12-20T08:00:00.0001Z' });
  const outcome = await submitRfqClose(null, form);
  expect(outcome).toEqual({ kind: 'UNCONFIRMED', correlationId: expect.any(String) });
  expect(await submitRfqClose(outcome, form)).toEqual(outcome);
  const fresh = await closeForm({ ...rfq, quotationClosingAt });
  answer({ ...closed, quotationClosingAt, closedAt: '2026-12-20T11:30:00.00090+03:30' });
  await expect(submitRfqClose(null, fresh)).rejects.toThrow(
    '/procurement/discovery/RFQ-1?side=BUYER&ctx=' + pageContext(buyer),
  );
});

it.each([
  { status: 'PUBLISHED' },
  { version: undefined },
  { version: 1 },
  { version: 999 },
  { status: 'EVALUATING' },
  { status: 'CANCELLED', version: 3, cancelledAt: closed.closedAt },
  { issuedAt: undefined },
  { issuedAt: '2026-12-16T08:00:00.0001Z' },
  { id: 'RFQ-2' },
  { organizationId: 'ORG-B' },
  { closedAt: null },
  { closedAt: new Date(Date.parse(rfq.quotationClosingAt) - 1).toISOString() },
  { issuedAt: '2026-12-20T11:30:00.0001+03:30' },
  { quotationClosingAt: rfq.issuedAt },
  { cancelledAt: rfq.quotationClosingAt },
])('does not confirm inconsistent success %j', async (patch) => {
  const form = await closeForm();
  answer({ ...closed, ...patch });
  expect(await checkRfqClose(form)).toEqual({
    kind: patch.status === 'CANCELLED' ? 'CHANGED' : 'UNAVAILABLE',
  });
  answer({ ...closed, ...patch });
  const result = await submitRfqClose(null, form);
  expect(result).toEqual({ kind: 'UNCONFIRMED', correlationId: expect.any(String) });
  expect(JSON.stringify(result)).not.toContain(privateText);
});

it.each([
  supplier,
  member('ORG-B', 'SUPPLIER', 'ORGANIZATION_ADMIN'),
  member('ORG-A', 'PROCUREMENT_USER'),
])('hides the action on a read without buyer issuer authority (case %#)', async (viewer) => {
  session.mockResolvedValue(viewer);
  answer(rfq);
  const html = await detail({
    side: viewer.organizationId === 'ORG-A' ? 'BUYER' : 'SUPPLIER',
    ctx: pageContext(viewer),
  });
  expect(html).toContain('product-marker');
  expect(html).not.toContain('بستن استعلام');
  expect(html).not.toContain('لغو استعلام');
  if (viewer.organizationId === rfq.organizationId) expect(html).not.toContain(BASELINE_FIELD);
  expect(html).not.toContain(privateText);
});

it.each([
  supplier,
  member('ORG-A', 'SUPPLIER'),
  member('ORG-A', 'PROCUREMENT_USER'),
  member('ORG-A', 'ORGANIZATION_ADMIN', 'AUDITOR'),
  {
    ...buyer,
    accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], {
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    }),
  },
  member('ORG-A', 'PROCUREMENT_USER', 'SYSTEM_ADMIN'),
  member('ORG-B', 'ORGANIZATION_ADMIN'),
  { ...buyer, subject: 'another-person' },
])('rejects a stale buyer form after an authority change (case %#)', async (viewer) => {
  const form = await closeForm();
  session.mockResolvedValue(viewer);
  expect(await checkRfqClose(form)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  expect(gateway).not.toHaveBeenCalled();
});

it('refuses disabled discovery, an expired form and a missing session before dispatch', async () => {
  jest.useFakeTimers({ now: Date.now() });
  const form = await closeForm();
  process.env.RASTA_PROVINCE_PROFILE = procurementProfile;
  expect(await checkRfqClose(form)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  process.env.RASTA_PROVINCE_PROFILE = rfqProfile;
  jest.setSystemTime(Date.now() + 365 * 24 * 60 * 60 * 1000);
  expect(await checkRfqClose(form)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  session.mockResolvedValue(null);
  expect(await checkRfqClose(form)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await submitRfqClose(null, form)).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
  expect(gateway).not.toHaveBeenCalled();
});

it.each([CSRF_FIELD, BASELINE_FIELD])('refuses absent, forged and duplicate %s', async (field) => {
  const form = await closeForm();
  const value = String(form.get(field));
  form.delete(field);
  expect(await checkRfqClose(form)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  form.set(field, value + 'x');
  expect(await checkRfqClose(form)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  form.set(field, value);
  form.append(field, value);
  expect(await checkRfqClose(form)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  expect(gateway).not.toHaveBeenCalled();
});

describe('invited supplier quotation', () => {
  const quote = {
    quotationId: 'QOT-1',
    rfqId: rfq.id,
    status: 'SUBMITTED',
    revision: 1,
    receivedAt: rfq.issuedAt,
    contentCommitment: 'a'.repeat(64),
    receipt: 'b'.repeat(64),
    withdrawnAt: null,
  };
  const rfqPath = 'http://gateway.test:3000/v1/rfqs/RFQ-1';
  const path = rfqPath + '/quotations/mine';
  const unit = '3074457345618258602';
  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse(rfq.issuedAt) });
    session.mockResolvedValue(supplier);
  });

  function emptyReceipt(): void {
    gateway.mockResolvedValueOnce(new Response(null, { status: 204 }));
  }

  const mixed = member('ORG-B', 'SUPPLIER', 'UNION_ADMIN');

  function statusRequest(): { rfqId: string; context: string; csrfToken: string } {
    return { rfqId: rfq.id, context: pageContext(supplier), csrfToken: supplier.csrfToken };
  }

  function statusQuery(): Query {
    return { ctx: pageContext(supplier), side: 'SUPPLIER', quotation: 'status' };
  }

  function linkedQuery(html: string, pathname: string): Record<string, string> {
    const url = [...html.matchAll(/href="([^"]+)"/g)]
      .map(([, href]) => new URL(href!.replaceAll('&amp;', '&'), 'http://web.test'))
      .find((link) => link.pathname === pathname);
    if (!url) throw new Error('Missing discovery link');
    return Object.fromEntries(url.searchParams);
  }

  async function revisitInvitation(receipt: QuotationReceipt): Promise<void> {
    const offset = gateway.mock.calls.length;
    const base = '/procurement/discovery';
    const ctx = pageContext(supplier);
    const fields = { status: 'PUBLISHED', cursor: 'RFQ-2+&review=1#test', ctx };
    const origin = { view: 'supplier', ...fields };
    answer({ items: [rfq], nextCursor: null });
    const list = renderToStaticMarkup(
      await DiscoveryPage({ searchParams: Promise.resolve(origin) }),
    );
    expect(gateway).toHaveBeenCalledTimes(offset + 1);
    expect(list).toContain('بررسی وضعیت پیشنهاد من');
    expectNotDisclosed(list, [
      receipt.receipt,
      receipt.contentCommitment,
      receipt.quotationId,
      unit,
      privateText,
    ]);
    const query = linkedQuery(list, base + '/' + rfq.id);
    expect(query).toEqual({ side: 'SUPPLIER', ...fields });

    answer(rfq);
    answer(receipt);
    const withdrawn = receipt.status === 'WITHDRAWN';
    expect(await checkQuotationStatus(statusRequest())).toEqual(
      withdrawn ? { kind: 'WITHDRAWN' } : { kind: 'SUBMITTED', revision: receipt.revision },
    );
    answer(rfq);
    answer(receipt);
    const page = await detail({ ...query, quotation: 'status' });
    expect(linkedQuery(page, base)).toEqual(origin);
    expect(page).toContain('این بخش فقط برای پیگیری است');
    expect(page).not.toMatch(/name="(?:operation|unitPriceMinor|baseline|answer\.QUALITY)"/);
    expect(page).toContain(receipt.receipt);
    expect(page).toContain(withdrawn ? 'انصراف قطعی ثبت شد' : 'آخرین رسید تأییدشده');
    expectNotDisclosed(page, [unit, privateText, 'sealed-marker']);
    const reads = gateway.mock.calls.slice(offset);
    expect(reads.slice(1).map(([url]) => String(url))).toEqual([rfqPath, path, rfqPath, path]);
    for (const [, init] of reads) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
      const headers = new Headers(init?.headers);
      expect(headers.get('x-organization-id')).toBe('ORG-B');
      expect(headers.has('authorization')).toBe(true);
      expect(headers.has('idempotency-key')).toBe(false);
    }
  }

  it('distinguishes confirmed absence from denied, unavailable or unauthenticated receipts', async () => {
    answer(rfq);
    emptyReceipt();
    expect(await checkQuotationStatus(statusRequest())).toEqual({ kind: 'ABSENT' });
    for (const status of [403, 404, 503]) {
      answer(rfq);
      answer({ detail: privateText }, status);
      expect(await checkQuotationStatus(statusRequest())).toEqual({ kind: 'UNAVAILABLE' });
    }
    answer(rfq);
    gateway.mockResolvedValueOnce(Response.json({ ...quote, receiptTag: '0'.repeat(64) }));
    expect(await checkQuotationStatus(statusRequest())).toEqual({ kind: 'UNAVAILABLE' });
  });

  it('rejects invalid scope, role, input and revoked invitations before reading a receipt', async () => {
    const request = statusRequest();
    for (const actor of [null, buyer, mixed, member('ORG-C', 'SUPPLIER')]) {
      session.mockResolvedValueOnce(actor);
      expect(await checkQuotationStatus(request)).toEqual({ kind: 'UNAVAILABLE' });
    }
    for (const change of [
      { csrfToken: 'bad' },
      { context: '' },
      { rfqId: '../mine' },
      { organizationId: 'ORG-C' },
    ]) {
      expect(await checkQuotationStatus({ ...request, ...change })).toEqual({
        kind: 'UNAVAILABLE',
      });
    }
    expect(gateway).not.toHaveBeenCalled();
    answer({ detail: privateText }, 403);
    answer({ ...rfq, organizationId: supplier.organizationId });
    for (let i = 0; i < 2; i++)
      expect(await checkQuotationStatus(request)).toEqual({ kind: 'UNAVAILABLE' });
    expect(gateway).toHaveBeenCalledTimes(2);
    for (const [url] of gateway.mock.calls) expect(String(url)).not.toContain('/mine');
  });

  it('rejects stale or mixed status links and rechecks the invitation before reading a receipt', async () => {
    const target = statusQuery();
    for (const change of [
      { ctx: undefined },
      { ctx: pageContext(buyer) },
      { side: 'BUYER' },
      { review: '1' },
      { quotation: ['status', 'status'] },
      { quotation: 'SUBMITTED' },
      { revision: '2' },
    ]) {
      await expect(detail({ ...target, ...change })).rejects.toThrow('not found');
    }
    for (const actor of [member('ORG-C', 'SUPPLIER'), mixed]) {
      session.mockResolvedValueOnce(actor);
      await expect(detail(target)).rejects.toThrow('not found');
    }
    expect(gateway).not.toHaveBeenCalled();
    answer({ detail: privateText }, 403);
    const denied = await detail(target);
    expect(denied).not.toMatch(/rfq-quotation|answer\.QUALITY|sealed-marker/);
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([rfqPath]);
  });

  it('suppresses receipts on a saved invitation after switching between two suppliers', async () => {
    const request = statusRequest();
    session.mockResolvedValue(member('ORG-C', 'SUPPLIER'));
    answer(rfq);
    const html = await detail({ ctx: request.context, side: 'SUPPLIER', cursor: 'RFQ-2' });
    expect(html).not.toMatch(/rfq-quotation|cursor=|answer\.QUALITY/);
    expect(await checkQuotationStatus(request)).toEqual({ kind: 'UNAVAILABLE' });
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(String(gateway.mock.calls[0]?.[0])).not.toContain('/mine');
  });

  it('keeps invited RFQ discovery for a union administrator without requesting a quotation', async () => {
    session.mockResolvedValueOnce(mixed);
    answer(rfq);
    const html = await detail({ side: 'SUPPLIER' });
    expect(html).toContain('کیفیت کالا');
    expect(html).toContain('بازگشت به دعوت‌های تأمین‌کننده');
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      'http://gateway.test:3000/v1/rfqs/RFQ-1',
    ]);
    expect(html).not.toMatch(/rfq-quotation|answer\.QUALITY|sealed-marker/);
  });

  it('independently guards receipt reads and form minting using the pinned organization', async () => {
    answer(rfq);
    const result = await fetchRfq(mixed, rfq.id, 'SUPPLIER');
    if (result.kind !== 'OK') throw new Error('Expected supplier discovery');
    gateway.mockClear();
    expect(await readQuotation(mixed, result.data)).toBeNull();
    expect(gateway.mock.calls.map(([url]) => url)).toEqual([]);
    expect(mintQuotation(mixed, result.data)).toBeNull();

    const otherUnion = {
      ...supplier,
      accessToken: actingAccessToken('ORG-C', ['UNION_ADMIN'], {
        org_ids: ['ORG-B', 'ORG-C'],
        org_roles: ['ORG-B:SUPPLIER', 'ORG-C:UNION_ADMIN'],
      }),
    };
    expect(mintQuotation(otherUnion, result.data)).not.toBeNull();
  });

  it.each(['NEW', 'REVISE', 'WITHDRAW'])(
    'blocks %s retries without a gateway call when the supplier gains UNION_ADMIN',
    async (operation) => {
      const form = await draft();
      form.set('operation', operation);
      if (operation !== 'NEW') form.set('expectedRevision', '1');
      if (operation === 'WITHDRAW') {
        form.delete('unitPriceMinor');
        form.delete('answer.QUALITY');
        form.delete('note');
        form.set('confirm', 'yes');
      }
      answer(rfq);
      answer({ detail: privateText }, 503);
      const first = await submitQuotation(null, form);
      if (first.kind !== 'UNCONFIRMED') throw new Error('Expected an uncertain send');
      expect(gateway.mock.calls[1]?.[0]).toBe(operation === 'WITHDRAW' ? path + '/withdraw' : path);
      gateway.mockClear();
      session.mockResolvedValue(mixed);
      answer(rfq);
      expect(await submitQuotation(first, form)).toEqual({ ...first, refusal: 'STALE_FORM' });
      expect(gateway.mock.calls.map(([url]) => url)).toEqual([]);
      expect(await submitQuotation(null, form)).toEqual({ kind: 'REFUSED', reason: 'STALE_FORM' });
      expect(gateway.mock.calls.map(([url]) => url)).toEqual([]);
    },
  );

  function reference(form: FormData) {
    return { baseline: form.get(BASELINE_FIELD), csrfToken: form.get(CSRF_FIELD) };
  }

  it('reads unchanged, advanced and withdrawn receipts after a timeout without another write', async () => {
    answer(rfq);
    answer(quote);
    const form = protectedFields(await detail());
    form.set('operation', 'REVISE');
    form.set('expectedRevision', '1');
    form.set('unitPriceMinor', '۱۲۳');
    form.set('answer.QUALITY', privateText);
    answer(rfq);
    gateway.mockRejectedValueOnce(new DOMException(privateText, 'TimeoutError'));
    expect(await submitQuotation(null, form)).toMatchObject({ kind: 'UNCONFIRMED' });
    const input = reference(form);
    session.mockResolvedValueOnce(member('ORG-C', 'SUPPLIER'));
    expect(await checkQuotationReceipt(input)).toEqual({ kind: 'REFUSED', reason: 'STALE_FORM' });
    expect(gateway).toHaveBeenCalledTimes(2);

    for (const [kind, receipt] of [
      ['UNCHANGED', quote],
      ['UPDATED', { ...quote, revision: 2, receipt: 'c'.repeat(64) }],
      ['UPDATED', { ...quote, status: 'WITHDRAWN', withdrawnAt: rfq.issuedAt }],
    ] as const) {
      answer(rfq);
      answer(receipt);
      expect(await checkQuotationReceipt(input)).toEqual({ kind, receipt });
    }
    expect(gateway.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      [rfqPath, 'GET'],
      [path, 'PUT'],
      [rfqPath, 'GET'],
      [path, 'GET'],
      [rfqPath, 'GET'],
      [path, 'GET'],
      [rfqPath, 'GET'],
      [path, 'GET'],
    ]);
    for (const [, init] of gateway.mock.calls.slice(2)) {
      expect(init?.body).toBeUndefined();
      const headers = new Headers(init?.headers);
      expect(headers.get('x-organization-id')).toBe('ORG-B');
      expect(headers.get('authorization')).toBe('Bearer ' + supplier.accessToken);
      expect(headers.has('idempotency-key')).toBe(false);
    }
  });

  it('refuses invalid references, lost access and unverified or inconsistent reads privately', async () => {
    answer(rfq);
    answer(quote);
    const input = reference(protectedFields(await detail()));
    const unavailable = { kind: 'UNAVAILABLE' };
    const stale = { kind: 'REFUSED', reason: 'STALE_FORM' };
    expect(await checkQuotationReceipt({ ...input, note: privateText })).toEqual(unavailable);
    for (const change of [{ csrfToken: 'bad' }, { baseline: 'bad' }]) {
      expect(await checkQuotationReceipt({ ...input, ...change })).toEqual(stale);
    }
    for (const denied of [null, mixed, { ...supplier, subject: 'another' }]) {
      session.mockResolvedValueOnce(denied);
      expect(await checkQuotationReceipt(input)).toEqual(
        denied ? stale : { kind: 'REFUSED', reason: 'NO_SESSION' },
      );
    }
    expect(gateway).not.toHaveBeenCalled();
    answer({ detail: privateText }, 403);
    expect(await checkQuotationReceipt(input)).toEqual(stale);
    expect(gateway).toHaveBeenCalledTimes(1);
    for (const [status, reason] of [
      [401, 'NO_SESSION'],
      [403, 'STALE_FORM'],
    ] as const) {
      answer(rfq);
      answer({ detail: privateText }, status);
      expect(await checkQuotationReceipt(input)).toEqual({ kind: 'REFUSED', reason });
    }
    answer(rfq);
    answer({ detail: privateText }, 503);
    expect(await checkQuotationReceipt(input)).toEqual(unavailable);
    answer(rfq);
    gateway.mockResolvedValueOnce(Response.json(quote));
    expect(await checkQuotationReceipt(input)).toEqual(unavailable);
    answer(rfq);
    answer({ ...quote, receipt: 'c'.repeat(64) });
    expect(await checkQuotationReceipt(input)).toEqual(unavailable);
    answer(rfq);
    emptyReceipt();
    expect(await checkQuotationReceipt(input)).toEqual(unavailable);
    expect(gateway.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('keeps an unresolved status read-only until the supplier receipt is recovered after closing', async () => {
    const form = await draft();
    answer(rfq);
    gateway.mockRejectedValueOnce(new Error(privateText));
    expect(await submitQuotation(null, form)).toMatchObject({ kind: 'UNCONFIRMED' });
    const offset = gateway.mock.calls.length;
    answer(rfq);
    emptyReceipt();
    expect(await checkQuotationStatus(statusRequest())).toEqual({ kind: 'ABSENT' });
    answer(rfq);
    emptyReceipt();
    const target = statusQuery();
    const pending = await detail(target);
    expect(pending).toContain('هنوز رسیدی برای سازمان شما یافت نشد');
    expect(pending).not.toContain(quote.receipt);
    jest.setSystemTime(Date.parse(rfq.quotationClosingAt));
    answer(closed);
    answer(quote);
    const recovered = await detail(target);
    expect(recovered).toContain(quote.receipt);
    for (const html of [pending, recovered]) {
      expect(html).toContain('این بخش فقط برای پیگیری است');
      expectNotDisclosed(html, [
        unit,
        '۳۰۷۴۴۵۷۳۴۵۶۱۸۲۵۸۶۰۲',
        privateText,
        'answer.QUALITY',
        'name="operation"',
      ]);
    }
    const reads = gateway.mock.calls.slice(offset);
    expect(reads.map(([url]) => String(url))).toEqual([
      rfqPath,
      path,
      rfqPath,
      path,
      rfqPath,
      path,
    ]);
    expect(reads.every(([, init]) => init?.method === 'GET' && init.body === undefined)).toBe(true);
    expect(gateway.mock.calls.filter(([, init]) => init?.method !== 'GET')).toHaveLength(1);
  });

  it('recovers the recorded receipt after a lost reply across closing without replay', async () => {
    jest.setSystemTime(Date.parse(rfq.quotationClosingAt) - 1);
    const form = await draft();
    answer(rfq);
    gateway.mockRejectedValueOnce(new Error(privateText));
    const lost = await submitQuotation(null, form);
    if (lost.kind !== 'UNCONFIRMED') throw new Error('Expected a lost reply');
    answer(rfq);
    emptyReceipt();
    expect(await checkQuotationReceipt(reference(form))).toEqual({ kind: 'ABSENT' });
    jest.setSystemTime(Date.parse(rfq.quotationClosingAt));
    expect(await submitQuotation(lost, form)).toEqual({ ...lost, refusal: 'WINDOW_CLOSED' });
    answer(closed);
    answer(quote);
    expect(await checkQuotationReceipt(reference(form))).toEqual({
      kind: 'UPDATED',
      receipt: quote,
    });
    for (const state of [rfq, closed]) {
      answer(state);
      answer(quote);
      const html = await detail();
      expect(html).toContain(quote.receipt);
      expect(html).toContain('ثبت شده');
      expect(html).not.toContain('answer.QUALITY');
      expect(html).not.toContain(privateText);
      expectNotDisclosed(html, [unit, '۳۰۷۴۴۵۷۳۴۵۶۱۸۲۵۸۶۰۲']);
      const [url, init] = gateway.mock.calls.at(-1)!;
      expect(String(url)).toBe(path);
      expect(init?.method).toBe('GET');
      expect(init?.body).toBeUndefined();
      const headers = new Headers(init?.headers);
      expect(headers.get('x-organization-id')).toBe('ORG-B');
      expect(headers.get('authorization')).toBe('Bearer ' + supplier.accessToken);
      expect(headers.has('idempotency-key')).toBe(false);
    }
    expect(gateway.mock.calls.filter(([, init]) => init?.method !== 'GET')).toHaveLength(1);
  });

  it('binds a recovered revision and renders withdrawal read-only', async () => {
    answer(rfq);
    answer({ ...quote, revision: 3 });
    const html = await detail();
    expect(html).toContain(quote.receipt);
    const form = protectedFields(html);
    form.set('operation', 'WITHDRAW');
    form.set('expectedRevision', '2');
    answer(rfq);
    expect(await submitQuotation(null, form)).toEqual({ kind: 'INVALID' });
    answer(rfq);
    answer({ ...quote, status: 'WITHDRAWN', withdrawnAt: rfq.issuedAt });
    const withdrawn = await detail();
    expect(withdrawn).toContain('انصراف قطعی ثبت شد');
    expect(withdrawn).not.toContain('answer.QUALITY');
    expect(gateway.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('fails closed on revoked access, mismatched or content-bearing responses', async () => {
    for (const [data, status] of [
      [{ detail: privateText }, 403],
      [{}, 404],
      [{ ...quote, rfqId: 'RFQ-2' }, 200],
      [{ ...quote, note: privateText }, 200],
      [{ ...quote, withdrawnAt: rfq.issuedAt }, 200],
      [
        {
          ...quote,
          status: 'WITHDRAWN',
          receivedAt: '2026-12-16T08:00:00.0009Z',
          withdrawnAt: '2026-12-16T08:00:00.0001Z',
        },
        200,
      ],
    ] as const) {
      answer(rfq);
      answer(data, status);
      const html = await detail();
      expect(html).toContain('وضعیت پیشنهاد خوانده نشد');
      expect(html).not.toContain(privateText);
      expect(html).not.toContain(quote.receipt);
      expect(html).not.toContain('answer.QUALITY');
    }
  });

  async function draft(target = rfq): Promise<FormData> {
    answer(target);
    emptyReceipt();
    const html = await detail();
    expect(html).toContain('پیشنهاد محرمانه');
    expect(html).toContain('answer.QUALITY');
    expect(html).not.toContain(privateText);
    const form = protectedFields(html);
    form.set('operation', 'NEW');
    form.set('unitPriceMinor', '۳۰۷۴۴۵۷۳۴۵۶۱۸۲۵۸۶۰۲');
    form.set('answer.QUALITY', privateText + '\r\ne\u0301');
    form.set('note', '  ' + privateText + '  ');
    return form;
  }

  it('checks the exact half-open quotation window before confirming a receipt', async () => {
    const target = {
      ...rfq,
      issuedAt: '2026-12-16T08:00:00.0009Z',
      quotationClosingAt: '2026-12-20T08:00:00.0009Z',
    };
    answer(target);
    emptyReceipt();
    expect(await detail()).not.toContain('answer.QUALITY');
    jest.setSystemTime(Date.parse(target.issuedAt) + 1);
    const form = await draft(target);
    for (const receivedAt of ['2026-12-16T08:00:00.0001Z', target.quotationClosingAt]) {
      answer(target);
      answer({ ...quote, receivedAt });
      expect(await submitQuotation(null, form)).toEqual({
        kind: 'UNCONFIRMED',
        correlationId: expect.any(String),
        seal: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    }
    answer(target);
    answer({ ...quote, receivedAt: '2026-12-20T11:30:00.0008+03:30' });
    const first = await submitQuotation(null, form);
    if (first.kind !== 'CONFIRMED' || !first.next) throw new Error('missing next stamp');
    form.set(BASELINE_FIELD, first.next.baseline);
    form.set('operation', 'REVISE');
    form.set('expectedRevision', '1');
    answer(target);
    answer({
      ...quote,
      revision: 2,
      receipt: 'c'.repeat(64),
      receivedAt: '2026-12-20T08:00:00.0007Z',
    });
    expect(await submitQuotation(null, form)).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: expect.any(String),
      seal: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  it('creates, replaces and finally withdraws the signed revision with separate keys', async () => {
    const form = await draft();
    const keys = new Set<string>();
    const content = {
      unitPriceMinor: unit,
      answers: [{ criterionCode: 'QUALITY', answer: privateText + '\né' }],
      note: privateText,
    };
    const revised = {
      ...quote,
      revision: 2,
      receipt: 'c'.repeat(64),
      contentCommitment: 'd'.repeat(64),
    };
    const withdrawn = { ...revised, status: 'WITHDRAWN', withdrawnAt: rfq.issuedAt };
    for (const [response, body] of [
      [quote, { content }],
      [revised, { content, expectedRevision: 1 }],
      [withdrawn, { expectedRevision: 2 }],
    ] as const) {
      answer(rfq);
      answer(response);
      const result = await submitQuotation(null, form);
      expect(result).toMatchObject({ kind: 'CONFIRMED', receipt: response });
      if (result.kind !== 'CONFIRMED') throw new Error('receipt missing');
      expect(JSON.stringify(result)).not.toContain(privateText);
      expect(JSON.stringify(result)).not.toContain('receiptTag');
      const [url, init] = gateway.mock.calls.at(-1)!;
      const withdrawal = response.status === 'WITHDRAWN';
      expect(String(url)).toBe(path + (withdrawal ? '/withdraw' : ''));
      expect(init?.method).toBe(withdrawal ? 'POST' : 'PUT');
      expect(JSON.parse(String(init?.body))).toEqual(body);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + supplier.accessToken);
      expect(headers.get('x-organization-id')).toBe('ORG-B');
      const key = headers.get('idempotency-key');
      expect(key).toBeTruthy();
      keys.add(String(key));
      const deadline = Number(headers.get('idempotency-replay-deadline'));
      expect(deadline).toBeGreaterThan(Date.now());
      expect(deadline).toBeLessThanOrEqual(Date.parse(rfq.quotationClosingAt));
      await revisitInvitation(result.receipt);
      if (withdrawal) {
        expect(result.next).toBeNull();
        continue;
      }
      if (!result.next) throw new Error('missing next stamp');
      form.set(BASELINE_FIELD, result.next.baseline);
      form.set('operation', response.revision === 1 ? 'REVISE' : 'WITHDRAW');
      form.set('expectedRevision', '۹');
      answer(rfq);
      expect(await submitQuotation(null, form)).toEqual({ kind: 'INVALID' });
      form.set('expectedRevision', String(response.revision));
      if (response.revision === 2) {
        for (const name of ['unitPriceMinor', 'answer.QUALITY', 'note']) form.delete(name);
        answer(rfq);
        expect(await submitQuotation(null, form)).toEqual({ kind: 'INVALID' });
        form.set('confirm', 'yes');
      }
    }
    expect(keys.size).toBe(3);
  });

  it('requires an invitation at render and again at write, rejects buyer data or changed terms', async () => {
    answer({ detail: privateText }, 404);
    const denied = await detail();
    expect(denied).not.toContain('answer.QUALITY');
    expect(denied).not.toContain(privateText);
    const form = await draft();
    answer({ detail: privateText }, 404);
    answer({ ...rfq, invitedSupplierOrganizationIds: ['ORG-C'] });
    answer({ ...rfq, totalQuantity: 2 });
    answer(closed);
    for (let i = 0; i < 3; i++)
      expect(await submitQuotation(null, form)).toEqual({ kind: 'UNAVAILABLE' });
    expect(await submitQuotation(null, form)).toEqual({ kind: 'REFUSED', reason: 'WINDOW_CLOSED' });
    expect(gateway).toHaveBeenCalledTimes(4);
    for (const [url] of gateway.mock.calls) expect(String(url)).not.toContain('/mine');
  });

  it('fails closed at the exclusive deadline, including an in-flight read', async () => {
    jest.setSystemTime(Date.parse(rfq.quotationClosingAt) - 1);
    const form = await draft();
    gateway.mockImplementationOnce(async () => {
      jest.setSystemTime(Date.parse(rfq.quotationClosingAt));
      return Response.json(rfq);
    });
    expect(await submitQuotation(null, form)).toEqual({ kind: 'REFUSED', reason: 'WINDOW_CLOSED' });
    expect(await submitQuotation(null, form)).toEqual({ kind: 'REFUSED', reason: 'WINDOW_CLOSED' });
    expect(gateway).toHaveBeenCalledTimes(1);
    answer(rfq);
    emptyReceipt();
    expect(await detail()).not.toContain('answer.QUALITY');
  });

  it.each([
    [401, 'NO_SESSION'],
    [403, 'STALE_FORM'],
  ] as const)(
    'distinguishes a denied preflight from an unverified %i write response',
    async (status, reason) => {
      const form = await draft();
      answer({ detail: privateText }, status);
      expect(await submitQuotation(null, form)).toEqual({ kind: 'REFUSED', reason });
      answer({ detail: privateText }, status);
      expect(await checkQuotationReceipt(reference(form))).toEqual({ kind: 'REFUSED', reason });
      expect(gateway.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
      answer(rfq);
      answer({ detail: privateText }, status);
      const uncertain = await submitQuotation(null, form);
      expect(uncertain).toMatchObject({ kind: 'UNCONFIRMED', seal: expect.any(String) });
      expectNotDisclosed([uncertain], [privateText, unit, String(form.get('unitPriceMinor'))]);
    },
  );

  it.each([
    [401, 'TOKEN_EXPIRED', 'NO_SESSION'],
    [403, 'FORBIDDEN', 'STALE_FORM'],
    [409, 'REPLAY_WINDOW_CLOSED', 'WINDOW_CLOSED'],
    [422, 'BUSINESS_RULE_VIOLATION', 'WINDOW_CLOSED'],
  ] as const)(
    'reports proven %i %s without disclosing quotation values',
    async (status, code, reason) => {
      const form = await draft();
      answer(rfq);
      answer(
        {
          code,
          message: privateText,
          correlationId: 'corr-1',
          ...(status === 422
            ? {
                details: [
                  { path: 'quotation', code: 'QUOTATION_WINDOW_CLOSED', message: privateText },
                ],
              }
            : {}),
        },
        status,
      );
      expect(await submitQuotation(null, form)).toEqual({ kind: 'REFUSED', reason });
      expect(gateway.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'PUT']);
    },
  );

  it('does not dispatch under changed authority, CSRF, organization or tampered tokens', async () => {
    const form = await draft();
    session.mockResolvedValueOnce(null);
    expect(await submitQuotation(null, form)).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
    for (const viewer of [
      member('ORG-C', 'SUPPLIER'),
      buyer,
      member('ORG-B', 'PROCUREMENT_USER'),
      { ...supplier, subject: 'different' },
      { ...supplier, organizationId: null },
    ]) {
      session.mockResolvedValueOnce(viewer);
      expect(await submitQuotation(null, form)).toEqual({ kind: 'REFUSED', reason: 'STALE_FORM' });
    }
    for (const name of [CSRF_FIELD, BASELINE_FIELD]) {
      const original = String(form.get(name));
      form.append(name, original);
      expect(await submitQuotation(null, form)).toEqual({ kind: 'REFUSED', reason: 'STALE_FORM' });
      form.set(name, original + 'x');
      expect(await submitQuotation(null, form)).toEqual({ kind: 'REFUSED', reason: 'STALE_FORM' });
      form.set(name, original);
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each(['0', '1.2', '1e3', '1,000', '-1', '3074457345618258603', '9223372036854775808'])(
    'rejects invalid or overflowing amounts (case %#)',
    async (value) => {
      const form = await draft();
      form.set('unitPriceMinor', value);
      answer(rfq);
      expect(await submitQuotation(null, form)).toEqual({ kind: 'INVALID' });
      expect(gateway).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects missing, duplicate, extra, oversized or misleading fields before PUT', async () => {
    for (const [name, value] of [
      ['answer.QUALITY', ''],
      ['note', 'a'.repeat(2001)],
      ['note', '\u202e' + privateText],
      ['organizationId', 'ORG-C'],
      ['expectedRevision', '1'],
      ['operation', 'REVISE'],
      ['answer.OTHER', privateText],
      ['duplicate', ''],
    ] as const) {
      const form = await draft();
      if (name === 'duplicate') form.append('unitPriceMinor', '2');
      else form.set(name, value);
      answer(rfq);
      expect(await submitQuotation(null, form)).toEqual({ kind: 'INVALID' });
      expect(gateway).toHaveBeenCalledTimes(1);
    }
  });

  it('counts UTF-8 bytes across answers that individually fit', async () => {
    const criteria = Array.from({ length: 25 }, (_, i) => ({
      ...rfq.criteria[0],
      code: 'ITEM_' + i,
      weightBp: 400,
    }));
    const large = { ...rfq, criteria };
    answer(large);
    emptyReceipt();
    const form = protectedFields(await detail());
    form.set('operation', 'NEW');
    form.set('unitPriceMinor', '1');
    for (const { code } of criteria) form.set('answer.' + code, 'م'.repeat(2000));
    answer(large);
    expect(await submitQuotation(null, form)).toEqual({ kind: 'INVALID' });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it('suppresses private conflict details when another revision won', async () => {
    const form = await draft();
    form.set('operation', 'REVISE');
    form.set('expectedRevision', '1');
    answer(rfq);
    answer({ code: 'CONFLICT', message: privateText, correlationId: 'corr-1' }, 409);
    expect(await submitQuotation(null, form)).toEqual({ kind: 'REJECTED' });
  });

  it('rejects changed quotation terms or a different signed submission after a lost reply', async () => {
    const form = await draft();
    const other = await draft();
    answer(rfq);
    gateway.mockRejectedValueOnce(new Error(privateText));
    const lost = await submitQuotation(null, form);
    if (lost.kind !== 'UNCONFIRMED') throw new Error('Expected a lost reply');
    expect(gateway.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'PUT']);

    answer(rfq);
    answer(quote);
    expect(await checkQuotationReceipt(lost, reference(form))).toEqual({
      ...lost,
      check: { kind: 'UPDATED', receipt: quote },
    });
    expect(gateway.mock.calls.map(([, init]) => init?.method)).toEqual([
      'GET',
      'PUT',
      'GET',
      'GET',
    ]);
    // @ts-expect-error A malformed client state must not start a fresh submission.
    expect(await submitQuotation({ kind: 'UNKNOWN' }, form)).toEqual({ kind: 'INVALID' });
    const unsealed = { kind: lost.kind, correlationId: lost.correlationId } as const;
    expect(await submitQuotation(unsealed, form)).toEqual(unsealed);
    const tampered = { ...lost, seal: '0'.repeat(64) };
    expect(await submitQuotation(tampered, form)).toEqual(tampered);
    form.append('unitPriceMinor', '۱۲۳');
    expect(await submitQuotation(lost, form)).toEqual(lost);
    form.set('unitPriceMinor', '۳۰۷۴۴۵۷۳۴۵۶۱۸۲۵۸۶۰۲');
    expect(gateway).toHaveBeenCalledTimes(4);
    for (const [field, value] of [
      ['unitPriceMinor', '۱۲۳'],
      ['answer.QUALITY', 'جایگزین'],
      ['note', 'تغییر'],
      ['operation', 'REVISE'],
      ['expectedRevision', '2'],
      [CSRF_FIELD, 'invalid'],
      [BASELINE_FIELD, String(other.get(BASELINE_FIELD))],
    ] as const) {
      const changed = new FormData();
      for (const [key, entry] of form) changed.append(key, entry);
      changed.set(field, value);
      expect(await submitQuotation(lost, changed)).toEqual(lost);
      expect(gateway).toHaveBeenCalledTimes(4);
    }
    answer(rfq);
    answer(quote);
    expect(await submitQuotation(lost, form)).toMatchObject({ kind: 'CONFIRMED' });
    const writes = gateway.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(writes).toHaveLength(2);
    expect(writes[1][1]?.body).toEqual(writes[0][1]?.body);
    expect(new Headers(writes[1][1]?.headers).get('idempotency-key')).toEqual(
      new Headers(writes[0][1]?.headers).get('idempotency-key'),
    );
  });

  it('replays the exact request after uncertainty and never echoes private data into URLs, errors or logs', async () => {
    const form = await draft();
    const logs = [
      jest.spyOn(console, 'error').mockImplementation(() => undefined),
      jest.spyOn(console, 'warn').mockImplementation(() => undefined),
      jest.spyOn(console, 'info').mockImplementation(() => undefined),
      jest.spyOn(console, 'log').mockImplementation(() => undefined),
    ];
    try {
      form.set('operation', 'REVISE');
      form.set('expectedRevision', '۱');
      answer(rfq);
      answer({ detail: privateText }, 503);
      const first = await submitQuotation(null, form);
      expect(first.kind).toBe('UNCONFIRMED');
      if (first.kind !== 'UNCONFIRMED') throw new Error('expected unresolved');
      session.mockResolvedValueOnce(null);
      const expired = await submitQuotation(first, form);
      expect(expired).toEqual({ ...first, refusal: 'NO_SESSION' });
      if (expired.kind !== 'UNCONFIRMED') throw new Error('Expected held request');
      session.mockResolvedValueOnce(null);
      expect(await checkQuotationReceipt(expired, reference(form))).toEqual({
        ...first,
        check: { kind: 'REFUSED', reason: 'NO_SESSION' },
      });
      session.mockResolvedValueOnce(member('ORG-C', 'SUPPLIER'));
      const changed = await submitQuotation(expired, form);
      expect(changed).toEqual({ ...first, refusal: 'STALE_FORM' });
      if (changed.kind !== 'UNCONFIRMED') throw new Error('Expected held request');
      session.mockResolvedValueOnce(member('ORG-C', 'SUPPLIER'));
      expect(await checkQuotationReceipt(changed, reference(form))).toEqual({
        ...first,
        check: { kind: 'REFUSED', reason: 'STALE_FORM' },
      });
      expect(gateway).toHaveBeenCalledTimes(2);
      answer(rfq);
      answer(quote);
      expect(await checkQuotationReceipt(changed, reference(form))).toEqual({
        ...first,
        check: { kind: 'UPDATED', receipt: quote },
      });
      for (const invalid of [
        { ...quote, revision: 2, content: privateText },
        quote,
        { ...quote, rfqId: 'RFQ-2', revision: 2 },
      ]) {
        answer(rfq);
        answer(invalid);
        expect(await submitQuotation(first, form)).toEqual(first);
      }
      answer(rfq);
      answer({ ...quote, revision: 2 });
      const result = await submitQuotation(changed, form);
      expect(result.kind).toBe('CONFIRMED');
      const mine = gateway.mock.calls.filter(([url]) => String(url) === path);
      expect(mine.map(([, init]) => init?.method)).toEqual([
        'PUT',
        'GET',
        'PUT',
        'PUT',
        'PUT',
        'PUT',
      ]);
      const sends = mine.filter(([, init]) => init?.method === 'PUT');
      for (const header of ['idempotency-key', 'idempotency-replay-deadline']) {
        const values = sends.map(([, init]) => new Headers(init?.headers).get(header));
        expect(values[0]).toBeTruthy();
        expect(new Set(values).size).toBe(1);
      }
      expect(new Set(sends.map(([, init]) => String(init?.body))).size).toBe(1);
      const visible = JSON.stringify([
        first,
        expired,
        changed,
        result,
        gateway.mock.calls.map(([url]) => String(url)),
        logs.map((log) => log.mock.calls),
      ]);
      expect(visible).not.toContain(privateText);
      expectNotDisclosed(
        [first, gateway.mock.calls.map(([url]) => String(url)), logs.map((log) => log.mock.calls)],
        [unit, '۳۰۷۴۴۵۷۳۴۵۶۱۸۲۵۸۶۰۲'],
      );
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });
});

describe('confidential RFQ issuance from a buyer aggregation', () => {
  const ready: AggregationRecord = {
    id: rfq.aggregationId,
    organizationId: rfq.organizationId,
    productId: rfq.productId,
    status: 'READY',
    openedAt: '2026-12-16T07:00:00.000Z',
    closesAt: rfq.issuedAt,
    totalQuantity: rfq.totalQuantity,
    demandCount: 2,
    extensionCount: 0,
    setting: { windowHours: 1, minQuantity: 1, shortfallPolicy: 'CLOSE', settingVersion: 1 },
    closedAt: rfq.issuedAt,
    cancelledAt: null,
    cancelReason: null,
    rfqId: null,
    version: 7,
  };
  const criteria = [
    { ...rfq.criteria[0], weightBp: 7000 },
    { code: 'DELIVERY', label: 'تحویل', weightBp: 3000, scoringMethod: 'PASS_FAIL', maxScore: 1 },
  ];
  const issued = { ...rfq, criteria, invitedSupplierOrganizationIds: ['ORG-C', 'ORG-B'] };

  async function aggregation(data = ready): Promise<string> {
    answer(data);
    return renderToStaticMarkup(
      await AggregationPage({ params: Promise.resolve({ id: ready.id }) }),
    );
  }

  async function issueForm(): Promise<FormData> {
    const html = await aggregation();
    expect(html).toContain('صدور استعلام محرمانه');
    const form = protectedFields(html);
    form.set('procurementNature', 'INQUIRY');
    form.set('quotationClosingAt', '2026-12-20T11:30');
    form.set('invitedSupplierOrganizationIds', 'ORG-B\r\n ORG-C ');
    criteria.forEach((row, index) => {
      for (const [key, value] of Object.entries(row)) form.set(key + '.' + index, String(value));
    });
    form.set('weightBp.0', '۷۰۰۰');
    return form;
  }

  it('only offers the action for a READY aggregation in the enabled buyer scope', async () => {
    const unavailable: AggregationRecord[] = [
      { ...ready, status: 'OPEN', closedAt: null },
      { ...ready, status: 'RFQ_ISSUED', rfqId: rfq.id },
      { ...ready, organizationId: 'ORG-B' },
    ];
    for (const data of unavailable) {
      expect(await aggregation(data)).not.toContain('صدور استعلام محرمانه');
    }
    process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'OPERATOR';
    expect(await aggregation()).not.toContain('صدور استعلام محرمانه');
  });

  it('keeps a READY aggregation visible without RFQ issuance on a procurement-only deployment', async () => {
    startDeployment(procurementProfile);
    const html = await aggregation();
    expect(html).toContain(ready.productId);
    expect(html).not.toContain('صدور استعلام محرمانه');
  });

  function lookup(form: FormData, cursor: string | null = null) {
    return loadRfqSuppliers({
      csrfToken: String(form.get(CSRF_FIELD)),
      baseline: String(form.get(BASELINE_FIELD)),
      cursor,
    });
  }

  it('issues from a qualifying group using distinct organization IDs across directory pages', async () => {
    const form = await issueForm();
    const entry = {
      id: 'SUP-1',
      organizationId: 'ORG-B',
      displayName: 'قطعه ساز',
      status: 'ACTIVE',
      capabilities: ['GOODS_SUPPLY'],
      qualifiedFor: ['GOODS_SUPPLY'],
      registeredAt: ready.openedAt,
      registeredBy: privateText,
    };
    const cursor = 'a+b&status=SUSPENDED';
    answer({
      items: [
        entry,
        { ...entry, id: 'SUP-2' },
        { ...entry, organizationId: 'ORG-A' },
        { ...entry, organizationId: 'ORG-D', qualifiedFor: [] },
        { ...entry, organizationId: 'ORG-E', status: 'SUSPENDED' },
        { ...entry, organizationId: 'ORG-F', capabilities: [] },
        { ...entry, organizationId: 'invalid id' },
      ],
      nextCursor: cursor,
      hasMore: true,
    });
    const first = await lookup(form);
    expect(first).toEqual({
      kind: 'OK',
      items: [{ organizationId: 'ORG-B', displayName: entry.displayName }],
      nextCursor: cursor,
    });
    if (first.kind !== 'OK') throw new Error('Expected first directory page');
    answer({
      items: [{ ...entry, id: 'SUP-3', organizationId: 'ORG-C' }],
      nextCursor: null,
      hasMore: false,
    });
    const last = await lookup(form, first.nextCursor);
    if (last.kind !== 'OK') throw new Error('Expected second directory page');
    for (const [index, [url, init]] of gateway.mock.calls.entries()) {
      const { pathname, searchParams } = new URL(String(url));
      expect(pathname).toBe('/v1/suppliers');
      expect(searchParams.getAll('status')).toEqual(['ACTIVE']);
      expect(searchParams.get('capability')).toBe('GOODS_SUPPLY');
      expect(searchParams.get('cursor')).toBe(index === 0 ? null : cursor);
      expect(new Headers(init?.headers).get('x-organization-id')).toBe(buyer.organizationId);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + buyer.accessToken);
    }
    const ids = [...first.items, ...last.items].map((row) => row.organizationId);
    form.set('invitedSupplierOrganizationIds', ids.join('\n'));
    answer(issued, 201);
    expect(await submitRfqIssue(null, form)).toMatchObject({ kind: 'CONFIRMED' });
    expect(JSON.parse(String(gateway.mock.calls[2]?.[1]?.body))).toMatchObject({
      invitedSupplierOrganizationIds: ['ORG-B', 'ORG-C'],
      expectedVersion: ready.version,
    });
  });

  it('allows manual issuance for a configured operator without directory access', async () => {
    mockDemandRoles = 'OPERATOR';
    process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'OPERATOR';
    session.mockResolvedValue(member('ORG-A', 'OPERATOR'));
    const form = await issueForm();
    expect(await lookup(form)).toEqual({ kind: 'REFUSED' });
    expect(gateway).not.toHaveBeenCalled();
    answer(issued, 201);
    expect(await submitRfqIssue(null, form)).toMatchObject({ kind: 'CONFIRMED' });
  });

  it('rejects invalid cursors and withholds malformed or forbidden directory data', async () => {
    const form = await issueForm();
    for (const cursor of ['', ' ', 'x'.repeat(513)]) {
      expect(await lookup(form, cursor)).toEqual({ kind: 'REFUSED' });
    }
    expect(gateway).not.toHaveBeenCalled();
    answer({ items: [], nextCursor: 'same', hasMore: true });
    expect(await lookup(form, 'same')).toEqual({ kind: 'UNAVAILABLE' });
    answer({ items: [], nextCursor: null, hasMore: true });
    expect(await lookup(form)).toEqual({ kind: 'UNAVAILABLE' });
    answer({ message: privateText }, 403);
    expect(await lookup(form)).toEqual({ kind: 'REFUSED' });
  });

  it('rechecks tenant, module, roles, signature and CSRF before lookup or write', async () => {
    const form = await issueForm();
    const refused = async (): Promise<void> => {
      expect(await lookup(form)).toEqual({ kind: 'REFUSED' });
      expect(await submitRfqIssue(null, form)).toMatchObject({ kind: 'RELOAD' });
      expect(gateway).not.toHaveBeenCalled();
    };
    session.mockResolvedValue(member('ORG-A', 'ORGANIZATION_ADMIN', 'SUPPLIER'));
    await refused();
    session.mockResolvedValue(member('ORG-B', 'ORGANIZATION_ADMIN'));
    await refused();
    session.mockResolvedValue(buyer);
    process.env.RASTA_PROVINCE_PROFILE = procurementProfile;
    await refused();
    process.env.RASTA_PROVINCE_PROFILE = rfqProfile;
    process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'OPERATOR';
    await refused();
    delete process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES;
    mockDemandRoles = 'OPERATOR';
    await refused();
    mockDemandRoles = undefined;
    form.set(CSRF_FIELD, 'invalid');
    await refused();
    form.set(CSRF_FIELD, buyer.csrfToken);
    form.set(BASELINE_FIELD, String(form.get(BASELINE_FIELD)) + 'x');
    await refused();
  });

  it.each([
    ['expectedVersion', '1'],
    ['organizationId', 'ORG-B'],
    ['procurementNature', 'UNKNOWN'],
    ['weightBp.0', '7001'],
    ['weightBp.0', '7e3'],
    ['code.1', 'QUALITY'],
    ['maxScore.1', '10'],
    ['quotationClosingAt', '2026-02-31T12:00'],
    ['quotationClosingAt', '2026-12-16T11:30'],
    ['invitedSupplierOrganizationIds', 'ORG-A'],
    ['invitedSupplierOrganizationIds', 'ORG-B\nORG-B'],
    ['invitedSupplierOrganizationIds', ''],
  ])('rejects invalid %s (%s) before sending', async (field, value) => {
    const form = await issueForm();
    form.set(field, value);
    expect(await submitRfqIssue(null, form)).toMatchObject({ kind: 'INVALID' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([
    [409, 'OPTIMISTIC_LOCK_FAILED', null, 'نسخه خرید تجمیعی'],
    [422, 'BUSINESS_RULE_VIOLATION', 'INVITEE_NOT_ELIGIBLE', 'واجد شرایط'],
    [422, 'BUSINESS_RULE_VIOLATION', 'QUOTATION_CLOSING_NOT_IN_FUTURE', 'آینده'],
  ] as const)('shows safe feedback on %i %s %s', async (status, code, reason, message) => {
    const form = await issueForm();
    const details = reason ? [{ path: 'rfqIssue', code: reason, message: privateText }] : undefined;
    answer({ code, details, message: privateText, correlationId: 'corr-1' }, status);
    const state = await submitRfqIssue(null, form);
    expect(state).toEqual({ kind: 'RELOAD', message: expect.stringContaining(message) });
    expect(JSON.stringify(state)).not.toContain(privateText);
  });

  it('never sends an expired replay or resolves the original uncertainty on expiry', async () => {
    jest.useFakeTimers({ now: Date.now() });
    const form = await issueForm();
    answer({ message: privateText }, 503);
    const first = await submitRfqIssue(null, form);
    if (first.kind !== 'UNCONFIRMED') throw new Error('Expected unresolved issuance');
    const headers = new Headers(gateway.mock.calls[0]![1]?.headers);
    jest.setSystemTime(Number(headers.get('idempotency-replay-deadline')));
    expect(await lookup(form)).toEqual({ kind: 'REFUSED' });
    expect(await submitRfqIssue(first, form)).toEqual(first);
    expect(await submitRfqIssue(null, form)).toMatchObject({ kind: 'RELOAD' });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it.each([
    { organizationId: 'ORG-B' },
    { aggregationId: 'AGG-2' },
    { version: 999 },
    { version: undefined },
    { issuedAt: undefined },
    { issuedAt: '2026-12-16T07:59:59.9999Z' },
    { issuedAt: '2026-12-20T11:30:00+03:30' },
    { criteria: rfq.criteria },
    { totalQuantity: ready.totalQuantity + 1 },
    { status: 'CANCELLED' },
  ])('withholds confirmation and private data for a mismatched receipt %#', async (change) => {
    const form = await issueForm();
    answer({ ...issued, ...change }, 201);
    expect(await submitRfqIssue(null, form)).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: expect.any(String),
    });
  });

  it('requires a matching receipt and retries the signed version, key, deadline and body', async () => {
    const form = await issueForm();
    answer({ ...issued, invitedSupplierOrganizationIds: ['ORG-B'] }, 201);
    const first = await submitRfqIssue(null, form);
    if (first.kind !== 'UNCONFIRMED') throw new Error('Expected unresolved issuance');
    expect(JSON.stringify(first)).not.toContain(privateText);
    session.mockResolvedValue(member('ORG-B', 'ORGANIZATION_ADMIN'));
    expect(await submitRfqIssue(first, form)).toMatchObject({ kind: 'UNCONFIRMED' });
    session.mockResolvedValue(buyer);
    answer(issued, 201);
    expect(await submitRfqIssue(first, form)).toEqual({
      kind: 'CONFIRMED',
      href: '/procurement/discovery/RFQ-1?side=BUYER&ctx=' + pageContext(buyer),
    });
    expect(gateway).toHaveBeenCalledTimes(2);
    const keys = new Set<string | null>();
    const deadlines = new Set<string | null>();
    for (const [url, init] of gateway.mock.calls) {
      expect(String(url)).toBe('http://gateway.test:3000/v1/aggregations/AGG-1/rfq');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({
        expectedVersion: 7,
        procurementNature: 'INQUIRY',
        quotationClosingAt: rfq.quotationClosingAt,
        criteria,
        invitedSupplierOrganizationIds: ['ORG-B', 'ORG-C'],
      });
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + buyer.accessToken);
      expect(headers.get('x-organization-id')).toBe(buyer.organizationId);
      expect(Number(headers.get('idempotency-replay-deadline'))).toBeGreaterThan(Date.now());
      expect(headers.get('idempotency-key')).toBeTruthy();
      keys.add(headers.get('idempotency-key'));
      deadlines.add(headers.get('idempotency-replay-deadline'));
    }
    expect(keys.size).toBe(1);
    expect(deadlines.size).toBe(1);
  });
});

describe('buyer cancellation from RFQ detail', () => {
  const code = 'CUSTOM_REASON';
  const cancelled = {
    ...rfq,
    version: rfq.version + 1,
    status: 'CANCELLED',
    cancelledAt: rfq.quotationClosingAt,
    cancelReasonCode: code,
  };

  async function choices(): Promise<{ form: FormData; other: string }> {
    process.env.WEB_PROCUREMENT_RFQ_CANCELLATION_CODES = code + ', SECOND_REASON';
    answer({ ...rfq, cancelReason: privateText, invitedSupplierOrganizationIds: ['ORG-PRIVATE'] });
    const html = await detail();
    expect(html).not.toMatch(/sealed-marker|ORG-PRIVATE|درخواست خریدار/);
    const section = html.split('id="rfq-cancel"')[1] ?? '';
    expect(section).toContain('دلیل لغو');
    expect(section).toContain(code);
    const [first, other] = Array.from(section.matchAll(/<option value="([^"]+)"/g), (m) => m[1]);
    const csrf = section.match(new RegExp(`name="${CSRF_FIELD}" value="([^"]+)"`))?.[1];
    if (!csrf || !first || !other) throw new Error('Missing cancellation options');
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(BASELINE_FIELD, first);
    gateway.mockClear();
    return { form, other };
  }

  it.each([
    rfq,
    closed,
    { ...closed, status: 'EVALUATING', version: 3 },
    { ...closed, status: 'EVALUATED', version: 4 },
  ])('offers the default reason for $status', async (row) => {
    answer(row);
    expect(await detail()).toContain('درخواست خریدار');
  });

  it.each([cancelled, { ...closed, status: 'AWARDED', version: 5 }])(
    'hides cancellation for $status',
    async (row) => {
      answer(row);
      const html = await detail();
      expect(html).toContain('product-marker');
      expect(html).not.toMatch(/لغو استعلام|CUSTOM_REASON|sealed-marker/);
    },
  );

  it.each(['', 'BAD CODE', 'ONE,ONE', 'ONE,NO_QUALIFIED_QUOTATION'])(
    'fails closed for invalid reason configuration (case %#)',
    async (raw) => {
      process.env.WEB_PROCUREMENT_RFQ_CANCELLATION_CODES = raw;
      answer(rfq);
      expect(await detail()).not.toContain('لغو استعلام');
    },
  );

  it('rechecks the acting tenant, issuer, CSRF, session and reason list before dispatch', async () => {
    const { form } = await choices();
    for (const viewer of [
      member('ORG-B', 'ORGANIZATION_ADMIN'),
      member('ORG-A', 'PROCUREMENT_USER'),
    ]) {
      session.mockResolvedValue(viewer);
      expect(await submitRfqCancel(null, form)).toMatchObject({ kind: 'RELOAD' });
    }
    session.mockResolvedValue(null);
    expect(await submitRfqCancel(null, form)).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
    session.mockResolvedValue(buyer);
    form.set(CSRF_FIELD, 'forged');
    expect(await submitRfqCancel(null, form)).toMatchObject({ kind: 'RELOAD' });
    form.set(CSRF_FIELD, buyer.csrfToken);
    process.env.WEB_PROCUREMENT_RFQ_CANCELLATION_CODES = 'SECOND_REASON';
    expect(await submitRfqCancel(null, form)).toMatchObject({ kind: 'RELOAD' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('requires a new read on conflict without leaking upstream detail or rebasing', async () => {
    const { form } = await choices();
    answer({ code: 'OPTIMISTIC_LOCK_FAILED', message: privateText, correlationId: 'corr-1' }, 409);
    const result = await submitRfqCancel(null, form);
    expect(result).toEqual({ kind: 'RELOAD', message: expect.stringContaining('نسخهٔ استعلام') });
    expect(JSON.stringify(result)).not.toContain(privateText);
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it('only lets the same signed choice settle a lost reply and preserves its first tracking ID', async () => {
    const { form, other } = await choices();
    const first = String(form.get(BASELINE_FIELD));
    form.set('expectedVersion', '999');
    form.set('reasonCode', 'SECOND_REASON');
    gateway.mockRejectedValueOnce(new Error(privateText));
    const held = await submitRfqCancel(null, form);
    const headers = new Headers(gateway.mock.calls[0]?.[1]?.headers);
    expect(held).toMatchObject({
      kind: 'UNCONFIRMED',
      correlationId: headers.get('x-correlation-id'),
    });
    expect(JSON.stringify(held)).not.toContain(privateText);
    form.set(BASELINE_FIELD, other);
    expect(await submitRfqCancel(held, form)).toEqual(held);
    form.set(BASELINE_FIELD, first);
    session.mockResolvedValue(member('ORG-B', 'ORGANIZATION_ADMIN'));
    expect(await submitRfqCancel(held, form)).toEqual(held);
    expect(gateway).toHaveBeenCalledTimes(1);
    session.mockResolvedValue(buyer);
    answer({ ...cancelled, version: rfq.version });
    expect(await submitRfqCancel(held, form)).toEqual(held);
    answer(cancelled);
    await expect(submitRfqCancel(held, form)).rejects.toThrow(
      '/procurement/discovery/RFQ-1?side=BUYER&ctx=' + pageContext(buyer),
    );
    expect(gateway).toHaveBeenCalledTimes(3);
    for (const [, init] of gateway.mock.calls) {
      expect(init?.body).toBe(JSON.stringify({ expectedVersion: rfq.version, reasonCode: code }));
      for (const field of ['idempotency-key', 'idempotency-replay-deadline']) {
        expect(headers.get(field)).toBeTruthy();
        expect(new Headers(init?.headers).get(field)).toBe(headers.get(field));
      }
    }
  });
});
