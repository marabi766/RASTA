import { createHmac, randomUUID } from 'node:crypto';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { scopedPolicyReceiptSchema } from '@rasta/contracts/dist/common/insurance-policy-receipt';
import { assetEnvSchema } from '../config/env';
import { ClaimService } from './claim.service';
import {
  AllExceptionsFilter,
  RolesGuard,
  RastaError,
  runWithContext,
  type RequestContext,
} from '@rasta/nest-common';
import { createInsuranceService, InsuranceService } from './insurance.service';
import type { OfflinePolicyIssuanceSource } from './issuance-evidence';
import type { NewSaleProvider } from './new-sale-issuance';
import type { PolicyVerificationAdapter } from './policy-verification';
import type { RenewalIssuanceProvider } from './renewal-issuance';
import { AssetController, RECORD_POLICY_ENDPOINT } from '../asset/asset.controller';
import { IdempotencyStore, responseBinding } from '../asset/idempotency';
import type { AssetRepository } from '../asset/asset.repository';
import { AssetService } from '../asset/asset.service';
import type { DocumentLookup, ResolvedDocument } from '../asset/document-lookup';
import { INSURANCE_EVENTS } from '../asset/events';
import { policiesExpiryHeldGauge } from '../observability/metrics';
import { STORED_AMOUNT_INVALID } from './negative-amount';
import { createPolicySchema, type CreateInspectionDto, type CreatePolicyDto } from '../asset/dto';

/**
 * Insurance and inspection.
 *
 * The behaviour worth pinning down is the part with consequences outside this
 * service: a failed inspection has to reach fleet-service as its own event, an
 * expiring policy has to be warned about before it lapses, and a policy that
 * has already expired must not be accepted as if the asset were covered.
 */

const BEARER = 'synthetic-current';
const DEH1 = 'ORG-DEH-0001';
const ASSET_ID = 'AST_01J00000000000000000000000';
const day = 86_400_000;

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    correlationId: 'CORR_1',
    requestId: 'REQ_1',
    organizationId: DEH1,
    userId: 'USR-SEED-DEHYARI-ADMIN',
    roles: ['FLEET_MANAGER'],
    organizationIds: [],
    authType: 'USER',
    startedAt: 0,
    ...overrides,
  };
}

interface Harness {
  service: InsuranceService;
  claims: ClaimService;
  findDocument: jest.MockedFunction<DocumentLookup['find']>;
  queryRaw: jest.Mock<Promise<unknown[]>, []>;
  lockAsset: jest.MockedFunction<AssetRepository['lockAsset']>;
  createPolicy: jest.Mock<unknown, [{ data: Record<string, unknown> }]>;
  transaction: AssetRepository['transaction'];
  enqueued: Array<{ organizationId: string; eventName: string; payload: Record<string, unknown> }>;
  appended: Array<Record<string, unknown>>;
}

const enabled = '{"provinceId":"sample","modules":["insurance"]}';
const disabled = { profile: '{"provinceId":"example","modules":["parts","procurement","rfq"]}' };

function harness(
  overrides: Record<string, unknown> = {},
  {
    profile,
    verification,
    issuance,
    newSale,
    renewal,
  }: {
    profile: string | undefined;
    verification?: PolicyVerificationAdapter;
    issuance?: OfflinePolicyIssuanceSource;
    newSale?: NewSaleProvider;
    renewal?: RenewalIssuanceProvider;
  } = { profile: enabled },
): Harness {
  const enqueued: Harness['enqueued'] = [];
  const appended: Harness['appended'] = [];

  const tx = {
    $queryRaw: jest.fn(async (): Promise<unknown[]> => [{ held: 1 }]),
    insurancePolicy: {
      create: jest.fn((args: { data: Record<string, unknown> }) => ({
        ...args.data,
        deletedAt: null,
        premiumMinor: args.data.premiumMinor ?? null,
        insuredValueMinor: args.data.insuredValueMinor ?? null,
      })),
    },
    technicalInspection: {
      create: jest.fn((args: { data: Record<string, unknown> }) => args.data),
    },
  };

  const repository = {
    client: {
      insurancePolicy: {
        findMany: jest.fn(async () => []),
        findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
          const row = tx.insurancePolicy.create.mock.calls.at(-1)?.[0].data;
          if (!row || where.organizationId !== row.organizationId || where.assetId !== row.assetId)
            return null;
          return { ...row, deletedAt: null };
        }),
      },
      technicalInspection: { findMany: jest.fn(async () => []) },
    },
    transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    enqueueEvent: jest.fn(async (_tx: unknown, input: Harness['enqueued'][number]) => {
      enqueued.push({
        organizationId: input.organizationId,
        eventName: input.eventName,
        payload: input.payload,
      });
      return 'EVT_1';
    }),
    findById: jest.fn(async () => ({ id: ASSET_ID, organizationId: DEH1, deletedAt: null })),
    findPoliciesExpiringWithin: jest.fn(async () => []),
    findInspectionsExpiringWithin: jest.fn(async () => []),
    claimLapsedPolicies: jest.fn(async () => []),
    findLapsedPoliciesWithInvalidAmount: jest.fn(async () => ({ total: 0, sample: [] })),
    lockAsset: jest.fn(async () => ({ status: 'ACTIVE', ownershipGeneration: 2 })),
    ...overrides,
  } as unknown as AssetRepository;

  const findDocument: jest.MockedFunction<DocumentLookup['find']> = jest.fn();
  const assets = new AssetService(repository, undefined, undefined, { find: findDocument });
  jest.spyOn(assets, 'appendTimeline').mockImplementation(async (_tx, entry) => {
    appended.push(entry);
  });

  const service = createInsuranceService(
    repository,
    assets,
    {
      EXPIRY_WARNING_DAYS: 30,
      RASTA_PROVINCE_PROFILE: assetEnvSchema.shape.RASTA_PROVINCE_PROFILE.parse(profile),
    },
    undefined,
    newSale,
    renewal,
    undefined,
    verification,
    issuance,
  );
  return {
    service,
    claims: new ClaimService(repository, assets, service, {
      decisionRoles: ['FLEET_MANAGER'],
      approvalCeilingMinor: null,
    }),
    findDocument,
    queryRaw: tx.$queryRaw,
    lockAsset: jest.mocked(repository.lockAsset),
    createPolicy: tx.insurancePolicy.create,
    transaction: repository.transaction,
    enqueued,
    appended,
  };
}

const run = <T>(fn: () => Promise<T>): Promise<T> => runWithContext(context(), fn);

const POLICY: CreatePolicyDto = {
  policyNumber: 'POL-1',
  insurerName: 'بیمه نمونه',
  coverage: 'THIRD_PARTY',
  validFrom: new Date(Date.now() - 10 * day).toISOString(),
  validTo: new Date(Date.now() + 300 * day).toISOString(),
};

const INSPECTION: CreateInspectionDto = {
  certificateNo: 'C-1',
  inspectedAt: new Date(Date.now() - day).toISOString(),
  validTo: new Date(Date.now() + 300 * day).toISOString(),
  result: 'PASSED',
};

describe('InsuranceService', () => {
  describe('asynchronous dossier verification', () => {
    const owner = {
      id: ASSET_ID,
      organizationId: DEH1,
      ownershipGeneration: 2,
      deletedAt: null,
      status: 'ACTIVE',
    };
    const scope = {
      assetId: ASSET_ID,
      organizationId: DEH1,
      ownershipGeneration: owner.ownershipGeneration,
    };
    const terms = {
      policyNumber: POLICY.policyNumber,
      insurerName: POLICY.insurerName,
      coverage: POLICY.coverage,
    };
    const row = {
      ...scope,
      ...terms,
      id: 'INS-MATCH',
      status: 'CANCELLED',
      deletedAt: null,
      validFrom: new Date(POLICY.validFrom),
      validTo: new Date(POLICY.validTo),
      premiumMinor: 9007199254740993n,
      insuredValueMinor: null,
    };
    const timeoutMs = 1_000;
    const unavailable = { source: 'FIXTURE', result: 'UNAVAILABLE', live: 'UNCONFIRMED' };
    const match = { ...unavailable, result: 'MATCH', scope: 'IDENTITY_AND_PERIOD' };
    const delayedMatch = (): Promise<unknown> =>
      new Promise((resolve) =>
        setTimeout(() => resolve({ ...scope, id: row.id, ...terms }), timeoutMs - 1),
      );

    function dossier(rows = [row]) {
      const findById = jest.fn().mockResolvedValue(owner);
      const findMany = jest.fn().mockResolvedValue(rows);
      const lookup = jest.fn<unknown, Parameters<PolicyVerificationAdapter['lookup']>>(
        delayedMatch,
      );
      const { service } = harness(
        { findById, client: { insurancePolicy: { findMany } } },
        { profile: enabled, verification: { lookup } },
      );
      return { findById, findMany, lookup, read: () => run(() => service.listPolicies(ASSET_ID)) };
    }

    // Record consecutive terms through the normal write path. Simulation receipts
    // do not create coverage and must never serve as verification evidence.
    async function recordedHistory(issuance?: OfflinePolicyIssuanceSource) {
      const findById = jest.fn().mockResolvedValue(owner);
      const findMany = jest.fn();
      const evidence = new Map<string, unknown>();
      const lookup = jest.fn(function (
        this: { evidence: typeof evidence },
        request: Parameters<PolicyVerificationAdapter['lookup']>[0],
      ): unknown {
        return this.evidence.get(request.id);
      });
      const verification = { lookup, evidence };
      const newSale = { simulate: jest.fn(), lookup: jest.fn() };
      const renewal = { simulate: jest.fn(), lookup: jest.fn() };
      const h = harness(
        { findById, client: { insurancePolicy: { findMany } } },
        { profile: enabled, verification, issuance, newSale, renewal },
      );
      const initial = {
        ...terms,
        validFrom: '2027-03-01T00:00:00.000Z',
        validTo: '2028-03-01T00:00:00.000Z',
      };
      const next = {
        ...terms,
        policyNumber: 'POL-2',
        validFrom: initial.validTo,
        validTo: '2029-03-01T00:00:00.000Z',
      };
      jest.setSystemTime(new Date(initial.validFrom));
      const first = await run(() =>
        h.service.recordPolicy(ASSET_ID, { ...initial, premiumMinor: '9007199254740993' }),
      );
      jest.setSystemTime(new Date('2028-02-28T12:00:00.000Z'));
      const second = await run(() =>
        h.service.recordPolicy(ASSET_ID, { ...next, premiumMinor: '9007199254740994' }),
      );
      findMany.mockImplementation(async () =>
        h.createPolicy.mock.calls.map(([{ data }]) => ({ ...data, deletedAt: null })).reverse(),
      );
      const issued = { ...scope, ...initial, id: first.id };
      const renewed = { ...scope, ...next, id: second.id };
      evidence.set(issued.id, issued);
      evidence.set(renewed.id, renewed);
      return {
        h,
        issued,
        renewed,
        verification,
        lookup,
        newSale,
        renewal,
        findById,
        findMany,
        read: () => run(() => h.service.listPolicies(ASSET_ID)),
      };
    }

    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.restoreAllMocks();
      jest.useRealTimers();
    });

    it('binds only the local lookup for issued and renewed terms without changing coverage', async () => {
      const { h, read, issued, renewed, verification, lookup, newSale, renewal, findMany } =
        await recordedHistory();
      verification.lookup = jest.fn();
      const history = await read();
      expect(findMany).toHaveBeenCalledWith({
        where: { assetId: ASSET_ID, organizationId: DEH1, deletedAt: null },
        orderBy: { validTo: 'desc' },
      });
      expect(lookup.mock.calls).toStrictEqual([
        [{ ...scope, id: renewed.id }],
        [{ ...scope, id: issued.id }],
      ]);
      for (const [request] of lookup.mock.calls) expect(Object.isFrozen(request)).toBe(true);
      expect(history).toMatchObject([
        {
          id: renewed.id,
          verification: match,
          premiumMinor: '9007199254740994',
          renewalEligible: false,
          renewalUnavailableReason: 'NOT_STARTED',
        },
        {
          id: issued.id,
          verification: match,
          premiumMinor: '9007199254740993',
          renewalEligible: false,
          renewalUnavailableReason: 'OVERLAP',
          renewalBlockingPolicyIds: [renewed.id],
        },
      ]);
      for (const provider of [newSale, renewal]) {
        expect(provider.simulate).not.toHaveBeenCalled();
        expect(provider.lookup).not.toHaveBeenCalled();
      }
      expect(h.createPolicy).toHaveBeenCalledTimes(2);
      expect(h.appended).toHaveLength(2);
      expect(h.enqueued).toHaveLength(2);
    });

    it('reports only mismatched field names for the renewal and keeps the original match', async () => {
      const { read, renewed, verification } = await recordedHistory();
      verification.evidence.set(renewed.id, {
        ...renewed,
        policyNumber: 'private-marker',
        validTo: '2029-03-02T00:00:00.000Z',
      });
      const history = await read();
      expect(history.map((policy) => policy.verification)).toStrictEqual([
        { ...match, result: 'MISMATCH', mismatchedFields: ['policyNumber', 'validTo'] },
        match,
      ]);
      expect(JSON.stringify(history)).not.toContain('private-marker');
    });

    it('rechecks both periods at the renewal boundary without reusing earlier matches', async () => {
      const { read, issued, renewed, verification, lookup } = await recordedHistory();
      expect((await read()).map((policy) => policy.verification)).toStrictEqual([match, match]);
      jest.setSystemTime(new Date(renewed.validFrom));
      verification.evidence.set(issued.id, { ...issued, validFrom: '2027-03-02T00:00:00.000Z' });
      verification.evidence.delete(renewed.id);
      expect(await read()).toMatchObject([
        { id: renewed.id, renewalUnavailableReason: 'TOO_EARLY', verification: unavailable },
        {
          id: issued.id,
          renewalUnavailableReason: 'EXPIRED',
          verification: { ...match, result: 'MISMATCH', mismatchedFields: ['validFrom'] },
        },
      ]);
      expect(lookup).toHaveBeenCalledTimes(4);
    });

    it('rejects cross-policy and foreign-tenant evidence even if terms match', async () => {
      const { read, issued, renewed, verification } = await recordedHistory();
      verification.evidence.set(issued.id, { ...issued, id: renewed.id });
      verification.evidence.set(renewed.id, { ...renewed, organizationId: 'ORG-B' });
      expect((await read()).map((policy) => policy.verification)).toStrictEqual([
        unavailable,
        unavailable,
      ]);
    });

    it('times out a renewal independently of the issued term', async () => {
      const { read, renewed, verification } = await recordedHistory();
      verification.evidence.set(renewed.id, new Promise<never>(() => {}));
      const pending = read();
      await jest.advanceTimersByTimeAsync(timeoutMs);
      expect((await pending).map((policy) => policy.verification)).toStrictEqual([
        unavailable,
        match,
      ]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each(['evidence parsing', 'period comparison'] as const)(
      'withholds a dossier comparison that expires during %s and retries in scope',
      async (stage) => {
        const validTo = new Date(row.validTo);
        const { read, lookup } = dossier([{ ...row, validTo }]);
        const key = { ...scope, id: row.id };
        const evidence = { ...key, ...terms, validFrom: POLICY.validFrom, validTo: POLICY.validTo };
        // Advance only the monotonic clock while synchronous validation holds the event loop.
        const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
        if (stage === 'evidence parsing') {
          lookup.mockReturnValueOnce({
            ...evidence,
            get validTo(): string {
              clock.mockReturnValue(timeoutMs);
              return evidence.validTo;
            },
          });
        } else {
          const end = validTo.getTime();
          jest.spyOn(validTo, 'getTime').mockImplementationOnce(() => {
            clock.mockReturnValue(timeoutMs + 1);
            return end;
          });
          lookup.mockReturnValueOnce({ ...evidence, validTo: new Date(end + 1).toISOString() });
        }
        lookup.mockReturnValueOnce(evidence);

        expect((await read()).map((policy) => policy.verification)).toStrictEqual([unavailable]);
        expect(jest.getTimerCount()).toBe(0);
        expect((await read()).map((policy) => policy.verification)).toStrictEqual([match]);
        expect(lookup.mock.calls).toStrictEqual([[key], [key]]);
        expect(jest.getTimerCount()).toBe(0);
      },
    );

    it.each([
      ['premiumMinor', 9007199254740995n],
      ['insuredValueMinor', 0n],
    ] as const)(
      'withholds only the renewal repriced via %s during verification until a fresh owner read',
      async (field, amount) => {
        const issuance: jest.Mocked<OfflinePolicyIssuanceSource> = { lookupPolicy: jest.fn() };
        const { h, issued, renewed, verification, lookup, findMany, read } =
          await recordedHistory(issuance);
        jest.setSystemTime(new Date('2029-02-27T12:00:00.000Z'));
        issuance.lookupPolicy.mockImplementation(async ({ policyId }) => {
          const policy = policyId === renewed.id ? renewed : issued;
          const binding = {
            organizationId: DEH1,
            issuanceId: policy === renewed ? 'renewal-receipt' : 'sale-receipt',
            beneficiaryUserId: 'USR-BUYER',
            kind: policy === renewed ? 'RENEWAL' : 'NEW_SALE',
            issuedAt: policy.validFrom,
            revokedAt: null,
          };
          return {
            owner: scope,
            record: { ...scope, ...binding, policyId: policy.id },
            response: { ...binding, verified: true, simulated: false, status: 'ISSUED' },
          };
        });
        verification.evidence.set(
          renewed.id,
          new Promise((resolve) => setTimeout(() => resolve(renewed), timeoutMs - 1)),
        );
        const pending = read();
        await jest.advanceTimersByTimeAsync(0);
        expect(lookup).toHaveBeenCalledWith({ ...scope, id: renewed.id });
        expect(issuance.lookupPolicy).toHaveBeenCalledWith({ ...scope, policyId: renewed.id });
        expect(findMany).toHaveBeenCalledTimes(1);

        const [original, renewal] = h.createPolicy.mock.calls.map(([{ data }]) => ({
          ...data,
          deletedAt: null,
        }));
        const repriced = { ...renewal, [field]: amount };
        findMany
          .mockResolvedValueOnce([original, repriced])
          .mockResolvedValue([repriced, original]);
        await jest.advanceTimersByTimeAsync(timeoutMs - 1);
        const [stale, previous] = await pending;
        expect(stale).toMatchObject({
          id: renewed.id,
          premiumMinor: '9007199254740994',
          insuredValueMinor: null,
          renewalEligible: false,
        });
        expect(stale).not.toHaveProperty('verification');
        expect(stale).not.toHaveProperty('issuance');
        expect(stale).not.toHaveProperty('renewalOpensAt');
        expect(stale).not.toHaveProperty('renewalUnavailableReason');
        expect(stale).not.toHaveProperty('renewalBlockingPolicyIds');
        expect(previous).toMatchObject({
          id: issued.id,
          premiumMinor: '9007199254740993',
          verification: match,
          issuance: { policyId: issued.id, status: 'ISSUED' },
          renewalEligible: false,
          renewalUnavailableReason: 'EXPIRED',
        });

        verification.evidence.set(renewed.id, renewed);
        const [fresh, unchanged] = await read();
        expect(fresh).toMatchObject({
          id: renewed.id,
          [field]: amount.toString(),
          verification: match,
          issuance: { policyId: renewed.id, status: 'ISSUED' },
          renewalEligible: true,
        });
        expect(unchanged).toStrictEqual(previous);
        expect(lookup).toHaveBeenCalledTimes(4);
        expect(issuance.lookupPolicy).toHaveBeenCalledTimes(4);
        expect(jest.getTimerCount()).toBe(0);
      },
    );

    it.each([
      ['overlapping', '2029-03-01T00:00:00.000Z', false],
      ['overlapping by one millisecond', '2030-02-28T23:59:59.999Z', false],
      ['adjacent', '2030-03-01T00:00:00.000Z', true],
    ] as const)(
      'rechecks renewal eligibility when %s coverage is recorded during verification',
      async (_relation, validFrom, eligible) => {
        const { h, read, renewed, issued, verification, lookup, findMany } =
          await recordedHistory();
        jest.setSystemTime(new Date('2029-02-27T12:00:00.000Z'));
        let finish!: () => void;
        verification.evidence.set(
          renewed.id,
          new Promise((resolve) => {
            finish = () => resolve(renewed);
          }),
        );
        const pending = read();
        await jest.advanceTimersByTimeAsync(0);
        expect(lookup).toHaveBeenCalledWith({ ...scope, id: renewed.id });
        expect(findMany).toHaveBeenCalledTimes(1);

        const next = await run(() =>
          h.service.recordPolicy(ASSET_ID, {
            ...terms,
            policyNumber: 'POL-3',
            validFrom,
            validTo: '2031-03-01T00:00:00.000Z',
            premiumMinor: '9007199254740995',
          }),
        );
        expect(h.createPolicy.mock.calls.at(-1)?.[0].data).toMatchObject({ ...scope, id: next.id });
        finish();
        const history = await pending;
        expect(findMany).toHaveBeenLastCalledWith({
          where: { assetId: ASSET_ID, organizationId: DEH1, deletedAt: null },
          select: {
            id: true,
            insurerName: true,
            policyNumber: true,
            organizationId: true,
            assetId: true,
            deletedAt: true,
            ownershipGeneration: true,
            coverage: true,
            status: true,
            validFrom: true,
            validTo: true,
            premiumMinor: true,
            insuredValueMinor: true,
          },
        });
        expect(history).toMatchObject([
          {
            id: renewed.id,
            verification: match,
            premiumMinor: '9007199254740994',
            renewalEligible: eligible,
          },
          { id: issued.id, verification: match, premiumMinor: '9007199254740993' },
        ]);
        expect(history[0]).not.toHaveProperty('renewalBlockingPolicyIds');
        expect(history[0]).not.toHaveProperty('renewalUnavailableReason');
        if (!eligible) expect(history[0]).not.toHaveProperty('renewalOpensAt');
        expect(lookup).toHaveBeenCalledTimes(2);

        const fresh = await read();
        expect(fresh).toMatchObject([
          { id: next.id, verification: unavailable, premiumMinor: '9007199254740995' },
          { id: renewed.id, verification: match, renewalEligible: eligible },
          { id: issued.id, verification: match },
        ]);
        if (eligible) {
          expect(fresh[1]).not.toHaveProperty('renewalBlockingPolicyIds');
        } else {
          expect(fresh[1]).toMatchObject({
            renewalUnavailableReason: 'OVERLAP',
            renewalBlockingPolicyIds: [next.id],
          });
        }
        expect(jest.getTimerCount()).toBe(0);
      },
    );

    it('drops the old blocker link when coverage is cancelled during verification', async () => {
      const { h, read, findMany } = await recordedHistory();
      const [source, blocker] = h.createPolicy.mock.calls.map(([{ data }]) => ({
        ...data,
        deletedAt: null,
      }));
      findMany
        .mockResolvedValueOnce([blocker, source])
        .mockResolvedValueOnce([source, { ...blocker, status: 'CANCELLED' }]);
      const history = await read();
      for (const policy of history) {
        expect(policy.renewalEligible).toBe(false);
        expect(policy).not.toHaveProperty('renewalUnavailableReason');
        expect(policy).not.toHaveProperty('renewalBlockingPolicyIds');
      }
    });

    it.each([
      { organizationId: 'ORG-B' },
      { assetId: 'AST-OTHER' },
      { deletedAt: new Date('2028-02-28T12:00:00.000Z') },
    ])('rejects an out-of-scope row on the coverage refresh %#', async (invalid) => {
      const { read, findMany, lookup } = dossier();
      const pending = read();
      await jest.advanceTimersByTimeAsync(0);
      findMany.mockResolvedValue([row, { ...row, id: 'INS-OTHER', ...invalid }]);
      const denied = expect(pending).rejects.toMatchObject({ status: 404 });
      await jest.advanceTimersByTimeAsync(timeoutMs - 1);
      await denied;
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('withholds both terms if ownership changes and returns while the renewal is checked', async () => {
      const { read, renewed, verification, findById, lookup } = await recordedHistory();
      let finish!: () => void;
      verification.evidence.set(
        renewed.id,
        new Promise((resolve) => {
          finish = () => resolve(renewed);
        }),
      );
      const denied = expect(read()).rejects.toMatchObject({ status: 404 });
      await jest.advanceTimersByTimeAsync(0);
      expect(lookup).toHaveBeenCalledTimes(2);
      findById.mockResolvedValue({ ...owner, ownershipGeneration: owner.ownershipGeneration + 2 });
      finish();
      await denied;
      expect(jest.getTimerCount()).toBe(0);
    });

    it('rejects the wrong active tenant before fetching recorded terms or evidence', async () => {
      const lookupPolicy = jest.fn();
      const { h, findMany, lookup } = await recordedHistory({ lookupPolicy });
      const foreign = context({ organizationId: 'ORG-B', organizationIds: [DEH1, 'ORG-B'] });
      await expect(
        runWithContext(foreign, () => h.service.listPolicies(ASSET_ID)),
      ).rejects.toMatchObject({
        status: 404,
      });
      expect(findMany).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
      expect(lookupPolicy).not.toHaveBeenCalled();
    });

    it('rejects a misconfigured local verifier when insurance is enabled', () => {
      expect(() =>
        harness({}, { profile: enabled, verification: {} as PolicyVerificationAdapter }),
      ).toThrow(RastaError);
    });

    it('keeps a match alongside stalled and rejected checks in dossier order', async () => {
      const stalled = { ...row, id: 'INS-STALL' };
      const eligible = [stalled, row, { ...row, id: 'INS-REJECT' }];
      const rows = [{ ...row, id: 'INS-HISTORY', ownershipGeneration: 0 }, ...eligible];
      const { read, lookup, findById } = dossier(rows);
      let finish!: (reply: unknown) => void;
      lookup
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        )
        .mockImplementationOnce(delayedMatch)
        .mockImplementationOnce(async () => {
          throw new Error('private-marker');
        });
      const pending = read();
      await jest.advanceTimersByTimeAsync(0);
      expect(lookup.mock.calls).toStrictEqual(eligible.map(({ id }) => [{ ...scope, id }]));
      await jest.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(findById).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(findById).toHaveBeenCalledTimes(2);
      const result = await pending;
      finish({ ...scope, id: stalled.id, ...terms });
      await jest.advanceTimersByTimeAsync(0);
      expect(result.map(({ id }) => id)).toEqual(rows.map(({ id }) => id));
      expect(result.map(({ verification }) => verification)).toStrictEqual([
        undefined,
        unavailable,
        { ...match, scope: 'IDENTITY_ONLY' },
        unavailable,
      ]);
      expect(result[2]).toMatchObject({ status: 'CANCELLED', premiumMinor: '9007199254740993' });
      expect(JSON.stringify(result)).not.toContain('private-marker');
      expect(jest.getTimerCount()).toBe(0);
    });

    it('rejects an invalid ownership generation before consulting fixtures', async () => {
      const { read, findById, lookup } = dossier();
      findById.mockResolvedValue({ ...owner, ownershipGeneration: -1 });
      await expect(read()).rejects.toMatchObject({ status: 404 });
      expect(lookup).not.toHaveBeenCalled();
    });

    it('keeps only policy history if the asset is retired during the check', async () => {
      const { read, findById } = dossier();
      const pending = read();
      await jest.advanceTimersByTimeAsync(0);
      findById.mockResolvedValue({ ...owner, status: 'DECOMMISSIONED' });
      await jest.advanceTimersByTimeAsync(timeoutMs - 1);
      const [history] = await pending;
      expect(history).toMatchObject({ id: row.id, renewalEligible: false });
      expect(history).not.toHaveProperty('verification');
      expect(history).not.toHaveProperty('renewalUnavailableReason');
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([
      null,
      { ...owner, organizationId: 'ORG-B' },
      { ...owner, ownershipGeneration: owner.ownershipGeneration + 2 },
    ])('withholds the entire dossier after transfer or return %#', async (changed) => {
      const { read, findById, lookup } = dossier();
      const pending = read();
      await jest.advanceTimersByTimeAsync(0);
      expect(lookup).toHaveBeenCalledTimes(1);
      findById.mockResolvedValue(changed);
      const denied = expect(pending).rejects.toMatchObject({ status: 404 });
      await jest.advanceTimersByTimeAsync(timeoutMs - 1);
      await denied;
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it('refuses disabled policy reads and writes before looking up an asset', async () => {
    const findById = jest.fn();
    const lookup = jest.fn();
    const h = harness({ findById }, { ...disabled, verification: { lookup } });
    await expect(run(() => h.service.listPolicies(ASSET_ID))).rejects.toThrow(RastaError);
    await expect(run(() => h.service.recordPolicy(ASSET_ID, POLICY))).rejects.toThrow(RastaError);
    expect(findById).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(h.enqueued).toEqual([]);
    expect(h.appended).toEqual([]);
  });

  it('leaves disabled policy backlog untouched while warning each inspection owner', async () => {
    const policyQueries = {
      findPoliciesExpiringWithin: jest.fn(),
      claimLapsedPolicies: jest.fn(),
      findLapsedPoliciesWithInvalidAmount: jest.fn(),
    };
    const owners = ['ORG_A', 'ORG_B'];
    const h = harness(
      {
        ...policyQueries,
        findInspectionsExpiringWithin: async () =>
          owners.map((organizationId, index) => ({
            id: 'INSP_' + index,
            assetId: 'AST_' + index,
            organizationId,
            validTo: new Date(Date.now() + 10 * day),
          })),
      },
      disabled,
    );

    h.queryRaw.mockResolvedValue([{ result: 'PASSED', validTo: new Date(Date.now() + 10 * day) }]);
    await expect(h.service.runExpirySweep()).resolves.toEqual({ warned: 2, expired: 0, held: 0 });
    for (const query of Object.values(policyQueries)) expect(query).not.toHaveBeenCalled();
    expect(h.enqueued).toMatchObject(
      owners.map((organizationId, index) => ({
        organizationId,
        eventName: INSURANCE_EVENTS.INSPECTION_EXPIRING,
        payload: { organizationId, inspectionId: 'INSP_' + index, assetId: 'AST_' + index },
      })),
    );
    expect(h.appended).toEqual([]);
  });

  describe('recording under an idempotency fence (EXP-002 slice 6)', () => {
    /** A fence that notes the order of its calls relative to the writes. */
    function fence(order: string[]) {
      return {
        hold: jest.fn(async () => {
          order.push('hold');
        }),
        complete: jest.fn(async (_tx: unknown, result: unknown) => {
          order.push('complete');
          return result;
        }),
      } as never;
    }

    it.each<[string, (h: Harness, f: never) => Promise<unknown>]>([
      ['a policy', (h: Harness, f: never) => h.service.recordPolicy(ASSET_ID, POLICY, f)],
      [
        'an inspection',
        (h: Harness, f: never) => h.service.recordInspection(ASSET_ID, INSPECTION, f),
      ],
    ])('holds the claim before writing %s and completes it last', async (_what, record) => {
      const order: string[] = [];
      const h = harness({
        lockAsset: jest.fn(async () => {
          order.push('lock');
          return { status: 'ACTIVE', ownershipGeneration: 2 };
        }),
      });
      const original = h.enqueued.push.bind(h.enqueued);
      h.enqueued.push = (...items) => {
        order.push('event');
        return original(...items);
      };

      const view = await run(() => record(h, fence(order)));

      expect(order[0]).toBe('hold');
      expect(order[order.length - 1]).toBe('complete');
      expect(order).toContain('event');
      expect(view).toMatchObject({ id: expect.any(String) });
    });

    it.each<[string, (h: Harness) => Promise<unknown>]>([
      ['a policy', (h: Harness) => h.service.recordPolicy(ASSET_ID, POLICY)],
      ['an inspection', (h: Harness) => h.service.recordInspection(ASSET_ID, INSPECTION)],
    ])('still records %s without a fence (internal callers)', async (_what, record) => {
      const h = harness();
      await expect(run(() => record(h))).resolves.toMatchObject({ id: expect.any(String) });
      expect(h.enqueued).toHaveLength(1);
    });
  });

  describe('recording a policy', () => {
    function policyReplay(dto: CreatePolicyDto, h = harness()) {
      const key = 'policy-submission-1';
      const store = new IdempotencyStore({} as never, {
        ASSET_IDEMPOTENCY_TTL_HOURS: 24,
        ASSET_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 60,
      });
      const claim = jest
        .spyOn(store, 'claim')
        .mockResolvedValueOnce({ kind: 'PROCEED', token: 'test-claim' });
      const save = jest.spyOn(store, 'storeResponse').mockResolvedValue(undefined);
      const release = jest.spyOn(store, 'release').mockResolvedValue(undefined);
      const checkRecordAccess = jest.spyOn(h.service, 'checkRecordAccess');
      const controller = new AssetController({} as AssetService, h.service, {} as never, store);
      const send = (asset = ASSET_ID, submission = key, organizationId = DEH1) =>
        runWithContext(context({ organizationId }), () =>
          controller.recordPolicy(asset, dto, submission, 'Bearer ' + BEARER),
        );
      const boundReplay = (body: unknown) => ({
        kind: 'REPLAY' as const,
        status: 201,
        body,
        binding: runWithContext(context(), () =>
          responseBinding(RECORD_POLICY_ENDPOINT, key, { assetId: ASSET_ID, ...dto }, body),
        ),
      });
      return { h, key, claim, save, release, checkRecordAccess, send, store, boundReplay };
    }

    describe('province insurance routes', () => {
      const quotePath = '/v1/assets/' + ASSET_ID + '/insurance-quotes';
      const path = '/v1/assets/' + ASSET_ID + '/insurance-policies';
      const dto = { ...POLICY, premiumMinor: '9007199254740993' };
      const asset = {
        id: ASSET_ID,
        organizationId: DEH1,
        ownershipGeneration: 2,
        deletedAt: null as Date | null,
      };
      const policy = {
        ...dto,
        id: 'POL_1',
        documentId: null as string | null,
        assetId: ASSET_ID,
        organizationId: DEH1,
        ownershipGeneration: asset.ownershipGeneration,
        deletedAt: null as Date | null,
        status: 'ACTIVE',
        premiumMinor: BigInt(dto.premiumMinor),
        insuredValueMinor: null,
        validFrom: new Date(dto.validFrom),
        validTo: new Date(dto.validTo),
      };
      const ref = {
        organizationId: DEH1,
        assetId: ASSET_ID,
        deletedAt: null as Date | null,
        kind: 'INSURANCE_POLICY',
        documentId: 'DOC_POLICY',
      };
      const checkId = 'c60497c9-57c5-45eb-8e38-b20496d66a36';
      const documentCheck = createHmac('sha256', BEARER)
        .update(
          JSON.stringify(['rasta:insurance-document:v1', DEH1, ASSET_ID, checkId, ref.documentId]),
        )
        .digest('base64url');
      const digest = (fields: readonly unknown[]): string =>
        createHmac('sha256', BEARER).update(JSON.stringify(fields)).digest('base64url');
      const verificationCheck = digest([
        'rasta:insurance-verification:v1',
        checkId,
        digest([
          'rasta:insurance-policy:v1',
          DEH1,
          ASSET_ID,
          policy.id,
          policy.status,
          policy.policyNumber,
          policy.insurerName,
          policy.coverage,
          policy.validFrom.toISOString(),
          policy.validTo.toISOString(),
          dto.premiumMinor,
          null,
        ]),
      ]);
      let app: INestApplication;

      async function start(
        profile: string | undefined,
        organizationId = DEH1,
        roles = ['FLEET_MANAGER'],
      ) {
        const findFirst = jest.fn(async () => ({
          organizationId,
          status: 'ACTIVE',
          ownershipGeneration: asset.ownershipGeneration,
        }));
        const findById = jest.fn(async () => ({ ...asset, organizationId }));
        const findMany = jest.fn(async () => [policy]);
        const findRefs = jest.fn(async () => [ref]);
        const h = harness(
          {
            findById,
            client: {
              asset: { findFirst },
              assetDocumentRef: { findMany: findRefs },
              insurancePolicy: {
                findMany,
                findFirst: jest.fn(async (): Promise<unknown> => ({
                  ...h.createPolicy.mock.calls.at(-1)?.[0].data,
                  deletedAt: null,
                })),
              },
            },
          },
          { profile },
        );
        const replay = policyReplay(dto, h);
        const moduleRef = await Test.createTestingModule({
          controllers: [AssetController],
          providers: [
            { provide: AssetService, useValue: {} },
            { provide: InsuranceService, useValue: h.service },
            { provide: ClaimService, useValue: h.claims },
            { provide: IdempotencyStore, useValue: replay.store },
          ],
        }).compile();
        app = moduleRef.createNestApplication();
        app.enableVersioning({ type: VersioningType.URI });
        app.use((_req: unknown, _res: unknown, next: () => void) =>
          runWithContext(context({ roles }), next),
        );
        app.useGlobalGuards(new RolesGuard(new Reflector()));
        app.useGlobalFilters(
          new AllExceptionsFilter({
            error: jest.fn(),
            warn: jest.fn(),
            info: jest.fn(),
            debug: jest.fn(),
          } as never),
        );
        await app.init();
        const http = request(app.getHttpServer());
        const post = (token = BEARER) =>
          http
            .post(path)
            .set('Authorization', 'Bearer ' + token)
            .set('Idempotency-Key', replay.key)
            .send(dto);
        const check = (token = BEARER) =>
          http
            .get(path)
            .set('Authorization', 'Bearer ' + token)
            .query({ checkId, documentCheck });
        return { ...replay, findFirst, findById, findMany, findRefs, http, post, check };
      }

      afterEach(async () => {
        await app.close();
      });

      it.each([undefined, '', 'invalid', '{"provinceId":"sample","modules":["parts"]}'])(
        'blocks reads, writes and replay before asset or claim lookup for profile %#',
        async (profile) => {
          const { http, post, h, key, claim, checkRecordAccess, findFirst, findById, findMany } =
            await start(profile);
          claim.mockReset().mockResolvedValue({ kind: 'REPLAY', status: 201, body: dto });
          for (const response of [
            await http.get(quotePath).expect(403),
            await http.get(path).expect(403),
            await post().expect(403),
          ]) {
            expect(response.text).not.toContain(dto.premiumMinor);
          }
          await http.post(path).send(dto).expect(403);
          const claims = '/v1/assets/' + ASSET_ID + '/insurance-claims';
          const detail = claims + '/CLM_1';
          await http.get(claims).expect(403);
          await http.get(detail).expect(403);
          await http
            .post(claims)
            .send({
              policyId: 'INS_01J0000000000000000000000A',
              incidentAt: '2026-01-02T00:00:00.000Z',
              description: 'برخورد با مانع در جاده روستایی',
            })
            .expect(403);
          await http
            .post(detail + '/documents')
            .send({ documentId: 'DOC_01J0000000000000000000000A' })
            .expect(403);
          await http
            .post(detail + '/review')
            .send({})
            .expect(403);
          await http
            .post(detail + '/decision')
            .send({ decision: 'APPROVED' })
            .expect(403);
          await http
            .post(detail + '/settlement')
            .send({})
            .expect(403);
          await expect(run(() => h.service.recordPolicy(ASSET_ID, dto))).rejects.toMatchObject({
            code: 'FORBIDDEN',
          });
          await expect(
            h.service.signPolicyReceipt(ASSET_ID, key, dto, dto, BEARER),
          ).rejects.toThrow(RastaError.forbidden('Insurance unavailable'));
          for (const lookup of [
            findFirst,
            findById,
            findMany,
            claim,
            checkRecordAccess,
            h.transaction,
          ])
            expect(lookup).not.toHaveBeenCalled();
          expect(h.enqueued).toHaveLength(0);
          expect(h.appended).toHaveLength(0);
        },
      );

      it('lists scoped premiums and records only once across a replay when enabled', async () => {
        const { http, post, h, key, claim, save, checkRecordAccess, findMany } =
          await start(enabled);
        await http.get(quotePath).expect(200);
        const list = await http.get(path).expect(200);
        expect(list.body).toMatchObject([{ premiumMinor: dto.premiumMinor }]);
        expect(findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { assetId: ASSET_ID, organizationId: DEH1, deletedAt: null },
          }),
        );
        await http.post(path).set('Idempotency-Key', key).send(dto).expect(401);
        expect(claim).not.toHaveBeenCalled();
        const first = await post().expect(201);
        const initial = scopedPolicyReceiptSchema(DEH1, ASSET_ID, key, BEARER).parse(first.body);
        const { receiptProof, ...view } = initial;
        const stored = save.mock.calls[0]![5] as object;
        expect(stored).toEqual({ ...view, recordedAt: expect.any(String) });
        claim.mockResolvedValue({
          kind: 'REPLAY',
          status: 201,
          body: stored,
          binding: save.mock.calls[0]![6]!,
        });
        const refreshed = 'synthetic-refreshed';
        const retry = await post(refreshed).expect(201);
        const schema = scopedPolicyReceiptSchema(DEH1, ASSET_ID, key, refreshed);
        expect(schema.safeParse(first.body).success).toBe(false);
        const replay = schema.parse(retry.body);
        expect(replay.receiptProof).not.toBe(receiptProof);
        expect(replay).toMatchObject(view);
        const altered = { ...stored, premiumMinor: '9007199254740992' };
        expect(schema.safeParse({ ...replay, premiumMinor: altered.premiumMinor }).success).toBe(
          false,
        );
        claim.mockResolvedValue({
          kind: 'REPLAY',
          status: 201,
          body: altered,
          binding: save.mock.calls[0]![6]!,
        });
        const refused = await post(refreshed).expect(503);
        expect(refused.text).not.toMatch(/900719925474099|synthetic|receiptProof/);
        claim.mockResolvedValue({
          kind: 'REPLAY',
          status: 201,
          body: view,
          binding: save.mock.calls[0]![6]!,
        });
        const legacy = await post(refreshed).expect(503);
        expect(legacy.text).not.toMatch(/900719925474099|synthetic|receiptProof|recordedAt/);
        expect(save).toHaveBeenCalledTimes(1);
        expect(checkRecordAccess).toHaveBeenCalledWith(ASSET_ID);
        expect(h.createPolicy).toHaveBeenCalledTimes(1);
        expect(h.enqueued).toHaveLength(1);
        expect(h.appended).toHaveLength(1);
      });

      it('rejects unauthorized writes before claiming a key even when enabled', async () => {
        const { post, claim, findById } = await start(enabled, DEH1, ['DRIVER']);
        await post().expect(403);
        expect(claim).not.toHaveBeenCalled();
        expect(findById).not.toHaveBeenCalled();
      });

      it('does not disclose another tenant’s premiums when enabled', async () => {
        const { http, findMany } = await start(enabled, 'ORG_OTHER');
        await http.get(path).expect(404);
        expect(findMany).not.toHaveBeenCalled();
      });

      it.each([{ id: 'AST_OTHER' }, { deletedAt: new Date() }])(
        'refuses a substituted or deleted asset before listing policies %#',
        async (override) => {
          const { http, findById, findMany } = await start(enabled);
          findById.mockResolvedValueOnce({ ...asset, ...override });
          await http.get(path).expect(404);
          expect(findMany).not.toHaveBeenCalled();
        },
      );

      it.each([
        { organizationId: 'ORG_OTHER' },
        { assetId: 'AST_OTHER' },
        { deletedAt: new Date() },
      ])('rejects the entire policy list before projecting a mixed result %#', async (override) => {
        const { http, findMany } = await start(enabled);
        const first = { ...policy, validFrom: new Date(policy.validFrom) };
        const projectDate = jest.spyOn(first.validFrom, 'toISOString');
        const other = {
          ...policy,
          ...override,
          id: 'POL_OTHER',
          policyNumber: 'SAMPLE-PRIVATE',
          premiumMinor: 12345678901234567n,
        };
        findMany.mockResolvedValueOnce([first, other]);
        const response = await http.get(path).expect(404);
        expect(projectDate).not.toHaveBeenCalled();
        expect(response.text).not.toContain(other.policyNumber);
        expect(response.text).not.toContain(other.premiumMinor.toString());
        expect(response.text).not.toContain(dto.premiumMinor);
      });

      it('rejects a negative stored premium without disclosing policy details', async () => {
        const { http, findMany } = await start(enabled);
        findMany.mockResolvedValueOnce([{ ...policy, premiumMinor: -1n }]);
        const response = await http.get(path).expect(500);
        expect(response.text).not.toContain(policy.policyNumber);
      });

      it.each([
        ['DOC_POLICY', 'LINKED'],
        [null, 'ABSENT'],
        ['DOC_OTHER', 'DIFFERENT'],
      ] as const)(
        'compares the selected dossier document with %s without writing or exposing references',
        async (documentId, result) => {
          const { h, check, findMany, findRefs, claim, http } = await start(enabled);
          findMany.mockResolvedValue([{ ...policy, documentId }]);
          h.findDocument.mockResolvedValue(registered);
          const plain = await http.get(path).expect(200);
          expect(plain.body[0]).not.toHaveProperty('documentLink');
          expect(findRefs).not.toHaveBeenCalled();
          const response = await check().expect(200);
          expect(findRefs).toHaveBeenCalledWith(
            expect.objectContaining({
              where: { organizationId: DEH1, assetId: ASSET_ID, deletedAt: null },
            }),
          );
          expect(h.findDocument).toHaveBeenCalledWith(ref.documentId, DEH1);
          expect(response.body[0]).toEqual({
            ...plain.body[0],
            documentLink: { checkId, policyId: policy.id, result },
          });
          expect(response.headers['cache-control']).toContain('no-store');
          expect(response.text).not.toMatch(/DOC_POLICY|DOC_OTHER|documentId|synthetic-current/);
          expect(response.text).not.toContain(documentCheck);
          expect(claim).not.toHaveBeenCalled();
          expect(h.createPolicy).not.toHaveBeenCalled();
        },
      );

      it.each([
        ['DOC_POLICY', 'DOC_OTHER', 'DIFFERENT'],
        ['DOC_POLICY', null, 'ABSENT'],
        [null, 'DOC_POLICY', 'LINKED'],
        ['DOC_OTHER', 'DOC_POLICY', 'LINKED'],
      ] as const)(
        'withholds a policy link changed from %s to %s during document verification until a fresh read',
        async (before, after, result) => {
          const { h, check, findMany, claim } = await start(enabled);
          const previous = {
            ...policy,
            id: 'POL_PREVIOUS',
            policyNumber: 'POL-0',
            validFrom: new Date(policy.validFrom.getTime() - day),
            validTo: policy.validFrom,
            documentId: 'DOC_PREVIOUS',
          };
          findMany.mockResolvedValue([{ ...policy, documentId: before }, previous]);
          h.findDocument
            .mockImplementationOnce(async () => {
              // The coverage reread has no ordering guarantee.
              const updated = { ...policy, documentId: after };
              findMany
                .mockResolvedValueOnce([previous, updated])
                .mockResolvedValue([updated, previous]);
              return registered;
            })
            .mockResolvedValue(registered);

          const pending = await check().expect(200);
          expect(pending.body[0]).not.toHaveProperty('documentLink');
          expect(pending.body[0]).toMatchObject({
            id: policy.id,
            verification: { source: 'FIXTURE', live: 'UNCONFIRMED' },
            issuance: { source: 'OFFLINE', status: 'UNAVAILABLE' },
            premiumMinor: dto.premiumMinor,
          });
          expect(pending.body[1].documentLink).toEqual({
            checkId,
            policyId: previous.id,
            result: 'DIFFERENT',
          });
          expect(findMany).toHaveBeenLastCalledWith({
            where: { organizationId: DEH1, assetId: ASSET_ID, deletedAt: null },
            select: expect.objectContaining({
              id: true,
              documentId: true,
              premiumMinor: true,
              insuredValueMinor: true,
            }),
          });

          const fresh = await check().expect(200);
          expect(fresh.body[0]).toEqual({
            ...pending.body[0],
            documentLink: { checkId, policyId: policy.id, result },
          });
          for (const response of [pending, fresh]) {
            expect(response.text).not.toMatch(/DOC_POLICY|DOC_OTHER|DOC_PREVIOUS|documentId/);
            expect(response.text).not.toContain(documentCheck);
          }
          expect(claim).not.toHaveBeenCalled();
          expect(h.createPolicy).not.toHaveBeenCalled();
        },
      );

      it.each([
        { change: 'removal', refs: [] },
        { change: 'replacement', refs: [{ ...ref, documentId: 'DOC_OTHER' }] },
        { change: 'duplication', refs: [ref, ref] },
        { change: 'reclassification', refs: [{ ...ref, kind: 'OTHER' }] },
        { change: 'soft deletion', refs: [{ ...ref, deletedAt: new Date() }] },
        { change: 'asset change', refs: [{ ...ref, assetId: 'AST_OTHER' }] },
        { change: 'tenant change', refs: [{ ...ref, organizationId: 'ORG_OTHER' }] },
      ])(
        'withholds a dossier link after $change during document verification until restored',
        async ({ refs }) => {
          const { h, check, findMany, findRefs } = await start(enabled);
          findMany.mockResolvedValue([{ ...policy, documentId: ref.documentId }]);
          h.findDocument
            .mockImplementationOnce(async () => {
              findRefs.mockResolvedValueOnce(refs);
              return registered;
            })
            .mockResolvedValue(registered);

          const pending = await check().expect(200);
          expect(pending.body[0]).not.toHaveProperty('documentLink');
          expect(pending.text).not.toMatch(/DOC_POLICY|DOC_OTHER|documentId|ORG_OTHER|AST_OTHER/);
          expect(findRefs).toHaveBeenLastCalledWith(
            expect.objectContaining({
              where: {
                organizationId: DEH1,
                assetId: ASSET_ID,
                deletedAt: null,
                documentId: ref.documentId,
              },
            }),
          );
          const fresh = await check().expect(200);
          expect(fresh.body[0]).toEqual({
            ...pending.body[0],
            documentLink: { checkId, policyId: policy.id, result: 'LINKED' },
          });
        },
      );

      it('withholds linkage for inaccessible, ambiguous or out-of-scope dossier selections', async () => {
        const { h, check, findRefs, http } = await start(enabled);
        for (const refs of [
          [],
          [ref, ref],
          [{ ...ref, kind: 'OTHER' }],
          [{ ...ref, assetId: 'AST_OTHER' }],
          [{ ...ref, organizationId: 'ORG_OTHER' }],
          [{ ...ref, deletedAt: new Date() }],
        ]) {
          findRefs.mockResolvedValueOnce(refs);
          expect((await check().expect(200)).body[0]).not.toHaveProperty('documentLink');
        }
        expect((await check('other-token').expect(200)).body[0]).not.toHaveProperty('documentLink');
        expect(h.findDocument).not.toHaveBeenCalled();
        h.findDocument
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ ...registered, documentClass: 'OTHER' })
          .mockRejectedValueOnce(RastaError.forbidden('denied'));
        for (let attempt = 0; attempt < 3; attempt++) {
          expect((await check().expect(200)).body[0]).not.toHaveProperty('documentLink');
        }
        for (const query of [
          { checkId },
          { documentCheck },
          { checkId: 'not-a-uuid', documentCheck },
          { checkId, documentCheck: 'invalid' },
        ]) {
          await http.get(path).query(query).expect(400);
        }
      });

      it('rejects malformed or mixed verification checks without reading the dossier', async () => {
        const { http, findMany, findById } = await start(enabled);
        for (const query of [
          { verificationChecks: verificationCheck },
          { checkId: 'invalid', verificationChecks: verificationCheck },
          { checkId, verificationChecks: '' },
          { checkId, verificationChecks: 'invalid' },
          { checkId, verificationChecks: verificationCheck + '.' },
          { checkId, verificationChecks: [verificationCheck, documentCheck] },
          { checkId, verificationChecks: [verificationCheck, verificationCheck].join('.') },
          { checkId, verificationChecks: verificationCheck, documentCheck },
          { checkId, verificationChecks: verificationCheck, policyId: policy.id },
          {
            checkId,
            verificationChecks: Array.from({ length: 51 }, (_, index) =>
              String(index).padStart(43, 'a'),
            ).join('.'),
          },
        ]) {
          await http
            .get(path)
            .set('Authorization', 'Bearer ' + BEARER)
            .query(query)
            .expect(400);
        }
        await http.get(path).query({ checkId, verificationChecks: verificationCheck }).expect(401);
        expect(findById).not.toHaveBeenCalled();
        expect(findMany).not.toHaveBeenCalled();
      });

      it('accepts a bounded batch and returns no history for unmatched or replayed selectors', async () => {
        const { http, findRefs } = await start(enabled);
        const checks = Array.from({ length: 49 }, (_, index) => digest([index]));
        const query = { checkId, verificationChecks: [...checks, verificationCheck].join('.') };
        const read = (token: string) => http.get(path).set('Authorization', 'Bearer ' + token);
        const response = await read(BEARER).query(query).expect(200);
        expect(response.body).toMatchObject([{ id: policy.id, premiumMinor: dto.premiumMinor }]);
        await read('other-token').query(query).expect(200, []);
        await read(BEARER)
          .query({ ...query, checkId: randomUUID() })
          .expect(200, []);
        await read(BEARER).query({ checkId, verificationChecks: documentCheck }).expect(200, []);
        expect(findRefs).not.toHaveBeenCalled();
      });

      it('does not resolve dossier selections without comparison access', async () => {
        const { check, findRefs, http } = await start(enabled, DEH1, ['DRIVER']);
        expect((await check().expect(200)).body[0]).not.toHaveProperty('documentLink');
        await http
          .get(path)
          .set('Authorization', 'Bearer ' + BEARER)
          .query({ checkId, verificationChecks: verificationCheck })
          .expect(200, []);
        expect(findRefs).not.toHaveBeenCalled();
      });

      it('withholds the whole read after transfer and return during document resolution', async () => {
        const { h, check, findById } = await start(enabled);
        h.findDocument.mockImplementationOnce(async () => {
          findById.mockResolvedValueOnce({
            ...asset,
            ownershipGeneration: asset.ownershipGeneration + 2,
          });
          return registered;
        });
        const response = await check().expect(404);
        expect(response.text).not.toMatch(/documentLink|DOC_POLICY|9007199254740993/);
      });

      it('shows a transferred policy recorded under an earlier ownership generation', async () => {
        const { check, findMany, findRefs } = await start(enabled);
        findMany.mockResolvedValueOnce([
          { ...policy, ownershipGeneration: 1, documentId: ref.documentId },
        ]);
        const response = await check().expect(200);
        expect(findRefs).not.toHaveBeenCalled();
        expect(response.body[0]).not.toHaveProperty('documentLink');
        expect(response.body).toMatchObject([
          { policyNumber: policy.policyNumber, premiumMinor: dto.premiumMinor },
        ]);
      });
    });

    const unclassified = {
      id: 'DOC_POLICY',
      organizationId: DEH1,
      status: 'REGISTERED',
      ownerResourceType: 'Asset',
      ownerResourceId: ASSET_ID,
    } as ResolvedDocument;
    const registered: ResolvedDocument = {
      ...unclassified,
      documentClass: 'INSURANCE_POLICY',
    };
    const withDocument = createPolicySchema.parse({ ...POLICY, documentId: registered.id });

    it.each<[string, ResolvedDocument | null | RastaError]>([
      ['missing document', null],
      ['wrong document class', { ...registered, documentClass: 'OTHER' }],
      ['missing document class', unclassified],
      ['noncanonical document class', { ...registered, documentClass: 'insurance_policy' }],
      ['foreign document', { ...registered, organizationId: 'ORG_OTHER' }],
      ['unregistered document', { ...registered, status: 'DELETED' }],
      ['document of another asset', { ...registered, ownerResourceId: 'AST_OTHER' }],
      ['mismatched document ID', { ...registered, id: 'DOC_OTHER' }],
      ['lookup outage', RastaError.upstreamUnavailable('document-service')],
      ['lookup timeout', RastaError.upstreamTimeout('document-service', 3000)],
    ])('releases the claim without any policy writes for %s', async (_label, answer) => {
      const { h, send, save, release, key } = policyReplay(withDocument);
      if (answer instanceof RastaError) h.findDocument.mockRejectedValueOnce(answer);
      else h.findDocument.mockResolvedValueOnce(answer);

      await expect(send()).rejects.toMatchObject({
        code: answer instanceof RastaError ? answer.code : 'NOT_FOUND',
      });
      expect(h.findDocument).toHaveBeenCalledWith(registered.id, DEH1);
      expect(h.transaction).not.toHaveBeenCalled();
      expect(h.createPolicy).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
      expect(h.appended).toHaveLength(0);
      expect(save).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith(RECORD_POLICY_ENDPOINT, key, 'test-claim');
    });

    describe('policy expiry at write time', () => {
      const expiry = Date.parse(withDocument.validTo);
      const remainingMs = 1000;
      const lookupMs = 1500;

      beforeEach(() => {
        jest.useFakeTimers({ now: expiry - remainingMs });
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      it.each(['document lookup', 'claim lock', 'ownership lock'])(
        'aborts the transaction and releases the claim on expiry during %s',
        async (wait) => {
          const { h, send, save, release, key } = policyReplay(withDocument);
          h.findDocument.mockImplementationOnce(async () => {
            if (wait === 'document lookup') jest.advanceTimersByTime(lookupMs);
            return registered;
          });
          h.queryRaw.mockImplementationOnce(async () => {
            if (wait === 'claim lock') jest.advanceTimersByTime(remainingMs);
            return [{ held: 1 }];
          });
          h.lockAsset.mockImplementationOnce(async () => {
            if (wait === 'ownership lock') jest.advanceTimersByTime(remainingMs);
            return { status: 'ACTIVE', ownershipGeneration: 2 };
          });

          const expired = {
            code: 'BUSINESS_RULE_VIOLATION',
            internalContext: { rule: 'POLICY_ALREADY_EXPIRED' },
          };
          await expect(send()).rejects.toMatchObject(expired);
          expect(h.queryRaw).toHaveBeenCalledTimes(1);
          expect(h.lockAsset).toHaveBeenCalledWith(expect.anything(), ASSET_ID, DEH1, 'SHARE');
          await expect(jest.mocked(h.transaction).mock.results[0]!.value).rejects.toMatchObject(
            expired,
          );
          expect(h.createPolicy).not.toHaveBeenCalled();
          expect(h.enqueued).toHaveLength(0);
          expect(h.appended).toHaveLength(0);
          expect(save).not.toHaveBeenCalled();
          expect(release).toHaveBeenCalledTimes(1);
          expect(release).toHaveBeenCalledWith(RECORD_POLICY_ENDPOINT, key, 'test-claim');
        },
      );

      it('refuses expiry at entry before asking for the document', async () => {
        jest.setSystemTime(expiry);
        const { h, send, release } = policyReplay(withDocument);
        await expect(send()).rejects.toMatchObject({
          internalContext: { rule: 'POLICY_ALREADY_EXPIRED' },
        });
        expect(h.findDocument).not.toHaveBeenCalled();
        expect(h.transaction).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(1);
      });

      it('also rechecks expiry for internal writes without a claim', async () => {
        const h = harness();
        h.lockAsset.mockImplementationOnce(async () => {
          jest.setSystemTime(expiry);
          return { status: 'ACTIVE', ownershipGeneration: 2 };
        });
        await expect(run(() => h.service.recordPolicy(ASSET_ID, POLICY))).rejects.toMatchObject({
          internalContext: { rule: 'POLICY_ALREADY_EXPIRED' },
        });
        expect(h.createPolicy).not.toHaveBeenCalled();
      });

      it('keeps the original 45 days across a day boundary and rejects a rewritten snapshot', async () => {
        const recordedAt = expiry - 44 * day - 1;
        jest.setSystemTime(recordedAt);
        const { h, send, save, claim, release, boundReplay } = policyReplay({
          ...POLICY,
          validFrom: new Date(expiry - 45 * day).toISOString(),
          validTo: withDocument.validTo,
        });
        const first = await send();
        expect(first.daysUntilExpiry).toBe(45);
        const stored = save.mock.calls[0]![5] as object;
        const retryAt = recordedAt + 2;
        jest.setSystemTime(retryAt);
        claim.mockResolvedValue({
          kind: 'REPLAY',
          status: 201,
          body: stored,
          binding: save.mock.calls[0]![6]!,
        });
        await expect(send()).resolves.toEqual(first);
        for (const change of [
          { daysUntilExpiry: 9_999_999 },
          { daysUntilExpiry: 44 },
          { daysUntilExpiry: 44, recordedAt: new Date(retryAt).toISOString() },
        ]) {
          // Even with a matching binding the committed row must verify the snapshot.
          claim.mockResolvedValueOnce(boundReplay({ ...stored, ...change }));
          await expect(send()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
        }
        expect(release).not.toHaveBeenCalled();
        expect(h.createPolicy).toHaveBeenCalledTimes(1);
        expect(h.enqueued).toHaveLength(1);
        expect(h.appended).toHaveLength(1);
        expect(save).toHaveBeenCalledTimes(1);
      });

      it('checks an INSURANCE_POLICY document once and replays its saved receipt after expiry', async () => {
        const { h, send, save, claim, checkRecordAccess } = policyReplay(withDocument);
        h.findDocument.mockResolvedValueOnce(registered);

        jest.setSystemTime(expiry - 1);
        const receipt = await send();
        expect(receipt.daysUntilExpiry).toBe(1);
        expect(h.findDocument).toHaveBeenCalledWith(registered.id, DEH1);
        expect(h.createPolicy.mock.calls[0]![0].data).toMatchObject({
          documentId: registered.id,
          organizationId: DEH1,
          assetId: ASSET_ID,
        });
        expect(JSON.stringify([receipt, h.enqueued, h.appended])).not.toContain(registered.id);
        jest.setSystemTime(expiry + 1);
        claim.mockResolvedValue({
          kind: 'REPLAY',
          status: 201,
          body: save.mock.calls[0]![5],
          binding: save.mock.calls[0]![6]!,
        });
        await expect(send()).resolves.toEqual(receipt);
        expect(checkRecordAccess).toHaveBeenCalledWith(ASSET_ID);
        expect(h.transaction).toHaveBeenCalledTimes(1);
        expect(h.findDocument).toHaveBeenCalledTimes(1);
        expect(h.createPolicy).toHaveBeenCalledTimes(1);
        expect(h.enqueued).toHaveLength(1);
        expect(h.appended).toHaveLength(1);
        expect(save).toHaveBeenCalledTimes(1);
      });
    });

    const terms = createPolicySchema.parse({
      ...POLICY,
      validFrom: '2099-01-01T00:00:00Z',
      validTo: '2099-12-31T00:00:00Z',
      premiumMinor: '09007199254740993',
      insuredValueMinor: '0',
    });

    it.each([
      ['generated ID', { id: 'INS_OTHER' }],
      ['organization', { organizationId: 'ORG_OTHER' }],
      ['asset', { assetId: 'AST_OTHER' }],
      ['locked generation', { ownershipGeneration: 1 }],
      ['verified document', { documentId: 'DOC_OTHER' }],
      ['missing document', { documentId: null }],
      ['status', { status: 'EXPIRED' }],
      ['soft deletion', { deletedAt: new Date(terms.validFrom) }],
      ['registration time', { createdAt: new Date(terms.validFrom) }],
      ['policy number', { policyNumber: 'POL-2' }],
      ['insurer', { insurerName: 'بیمه دیگر' }],
      ['coverage', { coverage: 'LIABILITY' }],
      ['premium by one rial', { premiumMinor: 9007199254740992n }],
      ['non-bigint premium', { premiumMinor: '9007199254740993' }],
      ['insured value by one rial', { insuredValueMinor: 1n }],
      ['zero insured value removed', { insuredValueMinor: null }],
      ['inception', { validFrom: new Date('2099-01-01T00:00:00.001Z') }],
      ['missing inception', { validFrom: undefined }],
      ['expiry', { validTo: new Date('2099-12-31T00:00:00.001Z') }],
    ] as const)(
      'aborts a policy insert with mismatched %s before any effects',
      async (_, change) => {
        const { h, send, save, release, key } = policyReplay({
          ...terms,
          documentId: registered.id,
        });
        h.findDocument.mockResolvedValueOnce(registered);
        h.createPolicy.mockImplementationOnce(({ data }) => ({
          ...data,
          deletedAt: null,
          ...change,
        }));

        const refusal = {
          code: 'INTERNAL_ERROR',
          message: 'Insurance policy insert could not be verified',
        };
        await expect(send()).rejects.toMatchObject(refusal);
        expect(h.createPolicy).toHaveBeenCalledTimes(1);
        await expect(jest.mocked(h.transaction).mock.results[0]!.value).rejects.toMatchObject(
          refusal,
        );
        expect(h.enqueued).toHaveLength(0);
        expect(h.appended).toHaveLength(0);
        expect(save).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenCalledWith(RECORD_POLICY_ENDPOINT, key, 'test-claim');
      },
    );

    it('rejects an unsolicited document even on an internal policy insert without a claim', async () => {
      const h = harness();
      h.createPolicy.mockImplementationOnce(({ data }) => ({
        ...data,
        deletedAt: null,
        documentId: 'DOC_OTHER',
      }));
      await expect(run(() => h.service.recordPolicy(ASSET_ID, POLICY))).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(h.enqueued).toHaveLength(0);
      expect(h.appended).toHaveLength(0);
    });

    it.each([
      ['policy ID', { id: 'INS_OTHER' }],
      ['policy number', { policyNumber: 'POL-2' }],
      ['insurer', { insurerName: 'بیمه دیگر' }],
      ['coverage', { coverage: 'LIABILITY' }],
      ['premium by one rial', { premiumMinor: '9007199254740992' }],
      ['premium removed', { premiumMinor: null }],
      ['insured value', { insuredValueMinor: '1' }],
      ['zero insured value removed', { insuredValueMinor: null }],
      ['remaining days', { daysUntilExpiry: 9_999_999 }],
      ['inception', { validFrom: '2099-02-01T00:00:00.000Z' }],
      ['expiry', { validTo: '2099-11-30T00:00:00.000Z' }],
      ['expiry at inception', { validTo: '2099-01-01T00:00:00.000Z' }],
      ['expiry before inception', { validTo: '2098-12-31T00:00:00.000Z' }],
    ] as const)('refuses to sign a stored view with altered %s', async (_label, change) => {
      const { h, claim, save, send, boundReplay } = policyReplay(terms);
      await send();
      const stored = save.mock.calls[0]![5] as object;
      claim.mockResolvedValue(boundReplay({ ...stored, ...change }));
      await expect(send()).rejects.toThrow('Insurance policy receipt could not be verified');
      expect(save).toHaveBeenCalledTimes(1);
      expect(h.enqueued).toHaveLength(1);
      expect(h.appended).toHaveLength(1);
    });

    it('replays the exact inserted policy after a rolled-back attempt with the same key', async () => {
      const { h, claim, send, save, release } = policyReplay({
        ...terms,
        documentId: registered.id,
      });
      h.findDocument.mockResolvedValue(registered);
      h.createPolicy.mockImplementationOnce(({ data }) => ({
        ...data,
        deletedAt: null,
        id: 'INS_OTHER',
        ownershipGeneration: 1,
      }));
      await expect(send()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      claim.mockResolvedValueOnce({ kind: 'PROCEED', token: 'test-retry' });
      const first = await send();
      const inserted = h.createPolicy.mock.calls[1]![0].data;
      expect(first).toMatchObject({
        id: inserted.id,
        premiumMinor: '9007199254740993',
        insuredValueMinor: '0',
        validFrom: '2099-01-01T00:00:00.000Z',
        validTo: '2099-12-31T00:00:00.000Z',
      });
      expect(h.enqueued[0]?.payload).toMatchObject({
        policyId: first.id,
        ownershipGeneration: inserted.ownershipGeneration,
      });
      expect(h.appended[0]).toMatchObject({
        sourceEventId: first.id,
        amountMinor: 9007199254740993n,
      });
      claim.mockResolvedValue({
        kind: 'REPLAY',
        status: 201,
        body: save.mock.calls[0]![5],
        binding: save.mock.calls[0]![6]!,
      });
      await expect(send()).resolves.toEqual(first);
      expect(h.createPolicy).toHaveBeenCalledTimes(2);
      expect(h.enqueued).toHaveLength(1);
      expect(h.appended).toHaveLength(1);
      expect(save).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('stores only the verified policy and rechecks visibility and scope on replay', async () => {
      const { h, key, claim, save, checkRecordAccess, send, boundReplay } = policyReplay(POLICY);

      const first = await send();
      const stored = save.mock.calls[0]![5];
      expect(h.findDocument).not.toHaveBeenCalled();
      expect(h.createPolicy.mock.calls[0]![0].data.documentId).toBeNull();
      const { receiptProof, ...view } = first;
      expect(stored).toEqual({ ...view, recordedAt: expect.any(String) });
      expect(receiptProof).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(JSON.stringify([stored, h.enqueued, h.appended])).not.toContain(BEARER);
      expect(JSON.stringify(first)).not.toMatch(/ORG-DEH|AST_|policy-submission/);
      expect(JSON.stringify([h.enqueued, h.appended])).not.toMatch(
        /receiptProof|policy-submission/,
      );

      claim.mockResolvedValue({
        kind: 'REPLAY',
        status: 201,
        body: stored,
        binding: save.mock.calls[0]![6]!,
      });
      await expect(send()).resolves.toEqual(first);
      claim.mockResolvedValueOnce({ kind: 'REPLAY', status: 201, body: stored });
      await expect(send()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
      expect(checkRecordAccess).toHaveBeenCalledWith(ASSET_ID);
      await expect(send('AST_OTHER')).rejects.toThrow(RastaError);
      expect(
        scopedPolicyReceiptSchema(DEH1, ASSET_ID, 'policy-submission-2', BEARER).safeParse(first)
          .success,
      ).toBe(false);
      await expect(send(ASSET_ID, key, 'ORG_OTHER')).rejects.toThrow(RastaError);

      for (const field of ['premiumMinor', 'insuredValueMinor']) {
        claim.mockResolvedValue(boundReplay({ ...(stored as object), [field]: '0' }));
        await expect(send()).rejects.toThrow('Insurance policy receipt could not be verified');
      }

      claim.mockResolvedValue({
        kind: 'REPLAY',
        status: 201,
        body: { ...view, receiptProof: '0'.repeat(64) },
      });
      await expect(send()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
      const hidden = RastaError.notFound('Asset', ASSET_ID);
      checkRecordAccess.mockRejectedValueOnce(hidden);
      await expect(send()).rejects.toBe(hidden);
      expect(save).toHaveBeenCalledTimes(1);
      expect(h.enqueued).toHaveLength(1);
      expect(h.appended).toHaveLength(1);
    });

    it('publishes INSURANCE_RECORDED and adds a dossier line', async () => {
      const h = harness();
      const policy = await run(() => h.service.recordPolicy(ASSET_ID, POLICY));

      expect(policy).not.toHaveProperty('receiptProof');
      expect(policy.status).toBe('ACTIVE');
      expect(h.enqueued.map((e) => e.eventName)).toEqual([INSURANCE_EVENTS.INSURANCE_RECORDED]);
      expect(h.appended[0]).toMatchObject({ category: 'INSURANCE' });
    });

    it('stamps the event with the ownership generation read under the lock', async () => {
      // #240 round 2: additive on INSURANCE_RECORDED (docs/07 § 7.8).
      const h = harness();
      await run(() => h.service.recordPolicy(ASSET_ID, POLICY));

      expect(h.enqueued[0]?.payload).toMatchObject({ ownershipGeneration: 2 });
    });

    it('refuses a policy that has already expired', async () => {
      // Accepting one would let an asset read as compliant while it is not.
      const h = harness();

      await expect(
        run(() =>
          h.service.recordPolicy(ASSET_ID, {
            ...POLICY,
            validFrom: new Date(Date.now() - 400 * day).toISOString(),
            validTo: new Date(Date.now() - day).toISOString(),
          }),
        ),
      ).rejects.toThrow(/already expired/);
    });

    it('puts the premium on the wire as a string', async () => {
      const h = harness();
      const policy = await run(() =>
        h.service.recordPolicy(ASSET_ID, { ...POLICY, premiumMinor: '4500000000' }),
      );

      // Rial premiums exceed 2^53 quickly; a JSON number would lose precision.
      expect(policy.premiumMinor).toBe('4500000000');
      expect(typeof policy.premiumMinor).toBe('string');
    });

    it('raises 404 for an asset the caller cannot see', async () => {
      const h = harness({ findById: jest.fn(async () => null) });
      await expect(run(() => h.service.recordPolicy(ASSET_ID, withDocument))).rejects.toMatchObject(
        {
          code: 'NOT_FOUND',
        },
      );
      expect(h.findDocument).not.toHaveBeenCalled();
    });

    it('refuses another tenant’s asset before document lookup or policy writes', async () => {
      const { h, send, key, claim, save, release } = policyReplay(withDocument);
      await expect(send(ASSET_ID, key, 'ORG_OTHER')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(h.findDocument).not.toHaveBeenCalled();
      expect(h.transaction).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
    });
  });

  describe('a transfer racing a new policy or inspection (audit L3-08)', () => {
    it('refuses a policy for an asset that changed owner after the read', async () => {
      const h = harness({ lockAsset: jest.fn(async () => null) });
      await expect(run(() => h.service.recordPolicy(ASSET_ID, POLICY))).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(h.enqueued).toHaveLength(0);
    });

    it('refuses an inspection for an asset that changed owner after the read', async () => {
      const h = harness({ lockAsset: jest.fn(async () => null) });
      await expect(
        run(() => h.service.recordInspection(ASSET_ID, INSPECTION)),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(h.enqueued).toHaveLength(0);
    });
  });

  describe('recording an inspection', () => {
    it('publishes only INSPECTION_RECORDED when the asset passed', async () => {
      const h = harness();
      await run(() => h.service.recordInspection(ASSET_ID, INSPECTION));

      expect(h.enqueued.map((e) => e.eventName)).toEqual([INSURANCE_EVENTS.INSPECTION_RECORDED]);
    });

    it('publishes a separate INSPECTION_FAILED when the asset failed', async () => {
      // A failed inspection is a safety event: fleet-service has to stop
      // offering the machine for dispatch, and it should not have to inspect
      // the result field of a generic "recorded" event to find that out.
      const h = harness();
      await run(() =>
        h.service.recordInspection(ASSET_ID, {
          ...INSPECTION,
          result: 'FAILED',
          notes: 'ترمز ناایمن',
        }),
      );

      expect(h.enqueued.map((e) => e.eventName)).toEqual([
        INSURANCE_EVENTS.INSPECTION_RECORDED,
        INSURANCE_EVENTS.INSPECTION_FAILED,
      ]);
      expect(h.enqueued[1]?.payload.notes).toBe('ترمز ناایمن');
    });
  });

  describe('expiry sweep', () => {
    const candidate = { id: 'INS_1', assetId: ASSET_ID, organizationId: DEH1 };
    const active = () => ({
      status: 'ACTIVE',
      deletedAt: null,
      insurerName: 'بیمه نمونه',
      validTo: new Date(Date.now() + 20 * day),
    });

    it('skips a transfer after discovery and warns only the new owner on the next sweep', async () => {
      const nextOwner = 'ORG-SAMPLE-B';
      let owner = DEH1;
      const h = harness({
        findPoliciesExpiringWithin: async () => [
          { ...candidate, ...active(), organizationId: owner },
        ],
        findInspectionsExpiringWithin: async () => {
          const snapshot = {
            ...candidate,
            id: 'INP_1',
            validTo: active().validTo,
            organizationId: owner,
          };
          owner = nextOwner;
          return [snapshot];
        },
      });
      h.lockAsset.mockImplementation(async (_tx, _id, expectedOwner) => {
        return owner === expectedOwner ? { status: 'ACTIVE', ownershipGeneration: 3 } : null;
      });

      expect((await h.service.runExpirySweep()).warned).toBe(0);
      expect(h.enqueued).toEqual([]);
      expect(h.queryRaw).not.toHaveBeenCalled();

      const policy = active();
      h.queryRaw
        .mockResolvedValueOnce([policy])
        .mockResolvedValueOnce([{ result: 'PASSED', validTo: policy.validTo }]);
      expect((await h.service.runExpirySweep()).warned).toBe(2);
      expect(h.enqueued).toMatchObject([
        {
          organizationId: nextOwner,
          eventName: INSURANCE_EVENTS.INSURANCE_EXPIRING,
          payload: { organizationId: nextOwner, policyId: candidate.id, daysRemaining: 20 },
        },
        {
          organizationId: nextOwner,
          eventName: INSURANCE_EVENTS.INSPECTION_EXPIRING,
          payload: { organizationId: nextOwner, inspectionId: 'INP_1' },
        },
      ]);
    });

    it.each([
      { status: 'CANCELLED' },
      { status: 'EXPIRED' },
      { deletedAt: new Date() },
      { validTo: new Date(Date.now() + 31 * day) },
      { validTo: new Date(Date.now() - day) },
    ])('ignores a policy that changed between discovery and the lock %#', async (change) => {
      const h = harness({
        findPoliciesExpiringWithin: async () => [{ ...candidate, ...active() }],
      });
      h.queryRaw.mockResolvedValueOnce([{ ...active(), ...change }]);
      expect((await h.service.runExpirySweep()).warned).toBe(0);
      expect(h.enqueued).toEqual([]);
    });

    it('skips a missing or reassigned policy even when the asset still matches', async () => {
      const h = harness({
        findPoliciesExpiringWithin: async () => [{ ...candidate, ...active() }],
      });
      h.queryRaw.mockResolvedValueOnce([]);
      expect((await h.service.runExpirySweep()).warned).toBe(0);
      expect(h.enqueued).toEqual([]);
    });

    it('checks time after waiting for the policy lock, excluding the instant of expiry', async () => {
      jest.useFakeTimers();
      try {
        const policy = active();
        const h = harness({
          findPoliciesExpiringWithin: async () => [{ ...candidate, ...policy }],
        });
        h.queryRaw.mockImplementationOnce(async () => {
          jest.setSystemTime(policy.validTo);
          return [policy];
        });
        expect((await h.service.runExpirySweep()).warned).toBe(0);
        expect(h.enqueued).toEqual([]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('uses the locked terms and holds both locks in the outbox transaction', async () => {
      const h = harness({
        findPoliciesExpiringWithin: async () => [{ ...candidate, ...active() }],
      });
      const current = {
        ...active(),
        insurerName: 'بیمه جدید',
        validTo: new Date(Date.now() + 3 * day),
      };
      h.queryRaw.mockResolvedValueOnce([current]);
      expect((await h.service.runExpirySweep()).warned).toBe(1);
      const tx = h.lockAsset.mock.calls[0]?.[0];
      expect(h.lockAsset).toHaveBeenCalledWith(tx, ASSET_ID, DEH1, 'SHARE');
      expect(tx?.$queryRaw).toBe(h.queryRaw);
      expect(h.queryRaw).toHaveBeenCalledWith(
        expect.arrayContaining([expect.stringMatching(/FOR SHARE/)]),
        candidate.id,
        ASSET_ID,
        DEH1,
      );
      expect(h.service['repository'].enqueueEvent).toHaveBeenCalledWith(tx, expect.anything());
      expect(h.enqueued[0]?.payload).toEqual({
        assetId: ASSET_ID,
        organizationId: DEH1,
        policyId: candidate.id,
        insurerName: current.insurerName,
        validTo: current.validTo.toISOString(),
        daysRemaining: 3,
      });
    });

    const lapsedPolicy = (id: string) => ({
      id,
      assetId: ASSET_ID,
      organizationId: DEH1,
      coverage: 'THIRD_PARTY',
      validTo: new Date(Date.now() - day),
    });

    it.each([
      ['absent', undefined],
      ['malformed', 'invalid'],
      ['invalid', '{"provinceId":"sample","modules":["insurance","insurance"]}'],
      ['disabled', '{"provinceId":"sample","modules":["parts"]}'],
    ])('only sweeps technical inspections when the profile is %s', async (_label, profile) => {
      const findPoliciesExpiringWithin = jest.fn(async () => [{ ...candidate, ...active() }]);
      const claimLapsedPolicies = jest.fn(async () => [lapsedPolicy('INS_2')]);
      const findLapsedPoliciesWithInvalidAmount = jest.fn(async () => ({ total: 0, sample: [] }));
      const inspection = { ...candidate, id: 'INP_1', validTo: active().validTo };
      const h = harness(
        {
          findPoliciesExpiringWithin,
          claimLapsedPolicies,
          findLapsedPoliciesWithInvalidAmount,
          findInspectionsExpiringWithin: async () => [inspection],
        },
        { profile },
      );
      h.queryRaw.mockResolvedValue([{ result: 'PASSED', validTo: inspection.validTo }]);
      const setHeld = jest.spyOn(policiesExpiryHeldGauge, 'set');
      try {
        const result = await h.service.runExpirySweep();
        expect(findPoliciesExpiringWithin).not.toHaveBeenCalled();
        expect(claimLapsedPolicies).not.toHaveBeenCalled();
        expect(findLapsedPoliciesWithInvalidAmount).not.toHaveBeenCalled();
        expect(setHeld).not.toHaveBeenCalled();
        expect(h.transaction).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ warned: 1, expired: 0, held: 0 });
        expect(h.enqueued).toMatchObject([
          {
            organizationId: DEH1,
            eventName: INSURANCE_EVENTS.INSPECTION_EXPIRING,
            payload: { organizationId: DEH1, inspectionId: inspection.id },
          },
        ]);
      } finally {
        setHeld.mockRestore();
      }
    });

    it('marks lapsed policies expired and announces it', async () => {
      const h = harness({
        claimLapsedPolicies: jest.fn(async () => [lapsedPolicy('INS_2')]),
      });

      const result = await h.service.runExpirySweep();

      expect(result.expired).toBe(1);
      const expired = h.enqueued.find((e) => e.eventName === INSURANCE_EVENTS.INSURANCE_EXPIRED);
      // fleet-service ends its dispatch block per coverage (L3-02), so the
      // lapse must say which cover ran out.
      expect(expired?.payload).toMatchObject({ policyId: 'INS_2', coverage: 'THIRD_PARTY' });
    });

    it('reports the lapsed policies it cannot update, ids only, and still expires the rest (#222 r1)', async () => {
      const h = harness({
        claimLapsedPolicies: jest.fn(async () => [lapsedPolicy('INS_4')]),
        findLapsedPoliciesWithInvalidAmount: jest.fn(async () => ({
          total: 2,
          sample: [
            { id: 'INS_H1', organizationId: DEH1 },
            { id: 'INS_H2', organizationId: DEH1 },
          ],
        })),
      });
      const errors = jest.spyOn(h.service['logger'], 'error').mockImplementation(() => undefined);

      const result = await h.service.runExpirySweep();

      expect(result).toMatchObject({ expired: 1, held: 2 });
      expect((await policiesExpiryHeldGauge.get()).values[0]?.value).toBe(2);
      expect(errors).toHaveBeenCalledTimes(1);
      const logged = String(errors.mock.calls[0]![0]);
      expect(logged).toContain('INS_H1');
      expect(logged).toContain('INS_H2');
      expect(logged).toContain(STORED_AMOUNT_INVALID);

      // Corrected: the gauge falls back to zero and nothing is logged.
      errors.mockClear();
      const clean = harness();
      jest.spyOn(clean.service['logger'], 'error').mockImplementation(() => undefined);
      await clean.service.runExpirySweep();
      expect((await policiesExpiryHeldGauge.get()).values[0]?.value).toBe(0);
    });

    it('expires and announces in the same transaction (audit L3-04)', async () => {
      // Before, the status change committed on its own and the events were
      // written later; a crash between the two lost the INSURANCE_EXPIRED.
      const claim = jest.fn(async () => [lapsedPolicy('INS_3')]);
      const h = harness({ claimLapsedPolicies: claim });
      const txs: unknown[] = [];
      const enqueueTxs: unknown[] = [];
      Object.assign(h.service['repository'] as object, {
        transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => {
          const tx = { id: txs.length + 1 };
          txs.push(tx);
          return fn(tx);
        }),
        enqueueEvent: jest.fn(async (tx: unknown) => {
          enqueueTxs.push(tx);
          return 'EVT_1';
        }),
      });

      await h.service.runExpirySweep();

      const claimTx = (claim.mock.calls[0] as unknown[])[0];
      expect(enqueueTxs).toEqual([claimTx]);
    });

    it('commits only the current warning batch on shutdown', async () => {
      const rows = Array.from({ length: 201 }, (_, i) => ({ ...candidate, id: `INS_W${i}` }));
      const h = harness({ findPoliciesExpiringWithin: async () => rows });
      h.queryRaw.mockResolvedValue([active()]);
      const result = await h.service.runExpirySweep({ shouldStop: () => h.enqueued.length > 0 });
      expect(result).toEqual({ warned: 200, expired: 0, held: 0 });
      expect(h.transaction).toHaveBeenCalledTimes(1);
      expect(h.enqueued).toHaveLength(200);
    });

    it('starts no further expiry batch once told to stop (shutdown, #247 r4)', async () => {
      // A full first batch: without the stop the loop would claim again.
      const full = Array.from({ length: 200 }, (_, i) => lapsedPolicy(`INS_F${i}`));
      let stopping = false;
      const claim = jest.fn(async () => {
        if (stopping) return [];
        stopping = true;
        return full;
      });
      const h = harness({ claimLapsedPolicies: claim });

      const result = await h.service.runExpirySweep({ shouldStop: () => stopping });

      expect(claim).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ expired: 200 });
    });

    it('starts no warning transaction when the stop came while the warning queries ran (Codex #247 r4)', async () => {
      // The shutdown begins while both reads are pending. Asked only between
      // expiry batches, the sweep still opened the warning transaction and
      // enqueued its events after the relay had stopped.
      let stopping = false;
      const h = harness({
        findPoliciesExpiringWithin: jest.fn(async () => {
          stopping = true;
          return [
            {
              id: 'INS_W1',
              assetId: ASSET_ID,
              organizationId: DEH1,
              insurerName: 'بیمه نمونه',
              validTo: new Date(Date.now() + 20 * day),
            },
          ];
        }),
        findInspectionsExpiringWithin: jest.fn(async () => [
          { id: 'INP_W1', assetId: ASSET_ID, organizationId: DEH1, validTo: new Date() },
        ]),
        claimLapsedPolicies: jest.fn(async () => [lapsedPolicy('INS_W2')]),
      });
      const repository = h.service['repository'] as unknown as Record<string, jest.Mock>;

      const result = await h.service.runExpirySweep({ shouldStop: () => stopping });

      expect(result).toEqual({ warned: 0, expired: 0, held: 0 });
      expect(repository.transaction).not.toHaveBeenCalled();
      expect(repository.claimLapsedPolicies).not.toHaveBeenCalled();
      expect(h.enqueued).toEqual([]);
    });

    it('works through a backlog in batches until one comes back short', async () => {
      const full = Array.from({ length: 200 }, (_, i) => lapsedPolicy(`INS_F${i}`));
      const claim = jest
        .fn()
        .mockResolvedValueOnce(full)
        .mockResolvedValueOnce([lapsedPolicy('INS_LAST')]);
      const h = harness({ claimLapsedPolicies: claim });

      const result = await h.service.runExpirySweep();

      expect(claim).toHaveBeenCalledTimes(2);
      expect(result.expired).toBe(201);
    });

    it('skips an inspection that failed after discovery', async () => {
      const h = harness({
        findInspectionsExpiringWithin: async () => [
          { ...candidate, id: 'INP_1', validTo: active().validTo },
        ],
      });
      h.queryRaw.mockResolvedValueOnce([{ result: 'FAILED', validTo: active().validTo }]);
      expect((await h.service.runExpirySweep()).warned).toBe(0);
      expect(h.enqueued).toEqual([]);
    });

    it('publishes nothing when nothing is expiring', async () => {
      const h = harness();
      const result = await h.service.runExpirySweep();

      expect(result).toEqual({ warned: 0, expired: 0, held: 0 });
      expect(h.enqueued).toHaveLength(0);
    });
  });
});
