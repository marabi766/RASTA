/** @jest-environment node */
import { actingAccessToken } from '@/test/session-token';
import { readSource } from '@/test/service-source';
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
it.each(['performance-summary.json', 'performance-shortfall.json'])(
  'accepts the exact private replay projection from %s',
  async (fixture) => {
    const replaySummary: unknown = JSON.parse(
      readSource('services', 'supplier-service', 'src', 'performance', '__fixtures__', fixture),
    );
    const supplierId = 'SUP_OWN';
    const organizationId = 'ORG-SUPPLIER';
    const session = viewer(['SUPPLIER'], organizationId);
    const data = { ...detail, id: supplierId, organizationId };
    respond(replaySummary);
    expect(await fetchOwnPerformance(session, supplierId, { kind: 'OK', data })).toStrictEqual({
      kind: 'OK',
      data: replaySummary,
    });
  },
);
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
const [sampled, absent] = measured.components;
it.each([
  { score: '100.01' },
  { score: '1' },
  { score: 0 },
  { coverageBp: 8100 },
  { coverageBp: 10000, components: [{ ...sampled, effectiveWeightBp: 8500 }, absent] },
  { eligibleSampleCount: 0 },
  { coverageBp: 0, components: [{ ...absent, configuredWeightBp: 10000 }] },
  { components: [] },
  { components: [sampled, { ...absent, component: sampled.component }] },
  { components: [sampled, { ...absent, configuredWeightBp: 1499 }] },
  { components: [sampled, { ...absent, componentScoreCentis: 0 }] },
  { components: [sampled, { ...absent, effectiveWeightBp: 0 }] },
  { components: [{ ...sampled, sampleCount: 13 }, absent] },
  { components: [{ ...sampled, componentScoreCentis: null }, absent] },
  { components: [{ ...sampled, effectiveWeightBp: null }, absent] },
  { components: [{ ...sampled, effectiveWeightBp: 9999 }, absent] },
  { components: [{ ...sampled, sourceEventIds: ['hidden'] }, absent] },
  { formulaVersion: 0 },
  { windowEnd: measured.windowStart },
  { windowStart: measured.windowEnd, windowEnd: measured.windowStart },
  { calculatedAt: measured.windowStart },
  { organizationId: 'ORG_X' },
  { supplierId: 'SUP_X' },
  { sourceEventIds: ['hidden'] },
  { provenance: { organizationId: identity.organizationId } },
])('refuses inconsistent or identifying payload %#', async (partial) => {
  respond({ ...measured, ...partial });
  expect((await fetchOwnPerformance(owner, 'SUP_1', record))?.kind).toBe('MALFORMED');
});
it.each([
  'NO_ACTIVE_FORMULA',
  'INCOMPATIBLE_FORMULA',
  'INCOMPATIBLE_EVIDENCE',
  'INSUFFICIENT_DATA',
  'INSUFFICIENT_COVERAGE',
])('keeps reason-only responses for %s without inventing evidence', async (reason) => {
  const data = { ...identity, status: 'UNAVAILABLE', reason };
  respond(data);
  expect(await fetchOwnPerformance(owner, 'SUP_1', record)).toEqual({ kind: 'OK', data });
  respond({ ...data, score: '0.00' });
  expect((await fetchOwnPerformance(owner, 'SUP_1', record))?.kind).toBe('MALFORMED');
});
const belowCoverage = {
  ...identity,
  status: 'UNAVAILABLE',
  reason: 'INSUFFICIENT_COVERAGE',
  eligibleSampleCount: 2,
  minSampleCount: 2,
  coverageBp: 7499,
  minCoverageBp: 7500,
};
it.each([
  belowCoverage,
  { ...belowCoverage, coverageBp: 0, minCoverageBp: 0 },
  { ...belowCoverage, reason: 'INSUFFICIENT_DATA', eligibleSampleCount: 0, coverageBp: 0 },
  { ...belowCoverage, reason: 'INSUFFICIENT_DATA', eligibleSampleCount: 1, coverageBp: 10000 },
])('preserves actual shortfall values and unavailable status %#', async (data) => {
  respond(data);
  expect(await fetchOwnPerformance(owner, 'SUP_1', record)).toStrictEqual({ kind: 'OK', data });
});
it.each([
  { supplierId: 'SUP_OTHER' },
  { organizationId: 'ORG_OTHER' },
  { reason: 'NO_ACTIVE_FORMULA' },
  { reason: 'INCOMPATIBLE_FORMULA' },
  { reason: 'INCOMPATIBLE_EVIDENCE' },
  { reason: 'INSUFFICIENT_DATA' },
  { eligibleSampleCount: 1 },
  { reason: 'INSUFFICIENT_DATA', eligibleSampleCount: 0 },
  { eligibleSampleCount: 2.5 },
  { minSampleCount: 0 },
  { minSampleCount: undefined },
  { coverageBp: 7500 },
  { coverageBp: -1 },
  { minCoverageBp: 10001 },
  { minCoverageBp: '7500' },
  { score: '0.00' },
  { components: [] },
  { sourceEventIds: ['private'] },
  { provenance: { organizationId: identity.organizationId } },
])('rejects foreign, incomplete or inconsistent shortfall evidence %#', async (patch) => {
  respond({ ...belowCoverage, ...patch });
  expect((await fetchOwnPerformance(owner, 'SUP_1', record))?.kind).toBe('MALFORMED');
});
it('rejects unknown reasons and private evidence even for unavailable summaries', async () => {
  const data = { ...identity, status: 'UNAVAILABLE' };
  respond({ ...data, reason: 'UNKNOWN' });
  expect((await fetchOwnPerformance(owner, 'SUP_1', record))?.kind).toBe('MALFORMED');
  respond({ ...data, reason: 'INSUFFICIENT_DATA', sourceEventIds: ['private'] });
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
