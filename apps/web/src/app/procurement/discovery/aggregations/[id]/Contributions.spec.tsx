import { render, screen } from '@testing-library/react';
import { currentSession } from '@/server/current-session';
import { fetchDemands, type AggregationRecord, type DemandRecord } from '@/server/demands';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import type { WebSession } from '@/server/session';
import { boundQuery } from '@/test/page-context';
import { procurementProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import AggregationPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: jest.fn() }),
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

function member(organizationId: string, role = 'PROCUREMENT_USER'): WebSession {
  return {
    subject: 'user-1',
    username: 'buyer',
    organizationId,
    accessToken: actingAccessToken(organizationId, [role], { sub: 'user-1', rasta_uid: 'USR_1' }),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
}

const buyer = member('ORG-A');
const aggregation: AggregationRecord = {
  id: 'AGG-1',
  organizationId: 'ORG-A',
  productId: 'PRD_01J00000000000000000000001',
  status: 'OPEN',
  openedAt: '2026-01-01T10:00:00Z',
  closesAt: '2026-01-01T12:00:00Z',
  totalQuantity: 17,
  demandCount: 2,
  extensionCount: 0,
  setting: { windowHours: 2, minQuantity: 20, shortfallPolicy: 'CLOSE', settingVersion: 1 },
  closedAt: null,
  cancelledAt: null,
  cancelReason: null,
  rfqId: null,
  version: 2,
};
const demand: DemandRecord = {
  id: 'DMD-2',
  organizationId: aggregation.organizationId,
  productId: aggregation.productId,
  quantity: 12,
  status: 'SUBMITTED',
  aggregationId: aggregation.id,
  note: 'private note',
  submittedAt: aggregation.openedAt,
  withdrawnAt: null,
  withdrawReason: null,
  version: 1,
};
const older = { ...demand, id: 'DMD-1', quantity: 5 };
const gateway = jest.mocked(callGateway);
const query = boundQuery(buyer, { contributions: '1' });
const listPath = '/v1/demand-requests?limit=20&aggregationId=AGG-1';

function respond(data: unknown): void {
  gateway.mockResolvedValueOnce({ data, correlationId: 'read-id' });
}
function page(searchParams = query): Promise<React.JSX.Element> {
  return AggregationPage({
    params: Promise.resolve({ id: aggregation.id }),
    searchParams: Promise.resolve(searchParams),
  });
}
function link(name: string | RegExp): URL {
  return new URL(screen.getByRole('link', { name }).getAttribute('href')!, 'http://test.local');
}

beforeEach(() => {
  gateway.mockReset();
  jest.mocked(currentSession).mockResolvedValue(buyer);
});

it('pages the selected window using its own totals and demand detail links', async () => {
  respond(aggregation);
  const view = render(await page({}));
  expect(gateway).toHaveBeenCalledTimes(1);
  const start = link('مشاهده نیازهای این تجمیع');
  expect(start.pathname).toBe('/procurement/discovery/aggregations/AGG-1');
  expect(Object.fromEntries(start.searchParams)).toEqual(query);
  respond(aggregation);
  respond({ items: [demand], nextCursor: demand.id });
  view.rerender(await page({ ...Object.fromEntries(start.searchParams), aggregationId: 'AGG-2' }));
  expect(gateway.mock.calls[2]?.[0].path).toBe(listPath);
  expect(link(/DMD-2/).pathname).toBe('/procurement/demands/DMD-2');
  expect(screen.getByText('مقدار ۱۲')).toBeInTheDocument();
  expect(screen.getByText('۱۷')).toBeInTheDocument();
  expect(screen.queryByText('private note')).not.toBeInTheDocument();
  const next = link('صفحه بعد نیازها');
  expect(next.pathname).toBe(start.pathname);
  expect(Object.fromEntries(next.searchParams)).toEqual({ ...query, cursor: demand.id });
  // A concurrent withdrawal changes the window total between page reads.
  respond({ ...aggregation, totalQuantity: 5, demandCount: 1, version: 3 });
  respond({ items: [older], nextCursor: null });
  view.rerender(await page(Object.fromEntries(next.searchParams)));
  expect(gateway.mock.calls[4]?.[0].path).toBe(listPath + '&cursor=DMD-2');
  expect(link(/DMD-1/).pathname).toBe('/procurement/demands/DMD-1');
  expect(screen.queryByText('DMD-2')).not.toBeInTheDocument();
  expect(screen.queryByText('۱۷')).not.toBeInTheDocument();
  expect(screen.getByText('۵')).toBeInTheDocument();
  expect(link('صفحه اول نیازها').href).toBe(start.href);
  expect(screen.queryByText('صفحه بعد نیازها')).not.toBeInTheDocument();
});

it.each([
  { aggregationId: 'AGG-2' },
  { productId: 'PRD-2' },
  { organizationId: 'ORG-B' },
  { status: 'WITHDRAWN' },
  { withdrawnAt: aggregation.openedAt },
  { withdrawReason: 'private reason' },
  { id: '..' },
  { id: demand.id },
  { status: 'UNKNOWN' },
])('withholds the entire mixed page and cursor for %j', async (invalid) => {
  respond(aggregation);
  respond({ items: [demand, { ...older, ...invalid }], nextCursor: 'untrusted' });
  const view = render(await page());
  expect(screen.getByText('فهرست نیازهای این تجمیع خوانده نشد.')).toBeInTheDocument();
  expect(view.container.innerHTML).not.toMatch(/untrusted|private reason|DMD-1|DMD-2/);
});

it('keeps the window on empty continuations and distinguishes empty from denied', async () => {
  respond(aggregation);
  respond({ items: [], nextCursor: 'next' });
  respond({ items: [], nextCursor: null });
  const view = render(await page());
  expect(gateway.mock.calls[2]?.[0].path).toBe(listPath + '&cursor=next');
  expect(screen.getByText('در این صفحه نیازی برای نمایش نیست')).toBeInTheDocument();
  respond(aggregation);
  gateway.mockRejectedValueOnce(new GatewayRequestError(403, 'denied'));
  view.rerender(await page());
  expect(screen.getByText('نیازهای این تجمیع در دسترس شما نیست.')).toBeInTheDocument();
  expect(screen.queryByText('در این صفحه نیازی برای نمایش نیست')).not.toBeInTheDocument();
});

it('rejects stale contexts, crossed tenant reads, suppliers and repeated cursors before lookup', async () => {
  const switched = member('ORG-B');
  jest.mocked(currentSession).mockResolvedValueOnce(switched);
  await expect(page({ ...query, cursor: demand.id })).rejects.toThrow('not found');
  await expect(fetchDemands(switched, { aggregation })).resolves.toEqual({ kind: 'NOT_FOUND' });
  const supplier = member('ORG-A', 'SUPPLIER');
  jest.mocked(currentSession).mockResolvedValueOnce(supplier);
  await expect(page(boundQuery(supplier, { contributions: '1' }))).rejects.toThrow('not found');
  await expect(page({ ...query, cursor: ['a', 'b'] })).rejects.toThrow('not found');
  expect(gateway).not.toHaveBeenCalled();
});

it('never loads contributions from a foreign window after switching organizations', async () => {
  const switched = member('ORG-B');
  jest.mocked(currentSession).mockResolvedValueOnce(switched);
  respond(aggregation);
  const view = render(await page(boundQuery(switched, { contributions: '1' })));
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(view.container.innerHTML).not.toContain(aggregation.productId);
  expect(screen.queryByText('مشاهده نیازهای این تجمیع')).not.toBeInTheDocument();
});
