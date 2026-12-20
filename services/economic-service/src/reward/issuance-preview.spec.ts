import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { previewIssuancePoints } from './issuance-preview';

const organizationId = 'ORG-TEST-BUYER';
const other = 'ORG-TEST-OTHER';
const beneficiaryUserId = 'USR-TEST-BUYER';
const issuanceId = 'test-issuance';
const request = { organizationId, issuanceId, beneficiaryUserId };
const principal = createSystemContext({
  organizationId,
  callerService: 'economic-service',
  correlationId: 'test-issuance-preview',
});
const issuedAt = '2026-03-31T23:59:59.000Z';
const asOf = new Date('2026-04-01T00:00:00.000Z');
const issued = {
  ...request,
  kind: 'NEW_SALE',
  status: 'ISSUED',
  verified: true,
  simulated: false,
  revokedAt: null,
  issuedAt,
};
const rule = {
  organizationId,
  ruleId: 'sample-rule',
  source: 'FIXTURE',
  status: 'ACTIVE',
  kind: issued.kind,
  validFrom: issuedAt,
  validTo: asOf.toISOString(),
  points: 50,
  periodType: 'MONTH',
  periodCap: 100,
};
const usage = {
  organizationId,
  beneficiaryUserId,
  ruleId: rule.ruleId,
  periodKey: '2026-03',
  usedPoints: 80,
};

function fixture() {
  const readIssuance = jest.fn().mockResolvedValue(issued);
  const dependencies = {
    readIssuance,
    profile: { provinceId: 'test', modules: ['insurance', 'rewards'] },
    rule,
    usage,
  };
  return {
    ...dependencies,
    preview: (overrides: Partial<Parameters<typeof previewIssuancePoints>[1]> = {}) =>
      runWithContext(principal, () =>
        previewIssuancePoints(request, { ...dependencies, ...overrides }, asOf),
      ),
  };
}

const refused = { eligible: false, reason: 'SOURCE_UNCONFIRMED' };
const noRule = { eligible: false, reason: 'NO_ELIGIBLE_RULE' };

describe('internal insurance issuance preview', () => {
  it('reproduces one capped candidate across retries using the issuance month', async () => {
    const { preview, readIssuance } = fixture();
    const expected = {
      eligible: true,
      replayIdentity: { organizationId, issuanceId },
      beneficiaryUserId,
      kind: issued.kind,
      issuedAt,
      ruleId: rule.ruleId,
      periodKey: usage.periodKey,
      points: 20,
    };
    await expect(preview()).resolves.toStrictEqual(expected);
    await expect(preview()).resolves.toStrictEqual(expected);
    expect(readIssuance.mock.calls).toEqual([
      [organizationId, issuanceId],
      [organizationId, issuanceId],
    ]);
    readIssuance.mockResolvedValue({ ...issued, revokedAt: asOf.toISOString() });
    await expect(preview()).resolves.toStrictEqual(refused);
  });

  it('limits renewal points to the configured amount and distinguishes another issuance', async () => {
    const { readIssuance, ...dependencies } = fixture();
    const renewal = { ...request, issuanceId: 'test-renewal' };
    readIssuance.mockResolvedValue({ ...issued, ...renewal, kind: 'RENEWAL' });
    const result = await runWithContext(principal, () =>
      previewIssuancePoints(
        renewal,
        {
          ...dependencies,
          readIssuance,
          rule: { ...rule, kind: 'RENEWAL' },
          usage: { ...usage, usedPoints: 0 },
        },
        asOf,
      ),
    );
    expect(result).toMatchObject({
      eligible: true,
      replayIdentity: { organizationId, issuanceId: renewal.issuanceId },
      kind: 'RENEWAL',
      issuedAt,
      points: 50,
    });
  });

  it.each([
    undefined,
    { ...principal, authType: 'USER' as const },
    { ...principal, roles: [] },
    { ...principal, callerService: 'asset-service' },
    { ...principal, organizationId: other, organizationIds: [organizationId] },
  ])('refuses unauthorized caller %# before any lookup', async (caller) => {
    const dependencies = fixture();
    const run = () => previewIssuancePoints(request, dependencies, asOf);
    await expect(caller ? runWithContext(caller, run) : run()).resolves.toEqual(refused);
    expect(dependencies.readIssuance).not.toHaveBeenCalled();
  });

  it.each(['insurance', 'rewards'])(
    'requires both modules when only %s is selected',
    async (module) => {
      const { preview, readIssuance } = fixture();
      await expect(
        preview({ profile: { provinceId: 'test', modules: [module] } }),
      ).resolves.toEqual({
        eligible: false,
        reason: 'DISABLED',
      });
      expect(readIssuance).not.toHaveBeenCalled();
    },
  );

  it.each([
    null,
    { status: 'PENDING' },
    { status: 'SIMULATED' },
    { simulated: true },
    { simulated: undefined },
    { status: 'REVOKED' },
    { revokedAt: undefined },
    { verified: false },
    { organizationId: other },
    { issuanceId: 'test-other' },
    { beneficiaryUserId: 'USR-TEST-OTHER' },
    { issuedAt: '2026-03-31T23:59:59.0001Z' },
    { issuedAt: '2026-04-02T00:00:00.000Z' },
  ])('requires independent, current, matching owner evidence %#', async (change) => {
    const { readIssuance, preview } = fixture();
    readIssuance.mockResolvedValue(change && { ...issued, ...change });
    await expect(preview()).resolves.toStrictEqual(refused);
  });

  it('rejects self-attestation and suppresses owner errors', async () => {
    const dependencies = fixture();
    await expect(
      runWithContext(principal, () => previewIssuancePoints(issued, dependencies, asOf)),
    ).resolves.toEqual(refused);
    expect(dependencies.readIssuance).not.toHaveBeenCalled();
    dependencies.readIssuance.mockRejectedValue(new Error('private owner response'));
    await expect(dependencies.preview()).resolves.toStrictEqual({
      eligible: false,
      reason: 'UPSTREAM_UNAVAILABLE',
    });
  });

  it.each([
    { rule: undefined },
    { rule: { ...rule, organizationId: other } },
    { rule: { ...rule, source: undefined } },
    { rule: { ...rule, status: 'INACTIVE' } },
    { rule: { ...rule, creditPerPointMinor: '1' } },
    { rule: { ...rule, periodCap: undefined } },
    { rule: { ...rule, validTo: issuedAt } },
    { rule: { ...rule, validFrom: asOf.toISOString() } },
    { rule: { ...rule, kind: 'RENEWAL' } },
    { usage: null },
    { usage: { ...usage, organizationId: other } },
    { usage: { ...usage, beneficiaryUserId: 'USR-TEST-OTHER' } },
    { usage: { ...usage, ruleId: 'other' } },
    { usage: { ...usage, periodKey: '2026-04' } },
    { usage: { ...usage, usedPoints: -1 } },
    { usage: { ...usage, usedPoints: 1.5 } },
    { usage: { ...usage, usedPoints: rule.periodCap } },
  ])('fails closed on absent, mismatched or exhausted terms %#', async (change) => {
    await expect(fixture().preview(change)).resolves.toStrictEqual(noRule);
  });
});
