/** @jest-environment node */
import { fork, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { expectNotDisclosed } from '@rasta/testing';
import { SignJWT } from 'jose';
import { renderToStaticMarkup } from 'react-dom/server';
import { credentialFetch } from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { tenantCredential } from '@/server/session-organization';
import DiscoveryPage from '@/app/procurement/discovery/page';
import RfqPage from '@/app/procurement/discovery/[id]/page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: jest.fn() }),
  redirect: (url: string) => {
    throw new Error(url);
  },
}));

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const header = { kid: 'fixture', alg: 'RS256' };
const jwks = createServer((_req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), ...header }] }));
});
let child: ChildProcess;
let baseUrl: string;
let accessToken: string;
const subject = 'USR-APITEST-12345678';
const session = jest.mocked(currentSession);
const sealed =
  /۹۸۷۶۵۴۳۲۱|sealed-marker|answer-marker|\b987654321\b|unitPriceMinor|ciphertext|quotations/i;
const buyerOnly = /ORG-PRIVATE|invitedSupplierOrganizationIds|"cancelReason"/;
beforeAll(async () => {
  jwks.listen(0, '127.0.0.1');
  await once(jwks, 'listening');
  const address = jwks.address();
  if (!address || typeof address === 'string') throw new Error('JWKS unavailable');
  const issuer = 'http://127.0.0.1:' + address.port;
  accessToken = await new SignJWT({
    org_id: 'ORG-A',
    org_ids: ['ORG-A', 'ORG-B', 'ORG-C', 'ORG-D', 'ORG-E'],
    org_roles: [
      'ORG-A:PROCUREMENT_USER',
      'ORG-B:SUPPLIER',
      'ORG-C:SUPPLIER',
      'ORG-D:FLEET_MANAGER',
      'ORG-E:PROCUREMENT_USER',
    ],
    rasta_uid: subject,
  })
    .setProtectedHeader(header)
    .setSubject(subject)
    .setIssuer(issuer)
    .setAudience('rasta-api')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
  child = fork('test/rfq-loopback.ts', [], {
    cwd: resolve(process.cwd(), '../../services/procurement-service'),
    execArgv: ['-r', '@swc-node/register'],
    env: { NODE_ENV: 'test', PATH: process.env.PATH, OIDC_ISSUER_URL: issuer },
  });
  const [url] = await Promise.race([
    once(child, 'message'),
    once(child, 'exit').then(() => {
      throw new Error('RFQ fixture exited during startup');
    }),
  ]);
  if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url))
    throw new Error('Expected loopback gateway');
  baseUrl = url;
  Object.assign(process.env, {
    API_GATEWAY_URL: baseUrl,
    OIDC_ISSUER_URL: issuer,
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: randomBytes(32).toString('hex'),
  });
}, 30000);
afterAll(async () => {
  jwks.close();
  if (child?.connected) {
    const exit = once(child, 'exit');
    child.disconnect();
    expect(await exit).toEqual([0, null]);
  }
});

function member(organizationId: string): WebSession {
  return {
    subject,
    username: 'test',
    organizationId,
    accessToken,
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 300,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: Math.floor(Date.now() / 1000),
  };
}
const detail = (query: Record<string, string> = {}) =>
  RfqPage({ params: Promise.resolve({ id: 'RFQ-1' }), searchParams: Promise.resolve(query) }).then(
    renderToStaticMarkup,
  );
const list = (view: string, ctx: string) =>
  DiscoveryPage({ searchParams: Promise.resolve({ view, ctx }) }).then(renderToStaticMarkup);

async function read(
  organizationId: string,
  path: string,
  status: number,
  token = accessToken,
): Promise<string> {
  const response = await credentialFetch(baseUrl + '/v1/rfqs' + path, {
    method: 'GET',
    signal: AbortSignal.timeout(5000),
    headers: {
      'x-organization-id': organizationId,
      ...(token ? { authorization: 'Bearer ' + token } : {}),
    },
  });
  const body = await response.text();
  expect(response.status).toBe(status);
  if (status >= 400) expectNotDisclosed(body, [buyerOnly, /product-marker|AGG-1|کیفیت کالا/]);
  expectNotDisclosed(body, [sealed]);
  return body;
}

it.each([
  ['ORG-A', 'buyer'],
  ['ORG-B', 'supplier'],
])('opens the bare ID after login and lists the RFQ as %s', async (org, view) => {
  session.mockResolvedValueOnce(null);
  await expect(detail({ returnTo: '//other.test', note: 'private' })).rejects.toThrow(
    '/login?returnTo=' + encodeURIComponent('/procurement/discovery/RFQ-1'),
  );
  const actor = member(org);
  session.mockResolvedValue(actor);
  const html = await detail();
  expect(html).toContain('کیفیت کالا');
  expect(html).toContain('view=' + view);
  const raw = await read(org, '/RFQ-1', 200);
  const rawList = await read(org, '?side=' + view.toUpperCase() + '&limit=20', 200);
  const listing = await list(view, pageContext(actor));
  if (view === 'supplier') expect(html + listing).not.toContain('AGG-1');
  for (const projection of [html, listing, raw, rawList]) {
    expect(projection).toContain('product-marker');
    expectNotDisclosed(projection, [sealed]);
    if (view === 'supplier') expect(projection).not.toMatch(buyerOnly);
  }
  if (view === 'buyer') {
    expect(raw).toContain('ORG-PRIVATE');
    expect(html).toContain('AGG-1');
    expect(html).not.toContain('ORG-PRIVATE');
  }
});

it('rechecks a saved invitation under the switched organization and conceals existence', async () => {
  const invited = member('ORG-B');
  const ctx = pageContext(invited);
  const query = { ctx, side: 'SUPPLIER' };
  session.mockResolvedValueOnce(invited);
  expect(await detail(query)).toContain('product-marker');
  session.mockResolvedValue(member('ORG-C'));
  for (const page of [await detail(query), await detail()]) {
    expect(page).toContain('استعلام یافت نشد');
    expect(page).not.toMatch(/product-marker|AGG-1|کیفیت کالا/);
    expectNotDisclosed(page, [sealed]);
  }
  expect(await list('supplier', ctx)).not.toContain('product-marker');
  for (const path of ['/RFQ-1', '/RFQ-missing', '?side=SUPPLIER&limit=20']) {
    const body = await read('ORG-C', path, path.startsWith('?') ? 200 : 404);
    if (path.startsWith('?'))
      expect(JSON.parse(body)).toMatchObject({ items: [], nextCursor: null });
    expect(body).not.toMatch(/product-marker|AGG-1|کیفیت کالا/);
  }
});

it('does not carry a buyer grant or data into another buyer organization', async () => {
  const ctx = pageContext(member('ORG-A'));
  session.mockResolvedValue(member('ORG-E'));
  expect(await detail({ side: 'BUYER', ctx })).toContain('استعلام یافت نشد');
  const body = await read('ORG-E', '?side=BUYER&limit=20', 200);
  expect(JSON.parse(body)).toMatchObject({ items: [], nextCursor: null });
  await read('ORG-E', '/RFQ-1', 404);
});

it('refuses missing and invalid credentials, foreign membership and the wrong role', async () => {
  await read('ORG-B', '/RFQ-1', 401, '');
  await read('ORG-B', '/RFQ-1', 401, accessToken + 'bad');
  await read('ORG-PRIVATE', '/RFQ-1', 403);
  await read('ORG-D', '/RFQ-1', 404);
  await read('ORG-D', '?side=SUPPLIER&limit=20', 403);
});

it.each(['RFQ-1', 'RFQ-2', 'RFQ-3'])(
  'applies invitation before deadline and revision checks for %s',
  async (id) => {
    const idempotencyKey = randomUUID();
    const withdraw = (org: string) =>
      callGatewayWrite({
        baseUrl,
        credential: tenantCredential(member(org)),
        method: 'POST',
        path: '/v1/rfqs/' + id + '/quotations/mine/withdraw',
        body: { expectedRevision: 2 },
        idempotencyKey,
      });
    async function expectRefusal(org: string, expected: object): Promise<void> {
      const error: unknown = await withdraw(org).catch((reason: unknown) => reason);
      if (!(error instanceof GatewayRequestError)) throw new Error('Expected gateway refusal');
      expect(error).toMatchObject(expected);
      expectNotDisclosed(JSON.stringify(error.problem), [
        sealed,
        buyerOnly,
        /product-marker|AGG-1|کیفیت کالا/,
      ]);
    }
    await expectRefusal('ORG-D', { status: 403 });
    await expectRefusal('ORG-C', { status: 404 });
    const failure =
      id === 'RFQ-1'
        ? { status: 409, problem: { code: 'OPTIMISTIC_LOCK_FAILED' } }
        : { status: 422, problem: { details: [{ code: 'QUOTATION_WINDOW_CLOSED' }] } };
    await expectRefusal('ORG-B', failure);
    await expectRefusal('ORG-B', failure);
  },
);
