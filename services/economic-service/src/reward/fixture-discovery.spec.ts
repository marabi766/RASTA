import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import { runWithContext } from '@rasta/nest-common';
import {
  asOf,
  backlog,
  fixtureEnv as env,
  missedAwards,
  organizationId,
  owner,
  points,
  retainedRecord,
  rows,
  start,
  system,
} from '../../test/reward-fixture-recovery.fixture';
import { LedgerService } from '../ledger/ledger.service';
import { PrismaService } from '../prisma/prisma.service';
import { ENV } from '../tokens';
import { WalletService } from '../wallet/wallet.service';
import { RewardFixtureJournal } from './fixture-journal';
import {
  type FixtureEnv,
  type FixtureHistoryScan,
  type LocalRecoveryResult,
  recoverPendingFixtures,
  RewardFixtureRecovery,
} from './fixture-recovery';
import { createPendingFixtureDirectory, openPendingFixtureStore } from './fixture-store';
import {
  IssuancePostingFixtureStore,
  IssuancePostingSimulation,
} from './issuance-posting-simulation';
import { PurchasePostingSimulation } from './purchase-posting-simulation';
import { RewardService } from './reward.service';

const other = 'ORG-TEST-SECOND';
const province = { provinceId: 'second', modules: ['insurance', 'rewards'] } as const;
const local = { ...env, RASTA_PROVINCE_PROFILE: province };
const permitted = [
  { organizationId, env },
  { organizationId: other, env: local },
];
const scan = { asOf, purchaseLimit: 1, issuanceLimit: 1 };
const beforeReversal = new Date('2026-03-31T23:59:59Z');
type Scope = LocalRecoveryResult['scopes'][number];

function firstScope(
  stopReason: Scope['stopReason'],
  purchases: Scope['streams']['purchases'] = stopReason,
  issuances: Scope['streams']['issuances'] = stopReason,
): Scope {
  return {
    organizationId,
    provinceId: env.RASTA_PROVINCE_PROFILE.provinceId,
    stopReason,
    streams: { purchases, issuances },
  };
}

const secondScope: Scope = {
  organizationId: other,
  provinceId: province.provinceId,
  stopReason: 'EXHAUSTED',
  streams: { purchases: 'DISABLED', issuances: 'EXHAUSTED' },
};
const inScope = (id: string, operation: () => Promise<void>): Promise<void> =>
  runWithContext({ ...system, organizationId: id }, operation);

describe('bounded local reward recovery after restart', () => {
  let directory: string;
  const open = () => openPendingFixtureStore(directory);
  beforeEach(() => {
    directory = createPendingFixtureDirectory();
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  function stageIssuance(id: string): void {
    runWithContext({ ...system, organizationId: id }, () => {
      const signal = { organizationId: id, issuanceId: rows[0].award.issuanceId, status: 'ISSUED' };
      const batch = { ...start, organizationId: id, purchases: [], issuances: [signal] };
      expect(new RewardFixtureJournal(open(), local).stage(batch, asOf)).toBe(true);
    });
  }

  function secondRecovery(
    profile: IssuancePostingFixtureStore['owner']['profile'] = province,
  ): RewardFixtureRecovery {
    const source = missedAwards(undefined, [
      { ...rows[0], award: { ...rows[0].award, organizationId: other } },
    ]);
    const { ruleId, points, periodKey } = source.detail;
    const postings = new IssuancePostingFixtureStore(
      { profile, readIssuance: source.readIssuance },
      ({ beneficiaryUserId, issuedAt, kind }) => ({
        rule: {
          organizationId: other,
          ruleId,
          source: 'FIXTURE',
          status: 'ACTIVE',
          kind,
          validFrom: issuedAt,
          validTo: null,
          points,
          periodType: 'MONTH',
          periodCap: points,
        },
        usage: { organizationId: other, beneficiaryUserId, ruleId, periodKey, usedPoints: 0 },
      }),
    );
    return new RewardFixtureRecovery(source.purchases, new IssuancePostingSimulation(postings));
  }

  function reopen(
    fixture: ReturnType<typeof missedAwards>,
    journal: RewardFixtureJournal,
  ): RewardFixtureRecovery | null {
    fixture.reopenPurchases(journal);
    const restored = journal.restoreIssuances(
      { organizationId },
      fixture.issuanceStore.owner,
      asOf,
      fixture.resolveFixture,
    );
    return (
      restored &&
      new RewardFixtureRecovery(fixture.purchases, new IssuancePostingSimulation(restored))
    );
  }

  async function deliver(partial?: Set<string>): Promise<ReturnType<typeof missedAwards>> {
    const fixture = missedAwards(partial);
    const { purchases, issuances } = fixture.batch;
    await inScope(organizationId, async () => {
      const journal = new RewardFixtureJournal(open(), env);
      expect(journal.stage({ organizationId, purchases, issuances }, beforeReversal)).toBe(true);
      expect(await journal.resume({ organizationId }, fixture.recovery)).toMatchObject({
        acknowledged: true,
      });
      expect(open().read(organizationId)).toBeNull();
    });
    expect(fixture.query).not.toHaveBeenCalled();
    fixture.readIssuance.mockClear();
    return fixture;
  }

  const saved = () =>
    runWithContext(system, () => {
      const store = open();
      return {
        pending: store.read(organizationId),
        purchases: store.readPurchases(organizationId),
        issuances: store.readIssuances(organizationId),
      };
    });

  function expectReversedOnce(fixture: ReturnType<typeof missedAwards>): void {
    runWithContext(system, () => {
      const journal = new RewardFixtureJournal(open(), env);
      const purchases = journal.restorePurchases({ organizationId }, fixture.db);
      const issuances = journal.restoreIssuances(
        { organizationId },
        fixture.issuanceStore.owner,
        asOf,
      );
      for (const { purchase, award } of rows) {
        const order = purchases?.reversal(purchase)?.balance(purchase);
        const issuance = issuances?.reversal(award)?.balance(award);
        expect(order?.compensations).toHaveLength(1);
        expect(order?.netPoints).toBe(0n);
        expect(issuance?.offsets).toHaveLength(1);
        expect(issuance?.netPoints).toBe(0);
      }
    });
  }

  it('finds late reversals beside a pending delivery and resumes the pinned scan across restarts', async () => {
    const fixture = await deliver();
    stageIssuance(other);
    const options = {
      permitted: [permitted[0]],
      inScope,
      maxPagesPerScope: 1,
      scan,
      restore: (id: string, journal: RewardFixtureJournal) =>
        id === other ? secondRecovery() : reopen(fixture, journal),
    };
    expect(await recoverPendingFixtures(open(), { ...options, permitted })).toEqual({
      scopes: [firstScope('BUDGET_EXHAUSTED'), secondScope],
      unavailable: 0,
    });
    expect(saved().pending).toEqual(expect.any(String));
    expect(fixture.readIssuance.mock.calls).toEqual([[organizationId, rows[0].award.issuanceId]]);
    const exhausted = { scopes: [firstScope('EXHAUSTED')], unavailable: 0 };
    // The second pass must keep the original cursor and cutoff.
    expect(
      await recoverPendingFixtures(open(), {
        ...options,
        scan: { asOf: beforeReversal },
      }),
    ).toEqual(exhausted);
    expect(fixture.readIssuance.mock.calls).toEqual(
      rows.map(({ award }) => [organizationId, award.issuanceId]),
    );
    const finished = saved();
    expect(finished.pending).toBeNull();
    expect(await recoverPendingFixtures(open(), { ...options, scan: { asOf } })).toEqual(exhausted);
    expect(saved()).toEqual(finished);
    expect(fixture.resolveSettlement).toHaveBeenCalledTimes(rows.length);
    expectReversedOnce(fixture);
  });

  it('leaves a concurrent arrival untouched when an idle scope loses its scan claim', async () => {
    const fixture = await deliver();
    const before = saved();
    let delivery: string | null = null;
    const result = await recoverPendingFixtures(open(), {
      permitted,
      inScope,
      maxPagesPerScope: 1,
      scan,
      restore(_, journal) {
        const recovery = reopen(fixture, journal);
        const purchases = [retainedRecord(backlog[2].purchase)];
        const arrival = new RewardFixtureJournal(open(), env);
        if (arrival.stage({ organizationId, purchases, issuances: [] }, asOf))
          delivery = open().read(organizationId);
        return recovery;
      },
    });
    expect(result).toEqual({ scopes: [firstScope('FAILED')], unavailable: 0 });
    expect(delivery).toEqual(expect.any(String));
    expect(saved()).toEqual({ ...before, pending: delivery });
    expect(fixture.query).not.toHaveBeenCalled();
    expect(fixture.readIssuance).not.toHaveBeenCalled();
  });

  it('retains a failed checkpoint, completes the next province and resumes only the missing page', async () => {
    const fixture = missedAwards();
    const options = { permitted, inScope, maxPagesPerScope: 1 };
    runWithContext(system, () => {
      expect(new RewardFixtureJournal(open(), env).stage(fixture.batch, asOf)).toBe(true);
    });
    expect(
      await recoverPendingFixtures(open(), { ...options, restore: () => fixture.recovery }),
    ).toEqual({
      scopes: [firstScope('BUDGET_EXHAUSTED')],
      unavailable: 0,
    });
    const read = () => runWithContext(system, () => open().read(organizationId));
    const checkpoint = read();
    expect(checkpoint).not.toBeNull();
    fixture.readIssuance.mockClear();

    stageIssuance(other);
    const result = await recoverPendingFixtures(open(), {
      ...options,
      restore(id) {
        if (id === organizationId) throw new Error('private owner failure');
        return secondRecovery();
      },
    });
    expect(result).toEqual({
      scopes: [firstScope('FAILED'), secondScope],
      unavailable: 0,
    });
    expect(read()).toBe(checkpoint);
    expect(fixture.readIssuance).not.toHaveBeenCalled();
    runWithContext({ ...system, organizationId: other }, () => {
      expect(open().read(other)).toBeNull();
      expect(open().readIssuances(other)).toEqual(expect.any(String));
    });

    const restore = jest.fn((_: string, journal: RewardFixtureJournal) => {
      return reopen(fixture, journal);
    });
    expect(await recoverPendingFixtures(open(), { ...options, restore })).toEqual({
      scopes: [firstScope('EXHAUSTED')],
      unavailable: 0,
    });
    expect(read()).toBeNull();
    expect(fixture.readIssuance.mock.calls).toEqual([[organizationId, rows[1].award.issuanceId]]);
    expect(fixture.resolveSettlement).toHaveBeenCalledTimes(rows.length);
    expect(await recoverPendingFixtures(open(), { ...options, restore })).toEqual({
      scopes: [],
      unavailable: 0,
    });
    expect(restore).toHaveBeenCalledTimes(1);
  });

  describe('bounded recovery on the same local worker', () => {
    const modules: TestingModule[] = [];
    const idle = { scopes: [], unavailable: 0 };
    const stopped = (...reasons: Parameters<typeof firstScope>) => ({
      scopes: [firstScope(...reasons)],
      unavailable: 0,
    });

    async function worker(
      recovery?: RewardFixtureRecovery,
      settings: FixtureEnv = env,
      fallback?: ReturnType<typeof missedAwards>,
    ): Promise<RewardService> {
      const localModule = await Test.createTestingModule({
        providers: [
          RewardService,
          { provide: ENV, useValue: settings },
          { provide: PrismaService, useValue: {} },
          { provide: LedgerService, useValue: {} },
          { provide: WalletService, useValue: {} },
          ...(recovery ? [{ provide: RewardFixtureRecovery, useValue: recovery }] : []),
          ...(fallback
            ? [
                { provide: PurchasePostingSimulation, useValue: fallback.purchases },
                { provide: IssuancePostingSimulation, useValue: fallback.issuances },
              ]
            : []),
        ],
      }).compile();
      modules.push(localModule);
      return localModule.get(RewardService);
    }

    afterEach(async () => {
      for (const localModule of modules.splice(0)) await localModule.close();
    });

    function readersFor(
      fixture: ReturnType<typeof missedAwards>,
    ): Parameters<RewardService['startLocalFixtures']>[2] {
      return {
        purchases: fixture.db,
        issuances: { owner: fixture.issuanceStore.owner, asOf },
      };
    }

    function expectStatements(
      service: RewardService,
      net: { purchase: number; issuance: number },
      sources = rows,
    ): void {
      runWithContext(owner, () => {
        for (const { purchase, award } of sources) {
          expect(service.myPurchaseStatement(purchase.orderId)).toStrictEqual({
            originalPoints: String(points),
            compensationPoints: String(net.purchase - points),
            netPoints: String(net.purchase),
          });
          expect(service.myIssuanceStatement(award.issuanceId)).toStrictEqual({
            originalPoints: String(points),
            compensationPoints: String(net.issuance - points),
            remainingPoints: String(net.issuance),
          });
        }
      });
    }

    function expectDenied(service: RewardService): void {
      const forbidden = expect.objectContaining({ code: 'FORBIDDEN' });
      expect(() => service.myPurchaseStatement(rows[0].purchase.orderId)).toThrow(forbidden);
      expect(() => service.myIssuanceStatement(rows[0].award.issuanceId)).toThrow(forbidden);
      expect(() => service.myPurchaseHistory({})).toThrow(forbidden);
      expect(() => service.myIssuanceHistory({})).toThrow(forbidden);
    }

    function expectPrivateReads(service: RewardService): void {
      runWithContext(owner, () => {
        expect(service.myPurchaseHistory({}).items).toHaveLength(rows.length);
        expect(service.myIssuanceHistory({}).history).toHaveLength(rows.length);
      });
      runWithContext({ ...owner, userId: 'USR-TEST-PEER' }, () => {
        expect(service.myPurchaseStatement(rows[0].purchase.orderId)).toBeNull();
        expect(service.myIssuanceStatement(rows[0].award.issuanceId)).toBeNull();
        expect(service.myPurchaseHistory({}).items).toEqual([]);
        expect(service.myIssuanceHistory({}).history).toEqual([]);
      });
      runWithContext({ ...owner, organizationId: other }, () => expectDenied(service));
    }

    it('opens drained statements on a fresh service without scanning or sharing them', async () => {
      const delivered = await deliver();
      const before = saved();
      const fresh = missedAwards();
      const service = await worker(fresh.recovery);
      const store = open();
      const discover = jest.spyOn(store, 'recoveryCandidate');
      const result = await runWithContext(system, () =>
        service.startLocalFixtures(store, 1, readersFor(fresh)),
      );
      expect(result).toStrictEqual(idle);
      expectStatements(service, { purchase: points, issuance: points });
      expectPrivateReads(service);
      expect(saved()).toEqual(before);
      expect(discover).toHaveBeenCalledTimes(1);
      expect(fresh.query).not.toHaveBeenCalled();
      expect(fresh.readIssuance).not.toHaveBeenCalled();
      expect(fresh.resolveSettlement).not.toHaveBeenCalled();

      // Another worker commits the late reversals. The original readers stay live.
      const writer = await worker(delivered.recovery);
      await inScope(organizationId, async () => {
        expect(await writer.reconcilePostedFixtures(open(), 1, { asOf })).toStrictEqual(
          stopped('EXHAUSTED'),
        );
      });
      expectStatements(service, { purchase: 0, issuance: 0 });
      expectReversedOnce(delivered);
    });

    it('restarts from drained postings and exposes only committed offline reversals across pages', async () => {
      const fixture = await deliver();
      expect(saved().pending).toBeNull();
      const restart = async (request: FixtureHistoryScan) => {
        const store = open();
        const recovery = runWithContext(system, () =>
          reopen(fixture, new RewardFixtureJournal(store, env)),
        );
        if (!recovery) throw new Error('Missing fixture recovery');
        const service = await worker(recovery);
        const discover = jest.spyOn(store, 'recoveryCandidate');
        const result = await runWithContext(system, () =>
          service.restartLocalFixtures(store, 1, request, readersFor(fixture)),
        );
        return { service, result, discover };
      };

      const first = await restart(scan);
      expect(first.result).toStrictEqual(stopped('BUDGET_EXHAUSTED'));
      const paused = saved();
      expect(paused.pending).toEqual(expect.any(String));
      const queries = fixture.query.mock.calls.length;
      expectStatements(first.service, { purchase: 0, issuance: 0 }, rows.slice(0, 1));
      expectStatements(first.service, { purchase: points, issuance: points }, rows.slice(1));
      expectPrivateReads(first.service);
      expect(first.discover).toHaveBeenCalledTimes(1);
      expect(fixture.query).toHaveBeenCalledTimes(queries);
      expect(fixture.readIssuance.mock.calls).toEqual([[organizationId, rows[0].award.issuanceId]]);
      expect(saved()).toEqual(paused);

      // The persisted scan must finish at its original cutoff, even on a new worker.
      const second = await restart({ asOf: beforeReversal });
      expect(second.result).toStrictEqual(stopped('EXHAUSTED'));
      const finished = saved();
      expect(finished.pending).toBeNull();
      expectStatements(second.service, { purchase: 0, issuance: 0 });
      expectStatements(first.service, { purchase: 0, issuance: 0 });
      expectPrivateReads(second.service);
      expect(second.discover).toHaveBeenCalledTimes(1);
      expect(fixture.readIssuance.mock.calls).toEqual(
        rows.map(({ award }) => [organizationId, award.issuanceId]),
      );

      const repeated = await restart({ asOf });
      expect(repeated.result).toStrictEqual(stopped('EXHAUSTED'));
      expectStatements(repeated.service, { purchase: 0, issuance: 0 });
      expect(saved()).toEqual(finished);
      expect(fixture.resolveSettlement).toHaveBeenCalledTimes(rows.length);
      expectReversedOnce(fixture);
    });

    it.each(['unavailable', 'invalid', 'failed'])(
      'closes restored statements on %s replacement until a healthy retry',
      async (failure) => {
        const fixture = await deliver();
        const service = await worker(fixture.recovery, env, fixture);
        const readers = readersFor(fixture);
        const store = open();
        const startReader = () =>
          runWithContext(system, () => service.startLocalFixtures(store, 1, readers));
        const restart = () =>
          runWithContext(system, () => service.restartLocalFixtures(store, 1, { asOf }, readers));
        // A missing tenant registration would fall back to these live simulations.
        expectStatements(service, { purchase: points, issuance: points });
        expect(await startReader()).toStrictEqual(idle);
        expectStatements(service, { purchase: points, issuance: points });
        const before = saved();

        if (failure === 'unavailable') {
          jest.spyOn(store, 'recoveryCandidate').mockReturnValueOnce(undefined);
          expect(await startReader()).toStrictEqual({ scopes: [], unavailable: 1 });
        } else if (failure === 'invalid') {
          expect(
            await runWithContext(system, () =>
              service.restartLocalFixtures(store, 0, scan, readers),
            ),
          ).toBeNull();
        } else {
          jest
            .spyOn(fixture.recovery, 'runJournalOutcome')
            .mockRejectedValueOnce(new Error('private'));
          expect(await restart()).toStrictEqual(stopped('FAILED'));
        }
        runWithContext(owner, () => expectDenied(service));
        expect(saved()).toMatchObject({ purchases: before.purchases, issuances: before.issuances });

        if (failure !== 'failed') {
          expect(await startReader()).toStrictEqual(idle);
          expectStatements(service, { purchase: points, issuance: points });
        }
        expect(await restart()).toStrictEqual(stopped('EXHAUSTED'));
        expectStatements(service, { purchase: 0, issuance: 0 });
        runWithContext(owner, () => {
          expect(service.myPurchaseHistory({}).items).toHaveLength(rows.length);
          expect(service.myIssuanceHistory({}).history).toHaveLength(rows.length);
        });
        expectReversedOnce(fixture);
      },
    );

    it('retains an omitted reader only across successful starts on the same store', async () => {
      const fixture = await deliver();
      const service = await worker(fixture.recovery);
      const store = open();
      const { purchases, issuances } = readersFor(fixture);
      await inScope(organizationId, async () => {
        expect(await service.startLocalFixtures(store, 1, { purchases })).toStrictEqual(idle);
        expect(await service.startLocalFixtures(store, 1, { issuances })).toStrictEqual(idle);
        expectStatements(service, { purchase: points, issuance: points });
        expect(await service.startLocalFixtures(store, 0, { purchases })).toBeNull();
        runWithContext(owner, () => expectDenied(service));
        expect(await service.startLocalFixtures(store, 1, { purchases })).toStrictEqual(idle);
        runWithContext(owner, () => {
          expect(service.myPurchaseHistory({}).items).toHaveLength(rows.length);
          const forbidden = expect.objectContaining({ code: 'FORBIDDEN' });
          expect(() => service.myIssuanceStatement(rows[0].award.issuanceId)).toThrow(forbidden);
          expect(() => service.myIssuanceHistory({})).toThrow(forbidden);
        });
      });
    });

    it('isolates a failed replacement from another tenant and an older startup', async () => {
      const fixture = await deliver();
      const service = await worker(fixture.recovery);
      const store = open();
      const readers = readersFor(fixture);
      const startReader = (budget: number) => service.startLocalFixtures(store, budget, readers);
      expect(await runWithContext(system, () => startReader(1))).toStrictEqual(idle);
      await inScope(other, async () => {
        const journal = new RewardFixtureJournal(store, env);
        const signal = { ...fixture.batch.issuances[0], organizationId: other };
        const batch = { organizationId: other, purchases: [], issuances: [signal] };
        expect(journal.stage(batch, beforeReversal)).toBe(true);
        expect(
          await journal.resume(
            { organizationId: other },
            secondRecovery(env.RASTA_PROVINCE_PROFILE),
          ),
        ).toMatchObject({ acknowledged: true });
        expect(await startReader(1)).toStrictEqual(idle);
      });
      const expectOtherAward = () =>
        runWithContext({ ...owner, organizationId: other }, () => {
          expect(service.myIssuanceStatement(rows[0].award.issuanceId)).toMatchObject({
            remainingPoints: String(points),
          });
          expect(service.myIssuanceStatement(rows[1].award.issuanceId)).toBeNull();
          expect(service.myIssuanceHistory({}).history).toHaveLength(1);
        });
      expectOtherAward();
      await expect(runWithContext(owner, () => startReader(0))).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expectStatements(service, { purchase: points, issuance: points });

      const older = runWithContext(system, () => startReader(1));
      runWithContext(owner, () => expectDenied(service));
      const replacement = runWithContext(system, () => startReader(0));
      expect(await replacement).toBeNull();
      expect(await older).toStrictEqual(idle);
      runWithContext(owner, () => expectDenied(service));
      expectOtherAward();
    });

    it.each(['startup', 'restart'])('keeps readers closed on failed %s', async (operation) => {
      const fixture = await deliver();
      const service = await worker(fixture.recovery);
      const store = open();
      const startup = (budget: number) =>
        runWithContext(system, () =>
          operation === 'restart'
            ? service.restartLocalFixtures(store, budget, scan, readersFor(fixture))
            : service.startLocalFixtures(store, budget, readersFor(fixture)),
        );
      runWithContext(system, () => {
        const journal = new RewardFixtureJournal(store, env);
        expect(journal.startScan(start, asOf, fixture.recovery)).toBe(true);
      });
      const before = saved();
      expect(await startup(0)).toBeNull();
      runWithContext(owner, () => expectDenied(service));

      jest.spyOn(store, 'recoveryCandidate').mockReturnValueOnce(undefined);
      expect(await startup(1)).toStrictEqual({ scopes: [], unavailable: 1 });
      runWithContext(owner, () => expectDenied(service));

      jest.spyOn(fixture.recovery, 'runJournalOutcome').mockRejectedValueOnce(new Error('private'));
      expect(await startup(1)).toStrictEqual(stopped('FAILED'));
      runWithContext(owner, () => expectDenied(service));
      expect(saved()).toEqual(before);
      expect(await startup(1)).toStrictEqual(stopped('BUDGET_EXHAUSTED'));
      expect(saved().pending).toEqual(expect.any(String));
      expect(await startup(1)).toStrictEqual(stopped('EXHAUSTED'));
      expectStatements(service, { purchase: 0, issuance: 0 });
      expectReversedOnce(fixture);
    });

    it('resumes a queued delivery promoted on the last startup page, then stays idle', async () => {
      const fixture = missedAwards();
      const { batch, recovery, readIssuance } = fixture;
      const service = await worker(recovery);
      const store = open();
      const resume = () => runWithContext(system, () => service.resumePendingFixtures(store, 1));
      runWithContext(system, () => {
        const journal = new RewardFixtureJournal(store, env);
        expect(journal.stage({ ...batch, issuances: [], purchaseLimit: rows.length }, asOf)).toBe(
          true,
        );
        expect(journal.stage({ ...batch, purchases: [] }, asOf)).toBe(true);
      });
      const startup = recoverPendingFixtures(store, {
        permitted,
        inScope,
        maxPagesPerScope: 1,
        restore: () => recovery,
      });
      expect(await resume()).toEqual(stopped('RETRY', 'PENDING', 'PENDING'));
      expect(await startup).toEqual(stopped('BUDGET_EXHAUSTED'));
      expect(readIssuance).not.toHaveBeenCalled();
      expect(saved().pending).toEqual(expect.any(String));

      const pages = jest.spyOn(fixture.issuances, 'reconcileTenant');
      const first = resume();
      expect(await resume()).toEqual(stopped('RETRY', 'PENDING', 'PENDING'));
      // The next batch still scans the first batch's purchases one at a time.
      expect(await first).toEqual(stopped('BUDGET_EXHAUSTED'));
      expect(pages).toHaveBeenCalledTimes(1);
      expect(saved().pending).toEqual(expect.any(String));
      expect(await resume()).toEqual(stopped('EXHAUSTED'));
      const drained = saved();
      expect(drained.pending).toBeNull();
      expect(await resume()).toEqual(idle);
      expect(saved()).toEqual(drained);
      expect(pages).toHaveBeenCalledTimes(2);
      expect(fixture.resolveSettlement).toHaveBeenCalledTimes(rows.length);
      expectReversedOnce(fixture);
    });

    it('checks drained postings only on request and compensates each late refund and cancellation once', async () => {
      const fixture = await deliver();
      const service = await worker(fixture.recovery);
      const store = open();
      const delivered = saved();
      await inScope(organizationId, async () => {
        expect(await service.resumePendingFixtures(store, 1)).toStrictEqual(idle);
        expect(saved()).toEqual(delivered);
        expect(fixture.query).not.toHaveBeenCalled();
        expect(fixture.readIssuance).not.toHaveBeenCalled();

        expect(await service.reconcilePostedFixtures(store, 1, scan)).toStrictEqual(
          stopped('BUDGET_EXHAUSTED'),
        );
        expect(saved().pending).toEqual(expect.any(String));
        expect(fixture.readIssuance.mock.calls).toEqual([
          [organizationId, rows[0].award.issuanceId],
        ]);
        // A second request must finish the pinned page at its original cutoff.
        expect(
          await service.reconcilePostedFixtures(store, 1, { asOf: beforeReversal }),
        ).toStrictEqual(stopped('EXHAUSTED'));
        expect(fixture.readIssuance.mock.calls).toEqual(
          rows.map(({ award }) => [organizationId, award.issuanceId]),
        );
        const finished = saved();
        expect(finished.pending).toBeNull();
        expectReversedOnce(fixture);

        expect(await service.reconcilePostedFixtures(store, 1, { asOf })).toStrictEqual(
          stopped('EXHAUSTED'),
        );
        expect(await service.resumePendingFixtures(store, 1)).toStrictEqual(idle);
        expect(saved()).toEqual(finished);
      });
      expect(fixture.resolveSettlement).toHaveBeenCalledTimes(rows.length);
      expectReversedOnce(fixture);
    });

    it('holds a late partial refund until complete without reopening cancelled issuances', async () => {
      const partial = new Set([rows[0].purchase.orderId]);
      const fixture = await deliver(partial);
      const service = await worker(fixture.recovery);
      const store = open();
      await inScope(organizationId, async () => {
        expect(await service.reconcilePostedFixtures(store, 1, { asOf })).toStrictEqual(
          stopped('RETRY', 'RETRY', 'EXHAUSTED'),
        );
        const { orders, awards } = fixture.histories();
        expect(orders[0]).toMatchObject({ compensationPoints: '0', netPoints: String(points) });
        expect(awards?.map((award) => award.remainingPoints)).toEqual([0, 0]);

        fixture.readIssuance.mockClear();
        partial.clear();
        expect(await service.reconcilePostedFixtures(store, 1, scan)).toStrictEqual(
          stopped('EXHAUSTED'),
        );
        expect(fixture.readIssuance).not.toHaveBeenCalled();
        expect(await service.resumePendingFixtures(store, 1)).toStrictEqual(idle);
      });
      expectReversedOnce(fixture);
    });

    it.each([
      ['purchase', 'startup'],
      ['issuance', 'startup'],
      ['purchase', 'restart'],
      ['issuance', 'restart'],
    ])(
      'resumes only the interrupted %s history at its saved cutoff on local %s',
      async (stream, operation) => {
        const fixture = await deliver();
        const service = await worker(fixture.recovery);
        const store = open();
        const reader = stream === 'purchase' ? fixture.query : fixture.readIssuance;
        const sibling = stream === 'purchase' ? fixture.readIssuance : fixture.query;
        reader.mockRejectedValueOnce(new Error('private owner failure'));
        await inScope(organizationId, async () => {
          expect(await service.reconcilePostedFixtures(store, 1, { asOf })).toStrictEqual(
            stream === 'purchase'
              ? stopped('RETRY', 'RETRY', 'EXHAUSTED')
              : stopped('RETRY', 'EXHAUSTED', 'RETRY'),
          );
          expect(saved().pending).toEqual(expect.any(String));
          expect(sibling).toHaveBeenCalled();
          sibling.mockClear();
          const reopened = open();
          const recovery = reopen(fixture, new RewardFixtureJournal(reopened, env));
          if (!recovery) throw new Error('Missing fixture recovery');
          const restarted = await worker(recovery);
          const readers = readersFor(fixture);
          const result =
            operation === 'restart'
              ? await restarted.restartLocalFixtures(reopened, 1, { asOf: beforeReversal }, readers)
              : await restarted.startLocalFixtures(reopened, 1, readers);
          expect(result).toStrictEqual(stopped('EXHAUSTED'));
          expect(await restarted.resumePendingFixtures(reopened, 1)).toStrictEqual(idle);
          expectStatements(restarted, { purchase: 0, issuance: 0 });
          expect(sibling).not.toHaveBeenCalled();
        });
        expect(saved().pending).toBeNull();
        expect(fixture.resolveSettlement).toHaveBeenCalledTimes(rows.length);
        expectReversedOnce(fixture);
      },
    );

    it('keeps the durable scan position after a refused write and retries without new awards', async () => {
      const fixture = await deliver();
      const service = await worker(fixture.recovery);
      const store = open();
      const resume = () => runWithContext(system, () => service.resumePendingFixtures(store, 1));
      expect(
        await runWithContext(system, () => service.reconcilePostedFixtures(store, 1, scan)),
      ).toEqual(stopped('BUDGET_EXHAUSTED'));
      const checkpoint = saved();
      jest.spyOn(store, 'savePostings').mockReturnValueOnce(false);
      expect(await resume()).toEqual(stopped('FAILED'));
      expect(saved()).toEqual(checkpoint);
      expect(await resume()).toEqual(stopped('EXHAUSTED'));
      expect(await resume()).toEqual(idle);
      expect(fixture.resolveSettlement).toHaveBeenCalledTimes(rows.length);
      expectReversedOnce(fixture);
    });

    it.each(['purchase', 'issuance'])(
      'retains the unresolved suffix after a transient %s refusal',
      async (stream) => {
        const fixture = missedAwards();
        const service = await worker(fixture.recovery);
        const store = open();
        const { resolveSettlement, readIssuance } = fixture;
        const interrupted = stream === 'purchase' ? resolveSettlement : readIssuance;
        interrupted.mockRejectedValueOnce(new Error('private owner failure'));
        await inScope(organizationId, async () => {
          expect(new RewardFixtureJournal(store, env).stage(fixture.batch, asOf)).toBe(true);
          expect(await service.resumePendingFixtures(store, 2)).toEqual(
            stream === 'purchase'
              ? stopped('RETRY', 'RETRY', 'PENDING')
              : stopped('RETRY', 'PENDING', 'RETRY'),
          );
          expect(interrupted).toHaveBeenCalledTimes(1);
          expect(fixture.query).not.toHaveBeenCalled();
          expect(saved().pending).toEqual(expect.any(String));
          expect(await service.resumePendingFixtures(store, 1)).toEqual(
            stopped('BUDGET_EXHAUSTED'),
          );
          expect(await service.resumePendingFixtures(store, 1)).toEqual(stopped('EXHAUSTED'));
          expect(await service.resumePendingFixtures(store, 1)).toEqual(idle);
        });
        expect(saved().pending).toBeNull();
        expect(resolveSettlement).toHaveBeenCalledTimes(
          rows.length + Number(stream === 'purchase'),
        );
        expect(readIssuance).toHaveBeenCalledTimes(2 * rows.length + Number(stream === 'issuance'));
        expectReversedOnce(fixture);
      },
    );

    it.each(['purchase', 'issuance'])(
      'retries a transient %s reversal refusal before the next queued delivery',
      async (stream) => {
        const fixture = missedAwards();
        const { batch, recovery } = fixture;
        const service = await worker(recovery);
        const store = open();
        const resume = (pages: number) =>
          runWithContext(system, () => service.resumePendingFixtures(store, pages));
        if (stream === 'purchase')
          fixture.query.mockRejectedValueOnce(new Error('private owner failure'));
        else fixture.interruptSecondIssuance();
        const sibling =
          stream === 'purchase'
            ? jest.spyOn(fixture.issuances, 'reconcileTenant')
            : jest.spyOn(fixture.purchases, 'reconcileTenant');
        runWithContext(system, () => {
          const journal = new RewardFixtureJournal(store, env);
          for (const [i, purchase] of batch.purchases.entries()) {
            expect(
              journal.stage(
                {
                  ...batch,
                  purchases: [purchase],
                  issuances: batch.issuances.slice(i, i + 1),
                },
                asOf,
              ),
            ).toBe(true);
          }
        });
        expect(
          await runWithContext(system, () =>
            service.startLocalFixtures(store, 2, readersFor(fixture)),
          ),
        ).toEqual(
          stream === 'purchase'
            ? stopped('RETRY', 'RETRY', 'PENDING')
            : stopped('RETRY', 'PENDING', 'RETRY'),
        );
        expect(fixture.resolveSettlement).toHaveBeenCalledTimes(1);
        expect(await resume(1)).toEqual(stopped('BUDGET_EXHAUSTED'));
        expect(sibling).toHaveBeenCalledTimes(1);
        expect(fixture.resolveSettlement).toHaveBeenCalledTimes(1);
        expect(saved().pending).toEqual(expect.any(String));
        expect(await resume(2)).toEqual(stopped('EXHAUSTED'));
        expect(await resume(1)).toEqual(idle);
        expect(fixture.resolveSettlement).toHaveBeenCalledTimes(rows.length);
        expectReversedOnce(fixture);
        expectStatements(service, { purchase: 0, issuance: 0 });
      },
    );

    it.each(['purchase', 'issuance'])(
      'publishes committed statements at startup and retries only the rejected %s page',
      async (stream) => {
        const fixture = missedAwards();
        const purchases = jest.spyOn(fixture.purchases, 'reconcileTenant');
        const issuances = jest.spyOn(fixture.issuances, 'reconcileTenant');
        const failed = stream === 'purchase' ? purchases : issuances;
        failed.mockRejectedValueOnce(new Error('private owner failure'));
        const batch = { ...fixture.batch, purchaseLimit: rows.length, issuanceLimit: rows.length };
        runWithContext(system, () => {
          expect(new RewardFixtureJournal(open(), env).stage(batch, asOf)).toBe(true);
        });
        const service = await worker(fixture.recovery);
        const store = open();
        const discover = jest.spyOn(store, 'recoveryCandidate');
        await inScope(organizationId, async () => {
          expect(await service.startLocalFixtures(store, 1, readersFor(fixture))).toStrictEqual(
            stream === 'purchase'
              ? stopped('RETRY', 'RETRY', 'EXHAUSTED')
              : stopped('RETRY', 'EXHAUSTED', 'RETRY'),
          );
          const paused = saved();
          expect(paused.pending).toEqual(expect.any(String));
          expectStatements(service, {
            purchase: stream === 'purchase' ? points : 0,
            issuance: stream === 'issuance' ? points : 0,
          });
          expect(discover).toHaveBeenCalledTimes(1);
          expect(saved()).toEqual(paused);
          expect(await service.resumePendingFixtures(store, 1)).toStrictEqual(stopped('EXHAUSTED'));
          expect(await service.resumePendingFixtures(store, 1)).toStrictEqual(idle);
        });
        expectStatements(service, { purchase: 0, issuance: 0 });
        expect(purchases).toHaveBeenCalledTimes(stream === 'purchase' ? 2 : 1);
        expect(issuances).toHaveBeenCalledTimes(stream === 'issuance' ? 2 : 1);
        expectReversedOnce(fixture);
      },
    );

    it('limits only the unfinished stream when page sizes differ', async () => {
      const fixture = missedAwards();
      const service = await worker(fixture.recovery);
      const store = open();
      const purchases = jest.spyOn(fixture.purchases, 'reconcileTenant');
      await inScope(organizationId, async () => {
        const batch = { ...fixture.batch, purchaseLimit: rows.length };
        expect(new RewardFixtureJournal(store, env).stage(batch, asOf)).toBe(true);
        expect(await service.resumePendingFixtures(store, 1)).toStrictEqual(
          stopped('BUDGET_EXHAUSTED', 'EXHAUSTED', 'BUDGET_EXHAUSTED'),
        );
        expect(await service.resumePendingFixtures(store, 1)).toStrictEqual(stopped('EXHAUSTED'));
      });
      expect(purchases).toHaveBeenCalledTimes(1);
      expectReversedOnce(fixture);
    });

    it.each([1, 2])(
      'distinguishes a pinned retry from a normal cursor with budget %i',
      async (budget) => {
        const fixture = missedAwards();
        const service = await worker(fixture.recovery);
        const store = open();
        fixture.query.mockRejectedValueOnce(new Error('private owner failure'));
        await inScope(organizationId, async () => {
          expect(new RewardFixtureJournal(store, env).stage(fixture.batch, asOf)).toBe(true);
          expect(await service.resumePendingFixtures(store, budget)).toStrictEqual(
            stopped('RETRY', 'RETRY', budget === 1 ? 'BUDGET_EXHAUSTED' : 'PENDING'),
          );
          expect(await service.resumePendingFixtures(store, 2)).toStrictEqual(stopped('EXHAUSTED'));
          expect(await service.resumePendingFixtures(store, 1)).toStrictEqual(idle);
        });
        expectReversedOnce(fixture);
      },
    );

    it('keeps a terminal issuance refusal separate from a purchase retry', async () => {
      const fixture = await deliver();
      const issuances = jest.spyOn(fixture.issuances, 'reconcileTenant');
      fixture.query.mockRejectedValueOnce(new Error('private owner failure'));
      fixture.readIssuance.mockResolvedValueOnce(null);
      const result = await recoverPendingFixtures(open(), {
        permitted,
        inScope,
        maxPagesPerScope: 1,
        scan: { asOf },
        restore: () => fixture.recovery,
      });
      expect(result).toStrictEqual(stopped('RETRY', 'RETRY', 'REJECTED'));
      expect(saved().pending).toEqual(expect.any(String));
      await inScope(organizationId, async () => {
        const journal = new RewardFixtureJournal(open(), env);
        expect(await fixture.recovery.runJournal(journal, organizationId, 1)).toBe('EXHAUSTED');
      });
      expect(issuances).toHaveBeenCalledTimes(1);
      expect(saved().pending).toBeNull();
    });

    it('retains a terminal refusal when a later batch drains in the same pass', async () => {
      const fixture = missedAwards();
      const store = open();
      const service = await worker(fixture.recovery);
      fixture.readIssuance.mockResolvedValueOnce(null);
      await inScope(organizationId, async () => {
        const journal = new RewardFixtureJournal(store, env);
        const { purchases, issuances } = fixture.batch;
        expect(
          journal.stage({ organizationId, purchases: [], issuances: issuances.slice(0, 1) }, asOf),
        ).toBe(true);
        expect(
          journal.stage({ organizationId, purchases, issuances: issuances.slice(1) }, asOf),
        ).toBe(true);
        expect(await service.resumePendingFixtures(store, 2)).toStrictEqual(
          stopped('EXHAUSTED', 'EXHAUSTED', 'REJECTED'),
        );
        expect(await service.resumePendingFixtures(store, 1)).toStrictEqual(idle);
      });
      expect(fixture.histories().awards).toHaveLength(1);
    });

    it('rejects invalid scan inputs before discovering even a pending delivery', async () => {
      const fixture = missedAwards();
      const { batch, recovery } = fixture;
      const service = await worker(recovery);
      const store = open();
      const readers = readersFor(fixture);
      const discover = jest.spyOn(store, 'recoveryCandidate');
      await inScope(organizationId, async () => {
        expect(new RewardFixtureJournal(store, env).stage(batch, asOf)).toBe(true);
        const before = saved();
        // @ts-expect-error A JavaScript caller may omit the required scan.
        expect(await service.reconcilePostedFixtures(store, 1)).toBeNull();
        // @ts-expect-error A missing scan must not fall back to ordinary startup.
        expect(await service.restartLocalFixtures(store, 1, undefined, readers)).toBeNull();
        for (const invalid of [
          { asOf: new Date(NaN) },
          { ...scan, purchaseLimit: 0 },
          { ...scan, issuanceLimit: 101 },
          { ...scan, organizationId: other },
        ]) {
          expect(await service.reconcilePostedFixtures(store, 1, invalid)).toBeNull();
          expect(await service.restartLocalFixtures(store, 1, invalid, readers)).toBeNull();
        }
        expect(await service.reconcilePostedFixtures(store, 11, scan)).toBeNull();
        expect(await service.restartLocalFixtures(store, 11, scan, readers)).toBeNull();
        expect(discover).not.toHaveBeenCalled();
        runWithContext(owner, () => expectDenied(service));
        expect(saved()).toEqual(before);
      });
    });

    it.each(['startup', 'restart', 'resume', 'reconcile'])(
      'refuses production, missing providers and unauthorized workers before %s',
      async (operation) => {
        const fixture = missedAwards();
        const { batch, recovery } = fixture;
        const store = open();
        const pass = (service: RewardService, maxPages = 1) => {
          if (operation === 'startup')
            return service.startLocalFixtures(store, maxPages, readersFor(fixture));
          if (operation === 'restart')
            return service.restartLocalFixtures(store, maxPages, scan, readersFor(fixture));
          return operation === 'resume'
            ? service.resumePendingFixtures(store, maxPages)
            : service.reconcilePostedFixtures(store, maxPages, scan);
        };
        runWithContext(system, () => {
          expect(new RewardFixtureJournal(store, env).stage(batch, asOf)).toBe(true);
        });
        const before = saved();
        const discover = jest.spyOn(store, 'recoveryCandidate');
        const localWorker = await worker(recovery);
        const forbidden = expect.objectContaining({ code: 'FORBIDDEN' });
        for (const service of [
          await worker(),
          await worker(recovery, { ...env, NODE_ENV: 'production' }),
          await worker(recovery, {
            ...env,
            RASTA_PROVINCE_PROFILE: { ...province, modules: ['parts'] },
          }),
        ]) {
          await expect(runWithContext(system, () => pass(service))).rejects.toMatchObject(
            forbidden,
          );
        }
        for (const caller of [
          owner,
          { ...system, roles: [] },
          { ...system, callerService: 'other' },
        ]) {
          await expect(runWithContext(caller, () => pass(localWorker))).rejects.toMatchObject(
            forbidden,
          );
        }
        expect(await runWithContext(system, () => pass(localWorker, 0))).toBeNull();
        expect(discover).not.toHaveBeenCalled();
        expect(
          await runWithContext({ ...system, organizationId: other }, () => pass(localWorker)),
        ).toEqual(idle);
        expect(discover.mock.calls.map(([id]) => id)).toEqual([other]);
        expect(saved()).toEqual(before);
      },
    );
  });

  it('keeps an owner retry pending and charges a repeated context callback only once', async () => {
    const fixture = missedAwards();
    fixture.interruptSecondIssuance();
    runWithContext(system, () => {
      expect(new RewardFixtureJournal(open(), env).stage(fixture.batch, asOf)).toBe(true);
    });
    const restore = jest.fn(() => fixture.recovery);
    const result = await recoverPendingFixtures(open(), {
      permitted,
      maxPagesPerScope: 1,
      restore,
      async inScope(id, operation) {
        await inScope(id, operation);
        await inScope(id, operation);
      },
    });
    expect(result).toEqual({
      scopes: [firstScope('RETRY', 'PENDING', 'RETRY')],
      unavailable: 0,
    });
    expect(restore).toHaveBeenCalledTimes(1);
    expect(runWithContext(system, () => open().read(organizationId))).not.toBeNull();
  });

  it('counts inaccessible storage without returning tenant keys or private paths', async () => {
    const store = openPendingFixtureStore(join(directory, 'missing'));
    const restore = jest.fn();
    expect(
      await recoverPendingFixtures(store, { permitted, inScope, maxPagesPerScope: 1, restore }),
    ).toEqual({ scopes: [], unavailable: permitted.length });
    expect(restore).not.toHaveBeenCalled();
  });

  it('keeps an incompatible checkpoint anonymous, completes its neighbor and retries after profile correction', async () => {
    const fixture = await deliver();
    runWithContext(system, () => {
      const journal = new RewardFixtureJournal(open(), env);
      expect(journal.startScan(start, asOf, fixture.recovery)).toBe(true);
    });
    const before = saved();
    expect(before.pending).toEqual(expect.any(String));
    stageIssuance(other);

    // The pinned scan needs both streams. Even a fresh parts scan must not replace it.
    const profile = { ...env.RASTA_PROVINCE_PROFILE, modules: ['parts', 'rewards'] as const };
    const incompatible = { organizationId, env: { ...env, RASTA_PROVINCE_PROFILE: profile } };
    const restore = jest.fn((id: string, journal: RewardFixtureJournal) =>
      id === other ? secondRecovery() : reopen(fixture, journal),
    );
    const options = { inScope, maxPagesPerScope: rows.length, restore };
    expect(
      await recoverPendingFixtures(open(), {
        ...options,
        permitted: [incompatible, permitted[1]],
        scan,
      }),
    ).toStrictEqual({
      scopes: [secondScope],
      unavailable: 1,
    });
    expect(restore.mock.calls.map(([id]) => id)).toEqual([other]);
    expect(saved()).toEqual(before);
    expect(fixture.query).not.toHaveBeenCalled();
    expect(fixture.readIssuance).not.toHaveBeenCalled();
    runWithContext({ ...system, organizationId: other }, () => {
      expect(open().read(other)).toBeNull();
      expect(open().readIssuances(other)).toEqual(expect.any(String));
    });

    // Reopen with the original profile and no fresh scan. Only the saved head can run.
    expect(await recoverPendingFixtures(open(), { ...options, permitted })).toStrictEqual({
      scopes: [firstScope('EXHAUSTED')],
      unavailable: 0,
    });
    expect(saved().pending).toBeNull();
    expect(fixture.readIssuance.mock.calls).toEqual(
      rows.map(({ award }) => [organizationId, award.issuanceId]),
    );
    expect(await recoverPendingFixtures(open(), { ...options, permitted })).toStrictEqual({
      scopes: [],
      unavailable: 0,
    });
    expect(restore.mock.calls.map(([id]) => id)).toEqual([other, organizationId]);
  });

  it('counts profile mismatches only for authorized, rewards-enabled lookups', async () => {
    const omitted = 'ORG-TEST-OMITTED';
    const ids = [organizationId, other, omitted];
    ids.forEach(stageIssuance);
    const snapshots = () =>
      ids.map((id) => runWithContext({ ...system, organizationId: id }, () => open().read(id)));
    const pending = snapshots();
    const store = open();
    const discover = jest.spyOn(store, 'recoveryCandidate');
    const restore = jest.fn();
    const options = { maxPagesPerScope: 1, restore, permitted };
    const empty = { scopes: [], unavailable: 0 };
    const unavailable = { scopes: [], unavailable: 1 };
    // The first key belongs to a different province. The second lacks its own context.
    expect(
      await recoverPendingFixtures(store, {
        ...options,
        inScope: (_, operation) => runWithContext(system, operation),
      }),
    ).toStrictEqual(unavailable);
    expect(discover.mock.calls.map(([id]) => id)).toEqual([organizationId, other]);
    for (const context of [
      owner,
      { ...system, organizationId: other },
      { ...system, roles: [] },
      { ...system, callerService: 'other' },
    ]) {
      // Neither a matching nor a mismatched profile may reveal work to a denied caller.
      for (const scope of [permitted[0], { organizationId, env: local }]) {
        expect(
          await recoverPendingFixtures(store, {
            ...options,
            permitted: [scope],
            inScope: (_, operation) => runWithContext(context, operation),
          }),
        ).toStrictEqual(empty);
      }
    }
    for (const { modules, expected } of [
      { modules: ['insurance'], expected: empty },
      { modules: ['rewards'], expected: unavailable },
    ] as const) {
      expect(
        await recoverPendingFixtures(store, {
          ...options,
          inScope,
          permitted: [
            { organizationId, env: { ...env, RASTA_PROVINCE_PROFILE: { ...province, modules } } },
          ],
        }),
      ).toStrictEqual(expected);
    }
    expect(restore).not.toHaveBeenCalled();
    expect(snapshots()).toEqual(pending);
  });

  it('skips a retained revocation that preceded the first award', async () => {
    const { batch, recovery, readIssuance } = missedAwards(undefined, [rows[0]]);
    await inScope(organizationId, async () => {
      // The next owner read, during delivery, will already report the revocation.
      await readIssuance(organizationId, rows[0].award.issuanceId);
      const journal = new RewardFixtureJournal(open(), env);
      expect(
        journal.stage({ organizationId, purchases: [], issuances: batch.issuances }, asOf),
      ).toBe(true);
      expect(await journal.resume({ organizationId }, recovery)).toMatchObject({
        acknowledged: true,
      });
    });
    const before = saved();
    expect(before).toEqual({ pending: null, purchases: null, issuances: expect.any(String) });
    const restore = jest.fn();
    expect(
      await recoverPendingFixtures(open(), {
        permitted,
        inScope,
        maxPagesPerScope: 1,
        restore,
        scan,
      }),
    ).toEqual({ scopes: [], unavailable: 0 });
    expect(restore).not.toHaveBeenCalled();
    expect(saved()).toEqual(before);
  });

  it.each(['parts', 'insurance'] as const)(
    'scans only enabled %s postings and preserves disabled histories',
    async (enabled) => {
      const fixture = await deliver();
      const before = saved();
      const profile = { ...env.RASTA_PROVINCE_PROFILE, modules: [enabled, 'rewards'] as const };
      const result = await recoverPendingFixtures(open(), {
        permitted: [{ organizationId, env: { ...env, RASTA_PROVINCE_PROFILE: profile } }],
        inScope,
        maxPagesPerScope: 1,
        scan: { asOf },
        restore: () => fixture.recovery,
      });
      expect(result).toEqual({
        scopes: [
          enabled === 'parts'
            ? firstScope('EXHAUSTED', 'EXHAUSTED', 'DISABLED')
            : firstScope('EXHAUSTED', 'DISABLED', 'EXHAUSTED'),
        ],
        unavailable: 0,
      });
      const after = saved();
      const active = enabled === 'parts' ? 'purchases' : 'issuances';
      expect(after[active]).not.toEqual(before[active]);
      expect(after).toEqual({ ...before, [active]: expect.any(String) });
      if (enabled === 'parts') expect(fixture.readIssuance).not.toHaveBeenCalled();
      else expect(fixture.query).not.toHaveBeenCalled();
    },
  );

  it('never restores excluded posting histories or scans past an unreadable head', async () => {
    await deliver();
    const before = saved();
    const restore = jest.fn();
    const options = { permitted: [permitted[0]], inScope, maxPagesPerScope: 1, restore, scan };
    const empty = { scopes: [], unavailable: 0 };
    for (const context of [owner, { ...system, organizationId: other }]) {
      expect(
        await recoverPendingFixtures(open(), {
          ...options,
          inScope: (_, operation) => runWithContext(context, operation),
        }),
      ).toEqual(empty);
    }
    const profile = env.RASTA_PROVINCE_PROFILE;
    for (const scope of [
      permitted[1],
      { organizationId, env: local },
      ...([['insurance', 'parts'], ['rewards']] as const).map((modules) => ({
        organizationId,
        env: { ...env, RASTA_PROVINCE_PROFILE: { ...profile, modules } },
      })),
    ]) {
      expect(await recoverPendingFixtures(open(), { ...options, permitted: [scope] })).toEqual(
        empty,
      );
    }
    expect(saved()).toEqual(before);
    const pending = 'unreadable';
    expect(runWithContext(system, () => open().create(organizationId, pending))).toBe(true);
    expect(await recoverPendingFixtures(open(), options)).toStrictEqual({
      scopes: [],
      unavailable: 1,
    });
    expect(saved()).toEqual({ ...before, pending });
    expect(
      runWithContext(system, () =>
        open().savePostings(organizationId, pending, {
          purchases: { expected: before.purchases ?? null, record: 'bad' },
          clearPending: true,
        }),
      ),
    ).toBe(true);
    expect(await recoverPendingFixtures(open(), options)).toEqual(empty);
    expect(saved()).toEqual({ ...before, purchases: 'bad' });
    expect(restore).not.toHaveBeenCalled();
  });

  it('validates all scopes, budgets and scan options before any tenant work', async () => {
    const enter = jest.fn(inScope);
    const options = { permitted, maxPagesPerScope: 1, inScope: enter, restore: jest.fn() };
    const keys = Array.from({ length: 10 }, (_, index) => ({
      organizationId: 'ORG-TEST-' + index,
      env,
    }));
    for (const invalid of [
      { permitted: [...keys, permitted[0]] },
      { permitted: [...permitted, { organizationId, env: local }] },
      { permitted: [...permitted, { organizationId: ' ', env }] },
      { permitted: [{ organizationId, env: { ...env, NODE_ENV: 'production' as const } }] },
      {
        permitted: [
          {
            organizationId,
            env: { ...env, RASTA_PROVINCE_PROFILE: { ...province, provinceId: '' } },
          },
        ],
      },
      { maxPagesPerScope: 0 },
      { maxPagesPerScope: 11 },
      { maxPagesPerScope: 1.5 },
      { scan: { asOf: new Date(NaN) } },
      { scan: { asOf, purchaseLimit: 0 } },
      { scan: { asOf, issuanceLimit: 1.5 } },
      { scan: { asOf, organizationId: other } },
    ]) {
      expect(await recoverPendingFixtures(open(), { ...options, ...invalid })).toBeNull();
    }
    expect(enter).not.toHaveBeenCalled();
    expect(await recoverPendingFixtures(open(), { ...options, permitted: keys })).toEqual({
      scopes: [],
      unavailable: 0,
    });
    expect(enter).toHaveBeenCalledTimes(keys.length);
    expect(options.restore).not.toHaveBeenCalled();
  });
});
