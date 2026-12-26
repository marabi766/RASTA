import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { runWithContext } from '@rasta/nest-common';
import {
  asOf,
  backlog,
  fixtureEnv as env,
  missedAwards,
  organizationId,
  owner,
  retainedRecord,
  rows,
  start,
  system,
} from '../../test/reward-fixture-recovery.fixture';
import { RewardFixtureJournal } from './fixture-journal';
import { recoverPendingFixtures, RewardFixtureRecovery } from './fixture-recovery';
import { createPendingFixtureDirectory, openPendingFixtureStore } from './fixture-store';
import {
  IssuancePostingFixtureStore,
  IssuancePostingSimulation,
} from './issuance-posting-simulation';

const other = 'ORG-TEST-SECOND';
const province = { provinceId: 'second', modules: ['insurance', 'rewards'] } as const;
const local = { ...env, RASTA_PROVINCE_PROFILE: province };
const permitted = [
  { organizationId, env },
  { organizationId: other, env: local },
];
const scan = { asOf, purchaseLimit: 1, issuanceLimit: 1 };
const beforeReversal = new Date('2026-03-31T23:59:59Z');
const firstScope = { organizationId, provinceId: env.RASTA_PROVINCE_PROFILE.provinceId };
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

  function secondRecovery(): RewardFixtureRecovery {
    const source = missedAwards(undefined, [
      { ...rows[0], award: { ...rows[0].award, organizationId: other } },
    ]);
    const { ruleId, points, periodKey } = source.detail;
    const postings = new IssuancePostingFixtureStore(
      { profile: province, readIssuance: source.readIssuance },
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

  async function deliver(): Promise<ReturnType<typeof missedAwards>> {
    const fixture = missedAwards();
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
      scopes: [
        { ...firstScope, stopReason: 'BUDGET_EXHAUSTED' },
        { organizationId: other, provinceId: province.provinceId, stopReason: 'EXHAUSTED' },
      ],
      unavailable: 0,
    });
    expect(saved().pending).toEqual(expect.any(String));
    expect(fixture.readIssuance.mock.calls).toEqual([[organizationId, rows[0].award.issuanceId]]);
    const exhausted = { scopes: [{ ...firstScope, stopReason: 'EXHAUSTED' }], unavailable: 0 };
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
    runWithContext(system, () => {
      const journal = new RewardFixtureJournal(open(), env);
      const purchases = fixture.reopenPurchases(journal);
      const issuances = journal.restoreIssuances(
        { organizationId },
        fixture.issuanceStore.owner,
        asOf,
      );
      for (const { purchase, award } of rows) {
        const order = purchases.reversal(purchase)?.balance(purchase);
        const issuance = issuances?.reversal(award)?.balance(award);
        expect(order?.compensations).toHaveLength(1);
        expect(order?.netPoints).toBe(0n);
        expect(issuance?.offsets).toHaveLength(1);
        expect(issuance?.netPoints).toBe(0);
      }
    });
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
    expect(result).toEqual({ scopes: [{ ...firstScope, stopReason: 'FAILED' }], unavailable: 0 });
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
      scopes: [{ ...firstScope, stopReason: 'BUDGET_EXHAUSTED' }],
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
      scopes: [
        { ...firstScope, stopReason: 'FAILED' },
        { organizationId: other, provinceId: province.provinceId, stopReason: 'EXHAUSTED' },
      ],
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
      scopes: [{ ...firstScope, stopReason: 'EXHAUSTED' }],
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

  it('reports pending work when the last available page promotes a queued delivery', async () => {
    const { batch, recovery, readIssuance } = missedAwards(undefined, [rows[0]]);
    runWithContext(system, () => {
      const journal = new RewardFixtureJournal(open(), env);
      expect(journal.stage({ ...batch, issuances: [] }, asOf)).toBe(true);
      expect(journal.stage({ ...batch, purchases: [] }, asOf)).toBe(true);
    });
    const result = await recoverPendingFixtures(open(), {
      permitted,
      inScope,
      maxPagesPerScope: 1,
      restore: () => recovery,
    });
    expect(result?.scopes).toEqual([
      {
        organizationId,
        provinceId: env.RASTA_PROVINCE_PROFILE.provinceId,
        stopReason: 'BUDGET_EXHAUSTED',
      },
    ]);
    expect(readIssuance).not.toHaveBeenCalled();
    expect(runWithContext(system, () => open().read(organizationId))).toEqual(expect.any(String));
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
      scopes: [
        { organizationId, provinceId: env.RASTA_PROVINCE_PROFILE.provinceId, stopReason: 'RETRY' },
      ],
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
      scopes: [{ organizationId: other, provinceId: province.provinceId, stopReason: 'EXHAUSTED' }],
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
      scopes: [{ ...firstScope, stopReason: 'EXHAUSTED' }],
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
        scopes: [{ ...firstScope, stopReason: 'EXHAUSTED' }],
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
