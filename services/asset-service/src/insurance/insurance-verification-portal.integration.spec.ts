import { mkdtempSync, rmdirSync } from 'node:fs';
import type { Server } from 'node:http';
import { Logger, type INestApplication } from '@nestjs/common';
import { z } from 'zod';
import * as configModule from '@rasta/config';
import { expectNotDisclosed } from '@rasta/testing';
import { attemptDelegate } from '../../test/insurance-attempt-store';
import { exerciseMismatchRecovery } from '../../test/insurance-mismatch';
import {
  actingAccessToken,
  connectInsurancePortal,
  createInsurancePortalApp,
  env,
  freezePortalTime,
  portal,
  portalSession,
} from '../../test/insurance-portal';
import type { AssetRepository } from '../asset/asset.repository';
import { AssetService } from '../asset/asset.service';
import { assetEnvSchema } from '../config/env';
import { fixtureSaleWindow } from './insurance-quotes';
import { createInsuranceService } from './insurance.service';
import type { OfflinePolicyIssuanceSource } from './issuance-evidence';
import { FixtureNewSaleProvider } from './new-sale-issuance';
import type { InsuranceCoverage } from './ownership';
import { fixtureVerification, type PolicyVerificationAdapter } from './policy-verification';

// The portal normally reads the insurance-only test deployment. Exercise both
// sides with the same validated profile without changing the worker environment.
jest.mock('@rasta/config', () => {
  const config = jest.requireActual<typeof configModule>('@rasta/config');
  return {
    ...config,
    loadProvinceProfile: () =>
      config.loadProvinceProfile({
        RASTA_PROVINCE_PROFILE: '{"provinceId":"sample","modules":["insurance","rewards"]}',
      }),
  };
});

const session = portalSession('ORG-DEH-0001', 'FLEET_MANAGER', 'USR-BUYER');
const profile = assetEnvSchema.shape.RASTA_PROVINCE_PROFILE.parse(
  JSON.stringify(configModule.loadProvinceProfile()),
);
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
  insuredValueMinor: null as bigint | null,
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
  const privateReads: { status: number; cache: string }[] = [];
  const posts: { key: string | null; body: unknown; status: number }[] = [];
  const afterPolicies = jest.fn<void, []>();
  const beforePost = jest.fn<void, []>();
  const duringClaim = jest.fn<void, []>();
  let renewalProvider: FixtureNewSaleProvider;
  let app: INestApplication;
  let generation: number;
  let policies: (Omit<typeof selected, 'coverage'> & { coverage: InsuranceCoverage })[];
  let attempts: ReturnType<typeof attemptDelegate>;

  beforeEach(async () => {
    freezePortalTime(now);
    verification.lookup.mockReset().mockImplementation(async () => {
      throw new Error('private outage');
    });
    issuance.lookupPolicy.mockReset().mockResolvedValue(null);
    reads.length = 0;
    privateReads.length = 0;
    posts.length = 0;
    afterPolicies.mockReset();
    beforePost.mockReset();
    duringClaim.mockReset();
    renewalProvider = new FixtureNewSaleProvider();
    generation = owner.ownershipGeneration;
    policies = [selected, sibling];
    attempts = attemptDelegate();
    const claim = attempts.createMany.bind(attempts);
    jest.spyOn(attempts, 'createMany').mockImplementation((args) => {
      duringClaim();
      return claim(args);
    });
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
          findMany: ({ where }: { where: typeof policyScope & { id?: string } }) => {
            const { id, ...scope } = where;
            expect(scope).toEqual(policyScope);
            return policies.filter((row) => id === undefined || row.id === id);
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
      renewalProvider,
      undefined,
      verification,
      issuance,
    );
    app = await createInsurancePortalApp(repository, insurance);
    // Exercise real HTTP in isolated workers without opening a TCP listener.
    if (process.platform !== 'win32') {
      const directory = mkdtempSync('.insurance-');
      const server: Server = app.getHttpServer();
      server.once('close', () => rmdirSync(directory));
      await app.listen(`${directory}/portal.sock`);
    }

    connectInsurancePortal(session, assetId, () => app, {
      renewalPolicyId: prior.id,
      beforePost: async () => beforePost(),
      onSimulation: (response, key, body) => {
        posts.push({ key, body, status: response.status });
        return response.text;
      },
      onPolicies: (response) => {
        reads.push({
          status: response.status,
          body: response.body,
          cache: response.headers['cache-control'],
        });
        afterPolicies();
      },
      onIssuance: (response) => {
        privateReads.push({ status: response.status, cache: response.headers['cache-control'] });
      },
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    await app?.close();
  });

  async function historySelections(): Promise<[z.infer<typeof target>, z.infer<typeof target>]> {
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
    const [first, second] = z.object({ data: z.tuple([candidate, candidate]) }).parse(history).data;
    return [first.verificationRefresh, second.verificationRefresh];
  }

  async function historySelection(): Promise<z.infer<typeof target>> {
    return (await historySelections())[0];
  }

  it('rechecks a saved mismatch without issuance only while the same owner holds the policy', async () => {
    const simulate = jest.spyOn(renewalProvider, 'simulate');
    afterPolicies.mockImplementationOnce(() => {
      issuance.lookupPolicy.mockClear();
      policies.reverse();
    });
    const refresh = await exerciseMismatchRecovery(
      app,
      session,
      selected,
      sibling.policyNumber,
      verification,
    );
    generation += 1;
    await expect(refresh()).resolves.toStrictEqual([]);
    expect(verification.lookup).toHaveBeenCalledTimes(2);
    const issuanceScope = { ...owner, policyId: selected.id };
    expect(issuance.lookupPolicy.mock.calls).toEqual([[issuanceScope], [issuanceScope]]);
    expectNotDisclosed(reads.slice(1), [sibling.id, sibling.policyNumber, selected.documentId]);
    expect(privateReads).toHaveLength(0);
    expect(posts).toHaveLength(0);
    expect(attempts.createMany).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
  });

  it('recovers only the signed policy after reordering even when both sibling adapters stall', async () => {
    const selection = await historySelection();
    policies.reverse();
    const stalled = new Promise<never>(() => undefined);
    verification.lookup
      .mockClear()
      .mockImplementation((scope) =>
        scope.id === selected.id ? fixtureVerification.lookup(scope) : stalled,
      );
    issuance.lookupPolicy
      .mockClear()
      .mockImplementation(async ({ policyId }) => (policyId === selected.id ? null : stalled));
    await expect(
      portal.refreshPolicyVerifications(session, assetId, [selection]),
    ).resolves.toStrictEqual([
      { policyId: selected.id, verification: match, issuance: 'UNAVAILABLE' },
    ]);
    expect(reads.map(({ status, cache }) => ({ status, cache }))).toEqual([
      { status: 200, cache: 'private, no-store' },
      { status: 200, cache: 'private, no-store' },
    ]);
    expect(reads.at(-1)?.body).toMatchObject([{ id: selected.id }]);
    expectNotDisclosed(reads.at(-1)?.body, [sibling.id, sibling.policyNumber]);
    expect(verification.lookup).toHaveBeenCalledTimes(1);
    expect(verification.lookup).toHaveBeenCalledWith({ ...owner, id: selected.id });
    expect(issuance.lookupPolicy).toHaveBeenCalledTimes(1);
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

  it.each([
    ['foreign', { ...sibling, organizationId: 'ORG-DEH-0002' }],
    ['duplicate', { ...sibling, id: selected.id }],
  ] as const)(
    'rejects a %s sibling introduced while checking the selected row',
    async (_label, invalid) => {
      const selection = await historySelection();
      verification.lookup.mockImplementation(async (scope) => {
        await Promise.resolve();
        policies = [selected, invalid];
        return fixtureVerification.lookup(scope);
      });
      await expect(
        portal.refreshPolicyVerifications(session, assetId, [selection]),
      ).resolves.toBeUndefined();
      expect(reads.at(-1)?.status).toBe(404);
      expectNotDisclosed(reads.at(-1)?.body, [
        selected.policyNumber,
        sibling.policyNumber,
        selected.premiumMinor.toString(),
      ]);
    },
  );

  it('discards a stale selection when the policy changes under the same ID', async () => {
    const selection = await historySelection();
    policies = [{ ...selected, policyNumber: 'REPLACEMENT' }, sibling];
    verification.lookup.mockClear().mockImplementation(fixtureVerification.lookup);
    issuance.lookupPolicy.mockClear();
    await expect(portal.refreshPolicyVerifications(session, assetId, [selection])).resolves.toEqual(
      [],
    );
    expect(reads.at(-1)).toMatchObject({ status: 200, body: [] });
    expect(verification.lookup).not.toHaveBeenCalled();
    expect(issuance.lookupPolicy).not.toHaveBeenCalled();

    // An ordinary history read still checks the entire replacement dossier.
    await portal.fetchInsurancePolicies(session, assetId);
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

  it.each([
    ['premium', { premiumMinor: selected.premiumMinor - 1n }],
    ['insured value', { insuredValueMinor: 0n }],
    ['expiry', { status: 'EXPIRED' }],
    ['prior ownership', { ownershipGeneration: owner.ownershipGeneration + 1 }],
  ] as const)(
    'does not consult or disclose evidence after a change of %s',
    async (_label, change) => {
      const selection = await historySelection();
      policies = [{ ...selected, ...change }, sibling];
      verification.lookup.mockClear();
      issuance.lookupPolicy.mockClear();
      await expect(
        portal.refreshPolicyVerifications(session, assetId, [selection]),
      ).resolves.toEqual([]);
      expect(reads.at(-1)).toMatchObject({ status: 200, body: [] });
      expect(verification.lookup).not.toHaveBeenCalled();
      expect(issuance.lookupPolicy).not.toHaveBeenCalled();
    },
  );

  it('omits a repriced policy from a batch before either lookup', async () => {
    const selections = await historySelections();
    policies = [{ ...selected, premiumMinor: selected.premiumMinor - 1n }, sibling];
    verification.lookup.mockClear();
    issuance.lookupPolicy.mockClear();
    await expect(portal.refreshPolicyVerifications(session, assetId, selections)).resolves.toEqual([
      { policyId: sibling.id, verification: unavailable, issuance: 'UNAVAILABLE' },
    ]);
    expect(reads.at(-1)).toMatchObject({ status: 200, body: [{ id: sibling.id }] });
    expect(verification.lookup).toHaveBeenCalledTimes(1);
    expect(verification.lookup).toHaveBeenCalledWith({ ...owner, id: sibling.id });
    expect(issuance.lookupPolicy).toHaveBeenCalledTimes(1);
    expect(issuance.lookupPolicy).toHaveBeenCalledWith({ ...owner, policyId: sibling.id });
  });

  it('withholds issuance if the premium changes during the lookup', async () => {
    const selection = await historySelection();
    issuance.lookupPolicy.mockImplementation(async ({ policyId }) => {
      await Promise.resolve();
      policies = [{ ...selected, premiumMinor: selected.premiumMinor - 1n }, sibling];
      return proof(policyId, 'NEW_SALE');
    });
    await expect(portal.refreshPolicyVerifications(session, assetId, [selection])).resolves.toEqual(
      [],
    );
    expect(reads.at(-1)).toMatchObject({ status: 200, body: [] });
  });

  it('uses unselected coverage to block renewal without revealing its policy or looking it up', async () => {
    jest.setSystemTime(new Date(selected.validTo.getTime() - 1));
    policies = [
      selected,
      {
        ...sibling,
        validFrom: selected.validTo,
        validTo: new Date(selected.validTo.getTime() + 1),
      },
    ];
    const selection = await historySelection();
    verification.lookup.mockClear();
    issuance.lookupPolicy.mockClear();
    await expect(portal.refreshPolicyVerifications(session, assetId, [selection])).resolves.toEqual(
      [{ policyId: selected.id, verification: unavailable, issuance: 'UNAVAILABLE' }],
    );
    expect(reads.at(-1)?.body).toMatchObject([
      { id: selected.id, renewalEligible: false, renewalUnavailableReason: 'OVERLAP' },
    ]);
    expectNotDisclosed(reads.at(-1)?.body, [sibling.id, sibling.policyNumber]);
    expect(verification.lookup).toHaveBeenCalledTimes(1);
    expect(issuance.lookupPolicy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['removal', 'verification', undefined],
    ['coverage change', 'issuance', { coverage: 'COMPREHENSIVE' }],
    ['later start', 'verification', { validFrom: new Date(selected.validFrom.getTime() + 1) }],
    ['earlier end', 'issuance', { validTo: new Date(selected.validTo.getTime() - 1) }],
    ['cancellation', 'verification', { status: 'CANCELLED' }],
    ['generation change', 'issuance', { ownershipGeneration: owner.ownershipGeneration + 1 }],
  ] as const)(
    'keeps only the unchanged sibling’s evidence after %s during delayed %s',
    async (_change, delayed, amendment) => {
      const selections = await historySelections();
      jest.setSystemTime(new Date(window.validFrom));
      const changePolicy = async (): Promise<void> => {
        await Promise.resolve();
        policies = amendment ? [sibling, { ...selected, ...amendment }] : [sibling];
      };
      verification.lookup.mockImplementation(async (scope) => {
        if (scope.id === sibling.id)
          return {
            ...scope,
            ...window,
            policyNumber: sibling.policyNumber,
            insurerName: sibling.insurerName,
          };
        const evidence = fixtureVerification.lookup(scope);
        if (delayed === 'verification') await changePolicy();
        return evidence;
      });
      issuance.lookupPolicy.mockImplementation(async ({ policyId }) => {
        if (policyId === sibling.id) return proof(policyId, 'RENEWAL', window.validFrom);
        const evidence = proof(policyId, 'NEW_SALE');
        if (delayed === 'issuance') await changePolicy();
        return evidence;
      });

      const refreshed = await portal.refreshPolicyVerifications(session, assetId, selections);
      const siblingMatch = { ...match, scope: 'IDENTITY_AND_PERIOD' };
      expect(refreshed).toStrictEqual([
        { policyId: sibling.id, verification: siblingMatch, issuance: 'REVOKED' },
      ]);
      expect(reads.at(-1)).toMatchObject({
        status: 200,
        cache: 'private, no-store',
        body: [
          {
            id: sibling.id,
            verification: siblingMatch,
            issuance: { policyId: sibling.id, status: 'REVOKED' },
          },
        ],
      });
      expectNotDisclosed(reads.at(-1)?.body, [selected.id, selected.policyNumber]);

      // Repeat the same race on an ordinary read. History retains the
      // original row without attaching either stale result to it.
      policies = [selected, sibling];
      await portal.fetchInsurancePolicies(session, assetId);
      const response = reads.at(-1);
      expect(response).toMatchObject({
        status: 200,
        cache: 'private, no-store',
        body: [
          {
            id: selected.id,
            renewalEligible: false,
            premiumMinor: selected.premiumMinor.toString(),
          },
          {
            id: sibling.id,
            verification: siblingMatch,
            issuance: { policyId: sibling.id, status: 'REVOKED' },
          },
        ],
      });
      expect(response).not.toHaveProperty('body.0.verification');
      expect(response).not.toHaveProperty('body.0.issuance');
      expectNotDisclosed(
        [reads, refreshed],
        ['private-issuance', 'USR-BUYER', selected.documentId],
      );
      expect(attempts.createMany).not.toHaveBeenCalled();
    },
  );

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
    expect(reads.at(-1)).toMatchObject({ status: 200, body: [] });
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

  async function reviewedOffer(kind: 'NEW_SALE' | 'RENEWAL') {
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
    const { confirmation, recoveryReference } = z
      .object({
        kind: z.literal('REVIEWED'),
        confirmation: z.string(),
        recoveryReference: z.string().min(1),
      })
      .parse(await portal.reviewInsuranceQuote(session, assetId, renewalId, review.tokens.sampleB));
    return { renewalId, review, confirmation, recoveryReference };
  }

  function confirmRenewal(confirmation: string): Promise<unknown> {
    return portal.confirmInsuranceSimulation(session, assetId, prior.id, confirmation);
  }

  function checkRenewal(reference: string): Promise<unknown> {
    return portal.confirmInsuranceSimulation(
      session,
      assetId,
      prior.id,
      reference,
      'RENEWAL_STATUS',
    );
  }

  it('simulates one eligible renewal even when the reviewed confirmation is submitted twice', async () => {
    const simulate = jest.spyOn(renewalProvider, 'simulate');
    const { confirmation } = await reviewedOffer('RENEWAL');
    const first = await confirmRenewal(confirmation);
    expect(first).toMatchObject({ kind: 'SIMULATED', sample: 'sampleB', window });
    await expect(confirmRenewal(confirmation)).resolves.toEqual(first);
    expect(posts).toHaveLength(2);
    expect(posts[0]).toMatchObject({
      key: expect.any(String),
      body: { operation: 'RENEWAL_SIMULATION', renewalPolicyId: prior.id },
      status: 200,
    });
    expect(posts[1]).toEqual(posts[0]);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
  });

  describe.each(['cancellation', 'successor'] as const)('renewal after %s', (change) => {
    function invalidate(): void {
      policies =
        change === 'cancellation' ? [{ ...prior, status: 'CANCELLED' }] : [prior, selected];
    }

    it.each(['policy', 'quote'] as const)(
      'stops at the fresh %s read without offering to resend the stale review',
      async (stage) => {
        const simulate = jest.spyOn(renewalProvider, 'simulate');
        const { confirmation } = await reviewedOffer('RENEWAL');
        if (stage === 'policy') invalidate();
        else afterPolicies.mockImplementationOnce(invalidate);
        await expect(confirmRenewal(confirmation)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        expect(posts).toHaveLength(0);
        expect(simulate).not.toHaveBeenCalled();
        expect(attempts.createMany).not.toHaveBeenCalled();
      },
    );

    it.each(['request', 'claim'] as const)(
      'blocks dispatch during the %s and permits only a scoped status check',
      async (stage) => {
        const simulate = jest.spyOn(renewalProvider, 'simulate');
        const { confirmation, recoveryReference } = await reviewedOffer('RENEWAL');
        if (stage === 'request') beforePost.mockImplementationOnce(invalidate);
        else duringClaim.mockImplementationOnce(invalidate);
        await expect(confirmRenewal(confirmation)).resolves.toEqual({
          kind: 'RETRY',
          confirmation,
        });
        expect(posts).toMatchObject([
          { body: { operation: 'RENEWAL_SIMULATION', renewalPolicyId: prior.id }, status: 422 },
        ]);
        if (change === 'cancellation') {
          await expect(checkRenewal(recoveryReference)).resolves.toEqual({ kind: 'UNAVAILABLE' });
          expect(posts).toHaveLength(1);
        } else {
          await expect(checkRenewal(recoveryReference)).resolves.toEqual({
            kind: 'UNVERIFIED',
            confirmation: recoveryReference,
          });
          expect(posts).toHaveLength(2);
          expect(posts[1]).toMatchObject({
            key: posts[0]?.key,
            body: { operation: 'RENEWAL_STATUS', renewalPolicyId: prior.id },
            status: 200,
          });
        }
        expect(simulate).not.toHaveBeenCalled();
        expect(attempts.createMany).toHaveBeenCalledTimes(stage === 'claim' ? 1 : 0);
      },
    );
  });

  it('recovers a receipt withheld by a successor during the completion write without inferring issuance', async () => {
    const simulate = jest.spyOn(renewalProvider, 'simulate');
    const save = attempts.updateMany.bind(attempts);
    jest.spyOn(attempts, 'updateMany').mockImplementationOnce((args) => {
      // The service revalidates both before storing a receipt and before disclosing it.
      policies = [prior, selected];
      return save(args);
    });
    const { confirmation, recoveryReference } = await reviewedOffer('RENEWAL');
    await expect(confirmRenewal(confirmation)).resolves.toEqual({ kind: 'RETRY', confirmation });
    await expect(confirmRenewal(recoveryReference)).resolves.toBeUndefined();
    await expect(
      portal.confirmInsuranceSimulation(
        session,
        assetId,
        selected.id,
        recoveryReference,
        'RENEWAL_STATUS',
      ),
    ).resolves.toBeUndefined();
    const receipt = await checkRenewal(recoveryReference);
    const { policyLookup } = z
      .object({ kind: z.literal('SIMULATED'), policyLookup: z.string() })
      .parse(receipt);
    expectNotDisclosed(receipt, [
      prior.policyNumber,
      selected.policyNumber,
      'receiptProof',
      'ownershipBinding',
    ]);
    expect(posts).toMatchObject([
      { body: { operation: 'RENEWAL_SIMULATION', renewalPolicyId: prior.id }, status: 422 },
      { body: { operation: 'RENEWAL_STATUS', renewalPolicyId: prior.id }, status: 200 },
    ]);
    expect(posts[1]?.key).toBe(posts[0]?.key);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    await expect(
      portal.fetchReceiptPolicies(session, assetId, prior.id, policyLookup),
    ).resolves.toMatchObject({
      kind: 'POLICIES',
      policies: [
        {
          policyNumber: selected.policyNumber,
          issuance: 'UNAVAILABLE',
          verificationRefresh: { policyId: selected.id },
        },
      ],
    });
  });

  async function recoveredReceipt(kind: 'NEW_SALE' | 'RENEWAL'): Promise<{
    renewalId: string | null;
    receipt: unknown;
    policyLookup: string;
  }> {
    const { renewalId, review, confirmation } = await reviewedOffer(kind);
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
    return { renewalId, receipt, policyLookup };
  }

  it.each(['NEW_SALE', 'RENEWAL'] as const)(
    'follows a saved %s receipt to only the selected beneficiary record across rollover',
    async (kind) => {
      const { renewalId, policyLookup } = await recoveredReceipt(kind);
      const postCount = posts.length;
      policies = [selected, sibling, ...policies];
      issuance.lookupPolicy.mockImplementation(async ({ policyId }) => proof(policyId, kind));
      const result = await portal.fetchReceiptPolicies(session, assetId, renewalId, policyLookup);
      const link = z.object({ policyNumber: z.string(), href: z.string() });
      const [first, second] = z.object({ policies: z.tuple([link, link]) }).parse(result).policies;
      expect([first.policyNumber, second.policyNumber]).toEqual([
        selected.policyNumber,
        sibling.policyNumber,
      ]);
      const url = new URL(first.href, 'https://web.test');
      const focus = z.string().parse(url.searchParams.get('policyFocus'));
      const hint = z.string().parse(url.searchParams.get('policyEvidence'));
      expectNotDisclosed(first.href, [
        selected.id,
        selected.policyNumber,
        selected.premiumMinor.toString(),
        policyLookup,
        'private-issuance',
        'USR-BUYER',
      ]);
      expect(privateReads).toEqual([]);

      policies = [sibling, selected, ...(renewalId ? [prior] : [])];
      const history = await portal.fetchInsurancePolicies(session, assetId);
      expectNotDisclosed(
        [reads, history, result],
        ['private-issuance', 'USR-BUYER', selected.documentId],
      );
      issuance.lookupPolicy.mockClear();
      await expect(
        portal.fetchPolicyIssuance(session, assetId, history, focus, hint),
      ).resolves.toEqual({
        kind: 'CONFIRMED',
        assetId,
        policyId: selected.id,
        historyAnchor: focus,
        evidence: { source: 'OFFLINE', issuance: proof(selected.id, kind).response },
      });
      expect(privateReads).toEqual([{ status: 200, cache: 'private, no-store' }]);
      expect(issuance.lookupPolicy).toHaveBeenCalledTimes(1);
      expect(issuance.lookupPolicy).toHaveBeenCalledWith({ ...owner, policyId: selected.id });

      const changed = async (): Promise<unknown> =>
        portal.fetchPolicyIssuance(
          session,
          assetId,
          await portal.fetchInsurancePolicies(session, assetId),
          focus,
          hint,
        );
      policies = [
        { ...selected, premiumMinor: selected.premiumMinor + 1n },
        ...(renewalId ? [prior] : []),
      ];
      await expect(changed()).resolves.toMatchObject({ kind: 'REPRICED' });
      if (renewalId) {
        policies = [selected, { ...prior, premiumMinor: prior.premiumMinor + 1n }];
        await expect(changed()).resolves.toMatchObject({ kind: 'REPRICED' });
        policies = [selected];
        await expect(changed()).resolves.toMatchObject({ kind: 'UNAVAILABLE' });
      }
      expect(privateReads).toHaveLength(1);
      expect(posts).toHaveLength(postCount);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['NEW_SALE', 'RENEWAL'] as const)(
    'restores an owner check from the stored %s receipt after token rotation without issuing again',
    async (kind) => {
      const { renewalId, policyLookup } = await recoveredReceipt(kind);
      const postCount = posts.length;
      const simulate = jest.spyOn(renewalProvider, 'simulate');
      policies = [selected, sibling, ...policies];
      verification.lookup.mockImplementation(fixtureVerification.lookup);
      const selection = target.extend({ receiptSnapshot: z.string().min(1) });
      const result = await portal.fetchReceiptPolicies(session, assetId, renewalId, policyLookup);
      const [first] = z
        .object({
          policies: z.tuple([
            z.object({
              verificationRefresh: selection,
              period: z.object({ kind: z.literal('EXACT') }),
            }),
            candidate,
          ]),
        })
        .parse(result).policies;
      const { policyId, receiptSnapshot } = first.verificationRefresh;
      expect(policyId).toBe(selected.id);
      jest.replaceProperty(
        session,
        'accessToken',
        actingAccessToken(session.organizationId, [session.role], {
          sub: session.subject,
          rasta_uid: session.subject,
          jti: 'renewed-access',
        }),
      );
      const check = (refresh: unknown): Promise<unknown> =>
        portal.refreshPolicyVerifications(session, assetId, [target.parse(refresh)]);
      await expect(check(first.verificationRefresh)).resolves.toStrictEqual([]);

      const recover = (): Promise<unknown> =>
        portal.recoverReceiptPolicyVerification(session, assetId, renewalId, policyLookup, {
          policyId,
          receiptSnapshot,
        });
      const sources = renewalId ? [prior] : [];
      policies = [
        sibling,
        { ...selected, validTo: new Date(selected.validTo.getTime() + 1) },
        ...sources,
      ];
      await expect(recover()).resolves.toBeUndefined();
      policies = [sibling, selected, ...sources];
      issuance.lookupPolicy.mockImplementation(async (key) => proof(key.policyId, kind));
      const restored = await recover();
      expect(restored).toStrictEqual({
        assetId,
        policyId,
        csrfToken: session.csrfToken,
        receiptSnapshot,
        token: expect.any(String),
      });
      expect(selection.parse(restored).token).not.toBe(first.verificationRefresh.token);
      expectNotDisclosed(restored, ['private-issuance', session.subject, selected.policyNumber]);

      // Only the owner's separate check may display the latest local evidence.
      issuance.lookupPolicy.mockClear().mockResolvedValue(proof(policyId, kind, window.validFrom));
      await expect(check(restored)).resolves.toStrictEqual([
        { policyId, verification: match, issuance: 'REVOKED' },
      ]);
      expect(issuance.lookupPolicy.mock.calls).toEqual([[{ ...owner, policyId }]]);
      generation += 1;
      await expect(recover()).resolves.toBeUndefined();
      await expect(check(restored)).resolves.toStrictEqual([]);
      expect(issuance.lookupPolicy).toHaveBeenCalledTimes(1);
      expect(privateReads).toHaveLength(0);
      expect(posts).toHaveLength(postCount);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(simulate).not.toHaveBeenCalled();
    },
  );

  it.each(['NEW_SALE', 'RENEWAL'] as const)(
    'checks independent policy evidence after recovering a %s simulation',
    async (kind) => {
      const { renewalId, receipt, policyLookup } = await recoveredReceipt(kind);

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
      verification.lookup.mockClear();
      issuance.lookupPolicy.mockClear().mockResolvedValue(linked);
      await expect(refresh()).resolves.toStrictEqual([
        { policyId: selected.id, verification: match, issuance: 'ISSUED' },
      ]);
      expect(verification.lookup).toHaveBeenCalledTimes(1);
      expect(verification.lookup).toHaveBeenCalledWith({ ...owner, id: selected.id });
      expect(issuance.lookupPolicy).toHaveBeenCalledTimes(1);
      expect(issuance.lookupPolicy).toHaveBeenCalledWith({ ...owner, policyId: selected.id });
      expect(reads.at(-1)?.body).toMatchObject([
        { id: selected.id, issuance: { policyId: selected.id, status: 'ISSUED' } },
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
      issuance.lookupPolicy.mockImplementation(async ({ policyId }) => {
        if (policyId !== selected.id) return null;
        await Promise.resolve();
        policies = policies.filter(({ id }) => id !== selected.id);
        return linked;
      });
      await expect(
        portal.fetchReceiptPolicies(session, assetId, renewalId, policyLookup),
      ).resolves.toMatchObject({
        kind: 'POLICIES',
        policies: [
          {
            policyNumber: sibling.policyNumber,
            issuance: 'UNAVAILABLE',
            verificationRefresh: { policyId: sibling.id },
          },
        ],
      });
      expectNotDisclosed([reads, result], ['private-issuance', 'USR-BUYER', selected.documentId]);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
    },
  );
});
