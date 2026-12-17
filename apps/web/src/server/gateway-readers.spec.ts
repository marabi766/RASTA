/** @jest-environment node */
import { actingAccessToken } from '@/test/session-token';

import { fetchCurrentUser } from './identity';
import { fetchPendingMemberships } from './platform-organizations';
import type { WebSession } from './session';
import { fetchWorkReport, workReportFilters } from './work-report';

const MOUNT = 'https://gateway.test/portal';
const ORG = 'ORG-TEST-A';
const tenant: WebSession = {
  subject: 'USR_TEST',
  username: 'test',
  organizationId: ORG,
  accessToken: actingAccessToken('ORG-TEST-B', [], {
    org_ids: [ORG, 'ORG-TEST-B'],
    org_roles: [ORG + ':UNION_ADMIN', 'ORG-TEST-B:OPERATOR'],
  }),
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  accessTokenExpiresAt: 2_000_000_000,
  issuedAt: 1_900_000_000,
};
const platform: WebSession = {
  ...tenant,
  organizationId: null,
  accessToken: actingAccessToken(null, [], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
};

let mockGatewayUrl: string;
jest.mock('./env', () => ({ webServerEnv: () => ({ API_GATEWAY_URL: mockGatewayUrl }) }));

describe.each([MOUNT, MOUNT + '/'])('gateway readers under %s', (baseUrl) => {
  beforeEach(() => {
    mockGatewayUrl = baseUrl;
  });
  afterEach(() => jest.restoreAllMocks());

  function intercept(data: unknown): (session: WebSession, path: string) => void {
    const transport = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json(data));
    return (session, path) => {
      expect(transport).toHaveBeenCalledTimes(1);
      const [url, init] = transport.mock.calls[0]!;
      expect(url).toBe(MOUNT + path);
      expect(init).toMatchObject({ method: 'GET', redirect: 'manual', cache: 'no-store' });
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
      expect(headers.get('x-organization-id')).toBe(session.organizationId);
    };
  }

  it('reads the personal profile with the original session pin', async () => {
    const check = intercept({ id: tenant.subject, username: tenant.username, status: 'ACTIVE' });
    await expect(fetchCurrentUser(tenant)).resolves.toMatchObject({ kind: 'USER' });
    check(tenant, '/v1/users/me');
  });

  it('keeps the exact pending registration query for a platform administrator', async () => {
    const check = intercept({ items: [], nextCursor: null, hasMore: false });
    await expect(fetchPendingMemberships(platform, { cursor: 'next_2' })).resolves.toEqual({
      kind: 'OK',
      items: [],
      nextCursor: null,
    });
    check(platform, '/v1/registration-requests?status=PENDING&limit=5&cursor=next_2');
  });

  it('keeps the tenant audit filters and pin when the active organization changes', async () => {
    const check = intercept({ items: [], nextCursor: null });
    const filters = workReportFilters({ days: '7', outcome: 'REFUSED' }, Date.UTC(2026, 0, 8));
    await expect(fetchWorkReport(tenant, filters)).resolves.toMatchObject({ kind: 'OK' });
    check(
      tenant,
      '/v1/audit-events?from=2026-01-01T00%3A00%3A00.000Z&to=2026-01-08T00%3A00%3A00.000Z&limit=25&outcome=REFUSED',
    );
  });
});
