import { createSystemContext, runWithContext, tryGetContext } from '@rasta/nest-common';
import { LocalIssuanceDispatcher } from './issuance-dispatcher';
import {
  issuanceHistoryDefaultLimit,
  IssuancePostingFixtureStore,
  IssuancePostingSimulation,
} from './issuance-posting-simulation';

// A points fixture must stay executable without any ledger access.
jest.mock('../ledger/ledger.service', () => {
  throw new Error('Unexpected ledger service dependency');
});
jest.mock('../ledger/ledger.repository', () => {
  throw new Error('Unexpected ledger repository dependency');
});

const organizationId = 'ORG-TEST-BUYER';
const otherTenant = 'ORG-TEST-OTHER';
const beneficiaryUserId = 'USR-TEST-BUYER';
const otherUser = 'USR-TEST-OTHER';
const issuanceId = 'test-issuance';
const request = { organizationId, issuanceId, beneficiaryUserId };
const historyScope = { organizationId, beneficiaryUserId };
const nextIssuance = { ...request, issuanceId: 'test-next' };
const issued = {
  ...request,
  kind: 'NEW_SALE',
  issuedAt: '2026-03-31T23:59:59.000Z',
  status: 'ISSUED',
  verified: true,
  simulated: false,
  revokedAt: null,
};
const asOf = new Date('2026-04-02T00:00:00Z');
const revoked = { ...issued, status: 'REVOKED', revokedAt: '2026-04-01T00:00:00Z' };
const revoke = { ...request, action: 'REVOKE' };
const rule = {
  organizationId,
  ruleId: 'test-rule',
  source: 'FIXTURE',
  status: 'ACTIVE',
  kind: issued.kind,
  validFrom: issued.issuedAt,
  validTo: null,
  points: 50,
  periodType: 'MONTH',
  periodCap: 100,
};
const usage = {
  organizationId,
  beneficiaryUserId,
  ruleId: rule.ruleId,
  periodKey: '2026-03',
  usedPoints: 20,
};
const fixture = { rule, usage };
const refused = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
const exhausted = { status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' };
const first = { status: 'SIMULATED', addedPoints: 50, frozenPoints: 50 };
const partial = { status: 'SIMULATED', addedPoints: 30, frozenPoints: 30 };
const replay = { status: 'REPLAY', addedPoints: 0, frozenPoints: 50 };

function principal(tenant = organizationId) {
  return createSystemContext({
    organizationId: tenant,
    callerService: 'economic-service',
    correlationId: 'test-issuance-simulation',
  });
}

function setup(
  modules = ['insurance', 'rewards'],
  resolveFixture?: ConstructorParameters<typeof IssuancePostingFixtureStore>[1],
) {
  const readIssuance = jest.fn(async (_tenant: string, id: string): Promise<unknown> => ({
    ...issued,
    issuanceId: id,
  }));
  const store = new IssuancePostingFixtureStore(
    {
      profile: { provinceId: 'test', modules },
      readIssuance(tenant, id) {
        expect(tryGetContext()).toMatchObject({
          organizationId: tenant,
          authType: 'SERVICE',
          callerService: 'economic-service',
          roles: expect.arrayContaining(['SYSTEM']),
        });
        return readIssuance(tenant, id);
      },
    },
    resolveFixture,
  );
  const recreate = () => new IssuancePostingSimulation(store);
  const simulation = recreate();
  const simulate = (scope = request, terms = fixture) =>
    runWithContext(principal(scope.organizationId), () => simulation.simulate(scope, terms, asOf));
  return { readIssuance, simulation, simulate, recreate, store };
}

describe('SYSTEM issuance store recovery', () => {
  const tenant = { organizationId };
  const key = { ...tenant, issuanceId };
  const duplicate = { status: 'REPLAY', addedPoints: 0 };
  const dispatcher = (simulation: IssuancePostingSimulation): LocalIssuanceDispatcher =>
    new LocalIssuanceDispatcher(simulation, {
      NODE_ENV: 'test',
      RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['insurance', 'rewards'] },
    });

  function delayOwnerRead(
    readIssuance: ReturnType<typeof setup>['readIssuance'],
  ): (evidence: unknown) => void {
    let release!: (value: unknown) => void;
    readIssuance.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    return release;
  }

  it('isolates restored statements and compensated history when tenants share an issuance ID', async () => {
    const { store, simulate, readIssuance } = setup();
    await expect(simulate()).resolves.toStrictEqual(first);
    readIssuance.mockResolvedValueOnce(revoked);
    await expect(
      runWithContext(principal(), () => store.deliverRevocation(key, asOf)),
    ).resolves.toStrictEqual({ status: 'SIMULATED', addedPoints: -50 });
    const foreign = { ...request, organizationId: otherTenant };
    readIssuance.mockResolvedValueOnce({ ...issued, ...foreign });
    await expect(
      simulate(foreign, {
        rule: { ...rule, organizationId: otherTenant },
        usage: { ...usage, organizationId: otherTenant, usedPoints: 70 },
      }),
    ).resolves.toStrictEqual(partial);

    const fresh = setup();
    for (const [current, other, capReductionPoints, expected, history, retainedHistory] of [
      [
        organizationId,
        otherTenant,
        '0',
        { originalPoints: '50', compensationPoints: '-50', remainingPoints: '0' },
        [{ issuanceId, originalPoints: 50, compensationPoints: -50, remainingPoints: 0 }],
        [],
      ],
      [
        otherTenant,
        organizationId,
        '20',
        { originalPoints: '30', compensationPoints: '0', remainingPoints: '30' },
        [],
        [{ issuanceId, originalPoints: 30, compensationPoints: 0, remainingPoints: 30 }],
      ],
    ] as const) {
      const restored = runWithContext(principal(current), () => {
        const scope = { organizationId: current };
        const saved: unknown = JSON.parse(JSON.stringify(store.checkpoint(scope)));
        return IssuancePostingFixtureStore.restore(fresh.store.owner, scope, saved, asOf);
      });
      if (!restored) throw new Error('restore failed');
      const reader = {
        ...principal(current),
        authType: 'USER' as const,
        roles: ['DRIVER'],
        platformUserId: true,
        userId: beneficiaryUserId,
      };
      const read = () => restored.myStatement(issuanceId);
      expect(runWithContext(reader, read)).toStrictEqual(expected);
      const breakdown = () => restored.myBreakdown(issuanceId);
      expect(runWithContext(reader, breakdown)).toStrictEqual({
        ...expected,
        grantPoints: '50',
        capReductionPoints,
      });
      expect(runWithContext({ ...reader, organizationId: other }, breakdown)).toBeNull();
      expect(runWithContext({ ...reader, userId: otherUser }, breakdown)).toBeNull();
      const summary = {
        originalPoints: BigInt(expected.originalPoints),
        compensationPoints: BigInt(expected.compensationPoints),
        remainingPoints: BigInt(expected.remainingPoints),
      };
      for (const [filter, rows] of [
        [{ compensatedOnly: true }, history],
        [{ retainedOnly: true }, retainedHistory],
        [{ cappedOnly: true }, capReductionPoints === '0' ? [] : [...history, ...retainedHistory]],
      ] as const) {
        const filtered = () =>
          restored.historyPage({ organizationId: current, beneficiaryUserId }, filter);
        expect(runWithContext(reader, filtered)).toStrictEqual({ history: rows, summary });
        expect(runWithContext({ ...reader, organizationId: other }, filtered)).toBeNull();
        expect(runWithContext({ ...reader, userId: otherUser }, filtered)).toBeNull();
      }
      expect(runWithContext({ ...reader, organizationId: other }, read)).toBeNull();
      expect(runWithContext({ ...reader, userId: otherUser }, read)).toBeNull();
      expect(() => runWithContext(principal(current), read)).toThrow();
    }
    expect(fresh.readIssuance).not.toHaveBeenCalled();
  });

  it('resumes latest first after append, compensation and restart without repeating sources', async () => {
    const { store, simulate, readIssuance } = setup();
    const reader = {
      ...principal(),
      authType: 'USER' as const,
      roles: ['DRIVER'],
      platformUserId: true,
      userId: beneficiaryUserId,
    };
    const terms = { rule: { ...rule, points: 1 }, usage };
    const peer = { ...request, issuanceId: 'peer-award', beneficiaryUserId: otherUser };
    readIssuance.mockResolvedValueOnce({ ...issued, ...peer });
    await expect(
      simulate(peer, { ...terms, usage: { ...usage, beneficiaryUserId: otherUser } }),
    ).resolves.toMatchObject({ status: 'SIMULATED', addedPoints: 1 });

    const ids = Array.from({ length: 28 }, (_, index) => 'award-' + index);
    const post = (id: string) => simulate({ ...request, issuanceId: id }, terms);
    for (const id of ids) await expect(post(id)).resolves.toMatchObject({ status: 'SIMULATED' });
    const order = { sortDir: 'desc' };
    const head = runWithContext(reader, () =>
      store.historyPage(historyScope, { ...order, limit: 2 }),
    );
    expect(head?.history.map((row) => row.issuanceId)).toStrictEqual([ids[27], ids[26]]);
    expect(head?.nextCursor).toBe(ids[26]);
    const retained = { ...order, retainedOnly: true, limit: 2 };
    expect(runWithContext(reader, () => store.historyPage(historyScope, retained))).toStrictEqual(
      head,
    );
    expect(head?.summary).toStrictEqual({
      originalPoints: 28n,
      compensationPoints: 0n,
      remainingPoints: 28n,
    });

    await expect(post('intervening')).resolves.toMatchObject({ status: 'SIMULATED' });
    await expect(post(ids[26])).resolves.toMatchObject({ status: 'REPLAY', addedPoints: 0 });
    const fresh = setup();
    const restored = await runWithContext(principal(), async () => {
      const anchor = { ...tenant, issuanceId: ids[26] };
      readIssuance.mockResolvedValue({ ...revoked, ...anchor });
      await expect(store.deliverRevocation(anchor, asOf)).resolves.toStrictEqual({
        status: 'SIMULATED',
        addedPoints: -1,
      });
      await expect(store.deliverRevocation(anchor, asOf)).resolves.toStrictEqual(duplicate);
      const saved: unknown = JSON.parse(JSON.stringify(store.checkpoint(tenant)));
      return IssuancePostingFixtureStore.restore(fresh.store.owner, tenant, saved, asOf);
    });
    if (!restored) throw new Error('restore failed');
    const summary = { originalPoints: 29n, compensationPoints: -1n, remainingPoints: 28n };
    const latestFirst = [...ids].reverse();
    runWithContext(reader, () => {
      expect(() =>
        restored.historyPage(historyScope, { ...retained, cursor: head?.nextCursor }),
      ).toThrow(expect.objectContaining({ code: 'VALIDATION_FAILED' }));
      const middle = restored.historyPage(historyScope, { ...order, cursor: head?.nextCursor });
      expect(middle?.history).toHaveLength(25);
      expect(middle?.summary).toStrictEqual(summary);
      expect(middle?.nextCursor).toBe(ids[1]);
      const tail = restored.historyPage(historyScope, {
        ...order,
        cursor: middle?.nextCursor,
        limit: 1,
      });
      expect(tail?.summary).toStrictEqual(summary);
      expect(tail).not.toHaveProperty('nextCursor');
      expect(
        [head, middle, tail].flatMap((page) => page?.history.map((row) => row.issuanceId)),
      ).toStrictEqual(latestFirst);
      expect(restored.historyPage(historyScope, { ...order, cursor: ids[0] })).toStrictEqual({
        history: [],
        summary,
      });
      expect(
        restored.historyPage(historyScope, order)?.history.map((row) => row.issuanceId),
      ).toStrictEqual(['intervening', ...latestFirst]);
      expect(restored.history(historyScope)?.map((row) => row.issuanceId)).toStrictEqual([
        ...ids,
        'intervening',
      ]);
    });
    expect(fresh.readIssuance).not.toHaveBeenCalled();
  });

  it('rejects foreign signals before dispatch and rejects swapped evidence on revocation retry', () =>
    runWithContext(principal(), async () => {
      const { simulation, store, readIssuance } = setup(undefined, () => fixture);
      const adapter = dispatcher(simulation);
      const next = { ...tenant, issuanceId: nextIssuance.issuanceId };
      await expect(adapter.dispatch({ ...key, status: 'ISSUED' }, asOf)).resolves.toStrictEqual(
        first,
      );
      await expect(adapter.dispatch({ ...next, status: 'ISSUED' }, asOf)).resolves.toStrictEqual(
        partial,
      );
      const before = store.checkpoint(tenant);
      readIssuance.mockClear();
      const posting = jest.spyOn(simulation, 'deliverPendingIssuance');
      const reversal = jest.spyOn(simulation, 'deliverRevocation');
      for (const status of ['ISSUED', 'REVOKED']) {
        const signal = { ...next, status };
        await expect(
          runWithContext(principal(otherTenant), () => adapter.dispatch(signal, asOf)),
        ).resolves.toStrictEqual(refused);
        await expect(
          adapter.dispatch({ ...signal, organizationId: otherTenant }, asOf),
        ).resolves.toStrictEqual(refused);
      }
      expect(posting).not.toHaveBeenCalled();
      expect(reversal).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();

      const deliver = () => adapter.dispatch({ ...next, status: 'REVOKED' }, asOf);
      readIssuance
        .mockRejectedValueOnce(new Error('unavailable'))
        .mockResolvedValueOnce({ ...revoked, ...next, organizationId: otherTenant })
        .mockResolvedValueOnce(revoked)
        .mockResolvedValue({ ...revoked, ...next });
      await expect(deliver()).resolves.toStrictEqual({
        status: 'REFUSED',
        reason: 'UPSTREAM_UNAVAILABLE',
      });
      await expect(deliver()).resolves.toStrictEqual(refused);
      await expect(deliver()).resolves.toStrictEqual(refused);
      expect(store.checkpoint(tenant)).toStrictEqual(before);

      expect(await Promise.all([deliver(), deliver()])).toEqual(
        expect.arrayContaining([
          { status: 'SIMULATED', addedPoints: -partial.frozenPoints },
          duplicate,
        ]),
      );
      expect(readIssuance.mock.calls).toStrictEqual(
        Array.from({ length: 5 }, () => [organizationId, next.issuanceId]),
      );
      expect(simulation.history(historyScope)).toStrictEqual([
        { issuanceId, originalPoints: 50, compensationPoints: 0, remainingPoints: 50 },
        {
          issuanceId: next.issuanceId,
          originalPoints: 30,
          compensationPoints: -30,
          remainingPoints: 0,
        },
      ]);
    }));

  it('reopens the original bucket and ordered history without regranting or offsetting twice', () =>
    runWithContext(principal(), async () => {
      const { simulate, readIssuance, store } = setup();
      await expect(simulate()).resolves.toStrictEqual(first);
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(partial);
      const next = { ...tenant, issuanceId: nextIssuance.issuanceId };
      const reversal = { ...revoked, ...next };
      readIssuance.mockResolvedValueOnce(reversal);
      await expect(store.deliverRevocation(next, asOf)).resolves.toStrictEqual({
        status: 'SIMULATED',
        addedPoints: -30,
      });

      const saved = store.checkpoint(tenant);
      if (!saved) throw new Error('missing checkpoint');
      const fresh = setup();
      const resolve = jest.fn().mockReturnValue(fixture);
      const restored = IssuancePostingFixtureStore.restore(
        fresh.store.owner,
        tenant,
        saved,
        asOf,
        resolve,
      );
      if (!restored) throw new Error('restore failed');
      expect(restored).not.toBe(store);
      expect(restored.checkpoint(tenant)).toStrictEqual(saved);
      expect(fresh.readIssuance).not.toHaveBeenCalled();
      saved.awards[0].grant.opening = 0;
      saved.awards[1].evidence.offsets.length = 0;
      expect(restored.checkpoint(tenant)).toStrictEqual(store.checkpoint(tenant));

      const handler = new IssuancePostingSimulation(restored);
      await expect(handler.deliverIssuance(key, asOf)).resolves.toStrictEqual(replay);
      fresh.readIssuance.mockResolvedValueOnce(reversal).mockResolvedValueOnce(reversal);
      await expect(
        Promise.all([handler.deliverRevocation(next, asOf), handler.deliverRevocation(next, asOf)]),
      ).resolves.toStrictEqual([duplicate, duplicate]);
      await expect(handler.deliverIssuance(next, asOf)).resolves.toStrictEqual(refused);
      fresh.readIssuance.mockResolvedValueOnce({ ...issued, organizationId: otherTenant });
      await expect(handler.deliverIssuance(key, asOf)).resolves.toStrictEqual(refused);
      expect(fresh.readIssuance).toHaveBeenCalledTimes(5);
      expect(resolve).not.toHaveBeenCalled();
      expect(handler.historyPage(historyScope, { cursor: issuanceId })).toStrictEqual({
        history: [
          {
            issuanceId: next.issuanceId,
            originalPoints: 30,
            compensationPoints: -30,
            remainingPoints: 0,
          },
        ],
        summary: { originalPoints: 80n, compensationPoints: -30n, remainingPoints: 50n },
      });
      const third = { ...key, issuanceId: 'test-third' };
      await expect(handler.deliverIssuance(third, asOf)).resolves.toStrictEqual(exhausted);
      fresh.readIssuance.mockResolvedValueOnce({
        ...issued,
        ...third,
        issuedAt: revoked.revokedAt,
      });
      resolve.mockReturnValueOnce({ rule, usage: { ...usage, periodKey: '2026-04' } });
      await expect(handler.deliverIssuance(third, asOf)).resolves.toStrictEqual(first);
    }));

  it('rejects foreign, inconsistent or duplicate evidence before exposing any restored award', () =>
    runWithContext(principal(), async () => {
      const { simulate, readIssuance, store } = setup();
      await simulate(nextIssuance);
      await simulate();
      readIssuance.mockResolvedValueOnce(revoked);
      await store.deliverRevocation(key, asOf);
      const saved = store.checkpoint(tenant);
      if (!saved) throw new Error('missing checkpoint');
      const restore = (value: unknown) =>
        IssuancePostingFixtureStore.restore(store.owner, tenant, value, asOf);
      readIssuance.mockClear();
      for (const actor of [
        principal(otherTenant),
        { ...principal(), roles: [] },
        { ...principal(), callerService: 'insurance-service' },
      ]) {
        runWithContext(actor, () => {
          expect(store.checkpoint(tenant)).toBeNull();
          expect(restore(saved)).toBeNull();
        });
      }
      const [prior, { grant, evidence }] = saved.awards;
      const foreign = { organizationId: otherTenant };
      const offset = evidence.offsets[0];
      const invalid = (row: unknown): void => {
        expect(restore({ ...saved, awards: [prior, row] })).toBeNull();
      };
      invalid(prior);
      expect(restore({ ...saved, ...foreign })).toBeNull();
      for (const change of [
        foreign,
        { beneficiaryUserId: otherUser },
        { periodKey: '2026-04' },
        { opening: 0 },
        { periodCap: 101 },
        { points: 51 },
        { ruleId: 'test-other' },
        { validTo: issued.issuedAt },
        { creditPerPointMinor: '1' },
      ]) {
        invalid({ grant: { ...grant, ...change }, evidence });
      }
      invalid({ grant, evidence: { ...evidence, original: { ...evidence.original, ...foreign } } });
      invalid({
        grant,
        evidence: {
          original: { ...evidence.original, frozenPoints: 29 },
          offsets: [{ ...offset, points: -29 }],
        },
      });
      for (const offsets of [
        [{ ...offset, ...foreign }],
        [offset, offset],
        [{ ...offset, points: -29 }],
      ]) {
        invalid({ grant, evidence: { ...evidence, offsets } });
      }
      expect(
        IssuancePostingFixtureStore.restore(store.owner, tenant, saved, new Date(issued.issuedAt)),
      ).toBeNull();
      expect(
        IssuancePostingFixtureStore.restore(setup([]).store.owner, tenant, saved, asOf),
      ).toBeNull();
      expect(readIssuance).not.toHaveBeenCalled();
    }));

  it('resumes a bounded personal fixture page after restart and two replays of its cursor', () =>
    runWithContext(principal(), async () => {
      const { store, simulation, readIssuance } = setup();
      const reader = {
        ...principal(),
        authType: 'USER' as const,
        roles: ['DRIVER'],
        platformUserId: true,
        userId: beneficiaryUserId,
      };
      const expected = Array.from({ length: issuanceHistoryDefaultLimit + 2 }, (_, i) => ({
        issuanceId: `retained-${i}`,
        status: 'REVOKED_BEFORE_AWARD',
        addedPoints: '0',
      }));
      readIssuance.mockImplementation(async (_tenant, id) => ({ ...revoked, issuanceId: id }));
      const worker = dispatcher(simulation);
      for (const { issuanceId } of expected) {
        await expect(
          worker.dispatch({ ...tenant, issuanceId, status: 'REVOKED' }, asOf),
        ).resolves.toStrictEqual({ status: 'RETAINED', addedPoints: 0 });
      }
      const page = runWithContext(reader, () => simulation.myRevocations({}));
      expect(page).toStrictEqual({
        revocations: expected.slice(0, issuanceHistoryDefaultLimit),
        nextCursor: expected[issuanceHistoryDefaultLimit - 1]?.issuanceId,
      });
      const items = expected.map(({ issuanceId, ...outcome }) => ({ issuanceId, outcome }));
      const outcomes = runWithContext(reader, () => simulation.myRevokedOutcomes({}));
      expect(runWithContext(reader, () => simulation.myOutcomeHistory({}))).toStrictEqual(outcomes);
      expect(outcomes).toStrictEqual({
        items: items.slice(0, issuanceHistoryDefaultLimit),
        nextCursor: page.nextCursor,
      });
      const saved = store.checkpoint(tenant);
      const restored = IssuancePostingFixtureStore.restore(store.owner, tenant, saved, asOf);
      if (!restored) throw new Error('restore failed');
      const recovered = new IssuancePostingSimulation(restored);
      const restarted = dispatcher(recovered);
      const signal = { ...tenant, issuanceId: page.nextCursor, status: 'REVOKED' };
      await expect(restarted.dispatch(signal, asOf)).resolves.toStrictEqual(duplicate);
      await expect(restarted.dispatch(signal, asOf)).resolves.toStrictEqual(duplicate);
      readIssuance.mockClear();
      runWithContext(reader, () => {
        expect(recovered.myRevocations({})).toStrictEqual(page);
        expect(recovered.myRevocations({ cursor: page.nextCursor })).toStrictEqual({
          revocations: expected.slice(issuanceHistoryDefaultLimit),
        });
        expect(recovered.myRevokedOutcomes({})).toStrictEqual(outcomes);
        expect(recovered.myOutcomeHistory({ cursor: outcomes.nextCursor })).toStrictEqual({
          items: items.slice(issuanceHistoryDefaultLimit),
        });
        expect(recovered.myRevokedOutcomes({ cursor: outcomes.nextCursor })).toStrictEqual({
          items: items.slice(issuanceHistoryDefaultLimit),
        });
      });
      expect(readIssuance).not.toHaveBeenCalled();
      expect(restored.checkpoint(tenant)).toStrictEqual(saved);
    }));

  it('retains a revocation that arrived before posting and rejects contradictory grants', () =>
    runWithContext(principal(), async () => {
      const { store, readIssuance, simulation } = setup();
      readIssuance.mockResolvedValueOnce(revoked);
      const signal = { ...key, status: 'REVOKED' };
      await expect(dispatcher(simulation).dispatch(signal, asOf)).resolves.toStrictEqual({
        status: 'RETAINED',
        addedPoints: 0,
      });
      const saved = store.checkpoint(tenant);
      expect(saved).toStrictEqual({ ...tenant, awards: [], retained: [revoked] });
      const restore = (value: unknown) =>
        IssuancePostingFixtureStore.restore(store.owner, tenant, value, asOf, () => fixture);
      const restored = restore(saved);
      if (!restored) throw new Error('restore failed');
      const recovered = new IssuancePostingSimulation(restored);
      const restarted = dispatcher(recovered);
      readIssuance.mockResolvedValueOnce({
        ...revoked,
        revokedAt: new Date(revoked.revokedAt).toISOString(),
      });
      await expect(restarted.dispatch(signal, asOf)).resolves.toStrictEqual(duplicate);
      readIssuance.mockResolvedValueOnce({ ...revoked, beneficiaryUserId: otherUser });
      await expect(restarted.dispatch(signal, asOf)).resolves.toStrictEqual(refused);
      await expect(restarted.dispatch({ ...key, status: 'ISSUED' }, asOf)).resolves.toStrictEqual(
        refused,
      );
      expect(restored.checkpoint(tenant)).toStrictEqual(saved);
      expect(restored.history(historyScope)).toStrictEqual([]);
      expect(restored.summary(historyScope)?.remainingPoints).toBe(0n);
      expect(restored.reversal(request)).toBeNull();
      const reader = {
        ...principal(),
        authType: 'USER' as const,
        roles: ['DRIVER'],
        platformUserId: true,
        userId: beneficiaryUserId,
      };
      const read = () => recovered.myRevocation(issuanceId);
      const outcome = () => recovered.myOutcome(issuanceId);
      const list = () => recovered.myRevocations({});
      const revokedOutcomes = () => recovered.myRevokedOutcomes({});
      const history = () => recovered.myOutcomeHistory({});
      readIssuance.mockClear();
      expect(read).toThrow();
      expect(list).toThrow();
      expect(revokedOutcomes).toThrow();
      expect(history).toThrow();
      for (const change of [{ platformUserId: false }, { roles: [] }, { roles: ['AUDITOR'] }]) {
        expect(() => runWithContext({ ...reader, ...change }, read)).toThrow();
        expect(() => runWithContext({ ...reader, ...change }, list)).toThrow();
        expect(() => runWithContext({ ...reader, ...change }, revokedOutcomes)).toThrow();
        expect(() => runWithContext({ ...reader, ...change }, history)).toThrow();
      }
      for (const query of [
        { beneficiaryUserId: otherUser },
        { organizationId: otherTenant },
        { limit: 0 },
      ]) {
        expect(() => runWithContext(reader, () => recovered.myRevocations(query))).toThrow();
        expect(() => runWithContext(reader, () => recovered.myRevokedOutcomes(query))).toThrow();
        expect(() => runWithContext(reader, () => recovered.myOutcomeHistory(query))).toThrow();
      }
      expect(runWithContext(reader, read)).toStrictEqual({
        status: 'REVOKED_BEFORE_AWARD',
        addedPoints: '0',
      });
      expect(runWithContext(reader, outcome)).toStrictEqual(runWithContext(reader, read));
      expect(runWithContext({ ...reader, userId: otherUser }, read)).toBeNull();
      expect(runWithContext({ ...reader, organizationId: otherTenant }, read)).toBeNull();
      expect(runWithContext(reader, () => recovered.myStatement(issuanceId))).toBeNull();
      expect(readIssuance).not.toHaveBeenCalled();
      expect(restored.checkpoint(tenant)).toStrictEqual(saved);
      expect(
        restore({ ...saved, retained: [{ ...revoked, organizationId: otherTenant }] }),
      ).toBeNull();
      const other = setup();
      await other.simulate();
      expect(restore({ ...other.store.checkpoint(tenant), retained: [revoked] })).toBeNull();

      // Simulate conflicting indexes after restore. Only the owner can encounter the error.
      restored['awardsByOrganization'].set(
        organizationId,
        other.store['awardsByOrganization'].get(organizationId)!,
      );
      expect(() => runWithContext(reader, outcome)).toThrow();
      expect(() => runWithContext(reader, history)).toThrow();
      expect(runWithContext({ ...reader, userId: otherUser }, history)).toStrictEqual({
        items: [],
      });
      expect(runWithContext({ ...reader, userId: otherUser }, outcome)).toBeNull();
      expect(readIssuance).not.toHaveBeenCalled();
    }));

  it('offsets a capped award posted while the first scoped revocation read is pending', () =>
    runWithContext(principal(), async () => {
      const capped = { rule, usage: { ...usage, usedPoints: 70 } };
      const { simulation, simulate, readIssuance, store } = setup(undefined, () => capped);
      const release = delayOwnerRead(readIssuance);
      const pending = simulate(request, capped);
      const signal = { ...key, status: 'ISSUED' };
      await expect(dispatcher(simulation).dispatch(signal, asOf)).resolves.toStrictEqual(partial);
      release(revoked);
      await expect(pending).resolves.toStrictEqual(refused);
      expect(readIssuance).toHaveBeenCalledTimes(2);
      expect(store.summary(historyScope)?.remainingPoints).toBe(0n);

      const saved = store.checkpoint(tenant);
      const fresh = setup();
      const restored = IssuancePostingFixtureStore.restore(
        fresh.store.owner,
        tenant,
        saved,
        asOf,
        () => capped,
      );
      if (!restored) throw new Error('restore failed');
      const restarted = dispatcher(new IssuancePostingSimulation(restored));
      fresh.readIssuance.mockResolvedValueOnce(revoked);
      await expect(restarted.dispatch({ ...key, status: 'REVOKED' }, asOf)).resolves.toStrictEqual(
        duplicate,
      );
      await expect(restarted.dispatch(signal, asOf)).resolves.toStrictEqual(refused);
      expect(restored.history(historyScope)).toStrictEqual([
        { issuanceId, originalPoints: 30, compensationPoints: -30, remainingPoints: 0 },
      ]);
      await expect(restored.simulate(nextIssuance, capped, asOf)).resolves.toStrictEqual(exhausted);
      expect(restored.checkpoint(tenant)).toStrictEqual(saved);
    }));

  it.each([beneficiaryUserId, otherUser])(
    'leaves an unrelated concurrent beneficiary award intact on scoped evidence for %s',
    (evidenceUser) =>
      runWithContext(principal(), async () => {
        const { simulate, readIssuance, store } = setup();
        const release = delayOwnerRead(readIssuance);
        const pending = simulate();
        const other = { ...request, beneficiaryUserId: otherUser };
        readIssuance.mockResolvedValueOnce({ ...issued, ...other });
        await expect(
          simulate(other, { rule, usage: { ...usage, beneficiaryUserId: otherUser } }),
        ).resolves.toStrictEqual(first);
        const posted = store.checkpoint(tenant);
        release({ ...revoked, beneficiaryUserId: evidenceUser });
        await expect(pending).resolves.toStrictEqual(refused);
        expect(store.checkpoint(tenant)).toStrictEqual(posted);
        expect(store.history(historyScope)).toStrictEqual([]);
        expect(store.reversal(other)?.balance(other)).toStrictEqual({ netPoints: 50, offsets: [] });
      }),
  );
});

describe('SYSTEM issuance delivery', () => {
  const key = { organizationId, issuanceId };
  const disabled = { status: 'REFUSED', reason: 'DISABLED' };
  const unavailable = { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' };

  it.each([
    ['missing rule', null],
    ['outside the validity window', { rule: { ...rule, validFrom: revoked.revokedAt }, usage }],
  ] as const)(
    'keeps a delivery excluded for %s across restart, rule changes and late revocation',
    (_reason, terms) =>
      runWithContext(principal(), async () => {
        const resolve = jest.fn().mockReturnValueOnce(terms).mockReturnValue(fixture);
        const { simulation, store, simulate, readIssuance } = setup(undefined, resolve);
        const tenant = { organizationId };
        await expect(simulation.deliverPendingIssuance(key, asOf)).resolves.toStrictEqual(
          exhausted,
        );
        const saved = store.checkpoint(tenant);
        expect(saved).toStrictEqual({ ...tenant, awards: [], retained: [], excluded: [issued] });
        await expect(simulate()).resolves.toStrictEqual(exhausted);
        await expect(simulation.deliverIssuance(key, asOf)).resolves.toStrictEqual(exhausted);
        expect(setup().simulation.checkpointTenant(tenant, 'test', saved)).toBeNull();

        const restored = IssuancePostingFixtureStore.restore(
          store.owner,
          tenant,
          saved,
          asOf,
          resolve,
        );
        if (!restored) throw new Error('restore failed');
        const deliver = () => restored.deliverIssuance(key, asOf);
        await expect(deliver()).resolves.toStrictEqual(exhausted);
        for (const changed of [
          { beneficiaryUserId: otherUser },
          { organizationId: otherTenant },
          { kind: 'RENEWAL' },
          { issuedAt: revoked.revokedAt },
        ]) {
          readIssuance.mockResolvedValueOnce({ ...issued, ...changed });
          await expect(deliver()).resolves.toStrictEqual(refused);
        }
        readIssuance.mockRejectedValueOnce(new Error('private owner failure'));
        await expect(deliver()).resolves.toStrictEqual(unavailable);
        readIssuance.mockResolvedValueOnce({ ...revoked, beneficiaryUserId: otherUser });
        await expect(deliver()).resolves.toStrictEqual(refused);
        expect(restored.checkpoint(tenant)).toStrictEqual(saved);
        readIssuance.mockResolvedValueOnce(revoked);
        await expect(deliver()).resolves.toStrictEqual(refused);
        await expect(deliver()).resolves.toStrictEqual(refused);
        const after = { ...tenant, awards: [], retained: [revoked], excluded: [issued] };
        expect(restored.checkpoint(tenant)).toStrictEqual(after);
        expect(
          IssuancePostingFixtureStore.restore(
            store.owner,
            tenant,
            after,
            asOf,
            resolve,
          )?.checkpoint(tenant),
        ).toStrictEqual(after);
        expect(resolve).toHaveBeenCalledTimes(1);
      }),
  );

  it('rejects duplicate, invalid, foreign or conflicting exclusion checkpoints', () =>
    runWithContext(principal(), async () => {
      const { store, simulate } = setup();
      const tenant = { organizationId };
      const restore = (snapshot: unknown) =>
        IssuancePostingFixtureStore.restore(store.owner, tenant, snapshot, asOf);
      const empty = store.checkpoint(tenant);
      for (const excluded of [
        [],
        [issued, issued],
        [revoked],
        [{ ...issued, verified: false }],
        [{ ...issued, organizationId: otherTenant }],
        [{ ...issued, issuedAt: '2027-01-01T00:00:00Z' }],
      ])
        expect(restore({ ...empty, excluded })).toBeNull();
      expect(
        restore({
          ...empty,
          excluded: [issued],
          retained: [{ ...revoked, beneficiaryUserId: otherUser }],
        }),
      ).toBeNull();
      await expect(simulate()).resolves.toStrictEqual(first);
      expect(restore({ ...store.checkpoint(tenant), excluded: [issued] })).toBeNull();
    }));

  it('keeps excluded delivery keys local to the authenticated tenant', () =>
    runWithContext(principal(), async () => {
      const foreign = { organizationId: otherTenant };
      const resolve = jest
        .fn()
        .mockReturnValueOnce(null)
        .mockReturnValue({
          rule: { ...rule, ...foreign },
          usage: { ...usage, ...foreign },
        });
      const { store, readIssuance } = setup(undefined, resolve);
      await expect(store.deliverIssuance(key, asOf)).resolves.toStrictEqual(exhausted);
      const otherKey = { ...key, ...foreign };
      await expect(store.deliverIssuance(otherKey, asOf)).resolves.toStrictEqual(refused);
      expect(store.checkpoint(foreign)).toBeNull();
      await runWithContext(principal(otherTenant), async () => {
        readIssuance.mockResolvedValueOnce({ ...issued, ...foreign });
        await expect(store.deliverIssuance(otherKey, asOf)).resolves.toStrictEqual(first);
        expect(store.checkpoint({ organizationId })).toBeNull();
      });
      await expect(store.deliverIssuance(key, asOf)).resolves.toStrictEqual(exhausted);
      expect(resolve).toHaveBeenCalledTimes(2);
    }));

  it('keeps resolver outages and invalid terms retryable without recording an exclusion', () =>
    runWithContext(principal(), async () => {
      const resolve = jest
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('private failure');
        })
        .mockReturnValueOnce({ rule, usage: { ...usage, organizationId: otherTenant } })
        .mockReturnValueOnce({ rule, usage: { ...usage, beneficiaryUserId: otherUser } })
        .mockReturnValueOnce({ rule, usage: { ...usage, periodKey: '2026-04' } })
        .mockReturnValueOnce({ rule })
        .mockReturnValue(fixture);
      const { simulation, store } = setup(undefined, resolve);
      const deliver = () => simulation.deliverPendingIssuance(key, asOf);
      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(deliver()).resolves.toStrictEqual({
          status: 'REFUSED',
          reason: 'RULE_UNAVAILABLE',
        });
        expect(store.checkpoint({ organizationId })).toStrictEqual({
          organizationId,
          awards: [],
          retained: [],
        });
      }
      await expect(deliver()).resolves.toStrictEqual(first);
      await expect(deliver()).resolves.toStrictEqual(replay);
    }));

  it('keeps the first committed decision when competing delivery previews finish later', () =>
    runWithContext(principal(), async () => {
      const outside = { rule: { ...rule, validFrom: revoked.revokedAt }, usage };
      const resolve = jest
        .fn()
        .mockReturnValueOnce(fixture)
        .mockReturnValueOnce(null)
        .mockReturnValueOnce(fixture)
        .mockReturnValueOnce(outside);
      const { store } = setup(undefined, resolve);
      const deliver = (id: string) =>
        store.deliverIssuance({ organizationId, issuanceId: id }, asOf);
      // The confirmed missing rule commits while the eligible preview awaits its snapshot.
      await expect(Promise.all([deliver(issuanceId), deliver(issuanceId)])).resolves.toStrictEqual([
        exhausted,
        exhausted,
      ]);
      // With two pending previews, the first commits an award before the exclusion returns.
      const next = nextIssuance.issuanceId;
      await expect(Promise.all([deliver(next), deliver(next)])).resolves.toStrictEqual([
        first,
        replay,
      ]);
      const saved = store.checkpoint({ organizationId });
      expect(saved?.excluded).toStrictEqual([issued]);
      expect(saved?.awards).toHaveLength(1);
    }));

  it('keeps both opening and accumulated cap exclusions when a new rule is available', () =>
    runWithContext(principal(), async () => {
      const resolve = jest
        .fn()
        .mockReturnValueOnce({ rule, usage: { ...usage, usedPoints: rule.periodCap } })
        .mockReturnValue(fixture);
      const { store } = setup(undefined, resolve);
      const capped = { ...key, issuanceId: 'test-capped' };
      const deliver = (issuanceId: string) =>
        store.deliverIssuance({ organizationId, issuanceId }, asOf);
      await expect(deliver(issuanceId)).resolves.toStrictEqual(exhausted);
      await expect(deliver(nextIssuance.issuanceId)).resolves.toStrictEqual(first);
      await expect(deliver('test-partial')).resolves.toStrictEqual(partial);
      await expect(deliver(capped.issuanceId)).resolves.toStrictEqual(exhausted);
      const tenant = { organizationId };
      const saved = store.checkpoint(tenant);
      expect(saved?.excluded).toStrictEqual([issued, { ...issued, ...capped }]);
      const replacement = { ruleId: 'test-replacement' };
      resolve.mockReturnValue({
        rule: { ...rule, ...replacement },
        usage: { ...usage, ...replacement },
      });
      const restored = IssuancePostingFixtureStore.restore(
        store.owner,
        tenant,
        saved,
        asOf,
        resolve,
      );
      if (!restored) throw new Error('restore failed');
      for (const input of [key, capped])
        await expect(restored.deliverIssuance(input, asOf)).resolves.toStrictEqual(exhausted);
      expect(restored.checkpoint(tenant)).toStrictEqual(saved);
      expect(resolve).toHaveBeenCalledTimes(4);
    }));

  it('retains the capped breakdown through restoration and replay under changed terms', () =>
    runWithContext(principal(), async () => {
      const terms = { rule: { ...rule }, usage: { ...usage, usedPoints: 70 } };
      const resolve = jest.fn(() => terms);
      const { store, readIssuance } = setup(undefined, resolve);
      await expect(store.deliverIssuance(key, asOf)).resolves.toStrictEqual(partial);
      const tenant = { organizationId };
      const saved = store.checkpoint(tenant);
      terms.rule.points = 90;
      terms.usage.usedPoints = 0;
      const restored = IssuancePostingFixtureStore.restore(
        store.owner,
        tenant,
        saved,
        asOf,
        resolve,
      );
      if (!restored) throw new Error('restore failed');
      const reader = {
        ...principal(),
        authType: 'USER' as const,
        roles: ['DRIVER'],
        platformUserId: true,
        userId: beneficiaryUserId,
      };
      const read = () => runWithContext(reader, () => restored.myBreakdown(issuanceId));
      const expected = {
        grantPoints: '50',
        capReductionPoints: '20',
        originalPoints: '30',
        compensationPoints: '0',
        remainingPoints: '30',
      };
      expect(read()).toStrictEqual(expected);
      await expect(restored.deliverIssuance(key, asOf)).resolves.toStrictEqual({
        status: 'REPLAY',
        frozenPoints: 30,
        addedPoints: 0,
      });
      expect(read()).toStrictEqual(expected);
      expect(
        runWithContext(reader, () => restored.historyPage(historyScope, { cappedOnly: true })),
      ).toStrictEqual({
        history: [{ issuanceId, originalPoints: 30, compensationPoints: 0, remainingPoints: 30 }],
        summary: { originalPoints: 30n, compensationPoints: 0n, remainingPoints: 30n },
      });
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(readIssuance).toHaveBeenCalledTimes(2);
      expect(restored.checkpoint(tenant)).toStrictEqual(saved);
    }));

  it('replays the capped award without terms but still requires terms for unseen issuances', () =>
    runWithContext(principal(), async () => {
      const resolve = jest
        .fn()
        .mockReturnValueOnce(fixture)
        .mockImplementation(() => {
          throw new Error('private fixture detail');
        });
      const { simulate, recreate, readIssuance, simulation } = setup(undefined, resolve);
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(first);
      const deliver = () => recreate().deliverIssuance(key, asOf);
      await expect(deliver()).resolves.toStrictEqual(partial);
      readIssuance.mockClear();
      await expect(deliver()).resolves.toStrictEqual({
        status: 'REPLAY',
        frozenPoints: 30,
        addedPoints: 0,
      });
      expect(readIssuance.mock.calls).toStrictEqual([[organizationId, issuanceId]]);
      expect(resolve).toHaveBeenCalledTimes(1);

      const unseen = { ...key, issuanceId: 'test-unseen' };
      await expect(recreate().deliverIssuance(unseen, asOf)).resolves.toStrictEqual(exhausted);
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(simulation.summary(historyScope)).toStrictEqual({
        originalPoints: 80n,
        compensationPoints: 0n,
        remainingPoints: 80n,
      });
    }));

  it('refuses changed evidence, foreign access and revoked awards even without terms', () =>
    runWithContext(principal(), async () => {
      const resolve = jest.fn().mockReturnValueOnce(fixture).mockReturnValue(null);
      const { recreate, readIssuance, simulation } = setup(undefined, resolve);
      const deliver = () => recreate().deliverIssuance(key, asOf);
      await expect(deliver()).resolves.toStrictEqual(first);
      await expect(runWithContext(principal(otherTenant), deliver)).resolves.toStrictEqual(refused);
      expect(readIssuance).toHaveBeenCalledTimes(1);
      for (const change of [
        { kind: 'RENEWAL' },
        { issuedAt: '2026-03-31T23:59:59.001Z' },
        { beneficiaryUserId: otherUser },
        { organizationId: otherTenant },
        { issuanceId: nextIssuance.issuanceId },
        { verified: false },
        { simulated: true },
      ]) {
        readIssuance.mockResolvedValueOnce({ ...issued, ...change });
        await expect(deliver()).resolves.toStrictEqual(refused);
      }
      expect(resolve).toHaveBeenCalledTimes(1);
      const foreign = { ...key, organizationId: otherTenant };
      readIssuance.mockResolvedValueOnce({ ...issued, ...foreign });
      await expect(
        runWithContext(principal(otherTenant), () => recreate().deliverIssuance(foreign, asOf)),
      ).resolves.toStrictEqual(exhausted);
      await expect(deliver()).resolves.toStrictEqual(replay);

      readIssuance.mockResolvedValueOnce(revoked);
      await expect(deliver()).resolves.toStrictEqual(refused);
      // A stale ISSUED response cannot resurrect the compensated award.
      await expect(deliver()).resolves.toStrictEqual(refused);
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(simulation.reversal(request)?.balance(request)).toStrictEqual({
        netPoints: 0,
        offsets: [{ issuanceId, ruleId: rule.ruleId, revokedAt: revoked.revokedAt, points: -50 }],
      });
    }));

  it.each(['NEW_SALE', 'RENEWAL'])('recovers %s once across handlers and shares the cap', (kind) =>
    runWithContext(principal(), async () => {
      const terms = { rule: { ...rule, kind }, usage };
      const resolve = jest.fn(() => terms);
      const { simulation, readIssuance, recreate, simulate } = setup(undefined, resolve);
      const receipt = { ...issued, kind };
      readIssuance
        .mockRejectedValueOnce(new Error('private owner detail'))
        .mockResolvedValue(receipt);
      const deliver = () => recreate().deliverIssuance(key, asOf);
      await expect(deliver()).resolves.toStrictEqual(unavailable);
      expect(simulation.history(historyScope)).toStrictEqual([]);
      expect(resolve).not.toHaveBeenCalled();

      const results = await Promise.all([deliver(), deliver()]);
      expect(results).toHaveLength(2);
      expect(results).toEqual(expect.arrayContaining([first, replay]));
      expect(resolve).toHaveBeenCalledWith(receipt);
      expect(readIssuance.mock.calls).toStrictEqual(Array(3).fill([organizationId, issuanceId]));
      await expect(simulate(request, terms)).resolves.toStrictEqual(replay);
      readIssuance.mockRejectedValueOnce(new Error('private replay detail'));
      await expect(deliver()).resolves.toStrictEqual(unavailable);
      await expect(deliver()).resolves.toStrictEqual(replay);
      expect(simulation.history(historyScope)).toHaveLength(1);
      expect(simulation.history({ ...historyScope, beneficiaryUserId: otherUser })).toStrictEqual(
        [],
      );
      readIssuance.mockResolvedValueOnce({ ...receipt, ...nextIssuance });
      await expect(simulate(nextIssuance, terms)).resolves.toStrictEqual(partial);
    }),
  );

  it.each(['NEW_SALE', 'RENEWAL'])(
    'recovers a missed %s revocation once on duplicate issuance deliveries without releasing capacity',
    (kind) =>
      runWithContext(principal(), async () => {
        const terms = { rule: { ...rule, kind }, usage };
        const resolve = jest.fn(() => terms);
        const { readIssuance, recreate, simulate, simulation } = setup(undefined, resolve);
        const deliver = () => recreate().deliverIssuance(key, asOf);
        readIssuance.mockResolvedValueOnce({ ...issued, ...nextIssuance, kind });
        await expect(simulate(nextIssuance, terms)).resolves.toStrictEqual(first);
        readIssuance.mockResolvedValueOnce({ ...issued, kind });
        await expect(deliver()).resolves.toStrictEqual(partial);

        readIssuance.mockClear().mockResolvedValue({ ...revoked, kind });
        // Both issuance attempts are refused. The existing grant is compensated once.
        await expect(Promise.all([deliver(), deliver()])).resolves.toStrictEqual([
          refused,
          refused,
        ]);
        expect(readIssuance.mock.calls).toStrictEqual(Array(2).fill([organizationId, issuanceId]));
        expect(resolve).toHaveBeenCalledTimes(1);
        expect(simulation.reversal(request)?.balance(request)).toStrictEqual({
          netPoints: 0,
          offsets: [{ issuanceId, ruleId: rule.ruleId, revokedAt: revoked.revokedAt, points: -30 }],
        });
        await expect(recreate().deliverRevocation(key, asOf)).resolves.toStrictEqual({
          status: 'REPLAY',
          addedPoints: 0,
        });
        readIssuance.mockResolvedValueOnce({ ...issued, kind });
        await expect(deliver()).resolves.toStrictEqual(refused);
        const third = { ...request, issuanceId: 'test-third' };
        readIssuance.mockResolvedValueOnce({ ...issued, ...third, kind });
        await expect(simulate(third, terms)).resolves.toStrictEqual(exhausted);
        expect(simulation.summary(historyScope)).toStrictEqual({
          originalPoints: 80n,
          compensationPoints: -30n,
          remainingPoints: 50n,
        });
      }),
  );

  it('offsets an award posted during the read only in the authenticated tenant', () =>
    runWithContext(principal(), async () => {
      const { simulation, readIssuance, simulate } = setup(undefined, () => fixture);
      const foreign = { ...request, organizationId: otherTenant };
      readIssuance.mockResolvedValueOnce({ ...issued, ...foreign });
      await expect(
        simulate(foreign, {
          rule: { ...rule, organizationId: otherTenant },
          usage: { ...usage, organizationId: otherTenant },
        }),
      ).resolves.toStrictEqual(first);
      let release!: (value: unknown) => void;
      readIssuance.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const pending = simulation.deliverIssuance(key, asOf);
      await expect(simulate()).resolves.toStrictEqual(first);
      release(revoked);
      await expect(pending).resolves.toStrictEqual(refused);
      expect(simulation.history(historyScope)).toStrictEqual([
        { issuanceId, originalPoints: 50, compensationPoints: -50, remainingPoints: 0 },
      ]);
      expect(simulation.reversal(request)?.balance(request)).toStrictEqual({
        netPoints: 0,
        offsets: [{ issuanceId, ruleId: rule.ruleId, revokedAt: revoked.revokedAt, points: -50 }],
      });
      expect(
        runWithContext(principal(otherTenant), () =>
          simulation.reversal(foreign)?.balance(foreign),
        ),
      ).toStrictEqual({ netPoints: 50, offsets: [] });
    }));

  it('leaves the posted grant intact on outage or conflicting revocation evidence', () =>
    runWithContext(principal(), async () => {
      const resolve = jest.fn(() => fixture);
      const { simulation, readIssuance } = setup(undefined, resolve);
      const deliver = () => simulation.deliverIssuance(key, asOf);
      await expect(deliver()).resolves.toStrictEqual(first);
      readIssuance.mockRejectedValueOnce(new Error('private owner failure'));
      await expect(deliver()).resolves.toStrictEqual(unavailable);
      for (const change of [
        { beneficiaryUserId: otherUser },
        { organizationId: otherTenant },
        { issuanceId: nextIssuance.issuanceId },
        { kind: 'RENEWAL' },
        { issuedAt: revoked.revokedAt },
        { verified: false },
        { simulated: true },
        { revokedAt: '2026-04-03T00:00:00Z' },
      ]) {
        readIssuance.mockResolvedValueOnce({ ...revoked, ...change });
        await expect(deliver()).resolves.toStrictEqual(refused);
      }
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(simulation.reversal(request)?.balance(request)).toStrictEqual({
        netPoints: 50,
        offsets: [],
      });
      expect(simulation.history({ organizationId, beneficiaryUserId: otherUser })).toStrictEqual(
        [],
      );
      await expect(deliver()).resolves.toStrictEqual(replay);
    }));

  it('retains a revoked-first receipt even against a delayed active read and a manual retry', () =>
    runWithContext(principal(), async () => {
      const resolve = jest.fn(() => fixture);
      const { simulation, readIssuance, recreate, simulate } = setup(undefined, resolve);
      let release!: (value: unknown) => void;
      readIssuance.mockReturnValueOnce(
        new Promise((done) => {
          release = done;
        }),
      );
      const pending = simulation.deliverIssuance(key, asOf);
      readIssuance.mockResolvedValueOnce(revoked);
      await expect(recreate().deliverIssuance(key, asOf)).resolves.toStrictEqual(refused);
      readIssuance.mockResolvedValueOnce(revoked);
      await expect(recreate().deliverIssuance(key, asOf)).resolves.toStrictEqual(refused);
      expect(resolve).not.toHaveBeenCalled();
      release(issued);
      await expect(pending).resolves.toStrictEqual(refused);
      await expect(simulate()).resolves.toStrictEqual(refused);
      expect(simulation.history(historyScope)).toStrictEqual([]);
      expect(simulation.reversal(request)).toBeNull();
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(first);
    }));

  it('rejects simulated, unverified, foreign or malformed owner records before fixture selection', () =>
    runWithContext(principal(), async () => {
      const resolve = jest.fn(() => fixture);
      const { simulation, readIssuance } = setup(undefined, resolve);
      for (const change of [
        { simulated: true },
        { verified: false },
        { organizationId: otherTenant },
        { issuanceId: nextIssuance.issuanceId },
        { issuedAt: '2026-04-03T00:00:00Z' },
        { points: 999 },
        { beneficiaryUserId: null },
        { ...revoked, simulated: true },
      ]) {
        readIssuance.mockResolvedValueOnce({ ...issued, ...change });
        await expect(simulation.deliverIssuance(key, asOf)).resolves.toStrictEqual(refused);
      }
      expect(resolve).not.toHaveBeenCalled();
      expect(simulation.history(historyScope)).toStrictEqual([]);
      await expect(simulation.deliverIssuance(key, asOf)).resolves.toStrictEqual(first);
    }));

  it('requires explicit fixtures, both modules and a tenant-bound SYSTEM key before reading', async () => {
    const resolve = jest.fn(() => fixture);
    const { simulation, readIssuance } = setup(undefined, resolve);
    const deliver = () => simulation.deliverIssuance(key, asOf);
    await expect(deliver()).resolves.toStrictEqual(refused);
    for (const actor of [
      principal(otherTenant),
      { ...principal(), roles: [] },
      { ...principal(), callerService: 'insurance-service' },
      { ...principal(), authType: 'USER' as const, userId: beneficiaryUserId },
    ])
      await expect(runWithContext(actor, deliver)).resolves.toStrictEqual(refused);
    await runWithContext(principal(), async () => {
      for (const extra of [{ beneficiaryUserId }, { points: 50 }, fixture, { issuanceId: '' }])
        await expect(simulation.deliverIssuance({ ...key, ...extra }, asOf)).resolves.toStrictEqual(
          refused,
        );
      await expect(simulation.deliverIssuance(key, new Date(NaN))).resolves.toStrictEqual(refused);
      for (const off of [setup(), setup(['rewards'], resolve), setup(['insurance'], resolve)]) {
        await expect(off.simulation.deliverIssuance(key, asOf)).resolves.toStrictEqual(disabled);
        expect(off.readIssuance).not.toHaveBeenCalled();
      }
    });
    expect(readIssuance).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('refuses missing, mismatched and failing local fixtures without consuming capacity', () =>
    runWithContext(principal(), async () => {
      const { simulation } = setup(
        undefined,
        jest
          .fn()
          .mockReturnValueOnce(null)
          .mockReturnValueOnce({ rule, usage: { ...usage, beneficiaryUserId: otherUser } })
          .mockReturnValueOnce({ rule: { ...rule, organizationId: otherTenant }, usage })
          .mockImplementationOnce(() => {
            throw new Error('private fixture detail');
          })
          .mockReturnValue(fixture),
      );
      for (let attempt = 0; attempt < 4; attempt++)
        await expect(simulation.deliverIssuance(key, asOf)).resolves.toStrictEqual(exhausted);
      expect(simulation.history(historyScope)).toStrictEqual([]);
      await expect(simulation.deliverIssuance(key, asOf)).resolves.toStrictEqual(first);
    }));
});

describe('SYSTEM issuance revocation delivery', () => {
  const key = { organizationId, issuanceId };
  const retained = { status: 'RETAINED', addedPoints: 0 };
  const duplicate = { status: 'REPLAY', addedPoints: 0 };
  const unavailable = { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' };
  const reader = {
    ...principal(),
    authType: 'USER' as const,
    roles: ['DRIVER'],
    userId: beneficiaryUserId,
    platformUserId: true,
  };

  it('retains a cancellation without fabricating a receipt when award delivery is disabled', () =>
    runWithContext(principal(), async () => {
      const { simulation, readIssuance } = setup();
      await expect(simulation.deliverIssuance(key, asOf)).resolves.toStrictEqual({
        status: 'REFUSED',
        reason: 'DISABLED',
      });
      expect(readIssuance).not.toHaveBeenCalled();
      readIssuance.mockResolvedValue(revoked);
      await expect(simulation.deliverRevocation(key, asOf)).resolves.toStrictEqual(retained);
      await expect(simulation.deliverRevocation(key, asOf)).resolves.toStrictEqual(duplicate);
      expect(simulation.history(historyScope)).toStrictEqual([]);
      expect(runWithContext(reader, () => simulation.myCompensationReceipt(issuanceId))).toBeNull();
    }));

  it('dispatches one offset after an owner outage and rejects late issuance signals', () =>
    runWithContext(principal(), async () => {
      const resolve = jest.fn(() => fixture);
      const { simulation, readIssuance } = setup(undefined, resolve);
      const dispatcher = new LocalIssuanceDispatcher(simulation, {
        NODE_ENV: 'test',
        RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['insurance', 'rewards'] },
      });
      const dispatch = (status: 'ISSUED' | 'REVOKED') =>
        dispatcher.dispatch({ ...key, status }, asOf);
      const balance = () => simulation.reversal(request)?.balance(request);
      const read = () => runWithContext(reader, () => simulation.myCompensationReceipt(issuanceId));

      await expect(dispatch('ISSUED')).resolves.toStrictEqual(first);
      readIssuance.mockRejectedValueOnce(new Error('private owner outage'));
      await expect(dispatch('REVOKED')).resolves.toStrictEqual(unavailable);
      expect(balance()).toStrictEqual({ netPoints: 50, offsets: [] });
      expect(read()).toBeNull();

      readIssuance.mockResolvedValue(revoked);
      await expect(dispatch('REVOKED')).resolves.toStrictEqual({
        status: 'SIMULATED',
        addedPoints: -50,
      });
      const receipt = read();
      expect(receipt).toMatchObject({ status: 'COMPENSATED', compensationPoints: '-50' });
      await expect(dispatch('REVOKED')).resolves.toStrictEqual(duplicate);
      const compensated = {
        netPoints: 0,
        offsets: [{ issuanceId, ruleId: rule.ruleId, revokedAt: revoked.revokedAt, points: -50 }],
      };
      expect(balance()).toStrictEqual(compensated);

      await expect(dispatch('ISSUED')).resolves.toStrictEqual(refused);
      // Even a stale owner snapshot cannot revive the compensated award.
      readIssuance.mockResolvedValueOnce(issued);
      await expect(dispatch('ISSUED')).resolves.toStrictEqual(refused);
      expect(read()).toStrictEqual(receipt);
      expect(balance()).toStrictEqual(compensated);
      expect(simulation.history(historyScope)).toStrictEqual([
        { issuanceId, originalPoints: 50, compensationPoints: -50, remainingPoints: 0 },
      ]);
      expect(readIssuance.mock.calls).toStrictEqual(Array(6).fill([organizationId, issuanceId]));
      expect(resolve).toHaveBeenCalledTimes(1);
    }));

  it('retains a revocation ahead of an in-flight posting only in its own tenant', () =>
    runWithContext(principal(), async () => {
      const { simulate, recreate, readIssuance } = setup();
      let release!: (value: unknown) => void;
      readIssuance.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const pending = simulate();
      const deliver = () => recreate().deliverRevocation(key, asOf);
      readIssuance.mockResolvedValueOnce(revoked).mockResolvedValueOnce(revoked);
      await expect(deliver()).resolves.toStrictEqual(retained);
      await expect(deliver()).resolves.toStrictEqual(duplicate);
      release(issued);
      await expect(pending).resolves.toStrictEqual(refused);
      readIssuance.mockResolvedValueOnce({ ...revoked, beneficiaryUserId: otherUser });
      await expect(deliver()).resolves.toStrictEqual(refused);
      await expect(simulate()).resolves.toStrictEqual(refused);
      expect(recreate().history(historyScope)).toStrictEqual([]);
      expect(recreate().reversal(request)).toBeNull();
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(first);
      await expect(simulate({ ...request, issuanceId: 'test-third' })).resolves.toStrictEqual(
        partial,
      );
      readIssuance.mockResolvedValueOnce({ ...issued, organizationId: otherTenant });
      await expect(
        simulate(
          { ...request, organizationId: otherTenant },
          {
            rule: { ...rule, organizationId: otherTenant },
            usage: { ...usage, organizationId: otherTenant },
          },
        ),
      ).resolves.toStrictEqual(first);
    }));

  it('offsets a capped award posted during the lookup once across all delivery paths', () =>
    runWithContext(principal(), async () => {
      const { simulate, recreate, readIssuance } = setup();
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(first);
      let release!: (value: unknown) => void;
      readIssuance.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const deliver = () => recreate().deliverRevocation(key, asOf);
      const pending = deliver();
      await expect(simulate()).resolves.toStrictEqual(partial);
      release(revoked);
      await expect(pending).resolves.toStrictEqual({ status: 'SIMULATED', addedPoints: -30 });
      expect(readIssuance).toHaveBeenCalledTimes(3);
      readIssuance.mockResolvedValueOnce(revoked).mockResolvedValueOnce(revoked);
      await expect(
        Promise.all([deliver(), recreate().reversal(request)!.simulate(revoke, asOf)]),
      ).resolves.toStrictEqual([duplicate, duplicate]);
      readIssuance.mockResolvedValueOnce({ ...revoked, revokedAt: asOf.toISOString() });
      await expect(deliver()).resolves.toStrictEqual(refused);
      expect(recreate().reversal(request)?.balance(request)).toStrictEqual({
        netPoints: 0,
        offsets: [{ issuanceId, ruleId: rule.ruleId, revokedAt: revoked.revokedAt, points: -30 }],
      });
      await expect(simulate()).resolves.toStrictEqual(refused);
      await expect(simulate({ ...request, issuanceId: 'test-third' })).resolves.toStrictEqual(
        exhausted,
      );
    }));

  it('rechecks the owner even on replay and never leaks outage details or trusts reassignment', () =>
    runWithContext(principal(), async () => {
      const { simulate, recreate, readIssuance } = setup();
      const deliver = () => recreate().deliverRevocation(key, asOf);
      const outage = () => readIssuance.mockRejectedValueOnce(new Error('private owner failure'));
      const read = () => runWithContext(reader, () => recreate().myCompensationReceipt(issuanceId));
      outage();
      await expect(deliver()).resolves.toStrictEqual(unavailable);
      await expect(simulate()).resolves.toStrictEqual(first);
      outage();
      await expect(deliver()).resolves.toStrictEqual(unavailable);
      for (const change of [
        { beneficiaryUserId: otherUser },
        { kind: 'RENEWAL' },
        { issuedAt: revoked.revokedAt },
      ]) {
        readIssuance.mockResolvedValueOnce({ ...revoked, ...change });
        await expect(deliver()).resolves.toStrictEqual(refused);
        expect(read()).toBeNull();
      }
      expect(recreate().summary(historyScope)?.remainingPoints).toBe(50n);
      readIssuance.mockResolvedValue(revoked);
      await expect(Promise.all([deliver(), deliver()])).resolves.toStrictEqual([
        { status: 'SIMULATED', addedPoints: -50 },
        duplicate,
      ]);
      const receipt = read();
      expect(receipt).toMatchObject({ originalPoints: '50', remainingPoints: '0' });
      outage();
      await expect(deliver()).resolves.toStrictEqual(unavailable);
      readIssuance.mockResolvedValueOnce({ ...revoked, revokedAt: '2026-04-01T00:01:00Z' });
      await expect(deliver()).resolves.toStrictEqual(refused);
      expect(read()).toStrictEqual(receipt);
      expect(recreate().summary(historyScope)?.remainingPoints).toBe(0n);
    }));

  it('binds the reference to the confirmed instant and rejects a substituted grant', () =>
    runWithContext(principal(), async () => {
      const reference = async (revokedAt: string): Promise<string> => {
        const { store, simulate, readIssuance } = setup();
        await expect(simulate()).resolves.toStrictEqual(first);
        readIssuance.mockResolvedValueOnce({ ...revoked, revokedAt });
        await expect(store.deliverRevocation(key, asOf)).resolves.toStrictEqual({
          status: 'SIMULATED',
          addedPoints: -50,
        });
        const read = () => runWithContext(reader, () => store.myCompensationReceipt(issuanceId));
        const receipt = read();
        if (!receipt) throw new Error('Expected a compensated fixture');
        const awards = store['awardsByOrganization'].get(organizationId)!;
        const award = awards.get(issuanceId)!;
        awards.set(issuanceId, { ...award, grant: { ...award.grant, ruleId: 'other-rule' } });
        expect(read).toThrow();
        return receipt.receiptRef;
      };
      const original = await reference(revoked.revokedAt);
      await expect(reference('2026-04-01T00:00:00.000Z')).resolves.toBe(original);
      await expect(reference('2026-04-01T00:00:01Z')).resolves.not.toBe(original);
    }));

  it('rejects invalid owner evidence without suppressing a later award', () =>
    runWithContext(principal(), async () => {
      const { simulate, simulation, readIssuance } = setup();
      for (const evidence of [
        issued,
        ...[
          { organizationId: otherTenant },
          { issuanceId: nextIssuance.issuanceId },
          { beneficiaryUserId: '' },
          { verified: false },
          { simulated: true },
          { revokedAt: null },
          { revokedAt: '2026-03-31T23:59:58Z' },
          { revokedAt: '2026-04-03T00:00:00Z' },
          { points: 999 },
        ].map((change) => ({ ...revoked, ...change })),
      ]) {
        readIssuance.mockResolvedValueOnce(evidence);
        await expect(simulation.deliverRevocation(key, asOf)).resolves.toStrictEqual(refused);
      }
      await expect(simulate()).resolves.toStrictEqual(first);
    }));

  it('denies foreign, non-SYSTEM, disabled and self-attested deliveries before lookup', async () => {
    const modules = ['insurance', 'rewards'];
    const { simulate, simulation, readIssuance } = setup(modules);
    const deliver = () => simulation.deliverRevocation(key, asOf);
    await expect(deliver()).resolves.toStrictEqual(refused);
    for (const actor of [
      principal(otherTenant),
      { ...principal(), roles: [] },
      { ...principal(), authType: 'USER' as const, userId: beneficiaryUserId },
      { ...principal(), callerService: 'insurance-service' },
    ])
      await expect(runWithContext(actor, deliver)).resolves.toStrictEqual(refused);
    await runWithContext(principal(), async () => {
      for (const input of [request, revoked, { ...key, issuanceId: '' }, { ...key, points: 1 }])
        await expect(simulation.deliverRevocation(input, asOf)).resolves.toStrictEqual(refused);
      await expect(simulation.deliverRevocation(key, new Date(NaN))).resolves.toStrictEqual(
        refused,
      );
      for (const module of ['insurance', 'rewards']) {
        modules.splice(0, modules.length, module);
        await expect(deliver()).resolves.toStrictEqual(refused);
      }
      expect(readIssuance).not.toHaveBeenCalled();
      modules.push('insurance');
      for (const posted of [false, true]) {
        if (posted) await expect(simulate()).resolves.toStrictEqual(first);
        readIssuance.mockResolvedValueOnce(revoked);
        const pending = deliver();
        modules.pop();
        await expect(pending).resolves.toStrictEqual(refused);
        modules.push('insurance');
      }
      expect(simulation.summary(historyScope)?.remainingPoints).toBe(50n);
    });
  });
});

describe('tenant issuance reconciliation', () => {
  const page = { organizationId, limit: 2 };
  const sibling = { ...request, issuanceId: 'test-sibling', beneficiaryUserId: otherUser };
  const last = { ...sibling, issuanceId: 'test-last' };
  const foreign = { ...request, organizationId: otherTenant };
  const foreignFixture = {
    rule: { ...rule, organizationId: otherTenant },
    usage: { ...usage, organizationId: otherTenant },
  };

  it.each(['reconcile', 'reconcileTenant'] as const)(
    '%s pins a short final page across an owner outage and a later issuance',
    (method) =>
      runWithContext(principal(), async () => {
        const { simulate, simulation, readIssuance, recreate } = setup();
        const terms = { rule: { ...rule, periodCap: 200 }, usage };
        readIssuance.mockResolvedValueOnce({ ...issued, ...foreign });
        await expect(simulate(foreign, foreignFixture)).resolves.toStrictEqual(first);
        readIssuance.mockResolvedValueOnce({ ...issued, ...sibling });
        await expect(
          simulate(sibling, { ...terms, usage: { ...usage, beneficiaryUserId: otherUser } }),
        ).resolves.toStrictEqual(first);
        await expect(simulate(nextIssuance, terms)).resolves.toStrictEqual(first);
        await expect(simulate(request, terms)).resolves.toStrictEqual(first);

        const scope = method === 'reconcile' ? historyScope : { organizationId };
        const cursor = nextIssuance.issuanceId;
        readIssuance.mockClear().mockRejectedValueOnce(new Error('private owner failure'));
        const failed = await simulation[method]({ ...scope, cursor, limit: 3 }, asOf);
        expect(failed).toStrictEqual({
          items: [{ issuanceId, status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' }],
          retryPage: { cursor, limit: 1 },
        });
        expect(readIssuance.mock.calls).toStrictEqual([[organizationId, issuanceId]]);
        expect(simulation.reversal(request)?.balance(request)?.offsets).toEqual([]);

        const later = { ...request, issuanceId: 'test-later' };
        await expect(simulate(later, terms)).resolves.toStrictEqual(first);
        readIssuance.mockClear().mockResolvedValue(revoked);
        const retry = () => recreate()[method]({ ...scope, ...failed?.retryPage }, asOf);
        await expect(runWithContext(principal(otherTenant), retry)).resolves.toBeNull();
        await expect(
          simulation.reconcile(
            { ...historyScope, beneficiaryUserId: otherUser, ...failed?.retryPage },
            asOf,
          ),
        ).resolves.toBeNull();
        expect(readIssuance).not.toHaveBeenCalled();
        await expect(retry()).resolves.toStrictEqual({
          items: [{ issuanceId, status: 'SIMULATED', addedPoints: -50 }],
          nextCursor: issuanceId,
        });
        await expect(retry()).resolves.toStrictEqual({
          items: [{ issuanceId, status: 'REPLAY', addedPoints: 0 }],
          nextCursor: issuanceId,
        });
        expect(readIssuance.mock.calls).toStrictEqual([
          [organizationId, issuanceId],
          [organizationId, issuanceId],
        ]);
        expect(simulation.reversal(request)?.balance(request)).toStrictEqual({
          netPoints: 0,
          offsets: [{ issuanceId, ruleId: rule.ruleId, revokedAt: revoked.revokedAt, points: -50 }],
        });
        for (const award of [sibling, later]) {
          expect(simulation.reversal(award)?.balance(award)).toStrictEqual({
            netPoints: 50,
            offsets: [],
          });
        }
        runWithContext(principal(otherTenant), () => {
          expect(simulation.reversal(foreign)?.balance(foreign)).toStrictEqual({
            netPoints: 50,
            offsets: [],
          });
        });
      }),
  );

  it('pages in tenant posting order and retries failed reads against the stored beneficiaries', () =>
    runWithContext(principal(), async () => {
      const { simulate, simulation, readIssuance, recreate } = setup();
      const otherFixture = { rule, usage: { ...usage, beneficiaryUserId: otherUser } };
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(first);
      readIssuance.mockResolvedValueOnce({ ...issued, ...sibling });
      await expect(simulate(sibling, otherFixture)).resolves.toStrictEqual(first);
      readIssuance.mockResolvedValueOnce({ ...issued, ...foreign });
      await expect(simulate(foreign, foreignFixture)).resolves.toStrictEqual(first);
      await expect(simulate()).resolves.toStrictEqual(partial);
      readIssuance.mockResolvedValueOnce({ ...issued, ...last });
      await expect(simulate(last, otherFixture)).resolves.toStrictEqual(partial);
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(replay);

      readIssuance
        .mockClear()
        .mockResolvedValueOnce({ ...issued, ...nextIssuance })
        .mockResolvedValueOnce({ ...revoked, ...sibling })
        .mockRejectedValueOnce(new Error('private owner failure'))
        .mockResolvedValueOnce({ ...revoked, issuanceId: last.issuanceId });
      const active = { issuanceId: nextIssuance.issuanceId, status: 'ACTIVE', addedPoints: 0 };
      const firstPage = await simulation.reconcileTenant(page, asOf);
      expect(firstPage).toStrictEqual({
        items: [active, { issuanceId: sibling.issuanceId, status: 'SIMULATED', addedPoints: -50 }],
        nextCursor: sibling.issuanceId,
      });
      expect(readIssuance.mock.calls).toStrictEqual([
        [organizationId, nextIssuance.issuanceId],
        [organizationId, sibling.issuanceId],
      ]);
      const secondPage = { ...page, cursor: firstPage?.nextCursor };
      await expect(recreate().reconcileTenant(secondPage, asOf)).resolves.toStrictEqual({
        items: [
          { issuanceId, status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' },
          { issuanceId: last.issuanceId, ...refused },
        ],
        retryPage: { cursor: sibling.issuanceId, limit: 2 },
      });
      expect(simulation.summary(historyScope)?.remainingPoints).toBe(80n);
      const otherScope = { organizationId, beneficiaryUserId: otherUser };
      expect(simulation.summary(otherScope)?.remainingPoints).toBe(30n);
      const activeAward = {
        issuanceId: nextIssuance.issuanceId,
        originalPoints: 50,
        compensationPoints: 0,
        remainingPoints: 50,
      };
      const revokedAward = {
        issuanceId: sibling.issuanceId,
        originalPoints: 50,
        compensationPoints: -50,
        remainingPoints: 0,
      };
      const expectPersonalHistories = (cappedAward: {
        compensationPoints: number;
        remainingPoints: number;
      }): void => {
        for (const [scope, denied, fullAward, cappedId] of [
          [historyScope, otherScope, activeAward, issuanceId],
          [otherScope, historyScope, revokedAward, last.issuanceId],
        ] as const) {
          const reader = {
            ...principal(),
            authType: 'USER' as const,
            roles: ['DRIVER'],
            userId: scope.beneficiaryUserId,
            platformUserId: true,
          };
          runWithContext(reader, () => {
            expect(recreate().history(scope)).toStrictEqual([
              fullAward,
              { issuanceId: cappedId, originalPoints: 30, ...cappedAward },
            ]);
            expect(recreate().history(denied)).toBeNull();
          });
        }
      };
      expectPersonalHistories({ compensationPoints: 0, remainingPoints: 30 });

      const duplicate = { status: 'REPLAY', addedPoints: 0 };
      readIssuance
        .mockResolvedValueOnce({ ...issued, ...nextIssuance })
        .mockResolvedValueOnce({ ...revoked, ...sibling })
        .mockResolvedValueOnce(revoked)
        .mockResolvedValueOnce({ ...revoked, ...last });
      await expect(recreate().reconcileTenant(page, asOf)).resolves.toStrictEqual({
        items: [active, { issuanceId: sibling.issuanceId, ...duplicate }],
        nextCursor: sibling.issuanceId,
      });
      const capped = { status: 'SIMULATED', addedPoints: -30 };
      await expect(simulation.reconcileTenant(secondPage, asOf)).resolves.toStrictEqual({
        items: [
          { issuanceId, ...capped },
          { issuanceId: last.issuanceId, ...capped },
        ],
      });
      readIssuance.mockResolvedValueOnce(revoked).mockResolvedValueOnce({ ...revoked, ...last });
      await expect(recreate().reconcileTenant(secondPage, asOf)).resolves.toStrictEqual({
        items: [
          { issuanceId, ...duplicate },
          { issuanceId: last.issuanceId, ...duplicate },
        ],
      });
      expect(simulation.summary(historyScope)?.remainingPoints).toBe(50n);
      expect(simulation.summary(otherScope)?.remainingPoints).toBe(0n);
      expectPersonalHistories({ compensationPoints: -30, remainingPoints: 0 });
      for (const award of [request, last]) {
        expect(recreate().reversal(award)?.balance(award)?.offsets).toStrictEqual([
          {
            issuanceId: award.issuanceId,
            ruleId: rule.ruleId,
            revokedAt: revoked.revokedAt,
            points: -30,
          },
        ]);
      }
      expect(readIssuance).toHaveBeenCalledTimes(10);
      runWithContext(principal(otherTenant), () => {
        expect(simulation.reversal(foreign)?.balance(foreign)).toStrictEqual({
          netPoints: 50,
          offsets: [],
        });
      });
    }));

  it('pins the tenant cutoff across owner reads and offsets a future revocation once on retry', () =>
    runWithContext(principal(), async () => {
      const { simulate, simulation, readIssuance, recreate } = setup();
      await expect(simulate()).resolves.toStrictEqual(first);
      readIssuance.mockResolvedValueOnce({ ...issued, ...sibling });
      await expect(
        simulate(sibling, { rule, usage: { ...usage, beneficiaryUserId: otherUser } }),
      ).resolves.toStrictEqual(first);

      const cutoff = new Date(asOf);
      const future = { ...revoked, ...sibling, revokedAt: '2026-04-03T00:00:00Z' };
      let release!: (value: unknown) => void;
      readIssuance
        .mockClear()
        .mockReturnValueOnce(
          new Promise((resolve) => {
            release = resolve;
          }),
        )
        .mockImplementation(async (_, id) => (id === issuanceId ? revoked : future));
      const pending = simulation.reconcileTenant(page, cutoff);
      expect(readIssuance.mock.calls).toStrictEqual([[organizationId, issuanceId]]);
      cutoff.setTime(Date.parse(future.revokedAt));
      release(revoked);

      const offset = { status: 'SIMULATED', addedPoints: -50 };
      const duplicate = { status: 'REPLAY', addedPoints: 0 };
      await expect(pending).resolves.toStrictEqual({
        items: [
          { issuanceId, ...offset },
          { issuanceId: sibling.issuanceId, ...refused },
        ],
      });
      expect(simulation.reversal(sibling)?.balance(sibling)).toStrictEqual({
        netPoints: 50,
        offsets: [],
      });

      const retry = () => recreate().reconcileTenant(page, cutoff);
      await expect(retry()).resolves.toStrictEqual({
        items: [
          { issuanceId, ...duplicate },
          { issuanceId: sibling.issuanceId, ...offset },
        ],
      });
      await expect(retry()).resolves.toStrictEqual({
        items: [
          { issuanceId, ...duplicate },
          { issuanceId: sibling.issuanceId, ...duplicate },
        ],
      });
      const reads = [
        [organizationId, issuanceId],
        [organizationId, sibling.issuanceId],
      ];
      expect(readIssuance.mock.calls).toStrictEqual([...reads, ...reads, ...reads]);
      for (const [award, revokedAt] of [
        [request, revoked.revokedAt],
        [sibling, future.revokedAt],
      ] as const) {
        expect(simulation.reversal(award)?.balance(award)).toStrictEqual({
          netPoints: 0,
          offsets: [{ issuanceId: award.issuanceId, ruleId: rule.ruleId, revokedAt, points: -50 }],
        });
      }
    }));

  it('snapshots the page before a concurrent posting and shares the beneficiary offset', () =>
    runWithContext(principal(), async () => {
      const { simulate, simulation, readIssuance, recreate } = setup();
      await expect(simulate()).resolves.toStrictEqual(first);
      let release!: (value: unknown) => void;
      readIssuance.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const pending = simulation.reconcileTenant(page, asOf);
      readIssuance.mockResolvedValueOnce({ ...issued, ...sibling });
      await expect(
        simulate(sibling, { rule, usage: { ...usage, beneficiaryUserId: otherUser } }),
      ).resolves.toStrictEqual(first);
      readIssuance.mockResolvedValueOnce(revoked);
      await expect(recreate().reconcile(historyScope, asOf)).resolves.toStrictEqual({
        items: [{ issuanceId, status: 'SIMULATED', addedPoints: -50 }],
      });
      release(revoked);
      await expect(pending).resolves.toStrictEqual({
        items: [{ issuanceId, status: 'REPLAY', addedPoints: 0 }],
      });
      expect(simulation.reversal(request)?.balance(request)?.offsets).toHaveLength(1);
    }));

  it('requires an explicit authorized tenant page and a local cursor before owner access', async () => {
    const modules = ['insurance', 'rewards'];
    const { simulation, simulate, readIssuance } = setup(modules);
    readIssuance.mockResolvedValueOnce({ ...issued, ...foreign });
    await expect(simulate(foreign, foreignFixture)).resolves.toStrictEqual(first);
    const sweep = () => simulation.reconcileTenant(page, asOf);
    await expect(runWithContext(principal(), sweep)).resolves.toStrictEqual({ items: [] });
    await expect(simulate(nextIssuance)).resolves.toStrictEqual(first);
    readIssuance.mockClear();
    await expect(sweep()).resolves.toBeNull();
    for (const actor of [
      principal(otherTenant),
      { ...principal(), roles: [] },
      { ...principal(), authType: 'USER' as const, userId: beneficiaryUserId },
      { ...principal(), callerService: 'insurance-service' },
    ])
      await expect(runWithContext(actor, sweep)).resolves.toBeNull();
    await runWithContext(principal(), async () => {
      await expect(simulation.reconcile(page, asOf)).resolves.toBeNull();
      for (const extra of [
        { beneficiaryUserId },
        { cursor: foreign.issuanceId },
        { limit: 0 },
        { limit: 101 },
        { limit: 1.5 },
      ])
        await expect(simulation.reconcileTenant({ ...page, ...extra }, asOf)).resolves.toBeNull();
      await expect(simulation.reconcileTenant(page, new Date(NaN))).resolves.toBeNull();
      modules.pop();
      await expect(sweep()).resolves.toBeNull();
    });
    expect(readIssuance).not.toHaveBeenCalled();
  });
});

describe('beneficiary issuance reconciliation', () => {
  const active = { status: 'ACTIVE', addedPoints: 0 };
  const unchanged = { issuanceId: nextIssuance.issuanceId, ...active };
  const offset = { issuanceId, status: 'SIMULATED', addedPoints: -30 };
  const duplicate = { issuanceId, status: 'REPLAY', addedPoints: 0 };

  it('retries a mixed page without duplicating the frozen offset or touching another tenant', () =>
    runWithContext(principal(), async () => {
      const { simulate, simulation, readIssuance, recreate } = setup();
      const foreign = { ...request, organizationId: otherTenant };
      readIssuance.mockResolvedValueOnce({ ...issued, ...foreign });
      await expect(
        simulate(foreign, {
          rule: { ...rule, organizationId: otherTenant },
          usage: { ...usage, organizationId: otherTenant },
        }),
      ).resolves.toStrictEqual(first);
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(first);
      await expect(simulate()).resolves.toStrictEqual(partial);
      const mismatch = 'test-mismatch';
      const unavailable = 'test-unavailable';
      const beyond = 'test-next-page';
      const otherRule = { ...rule, ruleId: 'test-other-rule', periodCap: 200 };
      for (const id of [mismatch, unavailable, beyond]) {
        await expect(
          simulate(
            { ...request, issuanceId: id },
            {
              rule: otherRule,
              usage: { ...usage, ruleId: otherRule.ruleId },
            },
          ),
        ).resolves.toStrictEqual(first);
      }

      const page = { ...historyScope, limit: 4 };
      const before = simulation.history(historyScope)!;
      const reads = [nextIssuance.issuanceId, issuanceId, mismatch, unavailable].map((id) => [
        organizationId,
        id,
      ]);
      readIssuance
        .mockClear()
        .mockResolvedValueOnce({ ...issued, ...nextIssuance })
        .mockResolvedValueOnce(revoked)
        .mockResolvedValueOnce({ ...issued, issuanceId: mismatch, kind: 'RENEWAL' })
        .mockRejectedValueOnce(new Error('private owner failure'));
      await expect(simulation.reconcile(page, asOf)).resolves.toStrictEqual({
        items: [
          unchanged,
          offset,
          { issuanceId: mismatch, ...refused },
          { issuanceId: unavailable, status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' },
        ],
        nextCursor: unavailable,
        retryPage: { limit: 4 },
      });
      expect(readIssuance.mock.calls).toStrictEqual(reads);
      const after = [
        before[0],
        { issuanceId, originalPoints: 30, compensationPoints: -30, remainingPoints: 0 },
        ...before.slice(2),
      ];
      expect(simulation.history(historyScope)).toStrictEqual(after);

      readIssuance
        .mockClear()
        .mockResolvedValueOnce({ ...issued, ...nextIssuance })
        .mockResolvedValueOnce(revoked);
      const retry = recreate();
      await expect(retry.reconcile(page, asOf)).resolves.toStrictEqual({
        items: [
          unchanged,
          duplicate,
          { issuanceId: mismatch, ...active },
          { issuanceId: unavailable, ...active },
        ],
        nextCursor: unavailable,
      });
      expect(retry.history(historyScope)).toStrictEqual(after);
      expect(retry.reversal(request)?.balance(request)).toStrictEqual({
        netPoints: 0,
        offsets: [{ issuanceId, ruleId: rule.ruleId, revokedAt: revoked.revokedAt, points: -30 }],
      });
      await runWithContext(principal(otherTenant), async () => {
        await expect(retry.reconcile(page, asOf)).resolves.toBeNull();
        expect(retry.reversal(foreign)?.balance(foreign)).toStrictEqual({
          netPoints: 50,
          offsets: [],
        });
      });
      expect(readIssuance.mock.calls).toStrictEqual(reads);
    }));

  it('offsets only the capped revoked award and keeps the full period consumed', () =>
    runWithContext(principal(), async () => {
      const { simulate, simulation, readIssuance, recreate } = setup();
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(first);
      await expect(simulate()).resolves.toStrictEqual(partial);
      const before = simulation.history(historyScope)!;
      readIssuance
        .mockClear()
        .mockImplementation(async (_tenant, id) =>
          id === issuanceId ? revoked : { ...issued, issuanceId: id },
        );
      await expect(simulation.reconcile(historyScope, asOf)).resolves.toStrictEqual({
        items: [unchanged, offset],
      });
      await expect(recreate().reconcile(historyScope, asOf)).resolves.toStrictEqual({
        items: [unchanged, duplicate],
      });
      expect(readIssuance).toHaveBeenCalledTimes(4);
      expect(simulation.history(historyScope)).toStrictEqual([
        before[0],
        { issuanceId, originalPoints: 30, compensationPoints: -30, remainingPoints: 0 },
      ]);
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(replay);
      await expect(simulate({ ...request, issuanceId: 'test-extra' })).resolves.toStrictEqual(
        exhausted,
      );
    }));

  it('survives an outage and overlapping retries from replacement handlers', () =>
    runWithContext(principal(), async () => {
      const { simulate, simulation, readIssuance, recreate } = setup();
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(first);
      await expect(simulate()).resolves.toStrictEqual(partial);
      const page = { ...historyScope, cursor: nextIssuance.issuanceId, limit: 1 };
      const before = simulation.history(historyScope);
      readIssuance.mockRejectedValueOnce(new Error('private owner failure'));
      await expect(simulation.reconcile(page, asOf)).resolves.toStrictEqual({
        items: [{ issuanceId, status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' }],
        retryPage: { cursor: nextIssuance.issuanceId, limit: 1 },
      });
      expect(simulation.history(historyScope)).toStrictEqual(before);

      let release!: (value: unknown) => void;
      readIssuance.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const delayed = simulation.reconcile(page, asOf);
      readIssuance.mockResolvedValueOnce(revoked);
      await expect(recreate().reconcile(page, asOf)).resolves.toStrictEqual({ items: [offset] });
      release(revoked);
      await expect(delayed).resolves.toStrictEqual({ items: [duplicate] });
      const reversal = recreate().reversal(request)!;
      readIssuance.mockResolvedValueOnce(revoked);
      await expect(reversal.simulate(revoke, asOf)).resolves.toStrictEqual({
        status: 'REPLAY',
        addedPoints: 0,
      });
      expect(reversal.balance(request)).toStrictEqual({
        netPoints: 0,
        offsets: [{ issuanceId, ruleId: rule.ruleId, revokedAt: revoked.revokedAt, points: -30 }],
      });
      expect(simulation.summary(historyScope)).toStrictEqual({
        originalPoints: 80n,
        compensationPoints: -30n,
        remainingPoints: 50n,
      });
      await expect(simulate({ ...request, issuanceId: 'test-extra' })).resolves.toStrictEqual(
        exhausted,
      );
    }));

  it('bounds owner reads to the selected beneficiary and refuses reassigned evidence', () =>
    runWithContext(principal(), async () => {
      const { simulate, simulation, readIssuance } = setup();
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(first);
      const sibling = { ...request, issuanceId: 'test-sibling', beneficiaryUserId: otherUser };
      readIssuance.mockResolvedValueOnce({ ...issued, ...sibling });
      await expect(
        simulate(sibling, { rule, usage: { ...usage, beneficiaryUserId: otherUser } }),
      ).resolves.toStrictEqual(first);
      await expect(simulate()).resolves.toStrictEqual(partial);
      const before = simulation.history(historyScope);
      const page = { ...historyScope, limit: 1 };
      readIssuance.mockClear();
      await expect(
        simulation.reconcile({ ...page, cursor: sibling.issuanceId }, asOf),
      ).resolves.toBeNull();
      await expect(simulation.reconcile(page, asOf)).resolves.toStrictEqual({
        items: [unchanged],
        nextCursor: nextIssuance.issuanceId,
      });
      expect(readIssuance.mock.calls).toStrictEqual([[organizationId, nextIssuance.issuanceId]]);
      readIssuance.mockResolvedValueOnce({ ...revoked, beneficiaryUserId: otherUser });
      await expect(
        simulation.reconcile({ ...page, cursor: nextIssuance.issuanceId }, asOf),
      ).resolves.toStrictEqual({ items: [{ issuanceId, ...refused }] });
      expect(readIssuance.mock.calls).toStrictEqual([
        [organizationId, nextIssuance.issuanceId],
        [organizationId, issuanceId],
      ]);
      expect(simulation.history(historyScope)).toStrictEqual(before);
      expect(simulation.reversal(sibling)?.balance(sibling)).toStrictEqual({
        netPoints: 50,
        offsets: [],
      });
    }));

  it('rejects invalid pages, readers and foreign tenants before any owner lookup', async () => {
    const modules = ['insurance', 'rewards'];
    const { simulate, simulation, readIssuance } = setup(modules);
    await expect(simulate()).resolves.toStrictEqual(first);
    readIssuance.mockClear();
    const reconcile = () => simulation.reconcile(historyScope, asOf);
    const reader = {
      ...principal(),
      authType: 'USER' as const,
      roles: ['DRIVER'],
      userId: beneficiaryUserId,
      platformUserId: true,
    };
    await expect(reconcile()).resolves.toBeNull();
    await expect(runWithContext(reader, reconcile)).resolves.toBeNull();
    await expect(runWithContext(principal(otherTenant), reconcile)).resolves.toBeNull();
    await expect(runWithContext({ ...principal(), roles: [] }, reconcile)).resolves.toBeNull();
    await runWithContext(principal(), async () => {
      for (const extra of [
        { limit: 0 },
        { limit: 101 },
        { limit: 1.5 },
        { cursor: 'unknown' },
        { sortDir: 'desc' },
        { compensatedOnly: true },
        { frozenPoints: 1 },
      ])
        await expect(simulation.reconcile({ ...historyScope, ...extra }, asOf)).resolves.toBeNull();
      await expect(simulation.reconcile(historyScope, new Date(NaN))).resolves.toBeNull();
      await expect(
        simulation.reconcile({ ...historyScope, beneficiaryUserId: otherUser }, asOf),
      ).resolves.toStrictEqual({ items: [] });
      modules.pop();
      await expect(reconcile()).resolves.toBeNull();
    });
    expect(readIssuance).not.toHaveBeenCalled();
  });
});

describe('isolated issuance awards', () => {
  it('shares caps only within each tenant and beneficiary across concurrent handlers', async () => {
    const { recreate, readIssuance } = setup();
    const buckets = [
      [organizationId, beneficiaryUserId, 100, 20],
      [organizationId, otherUser, 100, 10],
      [otherTenant, beneficiaryUserId, 85, 15],
      [otherTenant, otherUser, 85, 25],
    ] as const;
    const owners = new Map<string, typeof request>();
    readIssuance.mockImplementation(async (tenant, id) => ({
      ...issued,
      ...owners.get(JSON.stringify([tenant, id])),
    }));

    await Promise.all(
      buckets.map(async ([tenant, user, periodCap, usedPoints]) => {
        const terms = {
          rule: { ...rule, organizationId: tenant, periodCap },
          usage: { ...usage, organizationId: tenant, beneficiaryUserId: user, usedPoints },
        };
        const scopeFor = (suffix: string) => {
          const id = `test-${user}-${suffix}`;
          const scope = { organizationId: tenant, beneficiaryUserId: user, issuanceId: id };
          owners.set(JSON.stringify([tenant, id]), scope);
          return scope;
        };
        const deliver = (scope: typeof request) =>
          runWithContext(principal(tenant), () => recreate().simulate(scope, terms, asOf));
        const totals = await Promise.all(
          [scopeFor('one'), scopeFor('two')].map(async (scope) => {
            const pair = await Promise.all([deliver(scope), deliver(scope)]);
            const balance = runWithContext(principal(tenant), () =>
              recreate().reversal(scope)?.balance(scope),
            );
            const frozenPoints = balance?.netPoints;
            const duplicate = { ...replay, frozenPoints };
            expect(pair).toEqual(
              expect.arrayContaining([
                { ...first, addedPoints: frozenPoints, frozenPoints },
                duplicate,
              ]),
            );
            await expect(deliver(scope)).resolves.toStrictEqual(duplicate);
            return frozenPoints;
          }),
        );
        expect(totals).toEqual(
          expect.arrayContaining([rule.points, periodCap - usedPoints - rule.points]),
        );
        await expect(deliver(scopeFor('overflow'))).resolves.toStrictEqual(exhausted);
      }),
    );
    // Two concurrent deliveries and a replay for each issuance, plus one over cap.
    expect(readIssuance).toHaveBeenCalledTimes(buckets.length * (2 * 3 + 1));
  });

  it('keeps identity, rule terms and opening usage pinned through handler replacement', async () => {
    const { simulate, recreate, readIssuance, store } = setup();
    await expect(simulate()).resolves.toStrictEqual(first);
    await runWithContext(principal(), async () => {
      const changed = { ...request, beneficiaryUserId: otherUser };
      readIssuance.mockResolvedValueOnce({ ...issued, ...changed });
      await expect(
        recreate().simulate(
          changed,
          { rule, usage: { ...usage, beneficiaryUserId: otherUser } },
          asOf,
        ),
      ).resolves.toStrictEqual(refused);
      for (const terms of [
        { rule: { ...rule, periodCap: 200 }, usage },
        { rule, usage: { ...usage, usedPoints: 0 } },
      ]) {
        await expect(recreate().simulate(nextIssuance, terms, asOf)).resolves.toStrictEqual(
          refused,
        );
      }
      await expect(recreate().simulate(request, fixture, asOf)).resolves.toStrictEqual(replay);
      await expect(recreate().simulate(nextIssuance, fixture, asOf)).resolves.toStrictEqual(
        partial,
      );
      const isolated = new IssuancePostingSimulation(store.owner);
      await expect(isolated.simulate(request, fixture, asOf)).resolves.toStrictEqual(first);
    });
  });

  it.each(['NEW_SALE', 'RENEWAL'])(
    'retains a confirmed %s revocation before the first award across delayed reads and replay',
    (kind) =>
      runWithContext(principal(), async () => {
        const { readIssuance, recreate, simulate } = setup();
        const terms = { rule: { ...rule, kind }, usage };
        let release!: (value: unknown) => void;
        readIssuance.mockReturnValueOnce(
          new Promise((resolve) => {
            release = resolve;
          }),
        );
        const delayed = simulate(request, terms);
        expect(readIssuance).toHaveBeenCalledWith(organizationId, issuanceId);
        readIssuance.mockResolvedValue({ ...revoked, kind });
        const deliver = () => recreate().simulate(request, terms, asOf);
        await expect(deliver()).resolves.toStrictEqual(refused);
        await expect(deliver()).resolves.toStrictEqual(refused);
        release({ ...issued, kind });
        await expect(delayed).resolves.toStrictEqual(refused);

        readIssuance.mockImplementation(async (tenant, id) => ({
          ...issued,
          organizationId: tenant,
          issuanceId: id,
          kind,
        }));
        await expect(deliver()).resolves.toStrictEqual(refused);
        // A later reassignment or rule change cannot give the same issuance a new identity.
        const reassigned = { ...request, beneficiaryUserId: otherUser };
        readIssuance.mockResolvedValueOnce({ ...issued, kind, ...reassigned });
        await expect(
          simulate(reassigned, { ...terms, usage: { ...usage, beneficiaryUserId: otherUser } }),
        ).resolves.toStrictEqual(refused);
        await expect(
          simulate(request, {
            rule: { ...terms.rule, ruleId: 'test-replacement' },
            usage: { ...usage, ruleId: 'test-replacement' },
          }),
        ).resolves.toStrictEqual(refused);
        expect(recreate().reversal(request)).toBeNull();
        expect(recreate().history(historyScope)).toStrictEqual([]);
        expect(recreate().summary(historyScope)).toStrictEqual({
          originalPoints: 0n,
          compensationPoints: 0n,
          remainingPoints: 0n,
        });
        await expect(simulate(nextIssuance, terms)).resolves.toStrictEqual(first);
        await expect(
          simulate({ ...request, issuanceId: 'test-third' }, terms),
        ).resolves.toStrictEqual(partial);
        await expect(
          simulate(
            { ...request, organizationId: otherTenant },
            {
              rule: { ...terms.rule, organizationId: otherTenant },
              usage: { ...usage, organizationId: otherTenant },
            },
          ),
        ).resolves.toStrictEqual(first);
      }),
  );

  it('does not suppress the first award on unauthorized or disabled revocation reads', async () => {
    const modules = ['insurance', 'rewards'];
    const { simulation, readIssuance, simulate } = setup(modules);
    readIssuance.mockResolvedValueOnce(revoked);
    const run = () => simulation.simulate(request, fixture, asOf);
    await expect(run()).resolves.toStrictEqual(refused);
    await expect(runWithContext(principal(otherTenant), run)).resolves.toStrictEqual(refused);
    await expect(runWithContext({ ...principal(), roles: [] }, run)).resolves.toStrictEqual(
      refused,
    );
    await expect(simulate(revoked)).resolves.toStrictEqual(refused);
    expect(readIssuance).not.toHaveBeenCalled();
    const pending = simulate();
    modules.pop();
    await expect(pending).resolves.toStrictEqual(refused);
    modules.push('rewards');
    await expect(simulate()).resolves.toStrictEqual(first);
  });

  it('pins the requested beneficiary and cutoff while checking a revocation', async () => {
    const { readIssuance, simulation, simulate } = setup();
    const scope = { ...request };
    const cutoff = new Date(asOf);
    readIssuance.mockResolvedValueOnce({ ...revoked, beneficiaryUserId: otherUser });
    const run = () =>
      runWithContext(principal(), () => simulation.simulate(scope, fixture, cutoff));
    const reassigned = run();
    scope.beneficiaryUserId = otherUser;
    await expect(reassigned).resolves.toStrictEqual(refused);
    scope.beneficiaryUserId = beneficiaryUserId;
    const tomorrow = '2026-04-03T00:00:00Z';
    readIssuance.mockResolvedValueOnce({ ...revoked, revokedAt: tomorrow });
    const future = run();
    cutoff.setTime(Date.parse(tomorrow));
    await expect(future).resolves.toStrictEqual(refused);
    await expect(simulate()).resolves.toStrictEqual(first);
  });

  it.each([
    { organizationId: otherTenant },
    { issuanceId: nextIssuance.issuanceId },
    { beneficiaryUserId: otherUser },
    { kind: 'RENEWAL' },
    { verified: false },
    { simulated: true },
    { revokedAt: null },
    { revokedAt: '2026-03-31T23:59:58Z' },
    { revokedAt: '2026-04-02T00:00:00.0001Z' },
    { revokedAt: '2026-04-03T00:00:00Z' },
    { points: 999 },
  ])('does not suppress the first award on invalid revocation %j', async (mismatch) => {
    const { readIssuance, simulate } = setup();
    readIssuance.mockResolvedValueOnce({ ...revoked, ...mismatch });
    await expect(simulate()).resolves.toStrictEqual(refused);
    await expect(simulate()).resolves.toStrictEqual(first);
    await expect(simulate()).resolves.toStrictEqual(replay);
  });

  it.each(['NEW_SALE', 'RENEWAL'])(
    'keeps one history row per %s award through duplicate delivery without releasing capacity',
    (kind) =>
      runWithContext(principal(), async () => {
        const { simulation, simulate, readIssuance, recreate } = setup();
        const terms = { rule: { ...rule, kind }, usage };
        readIssuance.mockImplementation(async (_tenant, id) => ({
          ...issued,
          kind,
          issuanceId: id,
        }));
        expect(simulation.reversal(request)).toBeNull();
        expect(simulation.history(historyScope)).toStrictEqual([]);
        await expect(simulate(nextIssuance, terms)).resolves.toStrictEqual(first);
        await expect(simulate(request, terms)).resolves.toStrictEqual(partial);
        await expect(recreate().simulate(request, terms, asOf)).resolves.toStrictEqual({
          ...replay,
          frozenPoints: 30,
        });
        const full = {
          issuanceId: nextIssuance.issuanceId,
          originalPoints: 50,
          compensationPoints: 0,
          remainingPoints: 50,
        };
        const capped = {
          issuanceId,
          originalPoints: 30,
          compensationPoints: 0,
          remainingPoints: 30,
        };
        const before = recreate().history(historyScope);
        expect(before).toStrictEqual([full, capped]);
        const reversal = simulation.reversal(request)!;
        expect(reversal.balance(request)).toStrictEqual({ netPoints: 30, offsets: [] });

        let release!: (value: unknown) => void;
        readIssuance.mockReturnValueOnce(
          new Promise((resolve) => {
            release = resolve;
          }),
        );
        const stale = simulate(request, terms);
        const evidence = { ...revoked, kind };
        readIssuance.mockResolvedValueOnce(evidence).mockResolvedValueOnce(evidence);
        const run = () => recreate().reversal(request)!.simulate(revoke, asOf);
        const duplicate = { status: 'REPLAY', addedPoints: 0 };
        expect(await Promise.all([run(), run()])).toEqual(
          expect.arrayContaining([{ status: 'SIMULATED', addedPoints: -30 }, duplicate]),
        );
        release({ ...issued, kind });
        await expect(stale).resolves.toStrictEqual(refused);
        readIssuance.mockResolvedValueOnce(evidence);
        await expect(run()).resolves.toStrictEqual(duplicate);
        expect(reversal.balance(request)).toStrictEqual({
          netPoints: 0,
          offsets: [{ issuanceId, ruleId: rule.ruleId, revokedAt: revoked.revokedAt, points: -30 }],
        });
        expect(simulation.reversal(nextIssuance)?.balance(nextIssuance)).toStrictEqual({
          netPoints: 50,
          offsets: [],
        });
        const third = { ...request, issuanceId: 'test-third' };
        await expect(simulate(third, terms)).resolves.toStrictEqual(exhausted);
        expect(simulation.reversal(third)).toBeNull();
        expect(before).toStrictEqual([full, capped]);
        const after = [full, { ...capped, compensationPoints: -30, remainingPoints: 0 }];
        expect(simulation.history(historyScope)).toStrictEqual(after);
        expect(recreate().history(historyScope)).toStrictEqual(after);
      }),
  );

  it('keeps new-sale and renewal caps independent when a beneficiary revokes one award twice', () =>
    runWithContext(principal(), async () => {
      const { simulate, readIssuance, recreate } = setup();
      const renewalRule = {
        ...rule,
        ruleId: 'test-renewal-rule',
        kind: 'RENEWAL',
        points: 35,
        periodCap: 65,
      };
      const renewalTerms = {
        rule: renewalRule,
        usage: { ...usage, ruleId: renewalRule.ruleId, usedPoints: 10 },
      };
      const firstRenewal = { ...request, issuanceId: 'test-first-renewal' };
      const nextRenewal = { ...request, issuanceId: 'test-next-renewal' };
      const postRenewal = (scope: typeof request) => {
        readIssuance.mockResolvedValueOnce({ ...issued, ...scope, kind: renewalRule.kind });
        return simulate(scope, renewalTerms);
      };
      const reader = {
        ...principal(),
        authType: 'USER' as const,
        roles: ['DRIVER'],
        platformUserId: true,
        userId: beneficiaryUserId,
      };
      const personalHistory = () =>
        runWithContext(reader, () => recreate().historyPage(historyScope, {}));
      const row = (scope: typeof request, originalPoints: number, compensationPoints = 0) => ({
        issuanceId: scope.issuanceId,
        originalPoints,
        compensationPoints,
        remainingPoints: originalPoints + compensationPoints,
      });

      await expect(simulate()).resolves.toStrictEqual(first);
      await expect(postRenewal(firstRenewal)).resolves.toStrictEqual({
        ...first,
        addedPoints: 35,
        frozenPoints: 35,
      });
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(partial);
      expect(personalHistory()?.history).toStrictEqual([
        row(request, 50),
        row(firstRenewal, 35),
        row(nextIssuance, 30),
      ]);

      readIssuance.mockResolvedValueOnce(revoked).mockResolvedValueOnce(revoked);
      const reverse = () => recreate().reversal(request)!.simulate(revoke, asOf);
      await expect(reverse()).resolves.toStrictEqual({ status: 'SIMULATED', addedPoints: -50 });
      await expect(reverse()).resolves.toStrictEqual({ status: 'REPLAY', addedPoints: 0 });
      const survivingHistory = [
        row(request, 50, -50),
        row(firstRenewal, 35),
        row(nextIssuance, 30),
      ];
      expect(personalHistory()).toStrictEqual({
        history: survivingHistory,
        summary: { originalPoints: 115n, compensationPoints: -50n, remainingPoints: 65n },
      });

      const overflow = { ...request, issuanceId: 'test-cap-overflow' };
      await expect(simulate(overflow)).resolves.toStrictEqual(exhausted);
      await expect(postRenewal(nextRenewal)).resolves.toStrictEqual({
        ...first,
        addedPoints: 20,
        frozenPoints: 20,
      });
      await expect(postRenewal(overflow)).resolves.toStrictEqual(exhausted);
      expect(personalHistory()).toStrictEqual({
        history: [...survivingHistory, row(nextRenewal, 20)],
        summary: { originalPoints: 135n, compensationPoints: -50n, remainingPoints: 85n },
      });
    }));

  it('totals capped awards across periods once per reversal without restoring period usage', () =>
    runWithContext(principal(), async () => {
      const { simulate, readIssuance, recreate, simulation } = setup();
      const empty = { originalPoints: 0n, compensationPoints: 0n, remainingPoints: 0n };
      expect(simulation.summary(historyScope)).toStrictEqual(empty);
      await expect(simulate()).resolves.toStrictEqual(first);
      await expect(simulate(nextIssuance)).resolves.toStrictEqual(partial);
      const april = { ...request, issuanceId: 'test-april' };
      const aprilIssued = { ...issued, ...april, issuedAt: '2026-04-01T01:00:00Z' };
      readIssuance.mockResolvedValueOnce(aprilIssued);
      await expect(
        simulate(april, { rule, usage: { ...usage, periodKey: '2026-04' } }),
      ).resolves.toStrictEqual(first);
      const before = simulation.summary(historyScope);
      expect(before).toStrictEqual({
        originalPoints: 130n,
        compensationPoints: 0n,
        remainingPoints: 130n,
      });

      const reverse = (scope: typeof request) =>
        recreate()
          .reversal(scope)!
          .simulate({ ...scope, action: 'REVOKE' }, asOf);
      const cappedRevocation = { ...revoked, ...nextIssuance };
      readIssuance.mockResolvedValueOnce(cappedRevocation).mockResolvedValueOnce(cappedRevocation);
      await expect(reverse(nextIssuance)).resolves.toStrictEqual({
        status: 'SIMULATED',
        addedPoints: -30,
      });
      await expect(reverse(nextIssuance)).resolves.toStrictEqual({
        status: 'REPLAY',
        addedPoints: 0,
      });
      expect(recreate().summary(historyScope)).toStrictEqual({
        originalPoints: 130n,
        compensationPoints: -30n,
        remainingPoints: 100n,
      });
      readIssuance.mockResolvedValueOnce({
        ...aprilIssued,
        status: 'REVOKED',
        revokedAt: '2026-04-01T02:00:00Z',
      });
      await expect(reverse(april)).resolves.toStrictEqual({
        status: 'SIMULATED',
        addedPoints: -50,
      });
      await expect(simulate({ ...request, issuanceId: 'test-march-extra' })).resolves.toStrictEqual(
        exhausted,
      );
      const totals = { originalPoints: 130n, compensationPoints: -80n, remainingPoints: 50n };
      expect(simulation.summary(historyScope)).toStrictEqual(totals);
      expect(recreate().summary(historyScope)).toStrictEqual(totals);
      expect(before?.remainingPoints).toBe(130n);
      expect(setup().simulation.summary(historyScope)).toStrictEqual(empty);
      expect(readIssuance).toHaveBeenCalledTimes(7);
    }));

  it('rejects inconsistent frozen points and grant ownership in personal reads', async () => {
    const { store, simulate, readIssuance } = setup();
    await expect(simulate()).resolves.toStrictEqual(first);
    await expect(simulate(nextIssuance)).resolves.toStrictEqual(partial);
    // Inject corruption after the normal posting and restore checks, only in this fixture.
    const awards = store['awardsByOrganization'].get(organizationId)!;
    const award = awards.get(nextIssuance.issuanceId)!;
    const reader = {
      ...principal(),
      authType: 'USER' as const,
      roles: ['DRIVER'],
      userId: beneficiaryUserId,
      platformUserId: true,
    };
    readIssuance.mockClear();
    runWithContext(reader, () => {
      for (const corrupted of [
        { ...award, grant: { ...award.grant, points: award.frozenPoints - 1 } },
        { ...award, grant: { ...award.grant, organizationId: otherTenant } },
        { ...award, grant: { ...award.grant, beneficiaryUserId: otherUser } },
        { ...award, grant: { ...award.grant, issuanceId } },
        { ...award, frozenPoints: award.frozenPoints - 1 },
      ]) {
        awards.set(nextIssuance.issuanceId, corrupted);
        expect(store.historyPage(historyScope, { cappedOnly: true })).toBeNull();
        expect(() => store.myBreakdown(nextIssuance.issuanceId)).toThrow();
        expect(() => store.myOutcome(nextIssuance.issuanceId)).toThrow();
        expect(() => store.myCompensationReceipt(nextIssuance.issuanceId)).toThrow();
      }
    });
    expect(readIssuance).not.toHaveBeenCalled();
  });

  it('checks just the owner cursor, requested grants and one row of lookahead', async () => {
    const { store, simulation, simulate, readIssuance } = setup();
    const terms = { ...fixture, rule: { ...rule, points: 1 } };
    const ids = ['z', 'b', 'c', 'a', 'd'];
    for (const id of ids) {
      await expect(simulate({ ...request, issuanceId: id }, terms)).resolves.toStrictEqual({
        status: 'SIMULATED',
        addedPoints: 1,
        frozenPoints: 1,
      });
    }
    const probes = ids.map((id) => {
      const reversal = runWithContext(principal(), () =>
        store.reversal({ ...request, issuanceId: id }),
      );
      if (!reversal) throw new Error('Missing fixture award');
      return jest.spyOn(reversal, 'compensationPoints');
    });
    const reader = {
      ...principal(),
      authType: 'USER' as const,
      roles: ['DRIVER'],
      userId: beneficiaryUserId,
      platformUserId: true,
    };
    readIssuance.mockClear();
    const page = runWithContext(reader, () =>
      simulation.myOutcomeHistory({ limit: 1, cursor: 'b' }),
    );
    expect(page.items.map(({ issuanceId: id }) => id)).toStrictEqual(['c']);
    expect(page.nextCursor).toBe('c');
    expect(probes.map((probe) => probe.mock.calls.length)).toStrictEqual([0, 1, 1, 1, 0]);
    expect(readIssuance).not.toHaveBeenCalled();
  });

  it('reads only the requested award across handlers and rejects non-personal access', async () => {
    const modules = ['insurance', 'rewards'];
    const { store, simulate, recreate, readIssuance } = setup(modules);
    await expect(simulate()).resolves.toStrictEqual(first);
    await expect(simulate(nextIssuance)).resolves.toStrictEqual(partial);
    const history = jest.spyOn(store, 'historyPage');
    const sibling = runWithContext(principal(), () => store.reversal(request))!;
    const unrelated = jest.spyOn(sibling, 'compensationPoints');
    const read = () => recreate().myStatement(nextIssuance.issuanceId);
    const outcome = () => recreate().myOutcome(nextIssuance.issuanceId);
    const reader = {
      ...principal(),
      authType: 'USER' as const,
      roles: ['DRIVER'],
      userId: beneficiaryUserId,
      platformUserId: true,
    };
    expect(read).toThrow();
    expect(() => runWithContext(principal(), read)).toThrow();
    expect(outcome).toThrow();
    expect(() => runWithContext(principal(), outcome)).toThrow();
    for (const change of [{ platformUserId: false }, { roles: [] }, { roles: ['AUDITOR'] }]) {
      expect(() => runWithContext({ ...reader, ...change }, read)).toThrow();
      expect(() => runWithContext({ ...reader, ...change }, outcome)).toThrow();
    }
    expect(runWithContext(reader, read)).toStrictEqual({
      originalPoints: '30',
      compensationPoints: '0',
      remainingPoints: '30',
    });
    expect(runWithContext({ ...reader, userId: otherUser }, read)).toBeNull();
    expect(runWithContext({ ...reader, organizationId: otherTenant }, read)).toBeNull();
    expect(runWithContext(reader, outcome)?.status).toBe('POSTED');
    expect(runWithContext({ ...reader, userId: otherUser }, outcome)).toBeNull();
    expect(runWithContext({ ...reader, organizationId: otherTenant }, outcome)).toBeNull();
    modules.pop();
    expect(() => runWithContext(reader, read)).toThrow();
    expect(() => runWithContext(reader, outcome)).toThrow();
    expect(history).not.toHaveBeenCalled();
    expect(unrelated).not.toHaveBeenCalled();
    expect(readIssuance).toHaveBeenCalledTimes(2);
  });

  it('isolates history and totals by beneficiary and tenant even when issuance IDs coincide', async () => {
    const { simulate, readIssuance, recreate } = setup();
    await expect(simulate()).resolves.toStrictEqual(first);
    const sibling = { ...nextIssuance, beneficiaryUserId: otherUser };
    readIssuance.mockResolvedValueOnce({ ...issued, ...sibling });
    await expect(
      simulate(sibling, {
        rule,
        usage: { ...usage, beneficiaryUserId: otherUser, usedPoints: 60 },
      }),
    ).resolves.toStrictEqual({ ...first, addedPoints: 40, frozenPoints: 40 });
    const foreign = { ...request, organizationId: otherTenant };
    readIssuance.mockResolvedValueOnce({ ...issued, ...foreign });
    await expect(
      simulate(foreign, {
        rule: { ...rule, organizationId: otherTenant },
        usage: { ...usage, organizationId: otherTenant, usedPoints: 70 },
      }),
    ).resolves.toStrictEqual(partial);

    const row = { issuanceId, originalPoints: 50, compensationPoints: 0, remainingPoints: 50 };
    const foreignScope = { ...historyScope, organizationId: otherTenant };
    for (const [tenant, points, capReductionPoints] of [
      [organizationId, '50', '0'],
      [otherTenant, '30', '20'],
    ] as const) {
      const reader = {
        ...principal(tenant),
        authType: 'USER' as const,
        roles: ['DRIVER'],
        platformUserId: true,
        userId: beneficiaryUserId,
      };
      expect(runWithContext(reader, () => recreate().myStatement(issuanceId))).toStrictEqual({
        originalPoints: points,
        compensationPoints: '0',
        remainingPoints: points,
      });
      expect(runWithContext(reader, () => recreate().myOutcome(issuanceId))).toStrictEqual({
        status: 'POSTED',
        grantPoints: '50',
        capReductionPoints,
        originalPoints: points,
        compensationPoints: '0',
        remainingPoints: points,
      });
    }
    runWithContext(principal(), () => {
      const snapshot = recreate().history(historyScope);
      expect(snapshot).toStrictEqual([row]);
      Object.assign(snapshot![0]!, { remainingPoints: 0 });
      expect(recreate().history(historyScope)).toStrictEqual([row]);
      expect(recreate().history({ organizationId, beneficiaryUserId: otherUser })).toStrictEqual([
        {
          issuanceId: sibling.issuanceId,
          originalPoints: 40,
          compensationPoints: 0,
          remainingPoints: 40,
        },
      ]);
      expect(recreate().history(foreignScope)).toBeNull();
      expect(recreate().summary(foreignScope)).toBeNull();
      expect(recreate().summary(historyScope)).toStrictEqual({
        originalPoints: 50n,
        compensationPoints: 0n,
        remainingPoints: 50n,
      });
      expect(recreate().summary({ organizationId, beneficiaryUserId: otherUser })).toStrictEqual({
        originalPoints: 40n,
        compensationPoints: 0n,
        remainingPoints: 40n,
      });
    });
    runWithContext(principal(otherTenant), () => {
      expect(recreate().history(historyScope)).toBeNull();
      expect(recreate().summary(historyScope)).toBeNull();
      expect(recreate().summary(foreignScope)).toStrictEqual({
        originalPoints: 30n,
        compensationPoints: 0n,
        remainingPoints: 30n,
      });
      expect(recreate().history(foreignScope)).toStrictEqual([
        { ...row, originalPoints: 30, remainingPoints: 30 },
      ]);
    });
    expect(readIssuance).toHaveBeenCalledTimes(3);
  });

  it('resumes in posting order through replay and append without truncating legacy reads', () =>
    runWithContext(principal(), async () => {
      const { simulate, recreate, readIssuance } = setup();
      const terms = { rule: { ...rule, points: 1 }, usage };
      const ids = Array.from({ length: 28 }, (_, i) => 'award-' + (28 - i));
      const post = (id: string) => simulate({ ...request, issuanceId: id }, terms);
      for (const id of ids.slice(0, -1)) {
        await expect(post(id)).resolves.toMatchObject({ status: 'SIMULATED' });
      }
      const page = recreate().historyPage(historyScope, { limit: 1 });
      expect(page?.history.map((row) => row.issuanceId)).toEqual(ids.slice(0, 1));
      expect(page?.nextCursor).toBe(ids[0]);
      expect(page?.summary.remainingPoints).toBe(27n);
      await expect(post(ids[0])).resolves.toMatchObject({ status: 'REPLAY' });
      await expect(post(ids[27])).resolves.toMatchObject({ status: 'SIMULATED' });
      const middle = recreate().historyPage(historyScope, { cursor: page?.nextCursor });
      expect(middle?.history.map((row) => row.issuanceId)).toEqual(ids.slice(1, 26));
      expect(middle?.nextCursor).toBe(ids[25]);
      const last = recreate().historyPage(historyScope, { cursor: middle?.nextCursor, limit: 2 });
      expect(last?.history.map((row) => row.issuanceId)).toEqual(ids.slice(26));
      expect(last).not.toHaveProperty('nextCursor');
      expect(last?.summary.remainingPoints).toBe(28n);
      expect(
        recreate()
          .history(historyScope)
          ?.map((row) => row.issuanceId),
      ).toEqual(ids);
      expect(readIssuance).toHaveBeenCalledTimes(29);
    }));

  it('limits a verified beneficiary to reading their own points', async () => {
    const { simulate, simulation, readIssuance } = setup();
    await expect(simulate()).resolves.toStrictEqual(first);
    const reader = {
      ...principal(),
      authType: 'USER' as const,
      roles: ['DRIVER'],
      userId: beneficiaryUserId,
      platformUserId: true,
    };
    await runWithContext(reader, async () => {
      expect(simulation.history(historyScope)).toHaveLength(1);
      const page = { cursor: issuanceId, limit: 1 };
      expect(
        simulation.historyPage({ ...historyScope, beneficiaryUserId: otherUser }, page),
      ).toBeNull();
      expect(
        simulation.historyPage({ ...historyScope, organizationId: otherTenant }, page),
      ).toBeNull();
      expect(
        simulation.historyPage(historyScope, { ...page, organizationId: otherTenant }),
      ).toBeNull();
      expect(simulation.historyPage(historyScope, { limit: 101 })).toBeNull();
      for (const value of ['true', 'false', 1, null, [true]]) {
        expect(simulation.historyPage(historyScope, { cappedOnly: value })).toBeNull();
        expect(simulation.historyPage(historyScope, { compensatedOnly: value })).toBeNull();
        expect(simulation.historyPage(historyScope, { retainedOnly: value })).toBeNull();
      }
      expect(
        simulation.historyPage(historyScope, { compensatedOnly: true, retainedOnly: true }),
      ).toBeNull();
      expect(simulation.summary({ ...historyScope, beneficiaryUserId: otherUser })).toBeNull();
      expect(simulation.history({ ...historyScope, organizationId: otherTenant })).toBeNull();
      expect(simulation.reversal(request)).toBeNull();
      await expect(simulation.simulate(request, fixture, asOf)).resolves.toMatchObject({
        status: 'REFUSED',
      });
    });
    runWithContext({ ...reader, platformUserId: false }, () => {
      expect(simulation.history(historyScope)).toBeNull();
    });
    expect(readIssuance).toHaveBeenCalledTimes(1);
  });

  it.each(['history', 'summary'] as const)(
    'denies invalid scopes, callers and withdrawn modules for %s',
    async (method) => {
      const modules = ['insurance', 'rewards'];
      const { simulate, recreate, readIssuance } = setup(modules);
      await expect(simulate()).resolves.toStrictEqual(first);
      const read = () => recreate()[method](historyScope);
      expect(read()).toBeNull();
      expect(runWithContext({ ...principal(), roles: [] }, read)).toBeNull();
      expect(
        runWithContext({ ...principal(), callerService: 'insurance-service' }, read),
      ).toBeNull();
      runWithContext(principal(), () => {
        expect(recreate()[method]({ organizationId })).toBeNull();
        expect(recreate()[method](request)).toBeNull();
        modules.pop();
        expect(read()).toBeNull();
        modules.splice(0, 1, 'rewards');
        expect(read()).toBeNull();
      });
      expect(readIssuance).toHaveBeenCalledTimes(1);
    },
  );

  it('retains the award through owner failures, mismatches and module withdrawal until confirmed', () =>
    runWithContext(principal(), async () => {
      const modules = ['insurance', 'rewards'];
      const { simulation, simulate, readIssuance } = setup(modules);
      await expect(simulate()).resolves.toStrictEqual(first);
      const run = () => simulation.reversal(request)!.simulate(revoke, asOf);
      readIssuance.mockRejectedValueOnce(new Error('private owner details'));
      await expect(run()).resolves.toStrictEqual({
        status: 'REFUSED',
        reason: 'UPSTREAM_UNAVAILABLE',
      });
      for (const mismatch of [
        { organizationId: otherTenant },
        { beneficiaryUserId: otherUser },
        { issuanceId: nextIssuance.issuanceId },
        { kind: 'RENEWAL' },
      ]) {
        readIssuance.mockResolvedValueOnce({ ...revoked, ...mismatch });
        await expect(run()).resolves.toStrictEqual(refused);
      }
      readIssuance.mockResolvedValue(revoked);
      const pending = run();
      modules.pop();
      await expect(pending).resolves.toStrictEqual(refused);
      expect(simulation.reversal(request)).toBeNull();
      modules.push('rewards');
      expect(simulation.reversal(request)?.balance(request)).toStrictEqual({
        netPoints: 50,
        offsets: [],
      });
      await expect(run()).resolves.toStrictEqual({ status: 'SIMULATED', addedPoints: -50 });
      expect(readIssuance.mock.calls).toEqual(Array(8).fill([organizationId, issuanceId]));
    }));

  it('guards reversal handles by tenant, beneficiary and role even for identical issuance IDs', async () => {
    const { simulation, simulate, readIssuance } = setup();
    await expect(simulate()).resolves.toStrictEqual(first);
    const foreign = { ...request, organizationId: otherTenant };
    readIssuance.mockResolvedValueOnce({ ...issued, ...foreign });
    await expect(
      simulate(foreign, {
        rule: { ...rule, organizationId: otherTenant },
        usage: { ...usage, organizationId: otherTenant },
      }),
    ).resolves.toStrictEqual(first);
    const reversal = runWithContext(principal(), () => simulation.reversal(request)!);
    expect(simulation.reversal(request)).toBeNull();
    runWithContext({ ...principal(), roles: [] }, () => {
      expect(simulation.reversal(request)).toBeNull();
    });
    await runWithContext(principal(otherTenant), async () => {
      expect(simulation.reversal(request)).toBeNull();
      expect(reversal.balance(request)).toBeNull();
      await expect(reversal.simulate(revoke, asOf)).resolves.toStrictEqual(refused);
    });
    await runWithContext(principal(), async () => {
      expect(simulation.reversal(foreign)).toBeNull();
      expect(simulation.reversal({ ...request, beneficiaryUserId: otherUser })).toBeNull();
      expect(simulation.reversal({ ...request, frozenPoints: 1 })).toBeNull();
      expect(readIssuance).toHaveBeenCalledTimes(2);
      readIssuance.mockResolvedValueOnce(revoked);
      await expect(reversal.simulate(revoke, asOf)).resolves.toStrictEqual({
        status: 'SIMULATED',
        addedPoints: -50,
      });
    });
    runWithContext(principal(otherTenant), () => {
      expect(simulation.reversal(foreign)?.balance(foreign)).toStrictEqual({
        netPoints: 50,
        offsets: [],
      });
    });
  });

  it.each(['NEW_SALE', 'RENEWAL'])(
    'freezes %s points once across concurrent deliveries',
    async (kind) => {
      const { readIssuance, simulate } = setup();
      readIssuance.mockResolvedValue({ ...issued, kind });
      const terms = { rule: { ...rule, kind }, usage };
      const results = await Promise.all([simulate(request, terms), simulate(request, terms)]);
      expect(results).toHaveLength(2);
      expect(results).toEqual(expect.arrayContaining([first, replay]));
      expect(readIssuance.mock.calls).toEqual([
        [organizationId, issuanceId],
        [organizationId, issuanceId],
      ]);
    },
  );

  it('uses the remaining issuance-month cap after a delayed lookup and freezes the partial award', async () => {
    const { readIssuance, simulate } = setup();
    let release!: (value: unknown) => void;
    readIssuance.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const delayed = simulate();
    const second = { ...request, issuanceId: 'test-second' };
    await expect(simulate(second)).resolves.toStrictEqual(first);
    release(issued);
    await expect(delayed).resolves.toStrictEqual(partial);
    await expect(simulate()).resolves.toStrictEqual({ ...replay, frozenPoints: 30 });
    await expect(simulate(second)).resolves.toStrictEqual(replay);
    await expect(simulate({ ...request, issuanceId: 'test-third' })).resolves.toStrictEqual(
      exhausted,
    );

    const april = { ...request, issuanceId: 'test-april' };
    readIssuance.mockResolvedValueOnce({ ...issued, ...april, issuedAt: asOf.toISOString() });
    await expect(
      simulate(april, { rule, usage: { ...usage, periodKey: '2026-04' } }),
    ).resolves.toStrictEqual(first);
  });

  it('refuses a backdated rule without taking the remaining points from a valid issuance', async () => {
    const { readIssuance, simulate } = setup();
    await expect(simulate()).resolves.toStrictEqual(first);
    const early = { ...request, issuanceId: 'test-march-30' };
    const evidence = { ...issued, ...early, issuedAt: '2026-03-30T12:00:00Z' };
    readIssuance.mockResolvedValueOnce(evidence).mockResolvedValueOnce(evidence);
    await expect(simulate(early)).resolves.toStrictEqual(exhausted);
    const backdated = { rule: { ...rule, validFrom: '2026-03-01T00:00:00Z' }, usage };
    await expect(simulate(early, backdated)).resolves.toStrictEqual(refused);

    const valid = { ...request, issuanceId: 'test-march-31' };
    await expect(simulate(valid)).resolves.toStrictEqual(partial);
  });

  it('accepts only the same rule start instant on replay', async () => {
    const { simulate } = setup();
    await expect(simulate()).resolves.toStrictEqual(first);
    const changed = { rule: { ...rule, validFrom: '2026-03-31T23:59:58.999Z' }, usage };
    await expect(simulate(request, changed)).resolves.toStrictEqual(refused);
    const equivalent = { rule: { ...rule, validFrom: '2026-03-31T23:59:59Z' }, usage };
    await expect(simulate(request, equivalent)).resolves.toStrictEqual(replay);
  });

  it('replays equivalent UTC issuance instants without consuming the remaining cap', async () => {
    const { readIssuance, simulate } = setup();
    await expect(simulate()).resolves.toStrictEqual(first);
    readIssuance.mockResolvedValueOnce({ ...issued, issuedAt: '2026-03-31T23:59:59Z' });
    await expect(simulate()).resolves.toStrictEqual(replay);
    await expect(simulate(nextIssuance)).resolves.toStrictEqual(partial);
  });

  it.each([
    ['one millisecond later', '2026-03-31T23:59:59.001Z', '2026-03'],
    ['another day in the same month', '2026-03-30T12:00:00Z', '2026-03'],
    ['the following month', '2026-04-01T00:00:00Z', '2026-04'],
  ])(
    'refuses issuance moved to %s without changing the award or cap',
    async (_, issuedAt, periodKey) => {
      const { readIssuance, simulate } = setup();
      const terms = { rule: { ...rule, validFrom: '2026-03-01T00:00:00Z' }, usage };
      await expect(simulate(request, terms)).resolves.toStrictEqual(first);
      readIssuance.mockResolvedValueOnce({ ...issued, issuedAt });
      await expect(
        simulate(request, { ...terms, usage: { ...usage, periodKey } }),
      ).resolves.toStrictEqual(refused);
      await expect(simulate(request, terms)).resolves.toStrictEqual(replay);
      await expect(simulate(nextIssuance, terms)).resolves.toStrictEqual(partial);
    },
  );

  it('refuses a reclassified issuance even when the supplied rule matches the new kind', async () => {
    const { readIssuance, simulate } = setup();
    await expect(simulate()).resolves.toStrictEqual(first);
    const kind = 'RENEWAL';
    readIssuance.mockResolvedValueOnce({ ...issued, kind });
    await expect(simulate(request, { rule: { ...rule, kind }, usage })).resolves.toStrictEqual(
      refused,
    );
    await expect(simulate()).resolves.toStrictEqual(replay);
    await expect(simulate(nextIssuance)).resolves.toStrictEqual(partial);
  });

  it('rejects changed opening usage, rule terms or a second rule for the same issuance', async () => {
    const { simulate } = setup();
    const terms = { rule: { ...rule }, usage: { ...usage } };
    const pending = simulate(request, terms);
    terms.rule.periodCap = 200;
    terms.usage.usedPoints = 0;
    await expect(pending).resolves.toStrictEqual(first);
    const second = { ...request, issuanceId: 'test-second' };
    await expect(simulate(second, { rule: terms.rule, usage })).resolves.toStrictEqual(refused);
    await expect(simulate(second, { rule, usage: terms.usage })).resolves.toStrictEqual(refused);
    const ruleId = 'test-another-rule';
    await expect(
      simulate(request, { rule: { ...rule, ruleId }, usage: { ...usage, ruleId } }),
    ).resolves.toStrictEqual(refused);
    await expect(simulate(second)).resolves.toStrictEqual(partial);
  });

  it('rejects beneficiary mismatch before and after posting even if the owner reassigns the issuance', async () => {
    const { readIssuance, simulate } = setup();
    const changed = { ...request, beneficiaryUserId: otherUser };
    const terms = { rule, usage: { ...usage, beneficiaryUserId: otherUser } };
    await expect(simulate(changed, terms)).resolves.toStrictEqual(refused);
    await expect(simulate()).resolves.toStrictEqual(first);
    readIssuance.mockResolvedValueOnce({ ...issued, ...changed });
    await expect(simulate(changed, terms)).resolves.toStrictEqual(refused);
    await expect(simulate()).resolves.toStrictEqual(replay);
    const next = { ...changed, issuanceId: 'test-other-user' };
    readIssuance.mockResolvedValueOnce({ ...issued, ...next });
    await expect(simulate(next, terms)).resolves.toStrictEqual(first);
    await expect(simulate(nextIssuance)).resolves.toStrictEqual(partial);
  });

  it('rechecks the owner on replay and leaves no reservation on outage or invalid evidence', async () => {
    const { readIssuance, simulate } = setup();
    const unavailable = { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' };
    readIssuance
      .mockRejectedValueOnce(new Error('private owner details'))
      .mockResolvedValueOnce({ ...issued, simulated: true })
      .mockResolvedValueOnce({ ...issued, organizationId: otherTenant });
    await expect(simulate()).resolves.toStrictEqual(unavailable);
    await expect(simulate()).resolves.toStrictEqual(refused);
    await expect(simulate()).resolves.toStrictEqual(refused);
    await expect(simulate()).resolves.toStrictEqual(first);
    readIssuance
      .mockRejectedValueOnce(new Error('private owner details'))
      .mockResolvedValueOnce({ ...issued, revokedAt: asOf.toISOString() });
    await expect(simulate()).resolves.toStrictEqual(unavailable);
    await expect(simulate()).resolves.toStrictEqual(refused);
    await expect(simulate()).resolves.toStrictEqual(replay);
  });

  it('isolates identical issuance and cap keys across authenticated tenants', async () => {
    const { simulate, readIssuance } = setup();
    await expect(simulate()).resolves.toStrictEqual(first);
    const other = { ...request, organizationId: otherTenant };
    readIssuance.mockResolvedValueOnce({ ...issued, ...other });
    await expect(simulate()).resolves.toStrictEqual(refused);
    readIssuance.mockResolvedValueOnce({ ...issued, ...other });
    await expect(
      simulate(other, {
        rule: { ...rule, organizationId: otherTenant },
        usage: { ...usage, organizationId: otherTenant },
      }),
    ).resolves.toStrictEqual(first);
    await expect(simulate()).resolves.toStrictEqual(replay);
    await expect(simulate(nextIssuance)).resolves.toStrictEqual(partial);
  });

  it('blocks unauthorized replays and self-attestation before owner access', async () => {
    const { simulate, simulation, readIssuance } = setup();
    await expect(simulate()).resolves.toStrictEqual(first);
    const run = () => simulation.simulate(request, fixture, asOf);
    await expect(run()).resolves.toStrictEqual(refused);
    await expect(runWithContext(principal(otherTenant), run)).resolves.toStrictEqual(refused);
    await expect(runWithContext({ ...principal(), roles: [] }, run)).resolves.toStrictEqual(
      refused,
    );
    await expect(simulate(issued)).resolves.toStrictEqual(refused);
    expect(readIssuance).toHaveBeenCalledTimes(1);
  });

  it('requires both modules and points-only fixture terms', async () => {
    const disabled = setup(['insurance']);
    await expect(disabled.simulate()).resolves.toStrictEqual({
      status: 'REFUSED',
      reason: 'DISABLED',
    });
    expect(disabled.readIssuance).not.toHaveBeenCalled();
    const { simulation, readIssuance } = setup();
    const monetary = { rule: { ...rule, creditPerPointMinor: '1' }, usage };
    await expect(
      runWithContext(principal(), () => simulation.simulate(request, monetary, asOf)),
    ).resolves.toStrictEqual(exhausted);
    expect(readIssuance).not.toHaveBeenCalled();
  });
});
