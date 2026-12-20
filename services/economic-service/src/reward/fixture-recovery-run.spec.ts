import { runWithContext } from '@rasta/nest-common';
import {
  asOf,
  backlog,
  organizationId,
  points,
  setup,
  start,
  system,
  userId,
} from '../../test/reward-fixture-recovery.fixture';
import { RewardFixtureRecovery } from './fixture-recovery';

const tenant = { organizationId };

function roundTrip(checkpoint: unknown): unknown {
  return JSON.parse(JSON.stringify(checkpoint)) as unknown;
}

function expectRecovered({ purchases, issuances }: Awaited<ReturnType<typeof setup>>): void {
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
        version: 1,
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
    });
    await runWithContext(system, async () => {
      expect(recovery.checkpoint({ ...next })).toBeNull();
      expect(fresh.checkpoint(next)).toBeNull();
      expect(fresh.restore(foreign, saved)).toBeNull();
      expect(await fresh.runTenant(saved, asOf, 1)).toBeNull();
      for (const change of [
        foreign,
        { version: 2 },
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

  it('withholds partial results on a later store refusal and safely replays from the start', () =>
    runWithContext(system, async () => {
      const fixture = await setup(backlog);
      const { recovery, issuances } = fixture;
      const readPage = issuances.reconcileTenant.bind(issuances);
      const pages = jest
        .spyOn(issuances, 'reconcileTenant')
        .mockImplementationOnce(readPage)
        .mockResolvedValueOnce(null);
      expect(await recovery.runTenant(start, asOf, 3)).toBeNull();
      expect(pages).toHaveBeenCalledTimes(2);
      expect((await recovery.runTenant(start, asOf, 3))?.stopReason).toBe('EXHAUSTED');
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
