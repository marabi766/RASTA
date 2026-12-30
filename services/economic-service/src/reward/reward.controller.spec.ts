import 'reflect-metadata';
import { rmSync } from 'node:fs';
import { VersioningType } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { EnvValidationError, loadProvinceProfile } from '@rasta/config';
import profiles from '@rasta/contracts/src/common/__tests__/procurement-profiles.json';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  createSystemContext,
  EXCEPTION_FILTER_LOGGER,
  RequestContextMiddleware,
  RolesGuard,
  runWithContext,
} from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import request from 'supertest';
import { LegacyRewardService } from '../../test/legacy-rewards.fixture';
import { DUPLICATE_PROFILE_KEYS } from '../../test/province';
import {
  asOf as fixtureCutoff,
  fixtureEnv,
  missedAwards,
  organizationId as fixtureOrg,
  owner as fixtureReader,
  retainedRecord,
  rows as fixtureRows,
  start as fixtureScan,
  system as fixtureSystem,
  userId as fixtureUser,
} from '../../test/reward-fixture-recovery.fixture';
import type { EconomicEnv } from '../config/env';
import { Prisma, type IdempotencyKey, type RewardRule } from '../generated/prisma';
import { LedgerService } from '../ledger/ledger.service';
import { PrismaService } from '../prisma/prisma.service';
import { IdempotentAnswer, IdempotencyStore } from '../shared/idempotency';
import { ENV } from '../tokens';
import {
  createParticipationRuleSchema,
  createRecognitionRuleSchema,
  createRewardRuleSchema,
  legacyCreateRewardRuleSchema,
  type UpdateRewardRuleDto,
} from './dto';
import {
  type IssuanceEvaluationTime,
  type PendingFixtureStore,
  RewardFixtureJournal,
} from './fixture-journal';
import { RewardFixtureRecovery } from './fixture-recovery';
import { createPendingFixtureDirectory, openPendingFixtureStore } from './fixture-store';
import {
  issuanceHistoryDefaultLimit,
  issuancePostingFixtureProvider,
  IssuancePostingFixtureStore,
  IssuancePostingSimulation,
  type PersonalIssuanceCompensationReceipt,
  type PersonalIssuanceCompensationReceiptItem,
} from './issuance-posting-simulation';
import { scoreParticipation } from './participation';
import { ParticipationService } from './participation.service';
import {
  type PersonalPurchaseBreakdown,
  type PersonalPurchaseCompensationReceipt,
  purchaseHistoryDefaultLimit,
  PurchasePostingSimulation,
} from './purchase-posting-simulation';
import { recognise } from './recognition';
import { RecognitionService } from './recognition.service';
import { RewardController } from './reward.controller';
import { RewardService } from './reward.service';
import { rewardChangeCause } from './rule-reservation';

const root = '/v1/rewards';
const purchaseStatements = root + '/me/purchase/statements';
const purchaseBreakdown = root + '/me/purchase/breakdown';
const purchaseBreakdowns = root + '/me/purchase/breakdowns';
const purchaseReceipt = root + '/me/purchase/compensation-receipt';
const purchaseReceipts = root + '/me/purchase/compensation-receipts';
const purchaseOutcome = root + '/me/purchase/outcome';
const purchaseOutcomes = root + '/me/purchase/outcomes';
const purchaseOutcomeBatch = purchaseOutcomes + '/batch';
const issuanceStatements = root + '/me/issuance/statements';
const issuanceBreakdown = root + '/me/issuance/breakdown';
const issuanceBreakdowns = root + '/me/issuance/breakdowns';
const issuanceOutcome = root + '/me/issuance/outcome';
const issuanceReceipt = root + '/me/issuance/compensation-receipt';
const issuanceReceipts = root + '/me/issuance/compensation-receipts';
const issuanceOutcomes = root + '/me/issuance/outcomes';
const issuanceRevocation = root + '/me/issuance/revocation';
const issuanceRevocations = root + '/me/issuance/revocations';
const revokedOutcomes = root + '/me/issuance/revoked-outcomes';
const retainedRevocation = {
  source: 'FIXTURE',
  revocation: { status: 'REVOKED_BEFORE_AWARD', addedPoints: '0' },
};
const retainedPage = (...ids: string[]) => ({
  source: 'FIXTURE',
  revocations: ids.map((issuanceId) => ({ issuanceId, ...retainedRevocation.revocation })),
});
const missingRevocation = { source: 'FIXTURE', revocation: null };
const missingOutcome = { source: 'FIXTURE', outcome: null };
const missingReceipt = { source: 'FIXTURE', receipt: null };
const retainedOutcome = { source: 'FIXTURE', outcome: retainedRevocation.revocation };
const tenantA = 'ORG-ALPHA';
const tenantB = 'ORG-BETA';
const key = 'reward-profile-key';
const draftCapabilities = {
  grantsAvailable: false,
  purchasePostingAvailable: false,
  purchaseTriggerAvailable: true,
  orderRuleCreationAvailable: true,
};

function appliedReceiptEvidence(
  { organizationId, userId }: { organizationId: string; userId: string },
  reversalId: string,
  grants: readonly { id: string; ruleId: string; points: number }[],
) {
  return grants.map(({ id, ruleId, points }) => ({
    organizationId,
    userId,
    reversalId,
    caseStatus: 'APPLIED',
    fullyReversed: true,
    hasPendingCase: false,
    grantCount: grants.length,
    grantId: id,
    ruleId,
    points,
    compensationPoints: null,
  }));
}

function expectNoCapabilities(body: unknown): void {
  for (const field of Object.keys(draftCapabilities)) expect(body).not.toHaveProperty(field);
}

const rule = { triggerEvent: 'USAGE_RECORDED', points: 2 };
const orderDraft = {
  organizationId: tenantA,
  triggerEvent: 'ORDER_COMPLETED',
  rewardType: 'POINTS',
  status: 'INACTIVE',
  points: 37,
  validFrom: '2026-04-04T10:00:00.000Z',
};
const participation = {
  expectedCurrentVersion: 0,
  windowDays: 7,
  contributions: [{ triggerEvent: 'USAGE_RECORDED', weight: 1 }],
};
const recognition = {
  expectedCurrentVersion: 0,
  basis: 'REWARD_POINTS_CUMULATIVE',
  levels: [{ name: 'یک', threshold: 1 }],
  badges: [],
};

const profile = (...modules: string[]): string => JSON.stringify({ provinceId: 'test', modules });

async function start(
  raw?: string,
  Service: typeof RewardService = RewardService,
  issuance?: ReturnType<typeof issuancePostingFixtureProvider>,
  purchase?: PurchasePostingSimulation,
  posting?:
    | Pick<EconomicEnv, 'ECONOMIC_PURCHASE_REWARD_MODE' | 'MARKETPLACE_SERVICE_URL'>
    | Pick<EconomicEnv, 'NODE_ENV'>,
) {
  // Probe the controller's fail-closed behavior even if boot validation is bypassed.
  let selection;
  try {
    selection = loadProvinceProfile({ RASTA_PROVINCE_PROFILE: raw });
  } catch (error) {
    if (!(error instanceof EnvValidationError)) throw error;
  }
  const revoked = new Set<string>();
  // ADR-060: realm authority still requires a tenant role in the acting organization.
  const adminMembership = {
    organizationIds: [tenantA],
    organizationRoles: [tenantA + ':OPERATOR'],
  };
  const tenantRoles = new Map([
    ['auditor', 'AUDITOR'],
    ['supplier', 'SUPPLIER'],
    ['operator', 'OPERATOR'],
    ['manager', 'FLEET_MANAGER'],
    ['orgAdmin', 'ORGANIZATION_ADMIN'],
    ['unionAdmin', 'UNION_ADMIN'],
  ]);
  const fixtureActors = new Map([
    ['fixture-owner', { organizationId: fixtureOrg, userId: fixtureUser }],
    ['fixture-peer', { organizationId: fixtureOrg, userId: 'USR-TEST-PEER' }],
    ['fixture-foreign', { organizationId: tenantB, userId: fixtureUser }],
    ['buyer-foreign', { organizationId: tenantB, userId: 'USR-BUYER' }],
  ]);
  const tokenVerifier = {
    verifyUserToken: async (sub: string) => {
      const actor = fixtureActors.get(sub);
      const organizationId = actor?.organizationId ?? (sub === 'other' ? tenantB : tenantA);
      const isAdmin = ['admin', 'other', 'second', 'auditor'].includes(sub) && !revoked.has(sub);
      const tenantRole = tenantRoles.get(sub) ?? (isAdmin ? 'OPERATOR' : 'DRIVER');
      const membership =
        sub === 'admin' && isAdmin
          ? adminMembership
          : {
              organizationIds: [organizationId],
              organizationRoles: [organizationId + ':' + tenantRole],
            };
      const userId =
        issuance || purchase || sub === 'buyer' ? 'USR-' + sub.toUpperCase() : 'USR_' + sub;
      return {
        sub,
        rastaUserId: sub === 'no-id' ? undefined : (actor?.userId ?? userId),
        organizationId,
        ...membership,
        roles: isAdmin ? ['SYSTEM_ADMIN'] : [],
        username: 'test',
        expiresAt: Date.now() + 60_000,
      };
    },
  };
  const reservations = new Map<string, IdempotencyKey>();
  const address = ({
    organizationId,
    endpoint,
    key,
  }: Pick<IdempotencyKey, 'organizationId' | 'endpoint' | 'key'>): string =>
    JSON.stringify([organizationId, endpoint, key]);
  const receipt = (): IdempotencyKey => {
    const reservation = [...reservations.values()].at(-1);
    if (!reservation) throw new Error('Missing test reservation');
    return reservation;
  };
  function rules() {
    const findUnique = jest.fn();
    const create = jest.fn().mockImplementation(({ data }) => {
      const row = { ...data, createdAt: new Date(), updatedAt: new Date() };
      findUnique.mockResolvedValue(row);
      return row;
    });
    return {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique,
      create,
    };
  }
  const rewardRule = rules();
  const queryRaw = jest
    .fn()
    .mockImplementation(async (sql: TemplateStringsArray, id, tenant, allowGlobal) => {
      if (sql.join('').includes('FROM reward_rule')) {
        const row = await rewardRule.findUnique();
        return row?.id === id &&
          ((allowGlobal && row.organizationId === null) || row.organizationId === tenant)
          ? [{ id, organizationId: row.organizationId }]
          : [];
      }
      return [{ now: new Date(), at: new Date() }];
    });
  const snapshot = {
    $queryRaw: queryRaw,
    participationRule: rules(),
    recognitionRule: rules(),
    rewardRule: {
      ...rewardRule,
      findFirst: rewardRule.findUnique,
      findUniqueOrThrow: rewardRule.findUnique,
      update: jest.fn().mockImplementation(async ({ data }) => {
        const row = { ...(await rewardRule.findUnique()), ...data };
        rewardRule.findUnique.mockResolvedValue(row);
        return row;
      }),
    },
    rewardRuleStatusHistory: { create: jest.fn() },
    outboxMessage: { findMany: jest.fn() },
    idempotencyKey: {
      findUnique: jest
        .fn()
        .mockImplementation(
          ({ where }) => reservations.get(address(where.organizationId_endpoint_key)) ?? null,
        ),
      findUniqueOrThrow: jest
        .fn()
        .mockImplementation(({ where }) =>
          reservations.get(address(where.organizationId_endpoint_key)),
        ),
      create: jest.fn().mockImplementation(({ data }) => {
        if (reservations.has(address(data)))
          throw new Prisma.PrismaClientKnownRequestError('duplicate', {
            code: 'P2002',
            clientVersion: 'test',
          });
        const reservation = { ...data, createdAt: new Date() };
        reservations.set(address(data), reservation);
        return reservation;
      }),
      updateMany: jest.fn().mockImplementation(({ data, where }) => {
        const pending = reservations.get(address(where));
        if (!pending || pending.claimToken !== where.claimToken || pending.state !== where.state)
          return { count: 0 };
        Object.assign(pending, data);
        return { count: 1 };
      }),
      deleteMany: jest.fn().mockImplementation(({ where }) => {
        const pending = reservations.get(address(where));
        if (!pending || pending.claimToken !== where.claimToken || pending.state !== where.state)
          return { count: 0 };
        reservations.delete(address(where));
        return { count: 1 };
      }),
    },
  };
  const enqueue = jest.fn();
  const audits = () =>
    enqueue.mock.calls.map(([, input]) => ({
      aggregateId: input.aggregateId,
      payload: { ...input, tenantId: input.organizationId },
    }));
  snapshot.outboxMessage.findMany.mockImplementation(({ where }) =>
    audits().filter(
      ({ aggregateId, payload }) =>
        payload.tenantId === where.organizationId &&
        payload.eventName === where.eventName &&
        (!where.aggregateId || aggregateId === where.aggregateId) &&
        (!where.payload || payload.causationId === where.payload.equals),
    ),
  );
  // Only the transaction client can combine grants and balance for standing.
  const tx = {
    ...snapshot,
    rewardSourceEvaluation: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    rewardBalance: { findUnique: jest.fn().mockResolvedValue(null) },
    rewardLevel: { findFirst: jest.fn().mockResolvedValue(null) },
    ledgerEntry: { create: jest.fn(), createMany: jest.fn() },
    reward: {
      create: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  const db = {
    ...snapshot,
    $transaction: jest.fn((read: (client: typeof tx) => Promise<unknown>) => read(tx)),
  };
  const storage = jest.fn(() => db);
  const module = await Test.createTestingModule({
    controllers: [RewardController],
    providers: [
      ...(issuance ? [issuance] : []),
      ...(purchase ? [{ provide: PurchasePostingSimulation, useValue: purchase }] : []),
      { provide: RewardService, useClass: Service },
      ParticipationService,
      RecognitionService,
      IdempotencyStore,
      AllExceptionsFilter,
      {
        provide: ENV,
        useValue: {
          ECONOMIC_IDEMPOTENCY_TTL_HOURS: 24,
          RASTA_PROVINCE_PROFILE: selection,
          INTERNAL_TOKEN_SECRET: 'x'.repeat(40),
          ...posting,
        },
      },
      { provide: LedgerService, useValue: { enqueue } },
      {
        provide: PrismaService,
        useValue: {
          transaction: db.$transaction,
          get client() {
            return storage();
          },
        },
      },
      { provide: AUTH_OPTIONS, useValue: { serviceName: 'economic-service', tokenVerifier } },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
      {
        provide: EXCEPTION_FILTER_LOGGER,
        useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
    ],
  })
    .useMocker((token) =>
      token === IssuancePostingSimulation || token === PurchasePostingSimulation ? undefined : {},
    )
    .compile();
  const store = module.get(IdempotencyStore);
  const replay = jest.spyOn(store, 'replayLegacy');
  const run = jest.spyOn(store, 'run');
  const app = module.createNestApplication({ logger: false });
  app.enableVersioning({ type: VersioningType.URI });
  app.useGlobalFilters(module.get(AllExceptionsFilter));
  const context = new RequestContextMiddleware();
  app.use(context.use.bind(context));
  await app.init();

  const api = (actor: string) =>
    request.agent(app.getHttpServer()).set('Authorization', 'Bearer ' + actor);
  return {
    app,
    api,
    storage,
    replay,
    run,
    db,
    tx,
    queryRaw,
    receipt,
    enqueue,
    store,
    revoked,
    audits,
    adminMembership,
  };
}

describe('personal statements from restored posting fixtures', () => {
  const enabled = profile('parts', 'insurance', 'rewards');
  const purchasePath = root + '/me/purchase/statement';
  const purchaseHistory = root + '/me/purchase/history';
  const issuanceHistory = root + '/me/issuance';
  const issuancePath = issuanceHistory + '/statement';
  const {
    purchase: { orderId },
    award: { issuanceId },
  } = fixtureRows[0];
  const scope = { organizationId: fixtureOrg };
  const purchase = { originalPoints: '5', compensationPoints: '-5', netPoints: '0' };
  const issuance = { originalPoints: '5', compensationPoints: '-5', remainingPoints: '0' };
  const missing = { source: 'FIXTURE', statement: null };
  let directory: string;
  let harness: Awaited<ReturnType<typeof start>>;
  const open = () => openPendingFixtureStore(directory);

  beforeEach(() => {
    directory = createPendingFixtureDirectory();
  });

  async function drain(
    state: 'COMPENSATED' | 'ACTIVE' = 'COMPENSATED',
    issuanceOpening = 0,
  ): Promise<void> {
    await runWithContext(fixtureSystem, async () => {
      const { batch, recovery, query, readIssuance } = missedAwards(
        new Set(),
        [fixtureRows[0]],
        undefined,
        issuanceOpening,
      );
      if (state === 'ACTIVE') {
        // Keep both sources at their initial, confirmed state for the whole scan.
        query.mockResolvedValueOnce([]).mockResolvedValueOnce([
          {
            id: fixtureRows[0].purchase.settlementId,
            organizationId: fixtureOrg,
            payerOrganizationId: fixtureOrg,
            sourceType: 'ORDER',
            grossAmountMinor: 100n,
            netAmountMinor: 100n,
            commissionAmountMinor: 0n,
            legCount: 2n,
            payerLegs: 1n,
            payeeLegs: 1n,
            commissionLegs: 0n,
            sourceReference: orderId,
            transactionType: 'MARKETPLACE_ORDER',
            businessLine: 'PARTS',
            status: 'SETTLED',
          },
        ]);
        readIssuance.mockResolvedValue(await readIssuance(fixtureOrg, issuanceId));
      }
      const journal = new RewardFixtureJournal(open(), fixtureEnv);
      expect(journal.stage(batch, fixtureCutoff)).toBe(true);
      expect(await journal.run(scope, recovery, 2)).toMatchObject({
        scan: { stopReason: 'EXHAUSTED' },
      });
      expect(open().read(fixtureOrg)).toBeNull();
    });
  }

  async function startReader(): Promise<void> {
    harness = await start(enabled, RewardService, undefined, undefined, { NODE_ENV: 'test' });
  }

  async function scanSavedAwards(): Promise<void> {
    await runWithContext(fixtureSystem, async () => {
      const journal = new RewardFixtureJournal(open(), fixtureEnv);
      const worker = missedAwards(new Set(), [fixtureRows[0]]);
      worker.reopenPurchases(journal);
      const awards = journal.restoreIssuances(scope, worker.issuanceStore.owner, fixtureCutoff);
      if (!awards) throw new Error('Missing issuance history');
      // The next owner read observes the revocation after the original issuance.
      expect(await worker.readIssuance(fixtureOrg, issuanceId)).toMatchObject({ status: 'ISSUED' });
      const recovery = new RewardFixtureRecovery(
        worker.purchases,
        new IssuancePostingSimulation(awards),
      );
      expect(journal.startScan(fixtureScan, fixtureCutoff, recovery)).toBe(true);
      expect(await journal.run(scope, recovery, 2)).toMatchObject({
        delivery: null,
        scan: { stopReason: 'EXHAUSTED' },
      });
    });
  }

  afterEach(async () => {
    await harness?.app.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const registrations = ['together', 'purchases first', 'issuances first'] as const;

  function register(
    store: PendingFixtureStore,
    readers: Parameters<RewardService['restoreFixtureStatements']>[1],
    worker = fixtureSystem,
  ): void {
    runWithContext(worker, () =>
      harness.app.get(RewardService).restoreFixtureStatements(store, readers),
    );
  }

  function restore(
    store: PendingFixtureStore = open(),
    asOf: IssuanceEvaluationTime = fixtureCutoff,
    order: (typeof registrations)[number] = 'together',
  ): {
    query: jest.Mock;
    readIssuance: jest.Mock;
  } {
    const query = jest.fn();
    const readIssuance = jest.fn();
    const owner = { profile: fixtureEnv.RASTA_PROVINCE_PROFILE, readIssuance };
    const purchases = { $queryRaw: query };
    const issuances = { owner, asOf };
    if (order === 'together') register(store, { purchases, issuances });
    else {
      const streams = [{ purchases }, { issuances }];
      if (order === 'issuances first') streams.reverse();
      for (const stream of streams) register(store, stream);
    }
    return { query, readIssuance };
  }

  it('discovers retained fixture revocations only for the beneficiary after double replay and restart', async () => {
    await runWithContext(fixtureSystem, async () => {
      const worker = missedAwards(new Set(), [fixtureRows[0]]);
      const fixture = {
        owner: worker.issuanceStore.owner,
        resolveFixture: jest.fn(worker.resolveFixture),
      };
      // Capture a stale ISSUED response before the owner confirms the revocation.
      const issued: unknown = await worker.readIssuance(fixtureOrg, issuanceId);
      expect(issued).toMatchObject({ status: 'ISSUED' });
      const deliver = (status: 'REVOKED' | 'ISSUED') =>
        new RewardFixtureJournal(open(), fixtureEnv).dispatchIssuance(
          { ...scope, issuanceId, status },
          fixtureCutoff,
          fixture,
        );
      await expect(deliver('REVOKED')).resolves.toStrictEqual({
        status: 'RETAINED',
        addedPoints: 0,
      });
      const saved = open().readIssuances(fixtureOrg);
      await expect(deliver('REVOKED')).resolves.toStrictEqual({ status: 'REPLAY', addedPoints: 0 });
      await expect(deliver('REVOKED')).resolves.toStrictEqual({ status: 'REPLAY', addedPoints: 0 });
      worker.readIssuance.mockResolvedValueOnce(issued);
      await expect(deliver('ISSUED')).resolves.toStrictEqual({
        status: 'REFUSED',
        reason: 'SOURCE_UNCONFIRMED',
      });
      expect(open().readIssuances(fixtureOrg)).toBe(saved);
      expect(fixture.resolveFixture).not.toHaveBeenCalled();
    });
    await startReader();
    const { query, readIssuance } = restore();
    const owner = harness.api('fixture-owner');
    await owner
      .get(issuanceRevocations)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, retainedPage(issuanceId));
    await harness.api('fixture-peer').get(issuanceRevocations).expect(200, retainedPage());
    await harness.api('fixture-foreign').get(issuanceRevocations).expect(403);
    await owner
      .post(issuanceRevocation)
      .send({ issuanceId })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, retainedRevocation);
    await owner.post(issuancePath).send({ issuanceId }).expect(200, missing);
    await harness
      .api('fixture-peer')
      .post(issuanceRevocation)
      .send({ issuanceId })
      .expect(200, missingRevocation);
    await harness.api('fixture-foreign').post(issuanceRevocation).send({ issuanceId }).expect(403);
    await owner
      .post(issuanceOutcome)
      .send({ issuanceId })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, retainedOutcome);
    await harness
      .api('fixture-peer')
      .post(issuanceOutcome)
      .send({ issuanceId })
      .expect(200, missingOutcome);
    await harness.api('fixture-foreign').post(issuanceOutcome).send({ issuanceId }).expect(403);
    await owner.get(issuanceOutcomes).expect(200, {
      source: 'FIXTURE',
      items: [{ issuanceId, outcome: retainedRevocation.revocation }],
    });
    await harness.api('fixture-peer').get(issuanceOutcomes).expect(200, {
      source: 'FIXTURE',
      items: [],
    });
    await harness.api('fixture-foreign').get(issuanceOutcomes).expect(403);
    expect(query).not.toHaveBeenCalled();
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('restores a capped issuance breakdown and keeps the reduction separate from later revocation', async () => {
    await drain('ACTIVE', 2);
    await startReader();
    const store = open();
    const readIssuances = jest.fn(store.readIssuances);
    const saveIssuance = jest.fn(store.saveIssuance);
    const savePostings = jest.fn(store.savePostings);
    const saveRevocations = jest.fn(store.saveRevocations);
    const { query, readIssuance } = restore({
      ...store,
      readIssuances,
      saveIssuance,
      savePostings,
      saveRevocations,
    });
    const owner = harness.api('fixture-owner');
    const read = () =>
      owner
        .post(issuanceBreakdown)
        .send({ issuanceId })
        .expect('Cache-Control', 'private, no-store');
    const frozen = { grantPoints: '5', capReductionPoints: '2', originalPoints: '3' };
    const snapshot = () => runWithContext(fixtureSystem, () => store.readIssuances(fixtureOrg));
    const outcome = async (
      status: 'POSTED' | 'COMPENSATED',
      compensationPoints: string,
      remainingPoints: string,
    ): Promise<void> => {
      const before = snapshot();
      expect(before).toEqual(expect.any(String));
      readIssuances.mockClear();
      await owner
        .post(issuanceBreakdowns)
        .send({ issuanceIds: ['test-absent', issuanceId] })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: [
            { issuanceId: 'test-absent', statement: null },
            { issuanceId, statement: { ...frozen, compensationPoints, remainingPoints } },
          ],
        });
      expect(readIssuances.mock.calls).toStrictEqual([[fixtureOrg]]);
      expect(snapshot()).toBe(before);
      readIssuances.mockClear();
      await owner
        .post(issuanceOutcome)
        .send({ issuanceId })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          outcome: { status, ...frozen, compensationPoints, remainingPoints },
        });
      expect(readIssuances.mock.calls).toStrictEqual([[fixtureOrg]]);
      expect(snapshot()).toBe(before);
      readIssuances.mockClear();
      const receipt = await owner
        .post(issuanceReceipt)
        .send({ issuanceId })
        .expect('Cache-Control', 'private, no-store')
        .expect(200);
      expect(receipt.body).toStrictEqual(
        status === 'POSTED'
          ? missingReceipt
          : {
              source: 'FIXTURE',
              receipt: {
                receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
                status,
                ...frozen,
                compensationPoints,
                remainingPoints,
              },
            },
      );
      expect(readIssuances.mock.calls).toStrictEqual([[fixtureOrg]]);
      expect(snapshot()).toBe(before);
      readIssuances.mockClear();
      await owner
        .post(issuanceReceipts)
        .send({ issuanceIds: ['test-absent', issuanceId] })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: [
            { issuanceId: 'test-absent', receipt: null },
            { issuanceId, receipt: receipt.body.receipt },
          ],
        });
      expect(readIssuances.mock.calls).toStrictEqual([[fixtureOrg]]);
      expect(snapshot()).toBe(before);
      readIssuances.mockClear();
      await owner
        .post(issuanceOutcomes)
        .send({ issuanceIds: ['test-absent', issuanceId] })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: [
            { issuanceId: 'test-absent', outcome: null },
            { issuanceId, outcome: { status, ...frozen, compensationPoints, remainingPoints } },
          ],
        });
      expect(readIssuances.mock.calls).toStrictEqual([[fixtureOrg]]);
      expect(snapshot()).toBe(before);
      readIssuances.mockClear();
      await owner.get(issuanceOutcomes).expect(200, {
        source: 'FIXTURE',
        items: [
          { issuanceId, outcome: { status, ...frozen, compensationPoints, remainingPoints } },
        ],
      });
      expect(readIssuances.mock.calls).toStrictEqual([[fixtureOrg]]);
      expect(snapshot()).toBe(before);
    };
    await read().expect(200, {
      source: 'FIXTURE',
      statement: { ...frozen, compensationPoints: '0', remainingPoints: '3' },
    });
    await outcome('POSTED', '0', '3');
    await scanSavedAwards();
    await read().expect(200, {
      source: 'FIXTURE',
      statement: { ...frozen, compensationPoints: '-3', remainingPoints: '0' },
    });
    await outcome('COMPENSATED', '-3', '0');
    expect(saveIssuance).not.toHaveBeenCalled();
    expect(savePostings).not.toHaveBeenCalled();
    expect(saveRevocations).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
    expect(harness.tx.reward.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.createMany).not.toHaveBeenCalled();
  });

  function savedReceiptEvidence(query: jest.Mock) {
    return runWithContext(fixtureSystem, () => {
      const journal = new RewardFixtureJournal(open(), fixtureEnv);
      const restored = journal.restorePurchases(scope, { $queryRaw: query });
      const saved = restored?.checkpointTenant(scope);
      if (!restored || !saved?.postings[0]) throw new Error('Missing fixture posting');
      const posting = saved.postings[0];
      const rows = appliedReceiptEvidence(
        posting.purchase,
        fixtureRows[0].reversalId,
        posting.grants,
      );
      return { restored, saved, posting, rows };
    });
  }

  it('restores a buyer receipt from confirmed offsets while new awards remain disabled', async () => {
    await drain('ACTIVE');
    await startReader();
    const store = open();
    const reads = jest.spyOn(store, 'readPurchases');
    const mutations = (['create', 'replace', 'remove', 'savePostings'] as const).map((method) =>
      jest.spyOn(store, method),
    );
    const { query, readIssuance } = restore(store);
    const service = harness.app.get(RewardService);
    const receipt = () =>
      runWithContext(fixtureReader, () => service.myPurchaseCompensationReceipt(orderId));
    const readReceipt = () =>
      harness
        .api('fixture-owner')
        .post(purchaseReceipt)
        .send({ orderId })
        .expect('Cache-Control', 'private, no-store');
    const opening = runWithContext(fixtureReader, () => service.myPurchaseBreakdown(orderId, true));
    const lineRef = opening?.lines[0]?.lineRef;
    expect(lineRef).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt()).toBeNull();
    await readReceipt().expect(200, missingReceipt);
    expect(service.grantsEnabled).toBe(false);
    expect(service.purchasePostingAvailable).toBe(false);
    const absent = fixtureRows[1].purchase.orderId;
    const readBatch = (receipt: PersonalPurchaseCompensationReceipt | null) =>
      harness
        .api('fixture-owner')
        .post(purchaseReceipts)
        .send({ orderIds: [absent, orderId] })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: [
            { orderId: absent, receipt: null },
            { orderId, receipt },
          ],
        });
    await readBatch(null);
    expect(
      await runWithContext(fixtureSystem, () =>
        service.grantFor({
          organizationId: fixtureOrg,
          userId: fixtureUser,
          triggerEvent: 'ORDER_COMPLETED',
          sourceReference: absent,
          occurredAt: new Date('2026-03-01T00:00:00.000Z'),
          payload: {},
        }),
      ),
    ).toEqual([]);
    await scanSavedAwards();
    const confirmed = receipt();
    expect(confirmed).toStrictEqual({
      ...purchase,
      status: 'COMPENSATED',
      receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
      lines: [{ ...purchase, lineRef }],
    });
    const expected = { source: 'FIXTURE', receipt: confirmed };
    await readReceipt().expect(200, expected);
    reads.mockClear();
    await readBatch(confirmed);
    expect(reads.mock.calls).toEqual([[fixtureOrg]]);
    await scanSavedAwards();
    expect(receipt()).toStrictEqual(confirmed);
    await readReceipt().expect(200, expected);
    await readBatch(confirmed);
    runWithContext(fixtureReader, () => {
      expect(service.myPurchaseStatement(absent)).toBeNull();
      expect(service.myPurchaseCompensationReceipt(absent)).toBeNull();
    });
    expect(
      runWithContext({ ...fixtureReader, userId: 'USR-TEST-PEER' }, () =>
        service.myPurchaseCompensationReceipt(orderId),
      ),
    ).toBeNull();
    for (const write of mutations) expect(write).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
    expect(harness.tx.reward.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.createMany).not.toHaveBeenCalled();

    await harness.app.close();
    await startReader();
    const { query: freshQuery } = restore();
    expect(
      runWithContext(fixtureReader, () =>
        harness.app.get(RewardService).myPurchaseCompensationReceipt(orderId),
      ),
    ).toStrictEqual(confirmed);
    await readReceipt().expect(200, expected);
    await readBatch(confirmed);
    expect(freshQuery).not.toHaveBeenCalled();
    freshQuery.mockResolvedValueOnce(savedReceiptEvidence(freshQuery).rows);
    await harness
      .api('fixture-owner')
      .post(purchaseReceipt)
      .send({ reversalId: fixtureRows[0].reversalId })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, expected);
    expect(harness.app.get(RewardService).grantsEnabled).toBe(false);
  });

  it('rechecks reversal evidence on replay from one restored posting snapshot without writes', async () => {
    await drain();
    await startReader();
    const store = open();
    const reads = jest.spyOn(store, 'readPurchases');
    const mutations = (['create', 'replace', 'remove', 'savePostings'] as const).map((method) =>
      jest.spyOn(store, method),
    );
    const { query, readIssuance } = restore(store);
    const { rows } = savedReceiptEvidence(query);
    const service = harness.app.get(RewardService);
    const confirmed = runWithContext(fixtureReader, () =>
      service.myPurchaseCompensationReceipt(orderId),
    );
    expect(confirmed).toMatchObject({ status: 'COMPENSATED', netPoints: '0' });
    const reversalIds = [fixtureRows[1].reversalId, fixtureRows[0].reversalId];
    const recover = (receipt: PersonalPurchaseCompensationReceipt | null) =>
      harness
        .api('fixture-owner')
        .post(purchaseReceipts)
        .send({ reversalIds })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, { source: 'FIXTURE', items: [{ receipt: null }, { receipt }] });
    reads.mockClear();
    for (const receipt of [confirmed, confirmed, null, confirmed]) {
      query.mockResolvedValueOnce([]).mockResolvedValueOnce(receipt ? rows : []);
      await recover(receipt);
      expect(reads.mock.calls).toEqual([[fixtureOrg]]);
      expect(query).toHaveBeenCalledTimes(reversalIds.length);
      reads.mockClear();
      query.mockClear();
    }
    expect(service.grantsEnabled).toBe(false);
    expect(service.purchasePostingAvailable).toBe(false);
    for (const write of mutations) expect(write).not.toHaveBeenCalled();
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
    expect(harness.tx.reward.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.createMany).not.toHaveBeenCalled();
  });

  it('withholds the receipt when legacy offsets balance without grant-bound confirmation', async () => {
    await drain();
    const query = jest.fn();
    const { restored, saved, posting: original, rows } = savedReceiptEvidence(query);
    const { compensationRef, ...posting } = original;
    expect(compensationRef).toMatch(/^[a-f0-9]{64}$/);
    const legacy = runWithContext(fixtureSystem, () =>
      restored.restoreForEvidence(scope, { ...saved, postings: [posting] }),
    );
    if (!legacy) throw new Error('Missing legacy posting');
    const simulation = new PurchasePostingSimulation(jest.fn(), jest.fn(), legacy);
    harness = await start(enabled, RewardService, undefined, simulation);
    const owner = harness.api('fixture-owner');
    await owner.post(purchasePath).send({ orderId }).expect(200, {
      source: 'FIXTURE',
      statement: purchase,
    });
    await owner
      .post(purchaseReceipt)
      .send({ orderId })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, missingReceipt);
    await owner
      .post(purchaseReceipts)
      .send({ orderIds: [orderId] })
      .expect(200, { source: 'FIXTURE', items: [{ orderId, receipt: null }] });
    expect(query).not.toHaveBeenCalled();
    query.mockResolvedValueOnce(rows);
    await owner
      .post(purchaseReceipt)
      .send({ reversalId: fixtureRows[0].reversalId })
      .expect(200, missingReceipt);
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('serves signed offsets after queue drain on a fresh instance without awarding points', async () => {
    await drain();
    await startReader();
    const { query, readIssuance } = restore();
    const owner = harness.api('fixture-owner');
    await owner
      .post(purchasePath)
      .send({ orderId })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { source: 'FIXTURE', statement: purchase });
    await owner
      .post(purchaseBreakdown)
      .send({ orderId })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { source: 'FIXTURE', statement: { ...purchase, lines: [purchase] } });
    await owner
      .post(issuancePath)
      .send({ issuanceId })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { source: 'FIXTURE', statement: issuance });
    // A statement-only reader has no eligibility resolver.
    await owner
      .post(issuanceHistory + '/eligibility')
      .send({ issuanceId })
      .expect(403);
    await owner
      .post(purchaseHistory)
      .send({})
      .expect(200, {
        source: 'FIXTURE',
        items: [{ orderId, ...purchase }],
      });
    await owner.get(issuanceHistory).expect(200, {
      source: 'FIXTURE',
      history: [{ issuanceId, originalPoints: 5, compensationPoints: -5, remainingPoints: 0 }],
      summary: issuance,
    });
    expect(query).not.toHaveBeenCalled();
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    const actual = await owner.get(root + '/me').expect(200);
    expect(actual.body).toMatchObject({ balance: null, rewards: [] });
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
    expect(harness.tx.reward.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.createMany).not.toHaveBeenCalled();
  });

  it('keeps positive simulated points separate from the caller’s actual standing across restarts', async () => {
    await drain('ACTIVE');
    await startReader();
    restore();
    const owner = harness.api('fixture-owner');
    const order = await owner
      .post(purchasePath)
      .send({ orderId })
      .expect(200, {
        source: 'FIXTURE',
        statement: { originalPoints: '5', compensationPoints: '0', netPoints: '5' },
      });
    const award = await owner
      .post(issuancePath)
      .send({ issuanceId })
      .expect(200, {
        source: 'FIXTURE',
        statement: { originalPoints: '5', compensationPoints: '0', remainingPoints: '5' },
      });
    const history = await owner.get(issuanceOutcomes).expect(200, {
      source: 'FIXTURE',
      items: [
        {
          issuanceId,
          outcome: {
            status: 'POSTED',
            grantPoints: '5',
            capReductionPoints: '0',
            originalPoints: '5',
            compensationPoints: '0',
            remainingPoints: '5',
          },
        },
      ],
    });
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    const actual = await owner.get(root + '/me').expect(200);
    expect(actual.body).toMatchObject({ balance: null, rewards: [] });
    expect(harness.enqueue).not.toHaveBeenCalled();
    expect(harness.tx.reward.create).not.toHaveBeenCalled();
    await harness.app.close();
    await startReader();
    const next = harness.api('fixture-owner');
    await next.post(purchasePath).send({ orderId }).expect(403);
    await next.post(issuancePath).send({ issuanceId }).expect(403);
    await next.get(issuanceOutcomes).expect(403);
    restore();
    await next.post(purchasePath).send({ orderId }).expect(200, order.body);
    await next.post(issuancePath).send({ issuanceId }).expect(200, award.body);
    await next.get(issuanceOutcomes).expect(200, history.body);
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    const standing = await next.get(root + '/me').expect(200);
    expect(standing.body).toMatchObject({ balance: null, rewards: [] });
    expect(harness.tx.reward.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.createMany).not.toHaveBeenCalled();
  });

  it('keeps owner outcomes in review order and distinguishes disabled rules from missing evidence', async () => {
    await drain();
    const posted = fixtureRows[1].purchase;
    const order = (digit: string, userId = fixtureUser): typeof posted => ({
      ...scope,
      userId,
      orderId: 'ORD_' + digit.repeat(26),
      settlementId: 'STL_' + digit.repeat(26),
    });
    const disabled = order('3');
    const peer = order('4', 'USR-TEST-PEER');
    const unavailable = order('5');
    const worker = missedAwards(
      new Set(),
      [posted, disabled, peer].map((purchase) => ({ ...fixtureRows[1], purchase })),
    );
    const restored = await runWithContext(fixtureSystem, async () => {
      const history = worker.reopenPurchases(new RewardFixtureJournal(open(), fixtureEnv));
      const completion = retainedRecord(posted).payload;
      expect(await worker.purchases.deliver(completion)).toEqual({ addedPoints: 5 });
      expect(await worker.purchases.deliver(completion)).toEqual({ addedPoints: 0 });
      expect(await worker.purchases.deliver(retainedRecord(unavailable).payload)).toBeNull();
      const noRule = new PurchasePostingSimulation(
        async ({ organizationId, userId, orderId: sourceReference }, claim) => {
          if (!claim) return null;
          return {
            settlementId: claim.settlementId,
            decision: { eligible: false, reason: 'NO_ELIGIBLE_RULE' },
            evaluation: {
              organizationId,
              triggerEvent: 'ORDER_COMPLETED',
              sourceReference,
              origin: 'EVENT',
              outcome: 'NO_RULE',
              subjectUserId: userId,
              ruleIds: [],
            },
            details: [],
          };
        },
        jest.fn(),
        history,
        worker.resolveSettlement,
      );
      for (const target of [disabled, peer, disabled])
        expect(await noRule.deliver(retainedRecord(target).payload)).toEqual({
          status: 'REFUSED',
          reason: 'NO_ELIGIBLE_RULE',
        });
      return history.restoreForEvidence(scope, history.checkpointTenant(scope));
    });
    if (!restored) throw new Error('Missing mixed purchase checkpoint');
    worker.reopenPurchases(restored);
    harness = await start(enabled, RewardService, undefined, worker.purchases);
    worker.query.mockClear();
    worker.resolveSettlement.mockClear();
    const orderIds = [peer.orderId, posted.orderId, disabled.orderId, unavailable.orderId, orderId];
    const result = await harness
      .api('fixture-owner')
      .post(purchaseOutcomeBatch)
      .send({ orderIds })
      .expect(200);
    const refused = { eligible: false, status: 'NO_ELIGIBLE_RULE', addedPoints: '0' };
    expect(result.body).toStrictEqual({
      source: 'FIXTURE',
      items: [
        { orderId: peer.orderId, outcome: null },
        {
          orderId: posted.orderId,
          outcome: {
            eligible: true,
            status: 'POSTED',
            grantCount: 1,
            originalPoints: '5',
            compensationPoints: '0',
            netPoints: '5',
          },
        },
        { orderId: disabled.orderId, outcome: refused },
        { orderId: unavailable.orderId, outcome: null },
        {
          orderId,
          outcome: {
            ...purchase,
            eligible: true,
            status: 'COMPENSATED',
            grantCount: 1,
            receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
        },
      ],
    });
    await harness
      .api('fixture-peer')
      .post(purchaseOutcomeBatch)
      .send({ orderIds })
      .expect(200, {
        source: 'FIXTURE',
        items: orderIds.map((id) => ({
          orderId: id,
          outcome: id === peer.orderId ? refused : null,
        })),
      });
    expect(worker.query).not.toHaveBeenCalled();
    expect(worker.resolveSettlement).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('reads one purchase snapshot per batch and offsets a late refund only once after replay', async () => {
    await drain('ACTIVE');
    await startReader();
    const store = open();
    const reads = jest.spyOn(store, 'readPurchases');
    const mutations = (['create', 'replace', 'remove', 'savePostings'] as const).map((method) =>
      jest.spyOn(store, method),
    );
    const { query, readIssuance } = restore(store);
    const owner = harness.api('fixture-owner');
    const absent = fixtureRows[1].purchase.orderId;
    const checkBatch = async (statement: typeof purchase): Promise<void> => {
      const outcomes = await owner
        .post(purchaseOutcomes)
        .send({})
        .expect('Cache-Control', 'private, no-store')
        .expect(200);
      expect(outcomes.body).toStrictEqual({
        source: 'FIXTURE',
        items: [
          {
            orderId,
            outcome: {
              ...statement,
              grantCount: 1,
              eligible: true,
              ...(statement.compensationPoints === '0'
                ? { status: 'POSTED' }
                : { status: 'COMPENSATED', receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/) }),
            },
          },
        ],
      });
      expect(reads.mock.calls).toEqual([[fixtureOrg]]);
      reads.mockClear();
      await owner
        .post(purchaseOutcome)
        .send({ orderId })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, { source: 'FIXTURE', outcome: outcomes.body.items[0].outcome });
      expect(reads.mock.calls).toEqual([[fixtureOrg]]);
      reads.mockClear();
      await owner
        .post(purchaseOutcomeBatch)
        .send({ orderIds: [absent, orderId] })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: [{ orderId: absent, outcome: null }, outcomes.body.items[0]],
        });
      expect(reads.mock.calls).toEqual([[fixtureOrg]]);
      reads.mockClear();
      await owner
        .post(purchaseBreakdowns)
        .send({ orderIds: [absent, orderId] })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: [
            { orderId: absent, statement: null },
            { orderId, statement: { ...statement, lines: [statement] } },
          ],
        });
      expect(reads.mock.calls).toEqual([[fixtureOrg]]);
      reads.mockClear();
      await owner
        .post(purchaseStatements)
        .send({ orderIds: [absent, orderId] })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: [
            { orderId: absent, statement: null },
            { orderId, statement },
          ],
        });
      expect(reads.mock.calls).toEqual([[fixtureOrg]]);
      reads.mockClear();
    };
    await checkBatch({ originalPoints: '5', compensationPoints: '0', netPoints: '5' });
    await scanSavedAwards();
    await checkBatch(purchase);
    await scanSavedAwards();
    await checkBatch(purchase);
    for (const write of mutations) expect(write).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('pins issuance statements across a late revocation and shows one offset on refresh and replay', async () => {
    const worker = missedAwards();
    const secondId = fixtureRows[1].award.issuanceId;
    const deliver = (id: string, status: 'ISSUED' | 'REVOKED') =>
      runWithContext(fixtureSystem, () =>
        new RewardFixtureJournal(open(), fixtureEnv).dispatchIssuance(
          { ...scope, issuanceId: id, status },
          fixtureCutoff,
          { owner: worker.issuanceStore.owner, resolveFixture: worker.resolveFixture },
        ),
      );
    for (const id of [issuanceId, secondId]) {
      await expect(deliver(id, 'ISSUED')).resolves.toMatchObject({
        status: 'SIMULATED',
        addedPoints: 5,
      });
    }
    const snapshot = () => runWithContext(fixtureSystem, () => open().readIssuances(fixtureOrg));
    const active = snapshot();
    expect(active).toEqual(expect.any(String));
    worker.readIssuance.mockRejectedValueOnce(new Error('private outage'));
    await expect(deliver(secondId, 'REVOKED')).resolves.toStrictEqual({
      status: 'REFUSED',
      reason: 'UPSTREAM_UNAVAILABLE',
    });
    expect(snapshot()).toBe(active);
    await startReader();
    const store = open();
    const reads = jest.spyOn(store, 'readIssuances');
    const writes = (['saveIssuance', 'savePostings', 'saveRevocations'] as const).map((method) =>
      jest.spyOn(store, method),
    );
    const { query, readIssuance } = restore(store);
    const posted = { originalPoints: '5', compensationPoints: '0', remainingPoints: '5' };
    const checkBatch = async (second: typeof issuance): Promise<void> => {
      const before = snapshot();
      reads.mockClear();
      await harness
        .api('fixture-owner')
        .post(issuanceStatements)
        .send({ issuanceIds: [issuanceId, secondId] })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: [
            { issuanceId, statement: posted },
            { issuanceId: secondId, statement: second },
          ],
        });
      expect(reads.mock.calls).toStrictEqual([[fixtureOrg]]);
      expect(snapshot()).toBe(before);
    };
    await expect(deliver(secondId, 'REVOKED')).resolves.toStrictEqual({
      status: 'SIMULATED',
      addedPoints: -5,
    });
    // The first read captured the active journal. A second read would see the new offset.
    reads.mockReturnValueOnce(active);
    await checkBatch(posted);
    await checkBatch(issuance);
    await expect(deliver(secondId, 'REVOKED')).resolves.toStrictEqual({
      status: 'REPLAY',
      addedPoints: 0,
    });
    await checkBatch(issuance);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('validates issuance statement, breakdown and receipt batches before restoring the journal', async () => {
    await startReader();
    const store = open();
    const reads = jest.spyOn(store, 'readIssuances');
    restore(store);
    const service = harness.app.get(RewardService);
    for (const ids of [
      [],
      [issuanceId, issuanceId],
      [issuanceId, 'bad/id'],
      ['a', 'b', 'c', 'd', 'e', 'f'],
    ]) {
      expect(() => runWithContext(fixtureReader, () => service.myIssuanceStatements(ids))).toThrow(
        expect.objectContaining({ code: 'VALIDATION_FAILED' }),
      );
      expect(() => runWithContext(fixtureReader, () => service.myIssuanceBreakdowns(ids))).toThrow(
        expect.objectContaining({ code: 'VALIDATION_FAILED' }),
      );
      expect(() =>
        runWithContext(fixtureReader, () => service.myIssuanceCompensationReceipts(ids)),
      ).toThrow(expect.objectContaining({ code: 'VALIDATION_FAILED' }));
    }
    expect(reads).not.toHaveBeenCalled();
  });

  it('rejects invalid batches and scope overrides before reading the purchase journal', async () => {
    await startReader();
    const store = open();
    const reads = jest.spyOn(store, 'readPurchases');
    restore(store);
    const owner = harness.api('fixture-owner');
    const oversized = Array.from({ length: 6 }, (_, i) => `ORD_${String(i + 1).padStart(26, '0')}`);
    for (const body of [
      {},
      { orderIds: orderId },
      { orderIds: [] },
      { orderIds: [orderId, 'bad'] },
      { orderIds: [orderId, orderId] },
      { orderIds: oversized },
      { orderIds: [orderId], organizationId: tenantB },
      { orderIds: [orderId], userId: fixtureUser },
    ]) {
      await owner.post(purchaseStatements).send(body).expect(400);
      await owner.post(purchaseBreakdowns).send(body).expect(400);
      await owner.post(purchaseOutcomeBatch).send(body).expect(400);
      await owner.post(purchaseReceipts).send(body).expect(400);
    }
    await owner
      .post(purchaseReceipts)
      .send({ orderIds: [orderId], reversalId: fixtureRows[0].reversalId })
      .expect(400);
    await owner
      .post(purchaseReceipts)
      .query({ userId: fixtureUser })
      .send({ orderIds: [orderId] })
      .expect(400);
    for (const extra of [{ cursor: orderId }, { limit: 1 }, { includeLineRefs: true }])
      await owner
        .post(purchaseOutcomeBatch)
        .send({ orderIds: [orderId], ...extra })
        .expect(400);
    await owner
      .post(purchaseOutcomeBatch)
      .query({ userId: fixtureUser })
      .send({ orderIds: [orderId] })
      .expect(400);
    for (const includeLineRefs of [null, 1, 'true', [true]]) {
      await owner
        .post(purchaseBreakdowns)
        .send({ orderIds: [orderId], includeLineRefs })
        .expect(400);
    }
    await owner
      .post(purchaseBreakdowns)
      .query({ includeLineRefs: true })
      .send({ orderIds: [orderId] })
      .expect(400);
    await owner
      .post(purchaseStatements)
      .send({ orderIds: [orderId], includeLineRefs: true })
      .expect(400);
    const service = harness.app.get(RewardService);
    for (const ids of [[], [orderId, 'bad'], [orderId, orderId], oversized]) {
      expect(() => runWithContext(fixtureReader, () => service.myPurchaseStatements(ids))).toThrow(
        expect.objectContaining({ code: 'VALIDATION_FAILED' }),
      );
      expect(() => runWithContext(fixtureReader, () => service.myPurchaseBreakdowns(ids))).toThrow(
        expect.objectContaining({ code: 'VALIDATION_FAILED' }),
      );
      expect(() => runWithContext(fixtureReader, () => service.myPurchaseOutcomes(ids))).toThrow(
        expect.objectContaining({ code: 'VALIDATION_FAILED' }),
      );
      expect(() =>
        runWithContext(fixtureReader, () => service.myPurchaseCompensationReceipts(ids)),
      ).toThrow(expect.objectContaining({ code: 'VALIDATION_FAILED' }));
    }
    await owner
      .post(purchaseStatements)
      .query({ limit: 1 })
      .send({ orderIds: [orderId] })
      .expect(400);
    expect(reads).not.toHaveBeenCalled();
  });

  it('rejects invalid or mixed receipt selectors before fixture or reversal reads', async () => {
    await startReader();
    const store = open();
    const reads = jest.spyOn(store, 'readPurchases');
    const { query } = restore(store);
    const service = harness.app.get(RewardService);
    const owner = harness.api('fixture-owner');
    const reversalId = fixtureRows[0].reversalId;
    const oversized = Array.from({ length: 6 }, (_, i) => `SRV_${String(i + 1).padStart(26, '0')}`);
    for (const reversalIds of [[], [reversalId, orderId], [reversalId, reversalId], oversized]) {
      await owner.post(purchaseReceipts).send({ reversalIds }).expect(400);
      await expect(
        runWithContext(fixtureReader, () =>
          service.myPurchaseCompensationReceiptsByReversal(reversalIds),
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    }
    const batch = { reversalIds: [reversalId] };
    for (const body of [
      { reversalIds: reversalId },
      { ...batch, orderIds: [orderId] },
      { ...batch, orderId },
      { ...batch, userId: fixtureUser },
      { ...batch, organizationId: tenantB },
      { ...batch, includePending: true },
    ]) {
      await owner.post(purchaseReceipts).send(body).expect(400);
    }
    await owner.post(purchaseReceipts).query({ includePending: true }).send(batch).expect(400);
    expect(reads).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each(registrations)('shows peer compensation exactly once when due (%s)', async (order) => {
    await drain('ACTIVE');
    await startReader();
    const store = open();
    const mutations = (['create', 'replace', 'remove', 'savePostings'] as const).map((method) =>
      jest.spyOn(store, method),
    );
    const pending = jest.spyOn(store, 'read');
    const revokedAt = new Date('2026-04-01T00:00:00Z');
    let instant = new Date(revokedAt.getTime() - 1);
    const clock = jest.fn(() => instant);
    const { query, readIssuance } = restore(store, clock, order);
    expect(clock).not.toHaveBeenCalled();
    const owner = harness.api('fixture-owner');
    const readOwner = async () => ({
      purchase: (await owner.post(purchasePath).send({ orderId }).expect(200)).body,
      orders: (await owner.post(purchaseHistory).send({}).expect(200)).body,
      issuance: (await owner.post(issuancePath).send({ issuanceId }).expect(200)).body,
      awards: (await owner.get(issuanceHistory).expect(200)).body,
    });
    const activePurchase = { originalPoints: '5', compensationPoints: '0', netPoints: '5' };
    const activeIssuance = { originalPoints: '5', compensationPoints: '0', remainingPoints: '5' };
    expect(await readOwner()).toEqual({
      purchase: { source: 'FIXTURE', statement: activePurchase },
      orders: { source: 'FIXTURE', items: [{ orderId, ...activePurchase }] },
      issuance: { source: 'FIXTURE', statement: activeIssuance },
      awards: {
        source: 'FIXTURE',
        history: [{ issuanceId, originalPoints: 5, compensationPoints: 0, remainingPoints: 5 }],
        summary: activeIssuance,
      },
    });
    expect(clock).toHaveBeenCalledTimes(2);
    const compensated = {
      purchase: { source: 'FIXTURE', statement: purchase },
      orders: { source: 'FIXTURE', items: [{ orderId, ...purchase }] },
      issuance: { source: 'FIXTURE', statement: issuance },
      awards: {
        source: 'FIXTURE',
        history: [{ issuanceId, originalPoints: 5, compensationPoints: -5, remainingPoints: 0 }],
        summary: issuance,
      },
    };
    await scanSavedAwards();
    // The peer has persisted a cancellation one millisecond ahead of this worker.
    await owner.post(issuancePath).send({ issuanceId }).expect(403);
    await owner.get(issuanceHistory).expect(403);
    expect(clock).toHaveBeenCalledTimes(4);
    instant = revokedAt;
    expect(await readOwner()).toEqual(compensated);
    await scanSavedAwards();
    expect(await readOwner()).toEqual(compensated);
    expect(clock).toHaveBeenCalledTimes(8);
    for (const write of mutations) expect(write).not.toHaveBeenCalled();
    expect(pending).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('pins the sampled time before reading the journal and refuses later clock failures', async () => {
    await drain();
    await startReader();
    const store = open();
    const instant = new Date(fixtureCutoff);
    const clock = jest.fn(() => instant);
    const read = store.readIssuances.bind(store);
    const reads = jest.spyOn(store, 'readIssuances').mockImplementationOnce((organizationId) => {
      instant.setTime(NaN);
      return read(organizationId);
    });
    restore(store, clock);
    const user = harness.api('fixture-owner');
    const expected = { source: 'FIXTURE', statement: issuance };
    await user.post(issuancePath).send({ issuanceId }).expect(200, expected);

    const invalid = await user.post(issuancePath).send({ issuanceId }).expect(403);
    const privateText = 'private-clock-failure';
    clock.mockImplementationOnce(() => {
      throw new Error(privateText);
    });
    const unavailable = await user.get(issuanceHistory).expect(403);
    for (const response of [invalid, unavailable]) {
      expectNotDisclosed(response.body, [privateText, issuanceId, fixtureOrg, fixtureUser]);
    }
    await user.post(purchasePath).send({ orderId }).expect(200);
    expect(reads).toHaveBeenCalledTimes(1);
    instant.setTime(fixtureCutoff.getTime());
    await user.post(issuancePath).send({ issuanceId }).expect(200, expected);
    expect(clock).toHaveBeenCalledTimes(4);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('keeps the registered cutoff when a peer saves a later revocation', async () => {
    await drain('ACTIVE');
    await startReader();
    const store = open();
    const asOf = retainedRecord(fixtureRows[0].purchase).createdAt;
    restore(store, asOf);
    const owner = harness.api('fixture-owner');
    await owner
      .post(issuancePath)
      .send({ issuanceId })
      .expect(200, {
        source: 'FIXTURE',
        statement: { originalPoints: '5', compensationPoints: '0', remainingPoints: '5' },
      });

    asOf.setTime(fixtureCutoff.getTime());
    register(store, { purchases: { $queryRaw: jest.fn() } });
    await scanSavedAwards();
    await owner.post(issuancePath).send({ issuanceId }).expect(403);
    await owner.get(issuanceHistory).expect(403);
    register(store, {
      issuances: {
        owner: { profile: enabled, readIssuance: jest.fn() },
        asOf: fixtureCutoff,
      },
    });
    await owner
      .post(issuancePath)
      .send({ issuanceId })
      .expect(200, { source: 'FIXTURE', statement: issuance });
    await owner
      .post(purchasePath)
      .send({ orderId })
      .expect(200, { source: 'FIXTURE', statement: purchase });
  });

  it.each(['store', 'worker', 'role grant', 'profile'])(
    'does not carry a purchase reader across a change of %s',
    async (change) => {
      await drain();
      await startReader();
      const store = open();
      const purchases = jest.spyOn(store, 'readPurchases');
      register(store, { purchases: { $queryRaw: jest.fn() } });
      const owner = harness.api('fixture-owner');
      const next = change === 'store' ? open() : store;
      const nextPurchases = jest.spyOn(next, 'readPurchases');
      const worker = {
        ...fixtureSystem,
        requestId: change === 'worker' ? 'other-worker' : fixtureSystem.requestId,
        roles: change === 'role grant' ? [...fixtureSystem.roles] : fixtureSystem.roles,
      };
      if (change === 'profile') {
        Object.assign(harness.app.get<EconomicEnv>(ENV), {
          RASTA_PROVINCE_PROFILE: loadProvinceProfile({
            RASTA_PROVINCE_PROFILE: profile('parts', 'insurance', 'rewards', 'inventory'),
          }),
        });
        await owner.post(purchasePath).send({ orderId }).expect(403);
      }
      register(
        next,
        {
          issuances: { owner: { profile: enabled, readIssuance: jest.fn() }, asOf: fixtureCutoff },
        },
        worker,
      );
      await owner.post(purchasePath).send({ orderId }).expect(403);
      await owner.post(purchaseHistory).send({}).expect(403);
      expect(purchases).not.toHaveBeenCalled();
      expect(nextPurchases).not.toHaveBeenCalled();
      await owner
        .post(issuancePath)
        .send({ issuanceId })
        .expect(200, { source: 'FIXTURE', statement: issuance });
    },
  );

  it('refuses a carried issuance reader if its owner profile changes', async () => {
    await drain();
    await startReader();
    const store = open();
    const issuances = jest.spyOn(store, 'readIssuances');
    const modules: string[] = [...fixtureEnv.RASTA_PROVINCE_PROFILE.modules];
    const owner = {
      profile: { ...fixtureEnv.RASTA_PROVINCE_PROFILE, modules },
      readIssuance: jest.fn(),
    };
    const clock = jest.fn(() => fixtureCutoff);
    register(store, { issuances: { owner, asOf: clock } });
    register(store, { purchases: { $queryRaw: jest.fn() } });
    modules.push('inventory');
    const user = harness.api('fixture-owner');
    await user.post(issuancePath).send({ issuanceId }).expect(403);
    await user.get(issuanceHistory).expect(403);
    expect(issuances).not.toHaveBeenCalled();
    expect(clock).not.toHaveBeenCalled();
    await user.post(purchasePath).send({ orderId }).expect(200);
  });

  it.each(['owner', 'reader'])(
    'rejects a replaced %s during clock evaluation even with the same profile',
    async (change) => {
      await drain();
      await startReader();
      const clock = jest.fn(() => fixtureCutoff);
      const readIssuance = jest.fn();
      const owner = { profile: enabled, readIssuance };
      const issuances = { owner, asOf: clock };
      register(open(), { issuances });
      clock.mockImplementationOnce(() => {
        if (change === 'owner') issuances.owner = { ...owner };
        else owner.readIssuance = jest.fn();
        return fixtureCutoff;
      });
      const user = harness.api('fixture-owner');
      await user.post(issuancePath).send({ issuanceId }).expect(403);
      await user.get(issuanceHistory).expect(403);
      expect(clock).toHaveBeenCalledTimes(1);
      expect(readIssuance).not.toHaveBeenCalled();
      expect(issuances.owner.readIssuance).not.toHaveBeenCalled();
    },
  );

  it('does not reauthorize a revoked issuance reader on the next purchase registration', async () => {
    await drain();
    await startReader();
    const store = open();
    const issuances = jest.spyOn(store, 'readIssuances');
    const roles = [...fixtureSystem.roles];
    const worker = { ...fixtureSystem, roles };
    const clock = jest.fn(() => fixtureCutoff);
    register(
      store,
      { issuances: { owner: { profile: enabled, readIssuance: jest.fn() }, asOf: clock } },
      worker,
    );
    roles.length = 0;
    const owner = harness.api('fixture-owner');
    await owner.get(issuanceHistory).expect(403);
    const purchases = { $queryRaw: jest.fn() };
    expect(() => register(store, { purchases }, worker)).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' }),
    );
    register(store, { purchases });
    await owner.post(issuancePath).send({ issuanceId }).expect(403);
    await owner.get(issuanceHistory).expect(403);
    expect(issuances).not.toHaveBeenCalled();
    expect(clock).not.toHaveBeenCalled();
    await owner.post(purchasePath).send({ orderId }).expect(200);
  });

  it('clears both readers on empty registration without reviving an omitted stream', async () => {
    await drain();
    await startReader();
    const store = open();
    restore(store);
    register(store, {});
    const owner = harness.api('fixture-owner');
    await owner.post(purchaseHistory).send({}).expect(403);
    await owner.get(issuanceHistory).expect(403);
    register(store, { purchases: { $queryRaw: jest.fn() } });
    await owner.get(issuanceHistory).expect(403);
    await owner.post(purchasePath).send({ orderId }).expect(200);
  });

  it('hides another owner’s records like absent records and never shares the tenant snapshot', async () => {
    await drain('ACTIVE');
    await startReader();
    restore(open(), fixtureCutoff, 'purchases first');
    await scanSavedAwards();
    const peer = harness.api('fixture-peer');
    await peer.post(purchasePath).send({ orderId }).expect(200, missing);
    await peer.post(purchaseBreakdown).send({ orderId }).expect(200, missing);
    await peer.post(issuancePath).send({ issuanceId }).expect(200, missing);
    await peer.post(issuanceBreakdown).send({ issuanceId }).expect(200, missing);
    await peer.post(purchaseHistory).send({}).expect(200, { source: 'FIXTURE', items: [] });
    await peer.get(issuanceHistory).expect(200, {
      source: 'FIXTURE',
      history: [],
      summary: { originalPoints: '0', compensationPoints: '0', remainingPoints: '0' },
    });
    const owner = harness.api('fixture-owner');
    await owner
      .post(purchasePath)
      .send({ orderId: fixtureRows[1].purchase.orderId })
      .expect(200, missing);
    await owner
      .post(issuancePath)
      .send({ issuanceId: fixtureRows[1].award.issuanceId })
      .expect(200, missing);
    const foreign = harness.api('fixture-foreign');
    await foreign.post(purchasePath).send({ orderId }).expect(403);
    await foreign
      .post(purchaseOutcomeBatch)
      .send({ orderIds: [orderId] })
      .expect(403);
    await foreign
      .post(purchaseStatements)
      .send({ orderIds: [orderId] })
      .expect(403);
    await foreign.post(purchaseBreakdown).send({ orderId }).expect(403);
    await foreign
      .post(purchaseBreakdowns)
      .send({ orderIds: [orderId], includeLineRefs: true })
      .expect(403);
    await foreign.post(issuancePath).send({ issuanceId }).expect(403);
    await foreign
      .post(issuanceStatements)
      .send({ issuanceIds: [issuanceId] })
      .expect(403);
    await foreign.post(issuanceBreakdown).send({ issuanceId }).expect(403);
    await foreign
      .post(issuanceBreakdowns)
      .send({ issuanceIds: [issuanceId] })
      .expect(403);
    await foreign
      .post(issuanceReceipts)
      .send({ issuanceIds: [issuanceId] })
      .expect(403);
    await foreign.post(purchaseHistory).send({}).expect(403);
    await foreign.get(issuanceHistory).expect(403);
    expect(harness.storage).not.toHaveBeenCalled();
  });

  it('invalidates stale and unavailable history independently of the other stream', async () => {
    await drain();
    harness = await start(
      enabled,
      RewardService,
      issuancePostingFixtureProvider({ profile: enabled, readIssuance: jest.fn() }),
      missedAwards().purchases,
      { NODE_ENV: 'test' },
    );
    const owner = harness.api('fixture-owner');
    await owner.post(purchasePath).send({ orderId }).expect(200, missing);
    await owner.post(issuancePath).send({ issuanceId }).expect(200, missing);
    const store = open();
    const purchases = jest.spyOn(store, 'readPurchases');
    const issuances = jest.spyOn(store, 'readIssuances');
    restore(store, fixtureCutoff, 'issuances first');
    await owner
      .post(purchasePath)
      .send({ orderId })
      .expect(200, { source: 'FIXTURE', statement: purchase });
    expect(issuances).not.toHaveBeenCalled();
    purchases.mockReturnValue(undefined);
    await owner.post(purchasePath).send({ orderId }).expect(403);
    await owner
      .post(purchaseOutcomeBatch)
      .send({ orderIds: [orderId] })
      .expect(403);
    await owner
      .post(purchaseStatements)
      .send({ orderIds: [orderId] })
      .expect(403);
    await owner.post(purchaseBreakdown).send({ orderId }).expect(403);
    await owner
      .post(purchaseBreakdowns)
      .send({ orderIds: [orderId], includeLineRefs: true })
      .expect(403);
    await owner.post(purchaseHistory).send({}).expect(403);
    purchases.mockRestore();
    expect(issuances).not.toHaveBeenCalled();
    await owner
      .post(issuancePath)
      .send({ issuanceId })
      .expect(200, { source: 'FIXTURE', statement: issuance });
    issuances.mockReturnValue(null);
    await owner.post(issuancePath).send({ issuanceId }).expect(403);
    await owner.get(issuanceHistory).expect(403);
    await owner
      .post(purchasePath)
      .send({ orderId })
      .expect(200, { source: 'FIXTURE', statement: purchase });
    expect(harness.storage).not.toHaveBeenCalled();
  });

  it('refuses unreadable or corrupt histories on restart without disclosing their contents', async () => {
    await drain();
    await startReader();
    const privateText = 'private-fixture-content';
    restore({
      ...open(),
      readPurchases: () => {
        throw new Error(privateText);
      },
      readIssuances: () => privateText,
    });
    const owner = harness.api('fixture-owner');
    const order = await owner.post(purchasePath).send({ orderId }).expect(403);
    const orderReceipt = await owner.post(purchaseReceipt).send({ orderId }).expect(403);
    const orderReceipts = await owner
      .post(purchaseReceipts)
      .send({ orderIds: [orderId] })
      .expect(403);
    const award = await owner.post(issuancePath).send({ issuanceId }).expect(403);
    const statements = await owner
      .post(issuanceStatements)
      .send({ issuanceIds: [issuanceId] })
      .expect(403);
    const breakdown = await owner.post(issuanceBreakdown).send({ issuanceId }).expect(403);
    const breakdowns = await owner
      .post(issuanceBreakdowns)
      .send({ issuanceIds: [issuanceId] })
      .expect(403);
    const outcome = await owner.post(issuanceOutcome).send({ issuanceId }).expect(403);
    const receipt = await owner.post(issuanceReceipt).send({ issuanceId }).expect(403);
    const receipts = await owner
      .post(issuanceReceipts)
      .send({ issuanceIds: [issuanceId] })
      .expect(403);
    const outcomes = await owner
      .post(issuanceOutcomes)
      .send({ issuanceIds: [issuanceId] })
      .expect(403);
    const revocation = await owner.post(issuanceRevocation).send({ issuanceId }).expect(403);
    const revocations = await owner.get(issuanceRevocations).expect(403);
    const revoked = await owner.get(revokedOutcomes).expect(403);
    const history = await owner.get(issuanceOutcomes).expect(403);
    for (const response of [
      order,
      orderReceipt,
      orderReceipts,
      award,
      statements,
      breakdown,
      breakdowns,
      outcome,
      receipt,
      receipts,
      outcomes,
      revocation,
      revocations,
      revoked,
      history,
    ]) {
      expectNotDisclosed(response.body, [
        privateText,
        orderId,
        issuanceId,
        fixtureOrg,
        fixtureUser,
      ]);
    }
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('allows only the tenant economic worker to restore and only users to read', async () => {
    await drain();
    await startReader();
    const service = harness.app.get(RewardService);
    const store = open();
    const purchases = jest.spyOn(store, 'readPurchases');
    const issuances = jest.spyOn(store, 'readIssuances');
    const forbidden = expect.objectContaining({ code: 'FORBIDDEN' });
    for (const context of [
      fixtureReader,
      { ...fixtureSystem, callerService: 'marketplace-service' },
      { ...fixtureSystem, roles: [] },
    ]) {
      expect(() =>
        runWithContext(context, () =>
          service.restoreFixtureStatements(store, {
            purchases: { $queryRaw: jest.fn() },
            issuances: {
              owner: { profile: enabled, readIssuance: jest.fn() },
              asOf: fixtureCutoff,
            },
          }),
        ),
      ).toThrow(forbidden);
    }
    const clock = jest.fn(() => fixtureCutoff);
    restore(store, clock, 'purchases first');
    const insufficientRole = expect.objectContaining({ code: 'INSUFFICIENT_ROLE' });
    for (const [context, error] of [
      [fixtureSystem, forbidden],
      [{ ...fixtureReader, roles: ['DRIVER', 'AUDITOR'] }, forbidden],
      [{ ...fixtureReader, platformUserId: false }, forbidden],
      [{ ...fixtureReader, organizationId: tenantB }, forbidden],
      [{ ...fixtureReader, userId: ' ' }, forbidden],
      [{ ...fixtureReader, roles: [] }, insufficientRole],
    ] as const) {
      runWithContext(context, () => {
        expect(() => service.myPurchaseStatement(orderId)).toThrow(error);
        expect(() => service.myPurchaseStatements([orderId])).toThrow(error);
        expect(() => service.myPurchaseBreakdown(orderId)).toThrow(error);
        expect(() => service.myPurchaseCompensationReceipt(orderId)).toThrow(error);
        expect(() => service.myPurchaseCompensationReceipts([orderId])).toThrow(error);
        expect(() => service.myPurchaseBreakdowns([orderId], true)).toThrow(error);
        expect(() => service.myPurchaseHistory({})).toThrow(error);
        expect(() => service.myPurchaseOutcome(orderId)).toThrow(error);
        expect(() => service.myPurchaseOutcomes([orderId])).toThrow(error);
        expect(() => service.myPurchaseOutcomeHistory({})).toThrow(error);
        expect(() => service.myIssuanceStatement(issuanceId)).toThrow(error);
        expect(() => service.myIssuanceStatements([issuanceId])).toThrow(error);
        expect(() => service.myIssuanceBreakdown(issuanceId)).toThrow(error);
        expect(() => service.myIssuanceOutcome(issuanceId)).toThrow(error);
        expect(() => service.myIssuanceCompensationReceipts([issuanceId])).toThrow(error);
        expect(() => service.myIssuanceOutcomes([issuanceId])).toThrow(error);
        expect(() => service.myIssuanceRevocation(issuanceId)).toThrow(error);
        expect(() => service.myIssuanceRevocations({})).toThrow(error);
        expect(() => service.myIssuanceHistory({})).toThrow(error);
      });
    }
    expect(purchases).not.toHaveBeenCalled();
    expect(issuances).not.toHaveBeenCalled();
    expect(clock).not.toHaveBeenCalled();
  });

  it('refuses restoration outside test mode before opening personal history', async () => {
    harness = await start(enabled, RewardService, undefined, undefined, { NODE_ENV: 'production' });
    const store = { ...open(), readPurchases: jest.fn(), readIssuances: jest.fn() };
    expect(() => restore(store)).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
    expect(store.readPurchases).not.toHaveBeenCalled();
    expect(store.readIssuances).not.toHaveBeenCalled();
  });
});

describe('POST /v1/rewards/me/purchase/statement, breakdown, compensation receipt and history', () => {
  const path = root + '/me/purchase/statement';
  const history = root + '/me/purchase/history';
  const enabled = profile('parts', 'rewards');
  const orderId = 'ORD_00000000000000000000000001';
  const scope = { organizationId: tenantA, userId: 'USR-BUYER', orderId };
  const byReversal = { reversalId: `SRV_${'4'.repeat(26)}` };
  const receiptBatch = { orderIds: [orderId] };
  const reversalBatch = { reversalIds: [byReversal.reversalId] };
  const ruleId = `RWR_${'1'.repeat(26)}`;
  let harness: Awaited<ReturnType<typeof start>>;
  let simulation: PurchasePostingSimulation;
  let query: jest.Mock;

  function purchaseSimulation(
    details = [{ ruleId, points: 5, periodKey: '2026-03' }],
  ): PurchasePostingSimulation {
    const source = { organizationId: tenantA, triggerEvent: 'ORDER_COMPLETED' as const };
    return new PurchasePostingSimulation(
      async ({ orderId: sourceReference }) => ({
        settlementId: sourceReference.replace('ORD', 'STL'),
        decision: {
          eligible: true,
          source: { ...source, sourceReference },
          userId: scope.userId,
          candidates: details,
        },
        evaluation: {
          ...source,
          sourceReference,
          origin: 'EVENT',
          outcome: 'EVALUATED',
          subjectUserId: scope.userId,
          ruleIds: details.map((detail) => detail.ruleId),
        },
        details,
      }),
      (purchase) => ({ ...purchase, status: 'SETTLED', cases: [], fullyReversed: false }),
      { $queryRaw: query },
    );
  }
  beforeEach(() => {
    query = jest.fn();
    simulation = purchaseSimulation();
  });
  afterEach(async () => {
    await harness.app.close();
  });

  async function compensateAndReplay(
    reference: string,
    reversalId: string,
    rules = [{ ruleId, reservedPoints: 5 }],
  ): Promise<void> {
    const settlementId = reference.replace('ORD', 'STL');
    const purchase = { ...scope, orderId: reference, settlementId };
    const grants = simulation.reversal(purchase)?.postedGrants(purchase);
    if (!grants) throw new Error('Expected seeded grants');
    const target = { reversalId, orderId: reference, settlementId, status: 'APPLIED' };
    const evidence = {
      status: 'REVERSED',
      cases: ['APPLIED'],
      fullyReversed: true,
      grants: grants.map((grant) => ({ ...grant, userId: scope.userId })),
      evaluation: { userId: scope.userId, rules },
    };
    for (const added of [rules.length, 0]) {
      query
        .mockResolvedValueOnce([target])
        .mockResolvedValueOnce([target])
        .mockResolvedValueOnce([evidence]);
      expect(await simulation.compensate(tenantA, reversalId)).toBe(added);
    }
  }

  it('reads the owner’s purchase outcomes by order and page without reopening awards', async () => {
    harness = await start(enabled, RewardService, undefined, simulation);
    const principal = createSystemContext({
      organizationId: tenantA,
      callerService: 'economic-service',
      correlationId: 'test-outcomes',
    });
    const second = 'ORD_00000000000000000000000002';
    await runWithContext(principal, async () => {
      expect(await simulation.simulate(scope)).toBe(5);
      expect(await simulation.simulate({ ...scope, orderId: second })).toBe(5);
      await compensateAndReplay(orderId, orderId.replace('ORD', 'SRV'));
    });
    query.mockClear();
    const owner = harness.api('buyer');
    const page = await owner
      .post(purchaseOutcomes)
      .send({ limit: 1 })
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    expect(page.body).toStrictEqual({
      source: 'FIXTURE',
      items: [
        {
          orderId,
          outcome: {
            eligible: true,
            status: 'COMPENSATED',
            grantCount: 1,
            originalPoints: '5',
            compensationPoints: '-5',
            netPoints: '0',
            receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
        },
      ],
      nextCursor: orderId,
    });
    const next = await owner
      .post(purchaseOutcomes)
      .send({ cursor: page.body.nextCursor })
      .expect(200, {
        source: 'FIXTURE',
        items: [
          {
            orderId: second,
            outcome: {
              eligible: true,
              status: 'POSTED',
              grantCount: 1,
              originalPoints: '5',
              compensationPoints: '0',
              netPoints: '5',
            },
          },
        ],
      });
    const missing = { source: 'FIXTURE', outcome: null };
    for (const { body } of [page, next]) {
      const item = body.items[0];
      await owner
        .post(purchaseOutcome)
        .send({ orderId: item.orderId })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, { source: 'FIXTURE', outcome: item.outcome });
    }
    await owner
      .post(purchaseOutcome)
      .send({ orderId: 'ORD_00000000000000000000000003' })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, missing);
    for (const actor of ['peer', 'other', 'buyer-foreign']) {
      const reader = harness.api(actor);
      await reader.post(purchaseOutcome).send({ orderId }).expect(200, missing);
      await reader
        .post(purchaseOutcomeBatch)
        .send({ orderIds: [second, orderId] })
        .expect(200, {
          source: 'FIXTURE',
          items: [
            { orderId: second, outcome: null },
            { orderId, outcome: null },
          ],
        });
      await reader.post(purchaseOutcomes).send({}).expect(200, { source: 'FIXTURE', items: [] });
      const refused = await reader.post(purchaseOutcomes).send({ cursor: orderId }).expect(400);
      expect(refused.text).not.toContain(orderId);
    }
    const read = jest.spyOn(simulation, 'myOutcomeHistory');
    for (const body of [
      { userId: scope.userId },
      { organizationId: tenantA },
      { orderId },
      { limit: 0 },
      { limit: 101 },
      { limit: '1' },
      { cursor: 'bad' },
      { compensatedOnly: true },
    ])
      await owner.post(purchaseOutcomes).send(body).expect(400);
    await owner.post(purchaseOutcomes).query({ limit: 1 }).send({}).expect(400);
    expect(read).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
    expect(harness.tx.reward.create).not.toHaveBeenCalled();
  });

  it('never substitutes fixture points for a durable order lookup miss', async () => {
    harness = await start(enabled, RewardService, undefined, simulation);
    const principal = createSystemContext({
      organizationId: tenantA,
      callerService: 'economic-service',
      correlationId: 'test-purchase-lookups',
    });
    await runWithContext(principal, async () => {
      expect(await simulation.simulate(scope)).toBe(5);
    });
    const buyer = harness.api('buyer');
    await buyer
      .post(path)
      .send({ orderId })
      .expect(200, {
        source: 'FIXTURE',
        statement: { originalPoints: '5', compensationPoints: '0', netPoints: '5' },
      });
    await buyer
      .post(root + '/me/purchase/lookups')
      .query({ includeReservedPoints: 'true' })
      .send({ orderIds: [orderId] })
      .expect(200, {
        organizationId: scope.organizationId,
        userId: scope.userId,
        items: [{ grantId: null }],
      });
  });

  it('returns only private fixture statements and rejects cursors outside the caller’s history', async () => {
    harness = await start(enabled, RewardService, undefined, simulation);
    const principal = createSystemContext({
      organizationId: tenantA,
      callerService: 'economic-service',
      correlationId: 'test-history',
    });
    const next = 'ORD_00000000000000000000000002';
    await runWithContext(principal, async () => {
      expect(await simulation.simulate(scope)).toBe(5);
      expect(await simulation.simulate(scope)).toBe(0);
      expect(await simulation.simulate({ ...scope, orderId: next })).toBe(5);
    });
    const points = { originalPoints: '5', compensationPoints: '0', netPoints: '5' };
    const buyer = harness.api('buyer');
    await buyer
      .post(history)
      .send({ limit: 1 })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { source: 'FIXTURE', items: [{ orderId, ...points }], nextCursor: orderId });
    await buyer
      .post(history)
      .send({ cursor: orderId, limit: 100 })
      .expect(200, { source: 'FIXTURE', items: [{ orderId: next, ...points }] });
    await buyer
      .post(history)
      .send({ sortDir: 'desc', limit: 1 })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { source: 'FIXTURE', items: [{ orderId: next, ...points }], nextCursor: next });
    await buyer
      .post(history)
      .send({ sortDir: 'desc', cursor: next, limit: 1 })
      .expect(200, { source: 'FIXTURE', items: [{ orderId, ...points }] });
    for (const actor of ['peer', 'other']) {
      await harness
        .api(actor)
        .post(history)
        .send({ sortDir: 'desc' })
        .expect(200, { source: 'FIXTURE', items: [] });
    }
    for (const [actor, cursor] of [
      ['peer', next],
      ['other', next],
      ['buyer', 'ORD_00000000000000000000000003'],
    ] as const) {
      const refused = await harness
        .api(actor)
        .post(history)
        .send({ sortDir: 'desc', cursor })
        .expect(400);
      expect(refused.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
      });
      expect(refused.text).not.toContain(cursor);
    }
    for (const actor of [
      'peer',
      'other',
      'admin',
      'operator',
      'manager',
      'orgAdmin',
      'unionAdmin',
    ]) {
      await harness.api(actor).post(history).send({}).expect(200, { source: 'FIXTURE', items: [] });
      await harness.api(actor).post(history).send({ cursor: orderId }).expect(400);
    }
    expect(query).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('pages older compensated purchases once in posting order past a full page of active purchases', async () => {
    harness = await start(enabled, RewardService, undefined, simulation);
    const principal = createSystemContext({
      organizationId: tenantA,
      callerService: 'economic-service',
      correlationId: 'test-compensated-history',
    });
    const active = 'ORD_00000000000000000000000002';
    const third = 'ORD_00000000000000000000000003';
    const fourth = 'ORD_00000000000000000000000004';
    const newer = Array.from(
      { length: purchaseHistoryDefaultLimit },
      (_, index) => `ORD_${String(index + 5).padStart(26, '0')}`,
    );
    await runWithContext(principal, async () => {
      for (const reference of [orderId, active, third, fourth, ...newer]) {
        expect(await simulation.simulate({ ...scope, orderId: reference })).toBe(5);
      }
      for (const reference of [fourth, orderId, third]) {
        await compensateAndReplay(reference, reference.replace('ORD', 'SRV'));
        expect(await simulation.simulate({ ...scope, orderId: reference })).toBe(0);
      }
    });
    query.mockClear();
    const buyer = harness.api('buyer');
    const absent = `ORD_${'1'.repeat(26)}`;
    const refunded = { originalPoints: '5', compensationPoints: '-5', netPoints: '0' };
    await buyer
      .post(purchaseStatements)
      .send({ orderIds: [fourth, active, absent, third, orderId] })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        items: [
          { orderId: fourth, statement: refunded },
          {
            orderId: active,
            statement: { originalPoints: '5', compensationPoints: '0', netPoints: '5' },
          },
          { orderId: absent, statement: null },
          { orderId: third, statement: refunded },
          { orderId, statement: refunded },
        ],
      });
    const all = await buyer.post(history).send({ sortDir: 'desc' }).expect(200);
    expect(all.body).toStrictEqual({
      source: 'FIXTURE',
      items: [...newer].reverse().map((id) => ({
        orderId: id,
        originalPoints: '5',
        compensationPoints: '0',
        netPoints: '5',
      })),
      nextCursor: newer[0],
    });
    await buyer
      .post(history)
      .send({ sortDir: 'desc', compensatedOnly: false })
      .expect(200, all.body);
    const offset = (id: string) => ({
      orderId: id,
      originalPoints: '5',
      compensationPoints: '-5',
      netPoints: '0',
    });
    const filter = { compensatedOnly: true, limit: 2, sortDir: 'desc' };
    await buyer
      .post(history)
      .send(filter)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        items: [offset(fourth), offset(third)],
        nextCursor: third,
      });
    await buyer
      .post(history)
      .send({ ...filter, cursor: third })
      .expect(200, {
        source: 'FIXTURE',
        items: [offset(orderId)],
      });
    await buyer
      .post(history)
      .send({ compensatedOnly: true, limit: 1 })
      .expect(200, {
        source: 'FIXTURE',
        items: [offset(orderId)],
        nextCursor: orderId,
      });
    await buyer
      .post(history)
      .send({ compensatedOnly: true, cursor: orderId, limit: 2 })
      .expect(200, {
        source: 'FIXTURE',
        items: [offset(third), offset(fourth)],
      });
    for (const actor of ['peer', 'other']) {
      await harness
        .api(actor)
        .post(history)
        .send(filter)
        .expect(200, { source: 'FIXTURE', items: [] });
    }
    for (const [actor, cursor] of [
      ['peer', third],
      ['other', third],
      ['buyer', active],
    ] as const) {
      const refused = await harness
        .api(actor)
        .post(history)
        .send({ ...filter, cursor })
        .expect(400);
      expect(refused.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
      });
      expect(refused.text).not.toContain(cursor);
    }
    expect(query).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('rejects unauthorized history, scope overrides and invalid bounds before reading', async () => {
    const read = jest.spyOn(simulation, 'myHistory');
    harness = await start(enabled, RewardService, undefined, simulation);
    await request(harness.app.getHttpServer()).post(history).send({}).expect(401);
    await request(harness.app.getHttpServer())
      .post(history)
      .send({ compensatedOnly: true })
      .expect(401);
    for (const actor of ['no-id', 'supplier', 'auditor']) {
      await harness.api(actor).post(history).send({}).expect(403);
      await harness.api(actor).post(history).send({ compensatedOnly: true }).expect(403);
    }
    const buyer = harness.api('buyer');
    for (const body of [
      { userId: scope.userId },
      { organizationId: tenantB },
      { orderId },
      { cursor: 'bad' },
      { limit: 0 },
      { limit: 101 },
      { limit: 1.5 },
      { limit: '1' },
      { sortDir: 'DESC' },
      { sortDir: null },
      { sortDir: ['asc', 'desc'] },
      { sortDir: 'desc', userId: scope.userId },
      { sortDir: 'desc', organizationId: tenantB },
      { compensatedOnly: 'true' },
      { compensatedOnly: 1 },
      { compensatedOnly: null },
      { compensatedOnly: [true] },
      { compensatedOnly: true, userId: scope.userId },
      { compensatedOnly: true, organizationId: tenantB },
      { compensatedOnly: true, grantId: 'not-an-input' },
    ])
      await buyer.post(history).send(body).expect(400);
    await buyer.post(history).query({ cursor: orderId }).send({}).expect(400);
    await buyer.post(history).query({ sortDir: 'desc' }).send({}).expect(400);
    await buyer.post(history).query({ compensatedOnly: true }).send({}).expect(400);
    expect(read).not.toHaveBeenCalled();
  });

  it('returns only points per grant and the matching statement totals after replay', async () => {
    const bonus = `RWR_${'2'.repeat(26)}`;
    simulation = purchaseSimulation([
      { ruleId, points: 5, periodKey: '2026-03' },
      { ruleId: bonus, points: 11, periodKey: '2026-03' },
    ]);
    harness = await start(enabled, RewardService, undefined, simulation);
    const principal = createSystemContext({
      organizationId: tenantA,
      callerService: 'economic-service',
      correlationId: 'test-breakdown',
    });
    const owner = harness.api('buyer');
    expect(await runWithContext(principal, () => simulation.simulate(scope))).toBe(16);
    await owner
      .post(purchaseBreakdown)
      .send({ orderId })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        statement: {
          originalPoints: '16',
          compensationPoints: '0',
          netPoints: '16',
          lines: [
            { originalPoints: '5', compensationPoints: '0', netPoints: '5' },
            { originalPoints: '11', compensationPoints: '0', netPoints: '11' },
          ],
        },
      });
    expect(query).not.toHaveBeenCalled();
    await runWithContext(principal, () =>
      compensateAndReplay(orderId, `SRV_${'3'.repeat(26)}`, [
        { ruleId: bonus, reservedPoints: 11 },
        { ruleId, reservedPoints: 5 },
      ]),
    );
    query.mockClear();
    const totals = { originalPoints: '16', compensationPoints: '-16', netPoints: '0' };
    await owner.post(path).send({ orderId }).expect(200, { source: 'FIXTURE', statement: totals });
    await owner
      .post(purchaseBreakdown)
      .send({ orderId })
      .expect(200, {
        source: 'FIXTURE',
        statement: {
          ...totals,
          lines: [
            { originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
            { originalPoints: '11', compensationPoints: '-11', netPoints: '0' },
          ],
        },
      });
    expect(query).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('binds a compensation receipt to each original grant without changing the default breakdown', async () => {
    const rules = [ruleId, `RWR_${'2'.repeat(26)}`];
    simulation = purchaseSimulation(
      rules.map((id) => ({ ruleId: id, points: 5, periodKey: '2026-03' })),
    );
    harness = await start(enabled, RewardService, undefined, simulation);
    const principal = createSystemContext({
      organizationId: tenantA,
      callerService: 'economic-service',
      correlationId: 'test-breakdown-links',
    });
    expect(await runWithContext(principal, () => simulation.simulate(scope))).toBe(10);
    const owner = harness.api('buyer');
    const linked = () =>
      owner
        .post(purchaseBreakdown)
        .send({ orderId, includeLineRefs: true })
        .expect('Cache-Control', 'private, no-store')
        .expect(200);
    const opening = await linked();
    const award = { originalPoints: '5', compensationPoints: '0', netPoints: '5' };
    const totals = { originalPoints: '10', compensationPoints: '0', netPoints: '10' };
    const expected = { ...award, lineRef: expect.stringMatching(/^[a-f0-9]{64}$/) };
    expect(opening.body).toStrictEqual({
      source: 'FIXTURE',
      statement: { ...totals, lines: [expected, expected] },
    });
    const { statement }: { statement: PersonalPurchaseBreakdown } = opening.body;
    const refs = statement.lines.map((line) => line.lineRef);
    expect(new Set(refs).size).toBe(2);
    const readReceipt = () =>
      owner
        .post(purchaseReceipt)
        .send({ orderId })
        .expect('Cache-Control', 'private, no-store')
        .expect(200);
    expect((await readReceipt()).body).toStrictEqual(missingReceipt);
    for (const body of [{ orderId }, { orderId, includeLineRefs: false }]) {
      await owner
        .post(purchaseBreakdown)
        .send(body)
        .expect(200, {
          source: 'FIXTURE',
          statement: { ...totals, lines: [award, award] },
        });
    }
    expect(query).not.toHaveBeenCalled();
    await runWithContext(principal, () =>
      compensateAndReplay(
        orderId,
        `SRV_${'3'.repeat(26)}`,
        rules.map((id) => ({ ruleId: id, reservedPoints: 5 })).reverse(),
      ),
    );
    query.mockClear();
    const compensated = {
      originalPoints: '10',
      compensationPoints: '-10',
      netPoints: '0',
      lines: refs.map((lineRef) => ({
        lineRef,
        originalPoints: '5',
        compensationPoints: '-5',
        netPoints: '0',
      })),
    };
    expect((await linked()).body).toStrictEqual({ source: 'FIXTURE', statement: compensated });
    const first = await readReceipt();
    expect(first.body).toStrictEqual({
      source: 'FIXTURE',
      receipt: {
        ...compensated,
        status: 'COMPENSATED',
        receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect((await readReceipt()).body).toStrictEqual(first.body);
    await owner
      .post(purchaseReceipts)
      .send(receiptBatch)
      .expect(200, { source: 'FIXTURE', items: [{ orderId, receipt: first.body.receipt }] });
    expect(query).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('replays a full batch in review order and withholds pending or unavailable offsets', async () => {
    harness = await start(enabled, RewardService, undefined, simulation);
    const principal = createSystemContext({
      organizationId: tenantA,
      callerService: 'economic-service',
      correlationId: 'test-purchase-receipts',
    });
    const second = `ORD_${'2'.repeat(26)}`;
    const pending = `ORD_${'3'.repeat(26)}`;
    const unavailable = `ORD_${'4'.repeat(26)}`;
    const missing = `ORD_${'5'.repeat(26)}`;
    await runWithContext(principal, async () => {
      for (const id of [orderId, second, pending, unavailable]) {
        expect(await simulation.simulate({ ...scope, orderId: id })).toBe(5);
      }
      await compensateAndReplay(orderId, orderId.replace('ORD', 'SRV'));
      await compensateAndReplay(second, second.replace('ORD', 'SRV'));
      const reversalId = pending.replace('ORD', 'SRV');
      query.mockResolvedValueOnce([
        {
          reversalId,
          orderId: pending,
          settlementId: pending.replace('ORD', 'STL'),
          status: 'OPEN',
        },
      ]);
      expect(await simulation.compensate(tenantA, reversalId)).toBeNull();
      query.mockRejectedValueOnce(new Error('Unavailable'));
      expect(await simulation.compensate(tenantA, unavailable.replace('ORD', 'SRV'))).toBeNull();
    });
    query.mockClear();
    const owner = harness.api('buyer');
    const single = async (id: string): Promise<PersonalPurchaseCompensationReceipt> => {
      const response = await owner.post(purchaseReceipt).send({ orderId: id }).expect(200);
      const { receipt }: { receipt: PersonalPurchaseCompensationReceipt } = response.body;
      expect(receipt).toMatchObject({
        status: 'COMPENSATED',
        originalPoints: '5',
        compensationPoints: '-5',
        netPoints: '0',
      });
      return receipt;
    };
    const firstReceipt = await single(orderId);
    const secondReceipt = await single(second);
    expect(firstReceipt.receiptRef).not.toBe(secondReceipt.receiptRef);
    const orderIds = [pending, second, missing, orderId, unavailable];
    const batch = () =>
      owner.post(purchaseReceipts).send({ orderIds }).expect('Cache-Control', 'private, no-store');
    const first = await batch().expect(200);
    expect(first.body).toStrictEqual({
      source: 'FIXTURE',
      items: [
        { orderId: pending, receipt: null },
        { orderId: second, receipt: secondReceipt },
        { orderId: missing, receipt: null },
        { orderId, receipt: firstReceipt },
        { orderId: unavailable, receipt: null },
      ],
    });
    await batch().expect(200, first.body);
    expect(query).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
    expect(harness.tx.reward.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.createMany).not.toHaveBeenCalled();
  });

  async function seedReceiptEvidence(
    reference: string,
    reversalId: string,
    expectedPoints: number,
  ): Promise<ReturnType<typeof appliedReceiptEvidence>> {
    const order = { ...scope, orderId: reference };
    expect(await simulation.simulate(order)).toBe(expectedPoints);
    const purchase = { ...order, settlementId: reference.replace('ORD', 'STL') };
    const grants = simulation.reversal(purchase)?.postedGrants(purchase);
    if (!grants) throw new Error('Expected seeded grants');
    return appliedReceiptEvidence(scope, reversalId, grants);
  }

  it('keeps reversal receipts in request order and isolates late, pending, foreign and unavailable evidence', async () => {
    harness = await start(enabled, RewardService, undefined, simulation);
    const principal = createSystemContext({
      organizationId: tenantA,
      callerService: 'economic-service',
      correlationId: 'test-reversal-receipts',
    });
    const first = byReversal.reversalId;
    const second = `SRV_${'2'.repeat(26)}`;
    const otherOrder = `ORD_${'2'.repeat(26)}`;
    const rows = await runWithContext(principal, () => seedReceiptEvidence(orderId, first, 5));
    const otherRows = await runWithContext(principal, () =>
      seedReceiptEvidence(otherOrder, second, 5),
    );
    const recover = (actor: string, reversalIds: string[]) =>
      harness
        .api(actor)
        .post(purchaseReceipts)
        .send({ reversalIds })
        .expect('Cache-Control', 'private, no-store');
    const withheld = { source: 'FIXTURE', items: [{ receipt: null }] };
    query.mockResolvedValueOnce(rows);
    await recover('buyer', [first]).expect(200, withheld);
    await runWithContext(principal, async () => {
      await compensateAndReplay(orderId, first);
      await compensateAndReplay(otherOrder, second);
    });
    query.mockClear();
    const owner = harness.api('buyer');
    const original = await owner.post(purchaseReceipt).send({ orderId }).expect(200);
    const other = await owner.post(purchaseReceipt).send({ orderId: otherOrder }).expect(200);
    expect(original.body.receipt).toMatchObject({
      status: 'COMPENSATED',
      compensationPoints: '-5',
    });
    expect(other.body.receipt.receiptRef).not.toBe(original.body.receipt.receiptRef);
    const unavailable = `SRV_${'3'.repeat(26)}`;
    const pending = `SRV_${'5'.repeat(26)}`;
    const foreign = `SRV_${'6'.repeat(26)}`;
    const ids = [second, unavailable, pending, first, foreign];
    query
      .mockResolvedValueOnce(otherRows)
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValueOnce(
        rows.map((row) => ({ ...row, reversalId: pending, hasPendingCase: true })),
      )
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce(
        rows.map((row) => ({ ...row, reversalId: foreign, organizationId: tenantB })),
      );
    await recover('buyer', ids).expect(200, {
      source: 'FIXTURE',
      items: [
        { receipt: other.body.receipt },
        { receipt: null },
        { receipt: null },
        { receipt: original.body.receipt },
        { receipt: null },
      ],
    });
    expect(query).toHaveBeenCalledTimes(ids.length);
    ids.forEach((id, index) => {
      expect(query.mock.calls[index]?.[0].values).toEqual(
        expect.arrayContaining([tenantA, scope.userId, id]),
      );
    });
    for (const actor of ['peer', 'buyer-foreign']) {
      query.mockResolvedValueOnce(rows);
      await recover(actor, [first]).expect(200, withheld);
    }
    query.mockResolvedValueOnce(otherRows);
    await recover('buyer', [first]).expect(200, withheld);
  });

  it('recovers the same private receipt only for the exact applied reversal and complete posted grants', async () => {
    const rules = [
      { ruleId, points: 5, periodKey: '2026-03' },
      { ruleId: `RWR_${'2'.repeat(26)}`, points: 7, periodKey: '2026-03' },
    ];
    simulation = purchaseSimulation(rules);
    harness = await start(enabled, RewardService, undefined, simulation);
    const principal = createSystemContext({
      organizationId: tenantA,
      callerService: 'economic-service',
      correlationId: 'test-receipt-recovery',
    });
    const seed = (reference: string) =>
      runWithContext(principal, () => seedReceiptEvidence(reference, byReversal.reversalId, 12));
    const rows = await seed(orderId);
    const otherOrder = `ORD_${'2'.repeat(26)}`;
    const siblingRows = await seed(otherOrder);
    const recover = (actor = 'buyer') =>
      harness
        .api(actor)
        .post(purchaseReceipt)
        .send(byReversal)
        .expect('Cache-Control', 'private, no-store');

    // Applied evidence may arrive before the fixture records the offset.
    query.mockResolvedValueOnce(rows);
    await recover().expect(200, missingReceipt);
    await runWithContext(principal, async () => {
      const frozen = rules.map(({ ruleId, points }) => ({ ruleId, reservedPoints: points }));
      await compensateAndReplay(orderId, byReversal.reversalId, frozen);
      await compensateAndReplay(otherOrder, otherOrder.replace('ORD', 'SRV'), frozen);
    });
    query.mockClear();
    const expected = await harness.api('buyer').post(purchaseReceipt).send({ orderId }).expect(200);
    expect(expected.body.receipt).toMatchObject({
      status: 'COMPENSATED',
      compensationPoints: '-12',
    });
    query.mockResolvedValueOnce([...rows].reverse());
    await recover().expect(200, expected.body);
    expect(query.mock.calls[0]?.[0].values).toEqual(
      expect.arrayContaining([tenantA, scope.userId, byReversal.reversalId]),
    );
    query.mockResolvedValueOnce(rows.map((row) => ({ ...row, compensationPoints: -row.points })));
    await recover().expect(200, expected.body);

    // A prior success never substitutes for fresh, complete owner evidence.
    for (const evidence of [
      [],
      rows.map((row) => ({ ...row, caseStatus: 'OPEN', hasPendingCase: true })),
      rows.map((row) => ({ ...row, hasPendingCase: true })),
      rows.map((row) => ({ ...row, fullyReversed: false })),
      rows.map((row) => ({ ...row, reversalId: `SRV_${'2'.repeat(26)}` })),
      rows.map((row) => ({ ...row, organizationId: tenantB })),
      rows.map((row) => ({ ...row, userId: 'USR-PEER' })),
      [{ ...rows[0], grantCount: 1 }],
      [rows[0], rows[0]],
      [rows[0], siblingRows[1]],
      [rows[0], { ...rows[1], grantId: `RWD_${'3'.repeat(26)}` }],
      [rows[0], { ...rows[1], points: 6 }],
      [rows[0], { ...rows[1], compensationPoints: -1 }],
    ]) {
      query.mockResolvedValueOnce(evidence);
      await recover().expect(200, missingReceipt);
    }
    query.mockResolvedValueOnce(rows.map((row) => ({ ...row, organizationId: tenantB })));
    await recover('buyer-foreign').expect(200, missingReceipt);
    query.mockResolvedValueOnce(rows.map((row) => ({ ...row, userId: 'USR-PEER' })));
    await recover('peer').expect(200, missingReceipt);
    query.mockRejectedValueOnce(new Error('Unavailable'));
    await recover().expect(200, missingReceipt);
    query.mockResolvedValueOnce(rows);
    await recover().expect(200, expected.body);
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('matches ordered single breakdowns and preserves award references through reversal replay', async () => {
    const active = 'ORD_00000000000000000000000002';
    const missing = 'ORD_00000000000000000000000003';
    const orderIds = [
      active,
      missing,
      orderId,
      'ORD_00000000000000000000000005',
      'ORD_00000000000000000000000004',
    ];
    const bonus = 'RWR_' + '2'.repeat(26);
    simulation = purchaseSimulation([
      { ruleId, points: 5, periodKey: '2026-03' },
      { ruleId: bonus, points: 11, periodKey: '2026-03' },
    ]);
    harness = await start(enabled, RewardService, undefined, simulation);
    const principal = createSystemContext({
      organizationId: tenantA,
      callerService: 'economic-service',
      correlationId: 'test-breakdown-batch',
    });
    await runWithContext(principal, async () => {
      for (const id of [orderId, active])
        expect(await simulation.simulate({ ...scope, orderId: id })).toBe(16);
    });
    const owner = harness.api('buyer');
    const single = async (id: string): Promise<PersonalPurchaseBreakdown> => {
      const { body } = await owner
        .post(purchaseBreakdown)
        .send({ orderId: id, includeLineRefs: true })
        .expect(200);
      const { statement }: { statement: PersonalPurchaseBreakdown } = body;
      return statement;
    };
    const opening = await single(orderId);
    const unchanged = await single(active);
    await runWithContext(principal, () =>
      compensateAndReplay(orderId, 'SRV_' + '3'.repeat(26), [
        { ruleId: bonus, reservedPoints: 11 },
        { ruleId, reservedPoints: 5 },
      ]),
    );
    query.mockClear();
    const reversed = await single(orderId);
    expect(reversed).toStrictEqual({
      originalPoints: '16',
      compensationPoints: '-16',
      netPoints: '0',
      lines: opening.lines.map(({ lineRef, originalPoints }) => ({
        lineRef,
        originalPoints,
        compensationPoints: '-' + originalPoints,
        netPoints: '0',
      })),
    });
    await owner
      .post(purchaseBreakdowns)
      .send({ orderIds, includeLineRefs: true })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        items: [
          { orderId: active, statement: unchanged },
          { orderId: missing, statement: null },
          { orderId, statement: reversed },
          { orderId: orderIds[3], statement: null },
          { orderId: orderIds[4], statement: null },
        ],
      });
    expect(query).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('only discloses fixture totals to the buyer and gives peers and foreign tenants the same miss', async () => {
    harness = await start(enabled, RewardService, undefined, simulation);
    const principal = createSystemContext({
      organizationId: tenantA,
      callerService: 'economic-service',
      correlationId: 'test-purchase',
    });
    expect(await runWithContext(principal, () => simulation.simulate(scope))).toBe(5);
    await harness
      .api('buyer')
      .post(path)
      .send({ orderId })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        statement: { originalPoints: '5', compensationPoints: '0', netPoints: '5' },
      });
    expect(query).not.toHaveBeenCalled();
    await runWithContext(principal, () => compensateAndReplay(orderId, `SRV_${'2'.repeat(26)}`));
    query.mockClear();
    await harness
      .api('buyer')
      .post(path)
      .send({ orderId })
      .expect(200, {
        source: 'FIXTURE',
        statement: { originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
      });
    const missing = { source: 'FIXTURE', statement: null };
    const orderIds = [orderId, 'ORD_00000000000000000000000002'];
    await harness
      .api('buyer')
      .post(purchaseStatements)
      .send({ orderIds: [orderId] })
      .expect(200, {
        source: 'FIXTURE',
        items: [
          { orderId, statement: { originalPoints: '5', compensationPoints: '-5', netPoints: '0' } },
        ],
      });
    await harness
      .api('buyer')
      .post(history)
      .send({})
      .expect(200, {
        source: 'FIXTURE',
        items: [{ orderId, originalPoints: '5', compensationPoints: '-5', netPoints: '0' }],
      });
    for (const actor of [
      'peer',
      'other',
      'buyer-foreign',
      'admin',
      'operator',
      'manager',
      'orgAdmin',
      'unionAdmin',
    ]) {
      await harness
        .api(actor)
        .post(purchaseReceipt)
        .send({ orderId })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, missingReceipt);
      await harness
        .api(actor)
        .post(purchaseReceipts)
        .send({ orderIds })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: orderIds.map((id) => ({ orderId: id, receipt: null })),
        });
      await harness
        .api(actor)
        .post(path)
        .send({ orderId })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, missing);
      await harness
        .api(actor)
        .post(purchaseStatements)
        .send({ orderIds })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: orderIds.map((id) => ({ orderId: id, statement: null })),
        });
      await harness
        .api(actor)
        .post(purchaseBreakdowns)
        .send({ orderIds, includeLineRefs: true })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: orderIds.map((id) => ({ orderId: id, statement: null })),
        });
      await harness
        .api(actor)
        .post(purchaseBreakdown)
        .send({ orderId })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, missing);
      await harness
        .api(actor)
        .post(purchaseBreakdown)
        .send({ orderId, includeLineRefs: true })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, missing);
    }
    await harness
      .api('buyer')
      .post(path)
      .send({ orderId: 'ORD_00000000000000000000000002' })
      .expect(200, missing);
    await harness
      .api('buyer')
      .post(purchaseReceipt)
      .send({ orderId: orderIds[1] })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, missingReceipt);
    await harness
      .api('buyer')
      .post(purchaseBreakdown)
      .send({ orderId: 'ORD_00000000000000000000000002' })
      .expect(200, missing);
    await harness
      .api('buyer')
      .post(purchaseBreakdown)
      .send({ orderId: 'ORD_00000000000000000000000002', includeLineRefs: true })
      .expect(200, missing);
    expect(query).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('denies access without an explicit fixture', async () => {
    harness = await start(enabled);
    await harness.api('buyer').post(path).send({ orderId }).expect(403);
    await harness.api('buyer').post(purchaseReceipt).send({ orderId }).expect(403);
    await harness.api('buyer').post(purchaseReceipt).send(byReversal).expect(403);
    await harness.api('buyer').post(purchaseReceipts).send(receiptBatch).expect(403);
    await harness.api('buyer').post(purchaseReceipts).send(reversalBatch).expect(403);
    await harness
      .api('buyer')
      .post(purchaseStatements)
      .send({ orderIds: [orderId] })
      .expect(403);
    await harness.api('buyer').post(purchaseBreakdown).send({ orderId }).expect(403);
    await harness
      .api('buyer')
      .post(purchaseBreakdowns)
      .send({ orderIds: [orderId], includeLineRefs: true })
      .expect(403);
    await harness.api('buyer').post(history).send({}).expect(403);
    await harness.api('buyer').post(purchaseOutcome).send({ orderId }).expect(403);
    await harness.api('buyer').post(purchaseOutcomes).send({}).expect(403);
    await harness
      .api('buyer')
      .post(purchaseOutcomeBatch)
      .send({ orderIds: [orderId] })
      .expect(403);
  });

  it.each(['parts', 'rewards'])('denies access with only %s enabled', async (selected) => {
    const read = jest.spyOn(simulation, 'myStatement');
    const breakdown = jest.spyOn(simulation, 'myBreakdown');
    const receipt = jest.spyOn(simulation, 'myCompensationReceipt');
    const readHistory = jest.spyOn(simulation, 'myHistory');
    const outcome = jest.spyOn(simulation, 'myOutcome');
    harness = await start(profile(selected), RewardService, undefined, simulation);
    await harness.api('buyer').post(path).send({ orderId }).expect(403);
    await harness.api('buyer').post(purchaseReceipt).send({ orderId }).expect(403);
    await harness.api('buyer').post(purchaseReceipt).send(byReversal).expect(403);
    await harness.api('buyer').post(purchaseReceipts).send(receiptBatch).expect(403);
    await harness.api('buyer').post(purchaseReceipts).send(reversalBatch).expect(403);
    expect(query).not.toHaveBeenCalled();
    await harness
      .api('buyer')
      .post(purchaseStatements)
      .send({ orderIds: [orderId] })
      .expect(403);
    await harness.api('buyer').post(purchaseBreakdown).send({ orderId }).expect(403);
    await harness
      .api('buyer')
      .post(purchaseBreakdowns)
      .send({ orderIds: [orderId], includeLineRefs: true })
      .expect(403);
    await harness.api('buyer').post(history).send({}).expect(403);
    await harness.api('buyer').post(purchaseOutcome).send({ orderId }).expect(403);
    await harness.api('buyer').post(purchaseOutcomes).send({}).expect(403);
    await harness
      .api('buyer')
      .post(purchaseOutcomeBatch)
      .send({ orderIds: [orderId] })
      .expect(403);
    expect(outcome).not.toHaveBeenCalled();
    expect(breakdown).not.toHaveBeenCalled();
    expect(receipt).not.toHaveBeenCalled();
    expect(readHistory).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects unauthorized readers and client-supplied scope before any lookup', async () => {
    const read = jest.spyOn(simulation, 'myStatement');
    const outcome = jest.spyOn(simulation, 'myOutcome');
    const breakdown = jest.spyOn(simulation, 'myBreakdown');
    const receipt = jest.spyOn(simulation, 'myCompensationReceipt');
    harness = await start(enabled, RewardService, undefined, simulation);
    await request(harness.app.getHttpServer()).post(path).send({ orderId }).expect(401);
    await request(harness.app.getHttpServer()).post(purchaseReceipt).send({ orderId }).expect(401);
    await request(harness.app.getHttpServer()).post(purchaseReceipt).send(byReversal).expect(401);
    await request(harness.app.getHttpServer())
      .post(purchaseReceipts)
      .send(receiptBatch)
      .expect(401);
    await request(harness.app.getHttpServer())
      .post(purchaseReceipts)
      .send(reversalBatch)
      .expect(401);
    await request(harness.app.getHttpServer()).post(purchaseOutcome).send({ orderId }).expect(401);
    await request(harness.app.getHttpServer()).post(purchaseOutcomes).send({}).expect(401);
    await request(harness.app.getHttpServer())
      .post(purchaseOutcomeBatch)
      .send({ orderIds: [orderId] })
      .expect(401);
    await request(harness.app.getHttpServer())
      .post(purchaseBreakdowns)
      .send({ orderIds: [orderId] })
      .expect(401);
    await request(harness.app.getHttpServer())
      .post(purchaseStatements)
      .send({ orderIds: [orderId] })
      .expect(401);
    await request(harness.app.getHttpServer())
      .post(purchaseBreakdown)
      .send({ orderId })
      .expect(401);
    await request(harness.app.getHttpServer())
      .post(purchaseBreakdown)
      .send({ orderId, includeLineRefs: true })
      .expect(401);
    for (const actor of ['no-id', 'supplier', 'auditor']) {
      await harness.api(actor).post(purchaseOutcome).send({ orderId }).expect(403);
      await harness.api(actor).post(purchaseOutcomes).send({}).expect(403);
      await harness
        .api(actor)
        .post(purchaseOutcomeBatch)
        .send({ orderIds: [orderId] })
        .expect(403);
      await harness.api(actor).post(path).send({ orderId }).expect(403);
      await harness.api(actor).post(purchaseReceipt).send({ orderId }).expect(403);
      await harness.api(actor).post(purchaseReceipt).send(byReversal).expect(403);
      await harness.api(actor).post(purchaseReceipts).send(receiptBatch).expect(403);
      await harness.api(actor).post(purchaseReceipts).send(reversalBatch).expect(403);
      await harness
        .api(actor)
        .post(purchaseStatements)
        .send({ orderIds: [orderId] })
        .expect(403);
      await harness.api(actor).post(purchaseBreakdown).send({ orderId }).expect(403);
      await harness
        .api(actor)
        .post(purchaseBreakdowns)
        .send({ orderIds: [orderId], includeLineRefs: true })
        .expect(403);
      await harness
        .api(actor)
        .post(purchaseBreakdown)
        .send({ orderId, includeLineRefs: true })
        .expect(403);
    }
    const buyer = harness.api('buyer');
    for (const body of [
      {},
      { orderId: 'bad' },
      scope,
      { orderId, userId: scope.userId },
      { orderId, organizationId: tenantB },
      { orderId, settlementId: 'test' },
      { orderId, ruleId },
      { orderId, grantId: 'test' },
    ]) {
      await buyer.post(path).send(body).expect(400);
      await buyer.post(purchaseOutcome).send(body).expect(400);
      await buyer.post(purchaseBreakdown).send(body).expect(400);
      await buyer.post(purchaseReceipt).send(body).expect(400);
    }
    await buyer.post(purchaseOutcome).query({ userId: scope.userId }).send({ orderId }).expect(400);
    expect(outcome).not.toHaveBeenCalled();
    await buyer
      .post(purchaseReceipt)
      .send({ orderId, receiptRef: 'a'.repeat(64) })
      .expect(400);
    await buyer.post(purchaseReceipt).send({ orderId, includeLineRefs: true }).expect(400);
    await buyer.post(purchaseReceipt).query({ userId: scope.userId }).send({ orderId }).expect(400);
    for (const body of [
      { ...byReversal, orderId },
      { ...byReversal, userId: scope.userId },
      { ...byReversal, organizationId: tenantB },
      { reversalId: orderId },
      { reversalId: byReversal.reversalId + ' ' },
    ]) {
      await buyer.post(purchaseReceipt).send(body).expect(400);
    }
    await buyer.post(purchaseReceipt).query(byReversal).send(byReversal).expect(400);
    expect(query).not.toHaveBeenCalled();
    for (const includeLineRefs of ['true', 1, null, [true]]) {
      await buyer.post(purchaseBreakdown).send({ orderId, includeLineRefs }).expect(400);
    }
    await buyer.post(path).send({ orderId, includeLineRefs: true }).expect(400);
    await buyer
      .post(purchaseBreakdown)
      .query({ includeLineRefs: true })
      .send({ orderId })
      .expect(400);
    await buyer
      .post(purchaseBreakdown)
      .send({ ...scope, includeLineRefs: true })
      .expect(400);
    await buyer
      .post(purchaseBreakdown)
      .send({ orderId, includeLineRefs: true, lineRef: 'a'.repeat(64) })
      .expect(400);
    await buyer.post(path).query({ userId: scope.userId }).send({ orderId }).expect(400);
    await buyer
      .post(purchaseBreakdown)
      .query({ userId: scope.userId })
      .send({ orderId })
      .expect(400);
    expect(receipt).not.toHaveBeenCalled();
    expect(breakdown).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});

describe('GET /v1/rewards/me/issuance and POST statement, breakdown and revocation', () => {
  const path = root + '/me/issuance';
  const statement = path + '/statement';
  const enabled = profile('insurance', 'rewards');
  const owner = { organizationId: tenantA, beneficiaryUserId: 'USR-BUYER' };
  const scope = { ...owner, issuanceId: 'test-issuance' };
  const singleBatch = { issuanceIds: [scope.issuanceId] };
  const asOf = new Date('2026-04-02T00:00:00Z');
  const issued = {
    ...scope,
    status: 'ISSUED',
    verified: true,
    simulated: false,
    kind: 'NEW_SALE',
    issuedAt: '2026-03-31T23:59:59Z',
    revokedAt: null,
  };
  const principal = (organizationId: string) =>
    createSystemContext({
      organizationId,
      callerService: 'economic-service',
      correlationId: 'test-issuance',
    });
  let harness: Awaited<ReturnType<typeof start>>;
  const readIssuance = jest.fn<Promise<unknown>, [string, string]>();
  const fixture = { profile: enabled, readIssuance };
  const provider = issuancePostingFixtureProvider(fixture);

  beforeEach(() => {
    readIssuance.mockReset();
  });
  afterEach(async () => {
    await harness.app.close();
  });

  const issuanceTerms = (target = scope, points = 50, ruleId = 'test-rule') => {
    const { organizationId, beneficiaryUserId } = target;
    const rule = {
      organizationId,
      ruleId,
      source: 'FIXTURE',
      status: 'ACTIVE',
      kind: issued.kind,
      validFrom: issued.issuedAt,
      validTo: null,
      points,
      periodType: 'MONTH',
      periodCap: 80,
    };
    const usage = {
      organizationId,
      beneficiaryUserId,
      ruleId,
      periodKey: '2026-03',
      usedPoints: 0,
    };
    return { rule, usage };
  };

  async function award(
    target: typeof scope,
    status: 'SIMULATED' | 'REPLAY' = 'SIMULATED',
    points = 50,
    ruleId = 'test-rule',
  ): Promise<void> {
    const simulation = harness.app.get(IssuancePostingSimulation);
    const { organizationId } = target;
    const { rule, usage } = issuanceTerms(target, points, ruleId);
    readIssuance.mockResolvedValueOnce({ ...issued, ...target });
    await expect(
      runWithContext(principal(organizationId), () =>
        simulation.simulate(target, { rule, usage }, asOf),
      ),
    ).resolves.toMatchObject({ status });
  }

  function revokeAward(
    issuanceId: string,
    target = owner,
  ): ReturnType<IssuancePostingSimulation['deliverRevocation']> {
    const simulation = harness.app.get(IssuancePostingSimulation);
    readIssuance.mockResolvedValueOnce({
      ...issued,
      ...target,
      issuanceId,
      status: 'REVOKED',
      revokedAt: '2026-04-01T00:00:00Z',
    });
    return runWithContext(principal(target.organizationId), () =>
      simulation.deliverRevocation({ organizationId: target.organizationId, issuanceId }, asOf),
    );
  }

  describe('POST eligibility', () => {
    const eligibility = path + '/eligibility';
    const body = { issuanceId: scope.issuanceId };
    const flags = { source: 'FIXTURE', previewOnly: true };
    const refusal = (reason: string) => ({ ...flags, eligible: false, reason });
    const eligible = (points: string) => ({ ...flags, eligible: true, points });
    const resolve = jest.fn<ReturnType<typeof issuanceTerms> | null, [unknown]>();
    const preview = (actor = 'buyer') => harness.api(actor).post(eligibility).send(body);

    beforeEach(() => {
      resolve.mockReset().mockReturnValue(issuanceTerms());
    });

    const setup = async (): Promise<void> => {
      harness = await start(
        enabled,
        RewardService,
        issuancePostingFixtureProvider(fixture, resolve),
      );
    };

    it('rechecks the owner and opening cap without creating an award or consuming capacity', async () => {
      await setup();
      const terms = issuanceTerms();
      terms.usage.usedPoints = 61;
      resolve.mockReturnValue(terms);
      readIssuance.mockResolvedValue(issued);
      for (let attempt = 0; attempt < 2; attempt++) {
        await preview().expect('Cache-Control', 'private, no-store').expect(200, eligible('19'));
      }
      expect(readIssuance.mock.calls).toEqual([
        [tenantA, scope.issuanceId],
        [tenantA, scope.issuanceId],
      ]);
      expect(resolve.mock.calls).toEqual([[issued], [issued]]);
      await harness.api('buyer').post(statement).send(body).expect(200, {
        source: 'FIXTURE',
        statement: null,
      });
      terms.usage.usedPoints = terms.rule.periodCap;
      await preview().expect(200, refusal('NO_ELIGIBLE_RULE'));
      expect(harness.storage).not.toHaveBeenCalled();
      expect(harness.db.$transaction).not.toHaveBeenCalled();
      expect(harness.enqueue).not.toHaveBeenCalled();
      expect(harness.run).not.toHaveBeenCalled();
      expect(harness.replay).not.toHaveBeenCalled();
    });

    it('uses the live beneficiary bucket, including consumed capacity after an offset', async () => {
      await setup();
      readIssuance.mockResolvedValue(issued);
      await award({ ...scope, organizationId: tenantB });
      await award({ ...scope, issuanceId: 'peer', beneficiaryUserId: 'USR-OTHER' });
      await preview().expect(200, eligible('50'));
      await award({ ...scope, issuanceId: 'earlier' });
      await preview().expect(200, eligible('30'));
      await expect(revokeAward('earlier')).resolves.toStrictEqual({
        status: 'SIMULATED',
        addedPoints: -50,
      });
      await preview().expect(200, eligible('30'));
      await award({ ...scope, issuanceId: 'last' });
      await preview().expect(200, refusal('NO_ELIGIBLE_RULE'));
    });

    it('rechecks concurrent awards and rejects changed opening usage or pinned terms', async () => {
      await setup();
      readIssuance.mockImplementationOnce(async () => {
        await award({ ...scope, issuanceId: 'concurrent' });
        return issued;
      });
      await preview().expect(200, eligible('30'));
      readIssuance.mockResolvedValue(issued);
      const { rule, usage } = issuanceTerms();
      resolve.mockReturnValueOnce({ rule, usage: { ...usage, usedPoints: 1 } });
      await preview().expect(200, refusal('SOURCE_UNCONFIRMED'));
      resolve.mockReturnValueOnce({ rule: { ...rule, periodCap: 500 }, usage });
      await preview().expect(200, refusal('SOURCE_UNCONFIRMED'));
      readIssuance.mockImplementationOnce(async () => {
        await award(scope);
        return issued;
      });
      await preview().expect(200, refusal('ALREADY_EVALUATED'));
    });

    it('rejects duplicate and late evidence without turning a preview into a decision', async () => {
      await setup();
      readIssuance.mockResolvedValue(issued);
      await preview().expect(200, eligible('50'));
      await award(scope);
      await preview().expect(200, refusal('ALREADY_EVALUATED'));
      readIssuance.mockResolvedValueOnce({
        ...issued,
        status: 'REVOKED',
        revokedAt: '2026-04-01T00:00:00Z',
      });
      await preview().expect(200, refusal('SOURCE_UNCONFIRMED'));
      // The advisory read must leave the entire offset to the actual delivery.
      await expect(revokeAward(scope.issuanceId)).resolves.toStrictEqual({
        status: 'SIMULATED',
        addedPoints: -50,
      });
      await preview().expect(200, refusal('ALREADY_EVALUATED'));
      expect(resolve).toHaveBeenCalledTimes(1);
    });

    it('does not reopen an exclusion after the configured rule changes', async () => {
      await setup();
      const simulation = harness.app.get(IssuancePostingSimulation);
      readIssuance.mockResolvedValue(issued);
      resolve.mockReturnValueOnce(null);
      await expect(
        runWithContext(principal(tenantA), () =>
          simulation.deliverPendingIssuance({ organizationId: tenantA, ...body }, asOf),
        ),
      ).resolves.toStrictEqual({ status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' });
      await preview().expect(200, refusal('ALREADY_EVALUATED'));
      expect(resolve).toHaveBeenCalledTimes(1);
    });

    it('honors retained pre-award revocation even when the owner later serves stale evidence', async () => {
      await setup();
      await expect(revokeAward(scope.issuanceId)).resolves.toMatchObject({ status: 'RETAINED' });
      readIssuance.mockResolvedValue(issued);
      await preview().expect(200, refusal('SOURCE_UNCONFIRMED'));
      expect(resolve).not.toHaveBeenCalled();
    });

    it('does not disclose or evaluate revoked, foreign, missing or unverifiable evidence', async () => {
      await setup();
      for (const evidence of [
        null,
        { ...issued, status: 'REVOKED', revokedAt: '2026-04-01T00:00:00Z' },
        { ...issued, beneficiaryUserId: 'USR-OTHER' },
        { ...issued, organizationId: tenantB },
        { ...issued, issuanceId: 'different' },
        { ...issued, verified: false },
        { ...issued, simulated: true },
        { ...issued, issuedAt: '2099-01-01T00:00:00Z' },
      ]) {
        readIssuance.mockResolvedValueOnce(evidence);
        await preview().expect(200, refusal('SOURCE_UNCONFIRMED'));
      }
      readIssuance.mockResolvedValue(issued);
      await preview('operator').expect(200, refusal('SOURCE_UNCONFIRMED'));
      await preview('buyer-foreign').expect(200, refusal('SOURCE_UNCONFIRMED'));
      expect(readIssuance).toHaveBeenLastCalledWith(tenantB, scope.issuanceId);
      expect(resolve).not.toHaveBeenCalled();
    });

    it('fails closed on owner or rule outages and retries from the owner on every request', async () => {
      await setup();
      readIssuance
        .mockRejectedValueOnce(new Error('private owner detail'))
        .mockResolvedValue(issued);
      resolve.mockImplementationOnce(() => {
        throw new Error('private rule detail');
      });
      await preview().expect(200, refusal('UPSTREAM_UNAVAILABLE'));
      expect(resolve).not.toHaveBeenCalled();
      await preview().expect(200, refusal('UPSTREAM_UNAVAILABLE'));
      await preview().expect(200, eligible('50'));
      expect(readIssuance).toHaveBeenCalledTimes(3);
    });

    it('refuses missing rules and mismatched rule or usage snapshots', async () => {
      await setup();
      readIssuance.mockResolvedValue(issued);
      const { rule, usage } = issuanceTerms();
      for (const terms of [
        null,
        { rule: { ...rule, organizationId: tenantB }, usage },
        { rule, usage: { ...usage, beneficiaryUserId: 'USR-OTHER' } },
        { rule, usage: { ...usage, periodKey: '2026-04' } },
        { rule, usage: { ...usage, usedPoints: -1 } },
      ]) {
        resolve.mockReturnValueOnce(terms);
        await preview().expect(200, refusal('NO_ELIGIBLE_RULE'));
      }
      await preview().expect(200, eligible('50'));
    });

    it('binds every admitted role to its own beneficiary, including administrators', async () => {
      await setup();
      const actors = ['buyer', 'operator', 'admin', 'manager', 'unionAdmin', 'orgAdmin'];
      for (const actor of actors) {
        const target = { ...scope, beneficiaryUserId: 'USR-' + actor.toUpperCase() };
        readIssuance.mockResolvedValueOnce({ ...issued, ...target });
        resolve.mockReturnValueOnce(issuanceTerms(target));
        await preview(actor).expect(200, eligible('50'));
        readIssuance.mockResolvedValueOnce({ ...issued, beneficiaryUserId: 'USR-OTHER' });
        await preview(actor).expect(200, refusal('SOURCE_UNCONFIRMED'));
      }
      expect(resolve).toHaveBeenCalledTimes(actors.length);
    });

    it('only accepts an issuance ID from an authorized platform user', async () => {
      await setup();
      await request(harness.app.getHttpServer()).post(eligibility).send(body).expect(401);
      for (const actor of ['no-id', 'auditor', 'supplier']) await preview(actor).expect(403);
      const buyer = harness.api('buyer');
      for (const invalid of [
        {},
        { issuanceId: '../other' },
        { ...body, amountMinor: '100' },
        { ...body, points: 100 },
        { ...body, organizationId: tenantB },
        { ...body, beneficiaryUserId: 'USR-OTHER' },
        { ...body, ...issuanceTerms() },
      ]) {
        await buyer.post(eligibility).send(invalid).expect(400);
      }
      await buyer.post(eligibility).query({ points: 100 }).send(body).expect(400);
      expect(readIssuance).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
    });

    it('requires an explicitly configured rule resolver', async () => {
      harness = await start(enabled, RewardService, provider);
      await preview().expect(403);
      expect(readIssuance).not.toHaveBeenCalled();
    });

    it('rejects a fixture from another province before looking up the issuance', async () => {
      const foreign = { ...fixture, profile: enabled.replace('test', 'other') };
      harness = await start(
        enabled,
        RewardService,
        issuancePostingFixtureProvider(foreign, resolve),
      );
      await preview().expect(403);
      expect(readIssuance).not.toHaveBeenCalled();
    });

    it('rechecks the fixture modules after an in-flight owner read', async () => {
      const modules = ['insurance', 'rewards'];
      const adapter = { profile: { provinceId: 'test', modules }, readIssuance };
      harness = await start(
        enabled,
        RewardService,
        issuancePostingFixtureProvider(adapter, resolve),
      );
      readIssuance.mockImplementationOnce(async () => {
        modules.pop();
        return issued;
      });
      await preview().expect(403);
      expect(resolve).not.toHaveBeenCalled();
    });

    it.each([profile('insurance'), profile('rewards')])(
      'requires both modules for %s',
      async (raw) => {
        harness = await start(raw, RewardService, issuancePostingFixtureProvider(fixture, resolve));
        await preview().expect(403);
        expect(readIssuance).not.toHaveBeenCalled();
      },
    );
  });

  it('pages only personal pre-award fixture rows without changing grants or balances', async () => {
    harness = await start(enabled, RewardService, provider);
    const simulation = harness.app.get(IssuancePostingSimulation);
    const beneficiary = { organizationId: fixtureOrg, beneficiaryUserId: fixtureUser };
    const peer = { ...beneficiary, beneficiaryUserId: 'USR-TEST-PEER' };
    const foreign = { ...beneficiary, organizationId: tenantB };
    const active = { ...beneficiary, issuanceId: 'active' };
    const offset = { ...beneficiary, issuanceId: 'offset' };
    await award(active);
    await award(offset);
    await expect(revokeAward(offset.issuanceId, beneficiary)).resolves.toStrictEqual({
      status: 'SIMULATED',
      addedPoints: -30,
    });
    const buyer = harness.api('fixture-owner');
    const history = await buyer.get(path).expect(200);
    expect(history.body.summary).toStrictEqual({
      originalPoints: '80',
      compensationPoints: '-30',
      remainingPoints: '50',
    });
    const balances = () =>
      runWithContext(principal(fixtureOrg), () =>
        [active, offset].map((key) => simulation.reversal(key)?.balance(key)),
      );
    const before = balances();
    expect(before).toMatchObject([{ netPoints: 50 }, { netPoints: 0 }]);
    for (const [id, target] of [
      ['z-first', beneficiary],
      ['peer-row', peer],
      ['foreign-row', foreign],
      ['a-last', beneficiary],
      ['a-last', foreign],
    ] as const) {
      await expect(revokeAward(id, target)).resolves.toStrictEqual({
        status: 'RETAINED',
        addedPoints: 0,
      });
    }
    readIssuance.mockClear();
    const checkpoint = () =>
      runWithContext(principal(fixtureOrg), () =>
        simulation.checkpointTenant({ organizationId: fixtureOrg }, 'test'),
      );
    const saved = checkpoint();
    expect(saved).not.toBeNull();
    await buyer
      .get(issuanceRevocations)
      .query({ limit: 1 })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { ...retainedPage('z-first'), nextCursor: 'z-first' });
    await buyer
      .get(issuanceRevocations)
      .query({ cursor: 'z-first', limit: 1 })
      .expect(200, retainedPage('a-last'));
    await buyer.get(issuanceRevocations).query({ cursor: 'a-last' }).expect(200, retainedPage());
    await harness
      .api('fixture-peer')
      .get(issuanceRevocations)
      .expect(200, retainedPage('peer-row'));
    await harness
      .api('fixture-foreign')
      .get(issuanceRevocations)
      .expect(200, retainedPage('foreign-row', 'a-last'));
    for (const [actor, cursor] of [
      ['fixture-peer', 'z-first'],
      ['fixture-foreign', 'z-first'],
      ['fixture-owner', 'peer-row'],
      ['fixture-owner', 'foreign-row'],
      ['fixture-owner', 'active'],
      ['fixture-owner', 'offset'],
      ['fixture-owner', 'missing'],
    ] as const) {
      const refused = await harness
        .api(actor)
        .get(issuanceRevocations)
        .query({ cursor })
        .expect(400);
      expect(refused.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
      });
      expect(refused.text).not.toContain(cursor);
      expect(refused.body).not.toHaveProperty('revocations');
    }
    await buyer.get(path).query({ cursor: 'z-first' }).expect(400);
    await buyer.get(path).expect(200, history.body);
    expect(balances()).toStrictEqual(before);
    expect(checkpoint()).toStrictEqual(saved);
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  const refusalRow = (issuanceId: string) => ({
    issuanceId,
    outcome: retainedRevocation.revocation,
  });
  const compensatedRow = (
    issuanceId: string,
    originalPoints: string,
    capReductionPoints: string,
  ) => ({
    issuanceId,
    outcome: {
      status: 'COMPENSATED',
      grantPoints: '50',
      capReductionPoints,
      originalPoints,
      compensationPoints: '-' + originalPoints,
      remainingPoints: '0',
    },
  });

  const postedRow = (issuanceId: string) => ({
    issuanceId,
    outcome: {
      status: 'POSTED',
      grantPoints: '50',
      capReductionPoints: '0',
      originalPoints: '50',
      compensationPoints: '0',
      remainingPoints: '50',
    },
  });

  it('resumes the same sources after the cursor and the next award are compensated and restored', async () => {
    harness = await start(enabled, RewardService, provider);
    const tenant = { organizationId: fixtureOrg };
    const beneficiary = { ...tenant, beneficiaryUserId: fixtureUser };
    const grant = { ...beneficiary, issuanceId: 'z-grant' };
    const capped = { ...beneficiary, issuanceId: 'a-capped' };
    await award(grant);
    await award(capped);
    await award(grant, 'REPLAY');
    for (const id of ['first', 'second']) {
      await expect(revokeAward(id, beneficiary)).resolves.toStrictEqual({
        status: 'RETAINED',
        addedPoints: 0,
      });
    }

    readIssuance.mockClear();
    const initial = await harness
      .api('fixture-owner')
      .get(issuanceOutcomes)
      .query({ limit: 2 })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        items: [refusalRow('first'), postedRow(grant.issuanceId)],
        nextCursor: grant.issuanceId,
      });
    expect(readIssuance).not.toHaveBeenCalled();
    for (const [id, addedPoints] of [
      [capped.issuanceId, -30],
      [grant.issuanceId, -50],
    ] as const) {
      await expect(revokeAward(id, beneficiary)).resolves.toStrictEqual({
        status: 'SIMULATED',
        addedPoints,
      });
    }
    const checkpoint = () =>
      runWithContext(fixtureSystem, () =>
        harness.app.get(IssuancePostingSimulation).checkpointTenant(tenant, 'test'),
      );
    const saved = JSON.stringify(checkpoint());
    const after = { cursor: initial.body.nextCursor, limit: 1 };
    const continuation = { source: 'FIXTURE', items: [refusalRow('second')], nextCursor: 'second' };
    await harness.api('fixture-owner').get(issuanceOutcomes).query(after).expect(200, continuation);
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
    await harness.app.close();
    readIssuance.mockReset();
    const restored = runWithContext(fixtureSystem, () =>
      IssuancePostingFixtureStore.restore(fixture, tenant, JSON.parse(saved), asOf),
    );
    if (!restored) throw new Error('Missing issuance history');
    harness = await start(enabled, RewardService, {
      ...provider,
      useFactory: () => new IssuancePostingSimulation(restored),
    });
    for (const id of [grant.issuanceId, capped.issuanceId, 'first', 'second']) {
      await expect(revokeAward(id, beneficiary)).resolves.toStrictEqual({
        status: 'REPLAY',
        addedPoints: 0,
      });
    }
    readIssuance.mockClear();
    const buyer = harness.api('fixture-owner');
    await buyer.get(issuanceOutcomes).query(after).expect(200, continuation);
    const offset = compensatedRow(capped.issuanceId, '30', '20');
    await buyer
      .get(issuanceOutcomes)
      .query({ cursor: continuation.nextCursor, limit: 1 })
      .expect(200, { source: 'FIXTURE', items: [offset] });
    await buyer
      .get(issuanceOutcomes)
      .query({ cursor: capped.issuanceId })
      .expect(200, { source: 'FIXTURE', items: [] });
    await buyer.get(issuanceOutcomes).expect(200, {
      source: 'FIXTURE',
      items: [
        refusalRow('first'),
        compensatedRow(grant.issuanceId, '50', '0'),
        refusalRow('second'),
        offset,
      ],
    });
    expect((await buyer.get(path).expect(200)).body.summary).toStrictEqual({
      originalPoints: '80',
      compensationPoints: '-80',
      remainingPoints: '0',
    });
    expect(checkpoint()).toStrictEqual(JSON.parse(saved));
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('interleaves personal refusals and frozen offsets across cursors and duplicate deliveries', async () => {
    harness = await start(enabled, RewardService, provider);
    const simulation = harness.app.get(IssuancePostingSimulation);
    const beneficiary = { organizationId: fixtureOrg, beneficiaryUserId: fixtureUser };
    const peer = { ...beneficiary, beneficiaryUserId: 'USR-TEST-PEER' };
    const foreign = { ...beneficiary, organizationId: tenantB };
    const buyer = harness.api('fixture-owner');
    await award({ ...beneficiary, issuanceId: 'full' });
    await award({ ...beneficiary, issuanceId: 'capped' });
    await award({ ...beneficiary, issuanceId: 'active' }, 'SIMULATED', 50, 'other-rule');
    await award({ ...peer, issuanceId: 'peer-grant' });
    await award({ ...foreign, issuanceId: 'foreign-grant' });
    for (const [id, target, addedPoints] of [
      ['z-first', beneficiary, 0],
      ['peer-grant', peer, -50],
      ['capped', beneficiary, -30],
      ['foreign-grant', foreign, -50],
      ['full', foreign, 0],
      ['a-last', beneficiary, 0],
      ['full', beneficiary, -50],
    ] as const) {
      await expect(revokeAward(id, target)).resolves.toStrictEqual({
        status: addedPoints === 0 ? 'RETAINED' : 'SIMULATED',
        addedPoints,
      });
    }
    const items = [
      refusalRow('z-first'),
      compensatedRow('full', '50', '0'),
      refusalRow('a-last'),
      compensatedRow('capped', '30', '20'),
    ];
    const checkpoint = () =>
      runWithContext(fixtureSystem, () =>
        simulation.checkpointTenant({ organizationId: fixtureOrg }, 'test'),
      );
    const saved = checkpoint();
    expect(saved).not.toBeNull();
    await buyer
      .get(revokedOutcomes)
      .query({ limit: 1 })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { source: 'FIXTURE', items: items.slice(0, 1), nextCursor: 'z-first' });
    for (const id of ['z-first', 'full', 'z-first', 'full']) {
      await expect(revokeAward(id, beneficiary)).resolves.toStrictEqual({
        status: 'REPLAY',
        addedPoints: 0,
      });
    }
    readIssuance.mockClear();
    await buyer
      .get(revokedOutcomes)
      .query({ cursor: 'z-first', limit: 1 })
      .expect(200, { source: 'FIXTURE', items: items.slice(1, 2), nextCursor: 'full' });
    await buyer
      .get(revokedOutcomes)
      .query({ cursor: 'full', limit: 2 })
      .expect(200, { source: 'FIXTURE', items: items.slice(2) });
    await buyer
      .get(revokedOutcomes)
      .query({ cursor: 'capped' })
      .expect(200, { source: 'FIXTURE', items: [] });
    await buyer.get(revokedOutcomes).expect(200, { source: 'FIXTURE', items });
    await buyer.get(issuanceOutcomes).expect(200, {
      source: 'FIXTURE',
      items: [...items, postedRow('active')],
    });
    for (const list of [revokedOutcomes, issuanceOutcomes]) {
      await harness
        .api('fixture-peer')
        .get(list)
        .expect(200, { source: 'FIXTURE', items: [compensatedRow('peer-grant', '50', '0')] });
      await harness
        .api('fixture-foreign')
        .get(list)
        .expect(200, {
          source: 'FIXTURE',
          items: [refusalRow('full'), compensatedRow('foreign-grant', '50', '0')],
        });
    }
    for (const [actor, cursor] of [
      ['fixture-peer', 'z-first'],
      ['fixture-foreign', 'capped'],
      ['fixture-owner', 'peer-grant'],
      ['fixture-owner', 'foreign-grant'],
      ['fixture-owner', 'active'],
      ['fixture-owner', 'missing'],
    ] as const) {
      const lists = cursor === 'active' ? [revokedOutcomes] : [revokedOutcomes, issuanceOutcomes];
      for (const list of lists) {
        const denied = await harness.api(actor).get(list).query({ cursor }).expect(400);
        expect(denied.body).toMatchObject({
          code: 'VALIDATION_FAILED',
          details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
        });
        expect(denied.text).not.toContain(cursor);
        expect(denied.body).not.toHaveProperty('items');
      }
    }
    expect(checkpoint()).toStrictEqual(saved);
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('keeps duplicate pre-award revocations private and outside award totals', async () => {
    harness = await start(enabled, RewardService, provider);
    const body = { issuanceId: scope.issuanceId };
    const buyer = harness.api('buyer');
    for (const status of ['RETAINED', 'REPLAY']) {
      await expect(revokeAward(scope.issuanceId)).resolves.toStrictEqual({
        status,
        addedPoints: 0,
      });
      await buyer
        .post(issuanceRevocation)
        .send(body)
        .expect('Cache-Control', 'private, no-store')
        .expect(200, retainedRevocation);
      await buyer.post(issuanceOutcome).send(body).expect(200, retainedOutcome);
      await buyer.post(issuanceReceipt).send(body).expect(200, missingReceipt);
      await buyer
        .post(issuanceReceipts)
        .send(singleBatch)
        .expect(200, { source: 'FIXTURE', items: [{ ...body, receipt: null }] });
    }
    for (const actor of ['buyer', 'peer', 'admin', 'other']) {
      const request = actor === 'buyer' ? { issuanceId: 'test-missing' } : body;
      await harness
        .api(actor)
        .post(issuanceRevocation)
        .send(request)
        .expect('Cache-Control', 'private, no-store')
        .expect(200, missingRevocation);
      await harness.api(actor).post(issuanceOutcome).send(request).expect(200, missingOutcome);
    }
    await buyer.get(path).expect(200, {
      source: 'FIXTURE',
      history: [],
      summary: { originalPoints: '0', compensationPoints: '0', remainingPoints: '0' },
    });
    expect(readIssuance).toHaveBeenCalledTimes(2);
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('returns the capped statement and breakdown through posting and revocation retries without side effects', async () => {
    harness = await start(enabled, RewardService, provider);
    expect(harness.app.get(RewardService).grantsAvailable).toBe(false);
    const simulation = harness.app.get(IssuancePostingSimulation);
    const second = { ...scope, issuanceId: 'test-capped' };
    const body = { issuanceId: second.issuanceId };
    let firstReceipt: unknown;
    const read = async (
      status: 'POSTED' | 'COMPENSATED',
      compensationPoints: string,
      remainingPoints: string,
    ): Promise<void> => {
      const points = { originalPoints: '30', compensationPoints, remainingPoints };
      const buyer = harness.api('buyer');
      await buyer.post(issuanceRevocation).send(body).expect(200, missingRevocation);
      await buyer
        .post(statement)
        .send(body)
        .expect('Cache-Control', 'private, no-store')
        .expect(200, { source: 'FIXTURE', statement: points });
      await buyer
        .post(issuanceBreakdown)
        .send(body)
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          statement: { ...points, grantPoints: '50', capReductionPoints: '20' },
        });
      await buyer
        .post(issuanceOutcome)
        .send(body)
        .expect(200, {
          source: 'FIXTURE',
          outcome: { status, ...points, grantPoints: '50', capReductionPoints: '20' },
        });
      const response = await buyer
        .post(issuanceReceipt)
        .send(body)
        .expect('Cache-Control', 'private, no-store')
        .expect(200);
      if (status === 'POSTED') {
        expect(response.body).toStrictEqual(missingReceipt);
        return;
      }
      firstReceipt ??= response.body;
      expect(response.body).toStrictEqual(firstReceipt);
      expect(response.body).toStrictEqual({
        source: 'FIXTURE',
        receipt: {
          receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
          status,
          ...points,
          grantPoints: '50',
          capReductionPoints: '20',
        },
      });
    };
    await award(scope);
    await award(second);
    await read('POSTED', '0', '30');
    await award(second, 'REPLAY');
    await read('POSTED', '0', '30');
    readIssuance.mockResolvedValue({
      ...issued,
      ...second,
      status: 'REVOKED',
      revokedAt: '2026-04-01T00:00:00Z',
    });
    for (const [status, addedPoints] of [
      ['SIMULATED', -30],
      ['REPLAY', 0],
    ] as const) {
      await expect(
        runWithContext(principal(tenantA), () =>
          simulation.deliverRevocation({ organizationId: tenantA, ...body }, asOf),
        ),
      ).resolves.toStrictEqual({ status, addedPoints });
      await read('COMPENSATED', '-30', '0');
    }
    for (const actor of ['buyer', 'peer', 'admin', 'other']) {
      const request = actor === 'buyer' ? { issuanceId: 'test-missing' } : body;
      await harness
        .api(actor)
        .post(issuanceReceipt)
        .send(request)
        .expect('Cache-Control', 'private, no-store')
        .expect(200, missingReceipt);
    }
    expect(readIssuance).toHaveBeenCalledTimes(5);
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('keeps equal-value receipts bound to their issuances through late confirmation and replay', async () => {
    harness = await start(enabled, RewardService, provider);
    const simulation = harness.app.get(IssuancePostingSimulation);
    const buyer = harness.api('buyer');
    const second = { ...owner, issuanceId: 'test-second' };
    const issuanceIds = [second.issuanceId, scope.issuanceId];
    for (const target of [scope, second]) await award(target, 'SIMULATED', 40);
    const confirmed = { status: 'SIMULATED', addedPoints: -40 };
    await expect(revokeAward(scope.issuanceId)).resolves.toStrictEqual(confirmed);
    const read = async (issuanceId: string): Promise<PersonalIssuanceCompensationReceipt> => {
      const response = await buyer.post(issuanceReceipt).send({ issuanceId }).expect(200);
      const { receipt }: { receipt: PersonalIssuanceCompensationReceipt } = response.body;
      expect(receipt).toStrictEqual({
        receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
        status: 'COMPENSATED',
        grantPoints: '40',
        capReductionPoints: '0',
        originalPoints: '40',
        compensationPoints: '-40',
        remainingPoints: '0',
      });
      return receipt;
    };
    const first = await read(scope.issuanceId);
    const batch = (receipt: PersonalIssuanceCompensationReceipt | null) =>
      buyer
        .post(issuanceReceipts)
        .send({ issuanceIds })
        .expect(200, {
          source: 'FIXTURE',
          items: [
            { issuanceId: second.issuanceId, receipt },
            { issuanceId: scope.issuanceId, receipt: first },
          ],
        });
    const deliver = () =>
      runWithContext(principal(tenantA), () =>
        simulation.deliverRevocation(
          { organizationId: tenantA, issuanceId: second.issuanceId },
          asOf,
        ),
      );
    readIssuance.mockRejectedValueOnce(new Error('private owner failure'));
    await expect(deliver()).resolves.toStrictEqual({
      status: 'REFUSED',
      reason: 'UPSTREAM_UNAVAILABLE',
    });
    await batch(null);
    readIssuance.mockResolvedValueOnce({
      ...issued,
      ...second,
      organizationId: tenantB,
      status: 'REVOKED',
      revokedAt: '2026-04-01T00:00:00Z',
    });
    await expect(deliver()).resolves.toStrictEqual({
      status: 'REFUSED',
      reason: 'SOURCE_UNCONFIRMED',
    });
    await batch(null);
    await expect(revokeAward(second.issuanceId)).resolves.toStrictEqual(confirmed);
    const next = await read(second.issuanceId);
    expect(next.receiptRef).not.toBe(first.receiptRef);
    await batch(next);
    await expect(revokeAward(second.issuanceId)).resolves.toStrictEqual({
      status: 'REPLAY',
      addedPoints: 0,
    });
    await batch(next);
    expect(readIssuance).toHaveBeenCalledTimes(7);
  });

  it('withholds the whole receipt batch for a substituted grant or inconsistent offset', async () => {
    harness = await start(enabled, RewardService, provider);
    const simulation = harness.app.get(IssuancePostingSimulation);
    const issuanceIds = ['test-valid', scope.issuanceId];
    for (const issuanceId of issuanceIds) {
      await award({ ...owner, issuanceId });
      await expect(revokeAward(issuanceId)).resolves.toMatchObject({ status: 'SIMULATED' });
    }
    const reversal = runWithContext(principal(tenantA), () => simulation.reversal(scope));
    const entry = reversal?.['entries'].get(scope.issuanceId);
    if (!entry?.offset) throw new Error('Missing fixture offset');
    const { original, offset } = entry;
    const buyer = harness.api('buyer');
    const batch = () => buyer.post(issuanceReceipts).send({ issuanceIds });
    const valid = await batch().expect(200);
    const { items }: { items: PersonalIssuanceCompensationReceiptItem[] } = valid.body;
    const refs = items.map(({ receipt }) => receipt!.receiptRef);
    expect(refs).toStrictEqual([expect.any(String), expect.any(String)]);
    readIssuance.mockClear();
    const denied = async (): Promise<void> => {
      const response = await batch().expect(403);
      expect(response.body).not.toHaveProperty('items');
      expectNotDisclosed(response.body, [...issuanceIds, ...refs]);
    };
    entry.original = { ...original, ruleId: 'test-other-rule' };
    await denied();
    entry.original = original;
    for (const change of [
      { issuanceId: 'test-valid' },
      { ruleId: 'test-other-rule' },
      { points: -29 },
      { revokedAt: '2026-03-01T00:00:00Z' },
    ]) {
      entry.offset = { ...offset, ...change };
      await denied();
    }
    entry.offset = offset;
    await batch().expect(200, valid.body);
    expect(readIssuance).not.toHaveBeenCalled();
  });

  it('rechecks five mixed issuance statements, outcomes, breakdowns and receipts in order without writes or source calls', async () => {
    harness = await start(enabled, RewardService, provider);
    const simulation = harness.app.get(IssuancePostingSimulation);
    await award(scope);
    await award({ ...owner, issuanceId: 'test-offset' });
    await award({ ...scope, issuanceId: 'test-peer', beneficiaryUserId: 'USR-PEER' });
    await expect(revokeAward('test-offset')).resolves.toStrictEqual({
      status: 'SIMULATED',
      addedPoints: -30,
    });
    await expect(revokeAward('test-before')).resolves.toStrictEqual({
      status: 'RETAINED',
      addedPoints: 0,
    });
    const checkpoint = () =>
      runWithContext(principal(tenantA), () =>
        simulation.checkpointTenant({ organizationId: tenantA }, 'test'),
      );
    const before = checkpoint();
    expect(before).not.toBeNull();
    readIssuance.mockClear();
    const read = jest.spyOn(simulation, 'myOutcome');
    const issuanceIds = [
      'test-offset',
      'test-peer',
      'test-before',
      'test-missing',
      scope.issuanceId,
    ];
    const buyer = harness.api('buyer');
    const recheck = () =>
      buyer
        .post(issuanceOutcomes)
        .send({ issuanceIds })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: [
            {
              issuanceId: 'test-offset',
              outcome: {
                status: 'COMPENSATED',
                grantPoints: '50',
                capReductionPoints: '20',
                originalPoints: '30',
                compensationPoints: '-30',
                remainingPoints: '0',
              },
            },
            { issuanceId: 'test-peer', outcome: null },
            { issuanceId: 'test-before', outcome: retainedRevocation.revocation },
            { issuanceId: 'test-missing', outcome: null },
            {
              issuanceId: scope.issuanceId,
              outcome: {
                status: 'POSTED',
                grantPoints: '50',
                capReductionPoints: '0',
                originalPoints: '50',
                compensationPoints: '0',
                remainingPoints: '50',
              },
            },
          ],
        });
    await recheck();
    await recheck();
    expect(read.mock.calls).toStrictEqual([...issuanceIds, ...issuanceIds].map((id) => [id]));
    await buyer
      .post(issuanceStatements)
      .send({ issuanceIds })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        items: [
          {
            issuanceId: 'test-offset',
            statement: { originalPoints: '30', compensationPoints: '-30', remainingPoints: '0' },
          },
          { issuanceId: 'test-peer', statement: null },
          { issuanceId: 'test-before', statement: null },
          { issuanceId: 'test-missing', statement: null },
          {
            issuanceId: scope.issuanceId,
            statement: { originalPoints: '50', compensationPoints: '0', remainingPoints: '50' },
          },
        ],
      });
    const items = [
      {
        issuanceId: 'test-offset',
        statement: {
          grantPoints: '50',
          capReductionPoints: '20',
          originalPoints: '30',
          compensationPoints: '-30',
          remainingPoints: '0',
        },
      },
      { issuanceId: 'test-peer', statement: null },
      { issuanceId: 'test-before', statement: null },
      { issuanceId: 'test-missing', statement: null },
      {
        issuanceId: scope.issuanceId,
        statement: {
          grantPoints: '50',
          capReductionPoints: '0',
          originalPoints: '50',
          compensationPoints: '0',
          remainingPoints: '50',
        },
      },
    ];
    for (const { issuanceId, statement } of items) {
      await buyer
        .post(issuanceBreakdown)
        .send({ issuanceId })
        .expect(200, { source: 'FIXTURE', statement });
    }
    const breakdown = jest.spyOn(simulation, 'myBreakdown');
    const batch = () =>
      buyer
        .post(issuanceBreakdowns)
        .send({ issuanceIds })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, { source: 'FIXTURE', items });
    await batch();
    await batch();
    expect(breakdown.mock.calls).toStrictEqual([...issuanceIds, ...issuanceIds].map((id) => [id]));
    const offset = await buyer
      .post(issuanceReceipt)
      .send({ issuanceId: 'test-offset' })
      .expect(200);
    expect(offset.body.receipt).toStrictEqual({
      ...items[0]!.statement,
      status: 'COMPENSATED',
      receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const receipt = jest.spyOn(simulation, 'myCompensationReceipt');
    const receipts = () =>
      buyer
        .post(issuanceReceipts)
        .send({ issuanceIds })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: issuanceIds.map((issuanceId) => ({
            issuanceId,
            receipt: issuanceId === 'test-offset' ? offset.body.receipt : null,
          })),
        });
    await receipts();
    await receipts();
    expect(receipt.mock.calls).toStrictEqual([...issuanceIds, ...issuanceIds].map((id) => [id]));
    expect(checkpoint()).toStrictEqual(before);
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
    expect(harness.tx.reward.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.createMany).not.toHaveBeenCalled();
  });

  it('makes unowned issuance statements, outcomes and receipts indistinguishable from absent IDs in a batch', async () => {
    harness = await start(enabled, RewardService, provider);
    await award(scope);
    await award({ ...owner, issuanceId: 'test-offset' });
    await expect(revokeAward('test-offset')).resolves.toMatchObject({ status: 'SIMULATED' });
    await expect(revokeAward('test-before')).resolves.toMatchObject({ status: 'RETAINED' });
    const issuanceIds = [scope.issuanceId, 'test-offset', 'test-before', 'test-absent'];
    for (const actor of ['peer', 'admin', 'buyer-foreign']) {
      for (const endpoint of [issuanceStatements, issuanceBreakdowns]) {
        await harness
          .api(actor)
          .post(endpoint)
          .send({ issuanceIds })
          .expect('Cache-Control', 'private, no-store')
          .expect(200, {
            source: 'FIXTURE',
            items: issuanceIds.map((issuanceId) => ({ issuanceId, statement: null })),
          });
      }
      await harness
        .api(actor)
        .post(issuanceReceipts)
        .send({ issuanceIds })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: issuanceIds.map((issuanceId) => ({ issuanceId, receipt: null })),
        });
      await harness
        .api(actor)
        .post(issuanceOutcomes)
        .send({ issuanceIds })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          items: issuanceIds.map((issuanceId) => ({ issuanceId, outcome: null })),
        });
    }
    expect(readIssuance).toHaveBeenCalledTimes(4);
  });

  it.each([issuanceStatements, issuanceOutcomes, issuanceBreakdowns, issuanceReceipts])(
    'denies unauthorized or invalid batches before the first lookup on %s',
    async (endpoint) => {
      harness = await start(enabled, RewardService, provider);
      const simulation = harness.app.get(IssuancePostingSimulation);
      const read = jest.spyOn(simulation, 'myOutcome');
      const readStatement = jest.spyOn(simulation, 'myStatement');
      const breakdown = jest.spyOn(simulation, 'myBreakdown');
      const receipt = jest.spyOn(simulation, 'myCompensationReceipt');
      await request(harness.app.getHttpServer()).post(endpoint).send(singleBatch).expect(401);
      for (const actor of ['supplier', 'auditor', 'no-id']) {
        await harness.api(actor).post(endpoint).send(singleBatch).expect(403);
      }
      const buyer = harness.api('buyer');
      for (const invalid of [
        {},
        { issuanceId: scope.issuanceId },
        { issuanceIds: scope.issuanceId },
        { issuanceIds: [] },
        { issuanceIds: ['a', 'b', 'a'] },
        { issuanceIds: ['a', 'b', 'c', 'd', 'e', 'f'] },
        { ...singleBatch, organizationId: tenantB },
        { ...singleBatch, beneficiaryUserId: 'USR-PEER' },
        { ...singleBatch, grantPoints: '999' },
        { ...singleBatch, compensationPoints: '-50' },
        { ...singleBatch, receiptRef: 'a'.repeat(64) },
        ...['', 'bad/id', 'x'.repeat(129), 1, null].map((id) => ({
          issuanceIds: [scope.issuanceId, id],
        })),
      ]) {
        await buyer.post(endpoint).send(invalid).expect(400);
      }
      await buyer.post(endpoint).query({ limit: 1 }).send(singleBatch).expect(400);
      expect(read).not.toHaveBeenCalled();
      expect(readStatement).not.toHaveBeenCalled();
      expect(breakdown).not.toHaveBeenCalled();
      expect(receipt).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();
    },
  );

  it.each([statement, issuanceBreakdown, issuanceOutcome])(
    'gives the same private miss for missing, peer and foreign issuances on %s',
    async (endpoint) => {
      harness = await start(enabled, RewardService, provider);
      await award({ ...scope, issuanceId: 'test-peer', beneficiaryUserId: 'USR-PEER' });
      await award({ ...scope, organizationId: tenantB, issuanceId: 'test-foreign' });
      for (const issuanceId of ['test-missing', 'test-peer', 'test-foreign']) {
        await harness
          .api('buyer')
          .post(endpoint)
          .send({ issuanceId })
          .expect('Cache-Control', 'private, no-store')
          .expect(
            200,
            endpoint === issuanceOutcome ? missingOutcome : { source: 'FIXTURE', statement: null },
          );
      }
      expect(readIssuance).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    [statement, 'myStatement'],
    [issuanceBreakdown, 'myBreakdown'],
    [issuanceOutcome, 'myOutcome'],
    [issuanceReceipt, 'myCompensationReceipt'],
    [issuanceRevocation, 'myRevocation'],
  ] as const)(
    'rejects unauthorized reads and scope overrides before lookup on %s',
    async (endpoint, method) => {
      harness = await start(enabled, RewardService, provider);
      const read = jest.spyOn(harness.app.get(IssuancePostingSimulation), method);
      const body = { issuanceId: scope.issuanceId };
      await request(harness.app.getHttpServer()).post(endpoint).send(body).expect(401);
      for (const actor of ['supplier', 'auditor', 'no-id']) {
        await harness.api(actor).post(endpoint).send(body).expect(403);
      }
      const buyer = harness.api('buyer');
      for (const invalid of [
        {},
        { ...body, organizationId: tenantB },
        { ...body, beneficiaryUserId: 'USR-PEER' },
        { ...body, grantPoints: '999' },
        ...['', 'bad/id', 'x'.repeat(129), [scope.issuanceId], 1].map((issuanceId) => ({
          issuanceId,
        })),
      ]) {
        await buyer.post(endpoint).send(invalid).expect(400);
      }
      await buyer.post(endpoint).query({ limit: 1 }).send(body).expect(400);
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('shares one award and compensation across deliveries and private reads only within one app', async () => {
    harness = await start(enabled, RewardService, provider);
    await award(scope);
    await award(scope, 'REPLAY');
    const delivery = { organizationId: tenantA, issuanceId: scope.issuanceId };
    const simulation = harness.app.get(IssuancePostingSimulation);
    await runWithContext(principal(tenantB), async () => {
      expect(simulation.history(owner)).toBeNull();
      expect(simulation.reversal(scope)).toBeNull();
      await expect(simulation.deliverRevocation(delivery, asOf)).resolves.toStrictEqual({
        status: 'REFUSED',
        reason: 'SOURCE_UNCONFIRMED',
      });
    });
    expect(readIssuance).toHaveBeenCalledTimes(2);
    readIssuance.mockResolvedValue({
      ...issued,
      status: 'REVOKED',
      revokedAt: '2026-04-01T00:00:00Z',
    });
    await runWithContext(principal(tenantA), async () => {
      const revoke = () => simulation.deliverRevocation(delivery, asOf);
      await expect(revoke()).resolves.toStrictEqual({ status: 'SIMULATED', addedPoints: -50 });
      await expect(revoke()).resolves.toStrictEqual({ status: 'REPLAY', addedPoints: 0 });
      expect(simulation.reversal(scope)?.balance(scope)?.offsets).toHaveLength(1);
    });
    await harness
      .api('buyer')
      .get(path)
      .expect(200, {
        source: 'FIXTURE',
        history: [
          {
            issuanceId: scope.issuanceId,
            originalPoints: 50,
            compensationPoints: -50,
            remainingPoints: 0,
          },
        ],
        summary: { originalPoints: '50', compensationPoints: '-50', remainingPoints: '0' },
      });
    await harness
      .api('buyer')
      .get(path)
      .query({ retainedOnly: true })
      .expect(200, {
        source: 'FIXTURE',
        history: [],
        summary: { originalPoints: '50', compensationPoints: '-50', remainingPoints: '0' },
      });
    expect(readIssuance.mock.calls).toStrictEqual(Array(4).fill([tenantA, scope.issuanceId]));
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();

    const isolated = await start(enabled, RewardService, provider);
    try {
      await isolated
        .api('buyer')
        .get(path)
        .expect(200, {
          source: 'FIXTURE',
          history: [],
          summary: { originalPoints: '0', compensationPoints: '0', remainingPoints: '0' },
        });
    } finally {
      await isolated.app.close();
    }
  });

  it('keeps both directions stable and refreshes full totals after duplicate revocation', async () => {
    harness = await start(enabled, RewardService, provider);
    const simulation = harness.app.get(IssuancePostingSimulation);
    await award({ ...scope, issuanceId: 'test-peer', beneficiaryUserId: 'USR-PEER' });
    await award(scope);
    await award({ ...scope, issuanceId: 'test-second' });
    await award({ ...scope, organizationId: tenantB, issuanceId: 'test-foreign' });
    const buyer = harness.api('buyer');
    const first = {
      issuanceId: scope.issuanceId,
      originalPoints: 50,
      compensationPoints: 0,
      remainingPoints: 50,
    };
    const second = {
      issuanceId: 'test-second',
      originalPoints: 30,
      compensationPoints: 0,
      remainingPoints: 30,
    };
    const head = await buyer
      .get(path)
      .query({ limit: 1 })
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    expect(head.body).toStrictEqual({
      source: 'FIXTURE',
      history: [first],
      nextCursor: first.issuanceId,
      summary: { originalPoints: '80', compensationPoints: '0', remainingPoints: '80' },
    });
    const latest = await buyer
      .get(path)
      .query({ sortDir: 'desc', limit: 1 })
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    expect(latest.body).toStrictEqual({
      source: 'FIXTURE',
      history: [second],
      nextCursor: second.issuanceId,
      summary: head.body.summary,
    });
    await buyer
      .get(path)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        history: [first, second],
        summary: { originalPoints: '80', compensationPoints: '0', remainingPoints: '80' },
      });

    readIssuance.mockResolvedValue({
      ...issued,
      status: 'REVOKED',
      revokedAt: '2026-04-01T00:00:00Z',
    });
    await runWithContext(principal(tenantA), async () => {
      const revoke = () =>
        simulation.reversal(scope)!.simulate({ ...scope, action: 'REVOKE' }, asOf);
      await expect(revoke()).resolves.toStrictEqual({ status: 'SIMULATED', addedPoints: -50 });
      await expect(revoke()).resolves.toStrictEqual({ status: 'REPLAY', addedPoints: 0 });
    });
    const summary = { originalPoints: '80', compensationPoints: '-50', remainingPoints: '30' };
    const compensated = { ...first, compensationPoints: -50, remainingPoints: 0 };
    await buyer
      .get(path)
      .query({ sortDir: 'desc', cursor: latest.body.nextCursor })
      .expect(200, { source: 'FIXTURE', history: [compensated], summary });
    await buyer
      .get(path)
      .query({ sortDir: 'desc' })
      .expect(200, {
        source: 'FIXTURE',
        history: [second, compensated],
        summary,
      });
    await buyer.get(path).expect(200, {
      source: 'FIXTURE',
      history: [compensated, second],
      summary,
    });
    await buyer
      .get(path)
      .query({ sortDir: 'asc', cursor: head.body.nextCursor, limit: 1 })
      .expect(200, {
        source: 'FIXTURE',
        history: [second],
        summary,
      });
    await buyer.get(path).query({ cursor: second.issuanceId }).expect(200, {
      source: 'FIXTURE',
      history: [],
      summary,
    });
    expect(readIssuance).toHaveBeenCalledTimes(6);
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('pages only reduced grants and keeps the full totals across compensation and replay', async () => {
    harness = await start(enabled, RewardService, provider);
    const simulation = harness.app.get(IssuancePostingSimulation);
    const tenant = { organizationId: tenantA };
    for (const id of ['first', 'middle', 'last']) {
      await award({ ...owner, issuanceId: 'full-' + id }, 'SIMULATED', 50, id);
      await award({ ...owner, issuanceId: id }, 'SIMULATED', 50, id);
    }
    // Exactly exhausting capacity without a reduction must not create another page.
    await award({ ...owner, issuanceId: 'exact' }, 'SIMULATED', 80, 'exact');
    await award({ ...owner, issuanceId: 'middle' }, 'REPLAY', 50, 'middle');
    await expect(revokeAward('full-first')).resolves.toStrictEqual({
      status: 'SIMULATED',
      addedPoints: -50,
    });
    await expect(revokeAward('middle')).resolves.toStrictEqual({
      status: 'SIMULATED',
      addedPoints: -30,
    });
    await expect(revokeAward('middle')).resolves.toStrictEqual({
      status: 'REPLAY',
      addedPoints: 0,
    });

    readIssuance.mockClear();
    const checkpoint = () =>
      runWithContext(principal(tenantA), () => simulation.checkpointTenant(tenant, 'test'));
    const saved = checkpoint();
    expect(saved).not.toBeNull();
    const buyer = harness.api('buyer');
    const filter = { cappedOnly: true, limit: 1 };
    const summary = { originalPoints: '320', compensationPoints: '-80', remainingPoints: '240' };
    const first = {
      issuanceId: 'first',
      originalPoints: 30,
      compensationPoints: 0,
      remainingPoints: 30,
    };
    const middle = {
      issuanceId: 'middle',
      originalPoints: 30,
      compensationPoints: -30,
      remainingPoints: 0,
    };
    const last = { ...first, issuanceId: 'last' };
    const page = jest.spyOn(simulation, 'historyPage');
    const breakdown = jest.spyOn(simulation, 'myBreakdown');
    await buyer
      .get(path)
      .query(filter)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { source: 'FIXTURE', history: [first], nextCursor: 'first', summary });
    expect(page).toHaveBeenCalledTimes(1);
    await buyer
      .get(path)
      .query({ ...filter, cursor: 'first' })
      .expect(200, { source: 'FIXTURE', history: [middle], nextCursor: 'middle', summary });
    await buyer
      .get(path)
      .query({ ...filter, cursor: 'middle' })
      .expect(200, { source: 'FIXTURE', history: [last], summary });
    await buyer
      .get(path)
      .query({ cappedOnly: true, compensatedOnly: true })
      .expect(200, { source: 'FIXTURE', history: [middle], summary });
    await buyer
      .get(path)
      .query({ cappedOnly: true, retainedOnly: true, sortDir: 'desc' })
      .expect(200, { source: 'FIXTURE', history: [last, first], summary });
    for (const query of [
      { ...filter, cursor: 'full-first' },
      { ...filter, cursor: 'middle', retainedOnly: true },
    ]) {
      const refused = await buyer.get(path).query(query).expect(400);
      expect(refused.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
      });
      expect(refused.text).not.toContain(query.cursor);
      expect(refused.body).not.toHaveProperty('history');
      expect(refused.body).not.toHaveProperty('summary');
    }
    const unfiltered = await buyer.get(path).expect(200);
    expect(unfiltered.body.history).toHaveLength(7);
    await buyer.get(path).query({ cappedOnly: false }).expect(200, unfiltered.body);
    expect(breakdown).not.toHaveBeenCalled();
    expect(checkpoint()).toStrictEqual(saved);
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('withholds the page and entire batch when an award has inconsistent reversal evidence', async () => {
    harness = await start(enabled, RewardService, provider);
    const simulation = harness.app.get(IssuancePostingSimulation);
    await award(scope);
    await award({ ...owner, issuanceId: 'test-capped' });
    const reversal = runWithContext(principal(tenantA), () => simulation.reversal(scope));
    if (!reversal) throw new Error('Missing fixture award');
    const offset = jest.spyOn(reversal, 'compensationPoints');
    readIssuance.mockClear();
    for (const invalid of [null, -1, 1]) {
      offset.mockReturnValueOnce(invalid);
      const response = await harness
        .api('buyer')
        .get(path)
        .query({ cappedOnly: true, sortDir: 'desc', limit: 1 })
        .expect(403);
      expect(response.text).not.toContain(scope.issuanceId);
      expect(response.text).not.toContain('test-capped');
      expect(response.body).not.toHaveProperty('history');
      expect(response.body).not.toHaveProperty('summary');
      expect(response.body).not.toHaveProperty('nextCursor');
      offset.mockReturnValueOnce(invalid);
      const batch = await harness
        .api('buyer')
        .post(issuanceOutcomes)
        .send({ issuanceIds: ['test-capped', scope.issuanceId] })
        .expect(403);
      expect(batch.body).not.toHaveProperty('items');
      expectNotDisclosed(batch.body, [scope.issuanceId, 'test-capped']);
      offset.mockReturnValueOnce(invalid);
      const outcomes = await harness.api('buyer').get(issuanceOutcomes).expect(403);
      expect(outcomes.body).not.toHaveProperty('items');
      expect(outcomes.body).not.toHaveProperty('nextCursor');
      expectNotDisclosed(outcomes.body, [scope.issuanceId, 'test-capped']);
    }
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('pages retained awards past two pages of reversals without changing balances on replay', async () => {
    harness = await start(enabled, RewardService, provider);
    const simulation = harness.app.get(IssuancePostingSimulation);
    const tenant = { organizationId: tenantA };
    const newer = Array.from(
      { length: 2 * issuanceHistoryDefaultLimit },
      (_, i) => 'reversed-' + i,
    );
    const ids = ['old-reversal', 'first-kept', 'gap', 'second-kept', ...newer];
    for (const issuanceId of ids) await award({ ...owner, issuanceId }, 'SIMULATED', 1);
    for (const issuanceId of ['old-reversal', 'gap', ...newer]) {
      await expect(revokeAward(issuanceId)).resolves.toStrictEqual({
        status: 'SIMULATED',
        addedPoints: -1,
      });
    }

    const checkpoint = () =>
      runWithContext(principal(tenantA), () => simulation.checkpointTenant(tenant, 'test'));
    const saved = checkpoint();
    expect(saved).not.toBeNull();
    const buyer = harness.api('buyer');
    const filter = { retainedOnly: true, limit: 1, sortDir: 'desc' };
    const summary = {
      originalPoints: String(ids.length),
      compensationPoints: String(2 - ids.length),
      remainingPoints: '2',
    };
    const kept = (issuanceId: string) => ({
      issuanceId,
      originalPoints: 1,
      compensationPoints: 0,
      remainingPoints: 1,
    });
    await buyer
      .get(path)
      .query(filter)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        history: [kept('second-kept')],
        nextCursor: 'second-kept',
        summary,
      });
    await award({ ...owner, issuanceId: 'first-kept' }, 'REPLAY', 1);
    await expect(revokeAward('gap')).resolves.toStrictEqual({ status: 'REPLAY', addedPoints: 0 });
    readIssuance.mockClear();
    await buyer
      .get(path)
      .query({ ...filter, cursor: 'second-kept' })
      .expect(200, { source: 'FIXTURE', history: [kept('first-kept')], summary });
    await buyer
      .get(path)
      .query({ retainedOnly: true, compensatedOnly: false })
      .expect(200, {
        source: 'FIXTURE',
        history: [kept('first-kept'), kept('second-kept')],
        summary,
      });
    const refused = await buyer
      .get(path)
      .query({ ...filter, cursor: 'gap' })
      .expect(400);
    expect(refused.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
    });
    expect(refused.text).not.toContain('gap');
    expect(refused.body).not.toHaveProperty('history');
    expect(refused.body).not.toHaveProperty('summary');
    expect(checkpoint()).toStrictEqual(saved);
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it('finds older compensations once after reload and pages only matching awards for the owner', async () => {
    harness = await start(enabled, RewardService, provider);
    const simulation = harness.app.get(IssuancePostingSimulation);
    const tenant = { organizationId: fixtureOrg };
    const beneficiary = { ...tenant, beneficiaryUserId: fixtureUser };
    const newer = Array.from({ length: issuanceHistoryDefaultLimit }, (_, i) => 'newer-' + i);
    const ids = ['old-active', 'first', 'active', 'second', 'third', ...newer];
    for (const issuanceId of ids) {
      await award({ ...beneficiary, issuanceId }, 'SIMULATED', 1);
    }
    const firstRevocation = 'pre-award-first';
    const lastRevocation = 'pre-award-last';
    for (const [issuanceId, status] of [
      [firstRevocation, 'RETAINED'],
      [firstRevocation, 'REPLAY'],
      [lastRevocation, 'RETAINED'],
    ] as const) {
      await expect(revokeAward(issuanceId, beneficiary)).resolves.toStrictEqual({
        status,
        addedPoints: 0,
      });
    }
    const saved = await runWithContext(fixtureSystem, async () => {
      for (const issuanceId of ['third', 'first', 'second']) {
        const key = { ...tenant, issuanceId };
        readIssuance.mockResolvedValue({
          ...issued,
          ...key,
          beneficiaryUserId: fixtureUser,
          status: 'REVOKED',
          revokedAt: '2026-04-01T00:00:00Z',
        });
        await expect(simulation.deliverRevocation(key, asOf)).resolves.toStrictEqual({
          status: 'SIMULATED',
          addedPoints: -1,
        });
        await expect(simulation.deliverRevocation(key, asOf)).resolves.toStrictEqual({
          status: 'REPLAY',
          addedPoints: 0,
        });
      }
      return JSON.stringify(simulation.checkpointTenant(tenant, 'test'));
    });
    const latest = { sortDir: 'desc', limit: issuanceHistoryDefaultLimit };
    const summary = {
      originalPoints: String(ids.length),
      compensationPoints: '-3',
      remainingPoints: String(ids.length - 3),
    };
    const before = await harness.api('fixture-owner').get(path).query(latest).expect(200);
    const initial = await harness
      .api('fixture-owner')
      .get(revokedOutcomes)
      .query({ limit: 2 })
      .expect(200);
    expect(initial.body).toStrictEqual({
      source: 'FIXTURE',
      items: [firstRevocation, lastRevocation].map((issuanceId) => ({
        issuanceId,
        outcome: retainedRevocation.revocation,
      })),
      nextCursor: lastRevocation,
    });
    expect(before.body).toStrictEqual({
      source: 'FIXTURE',
      history: [...newer].reverse().map((issuanceId) => ({
        issuanceId,
        originalPoints: 1,
        compensationPoints: 0,
        remainingPoints: 1,
      })),
      nextCursor: newer[0],
      summary,
    });
    await harness.app.close();
    readIssuance.mockReset();
    const restored = runWithContext(fixtureSystem, () =>
      IssuancePostingFixtureStore.restore(fixture, tenant, JSON.parse(saved), asOf),
    );
    if (!restored) throw new Error('Missing issuance history');
    harness = await start(enabled, RewardService, {
      ...provider,
      useFactory: () => new IssuancePostingSimulation(restored),
    });
    const owner = harness.api('fixture-owner');
    await owner
      .get(issuanceRevocations)
      .query({ limit: 1 })
      .expect(200, { ...retainedPage(firstRevocation), nextCursor: firstRevocation });
    await owner
      .get(issuanceRevocations)
      .query({ cursor: firstRevocation, limit: 1 })
      .expect(200, retainedPage(lastRevocation));
    await owner.get(issuanceRevocations).query({ cursor: 'second' }).expect(400);
    await owner.get(revokedOutcomes).query({ limit: 2 }).expect(200, initial.body);
    await owner
      .get(revokedOutcomes)
      .query({ cursor: initial.body.nextCursor, limit: 3 })
      .expect(200, {
        source: 'FIXTURE',
        items: ['first', 'second', 'third'].map((issuanceId) => ({
          issuanceId,
          outcome: {
            status: 'COMPENSATED',
            grantPoints: '1',
            capReductionPoints: '0',
            originalPoints: '1',
            compensationPoints: '-1',
            remainingPoints: '0',
          },
        })),
      });
    await owner
      .get(path)
      .query({ ...latest, compensatedOnly: false, retainedOnly: false })
      .expect(200, before.body);
    const offset = (issuanceId: string) => ({
      issuanceId,
      originalPoints: 1,
      compensationPoints: -1,
      remainingPoints: 0,
    });
    const filter = { compensatedOnly: true, limit: 2, sortDir: 'desc' };
    await owner
      .get(path)
      .query(filter)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        history: [offset('third'), offset('second')],
        nextCursor: 'second',
        summary,
      });
    await owner
      .get(path)
      .query({ ...filter, cursor: 'second' })
      .expect(200, {
        source: 'FIXTURE',
        history: [offset('first')],
        summary,
      });
    await owner
      .get(path)
      .query({ compensatedOnly: true, limit: 1 })
      .expect(200, {
        source: 'FIXTURE',
        history: [offset('first')],
        nextCursor: 'first',
        summary,
      });
    await owner
      .get(path)
      .query({ compensatedOnly: true, cursor: 'first', limit: 2 })
      .expect(200, {
        source: 'FIXTURE',
        history: [offset('second'), offset('third')],
        summary,
      });
    for (const actor of ['fixture-peer', 'fixture-foreign']) {
      await harness
        .api(actor)
        .get(path)
        .query(filter)
        .expect(200, {
          source: 'FIXTURE',
          history: [],
          summary: { originalPoints: '0', compensationPoints: '0', remainingPoints: '0' },
        });
    }
    for (const [actor, cursor] of [
      ['fixture-peer', 'second'],
      ['fixture-foreign', 'second'],
      ['fixture-owner', firstRevocation],
      ['fixture-owner', 'active'],
      ['fixture-owner', 'missing'],
    ] as const) {
      const refused = await harness
        .api(actor)
        .get(path)
        .query({ ...filter, cursor })
        .expect(400);
      expect(refused.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
      });
      expect(refused.text).not.toContain(cursor);
      expect(refused.body).not.toHaveProperty('history');
      expect(refused.body).not.toHaveProperty('summary');
    }
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
  });

  it.each([{}, { sortDir: 'desc' }, { sortDir: 'desc', retainedOnly: true }, { cappedOnly: true }])(
    'gives peer, foreign and missing anchors the same non-disclosing refusal with %j',
    async (order) => {
      harness = await start(enabled, RewardService, provider);
      await award(scope);
      await award({ ...scope, issuanceId: 'test-peer', beneficiaryUserId: 'USR-PEER' });
      await award({ ...scope, organizationId: tenantB, issuanceId: 'test-foreign' });
      for (const cursor of ['test-peer', 'test-foreign', 'test-missing']) {
        const response = await harness
          .api('buyer')
          .get(path)
          .query({ ...order, cursor, limit: 1 })
          .expect(400);
        expect(response.body).toMatchObject({
          code: 'VALIDATION_FAILED',
          details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
        });
        expect(response.text).not.toContain(cursor);
        expect(response.body).not.toHaveProperty('summary');
        expect(response.body).not.toHaveProperty('history');
      }
      expect(readIssuance).toHaveBeenCalledTimes(3);
    },
  );

  it('rejects unauthorized callers, scope overrides and malformed pages before the adapter', async () => {
    harness = await start(enabled, RewardService, provider);
    const history = jest.spyOn(harness.app.get(IssuancePostingSimulation), 'historyPage');
    const revocations = jest.spyOn(harness.app.get(IssuancePostingSimulation), 'myRevocations');
    const revoked = jest.spyOn(harness.app.get(IssuancePostingSimulation), 'myRevokedOutcomes');
    const outcomeHistory = jest.spyOn(
      harness.app.get(IssuancePostingSimulation),
      'myOutcomeHistory',
    );
    await request(harness.app.getHttpServer()).get(issuanceRevocations).expect(401);
    await request(harness.app.getHttpServer()).get(revokedOutcomes).expect(401);
    await request(harness.app.getHttpServer()).get(issuanceOutcomes).expect(401);
    await request(harness.app.getHttpServer()).get(path).expect(401);
    await request(harness.app.getHttpServer())
      .get(path)
      .query({ compensatedOnly: true })
      .expect(401);
    await request(harness.app.getHttpServer()).get(path).query({ retainedOnly: true }).expect(401);
    await request(harness.app.getHttpServer()).get(path).query({ cappedOnly: true }).expect(401);
    for (const actor of ['supplier', 'auditor', 'no-id']) {
      await harness.api(actor).get(issuanceRevocations).expect(403);
      await harness.api(actor).get(revokedOutcomes).expect(403);
      await harness.api(actor).get(issuanceOutcomes).expect(403);
      await harness.api(actor).get(path).expect(403);
      await harness.api(actor).get(path).query({ limit: 1, cursor: scope.issuanceId }).expect(403);
      await harness.api(actor).get(path).query({ sortDir: 'desc' }).expect(403);
      await harness.api(actor).get(path).query({ compensatedOnly: true }).expect(403);
      await harness.api(actor).get(path).query({ retainedOnly: true }).expect(403);
      await harness.api(actor).get(path).query({ cappedOnly: true }).expect(403);
    }
    for (const query of [
      { organizationId: tenantB },
      { beneficiaryUserId: 'USR-PEER' },
      { issuanceId: 'other' },
      { limit: 1, beneficiaryUserId: 'USR-PEER' },
      { sortDir: 'desc', organizationId: tenantB },
      { sortDir: 'desc', beneficiaryUserId: 'USR-PEER' },
      { compensatedOnly: true, organizationId: tenantB },
      { compensatedOnly: true, beneficiaryUserId: 'USR-PEER' },
      { compensatedOnly: ['true', 'false'] },
      ...['', '0', '1', 'TRUE', ' false'].map((compensatedOnly) => ({ compensatedOnly })),
      { retainedOnly: true, organizationId: tenantB },
      { retainedOnly: true, beneficiaryUserId: 'USR-PEER' },
      { retainedOnly: true, compensatedOnly: true },
      { retainedOnly: ['true', 'false'] },
      ...['', '0', '1', 'TRUE', ' false'].map((retainedOnly) => ({ retainedOnly })),
      { cappedOnly: true, organizationId: tenantB },
      { cappedOnly: true, beneficiaryUserId: 'USR-PEER' },
      { cappedOnly: true, retainedOnly: true, compensatedOnly: true },
      { cappedOnly: ['true', 'false'] },
      ...['', '0', '1', 'TRUE', ' false'].map((cappedOnly) => ({ cappedOnly })),
      { sortDir: ['asc', 'desc'] },
      { sortDir: 'DESC' },
      { sortDir: '' },
      { limit: [1, 2] },
      { cursor: ['first', 'second'] },
      ...['', '0', '-1', '1.5', '01', '1e1', ' 2', '101'].map((limit) => ({ limit })),
      ...['', 'bad/id', 'x'.repeat(129)].map((cursor) => ({ cursor })),
    ]) {
      await harness.api('buyer').get(path).query(query).expect(400);
      await harness.api('buyer').get(issuanceRevocations).query(query).expect(400);
      await harness.api('buyer').get(revokedOutcomes).query(query).expect(400);
      await harness.api('buyer').get(issuanceOutcomes).query(query).expect(400);
    }
    for (const filter of [{ compensatedOnly: true }, { retainedOnly: true }]) {
      await harness.api('buyer').get(issuanceRevocations).query(filter).expect(400);
      await harness.api('buyer').get(revokedOutcomes).query(filter).expect(400);
      await harness.api('buyer').get(issuanceOutcomes).query(filter).expect(400);
    }
    expect(revoked).not.toHaveBeenCalled();
    expect(outcomeHistory).not.toHaveBeenCalled();
    expect(revocations).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
  });

  it.each(['insurance', 'rewards'])('denies access with only %s selected', async (selected) => {
    harness = await start(profile(selected), RewardService, provider);
    const history = jest.spyOn(harness.app.get(IssuancePostingSimulation), 'historyPage');
    await harness.api('buyer').get(issuanceRevocations).expect(403);
    await harness.api('buyer').get(revokedOutcomes).expect(403);
    await harness.api('buyer').get(issuanceOutcomes).expect(403);
    await harness.api('buyer').post(issuanceOutcomes).send(singleBatch).expect(403);
    await harness.api('buyer').post(issuanceStatements).send(singleBatch).expect(403);
    await harness.api('buyer').post(issuanceBreakdowns).send(singleBatch).expect(403);
    await harness.api('buyer').post(issuanceReceipts).send(singleBatch).expect(403);
    await harness.api('buyer').post(statement).send({ issuanceId: scope.issuanceId }).expect(403);
    await harness
      .api('buyer')
      .post(issuanceReceipt)
      .send({ issuanceId: scope.issuanceId })
      .expect(403);
    await harness
      .api('buyer')
      .post(issuanceOutcome)
      .send({ issuanceId: scope.issuanceId })
      .expect(403);
    await harness
      .api('buyer')
      .post(issuanceRevocation)
      .send({ issuanceId: scope.issuanceId })
      .expect(403);
    await harness
      .api('buyer')
      .post(issuanceBreakdown)
      .send({ issuanceId: scope.issuanceId })
      .expect(403);
    await harness.api('buyer').get(path).expect(403);
    await harness.api('buyer').get(path).query({ limit: 1 }).expect(403);
    await harness.api('buyer').get(path).query({ compensatedOnly: true }).expect(403);
    await harness.api('buyer').get(path).query({ retainedOnly: true }).expect(403);
    await harness.api('buyer').get(path).query({ cappedOnly: true }).expect(403);
    expect(history).not.toHaveBeenCalled();
  });

  it('fails closed without an explicit adapter', async () => {
    harness = await start(enabled);
    await harness.api('buyer').get(issuanceRevocations).expect(403);
    await harness.api('buyer').get(revokedOutcomes).expect(403);
    await harness.api('buyer').get(issuanceOutcomes).expect(403);
    await harness.api('buyer').post(issuanceOutcomes).send(singleBatch).expect(403);
    await harness.api('buyer').post(issuanceStatements).send(singleBatch).expect(403);
    await harness.api('buyer').post(issuanceBreakdowns).send(singleBatch).expect(403);
    await harness.api('buyer').post(issuanceReceipts).send(singleBatch).expect(403);
    await harness.api('buyer').post(statement).send({ issuanceId: scope.issuanceId }).expect(403);
    await harness
      .api('buyer')
      .post(issuanceReceipt)
      .send({ issuanceId: scope.issuanceId })
      .expect(403);
    await harness
      .api('buyer')
      .post(issuanceOutcome)
      .send({ issuanceId: scope.issuanceId })
      .expect(403);
    await harness
      .api('buyer')
      .post(issuanceRevocation)
      .send({ issuanceId: scope.issuanceId })
      .expect(403);
    await harness
      .api('buyer')
      .post(issuanceBreakdown)
      .send({ issuanceId: scope.issuanceId })
      .expect(403);
    await harness.api('buyer').get(path).expect(403);
  });

  it('keeps disabled issuance delivery empty even when another tenant has the same ID', async () => {
    harness = await start(enabled, RewardService, provider);
    const simulation = harness.app.get(IssuancePostingSimulation);
    expect(harness.app.get(RewardService).grantsAvailable).toBe(false);
    await award({ ...scope, organizationId: tenantB });
    readIssuance.mockClear();
    const key = { organizationId: tenantA, issuanceId: scope.issuanceId };
    await expect(
      runWithContext(principal(tenantA), () => simulation.deliverIssuance(key, asOf)),
    ).resolves.toStrictEqual({ status: 'REFUSED', reason: 'DISABLED' });
    await harness
      .api('buyer-foreign')
      .post(issuanceStatements)
      .send(singleBatch)
      .expect(200, {
        source: 'FIXTURE',
        items: [
          {
            issuanceId: scope.issuanceId,
            statement: { originalPoints: '50', compensationPoints: '0', remainingPoints: '50' },
          },
        ],
      });
    await harness
      .api('buyer')
      .post(issuanceStatements)
      .send(singleBatch)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        items: [{ issuanceId: scope.issuanceId, statement: null }],
      });
    expect(readIssuance).not.toHaveBeenCalled();
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.db.$transaction).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.enqueue).not.toHaveBeenCalled();
    expect(harness.tx.reward.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.create).not.toHaveBeenCalled();
    expect(harness.tx.ledgerEntry.createMany).not.toHaveBeenCalled();
  });

  it('distinguishes an empty history from a disabled fixture', async () => {
    const modules = ['insurance', 'rewards'];
    const adapter = issuancePostingFixtureProvider({
      profile: { provinceId: 'test', modules },
      readIssuance,
    });
    harness = await start(enabled, RewardService, adapter);
    for (const actor of ['buyer', 'operator', 'admin', 'manager', 'unionAdmin', 'orgAdmin']) {
      await harness
        .api(actor)
        .get(issuanceRevocations)
        .query({ limit: 100 })
        .expect(200, retainedPage());
      await harness
        .api(actor)
        .get(revokedOutcomes)
        .query({ limit: 100 })
        .expect(200, { source: 'FIXTURE', items: [] });
      await harness
        .api(actor)
        .get(issuanceOutcomes)
        .query({ limit: 100 })
        .expect(200, { source: 'FIXTURE', items: [] });
      await harness
        .api(actor)
        .post(statement)
        .send({ issuanceId: scope.issuanceId })
        .expect(200, { source: 'FIXTURE', statement: null });
      await harness
        .api(actor)
        .post(issuanceBreakdown)
        .send({ issuanceId: scope.issuanceId })
        .expect(200, { source: 'FIXTURE', statement: null });
      await harness
        .api(actor)
        .post(issuanceRevocation)
        .send({ issuanceId: scope.issuanceId })
        .expect(200, missingRevocation);
      await harness
        .api(actor)
        .post(issuanceOutcome)
        .send({ issuanceId: scope.issuanceId })
        .expect(200, missingOutcome);
      await harness
        .api(actor)
        .post(issuanceReceipt)
        .send({ issuanceId: scope.issuanceId })
        .expect(200, missingReceipt);
      await harness
        .api(actor)
        .post(issuanceStatements)
        .send(singleBatch)
        .expect(200, {
          source: 'FIXTURE',
          items: [{ issuanceId: scope.issuanceId, statement: null }],
        });
      await harness
        .api(actor)
        .post(issuanceReceipts)
        .send(singleBatch)
        .expect(200, {
          source: 'FIXTURE',
          items: [{ issuanceId: scope.issuanceId, receipt: null }],
        });
      await harness
        .api(actor)
        .post(issuanceOutcomes)
        .send(singleBatch)
        .expect(200, {
          source: 'FIXTURE',
          items: [{ issuanceId: scope.issuanceId, outcome: null }],
        });
      await harness
        .api(actor)
        .get(path)
        .expect(200, {
          source: 'FIXTURE',
          history: [],
          summary: { originalPoints: '0', compensationPoints: '0', remainingPoints: '0' },
        });
    }
    modules.pop();
    await harness.api('buyer').get(issuanceRevocations).expect(403);
    await harness.api('buyer').get(revokedOutcomes).expect(403);
    await harness.api('buyer').get(issuanceOutcomes).expect(403);
    await harness.api('buyer').post(issuanceOutcomes).send(singleBatch).expect(403);
    await harness.api('buyer').post(issuanceStatements).send(singleBatch).expect(403);
    await harness.api('buyer').post(issuanceBreakdowns).send(singleBatch).expect(403);
    await harness.api('buyer').post(issuanceReceipts).send(singleBatch).expect(403);
    await harness.api('buyer').post(statement).send({ issuanceId: scope.issuanceId }).expect(403);
    await harness
      .api('buyer')
      .post(issuanceReceipt)
      .send({ issuanceId: scope.issuanceId })
      .expect(403);
    await harness
      .api('buyer')
      .post(issuanceOutcome)
      .send({ issuanceId: scope.issuanceId })
      .expect(403);
    await harness
      .api('buyer')
      .post(issuanceRevocation)
      .send({ issuanceId: scope.issuanceId })
      .expect(403);
    await harness
      .api('buyer')
      .post(issuanceBreakdown)
      .send({ issuanceId: scope.issuanceId })
      .expect(403);
    await harness.api('buyer').get(path).query({ limit: 100 }).expect(403);
  });
});

describe('reward module selection', () => {
  let harness: Awaited<ReturnType<typeof start>>;
  afterEach(async () => {
    await harness.app.close();
  });

  it.each([
    ...[...new Set([...DUPLICATE_PROFILE_KEYS, ...profiles.duplicateKeys])].map<[string, string]>(
      (raw, index) => [`duplicate key ${index}`, raw],
    ),
    ['procurement only', profile('procurement')],
    ['missing', undefined],
    ['malformed', '{'],
    ['duplicate opt-in', profile('rewards', 'rewards')],
    ['missing inventory', profile('parts', 'return-shipments', 'rewards')],
    ['missing parts', profile('inventory', 'return-shipments', 'rewards')],
  ])('denies the entire API before storage or key access (%s)', async (_, raw) => {
    harness = await start(raw);
    const admin = harness.api('admin').set('Idempotency-Key', key);
    const responses = [
      await admin.get(root + '/me'),
      await admin.get(root + '/me/purchase').query({ grantId: 'RWD_' + '0'.repeat(26) }),
      await admin.get(root + '/me/purchase/reversals/unposted'),
      await admin.get(root + '/me/purchase/reversals/posted'),
      await admin.get(root + '/me/purchase/reversals/pending'),
      await admin.post(root + '/me/purchase/lookup').send({ orderId: 'ORD_' + '0'.repeat(26) }),
      await admin.post(root + '/me/purchase/lookups').send({ orderIds: ['ORD_' + '0'.repeat(26)] }),
      await admin
        .post(root + '/me/purchase/reversals')
        .send({ grantIds: ['RWD_' + '0'.repeat(26)] }),
      await admin
        .post(root + '/me/purchase/reversals/lookup')
        .send({ reversalId: 'SRV_' + '0'.repeat(26) }),
      await admin
        .post(root + '/me/purchase/reversals/lookups')
        .send({ reversalIds: ['SRV_' + '0'.repeat(26)] }),
      await admin
        .post(root + '/me/purchase/reversals/details')
        .send({ reversalIds: ['SRV_' + '0'.repeat(26)] }),
      await admin.get(root + '/me/participation'),
      await admin.get(root + '/me/recognition'),
      await admin.get(root + '/rules'),
      await admin.get(root + '/participation-rules'),
      await admin.get(root + '/recognition-rules'),
      await admin.post(root + '/rules/preview').send(orderDraft),
      await admin.post(root + '/participation-rules/preview').send(participation),
      await admin.post(root + '/recognition-rules/preview').send(recognition),
      await admin.post(root + '/rules').send(rule),
      await admin.post(root + '/participation-rules').send({
        expectedCurrentVersion: 0,
        windowDays: 7,
        contributions: [{ triggerEvent: 'USAGE_RECORDED', weight: 1 }],
      }),
      await admin.post(root + '/recognition-rules').send({
        expectedCurrentVersion: 0,
        basis: 'REWARD_POINTS_CUMULATIVE',
        levels: [{ name: 'یک', threshold: 1 }],
        badges: [],
      }),
      await admin.patch(root + '/rules/RUL_1').send({ label: 'نمونه' }),
      await harness
        .api('admin')
        .post(root + '/rules')
        .send(rule),
    ];
    expect(responses.map((response) => response.status)).toEqual(responses.map(() => 403));
    for (const response of responses) {
      expect(response.text).not.toContain('profile-probe');
      expectNoCapabilities(response.body);
    }
    expect(harness.storage).not.toHaveBeenCalled();
    expect(harness.replay).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
  });

  it('keeps authentication, role, auditor and tenant checks ahead of access when enabled', async () => {
    harness = await start(profile('procurement', 'inventory', 'rewards'));
    const { api, app, storage, replay, run } = harness;
    await request(app.getHttpServer())
      .get(root + '/me')
      .expect(401);
    await api('admin')
      .get(root + '/me')
      .set('x-organization-id', tenantB)
      .expect(403);
    const auditor = await api('auditor')
      .get(root + '/me')
      .expect(403);
    expect(auditor.body.code).toBe('INSUFFICIENT_ROLE');
    for (const response of [
      await request(app.getHttpServer())
        .get(root + '/rules')
        .expect(401),
      await api('admin')
        .get(root + '/rules')
        .set('x-organization-id', tenantB)
        .expect(403),
      await api('auditor')
        .get(root + '/rules')
        .expect(403),
      await api('manager')
        .get(root + '/rules')
        .expect(403),
      await api('operator')
        .get(root + '/rules')
        .expect(403),
    ]) {
      expectNoCapabilities(response.body);
    }
    for (const path of ['/rules', '/participation-rules', '/recognition-rules']) {
      const denied = await api('driver')
        .get(root + path)
        .expect(403);
      expectNoCapabilities(denied.body);
      await api('driver')
        .post(root + path)
        .set('Idempotency-Key', key)
        .send(rule)
        .expect(403);
    }
    await api('driver')
      .patch(root + '/rules/RUL_1')
      .send({ label: 'نمونه' })
      .expect(403);
    expect(storage).not.toHaveBeenCalled();
    expect(replay).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('reads standing in one snapshot for the authenticated person in the acting tenant', async () => {
    harness = await start(profile('inventory', 'rewards'));
    const { api, db, tx } = harness;
    for (const [actor, organizationId] of [
      ['driver', tenantA],
      ['other', tenantB],
    ] as const) {
      db.$transaction.mockClear();
      await api(actor)
        .get(root + '/me')
        .expect(200, { balance: null, rewards: [] });
      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
      const scope = { organizationId, userId: 'USR_' + actor };
      expect(tx.rewardBalance.findUnique).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { organizationId_userId: scope } }),
      );
      expect(tx.reward.findMany).toHaveBeenLastCalledWith({
        where: scope,
        orderBy: [{ grantedAt: 'desc' }, { id: 'desc' }],
        take: 26,
      });
      for (const path of ['/me/participation', '/me/recognition']) {
        const response = await api(actor)
          .get(root + path)
          .expect(200);
        expect(response.body).toMatchObject(scope);
      }
    }
  });

  describe('private rule previews, participation and recognition', () => {
    const owner = { organizationId: tenantA, userId: 'USR_driver' };
    const crossed = [
      ['user', { ...owner, userId: 'USR_admin' }],
      ['tenant', { ...owner, organizationId: tenantB }],
    ] as const;
    const asOf = new Date('2026-01-03T00:00:00Z');
    const version = { version: 1, createdAt: asOf, label: null };
    const triggerEvent = 'USAGE_RECORDED';
    const points = 87321;
    const fact = { triggerEvent, sourceReference: 'USG_private', occurredAt: asOf, ordinal: 1 };
    const count = { triggerEvent, facts: points };
    const scoring = {
      ...version,
      id: 'PCR_test',
      windowDays: 7,
      contributions: [{ triggerEvent, weight: 1, maxPerWindow: null }],
    } as const;
    const badge = { code: 'PRIVATE', name: 'نشان نمونه', threshold: 1 };
    const ladder = {
      ...version,
      id: 'RCR_test',
      basis: 'REWARD_POINTS_CUMULATIVE',
      levels: [{ rank: 1, name: 'سطح نمونه', threshold: 1 }],
      badges: [badge],
    } as const;

    const author = { organizationId: tenantA, userId: 'USR_admin' };

    function checkReadOnlyPreview(
      path: string,
      proposal: object,
      servicePreview: () => Promise<unknown>,
    ): void {
      beforeEach(async () => {
        harness = await start(profile('rewards'));
      });

      afterEach(() => {
        const { tx, enqueue, run, replay } = harness;
        for (const write of [
          tx.recognitionRule.create,
          tx.participationRule.create,
          tx.rewardRule.create,
          tx.rewardRule.update,
          tx.rewardRuleStatusHistory.create,
          tx.reward.create,
          tx.ledgerEntry.create,
          tx.ledgerEntry.createMany,
          tx.idempotencyKey.create,
          tx.idempotencyKey.updateMany,
          tx.idempotencyKey.deleteMany,
          enqueue,
          run,
          replay,
        ])
          expect(write).not.toHaveBeenCalled();
      });

      it('requires an authenticated author in the selected tenant before storage', async () => {
        const preview = (actor = 'admin') => harness.api(actor).post(path);
        await request(harness.app.getHttpServer()).post(path).send(proposal).expect(401);
        for (const actor of ['driver', 'orgAdmin', 'unionAdmin', 'auditor', 'no-id']) {
          await preview(actor).send(proposal).expect(403);
        }
        await preview().set('x-organization-id', tenantB).send(proposal).expect(403);
        harness.revoked.add('admin');
        await preview().send(proposal).expect(403);
        expect(harness.storage).not.toHaveBeenCalled();
      });

      it('checks identity and role again for direct service callers', async () => {
        const context = {
          ...author,
          correlationId: 'corr-test',
          requestId: 'req-test',
          roles: ['SYSTEM_ADMIN'],
          organizationIds: [tenantA],
          authType: 'USER',
          platformUserId: true,
          startedAt: Date.now(),
        } as const;
        for (const [caller, code] of [
          [{ ...context, roles: ['OPERATOR'] }, 'INSUFFICIENT_ROLE'],
          [{ ...context, roles: ['SYSTEM_ADMIN', 'AUDITOR'] }, 'FORBIDDEN'],
          [{ ...context, platformUserId: false }, 'FORBIDDEN'],
          [{ ...context, authType: 'SERVICE' }, 'FORBIDDEN'],
        ] as const) {
          await expect(runWithContext(caller, servicePreview)).rejects.toMatchObject({ code });
        }
        expect(harness.storage).not.toHaveBeenCalled();
      });
    }

    describe('purchase rule preview', () => {
      const path = root + '/rules/preview';
      const preview = (actor = 'admin') => harness.api(actor).post(path);

      checkReadOnlyPreview(path, orderDraft, async () =>
        harness.app.get(RewardService).previewRule(createRewardRuleSchema.parse(orderDraft)),
      );

      afterEach(() => {
        expect(harness.storage).not.toHaveBeenCalled();
        expect(harness.db.$transaction).not.toHaveBeenCalled();
      });

      it('returns only normalized, resubmittable terms without reserving a key or granting', async () => {
        const grant = jest.spyOn(harness.app.get(RewardService), 'grantFor');
        const terms = { ...orderDraft, periodCap: 100, periodType: 'MONTH', label: 'خرید قطعه' };
        const condition = (value: string) => ({ all: [{ field: 'hours', op: 'gte', value }] });
        await preview()
          .send({
            ...terms,
            rewardType: undefined,
            label: '  خرید قطعه  ',
            validFrom: '2026-04-04T10:00Z',
            condition: condition('007.50'),
          })
          .expect('Cache-Control', 'private, no-store')
          .expect(200, {
            previewOnly: true,
            proposed: { ...terms, condition: condition('7.5') },
          });
        // A preview never fixes the creation time or consumes a submission key.
        const { validFrom: _start, ...undated } = orderDraft;
        for (const points of [20, 40]) {
          const proposed = { ...undated, points };
          await preview()
            .set('Idempotency-Key', key)
            .send(proposed)
            .expect(200, { previewOnly: true, proposed });
        }
        expect(grant).not.toHaveBeenCalled();
      });

      it('binds the proposal to the current organization in both directions', async () => {
        const proposed = { ...orderDraft, organizationId: tenantB };
        await preview('other').send(proposed).expect(200, { previewOnly: true, proposed });
        await preview('other').send(orderDraft).expect(403);
        const label = 'پیش‌نویس سازمان دیگر';
        const denied = await preview()
          .send({ ...proposed, label })
          .expect(403);
        expectNotDisclosed(denied.body, [tenantB, label]);
        await preview()
          .send({ ...orderDraft, organizationId: undefined })
          .expect(403);
      });

      it('rejects invalid creation terms and unknown fields or query overrides', async () => {
        for (const change of [
          { periodType: 'DAY' },
          { periodCap: 10 },
          { periodType: 'DAY', periodCap: 0 },
          { periodType: 'MONTH', periodCap: 1.5 },
          { periodType: 'WEEK', periodCap: 10_000_001 },
          { periodType: 'YEAR', periodCap: 50 },
          { points: 0 },
          { condition: { field: 'hours', op: 'gte', value: 7 } },
          { activate: true },
          { creditPerPointMinor: 10 },
        ]) {
          await preview()
            .send({ ...orderDraft, ...change })
            .expect(400);
        }
        await preview().query({ status: 'ACTIVE' }).send(orderDraft).expect(400);
      });

      it('refuses active, monetary and legacy proposals even if legacy awards resume', async () => {
        jest.spyOn(harness.app.get(RewardService), 'grantsEnabled', 'get').mockReturnValue(true);
        const label = 'پیش‌نویس خصوصی';
        const credit = '987654321';
        for (const change of [
          { triggerEvent: 'USAGE_RECORDED' },
          { triggerEvent: 'MAINTENANCE_COMPLETED' },
          { status: 'ACTIVE' },
          { status: undefined },
          { rewardType: 'CASHBACK' },
          { creditPerPointMinor: credit },
        ]) {
          const response = await preview()
            .send({ ...orderDraft, label, ...change })
            .expect(403);
          expectNotDisclosed(response.body, [label, credit]);
        }
      });

      it('documents the scoped points-only request and preview response', () => {
        const doc = SwaggerModule.createDocument(harness.app, new DocumentBuilder().build());
        const operation = doc.paths[path]?.post;
        expect(operation?.requestBody).toMatchObject({
          content: {
            'application/json': {
              schema: {
                additionalProperties: false,
                required: expect.arrayContaining([
                  'organizationId',
                  'triggerEvent',
                  'status',
                  'points',
                ]),
                properties: {
                  triggerEvent: { enum: ['ORDER_COMPLETED'] },
                  status: { enum: ['INACTIVE'] },
                  rewardType: { enum: ['POINTS'] },
                },
              },
            },
          },
        });
        expect(JSON.stringify(operation?.requestBody)).not.toContain('creditPerPointMinor');
        expect(operation?.responses[200]).toMatchObject({
          content: { 'application/json': { schema: { required: ['previewOnly', 'proposed'] } } },
        });
      });
    });

    describe('participation rule preview', () => {
      const path = root + '/participation-rules/preview';
      const preview = () => harness.api('admin').post(path);
      const draft = {
        expectedCurrentVersion: scoring.version,
        windowDays: 30,
        contributions: [{ triggerEvent, weight: 4, maxPerWindow: 3 }],
      };

      checkReadOnlyPreview(path, participation, () =>
        harness.app
          .get(ParticipationService)
          .previewRule(createParticipationRuleSchema.parse(participation)),
      );

      afterEach(() => {
        const { tx } = harness;
        expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
        expect(tx.reward.findMany).not.toHaveBeenCalled();
        expect(tx.recognitionRule.findFirst).not.toHaveBeenCalled();
      });

      it('documents the creation body and aggregate comparison in OpenAPI', () => {
        const doc = SwaggerModule.createDocument(harness.app, new DocumentBuilder().build());
        const operation = doc.paths[path]?.post;
        expect(operation?.requestBody).toMatchObject({
          content: {
            'application/json': {
              schema: {
                additionalProperties: false,
                required: ['expectedCurrentVersion', 'windowDays', 'contributions'],
              },
            },
          },
        });
        expect(operation?.responses).toMatchObject({
          200: {
            content: {
              'application/json': {
                schema: {
                  additionalProperties: false,
                  required: expect.arrayContaining([
                    'previewOnly',
                    'spendable',
                    'asOf',
                    'currentVersion',
                    'current',
                    'proposed',
                  ]),
                },
              },
            },
          },
          400: expect.anything(),
          409: expect.anything(),
          503: expect.anything(),
        });
      });

      it('measures each window for the author at one instant and applies the proposed cap and weight', async () => {
        const { db, tx } = harness;
        tx.participationRule.findFirst.mockResolvedValue({ ...scoring, label: 'نسخه فعال' });
        tx.$queryRaw
          .mockResolvedValueOnce([{ now: asOf }])
          .mockResolvedValueOnce([{ ...author, triggerEvent, facts: 2 }])
          .mockResolvedValueOnce([{ ...author, triggerEvent, facts: 5 }]);
        const response = await preview()
          .set('Idempotency-Key', key)
          .send({ ...draft, label: 'پیشنهاد' })
          .expect(200);
        const to = asOf.toISOString();
        const week = '2025-12-27T00:00:00.000Z';
        const month = '2025-12-04T00:00:00.000Z';
        expect(response.headers['cache-control']).toBe('private, no-store');
        expect(response.body).toEqual({
          previewOnly: true,
          spendable: false,
          ...author,
          asOf: to,
          currentVersion: scoring.version,
          current: {
            status: 'SCORED',
            window: { from: week, to },
            score: 2,
            breakdown: [{ ...scoring.contributions[0], facts: 2, counted: 2, contribution: 2 }],
          },
          proposed: {
            status: 'SCORED',
            window: { from: month, to },
            score: 12,
            breakdown: [{ ...draft.contributions[0], facts: 5, counted: 3, contribution: 12 }],
          },
        });
        expect(db.$transaction).toHaveBeenCalledTimes(1);
        expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
          isolationLevel: 'RepeatableRead',
        });
        expect(tx.participationRule.findFirst).toHaveBeenCalledWith({
          orderBy: { version: 'desc' },
        });
        expect(tx.$queryRaw).toHaveBeenCalledTimes(3);
        for (const [index, from] of [week, month].entries()) {
          const [sql, ...parameters] = tx.$queryRaw.mock.calls[index + 1];
          const query = sql.join('?');
          expect(query).toMatch(
            /FROM reward_source_evaluation\s+WHERE organization_id = \?\s+AND subject_user_id = \?/,
          );
          expect(query).toContain('occurred_at > ? AND occurred_at <= ?');
          expect(query).toContain('trigger_event = ANY(?::text[])');
          expect(query).not.toMatch(/source_reference|FOR UPDATE/i);
          expect(parameters).toEqual([
            tenantA,
            author.userId,
            new Date(from),
            asOf,
            [triggerEvent],
          ]);
        }
      });

      it('counts an equal window once, including new kinds and applying each cap independently', async () => {
        const { tx } = harness;
        const repair = { triggerEvent: 'MAINTENANCE_COMPLETED', weight: 5 };
        tx.participationRule.findFirst.mockResolvedValue({
          ...scoring,
          contributions: [{ triggerEvent, weight: 1, maxPerWindow: 1 }],
        });
        tx.$queryRaw.mockResolvedValueOnce([{ now: asOf }]).mockResolvedValueOnce([
          { ...author, triggerEvent, facts: 4 },
          { ...author, triggerEvent: repair.triggerEvent, facts: 2 },
        ]);
        const response = await preview()
          .send({
            ...draft,
            windowDays: scoring.windowDays,
            contributions: [repair, ...draft.contributions],
          })
          .expect(200);
        expect(response.body).toMatchObject({
          current: { score: 1, breakdown: [{ triggerEvent, facts: 4, counted: 1 }] },
          proposed: {
            score: 22,
            breakdown: [
              { ...repair, maxPerWindow: null, facts: 2, counted: 2, contribution: 10 },
              { ...draft.contributions[0], facts: 4, counted: 3, contribution: 12 },
            ],
          },
        });
        expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
        expect(tx.$queryRaw.mock.calls[1].at(-1)).toEqual([triggerEvent, repair.triggerEvent]);
      });

      it('distinguishes no active rule from a measured zero and re-evaluates a repeated proposal', async () => {
        const { tx } = harness;
        for (const facts of [0, 2]) {
          tx.$queryRaw
            .mockResolvedValueOnce([{ now: asOf }])
            .mockResolvedValueOnce(facts ? [{ ...author, triggerEvent, facts }] : []);
          const response = await preview()
            .set('Idempotency-Key', key)
            .send(participation)
            .expect(200);
          expect(response.body).toMatchObject({
            currentVersion: 0,
            current: { status: 'NO_RULE', score: null, window: null, breakdown: [] },
            proposed: { status: 'SCORED', score: facts, breakdown: [{ facts, counted: facts }] },
          });
        }
        expect(tx.$queryRaw).toHaveBeenCalledTimes(4);
      });

      it('rejects stale and nonexistent versions before reading any activity', async () => {
        const { tx } = harness;
        tx.participationRule.findFirst.mockResolvedValueOnce(scoring).mockResolvedValueOnce(null);
        for (const proposal of [participation, draft]) {
          const response = await preview().send(proposal).expect(409);
          expect(response.body.code).toBe('OPTIMISTIC_LOCK_FAILED');
        }
        expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
      });

      it.each([owner, { ...author, organizationId: tenantB }])(
        'refuses a foreign count or result for $organizationId / $userId without disclosure',
        async (scope) => {
          const { tx } = harness;
          tx.participationRule.findFirst.mockResolvedValue(scoring);
          for (const rows of [[scope], [author, scope]]) {
            tx.$queryRaw.mockResolvedValueOnce([{ now: asOf }]);
            for (const row of rows) tx.$queryRaw.mockResolvedValueOnce([{ ...row, ...count }]);
            const response = await preview().send(draft).expect(403);
            expectNotDisclosed(response.body, [new RegExp(String(points))]);
          }
          jest.spyOn(harness.app.get(ParticipationService), 'previewRule').mockResolvedValueOnce({
            ...scope,
            asOf,
            currentVersion: 0,
            current: null,
            proposed: { score: points, window: { from: asOf, to: asOf }, lines: [] },
          });
          const response = await preview().send(participation).expect(403);
          expectNotDisclosed(response.body, [new RegExp(String(points))]);
        },
      );

      it('does not disclose a partial score or storage failure if the second window fails', async () => {
        const { tx } = harness;
        tx.participationRule.findFirst.mockResolvedValue(scoring);
        tx.$queryRaw
          .mockResolvedValueOnce([{ now: asOf }])
          .mockResolvedValueOnce([{ ...author, ...count }])
          .mockRejectedValueOnce(new Error(fact.sourceReference));
        const response = await preview().send(draft).expect(503);
        expect(response.body.code).toBe('UPSTREAM_UNAVAILABLE');
        expectNotDisclosed(response.body, [fact.sourceReference, new RegExp(String(points))]);
      });

      it('refuses to serialize a malformed measured count', async () => {
        const { tx } = harness;
        tx.$queryRaw
          .mockResolvedValueOnce([{ now: asOf }])
          .mockResolvedValueOnce([{ ...author, ...count, facts: -1 }]);
        const response = await preview().send(participation).expect(503);
        expect(response.body.code).toBe('UPSTREAM_UNAVAILABLE');
      });

      it('rejects invalid terms, supplied evidence, scope, and activation requests before storage', async () => {
        for (const override of [
          { expectedCurrentVersion: undefined },
          { expectedCurrentVersion: -1 },
          { windowDays: 0 },
          { windowDays: 367 },
          { contributions: [] },
          { contributions: [...draft.contributions, ...draft.contributions] },
          { contributions: [{ triggerEvent, weight: 0 }] },
          { contributions: [{ triggerEvent, weight: 1, maxPerWindow: -1 }] },
          { contributions: [{ triggerEvent, weight: 1, facts: points }] },
          { contributions: [{ triggerEvent: 'ORDER_COMPLETED', weight: 1 }] },
          { userId: owner.userId },
          { organizationId: tenantB },
          { asOf },
          { points },
          { score: points },
          { approved: true },
          { status: 'ACTIVE' },
        ])
          await preview()
            .send({ ...participation, ...override })
            .expect(400);
        await preview().query(owner).send(participation).expect(400);
        expect(harness.storage).not.toHaveBeenCalled();
      });
    });

    describe('recognition rule preview', () => {
      const path = root + '/recognition-rules/preview';
      const participationBasis = 'PARTICIPATION_SCORE';
      const draft = { ...recognition, expectedCurrentVersion: ladder.version };
      const preview = () => harness.api('admin').post(path);

      checkReadOnlyPreview(path, recognition, () =>
        harness.app
          .get(RecognitionService)
          .previewRule(createRecognitionRuleSchema.parse(recognition)),
      );

      it('publishes the strict versioned request and both outcomes in OpenAPI', () => {
        const doc = SwaggerModule.createDocument(harness.app, new DocumentBuilder().build());
        const operation = doc.paths[path]?.post;
        expect(operation?.requestBody).toMatchObject({
          content: {
            'application/json': {
              schema: {
                additionalProperties: false,
                required: ['expectedCurrentVersion', 'basis', 'levels', 'badges'],
              },
            },
          },
        });
        expect(operation?.responses).toMatchObject({
          200: {
            content: {
              'application/json': {
                schema: {
                  additionalProperties: false,
                  required: expect.arrayContaining([
                    'previewOnly',
                    'currentVersion',
                    'current',
                    'proposed',
                  ]),
                },
              },
            },
          },
          409: expect.anything(),
          503: expect.anything(),
        });
      });

      it('compares own points with capped participation in a single scoped snapshot', async () => {
        const { db, tx } = harness;
        tx.recognitionRule.findFirst.mockResolvedValue(ladder);
        tx.rewardBalance.findUnique.mockResolvedValue({ ...author, totalPoints: points });
        tx.participationRule.findFirst.mockResolvedValue({
          ...scoring,
          version: 4,
          contributions: [{ triggerEvent, weight: 3, maxPerWindow: 2 }],
        });
        tx.$queryRaw
          .mockResolvedValueOnce([{ now: asOf }])
          .mockResolvedValueOnce([{ ...author, ...count }]);
        const earned = { name: 'مشارکت', threshold: 6 };
        const response = await preview()
          .set('Idempotency-Key', key)
          .send({
            ...draft,
            basis: participationBasis,
            levels: [recognition.levels[0], earned],
            badges: [{ ...badge, threshold: 7 }],
          })
          .expect(200);
        expect(response.headers['cache-control']).toBe('private, no-store');
        expect(response.body).toEqual({
          previewOnly: true,
          ...author,
          asOf: asOf.toISOString(),
          currentVersion: ladder.version,
          current: {
            status: 'EVALUATED',
            basis: { kind: ladder.basis, value: points, participationRuleVersion: null },
            level: ladder.levels[0],
            badges: [badge],
          },
          proposed: {
            status: 'EVALUATED',
            basis: { kind: participationBasis, value: 6, participationRuleVersion: 4 },
            level: { ...earned, rank: 2 },
            badges: [],
          },
        });
        expect(db.$transaction).toHaveBeenCalledTimes(1);
        expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
          isolationLevel: 'RepeatableRead',
        });
        expect(tx.rewardBalance.findUnique).toHaveBeenCalledWith({
          where: { organizationId_userId: author },
          select: { organizationId: true, userId: true, totalPoints: true },
        });
        expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
        const [sql, ...parameters] = tx.$queryRaw.mock.calls[1];
        expect(sql.join('?')).toMatch(/organization_id = \?\s+AND subject_user_id = \?/);
        expect(parameters).toEqual([
          tenantA,
          author.userId,
          new Date('2025-12-27T00:00:00Z'),
          asOf,
          [triggerEvent],
        ]);
      });

      it('reads a shared basis once and treats a missing balance as zero', async () => {
        const { tx } = harness;
        tx.recognitionRule.findFirst.mockResolvedValue(ladder);
        const proposedBadge = { ...badge, threshold: 0 };
        const response = await preview()
          .send({ ...draft, badges: [proposedBadge] })
          .expect(200);
        const evaluated = { status: 'EVALUATED', basis: { value: 0 }, level: null };
        expect(response.body).toMatchObject({
          current: { ...evaluated, badges: [] },
          proposed: { ...evaluated, badges: [proposedBadge] },
        });
        expect(tx.rewardBalance.findUnique).toHaveBeenCalledTimes(1);
        expect(tx.participationRule.findFirst).not.toHaveBeenCalled();
      });

      it('distinguishes no rule from unavailable participation even at threshold zero', async () => {
        const response = await preview()
          .send({
            ...recognition,
            basis: participationBasis,
            levels: [{ name: 'آغاز', threshold: 0 }],
          })
          .expect(200);
        expect(response.body).toMatchObject({
          currentVersion: 0,
          current: { status: 'NO_RULE', basis: null, level: null, badges: [] },
          proposed: {
            status: 'NO_BASIS',
            basis: { kind: participationBasis, value: null, participationRuleVersion: null },
            level: null,
            badges: [],
          },
        });
        expect(harness.tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      });

      it('rejects a stale version before reading either basis', async () => {
        const { tx } = harness;
        tx.recognitionRule.findFirst.mockResolvedValue(ladder);
        const response = await preview()
          .send({ ...recognition, basis: participationBasis })
          .expect(409);
        expect(response.body.code).toBe('OPTIMISTIC_LOCK_FAILED');
        expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
        expect(tx.participationRule.findFirst).not.toHaveBeenCalled();
        expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      });

      it('fails closed without disclosing partial results or a storage error', async () => {
        const { tx } = harness;
        tx.recognitionRule.findFirst.mockResolvedValue(ladder);
        tx.rewardBalance.findUnique.mockResolvedValue({ ...author, totalPoints: points });
        tx.participationRule.findFirst.mockRejectedValue(new Error(fact.sourceReference));
        const response = await preview()
          .send({ ...draft, basis: participationBasis })
          .expect(503);
        expect(response.body.code).toBe('UPSTREAM_UNAVAILABLE');
        expectNotDisclosed(response.body, [
          fact.sourceReference,
          new RegExp(String(points)),
          badge.name,
        ]);
      });

      it('does not silently replace unverified current terms with a first version', async () => {
        const { tx } = harness;
        tx.recognitionRule.findFirst.mockResolvedValue({ ...ladder, basis: fact.sourceReference });
        const response = await preview().send(recognition).expect(503);
        expect(response.body.code).toBe('UPSTREAM_UNAVAILABLE');
        expectNotDisclosed(response.body, [fact.sourceReference, badge.name, ladder.id]);
        expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      });

      it.each([owner, { ...author, organizationId: tenantB }])(
        'refuses a substituted preview for $organizationId / $userId before disclosure',
        async (scope) => {
          jest.spyOn(harness.app.get(RecognitionService), 'previewRule').mockResolvedValueOnce({
            ...scope,
            asOf,
            currentVersion: 0,
            current: { status: 'NO_RULE' },
            proposed: {
              status: 'EVALUATED',
              basis: { basis: ladder.basis, value: points },
              level: ladder.levels[0],
              badges: [badge],
            },
          });
          const response = await preview().send(recognition).expect(403);
          expectNotDisclosed(response.body, [
            new RegExp(String(points)),
            badge.name,
            ladder.levels[0].name,
          ]);
        },
      );

      it.each([owner, { ...author, organizationId: tenantB }])(
        'refuses points and participation belonging to $organizationId / $userId',
        async (scope) => {
          const { tx } = harness;
          tx.rewardBalance.findUnique.mockResolvedValue({ ...scope, totalPoints: points });
          await preview().send(recognition).expect(403);
          tx.participationRule.findFirst.mockResolvedValue(scoring);
          tx.$queryRaw
            .mockResolvedValueOnce([{ now: asOf }])
            .mockResolvedValueOnce([{ ...scope, ...count }]);
          await preview()
            .send({ ...recognition, basis: participationBasis })
            .expect(403);
        },
      );

      it('enforces authoring validation and refuses supplied scope or evidence before storage', async () => {
        for (const override of [
          { expectedCurrentVersion: undefined },
          { expectedCurrentVersion: -1 },
          { levels: [] },
          { levels: [...recognition.levels, ...recognition.levels] },
          { userId: owner.userId },
          { organizationId: tenantB },
          { points },
          { score: points },
          { asOf },
        ])
          await preview()
            .send({ ...recognition, ...override })
            .expect(400);
        await preview().query(owner).send(recognition).expect(400);
        expect(harness.storage).not.toHaveBeenCalled();
      });
    });

    async function denied(path: 'participation' | 'recognition'): Promise<void> {
      const response = await harness
        .api('driver')
        .get(root + '/me/' + path)
        .expect(403);
      expectNotDisclosed(response.body, [
        fact.sourceReference,
        new RegExp(String(points)),
        badge.name,
        ladder.levels[0].name,
      ]);
    }

    it.each(crossed)(
      'refuses a substituted participation result from another %s',
      async (_, scope) => {
        harness = await start(profile('rewards'));
        jest.spyOn(harness.app.get(ParticipationService), 'myParticipation').mockResolvedValueOnce({
          ...scope,
          breakdown: scoreParticipation({
            rule: scoring,
            asOf,
            factCounts: new Map([[triggerEvent, points]]),
            recentFacts: [fact],
          }),
        });
        await denied('participation');
      },
    );

    it.each(crossed)(
      'refuses a substituted recognition result from another %s',
      async (_, scope) => {
        harness = await start(profile('rewards'));
        jest.spyOn(harness.app.get(RecognitionService), 'myRecognition').mockResolvedValueOnce({
          ...scope,
          recognition: recognise({
            rule: ladder,
            asOf,
            basis: { basis: ladder.basis, value: points },
          }),
        });
        await denied('recognition');
      },
    );

    it.each([...crossed, ['missing owner', {}]] as const)(
      'refuses a points balance with mismatched ownership (%s)',
      async (_, scope) => {
        harness = await start(profile('rewards'));
        harness.tx.recognitionRule.findFirst.mockResolvedValueOnce(ladder);
        harness.tx.rewardBalance.findUnique.mockResolvedValueOnce({
          ...scope,
          totalPoints: points,
        });
        await denied('recognition');
      },
    );

    it.each(crossed)('rejects mixed recent facts from another %s', async (_, scope) => {
      harness = await start(profile('rewards'));
      harness.tx.participationRule.findFirst.mockResolvedValueOnce(scoring);
      harness.tx.$queryRaw
        .mockResolvedValueOnce([{ now: asOf }])
        .mockResolvedValueOnce([{ ...owner, ...count }])
        .mockResolvedValueOnce([
          { ...owner, ...fact },
          { ...scope, ...fact },
        ]);
      await denied('participation');
    });

    it.each(crossed)('rejects mixed counts from another %s on both paths', async (_, scope) => {
      harness = await start(profile('rewards'));
      const { tx } = harness;
      tx.recognitionRule.findFirst.mockResolvedValueOnce({
        ...ladder,
        basis: 'PARTICIPATION_SCORE',
      });
      tx.participationRule.findFirst.mockResolvedValue(scoring);
      tx.$queryRaw.mockResolvedValue([]);
      for (const path of ['participation', 'recognition'] as const) {
        tx.$queryRaw.mockResolvedValueOnce([{ now: asOf }]).mockResolvedValueOnce([
          { ...owner, ...count },
          { ...scope, ...count },
        ]);
        await denied(path);
      }
    });

    it('reads only scoped points and treats a missing balance as zero', async () => {
      harness = await start(profile('rewards'));
      const { tx, api } = harness;
      tx.recognitionRule.findFirst.mockResolvedValue(ladder);
      tx.rewardBalance.findUnique.mockResolvedValueOnce({ ...owner, totalPoints: points });
      for (const value of [points, 0]) {
        const response = await api('driver')
          .get(root + '/me/recognition')
          .expect(200);
        expect(tx.rewardBalance.findUnique).toHaveBeenCalledWith({
          where: { organizationId_userId: owner },
          select: { organizationId: true, userId: true, totalPoints: true },
        });
        expect(response.body).toMatchObject({
          ...owner,
          basis: { value },
          badges: value ? [badge] : [],
        });
      }
    });

    it('keeps scoped facts private to their owner and uses counts alone for recognition', async () => {
      harness = await start(profile('rewards'));
      const { tx, api } = harness;
      tx.participationRule.findFirst.mockResolvedValue(scoring);
      tx.recognitionRule.findFirst.mockResolvedValueOnce({
        ...ladder,
        basis: 'PARTICIPATION_SCORE',
      });
      tx.$queryRaw
        .mockResolvedValueOnce([{ now: asOf }])
        .mockResolvedValueOnce([{ ...owner, ...count }])
        .mockResolvedValueOnce([{ ...owner, ...fact }])
        .mockResolvedValueOnce([{ now: asOf }])
        .mockResolvedValueOnce([{ ...owner, ...count }]);
      const score = await api('driver')
        .get(root + '/me/participation')
        .expect(200);
      expect(score.body).toMatchObject({
        ...owner,
        score: points,
        recentFacts: [{ sourceReference: fact.sourceReference }],
      });
      expect(score.body.recentFacts[0]).not.toHaveProperty('userId');
      expect(score.body.recentFacts[0]).not.toHaveProperty('organizationId');
      const result = await api('driver')
        .get(root + '/me/recognition')
        .expect(200);
      expect(result.body).toMatchObject({ ...owner, basis: { value: points }, badges: [badge] });
      expect(tx.$queryRaw).toHaveBeenCalledTimes(5);
      const queries = tx.$queryRaw.mock.calls.filter(([sql]) =>
        (sql as TemplateStringsArray).join('').includes('FROM reward_source_evaluation'),
      );
      expect(queries).toHaveLength(3);
      for (const [sql, organizationId, userId] of queries) {
        expect({ organizationId, userId }).toEqual(owner);
        expect(sql.join('?')).toMatch(/organization_id = \?\s+AND subject_user_id = \?/);
      }
    });
  });

  describe('private reward standing', () => {
    const owner = { organizationId: tenantA, userId: 'USR_driver' };
    const at = new Date('2026-01-01T00:00:00Z');
    const credit = 9007199254740993n;
    const level = { id: 'RWL_test', name: 'سطح نمونه', rank: 1, minPoints: 2 };
    const storedBalance = {
      ...owner,
      totalPoints: 3,
      lifetimeCreditMinor: credit,
      updatedAt: at,
      levelId: level.id,
    };
    const balance = {
      ...storedBalance,
      level: { ...level, organizationId: owner.organizationId },
    };
    const grant = {
      ...owner,
      id: 'RWD_test',
      ruleId: 'RUL_test',
      triggerEvent: 'USAGE_RECORDED',
      sourceReference: 'USG_private',
      points: 3,
      creditAmountMinor: credit,
      currency: 'IRR',
      monetised: true,
      journalId: 'JRN_private',
      periodKey: '2026-01',
      occurredAt: at,
      grantedAt: at,
    };

    const rewardId = (index: number): string => 'RWD_' + String(index).padStart(26, '0');
    const purchaseTotals = [
      { ...owner, triggerEvent: 'ORDER_COMPLETED', grossPoints: 6n, count: 1n, isTotal: true },
      {
        ...owner,
        triggerEvent: 'ORDER_COMPLETED',
        grossPoints: 3n,
        count: 1n,
        isTotal: false,
        ruleGrantId: rewardId(2),
      },
      {
        ...owner,
        triggerEvent: 'ORDER_COMPLETED',
        grossPoints: 3n,
        count: 1n,
        isTotal: false,
        ruleGrantId: rewardId(1),
      },
    ];

    const asDriver = <T>(read: () => T): T =>
      runWithContext(
        {
          ...owner,
          correlationId: 'corr-test',
          requestId: 'req-test',
          roles: ['DRIVER'],
          organizationIds: [owner.organizationId],
          authType: 'USER',
          startedAt: Date.now(),
        },
        read,
      );
    const readStanding = (): ReturnType<RewardService['myRewards']> =>
      asDriver(() => harness.app.get(RewardService).myRewards(25));

    it('traverses tied timestamps across two full pages and a tail without skipping grants', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const rows = Array.from({ length: 205 }, (_, i) => ({
        ...grant,
        id: rewardId(205 - i),
        grantedAt: i < 150 ? at : new Date(at.getTime() - 1),
      }));
      tx.rewardBalance.findUnique.mockResolvedValue({
        ...storedBalance,
        levelId: null,
        totalPoints: rows.length * grant.points,
      });
      const seen: string[] = [];
      let cursor: string | undefined;
      for (const offset of [0, 100, 200]) {
        const anchor = rows[offset - 1];
        if (anchor) tx.reward.findFirst.mockResolvedValueOnce(anchor);
        tx.reward.findMany.mockResolvedValueOnce(rows.slice(offset, offset + 101));
        const response = await api('driver')
          .get(root + '/me')
          .query({ limit: 100, cursor })
          .expect(200);
        if (anchor) {
          expect(tx.reward.findFirst).toHaveBeenLastCalledWith(
            expect.objectContaining({
              where: { ...owner, id: anchor.id },
            }),
          );
        }
        expect(tx.reward.findMany).toHaveBeenLastCalledWith({
          where: anchor
            ? {
                ...owner,
                OR: [
                  { grantedAt: { lt: anchor.grantedAt } },
                  { grantedAt: anchor.grantedAt, id: { lt: anchor.id } },
                ],
              }
            : owner,
          orderBy: [{ grantedAt: 'desc' }, { id: 'desc' }],
          take: 101,
        });
        expect(response.body.balance.totalPoints).toBe(rows.length * grant.points);
        seen.push(...response.body.rewards.map(({ id }: { id: string }) => id));
        cursor = response.body.nextCursor;
        expect(cursor).toBe(offset === 200 ? undefined : rows[offset + 99]?.id);
      }
      expect(seen).toEqual(rows.map(({ id }) => id));
    });

    const purchasePath = root + '/me/purchase';
    const purchase = {
      ...grant,
      id: rewardId(2),
      triggerEvent: 'ORDER_COMPLETED',
      sourceReference: 'ORD_private',
    };
    const grantId = purchase.id;
    const lookupPath = purchasePath + '/lookup';
    const reversalsPath = purchasePath + '/reversals';
    const orderId = 'ORD_' + '1'.repeat(26);

    it('resolves only the exact owned purchase to an opaque grant without reading money', async () => {
      harness = await start(profile('rewards'));
      const { api, db, tx, enqueue } = harness;
      const lookup = () => api('driver').post(lookupPath).send({ orderId }).expect(200);
      const anchor = { ...purchase, sourceReference: orderId };
      tx.reward.findFirst.mockResolvedValueOnce(anchor);
      expect((await lookup()).body).toEqual({ ...owner, grantId });
      expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
      expect(tx.rewardSourceEvaluation.findFirst).toHaveBeenCalledTimes(1);
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.reward.findFirst).toHaveBeenCalledWith({
        where: { ...owner, triggerEvent: purchase.triggerEvent, sourceReference: orderId },
        orderBy: [{ grantedAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          ruleId: true,
          organizationId: true,
          userId: true,
          triggerEvent: true,
          sourceReference: true,
        },
      });
      for (const row of [
        null,
        { ...anchor, userId: 'peer' },
        { ...anchor, organizationId: tenantB },
        { ...anchor, triggerEvent: grant.triggerEvent },
        { ...anchor, sourceReference: orderId + '0' },
      ]) {
        tx.reward.findFirst.mockResolvedValueOnce(row);
        expect((await lookup()).body).toEqual({ ...owner, grantId: null });
      }
      expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('counts distinct frozen rules only until the first owned grant posts', async () => {
      harness = await start(profile('rewards'));
      const { api, tx, enqueue } = harness;
      const lookup = () =>
        api('driver')
          .post(lookupPath)
          .query({ includeReservedPoints: 'true' })
          .send({ orderId })
          .expect(200);
      const where = {
        organizationId: owner.organizationId,
        subjectUserId: owner.userId,
        triggerEvent: purchase.triggerEvent,
        sourceReference: orderId,
        origin: 'EVENT',
      };
      const row = {
        ...where,
        outcome: 'EVALUATED',
        ruleIds: ['private', 'second', 'private'],
        points: 15,
      };
      const evaluated = { ...owner, grantId: null, evaluation: 'EVALUATED' };
      tx.rewardSourceEvaluation.findFirst.mockResolvedValueOnce(row);
      const counted = { ...evaluated, outstandingRuleCount: 2 };
      await api('driver').post(lookupPath).send({ orderId }).expect(200, counted);
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      tx.rewardSourceEvaluation.findFirst.mockResolvedValueOnce(row);
      tx.reward.findFirst.mockResolvedValueOnce({ ...purchase, sourceReference: orderId });
      expect((await lookup()).body).toEqual({ ...owner, grantId });
      expect(tx.rewardSourceEvaluation.findFirst).toHaveBeenCalledTimes(2);
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.rewardSourceEvaluation.findFirst).toHaveBeenCalledWith({
        where,
        select: {
          organizationId: true,
          subjectUserId: true,
          triggerEvent: true,
          sourceReference: true,
          origin: true,
          outcome: true,
          ruleIds: true,
        },
      });
      const first = { ...owner, ruleId: 'private', points: 15 };
      tx.rewardSourceEvaluation.findFirst.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
      tx.$queryRaw
        .mockResolvedValueOnce([first])
        .mockResolvedValueOnce([first, { ...owner, ruleId: 'second', points: 5 }]);
      expect((await lookup()).body).toEqual(counted);
      expect((await lookup()).body).toEqual({ ...counted, outstandingPoints: 20 });
      expect(tx.$queryRaw.mock.calls[0]?.[0].values).toEqual([
        owner.organizationId,
        owner.userId,
        purchase.triggerEvent,
        orderId,
      ]);
      tx.rewardSourceEvaluation.findFirst.mockResolvedValueOnce({ ...row, outcome: 'NO_RULE' });
      expect((await lookup()).body).toEqual({ ...owner, grantId: null, evaluation: 'NO_RULE' });
      for (const ruleIds of [[], ['private', ''], ['private', 'bad id']]) {
        tx.rewardSourceEvaluation.findFirst.mockResolvedValueOnce({ ...row, ruleIds });
        expect((await lookup()).body).toEqual(evaluated);
      }
      for (const other of [
        null,
        { ...row, subjectUserId: 'peer' },
        { ...row, subjectUserId: null },
        { ...row, organizationId: tenantB },
        { ...row, triggerEvent: grant.triggerEvent },
        { ...row, sourceReference: orderId + '0' },
        { ...row, origin: 'BACKFILL' },
        { ...row, outcome: 'NO_SUBJECT' },
      ]) {
        tx.rewardSourceEvaluation.findFirst.mockResolvedValueOnce(other);
        expect((await lookup()).body).toEqual({ ...owner, grantId: null });
      }
      expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
      expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('rejects invalid order IDs, scope overrides and unauthorized lookups before storage', async () => {
      harness = await start(profile('rewards'));
      const { app, api, tx } = harness;
      await request(app.getHttpServer()).post(lookupPath).send({ orderId }).expect(401);
      await api('auditor').post(lookupPath).send({ orderId }).expect(403);
      for (const query of [
        { includeReservedPoints: 'false' },
        { includeReservedPoints: ['true', 'true'] },
        owner,
      ]) {
        await api('driver').post(lookupPath).query(query).send({ orderId }).expect(400);
      }
      await api('driver')
        .post(lookupPath)
        .set('x-organization-id', tenantB)
        .send({ orderId })
        .expect(403);
      for (const body of [
        {},
        { orderId: grantId },
        { orderId: orderId.slice(1) },
        { orderId: [orderId] },
        { orderId, ...owner },
      ]) {
        await api('driver').post(lookupPath).send(body).expect(400);
      }
      expect(tx.reward.findFirst).not.toHaveBeenCalled();
      expect(tx.rewardSourceEvaluation.findFirst).not.toHaveBeenCalled();
    });

    const frozenSource = {
      organizationId: owner.organizationId,
      subjectUserId: owner.userId,
      triggerEvent: purchase.triggerEvent,
      sourceReference: purchase.sourceReference,
      origin: 'EVENT',
      outcome: 'EVALUATED',
    };

    const pointsGrant = {
      ...purchase,
      sourceReference: orderId,
      monetised: false,
      creditAmountMinor: 0n,
      journalId: null,
    };
    const pending = {
      status: 'SETTLED',
      cases: ['PROPOSED'],
      fullyReversed: false,
      settlementId: 'STL_private',
      orderId,
      grossMinor: credit,
    };
    const partial = { ...pending, status: 'PARTIALLY_REVERSED', cases: ['APPLIED', 'OPEN'] };
    const full = {
      ...pending,
      status: 'REVERSED',
      cases: ['APPLIED', 'REJECTED'],
      fullyReversed: true,
    };

    describe('batch purchase lookups', () => {
      const path = purchasePath + '/lookups';
      const postedId = 'ORD_' + '2'.repeat(26);
      const evaluatedId = 'ORD_' + '3'.repeat(26);
      const foreignId = 'ORD_' + '4'.repeat(26);
      const missingId = 'ORD_' + '5'.repeat(26);
      const orderIds = [orderId, foreignId, evaluatedId, postedId, missingId];
      const tooMany = [...orderIds, 'ORD_' + '6'.repeat(26)];
      const ruleId = 'RWR_' + '1'.repeat(26);
      const miss = { grantId: null };
      const posted = { ...purchase, id: rewardId(4), sourceReference: postedId };
      const evaluated = { ...frozenSource, sourceReference: evaluatedId, ruleIds: [ruleId] };
      const pair = { evaluatedAt: at.toISOString(), evaluationRef: 'a'.repeat(64) };
      const tooManyEvaluations = tooMany.map((_, i) => ({
        ...pair,
        evaluationRef: String(i).repeat(64),
      }));

      it('resolves tied history references in input order after posting and compensation on retry', async () => {
        harness = await start(profile('rewards'));
        const { api, db, tx, queryRaw, enqueue, run } = harness;
        const sources = [missingId, foreignId, evaluatedId, postedId, orderId];
        const triggerEvent = purchase.triggerEvent;
        const outstanding = sources.map((sourceReference) => ({
          ...owner,
          triggerEvent,
          sourceReference,
          evaluatedAt: at,
          outcome: 'EVALUATED',
          outstandingRuleCount: 1,
          matchedGrantId: null,
        }));
        queryRaw
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce(outstanding);
        const page = await api('driver')
          .get(root + '/me')
          .query({ triggerEvent })
          .expect(200);
        const rows: (typeof pair)[] = page.body.outstandingPurchases;
        const evaluations = rows
          .map(({ evaluatedAt, evaluationRef }) => ({ evaluatedAt, evaluationRef }))
          .reverse();
        const read = (optIn: boolean) =>
          api('driver')
            .post(path)
            .query(optIn ? { includeReservedPoints: 'true' } : {})
            .send({ evaluations });

        // Even a matching opaque reference cannot override a foreign durable owner.
        const decisions = sources.map((sourceReference) => ({
          ...evaluated,
          sourceReference,
          evaluatedAt: at,
          ...(sourceReference === foreignId && { organizationId: tenantB }),
          ...(sourceReference === missingId && { subjectUserId: 'peer' }),
        }));
        tx.rewardSourceEvaluation.findMany
          .mockResolvedValueOnce(decisions)
          .mockRejectedValueOnce(new Error('failed lookup ' + evaluations[1]!.evaluationRef))
          .mockResolvedValue(decisions);
        tx.reward.findFirst.mockResolvedValueOnce({ ...pointsGrant, ruleId });
        queryRaw.mockResolvedValueOnce([full]);
        const failure = await read(true).expect(500);
        expect(failure.body).not.toHaveProperty('items');
        expectNotDisclosed(failure.body, [
          owner.userId,
          grantId,
          orderId,
          evaluations[1]!.evaluationRef,
        ]);

        for (const optIn of [false, true, true]) {
          db.$transaction.mockClear();
          tx.rewardSourceEvaluation.findMany.mockClear();
          tx.reward.findFirst
            .mockClear()
            .mockResolvedValueOnce({ ...pointsGrant, ruleId })
            .mockResolvedValueOnce({ ...posted, ruleId })
            .mockResolvedValueOnce(null);
          queryRaw
            .mockClear()
            .mockResolvedValueOnce([full])
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([]);
          if (optIn) queryRaw.mockResolvedValueOnce([{ ...owner, ruleId, points: 7 }]);
          const response = await read(optIn).expect(200);
          expect(response.headers['cache-control']).toBe('private, no-store');
          expect(response.body).toStrictEqual({
            ...owner,
            items: [
              { grantId, reversal: { status: 'APPLIED', hasPendingCase: false } },
              { grantId: posted.id },
              {
                ...miss,
                evaluation: 'EVALUATED',
                outstandingRuleCount: 1,
                ...(optIn && { outstandingPoints: 7 }),
              },
              miss,
              miss,
            ],
          });
          expect(db.$transaction).toHaveBeenCalledTimes(1);
          expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
            isolationLevel: 'RepeatableRead',
          });
          expect(tx.rewardSourceEvaluation.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
              where: {
                organizationId: owner.organizationId,
                subjectUserId: owner.userId,
                triggerEvent,
                origin: 'EVENT',
                outcome: 'EVALUATED',
                evaluatedAt: at,
              },
            }),
          );
          expect(tx.rewardSourceEvaluation.findFirst).not.toHaveBeenCalled();
          expect(tx.reward.findFirst).toHaveBeenCalledTimes(3);
          expect(queryRaw).toHaveBeenCalledTimes(optIn ? 4 : 3);
        }
        expect(tx.reward.create).not.toHaveBeenCalled();
        expect(tx.ledgerEntry.create).not.toHaveBeenCalled();
        expect(tx.ledgerEntry.createMany).not.toHaveBeenCalled();
        expect(tx.idempotencyKey.create).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
      });

      it('keeps mixed results in request order on one owned snapshot per read or replay', async () => {
        harness = await start(profile('rewards'));
        const { api, db, tx, queryRaw, enqueue, run } = harness;
        for (const [index, optIn] of [false, true, true].entries()) {
          tx.reward.findFirst
            .mockClear()
            .mockResolvedValueOnce({ ...pointsGrant, ruleId })
            .mockResolvedValueOnce({
              ...pointsGrant,
              organizationId: tenantB,
              sourceReference: foreignId,
            })
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(posted)
            .mockResolvedValueOnce(null);
          tx.rewardSourceEvaluation.findFirst
            .mockClear()
            .mockResolvedValueOnce({ ...evaluated, sourceReference: orderId })
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(evaluated)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);
          queryRaw.mockClear().mockResolvedValueOnce([full]).mockResolvedValueOnce([]);
          if (optIn) queryRaw.mockResolvedValueOnce([{ ...owner, ruleId, points: 7 }]);

          const response = await api('driver')
            .post(path)
            .query(optIn ? { includeReservedPoints: 'true' } : {})
            .send({ orderIds })
            .expect(200);
          expect(response.headers['cache-control']).toBe('private, no-store');
          expect(response.body).toStrictEqual({
            ...owner,
            items: [
              { grantId, reversal: { status: 'APPLIED', hasPendingCase: false } },
              miss,
              {
                ...miss,
                evaluation: 'EVALUATED',
                outstandingRuleCount: 1,
                ...(optIn && { outstandingPoints: 7 }),
              },
              { grantId: posted.id },
              miss,
            ],
          });
          expect(db.$transaction).toHaveBeenCalledTimes(index + 1);
          expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
            isolationLevel: 'RepeatableRead',
          });
          orderIds.forEach((sourceReference, position) => {
            const source = {
              organizationId: owner.organizationId,
              triggerEvent: purchase.triggerEvent,
              sourceReference,
            };
            expect(tx.reward.findFirst).toHaveBeenNthCalledWith(
              position + 1,
              expect.objectContaining({ where: { ...source, userId: owner.userId } }),
            );
            expect(tx.rewardSourceEvaluation.findFirst).toHaveBeenNthCalledWith(
              position + 1,
              expect.objectContaining({
                where: { ...source, subjectUserId: owner.userId, origin: 'EVENT' },
              }),
            );
          });
          expect(queryRaw).toHaveBeenCalledTimes(optIn ? 3 : 2);
          for (const [position, id] of [
            orderId,
            evaluatedId,
            ...(optIn ? [evaluatedId] : []),
          ].entries()) {
            expect(queryRaw.mock.contexts[position]).toBe(tx);
            expect(queryRaw.mock.calls[position]?.[0].values).toEqual(
              expect.arrayContaining([owner.organizationId, owner.userId, id]),
            );
          }
        }
        expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
        expect(tx.reward.create).not.toHaveBeenCalled();
        expect(tx.ledgerEntry.create).not.toHaveBeenCalled();
        expect(tx.ledgerEntry.createMany).not.toHaveBeenCalled();
        expect(tx.idempotencyKey.create).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
      });

      it('hides other subjects, tenants and mismatched sources without probing their refunds', async () => {
        harness = await start(profile('rewards'));
        const { api, tx, queryRaw } = harness;
        tx.reward.findFirst.mockResolvedValueOnce({ ...pointsGrant, userId: 'peer' });
        tx.rewardSourceEvaluation.findFirst
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({
            ...evaluated,
            organizationId: tenantB,
            sourceReference: foreignId,
          })
          .mockResolvedValueOnce({ ...evaluated, subjectUserId: 'peer' })
          .mockResolvedValueOnce(evaluated)
          .mockResolvedValueOnce({
            ...evaluated,
            sourceReference: missingId,
            outcome: 'NO_RULE',
            ruleIds: [],
          });
        const response = await api('driver')
          .post(path)
          .query({ includeReservedPoints: 'true' })
          .send({ orderIds })
          .expect(200);
        expect(response.body).toStrictEqual({
          ...owner,
          items: [miss, miss, miss, miss, { ...miss, evaluation: 'NO_RULE' }],
        });
        expect(queryRaw).not.toHaveBeenCalled();
      });

      it('discards partial results on failure and retries from fresh durable reads', async () => {
        harness = await start(profile('rewards'));
        const { api, tx, db } = harness;
        const read = () =>
          api('driver')
            .post(path)
            .send({ orderIds: [postedId, evaluatedId] });
        tx.reward.findFirst.mockResolvedValueOnce(posted);
        tx.rewardSourceEvaluation.findFirst
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new Error('failed lookup ' + evaluatedId));
        const response = await read().expect(500);
        expect(response.body).not.toHaveProperty('items');
        expectNotDisclosed(response.body, [owner.userId, posted.id, postedId, evaluatedId]);
        tx.reward.findFirst
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ ...pointsGrant, sourceReference: evaluatedId });
        await read().expect(200, { ...owner, items: [miss, { grantId }] });
        expect(db.$transaction).toHaveBeenCalledTimes(2);
      });

      it('checks caller identity, roles, strict input and bounds before storage', async () => {
        harness = await start(profile('rewards'));
        const { api, app, storage } = harness;
        const body = { orderIds: [orderId] };
        await request(app.getHttpServer()).post(path).send(body).expect(401);
        for (const actor of ['auditor', 'supplier', 'no-id']) {
          await api(actor).post(path).send(body).expect(403);
        }
        await api('driver').post(path).set('x-organization-id', tenantB).send(body).expect(403);
        for (const invalid of [
          {},
          { orderIds: orderId },
          { orderIds: [] },
          { orderIds: [orderId, orderId] },
          { orderIds: [orderId, grantId] },
          { orderIds: [orderId.slice(1)] },
          { orderIds: tooMany },
          { ...body, ...owner },
          { ...body, includeReservedPoints: true },
        ]) {
          await api('driver').post(path).send(invalid).expect(400);
        }
        for (const query of [
          body,
          owner,
          { includeReservedPoints: 'false' },
          { includeReservedPoints: ['true', 'true'] },
        ]) {
          await api('driver').post(path).query(query).send(body).expect(400);
        }
        expect(storage).not.toHaveBeenCalled();
        for (const actor of ['admin', 'unionAdmin', 'orgAdmin', 'manager', 'operator', 'driver']) {
          await api(actor).post(path).send(body).expect(200);
        }
      });

      it('requires a single bounded list of distinct, complete evaluation pairs before storage', async () => {
        harness = await start(profile('rewards'));
        const { api, app, storage } = harness;
        const body = { evaluations: [pair] };
        await request(app.getHttpServer()).post(path).send(body).expect(401);
        for (const actor of ['auditor', 'supplier', 'no-id']) {
          await api(actor).post(path).send(body).expect(403);
        }
        await api('driver').post(path).set('x-organization-id', tenantB).send(body).expect(403);
        for (const invalid of [
          { evaluations: pair },
          { evaluations: [] },
          {
            evaluations: [
              pair,
              { evaluationRef: pair.evaluationRef, evaluatedAt: pair.evaluatedAt },
            ],
          },
          { evaluations: tooManyEvaluations },
          { evaluations: [{ evaluatedAt: pair.evaluatedAt }] },
          { evaluations: [{ evaluationRef: pair.evaluationRef }] },
          { evaluations: [pair, { ...pair, evaluatedAt: '2026-02-30T00:00:00.000Z' }] },
          { evaluations: [{ ...pair, evaluatedAt: '2026-01-01T00:00:00Z' }] },
          { evaluations: [{ ...pair, evaluatedAt: '2026-01-01T00:00:00.000+00:00' }] },
          { evaluations: [{ ...pair, evaluationRef: 'A'.repeat(64) }] },
          { evaluations: [{ ...pair, evaluationRef: 'a'.repeat(63) }] },
          { evaluations: [{ ...pair, ...owner }] },
          { evaluations: [{ ...pair, orderId }] },
          { evaluations: [pair, orderId] },
          { orderIds: [pair] },
          { ...body, orderIds: [orderId] },
          { ...body, includeReservedPoints: true },
        ]) {
          const response = await api('driver').post(path).send(invalid).expect(400);
          expectNotDisclosed(response.body, [pair.evaluationRef, orderId, owner.userId]);
        }
        for (const sibling of ['/statements', '/breakdowns']) {
          await api('driver')
            .post(purchasePath + sibling)
            .send(body)
            .expect(400);
        }
        expect(storage).not.toHaveBeenCalled();
        for (const actor of ['admin', 'unionAdmin', 'orgAdmin', 'manager', 'operator', 'driver']) {
          const absent = await api(actor).post(path).send(body).expect(200);
          expect(absent.body.items).toStrictEqual([miss]);
        }
      });

      it('also rejects unverified, unauthorized or malformed direct service calls', async () => {
        harness = await start(profile('rewards'));
        const service = harness.app.get(RewardService);
        const lookup = () => service.lookupPurchases([orderId], true);
        for (const [context, code] of [
          [fixtureSystem, 'FORBIDDEN'],
          [{ ...fixtureReader, platformUserId: false }, 'FORBIDDEN'],
          [{ ...fixtureReader, roles: ['DRIVER', 'AUDITOR'] }, 'FORBIDDEN'],
          [{ ...fixtureReader, roles: ['SUPPLIER'] }, 'INSUFFICIENT_ROLE'],
        ] as const) {
          await expect(runWithContext(context, lookup)).rejects.toMatchObject({ code });
          await expect(
            runWithContext(context, () => service.lookupPurchases([pair], true)),
          ).rejects.toMatchObject({ code });
        }
        for (const ids of [[], [orderId, orderId], [grantId], tooMany]) {
          await expect(
            runWithContext(fixtureReader, () => service.lookupPurchases(ids)),
          ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        }
        for (const keys of [
          [pair, pair],
          [{ ...pair, evaluationRef: 'invalid' }],
          tooManyEvaluations,
        ]) {
          await expect(
            runWithContext(fixtureReader, () => service.lookupPurchases(keys)),
          ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        }
        expect(harness.storage).not.toHaveBeenCalled();
      });
    });

    const reversalLookupPath = reversalsPath + '/lookup';
    const reversalId = 'SRV_' + '1'.repeat(26);
    const reversedGrant = {
      ...owner,
      reversalId,
      caseStatus: 'APPLIED',
      grantId,
      ruleId: 'RWR_' + '2'.repeat(26),
      grantCount: 1,
      fullyReversed: true,
      hasPendingCase: false,
      points: 15,
      compensationPoints: -15,
    };
    const reversedReservation = {
      ...reversedGrant,
      ruleIds: [reversedGrant.ruleId],
      grantId: null,
      grantCount: null,
      ruleId: null,
      points: null,
      compensationPoints: null,
    };

    it('shows only verified reversal status before the first owned purchase grant', async () => {
      harness = await start(profile('rewards'));
      const { api, tx, enqueue } = harness;
      const ruleIds = [reversedGrant.ruleId];
      const evaluation = { ...frozenSource, sourceReference: orderId, ruleIds };
      tx.rewardSourceEvaluation.findFirst.mockResolvedValue(evaluation);
      const expected = {
        ...owner,
        grantId: null,
        evaluation: 'EVALUATED',
        outstandingRuleCount: 1,
      };
      const lookup = () => api('driver').post(lookupPath).send({ orderId }).expect(200);
      const evidence = {
        ...owner,
        fullyReversed: true,
        hasPendingCase: false,
        grossMinor: credit,
        reason: 'private',
        reversalId,
      };
      tx.$queryRaw.mockResolvedValueOnce([evidence]);
      const result = await lookup();
      expect(result.headers['cache-control']).toBe('private, no-store');
      expect(result.body).toStrictEqual({
        ...expected,
        reversal: { status: 'APPLIED', hasPendingCase: false },
      });
      expect(tx.$queryRaw.mock.calls[0]?.[0].values).toEqual(
        expect.arrayContaining([owner.organizationId, owner.userId, orderId, ruleIds]),
      );
      tx.$queryRaw
        .mockResolvedValueOnce([{ ...evidence, fullyReversed: false, hasPendingCase: true }])
        .mockResolvedValueOnce([{ ...owner, ruleId: reversedGrant.ruleId, points: 15 }]);
      await api('driver')
        .post(lookupPath)
        .query({ includeReservedPoints: 'true' })
        .send({ orderId })
        .expect(200, {
          ...expected,
          reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
          outstandingPoints: 15,
        });
      for (const rows of [
        [],
        [evidence, evidence],
        [{ ...evidence, organizationId: tenantB }],
        [{ ...evidence, userId: 'peer' }],
        [{ ...evidence, hasPendingCase: null }],
      ]) {
        tx.$queryRaw.mockResolvedValueOnce(rows);
        expect((await lookup()).body).toStrictEqual(expected);
      }
      tx.$queryRaw.mockClear();
      tx.rewardSourceEvaluation.findFirst.mockResolvedValueOnce({
        ...evaluation,
        ruleIds: [...ruleIds, ...ruleIds],
      });
      expect((await lookup()).body).toStrictEqual(expected);
      // An issuer subject can equal a platform user ID without proving ownership.
      tx.rewardSourceEvaluation.findFirst.mockResolvedValueOnce({
        ...evaluation,
        subjectUserId: 'no-id',
      });
      await api('no-id')
        .post(lookupPath)
        .send({ orderId })
        .expect(200, { ...expected, userId: 'no-id' });
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('discloses only verified settlement coverage before posting and only on opt-in', async () => {
      harness = await start(profile('rewards'));
      const { api, db, enqueue, run } = harness;
      const evidence = { ...reversedReservation, orderId, grossMinor: credit, reason: 'private' };
      db.$queryRaw
        .mockResolvedValueOnce([evidence])
        .mockResolvedValueOnce([evidence])
        .mockResolvedValueOnce([{ ...evidence, fullyReversed: false, hasPendingCase: true }])
        .mockResolvedValueOnce([{ ...reversedGrant, ruleIds: null }]);
      await api('driver')
        .post(reversalLookupPath)
        .send({ reversalId })
        .expect(200, {
          ...owner,
          grantId: null,
        });
      const lookup = () =>
        api('driver')
          .post(reversalLookupPath)
          .query({ includeUnposted: 'true' })
          .send({ reversalId })
          .expect(200);
      const result = await lookup();
      expect(result.headers['cache-control']).toBe('private, no-store');
      const expected = { ...owner, grantId: null, evaluation: 'EVALUATED' };
      expect(result.body).toStrictEqual({
        ...expected,
        reversal: { status: 'APPLIED', hasPendingCase: false },
      });
      expect((await lookup()).body).toStrictEqual({
        ...expected,
        reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
      });
      expect((await lookup()).body).toStrictEqual({
        ...owner,
        grantId,
        reversal: { status: 'APPLIED', hasPendingCase: false },
        grants: [{ grantId, points: 15, compensationPoints: -15 }],
      });
      expect(db.$queryRaw).toHaveBeenCalledTimes(4);
      expect(db.$queryRaw.mock.calls[1]?.[0].values).toEqual(
        expect.arrayContaining([owner.organizationId, owner.userId, reversalId]),
      );
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it('follows the exact pending reference through application without exposing sibling offsets', async () => {
      harness = await start(profile('rewards'));
      const { api, db, tx, enqueue, run } = harness;
      const open = { ...reversedGrant, caseStatus: 'OPEN', hasPendingCase: true };
      db.$queryRaw
        .mockResolvedValueOnce([open])
        .mockResolvedValueOnce([open])
        .mockResolvedValueOnce([{ ...open, caseStatus: 'PROPOSED', grossMinor: credit }])
        .mockResolvedValueOnce([reversedGrant]);
      const lookup = (query: { includePending?: string } = { includePending: 'true' }) =>
        api('driver').post(reversalLookupPath).query(query).send({ reversalId }).expect(200);
      expect((await lookup({})).body).toStrictEqual({
        ...owner,
        grantId: null,
      });
      for (const result of [await lookup(), await lookup()]) {
        expect(result.headers['cache-control']).toBe('private, no-store');
        expect(result.body).toStrictEqual({
          ...owner,
          grantId,
          reversal: { status: 'PENDING', hasPendingCase: true },
        });
      }
      expect((await lookup()).body).toStrictEqual({
        ...owner,
        grantId,
        reversal: { status: 'APPLIED', hasPendingCase: false },
        grants: [{ grantId, points: 15, compensationPoints: -15 }],
      });
      expect(db.$queryRaw).toHaveBeenCalledTimes(4);
      expect(db.$queryRaw.mock.calls[1]?.[0].values).toEqual(
        expect.arrayContaining([owner.organizationId, owner.userId, reversalId]),
      );
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      expect(tx.reward.create).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it('requires both opt-ins before showing an owned pending reservation', async () => {
      harness = await start(profile('rewards'));
      const { api, db } = harness;
      db.$queryRaw.mockResolvedValue([
        {
          ...reversedReservation,
          caseStatus: 'PROPOSED',
          fullyReversed: false,
          hasPendingCase: true,
        },
      ]);
      const lookup = (query: { includeUnposted?: string; includePending?: string }) =>
        api('driver').post(reversalLookupPath).query(query).send({ reversalId }).expect(200);
      for (const query of [{ includePending: 'true' }, { includeUnposted: 'true' }]) {
        expect((await lookup(query)).body).toStrictEqual({ ...owner, grantId: null });
      }
      expect(
        (await lookup({ includePending: 'true', includeUnposted: 'true' })).body,
      ).toStrictEqual({
        ...owner,
        grantId: null,
        evaluation: 'EVALUATED',
        reversal: { status: 'PENDING', hasPendingCase: true },
      });
    });

    it('hides rejected, foreign and inconsistent evidence even with both reversal opt-ins', async () => {
      harness = await start(profile('rewards'));
      const { api, db } = harness;
      const row = { ...reversedGrant, caseStatus: 'OPEN', hasPendingCase: true };
      for (const rows of [
        [{ ...row, caseStatus: 'REJECTED' }],
        [{ ...row, caseStatus: undefined }],
        [{ ...row, organizationId: tenantB }],
        [{ ...row, userId: 'USR_peer' }],
        [{ ...row, reversalId: 'SRV_' + '2'.repeat(26) }],
        [{ ...row, hasPendingCase: false }],
        [{ ...row, grantCount: 2 }],
        [
          { ...row, grantCount: 2 },
          {
            ...row,
            grantCount: 2,
            grantId: rewardId(1),
            ruleId: 'RWR_' + '1'.repeat(26),
            caseStatus: 'APPLIED',
          },
        ],
      ]) {
        db.$queryRaw.mockResolvedValueOnce(rows);
        const result = await api('driver')
          .post(reversalLookupPath)
          .query({ includeUnposted: 'true', includePending: 'true' })
          .send({ reversalId })
          .expect(200);
        expect(result.body).toStrictEqual({ ...owner, grantId: null });
      }
    });

    it('makes foreign, ambiguous and incomplete unposted evidence indistinguishable from a miss', async () => {
      harness = await start(profile('rewards'));
      const { api, db } = harness;
      const row = reversedReservation;
      for (const rows of [
        [],
        [row, row],
        [row, reversedGrant],
        [{ ...row, organizationId: tenantB }],
        [{ ...row, userId: 'USR_peer' }],
        [{ ...row, reversalId: 'SRV_' + '2'.repeat(26) }],
        [{ ...row, ruleIds: null }],
        [{ ...row, ruleIds: [] }],
        [{ ...row, ruleIds: ['invalid'] }],
        [{ ...row, ruleIds: [...row.ruleIds, ...row.ruleIds] }],
        [{ ...row, fullyReversed: null }],
        [{ ...row, hasPendingCase: null }],
        [{ ...row, grantId }],
        [{ ...row, grantCount: 1 }],
        [{ ...row, ruleId: reversedGrant.ruleId }],
        [{ ...row, points: 15 }],
        [{ ...row, compensationPoints: -15 }],
      ]) {
        db.$queryRaw.mockResolvedValueOnce(rows);
        const response = await api('driver')
          .post(reversalLookupPath)
          .query({ includeUnposted: 'true' })
          .send({ reversalId })
          .expect(200);
        expect(response.body).toStrictEqual({ ...owner, grantId: null });
      }
    });

    it('replays only the owned purchase link and posted points evidence in one read', async () => {
      harness = await start(profile('rewards'));
      const { api, db, enqueue, run } = harness;
      db.$queryRaw.mockResolvedValue([
        { ...reversedGrant, grantCount: 2, orderId, grossMinor: credit, reason: 'private' },
        {
          ...reversedGrant,
          grantCount: 2,
          grantId: rewardId(1),
          ruleId: 'RWR_' + '1'.repeat(26),
          compensationPoints: null,
        },
      ]);
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await api('driver')
          .post(reversalLookupPath)
          .send({ reversalId })
          .expect(200);
        expect(response.headers['cache-control']).toBe('private, no-store');
        expect(response.body).toStrictEqual({
          ...owner,
          grantId,
          reversal: { status: 'APPLIED', hasPendingCase: false },
          grants: [
            { grantId, points: 15, compensationPoints: -15 },
            { grantId: rewardId(1), points: 15, compensationPoints: null },
          ],
        });
      }
      expect(db.$queryRaw).toHaveBeenCalledTimes(2);
      expect(db.$queryRaw.mock.calls[0]?.[0].values).toEqual(
        expect.arrayContaining([owner.organizationId, owner.userId, reversalId]),
      );
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it('hides foreign, missing, mismatched and incomplete reversal evidence identically', async () => {
      harness = await start(profile('rewards'));
      const { api, db } = harness;
      for (const rows of [
        [],
        [{ ...reversedGrant, organizationId: tenantB }],
        [{ ...reversedGrant, userId: 'USR_peer' }],
        [{ ...reversedGrant, reversalId: 'SRV_' + '2'.repeat(26) }],
        [{ ...reversedGrant, grantCount: 2 }],
        Array(2).fill({ ...reversedGrant, grantCount: 2 }),
        [{ ...reversedGrant, compensationPoints: -16 }],
        [{ ...reversedGrant, compensationPoints: 1 }],
      ]) {
        db.$queryRaw.mockResolvedValueOnce(rows);
        const response = await api('driver')
          .post(reversalLookupPath)
          .send({ reversalId })
          .expect(200);
        expect(response.body).toStrictEqual({ ...owner, grantId: null });
      }
    });

    const unpostedPath = reversalsPath + '/unposted';
    const unpostedRow = {
      ...reversedReservation,
      sourceReference: orderId,
      evaluatedAt: at,
      grossMinor: credit,
      reason: 'private',
    };

    it('pages and replays private purchase refunds using an owner-bound evaluation key', async () => {
      harness = await start(profile('rewards'));
      const { api, db, tx, enqueue, run } = harness;
      const head = {
        ...unpostedRow,
        sourceReference: 'ORD_' + '2'.repeat(26),
        fullyReversed: false,
        hasPendingCase: true,
      };
      const read = () => api('driver').get(unpostedPath).query({ limit: 1 });
      tx.$queryRaw.mockResolvedValue([head, unpostedRow]);
      const first = await read().expect(200);
      expect(first.headers['cache-control']).toBe('private, no-store');
      const item = {
        evaluatedAt: at.toISOString(),
        evaluationRef: expect.stringMatching(/^[a-f0-9]{64}$/),
        grantId: null,
        evaluation: 'EVALUATED',
        reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
      };
      expect(first.body).toStrictEqual({
        ...owner,
        items: [item],
        nextCursor: expect.stringMatching(/^[A-Za-z0-9_-]{32}[a-f0-9]{64}$/),
      });
      await read().expect(200, first.body);
      const sql = tx.$queryRaw.mock.calls[0]?.[0];
      expect(sql.sql).toContain('ORDER BY e.evaluated_at DESC, e.source_reference DESC');
      expect(sql.values).toEqual(expect.arrayContaining([owner.organizationId, owner.userId]));
      expect(sql.values.at(-1)).toBe(2);
      const cursor: string = first.body.nextCursor;
      const decision = {
        ...frozenSource,
        sourceReference: head.sourceReference,
        evaluatedAt: at,
        ruleIds: head.ruleIds,
      };
      const ties = Array.from({ length: 64 }, (_, index) => ({
        ...decision,
        sourceReference: 'ORD_' + '3'.repeat(24) + String(99 - index),
      }));
      tx.rewardSourceEvaluation.findMany.mockResolvedValueOnce(ties).mockResolvedValue([decision]);
      tx.$queryRaw.mockResolvedValue([unpostedRow]);
      const tail = await read().query({ cursor }).expect(200);
      expect(tx.rewardSourceEvaluation.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          take: ties.length,
          orderBy: { sourceReference: 'desc' },
          where: {
            ...frozenSource,
            evaluatedAt: at,
            sourceReference: { lt: ties.at(-1)!.sourceReference },
          },
        }),
      );
      expect(tail.body).toStrictEqual({
        ...owner,
        items: [{ ...item, reversal: { status: 'APPLIED', hasPendingCase: false } }],
      });
      const evaluationRef: string = first.body.items[0].evaluationRef;
      expect(tail.body.items[0].evaluationRef).not.toBe(evaluationRef);
      expect(tx.$queryRaw.mock.calls[2]?.[0].values.slice(-3)).toEqual([
        at,
        head.sourceReference,
        2,
      ]);
      expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
      // A lookup key is not a paging cursor, even for the same owner.
      await read()
        .query({ cursor: cursor.slice(0, 32) + evaluationRef })
        .expect(400);
      await api('operator').get(unpostedPath).query({ cursor }).expect(400);
      tx.rewardSourceEvaluation.findMany.mockResolvedValue([
        { ...decision, organizationId: tenantB },
      ]);
      await read().query({ cursor }).expect(400);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(3);
      expect(enqueue).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    const postedPath = reversalsPath + '/posted';
    const postedRow = { ...unpostedRow, grants: [reversedGrant] };
    const pendingPath = reversalsPath + '/pending';
    const pendingRow = {
      ...unpostedRow,
      caseStatus: 'OPEN',
      fullyReversed: false,
      hasPendingCase: true,
    };

    it('pages pending purchases privately across pre-grant and posted cases without a case ID', async () => {
      harness = await start(profile('rewards'));
      const { api, tx, enqueue, run } = harness;
      const head = { ...pendingRow, sourceReference: 'ORD_' + '2'.repeat(26) };
      const tail = { ...pendingRow, grantId, caseStatus: 'PROPOSED', points: 15 };
      const read = () => api('driver').get(pendingPath).query({ limit: 1 });
      tx.$queryRaw.mockResolvedValue([head, tail]);
      const first = await read().expect(200);
      expect(first.headers['cache-control']).toBe('private, no-store');
      const reversal = { status: 'PENDING', hasPendingCase: true };
      expect(first.body).toStrictEqual({
        ...owner,
        items: [
          {
            evaluatedAt: at.toISOString(),
            evaluationRef: expect.stringMatching(/^[a-f0-9]{64}$/),
            grantId: null,
            evaluation: 'EVALUATED',
            reversal,
          },
        ],
        nextCursor: expect.stringMatching(/^[A-Za-z0-9_-]{32}[a-f0-9]{64}$/),
      });
      await read().expect(200, first.body);
      const cursor: string = first.body.nextCursor;
      tx.rewardSourceEvaluation.findMany.mockResolvedValue([
        {
          ...frozenSource,
          sourceReference: head.sourceReference,
          evaluatedAt: at,
          ruleIds: head.ruleIds,
        },
      ]);
      await api('driver').get(unpostedPath).query({ cursor }).expect(400);
      await api('driver').get(postedPath).query({ cursor }).expect(400);
      await api('operator').get(pendingPath).query({ cursor }).expect(400);
      tx.$queryRaw.mockResolvedValue([tail]);
      await read()
        .query({ cursor })
        .expect(200, { ...owner, items: [{ grantId, reversal }] });
      expect(tx.$queryRaw.mock.calls[2]?.[0].values.slice(-3)).toEqual([
        at,
        head.sourceReference,
        2,
      ]);
      expect(enqueue).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it('refuses inconsistent pending evidence even on the next purchase', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      for (const invalid of [
        { fullyReversed: true },
        { hasPendingCase: false },
        { grantId: reversalId },
      ]) {
        tx.$queryRaw.mockResolvedValueOnce([pendingRow, { ...pendingRow, ...invalid }]);
        await api('driver').get(pendingPath).query({ limit: 1 }).expect(403);
      }
    });

    it('pages posted purchases with all sibling grants, including a partial refund without offsets', async () => {
      harness = await start(profile('rewards'));
      const { api, db, tx, enqueue, run } = harness;
      const grants = [
        { grantId: rewardId(4), points: 6, compensationPoints: null },
        { grantId: rewardId(3), points: 5, compensationPoints: null },
      ];
      const head = {
        ...postedRow,
        sourceReference: 'ORD_' + '2'.repeat(26),
        fullyReversed: false,
        hasPendingCase: true,
        grants: grants.map((grant) => ({
          ...grant,
          reversalId,
          grossMinor: credit,
          reason: 'private',
        })),
      };
      const read = () => api('driver').get(postedPath).query({ limit: 1 });
      tx.$queryRaw.mockResolvedValue([head, postedRow]);
      const first = await read().expect(200);
      expect(first.headers['cache-control']).toBe('private, no-store');
      expect(first.body).toStrictEqual({
        ...owner,
        items: [
          {
            grantId: rewardId(4),
            grants,
            reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
          },
        ],
        nextCursor: expect.stringMatching(/^[A-Za-z0-9_-]{32}[a-f0-9]{64}$/),
      });
      await read().expect(200, first.body);
      const sql = tx.$queryRaw.mock.calls[0]?.[0];
      expect(sql.sql).toContain('ORDER BY e.evaluated_at DESC, e.source_reference DESC');
      expect(sql.values).toEqual(expect.arrayContaining([owner.organizationId, owner.userId]));
      expect(sql.values.at(-1)).toBe(2);
      const cursor: string = first.body.nextCursor;
      tx.rewardSourceEvaluation.findMany.mockResolvedValue([
        {
          ...frozenSource,
          sourceReference: head.sourceReference,
          evaluatedAt: at,
          ruleIds: head.ruleIds,
        },
      ]);
      await api('driver').get(unpostedPath).query({ cursor }).expect(400);
      await api('operator').get(postedPath).query({ cursor }).expect(400);
      tx.$queryRaw.mockResolvedValue([postedRow]);
      const tail = await read().query({ cursor }).expect(200);
      expect(tail.body).toStrictEqual({
        ...owner,
        items: [
          {
            grantId,
            grants: [{ grantId, points: 15, compensationPoints: -15 }],
            reversal: { status: 'APPLIED', hasPendingCase: false },
          },
        ],
      });
      expect(tx.$queryRaw.mock.calls[2]?.[0].values.slice(-3)).toEqual([
        at,
        head.sourceReference,
        2,
      ]);
      expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
      expect(enqueue).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it('rejects malformed or duplicate grant evidence even on the next posted purchase', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      for (const grants of [
        [],
        [reversedGrant, reversedGrant],
        [{ ...reversedGrant, grantId: reversalId }],
        [{ ...reversedGrant, points: 0 }],
        [{ ...reversedGrant, compensationPoints: 0 }],
        [{ ...reversedGrant, compensationPoints: -16 }],
      ]) {
        tx.$queryRaw.mockResolvedValueOnce([postedRow, { ...postedRow, grants }]);
        await api('driver').get(postedPath).query({ limit: 1 }).expect(403);
      }
    });

    it.each([
      [unpostedPath, unpostedRow],
      [postedPath, postedRow],
      [pendingPath, pendingRow],
    ] as const)(
      'denies mixed owner evidence including a foreign lookahead row on %s',
      async (path, row) => {
        harness = await start(profile('rewards'));
        const { api, tx } = harness;
        for (const rows of [
          [{ ...row, userId: 'USR_peer' }],
          [row, { ...row, organizationId: tenantB }],
          [{ ...row, fullyReversed: null }],
        ]) {
          tx.$queryRaw.mockResolvedValueOnce(rows);
          await api('driver').get(path).query({ limit: 1 }).expect(403);
        }
      },
    );

    it.each([unpostedPath, postedPath, pendingPath])(
      'requires an enabled, identified purchase reader and bounded discovery parameters on %s',
      async (path) => {
        harness = await start(profile('rewards'));
        const { api, app, tx, db } = harness;
        await request(app.getHttpServer()).get(path).expect(401);
        for (const actor of ['auditor', 'supplier', 'no-id']) {
          await api(actor).get(path).expect(403);
        }
        await api('driver').get(path).set('x-organization-id', tenantB).expect(403);
        for (const query of [
          { userId: owner.userId },
          { organizationId: tenantB },
          { orderId },
          { reversalId },
          { includeReservedPoints: 'true' },
          { cursor: orderId },
          { limit: '0' },
          { limit: '6' },
          { limit: '1.5' },
          { limit: ['1', '2'] },
        ]) {
          await api('driver').get(path).query(query).expect(400);
        }
        expect(db.$transaction).not.toHaveBeenCalled();
        tx.$queryRaw.mockResolvedValue([]);
        for (const actor of ['admin', 'unionAdmin', 'orgAdmin', 'manager', 'operator', 'driver']) {
          const page = await api(actor).get(path).expect(200);
          expect(page.body.items).toStrictEqual([]);
          expect(page.body).not.toHaveProperty('nextCursor');
        }
        expect(tx.$queryRaw.mock.calls[0]?.[0].values.at(-1)).toBe(6);
      },
    );

    it('enforces purchase roles, tenant and an exact private reversal body before lookup', async () => {
      harness = await start(profile('rewards'));
      const { api, app, db } = harness;
      const path = reversalLookupPath;
      const body = { reversalId };
      const optIn = { includeUnposted: 'true' };
      const withPending = { includePending: 'true' };
      await request(app.getHttpServer()).post(path).send(body).expect(401);
      await request(app.getHttpServer()).post(path).query(optIn).send(body).expect(401);
      await request(app.getHttpServer()).post(path).query(withPending).send(body).expect(401);
      for (const actor of ['auditor', 'supplier', 'no-id']) {
        await api(actor).post(path).send(body).expect(403);
        await api(actor).post(path).query(optIn).send(body).expect(403);
        await api(actor).post(path).query(withPending).send(body).expect(403);
      }
      await api('driver').post(path).set('x-organization-id', tenantB).send(body).expect(403);
      await api('driver')
        .post(path)
        .query(optIn)
        .set('x-organization-id', tenantB)
        .send(body)
        .expect(403);
      await api('driver')
        .post(path)
        .query(withPending)
        .set('x-organization-id', tenantB)
        .send(body)
        .expect(403);
      await api('driver').post(path).query(body).send(body).expect(400);
      for (const query of [
        { includeUnposted: 'false' },
        { includeUnposted: ['true', 'true'] },
        { includePending: 'false' },
        { includePending: ['true', 'true'] },
        { ...optIn, userId: 'USR_peer' },
      ]) {
        await api('driver').post(path).query(query).send(body).expect(400);
      }
      for (const invalid of [
        {},
        { reversalId: orderId },
        { reversalId: [reversalId] },
        { ...body, ...owner },
        { ...body, ...optIn },
        { ...body, ...withPending },
      ]) {
        await api('driver').post(path).send(invalid).expect(400);
      }
      expect(db.$queryRaw).not.toHaveBeenCalled();
      db.$queryRaw.mockResolvedValue([]);
      for (const actor of ['admin', 'unionAdmin', 'orgAdmin', 'manager', 'operator', 'driver']) {
        await api(actor).post(path).send(body).expect(200);
        await api(actor).post(path).query(optIn).send(body).expect(200);
        await api(actor).post(path).query(withPending).send(body).expect(200);
      }
    });

    describe('batch settlement reversal lookups', () => {
      const path = reversalsPath + '/lookups';
      const detailsPath = reversalsPath + '/details';
      const siblingId = 'SRV_' + '9'.repeat(26);
      const unpostedId = 'SRV_' + '4'.repeat(26);
      const proposedId = 'SRV_' + '2'.repeat(26);
      const tooMany = [1, 2, 3, 4, 5, 6].map((n) => 'SRV_' + String(n).repeat(26));
      const both = { includePending: 'true', includeUnposted: 'true' };
      const pending = { status: 'PENDING', hasPendingCase: true };
      const applied = { status: 'APPLIED', hasPendingCase: false };
      const posted = {
        grantId,
        reversal: applied,
        grants: [{ grantId, points: 15, compensationPoints: -15 }],
      };
      const unposted = { grantId: null, evaluation: 'EVALUATED', reversal: applied };
      const miss = { grantId: null };
      const proposed = {
        ...reversedReservation,
        reversalId: proposedId,
        caseStatus: 'PROPOSED',
        fullyReversed: false,
        hasPendingCase: true,
      };

      async function startReversalReader(): Promise<void> {
        harness = await start(profile('rewards'));
        // Distinguish any accidental reads outside the transaction from its client.
        const { db } = harness;
        db.$queryRaw = jest.fn();
      }

      function prepareReversalReads(...batches: object[][]): void {
        const { tx } = harness;
        tx.$queryRaw.mockClear();
        for (const rows of batches) tx.$queryRaw.mockResolvedValueOnce(rows);
      }

      function expectScopedReads(references: readonly string[]): void {
        const { db, tx } = harness;
        expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
          isolationLevel: 'RepeatableRead',
        });
        expect(tx.$queryRaw).toHaveBeenCalledTimes(references.length);
        references.forEach((id, index) => {
          expect(tx.$queryRaw.mock.calls[index]?.[0].values).toEqual(
            expect.arrayContaining([owner.organizationId, owner.userId, id]),
          );
        });
        expect(db.$queryRaw).not.toHaveBeenCalled();
      }

      function expectReadOnlyReplay(): void {
        const { db, tx, enqueue, run } = harness;
        expect(db.$transaction).toHaveBeenCalledTimes(4);
        expect(tx.reward.create).not.toHaveBeenCalled();
        expect(tx.ledgerEntry.create).not.toHaveBeenCalled();
        expect(tx.ledgerEntry.createMany).not.toHaveBeenCalled();
        expect(tx.idempotencyKey.create).not.toHaveBeenCalled();
        expect(tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
        expect(tx.idempotencyKey.deleteMany).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
      }

      it('recovers each settled case with all posted grants and exact offsets on a fresh read-only snapshot', async () => {
        await startReversalReader();
        const { api, tx } = harness;
        const primary = { ...pointsGrant, ruleId: reversedGrant.ruleId, points: 15 };
        const sibling = {
          ...pointsGrant,
          id: rewardId(1),
          ruleId: 'RWR_' + '1'.repeat(26),
          points: 4,
        };
        const grants = [primary, sibling];
        tx.reward.findFirst.mockResolvedValue(primary);
        tx.reward.findMany.mockResolvedValue(grants);
        tx.rewardBalance.findUnique.mockResolvedValue(storedBalance);
        tx.rewardSourceEvaluation.findFirst.mockResolvedValue({
          ...frozenSource,
          sourceReference: orderId,
          ruleIds: grants.map(({ ruleId }) => ruleId),
        });
        const reversalIds = [siblingId, proposedId, reversalId];
        for (const complete of [false, false, true, true]) {
          const rows = grants.map(({ id, ruleId, points }) => ({
            ...reversedGrant,
            grantId: id,
            ruleId,
            points,
            grantCount: grants.length,
            fullyReversed: complete,
            hasPendingCase: !complete,
            compensationPoints: complete ? -points : id === grantId ? -6 : null,
          }));
          prepareReversalReads(
            rows.map((row) => ({
              ...row,
              reversalId: siblingId,
              caseStatus: complete ? 'APPLIED' : 'OPEN',
            })),
            [proposed],
            rows,
            grants.map(({ ruleId, points }) => ({ ...owner, ruleId, points })),
          );
          const response = await api('driver')
            .post(detailsPath)
            .query(complete ? { includeReservedPoints: 'true' } : {})
            .send({ reversalIds })
            .expect('Cache-Control', 'private, no-store')
            .expect(200);
          const item = {
            grantId,
            detail: {
              ...owner,
              totalPoints: 3,
              grossPoints: 19,
              outstandingRuleCount: 0,
              ...(complete && {
                outstandingPoints: 0,
                reservationShortfallPoints: 0,
                reservationExcessPoints: 0,
              }),
              reversal: complete ? applied : { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
              grants: rows.map(({ grantId: id, points, compensationPoints }) => ({
                ...owner,
                id,
                points,
                compensationPoints,
                triggerEvent: pointsGrant.triggerEvent,
                grantedAt: at.toISOString(),
                matchesEvaluation: true,
                matchesReservationPoints: true,
                ...(complete && { reservedPoints: points }),
              })),
            },
          };
          expect(response.body).toStrictEqual({
            ...owner,
            items: [complete ? item : miss, miss, item],
          });
          expectScopedReads([...reversalIds, orderId]);
        }
        expectReadOnlyReplay();
        expect(tx.reward.findFirst).toHaveBeenCalledTimes(4);
        expect(tx.reward.findMany).toHaveBeenCalledTimes(4);
        expect(tx.rewardSourceEvaluation.findFirst).toHaveBeenCalledTimes(4);
        expect(tx.rewardBalance.findUnique).toHaveBeenCalledTimes(4);
      });

      it('keeps offsets in request order when separate purchases share a rule and arrive out of order', async () => {
        await startReversalReader();
        const { api, tx } = harness;
        const primary = { ...pointsGrant, ruleId: reversedGrant.ruleId, points: 15 };
        const other = { ...primary, id: rewardId(3), sourceReference: 'ORD_' + '3'.repeat(26) };
        tx.reward.findMany
          .mockResolvedValueOnce([other, primary])
          .mockResolvedValueOnce([primary])
          .mockResolvedValueOnce([other]);
        tx.rewardBalance.findUnique.mockResolvedValue(storedBalance);
        for (const { sourceReference, ruleId } of [primary, other]) {
          tx.rewardSourceEvaluation.findFirst.mockResolvedValueOnce({
            ...frozenSource,
            sourceReference,
            ruleIds: [ruleId],
          });
        }
        const rule = { ...owner, ruleId: primary.ruleId, points: primary.points };
        prepareReversalReads(
          [reversedGrant],
          [
            {
              ...reversedGrant,
              reversalId: siblingId,
              grantId: other.id,
              fullyReversed: false,
              compensationPoints: -6,
            },
          ],
          [rule],
          [rule],
        );
        const reversalIds = [reversalId, siblingId];
        const response = await api('driver').post(detailsPath).send({ reversalIds }).expect(200);
        expect(response.body.items).toMatchObject([
          {
            grantId,
            detail: {
              totalPoints: 3,
              reversal: applied,
              grants: [{ id: grantId, compensationPoints: -15 }],
            },
          },
          {
            grantId: other.id,
            detail: {
              totalPoints: 3,
              reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: false },
              grants: [{ id: other.id, compensationPoints: -6 }],
            },
          },
        ]);
        expectScopedReads([...reversalIds, orderId, other.sourceReference]);
        expect(tx.rewardBalance.findUnique).toHaveBeenCalledTimes(1);
        expect(tx.reward.findMany).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            where: {
              ...owner,
              triggerEvent: purchase.triggerEvent,
              id: { in: [grantId, other.id] },
            },
          }),
        );
      });

      it('withholds purchase and balance data for foreign, unverified and unposted cases', async () => {
        await startReversalReader();
        const { api, tx } = harness;
        const unknownId = 'SRV_' + '3'.repeat(26);
        prepareReversalReads(
          [{ ...reversedGrant, organizationId: tenantB }],
          [{ ...reversedGrant, reversalId: siblingId, userId: 'USR_peer' }],
          [{ ...reversedGrant, reversalId: proposedId, compensationPoints: -16 }],
          [{ ...reversedReservation, reversalId: unpostedId }],
          [],
        );
        const reversalIds = [reversalId, siblingId, proposedId, unpostedId, unknownId];
        const response = await api('driver')
          .post(detailsPath)
          .query({ includeReservedPoints: 'true' })
          .send({ reversalIds })
          .expect(200);
        expect(response.body).toStrictEqual({ ...owner, items: reversalIds.map(() => miss) });
        expectScopedReads(reversalIds);
        expect(tx.reward.findFirst).not.toHaveBeenCalled();
        expect(tx.reward.findMany).not.toHaveBeenCalled();
        expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      });

      it('withholds details on inconsistent frozen reservation evidence', async () => {
        await startReversalReader();
        const { api, tx } = harness;
        const primary = { ...pointsGrant, ruleId: reversedGrant.ruleId, points: 15 };
        tx.reward.findFirst.mockResolvedValue(primary);
        tx.reward.findMany.mockResolvedValue([primary]);
        tx.rewardBalance.findUnique.mockResolvedValue(storedBalance);
        tx.rewardSourceEvaluation.findFirst.mockResolvedValue({
          ...frozenSource,
          sourceReference: orderId,
          ruleIds: [primary.ruleId],
        });
        prepareReversalReads([reversedGrant], [{ ...owner, ruleId: primary.ruleId, points: 14 }]);
        const missing = await api('driver')
          .post(detailsPath)
          .send({ reversalIds: [reversalId] })
          .expect(200);
        expect(missing.body).toStrictEqual({ ...owner, items: [miss] });
        expectScopedReads([reversalId, orderId]);
      });

      it('recovers posted and unposted cases on a fresh snapshot without leaking sibling offsets or writing', async () => {
        await startReversalReader();
        const { api, tx } = harness;
        const reversalIds = [siblingId, proposedId, reversalId];
        const partial = {
          ...reversedGrant,
          fullyReversed: false,
          hasPendingCase: true,
          compensationPoints: -6,
        };
        const before = {
          rows: [
            { ...partial, reversalId: siblingId, caseStatus: 'OPEN', grossMinor: credit },
            proposed,
            partial,
          ],
          items: [
            { grantId, reversal: pending },
            { ...unposted, reversal: pending },
            {
              grantId,
              reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
              grants: [{ grantId, points: 15, compensationPoints: -6 }],
            },
          ],
        };
        const after = {
          rows: [
            { ...reversedGrant, reversalId: siblingId },
            { ...reversedReservation, reversalId: proposedId },
            reversedGrant,
          ],
          items: [posted, unposted, posted],
        };
        for (const { rows, items } of [before, before, after, after]) {
          prepareReversalReads(...rows.map((row) => [row]));
          const response = await api('driver')
            .post(path)
            .query(both)
            .send({ reversalIds })
            .expect(200);
          expect(response.headers['cache-control']).toBe('private, no-store');
          expect(response.body).toStrictEqual({ ...owner, items });
          expectScopedReads(reversalIds);
        }
        expectReadOnlyReplay();
        expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      });

      it('requires each disclosure opt-in independently and both before showing an unposted pending case', async () => {
        harness = await start(profile('rewards'));
        const { api, tx } = harness;
        const reversalIds = [unpostedId, siblingId, reversalId, proposedId];
        const open = { grantId: rewardId(3), reversal: pending };
        for (const [query, items] of [
          [{}, [miss, miss, posted, miss]],
          [{ includePending: 'true' }, [miss, open, posted, miss]],
          [{ includeUnposted: 'true' }, [unposted, miss, posted, miss]],
          [both, [unposted, open, posted, { ...unposted, reversal: pending }]],
        ] as const) {
          tx.$queryRaw
            .mockResolvedValueOnce([{ ...reversedReservation, reversalId: unpostedId }])
            .mockResolvedValueOnce([
              {
                ...reversedGrant,
                grantId: open.grantId,
                reversalId: siblingId,
                caseStatus: 'OPEN',
                hasPendingCase: true,
              },
            ])
            .mockResolvedValueOnce([reversedGrant])
            .mockResolvedValueOnce([proposed]);
          const response = await api('driver')
            .post(path)
            .query(query)
            .send({ reversalIds })
            .expect(200);
          expect(response.body).toStrictEqual({ ...owner, items });
        }
      });

      it('keeps foreign tenants, peers, rejected, mismatched and absent references indistinguishable', async () => {
        harness = await start(profile('rewards'));
        const { api, tx } = harness;
        const missingId = 'SRV_' + '3'.repeat(26);
        const reversalIds = [proposedId, unpostedId, reversalId, siblingId, missingId];
        for (const last of [[], [reversedGrant]]) {
          tx.$queryRaw
            .mockResolvedValueOnce([{ ...proposed, organizationId: tenantB }])
            .mockResolvedValueOnce([
              { ...reversedGrant, reversalId: unpostedId, userId: 'USR_peer' },
            ])
            .mockResolvedValueOnce([reversedGrant])
            .mockResolvedValueOnce([
              { ...reversedGrant, reversalId: siblingId, caseStatus: 'REJECTED' },
            ])
            .mockResolvedValueOnce(last);
          const response = await api('driver')
            .post(path)
            .query(both)
            .send({ reversalIds })
            .expect(200);
          expect(response.body).toStrictEqual({
            ...owner,
            items: [miss, miss, posted, miss, miss],
          });
        }
      });

      it.each([path, detailsPath])(
        'fails the whole batch without exposing earlier results or the failing reference for %s',
        async (endpoint) => {
          harness = await start(profile('rewards'));
          const { api, tx } = harness;
          tx.$queryRaw
            .mockResolvedValueOnce([reversedGrant])
            .mockRejectedValueOnce(new Error('failed lookup ' + siblingId));
          const response = await api('driver')
            .post(endpoint)
            .send({ reversalIds: [reversalId, siblingId] })
            .expect(500);
          expect(response.body).not.toHaveProperty('items');
          expectNotDisclosed(response.body, [
            owner.userId,
            grantId,
            reversalId,
            siblingId,
            orderId,
          ]);
        },
      );

      it('enforces user identity, roles and bounds for direct service calls before storage', async () => {
        harness = await start(profile('rewards'));
        const service = harness.app.get(RewardService);
        const lookup = () => service.lookupPurchaseReversals([reversalId], true, true);
        const details = () => service.myPurchaseReversalDetails([reversalId]);
        for (const [context, code] of [
          [fixtureSystem, 'FORBIDDEN'],
          [{ ...fixtureReader, platformUserId: false }, 'FORBIDDEN'],
          [{ ...fixtureReader, roles: ['DRIVER', 'AUDITOR'] }, 'FORBIDDEN'],
          [{ ...fixtureReader, roles: ['SUPPLIER'] }, 'INSUFFICIENT_ROLE'],
        ] as const) {
          await expect(runWithContext(context, lookup)).rejects.toMatchObject({ code });
          await expect(runWithContext(context, details)).rejects.toMatchObject({ code });
        }
        for (const ids of [[], [reversalId, reversalId], [orderId], tooMany]) {
          await expect(
            runWithContext(fixtureReader, () => service.lookupPurchaseReversals(ids)),
          ).rejects.toMatchObject({
            code: 'VALIDATION_FAILED',
          });
          await expect(
            runWithContext(fixtureReader, () => service.myPurchaseReversalDetails(ids)),
          ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        }
        expect(harness.storage).not.toHaveBeenCalled();
      });

      it.each([path, detailsPath])(
        'checks personal access and rejects invalid batches and query flags before storage for %s',
        async (endpoint) => {
          const flags = endpoint === path ? both : { includeReservedPoints: 'true' };
          harness = await start(profile('rewards'));
          const { app, api, storage, tx } = harness;
          const body = { reversalIds: [reversalId] };
          await request(app.getHttpServer()).post(endpoint).query(flags).send(body).expect(401);
          for (const actor of ['auditor', 'supplier', 'no-id']) {
            await api(actor).post(endpoint).query(flags).send(body).expect(403);
          }
          await api('driver')
            .post(endpoint)
            .set('x-organization-id', tenantB)
            .send(body)
            .expect(403);
          for (const invalid of [
            {},
            { reversalIds: reversalId },
            { reversalIds: [] },
            { reversalIds: [reversalId, reversalId] },
            { reversalIds: [reversalId, orderId] },
            { reversalIds: tooMany },
            { ...body, ...owner },
            { ...body, ...both },
          ]) {
            await api('driver').post(endpoint).send(invalid).expect(400);
          }
          for (const query of [
            body,
            owner,
            { includePending: 'false' },
            { includeReservedPoints: 'false' },
            { includeReservedPoints: ['true', 'true'] },
            ...(endpoint === detailsPath
              ? [both, { includePending: 'true' }, { includeUnposted: 'true' }]
              : []),
            { includeUnposted: ['true', 'true'] },
          ]) {
            await api('driver').post(endpoint).query(query).send(body).expect(400);
          }
          expect(storage).not.toHaveBeenCalled();
          tx.$queryRaw.mockResolvedValue([]);
          for (const actor of [
            'admin',
            'unionAdmin',
            'orgAdmin',
            'manager',
            'operator',
            'driver',
          ]) {
            await api(actor).post(endpoint).query(flags).send(body).expect(200);
          }
        },
      );
    });

    it('replays five ordered reversal results in one read snapshot per request', async () => {
      harness = await start(profile('rewards'));
      const { api, db, tx, enqueue, run } = harness;
      const grants = [4, 1, 5, 3, 2].map((n) => ({
        ...pointsGrant,
        id: rewardId(n),
        sourceReference: 'ORD_' + String(n).repeat(26),
      }));
      const grantIds = grants.map(({ id }) => id);
      tx.reward.findMany.mockResolvedValue([...grants].reverse());
      tx.rewardSourceEvaluation.findMany.mockResolvedValue(
        grants.map(({ sourceReference, ruleId }) => ({
          ...frozenSource,
          sourceReference,
          ruleIds: [ruleId],
        })),
      );
      const items = [
        { grantId: rewardId(4), reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true } },
        { grantId: rewardId(1), reversal: { status: 'APPLIED', hasPendingCase: false } },
        { grantId: rewardId(5) },
        { grantId: rewardId(3), reversal: { status: 'REJECTED', hasPendingCase: false } },
        { grantId: rewardId(2), reversal: { status: 'PENDING', hasPendingCase: true } },
      ];
      for (const attempt of [1, 2]) {
        tx.$queryRaw.mockClear();
        for (const evidence of [
          [partial],
          [full],
          [pending, full],
          [{ ...pending, cases: ['REJECTED'] }],
          [pending],
        ]) {
          tx.$queryRaw.mockResolvedValueOnce(evidence);
        }
        const response = await api('driver').post(reversalsPath).send({ grantIds }).expect(200);
        expect(response.headers['cache-control']).toBe('private, no-store');
        expect(response.body).toStrictEqual({ ...owner, items });
        expect(db.$transaction).toHaveBeenCalledTimes(attempt);
        expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
          isolationLevel: 'RepeatableRead',
        });
        expect(tx.reward.findMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            where: { ...owner, triggerEvent: purchase.triggerEvent, id: { in: grantIds } },
          }),
        );
        expect(tx.rewardSourceEvaluation.findMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            where: {
              ...frozenSource,
              sourceReference: { in: grants.map((row) => row.sourceReference).reverse() },
            },
          }),
        );
        expect(tx.$queryRaw).toHaveBeenCalledTimes(grants.length);
        grants.forEach(({ id, sourceReference }, index) => {
          expect(tx.$queryRaw.mock.calls[index]?.[0].values).toEqual(
            expect.arrayContaining([owner.organizationId, owner.userId, sourceReference, id]),
          );
        });
      }
      expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('gives foreign, unknown and unfrozen IDs the same response without probing settlement', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const read = () =>
        api('driver')
          .post(reversalsPath)
          .send({ grantIds: [grantId] })
          .expect(200);
      const missing = { ...owner, items: [{ grantId }] };
      for (const rows of [
        [],
        [{ ...pointsGrant, organizationId: tenantB }],
        [{ ...pointsGrant, userId: 'peer' }],
      ]) {
        tx.reward.findMany.mockResolvedValueOnce(rows);
        expect((await read()).body).toStrictEqual(missing);
      }
      expect(tx.rewardSourceEvaluation.findMany).not.toHaveBeenCalled();
      tx.reward.findMany.mockResolvedValue([pointsGrant]);
      const evaluation = { ...frozenSource, sourceReference: orderId, ruleIds: [purchase.ruleId] };
      for (const mismatch of [
        { organizationId: tenantB },
        { subjectUserId: 'peer' },
        { origin: 'BACKFILL' },
        { outcome: 'NO_RULE' },
        { sourceReference: 'ORD_other' },
        { ruleIds: [purchase.ruleId, 'bad id'] },
      ]) {
        tx.rewardSourceEvaluation.findMany.mockResolvedValueOnce([{ ...evaluation, ...mismatch }]);
        expect((await read()).body).toStrictEqual(missing);
      }
      expect(tx.$queryRaw).not.toHaveBeenCalled();

      const sibling = { ...pointsGrant, id: rewardId(3), ruleId: 'legacy' };
      tx.reward.findMany.mockResolvedValue([pointsGrant, sibling]);
      tx.rewardSourceEvaluation.findMany.mockResolvedValue([evaluation]);
      tx.$queryRaw.mockResolvedValue([partial]);
      const mixed = await api('driver')
        .post(reversalsPath)
        .send({ grantIds: [sibling.id, grantId, rewardId(4)] })
        .expect(200);
      expect(mixed.body.items).toStrictEqual([
        { grantId: sibling.id },
        { grantId, reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true } },
        { grantId: rewardId(4) },
      ]);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('checks caller, role, tenant and distinct batch limits before opening a snapshot', async () => {
      harness = await start(profile('rewards'));
      const { app, api, db } = harness;
      const body = { grantIds: [grantId] };
      await request(app.getHttpServer()).post(reversalsPath).send(body).expect(401);
      for (const actor of ['auditor', 'supplier', 'no-id']) {
        await api(actor).post(reversalsPath).send(body).expect(403);
      }
      await api('driver')
        .post(reversalsPath)
        .set('x-organization-id', tenantB)
        .send(body)
        .expect(403);
      await api('driver').post(reversalsPath).query({ userId: 'peer' }).send(body).expect(400);
      for (const invalid of [
        {},
        { grantIds: [] },
        { grantIds: [grantId, grantId] },
        { grantIds: [grantId, orderId] },
        { grantIds: [1, 2, 3, 4, 5, 6].map(rewardId) },
        { ...body, organizationId: tenantB },
      ]) {
        await api('driver').post(reversalsPath).send(invalid).expect(400);
      }
      expect(db.$transaction).not.toHaveBeenCalled();
      for (const actor of ['admin', 'unionAdmin', 'orgAdmin', 'manager', 'operator', 'driver']) {
        await api(actor).post(reversalsPath).send(body).expect(200);
      }
    });

    it('shows only verified reversal status for the exact frozen buyer grant on order lookup', async () => {
      harness = await start(profile('rewards'));
      const { api, tx, enqueue } = harness;
      const lookup = () => api('driver').post(lookupPath).send({ orderId }).expect(200);
      tx.reward.findFirst.mockResolvedValue(pointsGrant);
      const evaluation = { ...frozenSource, sourceReference: orderId, ruleIds: [purchase.ruleId] };
      const found = { ...owner, grantId };
      for (const mismatch of [
        { subjectUserId: 'peer' },
        { organizationId: tenantB },
        { sourceReference: 'ORD_other' },
        { origin: 'BACKFILL' },
        { outcome: 'NO_RULE' },
        { ruleIds: [purchase.ruleId, 'bad id'] },
      ]) {
        tx.rewardSourceEvaluation.findFirst.mockResolvedValueOnce({ ...evaluation, ...mismatch });
        expect((await lookup()).body).toStrictEqual(found);
      }
      expect(tx.$queryRaw).not.toHaveBeenCalled();

      tx.rewardSourceEvaluation.findFirst.mockResolvedValue(evaluation);
      for (const rows of [[], [pending, full], [{ ...full, fullyReversed: false }]]) {
        tx.$queryRaw.mockResolvedValueOnce(rows);
        expect((await lookup()).body).toStrictEqual(found);
      }
      expect(tx.$queryRaw.mock.calls[0]?.[0].values).toEqual(
        expect.arrayContaining([owner.organizationId, owner.userId, orderId, grantId]),
      );
      for (const [row, status, hasPendingCase] of [
        [pending, 'PENDING', true],
        [full, 'APPLIED', false],
      ] as const) {
        tx.$queryRaw.mockResolvedValueOnce([row]).mockResolvedValueOnce([row]);
        const expected = { ...found, reversal: { status, hasPendingCase } };
        expect((await lookup()).body).toStrictEqual(expected);
        expect((await lookup()).body).toStrictEqual(expected);
      }
      expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('prefers an owned frozen grant over a newer legacy grant and falls back without reversal', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const lookup = () => api('driver').post(lookupPath).send({ orderId }).expect(200);
      const legacy = { ...pointsGrant, id: rewardId(3), ruleId: 'legacy' };
      tx.rewardSourceEvaluation.findFirst.mockResolvedValue({
        ...frozenSource,
        sourceReference: orderId,
        ruleIds: [purchase.ruleId, 'second', purchase.ruleId],
      });
      tx.reward.findFirst.mockResolvedValueOnce(legacy).mockResolvedValueOnce(null);
      expect((await lookup()).body).toStrictEqual({ ...owner, grantId: legacy.id });
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.reward.findFirst).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: {
            ...owner,
            triggerEvent: purchase.triggerEvent,
            sourceReference: orderId,
            ruleId: { in: [purchase.ruleId, 'second'] },
          },
          orderBy: [{ grantedAt: 'desc' }, { id: 'desc' }],
        }),
      );
      tx.reward.findFirst.mockResolvedValueOnce(legacy).mockResolvedValueOnce(pointsGrant);
      tx.$queryRaw.mockResolvedValueOnce([full]);
      expect((await lookup()).body).toStrictEqual({
        ...owner,
        grantId,
        reversal: { status: 'APPLIED', hasPendingCase: false },
      });
      expect(tx.$queryRaw.mock.calls[0]?.[0].values).toContain(grantId);
    });

    describe('batch purchase details', () => {
      const path = purchasePath + '/details';
      const sibling = { ...pointsGrant, id: rewardId(3), ruleId: 'RWR_sibling', points: 5 };
      const legacy = { ...pointsGrant, id: rewardId(4), ruleId: 'RWR_legacy' };
      const other = { ...purchase, id: rewardId(5), sourceReference: 'ORD_' + '2'.repeat(26) };
      const last = { ...other, id: rewardId(6), ruleId: sibling.ruleId };
      const grantIds = [sibling.id, other.id, legacy.id, grantId, last.id];
      const tooMany = [...grantIds, rewardId(7)];

      it('shares one balance and frozen evaluation per purchase but verifies each selected reversal independently', async () => {
        harness = await start(profile('rewards'));
        const { api, db, tx, queryRaw, enqueue } = harness;
        const read = async (includePoints: boolean) => {
          tx.reward.findMany
            .mockResolvedValueOnce([pointsGrant, sibling, legacy, other, last])
            .mockResolvedValueOnce([legacy, sibling, pointsGrant])
            .mockResolvedValueOnce([last, other]);
          tx.rewardBalance.findUnique.mockResolvedValueOnce(storedBalance);
          tx.rewardSourceEvaluation.findFirst
            .mockResolvedValueOnce({
              ...frozenSource,
              sourceReference: orderId,
              ruleIds: [purchase.ruleId, sibling.ruleId, 'RWR_unposted'],
            })
            .mockResolvedValueOnce(null);
          queryRaw
            .mockResolvedValueOnce([
              { ...owner, ruleId: purchase.ruleId, points: 4 },
              { ...owner, ruleId: sibling.ruleId, points: 5 },
              { ...owner, ruleId: 'RWR_unposted', points: 7 },
            ])
            .mockResolvedValueOnce([full])
            .mockResolvedValueOnce([]);
          const response = await api('driver')
            .post(path)
            .query(includePoints ? { includeReservedPoints: 'true' } : {})
            .send({ grantIds })
            .expect('Cache-Control', 'private, no-store')
            .expect(200);
          return response.body;
        };
        const base = { ...owner, triggerEvent: purchase.triggerEvent, grantedAt: at.toISOString() };
        const detail = {
          ...owner,
          totalPoints: 3,
          grossPoints: 11,
          outstandingRuleCount: 1,
          outstandingPoints: 7,
          reservationShortfallPoints: 1,
          reservationExcessPoints: 0,
          grants: [
            { ...base, id: legacy.id, points: 3, matchesEvaluation: false },
            {
              ...base,
              id: sibling.id,
              points: 5,
              matchesEvaluation: true,
              matchesReservationPoints: true,
              reservedPoints: 5,
            },
            {
              ...base,
              id: grantId,
              points: 3,
              matchesEvaluation: true,
              matchesReservationPoints: false,
              reservedPoints: 4,
            },
          ],
        };
        const unevaluated = {
          ...owner,
          totalPoints: 3,
          grossPoints: 6,
          grants: [last, other].map(({ id, points }) => ({ ...base, id, points })),
        };
        const batch = await read(true);
        expect(batch).toStrictEqual({
          ...owner,
          items: [
            {
              grantId: sibling.id,
              detail: { ...detail, reversal: { status: 'APPLIED', hasPendingCase: false } },
            },
            { grantId: other.id, detail: unevaluated },
            { grantId: legacy.id, detail },
            { grantId, detail },
            { grantId: last.id, detail: unevaluated },
          ],
        });
        expect(db.$transaction).toHaveBeenCalledTimes(1);
        expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
          isolationLevel: 'RepeatableRead',
        });
        expect(tx.reward.findMany).toHaveBeenNthCalledWith(1, {
          where: { ...owner, triggerEvent: purchase.triggerEvent, id: { in: grantIds } },
          select: {
            id: true,
            userId: true,
            organizationId: true,
            triggerEvent: true,
            sourceReference: true,
          },
        });
        expect(tx.reward.findMany).toHaveBeenCalledTimes(3);
        expect(tx.rewardBalance.findUnique).toHaveBeenCalledTimes(1);
        expect(tx.rewardSourceEvaluation.findFirst).toHaveBeenCalledTimes(2);
        expect(queryRaw).toHaveBeenCalledTimes(3);
        expect(queryRaw.mock.calls[0]?.[0].values).toEqual([
          owner.organizationId,
          owner.userId,
          purchase.triggerEvent,
          orderId,
        ]);
        expect(queryRaw.mock.calls[1]?.[0].values).toContain(sibling.id);
        expect(queryRaw.mock.calls[2]?.[0].values).toContain(grantId);
        expect(await read(true)).toStrictEqual(batch);
        const summary = await read(false);
        expectNotDisclosed(summary, [
          'reservedPoints',
          'outstandingPoints',
          'reservationShortfallPoints',
          'reservationExcessPoints',
          orderId,
          other.sourceReference,
          sibling.ruleId,
          String(credit),
          full.settlementId,
        ]);
        expect(enqueue).not.toHaveBeenCalled();
      });

      it('rejects the whole selection before balance or evidence reads for a missing or foreign grant', async () => {
        harness = await start(profile('rewards'));
        const { api, tx, queryRaw } = harness;
        for (const invalid of [
          [],
          [{ ...sibling, userId: 'peer' }],
          [{ ...sibling, organizationId: tenantB }],
          [{ ...sibling, triggerEvent: grant.triggerEvent }],
          [{ ...sibling, sourceReference: 'bad reference' }],
          [pointsGrant],
        ]) {
          tx.reward.findMany.mockResolvedValueOnce([pointsGrant, ...invalid]);
          const response = await api('driver')
            .post(path)
            .send({ grantIds: [grantId, sibling.id] })
            .expect(400);
          expect(response.body).toMatchObject({ code: 'VALIDATION_FAILED' });
          expectNotDisclosed(response.body, [
            owner.userId,
            orderId,
            grantId,
            sibling.id,
            'peer',
            tenantB,
          ]);
        }
        expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
        expect(tx.rewardSourceEvaluation.findFirst).not.toHaveBeenCalled();
        expect(queryRaw).not.toHaveBeenCalled();
      });

      it('discards the whole response if a selected sibling disappears or changes owner', async () => {
        harness = await start(profile('rewards'));
        const { api, tx } = harness;
        for (const rows of [[pointsGrant], [pointsGrant, { ...sibling, userId: 'peer' }]]) {
          tx.reward.findMany
            .mockResolvedValueOnce([pointsGrant, sibling])
            .mockResolvedValueOnce(rows);
          tx.rewardBalance.findUnique.mockResolvedValueOnce(storedBalance);
          const response = await api('driver')
            .post(path)
            .send({ grantIds: [grantId, sibling.id] })
            .expect(403);
          expect(response.body).not.toHaveProperty('items');
          expectNotDisclosed(response.body, [owner.userId, grantId, sibling.id, orderId]);
        }
      });

      it('applies the same owner roles and a strict bounded grant list before storage', async () => {
        harness = await start(profile('rewards'));
        const { app, api, db, tx } = harness;
        const body = { grantIds: [grantId] };
        await request(app.getHttpServer()).post(path).send(body).expect(401);
        for (const actor of ['auditor', 'supplier', 'no-id']) {
          await api(actor).post(path).send(body).expect(403);
        }
        await api('driver').post(path).set('x-organization-id', tenantB).send(body).expect(403);
        for (const query of [{ userId: 'peer' }, { grantId }, { includeReservedPoints: 'false' }]) {
          await api('driver').post(path).query(query).send(body).expect(400);
        }
        const invalid = [[], [grantId, grantId], [grantId, orderId], tooMany];
        for (const input of [
          {},
          { ...body, organizationId: tenantB },
          ...invalid.map((ids) => ({ grantIds: ids })),
        ]) {
          await api('driver').post(path).send(input).expect(400);
        }
        const service = app.get(RewardService);
        for (const context of [
          fixtureSystem,
          { ...fixtureReader, platformUserId: false },
          { ...fixtureReader, roles: ['DRIVER', 'AUDITOR'] },
        ]) {
          await expect(
            runWithContext(context, () => service.myPurchaseDetails(grantIds)),
          ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        }
        for (const ids of invalid) {
          await expect(
            runWithContext(fixtureReader, () => service.myPurchaseDetails(ids)),
          ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        }
        expect(db.$transaction).not.toHaveBeenCalled();
        for (const actor of ['admin', 'unionAdmin', 'orgAdmin', 'manager', 'operator', 'driver']) {
          const anchor = { ...pointsGrant, userId: 'USR_' + actor };
          tx.reward.findFirst.mockResolvedValueOnce(anchor);
          tx.reward.findMany.mockResolvedValueOnce([anchor]);
          tx.rewardBalance.findUnique.mockResolvedValueOnce({
            ...storedBalance,
            userId: anchor.userId,
          });
          const result = await api(actor).post(path).send(body).expect(200);
          expect(result.body).toMatchObject({ userId: anchor.userId, items: [{ grantId }] });
        }
      });
    });

    it('replays only verified settlement status and pending indication without changing points', async () => {
      harness = await start(profile('rewards'));
      const { api, tx, enqueue } = harness;
      tx.reward.findFirst.mockResolvedValue(pointsGrant);
      tx.reward.findMany.mockResolvedValue([pointsGrant]);
      tx.rewardBalance.findUnique.mockResolvedValue(storedBalance);
      tx.rewardSourceEvaluation.findFirst.mockResolvedValue({
        ...frozenSource,
        sourceReference: orderId,
        ruleIds: [purchase.ruleId],
      });
      const detail = {
        ...owner,
        totalPoints: 3,
        grossPoints: 3,
        outstandingRuleCount: 0,
        grants: [
          {
            ...owner,
            id: grantId,
            triggerEvent: purchase.triggerEvent,
            matchesEvaluation: true,
            points: 3,
            grantedAt: at.toISOString(),
          },
        ],
      };
      const read = async (rows: unknown[]): Promise<unknown> => {
        tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(rows);
        return (await api('driver').get(purchasePath).query({ grantId }).expect(200)).body;
      };
      for (const [row, status, hasPendingCase] of [
        [pending, 'PENDING', true],
        [{ ...pending, cases: ['REJECTED'] }, 'REJECTED', false],
        [partial, 'PARTIALLY_APPLIED', true],
        [full, 'APPLIED', false],
      ] as const) {
        const result = await read([row]);
        expect(result).toStrictEqual({ ...detail, reversal: { status, hasPendingCase } });
        expect(await read([row])).toStrictEqual(result);
      }
      for (const rows of [
        [],
        [partial, full],
        [{ ...partial, fullyReversed: true }],
        [{ ...full, fullyReversed: false }],
      ]) {
        expect(await read(rows)).toStrictEqual(detail);
      }
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('attributes each posted grant and counts unmatched rules in one repeatable purchase snapshot', async () => {
      harness = await start(profile('rewards'));
      const { api, db, tx, enqueue } = harness;
      const read = () => api('driver').get(purchasePath).query({ grantId }).expect(200);
      const second = { ...purchase, id: rewardId(3), ruleId: 'RWR_private', points: 5 };
      tx.$queryRaw.mockResolvedValue([]);
      tx.reward.findFirst.mockResolvedValue(purchase);
      tx.reward.findMany.mockResolvedValue([purchase]);
      tx.rewardBalance.findUnique.mockResolvedValue(storedBalance);
      tx.rewardSourceEvaluation.findFirst.mockResolvedValue({
        ...frozenSource,
        ruleIds: [purchase.ruleId, second.ruleId, purchase.ruleId],
      });
      const row = {
        ...owner,
        id: grantId,
        triggerEvent: purchase.triggerEvent,
        matchesEvaluation: true,
        points: 3,
        grantedAt: at.toISOString(),
      };
      const partial = (await read()).body;
      expect(partial).toEqual({
        ...owner,
        totalPoints: 3,
        grossPoints: 3,
        outstandingRuleCount: 1,
        grants: [row],
      });
      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
      expect(tx.rewardSourceEvaluation.findFirst).toHaveBeenCalledWith({
        where: frozenSource,
        select: expect.objectContaining({ ruleIds: true }),
      });
      expect(tx.reward.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.objectContaining({ ruleId: true }) }),
      );
      expect((await read()).body).toEqual(partial);

      tx.reward.findMany.mockResolvedValue([second, purchase]);
      tx.rewardBalance.findUnique.mockResolvedValue({ ...storedBalance, totalPoints: 8 });
      const complete = (await read()).body;
      expect(complete).toEqual({
        ...owner,
        totalPoints: 8,
        grossPoints: 8,
        outstandingRuleCount: 0,
        grants: [{ ...row, id: second.id, points: 5 }, row],
      });
      expect((await read()).body).toEqual(complete);
      tx.reward.findMany.mockResolvedValueOnce([{ ...second, ruleId: 'RWR_legacy' }, purchase]);
      expect((await read()).body).toEqual({
        ...complete,
        outstandingRuleCount: 1,
        grants: [{ ...row, id: second.id, points: 5, matchesEvaluation: false }, row],
      });
      tx.rewardSourceEvaluation.findFirst.mockResolvedValueOnce({
        ...frozenSource,
        ruleIds: ['RWR_unposted'],
      });
      expect((await read()).body).toEqual({
        ...complete,
        outstandingRuleCount: 1,
        grants: [
          { ...row, id: second.id, points: 5, matchesEvaluation: false },
          { ...row, matchesEvaluation: false },
        ],
      });
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('sums only unposted frozen rules on opt-in and never reports a partial reservation as exact', async () => {
      harness = await start(profile('rewards'));
      const { api, tx, enqueue } = harness;
      const read = () =>
        api('driver').get(purchasePath).query({ grantId, includeReservedPoints: 'true' });
      const clipped = { ...owner, ruleId: 'RWR_clipped', points: 5 };
      const pending = { ...owner, ruleId: 'RWR_pending', points: 15 };
      const posted = { ...owner, ruleId: purchase.ruleId, points: 7 };
      tx.reward.findFirst.mockResolvedValue(purchase);
      tx.reward.findMany.mockResolvedValue([purchase]);
      tx.rewardBalance.findUnique.mockResolvedValue(storedBalance);
      tx.rewardSourceEvaluation.findFirst.mockResolvedValue({
        ...frozenSource,
        ruleIds: [posted.ruleId, clipped.ruleId, pending.ruleId, clipped.ruleId],
      });
      tx.$queryRaw.mockResolvedValue([posted, clipped, pending]);
      const base = (await api('driver').get(purchasePath).query({ grantId }).expect(200)).body;
      expect(base).not.toHaveProperty('outstandingPoints');
      expect(base).toMatchObject({ grossPoints: 3, totalPoints: 3, outstandingRuleCount: 2 });
      const exact = (await read().expect(200)).body;
      expect(exact).toEqual({
        ...base,
        outstandingPoints: 20,
        reservationShortfallPoints: 4,
        reservationExcessPoints: 0,
        grants: [{ ...base.grants[0], matchesReservationPoints: false, reservedPoints: 7 }],
      });
      expect((await read().expect(200)).body).toEqual(exact);
      tx.$queryRaw.mockResolvedValueOnce([posted, clipped]);
      const partial = (await read().expect(200)).body;
      expect(partial).not.toHaveProperty('outstandingPoints');
      expect(partial).toMatchObject({ reservationShortfallPoints: 4, reservationExcessPoints: 0 });

      // Even if only an unrelated legacy grant opens this purchase, all frozen rules remain.
      tx.rewardSourceEvaluation.findFirst.mockResolvedValue({
        ...frozenSource,
        ruleIds: [clipped.ruleId, pending.ruleId],
      });
      tx.$queryRaw.mockResolvedValueOnce([clipped, pending]);
      const unmatched = (await read().expect(200)).body;
      expect(unmatched).not.toHaveProperty('reservationShortfallPoints');
      expect(unmatched).not.toHaveProperty('reservationExcessPoints');
      expect(unmatched).toMatchObject({
        grossPoints: 3,
        totalPoints: 3,
        outstandingRuleCount: 2,
        outstandingPoints: 20,
        grants: [{ matchesEvaluation: false }],
      });
      tx.$queryRaw.mockResolvedValueOnce([{ ...clipped, organizationId: tenantB }, pending]);
      await read().expect(403);
      tx.$queryRaw.mockResolvedValueOnce([clipped, { ...pending, userId: 'USR_peer' }]);
      await read().expect(403);
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('keeps offsetting five-point differences separate from missing rules and legacy grants', async () => {
      harness = await start(profile('rewards'));
      const { api, tx, enqueue } = harness;
      const above = { ...purchase, id: rewardId(3), ruleId: 'RWR_above', points: 12 };
      const legacy = { ...purchase, id: rewardId(4), ruleId: 'RWR_legacy', points: 2 };
      const pending = { ...owner, ruleId: 'RWR_pending', points: 9 };
      const short = { ...owner, ruleId: purchase.ruleId, points: 8 };
      const excess = { ...owner, ruleId: above.ruleId, points: 7 };
      tx.reward.findFirst.mockResolvedValue(purchase);
      tx.reward.findMany.mockResolvedValue([legacy, above, purchase]);
      tx.rewardBalance.findUnique.mockResolvedValue({ ...storedBalance, totalPoints: 28 });
      tx.rewardSourceEvaluation.findFirst.mockResolvedValue({
        ...frozenSource,
        ruleIds: [short.ruleId, pending.ruleId, excess.ruleId, short.ruleId],
      });
      tx.$queryRaw.mockResolvedValue([pending, short, excess]);
      const read = () =>
        api('driver')
          .get(purchasePath)
          .query({ grantId, includeReservedPoints: 'true' })
          .expect(200);
      const totals = { grossPoints: 17, totalPoints: 28, outstandingRuleCount: 1 };
      const base = (await api('driver').get(purchasePath).query({ grantId }).expect(200)).body;
      expect(base).toMatchObject(totals);
      expect(base).not.toHaveProperty('reservationShortfallPoints');
      expect(base).not.toHaveProperty('reservationExcessPoints');
      const exact = (await read()).body;
      expect(exact).toMatchObject({
        ...totals,
        reservationShortfallPoints: 5,
        reservationExcessPoints: 5,
        outstandingPoints: 9,
        grants: [
          { matchesEvaluation: false },
          { points: 12, reservedPoints: 7 },
          { points: 3, reservedPoints: 8 },
        ],
      });
      expect((await read()).body).toEqual(exact);
      for (const known of [short, excess]) {
        tx.$queryRaw.mockResolvedValueOnce([pending, known]);
        const incomplete = (await read()).body;
        expect(incomplete).toMatchObject({ ...totals, outstandingPoints: 9 });
        expect(incomplete).not.toHaveProperty('reservationShortfallPoints');
        expect(incomplete).not.toHaveProperty('reservationExcessPoints');
      }
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('compares clipped points per rule without changing posted totals or guessing legacy amounts', async () => {
      harness = await start(profile('rewards'));
      const { api, tx, enqueue } = harness;
      const read = () =>
        api('driver').get(purchasePath).query({ grantId, includeReservedPoints: 'true' });
      const clipped = { ...purchase, id: rewardId(3), ruleId: 'RWR_private', points: 5 };
      const reserved = { ...owner, ruleId: clipped.ruleId, points: 5 };
      tx.reward.findFirst.mockResolvedValue(purchase);
      tx.reward.findMany.mockResolvedValue([clipped, purchase]);
      tx.rewardBalance.findUnique.mockResolvedValue({ ...storedBalance, totalPoints: 28 });
      tx.rewardSourceEvaluation.findFirst.mockResolvedValue({
        ...frozenSource,
        ruleIds: [purchase.ruleId, clipped.ruleId],
      });
      const row = {
        ...owner,
        id: grantId,
        triggerEvent: purchase.triggerEvent,
        matchesEvaluation: true,
        points: 3,
        grantedAt: at.toISOString(),
      };
      const match = {
        ...row,
        id: clipped.id,
        points: 5,
        matchesReservationPoints: true,
        reservedPoints: 5,
      };
      const detail = {
        ...owner,
        totalPoints: 28,
        grossPoints: 8,
        outstandingRuleCount: 0,
        outstandingPoints: 0,
      };
      tx.$queryRaw.mockResolvedValueOnce([reserved]);
      expect((await read().expect(200)).body).toEqual({ ...detail, grants: [match, row] });
      expect(tx.$queryRaw.mock.calls[0]?.[0].values).toEqual([
        owner.organizationId,
        owner.userId,
        purchase.triggerEvent,
        purchase.sourceReference,
      ]);
      for (const points of [2, 3, 4]) {
        tx.$queryRaw.mockResolvedValueOnce([
          { ...owner, ruleId: purchase.ruleId, points },
          reserved,
        ]);
        expect((await read().expect(200)).body).toEqual({
          ...detail,
          reservationShortfallPoints: points === 4 ? 1 : 0,
          reservationExcessPoints: points === 2 ? 1 : 0,
          grants: [
            match,
            { ...row, matchesReservationPoints: points === 3, reservedPoints: points },
          ],
        });
      }
      tx.$queryRaw.mockResolvedValueOnce([reserved]);
      const legacy = await api('driver').get(purchasePath).query({ grantId }).expect(200);
      expect(legacy.body.grants[0]).toHaveProperty('matchesReservationPoints', true);
      expect(legacy.body.grants[0]).not.toHaveProperty('reservedPoints');
      for (const invalid of [
        [{ ...reserved, organizationId: tenantB }],
        [{ ...reserved, userId: 'USR_peer' }],
        [{ ...reserved, ruleId: 'RWR_outside' }],
        [{ ...reserved, points: 0 }],
        [{ ...reserved, points: 1.5 }],
        [{ ...reserved, points: 1_000_001 }],
        [reserved, reserved],
      ]) {
        tx.$queryRaw.mockResolvedValueOnce(invalid);
        await read().expect(403);
      }
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('omits the count unless the frozen evaluation belongs to this member and purchase', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const read = () => api('driver').get(purchasePath).query({ grantId }).expect(200);
      tx.reward.findFirst.mockResolvedValue(purchase);
      tx.reward.findMany.mockResolvedValue([purchase]);
      tx.rewardBalance.findUnique.mockResolvedValue(storedBalance);
      tx.rewardSourceEvaluation.findFirst.mockResolvedValueOnce(null);
      const absent = (await read()).body;
      expect(absent).not.toHaveProperty('outstandingRuleCount');
      expect(absent.grants[0]).not.toHaveProperty('matchesEvaluation');
      expect(absent.grossPoints).toBe(3);
      for (const change of [
        { organizationId: tenantB },
        { subjectUserId: 'USR_peer' },
        { subjectUserId: null },
        { triggerEvent: grant.triggerEvent },
        { sourceReference: orderId },
        { origin: 'BACKFILL' },
        { outcome: 'NO_RULE' },
        { ruleIds: [] },
        { ruleIds: [' '] },
        { ruleIds: [purchase.ruleId, ' '] },
      ]) {
        tx.rewardSourceEvaluation.findFirst.mockResolvedValueOnce({
          ...frozenSource,
          ruleIds: [purchase.ruleId, 'RWR_private'],
          ...change,
        });
        expect((await read()).body).toEqual(absent);
      }
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });

    it('reads all siblings independent of page limits and balance, without credit or order metadata', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const rows = Array.from({ length: 101 }, (_, index) => ({
        ...purchase,
        id: rewardId(101 - index),
      }));
      tx.reward.findFirst.mockResolvedValueOnce(purchase);
      tx.reward.findMany.mockResolvedValueOnce(rows);
      tx.rewardBalance.findUnique.mockResolvedValueOnce(storedBalance);
      const response = await api('driver').get(purchasePath).query({ grantId }).expect(200);
      const history = { ...owner, triggerEvent: purchase.triggerEvent };
      expect(tx.reward.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { ...history, id: grantId } }),
      );
      expect(tx.reward.findMany).toHaveBeenCalledWith({
        where: { ...history, sourceReference: purchase.sourceReference },
        orderBy: [{ grantedAt: 'desc' }, { id: 'desc' }],
        select: expect.any(Object),
      });
      expect(tx.rewardBalance.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { organizationId_userId: owner } }),
      );
      expect(response.body).toEqual({
        ...owner,
        totalPoints: 3,
        grossPoints: 303,
        grants: rows.map(({ id, points }) => ({
          ...history,
          id,
          points,
          grantedAt: at.toISOString(),
        })),
      });
    });

    it('keeps the driver balance unchanged when another member or tenant requests the grant', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      tx.rewardBalance.findUnique.mockResolvedValue({ ...storedBalance, levelId: null });
      tx.reward.findMany.mockResolvedValue([purchase]);
      const read = () => api('driver').get(root + '/me');
      const before = await read().expect(200);
      expect(before.body.balance.totalPoints).toBe(3);
      for (const [actor, organizationId, query] of [
        ['admin', tenantA, { grantId }],
        ['other', tenantB, { grantId }],
        ['admin', tenantA, { grantId, includeReservedPoints: 'true' }],
        ['other', tenantB, { grantId, includeReservedPoints: 'true' }],
      ] as const) {
        tx.reward.findFirst.mockResolvedValueOnce({ ...purchase, sourceReference: orderId });
        const denied = await api(actor).get(purchasePath).query(query).expect(400);
        expect(tx.reward.findFirst).toHaveBeenLastCalledWith(
          expect.objectContaining({
            where: {
              organizationId,
              userId: 'USR_' + actor,
              id: grantId,
              triggerEvent: purchase.triggerEvent,
            },
          }),
        );
        expectNotDisclosed(denied.body, [orderId, owner.userId, grantId]);
      }
      expect(tx.rewardBalance.findUnique).toHaveBeenCalledTimes(1);
      expect(tx.reward.findMany).toHaveBeenCalledTimes(1);
      expect(tx.rewardSourceEvaluation.findFirst).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect((await read().expect(200)).body.balance).toEqual(before.body.balance);
    });

    it('rejects unauthorized and malformed purchase reads before looking up grants', async () => {
      harness = await start(profile('rewards'));
      const { app, api, tx } = harness;
      await request(app.getHttpServer()).get(purchasePath).query({ grantId }).expect(401);
      await api('auditor').get(purchasePath).query({ grantId }).expect(403);
      await api('auditor')
        .get(purchasePath)
        .query({ grantId, includeReservedPoints: 'true' })
        .expect(403);
      await api('driver')
        .get(purchasePath)
        .set('x-organization-id', tenantB)
        .query({ grantId })
        .expect(403);
      for (const query of [
        {},
        { grantId: 'bad' },
        { grantId: [grantId, grantId] },
        { grantId, includeReservedPoints: '1' },
        { grantId, includeReservedPoints: ['true', 'true'] },
        { grantId, userId: owner.userId },
        { grantId, sourceReference: purchase.sourceReference },
      ]) {
        await api('driver').get(purchasePath).query(query).expect(400);
      }
      expect(tx.reward.findFirst).not.toHaveBeenCalled();
    });

    it('treats missing, non-purchase and foreign anchors alike and refuses mixed siblings', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const read = () => api('driver').get(purchasePath).query({ grantId });
      const invalid = [
        { ...purchase, userId: 'USR_peer' },
        { ...purchase, organizationId: tenantB },
        { ...purchase, triggerEvent: grant.triggerEvent },
      ];
      for (const anchor of [null, ...invalid, { ...purchase, id: rewardId(1) }]) {
        tx.reward.findFirst.mockResolvedValueOnce(anchor);
        await read().expect(400);
      }
      expect(tx.reward.findMany).not.toHaveBeenCalled();
      expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      tx.reward.findFirst.mockResolvedValue(purchase);
      tx.rewardBalance.findUnique.mockResolvedValue(storedBalance);
      for (const row of [...invalid, { ...purchase, sourceReference: 'ORD_other' }]) {
        tx.reward.findMany.mockResolvedValueOnce([purchase, { ...row, id: rewardId(1) }]);
        await read().expect(403);
      }
      for (const rows of [[], [purchase, purchase]]) {
        tx.reward.findMany.mockResolvedValueOnce(rows);
        await read().expect(403);
      }
      expect(tx.rewardSourceEvaluation.findFirst).not.toHaveBeenCalled();
    });

    it('keeps tied interleaved grants together, pages by order and clears back to all grants', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const triggerEvent = 'ORDER_COMPLETED';
      const unrelated = Array.from({ length: 100 }, (_, i) => ({
        ...grant,
        id: rewardId(103 - i),
      }));
      const purchases = [3, 2, 1].map((index) => ({
        ...grant,
        triggerEvent,
        id: rewardId(index),
        sourceReference: index === 2 ? 'ORD_other' : 'ORD_shared',
        ruleId: `RWR_${index}`,
        grantedAt: new Date(at.getTime() - 1),
      }));
      const rows = [...unrelated, ...purchases];
      const purchaseSummary = {
        ...owner,
        triggerEvent,
        grossPoints: 9,
        orderCount: 2,
        byRule: [
          { ruleGrantId: rewardId(2), grossPoints: 6, grantCount: 2 },
          { ruleGrantId: rewardId(1), grossPoints: 3, grantCount: 1 },
        ],
      };
      const totals = [
        { ...purchaseTotals[0], grossPoints: 9n, count: 2n },
        { ...purchaseTotals[1], grossPoints: 6n, count: 2n },
        purchaseTotals[2],
      ];
      const heads = purchases.slice(0, 2);
      tx.$queryRaw
        .mockResolvedValueOnce(heads)
        .mockResolvedValueOnce(totals)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(heads)
        .mockResolvedValueOnce(totals);
      const totalPoints = rows.length * grant.points;
      tx.rewardBalance.findUnique.mockResolvedValue({
        ...storedBalance,
        levelId: null,
        totalPoints,
      });
      tx.reward.findMany
        .mockResolvedValueOnce([purchases[0], purchases[2]])
        .mockResolvedValueOnce([purchases[1]])
        .mockResolvedValueOnce(rows.slice(0, 101));
      const read = () => api('driver').get(root + '/me');
      const first = await read().query({ triggerEvent, limit: 1 }).expect(200);
      expect(first.body.outstandingPurchases).toEqual([]);
      expect(tx.$queryRaw.mock.calls[1]?.[0].values).toEqual([
        owner.organizationId,
        owner.userId,
        triggerEvent,
      ]);
      expect(tx.$queryRaw.mock.calls[2]?.[0].values).toEqual([
        expect.any(String),
        owner.organizationId,
        owner.userId,
        triggerEvent,
        6,
      ]);
      expect(tx.reward.findMany).toHaveBeenLastCalledWith({
        where: { ...owner, triggerEvent, sourceReference: { in: ['ORD_shared'] } },
        orderBy: [{ grantedAt: 'desc' }, { id: 'desc' }],
      });
      expect(first.body).toMatchObject({
        balance: { ...owner, totalPoints },
        purchaseSummary,
        rewards: [
          { id: rewardId(3), triggerEvent },
          { id: rewardId(1), triggerEvent },
        ],
        nextCursor: rewardId(3),
      });
      const cursor = first.body.nextCursor;
      tx.reward.findFirst.mockResolvedValueOnce(purchases[0]);

      const tail = await read().query({ triggerEvent, limit: 1, cursor }).expect(200);
      expect(tx.reward.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { ...owner, triggerEvent, id: cursor } }),
      );
      expect(tail.body).not.toHaveProperty('outstandingPurchases');
      const sql = tx.$queryRaw.mock.calls[3]?.[0];
      expect(sql.values).toEqual([
        owner.organizationId,
        owner.userId,
        triggerEvent,
        purchases[0]?.grantedAt,
        cursor,
        3,
      ]);
      expect(sql.sql).toMatch(
        /DISTINCT ON \(source_reference\)[\s\S]*WHERE \("grantedAt", id\) <=/,
      );
      expect(tx.reward.findMany).toHaveBeenLastCalledWith({
        where: { ...owner, triggerEvent, sourceReference: { in: ['ORD_other'] } },
        orderBy: [{ grantedAt: 'desc' }, { id: 'desc' }],
      });
      expect(tail.body).toMatchObject({ balance: { totalPoints }, rewards: [{ id: rewardId(2) }] });
      expect(tail.body.purchaseSummary).toEqual(purchaseSummary);
      expect(tail.body).not.toHaveProperty('nextCursor');
      const all = await read().query({ limit: 100 }).expect(200);
      expect(all.body.rewards).toHaveLength(100);
      expect(all.body.nextCursor).toBe(rewardId(4));
      expect(all.body.balance.totalPoints).toBe(totalPoints);
      expect(all.body).not.toHaveProperty('purchaseSummary');
      expect(all.body).not.toHaveProperty('outstandingPurchases');
      expect(tx.$queryRaw).toHaveBeenCalledTimes(5);
      tx.reward.findFirst.mockResolvedValueOnce(purchases[2]);
      tx.$queryRaw.mockResolvedValueOnce([]);
      await read()
        .query({ triggerEvent, limit: 1, cursor: rewardId(1) })
        .expect(400);
      for (const other of [{ organizationId: tenantB }, { userId: 'USR_admin' }]) {
        tx.$queryRaw.mockResolvedValueOnce([purchases[0], { ...purchases[1], ...other }]);
        await read().query({ triggerEvent, limit: 1 }).expect(403);
      }
      expect(tx.reward.findMany).toHaveBeenCalledTimes(3);
    });

    it('scopes opt-in frozen totals to purchase history and withholds inconsistent snapshots', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const triggerEvent = purchase.triggerEvent;
      const read = () => api('driver').get(root + '/me');
      const includeReservedPoints = 'true';
      for (const invalid of [
        { includeReservedPoints },
        { triggerEvent, includeReservedPoints: 'false' },
        { triggerEvent, includeReservedPoints: ['true', 'true'] },
      ]) {
        await read().query(invalid).expect(400);
      }
      const query = { triggerEvent, includeReservedPoints, grantedFrom: '2026-01-15' };
      const summary = { ...owner, triggerEvent, orderCount: 6n, outstandingPoints: 72n };
      const snapshot = (rows: unknown[]) => {
        tx.$queryRaw
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce(rows);
        return read().query(query);
      };
      const page = await snapshot([{ ...summary, creditAmountMinor: 999n }]).expect(200);
      expect(page.body.outstandingSummary).toEqual({
        ...owner,
        triggerEvent,
        orderCount: 6,
        outstandingPoints: 72,
      });
      expect(page.body.purchaseSummary).toMatchObject({ grossPoints: 0, orderCount: 0 });
      expect(page.body).not.toHaveProperty('outstandingPurchases');
      const sql = tx.$queryRaw.mock.calls[2]?.[0];
      expect(sql.values).toEqual([
        1_000_000,
        expect.stringContaining('\u00a0'),
        owner.organizationId,
        owner.userId,
        triggerEvent,
      ]);
      expect(sql.sql).toContain('LEFT JOIN reward_purchase_reservation_detail');
      expect(sql.sql).not.toMatch(/LIMIT|granted_at/);
      const unknown = await snapshot([{ ...summary, outstandingPoints: null }]).expect(200);
      expect(unknown.body.outstandingSummary).toMatchObject({
        orderCount: 6,
        outstandingPoints: null,
      });
      const empty = await snapshot([]).expect(200);
      expect(empty.body.outstandingSummary).toMatchObject({ orderCount: 0, outstandingPoints: 0 });
      for (const invalid of [
        { organizationId: tenantB },
        { userId: 'USR_admin' },
        { triggerEvent: 'USAGE_RECORDED' },
        { orderCount: 0n },
        { outstandingPoints: 5n },
        { outstandingPoints: BigInt(Number.MAX_SAFE_INTEGER) + 1n },
      ]) {
        await snapshot([{ ...summary, ...invalid }]).expect(403);
      }
      await snapshot([summary, summary]).expect(403);
    });

    it.each([undefined, 'unposted', 'partial'] as const)(
      'continues outstanding decisions on an owned tie only within status %s',
      async (outstandingStatus) => {
        harness = await start(profile('rewards'));
        const { api, tx } = harness;
        const triggerEvent = purchase.triggerEvent;
        const rows = Array.from({ length: 7 }, (_, index) => ({
          ...owner,
          triggerEvent,
          outcome: 'EVALUATED',
          evaluatedAt: at,
          outstandingRuleCount: 1,
          matchedGrantId: outstandingStatus === 'partial' ? rewardId(index + 1) : null,
          sourceReference: orderId + (7 - index),
        }));
        if (outstandingStatus === 'partial')
          tx.rewardBalance.findUnique.mockResolvedValue({ ...storedBalance, levelId: null });
        const read = () =>
          api('driver')
            .get(root + '/me')
            .query(outstandingStatus ? { outstandingStatus } : {});
        tx.$queryRaw
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce(rows.slice(0, 6));
        const first = await read().query({ triggerEvent }).expect(200);
        const outstandingCursor: string = first.body.nextOutstandingCursor;
        expect(first.body).not.toHaveProperty('outstandingSummary');
        expect(outstandingCursor).toMatch(/^[A-Za-z0-9_-]{32}[a-f0-9]{64}$/);
        expect(first.body).not.toHaveProperty('nextCursor');
        expect(first.body.outstandingPurchases).toHaveLength(5);
        expect(JSON.stringify(first.body)).not.toContain(orderId);
        const decisions = rows.map((row) => ({
          ...row,
          subjectUserId: owner.userId,
          origin: 'EVENT',
          ruleIds: ['private'],
        }));
        tx.rewardSourceEvaluation.findMany.mockResolvedValueOnce(decisions);
        tx.$queryRaw
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce(rows.slice(5));
        const tail = await read().query({ triggerEvent, outstandingCursor }).expect(200);
        expect(tail.body.outstandingPurchases).toHaveLength(2);
        expect(tail.body).not.toHaveProperty('nextOutstandingCursor');
        const sql = tx.$queryRaw.mock.calls[5]?.[0];
        if (outstandingStatus) {
          const condition =
            outstandingStatus === 'partial' ? 'rules.anchor IS NOT NULL' : 'rules.anchor IS NULL';
          expect(sql.sql).toContain(condition);
          expect(sql.sql.indexOf(condition)).toBeLessThan(
            sql.sql.indexOf('ORDER BY e.evaluated_at'),
          );
        }
        expect(sql.sql).toContain('(e.evaluated_at, e.source_reference) <');
        expect(sql.values).toEqual([
          expect.any(String),
          owner.organizationId,
          owner.userId,
          triggerEvent,
          at,
          rows[4]?.sourceReference,
          6,
        ]);
        for (const status of [undefined, 'unposted', 'partial']) {
          if (status === outstandingStatus) continue;
          tx.rewardSourceEvaluation.findMany.mockResolvedValueOnce(decisions);
          await api('driver')
            .get(root + '/me')
            .query({
              triggerEvent,
              outstandingCursor,
              ...(status && { outstandingStatus: status }),
            })
            .expect(400);
        }
        for (const other of [{ organizationId: tenantB }, { subjectUserId: 'USR_admin' }]) {
          tx.rewardSourceEvaluation.findMany.mockResolvedValueOnce(
            decisions.map((row) => ({ ...row, ...other })),
          );
          await read().query({ triggerEvent, outstandingCursor }).expect(400);
        }
        for (const params of [
          {},
          { triggerEvent, cursor: rewardId(2) },
          { triggerEvent, grantedFrom: '2026-01-01' },
          { triggerEvent, ruleGrantId: rewardId(1) },
        ]) {
          await read()
            .query({ ...params, outstandingCursor })
            .expect(400);
        }
        await read()
          .query({ triggerEvent, outstandingCursor: 'a'.repeat(96) })
          .expect(400);
        expect(tx.$queryRaw).toHaveBeenCalledTimes(6);
      },
    );

    it('rejects invalid outstanding filters before reading grants', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const triggerEvent = purchase.triggerEvent;
      for (const params of [
        { outstandingStatus: 'partial' },
        { triggerEvent, outstandingStatus: 'unknown' },
        { triggerEvent, outstandingStatus: ['partial', 'unposted'] },
        { triggerEvent, outstandingStatus: 'partial', discrepancy: 'points' },
        { triggerEvent, outstandingStatus: 'partial', grantedThrough: '2026-01-02' },
        { triggerEvent, outstandingStatus: 'unposted', cursor: rewardId(2) },
      ])
        await api('driver')
          .get(root + '/me')
          .query(params)
          .expect(400);
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });

    it('rechecks the same owned decision until a grant posts without awarding points', async () => {
      harness = await start(profile('rewards'));
      const { api, tx, enqueue } = harness;
      const triggerEvent = purchase.triggerEvent;
      const evaluatedAt = at.toISOString();
      const pending = {
        ...owner,
        triggerEvent,
        outcome: 'EVALUATED',
        evaluatedAt: at,
        outstandingRuleCount: 1,
        matchedGrantId: null,
        sourceReference: orderId,
      };
      tx.$queryRaw
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([pending]);
      const page = await api('driver')
        .get(root + '/me')
        .query({ triggerEvent })
        .expect(200);
      const evaluationRef: string = page.body.outstandingPurchases[0].evaluationRef;
      const input = { evaluatedAt, evaluationRef };
      const read = () =>
        api('driver')
          .post(lookupPath)
          .query({ includeReservedPoints: 'true' })
          .send(input)
          .expect(200);
      const decision = {
        organizationId: owner.organizationId,
        subjectUserId: owner.userId,
        triggerEvent,
        sourceReference: orderId,
        origin: 'EVENT',
        outcome: 'EVALUATED',
        evaluatedAt: at,
        ruleIds: ['private', 'second'],
      };
      const missing = { ...owner, grantId: null };
      for (const invalid of [
        { organizationId: tenantB },
        { subjectUserId: 'USR_admin' },
        { origin: 'BACKFILL' },
        { outcome: 'NO_RULE' },
      ]) {
        tx.rewardSourceEvaluation.findMany.mockResolvedValueOnce([{ ...decision, ...invalid }]);
        expect((await read()).body).toEqual(missing);
      }
      tx.rewardSourceEvaluation.findMany.mockResolvedValue([
        { ...decision, sourceReference: 'ORD_other' },
        decision,
      ]);
      await api('driver')
        .post(lookupPath)
        .send({ ...input, orderId })
        .expect(400);
      await api('driver')
        .post(lookupPath)
        .send({ ...input, evaluationRef: '0'.repeat(64) })
        .expect(200, missing);
      expect(tx.reward.findFirst).not.toHaveBeenCalled();
      for (let attempt = 0; attempt < 2; attempt++) {
        tx.$queryRaw.mockResolvedValueOnce([
          { ...owner, ruleId: 'private', points: 15 },
          { ...owner, ruleId: 'second', points: 5 },
        ]);
        expect((await read()).body).toEqual({
          ...missing,
          evaluation: 'EVALUATED',
          outstandingRuleCount: 2,
          outstandingPoints: 20,
        });
      }
      expect(tx.rewardSourceEvaluation.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: {
            organizationId: owner.organizationId,
            subjectUserId: owner.userId,
            triggerEvent,
            origin: 'EVENT',
            outcome: 'EVALUATED',
            evaluatedAt: at,
          },
        }),
      );
      tx.reward.findFirst.mockResolvedValueOnce({ ...purchase, sourceReference: orderId });
      expect((await read()).body).toEqual({ ...owner, grantId });
      expect(tx.reward.findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: {
            ...owner,
            triggerEvent,
            sourceReference: orderId,
            ruleId: { in: ['private', 'second'] },
          },
        }),
      );
      tx.reward.findFirst.mockResolvedValue({ ...pointsGrant, ruleId: 'private' });
      tx.$queryRaw.mockResolvedValueOnce([partial]).mockResolvedValueOnce([full]);
      expect((await read()).body).toStrictEqual({
        ...owner,
        grantId,
        reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
      });
      expect((await read()).body).toStrictEqual({
        ...owner,
        grantId,
        reversal: { status: 'APPLIED', hasPendingCase: false },
      });
      expect(tx.rewardSourceEvaluation.findFirst).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('returns zero for no purchases and rejects mismatched aggregate groups before disclosure', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const triggerEvent = 'ORDER_COMPLETED';
      const read = () =>
        api('driver')
          .get(root + '/me')
          .query({ triggerEvent });
      tx.rewardBalance.findUnique.mockResolvedValue(null);
      tx.reward.findMany.mockResolvedValue([]);
      const pending = {
        ...owner,
        triggerEvent,
        outcome: 'EVALUATED',
        evaluatedAt: at,
        outstandingRuleCount: 2,
        matchedGrantId: null,
        sourceReference: orderId,
      };
      tx.$queryRaw
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([pending]);
      const empty = await read().expect(200);
      expect(empty.body.balance).toBeNull();
      expect(empty.body.outstandingPurchases).toEqual([
        {
          ...owner,
          triggerEvent,
          outcome: 'EVALUATED',
          outstandingRuleCount: 2,
          matchedGrantId: null,
          evaluatedAt: at.toISOString(),
          evaluationRef: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      ]);
      for (const invalid of [
        { organizationId: tenantB },
        { userId: 'USR_admin' },
        { outcome: 'NO_RULE' },
        { outstandingRuleCount: 0 },
        { matchedGrantId: rewardId(1) },
      ]) {
        tx.$queryRaw
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([pending, { ...pending, ...invalid }]);
        await read().expect(403);
      }
      expect(empty.body.purchaseSummary).toEqual({
        ...owner,
        triggerEvent,
        grossPoints: 0,
        orderCount: 0,
        byRule: [],
      });
      const summary = { ...owner, triggerEvent, grossPoints: 87123n, count: 1n, isTotal: true };
      const rule = { ...summary, isTotal: false, ruleGrantId: rewardId(1) };
      const unsafe = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
      for (const groups of [
        [{ ...summary, organizationId: tenantB }, rule],
        [{ ...summary, userId: 'USR_admin' }, rule],
        [{ ...summary, triggerEvent: grant.triggerEvent }, rule],
        [summary, { ...rule, organizationId: tenantB }],
        [summary, { ...rule, userId: 'USR_admin' }],
        [summary, { ...rule, triggerEvent: grant.triggerEvent }],
        [summary, summary],
        [summary],
        [summary, { ...rule, grossPoints: 87122n }],
        [summary, { ...rule, count: 2n }],
        [summary, { ...rule, count: 0n }],
        [
          { ...summary, grossPoints: unsafe },
          { ...rule, grossPoints: unsafe },
        ],
      ]) {
        tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(groups);
        const response = await read().expect(403);
        expectNotDisclosed(response.body, [tenantB, 'USR_admin', '87123', grant.triggerEvent]);
      }
    });

    it('scopes both purchase queries and page rows to the owned grant rule before pagination', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const triggerEvent = 'ORDER_COMPLETED';
      const ruleGrantId = rewardId(1);
      const anchor = { ...grant, triggerEvent, id: ruleGrantId };
      const row = { ...anchor, id: rewardId(2), sourceReference: 'ORD_other' };
      const query = { triggerEvent, ruleGrantId, limit: 1 };
      const read = () =>
        api('driver')
          .get(root + '/me')
          .query(query);
      tx.reward.findFirst.mockResolvedValue(anchor);
      tx.rewardBalance.findUnique.mockResolvedValue({ ...storedBalance, levelId: null });
      tx.reward.findMany.mockResolvedValueOnce([row]);
      tx.$queryRaw.mockResolvedValueOnce([row, anchor]).mockResolvedValueOnce([
        { ...purchaseTotals[0], count: 2n },
        { ...purchaseTotals[1], ruleId: anchor.ruleId, count: 2n, grossPoints: 6n },
      ]);
      const page = await read().expect(200);
      expect(page.body).toMatchObject({
        purchaseSummary: {
          grossPoints: 6,
          orderCount: 2,
          byRule: [{ ruleGrantId, grossPoints: 6, grantCount: 2 }],
        },
        rewards: [{ id: row.id }],
        nextCursor: row.id,
      });
      expectNotDisclosed(page.body.purchaseSummary, [anchor.ruleId, row.sourceReference]);
      expect(tx.reward.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { ...owner, triggerEvent, id: ruleGrantId },
        }),
      );
      expect(tx.reward.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            ...owner,
            triggerEvent,
            ruleId: anchor.ruleId,
            sourceReference: { in: [row.sourceReference] },
          },
        }),
      );
      expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
      for (const [sql] of tx.$queryRaw.mock.calls) {
        expect(sql.sql).toContain('AND rule_id = ?');
        expect(sql.values.slice(0, 4)).toEqual([
          owner.organizationId,
          owner.userId,
          triggerEvent,
          anchor.ruleId,
        ]);
      }
      const wrong = { ...row, ruleId: 'RUL_other' };
      tx.reward.findFirst.mockResolvedValueOnce(anchor).mockResolvedValueOnce(wrong);
      await read().query({ cursor: row.id }).expect(400);
      tx.$queryRaw.mockResolvedValueOnce([row]);
      tx.reward.findMany.mockResolvedValueOnce([row, wrong]);
      await read().expect(403);
      tx.$queryRaw.mockResolvedValueOnce([wrong]);
      await read().expect(403);
    });

    it('rejects foreign, missing or non-purchase rule anchors before reading history', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const ruleGrantId = rewardId(1);
      const triggerEvent = 'ORDER_COMPLETED';
      const read = () => api('driver').get(root + '/me');
      await read().query({ ruleGrantId }).expect(400);
      await read().query({ triggerEvent, ruleGrantId: 'invalid' }).expect(400);
      expect(tx.reward.findFirst).not.toHaveBeenCalled();
      const anchor = { ...grant, triggerEvent, id: ruleGrantId };
      for (const row of [
        null,
        { ...anchor, organizationId: tenantB },
        { ...anchor, userId: 'USR_admin' },
        { ...anchor, triggerEvent: grant.triggerEvent },
        { ...anchor, id: rewardId(2) },
      ]) {
        tx.reward.findFirst.mockResolvedValueOnce(row);
        const response = await read().query({ triggerEvent, ruleGrantId }).expect(400);
        expectNotDisclosed(response.body, [
          tenantB,
          'USR_admin',
          grant.ruleId,
          grant.sourceReference,
        ]);
      }
      expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.reward.findMany).not.toHaveBeenCalled();
    });

    const discrepancyCases = [
      ['points', '<>'],
      ['shortfall', '<'],
      ['excess', '>'],
      ['evaluation', ''],
    ];
    it.each(discrepancyCases)(
      'checks owned %s discrepancies for heads and totals',
      async (discrepancy, operator) => {
        harness = await start(profile('rewards'));
        const { api, tx } = harness;
        const read = () => api('driver').get(root + '/me');
        const triggerEvent = 'ORDER_COMPLETED';
        const query = { triggerEvent, discrepancy, limit: 1 };
        await read().query({ discrepancy }).expect(400);
        await read()
          .query({ ...query, discrepancy: 'unknown' })
          .expect(400);
        await read()
          .query({ ...query, discrepancy: [discrepancy, 'points'] })
          .expect(400);
        await read()
          .query({ ...query, outstandingCursor: 'a'.repeat(96) })
          .expect(400);
        expect(tx.$queryRaw).not.toHaveBeenCalled();

        const head = { ...grant, id: rewardId(2), triggerEvent, sourceReference: 'ORD_private' };
        const sibling = { ...head, id: rewardId(1), ruleId: 'RUL_other' };
        tx.rewardBalance.findUnique.mockResolvedValue({
          ...storedBalance,
          levelId: null,
          totalPoints: 99,
        });
        tx.$queryRaw.mockResolvedValueOnce([head]).mockResolvedValueOnce(purchaseTotals);
        tx.reward.findMany.mockResolvedValueOnce([head, sibling]);
        const { body } = await read().query(query).expect(200);
        expect(body).toMatchObject({
          balance: { totalPoints: 99 },
          purchaseSummary: { grossPoints: 6, orderCount: 1 },
          rewards: [{ id: head.id }, { id: sibling.id }],
        });
        expect(body).not.toHaveProperty('outstandingPurchases');
        expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
        for (const [sql] of tx.$queryRaw.mock.calls) {
          expect(sql.values.slice(0, 3)).toEqual([
            owner.organizationId,
            owner.userId,
            triggerEvent,
          ]);
          expect(sql.sql).toContain(
            'e.organization_id = reward.organization_id AND e.subject_user_id = reward.user_id',
          );
          expect(sql.sql).toContain('e.source_reference = reward.source_reference');
          expect(sql.sql).toContain("e.origin = 'EVENT' AND e.outcome = 'EVALUATED'");
          expect(sql.sql).toContain('cardinality(e.rule_ids) > 0');
          expect(sql.sql).toContain('f.rule_id IS NULL');
          expect(sql.sql).toContain('posted.organization_id = e.organization_id');
          expect(sql.sql).toContain('posted.user_id = e.subject_user_id');
          if (operator) {
            expect(sql.sql).toContain('d.organization_id = e.organization_id');
            expect(sql.sql).toContain('d.source_reference = e.source_reference');
            expect(sql.sql).toContain('d.rule_id = ANY(e.rule_ids)');
            expect(sql.sql).toContain('posted.rule_id = d.rule_id');
            expect(sql.sql).toContain('d.points > 0 AND posted.points > 0');
            expect(sql.sql).toContain(`posted.points ${operator} d.points`);
          } else {
            expect(sql.sql).toContain('posted.rule_id <> ALL(e.rule_ids)');
            expect(sql.sql).not.toContain('reward_purchase_reservation_detail');
          }
        }
        tx.reward.findFirst.mockResolvedValueOnce(head);
        tx.$queryRaw.mockResolvedValueOnce([]);
        await read()
          .query({ ...query, cursor: head.id })
          .expect(400);
        expect(tx.reward.findMany).toHaveBeenCalledTimes(1);
      },
    );

    it('applies Tehran grant days to the cursor, lookahead and totals, independent of balance', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const triggerEvent = 'ORDER_COMPLETED';
      const cursor = rewardId(2);
      const query = {
        triggerEvent,
        grantedFrom: '2026-01-01',
        grantedThrough: '2026-01-01',
        cursor,
        limit: 1,
      };
      const gte = new Date('2025-12-31T20:30:00Z');
      const lt = new Date('2026-01-01T20:30:00Z');
      const history = { ...owner, triggerEvent, grantedAt: { gte, lt } };
      const anchor = { ...grant, triggerEvent, id: cursor, grantedAt: new Date(lt.getTime() - 1) };
      const read = () =>
        api('driver')
          .get(root + '/me')
          .query(query);
      for (const grantedAt of [new Date(gte.getTime() - 1), lt]) {
        tx.reward.findFirst.mockResolvedValueOnce({ ...anchor, grantedAt });
        await read().expect(400);
      }
      expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      tx.reward.findFirst.mockResolvedValue(anchor);
      tx.rewardBalance.findUnique.mockResolvedValue({
        ...storedBalance,
        levelId: null,
        totalPoints: 99,
      });
      const first = { ...anchor, id: rewardId(1), sourceReference: 'ORD_other', grantedAt: gte };
      tx.$queryRaw.mockResolvedValueOnce([anchor, first]).mockResolvedValueOnce(purchaseTotals);
      tx.reward.findMany.mockResolvedValueOnce([first]);
      const result = await read().expect(200);
      expect(result.body).toMatchObject({
        balance: { totalPoints: 99 },
        purchaseSummary: { grossPoints: 6, orderCount: 1 },
        rewards: [{ grantedAt: gte.toISOString() }],
      });
      expect(tx.reward.findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { ...history, id: cursor } }),
      );
      expect(tx.reward.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { ...history, sourceReference: { in: [first.sourceReference] } },
        }),
      );
      const sql = tx.$queryRaw.mock.calls.at(-1)?.[0];
      expect(sql.values).toEqual([owner.organizationId, owner.userId, triggerEvent, gte, lt]);
      expect(sql.sql).toMatch(/AND granted_at >= \?\s+AND granted_at < \?/);
      tx.$queryRaw.mockResolvedValueOnce([anchor, first]);
      tx.reward.findMany.mockResolvedValueOnce([first, { ...anchor, grantedAt: lt }]);
      await read().expect(403);
    });

    it('handles open bounds at the skipped Tehran midnight in March 2021', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      tx.rewardBalance.findUnique.mockResolvedValue(null);
      tx.reward.findMany.mockResolvedValue([]);
      tx.$queryRaw.mockResolvedValue([]);
      const triggerEvent = 'ORDER_COMPLETED';
      for (const [field, key, instant] of [
        ['grantedFrom', 'gte', '2021-03-21T20:30:00Z'],
        ['grantedThrough', 'lt', '2021-03-22T19:30:00Z'],
      ] as const) {
        await api('driver')
          .get(root + '/me')
          .query({ triggerEvent, [field]: '2021-03-22' })
          .expect(200);
        expect(tx.reward.findMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            where: {
              ...owner,
              triggerEvent,
              sourceReference: { in: [] },
              grantedAt: { [key]: new Date(instant) },
            },
          }),
        );
        expect(tx.$queryRaw.mock.calls.at(-1)?.[0].values).toEqual([
          owner.organizationId,
          owner.userId,
          triggerEvent,
          new Date(instant),
        ]);
      }
    });

    it('rejects malformed, reversed and non-purchase grant dates before reading history', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const triggerEvent = 'ORDER_COMPLETED';
      const grantedFrom = '2026-02-01';
      for (const query of [
        { grantedFrom },
        { triggerEvent, grantedFrom, grantedThrough: '2026-01-31' },
        { triggerEvent, grantedFrom: [grantedFrom, grantedFrom] },
        ...['', '2026-02-29', '0000-01-01', at.toISOString()].map((grantedThrough) => ({
          triggerEvent,
          grantedThrough,
        })),
      ])
        await api('driver')
          .get(root + '/me')
          .query(query)
          .expect(400);
      expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      expect(tx.reward.findMany).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });

    it('rejects invalid filters and anchors outside the caller’s purchase history', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const triggerEvent = 'ORDER_COMPLETED';
      const cursor = rewardId(1);
      for (const invalid of ['', 'USAGE_RECORDED', [triggerEvent, triggerEvent]]) {
        await api('driver')
          .get(root + '/me')
          .query({ triggerEvent: invalid, cursor })
          .expect(400);
      }
      expect(tx.reward.findFirst).not.toHaveBeenCalled();
      for (const row of [
        { ...grant, id: cursor },
        { ...grant, id: cursor, triggerEvent, userId: 'USR_admin' },
        { ...grant, id: cursor, triggerEvent, organizationId: tenantB },
      ]) {
        tx.reward.findFirst.mockResolvedValueOnce(row);
        const response = await api('driver')
          .get(root + '/me')
          .query({ triggerEvent, cursor })
          .expect(400);
        expect(response.body).toMatchObject({
          details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
        });
        expectNotDisclosed(response.body, [cursor, tenantB, 'USR_admin', grant.journalId]);
      }
      expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      expect(tx.reward.findMany).not.toHaveBeenCalled();
    });

    it('rejects unknown, cross-organization and cross-member anchors identically before reading the balance', async () => {
      harness = await start(profile('rewards'));
      const { api, tx } = harness;
      const cursor = rewardId(1);
      for (const row of [
        null,
        { ...grant, id: cursor, organizationId: tenantB },
        { ...grant, id: cursor, userId: 'USR_admin' },
      ]) {
        tx.reward.findFirst.mockResolvedValueOnce(row);
        const response = await api('driver')
          .get(root + '/me')
          .query({ cursor })
          .expect(400);
        expect(response.body).toMatchObject({
          code: 'VALIDATION_FAILED',
          details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
        });
        expectNotDisclosed(response.body, [cursor, tenantB, 'USR_admin', grant.journalId]);
      }
      expect(tx.rewardBalance.findUnique).not.toHaveBeenCalled();
      expect(tx.reward.findMany).not.toHaveBeenCalled();
    });

    it('refuses empty, malformed and repeated cursors before storage', async () => {
      harness = await start(profile('rewards'));
      for (const cursor of ['', 'private-value', [rewardId(1), rewardId(2)]]) {
        const response = await harness
          .api('driver')
          .get(root + '/me')
          .query({ cursor })
          .expect(400);
        expectNotDisclosed(response.body, ['private-value', rewardId(1), rewardId(2)]);
      }
      expect(harness.storage).not.toHaveBeenCalled();
    });

    it('omits the cursor when the last page is exactly full', async () => {
      harness = await start(profile('rewards'));
      harness.tx.rewardBalance.findUnique.mockResolvedValueOnce({
        ...storedBalance,
        levelId: null,
      });
      harness.tx.reward.findMany.mockResolvedValueOnce([{ ...grant, id: rewardId(1) }]);
      const response = await harness
        .api('driver')
        .get(root + '/me')
        .query({ limit: 1 })
        .expect(200);
      expect(response.body.rewards).toHaveLength(1);
      expect(response.body).not.toHaveProperty('nextCursor');
    });

    it('checks ownership of the extra row before revealing another page exists', async () => {
      harness = await start(profile('rewards'));
      harness.tx.reward.findMany.mockResolvedValueOnce([
        grant,
        { ...grant, organizationId: tenantB },
      ]);
      await harness
        .api('driver')
        .get(root + '/me')
        .query({ limit: 1 })
        .expect(403);
    });

    it('refuses a disabled read before opening a snapshot', async () => {
      harness = await start(profile('procurement'));
      await expect(readStanding()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        asDriver(() => harness.app.get(ParticipationService).myParticipation(1)),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        asDriver(() => harness.app.get(RecognitionService).myRecognition()),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(harness.storage).not.toHaveBeenCalled();
    });

    it('rejects mixed grants even for a direct service caller without a balance', async () => {
      harness = await start(profile('rewards'));
      harness.tx.reward.findMany.mockResolvedValueOnce([grant, { ...grant, userId: 'USR_admin' }]);
      await expect(readStanding()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it.each([
      ['another user balance', { ...balance, userId: 'USR_admin' }, [grant]],
      ['another tenant balance', { ...balance, organizationId: tenantB }, [grant]],
      ['mixed users', balance, [grant, { ...grant, id: 'RWD_other', userId: 'USR_admin' }]],
      ['mixed tenants', balance, [grant, { ...grant, id: 'RWD_other', organizationId: tenantB }]],
      ['foreign level', { ...balance, level: { ...level, organizationId: tenantB } }, [grant]],
      [
        'wrong global level',
        { ...balance, level: { ...level, id: 'RWL_other', organizationId: null } },
        [grant],
      ],
      ['unlinked level', { ...balance, levelId: null }, [grant]],
      ['missing level', { ...balance, level: null }, [grant]],
    ] as const)('rejects the entire substituted result for %s', async (_, row, rewards) => {
      harness = await start(profile('rewards'));
      jest.spyOn(harness.app.get(RewardService), 'myRewards').mockResolvedValueOnce({
        balance: row,
        rewards: [...rewards],
        hasMore: false,
      });
      const response = await harness
        .api('driver')
        .get(root + '/me')
        .expect(403);
      expectNotDisclosed(response.body, [
        grant.journalId,
        grant.sourceReference,
        new RegExp(`\\b${credit}\\b`),
        level.name,
      ]);
      expect(response.body).not.toHaveProperty('balance');
      expect(response.body).not.toHaveProperty('rewards');
    });

    it.each([null, owner.organizationId])(
      'accepts a scoped level from %s',
      async (organizationId) => {
        harness = await start(profile('rewards'));
        const { api, tx } = harness;
        tx.rewardBalance.findUnique.mockResolvedValueOnce(storedBalance);
        tx.rewardLevel.findFirst.mockResolvedValueOnce({ ...level, organizationId });
        tx.reward.findMany.mockResolvedValueOnce([grant]);
        const response = await api('driver')
          .get(root + '/me')
          .expect(200);
        expect(tx.rewardLevel.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              id: level.id,
              OR: [{ organizationId: null }, { organizationId: owner.organizationId }],
            },
          }),
        );
        expect(response.body.balance.level).toEqual(level);
        expect(response.body.balance.lifetimeCreditMinor).toBe(credit.toString());
        expect(response.body.rewards).toEqual([
          expect.objectContaining({
            ...owner,
            creditAmountMinor: credit.toString(),
            journalId: grant.journalId,
          }),
        ]);
      },
    );

    it('refuses a linked level absent from the scoped lookup', async () => {
      harness = await start(profile('rewards'));
      harness.tx.rewardBalance.findUnique.mockResolvedValueOnce(storedBalance);
      await harness
        .api('driver')
        .get(root + '/me')
        .expect(403);
    });

    it('keeps an unranked balance without looking up a level', async () => {
      harness = await start(profile('rewards'));
      harness.tx.rewardBalance.findUnique.mockResolvedValueOnce({
        ...storedBalance,
        levelId: null,
      });
      const response = await harness
        .api('driver')
        .get(root + '/me')
        .expect(200);
      expect(response.body.balance).toMatchObject({ ...owner, level: null });
      expect(harness.tx.rewardLevel.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('purchase posting capability', () => {
    const enabled = profile('parts', 'rewards');
    const marketplace = 'https://marketplace.invalid';

    function startPosting(
      raw: string,
      mode: EconomicEnv['ECONOMIC_PURCHASE_REWARD_MODE'],
      url: string | undefined,
    ): ReturnType<typeof start> {
      return start(raw, RewardService, undefined, undefined, {
        ECONOMIC_PURCHASE_REWARD_MODE: mode,
        MARKETPLACE_SERVICE_URL: url,
      });
    }

    it.each([
      ['OFF', enabled, marketplace],
      ['RESERVE', enabled, marketplace],
      ['POINTS', enabled, marketplace],
      [undefined, enabled, marketplace],
      ['POINTS', profile('rewards'), marketplace],
      ['POINTS', enabled, undefined],
    ] as const)(
      'withholds posting for mode %s, profile %s and owner %s',
      async (mode, raw, url) => {
        harness = await startPosting(raw, mode, url);
        const { api, run, enqueue } = harness;
        await api('admin')
          .get(root + '/rules')
          .expect(200, { items: [], ...draftCapabilities });
        expect(run).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
      },
    );

    it('disables posting and withholds all capabilities when rewards is excluded', async () => {
      harness = await startPosting(profile('parts'), 'POINTS', marketplace);
      expect(harness.app.get(RewardService).purchasePostingAvailable).toBe(false);
      const response = await harness
        .api('admin')
        .get(root + '/rules')
        .expect(403);
      expectNoCapabilities(response.body);
      expect(harness.storage).not.toHaveBeenCalled();
    });

    it('keeps tenant checks, legacy grants and active or monetary drafts locked in POINTS', async () => {
      harness = await startPosting(enabled, 'POINTS', marketplace);
      const { api, storage, replay, run, enqueue } = harness;
      const response = await api('admin')
        .get(root + '/rules')
        .set('x-organization-id', tenantB)
        .expect(403);
      expectNoCapabilities(response.body);
      for (const body of [
        rule,
        { ...orderDraft, status: 'ACTIVE' },
        { ...orderDraft, creditPerPointMinor: '10' },
      ]) {
        await api('admin')
          .post(root + '/rules')
          .set('Idempotency-Key', key)
          .send(body)
          .expect(403);
      }
      expect(storage).not.toHaveBeenCalled();
      expect(replay).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });
  });

  it('lets enabled admins list rule versions and only applicable reward rules', async () => {
    harness = await start(profile('procurement', 'rewards'));
    const { api, db } = harness;
    await api('other')
      .get(root + '/rules')
      .expect(200, { items: [], ...draftCapabilities });
    for (const path of ['/participation-rules', '/recognition-rules']) {
      await api('other')
        .get(root + path)
        .expect(200, { items: [] });
    }
    expect(db.rewardRule.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { OR: [{ organizationId: null }, { organizationId: tenantB }] },
      }),
    );
  });

  it.each(['orgAdmin', 'unionAdmin'])(
    'allows %s to read rules but refuses purchase drafts',
    async (actor) => {
      harness = await start(profile('parts', 'procurement', 'rfq', 'rewards'));
      const { api, db, replay, run, enqueue, app } = harness;
      const grant = jest.spyOn(app.get(RewardService), 'grantFor');
      await api(actor)
        .get(root + '/rules')
        .expect(200, { items: [], ...draftCapabilities });
      await api(actor)
        .post(root + '/rules')
        .set('Idempotency-Key', key)
        .send(orderDraft)
        .expect(403);
      expect(db.rewardRule.create).not.toHaveBeenCalled();
      expect(replay).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(grant).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  it('replays a lost order draft response with one inactive rule, one audit and no financial effect', async () => {
    harness = await start(profile('rewards'));
    const { api, app, db, tx, enqueue, revoked, replay } = harness;
    const grant = jest.spyOn(app.get(RewardService), 'grantFor');
    const post = (actor = 'admin') =>
      api(actor)
        .post(root + '/rules')
        .set('Idempotency-Key', key);
    const preview = await api('admin')
      .post(root + '/rules/preview')
      .set('Idempotency-Key', key)
      .send({ ...orderDraft, rewardType: undefined })
      .expect(200, { previewOnly: true, proposed: orderDraft });
    expect(db.rewardRule.create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    const first = await post().send(preview.body.proposed).expect(201);
    expect(first.body).toMatchObject({
      ...orderDraft,
      creditPerPointMinor: null,
      createdBy: 'USR_admin',
    });
    await post()
      .send({ ...orderDraft, rewardType: undefined })
      .expect(201, first.body);
    await post()
      .send({ ...orderDraft, points: 38 })
      .expect(409);
    await post('second').send(orderDraft).expect(409);
    await post('other').send(orderDraft).expect(403);
    await post()
      .send({ ...orderDraft, status: 'ACTIVE' })
      .expect(403);
    await api('admin')
      .patch(root + '/rules/' + first.body.id)
      .set('Idempotency-Key', key)
      .send({ status: 'ACTIVE' })
      .expect(403);
    await api('admin')
      .get(root + '/rules')
      .query({ triggerEvent: orderDraft.triggerEvent })
      .expect(200, { items: [], ...draftCapabilities });
    expect(db.rewardRule.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          triggerEvent: orderDraft.triggerEvent,
          OR: [{ organizationId: null }, { organizationId: tenantA }],
        },
      }),
    );
    revoked.add('admin');
    await post().send(orderDraft).expect(403);
    expect(replay).not.toHaveBeenCalled();
    expect(db.rewardRule.create).toHaveBeenCalledTimes(1);
    expect(db.rewardRule.update).not.toHaveBeenCalled();
    expect(db.rewardRuleStatusHistory.create).toHaveBeenCalledTimes(1);
    expect(db.rewardRuleStatusHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ ruleId: first.body.id, status: 'INACTIVE' }),
    });
    expect(db.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][1]).toMatchObject({
      eventName: 'REWARD_RULE_CHANGED',
      organizationId: tenantA,
      aggregateId: first.body.id,
      payload: {
        changedBy: 'USR_admin',
        before: null,
        after: { ...orderDraft, creditPerPointMinor: null },
      },
    });
    expect(grant).not.toHaveBeenCalled();
    expect(tx.reward.create).not.toHaveBeenCalled();
    expect(tx.ledgerEntry.create).not.toHaveBeenCalled();
    expect(tx.ledgerEntry.createMany).not.toHaveBeenCalled();
  });

  it('refuses unauthorized, active, global and monetary order drafts before reservation', async () => {
    harness = await start(profile('rewards'));
    const { api, storage, replay, run, enqueue, app } = harness;
    const post = (actor = 'admin') =>
      api(actor)
        .post(root + '/rules')
        .set('Idempotency-Key', key);
    await api('admin')
      .post(root + '/rules')
      .send(orderDraft)
      .expect(400);
    await post('auditor').send(orderDraft).expect(403);
    await post('driver').send(orderDraft).expect(403);
    await post()
      .send({ ...orderDraft, points: 0 })
      .expect(400);
    for (const change of [
      { organizationId: undefined },
      { organizationId: tenantB },
      { status: 'ACTIVE' },
      { status: undefined },
      { creditPerPointMinor: '10' },
      { rewardType: 'CASHBACK' },
    ]) {
      await post()
        .send({ ...orderDraft, ...change })
        .expect(403);
    }
    // Restoring legacy awards cannot enable order payouts.
    jest.spyOn(app.get(RewardService), 'grantsEnabled', 'get').mockReturnValue(true);
    await post()
      .send({ ...orderDraft, status: 'ACTIVE' })
      .expect(403);
    await post()
      .send({ ...orderDraft, creditPerPointMinor: '10' })
      .expect(403);
    expect(storage).not.toHaveBeenCalled();
    expect(replay).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('refuses rule activation and retained success receipts before storage even for an opted-in admin', async () => {
    harness = await start(profile('rewards'));
    const { api, app, storage, replay, run } = harness;
    const admin = api('admin').set('Idempotency-Key', key);
    const unavailable = 'تا زمان تأیید رویدادهای مجاز';
    for (const response of [
      await admin.post(root + '/rules').send(rule),
      await admin
        .post(root + '/rules')
        .send({ ...rule, triggerEvent: 'MAINTENANCE_COMPLETED', creditPerPointMinor: '10' }),
      await admin.post(root + '/participation-rules').send(participation),
      await admin.post(root + '/recognition-rules').send(recognition),
      await admin.patch(root + '/rules/RUL_1').send({ status: 'ACTIVE' }),
      await admin.patch(root + '/rules/RUL_1').send({ status: 'INACTIVE' }),
      await admin.patch(root + '/rules/RUL_1').send({}),
    ]) {
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ message: expect.stringContaining(unavailable) });
    }

    const rewards = app.get(RewardService);
    const store = jest.fn();
    await expect(
      rewards.createRule(createRewardRuleSchema.parse(rule), new IdempotentAnswer(store, store)),
    ).rejects.toThrow(unavailable);
    await expect(
      rewards.updateRule('RUL_1', { status: 'ACTIVE' }, new IdempotentAnswer(store, store)),
    ).rejects.toThrow(unavailable);
    await expect(
      app
        .get(ParticipationService)
        .createRule(
          createParticipationRuleSchema.parse(participation),
          new IdempotentAnswer(store, store),
        ),
    ).rejects.toThrow(unavailable);
    await expect(
      app
        .get(RecognitionService)
        .createRule(
          createRecognitionRuleSchema.parse(recognition),
          new IdempotentAnswer(store, store),
        ),
    ).rejects.toThrow(unavailable);
    expect(store).not.toHaveBeenCalled();
    expect(storage).not.toHaveBeenCalled();
    expect(replay).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  function storedRule(organizationId: string | null): RewardRule {
    return {
      ...rule,
      points: 5,
      id: 'RWR_1',
      organizationId,
      rewardType: 'POINTS',
      condition: null,
      creditPerPointMinor: 9007199254740993n,
      periodCap: null,
      periodType: null,
      validFrom: new Date(),
      validTo: null,
      status: 'ACTIVE',
      label: null,
      createdAt: new Date(),
      createdBy: 'USR_creator',
      updatedAt: new Date(),
      updatedBy: 'USR_creator',
    };
  }

  describe('purchase draft corrections with grants disabled', () => {
    const row = {
      ...storedRule(tenantA),
      ...orderDraft,
      validFrom: new Date(orderDraft.validFrom),
      creditPerPointMinor: null,
      periodType: 'MONTH',
      periodCap: 100,
    };
    const correction = { label: 'خرید قطعات', validTo: '2099-05-01T00:00:00.000Z' };
    const patch = (actor = 'admin', token = key) =>
      harness
        .api(actor)
        .patch(root + '/rules/' + row.id)
        .set('Idempotency-Key', token);

    beforeEach(async () => {
      harness = await start(profile('rewards'));
      harness.db.rewardRule.findUnique.mockResolvedValue(row);
    });

    it('locks the tenant draft and replays one audited correction without a grant or status change', async () => {
      const { db, tx, enqueue, revoked } = harness;
      const first = await patch().send(correction).expect(200);
      const lock = db.$queryRaw.mock.calls.find(([sql]) =>
        sql.join('').includes('FROM reward_rule'),
      );
      expect(lock?.[0].join('')).toContain('FOR UPDATE');
      expect(lock?.slice(1)).toEqual([row.id, tenantA, false]);
      const terms = {
        ...orderDraft,
        creditPerPointMinor: null,
        periodType: 'MONTH',
        periodCap: 100,
      };
      expect(first.body).toMatchObject({ ...terms, ...correction, updatedBy: 'USR_admin' });
      await patch()
        .send({ ...correction, validTo: '2099-05-01T00:00:00Z' })
        .expect(200, first.body);
      expect(db.rewardRule.findFirst).toHaveBeenLastCalledWith({
        where: { id: row.id, organizationId: tenantA },
      });
      await patch().send({ label: 'دیگر' }).expect(409);
      await patch('second').send(correction).expect(409);
      for (const change of [
        { status: 'ACTIVE' },
        { organizationId: null },
        { organizationId: tenantB },
        { creditPerPointMinor: 1n },
      ]) {
        db.rewardRule.findFirst.mockResolvedValueOnce({ ...row, ...change });
        await patch().send(correction).expect(409);
      }
      revoked.add('admin');
      await patch().send(correction).expect(403);
      expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
      expect(db.rewardRule.update).toHaveBeenCalledWith({
        where: { id: row.id, organizationId: tenantA },
        data: {
          ...correction,
          validTo: new Date(correction.validTo),
          updatedBy: 'USR_admin',
          updatedAt: expect.any(Date),
        },
      });
      expect(db.rewardRuleStatusHistory.create).not.toHaveBeenCalled();
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue.mock.calls[0][1]).toMatchObject({
        eventName: 'REWARD_RULE_CHANGED',
        organizationId: tenantA,
        aggregateId: row.id,
        payload: {
          change: 'UPDATED',
          changedBy: 'USR_admin',
          before: { ...terms, label: null, validTo: null },
          after: { ...terms, ...correction },
        },
      });
      expect(tx.reward.create).not.toHaveBeenCalled();
      expect(tx.ledgerEntry.create).not.toHaveBeenCalled();
      expect(tx.ledgerEntry.createMany).not.toHaveBeenCalled();
    });

    it('recovers the first draft response without undoing a later correction', async () => {
      const { db, enqueue } = harness;
      const first = await patch().send(correction).expect(200);
      const later = { label: 'خرید لوازم یدکی', validTo: null };
      await patch('admin', 'later-draft-correction').send(later).expect(200);
      await patch().send(correction).expect(200, first.body);
      expect(await db.rewardRule.findUnique()).toMatchObject({ ...later, status: 'INACTIVE' });
      expect(db.rewardRule.update).toHaveBeenCalledTimes(2);
      expect(db.rewardRuleStatusHistory.create).not.toHaveBeenCalled();
      expect(enqueue).toHaveBeenCalledTimes(2);
    });

    it('rejects a matching receipt and audit from an active rule even if it is now inactive', async () => {
      const { receipt, enqueue, db } = harness;
      const change = { label: correction.label };
      const first = await patch().send(change).expect(200);
      const audit = enqueue.mock.calls[0][1].payload;
      audit.before.status = 'ACTIVE';
      audit.after.status = 'ACTIVE';
      receipt().responseBody = { ...first.body, status: 'ACTIVE' };
      await patch().send(change).expect(409);
      expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
    });

    it('allows clearing a future end but refuses backdating or reopening an ended draft', async () => {
      const { db } = harness;
      const past = '2000-01-01T00:00:00.000Z';
      await patch().send({ validTo: past }).expect(422);
      db.rewardRule.findUnique.mockResolvedValue({ ...row, validTo: new Date(past) });
      await patch().send({ validTo: null }).expect(422);
      db.rewardRule.findUnique.mockResolvedValue({ ...row, validTo: new Date(correction.validTo) });
      const cleared = await patch().send({ validTo: null }).expect(200);
      expect(cleared.body).toMatchObject({ validTo: null, status: 'INACTIVE', label: null });
      await patch().send({ validTo: null }).expect(200, cleared.body);
      expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
    });

    it('checks role, key, status, immutable terms and the locked rule before any change', async () => {
      const { api, db, enqueue, run } = harness;
      await api('admin')
        .patch(root + '/rules/' + row.id)
        .send(correction)
        .expect(400);
      for (const actor of ['driver', 'orgAdmin', 'auditor']) {
        await patch(actor).send(correction).expect(403);
      }
      for (const field of [
        { points: 2 },
        { periodCap: 99 },
        { creditPerPointMinor: '1' },
        { organizationId: tenantB },
      ]) {
        await patch()
          .send({ ...correction, ...field })
          .expect(400);
      }
      await patch()
        .send({ ...correction, status: 'ACTIVE' })
        .expect(403);
      expect(run).not.toHaveBeenCalled();
      await patch('other').send(correction).expect(404);
      db.rewardRule.findUnique.mockResolvedValue({ ...row, organizationId: null });
      await patch().send(correction).expect(404);
      for (const change of [
        { status: 'ACTIVE' },
        { triggerEvent: 'USAGE_RECORDED' },
        { rewardType: 'CASHBACK' },
        { creditPerPointMinor: 1n },
      ]) {
        db.rewardRule.findUnique.mockResolvedValue({ ...row, ...change });
        await patch().send(correction).expect(403);
      }
      expect(db.rewardRule.update).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });
  });

  describe('reward rule visibility', () => {
    const own = storedRule(tenantA);
    const globalRule = { ...storedRule(null), id: 'RWR_global' };
    const foreign = { ...storedRule(tenantB), id: 'RWR_private', updatedBy: 'USR_private' };
    const unrelated = { ...globalRule, triggerEvent: 'MAINTENANCE_COMPLETED' };
    const list = (triggerEvent?: string): Promise<RewardRule[]> =>
      runWithContext(
        {
          organizationId: tenantA,
          organizationIds: [tenantA],
          userId: 'USR_admin',
          roles: ['SYSTEM_ADMIN'],
          authType: 'USER',
          correlationId: 'corr-test',
          requestId: 'req-test',
          startedAt: Date.now(),
        },
        () => harness.app.get(RewardService).listRules(triggerEvent),
      );

    it('denies a disabled service read before storage', async () => {
      harness = await start(profile('procurement'));
      await expect(list()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(harness.storage).not.toHaveBeenCalled();
    });

    describe.each([
      ['mixed tenants', foreign, undefined],
      ['wrong global trigger', unrelated, rule.triggerEvent],
    ] as const)('%s', (_, invalid, triggerEvent) => {
      const rows = [own, invalid];
      it('refuses the whole list for a direct service caller', async () => {
        harness = await start(profile('rewards'));
        harness.db.rewardRule.findMany.mockResolvedValueOnce(rows);
        await expect(list(triggerEvent)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      });

      it.each(['storage', 'service'])(
        'refuses a substituted %s result before disclosure',
        async (boundary) => {
          harness = await start(profile('rewards'));
          if (boundary === 'storage') harness.db.rewardRule.findMany.mockResolvedValueOnce(rows);
          else jest.spyOn(harness.app.get(RewardService), 'listRules').mockResolvedValueOnce(rows);
          const response = await harness
            .api('admin')
            .get(root + '/rules')
            .query({ triggerEvent })
            .expect(403);
          expect(response.body).toMatchObject({ code: 'FORBIDDEN' });
          expect(response.body).not.toHaveProperty('items');
          expectNoCapabilities(response.body);
          expectNotDisclosed(response.body, [
            own.id,
            invalid.id,
            invalid.createdBy,
            invalid.updatedBy,
            '9007199254740993',
          ]);
        },
      );
    });

    it('rejects a missing owner instead of treating it as global', async () => {
      harness = await start(profile('rewards'));
      harness.db.rewardRule.findMany.mockResolvedValueOnce([
        globalRule,
        { ...own, organizationId: undefined },
      ]);
      await harness
        .api('admin')
        .get(root + '/rules')
        .query({ triggerEvent: rule.triggerEvent })
        .expect(403);
    });

    it('allows different triggers when the caller omits the filter', async () => {
      harness = await start(profile('rewards'));
      harness.db.rewardRule.findMany.mockResolvedValueOnce([unrelated, own]);
      await expect(list()).resolves.toEqual([unrelated, own]);
    });

    it('returns global and own matches in query order with exact credit strings', async () => {
      harness = await start(profile('rewards'));
      const { api, db } = harness;
      db.rewardRule.findMany.mockResolvedValueOnce([globalRule, own]);
      const response = await api('admin')
        .get(root + '/rules')
        .query({ triggerEvent: rule.triggerEvent })
        .expect(200);
      expect(db.rewardRule.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            triggerEvent: rule.triggerEvent,
            OR: [{ organizationId: null }, { organizationId: tenantA }],
          },
        }),
      );
      expect(response.body.items).toMatchObject([
        { id: globalRule.id, organizationId: null, creditPerPointMinor: '9007199254740993' },
        { id: own.id, organizationId: tenantA, creditPerPointMinor: '9007199254740993' },
      ]);
      expect(response.body).toMatchObject(draftCapabilities);
    });
  });

  const deactivate = { status: 'INACTIVE' } as const;
  async function editable(organizationId: string | null = tenantA) {
    harness = await start(profile('rewards'), LegacyRewardService);
    const { db, api } = harness;
    db.$queryRaw.mockImplementation(() => [{ at: new Date(), id: 'RWR_1', organizationId }]);
    const row = storedRule(organizationId);
    let current = row;
    db.rewardRule.findUnique.mockImplementation(() => Promise.resolve(current));
    db.rewardRule.update.mockImplementation(({ data }) => {
      current = { ...current, ...data };
      return current;
    });
    const patch = (actor = 'admin', value = key, id = row.id) =>
      api(actor)
        .patch(root + '/rules/' + id)
        .set('Idempotency-Key', value);
    return { ...harness, row, patch };
  }

  it('replays the original PATCH after reactivation without another status transition', async () => {
    const { patch, db, enqueue } = await editable();
    const first = await patch().send(deactivate).expect(200);
    expect(first.body).toMatchObject({ ...deactivate, creditPerPointMinor: '9007199254740993' });
    const audit = enqueue.mock.calls[0][1];
    await patch('admin', 'reactivate-key').send({ status: 'ACTIVE' }).expect(200);
    db.outboxMessage.findMany.mockResolvedValue([
      { aggregateId: audit.aggregateId, payload: { ...audit, tenantId: audit.organizationId } },
    ]);
    await patch().send(deactivate).expect(200, first.body);
    expect(db.outboxMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: tenantA,
          aggregateId: 'RWR_1',
          payload: { path: ['causationId'], equals: audit.causationId },
        }),
      }),
    );
    expect((await db.rewardRule.findUnique()).status).toBe('ACTIVE');
    expect(db.rewardRule.update).toHaveBeenCalledTimes(2);
    expect(db.rewardRuleStatusHistory.create).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(db.idempotencyKey.updateMany).toHaveBeenCalledTimes(2);
  });

  it('accepts a PATCH audit at the reservation start and scopes the outbox lookup to the same window', async () => {
    const { patch, receipt, db } = await editable();
    const first = await patch().send(deactivate).expect(200);
    const record = receipt();
    record.createdAt = new Date(first.body.updatedAt);
    await patch().send(deactivate).expect(200, first.body);
    expect(db.outboxMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: tenantA,
          createdAt: { gte: record.createdAt, lt: record.expiresAt },
        }),
      }),
    );
    expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
  });

  it.each(['before reservation', 'at expiry', 'wrong actor'] as const)(
    'refuses a PATCH audit even when the stored response agrees (%s)',
    async (scenario) => {
      const { patch, receipt, enqueue, db, row } = await editable();
      const first = await patch().send(deactivate).expect(200);
      const record = receipt();
      const audit = enqueue.mock.calls[0][1].payload;
      // The outbox row can be in-window while the event itself is stale.
      if (scenario === 'before reservation') {
        audit.changedAt = new Date(record.createdAt.getTime() - 1).toISOString();
      } else if (scenario === 'at expiry') {
        audit.changedAt = record.expiresAt.toISOString();
      } else {
        audit.changedBy = 'USR_second';
      }
      record.responseBody = {
        ...first.body,
        updatedAt: audit.changedAt,
        updatedBy: audit.changedBy,
      };

      const refused = await patch().send(deactivate).expect(409);
      expect(refused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expectNotDisclosed(refused.body, [
        'creditPerPointMinor',
        new RegExp(`\\b${row.creditPerPointMinor}\\b`),
      ]);
      expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
      expect(db.rewardRuleStatusHistory.create).toHaveBeenCalledTimes(1);
      expect(db.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
    },
  );

  it.each<[string, UpdateRewardRuleDto, object, object]>([
    ['unrequested label', deactivate, {}, { label: 'hidden' }],
    ['unrequested end', deactivate, {}, { validTo: '2099-01-01T00:00:00.000Z' }],
    ['wrong requested status', deactivate, {}, { status: 'ACTIVE' }],
    ['changed points', deactivate, { points: 100 }, {}],
    ['changed money', deactivate, { creditPerPointMinor: '9007199254740992' }, {}],
    ['changed scope', deactivate, { organizationId: tenantB }, {}],
    ['changed condition', deactivate, { condition: { private: 'hidden' } }, {}],
    ['wrong label', { label: 'درخواست' }, {}, { label: 'hidden' }],
    ['altered line endings', { label: 'الف\r\nدوم' }, {}, { label: 'الف\nدوم' }],
    ['unrequested status', { label: '' }, {}, { status: 'INACTIVE' }],
    ['ignored clear', { validTo: null }, {}, { validTo: '2099-01-01T00:00:00.000Z' }],
    ['reopened expired rule', { validTo: null }, { validTo: '2000-01-01T00:00:00.000Z' }, {}],
  ])('rejects a matching PATCH audit and receipt with %s', async (_, body, prior, result) => {
    const { patch, db, receipt, enqueue } = await editable();
    const first = await patch().send(body).expect(200);
    const audit = enqueue.mock.calls[0][1];
    Object.assign(audit.payload.before, prior);
    Object.assign(audit.payload.after, result);
    receipt().responseBody = { ...first.body, ...result };
    const refused = await patch().send(body).expect(409);
    expect(refused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(refused.text).not.toContain('hidden');
    expect(refused.text).not.toContain('"9007199254740992"');
    expect(refused.text).not.toContain('"9007199254740993"');
    expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
    expect(db.rewardRuleStatusHistory.create).toHaveBeenCalledTimes(
      body.status === 'INACTIVE' ? 1 : 0,
    );
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('checks the targeted canonical PATCH even when the as-sent hash still matches', async () => {
    const { patch, receipt, enqueue, store, db } = await editable();
    await patch().send(deactivate).expect(200);
    const record = receipt();
    record.canonicalHash = store.hash({ id: 'RWR_2', body: deactivate });
    const audit = enqueue.mock.calls[0][1];
    db.outboxMessage.findMany.mockResolvedValue([
      {
        aggregateId: audit.aggregateId,
        payload: {
          ...audit,
          tenantId: audit.organizationId,
          causationId: rewardChangeCause(record),
        },
      },
    ]);
    const refused = await patch().send(deactivate).expect(409);
    expect(refused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('recovers the executed label spelling on a canonical retry and rejects a substituted spelling', async () => {
    const { patch, receipt, enqueue } = await editable();
    const first = await patch().send({ label: 'الف\r\nدوم' }).expect(200);
    const retry = { label: 'الف\nدوم' };
    await patch().send(retry).expect(200, first.body);
    enqueue.mock.calls[0][1].payload.after.label = retry.label;
    receipt().responseBody = { ...first.body, ...retry };
    await patch().send(retry).expect(409);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('replays canonical PATCH retries after the original end and later edits', async () => {
    const { patch, db, enqueue, row } = await editable(null);
    const end = new Date(row.validFrom.getTime() + 60_000);
    const body = { ...deactivate, label: 'الف\r\nدوم', validTo: end.toISOString() };
    const first = await patch().send(body).expect(200);
    const audit = enqueue.mock.calls[0][1];
    const reopen = { status: 'ACTIVE', validTo: null, label: '' };
    const later = await patch('admin', 'reopen-key').send(reopen).expect(200);
    expect(later.body).toMatchObject(reopen);
    await patch('admin', 'reopen-key').send(reopen).expect(200, later.body);
    db.outboxMessage.findMany.mockResolvedValue([
      { aggregateId: audit.aggregateId, payload: { ...audit, tenantId: audit.organizationId } },
    ]);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout'] });
    try {
      jest.setSystemTime(end.getTime() + 1);
      await patch()
        .send({ ...body, label: 'الف\nدوم', validTo: end.toISOString().replace('Z', '000Z') })
        .expect(200, first.body);
    } finally {
      jest.useRealTimers();
    }
    expect(db.rewardRule.update).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('blocks a duplicate while a platform rule change is committing', async () => {
    const { patch, db, enqueue } = await editable(null);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      db.rewardRuleStatusHistory.create.mockImplementationOnce(() => {
        resolve();
        return pending;
      });
    });
    const first = patch()
      .send(deactivate)
      .expect(200)
      .then((response) => response);
    try {
      await Promise.race([entered, first]);
      await patch().send(deactivate).expect(409);
    } finally {
      release();
    }
    const committed = await first;
    await patch().send(deactivate).expect(200, committed.body);
    expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('binds PATCH to the actor, organization, rule and terms and rechecks access', async () => {
    const { api, patch, db, app, run, row } = await editable();
    await api('admin')
      .patch(root + '/rules/' + row.id)
      .send(deactivate)
      .expect(400);
    await patch().send(deactivate).expect(200);
    await patch().send({ status: 'ACTIVE' }).expect(409);
    await patch('admin', key, 'RWR_2').send(deactivate).expect(409);
    await patch('second').send(deactivate).expect(409);
    db.$queryRaw.mockImplementation((sql: TemplateStringsArray, ...values: unknown[]) =>
      sql.join('').includes('FROM reward_rule') && values.includes(tenantB)
        ? []
        : [{ at: new Date() }],
    );
    await patch('other').send(deactivate).expect(404);
    expect(db.$queryRaw.mock.calls.at(-1)?.slice(1)).toEqual([row.id, tenantB, true]);
    db.rewardRule.findFirst.mockResolvedValueOnce({ ...row, organizationId: tenantB });
    await patch().send(deactivate).expect(409);
    run.mockClear();
    await patch('driver').send(deactivate).expect(403);
    await patch('auditor').send(deactivate).expect(403);
    Object.defineProperty(app.get(RewardService), 'moduleEnabled', { value: false });
    await patch().send(deactivate).expect(403);
    expect(run).not.toHaveBeenCalled();
    expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
  });

  it('refuses an unconfirmed PATCH receipt without exposing stored amounts', async () => {
    const { patch, db, receipt } = await editable();
    const first = await patch().send(deactivate).expect(200);
    db.outboxMessage.findMany.mockResolvedValueOnce([]);
    await patch().send(deactivate).expect(409);
    receipt().responseBody = { ...first.body, creditPerPointMinor: '123456789' };
    const refused = await patch().send(deactivate).expect(409);
    expect(refused.text).not.toContain('"123456789"');
    expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
  });

  const paid = {
    ...rule,
    creditPerPointMinor: '10',
    organizationId: 'ORG-TARGET',
    validFrom: '2027-01-01T12:00:00.000Z',
  };
  async function patchFixture(platform = false) {
    harness = await start(profile('rewards'), LegacyRewardService);
    const { api } = harness;
    const created = await api('admin')
      .post(root + '/rules')
      .set('Idempotency-Key', key)
      .send({ ...paid, organizationId: platform ? undefined : tenantA })
      .expect(201);
    const path = root + '/rules/' + created.body.id;
    const patch = (actor = 'admin', token = key, target = path) =>
      api(actor).patch(target).set('Idempotency-Key', token);
    const a = { status: 'INACTIVE', label: 'الف\r\nدوم', validTo: '2099-01-01T00:00:00Z' };
    const first = await patch().send(a).expect(200);
    const [, audit] = harness.audits();
    if (!audit) throw new Error('Missing PATCH event');
    return { ...harness, path, patch, a, first, audit, record: harness.receipt() };
  }

  it('replays PATCH A after B without rewriting the rule, the audit or status history', async () => {
    const { api, db, enqueue, patch, path, a, first, audit } = await patchFixture();
    await api('admin').patch(path).send(a).expect(400);
    expect(first.body).toMatchObject({
      ...a,
      validTo: '2099-01-01T00:00:00.000Z',
      creditPerPointMinor: '10',
    });
    expect(audit.payload.causationId).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(audit)).not.toContain(key);
    const b = { status: 'ACTIVE', label: 'ب', validTo: null };
    await patch('admin', 'reward-profile-B').send(b).expect(200);
    await patch()
      .send({ ...a, label: 'الف\nدوم', validTo: first.body.validTo })
      .expect(200, first.body);
    expect(db.outboxMessage.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: tenantA,
          aggregateId: first.body.id,
          payload: { path: ['causationId'], equals: audit.payload.causationId },
        }),
      }),
    );
    expect(await db.rewardRule.findUnique()).toMatchObject(b);
    expect(db.rewardRule.update).toHaveBeenCalledTimes(2);
    expect(db.rewardRuleStatusHistory.create).toHaveBeenCalledTimes(3);
    expect(db.idempotencyKey.updateMany).toHaveBeenCalledTimes(3);
    expect(enqueue).toHaveBeenCalledTimes(3);
  });

  it('separates same-key platform updates by acting tenant', async () => {
    const { patch, a, first, db } = await patchFixture(true);
    const b = { label: 'ب' };
    const second = await patch('other').send(b).expect(200);
    expect(second.body).toMatchObject({ organizationId: null, updatedBy: 'USR_other', ...b });
    await patch().send(a).expect(200, first.body);
    await patch('other').send(b).expect(200, second.body);
    expect(db.rewardRule.update).toHaveBeenCalledTimes(2);
  });

  it('binds PATCH to the target, body and current actor and rejects a foreign tenant', async () => {
    const { patch, a, path, db } = await patchFixture();
    await patch().send({ label: 'ب' }).expect(409);
    await patch('admin', key, path + '2')
      .send(a)
      .expect(409);
    await patch('second').send(a).expect(409);
    await patch('other').send(a).expect(404);
    db.rewardRule.findFirst.mockResolvedValueOnce({
      ...(await db.rewardRule.findUnique()),
      organizationId: tenantB,
    });
    await patch().send(a).expect(409);
    expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
  });

  it('requires unique, matching PATCH evidence and projects only verified fields', async () => {
    const { patch, a, db, audit, first, record } = await patchFixture();
    for (const change of [
      { causationId: 'wrong' },
      { tenantId: tenantB },
      { payload: { ...audit.payload.payload, changedBy: 'USR_other' } },
      {
        payload: {
          ...audit.payload.payload,
          after: { ...audit.payload.payload.after, points: 999 },
        },
      },
    ]) {
      db.outboxMessage.findMany.mockResolvedValueOnce([
        { ...audit, payload: { ...audit.payload, ...change } },
      ]);
      await patch().send(a).expect(409);
    }
    db.outboxMessage.findMany.mockResolvedValueOnce([{ ...audit, aggregateId: 'RWR_other' }]);
    await patch().send(a).expect(409);
    db.outboxMessage.findMany.mockResolvedValueOnce([audit, audit]);
    await patch().send(a).expect(409);
    db.outboxMessage.findMany.mockResolvedValueOnce([]);
    await patch().send(a).expect(409);
    record.responseBody = { ...first.body, creditPerPointMinor: '999', private: 'hidden' };
    const refused = await patch().send(a).expect(409);
    expect(refused.text).not.toContain('hidden');
    record.responseBody = { ...first.body, private: 'hidden' };
    await patch().send(a).expect(200, first.body);
    record.claimToken = null;
    await patch().send(a).expect(409);
    expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing membership', [], [tenantA + ':OPERATOR']],
    ['missing tenant role', [tenantA], []],
    ['global role as tenant role', [tenantA], [tenantA + ':SYSTEM_ADMIN']],
    ['role in another tenant only', [tenantA, tenantB], [tenantB + ':OPERATOR']],
  ] as const)(
    'denies a global admin with %s before reads or PATCH replay',
    async (_, ids, roles) => {
      const { api, adminMembership, patch, a, storage, db, replay, run, enqueue } =
        await patchFixture();
      adminMembership.organizationIds = [...ids];
      adminMembership.organizationRoles = [...roles];
      storage.mockClear();
      db.$transaction.mockClear();
      replay.mockClear();
      run.mockClear();
      enqueue.mockClear();
      const read = await api('admin')
        .get(root + '/rules')
        .expect(403);
      const retry = await patch().send(a).expect(403);
      expect(read.body.code).toBe('TENANT_MISMATCH');
      expect(retry.body.code).toBe('TENANT_MISMATCH');
      expect(storage).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(replay).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
    },
  );

  it('checks revoked access, auditor status and award availability before PATCH replay', async () => {
    const { patch, a, app, run, revoked, db } = await patchFixture();
    run.mockClear();
    revoked.add('admin');
    await patch().send(a).expect(403);
    revoked.clear();
    await patch('auditor').send(a).expect(403);
    jest.spyOn(app.get(RewardService), 'grantsEnabled', 'get').mockReturnValue(false);
    await patch().send(a).expect(403);
    expect(run).not.toHaveBeenCalled();
    expect(db.rewardRule.update).toHaveBeenCalledTimes(1);
  });

  const condition = { field: 'hours', op: 'gte', value: '7.5' };
  it.each([
    ['lock', { id: 'RWR_other' }],
    ['lock', { organizationId: tenantB }],
    ['read', { id: 'RWR_other' }],
    ['read', { organizationId: null }],
    ['read', { organizationId: tenantB }],
  ] as const)('rejects a mismatched %s (%j) before updating the rule', async (source, change) => {
    const { row, patch, db, enqueue, receipt } = await editable();
    if (source === 'lock') {
      db.$queryRaw.mockImplementation((sql: TemplateStringsArray) =>
        sql.join('').includes('FROM reward_rule') ? [{ ...row, ...change }] : [{ at: new Date() }],
      );
    } else {
      db.rewardRule.findUniqueOrThrow.mockResolvedValueOnce({ ...row, ...change });
    }
    await patch().send(deactivate).expect(500);
    expect(db.rewardRule.update).not.toHaveBeenCalled();
    expect(db.rewardRuleStatusHistory.create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(receipt).toThrow('Missing test reservation');
  });

  describe.each(['create', 'update'] as const)('reward rule %s result', (operation) => {
    const substitutions: [string, object, boolean?][] = [
      ['foreign terms', { organizationId: 'ORG-B', points: 500 }],
      ['id', { id: 'RWR_other' }],
      ['tenant', { organizationId: 'ORG-B' }],
      ['widened scope', { organizationId: null }],
      ['narrowed scope', { organizationId: tenantA }, true],
      ['trigger', { triggerEvent: 'OTHER_EVENT' }],
      ['type', { rewardType: 'CASHBACK' }],
      ['condition', { condition: { ...condition, value: '8' } }],
      ['points', { points: 500 }],
      ['credit', { creditPerPointMinor: 9007199254740992n }],
      ['cap', { periodCap: 20 }],
      ['period', { periodType: 'MONTH' }],
      ['start', { validFrom: new Date(0) }],
      ['end', { validTo: new Date('2030-01-01') }],
      ['status', deactivate],
      ['label', { label: 'جایگزین' }],
      ['creator', { createdBy: 'USR_other' }],
      ['editor', { updatedBy: 'USR_other' }],
    ];
    if (operation === 'update') {
      substitutions.push(
        ['creation time', { createdAt: new Date(0) }],
        ['edit time', { updatedAt: new Date(0) }],
      );
    } else {
      substitutions.push(
        ['invalid creation time', { createdAt: null }],
        ['invalid edit time', { updatedAt: 'invalid' }],
      );
    }

    it.each(substitutions)(
      'rolls back substituted %s before publication and permits retry',
      async (_, change, platform = false) => {
        const editing =
          operation === 'update' ? await editable(platform ? null : tenantA) : undefined;
        harness = editing ?? (await start(profile('rewards'), LegacyRewardService));
        const { api, db, tx, enqueue, receipt } = harness;
        const organizationId = platform ? null : editing ? tenantA : 'ORG-A';
        const send = () =>
          editing
            ? editing.patch().send({ label: 'تازه' })
            : api('admin')
                .post(root + '/rules')
                .set('Idempotency-Key', key)
                .send({
                  ...rule,
                  points: 5,
                  condition,
                  creditPerPointMinor: '9007199254740993',
                  ...(organizationId ? { organizationId } : {}),
                });
        const before = editing?.row ?? null;
        let committed: unknown = before;
        let staged: unknown;
        let rolledBack: unknown;
        db.rewardRule[operation].mockImplementationOnce(({ data }) => {
          staged = {
            ...(before ?? { createdAt: new Date(), updatedAt: new Date() }),
            ...data,
            ...change,
          };
          return staged;
        });
        db.$transaction.mockImplementation(async (work) => {
          try {
            const result = await work(tx);
            if (staged) committed = staged;
            return result;
          } catch (error) {
            if (staged) rolledBack = staged;
            throw error;
          } finally {
            staged = undefined;
          }
        });

        const refused = await send().expect(500);
        expect(refused.body.code).toBe('INTERNAL_ERROR');
        expect(refused.text).not.toMatch(/ORG-B|creditPerPointMinor|USR_other|جایگزین/);
        expect(refused.text).not.toContain('"9007199254740992"');
        expect(rolledBack).toMatchObject(change);
        expect(committed).toBe(before);
        expect(db.rewardRuleStatusHistory.create).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        expect(db.idempotencyKey.updateMany).not.toHaveBeenCalled();
        expect(receipt).toThrow('Missing test reservation');

        const status = editing ? 200 : 201;
        const retry = await send().expect(status);
        const terms = {
          organizationId,
          points: 5,
          creditPerPointMinor: '9007199254740993',
          label: editing ? 'تازه' : null,
        };
        expect(retry.body).toMatchObject({ ...terms, updatedBy: 'USR_admin' });
        expect(enqueue.mock.calls[0][1]).toMatchObject({
          organizationId: organizationId ?? tenantA,
          aggregateId: retry.body.id,
          payload: { ruleId: retry.body.id, changedBy: 'USR_admin', after: terms },
        });
        await send().expect(status, retry.body);
        expect(db.rewardRule[operation]).toHaveBeenCalledTimes(2);
        expect(db.rewardRuleStatusHistory.create).toHaveBeenCalledTimes(editing ? 0 : 1);
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(db.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      },
    );
  });

  it.each([
    [
      '/recognition-rules',
      { ...recognition, label: 'الف\r\nدوم' },
      'recognitionRule',
      { levels: [] },
      false,
    ],
    [
      '/participation-rules',
      { ...participation, label: 'الف\r\nدوم' },
      'participationRule',
      { windowDays: 9 },
      false,
    ],
    ['/rules', paid, 'rewardRule', { creditPerPointMinor: '999' }, false],
    ['/rules', paid, 'rewardRule', { organizationId: tenantB }, true],
    [
      '/rules',
      { ...rule, condition },
      'rewardRule',
      { condition: { ...condition, private: 'hidden' } },
      false,
    ],
  ] as const)(
    'checks the committed %s receipt (body %j, table %s, substitution %j, legacy %s)',
    async (path, body, table, substitution, legacy) => {
      harness = await start(profile('rewards'), LegacyRewardService);
      const { api, db, receipt, enqueue, store } = harness;
      const post = (actor = 'admin') =>
        api(actor)
          .post(root + path)
          .set('Idempotency-Key', key);
      const first = await post().send(body).expect(201);
      const record = receipt();
      const row = await db[table].findUnique();
      if (legacy) {
        record.requestHash = store.hash(legacyCreateRewardRuleSchema.parse(body));
        record.claimToken = null;
        const input = enqueue.mock.calls[0][1];
        const event = {
          aggregateId: input.aggregateId,
          payload: {
            tenantId: input.organizationId,
            eventName: input.eventName,
            aggregateId: input.aggregateId,
            payload: input.payload,
          },
        };
        db.outboxMessage.findMany.mockResolvedValue([event]);
        db.outboxMessage.findMany.mockResolvedValueOnce([event, event]);
        await post().send(body).expect(409);
      }
      await post().send(body).expect(201, first.body);
      expect(db.idempotencyKey.findUnique).toHaveBeenCalledWith({
        where: {
          organizationId_endpoint_key: {
            organizationId: tenantA,
            endpoint: 'POST ' + root + path,
            key,
          },
        },
      });
      if (table !== 'rewardRule') {
        await post()
          .send({ ...body, label: 'الف\nدوم' })
          .expect(201, first.body);
        const changed = { ...row, label: 'different' };
        db[table].findUnique.mockResolvedValueOnce(changed);
        record.responseBody = { ...first.body, label: changed.label };
        await post().send(body).expect(409);
        record.responseBody = first.body;
      } else {
        if (!legacy) {
          const token = record.claimToken;
          record.claimToken = 'different';
          await post().send(body).expect(409);
          record.claimToken = token;
        }
        if ('validFrom' in body) {
          await post()
            .send({ ...body, validFrom: '2027-01-01T12:00Z', creditPerPointMinor: '0010' })
            .expect(201, first.body);
        }
        db.rewardRule.findFirst.mockResolvedValue({
          ...row,
          label: 'later',
          status: 'INACTIVE',
          updatedBy: 'another',
          updatedAt: new Date(),
        });
        db.outboxMessage.findMany.mockResolvedValueOnce([]);
        if (!legacy) db.outboxMessage.findMany.mockResolvedValueOnce([]);
        await post().send(body).expect(409);
        await post()
          .send({ ...body, points: 3 })
          .expect(409);
      }
      record.responseBody = { ...first.body, private: 'hidden' };
      await post().send(body).expect(201, first.body);
      for (const change of [{ id: 'substituted' }, { createdBy: 'another' }, substitution]) {
        record.responseBody = { ...first.body, ...change, private: 'hidden' };
        const error = await post().send(body).expect(409);
        expect(error.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
        expect(error.text).not.toContain('hidden');
      }
      record.responseBody = first.body;
      await post('second').send(body).expect(409);
      await post('driver').send(body).expect(403);
      record.organizationId = tenantB;
      await post().send(body).expect(409);
      record.organizationId = tenantA;
      db[table].findUnique.mockResolvedValueOnce({ ...row, createdBy: 'another' });
      await post().send(body).expect(409);
      db[table].findUnique.mockResolvedValueOnce(null);
      await post().send(body).expect(409);
      record.actorHash = null;
      await post().send(body).expect(409);
      expect(db[table].create).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(db.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    },
  );
});
