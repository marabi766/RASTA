import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Logger, VersioningType, type INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import { AllExceptionsFilter, RolesGuard } from '@rasta/nest-common';
import { AssetController } from '../src/asset/asset.controller';
import { hashRequest, IdempotencyStore } from '../src/asset/idempotency';
import type { InsurancePolicy } from '../src/generated/prisma';
import { ClaimService } from '../src/insurance/claim.service';
import {
  FixtureInsuranceComparison,
  fixtureOffers,
  fixtureWindow,
  insuranceQuoteResponseSchema,
} from '../src/insurance/insurance-quotes';
import {
  attemptDelegate,
  recoveryHistorySize,
  seedRecoveryHistory,
} from './insurance-attempt-store';
import { exerciseMismatchRecovery } from './insurance-mismatch';
import {
  connectInsurancePortal,
  createInsurancePortalApp,
  portal,
  portalSession,
  profile,
} from './insurance-portal';
import { recordTestContext } from './record-context';
import { AssetRepository } from '../src/asset/asset.repository';
import { AssetService } from '../src/asset/asset.service';
import { createInsuranceService, InsuranceService } from '../src/insurance/insurance.service';
import { NewSaleAttemptStore, type Simulation } from '../src/insurance/new-sale-attempt-store';
import {
  FixtureNewSaleProvider,
  InMemoryFixtureAcknowledgements,
} from '../src/insurance/new-sale-issuance';
import type { PolicyVerificationAdapter } from '../src/insurance/policy-verification';
import { RenewalIssuanceAdapter } from '../src/insurance/renewal-issuance';
import { asActor, id, newPrisma, tenants } from './helpers';
import { clearingOwners } from './transfer-clearance.fake';

const dayMs = 86_400_000;
const timeoutMs = 100;
const unverified = { status: 'UNVERIFIED' };

async function renewalApp({
  repository,
  assets,
  insurance,
}: {
  repository: AssetRepository;
  assets: AssetService;
  insurance: InsuranceService;
}): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    controllers: [AssetController],
    providers: [
      { provide: AssetRepository, useValue: repository },
      { provide: AssetService, useValue: assets },
      { provide: InsuranceService, useValue: insurance },
      { provide: ClaimService, useValue: {} },
      { provide: IdempotencyStore, useValue: {} },
    ],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.use(recordTestContext);
  app.useGlobalGuards(new RolesGuard(new Reflector()));
  const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
  app.useGlobalFilters(new AllExceptionsFilter(logger as never));
  await app.init();
  return app;
}

type PortalPolicy = Pick<
  InsurancePolicy,
  | 'organizationId'
  | 'assetId'
  | 'id'
  | 'ownershipGeneration'
  | 'policyNumber'
  | 'insurerName'
  | 'coverage'
  | 'validFrom'
  | 'validTo'
  | 'premiumMinor'
>;

function startRenewalPortal(
  repository: AssetRepository,
  provider: FixtureNewSaleProvider,
  verification?: PolicyVerificationAdapter,
): Promise<INestApplication> {
  return createInsurancePortalApp(
    repository,
    createInsuranceService(
      repository,
      new AssetService(repository, undefined, clearingOwners()),
      { EXPIRY_WARNING_DAYS: 30, RASTA_PROVINCE_PROFILE: profile },
      undefined,
      undefined,
      provider,
      undefined,
      verification,
    ),
  );
}

async function expectRejectedLocally(action: () => Promise<unknown>): Promise<void> {
  const calls = jest.mocked(globalThis.fetch).mock.calls.length;
  await expect(action()).resolves.toBeUndefined();
  expect(globalThis.fetch).toHaveBeenCalledTimes(calls);
}

async function reviewPortalRenewals(
  session: ReturnType<typeof portalSession>,
  policy: PortalPolicy,
  siblingId: string,
) {
  const { assetId, id: renewalPolicyId } = policy;
  const { data } = z
    .object({
      kind: z.literal('OK'),
      data: z.array(z.looseObject({ id: z.string(), renewalEligible: z.literal(true) })).length(2),
    })
    .parse(await portal.fetchInsurancePolicies(session, assetId));
  expect(data.map(({ id }) => id).sort()).toEqual([renewalPolicyId, siblingId].sort());

  // Both offers deliberately have identical terms. Only the policy binding distinguishes them.
  const selection = {
    kind: 'REVIEWED',
    sample: 'sampleB',
    window: fixtureWindow(policy.validTo),
    offer: fixtureOffers.sampleB,
  };
  const review = async (policyId: string, otherId: string) => {
    const source = data.find((row) => row.id === policyId)!;
    const { review: form } = z
      .object({
        kind: z.literal('OK'),
        review: z.object({
          csrfToken: z.literal(session.csrfToken),
          renewalPolicyId: z.literal(policyId),
          recoveryKey: z.string().min(1),
          tokens: z.object({ sampleB: z.string().min(1) }),
        }),
      })
      .parse(await portal.fetchInsuranceQuotes(session, assetId, source));
    await expectRejectedLocally(() =>
      portal.reviewInsuranceQuote(session, assetId, otherId, form.tokens.sampleB),
    );
    const reviewed = await portal.reviewInsuranceQuote(
      session,
      assetId,
      policyId,
      form.tokens.sampleB,
    );
    expect(reviewed).toEqual({
      ...selection,
      confirmation: expect.any(String),
      recoveryReference: expect.any(String),
    });
    return {
      ...z
        .object({ confirmation: z.string().min(1), recoveryReference: z.string().min(1) })
        .parse(reviewed),
      recoveryKey: form.recoveryKey,
      source,
    };
  };
  const sibling = await review(siblingId, renewalPolicyId);
  const target = await review(renewalPolicyId, siblingId);
  expect(target.recoveryKey).not.toBe(sibling.recoveryKey);
  return { selection, target, sibling };
}

function observePortalRenewal(
  repository: AssetRepository,
  session: ReturnType<typeof portalSession>,
  policy: PortalPolicy,
  siblingId: string,
  currentApp: () => INestApplication,
  beforePost?: () => Promise<void>,
) {
  const { organizationId, assetId, id: renewalPolicyId } = policy;
  const endpoint = 'insurance:renewal:fixture:v1';
  const attempts = () =>
    asActor({ organizationId, userId: session.subject }, () =>
      repository.client.idempotencyKey.findMany({ where: { organizationId, endpoint }, take: 2 }),
    );
  const posts: {
    key: string | null;
    body: unknown;
    status: number;
    result: unknown;
    cache: string;
  }[] = [];
  const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  const auditEntry = (operation: string, status: string) => ({
    action: 'insurance.renewal.simulation',
    operation,
    organizationId,
    userId: session.subject,
    assetId,
    requestId: 'req-sample',
    correlationId: 'corr-sample',
    status,
  });
  const reads: string[] = [];
  const recordRead = (response: request.Response): void => {
    reads.push(response.headers['cache-control']);
  };
  connectInsurancePortal(session, assetId, currentApp, {
    beforePost,
    renewalPolicyIds: [renewalPolicyId, siblingId],
    onPolicies: recordRead,
    onQuote: recordRead,
    onSimulation: (response, key, body) => {
      posts.push({
        key,
        body,
        status: response.status,
        result: response.body,
        cache: response.headers['cache-control'],
      });
      return response.text;
    },
  });
  return { audit, auditEntry, reads, posts, attempts, endpoint };
}

// Force both reads to miss. Only the store's conditional insert chooses the dispatcher.
async function raceRenewalClaims<T>(submissions: Array<() => Promise<T>>): Promise<T[]> {
  const claim = NewSaleAttemptStore.prototype.claim;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrivals = 0;
  let winners = 0;
  const claims = jest
    .spyOn(NewSaleAttemptStore.prototype, 'claim')
    .mockImplementation(async function (this: NewSaleAttemptStore, request) {
      if (++arrivals === submissions.length) release();
      await ready;
      const token = await claim.call(this, request);
      if (token) winners++;
      return token;
    });
  try {
    const results = await Promise.all(submissions.map((submit) => submit().finally(release)));
    expect(arrivals).toBe(submissions.length);
    expect(new Set(claims.mock.instances).size).toBe(submissions.length);
    expect(winners).toBe(1);
    return results;
  } finally {
    claims.mockRestore();
  }
}

async function exercisePortalRenewal(
  first: AssetRepository,
  second: AssetRepository,
  restarted: AssetRepository,
  policy: PortalPolicy,
  siblingId: string,
): Promise<void> {
  const { organizationId, assetId, id: renewalPolicyId } = policy;
  const session = portalSession(organizationId);
  const acknowledgements = new InMemoryFixtureAcknowledgements(
    'FAIL_FIRST_LOOKUP_AFTER_ACCEPTANCE',
  );
  const start = (repo: AssetRepository) =>
    startRenewalPortal(
      repo,
      new FixtureNewSaleProvider(acknowledgements, 'LOSE_REPLY_AFTER_ACCEPTANCE'),
    );
  // Keep each signed action's policy reads, quote and POST on its own HTTP replica.
  const route = new AsyncLocalStorage<INestApplication>();
  let app = await start(first);
  let peer: INestApplication | undefined;
  try {
    peer = await start(second);
    const accepted = jest.spyOn(acknowledgements, 'recordIfAbsent');
    const simulate = jest.spyOn(FixtureNewSaleProvider.prototype, 'simulate');
    const lookup = jest.spyOn(FixtureNewSaleProvider.prototype, 'lookup');
    const { audit, auditEntry, reads, posts, attempts, endpoint } = observePortalRenewal(
      restarted,
      session,
      policy,
      siblingId,
      () => route.getStore() ?? app,
    );
    const { selection, target, sibling } = await reviewPortalRenewals(session, policy, siblingId);
    const confirm = (id: string, token: string) =>
      portal.confirmInsuranceSimulation(session, assetId, id, token);
    const status = (id: string, token: string) =>
      portal.confirmInsuranceSimulation(session, assetId, id, token, 'RENEWAL_STATUS');
    await expectRejectedLocally(() => confirm(siblingId, target.confirmation));
    await expectRejectedLocally(() => confirm(renewalPolicyId, sibling.confirmation));
    for (const actor of [
      { ...portalSession(tenants().b), csrfToken: session.csrfToken },
      { ...session, subject: 'USR_2' },
      { ...session, csrfToken: randomUUID() },
      { ...portalSession(organizationId, 'DRIVER'), csrfToken: session.csrfToken },
    ]) {
      await expectRejectedLocally(() =>
        portal.confirmInsuranceSimulation(actor, assetId, renewalPolicyId, target.confirmation),
      );
    }
    expect(posts).toHaveLength(0);
    const submit = () => confirm(renewalPolicyId, target.confirmation);
    const unknown = { kind: 'UNVERIFIED', confirmation: target.confirmation };
    const race = [app, peer].map((replica) => () => route.run(replica, submit));
    await expect(raceRenewalClaims(race)).resolves.toEqual([unknown, unknown]);
    const success = { status: 200, cache: 'private, no-store', key: expect.any(String) };
    expect(posts).toHaveLength(race.length);
    expect(posts[0]).toEqual({
      ...success,
      body: {
        operation: 'RENEWAL_SIMULATION',
        receipt: 'BOUND_V1',
        renewalPolicyId,
        selection,
        ownershipBinding: expect.any(String),
      },
      result: unverified,
    });
    expect(posts[1]).toEqual(posts[0]);
    const key = z.uuidv4().parse(posts[0].key);
    const { ownershipBinding } = z
      .object({ ownershipBinding: z.string().min(1) })
      .parse(posts[0].body);
    const scope = hashRequest({ organizationId, key });
    const binding = hashRequest({
      scope,
      userId: session.subject,
      assetId,
      renewalPolicyId,
      selection,
      ownershipBinding,
    });
    expect(simulate.mock.calls).toEqual([[binding]]);
    expect(lookup).not.toHaveBeenCalled();
    expect(accepted).toHaveBeenCalledTimes(1);
    const reference = `SIM-${accepted.mock.calls[0][0].reference}`;
    const attempt = {
      endpoint,
      key: scope,
      requestHash: binding,
      state: 'COMPLETED',
      responseStatus: 200,
      claimToken: expect.stringMatching(/^v2\.[a-f0-9]{64}\.[a-f0-9]{64}$/),
    };
    const snapshotAttempt = async (responseBody: unknown) => {
      const rows = await attempts();
      expect(rows).toMatchObject([attempt]);
      expect(rows[0].responseBody).toEqual(responseBody);
      return structuredClone(rows);
    };
    const pending = await snapshotAttempt({ status: 'TIMED_OUT' });
    await expect(submit()).resolves.toEqual(unknown);
    const submissionCount = race.length + 1;
    expect(posts).toHaveLength(submissionCount);
    expect(posts.at(-1)).toEqual(posts[0]);
    await expect(attempts()).resolves.toEqual(pending);
    expect(audit.mock.calls).toEqual(
      posts.map(() => [auditEntry('RENEWAL_SIMULATION', 'UNVERIFIED')]),
    );
    expect(lookup).not.toHaveBeenCalled();

    await peer.close();
    peer = undefined;
    await app.close();
    app = await startRenewalPortal(restarted, new FixtureNewSaleProvider(acknowledgements));
    audit.mockClear(); // Exclude Nest route registration during restart.
    await expectRejectedLocally(() => status(siblingId, target.recoveryReference));
    await expectRejectedLocally(() => status(renewalPolicyId, sibling.recoveryReference));
    expect(posts).toHaveLength(submissionCount);
    const recover = (id: string) => portal.recoverInsuranceRenewal(session, assetId, id);
    await expect(recover(siblingId)).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(lookup).not.toHaveBeenCalled();
    await expect(recover(renewalPolicyId)).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(lookup.mock.calls).toEqual([[binding]]);
    await expect(attempts()).resolves.toEqual(pending);
    const simulated = {
      ...selection,
      kind: 'SIMULATED',
      policyLookup: expect.any(String),
    };
    const recovered = await recover(renewalPolicyId);
    expect(recovered).toEqual(simulated);
    const confirmed = await snapshotAttempt({ status: 'SIMULATED', reference });
    const { policyLookup } = z.object({ policyLookup: z.string().min(1) }).parse(recovered);
    await expectRejectedLocally(() =>
      portal.fetchReceiptPolicies(session, assetId, siblingId, policyLookup),
    );
    await expect(
      portal.fetchReceiptPolicies(session, assetId, renewalPolicyId, policyLookup),
    ).resolves.toMatchObject({
      kind: 'POLICIES',
      policies: [],
    });
    await expect(recover(renewalPolicyId)).resolves.toEqual(simulated);
    await expect(recover(siblingId)).resolves.toEqual({ kind: 'UNVERIFIED' });
    const recoveryPost = (id: string, result: unknown) => ({
      ...success,
      body: { operation: 'RENEWAL_RECOVERY', renewalPolicyId: id, receipt: 'BOUND_V1' },
      result,
    });
    const receipt = recoveryPost(renewalPolicyId, {
      status: 'RECOVERED',
      selection,
      reference,
      ownershipBinding,
      receiptProof: expect.any(String),
    });
    const miss = recoveryPost(siblingId, unverified);
    const recoveries = posts.slice(submissionCount);
    expect(recoveries).toEqual([
      miss,
      recoveryPost(renewalPolicyId, unverified),
      receipt,
      receipt,
      miss,
    ]);
    expect(new Set([key, ...recoveries.map((post) => z.uuidv4().parse(post.key))]).size).toBe(
      recoveries.length + 1,
    );
    expect(reads.length).toBeGreaterThanOrEqual(3);
    expect(new Set(reads)).toEqual(new Set(['private, no-store']));
    expect(lookup.mock.calls).toEqual([[binding], [binding]]);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup.mock.instances).not.toContain(simulate.mock.instances[0]);
    expect(accepted).toHaveBeenCalledTimes(1);
    await expect(attempts()).resolves.toEqual(confirmed);
    expect(audit.mock.calls.map(([entry]) => entry)).toEqual([
      auditEntry('RENEWAL_RECOVERY', 'UNVERIFIED'),
      auditEntry('RENEWAL_RECOVERY', 'UNVERIFIED'),
      auditEntry('RENEWAL_RECOVERY', 'RECOVERED'),
      auditEntry('RENEWAL_RECOVERY', 'RECOVERED'),
      auditEntry('RENEWAL_RECOVERY', 'UNVERIFIED'),
    ]);
  } finally {
    route.disable();
    jest.restoreAllMocks();
    await peer?.close();
    await app.close();
  }
}

const refreshTarget = z.object({ policyId: z.string(), token: z.string().min(1) });
const unknownVerification = { source: 'FIXTURE', live: 'UNCONFIRMED', result: 'UNAVAILABLE' };

async function refreshStoredPolicy(
  session: ReturnType<typeof portalSession>,
  policy: PortalPolicy,
  siblingId: string,
  verification: jest.Mocked<PolicyVerificationAdapter>,
) {
  const { organizationId, assetId, id, ownershipGeneration, policyNumber, insurerName, coverage } =
    policy;
  const { data } = z
    .object({ kind: z.literal('OK'), data: z.array(z.looseObject({ id: z.string() })) })
    .parse(await portal.fetchInsurancePolicies(session, assetId));
  const source = data.find((row) => row.id === id);
  expect(source).toMatchObject({
    premiumMinor: z.bigint().parse(policy.premiumMinor).toString(),
    verification: unknownVerification,
    issuance: 'UNAVAILABLE',
    verificationRefresh: { assetId, policyId: id, csrfToken: session.csrfToken },
  });
  const selection = refreshTarget.parse(source?.verificationRefresh);
  await expectRejectedLocally(() =>
    portal.refreshPolicyVerifications(session, assetId, [{ ...selection, policyId: siblingId }]),
  );
  const scope = { organizationId, assetId, id, ownershipGeneration };
  verification.lookup.mockImplementation((request) =>
    request.id === id
      ? {
          ...scope,
          policyNumber,
          insurerName,
          coverage,
          validFrom: policy.validFrom.toISOString(),
          validTo: policy.validTo.toISOString(),
        }
      : undefined,
  );
  const match = { ...unknownVerification, result: 'MATCH', scope: 'IDENTITY_AND_PERIOD' };
  const refresh = async (): Promise<void> => {
    verification.lookup.mockClear();
    await expect(portal.refreshPolicyVerifications(session, assetId, [selection])).resolves.toEqual(
      [{ policyId: id, verification: match, issuance: 'UNAVAILABLE' }],
    );
    expect(verification.lookup).toHaveBeenCalledWith(scope);
  };
  await refresh();
  return { match, refresh };
}

const successorTimings = ['after simulation', 'after review', 'before POST'] as const;

async function exerciseRefreshedRenewal<T extends PortalPolicy>(
  repository: AssetRepository,
  policy: T,
  siblingId: string,
  timing: (typeof successorTimings)[number],
  record: (successor: T) => Promise<void>,
): Promise<T> {
  const { organizationId, assetId, id: renewalPolicyId } = policy;
  const session = portalSession(organizationId);
  const verification: jest.Mocked<PolicyVerificationAdapter> = { lookup: jest.fn() };
  const provider = new FixtureNewSaleProvider();
  const app = await startRenewalPortal(repository, provider, verification);
  try {
    const claim = jest.spyOn(NewSaleAttemptStore.prototype, 'claim');
    const simulate = jest.spyOn(provider, 'simulate');
    const window = fixtureWindow(policy.validTo);
    const successor = {
      ...policy,
      id: id('INS'),
      policyNumber: id('POL'),
      validFrom: new Date(window.validFrom),
      validTo: new Date(window.validTo),
    };
    const { audit, auditEntry, reads, posts, attempts } = observePortalRenewal(
      repository,
      session,
      policy,
      siblingId,
      () => app,
      timing === 'before POST' ? () => record(successor) : undefined,
    );
    const { match, refresh } = await refreshStoredPolicy(session, policy, siblingId, verification);
    // The signed comparison has no renewal authority. Read eligibility again from the dossier.
    const { selection, target } = await reviewPortalRenewals(session, policy, siblingId);
    expect(target.source).toMatchObject({
      id: renewalPolicyId,
      verification: match,
      renewalEligible: true,
    });
    const confirm = () =>
      portal.confirmInsuranceSimulation(session, assetId, renewalPolicyId, target.confirmation);
    const body = {
      operation: 'RENEWAL_SIMULATION',
      renewalPolicyId,
      selection,
      receipt: 'BOUND_V1',
      ownershipBinding: expect.any(String),
    };
    expect(posts).toHaveLength(0);
    expect(claim).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
    if (timing === 'after simulation') {
      const simulated = { ...selection, kind: 'SIMULATED', policyLookup: expect.any(String) };
      const receipt = await confirm();
      expect(receipt).toEqual(simulated);
      await expect(confirm()).resolves.toEqual(simulated);
      expect(posts).toHaveLength(2);
      expect(posts[0]).toMatchObject({ body, status: 200, cache: 'private, no-store' });
      expect(posts[1]).toEqual(posts[0]);
      const { policyLookup } = z.object({ policyLookup: z.string().min(1) }).parse(receipt);
      await expect(
        portal.fetchReceiptPolicies(session, assetId, renewalPolicyId, policyLookup),
      ).resolves.toMatchObject({ kind: 'POLICIES', policies: [] });

      // Only a separately recorded successor can appear against a saved receipt.
      await record(successor);
      const saved = await portal.recoverInsuranceRenewal(session, assetId, renewalPolicyId);
      expect(saved).toEqual(simulated);
      expect(posts.slice(2)).toMatchObject([
        {
          body: { operation: 'RENEWAL_RECOVERY', renewalPolicyId, receipt: 'BOUND_V1' },
          status: 200,
          cache: 'private, no-store',
        },
      ]);
      const lookup = z.object({ policyLookup: z.string().min(1) }).parse(saved).policyLookup;
      await expectRejectedLocally(() =>
        portal.fetchReceiptPolicies(session, assetId, siblingId, lookup),
      );
      const linked = await portal.fetchReceiptPolicies(session, assetId, renewalPolicyId, lookup);
      expect(linked).toMatchObject({
        kind: 'POLICIES',
        policies: [
          {
            policyNumber: successor.policyNumber,
            period: { kind: 'EXACT' },
            issuance: 'UNAVAILABLE',
            verificationRefresh: { policyId: successor.id, assetId },
          },
        ],
      });
      const { policies } = z
        .object({ policies: z.array(z.object({ verificationRefresh: refreshTarget })).length(1) })
        .parse(linked);
      await expect(
        portal.refreshPolicyVerifications(session, assetId, [policies[0].verificationRefresh]),
      ).resolves.toEqual([
        { policyId: successor.id, verification: unknownVerification, issuance: 'UNAVAILABLE' },
      ]);
      expect(claim).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(1);
      const { reference } = z.object({ reference: z.string().min(1) }).parse(posts[0].result);
      await expect(attempts()).resolves.toMatchObject([
        {
          key: hashRequest({ organizationId, key: z.uuidv4().parse(posts[0].key) }),
          requestHash: simulate.mock.calls[0][0],
          state: 'COMPLETED',
          responseStatus: 200,
          responseBody: { status: 'SIMULATED', reference },
        },
      ]);
      expect(posts[2].result).toMatchObject({ status: 'RECOVERED', reference, selection });
      expect(audit.mock.calls).toEqual([
        [auditEntry('RENEWAL_SIMULATION', 'SIMULATED')],
        [auditEntry('RENEWAL_SIMULATION', 'SIMULATED')],
        [auditEntry('RENEWAL_RECOVERY', 'RECOVERED')],
      ]);
    } else {
      if (timing === 'after review') {
        await record(successor);
        await refresh();
        await expect(confirm()).resolves.toEqual({ kind: 'UNAVAILABLE' });
        expect(posts).toHaveLength(0);
        expect(audit).not.toHaveBeenCalled();
      } else {
        await expect(confirm()).resolves.toEqual({
          kind: 'RETRY',
          confirmation: target.confirmation,
        });
        expect(posts).toMatchObject([{ body, status: 422 }]);
        expect(audit.mock.calls).toEqual([[auditEntry('RENEWAL_SIMULATION', 'FAILED')]]);
      }
      expect(claim).not.toHaveBeenCalled();
      expect(simulate).not.toHaveBeenCalled();
      await expect(attempts()).resolves.toEqual([]);
    }
    await expect(portal.fetchInsurancePolicies(session, assetId)).resolves.toMatchObject({
      kind: 'OK',
      data: expect.arrayContaining([
        expect.objectContaining({
          id: renewalPolicyId,
          verification: match,
          renewalEligible: false,
          renewalUnavailableReason: 'OVERLAP',
          renewalBlockingPolicyIds: [successor.id],
        }),
      ]),
    });
    expect(new Set(reads)).toEqual(new Set(['private, no-store']));
    return successor;
  } finally {
    jest.restoreAllMocks();
    await app.close();
  }
}

describe('durable fixture renewal', () => {
  let first: ReturnType<typeof newPrisma>;
  let second: ReturnType<typeof newPrisma>;
  let restarted: ReturnType<typeof newPrisma>;
  beforeAll(() => {
    first = newPrisma();
    second = newPrisma();
    restarted = newPrisma();
  });
  afterAll(async () => {
    await Promise.all([first?.stop(), second?.stop(), restarted?.stop()]);
  });

  const completedAttempt = (binding: string, seal: 'v1' | 'v2') => ({
    endpoint: 'insurance:renewal:fixture:v1',
    key: expect.stringMatching(/^[a-f0-9]{64}$/),
    requestHash: binding,
    state: 'COMPLETED',
    claimToken: expect.stringMatching(
      seal === 'v2' ? /^v2\.[a-f0-9]{64}\.[a-f0-9]{64}$/ : /^[a-f0-9]{64}$/,
    ),
    responseStatus: 200,
  });

  async function setup(reply: 'lost' | 'malformed' | 'valid' = 'lost') {
    const org = tenants();
    const actor = { organizationId: org.a, userId: 'USR-ITEST-MANAGER' };
    const audit = { organizationId: org.a, createdBy: actor.userId, updatedBy: actor.userId };
    const acknowledgements = new InMemoryFixtureAcknowledgements();
    const accepted = jest.spyOn(acknowledgements, 'recordIfAbsent');
    const provider = new FixtureNewSaleProvider(acknowledgements);
    const receive = provider.simulate.bind(provider);
    const simulate = jest.spyOn(provider, 'simulate');
    if (reply !== 'valid') {
      simulate.mockImplementationOnce(async (binding) => {
        const receipt = await receive(binding);
        if (reply === 'malformed') return { ...receipt, reference: 'invalid' };
        return new Promise<never>(() => {});
      });
    }
    const lookup = jest.spyOn(provider, 'lookup');
    const replica = (client: ReturnType<typeof newPrisma>) => {
      const repository = new AssetRepository(client);
      const assets = new AssetService(repository, undefined, clearingOwners());
      const insurance = createInsuranceService(repository, assets, {
        EXPIRY_WARNING_DAYS: 30,
        RASTA_PROVINCE_PROFILE: { provinceId: 'sample', modules: ['insurance'] },
      });
      const store = new NewSaleAttemptStore(client);
      const adapter = new RenewalIssuanceAdapter(insurance, provider, timeoutMs, store);
      return { repository, assets, insurance, store, adapter };
    };
    const replicas = [first, second, restarted].map(replica);
    const { policy, command } = await asActor(actor, async () => {
      const asset = await first.client.asset.create({
        data: { ...audit, id: id('AST'), name: 'لودر آزمون', type: 'LOADER', status: 'ACTIVE' },
      });
      const now = Date.now();
      const policy = await first.client.insurancePolicy.create({
        data: {
          ...audit,
          id: id('INS'),
          assetId: asset.id,
          ownershipGeneration: asset.ownershipGeneration,
          policyNumber: id('POL'),
          insurerName: 'بیمه نمونه',
          coverage: 'THIRD_PARTY',
          premiumMinor: 123_456n,
          insuredValueMinor: 987_654_321n,
          validFrom: new Date(now - dayMs),
          validTo: new Date(now + dayMs),
        },
      });
      const { window, offers } = await replicas[0].insurance.compareQuotes(
        asset.id,
        policy.id,
        asset.ownershipGeneration,
      );
      return {
        policy,
        command: {
          assetId: asset.id,
          renewalPolicyId: policy.id,
          ownershipGeneration: asset.ownershipGeneration,
          idempotencyKey: randomUUID(),
          selection: { kind: 'REVIEWED', sample: 'sampleA', window, offer: offers.sampleA },
        },
      };
    });
    const attempts = () =>
      asActor(actor, () =>
        restarted.client.idempotencyKey.findMany({
          where: { organizationId: org.a },
          select: {
            endpoint: true,
            key: true,
            requestHash: true,
            state: true,
            claimToken: true,
            responseStatus: true,
            responseBody: true,
          },
        }),
      );
    const expectRestrictedLookup = async (adapter: RenewalIssuanceAdapter): Promise<void> => {
      await expect(
        asActor({ ...actor, organizationId: org.b }, () => adapter.status(command)),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        asActor({ ...actor, roles: ['DRIVER'] }, () => adapter.status(command)),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        asActor({ ...actor, userId: 'USR-OTHER' }, () => adapter.status(command)),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      expect(lookup).not.toHaveBeenCalled();
    };
    const expectColdReplay = async (result: Simulation): Promise<void> => {
      const cold = new FixtureNewSaleProvider();
      const dispatch = jest.spyOn(cold, 'simulate');
      const probe = jest.spyOn(cold, 'lookup');
      const replay = new RenewalIssuanceAdapter(
        replicas[1].insurance,
        cold,
        timeoutMs,
        new NewSaleAttemptStore(second),
      );
      await asActor(actor, async () => {
        await expect(replay.issue(command)).resolves.toEqual(result);
        await expect(replay.status(command)).resolves.toEqual(result);
        const where = { organizationId: org.a };
        await expect(second.client.insurancePolicy.findMany({ where })).resolves.toEqual([policy]);
        await expect(second.client.insuranceClaim.count({ where })).resolves.toBe(0);
        await expect(second.client.assetTimelineEntry.count({ where })).resolves.toBe(0);
        await expect(second.client.outboxMessage.count({ where })).resolves.toBe(0);
      });
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(dispatch).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
    };
    return {
      org,
      actor,
      policy,
      command,
      replicas,
      replica,
      provider,
      accepted,
      simulate,
      lookup,
      attempts,
      expectRestrictedLookup,
      expectColdReplay,
    };
  }

  async function storedPortalPolicies() {
    const { actor, policy, replicas } = await setup('valid');
    const target = await asActor(actor, () =>
      first.client.insurancePolicy.create({
        data: { ...policy, id: id('INS'), policyNumber: id('POL') },
      }),
    );
    const record = async (successor: InsurancePolicy): Promise<void> => {
      await asActor(actor, () => first.client.insurancePolicy.create({ data: successor }));
    };
    const expectStored = async (
      attemptCount: number,
      successor?: InsurancePolicy,
    ): Promise<void> => {
      const expected = successor ? [policy, target, successor] : [policy, target];
      await asActor(actor, async () => {
        const where = { organizationId: actor.organizationId };
        const policies = await second.client.insurancePolicy.findMany({ where });
        expect(policies).toHaveLength(expected.length);
        expect(policies).toEqual(expect.arrayContaining(expected));
        await expect(second.client.idempotencyKey.count({ where })).resolves.toBe(attemptCount);
        await expect(second.client.insuranceClaim.count({ where })).resolves.toBe(0);
        await expect(second.client.assetTimelineEntry.count({ where })).resolves.toBe(0);
        await expect(second.client.outboxMessage.count({ where })).resolves.toBe(0);
      });
    };
    return { actor, policy, target, replicas, record, expectStored };
  }

  it('rechecks a stored mismatch only for its original owner without issuing or renewing', async () => {
    const { actor, policy, target, replicas, expectStored } = await storedPortalPolicies();
    const { repository } = replicas[0];
    const session = portalSession(target.organizationId);
    const verification: jest.Mocked<PolicyVerificationAdapter> = { lookup: jest.fn() };
    const provider = new FixtureNewSaleProvider();
    const app = await startRenewalPortal(repository, provider, verification);
    try {
      const simulate = jest.spyOn(provider, 'simulate');
      const { posts, reads } = observePortalRenewal(
        repository,
        session,
        target,
        policy.id,
        () => app,
      );
      const refresh = await exerciseMismatchRecovery(
        app,
        session,
        target,
        policy.policyNumber,
        verification,
      );
      // The same tenant holds the asset again, but the saved selection predates the transfer.
      const { organizationId, assetId, ownershipGeneration } = target;
      const transfer = await asActor(actor, () =>
        second.client.asset.updateMany({
          where: { organizationId, id: assetId, ownershipGeneration },
          data: { ownershipGeneration: { increment: 2 }, updatedBy: actor.userId },
        }),
      );
      expect(transfer.count).toBe(1);
      await expect(refresh()).resolves.toStrictEqual([]);
      expect(verification.lookup).toHaveBeenCalledTimes(2);
      expect(posts).toHaveLength(0);
      expect(simulate).not.toHaveBeenCalled();
      expect(reads).toEqual(Array(4).fill('private, no-store'));
      await expectStored(0);
    } finally {
      jest.restoreAllMocks();
      await app.close();
    }
  });

  it('dispatches concurrent signed renewals once and recovers only the selected policy after restart without the original key', async () => {
    const { policy, target, replicas, expectStored } = await storedPortalPolicies();
    await exercisePortalRenewal(
      replicas[0].repository,
      replicas[1].repository,
      replicas[2].repository,
      target,
      policy.id,
    );
    await expectStored(1);
  });

  it.each(successorTimings)(
    'rechecks a refreshed stored renewal with a successor recorded %s',
    async (timing) => {
      const { policy, target, replicas, record, expectStored } = await storedPortalPolicies();
      const successor = await exerciseRefreshedRenewal(
        replicas[0].repository,
        target,
        policy.id,
        timing,
        record,
      );
      await expectStored(timing === 'after simulation' ? 1 : 0, successor);
    },
  );

  it('recovers the actor’s pending renewal beyond 1,024 claims only with complete, unique evidence', async () => {
    const { actor, org, command, replicas, attempts, provider, lookup, simulate } = await setup();
    const { assetId, renewalPolicyId, idempotencyKey, selection } = command;
    const { ownershipBinding } = await asActor(actor, () =>
      replicas[0].insurance.compareQuotes(assetId, renewalPolicyId, undefined, false, true),
    );
    const recover = (index: number) => replicas[index].adapter.recover(assetId, renewalPolicyId);
    await expect(
      asActor(actor, () =>
        replicas[0].adapter.issue({
          assetId,
          renewalPolicyId,
          idempotencyKey,
          selection,
          ownershipBinding,
        }),
      ),
    ).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(
      asActor({ ...actor, organizationId: org.b }, () => recover(1)),
    ).rejects.toMatchObject({ status: 404 });
    await expect(asActor({ ...actor, userId: 'USR-OTHER' }, () => recover(1))).resolves.toEqual({
      status: 'UNVERIFIED',
    });
    const [pending] = await attempts();
    const endpoint = 'insurance:renewal:fixture:v1';
    const { incomplete, conflict } = await asActor(actor, () =>
      seedRecoveryHistory(second.client, org.a, endpoint, pending!.key),
    );
    const partial = new RenewalIssuanceAdapter(
      replicas[1].insurance,
      provider,
      timeoutMs,
      incomplete,
    );
    await expect(asActor(actor, () => partial.recover(assetId, renewalPolicyId))).resolves.toEqual(
      unverified,
    );
    expect(lookup).not.toHaveBeenCalled();
    const result = await asActor(actor, () => recover(1));
    expect(result).toEqual({
      status: 'RECOVERED',
      reference: expect.stringMatching(/^SIM-/),
      selection,
      ownershipBinding,
    });
    await expect(asActor(actor, () => recover(2))).resolves.toEqual(result);
    await asActor(actor, async () => {
      const where = { organizationId: org.a, endpoint };
      await expect(first.client.idempotencyKey.count({ where })).resolves.toBe(
        recoveryHistorySize + 1,
      );
      await first.client.idempotencyKey.createMany({
        data: {
          ...conflict,
          requestHash: hashRequest({
            scope: conflict.key,
            userId: actor.userId,
            assetId,
            renewalPolicyId,
            selection,
            ownershipBinding,
          }),
        },
      });
      await expect(recover(2)).resolves.toEqual(unverified);
    });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it('leaves no claim for a repriced bound renewal and recovers only the reconfirmed attempt across replicas', async () => {
    const { actor, command, replicas, attempts, simulate, lookup } = await setup('lost');
    const { assetId, renewalPolicyId, idempotencyKey, selection } = command;
    const { ownershipBinding } = await asActor(actor, () =>
      replicas[0].insurance.renewalReceiptContext(assetId, renewalPolicyId),
    );
    const current = { assetId, renewalPolicyId, ownershipBinding, selection, idempotencyKey };
    const offer = fixtureOffers.sampleA;
    const stale = {
      ...current,
      idempotencyKey: randomUUID(),
      selection: {
        ...selection,
        offer: { ...offer, premiumMinor: (BigInt(offer.premiumMinor) - 1n).toString() },
      },
    };
    await expect(asActor(actor, () => replicas[0].adapter.issue(stale))).rejects.toMatchObject({
      status: 422,
      code: 'BUSINESS_RULE_VIOLATION',
      details: [{ path: 'selection.offer', code: 'RENEWAL_REPRICED_BEFORE_CLAIM' }],
    });
    await expect(attempts()).resolves.toEqual([]);
    expect(simulate).not.toHaveBeenCalled();
    await expect(asActor(actor, () => replicas[1].adapter.issue(current))).resolves.toEqual(
      unverified,
    );
    await expect(attempts()).resolves.toHaveLength(1);
    await asActor(actor, async () => {
      await expect(replicas[2].adapter.status(stale)).resolves.toEqual(unverified);
      const receipt = await replicas[2].adapter.status(current);
      expect(receipt).toMatchObject({
        status: 'SIMULATED',
        reference: expect.stringMatching(/^SIM-/),
      });
      await expect(replicas[0].adapter.status(current)).resolves.toEqual(receipt);
    });
    await expect(attempts()).resolves.toHaveLength(1);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('reconciles only a uniquely reviewed persisted renewal across replicas', async () => {
    const { actor, org, command, replicas, attempts, simulate, lookup } = await setup();
    const { assetId, renewalPolicyId } = command;
    const { ownershipBinding, window } = await asActor(actor, () =>
      replicas[0].insurance.renewalReceiptContext(assetId, renewalPolicyId),
    );
    const review = (sample: keyof typeof fixtureOffers) => ({
      ownershipBinding,
      selection: { kind: 'REVIEWED' as const, sample, window, offer: fixtureOffers[sample] },
    });
    const lost = review('sampleA');
    const other = review('sampleB');
    const submit = (target: typeof lost) => ({
      assetId,
      renewalPolicyId,
      idempotencyKey: randomUUID(),
      ...target,
    });
    const recover = (target?: typeof lost) =>
      replicas[2].adapter.recover(assetId, renewalPolicyId, target);
    await expect(asActor(actor, () => replicas[0].adapter.issue(submit(lost)))).resolves.toEqual(
      unverified,
    );
    const sealed = await asActor(actor, () => replicas[1].adapter.issue(submit(other)));
    expect(sealed).toMatchObject({ status: 'SIMULATED' });
    const before = await attempts();
    expect(before).toHaveLength(2);
    await expect(
      asActor({ ...actor, organizationId: org.b }, () => recover(lost)),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      asActor({ ...actor, roles: ['DRIVER'] }, () => recover(lost)),
    ).rejects.toMatchObject({ status: 403 });
    await expect(asActor({ ...actor, userId: 'USR-OTHER' }, () => recover(lost))).resolves.toEqual(
      unverified,
    );
    await asActor(actor, async () => {
      await expect(recover()).resolves.toEqual(unverified);
      await expect(
        recover({ ...lost, selection: { ...lost.selection, offer: other.selection.offer } }),
      ).resolves.toEqual(unverified);
      await expect(recover(other)).resolves.toEqual({ ...sealed, status: 'RECOVERED', ...other });
    });
    expect(lookup).not.toHaveBeenCalled();
    await expect(attempts()).resolves.toEqual(expect.arrayContaining(before));
    const receipt = await asActor(actor, () => recover(lost));
    expect(receipt).toEqual({
      status: 'RECOVERED',
      reference: expect.stringMatching(/^SIM-/),
      ...lost,
    });
    await expect(
      asActor(actor, () => replicas[1].adapter.recover(assetId, renewalPolicyId, lost)),
    ).resolves.toEqual(receipt);
    expect(lookup.mock.calls).toEqual([[simulate.mock.calls[0][0]]]);
    expect(simulate).toHaveBeenCalledTimes(2);
    await expect(attempts()).resolves.toHaveLength(2);
  });

  async function pairedRenewals() {
    const fixture = await setup('valid');
    const { command, provider } = fixture;
    const { assetId, renewalPolicyId } = command;
    const offer = { ...fixtureOffers.sampleA, premiumMinor: '9007199254740993' };
    const quote = jest.fn((window: typeof command.selection.window) => ({ window, offer }));
    const paired = (
      { repository, assets, store }: (typeof fixture.replicas)[number],
      retired: boolean,
    ) => {
      const insurance = createInsuranceService(
        repository,
        assets,
        { EXPIRY_WARNING_DAYS: 30, RASTA_PROVINCE_PROFILE: profile },
        undefined,
        undefined,
        undefined,
        {
          sampleA: {
            adapterId: 'renewal-a',
            quote,
            ...(retired
              ? { capability: 'COMPARISON_ONLY' as const }
              : {
                  simulate: provider.simulate.bind(provider),
                  lookup: provider.lookup.bind(provider),
                }),
          },
          sampleB: {
            adapterId: 'renewal-b',
            capability: 'COMPARISON_ONLY',
            quote: (window) => ({ window, offer: fixtureOffers.sampleB }),
          },
        },
      );
      return {
        insurance,
        adapter: new RenewalIssuanceAdapter(insurance, provider, timeoutMs, store),
      };
    };
    return { ...fixture, assetId, renewalPolicyId, offer, quote, paired };
  }

  it('recovers only the selected persisted price on a restarted replica without a review', async () => {
    const {
      actor,
      replicas,
      assetId,
      renewalPolicyId,
      quote,
      paired,
      offer,
      simulate,
      lookup,
      attempts,
    } = await pairedRenewals();
    const origin = paired(replicas[0], false);
    const restarted = paired(replicas[2], false);
    await asActor(actor, async () => {
      const { ownershipBinding, window } = await origin.insurance.renewalReceiptContext(
        assetId,
        renewalPolicyId,
      );
      const expected = [];
      for (const premiumMinor of ['9007199254740992', '9007199254740993']) {
        const original = { ...offer, premiumMinor };
        quote.mockReturnValue({ window, offer: original });
        const review = {
          ownershipBinding,
          selection: { kind: 'REVIEWED', sample: 'sampleA', window, offer: original },
        } as const;
        const result = await origin.adapter.issue({
          assetId,
          renewalPolicyId,
          idempotencyKey: randomUUID(),
          ...review,
        });
        expect(result.status).toBe('SIMULATED');
        expected.push({ ...result, status: 'RECOVERED', ...review });
      }
      const before = await attempts();
      expect(before).toHaveLength(2);
      quote.mockReturnValue({ window, offer: { ...offer, premiumMinor: '100' } }).mockClear();
      const recover = (choice?: string) =>
        restarted.adapter.recover(assetId, renewalPolicyId, { includePriceChoices: true, choice });
      await expect(restarted.adapter.recover(assetId, renewalPolicyId)).resolves.toEqual(
        unverified,
      );
      const listing = await recover();
      if (listing.status !== 'CHOICES') throw new Error('Missing persisted renewal choices');
      expect(listing.choices).toHaveLength(2);
      const restored = await Promise.all(listing.choices.map((choice) => recover(choice)));
      expect(restored).toEqual(expect.arrayContaining(expected));
      const after = await attempts();
      expect(after).toHaveLength(before.length);
      expect(after).toEqual(expect.arrayContaining(before));
    });
    expect(quote).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalledTimes(2);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('reads a unique sealed renewal across replicas when the selected simulator has retired', async () => {
    const {
      actor,
      replicas,
      assetId,
      renewalPolicyId,
      quote,
      paired,
      offer,
      simulate,
      lookup,
      attempts,
    } = await pairedRenewals();
    const origin = paired(replicas[0], false);
    const retired = paired(replicas[2], true);
    await asActor(actor, async () => {
      const { ownershipBinding, window } = await origin.insurance.renewalReceiptContext(
        assetId,
        renewalPolicyId,
      );
      const review = {
        ownershipBinding,
        selection: { kind: 'REVIEWED', sample: 'sampleA', window, offer },
      } as const;
      const issue = () =>
        origin.adapter.issue({ assetId, renewalPolicyId, idempotencyKey: randomUUID(), ...review });
      const result = await issue();
      expect(result.status).toBe('SIMULATED');
      const before = await attempts();
      expect(before).toHaveLength(1);
      quote.mockClear();
      const recover = () => retired.adapter.recover(assetId, renewalPolicyId, review);
      await expect(recover()).resolves.toEqual({ ...result, status: 'RECOVERED', ...review });
      await expect(attempts()).resolves.toEqual(before);
      expect(quote).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      await expect(issue()).resolves.toMatchObject({ status: 'SIMULATED' });
      await expect(recover()).resolves.toEqual(unverified);
    });
    expect(simulate).toHaveBeenCalledTimes(2);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('selects one sealed renewal across replicas without reconciling its identical sibling', async () => {
    const { actor, command, replicas, attempts, simulate, lookup } = await setup();
    const { assetId, renewalPolicyId } = command;
    await asActor(actor, async () => {
      const { ownershipBinding, window } = await replicas[0].insurance.renewalReceiptContext(
        assetId,
        renewalPolicyId,
      );
      const review = {
        ownershipBinding,
        selection: { kind: 'REVIEWED', sample: 'sampleA', window, offer: fixtureOffers.sampleA },
      } as const;
      const issue = (index: number, idempotencyKey: string) =>
        replicas[index].adapter.issue({ assetId, renewalPolicyId, idempotencyKey, ...review });
      const recover = (key?: string) =>
        replicas[2].adapter.recover(assetId, renewalPolicyId, {
          ...review,
          ...(key && {
            attemptReference: hashRequest({ organizationId: actor.organizationId, key }),
          }),
        });
      const lost = randomUUID();
      const saved = randomUUID();
      await expect(issue(0, lost)).resolves.toEqual(unverified);
      const sealed = await issue(1, saved);
      expect(sealed.status).toBe('SIMULATED');
      const before = await attempts();
      expect(before).toHaveLength(2);
      await expect(recover()).resolves.toEqual(unverified);
      await expect(recover(lost)).resolves.toEqual(unverified);
      await expect(recover(saved)).resolves.toEqual({ ...sealed, status: 'RECOVERED', ...review });
      await expect(attempts()).resolves.toEqual(expect.arrayContaining(before));
    });
    expect(lookup).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalledTimes(2);
  });

  it('reconciles one persisted lost reply beside a sealed renewal across replicas without redispatch', async () => {
    const { actor, org, command, replicas, attempts, simulate, lookup, accepted, policy } =
      await setup('lost');
    const { assetId, renewalPolicyId } = command;
    const { ownershipBinding, window } = await asActor(actor, () =>
      replicas[0].insurance.renewalReceiptContext(assetId, renewalPolicyId),
    );
    const review = {
      ownershipBinding,
      selection: { kind: 'REVIEWED', sample: 'sampleA', window, offer: fixtureOffers.sampleA },
    } as const;
    const issue = (index: number, idempotencyKey: string) =>
      asActor(actor, () =>
        replicas[index].adapter.issue({ assetId, renewalPolicyId, ...review, idempotencyKey }),
      );
    const lostKey = randomUUID();
    const sealedKey = randomUUID();
    await expect(issue(0, lostKey)).resolves.toEqual(unverified);
    const sealed = await issue(1, sealedKey);
    expect(accepted).toHaveBeenCalledTimes(2);
    const [[firstReply], [secondReply]] = accepted.mock.calls;
    const receipt = { status: 'SIMULATED', reference: `SIM-${firstReply.reference}` };
    expect(sealed).toEqual({ status: 'SIMULATED', reference: `SIM-${secondReply.reference}` });
    await expect(issue(2, lostKey)).resolves.toEqual(unverified);
    expect(lookup).not.toHaveBeenCalled();
    const before = await attempts();
    expect(before).toHaveLength(2);
    const { binding } = firstReply;
    const original = {
      ...completedAttempt(binding, 'v2'),
      key: hashRequest({ organizationId: actor.organizationId, key: lostKey }),
    };
    const lost = before.find((row) => row.requestHash === binding);
    expect(lost).toEqual({ ...original, responseBody: { status: 'TIMED_OUT' } });
    expect(before).toContainEqual({
      ...completedAttempt(secondReply.binding, 'v2'),
      key: hashRequest({ organizationId: actor.organizationId, key: sealedKey }),
      responseBody: sealed,
    });
    const savedList = await asActor(actor, () =>
      replicas[2].adapter.recover(assetId, renewalPolicyId, {
        ...review,
        includeChoices: true,
        savedOnly: true,
      }),
    );
    if (savedList.status !== 'CHOICES') throw new Error('Missing saved renewal choices');
    expect(savedList).toEqual({
      status: 'CHOICES',
      choices: [expect.stringMatching(/^rc1_/)],
      unresolved: true,
    });
    const selectSaved = () =>
      replicas[0].adapter.recover(assetId, renewalPolicyId, {
        ...review,
        choice: savedList.choices[0],
        savedOnly: true,
      });
    await expect(asActor(actor, selectSaved)).resolves.toEqual({
      status: 'RECOVERED',
      reference: `SIM-${secondReply.reference}`,
      ...review,
    });
    await expect(asActor({ ...actor, organizationId: org.b }, selectSaved)).rejects.toMatchObject({
      status: 404,
    });
    await expect(asActor({ ...actor, roles: ['DRIVER'] }, selectSaved)).rejects.toMatchObject({
      status: 403,
    });
    await expect(asActor({ ...actor, userId: 'USR-OTHER' }, selectSaved)).resolves.toEqual(
      unverified,
    );
    const unchanged = await attempts();
    expect(unchanged).toHaveLength(2);
    expect(unchanged).toEqual(expect.arrayContaining(before));
    expect(lookup).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalledTimes(2);
    const group = () =>
      asActor(actor, () =>
        replicas[2].adapter.recover(assetId, renewalPolicyId, {
          ...review,
          includeChoices: true,
          reconcileUnresolved: true,
        }),
      );
    lookup.mockRejectedValueOnce(new Error('Fixture unavailable'));
    await expect(group()).resolves.toEqual(unverified);
    const unavailable = await attempts();
    expect(unavailable).toHaveLength(2);
    expect(unavailable).toEqual(expect.arrayContaining(before));
    const listing = await group();
    if (listing.status !== 'CHOICES') throw new Error('Missing persisted renewal choices');
    expect(listing.choices).toHaveLength(2);
    expect(new Set(listing.choices).size).toBe(2);
    await expect(asActor(actor, selectSaved)).resolves.toEqual(unverified);
    await expect(group()).resolves.toEqual(listing);
    const after = await attempts();
    expect(after).toHaveLength(2);
    expect(after).toContainEqual(before.find((row) => row.requestHash !== binding));
    const recovered = after.find((row) => row.requestHash === binding);
    expect(recovered).toEqual({ ...original, responseBody: receipt });
    expect(recovered?.claimToken.split('.')[1]).toBe(lost?.claimToken.split('.')[1]);
    expect(recovered?.claimToken).not.toBe(lost?.claimToken);
    await expect(issue(1, lostKey)).resolves.toEqual(receipt);
    await expect(issue(0, sealedKey)).resolves.toEqual(sealed);
    const receipts = after.map(({ responseBody }) =>
      z.strictObject({ status: z.literal('SIMULATED'), reference: z.string() }).parse(responseBody),
    );
    const selected = await asActor(actor, () =>
      Promise.all(
        listing.choices.map((choice) =>
          replicas[0].adapter.recover(assetId, renewalPolicyId, { ...review, choice }),
        ),
      ),
    );
    expect(selected).toEqual(
      expect.arrayContaining(
        receipts.map(({ reference }) => ({ status: 'RECOVERED', reference, ...review })),
      ),
    );
    await asActor(actor, async () => {
      const where = { organizationId: actor.organizationId };
      await expect(restarted.client.insurancePolicy.findMany({ where })).resolves.toEqual([policy]);
      await expect(restarted.client.outboxMessage.count({ where })).resolves.toBe(0);
    });
    expect(lookup.mock.calls).toEqual([[binding], [binding]]);
    expect(simulate.mock.calls).toEqual([[binding], [secondReply.binding]]);
    expect(accepted).toHaveBeenCalledTimes(2);
  });

  it('recovers the chosen persisted same-terms renewal across replicas until the set or owner changes', async () => {
    const { actor, org, command, replicas, attempts, simulate, lookup } = await setup('valid');
    const { assetId, renewalPolicyId } = command;
    const { ownershipBinding, window } = await asActor(actor, () =>
      replicas[0].insurance.renewalReceiptContext(assetId, renewalPolicyId),
    );
    const review = {
      ownershipBinding,
      selection: { kind: 'REVIEWED', sample: 'sampleA', window, offer: fixtureOffers.sampleA },
    } as const;
    const issue = (index: number) =>
      asActor(actor, () =>
        replicas[index].adapter.issue({
          assetId,
          renewalPolicyId,
          ...review,
          idempotencyKey: randomUUID(),
        }),
      );
    const recover = (index: number, choice?: string) =>
      replicas[index].adapter.recover(assetId, renewalPolicyId, {
        ...review,
        ...(choice ? { choice } : { includeChoices: true as const }),
      });
    const firstReceipt = await issue(0);
    const secondReceipt = await issue(1);
    const stored = await asActor(actor, () =>
      restarted.client.idempotencyKey.findMany({
        where: { organizationId: actor.organizationId, endpoint: 'insurance:renewal:fixture:v1' },
        orderBy: [{ createdAt: 'asc' }, { key: 'asc' }],
        select: { responseBody: true },
      }),
    );
    const receipts = stored.map(({ responseBody }) =>
      z.strictObject({ status: z.literal('SIMULATED'), reference: z.string() }).parse(responseBody),
    );
    expect(receipts).toHaveLength(2);
    expect(receipts).toEqual(expect.arrayContaining([firstReceipt, secondReceipt]));
    const listing = await asActor(actor, () => recover(2));
    if (listing.status !== 'CHOICES') throw new Error('Missing persisted renewal choices');
    expect(new Set(listing.choices).size).toBe(2);
    await expect(asActor(actor, () => recover(0))).resolves.toEqual(listing);
    for (const [index, choice] of listing.choices.entries()) {
      const expected = { status: 'RECOVERED', reference: receipts[index].reference, ...review };
      await expect(asActor(actor, () => recover(1, choice))).resolves.toEqual(expected);
      await expect(asActor(actor, () => recover(2, choice))).resolves.toEqual(expected);
    }
    const select = () => recover(2, listing.choices[0]);
    await expect(asActor({ ...actor, organizationId: org.b }, select)).rejects.toMatchObject({
      status: 404,
    });
    await expect(asActor({ ...actor, roles: ['DRIVER'] }, select)).rejects.toMatchObject({
      status: 403,
    });
    await expect(asActor({ ...actor, userId: 'USR-OTHER' }, select)).resolves.toEqual(unverified);
    await issue(0);
    await expect(asActor(actor, select)).resolves.toEqual(unverified);
    const fresh = await asActor(actor, () => recover(2));
    if (fresh.status !== 'CHOICES') throw new Error('Missing refreshed renewal choices');
    expect(fresh.choices).toHaveLength(3);
    const before = await attempts();
    const { repository, assets } = replicas[0];
    await repository.upsertOrganizationRef({
      id: org.b,
      name: 'سازمان آزمون',
      type: 'DEHYARI',
      status: 'ACTIVE',
      sourceEvent: 'itest',
    });
    await asActor({ ...actor, roles: ['ORGANIZATION_ADMIN'] }, () =>
      assets.transfer(assetId, { toOrganizationId: org.b, reason: 'آزمون انتقال' }),
    );
    await expect(asActor(actor, () => recover(2, fresh.choices[1]))).rejects.toMatchObject({
      status: 404,
    });
    await expect(attempts()).resolves.toEqual(expect.arrayContaining(before));
    expect(before).toHaveLength(3);
    expect(lookup).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalledTimes(3);
  });

  it('keeps the active policy and original attempt after incomplete HTTP renewal evidence', async () => {
    const { org, actor, policy, command, replicas, attempts } = await setup();
    expect(policy.status).toBe('ACTIVE');
    const app = await renewalApp(replicas[0]);
    try {
      const http = request(app.getHttpServer());
      const headers = {
        'test-org': actor.organizationId,
        'test-user': actor.userId,
        'test-role': 'FLEET_MANAGER',
        Authorization: 'Bearer synthetic-renewal-test',
      };
      const path = `/v1/assets/${policy.assetId}`;
      const quote = await http
        .get(`${path}/insurance-quotes`)
        .set(headers)
        .query({ renewalPolicyId: policy.id, bindOwnership: 'true' })
        .expect(200);
      const { window, offers, ownershipBinding } = insuranceQuoteResponseSchema.parse(quote.body);
      expect(ownershipBinding).toBeDefined();
      expect(offers.sampleA.status).toBe('AVAILABLE');
      const review = {
        renewalPolicyId: policy.id,
        ownershipBinding,
        receipt: 'BOUND_V1',
        selection: { kind: 'REVIEWED', sample: 'sampleA', window, offer: offers.sampleA },
      };
      const issue = { ...review, operation: 'RENEWAL_SIMULATION' };
      const status = { ...review, operation: 'RENEWAL_STATUS' };
      const post = (): request.Test =>
        http
          .post(`${path}/insurance-simulations`)
          .set(headers)
          .set('Idempotency-Key', command.idempotencyKey);

      const simulate = jest
        .spyOn(FixtureNewSaleProvider.prototype, 'simulate')
        .mockRejectedValueOnce(new Error('synthetic transport error'));
      // A matching binding alone cannot establish a receipt without a reference.
      const lookup = jest
        .spyOn(FixtureNewSaleProvider.prototype, 'lookup')
        .mockImplementationOnce(async (binding) => ({ source: 'FIXTURE', binding }));
      const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const expectUnverified = async (body: typeof issue): Promise<void> => {
        await post()
          .send(body)
          .expect('Cache-Control', 'private, no-store')
          .expect(200, unverified);
        expect(audit).toHaveBeenLastCalledWith({
          action: 'insurance.renewal.simulation',
          operation: body.operation,
          ...actor,
          assetId: policy.assetId,
          requestId: 'req-sample',
          correlationId: 'corr-sample',
          status: 'UNVERIFIED',
        });
        await asActor(actor, async () => {
          const where = { organizationId: org.a };
          await expect(second.client.insurancePolicy.findMany({ where })).resolves.toEqual([
            policy,
          ]);
          await expect(second.client.outboxMessage.count({ where })).resolves.toBe(0);
        });
      };

      await expectUnverified(issue);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
      const binding = simulate.mock.calls[0][0];
      expect(binding).toMatch(/^[a-f0-9]{64}$/);
      const original = await attempts();
      expect(original).toEqual([
        {
          ...completedAttempt(binding, 'v2'),
          responseBody: { status: 'TIMED_OUT' },
        },
      ]);

      await post().set('test-role', 'DRIVER').send(status).expect(403);
      await post().set('test-org', org.b).send(status).expect(404);
      expect(lookup).not.toHaveBeenCalled();
      for (const body of [status, issue]) {
        await expectUnverified(body);
        expect(lookup.mock.calls).toEqual([[binding]]);
        expect(simulate.mock.calls).toEqual([[binding]]);
        await expect(attempts()).resolves.toEqual(original);
      }
    } finally {
      jest.restoreAllMocks();
      await app.close();
    }
  });

  it.each(['lost', 'malformed'] as const)('recovers a %s renewal reply once', async (failure) => {
    const {
      actor,
      command,
      replicas,
      simulate,
      lookup,
      attempts,
      expectRestrictedLookup,
      expectColdReplay,
    } = await setup(failure);
    const race = replicas.slice(0, 2).map(
      ({ adapter }) =>
        () =>
          asActor(actor, () => adapter.issue(command)),
    );
    await expect(raceRenewalClaims(race)).resolves.toEqual([unverified, unverified]);
    const { adapter } = replicas[2];
    await expect(asActor(actor, () => adapter.issue(command))).resolves.toEqual(unverified);
    const binding = simulate.mock.calls[0][0];
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    const row = completedAttempt(binding, 'v1');
    await expect(attempts()).resolves.toEqual([{ ...row, responseBody: { status: 'TIMED_OUT' } }]);
    await expectRestrictedLookup(adapter);

    lookup.mockResolvedValueOnce({ source: 'FIXTURE', binding: 'other', reference: randomUUID() });
    await expect(asActor(actor, () => adapter.status(command))).resolves.toEqual(unverified);
    await expect(asActor(actor, () => adapter.issue(command))).resolves.toEqual(unverified);
    const result = await asActor(actor, () => adapter.status(command));
    expect(result).toEqual({ status: 'SIMULATED', reference: expect.stringMatching(/^SIM-/) });
    expect(lookup.mock.calls).toEqual([[binding], [binding]]);
    await expect(attempts()).resolves.toEqual([{ ...row, responseBody: result }]);

    await expectColdReplay(result);
  });

  it('recovers the original reference after dispatch succeeds but saving the result fails', async () => {
    const {
      actor,
      command,
      replica,
      simulate,
      lookup,
      attempts,
      expectRestrictedLookup,
      expectColdReplay,
    } = await setup('valid');
    const original = newPrisma();
    const { store, adapter } = replica(original);
    // Fail only the completion write. The claim has already committed in PostgreSQL.
    const finish = jest.spyOn(store, 'finish').mockRejectedValueOnce(new Error('private detail'));
    try {
      await expect(asActor(actor, () => adapter.issue(command))).rejects.toMatchObject({
        message: 'Insurance simulation store unavailable',
      });
    } finally {
      await expect(original.stop()).resolves.toEqual({ drained: true });
    }
    expect(simulate).toHaveBeenCalledTimes(1);
    const dispatch = simulate.mock.results[0];
    if (dispatch.type !== 'return') throw new Error('Expected fixture acknowledgement');
    const { binding, reference } = await dispatch.value;
    const result = { status: 'SIMULATED', reference: `SIM-${reference}` } as const;
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    expect(simulate).toHaveBeenCalledWith(binding);
    expect(finish).toHaveBeenCalledTimes(1);
    const [request, claimToken, outcome] = finish.mock.calls[0];
    expect(request.requestHash).toBe(binding);
    expect(request.key).toMatch(/^[a-f0-9]{64}$/);
    expect(outcome).toEqual(result);
    const row = {
      endpoint: 'insurance:renewal:fixture:v1',
      key: request.key,
      requestHash: binding,
    };
    const pending = [
      { ...row, state: 'IN_PROGRESS', claimToken, responseStatus: null, responseBody: null },
    ];
    await expect(attempts()).resolves.toEqual(pending);

    const fresh = newPrisma();
    try {
      const recovery = replica(fresh).adapter;
      await expect(asActor(actor, () => recovery.issue(command))).resolves.toEqual(unverified);
      await expectRestrictedLookup(recovery);
      const check = () => asActor(actor, () => recovery.status(command));
      lookup.mockResolvedValueOnce({
        source: 'FIXTURE',
        binding: (binding[0] === '0' ? '1' : '0') + binding.slice(1),
        reference: randomUUID(),
      });
      await expect(check()).resolves.toEqual(unverified);
      await expect(attempts()).resolves.toEqual(pending);
      await expect(check()).resolves.toEqual(result);
      expect(lookup.mock.calls).toEqual([[binding], [binding]]);
    } finally {
      await expect(fresh.stop()).resolves.toEqual({ drained: true });
    }
    await expectColdReplay(result);
    await expect(attempts()).resolves.toEqual([
      {
        ...row,
        state: 'COMPLETED',
        claimToken: expect.stringMatching(/^[a-f0-9]{64}$/),
        responseStatus: 200,
        responseBody: result,
      },
    ]);
  });

  it.each([
    { change: 'transfer', status: 404 },
    { change: 'expiry', status: 422 },
  ])('refuses to recover or redispatch after $change', async ({ change, status }) => {
    const { org, actor, policy, command, replicas, simulate, lookup, attempts } = await setup();
    const { adapter, assets, repository } = replicas[0];
    await expect(asActor(actor, () => adapter.issue(command))).resolves.toEqual(unverified);
    const before = await attempts();
    if (change === 'transfer') {
      await repository.upsertOrganizationRef({
        id: org.b,
        name: 'سازمان آزمون',
        type: 'DEHYARI',
        status: 'ACTIVE',
        sourceEvent: 'itest',
      });
      await asActor({ ...actor, roles: ['ORGANIZATION_ADMIN'] }, () =>
        assets.transfer(policy.assetId, { toOrganizationId: org.b, reason: 'آزمون انتقال' }),
      );
    } else {
      await expect(
        asActor(actor, () =>
          first.client.insurancePolicy.updateMany({
            where: { organizationId: org.a, id: policy.id },
            data: { validTo: new Date(Date.now() - 1) },
          }),
        ),
      ).resolves.toEqual({ count: 1 });
    }
    const replay = replicas[2].adapter;
    await asActor(actor, async () => {
      await expect(replay.status(command)).rejects.toMatchObject({ status });
      await expect(replay.issue(command)).rejects.toMatchObject({ status });
      if (change === 'transfer') {
        await expect(
          replay.recover(command.assetId, command.renewalPolicyId),
        ).rejects.toMatchObject({
          status,
        });
      }
    });
    await expect(attempts()).resolves.toEqual(before);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('HTTP fixture renewal', () => {
  let app: INestApplication;
  const effects = jest.fn();

  async function setup(enabled = true) {
    const assetId = id('AST');
    const key = randomUUID();
    const policy = {
      id: id('INS'),
      assetId,
      organizationId: 'org-a',
      ownershipGeneration: 2,
      insurerName: 'بیمه نمونه',
      policyNumber: id('POL'),
      coverage: 'THIRD_PARTY',
      status: 'ACTIVE',
      validFrom: new Date(Date.now() - dayMs),
      validTo: new Date(Date.now() + dayMs),
      deletedAt: null,
    };
    const asset = {
      organizationId: policy.organizationId,
      ownershipGeneration: policy.ownershipGeneration,
      status: 'ACTIVE',
      transfers: [{ id: id('TRF') }, { id: id('TRF') }],
      policies: [policy],
    };
    const findFirst = jest.fn().mockResolvedValue(asset);
    const attempts = attemptDelegate();
    const read = jest.spyOn(attempts, 'findFirst');
    const claim = jest.spyOn(attempts, 'createMany');
    const repository = {
      client: {
        asset: { findFirst },
        idempotencyKey: attempts,
        insurancePolicy: { create: effects, update: effects },
        outboxMessage: { create: effects },
        payment: { create: effects },
      },
      transaction: effects,
      enqueueEvent: effects,
    } as unknown as AssetRepository;
    const assets = new AssetService(repository, undefined, clearingOwners());
    const insurance = createInsuranceService(repository, assets, {
      EXPIRY_WARNING_DAYS: 30,
      RASTA_PROVINCE_PROFILE: enabled
        ? { provinceId: 'sample', modules: ['insurance'] }
        : undefined,
    });
    app = await renewalApp({ repository, assets, insurance });

    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const simulate = jest.spyOn(FixtureNewSaleProvider.prototype, 'simulate');
    const lookup = jest.spyOn(FixtureNewSaleProvider.prototype, 'lookup');
    const { window, offers } = await new FixtureInsuranceComparison().compareWindow(
      fixtureWindow(policy.validTo),
    );
    const review = {
      renewalPolicyId: policy.id,
      ownershipGeneration: policy.ownershipGeneration,
      selection: { kind: 'REVIEWED', sample: 'sampleA', window, offer: offers.sampleA },
    };
    const issue = { ...review, operation: 'RENEWAL_SIMULATION' };
    const status = { ...review, operation: 'RENEWAL_STATUS' };
    const path = `/v1/assets/${assetId}/insurance-simulations`;
    const post = (): request.Test =>
      request(app.getHttpServer()).post(path).set('Idempotency-Key', key);
    return {
      asset,
      assetId,
      path,
      issue,
      status,
      post,
      simulate,
      lookup,
      read,
      claim,
      audit,
      findFirst,
    };
  }

  afterEach(async () => {
    jest.restoreAllMocks();
    await app?.close();
    expect(effects).not.toHaveBeenCalled();
  });

  function portalFixture() {
    const organizationId = tenants().a;
    const assetId = id('AST');
    const policy = {
      id: id('INS'),
      organizationId,
      assetId,
      ownershipGeneration: 0,
      policyNumber: id('POL'),
      insurerName: 'بیمه نمونه',
      coverage: 'THIRD_PARTY' as const,
      status: 'ACTIVE',
      validFrom: new Date(Date.now() - dayMs),
      validTo: new Date(Date.now() + dayMs),
      premiumMinor: 123_456n,
      insuredValueMinor: 987_654_321n,
      documentId: null,
      deletedAt: null,
    };
    const target = { ...policy, id: id('INS'), policyNumber: id('POL') };
    const policies = [policy, target];
    const asset = {
      id: assetId,
      organizationId,
      ownershipGeneration: 0,
      status: 'ACTIVE',
      deletedAt: null,
      transfers: [],
      policies,
    };
    const idempotencyKey = attemptDelegate();
    const assetScope = { id: assetId, organizationId, deletedAt: null };
    const policyScope = { assetId, organizationId, deletedAt: null };
    const repository = () =>
      ({
        findById: (id: string) => (id === assetId ? asset : null),
        client: {
          asset: {
            findFirst: ({ where }: { where: typeof assetScope }) => {
              expect(where).toEqual(assetScope);
              return asset;
            },
          },
          insurancePolicy: {
            findMany: ({ where }: { where: typeof policyScope }) => {
              expect(where).toEqual(policyScope);
              return [...policies];
            },
            create: effects,
            update: effects,
          },
          idempotencyKey,
        },
        transaction: effects,
        enqueueEvent: effects,
      }) as unknown as AssetRepository;
    return { repository, policy, target, policies };
  }

  it('keeps concurrent signed renewals scoped across HTTP replicas and a restart without changing either policy or expiry', async () => {
    const { repository, policy, target, policies } = portalFixture();
    const before = structuredClone(policies);
    await exercisePortalRenewal(repository(), repository(), repository(), target, policy.id);
    expect(policies).toEqual(before);
  });

  it.each(successorTimings)(
    'rechecks a refreshed renewal with a successor recorded %s',
    async (timing) => {
      const { repository, policy, target, policies } = portalFixture();
      const successor = await exerciseRefreshedRenewal(
        repository(),
        target,
        policy.id,
        timing,
        async (row) => {
          policies.push(row);
        },
      );
      expect(policies).toEqual([policy, target, successor]);
    },
  );

  it('recovers a lost reply only by explicit lookup with one dispatch across retries', async () => {
    const receive = FixtureNewSaleProvider.prototype.simulate;
    const { post, issue, status, simulate, lookup, claim, assetId, audit } = await setup();
    await post().send(status).expect(200, unverified);
    expect(claim).not.toHaveBeenCalled();
    simulate.mockImplementationOnce(async function (this: FixtureNewSaleProvider, binding) {
      await receive.call(this, binding);
      return new Promise<never>(() => {});
    });
    const submit = () => post().send(issue).expect(200, unverified);
    await Promise.all([submit(), submit()]);
    await submit();
    expect(lookup).not.toHaveBeenCalled();
    const receipt = await post()
      .send(status)
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    expect(receipt.body).toEqual({
      status: 'SIMULATED',
      reference: expect.stringMatching(/^SIM-/),
    });
    await post().send(status).expect(200, receipt.body);
    await post().send(issue).expect(200, receipt.body);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(simulate.mock.calls[0]![0]);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(simulate).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/));
    expect(audit.mock.calls).toHaveLength(7);
    for (const [entry] of audit.mock.calls) {
      expect(entry).toEqual({
        action: 'insurance.renewal.simulation',
        operation: expect.stringMatching(/^RENEWAL_(SIMULATION|STATUS)$/),
        organizationId: 'org-a',
        userId: 'user-sample',
        assetId,
        requestId: 'req-sample',
        correlationId: 'corr-sample',
        status: expect.stringMatching(/^(UNVERIFIED|SIMULATED)$/),
      });
    }
  });

  it('keeps an unknown reply unverified without a second dispatch', async () => {
    const { post, issue, status, simulate, lookup } = await setup();
    simulate.mockRejectedValueOnce(new Error('synthetic transport error'));
    await post().send(issue).expect(200, unverified);
    await post().send(status).expect(200, unverified);
    await post().send(issue).expect(200, unverified);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('blocks disabled insurance before asset or attempt access', async () => {
    const { post, issue, status, findFirst, read, simulate, lookup } = await setup(false);
    for (const body of [issue, status]) await post().send(body).expect(403);
    expect(findFirst).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([{ insurerName: 'بیمه اصلاحی' }, { policyNumber: 'SAMPLE-CORRECTED' }])(
    'withholds a saved receipt after a source correction on both actions %#',
    async (correction) => {
      const { post, issue, status, asset, simulate, lookup, claim, audit } = await setup();
      const receipt = await post().send(issue).expect(200);
      const { reference } = z
        .object({ status: z.literal('SIMULATED'), reference: z.string().min(1) })
        .parse(receipt.body);
      const [source] = asset.policies;
      if (!source) throw new Error('Missing fixture policy');
      const identifiers = [source.insurerName, source.policyNumber, ...Object.values(correction)];
      Object.assign(source, correction);
      for (const body of [issue, status]) {
        const conflict = await post().send(body).expect(409);
        expect(conflict.text).not.toContain(reference);
        for (const identifier of identifiers) expect(conflict.text).not.toContain(identifier);
      }
      for (const identifier of identifiers) {
        expect(JSON.stringify(audit.mock.calls)).not.toContain(identifier);
      }
      expect(claim).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it('rechecks role, tenant, caller and ownership on both actions before disclosing a receipt', async () => {
    const { post, issue, status, asset, read, simulate, lookup } = await setup();
    const receipt = await post().send(issue).expect(200);
    expect(receipt.body).toMatchObject({ status: 'SIMULATED' });
    for (const body of [issue, status]) {
      await post().set('test-user', 'another-user').send(body).expect(409);
    }
    read.mockClear();
    for (const body of [issue, status]) {
      await post().set('test-role', 'DRIVER').send(body).expect(403);
      await post().set('test-org', 'org-b').send(body).expect(404);
      await post()
        .send({ ...body, renewalPolicyId: id('INS') })
        .expect(404);
    }
    asset.ownershipGeneration += 2;
    for (const body of [issue, status]) await post().send(body).expect(404);
    expect(read).not.toHaveBeenCalled();
    // Even when the policy follows the vehicle back, the old key is bound
    // to the generation that reviewed it.
    asset.transfers.push({ id: id('TRF') }, { id: id('TRF') });
    for (const body of [issue, status]) {
      await post()
        .send({ ...body, ownershipGeneration: asset.ownershipGeneration })
        .expect(409);
    }
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('refuses incomplete reviews, query overrides and changed prices without reserving the key', async () => {
    const { post, path, issue, status, read, claim, simulate, lookup } = await setup();
    const premiumMinor = '9999999999';
    for (const body of [issue, status]) {
      await request(app.getHttpServer()).post(path).send(body).expect(400);
      await post().query({ operation: status.operation }).send(body).expect(400);
      await post()
        .send({ ...body, organizationId: 'org-b' })
        .expect(400);
      await post()
        .send({ ...body, renewalPolicyId: undefined })
        .expect(400);
      await post()
        .send({ ...body, operation: undefined })
        .expect(400);
      const window = { ...body.selection.window, validFrom: '2026-01-01T00:01:00.000Z' };
      await post()
        .send({ ...body, selection: { ...body.selection, window } })
        .expect(400);
      const offer = { ...body.selection.offer, premiumMinor };
      const rejection = await post()
        .send({ ...body, selection: { ...body.selection, offer } })
        .expect(422);
      expect(rejection.text).not.toContain(premiumMinor);
    }
    expect(read).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });
});
