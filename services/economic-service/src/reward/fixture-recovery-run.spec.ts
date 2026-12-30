import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { envelopeHeaders, runWithContext } from '@rasta/nest-common';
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
  setup,
  start,
  system,
  userId,
} from '../../test/reward-fixture-recovery.fixture';
import { maxPendingFixtureBytes, RewardFixtureJournal } from './fixture-journal';
import { RewardFixtureRecovery } from './fixture-recovery';
import { createPendingFixtureDirectory, openPendingFixtureStore } from './fixture-store';
import { LocalIssuanceDispatcher } from './issuance-dispatcher';
import {
  issuanceHistoryMaxLimit,
  IssuancePostingFixtureStore,
  IssuancePostingSimulation,
} from './issuance-posting-simulation';
import {
  PurchasePostingFixtureStore,
  PurchasePostingSimulation,
} from './purchase-posting-simulation';

const tenant = { organizationId };

function expectedEvidence(count: number): object {
  return { purchases: count, issuances: count, digest: expect.stringMatching(/^[a-f0-9]{64}$/) };
}

function roundTrip(checkpoint: unknown): unknown {
  return JSON.parse(JSON.stringify(checkpoint)) as unknown;
}

function expectRecovered({
  purchases,
  issuances,
}: {
  purchases: Pick<PurchasePostingFixtureStore, 'reversal'>;
  issuances: Pick<IssuancePostingFixtureStore, 'reversal'>;
}): void {
  for (const { purchase, award } of backlog) {
    const order = purchases.reversal(purchase)?.balance(purchase);
    const issuance = issuances.reversal(award)?.balance(award);
    expect(order?.compensations).toHaveLength(1);
    expect(order?.netPoints).toBe(0n);
    expect(issuance?.offsets).toHaveLength(1);
    expect(issuance?.netPoints).toBe(0);
  }
}

describe('bounded tenant fixture recovery', () => {
  it('keeps the original cutoff and exhausted purchases across budget and retry restarts', () =>
    runWithContext(system, async () => {
      const fixture = await setup(backlog);
      const { recovery, purchases, issuances, readIssuance } = fixture;
      const cutoff = new Date('2026-03-31T23:59:59.999Z');
      const first = await recovery.runTenant({ ...start, purchaseLimit: 3 }, cutoff, 1);
      expect(first?.stopReason).toBe('BUDGET_EXHAUSTED');
      const saved = recovery.checkpoint(first?.next);
      expect(saved).toEqual({
        version: 2,
        evidence: expectedEvidence(backlog.length),
        organizationId,
        cutoff: cutoff.getTime(),
        purchases: null,
        issuances: { cursor: backlog[0].award.issuanceId, limit: 1 },
      });

      const purchasePages = jest.spyOn(purchases, 'reconcileTenant');
      const second = new RewardFixtureRecovery(purchases, issuances);
      const restored = second.restore(tenant, roundTrip(saved));
      readIssuance.mockRejectedValueOnce(new Error('unavailable'));
      const paused = await second.runTenant(restored, asOf, 2);
      expect(paused?.stopReason).toBe('RETRY');
      expect(second.checkpoint(paused?.next)).toEqual(saved);

      const third = new RewardFixtureRecovery(purchases, issuances);
      const retry = third.restore(tenant, roundTrip(second.checkpoint(paused?.next)));
      const result = await third.runTenant(retry, asOf, 2);
      expect(result).toEqual({
        stopReason: 'EXHAUSTED',
        next: null,
        pages: backlog.slice(1).map(({ award }) => ({
          purchases: null,
          issuances: [
            { issuanceId: award.issuanceId, status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' },
          ],
        })),
      });
      expect(purchasePages).not.toHaveBeenCalled();
      for (const { award } of backlog) {
        expect(issuances.reversal(award)?.balance(award)?.offsets).toEqual([]);
      }
      expect((await third.runTenant(start, asOf, backlog.length))?.stopReason).toBe('EXHAUSTED');
      expectRecovered(fixture);
    }));

  it('restores a short purchase retry twice without reopening issuances or offsetting twice', () =>
    runWithContext(system, async () => {
      const fixture = await setup(backlog);
      const { recovery, purchases, issuances, query } = fixture;
      const first = await recovery.runTenant(
        { ...start, purchaseLimit: 2, issuanceLimit: 3 },
        asOf,
        1,
      );
      query.mockRejectedValueOnce(new Error('unavailable'));
      const paused = await recovery.runTenant(first?.next, asOf, 1);
      expect(paused?.stopReason).toBe('RETRY');
      const saved = roundTrip(recovery.checkpoint(paused?.next));
      const issuancePages = jest.spyOn(issuances, 'reconcileTenant');
      const resume = async () => {
        const fresh = new RewardFixtureRecovery(purchases, issuances);
        const retry = fresh.restore(tenant, saved);
        expect(retry).toEqual({
          organizationId,
          purchases: { cursor: backlog[1].purchase.orderId, limit: 1 },
          issuances: null,
        });
        const result = await fresh.runTenant(retry, asOf, 1);
        expect(result?.stopReason).toBe('EXHAUSTED');
        expect(result?.pages[0].purchases?.map((row) => row.orderId)).toEqual([
          backlog[2].purchase.orderId,
        ]);
      };
      await Promise.all([resume(), resume()]);
      expect(issuancePages).not.toHaveBeenCalled();
      expectRecovered(fixture);
    }));

  it('checks exhausted purchases and permits appends after the saved issuance history', () =>
    runWithContext(system, async () => {
      const fixture = await setup(backlog);
      const { purchases, issuances, query } = fixture;
      const full = issuances.checkpoint(tenant);
      if (!full) throw new Error('Missing awards');
      const reopen = (awards: typeof full.awards): IssuancePostingFixtureStore => {
        const store = IssuancePostingFixtureStore.restore(
          issuances.owner,
          tenant,
          { ...full, awards },
          asOf,
        );
        if (!store) throw new Error('Invalid issuance history');
        return store;
      };
      const original = reopen(full.awards.slice(0, rows.length));
      const recovery = new RewardFixtureRecovery(purchases, original);
      const first = await recovery.runTenant({ ...start, purchaseLimit: backlog.length }, asOf, 1);
      const saved = recovery.checkpoint(first?.next);
      expect(saved?.purchases).toBeNull();
      if (!saved) throw new Error('Missing fixture checkpoint');
      expect(
        recovery.restore(tenant, { ...saved, evidence: { ...saved.evidence, purchases: 0 } }),
      ).toBeNull();
      const empty = new PurchasePostingFixtureStore({ $queryRaw: query });
      expect(new RewardFixtureRecovery(empty, original).restore(tenant, saved)).toBeNull();

      const partial = original.checkpoint(tenant);
      if (!partial) throw new Error('Missing partial history');
      const extended = reopen([...partial.awards, ...full.awards.slice(rows.length)]);
      const fresh = new RewardFixtureRecovery(purchases, extended);
      const result = await fresh.runTenant(fresh.restore(tenant, saved), asOf, backlog.length);
      expect(result?.stopReason).toBe('EXHAUSTED');
      expectRecovered({ ...fixture, issuances: extended });
    }));

  it('requires local handles, matching SYSTEM scope and complete checkpoint data before reads', async () => {
    const { recovery, purchases, issuances } = await runWithContext(system, setup);
    const fresh = new RewardFixtureRecovery(purchases, issuances);
    const next = await runWithContext(
      system,
      async () => (await recovery.runTenant(start, asOf, 1))?.next,
    );
    const saved = runWithContext(system, () => recovery.checkpoint(next));
    if (!saved?.purchases || !saved.issuances) throw new Error('Expected both fixture streams');
    const purchasePages = jest.spyOn(purchases, 'reconcileTenant');
    const issuancePages = jest.spyOn(issuances, 'reconcileTenant');
    const foreign = { organizationId: 'ORG-TEST-OTHER' };
    const denied = (): void => {
      expect(recovery.checkpoint(next)).toBeNull();
      expect(fresh.restore(tenant, saved)).toBeNull();
    };
    denied();
    for (const actor of [
      { ...system, ...foreign },
      { ...system, roles: [] },
      { ...system, callerService: 'insurance-service' },
      { ...system, authType: 'USER' as const, userId },
    ]) {
      runWithContext(actor, denied);
    }
    runWithContext({ ...system, ...foreign }, () => {
      expect(fresh.restore(foreign, saved)).toBeNull();
      expect(fresh.restore(foreign, { ...saved, ...foreign })).toBeNull();
    });
    await runWithContext(system, async () => {
      expect(recovery.checkpoint({ ...next })).toBeNull();
      expect(fresh.checkpoint(next)).toBeNull();
      expect(fresh.restore(foreign, saved)).toBeNull();
      expect(await fresh.runTenant(saved, asOf, 1)).toBeNull();
      for (const change of [
        foreign,
        { version: 1 },
        { evidence: undefined },
        { evidence: { ...saved.evidence, purchases: 1 } },
        { cutoff: saved.cutoff + 1 },
        { purchases: { cursor: rows[1].purchase.orderId, limit: 1 } },
        { issuances: null },
        { issuances: { ...saved.issuances, limit: 2 } },
        { cutoff: undefined },
        { cutoff: Number.MAX_SAFE_INTEGER },
        { cutoff: 1.5 },
        { userId },
        { purchases: null, issuances: null },
        { purchases: undefined },
        { purchases: { cursor: saved.purchases?.cursor } },
        { purchases: { cursor: 'invalid', limit: 1 } },
        { issuances: { limit: 101 } },
        { issuances: { limit: 1, cursor: '' } },
        { issuances: { limit: 1, ...foreign } },
      ]) {
        expect(fresh.restore(tenant, { ...saved, ...change })).toBeNull();
      }
      const restored = fresh.restore(tenant, saved);
      expect(restored).toEqual(next);
      expect(saved.purchases).not.toBe(next?.purchases);
      expect(saved.issuances).not.toBe(next?.issuances);
      expect([restored, restored?.purchases, restored?.issuances].every(Object.isFrozen)).toBe(
        true,
      );
      saved.purchases = null;
      saved.issuances = null;
      saved.cutoff = 0;
      expect(fresh.checkpoint(restored)).toEqual(recovery.checkpoint(next));
      expect(await recovery.runTenant(restored, asOf, 1)).toBeNull();
      expect(await fresh.runTenant({ ...restored }, asOf, 1)).toBeNull();
    });
    expect(purchasePages).not.toHaveBeenCalled();
    expect(issuancePages).not.toHaveBeenCalled();
  });

  it('pins the cutoff and resumes only the unfinished stream at the budget boundary', () =>
    runWithContext(system, async () => {
      const fixture = await setup(backlog);
      const { recovery, query, readIssuance } = fixture;
      const cutoff = new Date(asOf);
      const running = recovery.runTenant({ ...start, purchaseLimit: 2 }, cutoff, 2);
      cutoff.setTime(0);
      const first = await running;
      expect(first?.stopReason).toBe('BUDGET_EXHAUSTED');
      expect(first?.pages.map((page) => page.purchases?.map((row) => row.orderId))).toEqual([
        [backlog[0].purchase.orderId, backlog[1].purchase.orderId],
        [backlog[2].purchase.orderId],
      ]);
      expect(first?.pages.map((page) => page.issuances?.[0])).toMatchObject([
        { addedPoints: -points },
        { addedPoints: -points },
      ]);
      expect(readIssuance).toHaveBeenCalledTimes(2);
      expect(first?.next).toEqual({
        organizationId,
        purchases: null,
        issuances: { cursor: backlog[1].award.issuanceId, limit: 1 },
      });

      query.mockClear();
      expect(await recovery.runTenant(first?.next, asOf, 1)).toEqual({
        stopReason: 'EXHAUSTED',
        pages: [
          {
            purchases: null,
            issuances: [
              {
                issuanceId: backlog[2].award.issuanceId,
                status: 'SIMULATED',
                addedPoints: -points,
              },
            ],
          },
        ],
        next: null,
      });
      expect(query).not.toHaveBeenCalled();
      expect(readIssuance).toHaveBeenCalledTimes(backlog.length);
      expectRecovered(fixture);
    }));

  it('defers post-cutoff revocations across budget and retry resumes until a fresh scan', () =>
    runWithContext(system, async () => {
      const fixture = await setup(backlog);
      const { recovery, query, issuances } = fixture;
      // The owner reports revocation at midnight, one millisecond after this scan.
      const cutoff = new Date('2026-03-31T23:59:59.999Z');
      const first = await recovery.runTenant({ ...start, purchaseLimit: 2 }, cutoff, 1);
      expect(first?.stopReason).toBe('BUDGET_EXHAUSTED');
      cutoff.setTime(asOf.getTime());

      query.mockRejectedValueOnce(new Error('unavailable'));
      const paused = await recovery.runTenant(first?.next, asOf, 2);
      expect(paused?.stopReason).toBe('RETRY');
      const resumed = await recovery.reconcileTenant(paused?.next, asOf);
      const refused = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
      expect(paused?.pages[0].issuances).toEqual([
        { issuanceId: backlog[1].award.issuanceId, ...refused },
      ]);
      expect(resumed?.issuances).toEqual([{ issuanceId: backlog[2].award.issuanceId, ...refused }]);
      expect(resumed?.purchases).toMatchObject([
        { orderId: backlog[2].purchase.orderId, status: 'COMPENSATED' },
      ]);
      expect(resumed?.next).toBeNull();
      for (const { award } of backlog) {
        expect(issuances.reversal(award)?.balance(award)).toEqual({
          netPoints: points,
          offsets: [],
        });
      }

      const fresh = await recovery.runTenant(start, asOf, backlog.length);
      expect(fresh?.stopReason).toBe('EXHAUSTED');
      expect(fresh?.pages.map((page) => page.issuances?.[0])).toEqual(
        backlog.map(({ award }) => ({
          issuanceId: award.issuanceId,
          status: 'SIMULATED',
          addedPoints: -points,
        })),
      );
      expectRecovered(fixture);
      const replay = await recovery.runTenant(start, asOf, backlog.length);
      expect(replay?.pages.map((page) => page.issuances?.[0])).toEqual(
        backlog.map(({ award }) => ({
          issuanceId: award.issuanceId,
          status: 'REPLAY',
          addedPoints: 0,
        })),
      );
      expectRecovered(fixture);
    }));

  it('stops after one unavailable purchase read and preserves issuance progress', () =>
    runWithContext(system, async () => {
      const fixture = await setup(backlog);
      const { recovery, query, readIssuance } = fixture;
      const first = await recovery.reconcileTenant(start, asOf);
      query.mockClear().mockRejectedValueOnce(new Error('unavailable'));
      readIssuance.mockClear();
      const paused = await recovery.runTenant(first?.next, asOf, 10);
      expect(paused?.stopReason).toBe('RETRY');
      expect(paused?.pages).toHaveLength(1);
      expect(paused?.pages[0].purchases?.[0].status).toBe('UNRESOLVED');
      expect(paused?.next).toEqual({
        organizationId,
        purchases: { cursor: backlog[0].purchase.orderId, limit: 1 },
        issuances: { cursor: backlog[1].award.issuanceId, limit: 1 },
      });
      expect(query).toHaveBeenCalledTimes(1);
      expect(readIssuance).toHaveBeenCalledTimes(1);
      const resumed = await recovery.runTenant(paused?.next, asOf, 2);
      expect(resumed?.stopReason).toBe('EXHAUSTED');
      expect(resumed?.pages[1].issuances).toBeNull();
      expect(readIssuance).toHaveBeenCalledTimes(2);
      expectRecovered(fixture);
    }));

  it.each([1, 3])(
    'stops on an issuance retry with budget %i and offsets once across concurrent resumes',
    (budget) =>
      runWithContext(system, async () => {
        const fixture = await setup(backlog);
        const { recovery, readIssuance } = fixture;
        readIssuance.mockRejectedValueOnce(new Error('unavailable'));
        const paused = await recovery.runTenant({ ...start, issuanceLimit: 2 }, asOf, budget);
        expect(paused?.stopReason).toBe('RETRY');
        expect(paused?.pages).toHaveLength(1);
        expect(paused?.next).toEqual({
          organizationId,
          purchases: { cursor: backlog[0].purchase.orderId, limit: 1 },
          issuances: { limit: 2 },
        });
        expect(readIssuance).toHaveBeenCalledTimes(2);
        expect(paused?.pages[0].issuances).toMatchObject([
          { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' },
          { status: 'SIMULATED', addedPoints: -points },
        ]);
        const fresh = new RewardFixtureRecovery(fixture.purchases, fixture.issuances);
        const retry = fresh.restore(tenant, roundTrip(recovery.checkpoint(paused?.next)));
        expect(retry).toEqual(paused?.next);
        const resumes = [
          recovery.runTenant(paused?.next, asOf, 3),
          fresh.runTenant(retry, asOf, 3),
        ];
        for (const result of await Promise.all(resumes)) {
          expect(result?.stopReason).toBe('EXHAUSTED');
          expect(result?.pages[0].issuances?.[1]).toMatchObject({
            status: 'REPLAY',
            addedPoints: 0,
          });
        }
        expectRecovered(fixture);
      }),
  );

  it('advances issuances across a synchronous purchase failure and a lost compensation reply', () =>
    runWithContext(system, async () => {
      const fixture = await setup(backlog);
      const { recovery, purchases, issuances } = fixture;
      const scan = purchases.reconcileTenant.bind(purchases);
      const reads = jest
        .spyOn(purchases, 'reconcileTenant')
        .mockImplementationOnce(() => {
          throw new Error('private purchase failure');
        })
        .mockImplementationOnce(async (input) => {
          await scan(input);
          throw new Error('private purchase reply');
        });
      let position: unknown = { ...start, purchaseLimit: 2 };
      for (const { award } of rows) {
        const paused = await recovery.runTenant(position, asOf, 3);
        expect(paused).toMatchObject({
          stopReason: 'RETRY',
          pages: [
            {
              purchases: null,
              issuances: [{ issuanceId: award.issuanceId, addedPoints: -points }],
            },
          ],
          next: {
            organizationId,
            purchases: { limit: 2 },
            issuances: { cursor: award.issuanceId, limit: 1 },
          },
        });
        position = paused?.next;
      }
      expect(reads).toHaveBeenCalledTimes(2);
      const fresh = new RewardFixtureRecovery(purchases, issuances);
      const restored = fresh.restore(tenant, roundTrip(recovery.checkpoint(position)));
      const resumed = await fresh.runTenant(restored, asOf, 2);
      expect(resumed?.stopReason).toBe('EXHAUSTED');
      expect(resumed?.pages[0].purchases).toMatchObject(
        rows.map(() => ({ status: 'ALREADY_COMPENSATED', compensatedGrants: 0 })),
      );
      expectRecovered(fixture);
    }));

  it('keeps the input recoverable when both scans fail and replays a lost issuance reply once', () =>
    runWithContext(system, async () => {
      const fixture = await setup(backlog);
      const { recovery, purchases, issuances } = fixture;
      const first = await recovery.reconcileTenant(start, asOf);
      const saved = recovery.checkpoint(first?.next);
      jest.spyOn(purchases, 'reconcileTenant').mockResolvedValueOnce(null);
      const scan = issuances.reconcileTenant.bind(issuances);
      jest
        .spyOn(issuances, 'reconcileTenant')
        .mockRejectedValueOnce(new Error('private issuance failure'))
        .mockImplementationOnce(async (input, cutoff) => {
          await scan(input, cutoff);
          throw new Error('private issuance reply');
        });
      const save = jest.fn();
      expect(await recovery.runTenant(first?.next, asOf, 2, save)).toBeNull();
      expect(save).not.toHaveBeenCalled();
      expect(recovery.checkpoint(first?.next)).toStrictEqual(saved);
      const paused = await recovery.reconcileTenant(first?.next, asOf);
      expect(paused).toMatchObject({
        purchases: [{ orderId: rows[1].purchase.orderId, compensatedGrants: 1 }],
        issuances: null,
        next: {
          purchases: { cursor: rows[1].purchase.orderId, limit: 1 },
          issuances: first?.next?.issuances,
        },
      });
      const resumed = await recovery.runTenant(paused?.next, asOf, 2);
      expect(resumed?.stopReason).toBe('EXHAUSTED');
      expect(resumed?.pages[0].issuances).toMatchObject([{ status: 'REPLAY', addedPoints: 0 }]);
      expectRecovered(fixture);
    }));

  it('rejects invalid runs and foreign or copied positions before either read', async () => {
    const { recovery, purchases, issuances, query, readIssuance } = await runWithContext(
      system,
      setup,
    );
    const first = await runWithContext(system, () => recovery.runTenant(start, asOf, 1));
    expect(first?.next).toBeTruthy();
    const purchasePages = jest.spyOn(purchases, 'reconcileTenant');
    const issuancePages = jest.spyOn(issuances, 'reconcileTenant');
    query.mockClear();
    readIssuance.mockClear();
    const foreign = { ...system, organizationId: 'ORG-TEST-OTHER' };
    for (const input of [start, first?.next]) {
      const run = () => recovery.runTenant(input, asOf, 2);
      expect(await run()).toBeNull();
      for (const actor of [
        foreign,
        { ...system, roles: [] },
        { ...system, authType: 'USER' as const, userId },
      ]) {
        expect(await runWithContext(actor, run)).toBeNull();
      }
    }
    await runWithContext(system, async () => {
      for (const budget of [0, -1, 1.5, 11, NaN, Infinity]) {
        expect(await recovery.runTenant(start, asOf, budget)).toBeNull();
      }
      expect(await recovery.runTenant(start, new Date(NaN), 1)).toBeNull();
      expect(await recovery.runTenant(first?.next, new Date(NaN), 1)).toBeNull();
      expect(await recovery.runTenant({ ...first?.next }, asOf, 1)).toBeNull();
      const other = new RewardFixtureRecovery(purchases, issuances);
      expect(await other.runTenant(first?.next, asOf, 1)).toBeNull();
      expect(await other.reconcileTenant(first?.next, asOf)).toBeNull();
    });
    expect(purchasePages).not.toHaveBeenCalled();
    expect(issuancePages).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(readIssuance).not.toHaveBeenCalled();
  });

  it('replays both streams from a saved continuation after losing the second page response', () =>
    runWithContext(system, async () => {
      const fixture = await setup(backlog);
      const { recovery } = fixture;
      const [first, second, last] = backlog;
      const saved = (await recovery.runTenant(start, asOf, 1))?.next;
      expect(saved).toEqual({
        organizationId,
        purchases: { cursor: first.purchase.orderId, limit: 1 },
        issuances: { cursor: first.award.issuanceId, limit: 1 },
      });

      expect(await recovery.runTenant(saved, asOf, 1)).toMatchObject({
        stopReason: 'BUDGET_EXHAUSTED',
        pages: [
          {
            purchases: [
              { orderId: second.purchase.orderId, status: 'COMPENSATED', compensatedGrants: 1 },
            ],
            issuances: [
              { issuanceId: second.award.issuanceId, status: 'SIMULATED', addedPoints: -points },
            ],
          },
        ],
      });

      expect(await recovery.runTenant(saved, asOf, 2)).toEqual({
        stopReason: 'EXHAUSTED',
        pages: [
          {
            purchases: [
              {
                orderId: second.purchase.orderId,
                status: 'ALREADY_COMPENSATED',
                compensatedGrants: 0,
              },
            ],
            issuances: [{ issuanceId: second.award.issuanceId, status: 'REPLAY', addedPoints: 0 }],
          },
          {
            purchases: [
              { orderId: last.purchase.orderId, status: 'COMPENSATED', compensatedGrants: 1 },
            ],
            issuances: [
              { issuanceId: last.award.issuanceId, status: 'SIMULATED', addedPoints: -points },
            ],
          },
        ],
        next: null,
      });
      expectRecovered(fixture);
    }));
});

describe('retained deliveries followed by bounded compensation', () => {
  it('resumes after one page and converges on one offset per owner source across replays', () =>
    runWithContext(system, async () => {
      const {
        batch,
        recovery,
        purchases,
        issuances,
        resolveSettlement,
        readIssuance,
        query,
        histories,
      } = missedAwards();
      const empty = { orders: [], awards: [] };
      expect(histories()).toStrictEqual(empty);
      const first = await recovery.runRetained(batch, asOf, 1, env);
      expect(first?.delivery).toStrictEqual({
        purchases: rows.map(() => ({ addedPoints: points })),
        issuances: rows.map(() => ({
          status: 'SIMULATED',
          addedPoints: points,
          frozenPoints: points,
        })),
        retry: false,
      });
      expect(first?.scan).toMatchObject({
        stopReason: 'BUDGET_EXHAUSTED',
        pages: [
          {
            purchases: [
              { orderId: rows[0].purchase.orderId, status: 'COMPENSATED', compensatedGrants: 1 },
            ],
            issuances: [
              { issuanceId: rows[0].award.issuanceId, status: 'SIMULATED', addedPoints: -points },
            ],
          },
        ],
      });
      const saved = recovery.checkpoint(first?.scan?.next);
      expect(saved).toStrictEqual({
        version: 2,
        evidence: expectedEvidence(rows.length),
        organizationId,
        cutoff: asOf.getTime(),
        purchases: { cursor: rows[0].purchase.orderId, limit: 1 },
        issuances: { cursor: rows[0].award.issuanceId, limit: 1 },
      });
      const resumed = new RewardFixtureRecovery(purchases, issuances);
      const next = resumed.restore(tenant, roundTrip(saved));
      query.mockRejectedValueOnce(new Error('unavailable'));
      readIssuance.mockRejectedValueOnce(new Error('unavailable'));
      const pending = await resumed.runTenant(next, asOf, 2);
      expect(pending?.stopReason).toBe('RETRY');
      expect(resumed.checkpoint(pending?.next)).toStrictEqual(saved);
      expect(histories().orders[1].netPoints).toBe(String(points));
      expect(histories().awards?.[1].remainingPoints).toBe(points);

      expect((await resumed.runTenant(pending?.next, asOf, 1))?.stopReason).toBe('EXHAUSTED');
      const recovered = histories();
      expect(recovered).toStrictEqual({
        orders: rows.map(({ purchase }) => ({
          orderId: purchase.orderId,
          originalPoints: String(points),
          compensationPoints: String(-points),
          netPoints: '0',
        })),
        awards: rows.map(({ award }) => ({
          issuanceId: award.issuanceId,
          originalPoints: points,
          compensationPoints: -points,
          remainingPoints: 0,
        })),
      });
      expect((await resumed.runTenant(next, asOf, 1))?.stopReason).toBe('EXHAUSTED');
      expect(resolveSettlement).toHaveBeenCalledTimes(rows.length);
      expect((await resumed.runRetained(batch, asOf, 2, env))?.scan?.stopReason).toBe('EXHAUSTED');
      expect(histories()).toStrictEqual(recovered);
      for (const { purchase, award } of rows) {
        expect(purchases.reversal(purchase)?.balance(purchase)?.compensations).toHaveLength(1);
        expect(issuances.reversal(award)?.balance(award)?.offsets).toHaveLength(1);
      }
      expect(histories({ ...owner, userId: 'USR-OTHER' })).toStrictEqual(empty);
      expect(histories({ ...owner, organizationId: 'ORG-OTHER' })).toStrictEqual(empty);
    }));

  it('finishes issuances when purchase dispatch throws after posting and retries in order', () =>
    runWithContext(system, async () => {
      const { batch, recovery, purchases, resolveSettlement, histories, db } = missedAwards();
      const deliver = purchases.deliver.bind(purchases);
      jest.spyOn(purchases, 'deliver').mockImplementationOnce(async (input) => {
        await deliver(input);
        throw new Error('private purchase dispatch details');
      });
      const save = jest.fn();
      expect(await recovery.runRetained(batch, asOf, 2, env, save)).toStrictEqual({
        delivery: {
          purchases: [null],
          issuances: rows.map(() => ({
            status: 'SIMULATED',
            addedPoints: points,
            frozenPoints: points,
          })),
          retry: true,
        },
        scan: null,
      });
      expect(save).not.toHaveBeenCalled();
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(resolveSettlement.mock.calls).toEqual([
        [organizationId, rows[0].purchase.settlementId],
      ]);
      expect(histories().orders).toMatchObject([{ netPoints: String(points) }]);

      const resumed = await recovery.runRetained(batch, asOf, 2, env);
      expect(resumed?.delivery.purchases).toEqual([{ addedPoints: 0 }, { addedPoints: points }]);
      expect(resumed?.scan?.stopReason).toBe('EXHAUSTED');
      const recovered = histories();
      expect((await recovery.runRetained(batch, asOf, 2, env))?.scan?.stopReason).toBe('EXHAUSTED');
      expect(histories()).toStrictEqual(recovered);
      for (const { purchase } of rows) {
        expect(purchases.reversal(purchase)?.postedGrants(purchase)).toHaveLength(1);
      }
      expect(db.$executeRaw).not.toHaveBeenCalled();
    }));

  it('retains both confirmed results when the second dispatch in each source throws', () =>
    runWithContext(system, async () => {
      const { batch, recovery, purchases, issuances, db, histories } = missedAwards();
      const purchase = purchases.deliver.bind(purchases);
      const issuance = issuances.deliverPendingIssuance.bind(issuances);
      jest
        .spyOn(purchases, 'deliver')
        .mockImplementationOnce(purchase)
        .mockRejectedValueOnce(new Error('purchase unavailable'));
      jest
        .spyOn(issuances, 'deliverPendingIssuance')
        .mockImplementationOnce(issuance)
        .mockRejectedValueOnce(new Error('issuance unavailable'));
      const posted = { status: 'SIMULATED', addedPoints: points, frozenPoints: points };
      expect(await recovery.runRetained(batch, asOf, 2, env)).toStrictEqual({
        delivery: {
          purchases: [{ addedPoints: points }, null],
          issuances: [posted, null],
          retry: true,
        },
        scan: null,
      });
      expect(db.$queryRaw).not.toHaveBeenCalled();
      const resumed = await recovery.runRetained(batch, asOf, 2, env);
      expect(resumed?.delivery.purchases).toEqual([{ addedPoints: 0 }, { addedPoints: points }]);
      expect(resumed?.delivery.issuances[1]).toStrictEqual(posted);
      expect(resumed?.scan?.stopReason).toBe('EXHAUSTED');
      const recovered = histories();
      expect(recovered.orders.map((order) => order.originalPoints)).toEqual(
        rows.map(() => String(points)),
      );
      expect(recovered.awards?.map((award) => award.originalPoints)).toEqual(
        rows.map(() => points),
      );
      expect(db.$executeRaw).not.toHaveBeenCalled();
    }));

  it('keeps both deliveries pending without a scan or points when both owners are unavailable', () =>
    runWithContext(system, async () => {
      const { recovery, batch, resolveSettlement, readIssuance, query, histories } = missedAwards();
      resolveSettlement.mockRejectedValueOnce(new Error('unavailable'));
      readIssuance.mockRejectedValueOnce(new Error('unavailable'));
      expect(await recovery.runRetained(batch, asOf, 2, env)).toStrictEqual({
        delivery: {
          purchases: [null],
          issuances: [{ status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' }],
          retry: true,
        },
        scan: null,
      });
      expect(query).not.toHaveBeenCalled();
      expect(histories()).toStrictEqual({ orders: [], awards: [] });
      expect((await recovery.runRetained(batch, asOf, 2, env))?.scan?.stopReason).toBe('EXHAUSTED');
    }));

  it('rejects invalid starts before either stream can post and skips disabled streams', () =>
    runWithContext(system, async () => {
      const { recovery, batch, resolveSettlement, readIssuance, issuances } = missedAwards();
      const partsOnly = {
        ...env,
        RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['parts', 'rewards'] },
      } as const;
      const run = () => recovery.runRetained(batch, asOf, 1, env);
      expect(await runWithContext(owner, run)).toBeNull();
      expect(await runWithContext({ ...system, organizationId: 'ORG-OTHER' }, run)).toBeNull();
      expect(await recovery.runRetained(batch, asOf, 0, env)).toBeNull();
      expect(
        await recovery.runRetained(batch, asOf, 1, { ...env, NODE_ENV: 'production' }),
      ).toBeNull();
      expect(await recovery.runRetained(batch, asOf, 1, partsOnly)).toBeNull();
      expect(
        await recovery.runRetained(
          { ...batch, issuances: [{ ...batch.issuances[0], organizationId: 'ORG-OTHER' }] },
          asOf,
          1,
          env,
        ),
      ).toBeNull();
      expect(
        await recovery.runRetained(
          { ...batch, purchases: [batch.purchases[0], { ...batch.purchases[1], headers: {} }] },
          asOf,
          1,
          env,
        ),
      ).toBeNull();
      batch.purchases[1].payload.payload.netAmountMinor = '98';
      expect(await run()).toBeNull();
      batch.purchases[1] = retainedRecord(rows[1].purchase);
      expect(resolveSettlement).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();
      const scan = jest.spyOn(issuances, 'reconcileTenant');
      const result = await recovery.runRetained({ ...batch, issuances: [] }, asOf, 1, partsOnly);
      expect(result?.scan?.next?.issuances).toBeNull();
      expect(scan).not.toHaveBeenCalled();
    }));
});

describe('durable retained delivery and bounded compensation', () => {
  let directory: string;
  beforeEach(() => {
    directory = createPendingFixtureDirectory();
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));
  const open = () => openPendingFixtureStore(directory);
  type Fixture = ReturnType<typeof missedAwards>;
  type Histories = Pick<Fixture, 'purchases' | 'issuances' | 'issuanceStore' | 'resolveSettlement'>;

  function reopenHistories(fixture: Fixture): Histories {
    const journal = new RewardFixtureJournal(open(), env);
    fixture.reopenPurchases(journal);
    const { purchases, issuanceStore, resolveSettlement } = fixture;
    const awards = journal.restoreIssuances(
      tenant,
      issuanceStore.owner,
      asOf,
      fixture.resolveFixture,
    );
    if (!awards) throw new Error('Missing issuance history');
    return {
      purchases,
      issuances: new IssuancePostingSimulation(awards),
      issuanceStore,
      resolveSettlement,
    };
  }

  function restart({ purchases, issuances }: Histories, budget: number) {
    return new RewardFixtureJournal(open(), env).run(
      tenant,
      new RewardFixtureRecovery(purchases, issuances),
      budget,
    );
  }

  function delivery(batch: Fixture['batch'], index: number) {
    return { ...start, purchases: [batch.purchases[index]], issuances: [batch.issuances[index]] };
  }

  function firstDelivery(
    batch: Fixture['batch'],
  ): Pick<Fixture['batch'], 'organizationId' | 'purchases' | 'issuances'> {
    return { organizationId, purchases: [batch.purchases[0]], issuances: [batch.issuances[0]] };
  }

  function withId(
    purchase: Fixture['batch']['purchases'][number],
    id: string,
  ): Fixture['batch']['purchases'][number] {
    const payload = { ...purchase.payload, eventId: id };
    return { ...purchase, id, payload, headers: envelopeHeaders(payload) };
  }

  function expectPosition(purchases: unknown, issuances: unknown): void {
    const record = open().read(organizationId);
    if (!record) throw new Error('Missing fixture checkpoint');
    expect(JSON.parse(record.slice(record.indexOf('\n') + 1))).toStrictEqual({
      version: 1,
      revisionId: expect.any(String),
      provinceId: env.RASTA_PROVINCE_PROFILE.provinceId,
      checkpoint: {
        version: 2,
        evidence: expectedEvidence(rows.length),
        organizationId,
        cutoff: asOf.getTime(),
        purchases,
        issuances,
      },
    });
  }

  function expectCompensatedOnce(
    { purchases, issuances, issuanceStore, resolveSettlement }: Histories,
    settlementReads = rows.length,
  ): void {
    expect(open().read(organizationId)).toBeNull();
    const restored = new RewardFixtureJournal(open(), env).restoreIssuances(
      tenant,
      issuanceStore.owner,
      asOf,
    );
    expect(resolveSettlement).toHaveBeenCalledTimes(settlementReads);
    for (const { purchase, award } of rows) {
      const order = purchases.reversal(purchase)?.balance(purchase);
      const issuance = issuances.reversal(award)?.balance(award);
      expect(order?.compensations).toHaveLength(1);
      expect(order?.netPoints).toBe(0n);
      expect(issuance?.offsets).toHaveLength(1);
      expect(issuance?.netPoints).toBe(0);
      expect(restored?.reversal(award)?.balance(award)).toStrictEqual(issuance);
    }
  }

  async function drainAwards(
    { batch, recovery, query, readIssuance }: Fixture,
    count = rows.length,
  ): Promise<RewardFixtureJournal> {
    const journal = new RewardFixtureJournal(open(), env);
    const before = new Date('2026-03-31T23:59:59Z');
    const read = readIssuance.getMockImplementation();
    if (!read) throw new Error('Missing issuance reader');
    // Both owners still confirm the grants through the original last page.
    const active = rows.slice(0, count);
    for (const { purchase } of active) {
      query.mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: purchase.settlementId,
          organizationId,
          payerOrganizationId: organizationId,
          sourceType: 'ORDER',
          grossAmountMinor: 100n,
          netAmountMinor: 100n,
          commissionAmountMinor: 0n,
          legCount: 2n,
          payerLegs: 1n,
          payeeLegs: 1n,
          commissionLegs: 0n,
          sourceReference: purchase.orderId,
          transactionType: 'MARKETPLACE_ORDER',
          businessLine: 'PARTS',
          status: 'SETTLED',
        },
      ]);
    }
    readIssuance.mockImplementation(async (...args: unknown[]) => ({
      ...(await read(...args)),
      status: 'ISSUED',
      revokedAt: null,
    }));
    const deliveryBatch = {
      ...batch,
      purchases: batch.purchases.slice(0, count),
      issuances: batch.issuances.slice(0, count),
    };
    expect(journal.stage(deliveryBatch, before)).toBe(true);
    expect(await journal.run(tenant, recovery, count)).toMatchObject({
      delivery: { retry: false },
      scan: {
        stopReason: 'EXHAUSTED',
        pages: active.map(() => ({
          purchases: [{ status: 'NO_APPLIED_REVERSAL' }],
          issuances: [{ status: 'ACTIVE' }],
        })),
      },
    });
    expect(open().read(organizationId)).toBeNull();
    query.mockClear();
    readIssuance.mockClear().mockImplementation(read);
    return journal;
  }

  it('scans saved grants after a later refund and revocation without restaging either delivery', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      await drainAwards(fixture);
      const journal = new RewardFixtureJournal(open(), env);
      fixture.reopenPurchases(journal);
      const awards = journal.restoreIssuances(tenant, fixture.issuanceStore.owner, asOf);
      if (!awards) throw new Error('Missing issuance history');
      const restored = { ...fixture, issuances: new IssuancePostingSimulation(awards) };
      const { purchases, issuances, query, readIssuance } = restored;
      for (const { purchase, award } of rows) {
        expect(purchases.reversal(purchase)?.balance(purchase)?.netPoints).toBe(BigInt(points));
        expect(issuances.reversal(award)?.balance(award)?.netPoints).toBe(points);
      }

      const recovery = new RewardFixtureRecovery(purchases, issuances);
      expect(journal.startScan(start, asOf, recovery)).toBe(true);
      expect(journal.startScan(start, asOf, recovery)).toBe(false);
      expect(await restart(restored, 0)).toBeNull();
      expectPosition({ limit: 1 }, { limit: 1 });
      expect(query).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();

      readIssuance.mockRejectedValueOnce(new Error('unavailable'));
      expect(await restart(restored, 2)).toMatchObject({
        delivery: null,
        scan: {
          stopReason: 'RETRY',
          pages: [{ purchases: [{ status: 'COMPENSATED', compensatedGrants: 1 }] }],
        },
      });
      expectPosition({ cursor: rows[0].purchase.orderId, limit: 1 }, { limit: 1 });
      expect(await restart(restored, 1)).toMatchObject({
        delivery: null,
        scan: { stopReason: 'BUDGET_EXHAUSTED' },
      });
      expectPosition(null, { cursor: rows[0].award.issuanceId, limit: 1 });
      expect((await restart(restored, 1))?.scan?.stopReason).toBe('EXHAUSTED');
      expectCompensatedOnce(restored);

      fixture.reopenPurchases(journal);
      const saved = { ...restored, purchases: fixture.purchases };
      expect(
        journal.startScan(start, asOf, new RewardFixtureRecovery(saved.purchases, issuances)),
      ).toBe(true);
      expect(await restart(saved, 2)).toMatchObject({
        delivery: null,
        scan: {
          stopReason: 'EXHAUSTED',
          pages: rows.map(() => ({
            purchases: [{ status: 'ALREADY_COMPENSATED', compensatedGrants: 0 }],
            issuances: [{ status: 'REPLAY', addedPoints: 0 }],
          })),
        },
      });
      expectCompensatedOnce(saved);
    }));

  it('retries one interrupted revocation without changing the sibling statement', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const journal = await drainAwards(fixture);
      const { issuances, readIssuance, recovery } = fixture;
      const [{ award: sibling }, { award: target }] = rows;
      const read = readIssuance.getMockImplementation();
      if (!read) throw new Error('Missing issuance reader');
      readIssuance.mockImplementation(async (org: string, id: string) => {
        const record = await read(org, id);
        return record && id === sibling.issuanceId
          ? { ...record, status: 'ISSUED', revokedAt: null }
          : record;
      });

      const statements = (simulation: IssuancePostingSimulation) =>
        runWithContext(owner, () =>
          rows.map(({ award }) => simulation.myStatement(award.issuanceId)),
        );
      const active = {
        originalPoints: String(points),
        compensationPoints: '0',
        remainingPoints: String(points),
      };
      const reversed = { ...active, compensationPoints: String(-points), remainingPoints: '0' };
      expect(statements(issuances)).toStrictEqual([active, active]);
      expect(journal.startScan(start, asOf, recovery)).toBe(true);
      expect(await restart(fixture, 1)).toMatchObject({
        scan: {
          stopReason: 'BUDGET_EXHAUSTED',
          pages: [
            { issuances: [{ issuanceId: sibling.issuanceId, status: 'ACTIVE', addedPoints: 0 }] },
          ],
        },
      });

      // Interrupt after applying the offset in memory, before saving the page and cursor together.
      const store = open();
      const savePostings = jest.fn(store.savePostings).mockReturnValueOnce(false);
      const interrupted = new RewardFixtureJournal({ ...store, savePostings }, env);
      expect(await interrupted.run(tenant, recovery, 1)).toBeNull();
      expect(savePostings).toHaveBeenCalledTimes(1);
      expect(statements(issuances)).toStrictEqual([active, reversed]);
      expectPosition(
        { cursor: rows[0].purchase.orderId, limit: 1 },
        { cursor: sibling.issuanceId, limit: 1 },
      );

      const resumed = reopenHistories(fixture);
      const signal = { ...tenant, issuanceId: target.issuanceId, status: 'REVOKED' };
      const foreign = { organizationId: 'ORG-TEST-OTHER' };
      const pending = new LocalIssuanceDispatcher(resumed.issuances, env);
      // Even a valid request from another tenant cannot reuse the interrupted owner's evidence.
      const evidence: unknown = await readIssuance.mock.results.at(-1)?.value;
      expect(evidence).toMatchObject({ ...target, status: 'REVOKED' });
      readIssuance.mockResolvedValueOnce(evidence);
      await expect(
        runWithContext({ ...system, ...foreign }, () =>
          pending.dispatch({ ...signal, ...foreign }, asOf),
        ),
      ).resolves.toStrictEqual({ status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' });
      expect(
        runWithContext({ ...owner, ...foreign }, () =>
          resumed.issuances.myStatement(target.issuanceId),
        ),
      ).toBeNull();
      expect(statements(resumed.issuances)).toStrictEqual([active, active]);
      expect(await restart(resumed, 1)).toMatchObject({
        delivery: null,
        scan: {
          stopReason: 'EXHAUSTED',
          pages: [
            {
              issuances: [
                { issuanceId: target.issuanceId, status: 'SIMULATED', addedPoints: -points },
              ],
            },
          ],
        },
      });
      expect(open().read(organizationId)).toBeNull();

      const restored = reopenHistories(fixture).issuances;
      const adapter = new LocalIssuanceDispatcher(restored, env);
      await expect(adapter.dispatch(signal, asOf)).resolves.toStrictEqual({
        status: 'REPLAY',
        addedPoints: 0,
      });
      expect(readIssuance.mock.calls).toStrictEqual([
        [organizationId, sibling.issuanceId],
        [organizationId, target.issuanceId],
        [foreign.organizationId, target.issuanceId],
        [organizationId, target.issuanceId],
        [organizationId, target.issuanceId],
      ]);
      expect(restored.reversal(sibling)?.balance(sibling)).toStrictEqual({
        netPoints: points,
        offsets: [],
      });
      expect(restored.reversal(target)?.balance(target)).toMatchObject({
        netPoints: 0,
        offsets: [
          { issuanceId: target.issuanceId, ruleId: fixture.detail.ruleId, points: -points },
        ],
      });
      expect(statements(restored)).toStrictEqual([active, reversed]);
    }));

  it('reads and compensates only the enabled stream while retaining the other history', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      await drainAwards(fixture);
      const { recovery, query, readIssuance } = fixture;
      const store = open();
      const awards = store.readIssuances(organizationId);
      const readIssuances = jest.fn(store.readIssuances);
      const partsOnly = new RewardFixtureJournal(
        { ...store, readIssuances },
        {
          ...env,
          RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['parts', 'rewards'] },
        },
      );
      expect(partsOnly.startScan(start, asOf, recovery)).toBe(true);
      expect(await partsOnly.run(tenant, recovery, rows.length)).toMatchObject({
        delivery: null,
        scan: {
          stopReason: 'EXHAUSTED',
          pages: rows.map(() => ({ purchases: [{ status: 'COMPENSATED' }], issuances: null })),
        },
      });
      expect(readIssuances).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();
      expect(store.readIssuances(organizationId)).toBe(awards);

      query.mockClear();
      const orders = store.readPurchases(organizationId);
      const readPurchases = jest.fn(store.readPurchases);
      const insuranceOnly = new RewardFixtureJournal(
        { ...store, readPurchases },
        {
          ...env,
          RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['insurance', 'rewards'] },
        },
      );
      expect(insuranceOnly.startScan(start, asOf, recovery)).toBe(true);
      expect((await insuranceOnly.run(tenant, recovery, rows.length))?.scan?.stopReason).toBe(
        'EXHAUSTED',
      );
      expect(readPurchases).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      expect(store.readPurchases(organizationId)).toBe(orders);
      expectCompensatedOnce(fixture);
    }));

  it('keeps an arrival that wins the last page write and retries the offsets exactly once', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery } = fixture;
      const journal = await drainAwards(fixture, 1);
      expect(journal.startScan(start, asOf, recovery)).toBe(true);
      const store = open();
      const orders = store.readPurchases(organizationId);
      const awards = store.readIssuances(organizationId);
      const arrival = jest.fn(() => journal.stage(delivery(batch, 1), asOf));
      const stale = new RewardFixtureJournal(
        {
          ...store,
          savePostings(...args) {
            arrival();
            return store.savePostings(...args);
          },
        },
        env,
      );
      expect(await stale.run(tenant, recovery, 1)).toBeNull();
      expect(arrival).toHaveReturnedWith(true);
      expect(open().readPurchases(organizationId)).toBe(orders);
      expect(open().readIssuances(organizationId)).toBe(awards);
      expect(await restart(fixture, 1)).toMatchObject({
        delivery: null,
        queued: 1,
        scan: {
          stopReason: 'EXHAUSTED',
          pages: [
            {
              purchases: [{ status: 'ALREADY_COMPENSATED', compensatedGrants: 0 }],
              issuances: [{ status: 'REPLAY', addedPoints: 0 }],
            },
          ],
        },
      });
      expect(journal.startScan(start, asOf, recovery)).toBe(false);
      expect((await restart(fixture, 2))?.scan?.stopReason).toBe('EXHAUSTED');
      expectCompensatedOnce(fixture);
    }));

  it('keeps an arrival after the final commit even if the acknowledgement is lost', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery } = fixture;
      const journal = await drainAwards(fixture, 1);
      expect(journal.startScan(start, asOf, recovery)).toBe(true);
      const store = open();
      const arrival = jest.fn(() => journal.stage(batch, asOf));
      const interrupted = new RewardFixtureJournal(
        {
          ...store,
          savePostings(...args) {
            if (!store.savePostings(...args)) return false;
            if (args[2].clearPending) {
              arrival();
              throw new Error('Lost acknowledgement');
            }
            return true;
          },
        },
        env,
      );
      expect(await interrupted.run(tenant, recovery, 1)).toBeNull();
      expect(arrival).toHaveReturnedWith(true);
      const restored = reopenHistories(fixture);
      expect(await restart(restored, 2)).toMatchObject({
        delivery: {
          purchases: [{ addedPoints: points }],
          issuances: [{ addedPoints: points }],
          retry: false,
        },
        scan: {
          stopReason: 'EXHAUSTED',
          pages: [
            { purchases: [{ compensatedGrants: 0 }], issuances: [{ addedPoints: 0 }] },
            { purchases: [{ compensatedGrants: 1 }], issuances: [{ addedPoints: -points }] },
          ],
        },
      });
      expect(await restart(restored, 1)).toBeNull();
      expect(journal.stage(batch, asOf)).toBe(false);
      expectCompensatedOnce(restored);
    }));

  it('requires an idle, matching tenant history and a valid system request before scanning', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { recovery, query, readIssuance } = fixture;
      expect(new RewardFixtureJournal(open(), env).startScan(start, asOf, recovery)).toBe(false);
      const journal = await drainAwards(fixture);
      const begin = () => journal.startScan(start, asOf, recovery);
      expect(runWithContext(owner, begin)).toBe(false);
      expect(runWithContext({ ...system, organizationId: 'ORG-OTHER' }, begin)).toBe(false);
      expect(journal.startScan({ ...start, organizationId: 'ORG-OTHER' }, asOf, recovery)).toBe(
        false,
      );
      expect(journal.startScan({ ...start, purchaseLimit: 0 }, asOf, recovery)).toBe(false);
      expect(
        journal.startScan({ ...start, issuanceLimit: issuanceHistoryMaxLimit + 1 }, asOf, recovery),
      ).toBe(false);
      expect(journal.startScan(fixture.batch, asOf, recovery)).toBe(false);
      expect(journal.startScan(start, new Date(NaN), recovery)).toBe(false);
      expect(journal.startScan(start, asOf, missedAwards().recovery)).toBe(false);
      expect(
        new RewardFixtureJournal(open(), { ...env, NODE_ENV: 'production' }).startScan(
          start,
          asOf,
          recovery,
        ),
      ).toBe(false);
      expect(open().read(organizationId)).toBeNull();
      expect(query).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();
    }));

  async function interruptedWithAppend(): Promise<Fixture> {
    const fixture = missedAwards();
    const { batch, recovery, purchases, query, readIssuance } = fixture;
    const journal = new RewardFixtureJournal(open(), env);
    expect(journal.stage({ ...batch, issuances: batch.issuances.slice(0, 1) }, asOf)).toBe(true);
    expect(journal.restartScan(tenant, recovery)).toBe(false);
    // Interrupt the second page after the only known issuance was compensated.
    const reconcile = purchases.reconcileTenant.bind(purchases);
    jest
      .spyOn(purchases, 'reconcileTenant')
      .mockImplementationOnce(reconcile)
      .mockResolvedValueOnce(null);
    expect(await journal.run(tenant, recovery, 2)).toBeNull();
    expect(journal.restartScan(tenant, recovery)).toBe(false);
    expect(
      await recovery.replayRetained(
        { ...tenant, purchases: [], issuances: batch.issuances.slice(1) },
        asOf,
        env,
      ),
    ).toMatchObject({ retry: false, issuances: [{ status: 'SIMULATED', addedPoints: points }] });
    query.mockClear();
    readIssuance.mockClear();
    return fixture;
  }

  it('rewinds both streams after an award arrives on the exhausted side of an interrupted scan', () =>
    runWithContext(system, async () => {
      const fixture = await interruptedWithAppend();
      const { recovery, query, readIssuance, issuanceStore } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      const stale = store.read(organizationId);
      expect(await journal.run(tenant, recovery, 1)).toBeNull();
      expect(store.read(organizationId)).toBe(stale);
      expect(journal.restartScan(tenant, recovery)).toBe(true);
      expectPosition({ limit: 1 }, { limit: 1 });
      expect(journal.restartScan(tenant, recovery)).toBe(false);
      expect(query).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();

      const reopened = new RewardFixtureJournal(open(), env);
      fixture.reopenPurchases(reopened);
      const awards = reopened.restoreIssuances(tenant, issuanceStore.owner, asOf);
      if (!awards) throw new Error('Missing issuance history');
      const restored = { ...fixture, issuances: new IssuancePostingSimulation(awards) };
      expect(await restart(restored, 2)).toMatchObject({
        delivery: null,
        scan: {
          stopReason: 'EXHAUSTED',
          pages: [
            {
              purchases: [
                {
                  orderId: rows[0].purchase.orderId,
                  status: 'ALREADY_COMPENSATED',
                  compensatedGrants: 0,
                },
              ],
              issuances: [
                { issuanceId: rows[0].award.issuanceId, status: 'REPLAY', addedPoints: 0 },
              ],
            },
            {
              purchases: [
                { orderId: rows[1].purchase.orderId, status: 'COMPENSATED', compensatedGrants: 1 },
              ],
              issuances: [
                { issuanceId: rows[1].award.issuanceId, status: 'SIMULATED', addedPoints: -points },
              ],
            },
          ],
        },
      });
      expectCompensatedOnce(restored);
    }));

  it('reopens an exhausted empty purchase stream after new postings', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery } = fixture;
      const journal = new RewardFixtureJournal(open(), env);
      expect(journal.stage({ ...batch, purchases: [] }, asOf)).toBe(true);
      const first = await journal.run(tenant, recovery, 1);
      const saved = recovery.checkpoint(first?.scan?.next);
      if (!saved) throw new Error('Missing fixture checkpoint');
      expect(saved.purchases).toBeNull();
      expect(saved.evidence.purchases).toBe(0);
      expect(
        await recovery.replayRetained(
          { ...tenant, purchases: batch.purchases, issuances: [] },
          asOf,
          env,
        ),
      ).toMatchObject({ retry: false });
      expect(recovery.restore(tenant, saved)).toBeNull();
      expect(recovery.restartScan(tenant, { ...saved, cutoff: saved.cutoff + 1 })).toBeNull();
      expect(journal.restartScan(tenant, recovery)).toBe(true);
      expectPosition({ limit: 1 }, { limit: 1 });
      expect((await restart(fixture, 2))?.scan?.stopReason).toBe('EXHAUSTED');
      expectCompensatedOnce(fixture);
    }));

  it.each(['restart', 'history update'])(
    'preserves a concurrent %s when replacing a scan',
    (writer) =>
      runWithContext(system, async () => {
        const { recovery } = await interruptedWithAppend();
        const store = open();
        const saved = store.read(organizationId);
        const snapshot = () => [
          store.read(organizationId),
          store.readPurchases(organizationId),
          store.readIssuances(organizationId),
        ];
        let won = false;
        let winner: ReturnType<typeof snapshot> | undefined;
        const stale = new RewardFixtureJournal(
          {
            ...store,
            savePostings(...args) {
              if (writer === 'restart') {
                won = new RewardFixtureJournal(open(), env).restartScan(tenant, recovery);
              } else {
                // A page writer can save the new award before moving its cursor.
                const [id, pending, changes] = args;
                const histories = { ...changes };
                delete histories.replacePending;
                won = open().savePostings(id, pending, histories);
              }
              winner = snapshot();
              return store.savePostings(...args);
            },
          },
          env,
        );
        expect(stale.restartScan(tenant, recovery)).toBe(false);
        expect(won).toBe(true);
        expect(snapshot()).toStrictEqual(winner);
        if (writer === 'restart') expectPosition({ limit: 1 }, { limit: 1 });
        else expect(store.read(organizationId)).toBe(saved);
      }),
  );

  it('rejects a foreign history or caller before replacing an invalidated cursor', () =>
    runWithContext(system, async () => {
      const { recovery, query, readIssuance } = await interruptedWithAppend();
      const store = open();
      const saved = store.read(organizationId);
      const history = store.readIssuances(organizationId);
      if (!history) throw new Error('Missing issuance history');
      const foreign = { organizationId: 'ORG-TEST-OTHER' };
      const body = history
        .slice(history.indexOf('\n') + 1)
        .replace(organizationId, foreign.organizationId);
      const record = createHash('sha256').update(body).digest('hex') + '\n' + body;
      const savePostings = jest.fn(store.savePostings);
      const journal = new RewardFixtureJournal({ ...store, savePostings }, env);
      for (const evidence of [record, null, undefined]) {
        const swapped = new RewardFixtureJournal(
          { ...store, savePostings, readIssuances: () => evidence },
          env,
        );
        expect(swapped.restartScan(tenant, recovery)).toBe(false);
      }
      expect(journal.restartScan(foreign, recovery)).toBe(false);
      expect(runWithContext(owner, () => journal.restartScan(tenant, recovery))).toBe(false);
      expect(
        new RewardFixtureJournal(
          { ...store, savePostings },
          { ...env, NODE_ENV: 'production' },
        ).restartScan(tenant, recovery),
      ).toBe(false);
      expect(savePostings).not.toHaveBeenCalled();
      expect(store.read(organizationId)).toBe(saved);
      expect(store.readIssuances(organizationId)).toBe(history);
      expect(query).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();
    }));

  it('rejects reordered or truncated stores before either stream advances, then resumes once', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery, issuanceStore, db, query, readIssuance } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(batch, asOf)).toBe(true);
      const first = await journal.run(tenant, recovery, 1);
      expect(first?.scan?.stopReason).toBe('BUDGET_EXHAUSTED');
      const position = recovery.checkpoint(first?.scan?.next);
      const orders = fixture.purchases.checkpointTenant(tenant);
      const issued = issuanceStore.checkpoint(tenant);
      if (!orders || !issued || !position) throw new Error('Missing fixture snapshots');
      const pending = store.read(organizationId);
      const completed = store.readPurchases(organizationId);
      const completedIssuances = store.readIssuances(organizationId);
      expect(completedIssuances).toBeTruthy();
      query.mockClear();
      readIssuance.mockClear();

      const reopen = (postings = orders.postings, awards = issued.awards) => {
        const purchases = PurchasePostingFixtureStore.restoreTenant(
          db,
          tenant,
          roundTrip({ ...orders, postings }),
        );
        const issuances = IssuancePostingFixtureStore.restore(
          issuanceStore.owner,
          tenant,
          roundTrip({ ...issued, awards }),
          asOf,
        );
        if (!purchases || !issuances) throw new Error('Invalid standalone fixture stores');
        return {
          purchases: new PurchasePostingSimulation(jest.fn(), jest.fn(), purchases),
          issuances: new IssuancePostingSimulation(issuances),
        };
      };

      // Older purchase checkpoints can have offsets without the newer receipt reference.
      const legacyPostings = orders.postings.map((row) => ({ ...row, compensationRef: undefined }));
      for (const { purchases, issuances } of [
        reopen(undefined, [...issued.awards].reverse()),
        reopen(undefined, issued.awards.slice(0, 1)),
        reopen(
          undefined,
          issued.awards.map(({ grant, evidence }) => ({
            grant,
            evidence: { ...evidence, offsets: [] },
          })),
        ),
        reopen(
          undefined,
          issued.awards.map(({ grant, evidence }) => ({
            grant: { ...grant, periodCap: grant.periodCap + 1 },
            evidence,
          })),
        ),
        reopen([...orders.postings].reverse()),
        reopen(orders.postings.slice(0, 1)),
        reopen(legacyPostings.map((row) => ({ ...row, offsets: [] }))),
        reopen(legacyPostings),
      ]) {
        const wrong = new RewardFixtureRecovery(purchases, issuances);
        expect(await new RewardFixtureJournal(open(), env).run(tenant, wrong, 1)).toBeNull();
        expect(wrong.restore(tenant, roundTrip(position))).toBeNull();
        expect(store.read(organizationId)).toBe(pending);
        expect(store.readPurchases(organizationId)).toBe(completed);
        expect(store.readIssuances(organizationId)).toBe(completedIssuances);
        expect(query).not.toHaveBeenCalled();
        expect(readIssuance).not.toHaveBeenCalled();
      }

      const restored = { ...fixture, ...reopen() };
      expect((await restart(restored, 1))?.scan?.stopReason).toBe('EXHAUSTED');
      expect(readIssuance).toHaveBeenCalledTimes(1);
      expect(readIssuance.mock.calls[0]?.[1]).toBe(rows[1].award.issuanceId);
      expectCompensatedOnce(restored);
      expect(await restart(restored, 1)).toBeNull();
    }));

  it('discards delivered payloads and resumes the final page from disk after a failed commit', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(batch, asOf)).toBe(true);
      expect(await journal.resume(tenant, recovery)).toBeNull();
      expect(await journal.run(tenant, recovery, 1)).toMatchObject({
        delivery: { retry: false },
        scan: { stopReason: 'BUDGET_EXHAUSTED' },
      });
      expectPosition(
        { cursor: rows[0].purchase.orderId, limit: 1 },
        { cursor: rows[0].award.issuanceId, limit: 1 },
      );
      const saved = store.read(organizationId);
      expect(journal.stage(batch, asOf)).toBe(false);
      expect(await journal.resume(tenant, recovery)).toBeNull();
      const orders = store.readPurchases(organizationId);
      const awards = store.readIssuances(organizationId);
      const savePostings = jest.fn(store.savePostings).mockReturnValue(false);
      const interrupted = new RewardFixtureJournal({ ...open(), savePostings }, env);
      const original = fixture.purchases.checkpointTenant(tenant);
      const first = fixture.reopenPurchases(interrupted);
      expect(first.checkpointTenant(tenant)).toStrictEqual(original);
      expect(fixture.histories().orders.map((order) => order.netPoints)).toEqual([
        '0',
        String(points),
      ]);
      const resumed = new RewardFixtureRecovery(fixture.purchases, fixture.issuances);
      expect(await interrupted.run(tenant, resumed, 1)).toBeNull();
      expect(savePostings).toHaveBeenCalledWith(
        organizationId,
        saved,
        expect.objectContaining({ clearPending: true }),
      );
      expect(store.read(organizationId)).toBe(saved);
      expect(store.readPurchases(organizationId)).toBe(orders);
      expect(store.readIssuances(organizationId)).toBe(awards);
      const restored = reopenHistories(fixture);
      expect(await restart(restored, 1)).toMatchObject({
        delivery: null,
        scan: {
          stopReason: 'EXHAUSTED',
          pages: [
            {
              purchases: [
                {
                  orderId: rows[1].purchase.orderId,
                  status: 'COMPENSATED',
                  compensatedGrants: 1,
                },
              ],
              issuances: [
                { issuanceId: rows[1].award.issuanceId, status: 'SIMULATED', addedPoints: -points },
              ],
            },
          ],
        },
      });
      expect(await restart(restored, 1)).toBeNull();
      const completed = fixture.reopenPurchases(new RewardFixtureJournal(open(), env));
      const { ruleId, periodKey } = fixture.detail;
      const usage = { ...tenant, userId, ruleId, periodKey };
      expect(completed.usedPoints(usage)).toBe(BigInt(points * rows.length));
      expect(completed.usedPoints({ ...usage, organizationId: 'ORG-TEST-OTHER' })).toBeNull();
      expect(fixture.histories().orders).toStrictEqual(
        rows.map(({ purchase }) => ({
          orderId: purchase.orderId,
          originalPoints: String(points),
          compensationPoints: String(-points),
          netPoints: '0',
        })),
      );
      expect(fixture.histories({ ...owner, userId: 'USR-OTHER' }).orders).toEqual([]);
      expect(fixture.histories({ ...owner, organizationId: 'ORG-TEST-OTHER' }).orders).toEqual([]);
      expectCompensatedOnce(restored);
    }));

  it('stops at a failed page save and safely repeats just that page before continuing', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery, histories } = fixture;
      const store = open();
      const savePostings = jest
        .fn(store.savePostings)
        .mockImplementationOnce(store.savePostings)
        .mockReturnValueOnce(false);
      const journal = new RewardFixtureJournal({ ...store, savePostings }, env);
      expect(journal.stage(batch, asOf)).toBe(true);
      expect(await journal.run(tenant, recovery, 2)).toBeNull();
      expectPosition({ limit: 1 }, { limit: 1 });
      expect(savePostings).toHaveBeenLastCalledWith(
        organizationId,
        open().read(organizationId),
        expect.objectContaining({ replacePending: expect.any(String) }),
      );
      const reopened = new RewardFixtureJournal(open(), env);
      const orders = reopened.restorePurchases(tenant, fixture.db);
      const awards = reopened.restoreIssuances(tenant, fixture.issuanceStore.owner, asOf);
      expect(
        orders?.reversal(rows[0].purchase)?.balance(rows[0].purchase)?.compensations,
      ).toHaveLength(0);
      expect(awards?.reversal(rows[0].award)?.balance(rows[0].award)?.offsets).toHaveLength(0);
      expect(histories().orders.map((order) => order.netPoints)).toEqual(['0', String(points)]);
      expect(histories().awards?.map((award) => award.remainingPoints)).toEqual([0, points]);
      expect(await restart(fixture, 2)).toMatchObject({
        delivery: null,
        scan: {
          stopReason: 'EXHAUSTED',
          pages: [
            { purchases: [{ compensatedGrants: 0 }], issuances: [{ addedPoints: 0 }] },
            { purchases: [{ compensatedGrants: 1 }], issuances: [{ addedPoints: -points }] },
          ],
        },
      });
      expectCompensatedOnce(fixture);
    }));

  it.each(['purchases', 'issuances'] as const)(
    'pins only the refused second page of %s and lets only one restart finish',
    (refused) =>
      runWithContext(system, async () => {
        const fixture = missedAwards();
        const { batch, recovery, purchases, issuances, histories } = fixture;
        const journal = new RewardFixtureJournal(open(), env);
        const orderFailed = refused === 'purchases';
        if (orderFailed) {
          const scan = purchases.reconcileTenant.bind(purchases);
          jest
            .spyOn(purchases, 'reconcileTenant')
            .mockImplementationOnce(scan)
            .mockResolvedValueOnce(null);
        } else {
          const scan = issuances.reconcileTenant.bind(issuances);
          jest
            .spyOn(issuances, 'reconcileTenant')
            .mockImplementationOnce(scan)
            .mockResolvedValueOnce(null);
        }
        expect(journal.stage(batch, asOf)).toBe(true);
        const order = [{ compensatedGrants: 1 }];
        const award = [{ addedPoints: -points }];
        expect(await journal.run(tenant, recovery, 2)).toMatchObject({
          delivery: {
            purchases: rows.map(() => ({ addedPoints: points })),
            issuances: rows.map(() => ({ status: 'SIMULATED', addedPoints: points })),
          },
          scan: {
            stopReason: 'RETRY',
            pages: [
              { purchases: order, issuances: award },
              { purchases: orderFailed ? null : order, issuances: orderFailed ? award : null },
            ],
          },
        });
        expectPosition(
          orderFailed ? { cursor: rows[0].purchase.orderId, limit: 1 } : null,
          orderFailed ? null : { cursor: rows[0].award.issuanceId, limit: 1 },
        );
        const posted = histories();
        expect(posted.orders.map((item) => item.originalPoints)).toEqual(
          rows.map(() => String(points)),
        );
        expect(posted.awards?.map((item) => item.originalPoints)).toEqual(rows.map(() => points));
        const restored = reopenHistories(fixture);
        const exhausted = orderFailed
          ? jest.spyOn(restored.issuances, 'reconcileTenant')
          : jest.spyOn(restored.purchases, 'reconcileTenant');
        const attempts = await Promise.all([restart(restored, 1), restart(restored, 1)]);
        expect(attempts).toContain(null);
        expect(attempts.find((attempt) => attempt)).toMatchObject({
          delivery: null,
          scan: {
            stopReason: 'EXHAUSTED',
            pages: [
              { purchases: orderFailed ? order : null, issuances: orderFailed ? null : award },
            ],
          },
        });
        expect(exhausted).not.toHaveBeenCalled();
        expectCompensatedOnce(restored);
      }),
  );

  function resumeWorker(fixture: Fixture, budget: number) {
    const { purchases, issuances } = reopenHistories(fixture);
    return new RewardFixtureRecovery(purchases, issuances).runJournalOutcome(
      new RewardFixtureJournal(open(), env),
      organizationId,
      budget,
    );
  }

  it('lets the worker compensate a queued purchase across restarts while the first refund is partial', () =>
    runWithContext(system, async () => {
      const [first, second] = rows.map(({ purchase }) => purchase);
      const partial = new Set([first.orderId]);
      const fixture = missedAwards(partial);
      const journal = new RewardFixtureJournal(open(), env);
      const resume = (budget: number) => resumeWorker(fixture, budget);
      const receipt = (orderId: string) =>
        runWithContext(owner, () => fixture.purchases.myCompensationReceipt(orderId));
      expect(journal.stage(delivery(fixture.batch, 0), asOf)).toBe(true);
      expect(await fixture.recovery.runJournal(journal, organizationId, 1)).toBe('RETRY');
      expect(journal.stage(delivery(fixture.batch, 1), asOf)).toBe(true);
      const store = open();
      const before = store.read(organizationId);
      const savePostings = jest.fn(store.savePostings).mockReturnValueOnce(false);
      const interrupted = new RewardFixtureJournal({ ...store, savePostings }, env);
      expect(await fixture.recovery.runJournal(interrupted, organizationId, 1)).toBe('FAILED');
      expect(savePostings).toHaveBeenCalledTimes(1);
      expect(store.read(organizationId)).toBe(before);
      expect(fixture.purchases.reversal(second)).toBeNull();
      const promotion = await resume(1);
      const partialPage = await resume(1);
      const record = open().read(organizationId);
      if (!record) throw new Error('Missing deferred checkpoint');
      const { checkpoint } = JSON.parse(record.slice(record.indexOf('\n') + 1)) as {
        checkpoint: object;
      };
      expect(checkpoint).toMatchObject({
        purchases: { cursor: first.orderId, limit: 1 },
        deferredPurchases: { limit: 1 },
      });
      const current = reopenHistories(fixture);
      const partialReceipts = current.purchases.reversal(first)?.partialRefundReceipts(first);
      expect(partialReceipts).toStrictEqual([
        { reversalId: rows[0].reversalId, receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/) },
      ]);
      const recovery = new RewardFixtureRecovery(current.purchases, current.issuances);
      expect(recovery.restore({ organizationId: 'ORG-OTHER' }, checkpoint)).toBeNull();
      expect(
        recovery.restore(tenant, { ...checkpoint, deferredPurchases: { limit: 2 } }),
      ).toBeNull();
      const secondPage = await resume(1);
      expect(receipt(first.orderId)).toBeNull();
      const ready = receipt(second.orderId);
      expect(ready).toMatchObject({
        receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
        lines: [
          { lineRef: expect.any(String), compensationPoints: String(-points), netPoints: '0' },
        ],
      });
      expect(promotion.stopReason).toBe('BUDGET_EXHAUSTED');
      expect(partialPage.stopReason).toBe('BUDGET_EXHAUSTED');
      expect(secondPage).toEqual({
        stopReason: 'RETRY',
        streams: { purchases: 'RETRY', issuances: 'EXHAUSTED' },
      });
      expect((await resume(2)).stopReason).toBe('RETRY');
      expect(receipt(first.orderId)).toBeNull();
      expect(receipt(second.orderId)).toEqual(ready);
      partial.clear();
      expect((await resume(2)).stopReason).toBe('EXHAUSTED');
      const restored = reopenHistories(fixture);
      expect(restored.purchases.reversal(first)?.partialRefundReceipts(first)).toStrictEqual(
        partialReceipts,
      );
      expect(restored.purchases.reversal(second)?.partialRefundReceipts(second)).toBeNull();
      expect(receipt(first.orderId)).not.toBeNull();
      expect(receipt(first.orderId)?.receiptRef).not.toBe(ready?.receiptRef);
      expect(receipt(second.orderId)).toEqual(ready);
      expectCompensatedOnce(restored);
      for (const purchase of [first, second]) {
        const reversal = restored.purchases.reversal(purchase);
        const grants = reversal?.postedGrants(purchase);
        expect(reversal?.balance(purchase)?.compensations).toStrictEqual(
          grants?.map((grant) => ({ grantId: grant.id, points: -BigInt(grant.points) })),
        );
      }
    }));

  it('follows a committed transfer after a lost reply and replays the partial refund once', () =>
    runWithContext(system, async () => {
      const [{ purchase: first }, { purchase: second }] = rows;
      const partial = new Set([first.orderId]);
      const fixture = missedAwards(partial);
      const { batch, recovery, resolveSettlement } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(delivery(batch, 0), asOf)).toBe(true);
      expect(await recovery.runJournal(journal, organizationId, 1)).toBe('RETRY');
      expect(journal.stage(delivery(batch, 1), asOf)).toBe(true);
      const receipts = fixture.purchases.reversal(first)?.partialRefundReceipts(first);
      expect(receipts).toHaveLength(1);

      const candidate = store.recoveryCandidate(organizationId, env, false);
      if (!candidate) throw new Error('Missing pending recovery');
      const save = store.savePostings;
      const writes = jest.spyOn(store, 'savePostings').mockImplementationOnce((...args) => {
        if (!save(...args)) return false;
        throw new Error('Lost transfer reply');
      });
      expect(await recovery.runJournal(candidate.journal, organizationId, 2)).toBe(
        'BUDGET_EXHAUSTED',
      );
      // Transfer, initial checkpoint of the promoted delivery, then its first page.
      expect(writes).toHaveBeenCalledTimes(3);
      expect(writes.mock.results[0]?.type).toBe('throw');
      expect(writes.mock.calls[1][1]).toBe(writes.mock.calls[0][2].replacePending);
      expect(writes.mock.calls[2][1]).toBe(writes.mock.calls[1][2].replacePending);
      expect(resolveSettlement).toHaveBeenCalledTimes(2);
      expect((await resumeWorker(fixture, 1)).stopReason).toBe('RETRY');
      expect(fixture.purchases.reversal(second)?.balance(second)?.netPoints).toBe(0n);
      expect(fixture.purchases.reversal(first)?.balance(first)?.netPoints).toBe(BigInt(points));
      partial.clear();
      expect((await resumeWorker(fixture, 2)).stopReason).toBe('EXHAUSTED');
      const restored = reopenHistories(fixture);
      expect(restored.purchases.reversal(first)?.partialRefundReceipts(first)).toEqual(receipts);
      expectCompensatedOnce(restored);
    }));

  it('pins pending, unavailable, foreign or conflicting evidence before handing a retry to a queued scan', () =>
    runWithContext(system, async () => {
      const [{ purchase: first }, { purchase: second }] = rows;
      const fixture = missedAwards(new Set([first.orderId]));
      const { recovery, query, batch, detail, resolveSettlement } = fixture;
      const journal = new RewardFixtureJournal(open(), env);
      expect(journal.stage(delivery(batch, 0), asOf)).toBe(true);
      expect(await recovery.runJournal(journal, organizationId, 1)).toBe('RETRY');
      const queued = { organizationId, purchases: [batch.purchases[1]], issuances: [] };
      expect(journal.stage(queued, asOf)).toBe(true);
      const read = query.getMockImplementation();
      const grant = fixture.purchases.reversal(first)?.postedGrants(first)?.[0];
      if (!read || !grant) throw new Error('Missing posted grant');
      const partial = {
        status: 'PARTIALLY_REVERSED',
        fullyReversed: false,
        cases: ['APPLIED'],
        evaluation: { userId, rules: [{ ruleId: detail.ruleId, reservedPoints: points }] },
        grants: [{ ...grant, userId }],
      };
      for (const snapshot of [
        { ...partial, cases: ['APPLIED', 'OPEN'] },
        { ...partial, grants: [{ ...grant, userId: 'USR-OTHER' }] },
        { ...partial, grants: [{ ...grant, userId, points: points + 1 }] },
        null,
      ]) {
        query.mockImplementationOnce(read).mockImplementationOnce(read);
        if (snapshot) query.mockResolvedValueOnce([snapshot]);
        else query.mockRejectedValueOnce(new Error('unavailable'));
        expect((await resumeWorker(fixture, 2)).stopReason).toBe('RETRY');
        expect(fixture.purchases.reversal(first)?.balance(first)?.compensations).toEqual([]);
        expect(fixture.purchases.reversal(second)).toBeNull();
        expect(resolveSettlement).toHaveBeenCalledTimes(1);
      }
      expect((await resumeWorker(fixture, 1)).stopReason).toBe('BUDGET_EXHAUSTED');
      // The promoted signals carried no limits. Delivery-only resume must
      // still refuse to acknowledge them without the transferred rescan.
      expect(await journal.resume(tenant, recovery)).toBeNull();
      expect((await resumeWorker(fixture, 1)).stopReason).toBe('RETRY');
      expect(fixture.purchases.reversal(second)?.balance(second)?.netPoints).toBe(0n);
    }));

  it('revisits multiple partials and verifies the owner even after a later purchase was offset', () =>
    runWithContext(system, async () => {
      const [first, second, third] = backlog.map(({ purchase }) => purchase);
      const partial = new Set([first.orderId, second.orderId]);
      const fixture = missedAwards(partial, backlog);
      const journal = new RewardFixtureJournal(open(), env);
      expect(journal.stage(fixture.batch, asOf)).toBe(true);
      expect(await fixture.recovery.runJournal(journal, organizationId, 3)).toBe('RETRY');
      const receipt = () =>
        runWithContext(owner, () => fixture.purchases.myCompensationReceipt(third.orderId));
      const posted = receipt();
      expect(posted).not.toBeNull();
      // Only a journal worker can persist the rewind. A simultaneous manual
      // reader must still return its pinned page, even for the same tenant.
      const [worker, manual] = await Promise.all([
        fixture.recovery.runJournal(journal, organizationId, 3),
        fixture.recovery.runTenant({ ...tenant, purchaseLimit: 1 }, asOf, 1),
      ]);
      expect(worker).toBe('RETRY');
      expect(manual?.stopReason).toBe('RETRY');
      partial.delete(second.orderId);
      expect((await resumeWorker(fixture, 2)).stopReason).toBe('BUDGET_EXHAUSTED');
      expect(fixture.purchases.reversal(first)?.balance(first)?.netPoints).toBe(BigInt(points));
      expect(fixture.purchases.reversal(second)?.balance(second)?.netPoints).toBe(0n);
      fixture.query.mockClear().mockRejectedValueOnce(new Error('unavailable'));
      expect((await resumeWorker(fixture, 1)).stopReason).toBe('RETRY');
      expect(fixture.query).toHaveBeenCalledTimes(1);
      expect(receipt()).toEqual(posted);
      partial.clear();
      expect((await resumeWorker(fixture, 1)).stopReason).toBe('RETRY');
      expect((await resumeWorker(fixture, 3)).stopReason).toBe('EXHAUSTED');
      expectRecovered(reopenHistories(fixture));
      expect(receipt()).toEqual(posted);
      expect(open().read(organizationId)).toBeNull();
    }));

  it('pins partial refunds across restarts without blocking or repeating revoked issuance offsets', () =>
    runWithContext(system, async () => {
      const partial = new Set([rows[0].purchase.orderId]);
      const fixture = missedAwards(partial);
      const { batch, recovery, histories, readIssuance } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(batch, asOf)).toBe(true);
      expect(await journal.run(tenant, recovery, 2)).toMatchObject({
        scan: {
          stopReason: 'RETRY',
          pages: [{ purchases: [{ status: 'UNRESOLVED' }], issuances: [{ addedPoints: -points }] }],
        },
      });
      expectPosition({ limit: 1 }, { cursor: rows[0].award.issuanceId, limit: 1 });
      expect((await restart(fixture, 2))?.scan?.stopReason).toBe('RETRY');
      expectPosition({ limit: 1 }, null);
      const previous = store.read(organizationId);
      const reads = readIssuance.mock.calls.length;
      expect((await restart(fixture, 2))?.scan?.stopReason).toBe('RETRY');
      expectPosition({ limit: 1 }, null);
      expect(store.read(organizationId)).not.toBe(previous);
      expect(histories().orders[0]).toMatchObject({
        compensationPoints: '0',
        netPoints: String(points),
      });
      expect(histories().awards?.map((award) => award.remainingPoints)).toEqual([0, 0]);

      partial.clear();
      expect(await restart(fixture, 2)).toMatchObject({
        delivery: null,
        scan: {
          stopReason: 'EXHAUSTED',
          pages: rows.map(() => ({ purchases: [{ compensatedGrants: 1 }], issuances: null })),
        },
      });
      expect(readIssuance).toHaveBeenCalledTimes(reads);
      expectCompensatedOnce(fixture);
    }));

  it('stages only fresh signals after a compensated delivery drains and both stores restart', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery, issuanceStore, resolveSettlement, readIssuance, db } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      const first = delivery(batch, 0);
      expect(journal.stage(first, asOf)).toBe(true);
      expect(await journal.run(tenant, recovery, 1)).toMatchObject({
        delivery: { retry: false },
        scan: {
          stopReason: 'EXHAUSTED',
          pages: [{ purchases: [{ compensatedGrants: 1 }], issuances: [{ addedPoints: -points }] }],
        },
      });
      expect(store.read(organizationId)).toBeNull();
      const orders = store.readPurchases(organizationId);
      const issued = store.readIssuances(organizationId);
      const reopened = new RewardFixtureJournal(open(), env);
      const purchases = fixture.reopenPurchases(reopened);
      const awards = reopened.restoreIssuances(
        tenant,
        issuanceStore.owner,
        asOf,
        fixture.resolveFixture,
      );
      if (!awards) throw new Error('Missing issuance history');
      const originalOrder = purchases.checkpoint(rows[0].purchase);
      const originalAward = awards.checkpoint(tenant)?.awards[0];
      expect(originalOrder?.offsets).toHaveLength(1);
      expect(originalAward?.evidence.offsets).toHaveLength(1);

      const later = new Date('2026-04-03T00:00:00Z');
      expect(reopened.stage(first, later)).toBe(false);
      expect(store.read(organizationId)).toBeNull();
      expect(reopened.stage(batch, later)).toBe(true);
      const pending = store.read(organizationId);
      if (!pending) throw new Error('Missing fresh delivery');
      expect(JSON.parse(pending.slice(pending.indexOf('\n') + 1))).toMatchObject({
        batch: roundTrip(delivery(batch, 1)),
        cutoff: later.getTime(),
      });
      expect(store.readPurchases(organizationId)).toBe(orders);
      expect(store.readIssuances(organizationId)).toBe(issued);
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      expect(readIssuance).toHaveBeenCalledTimes(2);

      const restored = { ...fixture, issuances: new IssuancePostingSimulation(awards) };
      expect(await restart(restored, 2)).toMatchObject({
        delivery: {
          purchases: [{ addedPoints: points }],
          issuances: [{ status: 'SIMULATED', addedPoints: points }],
          retry: false,
        },
        scan: {
          stopReason: 'EXHAUSTED',
          pages: [
            {
              purchases: [{ status: 'ALREADY_COMPENSATED', compensatedGrants: 0 }],
              issuances: [{ status: 'REPLAY', addedPoints: 0 }],
            },
            { purchases: [{ compensatedGrants: 1 }], issuances: [{ addedPoints: -points }] },
          ],
        },
      });
      expect(resolveSettlement.mock.calls).toEqual(
        rows.map(({ purchase }) => [organizationId, purchase.settlementId]),
      );
      expectCompensatedOnce(restored);
      expect(reopened.restorePurchases(tenant, db)?.checkpoint(rows[0].purchase)).toStrictEqual(
        originalOrder,
      );
      expect(
        reopened.restoreIssuances(tenant, issuanceStore.owner, later)?.checkpoint(tenant)
          ?.awards[0],
      ).toStrictEqual(originalAward);
    }));

  it('refuses to stage against a stale idle posting snapshot', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      await drainAwards(fixture, 1);
      const store = open();
      const orders = store.readPurchases(organizationId);
      const issued = store.readIssuances(organizationId);
      for (const stale of [
        { readPurchases: () => null },
        { readIssuances: () => null },
        { readPurchases: () => null, readIssuances: () => null },
      ]) {
        const journal = new RewardFixtureJournal({ ...store, ...stale }, env);
        expect(journal.stage(fixture.batch, asOf)).toBe(false);
        expect(store.read(organizationId)).toBeNull();
        expect(store.readPurchases(organizationId)).toBe(orders);
        expect(store.readIssuances(organizationId)).toBe(issued);
      }
    }));

  it.each(['parts', 'insurance'] as const)(
    'compares only the enabled %s history when staging an idle delivery',
    (enabled) =>
      runWithContext(system, async () => {
        const { batch, recovery } = missedAwards();
        const first = delivery(batch, 0);
        const parts = { ...first, issuances: [] };
        const insurance = { ...first, purchases: [] };
        const active = enabled === 'parts' ? parts : insurance;
        const store = open();
        const journal = new RewardFixtureJournal(store, env);
        expect(journal.stage(enabled === 'parts' ? insurance : parts, asOf)).toBe(true);
        expect((await journal.run(tenant, recovery, 1))?.scan?.stopReason).toBe('EXHAUSTED');

        const disabled = enabled === 'parts' ? 'readIssuances' : 'readPurchases';
        const history = store[disabled](organizationId);
        expect(history).toEqual(expect.any(String));
        const read = jest.fn(store[disabled]);
        const selected = new RewardFixtureJournal(
          { ...store, [disabled]: read },
          {
            ...env,
            RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: [enabled, 'rewards'] },
          },
        );
        expect(selected.stage(active, asOf)).toBe(true);
        expect(read).not.toHaveBeenCalled();
        expect(store[disabled](organizationId)).toBe(history);
      }),
  );

  it('drains purchase-only, issuance-only and mixed arrivals in FIFO order at their own cutoffs', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery, issuances, resolveSettlement } = fixture;
      const journal = new RewardFixtureJournal(open(), env);
      const first = delivery(batch, 0);
      const second = { ...delivery(batch, 1), purchaseLimit: 2, issuanceLimit: 2 };
      const later = new Date('2026-04-03T00:00:00Z');
      expect(journal.stage({ ...first, issuances: [] }, asOf)).toBe(true);
      expect(journal.stage({ ...first, purchases: [] }, later)).toBe(true);
      expect(journal.stage(second, asOf)).toBe(true);
      const scans = jest.spyOn(issuances, 'reconcileTenant');
      const posted = [{ addedPoints: points }];
      const result = await journal.run(tenant, recovery, 3);
      expect(result).toMatchObject({
        completed: [
          { delivery: { purchases: posted, issuances: [] }, scan: { stopReason: 'EXHAUSTED' } },
          { delivery: { purchases: [], issuances: posted }, scan: { stopReason: 'EXHAUSTED' } },
        ],
        delivery: { purchases: posted, issuances: posted, retry: false },
        scan: { stopReason: 'EXHAUSTED', next: null },
      });
      expect(result).not.toHaveProperty('queued');
      expect(scans.mock.calls).toEqual([
        [{ organizationId, limit: 1 }, asOf],
        [{ organizationId, limit: 1 }, later],
        [{ organizationId, limit: 2 }, asOf],
      ]);
      expect(resolveSettlement.mock.calls).toEqual(
        rows.map(({ purchase }) => [organizationId, purchase.settlementId]),
      );
      expect(await restart(fixture, 3)).toBeNull();
      expectCompensatedOnce(fixture);
    }));

  it('retains the unresolved promoted issuance and its tail without repeating confirmed purchases', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery, readIssuance } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      const first = delivery(batch, 0);
      const second = { ...delivery(batch, 1), purchaseLimit: 2, issuanceLimit: 2 };
      const mixed = { ...second, issuances: first.issuances };
      const last = { ...second, purchases: [] };
      expect(journal.stage({ ...first, issuances: [] }, asOf)).toBe(true);
      expect(journal.stage(mixed, asOf)).toBe(true);
      expect(journal.stage(last, asOf)).toBe(true);
      readIssuance.mockRejectedValueOnce(new Error('private outage'));
      expect(await journal.run(tenant, recovery, 3)).toMatchObject({
        completed: [{ scan: { stopReason: 'EXHAUSTED' } }],
        delivery: { purchases: [{ addedPoints: points }], retry: true },
        scan: null,
        queued: 1,
      });
      expect(readIssuance).toHaveBeenCalledTimes(1);
      const pending = store.read(organizationId);
      if (!pending) throw new Error('Missing unresolved issuance');
      expect(JSON.parse(pending.slice(pending.indexOf('\n') + 1))).toMatchObject({
        batch: { ...mixed, purchases: [] },
        queued: [{ batch: last, cutoff: asOf.getTime() }],
      });
      fixture.reopenPurchases(new RewardFixtureJournal(open(), env));
      const posted = { purchases: [], issuances: [{ addedPoints: points }], retry: false };
      expect(await restart(fixture, 2)).toMatchObject({
        completed: [{ delivery: posted, scan: { stopReason: 'EXHAUSTED' } }],
        delivery: posted,
        scan: { stopReason: 'EXHAUSTED' },
      });
      expectCompensatedOnce(fixture);
    }));

  it('queues distinct signals across a partial delivery and a pinned compensation retry', () =>
    runWithContext(system, async () => {
      const partial = new Set([backlog[0].purchase.orderId]);
      const fixture = missedAwards(partial, backlog);
      const { batch, readIssuance, resolveSettlement } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      const first = delivery(batch, 0);
      const later = new Date('2026-04-03T00:00:00Z');
      expect(journal.stage(first, asOf)).toBe(true);
      readIssuance.mockRejectedValueOnce(new Error('unavailable'));
      expect(await restart(fixture, 1)).toMatchObject({
        delivery: { purchases: [{ addedPoints: points }], retry: true },
        scan: null,
      });
      const second = delivery(batch, 1);
      expect(
        journal.stage(
          {
            ...second,
            purchases: [...first.purchases, ...second.purchases, ...second.purchases],
            issuances: [...first.issuances, ...second.issuances, ...second.issuances],
          },
          later,
        ),
      ).toBe(true);
      const appended = store.read(organizationId);
      expect(journal.stage(first, later)).toBe(false);
      expect(journal.stage(second, asOf)).toBe(false);
      expect(store.read(organizationId)).toBe(appended);
      expect(await restart(fixture, 1)).toMatchObject({
        delivery: { purchases: [], issuances: [{ addedPoints: points }], retry: false },
        scan: { stopReason: 'RETRY' },
        queued: 1,
      });
      // Only the third pair is new. The first is posted, the second is waiting.
      expect(journal.stage({ ...batch, purchaseLimit: 3, issuanceLimit: 3 }, asOf)).toBe(true);
      expect(await restart(fixture, 2)).toMatchObject({
        delivery: null,
        scan: { stopReason: 'RETRY', pages: [{ issuances: null }] },
        queued: 2,
      });
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      expect(readIssuance).toHaveBeenCalledTimes(3);
      partial.clear();
      expect(await restart(fixture, 1)).toMatchObject({
        delivery: null,
        scan: { stopReason: 'EXHAUSTED', pages: [{ purchases: [{ compensatedGrants: 1 }] }] },
        queued: 2,
      });
      const promoted = store.read(organizationId);
      if (!promoted) throw new Error('Missing second delivery');
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      expect(readIssuance).toHaveBeenCalledTimes(3);
      expect(JSON.parse(promoted.slice(promoted.indexOf('\n') + 1))).toMatchObject({
        batch: roundTrip(second),
        cutoff: later.getTime(),
        evidence: expectedEvidence(1),
      });
      expect(await restart(fixture, 1)).toMatchObject({
        delivery: { purchases: [{ addedPoints: points }], issuances: [{ addedPoints: points }] },
        scan: { stopReason: 'BUDGET_EXHAUSTED' },
        queued: 1,
      });
      expect(await restart(fixture, 2)).toMatchObject({
        completed: [{ delivery: null, scan: { stopReason: 'EXHAUSTED' } }],
        delivery: { purchases: [{ addedPoints: points }], issuances: [{ addedPoints: points }] },
        scan: { stopReason: 'EXHAUSTED' },
      });
      expect(resolveSettlement.mock.calls).toEqual(
        backlog.map(({ purchase }) => [organizationId, purchase.settlementId]),
      );
      const purchases = journal.restorePurchases(tenant, fixture.db);
      const issuances = journal.restoreIssuances(tenant, fixture.issuanceStore.owner, asOf);
      if (!purchases || !issuances) throw new Error('Missing persisted histories');
      expectRecovered({ purchases, issuances });
      expect(store.read(organizationId)).toBeNull();
    }));

  it('bounds the whole append by stream count and UTF-8 bytes before changing either stream', () =>
    runWithContext(system, () => {
      const { batch, resolveSettlement, readIssuance } = missedAwards();
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      const padded = (index: number) => {
        const signal = delivery(batch, index);
        const purchase = signal.purchases[0];
        const payload = {
          ...purchase.payload,
          producerVersion: 'ر'.repeat(maxPendingFixtureBytes / 4),
        };
        return {
          ...signal,
          purchases: [{ ...purchase, payload, headers: envelopeHeaders(payload) }],
        };
      };
      expect(journal.stage(padded(0), asOf)).toBe(true);
      const saved = store.read(organizationId);
      const second = delivery(batch, 1);
      const issuances = Array.from({ length: issuanceHistoryMaxLimit }, (_, index) => ({
        ...second.issuances[0],
        issuanceId: `queued-${index}`,
      }));
      expect(journal.stage(padded(1), asOf)).toBe(false);
      expect(journal.stage({ ...second, issuances }, asOf)).toBe(false);
      const foreign = { ...second.issuances[0], organizationId: 'ORG-OTHER' };
      expect(journal.stage({ ...second, issuances: [foreign] }, asOf)).toBe(false);
      expect(runWithContext(owner, () => journal.stage(second, asOf))).toBe(false);
      expect(store.read(organizationId)).toBe(saved);
      expect(journal.stage({ ...second, issuances: issuances.slice(1) }, asOf)).toBe(true);
      const full = store.read(organizationId);
      expect(journal.stage(second, asOf)).toBe(false);
      expect(store.read(organizationId)).toBe(full);
      expect(resolveSettlement).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();
    }));

  it('keeps the completed event bound after the refund scan drains and the journal restarts', () =>
    runWithContext(system, async () => {
      const { batch, recovery, purchaseFixture, resolveSettlement } = missedAwards();
      const journal = () => new RewardFixtureJournal(open(), env);
      // The settlement event ID need not be derivable from the order or the settlement.
      const eventId = retainedRecord(backlog[2].purchase).id;
      const first = { ...delivery(batch, 0), purchases: [withId(batch.purchases[0], eventId)] };
      const second = delivery(batch, 1);
      const conflict = withId(second.purchases[0], eventId);
      expect(journal().stage(first, asOf)).toBe(true);
      expect(await journal().run(tenant, recovery, 1)).toMatchObject({
        delivery: { purchases: [{ addedPoints: points }], retry: false },
        scan: { stopReason: 'EXHAUSTED', pages: [{ purchases: [{ compensatedGrants: 1 }] }] },
      });

      const saved = open().readPurchases(organizationId);
      expect(journal().stage(first, asOf)).toBe(false);
      expect(journal().stage({ ...second, purchases: [conflict] }, asOf)).toBe(false);
      expect(open().read(organizationId)).toBeNull();
      expect(await journal().dispatchPurchase(conflict, purchaseFixture)).toStrictEqual({
        status: 'REFUSED',
        reason: 'SOURCE_UNCONFIRMED',
      });
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      expect(open().readPurchases(organizationId)).toBe(saved);
      expect(await journal().dispatchPurchase(second.purchases[0], purchaseFixture)).toStrictEqual({
        addedPoints: points,
      });
    }));

  it('commits only a verified partial receipt on direct retry and preserves it through one offset', () =>
    runWithContext(system, async () => {
      const [{ purchase, reversalId }] = rows;
      const partial = new Set([purchase.orderId]);
      const fixture = missedAwards(partial);
      const { batch, purchaseFixture, query } = fixture;
      const refund = {
        eventId: 'test-partial-refund',
        eventName: 'SETTLEMENT_REVERSAL_APPLIED',
        eventVersion: 1,
        producer: 'economic-service',
        aggregateType: 'SettlementReversal',
        aggregateId: reversalId,
        tenantId: organizationId,
        correlationId: system.correlationId,
        occurredAt: asOf.toISOString(),
        actor: { type: 'USER', id: userId },
        payload: { reversalId, status: 'APPLIED' },
      };
      const store = open();
      const savePurchase = jest.fn(store.savePurchase);
      const journal = () => new RewardFixtureJournal({ ...store, savePurchase }, env);
      const checkpoint = () => fixture.reopenPurchases(journal()).checkpoint(purchase);
      const dispatch = (event: unknown) => journal().dispatchPurchase(event, purchaseFixture);
      expect(await dispatch(batch.purchases[0])).toStrictEqual({ addedPoints: points });
      const original = checkpoint();
      savePurchase.mockClear();
      query.mockRejectedValueOnce(new Error('unavailable'));
      expect(await dispatch(refund)).toStrictEqual({
        status: 'REFUSED',
        reason: 'UPSTREAM_UNAVAILABLE',
      });
      query.mockResolvedValueOnce([]);
      expect(await dispatch(refund)).toStrictEqual({
        status: 'REFUSED',
        reason: 'SOURCE_UNCONFIRMED',
      });
      expect(savePurchase).not.toHaveBeenCalled();
      savePurchase.mockReturnValueOnce(false);
      expect(await dispatch(refund)).toBeNull();
      expect(savePurchase).toHaveBeenCalledTimes(1);
      expect(checkpoint()).toStrictEqual(original);
      expect(await dispatch(refund)).toBeNull();
      const saved = checkpoint();
      expect(saved).toStrictEqual({
        ...original,
        partialRefunds: [{ reversalId, receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/) }],
      });
      expect(await dispatch({ ...refund, eventId: 'test-duplicate' })).toBeNull();
      expect(await dispatch(batch.purchases[0])).toBeNull();
      expect(savePurchase).toHaveBeenCalledTimes(2);
      expect(checkpoint()).toStrictEqual(saved);
      expect(await dispatch(batch.purchases[1])).toStrictEqual({ addedPoints: points });
      const { purchase: other } = rows[1];
      const sibling = fixture.reopenPurchases(journal()).checkpoint(other);
      const retargeted = [
        { reversalId, orderId: other.orderId, settlementId: other.settlementId, status: 'APPLIED' },
      ];
      partial.add(other.orderId);
      query.mockResolvedValueOnce(retargeted).mockResolvedValueOnce(retargeted);
      expect(await dispatch({ ...refund, eventId: 'test-conflict' })).toBeNull();
      expect(fixture.reopenPurchases(journal()).checkpoint(other)).toStrictEqual(sibling);
      expect(savePurchase).toHaveBeenCalledTimes(3);
      partial.clear();
      expect(await dispatch(refund)).toStrictEqual({ compensatedGrants: 1 });
      const closed = checkpoint();
      expect(closed?.partialRefunds).toStrictEqual(saved?.partialRefunds);
      expect(closed?.offsets).toStrictEqual([
        { grantId: original?.grants[0].id, points: String(-points) },
      ]);
      expect(await dispatch(refund)).toStrictEqual({ compensatedGrants: 0 });
      query.mockRejectedValueOnce(new Error('unavailable'));
      expect(await dispatch(refund)).toStrictEqual({
        status: 'REFUSED',
        reason: 'UPSTREAM_UNAVAILABLE',
      });
      expect(checkpoint()).toStrictEqual(closed);
      expect(savePurchase).toHaveBeenCalledTimes(4);
    }));

  it('checks owner evidence on exact direct replay while rejecting a reused completed event', () =>
    runWithContext(system, async () => {
      const { batch, purchaseFixture } = missedAwards();
      const journal = () => new RewardFixtureJournal(open(), env);
      const [first, second] = batch.purchases;
      const conflict = withId(second, first.id);
      expect(journal().stage({ ...batch, purchases: [first, conflict] }, asOf)).toBe(false);
      expect(await journal().dispatchPurchase(first, purchaseFixture)).toStrictEqual({
        addedPoints: points,
      });
      const saved = open().readPurchases(organizationId);
      const unavailable = jest.fn().mockRejectedValue(new Error('Unavailable'));
      expect(
        await journal().dispatchPurchase(first, {
          ...purchaseFixture,
          resolveSettlement: unavailable,
        }),
      ).toStrictEqual({ status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' });
      expect(unavailable).toHaveBeenCalledTimes(1);
      expect(
        await runWithContext({ ...system, organizationId: 'ORG-TEST-OTHER' }, () =>
          journal().dispatchPurchase(first, purchaseFixture),
        ),
      ).toStrictEqual({ status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' });
      expect(await journal().dispatchPurchase(first, purchaseFixture)).toStrictEqual({
        addedPoints: 0,
      });
      expect(await journal().dispatchPurchase(conflict, purchaseFixture)).toStrictEqual({
        status: 'REFUSED',
        reason: 'SOURCE_UNCONFIRMED',
      });
      expect(open().readPurchases(organizationId)).toBe(saved);
      expect(journal().stage(delivery(batch, 1), asOf)).toBe(true);
    }));

  it('rejects conflicting event IDs atomically and filters reissued settlements independently', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, resolveSettlement } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      const first = delivery(batch, 0);
      const second = delivery(batch, 1);
      expect(journal.stage(first, asOf)).toBe(true);
      const saved = store.read(organizationId);
      const conflict = withId(second.purchases[0], first.purchases[0].id);
      expect(journal.stage({ ...second, purchases: [conflict] }, asOf)).toBe(false);
      expect(store.read(organizationId)).toBe(saved);

      const duplicate = withId(first.purchases[0], retainedRecord(backlog[2]!.purchase).id);
      expect(journal.stage({ ...second, purchases: [duplicate] }, asOf)).toBe(true);
      expect(journal.stage(second, asOf)).toBe(true);
      expect(await restart(fixture, 2)).toMatchObject({
        completed: [{ scan: { stopReason: 'EXHAUSTED' } }],
        delivery: { purchases: [], issuances: [{ addedPoints: points }] },
        scan: { stopReason: 'BUDGET_EXHAUSTED' },
        queued: 1,
      });
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      expect(await restart(fixture, 2)).toMatchObject({
        completed: [{ delivery: null, scan: { stopReason: 'EXHAUSTED' } }],
        delivery: { purchases: [{ addedPoints: points }], issuances: [] },
        scan: { stopReason: 'BUDGET_EXHAUSTED' },
      });
      expect(await restart(fixture, 1)).toMatchObject({
        delivery: null,
        scan: { stopReason: 'EXHAUSTED' },
      });
      expect(resolveSettlement).toHaveBeenCalledTimes(2);
      expectCompensatedOnce(fixture);
    }));

  it('acknowledges a durable promotion after a negative reply and restarts at its successor', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery, resolveSettlement } = fixture;
      const store = open();
      const first = firstDelivery(batch);
      const second = delivery(batch, 1);
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(first, asOf)).toBe(true);
      expect(journal.stage(second, asOf)).toBe(true);
      const savePostings = jest.fn(store.savePostings).mockImplementationOnce((...args) => {
        store.savePostings(...args);
        return false;
      });
      const interrupted = new RewardFixtureJournal({ ...store, savePostings }, env);
      expect(await interrupted.resume(tenant, recovery)).toMatchObject({
        purchases: [{ addedPoints: points }],
        issuances: [{ addedPoints: points }],
        retry: false,
        acknowledged: true,
        queued: 1,
      });
      expect(savePostings).toHaveBeenCalledTimes(1);
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      expect(journal.stage(first, asOf)).toBe(false);
      expect(journal.stage(second, asOf)).toBe(false);
      const restored = reopenHistories(fixture);
      expect(await restart(restored, 2)).toMatchObject({
        delivery: { purchases: [{ addedPoints: points }], issuances: [{ addedPoints: points }] },
        scan: { stopReason: 'EXHAUSTED' },
      });
      expectCompensatedOnce(restored);
    }));

  it('refuses a lost reply when a concurrent arrival has replaced the promoted revision', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards(new Set(), backlog);
      const { batch, recovery, resolveSettlement } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(firstDelivery(batch), asOf)).toBe(true);
      expect(journal.stage(delivery(batch, 1), asOf)).toBe(true);
      const arrival = jest.fn(() => journal.stage(delivery(batch, 2), asOf));
      const stale = new RewardFixtureJournal(
        {
          ...store,
          savePostings(...args) {
            if (!store.savePostings(...args)) return false;
            arrival();
            throw new Error('Lost promotion reply');
          },
        },
        env,
      );
      expect(await stale.resume(tenant, recovery)).toBeNull();
      expect(arrival).toHaveReturnedWith(true);
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      const restored = reopenHistories(fixture);
      expect(await restart(restored, 5)).toMatchObject({
        completed: [{ scan: { stopReason: 'EXHAUSTED' } }],
        scan: { stopReason: 'EXHAUSTED' },
      });
      expect(resolveSettlement).toHaveBeenCalledTimes(backlog.length);
      expectRecovered(restored);
      expect(store.read(organizationId)).toBeNull();
    }));

  it.each(['purchases', 'issuances', 'refunds'] as const)(
    'refuses an exact successor with different durable %s evidence',
    (stream) =>
      runWithContext(system, async () => {
        const { batch, recovery, resolveSettlement } = missedAwards();
        const store = open();
        const staging = new RewardFixtureJournal(store, env);
        expect(staging.stage(firstDelivery(batch), asOf)).toBe(true);
        expect(staging.stage(delivery(batch, 1), asOf)).toBe(true);
        const committed = jest.fn(store.savePostings);
        const journal = new RewardFixtureJournal(
          {
            ...store,
            savePostings(id, head, changes) {
              const posting = changes[stream];
              if (!posting) return false;
              // Keep the same counts and valid checksum, or introduce a hold where none was saved.
              const original = posting.record;
              const body = original ? original.slice(original.indexOf('\n') + 1) + ' ' : '{}';
              const record = createHash('sha256').update(body).digest('hex') + '\n' + body;
              committed(id, head, { ...changes, [stream]: { ...posting, record } });
              return false;
            },
          },
          env,
        );
        expect(await journal.resume(tenant, recovery)).toMatchObject({ acknowledged: false });
        expect(committed).toHaveReturnedWith(true);
        expect(store.read(organizationId)).toBe(committed.mock.calls[0]?.[2].replacePending);
        expect(resolveSettlement).toHaveBeenCalledTimes(1);
      }),
  );

  it('stops before dispatch if an arrival replaces the committed promotion between scans', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards(new Set(), backlog);
      const { batch, recovery, resolveSettlement } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(delivery(batch, 0), asOf)).toBe(true);
      expect(journal.stage(delivery(batch, 1), asOf)).toBe(true);
      const arrival = jest.fn(() => journal.stage(delivery(batch, 2), asOf));
      const read = jest
        .fn(store.read)
        .mockImplementationOnce(store.read)
        .mockImplementationOnce((id) => {
          arrival();
          return store.read(id);
        });
      const stale = new RewardFixtureJournal({ ...store, read }, env);
      expect(await stale.run(tenant, recovery, 6)).toBeNull();
      expect(arrival).toHaveReturnedWith(true);
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      expect(await restart(fixture, 5)).toMatchObject({
        completed: [{ scan: { stopReason: 'EXHAUSTED' } }],
        scan: { stopReason: 'EXHAUSTED' },
      });
      expect(resolveSettlement).toHaveBeenCalledTimes(backlog.length);
      expectRecovered(fixture);
      expect(store.read(organizationId)).toBeNull();
    }));

  it('rejects a stale append and a racing promotion without dropping a winning delivery', () =>
    runWithContext(system, async () => {
      const partial = new Set([backlog[0].purchase.orderId]);
      const fixture = missedAwards(partial, backlog);
      const { batch, recovery, resolveSettlement } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(delivery(batch, 0), asOf)).toBe(true);
      expect((await restart(fixture, 1))?.scan?.stopReason).toBe('RETRY');
      const competing = jest.fn((index: number) => journal.stage(delivery(batch, index), asOf));
      const stale = new RewardFixtureJournal(
        {
          ...open(),
          savePostings(...args) {
            competing(competing.mock.calls.length + 1);
            return store.savePostings(...args);
          },
        },
        env,
      );
      expect(stale.stage(delivery(batch, 2), asOf)).toBe(false);
      expect(competing).toHaveNthReturnedWith(1, true);
      partial.clear();
      expect(await stale.run(tenant, recovery, 1)).toBeNull();
      expect(competing).toHaveNthReturnedWith(2, true);
      expect(await restart(fixture, 1)).toMatchObject({
        delivery: null,
        scan: { stopReason: 'EXHAUSTED' },
        queued: 2,
      });
      for (const budget of [2, 3]) {
        expect((await restart(fixture, budget))?.scan?.stopReason).toBe('EXHAUSTED');
      }
      expect(resolveSettlement.mock.calls).toEqual(
        backlog.map(({ purchase }) => [organizationId, purchase.settlementId]),
      );
      expectRecovered(fixture);
      expect(store.read(organizationId)).toBeNull();
    }));

  it('validates the entire queue before resume and promotes a scan only after acknowledgement', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery, resolveSettlement, readIssuance } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      const first = {
        organizationId,
        purchases: [batch.purchases[0]],
        issuances: [batch.issuances[0]],
      };
      expect(journal.stage(first, asOf)).toBe(true);
      expect(journal.stage(delivery(batch, 1), asOf)).toBe(true);
      const saved = store.read(organizationId);
      if (!saved) throw new Error('Missing fixture queue');
      for (const budget of [0, 1.5, 11]) {
        expect(await journal.run(tenant, recovery, budget)).toBeNull();
      }
      expect(await runWithContext(owner, () => journal.run(tenant, recovery, 3))).toBeNull();
      expect(store.read(organizationId)).toBe(saved);
      const snapshot = JSON.parse(saved.slice(saved.indexOf('\n') + 1)) as {
        queued: { batch: { organizationId: string } }[];
      };
      snapshot.queued[0]!.batch.organizationId = 'ORG-TEST-OTHER';
      const body = JSON.stringify(snapshot);
      const corrupt = createHash('sha256').update(body).digest('hex') + '\n' + body;
      expect(store.replace(organizationId, saved, corrupt)).toBe(true);
      expect(await journal.run(tenant, recovery, 3)).toBeNull();
      expect(await journal.resume(tenant, recovery)).toBeNull();
      expect(journal.stage(first, asOf)).toBe(false);
      expect(resolveSettlement).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();
      expect(store.replace(organizationId, corrupt, saved)).toBe(true);

      readIssuance.mockRejectedValueOnce(new Error('unavailable'));
      expect(await journal.resume(tenant, recovery)).toMatchObject({
        retry: true,
        acknowledged: false,
        queued: 1,
      });
      expect(await journal.resume(tenant, recovery)).toMatchObject({
        purchases: [],
        retry: false,
        acknowledged: true,
        queued: 1,
      });
      expect(await journal.resume(tenant, recovery)).toBeNull();
      expect((await restart(fixture, 2))?.scan?.stopReason).toBe('EXHAUSTED');
      expectCompensatedOnce(fixture);
    }));

  it('restarts from the failed issuance in order and compensates both restored histories once', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards(new Set(), backlog);
      const { batch, recovery, readIssuance, resolveSettlement, query, issuanceStore } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(batch, asOf)).toBe(true);
      fixture.interruptSecondIssuance();
      const posted = { status: 'SIMULATED', addedPoints: points, frozenPoints: points };
      expect(await journal.run(tenant, recovery, 1)).toStrictEqual({
        delivery: {
          purchases: backlog.map(() => ({ addedPoints: points })),
          issuances: [posted, { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' }],
          retry: true,
        },
        scan: null,
      });
      const remaining = store.read(organizationId);
      if (!remaining) throw new Error('Missing pending deliveries');
      expect(JSON.parse(remaining.slice(remaining.indexOf('\n') + 1))).toMatchObject({
        batch: roundTrip({ ...batch, purchases: [], issuances: batch.issuances.slice(1) }),
        cutoff: asOf.getTime(),
        evidence: { ...expectedEvidence(backlog.length), issuances: 1 },
      });
      const lost = new RewardFixtureJournal({ ...open(), readPurchases: () => null }, env);
      const disabled = new RewardFixtureJournal(open(), {
        ...env,
        RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['insurance', 'rewards'] },
      });
      expect(await lost.run(tenant, recovery, 1)).toBeNull();
      expect(await disabled.run(tenant, recovery, 1)).toBeNull();
      expect(store.read(organizationId)).toBe(remaining);
      expect(readIssuance).toHaveBeenCalledTimes(2);
      expect(query).not.toHaveBeenCalled();

      const reopened = new RewardFixtureJournal(open(), env);
      const purchases = fixture.reopenPurchases(reopened);
      const issuances = reopened.restoreIssuances(
        tenant,
        issuanceStore.owner,
        asOf,
        fixture.resolveFixture,
      );
      if (!issuances) throw new Error('Missing completed issuance');
      const restored = { ...fixture, issuances: new IssuancePostingSimulation(issuances) };
      expect(await restart(restored, 1)).toMatchObject({
        delivery: { purchases: [], issuances: [posted, posted], retry: false },
        scan: { stopReason: 'BUDGET_EXHAUSTED' },
      });
      expect(await restart(restored, 2)).toMatchObject({
        delivery: null,
        scan: { stopReason: 'EXHAUSTED' },
      });
      expect(resolveSettlement.mock.calls).toEqual(
        backlog.map(({ purchase }) => [organizationId, purchase.settlementId]),
      );
      const [first, second, third] = backlog;
      expect(readIssuance.mock.calls).toEqual(
        [first, second, second, third, ...backlog].map(({ award }) => [
          organizationId,
          award.issuanceId,
        ]),
      );
      expectRecovered({ purchases, issuances });
      const finalOrders = reopened.restorePurchases(tenant, fixture.db);
      const finalAwards = reopened.restoreIssuances(tenant, issuanceStore.owner, asOf);
      if (!finalOrders || !finalAwards) throw new Error('Missing persisted histories');
      expectRecovered({ purchases: finalOrders, issuances: finalAwards });
      expect(await restart(restored, 1)).toBeNull();
      expect(store.read(organizationId)).toBeNull();
      expect(fixture.db.$executeRaw).not.toHaveBeenCalled();
    }));

  it('retains the uncertain purchase after posting and skips the settled issuance stream', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery, purchases, query, readIssuance, resolveSettlement } = fixture;
      const journal = new RewardFixtureJournal(open(), env);
      expect(journal.stage(batch, asOf)).toBe(true);
      const deliver = purchases.deliver.bind(purchases);
      jest
        .spyOn(purchases, 'deliver')
        .mockImplementationOnce(deliver)
        .mockImplementationOnce(async (input) => {
          await deliver(input);
          throw new Error('private purchase dispatch details');
        });
      expect(await journal.run(tenant, recovery, 2)).toMatchObject({
        delivery: { purchases: [{ addedPoints: points }, null], retry: true },
        scan: null,
      });
      expect(query).not.toHaveBeenCalled();
      const confirmed = open().readPurchases(organizationId);
      if (!confirmed) throw new Error('Missing partial purchase history');
      const [first, second] = batch.purchases;
      expect(JSON.parse(confirmed.slice(confirmed.indexOf('\n') + 1)).bindings).toStrictEqual({
        [first.id]: first.aggregateId,
      });
      expect(await restart(fixture, 2)).toMatchObject({
        delivery: { purchases: [{ addedPoints: 0 }], issuances: [], retry: false },
        scan: { stopReason: 'EXHAUSTED' },
      });
      const other = retainedRecord(backlog[2].purchase);
      const reopened = new RewardFixtureJournal(open(), env);
      for (const { id } of [first, second]) {
        expect(
          reopened.stage({ ...start, purchases: [withId(other, id)], issuances: [] }, asOf),
        ).toBe(false);
      }
      expect(resolveSettlement.mock.calls).toEqual(
        [...rows, rows[1]].map(({ purchase }) => [organizationId, purchase.settlementId]),
      );
      expect(readIssuance.mock.calls).toEqual(
        [...rows, ...rows].map(({ award }) => [organizationId, award.issuanceId]),
      );
      expectCompensatedOnce(fixture, rows.length + 1);
    }));

  it('resumes when a retried issuance was revoked before the scan handoff failed', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery, issuances, query } = fixture;
      const journal = new RewardFixtureJournal(open(), env);
      const repeated = { ...batch, issuances: [batch.issuances[0], ...batch.issuances] };
      expect(journal.stage(repeated, asOf)).toBe(true);
      fixture.interruptSecondIssuance();
      expect(await journal.run(tenant, recovery, 2)).toMatchObject({
        delivery: { retry: true },
        scan: null,
      });
      const interrupted = new RewardFixtureJournal({ ...open(), savePostings: () => false }, env);
      expect(await interrupted.run(tenant, recovery, 2)).toBeNull();
      const { award } = rows[0];
      expect(issuances.reversal(award)?.balance(award)?.offsets).toHaveLength(1);
      expect(query).not.toHaveBeenCalled();
      expect(await restart(fixture, 2)).toMatchObject({
        delivery: { purchases: [], retry: false },
        scan: { stopReason: 'EXHAUSTED' },
      });
      expectCompensatedOnce(fixture);
    }));

  it('rejects a stale partial write without changing either history or the newer delivery', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery, readIssuance, query } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(batch, asOf)).toBe(true);
      const original = store.read(organizationId);
      if (!original) throw new Error('Missing staged fixture');
      fixture.interruptSecondIssuance();
      const stale = journal.run(tenant, recovery, 1);
      const other = open();
      expect(other.remove(organizationId, original)).toBe(true);
      expect(new RewardFixtureJournal(other, env).stage(batch, asOf)).toBe(true);
      const replacement = other.read(organizationId);
      expect(replacement).not.toBe(original);
      expect(await stale).toBeNull();
      expect(readIssuance).toHaveBeenCalledTimes(2);
      expect(store.read(organizationId)).toBe(replacement);
      expect(store.readPurchases(organizationId)).toBeNull();
      expect(store.readIssuances(organizationId)).toBeNull();
      expect(query).not.toHaveBeenCalled();
    }));

  it('keeps the original delivery without progress or on failed handoff and never scans early', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      const { batch, recovery, query, resolveSettlement, readIssuance } = fixture;
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage({ ...batch, purchaseLimit: 0 }, asOf)).toBe(false);
      expect(journal.stage({ ...batch, issuanceLimit: 1.5 }, asOf)).toBe(false);
      // Older pending deliveries have no explicit page limits.
      const { purchases, issuances } = batch;
      expect(journal.stage({ organizationId, purchases, issuances }, asOf)).toBe(true);
      const saved = store.read(organizationId);
      expect(await journal.run(tenant, recovery, 11)).toBeNull();
      expect(resolveSettlement).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();
      resolveSettlement.mockRejectedValueOnce(new Error('unavailable'));
      readIssuance.mockRejectedValueOnce(new Error('unavailable'));
      expect(await journal.run(tenant, recovery, 2)).toMatchObject({
        delivery: { retry: true },
        scan: null,
      });
      expect(store.read(organizationId)).toBe(saved);
      const failed = new RewardFixtureJournal({ ...store, savePostings: () => false }, env);
      expect(await failed.run(tenant, recovery, 2)).toBeNull();
      expect(store.read(organizationId)).toBe(saved);
      expect(query).not.toHaveBeenCalled();
      expect((await restart(fixture, 1))?.scan?.stopReason).toBe('EXHAUSTED');
      expect(store.read(organizationId)).toBeNull();
    }));

  it('rejects copied, corrupt and disabled checkpoints before either owner read', () =>
    runWithContext(system, async () => {
      const { batch, recovery, query, readIssuance } = missedAwards();
      const store = open();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(batch, asOf)).toBe(true);
      expect((await journal.run(tenant, recovery, 1))?.scan?.stopReason).toBe('BUDGET_EXHAUSTED');
      const saved = store.read(organizationId);
      if (!saved) throw new Error('Missing fixture checkpoint');
      query.mockClear();
      readIssuance.mockClear();
      const foreign = { organizationId: 'ORG-OTHER' };
      await runWithContext({ ...system, ...foreign }, async () => {
        expect(store.create(foreign.organizationId, saved)).toBe(true);
        expect(await journal.run(foreign, recovery, 1)).toBeNull();
        expect(store.read(foreign.organizationId)).toBe(saved);
      });
      for (const profile of [
        { ...env.RASTA_PROVINCE_PROFILE, provinceId: 'other' },
        { provinceId: 'test', modules: ['parts', 'rewards'] },
        { provinceId: 'test', modules: ['insurance', 'rewards'] },
      ] as const) {
        const denied = new RewardFixtureJournal(store, { ...env, RASTA_PROVINCE_PROFILE: profile });
        expect(await denied.run(tenant, recovery, 1)).toBeNull();
      }
      const corrupt = saved.replace(String(asOf.getTime()), '0');
      expect(store.replace(organizationId, saved, corrupt)).toBe(true);
      expect(await journal.run(tenant, recovery, 1)).toBeNull();
      expect(store.read(organizationId)).toBe(corrupt);
      expect(query).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();
    }));
});
