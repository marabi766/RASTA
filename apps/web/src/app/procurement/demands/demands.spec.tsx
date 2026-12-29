import { readFileSync } from 'node:fs';
import path from 'node:path';

import { expectNotDisclosed } from '@rasta/testing';
import { act, render, screen, within } from '@testing-library/react';

import * as nav from '@/app/nav';
import * as demandCommands from '@/lib/demand-commands';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import * as labels from '@/lib/labels';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import * as unconfirmed from '@/lib/unconfirmed-write';
import { currentSession } from '@/server/current-session';
import { submitDemand } from '@/server/demand-commands';
import { mintDemandSubmission } from '@/server/demand-replay';
import {
  fetchDemand,
  fetchDemandAggregation,
  type AggregationRecord,
  type DemandRecord,
} from '@/server/demands';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import { pageContext, type PageParams } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { useUnresolvedStore } from '@/server/unresolved-request';
import {
  memoryUnresolvedStore,
  UnresolvedStoreUnavailable,
} from '@/server/unresolved-request-store';
import { nonStandardSpelling } from '@/test/orthography';
import { procurementProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';

import { DemandDetailScreen } from './[id]/DemandDetailScreen';
import DemandPage from './[id]/page';
import { DemandForm } from './DemandForm';
import type { DemandFormState } from './demand-form-state';
import { runSubmitDemand } from './demand-runner';
import { DemandsScreen } from './DemandsScreen';
import DemandsPage from './page';
import { UnresolvedDemandNotice } from './UnresolvedDemandNotice';

jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn() }) }));
jest.mock('@/app/PortalGlobalSearch', () => ({ PortalGlobalSearch: () => null }));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/demands', () => ({
  ...jest.requireActual('@/server/demands'),
  fetchDemand: jest.fn(),
  fetchDemandAggregation: jest.fn(),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
}));
jest.mock('@/server/demand-commands', () => ({
  ...jest.requireActual('@/server/demand-commands'),
  submitDemand: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS, shared with the .mjs checks
const { authoredFiles } = require('../../../../../../scripts/authored-source-inventory.cjs') as {
  authoredFiles: (dir: string) => string[];
};

/**
 * The demand screens as rendered: every outcome a read can have, the honest
 * empty states (checklist D 8–9), what the detail shows, the form in every
 * state, and the Persian orthography of everything they say (checklist I 19).
 */

jest.mock('./demand-actions', () => ({
  submitDemandRequest: jest.fn(),
  releaseUnresolvedDemand: jest.fn(),
}));

Object.assign(process.env, {
  RASTA_PROVINCE_PROFILE: procurementProfile,
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

const DEMAND: DemandRecord = {
  id: 'DMR_1',
  organizationId: 'ORG-BUYER',
  productId: 'PRD_01J00000000000000000000000',
  quantity: 1200,
  status: 'WITHDRAWN',
  aggregationId: 'AGG_1',
  note: 'برای کارگاه شمالی',
  submittedAt: '2026-11-01T08:00:00.000Z',
  withdrawnAt: '2026-11-01T09:00:00.000Z',
  withdrawReason: 'نیاز برطرف شد',
  version: 2,
};

const AGGREGATION: AggregationRecord = {
  id: 'AGG_1',
  organizationId: 'ORG-BUYER',
  productId: DEMAND.productId,
  status: 'CANCELLED',
  openedAt: '2026-11-01T08:00:00.000Z',
  closesAt: '2026-11-02T08:00:00.000Z',
  totalQuantity: 4000,
  demandCount: 3,
  extensionCount: 1,
  setting: { windowHours: 24, minQuantity: 3000, shortfallPolicy: 'EXTEND', settingVersion: 2 },
  closedAt: '2026-11-02T08:00:00.000Z',
  cancelledAt: '2026-11-02T10:00:00.000Z',
  cancelReason: 'بودجه تغییر کرد',
  rfqId: null,
  version: 4,
};

const QUERY = { context: 'ctx-1' };
const RETRY_LIST = 'تلاش دوباره برای خواندن فهرست نیازها';

describe('the list', () => {
  it('draws each demand with its status and a link to it', () => {
    render(
      <DemandsScreen
        result={{ kind: 'OK', data: { items: [DEMAND], nextCursor: null } }}
        query={QUERY}
      />,
    );
    expect(
      screen.getByText(labels.demandStatusLabel('WITHDRAWN'), { selector: 'span' }),
    ).toBeTruthy();
    const link = screen.getByRole('link', { name: /DMR_1/ });
    expect(screen.getByText(/۱٬۲۰۰/)).toBeTruthy();
    expect(link.getAttribute('href')).toContain('/procurement/demands/DMR_1');
  });

  it('says "none" only at the end of the list', () => {
    render(
      <DemandsScreen
        result={{ kind: 'OK', data: { items: [], nextCursor: null } }}
        query={QUERY}
      />,
    );
    expect(screen.getByText('نیازی نیست')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'صفحه بعد' })).toBeNull();
  });

  it('an empty page with a cursor says more may exist and links on — never "none"', () => {
    render(
      <DemandsScreen
        result={{ kind: 'OK', data: { items: [], nextCursor: 'MORE' } }}
        query={{ ...QUERY, status: 'LAPSED' }}
      />,
    );
    expect(screen.queryByText('نیازی نیست')).toBeNull();
    expect(screen.getByText('در صفحه‌های خوانده‌شده نیازی نبود')).toBeTruthy();
    const next = screen.getByRole('link', { name: 'صفحه بعد' }).getAttribute('href') ?? '';
    expect(next).toContain('cursor=MORE');
    expect(next).toContain('status=LAPSED');
  });

  it('an empty later page does not say that this organization never registered one', () => {
    const { container } = render(
      <DemandsScreen
        result={{ kind: 'OK', data: { items: [], nextCursor: null } }}
        query={{ ...QUERY, cursor: 'C2' }}
      />,
    );
    expect(container.textContent).not.toContain('هنوز نیازی برای این سازمان ثبت نشده است');
    expect(container.textContent).toContain('فهرست را از ابتدا ببینید');
  });

  it('a refusal is "not available to your role", not an empty list', () => {
    render(<DemandsScreen result={{ kind: 'FORBIDDEN' }} query={QUERY} />);
    expect(screen.queryByText('نیازی نیست')).toBeNull();
    expect(screen.getByText('نیازهای این سازمان برای نقش شما در دسترس نیست.')).toBeTruthy();
  });

  it.each([408, 429, 500])('offers a fresh GET for an unfiltered list after HTTP %i', (status) => {
    render(
      <DemandsScreen
        result={{ kind: 'UNAVAILABLE', status, correlationId: 'transient' }}
        query={QUERY}
      />,
    );
    expect(screen.getByRole('link', { name: RETRY_LIST })).toHaveAttribute(
      'href',
      '/procurement/demands',
    );
  });

  it('a filter link starts from the first page', () => {
    render(
      <DemandsScreen
        result={{ kind: 'OK', data: { items: [], nextCursor: null } }}
        query={{ ...QUERY, status: 'WITHDRAWN', cursor: 'C9' }}
      />,
    );
    const filter = screen.getByRole('link', { name: labels.demandStatusLabel('SUBMITTED') });
    expect(filter.getAttribute('href')).toBe('/procurement/demands?status=SUBMITTED&ctx=ctx-1');
    expect(
      screen
        .getByRole('link', { name: labels.demandStatusLabel('WITHDRAWN') })
        .getAttribute('aria-current'),
    ).toBe('page');
    expect(screen.getByRole('link', { name: 'همه وضعیت‌ها' }).getAttribute('href')).toBe(
      '/procurement/demands',
    );
  });
});

describe('buyer demand pages', () => {
  const buyer: WebSession = {
    subject: 'user-1',
    username: 'buyer',
    organizationId: DEMAND.organizationId,
    accessToken: actingAccessToken(DEMAND.organizationId, ['PROCUREMENT_USER'], {
      sub: 'user-1',
      rasta_uid: 'USR_1',
    }),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(callGateway).mockReset();
    jest.mocked(currentSession).mockResolvedValue(buyer);
    jest.mocked(fetchDemand).mockResolvedValue({ kind: 'OK', data: DEMAND });
    jest.mocked(fetchDemandAggregation).mockResolvedValue({ kind: 'OK', data: AGGREGATION });
  });

  afterEach(() => {
    useUnresolvedStore();
  });

  it.each(['recovered', 400, 401, 403] as const)(
    'keeps the filtered second-page request after an outage (%s)',
    async (outcome) => {
      useUnresolvedStore(memoryUnresolvedStore());
      const first = { ...DEMAND, id: 'DMR_FIRST', note: 'برای کارگاه جنوبی' };
      const cursor = 'second+/=&page';
      const status = DEMAND.status;
      const ctx = pageContext(buyer);
      const gateway = jest
        .mocked(callGateway)
        .mockResolvedValueOnce({
          data: { items: [first], nextCursor: cursor },
          correlationId: 'first-page',
        })
        .mockRejectedValueOnce(new GatewayRequestError(503, 'second-page-outage'));
      if (outcome === 'recovered') {
        gateway.mockResolvedValueOnce({
          data: { items: [DEMAND], nextCursor: null },
          correlationId: 'recovered',
        });
      } else {
        gateway.mockRejectedValueOnce(new GatewayRequestError(outcome, 'denied'));
      }

      const load = (params: PageParams) => DemandsPage({ searchParams: Promise.resolve(params) });
      const view = render(await load({ status, ctx }));
      expect(screen.getByRole('link', { name: /DMR_FIRST/ })).toBeInTheDocument();
      const next = new URL(screen.getByRole<HTMLAnchorElement>('link', { name: 'صفحه بعد' }).href);
      view.rerender(await load(Object.fromEntries(next.searchParams)));
      expect(screen.getByText('second-page-outage')).toBeInTheDocument();
      expectNotDisclosed(view.container.innerHTML, [first.id, DEMAND.id]);

      const retry = new URL(screen.getByRole<HTMLAnchorElement>('link', { name: RETRY_LIST }).href);
      expect(retry.href).toBe(next.href);
      expect(Object.fromEntries(retry.searchParams)).toEqual({
        status,
        cursor,
        ctx,
        history: expect.any(String),
      });
      view.rerender(await load(Object.fromEntries(retry.searchParams)));
      expect(screen.queryByRole('link', { name: RETRY_LIST })).toBeNull();
      if (outcome === 'recovered') {
        const detail = screen.getByRole<HTMLAnchorElement>('link', { name: /DMR_1/ });
        const url = new URL(detail.href);
        expect(url.pathname).toBe('/procurement/demands/DMR_1');
        expect(Object.fromEntries(url.searchParams)).toEqual(
          Object.fromEntries(retry.searchParams),
        );
        expect(
          screen.getByText(labels.demandStatusLabel(status), { selector: 'span' }),
        ).toBeVisible();
        expectNotDisclosed(view.container.innerHTML, [first.id]);
      } else {
        if (outcome === 403) {
          expect(
            screen.getByText('نیازهای این سازمان برای نقش شما در دسترس نیست.'),
          ).toBeInTheDocument();
        } else {
          expect(screen.getByText('denied')).toBeInTheDocument();
          expect(screen.getByText('فهرست نیازها خوانده نشد.')).toBeVisible();
        }
        expectNotDisclosed(view.container.innerHTML, [
          first.id,
          first.note,
          DEMAND.id,
          DEMAND.productId,
          DEMAND.note!,
        ]);
      }

      expect(gateway).toHaveBeenCalledTimes(3);
      const requests = gateway.mock.calls.map(([request]) => request);
      expect(requests[2]).toEqual(requests[1]);
      for (const [index, request] of requests.entries()) {
        expect(request.method ?? 'GET').toBe('GET');
        expect(request.credential).toMatchObject({
          organizationId: buyer.organizationId,
          accessToken: buyer.accessToken,
        });
        const url = new URL(request.path, request.baseUrl);
        expect(url.pathname).toBe('/v1/demand-requests');
        expect(url.searchParams.get('status')).toBe(status);
        expect(url.searchParams.get('cursor')).toBe(index === 0 ? null : cursor);
      }
      expect(submitDemand).not.toHaveBeenCalled();
    },
  );

  it.each(['list 503', 'unreadable hold', 'filtered list 503'])(
    'rechecks after %s by GET without a second write or disclosure after a switch',
    async (failure) => {
      const store = memoryUnresolvedStore();
      useUnresolvedStore(store);
      const original = {
        ...DEMAND,
        status: 'SUBMITTED',
        withdrawnAt: null,
        withdrawReason: null,
        version: 1,
      };
      const { id, replay } = mintDemandSubmission(buyer);
      const form = new FormData();
      form.set(CSRF_FIELD, buyer.csrfToken);
      form.set(SUBMISSION_FIELD, id);
      form.set(REPLAY_FIELD, replay);
      form.set('productId', original.productId);
      form.set('quantity', String(original.quantity));
      form.set('note', original.note ?? '');
      jest
        .mocked(submitDemand)
        .mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'lost' });
      expect(await runSubmitDemand(form)).toMatchObject({ kind: 'UNCONFIRMED' });
      expect(submitDemand).toHaveBeenCalledWith(
        buyer,
        { productId: original.productId, quantity: original.quantity, note: original.note },
        id,
        expect.any(Number),
      );

      const empty = { data: { items: [], nextCursor: null }, correlationId: 'empty' };
      const gateway = jest.mocked(callGateway).mockResolvedValue({
        data: { items: [original], nextCursor: null },
        correlationId: 'list',
      });
      if (failure !== 'unreadable hold') {
        gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'unavailable'));
      } else {
        gateway.mockResolvedValueOnce(empty);
        jest.spyOn(store, 'read').mockRejectedValueOnce(new UnresolvedStoreUnavailable());
      }
      const filtered = failure === 'filtered list 503';
      const query = {
        ctx: pageContext(buyer),
        status: filtered ? original.status : 'LAPSED',
        cursor: 'old',
      };
      const view = render(await DemandsPage({ searchParams: Promise.resolve(query) }));
      const retry = screen.getByRole<HTMLAnchorElement>('link', {
        name: filtered ? RETRY_LIST : 'بررسی دوباره وضعیت ثبت نیاز',
      });
      const search = filtered ? `?status=${original.status}&cursor=old&ctx=${query.ctx}` : '';
      expect(retry).toHaveAttribute('href', `/procurement/demands${search}`);
      expect(screen.queryByRole('searchbox')).toBeNull();
      expect(screen.queryByRole('button', { name: 'ثبت نیاز' })).toBeNull();
      expect(screen.queryByRole('checkbox')).toBeNull();
      expectNotDisclosed(view.container.innerHTML, [id, replay]);

      const params = Object.fromEntries(new URL(retry.href).searchParams);
      const recheck = () => DemandsPage({ searchParams: Promise.resolve(params) });
      view.rerender(await recheck());
      expect(screen.queryByRole('searchbox')).toBeNull();
      expect(screen.getByRole('link', { name: /DMR_1/ })).toHaveAttribute(
        'href',
        `/procurement/demands/DMR_1${search}`,
      );
      expect(screen.getByTestId('unresolved-demand')).toHaveTextContent(id);
      const held = new FormData(screen.getByRole('button', { name: 'ثبت نیاز' }).closest('form')!);
      for (const field of [CSRF_FIELD, SUBMISSION_FIELD, REPLAY_FIELD]) {
        expect(held.get(field)).toBe(form.get(field));
      }

      const organizationId = 'ORG-OTHER';
      jest.mocked(currentSession).mockResolvedValue({
        ...buyer,
        organizationId,
        accessToken: actingAccessToken(organizationId, ['PROCUREMENT_USER'], {
          sub: buyer.subject,
          rasta_uid: 'USR_1',
        }),
      });
      // Check B's healthy empty list as well as a gateway mistakenly returning A's row.
      gateway.mockResolvedValueOnce(empty);
      for (const message of [
        'هنوز نیازی برای این سازمان ثبت نشده است.',
        /فهرست نیازها خوانده نشد/,
      ]) {
        view.rerender(await recheck());
        expect(screen.getByText(message)).toBeInTheDocument();
        expect(screen.queryByTestId('unresolved-demand')).toBeNull();
        expect(screen.queryByRole('link', { name: RETRY_LIST })).toBeNull();
        const [request] = gateway.mock.calls.at(-1)!;
        expect(request.credential).toMatchObject({ organizationId });
        const url = new URL(request.path, request.baseUrl);
        expect(url.searchParams.has('cursor')).toBe(false);
        expect(url.searchParams.has('status')).toBe(false);
        expectNotDisclosed(view.container.innerHTML, [
          id,
          replay,
          original.id,
          original.productId,
          original.note!,
        ]);
      }
      expect(gateway).toHaveBeenCalledTimes(4);
      for (const [request] of gateway.mock.calls) {
        expect(request.method ?? 'GET').toBe('GET');
        expect(request.path).toMatch(/^\/v1\/demand-requests\?/);
      }
      expect(submitDemand).toHaveBeenCalledTimes(1);
    },
  );

  async function renderDetail(searchParams: PageParams): Promise<void> {
    render(
      await DemandPage({
        params: Promise.resolve({ id: DEMAND.id }),
        searchParams: Promise.resolve(searchParams),
      }),
    );
  }

  function backHref(): string | null {
    return screen.getByRole('link', { name: 'بازگشت به فهرست نیازها' }).getAttribute('href');
  }

  function routeParams(href: string): PageParams {
    return Object.fromEntries(new URL(href, 'http://localhost').searchParams);
  }

  function pageLink(name: string | RegExp): string {
    return screen.getByRole<HTMLAnchorElement>('link', { name }).href;
  }

  function demandList(params: PageParams): ReturnType<typeof DemandsPage> {
    return DemandsPage({ searchParams: Promise.resolve(params) });
  }

  it('keeps the previous pages through detail review and an empty final page', async () => {
    useUnresolvedStore(memoryUnresolvedStore());
    const secondCursor = 'second+/=&page-🛞';
    const nextByCursor = new Map([
      [null, secondCursor],
      [secondCursor, 'third-page'],
      ['third-page', 'fourth-page'],
      ['fourth-page', 'last-page'],
    ]);
    const gateway = jest.mocked(callGateway).mockImplementation(async (request) => {
      const { searchParams } = new URL(request.path, request.baseUrl);
      const cursor = searchParams.get('cursor');
      expect(searchParams.get('status')).toBe(DEMAND.status);
      expect(searchParams.has('history')).toBe(false);
      expect(request.credential).toMatchObject({ organizationId: buyer.organizationId });
      return {
        data: {
          items: nextByCursor.has(cursor) ? [DEMAND] : [],
          nextCursor: nextByCursor.get(cursor) ?? null,
        },
        correlationId: 'demands-page',
      };
    });
    const first = { ctx: pageContext(buyer), status: DEMAND.status };
    const firstView = render(await demandList(first));
    const second = routeParams(pageLink('صفحه بعد'));
    expect(second).toEqual({ ...first, cursor: secondCursor, history: expect.any(String) });
    firstView.rerender(await demandList(second));
    const detail = routeParams(pageLink(/DMR_1/));
    expect(detail).toEqual(second);
    firstView.unmount();
    await renderDetail(detail);
    const back = backHref();
    expect(back).toBeTruthy();
    const list = render(await demandList(routeParams(back!)));
    expect(routeParams(pageLink('صفحه قبل'))).toEqual(first);
    for (const cursor of ['third-page', 'fourth-page', 'last-page']) {
      const params = routeParams(pageLink('صفحه بعد'));
      expect(params.cursor).toBe(cursor);
      list.rerender(await demandList(params));
    }
    expect(screen.getByText('نیازی نیست')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'صفحه بعد' })).toBeNull();
    for (const cursor of ['fourth-page', 'third-page', secondCursor]) {
      const params = routeParams(pageLink('صفحه قبل'));
      expect(params.cursor).toBe(cursor);
      list.rerender(await demandList(params));
    }
    expect(screen.queryByRole('link', { name: 'صفحه قبل' })).toBeNull();
    expect(routeParams(pageLink('از ابتدای فهرست'))).toEqual(first);
    list.rerender(await demandList(routeParams(pageLink('از ابتدای فهرست'))));
    expect(screen.queryByRole('link', { name: 'از ابتدای فهرست' })).toBeNull();
    expect(gateway).toHaveBeenCalledTimes(10);
  });

  it('resets the cursor on status changes and drops malformed or out-of-scope history', async () => {
    useUnresolvedStore(memoryUnresolvedStore());
    const gateway = jest
      .mocked(callGateway)
      .mockResolvedValueOnce({
        data: { items: [DEMAND], nextCursor: 'second-page' },
        correlationId: 'demands-page',
      })
      .mockResolvedValue({
        data: { items: [], nextCursor: null },
        correlationId: 'demands-end',
      });
    const first = { ctx: pageContext(buyer), status: DEMAND.status };
    const list = render(await demandList(first));
    const second = routeParams(pageLink('صفحه بعد'));
    list.rerender(await demandList(second));
    expect(routeParams(pageLink('صفحه قبل'))).toEqual(first);
    const otherStatus = routeParams(pageLink(labels.demandStatusLabel('LAPSED')));
    expect(otherStatus).toEqual({ ...first, status: 'LAPSED' });
    expect(routeParams(pageLink('همه وضعیت‌ها'))).toEqual({});

    const malformed: PageParams[] = [
      { ...first, cursor: 'C\ud800' },
      { ...second, history: 'invalid!' },
      { ...second, history: ['repeated', 'repeated'] },
      { ...second, history: 'x'.repeat(2305) },
      { ...second, cursor: 'other-page' },
      { ...second, cursor: 'second-page ' },
      { ...second, status: otherStatus.status },
    ];
    for (const params of malformed) {
      list.rerender(await demandList(params));
      const [request] = gateway.mock.calls.at(-1)!;
      const { searchParams } = new URL(request.path, request.baseUrl);
      expect(searchParams.get('status')).toBe(params.status);
      expect(searchParams.has('cursor')).toBe(false);
      expect(screen.getByText('نیازی نیست')).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'صفحه قبل' })).toBeNull();
    }
    list.unmount();
    await renderDetail({ ...second, history: 'invalid!' });
    expect(routeParams(backHref()!)).toEqual(first);
  });

  it('keeps the original trimming of standalone cursors on the list and detail', async () => {
    useUnresolvedStore(memoryUnresolvedStore());
    const gateway = jest.mocked(callGateway).mockResolvedValue({
      data: { items: [DEMAND], nextCursor: null },
      correlationId: 'demands-page',
    });
    const cursor = 'second +/=&page'.padEnd(512, 'x');
    const params = { ctx: pageContext(buyer), cursor: ` ${cursor} ` };
    const list = render(await demandList(params));
    const [request] = gateway.mock.calls[0]!;
    expect(new URL(request.path, request.baseUrl).searchParams.get('cursor')).toBe(cursor);
    expect(routeParams(pageLink(/DMR_1/))).toEqual({ ...params, cursor });
    list.unmount();
    await renderDetail(params);
    expect(routeParams(backHref()!)).toEqual({ ...params, cursor });
  });

  it('rejects unfiltered history with a malformed filter or a new organization tag', async () => {
    useUnresolvedStore(memoryUnresolvedStore());
    const gateway = jest
      .mocked(callGateway)
      .mockResolvedValueOnce({
        data: { items: [DEMAND], nextCursor: 'private-cursor' },
        correlationId: 'demands-page',
      })
      .mockResolvedValue({ data: { items: [], nextCursor: null }, correlationId: 'empty' });
    const list = render(await demandList({}));
    const second = routeParams(pageLink('صفحه بعد'));
    expect(second).toEqual({
      ctx: pageContext(buyer),
      cursor: 'private-cursor',
      history: expect.any(String),
    });
    const organizationId = 'ORG-OTHER';
    const other = {
      ...buyer,
      organizationId,
      accessToken: actingAccessToken(organizationId, ['PROCUREMENT_USER'], {
        sub: buyer.subject,
        rasta_uid: 'USR_1',
      }),
    };
    const replays: [WebSession, PageParams][] = [
      [buyer, { ...second, status: 'UNKNOWN' }],
      [buyer, { ...second, status: [DEMAND.status, DEMAND.status] }],
      [other, { ...second, ctx: pageContext(other) }],
    ];
    for (const [session, params] of replays) {
      jest.mocked(currentSession).mockResolvedValue(session);
      list.rerender(await demandList(params));
      const [request] = gateway.mock.calls.at(-1)!;
      expect(request.credential).toMatchObject({ organizationId: session.organizationId });
      expect(request.path).not.toMatch(/cursor=|history=|status=/);
      expect(screen.getByText('نیازی نیست')).toBeInTheDocument();
      expectNotDisclosed(list.container.innerHTML, ['private-cursor', second.history as string]);
    }
    expect(gateway).toHaveBeenCalledTimes(1 + replays.length);
  });

  it('returns to the filtered page that linked to the detail', async () => {
    const cursor = 'second+/=&page';
    const query = { context: pageContext(buyer), status: 'WITHDRAWN' as const };
    const { rerender, unmount } = render(
      <DemandsScreen
        result={{ kind: 'OK', data: { items: [], nextCursor: cursor } }}
        query={query}
      />,
    );
    const nextHref = screen.getByRole('link', { name: 'صفحه بعد' }).getAttribute('href');
    rerender(
      <DemandsScreen
        result={{ kind: 'OK', data: { items: [DEMAND], nextCursor: 'third-page' } }}
        query={{ ...query, cursor }}
      />,
    );
    const link = screen.getByRole<HTMLAnchorElement>('link', { name: /DMR_1/ });
    const detailUrl = new URL(link.href);
    expect(detailUrl.pathname).toBe('/procurement/demands/DMR_1');
    expect(Object.fromEntries(detailUrl.searchParams)).toEqual({
      status: 'WITHDRAWN',
      cursor,
      ctx: query.context,
    });
    unmount();
    await renderDetail(Object.fromEntries(detailUrl.searchParams));
    expect(backHref()).toBe(nextHref);
  });

  it.each([
    ['a cursor with an unpaired surrogate', { cursor: '\udfffC' }],
    ['unknown status and repeated cursor', { status: 'UNKNOWN', cursor: ['one', 'two'] }],
    ['repeated status and blank cursor', { status: ['WITHDRAWN', 'SUBMITTED'], cursor: ' ' }],
  ] satisfies [string, PageParams][])(
    'drops %s and ignores return URLs',
    async (_label, params) => {
      await renderDetail({ ...params, ctx: pageContext(buyer), returnTo: 'https://example.test/' });
      expect(backHref()).toBe('/procurement/demands');
    },
  );

  it.each(['foreign', 'missing'])('drops navigation with a %s organization tag', async (scope) => {
    const otherOrganization = 'ORG-OTHER';
    const foreignContext = pageContext({
      ...buyer,
      organizationId: otherOrganization,
      accessToken: actingAccessToken(otherOrganization, ['PROCUREMENT_USER']),
    });
    await renderDetail({
      ctx: scope === 'foreign' ? foreignContext : undefined,
      status: 'WITHDRAWN',
      cursor: 'second-page',
    });
    expect(backHref()).toBe('/procurement/demands');
  });
});

describe('the detail', () => {
  it('shows the demand and the window it joined, read-only', () => {
    const windowWithExtraData = {
      ...AGGREGATION,
      contributions: [{ organizationId: 'ORG-OTHER', quantity: 2371 }],
    };
    const { container } = render(
      <DemandDetailScreen
        context={QUERY.context}
        result={{ kind: 'OK', data: DEMAND }}
        aggregation={{ kind: 'OK', data: windowWithExtraData }}
        notice="submitted"
      />,
    );
    const text = container.textContent ?? '';
    for (const expected of [
      'نیاز برطرف شد',
      'بودجه تغییر کرد',
      labels.aggregationStatusLabel('CANCELLED'),
      labels.shortfallPolicyLabel('EXTEND'),
      '۳٬۰۰۰',
      demandCommands.DEMAND_NOTICE_TEXT.submitted,
    ]) {
      expect(text).toContain(expected);
    }
    const demand = within(screen.getByRole('region', { name: 'نیاز' }));
    expect(demand.getByText('مقدار درخواستی شما')).toBeTruthy();
    expect(demand.getByText('۱٬۲۰۰ واحد پایه کالا')).toBeTruthy();
    const aggregation = within(screen.getByRole('region', { name: 'پنجره تجمیع' }));
    expect(aggregation.getByRole('link', { name: `پنجره تجمیع ${AGGREGATION.id}` })).toBeTruthy();
    expect(aggregation.getByText('۴٬۰۰۰')).toBeTruthy();
    expectNotDisclosed(text, ['۲٬۳۷۱', '2371', 'ORG-OTHER']);
    expect(container.querySelector('form')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
  });

  it('shows the buyer’s requested quantity and unit without a linked window', () => {
    render(
      <DemandDetailScreen
        context={QUERY.context}
        result={{ kind: 'OK', data: DEMAND }}
        aggregation={null}
      />,
    );
    expect(screen.getByText('۱٬۲۰۰ واحد پایه کالا')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'پنجره تجمیع' })).toBeNull();
  });

  it('another organization’s demand reads exactly like one that does not exist', () => {
    const { container } = render(
      <DemandDetailScreen
        context={QUERY.context}
        result={{ kind: 'NOT_FOUND' }}
        aggregation={null}
      />,
    );
    expect(container.textContent).toContain('این نیاز پیدا نشد');
    expect(container.textContent).toContain('در سازمان فعال شما نیست');
  });

  it('an aggregation that could not be read is said apart from the demand', () => {
    const { container } = render(
      <DemandDetailScreen
        context={QUERY.context}
        result={{ kind: 'OK', data: DEMAND }}
        aggregation={{ kind: 'UNAVAILABLE', status: 503, correlationId: 'corr-agg' }}
      />,
    );
    expect(container.textContent).toContain('پنجره تجمیع این نیاز خوانده نشد');
    expect(container.textContent).toContain('corr-agg');
  });
});

const STATES: readonly DemandFormState[] = [
  { kind: 'IDLE' },
  {
    kind: 'INVALID',
    submissionId: 's',
    replay: 'r',
    values: demandCommands.EMPTY_DEMAND_FORM,
    fieldErrors: { productId: 'x' },
    message: demandCommands.KEY_REUSED_MESSAGE,
  },
  { kind: 'REFUSED', reason: 'CSRF' },
  { kind: 'REFUSED', reason: 'SUBMISSION' },
  { kind: 'REFUSED', reason: 'NO_SESSION' as never },
  { kind: 'FORBIDDEN', correlationId: 'c' },
  { kind: 'FAILED', status: 429, correlationId: 'c' },
  { kind: 'FAILED', status: 401, correlationId: 'c' },
  { kind: 'UNCONFIRMED', correlationId: 'c' },
  {
    kind: 'IN_PROGRESS',
    submissionId: 's',
    replay: 'r',
    values: demandCommands.EMPTY_DEMAND_FORM,
    retryAfterSeconds: 1,
    correlationId: 'c',
  },
  { kind: 'EXPIRED', values: demandCommands.EMPTY_DEMAND_FORM },
  { kind: 'HELD', reason: 'CHANGED_BODY', values: demandCommands.EMPTY_DEMAND_FORM },
  { kind: 'HELD', reason: 'IN_PROGRESS', values: demandCommands.EMPTY_DEMAND_FORM },
  { kind: 'HELD', reason: 'OTHER_REQUEST', values: demandCommands.EMPTY_DEMAND_FORM },
  { kind: 'NOT_CHECKED', values: demandCommands.EMPTY_DEMAND_FORM },
  { kind: 'CAPACITY', values: demandCommands.EMPTY_DEMAND_FORM },
];

const formProps = {
  csrfToken: 'csrf',
  recoveryHref: '/procurement/demands',
  submission: { id: 'sub-1', replay: 'stamp-1' },
};

async function drawAnswered(state: DemandFormState) {
  const actions = jest.requireMock('./demand-actions') as Record<string, jest.Mock>;
  actions.submitDemandRequest!.mockResolvedValue(state);
  const view = render(<DemandForm {...formProps} />);
  await act(async () => {
    view.container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }));
  });
  return view;
}

describe('the form', () => {
  it('carries the key and the stamp, and names no organization', () => {
    const { container } = render(<DemandForm {...formProps} />);
    const hidden = Object.fromEntries(
      [...container.querySelectorAll('input[type=hidden]')].map((input) => [
        input.getAttribute('name'),
        input.getAttribute('value'),
      ]),
    );
    expect(hidden).toEqual({ csrf: 'csrf', submission: 'sub-1', replay: 'stamp-1' });
    // The note limit is code points: no browser maxLength (UTF-16 units) on it.
    expect(container.querySelector('textarea[name=note]')?.hasAttribute('maxlength')).toBe(false);
  });

  it('after an unconfirmed answer the send is closed: check the list first', async () => {
    const { container } = await drawAnswered({ kind: 'UNCONFIRMED', correlationId: 'c' });
    expect(container.querySelector('button[type=submit]')?.hasAttribute('disabled')).toBe(true);
  });

  it('a request in progress is retried with the values it sent, under the same key', async () => {
    const values = { productId: 'PRD_01J00000000000000000000000', quantity: '5', note: 'n' };
    const { container } = await drawAnswered({
      kind: 'IN_PROGRESS',
      submissionId: 'sub-1',
      replay: 'stamp-1',
      values,
      retryAfterSeconds: 1,
      correlationId: 'c',
    });
    const hidden = [...container.querySelectorAll('input[type=hidden]')].map((input) => [
      input.getAttribute('name'),
      input.getAttribute('value'),
    ]);
    expect(hidden).toEqual(
      expect.arrayContaining([
        ['submission', 'sub-1'],
        ['productId', values.productId],
        ['quantity', '5'],
        ['note', 'n'],
      ]),
    );
    expect(
      container.querySelector('input[name=productId]:not([type=hidden])')?.hasAttribute('disabled'),
    ).toBe(true);
  });
});

describe('Persian orthography of everything the demand screens say', () => {
  function strings(value: unknown, out: string[] = []): string[] {
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) for (const item of value) strings(item, out);
    else if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value)) strings(item, out);
    }
    return out;
  }

  it.each([
    ['lib/demand-commands', demandCommands],
    ['lib/unconfirmed-write', unconfirmed],
    ['lib/session-refusal messages', SESSION_REFUSAL_MESSAGES],
    ['app/nav', nav],
  ])('%s', (_name, exported) => {
    expect(strings(exported).filter((text) => nonStandardSpelling(text) !== null)).toEqual([]);
  });

  it('the status labels', () => {
    const rendered = [
      ...demandCommands.DEMAND_STATUSES.map(labels.demandStatusLabel),
      ...['OPEN', 'READY', 'RFQ_ISSUED', 'REFERRED', 'LAPSED', 'CANCELLED'].map(
        labels.aggregationStatusLabel,
      ),
      ...['EXTEND', 'REFER', 'CLOSE'].map(labels.shortfallPolicyLabel),
    ];
    expect(rendered.filter((text) => /^[A-Z_]+$/.test(text))).toEqual([]);
    expect(rendered.filter((text) => nonStandardSpelling(text) !== null)).toEqual([]);
  });

  const root = __dirname;
  // The screens' own sources: git's file list (the inventory), never a walk of this directory.
  const files = [
    ...authoredFiles(root).filter(
      (file) => /\.(ts|tsx)$/.test(file) && !/\.spec\./.test(path.basename(file)),
    ),
    path.join(root, '..', '..', '..', 'lib', 'demand-commands.ts'),
    path.join(root, '..', '..', '..', 'server', 'demands.ts'),
    path.join(root, '..', '..', '..', 'server', 'demand-commands.ts'),
  ];

  it('covers the screens', () => expect(files.length).toBeGreaterThanOrEqual(12));

  it.each(files.map((file) => [path.relative(root, file), file]))('source %s', (_name, file) => {
    expect(nonStandardSpelling(readFileSync(file, 'utf8'))).toBeNull();
  });

  it.each(STATES.map((state) => [state.kind, state] as const))(
    'the form answering %s',
    async (_kind, state) => {
      const { container, unmount } = await drawAnswered(state);
      expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();
      unmount();
    },
  );

  it('the screens and the unresolved notice', () => {
    for (const element of [
      <DemandsScreen
        key="l"
        result={{ kind: 'OK', data: { items: [DEMAND], nextCursor: 'C' } }}
        query={QUERY}
      />,
      <DemandsScreen
        key="e"
        result={{ kind: 'OK', data: { items: [], nextCursor: null } }}
        query={QUERY}
      />,
      <DemandsScreen key="f" result={{ kind: 'FORBIDDEN' }} query={QUERY} />,
      <DemandsScreen key="n" result={{ kind: 'NOT_FOUND' }} query={QUERY} />,
      <DemandDetailScreen
        context={QUERY.context}
        key="d"
        result={{ kind: 'OK', data: DEMAND }}
        aggregation={{ kind: 'OK', data: AGGREGATION }}
        notice="submitted"
      />,
      <DemandDetailScreen
        context={QUERY.context}
        key="x"
        result={{ kind: 'NOT_FOUND' }}
        aggregation={null}
      />,
      <DemandDetailScreen
        context={QUERY.context}
        key="a"
        result={{ kind: 'OK', data: DEMAND }}
        aggregation={{ kind: 'FORBIDDEN' }}
      />,
      <UnresolvedDemandNotice
        key="u"
        request={{ id: 'r', key: 'k', digest: 'd', deadline: null, ref: 'ref', inFlight: true }}
        csrfToken="csrf"
        releaseToken="t"
        now={0}
        listHref="/procurement/demands"
      />,
      <UnresolvedDemandNotice
        key="v"
        request={{ id: 'r', key: 'k', digest: 'd', deadline: 1, ref: 'ref', inFlight: false }}
        csrfToken="csrf"
        releaseToken="t"
        now={10_000_000}
        listHref="/procurement/demands"
      />,
    ]) {
      const { container, unmount } = render(element);
      expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();
      unmount();
    }
  });
});

describe('the navigation entry', () => {
  it('is drawn only for a person the demand screens are for', () => {
    const hrefs = (canReadDemands: boolean) =>
      nav.portalNavFor({ canReadProjects: false, canReadDemands }).map((item) => item.href);
    expect(hrefs(true)).toContain('/procurement/demands');
    expect(hrefs(false)).not.toContain('/procurement/demands');
    expect(nav.DEMANDS_NAV_ITEM.label).toBe('نیازهای تدارکات');
  });
});
