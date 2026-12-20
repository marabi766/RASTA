/** @jest-environment node */
import { actingAccessToken } from '@/test/session-token';
import { fetchOwnPerformance, type SupplierDetail } from './suppliers';
import type { WebSession } from './session';

const identity = { supplierId: 'SUP_1', organizationId: 'ORG_OWNER' };
const detail: SupplierDetail = {
  id: 'SUP_1',
  organizationId: 'ORG_OWNER',
  displayName: 'البرز',
  status: 'ACTIVE',
  capabilities: [],
  qualifiedFor: [],
  registeredAt: '2026-05-01T00:00:00Z',
  qualifications: [],
  suspensions: [],
};
const record = { kind: 'OK', data: detail } as const;
function viewer(roles: string[], org = identity.organizationId): WebSession {
  return {
    subject: 'USR_1',
    username: 'owner',
    organizationId: org,
    accessToken: actingAccessToken(org, roles),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test-refresh',
    csrfToken: 'csrf',
    issuedAt: 1_900_000_000,
  };
}
const owner = viewer(['SUPPLIER']);
const measured = {
  ...identity,
  status: 'MEASURED',
  score: '0.00',
  formulaVersion: 2,
  windowStart: '2026-01-01T00:00:00.000Z',
  windowEnd: '2026-02-01T00:00:00.000Z',
  calculatedAt: '2026-02-01T00:00:00.000Z',
  eligibleSampleCount: 12,
  coverageBp: 8500,
  components: [
    {
      component: 'ON_TIME',
      configuredWeightBp: 8500,
      effectiveWeightBp: 10000,
      componentScoreCentis: 0,
      sampleCount: 12,
    },
    {
      component: 'QUALITY',
      configuredWeightBp: 1500,
      effectiveWeightBp: null,
      componentScoreCentis: null,
      sampleCount: 0,
    },
  ],
};

const original = globalThis.fetch;
const gateway = jest.fn();
beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
  });
  globalThis.fetch = gateway;
});
afterEach(() => {
  globalThis.fetch = original;
  gateway.mockReset();
});
function respond(data: unknown, status = 200) {
  gateway.mockImplementationOnce(
    async () =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  );
}
it.each(['SUPPLIER', 'ORGANIZATION_ADMIN', 'WORKSHOP', 'CONTRACTOR'])(
  'reads only the owner summary without dropping zero for %s',
  async (role) => {
    respond(measured);
    expect(await fetchOwnPerformance(viewer([role]), identity.supplierId, record)).toEqual({
      kind: 'OK',
      data: measured,
    });
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(String(gateway.mock.calls[0][0])).toBe(
      'http://gateway.test:3000/v1/suppliers/SUP_1/performance',
    );
  },
);
it('skips absent, mismatched, unauthorized and cross-organization records', async () => {
  for (const session of [
    viewer(['SUPPLIER'], 'ORG_OTHER'),
    viewer(['SYSTEM_ADMIN']),
    viewer(['UNION_ADMIN']),
    viewer(['PROCUREMENT_USER']),
    viewer(['AUDITOR', 'SUPPLIER']),
  ]) {
    expect(await fetchOwnPerformance(session, 'SUP_1', record)).toBeUndefined();
  }
  expect(await fetchOwnPerformance(owner, 'SUP_1', { kind: 'NOT_FOUND' })).toBeUndefined();
  expect(await fetchOwnPerformance(owner, 'SUP_2', record)).toBeUndefined();
  expect(
    await fetchOwnPerformance(owner, '..', { kind: 'OK', data: { ...detail, id: '..' } }),
  ).toBeUndefined();
  expect(gateway).not.toHaveBeenCalled();
});
it.each([
  { score: '100.01' },
  { score: '1' },
  { score: 0 },
  { coverageBp: 8100 },
  { components: [] },
  { formulaVersion: 0 },
  { windowEnd: measured.windowStart },
  { organizationId: 'ORG_X' },
  { supplierId: 'SUP_X' },
  { sourceEventIds: ['hidden'] },
  { components: [measured.components[0], measured.components[0]] },
])('refuses inconsistent or identifying payload %#', async (partial) => {
  respond({ ...measured, ...partial });
  expect((await fetchOwnPerformance(owner, 'SUP_1', record))?.kind).toBe('MALFORMED');
});
it('retains a specific data gap without inventing a score', async () => {
  const data = { ...identity, status: 'UNAVAILABLE', reason: 'INSUFFICIENT_DATA' };
  respond(data);
  expect(await fetchOwnPerformance(owner, 'SUP_1', record)).toEqual({ kind: 'OK', data });
  respond({ ...data, score: '0.00' });
  expect((await fetchOwnPerformance(owner, 'SUP_1', record))?.kind).toBe('MALFORMED');
});
it.each([403, 404, 503])('keeps private error bodies out of view for %d', async (status) => {
  respond({ reason: 'internal evidence' }, status);
  const result = await fetchOwnPerformance(owner, 'SUP_1', record);
  expect(result?.kind).toBe(
    status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND' : 'UNAVAILABLE',
  );
  expect(JSON.stringify(result)).not.toContain('internal evidence');
});
