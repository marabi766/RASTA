import { createSystemContext, runWithContext } from '@rasta/nest-common';
import {
  issuanceHistoryDefaultLimit,
  issuanceHistoryMaxLimit,
  IssuanceReversalSimulation,
} from './issuance-reversal-simulation';

const scope = {
  organizationId: 'ORG-TEST-BUYER',
  issuanceId: 'test-issuance',
  beneficiaryUserId: 'USR-TEST-BUYER',
};
const foreign = { ...scope, organizationId: 'ORG-TEST-OTHER' };
const reassigned = { ...scope, beneficiaryUserId: 'USR-TEST-OTHER' };
const identity = { ...scope, kind: 'NEW_SALE', issuedAt: '2026-03-31T23:59:59Z' };
const award = { ...identity, source: 'FIXTURE', ruleId: 'test-rule', frozenPoints: 17 };
const issued = { ...identity, status: 'ISSUED', verified: true, simulated: false, revokedAt: null };
const revoked = { ...issued, status: 'REVOKED', revokedAt: '2026-04-01T00:00:00Z' };
const asOf = new Date('2026-04-02T00:00:00Z');
const revoke = { ...scope, action: 'REVOKE' };
const replayAward = { ...scope, action: 'REPLAY_AWARD' };
const profile = { provinceId: 'test', modules: ['insurance', 'rewards'] };
const principal = createSystemContext({
  organizationId: scope.organizationId,
  callerService: 'economic-service',
  correlationId: 'test-issuance-reversal',
});
const refused = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
const replay = { status: 'REPLAY', addedPoints: 0 };
const offset = { status: 'SIMULATED', addedPoints: -17 };
const opening = { netPoints: 17, offsets: [] };
const closed = {
  netPoints: 0,
  offsets: [
    {
      issuanceId: scope.issuanceId,
      ruleId: award.ruleId,
      revokedAt: revoked.revokedAt,
      points: -17,
    },
  ],
};

function setup(rows = [award]) {
  const readIssuance = jest.fn(async (_tenant: string, _id: string): Promise<unknown> => revoked);
  const simulation = IssuanceReversalSimulation.seed({ profile, readIssuance }, rows);
  if (!simulation) throw new Error('test seed rejected');
  return { simulation, readIssuance };
}

describe('tenant reconciliation of frozen issuance awards', () => {
  const { organizationId, issuanceId } = scope;
  const page = { organizationId, limit: 1 };
  const unavailable = { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' };

  it('recovers interrupted delivery and reopens one compensation even after a lost response', () =>
    runWithContext(principal, async () => {
      const { simulation, readIssuance } = setup();
      const owner = { profile, readIssuance };
      const posted = simulation.checkpoint(scope);
      readIssuance.mockRejectedValueOnce(new Error('interrupted owner lookup'));
      expect(await simulation.simulate(revoke, asOf)).toStrictEqual(unavailable);
      expect(simulation.checkpoint(scope)).toStrictEqual(posted);

      const restarted = IssuanceReversalSimulation.restore(owner, scope, posted, asOf);
      const recover = () => restarted?.reconcileTenant(page, asOf);
      expect(await Promise.all([recover(), recover()])).toStrictEqual([
        { items: [{ issuanceId, ...offset }] },
        { items: [{ issuanceId, ...replay }] },
      ]);
      const committed = restarted?.checkpoint(scope);
      expect(committed).toStrictEqual({
        original: award,
        offsets: [{ ...scope, ...closed.offsets[0] }],
      });
      const fresh = IssuanceReversalSimulation.restore(owner, scope, committed, asOf);
      readIssuance.mockRejectedValueOnce(new Error('private owner error'));
      expect(await fresh?.reconcileTenant(page, asOf)).toStrictEqual({
        items: [{ issuanceId, ...unavailable }],
        retryPage: { limit: 1 },
      });
      expect(await fresh?.reconcileTenant(page, asOf)).toStrictEqual({
        items: [{ issuanceId, ...replay }],
      });
      expect(await fresh?.simulate(revoke, asOf)).toStrictEqual(replay);
      expect(fresh?.balance(scope)).toStrictEqual(closed);
      expect(fresh?.checkpoint(scope)).toStrictEqual(committed);
      expect(readIssuance.mock.calls).toStrictEqual(Array(6).fill([organizationId, issuanceId]));
    }));

  it('uses only the bounded posting range and retries an outage at the same cursor', () =>
    runWithContext(principal, async () => {
      const sibling = { ...reassigned, issuanceId: 'earlier-alphabetically' };
      const { simulation, readIssuance } = setup([award, { ...award, ...sibling }]);
      readIssuance.mockResolvedValueOnce(issued).mockRejectedValueOnce(new Error('unavailable'));
      const first = await simulation.reconcileTenant(page, asOf);
      expect(first).toStrictEqual({
        items: [{ issuanceId, status: 'ACTIVE', addedPoints: 0 }],
        nextCursor: issuanceId,
      });
      expect(readIssuance.mock.calls).toStrictEqual([[organizationId, issuanceId]]);
      const last = await simulation.reconcileTenant(
        { organizationId, cursor: first?.nextCursor },
        asOf,
      );
      expect(last).toStrictEqual({
        items: [{ issuanceId: sibling.issuanceId, ...unavailable }],
        retryPage: { cursor: issuanceId, limit: 1 },
      });
      expect(simulation.balance(sibling)).toStrictEqual(opening);
      readIssuance.mockResolvedValueOnce({ ...revoked, ...sibling });
      expect(
        await simulation.reconcileTenant({ organizationId, ...last?.retryPage }, asOf),
      ).toStrictEqual({
        items: [{ issuanceId: sibling.issuanceId, ...offset }],
      });
      expect(simulation.balance(scope)).toStrictEqual(opening);
      expect(simulation.balance(sibling)?.netPoints).toBe(0);
      expect(readIssuance.mock.calls).toStrictEqual([
        [organizationId, issuanceId],
        [organizationId, sibling.issuanceId],
        [organizationId, sibling.issuanceId],
      ]);
    }));

  it('caps owner reads by default and replays successful siblings on a partial retry', () =>
    runWithContext(principal, async () => {
      const rows = Array.from({ length: issuanceHistoryDefaultLimit + 1 }, (_, index) => ({
        ...award,
        issuanceId: `test-award-${index}`,
      }));
      const { simulation, readIssuance } = setup(rows);
      readIssuance
        .mockRejectedValueOnce(new Error('interrupted owner lookup'))
        .mockImplementation(async (_, id) => ({ ...revoked, issuanceId: id }));
      const batch = rows.slice(0, issuanceHistoryDefaultLimit);
      const nextCursor = batch.at(-1)?.issuanceId;
      const tail = { ...scope, issuanceId: rows[issuanceHistoryDefaultLimit].issuanceId };
      const first = await simulation.reconcileTenant({ organizationId }, asOf);
      expect(first).toStrictEqual({
        items: batch.map(({ issuanceId }, index) => ({
          issuanceId,
          ...(index === 0 ? unavailable : offset),
        })),
        retryPage: { limit: issuanceHistoryDefaultLimit },
        nextCursor,
      });
      expect(readIssuance.mock.calls).toStrictEqual(
        batch.map(({ issuanceId }) => [organizationId, issuanceId]),
      );
      expect(
        await simulation.reconcileTenant({ organizationId, ...first?.retryPage }, asOf),
      ).toStrictEqual({
        items: batch.map(({ issuanceId }, index) => ({
          issuanceId,
          ...(index === 0 ? offset : replay),
        })),
        nextCursor,
      });
      expect(simulation.balance(tail)).toStrictEqual(opening);
      expect(
        await simulation.reconcileTenant({ organizationId, cursor: nextCursor }, asOf),
      ).toStrictEqual({
        items: [{ issuanceId: tail.issuanceId, ...offset }],
      });
    }));

  it('refuses foreign, unsupported and late owner records without trusting a previous decision', () =>
    runWithContext(principal, async () => {
      const { simulation, readIssuance } = setup();
      const recover = () => simulation.reconcileTenant(page, asOf);
      const denied = { items: [{ issuanceId, ...refused }] };
      for (const invalid of [
        null,
        { ...revoked, ...foreign },
        { ...revoked, ...reassigned },
        { ...revoked, issuanceId: 'other' },
        { ...revoked, kind: 'UNSUPPORTED' },
        { ...revoked, simulated: true },
        { ...revoked, verified: false },
        { ...revoked, creditMinor: '9' },
        { ...revoked, revokedAt: '2026-04-02T00:00:00.001Z' },
      ]) {
        readIssuance.mockResolvedValueOnce(invalid);
        expect(await recover()).toStrictEqual(denied);
        expect(simulation.balance(scope)).toStrictEqual(opening);
      }
      expect(await recover()).toStrictEqual({ items: [{ issuanceId, ...offset }] });
      readIssuance.mockResolvedValueOnce(issued).mockResolvedValueOnce({ ...revoked, ...foreign });
      expect(await recover()).toStrictEqual(denied);
      expect(await recover()).toStrictEqual(denied);
      expect(simulation.balance(scope)).toStrictEqual(closed);
    }));

  it('requires an explicit local SYSTEM page and a known cursor before owner access', async () => {
    const { simulation, readIssuance } = runWithContext(principal, () => setup());
    const recover = () => simulation.reconcileTenant(page, asOf);
    expect(await recover()).toBeNull();
    expect(await runWithContext({ ...principal, roles: [] }, recover)).toBeNull();
    await runWithContext({ ...principal, organizationId: foreign.organizationId }, async () => {
      expect(await recover()).toBeNull();
      expect(
        await simulation.reconcileTenant({ organizationId: foreign.organizationId }, asOf),
      ).toBeNull();
    });
    await runWithContext(principal, async () => {
      for (const request of [
        {},
        scope,
        { ...page, evidence: revoked },
        { ...page, cursor: 'unknown' },
        { ...page, limit: 0 },
        { ...page, limit: 1.5 },
        { ...page, limit: issuanceHistoryMaxLimit + 1 },
      ])
        expect(await simulation.reconcileTenant(request, asOf)).toBeNull();
      expect(await simulation.reconcileTenant(page, new Date(NaN))).toBeNull();
      expect(simulation.balance(scope)).toStrictEqual(opening);
    });
    expect(readIssuance).not.toHaveBeenCalled();
  });
});

describe('isolated issuance reversal', () => {
  it('recovers the frozen grant and keeps a committed offset terminal across restarts', () =>
    runWithContext(principal, async () => {
      const { simulation, readIssuance } = setup();
      const owner = { profile, readIssuance };
      const original = simulation.checkpoint(scope);
      expect(original).toStrictEqual({ original: award, offsets: [] });
      const reopened = IssuanceReversalSimulation.restore(owner, scope, original, asOf);
      expect(reopened?.balance(scope)).toStrictEqual(opening);
      for (const invalid of [null, { ...revoked, ...foreign }, { ...revoked, ...reassigned }]) {
        readIssuance.mockResolvedValueOnce(invalid);
        expect(await reopened?.reconcile(scope, asOf)).toStrictEqual(refused);
        expect(reopened?.checkpoint(scope)).toStrictEqual(original);
      }
      expect(await reopened?.reconcile(scope, asOf)).toStrictEqual(offset);
      const saved = reopened?.checkpoint(scope);
      expect(saved).toStrictEqual({
        original: award,
        offsets: [{ ...scope, ...closed.offsets[0] }],
      });
      const fresh = IssuanceReversalSimulation.restore(owner, scope, saved, asOf);
      if (!saved) throw new Error('missing fixture checkpoint');
      saved.original.frozenPoints++;
      saved.offsets.length = 0;
      expect(await fresh?.simulate(revoke, asOf)).toStrictEqual(replay);
      readIssuance.mockResolvedValueOnce(issued);
      expect(await fresh?.reconcile(scope, asOf)).toStrictEqual(refused);
      expect(fresh?.balance(scope)).toStrictEqual(closed);
      expect(fresh?.checkpoint(scope)).toStrictEqual(reopened?.checkpoint(scope));
      expect(simulation.balance(scope)).toStrictEqual(opening);
    }));

  it('rejects inaccessible, ambiguous or inconsistent persisted evidence before lookup', async () => {
    const readIssuance = jest.fn();
    const owner = { profile, readIssuance };
    const linked = { ...scope, ...closed.offsets[0] };
    const saved = { original: award, offsets: [linked] };
    const restore = (value: unknown) =>
      IssuanceReversalSimulation.restore(owner, scope, value, asOf);
    expect(restore(saved)).toBeNull();
    await runWithContext(principal, async () => {
      const simulation = restore(saved);
      expect(simulation?.checkpoint(scope)).toStrictEqual(saved);
      expect(simulation?.checkpoint(foreign)).toBeNull();
      expect(simulation?.checkpoint(reassigned)).toBeNull();
      expect(restore({ ...saved, offsets: [linked, linked] })).toBeNull();
      for (const change of [
        foreign,
        reassigned,
        { issuanceId: 'test-other' },
        { ruleId: 'test-other' },
        { points: -16 },
        { revokedAt: '2026-03-01T00:00:00Z' },
        { revokedAt: '2026-04-03T00:00:00Z' },
        { creditAmountMinor: '1' },
      ])
        expect(restore({ ...saved, offsets: [{ ...linked, ...change }] })).toBeNull();
      for (const change of [
        foreign,
        reassigned,
        { issuanceId: 'test-other' },
        { frozenPoints: 18 },
        { issuedAt: '2026-04-03T00:00:00Z' },
        { source: 'EVENT' },
      ])
        expect(restore({ ...saved, original: { ...award, ...change } })).toBeNull();
      expect(readIssuance).not.toHaveBeenCalled();
    });
  });

  it('reports ACTIVE only for reconciliation and never accepts a caller-supplied action', () =>
    runWithContext(principal, async () => {
      const { simulation, readIssuance } = setup();
      readIssuance.mockResolvedValue(issued);
      expect(await simulation.reconcile(revoke, asOf)).toStrictEqual(refused);
      expect(await simulation.simulate({ ...scope, action: 'RECONCILE' }, asOf)).toStrictEqual(
        refused,
      );
      expect(readIssuance).not.toHaveBeenCalled();
      expect(await simulation.reconcile(scope, asOf)).toStrictEqual({
        status: 'ACTIVE',
        addedPoints: 0,
      });
      expect(await simulation.simulate(revoke, asOf)).toStrictEqual(refused);
      expect(await simulation.simulate(replayAward, asOf)).toStrictEqual(replay);
      expect(simulation.balance(scope)).toStrictEqual(opening);
    }));

  it('refuses a stale active response after an overlapping revocation', () =>
    runWithContext(principal, async () => {
      const { simulation, readIssuance } = setup();
      let release!: (value: unknown) => void;
      readIssuance.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const delayed = simulation.reconcile(scope, asOf);
      expect(await simulation.simulate(revoke, asOf)).toStrictEqual(offset);
      release(issued);
      expect(await delayed).toStrictEqual(refused);
      expect(simulation.balance(scope)).toStrictEqual(closed);
    }));

  it('requires the beneficiary context even when a caller knows the exact grant', () =>
    runWithContext(principal, async () => {
      const { simulation, readIssuance } = setup();
      const reader = {
        ...principal,
        authType: 'USER' as const,
        roles: ['DRIVER'],
        platformUserId: true,
        userId: scope.beneficiaryUserId,
      };
      const read = () => simulation.compensationReference(award);
      expect(runWithContext(reader, read)).toBeNull();
      await expect(simulation.simulate(revoke, asOf)).resolves.toStrictEqual(offset);
      expect(runWithContext(reader, read)).toMatch(/^[a-f0-9]{64}$/);
      for (const actor of [
        { ...reader, organizationId: foreign.organizationId },
        { ...reader, userId: reassigned.beneficiaryUserId },
        { ...reader, platformUserId: false },
      ])
        expect(runWithContext(actor, read)).toBeNull();
      expect(readIssuance).toHaveBeenCalledTimes(1);
    }));

  it('offsets only the frozen partial award once across races and retries', () =>
    runWithContext(principal, async () => {
      const row = { ...award };
      const sibling = { ...scope, issuanceId: 'test-sibling' };
      const { simulation, readIssuance } = setup([
        row,
        { ...row, ...sibling, kind: 'RENEWAL', frozenPoints: 50 },
      ]);
      row.frozenPoints = 500;
      const run = () => simulation.simulate(revoke, asOf);
      expect(await Promise.all([run(), run()])).toEqual(expect.arrayContaining([offset, replay]));
      const view = simulation.balance(scope);
      expect(view).toStrictEqual(closed);
      view!.offsets[0].points = 123;
      expect(await run()).toStrictEqual(replay);
      expect(readIssuance.mock.calls).toEqual(
        Array(3).fill([scope.organizationId, scope.issuanceId]),
      );
      expect(simulation.balance(sibling)).toStrictEqual({ netPoints: 50, offsets: [] });
      readIssuance.mockResolvedValueOnce({ ...revoked, ...sibling, kind: 'RENEWAL' });
      expect(await simulation.simulate({ ...revoke, ...sibling }, asOf)).toStrictEqual({
        status: 'SIMULATED',
        addedPoints: -50,
      });
      expect(simulation.balance(scope)).toStrictEqual(closed);
    }));

  it('replays equivalent UTC issuance instants against the original award', () =>
    runWithContext(principal, async () => {
      const { simulation, readIssuance } = setup();
      readIssuance.mockResolvedValueOnce({ ...issued, issuedAt: '2026-03-31T23:59:59.000Z' });
      expect(await simulation.simulate(replayAward, asOf)).toStrictEqual(replay);
      expect(simulation.balance(scope)).toStrictEqual(opening);
    }));

  it('replays equivalent UTC revocation instants but refuses a one millisecond change', () =>
    runWithContext(principal, async () => {
      const { simulation, readIssuance } = setup();
      expect(await simulation.simulate(revoke, asOf)).toStrictEqual(offset);
      readIssuance.mockResolvedValueOnce({ ...revoked, revokedAt: '2026-04-01T00:00:00.000Z' });
      expect(await simulation.simulate(revoke, asOf)).toStrictEqual(replay);
      readIssuance.mockResolvedValueOnce({ ...revoked, revokedAt: '2026-04-01T00:00:00.001Z' });
      expect(await simulation.simulate(revoke, asOf)).toStrictEqual(refused);
      expect(simulation.balance(scope)).toStrictEqual(closed);
    }));

  it('never restores points when an earlier ISSUED lookup completes after revocation', () =>
    runWithContext(principal, async () => {
      const { simulation, readIssuance } = setup();
      let release!: (value: unknown) => void;
      readIssuance.mockResolvedValueOnce(issued).mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      expect(await simulation.simulate(replayAward, asOf)).toStrictEqual(replay);
      const delayed = simulation.simulate(replayAward, asOf);
      expect(await simulation.simulate(revoke, asOf)).toStrictEqual(offset);
      release(issued);
      expect(await delayed).toStrictEqual(refused);
      expect(await simulation.simulate(replayAward, asOf)).toStrictEqual(refused);
      expect(simulation.balance(scope)).toStrictEqual(closed);
    }));

  it.each([
    null,
    issued,
    { ...revoked, ...foreign },
    { ...revoked, ...reassigned },
    { ...revoked, issuanceId: 'test-other' },
    { ...revoked, kind: 'RENEWAL' },
    { ...revoked, issuedAt: '2026-03-30T00:00:00Z' },
    { ...revoked, issuedAt: '2026-03-31T23:59:59.001Z' },
    { ...revoked, verified: false },
    { ...revoked, simulated: true },
    { ...revoked, revokedAt: null },
    { ...revoked, status: 'ISSUED' },
    { ...revoked, revokedAt: '2026-03-31T23:59:58Z' },
    { ...revoked, revokedAt: '2026-04-02T00:00:00.0001Z' },
    { ...revoked, revokedAt: '2026-04-03T00:00:00Z' },
    { ...revoked, points: 999 },
  ])('refuses mismatched or unconfirmed evidence #%# without consuming the reversal', (record) =>
    runWithContext(principal, async () => {
      const { simulation, readIssuance } = setup();
      readIssuance.mockResolvedValueOnce(record);
      expect(await simulation.simulate(revoke, asOf)).toStrictEqual(refused);
      expect(simulation.balance(scope)).toStrictEqual(opening);
      expect(await simulation.simulate(revoke, asOf)).toStrictEqual(offset);
    }),
  );

  it('fails closed on owner outage even on retry and pins the confirmed revocation', () =>
    runWithContext(principal, async () => {
      const { simulation, readIssuance } = setup();
      const outage = async (): Promise<void> => {
        readIssuance.mockRejectedValueOnce(new Error('private owner details'));
        expect(await simulation.simulate(revoke, asOf)).toStrictEqual({
          status: 'REFUSED',
          reason: 'UPSTREAM_UNAVAILABLE',
        });
      };
      await outage();
      expect(simulation.balance(scope)).toStrictEqual(opening);
      expect(await simulation.simulate(revoke, asOf)).toStrictEqual(offset);
      await outage();
      readIssuance.mockResolvedValueOnce({ ...revoked, revokedAt: asOf.toISOString() });
      expect(await simulation.simulate(revoke, asOf)).toStrictEqual(refused);
      expect(simulation.balance(scope)).toStrictEqual(closed);
    }));

  it('rejects foreign tenants, beneficiaries, unauthorized roles and self-attestation before lookup', async () => {
    const { simulation, readIssuance } = runWithContext(principal, () => setup());
    const denied = async (target = scope): Promise<void> => {
      expect(simulation.balance(target)).toBeNull();
      expect(await simulation.reconcile(target, asOf)).toStrictEqual(refused);
      expect(await simulation.simulate({ ...revoke, ...target }, asOf)).toStrictEqual(refused);
    };
    await denied();
    await runWithContext({ ...principal, roles: [] }, () => denied());
    await runWithContext({ ...principal, callerService: 'insurance-service' }, () => denied());
    await runWithContext({ ...principal, organizationId: foreign.organizationId }, async () => {
      await denied();
      await denied(foreign);
    });
    await runWithContext(principal, async () => {
      await denied(reassigned);
      await denied({ ...scope, issuanceId: 'test-unknown' });
      expect(await simulation.simulate({ ...revoked, ...revoke }, asOf)).toStrictEqual(refused);
      expect(simulation.balance(scope)).toStrictEqual(opening);
    });
    expect(readIssuance).not.toHaveBeenCalled();
  });

  it('rejects ambiguous, monetary, unauthorized and disabled seeds', () => {
    const owner = { profile, readIssuance: jest.fn() };
    expect(IssuanceReversalSimulation.seed(owner, [award])).toBeNull();
    runWithContext(principal, () => {
      for (const rows of [
        [],
        [award, { ...award, ...reassigned }],
        [{ ...award, ...foreign }],
        [award, { ...award, ...foreign, issuanceId: 'other-tenant-award' }],
        [{ ...award, frozenPoints: 0 }],
        [{ ...award, frozenPoints: 1.5 }],
        [{ ...award, creditMinor: '9' }],
      ]) {
        expect(IssuanceReversalSimulation.seed(owner, rows)).toBeNull();
      }
      for (const modules of [['insurance'], ['rewards']]) {
        expect(
          IssuanceReversalSimulation.seed({ ...owner, profile: { ...profile, modules } }, [award]),
        ).toBeNull();
      }
    });
  });
});
