import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AUTH_OPTIONS,
  InternalTokenService,
  OutboxRelay,
  RastaError,
  type AuthGuardOptions,
  type TokenVerifier,
} from '@rasta/nest-common';
import { mintTestInternalToken } from '@rasta/testing';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { ulid } from 'ulid';
import { AppModule } from '../src/app.module';
import { InMemoryEventPublisher, KafkaEventPublisher } from '../src/outbox/kafka.publisher';
import { OrganizationService } from '../src/organization/organization.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { asActor, databaseUrl } from './helpers';

/**
 * The provider side of the one question construction-service asks this
 * service (Q-70 (7), decided 2026-09-26): is organization T the one my token
 * is signed for, or beneath it?
 *
 * Booted from the **real** `AppModule`, with the real auth guard and a real
 * HS256 internal token — the same token construction-service mints — so the
 * contract proven here is the one a deployment answers:
 *
 *   construction-service token signed for U, GET /v1/organizations/T
 *     T is U, or beneath U   → 200 { id: T, hierarchyVersion }, and nothing else
 *     anything else          → 404
 *   service outside the hierarchy allowlist → 403
 *
 * construction-service's consumer test (`organization-directory.int-spec.ts`)
 * holds its client to exactly these answers. Only the Kafka publisher and the
 * relay are replaced (outbox rows are still written); the user token verifier
 * is a claims stub, because only the unchanged person path uses it.
 */

const SECRET = randomBytes(24).toString('hex');
const SERVICE_NAME = 'organization-service';

const inertRelay = { start: () => undefined, stop: async () => undefined };

interface TestClaims {
  sub: string;
  organizationId: string;
  // ADR-060 requires an organization role even for a platform administrator.
  tenantRoles: string[];
  realmRoles?: string[];
}

const bearer = (claims: TestClaims) =>
  `Bearer test.${Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')}`;

function serviceToken(callerService: string, organizationId: string): Promise<string> {
  return mintTestInternalToken(
    { secret: SECRET, issuer: 'rasta-internal', ttlSeconds: 300 },
    callerService,
    SERVICE_NAME,
    'SERVICE',
    organizationId,
  );
}

describe('GET /v1/organizations/:id for construction-service (Q-70 (7) contract)', () => {
  let app: INestApplication;
  let union: string;
  let county: string;
  let dehyari: string;
  let stranger: string;

  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl();
    process.env.OIDC_ISSUER_URL ??= 'http://contract.invalid/realms/rasta';
    process.env.OIDC_JWKS_URI ??= 'http://contract.invalid/realms/rasta/certs';
    process.env.OIDC_AUDIENCE ??= 'rasta-api';
    process.env.INTERNAL_TOKEN_SECRET = SECRET;
    process.env.KAFKA_BROKERS ??= 'localhost:9092';
    // Nothing built here reaches the broker (the relay and consumers are
    // inert), so the app may be built without this service's broker
    // credential: the explicit opt-out, honoured only under NODE_ENV test
    // (RUN-006). A suite that does reach the broker authenticates.
    process.env.KAFKA_ALLOW_PLAINTEXT ??= 'true';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(KafkaEventPublisher)
      .useValue(new InMemoryEventPublisher())
      .overrideProvider(OutboxRelay)
      .useValue(inertRelay)
      .overrideProvider(AUTH_OPTIONS)
      .useFactory({
        factory: (): AuthGuardOptions => ({
          serviceName: SERVICE_NAME,
          internalTokens: new InternalTokenService(SECRET, 'rasta-internal', 300),
          tokenVerifier: {
            verifyUserToken: async (token: string) => {
              const [prefix, encoded] = token.split('.');
              if (prefix !== 'test' || !encoded) throw RastaError.unauthenticated('Malformed');
              const claims = JSON.parse(
                Buffer.from(encoded, 'base64url').toString('utf8'),
              ) as TestClaims;
              return {
                sub: claims.sub,
                rastaUserId: `USR-CONTRACT-${ulid().slice(-8)}`,
                organizationId: claims.organizationId,
                organizationIds: [claims.organizationId],
                organizationRoles: claims.tenantRoles.map(
                  (role) => `${claims.organizationId}:${role}`,
                ),
                roles: claims.realmRoles ?? [],
                username: 'contract-test',
                expiresAt: Date.now() + 60_000,
              };
            },
          } as unknown as TokenVerifier,
        }),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    await app.init();

    // union → county → dehyari, and an unrelated root.
    const organizations = moduleRef.get(OrganizationService);
    const create = (name: string, type: string, parentId?: string) =>
      asActor({ organizationId: 'ORG-CONTRACT-OPERATOR', roles: ['SYSTEM_ADMIN'] }, () =>
        organizations.create({
          name,
          type,
          metadata: {},
          ...(parentId ? { parentId } : {}),
        } as never),
      );
    union = (await create(`اتحادیه آزمون ${ulid().slice(-6)}`, 'UNION')).id;
    county = (await create('شهرستان آزمون', 'GOVERNMENT', union)).id;
    dehyari = (await create('دهیاری آزمون', 'DEHYARI', county)).id;
    stranger = (await create('سازمان بیرونی', 'COMPANY')).id;
  });

  afterAll(async () => {
    const prisma = app?.get(PrismaService);
    if (prisma && union) {
      await prisma.client.$executeRawUnsafe(
        `DELETE FROM organization WHERE id IN ($1, $2, $3, $4)`,
        dehyari,
        county,
        union,
        stranger,
      );
    }
    await app?.close();
  });

  it('answers { id, hierarchyVersion } — and nothing more — for a descendant two levels down', async () => {
    const token = await serviceToken('construction-service', union);
    const response = await http()
      .get(`/v1/organizations/${dehyari}`)
      .set('x-internal-token', token)
      .expect(200);
    expect(response.body).toEqual({ id: dehyari, hierarchyVersion: expect.any(Number) });
  });

  it('answers { id, hierarchyVersion } for a direct child and for the signed organization itself', async () => {
    const token = await serviceToken('construction-service', union);
    for (const id of [county, union]) {
      const response = await http()
        .get(`/v1/organizations/${id}`)
        .set('x-internal-token', token)
        .expect(200);
      expect(response.body).toEqual({ id, hierarchyVersion: expect.any(Number) });
    }
  });

  it('a move raises the version of the moved organization and every descendant to one value above every earlier one, and the event carries it (D-050)', async () => {
    const organizations = app.get(OrganizationService);
    const prisma = app.get(PrismaService);
    const operator = <T>(fn: () => Promise<T>) =>
      asActor({ organizationId: 'ORG-CONTRACT-OPERATOR', roles: ['SYSTEM_ADMIN'] }, fn);
    const county2 = (
      await operator(() =>
        organizations.create({
          name: 'شهرستان دوم',
          type: 'GOVERNMENT',
          metadata: {},
          parentId: union,
        } as never),
      )
    ).id;
    const village = (
      await operator(() =>
        organizations.create({
          name: 'آبادی',
          type: 'DEHYARI',
          metadata: {},
          parentId: dehyari,
        } as never),
      )
    ).id;
    try {
      const token = await serviceToken('contract-service', union);
      const versionOf = async (id: string) =>
        (await http().get(`/v1/organizations/${id}`).set('x-internal-token', token).expect(200))
          .body.hierarchyVersion as number;
      const before = { dehyari: await versionOf(dehyari), village: await versionOf(village) };
      const untouched = await versionOf(county);

      await operator(() => organizations.move(dehyari, { parentId: county2, reason: 'rezoned' }));

      const after = { dehyari: await versionOf(dehyari), village: await versionOf(village) };
      // One value for the root and its descendant, above everything there was.
      expect(after.dehyari).toBe(after.village);
      expect(after.dehyari).toBeGreaterThan(Math.max(before.dehyari, before.village));
      expect(after.dehyari).toBeGreaterThan(untouched);
      // An organization whose ancestry did not change keeps its version.
      expect(await versionOf(county)).toBe(untouched);

      const rows = await prisma.client.outboxMessage.findMany({
        where: { eventName: 'ORGANIZATION_MOVED', aggregateId: dehyari },
      });
      expect(rows).toHaveLength(1);
      // The outbox row holds the whole envelope; the event's own payload is inside it.
      expect((rows[0]!.payload as { payload: unknown }).payload).toMatchObject({
        organizationId: dehyari,
        hierarchyVersion: after.dehyari,
      });

      // A second move is strictly higher again, for the same two.
      await operator(() => organizations.move(dehyari, { parentId: county, reason: 'back' }));
      expect(await versionOf(village)).toBeGreaterThan(after.village);
    } finally {
      await prisma.client.$executeRawUnsafe(
        `UPDATE organization SET parent_id = $1 WHERE id = $2`,
        county,
        dehyari,
      );
      await prisma.client.$executeRawUnsafe(
        `DELETE FROM organization WHERE id IN ($1, $2)`,
        village,
        county2,
      );
    }
  });

  it('answers 404 for an organization outside the signed subtree, and for one that does not exist', async () => {
    const token = await serviceToken('construction-service', union);
    for (const id of [stranger, 'ORG-DOES-NOT-EXIST']) {
      const response = await http()
        .get(`/v1/organizations/${id}`)
        .set('x-internal-token', token)
        .expect(404);
      expect(JSON.stringify(response.body)).not.toContain('آزمون');
    }
  });

  it('answers 404 upward: a descendant is never "within" its own descendant', async () => {
    const token = await serviceToken('construction-service', dehyari);
    await http().get(`/v1/organizations/${union}`).set('x-internal-token', token).expect(404);
  });

  it('answers contract-service the same question the same way (ADR-068 § 5): { id } within, 404 outside', async () => {
    const token = await serviceToken('contract-service', union);
    const within = await http()
      .get(`/v1/organizations/${dehyari}`)
      .set('x-internal-token', token)
      .expect(200);
    expect(within.body).toEqual({ id: dehyari, hierarchyVersion: expect.any(Number) });
    // "Outside" is this service's own error body, not merely the status: contract-service reads
    // only this body as "not within", and any other 404 (a proxy's, a missing route's) as
    // unavailable — a valid policy is never suspended on an infrastructure error.
    const outside = await http()
      .get(`/v1/organizations/${stranger}`)
      .set('x-internal-token', token)
      .expect(404);
    expect(outside.body).toMatchObject({ code: 'NOT_FOUND', message: 'Organization not found' });
    const downward = await serviceToken('contract-service', dehyari);
    const upward = await http()
      .get(`/v1/organizations/${union}`)
      .set('x-internal-token', downward)
      .expect(404);
    expect(upward.body).toMatchObject({ code: 'NOT_FOUND', message: 'Organization not found' });
    // And only that route: contract-service reads nothing else here.
    await http()
      .get(`/v1/organizations/${union}/subtree`)
      .set('x-internal-token', token)
      .expect(403);
  });

  it.each([['economic-service'], ['marketplace-service'], ['procurement-service']])(
    'answers %s with { id, hierarchyVersion } within, its own 404 outside and upward',
    async (caller) => {
      const token = await serviceToken(caller, union);
      for (const id of [union, county, dehyari]) {
        const correlation = ulid();
        const within = await http()
          .get(`/v1/organizations/${id}`)
          .set('x-internal-token', token)
          .set('x-correlation-id', correlation)
          .expect(200)
          .expect('x-correlation-id', correlation);
        expect(within.body).toEqual({ id, hierarchyVersion: expect.any(Number) });
      }
      const outside = await http()
        .get(`/v1/organizations/${stranger}`)
        .set('x-internal-token', token)
        .expect(404);
      expect(outside.body).toMatchObject({ code: 'NOT_FOUND', message: 'Organization not found' });
      const downward = await serviceToken(caller, dehyari);
      const upward = await http()
        .get(`/v1/organizations/${union}`)
        .set('x-internal-token', downward)
        .expect(404);
      expect(upward.body).toMatchObject({ code: 'NOT_FOUND', message: 'Organization not found' });
      // And only that route.
      await http()
        .get(`/v1/organizations/${union}/subtree`)
        .set('x-internal-token', token)
        .expect(403);
    },
  );

  it('refuses a service outside the hierarchy allowlist (403)', async () => {
    const token = await serviceToken('fleet-service', union);
    await http().get(`/v1/organizations/${dehyari}`).set('x-internal-token', token).expect(403);
  });

  it('refuses a service token on every other route (403)', async () => {
    const token = await serviceToken('construction-service', union);
    for (const path of [
      `/v1/organizations/${dehyari}/ancestors`,
      `/v1/organizations/${union}/children`,
      `/v1/organizations/${union}/subtree`,
      '/v1/organizations',
    ]) {
      await http().get(path).set('x-internal-token', token).expect(403);
    }
  });

  it('rejects a global role without a tenant role in the active organization', async () => {
    const token = bearer({
      sub: 'sub-contract',
      organizationId: union,
      tenantRoles: [],
      realmRoles: ['SYSTEM_ADMIN'],
    });
    const response = await http()
      .get(`/v1/organizations/${dehyari}`)
      .set('authorization', token)
      .expect(403);
    expect(response.body).toMatchObject({ code: 'TENANT_MISMATCH' });
  });

  it('returns the full record to a person with an active membership', async () => {
    const response = await http()
      .get(`/v1/organizations/${dehyari}`)
      .set(
        'authorization',
        bearer({
          sub: 'sub-contract',
          organizationId: union,
          tenantRoles: ['ORGANIZATION_ADMIN'],
          realmRoles: ['SYSTEM_ADMIN'],
        }),
      )
      .expect(200);
    expect(response.body).toMatchObject({ id: dehyari, name: 'دهیاری آزمون' });
  });
});
