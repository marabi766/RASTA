/** @jest-environment node */
import { fork, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import { format } from 'node:util';
import { expectNotDisclosed } from '@rasta/testing';
import { SignJWT } from 'jose';
import { renderToStaticMarkup } from 'react-dom/server';
import { credentialFetch } from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import * as serverEnv from '@/server/env';
import { callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import { procurementEnabled, rfqEnabled } from '@/server/rfq-capability';
import { LOGIN_ATTEMPT_COOKIE } from '@/server/login-attempt';
import type { TokenResponse } from '@/server/oidc';
import { SESSION_COOKIE, type WebSession } from '@/server/session';
import { tenantCredential } from '@/server/session-organization';
import { GET as login } from '@/app/auth/login/route';
import { GET as callback } from '@/app/auth/callback/route';
import LoginPage from '@/app/login/page';
import DiscoveryPage from '@/app/procurement/discovery/page';
import RfqPage from '@/app/procurement/discovery/[id]/page';

let mockSessionCookie: string | undefined;
// Each child gets only its synthetic deployment profile, never a host profile.
const enabled = { capabilities: { procurement: true, rfq: true } };
const disabled = { capabilities: { procurement: true, rfq: false } };
type Profile = typeof enabled;
let mockWebEnv: serverEnv.WebServerEnv;
jest.mock('@/server/env', () => ({
  ...jest.requireActual<typeof serverEnv>('@/server/env'),
  webServerEnv: () => mockWebEnv,
}));
jest.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === SESSION_COOKIE && mockSessionCookie ? { value: mockSessionCookie } : undefined,
  }),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
  useRouter: () => ({ refresh: jest.fn() }),
  redirect: (url: string) => {
    throw new Error(url);
  },
}));

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const header = { kid: 'fixture', alg: 'RS256' };
let exchange: { challenge: string; tokens: TokenResponse } | undefined;
const provider = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (
    req.method === 'GET' &&
    ['/certs', '/protocol/openid-connect/certs'].includes(req.url ?? '')
  ) {
    res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), ...header }] }));
    return;
  }
  if (req.method !== 'POST' || req.url !== '/protocol/openid-connect/token') {
    res.writeHead(404).end();
    return;
  }
  let body = '';
  req.setEncoding('utf8').on('data', (chunk: string) => {
    body += chunk;
  });
  req.on('end', () => {
    const form = new URLSearchParams(body);
    const verifier = form.get('code_verifier');
    const pending = exchange;
    exchange = undefined;
    if (
      !pending ||
      !verifier ||
      form.get('code') !== 'fixture' ||
      createHash('sha256').update(verifier).digest('base64url') !== pending.challenge
    ) {
      res.writeHead(400).end();
      return;
    }
    res.end(JSON.stringify(pending.tokens));
  });
});
const origin = 'http://localhost:3200';
let issuer: string;
let gateway: GatewayFixture;
let baseUrl: string;
let accessToken: string;
const subject = 'USR-APITEST-12345678';
// Both synthetic prices contain 987654321. Also reject disclosure of the line totals
// for the fixture's three units, even if a projection drops the unit price.
const prices = /۹۸۷[,٬]?۶۵۴[,٬]?۳۲۱|987[,٬]?654[,٬]?321/;
const totals = /(?:۲|۱۴)[,٬]?۹۶۲[,٬]?۹۶۲[,٬]?۹۶۳|(?:2|14)[,٬]?962[,٬]?962[,٬]?963/;
const secrets = new RegExp(
  [
    prices.source,
    totals.source,
    'sealed-marker|answer-marker|note-marker|unitPriceMinor|ciphertext',
  ].join('|'),
  'i',
);
const sealed = new RegExp(secrets.source + '|quotations', 'i');
const buyerOnly = /ORG-PRIVATE|invitedSupplierOrganizationIds|"cancelReason"/;
type Observation = {
  hop: 'gateway' | 'procurement';
  buyerRequest: boolean;
  url: string;
  status: number;
  body: string;
  headers: object;
};
type GatewayFixture = {
  child: ChildProcess;
  url: string;
  profileJson: string;
  responses: Observation[];
  arrivals: Record<Observation['hop'], number>;
};
let logs = '';

function signAccessToken(org: string): Promise<string> {
  return new SignJWT({
    org_id: org,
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
}
beforeAll(async () => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Issuer unavailable');
  issuer = 'http://127.0.0.1:' + address.port;
  accessToken = await signAccessToken('ORG-A');
  gateway = await startGateway(enabled);
  baseUrl = gateway.url;
  useWebProfile(gateway);
  expect(rfqEnabled()).toBe(true);
}, 30000);

function useWebProfile({ profileJson, url }: GatewayFixture): void {
  mockSessionCookie = undefined;
  process.env.RASTA_PROVINCE_PROFILE = profileJson;
  mockWebEnv = serverEnv.loadWebServerEnv({
    NODE_ENV: 'test',
    API_GATEWAY_URL: url,
    OIDC_ISSUER_URL: issuer,
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: origin,
    WEB_SESSION_SECRET: randomBytes(32).toString('hex'),
    RASTA_PROVINCE_PROFILE: profileJson,
  });
}

async function startGateway(profile: Profile): Promise<GatewayFixture> {
  const profileJson = JSON.stringify(profile);
  const child = fork('test/rfq-loopback.ts', [], {
    silent: true,
    cwd: resolve(process.cwd(), '../../services/procurement-service'),
    execArgv: ['-r', '@swc-node/register'],
    env: {
      NODE_ENV: 'test',
      PATH: process.env.PATH,
      OIDC_ISSUER_URL: issuer,
      RASTA_PROVINCE_PROFILE: profileJson,
    },
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding('utf8').on('data', (chunk: string) => {
      logs += chunk;
    });
  }
  const [url] = await Promise.race([
    once(child, 'message'),
    once(child, 'exit').then(() => {
      throw new Error('RFQ fixture exited during startup');
    }),
  ]);
  if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url))
    throw new Error('Expected loopback gateway');
  const fixture: GatewayFixture = {
    child,
    url,
    profileJson,
    responses: [],
    arrivals: { gateway: 0, procurement: 0 },
  };
  child.on('message', (message: Observation | Observation['hop'] | 'drained') => {
    if (message === 'drained') child.disconnect();
    else if (typeof message === 'string') fixture.arrivals[message]++;
    else fixture.responses.push(message);
  });
  return fixture;
}

async function stopGateway({ child }: GatewayFixture): Promise<void> {
  if (!child?.connected) throw new Error('RFQ fixture disconnected prematurely');
  const exit = once(child, 'exit');
  const drained = [child.stdout, child.stderr].map((stream) => stream && finished(stream));
  child.send('shutdown');
  expect(await exit).toEqual([0, null]);
  await Promise.all(drained);
}

afterAll(async () => {
  provider.close();
  if (!gateway) return; // Startup errors already fail beforeAll.
  await stopGateway(gateway);
  const observed = gateway.responses;
  checkPrivacy(observed);
  for (const hop of ['gateway', 'procurement'] as const) {
    const responses = observed.filter((entry) => entry.hop === hop);
    expect(gateway.arrivals[hop]).toBe(responses.length);
    const statuses = responses.map((entry) => entry.status);
    expect(statuses).toEqual(expect.arrayContaining([200, 403, 404, 409, 422]));
    const submissions = responses.filter(({ url }) => url.endsWith('/quotations/mine'));
    expect(submissions.map(({ status }) => status)).toEqual(
      expect.arrayContaining([400, 403, 404, 409, 422]),
    );
    if (hop === 'gateway') expect(statuses).toContain(401);
  }
  for (const service of ['api-gateway', 'procurement-service'])
    expect(logs.includes('"service":"' + service + '"')).toBe(true);
});

function checkPrivacy(observed: Observation[]): void {
  for (const { body, status, url, headers, buyerRequest } of observed) {
    expect(typeof body).toBe('string');
    // Error envelopes include the public quotation route as "path".
    // Check marker values everywhere and reject the collection key even on that route.
    expectNotDisclosed(body, status >= 400 ? [secrets, /"quotations"\s*:/i] : [sealed]);
    if (!buyerRequest) expectNotDisclosed(body, [buyerOnly]);
    if (status >= 400) expectNotDisclosed(body, [buyerOnly, /product-marker|AGG-1|کیفیت کالا/]);
    expectNotDisclosed(decodeURIComponent(url), [secrets]);
    expectNotDisclosed(JSON.stringify(headers), [secrets]);
  }
  expectNotDisclosed(logs, [secrets, /"quotations"\s*:/i]);
}

beforeEach(() => {
  for (const method of ['debug', 'info', 'log', 'warn', 'error'] as const) {
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs += format(...args) + '\n';
    });
  }
});
afterEach(() => {
  jest.restoreAllMocks();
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
function render(page: React.ReactNode): string {
  const html = renderToStaticMarkup(page);
  expectNotDisclosed(html, [sealed]);
  return html;
}
const detail = (query: Record<string, string> = {}) =>
  RfqPage({ params: Promise.resolve({ id: 'RFQ-1' }), searchParams: Promise.resolve(query) }).then(
    render,
  );
const list = (view: string, ctx: string) =>
  DiscoveryPage({ searchParams: Promise.resolve({ view, ctx }) }).then(render);

async function signIn(org: string, target: 'detail' | 'discovery' = 'detail'): Promise<WebSession> {
  mockSessionCookie = undefined;
  const path = target === 'detail' ? '/procurement/discovery/RFQ-1' : '/procurement/discovery';
  const query = { returnTo: '//other.test', note: 'sealed-marker' };
  const page =
    target === 'detail' ? detail(query) : DiscoveryPage({ searchParams: Promise.resolve(query) });
  const redirect: unknown = await page.catch((error: unknown) => error);
  if (!(redirect instanceof Error)) throw new Error('Expected login redirect');
  expectNotDisclosed(redirect.message, [sealed]);
  expect(redirect.message).toBe('/login?returnTo=' + encodeURIComponent(path));
  const params = new URL(redirect.message, origin).searchParams;
  const screen = render(
    await LoginPage({ searchParams: Promise.resolve(Object.fromEntries(params)) }),
  );
  const href = '/auth' + redirect.message;
  expect(screen).toContain('href="' + href + '"');
  const start = login(new Request(origin + href));
  const auth = new URL(start.headers.get('location') ?? '');
  expectNotDisclosed(decodeURIComponent(auth.href), [sealed]);
  expect(auth.origin).toBe(issuer);
  const challenge = auth.searchParams.get('code_challenge');
  const state = auth.searchParams.get('state');
  const nonce = auth.searchParams.get('nonce');
  if (!state || !nonce || !challenge) throw new Error('Incomplete authorization request');
  exchange = {
    challenge,
    tokens: {
      access_token: await signAccessToken(org),
      refresh_token: 'fixture-refresh',
      token_type: 'Bearer',
      expires_in: 300,
      id_token: await new SignJWT({ nonce })
        .setProtectedHeader(header)
        .setSubject(subject)
        .setIssuer(issuer)
        .setAudience('rasta-web')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey),
    },
  };
  const response = await callback(
    new Request(origin + '/auth/callback?code=fixture&state=' + encodeURIComponent(state), {
      headers: {
        cookie: LOGIN_ATTEMPT_COOKIE + '=' + start.cookies.get(LOGIN_ATTEMPT_COOKIE)?.value,
      },
    }),
  );
  expect(response.headers.get('location')).toBe(origin + path);
  mockSessionCookie = response.cookies.get(SESSION_COOKIE)?.value;
  const actor = await currentSession();
  if (!actor || actor.organizationId !== org)
    throw new Error('Session did not pin the expected organization');
  return actor;
}

async function read(
  organizationId: string,
  path: string,
  status: number,
  token = accessToken,
  url = baseUrl,
): Promise<string> {
  const response = await credentialFetch(url + '/v1/rfqs' + path, {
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
  const actor = await signIn(org);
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
  const invited = await signIn('ORG-B');
  const ctx = pageContext(invited);
  const query = { ctx, side: 'SUPPLIER' };
  expect(await detail(query)).toContain('product-marker');
  await signIn('ORG-C');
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

it('drops a saved buyer view when the new session represents an invited supplier', async () => {
  const ctx = pageContext(await signIn('ORG-A'));
  await signIn('ORG-B');
  const page = await detail({ side: 'BUYER', ctx });
  expect(page).toContain('product-marker');
  expect(page).toContain('view=supplier');
  expectNotDisclosed(page, [buyerOnly, /AGG-1/]);
});

it('does not carry a buyer grant or data into another buyer organization', async () => {
  const ctx = pageContext(await signIn('ORG-A'));
  await signIn('ORG-E');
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

const content = {
  unitPriceMinor: '987654321',
  answers: [{ criterionCode: 'QUALITY', answer: 'answer-marker' }],
  note: 'note-marker',
};

async function expectRefusal(
  request: Promise<unknown>,
  expected: { status: number; problem?: object },
): Promise<void> {
  const error: unknown = await request.catch((reason: unknown) => reason);
  if (!(error instanceof GatewayRequestError)) throw new Error('Expected gateway refusal');
  expectNotDisclosed(error.message, [secrets, buyerOnly]);
  expectNotDisclosed(JSON.stringify(error.problem), [
    sealed,
    buyerOnly,
    /product-marker|AGG-1|کیفیت کالا/,
  ]);
  expect(error.status).toBe(expected.status);
  if (expected.problem) expect(error.problem).toMatchObject(expected.problem);
}

function quotationRequest(
  url: string,
  org: string,
  method: 'PUT' | 'POST',
  id: string,
  idempotencyKey: string,
): Promise<unknown> {
  return callGatewayWrite({
    baseUrl: url,
    credential: tenantCredential(member(org)),
    method,
    path: '/v1/rfqs/' + id + '/quotations/mine' + (method === 'POST' ? '/withdraw' : ''),
    body: method === 'PUT' ? { expectedRevision: 2, content } : { expectedRevision: 2 },
    idempotencyKey,
  });
}

describe.each(['PUT', 'POST'] as const)('quotation %s', (method) => {
  it.each(['RFQ-1', 'RFQ-2', 'RFQ-3'])(
    'applies invitation before deadline and revision checks for %s',
    async (id) => {
      const idempotencyKey = randomUUID();
      const submit = (org: string) => quotationRequest(baseUrl, org, method, id, idempotencyKey);
      await expectRefusal(submit('ORG-A'), { status: 403 });
      await expectRefusal(submit('ORG-D'), { status: 403 });
      await expectRefusal(submit('ORG-C'), { status: 404 });
      const failure =
        id === 'RFQ-1'
          ? { status: 409, problem: { code: 'OPTIMISTIC_LOCK_FAILED' } }
          : { status: 422, problem: { details: [{ code: 'QUOTATION_WINDOW_CLOSED' }] } };
      await expectRefusal(submit('ORG-B'), failure);
      await expectRefusal(submit('ORG-B'), failure);
    },
  );
});

it.each([
  {
    reason: 'invalid revision',
    body: { expectedRevision: 0, content },
    expected: { status: 400, problem: { code: 'VALIDATION_FAILED' } },
  },
  {
    reason: 'total beyond signed bigint',
    body: { content: { ...content, unitPriceMinor: '4987654321000000000' } },
    expected: { status: 422, problem: { details: [{ code: 'QUOTATION_AMOUNT_OUT_OF_RANGE' }] } },
  },
])('keeps quotation content private on refusal for $reason', async ({ body, expected }) => {
  const submit = (org: string) =>
    callGatewayWrite({
      baseUrl,
      credential: tenantCredential(member(org)),
      method: 'PUT',
      path: '/v1/rfqs/RFQ-1/quotations/mine',
      body,
      idempotencyKey: randomUUID(),
    });
  // A domain error about quantity would give an uninvited caller a way to probe the RFQ.
  if (expected.status === 422) await expectRefusal(submit('ORG-C'), { status: 404 });
  await expectRefusal(submit('ORG-B'), expected);
});

// Issuance is an RFQ operation even though it lives under aggregations.
const buyerCommands = [
  {
    path: '/v1/aggregations/AGG-2/rfq',
    body: {
      expectedVersion: 1,
      procurementNature: 'INQUIRY',
      quotationClosingAt: '2026-12-21T08:00:00Z',
      criteria: [
        {
          code: 'QUALITY',
          label: 'کیفیت کالا',
          weightBp: 10_000,
          scoringMethod: 'MANUAL_SCORE',
          maxScore: 10,
        },
      ],
      invitedSupplierOrganizationIds: ['ORG-B'],
    },
  },
  { path: '/v1/rfqs/RFQ-1/close', body: {} },
  { path: '/v1/rfqs/RFQ-1/cancel', body: { expectedVersion: 2, reasonCode: 'BUYER_REQUEST' } },
];

function buyerRequest(
  url: string,
  { path, body }: (typeof buyerCommands)[number],
): Promise<unknown> {
  return callGatewayWrite({
    baseUrl: url,
    credential: tenantCredential(member('ORG-A')),
    method: 'POST',
    path,
    body,
    idempotencyKey: randomUUID(),
  });
}

it.each(buyerCommands)(
  'refuses POST $path for a buyer without the issuer role',
  async (command) => {
    await expectRefusal(buyerRequest(baseUrl, command), {
      status: 403,
      problem: { code: 'INSUFFICIENT_ROLE' },
    });
  },
);

describe('procurement enabled with RFQ disabled', () => {
  let restricted: GatewayFixture;
  const reads = [
    ['ORG-A', '?side=BUYER&limit=20'],
    ['ORG-B', '?side=SUPPLIER&limit=20'],
    ['ORG-C', '?side=SUPPLIER&limit=20'],
    ['ORG-A', '/RFQ-1'],
    ['ORG-E', '/RFQ-1'],
    ['ORG-B', '/RFQ-1'],
    ['ORG-C', '/RFQ-1'],
  ];
  const writes = ['PUT', 'POST'] as const;
  beforeAll(async () => {
    restricted = await startGateway(disabled);
    useWebProfile(restricted);
    expect(procurementEnabled()).toBe(true);
    expect(rfqEnabled()).toBe(false);
  }, 30000);

  afterAll(async () => {
    if (!restricted) return;
    useWebProfile(gateway);
    await stopGateway(restricted);
    checkPrivacy(restricted.responses);
    // Only the explicit HTTP probes below may reach the gateway.
    const probes = reads.length + writes.length + buyerCommands.length;
    expect(restricted.responses.filter(({ hop }) => hop === 'gateway').length).toBe(probes);
    // A downstream role denial can also return 403. Count both hops independently.
    expect(restricted.arrivals).toEqual({ gateway: probes, procurement: 0 });
  });

  it.each(['anonymous', 'ORG-A', 'ORG-B', 'ORG-C'])(
    'hides both RFQ tabs and direct details before requesting data as %s',
    async (org) => {
      mockSessionCookie = undefined;
      const ctx = org === 'anonymous' ? '' : pageContext(await signIn(org, 'discovery'));
      for (const view of ['buyer', 'supplier']) {
        await expect(list(view, ctx)).rejects.toThrow('NEXT_NOT_FOUND');
      }
      await expect(detail()).rejects.toThrow('NEXT_NOT_FOUND');
      if (ctx) await expect(detail({ ctx, side: 'SUPPLIER' })).rejects.toThrow('NEXT_NOT_FOUND');
    },
  );

  it.each(reads)('denies %s reading %s at the gateway', async (org, path) => {
    await read(org, path, 403, accessToken, restricted.url);
  });

  it.each(writes)('denies invited supplier %s before revision checks', async (method) => {
    await expectRefusal(quotationRequest(restricted.url, 'ORG-B', method, 'RFQ-1', randomUUID()), {
      status: 403,
    });
  });

  it.each(buyerCommands)('denies buyer POST $path', async (command) => {
    await expectRefusal(buyerRequest(restricted.url, command), { status: 403 });
  });
});
