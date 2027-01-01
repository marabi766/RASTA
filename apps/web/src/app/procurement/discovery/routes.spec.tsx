/** @jest-environment node */
import { createHmac } from 'node:crypto';
import profiles from '@rasta/contracts/src/common/__tests__/procurement-profiles.json';
import { fetchAggregationSettings } from '@/server/aggregation-settings';
import SettingsPage from '../aggregation-settings/page';
import { submitAggregationSetting } from '../aggregation-settings/setting-actions';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { mintAggregationCancel } from '@/server/aggregation-cancel';
import { mintRfqIssue } from '@/server/rfq-issue';
import { aggregationSchema, type AggregationRecord } from '@/server/demands';
import { submitAggregationCancel } from './aggregations/[id]/cancel-actions';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { demandReplayWindowSeconds } from '@/server/demand-replay';
import { searchCatalogueChoices } from '@/server/marketplace';
import type * as serverEnv from '@/server/env';
import { pageContext, pageHref } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { isBoundSubmissionId, mintSubmissionId } from '@/server/submission';
import * as unresolved from '@/server/unresolved-request';
import { startDeployment } from '@/test/procurement/deployment';
import { procurementProfile, rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import { ErrorState } from '@/ui';
import DemandPage from '../demands/[id]/page';
import DemandsPage from '../demands/page';
import AggregationPage from './aggregations/[id]/page';
import Loading from './loading';
import DiscoveryPage from './page';
import RfqPage from './[id]/page';
import { submitEvaluation, submitFinalization } from './[id]/evaluation-actions';
import { checkRfqOpening, submitOpening } from './[id]/opening-actions';

let mockDemandRoles: string | undefined;
// Exercise the policy's own checks on a malformed snapshot separately from boot validation.
let mockGrantSnapshot: Partial<
  Pick<
    serverEnv.WebServerEnv,
    'WEB_PROCUREMENT_RFQ_ISSUER_ROLES' | 'WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES'
  >
>;
jest.mock('@/server/province', () => ({ ...jest.requireActual('@/server/province') }));
jest.mock('@/server/env', () => {
  const env = jest.requireActual<typeof serverEnv>('@/server/env');
  return {
    ...env,
    webServerEnv: (): serverEnv.WebServerEnv => ({
      ...env.loadWebServerEnv({ ...process.env, WEB_PROCUREMENT_DEMAND_ROLES: mockDemandRoles }),
      ...mockGrantSnapshot,
    }),
  };
});
jest.mock('@/server/credential-fetch', () => {
  const actual = jest.requireActual<typeof transport>('@/server/credential-fetch');
  // Keep the redirect policy under test without replacing the process-wide fetch.
  const credentialFetch: typeof actual.credentialFetch = (input, init) =>
    actual.credentialFetch(input, init, gateway);
  return { ...actual, credentialFetch };
});
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
// The gateway rejects disabled products locally, before the transport spy can see a lookup.
jest.mock('@/server/marketplace', () => ({
  ...jest.requireActual('@/server/marketplace'),
  searchCatalogueChoices: jest.fn(),
}));
jest.mock('@/server/unresolved-request', () => ({
  ...jest.requireActual<typeof unresolved>('@/server/unresolved-request'),
  readUnresolved: jest.fn().mockResolvedValue({ kind: 'UNAVAILABLE' }),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
// Keep the real markup and capture the retry handler in this server-rendered suite.
jest.mock('@/ui', () => {
  const ui = jest.requireActual<typeof import('@/ui')>('@/ui');
  return { ...ui, ErrorState: jest.fn(ui.ErrorState) };
});
const mockRefresh = jest.fn();
jest.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('not found');
  },
  useRouter: () => ({ refresh: mockRefresh }),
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
const buyer = member('ORG-A', 'PROCUREMENT_USER');
const supplier = member('ORG-B', 'SUPPLIER');
function platformMember(...tenantRoles: string[]): WebSession {
  return {
    ...buyer,
    accessToken: actingAccessToken('ORG-A', tenantRoles, {
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    }),
  };
}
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
const gateway = jest.fn();
beforeEach(() => {
  delete process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES;
  delete process.env.WEB_PROCUREMENT_SUPPLIER_ROLES;
  mockDemandRoles = undefined;
  mockGrantSnapshot = {};
  startDeployment(rfqProfile);
  session.mockResolvedValue(buyer);
});
afterEach(() => {
  gateway.mockReset();
});
function answer(data: unknown, status = 200): void {
  gateway.mockResolvedValueOnce(Response.json(data, { status }));
}

function answerNoQuotation(): void {
  gateway.mockResolvedValueOnce(new Response(null, { status: 204 }));
}

function expectSupplierDetailReads(offset: number, actor = supplier): void {
  const reads = gateway.mock.calls.slice(offset);
  expect(reads.map(([url]) => String(url))).toEqual([
    'http://gateway.test:3000/v1/rfqs/RFQ-1',
    'http://gateway.test:3000/v1/rfqs/RFQ-1/quotations/mine',
  ]);
  expectScopedReads(reads, actor);
}

function expectScopedReads(reads: typeof gateway.mock.calls, actor: WebSession): void {
  for (const [, init] of reads) {
    expect(init).toMatchObject({
      method: 'GET',
      cache: 'no-store',
      redirect: 'manual',
      body: undefined,
    });
    const headers = new Headers(init.headers);
    expect(headers.get('x-organization-id')).toBe(actor.organizationId);
    expect(headers.get('authorization')).toBe(`Bearer ${actor.accessToken}`);
    expect(headers.has('idempotency-key')).toBe(false);
    expect(headers.has('idempotency-replay-deadline')).toBe(false);
  }
}

type Query = Record<string, string | string[] | undefined>;
const detail = (query: Query = {}) =>
  RfqPage({
    params: Promise.resolve({ id: rfq.id }),
    searchParams: Promise.resolve(query),
  }).then(renderToStaticMarkup);
const list = (query: Query = {}) =>
  DiscoveryPage({ searchParams: Promise.resolve(query) }).then(renderToStaticMarkup);

const retryDetail = (failed: string, selection: Query): Promise<string> =>
  retryRead(failed, () => detail(selection));

async function retryRead(failed: string, read: () => Promise<string>): Promise<string> {
  expect(mockRefresh).not.toHaveBeenCalled();
  // The App Router renders the current URL again on refresh.
  let refreshed: Promise<string> | undefined;
  mockRefresh.mockImplementationOnce(() => {
    refreshed = read();
  });
  const [[error]] = jest.mocked(ErrorState).mock.calls;
  expect(failed).toContain(error.correlationId);
  error.onRetry!();
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  if (!refreshed) throw new Error('Expected fresh procurement reads');
  const recovered = await refreshed;
  expect(recovered).not.toContain(error.correlationId);
  expect(recovered).not.toContain('تلاش دوباره');
  return recovered;
}

function linkQuery(html: string, path: string): Record<string, string> {
  const href = [...html.matchAll(/href="([^"]+)"/g)]
    .map(([, value]) => value!.replaceAll('&amp;', '&'))
    .find((value) => value.startsWith(path + '?'));
  expect(href).toBeDefined();
  return Object.fromEntries(new URL(href!, 'http://web.test').searchParams);
}

function pageLink(
  html: string,
  label: 'صفحه بعد' | 'صفحه قبل' | 'از ابتدای فهرست',
): Record<string, string> {
  const href = html.match(new RegExp(`href="([^"]*)"[^>]*>${label}</a>`))?.[1];
  expect(href).toBeDefined();
  const url = new URL(href!.replaceAll('&amp;', '&'), 'http://web.test');
  expect(url.pathname).toBe('/procurement/discovery');
  return Object.fromEntries(url.searchParams);
}

it.each([
  { view: 'buyer', side: 'BUYER', actor: buyer },
  { view: 'supplier', side: 'SUPPLIER', actor: supplier },
])(
  'returns to the same filtered $view page using only the tagged list fields',
  async ({ view, side, actor }) => {
    session.mockResolvedValue(actor);
    const ctx = pageContext(actor);
    const path = '/procurement/discovery';
    const fields = { status: 'PUBLISHED', cursor: 'RFQ-2+&review=1#test', ctx };
    const origin = { view, ...fields };
    answer({ items: [rfq], nextCursor: null });
    const selected = linkQuery(await list(origin), path + '/' + rfq.id);
    expect(selected).toEqual({ side, ...fields });
    answer(rfq);
    if (view === 'supplier') answerNoQuotation();
    const html = await detail({
      ...selected,
      view: 'aggregations',
      returnTo: '//foreign.test',
      returnUrl: 'https://foreign.test/elsewhere',
    });
    expect(html).not.toMatch(/foreign\.test|sealed-marker/);
    expect(linkQuery(html, path)).toEqual(origin);
    if (view === 'supplier') expectSupplierDetailReads(1);
    else expect(gateway).toHaveBeenCalledTimes(2);

    let back = linkQuery(html, path);
    if (view === 'buyer') {
      const review = linkQuery(html, path + '/' + rfq.id);
      expect(review).toEqual({ ...selected, review: '1' });
      answer(rfq);
      answer({ rfqId: rfq.id, count: 0, opened: false, items: [] });
      back = linkQuery(await detail(review), path);
      expect(back).toEqual(origin);
    }
    answer({ items: [rfq], nextCursor: null });
    expect(await list(back)).toContain('product-marker');
    const [url, init] = gateway.mock.calls.at(-1)!;
    expect(String(url)).toBe(String(gateway.mock.calls[0]![0]));
    expect(new Headers(init.headers).get('x-organization-id')).toBe(actor.organizationId);
  },
);

it.each([
  { status: 'UNKNOWN' },
  { status: ['PUBLISHED', 'CLOSED'] },
  { cursor: ['first', 'second'] },
  { cursor: '  ' },
  { cursor: 'x'.repeat(513) },
  { side: undefined },
  { ctx: undefined },
])('drops malformed or unbound return state (%#) without hiding the RFQ', async (invalid) => {
  const ctx = pageContext(buyer);
  answer(rfq);
  const html = await detail({ ctx, side: 'BUYER', status: 'PUBLISHED', cursor: 'old', ...invalid });
  expect(html).toContain('product-marker');
  expect(linkQuery(html, '/procurement/discovery')).toEqual({ view: 'buyer', ctx });
  expect(linkQuery(html, '/procurement/discovery/RFQ-1')).toEqual({
    side: 'BUYER',
    review: '1',
    ctx,
  });
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('retains only the tagged invitation target through login and reads as the signed-in supplier', async () => {
  session.mockResolvedValueOnce(null);
  const ctx = pageContext(supplier);
  const query = { ctx, side: 'SUPPLIER' };
  await expect(detail({ ...query, returnTo: '//other.test', note: 'private' })).rejects.toThrow(
    '/login?returnTo=' +
      encodeURIComponent('/procurement/discovery/RFQ-1?side=SUPPLIER&ctx=' + ctx),
  );
  expect(gateway).not.toHaveBeenCalled();
  session.mockResolvedValue(supplier);
  answer(rfq);
  answerNoQuotation();
  const html = await detail(query);
  expectSupplierDetailReads(0);
  expect(html).toContain('product-marker');
  expect(html).toContain('view=supplier');
  expect(html).not.toContain('sealed-marker');
  expect(html).not.toContain('AGG-1');
});

it('preserves a tagged list view on login and discards another organization’s cursor and view', async () => {
  session.mockResolvedValueOnce(null);
  const ctx = pageContext(supplier);
  const query = { ctx, view: 'supplier', cursor: 'next' };
  await expect(list(query)).rejects.toThrow(
    '/login?returnTo=' +
      encodeURIComponent('/procurement/discovery?view=supplier&cursor=next&ctx=' + ctx),
  );
  session.mockResolvedValueOnce(supplier);
  answer({ items: [rfq], nextCursor: null });
  const invitations = await list(query);
  expect(invitations).toContain('product-marker');
  expect(invitations).not.toMatch(/بازگشت به نیازها|view=buyer|view=aggregations|خریدهای تجمیعی/);
  expect(String(gateway.mock.calls[0]?.[0])).toContain('side=SUPPLIER&limit=20&cursor=next');
  answer({ items: [], nextCursor: null });
  const windows = await list(query);
  expect(windows).toContain('بازگشت به نیازها');
  expect(windows).toContain('view=buyer');
  expect(windows).not.toMatch(/view=supplier|product-marker|cursor=next/);
  expect(String(gateway.mock.calls[1]?.[0])).toMatch(/aggregations\?limit=20$/);
});

describe('supplier quotation status links', () => {
  const selection = { side: 'SUPPLIER', quotation: 'status' };

  it('keeps a tagged status link read-only through login during an open quotation window', async () => {
    const target = pageHref(supplier, '/procurement/discovery/RFQ-1', selection);
    const query = Object.fromEntries(new URL(target, 'http://web.test').searchParams);
    session.mockResolvedValueOnce(null).mockResolvedValue(supplier);
    await expect(detail({ ...query, cursor: 'old', status: 'PUBLISHED' })).rejects.toThrow(
      '/login?returnTo=' + encodeURIComponent(target),
    );
    expect(gateway).not.toHaveBeenCalled();

    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(rfq.issuedAt));
    try {
      answer(rfq);
      answerNoQuotation();
      const status = await detail(query);
      expectSupplierDetailReads(0);
      expect(status).toContain('این بخش فقط برای پیگیری است');
      expect(status).toContain('هنوز رسیدی برای سازمان شما یافت نشد');
      expect(status).not.toMatch(
        /name="(?:operation|unitPriceMinor|baseline|answer\.QUALITY)"|sealed-marker/,
      );

      answer(rfq);
      answerNoQuotation();
      const invitation = await detail({ side: 'SUPPLIER', ctx: query.ctx });
      expectSupplierDetailReads(2);
      expect(invitation).toContain('name="unitPriceMinor"');
    } finally {
      clock.mockRestore();
    }
  });

  it('never downgrades missing, duplicate or mixed status parameters to a login for an invitation', async () => {
    session.mockResolvedValue(null);
    const ctx = pageContext(supplier);
    for (const change of [
      { ctx: undefined },
      { ctx: [ctx, ctx] },
      { side: 'BUYER' },
      { quotation: ['status', 'status'] },
      { review: '1' },
    ]) {
      await expect(detail({ ...selection, ctx, ...change })).rejects.toThrow('not found');
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it('refuses lost or foreign context before reads and checks a new supplier’s own invitation', async () => {
    const foreign = member('ORG-C', 'SUPPLIER');
    session.mockResolvedValue(foreign);
    const ctx = pageContext(supplier);
    for (const tag of [undefined, ctx, [ctx, pageContext(foreign)]]) {
      await expect(detail({ ...selection, ctx: tag })).rejects.toThrow('not found');
    }
    expect(gateway).not.toHaveBeenCalled();

    answer({ code: 'FORBIDDEN', message: 'private-denial', correlationId: 'COR-1' }, 403);
    const denied = await detail({ ...selection, ctx: pageContext(foreign) });
    expect(denied).toContain('این استعلام برای نقش شما در دسترس نیست');
    expect(denied).not.toMatch(/product-marker|private-denial|sealed-marker|rfq-quotation/);
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      'http://gateway.test:3000/v1/rfqs/RFQ-1',
    ]);
    expectScopedReads(gateway.mock.calls, foreign);
  });
});

it('rechecks the invitation grant after login even when the organization is unchanged', async () => {
  const ctx = pageContext(supplier);
  const query = { ctx, side: 'SUPPLIER' };
  session.mockResolvedValueOnce(null).mockResolvedValue(member('ORG-B', 'PROCUREMENT_USER'));
  await expect(detail(query)).rejects.toThrow(
    '/login?returnTo=' +
      encodeURIComponent('/procurement/discovery/RFQ-1?side=SUPPLIER&ctx=' + ctx),
  );
  await expect(detail(query)).rejects.toThrow('not found');
  await expect(list({ view: 'supplier', ctx })).rejects.toThrow('not found');
  expect(gateway).not.toHaveBeenCalled();
});

it('rechecks configured grants, links and detail reads on a pin switch within one token', async () => {
  startDeployment(
    JSON.stringify({
      provinceId: 'آزمایشی',
      modules: ['parts', 'insurance', 'rfq', 'rewards', 'procurement'],
    }),
  );
  mockDemandRoles = ' OPERATOR, FLEET_MANAGER ';
  process.env.WEB_PROCUREMENT_SUPPLIER_ROLES = ' CONTRACTOR, WORKSHOP ';
  const accessToken = actingAccessToken('ORG-A', ['FLEET_MANAGER'], {
    org_ids: ['ORG-A', 'ORG-B'],
    org_roles: ['ORG-A:FLEET_MANAGER', 'ORG-B:WORKSHOP'],
  });
  const a = { ...buyer, accessToken };
  const b = { ...supplier, accessToken };
  session.mockResolvedValue(a);
  const query = { ctx: pageContext(a), view: 'buyer', status: 'PUBLISHED', cursor: 'old' };
  answer({ items: [rfq], nextCursor: null });
  const own = await list(query);
  expect(own).toContain('/procurement/discovery/aggregations/AGG-1');
  const savedLink = linkQuery(own, '/procurement/discovery/RFQ-1');
  expect(savedLink).toEqual({
    ctx: pageContext(a),
    side: 'BUYER',
    status: 'PUBLISHED',
    cursor: 'old',
  });
  expect(own).toContain('view=aggregations');
  expect(own).not.toContain('view=supplier');
  answer(rfq);
  expect(await detail(savedLink)).toContain('/procurement/discovery/aggregations/AGG-1');

  session.mockResolvedValue(b);
  answer({ items: [rfq], nextCursor: null });
  const invitation = await list(query);
  expect(invitation).toContain('product-marker');
  expect(invitation).toContain(
    '/procurement/discovery/RFQ-1?side=SUPPLIER&amp;ctx=' + pageContext(b),
  );
  expect(invitation).not.toMatch(/AGG-1|view=buyer|view=aggregations|cursor=old/);
  const url = String(gateway.mock.calls[2]?.[0]);
  expect(url).toContain('side=SUPPLIER');
  expect(url).not.toContain('cursor=');
  answer(rfq);
  const switched = await detail(savedLink);
  expect(linkQuery(switched, '/procurement/discovery')).toEqual({
    view: 'supplier',
    ctx: pageContext(b),
  });
  expect(switched).toContain('product-marker');
  expect(switched).not.toMatch(/AGG-1|view=buyer|sealed-marker|rfq-quotation/);
  await expect(detail({ ...savedLink, ctx: pageContext(b) })).rejects.toThrow('not found');
  await expect(aggregation()).rejects.toThrow('not found');
  expect(
    gateway.mock.calls.map(([, init]) => new Headers(init.headers).get('X-Organization-Id')),
  ).toEqual(['ORG-A', 'ORG-A', 'ORG-B', 'ORG-B']);
});

it('uses the service-authorized side for a bare invitation and rechecks after switching to the buyer', async () => {
  session.mockResolvedValueOnce(supplier);
  answer(rfq);
  answerNoQuotation();
  expect(await detail()).toContain('view=supplier');
  expectSupplierDetailReads(0);
  answer(rfq);
  expect(await detail({ side: 'SUPPLIER', ctx: pageContext(supplier) })).toContain('view=buyer');
  expect(gateway).toHaveBeenCalledTimes(3);
  const [url, init] = gateway.mock.calls[2];
  expect(String(url)).toMatch(/\/v1\/rfqs\/RFQ-1$/);
  expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-A');
});

it('shows no detail for a supplier the service has not invited', async () => {
  const third = member('ORG-C', 'SUPPLIER');
  session.mockResolvedValueOnce(third);
  answer(rfq, 404);
  const html = await detail({ side: 'SUPPLIER', ctx: pageContext(third) });
  expect(html).toContain('استعلام یافت نشد');
  expect(html).not.toContain('product-marker');
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each(['__proto__', 'constructor', 'toString', 'UNKNOWN'])(
  'handles invalid status %s on both routes',
  async (status) => {
    answer({ ...rfq, status });
    expect(await detail()).toContain('استعلام خوانده نشد');
    answer({ items: [{ ...rfq, status }], nextCursor: null });
    expect(await list({ view: 'buyer', ctx: pageContext(buyer) })).toContain('فهرست خوانده نشد');
  },
);

it.each([
  ['aggregations', '   '],
  ['buyer', 'x'.repeat(513)],
  ['aggregations', 'current'],
  ['supplier', 'current'],
])('allows retry or scoped restart on a bad %s continuation', async (view, nextCursor) => {
  const memberSession = view === 'supplier' ? supplier : buyer;
  const ctx = pageContext(memberSession);
  const status = view === 'aggregations' ? 'OPEN' : 'PUBLISHED';
  const current = { view, ctx, status, cursor: 'current' };
  session.mockResolvedValue(memberSession);
  answer({ items: [], nextCursor });
  const html = await list(current);
  expect(html).toContain('فهرست خوانده نشد');
  expect(html).toContain('از ابتدای فهرست');
  expect(html).toContain('تلاش دوباره');
  expect(html).not.toMatch(/cursor=|صفحه بعد|موردی در این صفحه نیست/);
  expect(gateway).toHaveBeenCalledTimes(1);
  answer({ items: [], nextCursor: null });
  expect(await retryRead(html, () => list(current))).toContain('موردی در این صفحه نیست');

  const restartHref = html.match(/href="([^"]*)"[^>]*>از ابتدای فهرست<\/a>/)?.[1];
  if (!restartHref) throw new Error('Expected first-page link');
  const restart = new URL(restartHref.replaceAll('&amp;', '&'), 'http://web.test');
  expect(restart.pathname).toBe('/procurement/discovery');
  const selection = Object.fromEntries(restart.searchParams);
  expect(selection).toEqual({ view, ctx, status });
  answer({ items: [], nextCursor: null });
  expect(await list(selection)).toContain('موردی در این صفحه نیست');
  const reads = gateway.mock.calls;
  expect(reads).toHaveLength(3);
  const [before, retried, after] = reads.map(([url]) => new URL(String(url)));
  expect(before!.searchParams.get('cursor')).toBe('current');
  expect(retried!.href).toBe(before!.href);
  before!.searchParams.delete('cursor');
  expect(after!.href).toBe(before!.href);
  expectScopedReads(reads, memberSession);
});

it('lands a supplier without a demand grant on invitations with no inherited cursor', async () => {
  session.mockResolvedValueOnce(supplier);
  answer({ items: [rfq], nextCursor: null });
  const html = await list({ ctx: pageContext(buyer), view: 'buyer', cursor: 'old' });
  expect(String(gateway.mock.calls[0]?.[0])).toMatch(/rfqs\?side=SUPPLIER&limit=20$/);
  expect(html).toContain('product-marker');
  expect(html).not.toContain('AGG-1');
});

it('never returns a foreign buyer projection as an invitation on a bare link', async () => {
  session.mockResolvedValueOnce(supplier);
  answer({ ...rfq, invitedSupplierOrganizationIds: ['private'], cancelReason: null });
  expect(await detail()).toContain('استعلام یافت نشد');
});

it.each([
  [403, 'این فهرست برای نقش شما در دسترس نیست'],
  [404, 'فهرست در دسترس نیست'],
])(
  'discards the invitation page and cursor on %i without a buyer fallback',
  async (status, message) => {
    session.mockResolvedValueOnce(supplier);
    answer({ items: [rfq], nextCursor: 'private-cursor' }, status);
    const html = await list();
    expect(html).toContain(message);
    expect(html).not.toMatch(/product-marker|private-cursor|sealed-marker|AGG-1/);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(String(gateway.mock.calls[0]?.[0])).toContain('side=SUPPLIER');
  },
);

it('checks object and organization on bare detail even when the response has a valid shape', async () => {
  answer({ ...rfq, id: 'RFQ-2' });
  expect(await detail()).toContain('استعلام یافت نشد');
  answer({ ...rfq, organizationId: 'ORG-B' });
  expect(await detail()).toContain('استعلام یافت نشد');
  session.mockResolvedValueOnce(supplier);
  answer({ ...rfq, organizationId: 'ORG-B' });
  expect(await detail()).toContain('استعلام یافت نشد');
});

const windowRecord = {
  id: rfq.aggregationId,
  organizationId: buyer.organizationId,
  productId: rfq.productId,
  openedAt: '2026-12-14T08:00:00.000Z',
  closesAt: rfq.issuedAt,
  totalQuantity: 3,
  demandCount: 2,
  extensionCount: 1,
  setting: { windowHours: 24, minQuantity: 5, shortfallPolicy: 'EXTEND', settingVersion: 7 },
  closedAt: null,
  cancelledAt: null,
  cancelReason: null,
  rfqId: null,
  status: 'OPEN',
  version: 4,
};
const aggregation = (query: Query = {}) =>
  AggregationPage({
    params: Promise.resolve({ id: windowRecord.id }),
    searchParams: Promise.resolve(query),
  }).then(renderToStaticMarkup);

const issued = {
  ...windowRecord,
  totalQuantity: 5,
  status: 'RFQ_ISSUED',
  closedAt: rfq.issuedAt,
  rfqId: rfq.id,
};

it.each([
  ['aggregations', 'OPEN', 'aggregations?limit=20', buyer],
  ['buyer', 'PUBLISHED', 'rfqs?side=BUYER&limit=20', buyer],
  ['supplier', 'PUBLISHED', 'rfqs?side=SUPPLIER&limit=20', supplier],
])('retries the filtered later page in %s', async (view, status, endpoint, actor) => {
  session.mockResolvedValue(actor);
  const selection = { view, status, ctx: pageContext(actor), cursor: 'previous-page' };
  answer({ private: 'sealed-marker' }, 503);
  const failed = await list(selection);
  expect(failed).toContain('فهرست خوانده نشد');
  expect(failed).toContain('تلاش دوباره');
  expect(failed).not.toMatch(/sealed-marker|product-marker/);

  answer({ items: [view === 'aggregations' ? windowRecord : rfq], nextCursor: null });
  const recovered = await retryRead(failed, () => list(selection));
  expect(recovered).toContain('product-marker');
  expect(recovered).not.toMatch(/sealed-marker|فهرست خوانده نشد/);
  const readUrl = `http://gateway.test:3000/v1/${endpoint}&status=${status}&cursor=${selection.cursor}`;
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([readUrl, readUrl]);
  expectScopedReads(gateway.mock.calls, actor);
});

it.each([
  ['aggregations', 'OPEN', buyer],
  ['buyer', 'PUBLISHED', buyer],
  ['supplier', 'PUBLISHED', supplier],
])('hides retry and records on denied %s pages', async (view, status, actor) => {
  session.mockResolvedValue(actor);
  const selection = { view, status, ctx: pageContext(actor), cursor: 'private-cursor' };
  for (const code of [401, 403]) {
    answer({ items: [rfq], nextCursor: 'private-cursor' }, code);
    const html = await list(selection);
    expect(html).toContain('در دسترس نیست');
    expect(html).not.toMatch(
      /تلاش دوباره|از ابتدای فهرست|product-marker|private-cursor|sealed-marker/,
    );
  }
  expect(jest.mocked(ErrorState)).not.toHaveBeenCalled();
  expect(gateway.mock.calls).toHaveLength(2);
  const [before, after] = gateway.mock.calls.map(([url]) => String(url));
  expect(before).toContain(`status=${status}&cursor=${selection.cursor}`);
  expect(after).toBe(before);
  expectScopedReads(gateway.mock.calls, actor);
});

it('drops stale or altered history before a scoped read and on return from a window', async () => {
  const first = { view: 'aggregations', status: 'OPEN', ctx: pageContext(buyer) };
  answer({ items: [], nextCursor: 'opaque+&review=1#window' });
  const next = pageLink(await list(first), 'صفحه بعد');
  answer({ items: [windowRecord], nextCursor: null });
  const selected = linkQuery(await list(next), '/procurement/discovery/aggregations/AGG-1');
  expect(selected.history).toEqual(expect.any(String));
  const changed = member('ORG-A', 'PROCUREMENT_USER', 'WORKSHOP');
  session.mockResolvedValue(changed);
  answer(windowRecord);
  expect(linkQuery(await aggregation(selected), '/procurement/discovery')).toEqual({
    ...first,
    ctx: pageContext(changed),
  });

  const replays: [WebSession, Query][] = [
    [changed, {}],
    [member('ORG-C', 'PROCUREMENT_USER'), {}],
    [{ ...buyer, subject: 'another-user' }, {}],
    [{ ...buyer, csrfToken: 'rotated' }, {}],
    [buyer, { cursor: 'other' }],
    [buyer, { history: '' }],
    [buyer, { history: next.history + '!' }],
    [buyer, { history: [next.history!, next.history!] }],
    [buyer, { history: 'x'.repeat(4096) }],
  ];
  for (const [actor, change] of replays) {
    session.mockResolvedValue(actor);
    answer({ items: [], nextCursor: null });
    const html = await list({ ...next, ...change, ctx: pageContext(actor) });
    expect(html).not.toMatch(/صفحه قبل|از ابتدای فهرست|history=|cursor=|sealed-marker/);
    expect(String(gateway.mock.calls.at(-1)?.[0])).toBe(
      'http://gateway.test:3000/v1/aggregations?limit=20&status=OPEN',
    );
    expectScopedReads(gateway.mock.calls.slice(-1), actor);
  }
  session.mockResolvedValue(supplier);
  const count = gateway.mock.calls.length;
  await expect(list({ ...next, ctx: pageContext(supplier) })).rejects.toThrow('not found');
  session.mockResolvedValue(null);
  await expect(list(next)).rejects.toThrow(
    '/login?returnTo=' +
      encodeURIComponent('/procurement/discovery?view=aggregations&status=OPEN&ctx=' + first.ctx),
  );
  expect(gateway).toHaveBeenCalledTimes(count);
});

it('drops supplier history without reading quotations after quotation access is revoked', async () => {
  session.mockResolvedValue(supplier);
  const first = { view: 'supplier', status: 'PUBLISHED', ctx: pageContext(supplier) };
  const items = Array.from({ length: 20 }, (_, i) => ({ ...rfq, id: 'RFQ-' + (49 - i) }));
  answer({ items, nextCursor: 'RFQ-30' });
  const next = pageLink(await list(first), 'صفحه بعد');
  answer({ items: [rfq], nextCursor: null });
  const page = await list(next);
  expect(page).toContain('بررسی وضعیت پیشنهاد من');
  expect(page).not.toContain('sealed-marker');
  const selected = linkQuery(page, '/procurement/discovery/RFQ-1');
  expect(selected.history).toEqual(expect.any(String));
  await expect(detail({ ...selected, quotation: 'status' })).rejects.toThrow('not found');
  expectScopedReads(gateway.mock.calls, supplier);

  const restricted = member('ORG-B', 'SUPPLIER', 'UNION_ADMIN');
  session.mockResolvedValue(restricted);
  const ctx = pageContext(restricted);
  answer(rfq);
  const opened = await detail({ ...selected, ctx });
  expect(linkQuery(opened, '/procurement/discovery')).toEqual({ ...first, ctx });
  answer({ items: [rfq], nextCursor: null });
  const reset = await list({ ...next, ctx });
  expect(opened + reset).not.toMatch(/sealed-marker|history=|RFQ-30|بررسی وضعیت پیشنهاد من/);
  expect(gateway.mock.calls.slice(2).map(([url]) => String(url))).toEqual([
    'http://gateway.test:3000/v1/rfqs/RFQ-1',
    'http://gateway.test:3000/v1/rfqs?side=SUPPLIER&limit=20&status=PUBLISHED',
  ]);
  expectScopedReads(gateway.mock.calls.slice(2), restricted);
});

it('resets the cursor on a changed filter or view while preserving the newly applied status', async () => {
  const first = { view: 'aggregations', status: 'OPEN', ctx: pageContext(buyer) };
  answer({ items: [], nextCursor: 'private-cursor' });
  const next = pageLink(await list(first), 'صفحه بعد');
  for (const change of [{ status: undefined }, { view: 'buyer', status: 'PUBLISHED' }]) {
    answer({ items: [], nextCursor: null });
    const html = await list({ ...next, ...change });
    expect(html).not.toMatch(/صفحه قبل|از ابتدای فهرست|private-cursor|history=|sealed-marker/);
  }
  expect(gateway.mock.calls.slice(1).map(([url]) => String(url))).toEqual([
    'http://gateway.test:3000/v1/aggregations?limit=20',
    'http://gateway.test:3000/v1/rfqs?side=BUYER&limit=20&status=PUBLISHED',
  ]);
  expectScopedReads(gateway.mock.calls, buyer);
});

it('keeps three opaque previous positions and a clean first-page escape for a deeper list', async () => {
  const first = { view: 'aggregations', status: 'OPEN', ctx: pageContext(buyer) };
  let page: Record<string, string> = first;
  const cursors = ['second', 'third', 'fourth', 'fifth', 'sixth'].map((id) => 'opaque/' + id);
  for (const cursor of cursors) {
    answer({ items: [], nextCursor: cursor });
    page = pageLink(await list(page), 'صفحه بعد');
    expect(page.cursor).toBe(cursor);
    expect(page.history).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(page.history).not.toContain('opaque/');
  }
  for (const cursor of cursors.slice(1, -1).reverse()) {
    answer({ items: [], nextCursor: null });
    page = pageLink(await list(page), 'صفحه قبل');
    expect(page).toMatchObject({ ...first, cursor });
  }
  answer({ items: [], nextCursor: null });
  const oldest = await list(page);
  expect(oldest).not.toContain('صفحه قبل');
  expect(pageLink(oldest, 'از ابتدای فهرست')).toEqual(first);
  expect(gateway.mock.calls.every(([url]) => !String(url).includes('history'))).toBe(true);
  expectScopedReads(gateway.mock.calls, buyer);
});

it('drops the oldest large cursors before exceeding the sealed history budget', async () => {
  const first = { view: 'aggregations', ctx: pageContext(buyer) };
  let page: Record<string, string> = first;
  const latest = 'ب'.repeat(512);
  for (const cursor of ['الف'.repeat(170), latest, 'opaque/fourth']) {
    answer({ items: [], nextCursor: cursor });
    page = pageLink(await list(page), 'صفحه بعد');
    expect(page.history!.length).toBeLessThanOrEqual(2304);
  }
  answer({ items: [], nextCursor: null });
  const previous = pageLink(await list(page), 'صفحه قبل');
  expect(previous.cursor).toBe(latest);
  answer({ items: [], nextCursor: null });
  const oldest = await list(previous);
  expect(oldest).not.toContain('صفحه قبل');
  expect(pageLink(oldest, 'از ابتدای فهرست')).toEqual(first);
  expectScopedReads(gateway.mock.calls, buyer);
});

it('pages the signed OPEN queue through the gateway before applying the page limit', async () => {
  const query = { view: 'aggregations', status: 'OPEN', ctx: pageContext(buyer) };
  const open = Array.from({ length: 21 }, (_, index) => ({
    ...windowRecord,
    id: 'AGG-' + (30 - index),
  }));
  const rows = [
    { ...issued, id: 'AGG-31' },
    ...open.slice(0, 20),
    { ...issued, id: 'AGG-10Z' },
    ...open.slice(20),
  ];
  gateway.mockImplementation(async (input: URL) => {
    const url = new URL(input);
    const limit = Number(url.searchParams.get('limit'));
    const status = url.searchParams.get('status');
    const cursor = url.searchParams.get('cursor');
    const matches = rows.filter(
      (row) => (!status || row.status === status) && (!cursor || row.id < cursor),
    );
    const items = matches.slice(0, limit);
    return Response.json({ items, nextCursor: matches.length > limit ? items.at(-1)?.id : null });
  });
  const ids = (html: string): string[] =>
    [...html.matchAll(/href="\/procurement\/discovery\/aggregations\/(AGG-[A-Z0-9]+)\?/g)].map(
      (match) => match[1]!,
    );
  const first = await list(query);
  expect(ids(first)).toEqual(open.slice(0, 20).map((row) => row.id));
  const params = pageLink(first, 'صفحه بعد');
  expect(params).toEqual({ ...query, cursor: 'AGG-11', history: expect.any(String) });
  const last = await list(params);
  expect(ids(last)).toEqual(['AGG-10']);
  expect(linkQuery(first, '/procurement/discovery/aggregations/AGG-30')).toEqual({
    status: 'OPEN',
    ctx: query.ctx,
  });
  expect(last).not.toContain('صفحه بعد');
  expect(pageLink(last, 'صفحه قبل')).toEqual(query);
  expect(first + last).not.toContain(issued.rfqId);
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
    'http://gateway.test:3000/v1/aggregations?limit=20&status=OPEN',
    'http://gateway.test:3000/v1/aggregations?limit=20&status=OPEN&cursor=AGG-11',
  ]);
  for (const [, init] of gateway.mock.calls) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'manual' });
    const headers = new Headers(init.headers);
    expect(headers.get('x-organization-id')).toBe(buyer.organizationId);
    expect(headers.has('authorization')).toBe(true);
  }
});

it.each([
  { reason: 'wrong status', row: issued },
  {
    reason: 'wrong organization',
    row: { ...windowRecord, organizationId: supplier.organizationId },
  },
])('withholds the OPEN list and cursor for a row with $reason', async ({ row }) => {
  answer({ items: [{ ...windowRecord, id: 'AGG-2' }, row], nextCursor: 'private-cursor' });
  const html = await list({ view: 'aggregations', ctx: pageContext(buyer), status: 'OPEN' });
  expect(html).toContain('فهرست خوانده نشد');
  expect(html).not.toMatch(/product-marker|AGG-1|AGG-2|RFQ-1|private-cursor/);
});

it.each([
  { view: 'aggregations', status: 'PUBLISHED' },
  { view: 'aggregations', status: ['OPEN', 'OPEN'] },
  { view: 'buyer', status: 'OPEN' },
])('rejects invalid $view filters ($status) before a read', async (filter) => {
  await expect(list({ ...filter, ctx: pageContext(buyer) })).rejects.toThrow('not found');
  expect(gateway).not.toHaveBeenCalled();
});

it('preserves the tagged OPEN page at the discovery login redirect', async () => {
  session.mockResolvedValueOnce(null);
  const ctx = pageContext(buyer);
  await expect(
    list({ view: 'aggregations', status: 'OPEN', cursor: 'AGG-11', ctx }),
  ).rejects.toThrow(
    '/login?returnTo=' +
      encodeURIComponent(
        '/procurement/discovery?view=aggregations&status=OPEN&cursor=AGG-11&ctx=' + ctx,
      ),
  );
  expect(gateway).not.toHaveBeenCalled();
});

const demand = {
  id: 'DMR-1',
  organizationId: buyer.organizationId,
  aggregationId: windowRecord.id,
  productId: 'demand-product',
  quantity: 2,
  status: 'SUBMITTED',
  submittedAt: windowRecord.openedAt,
  withdrawnAt: null,
  withdrawReason: null,
  note: null,
  version: 1,
};

it.each(['OPEN', undefined])(
  'returns to aggregation page three after paging member demands (status %s)',
  async (status) => {
    const ctx = pageContext(buyer);
    const path = '/procurement/discovery';
    const windowPath = path + '/aggregations/' + windowRecord.id;
    const filter = status ? { status } : {};
    const secondCursor = 'AGG-3+&cursor=other#test';
    const listCursor = 'AGG-2?cursor=more&status=other';
    const queue = { view: 'aggregations', ...filter, ctx };
    answer({ items: [{ ...windowRecord, id: 'AGG-3' }], nextCursor: secondCursor });
    const middle = pageLink(await list(queue), 'صفحه بعد');
    answer({ items: [{ ...windowRecord, id: 'AGG-2' }], nextCursor: listCursor });
    const origin = pageLink(await list(middle), 'صفحه بعد');
    expect(origin).toEqual({ ...queue, cursor: listCursor, history: expect.any(String) });
    const row = { ...demand, id: 'DMD-2', productId: windowRecord.productId, note: 'private-note' };
    const page = { items: [windowRecord], nextCursor: null };
    answer(page);
    const selected = linkQuery(await list(origin), windowPath);
    expect(selected).toEqual({ ctx, ...filter, listCursor, history: origin.history });

    answer(windowRecord);
    const html = await aggregation({
      ...selected,
      returnTo: '//foreign.test',
      note: 'private-note',
    });
    expect(html).not.toMatch(/foreign\.test|private-note|sealed-marker/);
    expect(linkQuery(html, path)).toEqual(origin);
    const start = linkQuery(html, windowPath);
    expect(start).toEqual({ ...selected, contributions: '1' });

    answer(windowRecord);
    answer({ items: [row], nextCursor: row.id });
    const first = await aggregation(start);
    expect(first).toContain(row.id);
    const next = linkQuery(first, windowPath);
    expect(next).toEqual({ ...start, cursor: row.id });
    answer(windowRecord);
    answer({ items: [{ ...row, id: 'DMD-1' }], nextCursor: null });
    const second = await aggregation(next);
    expect(second).toContain('DMD-1');
    expect(first + second).not.toMatch(/private-note|sealed-marker/);
    expect(linkQuery(second, windowPath)).toEqual(start);
    const back = linkQuery(second, path);
    expect(back).toEqual(origin);
    answer(page);
    const restored = await list(back);
    expect(linkQuery(restored, windowPath)).toEqual(selected);
    const previous = pageLink(restored, 'صفحه قبل');
    expect(previous).toEqual({ ...queue, cursor: secondCursor, history: expect.any(String) });
    answer({ items: [], nextCursor: listCursor });
    expect(pageLink(await list(previous), 'صفحه قبل')).toEqual(queue);
    const queueUrl =
      'http://gateway.test:3000/v1/aggregations?limit=20' + (status ? '&status=OPEN' : '');
    const pageUrl = queueUrl + '&cursor=' + encodeURIComponent(listCursor);
    const middleUrl = queueUrl + '&cursor=' + encodeURIComponent(secondCursor);
    const windowUrl = 'http://gateway.test:3000/v1/aggregations/AGG-1';
    const members = 'http://gateway.test:3000/v1/demand-requests?limit=20&aggregationId=AGG-1';
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      queueUrl,
      middleUrl,
      pageUrl,
      windowUrl,
      windowUrl,
      members,
      windowUrl,
      members + '&cursor=DMD-2',
      pageUrl,
      middleUrl,
    ]);
    expectScopedReads(gateway.mock.calls, buyer);
  },
);

it('keeps only the grouped list cursor through issued RFQ detail and buyer review', async () => {
  const ctx = pageContext(buyer);
  const path = '/procurement/discovery';
  const listCursor = 'AGG-2+&review=1#test';
  answer(issued);
  answer({ items: [], nextCursor: null });
  const windowHtml = await aggregation({
    ctx,
    listCursor,
    contributions: '1',
    cursor: 'DMD-2',
  });
  const selected = linkQuery(windowHtml, path + '/' + rfq.id);
  expect(selected).toEqual({ side: 'BUYER', from: 'aggregations', cursor: listCursor, ctx });
  answer(rfq);
  const html = await detail({ ...selected, returnTo: '//foreign.test', note: 'private-note' });
  expect(html).not.toMatch(/foreign\.test|private-note|sealed-marker|DMD-2/);
  const review = linkQuery(html, path + '/' + rfq.id);
  expect(review).toEqual({ ...selected, review: '1' });
  expect(gateway).toHaveBeenCalledTimes(3);
  answer(rfq);
  answer({ rfqId: rfq.id, count: 0, opened: false, items: [] });
  const reviewed = await detail(review);
  expect(linkQuery(reviewed, path)).toEqual({ view: 'aggregations', cursor: listCursor, ctx });
  expect(gateway).toHaveBeenCalledTimes(5);
});

it('discards untagged list and member state on a bare window read', async () => {
  answer(windowRecord);
  const html = await aggregation({
    status: 'OPEN',
    listCursor: 'AGG-2',
    contributions: '1',
    cursor: 'DMD-2',
  });
  expect(linkQuery(html, '/procurement/discovery')).toEqual({
    view: 'aggregations',
    ctx: pageContext(buyer),
  });
  expect(html).not.toMatch(/AGG-2|DMD-2/);
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each([
  { ctx: '' },
  { ctx: 'malformed' },
  { status: 'PUBLISHED' },
  { status: ['OPEN', 'OPEN'] },
  { listCursor: ['one', 'two'] },
  { listCursor: '   ' },
  { listCursor: 'x'.repeat(513) },
  { cursor: ['one', 'two'] },
  { contributions: ['1', '1'] },
  { contributions: undefined, cursor: 'DMD-1' },
])('rejects invalid window navigation (%#) before any buyer read', async (invalid) => {
  await expect(
    aggregation({
      ctx: pageContext(buyer),
      status: 'OPEN',
      listCursor: 'AGG-2',
      contributions: '1',
      ...invalid,
    }),
  ).rejects.toThrow('not found');
  expect(gateway).not.toHaveBeenCalled();
});

it('rejects a saved member page after an organization or role switch before reading buyer data', async () => {
  const saved = {
    ctx: pageContext(buyer),
    status: 'OPEN',
    listCursor: 'AGG-2',
    contributions: '1',
    cursor: 'DMD-2',
  };
  for (const actor of [member('ORG-B', 'PROCUREMENT_USER'), member('ORG-A', 'SUPPLIER')]) {
    session.mockResolvedValueOnce(actor);
    await expect(aggregation(saved)).rejects.toThrow('not found');
  }
  expect(gateway).not.toHaveBeenCalled();
});

const renderDemand = (productId: string): Promise<string> => {
  answer(demand);
  answer({
    ...windowRecord,
    productId,
    totalQuantity: 125,
    status: 'RFQ_ISSUED',
    closedAt: rfq.issuedAt,
    rfqId: rfq.id,
  });
  return DemandPage({
    params: Promise.resolve({ id: demand.id }),
    searchParams: Promise.resolve({}),
  }).then(renderToStaticMarkup);
};

async function expectDemandDenial(): Promise<void> {
  await expect(DemandsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('not found');
  await expect(
    DemandPage({ params: Promise.resolve({ id: demand.id }), searchParams: Promise.resolve({}) }),
  ).rejects.toThrow('not found');
  expect(gateway).not.toHaveBeenCalled();
  expect(unresolved.readUnresolved).not.toHaveBeenCalled();
}

it.each([
  ['unrelated', member('ORG-A', 'FLEET_MANAGER')],
  ['oversight', member('ORG-A', 'AUDITOR', 'PROCUREMENT_USER', 'SUPPLIER')],
  ['platform with issuer grants', platformMember('ORGANIZATION_ADMIN', 'SUPPLIER')],
  ['platform with reader grants', platformMember('PROCUREMENT_USER', 'SUPPLIER')],
  ['lost membership', { ...buyer, organizationId: 'ORG-B' }],
  ['unresolved', { ...buyer, accessToken: 'invalid' }],
  ['unpinned', { ...buyer, organizationId: null, accessToken: actingAccessToken(null) }],
] as const)('rejects %s access before any discovery read', async (_label, actor) => {
  session.mockResolvedValue(actor);
  await expectDemandDenial();
  await expect(list()).rejects.toThrow('not found');
  await expect(list({ view: 'buyer' })).rejects.toThrow('not found');
  await expect(detail()).rejects.toThrow('not found');
  await expect(aggregation()).rejects.toThrow('not found');
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  [buyer, 'supplier', 'SUPPLIER'],
  [supplier, 'buyer', 'BUYER'],
  [member('ORG-A', 'PROCUREMENT_USER', 'SYSTEM_ADMIN'), 'supplier', 'SUPPLIER'],
  [member('ORG-B', 'SUPPLIER', 'SYSTEM_ADMIN'), 'buyer', 'BUYER'],
] as const)(
  'rejects the opposite side before list or detail reads (case %#)',
  async (actor, view, side) => {
    session.mockResolvedValue(actor);
    for (const tag of [{}, { ctx: pageContext(actor) }]) {
      await expect(list({ ...tag, view })).rejects.toThrow('not found');
      await expect(detail({ ...tag, side })).rejects.toThrow('not found');
    }
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('refuses supplier-only window reads, including an explicit tab', async () => {
  session.mockResolvedValue(supplier);
  await expect(list({ view: 'aggregations', ctx: pageContext(supplier) })).rejects.toThrow(
    'not found',
  );
  await expect(aggregation()).rejects.toThrow('not found');
  expect(gateway).not.toHaveBeenCalled();
});

it('rejects ambiguous targets without falling through to a default read', async () => {
  const ctx = pageContext(buyer);
  await expect(list({ view: ['buyer', 'supplier'], ctx })).rejects.toThrow('not found');
  await expect(detail({ side: ['BUYER', 'SUPPLIER'], ctx })).rejects.toThrow('not found');
  expect(gateway).not.toHaveBeenCalled();
});

it('replaces all default grants and excludes oversight and platform roles before reads', async () => {
  mockDemandRoles = 'FLEET_MANAGER';
  process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'OPERATOR';
  process.env.WEB_PROCUREMENT_SUPPLIER_ROLES = 'WORKSHOP';
  for (const actor of [
    buyer,
    supplier,
    member('ORG-A', 'ORGANIZATION_ADMIN'),
    member('ORG-A', 'FLEET_MANAGER', 'OPERATOR', 'WORKSHOP', 'AUDITOR'),
    platformMember('FLEET_MANAGER', 'OPERATOR', 'WORKSHOP'),
  ]) {
    session.mockResolvedValue(actor);
    await expect(list()).rejects.toThrow('not found');
    await expect(detail()).rejects.toThrow('not found');
    await expect(aggregation()).rejects.toThrow('not found');
  }
  expect(gateway).not.toHaveBeenCalled();
});

it('keeps a configured issuer without a demand grant on the buyer side and hides source windows', async () => {
  mockDemandRoles = 'FLEET_MANAGER';
  process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = ' DRIVER, OPERATOR ';
  session.mockResolvedValue(member('ORG-A', 'OPERATOR'));
  answer({ items: [rfq], nextCursor: null });
  const html = await list();
  expect(html).toContain('view=buyer');
  expect(html).not.toMatch(/view=aggregations|view=supplier|AGG-1|بازگشت به نیازها/);
  answer(rfq);
  expect(await detail()).not.toContain('AGG-1');
  await expect(aggregation()).rejects.toThrow('not found');
  expect(gateway).toHaveBeenCalledTimes(2);
});

it('drops a grouped return after losing the demand grant while retaining buyer access', async () => {
  mockDemandRoles = 'FLEET_MANAGER';
  process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'OPERATOR';
  const issuer = member('ORG-A', 'OPERATOR');
  session.mockResolvedValue(issuer);
  const ctx = pageContext(issuer);
  answer(rfq);
  const html = await detail({ ctx, side: 'BUYER', from: 'aggregations', cursor: 'AGG-2' });
  expect(linkQuery(html, '/procurement/discovery')).toEqual({ view: 'buyer', ctx });
  expect(html).not.toMatch(/AGG-1|AGG-2|from=aggregations|sealed-marker/);
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('never restores a grouped return on supplier detail even with a demand grant', async () => {
  const actor = member('ORG-B', 'PROCUREMENT_USER', 'SUPPLIER');
  session.mockResolvedValue(actor);
  const ctx = pageContext(actor);
  answer(rfq);
  answerNoQuotation();
  const html = await detail({ ctx, side: 'SUPPLIER', from: 'aggregations', cursor: 'AGG-2' });
  expect(linkQuery(html, '/procurement/discovery')).toEqual({ view: 'supplier', ctx });
  expect(html).not.toMatch(/AGG-1|AGG-2|from=aggregations|sealed-marker/);
  expectSupplierDetailReads(0, actor);
});

it('keeps windows and supplier access but excludes suppliers from RFQ buyer views', async () => {
  const both = member('ORG-B', 'PROCUREMENT_USER', 'SUPPLIER');
  session.mockResolvedValue(both);
  answer({ items: [], nextCursor: null });
  const html = await list();
  for (const view of ['aggregations', 'supplier']) expect(html).toContain('view=' + view);
  expect(html).not.toContain('view=buyer');
  expect(String(gateway.mock.calls[0]?.[0])).toMatch(/aggregations\?limit=20$/);
  answer(rfq);
  expect(await detail()).toContain('view=supplier');
  gateway.mockClear();
  await expect(detail({ side: 'BUYER', ctx: pageContext(both) })).rejects.toThrow('not found');
  expect(gateway).not.toHaveBeenCalled();
});

const invalidProfiles = [
  { modules: undefined },
  { modules: ['parts'] },
  { modules: ['rfq'] },
  { modules: ['procurement', true] },
];

it.each(invalidProfiles)('closes window routes without procurement (%j)', async ({ modules }) => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules });
  await expect(list()).rejects.toThrow('not found');
  await expect(list({ view: 'aggregations' })).rejects.toThrow('not found');
  await expect(aggregation()).rejects.toThrow('not found');
  expect(gateway).not.toHaveBeenCalled();
  await expectDemandDenial();
});

it.each(profiles.duplicateKeys)(
  'closes discovery routes for duplicate key case %#',
  async (raw) => {
    process.env.RASTA_PROVINCE_PROFILE = raw;
    session.mockResolvedValue(buyer);
    await expect(list()).rejects.toThrow('not found');
    await expect(detail()).rejects.toThrow('not found');
    await expect(aggregation()).rejects.toThrow('not found');
    await expectDemandDenial();
  },
);

it('rejects demand routes before login for a malformed profile', async () => {
  process.env.RASTA_PROVINCE_PROFILE = '{';
  session.mockResolvedValue(null);
  await expectDemandDenial();
  expect(session).not.toHaveBeenCalled();
});

it('rejects demand routes after revocation at the pin despite issuer and other tenant grants', async () => {
  mockDemandRoles = 'FLEET_MANAGER';
  session.mockResolvedValue({
    ...buyer,
    accessToken: actingAccessToken('ORG-B', ['FLEET_MANAGER'], {
      org_ids: ['ORG-A', 'ORG-B'],
      org_roles: ['ORG-A:ORGANIZATION_ADMIN', 'ORG-B:FLEET_MANAGER'],
    }),
  });
  await expectDemandDenial();
});

it.each([
  [procurementProfile, 'خریدهای تجمیعی', undefined],
  [procurementProfile, 'خریدهای تجمیعی', 'لنت'],
  [rfqProfile, 'خریدهای تجمیعی و استعلام‌ها', 'لنت'],
] as const)(
  'renders manual demand entry and discovery without catalogue access for %s (%s, q=%s)',
  async (profile, label, q) => {
    mockDemandRoles = 'FLEET_MANAGER';
    const actor = member('ORG-A', 'FLEET_MANAGER');
    session.mockResolvedValue(actor);
    startDeployment(profile);
    jest.mocked(unresolved.readUnresolved).mockResolvedValueOnce({ kind: 'NONE' });
    answer({ items: [], nextCursor: null });
    const searchParams = Promise.resolve({ ctx: pageContext(actor), q });
    const html = renderToStaticMarkup(await DemandsPage({ searchParams }));
    expect(html).toContain('href="/procurement/discovery"');
    expect(html).toContain('>' + label + '</a>');
    expect(html).toContain('name="productId"');
    expect(unresolved.readUnresolved).toHaveBeenCalledTimes(1);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(String(gateway.mock.calls[0]?.[0])).toContain('/v1/demand-requests');
    expect(searchCatalogueChoices).not.toHaveBeenCalled();
    expect(html).not.toContain('type="search"');
    expect(html).not.toContain('جست‌وجو در بازار');
  },
);

describe('aggregation-only profile', () => {
  const hidden =
    /view=buyer|view=supplier|استعلام‌های سازمان|دعوت‌های تأمین‌کننده|مشاهده استعلام|صفحه استعلام|RFQ-1/;
  beforeEach(() => {
    startDeployment(procurementProfile);
  });

  it('does not fall back to windows for a supplier without a demand grant', async () => {
    session.mockResolvedValue(supplier);
    await expect(list()).rejects.toThrow('not found');
    await expect(list({ view: 'aggregations' })).rejects.toThrow('not found');
    await expect(aggregation()).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
  });

  it('lands on aggregations for a bare buyer URL', async () => {
    answer({ items: [], nextCursor: null });
    const html = await list();
    expect(html).toContain('خریدهای تجمیعی');
    expect(html).not.toMatch(hidden);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(String(gateway.mock.calls[0]?.[0])).toMatch(/\/v1\/aggregations\?limit=20$/);
  });

  it.each(['buyer', 'supplier'])('rejects explicit %s requests even before login', async (view) => {
    const actor = view === 'buyer' ? buyer : supplier;
    session.mockClear();
    session.mockResolvedValue(actor);
    const ctx = pageContext(actor);
    await expect(list({ view, ctx, cursor: 'next' })).rejects.toThrow('not found');
    await expect(list({ view })).rejects.toThrow('not found');
    await expect(detail({ side: view.toUpperCase(), ctx })).rejects.toThrow('not found');
    await expect(detail()).rejects.toThrow('not found');
    session.mockResolvedValue(null);
    await expect(list({ view, ctx })).rejects.toThrow('not found');
    await expect(detail()).rejects.toThrow('not found');
    expect(session).not.toHaveBeenCalled();
    expect(gateway).not.toHaveBeenCalled();
  });

  it('keeps scoped pagination and issued windows accessible to configured demand readers without disclosing linked RFQs', async () => {
    mockDemandRoles = 'FLEET_MANAGER';
    const reader = member('ORG-A', 'FLEET_MANAGER');
    session.mockResolvedValue(reader);
    const ctx = pageContext(reader);
    answer({ items: [issued], nextCursor: 'next' });
    const html = await list({ view: 'aggregations', ctx, cursor: 'current' });
    expect(String(gateway.mock.calls[0]?.[0])).toMatch(
      /\/v1\/aggregations\?limit=20&cursor=current$/,
    );
    expect(pageLink(html, 'صفحه بعد')).toEqual({
      view: 'aggregations',
      cursor: 'next',
      history: expect.any(String),
      ctx,
    });
    expect(html).toContain('/procurement/discovery/aggregations/AGG-1');
    answer(issued);
    for (const page of [html, await aggregation(), await renderDemand(demand.productId)]) {
      expect(page).toContain('استعلام صادرشده');
      expect(page).not.toMatch(hidden);
    }
    expect(gateway).toHaveBeenCalledTimes(4);
  });

  it('drops another tenant’s filter and cursor and rejects its window', async () => {
    answer({ items: [{ ...issued, organizationId: supplier.organizationId }], nextCursor: null });
    const html = await list({
      view: 'aggregations',
      ctx: pageContext(supplier),
      status: 'OPEN',
      cursor: 'foreign',
    });
    expect(String(gateway.mock.calls[0]?.[0])).toMatch(/\/v1\/aggregations\?limit=20$/);
    expect(html).toContain('فهرست خوانده نشد');
    expect(html).not.toMatch(/foreign|product-marker|AGG-1|RFQ-1/);
  });
});

it.each(invalidProfiles)(
  'denies RFQ reads without valid server modules (%j)',
  async ({ modules }) => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules });
    await expect(detail()).rejects.toThrow('not found');
    await expect(list({ view: 'buyer', ctx: pageContext(buyer) })).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('shows quantities, settings and the RFQ link only for the demand’s own product', async () => {
  const mismatch = await renderDemand(windowRecord.productId);
  expect(mismatch).toContain(demand.productId);
  expect(mismatch).toContain('پنجره تجمیع یافت نشد');
  expect(mismatch).not.toMatch(/product-marker|۱۲۵|آستانه|نسخه تنظیمات|مشاهده استعلام|RFQ-1/);

  const match = await renderDemand(demand.productId);
  expect(match).toContain('جمع مقدار نیازهای زنده</dt><dd>۱۲۵');
  expect(match).toContain('نسخه تنظیمات هنگام آغاز</dt><dd>۷');
  expect(match).toContain('/procurement/discovery/RFQ-1');
});

it('withholds the RFQ link for a different window of the same buyer', async () => {
  answer({ ...issued, id: 'AGG-2' });
  const html = await aggregation();
  expect(html).toContain('پنجره تجمیع یافت نشد');
  expect(html).not.toMatch(/product-marker|RFQ-1|AGG-2/);
});

it('preserves a valid window target through login without reading it anonymously', async () => {
  session.mockResolvedValue(null);
  const path = '/procurement/discovery/aggregations/AGG-1';
  await expect(aggregation()).rejects.toThrow('/login?returnTo=' + encodeURIComponent(path));
  expect(gateway).not.toHaveBeenCalled();
});

it('keeps invalid resource targets out of both login return paths', async () => {
  session.mockResolvedValue(null);
  const params = Promise.resolve({ id: '..' });
  const target = new Error('/login?returnTo=' + encodeURIComponent('/procurement/discovery'));
  await expect(RfqPage({ params, searchParams: Promise.resolve({}) })).rejects.toThrow(target);
  await expect(AggregationPage({ params })).rejects.toThrow(target);
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  { status: 'OPEN', rfqId: rfq.id },
  { status: 'RFQ_ISSUED', rfqId: null },
  { status: 'RFQ_ISSUED', rfqId: 'AGG-2' },
])('rejects inconsistent window links in list and detail for %j', async (fields) => {
  const invalid = { ...(fields.status === 'OPEN' ? windowRecord : issued), ...fields };
  answer(invalid);
  const html = await aggregation();
  expect(html).toContain('پنجره تجمیع خوانده نشد');
  expect(html).not.toMatch(/product-marker|مشاهده استعلام/);
  answer({ items: [invalid], nextCursor: null });
  expect(await list()).toContain('فهرست خوانده نشد');
});

it.each([
  { organizationId: ' ' },
  { organizationId: 'ORG-B ' },
  { cancelReason: null },
  { invitedSupplierOrganizationIds: [] },
])(
  'withholds a malformed or buyer-only supplier projection %j including the entire mixed page',
  async (fields) => {
    session.mockResolvedValue(supplier);
    const invalid = { ...rfq, ...fields };
    answer(invalid);
    const html = await detail();
    expect(html).not.toMatch(/product-marker|sealed-marker|AGG-1/);
    answer({ items: [{ ...rfq, id: 'RFQ-2' }, invalid], nextCursor: 'private-cursor' });
    const page = await list();
    expect(page).toContain('فهرست خوانده نشد');
    expect(page).not.toMatch(/product-marker|sealed-marker|AGG-1|private-cursor/);
  },
);

it('connects the buyer list, window and RFQ in both directions with fresh scoped reads', async () => {
  const source = '/procurement/discovery/aggregations/AGG-1';
  const ctx = pageContext(buyer);
  answer({ items: [issued], nextCursor: 'next' });
  const windows = await list();
  expect(windows).toContain(source);
  expect(pageLink(windows, 'صفحه بعد')).toEqual({
    view: 'aggregations',
    cursor: 'next',
    history: expect.any(String),
    ctx,
  });
  answer(issued);
  const html = await aggregation();
  expect(String(gateway.mock.calls[1]?.[0])).toMatch(/\/v1\/aggregations\/AGG-1$/);
  expect(html).toContain('/procurement/discovery/RFQ-1?side=BUYER&amp;ctx=' + ctx);
  expect(html).toContain('استعلام صادرشده');
  answer(rfq);
  expect(await detail()).toContain(source);
  answer({ items: [rfq], nextCursor: null });
  expect(await list({ view: 'buyer', ctx })).toContain(source);
  expect(gateway).toHaveBeenCalledTimes(4);
});

it('shows the saved window, extensions and remaining quantity without promoting an open window', async () => {
  answer(windowRecord);
  const html = await aggregation();
  for (const value of [
    'product-marker',
    'پنجره باز',
    'تمدید پنجره',
    '۱۴۰۵/۰۹/۲۳',
    '۱۴۰۵/۰۹/۲۵',
    'آستانه</dt><dd>۵',
    'شمار تمدیدها</dt><dd>۱',
    'نسخه تنظیمات هنگام آغاز</dt><dd>۷',
    'باقی‌مانده تا آستانه</dt><dd>۲',
  ]) {
    expect(html).toContain(value);
  }
  answer({ ...windowRecord, totalQuantity: 5 });
  const reached = await aggregation();
  expect(reached).toContain('باقی‌مانده تا آستانه</dt><dd>۰');
  expect(reached).not.toContain('آماده استعلام');
  expect(reached).not.toContain('مشاهده استعلام');
});

it('groups large quantities and the remaining threshold consistently', async () => {
  answer({
    ...windowRecord,
    totalQuantity: 1234,
    setting: { ...windowRecord.setting, minQuantity: 10000 },
  });
  const html = await aggregation();
  expect(html).toContain('به وقت تهران');
  expect(html).toContain('۱٬۲۳۴');
  expect(html).toContain('آستانه</dt><dd>۱۰٬۰۰۰');
  expect(html).toContain('باقی‌مانده تا آستانه</dt><dd>۸٬۷۶۶');
});

it.each([
  ['READY', 'EXTEND', 'آماده استعلام'],
  ['LAPSED', 'CLOSE', 'منقضی‌شده'],
  ['REFERRED', 'REFER', 'ارجاع‌شده'],
  ['CANCELLED', 'EXTEND', 'لغوشده'],
])(
  'renders %s from the service without inventing an RFQ',
  async (status, shortfallPolicy, label) => {
    answer({
      ...windowRecord,
      status,
      closedAt: windowRecord.closesAt,
      totalQuantity: shortfallPolicy === 'EXTEND' ? 5 : 3,
      extensionCount: shortfallPolicy === 'EXTEND' ? 1 : 0,
      setting: {
        windowHours: shortfallPolicy === 'EXTEND' ? 24 : 48,
        minQuantity: 5,
        shortfallPolicy,
        settingVersion: null,
      },
      cancelledAt: status === 'CANCELLED' ? rfq.quotationClosingAt : null,
      cancelReason: status === 'CANCELLED' ? 'synthetic-reason' : null,
    });
    const html = await aggregation();
    expect(html).toContain(label);
    expect(html).toContain('پیش‌فرض سامانه');
    expect(html).not.toContain('مشاهده استعلام');
    expect(html).not.toContain('مقدار باقی‌مانده');
  },
);

it('does not imply readiness for an empty window with zero threshold', async () => {
  answer({
    ...windowRecord,
    status: 'LAPSED',
    demandCount: 0,
    totalQuantity: 0,
    closedAt: windowRecord.closesAt,
    extensionCount: 0,
    setting: { ...windowRecord.setting, windowHours: 48, minQuantity: 0 },
  });
  const html = await aggregation();
  expect(html).toContain('منقضی‌شده');
  expect(html).not.toContain('آماده استعلام');
});

it.each([
  [403, 'برای نقش شما مجاز نیست'],
  [404, 'پنجره تجمیع یافت نشد'],
  [503, 'پنجره تجمیع خوانده نشد'],
])('preserves the service refusal when aggregation answers %i', async (code, message) => {
  answer(windowRecord, code);
  const html = await aggregation();
  expect(html).toContain(message);
  expect(html).not.toContain('product-marker');
});

it('hides foreign records and distinguishes malformed settings from absence', async () => {
  answer({ ...windowRecord, organizationId: 'ORG-B' });
  expect(await aggregation()).toContain('پنجره تجمیع یافت نشد');
  answer({ ...windowRecord, setting: { ...windowRecord.setting, minQuantity: -1 } });
  expect(await aggregation()).toContain('پنجره تجمیع خوانده نشد');
  expect(renderToStaticMarkup(<Loading />)).toContain('aria-busy="true"');
});

it('shows published criteria and the precise exclusive deadline to the invitee without bid data', async () => {
  session.mockResolvedValueOnce(supplier);
  answer({
    ...rfq,
    quotationClosingAt: '2026-12-20T08:00:15.045Z',
    totalQuantity: 1234567,
    criteria: [
      { ...rfq.criteria[0], weightBp: 7525, maxScore: 1000000, answer: 'answer-marker' },
      { code: 'SPEC', label: 'انطباق', weightBp: 2475, scoringMethod: 'PASS_FAIL', maxScore: 1 },
    ],
  });
  answerNoQuotation();
  const html = await detail();
  for (const text of [
    'منتشرشده',
    'کیفیت کالا',
    '<bdi dir="ltr">۷۵٫۲۵٪</bdi>',
    '۱٬۰۰۰٬۰۰۰',
    '۱٬۲۳۴٬۵۶۷',
    'بازگشت به دعوت‌های تأمین‌کننده',
    'قبول یا رد',
    '۱۱:۳۰:۱۵.۰۴۵',
    '2026-12-20T08:00:15.045Z',
  ]) {
    expect(html).toContain(text);
  }
  expect(html).not.toMatch(/sealed-marker|answer-marker|AGG-1|زمان بسته شدن|زمان لغو/);
  expectSupplierDetailReads(0);
});

it('shows recorded closure and cancellation separately without disclosing buyer prose or invitees', async () => {
  answer({
    ...rfq,
    status: 'CANCELLED',
    version: 3,
    closedAt: rfq.quotationClosingAt,
    cancelledAt: '2026-12-21T08:00:00.000Z',
    cancelReason: 'private-marker',
    invitedSupplierOrganizationIds: ['invitee-marker'],
  });
  const html = await detail();
  expect(html).toContain('زمان بسته شدن');
  expect(html).toContain('زمان لغو');
  expect(html).not.toMatch(/private-marker|invitee-marker|sealed-marker/);
});

it.each([403, 503])(
  'shows RFQ detail refusal or unavailability on %i with no leaked payload',
  async (status) => {
    answer(rfq, status);
    const html = await detail();
    expect(html).toContain(status === 403 ? 'این استعلام برای نقش شما' : 'استعلام خوانده نشد');
    expect(html).not.toMatch(/product-marker|sealed-marker|AGG-1/);
  },
);

describe('READY aggregation cancellation', () => {
  function asIssuer(subject: string, userId: string): WebSession {
    return {
      ...buyer,
      subject,
      accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER'], {
        sub: subject,
        rasta_uid: userId,
      }),
    };
  }
  const issuer = asIssuer('user', 'USR_1');
  const ready: AggregationRecord = {
    ...issued,
    organizationId: 'ORG-A',
    status: 'READY',
    rfqId: null,
    setting: { ...windowRecord.setting, shortfallPolicy: 'EXTEND' },
  };
  const reason = 'synthetic-reason';
  const receipt: AggregationRecord = {
    ...ready,
    version: ready.version + 1,
    status: 'CANCELLED',
    cancelReason: reason,
    cancelledAt: '2026-12-17T08:00:00.000Z',
  };
  beforeEach(() => {
    session.mockResolvedValue(issuer);
    startDeployment(procurementProfile);
    process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'PROCUREMENT_USER';
  });

  function form(row = ready, now?: number, actor = issuer): FormData {
    const fields = mintAggregationCancel(actor, row, now);
    if (!fields) throw new Error('Missing cancellation baseline');
    const data = new FormData();
    data.set(BASELINE_FIELD, fields.baseline);
    data.set(CSRF_FIELD, fields.csrfToken);
    data.set('reason', '  ' + reason + ' ');
    return data;
  }

  const command = {
    userId: 'USR_1',
    subject: issuer.subject,
    organizationId: ready.organizationId,
    id: ready.id,
    expectedVersion: ready.version,
    reason,
  };

  function signedCancellation(
    view: typeof issued | AggregationRecord,
    submissionId: string,
    binding = command,
    credential = issuer.accessToken,
  ) {
    const key = createHmac('sha256', credential)
      .update('aggregation-cancellation-receipt:v1')
      .digest();
    const tuple = [
      binding.userId,
      binding.subject,
      binding.organizationId,
      submissionId,
      binding.id,
      binding.expectedVersion,
      binding.reason,
      view.id,
      view.productId,
      view.status,
      view.openedAt,
      view.closesAt,
      view.totalQuantity,
      view.demandCount,
      view.extensionCount,
      view.setting.windowHours,
      view.setting.minQuantity,
      view.setting.shortfallPolicy,
      view.setting.settingVersion,
      view.closedAt,
      view.cancelledAt,
      view.cancelReason,
      view.rfqId,
      view.version,
    ];
    return {
      ...view,
      receiptTag: createHmac('sha256', key).update(JSON.stringify(tuple)).digest('hex'),
    };
  }

  function submissionKey(init?: RequestInit): string {
    const key = new Headers(init?.headers).get('idempotency-key');
    if (!key) throw new Error('Missing idempotency key');
    return key;
  }

  function answerCancellation(
    view: typeof issued | AggregationRecord,
    binding = command,
    credential = issuer.accessToken,
  ): void {
    gateway.mockImplementationOnce(async (_url: unknown, init: RequestInit) => {
      return Response.json(signedCancellation(view, submissionKey(init), binding, credential));
    });
  }

  it('matches the service cancellation receipt vector', () => {
    expect(signedCancellation(receipt, 'sub-key-0001').receiptTag).toBe(
      '8eb052753d278adfa7fde0089c5f2203802a8203469d72c353bb8940f0af5c31',
    );
  });

  it('accepts a captured response only for its original issuer and submission', async () => {
    const post = form();
    answerCancellation(receipt);
    expect(await submitAggregationCancel(null, post)).toEqual({ kind: 'CONFIRMED' });
    const firstKey = submissionKey(gateway.mock.calls[0]?.[1]);
    const captured = signedCancellation(receipt, firstKey);
    for (const caller of [issuer, asIssuer('other', 'USR_2')]) {
      session.mockResolvedValue(caller);
      const crossed = form(ready, undefined, caller);
      answer(captured);
      const result = await submitAggregationCancel(null, crossed);
      if (result.kind !== 'UNCONFIRMED') throw new Error('Expected uncertain result');
      expect(result.digest).toBeTruthy();
      answer(captured);
      expect(await submitAggregationCancel(result, crossed)).toEqual(result);
      for (const value of [
        firstKey,
        caller.accessToken,
        command.userId,
        reason,
        captured.receiptTag,
      ])
        expect(JSON.stringify(result)).not.toContain(value);
    }
    const keys = gateway.mock.calls.map(([, init]) => submissionKey(init));
    expect(new Set(keys).size).toBe(3);
    expect(keys).toEqual([firstKey, keys[1], keys[1], keys[3], keys[3]]);
    session.mockResolvedValue(issuer);
    answer(captured);
    expect(await submitAggregationCancel(null, post)).toEqual({ kind: 'CONFIRMED' });
  });

  it.each([
    { userId: 'USR_2' },
    { subject: 'other' },
    { organizationId: 'ORG-B' },
    { id: 'AGG-2' },
    { expectedVersion: ready.version + 1 },
    { reason: 'different-reason' },
  ])('refuses a proof for a different request field %# under the same key', async (patch) => {
    answerCancellation(receipt, { ...command, ...patch });
    expect(await submitAggregationCancel(null, form())).toMatchObject({ kind: 'UNCONFIRMED' });
  });

  it('keeps an uncertain cancellation private until a renewed credential authenticates the retry', async () => {
    const post = form();
    answer(receipt);
    const first = await submitAggregationCancel(null, post);
    if (first.kind !== 'UNCONFIRMED') throw new Error('Expected uncertain result');
    expect(first.digest).toBeTruthy();
    const key = submissionKey(gateway.mock.calls[0]?.[1]);
    const signed = signedCancellation(receipt, key);
    for (const response of [
      { ...receipt, receiptTag: 'invalid' },
      { ...signed, cancelledAt: '2026-12-17T09:00:00.000Z' },
      { ...signed, cancelledBy: command.userId },
      { ...signed, setting: { ...receipt.setting, privateNote: reason } },
    ]) {
      answer(response);
      expect(await submitAggregationCancel(first, post)).toEqual(first);
    }
    const renewed = { ...issuer, accessToken: issuer.accessToken + '2' };
    session.mockResolvedValue(renewed);
    answer(signed);
    expect(await submitAggregationCancel(first, post)).toEqual(first);
    answerCancellation(receipt, command, renewed.accessToken);
    expect(await submitAggregationCancel(first, post)).toEqual({ kind: 'CONFIRMED' });
    expect(gateway).toHaveBeenCalledTimes(7);
  });

  it('withholds issuer forms and signed baselines from a supplier with admin grants', async () => {
    startDeployment(rfqProfile);
    process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'ORGANIZATION_ADMIN';
    const mixed = {
      ...issuer,
      accessToken: actingAccessToken(
        'ORG-A',
        ['PROCUREMENT_USER', 'ORGANIZATION_ADMIN', 'SUPPLIER'],
        { sub: issuer.subject, rasta_uid: 'USR_1' },
      ),
    };
    session.mockResolvedValue(mixed);
    answer(ready);
    expect(await aggregation()).not.toMatch(/issue-rfq|cancel-aggregation/);
    expect(mintRfqIssue(mixed, ready)).toBeNull();
    expect(mintAggregationCancel(mixed, ready)).toBeNull();
  });

  it('offers cancellation independently of RFQ enablement, only before issuance', async () => {
    answer(ready);
    const html = await aggregation();
    expect(html).toContain('cancel-aggregation');
    expect(html).not.toContain('issue-rfq');
    startDeployment(rfqProfile);
    answer(ready);
    const both = await aggregation();
    expect(both).toContain('cancel-aggregation');
    expect(both).toContain('issue-rfq');
    answer(issued);
    expect(await aggregation()).not.toContain('cancel-aggregation');
    delete process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES;
    answer(ready);
    expect(await aggregation()).not.toContain('cancel-aggregation');
  });

  function snapshot(windowHours: number, settingVersion: number | null): AggregationRecord {
    // Keep the timestamps consistent even for an overlong window.
    const closesAt = new Date(Date.parse(ready.openedAt) + windowHours * 3_600_000).toISOString();
    return {
      ...ready,
      extensionCount: 0,
      closesAt,
      closedAt: closesAt,
      setting: { ...ready.setting, windowHours, settingVersion },
    };
  }

  it.each([
    [1, 1],
    [8760, 7],
    [168, null],
  ] as const)(
    'allows READY actions for %i hours and setting version %s',
    async (hours, version) => {
      startDeployment(rfqProfile);
      const valid = snapshot(hours, version);
      answer({ items: [valid], nextCursor: null });
      expect(await list()).toContain('product-marker');
      answer(valid);
      const html = await aggregation();
      expect(html).toContain('issue-rfq');
      expect(html).toContain('cancel-aggregation');
    },
  );

  it.each([
    snapshot(0, 1),
    snapshot(8761, 1),
    snapshot(24, 0),
    snapshot(24, -1),
    { demandCount: 0, totalQuantity: 0, setting: { ...ready.setting, minQuantity: 0 } },
    { totalQuantity: ready.setting.minQuantity - 1 },
    { demandCount: 11, totalQuantity: 10 },
    { openedAt: ready.closesAt, closesAt: ready.openedAt },
    { closedAt: null },
    { closedAt: ready.openedAt },
    { cancelReason: reason },
  ])('withholds issuer actions for an invalid READY response %j', async (fields) => {
    startDeployment(rfqProfile);
    const invalid = { ...ready, ...fields };
    expect(mintRfqIssue(issuer, invalid)).toBeNull();
    expect(mintAggregationCancel(issuer, invalid)).toBeNull();
    answer(invalid);
    const html = await aggregation();
    expect(html).toContain('پنجره تجمیع خوانده نشد');
    expect(html).not.toMatch(/issue-rfq|cancel-aggregation|product-marker/);
    answer({ items: [{ ...ready, id: 'AGG-2' }, invalid], nextCursor: null });
    const page = await list();
    expect(page).toContain('فهرست خوانده نشد');
    expect(page).not.toContain('product-marker');
  });

  it('never signs a foreign or inconsistent target', () => {
    for (const patch of [
      { organizationId: 'ORG-B' },
      { closedAt: null },
      { rfqId: rfq.id },
      { status: 'OPEN' },
      { cancelledAt: rfq.issuedAt },
      { cancelReason: reason },
    ] as const)
      expect(mintAggregationCancel(issuer, { ...ready, ...patch })).toBeNull();
  });

  it('rechecks tenant pin, issuer and configured grants on submission', async () => {
    const post = form();
    expect(mintAggregationCancel(buyer, ready)).toBeNull();
    for (const actor of [
      platformMember(),
      buyer,
      member('ORG-B', 'PROCUREMENT_USER'),
      { ...issuer, organizationId: 'ORG-B' },
      { ...issuer, subject: 'other' },
    ]) {
      session.mockResolvedValueOnce(actor);
      expect(await submitAggregationCancel(null, post)).toMatchObject({ kind: 'RELOAD' });
    }
    for (const grant of ['ORGANIZATION_ADMIN', 'PROCUREMENT_USER,UNKNOWN', '']) {
      process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = grant;
      expect(await submitAggregationCancel(null, post)).toMatchObject({ kind: 'RELOAD' });
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it('rejects a platform issuer grant before reading the session or aggregation', async () => {
    process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'PROCUREMENT_USER,SYSTEM_ADMIN';
    await expect(aggregation()).rejects.toThrow('WEB_PROCUREMENT_RFQ_ISSUER_ROLES');
    expect(session).not.toHaveBeenCalled();
    expect(gateway).not.toHaveBeenCalled();
  });

  it('refuses a mixed issuer snapshot even when the configured issuer matches', async () => {
    const post = form();
    mockGrantSnapshot = { WEB_PROCUREMENT_RFQ_ISSUER_ROLES: ['PROCUREMENT_USER', 'SYSTEM_ADMIN'] };
    expect(mintAggregationCancel(issuer, ready)).toBeNull();
    expect(await submitAggregationCancel(null, post)).toMatchObject({ kind: 'RELOAD' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('uses the signed READY target and issuer submission despite forged form fields', async () => {
    const post = form();
    const foreignKey = mintSubmissionId(supplier);
    post.set(SUBMISSION_FIELD, foreignKey);
    post.set('organizationId', 'ORG-B');
    post.set('id', 'AGG-2');
    post.set('expectedVersion', String(ready.version + 1));
    answerCancellation(receipt);
    expect(await submitAggregationCancel(null, post)).toEqual({ kind: 'CONFIRMED' });
    expect(gateway).toHaveBeenCalledTimes(1);
    const [url, init] = gateway.mock.calls[0]!;
    expect(String(url)).toBe('http://gateway.test:3000/v1/aggregations/AGG-1/cancel');
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(JSON.parse(init.body)).toEqual({ expectedVersion: ready.version, reason });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + issuer.accessToken);
    expect(headers.get('x-organization-id')).toBe(ready.organizationId);
    const key = submissionKey(init);
    expect(key).not.toBe(foreignKey);
    expect(isBoundSubmissionId(key, issuer)).toBe(true);
    expect(isBoundSubmissionId(key, supplier)).toBe(false);
  });

  it('refuses expired or altered baselines, invalid CSRF and ambiguous or unsafe inputs', async () => {
    expect(await submitAggregationCancel(null, form(ready, 0))).toMatchObject({ kind: 'RELOAD' });
    for (const key of [CSRF_FIELD, BASELINE_FIELD, 'reason']) {
      const post = form();
      post.append(key, 'extra');
      const kind = key === 'reason' ? 'INVALID' : 'RELOAD';
      expect(await submitAggregationCancel(null, post)).toMatchObject({ kind });
      post.set(key, 'bad');
      expect(await submitAggregationCancel(null, post)).toMatchObject({ kind });
    }
    for (const bad of [reason + '\u202e', reason + '\0', 'x'.repeat(501)]) {
      const post = form();
      post.set('reason', bad);
      expect(await submitAggregationCancel(null, post)).toMatchObject({ kind: 'INVALID' });
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([
    [409, 'OPTIMISTIC_LOCK_FAILED', 'نسخهٔ خرید'],
    [422, 'BUSINESS_RULE_VIOLATION', 'دیگر آمادهٔ لغو نیست'],
    [403, 'FORBIDDEN', 'صفحه را تازه کنید'],
  ] as const)('requires a fresh read after %s %s', async (status, code, message) => {
    answer(
      {
        code,
        message: reason,
        correlationId: 'COR-1',
        ...(status === 422
          ? {
              details: [{ path: 'cancellation', code: 'AGGREGATION_NOT_READY', message: reason }],
            }
          : {}),
      },
      status,
    );
    const result = await submitAggregationCancel(null, form());
    expect(result).toMatchObject({ kind: 'RELOAD', message: expect.stringContaining(message) });
    expect(JSON.stringify(result)).not.toContain(reason);
  });

  it.each([
    issued,
    { ...receipt, organizationId: 'ORG-B' },
    { ...receipt, version: ready.version },
    { ...receipt, demandCount: 11, totalQuantity: 10 },
    { ...receipt, cancelledAt: ready.openedAt },
    { ...receipt, cancelReason: 'other-reason' },
    { ...receipt, rfqId: rfq.id },
  ])('does not confirm inconsistent receipt %#', async (response) => {
    answerCancellation(response);
    expect(await submitAggregationCancel(null, form())).toMatchObject({ kind: 'UNCONFIRMED' });
  });

  const original = { ...snapshot(48, 7), totalQuantity: 10 };
  const cancelled: AggregationRecord = {
    ...original,
    status: 'CANCELLED',
    version: original.version + 1,
    cancelledAt: receipt.cancelledAt,
    cancelReason: reason,
  };
  it.each([
    { totalQuantity: 999, demandCount: 100 },
    { totalQuantity: 11 },
    { demandCount: 3 },
    { setting: { ...original.setting, minQuantity: 6 } },
    { setting: { ...original.setting, shortfallPolicy: 'CLOSE' } },
    { setting: { ...original.setting, settingVersion: 8 } },
    { setting: { ...original.setting, settingVersion: null } },
    { extensionCount: 1, setting: { ...original.setting, windowHours: 24 } },
    { openedAt: '2026-12-13T08:00:00.000Z', closesAt: '2026-12-15T08:00:00.000Z' },
    { closedAt: '2026-12-16T08:01:00.000Z' },
  ])('keeps the original key on fresh and replayed window substitution %#', async (patch) => {
    const substituted = aggregationSchema.parse({ ...cancelled, ...patch });
    const post = form(original);
    answerCancellation(substituted);
    const first = await submitAggregationCancel(null, post);
    if (first.kind !== 'UNCONFIRMED') throw new Error(`Unexpected result: ${first.kind}`);
    expect(first.digest).toBeTruthy();
    expect(JSON.stringify(first)).not.toContain(reason);
    answerCancellation(substituted);
    const retry = await submitAggregationCancel(first, post);
    expect(retry).toEqual(first);
    answerCancellation(cancelled);
    expect(await submitAggregationCancel(first, post)).toEqual({ kind: 'CONFIRMED' });
    expect(gateway).toHaveBeenCalledTimes(3);
    const keys = gateway.mock.calls.map(([, init]) =>
      new Headers(init.headers).get('idempotency-key'),
    );
    expect(keys[0]).toBeTruthy();
    expect(new Set(keys).size).toBe(1);
  });

  it('confirms a matching fresh cancellation with default settings', async () => {
    const defaults = snapshot(48, null);
    answerCancellation({
      ...cancelled,
      totalQuantity: defaults.totalQuantity,
      setting: defaults.setting,
    });
    expect(await submitAggregationCancel(null, form(defaults))).toEqual({
      kind: 'CONFIRMED',
    });
  });

  it('rejects malformed retry metadata without echoing private text or sending a write', async () => {
    const post = form();
    for (const prior of [
      { correlationId: 'private text' },
      { correlationId: 'COR-FIRST', digest: 'private text' },
    ]) {
      expect(await submitAggregationCancel({ kind: 'UNCONFIRMED', ...prior }, post)).toEqual({
        kind: 'UNCONFIRMED',
        correlationId: '-',
      });
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it('replays a lost reply and unfinished digest only under the signed version, key and body', async () => {
    const post = form();
    post.set('expectedVersion', '999');
    post.set('organizationId', 'ORG-B');
    gateway.mockRejectedValueOnce(new Error(reason));
    const first = await submitAggregationCancel(null, post);
    if (first.kind !== 'UNCONFIRMED') throw new Error('Expected uncertain result');
    expect(first.digest).toBeTruthy();
    expect(JSON.stringify(first)).not.toContain(reason);
    expect(await submitAggregationCancel(first, form())).toEqual(first);
    post.set('reason', 'changed-reason');
    expect(await submitAggregationCancel(first, post)).toEqual(first);
    post.set('reason', reason);
    session.mockResolvedValueOnce(platformMember());
    expect(await submitAggregationCancel(first, post)).toEqual(first);
    expect(gateway).toHaveBeenCalledTimes(1);

    gateway.mockResolvedValueOnce(
      Response.json(
        { code: 'CONFLICT', message: reason, correlationId: 'COR-1' },
        { status: 409, headers: { 'Retry-After': '1' } },
      ),
    );
    const second = await submitAggregationCancel(first, post);
    expect(second).toMatchObject({
      kind: 'UNCONFIRMED',
      correlationId: first.correlationId,
      retryAfterSeconds: 1,
      digest: first.digest,
    });
    if (second.kind !== 'UNCONFIRMED') throw new Error('Expected pending digest');
    answerCancellation(receipt);
    expect(await submitAggregationCancel(second, post)).toEqual({ kind: 'CONFIRMED' });
    expect(gateway).toHaveBeenCalledTimes(3);
    const initial = new Headers(gateway.mock.calls[0]![1].headers);
    for (const [url, init] of gateway.mock.calls) {
      expect(String(url)).toBe('http://gateway.test:3000/v1/aggregations/AGG-1/cancel');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({ expectedVersion: ready.version, reason });
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + issuer.accessToken);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      for (const header of ['idempotency-key', 'idempotency-replay-deadline']) {
        expect(headers.get(header)).toBeTruthy();
        expect(headers.get(header)).toBe(initial.get(header));
      }
    }
  });
});

describe('organization aggregation settings', () => {
  function admin(organizationId: string, subject = 'user', userId = 'USR_1'): WebSession {
    return {
      ...member(organizationId, 'ORGANIZATION_ADMIN'),
      subject,
      accessToken: actingAccessToken(organizationId, ['ORGANIZATION_ADMIN'], {
        sub: subject,
        rasta_uid: userId,
      }),
    };
  }
  const writer = admin('ORG-A');
  const current = { ...windowRecord.setting, recordedAt: rfq.issuedAt };
  const defaults = { ...current, settingVersion: null, recordedAt: null };
  const changes = { windowHours: 48, minQuantity: 0, shortfallPolicy: 'CLOSE' };
  const saved = { ...changes, settingVersion: 8, recordedAt: rfq.quotationClosingAt };
  const binding = {
    userId: 'USR_1',
    subject: writer.subject,
    organizationId: 'ORG-A',
    expectedCurrentVersion: current.settingVersion as number | null,
  };
  function signedSetting(
    view: Omit<typeof saved, 'recordedAt'> & { recordedAt: string | null },
    submissionId: string,
    command = binding,
    credential = writer.accessToken,
  ) {
    const key = createHmac('sha256', credential).update('aggregation-setting-receipt:v1').digest();
    const tuple = [
      command.userId,
      command.subject,
      command.organizationId,
      submissionId,
      command.expectedCurrentVersion,
      view.windowHours,
      view.minQuantity,
      view.shortfallPolicy,
      view.settingVersion,
      view.recordedAt,
    ];
    return {
      ...view,
      receiptTag: createHmac('sha256', key).update(JSON.stringify(tuple)).digest('hex'),
    };
  }
  function answerSetting(receipt: (key: string) => unknown): void {
    gateway.mockImplementationOnce(async (_url: unknown, init: RequestInit) => {
      const key = new Headers(init.headers).get('idempotency-key');
      if (!key) throw new Error('Missing idempotency key');
      return Response.json(receipt(key), { status: 201 });
    });
  }

  const page = () => SettingsPage().then(renderToStaticMarkup);
  const grant = 'WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES';
  const original = process.env[grant];

  beforeEach(() => {
    startDeployment(procurementProfile);
    delete process.env[grant];
    session.mockResolvedValue(writer);
  });
  afterEach(() => {
    if (original === undefined) delete process.env[grant];
    else process.env[grant] = original;
  });

  async function edit(
    setting: typeof current | typeof defaults = current,
    caller = writer,
  ): Promise<FormData> {
    answer(setting);
    const result = await fetchAggregationSettings(caller);
    if (result.kind !== 'OK' || !result.data.baseline) throw new Error('Missing version stamp');
    const form = new FormData();
    form.set(CSRF_FIELD, caller.csrfToken);
    form.set(BASELINE_FIELD, result.data.baseline);
    form.set('windowHours', '۴۸');
    form.set('minQuantity', '٠');
    form.set('shortfallPolicy', changes.shortfallPolicy);
    return form;
  }

  it('rejects a platform writer grant before reading the session or settings', async () => {
    process.env[grant] = 'SYSTEM_ADMIN,ORGANIZATION_ADMIN';
    await expect(page()).rejects.toThrow(grant);
    expect(session).not.toHaveBeenCalled();
    expect(gateway).not.toHaveBeenCalled();
  });

  it('blocks disabled procurement, invalid grants, unresolved pins and oversight without a read', async () => {
    delete process.env.RASTA_PROVINCE_PROFILE;
    await expect(page()).rejects.toThrow('not found');
    process.env.RASTA_PROVINCE_PROFILE = procurementProfile;
    for (const denied of [
      supplier,
      platformMember('ORGANIZATION_ADMIN'),
      member('ORG-A', 'AUDITOR', 'ORGANIZATION_ADMIN'),
      { ...writer, organizationId: 'ORG-B' },
    ]) {
      session.mockResolvedValueOnce(denied);
      expect(await page()).toContain('برای شما در دسترس نیست');
    }
    mockGrantSnapshot = { [grant]: ['SYSTEM_ADMIN', 'ORGANIZATION_ADMIN'] };
    expect(await page()).toContain('برای شما در دسترس نیست');
    expect(gateway).not.toHaveBeenCalled();
  });

  it('offers the demand link and enforces independent reader and writer overrides without RFQ', async () => {
    mockDemandRoles = 'PROCUREMENT_USER';
    process.env[grant] = 'OPERATOR';
    session.mockResolvedValue(buyer);
    answer({ items: [], nextCursor: null });
    expect(
      renderToStaticMarkup(await DemandsPage({ searchParams: Promise.resolve({}) })),
    ).toContain('/procurement/aggregation-settings');
    answer(defaults);
    const read = await page();
    expect(read).toContain('پیش‌فرض سامانه');
    expect(read).toContain('پنجره‌های باز');
    expect(read).not.toContain('name="windowHours"');
    session.mockResolvedValue(member('ORG-B', 'OPERATOR'));
    answer(current);
    const html = await page();
    for (const field of ['windowHours', 'minQuantity', 'shortfallPolicy', BASELINE_FIELD])
      expect(html).toContain('name="' + field + '"');
    const [url, init] = gateway.mock.calls[2]!;
    expect(String(url)).toBe('http://gateway.test:3000/v1/aggregation-settings');
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'manual' });
    expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-B');
    session.mockResolvedValue(writer);
    expect(await page()).toContain('برای شما در دسترس نیست');
    expect(gateway).toHaveBeenCalledTimes(3);
  });

  it('withholds the form on denied or inconsistent receipts and never renders payloads', async () => {
    for (const data of [
      { ...current, recordedAt: null },
      { ...defaults, recordedAt: rfq.issuedAt },
      { ...current, windowHours: 8761 },
      { ...current, organizationId: 'foreign-marker' },
    ]) {
      answer(data);
      const html = await page();
      expect(html).toContain('خواندن تنظیمات تجمیع ممکن نشد');
      expect(html).not.toContain('foreign-marker');
      expect(html).not.toContain('name="windowHours"');
    }
    answer({ message: 'foreign-marker' }, 403);
    expect(await page()).toContain('برای شما در دسترس نیست');
  });

  it('rechecks the module, role, organization, signature, deadline and CSRF before sending', async () => {
    const form = await edit();
    for (const user of [
      buyer,
      member('ORG-A', 'ORGANIZATION_ADMIN'),
      admin('ORG-B'),
      { ...writer, subject: 'another-user' },
    ]) {
      session.mockResolvedValueOnce(user);
      expect(await submitAggregationSetting(null, form)).toMatchObject({ kind: 'RELOAD' });
    }
    delete process.env.RASTA_PROVINCE_PROFILE;
    expect(await submitAggregationSetting(null, form)).toMatchObject({ kind: 'RELOAD' });
    process.env.RASTA_PROVINCE_PROFILE = procurementProfile;
    process.env[grant] = 'OPERATOR';
    expect(await submitAggregationSetting(null, form)).toMatchObject({ kind: 'RELOAD' });
    delete process.env[grant];
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 365 * 86400000);
    try {
      expect(await submitAggregationSetting(null, form)).toMatchObject({ kind: 'RELOAD' });
    } finally {
      clock.mockRestore();
    }
    for (const name of [CSRF_FIELD, BASELINE_FIELD]) {
      const originalValue = String(form.get(name));
      form.append(name, originalValue);
      expect(await submitAggregationSetting(null, form)).toMatchObject({ kind: 'RELOAD' });
      form.set(name, originalValue + 'x');
      expect(await submitAggregationSetting(null, form)).toMatchObject({ kind: 'RELOAD' });
      form.set(name, originalValue);
    }
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it('rejects duplicate, invalid and out-of-range settings before any write', async () => {
    const form = await edit();
    for (const [field, value] of [
      ['windowHours', '0'],
      ['windowHours', '8761'],
      ['windowHours', '1.5'],
      ['minQuantity', ''],
      ['minQuantity', '-1'],
      ['minQuantity', '2147483648'],
      ['minQuantity', '2e1'],
      ['shortfallPolicy', 'OTHER'],
    ] as const) {
      const old = String(form.get(field));
      form.set(field, value);
      expect(await submitAggregationSetting(null, form)).toMatchObject({ kind: 'INVALID' });
      form.set(field, old);
    }
    form.append('windowHours', '48');
    expect(await submitAggregationSetting(null, form)).toMatchObject({ kind: 'INVALID' });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it('uses the signed null version for defaults, ignores forged scope and accepts inclusive limits', async () => {
    const form = await edit(defaults);
    const foreignKey = mintSubmissionId(supplier);
    form.set(SUBMISSION_FIELD, foreignKey);
    form.set('organizationId', 'ORG-B');
    form.set('expectedCurrentVersion', '9');
    const limits = { windowHours: 8760, minQuantity: 2147483647, shortfallPolicy: 'REFER' };
    for (const [name, value] of Object.entries(limits)) form.set(name, String(value));
    answerSetting((key) =>
      signedSetting({ ...limits, settingVersion: 1, recordedAt: rfq.issuedAt }, key, {
        ...binding,
        expectedCurrentVersion: null,
      }),
    );
    expect(await submitAggregationSetting(null, form)).toEqual({ kind: 'CONFIRMED', version: 1 });
    const [url, init] = gateway.mock.calls[1]!;
    expect(String(url)).toBe('http://gateway.test:3000/v1/aggregation-settings');
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
    const headers = new Headers(init.headers);
    expect(headers.get('x-organization-id')).toBe('ORG-A');
    expect(headers.get('authorization')).toBe('Bearer ' + writer.accessToken);
    const key = headers.get('idempotency-key');
    expect(key).not.toBe(foreignKey);
    expect(isBoundSubmissionId(key, writer)).toBe(true);
    expect(isBoundSubmissionId(key, supplier)).toBe(false);
    expect(JSON.parse(init.body)).toEqual({ ...limits, expectedCurrentVersion: null });
  });

  it('requires a new read on stale version without automatic rebasing or raw error text', async () => {
    const form = await edit();
    answer(
      { code: 'OPTIMISTIC_LOCK_FAILED', message: 'private-marker', correlationId: 'COR-1' },
      409,
    );
    expect(await submitAggregationSetting(null, form)).toEqual({
      kind: 'RELOAD',
      message: expect.stringMatching(/^نسخه تنظیمات تغییر کرده است/),
    });
    expect(gateway).toHaveBeenCalledTimes(2);
    expect(JSON.parse(gateway.mock.calls[1]![1].body)).toEqual({
      ...changes,
      expectedCurrentVersion: 7,
    });
  });

  it('keeps the first tracking ID through a pending retry and a later refusal', async () => {
    const form = await edit();
    gateway.mockRejectedValueOnce(new Error('lost'));
    const first = await submitAggregationSetting(null, form);
    if (first.kind !== 'UNCONFIRMED') throw new Error('Missing unresolved send');
    expect(first.correlationId).not.toBe('-');
    gateway.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'CONFLICT', message: 'busy', correlationId: 'COR-2' }), {
        status: 409,
        headers: { 'Retry-After': '3', 'Content-Type': 'application/json' },
      }),
    );
    const pending = await submitAggregationSetting(first, form);
    if (pending.kind !== 'UNCONFIRMED') throw new Error('Missing pending send');
    expect(pending).toEqual({ ...first, retryAfterSeconds: 3 });
    answer({ code: 'FORBIDDEN', message: 'private-marker', correlationId: 'COR-3' }, 403);
    expect(await submitAggregationSetting(pending, form)).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: first.correlationId,
    });
  });

  it('retries the same intent and deadline, then reads an open window with its own snapshot', async () => {
    const form = await edit();
    gateway.mockRejectedValueOnce(new Error('private-marker'));
    const previous = await submitAggregationSetting(null, form);
    if (previous.kind !== 'UNCONFIRMED' || !previous.digest)
      throw new Error('Missing retry digest');
    expect(JSON.stringify(previous)).not.toContain('private-marker');
    form.set('windowHours', '12');
    expect(await submitAggregationSetting(previous, form)).toMatchObject({ kind: 'UNCONFIRMED' });
    form.set('windowHours', '48');
    session.mockResolvedValueOnce(member('ORG-B', 'ORGANIZATION_ADMIN'));
    expect(await submitAggregationSetting(previous, form)).toMatchObject({ kind: 'UNCONFIRMED' });
    expect(gateway).toHaveBeenCalledTimes(2);
    answerSetting((key) => signedSetting(saved, key));
    expect(await submitAggregationSetting(previous, form)).toEqual({
      kind: 'CONFIRMED',
      version: 8,
    });
    const posts = gateway.mock.calls.slice(1).map(([, init]) => init);
    expect(posts).toHaveLength(2);
    expect(posts[1].body).toBe(posts[0].body);
    for (const name of ['idempotency-key', 'idempotency-replay-deadline']) {
      const first = new Headers(posts[0].headers).get(name);
      expect(first).toBeTruthy();
      expect(new Headers(posts[1].headers).get(name)).toBe(first);
    }
    session.mockResolvedValue(buyer);
    answer(windowRecord);
    const html = await aggregation();
    for (const expected of [
      'آستانه</dt><dd>۵',
      'تمدید پنجره',
      'طول پنجره (ساعت)</dt><dd>۲۴',
      'نسخه تنظیمات هنگام آغاز</dt><dd>۷',
    ])
      expect(html).toContain(expected);
    expect(gateway).toHaveBeenCalledTimes(4);
  });

  it('matches the service setting receipt vector', () => {
    const view = {
      windowHours: 12,
      minQuantity: 20,
      shortfallPolicy: 'CLOSE',
      settingVersion: 4,
      recordedAt: '2026-01-02T00:00:00.000Z',
    };
    expect(
      signedSetting(
        view,
        'sub-key-0001',
        { ...binding, expectedCurrentVersion: 3 },
        'test-credential',
      ).receiptTag,
    ).toBe('1089053ea5f10ef10b2ad118b1cc508377b1fec48637ec062c9750ec6a909799');
  });

  it('keeps an untagged setting unconfirmed until a genuine retry under refreshed credentials', async () => {
    const form = await edit();
    answer(saved, 201);
    const first = await submitAggregationSetting(null, form);
    expect(first).toMatchObject({ kind: 'UNCONFIRMED', digest: expect.any(String) });
    if (first.kind !== 'UNCONFIRMED') throw new Error('Missing unresolved send');
    const key = new Headers(gateway.mock.calls[1]![1].headers).get('idempotency-key')!;
    const renewed = { ...writer, accessToken: writer.accessToken + '2' };
    session.mockResolvedValue(renewed);
    answer(signedSetting(saved, key), 201);
    expect(await submitAggregationSetting(first, form)).toEqual(first);
    answer(signedSetting(saved, key, binding, renewed.accessToken), 201);
    expect(await submitAggregationSetting(first, form)).toEqual({ kind: 'CONFIRMED', version: 8 });
    for (const [, init] of gateway.mock.calls.slice(2)) {
      expect(new Headers(init.headers).get('idempotency-key')).toBe(key);
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + renewed.accessToken);
    }
    expect(gateway).toHaveBeenCalledTimes(4);
  });

  it('rejects one valid response reused across submissions, organizations and writers', async () => {
    const form = await edit();
    answerSetting((key) => signedSetting(saved, key));
    expect(await submitAggregationSetting(null, form)).toEqual({ kind: 'CONFIRMED', version: 8 });
    const key = new Headers(gateway.mock.calls[1]![1].headers).get('idempotency-key')!;
    const receipt = signedSetting(saved, key);
    for (const caller of [writer, admin('ORG-B'), admin('ORG-A', 'other', 'USR_2')]) {
      session.mockResolvedValue(caller);
      const next = await edit(current, caller);
      answer(receipt, 201);
      expect(await submitAggregationSetting(null, next)).toMatchObject({
        kind: 'UNCONFIRMED',
        digest: expect.any(String),
      });
    }
    expect(gateway).toHaveBeenCalledTimes(8);
  });

  it.each([
    { userId: 'USR_2' },
    { subject: 'other' },
    { organizationId: 'ORG-B' },
    { expectedCurrentVersion: null },
  ])(
    'refuses a receipt bound to a different %j under the same credential and key',
    async (override) => {
      const form = await edit();
      answerSetting((key) => signedSetting(saved, key, { ...binding, ...override }));
      expect(await submitAggregationSetting(null, form)).toMatchObject({
        kind: 'UNCONFIRMED',
        digest: expect.any(String),
      });
    },
  );

  it.each([
    { recordedAt: rfq.issuedAt },
    { receiptTag: 'bad' },
    { receiptTag: '0'.repeat(64) },
    { recordedBy: 'private-marker' },
  ])('withholds confirmation after receipt tampering %j', async (override) => {
    const form = await edit();
    answerSetting((key) => ({ ...signedSetting(saved, key), ...override }));
    const result = await submitAggregationSetting(null, form);
    expect(result).toMatchObject({ kind: 'UNCONFIRMED', digest: expect.any(String) });
    expect(JSON.stringify(result)).not.toContain('private-marker');
  });

  it.each([
    { settingVersion: 9 },
    { windowHours: 72 },
    { shortfallPolicy: 'REFER' },
    { minQuantity: 1 },
    { recordedAt: null },
    { organizationId: 'ORG-B' },
  ])('never confirms a mismatched receipt %j', async (override) => {
    const form = await edit();
    answerSetting((key) => signedSetting({ ...saved, ...override }, key));
    expect(await submitAggregationSetting(null, form)).toMatchObject({ kind: 'UNCONFIRMED' });
  });
});

describe('provisional buyer evaluation', () => {
  const evaluator = member('ORG-A', 'ORGANIZATION_ADMIN');
  const opened = { ...rfq, closedAt: rfq.quotationClosingAt, version: 3, status: 'EVALUATING' };
  const first = { quotationId: 'QOT-1', totalScaled: '9290000', rank: 1, tied: true };
  const second = { ...first, quotationId: 'QOT-2' };
  const third = { quotationId: 'QOT-3', totalScaled: '0', rank: 3, tied: false };
  const matrix = {
    rfqId: rfq.id,
    ready: true,
    readinessBlockedBy: null,
    ownScoring: [],
    rows: [first, second, third],
  };
  const query = (): Query => ({ ctx: pageContext(evaluator), side: 'BUYER', evaluation: '1' });
  beforeEach(() => {
    session.mockResolvedValue(evaluator);
  });

  const frozen = { ...opened, version: 4, status: 'EVALUATED' };

  describe('marketplace product from the buyer evaluation', () => {
    const productId = 'PRD_01J00000000000000000000001';
    const productRfq = { ...frozen, productId, totalQuantity: 37 };
    const quotationContent = /sealed-marker|private-offer|unitPriceMinor|قیمت واحد<\/dt>|ریال/;

    beforeEach(() => {
      startDeployment(
        JSON.stringify({ provinceId: 'test', modules: ['parts', 'procurement', 'rfq'] }),
      );
    });

    it.each([
      { actor: evaluator, record: productRfq },
      { actor: buyer, record: { ...opened, productId, totalQuantity: 1_000_000 } },
    ])(
      'links only the scoped product and full quantity for $record.status',
      async ({ actor, record }) => {
        session.mockResolvedValue(actor);
        answer(record);
        answer(matrix);
        const html = await detail({
          ...query(),
          ctx: pageContext(actor),
          productId: 'PRD_01J00000000000000000000002',
          quantity: '1',
          offerId: 'private-offer',
        });
        const links = [...html.matchAll(/<a [^>]*href="(\/marketplace\/[^"]*)"[^>]*>/g)];
        expect(links.map(([, href]) => href!.replaceAll('&amp;', '&'))).toEqual([
          pageHref(actor, `/marketplace/${productId}`, { quantity: String(record.totalQuantity) }),
        ]);
        expect(links[0]![0]).toMatch(/referrerpolicy="no-referrer"/i);
        expect(html).toContain('مشاهدهٔ همین کالا در بازار');
        expect(html).not.toMatch(quotationContent);
        expect(html).not.toMatch(/\/award|\/purchase-orders/);
        expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
          'http://gateway.test:3000/v1/rfqs/RFQ-1',
          'http://gateway.test:3000/v1/rfqs/RFQ-1/evaluation',
        ]);
        expectScopedReads(gateway.mock.calls, actor);
      },
    );

    it.each([
      { productId: 'offers' },
      { productId: 'PRD_SHORT' },
      { productId: productId + '/..' },
      { totalQuantity: 1_000_001 },
    ])('keeps evaluation without a misleading destination for %j', async (change) => {
      answer({ ...productRfq, ...change });
      answer(matrix);
      const html = await detail(query());
      expect(html).toContain('رتبه نهایی');
      expect(html).not.toContain('/marketplace');
      expect(html).not.toMatch(quotationContent);
      expect(gateway).toHaveBeenCalledTimes(2);
    });

    it.each(['disabled marketplace', 'lost order role'])(
      'keeps evaluation with %s',
      async (reason) => {
        if (reason === 'disabled marketplace') startDeployment(rfqProfile);
        else {
          mockDemandRoles = 'FLEET_MANAGER';
          session.mockResolvedValue(member('ORG-A', 'FLEET_MANAGER'));
        }
        answer(productRfq);
        answer(matrix);
        const html = await detail(query());
        expect(html).toContain('رتبه نهایی');
        expect(html).not.toContain('/marketplace');
        expect(html).not.toMatch(quotationContent);
        expect(gateway).toHaveBeenCalledTimes(2);
      },
    );

    it('drops the evaluation and product link on a change of organization', async () => {
      const switched = member('ORG-B', 'ORGANIZATION_ADMIN');
      session.mockResolvedValue(switched);
      answer({ ...productRfq, organizationId: switched.organizationId });
      const html = await detail(query());
      expect(html).toContain('مشاهده ارزیابی');
      expect(html).not.toMatch(/\/marketplace|QOT-|رتبه نهایی/);
      expect(html).not.toMatch(quotationContent);
      expect(gateway).toHaveBeenCalledTimes(1);
      expectScopedReads(gateway.mock.calls, switched);
    });

    it('hides the destination if evaluation access is revoked', async () => {
      answer(productRfq);
      answer(matrix, 403);
      const html = await detail(query());
      expect(html).toContain('دسترسی به ارزیابی این استعلام امکان‌پذیر نیست');
      expect(html).not.toMatch(/\/marketplace|QOT-/);
      expect(html).not.toMatch(quotationContent);
      expect(gateway).toHaveBeenCalledTimes(2);
    });

    it('hides the destination if access to quotations is revoked during comparison', async () => {
      answer(productRfq);
      answer(matrix);
      answer({}, 403);
      const html = await detail({ ...query(), evaluation: 'compare' });
      expect(html).not.toContain('/marketplace');
      expect(html).not.toMatch(quotationContent);
      expect(gateway).toHaveBeenCalledTimes(3);
    });
  });

  async function finalizeForm(): Promise<FormData> {
    answer(opened);
    answer(matrix);
    const html = await detail(query());
    expect(html).toContain('نهایی کردن ارزیابی');
    const form = new FormData();
    for (const [, key, value] of html.matchAll(/<input[^>]*name="([^"]+)" value="([^"]*)"/g)) {
      if (key === CSRF_FIELD || key === BASELINE_FIELD) form.set(key, value!);
    }
    form.set('confirm', 'freeze');
    return form;
  }

  it('reads frozen shared ranks without write controls or personal history', async () => {
    answer(frozen);
    answer(matrix);
    const html = await detail(query());
    expect(html).toContain('رتبه نهایی');
    expect(html.match(/۱ \(مشترک\)/g)).toHaveLength(2);
    expect(html).not.toMatch(/رتبه موقت|نهایی کردن ارزیابی|\/award|\/purchase-orders/);
    answer(frozen);
    answer({ ...matrix, ownScoring: [{ quotationId: 'QOT-4', revisions: null }] });
    expect(await detail(query())).toContain('مشاهده ارزیابی ممکن نشد');
  });

  describe('audited details for a final rank', () => {
    const bid = (quotationId: string, supplierOrganizationId: string, unitPriceMinor: string) => ({
      receivedAt: '2026-12-17T08:00:00.000Z',
      quotationId,
      supplierOrganizationId,
      status: 'SUBMITTED',
      content: {
        unitPriceMinor,
        answers: [{ criterionCode: 'QUALITY', answer: `private-answer-${quotationId}` }],
        note: 'private-note',
      },
    });
    const items = [
      bid('QOT-3', 'ORG-D', '3333'),
      bid('QOT-1', 'ORG-B', '1111'),
      bid('QOT-4', 'ORG-E', '4444'),
      bid('QOT-2', 'ORG-C', '9007199254740993'),
    ];
    const review = { rfqId: rfq.id, count: items.length, opened: true, items };
    const privateData = /ORG-[BCDE]|private-|ریال|۱٬۱۱۱|۳٬۳۳۳|۴٬۴۴۴|۹٬۰۰۷|9007199254740993/;
    const reviewContent =
      /rfq-bid-review|rfq-ranked-answers|مقدار درخواستی|ثبت دلیل|پنهان کردن جزئیات|پیش‌نویس دلیل انتخاب/;

    function expectOnlyAnswer(html: string, quotationId: string): void {
      expect(html.match(/private-[\w-]+/g)).toEqual([`private-answer-${quotationId}`]);
    }

    function expectDraft(html: string, required: boolean): string {
      const row = html.match(/<li id="rfq-ranked-quotation">([\s\S]*?)<\/li>/)?.[1];
      expect(row).toContain('پیش‌نویس دلیل انتخاب');
      expect(html.match(/<textarea\b/g)).toHaveLength(1);
      expect(row?.match(/<textarea[^>]*>/)?.[0]?.includes('aria-required="true"')).toBe(required);
      expect(row).not.toMatch(/<form|type="submit"/);
      return row!;
    }

    function revealLinks(html: string): Query[] {
      return [...html.matchAll(/href="([^"]*ranked=[^"]*)"/g)].map((match) => {
        const href = match[1]!.replaceAll('&amp;', '&');
        expect(href).not.toMatch(/QOT-|ORG-|3002399751580331|9007199254740993|27021597764222979/);
        return Object.fromEntries(new URL(href, 'http://web.test').searchParams);
      });
    }

    function clearedQuery(html: string): Query {
      const href = html.match(/href="([^"]*#rfq-evaluation)"/)?.[1];
      expect(href).toBeDefined();
      const url = new URL(href!.replaceAll('&amp;', '&'), 'http://web.test');
      expect(url.pathname).toBe('/procurement/discovery/RFQ-1');
      const params = Object.fromEntries(url.searchParams);
      expect(params).toEqual(query());
      return params;
    }

    async function followRetry(html: string, initial: Query): Promise<string> {
      const [[error]] = jest.mocked(ErrorState).mock.calls;
      expect(html).toContain(error.correlationId);
      expect(error.onRetry).toBeUndefined();
      expect(html).not.toMatch(privateData);
      expect(html).not.toMatch(reviewContent);
      expect(html).not.toMatch(/<textarea|\/award|\/purchase-order/);
      const links = [...html.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>تلاش دوباره<\/a>/g)];
      expect(links).toHaveLength(1);
      const panel = initial.ranked ? 'rfq-ranked-quotation' : 'rfq-evaluation';
      expect(html.slice(0, links[0]!.index)).toContain(`id="${panel}"`);
      const url = new URL(links[0]![1]!.replaceAll('&amp;', '&'), 'http://web.test');
      expect(url.origin).toBe('http://web.test');
      expect(url.pathname).toBe('/procurement/discovery/RFQ-1');
      expect(url.hash).toBe('');
      expect(url.href).not.toMatch(/QOT-|ORG-|private-|9007199254740993/);
      expect([...url.searchParams]).toHaveLength(Object.keys(initial).length);
      const params = Object.fromEntries(url.searchParams);
      expect(params).toEqual(initial);
      const next = await detail(params);
      expect(next).not.toContain(error.correlationId);
      expect(next).not.toContain('تلاش دوباره');
      return next;
    }

    function reviewPanel(html: string): string {
      expect(html.match(/id="rfq-bid-review"/g)).toHaveLength(1);
      const panel = html.match(
        /<section[^>]*aria-labelledby="rfq-bid-review"[^>]*>([\s\S]*?)<\/section>/,
      )?.[1];
      expect(panel).toContain('بررسی پیشنهاد نهایی');
      expect(panel).not.toMatch(/<form|<input|<button|<a\b/);
      expect(html.replace(panel!, '')).not.toContain('ریال');
      expect(panel!.match(/ریال/g)).toHaveLength(2);
      expect(html).not.toMatch(/\/award|\/purchase-order|نهایی کردن ارزیابی/);
      return panel!;
    }

    async function selectSecond(): Promise<Query> {
      answer(frozen);
      answer(matrix);
      const html = await detail(query());
      expect(gateway).toHaveBeenCalledTimes(2);
      expect(html).not.toMatch(privateData);
      expect(html).not.toMatch(reviewContent);
      const links = revealLinks(html);
      expect(links).toHaveLength(3);
      return links[1]!;
    }

    describe('explicit comparison of final ranks', () => {
      const compare = (): Query => ({ ...query(), evaluation: 'compare' });

      it.each(['compare', 'finalists'])('retries the same %s comparison', async (evaluation) => {
        const view = { ...query(), evaluation };
        answer(frozen);
        answer(matrix);
        answer(review, 503);
        const failed = await detail(view);

        answer(frozen);
        answer(matrix);
        answer(review);
        const recovered = await followRetry(failed, view);
        expect(recovered).toContain('۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۹ ریال');
        if (evaluation === 'finalists') {
          expect(recovered).toContain('private-answer-QOT-2');
        } else {
          expect(recovered).not.toMatch(/private-|ORG-[BCDE]/);
        }
        expect(recovered).not.toMatch(/private-note|QOT-4|\/award|\/purchase-order/);
        expectRankedReads('quotations', 'quotations');
      });

      it('keeps the filtered comparison link but skips bids if evaluation access is revoked', async () => {
        const view = { ...compare(), status: 'EVALUATED', cursor: 'RFQ-2+&assess=1#test' };
        answer(frozen);
        answer(matrix, 503);
        const failed = await detail({ ...view, returnTo: 'private-target' });
        expect(failed).not.toContain('QOT-');

        answer(frozen);
        answer(matrix, 403);
        const denied = await followRetry(failed, view);
        expect(denied).toContain('دسترسی به ارزیابی این استعلام امکان‌پذیر نیست');
        expect(denied).not.toMatch(privateData);
        expect(denied).not.toMatch(/QOT-|ranked=|<textarea|\/award|\/purchase-order/);
        expectRankedReads('evaluation', 'evaluation');
      });

      function rankedAmounts(html: string): string[][] {
        return [...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)]
          .map(([, row]) => row!)
          .filter((row) => row.includes('رتبه نهایی'))
          .map((row) => {
            const facts = new Map(
              Array.from(
                row.matchAll(/<dt\b[^>]*>(.*?)<\/dt><dd>(.*?)<\/dd>/gs),
                ([, label, value]) => [label, value!.replace(/<[^>]*>/g, '')] as const,
              ),
            );
            return [
              facts.get('شناسه پیشنهاد')!,
              facts.get('رتبه نهایی')!,
              facts.get('امتیاز وزنی کل')!,
              facts.get('مبلغ کل برای مقدار درخواستی')!,
              facts.get('اختلاف با کمترین مبلغ کل')!,
            ];
          });
      }

      it('matches full-demand totals to two distinct scores up to the exact rial limit', async () => {
        const request = { ...frozen, totalQuantity: 7 };
        const ranked = {
          ...matrix,
          rows: [
            { ...first, tied: false },
            { ...third, rank: 2 },
          ],
        };
        answer(request);
        answer(ranked);
        const ranks = await detail(query());
        expect(ranks).not.toMatch(privateData);
        expect(ranks).not.toContain('مبلغ کل برای مقدار درخواستی');
        expect(gateway).toHaveBeenCalledTimes(2);

        answer(request);
        answer(ranked);
        answer({
          ...review,
          count: 2,
          items: [
            bid('QOT-3', 'ORG-D', '1317624576693539400'),
            bid('QOT-1', 'ORG-B', '1317624576693539401'),
          ],
        });
        const html = await detail(compare());
        expect(rankedAmounts(html)).toEqual([
          ['QOT-1', '۱', '۹٫۲۹', '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال', '۷ ریال'],
          ['QOT-3', '۲', '۰', '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۰ ریال', '۰ ریال'],
        ]);
        expect(html).not.toMatch(/ORG-[BD]|private-|۱٬۳۱۷٬۶۲۴|131762457669353940/);
        expect(gateway).toHaveBeenCalledTimes(5);
      });

      it('keeps shuffled price ties separate from score ties and ignores a cheaper unranked bid', async () => {
        answer(frozen);
        answer(matrix);
        const ranks = await detail(query());
        expect(ranks).not.toMatch(privateData);
        expect(gateway).toHaveBeenCalledTimes(2);
        const href = ranks.match(/href="([^"]*evaluation=compare[^"]*)"/)![1]!;
        const params = new URL(href.replaceAll('&amp;', '&'), 'http://web.test').searchParams;
        expect(Object.fromEntries(params)).toEqual(compare());

        answer(frozen);
        answer(matrix);
        answer({
          ...review,
          items: [bid('QOT-3', 'ORG-D', '1111'), items[1], bid('QOT-4', 'ORG-E', '1'), items[3]],
        });
        const html = await detail(Object.fromEntries(params));
        expect(rankedAmounts(html)).toEqual([
          ['QOT-1', '۱ (مشترک)', '۹٫۲۹', '۳٬۳۳۳ ریال', '۰ ریال'],
          [
            'QOT-2',
            '۱ (مشترک)',
            '۹٫۲۹',
            '۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۹ ریال',
            '۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۱۹٬۶۴۶ ریال',
          ],
          ['QOT-3', '۳', '۰', '۳٬۳۳۳ ریال', '۰ ریال'],
        ]);
        expect(html.match(/ریال/g)).toHaveLength(6);
        expect(html).toContain('انتخاب برنده با خریدار است');
        expect(html).not.toMatch(/ORG-[BCDE]|private-|QOT-4|۱٬۱۱۱|۹٬۰۰۷|\/award|\/purchase-order/);
        expect(revealLinks(html)).toHaveLength(3);
        answer(frozen);
        answer(matrix);
        expect(await detail(clearedQuery(html))).not.toMatch(privateData);
        expect(gateway).toHaveBeenCalledTimes(7);
        for (const [, init] of gateway.mock.calls) {
          expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
        }
      });

      it('preserves one-rial unit steps above safe integers even when the last rank is cheapest', async () => {
        answer(frozen);
        answer(matrix);
        answer({
          ...review,
          count: 3,
          items: [
            items[3],
            bid('QOT-1', 'ORG-B', '9007199254740994'),
            bid('QOT-3', 'ORG-D', '9007199254740992'),
          ],
        });
        expect(rankedAmounts(await detail(compare()))).toEqual([
          ['QOT-1', '۱ (مشترک)', '۹٫۲۹', '۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۸۲ ریال', '۶ ریال'],
          ['QOT-2', '۱ (مشترک)', '۹٫۲۹', '۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۹ ریال', '۳ ریال'],
          ['QOT-3', '۳', '۰', '۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۶ ریال', '۰ ریال'],
        ]);
      });

      it.each([
        ['denied', review, 403],
        ['sealed', { ...review, opened: false, count: 0, items: [] }, 200],
        ['foreign', { ...review, rfqId: 'RFQ-2' }, 200],
        ['missing a ranked bid', { ...review, count: 3, items: items.slice(1) }, 200],
        [
          'overflowing',
          { ...review, items: [bid('QOT-3', 'ORG-D', '9223372036854775807'), ...items.slice(1)] },
          200,
        ],
      ] as const)(
        'withholds all totals and differences when the review is %s',
        async (_label, payload, status) => {
          answer(frozen);
          answer(matrix);
          answer(payload, status);
          const html = await detail(compare());
          expect(html).toMatch(
            /مقایسه مبلغ پیشنهادها در دسترس نیست|خواندن مبلغ پیشنهادها برای مقایسه ممکن نشد/,
          );
          expect(html).not.toMatch(privateData);
          expect(html).not.toContain('تلاش دوباره');
          expect(html).not.toContain('مبلغ کل برای مقدار درخواستی');
          expect(html).not.toContain('اختلاف با کمترین مبلغ کل');
          expect(gateway).toHaveBeenCalledTimes(3);
        },
      );

      it('does not request bids after a denied evaluation or for mixed or provisional views', async () => {
        answer(frozen);
        answer(matrix, 403);
        expect(await detail(compare())).not.toMatch(privateData);
        expect(gateway).toHaveBeenCalledTimes(2);
        for (const extra of [{ ranked: 'QOT-1' }, { review: '1' }, { assess: '1' }]) {
          answer(frozen);
          expect(await detail({ ...compare(), ...extra })).not.toMatch(privateData);
        }
        answer(opened);
        expect(await detail(compare())).not.toMatch(privateData);
        expect(gateway).toHaveBeenCalledTimes(6);
      });

      it('rejects a comparison link after a role or organization switch', async () => {
        const link = compare();
        session.mockResolvedValueOnce(member('ORG-A', 'ORGANIZATION_ADMIN', 'SUPPLIER'));
        await expect(detail(link)).rejects.toThrow('not found');
        session.mockResolvedValueOnce(member('ORG-B', 'ORGANIZATION_ADMIN'));
        answer({ ...frozen, organizationId: 'ORG-B' });
        const html = await detail(link);
        expect(html).not.toMatch(privateData);
        expect(html).not.toContain('QOT-');
        expect(gateway).toHaveBeenCalledTimes(1);
      });
    });

    it('keeps audited review available without the draft for a buyer lacking the command role', async () => {
      mockDemandRoles = 'ORGANIZATION_ADMIN';
      process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'OPERATOR';
      const selection = await selectSecond();
      answer(frozen);
      answer(matrix);
      answer(review);
      const html = await detail(selection);
      expect(reviewPanel(html)).toContain('رتبه اول مشترک');
      expect(html).not.toMatch(/پیش‌نویس دلیل انتخاب|<textarea|rfq-ranked-answers|private-/);
    });

    it.each([200, 403])(
      'limits the rank-two draft to its audited answers (HTTP %i)',
      async (status) => {
        const quality = { ...rfq.criteria[0]!, weightBp: 5000 };
        const request = {
          ...frozen,
          criteria: [quality, { ...quality, code: 'DELIVERY', label: 'زمان تحویل' }],
        };
        const ranking = {
          ...matrix,
          rows: [
            { ...first, totalScaled: '10000000', tied: false },
            { ...second, rank: 2, tied: false },
            third,
          ],
        };
        answer(request);
        answer(ranking);
        const ranks = await detail(query());
        expect(ranks).not.toMatch(privateData);
        const selection = revealLinks(ranks)[1]!;
        answer(request);
        answer(ranking);
        answer(
          {
            ...review,
            items: items.map((item) => ({
              ...item,
              content: {
                ...item.content,
                answers: [
                  {
                    criterionCode: 'DELIVERY',
                    answer: item.quotationId === second.quotationId ? 'سه روز' : 'private-delivery',
                  },
                  {
                    criterionCode: 'QUALITY',
                    answer:
                      item.quotationId === second.quotationId ? '<درجه دو>' : 'private-quality',
                  },
                ],
              },
            })),
          },
          status,
        );
        const html = await detail(selection);
        expect(gateway.mock.calls.map(([, init]) => init.method)).toEqual([
          'GET',
          'GET',
          'GET',
          'GET',
          'GET',
        ]);
        expect(
          gateway.mock.calls.filter(([url]) => String(url).endsWith('/quotations')),
        ).toHaveLength(1);
        if (status === 403) {
          expect(html).toContain('جزئیات این پیشنهاد در دسترس نیست');
          expect(html).not.toMatch(privateData);
          expect(html).not.toMatch(reviewContent);
          expect(html).not.toMatch(/سه روز|درجه دو|<textarea/);
          return;
        }
        const panel = reviewPanel(html);
        expect(panel).toContain('رتبه نهایی</dt><dd>۲</dd>');
        expect(panel).toContain('ORG-C');
        expect(panel).toContain('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال');
        expect(panel).toContain('۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۹ ریال');
        const draftRow = expectDraft(html, true);
        const answers = draftRow.match(
          /<section[^>]*aria-labelledby="rfq-ranked-answers"[^>]*>([\s\S]*?)<\/section>/,
        )?.[1];
        expect(answers).toBeDefined();
        expect(
          Array.from(
            answers!.matchAll(/<dt\b[^>]*>(.*?)<\/dt><dd\b[^>]*>(.*?)<\/dd>/gs),
            ([, label, value]) => [label, value].map((text) => text!.replace(/<[^>]*>/g, '')),
          ),
        ).toEqual([
          ['کیفیت کالا · QUALITY', '&lt;درجه دو&gt;'],
          ['زمان تحویل · DELIVERY', 'سه روز'],
        ]);
        expect(html.replace(answers!, '')).not.toMatch(/سه روز|درجه دو/);
        expect(html).not.toMatch(/private-|ORG-[BDE]|QOT-4|۱٬۱۱۱|۳٬۳۳۳|۴٬۴۴۴/);
      },
    );

    it('waives justification only for an outright first and shows the full RFQ quantity', async () => {
      const ranked = {
        ...matrix,
        rows: [
          { ...first, totalScaled: '10000000', tied: false },
          { ...second, rank: 2, tied: false },
          third,
        ],
      };
      const request = { ...frozen, totalQuantity: 1000 };
      answer(request);
      answer(ranked);
      const selection = revealLinks(await detail(query()))[0]!;
      answer(request);
      answer(ranked);
      answer(review);
      const html = await detail(selection);
      const panel = reviewPanel(html);
      expect(panel).toContain('ORG-B');
      expect(panel).toContain('مقدار درخواستی</dt><dd>۱٬۰۰۰</dd>');
      expect(panel).toContain('۱٬۱۱۱٬۰۰۰ ریال');
      expect(panel).toContain('رتبه نهایی</dt><dd>۱</dd>');
      expect(panel).toContain('ثبت دلیل الزامی نیست');
      expectDraft(html, false);
      expectOnlyAnswer(html, first.quotationId);
      expect(html).not.toMatch(/ثبت دلیل الزامی است|ORG-[CDE]|۹٬۰۰۷/);
    });

    it('shows the exact full demand total only for the selected tied bid in shuffled results', async () => {
      const selection = await selectSecond();
      answer(frozen);
      answer(matrix);
      answer({
        ...review,
        items: items.map((item) =>
          item.quotationId === second.quotationId
            ? bid(second.quotationId, 'ORG-C', '3002399751580331')
            : item,
        ),
      });
      const html = await detail(selection);
      const panel = reviewPanel(html);
      expect(panel).toContain('مقدار درخواستی</dt><dd>۳</dd>');
      expect(panel).toContain('قیمت واحد</dt><dd><bdi>۳٬۰۰۲٬۳۹۹٬۷۵۱٬۵۸۰٬۳۳۱ ریال</bdi>');
      expect(panel).toContain(
        'مبلغ کل برای مقدار درخواستی</dt><dd><bdi>۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال</bdi>',
      );
      expect(html).not.toMatch(/۳٬۳۳۳|۹٬۹۹۹|۱۳٬۳۳۲|3002399751580331|9007199254740993/);
      expect(gateway).toHaveBeenCalledTimes(5);
    });

    function expectSecondQuotation(html: string): void {
      const panel = reviewPanel(html);
      expect(panel).toContain('رتبه نهایی</dt><dd>۱ (مشترک)</dd>');
      expect(panel).toContain('رتبه اول مشترک، ثبت دلیل الزامی است');
      expectDraft(html, true);
      expect(panel).toContain('مقدار درخواستی</dt><dd>۳</dd>');
      expect(panel).not.toContain('ثبت دلیل الزامی نیست');
      const row = html.match(/<li id="rfq-ranked-quotation">([\s\S]*?)<\/li>/)?.[1];
      expect(row).toContain('QOT-2');
      expect(row).toContain('ORG-C');
      expect(row).toContain('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال');
      expect(row).toContain('۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۹ ریال');
      expect(html.match(/۱ \(مشترک\)/g)).toHaveLength(2);
      expectOnlyAnswer(html, second.quotationId);
      expect(html).not.toMatch(/ORG-[BDE]|QOT-4|۱٬۱۱۱|۳٬۳۳۳|۴٬۴۴۴|\/award|\/purchase-orders/);
    }

    function expectRankedReads(...lastReads: ('evaluation' | 'quotations')[]): void {
      const base = 'http://gateway.test:3000/v1/rfqs/RFQ-1';
      const ranking = [base, base + '/evaluation'];
      const reviewPaths = [...ranking, base + '/quotations'];
      expect(gateway.mock.calls.map(([url]) => String(url))).toEqual(
        lastReads.flatMap((last) => (last === 'evaluation' ? ranking : reviewPaths)),
      );
      expectScopedReads(gateway.mock.calls, evaluator);
    }

    it('matches the second tied row by ID across shuffled bids and ignores unranked bids', async () => {
      const selection = await selectSecond();
      answer(frozen);
      answer(matrix);
      answer(review);
      const html = await detail(selection);
      expectSecondQuotation(html);
      expectRankedReads('evaluation', 'quotations');
    });

    it('replaces a tied review with a lower rank, then hides it without rereading bids', async () => {
      const selection = await selectSecond();
      answer(frozen);
      answer(matrix);
      answer(review);
      const tied = await detail(selection);
      expect(reviewPanel(tied)).toContain('ORG-C');
      const lower = revealLinks(tied)[1]!;
      answer(frozen);
      answer(matrix);
      answer(review);
      const html = await detail(lower);
      const panel = reviewPanel(html);
      expect(panel).toContain('ORG-D');
      expect(panel).toContain('۹٬۹۹۹ ریال');
      expect(panel).toContain('رتبه نهایی</dt><dd>۳</dd>');
      expect(panel).toContain('رتبه پایین‌تر از اول، ثبت دلیل الزامی است');
      expectDraft(html, true);
      expectOnlyAnswer(html, third.quotationId);
      expect(html).not.toMatch(/ORG-[BCE]|۹٬۰۰۷|ثبت دلیل الزامی نیست/);

      answer(frozen);
      answer(matrix);
      const hidden = await detail(clearedQuery(html));
      expect(hidden).not.toMatch(privateData);
      expect(hidden).not.toMatch(reviewContent);
      expect(gateway).toHaveBeenCalledTimes(10);
    });

    it('refreshes the selection without echoing its tag until the ranking can be verified', async () => {
      const selection = await selectSecond();
      answer(frozen);
      answer(matrix, 503);
      const failed = await detail(selection);
      expect(failed).not.toMatch(privateData);
      expect(failed).not.toMatch(/QOT-|ranked=|<textarea|\/award|\/purchase-order/);
      expect(failed).not.toContain(selection.ranked);

      answer(frozen);
      answer(matrix);
      answer(review);
      expectSecondQuotation(await retryDetail(failed, selection));
      expectRankedReads('evaluation', 'evaluation', 'quotations');
    });

    it.each([408, 429, 503])('retries the same tied quotation after HTTP %i', async (status) => {
      const selection = await selectSecond();
      answer(frozen);
      answer(matrix);
      answer(review, status);
      const failed = await detail(selection);
      clearedQuery(failed);
      expect(gateway).toHaveBeenCalledTimes(5);

      answer(frozen);
      answer(matrix);
      answer({ ...review, items: [...items].reverse() });
      const recovered = await followRetry(failed, selection);
      expectSecondQuotation(recovered);
      clearedQuery(recovered);
      expectRankedReads('evaluation', 'quotations', 'quotations');
    });

    it.each([
      ['access is revoked', review, 403],
      ['the quotation is removed', { ...review, count: 3, items: items.slice(0, 3) }, 200],
    ] as const)(
      'withholds quotation terms and purchase actions when %s before retry',
      async (_reason, payload, status) => {
        const selection = await selectSecond();
        answer(frozen);
        answer(matrix);
        answer(review, 503);
        const failed = await detail(selection);

        answer(frozen);
        answer(matrix);
        answer(payload, status);
        const denied = await followRetry(failed, selection);
        expect(denied).toContain('جزئیات این پیشنهاد در دسترس نیست');
        expect(denied).not.toMatch(privateData);
        expect(denied).not.toMatch(reviewContent);
        expect(denied).not.toMatch(/<textarea|\/award|\/purchase-order/);
        clearedQuery(denied);
        expectRankedReads('evaluation', 'quotations', 'quotations');
      },
    );

    it.each([
      ['foreign RFQ', { ...review, rfqId: 'RFQ-2' }, 200],
      [
        'peer total above the monetary limit',
        { ...review, items: [bid('QOT-3', 'ORG-D', '9223372036854775807'), ...items.slice(1)] },
        200,
      ],
      ['missing selection', { ...review, count: 3, items: items.slice(0, 3) }, 200],
      ['missing peer', { ...review, count: 3, items: items.slice(1) }, 200],
      [
        'duplicate ID',
        { ...review, items: [...items.slice(1), bid('QOT-2', 'ORG-D', '3333')] },
        200,
      ],
      ['sealed', { ...review, opened: false, count: 0, items: [] }, 200],
      ['sealed with bid contents', { ...review, opened: false }, 200],
      ['unauthenticated', review, 401],
      ['denied', review, 403],
      ['missing', review, 404],
    ] as const)('withholds details on %s', async (_label, payload, status) => {
      const selection = await selectSecond();
      answer(frozen);
      answer(matrix);
      answer(payload, status);
      const html = await detail(selection);
      expect(html).toMatch(/جزئیات این پیشنهاد در دسترس نیست|خواندن جزئیات پیشنهاد ممکن نشد/);
      expect(html).not.toContain('تلاش دوباره');
      expect(html).not.toMatch(privateData);
      expect(html).not.toMatch(reviewContent);
      clearedQuery(html);
      expect(gateway).toHaveBeenCalledTimes(5);
    });

    it.each([
      ['foreign matrix', frozen, { ...matrix, rfqId: 'RFQ-2' }, 200],
      ['expired session', frozen, matrix, 401],
      ['denied matrix', frozen, matrix, 403],
      ['provisional ranks', opened, matrix, 200],
    ] as const)('skips the quotation read for %s', async (_label, detailRow, data, status) => {
      const selection = await selectSecond();
      answer(detailRow);
      answer(data, status);
      const html = await detail(selection);
      expect(html).not.toContain('ranked=');
      expect(html).not.toContain('تلاش دوباره');
      expect(html).not.toMatch(privateData);
      expect(html).not.toMatch(reviewContent);
      expect(gateway).toHaveBeenCalledTimes(4);
    });

    it('rejects raw IDs and duplicate selectors before reading bids', async () => {
      const selection = await selectSecond();
      const tag = String(selection.ranked);
      for (const ranked of ['QOT-2', [tag, tag]]) {
        answer(frozen);
        answer(matrix);
        expect(await detail({ ...selection, ranked })).toContain(
          'جزئیات این پیشنهاد در دسترس نیست',
        );
      }
      expect(gateway).toHaveBeenCalledTimes(6);
    });

    it('rejects a valid selector on another RFQ or after a tied row is replaced', async () => {
      const selection = await selectSecond();
      const id = 'RFQ-2';
      answer({ ...frozen, id });
      answer({ ...matrix, rfqId: id });
      const other = await RfqPage({
        params: Promise.resolve({ id }),
        searchParams: Promise.resolve(selection),
      });
      expect(renderToStaticMarkup(other)).toContain('جزئیات این پیشنهاد در دسترس نیست');
      answer(frozen);
      answer({ ...matrix, rows: [first, { ...second, quotationId: 'QOT-4' }, third] });
      const stale = await detail(selection);
      expect(stale).toContain('جزئیات این پیشنهاد در دسترس نیست');
      expect(stale).not.toContain(selection.ranked);
      expect(stale).not.toMatch(reviewContent);
      expect(stale).not.toMatch(privateData);
      clearedQuery(stale);
      expect(gateway).toHaveBeenCalledTimes(6);
    });

    it('never falls back to full review or scoring on mixed requests', async () => {
      const selection = await selectSecond();
      answer(frozen);
      await detail({ ...selection, evaluation: undefined, review: '1' });
      answer(frozen);
      await detail({ ...selection, assess: '1' });
      expect(gateway).toHaveBeenCalledTimes(4);
    });

    it('rechecks role and tenant on a previously valid link', async () => {
      const selection = await selectSecond();
      session.mockResolvedValueOnce(member('ORG-A', 'ORGANIZATION_ADMIN', 'SUPPLIER'));
      await expect(detail(selection)).rejects.toThrow('not found');
      session.mockResolvedValueOnce(member('ORG-B', 'ORGANIZATION_ADMIN'));
      answer({ ...frozen, organizationId: 'ORG-B' });
      expect(await detail(selection)).not.toMatch(/QOT-|ORG-C|تلاش دوباره/);
      expect(gateway).toHaveBeenCalledTimes(3);
      session.mockResolvedValueOnce(member('ORG-B', 'ORGANIZATION_ADMIN'));
      answer(review, 503);
      const stale = await detail(selection);
      expect(stale).not.toMatch(/QOT-|ORG-C|تلاش دوباره/);
      expect(stale).not.toMatch(privateData);
      expect(gateway).toHaveBeenCalledTimes(4);
    });
  });

  it('only confirms a matching finalization and reuses the key after an uncertain reply', async () => {
    const form = await finalizeForm();
    answer({ ...frozen, organizationId: 'ORG-B' });
    const state = await submitFinalization(null, form);
    expect(state).toMatchObject({ kind: 'UNCONFIRMED' });
    answer(frozen);
    await expect(submitFinalization(state, form)).rejects.toThrow(/evaluation=1/);
    expect(gateway).toHaveBeenCalledTimes(4);
    const keys = gateway.mock.calls.slice(2).map(([url, init]) => {
      expect(String(url)).toBe('http://gateway.test:3000/v1/rfqs/RFQ-1/evaluate');
      expect(init).toMatchObject({ method: 'POST', body: JSON.stringify({ expectedVersion: 3 }) });
      const headers = new Headers(init.headers);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      return headers.get('idempotency-key');
    });
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it('refuses missing consent, csrf, unsigned fields, lost authority and a switch of tenant', async () => {
    const form = await finalizeForm();
    form.delete('confirm');
    expect(await submitFinalization(null, form)).toEqual({ kind: 'RELOAD' });
    form.set('confirm', 'freeze');
    form.set('winner', 'QOT-1');
    expect(await submitFinalization(null, form)).toEqual({ kind: 'RELOAD' });
    form.delete('winner');
    session.mockResolvedValueOnce(member('ORG-B', 'ORGANIZATION_ADMIN'));
    expect(await submitFinalization(null, form)).toEqual({ kind: 'RELOAD' });
    session.mockResolvedValueOnce(member('ORG-A', 'SUPPLIER'));
    expect(await submitFinalization(null, form)).toEqual({ kind: 'RELOAD' });
    form.delete(CSRF_FIELD);
    expect(await submitFinalization(null, form)).toEqual({ kind: 'RELOAD' });
    expect(gateway).toHaveBeenCalledTimes(2);
  });

  it('only reads the audited matrix on demand and preserves exact scores and shared ranks', async () => {
    answer(opened);
    const link = await detail();
    expect(link).toContain('evaluation=1');
    expect(link).toContain('#rfq-evaluation');
    expect(gateway).toHaveBeenCalledTimes(1);
    answer(opened);
    answer(matrix);
    const html = await detail(query());
    expect(gateway).toHaveBeenCalledTimes(3);
    const [url, init] = gateway.mock.calls[2]!;
    expect(String(url)).toBe('http://gateway.test:3000/v1/rfqs/RFQ-1/evaluation');
    expect(init).toMatchObject({
      method: 'GET',
      cache: 'no-store',
      redirect: 'manual',
      body: undefined,
    });
    const headers = new Headers(init.headers);
    expect(headers.get('x-organization-id')).toBe('ORG-A');
    expect(headers.get('authorization')).toBe(`Bearer ${evaluator.accessToken}`);
    expect(headers.has('idempotency-key')).toBe(false);
    expect(html).toContain('ارزیابی برای بررسی نهایی آماده است');
    expect(html.match(/۹٫۲۹/g)).toHaveLength(2);
    expect(html.match(/۱ \(مشترک\)/g)).toHaveLength(2);
    expect(html).toMatch(/QOT-1.*QOT-2.*QOT-3.*>۰<.*رتبه موقت.*>۳</);
    expect(html).not.toMatch(/sealed-marker|قیمت واحد|\/award|\/purchase-orders/);
  });

  it.each([
    {
      criteria: [{ ...rfq.criteria[0]!, maxScore: 1_000_000 }],
      limit: '1000000000000',
      excess: '1000000000001',
      display: '۱۰۰۰۰۰۰',
    },
    {
      criteria: [
        { ...rfq.criteria[0]!, weightBp: 8000 },
        { code: 'SPEC', label: 'انطباق', weightBp: 2000, scoringMethod: 'PASS_FAIL', maxScore: 1 },
      ],
      limit: '8200000',
      excess: '8200001',
      display: '۸٫۲',
    },
  ])(
    'accepts the frozen maximum $limit and rejects one unit above it',
    async ({ criteria, limit, excess, display }) => {
      const renderScore = async (totalScaled: string): Promise<string> => {
        answer({ ...opened, criteria });
        answer({ ...matrix, rows: [{ ...first, tied: false, totalScaled }] });
        return detail(query());
      };
      const accepted = await renderScore(limit);
      expect(accepted).toContain('ارزیابی برای بررسی نهایی آماده است');
      expect(accepted).toContain(`>${display}<`);
      const rejected = await renderScore(excess);
      expect(rejected).toContain('مشاهده ارزیابی ممکن نشد');
      expect(rejected).not.toMatch(/QOT-|برای بررسی نهایی آماده است/);
    },
  );

  const manual = (weightBp: number, maxScore = 1) => ({
    ...rfq.criteria[0]!,
    weightBp,
    maxScore,
  });
  const pass = (weightBp: number) => ({
    ...manual(weightBp),
    code: 'SPEC',
    scoringMethod: 'PASS_FAIL',
  });
  it.each([
    { criteria: [pass(10000)], valid: '1000000', invalid: '500000' },
    { criteria: [manual(10000)], valid: '500000', invalid: '500001' },
    { criteria: [pass(7000), { ...pass(3000), code: 'FIT' }], valid: '300000', invalid: '400000' },
    { criteria: [manual(2000), pass(8000)], valid: '802000', invalid: '500000' },
    {
      criteria: [manual(6000), { ...manual(4000), code: 'FIT' }],
      valid: '994000',
      invalid: '998000',
    },
    { criteria: [manual(9999, 1000000), pass(1)], valid: '999899990101', invalid: '999899990100' },
  ])(
    'checks attainable increments across frozen criteria %#',
    async ({ criteria, valid, invalid }) => {
      const renderScore = async (totalScaled: string): Promise<string> => {
        answer({ ...opened, criteria });
        answer({
          ...matrix,
          rows: [
            { ...first, tied: false, totalScaled },
            { ...third, rank: 2 },
          ],
        });
        return detail(query());
      };
      expect(await renderScore(valid)).toContain('ارزیابی برای بررسی نهایی آماده است');
      const rejected = await renderScore(invalid);
      expect(rejected).toContain('مشاهده ارزیابی ممکن نشد');
      expect(rejected).not.toContain('QOT-');
    },
  );

  it('rejects oversized totals before bigint conversion', async () => {
    const totalScaled = '9'.repeat(4096);
    answer(opened);
    answer({
      ...matrix,
      rows: [
        { ...first, tied: false, totalScaled },
        { ...third, rank: 2 },
      ],
    });
    const original = globalThis.BigInt;
    const convert = jest.fn(original);
    globalThis.BigInt = Object.assign(convert, {
      asIntN: original.asIntN,
      asUintN: original.asUintN,
    });
    try {
      const html = await detail(query());
      expect(convert).not.toHaveBeenCalledWith(totalScaled);
      expect(html).toContain('مشاهده ارزیابی ممکن نشد');
      expect(html).not.toMatch(/QOT-|برای بررسی نهایی آماده است/);
    } finally {
      globalThis.BigInt = original;
    }
  });

  it.each([
    ['PENDING_QUALIFICATION', 'بررسی صلاحیت برخی پیشنهادها', matrix.rows],
    ['INCOMPLETE_SCORING', 'امتیازدهی به برخی پیشنهادهای واجد شرایط', matrix.rows],
    ['NO_QUALIFIED_QUOTATIONS', 'هیچ پیشنهادی تأیید صلاحیت نشده', []],
  ] as const)('explains %s without discarding completed scores', async (blocker, message, rows) => {
    answer(opened);
    answer({ ...matrix, ready: false, readinessBlockedBy: blocker, rows });
    const html = await detail(query());
    expect(html).toContain(message);
    expect(html).toContain(rows.length ? 'QOT-1' : 'هنوز امتیاز کاملی');
    expect(html).not.toContain('برای بررسی نهایی آماده است');
    expect(html).not.toContain('نهایی کردن ارزیابی');
  });

  it.each([
    { rfqId: 'RFQ-2' },
    { organizationId: 'ORG-B' },
    { ready: false },
    { readinessBlockedBy: 'PENDING_QUALIFICATION' },
    { ready: false, readinessBlockedBy: 'NO_QUALIFIED_QUOTATIONS' },
    { ownScoring: [{ quotationId: 'QOT-4', revisions: null }] },
    {
      ready: false,
      readinessBlockedBy: 'INCOMPLETE_SCORING',
      ownScoring: [
        { quotationId: 'QOT-4', revisions: [{ criterionCode: 'QUALITY', revision: 1 }] },
      ],
    },
    { rows: [] },
    { rows: [first, first] },
    { rows: [first, { ...second, tied: false }] },
    { rows: [first, second, { ...third, rank: 2 }] },
    { rows: [first, second, { ...third, totalScaled: '9300000' }] },
    { rows: [first, second, { ...third, totalScaled: '0.1' }] },
    { rows: [first, second, { ...third, unitPriceMinor: 'private-price' }] },
  ])('rejects the entire inconsistent or overexposed matrix %#', async (change) => {
    answer(opened);
    answer({ ...matrix, ...change });
    const html = await detail(query());
    expect(html).toContain('مشاهده ارزیابی ممکن نشد');
    expect(html).not.toMatch(/QOT-|private-price|ORG-B|برای بررسی نهایی آماده است/);
  });

  it.each([403, 404, 409, 422, 503])('respects evaluator denial or failure %i', async (status) => {
    answer(opened);
    answer({ ...matrix, reason: 'private-conflict' }, status);
    const html = await detail(query());
    expect(html).toMatch(/دسترسی به ارزیابی این استعلام|مشاهده ارزیابی ممکن نشد/);
    expect(html).not.toMatch(/QOT-|private-conflict|برای بررسی نهایی آماده است/);
    expect(gateway).toHaveBeenCalledTimes(2);
  });

  it.each([
    rfq,
    { ...opened, version: 2, status: 'CLOSED' },
    { ...opened, version: 5, status: 'AWARDED' },
    { ...opened, organizationId: 'ORG-B' },
  ])('skips foreign or ineligible RFQ %#', async (row) => {
    answer(row);
    expect(await detail(query())).not.toContain('rfq-evaluation');
    expect(gateway).toHaveBeenCalledTimes(1);
  });
  it('drops the previous organization’s request after switching tenants', async () => {
    session.mockResolvedValue(member('ORG-B', 'ORGANIZATION_ADMIN'));
    answer({ ...opened, organizationId: 'ORG-B' });
    expect(await detail(query())).toContain('مشاهده ارزیابی');
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(new Headers(gateway.mock.calls[0]![1].headers).get('x-organization-id')).toBe('ORG-B');
  });
  it.each([{ ctx: undefined }, { side: undefined }, { evaluation: ['1', '1'] }, { review: '1' }])(
    'does not disclose either projection for ambiguous intent %#',
    async (change) => {
      answer(opened);
      await detail({ ...query(), ...change });
      expect(gateway).toHaveBeenCalledTimes(1);
    },
  );
  it('blocks disabled RFQ before discovery', async () => {
    startDeployment(procurementProfile);
    await expect(detail(query())).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
  });
  it.each([
    member('ORG-A', 'ORGANIZATION_ADMIN', 'SUPPLIER'),
    member('ORG-A', 'ORGANIZATION_ADMIN', 'AUDITOR'),
    platformMember('ORGANIZATION_ADMIN'),
  ])('rejects conflicted roles before discovery %#', async (actor) => {
    session.mockResolvedValue(actor);
    await expect(detail(query())).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
  });
});

describe('buyer quotation review', () => {
  const receivedAt = '2026-12-17T08:00:00.000Z';
  const openedRfq = { ...rfq, closedAt: rfq.quotationClosingAt, version: 3, status: 'EVALUATING' };
  const bid = {
    receivedAt,
    quotationId: 'QOT-1',
    supplierOrganizationId: 'ORG-B',
    status: 'SUBMITTED',
    content: {
      unitPriceMinor: '9007199254740993',
      answers: [{ criterionCode: 'QUALITY', answer: '<private-answer>' }],
      note: 'private-note',
    },
  };
  const review = { rfqId: rfq.id, count: 1, opened: true, items: [bid] };
  const query = (): Query => ({ ctx: pageContext(buyer), side: 'BUYER', review: '1' });
  const privateBid =
    /private-answer|private-note|ORG-B|QOT-1|9007199254740993|۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳/;

  describe('opened quotation comparison', () => {
    const quality = { ...rfq.criteria[0]!, weightBp: 5000 };
    const delivery = { ...quality, code: 'DELIVERY', label: 'زمان تحویل' };
    // Seven units at the first bid's price reach the exact signed 64-bit rial limit.
    const source = { ...openedRfq, totalQuantity: 7, criteria: [quality, delivery] };
    const items = [
      {
        ...bid,
        content: {
          ...bid.content,
          unitPriceMinor: '1317624576693539401',
          answers: [...bid.content.answers, { criterionCode: delivery.code, answer: 'سه روز' }],
        },
      },
      {
        ...bid,
        quotationId: 'QOT-2',
        supplierOrganizationId: 'ORG-C',
        content: {
          unitPriceMinor: bid.content.unitPriceMinor,
          answers: [
            { criterionCode: delivery.code, answer: 'پنج روز' },
            { criterionCode: quality.code, answer: 'second-quality' },
          ],
        },
      },
    ];
    function expectNoComparison(html: string): void {
      expect(html).not.toMatch(/مقایسه پیشنهادها|قیمت کل|QOT-2|second-quality|پنج روز|ORG-C/);
      expect(html).not.toMatch(/۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳|9007199254740993/);
      expect(html).not.toMatch(/۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷|9223372036854775807/);
      expect(html).not.toMatch(/۶۳٬۰۵۰٬۳۹۴٬۷۸۳٬۱۸۶٬۹۵۱|63050394783186951/);
    }

    it('aligns exact published-quantity totals and answers by bid with only the audited reads', async () => {
      answer(source);
      answer({ ...review, count: items.length, items });
      const html = await detail(query());
      expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
        'http://gateway.test:3000/v1/rfqs/RFQ-1',
        'http://gateway.test:3000/v1/rfqs/RFQ-1/quotations',
      ]);
      const table = html.match(
        /<table\b[^>]*><caption[^>]*>مقایسه پیشنهادها[\s\S]*?<\/table>/,
      )?.[0];
      expect(table).toBeDefined();
      expect(table).not.toMatch(/private-note|ORG-B|ORG-C/);
      const rows = Array.from(table!.matchAll(/<tr\b[^>]*>(.*?)<\/tr>/gs), ([, row]) =>
        Array.from(row!.matchAll(/<t[hd]\b[^>]*>(.*?)<\/t[hd]>/gs), ([, cell]) =>
          cell!.replace(/<[^>]*>/g, ''),
        ),
      );
      expect(rows).toEqual([
        ['شناسه پیشنهاد', 'QOT-1', 'QOT-2'],
        ['قیمت واحد', '۱٬۳۱۷٬۶۲۴٬۵۷۶٬۶۹۳٬۵۳۹٬۴۰۱ ریال', '۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال'],
        ['قیمت کل', '۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷ ریال', '۶۳٬۰۵۰٬۳۹۴٬۷۸۳٬۱۸۶٬۹۵۱ ریال'],
        ['کیفیت کالاQUALITY', '&lt;private-answer&gt;', 'second-quality'],
        ['زمان تحویلDELIVERY', 'سه روز', 'پنج روز'],
      ]);
    });

    it.each(['1317624576693539402', '9223372036854775808', '0', '-1'])(
      'withholds both bids when a unit price or its total is out of range (%s)',
      async (unitPriceMinor) => {
        const invalid = { ...items[0]!, content: { ...items[0]!.content, unitPriceMinor } };
        answer(source);
        answer({ ...review, count: 2, items: [invalid, items[1]] });
        const html = await detail(query());
        expect(html).toContain('بررسی پیشنهادها ممکن نشد');
        expectNoComparison(html);
        expect(html).not.toMatch(/QOT-1|private-answer|private-note/);
      },
    );

    it('ignores embedded bids until the buyer explicitly requests review', async () => {
      answer({ ...source, quotations: items });
      expectNoComparison(await detail());
      expect(gateway).toHaveBeenCalledTimes(1);
    });

    it('shows only receipts for two sealed bids', async () => {
      answer({
        ...rfq,
        totalQuantity: source.totalQuantity,
        criteria: source.criteria,
        quotations: items,
      });
      answer({ ...review, opened: false, count: 2, items: [{ receivedAt }, { receivedAt }] });
      const html = await detail(query());
      expect(html).toContain('زمان دریافت پیشنهاد');
      expectNoComparison(html);
      expect(gateway).toHaveBeenCalledTimes(2);
    });

    it('limits supplier review links to the supplier’s own receipt', async () => {
      session.mockResolvedValueOnce(supplier);
      answer({ ...source, quotations: items });
      answerNoQuotation();
      const html = await detail({ ...query(), ctx: pageContext(supplier), side: 'SUPPLIER' });
      expectNoComparison(html);
      expectSupplierDetailReads(0);
    });

    it('rejects review for a buyer in another organization before reading bids', async () => {
      const foreign = member('ORG-D', 'PROCUREMENT_USER');
      session.mockResolvedValueOnce(foreign);
      answer({ ...source, quotations: items });
      const html = await detail({ ...query(), ctx: pageContext(foreign) });
      expect(html).toContain('استعلام یافت نشد');
      expectNoComparison(html);
      expect(gateway).toHaveBeenCalledTimes(1);
    });
  });

  describe('evaluation commands', () => {
    const evaluatorId = 'USR_ONE';
    function evaluatorSession(organizationId: string, ...roles: string[]): WebSession {
      return {
        ...member(organizationId, ...roles),
        accessToken: actingAccessToken(organizationId, roles, { rasta_uid: evaluatorId }),
      };
    }
    const evaluator = evaluatorSession('ORG-A', 'PROCUREMENT_USER');
    beforeEach(() => {
      session.mockResolvedValue(evaluator);
    });

    const matrix = {
      rfqId: rfq.id,
      ready: false,
      readinessBlockedBy: 'PENDING_QUALIFICATION',
      ownScoring: [],
      rows: [],
    };
    const receipt = {
      rfqId: rfq.id,
      quotationId: bid.quotationId,
      revision: 1,
      decidedAt: receivedAt,
      decision: 'QUALIFIED',
    };
    function decisionTag(
      key: string,
      decision: string,
      reason: string | null,
      {
        organizationId = rfq.organizationId,
        actorId = evaluatorId,
        rfqId = rfq.id,
        quotationId = bid.quotationId,
      } = {},
    ): string {
      return createHmac('sha256', key)
        .update(
          JSON.stringify([
            'rfq-decision:v1',
            organizationId,
            actorId,
            rfqId,
            quotationId,
            decision,
            reason,
          ]),
        )
        .digest('hex');
    }

    function answerDecision(
      decision: string,
      reason: string | null,
      quotationId = bid.quotationId,
    ): void {
      gateway.mockImplementationOnce(async (_url: unknown, init: RequestInit) => {
        const key = new Headers(init.headers).get('idempotency-key');
        if (!key) throw new Error('Missing evaluation key');
        const decisionCommandTag = decisionTag(key, decision, reason, { quotationId });
        return Response.json(
          { ...receipt, quotationId, decision, decisionCommandTag },
          { status: 201 },
        );
      });
    }

    function scoreReceipt(
      key: string,
      criterion: string,
      scaled: number,
      previous: number,
      organizationId = rfq.organizationId,
    ) {
      return {
        ...receipt,
        decision: 'SCORED',
        scoreRevision: previous + 1,
        scoreCommandTag: createHmac('sha256', key)
          .update(
            JSON.stringify([
              'rfq-score:v1',
              organizationId,
              rfq.id,
              bid.quotationId,
              criterion,
              scaled,
              previous,
            ]),
          )
          .digest('hex'),
      };
    }

    function answerScore(scaled: number, previous: number, criterion = 'QUALITY'): void {
      gateway.mockImplementationOnce(async (_url: unknown, init: RequestInit) => {
        const key = new Headers(init.headers).get('idempotency-key');
        if (!key) throw new Error('Missing scoring key');
        return Response.json(scoreReceipt(key, criterion, scaled, previous), { status: 201 });
      });
    }

    const assess = (): Query => ({ ...query(), assess: '1' });
    const binary = {
      ...openedRfq,
      criteria: [{ ...rfq.criteria[0]!, scoringMethod: 'PASS_FAIL', maxScore: 1 }],
    };

    function evaluationForms(html: string, decision: string): FormData[] {
      return Array.from(html.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/g))
        .filter(([markup]) => markup.includes('name="decision"'))
        .map(([markup]) => {
          const form = new FormData();
          for (const [, key, value] of markup.matchAll(
            /<input[^>]*name="([^"]+)" value="([^"]*)"/g,
          )) {
            form.append(key!, value!);
          }
          form.set('decision', decision);
          return form;
        });
    }

    const cell = { criterionCode: 'QUALITY', revision: 2 };
    const own = { quotationId: bid.quotationId, revisions: [cell] };
    const ranked = { quotationId: bid.quotationId, totalScaled: '1000000', rank: 1, tied: false };
    async function formFor(
      decision = 'QUALIFIED',
      source = openedRfq,
      revision = 0,
    ): Promise<FormData> {
      answer(source);
      answer(review);
      answer({
        ...matrix,
        ...(revision && {
          ready: true,
          readinessBlockedBy: null,
          rows: [ranked],
          ownScoring: [{ ...own, revisions: [{ ...cell, revision }] }],
        }),
      });
      const forms = evaluationForms(await detail(assess()), decision);
      expect(forms).toHaveLength(1);
      return forms[0]!;
    }
    function lastKey(command: unknown): string {
      const [url, init] = gateway.mock.calls.at(-1)!;
      expect(String(url)).toBe('http://gateway.test:3000/v1/rfqs/RFQ-1/evaluations');
      expect(init).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'manual' });
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + evaluator.accessToken);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      expect(Number(headers.get('idempotency-replay-deadline'))).toBeGreaterThan(Date.now());
      expect(JSON.parse(init.body)).toEqual(command);
      const key = headers.get('idempotency-key');
      if (!key) throw new Error('No retry key');
      return key;
    }

    it('requires explicit intent, an opened review and live evaluator access', async () => {
      answer(openedRfq);
      answer(review);
      const html = await detail(query());
      expect(html).toContain('assess=1');
      expect(html).not.toContain('ثبت تصمیم ارزیابی');
      expect(gateway).toHaveBeenCalledTimes(2);
      answer(openedRfq);
      answer({ ...review, opened: false, items: [{ receivedAt }] });
      expect(await detail(assess())).not.toContain('ثبت تصمیم ارزیابی');
      expect(gateway).toHaveBeenCalledTimes(4);
      answer(openedRfq);
      answer(review);
      answer({ code: 'FORBIDDEN', message: 'private-conflict', correlationId: 'COR-1' }, 403);
      const denied = await detail(assess());
      expect(denied).toContain('دسترسی به ثبت ارزیابی تأیید نشد');
      expect(denied).not.toMatch(/ثبت تصمیم ارزیابی|private-conflict/);
      expect(String(gateway.mock.calls[6]![0])).toBe(
        'http://gateway.test:3000/v1/rfqs/RFQ-1/evaluation',
      );
    });

    it.each([
      { quotationId: 'QOT-2', totalScaled: '10000' },
      { quotationId: bid.quotationId, totalScaled: '10000001' },
    ])('withholds every form for an unknown quotation or excessive total %#', async (row) => {
      answer(openedRfq);
      answer(review);
      answer({
        ...matrix,
        ready: true,
        readinessBlockedBy: null,
        rows: [{ ...row, rank: 1, tied: false }],
      });
      expect(await detail(assess())).not.toContain('ثبت تصمیم ارزیابی');
    });

    it('withholds evaluation forms for a fractional pass', async () => {
      answer(binary);
      answer(review);
      answer({
        ...matrix,
        ready: true,
        readinessBlockedBy: null,
        rows: [{ ...ranked, totalScaled: '500000' }],
      });
      expect(evaluationForms(await detail(assess()), 'SCORED')).toHaveLength(0);
    });

    it.each(['PENDING_QUALIFICATION', 'INCOMPLETE_SCORING'])(
      'requires an unranked opened bid for %s before issuing any forms',
      async (readinessBlockedBy) => {
        const partial = { ...matrix, readinessBlockedBy, rows: [ranked] };
        answer(openedRfq);
        answer(review);
        answer(partial);
        const denied = await detail(assess());
        expect(denied).toContain('دسترسی به ثبت ارزیابی تأیید نشد');
        expect(evaluationForms(denied, 'SCORED')).toHaveLength(0);

        answer(openedRfq);
        answer({
          ...review,
          count: 2,
          items: [bid, { ...bid, quotationId: 'QOT-2', supplierOrganizationId: 'ORG-C' }],
        });
        answer(partial);
        expect(evaluationForms(await detail(assess()), 'SCORED')).toHaveLength(2);
      },
    );

    it('cannot count an already qualified recusal as pending qualification', async () => {
      answer(openedRfq);
      answer({
        ...review,
        count: 2,
        items: [bid, { ...bid, quotationId: 'QOT-2', supplierOrganizationId: 'ORG-C' }],
      });
      answer({
        ...matrix,
        rows: [ranked],
        ownScoring: [{ quotationId: 'QOT-2', revisions: null }],
      });
      expect(evaluationForms(await detail(assess()), 'SCORED')).toHaveLength(0);
    });

    it('uses a distinct signed request per reviewed quotation and never sends its contents', async () => {
      const bids = [bid, { ...bid, quotationId: 'QOT-2', supplierOrganizationId: 'ORG-C' }];
      answer(openedRfq);
      answer({ ...review, count: 2, items: bids });
      answer(matrix);
      const forms = evaluationForms(await detail(assess()), 'QUALIFIED');
      expect(forms).toHaveLength(2);
      const keys = new Set<string>();
      for (const [index, { quotationId }] of bids.entries()) {
        answer(openedRfq);
        answerDecision('QUALIFIED', null, quotationId);
        expect(await submitEvaluation(null, forms[index]!)).toMatchObject({ kind: 'RECORDED' });
        keys.add(lastKey({ kind: 'QUALIFICATION', qualified: true, quotationId }));
      }
      expect(keys.size).toBe(2);
    });

    it('will not retry an unresolved submission past its signed deadline', async () => {
      const form = await formFor();
      answer(openedRfq);
      gateway.mockRejectedValueOnce(new Error('lost'));
      const unknown = await submitEvaluation(null, form);
      expect(unknown.kind).toBe('UNCONFIRMED');
      gateway.mockClear();
      const later = Date.now() + demandReplayWindowSeconds() * 1000;
      const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
      try {
        expect(await submitEvaluation(null, form)).toEqual({ kind: 'RELOAD' });
        expect(await submitEvaluation(unknown, form)).toEqual(unknown);
        expect(gateway).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    });

    it('rejects disabled, mixed supplier, oversight, changed tenant, subject and login before any gateway call', async () => {
      const form = await formFor();
      gateway.mockClear();
      process.env.RASTA_PROVINCE_PROFILE = procurementProfile;
      expect(await submitEvaluation(null, form)).toEqual({ kind: 'RELOAD' });
      process.env.RASTA_PROVINCE_PROFILE = rfqProfile;
      for (const actor of [
        evaluatorSession('ORG-A', 'SUPPLIER', 'PROCUREMENT_USER'),
        evaluatorSession('ORG-A', 'AUDITOR', 'PROCUREMENT_USER'),
        evaluatorSession('ORG-B', 'PROCUREMENT_USER'),
        ...[{ sub: buyer.subject }, { rasta_uid: 'USR_TWO' }].map((claims) => ({
          ...buyer,
          accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER'], claims),
        })),
        { ...evaluator, subject: 'changed' },
        { ...evaluator, csrfToken: 'new-session' },
      ]) {
        session.mockResolvedValue(actor);
        form.set(CSRF_FIELD, actor.csrfToken);
        expect(await submitEvaluation(null, form)).toEqual({ kind: 'RELOAD' });
      }
      expect(gateway).not.toHaveBeenCalled();
    });

    it('refuses substituted IDs, CSRF, duplicate controls, unsigned changes and out-of-scope reasons', async () => {
      const form = await formFor();
      gateway.mockClear();
      for (const key of [
        CSRF_FIELD,
        BASELINE_FIELD,
        'decision',
        'quotationId',
        'rfqId',
        'organizationId',
        'reasonCode',
        'submission',
      ]) {
        const original = form.get(key);
        form.append(key, 'change');
        expect(await submitEvaluation(null, form)).toEqual({ kind: 'RELOAD' });
        form.delete(key);
        if (original !== null) form.set(key, original);
      }
      form.set('decision', 'DISQUALIFIED');
      form.set('reasonCode', 'CONFLICT_OF_INTEREST');
      expect(await submitEvaluation(null, form)).toEqual({ kind: 'RELOAD' });
      form.set('decision', 'RECUSED');
      form.set('reasonCode', 'NOT_ELIGIBLE');
      expect(await submitEvaluation(null, form)).toEqual({ kind: 'RELOAD' });
      form.set('reasonCode', 'OTHER');
      form.set(CSRF_FIELD, 'invalid');
      expect(await submitEvaluation(null, form)).toEqual({ kind: 'RELOAD' });
      form.set(CSRF_FIELD, buyer.csrfToken);
      form.set(BASELINE_FIELD, String(form.get(BASELINE_FIELD)) + 'x');
      expect(await submitEvaluation(null, form)).toEqual({ kind: 'RELOAD' });
      expect(gateway).not.toHaveBeenCalled();
    });

    it('checks current lifecycle, owner and RFQ again, and respects a live write refusal', async () => {
      const form = await formFor();
      gateway.mockClear();
      for (const changed of [
        rfq,
        { ...openedRfq, id: 'RFQ-2' },
        { ...openedRfq, organizationId: 'ORG-B' },
      ]) {
        answer(changed);
        expect(await submitEvaluation(null, form)).toEqual({ kind: 'RELOAD' });
      }
      expect(gateway.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'GET', 'GET']);
      answer(openedRfq);
      answer({ code: 'FORBIDDEN', message: 'private-conflict', correlationId: 'COR-2' }, 403);
      expect(await submitEvaluation(null, form)).toEqual({ kind: 'RELOAD' });
    });

    const decisions = [
      ['QUALIFIED', '', { kind: 'QUALIFICATION', qualified: true }],
      [
        'DISQUALIFIED',
        'NON_RESPONSIVE',
        { kind: 'QUALIFICATION', qualified: false, reasonCode: 'NON_RESPONSIVE' },
      ],
      ['RECUSED', 'CONFLICT_OF_INTEREST', { kind: 'RECUSAL', reasonCode: 'CONFLICT_OF_INTEREST' }],
    ] as const;
    it.each(decisions)(
      'sends only the bound %s command, with the same key on duplicate submission',
      async (decision, reason, command) => {
        const form = await formFor(decision);
        if (reason) form.set('reasonCode', reason);
        const send = async (): Promise<string> => {
          answer(openedRfq);
          answerDecision(decision, reason || null);
          expect(await submitEvaluation(null, form)).toEqual({
            kind: 'RECORDED',
            decision,
            scoreRevision: null,
          });
          return lastKey({ ...command, quotationId: bid.quotationId });
        };
        expect(await send()).toBe(await send());
      },
    );

    it.each(decisions)(
      'keeps %s unresolved on crossed receipts and permits only supported retries',
      async (decision, reason, command) => {
        const form = await formFor(decision);
        if (reason) form.set('reasonCode', reason);
        const body = { ...command, quotationId: bid.quotationId };
        answer(openedRfq);
        answerDecision(decision, 'OTHER');
        const unknown = await submitEvaluation(null, form);
        const readOnly = decision === 'DISQUALIFIED';
        const expected = {
          kind: 'UNCONFIRMED',
          correlationId: expect.any(String),
          ...(readOnly ? {} : { submissionId: expect.any(String) }),
          ...(decision === 'QUALIFIED' ? {} : { evaluationCheck: expect.any(String) }),
        };
        expect(unknown).toEqual(expected);
        const key = lastKey(body);
        const tag = decisionTag(key, decision, reason || null);
        if (reason) {
          gateway.mockClear();
          form.set('reasonCode', 'OTHER');
          expect(await submitEvaluation(unknown, form)).toEqual(unknown);
          expect(gateway).not.toHaveBeenCalled();
          form.set('reasonCode', reason);
        }
        for (const mismatch of [
          { decisionCommandTag: undefined },
          {
            decisionCommandTag: decisionTag(key, decision, reason || null, { actorId: 'USR_TWO' }),
          },
          {
            decisionCommandTag: decisionTag(key, decision, reason || null, {
              organizationId: 'ORG-B',
            }),
          },
          { decisionCommandTag: decisionTag(key, decision, reason || null, { rfqId: 'RFQ-2' }) },
          {
            decisionCommandTag: decisionTag(key, decision, reason || null, {
              quotationId: 'QOT-2',
            }),
          },
          {
            decisionCommandTag: decisionTag(
              key,
              decision === 'RECUSED' ? 'DISQUALIFIED' : 'RECUSED',
              reason || null,
            ),
          },
          { decisionCommandTag: decisionTag('different-key', decision, reason || null) },
          { reasonCode: reason },
          { actorId: evaluatorId },
        ]) {
          answer(openedRfq);
          answer({ ...receipt, decision, decisionCommandTag: tag, ...mismatch }, 201);
          // A disqualification can encounter each bad receipt on the first write only.
          expect(await submitEvaluation(readOnly ? null : unknown, form)).toEqual(
            readOnly ? expected : unknown,
          );
          expect(lastKey(body)).toBe(key);
        }
        if (readOnly) {
          gateway.mockClear();
          expect(await submitEvaluation(unknown, form)).toEqual(unknown);
          expect(gateway).not.toHaveBeenCalled();
          return;
        }
        answer(openedRfq);
        answerDecision(decision, reason || null);
        expect(await submitEvaluation(unknown, form)).toEqual({
          kind: 'RECORDED',
          decision,
          scoreRevision: null,
          submissionId: 'submissionId' in unknown ? unknown.submissionId : undefined,
        });
        expect(lastKey(body)).toBe(key);
      },
    );

    it.each(
      [
        undefined,
        [{ ...own, quotationId: 'QOT-2' }],
        [own, own],
        [{ ...own, revisions: [cell, cell] }],
        [{ ...own, revisions: [{ ...cell, criterionCode: 'UNKNOWN' }] }],
        [{ ...own, actorId: 'private' }],
        [{ ...own, revisions: [{ ...cell, revision: 0 }] }],
      ].map((ownScoring) => ({ ownScoring })),
    )('withholds forms for missing or inconsistent personal revisions %#', async (change) => {
      answer(openedRfq);
      answer(review);
      answer({ ...matrix, ...change });
      const html = await detail(assess());
      expect(evaluationForms(html, 'SCORED')).toHaveLength(0);
      expect(html).toContain('دسترسی به ثبت ارزیابی تأیید نشد');
    });

    it('stops a fresh evaluation read before fetching bids after role loss', async () => {
      const selection = assess();
      await formFor('SCORED', openedRfq, 2);
      gateway.mockClear();
      session.mockResolvedValue(evaluatorSession('ORG-A'));
      await expect(detail(selection)).rejects.toThrow('not found');
      expect(gateway).not.toHaveBeenCalled();
    });

    it('withholds the previously selected quotation after recusal on a fresh read', async () => {
      await formFor('SCORED', openedRfq, 2);
      gateway.mockClear();
      answer(openedRfq);
      answer({
        ...review,
        count: 2,
        items: [bid, { ...bid, quotationId: 'QOT-2', supplierOrganizationId: 'ORG-C' }],
      });
      answer({ ...matrix, ownScoring: [{ quotationId: bid.quotationId, revisions: null }] });
      const html = await detail(assess());
      expect(html).toContain('شما از ارزیابی این پیشنهاد کناره‌گیری کرده‌اید.');
      expect(evaluationForms(html, 'SCORED')).toHaveLength(1);
      expect(html.indexOf('کناره‌گیری کرده‌اید')).toBeLessThan(html.indexOf('name="decision"'));
      expect(gateway).toHaveBeenCalledTimes(3);
      expectScopedReads(gateway.mock.calls, evaluator);
    });

    it('pins each revision to its signed criterion even when the response order changes', async () => {
      const [original] = rfq.criteria;
      if (!original) throw new Error('Missing test criterion');
      const first = { ...original, weightBp: 5000 };
      const second = { ...first, code: 'SECOND' };
      const source = { ...openedRfq, criteria: [first, second] };
      answer(source);
      answer({
        ...review,
        items: [
          {
            ...bid,
            content: {
              ...bid.content,
              answers: [...bid.content.answers, { criterionCode: second.code, answer: 'test' }],
            },
          },
        ],
      });
      answer({ ...matrix, readinessBlockedBy: 'INCOMPLETE_SCORING', ownScoring: [own] });
      const [form] = evaluationForms(await detail(assess()), 'SCORED');
      if (!form) throw new Error('Missing evaluation form');
      form.set('expectedRevision', '2');
      form.set('score', '9');
      form.set('criterionCode', second.code);
      gateway.mockClear();
      answer(source);
      expect(await submitEvaluation(null, form)).toEqual({ kind: 'RELOAD' });
      answer({ ...source, criteria: [second, first] });
      expect(await submitEvaluation(null, form)).toEqual({ kind: 'RELOAD' });
      expect(gateway).toHaveBeenCalledTimes(2);
    });

    it('recovers after a lost receipt and requires a fresh read after concurrent correction', async () => {
      async function scoreForm(revision: number): Promise<FormData> {
        const form = await formFor('SCORED', openedRfq, revision);
        form.set('expectedRevision', String(revision));
        form.set('criterionCode', 'QUALITY');
        form.set('score', '9');
        return form;
      }
      const initial = await scoreForm(0);
      answer(openedRfq);
      gateway.mockRejectedValueOnce(new Error('lost'));
      expect(await submitEvaluation(null, initial)).toMatchObject({ kind: 'UNCONFIRMED' });
      const stale = await scoreForm(1);
      stale.set('expectedRevision', '2');
      gateway.mockClear();
      answer(openedRfq);
      expect(await submitEvaluation(null, stale)).toEqual({ kind: 'RELOAD' });
      expect(gateway).toHaveBeenCalledTimes(1);
      stale.set('expectedRevision', '1');
      answer(openedRfq);
      answer({ code: 'OPTIMISTIC_LOCK_FAILED', message: 'conflict', correlationId: 'COR-1' }, 409);
      expect(await submitEvaluation(null, stale)).toEqual({ kind: 'RELOAD' });
      const command = {
        kind: 'SCORE',
        quotationId: bid.quotationId,
        criterionCode: 'QUALITY',
        scoreScaled: 900,
      };
      lastKey({ ...command, expectedRevision: 1 });
      gateway.mockClear();
      const fresh = await scoreForm(2);
      expect(fresh.get(BASELINE_FIELD)).not.toBe(stale.get(BASELINE_FIELD));
      expect(gateway).toHaveBeenCalledTimes(3);
      expectScopedReads(gateway.mock.calls, evaluator);
      answer(openedRfq);
      answerScore(900, 2);
      expect(await submitEvaluation(null, fresh)).toMatchObject({
        kind: 'RECORDED',
        scoreRevision: 3,
      });
      lastKey({ ...command, expectedRevision: 2 });
    });

    it.each(['DELIVERY', 'QUALITY'])(
      'leaves a crossed %s=100 receipt unconfirmed on first send',
      async (criterion) => {
        const form = await formFor('SCORED', openedRfq, 2);
        form.set('criterionCode', 'QUALITY');
        form.set('score', '9.29');
        form.set('expectedRevision', '2');
        answer(openedRfq);
        answerScore(100, 2, criterion);
        expect(await submitEvaluation(null, form)).toEqual({
          kind: 'UNCONFIRMED',
          correlationId: expect.any(String),
          submissionId: expect.any(String),
          evaluationCheck: expect.any(String),
        });
      },
    );

    it('holds a lost score response to the same exact command until a matching receipt', async () => {
      const form = await formFor('SCORED', openedRfq, 2);
      form.set('criterionCode', 'QUALITY');
      form.set('score', '۹٫۲۹');
      form.set('expectedRevision', '۲');
      answer(openedRfq);
      gateway.mockRejectedValueOnce(new Error('lost'));
      const unknown = await submitEvaluation(null, form);
      expect(unknown.kind).toBe('UNCONFIRMED');
      const body = {
        kind: 'SCORE',
        quotationId: bid.quotationId,
        criterionCode: 'QUALITY',
        scoreScaled: 929,
        expectedRevision: 2,
      };
      const key = lastKey(body);
      gateway.mockClear();
      form.set('score', '9.30');
      expect(await submitEvaluation(unknown, form)).toEqual(unknown);
      expect(gateway).not.toHaveBeenCalled();
      form.set('score', '۹٫۲۹');
      const scored = scoreReceipt(key, 'QUALITY', 929, 2);
      for (const mismatch of [
        { scoreCommandTag: undefined },
        scoreReceipt(key, 'DELIVERY', 100, 2),
        scoreReceipt(key, 'DELIVERY', 929, 2),
        scoreReceipt(key, 'QUALITY', 100, 2),
        scoreReceipt('another-key', 'QUALITY', 929, 2),
        scoreReceipt(key, 'QUALITY', 929, 2, 'ORG-B'),
        { ...scoreReceipt(key, 'QUALITY', 929, 1), scoreRevision: 3 },
        { quotationId: 'QOT-2' },
        { rfqId: 'RFQ-2' },
        { decision: 'RECUSED' },
        { scoreRevision: 4 },
        { private: 'hidden' },
      ]) {
        answer(openedRfq);
        answer({ ...scored, ...mismatch }, 201);
        expect(await submitEvaluation(unknown, form)).toEqual(unknown);
        expect(lastKey(body)).toBe(key);
      }
      answer(openedRfq);
      answer(scored, 201);
      expect(await submitEvaluation(unknown, form)).toEqual({
        kind: 'RECORDED',
        decision: 'SCORED',
        scoreRevision: 3,
        submissionId: 'submissionId' in unknown ? unknown.submissionId : undefined,
      });
      expect(lastKey(body)).toBe(key);
    });

    it.each([openedRfq, binary])(
      'enforces exact bounds, criterion and revision for frozen criteria %#',
      async (source) => {
        const form = await formFor('SCORED', source);
        gateway.mockClear();
        for (const [code, score, revision] of [
          ['MISSING', '1', '0'],
          ['QUALITY', '1.001', '0'],
          ['QUALITY', '1e0', '0'],
          ['QUALITY', '-1', '0'],
          ['QUALITY', '10.01', '0'],
          ['QUALITY', '1', '1.1'],
          ...(source === binary ? [['QUALITY', '0.50', '0']] : []),
        ]) {
          form.set('criterionCode', code!);
          form.set('score', score!);
          form.set('expectedRevision', revision!);
          answer(source);
          expect(await submitEvaluation(null, form)).toEqual({ kind: 'RELOAD' });
        }
        expect(gateway.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
        form.set('score', source === binary ? '۱' : '۱۰٫۰۰');
        form.set('expectedRevision', '0');
        answer(source);
        answerScore(source === binary ? 100 : 1000, 0);
        expect(await submitEvaluation(null, form)).toMatchObject({
          kind: 'RECORDED',
          scoreRevision: 1,
        });
        lastKey({
          kind: 'SCORE',
          quotationId: bid.quotationId,
          criterionCode: 'QUALITY',
          scoreScaled: source === binary ? 100 : 1000,
          expectedRevision: 0,
        });
      },
    );
  });
  it('requires explicit review in the acting organization and reads only receipt times before opening', async () => {
    answer(rfq);
    expect(await detail()).toContain('review=1');
    expect(gateway).toHaveBeenCalledTimes(1);
    answer(rfq);
    answer({ ...review, opened: false, items: [{ receivedAt }] });
    const html = await detail(query());
    expect(html).toContain('زمان دریافت پیشنهاد');
    expect(html).not.toMatch(/ORG-B|QOT-1|private-answer|sealed-marker|قیمت واحد/);
    const [url, init] = gateway.mock.calls[2]!;
    expect(String(url)).toBe('http://gateway.test:3000/v1/rfqs/RFQ-1/quotations');
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'manual' });
    expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-A');
  });
  it('renders authorized content with isolated text and exact whole rials', async () => {
    answer(openedRfq);
    answer(review);
    const html = await detail(query());
    expect(html).not.toContain('مقایسه پیشنهادها');
    expect(html).toContain('ORG-B');
    expect(html).toContain('&lt;private-answer&gt;');
    expect(html).toContain('private-note');
    expect(html).toContain('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳');
  });
  it.each([
    { status: 408, opened: false },
    { status: 429, opened: true },
    { status: 503, opened: true },
  ])(
    'retries only the same buyer RFQ and quotation reads after HTTP $status',
    async ({ status, opened }) => {
      const source = opened
        ? openedRfq
        : { ...rfq, status: 'CLOSED', closedAt: rfq.quotationClosingAt, version: 2 };
      const path = '/procurement/discovery';
      const fields = {
        ctx: pageContext(buyer),
        status: source.status,
        cursor: 'RFQ-2+&assess=1#test',
      };
      const origin = { view: 'buyer', ...fields };
      const selection = { ...query(), ...fields };
      answer(source);
      answer(review, status);
      const failed = await detail(selection);
      expect(failed).toMatch(
        /id="rfq-review"[\s\S]*?<button type="button"[^>]*>تلاش دوباره<\/button>/,
      );
      expect(failed).not.toContain('صفحه را تازه کنید');
      expect(failed).not.toMatch(privateBid);
      expect(linkQuery(failed, path)).toEqual(origin);
      expect(gateway).toHaveBeenCalledTimes(2);

      answer(source);
      answer(opened ? review : { ...review, opened: false, items: [{ receivedAt }] });
      const recovered = await retryDetail(failed, selection);
      expect(linkQuery(recovered, path)).toEqual(origin);
      if (opened) {
        expect(recovered).toContain('&lt;private-answer&gt;');
        expect(recovered).toContain('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال');
      } else {
        expect(recovered).toContain('زمان دریافت پیشنهاد');
        expect(recovered).not.toMatch(privateBid);
      }
      const base = 'http://gateway.test:3000/v1/rfqs/RFQ-1';
      const reads = [base, base + '/quotations'];
      expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([...reads, ...reads]);
      for (const [, init] of gateway.mock.calls) {
        expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'manual' });
        expect(init.body).toBeUndefined();
        const headers = new Headers(init.headers);
        expect(headers.get('authorization')).toBe('Bearer ' + buyer.accessToken);
        expect(headers.get('x-organization-id')).toBe(buyer.organizationId);
        expect(headers.has('idempotency-key')).toBe(false);
        expect(headers.has('idempotency-replay-deadline')).toBe(false);
      }
    },
  );
  it('discards the previous buyer’s review and list context on an organization switch before retry', async () => {
    const selection = { ...query(), status: openedRfq.status, cursor: 'old-cursor' };
    answer(openedRfq);
    answer(review, 503);
    const failed = await detail(selection);
    const other = member('ORG-D', 'PROCUREMENT_USER');
    session.mockResolvedValueOnce(other);
    answer({ ...openedRfq, organizationId: other.organizationId });
    const refreshed = await retryDetail(failed, selection);
    expect(refreshed).not.toMatch(privateBid);
    expect(refreshed).not.toContain('old-cursor');
    expect(linkQuery(refreshed, '/procurement/discovery')).toEqual({
      view: 'buyer',
      ctx: pageContext(other),
    });
    expect(gateway).toHaveBeenCalledTimes(3);
    const [url, init] = gateway.mock.calls[2]!;
    expect(String(url)).toBe('http://gateway.test:3000/v1/rfqs/RFQ-1');
    expect(new Headers(init.headers).get('x-organization-id')).toBe(other.organizationId);
  });
  it.each([401, 403, 404])('withholds quotation data and retry after HTTP %i', async (status) => {
    answer(openedRfq);
    answer(review, status);
    const html = await detail(query());
    expect(html).toMatch(
      /بررسی پیشنهادها ممکن نشد|دسترسی به پیشنهادهای این استعلام امکان‌پذیر نیست/,
    );
    expect(html).not.toMatch(privateBid);
    expect(html).not.toMatch(/تلاش دوباره|صفحه را تازه کنید/);
    expect(jest.mocked(ErrorState).mock.calls.some(([error]) => error.onRetry)).toBe(false);
    expect(gateway).toHaveBeenCalledTimes(2);
  });
  it.each([
    [rfq, review],
    [rfq, { ...review, opened: false }],
    [openedRfq, { ...review, rfqId: 'RFQ-2' }],
    [openedRfq, { ...review, count: 2 }],
    [openedRfq, { ...review, items: [{ ...bid, status: 'WITHDRAWN' }] }],
    [
      openedRfq,
      {
        ...review,
        items: [{ ...bid, content: { ...bid.content, unitPriceMinor: '9223372036854775807' } }],
      },
    ],
    [
      openedRfq,
      {
        ...review,
        items: [
          {
            ...bid,
            content: {
              ...bid.content,
              answers: [{ criterionCode: 'OTHER', answer: 'private-answer' }],
            },
          },
        ],
      },
    ],
  ])('fails closed on an inconsistent response %#', async (row, data) => {
    answer(row);
    answer(data);
    const html = await detail(query());
    expect(html).toContain('بررسی پیشنهادها ممکن نشد');
    expect(html).not.toMatch(privateBid);
    expect(html).not.toMatch(/تلاش دوباره|صفحه را تازه کنید/);
    const [[error]] = jest.mocked(ErrorState).mock.calls;
    expect(error.onRetry).toBeUndefined();
    expect(html).toContain(error.correlationId);
    expect(gateway).toHaveBeenCalledTimes(2);
  });
  it('does not request quotations with a different context tag', async () => {
    answer(openedRfq);
    await detail({ ...query(), ctx: pageContext(supplier) });
    expect(gateway).toHaveBeenCalledTimes(1);
  });
});

describe('confidential buyer opening', () => {
  const closed = { ...rfq, status: 'CLOSED', closedAt: rfq.quotationClosingAt, version: 2 };
  const receipts = {
    rfqId: rfq.id,
    opened: false,
    count: 1,
    items: [{ receivedAt: rfq.issuedAt }],
  };
  const second = {
    ...buyer,
    subject: 'second',
    csrfToken: 'second-token',
    accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER'], { sub: 'second' }),
  };
  const evaluator = {
    ...second,
    accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER'], {
      sub: 'second',
      rasta_uid: 'USR_TWO',
    }),
  };
  const proposal = {
    rfqId: rfq.id,
    version: closed.version,
    proposedBy: 'private-proposer',
    proposedAt: closed.closedAt,
    salt: '62a11111-1234-4567-89ab-000000000000',
    issuerHash: 'a'.repeat(64),
    subjectHash: 'b'.repeat(64),
    digest: `hmac-v1:key:${'c'.repeat(64)}:${'d'.repeat(64)}`,
  };
  const opened = { rfqId: rfq.id, status: 'EVALUATING', version: 3 };
  const evaluating = { ...closed, status: 'EVALUATING', version: 3 };

  function expectedEvaluationHref(actor: WebSession): string {
    const query = { side: 'BUYER', review: '1', assess: '1' };
    return pageHref(actor, '/procurement/discovery/RFQ-1', query) + '#rfq-review';
  }

  async function forms(
    actor = buyer,
    closedAt = closed.closedAt,
  ): Promise<{ propose: FormData; confirm: FormData }> {
    session.mockResolvedValue(actor);
    answer({ ...closed, closedAt, organizationId: actor.organizationId });
    answer(receipts);
    const html = await detail({ ctx: pageContext(actor), side: 'BUYER', review: '1' });
    expect(html).not.toMatch(/sealed-marker|private-proposer|hmac-v1|قیمت واحد/);
    const make = (label: string): FormData => {
      const match = new RegExp(`<option value="([^"]+)">${label}`).exec(html);
      if (!match?.[1]) throw new Error('Missing opening option');
      const form = new FormData();
      form.set(CSRF_FIELD, actor.csrfToken);
      form.set(BASELINE_FIELD, match[1]);
      return form;
    };
    return { propose: make('درخواست بازگشایی'), confirm: make('تأیید درخواست شخص دیگر') };
  }

  async function proposeCode(): Promise<string> {
    const { propose } = await forms();
    answer(proposal, 202);
    const result = await submitOpening(null, propose);
    if (result.kind !== 'PROPOSED') throw new Error('Missing proposal');
    expect(JSON.stringify(result)).not.toMatch(/private-proposer|hmac-v1|issuerHash|proposedAt/);
    return result.code;
  }

  function post(index: number, body: unknown, actor: WebSession = second): string {
    const call = gateway.mock.calls[index];
    if (!call) throw new Error('Missing opening request');
    const [url, init] = call;
    expect(String(url)).toBe('http://gateway.test:3000/v1/rfqs/RFQ-1/open-quotations');
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'manual' });
    const headers = new Headers(init.headers);
    expect(headers.get('x-organization-id')).toBe('ORG-A');
    expect(headers.get('authorization')).toBe(`Bearer ${actor.accessToken}`);
    expect(Number(headers.get('idempotency-replay-deadline'))).toBeGreaterThan(Date.now());
    expect(JSON.parse(init.body)).toEqual(body);
    const key = headers.get('idempotency-key');
    if (!key) throw new Error('Missing key');
    return key;
  }

  it('only offers opening after an authorized, consistent closed review', async () => {
    const query = { ctx: pageContext(buyer), side: 'BUYER', review: '1' };
    answer(closed);
    expect(await detail({ ...query, review: undefined })).not.toContain('مرحله بازگشایی');
    answer(rfq);
    answer(receipts);
    expect(await detail(query)).not.toContain('مرحله بازگشایی');
    answer(closed);
    answer({ code: 'FORBIDDEN', message: 'private-denial', correlationId: 'COR-1' }, 403);
    expect(await detail(query)).not.toMatch(/مرحله بازگشایی|private-denial/);
    answer(closed);
    answer({ ...receipts, rfqId: 'RFQ-2' });
    expect(await detail(query)).not.toContain('مرحله بازگشایی');
  });

  it('redirects a confirmed opening to buyer evaluation and respects a fresh quotation denial', async () => {
    const code = await proposeCode();
    const { confirm } = await forms(evaluator);
    confirm.set('handoff', code);
    answer(opened);
    const href = expectedEvaluationHref(evaluator);
    await expect(submitOpening(null, confirm)).rejects.toEqual(new Error(href));
    post(5, { expectedVersion: 2, proposal }, evaluator);
    expect(gateway).toHaveBeenCalledTimes(6);

    answer(evaluating);
    answer({ code: 'FORBIDDEN', message: 'private-denial', correlationId: 'COR-1' }, 403);
    const url = new URL(href, 'http://localhost:3200');
    const html = await detail(Object.fromEntries(url.searchParams));
    expect(html).toContain('دسترسی به پیشنهادهای این استعلام امکان‌پذیر نیست');
    expect(html).not.toMatch(
      /sealed-marker|private-answer|private-denial|قیمت واحد|name="decision"/,
    );
    expect(gateway).toHaveBeenCalledTimes(8);
  });

  it('recovers a lost confirmation by detail GET alone and reads bids only on explicit evaluation', async () => {
    const code = await proposeCode();
    const { confirm } = await forms(evaluator);
    confirm.set('handoff', code);
    gateway.mockRejectedValueOnce(new Error('lost reply'));
    expect(await submitOpening(null, confirm)).toMatchObject({ kind: 'UNCONFIRMED' });
    post(5, { expectedVersion: 2, proposal }, evaluator);
    confirm.delete('handoff');
    answer(closed);
    expect(await checkRfqOpening(confirm)).toEqual({ kind: 'CLOSED' });
    answer(evaluating);
    const status = await checkRfqOpening(confirm);
    if (status.kind !== 'OPENED') throw new Error('Missing evaluation link');
    expect(status.evaluationHref).toBe(expectedEvaluationHref(evaluator));
    const url = new URL(status.evaluationHref, 'http://localhost:3200');
    const query = Object.fromEntries(url.searchParams);
    expect(url.pathname + url.hash).toBe('/procurement/discovery/RFQ-1#rfq-review');
    expect(query).toEqual({ ctx: pageContext(evaluator), side: 'BUYER', review: '1', assess: '1' });
    expect(gateway).toHaveBeenCalledTimes(8);

    for (const stale of [rfq, closed]) {
      answer(stale);
      expect(await detail(query)).not.toMatch(
        /sealed-marker|private-answer|قیمت واحد|name="decision"/,
      );
    }
    expect(gateway).toHaveBeenCalledTimes(10);
    for (const [path, init] of gateway.mock.calls.slice(6)) {
      expect(String(path)).toBe('http://gateway.test:3000/v1/rfqs/RFQ-1');
      expect(init).toMatchObject({
        method: 'GET',
        cache: 'no-store',
        redirect: 'manual',
        body: undefined,
      });
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${evaluator.accessToken}`);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      expect(headers.has('idempotency-key')).toBe(false);
    }

    const review = {
      rfqId: rfq.id,
      count: 1,
      opened: true,
      items: [
        {
          receivedAt: rfq.issuedAt,
          quotationId: 'QOT-1',
          supplierOrganizationId: 'ORG-B',
          status: 'SUBMITTED',
          content: {
            unitPriceMinor: '9007199254740993',
            answers: [{ criterionCode: 'QUALITY', answer: 'private-answer' }],
          },
        },
      ],
    };
    session.mockResolvedValue(second);
    answer(evaluating);
    answer(review);
    const denied = await detail(query);
    expect(denied).toContain('دسترسی به ثبت ارزیابی تأیید نشد');
    expect(denied).not.toContain('name="decision"');
    expect(gateway).toHaveBeenCalledTimes(12);

    session.mockResolvedValue(evaluator);
    answer(evaluating);
    answer(review);
    answer({
      rfqId: rfq.id,
      ready: false,
      readinessBlockedBy: 'PENDING_QUALIFICATION',
      ownScoring: [],
      rows: [],
    });
    const html = await detail(query);
    expect(html).toContain('name="decision"');
    expect(html).toContain('private-answer');
    expect(
      gateway.mock.calls.slice(12).map(([path, init]) => [new URL(path).pathname, init.method]),
    ).toEqual([
      ['/v1/rfqs/RFQ-1', 'GET'],
      ['/v1/rfqs/RFQ-1/quotations', 'GET'],
      ['/v1/rfqs/RFQ-1/evaluation', 'GET'],
    ]);
  });

  it('rejects foreign sessions, changed authority and ambiguous confirmation checks before any read', async () => {
    const { confirm, propose } = await forms();
    const unavailable = { kind: 'UNAVAILABLE' };
    expect(await checkRfqOpening(propose)).toEqual(unavailable);
    for (const actor of [
      null,
      second,
      member('ORG-B', 'PROCUREMENT_USER'),
      member('ORG-A', 'DRIVER'),
      member('ORG-A', 'PROCUREMENT_USER', 'SUPPLIER'),
      platformMember('PROCUREMENT_USER'),
      { ...buyer, csrfToken: 'rotated' },
    ]) {
      session.mockResolvedValue(actor);
      confirm.set(CSRF_FIELD, actor?.csrfToken ?? buyer.csrfToken);
      expect(await checkRfqOpening(confirm)).toEqual(unavailable);
    }
    session.mockResolvedValue(buyer);
    expect(await checkRfqOpening(confirm)).toEqual(unavailable);
    confirm.set(CSRF_FIELD, buyer.csrfToken);
    confirm.set('handoff', 'private');
    expect(await checkRfqOpening(confirm)).toEqual(unavailable);
    confirm.delete('handoff');
    confirm.append(CSRF_FIELD, buyer.csrfToken);
    expect(await checkRfqOpening(confirm)).toEqual(unavailable);
    confirm.set(CSRF_FIELD, buyer.csrfToken);
    confirm.append(BASELINE_FIELD, String(propose.get(BASELINE_FIELD)));
    expect(await checkRfqOpening(confirm)).toEqual(unavailable);
    confirm.set(BASELINE_FIELD, 'tampered');
    expect(await checkRfqOpening(confirm)).toEqual(unavailable);
    expect(gateway).toHaveBeenCalledTimes(2);
  });

  it('withholds evaluation for mismatched, advanced, denied and unavailable detail reads', async () => {
    const { confirm } = await forms();
    const evaluating = { ...closed, status: 'EVALUATING', version: 3 };
    const unavailable = { kind: 'UNAVAILABLE' };
    for (const change of [
      { id: 'RFQ-2' },
      { organizationId: 'ORG-B' },
      { closedAt: '2026-12-20T08:01:00.000Z' },
      { version: 2 },
      { status: 'EVALUATED', version: 4 },
    ]) {
      answer({ ...evaluating, ...change });
      expect(await checkRfqOpening(confirm)).toEqual(unavailable);
    }
    answer({ code: 'FORBIDDEN', message: 'private-denial', correlationId: 'COR-1' }, 403);
    expect(await checkRfqOpening(confirm)).toEqual(unavailable);
    gateway.mockRejectedValueOnce(new Error('private-error'));
    expect(await checkRfqOpening(confirm)).toEqual(unavailable);
    expect(gateway).toHaveBeenCalledTimes(9);
    for (const [path, init] of gateway.mock.calls.slice(2)) {
      expect(String(path)).toBe('http://gateway.test:3000/v1/rfqs/RFQ-1');
      expect(init.method).toBe('GET');
    }
  });

  it('separates the two keys and holds a lost confirmation to the exact handoff', async () => {
    const code = await proposeCode();
    const first = post(2, { expectedVersion: 2 }, buyer);
    const { confirm, propose } = await forms(second);
    confirm.set('handoff', code);
    gateway.mockRejectedValueOnce(new Error('lost reply'));
    const unknown = await submitOpening(null, confirm);
    expect(unknown.kind).toBe('UNCONFIRMED');
    const key = post(5, { expectedVersion: 2, proposal });
    expect(key).not.toBe(first);
    expect(await submitOpening(unknown, propose)).toEqual(unknown);
    confirm.set('handoff', code + 'x');
    expect(await submitOpening(unknown, confirm)).toEqual(unknown);
    expect(gateway).toHaveBeenCalledTimes(6);
    confirm.set('handoff', code);
    answer({ code: 'FORBIDDEN', message: 'private-denial', correlationId: 'COR-2' }, 403);
    expect(await submitOpening(unknown, confirm)).toEqual(unknown);
    expect(post(6, { expectedVersion: 2, proposal })).toBe(key);
    answer(opened);
    await expect(submitOpening(unknown, confirm)).rejects.toEqual(
      new Error(expectedEvaluationHref(second)),
    );
    expect(post(7, { expectedVersion: 2, proposal })).toBe(key);
  });

  it('recovers the opaque proposal with the original session key after a lost reply', async () => {
    const { propose } = await forms();
    gateway.mockRejectedValueOnce(new Error('lost reply'));
    const unknown = await submitOpening(null, propose);
    expect(unknown.kind).toBe('UNCONFIRMED');
    answer(proposal, 202);
    expect((await submitOpening(unknown, propose)).kind).toBe('PROPOSED');
    expect(post(3, { expectedVersion: 2 }, buyer)).toBe(post(2, { expectedVersion: 2 }, buyer));
  });

  it('stops at the replay deadline even after an unknown outcome', async () => {
    const { propose } = await forms();
    gateway.mockRejectedValueOnce(new Error('lost reply'));
    const unknown = await submitOpening(null, propose);
    expect(unknown.kind).toBe('UNCONFIRMED');
    const later = Date.now() + demandReplayWindowSeconds() * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
    try {
      expect(await submitOpening(null, propose)).toEqual({ kind: 'RELOAD' });
      expect(await submitOpening(unknown, propose)).toEqual(unknown);
      expect(gateway).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects duplicate handoffs and altered signatures before sending a proposal', async () => {
    const code = await proposeCode();
    const { confirm } = await forms(second);
    confirm.append('handoff', code);
    confirm.append('handoff', code);
    expect(await submitOpening(null, confirm)).toEqual({ kind: 'RELOAD' });
    confirm.set('handoff', code);
    confirm.set(BASELINE_FIELD, 'x' + String(confirm.get(BASELINE_FIELD)));
    expect(await submitOpening(null, confirm)).toEqual({ kind: 'RELOAD' });
    expect(gateway).toHaveBeenCalledTimes(5);
  });

  it('rejects the same actor across logins, different tenants and stale or changed codes', async () => {
    const code = await proposeCode();
    for (const [actor, time, input] of [
      [{ ...buyer, csrfToken: 'fresh' }, closed.closedAt, code],
      [{ ...member('ORG-C', 'PROCUREMENT_USER'), subject: 'second' }, closed.closedAt, code],
      [second, '2026-12-20T08:01:00.000Z', code],
      [second, closed.closedAt, 'x' + code],
    ] as const) {
      const { confirm } = await forms(actor, time);
      confirm.set('handoff', input);
      expect(await submitOpening(null, confirm)).toEqual({ kind: 'RELOAD' });
    }
    expect(gateway.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
  });

  it('refuses revoked or bidder roles, pin changes, invalid CSRF and intent confusion before POST', async () => {
    const { propose, confirm } = await forms();
    for (const actor of [
      member('ORG-A', 'DRIVER'),
      member('ORG-A', 'PROCUREMENT_USER', 'SUPPLIER'),
      member('ORG-B', 'PROCUREMENT_USER'),
      { ...buyer, subject: 'other' },
      { ...buyer, csrfToken: 'rotated' },
    ]) {
      session.mockResolvedValue(actor);
      expect(await submitOpening(null, propose)).toEqual({ kind: 'RELOAD' });
    }
    session.mockResolvedValue(buyer);
    expect(await submitOpening(null, confirm)).toEqual({ kind: 'RELOAD' });
    propose.set('handoff', 'private');
    expect(await submitOpening(null, propose)).toEqual({ kind: 'RELOAD' });
    propose.delete('handoff');
    propose.append(CSRF_FIELD, buyer.csrfToken);
    expect(await submitOpening(null, propose)).toEqual({ kind: 'RELOAD' });
    expect(gateway).toHaveBeenCalledTimes(2);
  });

  it.each([
    [403, 'FORBIDDEN'],
    [409, 'OPTIMISTIC_LOCK_FAILED'],
  ] as const)(
    'withholds a live refusal or stale snapshot (%s) from the browser',
    async (status, code) => {
      const handoff = await proposeCode();
      const { confirm } = await forms(second);
      confirm.set('handoff', handoff);
      answer({ code, message: 'private-denial', correlationId: 'COR-3' }, status);
      expect(await submitOpening(null, confirm)).toEqual({ kind: 'RELOAD' });
      post(5, { expectedVersion: 2, proposal });
      expect(gateway).toHaveBeenCalledTimes(6);
    },
  );

  it.each([
    { ...proposal, version: 1 },
    { ...proposal, rfqId: 'RFQ-9' },
    { ...proposal, proposedAt: rfq.issuedAt },
    { ...proposal, price: 'private' },
    opened,
  ])('never releases a mismatched proposal %#', async (response) => {
    const { propose } = await forms();
    answer(response, 202);
    const state = await submitOpening(null, propose);
    expect(state.kind).toBe('UNCONFIRMED');
    expect(JSON.stringify(state)).not.toMatch(/private|hmac-v1/);
  });

  it('does not announce success on an inconsistent confirmation', async () => {
    const handoff = await proposeCode();
    const { confirm } = await forms(second);
    confirm.set('handoff', handoff);
    answer({ ...opened, version: 2 });
    expect((await submitOpening(null, confirm)).kind).toBe('UNCONFIRMED');
  });
});
