/** @jest-environment node */
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { demandReplayWindowSeconds } from '@/server/demand-replay';
import type { AggregationRecord } from '@/server/demands';
import { pageContext } from '@/server/page-context';
import { mintRfqIssue } from '@/server/rfq-issue';
import type { WebSession } from '@/server/session';
import { rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import { checkRfqIssue, submitRfqIssue } from './issue-actions';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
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
  WEB_SESSION_SECRET: 'synthetic-only-rfq-recovery-test-session-key',
  RASTA_PROVINCE_PROFILE: rfqProfile,
});

const gateway = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const session = jest.mocked(currentSession);
function member(organizationId: string, role = 'ORGANIZATION_ADMIN'): WebSession {
  return {
    subject: 'user',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, [role]),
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
  const fields = mintRfqIssue(buyer, ready, now);
  if (!fields) throw new Error('Missing issuance scope');
  return { csrfToken: fields.csrfToken, baseline: fields.baseline };
}
function issueForm(tokens: ReturnType<typeof scope>): FormData {
  const post = new FormData();
  post.set(CSRF_FIELD, tokens.csrfToken);
  post.set(BASELINE_FIELD, tokens.baseline);
  post.set('procurementNature', 'INQUIRY');
  post.set('quotationClosingAt', '2026-12-20T11:30');
  post.set('invitedSupplierOrganizationIds', 'ORG-B');
  post.set('code.0', 'QUALITY');
  post.set('label.0', 'کیفیت');
  post.set('weightBp.0', '10000');
  post.set('scoringMethod.0', 'MANUAL_SCORE');
  post.set('maxScore.0', '10');
  return post;
}

beforeEach(() => {
  gateway.mockReset();
  session.mockResolvedValue(buyer);
});

it('recovers a buyer link after a lost reply with exactly one issue POST and one scoped GET', async () => {
  const tokens = scope();
  const post = issueForm(tokens);
  gateway
    .mockRejectedValueOnce(new Error('private-lost-reply'))
    .mockResolvedValueOnce(Response.json({ ...issued, privateField: 'private-marker' }));
  await expect(submitRfqIssue(null, post)).resolves.toMatchObject({ kind: 'UNCONFIRMED' });
  await expect(checkRfqIssue(tokens)).resolves.toBe(
    '/procurement/discovery/RFQ-1?side=BUYER&ctx=' + pageContext(buyer),
  );
  expect(
    gateway.mock.calls.map(([url, init]) => [init?.method ?? 'GET', new URL(String(url)).pathname]),
  ).toEqual([
    ['POST', '/v1/aggregations/AGG-1/rfq'],
    ['GET', '/v1/aggregations/AGG-1'],
  ]);
  expect(gateway.mock.calls[1]![1]?.body).toBeUndefined();
});

it('blocks another buying organization from issuing or replaying a lost receipt with its own CSRF token', async () => {
  const post = issueForm(scope());
  gateway.mockRejectedValueOnce(new Error('private-lost-reply'));
  const lost = await submitRfqIssue(null, post);
  if (lost.kind !== 'UNCONFIRMED') throw new Error('Expected unresolved issuance');
  expect(gateway).toHaveBeenCalledTimes(1);

  const otherBuyer = { ...member('ORG-G'), csrfToken: 'other-buyer-csrf' };
  session.mockResolvedValue(otherBuyer);
  post.set(CSRF_FIELD, otherBuyer.csrfToken);
  await expect(submitRfqIssue(lost, post)).resolves.toEqual(lost);
  await expect(submitRfqIssue(null, post)).resolves.toMatchObject({ kind: 'RELOAD' });
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('rejects a switched tenant, changed principal, lost grant or logout before doing a read', async () => {
  const tokens = scope();
  for (const current of [
    member('ORG-B'),
    { ...buyer, subject: 'other' },
    member('ORG-A', 'SUPPLIER'),
    null,
  ]) {
    session.mockResolvedValueOnce(current);
    await expect(checkRfqIssue(tokens)).resolves.toBeNull();
  }
  expect(gateway).not.toHaveBeenCalled();
});

it('rejects forged, expired and client-selected scopes before doing a read', async () => {
  const tokens = scope();
  for (const invalid of [
    { ...tokens, csrfToken: 'wrong' },
    { ...tokens, baseline: tokens.baseline + 'x' },
    { ...tokens, id: 'AGG-2' },
    scope(Date.now() - (demandReplayWindowSeconds() + 1) * 1000),
  ])
    await expect(checkRfqIssue(invalid)).resolves.toBeNull();
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  ready,
  { ...issued, rfqId: null },
  { ...issued, rfqId: '../private' },
  { ...issued, organizationId: 'ORG-B' },
  { ...issued, id: 'AGG-2' },
  { ...issued, version: 9 },
  { ...issued, productId: 'other' },
  { ...issued, totalQuantity: 4 },
  { ...issued, closedAt: '2026-12-16T08:00:00.001Z' },
])('withholds an unresolved or inconsistent aggregation link #%#', async (row) => {
  gateway.mockResolvedValueOnce(Response.json(row));
  await expect(checkRfqIssue(scope())).resolves.toBeNull();
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('withholds gateway errors without replaying the issue', async () => {
  gateway.mockRejectedValueOnce(new Error('private-marker'));
  await expect(checkRfqIssue(scope())).resolves.toBeNull();
  expect(gateway).toHaveBeenCalledTimes(1);
});
