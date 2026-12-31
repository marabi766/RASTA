import { createHash } from 'node:crypto';
import { parseProvinceProfile, provinceServices } from '@rasta/config';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

import { prospectivePortalNavigation, visiblePortalNavigation } from '@/app/PortalSidebar';
import { REVIEW_PATH, reviewsHref } from '@/app/suppliers/reviews/review-navigation';
import { provinceApiAvailable } from '@/lib/province-api';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import { currentReviewProfile, provincePageEnabled, provinceProfile } from '@/server/province';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { organizationProfile } from '@/test/tenant-identity';

import { checkProvincePlan, openProvinceDestination } from './actions';
import PlatformPage from './page';

jest.mock('./actions', () => {
  const actual = jest.requireActual<typeof import('./actions')>('./actions');
  return { ...actual, checkProvincePlan: jest.fn(actual.checkProvincePlan) };
});
jest.mock('next/navigation', () => ({
  ...jest.requireActual('next/navigation'),
  useRouter: () => ({ refresh: mockRefresh }),
}));
jest.mock('@/server/province', () => {
  const actual = jest.requireActual<typeof import('@/server/province')>('@/server/province');
  return {
    ...actual,
    provincePageEnabled: jest.fn(actual.provincePageEnabled),
    provinceProfile: jest.fn(actual.provinceProfile),
    currentReviewProfile: jest.fn(actual.currentReviewProfile),
  };
});

jest.mock('@/app/PortalSidebar', () => ({
  PortalSidebar: () => null,
  prospectivePortalNavigation: jest.fn(),
  visiblePortalNavigation: jest.fn(),
}));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => {
  const key = jest.requireActual<typeof import('node:crypto')>('node:crypto').randomBytes(32);
  return {
    webServerEnv: () => ({
      API_GATEWAY_URL: 'https://gateway.test',
      WEB_SESSION_SECRET: key.toString('hex'),
    }),
  };
});
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));

const profile = {
  provinceId: 'private-test-deployment',
  modules: ['inventory', 'parts', 'procurement', 'rfq'],
};
const gateway = jest.mocked(callGateway);
const current = jest.mocked(currentSession);
const mockRefresh = jest.fn();
const download = { name: 'دریافت فایل طرح', exact: true };
const retry = { name: 'بررسی دوباره و دریافت فایل طرح', exact: true };
const refresh = { name: 'بازبینی با تنظیمات تازه' };
const resume = { name: 'ادامهٔ ویرایش با این انتخاب‌ها' };
const rfq = { name: 'استعلام محرمانهٔ قیمت' };
const insurance = { name: 'بیمه', exact: true };
const insuranceDestination = 'بیمهٔ ماشین‌آلات (انتخاب ماشین)';
const ordersDestination = 'سفارش‌ها';
const inventory = { name: 'مدیریت موجودی انبار', exact: true };
const insuredModules = ['insurance', ...profile.modules];
const assetsEntry = { label: 'ماشین‌آلات', href: '/assets' };
const ordersEntry = { label: ordersDestination, href: '/orders' };
const supplier = { name: 'باز کردن تأمین‌کنندگان در زبانهٔ جدید', exact: true };
const destinationChoice = { name: 'مقصد ضروری استان' };
const removeRequirement = { name: 'برداشتن الزام حفظ مقصد' };
const directOrders = { name: 'سفارش مستقیم قطعات' };
const groupedDemands = { name: 'تجمیع تقاضاها' };
const reviewerInbox = 'صف بررسی صلاحیت تأمین‌کنندگان';
const openInbox = { name: `باز کردن ${reviewerInbox} در زبانهٔ جدید`, exact: true };

function session(
  organizationId = 'ORG-TEST-A',
  roles = ['SYSTEM_ADMIN'],
  subject = 'test-reader',
): WebSession {
  return {
    subject,
    username: 'test-reader',
    organizationId,
    accessToken: actingAccessToken(organizationId, ['ORGANIZATION_ADMIN'], {
      sub: subject,
      realm_access: { roles },
    }),
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    accessTokenExpiresAt: 2000000000,
    issuedAt: 1900000000,
  };
}

function directory(provinceId = profile.provinceId, id = 'test-reader', status = 'ACTIVE'): void {
  gateway.mockImplementation(async ({ path }) => {
    const correlationId = 'test-page';
    if (path === '/v1/users/me')
      return { correlationId, data: { id, username: 'test-reader', status } };
    const items =
      path === '/v1/organizations?limit=100'
        ? ['ORG-TEST-A', 'ORG-TEST-B'].map((key) => ({
            ...organizationProfile(key, 'سازمان آزمایشی'),
            type: 'COMPANY',
            metadata: { provinceId },
          }))
        : [];
    return { correlationId, data: { items, hasMore: false, nextCursor: null } };
  });
}

beforeEach(() => {
  mockRefresh.mockReset();
  jest.replaceProperty(process, 'env', { NODE_ENV: 'test' });
  loadBundle(profile.modules);
  current.mockResolvedValue(session());
  jest
    .mocked(prospectivePortalNavigation)
    .mockReturnValue([{ label: 'سفارش‌ها', href: '/orders' }]);
  jest.mocked(visiblePortalNavigation).mockReturnValue([{ label: 'سفارش‌ها', href: '/orders' }]);
  directory();
});

afterEach(() => {
  jest.restoreAllMocks();
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

async function openDraft(change = insurance): Promise<{
  files: HTMLAnchorElement[];
  rerender: ReturnType<typeof render>['rerender'];
}> {
  const files: HTMLAnchorElement[] = [];
  jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    files.push(this);
  });
  const { rerender } = render(await PlatformPage());
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  fireEvent.click(screen.getByRole('checkbox', change));
  expect(screen.queryByRole('link', download)).toBeNull();
  expect(screen.getByRole('button', download)).toBeEnabled();
  current.mockClear();
  gateway.mockClear();
  return { files, rerender };
}

async function review(): Promise<HTMLAnchorElement[]> {
  return (await openDraft()).files;
}

// Simulate the validated bundle served on refresh, including its real deployment checks.
function loadBundle(modules: string[], provinceId = profile.provinceId): void {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId, modules });
  jest.isolateModules(() => {
    const bundle = jest.requireActual<typeof import('@/server/province')>('@/server/province');
    jest.mocked(provincePageEnabled).mockImplementation(bundle.provincePageEnabled);
    jest.mocked(provinceProfile).mockImplementation(bundle.provinceProfile);
    jest.mocked(currentReviewProfile).mockImplementation(bundle.currentReviewProfile);
  });
}

async function refreshPlanner(rerender: ReturnType<typeof render>['rerender']): Promise<void> {
  const page = await PlatformPage();
  gateway.mockClear();
  mockRefresh.mockImplementationOnce(() => rerender(page));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', refresh));
  });
  expect(mockRefresh).toHaveBeenCalledTimes(1);
}

function usePortalMenus(): void {
  process.env.WEB_HAS_DISCOVERY_PAGES = 'true';
  const menus = jest.requireActual<typeof import('@/app/PortalSidebar')>('@/app/PortalSidebar');
  jest.mocked(prospectivePortalNavigation).mockImplementation(menus.prospectivePortalNavigation);
  jest.mocked(visiblePortalNavigation).mockImplementation(menus.visiblePortalNavigation);
}

async function requestDownload(button = download): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', button));
  });
}

function expectReviewReads(): void {
  const paths = gateway.mock.calls.map(([{ path, method = 'GET', ...options }]) => {
    expect(method).toBe('GET');
    expect(Object.keys(options).sort()).toEqual(['baseUrl', 'credential']);
    return path;
  });
  expect(paths.sort()).toEqual(['/v1/organizations?limit=100', '/v1/users/me']);
}

async function chooseDestination(label: string): Promise<void> {
  const control = screen.getByRole('combobox', destinationChoice);
  const option = within(control).getByRole<HTMLOptionElement>('option', { name: label });
  await act(async () => {
    fireEvent.change(control, { target: { value: option.value } });
  });
}

async function retainDestination(label = 'سفارش‌ها'): Promise<void> {
  await chooseDestination(label);
  expect(screen.getByText('مقصد ضروری شما «' + label + '» است.')).toBeVisible();
}

async function pairedDraft(): ReturnType<typeof openDraft> {
  loadBundle(insuredModules);
  jest.mocked(prospectivePortalNavigation).mockReturnValue([assetsEntry, ordersEntry]);
  jest.mocked(visiblePortalNavigation).mockReturnValue([assetsEntry, ordersEntry]);
  const draft = await openDraft(inventory);
  await retainDestination(insuranceDestination);
  await retainDestination(ordersDestination);
  gateway.mockClear();
  current.mockClear();
  return draft;
}

it('checks insurance and orders together, opens only live routes and exports a private module-only plan', async () => {
  loadBundle(insuredModules);
  usePortalMenus();
  const { files } = await openDraft(inventory);
  await retainDestination(ordersDestination);
  await retainDestination(insuranceDestination);
  const choices = within(screen.getByRole('combobox', destinationChoice));
  for (const label of [insuranceDestination, ordersDestination]) {
    expect(choices.queryByRole('option', { name: label })).toBeNull();
    expect(screen.getByRole('group', { name: label })).toBeVisible();
  }
  expect(choices.queryByRole('option', { name: 'استعلام‌های خرید' })).toBeNull();
  gateway.mockClear();
  current.mockClear();
  await requestDownload();
  expectReviewReads();
  expect(current).toHaveBeenCalledTimes(1);
  const keys = jest.mocked(checkProvincePlan).mock.lastCall?.[1];
  expect(keys).toEqual([
    expect.stringMatching(/^[a-f0-9]{64}$/),
    expect.stringMatching(/^[a-f0-9]{64}$/),
  ]);
  expect(new Set(Array.isArray(keys) ? keys : []).size).toBe(2);
  const source = createHash('sha256')
    .update(JSON.stringify([profile.provinceId, insuredModules]))
    .digest('hex');
  const modules = ['insurance', 'parts', 'procurement', 'rfq'];
  expect(files).toHaveLength(1);
  const json = decodeURIComponent(files[0]!.href.split(',')[1]!);
  expect(json).toBe(JSON.stringify({ format: 'province-change-v1', source, modules }));
  const exported: { modules: unknown } = JSON.parse(json);
  const target = parseProvinceProfile({
    provinceId: profile.provinceId,
    modules: exported.modules,
  });
  const services = provinceServices(target);
  const available = (path: string): boolean =>
    provinceApiAvailable(
      path,
      (id) => !id || target.modules.includes(id),
      (service) => services.has(service),
    );
  expect(available('/v1/assets/asset-test/insurance-policies')).toBe(true);
  expect(available('/v1/orders')).toBe(true);
  expect(available('/v1/warehouses')).toBe(false);
  for (const [label, href] of [
    [insuranceDestination, '/assets'],
    [ordersDestination, '/orders'],
  ] as const) {
    gateway.mockClear();
    await requestDownload({ name: 'باز کردن ' + label + ' در زبانهٔ جدید', exact: true });
    expectReviewReads();
    expect(files.at(-1)).toHaveAttribute('href', href);
    expect(files.at(-1)).toHaveAttribute('rel', 'noopener noreferrer');
  }
  expect(files).toHaveLength(3);
  expect(provinceProfile().modules).toContain('inventory');
  expect(document.body.innerHTML).not.toMatch(/ORG-TEST|ctx=|\/assets|\/orders/);
  expect(document.body.textContent).not.toContain('test-csrf');
});

it('names both conflicting destinations in the file preview without changing either selection', async () => {
  const { files } = await pairedDraft();
  const plan = JSON.stringify({
    format: 'province-change-v1',
    source: createHash('sha256')
      .update(JSON.stringify([profile.provinceId, insuredModules]))
      .digest('hex'),
    modules: ['procurement', 'rfq'],
  });
  fireEvent.change(screen.getByLabelText('انتخاب فایل طرح'), {
    target: { files: [new File([plan], 'test.json', { type: 'application/json' })] },
  });
  expect(
    await screen.findByText(
      'برای حفظ «' + insuranceDestination + '» و «' + ordersDestination + '»،',
      {
        exact: false,
      },
    ),
  ).toBeVisible();
  for (const label of [insuranceDestination, ordersDestination])
    expect(screen.getByRole('group', { name: label })).toBeVisible();
  expect(screen.getByRole('checkbox', directOrders)).toBeChecked();
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  expect(gateway).not.toHaveBeenCalled();
  expect(files).toHaveLength(0);
});

it('keeps the other requirement when one is released and repairs only the remaining missing module', async () => {
  const { files } = await pairedDraft();
  fireEvent.click(screen.getByRole('checkbox', insurance));
  fireEvent.click(screen.getByRole('checkbox', directOrders));
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(
    screen.getByText(insuranceDestination + '، ' + ordersDestination, { selector: 'p' }),
  ).toBeVisible();
  fireEvent.click(
    screen.getByRole('button', { name: 'برداشتن الزام حفظ مقصد «' + ordersDestination + '»' }),
  );
  expect(screen.getByRole('option', { name: ordersDestination })).toBeVisible();
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(
    screen.queryByRole('button', { name: /بازگرداندن «سفارش مستقیم قطعات» برای مقصد/ }),
  ).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'بازگرداندن «بیمه» برای مقصد ضروری' }));
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  expect(screen.getByRole('checkbox', directOrders)).not.toBeChecked();
  expect(gateway).not.toHaveBeenCalled();
  await requestDownload();
  expectReviewReads();
  expect(decodeURIComponent(files[0]!.href)).toContain(
    '"modules":["insurance","procurement","rfq"]',
  );
});

it('blocks both destinations on partial revocation until an explicit review of what remains', async () => {
  const { files, rerender } = await pairedDraft();
  jest.mocked(visiblePortalNavigation).mockReturnValue([assetsEntry]);
  await requestDownload();
  expect(files).toHaveLength(0);
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(screen.queryByRole('button', { name: /باز کردن/ })).toBeNull();
  await refreshPlanner(rerender);
  expectReviewReads();
  expect(screen.getByText('تأیید همهٔ مقصدهای قبلی با دسترسی فعلی ممکن نیست.')).toBeVisible();
  expect(screen.queryByText(/سفارش‌ها/)).toBeNull();
  expect(screen.queryByRole('button', resume)).toBeNull();
  expect(screen.getByText('مقصد ضروری شما «' + insuranceDestination + '» است.')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'ادامهٔ ویرایش بدون مقصدهای تأییدنشده' }));
  expect(screen.getByRole('group', { name: insuranceDestination })).toBeVisible();
  expect(screen.queryByRole('button', { name: /باز کردن سفارش‌ها/ })).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', insurance));
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(files).toHaveLength(0);
});

function changedGrants(): WebSession {
  return {
    ...session(),
    accessToken: actingAccessToken('ORG-TEST-A', ['OPERATOR'], {
      sub: 'test-reader',
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    }),
  };
}

it('rechecks the first destination before adding another under changed grants', async () => {
  loadBundle(insuredModules);
  usePortalMenus();
  const { files } = await openDraft(inventory);
  await retainDestination(insuranceDestination);
  gateway.mockClear();
  current.mockResolvedValue(changedGrants());
  await chooseDestination(ordersDestination);
  expectReviewReads();
  expect(screen.queryByText(/مقصد ضروری شما/)).toBeNull();
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(screen.getByRole('button', refresh)).toBeVisible();
  expect(files).toHaveLength(0);
});

it.each([download, { name: 'باز کردن سفارش‌ها در زبانهٔ جدید', exact: true }])(
  'discards a pending $name approval when only the retained destinations change',
  async (action) => {
    const { files } = await pairedDraft();
    let resolve!: (session: WebSession) => void;
    current.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    fireEvent.click(screen.getByRole('button', action));
    expect(current).toHaveBeenCalledTimes(1);
    fireEvent.click(
      screen.getByRole('button', {
        name: 'برداشتن الزام حفظ مقصد «' + insuranceDestination + '»',
      }),
    );
    await act(async () => {
      resolve(session());
    });
    expect(files).toHaveLength(0);
    expect(screen.getByRole('checkbox', insurance)).toBeChecked();
    expect(screen.getByRole('group', { name: ordersDestination })).toBeVisible();
    await requestDownload(action);
    expect(files).toHaveLength(1);
  },
);

it.each<[string, WebSession]>([
  ['different acting organization', session('ORG-TEST-B')],
  ['expired CSRF', { ...session(), csrfToken: 'new-test-csrf' }],
  ['missing administrator grant', session(undefined, [])],
  ['changed grants for the same menu', changedGrants()],
])('refuses the complete pair with %s', async (_, next) => {
  const { files } = await pairedDraft();
  current.mockResolvedValue(next);
  await requestDownload();
  expect(files).toHaveLength(0);
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(screen.getByRole('button', refresh)).toBeVisible();
  expect(screen.queryByText(/مقصد ضروری شما/)).toBeNull();
});

it.each([insuranceDestination, ordersDestination])(
  'does not open %s on stale grants, even with an unchanged menu',
  async (label) => {
    const { files } = await pairedDraft();
    current.mockResolvedValue(changedGrants());
    await requestDownload({ name: 'باز کردن ' + label + ' در زبانهٔ جدید', exact: true });
    expect(files).toHaveLength(0);
    expect(screen.getByRole('button', refresh)).toBeVisible();
    expect(screen.queryByRole('button', download)).toBeNull();
  },
);

it('rejects a reply for a different order of destinations', async () => {
  const { files } = await pairedDraft();
  const actual = jest.requireActual<typeof import('./actions')>('./actions');
  jest.mocked(checkProvincePlan).mockImplementationOnce(async (input, keys) => {
    const result = await actual.checkProvincePlan(input, keys);
    if (typeof result === 'boolean') throw new Error('Expected destination review');
    return { destinations: result.destinations.reverse() };
  });
  await requestDownload();
  expectReviewReads();
  expect(files).toHaveLength(0);
  expect(screen.getByRole('button', refresh)).toBeVisible();
});

it('requires grouped demand dependencies for confidential RFQ alongside insurance and direct orders', async () => {
  loadBundle(insuredModules);
  const groups = { label: 'تجمیع نیازهای خرید', href: '/procurement/discovery' };
  const buyer = {
    label: 'استعلام‌های خرید',
    destination: 'buyer-rfqs',
    href: '/procurement/discovery?view=buyer&ctx=first',
  };
  const menu = [assetsEntry, ordersEntry, groups, buyer];
  jest.mocked(prospectivePortalNavigation).mockReturnValue(menu);
  jest.mocked(visiblePortalNavigation).mockReturnValue(menu);
  const { files, rerender } = await openDraft(inventory);
  const selected = [insuranceDestination, ordersDestination, groups.label, buyer.label];
  for (const label of selected) await retainDestination(label);
  loadBundle(['insurance', 'parts', 'inventory']);
  jest.mocked(visiblePortalNavigation).mockReturnValue([assetsEntry, ordersEntry]);
  await requestDownload();
  expect(files).toHaveLength(0);
  await refreshPlanner(rerender);
  expectReviewReads();
  fireEvent.click(screen.getByRole('button', resume));
  for (const label of selected) expect(screen.getByRole('group', { name: label })).toBeVisible();
  expect(screen.queryByRole('button', download)).toBeNull();
  fireEvent.click(
    screen.getByRole('button', {
      name: 'پیش‌نمایش بازگرداندن «استعلام محرمانهٔ قیمت» برای مقصد ضروری',
    }),
  );
  expect(screen.getByRole('checkbox', groupedDemands)).not.toBeChecked();
  expect(screen.getByRole('checkbox', rfq)).not.toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'افزودن ماژول و پیش‌نیازها به پیش‌نویس' }));
  for (const module of [directOrders, insurance, groupedDemands, rfq])
    expect(screen.getByRole('checkbox', module)).toBeChecked();
  expect(
    screen.queryByRole('button', { name: /باز کردن استعلام‌های خرید|باز کردن تجمیع نیازهای خرید/ }),
  ).toBeNull();
  gateway.mockClear();
  await requestDownload();
  expectReviewReads();
  expect(files).toHaveLength(1);
  expect(decodeURIComponent(files[0]!.href)).toContain(
    '"modules":["insurance","parts","procurement","rfq"]',
  );
  expect(provinceProfile().modules).not.toContain('rfq');
});

it('rejects a stale choice before retaining a destination', async () => {
  const { files } = await openDraft();
  current.mockResolvedValue(session(undefined, []));
  await chooseDestination('سفارش‌ها');
  expect(screen.queryByRole('button', removeRequirement)).toBeNull();
  expect(screen.queryByRole('combobox', destinationChoice)).toBeNull();
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(screen.getByRole('button', refresh)).toBeVisible();
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  expect(files).toHaveLength(0);
});

it('keeps a blocked draft through refresh until the operator explicitly releases the destination', async () => {
  const { files, rerender } = await openDraft();
  await retainDestination();
  fireEvent.click(screen.getByRole('checkbox', directOrders));
  loadBundle(['parts', 'procurement', 'rfq']);
  await refreshPlanner(rerender);
  fireEvent.click(screen.getByRole('button', resume));
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(screen.getByRole('checkbox', directOrders)).not.toBeChecked();
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  fireEvent.click(screen.getByRole('button', removeRequirement));
  await requestDownload();
  expect(files).toHaveLength(1);
  expect(decodeURIComponent(files[0]!.href)).toContain(
    '"modules":["insurance","procurement","rfq"]',
  );
});

it('blocks losing the sole orders provider and repairs only that module in the draft', async () => {
  const { files } = await openDraft();
  await retainDestination();
  expectReviewReads();
  gateway.mockClear();
  fireEvent.click(screen.getByRole('checkbox', rfq));
  fireEvent.click(screen.getByRole('checkbox', directOrders));
  expect(screen.getByText('مقصد ضروری در پیشنهاد شما در دسترس نیست.')).toBeVisible();
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(screen.queryByRole('button', { name: /باز کردن سفارش‌ها/ })).toBeNull();
  fireEvent.click(
    screen.getByRole('button', { name: 'بازگرداندن «سفارش مستقیم قطعات» برای مقصد ضروری' }),
  );
  expect(screen.getByRole('checkbox', directOrders)).toBeChecked();
  expect(screen.getByRole('checkbox', rfq)).not.toBeChecked();
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  expect(gateway).not.toHaveBeenCalled();
  await requestDownload();
  expectReviewReads();
  expect(files).toHaveLength(1);
  expect(decodeURIComponent(files[0]!.href)).toBe(
    'data:application/json;charset=utf-8,' +
      JSON.stringify({
        format: 'province-change-v1',
        source: createHash('sha256')
          .update(JSON.stringify([profile.provinceId, profile.modules]))
          .digest('hex'),
        modules: ['insurance', 'inventory', 'parts', 'procurement'],
      }),
  );
});

it('warns about a file that would remove the destination before replacing any edits', async () => {
  const { files } = await openDraft();
  await retainDestination();
  gateway.mockClear();
  const plan = JSON.stringify({
    format: 'province-change-v1',
    source: createHash('sha256')
      .update(JSON.stringify([profile.provinceId, profile.modules]))
      .digest('hex'),
    modules: ['insurance', 'procurement', 'rfq'],
  });
  fireEvent.change(screen.getByLabelText('انتخاب فایل طرح'), {
    target: { files: [new File([plan], 'test.json', { type: 'application/json' })] },
  });
  expect(
    await screen.findByText('با اعمال این فایل، مقصد ضروری از دسترس خارج می‌شود.'),
  ).toBeVisible();
  expect(screen.getByRole('checkbox', directOrders)).toBeChecked();
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  expect(gateway).not.toHaveBeenCalled();
  expect(files).toHaveLength(0);
});

it('keeps a shared supplier destination while another provider remains selected', async () => {
  usePortalMenus();
  const { files } = await openDraft();
  await retainDestination('تأمین‌کنندگان');
  fireEvent.click(screen.getByRole('checkbox', directOrders));
  expect(screen.queryByText('مقصد ضروری در پیشنهاد شما در دسترس نیست.')).toBeNull();
  await requestDownload();
  expect(files).toHaveLength(1);
  expect(decodeURIComponent(files[0]!.href)).toContain(
    '"modules":["insurance","inventory","procurement","rfq"]',
  );
});

it.each([
  { remaining: 'parts', last: directOrders },
  { remaining: 'procurement', last: groupedDemands },
])(
  'keeps the reviewer inbox through a refresh to $remaining alone and blocks its removal',
  async ({ remaining, last }) => {
    usePortalMenus();
    const { files, rerender } = await openDraft();
    await retainDestination(reviewerInbox);
    expectReviewReads();
    loadBundle([remaining]);
    await requestDownload();
    expect(files).toHaveLength(0);
    await refreshPlanner(rerender);
    expectReviewReads();
    fireEvent.click(screen.getByRole('button', resume));
    expect(screen.getByText(`مقصد ضروری شما «${reviewerInbox}» است.`)).toBeVisible();
    gateway.mockClear();
    fireEvent.click(screen.getByRole('checkbox', last));
    expect(screen.getByText('مقصد ضروری در پیشنهاد شما در دسترس نیست.')).toBeVisible();
    expect(screen.queryByRole('button', download)).toBeNull();
    expect(screen.queryByRole('button', openInbox)).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox', last));
    await requestDownload(openInbox);
    expectReviewReads();
    expect(files[0]).toHaveAttribute('href', reviewsHref(pageContext(session())));
    expect(document.body.innerHTML).not.toContain(REVIEW_PATH);
    gateway.mockClear();
    await requestDownload();
    expectReviewReads();
    expect(files).toHaveLength(2);
    const plan = decodeURIComponent(files[1]!.href);
    expect(plan).toContain(JSON.stringify(['insurance', remaining]));
    expect(plan).not.toMatch(/ctx=|ORG-TEST|suppliers|صلاحیت/);
  },
);

it.each([
  { change: 'reviewer authority', next: () => session(undefined, []) },
  { change: 'tenant', next: () => session('ORG-TEST-B') },
  {
    change: 'auditor restriction',
    next: () => ({
      ...session(),
      accessToken: actingAccessToken('ORG-TEST-A', ['AUDITOR'], {
        sub: 'test-reader',
        realm_access: { roles: ['SYSTEM_ADMIN'] },
      }),
    }),
  },
])('withdraws the retained reviewer inbox when the $change changes', async ({ next }) => {
  usePortalMenus();
  const links = await review();
  await retainDestination(reviewerInbox);
  current.mockResolvedValue(next());
  await requestDownload(openInbox);
  expect(links).toHaveLength(0);
  expect(screen.getByRole('button', refresh)).toBeVisible();
  expect(screen.queryByRole('button', openInbox)).toBeNull();
  expect(screen.queryByRole('button', removeRequirement)).toBeNull();
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(document.body.innerHTML).not.toMatch(/ctx=|ORG-TEST|\/suppliers/);
});

it.each([
  ['unbound', REVIEW_PATH, REVIEW_PATH],
  ['foreign tenant', REVIEW_PATH + '?ctx=here', REVIEW_PATH + '?ctx=elsewhere'],
  ['filtered', REVIEW_PATH + '?state=APPROVED&ctx=here', REVIEW_PATH + '?state=APPROVED&ctx=here'],
])('never offers an inbox link that is %s', async (_, candidate, live) => {
  const entry = { label: reviewerInbox, destination: REVIEW_PATH };
  jest.mocked(prospectivePortalNavigation).mockReturnValue([{ ...entry, href: candidate }]);
  jest.mocked(visiblePortalNavigation).mockReturnValue([{ ...entry, href: live }]);
  await review();
  expect(screen.queryByRole('button', openInbox)).toBeNull();
  expect(screen.queryByRole('combobox', destinationChoice)).toBeNull();
  expect(document.body.innerHTML).not.toContain(REVIEW_PATH);
});

it('rebases an authorized RFQ destination and previews its grouped demand prerequisite without opening it', async () => {
  const label = 'استعلام‌های خرید';
  const buyer = { label, href: '/procurement/discovery?view=buyer&ctx=first' };
  jest.mocked(prospectivePortalNavigation).mockReturnValue([buyer]);
  jest.mocked(visiblePortalNavigation).mockReturnValue([buyer]);
  const { files, rerender } = await openDraft();
  await retainDestination(label);
  loadBundle(['parts']);
  jest.mocked(visiblePortalNavigation).mockReturnValue([]);
  jest
    .mocked(prospectivePortalNavigation)
    .mockReturnValue([{ label, href: '/procurement/discovery?view=buyer&ctx=fresh' }]);
  await requestDownload();
  await refreshPlanner(rerender);
  expectReviewReads();
  expect(screen.getByText(/یکی از ماژول‌های پشتیبان این مقصد/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', resume));
  expect(screen.queryByRole('button', download)).toBeNull();
  fireEvent.click(
    screen.getByRole('button', {
      name: 'پیش‌نمایش بازگرداندن «استعلام محرمانهٔ قیمت» برای مقصد ضروری',
    }),
  );
  expect(screen.getByRole('checkbox', groupedDemands)).not.toBeChecked();
  expect(screen.getByRole('checkbox', rfq)).not.toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'افزودن ماژول و پیش‌نیازها به پیش‌نویس' }));
  for (const module of [directOrders, insurance, groupedDemands, rfq])
    expect(screen.getByRole('checkbox', module)).toBeChecked();
  expect(screen.queryByRole('button', { name: /باز کردن استعلام‌های خرید/ })).toBeNull();
  expect(document.body.innerHTML).not.toContain('ctx=');
  gateway.mockClear();
  await requestDownload();
  expectReviewReads();
  expect(files).toHaveLength(1);
  expect(decodeURIComponent(files[0]!.href)).toContain(
    '"modules":["insurance","parts","procurement","rfq"]',
  );
});

it.each<[string, () => void]>([
  [
    'a role change with the same menu and acting organization',
    () => current.mockResolvedValue(changedGrants()),
  ],
  [
    'replacement with a different destination bearing the same label',
    () => {
      const replacement = { label: 'سفارش‌ها', href: '/suppliers' };
      jest.mocked(prospectivePortalNavigation).mockReturnValue([replacement]);
      jest.mocked(visiblePortalNavigation).mockReturnValue([replacement]);
    },
  ],
  [
    'revocation from the live menu while the module remains enabled',
    () => jest.mocked(visiblePortalNavigation).mockReturnValue([]),
  ],
])('invalidates a required destination after %s', async (_, change) => {
  const { files, rerender } = await openDraft();
  await retainDestination();
  change();
  await requestDownload();
  expect(files).toHaveLength(0);
  await refreshPlanner(rerender);
  expect(screen.getByText('مقصد قبلی با دسترسی فعلی قابل تأیید نیست.')).toBeVisible();
  expect(screen.queryByText(/سفارش‌ها/)).toBeNull();
  expect(screen.queryByRole('button', resume)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'ادامهٔ ویرایش بدون مقصد قبلی' }));
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  expect(screen.queryByRole('button', removeRequirement)).toBeNull();
  expect(screen.queryByText(/مقصد ضروری شما/)).toBeNull();
});

it('opens a retained supplier page with a fresh check and keeps the reviewed draft intact', async () => {
  usePortalMenus();
  const links = await review();
  expect(screen.getByRole('group', { name: 'گزینه‌های فعلی که در طرح می‌مانند' })).toHaveAttribute(
    'dir',
    'rtl',
  );
  const parts = screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' });
  expect(screen.getByRole('button', { name: /باز کردن سفارش‌ها/ })).toBeEnabled();
  // The platform role cannot use private discovery views, even in an enabled profile.
  expect(
    screen.queryAllByRole('button', {
      name: /باز کردن (تجمیع نیازهای خرید|استعلام‌های خرید|دعوت‌نامه‌های استعلام قیمت)/,
    }),
  ).toHaveLength(0);
  fireEvent.click(parts);
  expect(screen.queryByRole('button', { name: /باز کردن سفارش‌ها/ })).toBeNull();
  expect(document.body.innerHTML).not.toContain('/suppliers');
  await act(async () => {
    fireEvent.click(screen.getByRole('button', supplier));
  });
  expectReviewReads();
  expect(links).toHaveLength(1);
  expect(links[0]).toHaveAttribute('href', '/suppliers');
  expect(links[0]).toHaveAttribute('target', '_blank');
  expect(links[0]).toHaveAttribute('rel', 'noopener noreferrer');
  expect(parts).not.toBeChecked();
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  await requestDownload();
  expect(decodeURIComponent(links[1]?.href ?? '')).toContain(
    '"modules":["insurance","inventory","procurement","rfq"]',
  );
});

it.each([
  ['administrator role change', () => current.mockResolvedValue(session(undefined, []))],
  [
    'acting role restricted to auditor',
    () =>
      current.mockResolvedValue({
        ...session(),
        accessToken: actingAccessToken('ORG-TEST-A', ['AUDITOR'], {
          sub: 'test-reader',
          realm_access: { roles: ['SYSTEM_ADMIN'] },
        }),
      }),
  ],
  ['acting organization change', () => current.mockResolvedValue(session('ORG-TEST-B'))],
  ['CSRF rotation', () => current.mockResolvedValue({ ...session(), csrfToken: 'test-new' })],
  ['live menu revocation', () => jest.mocked(visiblePortalNavigation).mockReturnValue([])],
  ['directory failure', () => gateway.mockRejectedValue(new Error('private-test-failure'))],
])('refuses a retained destination after %s and keeps the draft for review', async (_, change) => {
  usePortalMenus();
  const links = await review();
  change();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', supplier));
  });
  expect(links).toHaveLength(0);
  expect(screen.getByRole('button', refresh)).toBeVisible();
  expect(screen.queryByRole('button', supplier)).toBeNull();
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  expect(document.body.innerHTML).not.toMatch(/private-test|test-new|\/suppliers/);
});

it('shows a planned-only destination in the preview without making it available', async () => {
  const future = { label: 'پاداش خریدهای تکمیل‌شده', href: '/rewards' };
  jest.mocked(prospectivePortalNavigation).mockReturnValue([future]);
  jest.mocked(visiblePortalNavigation).mockReturnValue([future]);
  const links = await review();
  fireEvent.click(screen.getByRole('checkbox', { name: 'پاداش‌ها' }));
  expect(screen.getByRole('group', { name: 'اثر بر فهرست فعلی شما' })).toHaveTextContent(
    future.label,
  );
  expect(screen.queryByRole('button', { name: /باز کردن پاداش/ })).toBeNull();
  expect(screen.queryByRole('combobox', destinationChoice)).toBeNull();
  expect(links).toHaveLength(0);
});

it('uses only the freshly authorized discovery view and context', async () => {
  const label = 'استعلام‌های خرید';
  const buyer = { label, href: '/procurement/discovery?view=buyer&ctx=first' };
  const other = { label, href: '/procurement/discovery?view=supplier&ctx=other' };
  jest.mocked(prospectivePortalNavigation).mockReturnValue([buyer]);
  jest.mocked(visiblePortalNavigation).mockReturnValue([buyer, other]);
  const links = await review();
  const currentHref = '/procurement/discovery?view=buyer&ctx=fresh';
  jest.mocked(visiblePortalNavigation).mockReturnValue([{ label, href: currentHref }, other]);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /باز کردن استعلام‌های خرید/ }));
  });
  expect(links).toHaveLength(1);
  expect(links[0]).toHaveAttribute('href', currentHref);
  expect(document.body.innerHTML).not.toMatch(/ctx=|view=/);
});

it.each(['//suppliers', '/suppliers/unregistered', 'https://untrusted.test/suppliers'])(
  'never offers an unregistered destination %s',
  async (href) => {
    const entry = { label: 'تأمین‌کنندگان', href };
    jest.mocked(prospectivePortalNavigation).mockReturnValue([entry]);
    jest.mocked(visiblePortalNavigation).mockReturnValue([entry]);
    await review();
    expect(screen.queryByRole('button', supplier)).toBeNull();
    expect(document.body.innerHTML).not.toContain(href);
  },
);

it('rechecks every click and preserves the exact canonical file across equivalent settings', async () => {
  const files = await review();
  await requestDownload();
  expectReviewReads();
  gateway.mockClear();
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
    ...profile,
    modules: [...profile.modules].reverse(),
  });
  await requestDownload();
  expectReviewReads();
  const source = createHash('sha256')
    .update(JSON.stringify([profile.provinceId, profile.modules]))
    .digest('hex');
  expect(files).toHaveLength(2);
  for (const file of files) {
    expect(file.download).toBe('rasta-province-change.json');
    expect(decodeURIComponent(file.href)).toBe(
      'data:application/json;charset=utf-8,' +
        JSON.stringify({
          format: 'province-change-v1',
          source,
          modules: ['insurance', ...profile.modules],
        }),
    );
  }
  current.mockResolvedValue(null);
  await requestDownload();
  expect(files).toHaveLength(2);
  expect(screen.queryByRole('button', download)).toBeNull();
});

it('revalidates only on explicit retry after a lost reply and exports the exact local draft', async () => {
  const files = await review();
  fireEvent.click(screen.getByRole('checkbox', rfq));
  const href = jest.spyOn(HTMLAnchorElement.prototype, 'href', 'set');
  const actual = jest.requireActual<typeof import('./actions')>('./actions');
  const check = jest.mocked(checkProvincePlan);
  check.mockImplementationOnce(async (input) => {
    await actual.checkProvincePlan(input);
    throw new TypeError('private-test-network');
  });
  await requestDownload();
  expectReviewReads();
  expect(files).toHaveLength(0);
  expect(href).not.toHaveBeenCalled();
  expect(screen.getByText('بررسی دسترسی و تنظیمات ناتمام ماند.')).toBeVisible();
  expect(document.body.textContent).not.toContain('private-test');
  expect(screen.getByRole('checkbox', rfq)).not.toBeChecked();
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  fireEvent(window, new Event('online'));
  expect(check).toHaveBeenCalledTimes(1);
  expect(mockRefresh).not.toHaveBeenCalled();
  gateway.mockClear();
  current.mockClear();
  await requestDownload(retry);
  expect(current).toHaveBeenCalledTimes(1);
  expectReviewReads();
  expect(check).toHaveBeenCalledTimes(2);
  expect(check.mock.calls[1]).toEqual(check.mock.calls[0]);
  expect(check.mock.calls[1]).toEqual([
    { reviewKey: expect.stringMatching(/^[0-9a-f]{64}$/), csrfToken: session().csrfToken },
  ]);
  expect(files).toHaveLength(1);
  expect(files[0]?.download).toBe('rasta-province-change.json');
  expect(decodeURIComponent(files[0]?.href ?? '')).toBe(
    'data:application/json;charset=utf-8,' +
      JSON.stringify({
        format: 'province-change-v1',
        source: createHash('sha256')
          .update(JSON.stringify([profile.provinceId, profile.modules]))
          .digest('hex'),
        modules: ['insurance', 'inventory', 'parts', 'procurement'],
      }),
  );
  expect(screen.getByRole('button', download)).toBeEnabled();
});

it.each<[string, () => void]>([
  ['revoked administrator', () => current.mockResolvedValue(session(undefined, []))],
  ['another organization', () => current.mockResolvedValue(session('ORG-TEST-B'))],
  ['rotated CSRF', () => current.mockResolvedValue({ ...session(), csrfToken: 'test-new' })],
  ['changed configuration', () => loadBundle(['parts', 'procurement', 'rfq'])],
  ['lost navigation', () => jest.mocked(prospectivePortalNavigation).mockReturnValue([])],
])('requires full review without creating any bytes on retry after %s', async (_, change) => {
  const files = await review();
  const href = jest.spyOn(HTMLAnchorElement.prototype, 'href', 'set');
  jest.mocked(checkProvincePlan).mockRejectedValueOnce(new TypeError('private-test-network'));
  await requestDownload();
  change();
  await requestDownload(retry);
  expect(current).toHaveBeenCalledTimes(1);
  expect(href).not.toHaveBeenCalled();
  expect(files).toHaveLength(0);
  expect(screen.queryByRole('button', retry)).toBeNull();
  expect(screen.getByRole('button', refresh)).toBeVisible();
  expect(document.body.textContent).not.toMatch(/private-test|test-new/);
});

it('ignores a late approval from before the connection dropped while retry is pending', async () => {
  const files = await review();
  const href = jest.spyOn(HTMLAnchorElement.prototype, 'href', 'set');
  let approve!: (confirmed: boolean) => void;
  let finishRetry!: (session: WebSession) => void;
  jest.mocked(checkProvincePlan).mockReturnValueOnce(
    new Promise((done) => {
      approve = done;
    }),
  );
  current.mockReturnValueOnce(
    new Promise((done) => {
      finishRetry = done;
    }),
  );
  fireEvent.click(screen.getByRole('button', download));
  fireEvent(window, new Event('offline'));
  fireEvent(window, new Event('online'));
  const button = screen.getByRole('button', retry);
  fireEvent.click(button);
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(checkProvincePlan).toHaveBeenCalledTimes(2);
  await act(async () => approve(true));
  expect(button).toBeDisabled();
  expect(href).not.toHaveBeenCalled();
  await act(async () => finishRetry(session(undefined, [])));
  expect(files).toHaveLength(0);
  expect(href).not.toHaveBeenCalled();
  expect(screen.getByRole('button', refresh)).toBeVisible();
});

async function expectRefusedDownload(files: HTMLAnchorElement[]): Promise<void> {
  await requestDownload();
  expect(files).toHaveLength(0);
  expect(screen.getByRole('button', refresh)).toBeVisible();
  expect(document.body.textContent).not.toMatch(/private-test|other-test|test-other|test-new/);
  fireEvent.click(screen.getByRole('checkbox', insurance));
  fireEvent.click(screen.getByRole('checkbox', insurance));
  expect(screen.queryByRole('button', download)).toBeNull();
}

it('refuses a stale CSRF token before either directory read', async () => {
  const files = await review();
  current.mockResolvedValue({ ...session(), csrfToken: 'test-new' });
  await expectRefusedDownload(files);
  expect(current).toHaveBeenCalledTimes(1);
  expect(gateway).not.toHaveBeenCalled();
});

it('refuses the old review after an acting organization change with valid CSRF', async () => {
  const files = await review();
  current.mockResolvedValue(session('ORG-TEST-B'));
  await expectRefusedDownload(files);
  expectReviewReads();
});

it('reviews only edited modules against the fresh source and checks again on export', async () => {
  const { files, rerender } = await openDraft();
  fireEvent.click(screen.getByRole('checkbox', rfq));
  const fresh = ['parts', 'procurement', 'rewards', 'rfq'];
  loadBundle(fresh);
  await requestDownload();
  expect(files).toHaveLength(0);
  expect(document.activeElement).toContainElement(screen.getByRole('button', refresh));
  await refreshPlanner(rerender);
  expectReviewReads();
  expect(screen.getByText('افزودن در پیش‌نویس قبلی').nextElementSibling).toHaveTextContent('بیمه');
  expect(screen.getByText('حذف در پیش‌نویس قبلی').nextElementSibling).toHaveTextContent(rfq.name);
  expect(screen.getByText('ماژول‌های فعال در تنظیمات تازه').nextElementSibling).toHaveTextContent(
    'پاداش‌ها',
  );
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(screen.queryByRole('checkbox', insurance)).toBeNull();
  fireEvent.click(screen.getByRole('button', resume));
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  expect(screen.getByRole('checkbox', rfq)).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'پاداش‌ها' })).toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'مدیریت موجودی انبار' })).not.toBeChecked();
  gateway.mockClear();
  await requestDownload();
  expectReviewReads();
  expect(files).toHaveLength(1);
  expect(decodeURIComponent(files[0]!.href)).toBe(
    'data:application/json;charset=utf-8,' +
      JSON.stringify({
        format: 'province-change-v1',
        source: createHash('sha256')
          .update(JSON.stringify([profile.provinceId, fresh]))
          .digest('hex'),
        modules: ['insurance', 'parts', 'procurement', 'rewards'],
      }),
  );
  current.mockResolvedValue(session('ORG-TEST-B'));
  await requestDownload();
  expect(files).toHaveLength(1);
  expect(screen.getByRole('button', refresh)).toBeVisible();
});

it('does not export an edit that the fresh configuration already includes', async () => {
  const { files, rerender } = await openDraft();
  loadBundle([...profile.modules, 'insurance']);
  await requestDownload();
  await refreshPlanner(rerender);
  expect(screen.getByText('تنظیمات تازه با انتخاب‌های پیشنهادی یکسان است.')).toBeVisible();
  fireEvent.click(screen.getByRole('button', resume));
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(files).toHaveLength(0);
});

it('keeps RFQ edits visible for repair when grouped demands are no longer active', async () => {
  loadBundle(['parts', 'procurement']);
  const { files, rerender } = await openDraft();
  fireEvent.click(screen.getByRole('checkbox', rfq));
  loadBundle(['parts']);
  await requestDownload();
  await refreshPlanner(rerender);
  expect(screen.getByText('پیش‌نویس با تنظیمات تازه به اصلاح نیاز دارد.')).toBeVisible();
  expect(screen.getByText('تجمیع تقاضاها برای استعلام محرمانهٔ قیمت')).toBeVisible();
  fireEvent.click(screen.getByRole('button', resume));
  expect(screen.getByRole('checkbox', rfq)).toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' })).toBeChecked();
  const demands = screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' });
  expect(demands).not.toBeChecked();
  expect(screen.queryByRole('button', download)).toBeNull();
  fireEvent.click(demands);
  await requestDownload();
  expect(files).toHaveLength(1);
});

it('retains required operations even if the new source no longer provides them', async () => {
  const { files, rerender } = await openDraft();
  const operation = { name: 'ثبت سفارش مستقیم قطعات' };
  fireEvent.click(screen.getByRole('checkbox', operation));
  loadBundle(['procurement', 'rfq']);
  await requestDownload();
  await refreshPlanner(rerender);
  expect(screen.getByText(operation.name + ' (در پیشنهاد در دسترس نیست)')).toBeVisible();
  fireEvent.click(screen.getByRole('button', resume));
  expect(screen.getByRole('checkbox', operation)).toBeChecked();
  expect(screen.queryByRole('button', download)).toBeNull();
  const parts = screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' });
  fireEvent.click(within(screen.getByRole('alert')).getByRole('link'));
  expect(parts).toHaveFocus();
  fireEvent.click(parts);
  await requestDownload();
  expect(files).toHaveLength(1);
});

it.each<[string, () => void]>([
  ['another organization', () => current.mockResolvedValue(session('ORG-TEST-B'))],
  ['another login', () => current.mockResolvedValue(session(undefined, undefined, 'test-other'))],
  ['another verified administrator', () => directory(undefined, 'test-other')],
  [
    'a replacement session',
    () => current.mockResolvedValue({ ...session(), csrfToken: 'test-new' }),
  ],
  [
    'another province',
    () => {
      loadBundle(profile.modules, 'other-test-deployment');
      directory('other-test-deployment');
    },
  ],
])('never transfers edits to %s on refresh', async (_, change) => {
  const { files, rerender } = await openDraft();
  await retainDestination();
  change();
  await requestDownload();
  await refreshPlanner(rerender);
  expect(screen.queryByRole('button', resume)).toBeNull();
  expect(screen.queryByText('افزودن در پیش‌نویس قبلی')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  expect(screen.queryByRole('button', removeRequirement)).toBeNull();
  expect(screen.getByRole('checkbox', insurance)).not.toBeChecked();
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(files).toHaveLength(0);
});

it('ignores a late review approval after switching organizations', async () => {
  const { files, rerender } = await openDraft();
  loadBundle(['parts']);
  await requestDownload();
  const refreshed = await PlatformPage();
  mockRefresh.mockImplementationOnce(() => rerender(refreshed));
  let resolve!: (session: WebSession) => void;
  current.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole('button', refresh));
  });
  expect(screen.getByText('در حال بررسی دسترسی و تنظیمات استان…')).toBeVisible();
  expect(screen.queryByText('افزودن در پیش‌نویس قبلی')).toBeNull();
  current.mockResolvedValue(session('ORG-TEST-B'));
  rerender(await PlatformPage());
  await act(async () => {
    resolve(session());
  });
  expect(screen.queryByRole('button', resume)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  expect(screen.getByRole('checkbox', insurance)).not.toBeChecked();
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(files).toHaveLength(0);
});

it('hides retained edits until a successful recheck and lets the operator discard them', async () => {
  const { files, rerender } = await openDraft();
  current.mockResolvedValue(null);
  await requestDownload();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', refresh));
  });
  expect(screen.getByText('تأیید دسترسی و تنظیمات تازه ممکن نشد.')).toBeVisible();
  expect(screen.queryByText('افزودن در پیش‌نویس قبلی')).toBeNull();
  expect(screen.queryByRole('button', resume)).toBeNull();
  expect(screen.queryByRole('button', download)).toBeNull();
  current.mockResolvedValue(session());
  mockRefresh.mockClear();
  await refreshPlanner(rerender);
  expectReviewReads();
  fireEvent.click(screen.getByRole('button', { name: 'کنار گذاشتن تغییرات قبلی' }));
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  expect(screen.getByRole('checkbox', insurance)).not.toBeChecked();
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(files).toHaveLength(0);
});

it.each<[string, () => void]>([
  [
    'another province',
    () => {
      process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
        ...profile,
        provinceId: 'other-test-deployment',
      });
    },
  ],
  [
    'changed modules',
    () => {
      process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ ...profile, modules: ['parts'] });
    },
  ],
  [
    'changed installation companions',
    () => {
      process.env.RASTA_INSTALLED_OPERATIONS_FOR = profile.provinceId;
    },
  ],
  [
    'invalid settings',
    () => {
      process.env.RASTA_PROVINCE_PROFILE = 'private-test-invalid';
    },
  ],
  ['revoked administrator', () => current.mockResolvedValue(session(undefined, []))],
  [
    'read-only auditor',
    () =>
      current.mockResolvedValue({
        ...session(),
        accessToken: actingAccessToken('ORG-TEST-A', ['AUDITOR'], {
          realm_access: { roles: ['SYSTEM_ADMIN'] },
        }),
      }),
  ],
  ['different login', () => current.mockResolvedValue(session(undefined, undefined, 'test-other'))],
  ['changed identity', () => directory(undefined, 'test-other')],
  ['inactive identity', () => directory(undefined, undefined, 'SUSPENDED')],
  ['moved organization', () => directory('other-test-deployment')],
  ['revoked navigation', () => jest.mocked(prospectivePortalNavigation).mockReturnValue([])],
  ['unavailable directory', () => gateway.mockRejectedValue(new Error('private-test-failure'))],
  ['unavailable session', () => current.mockRejectedValue(new Error('private-test-failure'))],
])('requires a new review after %s without disclosing settings', async (_, change) => {
  const files = await review();
  change();
  await expectRefusedDownload(files);
});

it.each([download, { name: 'باز کردن سفارش‌ها در زبانهٔ جدید', exact: true }])(
  'discards an in-flight $name approval when the draft is edited, even if the change is undone',
  async (action) => {
    const files = await review();
    let resolve!: (session: WebSession) => void;
    current.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const button = screen.getByRole('button', action);
    current.mockClear();
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(current).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('checkbox', insurance));
    fireEvent.click(screen.getByRole('checkbox', insurance));
    await act(async () => {
      resolve(session());
    });
    expect(files).toHaveLength(0);
    await requestDownload();
    expect(files).toHaveLength(1);
  },
);

it('rejects forged CSRF, unknown fields and malformed review keys before directory access', async () => {
  gateway.mockClear();
  const input = { reviewKey: 'a'.repeat(64), csrfToken: session().csrfToken };
  expect(await checkProvincePlan(input, { providers: ['parts'] })).toBe(false);
  const excessive = Array.from({ length: 65 }, (_, index) => index.toString(16).padStart(64, '0'));
  for (const keys of [
    input.reviewKey,
    [],
    [input.reviewKey, input.reviewKey],
    excessive,
    [input.reviewKey, '/orders'],
    [input.reviewKey, { providers: ['insurance'] }],
  ]) {
    expect(await checkProvincePlan(input, keys)).toBe(false);
    expect(
      await openProvinceDestination({ ...input, entryKey: input.reviewKey }, 'retain', keys),
    ).toBeNull();
  }
  expect(
    await openProvinceDestination({ ...input, entryKey: input.reviewKey }, 'other'),
  ).toBeNull();
  for (const payload of [
    null,
    { ...input, csrfToken: 'test-other' },
    { ...input, modules: [] },
    { ...input, reviewKey: 'x' },
  ]) {
    expect(await checkProvincePlan(payload)).toBe(false);
  }
  for (const payload of [
    { ...input, entryKey: '//untrusted.test' },
    { ...input, entryKey: input.reviewKey, href: '/orders' },
    { ...input, entryKey: input.reviewKey, modules: [] },
    { ...input, entryKey: input.reviewKey, csrfToken: 'test-other' },
  ]) {
    expect(await openProvinceDestination(payload)).toBeNull();
  }
  expect(gateway).not.toHaveBeenCalled();
});
