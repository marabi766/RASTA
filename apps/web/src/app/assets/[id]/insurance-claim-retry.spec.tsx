import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import {
  fetchInspections,
  fetchInsurancePolicies,
  policyHistoryAnchor,
} from '@/server/asset-records';
import { fetchDossier } from '@/server/assets';
import { currentSession } from '@/server/current-session';
import { fetchAvailability, fetchAvailabilityWindows } from '@/server/fleet-availability';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import { writeThroughGateway } from '@/server/write';
import { actingAccessToken } from '@/test/session-token';
import { DossierScreen } from './DossierScreen';
import AssetDossierPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
}));
jest.mock('@/server/write', () => ({ writeThroughGateway: jest.fn() }));
jest.mock('@/server/assets', () => {
  const actual = jest.requireActual<typeof import('@/server/assets')>('@/server/assets');
  return { ...actual, fetchDossier: jest.fn(actual.fetchDossier) };
});
jest.mock('@/server/asset-records', () => {
  const actual =
    jest.requireActual<typeof import('@/server/asset-records')>('@/server/asset-records');
  return {
    ...actual,
    fetchInspections: jest.fn(actual.fetchInspections),
    fetchInsurancePolicies: jest.fn(actual.fetchInsurancePolicies),
  };
});
jest.mock('@/server/fleet-availability', () => {
  const actual = jest.requireActual<typeof import('@/server/fleet-availability')>(
    '@/server/fleet-availability',
  );
  return {
    ...actual,
    fetchAvailability: jest.fn(actual.fetchAvailability),
    fetchAvailabilityWindows: jest.fn(actual.fetchAvailabilityWindows),
  };
});
jest.mock('@/server/demo-mode', () => ({ fetchDemoMode: async () => false }));
jest.mock('@/server/province', () => ({
  moduleEnabled: () => true,
  provincePageEnabled: () => false,
}));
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

function answer(
  status: number,
  claims = [other, selected],
  policies = [policy],
  dossierStatus = 200,
): void {
  gateway.mockClear().mockImplementation(async ({ path }) => {
    const correlationId = 'test';
    if (path.endsWith('/dossier')) {
      if (dossierStatus !== 200) throw new GatewayRequestError(dossierStatus, correlationId);
      return {
        correlationId,
        data: {
          asset: {
            id: assetId,
            organizationId,
            status: 'ACTIVE',
            name: 'لودر نمونه',
            type: 'LOADER',
          },
          compliance: { operable: true },
          costs: {
            totalMinor: '0',
            maintenanceMinor: '0',
            partsAndOrdersMinor: '0',
            entryCount: 0,
          },
        },
      };
    }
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

async function dossier(
  searchParams: Record<string, string | string[]> = {},
  id = assetId,
): Promise<ReactElement> {
  const shell: ReactElement<{ children: ReactNode }> = await AssetDossierPage({
    params: Promise.resolve({ id }),
    searchParams: Promise.resolve(searchParams),
  });
  const content = shell.props.children;
  return isValidElement(content) ? content : <>{content}</>;
}

// Render the records slot or the route's rejection message without the portal shell.
async function records(
  searchParams: Record<string, string | string[]> = {},
): Promise<ReactElement> {
  const content = await dossier(searchParams);
  if (isValidElement<{ records: ReactElement }>(content) && content.type === DossierScreen) {
    return content.props.records;
  }
  return <>{content}</>;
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

describe('activity center claim link', () => {
  const ctx = pageContext(session);
  const readers = [
    fetchDossier,
    fetchInsurancePolicies,
    fetchInspections,
    fetchAvailability,
    fetchAvailabilityWindows,
  ];

  beforeEach(() => {
    jest.mocked(currentSession).mockResolvedValue(session);
    answer(200);
  });

  it('opens the claims section for a matching context with no other query state', async () => {
    render(await records({ ctx }));
    for (const read of readers) expect(read).toHaveBeenCalledWith(session, assetId);
    expect(claimReads()).toEqual([claimsPath]);
    expect(screen.getByRole('heading', { name: 'پیگیری پرونده‌های خسارت' })).toHaveAttribute(
      'id',
      'insurance-claims',
    );
  });

  it('stops before any asset read after an organization switch and offers a clean way back', async () => {
    jest.mocked(currentSession).mockResolvedValue({
      ...session,
      organizationId: 'ORG_2',
      accessToken: actingAccessToken('ORG_2'),
    });
    const { container } = render(await records({ ctx }));
    for (const read of readers) expect(read).not.toHaveBeenCalled();
    expect(gateway).not.toHaveBeenCalled();
    expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'بازگشت به فهرست دارایی‌ها' })).toHaveAttribute(
      'href',
      '/assets',
    );
    expect(container.innerHTML).not.toContain(assetId);
    expect(container.innerHTML).not.toContain(ctx);
  });
});

describe('dossier and policy history retry', () => {
  const manager = { ...session, accessToken: actingAccessToken(organizationId, ['FLEET_MANAGER']) };
  const eligible = { ...policy, coverage: 'THIRD_PARTY', renewalEligible: true };
  const historyRetry = 'تلاش دوباره برای دریافت سوابق بیمه‌نامه‌ها';
  const recordPolicy = 'ثبت بیمه‌نامه…';
  const dossierRetry = 'تلاش دوباره برای دریافت پروندهٔ دارایی';
  const renewal = /بررسی پیشنهادهای تمدید آزمایشی/;
  const path = `/assets/${assetId}`;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-22T00:00:00Z') });
    jest.mocked(currentSession).mockResolvedValue(manager);
    window.history.replaceState(null, '', path);
  });

  afterEach(() => {
    jest.useRealTimers();
    window.history.replaceState(null, '', '/');
  });

  // jsdom does not navigate. Follow the clicked anchor through the real page loader.
  async function clickRetry(
    rerender: (ui: ReactElement) => void,
    name = historyRetry,
  ): Promise<URL> {
    const anchor = screen.getByRole<HTMLAnchorElement>('link', { name });
    anchor.addEventListener(
      'click',
      (event) => {
        event.preventDefault();
        window.history.pushState(null, '', anchor.href);
      },
      { once: true },
    );
    const previous = window.location.search;
    fireEvent.click(anchor);
    const url = new URL(window.location.href);
    expect(url.pathname).toBe(path);
    expect(url.hash).toBe(name === dossierRetry ? '#insurance-quotes' : '#policies');
    expect(url.search).not.toBe(previous);
    const load = name === dossierRetry ? dossier : records;
    rerender(await load(Object.fromEntries(url.searchParams)));
    expect(writeThroughGateway).not.toHaveBeenCalled();
    const requests = gateway.mock.calls.map(([request]) => request);
    expect(requests.filter((request) => request.path === `/v1${path}/dossier`)).toHaveLength(1);
    expect(
      requests.filter((request) => request.path === `/v1${path}/insurance-policies`),
    ).toHaveLength(1);
    for (const request of requests) {
      expect(request.method ?? 'GET').toBe('GET');
      expect(request).not.toHaveProperty('body');
    }
    return url;
  }

  function quoteReads(): string[] {
    return gateway.mock.calls
      .map(([request]) => request.path)
      .filter((url) => url.startsWith(`/v1${path}/insurance-quotes`));
  }

  it('re-reads the same dossier and restores the selected renewal without issuing a policy', async () => {
    const query = { ctx: pageContext(manager), renewalPolicyId: policy.id };
    answer(200, [], [eligible], 503);
    const { rerender } = render(
      await dossier({ ...query, policyRecorded: '1', unrelated: 'private' }),
    );
    expect(screen.getByRole('alert')).toHaveTextContent('test');
    expect(screen.queryByRole('link', { name: renewal })).toBeNull();
    expect(quoteReads()).toEqual([]);
    answer(200, [], [eligible], 429);
    const again = await clickRetry(rerender, dossierRetry);
    expect(Object.fromEntries(again.searchParams)).toEqual({ ...query, dossierRetry: '1' });
    expect(quoteReads()).toEqual([]);

    answer(200, [], [eligible]);
    const restored = await clickRetry(rerender, dossierRetry);
    expect(Object.fromEntries(restored.searchParams)).toEqual({ ...query, dossierRetry: '2' });
    expect(quoteReads()).toEqual([
      `/v1${path}/insurance-quotes?renewalPolicyId=${policy.id}&bindOwnership=true`,
    ]);
    expect(screen.getByRole('heading', { name: 'مقایسهٔ آزمایشی تمدید' })).toBeVisible();
    const history = within(screen.getByTestId('policy-list'));
    expect(history.getByRole('link', { name: renewal })).toHaveAttribute(
      'href',
      `${path}?renewalPolicyId=${policy.id}&ctx=${query.ctx}#insurance-quotes`,
    );
    expect(screen.queryByRole('link', { name: dossierRetry })).toBeNull();
  });

  it('rechecks the current role before restoring a renewal on the recovered dossier', async () => {
    answer(200, [], [eligible], 503);
    const { rerender } = render(
      await dossier({ ctx: pageContext(manager), renewalPolicyId: policy.id }),
    );
    jest.mocked(currentSession).mockResolvedValue(session);
    answer(200, [], [eligible]);
    await clickRetry(rerender, dossierRetry);
    expect(screen.getByTestId('policy-list')).toHaveTextContent(policy.policyNumber);
    expect(screen.queryByRole('link', { name: renewal })).toBeNull();
    expect(quoteReads()).toEqual([]);
  });

  it.each([401, 403, 404])(
    'hides renewal and policy details when the dossier retry returns %i',
    async (status) => {
      answer(200, [], [eligible], 408);
      const { rerender, container } = render(
        await dossier({ ctx: pageContext(manager), renewalPolicyId: policy.id }),
      );
      answer(200, [], [eligible], status);
      await clickRetry(rerender, dossierRetry);
      expect(screen.queryByRole('link', { name: dossierRetry })).toBeNull();
      expect(screen.queryByRole('link', { name: renewal })).toBeNull();
      expect(container.querySelector('form')).toBeNull();
      expect(container.innerHTML).not.toContain(policy.policyNumber);
      expect(container.innerHTML).not.toContain(policy.id);
      expect(quoteReads()).toEqual([]);
      expect(claimReads()).toEqual([]);
    },
  );

  it('drops ambiguous selections, rejects invalid asset IDs and blocks retries after a tenant switch', async () => {
    const ctx = pageContext(manager);
    const query = { ctx, renewalPolicyId: policy.id };
    answer(200, [], [eligible], 503);
    const { rerender } = render(await dossier(query, 'invalid/asset'));
    expect(screen.queryByRole('link', { name: dossierRetry })).toBeNull();
    rerender(await dossier({ ctx, renewalPolicyId: [policy.id, policy.id], recompare: 'private' }));
    expect(Object.fromEntries(link(dossierRetry).searchParams)).toEqual({ ctx, dossierRetry: '1' });
    rerender(await dossier(query));
    const retry = link(dossierRetry);
    jest.mocked(currentSession).mockResolvedValue({
      ...manager,
      organizationId: 'ORG_2',
      accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
    });
    gateway.mockClear();
    rerender(await dossier(Object.fromEntries(retry.searchParams)));
    expect(gateway).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: dossierRetry })).toBeNull();
    expect(screen.queryByRole('link', { name: renewal })).toBeNull();
  });

  it('keeps the scoped selection through another outage and restores eligible renewal on a fresh GET', async () => {
    const ctx = pageContext(manager);
    const policyFocus = policyHistoryAnchor(manager, assetId, policy.id);
    const query = { ctx, policyFocus, renewalPolicyId: policy.id };
    answer(503);
    const { rerender } = render(
      await records({ ...query, policyRecorded: '1', unrelated: 'private' }),
    );
    expect(screen.queryByRole('link', { name: renewal })).toBeNull();
    answer(429);
    const again = await clickRetry(rerender);
    expect(Object.fromEntries(again.searchParams)).toEqual({ ...query, policyRetry: '1' });
    expect(claimReads()).toEqual([]);
    expect(screen.queryByTestId('policy-list')).toBeNull();

    answer(200, [], [eligible]);
    const restored = await clickRetry(rerender);
    expect(Object.fromEntries(restored.searchParams)).toEqual({ ...query, policyRetry: '2' });
    const card = document.getElementById(policyFocus);
    if (!card) throw new Error('Missing selected policy after retry');
    expect(screen.getByTestId('policy-list')).toContainElement(card);
    expect(card).toHaveTextContent(policy.policyNumber);
    expect(card).toHaveFocus();
    expect(within(card).getByRole('link', { name: renewal })).toHaveAttribute(
      'href',
      `${path}?renewalPolicyId=${policy.id}&ctx=${ctx}#insurance-quotes`,
    );
    expect(screen.queryByRole('link', { name: historyRetry })).toBeNull();
  });

  it('withholds manual recording until a scoped retry restores the overlap warning', async () => {
    answer(503);
    const { rerender } = render(await records());
    expect(screen.queryByText(recordPolicy)).toBeNull();

    answer(200, [], [eligible]);
    const url = await clickRetry(rerender);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ctx: pageContext(manager),
      policyRetry: '1',
    });
    fireEvent.click(screen.getByText(recordPolicy));
    const form = screen.getByRole('form', { name: 'ثبت بیمه‌نامه' });
    await act(async () => {
      fireEvent.change(form.querySelector('select[name="coverage"]')!, {
        target: { value: eligible.coverage },
      });
      fireEvent.change(form.querySelector('[data-jalali-for="validFrom"]')!, {
        target: { value: '۱۴۰۵/۰۶/۲۸' },
      });
      fireEvent.change(form.querySelector('[data-jalali-for="validTo"]')!, {
        target: { value: '۱۴۰۵/۰۶/۲۹' },
      });
    });
    const warning = within(form).getByRole('alert');
    expect(warning).toHaveTextContent('هم‌پوشانی');
    expect(warning).toHaveTextContent(eligible.policyNumber);
    expect(writeThroughGateway).not.toHaveBeenCalled();
  });

  it('allows manual recording for a successfully loaded empty history', async () => {
    answer(200, [], []);
    render(await records());
    expect(screen.getByText('بیمه‌نامه‌ای ثبت نشده')).toBeInTheDocument();
    fireEvent.click(screen.getByText(recordPolicy));
    expect(screen.getByRole('form', { name: 'ثبت بیمه‌نامه' })).toBeVisible();
    expect(claimReads()).toEqual([]);
    expect(writeThroughGateway).not.toHaveBeenCalled();
  });

  it('restores a read-only history without granting the operator a renewal action', async () => {
    jest.mocked(currentSession).mockResolvedValue(session);
    answer(503);
    const { rerender } = render(await records());
    answer(200, [], [eligible]);
    const url = await clickRetry(rerender);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ctx: pageContext(session),
      policyRetry: '1',
    });
    expect(screen.getByTestId('policy-list')).toHaveTextContent(policy.policyNumber);
    expect(screen.queryByText(recordPolicy)).toBeNull();
    expect(screen.queryByRole('link', { name: renewal })).toBeNull();
  });

  it.each([
    { status: 401 },
    { status: 403 },
    { status: 404 },
    { status: 200, policies: [{ ...eligible, organizationId: 'ORG_2' }] },
    { status: 200, policies: [{ ...eligible, assetId: 'AST-OTHER' }] },
  ])(
    'exposes no records, manual recording or renewal after retry returns $status ($#)',
    async ({ status, policies }) => {
      answer(200, [], [eligible]);
      const { rerender, container } = render(await records());
      expect(screen.getByTestId('policy-list')).toHaveTextContent(policy.policyNumber);
      answer(408);
      rerender(await records());
      answer(status, [], policies);
      await clickRetry(rerender);
      expect(claimReads()).toEqual([]);
      expect(screen.queryByTestId('policy-list')).toBeNull();
      expect(container.innerHTML).not.toContain(policy.policyNumber);
      expect(screen.queryByText(recordPolicy)).toBeNull();
      expect(screen.queryByRole('link', { name: renewal })).toBeNull();
      expect(screen.queryByRole('link', { name: historyRetry })).toBeNull();
    },
  );

  it('drops ambiguous and unvalidated inputs and rejects a different organization context', async () => {
    const ctx = pageContext(manager);
    const focus = policyHistoryAnchor(manager, assetId, policy.id);
    answer(503);
    const { rerender } = render(
      await records({
        ctx,
        policyFocus: [focus, focus],
        renewalPolicyId: 'private',
        recompare: 'invalid',
      }),
    );
    expect(Object.fromEntries(link(historyRetry).searchParams)).toEqual({ ctx, policyRetry: '1' });
    rerender(await records({ ctx, policyFocus: policy.policyNumber, renewalPolicyId: 'private' }));
    expect(Object.fromEntries(link(historyRetry).searchParams)).toEqual({ ctx, policyRetry: '1' });
    const recompare = '04771a7b-0192-4c7f-9ab1-5122dd222473';
    const comparison = { ctx, recompare, expiredPolicyId: policy.id };
    rerender(await records(comparison));
    expect(Object.fromEntries(link(historyRetry).searchParams)).toEqual({
      ...comparison,
      policyRetry: '1',
    });
    rerender(await records({ ctx: 'wrong', policyFocus: focus }));
    expect(screen.queryByRole('link', { name: historyRetry })).toBeNull();
  });
});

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
