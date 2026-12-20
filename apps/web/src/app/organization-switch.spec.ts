/**
 * @jest-environment node
 */

/**
 * One organization per session, across a change of organization (PR 405
 * review 1, F1; task 118).
 *
 * A session is pinned to the organization it signed in for, and a refresh
 * never moves it (`session-tenant-pinning.spec.ts` drives that through the
 * real refresh). A session acts for another organization only by being
 * another sign-in: here the person signed in acting for A, and the same person
 * is then signed in pinned to B — sealed through the real cookie seal and run
 * through the real pages against a fake gateway. Everything drawn, bound,
 * remembered or carried in a URL for A must be B's or nothing in B: the label,
 * the self-order filter, the profile read, forms, flashes, cursors.
 *
 * Before task 100 the refresh kept the login's `organizationId` while every
 * request acted for the token's B; task 100 then moved the label to B with the
 * token, silently. Neither happens now: the session stays A, and B is a new
 * sign-in.
 */

import { isValidElement, type ReactElement } from 'react';

import { organizationProfile, renderTenantPage } from '@/test/tenant-identity';

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

const mockSession = { current: null as unknown };

jest.mock('@/server/current-session', () => ({
  currentSession: async () => mockSession.current,
  missingSessionReason: async () => 'NO_SESSION',
}));
jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
jest.mock('@/app/marketplace/[productId]/place-order-actions', () => ({
  submitPlaceOrder: jest.fn(),
}));

/* eslint-disable @typescript-eslint/no-require-imports */
type Page = (props: {
  params: Promise<Record<string, string>>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) => Promise<ReactElement>;
const page = (path: string): Page => (require(path) as { default: Page }).default;
const { OffersScreen } =
  require('./marketplace/[productId]/OffersScreen') as typeof import('./marketplace/[productId]/OffersScreen');
const { forgetSharedRefreshes } =
  require('@/server/session-refresh') as typeof import('@/server/session-refresh');
const { pinnedOrganizationFor } =
  require('@/server/session-organization') as typeof import('@/server/session-organization');
const { openSession, sealSession } =
  require('@/server/session') as typeof import('@/server/session');
const { isBoundSubmissionId, mintSubmissionId, submissionBinding } =
  require('@/server/submission') as typeof import('@/server/submission');
const { actingAccessToken } =
  require('@/test/session-token') as typeof import('@/test/session-token');
/* eslint-enable @typescript-eslint/no-require-imports */

type WebSession = import('@/server/session').WebSession;

const SECRET = 'a-secret-that-is-long-enough-to-be-a-key';
const A = 'ORG-DEH-0001';
const B = 'ORG-DEH-0002';
const ROLES = ['ORGANIZATION_ADMIN'];

/** Every request a page made: path and bearer. */
let asked: {
  path: string;
  authorization: string | null;
  organization: string | null;
  search?: string;
}[] = [];
let answer: (path: string) => { status: number; body?: unknown } = () => ({ status: 404 });
const originalFetch = globalThis.fetch;

beforeEach(() => {
  asked = [];
  answer = () => ({ status: 404, body: { code: 'NOT_FOUND' } });
  forgetSharedRefreshes();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push({
      path: url.pathname,
      authorization: new Headers(init?.headers).get('authorization'),
      organization: new Headers(init?.headers).get('x-organization-id'),
      ...(url.search ? { search: url.search } : {}),
    });
    const { status, body } = answer(url.pathname);
    return new Response(body === undefined ? '' : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const now = () => Math.floor(Date.now() / 1000);

/** Signed in acting for A, the access token about to run out. */
function signedInForA(): WebSession {
  return {
    subject: 'USR_1',
    username: 'admin',
    organizationId: A,
    accessToken: actingAccessToken(A, ROLES),
    accessTokenExpiresAt: now() + 30,
    refreshToken: 'refresh-a',
    csrfToken: 'csrf-of-this-login',
    issuedAt: now() - 600,
  };
}

/**
 * The same person, signed in pinned to B — as `auth/callback` pins it — and
 * opened from the real seal. The CSRF token is kept from A's sign-in on
 * purpose: what tells A's forms, tags and flashes from B's must then be the
 * organization alone.
 */
function signedInForB(inA: WebSession): WebSession {
  const accessToken = actingAccessToken(B, ROLES, {
    org_ids: [A, B],
    org_roles: [...ROLES.map((role) => `${A}:${role}`), ...ROLES.map((role) => `${B}:${role}`)],
  });
  const inB: WebSession = {
    ...inA,
    organizationId: pinnedOrganizationFor(accessToken),
    accessToken,
    accessTokenExpiresAt: now() + 900,
    refreshToken: 'refresh-b',
  };
  return openSession(sealSession(inB, SECRET), SECRET)!;
}

function elements(node: unknown, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const item of node) elements(item, out);
  } else if (isValidElement(node)) {
    out.push(node);
    for (const value of Object.values(node.props as Record<string, unknown>)) elements(value, out);
  }
  return out;
}

const propsOf = (tree: ReactElement, type: unknown): Record<string, unknown> => {
  const found = elements(tree).filter((element) => element.type === type);
  expect(found).toHaveLength(1);
  return found[0]!.props as Record<string, unknown>;
};

const run = (
  path: string,
  params: Record<string, string> = {},
  searchParams: Record<string, string> = {},
) => page(path)({ params: Promise.resolve(params), searchParams: Promise.resolve(searchParams) });

const offer = (id: string, supplier: string) => ({
  id,
  productId: 'PRD_1',
  supplierOrganizationId: supplier,
  unitPriceMinor: '300000',
  currency: 'IRR',
  availableQuantity: 15,
  leadTimeDays: 5,
  minimumQuantity: 1,
  version: 1,
  supplierQualification: 'QUALIFIED',
});
const PRODUCT = {
  id: 'PRD_1',
  sku: 'SKU-1',
  name: 'شیلنگ',
  description: null,
  category: 'PARTS',
  kind: 'GOOD',
  unit: 'عدد',
  offers: [],
};

let inA: WebSession;
let inB: WebSession;

beforeEach(async () => {
  inA = signedInForA();
  inB = signedInForB(inA);
  mockSession.current = inB;
});

it('the sign-in for B is pinned to B', () => {
  expect(inB.organizationId).toBe(B);
  expect(inA.organizationId).toBe(A);
});

describe.each([
  ['/drivers', './drivers/page', {}],
  ['/marketplace/[productId]', './marketplace/[productId]/page', { productId: 'PRD_1' }],
  ['/organizations', './organizations/page', {}],
  ['/wallet', './wallet/page', {}],
  ['/', './page', {}],
])('%s after signing in for B', (_route, path, params) => {
  const previous = organizationProfile(A, 'سازمان پیشین');
  const current = organizationProfile(B, 'سازمان کنونی');
  const profilePath = `/v1/organizations/${B}`;

  it.each([
    ['current profile', { status: 200, body: current }, current.name],
    ['previous profile', { status: 200, body: previous }, 'سازمان فعال'],
    ['unavailable profile', { status: 503 }, 'سازمان فعال'],
  ])('renders only B’s identity or its safe fallback with a %s', async (_case, response, label) => {
    answer = (request) => {
      if (request === '/v1/users/me') {
        return {
          status: 200,
          body: {
            id: inB.subject,
            username: inB.username,
            status: 'ACTIVE',
            activeOrganizationId: A,
            memberships: [
              { organizationId: A, organizationName: previous.name, status: 'ACTIVE' },
              { organizationId: B, status: 'ACTIVE' },
            ],
          },
        };
      }
      return request === profilePath ? response : { status: 404 };
    };
    const tree = await run(path, params);
    expect(tree.key).toBe(`organization:${B}`);

    const { html, labels } = await renderTenantPage(tree);
    expect(labels).toEqual([label]);
    expect(html.includes(previous.name)).toBe(false);
    expect(html.includes(A)).toBe(false);
    expect(asked.some((request) => request.path === profilePath)).toBe(true);
    expect(asked.some((request) => request.path === `/v1/organizations/${A}`)).toBe(false);
    expect(
      asked.every(
        ({ organization, authorization }) =>
          organization === B && authorization === `Bearer ${inB.accessToken}`,
      ),
    ).toBe(true);
  });
});

it.each([true, false])('B cannot order from itself (simulated=%s)', async (simulated) => {
  const suppliers = [A, B].map((organizationId) => ({
    id: 'SUP-' + organizationId,
    organizationId,
    displayName: organizationId,
    status: 'ACTIVE',
    capabilities: ['GOODS_SUPPLY'],
    qualifiedFor: ['GOODS_SUPPLY'],
    registeredAt: '2026-01-01T00:00:00Z',
  }));
  answer = (path) => {
    if (path === '/v1/suppliers') {
      return { status: 200, body: { items: suppliers, nextCursor: null, hasMore: false } };
    }
    if (path === '/v1/products/PRD_1/offers') {
      return { status: 200, body: { items: [offer('OFR_A', A), offer('OFR_B', B)] } };
    }
    if (path === '/v1/products/PRD_1') return { status: 200, body: PRODUCT };
    if (path === '/v1/wallets/provider/disclosure') return { status: 200, body: { simulated } };
    return { status: 404, body: { code: 'NOT_FOUND' } };
  };

  const tree = await run('./marketplace/[productId]/page', { productId: 'PRD_1' });
  const ordering = propsOf(tree, OffersScreen).ordering as {
    organizationId: string;
    binding: { owner: string };
  };
  expect(ordering.organizationId).toBe(B);
  expect(ordering.binding.owner).toBe(submissionBinding(inB).owner);
  expect(ordering.binding.owner).not.toBe(submissionBinding(inA).owner);

  // What the screen offers to order, as drawn.
  const { renderToStaticMarkup } = jest.requireActual(
    'react-dom/server',
  ) as typeof import('react-dom/server');
  const html = renderToStaticMarkup(tree);
  expect(html.includes('value="OFR_A"')).toBe(simulated);
  expect(html).not.toMatch(/value="OFR_B"/);
});

it('the organizations page reads B’s profile and B’s members, both with B’s token and B named, and never A’s', async () => {
  answer = () => ({ status: 503 });
  await run('./organizations/page');
  const bearer = `Bearer ${inB.accessToken}`;
  const made = asked.map(({ path, authorization }) => ({ path, authorization }));
  expect(made).toContainEqual({ path: `/v1/organizations/${B}`, authorization: bearer });
  expect(made).toContainEqual({ path: '/v1/users', authorization: bearer });
  expect(asked.map(({ path }) => path)).not.toContain(`/v1/organizations/${A}`);
  expect(asked.every(({ authorization }) => authorization === bearer)).toBe(true);
  expect(asked.every(({ organization }) => organization === B)).toBe(true);
});

it('a form drawn for A is refused in B; one drawn for B is accepted', () => {
  const drawnInA = mintSubmissionId(inA);
  expect(isBoundSubmissionId(drawnInA, inA)).toBe(true);
  expect(isBoundSubmissionId(drawnInA, inB)).toBe(false);
  expect(isBoundSubmissionId(mintSubmissionId(inB), inB)).toBe(true);
});

it('remembered submissions are tagged per organization: the same person, another owner and login tag', () => {
  const a = submissionBinding(inA);
  const b = submissionBinding(inB);
  expect(b.person).toBe(a.person);
  expect(b.owner).not.toBe(a.owner);
  expect(b.session).not.toBe(a.session);
});

/**
 * PR 405 review 2, F2: what a URL drawn for A carries — a cursor, a filter, a
 * confirmation — is A's. Reloaded after the refresh into B it must be reset
 * before any read, never applied to B's.
 */
describe('a URL drawn for A, reloaded in the sign-in for B', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { mintFlash, readFlash } = require('@/server/flash') as typeof import('@/server/flash');
  const { signPayload, verifyPayload } =
    require('@/server/signed-payload') as typeof import('@/server/signed-payload');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { z } = jest.requireActual('zod') as typeof import('zod');

  it('A’s drivers cursor does not filter B’s list', async () => {
    answer = (path) =>
      path === '/v1/drivers'
        ? { status: 200, body: { items: [], nextCursor: null } }
        : { status: 503 };
    await run('./drivers/page', {}, { cursor: 'DRV_ZZZZ_OF_A' });
    const read = asked.filter(({ path }) => path === '/v1/drivers');
    expect(read.length).toBeGreaterThan(0);
    for (const { search } of read) expect(search ?? '').not.toContain('DRV_ZZZZ_OF_A');
  });

  it('A’s chosen warehouse is not read for B', async () => {
    answer = () => ({ status: 503 });
    await run('./inventory/page', {}, { warehouse: 'WHS_01J0000000000000000000000A' });
    expect(JSON.stringify(asked)).not.toContain('WHS_01J0000000000000000000000A');
  });

  it('A’s confirmation is not B’s: a flash minted for A does not read in B', () => {
    const token = mintFlash(inA, 'TND_1', 'SUBMIT');
    expect(readFlash(inA, token, 'TND_1', ['SUBMIT'])).toBe('SUBMIT');
    expect(readFlash(inB, token, 'TND_1', ['SUBMIT'])).toBeUndefined();
  });

  it('no signed payload of A’s verifies in B, whatever its purpose', () => {
    const schema = z.object({ id: z.string() });
    const token = signPayload(inA, 'baseline', { id: 'X' }, 600);
    expect(verifyPayload(inA, 'baseline', token, schema)).toEqual({ id: 'X' });
    expect(verifyPayload(inB, 'baseline', token, schema)).toBeNull();
  });

  it('an order’s confirmation is only the flash this session earned for it — never a typed flag, never A’s', async () => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { OrderDetailScreen } =
      require('./orders/[id]/OrderDetailScreen') as typeof import('./orders/[id]/OrderDetailScreen');
    const { boundQuery } = require('@/test/page-context') as typeof import('@/test/page-context');
    /* eslint-enable @typescript-eslint/no-require-imports */
    answer = () => ({ status: 503 });
    const shown = async (query: Record<string, string>) => {
      const props = propsOf(
        await run(
          './orders/[id]/page',
          { id: 'ORD_1' },
          boundQuery(inB, query) as Record<string, string>,
        ),
        OrderDetailScreen,
      );
      return { placed: props.placed, done: props.done };
    };
    // Typed, with B's own valid tag: nothing.
    expect(await shown({ placed: '1', done: 'CONFIRM_RECEIPT' })).toEqual({
      placed: false,
      done: undefined,
    });
    // A's flash for this very order: nothing in B.
    expect(await shown({ flash: mintFlash(inA, 'ORD_1', 'PLACED') })).toEqual({
      placed: false,
      done: undefined,
    });
    // B's own: shown.
    expect(await shown({ flash: mintFlash(inB, 'ORD_1', 'PLACED') })).toEqual({
      placed: true,
      done: undefined,
    });
    expect(await shown({ flash: mintFlash(inB, 'ORD_1', 'CONFIRM_RECEIPT') })).toEqual({
      placed: false,
      done: 'CONFIRM_RECEIPT',
    });
  });

  it('a recorded usage is confirmed only with the flash its write earned', async () => {
    /* eslint-disable-next-line @typescript-eslint/no-require-imports */
    const { boundQuery } = require('@/test/page-context') as typeof import('@/test/page-context');
    answer = () => ({ status: 503 });
    const { renderToStaticMarkup } = jest.requireActual(
      'react-dom/server',
    ) as typeof import('react-dom/server');
    const html = async (query: Record<string, string>) =>
      renderToStaticMarkup(
        await run('./usage/page', {}, boundQuery(inB, query) as Record<string, string>),
      );
    expect(await html({ created: 'USG_1' })).not.toContain('USG_1');
    expect(
      await html({ created: 'USG_1', flash: mintFlash(inA, 'USG_1', 'created') }),
    ).not.toContain('USG_1');
    expect(await html({ created: 'USG_1', flash: mintFlash(inB, 'USG_1', 'created') })).toContain(
      'USG_1',
    );
  });

  it('an unsigned confirmation typed into B’s organizations page is not shown', async () => {
    answer = () => ({ status: 503 });
    const { renderToStaticMarkup } = jest.requireActual(
      'react-dom/server',
    ) as typeof import('react-dom/server');
    /* eslint-disable-next-line @typescript-eslint/no-require-imports */
    const { boundQuery } = require('@/test/page-context') as typeof import('@/test/page-context');
    // Even bound to B's own organization, a typed flag is no confirmation.
    for (const query of [
      { saved: 'profile' },
      boundQuery(inB, { saved: 'profile', revoked: '1' }),
    ]) {
      const html = renderToStaticMarkup(
        await run('./organizations/page', {}, query as Record<string, string>),
      );
      expect(html).not.toContain('مشخصات سازمان ذخیره شد');
      expect(html).not.toContain('عضویت باطل شد');
    }
  });
});
