/**
 * @jest-environment node
 */
import {
  canReadFleetInsights,
  fetchFleetInsights,
  fleetInsightsRange,
} from '@/server/fleet-insights';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';

jest.mock('@/server/env', () => ({
  webServerEnv: () => ({ API_GATEWAY_URL: 'http://gateway.test' }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
}));

const WINDOW = { from: '2026-11-12T20:30:00.000Z', to: '2026-11-18T20:30:00.000Z' };
const REPLY = {
  organizationId: 'ORG_A',
  ...WINDOW,
  earliestCompletionAt: '2026-11-14T08:00:00.000Z',
  maintenance: {
    completed: [
      {
        type: 'PREVENTIVE',
        count: 3,
        downtime: { knownCount: 1, totalMinutes: '55' },
        cost: [{ currency: 'IRR', amountMinor: '10000000000000027' }],
      },
    ],
  },
} as const;

function session(
  roles: readonly string[],
  { scoped = true, systemAdmin = false }: { scoped?: boolean; systemAdmin?: boolean } = {},
): WebSession {
  const claims = {
    org_id: 'ORG_B',
    org_ids: ['ORG_A', 'ORG_B'],
    org_roles: [...roles.map((role) => 'ORG_A:' + role), 'ORG_B:FLEET_MANAGER'],
    realm_access: { roles: systemAdmin ? ['SYSTEM_ADMIN'] : [] },
  };

  return {
    subject: 'USR_1',
    username: 'user',
    organizationId: scoped ? 'ORG_A' : null,
    accessToken: `fixture.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`,
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
}

beforeEach(() => jest.mocked(callGateway).mockReset());

it.each(['ORGANIZATION_ADMIN', 'FLEET_MANAGER'])('admits a pinned organization with %s', (role) => {
  expect(canReadFleetInsights(session([role]))).toBe(true);
});

it('allows a scoped system admin and does not fall back to the active organization of an unpinned token', async () => {
  expect(canReadFleetInsights(session(['OPERATOR'], { systemAdmin: true }))).toBe(true);
  await expect(
    fetchFleetInsights(session([], { scoped: false, systemAdmin: true }), WINDOW),
  ).resolves.toEqual({ kind: 'FORBIDDEN' });
  expect(callGateway).not.toHaveBeenCalled();
});

it('rejects an auditor even with a permitted role and checks the pinned organization only', async () => {
  await expect(fetchFleetInsights(session(['AUDITOR', 'FLEET_MANAGER']), WINDOW)).resolves.toEqual({
    kind: 'FORBIDDEN',
  });
  await expect(fetchFleetInsights(session(['OPERATOR']), WINDOW)).resolves.toEqual({
    kind: 'FORBIDDEN',
  });
  expect(callGateway).not.toHaveBeenCalled();
});

it('requests the data through the gateway with the pinned tenant and preserves exact costs', async () => {
  jest.mocked(callGateway).mockResolvedValue({ data: REPLY, correlationId: 'test-correlation' });
  await expect(fetchFleetInsights(session(['FLEET_MANAGER']), WINDOW)).resolves.toEqual({
    kind: 'OK',
    data: REPLY,
  });

  const request = jest.mocked(callGateway).mock.calls[0]![0];
  const url = new URL(request.path, request.baseUrl);
  expect(url.pathname).toBe('/v1/dashboards/fleet');
  expect(Object.fromEntries(url.searchParams)).toEqual(WINDOW);
  expect(new Headers(credentialHeaders(request.credential)).get('X-Organization-Id')).toBe('ORG_A');
});

it.each([
  ['another organization', { ...REPLY, organizationId: 'ORG_B' }],
  ['another query window', { ...REPLY, ...{ to: '2026-11-20T20:30:00.000Z' } }],
  [
    'invalid downtime',
    {
      ...REPLY,
      maintenance: {
        completed: [
          {
            ...REPLY.maintenance.completed[0],
            downtime: { knownCount: 0, totalMinutes: 'unavailable' },
          },
        ],
      },
    },
  ],
])('never displays a response with %s', async (_reason, response) => {
  jest.mocked(callGateway).mockResolvedValue({ data: response, correlationId: 'test-correlation' });
  await expect(fetchFleetInsights(session(['FLEET_MANAGER']), WINDOW)).resolves.toEqual({
    kind: 'MALFORMED',
    correlationId: 'test-correlation',
  });
});

it('distinguishes a service refusal from a temporary failure', async () => {
  jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(403, 'denied'));
  jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(503, 'unavailable'));
  await expect(fetchFleetInsights(session(['FLEET_MANAGER']), WINDOW)).resolves.toEqual({
    kind: 'FORBIDDEN',
  });
  await expect(fetchFleetInsights(session(['FLEET_MANAGER']), WINDOW)).resolves.toEqual({
    kind: 'UNAVAILABLE',
    status: 503,
    correlationId: 'unavailable',
  });
});

it('uses inclusive Tehran calendar days and a 30-day default including today', () => {
  expect(fleetInsightsRange({ start: '2026-11-13', end: '2026-11-18' })).toEqual({
    kind: 'OK',
    calendar: { start: '2026-11-13', end: '2026-11-18' },
    window: WINDOW,
  });
  expect(fleetInsightsRange({}, new Date('2026-11-17T23:45:00Z'))).toEqual({
    kind: 'OK',
    calendar: { start: '2026-10-20', end: '2026-11-18' },
    window: { from: '2026-10-19T20:30:00.000Z', to: WINDOW.to },
  });
  expect(fleetInsightsRange({ start: '2026-11-18', end: '2026-11-18' }).kind).toBe('OK');
});

it('rejects missing, repeated, impossible or reversed dates', () => {
  expect(fleetInsightsRange({ start: '2026-11-13' })).toMatchObject({
    kind: 'INVALID',
    reason: 'MISSING',
  });
  expect(fleetInsightsRange({ start: ['2026-11-13'], end: '2026-11-18' }).kind).toBe('INVALID');
  expect(fleetInsightsRange({ start: '2026-02-31', end: '2026-11-18' }).kind).toBe('INVALID');
  expect(fleetInsightsRange({ start: '2026-11-18', end: '2026-11-13' })).toMatchObject({
    kind: 'INVALID',
    reason: 'ORDER',
  });
});
