import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  InternalHttpClient,
  InternalTokenService,
  RequestContextMiddleware,
  RolesGuard,
  type AuthGuardOptions,
  type InternalGrant,
  type TokenVerifier,
} from '@rasta/nest-common';
import request from 'supertest';
import { z } from 'zod';
import { SERVICE_NAME } from '../config/env';
import { OrganizationController } from './organization.controller';
import type { OrganizationRepository } from './organization.repository';
import { OrganizationService } from './organization.service';

const ROOT = 'ORG_A';
const grant = {
  from: 'procurement-service',
  to: 'organization-service',
  purpose: 'SERVICE',
} as const;
const signed = { ...grant, organizationId: ROOT };
const route = '/v1/organizations';

// Exercise both ends of a signed HTTP exchange. Only the snapshot lookup is
// synthetic here. The AppModule suite exercises the actual PostgreSQL tree.
describe('procurement hierarchy confirmation', () => {
  const versions = new Map([
    [ROOT, 7n],
    ['ORG_CHILD', 23n],
    ['ORG_GRANDCHILD', 42n],
  ]);
  const snapshot = {};
  const repository = {
    readSnapshot: async <T>(read: (db: unknown) => Promise<T>): Promise<T> => read(snapshot),
    withinVersion: jest.fn(async (root: string, id: string) =>
      root === ROOT ? (versions.get(id) ?? null) : null,
    ),
  };
  const tokens = new InternalTokenService(randomBytes(24).toString('hex'), 'rasta-internal', 300);
  const client = new InternalHttpClient(tokens);
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [OrganizationController],
      providers: [
        {
          provide: OrganizationService,
          useValue: new OrganizationService(repository as unknown as OrganizationRepository, {
            maxDepth: 10,
            policySetterRoles: [],
          }),
        },
        {
          provide: AUTH_OPTIONS,
          useValue: {
            serviceName: SERVICE_NAME,
            internalTokens: tokens,
            tokenVerifier: { verifyUserToken: jest.fn() } as unknown as TokenVerifier,
          } satisfies AuthGuardOptions,
        },
        {
          provide: EXCEPTION_FILTER_LOGGER,
          useValue: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    const middleware = new RequestContextMiddleware();
    app.use(middleware.use.bind(middleware));
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(async () => app?.close());

  async function lookup(id: string, context: InternalGrant = signed): Promise<Response> {
    const sender = await client.authorize(context);
    return sender.send(`${base}${route}/${id}`, { method: 'GET' });
  }

  it.each([...versions])(
    'returns only the requested id and its snapshot version for %s',
    async (id, version) => {
      const response = await lookup(id);
      expect(response.status).toBe(200);
      z.object({ id: z.literal(id), hierarchyVersion: z.literal(Number(version)) })
        .strict()
        .parse(await response.json());
      expect(repository.withinVersion).toHaveBeenCalledWith(ROOT, id, snapshot);
    },
  );

  it.each([
    ['foreign', 'ORG_B', signed],
    ['missing', 'ORG_UNKNOWN', signed],
    ['ancestor', ROOT, { ...grant, organizationId: 'ORG_CHILD' }],
    ['unsigned tenant', ROOT, grant],
  ] as const)('returns the same opaque 404 for %s', async (_, id, context) => {
    const response = await lookup(id, context);
    expect(response.status).toBe(404);
    z.object({
      code: z.literal('NOT_FOUND'),
      message: z.literal('Organization not found'),
      path: z.literal(`${route}/${id}`),
      timestamp: z.string().datetime(),
      correlationId: z.string(),
      traceId: z.string().optional(),
    })
      .strict()
      .parse(await response.json());
    if ('organizationId' in context) {
      expect(repository.withinVersion).toHaveBeenCalledWith(context.organizationId, id, snapshot);
    } else {
      expect(repository.withinVersion).not.toHaveBeenCalled();
    }
  });

  it('refuses a correctly scoped token signed with an unrelated key', async () => {
    const otherTokens = new InternalTokenService(
      randomBytes(24).toString('hex'),
      'rasta-internal',
      300,
    );
    const sender = await new InternalHttpClient(otherTokens).authorize(signed);
    const response = await sender.send(`${base}${route}/${ROOT}`, { method: 'GET' });
    expect(response.status).toBe(401);
    expect(repository.withinVersion).not.toHaveBeenCalled();
  });

  it('rejects invalid credentials before reading the tree', async () => {
    await request(app.getHttpServer()).get(`${route}/${ROOT}`).expect(401);
    await request(app.getHttpServer())
      .get(`${route}/${ROOT}`)
      .set('x-internal-token', 'malformed')
      .expect(401);
    expect((await lookup(ROOT, { ...signed, to: 'identity-service' })).status).toBe(401);
    expect((await lookup(ROOT, { ...grant, purpose: 'RELAY' })).status).toBe(401);
    expect((await lookup(ROOT, { ...signed, from: 'procurement-service-other' })).status).toBe(403);
    expect(repository.withinVersion).not.toHaveBeenCalled();
  });

  it('rejects a tenant header that contradicts the signed claim', async () => {
    const sender = await client.authorize(signed);
    const response = await sender.send(`${base}${route}/ORG_B`, {
      method: 'GET',
      headers: { 'x-organization-id': 'ORG_B' },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'SERVICE_TENANT_CONTEXT_INVALID' });
    expect(repository.withinVersion).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', ''],
    ['GET', `/${ROOT}/subtree`],
    ['GET', `/${ROOT}/procurement-thresholds`],
    ['PATCH', `/${ROOT}`],
  ])('does not authorize %s organizations%s', async (method, suffix) => {
    const sender = await client.authorize(signed);
    const response = await sender.send(`${base}${route}${suffix}`, { method });
    expect(response.status).toBe(403);
    expect(repository.withinVersion).not.toHaveBeenCalled();
  });
});
