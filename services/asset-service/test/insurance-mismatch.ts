import type { INestApplication } from '@nestjs/common';
import { z } from 'zod';
import { InsuranceService } from '../src/insurance/insurance.service';
import type { PolicyVerificationAdapter, verifyPolicy } from '../src/insurance/policy-verification';
import { portal, type portalSession } from './insurance-portal';

export async function exerciseMismatchRecovery(
  app: INestApplication,
  session: ReturnType<typeof portalSession>,
  policy: Parameters<typeof verifyPolicy>[1],
  otherPolicyNumber: string,
  verification: jest.Mocked<PolicyVerificationAdapter>,
): Promise<() => Promise<unknown>> {
  const { organizationId, assetId, id, ownershipGeneration, policyNumber, insurerName, coverage } =
    policy;
  const scope = { organizationId, assetId, id, ownershipGeneration };
  const corrected = {
    ...scope,
    policyNumber,
    insurerName,
    coverage,
    validFrom: policy.validFrom.toISOString(),
    validTo: policy.validTo.toISOString(),
  };
  verification.lookup.mockImplementation((request) =>
    request.id === id ? { ...corrected, policyNumber: otherPolicyNumber } : undefined,
  );
  // Only the initial history lacks the optional issuance field. Rechecks use the full owner API.
  const insurance = app.get(InsuranceService);
  const list = insurance.listPolicies.bind(insurance);
  const historyReads = jest
    .spyOn(insurance, 'listPolicies')
    .mockImplementationOnce(async (...args) =>
      (await list(...args)).map(({ issuance: _issuance, ...row }) => row),
    );
  const comparison = { source: 'FIXTURE', live: 'UNCONFIRMED', scope: 'IDENTITY_AND_PERIOD' };
  const mismatch = { ...comparison, result: 'MISMATCH', mismatchedFields: ['policyNumber'] };
  const { data } = z
    .object({ kind: z.literal('OK'), data: z.array(z.looseObject({ id: z.string() })) })
    .parse(await portal.fetchInsurancePolicies(session, assetId));
  const saved = data.find((row) => row.id === id);
  expect(saved).toMatchObject({
    verification: mismatch,
    verificationRefresh: { assetId, policyId: id, csrfToken: session.csrfToken },
  });
  expect(saved).not.toHaveProperty('issuance');
  const selection = z
    .object({ policyId: z.literal(id), token: z.string().min(1) })
    .parse(saved?.verificationRefresh);
  const challenges = new Set<string>();
  const refresh = async (): Promise<unknown> => {
    const result = await portal.refreshPolicyVerifications(session, assetId, [selection]);
    const checkId = z.uuid().parse(historyReads.mock.calls.at(-1)?.[1]?.checkId);
    expect(challenges.has(checkId)).toBe(false);
    challenges.add(checkId);
    expect(historyReads).toHaveBeenCalledTimes(challenges.size + 1);
    return result;
  };
  verification.lookup.mockClear();
  await expect(refresh()).resolves.toStrictEqual([
    { policyId: id, verification: mismatch, issuance: 'UNAVAILABLE' },
  ]);
  verification.lookup.mockReturnValue(corrected);
  await expect(refresh()).resolves.toStrictEqual([
    { policyId: id, verification: { ...comparison, result: 'MATCH' }, issuance: 'UNAVAILABLE' },
  ]);
  expect(verification.lookup.mock.calls).toEqual([[scope], [scope]]);
  return refresh;
}
