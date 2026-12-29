import { Logger, type INestApplication } from '@nestjs/common';
import { z } from 'zod';
import { expectNotDisclosed } from '@rasta/testing';
import { attemptDelegate } from '../../test/insurance-attempt-store';
import {
  connectInsurancePortal,
  createInsurancePortalApp,
  env,
  freezePortalTime,
  portal,
  portalSession,
  profile,
} from '../../test/insurance-portal';
import type { AssetRepository } from '../asset/asset.repository';
import { AssetService } from '../asset/asset.service';
import { fixtureSaleWindow } from './insurance-quotes';
import { createInsuranceService } from './insurance.service';
import type { OfflinePolicyIssuanceSource } from './issuance-evidence';
import { fixtureVerification, type PolicyVerificationAdapter } from './policy-verification';

const session = portalSession('ORG-DEH-0001');
const assetId = 'AST-SEED-0001';
const now = new Date('2028-02-28T23:59:30Z');
const window = fixtureSaleWindow(now);
const owner = { organizationId: session.organizationId, assetId, ownershipGeneration: 0 };
const policyScope = { organizationId: session.organizationId, assetId, deletedAt: null };
const selected = {
  ...owner,
  id: 'INS-SEED-0001',
  policyNumber: 'SEED-POL-0001',
  insurerName: 'بیمه نمونه',
  coverage: window.coverage,
  validFrom: new Date(window.validFrom),
  validTo: new Date(window.validTo),
  status: 'ACTIVE',
  premiumMinor: 9007199254740993n,
  insuredValueMinor: null,
  documentId: 'private-document',
  deletedAt: null,
};
const sibling = { ...selected, id: 'INS-SEED-0009', policyNumber: 'SEED-POL-0009' };
const prior = {
  ...selected,
  id: 'INS-SEED-0007',
  policyNumber: 'SEED-POL-0007',
  validFrom: new Date('2027-03-01T00:00:00Z'),
  validTo: selected.validFrom,
};
const fixture = { source: 'FIXTURE', live: 'UNCONFIRMED' };
const unavailable = { ...fixture, result: 'UNAVAILABLE' };
const match = { ...fixture, result: 'MATCH', scope: 'IDENTITY_ONLY' };
const target = z.object({ policyId: z.string(), token: z.string().min(1) });
const candidate = z.object({ verificationRefresh: target });

function proof(policyId: string, kind: 'NEW_SALE' | 'RENEWAL', revokedAt: string | null = null) {
  const binding = {
    organizationId: owner.organizationId,
    issuanceId: policyId === selected.id ? 'private-issuance-a' : 'private-issuance-b',
    beneficiaryUserId: 'USR-BUYER',
    kind,
    issuedAt: '2028-02-28T23:59:31.000Z',
    revokedAt,
  };
  return {
    owner,
    record: { ...owner, ...binding, policyId },
    response: {
      ...binding,
      verified: true,
      simulated: false,
      status: revokedAt ? 'REVOKED' : 'ISSUED',
    },
  };
}

describe('portal policy verification through the asset service', () => {
  const verification: jest.Mocked<PolicyVerificationAdapter> = { lookup: jest.fn() };
  const issuance: jest.Mocked<OfflinePolicyIssuanceSource> = { lookupPolicy: jest.fn() };
  const reads: { status: number; body: unknown; cache: string }[] = [];
  let app: INestApplication;
  let generation: number;
  let policies: (typeof selected)[];
  let attempts: ReturnType<typeof attemptDelegate>;

  beforeEach(async () => {
    freezePortalTime(now);
    verification.lookup.mockReset().mockImplementation(async () => {
      throw new Error('private outage');
    });
    issuance.lookupPolicy.mockReset().mockResolvedValue(null);
    reads.length = 0;
    generation = owner.ownershipGeneration;
    policies = [selected, sibling];
    attempts = attemptDelegate();
    jest.spyOn(attempts, 'createMany');
    const asset = () => ({
      id: assetId,
      organizationId: owner.organizationId,
      ownershipGeneration: generation,
      status: 'ACTIVE',
      deletedAt: null,
    });
    const repository = {
      findById: (id: string) => (id === assetId ? asset() : null),
      client: {
        insurancePolicy: {
          findMany: ({ where }: { where: typeof policyScope }) => {
            expect(where).toEqual(policyScope);
            return [...policies];
          },
        },
        asset: {
          findFirst: ({
            where,
          }: {
            where: { id: string; organizationId: string; deletedAt: null };
          }) =>
            where.id === assetId &&
            where.organizationId === owner.organizationId &&
            where.deletedAt === null
              ? { ...asset(), transfers: [], policies: [...policies] }
              : null,
        },
        idempotencyKey: attempts,
      },
    } as unknown as AssetRepository;
    const insurance = createInsuranceService(
      repository,
      new AssetService(repository),
      { EXPIRY_WARNING_DAYS: 30, RASTA_PROVINCE_PROFILE: profile },
      undefined,
      undefined,
      undefined,
      undefined,
      verification,
      issuance,
    );
    app = await createInsurancePortalApp(repository, insurance);

    connectInsurancePortal(session, assetId, () => app, {
      renewalPolicyId: prior.id,
      onPolicies: (response) => {
        reads.push({
          status: response.status,
          body: response.body,
          cache: response.headers['cache-control'],
        });
      },
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    await app?.close();
  });

  async function historySelection(): Promise<z.infer<typeof target>> {
    const history = await portal.fetchInsurancePolicies(session, assetId);
    expectNotDisclosed([reads, history], ['private outage', selected.documentId]);
    expect(reads).toMatchObject([
      { status: 200, cache: 'private, no-store', body: policies.map(({ id }) => ({ id })) },
    ]);
    expect(history).toMatchObject({
      kind: 'OK',
      data: [selected, sibling].map(({ id }) => ({
        id,
        premiumMinor: selected.premiumMinor.toString(),
        verification: unavailable,
        issuance: 'UNAVAILABLE',
        verificationRefresh: { policyId: id, assetId, csrfToken: session.csrfToken },
      })),
    });
    return z.object({ data: z.tuple([candidate, candidate]) }).parse(history).data[0]
      .verificationRefresh;
  }

  it('recovers only the signed policy after an unavailable lookup and a list reorder', async () => {
    const selection = await historySelection();
    policies.reverse();
    verification.lookup.mockClear().mockImplementation(fixtureVerification.lookup);
    issuance.lookupPolicy.mockClear();
    await expect(
      portal.refreshPolicyVerifications(session, assetId, [selection]),
    ).resolves.toStrictEqual([
      { policyId: selected.id, verification: match, issuance: 'UNAVAILABLE' },
    ]);
    expect(reads.map(({ status, cache }) => ({ status, cache }))).toEqual([
      { status: 200, cache: 'private, no-store' },
      { status: 200, cache: 'private, no-store' },
    ]);
    expect(verification.lookup).toHaveBeenCalledWith({ ...owner, id: selected.id });
    expect(issuance.lookupPolicy).toHaveBeenCalledWith({ ...owner, policyId: selected.id });
    expect(attempts.createMany).not.toHaveBeenCalled();
  });

  it('withholds the entire list before lookup if a foreign row enters the dossier', async () => {
    const selection = await historySelection();
    const foreign = { ...sibling, organizationId: 'ORG-DEH-0002', policyNumber: 'private-foreign' };
    policies = [selected, foreign];
    verification.lookup.mockClear();
    issuance.lookupPolicy.mockClear();
    await expect(
      portal.refreshPolicyVerifications(session, assetId, [selection]),
    ).resolves.toBeUndefined();
    expect(reads.at(-1)?.status).toBe(404);
    expectNotDisclosed(reads.at(-1)?.body, [
      foreign.policyNumber,
      selected.policyNumber,
      selected.premiumMinor.toString(),
    ]);
    expect(verification.lookup).not.toHaveBeenCalled();
    expect(issuance.lookupPolicy).not.toHaveBeenCalled();
  });

  it('discards a stale selection when the policy changes under the same ID', async () => {
    const selection = await historySelection();
    policies = [{ ...selected, policyNumber: 'REPLACEMENT' }, sibling];
    verification.lookup.mockImplementation(fixtureVerification.lookup);
    await expect(portal.refreshPolicyVerifications(session, assetId, [selection])).resolves.toEqual(
      [],
    );
    expect(reads.at(-1)).toMatchObject({
      status: 200,
      body: [
        {
          id: selected.id,
          verification: { result: 'MISMATCH', mismatchedFields: ['policyNumber'] },
        },
        { id: sibling.id, verification: unavailable },
      ],
    });
  });

  it('withholds delayed evidence after a transfer and return to the same tenant', async () => {
    const selection = await historySelection();
    jest.setSystemTime(new Date(window.validFrom));
    issuance.lookupPolicy.mockResolvedValue(proof(selected.id, 'NEW_SALE'));
    verification.lookup.mockImplementation(async (scope) => {
      const evidence = fixtureVerification.lookup(scope);
      if (scope.id === selected.id) {
        await Promise.resolve();
        generation += 1;
      }
      return evidence;
    });
    const refresh = () => portal.refreshPolicyVerifications(session, assetId, [selection]);
    await expect(refresh()).resolves.toBeUndefined();
    expect(reads.at(-1)?.status).toBe(404);
    expectNotDisclosed(reads.at(-1)?.body, [
      selected.policyNumber,
      selected.premiumMinor.toString(),
    ]);
    verification.lookup.mockClear();
    issuance.lookupPolicy.mockClear();
    await expect(refresh()).resolves.toEqual([]);
    expect(reads.at(-1)?.status).toBe(200);
    expect(verification.lookup).not.toHaveBeenCalled();
    expect(issuance.lookupPolicy).not.toHaveBeenCalled();
  });

  it('rejects a mixed selection, another tenant, a denied role and expired tokens before reading', async () => {
    const selection = await historySelection();
    const refresh = (actor: typeof session) =>
      portal.refreshPolicyVerifications(actor, assetId, [selection]);
    await expect(
      portal.refreshPolicyVerifications(session, assetId, [
        selection,
        { ...selection, policyId: sibling.id },
      ]),
    ).resolves.toBeUndefined();
    await expect(
      refresh({ ...portalSession('ORG-DEH-0002'), csrfToken: session.csrfToken }),
    ).resolves.toBeUndefined();
    await expect(
      refresh({ ...portalSession(owner.organizationId, 'DRIVER'), csrfToken: session.csrfToken }),
    ).resolves.toBeUndefined();
    await expect(refresh(portalSession(owner.organizationId))).resolves.toBeUndefined();
    jest.setSystemTime(now.getTime() + (env.WEB_SESSION_MAX_AGE_SECONDS + 1) * 1000);
    await expect(refresh(session)).resolves.toBeUndefined();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['NEW_SALE', 'RENEWAL'] as const)(
    'checks independent policy evidence after recovering a %s simulation',
    async (kind) => {
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const renewalId = kind === 'RENEWAL' ? prior.id : null;
      policies = renewalId ? [prior] : [];
      const renewal = renewalId
        ? z
            .object({
              data: z.tuple([
                z.looseObject({ id: z.literal(prior.id), renewalEligible: z.literal(true) }),
              ]),
            })
            .parse(await portal.fetchInsurancePolicies(session, assetId)).data[0]
        : undefined;
      const { review } = z
        .object({
          review: z.object({ recoveryKey: z.string(), tokens: z.object({ sampleB: z.string() }) }),
        })
        .parse(await portal.fetchInsuranceQuotes(session, assetId, renewal));
      const { confirmation } = z
        .object({ kind: z.literal('REVIEWED'), confirmation: z.string() })
        .parse(
          await portal.reviewInsuranceQuote(session, assetId, renewalId, review.tokens.sampleB),
        );
      await expect(
        portal.confirmInsuranceSimulation(session, assetId, renewalId, confirmation),
      ).resolves.toMatchObject({ kind: 'SIMULATED' });
      jest.setSystemTime(new Date(window.validFrom));
      const receipt = renewalId
        ? await portal.recoverInsuranceRenewal(session, assetId, renewalId)
        : await portal.recoverInsuranceNewSale(session, assetId, review.recoveryKey);
      const { policyLookup } = z
        .object({ kind: z.literal('SIMULATED'), policyLookup: z.string() })
        .parse(receipt);

      policies = [selected, sibling, ...policies];
      verification.lookup.mockImplementation(fixtureVerification.lookup);
      const linked = proof(selected.id, kind);
      issuance.lookupPolicy.mockResolvedValue({ ...linked, response: receipt });
      await expect(
        portal.fetchReceiptPolicies(session, assetId, sibling.id, policyLookup),
      ).resolves.toBeUndefined();
      const result = await portal.fetchReceiptPolicies(session, assetId, renewalId, policyLookup);
      expect(result).toMatchObject({
        kind: 'POLICIES',
        policies: [selected, sibling].map(({ policyNumber, id }) => ({
          policyNumber,
          issuance: 'UNAVAILABLE',
          verificationRefresh: { policyId: id },
        })),
      });
      const [first, second] = z
        .object({ policies: z.tuple([candidate, candidate]) })
        .parse(result).policies;
      const refresh = () =>
        portal.refreshPolicyVerifications(session, assetId, [first.verificationRefresh]);
      const unconfirmed = [{ policyId: selected.id, verification: match, issuance: 'UNAVAILABLE' }];
      await expect(refresh()).resolves.toStrictEqual(unconfirmed);
      issuance.lookupPolicy.mockResolvedValue({
        ...linked,
        response: { ...linked.response, simulated: true },
      });
      await expect(refresh()).resolves.toStrictEqual(unconfirmed);
      issuance.lookupPolicy.mockResolvedValue(proof(sibling.id, kind));
      await expect(refresh()).resolves.toStrictEqual(unconfirmed);
      await expect(
        portal.refreshPolicyVerifications(session, assetId, [second.verificationRefresh]),
      ).resolves.toStrictEqual([
        { policyId: sibling.id, verification: unavailable, issuance: 'ISSUED' },
      ]);
      issuance.lookupPolicy.mockResolvedValue(linked);
      await expect(refresh()).resolves.toStrictEqual([
        { policyId: selected.id, verification: match, issuance: 'ISSUED' },
      ]);
      policies = [sibling, selected, ...(renewalId ? [prior] : [])];
      await expect(
        portal.fetchReceiptPolicies(session, assetId, renewalId, policyLookup),
      ).resolves.toMatchObject({
        kind: 'POLICIES',
        policies: [
          { policyNumber: sibling.policyNumber, issuance: 'UNAVAILABLE' },
          { policyNumber: selected.policyNumber, issuance: 'ISSUED' },
        ],
      });
      issuance.lookupPolicy.mockResolvedValue(proof(selected.id, kind, window.validFrom));
      await expect(refresh()).resolves.toStrictEqual([
        { policyId: selected.id, verification: match, issuance: 'REVOKED' },
      ]);
      expectNotDisclosed([reads, result], ['private-issuance', 'USR-BUYER', selected.documentId]);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
    },
  );
});
