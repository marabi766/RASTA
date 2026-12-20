/**
 * @jest-environment node
 */
import { globalRealmRoles, tokenAuthority } from './realm-roles';
import { tenderDoorsFor, tenderSidesFor } from './portal-nav';
import { pinnedTokens } from '@/test/session-token';
import { sessionRoles } from './session-organization';

const token = (claims: unknown): string =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

const DEFAULTS = { WEB_PROJECT_ROLES: ['ORGANIZATION_ADMIN'], WEB_PROJECT_READER_ROLES: [] };

describe('globalRealmRoles', () => {
  it.each([
    {
      name: 'the global role',
      jwt: token({ realm_access: { roles: ['SYSTEM_ADMIN', 'x'] } }),
      want: ['SYSTEM_ADMIN'],
    },
    {
      name: 'the global role once when repeated',
      jwt: token({ realm_access: { roles: ['SYSTEM_ADMIN', 'SYSTEM_ADMIN'] } }),
      want: ['SYSTEM_ADMIN'],
    },
    {
      name: 'a non-global role only',
      jwt: token({ realm_access: { roles: ['UNION_ADMIN'] } }),
      want: [],
    },
    { name: 'no realm_access', jwt: token({}), want: [] },
    {
      name: 'roles not an array',
      jwt: token({ realm_access: { roles: 'SYSTEM_ADMIN' } }),
      want: [],
    },
    { name: 'a non-object payload', jwt: token('SYSTEM_ADMIN'), want: [] },
    { name: 'non-JSON payload', jwt: 'h.!!!.s', want: [] },
    { name: 'no payload segment', jwt: 'opaque', want: [] },
  ])('reads $name', ({ jwt, want }) => {
    expect(globalRealmRoles(jwt)).toEqual(want);
  });
});

describe('tokenRoles — what every screen draws from', () => {
  const ORG = 'ORG-DEH-0001';

  it('is tokenAuthority’s roles: org_roles of the resolved organization plus the global realm roles', () => {
    const jwt = token({
      org_id: ORG,
      org_ids: [ORG],
      org_roles: [`${ORG}:CONTRACTOR`],
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    });
    expect(sessionRoles(pinnedTokens(jwt))).toEqual(['CONTRACTOR', 'SYSTEM_ADMIN']);
  });

  it('gives a realm SYSTEM_ADMIN with a CONTRACTOR membership the owner’s door only', () => {
    const roles = sessionRoles(
      pinnedTokens(
        token({
          org_id: ORG,
          org_ids: [ORG],
          org_roles: [`${ORG}:CONTRACTOR`],
          realm_access: { roles: ['SYSTEM_ADMIN'] },
        }),
      ),
    );
    expect(roles).not.toBeNull();
    expect(tenderSidesFor(roles!, DEFAULTS)).toEqual({ owner: true, bidder: false });
    expect(tenderDoorsFor(roles!, DEFAULTS)).toEqual({ own: true, open: false });
  });

  it('is null for a token that cannot be read or that the guard would refuse', () => {
    expect(sessionRoles(pinnedTokens('opaque'))).toBeNull();
    expect(
      sessionRoles(
        pinnedTokens(token({ org_id: ORG, org_ids: [], org_roles: [`${ORG}:CONTRACTOR`] })),
      ),
    ).toBeNull();
    expect(
      sessionRoles(pinnedTokens(token({ org_id: ORG, org_ids: [ORG], org_roles: [] }))),
    ).toBeNull();
  });
});

describe('tokenAuthority — the roles the service will act on, from the token', () => {
  const ORG = 'ORG-DEH-0001';
  const OTHER = 'ORG-DEH-0002';

  it('refuses a global pair as the only local grant and keeps valid roles in mixed grants', () => {
    const claims = { org_id: ORG, org_ids: [ORG, OTHER] };
    const pairs = [`${ORG}:SYSTEM_ADMIN`, `${OTHER}:UNION_ADMIN`];
    expect(sessionRoles(pinnedTokens(token({ ...claims, org_roles: pairs })))).toBeNull();
    const mixed = token({ ...claims, org_roles: [...pairs, `${ORG}:DRIVER`] });
    expect(sessionRoles(pinnedTokens(mixed))).toEqual(['DRIVER']);
  });

  it('is the resolved organization’s org_roles plus the global realm roles', () => {
    const jwt = token({
      org_id: ORG,
      org_ids: [ORG, OTHER],
      org_roles: [`${ORG}:ORGANIZATION_ADMIN`, `${OTHER}:UNION_ADMIN`, `${ORG}:ORGANIZATION_ADMIN`],
      realm_access: { roles: ['SYSTEM_ADMIN', 'offline_access'] },
    });
    expect(tokenAuthority(jwt, pinnedTokens(jwt).organizationId)).toEqual({
      organizationId: ORG,
      roles: ['ORGANIZATION_ADMIN', 'SYSTEM_ADMIN'],
    });
  });

  it('reads pairs as strictly as the guard: malformed, unknown-role and padded values are ignored', () => {
    const jwt = token({
      org_id: ORG,
      org_ids: [ORG],
      org_roles: [
        `${ORG}:FLEET_MANAGER`,
        `${ORG}:ADMIN`,
        `${ORG}: UNION_ADMIN`,
        `A:${ORG}:UNION_ADMIN`,
        42,
      ],
    });
    expect(tokenAuthority(jwt, pinnedTokens(jwt).organizationId)).toEqual({
      organizationId: ORG,
      roles: ['FLEET_MANAGER'],
    });
  });

  it.each([
    {
      name: 'an organization the token is not a member of',
      claims: { org_id: ORG, org_ids: [OTHER], org_roles: [`${ORG}:ORGANIZATION_ADMIN`] },
    },
    {
      name: 'a membership granting no role',
      claims: { org_id: ORG, org_ids: [ORG], org_roles: [`${OTHER}:ORGANIZATION_ADMIN`] },
    },
    { name: 'a malformed org_id', claims: { org_id: 'A:B', org_ids: ['A:B'], org_roles: [] } },
  ])('is null for $name — the guard answers TENANT_MISMATCH', ({ claims }) => {
    expect(tokenAuthority(token(claims), pinnedTokens(token(claims)).organizationId)).toBeNull();
  });

  it('with no org_id, only the global realm roles remain', () => {
    expect(
      tokenAuthority(
        token({ realm_access: { roles: ['SYSTEM_ADMIN'] } }),
        pinnedTokens(token({ realm_access: { roles: ['SYSTEM_ADMIN'] } })).organizationId,
      ),
    ).toEqual({
      organizationId: null,
      roles: ['SYSTEM_ADMIN'],
    });
  });

  it.each(['opaque', 'h.!!!.s', token('x'), token(['a'])])(
    'is null for an unreadable token %#',
    (jwt) => {
      expect(tokenAuthority(jwt, pinnedTokens(jwt).organizationId)).toBeNull();
    },
  );

  it('ignores the membership rows entirely: what identity-service reports now is not an input', () => {
    // The function takes the token and the organization asked for: there is no parameter for the rows.
    expect(tokenAuthority.length).toBe(2);
  });

  it('answers for the organization asked, not the token’s active one (task 118)', () => {
    const switched = token({
      org_id: 'ORG_B',
      org_ids: [ORG, 'ORG_B'],
      org_roles: [`${ORG}:FLEET_MANAGER`, 'ORG_B:ORGANIZATION_ADMIN'],
    });
    expect(tokenAuthority(switched, ORG)).toEqual({
      organizationId: ORG,
      roles: ['FLEET_MANAGER'],
    });
    expect(tokenAuthority(switched, 'ORG_B')).toEqual({
      organizationId: 'ORG_B',
      roles: ['ORGANIZATION_ADMIN'],
    });
    expect(tokenAuthority(switched, 'ORG_C')).toBeNull();
    expect(tokenAuthority(switched, `${ORG}:X`)).toBeNull();
  });
});
