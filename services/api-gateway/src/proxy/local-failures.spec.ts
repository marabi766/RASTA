import type { Request, Response } from 'express';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import {
  All,
  Body,
  Controller,
  Module,
  Req,
  Res,
  type INestApplication,
  type MiddlewareConsumer,
  type NestModule,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory, Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadGatewayEnv } from '../config/env';
import {
  AllExceptionsFilter,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  InternalTokenService,
  Public,
  RastaError,
  runWithContext,
  type RequestContext,
  type TokenVerifier,
  type UserClaims,
} from '@rasta/nest-common';
import { GATEWAY_ENV, PROVINCE_PROFILE } from '../tokens';
import { RevocationGate } from '../revocation/revocation-gate';
import { testGatewaySource, testProfile } from '../../test/province';
import activation from '../../../../packages/config/province-activation.fixture.json';
import { GatewayController } from './gateway.controller';
import { FORWARDABLE_METHODS, MAX_FORWARDED_BODY_NESTING, ProxyService } from './proxy.service';
import { RateLimiter } from './rate-limiter';

/**
 * The breaker is one per service and shared by every tenant, so nothing one
 * caller can provoke locally may count against the service: five such requests
 * would refuse everybody else for the whole cooldown.
 *
 * Over real HTTP, wired as `main.ts` wires it: a real Nest gateway with the
 * production body parser and exception filter, forwarding with the real `fetch`
 * to a real Nest service with the same parser and filter. Only authentication
 * (a header picks the caller) and the rate limiter's store are replaced.
 */

const THRESHOLD = 5;
const COOLDOWN_MS = 30_000;
const USERS = '/v1/users/me';

const quietLogger = { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() };

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

interface Received {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: unknown;
}

const received: Received[] = [];
let behaviour: 'ok' | 'crash' | 'cut' | ((req: Request, res: Response) => unknown) = 'ok';

@Controller()
class ServiceController {
  @All('v1/*path')
  @Public('A stand-in for the routed service')
  handle(
    @Req() req: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): unknown {
    received.push({ method: req.method, path: req.path, headers: req.headers, body });
    if (typeof behaviour === 'function') return behaviour(req, res);
    if (behaviour === 'crash') throw new Error('the service crashed');
    if (behaviour === 'cut') req.socket.destroy();
    return { ok: true };
  }
}

@Module({
  controllers: [ServiceController],
  providers: [
    { provide: EXCEPTION_FILTER_LOGGER, useValue: quietLogger },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
class ServiceModule {}

// ---------------------------------------------------------------------------
// The gateway
// ---------------------------------------------------------------------------

function caller(user: string, organizationId: string, roles: string[]): RequestContext {
  return {
    correlationId: `req-local-${user}`,
    requestId: `req-local-${user}`,
    organizationId,
    userId: user,
    // One person per user: the breaker tells people apart by subject (#758 r1 R1).
    subject: `SUB_${user}`,
    roles,
    organizationIds: [],
    authType: 'USER',
    startedAt: 0,
  };
}

const CALLERS: Record<string, RequestContext> = {
  A: caller('USR_A', 'ORG_A', ['ORGANIZATION_ADMIN']),
  B: caller('USR_B', 'ORG_B', ['ORGANIZATION_ADMIN']),
  REQUESTER: caller('USR_REQUESTER', 'ORG_A', ['PROCUREMENT_USER']),
  ANON: {
    correlationId: 'req-anon',
    requestId: 'req-anon',
    authType: 'ANONYMOUS',
    roles: [],
    organizationIds: [],
    startedAt: 0,
  },
  /** A context no header can carry: Fetch's own header check refuses it. */
  UNSENDABLE: caller('USR_C', 'ORG_C', ['ROLE\nINJECTED']),
};

function selectCaller(req: Request, _res: unknown, next: () => void): void {
  runWithContext({ ...CALLERS[String(req.headers['x-test-caller'] ?? 'A')]! }, next);
}

let proxy: ProxyService;

@Module({
  controllers: [GatewayController],
  providers: [
    { provide: ProxyService, useFactory: () => proxy },
    // The list is off, as in every build without the identity-topic reader (EXT-005 PR 2).
    { provide: RevocationGate, useValue: RevocationGate.off() },
    {
      provide: RateLimiter,
      useValue: {
        consume: async (_scope: string, _id: string, rule: { limit: number }) => ({
          allowed: true,
          limit: rule.limit,
          remaining: 1,
          resetAt: 0,
          retryAfterSeconds: 0,
        }),
      },
    },
    {
      provide: GATEWAY_ENV,
      useValue: {
        GATEWAY_RATE_LIMIT_MAX: 300,
        GATEWAY_RATE_LIMIT_WINDOW_MS: 60_000,
        GATEWAY_TENANT_RATE_LIMIT_MAX: 3000,
        GATEWAY_ANON_RATE_LIMIT_MAX: 60,
      },
    },
    { provide: EXCEPTION_FILTER_LOGGER, useValue: quietLogger },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
class GatewayModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(selectCaller).forRoutes('*');
  }
}

/** As `main.ts`: the same limit, on the same parser. */
async function listening(module: unknown): Promise<{ app: INestApplication; port: number }> {
  const app = await NestFactory.create<NestExpressApplication>(module as never, { logger: false });
  app.useBodyParser('json', { limit: '256kb' });
  await app.listen(0, '127.0.0.1');
  return { app, port: (app.getHttpServer().address() as AddressInfo).port };
}

interface Answer {
  status: number;
  code?: string;
  allow?: string;
}

interface Attempt {
  method?: string;
  path?: string;
  caller?: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
}

function send(port: number, attempt: Attempt = {}): Promise<Answer> {
  const { method = 'GET', path = USERS, caller: who = 'A', headers = {}, body } = attempt;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          'x-test-caller': who,
          ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }),
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          let code: string | undefined;
          try {
            code = (JSON.parse(text) as { code?: string }).code;
          } catch {
            code = undefined;
          }
          resolve({ status: res.statusCode ?? 0, code, allow: res.headers.allow });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const JSON_TYPE = { 'content-type': 'application/json' };
const PLAIN = '{"a":"valid"}';
const encoded = (encoding: string, body: Buffer | string): Attempt => ({
  method: 'POST',
  headers: { ...JSON_TYPE, 'content-encoding': encoding },
  body,
});
const objects = (depth: number) => '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
const arrays = (depth: number) => '['.repeat(depth) + ']'.repeat(depth);
const deep = (method: string, body: string): Attempt => ({
  method,
  headers: JSON_TYPE,
  body,
});

/** A valid body far past the 256 KiB limit once inflated, tiny as sent. */
const INFLATES_PAST_LIMIT = gzipSync(`{"a":"${'x'.repeat(1024 * 1024)}"}`);

let service: { app: INestApplication; port: number };
let gatewayApp: { app: INestApplication; port: number } | undefined;
let clock = 0;
const internalTokens = new InternalTokenService(
  randomBytes(32).toString('hex'),
  'rasta-internal',
  300,
);

async function startGateway(
  servicePort = service.port,
  modules = testProfile.modules,
  claims?: UserClaims,
): Promise<number> {
  gatewayApp = await launchGateway(
    servicePort,
    JSON.stringify({ ...testProfile, modules }),
    claims ? () => claims : undefined,
  );
  return gatewayApp.port;
}

async function launchGateway(
  servicePort: number,
  profile: string,
  verify?: (token: string) => UserClaims,
): Promise<{ app: INestApplication; port: number }> {
  const env = loadGatewayEnv({
    ...testGatewaySource(`http://127.0.0.1:${servicePort}`),
    RASTA_PROVINCE_PROFILE: profile,
  });
  proxy = new ProxyService(env.upstreams, internalTokens, {
    timeoutMs: 2000,
    failureThreshold: THRESHOLD,
    // What counts at all, not who may open: circuit-organizations.spec.ts.
    organizationsToOpen: 1,
    resetAfterMs: COOLDOWN_MS,
    now: () => clock,
  });
  return listening({
    module: GatewayModule,
    providers: [
      ...(verify
        ? [
            {
              provide: APP_GUARD,
              useValue: new AuthGuard(new Reflector(), {
                serviceName: 'api-gateway',
                tokenVerifier: {
                  verifyUserToken: async (token: string) => verify(token),
                } as unknown as TokenVerifier,
              }),
            },
          ]
        : []),
      { provide: PROVINCE_PROFILE, useValue: env.profile },
    ],
  });
}

beforeAll(async () => {
  service = await listening(ServiceModule);
});

afterAll(async () => {
  await service.app.close();
});

beforeEach(() => {
  received.length = 0;
  behaviour = 'ok';
  clock = 0;
});

afterEach(async () => {
  jest.restoreAllMocks();
  await gatewayApp?.app.close();
  gatewayApp = undefined;
});

/** A threshold's worth of `attempt`; each answered `expected`. */
async function hammer(port: number, attempt: Attempt, expected: Partial<Answer>): Promise<void> {
  for (let i = 0; i < THRESHOLD; i += 1) {
    expect(await send(port, attempt)).toMatchObject(expected);
  }
}

/** The breaker saw nothing, and another tenant's request reaches the service. */
async function otherTenantStillServed(port: number): Promise<void> {
  expect(proxy.circuitStates().identity?.failures ?? 0).toBe(0);
  expect(proxy.circuitStates().identity?.state ?? 'CLOSED').toBe('CLOSED');
  received.length = 0;
  expect(await send(port, { caller: 'B' })).toMatchObject({ status: 200 });
  expect(received).toHaveLength(1);
  expect(received[0]!.headers['x-organization-id']).toBe('ORG_B');
}

describe('audit route with the user authentication guard', () => {
  it.each([
    { local: ['SYSTEM_ADMIN'], realm: [], status: 403, code: 'TENANT_MISMATCH' },
    { local: ['SYSTEM_ADMIN', 'DRIVER'], realm: [], status: 403, code: 'FORBIDDEN' },
    { local: ['DRIVER'], realm: ['SYSTEM_ADMIN'], status: 200, code: undefined },
  ])('checks the source of the global grant %#', async ({ local, realm, status, code }) => {
    const port = await startGateway(service.port, testProfile.modules, {
      sub: 'subject-reviewer',
      rastaUserId: 'USR_REVIEWER',
      organizationId: 'ORG_A',
      organizationIds: ['ORG_A'],
      organizationRoles: local.map((role) => `ORG_A:${role}`),
      roles: realm,
      expiresAt: Date.now() + 60_000,
    });
    const answer = await send(port, {
      caller: 'ANON',
      path: '/v1/audit-events',
      headers: { authorization: 'Bearer test-user' },
    });
    expect(answer).toMatchObject({ status, code });
    expect(received).toHaveLength(status === 200 ? 1 : 0);
  });
});

describe('provincial module selection over HTTP', () => {
  it.each(['withoutRfq', 'withoutParts', 'partsOnly'] as const)(
    'enforces %s on existing bearer tokens after a selective gateway restart',
    async (target) => {
      const tenants = ['A', 'B'].map((id) => {
        const organizationId = 'ORG_' + id;
        const claims: UserClaims = {
          sub: 'subject-' + id,
          rastaUserId: 'USR_' + id,
          organizationId,
          organizationIds: [organizationId],
          organizationRoles: [
            organizationId + ':PROCUREMENT_USER',
            organizationId + ':ORGANIZATION_ADMIN',
          ],
          roles: [],
          expiresAt: Date.now() + 60_000,
        };
        return { token: 'test-buyer-' + id, organizationId, claims };
      });
      function verify(token: string): UserClaims {
        const tenant = tenants.find((entry) => entry.token === token);
        if (!tenant) throw RastaError.unauthenticated('Unknown test token');
        return tenant.claims;
      }

      async function checkAccess(
        port: number,
        profile: typeof activation.source,
        sessions = tenants,
      ): Promise<void> {
        const api = request(`http://127.0.0.1:${port}`);
        for (const [module, path] of [
          ['parts', '/v1/orders'],
          ['parts', '/v1/offers'],
          ['procurement', '/v1/demand-requests'],
          ['procurement', '/v1/aggregations'],
          ['rfq', '/v1/rfqs'],
          ['rfq', '/v1/rfqs/RFQ_1'],
          ['rfq', '/v1/purchase-order-approvals'],
        ] as const) {
          const count = received.length;
          await api.get(path).set('x-test-caller', 'ANON').expect(401);
          expect(received).toHaveLength(count);
          for (const { token, organizationId, claims } of sessions) {
            const headers = { 'x-test-caller': 'ANON', authorization: 'Bearer ' + token };
            const foreign = organizationId === 'ORG_A' ? 'ORG_B' : 'ORG_A';
            const before = received.length;
            await api.get(path).set(headers).set('x-organization-id', foreign).expect(403);
            expect(received).toHaveLength(before);
            const read = api.get(path).set(headers).set('x-organization-id', organizationId);
            if (!profile.modules.includes(module)) {
              await read.expect(403).expect(({ body }) => expect(body.code).toBe('FORBIDDEN'));
              expect(received).toHaveLength(before);
              continue;
            }
            await read.expect(200);
            expect(received).toHaveLength(before + 1);
            expect(received[before]).toMatchObject({
              method: 'GET',
              path,
              headers: { 'x-organization-id': organizationId, 'x-user-id': claims.rastaUserId },
            });
          }
        }
      }

      // Only this deployment restarts. The other tenant's deployment stays live.
      const unchanged = { ...activation.source, provinceId: 'other-test-deployment' };
      const neighbor = await launchGateway(service.port, JSON.stringify(unchanged), verify);
      try {
        await checkAccess(neighbor.port, unchanged, tenants.slice(1));
        gatewayApp = await launchGateway(service.port, JSON.stringify(activation.source), verify);
        await checkAccess(gatewayApp.port, activation.source);
        await gatewayApp.app.close();
        gatewayApp = undefined;
        const next = activation[target];
        gatewayApp = await launchGateway(service.port, JSON.stringify(next), verify);
        await checkAccess(gatewayApp.port, next);
        await checkAccess(neighbor.port, unchanged, tenants.slice(1));
      } finally {
        await neighbor.app.close();
      }
    },
  );

  it('keeps seller eligibility internal while forwarding public supplier reads', async () => {
    const port = await startGateway(service.port, ['parts', 'procurement', 'rfq']);
    const api = request(`http://127.0.0.1:${port}`);
    for (const target of [
      '/v1/suppliers/order-eligibility',
      '/v1/suppliers/ORDER-ELIGIBILITY/?organizationId=ORG_B',
      '/v1/suppliers/%6Frder%2Deligibility',
      '/v1/suppliers/order-eligibility/ORG_A',
    ]) {
      for (const caller of ['A', 'B', 'ANON']) {
        await api
          .get(target)
          .set('x-test-caller', caller)
          .expect(404)
          .expect(({ body }) => expect(body.code).toBe('NOT_FOUND'));
        await api.head(target).set('x-test-caller', caller).expect(404);
      }
    }
    expect(received).toHaveLength(0);
    expect(proxy.circuitStates()).toEqual({});
    await api.get('/v1/suppliers/qualified').set('x-test-caller', 'A').expect(200);
    expect(received.map(({ headers }) => headers['x-organization-id'])).toEqual(['ORG_A']);
  });

  describe('asset quotes with insurance enabled upstream', () => {
    const path = '/v1/assets/A1/insurance-quotes';
    const quotes = [{ id: 'Q1' }];

    beforeEach(() => {
      // The asset service owns the object check. Only ORG_A owns A1.
      behaviour = (req) => {
        if (req.headers['x-organization-id'] !== 'ORG_A') {
          throw RastaError.notFound('Asset', 'A1');
        }
        return quotes;
      };
    });

    it('blocks GET and HEAD locally when only the three purchase journeys are selected', async () => {
      const port = await startGateway(service.port, ['parts', 'procurement', 'rfq']);
      const api = request(`http://127.0.0.1:${port}`);
      for (const target of [
        path,
        '/v1/assets/A1/%69nsurance%2DQuo%74es?limit=1',
        '/v1/assets/A1%2FB/insurance-quotes',
        '/v1/assets/A1%2finsurance-quotes',
      ]) {
        for (const caller of ['A', 'B']) {
          await api
            .get(target)
            .set('x-test-caller', caller)
            .expect(403)
            .expect(({ body }) => expect(body.code).toBe('FORBIDDEN'));
          await api.head(target).set('x-test-caller', caller).expect(403);
        }
      }
      expect(received).toHaveLength(0);
      expect(proxy.circuitStates()).toEqual({});
    });

    it('relays owner access and foreign-tenant denials with insurance selected', async () => {
      const port = await startGateway(service.port, ['insurance'], {
        sub: 'subject-owner',
        rastaUserId: 'USR_OWNER',
        organizationId: 'ORG_A',
        organizationIds: ['ORG_A', 'ORG_B'],
        organizationRoles: ['ORG_A:ORGANIZATION_ADMIN', 'ORG_B:ORGANIZATION_ADMIN'],
        roles: [],
        expiresAt: Date.now() + 60_000,
      });
      const api = request(`http://127.0.0.1:${port}`);
      const headers = { 'x-test-caller': 'ANON', authorization: 'Bearer test-user' };
      await api.get(path).set('x-test-caller', 'ANON').expect(401);
      await api.get(path).set(headers).set('x-organization-id', 'ORG_C').expect(403);
      expect(received).toHaveLength(0);
      const ownerHeaders = {
        ...headers,
        'x-organization-id': 'ORG_A',
        'if-none-match': '*',
        'if-modified-since': 'Thu, 01 Jan 1970 00:00:00 GMT',
      };
      await api
        .get(path)
        .set(ownerHeaders)
        .expect(200, quotes)
        .expect('Cache-Control', 'private, no-store');
      await api
        .head(path)
        .set(ownerHeaders)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      for (const call of received) {
        expect(call.headers['if-none-match']).toBeUndefined();
        expect(call.headers['if-modified-since']).toBeUndefined();
      }
      await api
        .get(path)
        .set(headers)
        .set('x-organization-id', 'ORG_B')
        .expect(404)
        .expect(({ body }) => expect(body).toMatchObject({ code: 'NOT_FOUND' }));
      await api.head(path).set(headers).set('x-organization-id', 'ORG_B').expect(404);
      expect(received.map((call) => [call.method, call.headers['x-organization-id']])).toEqual([
        ['GET', 'ORG_A'],
        ['HEAD', 'ORG_A'],
        ['GET', 'ORG_B'],
        ['HEAD', 'ORG_B'],
      ]);
    });
  });

  it.each([
    ['insurance', '/v1/insurance-policies', '/v1/warehouses'],
    ['inventory', '/v1/warehouses', '/v1/insurance-policies'],
  ] as const)('sends only selected traffic with %s alone', async (module, allowed, other) => {
    const port = await startGateway(service.port, [module]);
    const blocked = [
      other,
      '/v1/drivers',
      '/v1/usage-records',
      '/v1/maintenance-requests',
      '/v1/kpis',
      '/v1/projects',
      '/v1/tenders',
      '/v1/contracts',
      '/v1/suppliers',
      '/v1/wallets',
      '/v1/transactions',
      '/v1/settlements',
      '/v1/orders',
      '/v1/aggregations',
      '/v1/rfqs',
    ];
    for (const caller of ['A', 'B']) {
      for (const path of blocked) {
        expect(await send(port, { caller, path })).toMatchObject({
          status: 403,
          code: 'FORBIDDEN',
        });
      }
    }
    expect(received).toHaveLength(0);
    expect(proxy.circuitStates()).toEqual({});
    expect(await send(port, { caller: 'B', path: allowed })).toMatchObject({ status: 200 });
    expect(received.map(({ headers }) => headers['x-organization-id'])).toEqual(['ORG_B']);
  });

  it('refuses excluded services before transport or circuit admission even with all URLs set', async () => {
    const port = await startGateway(service.port, ['parts']);
    const blocked = [
      '/v1/drivers',
      '/v1/maintenance-requests',
      '/v1/tenders',
      '/v1/contracts',
      '/v1/kpis',
      '/v1/aggregations',
      '/v1/rfqs',
      '/v1/warehouses',
    ];
    for (const caller of ['A', 'B']) {
      for (const path of blocked) {
        expect(await send(port, { caller, path })).toMatchObject({
          status: 403,
          code: 'FORBIDDEN',
        });
      }
    }
    expect(received).toHaveLength(0);
    expect(proxy.circuitStates()).toEqual({});
    expect(await send(port, { caller: 'B', path: '/v1/orders' })).toMatchObject({ status: 200 });
    expect(received.map(({ headers }) => headers['x-organization-id'])).toEqual(['ORG_B']);
  });

  it('relays the same scoped simulation key and upstream conflict on retry with insurance enabled', async () => {
    const port = await startGateway(service.port, ['insurance']);
    const path = '/v1/assets/A1/insurance-simulations';
    const key = 'sample-simulation-key';
    const headers = { 'idempotency-key': key, 'x-organization-id': 'ORG_A' };
    const attempt = { method: 'POST', path, headers };
    expect(await send(port, { ...attempt, caller: 'ANON' })).toMatchObject({ status: 401 });
    expect(received).toHaveLength(0);

    // The asset service owns the receipt and decides whether the key can be replayed.
    behaviour = () => {
      throw new RastaError('IDEMPOTENCY_KEY_REUSED', 'Request refused');
    };
    for (let i = 0; i < 2; i++) {
      expect(await send(port, { ...attempt, caller: 'B' })).toMatchObject({
        status: 409,
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
    }
    expect(received).toHaveLength(2);
    for (const call of received) {
      expect(call).toMatchObject({
        method: 'POST',
        path,
        headers: { 'x-organization-id': 'ORG_B', 'x-user-id': 'USR_B', 'idempotency-key': key },
      });
    }
  });

  it('sends no optional traffic for either tenant with all three purchase journeys enabled', async () => {
    const port = await startGateway(service.port, ['parts', 'procurement', 'rfq']);
    const blocked = [
      ['GET', '/v1/warehouses'],
      ['POST', '/v1/stock/reservations'],
      ['GET', '/v1/shipments/S1/tracking'],
      ['POST', '/v1/return-shipments'],
      ['GET', '/v1/rewards/me'],
      ['GET', '/v1/insurance-policies'],
      ['POST', '/v1/assets/A1/insurance-policies'],
      ['POST', '/v1/assets/A1/insurance-simulations'],
      ['POST', '/v1/assets/A1%2FB/%69nsurance%2DSimulations'],
      ['POST', '/v1/assets/A1%2finsurance-simulations'],
    ] as const;
    for (const caller of ['A', 'B']) {
      for (const [method, path] of blocked) {
        const headers = { 'idempotency-key': randomBytes(16).toString('hex') };
        expect(await send(port, { caller, method, path, headers })).toMatchObject({
          status: 403,
          code: 'FORBIDDEN',
        });
      }
    }
    expect(received).toHaveLength(0);
    for (const path of ['/v1/orders', '/v1/aggregations', '/v1/rfqs']) {
      expect(await send(port, { caller: 'B', path })).toMatchObject({ status: 200 });
    }
    expect(received.map(({ headers }) => headers['x-organization-id'])).toEqual([
      'ORG_B',
      'ORG_B',
      'ORG_B',
    ]);
  });

  it.each([
    ['procurement', 'GET', '/v1/products'],
    ['procurement', 'GET', '/v1/offers'],
    ['procurement', 'GET', '/v1/cart'],
    ['procurement', 'POST', '/v1/orders'],
    ['procurement', 'POST', '/v1/returns'],
    ['procurement', 'POST', '/v1/returns/R1/cancellation'],
    ['parts', 'GET', '/v1/aggregations'],
    ['parts', 'GET', '/v1/aggregation-settings'],
    ['parts', 'POST', '/v1/aggregation-settings'],
    ['parts', 'POST', '/v1/demand-requests'],
    ['procurement', 'POST', '/v1/aggregations/A1/rfq'],
    ['procurement', 'GET', '/v1/rfqs/R1/quotations/mine'],
    ['procurement', 'POST', '/v1/rfqs/R1/quotations/mine/withdraw'],
    ['procurement', 'GET', '/v1/purchase-orders'],
  ] as const)('%s alone blocks %s %s before forwarding', async (enabled, method, path) => {
    const port = await startGateway(service.port, [enabled]);
    for (const caller of ['A', 'B']) {
      const headers = { 'idempotency-key': randomBytes(16).toString('hex') };
      expect(await send(port, { caller, method, path, headers })).toMatchObject({
        status: 403,
        code: 'FORBIDDEN',
      });
    }
    expect(received).toHaveLength(0);

    const allowed = enabled === 'parts' ? '/v1/products' : '/v1/aggregations';
    expect(await send(port, { caller: 'B', path: allowed })).toMatchObject({ status: 200 });
    expect(received).toHaveLength(1);
    expect(received[0]!.headers['x-organization-id']).toBe('ORG_B');
  });
});

describe('return dispatch reconciliation through the provincial gateway', () => {
  const path = '/v1/returns/R1/dispatch-reconciliation';

  it.each([{ modules: ['parts'] }, { modules: ['parts', 'inventory'] }] as const)(
    'blocks keyed retries and path variants before dispatch with $modules',
    async ({ modules }) => {
      const port = await startGateway(service.port, modules);
      for (const caller of ['A', 'B']) {
        const headers = { 'idempotency-key': randomBytes(16).toString('hex') };
        for (const target of [
          path,
          path,
          '/v1/returns/R1/DISPATCH-RECONCILIATION/?module=parts',
          '/v1/returns/R1//%64ispatch%2Dreconciliation/',
        ]) {
          expect(await send(port, { caller, method: 'POST', path: target, headers })).toMatchObject(
            {
              status: 403,
              code: 'FORBIDDEN',
            },
          );
        }
      }
      expect(received).toHaveLength(0);
      expect(proxy.circuitStates()).toEqual({});

      expect(await send(port, { path: '/v1/returns/R1' })).toMatchObject({ status: 200 });
      expect(received.map((call) => call.path)).toEqual(['/v1/returns/R1']);
    },
  );

  it('relays the authenticated tenant and original key to marketplace on every enabled attempt', async () => {
    const port = await startGateway(service.port, ['parts', 'inventory', 'return-shipments']);
    const key = randomBytes(16).toString('hex');
    const headers = {
      'idempotency-key': key,
      'x-organization-id': 'ORG_A',
      'x-user-id': 'USR_A',
      'x-user-roles': 'SYSTEM_ADMIN',
    };
    const attempt = { method: 'POST', path, caller: 'B', headers };
    expect(await send(port, { ...attempt, caller: 'ANON' })).toMatchObject({ status: 401 });
    expect(await send(port, { ...attempt, headers: {} })).toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
    });
    expect(received).toHaveLength(0);

    // Marketplace owns idempotency and the reconciliation outcome.
    behaviour = () => {
      throw new RastaError('IDEMPOTENCY_KEY_REUSED', 'Request refused');
    };
    for (let i = 0; i < 2; i++) {
      expect(await send(port, attempt)).toMatchObject({
        status: 409,
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
    }
    expect(received).toHaveLength(2);
    for (const call of received) {
      expect(call).toMatchObject({
        method: 'POST',
        path,
        headers: {
          'x-organization-id': 'ORG_B',
          'x-user-id': 'USR_B',
          'x-user-roles': 'ORGANIZATION_ADMIN',
          'idempotency-key': key,
        },
      });
      await expect(
        internalTokens.verify(String(call.headers['x-internal-token']), 'marketplace-service'),
      ).resolves.toMatchObject({ callerService: 'api-gateway', purpose: 'RELAY' });
    }
  });
});

describe('settlement return evidence through the provincial gateway', () => {
  const path = '/v1/settlements/S1/returns/R1';

  it.each([{ modules: ['rewards'] }, { modules: ['procurement', 'rfq'] }] as const)(
    'blocks parts evidence before dispatch with economic available via $modules',
    async ({ modules }) => {
      const port = await startGateway(service.port, modules);
      for (const caller of ['A', 'B']) {
        for (const target of [path, '/v1/settlements/S1/RETURNS/R1/?module=parts']) {
          expect(await send(port, { caller, path: target })).toMatchObject({
            status: 403,
            code: 'FORBIDDEN',
          });
        }
      }
      expect(received).toHaveLength(0);
      expect(proxy.circuitStates()).toEqual({});

      const general = ['/v1/settlements', '/v1/settlements/S1'];
      for (const target of general) {
        expect(await send(port, { path: target })).toMatchObject({ status: 200 });
      }
      expect(received.map((call) => call.path)).toEqual(general);
    },
  );

  it('pins the active tenant and relays the owner’s payer-only response with parts enabled', async () => {
    const port = await startGateway(service.port, ['parts'], {
      sub: 'subject-buyer',
      rastaUserId: 'USR_BUYER',
      organizationId: 'ORG_A',
      organizationIds: ['ORG_A', 'ORG_B'],
      organizationRoles: ['ORG_A:ORGANIZATION_ADMIN', 'ORG_B:ORGANIZATION_ADMIN'],
      roles: [],
      expiresAt: Date.now() + 60_000,
    });
    const api = request(`http://127.0.0.1:${port}`);
    const headers = { 'x-test-caller': 'ANON', authorization: 'Bearer test-user' };
    const evidence = { returnRequestId: 'R1' };
    // The economic service owns object authorization. Only ORG_A paid S1.
    behaviour = (req) => {
      if (req.headers['x-organization-id'] !== 'ORG_A') {
        throw RastaError.notFound('Settlement', 'S1');
      }
      return evidence;
    };

    await api.get(path).set('x-test-caller', 'ANON').expect(401);
    await api
      .get(path)
      .set(headers)
      .set('x-organization-id', 'ORG_C')
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe('TENANT_MISMATCH'));
    expect(received).toHaveLength(0);

    await api.get(path).set(headers).set('x-organization-id', 'ORG_A').expect(200, evidence);
    await api
      .get(path)
      .set(headers)
      .set('x-organization-id', 'ORG_B')
      .expect(404)
      .expect(({ body }) => expect(body).not.toHaveProperty('returnRequestId'));
    expect(received.map((call) => call.headers['x-organization-id'])).toEqual(['ORG_A', 'ORG_B']);
    for (const call of received) {
      expect(call).toMatchObject({
        method: 'GET',
        path,
        headers: { authorization: headers.authorization, 'x-user-roles': 'ORGANIZATION_ADMIN' },
      });
      await expect(
        internalTokens.verify(String(call.headers['x-internal-token']), 'economic-service'),
      ).resolves.toMatchObject({ callerService: 'api-gateway', purpose: 'RELAY' });
    }
  });
});

describe('RFQ approval previews through the provincial gateway', () => {
  const rfq = '/v1/rfqs/RFQ_00000000000000000000000001';
  const path = `${rfq}/purchase-order/approval-preview`;
  const selection = {
    expectedVersion: 4,
    quotationId: 'QOT_00000000000000000000000001',
    justification: 'آزمون',
  };

  it('relays a keyless private read only for an authenticated member of the selected tenant', async () => {
    const port = await startGateway(service.port, ['procurement', 'rfq'], {
      sub: 'subject-buyer',
      rastaUserId: 'USR_BUYER',
      organizationId: 'ORG_A',
      organizationIds: ['ORG_A', 'ORG_B'],
      organizationRoles: ['ORG_A:PROCUREMENT_USER', 'ORG_B:ORGANIZATION_ADMIN'],
      roles: [],
      expiresAt: Date.now() + 60_000,
    });
    const api = request(`http://127.0.0.1:${port}`);
    const headers = { 'x-test-caller': 'ANON', authorization: 'Bearer test-user' };
    const preview = { amountMinor: '9007199254740993' };
    behaviour = (_req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      return preview;
    };

    await api.post(path).set('x-test-caller', 'ANON').send(selection).expect(401);
    await api
      .post(path)
      .set(headers)
      .set('x-organization-id', 'ORG_C')
      .send(selection)
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe('TENANT_MISMATCH'));
    expect(received).toHaveLength(0);

    await api
      .post(path)
      .set(headers)
      .set('x-organization-id', 'ORG_B')
      .set('x-user-roles', 'SYSTEM_ADMIN')
      .send(selection)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, preview);
    expect(received).toHaveLength(1);
    const call = received[0]!;
    expect(call).toMatchObject({
      method: 'POST',
      path,
      body: selection,
      headers: {
        authorization: headers.authorization,
        'x-organization-id': 'ORG_B',
        'x-user-id': 'USR_BUYER',
        'x-user-roles': 'ORGANIZATION_ADMIN',
      },
    });
    expect(call.headers).not.toHaveProperty('idempotency-key');
    await expect(
      internalTokens.verify(String(call.headers['x-internal-token']), 'procurement-service'),
    ).resolves.toMatchObject({ callerService: 'api-gateway', purpose: 'RELAY' });
  });

  it('keeps the RFQ module gate on the preview', async () => {
    const port = await startGateway(service.port, ['procurement']);
    expect(await send(port, { method: 'POST', path })).toMatchObject({ status: 403 });
    expect(received).toHaveLength(0);
  });

  it('still requires keys for commands, other methods and similar paths', async () => {
    const port = await startGateway(service.port, ['procurement', 'rfq']);
    for (const attempt of [
      { method: 'PUT', path },
      { method: 'POST', path: `${path}/extra` },
      { method: 'POST', path: `${rfq}/extra/purchase-order/approval-preview` },
      { method: 'POST', path: `${rfq}/purchase-order` },
      { method: 'POST', path: `${rfq}/open-quotations` },
      { method: 'POST', path: `${rfq}/evaluations` },
      { method: 'POST', path: `${rfq}/close` },
      { method: 'PUT', path: `${rfq}/quotations/mine` },
    ]) {
      expect(await send(port, attempt)).toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    }
    expect(received).toHaveLength(0);
    const key = randomBytes(16).toString('hex');
    await send(port, { method: 'POST', path: `${rfq}/close`, headers: { 'idempotency-key': key } });
    expect(received).toHaveLength(1);
    expect(received[0]!.headers['idempotency-key']).toBe(key);
  });
});

describe('aggregation settings through the provincial gateway', () => {
  const path = '/v1/aggregation-settings';
  const settings = { windowHours: 48, minQuantity: 25, shortfallPolicy: 'REFER' };
  const update = { ...settings, expectedCurrentVersion: 1 };
  const recorded = { ...settings, settingVersion: 2, recordedAt: '2026-01-02T00:00:00.000Z' };
  const defaults = { ...settings, windowHours: 10, settingVersion: null, recordedAt: null };

  it('relays keyless reads to procurement under each authenticated organization', async () => {
    const port = await startGateway(service.port, ['procurement']);
    const api = request(`http://127.0.0.1:${port}`);
    behaviour = (req) => (req.headers['x-organization-id'] === 'ORG_A' ? recorded : defaults);

    await api
      .get(path)
      .set('x-test-caller', 'A')
      .set('x-organization-id', 'ORG_B')
      .expect(200, recorded);
    await api
      .get(path)
      .set('x-test-caller', 'B')
      .set('x-organization-id', 'ORG_A')
      .expect(200, defaults);
    expect(received).toHaveLength(2);
    for (const [index, organization] of ['ORG_A', 'ORG_B'].entries()) {
      const call = received[index]!;
      expect(call).toMatchObject({
        method: 'GET',
        path,
        headers: { 'x-organization-id': organization },
      });
      await expect(
        internalTokens.verify(String(call.headers['x-internal-token']), 'procurement-service'),
      ).resolves.toMatchObject({ callerService: 'api-gateway', purpose: 'RELAY' });
    }
  });

  it('relays only the selected organization’s grants and blocks writes outside membership', async () => {
    const port = await startGateway(service.port, ['procurement'], {
      sub: 'subject-requester',
      rastaUserId: 'USR_REQUESTER',
      organizationId: 'ORG_A',
      organizationIds: ['ORG_A', 'ORG_B'],
      organizationRoles: ['ORG_A:ORGANIZATION_ADMIN', 'ORG_B:PROCUREMENT_USER'],
      roles: [],
      expiresAt: Date.now() + 60_000,
    });
    const api = request(`http://127.0.0.1:${port}`);
    const headers = { 'x-test-caller': 'ANON', authorization: 'Bearer test-user' };
    await api
      .post(path)
      .set(headers)
      .set('x-organization-id', 'ORG_C')
      .set('idempotency-key', randomBytes(16).toString('hex'))
      .send(update)
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe('TENANT_MISMATCH'));
    expect(received).toHaveLength(0);

    await api
      .get(path)
      .set(headers)
      .set('x-organization-id', 'ORG_B')
      .set('x-user-roles', 'ORGANIZATION_ADMIN')
      .expect(200);
    expect(received).toHaveLength(1);
    expect(received[0]!.headers).toMatchObject({
      'x-organization-id': 'ORG_B',
      'x-user-id': 'USR_REQUESTER',
      'x-user-roles': 'PROCUREMENT_USER',
    });
  });

  it('forwards the same actor, tenant, key and version on replay and returns the original receipt', async () => {
    const port = await startGateway(service.port, ['procurement']);
    const api = request(`http://127.0.0.1:${port}`);
    const key = randomBytes(16).toString('hex');
    const authorization = `Bearer ${randomBytes(16).toString('hex')}`;
    const headers = {
      'x-test-caller': 'A',
      'x-organization-id': 'ORG_B',
      'x-user-id': 'USR_B',
      'x-user-roles': 'SYSTEM_ADMIN',
      'idempotency-key': key,
      authorization,
    };
    // Procurement owns deduplication and must be able to reauthorize each attempt.
    behaviour = (_req, res) => {
      res.status(201);
      return recorded;
    };
    await api.post(path).set(headers).send(update).expect(201, recorded);
    await api.post(path).set(headers).send(update).expect(201, recorded);
    expect(received).toHaveLength(2);
    for (const call of received) {
      expect(call).toMatchObject({
        method: 'POST',
        path,
        headers: {
          authorization,
          'x-organization-id': 'ORG_A',
          'x-user-id': 'USR_A',
          'x-user-roles': 'ORGANIZATION_ADMIN',
          'idempotency-key': key,
        },
      });
      expect(call.body).toEqual(update);
    }
  });

  it.each([
    ['A', 409, 'OPTIMISTIC_LOCK_FAILED'],
    ['A', 409, 'IDEMPOTENCY_KEY_REUSED'],
    ['REQUESTER', 403, 'INSUFFICIENT_ROLE'],
  ] as const)('preserves procurement refusal for %s (%i %s)', async (caller, status, code) => {
    const port = await startGateway(service.port, ['procurement']);
    behaviour = () => {
      throw new RastaError(code, 'Request refused');
    };
    const headers = { ...JSON_TYPE, 'idempotency-key': randomBytes(16).toString('hex') };
    expect(
      await send(port, { path, caller, method: 'POST', headers, body: JSON.stringify(update) }),
    ).toMatchObject({ status, code });
    expect(received).toHaveLength(1);
  });

  it('rejects anonymous access and missing or blank write keys before forwarding', async () => {
    const port = await startGateway(service.port, ['procurement']);
    for (const method of ['GET', 'POST']) {
      expect(await send(port, { path, method, caller: 'ANON' })).toMatchObject({
        status: 401,
        code: 'UNAUTHENTICATED',
      });
    }
    for (const headers of [undefined, { 'idempotency-key': '   ' }]) {
      expect(await send(port, { path, method: 'POST', headers })).toMatchObject({
        status: 400,
        code: 'VALIDATION_FAILED',
      });
    }
    expect(received).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Family 1: compressed bodies
// ---------------------------------------------------------------------------

describe('a compressed body the gateway consumed', () => {
  it.each([
    ['gzip', encoded('gzip', gzipSync(PLAIN))],
    ['deflate', encoded('deflate', deflateSync(PLAIN))],
    ['br', encoded('br', brotliCompressSync(PLAIN))],
    ['zstd', encoded('zstd', zstdCompressSync(PLAIN))],
    ['GZIP in capitals', encoded('GZIP', gzipSync(PLAIN))],
  ])('%s: delivered as the plain JSON it is, nothing counted', async (_name, attempt) => {
    const port = await startGateway();

    await hammer(port, attempt, { status: 200 });

    expect(received).toHaveLength(THRESHOLD);
    for (const { headers, body } of received) {
      expect(headers['content-encoding']).toBeUndefined();
      expect(headers['content-type']).toBe('application/json');
      expect(body).toEqual({ a: 'valid' });
    }
    await otherTenantStillServed(port);
  });

  it.each([
    ['DELETE', { ...encoded('gzip', gzipSync(PLAIN)), method: 'DELETE' }],
    ['PUT', { ...encoded('br', brotliCompressSync(PLAIN)), method: 'PUT' }],
    ['PATCH', { ...encoded('deflate', deflateSync(PLAIN)), method: 'PATCH' }],
  ])('%s carries it the same way', async (_name, attempt) => {
    const port = await startGateway();

    await hammer(port, attempt, { status: 200 });

    expect(received[0]!.body).toEqual({ a: 'valid' });
    expect(received[0]!.headers['content-encoding']).toBeUndefined();
    await otherTenantStillServed(port);
  });

  it.each<[string, Attempt]>([
    [
      'a type the parser skipped',
      {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' },
        body: PLAIN,
      },
    ],
    ['no body at all', { method: 'POST', headers: { 'content-encoding': 'gzip' } }],
    ['GET', { headers: { 'content-encoding': 'gzip' } }],
  ])('the header without a body it describes (%s) does not travel', async (_name, attempt) => {
    const port = await startGateway();

    await hammer(port, attempt, { status: 200 });

    expect(received[0]!.headers['content-encoding']).toBeUndefined();
    await otherTenantStillServed(port);
  });

  it('every other header about the caller’s bytes stays behind too', async () => {
    const port = await startGateway();

    await send(port, {
      method: 'POST',
      headers: {
        ...JSON_TYPE,
        'content-md5': 'AAAA',
        'content-language': 'fa',
        'content-digest': 'sha-256=:AAAA:',
        digest: 'sha-256=AAAA',
        'repr-digest': 'sha-256=:AAAA:',
        'x-kept': 'yes',
      },
      body: PLAIN,
    });

    const { headers } = received[0]!;
    for (const name of [
      'content-md5',
      'content-language',
      'content-digest',
      'digest',
      'repr-digest',
    ]) {
      expect(headers[name]).toBeUndefined();
    }
    expect(headers['x-kept']).toBe('yes');
  });

  it.each([
    ['not gzip', encoded('gzip', 'not gzip at all')],
    ['gzip cut short', encoded('gzip', gzipSync(PLAIN).subarray(0, 8))],
    ['not deflate', encoded('deflate', 'not deflate')],
    ['not Brotli', encoded('br', 'not brotli at all, really')],
    ['not Zstandard', encoded('zstd', 'not zstd at all')],
  ])('%s: the caller’s 400 at the gateway, nothing sent', async (_name, attempt) => {
    const port = await startGateway();

    await hammer(port, attempt, { status: 400, code: 'MALFORMED_REQUEST' });

    expect(received).toHaveLength(0);
    await otherTenantStillServed(port);
  });

  it.each<[string, Attempt, Partial<Answer>]>([
    [
      'inflating past the limit',
      encoded('gzip', INFLATES_PAST_LIMIT),
      { status: 413, code: 'PAYLOAD_TOO_LARGE' },
    ],
    ['an unknown encoding', encoded('nope', PLAIN), { status: 415 }],
    [
      'urlencoded nested too deeply',
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `a${'[b]'.repeat(50)}=1`,
      },
      { status: 400, code: 'MALFORMED_REQUEST' },
    ],
    [
      'urlencoded with too many parameters',
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: Array.from({ length: 1500 }, (_, i) => `a${i}=1`).join('&'),
      },
      { status: 413, code: 'PAYLOAD_TOO_LARGE' },
    ],
  ])('%s: refused as the caller’s, nothing sent', async (_name, attempt, expected) => {
    const port = await startGateway();

    await hammer(port, attempt, expected);

    expect(received).toHaveLength(0);
    await otherTenantStillServed(port);
  });
});

// ---------------------------------------------------------------------------
// Family 2: nesting
// ---------------------------------------------------------------------------

describe('a body nested too deeply to forward', () => {
  it.each([
    ['POST', objects(10_000)],
    ['PUT', objects(10_000)],
    ['PATCH', objects(10_000)],
    ['DELETE', objects(10_000)],
    ['POST', arrays(100_000)],
    // Deep enough to survive `JSON.stringify` here, and to overflow a recursive
    // schema in a service: the 500 would be counted, so it is never sent.
    ['POST', objects(3_000)],
    ['POST', objects(MAX_FORWARDED_BODY_NESTING + 1)],
    ['POST', arrays(MAX_FORWARDED_BODY_NESTING + 1)],
  ])('%s: the caller’s 400, nothing sent, nothing counted', async (method, body) => {
    const port = await startGateway();

    await hammer(port, deep(method, body), { status: 400, code: 'MALFORMED_REQUEST' });

    expect(received).toHaveLength(0);
    await otherTenantStillServed(port);
  });

  it.each([
    ['at the limit', objects(MAX_FORWARDED_BODY_NESTING)],
    ['arrays at the limit', arrays(MAX_FORWARDED_BODY_NESTING)],
    ['wide and shallow', JSON.stringify({ rows: Array.from({ length: 20_000 }, (_, i) => i) })],
  ])('%s: forwarded unchanged', async (_name, body) => {
    const port = await startGateway();

    expect(await send(port, deep('POST', body))).toMatchObject({ status: 200 });

    expect(received[0]!.body).toEqual(JSON.parse(body));
  });
});

// ---------------------------------------------------------------------------
// Text no service can store: its 500 would be counted
// ---------------------------------------------------------------------------

describe('text PostgreSQL or Prisma would refuse', () => {
  const posted = (body: string): Attempt => deep('POST', body);

  it.each<[string, Attempt]>([
    ['NUL in a value', posted('{"note":"a\\u0000b"}')],
    ['NUL in a nested value', posted('{"a":[{"b":["\\u0000"]}]}')],
    ['NUL in a key', posted('{"a\\u0000":1}')],
    ['a lone high surrogate', posted('{"note":"a\\ud800b"}')],
    ['a lone low surrogate', posted('{"note":"\\udc00"}')],
    ['a lone surrogate in a key', posted('{"\\ud800":1}')],
    ['NUL, DELETE', deep('DELETE', '{"reason":"\\u0000"}')],
    ['NUL in a query', { path: `${USERS}?q=%00` }],
    ['NUL in a path', { path: `${USERS}/a%00b` }],
    [
      'NUL in a query, POST',
      { method: 'POST', path: `${USERS}?q=%00`, headers: JSON_TYPE, body: '{}' },
    ],
  ])('%s: the caller’s 400, nothing sent, nothing counted', async (_name, attempt) => {
    const port = await startGateway();

    await hammer(port, attempt, { status: 400, code: 'MALFORMED_REQUEST' });

    expect(received).toHaveLength(0);
    await otherTenantStillServed(port);
  });

  it.each<[string, Attempt]>([
    ['a valid surrogate pair', posted('{"note":"a\\ud83d\\ude00b"}')],
    ['other control characters', posted('{"note":"a\\u0001\\u007f\\n"}')],
    ['the words of an escape', posted('{"note":"%00 and \\\\u0000"}')],
    ['a query with an encoded percent', { path: `${USERS}?q=%2500` }],
    ['Persian with a ZWNJ', posted('{"note":"می\u200cشود"}')],
  ])('%s: forwarded', async (_name, attempt) => {
    const port = await startGateway();

    expect(await send(port, attempt)).toMatchObject({ status: 200 });

    expect(received).toHaveLength(1);
  });

  it('a GET’s body is never sent, so it is never read', async () => {
    const port = await startGateway();

    expect(await send(port, deep('GET', '{"a":"\\u0000"}'))).toMatchObject({ status: 200 });
  });
});

// ---------------------------------------------------------------------------
// The header budget: the gateway's own headers can tip a request past the service's
// ---------------------------------------------------------------------------

describe('headers that fit the gateway but not the service', () => {
  it('the service’s 431 is an answer: relayed, and nothing counted', async () => {
    const port = await startGateway();
    // Under the 16 KiB both parsers allow, until the gateway's token is added.
    const attempt: Attempt = {
      method: 'POST',
      headers: { ...JSON_TYPE, 'x-pad': 'a'.repeat(16_000) },
      body: '{}',
    };

    await hammer(port, attempt, { status: 431 });

    expect(received).toHaveLength(0);
    await otherTenantStillServed(port);
  });
});

// ---------------------------------------------------------------------------
// Family 3: methods
// ---------------------------------------------------------------------------

describe('a method the gateway does not forward', () => {
  it.each(['TRACE', 'M-SEARCH', 'PROPFIND', 'PURGE', 'LOCK', 'REPORT'])(
    '%s: 405 with `Allow`, nothing sent, nothing counted',
    async (method) => {
      const port = await startGateway();

      await hammer(
        port,
        { method },
        { status: 405, code: 'MALFORMED_REQUEST', allow: FORWARDABLE_METHODS.join(', ') },
      );

      expect(received).toHaveLength(0);
      await otherTenantStillServed(port);
    },
  );

  it.each(FORWARDABLE_METHODS)('%s still reaches the service', async (method) => {
    const port = await startGateway();

    expect(await send(port, { method })).toMatchObject({ status: 200 });

    expect(received.map((r) => r.method)).toEqual([method]);
  });
});

// ---------------------------------------------------------------------------
// Family 4: transport headers
// ---------------------------------------------------------------------------

describe('a header the transport would refuse', () => {
  it('`Expect: 100-continue`: answered by the gateway’s server, never forwarded', async () => {
    const port = await startGateway();

    await hammer(
      port,
      { method: 'POST', headers: { ...JSON_TYPE, expect: '100-continue' }, body: PLAIN },
      { status: 200 },
    );

    expect(received).toHaveLength(THRESHOLD);
    expect(received[0]!.headers.expect).toBeUndefined();
    expect(received[0]!.body).toEqual({ a: 'valid' });
    await otherTenantStillServed(port);
  });

  it.each<[string, Record<string, string>]>([
    ['upgrade', { connection: 'upgrade', upgrade: 'websocket' }],
    ['keep-alive', { 'keep-alive': 'timeout=5' }],
    ['te', { te: 'trailers' }],
    ['transfer-encoding', { 'transfer-encoding': 'chunked' }],
    ['a non-ASCII value', { 'x-note': Buffer.from('é').toString('latin1') }],
  ])('%s: forwarded without a refusal, nothing counted', async (_name, headers) => {
    const port = await startGateway();

    await hammer(port, { headers }, { status: 200 });

    await otherTenantStillServed(port);
  });

  it('whatever Fetch would reject is the 400 of `prepare`, nothing sent or counted', async () => {
    const port = await startGateway();

    await hammer(port, { caller: 'UNSENDABLE' }, { status: 400, code: 'MALFORMED_REQUEST' });

    expect(received).toHaveLength(0);
    await otherTenantStillServed(port);
  });
});

// ---------------------------------------------------------------------------
// The boundary itself
// ---------------------------------------------------------------------------

/** A rejection of the shape fetch gives: `TypeError('fetch failed')`, code on the cause. */
function fetchFailed(code: string): TypeError {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error('from the transport'), { code }),
  });
}

async function openThenCool(port: number): Promise<void> {
  behaviour = 'crash';
  await hammer(port, {}, { status: 500 });
  expect(proxy.circuitStates().identity).toMatchObject({ state: 'OPEN' });
  behaviour = 'ok';
  received.length = 0;
  clock += COOLDOWN_MS + 1;
}

describe('a transport error after the request was marked sent', () => {
  it.each(['UND_ERR_NOT_SUPPORTED', 'UND_ERR_INVALID_ARG'])(
    '%s, Undici’s own refusal: the caller’s 400, a release',
    async (code) => {
      const port = await startGateway();
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      fetchSpy.mockRejectedValue(fetchFailed(code));

      await hammer(port, {}, { status: 400, code: 'MALFORMED_REQUEST' });

      fetchSpy.mockRestore();
      await otherTenantStillServed(port);
    },
  );

  it.each(['UND_ERR_SOMETHING_NEW', 'EMFILE', 'none'])(
    '%s proves nothing: no verdict against the service, and no claim it was not sent',
    async (code) => {
      const port = await startGateway();
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      fetchSpy.mockRejectedValue(code === 'none' ? new Error('odd') : fetchFailed(code));

      await hammer(port, {}, { status: 503, code: 'UPSTREAM_UNAVAILABLE' });

      fetchSpy.mockRestore();
      await otherTenantStillServed(port);
    },
  );

  it('an unproven error keeps the probe’s slot until its deadline: it may have been sent', async () => {
    const port = await startGateway();
    await openThenCool(port);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    fetchSpy.mockRejectedValueOnce(fetchFailed('UND_ERR_SOMETHING_NEW'));

    expect(await send(port)).toMatchObject({ status: 503, code: 'UPSTREAM_UNAVAILABLE' });
    fetchSpy.mockRestore();

    expect(await send(port)).toMatchObject({ status: 503 });
    expect(received).toHaveLength(0);

    clock += 2001;
    expect(await send(port, { caller: 'B' })).toMatchObject({ status: 200 });
    expect(proxy.circuitStates().identity).toMatchObject({ state: 'CLOSED' });
  });

  it('Undici’s refusal gives the probe’s slot straight back', async () => {
    const port = await startGateway();
    await openThenCool(port);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    fetchSpy.mockRejectedValueOnce(fetchFailed('UND_ERR_NOT_SUPPORTED'));

    expect(await send(port)).toMatchObject({ status: 400 });
    fetchSpy.mockRestore();

    expect(await send(port)).toMatchObject({ status: 200 });
    expect(proxy.circuitStates().identity).toMatchObject({ state: 'CLOSED' });
  });
});

describe('the probe slot', () => {
  it.each<[string, Attempt, number]>([
    ['TRACE', { method: 'TRACE' }, 405],
    ['a deep body', deep('POST', objects(10_000)), 400],
    ['a NUL in a body', deep('POST', '{"a":"\\u0000"}'), 400],
    ['a NUL in a query', { path: `${USERS}?q=%00` }, 400],
    ['a corrupt body', encoded('gzip', 'not gzip'), 400],
  ])('%s does not take it, and does not reopen the circuit', async (_name, attempt, status) => {
    const port = await startGateway();
    await openThenCool(port);

    expect((await send(port, attempt)).status).toBe(status);

    expect(received).toHaveLength(0);
    expect(await send(port)).toMatchObject({ status: 200 });
    expect(proxy.circuitStates().identity).toMatchObject({ state: 'CLOSED' });
  });
});

// ---------------------------------------------------------------------------
// Controls: what the breaker exists for still opens it
// ---------------------------------------------------------------------------

describe('while the circuit is open', () => {
  it.each<[string, Attempt, number]>([
    ['TRACE', { method: 'TRACE' }, 405],
    ['a deep body', deep('POST', objects(10_000)), 400],
  ])('%s is still the caller’s own 4xx, and moves nothing', async (_name, attempt, status) => {
    const port = await startGateway();
    behaviour = 'crash';
    await hammer(port, {}, { status: 500 });
    behaviour = 'ok';
    clock += COOLDOWN_MS + 1;

    expect((await send(port, attempt)).status).toBe(status);

    // Past the cooldown, and still OPEN: only a request that can be sent starts the probe.
    expect(proxy.circuitStates().identity).toMatchObject({ state: 'OPEN' });
  });
});

describe('genuine upstream failures still count', () => {
  async function opened(port: number): Promise<void> {
    expect(proxy.circuitStates().identity).toMatchObject({ state: 'OPEN', open: true });
    received.length = 0;
    expect(await send(port, { caller: 'B' })).toMatchObject({
      status: 503,
      code: 'UPSTREAM_UNAVAILABLE',
    });
    expect(received).toHaveLength(0);
  }

  it('a service answering 500', async () => {
    const port = await startGateway();
    behaviour = 'crash';

    await hammer(port, {}, { status: 500 });

    await opened(port);
  });

  it('a service that cuts the connection (UND_ERR_SOCKET)', async () => {
    const port = await startGateway();
    behaviour = 'cut';

    await hammer(port, {}, { status: 503 });

    await opened(port);
  });

  it('an answer cut off once it had begun, whatever the error says', async () => {
    const port = await startGateway();
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    fetchSpy.mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('no code at all'));
            },
          }),
        ),
    );

    await hammer(port, {}, { status: 503 });

    fetchSpy.mockRestore();
    await opened(port);
  });

  it('a service nobody answers for (ECONNREFUSED)', async () => {
    const closed = await listening(ServiceModule);
    await closed.app.close();
    const port = await startGateway(closed.port);

    await hammer(port, {}, { status: 503 });

    expect(proxy.circuitStates().identity).toMatchObject({ state: 'OPEN', open: true });
  });

  it.each([
    'ETIMEDOUT',
    'EHOSTUNREACH',
    'ENOTFOUND',
    'UND_ERR_CONNECT_TIMEOUT',
    'HPE_INVALID_CONSTANT',
  ])('%s', async (code) => {
    const port = await startGateway();
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    fetchSpy.mockRejectedValue(fetchFailed(code));

    await hammer(port, {}, { status: 503 });

    fetchSpy.mockRestore();
    await opened(port);
  });
});
