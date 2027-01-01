import { parse as parseQuery } from 'node:querystring';

import { act, fireEvent, render, screen, within, type RenderResult } from '@testing-library/react';
import { axe } from 'jest-axe';
import type { ReactElement, ReactNode } from 'react';

import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { CONTEXT_PARAM } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext, pageHref } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { openSupplierBaseline } from '@/server/supplier-commands';
import type { SupplierReviewQueueItem } from '@/server/supplier-review-queue';
import type { QualificationRecord, SupplierDetail } from '@/server/suppliers';
import { startDeployment } from '@/test/procurement/deployment';
import { actingAccessToken } from '@/test/session-token';

import SupplierPage from '../[id]/page';
import SuppliersPage from '../page';
import SupplierReviewsPage from './page';
import { reviewNavigation, reviewQuery, type ReviewQuery } from './review-navigation';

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
const REVIEWER_ID = 'USR-REVIEWER-ID';
const OWNER = 'ORG-OWNER';
const SYSTEM = { realm_access: { roles: ['SYSTEM_ADMIN'] } };
const UNION_SESSION: WebSession = {
  subject: 'USR-REVIEWER',
  username: 'reviewer',
  organizationId: REVIEWER,
  accessToken: actingAccessToken(REVIEWER, ['UNION_ADMIN'], { rasta_uid: REVIEWER_ID }),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_900_000_000,
};
const SYSTEM_SESSION = {
  ...UNION_SESSION,
  accessToken: actingAccessToken(REVIEWER, ['OPERATOR'], { ...SYSTEM, rasta_uid: REVIEWER_ID }),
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
const THIRD = 'QLF_01J00000000000000000000003';
const FILTERS = { state: 'SUBMITTED', capability: 'GOODS_SUPPLY', limit: '1' } as const;
const THIRD_PAGE = {
  ...FILTERS,
  cursor: SECOND,
  history: `SUBMITTED.GOODS_SUPPLY.1.${FIRST}.${SECOND}`,
};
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

function respondCheckedProfile(
  qualifications: readonly Omit<QualificationRecord, 'evidenceCount'>[],
  checks = 1,
): void {
  const profile = { ...PROFILE, qualifications };
  respond(profile);
  for (let i = 0; i < checks; i += 1) respond(profile);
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
  it('marks the review queue as the current sidebar destination', async () => {
    respondPage();
    const page = await SupplierReviewsPage({ searchParams: Promise.resolve({}) });
    expect(page.props).toHaveProperty('sidebar.props.currentHref', INBOX);
  });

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
      expect.objectContaining({ path: `${QUEUE}?state=SUBMITTED&limit=20&actionable=true` }),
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
        path: `${QUEUE}?state=SUBMITTED&limit=1&actionable=true&capability=GOODS_SUPPLY&cursor=${FIRST}`,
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

    respondCheckedProfile([APPROVAL, { ...PENDING, id: SECOND }]);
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

    it('recovers the exact second page when the third empties after a profile visit', async () => {
      session.mockResolvedValue(reviewer);
      const start = new URL(pageHref(reviewer, INBOX, FILTERS), window.location.origin);
      respondPage([SUBMISSION], FIRST);
      const first = await openPage(start);
      const pageTwo = link('صفحه‌ی بعد');
      first.unmount();

      respondPage([{ ...SUBMISSION, id: SECOND }], SECOND);
      const second = await openPage(pageTwo);
      const pageThree = link('صفحه‌ی بعد');
      second.unmount();

      respondPage([{ ...SUBMISSION, id: THIRD }]);
      const third = await openPage(pageThree);
      expect(gateway).toHaveBeenLastCalledWith(
        expect.objectContaining({
          path: `${QUEUE}?state=SUBMITTED&limit=1&actionable=true&capability=GOODS_SUPPLY&cursor=${SECOND}`,
        }),
      );
      expect(link('صفحه‌ی قبل').href).toBe(pageTwo.href);
      expect(link('صفحه‌ی نخست').href).toBe(start.href);
      for (const label of ['تأییدشده', 'خدمات تعمیرگاهی', 'همه‌ی دسته‌ها']) {
        const filters = link(label).searchParams;
        expect(filters.has('cursor')).toBe(false);
        expect(filters.has('history')).toBe(false);
        expect(filters.get('limit')).toBe('1');
        expect(filters.get('ctx')).toBe(start.searchParams.get('ctx'));
      }
      const profile = link(/مشاهده‌ی درخواست/);
      expect(profile.hash).toBe(`#qualification-${THIRD}`);
      third.unmount();

      respondCheckedProfile([{ ...PENDING, id: THIRD }]);
      const details = await openPage(profile);
      const selected = within(document.getElementById(profile.hash.slice(1))!);
      expect(selected.getByText('تأیید صلاحیت…')).toBeVisible();
      expect(selected.getByText('رد صلاحیت…')).toBeVisible();
      const back = link('بازگشت به صف بررسی صلاحیت‌ها');
      expect(back.href).toBe(pageThree.href);
      details.unmount();

      respondPage();
      const emptied = await openPage(back);
      expect(screen.getByText('در این صفحه درخواستی نیست')).toBeVisible();
      expect(screen.queryByRole('link', { name: 'صفحه‌ی بعد' })).toBeNull();
      expect(screen.getByRole('link', { name: 'صفحه‌ی قبل' })).toHaveAttribute(
        'referrerpolicy',
        'no-referrer',
      );
      const previous = link('صفحه‌ی قبل');
      expect(previous.href).toBe(pageTwo.href);
      emptied.unmount();

      respondPage([{ ...SUBMISSION, id: SECOND }]);
      await openPage(previous);
      expect(gateway).toHaveBeenLastCalledWith(
        expect.objectContaining({
          path: `${QUEUE}?state=SUBMITTED&limit=1&actionable=true&capability=GOODS_SUPPLY&cursor=${FIRST}`,
        }),
      );
      expect(link('صفحه‌ی نخست').href).toBe(start.href);
      expect(link(/مشاهده‌ی درخواست/).hash).toBe(`#qualification-${SECOND}`);
    });

    it('restarts an emptied queue at the first page when the state changes', async () => {
      session.mockResolvedValue(reviewer);
      respondPage();
      const emptied = await openPage(pageHref(reviewer, INBOX, THIRD_PAGE));
      const approved = link('تأییدشده');
      emptied.unmount();

      respondPage();
      await openPage(approved);
      expect(gateway).toHaveBeenLastCalledWith(
        expect.objectContaining({
          path: `${QUEUE}?state=APPROVED&limit=1&capability=GOODS_SUPPLY`,
        }),
      );
      expect(screen.getByText('درخواستی با این فیلترها نیست')).toBeVisible();
      expect(screen.queryByRole('navigation', { name: 'صفحه‌های صف بررسی' })).toBeNull();
    });

    it('hides queue navigation and decisions for an applicant or a denied reviewer', async () => {
      const href = pageHref(reviewer, INBOX, THIRD_PAGE);
      session.mockResolvedValue({
        ...reviewer,
        accessToken: actingAccessToken(REVIEWER, ['SUPPLIER']),
      });
      const applicant = await openPage(href);
      expect(screen.getByText('به صف بررسی صلاحیت‌ها دسترسی ندارید.')).toBeVisible();
      expect(gateway).not.toHaveBeenCalled();
      expect(screen.queryByRole('navigation', { name: 'صفحه‌های صف بررسی' })).toBeNull();
      expect(applicant.container.innerHTML).not.toMatch(/QLF_|مشاهده‌ی درخواست|<form/);
      applicant.unmount();

      session.mockResolvedValue(reviewer);
      gateway.mockRejectedValueOnce(new GatewayRequestError(403, 'test-denial'));
      const denied = await openPage(href);
      expect(gateway).toHaveBeenCalledTimes(1);
      expect(screen.getByText('به صف بررسی صلاحیت‌ها دسترسی ندارید.')).toBeVisible();
      expect(screen.queryByRole('navigation', { name: 'صفحه‌های صف بررسی' })).toBeNull();
      expect(denied.container.innerHTML).not.toMatch(/QLF_|مشاهده‌ی درخواست|تلاش دوباره|<form/);
    });

    function expectSignedDecisions(qualificationId: string): void {
      const target = document.getElementById('qualification-' + qualificationId)!;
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
          qualificationId,
        });
        expect(fields.get(CSRF_FIELD)).toBe(reviewer.csrfToken);
        expect(fields.get(SUBMISSION_FIELD)).toBeTruthy();
        submissions.add(fields.get(SUBMISSION_FIELD)!);
      }
      expect(submissions.size).toBe(2);
    }

    it('offers the independent reviewer signed decisions only for the selected request', async () => {
      session.mockResolvedValue(reviewer);
      const href = await selectRequest();
      respondCheckedProfile([OTHER_PENDING, PENDING]);
      await openPage(href);
      expect(gateway).toHaveBeenCalledTimes(3);
      const sibling = document.getElementById('qualification-' + SECOND)!;
      expect(within(sibling).getByText('خدمات تعمیرگاهی')).toBeVisible();
      expect(sibling.querySelector('form')).toBeNull();
      expect(screen.queryByText('نمایش اسناد من')).toBeNull();
      expectSignedDecisions(FIRST);
    });

    it.each([REVIEWER_ID, UNION_SESSION.subject])(
      'offers neither decision from the queue to the former applicant recorded as %s',
      async (submittedBy) => {
        session.mockResolvedValue(reviewer);
        const href = await selectRequest();
        respond({ ...PROFILE, qualifications: [PENDING, OTHER_PENDING] });
        respond({ ...PROFILE, qualifications: [{ ...PENDING, submittedBy }, OTHER_PENDING] });
        const view = await openPage(href);
        expect(gateway).toHaveBeenCalledTimes(3);
        expectReadOnlyReview();
        expect(view.container.innerHTML).not.toContain(submittedBy);
        expect(screen.queryByText(/تلاش دوباره برای بررسی دسترسی/)).toBeNull();
      },
    );

    it.each([REVIEWER_ID, UNION_SESSION.subject])(
      'excludes only the former applicant’s own forms on direct visits (%s)',
      async (submittedBy) => {
        session.mockResolvedValue(reviewer);
        const own = { ...PENDING, submittedBy };
        respondCheckedProfile([own, OTHER_PENDING], 2);
        const view = await openPage(pageHref(reviewer, '/suppliers/' + PROFILE.id));
        expect(gateway).toHaveBeenCalledTimes(3);
        const denied = document.getElementById('qualification-' + FIRST)!;
        expect(denied.querySelector('form, input, button')).toBeNull();
        expect(view.container.innerHTML).not.toContain(submittedBy);
        expectSignedDecisions(SECOND);
      },
    );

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
    respondCheckedProfile([OTHER_PENDING, PENDING], 2);
    await openPage(pageHref(UNION_SESSION, '/suppliers/' + PROFILE.id));
    expect(gateway).toHaveBeenCalledTimes(3);
    expect(screen.getAllByText('تأیید صلاحیت…')).toHaveLength(2);
    expect(screen.getAllByText('رد صلاحیت…')).toHaveLength(2);
    expect(screen.queryByRole('link', { name: 'انتخاب درخواست دیگری از صف' })).toBeNull();
  });

  it.each(['queue', 'direct'])('rechecks unreadable %s access on a scoped retry', async (route) => {
    const href =
      route === 'queue'
        ? await selectRequest(pageHref(UNION_SESSION, INBOX, FILTERS))
        : new URL(pageHref(UNION_SESSION, '/suppliers/' + PROFILE.id), window.location.origin);
    respond(PROFILE);
    if (route === 'queue')
      gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test-outage'));
    else respond({ ...PROFILE, qualifications: [{ ...PENDING, submittedBy: null }] });
    const view = await openPage(href);
    expect(document.querySelector('li[id^="qualification-"] form')).toBeNull();
    const retry = screen.getByRole('link', { name: 'تلاش دوباره برای بررسی دسترسی' });
    expect(retry).toHaveAttribute('referrerpolicy', 'no-referrer');
    const target = new URL(retry.getAttribute('href')!, window.location.origin);
    if (route === 'direct') href.searchParams.set(CONTEXT_PARAM, pageContext(UNION_SESSION));
    href.hash = '';
    expect(target.href).toBe(href.href);
    view.unmount();
    respondCheckedProfile([PENDING]);
    await openPage(target);
    expect(screen.getByText('تأیید صلاحیت…')).toBeVisible();
    expect(screen.getByText('رد صلاحیت…')).toBeVisible();
    expect(screen.queryByText(/تلاش دوباره برای بررسی دسترسی/)).toBeNull();
  });

  it('keeps an independent request actionable while a sibling check recovers to a denial', async () => {
    const row = (id: string): HTMLElement => document.getElementById('qualification-' + id)!;
    const profile = { ...PROFILE, qualifications: [PENDING, OTHER_PENDING] };
    respond(profile);
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test-outage'));
    respond(profile);
    const view = await openPage(pageHref(UNION_SESSION, '/suppliers/' + PROFILE.id));
    expect(row(FIRST).querySelector('form, input, button')).toBeNull();
    const retry = link('تلاش دوباره برای بررسی دسترسی');
    expect(within(row(FIRST)).getByRole('link')).toHaveAttribute(
      'href',
      retry.pathname + retry.search,
    );
    expect(row(SECOND).querySelectorAll('form')).toHaveLength(2);
    view.unmount();

    const own = { ...PENDING, submittedBy: REVIEWER_ID };
    respondCheckedProfile([own, OTHER_PENDING], 2);
    await openPage(retry);
    expect(screen.queryByText(/تلاش دوباره برای بررسی دسترسی/)).toBeNull();
    expect(row(FIRST).querySelector('form, input, button')).toBeNull();
    expect(row(SECOND).querySelectorAll('form')).toHaveLength(2);
  });

  it.each([403, 404])(
    'keeps a private check returning %i read-only without retry',
    async (status) => {
      const href = await selectRequest();
      respond(PROFILE);
      gateway.mockRejectedValueOnce(new GatewayRequestError(status, 'test-denial'));
      await openPage(href);
      expectReadOnlyReview();
      expect(screen.queryByText(/تلاش دوباره برای بررسی دسترسی/)).toBeNull();
    },
  );

  it('withholds both forms when the request closes between profile and private check', async () => {
    const href = await selectRequest();
    respond(PROFILE);
    respond({ ...PROFILE, qualifications: [APPROVAL] });
    await openPage(href);
    expectReadOnlyReview();
    expect(screen.queryByText(/تلاش دوباره برای بررسی دسترسی/)).toBeNull();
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
    href.hash = '';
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

  it.each([
    ['changed state', { state: 'APPROVED' }],
    ['changed capability', { capability: 'CONTRACTING' }],
    ['changed page size', { limit: '2' }],
    ['missing cursor', { cursor: undefined }],
    ['different cursor', { cursor: THIRD }],
    ['foreign id', { history: THIRD_PAGE.history.replace(FIRST, PROFILE.id) }],
    ['duplicate cursor', { history: THIRD_PAGE.history.replace(FIRST, SECOND) }],
    ['out of order', { history: THIRD_PAGE.history.replace(FIRST, THIRD) }],
    ['empty history', { history: 'SUBMITTED.GOODS_SUPPLY.1.' }],
  ] as const)('rejects invalid history on the queue and profile (%s)', async (_, change) => {
    const params = { ...THIRD_PAGE, ...change };
    const queue = await openPage(pageHref(UNION_SESSION, INBOX, params));
    expect(screen.getByText(/فیلترهای صف معتبر نیست/)).toBeVisible();
    expect(link('نمایش درخواست‌های در انتظار بررسی').searchParams.has('history')).toBe(false);
    queue.unmount();

    await openPage(
      pageHref(UNION_SESSION, `/suppliers/${PROFILE.id}`, { ...params, fromReview: THIRD }),
    );
    expect(screen.queryByRole('link', { name: 'بازگشت به صف بررسی صلاحیت‌ها' })).toBeNull();
    expect(screen.queryByText(/تأیید صلاحیت…|رد صلاحیت…/)).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  });

  it('keeps history on retry and discards it when the acting organization changes', async () => {
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test-outage'));
    const outage = await openPage(pageHref(UNION_SESSION, INBOX, THIRD_PAGE));
    const retry = link('تلاش دوباره');
    expect(retry.searchParams.get('history')).toBe(THIRD_PAGE.history);
    outage.unmount();

    session.mockResolvedValue({
      ...SYSTEM_SESSION,
      organizationId: OWNER,
      accessToken: actingAccessToken(OWNER, ['OPERATOR'], SYSTEM),
    });
    const stale = await openPage(retry);
    expect(screen.getByText(/فیلترهای صف معتبر نیست/)).toBeVisible();
    expect(stale.container.innerHTML).not.toContain('QLF_');
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it('bounds history to the latest 16 cursors and keeps a safe route to the first page', () => {
    function read(href: string): ReviewQuery {
      const { searchParams } = new URL(href, window.location.origin);
      searchParams.delete('ctx');
      return reviewQuery.parse(Object.fromEntries(searchParams));
    }

    const ids = Array.from({ length: 17 }, (_, i) => `QLF_${String(i + 1).padStart(26, '0')}`);
    let query: ReviewQuery = FILTERS;
    for (const id of ids) query = read(reviewNavigation('test', query, id).nextHref!);
    expect(query.history).not.toContain(ids[0]);
    expect(
      reviewQuery.safeParse({
        ...query,
        history: `SUBMITTED.GOODS_SUPPLY.1.${ids.join('.')}`,
      }).success,
    ).toBe(false);
    for (const cursor of ids.slice(1, -1).reverse()) {
      query = read(reviewNavigation('test', query, null).previousHref!);
      expect(query.cursor).toBe(cursor);
    }
    const oldest = reviewNavigation('test', query, null);
    expect(oldest.previousHref).toBeUndefined();
    expect(read(oldest.firstHref!)).toEqual(FILTERS);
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

  it.each([
    'cursor=foreign',
    'limit=0',
    'state=SUBMITTED&state=APPROVED',
    'fromOrder=foreign',
    'history=a&history=b',
  ])('does not forward unsupported or ambiguous query %s', async (query) => {
    const base = pageHref(UNION_SESSION, INBOX, { capability: 'GOODS_SUPPLY' });
    await openPage(`${base}&${query}`);
    expect(screen.getByText(/فیلترهای صف معتبر نیست/)).toBeVisible();
    expect(gateway).not.toHaveBeenCalled();
    expect(link('نمایش درخواست‌های در انتظار بررسی').searchParams.has('cursor')).toBe(false);
  });
});
