/**
 * @jest-environment node
 */

/**
 * Audit F2 (task 118): the portal's acting organization after a session refresh.
 *
 * The person signs in acting for A. The same account's active organization is
 * then switched to B elsewhere — another session, identity's API — and this
 * session's next refresh brings a token whose `org_id` is B. Run here through
 * the real `renewSession`, the real cookie seal, the real `readSession` /
 * `currentSession` (over a mocked `next/headers`), the real wallet page and the
 * real top-up action, against a fake gateway that resolves the organization
 * the way the platform's guard does (`resolveOrganization`,
 * `assertHoldsRoles`): the `X-Organization-Id` header if one is sent — refused
 * unless the token grants it a role — else the token's own `org_id`.
 *
 * Before this task the refreshed session sent no header, so every request
 * acted for B while the page said A (and, after task 100, the page said B
 * without anybody choosing it). Now the session stays A: every call names A,
 * a form drawn for A is sent for A, and when the token stops granting A the
 * session stops acting — it is never moved to B.
 */

import { isValidElement, type ReactElement } from 'react';

import type { ReturnRequest } from '@/server/returns';
import { AUTHORIZED, REQUESTED } from '@/test/return-fixtures';
import { organizationProfile, renderTenantPage } from '@/test/tenant-identity';
import { signedTopUp } from '@/test/top-up-receipt';
import legacyDecline from '../../../../packages/testing/fixtures/legacy-top-up-decline.json';

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

/** The cookie the request carries, and the session state middleware forwarded. */
const jar = { cookie: undefined as string | undefined, state: null as string | null };

jest.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'rasta_session' && jar.cookie !== undefined ? { value: jar.cookie } : undefined,
  }),
  headers: async () =>
    new Headers(jar.state === null ? {} : { 'x-rasta-session-state': jar.state }),
}));
jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));

/* eslint-disable @typescript-eslint/no-require-imports */
const { ErrorState, TopBar } = require('@/ui') as typeof import('@/ui');
const { PortalTenantName } = require('./PortalTenantName') as typeof import('./PortalTenantName');
const { WalletScreen } = require('./wallet/WalletScreen') as typeof import('./wallet/WalletScreen');
const WalletPage = (require('./wallet/page') as { default: WalletPageFn }).default;
const HomePage = (require('./page') as { default: () => Promise<ReactElement> }).default;
const RecoveryPage = (
  require('./account/recovery/page') as { default: () => Promise<ReactElement> }
).default;
const NoOrganizationPage = (
  require('./account/no-organization/page') as { default: () => Promise<ReactElement> }
).default;
const { ORGANIZATION_LOST_TITLE, RECOVERY_TITLE } =
  require('./account/recovery/RecoveryScreen') as typeof import('./account/recovery/RecoveryScreen');
const { NO_ORGANIZATION_TITLE } =
  require('./account/no-organization/NoOrganizationScreen') as typeof import('./account/no-organization/NoOrganizationScreen');
const { submitTopUp } = require('./wallet/actions') as typeof import('./wallet/actions');
const { forgetSharedRefreshes, renewSession } =
  require('@/server/session-refresh') as typeof import('@/server/session-refresh');
const { openSession, sealSession } =
  require('@/server/session') as typeof import('@/server/session');
const { NoActingOrganization, UnresolvedSessionOrganization } =
  require('@/server/session-organization') as typeof import('@/server/session-organization');
const { fetchWallet, fetchHolds, fetchTransactions, fetchPaymentProvider, topUpWallet } =
  require('@/server/wallet') as typeof import('@/server/wallet');
const { useUnresolvedStore } =
  require('@/server/unresolved-request') as typeof import('@/server/unresolved-request');
const { memoryUnresolvedStore } =
  require('@/server/unresolved-request-store') as typeof import('@/server/unresolved-request-store');
const { pageContext } = require('@/server/page-context') as typeof import('@/server/page-context');
const { CONTEXT_PARAM } = require('@/lib/page-context') as typeof import('@/lib/page-context');
const { ASSETS_PER_PAGE } = require('@/server/assets') as typeof import('@/server/assets');
const { RETURNS_PER_PAGE } = require('@/server/returns') as typeof import('@/server/returns');
const { actingAccessToken } =
  require('@/test/session-token') as typeof import('@/test/session-token');
/* eslint-enable @typescript-eslint/no-require-imports */

type WebSession = import('@/server/session').WebSession;
type WalletPageFn = (props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) => Promise<ReactElement>;

const SECRET = 'a-secret-that-is-long-enough-to-be-a-key';
const A = 'ORG-DEH-0001';
const B = 'ORG-DEH-0002';
const WALLET_A = 'WLT_00000000000000000000000001';
const WALLET_B = 'WLT_00000000000000000000000002';
const TOP_UP_MINOR = '50000';
const ADMIN = 'ORGANIZATION_ADMIN';
const MOCK_PROVIDER = { provider: 'mock', simulated: true } as const;
const now = () => Math.floor(Date.now() / 1000);

/** A token active in `active`, granting `grants` (organization → roles). */
function token(active: string | null, grants: Record<string, string[]>, jti = 'next'): string {
  return actingAccessToken(active, [ADMIN], {
    ...(active === null ? {} : { org_id: active }),
    org_ids: Object.keys(grants),
    org_roles: Object.entries(grants).flatMap(([org, roles]) => roles.map((r) => `${org}:${r}`)),
    jti,
  });
}

function claimsOf(accessToken: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(accessToken.split('.')[1]!, 'base64url').toString('utf8'));
}

// ---------------------------------------------------------------------------
// A gateway that decides the organization as the platform's guard does, and
// keeps the books the oracle reads: which wallets were opened, which were
// credited, under which key.
// ---------------------------------------------------------------------------

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly header: string | null;
  /** The organization the guard acted for; null: refused. */
  readonly actedFor: string | null;
  readonly key: string | null;
}

let sent: Sent[] = [];
let returnItems: readonly ReturnRequest[] = [];
/** Wallets opened, by organization (`GET /v1/wallets/me` opens one, economic wallet.controller). */
let opened: Set<string>;
/** Credits, by wallet, with the key they were sent under (a replay is not a second credit). */
let credits: Map<string, Map<string, bigint>>;
let failedReceipt: { key: string; status?: number; body: Record<string, unknown> } | undefined;
let responseFault: 'FOREIGN_WALLET' | 'MISSING_JOURNAL' | undefined;
const originalFetch = globalThis.fetch;

function actedFor(accessToken: string, header: string | null): string | null {
  const claims = claimsOf(accessToken);
  const target = header ?? (typeof claims.org_id === 'string' ? claims.org_id : null);
  if (target === null) return null;
  const memberships = Array.isArray(claims.org_ids) ? claims.org_ids : [];
  const roles = Array.isArray(claims.org_roles) ? (claims.org_roles as string[]) : [];
  if (!memberships.includes(target)) return null;
  if (!roles.some((pair) => pair.startsWith(`${target}:`))) return null;
  return target;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  process.env.WEB_HAS_DISCOVERY_PAGES = 'true';
  sent = [];
  returnItems = [];
  opened = new Set();
  credits = new Map();
  failedReceipt = undefined;
  responseFault = undefined;
  useUnresolvedStore(memoryUnresolvedStore());
  jar.cookie = undefined;
  jar.state = null;
  forgetSharedRefreshes();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const bearer = (headers.get('authorization') ?? '').replace(/^Bearer /, '');
    const header = headers.get('x-organization-id');
    const organization = actedFor(bearer, header);
    const method = init?.method ?? 'GET';
    sent.push({
      method,
      path: url.pathname,
      search: url.search,
      header,
      actedFor: organization,
      key: headers.get('idempotency-key'),
    });
    if (organization !== A && organization !== B)
      return json(403, { code: 'TENANT_MISMATCH', message: 'refused' });
    const walletId = organization === A ? WALLET_A : WALLET_B;
    if (method === 'GET' && url.pathname === '/v1/wallets/me') {
      if (url.searchParams.get('currency') !== 'IRR')
        return json(400, { code: 'VALIDATION_ERROR', message: 'currency' });
      opened.add(organization);
      let balance = 0n;
      for (const amount of credits.get(walletId)?.values() ?? []) balance += amount;
      return json(200, {
        id: responseFault === 'FOREIGN_WALLET' ? WALLET_B : walletId,
        organizationId: responseFault === 'FOREIGN_WALLET' ? B : organization,
        currency: 'IRR',
        status: 'ACTIVE',
        ledgerBalanceMinor: balance.toString(),
        pendingBalanceMinor: '0',
        availableBalanceMinor: balance.toString(),
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      });
    }
    if (method === 'GET' && /^\/v1\/wallets\/[^/]+\/holds$/.test(url.pathname)) {
      return json(200, { items: [] });
    }
    if (method === 'GET' && url.pathname === '/v1/transactions') {
      return json(200, { items: [], nextCursor: null, hasMore: false });
    }
    if (method === 'GET' && url.pathname === '/v1/wallets/provider') {
      return json(200, MOCK_PROVIDER);
    }
    const topUp = /^\/v1\/wallets\/([^/]+)\/top-up$/.exec(url.pathname);
    if (method === 'POST' && topUp) {
      // economic-service's ownWallet: a wallet of another organization is a 404.
      if (topUp[1] !== walletId) return json(404, { code: 'NOT_FOUND', message: 'x' });
      const key = headers.get('idempotency-key');
      if (!key || init?.body !== JSON.stringify({ amountMinor: TOP_UP_MINOR }))
        return json(400, { code: 'VALIDATION_ERROR', message: 'invalid top-up' });
      const signed = (body: Record<string, unknown>) =>
        json(201, signedTopUp(body, bearer, organization, walletId, key));
      if (key === failedReceipt?.key) {
        const { status = 201, body } = failedReceipt;
        return status === 201 ? signed(body) : json(status, body);
      }
      const entries = credits.get(walletId) ?? new Map<string, bigint>();
      if (!entries.has(key)) entries.set(key, BigInt(TOP_UP_MINOR));
      credits.set(walletId, entries);
      return signed({
        balances: {
          ledgerBalanceMinor: TOP_UP_MINOR,
          pendingBalanceMinor: '0',
          availableBalanceMinor: TOP_UP_MINOR,
        },
        paymentIntentId: 'PAY_00000000000000000000000001',
        transactionId: 'TXN_00000000000000000000000002',
        journalId:
          responseFault === 'MISSING_JOURNAL' ? undefined : 'JRN_00000000000000000000000003',
        status: 'CAPTURED',
        amountMinor: TOP_UP_MINOR,
        currency: 'IRR',
        ...MOCK_PROVIDER,
        failureReason: null,
      });
    }
    if (method === 'GET' && url.pathname === `/v1/organizations/${organization}`) {
      return json(
        200,
        organizationProfile(organization, organization === A ? 'سازمان نخست' : 'سازمان دوم'),
      );
    }
    if (method === 'GET' && url.pathname === '/v1/returns') {
      return json(200, { items: returnItems, nextCursor: null });
    }
    if (method === 'GET' && url.pathname === '/v1/users/me') {
      return json(200, {
        id: 'USR_1',
        username: 'admin',
        status: 'ACTIVE',
        activeOrganizationId: B,
        memberships: [A, B].map((organizationId) => ({ organizationId, status: 'ACTIVE' })),
      });
    }
    return json(404, { code: 'NOT_FOUND', message: 'x' });
  }) as typeof fetch;
});

afterAll(() => {
  useUnresolvedStore();
  globalThis.fetch = originalFetch;
});

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** Signed in acting for A, the access token about to run out. */
function signedInForA(overrides: Partial<WebSession> = {}): WebSession {
  return {
    subject: 'USR_1',
    username: 'admin',
    organizationId: A,
    accessToken: token(A, { [A]: [ADMIN] }, 'login'),
    accessTokenExpiresAt: now() + 30,
    refreshToken: 'refresh-a',
    csrfToken: 'csrf-of-this-login',
    issuedAt: now() - 600,
    ...overrides,
  };
}

/** What middleware does before the route: the real renewal, the cookie it writes. */
async function refreshWith(session: WebSession, next: string) {
  const renewal = await renewSession(sealSession(session, SECRET), {
    env: {
      OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
      OIDC_CLIENT_ID: 'rasta-web',
      WEB_SESSION_SECRET: SECRET,
      WEB_SESSION_MAX_AGE_SECONDS: 43_200,
    },
    refresh: async () => ({
      access_token: next,
      refresh_token: 'refresh-next',
      id_token: 'id-next',
      expires_in: 900,
      token_type: 'Bearer',
    }),
  });
  if (renewal.kind === 'RENEWED' || renewal.kind === 'ORGANIZATION_LOST') {
    jar.cookie = renewal.sealed;
  }
  return renewal;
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

/** The sidebar and home shortcuts may both link to the same destination. */
function purchasingLinks(html: string): Set<string> {
  const links = html.matchAll(
    /<a\b[^>]*\bhref="(\/(?:marketplace|orders|returns|procurement\/)[^"]*)"/g,
  );
  return new Set(Array.from(links, (match) => match[1]!.replaceAll('&amp;', '&')));
}

const wallet = (query: Record<string, string> = {}) =>
  WalletPage({ searchParams: Promise.resolve(query) });

function topUpForm(csrf: string, submissionId: string): FormData {
  const form = new FormData();
  form.set('csrf', csrf);
  form.set('submission', submissionId);
  form.set('amountMinor', TOP_UP_MINOR);
  return form;
}

async function submit(walletId: string, form: FormData): Promise<unknown> {
  try {
    return await submitTopUp(walletId, { kind: 'IDLE' }, form);
  } catch (error) {
    return { thrown: String(error) };
  }
}

// ---------------------------------------------------------------------------

describe('a refresh after the account was switched to B elsewhere', () => {
  const switched = token(B, { [A]: [ADMIN], [B]: [ADMIN] });

  it('really holds a refreshed token active in B — and still acts for A', async () => {
    const before = signedInForA();
    const renewal = await refreshWith(before, switched);
    expect(renewal.kind).toBe('RENEWED');
    const session = openSession(jar.cookie!, SECRET)!;
    // The trigger: a token the provider minted after the switch, not the login's.
    expect(session.accessToken).not.toBe(before.accessToken);
    expect(claimsOf(session.accessToken).org_id).toBe(B);
    expect(session.refreshToken).toBe('refresh-next');
    // The session: still A.
    expect(session.organizationId).toBe(A);
  });

  it('the wallet page is A’s: labelled A, keyed A, and every read names A and is answered for A', async () => {
    await refreshWith(signedInForA(), switched);
    const tree = await wallet();
    expect(propsOf(tree, TopBar).organizationName).toMatchObject({
      type: PortalTenantName,
      props: { session: { organizationId: A } },
    });
    const { labels } = await renderTenantPage(tree);
    expect(labels).toEqual(['سازمان نخست']);
    expect(sent.some(({ path }) => path === `/v1/organizations/${A}`)).toBe(true);
    expect(tree.key).toBe(`organization:${A}`);
    const screen = propsOf(tree, WalletScreen) as {
      wallet: { kind: string; data?: { id: string } };
    };
    expect(screen.wallet).toMatchObject({
      kind: 'OK',
      data: { id: WALLET_A, organizationId: A, currency: 'IRR', availableBalanceMinor: '0' },
    });

    expect(sent.length).toBeGreaterThanOrEqual(4);
    expect(sent.every(({ header, actedFor }) => header === A && actedFor === A)).toBe(true);
    // Oracle (addendum H): reading A's wallet opened no wallet in B.
    expect([...opened]).toEqual([A]);
  });

  it('withholds B’s wallet, its holds and the top-up form on a mismatched reply for A', async () => {
    await refreshWith(signedInForA(), switched);
    responseFault = 'FOREIGN_WALLET';
    const start = sent.length;
    const tree = await wallet();
    const error = propsOf(tree, ErrorState);
    expect(error).toMatchObject({ code: 'CONTRACT_MISMATCH' });
    expect(error).not.toHaveProperty('data');
    expect(JSON.stringify(error)).not.toContain(WALLET_B);
    expect(elements(tree).some((element) => element.type === WalletScreen)).toBe(false);
    // Stop before any holds, transaction, provider or payment recovery request.
    expect(sent.slice(start)).toEqual([
      expect.objectContaining({ path: '/v1/wallets/me', method: 'GET', header: A, actedFor: A }),
    ]);
    expect([...opened]).toEqual([A]);
  });

  it.each([
    legacyDecline.failureReason,
    'PROVIDER_DECLINED',
    'CAPTURE_DECLINED',
    'WALLET_BALANCE_LIMIT',
    'CAPTURE_NOT_CREDITED',
  ])(
    'replays terminal %s without credit and accepts a fresh request exactly once',
    async (reason) => {
      await refreshWith(signedInForA(), switched);
      type Screen = { submissionId: string; csrfToken: string };
      const first = propsOf(await wallet(), WalletScreen) as Screen;
      failedReceipt = {
        key: first.submissionId,
        body: { ...legacyDecline, failureReason: reason },
      };
      const form = topUpForm(first.csrfToken, first.submissionId);
      const declined = { kind: 'DECLINED', correlationId: expect.any(String) };
      expect(await submit(WALLET_A, form)).toEqual(declined);
      expect(await submit(WALLET_A, form)).toEqual(declined);
      expect(credits.size).toBe(0);

      const next = propsOf(await wallet(), WalletScreen) as Screen;
      expect(next).toMatchObject({
        topUpState: { kind: 'IDLE' },
        wallet: { kind: 'OK', data: { id: WALLET_A, availableBalanceMinor: '0' } },
      });
      expect(next.submissionId).not.toBe(first.submissionId);
      const fresh = topUpForm(next.csrfToken, next.submissionId);
      expect(await submit(WALLET_A, fresh)).toEqual({ thrown: 'Error: NEXT_REDIRECT:/wallet' });
      expect(await submit(WALLET_A, fresh)).toEqual({ thrown: 'Error: NEXT_REDIRECT:/wallet' });
      expect(credits).toEqual(
        new Map([[WALLET_A, new Map([[next.submissionId, BigInt(TOP_UP_MINOR)]])]]),
      );
      const writes = sent.filter(({ method }) => method === 'POST');
      expect(writes.map(({ key }) => key)).toEqual([
        first.submissionId,
        first.submissionId,
        next.submissionId,
        next.submissionId,
      ]);
      expect(sent.every(({ header, actedFor }) => header === A && actedFor === A)).toBe(true);
    },
  );

  it.each([
    { failureReason: 'UNKNOWN' },
    { failureReason: 'CAPTURED_REFUND_UNKNOWN' },
    { failureReason: 'CAPTURED_NOT_CREDITED' },
    { failureReason: 'REFUND_UNKNOWN' },
    { failureReason: 'FUTURE_DECLINE' },
    { transactionId: 'TXN_00000000000000000000000002' },
    { journalId: 'JRN_00000000000000000000000003' },
    {
      balances: {
        ledgerBalanceMinor: TOP_UP_MINOR,
        pendingBalanceMinor: '0',
        availableBalanceMinor: TOP_UP_MINOR,
      },
    },
    {
      status: 'CAPTURED',
      transactionId: 'TXN_00000000000000000000000002',
      journalId: 'JRN_00000000000000000000000003',
      balances: undefined,
    },
    { organizationId: B },
    { walletId: WALLET_B },
  ])('holds ambiguous %j across reload and blocks retries from either tab', (changes) =>
    expectHeldAcrossTabs(201, { ...legacyDecline, ...changes }),
  );

  it('holds an unresolved capture on 422 across reload and both tabs', () =>
    expectHeldAcrossTabs(422, { code: 'BUSINESS_RULE_VIOLATION', message: 'unresolved' }));

  it('holds an unresolved active replay after an internal error across reload and both tabs', () =>
    expectHeldAcrossTabs(500, { code: 'INTERNAL_ERROR', message: 'Internal error' }));

  async function expectHeldAcrossTabs(
    status: number,
    body: Record<string, unknown>,
  ): Promise<void> {
    await refreshWith(signedInForA(), switched);
    type Screen = { submissionId: string; csrfToken: string };
    const { submissionId, csrfToken } = propsOf(await wallet(), WalletScreen) as Screen;
    const other = propsOf(await wallet(), WalletScreen) as Screen;
    expect(other.submissionId).not.toBe(submissionId);
    const form = topUpForm(csrfToken, submissionId);
    failedReceipt = { key: submissionId, status, body };
    const values = { amountMinor: TOP_UP_MINOR };
    expect(await submit(WALLET_A, form)).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: expect.any(String),
      submissionId,
      values,
    });

    failedReceipt = undefined;
    const held = { kind: 'HELD', submissionId, values };
    expect(propsOf(await wallet(), WalletScreen)).toMatchObject({ topUpState: held });
    expect(await submit(WALLET_A, form)).toMatchObject(held);
    expect(await submit(WALLET_A, topUpForm(other.csrfToken, other.submissionId))).toMatchObject(
      held,
    );
    expect(sent.filter(({ method }) => method === 'POST')).toHaveLength(1);
    expect(sent.every(({ header, actedFor }) => header === A && actedFor === A)).toBe(true);
    expect(credits.size).toBe(0);
  }

  it('holds a credited request with no journal on reload and blocks another dispatch', async () => {
    await refreshWith(signedInForA(), switched);
    const screen = propsOf(await wallet(), WalletScreen) as {
      submissionId: string;
      csrfToken: string;
    };
    const form = topUpForm(screen.csrfToken, screen.submissionId);
    responseFault = 'MISSING_JOURNAL';
    expect(await submit(WALLET_A, form)).toMatchObject({
      kind: 'UNCONFIRMED',
      submissionId: screen.submissionId,
    });
    responseFault = undefined;
    const held = { kind: 'HELD', submissionId: screen.submissionId };
    expect(propsOf(await wallet(), WalletScreen)).toMatchObject({
      wallet: { kind: 'OK', data: { id: WALLET_A, availableBalanceMinor: TOP_UP_MINOR } },
      topUpState: held,
    });
    expect(await submit(WALLET_A, form)).toMatchObject(held);
    expect(sent.filter(({ method }) => method === 'POST')).toHaveLength(1);
    expect(sent.every(({ header, actedFor }) => header === A && actedFor === A)).toBe(true);
    expect(credits).toEqual(
      new Map([[WALLET_A, new Map([[screen.submissionId, BigInt(TOP_UP_MINOR)]])]]),
    );
  });

  it('a form drawn for A is sent for A, and its replay too — B’s wallet is never credited, never opened', async () => {
    await refreshWith(signedInForA(), switched);
    const tree = await wallet();
    const screen = propsOf(tree, WalletScreen) as { submissionId: string; csrfToken: string };
    const form = topUpForm(screen.csrfToken, screen.submissionId);

    expect(await submit(WALLET_A, form)).toEqual({ thrown: 'Error: NEXT_REDIRECT:/wallet' });
    // The same submission again — a retry of the same form: the same key, for A.
    expect(await submit(WALLET_A, form)).toEqual({ thrown: 'Error: NEXT_REDIRECT:/wallet' });

    expect(propsOf(await wallet(), WalletScreen).wallet).toMatchObject({
      kind: 'OK',
      data: {
        id: WALLET_A,
        organizationId: A,
        currency: 'IRR',
        ledgerBalanceMinor: TOP_UP_MINOR,
        availableBalanceMinor: TOP_UP_MINOR,
      },
    });
    const writes = sent.filter(({ method }) => method === 'POST');
    expect(writes).toHaveLength(2);
    for (const write of writes) {
      expect(write).toMatchObject({
        path: `/v1/wallets/${WALLET_A}/top-up`,
        header: A,
        actedFor: A,
        key: screen.submissionId,
      });
    }
    expect(sent.every(({ actedFor }) => actedFor === A)).toBe(true);
    expect([...credits.keys()]).toEqual([WALLET_A]);
    expect(credits.get(WALLET_A)).toEqual(new Map([[screen.submissionId, BigInt(TOP_UP_MINOR)]]));
    expect(credits.has(WALLET_B)).toBe(false);
    expect(opened.has(B)).toBe(false);
  });

  it('home draws A and A’s roles — not B’s — and asks for the person’s own record naming A', async () => {
    await refreshWith(signedInForA(), token(B, { [A]: ['FLEET_MANAGER'], [B]: [ADMIN] }));
    const { html, labels } = await renderTenantPage(await HomePage());
    expect(labels).toEqual(['سازمان نخست']);
    expect(html).toContain('مدیر ناوگان');
    expect(html).not.toContain('مدیر سازمان');
    expect(purchasingLinks(html)).toEqual(new Set());
    expect(sent.map(({ path }) => path).sort()).toEqual([
      '/v1/assets',
      `/v1/organizations/${A}`,
      '/v1/users/me',
    ]);
    expect(
      sent.every(
        ({ method, header, actedFor }) => method === 'GET' && header === A && actedFor === A,
      ),
    ).toBe(true);
  });

  const buyer = { roleA: 'PROCUREMENT_USER', roleB: 'SUPPLIER' };
  const supplier = { roleA: 'SUPPLIER', roleB: 'PROCUREMENT_USER' };
  const resolved = {
    ...AUTHORIZED,
    buyerOrganizationId: A,
    supplierOrganizationId: B,
    status: 'RESOLVED',
    resolvedAt: '2026-10-12T08:00:00.000Z',
  };
  const foreign = { ...resolved, buyerOrganizationId: B, supplierOrganizationId: A };
  const requested = { ...REQUESTED, buyerOrganizationId: B, supplierOrganizationId: A };
  it.each(
    [true, false].flatMap((discovery) => [
      { ...buyer, discovery, queue: 'empty', items: [] },
      { ...buyer, discovery, queue: 'resolved', items: [resolved] },
      { ...buyer, discovery, queue: 'foreign', items: [foreign] },
      { ...supplier, discovery, queue: 'empty', items: [] },
      { ...supplier, discovery, queue: 'requested', items: [requested] },
    ]),
  )(
    'pins $roleA purchasing links and reads to A after renewal (discovery=$discovery, returns=$queue)',
    async ({ roleA, roleB, discovery, queue, items }) => {
      // Next enables discovery only in builds containing both RFQ pages.
      process.env.WEB_HAS_DISCOVERY_PAGES = String(discovery);
      returnItems = items;
      const before = signedInForA();
      const renewal = await refreshWith(before, token(B, { [A]: [roleA], [B]: [roleB] }));
      expect(renewal.kind).toBe('RENEWED');
      const { html, labels } = await renderTenantPage(await HomePage());
      expect(labels).toEqual(['سازمان نخست']);
      const context = `${CONTEXT_PARAM}=${pageContext(before)}`;
      const seller = roleA === 'SUPPLIER';
      expect(purchasingLinks(html)).toEqual(
        new Set([
          '/marketplace',
          '/orders',
          '/returns',
          ...(seller
            ? [
                '/marketplace/offers',
                '/marketplace/products/new',
                `/marketplace/offers?status=LOW_STOCK&${context}`,
                `/orders?role=SUPPLIER&status=FUNDS_HELD&${context}`,
                `/orders?role=SUPPLIER&status=CONFIRMED&${context}`,
                `/returns?role=SUPPLIER&status=REQUESTED&${context}`,
              ]
            : [
                '/procurement/demands',
                `/orders?role=BUYER&status=AWAITING_RECEIPT_CONFIRMATION&${context}`,
              ]),
          ...(queue === 'resolved' ? [`/returns?role=BUYER&status=RESOLVED&${context}`] : []),
          ...(discovery && !seller
            ? [
                '/procurement/discovery',
                `/procurement/discovery?view=buyer&${context}`,
                `/procurement/discovery?view=buyer&status=EVALUATED&${context}`,
              ]
            : []),
          ...(discovery && seller
            ? [
                `/procurement/discovery?view=supplier&${context}`,
                `/procurement/discovery?view=supplier&status=PUBLISHED&${context}`,
              ]
            : []),
        ]),
      );
      if (queue === 'resolved') {
        expect(html).toContain('بازگشت‌های تعیین تکلیف‌شده (۱)');
        expect(html).toContain('تعیین تکلیف کالا به معنی بازپرداخت وجه نیست.');
      } else {
        expect(html).not.toContain('بازگشت‌های تعیین تکلیف‌شده');
      }
      for (const item of items) {
        expect(html).not.toContain(item.id);
        expect(html).not.toContain(item.orderId);
        expect(html).not.toContain(item.reason);
      }
      expect(sent.map(({ path, search }) => path + search).sort()).toEqual([
        `/v1/assets?limit=${ASSETS_PER_PAGE}`,
        `/v1/organizations/${A}`,
        seller
          ? `/v1/returns?role=SUPPLIER&limit=${RETURNS_PER_PAGE}&status=REQUESTED`
          : `/v1/returns?role=BUYER&limit=${RETURNS_PER_PAGE}&status=RESOLVED`,
        '/v1/users/me',
      ]);
      for (const request of sent) {
        expect(request).toMatchObject({ method: 'GET', header: A, actedFor: A });
      }
    },
  );
});

describe('a refresh whose token no longer grants A', () => {
  it.each([
    ['the membership in A was removed', token(B, { [B]: [ADMIN] })],
    ['every role in A was removed', token(B, { [A]: [], [B]: [ADMIN] })],
  ])(
    '%s: the session is recovered, never moved to B — no page, no write, nothing sent',
    async (_name, next) => {
      const before = signedInForA();
      // A form drawn for A before the refresh.
      jar.cookie = sealSession({ ...before, accessTokenExpiresAt: now() + 900 }, SECRET);
      const screen = propsOf(await wallet(), WalletScreen) as {
        submissionId: string;
        csrfToken: string;
      };
      sent = [];
      opened = new Set();

      expect((await refreshWith(before, next)).kind).toBe('ORGANIZATION_LOST');
      const session = openSession(jar.cookie!, SECRET)!;
      expect(session.organizationId).toBe(A);
      expect(claimsOf(session.accessToken).org_id).toBe(B);

      await expect(wallet()).rejects.toThrow('NEXT_REDIRECT:/login?returnTo=/wallet');
      expect(await submit(WALLET_A, topUpForm(screen.csrfToken, screen.submissionId))).toEqual({
        kind: 'REFUSED',
        reason: 'NO_SESSION',
      });
      expect(sent).toEqual([]);
      expect(opened.size).toBe(0);

      // Where `/login` sends it: the explicit "your organization changed" page.
      const { renderToStaticMarkup } = jest.requireActual(
        'react-dom/server',
      ) as typeof import('react-dom/server');
      const html = renderToStaticMarkup(await RecoveryPage());
      expect(html).toContain(ORGANIZATION_LOST_TITLE);
      expect(html).not.toContain(RECOVERY_TITLE);
      expect(html).not.toContain(B);
      expect(sent).toEqual([]);
    },
  );
});

describe('a transient refresh failure keeps today’s behaviour and never falls back to B', () => {
  it('the cookie is left alone; the page still acts for A with the token it has', async () => {
    const before = signedInForA();
    jar.cookie = sealSession(before, SECRET);
    const renewal = await renewSession(jar.cookie, {
      env: {
        OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
        OIDC_CLIENT_ID: 'rasta-web',
        WEB_SESSION_SECRET: SECRET,
        WEB_SESSION_MAX_AGE_SECONDS: 43_200,
      },
      refresh: async () => {
        throw new (jest.requireActual('@/server/oidc') as typeof import('@/server/oidc')).OidcError(
          'TOKEN_REQUEST_FAILED',
          'the identity provider answered 503',
        );
      },
    });
    expect(renewal).toEqual({ kind: 'REFUSED', usable: true });
    await wallet();
    expect(sent.every(({ header, actedFor }) => header === A && actedFor === A)).toBe(true);
  });
});

describe('a form drawn for A, after the session acts for another organization (addendum D)', () => {
  it('is refused on the server before anything is sent', async () => {
    const inA = signedInForA({ accessTokenExpiresAt: now() + 900 });
    jar.cookie = sealSession(inA, SECRET);
    const screen = propsOf(await wallet(), WalletScreen) as {
      submissionId: string;
      csrfToken: string;
    };
    sent = [];
    // The same person, the same CSRF token, now pinned to B: only the organization differs.
    jar.cookie = sealSession(
      { ...inA, organizationId: B, accessToken: token(B, { [A]: [ADMIN], [B]: [ADMIN] }) },
      SECRET,
    );
    expect(await submit(WALLET_A, topUpForm(screen.csrfToken, screen.submissionId))).toEqual({
      kind: 'REFUSED',
      reason: 'SUBMISSION',
    });
    expect(sent).toEqual([]);
  });

  it('a URL drawn for A — its cursor — is not read for B (addendum G)', async () => {
    const inA = signedInForA({ accessTokenExpiresAt: now() + 900 });
    // A malformed cursor restarts the walk before any tenant-bound read.
    // Use a contract-valid transaction so the positive control actually pages.
    const cursor = 'TXN_00000000000000000000000003';
    const query = { cursor, [CONTEXT_PARAM]: pageContext(inA) };
    jar.cookie = sealSession(inA, SECRET);
    await wallet(query);
    expect(sent.find(({ path }) => path === '/v1/transactions')?.search).toContain('cursor=' + cursor);
    sent = [];
    jar.cookie = sealSession(
      { ...inA, organizationId: B, accessToken: token(B, { [B]: [ADMIN] }) },
      SECRET,
    );
    const tree = await wallet(query);
    expect((await renderTenantPage(tree)).labels).toEqual(['سازمان دوم']);
    expect(tree.key).toBe(`organization:${B}`);
    expect(propsOf(tree, WalletScreen).wallet).toMatchObject({
      kind: 'OK',
      data: { id: WALLET_B, organizationId: B, currency: 'IRR', availableBalanceMinor: '0' },
    });
    expect(sent.every(({ header, actedFor }) => header === B && actedFor === B)).toBe(true);
    const read = sent.find(({ path }) => path === '/v1/transactions');
    expect(read?.search ?? '').not.toContain(cursor);
    expect(read?.header).toBe(B);
  });
});

describe('a session that acts for no organization (addendum B)', () => {
  /** Pinned to none at sign-in; the account was made active in B since. */
  const none = (): WebSession =>
    signedInForA({
      organizationId: null,
      accessToken: token(B, { [B]: [ADMIN] }),
      accessTokenExpiresAt: now() + 900,
    });

  it.each([
    { organizationId: null, error: NoActingOrganization },
    { organizationId: A, error: UnresolvedSessionOrganization },
  ])(
    'refuses wallet reads and writes before fetch for pin $organizationId without authority',
    async ({ organizationId, error }) => {
      const session = { ...none(), organizationId };
      // Financial reads withhold all data. The write still reports the specific pin error.
      await expect(fetchWallet(session)).resolves.toStrictEqual({ kind: 'FORBIDDEN' });
      await expect(fetchHolds(session, WALLET_A)).resolves.toStrictEqual({ kind: 'FORBIDDEN' });
      await expect(fetchTransactions(session)).resolves.toStrictEqual({ kind: 'FORBIDDEN' });
      await expect(fetchPaymentProvider(session)).resolves.toStrictEqual({ kind: 'FORBIDDEN' });
      await expect(
        topUpWallet(session, WALLET_A, { amountMinor: TOP_UP_MINOR }, 'sub_invalid'),
      ).rejects.toThrow(error);
      expect(sent).toEqual([]);
    },
  );

  it('an action hidden from it by middleware answers NO_ORGANIZATION, nothing sent', async () => {
    // What `tenant-gate.ts` hands the action: no session, marked.
    jar.cookie = undefined;
    jar.state = 'no-organization';
    expect(await submit(WALLET_B, topUpForm('csrf-of-this-login', 'sub_x'))).toEqual({
      kind: 'REFUSED',
      reason: 'NO_ORGANIZATION',
    });
    expect(sent).toEqual([]);
  });

  it('its own pages still work: home reads the person’s record with no header, and says no organization', async () => {
    jar.cookie = sealSession(none(), SECRET);
    const { renderToStaticMarkup } = jest.requireActual(
      'react-dom/server',
    ) as typeof import('react-dom/server');
    const { html, labels } = await renderTenantPage(await HomePage());
    expect(labels).toEqual(['بدون سازمان فعال']);
    expect(purchasingLinks(html)).toEqual(new Set());
    expect(sent).toEqual([expect.objectContaining({ path: '/v1/users/me', header: null })]);
    expect(renderToStaticMarkup(await NoOrganizationPage())).toContain(NO_ORGANIZATION_TITLE);
  });
});
