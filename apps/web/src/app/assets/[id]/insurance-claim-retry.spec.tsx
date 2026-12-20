import { render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { currentSession } from '@/server/current-session';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import { actingAccessToken } from '@/test/session-token';
import AssetDossierPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
}));
jest.mock('@/server/assets', () => ({
  ...jest.requireActual('@/server/assets'),
  fetchDossier: async () => ({ kind: 'OK', data: { asset: { status: 'ACTIVE' }, documents: [] } }),
}));
jest.mock('@/server/demo-mode', () => ({ fetchDemoMode: async () => false }));
jest.mock('@/server/province', () => ({ moduleEnabled: () => true }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    WEB_SESSION_SECRET: 'test-only'.repeat(5),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
  }),
}));

const assetId = 'AST-TEST';
const organizationId = 'ORG_1';
const session = {
  subject: 'USR_1',
  username: 'operator',
  organizationId,
  accessToken: actingAccessToken(organizationId),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test',
  csrfToken: 'csrf',
  issuedAt: 1_900_000_000,
};
const coveragePeriod = {
  validFrom: '2026-01-01T00:00:00.000Z',
  validTo: '2027-01-01T00:00:00.000Z',
};
const policy = {
  ...coveragePeriod,
  assetId,
  organizationId,
  id: 'INS-OLD',
  policyNumber: 'POL-1',
  insurerName: 'بیمه نمونه',
  coverage: 'COMPREHENSIVE',
  status: 'ACTIVE',
  premiumMinor: '120000000',
  insuredValueMinor: '5000000000',
  daysUntilExpiry: 10,
};
const selected = {
  id: 'CLM-TWO',
  assetId,
  organizationId,
  policyId: policy.id,
  incidentAt: '2026-06-01T00:00:00.000Z',
  status: 'SUBMITTED',
};
const other = { ...selected, id: 'CLM-ONE' };
const claimsPath = `/v1/assets/${assetId}/insurance-claims`;
const gateway = jest.mocked(callGateway);
const retryName = 'تلاش دوباره برای بررسی مدارک پرونده';

function answer(status: number, claims = [other, selected], policies = [policy]): void {
  gateway.mockClear().mockImplementation(async ({ path }) => {
    const correlationId = 'test';
    if (path.endsWith('/insurance-policies')) {
      if (status !== 200) throw new GatewayRequestError(status, correlationId);
      return { data: policies, correlationId };
    }
    if (path === claimsPath) return { data: claims, correlationId };
    if (path === `${claimsPath}/${selected.id}`) {
      const documents = [
        { id: 'CLD-ONE', documentId: 'DOC-ONE', state: 'ATTACHED', documentRemovedAt: null },
      ];
      return { data: { ...selected, coveragePeriod, documents }, correlationId };
    }
    return { data: [], correlationId };
  });
}

function claimReads(): string[] {
  return gateway.mock.calls
    .map(([request]) => request.path)
    .filter((path) => path.startsWith(claimsPath));
}

// Exercise the route's actual server reads and render just its records slot.
async function records(
  searchParams: Record<string, string | string[]> = {},
): Promise<ReactElement> {
  const shell: ReactElement<{ children: ReactElement<{ records: ReactElement }> }> =
    await AssetDossierPage({
      params: Promise.resolve({ id: assetId }),
      searchParams: Promise.resolve(searchParams),
    });
  return shell.props.children.props.records;
}

function link(name: string): URL {
  return new URL(screen.getByRole<HTMLAnchorElement>('link', { name }).href);
}

async function openList() {
  jest.mocked(currentSession).mockResolvedValue(session);
  answer(200);
  const view = render(await records());
  const links = screen.getAllByRole<HTMLAnchorElement>('link', { name: 'بررسی مدارک پرونده' });
  const choice = links[1];
  if (!choice) throw new Error('Missing second claim link');
  const url = new URL(choice.href);
  return { ...view, query: Object.fromEntries(url.searchParams), url };
}

it('retries a transient policy failure and reopens only the selected authorized claim after reordering', async () => {
  const { rerender, query, url, container } = await openList();
  answer(503);
  rerender(await records({ ...query, unrelated: 'private' }));
  expect(claimReads()).toEqual([]);
  expect(container.querySelector('[id^="claim-"]')).toBeNull();
  const retry = link(retryName);
  expect(retry.pathname).toBe(url.pathname);
  expect(retry.hash).toBe(url.hash);
  expect(retry.search).not.toBe(url.search);
  expect(retry.href).not.toMatch(/private|CLM-|DOC-|INS-/);
  expect(Object.fromEntries(retry.searchParams)).toMatchObject(query);

  rerender(await records(Object.fromEntries(retry.searchParams)));
  const again = link(retryName);
  expect(again.search).not.toBe(retry.search);
  expect(claimReads()).toEqual([]);

  answer(200, [selected, other]);
  rerender(await records(Object.fromEntries(again.searchParams)));
  expect(claimReads()).toEqual([claimsPath, `${claimsPath}/${selected.id}`]);
  const row = screen.getByRole('listitem', { name: /خسارت ۱/ });
  expect(row.id).toBe(url.hash.slice(1));
  expect(within(row).getByText(/پیوست‌های ثبت‌شده: ۱/)).toBeVisible();
  expect(screen.queryByRole('link', { name: retryName })).toBeNull();
  expect(container.innerHTML).not.toMatch(/CLM-TWO|DOC-ONE|CLD-ONE/);
});

it('does not open a replacement if the selected claim disappears during the outage', async () => {
  const { rerender, query } = await openList();
  answer(503);
  rerender(await records(query));
  const retry = link(retryName);
  answer(200, [other]);
  rerender(await records(Object.fromEntries(retry.searchParams)));
  expect(claimReads()).toEqual([claimsPath]);
  expect(screen.queryByText(/پیوست‌های ثبت‌شده/)).toBeNull();
  expect(screen.queryByRole('link', { name: retryName })).toBeNull();
});

it.each([
  { reason: 'unauthenticated', status: 401 },
  { reason: 'denied', status: 403 },
  { reason: 'missing', status: 404 },
  { reason: 'empty', status: 200, policies: [] },
  { reason: 'outside the tenant', status: 200, policies: [{ ...policy, organizationId: 'ORG_2' }] },
])(
  'clears prior evidence and makes no claim read when policies are $reason',
  async ({ status, policies }) => {
    const { rerender, query, container } = await openList();
    rerender(await records(query));
    expect(screen.getByText(/پیوست‌های ثبت‌شده: ۱/)).toBeVisible();
    answer(503);
    rerender(await records(query));
    const retry = link(retryName);
    expect(screen.queryByText(/پیوست‌های ثبت‌شده/)).toBeNull();
    answer(status, [other, selected], policies);
    rerender(await records(Object.fromEntries(retry.searchParams)));
    expect(claimReads()).toEqual([]);
    expect(screen.queryByText('پیگیری پرونده‌های خسارت')).toBeNull();
    expect(container.innerHTML).not.toMatch(/claim-|claimFocus|مدارک پرونده|پیوست‌های ثبت‌شده/);
  },
);

it('does not echo malformed, ambiguous or differently scoped selections on failure', async () => {
  const { rerender, query, container, url } = await openList();
  const focus = url.hash.slice(1);
  answer(503);
  for (const params of [
    {},
    { ...query, claimFocus: selected.id },
    { ...query, claimFocus: [focus, focus] },
    { ...query, ctx: 'wrong' },
  ]) {
    rerender(await records(params));
    expect(screen.queryByRole('link', { name: retryName })).toBeNull();
    expect(container.innerHTML).not.toMatch(/claimFocus|CLM-TWO/);
  }
  jest.mocked(currentSession).mockResolvedValue({
    ...session,
    organizationId: 'ORG_2',
    accessToken: actingAccessToken('ORG_2'),
  });
  rerender(await records(query));
  expect(screen.queryByRole('link', { name: retryName })).toBeNull();
  expect(container.innerHTML).not.toContain(focus);
  expect(claimReads()).toEqual([]);
});
