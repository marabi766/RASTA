/** @jest-environment node */
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { demandReplayWindowSeconds } from '@/server/demand-replay';
import type { AggregationRecord } from '@/server/demands';
import { mintAggregationCancel } from '@/server/aggregation-cancel';
import type { WebSession } from '@/server/session';
import { rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import { submitAggregationCancel, submitAggregationCancelStatus } from './cancel-actions';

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

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'synthetic-only-cancellation-test-session-key',
  RASTA_PROVINCE_PROFILE: rfqProfile,
});

const gateway = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const session = jest.mocked(currentSession);
function member(organizationId: string, role = 'ORGANIZATION_ADMIN'): WebSession {
  return {
    subject: 'user',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, [role], { sub: 'user', rasta_uid: 'USR_1' }),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}
const buyer = member('ORG-A');
const ready: AggregationRecord = {
  id: 'AGG-1',
  organizationId: 'ORG-A',
  productId: 'product-marker',
  status: 'READY',
  openedAt: '2026-12-16T07:00:00.000Z',
  closesAt: '2026-12-16T08:00:00.000Z',
  totalQuantity: 3,
  demandCount: 2,
  extensionCount: 0,
  setting: { windowHours: 1, minQuantity: 1, shortfallPolicy: 'CLOSE', settingVersion: 1 },
  closedAt: '2026-12-16T08:00:00.000Z',
  cancelledAt: null,
  cancelReason: null,
  rfqId: null,
  version: 7,
};
const issued = { ...ready, status: 'RFQ_ISSUED', rfqId: 'RFQ-1', version: ready.version + 1 };

function scope(now = Date.now()): { csrfToken: string; baseline: string } {
  const fields = mintAggregationCancel(buyer, ready, now);
  if (!fields) throw new Error('Missing cancellation scope');
  return fields;
}
beforeEach(() => {
  gateway.mockReset();
  session.mockResolvedValue(buyer);
});

const cancelled = {
  ...ready,
  status: 'CANCELLED',
  cancelReason: 'another buyer’s private reason',
  cancelledAt: '2026-12-17T08:00:00.000Z',
  version: ready.version + 1,
};

it.each([cancelled, issued])('reads only $status after a lost cancellation POST', async (row) => {
  const tokens = scope();
  const post = new FormData();
  post.set(CSRF_FIELD, tokens.csrfToken);
  post.set(BASELINE_FIELD, tokens.baseline);
  post.set('reason', 'synthetic-reason');
  gateway
    .mockRejectedValueOnce(new Error('private-error'))
    .mockResolvedValueOnce(Response.json(row));
  const result = await submitAggregationCancel(null, post);
  expect(result).toMatchObject({ kind: 'UNCONFIRMED', digest: expect.any(String) });
  await expect(submitAggregationCancelStatus(tokens)).resolves.toEqual({ kind: row.status });
  expect(
    gateway.mock.calls.map(([url, init]) => [init?.method ?? 'GET', new URL(String(url)).pathname]),
  ).toEqual([
    ['POST', '/v1/aggregations/AGG-1/cancel'],
    ['GET', '/v1/aggregations/AGG-1'],
  ]);
  expect(gateway.mock.calls[1]![1]?.body).toBeUndefined();
});

it('checks the current session, buyer grant and tenant before reading', async () => {
  const tokens = scope();
  for (const current of [
    member('ORG-B'),
    { ...buyer, subject: 'other' },
    member('ORG-A', 'SUPPLIER'),
    { ...buyer, csrfToken: 'rotated' },
  ]) {
    session.mockResolvedValueOnce(current);
    await expect(submitAggregationCancelStatus(tokens)).resolves.toEqual({ kind: 'UNRESOLVED' });
  }
  session.mockResolvedValueOnce(null);
  await expect(submitAggregationCancelStatus(tokens)).resolves.toEqual({
    kind: 'REFUSED',
    reason: 'NO_SESSION',
  });
  expect(gateway).not.toHaveBeenCalled();
});

it('rejects invalid CSRF, a substituted target and stale or tampered baselines before reading', async () => {
  const tokens = scope();
  for (const input of [
    { ...tokens, csrfToken: 'wrong' },
    { ...tokens, id: 'AGG-2' },
    { ...tokens, baseline: tokens.baseline + '!' },
    scope(Date.now() - demandReplayWindowSeconds() * 1000 - 1000),
  ]) {
    await expect(submitAggregationCancelStatus(input)).resolves.toEqual({ kind: 'UNRESOLVED' });
  }
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  ready,
  { ...cancelled, organizationId: 'ORG-B' },
  { ...issued, id: 'AGG-2' },
  { ...issued, productId: 'other' },
  { ...issued, version: issued.version + 1 },
  { ...issued, rfqId: null },
  { ...cancelled, totalQuantity: ready.totalQuantity + 1 },
  { ...cancelled, setting: { ...ready.setting, settingVersion: 2 } },
  { ...cancelled, closedAt: '2026-12-16T08:00:01.000Z' },
  { ...cancelled, cancelledAt: null },
])('leaves a foreign, stale or inconsistent response unresolved (#%#)', async (row) => {
  gateway.mockResolvedValueOnce(Response.json(row));
  await expect(submitAggregationCancelStatus(scope())).resolves.toEqual({ kind: 'UNRESOLVED' });
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('preserves the original digest on an unavailable GET and refuses changed retry content', async () => {
  const tokens = scope();
  const post = new FormData();
  post.set(CSRF_FIELD, tokens.csrfToken);
  post.set(BASELINE_FIELD, tokens.baseline);
  post.set('reason', 'synthetic-reason');
  gateway
    .mockRejectedValueOnce(new Error('lost'))
    .mockResolvedValueOnce(Response.json({ private: 'marker' }, { status: 503 }));
  const retry = await submitAggregationCancel(null, post);
  if (retry.kind !== 'UNCONFIRMED' || !retry.digest) throw new Error('Missing retry digest');
  await expect(submitAggregationCancelStatus(tokens)).resolves.toEqual({ kind: 'UNRESOLVED' });
  post.set('reason', 'changed reason');
  await expect(submitAggregationCancel(retry, post)).resolves.toEqual(retry);
  expect(gateway).toHaveBeenCalledTimes(2);
});
