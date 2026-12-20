import { runWithContext } from '@rasta/nest-common';
import {
  asOf,
  organizationId,
  points,
  rows,
  setup,
  start,
  system,
  userId,
} from '../../test/reward-fixture-recovery.fixture';

describe('local reward fixture recovery', () => {
  it('pins both unavailable pages, then offsets each posting once under concurrent retries', () =>
    runWithContext(system, async () => {
      const { recovery, query, readIssuance, purchases, issuances } = await setup();
      const { purchase, award } = rows[0];
      const orderBalance = () => purchases.reversal(purchase)?.balance(purchase);
      const awardBalance = () => issuances.reversal(award)?.balance(award);
      query.mockRejectedValueOnce(new Error('unavailable'));
      readIssuance.mockRejectedValueOnce(new Error('unavailable'));
      const pending = await recovery.reconcileTenant(start, asOf);
      expect(pending).toStrictEqual({
        purchases: [{ orderId: purchase.orderId, status: 'UNRESOLVED', compensatedGrants: null }],
        issuances: [
          { issuanceId: award.issuanceId, status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' },
        ],
        next: { organizationId, purchases: { limit: 1 }, issuances: { limit: 1 } },
      });
      expect(orderBalance()).toEqual({ netPoints: BigInt(points), compensations: [] });
      expect(awardBalance()).toEqual({ netPoints: points, offsets: [] });

      const retry = () => recovery.reconcileTenant(pending?.next, asOf);
      const results = await Promise.all([retry(), retry()]);
      expect(results.map((r) => r?.purchases?.[0].compensatedGrants).sort()).toEqual([0, 1]);
      expect(results.map((r) => r?.issuances?.[0])).toEqual(
        expect.arrayContaining([
          { issuanceId: award.issuanceId, status: 'SIMULATED', addedPoints: -points },
          { issuanceId: award.issuanceId, status: 'REPLAY', addedPoints: 0 },
        ]),
      );
      expect(orderBalance()?.compensations).toHaveLength(1);
      expect(awardBalance()?.offsets).toHaveLength(1);
      expect(orderBalance()?.netPoints).toBe(0n);
      expect(awardBalance()?.netPoints).toBe(0);
      expect(results[0]?.next).toEqual({
        organizationId,
        purchases: { cursor: purchase.orderId, limit: 1 },
        issuances: { cursor: award.issuanceId, limit: 1 },
      });
      expect(await recovery.reconcileTenant(results[0]?.next, asOf)).toEqual({
        purchases: [
          { orderId: rows[1].purchase.orderId, status: 'COMPENSATED', compensatedGrants: 1 },
        ],
        issuances: [
          { issuanceId: rows[1].award.issuanceId, status: 'SIMULATED', addedPoints: -points },
        ],
        next: null,
      });
    }));

  it('advances purchases independently and never restarts an exhausted side', () =>
    runWithContext(system, async () => {
      const { recovery, query, readIssuance } = await setup();
      readIssuance.mockRejectedValueOnce(new Error('unavailable'));
      const first = await recovery.reconcileTenant(start, asOf);
      expect(first?.next).toEqual({
        organizationId,
        purchases: { cursor: rows[0].purchase.orderId, limit: 1 },
        issuances: { limit: 1 },
      });
      const second = await recovery.reconcileTenant(first?.next, asOf);
      expect(second?.next).toEqual({
        organizationId,
        purchases: null,
        issuances: { cursor: rows[0].award.issuanceId, limit: 1 },
      });
      query.mockClear();
      expect(await recovery.reconcileTenant(second?.next, asOf)).toEqual({
        purchases: null,
        issuances: [
          { issuanceId: rows[1].award.issuanceId, status: 'SIMULATED', addedPoints: -points },
        ],
        next: null,
      });
      expect(await recovery.reconcileTenant(second?.next, asOf)).toEqual({
        purchases: null,
        issuances: [{ issuanceId: rows[1].award.issuanceId, status: 'REPLAY', addedPoints: 0 }],
        next: null,
      });
      expect(query).not.toHaveBeenCalled();

      let rescan = await recovery.reconcileTenant(start, asOf);
      for (const [index, { purchase, award }] of rows.entries()) {
        expect(rescan).toEqual({
          purchases: [
            { orderId: purchase.orderId, status: 'ALREADY_COMPENSATED', compensatedGrants: 0 },
          ],
          issuances: [{ issuanceId: award.issuanceId, status: 'REPLAY', addedPoints: 0 }],
          next:
            index === rows.length - 1
              ? null
              : {
                  organizationId,
                  purchases: { cursor: purchase.orderId, limit: 1 },
                  issuances: { cursor: award.issuanceId, limit: 1 },
                },
        });
        if (rescan?.next) rescan = await recovery.reconcileTenant(rescan.next, asOf);
      }
    }));

  it('keeps the previous purchase cursor during an outage after issuances finish', () =>
    runWithContext(system, async () => {
      const { recovery, query, readIssuance } = await setup();
      const first = await recovery.reconcileTenant({ ...start, issuanceLimit: rows.length }, asOf);
      expect(first?.issuances).toHaveLength(rows.length);
      expect(first?.next).toEqual({
        organizationId,
        purchases: { cursor: rows[0].purchase.orderId, limit: 1 },
        issuances: null,
      });
      readIssuance.mockClear();
      query.mockRejectedValueOnce(new Error('unavailable'));
      const pending = await recovery.reconcileTenant(first?.next, asOf);
      const orderId = rows[1].purchase.orderId;
      expect(pending).toEqual({
        purchases: [{ orderId, status: 'UNRESOLVED', compensatedGrants: null }],
        issuances: null,
        next: first?.next,
      });
      expect(await recovery.reconcileTenant(pending?.next, asOf)).toEqual({
        purchases: [{ orderId, status: 'COMPENSATED', compensatedGrants: 1 }],
        issuances: null,
        next: null,
      });
      expect(await recovery.reconcileTenant(first?.next, asOf)).toEqual({
        purchases: [{ orderId, status: 'ALREADY_COMPENSATED', compensatedGrants: 0 }],
        issuances: null,
        next: null,
      });
      expect(readIssuance).not.toHaveBeenCalled();
    }));

  it('rejects foreign, forged and unauthorized continuations before either evidence read', async () => {
    const { recovery, query, readIssuance } = await runWithContext(system, setup);
    const next = await runWithContext(
      system,
      async () => (await recovery.reconcileTenant(start, asOf))?.next,
    );
    expect(next?.purchases?.cursor).toBe(rows[0].purchase.orderId);
    expect(next?.issuances?.cursor).toBe(rows[0].award.issuanceId);
    expect([next, next?.purchases, next?.issuances].every(Object.isFrozen)).toBe(true);
    query.mockClear();
    readIssuance.mockClear();
    const resume = () => recovery.reconcileTenant(next, asOf);
    expect(await resume()).toBeNull();
    const foreign = { ...system, organizationId: 'ORG-TEST-OTHER' };
    for (const actor of [
      foreign,
      { ...system, roles: [] },
      { ...system, callerService: 'insurance-service' },
      { ...system, authType: 'USER' as const, userId },
    ]) {
      expect(await runWithContext(actor, resume)).toBeNull();
    }
    await runWithContext(foreign, async () => {
      expect(
        await recovery.reconcileTenant({ ...next, organizationId: foreign.organizationId }, asOf),
      ).toBeNull();
    });
    await runWithContext(system, async () => {
      expect(await recovery.reconcileTenant({ ...next }, asOf)).toBeNull();
      for (const invalid of [
        { purchaseLimit: 0 },
        { issuanceLimit: 101 },
        { purchaseLimit: 1.5 },
        { userId },
        { purchases: next?.issuances },
        { issuances: next?.purchases },
      ]) {
        expect(await recovery.reconcileTenant({ ...start, ...invalid }, asOf)).toBeNull();
      }
      expect(await recovery.reconcileTenant(start, new Date(NaN))).toBeNull();
    });
    expect(query).not.toHaveBeenCalled();
    expect(readIssuance).not.toHaveBeenCalled();
    expect(await runWithContext(system, resume)).toMatchObject({ next: null });
  });
});
