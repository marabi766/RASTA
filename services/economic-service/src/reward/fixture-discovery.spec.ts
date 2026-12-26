import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { runWithContext } from '@rasta/nest-common';
import {
  asOf,
  fixtureEnv as env,
  missedAwards,
  organizationId,
  owner,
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

  it('retains a failed checkpoint, completes the next province and resumes only the missing page', async () => {
    const fixture = missedAwards();
    const options = { permitted, inScope, maxPagesPerScope: 1 };
    runWithContext(system, () => {
      expect(new RewardFixtureJournal(open(), env).stage(fixture.batch, asOf)).toBe(true);
    });
    const first = { organizationId, provinceId: env.RASTA_PROVINCE_PROFILE.provinceId };
    expect(
      await recoverPendingFixtures(open(), { ...options, restore: () => fixture.recovery }),
    ).toEqual({
      scopes: [{ ...first, stopReason: 'BUDGET_EXHAUSTED' }],
      unavailable: 0,
    });
    const read = () => runWithContext(system, () => open().read(organizationId));
    const checkpoint = read();
    expect(checkpoint).not.toBeNull();
    fixture.readIssuance.mockClear();

    stageIssuance(other);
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
    const result = await recoverPendingFixtures(open(), {
      ...options,
      restore(id) {
        if (id === organizationId) throw new Error('private owner failure');
        return new RewardFixtureRecovery(source.purchases, new IssuancePostingSimulation(postings));
      },
    });
    expect(result).toEqual({
      scopes: [
        { ...first, stopReason: 'FAILED' },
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

    const restore = jest.fn((id: string, journal: RewardFixtureJournal) => {
      fixture.reopenPurchases(journal);
      const restored = journal.restoreIssuances(
        { organizationId: id },
        fixture.issuanceStore.owner,
        asOf,
        fixture.resolveFixture,
      );
      return (
        restored &&
        new RewardFixtureRecovery(fixture.purchases, new IssuancePostingSimulation(restored))
      );
    });
    expect(await recoverPendingFixtures(open(), { ...options, restore })).toEqual({
      scopes: [{ ...first, stopReason: 'EXHAUSTED' }],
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

  it('omits unlisted, cross-tenant, unprivileged, wrong-province and disabled scopes', async () => {
    const omitted = 'ORG-TEST-OMITTED';
    const ids = [organizationId, other, omitted];
    ids.forEach(stageIssuance);
    const snapshots = () =>
      ids.map((id) => runWithContext({ ...system, organizationId: id }, () => open().read(id)));
    const pending = snapshots();
    const store = open();
    const discover = jest.spyOn(store, 'pendingJournal');
    const restore = jest.fn();
    const options = { maxPagesPerScope: 1, restore, permitted };
    const empty = { scopes: [], unavailable: 0 };
    // The first key belongs to a different province. The second lacks its own context.
    expect(
      await recoverPendingFixtures(store, {
        ...options,
        inScope: (_, operation) => runWithContext(system, operation),
      }),
    ).toEqual(empty);
    expect(discover.mock.calls.map(([id]) => id)).toEqual([organizationId, other]);
    for (const context of [
      owner,
      { ...system, roles: [] },
      { ...system, callerService: 'other' },
    ]) {
      expect(
        await recoverPendingFixtures(store, {
          ...options,
          permitted: [{ organizationId, env: local }],
          inScope: (_, operation) => runWithContext(context, operation),
        }),
      ).toEqual(empty);
    }
    for (const modules of [['insurance'], ['rewards']] as const) {
      expect(
        await recoverPendingFixtures(store, {
          ...options,
          inScope,
          permitted: [
            { organizationId, env: { ...env, RASTA_PROVINCE_PROFILE: { ...province, modules } } },
          ],
        }),
      ).toEqual(empty);
    }
    expect(restore).not.toHaveBeenCalled();
    expect(snapshots()).toEqual(pending);
  });

  it('validates the entire local permit list and page budget before any tenant work', async () => {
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
