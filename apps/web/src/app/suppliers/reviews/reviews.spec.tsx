import { parse as parseQuery } from 'node:querystring';

import { act, fireEvent, render, screen, within, type RenderResult } from '@testing-library/react';
import { axe } from 'jest-axe';
import type { ReactElement, ReactNode } from 'react';

import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageHref } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { openSupplierBaseline } from '@/server/supplier-commands';
import type { SupplierReviewQueueItem } from '@/server/supplier-review-queue';
import type { QualificationRecord, SupplierDetail } from '@/server/suppliers';
import { startDeployment } from '@/test/procurement/deployment';
import { actingAccessToken } from '@/test/session-token';

import SupplierPage from '../[id]/page';
import SuppliersPage from '../page';
import SupplierReviewsPage from './page';

const mockReplace = jest.fn();
jest.mock('next/navigation', () => ({
  ...jest.requireActual<typeof import('next/navigation')>('next/navigation'),
  useRouter: () => ({ replace: mockReplace }),
}));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock('@/app/inventory/inventory-actions', () => ({ submitInventoryCommand: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 'test-only-supplier-reviews'.repeat(2),
  }),
}));
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  sessionTemporarilyUnavailable: jest.fn(),
}));
jest.mock('@/server/province', () => ({ ...jest.requireActual('@/server/province') }));
jest.mock('@/server/unresolved-request', () => ({
  ...jest.requireActual('@/server/unresolved-request'),
  readUnresolved: jest.fn(async () => ({ kind: 'NONE' })),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));

const REVIEWER = 'ORG-REVIEWER';
const OWNER = 'ORG-OWNER';
const SYSTEM = { realm_access: { roles: ['SYSTEM_ADMIN'] } };
const UNION_SESSION: WebSession = {
  subject: 'USR-REVIEWER',
  username: 'reviewer',
  organizationId: REVIEWER,
  accessToken: actingAccessToken(REVIEWER, ['UNION_ADMIN']),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_900_000_000,
};
const SYSTEM_SESSION = {
  ...UNION_SESSION,
  accessToken: actingAccessToken(REVIEWER, ['OPERATOR'], SYSTEM),
};
const SUPPLIER_SESSION = {
  ...UNION_SESSION,
  organizationId: OWNER,
  accessToken: actingAccessToken(OWNER, ['SUPPLIER']),
};
const INBOX = '/suppliers/reviews';
const QUEUE = '/v1/suppliers/qualifications';
const FIRST = 'QLF_01J00000000000000000000001';
const SECOND = 'QLF_01J00000000000000000000002';
const SUMMARY = {
  id: FIRST,
  supplierId: 'SUP_01J00000000000000000000004',
  supplierDisplayName: 'تأمین‌کننده‌ی آزمایشی',
  capability: 'GOODS_SUPPLY',
  state: 'SUBMITTED',
  submittedAt: '2026-09-10T12:00:00.000Z',
  current: false,
} satisfies SupplierReviewQueueItem;
const SUBMISSION = {
  ...SUMMARY,
  supplierOrganizationId: OWNER,
  submittedBy: 'USR-SUBMITTER',
  statement: 'شرح خصوصی درخواست',
  evidence: [{ documentId: 'DOC-PRIVATE', label: 'مدرک خصوصی' }],
  decidedAt: null,
  decidedBy: null,
  decisionNote: null,
  rejectionReason: null,
};
const APPROVAL = {
  ...SUBMISSION,
  state: 'APPROVED',
  current: true,
  decidedAt: '2026-09-11T12:00:00.000Z',
  decidedBy: 'USR-DECIDER',
  decisionNote: 'یادداشت خصوصی',
};
const PENDING: QualificationRecord = { ...SUBMISSION, evidenceCount: 1 };
const OTHER_PENDING = { ...PENDING, id: SECOND, capability: 'WORKSHOP_SERVICE' };
const PROFILE: SupplierDetail = {
  id: SUMMARY.supplierId,
  organizationId: OWNER,
  displayName: SUMMARY.supplierDisplayName,
  status: 'ACTIVE',
  capabilities: [SUMMARY.capability],
  qualifiedFor: [],
  registeredAt: '2026-08-01T08:00:00.000Z',
  suspensions: [],
  qualifications: [PENDING],
};

const gateway = jest.mocked(callGateway);
const session = jest.mocked(currentSession);

function respond(data: unknown): void {
  gateway.mockResolvedValueOnce({ data, correlationId: 'test-read' });
}

function respondPage(items: unknown[] = [], nextCursor: string | null = null): void {
  respond({ items, nextCursor, hasMore: nextCursor !== null });
}

function link(name: string | RegExp): URL {
  const anchor = screen.getByRole('link', { name });
  return new URL(anchor.getAttribute('href')!, window.location.origin);
}

// Follow the actual URLs drawn by each page, with the real reader, filters,
// context tag, scope and decision gates. Only the gateway boundary supplies data.
async function openPage(href: URL | string = INBOX): Promise<RenderResult> {
  const url = new URL(href, window.location.origin);
  const searchParams = Promise.resolve(parseQuery(url.search.slice(1)));
  let page: ReactElement<{ children: ReactNode }>;
  if (url.pathname === '/suppliers') page = await SuppliersPage({ searchParams });
  else if (url.pathname === INBOX) page = await SupplierReviewsPage({ searchParams });
  else {
    const id = decodeURIComponent(url.pathname.slice('/suppliers/'.length));
    page = await SupplierPage({ params: Promise.resolve({ id }), searchParams });
  }
  return render(<>{page.props.children}</>);
}

async function selectRequest(queueUrl = INBOX): Promise<URL> {
  respondPage([SUBMISSION]);
  const view = await openPage(queueUrl);
  const href = link(/مشاهده‌ی درخواست/);
  view.unmount();
  return href;
}

function expectReadOnlyReview(): void {
  expect(screen.queryAllByText(/تأیید صلاحیت…|رد صلاحیت…/)).toHaveLength(0);
  expect(document.querySelector('li[id^="qualification-"] form')).toBeNull();
  const back = screen.getByRole('link', { name: 'انتخاب درخواست دیگری از صف' });
  expect(back).toBeVisible();
  expect(back).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(link('انتخاب درخواست دیگری از صف').href).toBe(link('بازگشت به صف بررسی صلاحیت‌ها').href);
}

beforeEach(() => {
  startDeployment(JSON.stringify({ provinceId: 'test', modules: ['parts'] }));
  session.mockResolvedValue(UNION_SESSION);
  mockReplace.mockClear();
  gateway.mockReset().mockRejectedValue(new Error('unexpected gateway read'));
});

afterEach(() => {
  expect(callGatewayWrite).not.toHaveBeenCalled();
  jest.restoreAllMocks();
});

describe('supplier review inbox', () => {
  it.each([
    ['union', UNION_SESSION],
    ['system', SYSTEM_SESSION],
  ] as const)('opens pending requests from the directory for a %s reviewer', async (_, viewer) => {
    session.mockResolvedValue(viewer);
    respondPage();
    const directory = await openPage('/suppliers');
    const entry = link('صف بررسی صلاحیت‌ها');
    expect(entry.pathname).toBe(INBOX);
    directory.unmount();

    respondPage([SUBMISSION]);
    const { container } = await openPage(entry);
    expect(gateway).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: `${QUEUE}?state=SUBMITTED&limit=20` }),
    );
    expect(screen.getByRole('link', { name: 'در انتظار بررسی' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByRole('heading', { name: SUMMARY.supplierDisplayName })).toBeVisible();
    expect(link(/مشاهده‌ی درخواست/).pathname).toBe(`/suppliers/${PROFILE.id}`);
    expect(container.innerHTML).not.toMatch(
      /DOC-PRIVATE|مدرک خصوصی|شرح خصوصی|USR-SUBMITTER|ORG-OWNER/,
    );
    expect(container.querySelector('form')).toBeNull();
    if (viewer === UNION_SESSION) expect(await axe(container)).toHaveNoViolations();
  });

  it.each([
    ['a supplier', SUPPLIER_SESSION],
    [
      'a system administrator with the auditor role',
      { ...SYSTEM_SESSION, accessToken: actingAccessToken(REVIEWER, ['AUDITOR'], SYSTEM) },
    ],
  ] as const)(
    'hides discovery from %s and denies a direct read without a gateway call',
    async (_, viewer) => {
      session.mockResolvedValue(viewer);
      respondPage();
      const directory = await openPage('/suppliers');
      expect(screen.queryByRole('link', { name: 'صف بررسی صلاحیت‌ها' })).toBeNull();
      directory.unmount();
      gateway.mockClear();
      await openPage();
      expect(screen.getByText('به صف بررسی صلاحیت‌ها دسترسی ندارید.')).toBeVisible();
      expect(gateway).not.toHaveBeenCalled();
    },
  );

  it.each([
    { match: 'empty', rows: [], visible: true },
    { match: 'own', rows: [{ ...PROFILE, organizationId: REVIEWER }], visible: true },
    { match: 'foreign', rows: [PROFILE], visible: false },
  ])(
    'checks inbox discovery for a supplier reviewer after an organization lookup ($match)',
    async ({ rows, visible }) => {
      const viewer = {
        ...UNION_SESSION,
        accessToken: actingAccessToken(REVIEWER, ['SUPPLIER', 'UNION_ADMIN']),
      };
      session.mockResolvedValue(viewer);
      respondPage();
      respondPage(rows);
      await openPage(pageHref(viewer, '/suppliers', { capability: 'GOODS_SUPPLY' }));
      expect(gateway).toHaveBeenCalledTimes(2);
      const entry = screen.queryByRole('link', { name: 'صف بررسی صلاحیت‌ها' });
      if (visible) expect(entry).toBeVisible();
      else expect(entry).toBeNull();
    },
  );

  it('hides the inbox when supplier review is disabled for this deployment', async () => {
    startDeployment(JSON.stringify({ provinceId: 'test', modules: ['inventory'] }));
    respondPage();
    const directory = await openPage('/suppliers');
    expect(screen.queryByRole('link', { name: 'صف بررسی صلاحیت‌ها' })).toBeNull();
    directory.unmount();
    gateway.mockClear();
    await openPage();
    expect(screen.getByText('به صف بررسی صلاحیت‌ها دسترسی ندارید.')).toBeVisible();
    expect(gateway).not.toHaveBeenCalled();
  });

  it('discards the previous organization’s queue cursor before a new reviewer can read it', async () => {
    const href = pageHref(UNION_SESSION, INBOX, { state: 'APPROVED', cursor: FIRST });
    session.mockResolvedValue({
      ...SYSTEM_SESSION,
      organizationId: OWNER,
      accessToken: actingAccessToken(OWNER, ['OPERATOR'], SYSTEM),
    });
    await openPage(href);
    expect(screen.getByText(/فیلترهای صف معتبر نیست/)).toBeVisible();
    const reset = link('نمایش درخواست‌های در انتظار بررسی');
    expect(reset.searchParams.has('cursor')).toBe(false);
    expect(reset.searchParams.has('state')).toBe(false);
    expect(gateway).not.toHaveBeenCalled();
  });

  it('rechecks authority in the reader even if the page saw a reviewer', async () => {
    session.mockResolvedValueOnce(UNION_SESSION).mockResolvedValue(SUPPLIER_SESSION);
    await openPage();
    expect(screen.getByText('به صف بررسی صلاحیت‌ها دسترسی ندارید.')).toBeVisible();
    expect(gateway).not.toHaveBeenCalled();
  });

  it('rejects a stale organization tag and a lost review role on the way to the record', async () => {
    const href = await selectRequest();
    gateway.mockClear();
    session.mockResolvedValue({
      ...SUPPLIER_SESSION,
      accessToken: actingAccessToken(OWNER, ['OPERATOR'], SYSTEM),
    });
    const switched = await openPage(href);
    expect(screen.queryByText(PROFILE.displayName)).toBeNull();
    switched.unmount();
    session.mockResolvedValue({
      ...UNION_SESSION,
      accessToken: actingAccessToken(REVIEWER, ['SUPPLIER']),
    });
    await openPage(href);
    expect(screen.queryByText(PROFILE.displayName)).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  });

  it('keeps server filters across pages and discards the cursor on filter changes', async () => {
    respondPage([SUBMISSION], FIRST);
    const first = await openPage(
      pageHref(UNION_SESSION, INBOX, { capability: 'GOODS_SUPPLY', limit: '1' }),
    );
    const next = link('صفحه‌ی بعد');
    expect(next.searchParams.get('cursor')).toBe(FIRST);
    first.unmount();
    respondPage([{ ...SUBMISSION, id: SECOND }]);
    const second = await openPage(next);
    expect(gateway).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: `${QUEUE}?state=SUBMITTED&limit=1&capability=GOODS_SUPPLY&cursor=${FIRST}`,
      }),
    );
    expect(screen.queryByRole('link', { name: 'صفحه‌ی بعد' })).toBeNull();
    for (const label of ['صفحه‌ی نخست', 'تأییدشده', 'خدمات تعمیرگاهی', 'همه‌ی دسته‌ها']) {
      expect(link(label).searchParams.has('cursor')).toBe(false);
    }
    expect(link('همه‌ی دسته‌ها').searchParams.has('capability')).toBe(false);
    expect(link('خدمات تعمیرگاهی').searchParams.get('state')).toBe('SUBMITTED');
    const approved = link('تأییدشده');
    second.unmount();
    respondPage([APPROVAL]);
    const { container } = await openPage(approved);
    expect(gateway).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: `${QUEUE}?state=APPROVED&limit=1&capability=GOODS_SUPPLY` }),
    );
    expect(screen.getByText('در حال حاضر معتبر')).toBeVisible();
    expect(container.innerHTML).not.toMatch(/یادداشت خصوصی|DOC-PRIVATE|USR-DECIDER/);
  });

  it('targets the exact request among repeated capabilities and returns to the same queue page', async () => {
    respondPage([{ ...SUBMISSION, id: SECOND }]);
    const url = pageHref(UNION_SESSION, INBOX, {
      state: 'SUBMITTED',
      capability: 'GOODS_SUPPLY',
      cursor: FIRST,
    });
    const queue = await openPage(url);
    const href = link(/مشاهده‌ی درخواست/);
    expect(href.hash).toBe(`#qualification-${SECOND}`);
    queue.unmount();

    respond({ ...PROFILE, qualifications: [{ ...APPROVAL }, { ...PENDING, id: SECOND }] });
    await openPage(href);
    const target = document.getElementById(href.hash.slice(1))!;
    expect(target).toHaveAttribute('tabindex', '-1');
    target.focus();
    expect(target).toHaveFocus();
    expect(within(target).getByText('تأیید صلاحیت…')).toBeVisible();
    expect(within(target).getByText('رد صلاحیت…')).toBeVisible();
    expect(within(target).queryByText(APPROVAL.decisionNote)).toBeNull();
    const back = link('بازگشت به صف بررسی صلاحیت‌ها');
    expect(back.pathname).toBe(INBOX);
    expect(back.searchParams).toEqual(new URL(url, window.location.origin).searchParams);
  });

  describe.each([
    { device: 'desktop', width: 1280, reviewer: UNION_SESSION },
    { device: 'mobile', width: 390, reviewer: SYSTEM_SESSION },
  ])('$device supplier details', ({ device, width, reviewer }) => {
    beforeEach(() => {
      jest.replaceProperty(window, 'innerWidth', width);
    });

    function activate(control: HTMLElement): void {
      if (device === 'mobile') {
        fireEvent.touchStart(control);
        fireEvent.touchEnd(control);
      } else {
        control.focus();
        expect(control).toHaveFocus();
      }
      fireEvent.click(control);
    }

    it('offers the independent reviewer signed decisions only for the selected request', async () => {
      session.mockResolvedValue(reviewer);
      const href = await selectRequest();
      respond({ ...PROFILE, qualifications: [OTHER_PENDING, PENDING] });
      await openPage(href);
      const sibling = document.getElementById('qualification-' + SECOND)!;
      expect(within(sibling).getByText('خدمات تعمیرگاهی')).toBeVisible();
      expect(sibling.querySelector('form')).toBeNull();
      expect(screen.queryByText('نمایش اسناد من')).toBeNull();

      const target = document.getElementById(href.hash.slice(1))!;
      const submissions = new Set<FormDataEntryValue>();
      for (const [label, command] of [
        ['تأیید صلاحیت…', 'APPROVE_QUALIFICATION'],
        ['رد صلاحیت…', 'REJECT_QUALIFICATION'],
      ] as const) {
        const summary = screen.getByText(label);
        expect(target).toContainElement(summary);
        activate(summary);
        const form = summary.closest('details')!.querySelector('form')!;
        expect(form).toBeVisible();
        const fields = new FormData(form);
        expect(openSupplierBaseline(reviewer, fields.get(BASELINE_FIELD), command)).toMatchObject({
          supplierId: PROFILE.id,
          qualificationId: FIRST,
        });
        expect(fields.get(CSRF_FIELD)).toBe(reviewer.csrfToken);
        expect(fields.get(SUBMISSION_FIELD)).toBeTruthy();
        submissions.add(fields.get(SUBMISSION_FIELD)!);
      }
      expect(submissions.size).toBe(2);
    });

    it('keeps the applicant’s private document picker on the ordinary profile', async () => {
      session.mockResolvedValue(SUPPLIER_SESSION);
      respond(PROFILE);
      respond({
        supplierId: PROFILE.id,
        organizationId: OWNER,
        status: 'UNAVAILABLE',
        reason: 'INSUFFICIENT_DATA',
      });
      const profile = pageHref(SUPPLIER_SESSION, '/suppliers/' + PROFILE.id);
      await openPage(profile);
      expect(screen.queryAllByText(/تأیید صلاحیت…|رد صلاحیت…/)).toHaveLength(0);
      const pick = screen.getByRole('button', { name: 'نمایش اسناد من' });
      await act(async () => activate(pick));
      expect(mockReplace).toHaveBeenCalledWith(
        pageHref(SUPPLIER_SESSION, '/suppliers/' + PROFILE.id, { pickEvidence: '1' }),
        { scroll: false },
      );
    });

    it('never falls back to another pending request after the selection disappears', async () => {
      session.mockResolvedValue(reviewer);
      const href = await selectRequest();
      respond({ ...PROFILE, qualifications: [{ ...PENDING, id: SECOND }] });
      await openPage(href);
      expect(screen.getByText(/درخواست انتخاب‌شده در این پرونده پیدا نشد/)).toBeVisible();
      expectReadOnlyReview();
    });

    it('refuses own-case decisions after acquiring another membership, even as system admin', async () => {
      session.mockResolvedValue(reviewer);
      const href = await selectRequest();
      session.mockResolvedValue({
        ...SYSTEM_SESSION,
        accessToken: actingAccessToken(REVIEWER, ['OPERATOR'], {
          ...SYSTEM,
          org_ids: [REVIEWER, OWNER],
          org_roles: [`${REVIEWER}:OPERATOR`, `${OWNER}:SUPPLIER`],
        }),
      });
      respond({ ...PROFILE, qualifications: [PENDING, OTHER_PENDING] });
      await openPage(href);
      const target = document.getElementById(href.hash.slice(1))!;
      expect(within(target).getByText(/سازمان شما صاحب این پرونده است/)).toBeVisible();
      expect(screen.queryByText(/تأیید صلاحیت…|رد صلاحیت…/)).toBeNull();
      expectReadOnlyReview();
    });
  });

  it('preserves independent decisions on direct visits outside the queue', async () => {
    respond({ ...PROFILE, qualifications: [OTHER_PENDING, PENDING] });
    await openPage(pageHref(UNION_SESSION, '/suppliers/' + PROFILE.id));
    expect(screen.getAllByText('تأیید صلاحیت…')).toHaveLength(2);
    expect(screen.getAllByText('رد صلاحیت…')).toHaveLength(2);
    expect(screen.queryByRole('link', { name: 'انتخاب درخواست دیگری از صف' })).toBeNull();
  });

  it('uses the live status after another reviewer has already decided', async () => {
    const href = await selectRequest();
    respond({ ...PROFILE, qualifications: [APPROVAL, OTHER_PENDING] });
    await openPage(href);
    const target = document.getElementById(href.hash.slice(1))!;
    expect(within(target).getByText(/وضعیت درخواست با آنچه در صف دیدید تفاوت دارد/)).toBeVisible();
    expect(within(target).queryByText(/تأیید صلاحیت…|رد صلاحیت…/)).toBeNull();
    expect(within(target).getByText('تأییدشده')).toBeVisible();
    expectReadOnlyReview();
  });

  it('keeps a historical selection read-only even with another pending request', async () => {
    const approved = { ...APPROVAL, id: SECOND };
    respondPage([approved]);
    const url = pageHref(UNION_SESSION, INBOX, { state: 'APPROVED', cursor: FIRST, limit: '1' });
    const queue = await openPage(url);
    const href = link(/مشاهده‌ی درخواست/);
    queue.unmount();
    respond({ ...PROFILE, qualifications: [approved, { ...OTHER_PENDING, id: FIRST }] });
    await openPage(href);
    expectReadOnlyReview();
    expect(link('انتخاب درخواست دیگری از صف').searchParams).toEqual(
      new URL(url, window.location.origin).searchParams,
    );
  });

  it('never promotes a historical selection to a pending decision', async () => {
    respondPage([APPROVAL]);
    const queue = await openPage(pageHref(UNION_SESSION, INBOX, { state: 'APPROVED' }));
    const href = link(/مشاهده‌ی درخواست/);
    queue.unmount();
    respond({ ...PROFILE, qualifications: [PENDING, OTHER_PENDING] });
    await openPage(href);
    expectReadOnlyReview();
    expect(link('انتخاب درخواست دیگری از صف').searchParams.get('state')).toBe('APPROVED');
  });

  it.each([
    ['changed capability', { capability: 'CONTRACTING' }],
    ['already current', { current: true }],
    ['decision date', { decidedAt: APPROVAL.decidedAt }],
    ['decision note', { decisionNote: APPROVAL.decisionNote }],
    ['rejection reason', { rejectionReason: 'علت رد' }],
  ] as const)('refuses inconsistent submission data (%s)', async (_, change) => {
    const href = await selectRequest(
      pageHref(UNION_SESSION, INBOX, { capability: SUMMARY.capability }),
    );
    respond({ ...PROFILE, qualifications: [{ ...PENDING, ...change }, OTHER_PENDING] });
    await openPage(href);
    expectReadOnlyReview();
    expect(link('انتخاب درخواست دیگری از صف').searchParams.get('capability')).toBe(
      SUMMARY.capability,
    );
  });

  it('retains the selected application on a retry of the profile read', async () => {
    const href = await selectRequest();
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test-outage'));
    await openPage(href);
    expect(link(/تلاش دوباره برای دریافت پرونده/).href).toBe(href.href);
    expect(screen.queryByText(/تأیید صلاحیت…|رد صلاحیت…/)).toBeNull();
  });

  it('warns when the selected request is no longer in the record', async () => {
    const href = await selectRequest();
    respond({ ...PROFILE, qualifications: [] });
    await openPage(href);
    expect(screen.getByText(/درخواست انتخاب‌شده در این پرونده پیدا نشد/)).toBeVisible();
    expect(document.getElementById(href.hash.slice(1))).toBeNull();
    expect(screen.queryByText(/تأیید صلاحیت…|رد صلاحیت…/)).toBeNull();
    expectReadOnlyReview();
  });

  it('refuses an unknown capability even when the queue has no category filter', async () => {
    const href = await selectRequest();
    respond({ ...PROFILE, qualifications: [{ ...PENDING, capability: 'UNKNOWN' }, OTHER_PENDING] });
    await openPage(href);
    expectReadOnlyReview();
  });

  it('distinguishes an empty filter from an exhausted page and keeps navigation available', async () => {
    respondPage();
    const empty = await openPage();
    expect(screen.getByText('درخواستی با این فیلترها نیست')).toBeVisible();
    expect(link('ردشده').searchParams.get('state')).toBe('REJECTED');
    empty.unmount();
    respondPage();
    await openPage(pageHref(UNION_SESSION, INBOX, { cursor: FIRST }));
    expect(screen.getByText('در این صفحه درخواستی نیست')).toBeVisible();
    expect(link('صفحه‌ی نخست').searchParams.has('cursor')).toBe(false);
  });

  it('shows a service denial without rows or a retry', async () => {
    gateway.mockRejectedValueOnce(new GatewayRequestError(403, 'test-denial'));
    await openPage();
    expect(screen.getByText('به صف بررسی صلاحیت‌ها دسترسی ندارید.')).toBeVisible();
    expect(screen.queryByRole('link', { name: /تلاش دوباره|مشاهده‌ی درخواست/ })).toBeNull();
  });

  it('never draws rows or a link for a cursor that skips beyond the last validated row', async () => {
    respondPage([SUBMISSION], SECOND);
    await openPage(pageHref(UNION_SESSION, INBOX, { limit: '1' }));
    expect(screen.getByText(/صف بررسی صلاحیت‌ها خوانده نشد/)).toBeVisible();
    expect(screen.queryByText(SUMMARY.supplierDisplayName)).toBeNull();
    expect(screen.queryByRole('link', { name: 'صفحه‌ی بعد' })).toBeNull();
    expect(link('تلاش دوباره').searchParams.has('cursor')).toBe(false);
  });

  it('preserves a validated page for retry when the gateway is unavailable', async () => {
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test-outage'));
    const href = pageHref(UNION_SESSION, INBOX, { state: 'REJECTED', cursor: FIRST });
    await openPage(href);
    expect(screen.getByText(/صف بررسی صلاحیت‌ها خوانده نشد/)).toBeVisible();
    expect(link('تلاش دوباره').searchParams).toEqual(
      new URL(href, window.location.origin).searchParams,
    );
    expect(screen.queryByText('درخواستی با این فیلترها نیست')).toBeNull();
  });

  it.each(['cursor=foreign', 'limit=0', 'state=SUBMITTED&state=APPROVED', 'fromOrder=foreign'])(
    'does not forward unsupported or ambiguous query %s',
    async (query) => {
      const base = pageHref(UNION_SESSION, INBOX, { capability: 'GOODS_SUPPLY' });
      await openPage(`${base}&${query}`);
      expect(screen.getByText(/فیلترهای صف معتبر نیست/)).toBeVisible();
      expect(gateway).not.toHaveBeenCalled();
      expect(link('نمایش درخواست‌های در انتظار بررسی').searchParams.has('cursor')).toBe(false);
    },
  );
});
