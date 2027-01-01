import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { FILE_FIELD } from '@/lib/asset-document-fields';
import { uploadDocument } from '@/server/asset-documents';
import {
  claimDocumentReturn,
  claimFormKey,
  claimHistoryAnchor,
  recordClaimFormValues,
  fetchInspections,
  fetchInsurancePolicies,
  policyHistoryAnchor,
} from '@/server/asset-records';
import { fetchDossier } from '@/server/assets';
import { currentSession } from '@/server/current-session';
import { fetchAvailability, fetchAvailabilityWindows } from '@/server/fleet-availability';
import { redirect } from 'next/navigation';
import {
  callGateway,
  callGatewayWrite,
  GatewayOutcomeUnknownError,
  GatewayRequestError,
} from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import { writeThroughGateway } from '@/server/write';
import { actingAccessToken } from '@/test/session-token';
import { submitClaimReview } from './claim-review-actions';
import { submitAttachDocument } from './document-actions';
import { IDLE_DOCUMENT_FORM } from './document-form-state';
import {
  CLAIM_DOCUMENT_SEPARATOR,
  CLAIM_RETURN_FIELD,
  MAX_CLAIM_DOCUMENTS,
} from './insurance-form-fields';
import { submitClaimRecord } from './record-actions';
import { IDLE_RECORD_FORM } from './record-form-state';
import { DossierScreen } from './DossierScreen';
import AssetDossierPage from './page';

jest.mock('next/navigation', () => ({
  ...jest.requireActual('next/navigation'),
  redirect: jest.fn(() => {
    throw new Error('test redirect');
  }),
}));
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: jest.fn(async () => 'NO_SESSION'),
}));
jest.mock('@/server/asset-documents', () => ({
  ...jest.requireActual<typeof import('@/server/asset-documents')>('@/server/asset-documents'),
  uploadDocument: jest.fn(),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('@/server/write', () => {
  const actual = jest.requireActual<typeof import('@/server/write')>('@/server/write');
  return { ...actual, writeThroughGateway: jest.fn(actual.writeThroughGateway) };
});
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
    API_GATEWAY_URL: 'http://gateway.test:3000',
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
  files?: {
    dossier: readonly unknown[];
    evidence: readonly unknown[];
    assetId?: string;
    assetStatus?: string;
    detail?: Record<string, unknown>;
    rejectedDetail?: Record<string, unknown>;
  },
): void {
  const dossierId = files?.assetId ?? assetId;
  const dossierClaimsPath = `/v1/assets/${dossierId}/insurance-claims`;
  gateway.mockClear().mockImplementation(async ({ path }) => {
    const correlationId = 'test';
    if (path.endsWith('/dossier')) {
      if (dossierStatus !== 200) throw new GatewayRequestError(dossierStatus, correlationId);
      return {
        correlationId,
        data: {
          asset: {
            id: dossierId,
            organizationId,
            status: files?.assetStatus ?? 'ACTIVE',
            name: 'لودر نمونه',
            type: 'LOADER',
          },
          compliance: { operable: true },
          documents: files?.dossier ?? [],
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
    if (path === dossierClaimsPath) return { data: claims, correlationId };
    const source = claims.find(
      (row) => row.status === 'REJECTED' && path === dossierClaimsPath + '/' + row.id,
    );
    if (source && (source.id !== selected.id || files?.rejectedDetail)) {
      return {
        data: { ...source, coveragePeriod, documents: [], ...files?.rejectedDetail },
        correlationId,
      };
    }
    if (path === `${dossierClaimsPath}/${selected.id}`) {
      const documents = files?.evidence ?? [
        { id: 'CLD-ONE', documentId: 'DOC-ONE', state: 'ATTACHED', documentRemovedAt: null },
      ];
      return { data: { ...selected, coveragePeriod, documents, ...files?.detail }, correlationId };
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
  id = assetId,
): Promise<ReactElement> {
  const content = await dossier(searchParams, id);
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

describe('filing, attaching evidence and reviewing a claim on the dossier', () => {
  const manager = { ...session, accessToken: actingAccessToken(organizationId, ['FLEET_MANAGER']) };
  const secondPolicy = { ...policy, id: 'INS-SECOND', policyNumber: 'POL-2' };
  const doc = { id: 'ADR-ONE', documentId: 'DOC-ONE', kind: 'OTHER', title: 'گزارش حادثه' };
  const attachment = {
    id: 'CLD-ONE',
    documentId: doc.documentId,
    attachedBy: manager.subject,
    attachedAt: selected.incidentAt,
    state: 'ATTACHED',
    documentRemovedAt: null,
  };
  const removedReplay = {
    ...attachment,
    state: 'DOCUMENT_REMOVED',
    documentRemovedAt: '2026-06-02T00:00:00.000Z',
  };
  const focus = claimHistoryAnchor(manager, assetId, selected.id);
  const title = 'ثبت درخواست خسارت';
  const attachTitle = 'افزودن مدرک به پروندهٔ خسارت';
  const sent = jest.mocked(callGatewayWrite);
  const filingBody = {
    policyId: policy.id,
    incidentAt: selected.incidentAt,
    description: 'شرح محرمانهٔ حادثه برای ثبت پرونده',
    claimNumber: 'PRIV-CLAIM-TEST',
    claimedAmountMinor: '9007199254740993',
  };
  const receipt = {
    ...selected,
    ...filingBody,
    submittedBy: manager.subject,
    approvedAmountMinor: null,
    decidedAt: null,
    decidedBy: null,
    decisionNotes: null,
    settledAt: null,
    settlementReference: null,
    createdAt: selected.incidentAt,
    updatedAt: selected.incidentAt,
  };
  const files = { dossier: [doc], evidence: [] };

  beforeEach(() => {
    jest.mocked(currentSession).mockResolvedValue(manager);
    jest.mocked(redirect).mockClear();
    sent.mockReset();
    answer(200, [selected], [policy], 200, files);
  });

  function selectFirstOption(label: string): HTMLFormElement {
    fireEvent.click(screen.getByText(label + '…'));
    const form = screen.getByRole<HTMLFormElement>('form', { name: label });
    const select = within(form).getByRole<HTMLSelectElement>('combobox');
    const option = select.options[1];
    if (!option) throw new Error('Missing scoped option');
    fireEvent.change(select, { target: { value: option.value } });
    return form;
  }

  function filing(element = selectFirstOption(title)): FormData {
    const form = new FormData(element);
    form.set('incidentAt', '2026-06-01T03:30');
    form.set('description', filingBody.description);
    form.set('claimNumber', filingBody.claimNumber);
    form.set('claimedAmountMinor', '۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳');
    return form;
  }

  function attachmentRetry(form: FormData, token: string): FormData {
    const retry = new FormData();
    for (const name of ['csrf', 'submission', 'baseline']) retry.set(name, String(form.get(name)));
    retry.set('claimIntent', 'attach');
    retry.set('attachmentReceipt', token);
    return retry;
  }

  function fillIncident(form: HTMLFormElement): void {
    const ui = within(form);
    fireEvent.change(ui.getByLabelText(/تاریخ و ساعت حادثه/), {
      target: { value: '۱۴۰۵/۰۳/۱۱ ۰۳:۳۰' },
    });
    fireEvent.change(ui.getByLabelText(/شرح حادثه/), { target: { value: filingBody.description } });
    fireEvent.change(ui.getByLabelText(/شمارهٔ پرونده/), {
      target: { value: filingBody.claimNumber },
    });
    fireEvent.change(ui.getByLabelText(/مبلغ درخواستی/), { target: { value: '۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳' } });
  }

  function refresh(): Record<string, string> {
    const url = jest.mocked(redirect).mock.calls.at(-1)?.[0];
    if (!url) throw new Error('Missing redirect');
    const target = new URL(url, 'http://portal.test');
    expect(target.pathname).toBe('/assets/' + assetId);
    expect(target.hash).toBe('#' + focus);
    expect(target.searchParams.get('claimFocus')).toBe(focus);
    expect(target.searchParams.get('claimRetry')).toBeTruthy();
    expect(decodeURIComponent(url)).not.toMatch(
      /CLM-TWO|INS-OLD|DOC-ONE|PRIV-CLAIM-TEST|محرمانه|9007199254740993/,
    );
    return Object.fromEntries(target.searchParams);
  }

  describe('returning from dossier document registration', () => {
    const focused = { ctx: pageContext(manager), claimFocus: focus };
    const registered = {
      id: 'ADR_01J00000000000000000000001',
      documentId: 'DOC_01J00000000000000000000002',
      kind: 'OTHER',
      title: 'تصویر صورت‌جلسه',
      issuedAt: null,
      expiresAt: null,
    };
    const updated = { dossier: [doc, registered], evidence: [] };
    const linked = { ...attachment, documentId: registered.documentId };

    function registrationForm(parent?: HTMLElement): FormData {
      if (!parent) fireEvent.click(screen.getByText('پیوست مدرک…'));
      const form = (parent ? within(parent) : screen).getByRole<HTMLFormElement>('form', {
        name: 'پیوست مدرک',
      });
      const data = new FormData(form);
      data.set('kind', registered.kind);
      data.set('title', registered.title);
      data.set(FILE_FIELD, new File(['%PDF-1.7'], 'scan.pdf', { type: 'application/pdf' }));
      return data;
    }

    function startRegistration(form: HTMLFormElement): FormData {
      fireEvent.click(within(form).getByRole('button', { name: 'ثبت مدرک تازه برای این درخواست' }));
      expect(within(form).getByRole('button', { name: title })).toBeDisabled();
      const section = screen.getByRole('region', { name: 'ثبت مدرک برای درخواست تازه' });
      expect(form).not.toContainElement(section);
      const data = registrationForm(section);
      expect(data.get(CLAIM_RETURN_FIELD)).toBeTruthy();
      expect(data.get('submission')).not.toBe(new FormData(form).get('submission'));
      expect(data.has('description')).toBe(false);
      return data;
    }

    async function register(form: FormData): Promise<URL> {
      const previousWrites = sent.mock.calls.length;
      jest.mocked(uploadDocument).mockResolvedValueOnce({
        kind: 'REGISTERED',
        documentId: registered.documentId,
        fingerprint: { sizeBytes: 8, sha256: 'a'.repeat(64) },
      });
      sent.mockResolvedValueOnce({ data: registered, correlationId: 'registered' });
      await expect(submitAttachDocument(assetId, IDLE_DOCUMENT_FORM, form)).rejects.toThrow(
        'test redirect',
      );
      expect(sent).toHaveBeenCalledTimes(previousWrites + 1);
      expect(sent.mock.calls[previousWrites]?.[0]).toMatchObject({
        method: 'POST',
        path: `/v1/assets/${assetId}/documents`,
        credential: { accessToken: manager.accessToken, organizationId },
        idempotencyKey: form.get('submission'),
        body: { documentId: registered.documentId, kind: registered.kind, title: registered.title },
      });
      const url = jest.mocked(redirect).mock.calls.at(-1)?.[0];
      if (!url) throw new Error('Missing registration redirect');
      const target = new URL(url, 'http://portal.test');
      expect(target.pathname).toBe('/assets/' + assetId);
      expect(target.searchParams.get('ctx')).toBe(focused.ctx);
      expect(decodeURIComponent(url)).not.toMatch(/CLM-TWO|INS-OLD|DOC_|ADR_|صورت‌جلسه|scan\.pdf/);
      return target;
    }

    it('keeps the correction and its submission through an explicit new document registration', async () => {
      const rejected = { ...other, status: 'REJECTED' };
      answer(200, [rejected], [policy], 200, { dossier: [], evidence: [] });
      const query = {
        ctx: focused.ctx,
        claimCorrection: claimHistoryAnchor(manager, assetId, rejected.id),
      };
      const view = render(await dossier(query));
      const form = screen.getByRole<HTMLFormElement>('form', { name: title });
      expect(within(form).getByText(/مدرک قابل انتخابی/)).toBeVisible();
      expect(within(form).getByRole('button', { name: title })).toBeDisabled();
      fireEvent.change(within(form).getByLabelText(/شرح حادثه/), {
        target: { value: filingBody.description },
      });
      const before = new FormData(form);
      const target = await register(startRegistration(form));
      answer(200, [rejected], [policy], 200, updated);
      view.rerender(await dossier(Object.fromEntries(target.searchParams)));
      const resumed = screen.getByRole<HTMLFormElement>('form', { name: title });
      const document = within(resumed).getByRole('listbox');
      expect(document).toBeRequired();
      expect(document).toHaveDisplayValue(registered.title);
      const data = new FormData(resumed);
      for (const [field, value] of before) {
        if (field !== 'claimDocument') expect(data.get(field)).toBe(value);
      }
      expect(data.get('claimDocument')).toBeTruthy();
      expect(within(resumed).getByRole('button', { name: title })).toBeEnabled();
      expect(sent).toHaveBeenCalledTimes(1);

      // Following the rejected row again is a new filing, not an upload return.
      view.rerender(await dossier(query));
      const restarted = screen.getByRole<HTMLFormElement>('form', { name: title });
      expect(new FormData(restarted).get('submission')).not.toBe(data.get('submission'));
      expect(restarted).toHaveFormValues({
        selection: before.get('selection'),
        description: '',
        claimDocument: '',
      });
      expect(within(restarted).getByRole('button', { name: title })).toBeDisabled();
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it('returns to the edited policy and private draft, then files once with the newly checked document only on explicit submit', async () => {
      answer(200, [other], [policy, secondPolicy], 200, { dossier: [], evidence: [] });
      const view = render(
        await dossier({
          ctx: focused.ctx,
          claimPolicy: policyHistoryAnchor(manager, assetId, secondPolicy.id),
        }),
      );
      const form = screen.getByRole<HTMLFormElement>('form', { name: title });
      fireEvent.change(within(form).getByRole('combobox'), {
        target: { value: policyHistoryAnchor(manager, assetId, policy.id) },
      });
      fillIncident(form);
      const before = new FormData(form);
      const target = await register(startRegistration(form));
      expect(target.hash).toBe('#insurance-claim-form');
      expect(target.searchParams.has('claimRetry')).toBe(false);
      const encoded = String(target.searchParams.get('claimDocument')).split('.')[0] ?? '';
      expect(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))).toEqual({
        filingKey: expect.stringMatching(/^[\w-]{43}$/),
        value: expect.stringMatching(/^[\w-]{43}$/),
        exp: expect.any(Number),
      });
      expect(decodeURIComponent(target.href)).not.toMatch(
        /PRIV-CLAIM-TEST|محرمانه|9007199254740993|2026-06-01|۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳|INS-SECOND/,
      );
      expect(target.href).not.toContain(String(before.get('submission')));
      answer(200, [other], [secondPolicy, policy], 200, updated);
      view.rerender(await dossier(Object.fromEntries(target.searchParams)));
      const resumed = screen.getByRole<HTMLFormElement>('form', { name: title });
      expect(within(resumed).getByRole('listbox')).toHaveDisplayValue(registered.title);
      const data = new FormData(resumed);
      for (const [field, value] of before) expect(data.get(field)).toBe(value);
      expect(sent).toHaveBeenCalledTimes(1);
      answer(200, [other, selected], [policy, secondPolicy], 200, { ...updated, detail: receipt });
      sent
        .mockResolvedValueOnce({ data: receipt, correlationId: 'filed' })
        .mockResolvedValueOnce({ data: linked, correlationId: 'attached' });
      await expect(submitClaimRecord(assetId, null, IDLE_RECORD_FORM, data)).rejects.toThrow(
        'test redirect',
      );
      expect(sent.mock.calls.map(([request]) => request.path)).toEqual([
        `/v1/assets/${assetId}/documents`,
        claimsPath,
        claimsPath + '/' + selected.id + '/documents',
      ]);
      expect(sent.mock.calls[1]?.[0]).toMatchObject({
        method: 'POST',
        idempotencyKey: before.get('submission'),
        body: filingBody,
        credential: { accessToken: manager.accessToken, organizationId },
      });
      expect(sent.mock.calls[2]?.[0].body).toEqual({ documentId: registered.documentId });
      refresh();
    });

    it('files only on click and retries only the registered attachment after a lost response', async () => {
      const view = render(await dossier());
      const form = selectFirstOption(title);
      fillIncident(form);
      const target = await register(startRegistration(form));
      answer(200, [selected], [policy], 200, { ...updated, detail: receipt });
      view.rerender(await dossier(Object.fromEntries(target.searchParams)));
      expect(sent).toHaveBeenCalledTimes(1);
      const lost = new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT');
      sent
        .mockResolvedValueOnce({ data: receipt, correlationId: 'filed' })
        .mockRejectedValueOnce(lost)
        .mockRejectedValueOnce(lost);
      await act(async () => {
        fireEvent.click(within(form).getByRole('button', { name: title }));
      });
      expect(screen.queryByRole('form', { name: title })).toBeNull();
      expect(sent.mock.calls[1]?.[0].body).toEqual(filingBody);
      expect(sent.mock.calls[2]?.[0].body).toEqual({ documentId: registered.documentId });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'تلاش دوباره فقط برای پیوست مدرک' }));
      });
      const attachmentPath = claimsPath + '/' + selected.id + '/documents';
      expect(sent.mock.calls.map(([request]) => request.path)).toEqual([
        `/v1/assets/${assetId}/documents`,
        claimsPath,
        attachmentPath,
        attachmentPath,
      ]);
      expect(sent.mock.calls[3]?.[0]).toEqual(sent.mock.calls[2]?.[0]);
      expect(redirect).toHaveBeenCalledTimes(1);
    });

    it('never substitutes another policy when the selected policy disappears during registration', async () => {
      const view = render(await dossier());
      const form = selectFirstOption(title);
      fillIncident(form);
      const before = new FormData(form);
      const target = await register(startRegistration(form));
      answer(200, [], [secondPolicy], 200, updated);
      view.rerender(await dossier(Object.fromEntries(target.searchParams)));
      const ui = within(form);
      expect(ui.getByText(/بیمه‌نامهٔ انتخاب‌شده در دسترس نیست/)).toBeVisible();
      expect(ui.getByRole('combobox')).toBeInvalid();
      expect(ui.getByRole('button', { name: title })).toBeDisabled();
      expect(ui.getByRole('listbox')).toHaveDisplayValue(registered.title);
      const resumed = new FormData(form);
      expect(resumed.get('selection')).toBe('');
      expect(resumed.get('claimNumber')).toBe('');
      for (const field of ['incidentAt', 'description', 'claimedAmountMinor', 'submission']) {
        expect(resumed.get(field)).toBe(before.get(field));
      }
      fireEvent.change(ui.getByRole('combobox'), {
        target: { value: policyHistoryAnchor(manager, assetId, secondPolicy.id) },
      });
      expect(ui.getByRole('button', { name: title })).toBeEnabled();
      expect(ui.getByRole('listbox')).toHaveDisplayValue(registered.title);
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['removed', [doc]],
      ['ambiguous title', [registered, { ...doc, title: registered.title }]],
      ['foreign organization', [doc, { ...registered, organizationId: 'ORG_2' }]],
      ['foreign asset', [doc, { ...registered, assetId: 'AST-FOREIGN' }]],
      ['changed reference', [doc, { ...registered, id: 'ADR-STALE' }]],
      ['changed content', [doc, { ...registered, documentId: 'DOC-STALE' }]],
      ['changed title', [doc, { ...registered, title: 'مدرک دیگر' }]],
    ] as const)(
      'requires a new choice after returning with a %s document',
      async (_label, documents) => {
        const view = render(await dossier(focused));
        const form = selectFirstOption(title);
        fillIncident(form);
        const target = await register(startRegistration(form));
        answer(200, [selected], [policy], 200, { ...updated, dossier: documents });
        const query = Object.fromEntries(target.searchParams);
        view.rerender(await dossier(query));
        const resumed = screen.getByRole<HTMLFormElement>('form', { name: title });
        const ui = within(resumed);
        expect(new FormData(resumed).get('description')).toBe(filingBody.description);
        expect(ui.getByText('مدرک قبلی در دسترس نیست. دوباره انتخاب کنید.')).toBeVisible();
        expect(ui.getByRole('button', { name: title })).toBeDisabled();
        fireEvent.change(ui.getByRole('listbox'), { target: { value: '' } });
        view.rerender(await dossier(query));
        expect(ui.getByRole('button', { name: title })).toBeEnabled();
        // A rejected dossier leaves no picker once the stale choice is cleared.
        expect(new FormData(resumed).get('claimDocument') ?? '').toBe('');
        expect(sent).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      ['removed', [], 'NOT_FOUND'],
      ['foreign asset', [{ ...registered, assetId: 'AST-FOREIGN' }], 'INVALID'],
      ['foreign tenant', [{ ...registered, organizationId: 'ORG_2' }], 'INVALID'],
      ['replaced', [{ ...registered, documentId: 'DOC-CHANGED' }], 'NOT_FOUND'],
    ] as const)(
      'rechecks a returned reference at submit and refuses a %s document before filing',
      async (_label, documents, rejection) => {
        const view = render(await dossier());
        const form = selectFirstOption(title);
        fillIncident(form);
        const target = await register(startRegistration(form));
        answer(200, [selected], [policy], 200, updated);
        view.rerender(await dossier(Object.fromEntries(target.searchParams)));
        const resumed = screen.getByRole<HTMLFormElement>('form', { name: title });
        expect(within(resumed).getByRole('listbox')).toHaveDisplayValue(registered.title);
        answer(200, [selected], [policy], 200, { ...updated, dossier: documents });
        const outcome = await submitClaimRecord(
          assetId,
          null,
          IDLE_RECORD_FORM,
          new FormData(resumed),
        );
        expect(outcome.kind).toBe(rejection);
        expect(gateway.mock.calls.some(([request]) => request.path.endsWith('/dossier'))).toBe(
          true,
        );
        expect(sent).toHaveBeenCalledTimes(1);
        expect(redirect).toHaveBeenCalledTimes(1);
      },
    );

    it('keeps the draft on cancel and ignores a late return even if another claim was open', async () => {
      const view = render(await dossier(focused));
      const form = selectFirstOption(title);
      fillIncident(form);
      const before = new FormData(form);
      const upload = startRegistration(form);
      fireEvent.click(screen.getByRole('button', { name: 'بازگشت به پیش‌نویس خسارت' }));
      expect(within(form).getByRole('button', { name: title })).toBeEnabled();
      expect([...new FormData(form)]).toEqual([...before]);
      expect(sent).not.toHaveBeenCalled();
      const target = await register(upload);
      answer(200, [selected], [policy], 200, updated);
      view.rerender(await dossier(Object.fromEntries(target.searchParams)));
      expect(within(form).getByRole('listbox')).toHaveValue('');
      expect(new FormData(form).get('description')).toBe(filingBody.description);
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it.each(['missing target', 'tampered', 'duplicate', 'another draft'])(
      'does not adopt a document from a %s return',
      async (kind) => {
        let unrelated: string | undefined;
        if (kind === 'another draft') {
          const previous = render(await dossier());
          const target = startRegistration(selectFirstOption(title)).get(CLAIM_RETURN_FIELD);
          unrelated = claimDocumentReturn(manager, assetId, target, registered)?.claimDocument;
          expect(unrelated).toBeTruthy();
          previous.unmount();
        }
        const view = render(await dossier());
        const form = selectFirstOption(title);
        fillIncident(form);
        const upload = startRegistration(form);
        if (kind === 'missing target') upload.delete(CLAIM_RETURN_FIELD);
        const target = await register(upload);
        const query: Record<string, string | string[]> = Object.fromEntries(target.searchParams);
        const token = String(query.claimDocument);
        if (kind === 'tampered') query.claimDocument = token + 'x';
        if (kind === 'duplicate') query.claimDocument = [token, token];
        if (unrelated) query.claimDocument = unrelated;
        answer(200, [selected], [policy], 200, updated);
        view.rerender(await dossier(query));
        expect(screen.queryByRole('region', { name: 'ثبت مدرک برای درخواست تازه' })).toBeNull();
        expect(new FormData(form).get('description')).toBe(filingBody.description);
        expect(
          within(form).getByText('مدرک قبلی در دسترس نیست. دوباره انتخاب کنید.'),
        ).toBeVisible();
        expect(within(form).getByRole('button', { name: title })).toBeDisabled();
        expect(sent).toHaveBeenCalledTimes(1);
      },
    );

    it('preselects the new document, then requires an explicit attachment and reuses its key after a lost response', async () => {
      const view = render(await dossier(focused));
      expect(link('ثبت مدرک تازه در پروندهٔ دارایی').hash).toBe('#documents');
      const registration = registrationForm();
      expect(registration.get(CLAIM_RETURN_FIELD)).toBeTruthy();
      const target = await register(registration);
      expect(target.hash).toBe('#' + focus);
      expect(target.searchParams.get('claimFocus')).toBe(focus);
      expect(target.searchParams.has('claimRetry')).toBe(false);
      answer(200, [selected], [policy], 200, updated);
      view.rerender(await dossier(Object.fromEntries(target.searchParams)));
      const form = screen.getByRole<HTMLFormElement>('form', { name: attachTitle });
      expect(form).toBeVisible();
      expect(within(form).getByRole('combobox')).toHaveDisplayValue(registered.title);
      const data = new FormData(form);
      expect(data.get('selection')).toBe(target.searchParams.get('claimDocument'));
      expect(data.get('submission')).not.toBe(registration.get('submission'));
      expect(sent).toHaveBeenCalledTimes(1);

      sent.mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT'));
      const held = await submitClaimRecord(assetId, focus, IDLE_RECORD_FORM, data);
      expect(held).toMatchObject({ kind: 'UNCONFIRMED', submissionId: data.get('submission') });
      expect(redirect).toHaveBeenCalledTimes(1);
      data.set('claimIntent', 'retry');
      sent.mockResolvedValueOnce({ data: linked, correlationId: 'retried' });
      await expect(submitClaimRecord(assetId, focus, held, data)).rejects.toThrow('test redirect');
      expect(sent).toHaveBeenCalledTimes(3);
      const request = sent.mock.calls[1]?.[0];
      expect(request).toMatchObject({
        method: 'POST',
        path: claimsPath + '/' + selected.id + '/documents',
        credential: { accessToken: manager.accessToken, organizationId },
        idempotencyKey: data.get('submission'),
      });
      expect(request?.body).toEqual({ documentId: registered.documentId });
      expect(sent.mock.calls[2]?.[0]).toEqual(request);
      const refreshed = refresh();
      expect(refreshed.claimDocument).toBeUndefined();
      answer(200, [selected], [policy], 200, { ...updated, evidence: [linked] });
      view.rerender(await dossier(refreshed));
      expect(screen.getByText(/پیوست‌های ثبت‌شده: ۱/)).toBeVisible();
      const next = selectFirstOption(attachTitle);
      expect(within(next).queryByRole('option', { name: registered.title })).toBeNull();
      expect(within(next).getByRole('combobox')).toHaveDisplayValue(doc.title);
    });

    it('replaces a previously invalid choice on return from registration', async () => {
      const view = render(await dossier(focused));
      fireEvent.click(screen.getByText(attachTitle + '…'));
      const form = screen.getByRole('form', { name: attachTitle });
      await act(async () => {
        fireEvent.click(within(form).getByRole('button', { name: attachTitle }));
      });
      expect(within(form).getByRole('combobox')).toHaveAttribute('aria-invalid', 'true');
      expect(sent).not.toHaveBeenCalled();
      const target = await register(registrationForm());
      answer(200, [selected], [policy], 200, updated);
      view.rerender(await dossier(Object.fromEntries(target.searchParams)));
      const choice = within(screen.getByRole('form', { name: attachTitle })).getByRole('combobox');
      expect(choice).toHaveDisplayValue(registered.title);
      expect(choice).not.toHaveAttribute('aria-invalid');
    });

    it('keeps an unconfirmed attachment locked to its original document across registration', async () => {
      const view = render(await dossier(focused));
      const form = selectFirstOption(attachTitle);
      const original = new FormData(form);
      sent.mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT'));
      await act(async () => {
        fireEvent.click(within(form).getByRole('button', { name: attachTitle }));
      });
      expect(sent).toHaveBeenCalledTimes(1);
      const target = await register(registrationForm());
      answer(200, [selected], [policy], 200, updated);
      view.rerender(await dossier(Object.fromEntries(target.searchParams)));
      const held = screen.getByRole<HTMLFormElement>('form', { name: attachTitle });
      expect(within(held).queryByRole('combobox')).toBeNull();
      const retry = new FormData(held);
      expect(retry.get('claimIntent')).toBe('retry');
      expect(retry.get('submission')).toBe(original.get('submission'));
      expect(retry.get('selection')).toBe(original.get('selection'));
      expect(retry.get('selection')).not.toBe(target.searchParams.get('claimDocument'));
      expect(sent).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['removed', [doc], 'NOT_FOUND'],
      ['another tenant', [doc, { ...registered, organizationId: 'ORG_2' }], 'INVALID'],
      ['another asset', [doc, { ...registered, assetId: 'AST-FOREIGN' }], 'INVALID'],
    ] as const)('rejects a stale preselection before writing (%s)', async (_, documents, kind) => {
      const view = render(await dossier(focused));
      const target = await register(registrationForm());
      answer(200, [selected], [policy], 200, updated);
      view.rerender(await dossier(Object.fromEntries(target.searchParams)));
      const form = new FormData(screen.getByRole<HTMLFormElement>('form', { name: attachTitle }));
      answer(200, [selected], [policy], 200, { dossier: documents, evidence: [] });
      expect(await submitClaimRecord(assetId, focus, IDLE_RECORD_FORM, form)).toMatchObject({
        kind,
      });
      expect(sent).toHaveBeenCalledTimes(1);
      expect(redirect).toHaveBeenCalledTimes(1);
    });

    it('offers the first registration from an empty dossier and drops a removed selection on return', async () => {
      answer(200, [selected], [policy], 200, { dossier: [], evidence: [] });
      const view = render(await dossier(focused));
      expect(screen.queryByText(attachTitle + '…')).toBeNull();
      const target = await register(registrationForm());
      expect(target.hash).toBe('#' + focus);
      answer(200, [selected], [policy], 200, {
        ...updated,
        evidence: [{ ...removedReplay, documentId: registered.documentId }],
      });
      view.rerender(await dossier(Object.fromEntries(target.searchParams)));
      fireEvent.click(screen.getByText(attachTitle + '…'));
      const form = screen.getByRole('form', { name: attachTitle });
      expect(within(form).getByRole('combobox')).toHaveValue('');
      expect(within(form).queryByRole('option', { name: registered.title })).toBeNull();
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it('drops the registration preselection if the returned file metadata changed', async () => {
      const view = render(await dossier(focused));
      const target = await register(registrationForm());
      const renamed = { ...registered, title: 'تصویر اصلاح‌شده' };
      answer(200, [selected], [policy], 200, { dossier: [doc, renamed], evidence: [] });
      view.rerender(await dossier(Object.fromEntries(target.searchParams)));
      fireEvent.click(screen.getByText(attachTitle + '…'));
      const form = screen.getByRole('form', { name: attachTitle });
      expect(within(form).getByRole('combobox')).toHaveValue('');
      expect(within(form).getByRole('option', { name: renamed.title })).toBeVisible();
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it('only offers a return from registration for a readable claim that accepts evidence', async () => {
      const view = render(await dossier({ ...focused, claimFocus: [focus, focus] }));
      function expectOrdinaryRegistration(): void {
        expect(screen.getByText('پیوست مدرک…')).toBeVisible();
        expect(view.container.querySelector(`input[name="${CLAIM_RETURN_FIELD}"]`)).toBeNull();
        expect(screen.queryByText('ثبت مدرک تازه در پروندهٔ دارایی')).toBeNull();
      }
      expectOrdinaryRegistration();
      const elsewhere = claimHistoryAnchor(manager, 'AST-FOREIGN', selected.id);
      view.rerender(await dossier({ ...focused, claimFocus: elsewhere }));
      expectOrdinaryRegistration();
      answer(200, [selected], [policy], 200, { ...files, detail: { organizationId: 'ORG_2' } });
      view.rerender(await dossier(focused));
      expectOrdinaryRegistration();
      const closed = { ...selected, status: 'APPROVED' };
      answer(200, [closed], [policy], 200, { ...files, detail: closed });
      view.rerender(await dossier(focused));
      expectOrdinaryRegistration();
      expect(sent).not.toHaveBeenCalled();
    });

    it.each(['existing', 'new'])(
      'binds the %s claim return to the same login, role, organization and asset',
      async (kind) => {
        render(await dossier(focused));
        const form =
          kind === 'new' ? startRegistration(selectFirstOption(title)) : registrationForm();
        const token = form.get(CLAIM_RETURN_FIELD);
        const foreign = {
          ...manager,
          organizationId: 'ORG_2',
          accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
        };
        for (const identity of [foreign, session, { ...manager, csrfToken: 'rotated' }]) {
          expect(claimDocumentReturn(identity, assetId, token, registered)).toBeUndefined();
        }
        expect(claimDocumentReturn(manager, 'AST-FOREIGN', token, registered)).toBeUndefined();
      },
    );

    it('does not open the form for a raw or ambiguous document choice', async () => {
      const view = render(await dossier(focused));
      const target = await register(registrationForm());
      const choice = String(target.searchParams.get('claimDocument'));
      answer(200, [selected], [policy], 200, updated);
      for (const claimDocument of [registered.documentId, [choice, choice]]) {
        view.rerender(await dossier({ ...focused, claimDocument }));
        const trigger = screen.getByText(attachTitle + '…');
        expect(trigger.closest('details')).not.toHaveAttribute('open');
        expect(trigger.closest('details')?.querySelector('select')).toHaveValue('');
      }
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it.each(['tampered', 'duplicated'])(
      'drops a %s return token without changing registration',
      async (mode) => {
        render(await dossier(focused));
        const form = registrationForm();
        const token = String(form.get(CLAIM_RETURN_FIELD));
        if (mode === 'tampered') form.set(CLAIM_RETURN_FIELD, token + 'x');
        else form.append(CLAIM_RETURN_FIELD, token);
        const target = await register(form);
        expect(target.hash).toBe('');
        expect(target.searchParams.has('claimFocus')).toBe(false);
        expect(target.searchParams.has('claimDocument')).toBe(false);
      },
    );
  });

  describe('review of an existing claim', () => {
    const focused = { ctx: pageContext(manager), claimFocus: focus };
    const start = 'آغاز بررسی خسارت';
    const decide = 'ثبت تصمیم دربارهٔ خسارت';
    const readAgain = 'بازخوانی وضعیت پرونده و مدارک';
    const filedVersion = 'a'.repeat(43);
    const reviewedVersion = 'b'.repeat(43);
    const review = { ...receipt, status: 'UNDER_REVIEW' };
    const authorized = { ...review, canDecide: true };
    const approved = {
      ...review,
      status: 'APPROVED',
      approvedAmountMinor: filingBody.claimedAmountMinor,
      decidedBy: manager.subject,
      decidedAt: '2026-06-02T00:00:00.000Z',
      updatedAt: '2026-06-02T00:00:00.000Z',
      decisionNotes: 'مستندات بررسی شد',
    };
    const path = claimsPath + '/' + selected.id;
    const credential = { accessToken: manager.accessToken, organizationId };

    function serve(
      detail: Record<string, unknown> & { status: string },
      evidence: readonly unknown[] = [attachment],
      dossier: readonly unknown[] = files.dossier,
    ): void {
      const unrelated = { ...other, description: 'شرح محرمانهٔ پروندهٔ دیگر' };
      answer(200, [unrelated, { ...selected, status: detail.status }], [policy], 200, {
        dossier,
        evidence,
        detail: {
          documentSetVersion: detail.status === 'SUBMITTED' ? filedVersion : reviewedVersion,
          ...detail,
        },
      });
    }

    function reviewForm(name: string): HTMLFormElement {
      return screen.getByRole<HTMLFormElement>('form', { name });
    }

    function approval(): FormData {
      const form = new FormData(reviewForm(decide));
      form.set('decision', 'APPROVED');
      form.set('approvedAmountMinor', '۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳');
      form.set('notes', approved.decisionNotes);
      return form;
    }

    const photo = { id: 'ADR-TWO', documentId: 'DOC-TWO', kind: 'PHOTO', title: 'تصویر خسارت' };
    const sameTime = { ...attachment, id: 'CLD-TWO', documentId: photo.documentId };
    const evidenceList = 'زمان ثبت و حذف مدارک';

    it('shows only the matched narrative as text and keeps it out of links and action fields', async () => {
      const description = 'هنگام گردش به چپ،\nآینهٔ خودرو با <b>مانع</b> برخورد کرد.';
      serve({ ...authorized, description });
      const view = render(await records(focused));
      const form = reviewForm(decide);
      expect(within(form).getByText('شرح حادثه')).toBeVisible();
      const narrative = within(form).getByText(/هنگام گردش به چپ/);
      expect(narrative).toBeVisible();
      expect(narrative.textContent).toBe(description);
      expect(narrative).toHaveAttribute('dir', 'auto');
      expect(narrative.children).toHaveLength(0);
      expect(screen.getByRole('list', { name: evidenceList })).toHaveTextContent(doc.title);
      expect(view.container.innerHTML).not.toMatch(/محرمانه|PRIV-CLAIM-TEST|9007199254740993/);
      for (const link of screen.getAllByRole<HTMLAnchorElement>('link')) {
        expect(decodeURIComponent(link.href)).not.toContain('آینه');
      }

      const data = new FormData(form);
      expect(Array.from(data.keys()).sort()).toEqual([
        'approvedAmountMinor',
        'baseline',
        'csrf',
        'decision',
        'notes',
        'submission',
      ]);
      expect(Array.from(data.values()).join('')).not.toContain('آینه');
      const body = String(data.get('baseline')).split('.')[0] ?? '';
      expect(JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))).toEqual({
        assetId,
        claimAnchor: focus,
        status: 'UNDER_REVIEW',
        version: expect.stringMatching(/^[\w-]{43}$/),
        submissionId: data.get('submission'),
        exp: expect.any(Number),
      });
      expect(sent).not.toHaveBeenCalled();
    });

    it('refuses a decision when only the narrative changed and resets the draft on reread', async () => {
      serve(authorized);
      const view = render(await records(focused));
      const form = reviewForm(decide);
      expect(within(form).getByText(filingBody.description)).toBeVisible();
      fireEvent.change(within(form).getByRole('combobox'), { target: { value: 'APPROVED' } });
      fireEvent.change(within(form).getByLabelText(/مبلغ تأییدشده/), { target: { value: '۵۰۱' } });
      const description = 'شرح اصلاح‌شدهٔ حادثه پس از بازدید';
      serve({ ...authorized, description });
      await act(async () => {
        fireEvent.click(within(form).getByRole('button'));
      });
      expect(screen.queryByRole('form', { name: decide })).toBeNull();
      expect(view.container.innerHTML).not.toContain(description);
      const retry = link(readAgain);
      expect(decodeURIComponent(retry.href)).not.toMatch(/محرمانه|اصلاح/);
      expect(sent).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
      view.rerender(await records(Object.fromEntries(retry.searchParams)));
      const fresh = within(reviewForm(decide));
      expect(fresh.getByText(description)).toBeVisible();
      expect(fresh.getByRole('combobox')).toHaveValue('');
      expect(fresh.getByLabelText(/مبلغ تأییدشده/)).toHaveValue('');
    });

    it('withholds the narrative and refuses a held decision on invalid evidence or lost scope', async () => {
      serve(authorized);
      const view = render(await records(focused));
      const held = approval();
      for (const change of [
        { canDecide: false },
        { organizationId: 'ORG_2' },
        { assetId: 'AST-OTHER' },
        { description: 'شرح کوتاه' },
        { description: 'ن'.repeat(2001) },
        { description: '\u200c'.repeat(10) },
        { description: filingBody.description + '\u061c' },
        { description: filingBody.description + '\u0000' },
        { description: filingBody.description + '\ud800' },
        { description: ' ' + filingBody.description },
      ]) {
        serve({ ...authorized, ...change });
        view.rerender(await records(focused));
        expect(screen.queryByRole('form', { name: decide })).toBeNull();
        expect(view.container.innerHTML).not.toContain(filingBody.description);
        if ('description' in change) {
          expect(view.container.textContent).not.toContain(change.description);
        }
        await expect(submitClaimReview(null, held)).resolves.toMatchObject({ kind: 'REFUSED' });
      }
      expect(sent).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
    });

    it('identifies same-time evidence by file ID and tolerates a reordered dossier', async () => {
      const unrelated = { ...doc, id: 'ADR-THREE', documentId: 'DOC-THREE', title: 'برگهٔ دیگر' };
      serve(
        authorized,
        [attachment, sameTime],
        [{ ...photo, issuedAt: '2026-01-01T00:00:00.000Z' }, unrelated, doc],
      );
      const view = render(await records(focused));
      const list = screen.getByRole('list', { name: evidenceList });
      const items = within(list).getAllByRole('listitem');
      expect(items).toHaveLength(2);
      expect(items[0]).toHaveTextContent(/مدرک ۱.*گزارش حادثه.*سایر/);
      expect(items[1]).toHaveTextContent(/مدرک ۲.*تصویر خسارت.*عکس/);
      expect(Array.from(list.querySelectorAll('time'), (time) => time.dateTime)).toEqual([
        attachment.attachedAt,
        attachment.attachedAt,
      ]);
      expect(list).not.toHaveTextContent(unrelated.title);
      expect(view.container.innerHTML).not.toMatch(
        /(CLD|DOC|ADR)-(ONE|TWO|THREE)|9007199254740993/,
      );
      expect(reviewForm(decide)).toHaveTextContent(/به معنی تأیید بیمه‌گر یا پرداخت نیست/);
      const form = approval();
      serve(
        authorized,
        [attachment, sameTime],
        [doc, { ...photo, issuedAt: '2026-01-01T03:30:00+03:30' }],
      );
      sent.mockResolvedValueOnce({ data: approved, correlationId: 'decided' });
      await expect(submitClaimReview(null, form)).rejects.toThrow('test redirect');
      expect(sent).toHaveBeenCalledTimes(1);
      expect(sent.mock.calls[0]?.[0].body).toEqual({
        decision: 'APPROVED',
        notes: approved.decisionNotes,
        approvedAmountMinor: approved.approvedAmountMinor,
        documentSetVersion: reviewedVersion,
      });
    });

    it('refuses changes to either matched dossier link even with an unchanged claim version', async () => {
      serve(authorized, [attachment, sameTime], [photo, doc]);
      render(await records(focused));
      const form = approval();
      for (const change of [
        { title: 'تصویر جایگزین' },
        { kind: 'OTHER' },
        { id: 'ADR-NEW' },
        { issuedAt: selected.incidentAt },
        { expiresAt: approved.updatedAt },
      ]) {
        serve(authorized, [attachment, sameTime], [doc, { ...photo, ...change }]);
        await expect(submitClaimReview(null, form)).resolves.toMatchObject({ kind: 'REFUSED' });
      }
      serve(
        authorized,
        [attachment, sameTime],
        [
          { ...doc, documentId: photo.documentId },
          { ...photo, documentId: doc.documentId },
        ],
      );
      await expect(submitClaimReview(null, form)).resolves.toMatchObject({ kind: 'REFUSED' });
      expect(sent).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
    });

    it('suppresses missing, ambiguous or out-of-scope evidence on display and submission', async () => {
      serve(authorized);
      const view = render(await records(focused));
      const form = approval();
      const foreign = { ...doc, title: 'عنوان خارج از پرونده' };
      for (const dossier of [
        [],
        [{ ...foreign, documentId: doc.id }],
        [{ ...foreign, documentId: ' ' + doc.documentId }],
        [{ ...foreign, organizationId: 'ORG_2' }],
        [{ ...foreign, assetId: 'AST-OTHER' }],
        [{ ...foreign, deletedAt: approved.updatedAt }],
        [{ ...foreign, removedAt: approved.updatedAt }],
        [{ ...foreign, documentRemovedAt: approved.updatedAt }],
        [{ ...foreign, state: 'DOCUMENT_REMOVED' }],
        [{ ...foreign, kind: 'UNKNOWN' }],
        [{ ...foreign, title: '\u200c\u200c' }],
        [{ ...foreign, title: foreign.title + '\u202e' }],
        [{ ...foreign, issuedAt: '2026-01-02T00:00:00.000001Z' }],
        [doc, { ...foreign, id: photo.id }],
        [doc, { ...foreign, id: photo.id, documentId: ' ' + doc.documentId }],
        [doc, { ...foreign, id: doc.id + ' ', documentId: photo.documentId }],
        [doc, { ...foreign, documentId: photo.documentId }],
        [doc, { ...doc, id: photo.id, documentId: photo.documentId }],
        [doc, { ...photo, kind: doc.kind, title: 'گزارش  حادثه\u200c' }],
      ]) {
        serve(authorized, [attachment], dossier);
        view.rerender(await records(focused));
        expect(screen.getByText(/تطبیق پیوست‌ها با مدارک این دارایی ممکن نشد/)).toBeVisible();
        expect(screen.queryByRole('form', { name: decide })).toBeNull();
        expect(screen.queryByRole('list', { name: evidenceList })).toBeNull();
        expect(view.container.innerHTML).not.toContain(foreign.title);
        expect(view.container.innerHTML).not.toContain(filingBody.description);
        await expect(submitClaimReview(null, form)).resolves.toMatchObject({ kind: 'REFUSED' });
      }
      expect(link('تلاش دوباره برای بررسی مدارک پرونده').searchParams.get('claimFocus')).toBe(
        focus,
      );
      expect(sent).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
    });

    it('does not open a review if the page and the scoped dossier disagree', async () => {
      serve(receipt);
      const view = render(await records(focused));
      const form = new FormData(reviewForm(start));
      serve(receipt, [attachment], [{ ...doc, title: 'نسخهٔ جدید گزارش' }]);
      await expect(submitClaimReview(null, form)).resolves.toMatchObject({ kind: 'REFUSED' });
      const readPage = jest.mocked(fetchDossier);
      readPage.mockImplementationOnce(async (...args) => {
        const page = await jest
          .requireActual<typeof import('@/server/assets')>('@/server/assets')
          .fetchDossier(...args);
        if (page.kind === 'OK') page.data.documents = [{ ...doc, issuedAt: null, expiresAt: null }];
        return page;
      });
      view.rerender(await records(focused));
      expect(screen.queryByRole('form', { name: start })).toBeNull();
      expect(screen.queryByRole('list', { name: evidenceList })).toBeNull();
      expect(view.container.innerHTML).not.toContain('نسخهٔ جدید گزارش');
      expect(sent).not.toHaveBeenCalled();
    });

    it.each(['APPROVED', 'REJECTED'])(
      'inspects just the focused file, starts review, decides and rereads %s',
      async (decision) => {
        const incident = { description: 'خودرو هنگام بازگشت از کارگاه با مانع برخورد کرد.' };
        serve({ ...receipt, ...incident });
        const view = render(await records());
        expect(screen.queryByRole('form', { name: start })).toBeNull();
        expect(claimReads()).toEqual([claimsPath]);
        view.rerender(await records(focused));
        expect(claimReads()).toEqual([claimsPath, claimsPath, path]);
        expect(screen.getByText(/پیوست‌های ثبت‌شده: ۱/)).toBeInTheDocument();
        expect(screen.queryByRole('form', { name: decide })).toBeNull();
        expect(view.container.innerHTML).not.toContain(incident.description);
        const form = new FormData(reviewForm(start));
        form.set('notes', ' بررسی اولیه ');
        sent.mockResolvedValueOnce({ data: { ...review, ...incident }, correlationId: 'started' });
        await expect(submitClaimReview(null, form)).rejects.toThrow('test redirect');
        expect(sent.mock.calls[0]?.[0]).toMatchObject({
          path: path + '/review',
          credential,
          method: 'POST',
        });
        expect(sent.mock.calls[0]?.[0].body).toEqual({
          notes: 'بررسی اولیه',
          documentSetVersion: filedVersion,
        });
        const first = refresh();
        serve({ ...authorized, ...incident });
        view.rerender(await records(first));
        expect(screen.getByText(/خسارت ۲ · در حال بررسی/)).toBeInTheDocument();
        expect(screen.queryByRole('form', { name: start })).toBeNull();
        expect(within(reviewForm(decide)).getByText(incident.description)).toBeVisible();
        expect(view.container.innerHTML).not.toMatch(
          /CLM-TWO|DOC-ONE|PRIV-CLAIM-TEST|محرمانه|9007199254740993/,
        );
        expect(view.container.innerHTML).not.toContain(reviewedVersion);
        const data = approval();
        const isApproval = decision === 'APPROVED';
        const notes = isApproval ? approved.decisionNotes : 'مدارک کافی نیست';
        const result = {
          ...approved,
          ...incident,
          status: decision,
          decisionNotes: notes,
          approvedAmountMinor: isApproval ? approved.approvedAmountMinor : null,
        };
        data.set('decision', decision);
        data.set('notes', notes);
        if (!isApproval) data.set('approvedAmountMinor', '');
        sent.mockResolvedValueOnce({ data: result, correlationId: 'decided' });
        await expect(submitClaimReview(null, data)).rejects.toThrow('test redirect');
        expect(sent.mock.calls[1]?.[0]).toMatchObject({
          path: path + '/decision',
          credential,
          method: 'POST',
        });
        expect(sent.mock.calls[1]?.[0].body).toEqual({
          decision,
          notes,
          documentSetVersion: reviewedVersion,
          ...(isApproval ? { approvedAmountMinor: approved.approvedAmountMinor } : {}),
        });
        const last = refresh();
        expect(last.claimRetry).not.toEqual(first.claimRetry);
        serve(result);
        view.rerender(await records(last));
        expect(
          screen.getByText(isApproval ? /خسارت ۲ · تأیید ثبت شده/ : /خسارت ۲ · رد ثبت شده/),
        ).toBeInTheDocument();
        expect(screen.queryByRole('form', { name: decide })).toBeNull();
        expect(screen.queryByRole('form', { name: start })).toBeNull();
        expect(view.container.innerHTML).not.toContain(incident.description);
        await expect(submitClaimReview(null, data)).resolves.toMatchObject({ kind: 'REFUSED' });
        expect(sent).toHaveBeenCalledTimes(2);
        expect(redirect).toHaveBeenCalledTimes(2);
      },
    );

    it('refreshes the existing claim without confirming a removed attachment on replay', async () => {
      serve(authorized, []);
      const view = render(await records(focused));
      const staleDecision = approval();
      const form = new FormData(selectFirstOption(attachTitle));
      sent.mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT'));
      const held = await submitClaimRecord(assetId, focus, IDLE_RECORD_FORM, form);
      expect(held.kind).toBe('UNCONFIRMED');
      expect(redirect).not.toHaveBeenCalled();

      form.set('claimIntent', 'retry');
      sent.mockResolvedValueOnce({ data: removedReplay, correlationId: 'removed' });
      await expect(submitClaimRecord(assetId, focus, held, form)).rejects.toThrow('test redirect');
      expect(redirect).toHaveBeenCalledTimes(1);
      const query = refresh();
      expect(query.claimRetry).not.toBe(
        claimFormKey(manager, assetId, focus, String(form.get('submission'))),
      );
      expect(sent.mock.calls[0]?.[0]).toMatchObject({
        method: 'POST',
        path: path + '/documents',
        credential,
        idempotencyKey: form.get('submission'),
        body: { documentId: doc.documentId },
      });
      expect(sent.mock.calls[1]?.[0]).toEqual(sent.mock.calls[0]?.[0]);

      serve(authorized, [removedReplay]);
      view.rerender(await records(query));
      expect(claimReads()).toEqual([claimsPath, path]);
      expect(screen.getByText(/پیوست‌های ثبت‌شده: ۰/)).toBeVisible();
      expect(screen.getByText(/۱ مدرک حذف شده است/)).toBeVisible();
      const dates = screen.getByRole('list', { name: 'زمان ثبت و حذف مدارک' });
      expect(Array.from(dates.querySelectorAll('time'), (time) => time.dateTime)).toEqual([
        attachment.attachedAt,
        removedReplay.documentRemovedAt,
      ]);
      expect(view.container.innerHTML).not.toMatch(
        /CLD-ONE|DOC-ONE|CLM-TWO|PRIV-CLAIM-TEST|محرمانه|9007199254740993/,
      );
      expect(screen.queryByText(attachTitle + '…')).toBeNull();
      expect(reviewForm(decide)).toBeVisible();
      expect(dates).not.toHaveTextContent(doc.title);
      expect(within(reviewForm(decide)).getByRole('button', { name: decide })).toBeEnabled();
      // Forging approval against either the refreshed or the original form must fail.
      await expect(submitClaimReview(null, approval())).resolves.toMatchObject({ kind: 'REFUSED' });
      await expect(submitClaimReview(null, staleDecision)).resolves.toMatchObject({
        kind: 'REFUSED',
      });
      serve(review, [removedReplay]);
      view.rerender(await records(query));
      expect(screen.queryByRole('form', { name: decide })).toBeNull();
      expect(sent).toHaveBeenCalledTimes(2);
    });

    it('shows live file names and removal dates without offering approval or disclosing the narrative', async () => {
      const removed = {
        ...attachment,
        id: 'CLD-OLD',
        documentId: 'DOC-OLD',
        state: 'DOCUMENT_REMOVED',
        documentRemovedAt: approved.updatedAt,
      };
      serve(authorized, [attachment, removed]);
      const view = render(await records(focused));
      const dates = screen.getByRole('list', { name: 'زمان ثبت و حذف مدارک' });
      expect(Array.from(dates.querySelectorAll('time'), (time) => time.dateTime)).toEqual([
        attachment.attachedAt,
        removed.attachedAt,
        removed.documentRemovedAt,
      ]);
      expect(dates).toHaveTextContent(/مدرک ۲.*حذف در/);
      expect(dates).toHaveTextContent(doc.title);
      const ui = within(reviewForm(decide));
      expect(ui.getByRole('combobox')).toBeEnabled();
      expect(ui.queryByRole('option', { name: 'تأیید خسارت' })).toBeNull();
      expect(ui.queryByLabelText(/مبلغ تأییدشده/)).toBeNull();
      expect(screen.getByText(/۱ مدرک حذف شده است/)).toBeVisible();
      expect(view.container.innerHTML).not.toMatch(
        /CLD-OLD|DOC-OLD|CLD-ONE|DOC-ONE|CLM-TWO|PRIV-CLAIM-TEST|محرمانه|9007199254740993/,
      );
      expect(reviewForm(decide)).toBeVisible();
      serve(authorized, [{ ...attachment, attachedAt: undefined }]);
      view.rerender(await records(focused));
      expect(screen.queryByRole('form', { name: decide })).toBeNull();
      expect(screen.queryByRole('list', { name: 'زمان ثبت و حذف مدارک' })).toBeNull();
      expect(sent).not.toHaveBeenCalled();
    });

    it.each([
      { stage: 'removal', evidence: [removedReplay], dossier: [] },
      { stage: 'replacement', evidence: [removedReplay, sameTime], dossier: [photo] },
    ])(
      'starts review after $stage, allows only reasoned rejection and reopens correction',
      async ({ evidence, dossier }) => {
        const submittedVersion = 'c'.repeat(43);
        serve({ ...receipt, documentSetVersion: submittedVersion }, evidence, dossier);
        const view = render(await records(focused));
        const initiation = reviewForm(start);
        expect(within(initiation).getByRole('button', { name: start })).toBeEnabled();
        expect(
          screen.getByText(/حتی با افزودن مدرک جایگزین، تأیید این پرونده ممکن نیست/),
        ).toBeVisible();
        expect(screen.getByText(/برای رد خسارت، ابتدا بررسی را آغاز کنید/)).toBeVisible();
        expect(screen.queryByRole('form', { name: decide })).toBeNull();
        expect(view.container.innerHTML).not.toContain(submittedVersion);
        expect(view.container.innerHTML).not.toMatch(
          /CLD-ONE|DOC-ONE|CLM-TWO|PRIV-CLAIM-TEST|محرمانه|9007199254740993/,
        );
        const request = new FormData(initiation);
        sent.mockResolvedValueOnce({ data: review, correlationId: 'started' });
        await expect(submitClaimReview(null, request)).rejects.toThrow('test redirect');
        expect(sent.mock.calls[0]?.[0]).toMatchObject({
          path: path + '/review',
          method: 'POST',
          credential,
        });
        expect(sent.mock.calls[0]?.[0].body).toEqual({ documentSetVersion: submittedVersion });

        const documentSetVersion = 'd'.repeat(43);
        serve({ ...authorized, documentSetVersion }, evidence, dossier);
        await expect(submitClaimReview(null, request)).resolves.toMatchObject({ kind: 'REFUSED' });
        view.rerender(await records(refresh()));
        const form = reviewForm(decide);
        const ui = within(form);
        expect(ui.getByRole('combobox')).toBeEnabled();
        expect(ui.queryByRole('option', { name: 'تأیید خسارت' })).toBeNull();
        expect(ui.queryByLabelText(/مبلغ تأییدشده/)).toBeNull();
        expect(view.container.innerHTML).not.toContain(documentSetVersion);
        expect(view.container.innerHTML).not.toContain(filingBody.description);
        await expect(submitClaimReview(null, approval())).resolves.toMatchObject({
          kind: 'REFUSED',
        });
        expect(sent).toHaveBeenCalledTimes(1);
        fireEvent.change(ui.getByRole('combobox'), { target: { value: 'REJECTED' } });
        const reason = ui.getByLabelText(/یادداشت تصمیم/);
        expect(reason).toBeRequired();
        const notes = 'مدارک برای بررسی کافی نیست';
        fireEvent.change(reason, { target: { value: `  ${notes}  ` } });
        const data = new FormData(form);
        const result = {
          ...approved,
          status: 'REJECTED',
          decisionNotes: notes,
          approvedAmountMinor: null,
        };
        sent.mockResolvedValueOnce({ data: result, correlationId: 'rejected' });
        await expect(submitClaimReview(null, data)).rejects.toThrow('test redirect');
        expect(sent.mock.calls[1]?.[0]).toMatchObject({
          path: path + '/decision',
          method: 'POST',
          credential,
        });
        expect(sent.mock.calls[1]?.[0].body).toEqual({
          decision: 'REJECTED',
          notes,
          documentSetVersion,
        });
        const query = refresh();
        serve(result, evidence, dossier);
        await expect(submitClaimReview(null, data)).resolves.toMatchObject({ kind: 'REFUSED' });
        view.rerender(await records(query));
        expect(screen.queryByRole('form', { name: decide })).toBeNull();
        const correction = link('ثبت درخواست اصلاح‌شده');
        expect(correction.searchParams.get('claimCorrection')).toBe(focus);
        view.rerender(await records(Object.fromEntries(correction.searchParams)));
        const fresh = screen.getByRole<HTMLFormElement>('form', { name: title });
        expect(within(fresh).getByText(/پروندهٔ ردشده در سوابق می‌ماند/)).toBeVisible();
        const draft = new FormData(fresh);
        for (const field of ['description', 'claimNumber', 'claimedAmountMinor', 'claimDocument'])
          expect(draft.get(field)).toBe('');
        expect(sent).toHaveBeenCalledTimes(2);
      },
    );

    it('refuses invalid, stale or revoked rejections of a claim with removed evidence', async () => {
      serve(authorized, [removedReplay]);
      const view = render(await records(focused));
      const data = new FormData(reviewForm(decide));
      data.set('decision', 'REJECTED');
      for (const notes of ['   ', ' رد ']) {
        data.set('notes', notes);
        await expect(submitClaimReview(null, data)).resolves.toMatchObject({ kind: 'INVALID' });
      }
      data.set('notes', 'مدارک کافی نیست');
      data.set('approvedAmountMinor', '۱');
      await expect(submitClaimReview(null, data)).resolves.toMatchObject({ kind: 'INVALID' });
      data.set('approvedAmountMinor', '');
      serve({ ...authorized, documentSetVersion: 'e'.repeat(43) }, [removedReplay]);
      await expect(submitClaimReview(null, data)).resolves.toMatchObject({ kind: 'REFUSED' });
      serve(authorized, [removedReplay, sameTime], [photo]);
      await expect(submitClaimReview(null, data)).resolves.toMatchObject({ kind: 'REFUSED' });
      serve({ ...review, canDecide: false }, [removedReplay]);
      await expect(submitClaimReview(null, data)).resolves.toMatchObject({ kind: 'REFUSED' });
      view.rerender(await records(focused));
      expect(screen.queryByRole('form', { name: decide })).toBeNull();
      expect(sent).not.toHaveBeenCalled();
    });

    it('refuses stale review starts when the version or replacement changes after removal', async () => {
      serve(receipt, [removedReplay], []);
      render(await records(focused));
      const request = new FormData(reviewForm(start));
      serve({ ...receipt, documentSetVersion: 'e'.repeat(43) }, [removedReplay], []);
      await expect(submitClaimReview(null, request)).resolves.toMatchObject({ kind: 'REFUSED' });
      serve(receipt, [removedReplay, sameTime], [photo]);
      await expect(submitClaimReview(null, request)).resolves.toMatchObject({ kind: 'REFUSED' });
      expect(sent).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
    });

    it('requires start-review authority even after a removed document is replaced', async () => {
      serve(receipt, [removedReplay, sameTime], [photo]);
      const view = render(await records(focused));
      const request = new FormData(reviewForm(start));
      gateway.mockClear();
      jest.mocked(currentSession).mockResolvedValue(session);
      await expect(submitClaimReview(null, request)).resolves.toMatchObject({ kind: 'REFUSED' });
      expect(gateway).not.toHaveBeenCalled();
      view.rerender(
        await records({
          ctx: pageContext(session),
          claimFocus: claimHistoryAnchor(session, assetId, selected.id),
        }),
      );
      expect(screen.queryByRole('form', { name: start })).toBeNull();
      expect(screen.queryByRole('form', { name: decide })).toBeNull();
      expect(sent).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
    });

    it('uses the owner decision grant even for a role outside the fixed start-review roles', async () => {
      jest.mocked(currentSession).mockResolvedValue(session);
      const query = {
        ctx: pageContext(session),
        claimFocus: claimHistoryAnchor(session, assetId, selected.id),
      };
      serve(receipt);
      const view = render(await records(query));
      expect(screen.queryByRole('form', { name: start })).toBeNull();
      serve(review);
      view.rerender(await records(query));
      expect(screen.queryByRole('form', { name: decide })).toBeNull();
      expect(screen.queryByRole('list', { name: evidenceList })).toBeNull();
      expect(view.container.innerHTML).not.toContain(filingBody.description);
      serve(authorized);
      view.rerender(await records(query));
      expect(screen.getByRole('list', { name: evidenceList })).toHaveTextContent(doc.title);
      expect(within(reviewForm(decide)).getByText(filingBody.description)).toBeVisible();
      const form = approval();
      serve(review);
      await expect(submitClaimReview(null, form)).resolves.toMatchObject({ kind: 'REFUSED' });
      expect(sent).not.toHaveBeenCalled();
    });

    it('keeps the evidence read-only if the owner omitted or malformed the document version', async () => {
      serve({ ...receipt, documentSetVersion: undefined });
      const view = render(await records(focused));
      expect(screen.getByText(/پیوست‌های ثبت‌شده: ۱/)).toBeInTheDocument();
      expect(screen.queryByRole('form', { name: start })).toBeNull();
      serve({ ...authorized, documentSetVersion: 'invalid' });
      view.rerender(await records(focused));
      expect(screen.queryByRole('form', { name: decide })).toBeNull();
      expect(sent).not.toHaveBeenCalled();
    });

    it('requests a fresh read without retrying when the locked evidence changed after preflight', async () => {
      serve(authorized);
      render(await records(focused));
      sent.mockRejectedValueOnce(
        new GatewayRequestError(409, 'changed', {
          code: 'OPTIMISTIC_LOCK_FAILED',
          message: 'private value',
        }),
      );
      await expect(submitClaimReview(null, approval())).resolves.toEqual({
        kind: 'REFUSED',
        message: 'وضعیت پرونده، مدارک یا دسترسی شما قابل تأیید نیست. پرونده را دوباره بخوانید.',
      });
      expect(sent).toHaveBeenCalledTimes(1);
      expect(sent.mock.calls[0]?.[0].body).toMatchObject({ documentSetVersion: reviewedVersion });
      expect(redirect).not.toHaveBeenCalled();
    });

    it('rechecks scope, state and the actual evidence before submitting', async () => {
      serve(authorized);
      render(await records(focused));
      const form = approval();
      for (const change of [
        { organizationId: 'ORG_2' },
        { assetId: 'AST-OTHER' },
        { id: other.id },
        { policyId: 'INS-OTHER' },
        { canDecide: false },
        { status: 'REJECTED' },
        { documentSetVersion: filedVersion },
        { documentSetVersion: undefined },
        { updatedAt: approved.updatedAt },
        { claimedAmountMinor: '123' },
      ]) {
        serve({ ...authorized, ...change });
        await expect(submitClaimReview(null, form)).resolves.toMatchObject({ kind: 'REFUSED' });
      }
      for (const evidence of [
        [],
        [attachment, attachment],
        [{ ...attachment, id: ' ' + attachment.id }],
        [{ ...attachment, documentId: ' ' + attachment.documentId }],
        [{ ...attachment, documentId: 'DOC-TWO' }],
        [{ ...attachment, attachedAt: approved.updatedAt }],
        [{ ...attachment, organizationId: 'ORG_2' }],
        [{ ...attachment, state: 'DOCUMENT_REMOVED', documentRemovedAt: approved.updatedAt }],
      ]) {
        serve(authorized, evidence);
        await expect(submitClaimReview(null, form)).resolves.toMatchObject({ kind: 'REFUSED' });
      }
      answer(200, [review], [policy], 200, {
        ...files,
        assetStatus: 'DECOMMISSIONED',
        detail: authorized,
      });
      await expect(submitClaimReview(null, form)).resolves.toMatchObject({ kind: 'REFUSED' });
      expect(sent).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
    });

    it('blocks forged or cross-organization submissions and role loss before any reads', async () => {
      serve(receipt);
      render(await records(focused));
      gateway.mockClear();
      for (const field of ['csrf', 'submission', 'baseline']) {
        const form = new FormData(reviewForm(start));
        form.set(field, 'modified');
        await expect(submitClaimReview(null, form)).resolves.toMatchObject({ kind: 'REFUSED' });
      }
      const valid = new FormData(reviewForm(start));
      for (const next of [
        null,
        session,
        { ...manager, subject: 'USR_2' },
        {
          ...manager,
          organizationId: 'ORG_2',
          accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
        },
      ]) {
        jest.mocked(currentSession).mockResolvedValue(next);
        await expect(submitClaimReview(null, valid)).resolves.toMatchObject({ kind: 'REFUSED' });
      }
      expect(gateway).not.toHaveBeenCalled();
      expect(sent).not.toHaveBeenCalled();
    });

    it('refuses ambiguous commands, bidi text, non-rial amounts, and rejection without a reason or with money', async () => {
      serve(receipt);
      const view = render(await records(focused));
      const startForm = new FormData(reviewForm(start));
      startForm.set('decision', 'APPROVED');
      await expect(submitClaimReview(null, startForm)).resolves.toMatchObject({ kind: 'INVALID' });
      serve(authorized);
      view.rerender(await records(focused));
      for (const [field, value] of [
        ['claimId', 'CLM-ONE'],
        ['documentSetVersion', reviewedVersion],
        ['description', filingBody.description],
        ['decision', 'SETTLED'],
        ['notes', '\u202eمتن'],
        ['notes', 'ن'.repeat(1001)],
        ['approvedAmountMinor', '1.2'],
        ['approvedAmountMinor', '-1'],
        ['decision', 'REJECTED'],
      ] as const) {
        const form = approval();
        form.set(field, value);
        await expect(submitClaimReview(null, form)).resolves.toMatchObject({ kind: 'INVALID' });
      }
      const duplicated = approval();
      duplicated.append('approvedAmountMinor', '42');
      await expect(submitClaimReview(null, duplicated)).resolves.toMatchObject({ kind: 'INVALID' });
      const rejection = new FormData(reviewForm(decide));
      rejection.set('decision', 'REJECTED');
      await expect(submitClaimReview(null, rejection)).resolves.toMatchObject({ kind: 'INVALID' });
      expect(sent).not.toHaveBeenCalled();
    });

    it('shows a ceiling denial without disclosing the limit or losing the input', async () => {
      serve(authorized);
      const view = render(await records(focused));
      const form = reviewForm(decide);
      fireEvent.change(within(form).getByRole('combobox'), { target: { value: 'APPROVED' } });
      const input = within(form).getByLabelText(/مبلغ تأییدشده/);
      fireEvent.change(input, { target: { value: '۵۰۱' } });
      sent.mockRejectedValueOnce(
        new GatewayRequestError(422, 'denied', {
          code: 'BUSINESS_RULE_VIOLATION',
          message:
            'The approved amount is above the ceiling configured for the deciding roles; no higher approval authority is configured for this claim',
        }),
      );
      await act(async () => {
        fireEvent.click(within(form).getByRole('button'));
      });
      view.rerender(await records(focused));
      expect(screen.getByText(/از سقف مجاز نقش شما بیشتر است/)).toBeInTheDocument();
      expect(input).toHaveValue('۵۰۱');
      expect(input).toBeInTheDocument();
      serve(authorized, []);
      view.rerender(await records(focused));
      expect(within(reviewForm(decide)).getByLabelText(/مبلغ تأییدشده/)).toHaveValue('');
      expect(sent).toHaveBeenCalledTimes(1);
      expect(redirect).not.toHaveBeenCalled();
    });

    const decided = { ...approved, documentSetVersion: 'c'.repeat(43) };
    const started = {
      status: review.status,
      actor: manager.subject,
      notes: 'بررسی اولیه',
      occurredAt: approved.updatedAt,
    };

    function loseReview(readback: () => void, correlationId = 'lost'): void {
      sent.mockImplementationOnce(async () => {
        readback();
        throw new GatewayOutcomeUnknownError(503, correlationId, 'TRANSPORT');
      });
    }

    it.each(['APPROVED', 'REJECTED'])(
      'recovers a lost %s from the same authorized dossier after one POST',
      async (decision) => {
        serve(authorized);
        const view = render(await records(focused));
        const form = approval();
        const isApproval = decision === 'APPROVED';
        const notes = isApproval ? approved.decisionNotes : 'مدارک کافی نیست';
        form.set('decision', decision);
        form.set('notes', notes);
        if (!isApproval) form.set('approvedAmountMinor', '');
        const row = {
          ...approved,
          status: decision,
          decisionNotes: notes,
          approvedAmountMinor: isApproval ? approved.approvedAmountMinor : null,
        };
        const detail = { ...row, documentSetVersion: decided.documentSetVersion };
        loseReview(() => {
          if (!isApproval) return serve(detail);
          answer(200, [other, row], [policy], 200, {
            dossier: files.dossier,
            evidence: [attachment],
            detail: {
              ...detail,
              history: [started, { ...started, status: decision, notes }],
            },
          });
        });
        await expect(submitClaimReview(null, form)).rejects.toThrow('test redirect');
        expect(sent).toHaveBeenCalledTimes(1);
        expect(sent.mock.calls[0]?.[0]).toMatchObject({
          path: path + '/decision',
          credential,
          method: 'POST',
          body: {
            decision,
            notes,
            documentSetVersion: reviewedVersion,
            ...(isApproval ? { approvedAmountMinor: row.approvedAmountMinor } : {}),
          },
        });
        expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
          `/v1/assets/${assetId}/dossier`,
          `/v1/assets/${assetId}/insurance-policies`,
          claimsPath,
          path,
        ]);
        for (const [request] of gateway.mock.calls) expect(request.credential).toEqual(credential);
        view.rerender(await records(refresh()));
        expect(
          screen.getByText(isApproval ? /خسارت ۲ · تأیید ثبت شده/ : /خسارت ۲ · رد ثبت شده/),
        ).toBeVisible();
        expect(screen.queryByRole('form', { name: decide })).toBeNull();
        expect(view.container.innerHTML).not.toMatch(
          /9007199254740993|مستندات بررسی شد|مدارک کافی نیست/,
        );
        expect(sent).toHaveBeenCalledTimes(1);
      },
    );

    it('needs the matching history actor and notes to recover a lost review start', async () => {
      serve(receipt);
      const view = render(await records(focused));
      const form = new FormData(reviewForm(start));
      form.set('notes', started.notes);
      const next = { ...authorized, updatedAt: approved.updatedAt };
      for (const history of [
        undefined,
        [],
        [{ ...started, actor: 'USR_2' }],
        [{ ...started, notes: null }],
        [started, started],
      ]) {
        serve(receipt);
        loseReview(() => serve({ ...next, history }));
        await expect(submitClaimReview(null, form)).resolves.toEqual({
          kind: 'UNCONFIRMED',
          correlationId: 'lost',
        });
      }
      expect(redirect).not.toHaveBeenCalled();
      sent.mockClear();
      serve(receipt);
      loseReview(() => serve({ ...next, history: [started] }));
      form.append('$ACTION_KEY', 'rendered');
      await expect(submitClaimReview(null, form)).rejects.toThrow('test redirect');
      view.rerender(await records(refresh()));
      expect(screen.getByText(/خسارت ۲ · در حال بررسی/)).toBeVisible();
      expect(screen.queryByRole('form', { name: start })).toBeNull();
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it('keeps conflicting or unavailable readbacks unconfirmed without a second POST', async () => {
      serve(authorized);
      render(await records(focused));
      const form = approval();
      const changes = [
        { organizationId: 'ORG_2' },
        { assetId: 'AST_OTHER' },
        { id: other.id },
        { status: 'REJECTED' },
        { decidedBy: 'USR_2' },
        { decisionNotes: null },
        { approvedAmountMinor: '9007199254740992' },
        { claimedAmountMinor: null },
        { documentSetVersion: reviewedVersion },
        { documentSetVersion: 'invalid' },
        { updatedAt: review.updatedAt },
        { decidedAt: null },
        { decidedAt: '2026-06-03T00:00:00.000Z' },
        { coveragePeriod: { ...coveragePeriod, validFrom: selected.incidentAt } },
        { settledAt: approved.updatedAt },
        {
          history: [
            { ...started, status: 'APPROVED', actor: 'USR_2', notes: approved.decisionNotes },
          ],
        },
      ];
      const readbacks = [
        ...changes.map((change) => () => serve({ ...decided, ...change })),
        ...[
          { decidedBy: 'USR_2' },
          { approvedAmountMinor: '9007199254740992' },
          { updatedAt: '2026-06-03T00:00:00.000Z' },
          { decidedAt: review.updatedAt },
        ].map((change) => () => {
          const listed = { ...approved, ...change };
          answer(200, [listed], [policy], 200, {
            ...files,
            evidence: [attachment],
            detail: decided,
          });
        }),
        () => serve(decided, [removedReplay]),
        () => serve(decided, [{ ...attachment, id: 'CLD-OTHER' }]),
        () => serve(decided, [{ ...attachment, attachedBy: 'USR_2' }]),
        () => serve(decided, [attachment], [{ ...doc, id: 'ADR-OTHER' }]),
        () => serve(decided, [attachment], []),
        () => answer(200, [selected], [policy], 403),
        () => answer(503, [selected], [policy], 200, files),
      ];
      for (const readback of readbacks) {
        serve(authorized);
        loseReview(readback, 'private notes\n9007199254740993');
        const result = await submitClaimReview(null, form);
        expect(result).toEqual({ kind: 'UNCONFIRMED', correlationId: '-' });
        await expect(submitClaimReview(result, form)).resolves.toEqual(result);
      }
      expect(sent).toHaveBeenCalledTimes(readbacks.length);
      expect(redirect).not.toHaveBeenCalled();
    });

    it('never replaces a contradictory POST receipt with a later matching decision', async () => {
      serve(authorized);
      render(await records(focused));
      sent.mockImplementationOnce(async () => {
        serve(decided);
        return { data: { ...approved, decidedBy: 'USR_2' }, correlationId: 'mismatch' };
      });
      await expect(submitClaimReview(null, approval())).resolves.toEqual({
        kind: 'UNCONFIRMED',
        correlationId: 'mismatch',
      });
      expect(sent).toHaveBeenCalledTimes(1);
      expect(gateway).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
    });

    it.each([
      ['lost response', new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT')],
      [
        'stale transition',
        new GatewayRequestError(409, 'changed', {
          code: 'INVALID_STATE_TRANSITION',
          message: 'private value',
        }),
      ],
      [
        'permission denied',
        new GatewayRequestError(403, 'denied', {
          code: 'INSUFFICIENT_ROLE',
          message: 'private value',
        }),
      ],
    ] as const)('offers a fresh read and no replay after %s', async (_, error) => {
      serve(receipt);
      render(await records(focused));
      sent.mockRejectedValueOnce(error);
      await act(async () => {
        fireEvent.click(within(reviewForm(start)).getByRole('button'));
      });
      expect(screen.queryByRole('form', { name: start })).toBeNull();
      expect(link(readAgain).searchParams.get('claimFocus')).toBe(focus);
      expect(screen.queryByText(/private value/)).toBeNull();
      if (error instanceof GatewayOutcomeUnknownError)
        expect(screen.getByText(/lost/)).toBeInTheDocument();
      expect(sent).toHaveBeenCalledTimes(1);
      expect(redirect).not.toHaveBeenCalled();
    });

    it('does not confirm a contradictory decision receipt or replay a write', async () => {
      serve(authorized);
      render(await records(focused));
      const changes = [
        { organizationId: 'ORG_2' },
        { id: other.id },
        { status: 'REJECTED' },
        { approvedAmountMinor: '9007199254740992' },
        { decidedBy: 'USR_2' },
        { decisionNotes: null },
        { settledAt: approved.updatedAt },
      ];
      for (const change of changes) {
        sent.mockResolvedValueOnce({ data: { ...approved, ...change }, correlationId: 'mismatch' });
        await expect(submitClaimReview(null, approval())).resolves.toEqual({
          kind: 'UNCONFIRMED',
          correlationId: 'mismatch',
        });
      }
      expect(sent).toHaveBeenCalledTimes(changes.length);
      expect(redirect).not.toHaveBeenCalled();
    });
  });

  describe('filing from policy history', () => {
    const ctx = pageContext(manager);
    const otherTenant = {
      ...manager,
      organizationId: 'ORG_2',
      accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
    };
    const firstChoice = policyHistoryAnchor(manager, assetId, policy.id);
    const secondChoice = policyHistoryAnchor(manager, assetId, secondPolicy.id);
    const form = (): HTMLFormElement => screen.getByRole<HTMLFormElement>('form', { name: title });
    const submit = async (): Promise<void> => {
      await act(async () => {
        fireEvent.click(within(form()).getByRole('button', { name: title }));
      });
    };
    const expectLockedRetry = async (): Promise<void> => {
      const before = new FormData(form());
      const corrected = recordClaimFormValues(before);
      const duringSubmit = jest.fn();
      sent.mockImplementationOnce(async () => {
        duringSubmit(
          recordClaimFormValues(new FormData(form())),
          within(form())
            .getByLabelText(/مبلغ درخواستی/)
            .getAttribute('aria-invalid'),
        );
        throw new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT');
      });
      await submit();
      expect(duringSubmit).toHaveBeenCalledWith(corrected, null);
      expect(sent).toHaveBeenCalledTimes(1);
      const retry = new FormData(form());
      expect(retry.get('claimIntent')).toBe('retry');
      expect(retry.get('submission')).toBe(before.get('submission'));
      expect(recordClaimFormValues(retry)).toEqual(corrected);
    };

    const correctionLabel = 'ثبت درخواست اصلاح‌شده';
    const rejected = { ...other, status: 'REJECTED' };
    const rejectedAnchor = claimHistoryAnchor(manager, assetId, rejected.id);
    const correction = { ctx, claimCorrection: rejectedAnchor };

    describe('explicit evidence reuse from a rejection', () => {
      const photo = { ...doc, id: 'ADR-TWO', documentId: 'DOC-TWO', title: 'تصویر صحنه' };
      const removed = { ...doc, id: 'ADR-OLD', documentId: 'DOC-OLD', title: 'مدرک حذف‌شده' };
      const extra = { ...doc, id: 'ADR-NEW', documentId: 'DOC-NEW', title: 'گزارش تکمیلی' };
      const evidence = { ...attachment, claimId: rejected.id, organizationId, assetId };
      const original = {
        description: 'شرح خصوصی پروندهٔ قدیمی',
        decisionNotes: 'یادداشت خصوصی ارزیاب',
        documents: [
          evidence,
          { ...evidence, id: 'CLD-TWO', documentId: photo.documentId },
          { ...removedReplay, id: 'CLD-OLD', documentId: removed.documentId },
        ],
      };
      const prior = {
        ...files,
        dossier: [doc, photo, removed, extra],
        detail: receipt,
        rejectedDetail: original,
      };
      const reuse = (label: string): string => `استفادهٔ دوباره از «${label}»`;
      function chooseEvidence(): FormData {
        const ui = within(form());
        const option = ui.getByRole<HTMLOptionElement>('option', { name: reuse(doc.title) });
        expect(option.value).toMatch(/^[\w-]{43}$/);
        fireEvent.change(ui.getByRole('listbox'), { target: { value: option.value } });
        return filing(form());
      }

      it('files separately, attaches only the chosen live reference and reconciles a lost reply', async () => {
        const before = JSON.stringify({ rejected, original });
        answer(200, [rejected], [policy], 200, prior);
        const view = render(await records(correction));
        expect(claimReads()).toEqual([claimsPath, claimsPath + '/' + rejected.id]);
        const ui = within(form());
        expect(new FormData(form()).get('claimDocument')).toBe('');
        expect(ui.getByRole('option', { name: reuse(photo.title) })).toBeVisible();
        expect(
          ui.getByRole('option', { name: `از پروندهٔ دارایی «${extra.title}»` }),
        ).toBeVisible();
        expect(ui.queryByRole('option', { name: doc.title })).toBeNull();
        expect(ui.queryByText(new RegExp(removed.title))).toBeNull();
        expect(ui.getByRole('button', { name: title })).toBeDisabled();
        for (const secret of [
          original.description,
          original.decisionNotes,
          evidence.id,
          rejected.id,
        ])
          expect(view.container.innerHTML).not.toContain(secret);
        const data = chooseEvidence();
        expect(sent).not.toHaveBeenCalled();
        answer(200, [selected, rejected], [policy], 200, prior);
        sent
          .mockResolvedValueOnce({ data: receipt, correlationId: 'filed' })
          .mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT'));
        const pending = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, data);
        expect(pending.kind).toBe('ATTACHMENT_PENDING');
        if (pending.kind !== 'ATTACHMENT_PENDING') throw new Error('Missing receipt');
        expect(JSON.stringify(pending)).not.toMatch(
          /خصوصی|محرمانه|CLD-ONE|DOC-ONE|CLM-ONE|CLM-TWO/,
        );
        expect(redirect).not.toHaveBeenCalled();
        expect(sent.mock.calls.map(([request]) => request.path)).toEqual([
          claimsPath,
          claimsPath + '/' + selected.id + '/documents',
        ]);
        expect(sent.mock.calls[0]?.[0]).toMatchObject({
          method: 'POST',
          idempotencyKey: data.get('submission'),
        });
        expect(sent.mock.calls[0]?.[0].body).toEqual(filingBody);
        expect(sent.mock.calls[1]?.[0].body).toEqual({ documentId: doc.documentId });
        answer(200, [selected, rejected], [policy], 200, {
          ...prior,
          evidence: [{ ...attachment, id: 'CLD-NEW', claimId: selected.id }],
        });
        const retry = attachmentRetry(data, pending.receipt);
        await expect(submitClaimRecord(assetId, null, pending, retry)).rejects.toThrow(
          'test redirect',
        );
        expect(refresh().claimCorrection).toBeUndefined();
        expect(sent).toHaveBeenCalledTimes(2);
        expect(JSON.stringify({ rejected, original })).toBe(before);
      });

      it('distinguishes a lookalike title and rejects the original attachment row on write and replay', async () => {
        const lookalike = { ...extra, title: reuse(doc.title) };
        answer(200, [rejected], [policy], 200, { ...prior, dossier: [doc, lookalike] });
        render(await records(correction));
        const data = chooseEvidence();
        expect(
          within(form()).getByRole('checkbox', { name: `از پروندهٔ دارایی «${lookalike.title}»` }),
        ).not.toBeChecked();
        answer(200, [selected, rejected], [policy], 200, prior);
        sent
          .mockResolvedValueOnce({ data: receipt, correlationId: 'filed' })
          .mockResolvedValueOnce({ data: attachment, correlationId: 'stale' });
        const pending = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, data);
        if (pending.kind !== 'ATTACHMENT_PENDING') throw new Error('Missing receipt');
        const retry = attachmentRetry(data, pending.receipt);
        answer(200, [selected, rejected], [policy], 200, { ...prior, evidence: [attachment] });
        await expect(submitClaimRecord(assetId, null, pending, retry)).resolves.toMatchObject({
          kind: 'ATTACHMENT_PENDING',
        });
        expect(sent).toHaveBeenCalledTimes(2);
        expect(redirect).not.toHaveBeenCalled();
        answer(200, [selected, rejected], [policy], 200, prior);
        sent.mockResolvedValueOnce({
          data: { ...attachment, id: 'CLD-FRESH' },
          correlationId: 'attached',
        });
        await expect(submitClaimRecord(assetId, null, pending, retry)).rejects.toThrow(
          'test redirect',
        );
        expect(sent).toHaveBeenCalledTimes(3);
        expect(sent.mock.calls[2]?.[0]).toMatchObject({
          path: claimsPath + '/' + selected.id + '/documents',
          idempotencyKey: sent.mock.calls[1]?.[0].idempotencyKey,
          body: { documentId: doc.documentId },
        });
      });

      it('rechecks the original reference and filer permission after the new filing', async () => {
        answer(200, [rejected], [policy], 200, prior);
        render(await records(correction));
        const data = chooseEvidence();
        sent.mockImplementationOnce(async () => {
          answer(200, [selected, rejected], [policy], 200, {
            ...prior,
            rejectedDetail: { ...original, documents: [removedReplay] },
          });
          return { data: receipt, correlationId: 'filed' };
        });
        const pending = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, data);
        if (pending.kind !== 'ATTACHMENT_PENDING') throw new Error('Missing receipt');
        const retry = attachmentRetry(data, pending.receipt);
        await expect(submitClaimRecord(assetId, null, pending, retry)).resolves.toMatchObject({
          kind: 'ATTACHMENT_PENDING',
        });
        jest.mocked(currentSession).mockResolvedValue(session);
        await expect(submitClaimRecord(assetId, null, pending, retry)).resolves.toEqual({
          kind: 'ATTACHMENT_BLOCKED',
        });
        expect(sent).toHaveBeenCalledTimes(1);
        expect(redirect).not.toHaveBeenCalled();
      });

      it('rejects a filing acknowledgement that points back to the original claim', async () => {
        answer(200, [rejected], [policy], 200, prior);
        render(await records(correction));
        sent.mockResolvedValueOnce({
          data: { ...receipt, id: rejected.id },
          correlationId: 'mismatch',
        });
        await expect(
          submitClaimRecord(assetId, null, IDLE_RECORD_FORM, chooseEvidence()),
        ).resolves.toMatchObject({ kind: 'UNCONFIRMED' });
        expect(sent).toHaveBeenCalledTimes(1);
        expect(redirect).not.toHaveBeenCalled();
      });

      it('does not accept an evidence choice from another rejection of the same policy', async () => {
        const another = { ...rejected, id: 'CLM-THREE' };
        answer(200, [rejected, another], [policy], 200, {
          ...prior,
          rejectedDetail: { documents: [attachment] },
        });
        const view = render(await records(correction));
        const first = chooseEvidence();
        view.rerender(
          await records({
            ctx,
            claimCorrection: claimHistoryAnchor(manager, assetId, another.id),
          }),
        );
        const second = chooseEvidence();
        expect(second.get('claimDocument')).not.toBe(first.get('claimDocument'));
        second.set('claimDocument', String(first.get('claimDocument')));
        await expect(
          submitClaimRecord(assetId, null, IDLE_RECORD_FORM, second),
        ).resolves.toMatchObject({ kind: 'NOT_FOUND' });
        expect(sent).not.toHaveBeenCalled();
      });

      it('rechecks source, attachment identity and organization before any write', async () => {
        answer(200, [rejected], [policy], 200, prior);
        const view = render(await records(correction));
        const data = chooseEvidence();
        for (const [change, expected] of [
          [{ status: 'APPROVED' }, 'INVALID'],
          [{ id: selected.id }, 'INVALID'],
          [{ assetId: 'AST-OTHER' }, 'INVALID'],
          [{ organizationId: 'ORG_2' }, 'INVALID'],
          [{ documents: [] }, 'NOT_FOUND'],
          [{ documents: [removedReplay] }, 'NOT_FOUND'],
          [{ documents: [{ ...evidence, id: 'CLD-REPLACED' }] }, 'NOT_FOUND'],
          [{ documents: [{ ...evidence, claimId: selected.id }] }, 'INVALID'],
          [{ documents: [{ ...evidence, organizationId: 'ORG_2' }] }, 'INVALID'],
          [{ documents: [{ ...evidence, assetId: 'AST-OTHER' }] }, 'INVALID'],
          [{ documents: [evidence, evidence] }, 'INVALID'],
        ] as const) {
          answer(200, [rejected], [policy], 200, {
            ...prior,
            rejectedDetail: { ...original, ...change },
          });
          const result = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, data);
          expect(result.kind).toBe(expected);
          expect(JSON.stringify(result)).not.toMatch(/خصوصی|CLD-ONE|DOC-ONE|CLM-ONE/);
          expect(sent).not.toHaveBeenCalled();
        }
        view.rerender(await records(correction));
        expect(within(form()).getByText(/بررسی مدارک پروندهٔ ردشده ممکن نشد/)).toBeVisible();
        expect(within(form()).queryByRole('option', { name: reuse(doc.title) })).toBeNull();
        expect(within(form()).getByRole('button', { name: title })).toBeDisabled();
        expect(redirect).not.toHaveBeenCalled();
      });

      it('rejects ordinary dossier tokens for prior, removed, expired and future evidence', async () => {
        answer(200, [rejected], [policy], 200, {
          ...prior,
          dossier: [
            doc,
            removed,
            { ...photo, expiresAt: '2020-01-01T00:00:00.000Z' },
            { ...extra, issuedAt: '2099-01-01T00:00:00.000Z' },
          ],
          rejectedDetail: {
            ...original,
            documents: [
              ...original.documents,
              { ...evidence, id: 'CLD-NEW', documentId: extra.documentId },
            ],
          },
        });
        const view = render(await records({ ctx, claimPolicy: firstChoice }));
        const tokens = [doc, removed, photo, extra].map(
          (file) =>
            within(form()).getByRole<HTMLOptionElement>('option', { name: file.title }).value,
        );
        expect(claimReads()).toEqual([claimsPath]);
        view.rerender(await records(correction));
        for (const file of [removed, photo, extra])
          expect(within(form()).queryByText(new RegExp(file.title))).toBeNull();
        const data = chooseEvidence();
        for (const token of tokens) {
          data.set('claimDocument', token);
          await expect(
            submitClaimRecord(assetId, null, IDLE_RECORD_FORM, data),
          ).resolves.toMatchObject({
            kind: 'NOT_FOUND',
          });
        }
        expect(sent).not.toHaveBeenCalled();
      });
    });

    it('files a fresh correction with the verified policy and Tehran incident, retaining the terminal rejection', async () => {
      // Repeated numbers are not identities. The covered policy is the second row.
      const policies = [{ ...secondPolicy, policyNumber: policy.policyNumber }, policy];
      answer(200, [rejected], policies, 200, files);
      const view = render(await records({ ctx, claimPolicy: firstChoice }));
      fillIncident(form());
      const previousDocument = within(form()).getByRole<HTMLOptionElement>('option', {
        name: doc.title,
      });
      fireEvent.change(within(form()).getByRole('listbox'), {
        target: { value: previousDocument.value },
      });
      const original = new FormData(form());
      expect(original.get('claimDocument')).toBeTruthy();

      const target = link(correctionLabel);
      expect(target.pathname).toBe('/assets/' + assetId);
      const query = Object.fromEntries(target.searchParams);
      expect(query).toEqual(correction);
      view.rerender(await records(query));
      expect(document.getElementById(target.hash.slice(1))).toContainElement(form());
      expect(form()).toBeVisible();
      expect(form()).toHaveAttribute('dir', 'rtl');
      expect(within(form()).getByText(/پروندهٔ ردشده در سوابق می‌ماند/)).toBeVisible();
      const fresh = new FormData(form());
      expect(fresh.get('submission')).not.toBe(original.get('submission'));
      expect(fresh.get('baseline')).not.toBe(original.get('baseline'));
      expect(fresh.get('selection')).toBe(firstChoice);
      expect(fresh.get('incidentAt')).toMatch(/^2026-06-01T03:30(:00)?$/);
      for (const field of ['description', 'claimNumber', 'claimedAmountMinor', 'claimDocument'])
        expect(fresh.get(field)).toBe('');
      const ui = within(form());
      expect(ui.getByRole('listbox')).toBeRequired();
      expect(ui.getByRole('button', { name: title })).toBeDisabled();
      expect(sent).not.toHaveBeenCalled();

      fireEvent.change(ui.getByLabelText(/شرح حادثه/), {
        target: { value: filingBody.description },
      });
      fireEvent.change(ui.getByLabelText(/شمارهٔ پرونده/), {
        target: { value: filingBody.claimNumber },
      });
      fireEvent.change(ui.getByLabelText(/مبلغ درخواستی/), {
        target: { value: filingBody.claimedAmountMinor },
      });
      const omitted = new FormData(form());
      await expect(submitClaimRecord(assetId, null, IDLE_RECORD_FORM, omitted)).resolves.toEqual({
        kind: 'REFUSED',
        reason: 'SUBMISSION',
      });
      omitted.delete('claimDocument');
      await expect(submitClaimRecord(assetId, null, IDLE_RECORD_FORM, omitted)).resolves.toEqual({
        kind: 'REFUSED',
        reason: 'SUBMISSION',
      });
      expect(sent).not.toHaveBeenCalled();
      const option = ui.getByRole<HTMLOptionElement>('option', { name: doc.title });
      fireEvent.change(ui.getByRole('listbox'), { target: { value: option.value } });
      expect(ui.getByRole('button', { name: title })).toBeEnabled();
      view.rerender(await records(query));
      const data = new FormData(form());
      expect(data.get('submission')).toBe(fresh.get('submission'));
      expect(data.get('claimDocument')).toBe(option.value);
      answer(200, [selected, rejected], policies, 200, { ...files, detail: receipt });
      sent
        .mockResolvedValueOnce({ data: receipt, correlationId: 'filed' })
        .mockResolvedValueOnce({ data: attachment, correlationId: 'attached' });
      await expect(submitClaimRecord(assetId, null, IDLE_RECORD_FORM, data)).rejects.toThrow(
        'test redirect',
      );
      expect(sent).toHaveBeenCalledTimes(2);
      expect(sent.mock.calls[0]?.[0]).toMatchObject({
        method: 'POST',
        path: claimsPath,
        idempotencyKey: fresh.get('submission'),
        credential: { accessToken: manager.accessToken, organizationId },
      });
      expect(sent.mock.calls[0]?.[0].body).toEqual(filingBody);
      expect(sent.mock.calls[1]?.[0]).toMatchObject({
        method: 'POST',
        path: claimsPath + '/' + selected.id + '/documents',
        body: { documentId: doc.documentId },
      });
      const refreshed = refresh();
      expect(refreshed.claimCorrection).toBeUndefined();
      answer(200, [selected, rejected], policies, 200, {
        ...files,
        detail: receipt,
        evidence: [attachment],
      });
      view.rerender(await records(refreshed));
      expect(screen.getAllByRole('listitem', { name: /خسارت [۰-۹]/ })).toHaveLength(2);
      expect(screen.getByRole('listitem', { name: /خسارت ۱ · ثبت شده/ })).toHaveAttribute(
        'id',
        focus,
      );
      const closed = screen.getByRole('listitem', { name: /خسارت ۲ · رد ثبت شده/ });
      expect(closed).toHaveAttribute('id', rejectedAnchor);
      expect(closed).toContainElement(screen.getByRole('link', { name: correctionLabel }));
      expect(within(closed).queryByRole('form')).toBeNull();
      expect(claimReads()).toEqual([claimsPath, claimsPath + '/' + selected.id]);
      expect(sent).toHaveBeenCalledTimes(2);
    });

    it('clears private edits and rotates the key between rejections on one policy and a regular filing', async () => {
      const another = { ...selected, status: 'REJECTED', incidentAt: '2026-06-02T00:00:17.000Z' };
      answer(200, [rejected, another], [policy], 200, files);
      const view = render(await records(correction));
      fillIncident(form());
      const document = within(form()).getByRole<HTMLOptionElement>('option', { name: doc.title });
      fireEvent.change(within(form()).getByRole('listbox'), { target: { value: document.value } });
      const first = new FormData(form());
      view.rerender(await records({ ctx, claimCorrection: focus }));
      const second = new FormData(form());
      expect(second.get('submission')).not.toBe(first.get('submission'));
      expect(second.get('selection')).toBe(firstChoice);
      expect(second.get('incidentAt')).toBe('2026-06-02T03:30:17');
      expect(second.get('description')).toBe('');
      expect(second.get('claimDocument')).toBe('');
      expect(within(form()).getByRole('listbox')).toBeRequired();
      view.rerender(await records({ ctx, claimPolicy: firstChoice }));
      expect(new FormData(form()).get('submission')).not.toBe(second.get('submission'));
      expect(form()).toHaveFormValues({
        selection: firstChoice,
        incidentAt: '',
        claimDocument: '',
      });
      expect(within(form()).getByRole('listbox')).not.toBeRequired();
      view.rerender(await records(correction));
      fillIncident(form());
      const current = new FormData(form()).get('submission');
      view.rerender(await records({ ctx }));
      const ordinary = screen.getByRole<HTMLFormElement>('form', { name: title, hidden: true });
      expect(new FormData(ordinary).get('submission')).not.toBe(current);
      expect(ordinary).toHaveFormValues({
        selection: '',
        incidentAt: '',
        description: '',
        claimDocument: '',
      });
      expect(sent).not.toHaveBeenCalled();
    });

    it('refuses stale, mixed, duplicate and foreign correction selectors without copying the draft', async () => {
      const timed = { ...rejected, incidentAt: '2026-05-31T20:30:17.000Z' };
      answer(200, [timed, selected], [policy], 200, files);
      const view = render(await records(correction));
      expect(new FormData(form()).get('incidentAt')).toBe('2026-06-01T00:00:17');
      fillIncident(form());
      for (const query of [
        { ...correction, claimPolicy: firstChoice },
        { ...correction, claimDocument: doc.documentId },
        { ctx, claimCorrection: [rejectedAnchor, rejectedAnchor] },
        { ctx, claimCorrection: rejected.id },
        { ctx, claimCorrection: focus },
        { ctx, claimCorrection: claimHistoryAnchor(manager, 'AST-OTHER', rejected.id) },
        { ctx, claimCorrection: claimHistoryAnchor(otherTenant, assetId, rejected.id) },
        {
          ctx,
          claimCorrection: claimHistoryAnchor(
            { ...manager, csrfToken: 'other-login' },
            assetId,
            rejected.id,
          ),
        },
      ]) {
        view.rerender(await records(query));
        expect(form()).toHaveFormValues({
          selection: '',
          incidentAt: '',
          description: '',
          claimDocument: '',
        });
      }
      for (const row of [
        { ...rejected, status: 'SETTLED' },
        { ...rejected, policyId: secondPolicy.id },
        { ...rejected, incidentAt: '2025-12-31T23:59:59.000Z' },
      ]) {
        answer(200, [row], [policy], 200, files);
        view.rerender(await records(correction));
        expect(screen.queryByRole('link', { name: correctionLabel })).toBeNull();
        expect(form()).toHaveFormValues({ selection: '', incidentAt: '' });
      }
      expect(sent).not.toHaveBeenCalled();
    });

    it('keeps the original retry locked when a correction is requested during an uncertain write', async () => {
      answer(200, [rejected], [policy, secondPolicy], 200, files);
      const view = render(await records({ ctx, claimPolicy: secondChoice }));
      fillIncident(form());
      await expectLockedRetry();
      const held = new FormData(form());
      view.rerender(await records(correction));
      expect(new FormData(form()).get('submission')).toBe(held.get('submission'));
      expect(recordClaimFormValues(new FormData(form()))).toEqual(recordClaimFormValues(held));
      expect(within(form()).getByText(/نتیجهٔ درخواست قبلی را پیگیری کنید/)).toBeVisible();
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it('does not offer corrections to readers or on a retired asset', async () => {
      answer(200, [rejected], [policy], 200, { ...files, assetStatus: 'DECOMMISSIONED' });
      const view = render(await records(correction));
      expect(claimReads()).toEqual([claimsPath]);
      expect(screen.queryByRole('link', { name: correctionLabel })).toBeNull();
      expect(screen.queryByText(title + '…')).toBeNull();
      jest.mocked(currentSession).mockResolvedValue(session);
      answer(200, [rejected], [policy], 200, files);
      view.rerender(
        await records({
          ctx: pageContext(session),
          claimCorrection: claimHistoryAnchor(session, assetId, rejected.id),
        }),
      );
      expect(screen.getByRole('listitem', { name: /رد ثبت شده/ })).toBeVisible();
      expect(claimReads()).toEqual([claimsPath]);
      expect(screen.queryByRole('link', { name: correctionLabel })).toBeNull();
      expect(screen.queryByText(title + '…')).toBeNull();
      expect(sent).not.toHaveBeenCalled();
    });

    it.each(['history', 'dropdown'])(
      'keeps the unsent incident and files once after correcting the policy via %s',
      async (via) => {
        answer(200, [], [policy, secondPolicy], 200, files);
        const view = render(await records({ ctx, claimPolicy: firstChoice }));
        fillIncident(form());
        const original = new FormData(form());
        expect(original.get('claimNumber')).toBe(filingBody.claimNumber);

        if (via === 'history') {
          fireEvent.click(screen.getByText(title + '…'));
          const target = link('ثبت خسارت برای بیمه‌نامهٔ POL-2');
          view.rerender(await records(Object.fromEntries(target.searchParams)));
        } else {
          fireEvent.change(within(form()).getByRole('combobox'), {
            target: { value: secondChoice },
          });
        }

        expect(form()).toBeVisible();
        const corrected = new FormData(form());
        expect(recordClaimFormValues(corrected)).toEqual({
          baseline: original.get('baseline'),
          selection: secondChoice,
          incidentAt: '2026-06-01T03:30',
          description: filingBody.description,
          claimedAmountMinor: '۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳',
          claimNumber: '',
        });
        expect(corrected.get('submission')).toBe(original.get('submission'));
        expect(sent).not.toHaveBeenCalled();
        sent.mockResolvedValueOnce({
          data: { ...receipt, policyId: secondPolicy.id, claimNumber: null },
          correlationId: 'filed',
        });
        await expect(submit()).rejects.toThrow('test redirect');
        expect(sent).toHaveBeenCalledTimes(1);
        expect(sent.mock.calls[0]?.[0]).toMatchObject({
          method: 'POST',
          path: claimsPath,
          idempotencyKey: original.get('submission'),
          credential: { accessToken: manager.accessToken, organizationId },
        });
        expect(sent.mock.calls[0]?.[0].body).toEqual({
          policyId: secondPolicy.id,
          incidentAt: filingBody.incidentAt,
          description: filingBody.description,
          claimedAmountMinor: filingBody.claimedAmountMinor,
        });
      },
    );

    it('keeps edits after validation without restoring a previous policy reference', async () => {
      answer(200, [], [policy, secondPolicy], 200, files);
      const view = render(await records());
      fillIncident(selectFirstOption(title));
      const amount = (): HTMLElement => within(form()).getByLabelText(/مبلغ درخواستی/);
      fireEvent.change(amount(), { target: { value: '12.3' } });
      await submit();
      expect(amount()).toHaveAttribute('aria-invalid', 'true');
      fireEvent.change(amount(), { target: { value: '۱۲۳' } });
      const edited = recordClaimFormValues(new FormData(form()));
      expect(edited.selection).toBe(firstChoice);
      expect(edited.claimNumber).toBe(filingBody.claimNumber);
      expect(edited.claimedAmountMinor).toBe('۱۲۳');

      for (const claimPolicy of [secondChoice, firstChoice]) {
        if (claimPolicy === secondChoice) {
          fireEvent.change(within(form()).getByRole('combobox'), {
            target: { value: claimPolicy },
          });
        } else {
          view.rerender(await records({ ctx, claimPolicy }));
        }
        expect(form()).toBeVisible();
        expect(amount()).not.toHaveAttribute('aria-invalid');
        expect(recordClaimFormValues(new FormData(form()))).toEqual({
          ...edited,
          selection: claimPolicy,
          claimNumber: '',
        });
      }
      expect(sent).not.toHaveBeenCalled();
      await expectLockedRetry();
    });

    it('keeps a new incident started after a rejected history link', async () => {
      answer(200, [], [policy, secondPolicy], 200, files);
      const view = render(await records({ ctx, claimPolicy: firstChoice }));
      fillIncident(form());
      fireEvent.change(within(form()).getByLabelText(/تاریخ و ساعت حادثه/), {
        target: { value: '۱۴۰۵/۰۳/۱۲ ۰۳:۳۰' },
      });
      fireEvent.change(within(form()).getByLabelText(/مبلغ درخواستی/), {
        target: { value: '1.2' },
      });
      await submit();
      expect(within(form()).getByLabelText(/مبلغ درخواستی/)).toHaveAttribute(
        'aria-invalid',
        'true',
      );
      view.rerender(await records({ ctx, claimPolicy: policy.id }));
      expect(form()).toHaveFormValues({ incidentAt: '', description: '', claimedAmountMinor: '' });
      const choice = within(form()).getByRole('combobox');
      expect(choice).toHaveValue('');
      fireEvent.change(choice, { target: { value: firstChoice } });
      expect(within(form()).queryByText(/بیمه‌نامهٔ انتخاب‌شده در دسترس نیست/)).toBeNull();
      fillIncident(form());
      const draft = recordClaimFormValues(new FormData(form()));
      view.rerender(await records({ ctx, claimPolicy: secondChoice }));
      expect(recordClaimFormValues(new FormData(form()))).toEqual({
        ...draft,
        selection: secondChoice,
        claimNumber: '',
      });
      expect(sent).not.toHaveBeenCalled();
      await expectLockedRetry();
    });

    it.each(['asset', 'actor', 'login'])(
      'starts without an unsent incident on a different %s',
      async (scope) => {
        const view = render(await records());
        fillIncident(selectFirstOption(title));
        const original = new FormData(form());
        const nextAsset = scope === 'asset' ? 'AST-OTHER' : assetId;
        if (scope === 'actor') {
          jest.mocked(currentSession).mockResolvedValue({ ...manager, subject: 'USR_2' });
        } else if (scope === 'login') {
          jest.mocked(currentSession).mockResolvedValue({ ...manager, csrfToken: 'next-login' });
        }
        answer(200, [], [{ ...policy, assetId: nextAsset }], 200, { ...files, assetId: nextAsset });
        view.rerender(await records({}, nextAsset));
        fireEvent.click(screen.getByText(title + '…'));
        const fresh = new FormData(form());
        expect(fresh.get('submission')).not.toBe(original.get('submission'));
        expect(fresh.get('baseline')).not.toBe(original.get('baseline'));
        expect(form()).toHaveFormValues({
          selection: '',
          incidentAt: '',
          description: '',
          claimedAmountMinor: '',
          claimNumber: '',
        });
        expect(sent).not.toHaveBeenCalled();
      },
    );

    it('opens each policy, submits the second choice and refreshes one linked claim', async () => {
      answer(200, [], [policy, secondPolicy], 200, files);
      const view = render(await records());
      const firstLink = link('ثبت خسارت برای بیمه‌نامهٔ POL-1');
      const secondLink = link('ثبت خسارت برای بیمه‌نامهٔ POL-2');
      for (const [target, choice] of [
        [firstLink, firstChoice],
        [secondLink, secondChoice],
      ] as const) {
        expect(target.pathname).toBe('/assets/' + assetId);
        const query = Object.fromEntries(target.searchParams);
        expect(query).toEqual({ ctx, claimPolicy: choice });
        view.rerender(await records(query));
        expect(document.getElementById(target.hash.slice(1))).toContainElement(form());
        expect(form()).toBeVisible();
        expect(within(form()).getByRole('combobox')).toHaveValue(choice);
        if (choice === firstChoice) fireEvent.click(screen.getByText(title + '…'));
      }
      expect(sent).not.toHaveBeenCalled();
      const data = filing(form());
      const filed = { ...receipt, policyId: secondPolicy.id };
      sent.mockResolvedValueOnce({ data: filed, correlationId: 'filed' });
      await expect(submitClaimRecord(assetId, null, IDLE_RECORD_FORM, data)).rejects.toThrow(
        'test redirect',
      );
      expect(sent.mock.calls[0]?.[0]).toMatchObject({
        method: 'POST',
        path: claimsPath,
        credential: { accessToken: manager.accessToken, organizationId },
        idempotencyKey: data.get('submission'),
      });
      expect(sent.mock.calls[0]?.[0].body).toEqual({ ...filingBody, policyId: secondPolicy.id });
      const refreshed = refresh();
      expect(refreshed.claimPolicy).toBeUndefined();
      answer(200, [{ ...selected, policyId: secondPolicy.id }], [policy, secondPolicy], 200, {
        ...files,
        detail: { ...filed, documentSetVersion: 'a'.repeat(43) },
      });
      view.rerender(await records(refreshed));
      expect(claimReads()).toEqual([claimsPath, claimsPath + '/' + selected.id]);
      expect(screen.getAllByRole('listitem', { name: /خسارت [۰-۹]/ })).toHaveLength(1);
      expect(link('بیمه‌نامهٔ زمان حادثه POL-2').hash).toBe('#' + secondChoice);
      expect(document.getElementById(secondChoice)).toContainElement(
        screen.getByRole('link', { name: /پیگیری خسارت ۱/ }),
      );
      expect(screen.getByText(attachTitle + '…')).toBeVisible();
      expect(screen.getByRole('form', { name: 'آغاز بررسی خسارت' })).toBeVisible();
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it('keeps the focused claim, document choice and review separate from a new filing', async () => {
      answer(200, [selected], [policy, secondPolicy], 200, {
        ...files,
        detail: { ...receipt, documentSetVersion: 'a'.repeat(43) },
      });
      const view = render(await records({ ctx, claimFocus: focus }));
      const original = new FormData(selectFirstOption(attachTitle));
      const claimDocument = String(original.get('selection'));
      view.rerender(await records({ ctx, claimFocus: focus, claimDocument }));

      const target = link('ثبت خسارت برای بیمه‌نامهٔ POL-2');
      const query = Object.fromEntries(target.searchParams);
      expect(query).toEqual({ ctx, claimFocus: focus, claimDocument, claimPolicy: secondChoice });
      view.rerender(await records(query));
      expect(within(form()).getByRole('combobox')).toHaveValue(secondChoice);
      const attachmentForm = screen.getByRole<HTMLFormElement>('form', { name: attachTitle });
      expect(within(attachmentForm).getByRole('combobox')).toHaveValue(claimDocument);
      expect(new FormData(attachmentForm).get('submission')).toBe(original.get('submission'));
      expect(screen.getByRole('form', { name: 'آغاز بررسی خسارت' })).toBeVisible();
      view.rerender(await records({ ...query, claimDocument: doc.documentId }));
      expect(link('ثبت خسارت برای بیمه‌نامهٔ POL-1').searchParams.has('claimDocument')).toBe(false);
      expect(sent).not.toHaveBeenCalled();
    });

    it('leaves stale, foreign and ambiguous choices blank even with another eligible policy', async () => {
      answer(200, [], [policy, secondPolicy], 200, files);
      const view = render(await records({ ctx, claimPolicy: secondChoice }));
      fillIncident(form());
      const data = filing(form());
      answer(200, [], [policy, { ...secondPolicy, status: 'CANCELLED' }], 200, files);
      for (const claimPolicy of [
        secondChoice,
        policyHistoryAnchor(otherTenant, assetId, policy.id),
        policyHistoryAnchor(manager, 'AST-OTHER', policy.id),
        policyHistoryAnchor({ ...manager, csrfToken: 'other-login' }, assetId, policy.id),
        policy.id,
        [firstChoice, firstChoice],
      ]) {
        view.rerender(await records({ ctx, claimPolicy }));
        expect(screen.queryByRole('link', { name: 'ثبت خسارت برای بیمه‌نامهٔ POL-2' })).toBeNull();
        const selection = within(form()).getByRole('combobox');
        expect(selection).toHaveValue('');
        expect(selection).toBeRequired();
        expect(form()).toHaveFormValues({
          incidentAt: '',
          description: '',
          claimedAmountMinor: '',
          claimNumber: '',
        });
        expect(within(form()).getByText(/بیمه‌نامهٔ انتخاب‌شده در دسترس نیست/)).toBeVisible();
      }
      expect(await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, data)).toMatchObject({
        kind: 'NOT_FOUND',
      });
      expect(sent).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
    });

    it('does not carry a policy link across an organization switch or read the other dossier', async () => {
      const { rerender, container } = render(await records());
      const target = link('ثبت خسارت برای بیمه‌نامهٔ POL-1');
      jest.mocked(currentSession).mockResolvedValue(otherTenant);
      gateway.mockClear();
      rerender(await records(Object.fromEntries(target.searchParams)));
      expect(gateway).not.toHaveBeenCalled();
      expect(sent).not.toHaveBeenCalled();
      expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
      expect(container.innerHTML).not.toContain(firstChoice);
      expect(screen.queryByText(title + '…')).toBeNull();
    });
  });

  describe('filing with an existing dossier document', () => {
    const attachmentPath = claimsPath + '/' + selected.id + '/documents';
    const filed = { data: receipt, correlationId: 'filed' };
    const attached = { data: attachment, correlationId: 'attached' };
    const linkedFiles = { ...files, detail: receipt };
    const photo = { ...doc, id: 'ADR-TWO', documentId: 'DOC-TWO', title: 'تصویر صحنه' };
    const photoReference = { ...attachment, id: 'CLD-TWO', documentId: photo.documentId };
    const pair = { ...linkedFiles, dossier: [doc, photo] };

    beforeEach(() => {
      answer(200, [selected], [policy], 200, linkedFiles);
    });

    function withDocument(): HTMLFormElement {
      const form = selectFirstOption(title);
      const list = within(form).getByRole<HTMLSelectElement>('listbox');
      expect(list.value).toBe('');
      const option = within(list).getByRole<HTMLOptionElement>('option', { name: doc.title });
      expect(option.value).toMatch(/^[\w-]{43}$/);
      fireEvent.change(list, { target: { value: option.value } });
      return form;
    }

    function withBothDocuments(): HTMLFormElement {
      const form = withDocument();
      const ui = within(form);
      expect(ui.queryByRole('checkbox', { name: doc.title })).toBeNull();
      fireEvent.click(ui.getByRole('checkbox', { name: photo.title }));
      expect(ui.queryByRole('option', { name: photo.title })).toBeNull();
      expect(new FormData(form).getAll('claimDocument')).toEqual([
        expect.stringMatching(/^[\w-]{43},[\w-]{43}$/),
      ]);
      return form;
    }

    it('lets the claimant explicitly remove an unavailable extra without changing the first choice', async () => {
      answer(200, [selected], [policy], 200, pair);
      const view = render(await records());
      const form = withBothDocuments();
      const [first] = String(new FormData(form).get('claimDocument')).split(
        CLAIM_DOCUMENT_SEPARATOR,
      );
      answer(200, [selected], [policy], 200, linkedFiles);
      view.rerender(await records());
      const ui = within(form);
      const submit = ui.getByRole('button', { name: title });
      expect(submit).toBeDisabled();
      expect(form.innerHTML).not.toContain(photo.title);
      const unavailable = ui.getByRole('checkbox', { name: 'مدرک قبلی در دسترس نیست' });
      expect(unavailable).toBeChecked();
      fireEvent.click(unavailable);
      expect(submit).toBeEnabled();
      expect(new FormData(form).getAll('claimDocument')).toEqual([first]);
      expect(sent).not.toHaveBeenCalled();
    });

    it('bounds extra choices without locking checked documents or silently dropping any', async () => {
      const extras = Array.from({ length: MAX_CLAIM_DOCUMENTS }, (_, index) => ({
        ...doc,
        id: `ADR-EXTRA${index}`,
        documentId: `DOC-EXTRA${index}`,
        title: `پیوست شمارهٔ ${index}`,
      }));
      answer(200, [selected], [policy], 200, { ...linkedFiles, dossier: [doc, ...extras] });
      render(await records());
      const form = withDocument();
      const boxes = within(form).getAllByRole('checkbox');
      expect(boxes).toHaveLength(MAX_CLAIM_DOCUMENTS);
      const first = boxes[0];
      const last = boxes.at(-1);
      if (!first || !last) throw new Error('Missing document choices');
      for (const box of boxes.slice(0, -1)) fireEvent.click(box);
      expect(last).toBeDisabled();
      const choices = (): string[] =>
        String(new FormData(form).get('claimDocument')).split(CLAIM_DOCUMENT_SEPARATOR);
      const atLimit = choices();
      expect(new Set(atLimit).size).toBe(MAX_CLAIM_DOCUMENTS);
      fireEvent.click(first);
      expect(last).toBeEnabled();
      fireEvent.click(last);
      expect(choices()).toHaveLength(MAX_CLAIM_DOCUMENTS);
      expect(choices()).not.toContain(atLimit[1]);
      expect(sent).not.toHaveBeenCalled();
    });

    it('recovers only the failed second attachment and refreshes one claim with two confirmed references', async () => {
      const claims: (typeof selected)[] = [];
      const evidence: (typeof attachment)[] = [];
      answer(200, claims, [policy], 200, { ...pair, evidence });
      const view = render(await records());
      const form = filing(withBothDocuments());
      sent
        .mockImplementationOnce(async () => {
          claims.push(selected);
          return filed;
        })
        .mockImplementationOnce(async () => {
          evidence.push(attachment);
          return attached;
        })
        .mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT'));
      const partial = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
      if (partial.kind !== 'ATTACHMENT_PENDING') throw new Error('Missing receipt');
      expect(redirect).not.toHaveBeenCalled();
      expect(JSON.stringify(partial)).not.toMatch(
        /DOC-ONE|DOC-TWO|CLM-TWO|PRIV-CLAIM-TEST|محرمانه|9007199254740993/,
      );
      expect(evidence).toEqual([attachment]);
      const writes = sent.mock.calls.map(([request]) => request);
      expect(writes.map(({ path, body }) => [path, body])).toEqual([
        [claimsPath, filingBody],
        [attachmentPath, { documentId: doc.documentId }],
        [attachmentPath, { documentId: photo.documentId }],
      ]);
      for (const request of writes) {
        expect(request).toMatchObject({
          method: 'POST',
          credential: { accessToken: manager.accessToken, organizationId },
        });
      }
      const keys = writes.map(({ idempotencyKey }) => idempotencyKey);
      expect(keys[0]).toBe(form.get('submission'));
      expect(new Set(keys).size).toBe(3);
      for (const key of keys.slice(1)) expect(key).toMatch(/^[\w-]{43}$/);

      answer(200, claims, [policy], 200, { ...pair, dossier: [photo, doc], evidence });
      sent.mockImplementationOnce(async () => {
        evidence.push(photoReference);
        return { ...attached, data: photoReference };
      });
      await expect(
        submitClaimRecord(assetId, null, partial, attachmentRetry(form, partial.receipt)),
      ).rejects.toThrow('test redirect');
      expect(sent).toHaveBeenCalledTimes(4);
      expect(sent.mock.calls[3]?.[0]).toEqual(writes[2]);
      expect(redirect).toHaveBeenCalledTimes(1);
      const query = refresh();
      expect(JSON.stringify(query)).not.toContain('DOC-TWO');
      view.rerender(await records(query));
      expect(screen.getAllByRole('listitem', { name: /خسارت [۰-۹]/ })).toHaveLength(1);
      const row = screen.getByRole('listitem', { name: /خسارت ۱/ });
      expect(within(row).getByText(/پیوست‌های ثبت‌شده: ۲/)).toBeVisible();
      expect(row.innerHTML).not.toMatch(
        /DOC-ONE|DOC-TWO|CLM-TWO|PRIV-CLAIM-TEST|محرمانه|9007199254740993/,
      );
    });

    it('rejects duplicate choices, raw IDs and oversized sets before any read or write', async () => {
      answer(200, [selected], [policy], 200, pair);
      render(await records());
      const form = filing(withBothDocuments());
      const [first, second] = String(form.get('claimDocument')).split(CLAIM_DOCUMENT_SEPARATOR);
      gateway.mockClear();
      for (const invalid of [
        [first, second, first],
        [first, photo.documentId],
        [first, ''],
        Array.from({ length: MAX_CLAIM_DOCUMENTS + 1 }, (_, index) =>
          String(index).padStart(43, '0'),
        ),
      ]) {
        form.set('claimDocument', invalid.join(CLAIM_DOCUMENT_SEPARATOR));
        expect(await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form)).toMatchObject({
          kind: 'INVALID',
          fieldErrors: { claimDocument: expect.any(String) },
          values: { claimDocument: '' },
        });
      }
      expect(gateway).not.toHaveBeenCalled();
      expect(sent).not.toHaveBeenCalled();
    });

    it.each([
      ['foreign asset', { ...photo, assetId: 'AST-OTHER' }],
      ['foreign organization', { ...photo, organizationId: 'ORG_2' }],
      ['relinked file', { ...photo, documentId: 'DOC-OTHER' }],
      ['duplicate file', { ...photo, documentId: doc.documentId }],
    ])(
      'refuses the whole filing when only the second choice changes to a %s',
      async (_label, foreign) => {
        answer(200, [selected], [policy], 200, pair);
        render(await records());
        const form = filing(withBothDocuments());
        answer(200, [selected], [policy], 200, { ...pair, dossier: [doc, foreign] });
        const result = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
        expect(result.kind).not.toBe('ATTACHMENT_PENDING');
        expect(sent).not.toHaveBeenCalled();
        expect(redirect).not.toHaveBeenCalled();
      },
    );

    it('rechecks the whole selection before writing when the second document disappears after filing', async () => {
      answer(200, [selected], [policy], 200, pair);
      render(await records());
      const form = filing(withBothDocuments());
      sent.mockImplementationOnce(async () => {
        answer(200, [selected], [policy], 200, linkedFiles);
        return filed;
      });
      const partial = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
      if (partial.kind !== 'ATTACHMENT_PENDING') throw new Error('Missing receipt');
      expect(sent).toHaveBeenCalledTimes(1);
      answer(200, [selected], [policy], 200, {
        ...pair,
        evidence: [{ ...removedReplay, documentId: photo.documentId }],
      });
      expect(
        await submitClaimRecord(assetId, null, partial, attachmentRetry(form, partial.receipt)),
      ).toMatchObject({ kind: 'ATTACHMENT_PENDING' });
      expect(sent).toHaveBeenCalledTimes(1);
      expect(redirect).not.toHaveBeenCalled();
    });

    it('holds a repeated reference ID for a different file until both distinct links are confirmed', async () => {
      answer(200, [selected], [policy], 200, pair);
      render(await records());
      const form = filing(withBothDocuments());
      sent
        .mockResolvedValueOnce(filed)
        .mockResolvedValueOnce(attached)
        .mockResolvedValueOnce({
          ...attached,
          data: { ...photoReference, id: attachment.id },
        });
      const partial = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
      if (partial.kind !== 'ATTACHMENT_PENDING') throw new Error('Missing receipt');
      expect(redirect).not.toHaveBeenCalled();
      answer(200, [selected], [policy], 200, { ...pair, evidence: [attachment, photoReference] });
      await expect(
        submitClaimRecord(assetId, null, partial, attachmentRetry(form, partial.receipt)),
      ).rejects.toThrow('test redirect');
      expect(sent).toHaveBeenCalledTimes(3);
    });

    it('omits ambiguous document titles and preserves an explicit filing without evidence', async () => {
      const duplicate = { ...doc, id: 'ADR-DUPLICATE', documentId: 'DOC-DUPLICATE' };
      const unique = { ...doc, id: 'ADR-OTHER', documentId: 'DOC-OTHER', title: 'تصویر خسارت' };
      answer(200, [selected], [policy], 200, { ...linkedFiles, dossier: [doc, duplicate, unique] });
      render(await records());
      const element = selectFirstOption(title);
      const list = within(element).getByRole('listbox');
      expect(within(list).queryByRole('option', { name: doc.title })).toBeNull();
      expect(within(list).getByRole('option', { name: unique.title })).toBeVisible();
      const form = filing(element);
      expect(form.get('claimDocument')).toBe('');
      sent.mockResolvedValueOnce(filed);
      await expect(submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form)).rejects.toThrow(
        'test redirect',
      );
      expect(sent).toHaveBeenCalledTimes(1);
      expect(sent.mock.calls[0]?.[0].body).toEqual(filingBody);
      refresh();
    });

    it('rejects duplicate or raw document fields without reading or writing any records', async () => {
      render(await records());
      const form = filing(withDocument());
      gateway.mockClear();
      form.append('claimDocument', String(form.get('claimDocument')));
      expect(await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form)).toMatchObject({
        kind: 'REFUSED',
        reason: 'SUBMISSION',
      });
      form.set('claimDocument', 'DOC-FOREIGN');
      const invalid = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
      expect(invalid).toMatchObject({
        kind: 'INVALID',
        fieldErrors: { claimDocument: expect.any(String) },
      });
      expect(JSON.stringify(invalid)).not.toContain('DOC-FOREIGN');
      expect(gateway).not.toHaveBeenCalled();
      expect(sent).not.toHaveBeenCalled();
    });

    it('replays the filing key, recognizes the existing link and displays one claim with one attachment', async () => {
      const view = render(await records());
      const form = filing(withDocument());
      sent.mockResolvedValueOnce(filed).mockResolvedValueOnce(attached);
      await expect(submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form)).rejects.toThrow(
        'test redirect',
      );
      const first = refresh();
      const credential = { accessToken: manager.accessToken, organizationId };
      expect(sent.mock.calls[0]?.[0]).toMatchObject({
        method: 'POST',
        path: claimsPath,
        credential,
        idempotencyKey: form.get('submission'),
      });
      expect(sent.mock.calls[0]?.[0].body).toEqual(filingBody);
      expect(sent.mock.calls[1]?.[0]).toMatchObject({
        method: 'POST',
        path: attachmentPath,
        credential,
      });
      expect(sent.mock.calls[1]?.[0].body).toEqual({ documentId: doc.documentId });
      const attachmentKey = sent.mock.calls[1]?.[0].idempotencyKey;
      expect(attachmentKey).toMatch(/^[\w-]{43}$/);
      expect(attachmentKey).not.toBe(form.get('submission'));
      expect(attachmentKey).not.toBe(form.get('claimDocument'));

      answer(200, [selected], [policy], 200, { ...linkedFiles, evidence: [attachment] });
      sent.mockResolvedValueOnce(filed);
      await expect(submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form)).rejects.toThrow(
        'test redirect',
      );
      expect(sent).toHaveBeenCalledTimes(3);
      expect(sent.mock.calls[2]?.[0]).toEqual(sent.mock.calls[0]?.[0]);
      expect(refresh()).toEqual(first);
      view.rerender(await records(first));
      const rows = screen.getAllByRole('listitem', { name: /خسارت [۰-۹]/ });
      expect(rows).toHaveLength(1);
      const row = screen.getByRole('listitem', { name: /خسارت ۱/ });
      expect(within(row).getByText(/پیوست‌های ثبت‌شده: ۱/)).toBeVisible();
      expect(row.innerHTML).not.toMatch(/DOC-ONE|CLM-TWO|PRIV-CLAIM-TEST|محرمانه|9007199254740993/);
    });

    it('does not send an attachment until the exact filing is confirmed, then retries only that attachment', async () => {
      const second = { ...doc, id: 'ADR-TWO', documentId: 'DOC-TWO', title: 'تصویر صحنه' };
      answer(200, [selected], [policy], 200, { ...linkedFiles, dossier: [doc, second] });
      render(await records());
      const element = withDocument();
      const form = filing(element);
      const choice = String(form.get('claimDocument'));
      const other = within(element).getByRole<HTMLOptionElement>('option', { name: second.title });
      const lost = new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT');
      sent.mockRejectedValueOnce(lost).mockResolvedValueOnce(filed).mockRejectedValueOnce(lost);
      const pending = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
      expect(pending).toMatchObject({
        kind: 'UNCONFIRMED',
        values: { claimDocument: form.get('claimDocument') },
      });
      expect(sent).toHaveBeenCalledTimes(1);
      form.set('claimIntent', 'retry');
      form.set('claimDocument', other.value);
      expect(await submitClaimRecord(assetId, null, pending, form)).toEqual(pending);
      expect(sent).toHaveBeenCalledTimes(1);
      form.set('claimDocument', choice);
      const partial = await submitClaimRecord(assetId, null, pending, form);
      expect(partial.kind).toBe('ATTACHMENT_PENDING');
      if (partial.kind !== 'ATTACHMENT_PENDING') throw new Error('Missing receipt');
      expect(JSON.stringify(partial)).not.toMatch(
        /DOC-ONE|CLM-TWO|PRIV-CLAIM-TEST|محرمانه|9007199254740993/,
      );
      expect(redirect).not.toHaveBeenCalled();
      expect(sent.mock.calls[1]?.[0]).toEqual(sent.mock.calls[0]?.[0]);
      const retry = attachmentRetry(form, partial.receipt);
      sent.mockResolvedValueOnce(attached);
      await expect(submitClaimRecord(assetId, null, partial, retry)).rejects.toThrow(
        'test redirect',
      );
      refresh();
      expect(sent.mock.calls.map(([request]) => request.path)).toEqual([
        claimsPath,
        claimsPath,
        attachmentPath,
        attachmentPath,
      ]);
      expect(sent.mock.calls[3]?.[0]).toEqual(sent.mock.calls[2]?.[0]);
    });

    it('never attaches after a mismatched filing receipt and keeps the original choice for retry', async () => {
      render(await records());
      const form = withDocument();
      const choice = new FormData(form).get('claimDocument');
      fillIncident(form);
      sent.mockResolvedValueOnce({
        ...filed,
        data: { ...receipt, claimedAmountMinor: '9007199254740992' },
      });
      await act(async () => {
        fireEvent.click(within(form).getByRole('button', { name: title }));
      });
      const held = new FormData(screen.getByRole<HTMLFormElement>('form', { name: title }));
      expect(held.get('claimDocument')).toBe(choice);
      expect(held.get('claimIntent')).toBe('retry');
      expect(sent).toHaveBeenCalledTimes(1);
      expect(redirect).not.toHaveBeenCalled();
    });

    it.each([
      ['removed', removedReplay],
      ['wrong claim', { ...attachment, claimId: other.id }],
      ['foreign organization', { ...attachment, organizationId: 'ORG_2' }],
    ])(
      'holds a %s attachment receipt and recovers from current evidence alone',
      async (_label, data) => {
        render(await records());
        const form = filing(withDocument());
        sent.mockResolvedValueOnce(filed).mockResolvedValueOnce({ ...attached, data });
        const partial = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
        if (partial.kind !== 'ATTACHMENT_PENDING') throw new Error('Missing receipt');
        expect(redirect).not.toHaveBeenCalled();
        answer(200, [selected], [policy], 200, { ...linkedFiles, evidence: [attachment] });
        await expect(
          submitClaimRecord(assetId, null, partial, attachmentRetry(form, partial.receipt)),
        ).rejects.toThrow('test redirect');
        refresh();
        expect(sent.mock.calls.map(([request]) => request.path)).toEqual([
          claimsPath,
          attachmentPath,
        ]);
      },
    );

    it('replaces the filing form with a minimal attachment-only recovery even on repeated loss', async () => {
      render(await records());
      const form = withDocument();
      fillIncident(form);
      sent
        .mockResolvedValueOnce(filed)
        .mockRejectedValue(new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT'));
      await act(async () => {
        fireEvent.click(within(form).getByRole('button', { name: title }));
      });
      const recovery = screen.getByRole<HTMLFormElement>('form', {
        name: 'پیگیری پیوست مدرک خسارت',
      });
      expect(screen.queryByRole('form', { name: title })).toBeNull();
      expect(within(recovery).getByText(/پیوست مدرک هنوز تأیید نشده/)).toBeVisible();
      expect([...new FormData(recovery).keys()].sort()).toEqual([
        'attachmentReceipt',
        'baseline',
        'claimIntent',
        'csrf',
        'submission',
      ]);
      expect(recovery.innerHTML).not.toMatch(
        /DOC-ONE|CLM-TWO|PRIV-CLAIM-TEST|محرمانه|9007199254740993/,
      );
      await act(async () => {
        fireEvent.click(
          within(recovery).getByRole('button', { name: 'تلاش دوباره فقط برای پیوست مدرک' }),
        );
      });
      expect(sent.mock.calls.map(([request]) => request.path)).toEqual([
        claimsPath,
        attachmentPath,
        attachmentPath,
      ]);
      expect(sent.mock.calls[2]?.[0]).toEqual(sent.mock.calls[1]?.[0]);
      expect(redirect).not.toHaveBeenCalled();
    });

    it.each([
      ['foreign document', { ...doc, documentId: 'DOC-FOREIGN' }],
      ['replaced reference', { ...doc, id: 'ADR-OTHER' }],
      ['unverified document', { ...doc, verified: false }],
      ['removed document', { ...doc, removed: true }],
      ['foreign organization', { ...doc, organizationId: 'ORG_2' }],
    ])('refuses a stale selection before filing for a %s', async (_label, replacement) => {
      render(await records());
      const form = filing(withDocument());
      answer(200, [selected], [policy], 200, { ...files, dossier: [replacement] });
      const result = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
      expect(result.kind).not.toBe('ATTACHMENT_PENDING');
      expect(sent).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
    });

    it.each([
      ['lost document', { ...files, dossier: [] }],
      ['foreign asset document', { ...files, dossier: [{ ...doc, assetId: 'AST-OTHER' }] }],
      ['missing claimant', files],
      ['changed claim owner', { ...files, detail: { ...receipt, submittedBy: 'OTHER' } }],
      ['foreign claim', { ...files, detail: { ...receipt, organizationId: 'ORG_2' } }],
      ['changed policy', { ...files, detail: { ...receipt, policyId: secondPolicy.id } }],
      ['closed claim', { ...files, detail: { ...receipt, status: 'REJECTED' } }],
      ['removed evidence', { ...linkedFiles, evidence: [removedReplay] }],
    ])('rechecks scope after filing and stops before attachment on %s', async (_label, changed) => {
      render(await records());
      const form = filing(withDocument());
      sent.mockImplementationOnce(async () => {
        answer(200, [selected], [policy], 200, changed);
        return filed;
      });
      const result = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
      expect(result.kind).toBe('ATTACHMENT_PENDING');
      expect(sent).toHaveBeenCalledTimes(1);
      expect(sent.mock.calls[0]?.[0].path).toBe(claimsPath);
      expect(redirect).not.toHaveBeenCalled();
    });

    it('rejects forged recovery state, role loss, CSRF failure and document substitution without refiling', async () => {
      render(await records());
      const form = filing(withDocument());
      sent
        .mockResolvedValueOnce(filed)
        .mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT'));
      const partial = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
      if (partial.kind !== 'ATTACHMENT_PENDING') throw new Error('Missing receipt');
      const receipt = partial.receipt + 'x';
      expect(
        await submitClaimRecord(
          assetId,
          null,
          { ...partial, receipt },
          attachmentRetry(form, receipt),
        ),
      ).toEqual({ kind: 'ATTACHMENT_BLOCKED' });
      for (const field of ['csrf', 'claimDocument', 'submission', 'baseline', 'claimIntent']) {
        const retry = attachmentRetry(form, partial.receipt);
        retry.set(field, 'changed');
        expect(await submitClaimRecord(assetId, null, partial, retry)).toEqual({
          kind: 'ATTACHMENT_BLOCKED',
        });
      }
      const retry = attachmentRetry(form, partial.receipt);
      retry.append('attachmentReceipt', partial.receipt);
      expect(await submitClaimRecord(assetId, null, partial, retry)).toEqual({
        kind: 'ATTACHMENT_BLOCKED',
      });
      retry.set('attachmentReceipt', partial.receipt);
      expect(await submitClaimRecord('AST-OTHER', null, partial, retry)).toEqual({
        kind: 'ATTACHMENT_BLOCKED',
      });
      expect(await submitClaimRecord(assetId, focus, partial, retry)).toEqual({
        kind: 'ATTACHMENT_BLOCKED',
      });
      const foreign = {
        ...manager,
        organizationId: 'ORG_2',
        accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
      };
      for (const actor of [null, session, foreign, { ...manager, subject: 'ACTOR-OTHER' }]) {
        jest.mocked(currentSession).mockResolvedValueOnce(actor);
        expect(await submitClaimRecord(assetId, null, partial, retry)).toEqual({
          kind: 'ATTACHMENT_BLOCKED',
        });
      }
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 59 * 60 * 1000);
      try {
        expect(await submitClaimRecord(assetId, null, partial, retry)).toEqual({
          kind: 'ATTACHMENT_BLOCKED',
        });
      } finally {
        clock.mockRestore();
      }
      answer(200, [selected], [policy], 200, {
        ...files,
        dossier: [{ ...doc, documentId: 'DOC-FOREIGN' }],
      });
      expect((await submitClaimRecord(assetId, null, partial, retry)).kind).toBe(
        'ATTACHMENT_PENDING',
      );
      expect(sent).toHaveBeenCalledTimes(2);
      expect(redirect).not.toHaveBeenCalled();
    });
  });

  describe('dossier evidence for a submitted claim', () => {
    const focused = { ctx: pageContext(manager), claimFocus: focus };
    const earlier = {
      ...doc,
      kind: 'PHOTO',
      issuedAt: '2026-06-01T00:00:00.000Z',
      expiresAt: '2026-09-18T06:00:00.000Z',
    };
    const intended = {
      ...earlier,
      id: 'ADR-TWO',
      documentId: 'DOC-TWO',
      issuedAt: '2026-06-02T00:00:00.000Z',
    };
    const earlierLabel = 'گزارش حادثه — عکس — صدور ۱۴۰۵/۰۳/۱۱ — انقضا ۱۴۰۵/۰۶/۲۷';
    const intendedLabel = 'گزارش حادثه — عکس — صدور ۱۴۰۵/۰۳/۱۲ — انقضا ۱۴۰۵/۰۶/۲۷';
    const pair = { dossier: [earlier, intended], evidence: [] };

    it('attaches the selected same-title file across a reorder and refreshes the focused claim', async () => {
      answer(200, [selected], [policy], 200, pair);
      const view = render(await records(focused));
      const form = selectFirstOption(attachTitle);
      const list = within(form).getByRole<HTMLSelectElement>('combobox');
      expect(list).toHaveDisplayValue(earlierLabel);
      const option = within(list).getByRole<HTMLOptionElement>('option', { name: intendedLabel });
      fireEvent.change(list, { target: { value: option.value } });
      const data = new FormData(form);
      expect(data.get('selection')).toBe(option.value);
      expect(form.innerHTML).not.toMatch(/ADR-ONE|ADR-TWO|DOC-ONE|DOC-TWO|CLM-TWO/);

      const linked = { ...attachment, documentId: intended.documentId };
      answer(200, [selected], [policy], 200, { dossier: [intended, earlier], evidence: [] });
      sent.mockResolvedValueOnce({ data: linked, correlationId: 'attached' });
      await expect(submitClaimRecord(assetId, focus, IDLE_RECORD_FORM, data)).rejects.toThrow(
        'test redirect',
      );
      expect(sent).toHaveBeenCalledTimes(1);
      expect(sent.mock.calls[0]?.[0]).toMatchObject({
        method: 'POST',
        path: claimsPath + '/' + selected.id + '/documents',
        credential: { accessToken: manager.accessToken, organizationId },
        idempotencyKey: data.get('submission'),
      });
      expect(sent.mock.calls[0]?.[0].body).toEqual({ documentId: intended.documentId });
      const query = refresh();
      expect(query.claimRetry).toBe(
        claimFormKey(manager, assetId, focus, String(data.get('submission'))),
      );
      answer(200, [selected], [policy], 200, { ...pair, evidence: [linked] });
      view.rerender(await records(query));
      expect(claimReads()).toEqual([claimsPath, claimsPath + '/' + selected.id]);
      expect(screen.getByText(/پیوست‌های ثبت‌شده: ۱/)).toBeVisible();
      const remaining = selectFirstOption(attachTitle);
      expect(within(remaining).getByRole('combobox')).toHaveDisplayValue(earlierLabel);
      expect(within(remaining).queryByRole('option', { name: intendedLabel })).toBeNull();
    });

    it('hides indistinguishable labels while keeping a distinct kind with the same title', async () => {
      const similar = {
        ...intended,
        title: 'گزارش حاد\u200cثه',
        issuedAt: '2026-06-01T01:00:00.000Z',
      };
      const other = { ...doc, id: 'ADR-THREE', documentId: 'DOC-THREE' };
      answer(200, [selected], [policy], 200, { dossier: [earlier, similar, other], evidence: [] });
      render(await records(focused));
      const form = selectFirstOption(attachTitle);
      expect(within(form).getByRole('combobox')).toHaveDisplayValue('گزارش حادثه — سایر');
      expect(within(form).getAllByRole('option')).toHaveLength(2);
    });

    it.each([
      ['foreign organization', { organizationId: 'ORG_2' }],
      ['foreign asset', { assetId: 'AST-OTHER' }],
      ['unverified file', { verified: false }],
      ['removed link', { removedAt: earlier.issuedAt }],
    ] as const)('rejects a %s at display and submission', async (_, metadata) => {
      answer(200, [selected], [policy], 200, pair);
      const view = render(await records(focused));
      const data = new FormData(selectFirstOption(attachTitle));
      answer(200, [selected], [policy], 200, {
        dossier: [{ ...earlier, ...metadata }, intended],
        evidence: [],
      });
      expect(await submitClaimRecord(assetId, focus, IDLE_RECORD_FORM, data)).toMatchObject({
        kind: 'INVALID',
      });
      expect(sent).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
      view.rerender(await records(focused));
      expect(screen.queryByText(attachTitle + '…')).toBeNull();
    });

    it.each([
      ['relinked', [{ ...earlier, id: 'ADR-REPLACED' }, intended]],
      ['replaced file', [{ ...earlier, documentId: 'DOC-REPLACED' }, intended]],
      ['renamed', [{ ...earlier, title: 'تصویر حادثه' }, intended]],
      ['different kind', [{ ...earlier, kind: 'OTHER' }, intended]],
      ['changed issue instant', [{ ...earlier, issuedAt: '2026-06-01T00:00:00.001Z' }, intended]],
      ['changed expiry', [{ ...earlier, expiresAt: null }, intended]],
      ['duplicate file', [earlier, { ...intended, documentId: earlier.documentId }]],
      ['duplicate link', [earlier, { ...intended, id: earlier.id }]],
      ['aliased link', [earlier, { ...intended, id: earlier.documentId }]],
      ['padded alias', [earlier, { ...intended, documentId: ' ' + earlier.documentId }]],
      ['indistinguishable day', [earlier, { ...intended, issuedAt: '2026-06-01T01:00:00.000Z' }]],
    ] as const)('rejects %s on a fresh dossier read before any write', async (_, dossier) => {
      answer(200, [selected], [policy], 200, pair);
      render(await records(focused));
      const data = new FormData(selectFirstOption(attachTitle));
      answer(200, [selected], [policy], 200, { dossier, evidence: [] });
      sent.mockResolvedValueOnce({ data: attachment, correlationId: 'wrong-write' });
      const result = await submitClaimRecord(assetId, focus, IDLE_RECORD_FORM, data);
      expect(sent).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
      expect(result).toMatchObject({ kind: 'NOT_FOUND' });
    });
  });

  it('refreshes one claim with one attachment after an ambiguous response and an exact retry', async () => {
    answer(200, [], [policy], 200, files);
    const view = render(await records());
    const claim = filing();
    claim.append('$ACTION_REF_0', '');
    claim.append('$ACTION_0:0', 'reference');
    claim.append('$ACTION_0:1', 'bound');
    claim.append('$ACTION_KEY', 'rendered');
    sent.mockResolvedValueOnce({ data: receipt, correlationId: 'filed' });
    await expect(submitClaimRecord(assetId, null, IDLE_RECORD_FORM, claim)).rejects.toThrow(
      'test redirect',
    );
    const first = refresh();
    answer(200, [selected], [policy], 200, files);
    view.rerender(await records(first));
    const documentForm = new FormData(selectFirstOption(attachTitle));
    expect(documentForm.get('selection')).not.toBe(doc.documentId);
    sent.mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT'));
    const held = await submitClaimRecord(assetId, focus, IDLE_RECORD_FORM, documentForm);
    expect(held).toMatchObject({
      kind: 'UNCONFIRMED',
      submissionId: documentForm.get('submission'),
    });
    expect(redirect).toHaveBeenCalledTimes(1);

    documentForm.set('claimIntent', 'retry');
    sent.mockResolvedValueOnce({ data: attachment, correlationId: 'attached' });
    await expect(submitClaimRecord(assetId, focus, held, documentForm)).rejects.toThrow(
      'test redirect',
    );
    const second = refresh();
    expect(second.claimRetry).not.toBe(first.claimRetry);
    expect(second.claimRetry).toBe(
      claimFormKey(manager, assetId, focus, String(documentForm.get('submission'))),
    );
    const credential = { accessToken: manager.accessToken, organizationId };
    expect(sent).toHaveBeenCalledTimes(3);
    expect(sent.mock.calls[0]?.[0]).toMatchObject({
      method: 'POST',
      path: claimsPath,
      credential,
      idempotencyKey: claim.get('submission'),
    });
    expect(sent.mock.calls[0]?.[0].body).toEqual(filingBody);
    const attach = sent.mock.calls[1]?.[0];
    expect(attach).toMatchObject({
      method: 'POST',
      path: claimsPath + '/' + selected.id + '/documents',
      credential,
      idempotencyKey: documentForm.get('submission'),
    });
    expect(attach?.body).toEqual({ documentId: doc.documentId });
    expect(sent.mock.calls[2]?.[0]).toEqual(attach);
    expect(claim.get('submission')).not.toBe(documentForm.get('submission'));

    answer(200, [selected], [policy], 200, { ...files, evidence: [attachment] });
    view.rerender(await records(second));
    expect(claimReads()).toEqual([claimsPath, claimsPath + '/' + selected.id]);
    const rows = screen.getAllByRole('listitem', { name: /خسارت [۰-۹]/ });
    expect(rows).toHaveLength(1);
    const row = screen.getByRole('listitem', { name: /خسارت ۱/ });
    expect(within(row).getByText(/پیوست‌های ثبت‌شده: ۱/)).toBeVisible();
    expect(row.innerHTML).not.toMatch(/DOC-ONE|CLM-TWO|PRIV-CLAIM-TEST|محرمانه|9007199254740993/);
    expect(screen.queryByText(attachTitle + '…')).toBeNull();
  });

  it('renders only the identical attachment on retry, even after losing its response twice', async () => {
    render(await records({ ctx: pageContext(manager), claimFocus: focus }));
    const form = selectFirstOption(attachTitle);
    const original = Object.fromEntries(new FormData(form));
    sent.mockRejectedValue(new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT'));
    for (const name of [attachTitle, 'ارسال دوبارهٔ همین درخواست']) {
      await act(async () => {
        fireEvent.click(within(form).getByRole('button', { name }));
      });
      expect(within(form).queryByRole('combobox')).toBeNull();
      expect(Object.fromEntries(new FormData(form))).toEqual({ ...original, claimIntent: 'retry' });
    }
    expect(sent).toHaveBeenCalledTimes(2);
    expect(sent.mock.calls[0]?.[0]).toEqual(sent.mock.calls[1]?.[0]);
    expect(redirect).not.toHaveBeenCalled();
  });

  it.each([
    ['lost role', session],
    [
      'changed organization',
      {
        ...manager,
        organizationId: 'ORG_2',
        accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
      },
    ],
  ] as const)(
    'refuses both signed commands before any read or write after a %s',
    async (_, next) => {
      render(await records({ ctx: pageContext(manager), claimFocus: focus }));
      const claim = filing();
      const attach = new FormData(selectFirstOption(attachTitle));
      gateway.mockClear();
      jest.mocked(currentSession).mockResolvedValue(next);
      for (const [anchor, form] of [
        [null, claim],
        [focus, attach],
      ] as const) {
        expect(await submitClaimRecord(assetId, anchor, IDLE_RECORD_FORM, form)).toMatchObject({
          kind: 'REFUSED',
        });
      }
      expect(gateway).not.toHaveBeenCalled();
      expect(sent).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
    },
  );

  it('does not offer filing or attachment to an operator', async () => {
    jest.mocked(currentSession).mockResolvedValue(session);
    render(
      await records({
        ctx: pageContext(session),
        claimFocus: claimHistoryAnchor(session, assetId, selected.id),
      }),
    );
    expect(screen.queryByText(title + '…')).toBeNull();
    expect(screen.queryByRole('link', { name: /ثبت خسارت برای بیمه‌نامه/ })).toBeNull();
    expect(screen.queryByText(attachTitle + '…')).toBeNull();
    expect(sent).not.toHaveBeenCalled();
  });

  it('binds CSRF, asset, claim and operation, and rejects duplicate or raw reference fields', async () => {
    render(await records({ ctx: pageContext(manager), claimFocus: focus }));
    const claim = filing();
    const form = selectFirstOption(attachTitle);
    const attach = new FormData(form);
    const duplicate = new FormData(form);
    duplicate.append('selection', String(attach.get('selection')));
    duplicate.append('$ACTION_KEY', 'rendered');
    const disguised = new FormData(form);
    disguised.append('$ACTION_0:0-extra', 'foreign');
    const injected = new FormData(form);
    injected.append('documentId', 'DOC-FOREIGN');
    const invalid = new FormData(form);
    invalid.set('selection', 'DOC-FOREIGN');
    gateway.mockClear();
    for (const [target, anchor, body] of [
      ['AST-FOREIGN', null, claim],
      [assetId, claimHistoryAnchor(manager, assetId, other.id), attach],
      [assetId, null, attach],
      [assetId, focus, claim],
      [assetId, focus, duplicate],
      [assetId, focus, disguised],
      [assetId, focus, injected],
    ] as const) {
      expect(await submitClaimRecord(target, anchor, IDLE_RECORD_FORM, body)).toMatchObject({
        kind: 'REFUSED',
      });
    }
    expect(await submitClaimRecord(assetId, focus, IDLE_RECORD_FORM, invalid)).toMatchObject({
      kind: 'INVALID',
    });
    claim.set('csrf', 'invalid');
    expect(await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, claim)).toMatchObject({
      kind: 'REFUSED',
      reason: 'CSRF',
    });
    expect(gateway).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('rejects future incidents, short descriptions and fractional rials before calling the service', async () => {
    render(await records());
    const form = filing();
    form.set('incidentAt', '2099-06-01T04:30');
    form.set('description', 'شرح');
    form.set('claimedAmountMinor', '۱۲.۵');
    gateway.mockClear();
    expect(await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form)).toMatchObject({
      kind: 'INVALID',
      fieldErrors: {
        incidentAt: expect.any(String),
        description: expect.any(String),
        claimedAmountMinor: expect.any(String),
      },
    });
    expect(gateway).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
  });

  it.each([
    ['foreign organization', [{ ...doc, organizationId: 'ORG_2' }], 'INVALID'],
    ['foreign asset', [{ ...doc, assetId: 'AST-FOREIGN' }], 'INVALID'],
    ['missing', [], 'NOT_FOUND'],
    ['ambiguous', [doc, { ...doc, id: 'ADR-TWO' }], 'NOT_FOUND'],
  ] as const)(
    'rechecks the document against the current dossier (%s)',
    async (_, dossier, kind) => {
      render(await records({ ctx: pageContext(manager), claimFocus: focus }));
      const form = new FormData(selectFirstOption(attachTitle));
      answer(200, [selected], [policy], 200, { dossier, evidence: [] });
      expect(await submitClaimRecord(assetId, focus, IDLE_RECORD_FORM, form)).toMatchObject({
        kind,
      });
      expect(sent).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
    },
  );

  it('keeps an owner-side document refusal indistinguishable from a missing document', async () => {
    render(await records({ ctx: pageContext(manager), claimFocus: focus }));
    const form = new FormData(selectFirstOption(attachTitle));
    sent.mockRejectedValueOnce(
      new GatewayRequestError(404, 'missing', { code: 'NOT_FOUND', message: 'unavailable' }),
    );
    expect(await submitClaimRecord(assetId, focus, IDLE_RECORD_FORM, form)).toEqual({
      kind: 'NOT_FOUND',
      correlationId: 'missing',
    });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(redirect).not.toHaveBeenCalled();
  });

  it('omits empty optional fields and respects the service authorization decision', async () => {
    render(await records());
    const form = filing();
    form.set('claimedAmountMinor', '');
    form.set('claimNumber', '');
    sent.mockRejectedValueOnce(
      new GatewayRequestError(403, 'denied', { code: 'INSUFFICIENT_ROLE', message: 'unavailable' }),
    );
    expect(await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form)).toEqual({
      kind: 'FORBIDDEN',
      correlationId: 'denied',
    });
    expect(sent.mock.calls[0]?.[0].body).toEqual({
      policyId: policy.id,
      description: filingBody.description,
      incidentAt: filingBody.incidentAt,
    });
    expect(redirect).not.toHaveBeenCalled();
  });

  it('does not confirm a mismatched receipt, change the held filing or reveal it after losing access', async () => {
    render(await records());
    const form = filing();
    sent.mockResolvedValueOnce({
      data: { ...receipt, claimedAmountMinor: '9007199254740992' },
      correlationId: 'wrong-amount',
    });
    const held = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
    expect(held).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });
    form.set('claimIntent', 'retry');
    form.set('description', 'تغییر شرح در تلاش دوباره');
    expect(await submitClaimRecord(assetId, null, held, form)).toEqual(held);
    form.set('description', filingBody.description);
    jest.mocked(currentSession).mockResolvedValue(session);
    expect(await submitClaimRecord(assetId, null, held, form)).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: 'wrong-amount',
    });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(redirect).not.toHaveBeenCalled();
  });

  it('expires before the shortest owner retention even after an unknown filing', async () => {
    render(await records());
    const form = filing();
    sent.mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT'));
    const held = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
    form.set('claimIntent', 'retry');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 59 * 60 * 1000);
    try {
      expect(await submitClaimRecord(assetId, null, held, form)).toEqual({
        kind: 'UNCONFIRMED',
        correlationId: 'lost',
      });
      expect(sent).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('replays the same multiline filing across HTML line endings', async () => {
    render(await records());
    const form = filing();
    const description = 'شرح حادثه در دو سطر\nو شرح خسارت وارده';
    form.set('description', description.replace('\n', '\r\n'));
    sent.mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT'));
    const held = await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
    form.set('description', description);
    form.set('claimIntent', 'retry');
    sent.mockResolvedValueOnce({ data: { ...receipt, description }, correlationId: 'filed' });
    await expect(submitClaimRecord(assetId, null, held, form)).rejects.toThrow('test redirect');
    expect(sent.mock.calls[0]?.[0].body).toEqual({ ...filingBody, description });
    expect(sent.mock.calls[1]?.[0]).toEqual(sent.mock.calls[0]?.[0]);
  });

  it('checks asset retirement again before filing and attachment', async () => {
    render(await records({ ctx: pageContext(manager), claimFocus: focus }));
    const claim = filing();
    const attach = new FormData(selectFirstOption(attachTitle));
    answer(200, [selected], [policy], 200, { ...files, assetStatus: 'DECOMMISSIONED' });
    for (const [anchor, form] of [
      [null, claim],
      [focus, attach],
    ] as const) {
      expect(await submitClaimRecord(assetId, anchor, IDLE_RECORD_FORM, form)).toMatchObject({
        kind: 'NOT_FOUND',
      });
    }
    expect(sent).not.toHaveBeenCalled();
  });

  it('checks claim status again before attaching a document', async () => {
    render(await records({ ctx: pageContext(manager), claimFocus: focus }));
    const attach = new FormData(selectFirstOption(attachTitle));
    answer(200, [{ ...selected, status: 'SETTLED' }], [policy], 200, files);
    expect(await submitClaimRecord(assetId, focus, IDLE_RECORD_FORM, attach)).toMatchObject({
      kind: 'NOT_FOUND',
    });
    expect(sent).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('refuses a stale, cancelled or out-of-scope policy at submission', async () => {
    render(await records());
    const form = filing();
    for (const candidate of [
      { ...policy, id: 'INS-OTHER' },
      { ...policy, assetId: 'AST-OTHER' },
      { ...policy, organizationId: 'ORG_2' },
      { ...policy, status: 'CANCELLED' },
    ]) {
      answer(200, [selected], [candidate], 200, files);
      await submitClaimRecord(assetId, null, IDLE_RECORD_FORM, form);
    }
    expect(sent).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });

  it.each([
    { organizationId: 'ORG_2' },
    { assetId: 'AST-OTHER' },
    { claimId: other.id },
    { documentId: 'DOC-OTHER' },
    { documentRemovedAt: null },
    { state: 'ATTACHED' },
  ])('holds a mismatched or inconsistent removal receipt %o', async (change) => {
    render(await records({ ctx: pageContext(manager), claimFocus: focus }));
    const form = new FormData(selectFirstOption(attachTitle));
    sent.mockResolvedValueOnce({ data: { ...removedReplay, ...change }, correlationId: 'invalid' });
    const result = await submitClaimRecord(assetId, focus, IDLE_RECORD_FORM, form);
    expect(result.kind).toBe('UNCONFIRMED');
    expect(sent).toHaveBeenCalledTimes(1);
    expect(redirect).not.toHaveBeenCalled();
  });

  it('holds an attachment if the owner echoes another document', async () => {
    render(await records({ ctx: pageContext(manager), claimFocus: focus }));
    const attach = new FormData(selectFirstOption(attachTitle));
    sent.mockResolvedValueOnce({
      data: { ...attachment, documentId: 'DOC-OTHER' },
      correlationId: 'mismatch',
    });
    const result = await submitClaimRecord(assetId, focus, IDLE_RECORD_FORM, attach);
    expect(result.kind).toBe('UNCONFIRMED');
    expect(sent).toHaveBeenCalledTimes(1);
    expect(redirect).not.toHaveBeenCalled();
  });

  it.each(['login', 'receipt'])('isolates a held filing on a new %s', async (change) => {
    const view = render(await records());
    const form = selectFirstOption(title);
    const ui = within(form);
    fillIncident(form);
    sent.mockRejectedValueOnce(new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT'));
    await act(async () => {
      fireEvent.click(ui.getByRole('button', { name: title }));
    });
    expect(sent.mock.calls[0]?.[0].body).toEqual(filingBody);
    view.rerender(await records());
    expect(screen.getByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' })).toBeVisible();
    const heldForm = new FormData(screen.getByRole<HTMLFormElement>('form', { name: title }));
    answer(200, [selected], [policy, secondPolicy], 200, files);
    view.rerender(
      await records({
        ctx: pageContext(manager),
        claimPolicy: policyHistoryAnchor(manager, assetId, secondPolicy.id),
      }),
    );
    const afterLink = new FormData(screen.getByRole<HTMLFormElement>('form', { name: title }));
    expect(screen.getByText(/ارسال دوباره فقط برای بیمه‌نامهٔ درخواست قبلی است/)).toBeVisible();
    expect(afterLink.get('selection')).toBe(policyHistoryAnchor(manager, assetId, policy.id));
    expect(afterLink.get('submission')).toBe(heldForm.get('submission'));
    expect(afterLink.get('claimIntent')).toBe('retry');
    expect(recordClaimFormValues(afterLink)).toEqual(recordClaimFormValues(heldForm));
    expect(sent).toHaveBeenCalledTimes(1);
    view.rerender(
      await records({
        ctx: pageContext(manager),
        claimFocus: focus,
        claimRetry: '33e955ed-7b08-46c9-839c-a0695b0d1db9',
      }),
    );
    expect(screen.getByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' })).toBeVisible();
    let query: Record<string, string> = {};
    if (change === 'login') {
      jest.mocked(currentSession).mockResolvedValue({ ...manager, csrfToken: 'next-login' });
    } else {
      const held = {
        kind: 'UNCONFIRMED' as const,
        submissionId: String(heldForm.get('submission')),
        correlationId: 'lost',
        values: recordClaimFormValues(heldForm),
      };
      sent.mockResolvedValueOnce({ data: receipt, correlationId: 'filed' });
      await expect(submitClaimRecord(assetId, null, held, heldForm)).rejects.toThrow(
        'test redirect',
      );
      query = refresh();
    }
    view.rerender(await records(query));
    expect(screen.queryByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' })).toBeNull();
    expect(view.container.innerHTML).not.toContain(filingBody.description);
    expect(sent).toHaveBeenCalledTimes(change === 'login' ? 1 : 2);
    expect(redirect).toHaveBeenCalledTimes(change === 'login' ? 0 : 1);
  });
});
