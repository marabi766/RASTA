import { NestApplication, NestFactory } from '@nestjs/core';
import { loadProvinceProfile } from '@rasta/config';
import { installGracefulShutdown, RastaError, TokenVerifier } from '@rasta/nest-common';
import { initTelemetry, shutdownTelemetry } from '@rasta/observability';
import request from 'supertest';
import activation from '../../../packages/config/province-activation.fixture.json';
import { AppModule } from '../src/app.module';
import { loadGatewayEnv, type GatewayEnv } from '../src/config/env';
import type { RateLimitRule } from '../src/proxy/rate-limiter';
import { GATEWAY_ENV, PROVINCE_PROFILE } from '../src/tokens';
import { testGatewayBase, testGatewaySource, testProfile } from './province';

jest.mock('../src/proxy/rate-limiter', () => ({
  RateLimiter: jest.fn(() => ({
    consume: async (_scope: string, _id: string, { limit }: RateLimitRule) => ({
      allowed: true,
      limit,
      remaining: limit - 1,
      resetAt: 0,
      retryAfterSeconds: 0,
    }),
  })),
}));
jest.mock('@rasta/config', () => {
  const config = jest.requireActual<typeof import('@rasta/config')>('@rasta/config');
  return {
    ...config,
    loadProvinceProfile: jest.fn(config.loadProvinceProfile),
    allowsDeveloperTooling: () => false,
  };
});
jest.mock('@rasta/observability', () => ({
  ...jest.requireActual<typeof import('@rasta/observability')>('@rasta/observability'),
  initTelemetry: jest.fn(),
  shutdownTelemetry: jest.fn(),
}));
jest.mock('@rasta/nest-common', () => ({
  ...jest.requireActual<typeof import('@rasta/nest-common')>('@rasta/nest-common'),
  bootstrapLogger: () => false,
  installNestLogger: jest.fn(),
  installGracefulShutdown: jest.fn(),
  logFatal: jest.fn(),
}));

afterEach(() => jest.restoreAllMocks());

it('keeps the validated purchasing profile and upstreams through gateway startup', async () => {
  const purchasing = { ...testProfile, modules: ['parts', 'procurement', 'rfq'] };
  jest.replaceProperty(process, 'env', {
    ...testGatewaySource(),
    RASTA_PROVINCE_PROFILE: JSON.stringify(purchasing),
  });
  // A second read would silently switch to a different valid deployment.
  jest.mocked(initTelemetry).mockImplementationOnce(() => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ ...testProfile, modules: ['rewards'] });
    process.env.ECONOMIC_SERVICE_URL = 'http://changed:3000';
    return undefined;
  });
  jest.spyOn(process, 'exit').mockImplementation(jest.fn<never, Parameters<typeof process.exit>>());
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const listen = jest.spyOn(NestApplication.prototype, 'listen').mockResolvedValue(undefined);

  await import('../src/main');
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(listen).toHaveBeenCalledTimes(1);
  const app = listen.mock.contexts[0] as NestApplication;
  try {
    await app.init();
    expect(process.exit).not.toHaveBeenCalled();
    expect(loadProvinceProfile).toHaveBeenCalledTimes(1);
    const env = app.get<GatewayEnv>(GATEWAY_ENV);
    expect(app.get(PROVINCE_PROFILE)).toBe(env.profile);
    expect(env.profile).toEqual(purchasing);
    expect(env.upstreams).toMatchObject({
      MARKETPLACE_SERVICE_URL: 'http://marketplace:3000',
      PROCUREMENT_SERVICE_URL: 'http://procurement:3000',
      ECONOMIC_SERVICE_URL: 'http://economic:3000',
    });
    expect(installGracefulShutdown).toHaveBeenCalledTimes(1);
    expect(installGracefulShutdown).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        afterClose: shutdownTelemetry,
        timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
      }),
    );
  } finally {
    await app.close();
  }
});

it('opens RFQ on the existing procurement upstream only after activating the export', async () => {
  const current = loadGatewayEnv({
    ...testGatewaySource(),
    RASTA_PROVINCE_PROFILE: JSON.stringify(activation.withoutRfq),
  });
  // The planner test pins this exact export. Only the current service URLs are available.
  jest.replaceProperty(process, 'env', {
    ...testGatewayBase,
    ...current.upstreams,
    RASTA_PROVINCE_PROFILE: JSON.stringify(activation.source) + '\n',
  });
  const buyer = {
    authorization: 'Bearer test-buyer-a',
    'x-organization-id': 'ORG_A',
    // Caller-supplied identity and role headers must lose to verified claims.
    'x-user-id': 'USR_B',
    'x-user-roles': 'ORGANIZATION_ADMIN',
  };
  const foreign = { ...buyer, 'x-organization-id': 'ORG_B' };
  jest.spyOn(TokenVerifier.prototype, 'verifyUserToken').mockImplementation(async (token) => {
    if (token !== 'test-buyer-a') throw RastaError.unauthenticated('Unknown test token');
    return {
      sub: 'subject-a',
      rastaUserId: 'USR_A',
      organizationId: 'ORG_A',
      organizationIds: ['ORG_A'],
      organizationRoles: ['ORG_A:PROCUREMENT_USER'],
      roles: [],
      expiresAt: Date.now() + 60_000,
    };
  });
  const transport = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (init?.method === 'GET') return new Response(null, { status: 204 });
    // Exercise forwarding and error propagation without simulating RFQ creation.
    return Response.json(
      {
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'Request refused',
        correlationId: 'test-rfq-conflict',
        timestamp: '2026-01-01T00:00:00Z',
      },
      { status: 409 },
    );
  });

  function expectForwarded(
    method: 'GET' | 'POST',
    target: string,
    key: string | null = null,
  ): void {
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe(target);
    expect(init?.method).toBe(method);
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe(buyer.authorization);
    expect(headers.get('x-organization-id')).toBe('ORG_A');
    expect(headers.get('x-user-id')).toBe('USR_A');
    expect(headers.get('x-user-roles')).toBe('PROCUREMENT_USER');
    expect(headers.get('idempotency-key')).toBe(key);
    transport.mockClear();
  }

  async function checkAccess(env: GatewayEnv, rfqEnabled: boolean): Promise<void> {
    const app = await NestFactory.create(AppModule.forRoot(env), {
      logger: false,
      abortOnError: false,
    });
    try {
      await app.init();
      const api = request(app.getHttpServer());
      const rfqs = ['/v1/rfqs', '/v1/rfqs/RFQ_1'];
      for (const path of rfqs) {
        await api.get(path).expect(401);
        await api.get(path).set('authorization', 'Bearer test-invalid').expect(401);
        await api
          .get(path)
          .set(foreign)
          .expect(403)
          .expect(({ body }) => expect(body.code).toBe('TENANT_MISMATCH'));
        if (!rfqEnabled) {
          await api
            .get(path)
            .set(buyer)
            .expect(403)
            .expect(({ body }) => expect(body.code).toBe('FORBIDDEN'));
        }
      }
      const create = '/v1/aggregations/A1/rfq';
      const key = 'test-rfq-from-aggregation';
      await api.post(create).set('idempotency-key', key).expect(401);
      await api
        .post(create)
        .set(foreign)
        .set('idempotency-key', key)
        .expect(403)
        .expect(({ body }) => expect(body.code).toBe('TENANT_MISMATCH'));
      await api
        .post(create)
        .set(buyer)
        .expect(400)
        .expect(({ body }) => expect(body.code).toBe('VALIDATION_FAILED'));
      expect(transport).not.toHaveBeenCalled();

      await api.get('/v1/orders').set(buyer).expect(204);
      expectForwarded('GET', 'http://marketplace:3000/v1/orders');
      const procurement = 'http://procurement:3000';
      await api.get('/v1/aggregations').set(buyer).expect(204);
      expectForwarded('GET', procurement + '/v1/aggregations');
      const keyed = api.post(create).set(buyer).set('idempotency-key', key);
      if (!rfqEnabled) {
        await keyed.expect(403).expect(({ body }) => expect(body.code).toBe('FORBIDDEN'));
        expect(transport).not.toHaveBeenCalled();
        return;
      }
      await keyed
        .expect(409)
        .expect(({ body }) => expect(body.code).toBe('IDEMPOTENCY_KEY_REUSED'));
      expectForwarded('POST', procurement + create, key);
      for (const path of rfqs) {
        await api.get(path).set(buyer).expect(204);
        expectForwarded('GET', procurement + path);
      }
    } finally {
      await app.close();
    }
  }

  await checkAccess(current, false);
  const active = loadGatewayEnv();
  expect(active.upstreams).toStrictEqual(current.upstreams);
  await checkAccess(active, true);
});
