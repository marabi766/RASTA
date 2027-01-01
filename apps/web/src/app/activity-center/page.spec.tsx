import { createHash } from 'node:crypto';
import { fireEvent, render, screen } from '@testing-library/react';

import AssetDossierPage from '@/app/assets/[id]/page';
import CalendarPage from '@/app/calendar/page';
import InventoryPage from '@/app/inventory/page';
import OrderPage from '@/app/orders/[id]/page';
import DiscoveryPage from '@/app/procurement/discovery/page';
import ReturnPage from '@/app/returns/[id]/page';
import RewardsPage from '@/app/rewards/page';
import RewardRulesPage from '@/app/rewards/rules/page';
import SupplierPage from '@/app/suppliers/[id]/page';
import WalletPage from '@/app/wallet/page';
import { currentSession } from '@/server/current-session';
import {
  callGateway,
  callGatewayWrite,
  GatewayOutcomeUnknownError,
  GatewayRequestError,
} from '@/server/gateway';
import { personalInbox } from '@/server/notifications';
import { pageContext } from '@/server/page-context';
import { registrationAgenda } from '@/server/province-overview';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { useUnresolvedStore } from '@/server/unresolved-request';
import { memoryUnresolvedStore } from '@/server/unresolved-request-store';
import { actingAccessToken } from '@/test/session-token';

import { markNotificationRead } from './actions';
import { Center } from './Center';
import ActivityPage from './page';

jest.mock('@/app/PortalSidebar', () => ({
  ...jest.requireActual('@/app/PortalSidebar'),
  PortalSidebar: () => null,
}));
let mockPartsEnabled = true;
let mockInventoryEnabled = true;
let mockWarehouseReaders: string[] = [];
let mockSuppliersEnabled = true;
let mockAssetsEnabled = true;
let mockInsuranceEnabled = true;
let mockRewardsEnabled = true;
let mockWalletEnabled = true;
jest.mock('@/server/province', () => {
  const actual = jest.requireActual<typeof import('@/server/province')>('@/server/province');
  return {
    ...actual,
    moduleEnabled: (required: Parameters<typeof actual.moduleEnabled>[0]) => {
      if (required === 'rewards') return mockRewardsEnabled;
      return required === 'insurance' ? mockInsuranceEnabled : actual.moduleEnabled(required);
    },
    provincePageEnabled: (href: string) => {
      if (href === '/assets') return mockAssetsEnabled;
      if (href === '/inventory') return mockInventoryEnabled;
      if (href === '/suppliers') return mockSuppliersEnabled;
      if (href === '/wallet') return mockWalletEnabled;
      if (href.startsWith('/rewards?')) return true;
      if (href === '/orders' || href === '/returns') return mockPartsEnabled;
      return actual.provincePageEnabled(href);
    },
  };
});
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/lib/format/jalali-input', () => ({
  ...jest.requireActual('@/lib/format/jalali-input'),
  currentJalaliDate: () => [1404, 2, 1],
}));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/notifications', () => {
  const actual =
    jest.requireActual<typeof import('@/server/notifications')>('@/server/notifications');
  return { ...actual, personalInbox: jest.fn(actual.personalInbox) };
});
jest.mock('@/server/province-overview', () => ({ registrationAgenda: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'https://gateway.test',
    WEB_SESSION_SECRET: 't'.repeat(48),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
    WEB_INVENTORY_ROLES: [],
    WEB_INVENTORY_READER_ROLES: mockWarehouseReaders,
    WEB_PROJECT_ROLES: [],
    WEB_PROJECT_READER_ROLES: [],
    WEB_CONTRACT_READER_ROLES: [],
    WEB_PROCUREMENT_DEMAND_ROLES: [],
    WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES: [],
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: ['ORGANIZATION_ADMIN'],
    WEB_PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
  }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn(), refresh: jest.fn() }),
  notFound: () => {
    throw new Error('not found');
  },
  redirect: (url: string) => {
    throw new Error(url);
  },
}));

const organizations = ['ORG-TEST-A', 'ORG-TEST-B'];
const session: WebSession = {
  subject: 'test-reader',
  username: 'test-reader',
  organizationId: 'ORG-TEST-B',
  accessToken: actingAccessToken('ORG-TEST-A', [], {
    org_ids: organizations,
    org_roles: organizations.map((id) => id + ':OPERATOR'),
  }),
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  accessTokenExpiresAt: 2000000000,
  issuedAt: 1900000000,
};
const unread = {
  id: 'NTF_old',
  state: 'UNREAD',
  title: 'اعلان قدیمی',
  body: 'پیام آزمایشی',
  severity: 'INFO',
  createdAt: '2024-03-20T08:00:00Z',
};
const read = Array.from({ length: 100 }, (_, index) => ({
  ...unread,
  id: 'NTF_read_' + index,
  state: 'READ',
  title: 'اعلان تازه ' + index,
  createdAt: '2024-03-21T08:00:00Z',
}));
const gateway = jest.mocked(callGateway);
const write = jest.mocked(callGatewayWrite);
const current = jest.mocked(currentSession);
const orderId = 'ORD_' + '0'.repeat(26);
const orderNotice = {
  ...unread,
  subjectType: 'Order',
  subjectId: orderId,
  actionPath: '/orders/' + orderId,
};
const openOrder = 'مشاهدهٔ سفارش';
const openReturn = 'مشاهدهٔ درخواست بازگشت';
const returnId = 'RET_' + '0'.repeat(26);
const otherReturnId = 'RET_' + '1'.repeat(26);

function returnNotice(subjectId: string): typeof unread & {
  subjectType: string;
  subjectId: string;
  actionPath: string;
} {
  return {
    ...unread,
    subjectType: 'ReturnRequest',
    subjectId,
    actionPath: '/returns/' + subjectId,
  };
}

function orderSession(...roles: string[]): WebSession {
  return {
    ...session,
    accessToken: actingAccessToken('ORG-TEST-A', [], {
      org_ids: organizations,
      org_roles: ['ORG-TEST-A:PROCUREMENT_USER', ...roles.map((role) => 'ORG-TEST-B:' + role)],
    }),
  };
}

function deliverNotices(...items: Record<string, unknown>[]): void {
  gateway.mockResolvedValueOnce({
    correlationId: 'test',
    data: { items, hasMore: false, nextCursor: null },
  });
}

function deliverOrderNotice(fields: Record<string, unknown> = {}): void {
  deliverNotices({ ...orderNotice, ...fields });
}

async function inboxPage(
  params: Record<string, string | string[]> = {},
): Promise<React.JSX.Element> {
  const page = await ActivityPage({ searchParams: Promise.resolve(params) });
  expect(page.type).toBe(Center);
  return Center(page.props);
}

function inboxQuery(name: string): Record<string, string> {
  const href = screen.getByRole<HTMLAnchorElement>('link', { name }).href;
  const url = new URL(href);
  expect(url.pathname).toBe('/activity-center');
  return Object.fromEntries(url.searchParams);
}

async function calendarPage(params: Record<string, string | string[]>): Promise<React.JSX.Element> {
  const page = await CalendarPage({ searchParams: Promise.resolve(params) });
  expect(page.type).toBe(Center);
  return Center(page.props);
}

function calendarQuery(name: string): Record<string, string> {
  const url = new URL(screen.getByRole<HTMLAnchorElement>('link', { name }).href);
  expect(url.pathname).toBe('/calendar');
  return Object.fromEntries(url.searchParams);
}

beforeEach(() => {
  jest.clearAllMocks();
  gateway.mockReset();
  mockPartsEnabled = true;
  mockInventoryEnabled = true;
  mockWarehouseReaders = [];
  mockSuppliersEnabled = true;
  mockAssetsEnabled = true;
  mockInsuranceEnabled = true;
  mockRewardsEnabled = true;
  mockWalletEnabled = true;
  current.mockResolvedValue(session);
  gateway.mockImplementation(async ({ path }) => {
    const params = new URL(path, 'https://gateway.test').searchParams;
    const state = params.get('state');
    const matches = [...read, unread].filter((item) => !state || item.state === state);
    const items = matches.slice(0, Number(params.get('limit')));
    const hasMore = matches.length > items.length;
    return {
      correlationId: 'test',
      data: { items, hasMore, nextCursor: hasMore ? 'opaque' : null },
    };
  });
});

const openRewards = 'مشاهدهٔ پاداش‌ها';
const rewardNotice = {
  ...unread,
  ruleKey: 'reward.granted',
  subjectType: 'Reward',
  subjectId: 'ab'.repeat(32),
  actionPath: '/rewards',
};
const levelNotice = {
  ...rewardNotice,
  ruleKey: 'reward.level-changed',
  subjectType: 'RewardBalance',
};
const member = { organizationId: 'ORG-TEST-B', userId: 'USR-TEST' };

function rewardSession(roles = ['OPERATOR'], actor = member.userId): WebSession {
  return {
    ...session,
    accessToken: actingAccessToken('ORG-TEST-A', [], {
      org_ids: organizations,
      org_roles: ['ORG-TEST-A:OPERATOR', ...roles.map((role) => 'ORG-TEST-B:' + role)],
      rasta_uid: actor,
    }),
  };
}

it.each([rewardNotice, levelNotice])(
  'opens $ruleKey only for the notified owner',
  async (notice) => {
    const owner = rewardSession();
    current.mockResolvedValue(owner);
    mockInsuranceEnabled = false;
    deliverNotices(notice);
    const view = render(await inboxPage());
    const link = screen.getByRole<HTMLAnchorElement>('link', { name: openRewards });
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    const url = new URL(link.href);
    expect(url.pathname).toBe('/rewards');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ctx: pageContext(owner),
      noticeOwner: expect.stringMatching(/^[\w-]{43}$/),
    });
    expect(view.container.innerHTML).not.toContain(notice.subjectId);
    expect(link.href).not.toMatch(/ORG-TEST|USR-TEST|test-reader|NTF_/);
    const follow = (): ReturnType<typeof RewardsPage> =>
      RewardsPage({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) });
    const empty = { ...member, asOf: unread.createdAt, status: 'NO_RULE', rule: null };
    gateway.mockImplementation(async ({ path }) => {
      switch (path) {
        case '/v1/rewards/me':
          return {
            correlationId: 'points',
            data: {
              balance: { ...member, totalPoints: 1234, lifetimeCreditMinor: '990001' },
              rewards: [],
            },
          };
        case '/v1/rewards/me/participation':
          return {
            correlationId: 'participation',
            data: {
              ...empty,
              spendable: false,
              score: null,
              window: null,
              breakdown: [],
              recentFacts: [],
            },
          };
        case '/v1/rewards/me/recognition':
          return {
            correlationId: 'level',
            data: { ...empty, basis: null, level: null, badges: [] },
          };
        default:
          throw new Error('unexpected gateway path');
      }
    });
    view.rerender(await follow());
    expect(screen.getByText('۱٬۲۳۴')).toBeVisible();
    expect(view.container.innerHTML).not.toMatch(
      /990001|۹۹۰٬۰۰۱|lifetimeCreditMinor|USR-TEST|ORG-TEST/,
    );
    for (const [request] of gateway.mock.calls) {
      expect(request.method ?? 'GET').toBe('GET');
      expect(credentialHeaders(request.credential)['x-organization-id']).toBe(
        member.organizationId,
      );
    }
    gateway.mockClear();
    current.mockResolvedValue({ ...owner, organizationId: 'ORG-TEST-A' });
    await expect(follow()).rejects.toThrow('not found');
    current.mockResolvedValue(rewardSession(['OPERATOR'], 'USR-OTHER'));
    await expect(follow()).rejects.toThrow('not found');
    current.mockResolvedValue(owner);
    mockRewardsEnabled = false;
    await expect(follow()).rejects.toThrow('not found');
    mockRewardsEnabled = true;
    url.searchParams.delete('ctx');
    await expect(follow()).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  },
);

it.each([
  { ...rewardNotice, subjectType: levelNotice.subjectType },
  { ...levelNotice, subjectType: rewardNotice.subjectType },
  { ...rewardNotice, subjectId: member.userId },
  { ...levelNotice, subjectId: null },
  { ...rewardNotice, actionPath: '/rewards?history=purchases' },
  { ...levelNotice, actionPath: 'https://external.test/rewards' },
  { ...orderNotice, ruleKey: rewardNotice.ruleKey },
])('keeps invalid reward notice %# readable without a destination', async (notice) => {
  current.mockResolvedValue(rewardSession(['OPERATOR', 'PROCUREMENT_USER']));
  deliverNotices(notice);
  render(await inboxPage());
  expect(screen.queryByRole('link', { name: openRewards })).toBeNull();
  expect(screen.queryByRole('link', { name: openOrder })).toBeNull();
  expect(screen.getByRole('button', { name: /علامت‌گذاری/ })).toBeVisible();
});

it.each([
  ['disabled rewards', rewardSession(), false],
  ['reader in another organization only', rewardSession(['SUPPLIER']), true],
  ['auditor with a reader role', rewardSession(['OPERATOR', 'AUDITOR']), true],
  ['missing actor', session, true],
] as const)('hides both reward links for %s', async (_label, viewer, enabled) => {
  current.mockResolvedValue(viewer);
  mockRewardsEnabled = enabled;
  deliverNotices(rewardNotice, { ...levelNotice, id: 'NTF_level' });
  render(await inboxPage());
  expect(screen.getAllByText(unread.title)).toHaveLength(2);
  expect(screen.queryByRole('link', { name: openRewards })).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(1);
});

describe('reward rule change receipts', () => {
  const openRules = 'مشاهدهٔ قواعد پاداش';
  const ruleId = 'RWR_' + '0'.repeat(26);
  function receiptDigest(id: string): string {
    return createHash('sha256')
      .update([member.organizationId, id, member.userId].join('|'))
      .digest('hex');
  }

  const receipt = {
    ...unread,
    title: 'رسید تغییر قاعدهٔ پاداش',
    body: 'پیش‌نویس قاعدهٔ پاداش خرید ثبت شد و غیرفعال است.',
    ruleKey: 'reward.rule-changed',
    subjectType: 'RewardRule',
    subjectId: receiptDigest(ruleId),
    actionPath: '/rewards/rules',
  };
  const receipts = [
    receipt,
    {
      ...receipt,
      id: 'NTF_participation',
      title: 'رسید ثبت قاعدهٔ مشارکت',
      body: 'نسخهٔ جدید قاعدهٔ امتیاز مشارکت ثبت شد.',
      ruleKey: 'reward.participation-rule-changed',
      subjectType: 'ParticipationRule',
      subjectId: receiptDigest('PRL_' + '1'.repeat(26)),
    },
    {
      ...receipt,
      id: 'NTF_recognition',
      title: 'رسید ثبت قاعدهٔ سطح و نشان‌ها',
      body: 'نسخهٔ جدید قاعدهٔ سطح و نشان‌ها ثبت شد.',
      ruleKey: 'reward.recognition-rule-changed',
      subjectType: 'RecognitionRule',
      subjectId: receiptDigest('RCR_' + '2'.repeat(26)),
    },
  ];

  function ruleSession(system: boolean, actor = member.userId): WebSession {
    return {
      ...session,
      accessToken: actingAccessToken('ORG-TEST-A', [], {
        org_ids: organizations,
        org_roles: ['ORG-TEST-A:ORGANIZATION_ADMIN', 'ORG-TEST-B:OPERATOR'],
        realm_access: { roles: system ? ['SYSTEM_ADMIN'] : [] },
        rasta_uid: actor,
      }),
    };
  }

  const owner = ruleSession(true);

  it.each(receipts)('opens $ruleKey and rechecks access on arrival', async (notice) => {
    current.mockResolvedValue(owner);
    deliverNotices(notice);
    const view = render(await inboxPage());
    const { id, title, body } = notice;
    await expect(jest.mocked(personalInbox).mock.results[0]?.value).resolves.toEqual({
      items: [{ ...unread, id, title, body, rewardRules: true }],
      hasMore: false,
    });
    const link = screen.getByRole<HTMLAnchorElement>('link', { name: openRules });
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    const url = new URL(link.href);
    expect(url.pathname + url.hash).toBe('/rewards/rules');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ctx: pageContext(owner),
      noticeOwner: expect.stringMatching(/^[\w-]{43}$/),
    });
    expect(view.container.innerHTML).not.toContain(notice.subjectId);
    expect(link.href).not.toMatch(/ORG-TEST|USR-TEST|test-reader|NTF_|RWR_|PRL_|RCR_/);
    expect(screen.queryByRole('link', { name: openRewards })).toBeNull();
    expect(gateway).toHaveBeenCalledTimes(1);
    const follow = (): ReturnType<typeof RewardRulesPage> =>
      RewardRulesPage({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) });
    const rule = {
      id: ruleId,
      organizationId: member.organizationId,
      triggerEvent: 'ORDER_COMPLETED',
      status: 'INACTIVE',
      points: 37,
      validFrom: unread.createdAt,
      validTo: null,
      periodType: null,
      periodCap: null,
    };
    gateway.mockImplementation(async ({ path }) => ({
      correlationId: 'rules',
      data: { items: path === '/v1/rewards/rules' ? [rule] : [] },
    }));
    view.rerender(await follow());
    expect(screen.getByRole('heading', { name: 'قواعد پاداش و مشارکت' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'تکمیل سفارش' })).toBeVisible();
    expect(view.container.innerHTML).not.toContain(ruleId);
    for (const [request] of gateway.mock.calls) {
      expect(request.method ?? 'GET').toBe('GET');
      expect(credentialHeaders(request.credential)['x-organization-id']).toBe(
        member.organizationId,
      );
    }

    gateway.mockClear();
    current.mockResolvedValue(ruleSession(false));
    await expect(follow()).rejects.toThrow('not found');
    current.mockResolvedValue(owner);
    mockRewardsEnabled = false;
    await expect(follow()).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
    mockRewardsEnabled = true;
    for (const changed of [
      { ...owner, organizationId: 'ORG-TEST-A' },
      ruleSession(true, 'USR-OTHER'),
      { ...owner, subject: 'other-reader' },
    ]) {
      current.mockResolvedValue(changed);
      await expect(follow()).rejects.toThrow('not found');
      expect(gateway).not.toHaveBeenCalled();
    }
    current.mockResolvedValue(owner);
    url.searchParams.set('noticeOwner', 'a'.repeat(43));
    await expect(follow()).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps each destination on its own receipt in a mixed inbox', async () => {
    current.mockResolvedValue(owner);
    const grant = { ...rewardNotice, id: 'NTF_grant', title: 'رسید پاداش' };
    const altered = {
      ...receipt,
      id: 'NTF_altered',
      title: 'رسید دیگر',
      actionPath: '/rewards/rules?ctx=foreign',
    };
    deliverNotices(grant, altered, receipt);
    render(await inboxPage());
    expect(screen.getByText(altered.title)).toBeVisible();
    expect(screen.getByRole('link', { name: openRules }).closest('article')).toHaveTextContent(
      receipt.title,
    );
    expect(screen.getByRole('link', { name: openRewards }).closest('article')).toHaveTextContent(
      grant.title,
    );
  });

  it.each([
    ['disabled rewards', owner, false],
    ['rule access only in another organization', ruleSession(false), true],
    ['auditor with a reader role', rewardSession(['ORGANIZATION_ADMIN', 'AUDITOR']), true],
    ['tenant-only system role', rewardSession(['OPERATOR', 'SYSTEM_ADMIN']), true],
    ['missing actor', orderSession('ORGANIZATION_ADMIN'), true],
  ] as const)(
    'keeps the receipt readable without a link for %s',
    async (_label, viewer, enabled) => {
      current.mockResolvedValue(viewer);
      mockRewardsEnabled = enabled;
      deliverNotices(...receipts);
      render(await inboxPage());
      for (const notice of receipts) expect(screen.getByText(notice.body)).toBeVisible();
      expect(screen.queryByRole('link', { name: openRules })).toBeNull();
      expect(screen.queryByRole('link', { name: openRewards })).toBeNull();
      expect(gateway).toHaveBeenCalledTimes(1);
    },
  );

  const alteredReceipts = receipts.flatMap((notice) => [
    ...receipts
      .filter(({ subjectType }) => subjectType !== notice.subjectType)
      .map(({ subjectType }) => ({ ...notice, subjectType })),
    { ...notice, ruleKey: 'reward.granted' },
    { ...notice, subjectType: 'Reward' },
    { ...notice, subjectId: ruleId },
    { ...notice, subjectId: 'a'.repeat(63) },
    { ...notice, subjectId: 'A'.repeat(64) },
    { ...notice, subjectId: 'z'.repeat(64) },
    { ...notice, actionPath: null },
    { ...notice, actionPath: '/rewards' },
    { ...notice, actionPath: '/rewards/rules?trigger=ORDER_COMPLETED' },
    { ...notice, actionPath: '/rewards/rules#rules' },
    { ...notice, actionPath: 'https://external.test/rewards/rules' },
    { ...orderNotice, ruleKey: notice.ruleKey },
  ]);
  it.each([
    ...alteredReceipts,
    { ...receipt, ruleKey: 'reward.unknown', subjectType: undefined },
    { ...orderNotice, ruleKey: 'reward.unknown' },
  ])('does not navigate on altered rule receipt %#', async (notice) => {
    current.mockResolvedValue(owner);
    deliverNotices(notice);
    render(await inboxPage());
    expect(screen.getByText(notice.body)).toBeVisible();
    expect(screen.queryByRole('link', { name: openRules })).toBeNull();
    expect(screen.queryByRole('link', { name: openRewards })).toBeNull();
    expect(screen.queryByRole('link', { name: openOrder })).toBeNull();
    expect(screen.getByRole('button', { name: /علامت‌گذاری/ })).toBeVisible();
    expect(write).not.toHaveBeenCalled();
  });
});

describe('simulated payment notices', () => {
  const openHistory = 'مشاهدهٔ سوابق پرداخت‌های شبیه‌سازی‌شده';
  const digestNotice = {
    ...unread,
    ruleKey: 'payment.authorized',
    subjectType: 'PaymentIntent',
    subjectId: 'cd'.repeat(32),
    actionPath: '/wallet',
  };
  const intentNotice = {
    ...digestNotice,
    ruleKey: 'payment.failed',
    subjectId: 'PAY_01JBY5QPC4H7C82R59HFN2KJD0',
  };

  function paymentSession(roles = ['ORGANIZATION_ADMIN'], actor = member.userId): WebSession {
    return {
      ...session,
      accessToken: actingAccessToken('ORG-TEST-A', [], {
        org_ids: organizations,
        org_roles: ['ORG-TEST-A:ORGANIZATION_ADMIN', ...roles.map((role) => 'ORG-TEST-B:' + role)],
        rasta_uid: actor,
      }),
    };
  }

  const owner = paymentSession();
  const economicNavigation = process.env.WEB_ECONOMIC_NAV_AVAILABLE;
  beforeEach(() => {
    process.env.WEB_ECONOMIC_NAV_AVAILABLE = 'true';
    current.mockResolvedValue(owner);
  });
  afterEach(() => {
    if (economicNavigation === undefined) delete process.env.WEB_ECONOMIC_NAV_AVAILABLE;
    else process.env.WEB_ECONOMIC_NAV_AVAILABLE = economicNavigation;
  });

  it('keeps every eligible subject private and opens the same history from the calendar', async () => {
    const notices = [
      digestNotice,
      { ...digestNotice, ruleKey: 'payment.completed' },
      intentNotice,
      ...[
        'payment.capture-unreconciled',
        'payment.refund-unreconciled',
        'payment.refunded',
        'payment.refund-failed',
        'payment.reconciliation-escalated',
        'payment.reconciliation-resolved',
      ].map((ruleKey) => ({ ...intentNotice, ruleKey })),
    ].map((notice, index) => ({ ...notice, id: 'NTF_payment_' + index }));
    deliverNotices(...notices);
    const view = render(await calendarPage({ ctx: pageContext(owner), date: '1403-01-01' }));
    await expect(jest.mocked(personalInbox).mock.results[0]?.value).resolves.toEqual({
      items: notices.map(({ id }) => ({ ...unread, id, paymentHistory: true })),
      hasMore: false,
    });
    const links = screen.getAllByRole<HTMLAnchorElement>('link', { name: openHistory });
    expect(links).toHaveLength(notices.length);
    expect(new Set(links.map((link) => link.href)).size).toBe(1);
    for (const { subjectId } of notices) expect(view.container.innerHTML).not.toContain(subjectId);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it('opens only the owner’s unfiltered history and rejects a foreign session before reads', async () => {
    deliverNotices(digestNotice);
    const view = render(await inboxPage());
    const link = screen.getByRole<HTMLAnchorElement>('link', { name: openHistory });
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    const url = new URL(link.href);
    expect(url.pathname + url.hash).toBe('/wallet#payment-history');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ctx: pageContext(owner),
      noticeOwner: expect.stringMatching(/^[\w-]{43}$/),
    });
    expect(link.href).not.toMatch(/ORG-TEST|USR-TEST|test-reader|NTF_/);
    expect(view.container.innerHTML).not.toContain(digestNotice.subjectId);
    expect(gateway).toHaveBeenCalledTimes(1);
    const follow = (): ReturnType<typeof WalletPage> =>
      WalletPage({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) });
    const responses = new Map<string, unknown>([
      [
        '/v1/wallets/me',
        {
          id: 'WLT-B',
          organizationId: member.organizationId,
          currency: 'IRR',
          status: 'ACTIVE',
          ledgerBalanceMinor: '0',
          pendingBalanceMinor: '0',
          availableBalanceMinor: '0',
          createdAt: unread.createdAt,
          updatedAt: unread.createdAt,
        },
      ],
      ['/v1/wallets/WLT-B/holds', { items: [] }],
      ['/v1/wallets/provider', { provider: 'mock', simulated: true }],
      ['/v1/transactions', { items: [], nextCursor: null, hasMore: false }],
      ['/v1/payment-intents', { items: [] }],
    ]);
    gateway.mockImplementation(async ({ path }) => {
      const data = responses.get(new URL(path, 'https://gateway.test').pathname);
      if (!data) throw new Error('unexpected gateway path');
      return { correlationId: 'test', data };
    });
    useUnresolvedStore(memoryUnresolvedStore());
    try {
      view.rerender(await follow());
    } finally {
      useUnresolvedStore();
    }
    expect(document.getElementById('payment-history')).toHaveTextContent(
      'سوابق افزایش موجودی و بازپرداخت',
    );
    expect(
      gateway.mock.calls
        .map(([request]) => request.path)
        .filter((path) => path.startsWith('/v1/payment-intents')),
    ).toEqual(['/v1/payment-intents?limit=11']);
    for (const [request] of gateway.mock.calls) {
      expect(request.method ?? 'GET').toBe('GET');
      expect(credentialHeaders(request.credential)['x-organization-id']).toBe(
        member.organizationId,
      );
    }
    gateway.mockClear();
    for (const foreign of [
      { ...owner, organizationId: 'ORG-TEST-A' },
      paymentSession(undefined, 'USR-OTHER'),
      { ...owner, subject: 'other-reader' },
      orderSession('ORGANIZATION_ADMIN'),
    ]) {
      current.mockResolvedValue(foreign);
      await expect(follow()).rejects.toThrow('not found');
    }
    current.mockResolvedValue(null);
    await expect(follow()).rejects.toThrow('/login?returnTo=/wallet');
    current.mockResolvedValue(owner);
    url.searchParams.delete('ctx');
    await expect(follow()).rejects.toThrow('not found');
    url.searchParams.set('ctx', pageContext(owner));
    url.searchParams.set('noticeOwner', 'a'.repeat(43));
    await expect(follow()).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ['disabled finance', owner, false, true],
    ['hidden economic navigation', owner, true, false],
    ['financial reader only in the other organization', paymentSession(['OPERATOR']), true, true],
    ['auditor with a reader role', paymentSession(['ORGANIZATION_ADMIN', 'AUDITOR']), true, true],
    ['missing actor', orderSession('ORGANIZATION_ADMIN'), true, true],
  ] as const)(
    'leaves the notice readable without a link for %s',
    async (_label, viewer, enabled, navigationVisible) => {
      current.mockResolvedValue(viewer);
      mockWalletEnabled = enabled;
      process.env.WEB_ECONOMIC_NAV_AVAILABLE = String(navigationVisible);
      deliverNotices(digestNotice, { ...intentNotice, id: 'NTF_failed' });
      render(await inboxPage());
      expect(screen.getAllByText(unread.title)).toHaveLength(2);
      expect(screen.queryByRole('link', { name: openHistory })).toBeNull();
      expect(gateway).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();
    },
  );

  it('links only the eligible read notice in a mixed inbox', async () => {
    const title = 'اعلان پرداخت خوانده‌شده';
    const subjectId = 'PAY-TEST';
    deliverNotices(
      { ...digestNotice, subjectId },
      { ...intentNotice, id: 'NTF_valid', state: 'READ', title, subjectId },
      { ...unread, id: 'NTF_unrelated' },
    );
    const view = render(await inboxPage());
    const link = screen.getByRole('link', { name: openHistory });
    expect(link.closest('article')).toHaveTextContent(title);
    expect(view.container.innerHTML).not.toContain(subjectId);
    expect(screen.getAllByRole('button', { name: /علامت‌گذاری/ })).toHaveLength(2);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps malformed and unrelated payment destinations inert without losing read actions', async () => {
    current.mockResolvedValue(paymentSession(['ORGANIZATION_ADMIN', 'PROCUREMENT_USER']));
    const invalid = [
      { subjectId: intentNotice.subjectId },
      { ruleKey: 'payment.completed', subjectId: digestNotice.subjectId.toUpperCase() },
      { subjectId: digestNotice.subjectId.slice(1) },
      { subjectId: null },
      { ruleKey: 'payment.failed' },
      { ...intentNotice, subjectId: 'PAY_../other' },
      { subjectType: 'Payment' },
      { ruleKey: 'payment.unrecognized' },
      { ruleKey: undefined },
      { actionPath: '/wallet?paymentId=PAY-A' },
      { actionPath: '/wallet#payment-history' },
      { actionPath: 'https://external.test/wallet' },
      orderNotice,
    ].map((fields, index) => ({
      ...digestNotice,
      ...fields,
      paymentHistory: true,
      id: 'NTF_bad_' + index,
    }));
    deliverNotices(...invalid);
    render(await inboxPage());
    fireEvent.click(screen.getByRole('button', { name: 'نمایش بیشتر' }));
    await expect(jest.mocked(personalInbox).mock.results[0]?.value).resolves.toEqual({
      items: invalid.map(({ id }) => ({ ...unread, id })),
      hasMore: false,
    });
    expect(screen.queryByRole('link', { name: openHistory })).toBeNull();
    expect(screen.queryByRole('link', { name: openOrder })).toBeNull();
    expect(screen.getAllByRole('button', { name: /علامت‌گذاری/ })).toHaveLength(invalid.length);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });
});

function supplierSession(roles: string[], claims: Record<string, unknown> = {}): WebSession {
  return {
    ...session,
    accessToken: actingAccessToken('ORG-TEST-A', [], {
      org_ids: organizations,
      org_roles: ['ORG-TEST-A:SUPPLIER', ...roles.map((role) => 'ORG-TEST-B:' + role)],
      rasta_uid: member.userId,
      ...claims,
    }),
  };
}

describe('shipment dispatch notices', () => {
  const notice = {
    ...unread,
    ruleKey: 'shipment.dispatched',
    subjectType: 'Shipment',
    subjectId: 'SHP_' + '1'.repeat(26),
    actionPath: null,
  };
  const name = 'مشاهدهٔ محموله‌های ورودی';
  const owner = supplierSession(['OPERATOR']);
  const readers = process.env.INVENTORY_CONSIGNEE_READER_ROLES;

  beforeEach(() => {
    process.env.INVENTORY_CONSIGNEE_READER_ROLES = 'OPERATOR';
    mockWarehouseReaders = ['FLEET_MANAGER'];
    current.mockResolvedValue(owner);
  });

  afterEach(() => {
    if (readers === undefined) delete process.env.INVENTORY_CONSIGNEE_READER_ROLES;
    else process.env.INVENTORY_CONSIGNEE_READER_ROLES = readers;
  });

  function follow(url: URL): ReturnType<typeof InventoryPage> {
    return InventoryPage({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) });
  }

  it('opens the incoming queue without selecting or receiving either sender’s shipment', async () => {
    const shipments = ['ORG-SENDER-A', 'ORG-SENDER-C'].map((organizationId) => ({
      organizationId,
      id: notice.subjectId,
      consigneeOrganizationId: member.organizationId,
      originWarehouseId: 'WH_' + '2'.repeat(26),
      status: 'DISPATCHED',
      createdAt: unread.createdAt,
      dispatchedAt: unread.createdAt,
      deliveredAt: null,
      version: 2,
    }));
    // The service deduplicates per sender. The inbox only exposes distinct notice IDs.
    const ids = shipments.map((_, index) => 'NTF_dispatch_' + index);
    deliverNotices(...ids.map((id) => ({ ...notice, id })), unread);
    const view = render(await inboxPage());
    await expect(jest.mocked(personalInbox).mock.results[0]?.value).resolves.toEqual({
      items: [...ids.map((id) => ({ ...unread, id, incomingShipments: true })), unread],
      hasMore: false,
    });
    const links = screen.getAllByRole<HTMLAnchorElement>('link', { name });
    expect(links).toHaveLength(2);
    expect(links[0]?.href).toBe(links[1]?.href);
    expect(view.container.innerHTML).not.toContain(notice.subjectId);
    expect(gateway).toHaveBeenCalledTimes(1);
    for (const link of links) {
      expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
      const url = new URL(link.href);
      expect(url.origin).toBe(window.location.origin);
      expect(url.pathname).toBe('/inventory');
      expect(url.hash).toBe('#shipments');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        side: 'consignee',
        ctx: pageContext(owner),
        noticeOwner: expect.stringMatching(/^[\w-]{43}$/),
      });
      gateway.mockResolvedValueOnce({
        correlationId: 'test',
        data: { items: shipments, hasMore: false, nextCursor: null },
      });
      view.rerender(await follow(url));
      expect(view.container.querySelector(url.hash)).toHaveTextContent('محموله‌ها');
      expect(screen.getByRole('link', { name: 'ورودی', current: 'page' })).toBeInTheDocument();
      expect(screen.getAllByText(notice.subjectId)).toHaveLength(2);
    }
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
      '/v1/notifications?limit=100',
      '/v1/shipments?limit=20&side=consignee',
      '/v1/shipments?limit=20&side=consignee',
    ]);
    for (const [request] of gateway.mock.calls) {
      expect(request.method ?? 'GET').toBe('GET');
      expect(credentialHeaders(request.credential)['x-organization-id']).toBe(
        member.organizationId,
      );
    }
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps a dual reader on incoming shipments and rejects a saved link for another recipient', async () => {
    const dual = supplierSession(['OPERATOR', 'FLEET_MANAGER']);
    current.mockResolvedValue(dual);
    deliverNotices(notice);
    const view = render(await inboxPage());
    const url = new URL(screen.getByRole<HTMLAnchorElement>('link', { name }).href);
    expect(url.searchParams.get('side')).toBe('consignee');
    // A dispatch notice can outlive the queue entry. Never substitute a shipment or receipt.
    gateway.mockResolvedValue({
      correlationId: 'test',
      data: { items: [], hasMore: false, nextCursor: null },
    });
    view.rerender(await follow(url));
    expect(screen.getByText('محموله‌ای نیست')).toBeInTheDocument();
    expect(screen.queryByText(notice.subjectId)).toBeNull();
    expect(gateway.mock.calls.map(([request]) => request.path)).toContain(
      '/v1/shipments?limit=20&side=consignee',
    );
    gateway.mockClear();
    for (const changed of [
      { ...dual, organizationId: 'ORG-TEST-A' },
      { ...dual, subject: 'different-reader' },
      supplierSession(['OPERATOR', 'FLEET_MANAGER'], { rasta_uid: 'USR-OTHER' }),
    ]) {
      current.mockResolvedValue(changed);
      await expect(follow(url)).rejects.toThrow('not found');
    }
    current.mockResolvedValue(dual);
    url.searchParams.set('noticeOwner', 'a'.repeat(43));
    await expect(follow(url)).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ['disabled inventory', owner, false],
    ['warehouse access alone', supplierSession(['FLEET_MANAGER']), true],
    ['auditor', supplierSession(['OPERATOR', 'AUDITOR']), true],
    [
      'system administrator',
      supplierSession(['OPERATOR'], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
      true,
    ],
    ['missing recipient identity', supplierSession(['OPERATOR'], { rasta_uid: undefined }), true],
  ] as const)('leaves the notice readable for %s', async (_, reader, enabled) => {
    current.mockResolvedValue(reader);
    mockInventoryEnabled = enabled;
    deliverNotices(notice);
    render(await inboxPage());
    expect(screen.queryByRole('link', { name })).toBeNull();
    expect(screen.getByRole('button', { name: /علامت‌گذاری/ })).toBeInTheDocument();
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it('ignores untrusted shipment actions, invalid identities and unrelated shipment rules', async () => {
    const invalid = [
      { ruleKey: 'shipment.delivered' },
      { subjectType: 'Order' },
      { subjectId: 'SHP_invalid' },
      { actionPath: undefined },
      { actionPath: '/inventory/shipments/' + notice.subjectId },
      orderNotice,
    ].map((fields, index) => ({
      ...notice,
      ...fields,
      incomingShipments: true,
      id: 'NTF_bad_' + index,
    }));
    deliverNotices(...invalid);
    render(await inboxPage());
    await expect(jest.mocked(personalInbox).mock.results[0]?.value).resolves.toEqual({
      items: invalid.map(({ id }) => ({ ...unread, id })),
      hasMore: false,
    });
    expect(screen.queryByRole('link', { name })).toBeNull();
    expect(screen.queryByRole('link', { name: openOrder })).toBeNull();
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });
});

describe('confidential RFQ invitations', () => {
  const notice = {
    ...unread,
    ruleKey: 'rfq.invited',
    subjectType: 'Rfq',
    subjectId: 'RFQ_' + '1'.repeat(26),
    actionPath: '/procurement/discovery?view=supplier',
  };
  const name = 'مشاهدهٔ دعوت‌نامه‌های استعلام قیمت';
  const owner = supplierSession(['SUPPLIER']);
  const discoveryPages = process.env.WEB_HAS_DISCOVERY_PAGES;

  beforeEach(() => {
    process.env.WEB_HAS_DISCOVERY_PAGES = 'true';
  });

  afterEach(() => {
    if (discoveryPages === undefined) delete process.env.WEB_HAS_DISCOVERY_PAGES;
    else process.env.WEB_HAS_DISCOVERY_PAGES = discoveryPages;
  });

  function follow(url: URL): ReturnType<typeof DiscoveryPage> {
    return DiscoveryPage({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) });
  }

  it('opens only the signed-in supplier list under the same tenant and reader', async () => {
    current.mockResolvedValue(owner);
    deliverNotices(notice);
    const view = render(await inboxPage());
    await expect(jest.mocked(personalInbox).mock.results[0]?.value).resolves.toEqual({
      items: [{ ...unread, rfqInvitation: true }],
      hasMore: false,
    });
    const link = screen.getByRole<HTMLAnchorElement>('link', { name });
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    const url = new URL(link.href);
    expect(url.origin).toBe(window.location.origin);
    expect(url.pathname).toBe('/procurement/discovery');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      view: 'supplier',
      ctx: pageContext(owner),
      noticeOwner: expect.stringMatching(/^[\w-]{43}$/),
    });
    expect(view.container.innerHTML).not.toContain(notice.subjectId);
    expect(link.href).not.toMatch(/ORG-TEST|USR-TEST|test-reader|NTF_/);
    gateway.mockResolvedValueOnce({
      correlationId: 'test',
      data: {
        items: [
          {
            id: notice.subjectId,
            organizationId: 'ORG-TEST-A',
            productId: 'product-marker',
            aggregationId: 'AGG-private',
            procurementNature: 'INQUIRY',
            version: 1,
            status: 'PUBLISHED',
            closedAt: null,
            cancelledAt: null,
            totalQuantity: 3,
            issuedAt: '2026-12-16T08:00:00.000Z',
            quotationClosingAt: '2026-12-20T08:00:00.000Z',
            quotations: [{ price: 'sealed-marker' }],
          },
        ],
        nextCursor: null,
      },
    });
    view.rerender(await follow(url));
    expect(view.container).toHaveTextContent('product-marker');
    expect(view.container.innerHTML).not.toMatch(/AGG-private|sealed-marker/);
    expect(gateway).toHaveBeenCalledTimes(2);
    expect(gateway.mock.calls[1]?.[0].path).toBe('/v1/rfqs?side=SUPPLIER&limit=20');
    for (const [request] of gateway.mock.calls) {
      expect(request.method ?? 'GET').toBe('GET');
      expect(credentialHeaders(request.credential)['x-organization-id']).toBe(
        member.organizationId,
      );
    }

    gateway.mockClear();
    current.mockResolvedValue(null);
    await expect(follow(url)).rejects.toThrow('/login?returnTo=');
    for (const changed of [
      { ...owner, organizationId: 'ORG-TEST-A' },
      { ...owner, subject: 'different-reader' },
      supplierSession(['SUPPLIER'], { rasta_uid: 'USR-OTHER' }),
      supplierSession(['ORGANIZATION_ADMIN']),
      supplierSession(['OPERATOR']),
      supplierSession(['SUPPLIER', 'AUDITOR']),
      supplierSession(['SUPPLIER'], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
    ]) {
      current.mockResolvedValue(changed);
      await expect(follow(url)).rejects.toThrow('not found');
    }
    expect(gateway).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ['procurement', ['parts']],
    ['rfq', ['procurement']],
  ] as const)('hides the link and refuses a saved link with %s disabled', async (_, modules) => {
    current.mockResolvedValue(owner);
    deliverNotices(notice);
    const view = render(await inboxPage());
    const url = new URL(screen.getByRole<HTMLAnchorElement>('link', { name }).href);
    const profile = jest.replaceProperty(
      process.env,
      'RASTA_PROVINCE_PROFILE',
      JSON.stringify({ provinceId: 'test', modules }),
    );
    try {
      deliverNotices(notice);
      view.rerender(await inboxPage());
      expect(screen.queryByRole('link', { name })).toBeNull();
      expect(gateway).toHaveBeenCalledTimes(2);
      gateway.mockClear();
      await expect(follow(url)).rejects.toThrow('not found');
      expect(gateway).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      profile.restore();
    }
  });

  it('keeps the invitation inert in a build without discovery pages', async () => {
    process.env.WEB_HAS_DISCOVERY_PAGES = 'false';
    current.mockResolvedValue(owner);
    deliverNotices(notice);
    render(await inboxPage());
    expect(screen.queryByRole('link', { name })).toBeNull();
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ['supplier only in another organization', supplierSession(['OPERATOR'])],
    ['buyer', supplierSession(['ORGANIZATION_ADMIN'])],
    ['auditor', supplierSession(['SUPPLIER', 'AUDITOR'])],
    [
      'system administrator',
      supplierSession(['SUPPLIER'], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
    ],
    ['union administrator', supplierSession(['SUPPLIER', 'UNION_ADMIN'])],
  ] as const)('does not offer a personal link to a %s', async (_, reader) => {
    current.mockResolvedValue(reader);
    deliverNotices(notice);
    render(await inboxPage());
    expect(screen.queryByRole('link', { name })).toBeNull();
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    { ruleKey: 'rfq.other' },
    { subjectType: 'Order' },
    { subjectId: 'RFQ_bad' },
    { actionPath: '/procurement/discovery?view=buyer' },
    { actionPath: notice.actionPath + '&view=buyer' },
    { actionPath: notice.actionPath + '#quotation' },
    { actionPath: notice.actionPath + '\n' },
    { actionPath: [notice.actionPath] },
    { actionPath: 'https://external.test' + notice.actionPath },
    { subjectType: 'Order', subjectId: orderId, actionPath: '/orders/' + orderId },
  ])('keeps an invalid invitation inert %j', async (fields) => {
    current.mockResolvedValue(owner);
    deliverNotices({ ...notice, ...fields });
    render(await inboxPage());
    await expect(jest.mocked(personalInbox).mock.results[0]?.value).resolves.toEqual({
      items: [unread],
      hasMore: false,
    });
    expect(screen.queryByRole('link', { name })).toBeNull();
  });
});

describe('supplier qualification decisions', () => {
  const openSupplier = 'مشاهدهٔ پروندهٔ تأمین‌کننده';
  const supplierId = 'SUP_' + '1'.repeat(26);
  const notice = {
    ...unread,
    ruleKey: 'supplier.qualified',
    subjectType: 'Qualification',
    subjectId: 'QLF_' + '2'.repeat(26),
    actionPath: '/suppliers/' + supplierId,
  };

  it.each([
    ['supplier.qualified', 'SUPPLIER'],
    ['supplier.rejected', 'WORKSHOP'],
    ['supplier.qualified', 'CONTRACTOR'],
    ['supplier.rejected', 'ORGANIZATION_ADMIN'],
  ])('opens %s for the notified %s in the pinned organization', async (ruleKey, role) => {
    const owner = supplierSession([role]);
    current.mockResolvedValue(owner);
    deliverNotices({ ...notice, ruleKey });
    const view = render(await inboxPage());
    const link = screen.getByRole<HTMLAnchorElement>('link', { name: openSupplier });
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    const url = new URL(link.href);
    expect(url.pathname).toBe(notice.actionPath);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ctx: pageContext(owner),
      noticeOwner: expect.stringMatching(/^[\w-]{43}$/),
    });
    expect(view.container.innerHTML).not.toContain(notice.subjectId);
    expect(link.href).not.toMatch(/ORG-TEST|USR-TEST|test-reader|NTF_/);
    expect(gateway).toHaveBeenCalledTimes(1);
    const follow = (): ReturnType<typeof SupplierPage> =>
      SupplierPage({
        params: Promise.resolve({ id: url.pathname.slice('/suppliers/'.length) }),
        searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
      });
    const organizationId = member.organizationId;
    const displayName = 'تأمین‌کنندهٔ آزمایشی';
    const approved = ruleKey === 'supplier.qualified';
    gateway
      .mockResolvedValueOnce({
        correlationId: 'detail',
        data: {
          id: supplierId,
          organizationId,
          displayName,
          status: 'ACTIVE',
          capabilities: ['GOODS_SUPPLY'],
          qualifiedFor: approved ? ['GOODS_SUPPLY'] : [],
          registeredAt: unread.createdAt,
          qualifications: [
            {
              id: notice.subjectId,
              capability: 'GOODS_SUPPLY',
              state: approved ? 'APPROVED' : 'REJECTED',
              statement: null,
              submittedAt: unread.createdAt,
              decidedAt: unread.createdAt,
              rejectionReason: approved ? null : 'نقص مدارک آزمایشی',
              evidence: [],
              current: approved,
            },
          ],
          suspensions: [],
        },
      })
      .mockResolvedValueOnce({
        correlationId: 'performance',
        data: { supplierId, organizationId, status: 'UNAVAILABLE', reason: 'INSUFFICIENT_DATA' },
      });
    useUnresolvedStore(memoryUnresolvedStore());
    try {
      view.rerender(await follow());
    } finally {
      useUnresolvedStore();
    }
    expect(screen.getByText(displayName)).toBeVisible();
    expect(screen.getByText(approved ? 'تأییدشده' : 'ردشده')).toBeVisible();
    expect(gateway.mock.calls[1]![0].path).toBe('/v1/suppliers/' + supplierId);
    for (const [request] of gateway.mock.calls) {
      expect(request.method ?? 'GET').toBe('GET');
      expect(credentialHeaders(request.credential)['x-organization-id']).toBe(organizationId);
    }
    gateway.mockClear();
    for (const foreign of [
      { ...owner, organizationId: 'ORG-TEST-A' },
      { ...owner, subject: 'another-reader' },
      supplierSession([role], { rasta_uid: 'USR-OTHER' }),
    ]) {
      current.mockResolvedValue(foreign);
      await expect(follow()).rejects.toThrow('not found');
    }
    current.mockResolvedValue(owner);
    url.searchParams.delete('ctx');
    await expect(follow()).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps distinct decisions on the calendar without exposing their subjects or read actions', async () => {
    const owner = supplierSession(['SUPPLIER']);
    current.mockResolvedValue(owner);
    const rejected = {
      ...notice,
      id: 'NTF_rejected',
      state: 'READ',
      ruleKey: 'supplier.rejected',
      subjectId: 'QLF_' + '3'.repeat(26),
      actionPath: '/suppliers/SUP_' + '4'.repeat(26),
    };
    deliverNotices(notice, rejected, { ...notice, id: 'NTF_other', subjectType: 'Supplier' });
    const view = render(await calendarPage({ ctx: pageContext(owner), date: '1403-01-01' }));
    const links = screen.getAllByRole<HTMLAnchorElement>('link', { name: openSupplier });
    expect(links.map((link) => new URL(link.href).pathname).sort()).toEqual([
      notice.actionPath,
      rejected.actionPath,
    ]);
    expect(view.container.innerHTML).not.toContain('QLF_');
    expect(screen.queryByRole('button', { name: /علامت‌گذاری/ })).toBeNull();
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ['disabled supplier service', supplierSession(['SUPPLIER']), false],
    ['supplier in another organization only', supplierSession(['OPERATOR']), true],
    ['buyer with directory access', supplierSession(['PROCUREMENT_USER']), true],
    [
      'platform reader',
      supplierSession(['OPERATOR'], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
      true,
    ],
    ['auditor with a supplier role', supplierSession(['AUDITOR', 'SUPPLIER']), true],
    ['missing recipient identity', supplierSession(['SUPPLIER'], { rasta_uid: undefined }), true],
  ] as const)('keeps the message without a destination for %s', async (_label, viewer, enabled) => {
    mockSuppliersEnabled = enabled;
    current.mockResolvedValue(viewer);
    deliverNotices(notice);
    const view = render(await inboxPage());
    expect(screen.getByText(notice.title)).toBeVisible();
    expect(screen.getByRole('button', { name: /علامت‌گذاری/ })).toBeVisible();
    expect(screen.queryByRole('link', { name: openSupplier })).toBeNull();
    expect(view.container.innerHTML).not.toContain(supplierId);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it('discards malformed or unrelated targets while keeping every read action', async () => {
    current.mockResolvedValue(supplierSession(['SUPPLIER', 'PROCUREMENT_USER']));
    const invalid = [
      { ruleKey: undefined },
      { ruleKey: 'order.delivered' },
      { ruleKey: 'supplier.suspended' },
      { subjectType: 'Supplier' },
      { subjectId: supplierId },
      { subjectId: notice.subjectId.slice(0, -1) },
      { subjectId: 'QLF_' + 'I'.repeat(26) },
      { subjectId: [notice.subjectId] },
      { actionPath: null },
      { actionPath: '/suppliers/' + notice.subjectId },
      { actionPath: '/suppliers/SUP-SEED' },
      { actionPath: '/suppliers/SUP_' + 'O'.repeat(26) },
      { actionPath: notice.actionPath.replace('SUP_', 'SUP%5F') },
      { actionPath: notice.actionPath.slice(0, -1) },
      { actionPath: notice.actionPath + '?ctx=other' },
      { actionPath: notice.actionPath + '#review' },
      { actionPath: notice.actionPath + '/../../wallet' },
      { actionPath: 'https://external.test' + notice.actionPath },
      { ...orderNotice, ruleKey: 'supplier.rejected' },
    ].map((fields, index) => ({ ...notice, ...fields, supplierId, id: 'NTF_invalid_' + index }));
    deliverNotices(...invalid);
    render(await inboxPage());
    fireEvent.click(screen.getByRole('button', { name: 'نمایش بیشتر' }));
    await expect(jest.mocked(personalInbox).mock.results[0]?.value).resolves.toEqual({
      items: invalid.map(({ id }) => ({ ...unread, id })),
      hasMore: false,
    });
    expect(screen.queryByRole('link', { name: openSupplier })).toBeNull();
    expect(screen.queryByRole('link', { name: openOrder })).toBeNull();
    expect(screen.getAllByRole('button', { name: /علامت‌گذاری/ })).toHaveLength(invalid.length);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });
});

it('opens the notified order only in the signed organization even when both are parties', async () => {
  const supplier = orderSession('SUPPLIER');
  current.mockResolvedValue(supplier);
  deliverOrderNotice();
  const view = render(await inboxPage());
  const link = screen.getByRole<HTMLAnchorElement>('link', { name: openOrder });
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  const url = new URL(link.href);
  expect(url.pathname).toBe(orderNotice.actionPath);
  expect([...url.searchParams]).toEqual([['ctx', pageContext(supplier)]]);
  expect(gateway).toHaveBeenCalledTimes(1);
  const follow = (): ReturnType<typeof OrderPage> =>
    OrderPage({
      params: Promise.resolve({ id: url.pathname.slice('/orders/'.length) }),
      searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
    });
  gateway
    .mockResolvedValueOnce({
      correlationId: 'detail',
      data: {
        id: orderId,
        status: 'CONFIRMED',
        buyerOrganizationId: 'ORG-TEST-A',
        supplierOrganizationId: 'ORG-TEST-B',
        createdAt: unread.createdAt,
        totalAmountMinor: '50000',
        currency: 'IRR',
        lines: [
          {
            productId: 'PRD_TEST',
            offerId: 'OFR_TEST',
            productName: 'فیلتر روغن',
            quantity: 1,
            unitPriceMinor: '50000',
            lineTotalMinor: '50000',
            currency: 'IRR',
          },
        ],
        availableActions: [],
      },
    })
    .mockResolvedValueOnce({ correlationId: 'returns', data: { items: [], nextCursor: null } })
    .mockResolvedValueOnce({ correlationId: 'disclosure', data: { simulated: true } });
  view.rerender(await follow());
  expect(screen.getByText(orderId)).toBeVisible();
  expect(screen.getByText('فیلتر روغن')).toBeVisible();
  expect(gateway.mock.calls[1]![0].path).toBe('/v1/orders/' + orderId);
  for (const [request] of gateway.mock.calls) {
    expect(request.method ?? 'GET').toBe('GET');
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-B');
  }
  gateway.mockClear();
  current.mockResolvedValue({ ...supplier, organizationId: 'ORG-TEST-A' });
  view.rerender(await follow());
  expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
  expect(screen.queryByText('فیلتر روغن')).toBeNull();
  current.mockResolvedValue(supplier);
  url.searchParams.set('ctx', 'tampered');
  view.rerender(await follow());
  expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
  expect(gateway).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it('links a buyer’s read calendar item without offering a read mutation', async () => {
  const buyer = orderSession('PROCUREMENT_USER');
  current.mockResolvedValue(buyer);
  deliverOrderNotice({ state: 'READ' });
  render(await calendarPage({ ctx: pageContext(buyer), date: '1403-01-01' }));
  expect(screen.getByRole('link', { name: openOrder })).toHaveAttribute(
    'href',
    orderNotice.actionPath + '?ctx=' + pageContext(buyer),
  );
  expect(screen.queryByRole('button', { name: /علامت‌گذاری/ })).toBeNull();
});

it.each([
  ['disabled parts', ['SUPPLIER'], false],
  ['permission in another organization only', ['OPERATOR'], true],
  ['auditor with a seller role', ['AUDITOR', 'SUPPLIER'], true],
] as const)('hides order destinations for %s', async (_label, roles, enabled) => {
  mockPartsEnabled = enabled;
  current.mockResolvedValue(orderSession(...roles));
  deliverOrderNotice();
  const view = render(await inboxPage());
  expect(screen.getByText(unread.title)).toBeVisible();
  expect(view.container.innerHTML).not.toContain(orderId);
  expect(screen.queryByRole('link', { name: openOrder })).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each([
  { subjectType: 'PurchaseOrder' },
  { subjectId: 'ORD_' + '1'.repeat(26) },
  { subjectId: '../wallet', actionPath: '/orders/../wallet' },
  { subjectId: [orderId] },
  { subjectType: null, orderId, orderHref: orderNotice.actionPath },
  { actionPath: null },
  { actionPath: 'https://external.test' + orderNotice.actionPath },
  { actionPath: '//external.test' + orderNotice.actionPath },
  { actionPath: orderNotice.actionPath + '?ctx=other' },
  { actionPath: orderNotice.actionPath + '#confirm' },
])('keeps read controls but drops an untrusted destination %j', async (fields) => {
  current.mockResolvedValue(orderSession('SUPPLIER'));
  deliverOrderNotice(fields);
  render(await inboxPage());
  expect(screen.queryByRole('link', { name: openOrder })).toBeNull();
  expect(screen.getByRole('button', { name: /علامت‌گذاری/ })).toBeVisible();
});

it('keeps distinct returns and the order in one inbox, scoped to the acting organization', async () => {
  const buyer = orderSession('PROCUREMENT_USER');
  current.mockResolvedValue(buyer);
  deliverNotices(
    returnNotice(returnId),
    { ...returnNotice(otherReturnId), id: 'NTF_second', state: 'READ' },
    { ...orderNotice, id: 'NTF_order' },
  );
  const view = render(await inboxPage());
  const links = screen.getAllByRole<HTMLAnchorElement>('link', { name: openReturn });
  const context = pageContext(buyer);
  expect(links.map((link) => link.getAttribute('href'))).toEqual([
    '/returns/' + returnId + '?ctx=' + context,
    '/returns/' + otherReturnId + '?ctx=' + context,
  ]);
  for (const link of links) expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(screen.getByRole('link', { name: openOrder })).toHaveAttribute(
    'href',
    orderNotice.actionPath + '?ctx=' + context,
  );
  expect(screen.getAllByRole('button', { name: /علامت‌گذاری/ })).toHaveLength(2);
  expect(gateway).toHaveBeenCalledTimes(1);

  const url = new URL(links[0]!.href);
  const follow = (): ReturnType<typeof ReturnPage> =>
    ReturnPage({
      params: Promise.resolve({ id: url.pathname.slice('/returns/'.length) }),
      searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
    });
  gateway.mockRejectedValueOnce(new GatewayRequestError(404, 'not-a-party'));
  view.rerender(await follow());
  expect(screen.getByText('این درخواست بازگشت پیدا نشد')).toBeVisible();
  expect(gateway.mock.calls[1]![0].path).toBe('/v1/returns/' + returnId);
  for (const [request] of gateway.mock.calls) {
    expect(request.method ?? 'GET').toBe('GET');
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-B');
  }
  current.mockResolvedValue({ ...buyer, organizationId: 'ORG-TEST-A' });
  await expect(follow()).rejects.toThrow(/^\/returns$/);
  current.mockResolvedValue(buyer);
  url.searchParams.set('ctx', 'tampered');
  await expect(follow()).rejects.toThrow(/^\/returns$/);
  expect(gateway).toHaveBeenCalledTimes(2);
  expect(write).not.toHaveBeenCalled();
});

it('links a return-only calendar item for a reader without offering a read mutation', async () => {
  const reader = orderSession('UNION_ADMIN');
  current.mockResolvedValue(reader);
  deliverNotices(returnNotice(returnId));
  render(await calendarPage({ ctx: pageContext(reader), date: '1403-01-01' }));
  expect(screen.getByRole('link', { name: openReturn })).toHaveAttribute(
    'href',
    '/returns/' + returnId + '?ctx=' + pageContext(reader),
  );
  expect(screen.queryByRole('link', { name: openOrder })).toBeNull();
  expect(screen.queryByRole('button', { name: /علامت‌گذاری/ })).toBeNull();
});

it.each([
  ['disabled parts', ['SUPPLIER'], false],
  ['permission in another organization only', ['OPERATOR'], true],
  ['auditor with a buyer role', ['AUDITOR', 'PROCUREMENT_USER'], true],
] as const)('omits the return ID and link for %s', async (_label, roles, enabled) => {
  mockPartsEnabled = enabled;
  current.mockResolvedValue(orderSession(...roles));
  deliverNotices(returnNotice(returnId));
  const view = render(await inboxPage());
  expect(view.container.innerHTML).not.toContain(returnId);
  expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
  expect(screen.getByRole('button', { name: /علامت‌گذاری/ })).toBeVisible();
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each([
  { actionPath: '/returns/' + otherReturnId },
  { actionPath: '/returns/' + returnId + '?ctx=other' },
  { actionPath: 'https://external.test/returns/' + returnId },
  { actionPath: null },
  { subjectType: 'Order' },
  { subjectId: [returnId] },
  { subjectType: null, returnId, detail: { href: '/wallet' } },
  returnNotice(orderId),
  returnNotice('../wallet'),
  returnNotice('RET_' + 'I'.repeat(26)),
])('keeps the message readable without trusting a return destination %j', async (fields) => {
  current.mockResolvedValue(orderSession('SUPPLIER'));
  deliverNotices({ ...returnNotice(returnId), ...fields });
  render(await inboxPage());
  expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
  expect(screen.queryByRole('link', { name: openOrder })).toBeNull();
  expect(screen.getByRole('button', { name: /علامت‌گذاری/ })).toBeVisible();
});

const claimAssetId = 'AST_' + '0'.repeat(26);
const otherAssetId = 'AST-SECOND';
const claimNotice = {
  ...unread,
  body: 'درخواست خسارت تأیید شد.',
  subjectType: 'InsuranceClaim',
  subjectId: 'CLM_' + '0'.repeat(26),
  actionPath: `/assets/${claimAssetId}#insurance-claims`,
};
const openClaims = /مشاهدهٔ خسارت‌های ماشین/;
const policyNotice = {
  ...unread,
  id: 'NTF_expiry',
  body: 'اعتبار بیمه‌نامه رو به پایان است.',
  severity: 'WARNING',
  ruleKey: 'insurance.expiring',
  subjectType: 'InsurancePolicy',
  subjectId: 'INS_' + '0'.repeat(26),
  actionPath: `/assets/${claimAssetId}`,
};
const openPolicy = /مشاهدهٔ پروندهٔ ماشین/;

it('opens an expiring policy asset only in the organization that received the notice', async () => {
  const reader = {
    ...session,
    accessToken: actingAccessToken('ORG-TEST-A', [], {
      org_ids: organizations,
      org_roles: organizations.map((id) => id + ':FLEET_MANAGER'),
    }),
  };
  current.mockResolvedValue(reader);
  deliverNotices(policyNotice);
  const view = render(await inboxPage());
  const link = screen.getByRole<HTMLAnchorElement>('link', {
    name: 'مشاهدهٔ پروندهٔ ماشین ' + claimAssetId,
  });
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  const url = new URL(link.href);
  expect(url.pathname).toBe(policyNotice.actionPath);
  expect([...url.searchParams]).toEqual([['ctx', pageContext(reader)]]);
  expect(url.hash).toBe('');
  expect(view.container.innerHTML).not.toContain(policyNotice.subjectId);
  expect(gateway).toHaveBeenCalledTimes(1);

  const follow = (): ReturnType<typeof AssetDossierPage> =>
    AssetDossierPage({
      params: Promise.resolve({ id: url.pathname.slice('/assets/'.length) }),
      searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
    });
  gateway.mockImplementation(async ({ path }) => ({
    correlationId: 'test',
    data:
      path === `/v1/assets/${claimAssetId}/dossier`
        ? {
            asset: {
              id: claimAssetId,
              organizationId: 'ORG-TEST-B',
              name: 'ماشین آزمایشی',
              type: 'TRUCK',
              status: 'ACTIVE',
            },
            compliance: { operable: true },
            costs: {
              totalMinor: '0',
              maintenanceMinor: '0',
              partsAndOrdersMinor: '0',
              entryCount: 0,
            },
          }
        : [],
  }));
  view.rerender(await follow());
  expect(screen.getByRole('heading', { name: 'ماشین آزمایشی' })).toBeVisible();
  for (const [request] of gateway.mock.calls) {
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-B');
  }

  gateway.mockClear();
  current.mockResolvedValue({ ...reader, organizationId: 'ORG-TEST-A' });
  view.rerender(await follow());
  expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
  expect(gateway).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it('links an expired policy on the calendar without a claim fragment', async () => {
  const reader = orderSession('ORGANIZATION_ADMIN');
  current.mockResolvedValue(reader);
  deliverNotices({
    ...policyNotice,
    ruleKey: 'insurance.expired',
    actionPath: '/assets/' + otherAssetId,
  });
  render(await calendarPage({ ctx: pageContext(reader), date: '1403-01-01' }));
  expect(screen.getByRole('link', { name: openPolicy })).toHaveAttribute(
    'href',
    `/assets/${otherAssetId}?ctx=${pageContext(reader)}`,
  );
  expect(screen.queryByRole('button', { name: /علامت‌گذاری/ })).toBeNull();
});

it.each([
  { ruleKey: undefined },
  { ruleKey: 'insurance.issued' },
  { subjectType: 'Asset' },
  { subjectId: claimAssetId },
  { subjectId: [policyNotice.subjectId] },
  { ruleKey: 'insurance.expired', subjectId: 'INS-SEED' },
  { actionPath: null, insurance: { kind: 'expiry', assetId: claimAssetId } },
  { actionPath: 'https://external.test' + policyNotice.actionPath },
  { actionPath: '/assets/../' + claimAssetId },
  { actionPath: '/assets/AST-A%2FB' },
  { actionPath: '/assets/' + orderId },
  { actionPath: policyNotice.actionPath + '?ctx=other' },
  { actionPath: claimNotice.actionPath },
  { actionPath: policyNotice.actionPath + '/extra' },
])('keeps an invalid policy destination inert %j', async (fields) => {
  current.mockResolvedValue(orderSession('FLEET_MANAGER'));
  deliverNotices({ ...policyNotice, ...fields });
  const view = render(await inboxPage());
  expect(screen.getByText(policyNotice.body)).toBeVisible();
  expect(screen.queryByRole('link', { name: openPolicy })).toBeNull();
  expect(screen.queryByRole('link', { name: openClaims })).toBeNull();
  expect(view.container.innerHTML).not.toContain(claimAssetId);
  expect(screen.getByRole('button', { name: /علامت‌گذاری/ })).toBeVisible();
});

it('distinguishes identical claim approvals by asset in the acting organization', async () => {
  const reader = orderSession('FLEET_MANAGER');
  current.mockResolvedValue(reader);
  deliverNotices(claimNotice, {
    ...claimNotice,
    id: 'NTF_second',
    subjectId: 'CLM_' + '1'.repeat(26),
    actionPath: `/assets/${otherAssetId}#insurance-claims`,
  });
  const view = render(await inboxPage());
  expect(screen.getAllByText(claimNotice.body)).toHaveLength(2);
  for (const asset of [claimAssetId, otherAssetId]) {
    const link = screen.getByRole('link', { name: 'مشاهدهٔ خسارت‌های ماشین ' + asset });
    expect(link).toHaveAttribute(
      'href',
      `/assets/${asset}?ctx=${pageContext(reader)}#insurance-claims`,
    );
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  }
  expect(view.container.innerHTML).not.toContain('CLM_');
  expect(screen.getAllByRole('button', { name: /علامت‌گذاری/ })).toHaveLength(2);
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(credentialHeaders(gateway.mock.calls[0]![0].credential)['x-organization-id']).toBe(
    'ORG-TEST-B',
  );
  expect(write).not.toHaveBeenCalled();
});

it.each(['ORGANIZATION_ADMIN', 'UNION_ADMIN'])('links calendar claims for %s', async (role) => {
  const reader = orderSession(role);
  current.mockResolvedValue(reader);
  deliverNotices(claimNotice);
  render(await calendarPage({ ctx: pageContext(reader), date: '1403-01-01' }));
  expect(screen.getByRole('link', { name: openClaims })).toHaveAttribute(
    'href',
    `/assets/${claimAssetId}?ctx=${pageContext(reader)}#insurance-claims`,
  );
  expect(screen.queryByRole('button', { name: /علامت‌گذاری/ })).toBeNull();
});

it.each([
  ['insurance disabled', ['FLEET_MANAGER'], false, true],
  ['assets hidden', ['ORGANIZATION_ADMIN'], true, false],
  ['fleet role in another organization only', ['OPERATOR'], true, true],
  ['supplier', ['SUPPLIER'], true, true],
  ['auditor with a fleet role', ['AUDITOR', 'FLEET_MANAGER'], true, true],
] as const)('withholds insurance destinations for %s', async (_label, roles, insurance, assets) => {
  mockInsuranceEnabled = insurance;
  mockAssetsEnabled = assets;
  current.mockResolvedValue({
    ...session,
    accessToken: actingAccessToken('ORG-TEST-A', [], {
      org_ids: organizations,
      org_roles: ['ORG-TEST-A:FLEET_MANAGER', ...roles.map((role) => 'ORG-TEST-B:' + role)],
    }),
  });
  deliverNotices(claimNotice, policyNotice);
  const view = render(await inboxPage());
  expect(screen.queryByRole('link', { name: openClaims })).toBeNull();
  expect(screen.queryByRole('link', { name: openPolicy })).toBeNull();
  expect(view.container.innerHTML).not.toContain(claimAssetId);
  expect(view.container.innerHTML).not.toContain(claimNotice.subjectId);
  expect(view.container.innerHTML).not.toContain(policyNotice.subjectId);
  expect(screen.getAllByRole('button', { name: /علامت‌گذاری/ })).toHaveLength(2);
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
});

it.each([
  { subjectType: 'Asset' },
  { subjectId: claimAssetId },
  { subjectId: 'CLM-' + '0'.repeat(26) },
  { subjectId: [claimNotice.subjectId] },
  { actionPath: null, claimAssetId, detail: { href: '/wallet' } },
  { actionPath: 'https://external.test' + claimNotice.actionPath },
  { actionPath: '/assets/../' + claimAssetId + '#insurance-claims' },
  { actionPath: '/assets/AST-A%2FB#insurance-claims' },
  { actionPath: '/assets/' + orderId + '#insurance-claims' },
  { actionPath: '/assets/' + claimAssetId + '?ctx=other#insurance-claims' },
  { actionPath: '/assets/' + claimAssetId + '#policies' },
  { actionPath: claimNotice.actionPath + '/extra' },
])('keeps an invalid claim destination inert %j', async (fields) => {
  current.mockResolvedValue(orderSession('FLEET_MANAGER'));
  deliverNotices({ ...claimNotice, ...fields });
  const view = render(await inboxPage());
  expect(screen.getByText(claimNotice.body)).toBeVisible();
  expect(screen.queryByRole('link', { name: openClaims })).toBeNull();
  expect(view.container.innerHTML).not.toContain(claimAssetId);
  expect(screen.getByRole('button', { name: /علامت‌گذاری/ })).toBeVisible();
});

const recheckLabel = 'بررسی دوبارهٔ وضعیت اعلان';
const confirmed = /وضعیت خوانده‌شدهٔ این اعلان تأیید شد/;
const uncertain = /نتیجهٔ درخواست مشخص نیست/;

async function loseReplyAfterCommit(): Promise<{
  query: Record<string, string>;
  stored: typeof unread;
}> {
  const view = render(await inboxPage({ ctx: pageContext(session), state: 'UNREAD' }));
  const form = new FormData(screen.getByRole('button', { name: /علامت‌گذاری/ }).closest('form')!);
  view.unmount();
  const stored = { ...unread };
  write.mockImplementationOnce(async () => {
    stored.state = 'READ';
    throw new GatewayOutcomeUnknownError(503, 'test', 'TRANSPORT');
  });
  const location = await markNotificationRead(form).then(
    () => {
      throw new Error('Expected an inbox redirect');
    },
    (error: Error) => new URL(error.message, 'https://portal.test'),
  );
  expect(location.pathname).toBe('/activity-center');
  const query = Object.fromEntries(location.searchParams);
  expect(query).toEqual({ ctx: pageContext(session), recheck: expect.any(String) });
  const payload = Buffer.from(query.recheck!.split('.')[0]!, 'base64url').toString();
  for (const value of [
    unread.id,
    unread.body,
    orderId,
    session.csrfToken,
    session.subject,
    'ORG-TEST-B',
  ]) {
    expect(location.href + payload).not.toContain(value);
  }
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0]![0]).toMatchObject({
    method: 'POST',
    path: '/v1/notifications/NTF_old/read',
  });
  return { query, stored };
}

it('rechecks a lost reply by reading the inbox until the same notification is READ', async () => {
  current.mockResolvedValue(orderSession('SUPPLIER'));
  deliverOrderNotice();
  const { query, stored } = await loseReplyAfterCommit();
  // The committed item is initially outside the window of 100 unrelated reads.
  const view = render(await inboxPage({ ...query, state: 'UNREAD' }));
  function retryQuery(): Record<string, string> {
    expect(screen.getByText(uncertain)).toBeVisible();
    expect(screen.queryByText(confirmed)).toBeNull();
    const retry = inboxQuery(recheckLabel);
    expect(retry).toEqual(query);
    return retry;
  }
  gateway.mockRejectedValueOnce(new Error('offline'));
  view.rerender(await inboxPage(retryQuery()));
  expect(screen.getByText(/فهرست اعلان‌ها در دسترس نیست/)).toBeVisible();
  gateway.mockResolvedValueOnce({
    correlationId: 'test',
    data: { items: [read[0], orderNotice], hasMore: false, nextCursor: null },
  });
  view.rerender(await inboxPage(retryQuery()));
  expect(screen.getByText(unread.title)).toBeVisible();
  expect(screen.getByRole('link', { name: openOrder })).toBeVisible();
  expect(screen.queryByRole('button', { name: /علامت‌گذاری/ })).toBeNull();
  gateway.mockResolvedValueOnce({
    correlationId: 'test',
    data: { items: [{ ...orderNotice, ...stored }], hasMore: false, nextCursor: null },
  });
  view.rerender(await inboxPage(retryQuery()));
  expect(screen.getByText(confirmed)).toBeVisible();
  expect(screen.getByRole('link', { name: openOrder })).toBeVisible();
  expect(screen.queryByRole('link', { name: recheckLabel })).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(5);
  for (const [request] of gateway.mock.calls.slice(1)) {
    expect(request.path).toBe('/v1/notifications?limit=100');
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-B');
  }
  expect(write).toHaveBeenCalledTimes(1);
});

it('drops recovery across organizations even with a replaced context and identical READ id', async () => {
  const { query, stored } = await loseReplyAfterCommit();
  const switched = { ...session, organizationId: 'ORG-TEST-A' };
  current.mockResolvedValue(switched);
  gateway.mockResolvedValue({
    correlationId: 'test',
    data: { items: [stored], hasMore: false, nextCursor: null },
  });
  for (const ctx of [query.ctx!, pageContext(switched)]) {
    const view = render(await inboxPage({ ...query, ctx }));
    expect(screen.getByText(stored.title)).toBeVisible();
    expect(screen.queryByText(confirmed)).toBeNull();
    expect(screen.queryByText(uncertain)).toBeNull();
    expect(screen.queryByRole('link', { name: recheckLabel })).toBeNull();
    expect(credentialHeaders(gateway.mock.calls.at(-1)![0].credential)['x-organization-id']).toBe(
      'ORG-TEST-A',
    );
    view.unmount();
  }
  expect(write).toHaveBeenCalledTimes(1);
});

it('finds an unread message behind 100 newer read messages and restores the inbox on clear', async () => {
  const view = render(await inboxPage());
  expect(screen.getByText('اعلان تازه 0')).toBeInTheDocument();
  expect(screen.queryByText(unread.title)).toBeNull();

  view.rerender(await inboxPage(inboxQuery('فقط خوانده‌نشده‌ها')));
  expect(screen.getByText(unread.title)).toBeInTheDocument();
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(screen.getByRole('button', { name: /علامت‌گذاری/ })).toBeInTheDocument();

  view.rerender(await inboxPage(inboxQuery('همهٔ اعلان‌ها')));
  expect(screen.getByText('اعلان تازه 0')).toBeInTheDocument();
  expect(screen.queryByText(unread.title)).toBeNull();
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
    '/v1/notifications?limit=100',
    '/v1/notifications?limit=100&state=UNREAD',
    '/v1/notifications?limit=100',
  ]);
  for (const [request] of gateway.mock.calls) {
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-B');
  }
});

it('counts and lists an unread message behind 100 newer reads on the selected Jalali day', async () => {
  const view = render(await calendarPage({ ctx: pageContext(session), date: '1403-01' }));
  expect(screen.getByText('اعلان تازه 0')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '۱ فروردین ۱۴۰۳، ۰ مورد' }));
  expect(screen.queryByRole('article')).toBeNull();

  view.rerender(await calendarPage(calendarQuery('فقط خوانده‌نشده‌ها')));
  expect(
    screen.getByRole('button', { name: '۱ فروردین ۱۴۰۳، ۱ مورد', pressed: true }),
  ).toBeVisible();
  expect(screen.getByRole('button', { name: '۲ فروردین ۱۴۰۳، ۰ مورد' })).toBeVisible();
  expect(screen.getByRole('article')).toHaveTextContent(unread.title);
  expect(screen.queryByRole('button', { name: /علامت‌گذاری/ })).toBeNull();

  view.rerender(await calendarPage(calendarQuery('همهٔ اعلان‌ها')));
  expect(
    screen.getByRole('button', { name: '۱ فروردین ۱۴۰۳، ۰ مورد', pressed: true }),
  ).toBeVisible();
  expect(screen.queryByRole('article')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '۲ فروردین ۱۴۰۳، ۱۰۰ مورد' }));
  expect(screen.getByText('اعلان تازه 0')).toBeInTheDocument();
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
    '/v1/notifications?limit=100',
    '/v1/notifications?limit=100&state=UNREAD',
    '/v1/notifications?limit=100',
  ]);
  for (const [request] of gateway.mock.calls) {
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-B');
  }
});

it.each(['state', 'read', 'denied'])(
  'keeps the %s warning and unread filter only for the acting tenant',
  async (error) => {
    const view = render(await inboxPage());
    const query = { ...inboxQuery('فقط خوانده‌نشده‌ها'), error };
    expect(query).toEqual({ ctx: pageContext(session), state: 'UNREAD', error });
    view.rerender(await inboxPage(query));
    const warning =
      error === 'denied' ? /درخواست تغییر وضعیت اعلان پذیرفته نشد/ : /تغییر وضعیت تأیید نشد/;
    expect(screen.getByText(warning)).toBeVisible();
    expect(screen.queryByRole('link', { name: recheckLabel })).toBeNull();
    expect(screen.getByText(unread.title)).toBeVisible();

    const switched = { ...session, organizationId: 'ORG-TEST-A' };
    current.mockResolvedValue(switched);
    view.rerender(await inboxPage(query));
    expect(screen.queryByText(warning)).toBeNull();
    expect(screen.getByText('اعلان تازه 0')).toBeVisible();
    expect(inboxQuery('فقط خوانده‌نشده‌ها')).toEqual({
      ctx: pageContext(switched),
      state: 'UNREAD',
    });
    const [request] = gateway.mock.calls.at(-1)!;
    expect(request.path).toBe('/v1/notifications?limit=100');
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-A');
  },
);

it('drops the selected day and unread filter when a calendar link crosses organizations', async () => {
  const view = render(await calendarPage({ ctx: pageContext(session), date: '1403-01' }));
  fireEvent.click(screen.getByRole('button', { name: '۱ فروردین ۱۴۰۳، ۰ مورد' }));
  const query = calendarQuery('فقط خوانده‌نشده‌ها');
  expect(query).toEqual({ ctx: pageContext(session), date: '1403-01-01', state: 'UNREAD' });

  const switched = { ...session, organizationId: 'ORG-TEST-A' };
  current.mockResolvedValue(switched);
  view.rerender(await calendarPage(query));
  expect(screen.getByRole('button', { name: 'کل ماه', pressed: true })).toBeVisible();
  expect(calendarQuery('فقط خوانده‌نشده‌ها')).toEqual({
    ctx: pageContext(switched),
    date: '1404-02',
    state: 'UNREAD',
  });
  const [request] = gateway.mock.calls.at(-1)!;
  expect(request.path).toBe('/v1/notifications?limit=100');
  expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-A');
});

it('ignores untagged filters, errors and dates on both pages', async () => {
  const params = { state: 'UNREAD', error: 'read', date: '1403-01-01' };
  const view = render(await inboxPage(params));
  expect(screen.queryByText(/تغییر وضعیت تأیید نشد/)).toBeNull();
  view.rerender(await calendarPage(params));
  expect(screen.getByRole('button', { name: 'کل ماه', pressed: true })).toBeVisible();
  expect(calendarQuery('فقط خوانده‌نشده‌ها').date).toBe('1404-02');
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
    '/v1/notifications?limit=100',
    '/v1/notifications?limit=100',
  ]);
});

it('keeps a platform-only calendar on registrations even with an unread query', async () => {
  const admin = {
    ...session,
    organizationId: null,
    accessToken: actingAccessToken(null, [], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
  };
  current.mockResolvedValueOnce(admin);
  jest
    .mocked(registrationAgenda)
    .mockResolvedValueOnce([{ county: 'نمونه', date: '۱۴۰۳/۰۱/۰۱', count: 2 }]);
  render(await calendarPage({ ctx: pageContext(admin), state: 'UNREAD', date: '1403-01-01' }));
  expect(registrationAgenda).toHaveBeenCalledWith(admin);
  expect(screen.getByRole('article')).toHaveTextContent('شهرستان نمونه');
  expect(screen.queryByRole('link', { name: /همهٔ اعلان‌ها|فقط خوانده‌نشده‌ها/ })).toBeNull();
  expect(personalInbox).not.toHaveBeenCalled();
  expect(gateway).not.toHaveBeenCalled();
});

it('ignores repeated calendar filters and invalid Jalali dates', async () => {
  const page = await CalendarPage({
    searchParams: Promise.resolve({
      ctx: pageContext(session),
      state: ['UNREAD', 'READ'],
      date: '1402-12-30',
    }),
  });
  expect(page.props.initialDate).toBeUndefined();
  await Center(page.props);
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
    '/v1/notifications?limit=100',
  ]);
});

it('redirects signed-out visitors before either page loads data', async () => {
  current.mockResolvedValue(null);
  const query = { ctx: pageContext(session), state: 'UNREAD' };
  await expect(inboxPage(query)).rejects.toThrow(new Error('/login'));
  await expect(calendarPage(query)).rejects.toThrow(new Error('/login'));
  expect(personalInbox).not.toHaveBeenCalled();
  expect(registrationAgenda).not.toHaveBeenCalled();
  expect(gateway).not.toHaveBeenCalled();
});

it('does not request unread notifications without a tenant', async () => {
  const tenantless = { ...session, organizationId: null, accessToken: actingAccessToken(null, []) };
  current.mockResolvedValueOnce(tenantless);
  await expect(inboxPage({ ctx: pageContext(session), state: 'UNREAD' })).rejects.toThrow(
    '/account/no-organization',
  );
  expect(await personalInbox(tenantless, true)).toBeNull();
  expect(gateway).not.toHaveBeenCalled();
});

it('never forwards unsupported or repeated filter values', async () => {
  await inboxPage({ ctx: pageContext(session), state: 'DISMISSED' });
  await inboxPage({ ctx: pageContext(session), state: ['UNREAD', 'READ'] });
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
    '/v1/notifications?limit=100',
    '/v1/notifications?limit=100',
  ]);
});

it('reports an inconsistent response without displaying it or falling back to an unfiltered request', async () => {
  gateway.mockResolvedValueOnce({
    correlationId: 'test',
    data: { items: read, hasMore: false, nextCursor: null },
  });
  render(await inboxPage({ ctx: pageContext(session), state: 'UNREAD' }));
  expect(screen.getByText(/دریافت اطلاعات کامل نشد/)).toBeInTheDocument();
  expect(screen.queryByRole('article')).toBeNull();
  expect(inboxQuery('همهٔ اعلان‌ها')).toEqual({});
  expect(gateway).toHaveBeenCalledTimes(1);
});
