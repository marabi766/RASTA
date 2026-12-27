import { randomBytes } from 'node:crypto';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { ExpressAdapter } from '@nestjs/platform-express';
import { parseProvinceProfile, type ProvinceProfile } from '@rasta/config';
import {
  AllExceptionsFilter,
  InternalTokenService,
  RastaError,
  runWithContext,
  type RequestContext,
} from '@rasta/nest-common';
import { testGatewaySource, testProfile } from '../../test/province';
import { GatewayController } from '../proxy/gateway.controller';
import { ProxyService, READINESS_PATH, type ProxyOptions } from '../proxy/proxy.service';
import type { RateLimiter, RateLimitRule } from '../proxy/rate-limiter';
import type { GatewayEnv } from '../config/env';
import type { ServiceUrls } from '../config/routes';
import { loadGatewayEnv } from '../config/env';
import { applyTrustProxy, trustProxySetting } from './trust-proxy';
import { assertCanonicalPath } from './canonical-path';
import { corsOptions } from './cors';
import { RevocationGate } from '../revocation/revocation-gate';

/**
 * L1-03, L1-04 and L1-06, over real HTTP.
 *
 * The defects all live at a seam between two components that are each
 * correct alone — Express and the gateway's key choice, the gateway's route
 * choice and `fetch`'s URL parser, an upstream's error page and the gateway's
 * reflection of it — so they are exercised the way they occur: a real Express
 * app runs the real `GatewayController` and `ProxyService`, which forward with
 * the real `fetch` to a real upstream server that records what reached it.
 * Only the rate limiter's store is replaced, by one that records the key.
 */

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const PLATFORM_ENV = {
  GATEWAY_RATE_LIMIT_MAX: 300,
  GATEWAY_RATE_LIMIT_WINDOW_MS: 60_000,
  GATEWAY_TENANT_RATE_LIMIT_MAX: 3000,
  GATEWAY_ANON_RATE_LIMIT_MAX: 60,
} as unknown as GatewayEnv;

interface Upstream {
  url: string;
  received: string[];
  respond: (res: ServerResponse, req: IncomingMessage) => void;
  close: () => Promise<void>;
}

async function startUpstream(): Promise<Upstream> {
  const upstream: Partial<Upstream> = {
    received: [],
    respond: (res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
  };
  const server: Server = createServer((req, res) => {
    upstream.received!.push(req.url ?? '');
    upstream.respond!(res, req);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  upstream.url = `http://127.0.0.1:${port}`;
  upstream.close = () => new Promise((resolve) => server.close(() => resolve()));
  return upstream as Upstream;
}

function recordingLimiter() {
  const keys: Array<{ scope: string; identifier: string; rule: RateLimitRule }> = [];
  const limiter = {
    consume: async (scope: string, identifier: string, rule: RateLimitRule) => {
      keys.push({ scope, identifier, rule });
      return { allowed: true, limit: rule.limit, remaining: 1, resetAt: 0, retryAfterSeconds: 0 };
    },
  } as unknown as RateLimiter;
  return { limiter, keys };
}

function proxyTo(
  upstream: Upstream,
  options: ProxyOptions = { timeoutMs: 2000, failureThreshold: 100, resetAfterMs: 1000 },
): ProxyService {
  const every = [
    'IDENTITY',
    'ORGANIZATION',
    'ASSET',
    'FLEET',
    'MAINTENANCE',
    'MARKETPLACE',
    'PROCUREMENT',
    'SUPPLIER',
    'INVENTORY',
    'CONSTRUCTION',
    'CONTRACT',
    'ECONOMIC',
    'NOTIFICATION',
    'DOCUMENT',
    'AUDIT',
    'ANALYTICS',
  ];
  const urls = Object.fromEntries(
    every.map((name) => [`${name}_SERVICE_URL`, upstream.url]),
  ) as unknown as ServiceUrls;
  return new ProxyService(
    urls,
    new InternalTokenService(randomBytes(32).toString('hex'), 'rasta-internal', 300),
    options,
  );
}

const userContext: RequestContext = {
  correlationId: 'req-sample-correlation',
  requestId: 'req-sample-request',
  organizationId: 'ORG-SAMPLE',
  userId: 'USR-SAMPLE',
  roles: ['ORGANIZATION_ADMIN'],
  organizationIds: [],
  authType: 'USER',
  startedAt: 0,
};

const anonymousContext: RequestContext = {
  correlationId: 'req-sample-correlation',
  requestId: 'req-sample-request',
  roles: [],
  organizationIds: [],
  authType: 'ANONYMOUS',
  startedAt: 0,
};

/**
 * A real Express app running the real controller. Errors are written the way
 * the platform filter writes them — code and status — which is all these
 * tests assert on.
 */
async function startGateway(options: {
  upstream: Upstream;
  context: RequestContext;
  profile?: ProvinceProfile;
  trustedProxies?: string[];
  /** Applies the gateway's CORS policy for these origins, as main.ts does. */
  corsOrigins?: string[];
}) {
  const { limiter, keys } = recordingLimiter();
  const controller = new GatewayController(
    proxyTo(options.upstream),
    limiter,
    PLATFORM_ENV,
    RevocationGate.off(),
    options.profile ?? testProfile,
  );

  const adapter = new ExpressAdapter();
  if (options.corsOrigins) adapter.enableCors(corsOptions(options.corsOrigins));
  const app = adapter.getInstance();
  applyTrustProxy(app, options.trustedProxies ?? []);
  app.all(/^\/v1\/.*/, (req: never, res: never) => {
    runWithContext(options.context, () => controller.handle(req, res)).catch((error: unknown) => {
      const response = res as unknown as {
        status: (n: number) => { json: (b: unknown) => void };
      };
      if (error instanceof RastaError) {
        response.status(error.status).json({ code: error.code, message: error.message });
      } else {
        response.status(500).json({ code: 'UNEXPECTED' });
      }
    });
  });

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  /** Sends the path exactly as written — no client-side normalisation. */
  const send = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
    new Promise<{ status: number; body: string; headers: Record<string, unknown> }>(
      (resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
        });
        req.on('error', reject);
        req.end();
      },
    );

  return {
    send,
    keys,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('RFQ approval inbox at the gateway', () => {
  const inbox = '/v1/purchase-order-approvals';
  const approvalId = 'POA_' + '1'.repeat(26);
  const detail = `${inbox}/${approvalId}`;
  const cursor = `${inbox}?approvalId=${approvalId}&organizationId=ORG-BUYER`;
  const authority: RequestContext = {
    ...userContext,
    organizationId: 'ORG-A',
    organizationIds: ['ORG-A'],
    roles: ['UNION_ADMIN'],
  };
  const item = {
    approvalId,
    currentStepOrder: 1,
    terms: {
      organizationId: 'ORG-BUYER',
      supplierOrganizationId: 'ORG-SUPPLIER',
      rfqId: 'RFQ_' + '2'.repeat(26),
      quotationId: 'QOT_' + '3'.repeat(26),
      rfqVersion: 1,
      revision: 1,
      quantity: 1,
      unitPriceMinor: '9007199254740993',
      amountMinor: '9007199254740993',
      rank: 1,
      tied: false,
      matrixDigest: 'a'.repeat(64),
      justification: null,
    },
  };
  const notFound = {
    code: 'NOT_FOUND',
    message: 'Approval not found',
    correlationId: authority.correlationId,
    timestamp: new Date(0).toISOString(),
  };
  let upstream: Upstream;
  let authorization: string;
  let identities: Array<Record<string, unknown>>;
  beforeEach(async () => {
    upstream = await startUpstream();
    authorization = `Bearer ${randomBytes(16).toString('hex')}`;
    identities = [];
    upstream.respond = (res, req) => {
      const tenant = req.headers['x-organization-id'];
      identities.push({
        method: req.method,
        callerTokenForwarded: req.headers.authorization === authorization,
        tenant,
        user: req.headers['x-user-id'],
        roles: req.headers['x-user-roles'],
      });
      // Simulate the owner's visibility decision for the same approval in both tenants.
      const visible = tenant === authority.organizationId;
      const missing = req.url === detail && !visible;
      res.writeHead(missing ? 404 : 200, {
        'content-type': 'application/json',
        'cache-control': 'private, no-store',
      });
      const page = { items: visible ? [item] : [], nextCursor: null };
      res.end(JSON.stringify(missing ? notFound : req.url === detail ? item : page));
    };
  });
  afterEach(async () => upstream.close());

  it('forwards both private reads with the verified authority, independent of the buyer cursor', async () => {
    const gateway = await startGateway({ upstream, context: authority });
    try {
      for (const path of [inbox, cursor, detail]) {
        const result = await gateway.send(path, {
          authorization,
          'x-organization-id': 'ORG-B',
          'x-user-id': 'USR-OTHER',
          'x-user-roles': 'SUPPLIER',
        });
        expect(result.status).toBe(200);
        expect(result.headers['cache-control']).toBe('private, no-store');
        expect(JSON.parse(result.body)).toEqual(
          path === detail ? item : { items: [item], nextCursor: null },
        );
      }
      expect(upstream.received).toEqual([inbox, cursor, detail]);
      for (const identity of identities) {
        expect(identity).toEqual({
          method: 'GET',
          callerTokenForwarded: true,
          tenant: 'ORG-A',
          user: authority.userId,
          roles: 'UNION_ADMIN',
        });
      }
    } finally {
      await gateway.close();
    }
  });

  it('preserves the owner’s empty list and 404 for a different tenant claiming the authority header', async () => {
    const gateway = await startGateway({
      upstream,
      context: { ...authority, organizationId: 'ORG-B', organizationIds: ['ORG-B'] },
    });
    try {
      const forged = { authorization, 'x-organization-id': 'ORG-A' };
      const list = await gateway.send(cursor, forged);
      expect(list.status).toBe(200);
      expect(JSON.parse(list.body)).toEqual({ items: [], nextCursor: null });
      const result = await gateway.send(detail, forged);
      expect(result.status).toBe(404);
      expect(JSON.parse(result.body)).toMatchObject({ code: notFound.code });
      expect(result.body).not.toContain(item.terms.amountMinor);
      expect(upstream.received).toEqual([cursor, detail]);
      expect(identities).toHaveLength(2);
      for (const identity of identities) {
        expect(identity).toMatchObject({ tenant: 'ORG-B', callerTokenForwarded: true });
      }
    } finally {
      await gateway.close();
    }
  });

  it.each([['procurement'], ['parts']])(
    'denies both reads with only %s enabled',
    async (module) => {
      const profile = parseProvinceProfile({ provinceId: 'test', modules: [module] });
      const gateway = await startGateway({ upstream, context: authority, profile });
      try {
        for (const path of [inbox, detail]) expect((await gateway.send(path)).status).toBe(403);
        expect(upstream.received).toEqual([]);
      } finally {
        await gateway.close();
      }
    },
  );

  it('requires authentication for both reads', async () => {
    const gateway = await startGateway({ upstream, context: anonymousContext });
    try {
      for (const path of [inbox, detail]) expect((await gateway.send(path)).status).toBe(401);
      expect(upstream.received).toEqual([]);
    } finally {
      await gateway.close();
    }
  });

  it('does not expose writes or additional operations even with an idempotency key', async () => {
    const gateway = await startGateway({ upstream, context: authority });
    try {
      const headers = { 'idempotency-key': randomBytes(16).toString('hex') };
      expect((await gateway.send(`${detail}/decision`, {}, 'POST')).status).toBe(404);
      for (const [method, path] of [
        ['POST', inbox],
        ['POST', detail],
        ['PUT', detail],
        ['PATCH', detail],
        ['DELETE', detail],
        ['POST', `${detail}/observation`],
        ['POST', `${detail}/decision`],
        ['POST', `${detail}/decision/receipt`],
        ['GET', `${detail}/decision`],
        ['GET', `${detail}%2Fdecision`],
      ] as const) {
        expect((await gateway.send(path, headers, method)).status).toBe(404);
      }
      expect(upstream.received).toEqual([]);
    } finally {
      await gateway.close();
    }
  });
});

// ---------------------------------------------------------------------------
// L1-04 — dot-segments
// ---------------------------------------------------------------------------

describe('L1-04: a dot-segment path is refused before the route is chosen', () => {
  let upstream: Upstream;
  beforeEach(async () => (upstream = await startUpstream()));
  afterEach(async () => upstream.close());

  it.each([
    '/v1/users/../audit-corrections',
    '/v1/users/%2e%2e/audit-corrections',
    '/v1/users/%2E%2e/audit-corrections',
    '/v1/users/.%2e/audit-corrections',
    '/v1/users/%2e./audit-corrections',
    '/v1/users/..%5caudit-corrections',
    '/v1/users/x/../../audit-corrections',
  ])('%s never reaches a service', async (path) => {
    const gateway = await startGateway({ upstream, context: userContext });
    try {
      const response = await gateway.send(path, {}, 'POST');

      expect(response.status).toBe(400);
      expect(JSON.parse(response.body)).toMatchObject({ code: 'VALIDATION_FAILED' });
      // Nothing forwarded and nothing charged to the `users` budget.
      expect(upstream.received).toEqual([]);
      expect(gateway.keys).toEqual([]);
    } finally {
      await gateway.close();
    }
  });

  it('the premise: without the check, fetch delivers it to a different route', async () => {
    // What the gateway used to do, reproduced with the same forwarder: the
    // route was `users`, the upstream saw `audit-corrections`.
    await runWithContext(userContext, () =>
      proxyTo(upstream).forward({
        service: 'identity',
        method: 'GET',
        path: '/v1/users/../audit-corrections',
        query: '',
        headers: {},
        body: undefined,
      }),
    );
    expect(upstream.received).toEqual(['/v1/audit-corrections']);
  });

  it.each(['/v1/assets/AST-1#/status', '/v1/users/me?expand=roles#x'])(
    'refuses %s: a literal # routes on one path and forwards another',
    async (target) => {
      const gateway = await startGateway({ upstream, context: userContext });
      try {
        const response = await gateway.send(target, {}, 'POST');

        expect(response.status).toBe(400);
        expect(JSON.parse(response.body)).toMatchObject({ code: 'VALIDATION_FAILED' });
        expect(upstream.received).toEqual([]);
        expect(gateway.keys).toEqual([]);
      } finally {
        await gateway.close();
      }
    },
  );

  it('the # premise: fetch drops what follows it', () => {
    expect(new URL('http://up/v1/assets/AST-1#/status').pathname).toBe('/v1/assets/AST-1');
  });

  it('a canonical path is forwarded unchanged and charged to its own route', async () => {
    const gateway = await startGateway({ upstream, context: userContext });
    try {
      const response = await gateway.send('/v1/users/me?expand=roles');

      expect(response.status).toBe(200);
      expect(upstream.received).toEqual(['/v1/users/me?expand=roles']);
      expect(gateway.keys[0]?.scope).toBe('user:users');
    } finally {
      await gateway.close();
    }
  });

  it.each([
    '/v1/documents/report.v2.pdf',
    '/v1/documents/...',
    '/v1/organizations/ORG-DEH-0001',
    '/v1/products/a..b',
    '/v1/documents/%2e%2e%2e',
  ])('does not refuse %s, which no URL parser rewrites', (path) => {
    expect(() => assertCanonicalPath(path)).not.toThrow();
    expect(new URL(`http://up${path}`).pathname).toBe(path);
  });
});

// ---------------------------------------------------------------------------
// L1-03 — the anonymous rate-limit key
// ---------------------------------------------------------------------------

describe('L1-03: anonymous rate limits key on the client, not the ingress', () => {
  let upstream: Upstream;
  beforeEach(async () => (upstream = await startUpstream()));
  afterEach(async () => upstream.close());

  const anonymousKeyFor = async (trustedProxies: string[], forwardedFor?: string) => {
    const gateway = await startGateway({ upstream, context: anonymousContext, trustedProxies });
    try {
      await gateway.send(
        '/v1/registration-requests',
        forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
        'POST',
      );
      const key = gateway.keys.find(
        (entry) => entry.scope === 'ip:registration-requests:collection-post',
      );
      if (!key) throw new Error('no anonymous budget was consumed');
      return key.identifier;
    } finally {
      await gateway.close();
    }
  };

  it('by default trusts no hop: a forwarded address from anyone is ignored', async () => {
    // Unchanged default — and the reason it stays the default: without a
    // named proxy, the header is just something the client wrote.
    expect(await anonymousKeyFor([], '203.0.113.9')).toBe('127.0.0.1');
  });

  it('behind a named ingress, keys on the client the ingress saw', async () => {
    // The socket peer here is 127.0.0.1 — the stand-in for the ingress.
    expect(await anonymousKeyFor(['127.0.0.1'], '203.0.113.9')).toBe('203.0.113.9');
    expect(await anonymousKeyFor(['loopback'], '203.0.113.9')).toBe('203.0.113.9');
  });

  it('ignores an address the client prepended to spoof another bucket', async () => {
    // The ingress appends the address it saw; whatever the client sent sits
    // to its left and is never reached.
    expect(await anonymousKeyFor(['127.0.0.1'], '198.51.100.7, 203.0.113.9')).toBe('203.0.113.9');
  });

  it('keeps the socket peer when the trusted list does not cover it', async () => {
    // A request that reached the gateway around the ingress cannot choose
    // its own key by sending the header.
    expect(await anonymousKeyFor(['10.0.0.0/8'], '203.0.113.9')).toBe('127.0.0.1');
  });

  it('never configures Express to trust every hop', () => {
    expect(trustProxySetting([])).toBe(false);
    expect(trustProxySetting(['10.0.0.0/8', 'loopback'])).toEqual(['10.0.0.0/8', 'loopback']);
  });
});

describe('GATEWAY_TRUSTED_PROXIES', () => {
  const base = testGatewaySource();
  const load = (value?: string) =>
    loadGatewayEnv({ ...base, ...(value === undefined ? {} : { GATEWAY_TRUSTED_PROXIES: value }) })
      .GATEWAY_TRUSTED_PROXIES;

  it('defaults to trusting nobody', () => {
    expect(load()).toEqual([]);
  });

  it('reads addresses, ranges and named ranges, trimming whitespace', () => {
    expect(load(' 10.0.0.0/8 , fd00::/8,192.168.1.5, loopback ')).toEqual([
      '10.0.0.0/8',
      'fd00::/8',
      '192.168.1.5',
      'loopback',
    ]);
  });

  it.each([
    'true',
    '*',
    '1',
    '2',
    '0.0.0.0/0',
    '::/0',
    '10.0.0.0/8, 0.0.0.0/0',
    '0.0.0.0/33',
    '10.0.0.0/8/1',
    'ingress.local',
    'fe80::/129',
  ])('refuses %p at start-up', (value) => {
    // `true` and a hop count are Express-valid and exactly the spoofable
    // settings; a hostname is not an address and would never match.
    expect(() => load(value)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// L1-06 — an upstream's raw 5xx body
// ---------------------------------------------------------------------------

describe('L1-06: a non-platform 5xx body is replaced, never reflected', () => {
  let upstream: Upstream;
  beforeEach(async () => (upstream = await startUpstream()));
  afterEach(async () => upstream.close());

  const LEAK = 'Error: connect ECONNREFUSED at /srv/app/node_modules/pg/lib/client.js:132';

  it.each([
    ['an HTML error page', 'text/html', `<html><body><pre>${LEAK}</pre></body></html>`],
    ['a plain-text stack trace', 'text/plain', LEAK],
    ['JSON that is not the platform envelope', 'application/json', JSON.stringify({ stack: LEAK })],
    ['an empty body', 'text/plain', ''],
  ])('%s becomes the platform error', async (_label, contentType, body) => {
    upstream.respond = (res) => {
      res.writeHead(500, { 'content-type': contentType });
      res.end(body);
    };
    const gateway = await startGateway({ upstream, context: userContext });
    try {
      const response = await gateway.send('/v1/users/me');

      expect(response.status).toBe(503);
      expect(JSON.parse(response.body)).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
      expect(response.body).not.toContain('ECONNREFUSED');
      expect(response.body).not.toContain('node_modules');
      expect(String(response.headers['content-type'])).toMatch(/application\/json/);
    } finally {
      await gateway.close();
    }
  });

  it('counts a malformed 5xx toward the circuit breaker exactly once', async () => {
    // Decided once the body is in, like every other >= 500; the malformed
    // branch must neither skip that nor add a second failure for one response.
    upstream.respond = (res) => {
      res.writeHead(502, { 'content-type': 'text/html' });
      res.end('<html>bad gateway</html>');
    };
    const proxy = proxyTo(upstream);
    const forward = () =>
      runWithContext(userContext, () =>
        proxy.forward({
          service: 'identity',
          method: 'GET',
          path: '/v1/users/me',
          query: '',
          headers: {},
          body: undefined,
        }),
      );

    await expect(forward()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(proxy.circuitStates().identity).toEqual({ failures: 1, open: false, state: 'CLOSED' });

    await expect(forward()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(proxy.circuitStates().identity).toEqual({ failures: 2, open: false, state: 'CLOSED' });
  });

  it('forwards only the allow-listed fields of a valid envelope', async () => {
    // Review finding: the schema accepting the body was only a yes/no, and the
    // original object — `stack` and all — was what went out.
    const envelope = {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
      details: [{ path: 'x', message: 'y', code: 'z', internalNote: 'db-host-sample' }],
      correlationId: 'req-sample-correlation',
      traceId: 'trace-sample',
      timestamp: new Date(0).toISOString(),
      path: '/v1/users/me',
    };
    upstream.respond = (res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...envelope, stack: LEAK, internalHost: 'db-host-sample' }));
    };
    const gateway = await startGateway({ upstream, context: userContext });
    try {
      const response = await gateway.send('/v1/users/me');

      expect(response.status).toBe(500);
      expect(JSON.parse(response.body)).toEqual({
        ...envelope,
        details: [{ path: 'x', message: 'y', code: 'z' }],
      });
      expect(response.body).not.toContain('ECONNREFUSED');
      expect(response.body).not.toContain('db-host-sample');
      expect(response.body).not.toContain('stack');
    } finally {
      await gateway.close();
    }
  });

  it('counts a 5xx whose body is cut off exactly once', async () => {
    // Review finding: the status check counted it, then the failed body read
    // landed in the generic catch and counted it again.
    upstream.respond = (res) => {
      res.writeHead(500, { 'content-type': 'application/json', 'content-length': '500' });
      res.write('{"code":"INTERNAL_ERROR","mess');
      setTimeout(() => res.socket?.destroy(), 20);
    };
    const proxy = proxyTo(upstream);
    const forward = () =>
      runWithContext(userContext, () =>
        proxy.forward({
          service: 'identity',
          method: 'GET',
          path: '/v1/users/me',
          query: '',
          headers: {},
          body: undefined,
        }),
      );

    await expect(forward()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(proxy.circuitStates().identity).toEqual({ failures: 1, open: false, state: 'CLOSED' });
  });

  it('passes a platform error envelope through unchanged', async () => {
    const envelope = {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
      correlationId: 'req-sample-correlation',
      timestamp: new Date(0).toISOString(),
    };
    upstream.respond = (res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify(envelope));
    };
    const gateway = await startGateway({ upstream, context: userContext });
    try {
      const response = await gateway.send('/v1/users/me');

      expect(response.status).toBe(500);
      expect(JSON.parse(response.body)).toEqual(envelope);
    } finally {
      await gateway.close();
    }
  });

  it('never labels a reflected body with the upstream content type', async () => {
    // Below 500 a non-envelope body is replaced by a fixed envelope (#259), and
    // it goes out as JSON — a `text/html` label is how it would be rendered.
    upstream.respond = (res) => {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<p>Cannot GET</p>');
    };
    const gateway = await startGateway({ upstream, context: userContext });
    try {
      const response = await gateway.send('/v1/users/nobody');

      expect(response.status).toBe(404);
      expect(String(response.headers['content-type'])).toMatch(/^application\/json/);
    } finally {
      await gateway.close();
    }
  });
});

// ---------------------------------------------------------------------------
// docs/06 § 6.8 — Retry-After on a key still in flight
// ---------------------------------------------------------------------------

describe('Retry-After from the owning service reaches the caller', () => {
  let upstream: Upstream;
  beforeEach(async () => (upstream = await startUpstream()));
  afterEach(async () => upstream.close());

  const origin = 'https://app.sample.test';
  const envelope = {
    code: 'CONFLICT',
    message: 'This request is already being processed; retry shortly',
    correlationId: 'req-sample-correlation',
    timestamp: new Date(0).toISOString(),
  };

  /**
   * What a service with its own CORS policy sends: a wildcard origin and an
   * expose list without `retry-after`. None of it is the gateway's to repeat.
   */
  const SERVICE_CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-credentials': 'false',
    'access-control-expose-headers': 'x-correlation-id',
    'access-control-max-age': '5',
  };

  it('forwards it with the in-flight 409, and exposes it to an allowed origin', async () => {
    // The service answers a key still in flight with `409 CONFLICT` and
    // `Retry-After`. Forwarding is not enough for a browser: a header off the
    // CORS expose list arrives but the calling script cannot read it, so the
    // client told to wait could not learn for how long. The service's own
    // CORS headers used to overwrite the gateway's (review of #141).
    upstream.respond = (res) => {
      res.writeHead(409, {
        'content-type': 'application/json',
        'retry-after': '1',
        ...SERVICE_CORS,
      });
      res.end(JSON.stringify(envelope));
    };
    const gateway = await startGateway({ upstream, context: userContext, corsOrigins: [origin] });
    try {
      const response = await gateway.send(
        '/v1/orders',
        { origin, 'idempotency-key': 'sample-key-0001' },
        'POST',
      );

      expect(response.status).toBe(409);
      expect(JSON.parse(response.body)).toEqual(envelope);
      expect(response.headers['retry-after']).toBe('1');
      // Every Access-Control-* value is the gateway's policy, none the service's.
      expect(response.headers['access-control-allow-origin']).toBe(origin);
      expect(response.headers['access-control-allow-credentials']).toBe('true');
      expect(String(response.headers['access-control-expose-headers']).split(',')).toEqual(
        corsOptions([origin]).exposedHeaders,
      );
      expect(String(response.headers['access-control-expose-headers']).split(',')).toContain(
        'retry-after',
      );
    } finally {
      await gateway.close();
    }
  });

  it('answers a browser’s preflight for a keyed command with its replay deadline (PR-844 r1 F2)', async () => {
    const gateway = await startGateway({ upstream, context: userContext, corsOrigins: [origin] });
    try {
      const response = await gateway.send(
        '/v1/warehouses',
        {
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'idempotency-key,idempotency-replay-deadline',
        },
        'OPTIONS',
      );
      expect(response.status).toBe(204);
      expect(String(response.headers['access-control-allow-headers']).split(',')).toEqual(
        expect.arrayContaining(['idempotency-key', 'idempotency-replay-deadline']),
      );
    } finally {
      await gateway.close();
    }
  });

  it('never repeats a service’s CORS headers — without a gateway policy there are none', async () => {
    // No `GATEWAY_CORS_ORIGINS`: the gateway grants no origin, so a service's
    // wildcard must not grant one on its behalf.
    upstream.respond = (res) => {
      res.writeHead(409, {
        'content-type': 'application/json',
        'retry-after': '1',
        ...SERVICE_CORS,
      });
      res.end(JSON.stringify(envelope));
    };
    const gateway = await startGateway({ upstream, context: userContext });
    try {
      const response = await gateway.send(
        '/v1/orders',
        { origin, 'idempotency-key': 'sample-key-0003' },
        'POST',
      );

      expect(response.status).toBe(409);
      expect(response.headers['retry-after']).toBe('1');
      expect(
        Object.keys(response.headers).filter((name) => name.startsWith('access-control-')),
      ).toEqual([]);
    } finally {
      await gateway.close();
    }
  });

  it('adds none of its own when the service sent none', async () => {
    upstream.respond = (res) => {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...envelope, code: 'IDEMPOTENCY_KEY_REUSED' }));
    };
    const gateway = await startGateway({ upstream, context: userContext, corsOrigins: [origin] });
    try {
      const response = await gateway.send(
        '/v1/orders',
        { origin, 'idempotency-key': 'sample-key-0002' },
        'POST',
      );

      expect(response.status).toBe(409);
      expect(response.headers['retry-after']).toBeUndefined();
    } finally {
      await gateway.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Circuit open — 503 with Retry-After
// ---------------------------------------------------------------------------

describe('an open circuit answers 503 with Retry-After from the breaker’s remaining time', () => {
  let upstream: Upstream;
  beforeEach(async () => (upstream = await startUpstream()));
  afterEach(async () => {
    jest.restoreAllMocks();
    await upstream.close();
  });

  const request = {
    service: 'identity' as const,
    method: 'GET',
    path: '/v1/users/me',
    query: '',
    headers: {},
    body: undefined,
  };

  /** Opens the circuit at t=0 with one upstream failure, then is refused at `at` ms. */
  async function refusedAt(resetAfterMs: number, at: number): Promise<RastaError> {
    upstream.respond = (res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('boom');
    };
    // The breaker's own clock (monotonic in production), moved by the test.
    let clock = 1_000_000;
    const proxy = proxyTo(upstream, {
      timeoutMs: 2000,
      failureThreshold: 1,
      organizationsToOpen: 1,
      resetAfterMs,
      now: () => clock,
    });
    const forward = () => runWithContext(userContext, () => proxy.forward(request));
    await expect(forward()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(proxy.circuitStates().identity?.open).toBe(true);
    clock = 1_000_000 + at;
    return forward().then(
      () => {
        throw new Error('the open circuit let the request through');
      },
      (error: unknown) => error as RastaError,
    );
  }

  it('is the remaining open time, rounded up to whole seconds', async () => {
    const error = await refusedAt(30_000, 10_500); // 19.5 s left
    expect(error.code).toBe('UPSTREAM_UNAVAILABLE');
    expect(error.retryAfterSeconds).toBe(20);
    // The refusal never reached the service; the gateway's own readiness check did (FU-113).
    expect(upstream.received).toEqual(['/v1/users/me', READINESS_PATH]);
  });

  it('is at least 1 when under a second remains', async () => {
    expect((await refusedAt(30_000, 29_999)).retryAfterSeconds).toBe(1);
  });

  it('is at most 3600', async () => {
    expect((await refusedAt(2 * 3_600_000, 1_000)).retryAfterSeconds).toBe(3600);
  });

  it('reaches the client as the Retry-After header, and nothing else of the context does', async () => {
    const error = await refusedAt(30_000, 10_500);
    const headers: Record<string, string> = {};
    const response = {
      status: () => response,
      json: () => response,
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
    };
    const logger = { error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
    new AllExceptionsFilter(logger as never).catch(error, {
      switchToHttp: () => ({ getResponse: () => response }),
    } as never);

    expect(headers).toEqual({ 'Retry-After': '20' });
  });
});

// ---------------------------------------------------------------------------
// X-RateLimit-* are readable by a browser
// ---------------------------------------------------------------------------

describe('X-RateLimit-* are exposed to an allowed origin', () => {
  let upstream: Upstream;
  beforeEach(async () => (upstream = await startUpstream()));
  afterEach(async () => upstream.close());

  const origin = 'https://app.rasta.example';
  const RATE_LIMIT = ['x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset'];
  const exposed = (headers: Record<string, unknown>): string[] =>
    String(headers['access-control-expose-headers']).toLowerCase().split(',');

  it('lists them on a cross-origin response that carries them', async () => {
    const gateway = await startGateway({ upstream, context: userContext, corsOrigins: [origin] });
    try {
      const response = await gateway.send('/v1/users/me', { origin });

      expect(response.status).toBe(200);
      // The headers are on the response…
      for (const name of RATE_LIMIT) expect(response.headers[name]).toBeDefined();
      // …and the browser is told the calling script may read them.
      expect(response.headers['access-control-allow-origin']).toBe(origin);
      expect(exposed(response.headers)).toEqual(expect.arrayContaining(RATE_LIMIT));
    } finally {
      await gateway.close();
    }
  });

  it('a preflight is answered for the origin', async () => {
    const gateway = await startGateway({ upstream, context: userContext, corsOrigins: [origin] });
    try {
      const preflight = await gateway.send(
        '/v1/users/me',
        {
          origin,
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'authorization',
        },
        'OPTIONS',
      );

      expect(preflight.status).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe(origin);
      expect(corsOptions([origin]).exposedHeaders).toEqual(expect.arrayContaining(RATE_LIMIT));
    } finally {
      await gateway.close();
    }
  });
});
