/** @jest-environment node */

import { CONTEXT_PARAM } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import { pageContext, pageHref } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { actingAccessToken } from '@/test/session-token';

import { GET } from './route';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'https://gateway.test',
    WEB_SESSION_SECRET: 'test-only-work-report-context',
  }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
}));

function session(organizationId: string | null, role = 'OPERATOR', platform = true): WebSession {
  return {
    subject: 'test-reader',
    username: 'test-reader',
    organizationId,
    accessToken: actingAccessToken(organizationId, [role], {
      realm_access: { roles: platform ? ['SYSTEM_ADMIN'] : [] },
    }),
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    accessTokenExpiresAt: 2000000000,
    issuedAt: 1900000000,
  };
}

const gateway = jest.mocked(callGateway);
const admin = session('ORG-TEST-A');
const other = session('ORG-TEST-B');
const end = '2026-01-15T12:00:00.000Z';
const snapshot = {
  days: '7',
  end,
  actorType: 'SERVICE',
  outcome: 'REFUSED',
  cursor: 'current-page',
};

function exportUrl(reader = admin): URL {
  return new URL(pageHref(reader, '/work-report/export', snapshot), 'https://portal.test');
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-16T12:00:00Z'));
  jest.mocked(currentSession).mockResolvedValue(admin);
});

afterEach(() => {
  jest.restoreAllMocks();
});

it.each([admin, session(null)])(
  'exports only the requested page for $organizationId',
  async (reader) => {
    jest.mocked(currentSession).mockResolvedValue(reader);
    gateway.mockResolvedValueOnce({
      correlationId: 'test-report',
      data: {
        items: [
          {
            id: 'test-event',
            occurredAt: end,
            actorType: 'SERVICE',
            actorId: 'private-actor',
            sourceService: 'test-service',
            action: '=test',
            resourceType: 'test-resource',
            outcome: 'REFUSED',
          },
        ],
        nextCursor: 'next-page',
      },
    });
    const response = await GET(new Request(exportUrl(reader)));
    expect(gateway).toHaveBeenCalledTimes(1);
    const { path, credential } = gateway.mock.calls[0]![0];
    expect(credentialHeaders(credential)['x-organization-id']).toBe(
      reader.organizationId ?? undefined,
    );
    const request = new URL(path, 'https://gateway.test');
    expect(request.pathname).toBe('/v1/audit-events');
    expect(Object.fromEntries(request.searchParams)).toEqual({
      from: '2026-01-08T12:00:00.000Z',
      to: end,
      limit: '25',
      actorType: 'SERVICE',
      outcome: 'REFUSED',
      cursor: 'current-page',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('Content-Type')).toContain('text/csv');
    const bytes = new Uint8Array(await response.arrayBuffer());
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    expect(bytes.subarray(0, bom.length)).toEqual(bom);
    const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    expect(body.startsWith('"occurred_at_utc",')).toBe(true);
    expect(body).toContain('"SERVICE","\'=test","test-resource"');
    expect(body).not.toContain('private-actor');
  },
);

it.each([
  [CONTEXT_PARAM, null],
  [CONTEXT_PARAM, pageContext(other)],
  [CONTEXT_PARAM, 'malformed'],
  [CONTEXT_PARAM, pageContext(session(null))],
  ['end', null],
  ['end', '2020-01-01T00:00:00Z'],
  ['end', '2025-10-18T11:59:59.999Z'],
  ['end', '2026-01-16T12:00:00.001Z'],
  ['cursor', 'invalid cursor'],
  ['outcome', 'invalid'],
] as const)('rejects %s = %s without exporting a default report', async (key, value) => {
  const url = exportUrl();
  if (value === null) url.searchParams.delete(key);
  else url.searchParams.set(key, value);
  const response = await GET(new Request(url));
  expect(response.status).toBe(400);
  expect(response.body).toBeNull();
  expect(gateway).not.toHaveBeenCalled();
});

it('refuses duplicate context even when the last tag is valid', async () => {
  const url = exportUrl(other);
  url.searchParams.append(CONTEXT_PARAM, pageContext(admin));
  expect((await GET(new Request(url))).status).toBe(400);
  expect(gateway).not.toHaveBeenCalled();
});

it.each(Object.entries(snapshot))(
  'rejects a repeated %s even with identical values',
  async (key, value) => {
    const url = exportUrl();
    url.searchParams.append(key, value);
    const response = await GET(new Request(url));
    expect(response.status).toBe(400);
    expect(response.body).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('rejects the displayed snapshot after the reader switches organizations', async () => {
  const url = exportUrl(admin);
  jest.mocked(currentSession).mockResolvedValue(other);
  const response = await GET(new Request(url));
  expect(response.status).toBe(400);
  expect(response.body).toBeNull();
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  [null, 401],
  [session('ORG-TEST-A', 'UNION_ADMIN', false), 403],
  [session('ORG-TEST-A', 'AUDITOR'), 403],
] as const)('enforces access before fetching (case %#)', async (reader, status) => {
  jest.mocked(currentSession).mockResolvedValue(reader);
  expect((await GET(new Request(exportUrl()))).status).toBe(status);
  expect(gateway).not.toHaveBeenCalled();
});

it.each([403, 503])('returns no CSV when the gateway replies %i', async (status) => {
  gateway.mockRejectedValueOnce(new GatewayRequestError(status, 'test-denial'));
  const response = await GET(new Request(exportUrl()));
  expect(response.status).toBe(status);
  expect(response.body).toBeNull();
});
