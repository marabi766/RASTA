import 'reflect-metadata';
import { rmSync } from 'node:fs';
import { type INestApplication, VersioningType } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { DLQ_REASONS } from '@rasta/contracts';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  type HandlerOutcome,
  RequestContextMiddleware,
  RolesGuard,
  runWithContext,
  tryGetContext,
} from '@rasta/nest-common';
import request from 'supertest';
import { RewardTriggerConsumer } from '../src/consumers/reward-trigger.consumer';
import { LedgerService } from '../src/ledger/ledger.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RewardFixtureJournal } from '../src/reward/fixture-journal';
import {
  createPendingFixtureDirectory,
  openPendingFixtureStore,
} from '../src/reward/fixture-store';
import {
  recoverPostedIssuanceAward,
  recoverPostedIssuanceRevocation,
} from '../src/reward/issuance-fixture-recovery';
import { ParticipationService } from '../src/reward/participation.service';
import { RecognitionService } from '../src/reward/recognition.service';
import { RewardController } from '../src/reward/reward.controller';
import { RewardService } from '../src/reward/reward.service';
import { IdempotencyStore } from '../src/shared/idempotency';
import { ENV } from '../src/tokens';
import { WalletService } from '../src/wallet/wallet.service';
import {
  asOf,
  detail,
  fixtureEnv,
  missedAwards,
  organizationId,
  rows,
  system,
  userId,
} from './reward-fixture-recovery.fixture';

const { award } = rows[0];
const { issuanceId } = award;
const openingUsage = 2;
const issuedEvidence = {
  ...award,
  kind: 'NEW_SALE',
  verified: true,
  simulated: false,
  issuedAt: '2026-03-31T23:59:59Z',
  status: 'ISSUED',
  revokedAt: null,
};
const revokedEvidence = {
  ...issuedEvidence,
  status: 'REVOKED',
  revokedAt: '2026-04-01T00:00:00Z',
};
const statementPath = '/v1/rewards/me/issuance/statement';
const peerId = 'USR-TEST-PEER';
const foreignTenant = 'ORG-TEST-OTHER';
const actors = new Map([
  ['owner', { organizationId, userId, role: 'DRIVER' }],
  ['peer', { organizationId, userId: peerId, role: 'DRIVER' }],
  ['foreign', { organizationId: foreignTenant, userId, role: 'DRIVER' }],
  ['auditor', { organizationId, userId, role: 'AUDITOR' }],
]);

function unexpectedOperation(): never {
  throw new Error('Unexpected broker, legacy source or financial operation');
}

async function openApi(unexpected: () => never): Promise<INestApplication> {
  const tokenVerifier = {
    verifyUserToken: async (sub: string) => {
      const actor = actors.get(sub);
      if (!actor) throw new Error('Unknown test identity');
      return {
        sub,
        rastaUserId: actor.userId,
        organizationId: actor.organizationId,
        organizationIds: [actor.organizationId],
        organizationRoles: [actor.organizationId + ':' + actor.role],
        roles: [],
        username: 'test',
        expiresAt: Date.now() + 60_000,
      };
    },
  };
  const module = await Test.createTestingModule({
    controllers: [RewardController],
    providers: [
      RewardService,
      { provide: ENV, useValue: fixtureEnv },
      { provide: ParticipationService, useValue: {} },
      { provide: RecognitionService, useValue: {} },
      { provide: IdempotencyStore, useValue: {} },
      {
        provide: PrismaService,
        useValue: {
          transaction: unexpected,
          get client() {
            return unexpected();
          },
        },
      },
      { provide: LedgerService, useValue: { enqueue: unexpected } },
      { provide: WalletService, useValue: { credit: unexpected } },
      { provide: AUTH_OPTIONS, useValue: { serviceName: 'economic-service', tokenVerifier } },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
      AllExceptionsFilter,
      {
        provide: EXCEPTION_FILTER_LOGGER,
        useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
    ],
  }).compile();
  const app = module.createNestApplication({ logger: false });
  app.enableVersioning({ type: VersioningType.URI });
  app.useGlobalFilters(module.get(AllExceptionsFilter));
  const context = new RequestContextMiddleware();
  app.use(context.use.bind(context));
  await app.init();
  return app;
}

function statements(app: INestApplication) {
  const statement = (actor: string) =>
    request(app.getHttpServer())
      .post(statementPath)
      .set('Authorization', 'Bearer ' + actor);
  const checkOwner = async (compensationPoints: string, remainingPoints: string): Promise<void> => {
    await statement('owner')
      .send({ issuanceId })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        statement: { originalPoints: '3', compensationPoints, remainingPoints },
      });
  };
  return { statement, checkOwner };
}

describe('persisted insurance reward delivery to the authenticated member statement', () => {
  let directory: string;
  beforeEach(() => {
    directory = createPendingFixtureDirectory();
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  function awardFixture() {
    const readIssuance = jest
      .fn<Promise<unknown>, [string, string]>()
      .mockResolvedValue(issuedEvidence);
    const owner = { profile: fixtureEnv.RASTA_PROVINCE_PROFILE, readIssuance };
    const resolveFixture = jest.fn(
      missedAwards(new Set(), [rows[0]], undefined, openingUsage).resolveFixture,
    );
    const open = () => openPendingFixtureStore(directory);
    const issue = (id: string, store = open()) =>
      runWithContext(system, () =>
        new RewardFixtureJournal(store, fixtureEnv).dispatchIssuance(
          { organizationId, issuanceId: id, status: 'ISSUED' },
          asOf,
          { owner, resolveFixture },
        ),
      );
    const snapshot = () => runWithContext(system, () => open().readIssuances(organizationId));
    const confirm = (
      scope: unknown = award,
      journal = new RewardFixtureJournal(open(), fixtureEnv),
      cutoff = asOf,
    ) => recoverPostedIssuanceAward(journal, owner, scope, cutoff);
    const recover = (store = open()) =>
      runWithContext(system, () =>
        recoverPostedIssuanceRevocation(
          new RewardFixtureJournal(store, fixtureEnv),
          owner,
          award,
          asOf,
        ),
      );
    return { open, snapshot, issue, confirm, recover, owner, readIssuance, resolveFixture };
  }

  async function postCappedAward() {
    const fixture = awardFixture();
    const { issue, resolveFixture, readIssuance } = fixture;
    await expect(issue(issuanceId)).resolves.toStrictEqual({
      status: 'SIMULATED',
      addedPoints: 3,
      frozenPoints: 3,
    });
    // A disabled rule leaves the resolver with no eligible rule for new awards.
    resolveFixture.mockReturnValue(null);
    readIssuance.mockResolvedValue(revokedEvidence);
    return fixture;
  }

  function interruptAfterCommit(durable: ReturnType<typeof openPendingFixtureStore>) {
    const saveIssuance = jest.fn(
      (...args: Parameters<NonNullable<typeof durable.saveIssuance>>) => {
        if (!durable.saveIssuance?.(...args)) return false;
        throw new Error('Interrupted after commit');
      },
    );
    return { ...durable, saveIssuance };
  }

  async function loseRevocationAcknowledgment() {
    const fixture = await postCappedAward();
    const { open, recover, readIssuance, snapshot } = fixture;
    const granted = snapshot();
    expect(typeof granted).toBe('string');
    const interrupted = interruptAfterCommit(open());
    await expect(recover(interrupted)).resolves.toBeNull();
    expect(interrupted.saveIssuance).toHaveBeenCalledTimes(1);
    expect(interrupted.saveIssuance.mock.results[0].type).toBe('throw');
    const compensated = snapshot();
    expect(typeof compensated).toBe('string');
    expect(compensated).not.toBe(granted);
    readIssuance.mockClear();
    return { ...fixture, granted, compensated };
  }

  it('confirms a lost REVOKED acknowledgment across restarts without dispatching a second debit', async () => {
    const { open, snapshot, owner, readIssuance, resolveFixture, compensated } =
      await loseRevocationAcknowledgment();
    await runWithContext(system, async () => {
      for (const store of [open(), { ...open(), saveIssuance: undefined }]) {
        const journal = new RewardFixtureJournal(store, fixtureEnv);
        const dispatch = jest.spyOn(journal, 'dispatchIssuance');
        await expect(
          recoverPostedIssuanceRevocation(journal, owner, award, asOf),
        ).resolves.toStrictEqual({
          status: 'REPLAY',
          addedPoints: 0,
        });
        expect(dispatch).not.toHaveBeenCalled();
        const restored = journal.restoreIssuances({ organizationId }, owner, asOf);
        expect(restored?.reversal(award)?.balance(award)).toStrictEqual({
          netPoints: 0,
          offsets: [
            { issuanceId, ruleId: detail.ruleId, revokedAt: revokedEvidence.revokedAt, points: -3 },
          ],
        });
        expect(snapshot()).toBe(compensated);
      }
    });
    expect(readIssuance.mock.calls).toStrictEqual(Array(2).fill([organizationId, issuanceId]));
    expect(resolveFixture).toHaveBeenCalledTimes(1);
  });

  it('never redispatches a posted offset for foreign scope or changed, late or unavailable evidence', async () => {
    const { open, snapshot, owner, readIssuance, compensated } =
      await loseRevocationAcknowledgment();
    const journal = new RewardFixtureJournal(open(), fixtureEnv);
    const dispatch = jest.spyOn(journal, 'dispatchIssuance');
    const retry = (scope = award) => recoverPostedIssuanceRevocation(journal, owner, scope, asOf);
    await expect(retry()).resolves.toBeNull();
    await expect(
      runWithContext({ ...system, callerService: 'insurance-service' }, () => retry()),
    ).resolves.toBeNull();
    await runWithContext(system, async () => {
      await expect(retry({ ...award, organizationId: foreignTenant })).resolves.toBeNull();
      await expect(retry({ ...award, beneficiaryUserId: peerId })).resolves.toBeNull();
      await expect(retry(rows[1].award)).resolves.toBeNull();
      expect(readIssuance).not.toHaveBeenCalled();
      readIssuance.mockRejectedValueOnce(new Error('Owner unavailable'));
      await expect(retry()).resolves.toStrictEqual({
        status: 'REFUSED',
        reason: 'UPSTREAM_UNAVAILABLE',
      });
      const mismatches = [
        issuedEvidence,
        { ...revokedEvidence, kind: 'RENEWAL' },
        { ...revokedEvidence, verified: false },
        { ...revokedEvidence, simulated: true },
        { ...revokedEvidence, organizationId: foreignTenant },
        { ...revokedEvidence, beneficiaryUserId: peerId },
        { ...revokedEvidence, issuanceId: rows[1].award.issuanceId },
        { ...revokedEvidence, issuedAt: '2026-03-31T23:59:58Z' },
        { ...revokedEvidence, revokedAt: '2026-04-01T00:00:01Z' },
        { ...revokedEvidence, revokedAt: '2026-04-02T00:00:01Z' },
      ];
      for (const evidence of mismatches) {
        readIssuance.mockResolvedValueOnce(evidence);
        await expect(retry()).resolves.toStrictEqual({
          status: 'REFUSED',
          reason: 'SOURCE_UNCONFIRMED',
        });
      }
      expect(readIssuance.mock.calls).toStrictEqual(
        Array(mismatches.length + 1).fill([organizationId, issuanceId]),
      );
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(snapshot()).toBe(compensated);
  });

  it('withholds a revocation acknowledgment if the idle journal is unavailable or changes during confirmation', async () => {
    const { open, snapshot, owner, readIssuance, granted, compensated } =
      await loseRevocationAcknowledgment();
    const readIdlePostings = jest
      .fn()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce({ purchases: null, issuances: compensated })
      .mockReturnValueOnce({ purchases: null, issuances: granted });
    const journal = new RewardFixtureJournal({ ...open(), readIdlePostings }, fixtureEnv);
    const dispatch = jest.spyOn(journal, 'dispatchIssuance');
    const retry = () =>
      runWithContext(system, () => recoverPostedIssuanceRevocation(journal, owner, award, asOf));
    await expect(retry()).resolves.toBeNull();
    expect(readIssuance).not.toHaveBeenCalled();
    await expect(retry()).resolves.toBeNull();
    expect(readIssuance.mock.calls).toStrictEqual([[organizationId, issuanceId]]);
    expect(dispatch).not.toHaveBeenCalled();
    expect(snapshot()).toBe(compensated);
  });

  it('confirms one frozen award after losing the ISSUED acknowledgment and reopening twice', async () => {
    const { open, snapshot, issue, confirm, recover, owner, readIssuance, resolveFixture } =
      awardFixture();
    const interrupted = interruptAfterCommit(open());
    await expect(issue(issuanceId, interrupted)).resolves.toBeNull();
    expect(interrupted.saveIssuance.mock.results[0].type).toBe('throw');
    const granted = snapshot();
    expect(typeof granted).toBe('string');
    resolveFixture.mockReturnValue(null);
    readIssuance.mockClear();

    const unexpected = jest.fn(unexpectedOperation);
    const app = await openApi(unexpected);
    try {
      const rewards = app.get(RewardService);
      runWithContext(system, () =>
        rewards.restoreFixtureStatements(open(), { issuances: { owner, asOf } }),
      );
      const { checkOwner } = statements(app);
      for (const attempt of [1, 2]) {
        const journal = new RewardFixtureJournal(
          { ...open(), saveIssuance: unexpected },
          fixtureEnv,
        );
        await expect(runWithContext(system, () => confirm(award, journal))).resolves.toStrictEqual({
          status: 'REPLAY',
          addedPoints: 0,
          frozenPoints: 3,
        });
        expect(readIssuance).toHaveBeenNthCalledWith(attempt, organizationId, issuanceId);
        expect(snapshot()).toBe(granted);
        await checkOwner('0', '3');
      }
      expect(readIssuance).toHaveBeenCalledTimes(2);
      expect(resolveFixture).toHaveBeenCalledTimes(1);
      readIssuance.mockResolvedValue(revokedEvidence);
      await expect(recover()).resolves.toStrictEqual({ status: 'SIMULATED', addedPoints: -3 });
      await checkOwner('-3', '0');
      expect(unexpected).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('requires a committed award, its SYSTEM tenant, beneficiary and enabled modules before reading', async () => {
    const { open, snapshot, issue, confirm, owner, readIssuance } = awardFixture();
    await expect(runWithContext(system, () => confirm())).resolves.toBeNull();
    expect(snapshot()).toBeNull();
    expect(readIssuance).not.toHaveBeenCalled();
    await issue(issuanceId);
    const granted = snapshot();
    expect(typeof granted).toBe('string');
    readIssuance.mockClear();
    await expect(confirm()).resolves.toBeNull();
    await expect(
      runWithContext({ ...system, callerService: 'insurance-service' }, () => confirm()),
    ).resolves.toBeNull();
    await runWithContext(system, async () => {
      for (const scope of [
        { ...award, organizationId: foreignTenant },
        { ...award, beneficiaryUserId: peerId },
        { ...award, frozenPoints: 5 },
        rows[1].award,
      ]) {
        await expect(confirm(scope)).resolves.toBeNull();
      }
      const active = new RewardFixtureJournal(open(), fixtureEnv);
      for (const modules of [['insurance'], ['rewards']] as const) {
        const profile = { ...fixtureEnv.RASTA_PROVINCE_PROFILE, modules };
        const journal = new RewardFixtureJournal(open(), {
          ...fixtureEnv,
          RASTA_PROVINCE_PROFILE: profile,
        });
        await expect(confirm(award, journal)).resolves.toBeNull();
        await expect(
          recoverPostedIssuanceAward(active, { ...owner, profile }, award, asOf),
        ).resolves.toBeNull();
      }
      await expect(confirm(award, undefined, new Date('2026-03-01'))).resolves.toBeNull();
    });
    expect(readIssuance).not.toHaveBeenCalled();
    expect(snapshot()).toBe(granted);
  });

  it('withholds confirmation if insurance is disabled during the owner read', async () => {
    const { open, snapshot, confirm, readIssuance } = await postCappedAward();
    const granted = snapshot();
    const profile = {
      ...fixtureEnv.RASTA_PROVINCE_PROFILE,
      modules: [...fixtureEnv.RASTA_PROVINCE_PROFILE.modules],
    };
    const journal = new RewardFixtureJournal(open(), {
      ...fixtureEnv,
      RASTA_PROVINCE_PROFILE: profile,
    });
    readIssuance.mockClear().mockImplementationOnce(async () => {
      profile.modules = ['parts', 'rewards'];
      return issuedEvidence;
    });
    await expect(runWithContext(system, () => confirm(award, journal))).resolves.toBeNull();
    expect(readIssuance).toHaveBeenCalledTimes(1);
    expect(snapshot()).toBe(granted);
  });

  it('refuses unavailable, foreign or revoked evidence and stale ISSUED after an offset', async () => {
    const { snapshot, confirm, recover, readIssuance, resolveFixture } = await postCappedAward();
    const granted = snapshot();
    const refused = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
    const retry = () => runWithContext(system, () => confirm());
    readIssuance.mockRejectedValueOnce(new Error('Owner unavailable'));
    await expect(retry()).resolves.toStrictEqual({
      status: 'REFUSED',
      reason: 'UPSTREAM_UNAVAILABLE',
    });
    for (const evidence of [
      { ...issuedEvidence, organizationId: foreignTenant },
      { ...issuedEvidence, beneficiaryUserId: peerId },
      { ...issuedEvidence, issuanceId: rows[1].award.issuanceId },
      { ...issuedEvidence, verified: false },
      { ...issuedEvidence, simulated: true },
      { ...issuedEvidence, issuedAt: '2026-04-01T00:00:00Z' },
      revokedEvidence,
    ]) {
      readIssuance.mockResolvedValueOnce(evidence);
      await expect(retry()).resolves.toStrictEqual(refused);
      expect(snapshot()).toBe(granted);
    }

    // Another recovery commits an offset while the owner lookup is in flight.
    readIssuance.mockImplementationOnce(async () => {
      await recover();
      return issuedEvidence;
    });
    await expect(retry()).resolves.toBeNull();
    const compensated = snapshot();
    expect(compensated).not.toBe(granted);
    readIssuance.mockClear().mockResolvedValue(issuedEvidence);
    await expect(retry()).resolves.toStrictEqual(refused);
    readIssuance.mockRejectedValueOnce(new Error('Owner unavailable'));
    await expect(retry()).resolves.toStrictEqual({
      status: 'REFUSED',
      reason: 'UPSTREAM_UNAVAILABLE',
    });
    expect(readIssuance.mock.calls).toStrictEqual(Array(2).fill([organizationId, issuanceId]));
    expect(resolveFixture).toHaveBeenCalledTimes(1);
    expect(snapshot()).toBe(compensated);
  });

  it('does not turn a stale posted award into a pre-award cancellation', async () => {
    const { snapshot, recover } = await postCappedAward();
    const emptyDirectory = createPendingFixtureDirectory();
    try {
      const empty = openPendingFixtureStore(emptyDirectory);
      // Only the first read sees the old award. The durable head no longer has it.
      const readIssuances = jest.fn(empty.readIssuances).mockReturnValueOnce(snapshot());
      await expect(recover({ ...empty, readIssuances })).resolves.toBeNull();
      expect(runWithContext(system, () => empty.readIssuances(organizationId))).toBeNull();
    } finally {
      rmSync(emptyDirectory, { recursive: true, force: true });
    }
  });

  it('refuses issuance signals through the posted revocation path', async () => {
    const { open, snapshot, owner, readIssuance } = await postCappedAward();
    const granted = snapshot();
    const journal = new RewardFixtureJournal(open(), fixtureEnv);
    await expect(
      runWithContext(system, () =>
        journal.dispatchIssuance({ organizationId, issuanceId, status: 'ISSUED' }, asOf, {
          owner,
          postedBeneficiaryUserId: userId,
        }),
      ),
    ).resolves.toBeNull();
    expect(readIssuance).toHaveBeenCalledTimes(1);
    expect(snapshot()).toBe(granted);
  });

  it('recovers only the frozen credit after the award rule is disabled', async () => {
    const unexpected = jest.fn(unexpectedOperation);
    const app = await openApi(unexpected);
    try {
      const { open, snapshot, issue, recover, owner, readIssuance, resolveFixture } =
        await postCappedAward();
      const rewards = app.get(RewardService);
      runWithContext(system, () =>
        rewards.restoreFixtureStatements(open(), { issuances: { owner, asOf } }),
      );
      const { statement, checkOwner } = statements(app);
      const granted = snapshot();
      await checkOwner('0', '3');

      const checkRefusals = async (): Promise<void> => {
        const before = snapshot();
        readIssuance.mockRejectedValueOnce(new Error('Owner unavailable'));
        await expect(recover()).resolves.toStrictEqual({
          status: 'REFUSED',
          reason: 'UPSTREAM_UNAVAILABLE',
        });
        expect(snapshot()).toBe(before);
        for (const evidence of [
          issuedEvidence,
          { ...revokedEvidence, organizationId: foreignTenant },
          { ...revokedEvidence, beneficiaryUserId: peerId },
          { ...revokedEvidence, revokedAt: '2026-04-03T00:00:00Z' },
        ]) {
          readIssuance.mockResolvedValueOnce(evidence);
          await expect(recover()).resolves.toStrictEqual({
            status: 'REFUSED',
            reason: 'SOURCE_UNCONFIRMED',
          });
          expect(snapshot()).toBe(before);
        }
      };
      await checkRefusals();
      await checkOwner('0', '3');
      await expect(recover()).resolves.toStrictEqual({ status: 'SIMULATED', addedPoints: -3 });
      const compensated = snapshot();
      expect(compensated).not.toBe(granted);
      await checkOwner('-3', '0');
      await checkRefusals();
      await expect(recover()).resolves.toStrictEqual({ status: 'REPLAY', addedPoints: 0 });
      expect(snapshot()).toBe(compensated);
      expect(resolveFixture).toHaveBeenCalledTimes(1);

      // The next month has an unused cap. Only the disabled rule prevents this award.
      const next = { ...issuedEvidence, ...rows[1].award, issuedAt: '2026-04-01T12:00:00Z' };
      readIssuance.mockResolvedValue(next);
      const excluded = { status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' };
      await expect(issue(next.issuanceId)).resolves.toStrictEqual(excluded);
      expect(resolveFixture).toHaveBeenLastCalledWith(next);
      const afterExclusion = snapshot();
      await expect(issue(next.issuanceId)).resolves.toStrictEqual(excluded);
      expect(resolveFixture).toHaveBeenCalledTimes(2);
      expect(snapshot()).toBe(afterExclusion);
      await statement('owner')
        .send({ issuanceId: next.issuanceId })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, { source: 'FIXTURE', statement: null });
      await checkOwner('-3', '0');
      expect(unexpected).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('freezes one capped grant and compensates it once across consumer restarts', async () => {
    const unexpected = jest.fn(unexpectedOperation);
    const app = await openApi(unexpected);
    try {
      const rewards = app.get(RewardService);
      const prisma = app.get(PrismaService);
      expect(rewards.grantsEnabled).toBe(false);
      expect(rewards.grantsAvailable).toBe(false);

      const issued = { organizationId, issuanceId, status: 'ISSUED' };
      const revoked = { ...issued, status: 'REVOKED' };
      const { revokedAt } = revokedEvidence;
      let cancelled = false;
      const callers: unknown[] = [];
      const readIssuance = jest.fn(async (tenant: string, id: string): Promise<unknown> => {
        callers.push(tryGetContext());
        if (tenant !== organizationId || id !== issuanceId) return null;
        return cancelled ? revokedEvidence : issuedEvidence;
      });
      const owner = { profile: fixtureEnv.RASTA_PROVINCE_PROFILE, readIssuance };
      const resolveFixture = jest.fn(
        missedAwards(new Set(), [rows[0]], undefined, openingUsage).resolveFixture,
      );
      const open = () => openPendingFixtureStore(directory);
      const journal = () => new RewardFixtureJournal(open(), fixtureEnv);
      // The API keeps one independent reader while every delivery reopens the durable store.
      runWithContext(system, () =>
        rewards.restoreFixtureStatements(open(), { issuances: { owner, asOf } }),
      );
      async function deliver(signal: typeof issued): Promise<HandlerOutcome> {
        const consumer = new RewardTriggerConsumer(
          unexpected,
          prisma,
          rewards,
          { maintenanceRequest: unexpected, usageRecord: unexpected, statement: unexpected },
          { owner, resolveFixture, journal: journal() },
        );
        try {
          await consumer.onModuleInit();
          return await runWithContext(system, () => consumer.handleIssuance(signal, asOf));
        } finally {
          await consumer.stop();
        }
      }
      const snapshot = () => runWithContext(system, () => open().readIssuances(organizationId));
      const { statement, checkOwner } = statements(app);
      const checkIsolation = async (): Promise<void> => {
        const foreign = await statement('foreign').send({ issuanceId }).expect(403);
        for (const field of [
          issuanceId,
          userId,
          'originalPoints',
          'compensationPoints',
          'remainingPoints',
        ]) {
          expect(foreign.text).not.toContain(field);
        }
        await statement('peer')
          .send({ issuanceId })
          .expect('Cache-Control', 'private, no-store')
          .expect(200, { source: 'FIXTURE', statement: null });
      };

      await expect(deliver(issued)).resolves.toBeUndefined();
      resolveFixture.mockReturnValue(null);
      const granted = snapshot();
      expect(granted).toEqual(expect.any(String));
      await checkOwner('0', '3');
      await checkIsolation();
      expect(readIssuance).toHaveBeenCalledTimes(1);
      await expect(deliver(issued)).resolves.toBe('SKIPPED');
      expect(snapshot()).toBe(granted);

      cancelled = true;
      await expect(deliver(revoked)).resolves.toBeUndefined();
      const compensated = snapshot();
      expect(compensated).not.toBe(granted);
      await checkOwner('-3', '0');
      await expect(deliver(revoked)).resolves.toBe('SKIPPED');
      expect(snapshot()).toBe(compensated);
      await expect(deliver(issued)).rejects.toMatchObject({
        reason: DLQ_REASONS.SOURCE_UNCONFIRMED,
      });

      const awards = runWithContext(
        system,
        () =>
          journal()
            .restoreIssuances({ organizationId }, owner, asOf)
            ?.checkpoint({ organizationId })?.awards,
      );
      expect(awards).toMatchObject([
        {
          grant: { ...award, points: 5, periodKey: '2026-03', periodCap: 5, opening: openingUsage },
          evidence: {
            original: { ...award, frozenPoints: 3 },
            offsets: [{ ...award, revokedAt, points: -3 }],
          },
        },
      ]);
      await request(app.getHttpServer()).post(statementPath).send({ issuanceId }).expect(401);
      await statement('auditor').send({ issuanceId }).expect(403);
      await checkIsolation();
      await statement('peer').send({ issuanceId, beneficiaryUserId: userId }).expect(400);
      await checkOwner('-3', '0');
      expect(snapshot()).toBe(compensated);
      expect(readIssuance.mock.calls).toEqual(Array(5).fill([organizationId, issuanceId]));
      expect(callers).toEqual(Array(5).fill(system));
      expect(resolveFixture).toHaveBeenCalledTimes(1);
      expect(rewards.grantsEnabled).toBe(false);
      expect(rewards.grantsAvailable).toBe(false);
      expect(unexpected).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
