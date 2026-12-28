/** @jest-environment jsdom */

import { render, screen, within } from '@testing-library/react';

import { currentSession } from '@/server/current-session';
import { fetchDemandAggregation, fetchDemands, type DemandRecord } from '@/server/demands';
import { canPresent, presentationView } from '@/server/presentation-view';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';

import Insights from './page';

jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/demands', () => ({
  fetchDemandAggregation: jest.fn(),
  fetchDemands: jest.fn(),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    WEB_PROCUREMENT_DEMAND_ROLES: ['OPERATOR'],
    WEB_SESSION_SECRET: 't'.repeat(48),
  }),
}));
jest.mock('@/server/presentation-view', () => ({
  canPresent: jest.fn(),
  presentationView: jest.fn(),
}));
jest.mock('@/server/province', () => ({ provincePageEnabled: () => true }));

const path = '/procurement/insights';
const companyTitle = 'فیلتر روغن سازمان';
const sampleTitle = 'لاستیک نمونه';
const date = '2026-12-01T00:00:00.000Z';
const closes = '2026-12-02T00:00:00.000Z';
const organizationId = 'ORG-A';
const session: WebSession = {
  organizationId,
  subject: 'test-buyer',
  username: 'test-buyer',
  accessToken: actingAccessToken(organizationId),
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  accessTokenExpiresAt: 1_900_000_000,
  issuedAt: 1_890_000_000,
};
const demand: DemandRecord = {
  id: 'DMD_A',
  organizationId,
  productId: 'PRODUCT-A',
  quantity: 3,
  status: 'SUBMITTED',
  aggregationId: 'AGG_A',
  note: companyTitle,
  submittedAt: date,
  withdrawnAt: null,
  withdrawReason: null,
  version: 1,
};

function navigate(href: string): ReturnType<typeof Insights> {
  const { searchParams } = new URL(href, 'https://portal.test');
  return Insights({ searchParams: Promise.resolve(Object.fromEntries(searchParams)) });
}

function linkHref(link: HTMLElement): string {
  if (!(link instanceof HTMLAnchorElement)) throw new Error('Expected a navigation link');
  return link.href;
}

function mockSampleGroups(...counts: number[]): void {
  jest.mocked(presentationView).mockResolvedValue({
    asOf: date,
    offices: [],
    agenda: [],
    groups: counts.map((needs, index) => ({
      id: `sample-group-${index}`,
      product: `sample-product-${index}`,
      title: sampleTitle,
      submitted: date,
      status: 'OPEN',
      amount: 12,
      needs,
      threshold: 20,
      opened: date,
      closes,
      href: path,
    })),
  });
}

function registeredDemands(): string | null | undefined {
  return screen.getByText('نیاز ثبت‌شده').previousElementSibling?.textContent;
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(currentSession).mockResolvedValue(session);
  jest.mocked(canPresent).mockReturnValue(true);
  mockSampleGroups(5);
  jest
    .mocked(fetchDemands)
    .mockResolvedValue({ kind: 'UNAVAILABLE', status: 503, correlationId: 'test-read' });
});

it.each([
  { counts: [5], expected: '۵' },
  { counts: [5, 2], expected: '۷' },
  { counts: [], expected: '۰' },
])('totals registered needs across sample groups $counts', async ({ counts, expected }) => {
  mockSampleGroups(...counts);
  render(await navigate(path));

  expect(registeredDemands()).toBe(expected);
  expect(screen.queryAllByRole('article')).toHaveLength(counts.length);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(fetchDemands).not.toHaveBeenCalled();
});

it('withholds an inaccurate sample total if the sum exceeds safe integer precision', async () => {
  mockSampleGroups(Number.MAX_SAFE_INTEGER, 2);
  render(await navigate(path));

  expect(screen.getByRole('alert')).toHaveTextContent('اطلاعات خرید در دسترس نیست.');
  expect(screen.queryByText('نیاز ثبت‌شده')).not.toBeInTheDocument();
  expect(fetchDemands).not.toHaveBeenCalled();
});

it('keeps the company entry count and warning when its group cannot be loaded', async () => {
  const screenView = render(await navigate(path));
  const companyHref = linkHref(screen.getByRole('link', { name: 'خریدهای سازمان' }));
  jest.mocked(fetchDemands).mockResolvedValue({
    kind: 'OK',
    data: { items: [demand, { ...demand, id: 'DMD_B' }], nextCursor: null },
  });
  jest
    .mocked(fetchDemandAggregation)
    .mockResolvedValue({ kind: 'UNAVAILABLE', status: 503, correlationId: 'test-group' });

  screenView.rerender(await navigate(companyHref));

  expect(registeredDemands()).toBe('۲');
  expect(screen.getByRole('alert')).toHaveTextContent('بخشی از اطلاعات در گزارش نیست.');
  expect(screen.queryByRole('article')).not.toBeInTheDocument();
  expect(presentationView).toHaveBeenCalledTimes(1);
});

it.each([true, false])('retries company data with sample controls enabled = %s', async (shared) => {
  jest.mocked(canPresent).mockReturnValue(shared);
  const screenView = render(await navigate(path));
  if (shared) {
    expect(screen.getByRole('heading', { name: sampleTitle })).toBeVisible();
    expect(fetchDemands).not.toHaveBeenCalled();
    screenView.rerender(
      await navigate(linkHref(screen.getByRole('link', { name: 'خریدهای سازمان' }))),
    );
  } else {
    expect(screen.queryByRole('link', { name: 'خریدهای نمونه' })).not.toBeInTheDocument();
    expect(presentationView).not.toHaveBeenCalled();
  }

  const warning = screen.getByRole('alert');
  expect(warning).toHaveTextContent('اطلاعات خرید در دسترس نیست.');
  expect(screen.queryByText(sampleTitle)).not.toBeInTheDocument();
  const retryHref = linkHref(within(warning).getByRole('link', { name: 'تلاش دوباره' }));
  const retry = new URL(retryHref);
  expect(retry.pathname).toBe(path);
  expect(retry.searchParams.get('source')).toBe('company');
  expect(retry.searchParams.get('ctx')).toBeTruthy();

  jest
    .mocked(fetchDemands)
    .mockResolvedValue({ kind: 'OK', data: { items: [demand], nextCursor: null } });
  jest.mocked(fetchDemandAggregation).mockResolvedValue({
    kind: 'OK',
    data: {
      id: demand.aggregationId,
      organizationId,
      productId: demand.productId,
      status: 'OPEN',
      openedAt: date,
      closesAt: closes,
      totalQuantity: demand.quantity,
      demandCount: 1,
      extensionCount: 0,
      setting: { windowHours: 24, minQuantity: 1, shortfallPolicy: 'CLOSE', settingVersion: 1 },
      closedAt: null,
      cancelledAt: null,
      cancelReason: null,
      rfqId: null,
      version: 1,
    },
  });
  screenView.rerender(await navigate(retryHref));

  expect(fetchDemands).toHaveBeenCalledTimes(2);
  expect(fetchDemands).toHaveBeenLastCalledWith(session, { cursor: undefined });
  expect(presentationView).toHaveBeenCalledTimes(shared ? 1 : 0);
  expect(fetchDemandAggregation).toHaveBeenCalledWith(session, demand);
  expect(registeredDemands()).toBe('۱');
  expect(screen.getByRole('heading', { name: companyTitle })).toBeVisible();
  expect(screen.queryByText(sampleTitle)).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'تلاش دوباره' })).not.toBeInTheDocument();
});

it('keeps an unavailable sample report separate from the company retry', async () => {
  jest.mocked(presentationView).mockResolvedValue(null);
  render(await navigate(path));

  expect(screen.getByRole('alert')).toHaveTextContent('اطلاعات خرید در دسترس نیست.');
  expect(screen.queryByRole('link', { name: 'تلاش دوباره' })).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'خریدهای سازمان' })).toBeVisible();
  expect(fetchDemands).not.toHaveBeenCalled();
});

it('rechecks buyer access before reading either report on retry', async () => {
  const screenView = render(await navigate(path));
  screenView.rerender(
    await navigate(linkHref(screen.getByRole('link', { name: 'خریدهای سازمان' }))),
  );
  const retryHref = linkHref(screen.getByRole('link', { name: 'تلاش دوباره' }));

  jest.mocked(currentSession).mockResolvedValue({
    ...session,
    accessToken: actingAccessToken(organizationId, ['ORGANIZATION_ADMIN']),
  });
  jest.clearAllMocks();

  await expect(navigate(retryHref)).rejects.toMatchObject({
    digest: 'NEXT_HTTP_ERROR_FALLBACK;404',
  });
  expect(fetchDemands).not.toHaveBeenCalled();
  expect(fetchDemandAggregation).not.toHaveBeenCalled();
  expect(presentationView).not.toHaveBeenCalled();
});

it.each([true, false])(
  'rejects a company retry after switching organizations, even with sample controls = %s',
  async (shared) => {
    jest.mocked(canPresent).mockReturnValue(false);
    render(await navigate(path));
    const retryHref = linkHref(screen.getByRole('link', { name: 'تلاش دوباره' }));

    jest.mocked(currentSession).mockResolvedValue({
      ...session,
      organizationId: 'ORG-B',
      accessToken: actingAccessToken('ORG-B', ['OPERATOR', 'ORGANIZATION_ADMIN']),
    });
    jest.mocked(canPresent).mockReturnValue(shared);
    jest.clearAllMocks();

    await expect(navigate(retryHref)).rejects.toMatchObject({
      digest: 'NEXT_HTTP_ERROR_FALLBACK;404',
    });
    expect(fetchDemands).not.toHaveBeenCalled();
    expect(fetchDemandAggregation).not.toHaveBeenCalled();
    expect(presentationView).not.toHaveBeenCalled();
  },
);

it('keeps company data unavailable when the retry returns another organization’s demand', async () => {
  jest.mocked(canPresent).mockReturnValue(false);
  const screenView = render(await navigate(path));
  const retryHref = linkHref(screen.getByRole('link', { name: 'تلاش دوباره' }));
  jest.mocked(fetchDemands).mockResolvedValue({
    kind: 'OK',
    data: { items: [{ ...demand, organizationId: 'ORG-B' }], nextCursor: null },
  });

  screenView.rerender(await navigate(retryHref));

  expect(screen.getByRole('alert')).toHaveTextContent('اطلاعات خرید در دسترس نیست.');
  expect(screen.queryByText(companyTitle)).not.toBeInTheDocument();
  expect(fetchDemandAggregation).not.toHaveBeenCalled();
});
