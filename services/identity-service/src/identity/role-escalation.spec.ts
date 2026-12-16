import 'reflect-metadata';
import {
  Module,
  VersioningType,
  type INestApplication,
  type MiddlewareConsumer,
  type NestModule,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import request from 'supertest';
import {
  AllExceptionsFilter,
  AuthGuard,
  AUTH_OPTIONS,
  EXCEPTION_FILTER_LOGGER,
  InternalTokenService,
  RequestContextMiddleware,
  getContext,
  RolesGuard,
  type AuthGuardOptions,
  type TokenVerifier,
  type UserClaims,
} from '@rasta/nest-common';
import {
  MembershipController,
  RegistrationController,
  UserController,
} from './identity.controller';
import { IdentityService } from './identity.service';
import { IdentityRepository } from './identity.repository';
import { KeycloakAdminClient } from '../keycloak/keycloak.client';
import { KeycloakProjector } from '../keycloak/keycloak.projector';
import { KeycloakWriteFences } from '../keycloak/keycloak-write-fence';
import { TEST_ORG_A } from '@rasta/testing';
import { DEFAULT_ROLE_GRANT_POLICY, ROLE_GRANT_POLICY } from './role-grants';
import { DEFAULT_PROVISIONING_SCOPE_POLICY, PROVISIONING_SCOPE_POLICY } from './provisioning-scope';

/**
 * The privilege escalation, performed.
 *
 * Every test here is a request a real attacker could send: a real token
 * through the real `AuthGuard` and `RolesGuard`, into the real controller and
 * the real `IdentityService`, with only the database and Keycloak replaced.
 * Nothing stubs the thing under test — a test that asserts `grantableRoles()`
 * returns the right array proves the ladder function works, not that the hole
 * is closed, and the hole was never in the ladder function.
 *
 * ## What was possible before this
 *
 * `@Roles('ORGANIZATION_ADMIN', 'UNION_ADMIN')` decided *may this kind of user
 * change roles*. Nothing decided *which roles*. So the first test below —
 * `ORGANIZATION_ADMIN` posting `roles: ['SYSTEM_ADMIN']` to their **own**
 * membership, which is inside their own tenant, so every tenant check passes —
 * returned `200` and a role that `RolesGuard.SUPER_ROLE` honours on every
 * service on the platform. One request, from any organization administrator.
 *
 * `docs/09` § RBAC threat **I2** ("ارتقای سطح دسترسی با دستکاری نقش") lists the
 * control as "تخصیص نقش فقط توسط ORGANIZATION_ADMIN+ · هر تغییر در Audit ·
 * **تست مجوزدهی**". The first clause was the route guard, the second the
 * `ROLE_ASSIGNED`/`ROLE_REVOKED` events. This file is the third.
 *
 * ## Why the legitimate cases are here too
 *
 * A ladder that refuses everything would pass every attack test and break the
 * product. Each refusal below is paired with the grant it must not touch.
 */

const SECRET = 'identity_unit_test_internal_secret_32_chars!';
const ISSUER = 'rasta-internal';
/** A real seed-format id: the DTOs validate it, so a placeholder would be
 *  refused as malformed before any authorization decision was reached. */
const ORG_A = TEST_ORG_A;

/** An organization the caller has no authority over. */
const ORG_B = 'ORG_01JBQ8Z4K7M2N5P8R1T3V6X9YB';

/** What the unscoped lookups should pretend to find, per test. */
const lookups = { user: true as boolean, membership: false as boolean };

const ADMIN_USER = 'USR_admin';
/** The attacker's own membership — their organization, their row. */
const OWN_MEMBERSHIP = 'MBR_own';
/** A membership held by the platform operator inside the attacker's tenant. */
const OPERATOR_MEMBERSHIP = 'MBR_operator';
const TARGET_USER = 'USR_colleague';
const REGISTRATION = 'REG_pending';

const userTokens = new Map<string, UserClaims>();

function userToken(name: string, roles: string[]): string {
  const token = `user-${name}-${roles.join('.')}`;
  userTokens.set(token, {
    sub: `kc-${name}`,
    rastaUserId: `USR_${name}`,
    organizationId: ORG_A,
    organizationIds: [ORG_A],
    roles,
    // Tenant admission requires an organization role even for realm admins.
    organizationRoles: roles
      .filter((role) => role !== 'SYSTEM_ADMIN')
      .map((role) => `${ORG_A}:${role}`),
    expiresAt: Date.now() + 60_000,
  });
  return token;
}

/** The attacker: an ordinary organization administrator, nothing more. */
const orgAdmin = () => `Bearer ${userToken('admin', ['ORGANIZATION_ADMIN'])}`;
const unionAdmin = () => `Bearer ${userToken('union', ['UNION_ADMIN'])}`;
const systemAdmin = () => `Bearer ${userToken('system', ['SYSTEM_ADMIN', 'OPERATOR'])}`;
const operator = () => `Bearer ${userToken('operator', ['OPERATOR'])}`;

/**
 * A verified token that resolves **no** organization — no `org_id`, no
 * `org_ids`. Reachable in practice: the guard falls back to the IdP subject
 * for an account carrying none of the platform's claims (ADR-060 § Context).
 */
function tokenWithoutOrganization(name: string, roles: string[]): string {
  const token = `user-noorg-${name}-${roles.join('.')}`;
  userTokens.set(token, {
    sub: `kc-${name}`,
    rastaUserId: `USR_${name}`,
    organizationIds: [],
    roles,
    // No organization, so no organization-bound role either (ADR-060). The
    // guard then drops every realm role but SYSTEM_ADMIN, which is exactly the
    // caller these cases describe.
    organizationRoles: [],
    expiresAt: Date.now() + 60_000,
  });
  return `Bearer ${token}`;
}

const tokenVerifier = {
  verifyUserToken: async (token: string) => {
    const claims = userTokens.get(token);
    if (!claims) throw new Error('unknown test token');
    return claims;
  },
} as unknown as TokenVerifier;

const internalTokens = new InternalTokenService(SECRET, ISSUER, 300);

// ---------------------------------------------------------------------------
// The database, reduced to what these paths read and write.
//
// `writes` is the assertion that matters on every refusal: a refusal that
// still wrote the row is not a refusal.
// ---------------------------------------------------------------------------

interface Write {
  model: string;
  roles?: string[];
  status?: string;
}

const writes: Write[] = [];

function membershipRow(id: string, roles: string[]) {
  return {
    id,
    userId: id === OWN_MEMBERSHIP ? ADMIN_USER : 'USR_other',
    organizationId: ORG_A,
    roles,
    status: 'ACTIVE',
    validFrom: new Date(0),
    validUntil: null,
    version: 1,
  };
}

/** Role sets by membership id, so a test can say what the row already holds. */
const memberships = new Map<string, string[]>();

const tx = {
  user: {
    create: async (args: { data: Record<string, unknown> }) => {
      writes.push({ model: 'user' });
      return { ...userRow(), ...args.data, createdAt: new Date(0), updatedAt: new Date(0) };
    },
    update: async () => {
      writes.push({ model: 'user' });
      return { ...userRow(), version: 2 };
    },
  },
  membership: {
    // Where a revoke looks for the user's next organization (ADR-060 § 5).
    findFirst: async () => null,
    create: async (args: { data: { roles: string[] } }) => {
      writes.push({ model: 'membership', roles: args.data.roles });
      return membershipRow('MBR_new', args.data.roles);
    },
    update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      writes.push({
        model: 'membership',
        roles: args.data.roles as string[] | undefined,
        status: args.data.status as string | undefined,
      });
      return membershipRow(args.where.id, (args.data.roles as string[]) ?? ['DRIVER']);
    },
  },
  registrationRequest: {
    create: async () => {
      writes.push({ model: 'registrationRequest' });
      return {};
    },
    update: async () => {
      writes.push({ model: 'registrationRequest' });
      return registrationRow('APPROVED');
    },
  },
};

function userRow(overrides: Record<string, unknown> = {}) {
  return {
    id: TARGET_USER,
    keycloakId: 'kc-target',
    username: 'colleague',
    email: 'colleague@rasta.local',
    firstName: 'همکار',
    lastName: 'نمونه',
    phone: null,
    status: 'ACTIVE',
    activeOrganizationId: ORG_A,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    version: 1,
    ...overrides,
  };
}

function registrationRow(status: string) {
  return {
    id: REGISTRATION,
    userId: TARGET_USER,
    requestedOrganizationId: registrationOrganizationId,
    requestedRoles: requestedRoles.slice(),
    justification: null,
    status,
    reviewedBy: null,
    reviewedAt: null,
    rejectionReason: null,
    createdAt: new Date(0),
    user: {
      username: 'applicant',
      email: 'applicant@rasta.local',
      firstName: 'متقاضی',
      lastName: 'نمونه',
    },
  };
}

/** What the pending registration asked for — set per test. */
let requestedRoles: string[] = ['FLEET_MANAGER'];
/** Which organization it asked to join — the applicant chooses this. */
let registrationOrganizationId: string = ORG_A;
/** The registration's status — set per test. */
let registrationStatus: string = 'PENDING';
/** Whether `REGISTRATION` exists at all — `false` simulates an unknown id. */
let registrationExists = true;

/** Provisioning intents by key (F6). */
const intents: Record<string, Record<string, unknown>> = {};
let keySeq = 0;
/** A fresh `Idempotency-Key`: every provisioning in this suite is a new request. */
const nextKey = () => `itest-key-${++keySeq}`;

const repository = {
  client: {
    ...tx,
    registrationRequest: {
      ...tx.registrationRequest,
      findFirst: async () => (registrationExists ? registrationRow(registrationStatus) : null),
    },
  },
  transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
  lockUserMemberships: async () => ({ activeOrganizationId: ORG_A }),
  databaseNow: async () => new Date(),
  // The request row lock a registration decision takes (#219 r2), on the status set per test.
  lockRegistrationRequest: async () =>
    registrationExists ? { status: registrationStatus, userId: TARGET_USER } : null,
  // The revocation's own write, stamped with the database's clock in SQL.
  revokeMembership: async () => {
    writes.push({ model: 'membership', status: 'REVOKED' });
  },
  enqueueEvent: async () => 'evt-1',
  findUserById: async () => (lookups.user ? userRow() : null),
  findUserByUsernameOrEmail: async () => null,
  findUserWithMemberships: async () => null,
  findMembership: async () => (lookups.membership ? membershipRow('MBR_x', ['DRIVER']) : null),
  findMembershipById: async (id: string) => membershipRow(id, memberships.get(id) ?? ['DRIVER']),
  // A revocation also reads an ended membership (sent again, it answers as it did).
  findMembershipByIdIncludingRevoked: async (id: string) =>
    membershipRow(id, memberships.get(id) ?? ['DRIVER']),
  listMembershipsForUser: async () => [],
  // Unless overridden, the token's tenant roles are still current.
  findLiveRoles: async (): Promise<string[] | null> =>
    getContext().roles.filter((role) => role !== 'SYSTEM_ADMIN'),
  findLiveMembership: async () => (lookups.membership ? membershipRow('MBR_x', ['DRIVER']) : null),
  lockUsersInOrder: async (_tx: unknown, targets: string[]) =>
    new Map(targets.map((target) => [target, { activeOrganizationId: ORG_A }])),
  // A direct provisioning's intent (F6), one per key.
  claimProvisioningIntent: async (_tx: unknown, input: Record<string, unknown>) =>
    (intents[String(input.idempotencyKey)] ??= { ...input, completedAt: null, responseBody: null }),
  lockProvisioningIntent: async (_tx: unknown, _actor: string, key: string) => intents[key] ?? null,
  completeProvisioningIntent: async (
    _tx: unknown,
    _actor: string,
    key: string,
    response: unknown,
  ) => {
    intents[key] = { ...intents[key], completedAt: new Date(), responseBody: response };
  },
  findOrganizationRefs: async () => [],
  listUsersInOrganization: async () => ({
    users: [],
    memberships: [],
    nextCursor: null,
    hasMore: false,
  }),
} as unknown as IdentityRepository;

/** Accounts Keycloak was asked to create. A refusal must leave this empty. */
const keycloakCreates: unknown[] = [];

const keycloak = {
  createUser: async (input: unknown) => {
    keycloakCreates.push(input);
    return 'kc-new';
  },
  // Projection is not what this suite is about; with sync off the projector
  // returns before touching anything (`identity.service.spec.ts` covers it).
  enabled: false,
  replacePlatformAttributes: async () => undefined,
  isHealthy: async () => true,
} as unknown as KeycloakAdminClient;

@Module({
  controllers: [UserController, MembershipController, RegistrationController],
  providers: [
    { provide: IdentityRepository, useValue: repository },
    { provide: KeycloakAdminClient, useValue: keycloak },
    // With sync off nothing is ever fenced (D-069); a stand-in for the fence pool.
    { provide: KeycloakWriteFences, useValue: {} },
    KeycloakProjector,
    // The shipped default, not a test-only ladder: these tests assert what a
    // deployment that configures nothing actually does.
    { provide: ROLE_GRANT_POLICY, useValue: DEFAULT_ROLE_GRANT_POLICY },
    { provide: PROVISIONING_SCOPE_POLICY, useValue: DEFAULT_PROVISIONING_SCOPE_POLICY },
    IdentityService,
    { provide: InternalTokenService, useValue: internalTokens },
    {
      provide: AUTH_OPTIONS,
      useValue: {
        serviceName: 'identity-service',
        tokenVerifier,
        internalTokens,
      } satisfies AuthGuardOptions,
    },
    {
      provide: EXCEPTION_FILTER_LOGGER,
      useValue: {
        error: () => undefined,
        warn: () => undefined,
        info: () => undefined,
        debug: () => undefined,
      },
    },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
class TestModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }
}

describe('privilege escalation through role assignment (docs/09 threat I2)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await NestFactory.create(TestModule, { logger: false });
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    writes.length = 0;
    memberships.clear();
    memberships.set(OWN_MEMBERSHIP, ['ORGANIZATION_ADMIN']);
    memberships.set(OPERATOR_MEMBERSHIP, ['SYSTEM_ADMIN']);
    requestedRoles = ['FLEET_MANAGER'];
    registrationOrganizationId = ORG_A;
    registrationStatus = 'PENDING';
    registrationExists = true;
    keycloakCreates.length = 0;
    lookups.user = true;
    lookups.membership = false;
  });

  const server = () => app.getHttpServer();

  const newUser = (roles: string[]) => ({
    username: 'newcomer',
    email: 'newcomer@rasta.local',
    firstName: 'تازه',
    lastName: 'وارد',
    organizationId: ORG_A,
    roles,
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('live membership authority after token admission (ADR-060)', () => {
    // The token still admits this grant. Only the locked read can refuse it.
    it.each([
      { held: ['SYSTEM_ADMIN'], grant: 'DRIVER' },
      { held: ['SYSTEM_ADMIN', 'DRIVER'], grant: 'DRIVER' },
      { held: ['SYSTEM_ADMIN', 'ORGANIZATION_ADMIN'], grant: 'UNION_ADMIN' },
      { held: null, grant: 'DRIVER' },
      { held: ['UNION_ADMIN', 'AUDITOR'], grant: 'DRIVER' },
    ])(
      'refuses a stale UNION_ADMIN granting $grant with live roles $held',
      async ({ held, grant }) => {
        const lock = jest.spyOn(repository, 'lockUsersInOrder');
        const read = jest.spyOn(repository, 'findLiveRoles').mockResolvedValue(held);
        const enqueue = jest.spyOn(repository, 'enqueueEvent');

        const response = await request(server())
          .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
          .set('authorization', unionAdmin())
          .send({ roles: [grant], reason: 'assigning duties' });

        expect(read).toHaveBeenCalledWith(tx, 'USR_union', ORG_A, expect.any(Date));
        const [readOrder = 0] = read.mock.invocationCallOrder;
        expect(lock.mock.invocationCallOrder[0]).toBeLessThan(readOrder);
        expect(response.status).toBe(403);
        expect(response.body.code).toBe('INSUFFICIENT_ROLE');
        expect(writes).toHaveLength(0);
        expect(enqueue).not.toHaveBeenCalled();
      },
    );

    it('retains the legitimate tenant grant alongside a persisted SYSTEM_ADMIN', async () => {
      jest
        .spyOn(repository, 'findLiveRoles')
        .mockResolvedValue(['SYSTEM_ADMIN', 'ORGANIZATION_ADMIN']);
      const response = await request(server())
        .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
        .set('authorization', unionAdmin())
        .send({ roles: ['DRIVER'], reason: 'assigning duties' });

      expect(response.status).toBe(200);
      expect(writes).toEqual([{ model: 'membership', roles: ['DRIVER'] }]);
    });

    it('refuses even a realm SYSTEM_ADMIN when AUDITOR is live', async () => {
      jest.spyOn(repository, 'findLiveRoles').mockResolvedValue(['AUDITOR']);
      const response = await request(server())
        .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
        .set('authorization', systemAdmin())
        .send({ roles: ['UNION_ADMIN'], reason: 'assigning duties' });

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('INSUFFICIENT_ROLE');
      expect(writes).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // The attack
  // -------------------------------------------------------------------------

  describe('the attack itself', () => {
    it('refuses an ORGANIZATION_ADMIN granting themselves SYSTEM_ADMIN on their own membership', async () => {
      const response = await request(server())
        .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
        .set('authorization', orgAdmin())
        .send({ roles: ['SYSTEM_ADMIN'], reason: 'routine administrative adjustment' });

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('INSUFFICIENT_ROLE');
      expect(writes).toHaveLength(0);
    });

    it('refuses the same grant to a colleague, which is the same escalation one step removed', async () => {
      const response = await request(server())
        .post(`/v1/memberships/MBR_colleague/roles`)
        .set('authorization', orgAdmin())
        .send({ roles: ['SYSTEM_ADMIN'], reason: 'colleague needs broader access' });

      expect(response.status).toBe(403);
      expect(writes).toHaveLength(0);
    });

    it('refuses SYSTEM_ADMIN smuggled in beside a role the caller may grant', async () => {
      const response = await request(server())
        .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
        .set('authorization', orgAdmin())
        .send({
          roles: ['FLEET_MANAGER', 'SYSTEM_ADMIN'],
          reason: 'adding fleet responsibilities',
        });

      expect(response.status).toBe(403);
      expect(writes).toHaveLength(0);
    });

    it('refuses the same escalation through user creation', async () => {
      const response = await request(server())
        .post('/v1/users')
        .set('idempotency-key', nextKey())
        .set('authorization', orgAdmin())
        .send(newUser(['SYSTEM_ADMIN']));

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('INSUFFICIENT_ROLE');
      expect(writes).toHaveLength(0);
    });

    it('refuses the same escalation through adding a membership', async () => {
      const response = await request(server())
        .post(`/v1/users/${TARGET_USER}/memberships`)
        .set('authorization', orgAdmin())
        .send({ organizationId: ORG_A, roles: ['SYSTEM_ADMIN'] });

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('INSUFFICIENT_ROLE');
      expect(writes).toHaveLength(0);
    });

    it('refuses SYSTEM_ADMIN even to a SYSTEM_ADMIN — nobody grants it through this API', async () => {
      const response = await request(server())
        .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
        .set('authorization', systemAdmin())
        .send({ roles: ['SYSTEM_ADMIN'], reason: 'provisioning a second operator' });

      expect(response.status).toBe(403);
      expect(writes).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // The quiet one: a public endpoint choosing what a reviewer grants
  // -------------------------------------------------------------------------

  describe('escalation through the registration queue', () => {
    it('refuses an anonymous applicant asking for SYSTEM_ADMIN', async () => {
      const response = await request(server())
        .post('/v1/registration-requests')
        .send({
          username: 'applicant',
          email: 'applicant@rasta.local',
          firstName: 'متقاضی',
          lastName: 'نمونه',
          requestedOrganizationId: ORG_A,
          requestedRoles: ['SYSTEM_ADMIN'],
        });

      expect(response.status).toBe(403);
      expect(writes).toHaveLength(0);
    });

    it('refuses approval of a request that asks for a role the reviewer may not grant', async () => {
      // The confused deputy: the roles came from an unauthenticated stranger,
      // and `approveRegistration` grants `dto.roles ?? requestedRoles`. Nothing
      // on the reviewer's screen says the click hands over the platform.
      requestedRoles = ['SYSTEM_ADMIN'];

      const response = await request(server())
        .post(`/v1/registration-requests/${REGISTRATION}/approve`)
        .set('authorization', unionAdmin())
        .send({});

      expect(response.status).toBe(403);
      expect(writes).toHaveLength(0);
    });

    it('lets the reviewer approve the same request with a role they may grant', async () => {
      requestedRoles = ['SYSTEM_ADMIN'];

      const response = await request(server())
        .post(`/v1/registration-requests/${REGISTRATION}/approve`)
        .set('authorization', unionAdmin())
        .send({ roles: ['FLEET_MANAGER'] });

      expect(response.status).toBe(200);
      expect(
        writes.some((w) => w.model === 'membership' && w.roles?.includes('FLEET_MANAGER')),
      ).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // The scope column of docs/09, enforced
  // -------------------------------------------------------------------------

  describe('roles outside the caller scope', () => {
    it.each([['UNION_ADMIN'], ['AUDITOR'], ['SUPPLIER'], ['WORKSHOP'], ['CONTRACTOR']])(
      'refuses an ORGANIZATION_ADMIN granting %s',
      async (role) => {
        const response = await request(server())
          .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
          .set('authorization', orgAdmin())
          .send({ roles: [role], reason: 'expanding responsibilities' });

        expect(response.status).toBe(403);
        expect(writes).toHaveLength(0);
      },
    );

    it.each([['AUDITOR'], ['SUPPLIER'], ['WORKSHOP'], ['CONTRACTOR']])(
      'refuses a UNION_ADMIN granting %s, which belongs to another scope (Q-60)',
      async (role) => {
        const response = await request(server())
          .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
          .set('authorization', unionAdmin())
          .send({ roles: [role], reason: 'expanding responsibilities' });

        expect(response.status).toBe(403);
        expect(writes).toHaveLength(0);
      },
    );
  });

  // -------------------------------------------------------------------------
  // Reaching the other way: demotion and eviction
  // -------------------------------------------------------------------------

  describe('a membership above the caller ladder', () => {
    it('refuses an ORGANIZATION_ADMIN demoting the platform operator to DRIVER', async () => {
      const response = await request(server())
        .post(`/v1/memberships/${OPERATOR_MEMBERSHIP}/roles`)
        .set('authorization', orgAdmin())
        .send({ roles: ['DRIVER'], reason: 'reorganising the team' });

      expect(response.status).toBe(403);
      expect(writes).toHaveLength(0);
    });

    it('refuses an ORGANIZATION_ADMIN revoking the platform operator membership', async () => {
      const response = await request(server())
        .post(`/v1/memberships/${OPERATOR_MEMBERSHIP}/revoke`)
        .set('authorization', orgAdmin())
        .send({ reason: 'no longer with the organization' });

      expect(response.status).toBe(403);
      expect(writes).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // What must still work
  // -------------------------------------------------------------------------

  describe('the grants the product depends on', () => {
    it('lets an ORGANIZATION_ADMIN grant FLEET_MANAGER', async () => {
      const response = await request(server())
        .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
        .set('authorization', orgAdmin())
        .send({ roles: ['FLEET_MANAGER'], reason: 'taking over the fleet' });

      expect(response.status).toBe(200);
      expect(writes).toEqual([
        { model: 'membership', roles: ['FLEET_MANAGER'], status: undefined },
      ]);
    });

    it.each([['DRIVER'], ['OPERATOR'], ['PROCUREMENT_USER']])(
      'lets an ORGANIZATION_ADMIN grant %s',
      async (role) => {
        const response = await request(server())
          .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
          .set('authorization', orgAdmin())
          .send({ roles: [role], reason: 'assigning duties' });

        expect(response.status).toBe(200);
      },
    );

    it('lets an ORGANIZATION_ADMIN promote a peer to ORGANIZATION_ADMIN (Q-60 temporary decision)', async () => {
      const response = await request(server())
        .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
        .set('authorization', orgAdmin())
        .send({ roles: ['ORGANIZATION_ADMIN'], reason: 'second administrator for cover' });

      expect(response.status).toBe(200);
    });

    it('lets a UNION_ADMIN grant ORGANIZATION_ADMIN', async () => {
      const response = await request(server())
        .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
        .set('authorization', unionAdmin())
        .send({
          roles: ['ORGANIZATION_ADMIN'],
          reason: 'appointing the organization administrator',
        });

      expect(response.status).toBe(200);
    });

    it('lets a realm SYSTEM_ADMIN grant UNION_ADMIN without a live membership', async () => {
      jest.spyOn(repository, 'findLiveRoles').mockResolvedValueOnce(null);
      const response = await request(server())
        .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
        .set('authorization', systemAdmin())
        .send({ roles: ['UNION_ADMIN'], reason: 'appointing the union administrator' });

      expect(response.status).toBe(200);
      expect(writes).toEqual([{ model: 'membership', roles: ['UNION_ADMIN'] }]);
    });

    it('lets an ORGANIZATION_ADMIN create a user and add a membership with grantable roles', async () => {
      const created = await request(server())
        .post('/v1/users')
        .set('idempotency-key', nextKey())
        .set('authorization', orgAdmin())
        .send(newUser(['DRIVER']));
      expect(created.status).toBe(201);

      writes.length = 0;
      const added = await request(server())
        .post(`/v1/users/${TARGET_USER}/memberships`)
        .set('authorization', orgAdmin())
        .send({ organizationId: ORG_A, roles: ['OPERATOR'] });
      expect(added.status).toBe(201);
      expect(writes.some((w) => w.model === 'membership' && w.roles?.includes('OPERATOR'))).toBe(
        true,
      );
    });

    it('lets an ORGANIZATION_ADMIN revoke an ordinary membership', async () => {
      memberships.set('MBR_driver', ['DRIVER']);
      const response = await request(server())
        .post('/v1/memberships/MBR_driver/revoke')
        .set('authorization', orgAdmin())
        .send({ reason: 'left the organization' });

      expect(response.status).toBe(204);
      expect(writes.some((w) => w.status === 'REVOKED')).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // The other axis: whose organization (docs/24 Q-61)
  // -------------------------------------------------------------------------

  describe('provisioning into an organization the caller has no authority over', () => {
    it('refuses an ORGANIZATION_ADMIN creating a user in another organization', async () => {
      // The attack: every role in this body is one the ladder permits. What is
      // not permitted is the organization, and before this nothing looked.
      const response = await request(server())
        .post('/v1/users')
        .set('idempotency-key', nextKey())
        .set('authorization', orgAdmin())
        .send({ ...newUser(['FLEET_MANAGER']), organizationId: ORG_B });

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('TENANT_MISMATCH');
      expect(writes).toHaveLength(0);
      // The one that would have been hardest to undo: a real, enabled account
      // in another organization's realm, created before any row is written.
      expect(keycloakCreates).toHaveLength(0);
    });

    it('refuses an ORGANIZATION_ADMIN adding a membership in another organization', async () => {
      const response = await request(server())
        .post(`/v1/users/${TARGET_USER}/memberships`)
        .set('authorization', orgAdmin())
        .send({ organizationId: ORG_B, roles: ['DRIVER'] });

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('TENANT_MISMATCH');
      expect(writes).toHaveLength(0);
    });

    it('refuses a UNION_ADMIN too, by default (Q-61 temporary decision)', async () => {
      // Narrow until the product says otherwise: `docs/09` calls UNION_ADMIN
      // platform-scoped, which is not the same claim as "may provision into
      // any organization on the platform". One environment value widens it.
      const response = await request(server())
        .post('/v1/users')
        .set('idempotency-key', nextKey())
        .set('authorization', unionAdmin())
        .send({ ...newUser(['FLEET_MANAGER']), organizationId: ORG_B });

      expect(response.status).toBe(403);
      expect(writes).toHaveLength(0);
    });

    it('lets a SYSTEM_ADMIN provision across organizations', async () => {
      const response = await request(server())
        .post('/v1/users')
        .set('idempotency-key', nextKey())
        .set('authorization', systemAdmin())
        .send({ ...newUser(['FLEET_MANAGER']), organizationId: ORG_B });

      expect(response.status).toBe(201);
      expect(keycloakCreates).toHaveLength(1);
    });

    it('closes the registration-approval way around it', async () => {
      // `submitRegistration` is `@Public`, so the organization on a pending
      // request is attacker-chosen. Checking only the two direct paths would
      // have left this one open: file a request naming any organization, then
      // approve your own filing.
      //
      // `404`, not `403`/`TENANT_MISMATCH`: see "the registration-approval
      // oracle" below for why a scope refusal here must look like a missing
      // registration rather than a distinct refusal.
      registrationOrganizationId = ORG_B;

      const response = await request(server())
        .post(`/v1/registration-requests/${REGISTRATION}/approve`)
        .set('authorization', unionAdmin())
        .send({ roles: ['FLEET_MANAGER'] });

      expect(response.status).toBe(404);
      expect(writes).toHaveLength(0);
      expect(keycloakCreates).toHaveLength(0);
    });

    it('closes the registration-rejection way around it — unchecked before this fix, at any status', async () => {
      // Unlike approve, reject had no scope check anywhere, at any point in
      // the function: a UNION_ADMIN of ORG_A did not just learn that ORG_B's
      // registration existed, they could actually reject it — a real
      // cross-tenant mutation, not an oracle.
      registrationOrganizationId = ORG_B;

      const response = await request(server())
        .post(`/v1/registration-requests/${REGISTRATION}/reject`)
        .set('authorization', unionAdmin())
        .send({ reason: 'not eligible for this organization' });

      expect(response.status).toBe(404);
      expect(writes).toHaveLength(0);
    });
  });

  describe('the cross-tenant membership oracle', () => {
    /**
     * `addMembership` answered three ways for an organization the caller has
     * no business naming — 404 for no such user, 409 for one already a member,
     * 201 otherwise — which told an outsider whether any given person belonged
     * to any given organization. And the 201 was not a read: it *granted* the
     * membership it was probing for.
     *
     * Checking the tenant before either lookup collapses all three into one
     * answer.
     */
    const probe = () =>
      request(server())
        .post(`/v1/users/${TARGET_USER}/memberships`)
        .set('authorization', orgAdmin())
        .send({ organizationId: ORG_B, roles: ['DRIVER'] });

    it('answers identically whether or not the user exists', async () => {
      lookups.user = true;
      const found = await probe();
      lookups.user = false;
      const missing = await probe();

      expect(found.status).toBe(missing.status);
      expect(found.body.code).toBe(missing.body.code);
      expect(found.status).toBe(403);
    });

    it('answers identically whether or not the membership already exists', async () => {
      lookups.membership = false;
      const absent = await probe();
      lookups.membership = true;
      const present = await probe();

      expect(absent.status).toBe(present.status);
      expect(absent.body.code).toBe(present.body.code);
    });

    it('never grants the membership it was probing for', async () => {
      lookups.user = true;
      lookups.membership = false;
      await probe();
      expect(writes).toHaveLength(0);
    });

    it('names no organization in the body it returns', async () => {
      // The refusal must not become the oracle it was written to close.
      const response = await probe();
      const body = JSON.stringify(response.body);
      expect(body).not.toContain(ORG_B);
      expect(body).not.toContain(ORG_A);
    });
  });

  describe('the registration-approval oracle', () => {
    /**
     * `approveRegistration` looked the registration up platform-wide, then
     * answered `404` if it did not exist, `409` if it existed but was no
     * longer pending, and only *then* checked whether the reviewer had any
     * authority over the organization it named. A `UNION_ADMIN` of `ORG_A`
     * could therefore learn, about any registration id, whether it existed
     * in some other organization and what state it was in — three distinct
     * answers, none of them anything the reviewer is allowed to see.
     *
     * Folding the scope check into the same `404` used for a genuinely
     * missing id, checked before status is ever read, collapses all three
     * into one answer.
     */
    const probe = () =>
      request(server())
        .post(`/v1/registration-requests/${REGISTRATION}/approve`)
        .set('authorization', unionAdmin())
        .send({});

    it('answers identically for a pending registration in another organization and a missing one', async () => {
      registrationOrganizationId = ORG_B;
      registrationStatus = 'PENDING';

      registrationExists = true;
      const existsElsewhere = await probe();
      registrationExists = false;
      const missing = await probe();

      expect(existsElsewhere.status).toBe(missing.status);
      expect(existsElsewhere.body.code).toBe(missing.body.code);
      expect(existsElsewhere.status).toBe(404);
    });

    it('answers identically for an already-decided registration in another organization and a missing one', async () => {
      registrationOrganizationId = ORG_B;
      registrationStatus = 'APPROVED';

      registrationExists = true;
      const existsElsewhere = await probe();
      registrationExists = false;
      const missing = await probe();

      expect(existsElsewhere.status).toBe(missing.status);
      expect(existsElsewhere.body.code).toBe(missing.body.code);
      expect(existsElsewhere.status).toBe(404);
    });

    it('never calls Keycloak or writes anything for a registration outside the caller scope', async () => {
      registrationOrganizationId = ORG_B;
      await probe();
      expect(keycloakCreates).toHaveLength(0);
      expect(writes).toHaveLength(0);
    });

    it('still tells a reviewer a pending registration in their own organization apart from a decided one', async () => {
      // The fix must not blur the two cases the endpoint has always had to
      // distinguish *within* the caller's own scope.
      registrationOrganizationId = ORG_A;
      registrationStatus = 'APPROVED';

      const response = await probe();

      expect(response.status).toBe(409);
    });

    it('does not widen what a platform-scope reviewer may already do (Q-61)', async () => {
      // SYSTEM_ADMIN is in `crossOrgRoles`, so it was always in scope for
      // every organization. The fix must leave that reach exactly as it was.
      registrationOrganizationId = ORG_B;
      registrationStatus = 'PENDING';

      const response = await request(server())
        .post(`/v1/registration-requests/${REGISTRATION}/approve`)
        .set('authorization', systemAdmin())
        .send({ roles: ['FLEET_MANAGER'] });

      expect(response.status).toBe(200);
      expect(keycloakCreates).toHaveLength(1);
    });
  });

  describe('the registration-rejection oracle and bypass', () => {
    /**
     * `rejectRegistration` had no provisioning-scope check at all — not even
     * the "checked too late" shape `approveRegistration` had. Any
     * `UNION_ADMIN` on the platform could reject a PENDING registration
     * destined for any organization: a real mutation of another tenant's
     * data, not merely an oracle about it.
     */
    const probe = () =>
      request(server())
        .post(`/v1/registration-requests/${REGISTRATION}/reject`)
        .set('authorization', unionAdmin())
        .send({ reason: 'not eligible for this organization' });

    it('answers identically for a pending registration in another organization and a missing one', async () => {
      registrationOrganizationId = ORG_B;
      registrationStatus = 'PENDING';

      registrationExists = true;
      const existsElsewhere = await probe();
      registrationExists = false;
      const missing = await probe();

      expect(existsElsewhere.status).toBe(missing.status);
      expect(existsElsewhere.body.code).toBe(missing.body.code);
      expect(existsElsewhere.status).toBe(404);
    });

    it('leaves the registration PENDING — no write for a caller outside its scope', async () => {
      registrationOrganizationId = ORG_B;
      registrationStatus = 'PENDING';

      await probe();

      expect(writes).toHaveLength(0);
    });

    it('still lets a reviewer reject a pending registration in their own organization', async () => {
      registrationOrganizationId = ORG_A;
      registrationStatus = 'PENDING';

      const response = await probe();

      expect(response.status).toBe(200);
      expect(writes.some((w) => w.model === 'registrationRequest')).toBe(true);
    });
  });

  describe('what must still work in the caller own organization', () => {
    it('lets an ORGANIZATION_ADMIN create a user in their own organization', async () => {
      const response = await request(server())
        .post('/v1/users')
        .set('idempotency-key', nextKey())
        .set('authorization', orgAdmin())
        .send(newUser(['FLEET_MANAGER']));

      expect(response.status).toBe(201);
      expect(keycloakCreates).toHaveLength(1);
    });

    it('lets an ORGANIZATION_ADMIN add a membership in their own organization', async () => {
      const response = await request(server())
        .post(`/v1/users/${TARGET_USER}/memberships`)
        .set('authorization', orgAdmin())
        .send({ organizationId: ORG_A, roles: ['OPERATOR'] });

      expect(response.status).toBe(201);
    });

    it('lets a UNION_ADMIN approve a registration for their own organization', async () => {
      registrationOrganizationId = ORG_A;

      const response = await request(server())
        .post(`/v1/registration-requests/${REGISTRATION}/approve`)
        .set('authorization', unionAdmin())
        .send({ roles: ['FLEET_MANAGER'] });

      expect(response.status).toBe(200);
    });
  });

  // -------------------------------------------------------------------------
  // Reading and editing a profile (ADR-060 findings 2 and 3)
  // -------------------------------------------------------------------------

  describe('reading another person with no organization to scope the read', () => {
    it('refuses a non-self read when the token resolves no organization', async () => {
      // `getUser` used to run its membership check only when an organization
      // was present, so this reached `findUserById` — unscoped — and answered
      // for anybody on the platform.
      lookups.user = true;
      const response = await request(server())
        .get(`/v1/users/${TARGET_USER}`)
        .set('authorization', tokenWithoutOrganization('drifter', ['DRIVER']));

      expect(response.status).toBe(404);
      // Nothing of the profile — the error echoes the path the caller sent,
      // which is their own input, but not the record behind it.
      expect(JSON.stringify(response.body)).not.toContain('colleague@rasta.local');
      expect(JSON.stringify(response.body)).not.toContain('همکار');
    });

    it('answers it the same whether or not the user exists', async () => {
      lookups.user = true;
      const real = await request(server())
        .get(`/v1/users/${TARGET_USER}`)
        .set('authorization', tokenWithoutOrganization('drifter', ['DRIVER']));
      lookups.user = false;
      const missing = await request(server())
        .get('/v1/users/USR_nobody')
        .set('authorization', tokenWithoutOrganization('drifter', ['DRIVER']));

      expect(real.status).toBe(missing.status);
      expect(real.body.code).toBe(missing.body.code);
    });

    it('still lets that caller read their own record', async () => {
      const response = await request(server())
        .get('/v1/users/USR_drifter')
        .set('authorization', tokenWithoutOrganization('drifter', ['DRIVER']));
      expect(response.status).toBe(200);
    });

    it('reads a member of the organization the caller acts for', async () => {
      lookups.membership = true;
      const response = await request(server())
        .get(`/v1/users/${TARGET_USER}`)
        .set('authorization', operator());
      expect(response.status).toBe(200);
    });
  });

  describe('editing somebody else’s profile', () => {
    const edit = { firstName: 'نام‌تازه' };

    it('refuses an OPERATOR editing a colleague, and writes nothing', async () => {
      // Before: no `@Roles` on the route, and the service checked only that the
      // target shared the caller's organization.
      lookups.membership = true;
      const response = await request(server())
        .patch(`/v1/users/${TARGET_USER}`)
        .set('authorization', operator())
        .send(edit);

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('INSUFFICIENT_ROLE');
      expect(writes).toHaveLength(0);
    });

    it('refuses before looking the target up, so it cannot probe membership', async () => {
      lookups.membership = false;
      const nonMember = await request(server())
        .patch(`/v1/users/${TARGET_USER}`)
        .set('authorization', operator())
        .send(edit);
      lookups.membership = true;
      const member = await request(server())
        .patch(`/v1/users/${TARGET_USER}`)
        .set('authorization', operator())
        .send(edit);

      expect(nonMember.status).toBe(member.status);
    });

    it('lets an ORGANIZATION_ADMIN edit a member of their organization', async () => {
      lookups.membership = true;
      const response = await request(server())
        .patch(`/v1/users/${TARGET_USER}`)
        .set('authorization', orgAdmin())
        .send(edit);

      expect(response.status).toBe(200);
      expect(writes.some((w) => w.model === 'user')).toBe(true);
    });

    it('confines an ORGANIZATION_ADMIN to their own organization’s people', async () => {
      // The tenant half, unchanged and still load-bearing: under today's
      // realm-global roles the role check alone cannot tell which
      // organization the admin rights belong to (ADR-060).
      lookups.membership = false;
      const response = await request(server())
        .patch(`/v1/users/${TARGET_USER}`)
        .set('authorization', orgAdmin())
        .send(edit);

      expect(response.status).toBe(404);
      expect(writes).toHaveLength(0);
    });

    it('still lets anybody edit their own profile', async () => {
      const response = await request(server())
        .patch('/v1/users/USR_operator')
        .set('authorization', operator())
        .send(edit);
      expect(response.status).toBe(200);
    });
  });

  // -------------------------------------------------------------------------
  // What the refusal says

  // -------------------------------------------------------------------------

  it('never names the refused roles in the response body (S-09)', async () => {
    const response = await request(server())
      .post(`/v1/memberships/${OWN_MEMBERSHIP}/roles`)
      .set('authorization', orgAdmin())
      .send({ roles: ['SYSTEM_ADMIN'], reason: 'routine administrative adjustment' });

    expect(JSON.stringify(response.body)).not.toContain('SYSTEM_ADMIN');
    expect(JSON.stringify(response.body)).not.toContain('ORGANIZATION_ADMIN');
  });
});
