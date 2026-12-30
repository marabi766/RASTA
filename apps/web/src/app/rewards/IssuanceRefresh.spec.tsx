import { Readable } from 'node:stream';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { Suspense, use, useEffect, useState } from 'react';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type * as Transport from '@/server/credential-fetch';
import { credentialFetch } from '@/server/credential-fetch';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import type { IssuanceNavigation } from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { nonStandardSpelling } from '@/test/orthography';
import {
  empty,
  fixture,
  issuanceUrl,
  issued,
  issuedStatement,
  member,
  mixed,
  reversedStatement,
  revoked,
} from '@/test/reward-issuance';
import {
  absentOutcome,
  beforeReversal,
  cappedCompensatedPageUrl,
  cappedRetainedPageUrl,
  firstIssuanceOutcomes,
  firstRevocations,
  firstRevokedOutcomes,
  issuanceOutcomesUrl,
  issuancePageUrl,
  issuedAfterCompensation,
  issuedBreakdown,
  lastRevocations,
  lastRevokedOutcomes,
  preAwardRevocation,
  retainedPageUrl,
  reversedBreakdown,
  revocationsUrl,
  revokedOutcomesUrl,
  stubReads,
} from './__tests__/issuance-history.fixture';
import { IssuanceRefresh } from './IssuanceRefresh';
import RewardsPage from './page';

const mockRefresh = jest.fn();
const mockReplace = jest.fn<void, [string, { scroll: boolean }]>();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mockRefresh, replace: mockReplace }),
  unstable_rethrow: jest.fn(),
}));
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: jest.fn(),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test:3000',
    WEB_SESSION_SECRET: 'test-only-issuance-context',
  }),
}));
jest.mock('@/server/credential-fetch', () => ({
  ...jest.requireActual<typeof Transport>('@/server/credential-fetch'),
  credentialFetch: jest.fn(),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));

const gateway = jest.mocked(credentialFetch);
const button = { name: 'به‌روزرسانی سابقهٔ صدور' };
const compensated = {
  source: 'FIXTURE',
  history: [{ ...issued, compensationPoints: -issued.originalPoints, remainingPoints: 0 }, revoked],
  summary: { originalPoints: '14346', compensationPoints: '-14346', remainingPoints: '0' },
};

// jsdom lacks timeout signals. The transport double answers synchronously.
beforeAll(() => {
  AbortSignal.timeout ??= () => new AbortController().signal;
});

beforeEach(() => {
  gateway.mockReset();
  mockRefresh.mockReset();
  mockReplace.mockReset();
});

// jsdom lacks Response. Keep the real gateway's body reader and schema checks.
function json(data: unknown, init?: ResponseInit): Response {
  const status = init?.status ?? 200;
  return {
    status,
    ok: status === 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    body: Readable.toWeb(Readable.from([Buffer.from(JSON.stringify(data))])),
  } as unknown as Response;
}

async function page(
  data: unknown,
  session: WebSession = member(),
  status = 200,
  filter: NonNullable<IssuanceNavigation['issuance']> | 'all' = 'retained',
): Promise<React.JSX.Element> {
  jest.mocked(currentSession).mockResolvedValue(session);
  stubReads(gateway, session, data, status, json);
  const searchParams = Promise.resolve({
    ctx: pageContext(session),
    ...(filter !== 'all' && { issuance: filter }),
  });
  return RewardsPage({ searchParams });
}

function issuanceRegion(): HTMLElement {
  return screen.getByRole('region', { name: /امتیازهای من از صدور بیمه‌نامه.*شبیه‌سازی/ });
}

const statements = { name: 'مشاهدهٔ صورت‌حساب صدورهای انتخاب‌شده' };
const statementList = { name: 'صورت‌حساب صدورهای انتخاب‌شده' };
const refreshStatements = { name: 'به‌روزرسانی صورت‌حساب‌ها' };

describe('selected issuance reads', () => {
  const check = { name: 'بررسی صدورهای انتخاب‌شده' };
  const retry = { name: 'تلاش دوباره برای بررسی گروهی' };
  const results = { name: 'نتیجهٔ بررسی صدورهای انتخاب‌شده' };
  const first = { issuanceId: issued.issuanceId, outcome: issuedBreakdown };
  const second = { issuanceId: revoked.issuanceId, outcome: reversedBreakdown };
  const reply = { source: 'FIXTURE', items: [first, second] };
  const firstStatement = { name: 'مشاهدهٔ صورت‌حساب صدور ۱' };
  const secondStatement = { name: 'مشاهدهٔ صورت‌حساب صدور ۲' };
  const posted = { issuanceId: issued.issuanceId, statement: issuedStatement };
  const offset = { issuanceId: revoked.issuanceId, statement: reversedStatement };
  const reads = [
    {
      path: 'outcomes',
      check,
      retry,
      results,
      first,
      second,
      corrected: { ...first, outcome: issuedAfterCompensation },
    },
    {
      path: 'statements',
      check: statements,
      retry: { name: 'تلاش دوباره برای دریافت صورت‌حساب‌ها' },
      results: statementList,
      first: posted,
      second: offset,
      corrected: {
        ...posted,
        statement: { ...issuedStatement, compensationPoints: '-12345', remainingPoints: '0' },
      },
    },
  ];

  function group(): ReturnType<typeof within> {
    return within(screen.getByRole('region', { name: 'بررسی گروهی صدورها' }));
  }

  function choice(number: string): HTMLElement {
    return within(issuanceRegion()).getByRole('checkbox', { name: 'انتخاب صدور ' + number });
  }

  it.each(reads)('reads owner $path once in visible order without leaking IDs', async (read) => {
    const { path, check, results, first, second } = read;
    const session = member();
    render(await page(fixture, session, 200, 'all'));
    fireEvent.click(within(issuanceRegion()).getByText('جزئیات ۲ مورد صدور'));
    expect(group().getByRole('button', check)).toBeDisabled();
    fireEvent.click(choice('۲'));
    fireEvent.click(choice('۱'));
    gateway.mockClear().mockResolvedValueOnce(json({ source: 'FIXTURE', items: [first, second] }));
    fireEvent.click(group().getByRole('button', check));
    const list = await group().findByRole('list', results);
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    if (path === 'statements') {
      expect(list.closest('[dir="rtl"]')).not.toBeNull();
      expect(within(list).queryByRole('button')).toBeNull();
      expect(rows[0]).toHaveTextContent(
        /صدور ۱.*امتیاز ثبت‌شده پس از اعمال سقف.*۱۲٬۳۴۵.*اصلاح بابت ابطال.*۰.*امتیاز باقی‌مانده.*۱۲٬۳۴۵/,
      );
      expect(rows[1]).toHaveTextContent(/صدور ۲.*۲٬۰۰۱.*−۲٬۰۰۱.*۰/);
      expect(list).not.toHaveTextContent(/۱۵٬۰۰۰|۲٬۶۵۵|۵٬۰۰۰|۲٬۹۹۹/);
      expect(group().getByRole('status')).toHaveTextContent(
        /واجد شرایط بودن به‌تنهایی به معنای ثبت امتیاز نیست/,
      );
    } else {
      expect(rows[0]).toHaveTextContent(/صدور ۱.*۱۵٬۰۰۰.*−۲٬۶۵۵.*۱۲٬۳۴۵/);
      expect(rows[1]).toHaveTextContent(/صدور ۲.*۵٬۰۰۰.*−۲٬۹۹۹.*۲٬۰۰۱.*−۲٬۰۰۱.*۰/);
    }
    expect(group().getByRole('status')).toHaveTextContent(
      /شبیه‌سازی.*قابل خرج یا تبدیل به اعتبار نیستند/,
    );
    expect(gateway).toHaveBeenCalledTimes(1);
    const [url, init] = gateway.mock.calls[0]!;
    expect(String(url)).toBe(issuanceUrl + '/' + path);
    expect(init).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      body: JSON.stringify({ issuanceIds: [issued.issuanceId, revoked.issuanceId] }),
    });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
    expect(headers.get('x-organization-id')).toBe(session.organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
    expect(issuanceRegion().innerHTML).not.toMatch(
      /private-|issuanceId|recheckRef|matchKey|USR-TEST|ORG-A|ریال/,
    );
    expect(nonStandardSpelling(issuanceRegion().innerHTML)).toBeNull();
    fireEvent.click(choice('۱'));
    expect(group().queryByRole('list', results)).toBeNull();
  });

  it('distinguishes a private miss from pre-award revocation without inventing point values', async () => {
    render(await page(fixture, member(), 200, 'all'));
    fireEvent.click(within(issuanceRegion()).getByText('جزئیات ۲ مورد صدور'));
    fireEvent.click(choice('۱'));
    fireEvent.click(choice('۲'));
    gateway.mockClear().mockResolvedValueOnce(
      json({
        ...reply,
        items: [
          { ...first, outcome: absentOutcome.outcome },
          { ...second, outcome: preAwardRevocation.outcome },
        ],
      }),
    );
    fireEvent.click(group().getByRole('button', check));
    const list = await group().findByRole('list', results);
    expect(list).toHaveTextContent(
      /صدور ۱.*نتیجه‌ای برای این صدور در سابقهٔ شما پیدا نشد.*صدور ۲.*پیش از ثبت امتیاز باطل شد/,
    );
    expect(list.querySelector('dl')).toBeNull();
    expect(within(list).queryByRole('button')).toBeNull();
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  async function openOutcomes(
    outcome: typeof issuedBreakdown | typeof issuedAfterCompensation = issuedBreakdown,
  ): Promise<{ view: ReturnType<typeof render>; firstRow: HTMLElement; secondRow: HTMLElement }> {
    const view = render(await page(fixture, member(), 200, 'all'));
    fireEvent.click(within(issuanceRegion()).getByText('جزئیات ۲ مورد صدور'));
    fireEvent.click(choice('۲'));
    fireEvent.click(choice('۱'));
    gateway
      .mockClear()
      .mockResolvedValueOnce(json({ ...reply, items: [{ ...first, outcome }, second] }));
    fireEvent.click(group().getByRole('button', check));
    const rows = within(await group().findByRole('list', results)).getAllByRole('listitem');
    return { view, firstRow: rows[0]!, secondRow: rows[1]! };
  }

  it('reads just the signed outcome in display order once and preserves its sibling', async () => {
    const { firstRow, secondRow } = await openOutcomes();
    gateway.mockResolvedValueOnce(json({ ...reply, items: [offset] }));
    const open = within(secondRow).getByRole('button', secondStatement);
    fireEvent.click(open);
    expect(open).toBeDisabled();
    fireEvent.click(open);
    expect(group().getByRole('button', firstStatement)).toBeDisabled();
    expect(group().getByRole('button', statements)).toBeDisabled();
    expect(group().getByRole('button', check)).toBeDisabled();
    expect(choice('۱')).toBeDisabled();
    expect(secondRow.querySelector('dl')).toBeNull();
    expect(firstRow).toHaveTextContent(/۱۵٬۰۰۰.*−۲٬۶۵۵.*۱۲٬۳۴۵/);
    await within(secondRow).findByRole('heading', { name: 'صورت‌حساب صدور ۲' });
    expect(secondRow).toHaveTextContent(/امتیاز ثبت‌شده پس از اعمال سقف.*۲٬۰۰۱.*−۲٬۰۰۱.*۰/);
    expect(secondRow).not.toHaveTextContent(/۵٬۰۰۰|۲٬۹۹۹/);
    expect(within(secondRow).queryByRole('button')).toBeNull();
    expect(firstRow).toHaveTextContent(/۱۵٬۰۰۰.*−۲٬۶۵۵.*۱۲٬۳۴۵/);
    expect(group().getByRole('button', firstStatement)).toBeEnabled();
    expect(group().getByRole('status')).toHaveTextContent(
      /شبیه‌سازی.*قابل خرج یا تبدیل به اعتبار نیستند/,
    );
    expect(gateway).toHaveBeenCalledTimes(2);
    const [url, init] = gateway.mock.calls[1]!;
    expect(String(url)).toBe(issuanceUrl + '/statements');
    expect(init).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      body: JSON.stringify({ issuanceIds: [revoked.issuanceId] }),
    });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
    expect(headers.get('x-organization-id')).toBe(member().organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
    expect(issuanceRegion().innerHTML).not.toMatch(
      /private-|issuanceId|recheckRef|matchKey|USR-TEST|ORG-A|ریال/,
    );
    expect(nonStandardSpelling(issuanceRegion().innerHTML)).toBeNull();
  });

  it('discloses no cause or prior points for a missing statement and keeps an opened sibling', async () => {
    const { firstRow, secondRow } = await openOutcomes();
    gateway
      .mockResolvedValueOnce(json({ ...reply, items: [posted] }))
      .mockResolvedValueOnce(json({ ...reply, items: [{ ...offset, statement: null }] }));
    fireEvent.click(group().getByRole('button', firstStatement));
    await within(firstRow).findByRole('heading', { name: 'صورت‌حساب صدور ۱' });
    fireEvent.click(group().getByRole('button', secondStatement));
    await within(secondRow).findByText('صورت‌حساب این صدور در سابقهٔ شما پیدا نشد.');
    expect(secondRow.querySelector('dl')).toBeNull();
    expect(secondRow).not.toHaveTextContent(/ابطال|باطل|واجد شرایط|۲٬۰۰۱/);
    expect(within(secondRow).queryByRole('button')).toBeNull();
    expect(firstRow).toHaveTextContent(/صورت‌حساب صدور ۱.*۱۲٬۳۴۵.*۰.*۱۲٬۳۴۵/);
    expect(firstRow).not.toHaveTextContent(/۱۵٬۰۰۰|۲٬۶۵۵/);
    expect(gateway).toHaveBeenCalledTimes(3);
    fireEvent.click(choice('۱'));
    expect(group().queryByRole('list', results)).toBeNull();
  });

  it.each([
    { reason: 'an outage', status: 503, items: [] },
    { reason: 'a different issuance', status: 200, items: [offset] },
    { reason: 'a stale pre-compensation statement', status: 200, items: [posted] },
  ])('hides the requested row on $reason and retries only that read', async ({ status, items }) => {
    const { firstRow, secondRow } = await openOutcomes(issuedAfterCompensation);
    const corrected = { ...issuedStatement, compensationPoints: '-12345', remainingPoints: '0' };
    gateway
      .mockResolvedValueOnce(json({ ...reply, items }, { status }))
      .mockResolvedValueOnce(json({ ...reply, items: [{ ...posted, statement: corrected }] }));
    fireEvent.click(group().getByRole('button', firstStatement));
    expect(await within(firstRow).findByRole('alert')).toHaveTextContent('دوباره تلاش کنید');
    expect(firstRow.querySelector('dl')).toBeNull();
    expect(firstRow).not.toHaveTextContent(/۱۵٬۰۰۰|۱۲٬۳۴۵|۲٬۰۰۱|ابطال/);
    expect(secondRow).toHaveTextContent(/۵٬۰۰۰.*−۲٬۹۹۹.*۲٬۰۰۱.*−۲٬۰۰۱/);
    expect(gateway).toHaveBeenCalledTimes(2);
    fireEvent.click(
      within(firstRow).getByRole('button', { name: 'تلاش دوباره برای دریافت صورت‌حساب صدور ۱' }),
    );
    await within(firstRow).findByRole('heading', { name: 'صورت‌حساب صدور ۱' });
    expect(firstRow).toHaveTextContent(
      /اصلاح بابت ابطال از زمان دریافت فهرست تغییر کرده است.*−۱۲٬۳۴۵/,
    );
    expect(group().queryByRole('alert')).toBeNull();
    expect(gateway.mock.calls.slice(1).map(([url, init]) => [String(url), init.body])).toEqual(
      Array(2).fill([
        issuanceUrl + '/statements',
        JSON.stringify({ issuanceIds: [issued.issuanceId] }),
      ]),
    );
  });

  it.each([
    ['tenant', member('ORG-B')],
    ['login', { ...member(), csrfToken: 'new-login' }],
    ['roles', member('ORG-A', [])],
    ['session loss', null],
  ] as const)('clears all batch details before a statement on changed %s', async (_, next) => {
    await openOutcomes();
    gateway.mockResolvedValueOnce(json({ ...reply, items: [posted] }));
    fireEvent.click(group().getByRole('button', firstStatement));
    await group().findByRole('heading', { name: 'صورت‌حساب صدور ۱' });
    jest.mocked(currentSession).mockResolvedValueOnce(next);
    if (!next) jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
    fireEvent.click(group().getByRole('button', secondStatement));
    expect(await group().findByRole('alert')).toHaveTextContent(
      next ? 'دسترسی به سابقهٔ صدور تأیید نشد' : SESSION_REFUSAL_MESSAGES.NO_SESSION,
    );
    expect(group().queryByRole('list', results)).toBeNull();
    expect(group().getByRole('button', statements)).toBeDisabled();
    expect(choice('۲')).toBeDisabled();
    expect(gateway).toHaveBeenCalledTimes(2);
  });

  it('requires a new selection after a session outage instead of retrying the whole batch', async () => {
    await openOutcomes();
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    jest.mocked(missingSessionReason).mockResolvedValueOnce('SESSION_UNAVAILABLE');
    fireEvent.click(group().getByRole('button', secondStatement));
    expect(await group().findByRole('alert')).toHaveTextContent(
      SESSION_REFUSAL_MESSAGES.SESSION_UNAVAILABLE,
    );
    expect(group().queryByRole('list')).toBeNull();
    expect(choice('۱')).not.toBeChecked();
    expect(choice('۲')).not.toBeChecked();
    expect(choice('۲')).toBeEnabled();
    expect(group().getByRole('button', statements)).toBeDisabled();
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 401, code: 'UNAUTHENTICATED' },
    { status: 403, code: 'FORBIDDEN' },
    { status: 404, code: 'NOT_FOUND' },
  ])('clears sibling details on statement denial ($status)', async ({ status, code }) => {
    await openOutcomes();
    gateway.mockResolvedValueOnce(json({ code, message: 'private-denial' }, { status }));
    fireEvent.click(group().getByRole('button', firstStatement));
    expect(await group().findByRole('alert')).toHaveTextContent('دسترسی به سابقهٔ صدور تأیید نشد');
    expect(group().queryByRole('list')).toBeNull();
    expect(group().queryByText(/private-denial/)).toBeNull();
    expect(choice('۱')).toBeDisabled();
    expect(gateway).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a fresh read', member()],
    ['a tenant switch', member('ORG-B')],
  ] as const)('ignores a late statement after %s with the same row selected', async (_, next) => {
    const { view } = await openOutcomes();
    let finish!: (value: Response) => void;
    gateway.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () => {
      fireEvent.click(group().getByRole('button', firstStatement));
    });
    expect(gateway).toHaveBeenCalledTimes(2);
    view.rerender(await page(mixed, next));
    expect(choice('۱')).not.toBeChecked();
    fireEvent.click(choice('۱'));
    await act(async () => {
      finish(json({ ...reply, items: [posted] }));
    });
    expect(group().queryByRole('list')).toBeNull();
    expect(group().queryByRole('alert')).toBeNull();
    expect(group().getByRole('button', check)).toBeEnabled();
  });

  it('clears outcomes when switching to statements and discloses no points or cause for a private miss', async () => {
    render(await page(mixed));
    fireEvent.click(choice('۱'));
    gateway
      .mockClear()
      .mockResolvedValueOnce(json({ ...reply, items: [first] }))
      .mockResolvedValueOnce(json({ source: 'FIXTURE', items: [{ ...posted, statement: null }] }));
    fireEvent.click(group().getByRole('button', check));
    await group().findByRole('list', results);
    fireEvent.click(group().getByRole('button', statements));
    expect(group().queryByRole('list', results)).toBeNull();
    const list = await group().findByRole('list', statementList);
    expect(list).toHaveTextContent('صورت‌حساب این صدور در سابقهٔ شما پیدا نشد.');
    expect(list.querySelector('dl')).toBeNull();
    expect(list).not.toHaveTextContent(/باطل|واجد شرایط|۱۲٬۳۴۵/);
    expect(gateway).toHaveBeenCalledTimes(2);
  });

  it.each(reads)('$path clears points on outage and stops on session loss', async (read) => {
    const { check, retry, results, first } = read;
    render(await page(mixed));
    fireEvent.click(choice('۱'));
    gateway.mockClear().mockResolvedValueOnce(json({ ...reply, items: [first] }));
    fireEvent.click(group().getByRole('button', check));
    await group().findByRole('list', results);
    jest.mocked(currentSession).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    jest
      .mocked(missingSessionReason)
      .mockResolvedValueOnce('SESSION_UNAVAILABLE')
      .mockResolvedValueOnce('NO_SESSION');
    fireEvent.click(group().getByRole('button', check));
    expect(await group().findByRole('alert')).toHaveTextContent(
      SESSION_REFUSAL_MESSAGES.SESSION_UNAVAILABLE,
    );
    expect(group().queryByRole('list', results)).toBeNull();
    fireEvent.click(group().getByRole('button', retry));
    expect(await group().findByRole('alert')).toHaveTextContent(
      SESSION_REFUSAL_MESSAGES.NO_SESSION,
    );
    expect(group().queryByRole('list', results)).toBeNull();
    expect(group().queryByRole('button', retry)).toBeNull();
    expect(group().getByRole('button', check)).toBeDisabled();
    expect(choice('۱')).toBeDisabled();
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it.each(reads)('$path retries a selection without changing history totals', async (read) => {
    const { path, check, retry, results, corrected } = read;
    render(await page(mixed));
    expect(within(issuanceRegion()).getAllByRole('checkbox')).toEqual([choice('۱'), choice('۳')]);
    fireEvent.click(choice('۱'));
    gateway
      .mockClear()
      .mockResolvedValueOnce(json({}, { status: 503 }))
      .mockResolvedValueOnce(json({ ...reply, items: [corrected] }));
    fireEvent.click(group().getByRole('button', check));
    expect(choice('۱')).toBeDisabled();
    expect(group().getByRole('button', check)).toBeDisabled();
    expect(await group().findByRole('alert')).toHaveTextContent('دوباره تلاش کنید');
    expect(group().queryByRole('list', results)).toBeNull();
    expect(choice('۱')).toBeChecked();
    fireEvent.click(group().getByRole('button', retry));
    const list = await group().findByRole('list', results);
    expect(list).toHaveTextContent(
      /صدور ۱.*اصلاح بابت ابطال از زمان دریافت فهرست تغییر کرده است.*−۱۲٬۳۴۵/,
    );
    expect(issuanceRegion()).toHaveTextContent(/۱۴٬۵۰۰.*−۲٬۱۰۰.*۱۲٬۴۰۰/);
    expect(gateway.mock.calls.map(([url, init]) => [String(url), init.body])).toEqual(
      Array(2).fill([
        issuanceUrl + '/' + path,
        JSON.stringify({ issuanceIds: [issued.issuanceId] }),
      ]),
    );
    fireEvent.click(within(issuanceRegion()).getByRole('button', button));
    expect(group().queryByRole('list', results)).toBeNull();
    expect(choice('۱')).not.toBeChecked();
  });

  it('enforces the five-row limit while allowing deselection and a replacement', async () => {
    const history = Array.from({ length: 6 }, (_, index) => ({
      ...issued,
      issuanceId: 'private-' + index,
    }));
    render(
      await page({
        ...fixture,
        history,
        summary: { originalPoints: '74070', compensationPoints: '0', remainingPoints: '74070' },
      }),
    );
    for (const number of ['۱', '۲', '۳', '۴', '۵']) fireEvent.click(choice(number));
    expect(choice('۶')).toBeDisabled();
    fireEvent.click(choice('۳'));
    fireEvent.click(choice('۶'));
    expect(choice('۳')).toBeDisabled();
    const issuanceIds = history.filter((_, index) => index !== 2).map((row) => row.issuanceId);
    gateway
      .mockClear()
      .mockResolvedValueOnce(
        json({ ...reply, items: issuanceIds.map((issuanceId) => ({ ...first, issuanceId })) }),
      );
    fireEvent.click(group().getByRole('button', check));
    expect(within(await group().findByRole('list', results)).getAllByRole('listitem')).toHaveLength(
      5,
    );
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(gateway.mock.calls[0]![1].body).toBe(JSON.stringify({ issuanceIds }));
  });

  it.each(reads)('$path clears prior results and rejects a reordered reply', async (read) => {
    const { check, results, first, second } = read;
    render(await page(fixture, member(), 200, 'all'));
    fireEvent.click(within(issuanceRegion()).getByText('جزئیات ۲ مورد صدور'));
    fireEvent.click(choice('۱'));
    fireEvent.click(choice('۲'));
    gateway
      .mockClear()
      .mockResolvedValueOnce(json({ ...reply, items: [first, second] }))
      .mockResolvedValueOnce(json({ ...reply, items: [second, first] }));
    fireEvent.click(group().getByRole('button', check));
    await group().findByRole('list', results);
    fireEvent.click(group().getByRole('button', check));
    expect(group().queryByRole('list', results)).toBeNull();
    expect(await group().findByRole('alert')).toHaveTextContent('تأیید نشد');
    expect(group().queryByRole('list', results)).toBeNull();
    expect(gateway).toHaveBeenCalledTimes(2);
  });

  it.each(reads)('$path ignores a late reply even after reselecting a row', async (read) => {
    const { check, results, first } = read;
    const view = render(await page(mixed));
    let finish!: (value: Response) => void;
    const deferred = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    gateway.mockClear().mockReturnValueOnce(deferred);
    fireEvent.click(choice('۱'));
    await act(async () => {
      fireEvent.click(group().getByRole('button', check));
    });
    expect(gateway).toHaveBeenCalledTimes(1);
    view.rerender(await page(mixed));
    expect(choice('۱')).not.toBeChecked();
    fireEvent.click(choice('۱'));
    await act(async () => {
      finish(json({ ...reply, items: [first] }));
      await deferred;
    });
    expect(group().queryByRole('list', results)).toBeNull();
    expect(group().queryByRole('alert')).toBeNull();
    expect(group().getByRole('button', check)).toBeEnabled();
  });
});

function revocationsRegion(): HTMLElement {
  return screen.getByRole('region', { name: 'ابطال‌های پیش از ثبت امتیاز صدور' });
}

const openRevocations = { name: 'نمایش ابطال‌ها بدون شناسهٔ صدور' };
const previousRevocations = { name: 'صفحهٔ قبلی ابطال‌ها' };
const nextRevocations = { name: 'صفحهٔ بعدی ابطال‌ها' };
const retryRevocations = { name: 'دریافت دوبارهٔ فهرست ابطال‌ها' };
const recheckFirst = { name: 'بررسی دوبارهٔ ابطال ۱' };
const checkReceipts = { name: 'بررسی رسیدهای انتخاب‌شده' };
const openAll = { name: 'نمایش همهٔ ابطال‌های صدور' };
const allRevocations = { name: 'همهٔ ابطال‌های صدور بیمه‌نامه' };
const restartHistory = { name: 'شروع دوباره از صفحهٔ پاداش‌ها' };

function restartParams(region: HTMLElement, session: WebSession): Record<string, string> {
  const link = within(region).getByRole('link', restartHistory);
  if (!(link instanceof HTMLAnchorElement)) throw new Error('Missing issuance restart link');
  const url = new URL(link.href);
  expect(url.origin).toBe(window.location.origin);
  expect(url.pathname + url.hash).toBe('/rewards#issuance');
  const params = Object.fromEntries(url.searchParams);
  expect(params).toEqual({ ctx: pageContext(session), issuanceRetry: expect.any(String) });
  return params;
}

describe('all personal issuance outcomes', () => {
  const outcomes = { name: 'همهٔ نتایج صدور بیمه‌نامه' };
  const open = { name: 'نمایش همهٔ نتایج صدور' };
  const next = { name: 'صفحهٔ بعدی نتایج صدور' };
  const previous = { name: 'صفحهٔ قبلی نتایج صدور' };
  const retry = { name: 'دریافت دوبارهٔ فهرست نتایج صدور' };
  const recheck = { name: 'بررسی دوبارهٔ نتیجهٔ صدور ۱' };
  const selectPosted = { name: 'انتخاب ردیف ۱ برای صورت‌حساب' };
  const continuation = issuanceOutcomesUrl + '&cursor=' + firstIssuanceOutcomes.nextCursor;

  it('shows retained, compensated and zero awards together and retries the same private page', async () => {
    const view = render(await page(empty));
    const region = screen.getByRole('region', outcomes);
    const list = within(region);
    expect(region).toHaveAttribute('dir', 'rtl');
    expect(region).toHaveTextContent('آزمایشی‌اند و قابل خرج یا تبدیل به اعتبار نیستند');
    expect(gateway.mock.calls.some(([url]) => String(url).startsWith(issuanceOutcomesUrl))).toBe(
      false,
    );
    gateway
      .mockClear()
      .mockResolvedValueOnce(json(firstIssuanceOutcomes))
      .mockResolvedValueOnce(json({}, { status: 503 }))
      .mockResolvedValueOnce(json(lastRevokedOutcomes))
      .mockResolvedValueOnce(json(firstIssuanceOutcomes))
      .mockResolvedValueOnce(json({}, { status: 400 }))
      .mockResolvedValueOnce(json({ source: 'FIXTURE', items: [] }));
    fireEvent.click(list.getByRole('button', open));
    const more = await list.findByRole('button', next);
    const rows = list.getAllByRole('listitem');
    expect(rows).toHaveLength(25);
    expect(rows[0]).toHaveTextContent(
      /صدور ۱ · امتیاز آزمایشی ثبت شده و باقی مانده است.*۱۵٬۰۰۰.*−۲٬۶۵۵.*۱۲٬۳۴۵.*۰.*۱۲٬۳۴۵/,
    );
    expect(rows[1]).toHaveTextContent(
      /صدور ۲ · امتیاز آزمایشی پس از ثبت به‌طور کامل کسر شد.*۵٬۰۰۰.*−۲٬۹۹۹.*۲٬۰۰۱.*−۲٬۰۰۱.*۰/,
    );
    expect(within(rows[1]!).getByText('−۲٬۰۰۱')).toHaveAttribute('dir', 'ltr');
    expect(rows[2]).toHaveTextContent(
      'صدور ۳ · ابطال پیش از ثبت امتیاز آزمایشی · امتیاز افزوده‌شده ۰',
    );
    expect(nonStandardSpelling(region.innerHTML)).toBeNull();
    expect(view.container.innerHTML + window.location.href).not.toMatch(
      /private-active|private-revoked|recheckRef|revocationPage|POSTED|COMPENSATED|REVOKED_BEFORE_AWARD|addedPoints/,
    );
    fireEvent.click(more);
    expect(await list.findByRole('alert')).toHaveTextContent('دریافت فهرست نتایج صدور ممکن نشد');
    expect(list.queryByRole('list', { hidden: true })).toBeNull();
    fireEvent.click(list.getByRole('button', retry));
    expect(await list.findByRole('listitem')).toHaveTextContent(/صدور ۲۶.*−۱۲٬۳۴۵.*۰/);
    expect(list.queryByRole('button', next)).toBeNull();
    fireEvent.click(list.getByRole('button', previous));
    fireEvent.click(await list.findByRole('button', next));
    expect(await list.findByRole('alert')).toHaveTextContent('از صفحهٔ اول شروع کنید');
    expect(list.queryByRole('link', restartHistory)).toBeNull();
    expect(list.queryByRole('button', previous)).toBeNull();
    expect(list.queryByRole('button', retry)).toBeNull();
    fireEvent.click(list.getByRole('button', { name: 'صفحهٔ اول نتایج صدور' }));
    expect(await list.findByText(/برای شما نتیجه‌ای از صدور بیمه‌نامه ثبت نشده است/)).toBeVisible();
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      issuanceOutcomesUrl,
      continuation,
      continuation,
      issuanceOutcomesUrl,
      continuation,
      issuanceOutcomesUrl,
    ]);
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('replaces an active row after a late reversal and hides all amounts if its recheck fails', async () => {
    render(await page(empty));
    const region = screen.getByRole('region', outcomes);
    const list = within(region);
    gateway
      .mockClear()
      .mockResolvedValueOnce(json(firstIssuanceOutcomes))
      .mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: issuedAfterCompensation }))
      .mockResolvedValueOnce(json({}, { status: 503 }))
      .mockResolvedValueOnce(json(lastRevokedOutcomes));
    fireEvent.click(list.getByRole('button', open));
    fireEvent.click(await list.findByRole('button', recheck));
    const row = within(list.getAllByRole('listitem')[0]!);
    const result = await row.findByRole('status');
    expect(result).toHaveTextContent(
      /نتیجهٔ بررسی دوبارهٔ صدور ۱.*به‌طور کامل کسر شده است.*−۱۲٬۳۴۵.*۰/,
    );
    expect(result).toHaveTextContent(
      'اصلاح بابت ابطال این صدور از آخرین بررسی موفق تغییر کرده است',
    );
    expect(region).not.toHaveTextContent('ثبت شده و باقی مانده است');
    expect(list.getByRole('button', button)).toBeEnabled();
    fireEvent.click(row.getByRole('button', recheck));
    expect(await list.findByRole('alert')).toHaveTextContent('دریافت فهرست نتایج صدور ممکن نشد');
    expect(region).not.toHaveTextContent(/۱۲٬۳۴۵|۲٬۰۰۱/);
    expect(list.queryByRole('link')).toBeNull();
    fireEvent.click(list.getByRole('button', retry));
    expect(await list.findByRole('listitem')).toHaveTextContent(/صدور ۱.*−۱۲٬۳۴۵.*۰/);
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      issuanceOutcomesUrl,
      issuanceUrl + '/outcome',
      issuanceUrl + '/outcome',
      issuanceOutcomesUrl,
    ]);
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('withholds duplicate evidence and drops rows, retry and navigation on lost access', async () => {
    render(await page(empty));
    const region = screen.getByRole('region', outcomes);
    const list = within(region);
    gateway
      .mockResolvedValueOnce(json(firstIssuanceOutcomes))
      .mockResolvedValueOnce(
        json({ source: 'FIXTURE', items: firstIssuanceOutcomes.items.slice(0, 1) }),
      )
      .mockResolvedValueOnce(json(firstIssuanceOutcomes, { status: 403 }));
    fireEvent.click(list.getByRole('button', open));
    fireEvent.click(await list.findByRole('button', next));
    expect(await list.findByRole('alert')).toHaveTextContent('پاسخ فهرست نتایج صدور معتبر نبود');
    expect(list.queryByRole('list', { hidden: true })).toBeNull();
    fireEvent.click(list.getByRole('button', retry));
    expect(await list.findByRole('alert')).toHaveTextContent(
      'دسترسی به فهرست نتایج صدور تأیید نشد',
    );
    expect(list.queryByRole('button')).toBeNull();
    expect(region).not.toHaveTextContent(/۱۲٬۳۴۵|۲٬۰۰۱/);
  });

  it('restarts on page one under the new login and ignores a late receipt from the refused page', async () => {
    const owner = member();
    const view = render(await page(empty, owner));
    const region = screen.getByRole('region', outcomes);
    const list = within(region);
    let finish!: (response: Response) => void;
    gateway
      .mockClear()
      .mockResolvedValueOnce(json(firstIssuanceOutcomes))
      .mockResolvedValueOnce(json(lastRevokedOutcomes))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce(json({}, { status: 403 }));
    fireEvent.click(list.getByRole('button', open));
    fireEvent.click(await list.findByRole('button', next));
    const receiptButton = await list.findByRole('button', { name: 'مشاهدهٔ رسید کسر امتیاز ۲۶' });
    await act(async () => {
      fireEvent.click(receiptButton);
    });
    fireEvent.click(list.getByRole('button', { name: 'به‌روزرسانی فهرست نتایج صدور' }));
    expect(await list.findByRole('alert')).toHaveTextContent(
      'دسترسی به فهرست نتایج صدور تأیید نشد',
    );
    expect(list.queryByRole('list', { hidden: true })).toBeNull();
    expect(list.queryByRole('button', { hidden: true })).toBeNull();
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      issuanceOutcomesUrl,
      continuation,
      issuanceUrl + '/compensation-receipt',
      continuation,
    ]);

    const params = restartParams(region, owner);
    const restored = { ...member('ORG-B'), csrfToken: 'new-login', issuedAt: owner.issuedAt + 1 };
    jest.mocked(currentSession).mockResolvedValue(restored);
    stubReads(gateway.mockClear(), restored, empty, 200, json);
    view.rerender(await RewardsPage({ searchParams: Promise.resolve(params) }));
    const fresh = within(screen.getByRole('region', outcomes));
    expect(
      gateway.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(issuanceUrl)),
    ).toEqual([issuancePageUrl]);
    expect(fresh.queryByRole('list', { hidden: true })).toBeNull();
    gateway
      .mockClear()
      .mockResolvedValueOnce(
        json({ source: 'FIXTURE', items: firstRevokedOutcomes.items.slice(0, 1) }),
      );
    fireEvent.click(fresh.getByRole('button', open));
    const first = await fresh.findByRole('listitem');
    expect(first).toHaveTextContent(/صدور ۱ · ابطال پیش از ثبت/);
    const receiptRef = 'ab'.repeat(32);
    await act(async () => {
      finish(json({ source: 'FIXTURE', receipt: { ...issuedAfterCompensation, receiptRef } }));
    });
    expect(first).toBeVisible();
    expect(fresh.queryByRole('button', previous)).toBeNull();
    expect(view.container.innerHTML).not.toContain(receiptRef);
    expect(view.container).not.toHaveTextContent(/۱۲٬۳۴۵|۲٬۰۰۱|صدور ۲۶/);
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([issuanceOutcomesUrl]);
    expect(new Headers(gateway.mock.calls[0]![1].headers).get('x-organization-id')).toBe('ORG-B');
  });

  it('requires a new page read after each denial even for the same login', async () => {
    const owner = member();
    const view = render(await page(empty, owner));
    let previousRetry: string | undefined;
    for (const status of [200, 403]) {
      const region = screen.getByRole('region', outcomes);
      const list = within(region);
      gateway.mockClear().mockResolvedValueOnce(json({}, { status: 403 }));
      fireEvent.click(list.getByRole('button', open));
      expect(await list.findByRole('alert')).toHaveTextContent(
        'دسترسی به فهرست نتایج صدور تأیید نشد',
      );
      expect(list.queryByRole('button', { hidden: true })).toBeNull();
      expect(list.queryByRole('list', { hidden: true })).toBeNull();
      expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([issuanceOutcomesUrl]);
      const params = restartParams(region, owner);
      expect(params.issuanceRetry).not.toBe(previousRetry);
      previousRetry = params.issuanceRetry;
      stubReads(gateway.mockClear(), owner, empty, status, json);
      view.rerender(await RewardsPage({ searchParams: Promise.resolve(params) }));
      expect(gateway.mock.calls.map(([url]) => String(url))).not.toContain(issuanceOutcomesUrl);
    }
    expect(issuanceRegion()).toHaveTextContent('سابقهٔ شبیه‌سازی در دسترس نیست');
    expect(screen.queryByRole('region', outcomes)).toBeNull();
    expect(screen.queryByRole('link', restartHistory)).toBeNull();
  });

  it('reads mixed statements in page order, checks only compensated receipts and refreshes a later offset', async () => {
    const view = render(await page(empty));
    const region = screen.getByRole('region', outcomes);
    const list = within(region);
    const items = firstIssuanceOutcomes.items.slice(0, 3);
    const [posted, offset, before] = items.map(({ issuanceId }) => issuanceId);
    const receipt = { ...reversedBreakdown, receiptRef: 'ab'.repeat(32) };
    const reply = (statement: typeof issuedStatement): Response =>
      json({
        source: 'FIXTURE',
        items: [
          { issuanceId: posted, statement },
          { issuanceId: offset, statement: reversedStatement },
          { issuanceId: before, statement: null },
        ],
      });
    const evidence = { source: 'FIXTURE', items: [items[2]] };
    gateway
      .mockClear()
      .mockResolvedValueOnce(json({ source: 'FIXTURE', items }))
      .mockResolvedValueOnce(json({ source: 'FIXTURE', items: [{ issuanceId: offset, receipt }] }))
      .mockResolvedValueOnce(reply(issuedStatement))
      .mockResolvedValueOnce(json(evidence))
      .mockResolvedValueOnce(
        reply({ ...issuedStatement, compensationPoints: '-12345', remainingPoints: '0' }),
      )
      .mockResolvedValueOnce(json(evidence));

    fireEvent.click(list.getByRole('button', open));
    fireEvent.click(await list.findByRole('button', { name: 'انتخاب ردیف ۳ برای صورت‌حساب' }));
    fireEvent.click(list.getByRole('button', selectPosted));
    expect(list.getByRole('button', checkReceipts)).toBeDisabled();
    fireEvent.click(list.getByRole('checkbox', { name: 'انتخاب رسید کسر امتیاز ردیف ۲' }));
    fireEvent.click(list.getByRole('button', checkReceipts));
    expect(await list.findByText(receipt.receiptRef)).toBeVisible();
    fireEvent.click(list.getByRole('button', statements));
    const result = await list.findByRole('list', statementList);
    const rows = within(result).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent(
      /ردیف ۱.*۱۲٬۳۴۵.*اصلاح بابت ابطال.*۰.*امتیاز باقی‌مانده.*۱۲٬۳۴۵/,
    );
    expect(rows[1]).toHaveTextContent(/ردیف ۲.*۲٬۰۰۱.*−۲٬۰۰۱.*امتیاز باقی‌مانده.*۰/);
    expect(rows[2]).toHaveTextContent(/ردیف ۳.*پیش از ثبت امتیاز باطل شد و امتیازی اضافه نشد/);
    expect(region).toHaveTextContent(/شبیه‌سازی.*قابل خرج یا تبدیل به اعتبار نیستند/);
    expect(region).not.toHaveTextContent(/۱۵٬۰۰۰|۵٬۰۰۰|۲٬۶۵۵|۲٬۹۹۹/);
    for (const secret of ['private-active', 'private-revoked', 'recheckRef', receipt.receiptRef])
      expect(view.container.innerHTML + window.location.href).not.toContain(secret);

    fireEvent.click(list.getByRole('button', refreshStatements));
    expect(result).not.toBeInTheDocument();
    const refreshed = await list.findByRole('list', statementList);
    expect(within(refreshed).getAllByRole('listitem')[0]).toHaveTextContent(
      /ردیف ۱.*۱۲٬۳۴۵.*−۱۲٬۳۴۵.*امتیاز باقی‌مانده.*۰/,
    );
    const statementReads = [
      [issuanceUrl + '/statements', JSON.stringify({ issuanceIds: [posted, offset, before] })],
      [issuanceUrl + '/outcomes', JSON.stringify({ issuanceIds: [before] })],
    ];
    expect(gateway.mock.calls.slice(1).map(([url, init]) => [String(url), init.body])).toEqual([
      [issuanceUrl + '/compensation-receipts', JSON.stringify({ issuanceIds: [offset] })],
      ...statementReads,
      ...statementReads,
    ]);
  });

  it.each(['denied', 'expired'])(
    'clears posted totals when a statement refresh is %s',
    async (failure) => {
      render(await page(empty));
      const region = screen.getByRole('region', outcomes);
      const list = within(region);
      const posted = firstIssuanceOutcomes.items[0]!;
      gateway
        .mockClear()
        .mockResolvedValueOnce(json({ source: 'FIXTURE', items: [posted] }))
        .mockResolvedValueOnce(
          json({
            source: 'FIXTURE',
            items: [{ issuanceId: posted.issuanceId, statement: issuedStatement }],
          }),
        );
      fireEvent.click(list.getByRole('button', open));
      fireEvent.click(await list.findByRole('button', selectPosted));
      fireEvent.click(list.getByRole('button', statements));
      expect(await list.findByRole('list', statementList)).toHaveTextContent('۱۲٬۳۴۵');
      gateway.mockClear();
      const clock = jest.spyOn(Date, 'now');
      try {
        if (failure === 'expired') clock.mockReturnValue(Date.now() + 61 * 60 * 1000);
        else
          gateway.mockResolvedValueOnce(
            json({ code: 'FORBIDDEN', message: 'denied' }, { status: 403 }),
          );
        fireEvent.click(list.getByRole('button', refreshStatements));
        expect(region).not.toHaveTextContent('۱۲٬۳۴۵');
        expect(await list.findByRole('alert')).toHaveTextContent(
          failure === 'expired' ? 'از صفحهٔ اول شروع کنید' : 'دسترسی به فهرست نتایج صدور تأیید نشد',
        );
        expect(region).not.toHaveTextContent(/۱۲٬۳۴۵|۱۵٬۰۰۰|۲٬۶۵۵/);
        expect(list.queryByRole('button', refreshStatements)).toBeNull();
        expect(gateway).toHaveBeenCalledTimes(failure === 'expired' ? 0 : 1);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('only offers a posted row for receipt review after its offset is verified', async () => {
    render(await page(empty));
    const list = within(screen.getByRole('region', outcomes));
    const posted = firstIssuanceOutcomes.items[0]!;
    const receipt = { ...issuedAfterCompensation, receiptRef: 'cd'.repeat(32) };
    gateway
      .mockClear()
      .mockResolvedValueOnce(json({ source: 'FIXTURE', items: [posted] }))
      .mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: issuedAfterCompensation }))
      .mockResolvedValueOnce(
        json({ source: 'FIXTURE', items: [{ issuanceId: posted.issuanceId, receipt }] }),
      );
    fireEvent.click(list.getByRole('button', open));
    const refresh = await list.findByRole('button', recheck);
    fireEvent.click(list.getByRole('button', selectPosted));
    expect(list.getByRole('button', statements)).toBeEnabled();
    expect(list.queryByRole('checkbox')).toBeNull();
    expect(list.queryByRole('button', checkReceipts)).toBeNull();
    fireEvent.click(refresh);
    const box = await list.findByRole('checkbox');
    expect(box).not.toBeChecked();
    expect(list.getByRole('button', checkReceipts)).toBeDisabled();
    expect(list.getByRole('button', statements)).toBeDisabled();
    fireEvent.click(box);
    fireEvent.click(list.getByRole('button', checkReceipts));
    expect(await list.findByText(receipt.receiptRef)).toBeVisible();
    expect(list.getByRole('listitem')).toHaveTextContent(/۱۲٬۳۴۵.*−۱۲٬۳۴۵.*۰/);
    expect(list.getByRole('listitem')).toHaveTextContent(
      'اصلاح بابت ابطال این صدور از آخرین بررسی موفق تغییر کرده است.',
    );
    expect(gateway.mock.calls[2]![1].body).toBe(
      JSON.stringify({ issuanceIds: [posted.issuanceId] }),
    );
  });

  it.each(['page', 'recheck', 'receipt', 'batch', 'statements'] as const)(
    'ignores a late %s after changing tenants',
    async (request) => {
      const view = render(await page(empty));
      const list = within(screen.getByRole('region', outcomes));
      gateway.mockResolvedValueOnce(json(firstIssuanceOutcomes));
      fireEvent.click(list.getByRole('button', open));
      const first = await list.findByRole('button', recheck);
      if (request === 'batch') fireEvent.click(list.getAllByRole('checkbox')[0]!);
      if (request === 'statements') fireEvent.click(list.getByRole('button', selectPosted));
      const buttons = {
        page: next,
        recheck,
        receipt: { name: 'مشاهدهٔ رسید کسر امتیاز ۲' },
        batch: checkReceipts,
        statements,
      };
      let finish!: (response: Response) => void;
      gateway.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      );
      await act(async () => {
        fireEvent.click(list.getByRole('button', buttons[request]));
      });
      view.rerender(await page(empty, member('ORG-B')));
      const other = within(screen.getByRole('region', outcomes));
      expect(first).not.toBeInTheDocument();
      expect(other.queryByRole('list', { hidden: true })).toBeNull();
      gateway.mockClear().mockResolvedValueOnce(json({ source: 'FIXTURE', items: [] }));
      fireEvent.click(other.getByRole('button', open));
      const emptyResult = await other.findByText(
        /برای شما نتیجه‌ای از صدور بیمه‌نامه ثبت نشده است/,
      );
      const receipt = { ...reversedBreakdown, receiptRef: 'ab'.repeat(32) };
      const replies = {
        page: lastRevokedOutcomes,
        recheck: { source: 'FIXTURE', outcome: issuedAfterCompensation },
        receipt: { source: 'FIXTURE', receipt },
        batch: {
          source: 'FIXTURE',
          items: [{ issuanceId: firstIssuanceOutcomes.items[1]!.issuanceId, receipt }],
        },
        statements: {
          source: 'FIXTURE',
          items: [
            { issuanceId: firstIssuanceOutcomes.items[0]!.issuanceId, statement: issuedStatement },
          ],
        },
      };
      await act(async () => {
        finish(json(replies[request]));
      });
      expect(emptyResult).toBeVisible();
      expect(view.container).not.toHaveTextContent('۱۲٬۳۴۵');
      expect(view.container.innerHTML).not.toContain('ab'.repeat(32));
      expect(other.queryByRole('list', { hidden: true })).toBeNull();
      expect(other.queryByRole('button', previous)).toBeNull();
      expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([issuanceOutcomesUrl]);
      expect(new Headers(gateway.mock.calls[0]![1].headers).get('x-organization-id')).toBe('ORG-B');
    },
  );
});

describe('receipt review on the revocation page', () => {
  const before = firstRevokedOutcomes.items[0]!;
  const offset = firstRevokedOutcomes.items[1]!;
  const later = lastRevokedOutcomes.items[0]!;
  const first = {
    issuanceId: offset.issuanceId,
    receipt: { ...reversedBreakdown, receiptRef: 'ab'.repeat(32) },
  };
  const second = {
    issuanceId: later.issuanceId,
    receipt: { ...issuedAfterCompensation, receiptRef: 'cd'.repeat(32) },
  };
  const complete = { source: 'FIXTURE', items: [first, second] };
  const reviewedStatement = { issuanceId: offset.issuanceId, statement: reversedStatement };

  it('reads current statements in page order and distinguishes confirmed pre-award from a private miss', async () => {
    const view = render(await page(empty));
    const region = screen.getByRole('region', allRevocations);
    const list = within(region);
    const reply = {
      source: 'FIXTURE',
      items: [
        { issuanceId: before.issuanceId, statement: null },
        reviewedStatement,
        { issuanceId: later.issuanceId, statement: null },
      ],
    };
    const evidence = {
      source: 'FIXTURE',
      items: [before, { issuanceId: later.issuanceId, outcome: null }],
    };
    gateway
      .mockClear()
      .mockResolvedValueOnce(json({ source: 'FIXTURE', items: [before, offset, later] }))
      .mockResolvedValueOnce(json(complete))
      .mockResolvedValueOnce(json(reply))
      .mockResolvedValueOnce(json(evidence))
      .mockResolvedValueOnce(json({}, { status: 503 }))
      .mockResolvedValueOnce(json(reply))
      .mockResolvedValueOnce(json(evidence))
      .mockResolvedValueOnce(json({ code: 'FORBIDDEN', message: 'denied' }, { status: 403 }));
    fireEvent.click(list.getByRole('button', openAll));
    const boxes = await list.findAllByRole('checkbox');
    expect(list.getByRole('button', statements)).toBeDisabled();
    fireEvent.click(boxes[1]!);
    fireEvent.click(boxes[0]!);
    fireEvent.click(list.getByRole('button', { name: 'انتخاب ردیف ۱ برای صورت‌حساب' }));
    fireEvent.click(list.getByRole('button', checkReceipts));
    expect(await list.findByText(first.receipt.receiptRef)).toBeVisible();
    fireEvent.click(list.getByRole('button', statements));
    const result = await list.findByRole('list', statementList);
    expect(result.closest('[dir="rtl"]')).not.toBeNull();
    const rows = within(result).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent(/ردیف ۱.*پیش از ثبت امتیاز باطل شد و امتیازی اضافه نشد/);
    expect(rows[1]).toHaveTextContent(
      /ردیف ۲.*۲٬۰۰۱.*اصلاح بابت ابطال.*−۲٬۰۰۱.*امتیاز باقی‌مانده.*۰/,
    );
    expect(rows[2]).toHaveTextContent(/ردیف ۳.*صورت‌حساب این صدور در سابقهٔ شما پیدا نشد/);
    expect(rows[2]).not.toHaveTextContent(/باطل|واجد شرایط/);
    expect(result.querySelectorAll('dl')).toHaveLength(1);
    expect(region).toHaveTextContent(/شبیه‌سازی.*قابل خرج یا تبدیل به اعتبار نیستند/);
    expect(region).not.toHaveTextContent(/۱۲٬۳۴۵|۵٬۰۰۰|۲٬۹۹۹/);
    expect(nonStandardSpelling(region.innerHTML)).toBeNull();
    for (const secret of [
      'private-revoked',
      'recheckRef',
      first.receipt.receiptRef,
      second.receipt.receiptRef,
    ])
      expect(view.container.innerHTML + window.location.href).not.toContain(secret);
    expect(gateway.mock.calls.slice(1).map(([url]) => String(url))).toEqual([
      issuanceUrl + '/compensation-receipts',
      issuanceUrl + '/statements',
      issuanceUrl + '/outcomes',
    ]);
    for (const [index, issuanceIds] of [
      [1, [offset.issuanceId, later.issuanceId]],
      [2, [before.issuanceId, offset.issuanceId, later.issuanceId]],
      [3, [before.issuanceId, later.issuanceId]],
    ] as const)
      expect(gateway.mock.calls[index]![1]).toMatchObject({
        method: 'POST',
        cache: 'no-store',
        body: JSON.stringify({ issuanceIds }),
      });

    fireEvent.click(list.getByRole('button', refreshStatements));
    expect(result).not.toBeInTheDocument();
    const retry = await list.findByRole('button', { name: 'تلاش دوباره برای دریافت صورت‌حساب‌ها' });
    expect(region).not.toHaveTextContent(/۲٬۰۰۱|۱۲٬۳۴۵|امتیازی اضافه نشد/);
    fireEvent.click(retry);
    expect(await list.findByRole('list', statementList)).toHaveTextContent('−۲٬۰۰۱');
    fireEvent.click(list.getByRole('button', refreshStatements));
    expect(await list.findByRole('alert')).toHaveTextContent('تأیید نشد');
    expect(region).not.toHaveTextContent(/۲٬۰۰۱|۱۲٬۳۴۵|امتیازی اضافه نشد/);
    expect(list.queryByRole('button')).toBeNull();
    expect(gateway).toHaveBeenCalledTimes(8);
  });

  it.each([
    ['organization', member('ORG-B')],
    ['role', member('ORG-A', ['OPERATOR'])],
  ] as const)(
    'discards reviewed statements and a late read after a change of %s',
    async (_, next) => {
      const view = render(await page(empty));
      const list = within(screen.getByRole('region', allRevocations));
      const reply = { source: 'FIXTURE', items: [reviewedStatement] };
      let finish!: (response: Response) => void;
      gateway
        .mockClear()
        .mockResolvedValueOnce(json({ source: 'FIXTURE', items: [offset] }))
        .mockResolvedValueOnce(json(reply))
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              finish = resolve;
            }),
        );
      fireEvent.click(list.getByRole('button', openAll));
      fireEvent.click(await list.findByRole('checkbox'));
      fireEvent.click(list.getByRole('button', statements));
      expect(await list.findByRole('list', statementList)).toHaveTextContent('−۲٬۰۰۱');
      await act(async () => {
        fireEvent.click(list.getByRole('button', refreshStatements));
      });
      expect(list.queryByRole('list', statementList)).toBeNull();
      expect(gateway).toHaveBeenCalledTimes(3);
      view.rerender(await page(empty, next));
      await act(async () => {
        finish(json(reply));
      });
      const updated = within(screen.getByRole('region', allRevocations));
      expect(updated.getByRole('button', openAll)).toBeEnabled();
      expect(updated.queryByRole('list', statementList)).toBeNull();
      expect(view.container).not.toHaveTextContent('۲٬۰۰۱');
    },
  );

  it('keeps pre-award rows separate and retries missing or unavailable receipts in place', async () => {
    const view = render(await page(empty));
    const region = screen.getByRole('region', allRevocations);
    const list = within(region);
    gateway
      .mockClear()
      .mockResolvedValueOnce(json({ source: 'FIXTURE', items: [before, offset, later] }))
      .mockResolvedValueOnce(
        json({ source: 'FIXTURE', items: [first, { ...second, receipt: null }] }),
      )
      .mockResolvedValueOnce(json({}, { status: 503 }))
      .mockResolvedValueOnce(json(complete))
      .mockResolvedValueOnce(json(complete))
      .mockResolvedValueOnce(json({ code: 'FORBIDDEN', message: 'denied' }, { status: 403 }));
    fireEvent.click(list.getByRole('button', openAll));
    const boxes = await list.findAllByRole('checkbox');
    expect(boxes).toHaveLength(2);
    expect(list.getByRole('button', checkReceipts)).toBeDisabled();
    fireEvent.click(boxes[1]!);
    fireEvent.click(boxes[0]!);
    fireEvent.click(list.getByRole('button', checkReceipts));
    expect(await list.findByText(first.receipt.receiptRef)).toBeVisible();
    const mixed = list.getAllByRole('listitem');
    expect(mixed).toHaveLength(3);
    expect(mixed[0]).toHaveTextContent('ابطال ۱ · پیش از ثبت امتیاز آزمایشی · امتیاز افزوده‌شده ۰');
    expect(mixed[0]).not.toHaveTextContent(/اصلاح بابت ابطال|رسید/);
    expect(mixed[1]).toHaveTextContent(/۵٬۰۰۰.*−۲٬۹۹۹.*۲٬۰۰۱.*−۲٬۰۰۱.*۰/);
    expect(mixed[1]).toHaveTextContent('این امتیازها اعتبار قابل خرج ایجاد نمی‌کنند');
    expect(mixed[2]).toHaveTextContent('رسید کسر امتیاز پیدا نشد');
    expect(mixed[2]).not.toHaveTextContent(/۱۲٬۳۴۵|ثبت شده است|تأیید شد/);
    fireEvent.click(list.getByRole('button', checkReceipts));
    expect(await list.findByRole('alert')).toHaveTextContent('بررسی رسیدهای کسر امتیاز ممکن نشد');
    expect(list.queryByRole('list', { hidden: true })).toBeNull();
    expect(region).not.toHaveTextContent(/۱۲٬۳۴۵|۲٬۰۰۱|تأیید شد/);
    expect(region).not.toHaveTextContent(first.receipt.receiptRef);
    fireEvent.click(list.getByRole('button', { name: 'تلاش دوباره برای بررسی رسیدها' }));
    expect(await list.findByText(second.receipt.receiptRef)).toBeVisible();
    fireEvent.click(list.getByRole('button', checkReceipts));
    expect(await list.findByText(second.receipt.receiptRef)).toBeVisible();
    const final = list.getAllByRole('listitem');
    expect(final).toHaveLength(3);
    expect(within(final[1]!).getByText(first.receipt.receiptRef)).toBeVisible();
    expect(within(final[2]!).getByText(second.receipt.receiptRef)).toHaveAttribute('dir', 'ltr');
    expect(final[2]).toHaveTextContent(/۱۵٬۰۰۰.*−۲٬۶۵۵.*۱۲٬۳۴۵.*−۱۲٬۳۴۵.*۰/);
    expect(nonStandardSpelling(region.innerHTML)).toBeNull();
    expect(view.container.innerHTML + window.location.href).not.toMatch(
      /private-revoked|recheckRef/,
    );
    fireEvent.click(list.getByRole('button', checkReceipts));
    expect(await list.findByRole('alert')).toHaveTextContent('تأیید نشد');
    expect(list.queryByRole('button')).toBeNull();
    expect(region).not.toHaveTextContent(/۱۲٬۳۴۵|۲٬۰۰۱|تأیید شد/);
    expect(gateway.mock.calls).toHaveLength(6);
    for (const [url, init] of gateway.mock.calls.slice(1)) {
      expect(String(url)).toBe(issuanceUrl + '/compensation-receipts');
      expect(init.body).toBe(
        JSON.stringify({ issuanceIds: [offset.issuanceId, later.issuanceId] }),
      );
    }
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'withholds duplicate evidence across individual and batch reads until refresh (intervening missing receipt %s)',
    async (missing) => {
      render(await page(empty));
      const region = screen.getByRole('region', allRevocations);
      const list = within(region);
      const mixed = { source: 'FIXTURE', items: [offset, later] };
      const repeated = { ...second.receipt, receiptRef: first.receipt.receiptRef };
      gateway
        .mockClear()
        .mockResolvedValueOnce(json(mixed))
        .mockResolvedValueOnce(json({ source: 'FIXTURE', receipt: first.receipt }));
      if (missing) {
        gateway.mockResolvedValueOnce(
          json({ source: 'FIXTURE', items: [{ ...first, receipt: null }] }),
        );
      }
      gateway
        .mockResolvedValueOnce(
          json({ source: 'FIXTURE', items: [{ issuanceId: later.issuanceId, receipt: repeated }] }),
        )
        .mockResolvedValueOnce(json(mixed));
      fireEvent.click(list.getByRole('button', openAll));
      fireEvent.click(await list.findByRole('button', { name: 'مشاهدهٔ رسید کسر امتیاز ۱' }));
      expect(await list.findByText(first.receipt.receiptRef)).toBeVisible();
      if (missing) {
        const firstRow = { name: 'انتخاب رسید کسر امتیاز ردیف ۱' };
        fireEvent.click(list.getByRole('checkbox', firstRow));
        fireEvent.click(list.getByRole('button', checkReceipts));
        expect(await list.findByText(/رسید کسر امتیاز پیدا نشد/)).toBeVisible();
        expect(region).not.toHaveTextContent(first.receipt.receiptRef);
        fireEvent.click(list.getByRole('checkbox', firstRow));
      }
      fireEvent.click(list.getByRole('checkbox', { name: 'انتخاب رسید کسر امتیاز ردیف ۲' }));
      fireEvent.click(list.getByRole('button', checkReceipts));
      expect(await list.findByRole('alert')).toHaveTextContent('یک رسید برای چند ردیف دریافت شد');
      expect(region).not.toHaveTextContent(first.receipt.receiptRef);
      expect(region).not.toHaveTextContent(/۱۲٬۳۴۵|۲٬۰۰۱|تأیید شد/);
      fireEvent.click(list.getByRole('button', { name: 'به‌روزرسانی فهرست ابطال‌ها' }));
      expect(await list.findAllByRole('listitem')).toHaveLength(2);
      expect(list.queryByRole('alert')).toBeNull();
      expect(region).not.toHaveTextContent(first.receipt.receiptRef);
    },
  );

  it('limits each request to five reviewed offsets and releases a slot on deselection', async () => {
    render(await page(empty));
    const list = within(screen.getByRole('region', allRevocations));
    gateway.mockClear().mockResolvedValueOnce(json(firstRevokedOutcomes));
    fireEvent.click(list.getByRole('button', openAll));
    const boxes = await list.findAllByRole('checkbox');
    for (const box of boxes.slice(0, 5)) fireEvent.click(box);
    expect(boxes[5]).toBeDisabled();
    const beforeAward = list.getByRole('button', { name: 'انتخاب ردیف ۱ برای صورت‌حساب' });
    expect(beforeAward).toBeDisabled();
    fireEvent.click(boxes[0]!);
    expect(boxes[5]).toBeEnabled();
    fireEvent.click(beforeAward);
    expect(beforeAward).toHaveAttribute('aria-pressed', 'true');
    expect(boxes[5]).toBeDisabled();
    expect(list.getByRole('button', statements)).toBeEnabled();
    fireEvent.click(beforeAward);
    expect(boxes[5]).toBeEnabled();
    expect(gateway).toHaveBeenCalledTimes(1);
  });
});

it('reads only a compensated revocation receipt and clears all list evidence on denied access', async () => {
  const view = render(await page(empty));
  const region = screen.getByRole('region', allRevocations);
  const list = within(region);
  const receiptRef = '01'.repeat(32);
  gateway
    .mockClear()
    .mockResolvedValueOnce(json(firstRevokedOutcomes))
    .mockResolvedValueOnce(
      json({ source: 'FIXTURE', receipt: { ...reversedBreakdown, receiptRef } }),
    )
    .mockResolvedValueOnce(json({ code: 'FORBIDDEN', message: 'denied' }, { status: 403 }));
  fireEvent.click(list.getByRole('button', openAll));
  const button = await list.findByRole('button', { name: 'مشاهدهٔ رسید کسر امتیاز ۲' });
  expect(list.queryByRole('button', { name: 'مشاهدهٔ رسید کسر امتیاز ۱' })).toBeNull();
  fireEvent.click(button);
  const row = list.getAllByRole('listitem')[1]!;
  expect(await within(row).findByText(receiptRef)).toBeVisible();
  expect(row).toHaveTextContent(/۲٬۰۰۱.*−۲٬۰۰۱.*۰/);
  expect(nonStandardSpelling(region.innerHTML)).toBeNull();
  expect(view.container.innerHTML + window.location.href).not.toMatch(/private-revoked|recheckRef/);
  expect(gateway.mock.calls[1]![1].body).toBe(
    JSON.stringify({ issuanceId: firstRevokedOutcomes.items[1]!.issuanceId }),
  );
  fireEvent.click(button);
  expect(await list.findByRole('alert')).toHaveTextContent('تأیید نشد');
  expect(list.getByRole('link', restartHistory)).toBeVisible();
  expect(region).not.toHaveTextContent(receiptRef);
  expect(region).not.toHaveTextContent(/۲٬۰۰۱|۵٬۰۰۰/);
  expect(list.queryByRole('list', { hidden: true })).toBeNull();
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
    revokedOutcomesUrl,
    issuanceUrl + '/compensation-receipt',
    issuanceUrl + '/compensation-receipt',
  ]);
});

it('pages through both fixture outcomes with signed deductions, retry and a fresh start', async () => {
  const view = render(await page(empty));
  const region = screen.getByRole('region', allRevocations);
  const list = within(region);
  expect(region).toHaveAttribute('dir', 'rtl');
  expect(region).toHaveTextContent('آزمایشی‌اند و قابل خرج یا تبدیل به اعتبار نیستند');
  expect(gateway.mock.calls.some(([url]) => String(url).startsWith(revokedOutcomesUrl))).toBe(
    false,
  );
  gateway.mockClear();
  gateway
    .mockResolvedValueOnce(json(firstRevokedOutcomes))
    .mockResolvedValueOnce(json({}, { status: 503 }))
    .mockResolvedValueOnce(json(lastRevokedOutcomes))
    .mockResolvedValueOnce(json(firstRevokedOutcomes))
    .mockResolvedValueOnce(json({}, { status: 400 }))
    .mockResolvedValueOnce(json({ source: 'FIXTURE', items: [] }));
  fireEvent.click(list.getByRole('button', openAll));
  const next = await list.findByRole('button', nextRevocations);
  const rows = list.getAllByRole('listitem');
  expect(rows).toHaveLength(25);
  expect(rows[0]).toHaveTextContent('ابطال ۱ · پیش از ثبت امتیاز آزمایشی · امتیاز افزوده‌شده ۰');
  expect(rows[0]).not.toHaveTextContent('اصلاح بابت ابطال');
  expect(rows[1]).toHaveTextContent(
    /ابطال ۲ · امتیاز آزمایشی پس از ثبت به‌طور کامل کسر شد.*۵٬۰۰۰.*−۲٬۹۹۹.*۲٬۰۰۱.*−۲٬۰۰۱.*۰/,
  );
  expect(within(rows[1]!).getByText('−۲٬۰۰۱')).toHaveAttribute('dir', 'ltr');
  expect(nonStandardSpelling(region.innerHTML)).toBeNull();
  expect(view.container.innerHTML + window.location.href).not.toMatch(
    /private-revoked|recheckRef|revocationPage|COMPENSATED|REVOKED_BEFORE_AWARD|addedPoints/,
  );
  fireEvent.click(next);
  expect(await list.findByRole('alert')).toHaveTextContent('دریافت فهرست ابطال‌ها ممکن نشد');
  expect(list.queryByRole('list', { hidden: true })).toBeNull();
  fireEvent.click(list.getByRole('button', retryRevocations));
  expect(await list.findByRole('listitem')).toHaveTextContent(/ابطال ۲۶.*−۱۲٬۳۴۵.*۰/);
  expect(list.queryByRole('button', nextRevocations)).toBeNull();
  fireEvent.click(list.getByRole('button', previousRevocations));
  fireEvent.click(await list.findByRole('button', nextRevocations));
  expect(await list.findByRole('alert')).toHaveTextContent('از صفحهٔ اول شروع کنید');
  expect(list.queryByRole('button', retryRevocations)).toBeNull();
  expect(list.queryByRole('button', previousRevocations)).toBeNull();
  fireEvent.click(list.getByRole('button', { name: 'صفحهٔ اول ابطال‌ها' }));
  expect(await list.findByText('برای شما ابطال صدوری ثبت نشده است.')).toBeVisible();
  const continuation = revokedOutcomesUrl + '&cursor=' + firstRevokedOutcomes.nextCursor;
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
    revokedOutcomesUrl,
    continuation,
    continuation,
    revokedOutcomesUrl,
    continuation,
    revokedOutcomesUrl,
  ]);
  expect(mockReplace).not.toHaveBeenCalled();
  expect(mockRefresh).not.toHaveBeenCalled();
});

it('hides all amounts on an unconfirmed recheck and retries the mixed page privately', async () => {
  render(await page(empty));
  const region = screen.getByRole('region', allRevocations);
  const list = within(region);
  gateway.mockClear();
  gateway
    .mockResolvedValueOnce(json(firstRevokedOutcomes))
    .mockResolvedValueOnce(json({}, { status: 403 }))
    .mockResolvedValueOnce(json(lastRevokedOutcomes));
  fireEvent.click(list.getByRole('button', openAll));
  fireEvent.click(await list.findByRole('button', recheckFirst));
  expect(await list.findByRole('alert')).toHaveTextContent('دریافت فهرست ابطال‌ها ممکن نشد');
  expect(list.queryByRole('list', { hidden: true })).toBeNull();
  expect(region).not.toHaveTextContent('۲٬۰۰۱');
  expect(list.queryByRole('link')).toBeNull();
  fireEvent.click(list.getByRole('button', retryRevocations));
  expect(await list.findByRole('listitem')).toHaveTextContent(/ابطال ۱.*−۱۲٬۳۴۵.*۰/);
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
    revokedOutcomesUrl,
    issuanceUrl + '/outcome',
    revokedOutcomesUrl,
  ]);
});

it('withholds duplicate outcomes and removes mixed rows and navigation on lost ownership', async () => {
  render(await page(empty));
  const region = screen.getByRole('region', allRevocations);
  const list = within(region);
  gateway.mockClear();
  gateway
    .mockResolvedValueOnce(json(firstRevokedOutcomes))
    .mockResolvedValueOnce(
      json({ source: 'FIXTURE', items: firstRevokedOutcomes.items.slice(1, 2) }),
    )
    .mockResolvedValueOnce(json(lastRevokedOutcomes))
    .mockResolvedValueOnce(json({ code: 'FORBIDDEN', message: 'denied' }, { status: 403 }));
  fireEvent.click(list.getByRole('button', openAll));
  fireEvent.click(await list.findByRole('button', nextRevocations));
  expect(await list.findByRole('alert')).toHaveTextContent('پاسخ فهرست ابطال‌ها معتبر نبود');
  expect(list.queryByRole('list', { hidden: true })).toBeNull();
  fireEvent.click(list.getByRole('button', retryRevocations));
  fireEvent.click(await list.findByRole('button', { name: 'بررسی دوبارهٔ ابطال ۲۶' }));
  expect(await list.findByRole('alert')).toHaveTextContent('دسترسی به فهرست ابطال‌ها تأیید نشد');
  expect(list.queryByRole('list', { hidden: true })).toBeNull();
  expect(list.queryByRole('button')).toBeNull();
  expect(region).not.toHaveTextContent(/۲٬۰۰۱|۱۲٬۳۴۵/);
});

it('discovers pre-award revocations without grants or a reference and privately retries the outcome', async () => {
  const view = render(await page(empty));
  const list = within(revocationsRegion());
  expect(revocationsRegion()).toHaveAttribute('dir', 'rtl');
  expect(gateway.mock.calls.some(([url]) => String(url).startsWith(revocationsUrl))).toBe(false);
  gateway.mockClear();
  gateway
    .mockResolvedValueOnce(json(lastRevocations))
    .mockResolvedValueOnce(json({}, { status: 503 }))
    .mockResolvedValueOnce(json(preAwardRevocation));
  fireEvent.click(list.getByRole('button', openRevocations));
  const row = await list.findByRole('listitem');
  expect(row).toHaveTextContent('ابطال ۱ · امتیاز افزوده‌شده ۰');
  expect(row).not.toHaveTextContent(/تأیید شده است|اصلاح بابت ابطال/);
  fireEvent.click(list.getByRole('button', recheckFirst));
  expect(await list.findByRole('alert')).toHaveTextContent('دوباره تلاش کنید');
  expect(list.queryByRole('link')).toBeNull();
  fireEvent.click(list.getByRole('button', recheckFirst));
  expect(await within(row).findByRole('status')).toHaveTextContent(
    /پیش از ثبت امتیاز صدور تأیید شده است.*هیچ امتیازی اضافه نشده است/,
  );
  expect(nonStandardSpelling(revocationsRegion().innerHTML)).toBeNull();
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
    revocationsUrl,
    issuanceUrl + '/outcome',
    issuanceUrl + '/outcome',
  ]);
  for (const [, init] of gateway.mock.calls.slice(1)) {
    expect(init).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      body: JSON.stringify({ issuanceId: lastRevocations.revocations[0]!.issuanceId }),
    });
  }
  expect(view.container.innerHTML + window.location.href).not.toMatch(
    /private-pre-award|recheckRef|revocationPage|REVOKED_BEFORE_AWARD|addedPoints/,
  );
  expect(mockReplace).not.toHaveBeenCalled();
  expect(mockRefresh).not.toHaveBeenCalled();
  gateway.mockResolvedValueOnce(json({ code: 'FORBIDDEN', message: 'denied' }, { status: 403 }));
  fireEvent.click(list.getByRole('button', recheckFirst));
  expect(await list.findByRole('alert')).toHaveTextContent('دسترسی به فهرست ابطال‌ها تأیید نشد');
  expect(list.queryByRole('list')).toBeNull();
  expect(list.queryByRole('button')).toBeNull();
  expect(revocationsRegion()).not.toHaveTextContent('هیچ امتیازی اضافه نشده است');
});

it('shows an authoritative compensated award separately when a listed revocation is rechecked', async () => {
  render(await page(fixture, member(), 200, 'all'));
  const list = within(revocationsRegion());
  gateway.mockClear();
  gateway
    .mockResolvedValueOnce(json(lastRevocations))
    .mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: reversedBreakdown }));
  fireEvent.click(list.getByRole('button', openRevocations));
  const row = await list.findByRole('listitem');
  fireEvent.click(list.getByRole('button', recheckFirst));
  expect(await within(row).findByRole('status')).toHaveTextContent(
    /بررسی تازهٔ ردیف ۱.*سابقهٔ ثبت امتیاز.*اصلاح بابت ابطال−۲٬۰۰۱/,
  );
  expect(row).not.toHaveTextContent(/امتیاز افزوده‌شده ۰|پیش از ثبت امتیاز صدور تأیید شده است/);
  expect(issuanceRegion()).toHaveTextContent(/۱۴٬۳۴۶.*−۲٬۰۰۱.*۱۲٬۳۴۵.*صدور ۲ \(باطل‌شده\)/);
  expect(changedAwards()).toBeNull();
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
    revocationsUrl,
    issuanceUrl + '/outcome',
  ]);
  gateway.mockResolvedValueOnce(json({ source: 'FIXTURE', receipt: null }));
  fireEvent.click(within(row).getByRole('button', { name: 'مشاهدهٔ رسید کسر امتیاز ۱' }));
  expect(await within(row).findByRole('alert')).toHaveTextContent('رسید کسر امتیاز پیدا نشد');
  expect(row).not.toHaveTextContent(/امتیاز افزوده‌شده ۰|پیش از ثبت امتیاز|۲٬۰۰۱/);
});

it('rereads the preceding sealed page after a failed third page without restoring private rows', async () => {
  render(await page(empty));
  const list = within(revocationsRegion());
  const middle = firstRevocations.revocations.map((row) => ({
    ...row,
    issuanceId: row.issuanceId + '-middle',
  }));
  const nextCursor = middle.at(-1)!.issuanceId;
  let finish!: (response: Response) => void;
  gateway.mockClear();
  gateway
    .mockResolvedValueOnce(json(firstRevocations))
    .mockResolvedValueOnce(json({ source: 'FIXTURE', revocations: middle, nextCursor }))
    .mockResolvedValueOnce(json({}, { status: 503 }))
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
  fireEvent.click(list.getByRole('button', openRevocations));
  fireEvent.click(await list.findByRole('button', nextRevocations));
  const firstOnSecond = { name: 'بررسی دوبارهٔ ابطال ۲۶' };
  expect(await list.findByRole('button', firstOnSecond)).toBeVisible();
  fireEvent.click(list.getByRole('button', nextRevocations));
  expect(await list.findByRole('alert')).toHaveTextContent('دریافت فهرست ابطال‌ها ممکن نشد');
  expect(list.queryByRole('list', { hidden: true })).toBeNull();
  expect(list.getByRole('button', retryRevocations)).toBeVisible();
  await act(async () => {
    fireEvent.click(list.getByRole('button', previousRevocations));
  });
  expect(list.getByRole('status')).toHaveTextContent('در حال دریافت فهرست ابطال‌ها');
  expect(list.queryByRole('list', { hidden: true })).toBeNull();
  expect(list.queryByRole('button', { hidden: true })).toBeNull();
  await act(async () => {
    finish(json(lastRevocations));
  });
  expect(list.getByRole('status')).toHaveTextContent('صفحهٔ ۲');
  expect(list.getAllByRole('listitem')).toHaveLength(1);
  expect(list.getByRole('button', firstOnSecond)).toBeVisible();
  expect(list.queryByRole('button', nextRevocations)).toBeNull();
  expect(revocationsRegion().innerHTML).not.toContain('private-pre-award');
  const second = revocationsUrl + '&cursor=' + firstRevocations.nextCursor;
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
    revocationsUrl,
    second,
    revocationsUrl + '&cursor=' + nextCursor,
    second,
  ]);
});

it('keeps private rows hidden when returning from a malformed continuation is refused', async () => {
  render(await page(empty));
  const list = within(revocationsRegion());
  gateway.mockClear();
  gateway
    .mockResolvedValueOnce(json(firstRevocations))
    .mockResolvedValueOnce(json(firstRevocations))
    .mockResolvedValueOnce(json(firstRevocations, { status: 403 }));
  fireEvent.click(list.getByRole('button', openRevocations));
  fireEvent.click(await list.findByRole('button', nextRevocations));
  expect(await list.findByRole('alert')).toHaveTextContent('پاسخ فهرست ابطال‌ها معتبر نبود');
  expect(list.queryByRole('list', { hidden: true })).toBeNull();
  fireEvent.click(list.getByRole('button', previousRevocations));
  expect(await list.findByRole('alert')).toHaveTextContent('دسترسی به فهرست ابطال‌ها تأیید نشد');
  expect(list.queryByRole('list', { hidden: true })).toBeNull();
  expect(list.queryByRole('button', { hidden: true })).toBeNull();
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
    revocationsUrl,
    revocationsUrl + '&cursor=' + firstRevocations.nextCursor,
    revocationsUrl,
  ]);
});

it.each(['NO_SESSION', 'NO_ORGANIZATION'] as const)(
  'allows recovery during a session outage but discards the list on %s',
  async (reason) => {
    render(await page(empty));
    const list = within(revocationsRegion());
    gateway.mockResolvedValueOnce(json(firstRevocations));
    fireEvent.click(list.getByRole('button', openRevocations));
    const next = await list.findByRole('button', nextRevocations);
    gateway.mockClear();
    jest.mocked(currentSession).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    jest
      .mocked(missingSessionReason)
      .mockResolvedValueOnce('SESSION_UNAVAILABLE')
      .mockResolvedValueOnce(reason);
    fireEvent.click(next);
    expect(await list.findByRole('alert')).toHaveTextContent(
      SESSION_REFUSAL_MESSAGES.SESSION_UNAVAILABLE,
    );
    expect(list.queryByRole('list', { hidden: true })).toBeNull();
    expect(list.getByRole('button', retryRevocations)).toBeVisible();
    expect(list.queryByRole('link', restartHistory)).toBeNull();
    fireEvent.click(list.getByRole('button', previousRevocations));
    expect(await list.findByRole('alert')).toHaveTextContent(SESSION_REFUSAL_MESSAGES[reason]);
    expect(list.getByRole('link', restartHistory)).toBeVisible();
    expect(list.queryByRole('list', { hidden: true })).toBeNull();
    expect(list.queryByRole('button', { hidden: true })).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('retries the same private page, rereads previous rows and preserves the grant and compensation totals', async () => {
  render(await page(fixture, member(), 200, 'all'));
  const list = within(revocationsRegion());
  const totals = /۱۴٬۳۴۶.*−۲٬۰۰۱.*۱۲٬۳۴۵.*صدور ۲ \(باطل‌شده\)/;
  expect(issuanceRegion()).toHaveTextContent(totals);
  gateway.mockClear();
  gateway
    .mockResolvedValueOnce(json(firstRevocations))
    .mockResolvedValueOnce(json({}, { status: 503 }))
    .mockResolvedValueOnce(json(lastRevocations))
    .mockResolvedValueOnce(json(firstRevocations))
    .mockResolvedValueOnce(json({}, { status: 400 }))
    .mockResolvedValueOnce(json({ source: 'FIXTURE', revocations: [] }));
  fireEvent.click(list.getByRole('button', openRevocations));
  fireEvent.click(await list.findByRole('button', nextRevocations));
  expect(await list.findByRole('alert')).toHaveTextContent('دریافت فهرست ابطال‌ها ممکن نشد');
  expect(list.queryByRole('listitem')).toBeNull();
  expect(list.getByRole('button', previousRevocations)).toBeVisible();
  fireEvent.click(list.getByRole('button', retryRevocations));
  expect(await list.findByRole('button', { name: 'بررسی دوبارهٔ ابطال ۲۶' })).toBeVisible();
  expect(list.getByRole('status')).toHaveTextContent('صفحهٔ ۲');
  expect(list.queryByRole('button', nextRevocations)).toBeNull();
  fireEvent.click(list.getByRole('button', previousRevocations));
  expect(await list.findByRole('button', recheckFirst)).toBeVisible();
  expect(list.getAllByRole('listitem')).toHaveLength(25);
  expect(revocationsRegion().innerHTML).not.toMatch(/private-pre-award|−۲٬۰۰۱|۱۲٬۳۴۵/);
  fireEvent.click(list.getByRole('button', nextRevocations));
  expect(await list.findByRole('alert')).toHaveTextContent('دیگر معتبر نیست');
  expect(list.queryByRole('list', { hidden: true })).toBeNull();
  expect(list.queryByRole('button', previousRevocations)).toBeNull();
  expect(list.queryByRole('button', retryRevocations)).toBeNull();
  fireEvent.click(list.getByRole('button', { name: 'صفحهٔ اول ابطال‌ها' }));
  expect(await list.findByText(/برای شما ابطالی پیش از ثبت امتیاز/)).toBeVisible();
  expect(list.queryByRole('button', previousRevocations)).toBeNull();
  expect(issuanceRegion()).toHaveTextContent(totals);
  expect(changedAwards()).toBeNull();
  const after = revocationsUrl + '&cursor=' + firstRevocations.nextCursor;
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
    revocationsUrl,
    after,
    after,
    revocationsUrl,
    after,
    revocationsUrl,
  ]);
  expect(window.location.href).not.toContain('private-pre-award');
  fireEvent.click(list.getByRole('button', { name: 'بستن فهرست ابطال‌ها' }));
  expect(list.getByRole('button', openRevocations)).toBeVisible();
});

it('keeps a fresh list when a recheck from the discarded page is refused late', async () => {
  render(await page(empty));
  const list = within(revocationsRegion());
  let finish!: (response: Response) => void;
  gateway
    .mockResolvedValueOnce(json(lastRevocations))
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(json({ source: 'FIXTURE', revocations: [] }));
  fireEvent.click(list.getByRole('button', openRevocations));
  const row = await list.findByRole('button', recheckFirst);
  await act(async () => {
    fireEvent.click(row);
  });
  fireEvent.click(list.getByRole('button', { name: 'به‌روزرسانی فهرست ابطال‌ها' }));
  const fresh = await list.findByText(/برای شما ابطالی پیش از ثبت امتیاز/);
  await act(async () => {
    finish(json({ code: 'FORBIDDEN', message: 'denied' }, { status: 403 }));
  });
  expect(fresh).toBeVisible();
  expect(list.queryByRole('alert')).toBeNull();
});

it.each(['list', 'recheck'])(
  'discards the open list and a late %s result across accounts',
  async (request) => {
    const view = render(await page(empty));
    const list = within(revocationsRegion());
    gateway.mockResolvedValueOnce(json(lastRevocations));
    fireEvent.click(list.getByRole('button', openRevocations));
    const row = await list.findByRole('button', recheckFirst);
    let finish!: (response: Response) => void;
    gateway.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () => {
      fireEvent.click(
        request === 'list' ? list.getByRole('button', { name: 'به‌روزرسانی فهرست ابطال‌ها' }) : row,
      );
    });
    view.rerender(await page(empty, member('ORG-B')));
    const next = within(revocationsRegion());
    expect(next.getByRole('button', openRevocations)).toBeEnabled();
    gateway.mockResolvedValueOnce(json({ source: 'FIXTURE', revocations: [] }));
    fireEvent.click(next.getByRole('button', openRevocations));
    expect(await next.findByText(/برای شما ابطالی پیش از ثبت امتیاز/)).toBeVisible();
    await act(async () => {
      finish(json(request === 'list' ? firstRevocations : preAwardRevocation));
    });
    expect(next.queryByRole('list')).toBeNull();
    expect(next.getByRole('status')).toHaveTextContent('برای شما ابطالی پیش از ثبت امتیاز');
    expect(row).not.toBeInTheDocument();
  },
);

function comparison(): HTMLElement {
  return within(issuanceRegion()).getByRole('status');
}

function changedAwards(): HTMLElement | null {
  return screen.queryByRole('list', { name: 'تغییر امتیاز صدورها بابت ابطال' });
}

function offset(row: typeof issued): typeof issued {
  return { ...row, compensationPoints: -row.originalPoints, remainingPoints: 0 };
}

function refresh(): void {
  const before = mockRefresh.mock.calls.length;
  fireEvent.click(screen.getByRole('button', button));
  expect(mockRefresh).toHaveBeenCalledTimes(before + 1);
  expect(comparison()).toBeEmptyDOMElement();
}

function expectChanges(...values: string[]): void {
  const status = comparison();
  expect(status).toHaveTextContent('کل سابقهٔ صدور از آخرین دریافت موفق');
  expect(nonStandardSpelling(status.innerHTML)).toBeNull();
  expect(
    Array.from(status.querySelectorAll('dd bdi[dir="ltr"]'), (node) => node.textContent),
  ).toEqual(values);
}

it('compares the whole fixture even under a filter, advancing the baseline on replay and compensation', async () => {
  const view = render(await page(fixture));
  expect(comparison()).toBeEmptyDOMElement();
  refresh();
  view.rerender(await page(fixture));
  expectChanges('۰', '۰', '۰');
  expect(changedAwards()).toBeNull();
  expect(comparison()).toHaveTextContent('تغییری نکرده است');
  refresh();
  view.rerender(await page(compensated));
  expectChanges('۰', '−۱۲٬۳۴۵', '−۱۲٬۳۴۵');
  expect(comparison()).not.toHaveTextContent('تغییری نکرده است');
  expect(changedAwards()).toHaveTextContent(/صدور ۱.*از ۰ به −۱۲٬۳۴۵/);
  expect(issuanceRegion()).toHaveTextContent('موردی با این فیلتر پیدا نشد');
  refresh();
  expect(changedAwards()).toBeNull();
  view.rerender(await page(compensated));
  expectChanges('۰', '۰', '۰');
  expect(changedAwards()).toBeNull();
  const reads = gateway.mock.calls.filter(([url]) => String(url) === issuancePageUrl);
  expect(reads).toHaveLength(4);
  for (const [, init] of reads) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
  }
  expect(view.container.innerHTML).not.toMatch(
    /private-active|private-revoked|issuanceId|990001|۹۹۰٬۰۰۱/,
  );
});

it.each([
  ['retainedOnly', retainedPageUrl],
  ['cappedRetained', cappedRetainedPageUrl],
] as const)(
  'refreshes %s history without attributing a global reversal to a missing award',
  async (filter, url) => {
    const session = member();
    const view = render(await page({ ...fixture, history: [issued] }, session, 200, filter));
    expect(issuanceRegion()).toHaveTextContent('صدور ۱');
    refresh();
    view.rerender(await page({ ...compensated, history: [] }, session, 200, filter));
    expectChanges('۰', '−۱۲٬۳۴۵', '−۱۲٬۳۴۵');
    expect(changedAwards()).toBeNull();
    expect(issuanceRegion()).toHaveTextContent('موردی با این فیلتر پیدا نشد');
    expect(issuanceRegion()).not.toHaveTextContent('صدور ۱');
    expect(
      gateway.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(issuanceUrl)),
    ).toEqual([url, url]);
  },
);

it('matches only previously visible awards despite new seals, equal points, reordering and unchanged totals', async () => {
  const second = { ...issued, issuanceId: 'private-second' };
  const hidden = { ...issued, issuanceId: 'private-hidden' };
  const before = {
    source: 'FIXTURE',
    history: [issued, second, offset(hidden)],
    summary: { originalPoints: '37035', compensationPoints: '-12345', remainingPoints: '24690' },
  };
  // The old one-hour seals must already be expired when the detail action runs.
  const priorRead = Date.now() - 61 * 60 * 1000;
  const clock = jest.spyOn(Date, 'now').mockReturnValue(priorRead);
  const initial = await page(before).finally(() => clock.mockRestore());
  const view = render(initial);
  refresh();
  view.rerender(await page({ ...before, history: [hidden, issued, offset(second)] }));
  expectChanges('۰', '۰', '۰');
  const changes = changedAwards();
  if (!changes) throw new Error('Missing compensation change');
  expect(within(changes).getAllByRole('listitem')).toHaveLength(1);
  expect(changes).toHaveTextContent(/صدور ۳.*از ۰ به −۱۲٬۳۴۵.*فیلتر/);
  expect(changes).toHaveTextContent('شماره در نمایش قبلی ۲');
  expect(nonStandardSpelling(changes.innerHTML)).toBeNull();
  expect(issuanceRegion().querySelector('details')).not.toHaveTextContent('صدور ۳');
  expect(gateway.mock.calls.some(([, init]) => init.method === 'POST')).toBe(false);

  gateway.mockClear();
  gateway.mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: issuedAfterCompensation }));
  fireEvent.click(within(changes).getByRole('button', { name: 'بررسی دوبارهٔ امتیاز صدور ۳' }));
  expect(await within(changes).findByRole('status')).toHaveTextContent(
    'از آخرین بررسی موفق تغییری نکرده است',
  );
  expect(gateway).toHaveBeenCalledTimes(1);
  const [url, init] = gateway.mock.calls[0]!;
  expect(String(url)).toBe(issuanceUrl + '/outcome');
  expect(init).toMatchObject({
    method: 'POST',
    cache: 'no-store',
    body: JSON.stringify({ issuanceId: second.issuanceId }),
  });
  expect(new Headers(init.headers).get('x-organization-id')).toBe(member().organizationId);
  expect(issuanceRegion().innerHTML).not.toMatch(
    /private-|issuanceId|recheckRef|matchKey|USR-TEST|ORG-A|ریال/,
  );
});

it('lists every confirmed change but skips a replacement with the same position and points', async () => {
  const second = { ...issued, issuanceId: 'private-second' };
  const third = { ...issued, issuanceId: 'private-third' };
  const before = {
    source: 'FIXTURE',
    history: [issued, second, third],
    summary: { originalPoints: '37035', compensationPoints: '0', remainingPoints: '37035' },
  };
  const view = render(await page(before));
  refresh();
  view.rerender(
    await page({
      ...before,
      history: [offset({ ...issued, issuanceId: 'private-new' }), offset(second), offset(third)],
      summary: { originalPoints: '37035', compensationPoints: '-37035', remainingPoints: '0' },
    }),
  );
  expectChanges('۰', '−۳۷٬۰۳۵', '−۳۷٬۰۳۵');
  expect(comparison()).toHaveTextContent('در ۲ صدور از فهرست قبلی');
  const changes = changedAwards();
  if (!changes) throw new Error('Missing matched awards');
  expect(
    within(changes)
      .getAllByRole('button')
      .map((action) => action.textContent),
  ).toEqual([
    'بررسی دوبارهٔ امتیاز صدور ۲',
    'مشاهدهٔ رسید کسر امتیاز ۲',
    'بررسی دوبارهٔ امتیاز صدور ۳',
    'مشاهدهٔ رسید کسر امتیاز ۳',
  ]);
  expect(changes).not.toHaveTextContent('صدور ۱');

  const receiptRef = 'ef'.repeat(32);
  gateway
    .mockClear()
    .mockResolvedValueOnce(
      json({ source: 'FIXTURE', receipt: { ...issuedAfterCompensation, receiptRef } }),
    );
  fireEvent.click(within(changes).getByRole('button', { name: 'مشاهدهٔ رسید کسر امتیاز ۲' }));
  expect(await within(changes).findByText(receiptRef)).toBeVisible();
  expect(gateway).toHaveBeenCalledTimes(1);
  const [url, init] = gateway.mock.calls[0]!;
  expect(String(url)).toBe(issuanceUrl + '/compensation-receipt');
  expect(init.body).toBe(JSON.stringify({ issuanceId: second.issuanceId }));
});

it('offers a single detail action per changed award even when all rows remain in the list', async () => {
  const view = render(await page(fixture, member(), 200, 'all'));
  refresh();
  view.rerender(await page(compensated, member(), 200, 'all'));
  const action = within(issuanceRegion()).getByRole('button', {
    name: 'بررسی دوبارهٔ امتیاز صدور ۱',
  });
  expect(changedAwards()).toContainElement(action);
  expect(changedAwards()).not.toHaveTextContent(/صدور ۲|فیلتر/);
  expect(issuanceRegion().querySelector('details')).toHaveTextContent('صدور ۱ (باطل‌شده)');
});

it('preserves one-point changes above the safe integer range across refreshes and replay', () => {
  function read(
    readId: string,
    originalPoints: string,
    compensationPoints = '0',
    remainingPoints = originalPoints,
  ): React.JSX.Element {
    return (
      <section aria-label="امتیازهای من از صدور بیمه‌نامه (شبیه‌سازی)">
        <IssuanceRefresh
          readId={readId}
          rows={[]}
          summary={{ originalPoints, compensationPoints, remainingPoints }}
        />
      </section>
    );
  }

  const view = render(read('initial', '9007199254740992'));
  expect(comparison()).toBeEmptyDOMElement();

  refresh();
  view.rerender(read('first', '9007199254740993'));
  expectChanges('+۱', '۰', '+۱');

  refresh();
  view.rerender(read('second', '9007199254740994'));
  expectChanges('+۱', '۰', '+۱');

  refresh();
  view.rerender(read('reversal', '9007199254740994', '-1', '9007199254740993'));
  expectChanges('۰', '−۱', '−۱');

  refresh();
  view.rerender(read('replay', '9007199254740994', '-1', '9007199254740993'));
  expectChanges('۰', '۰', '۰');
  expect(comparison()).toHaveTextContent('تغییری نکرده است');
});

it('shows newly posted awards first on refresh and keeps their compensation visible', async () => {
  const view = render(await page(fixture, member(), 200, 'all'));
  refresh();
  const updated = { ...mixed, history: [...mixed.history.slice(2), ...fixture.history] };
  view.rerender(await page(updated, member(), 200, 'all'));
  expectChanges('+۱۵۴', '−۹۹', '+۵۵');
  const rows = issuanceRegion().querySelectorAll('li[value]');
  expect(rows).toHaveLength(4);
  expect(rows[0]).toHaveTextContent(/صدور ۱.*۵۵/);
  expect(rows[1]).toHaveTextContent(/صدور ۲ \(باطل‌شده\).*−۹۹/);
  expect(rows[2]).toHaveTextContent(/صدور ۳.*۱۲٬۳۴۵/);
  expect(rows[3]).toHaveTextContent(/صدور ۴ \(باطل‌شده\).*−۲٬۰۰۱/);
  expect(changedAwards()).toBeNull();
});

it('uses a fresh navigation as the baseline without announcing an unsolicited change', async () => {
  const view = render(await page(empty));
  view.rerender(await page(fixture));
  expect(comparison()).toBeEmptyDOMElement();
  refresh();
  view.rerender(await page(mixed));
  expectChanges('+۱۵۴', '−۹۹', '+۵۵');
  expect(changedAwards()).toBeNull();
  view.rerender(await page(compensated, member(), 200, 'all'));
  expect(changedAwards()).toBeNull();
  view.rerender(await page(compensated));
  refresh();
  view.rerender(await page(fixture));
  expectChanges('۰', '+۱۲٬۳۴۵', '+۱۲٬۳۴۵');
  expect(changedAwards()).toBeNull();
});

it.each([503, 200])(
  'hides stale changes after a failed read (%i) and retries from the last success',
  async (status) => {
    const view = render(await page(empty));
    refresh();
    view.rerender(await page(fixture));
    expectChanges('+۱۴٬۳۴۶', '−۲٬۰۰۱', '+۱۲٬۳۴۵');
    refresh();
    view.rerender(await page({ ...mixed, summary: empty.summary }, member(), status));
    expect(comparison()).toBeEmptyDOMElement();
    expect(changedAwards()).toBeNull();
    expect(
      within(issuanceRegion()).queryByRole('button', { name: /بررسی دوبارهٔ امتیاز صدور/ }),
    ).toBeNull();
    expect(screen.getByText('دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد')).toBeInTheDocument();
    refresh();
    view.rerender(await page(compensated));
    expectChanges('۰', '−۱۲٬۳۴۵', '−۱۲٬۳۴۵');
    expect(changedAwards()).toHaveTextContent('صدور ۱');
  },
);

it.each([
  ['login', { ...member(), csrfToken: 'new-login' }],
  ['tenant', member('ORG-B')],
] as const)('discards an in-flight comparison on a different %s', async (_, next) => {
  const view = render(await page(fixture));
  refresh();
  view.rerender(await page(compensated, next));
  expect(comparison()).toBeEmptyDOMElement();
  expect(changedAwards()).toBeNull();
  expect(view.container).not.toHaveTextContent('۱۲٬۳۴۵');
  refresh();
  view.rerender(await page(mixed, next));
  expectChanges('+۱۵۴', '+۱۲٬۲۴۶', '+۱۲٬۴۰۰');
  expect(changedAwards()).toBeNull();
});

it.each([401, 403, 404])(
  'clears comparisons and the baseline on access loss (%i)',
  async (status) => {
    const view = render(await page(fixture, member(), 200, 'all'));
    refresh();
    view.rerender(await page(compensated, member(), 200, 'all'));
    expectChanges('۰', '−۱۲٬۳۴۵', '−۱۲٬۳۴۵');
    expect(changedAwards()).toHaveTextContent('صدور ۱');
    refresh();
    view.rerender(await page(fixture, member(), status));
    expect(changedAwards()).toBeNull();
    expect(screen.queryByRole('button', button)).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'شناسهٔ صدور بیمه‌نامه' })).toBeNull();
    expect(view.container).not.toHaveTextContent(/آخرین دریافت موفق|۱۴٬۵۰۰|۱۴٬۳۴۶/);
    view.rerender(await page(fixture, member(), 503));
    refresh();
    view.rerender(await page(fixture));
    expect(comparison()).toBeEmptyDOMElement();
    expect(changedAwards()).toBeNull();
  },
);

it('rechecks equal awards by original identity after filtering and keeps later offsets out of both totals', async () => {
  const third = { ...issued, issuanceId: 'private-third' };
  const history = {
    source: 'FIXTURE',
    history: [issued, revoked, third],
    summary: { originalPoints: '26691', compensationPoints: '-2001', remainingPoints: '24690' },
  };
  const view = render(await page(history));
  const section = screen.getByRole('region', { name: /امتیازهای من از صدور بیمه‌نامه/ });
  const [first, last] = within(section).getAllByRole('listitem');
  if (!first || !last) throw new Error('Expected both retained awards');
  const checkThird = within(last).getByRole('button', { name: 'بررسی دوبارهٔ امتیاز صدور ۳' });
  gateway.mockClear();
  gateway
    .mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: issuedBreakdown }))
    .mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: issuedAfterCompensation }))
    .mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: issuedBreakdown }));
  fireEvent.click(checkThird);
  expect(checkThird).toBeDisabled();
  expect(await within(last).findByRole('status')).toHaveTextContent('امتیاز باقی‌مانده۱۲٬۳۴۵');
  expect(within(last).getByRole('status')).toHaveTextContent(
    'از آخرین بررسی موفق تغییری نکرده است',
  );
  expect(within(last).queryByRole('button', button)).toBeNull();
  fireEvent.click(checkThird);
  expect(within(last).queryByRole('status')).toBeNull();
  const latest = await within(last).findByRole('status');
  expect(latest).toHaveTextContent('نتیجهٔ بررسی دوبارهٔ صدور ۳');
  expect(latest).toHaveTextContent('از آخرین بررسی موفق تغییر کرده است');
  expect(latest).toHaveTextContent('به‌روزرسانی سابقهٔ صدور');
  expect(within(first).queryByRole('status')).toBeNull();
  const statements = Array.from(section.querySelectorAll('dl'), (list) =>
    Array.from(list.querySelectorAll('dd'), (node) => node.textContent),
  );
  expect(statements).toEqual([
    ['۲۶٬۶۹۱', '−۲٬۰۰۱', '۲۴٬۶۹۰'],
    ['۲۴٬۶۹۰', '۰', '۲۴٬۶۹۰'],
    ['۱۲٬۳۴۵', '۰', '۱۲٬۳۴۵'],
    ['۱۲٬۳۴۵', '۰', '۱۲٬۳۴۵'],
    ['۱۵٬۰۰۰', '−۲٬۶۵۵', '۱۲٬۳۴۵', '−۱۲٬۳۴۵', '۰'],
  ]);
  fireEvent.click(within(first).getByRole('button', { name: 'بررسی دوبارهٔ امتیاز صدور ۱' }));
  expect(await within(first).findByRole('status')).toHaveTextContent('امتیاز باقی‌مانده۱۲٬۳۴۵');
  expect(within(first).getByRole('status')).toHaveTextContent(
    'از آخرین بررسی موفق تغییری نکرده است',
  );
  expect(latest).toBeVisible();
  expect(mockRefresh).not.toHaveBeenCalled();
  expect(gateway.mock.calls).toHaveLength(3);
  gateway.mock.calls.forEach(([url, init], index) => {
    expect(String(url)).toBe(issuanceUrl + '/outcome');
    expect(init).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      body: JSON.stringify({ issuanceId: index === 2 ? issued.issuanceId : third.issuanceId }),
    });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
    expect(headers.get('x-organization-id')).toBe(member().organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
  });
  expect(section.innerHTML).not.toMatch(/private-|issuanceId|recheckRef|990001|۹۹۰٬۰۰۱|ریال/);
  expect(nonStandardSpelling(section.innerHTML)).toBeNull();
  expect(window.location.href).not.toMatch(/private-|issuanceId|recheckRef/);
  fireEvent.click(within(last).getByRole('button', button));
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  expect(mockReplace).not.toHaveBeenCalled();

  jest.mocked(currentSession).mockResolvedValue({ ...member(), issuedAt: member().issuedAt + 1 });
  fireEvent.click(checkThird);
  expect(await within(last).findByRole('alert')).toHaveTextContent('تأیید نشد');
  expect(within(last).queryByRole('status')).toBeNull();
  expect(within(last).queryByRole('button', button)).toBeNull();
  expect(checkThird).not.toBeInTheDocument();
  expect(gateway.mock.calls).toHaveLength(3);
  view.rerender(await page(history, member('ORG-B')));
  expect(screen.queryByText(/نتیجهٔ بررسی دوباره/)).toBeNull();
});

it.each(['inline', 'manual'])('retries a scoped %s refresh on page two', async (mode) => {
  const session = member();
  const prefix = {
    ...fixture,
    history: Array.from({ length: 25 }, (_, index) => ({
      ...issued,
      issuanceId: 'private-prefix-' + index,
      originalPoints: 1,
      remainingPoints: 1,
    })),
    nextCursor: 'private-prefix-24',
    summary: { originalPoints: '14525', compensationPoints: '-2100', remainingPoints: '12425' },
  };
  // A second cancellation on the preceding page is invisible to the single-issuance lookup.
  const updated = {
    ...prefix,
    history: prefix.history.map((row, index) =>
      index === 0 ? { ...row, compensationPoints: -1, remainingPoints: 0 } : row,
    ),
    summary: { originalPoints: '14525', compensationPoints: '-14446', remainingPoints: '79' },
  };
  const last = {
    ...mixed,
    history: [...compensated.history, ...mixed.history.slice(2)],
    summary: updated.summary,
  };
  function follow(name: string): Record<string, string> {
    const link = within(issuanceRegion()).getByRole('link', { name });
    if (!(link instanceof HTMLAnchorElement)) throw new Error('Missing issuance link');
    return Object.fromEntries(new URL(link.href).searchParams);
  }
  async function read(
    params: Record<string, string>,
    data: unknown,
    status = 200,
    owner = session,
  ): Promise<React.JSX.Element> {
    jest.mocked(currentSession).mockResolvedValue(owner);
    stubReads(gateway, owner, data, status, json);
    const reads = gateway.getMockImplementation();
    if (!reads) throw new Error('Missing history reads');
    gateway.mockImplementation(async (path, init) =>
      String(path) === issuancePageUrl ? json(updated) : reads(path, init),
    );
    return RewardsPage({ searchParams: Promise.resolve(params) });
  }
  const view = render(await page(prefix, session));
  const pageTwo = follow('صفحهٔ بعدی سابقهٔ صدور');
  view.rerender(await read(pageTwo, { ...mixed, summary: prefix.summary }));
  const manual = mode === 'manual';
  if (manual) {
    gateway.mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: issuedBreakdown }));
    fireEvent.change(screen.getByRole('textbox', { name: 'شناسهٔ صدور بیمه‌نامه' }), {
      target: { value: issued.issuanceId },
    });
    fireEvent.click(screen.getByRole('button', { name: 'جست‌وجوی امتیاز صدور' }));
  }
  const recheck = await screen.findByRole('button', {
    name: manual ? 'بررسی دوبارهٔ امتیاز همین صدور' : 'بررسی دوبارهٔ امتیاز صدور ۲۶',
  });
  const lookup = recheck.closest(manual ? 'form' : 'li');
  if (!lookup) throw new Error('Missing issuance lookup');
  gateway.mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: issuedAfterCompensation }));
  fireEvent.click(recheck);
  const inline = await within(lookup).findByRole('button', button);
  expect(inline).toHaveAttribute('type', 'button');
  expect(issuanceRegion()).toHaveTextContent(/۱۴٬۵۲۵.*−۲٬۱۰۰.*۱۲٬۴۲۵.*۲ مورد انتخاب‌شده.*۱۲٬۴۰۰/);
  expect(mockReplace).not.toHaveBeenCalled();
  gateway.mockClear();
  const submit = jest.fn();
  lookup.addEventListener('submit', submit);
  fireEvent.click(inline);
  expect(submit).not.toHaveBeenCalled();
  expect(gateway).not.toHaveBeenCalled();
  expect(mockRefresh).not.toHaveBeenCalled();
  expect(mockReplace).toHaveBeenCalledTimes(1);
  const href = mockReplace.mock.calls[0]?.[0];
  if (!href) throw new Error('Missing history refresh URL');
  expect(href).not.toMatch(/private-|issuanceId|recheckRef|ORG-A|USR-TEST/);
  const url = new URL(href, window.location.origin);
  expect(url.pathname + url.hash).toBe('/rewards#issuance');
  const scoped = Object.fromEntries(url.searchParams);
  expect(scoped).toEqual({
    ctx: pageContext(session),
    issuance: 'retained',
    issuancePage: expect.any(String),
  });
  expect(scoped.issuancePage).not.toBe(pageTwo.issuancePage);

  view.rerender(await read(scoped, {}, 503));
  expect(issuanceRegion()).toHaveTextContent('دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد');
  expect(issuanceRegion()).not.toHaveTextContent(/صدور ۲۶|۱۴٬۵۲۵|۱۲٬۴۲۵|۱۲٬۳۴۵|آخرین دریافت موفق/);
  expect(follow('تلاش دوباره برای همین صفحه')).toEqual({
    ...scoped,
    issuanceRetry: expect.any(String),
  });
  refresh();
  view.rerender(await read(scoped, last));
  expectChanges('۰', '−۱۲٬۳۴۶', '−۱۲٬۳۴۶');
  const region = issuanceRegion();
  expect(region).toHaveTextContent(/۱۴٬۵۲۵.*−۱۴٬۴۴۶.*۷۹.*۱ مورد انتخاب‌شده.*۵۵.*صدور ۲۸/);
  expect(region.querySelector('details')).not.toHaveTextContent('صدور ۲۶');
  expect(region).not.toHaveTextContent(/صدور ۲۷|صدور ۲۹|نتیجهٔ بررسی دوباره/);
  const changes = changedAwards();
  if (!changes) throw new Error('Missing change on page two');
  expect(within(changes).getAllByRole('listitem')).toHaveLength(1);
  expect(changes).toHaveTextContent(/صدور ۲۶.*از ۰ به −۱۲٬۳۴۵/);
  expect(
    within(changes).getByRole('button', { name: 'بررسی دوبارهٔ امتیاز صدور ۲۶' }),
  ).toBeVisible();
  expect(region.innerHTML).not.toMatch(/private-|issuanceId|recheckRef|990001|۹۹۰٬۰۰۱|ریال/);
  const reads = gateway.mock.calls.filter(([path]) => String(path).startsWith(issuanceUrl));
  const target = issuancePageUrl + '&cursor=' + prefix.nextCursor;
  expect(reads.map(([path]) => String(path))).toEqual([
    issuancePageUrl,
    target,
    issuancePageUrl,
    target,
  ]);
  for (const [, init] of reads) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
    expect(new Headers(init.headers).get('x-organization-id')).toBe(session.organizationId);
  }

  view.rerender(await read(scoped, { ...last, history: [...last.history].reverse() }));
  expect(issuanceRegion()).not.toHaveTextContent(/صدور ۲۸|۱۴٬۵۲۵|آخرین دریافت موفق/);
  gateway.mockClear();
  const other = member('ORG-B');
  view.rerender(await read({ ...scoped, ctx: pageContext(other) }, last, 200, other));
  expect(issuanceRegion()).toHaveTextContent('پیوند این صفحه معتبر نیست');
  expect(issuanceRegion()).not.toHaveTextContent(/صدور ۲۸|۱۴٬۵۲۵|آخرین دریافت موفق/);
  expect(gateway.mock.calls.some(([path]) => String(path).startsWith(issuanceUrl))).toBe(false);
});

it('looks up a missing reference, award and subsequent compensation while history is offline', async () => {
  const session = member();
  const view = render(await page(fixture, session, 503));
  const historyComparison = comparison();
  const field = { name: 'شناسهٔ صدور بیمه‌نامه' };
  const input = screen.getByRole('textbox', field);
  expect(input).toHaveAccessibleDescription(/جداگانه بررسی کنید/);
  const form = input.closest('form');
  if (!form) throw new Error('Missing issuance lookup form');
  const lookup = within(form);
  const typo = revoked.issuanceId.toUpperCase();
  gateway.mockClear();
  gateway
    .mockResolvedValueOnce(json(absentOutcome))
    .mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: beforeReversal }))
    .mockResolvedValueOnce(json({}, { status: 503 }))
    .mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: reversedBreakdown }));

  fireEvent.change(input, { target: { value: typo } });
  fireEvent.click(lookup.getByRole('button'));
  expect(await lookup.findByRole('alert')).toHaveTextContent('پیدا نشد');
  expect(input).toHaveValue(typo);
  expect(lookup.queryByRole('status')).toBeNull();
  fireEvent.change(input, { target: { value: revoked.issuanceId } });
  fireEvent.click(lookup.getByRole('button'));
  expect(await lookup.findByRole('status')).toHaveTextContent('امتیاز باقی‌مانده۲٬۰۰۱');
  expect(input).toHaveValue('');

  const recheck = { name: 'بررسی دوبارهٔ امتیاز همین صدور' };
  fireEvent.click(lookup.getByRole('button', recheck));
  expect(await lookup.findByRole('alert')).toHaveTextContent('دوباره تلاش کنید');
  expect(lookup.queryByRole('status')).toBeNull();
  expect(lookup.queryByRole('button', button)).toBeNull();
  fireEvent.click(lookup.getByRole('button', recheck));
  const result = await lookup.findByRole('status');
  expect(result).toHaveTextContent('اصلاح بابت ابطال−۲٬۰۰۱');
  expect(result).toHaveTextContent('امتیاز باقی‌مانده۰');
  expect(result).toHaveTextContent('از آخرین بررسی موفق تغییر کرده است');
  expect(lookup.getByRole('button', button)).toBeEnabled();
  expect(screen.getByText('دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد')).toBeVisible();
  expect(historyComparison).toBeEmptyDOMElement();
  expect(view.container.innerHTML).not.toMatch(
    /private-revoked|recheckRef|جمع امتیازهای صدور|۱۴٬۳۴۶/i,
  );
  expect(window.location.href).not.toMatch(/private-revoked/i);
  expect(mockRefresh).not.toHaveBeenCalled();
  expect(gateway).toHaveBeenCalledTimes(4);
  gateway.mock.calls.forEach(([url, init], index) => {
    expect(String(url)).toBe(issuanceUrl + '/outcome');
    expect(init).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      body: JSON.stringify({ issuanceId: index === 0 ? typo : revoked.issuanceId }),
    });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
    expect(headers.get('x-organization-id')).toBe(session.organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
  });

  view.rerender(await page(fixture, member('ORG-B'), 503));
  expect(screen.getByRole('textbox', field)).toHaveValue('');
  expect(screen.queryByRole('button', recheck)).toBeNull();
  expect(view.container).not.toHaveTextContent(/۵٬۰۰۰|۲٬۹۹۹|۲٬۰۰۱/);
});

it('confirms a late reversal separately from original-only history and refuses stale receipts', async () => {
  const session = member();
  const originalOnly = {
    source: 'FIXTURE',
    history: [{ issuanceId: revoked.issuanceId, originalPoints: revoked.originalPoints }],
    summary: { originalPoints: reversedBreakdown.originalPoints },
  };
  const view = render(await page(originalOnly, session, 200, 'all'));
  const region = within(issuanceRegion());
  const input = region.getByRole('textbox', { name: 'شناسهٔ صدور بیمه‌نامه' });
  expect(input).toHaveAccessibleDescription(/جداگانه بررسی کنید/);
  const form = input.closest('form');
  if (!form) throw new Error('Missing issuance lookup form');
  const lookup = within(form);
  const receipt = { name: 'مشاهدهٔ رسید کسر امتیاز' };
  const receiptRef = 'ab'.repeat(32);
  const confirmed = { ...reversedBreakdown, receiptRef };
  expect(region.queryByRole('button', receipt)).toBeNull();
  expect(region.getByRole('listitem')).toHaveTextContent('اصلاح بابت ابطالدر دسترس نیست');
  expect(gateway.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
  gateway
    .mockClear()
    .mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: beforeReversal }))
    .mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: reversedBreakdown }))
    .mockResolvedValueOnce(json({}, { status: 503 }))
    .mockResolvedValueOnce(json({ source: 'FIXTURE', receipt: confirmed }))
    .mockResolvedValueOnce(
      json({ source: 'FIXTURE', receipt: { ...confirmed, organizationId: 'ORG-B' } }),
    );

  fireEvent.change(input, { target: { value: revoked.issuanceId } });
  fireEvent.click(lookup.getByRole('button', { name: 'جست‌وجوی امتیاز صدور' }));
  expect(await lookup.findByRole('status')).toHaveTextContent('امتیاز باقی‌مانده۲٬۰۰۱');
  expect(lookup.queryByRole('button', receipt)).toBeNull();
  fireEvent.click(lookup.getByRole('button', { name: 'بررسی دوبارهٔ امتیاز همین صدور' }));
  const read = await lookup.findByRole('button', receipt);
  fireEvent.click(read);
  fireEvent.click(read);
  expect(await lookup.findByRole('alert')).toHaveTextContent('رسید کسر امتیاز تأیید نشد');
  expect(lookup.queryByRole('status')).toBeNull();
  fireEvent.click(lookup.getByRole('button', { name: 'تلاش دوباره برای دریافت رسید کسر امتیاز' }));
  expect(await lookup.findByText(receiptRef)).toHaveAttribute('dir', 'ltr');
  expect(lookup.getByRole('status')).toHaveTextContent('اصلاح بابت ابطال−۲٬۰۰۱');
  expect(region.getByRole('listitem')).toHaveTextContent('امتیاز باقی‌ماندهدر دسترس نیست');
  fireEvent.click(lookup.getByRole('button', receipt));
  expect(await lookup.findByRole('alert')).toHaveTextContent('رسید کسر امتیاز تأیید نشد');
  expect(view.container.innerHTML).not.toContain(receiptRef);
  expect(view.container).not.toHaveTextContent(/−۲٬۰۰۱|۵٬۰۰۰|۲٬۹۹۹/);
  expect(window.location.href).not.toContain(revoked.issuanceId);
  expect(window.location.href).not.toContain(receiptRef);
  expect(mockRefresh).not.toHaveBeenCalled();
  expect(gateway).toHaveBeenCalledTimes(5);
  gateway.mock.calls.forEach(([url, init], index) => {
    expect(String(url)).toBe(issuanceUrl + (index < 2 ? '/outcome' : '/compensation-receipt'));
    expect(init).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      body: JSON.stringify({ issuanceId: revoked.issuanceId }),
    });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
    expect(headers.get('x-organization-id')).toBe(session.organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
  });
});

const retryDetail = { name: 'دریافت دوبارهٔ جزئیات این صدور' };

it('retries retained evidence privately and clears it on a fresh miss without changing points', async () => {
  const view = render(await page(empty));
  const input = screen.getByRole('textbox', { name: 'شناسهٔ صدور بیمه‌نامه' });
  const form = input.closest('form');
  if (!form) throw new Error('Missing issuance lookup form');
  const lookup = within(form);
  const id = 'private-pre-award';
  const recheck = { name: 'بررسی دوبارهٔ امتیاز همین صدور' };
  gateway.mockClear();
  gateway
    .mockResolvedValueOnce(json({}, { status: 503 }))
    .mockResolvedValueOnce(json(preAwardRevocation))
    .mockResolvedValueOnce(json(absentOutcome));

  fireEvent.change(input, { target: { value: id } });
  fireEvent.click(lookup.getByRole('button'));
  expect(await lookup.findByRole('alert')).toHaveTextContent('دوباره تلاش کنید');
  expect(input).toHaveValue(id);
  expect(lookup.queryByRole('status')).toBeNull();
  const link = lookup.getByRole('link', retryDetail);
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(link.getAttribute('href')).not.toContain(id);
  fireEvent.click(lookup.getByRole('button', { name: 'تلاش دوباره' }));
  const status = await lookup.findByRole('status');
  expect(status).toHaveTextContent(/شبیه‌سازی.*پیش از ثبت امتیاز صدور.*هیچ امتیازی اضافه نشده است/);
  expect(input).toHaveValue('');
  expect(lookup.queryByRole('definition')).toBeNull();
  expect(lookup.queryByRole('link', retryDetail)).toBeNull();
  expect(view.container.innerHTML).not.toMatch(
    /private-pre-award|REVOKED_BEFORE_AWARD|addedPoints|recheckRef/,
  );
  expect(window.location.href).not.toContain(id);

  fireEvent.click(lookup.getByRole('button', recheck));
  expect(lookup.queryByRole('status')).toBeNull();
  expect(await lookup.findByRole('alert')).toHaveTextContent('پیدا نشد');
  expect(lookup.queryByRole('button', recheck)).toBeNull();
  expect(mockRefresh).not.toHaveBeenCalled();
  expect(gateway.mock.calls.map(([url, init]) => [String(url), init.body])).toEqual(
    Array.from({ length: 3 }, () => [issuanceUrl + '/outcome', JSON.stringify({ issuanceId: id })]),
  );
});

it.each(['denial', 'organization change'])(
  'opens a capped reversal and clears its receipt on %s',
  async (reason) => {
    const session = member();
    const history = { ...fixture, history: [revoked] };
    const view = render(await page(history, session, 200, 'cappedCompensated'));
    expect(gateway.mock.calls.map(([url]) => String(url))).toContain(cappedCompensatedPageUrl);
    const row = within(within(issuanceRegion()).getByRole('listitem'));
    const action = { name: 'جزئیات سقف و اصلاح صدور ۱' };
    const details = row.getByRole('button', action);
    gateway.mockClear();
    gateway
      .mockResolvedValueOnce(json({}, { status: 503 }))
      .mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: reversedBreakdown }));
    fireEvent.click(details);
    const link = await row.findByRole('link', retryDetail);
    const retry = new URL(link.getAttribute('href') ?? '', window.location.origin);
    expect(Object.fromEntries(retry.searchParams)).toEqual({
      ctx: pageContext(session),
      issuance: 'cappedCompensated',
      issuanceRef: expect.any(String),
    });
    expect(retry.href).not.toContain(revoked.issuanceId);
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    fireEvent.click(details);
    const receipt = await row.findByRole('status');
    expect(receipt).toHaveTextContent(/۵٬۰۰۰.*−۲٬۹۹۹.*۲٬۰۰۱.*−۲٬۰۰۱.*۰/);
    expect(row.queryByRole('link', retryDetail)).toBeNull();
    expect(gateway).toHaveBeenCalledTimes(2);
    for (const [path, init] of gateway.mock.calls) {
      expect(String(path)).toBe(issuanceUrl + '/outcome');
      expect(init).toMatchObject({
        method: 'POST',
        cache: 'no-store',
        body: JSON.stringify({ issuanceId: revoked.issuanceId }),
      });
      expect(new Headers(init.headers).get('x-organization-id')).toBe(session.organizationId);
    }
    if (reason === 'denial') {
      view.rerender(await page(history, session, 403, 'cappedCompensated'));
      expect(screen.queryByRole('button', action)).toBeNull();
    } else {
      // The next organization also has a capped reversal in the same list position.
      const other = {
        ...fixture,
        history: [offset(issued)],
        summary: { originalPoints: '12345', compensationPoints: '-12345', remainingPoints: '0' },
      };
      view.rerender(await page(other, member('ORG-B'), 200, 'cappedCompensated'));
      expect(screen.getByRole('button', action)).toBeEnabled();
      expect(issuanceRegion()).toHaveTextContent('−۱۲٬۳۴۵');
    }
    expect(receipt).not.toBeInTheDocument();
    expect(view.container.innerHTML).not.toMatch(
      /۵٬۰۰۰|۲٬۹۹۹|۲٬۰۰۱|private-revoked|نتیجهٔ بررسی دوباره/,
    );
    expect(screen.queryByRole('link', retryDetail)).toBeNull();
  },
);

it('clears a mismatched cap, rechecks the same receipt and drops all evidence on a missing match', async () => {
  const view = render(await page(empty));
  const input = screen.getByRole('textbox', { name: 'شناسهٔ صدور بیمه‌نامه' });
  const form = input.closest('form');
  if (!form) throw new Error('Missing issuance lookup form');
  const lookup = within(form);
  const recheck = { name: 'بررسی دوبارهٔ امتیاز همین صدور' };
  gateway.mockClear();
  gateway
    .mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: beforeReversal }))
    .mockResolvedValueOnce(
      json({ source: 'FIXTURE', outcome: { ...beforeReversal, capReductionPoints: '2998' } }),
    )
    .mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: reversedBreakdown }))
    .mockResolvedValueOnce(json(absentOutcome));
  fireEvent.change(input, { target: { value: revoked.issuanceId } });
  fireEvent.click(lookup.getByRole('button'));
  expect(await lookup.findByRole('status')).toHaveTextContent(/۵٬۰۰۰.*−۲٬۹۹۹.*۲٬۰۰۱.*۰.*۲٬۰۰۱/);
  fireEvent.click(lookup.getByRole('button', recheck));
  expect(await lookup.findByRole('alert')).toHaveTextContent('دوباره تلاش کنید');
  expect(lookup.queryByRole('status')).toBeNull();
  expect(form).not.toHaveTextContent(/۵٬۰۰۰|۲٬۹۹۹|۲٬۹۹۸|۲٬۰۰۱/);
  expect(lookup.getByRole('link', retryDetail)).toBeVisible();
  fireEvent.click(lookup.getByRole('button', recheck));
  const result = await lookup.findByRole('status');
  expect(result).toHaveTextContent(/۵٬۰۰۰.*−۲٬۹۹۹.*۲٬۰۰۱.*−۲٬۰۰۱.*۰/);
  expect(result).toHaveTextContent('از آخرین بررسی موفق تغییر کرده است');
  fireEvent.click(lookup.getByRole('button', recheck));
  expect(await lookup.findByRole('alert')).toHaveTextContent('پیدا نشد');
  expect(lookup.queryByRole('button', recheck)).toBeNull();
  expect(lookup.queryByRole('link', retryDetail)).toBeNull();
  expect(view.container.innerHTML).not.toMatch(
    /۵٬۰۰۰|۲٬۹۹۹|۲٬۰۰۱|آخرین بررسی موفق|private-revoked|recheckRef/,
  );
  expect(gateway).toHaveBeenCalledTimes(4);
  for (const [url, init] of gateway.mock.calls) {
    expect(String(url)).toBe(issuanceUrl + '/outcome');
    expect(init).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      body: JSON.stringify({ issuanceId: revoked.issuanceId }),
    });
  }
});

it.each(['global', 'manual'])('hides details during a pending %s refresh', async (mode) => {
  const session = member();
  const initial = await page(empty, session);
  let finishRead!: (tree: React.JSX.Element) => void;
  const next = new Promise<React.JSX.Element>((resolve) => {
    finishRead = resolve;
  });
  // Keep the old page mounted while the router waits for the next server render.
  function Portal(): React.JSX.Element {
    const [requested, setRequested] = useState(false);
    useEffect(() => {
      mockRefresh.mockImplementationOnce(() => setRequested(true));
    }, []);
    return requested ? use(next) : initial;
  }
  const view = render(
    <Suspense fallback={null}>
      <Portal />
    </Suspense>,
  );
  const field = { name: 'شناسهٔ صدور بیمه‌نامه' };
  const input = screen.getByRole('textbox', field);
  const recheck = { name: 'بررسی دوبارهٔ امتیاز همین صدور' };
  gateway.mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: issuedBreakdown }));
  fireEvent.change(input, { target: { value: issued.issuanceId } });
  fireEvent.click(screen.getByRole('button', { name: 'جست‌وجوی امتیاز صدور' }));
  expect(await screen.findByText('۱۵٬۰۰۰')).toBeVisible();
  const form = input.closest('form');
  if (!form) throw new Error('Missing issuance lookup form');
  const lookup = within(form);
  if (mode === 'manual') {
    gateway.mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: issuedAfterCompensation }));
    fireEvent.click(lookup.getByRole('button', recheck));
    expect(await lookup.findByRole('status')).toHaveTextContent(
      'از آخرین بررسی موفق تغییر کرده است',
    );
  }
  const action = (mode === 'manual' ? lookup : screen).getByRole('button', button);
  gateway.mockClear();
  await act(async () => {
    fireEvent.click(action);
  });
  expect(await screen.findByText('در حال دریافت سابقهٔ صدور…')).toBeVisible();
  expect(lookup.queryByRole('button', button)).toBeNull();
  const pending = screen.getByRole('button', button);
  expect(pending).toBeDisabled();
  fireEvent.click(pending);
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  expect(gateway).not.toHaveBeenCalled();
  expect(input).toHaveAttribute('readonly');
  expect(screen.getByRole('button', recheck)).toBeDisabled();
  expect(view.container.innerHTML).not.toMatch(/۱۵٬۰۰۰|۲٬۶۵۵|۱۲٬۳۴۵|private-active/);
  const replacement = await page(empty, { ...session, issuedAt: session.issuedAt + 1 });
  await act(async () => {
    finishRead(replacement);
    await next;
  });
  expect(screen.getByRole('textbox', field)).not.toHaveAttribute('readonly');
  expect(screen.queryByRole('button', recheck)).toBeNull();
  expect(view.container.innerHTML).not.toMatch(
    /۱۵٬۰۰۰|۲٬۶۵۵|۱۲٬۳۴۵|private-active|آخرین دریافت موفق/,
  );
});

async function clickDetailRetry(session: WebSession): Promise<URL> {
  const view = render(await page(empty, session));
  gateway.mockResolvedValueOnce(json({}, { status: 503 }));
  fireEvent.change(screen.getByRole('textbox', { name: 'شناسهٔ صدور بیمه‌نامه' }), {
    target: { value: revoked.issuanceId },
  });
  fireEvent.click(screen.getByRole('button', { name: 'جست‌وجوی امتیاز صدور' }));
  const link = await screen.findByRole('link', retryDetail);
  if (!(link instanceof HTMLAnchorElement)) throw new Error('Expected native detail navigation');
  gateway.mockClear();
  const url = new URL(link.href);
  expect(url.origin).toBe(window.location.origin);
  expect(url.pathname + url.hash).toBe('/rewards#issuance');
  expect([...url.searchParams.keys()]).toEqual(['issuance', 'issuanceRef', 'ctx']);
  expect(url.searchParams.get('issuance')).toBe('retained');
  expect(url.searchParams.get('issuanceRef')).toBeTruthy();
  expect(url.searchParams.get('ctx')).toBe(pageContext(session));
  expect(url.href).not.toContain(revoked.issuanceId);
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');

  // jsdom cannot load documents. Intercept the uncancelled click at the browser boundary.
  const navigate = jest.fn((event: Event) => {
    expect(event.defaultPrevented).toBe(false);
    event.preventDefault();
  });
  window.addEventListener('click', navigate, { once: true });
  fireEvent.click(link);
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(gateway).not.toHaveBeenCalled();
  view.unmount();
  return url;
}

function stubOutcome(response: Response): void {
  const reads = gateway.getMockImplementation();
  if (!reads) throw new Error('Missing page reads');
  gateway.mockImplementation(async (path, init) =>
    String(path) === issuanceUrl + '/outcome' ? response : reads(path, init),
  );
}

it('navigates after a 503 to the same personal outcome using only fresh reads', async () => {
  const session = member();
  const url = await clickDetailRetry(session);
  stubOutcome(json({ source: 'FIXTURE', outcome: reversedBreakdown }));
  const searchParams = Promise.resolve(Object.fromEntries(url.searchParams));
  const detail = await RewardsPage({ searchParams });
  const result = render(detail).getByText('امتیاز آزمایشی این صدور').closest('[role="status"]');
  expect(result).toHaveTextContent('۲٬۰۰۱');
  expect(result).toHaveTextContent('−۲٬۰۰۱');
  const statements = gateway.mock.calls.filter(([, init]) => init.method !== 'GET');
  expect(statements).toHaveLength(1);
  for (const [path, init] of statements) {
    expect(String(path)).toBe(issuanceUrl + '/outcome');
    expect(init).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      body: JSON.stringify({ issuanceId: revoked.issuanceId }),
    });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
    expect(headers.get('x-organization-id')).toBe(session.organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
  }
});

it('keeps a second outage navigable with a new URL even when history is down', async () => {
  const session = member();
  const url = await clickDetailRetry(session);
  stubReads(gateway, session, empty, 503, json);
  stubOutcome(json({}, { status: 503 }));
  render(
    await RewardsPage({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) }),
  );
  const next = screen.getByRole('link', retryDetail);
  expect(next).not.toHaveAttribute('href', url.pathname + url.search + url.hash);
  expect(screen.getByRole('button', { name: 'جست‌وجوی امتیاز صدور' })).toBeEnabled();
});

it('rejects a foreign detail even when its link is retagged for the current organization', async () => {
  const query = Object.fromEntries((await clickDetailRetry(member())).searchParams);
  const other = member('ORG-B');
  jest.mocked(currentSession).mockResolvedValue(other);
  stubReads(gateway, other, empty, 200, json);
  const view = render(await RewardsPage({ searchParams: Promise.resolve(query) }));
  const denied = 'دسترسی به سابقهٔ صدور تأیید نشد. صفحه را دوباره باز کنید.';
  expect(screen.queryByText(denied)).toBeNull();
  view.rerender(
    await RewardsPage({
      searchParams: Promise.resolve({ ...query, ctx: pageContext(other) }),
    }),
  );
  expect(screen.getByText(denied)).toBeVisible();
  expect(screen.queryByRole('link', retryDetail)).toBeNull();
  expect(screen.queryByText('امتیاز آزمایشی این صدور')).toBeNull();
  expect(gateway.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
});

it('retries only the private outcome without fetching history and clears it on access loss', async () => {
  const view = render(await page(fixture));
  const input = screen.getByRole('textbox', { name: 'شناسهٔ صدور بیمه‌نامه' });
  const form = input.closest('form');
  if (!form) throw new Error('Missing issuance lookup form');
  expect(form.method).toBe('post');
  const lookup = within(form);
  const logs = (['error', 'warn', 'info', 'log'] as const).map((level) =>
    jest.spyOn(console, level).mockImplementation(() => undefined),
  );
  try {
    gateway.mockClear();
    gateway.mockResolvedValueOnce(json({}, { status: 503 }));
    fireEvent.change(input, { target: { value: revoked.issuanceId } });
    fireEvent.click(lookup.getByRole('button'));
    expect(lookup.getByRole('button')).toBeDisabled();
    expect(await lookup.findByRole('alert')).toHaveTextContent('دوباره تلاش کنید');
    expect(input).toHaveValue(revoked.issuanceId);
    expect(form.innerHTML).not.toContain(revoked.issuanceId);

    gateway.mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: reversedBreakdown }));
    fireEvent.click(lookup.getByRole('button', { name: 'تلاش دوباره' }));
    const result = await lookup.findByRole('status');
    expect(Array.from(result.querySelectorAll('dd'), (node) => node.textContent)).toEqual([
      '۵٬۰۰۰',
      '−۲٬۹۹۹',
      '۲٬۰۰۱',
      '−۲٬۰۰۱',
      '۰',
    ]);
    expect(input).toHaveValue('');
    expect(view.container.innerHTML).not.toMatch(/private-active|private-revoked/);

    gateway.mockResolvedValueOnce(json({ code: 'FORBIDDEN', message: 'denied' }, { status: 403 }));
    fireEvent.change(input, { target: { value: issued.issuanceId } });
    expect(lookup.queryByRole('status')).toBeNull();
    fireEvent.click(lookup.getByRole('button'));
    expect(await lookup.findByRole('alert')).toHaveTextContent('تأیید نشد');
    expect(input).toHaveValue('');
    expect(form.innerHTML).not.toMatch(/private-active|private-revoked|۵٬۰۰۰|۲٬۹۹۹|۲٬۰۰۱/);
    expect(
      gateway.mock.calls.map(([url, { method, cache, body }]) => [
        String(url),
        method,
        cache,
        body,
      ]),
    ).toEqual(
      [revoked, revoked, issued].map(({ issuanceId }) => [
        issuanceUrl + '/outcome',
        'POST',
        'no-store',
        JSON.stringify({ issuanceId }),
      ]),
    );
    expect(window.location.href).not.toMatch(/private-active|private-revoked/);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  } finally {
    for (const log of logs) log.mockRestore();
  }
});

it.each(['result', 'draft', 'missing', 'revocation', 'late result', 'late revocation'])(
  'drops the private lookup %s when switching organizations',
  async (state) => {
    const view = render(await page(fixture));
    const field = { name: 'شناسهٔ صدور بیمه‌نامه' };
    const submit = { name: 'جست‌وجوی امتیاز صدور' };
    const reference = state === 'missing' ? issued.issuanceId.toUpperCase() : issued.issuanceId;
    const previous = screen.getByRole('textbox', field);
    let finishLookup: (() => void) | undefined;
    fireEvent.change(previous, { target: { value: reference } });
    if (state === 'result') {
      gateway.mockResolvedValueOnce(json({ source: 'FIXTURE', outcome: issuedBreakdown }));
      fireEvent.click(screen.getByRole('button', submit));
      expect(await screen.findByText('امتیاز آزمایشی این صدور')).toBeVisible();
    } else if (state === 'missing') {
      gateway.mockResolvedValueOnce(json(absentOutcome));
      fireEvent.click(screen.getByRole('button', submit));
      expect(await screen.findByText('این شناسه در سابقهٔ صدور شما پیدا نشد.')).toBeVisible();
      expect(screen.getByRole('textbox', field)).toHaveValue(reference);
    } else if (state === 'revocation') {
      gateway.mockResolvedValueOnce(json(preAwardRevocation));
      fireEvent.click(screen.getByRole('button', submit));
      expect(await screen.findByText(/هیچ امتیازی اضافه نشده است/)).toBeVisible();
    } else if (state === 'late result' || state === 'late revocation') {
      const evidence =
        state === 'late revocation'
          ? preAwardRevocation
          : { source: 'FIXTURE', outcome: issuedBreakdown };
      gateway.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finishLookup = () => resolve(json(evidence));
          }),
      );
      await act(async () => {
        fireEvent.click(screen.getByRole('button', submit));
      });
      expect(finishLookup).toBeDefined();
      expect(previous).toHaveAttribute('readonly');
    }
    view.rerender(await page(empty, member('ORG-B')));
    expect(screen.queryByText('امتیاز آزمایشی این صدور')).toBeNull();
    expect(screen.queryByText(/هیچ امتیازی اضافه نشده است/)).toBeNull();
    expect(screen.queryByText('این شناسه در سابقهٔ صدور شما پیدا نشد.')).toBeNull();
    const next = screen.getByRole('textbox', field);
    expect(next).toHaveValue('');
    fireEvent.change(next, { target: { value: issued.issuanceId } });
    gateway.mockResolvedValueOnce(json(absentOutcome));
    fireEvent.click(screen.getByRole('button', submit));
    expect(await screen.findByText('این شناسه در سابقهٔ صدور شما پیدا نشد.')).toBeVisible();
    if (finishLookup) {
      // The old action finishes after the new tenant has already received a miss.
      await act(async () => {
        finishLookup?.();
      });
      expect(previous).toHaveValue('');
      expect(screen.getByText('این شناسه در سابقهٔ صدور شما پیدا نشد.')).toBeVisible();
      expect(screen.queryByRole('button', { name: /بررسی دوبارهٔ امتیاز همین صدور/ })).toBeNull();
    }
    expect(next).toHaveValue(issued.issuanceId);
    expect(screen.queryByText(/هیچ امتیازی اضافه نشده است/)).toBeNull();
    expect(view.container.innerHTML).not.toMatch(/private-active|۱۵٬۰۰۰|۲٬۶۵۵|۱۲٬۳۴۵/);
  },
);
