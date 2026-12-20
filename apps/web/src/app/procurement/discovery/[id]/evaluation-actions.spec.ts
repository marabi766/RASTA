/** @jest-environment node */
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { pageHref } from '@/server/page-context';
import { mintFinalization } from '@/server/rfq-evaluation';
import type { RfqDetail } from '@/server/rfqs';
import type { WebSession } from '@/server/session';
import { rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import { checkFinalization, submitFinalization } from './evaluation-actions';

jest.mock('next/navigation', () => ({
  redirect(url: string): never {
    throw new Error(url);
  },
}));

jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: () => 'NO_SESSION',
}));
jest.mock('@/server/credential-fetch', () => {
  const actual = jest.requireActual<typeof transport>('@/server/credential-fetch');
  const credentialFetch: typeof actual.credentialFetch = (input, init) =>
    actual.credentialFetch(input, init, gateway);
  return { ...actual, credentialFetch };
});

const gateway = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const buyer: WebSession = {
  subject: 'test',
  username: 'buyer',
  organizationId: 'ORG-A',
  accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR-test' }),
  accessTokenExpiresAt: 2000000000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1900000000,
};
const rfq: RfqDetail = {
  id: 'RFQ_01J00000000000000000000000',
  version: 3,
  status: 'EVALUATING',
  organizationId: 'ORG-A',
  aggregationId: 'AGG-1',
  productId: 'part',
  totalQuantity: 3,
  procurementNature: 'INQUIRY',
  issuedAt: '2026-12-10T08:00:00.000Z',
  quotationClosingAt: '2026-12-15T08:00:00.000Z',
  closedAt: '2026-12-15T08:00:00.000Z',
  cancelledAt: null,
  buyerFields: false,
  criteria: [
    {
      code: 'QUALITY',
      label: 'کیفیت',
      weightBp: 10000,
      scoringMethod: 'MANUAL_SCORE',
      maxScore: 10,
    },
  ],
};
const root = `http://gateway.test:3000/v1/rfqs/${rfq.id}`;

beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'synthetic-test-session-key-for-preview-only',
    RASTA_PROVINCE_PROFILE: rfqProfile,
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: 'ORGANIZATION_ADMIN',
  });
  gateway.mockReset();
  jest.mocked(currentSession).mockResolvedValue(buyer);
});

function answer(value: unknown, status = 200): void {
  gateway.mockImplementationOnce(async () => Response.json(value, { status }));
}

const frozen = { ...rfq, version: 4, status: 'EVALUATED' };
const matrix = {
  rfqId: rfq.id,
  ready: true,
  readinessBlockedBy: null,
  ownScoring: [],
  rows: [
    {
      quotationId: 'QOT_01J00000000000000000000001',
      rank: 1,
      tied: false,
      totalScaled: '10000000',
    },
  ],
};

const held = { kind: 'UNCONFIRMED', correlationId: 'COR-1' } as const;
const unavailable = { ...held, status: 'UNAVAILABLE' };

function form(): FormData {
  const fields = mintFinalization(buyer, rfq, matrix)!;
  const data = new FormData();
  data.set('csrf', fields.csrfToken);
  data.set('baseline', fields.baseline);
  return data;
}

it('recovers a lost reply through buyer reads alone, even after pending and an outage', async () => {
  const data = form();
  data.set('confirm', 'freeze');
  gateway.mockRejectedValueOnce(new Error('lost response'));
  const state = await submitFinalization(null, data);
  expect(state).toMatchObject({ kind: 'UNCONFIRMED', baseline: data.get('baseline') });
  data.delete('confirm');
  answer(rfq);
  if (state.kind !== 'UNCONFIRMED') throw new Error('Expected unresolved send');
  const pending = await checkFinalization(state, data);
  expect(pending).toEqual({
    kind: 'UNCONFIRMED',
    correlationId: state.correlationId,
    status: 'PENDING',
  });
  gateway.mockRejectedValueOnce(new Error('private upstream detail'));
  const outage = await checkFinalization(pending, data);
  expect(outage).toEqual({ ...pending, status: 'UNAVAILABLE' });
  answer(frozen);
  answer(matrix);
  const target =
    pageHref(buyer, '/procurement/discovery/' + rfq.id, { side: 'BUYER', evaluation: '1' }) +
    '#rfq-evaluation';
  await expect(checkFinalization(outage, data)).rejects.toThrow(target);
  expect(
    gateway.mock.calls.map(([url, init]) => [
      String(url),
      init?.method ?? 'GET',
      new Headers(init?.headers).get('x-organization-id'),
    ]),
  ).toEqual([
    [root + '/evaluate', 'POST', 'ORG-A'],
    [root, 'GET', 'ORG-A'],
    [root, 'GET', 'ORG-A'],
    [root, 'GET', 'ORG-A'],
    [root + '/evaluation', 'GET', 'ORG-A'],
  ]);
  expect(new Headers(gateway.mock.calls[0]?.[1]?.headers).get('idempotency-key')).toBeTruthy();
});

it('refuses switched buyers, lost roles, another subject and ended sessions before reading', async () => {
  const data = form();
  for (const session of [
    {
      ...buyer,
      organizationId: 'ORG-B',
      accessToken: actingAccessToken('ORG-B', ['ORGANIZATION_ADMIN']),
    },
    { ...buyer, accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN', 'SUPPLIER']) },
    { ...buyer, subject: 'other' },
    null,
  ]) {
    jest.mocked(currentSession).mockResolvedValueOnce(session);
    expect(await checkFinalization(held, data)).toEqual(unavailable);
  }
  expect(gateway).not.toHaveBeenCalled();
});

it('requires a valid signature, CSRF, live deadline and only the read fields', async () => {
  for (const [key, value] of [
    ['baseline', 'forged'],
    ['csrf', 'wrong'],
    ['confirm', 'freeze'],
  ] as const) {
    const data = form();
    data.set(key, value);
    expect(await checkFinalization(held, data)).toEqual(unavailable);
  }
  const expired = form();
  jest.spyOn(Date, 'now').mockReturnValueOnce(Date.now() + 86400000);
  expect(await checkFinalization(held, expired)).toEqual(unavailable);
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  { ...frozen, organizationId: 'ORG-B' },
  { ...frozen, id: 'RFQ-2' },
  { ...frozen, version: 5 },
  { ...rfq, version: 4 },
])('rejects inconsistent RFQ detail %# before reading rankings', async (detail) => {
  answer(detail);
  expect(await checkFinalization(held, form())).toEqual(unavailable);
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each([
  [403, { private: 'denied' }],
  [503, { private: 'down' }],
  [200, { ...matrix, rfqId: 'RFQ-2' }],
  [200, { ...matrix, rows: [] }],
] as const)('does not open or expose an unverified matrix %#', async (status, payload) => {
  answer(frozen);
  answer(payload, status);
  expect(await checkFinalization(held, form())).toEqual(unavailable);
  expect(gateway).toHaveBeenCalledTimes(2);
});
