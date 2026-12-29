import { rmSync } from 'node:fs';
import { DLQ_REASONS, ERROR_CODES } from '@rasta/contracts';
import {
  runWithContext,
  tryGetContext,
  WorkerAbandonedError,
  WorkerBoundary,
} from '@rasta/nest-common';
import {
  asOf,
  fixtureEnv as env,
  missedAwards,
  organizationId,
  owner,
  points,
  retainedRecord,
  rows,
  system,
} from '../../test/reward-fixture-recovery.fixture';
import type { PrismaService } from '../prisma/prisma.service';
import type { SourceFacts } from '../provenance/source-facts.client';
import { RewardFixtureJournal } from '../reward/fixture-journal';
import { createPendingFixtureDirectory, openPendingFixtureStore } from '../reward/fixture-store';
import { IssuancePostingSimulation } from '../reward/issuance-posting-simulation';
import type { RewardService } from '../reward/reward.service';
import { RewardTriggerConsumer } from './reward-trigger.consumer';

const { issuanceId } = rows[0].award;
const issued = { organizationId, issuanceId, status: 'ISSUED' };
const revoked = { ...issued, status: 'REVOKED' };
const sibling = { ...issued, issuanceId: rows[1].award.issuanceId };
const compensated = {
  originalPoints: String(points),
  compensationPoints: String(-points),
  remainingPoints: '0',
};
const unconfirmed = { reason: DLQ_REASONS.SOURCE_UNCONFIRMED };
const uncommitted = {
  code: ERROR_CODES.INTERNAL_ERROR,
  message: 'Issuance delivery was not committed',
};
const otherTenant = 'ORG-TEST-OTHER';
const otherUser = 'USR-TEST-OTHER';
const privateValue = 'private-fixture-value';

function evidence(id: string, cancelled = false) {
  return {
    ...rows[0].award,
    issuanceId: id,
    kind: 'NEW_SALE',
    verified: true,
    simulated: false,
    issuedAt: '2026-03-31T23:59:59Z',
    status: cancelled ? 'REVOKED' : 'ISSUED',
    revokedAt: cancelled ? '2026-04-01T00:00:00Z' : null,
  };
}

function fixture(directory: string) {
  const cancelled = new Set<string>();
  const callers: unknown[] = [];
  const readIssuance = jest.fn(async (_tenant: string, id: string): Promise<unknown> => {
    callers.push(tryGetContext());
    return evidence(id, cancelled.has(id));
  });
  const source = { profile: env.RASTA_PROVINCE_PROFILE, readIssuance };
  const resolveFixture = jest.fn(missedAwards().resolveFixture);
  const broker = jest.fn(() => {
    throw new Error('Unexpected legacy subscription');
  });
  function restart(config: ConstructorParameters<typeof RewardFixtureJournal>[1] = env) {
    const store = openPendingFixtureStore(directory);
    const journal = new RewardFixtureJournal(store, config);
    const consumer = new RewardTriggerConsumer(
      broker,
      {} as PrismaService,
      { grantsEnabled: false } as RewardService,
      {} as SourceFacts,
      { owner: source, resolveFixture, journal },
    );
    return { consumer, store, journal };
  }
  function restored() {
    const journal = new RewardFixtureJournal(openPendingFixtureStore(directory), env);
    const saved = journal.restoreIssuances({ organizationId }, source, asOf, resolveFixture);
    if (!saved) throw new Error('Expected committed issuance history');
    return saved;
  }
  async function interrupt(signal: typeof issued): Promise<void> {
    const { consumer, store } = restart();
    const save = store.saveIssuance;
    if (!save) throw new Error('Expected a writable fixture store');
    // Drop the reply after SQLite commits. No in-memory postings reach the retry.
    store.saveIssuance = (...args) => {
      if (!save(...args)) return false;
      throw new Error(privateValue);
    };
    await expect(consumer.handleIssuance(signal, asOf)).rejects.toMatchObject(uncommitted);
    await consumer.stop();
    await expect(consumer.handleIssuance(signal, asOf)).rejects.toBeInstanceOf(
      WorkerAbandonedError,
    );
  }
  async function loseToPurchase(signal: typeof issued): Promise<string> {
    const { consumer } = restart();
    const { purchaseFixture } = missedAwards();
    let purchase: unknown;
    let purchaseBytes: string | null | undefined;
    readIssuance.mockImplementationOnce(async () => {
      const { journal, store } = restart();
      purchase = await journal.dispatchPurchase(retainedRecord(rows[0].purchase), purchaseFixture);
      purchaseBytes = store.readPurchases(organizationId);
      return evidence(issuanceId, signal.status === 'REVOKED');
    });
    await expect(consumer.handleIssuance(signal, asOf)).rejects.toMatchObject(uncommitted);
    expect(purchase).toStrictEqual({ addedPoints: points });
    if (!purchaseBytes) throw new Error('Expected committed purchase history');
    return purchaseBytes;
  }
  return {
    source,
    cancelled,
    callers,
    readIssuance,
    resolveFixture,
    broker,
    restart,
    restored,
    interrupt,
    loseToPurchase,
  };
}

describe('reward trigger local insurance delivery', () => {
  let directory: string;
  beforeEach(() => {
    directory = createPendingFixtureDirectory();
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('survives lost acknowledgements of both postings without repricing or sweeping siblings', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      await expect(f.restart().consumer.handleIssuance(sibling, asOf)).resolves.toBeUndefined();
      f.cancelled.add(sibling.issuanceId);
      await f.interrupt(issued);
      const afterGrant = f.restored();
      expect(runWithContext(owner, () => afterGrant.myCompensationReceipt(issuanceId))).toBeNull();
      expect(runWithContext(owner, () => afterGrant.myStatement(issuanceId))).toEqual({
        originalPoints: String(points),
        compensationPoints: '0',
        remainingPoints: String(points),
      });
      await expect(f.restart().consumer.handleIssuance(issued, asOf)).resolves.toBe('SKIPPED');

      f.cancelled.add(issuanceId);
      await f.interrupt(revoked);
      const afterOffset = f.restored();
      const receipt = runWithContext(owner, () => afterOffset.myCompensationReceipt(issuanceId));
      expect(receipt).toMatchObject({
        ...compensated,
        status: 'COMPENSATED',
        receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      const { consumer, store } = f.restart();
      const committed = store.readIssuances(organizationId);
      await expect(consumer.handleIssuance(revoked, asOf)).resolves.toBe('SKIPPED');
      await expect(consumer.handleIssuance(issued, asOf)).rejects.toMatchObject(unconfirmed);
      expect(store.readIssuances(organizationId)).toBe(committed);
      expect(store.readPurchases(organizationId)).toBeNull();
      const saved = f.restored();
      const awards = saved.checkpoint({ organizationId })?.awards;
      expect(
        awards?.map(({ grant, evidence }) => [grant.issuanceId, evidence.offsets.length]),
      ).toEqual([
        [sibling.issuanceId, 0],
        [issuanceId, 1],
      ]);
      expect(runWithContext(owner, () => saved.myStatement(issuanceId))).toEqual(compensated);
      expect(runWithContext(owner, () => saved.myCompensationReceipt(issuanceId))).toStrictEqual(
        receipt,
      );
      for (const stranger of [
        { ...owner, userId: 'USR-OTHER' },
        { ...owner, organizationId: otherTenant },
      ]) {
        expect(runWithContext(stranger, () => saved.myStatement(issuanceId))).toBeNull();
        expect(runWithContext(stranger, () => saved.myCompensationReceipt(issuanceId))).toBeNull();
      }
      expect(f.readIssuance.mock.calls).toEqual([
        [organizationId, sibling.issuanceId],
        ...Array.from({ length: 5 }, () => [organizationId, issuanceId]),
      ]);
      expect(f.callers).toEqual(Array(6).fill(system));
      expect(f.resolveFixture).toHaveBeenCalledTimes(2);
      expect(f.broker).not.toHaveBeenCalled();
    }));

  it('requires an authenticated service tenant and a strict signal before any lookup', async () => {
    const f = fixture(directory);
    const { consumer, store } = f.restart();
    const read = jest.spyOn(store, 'read');
    await expect(consumer.handleIssuance(issued, asOf)).rejects.toMatchObject(unconfirmed);
    for (const caller of [
      owner,
      { ...system, roles: [] },
      { ...system, callerService: 'asset-service' },
      { ...system, organizationId: otherTenant },
    ]) {
      await expect(
        runWithContext(caller, () => consumer.handleIssuance(issued, asOf)),
      ).rejects.toMatchObject(unconfirmed);
    }
    await runWithContext(system, async () => {
      for (const input of [
        { ...issued, beneficiaryUserId: privateValue },
        { ...issued, points: 99 },
        { ...issued, status: 'PAID' },
        { ...issued, issuanceId: '../invalid' },
      ]) {
        await expect(consumer.handleIssuance(input, asOf)).rejects.toMatchObject({
          reason: DLQ_REASONS.VALIDATION_FAILED,
          message: 'Invalid insurance issuance delivery',
        });
      }
      await expect(consumer.handleIssuance(issued, new Date(NaN))).rejects.toMatchObject({
        reason: DLQ_REASONS.VALIDATION_FAILED,
      });
      for (const config of [
        { ...env, NODE_ENV: 'production' as const },
        {
          ...env,
          RASTA_PROVINCE_PROFILE: { ...env.RASTA_PROVINCE_PROFILE, modules: ['rewards'] as const },
        },
      ]) {
        await expect(f.restart(config).consumer.handleIssuance(issued, asOf)).rejects.toMatchObject(
          uncommitted,
        );
      }
      expect(read).not.toHaveBeenCalled();
      expect(store.readIssuances(organizationId)).toBeNull();
      expect(f.readIssuance).not.toHaveBeenCalled();
    });
  });

  it('rejects invalid evidence and retries outages without leaking data or touching a grant', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store } = f.restart();
      await consumer.handleIssuance(sibling, asOf);
      const before = store.readIssuances(organizationId);
      for (const mismatch of [
        { organizationId: otherTenant },
        { issuanceId: sibling.issuanceId },
        { simulated: true },
        { verified: false },
      ]) {
        f.readIssuance.mockResolvedValueOnce({ ...evidence(issuanceId), ...mismatch });
        await expect(consumer.handleIssuance(issued, asOf)).rejects.toMatchObject(unconfirmed);
      }
      await expect(consumer.handleIssuance(revoked, asOf)).rejects.toMatchObject(unconfirmed);
      f.readIssuance.mockRejectedValueOnce(new Error(privateValue));
      await expect(consumer.handleIssuance(issued, asOf)).rejects.toMatchObject({
        code: ERROR_CODES.UPSTREAM_UNAVAILABLE,
        message: expect.not.stringContaining(privateValue),
      });
      expect(f.resolveFixture).toHaveBeenCalledTimes(1);
      expect(store.readIssuances(organizationId)).toBe(before);
      f.resolveFixture.mockImplementationOnce(() => {
        throw new Error(privateValue);
      });
      await expect(consumer.handleIssuance(issued, asOf)).rejects.toMatchObject({
        code: ERROR_CODES.INTERNAL_ERROR,
        message: 'Issuance evaluation unavailable',
      });
      expect(store.readIssuances(organizationId)).toBe(before);
      await expect(f.restart().consumer.handleIssuance(issued, asOf)).resolves.toBeUndefined();
    }));

  it('drops a late owner reply after the worker deadline and leaves the grant for restart', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store } = f.restart();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.readIssuance.mockImplementationOnce(async () => {
        await held;
        return evidence(issuanceId);
      });
      const delivery = consumer.handleIssuance(issued, asOf);
      expect(f.readIssuance).toHaveBeenCalledTimes(1);
      await consumer.stop({ deadlineAt: 0 });
      release();
      await expect(delivery).rejects.toBeInstanceOf(WorkerAbandonedError);
      expect(store.readIssuances(organizationId)).toBeNull();
      await expect(f.restart().consumer.handleIssuance(issued, asOf)).resolves.toBeUndefined();
      expect(f.restored().checkpoint({ organizationId })?.awards).toHaveLength(1);
    }));

  it('leaves a delayed duplicate unacknowledged when a revocation commits first', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      await f.restart().consumer.handleIssuance(issued, asOf);
      const { consumer, store } = f.restart();
      const save = jest.spyOn(store, 'saveIssuance');
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.readIssuance.mockImplementationOnce(async () => {
        const earlier = evidence(issuanceId);
        await held;
        return earlier;
      });
      const replay = consumer.handleIssuance(issued, asOf);
      expect(f.readIssuance).toHaveBeenCalledTimes(2);
      f.cancelled.add(issuanceId);
      await expect(f.restart().consumer.handleIssuance(revoked, asOf)).resolves.toBeUndefined();
      const committed = store.readIssuances(organizationId);
      release();
      await expect(replay).rejects.toMatchObject(uncommitted);

      await expect(consumer.handleIssuance(issued, asOf)).rejects.toMatchObject(unconfirmed);
      await expect(consumer.handleIssuance(revoked, asOf)).resolves.toBe('SKIPPED');
      expect(save).not.toHaveBeenCalled();
      expect(store.readIssuances(organizationId)).toBe(committed);
      const saved = f.restored();
      const awards = saved.checkpoint({ organizationId })?.awards;
      expect(
        awards?.map(({ grant, evidence }) => [grant.issuanceId, evidence.offsets.length]),
      ).toEqual([[issuanceId, 1]]);
      expect(runWithContext(owner, () => saved.myStatement(issuanceId))).toEqual(compensated);
    }));

  it('leaves an issuance replay unacknowledged if storage fails or recovery claims the tenant', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store } = f.restart();
      await consumer.handleIssuance(issued, asOf);
      const before = store.readIssuances(organizationId);
      const save = jest.spyOn(store, 'saveIssuance');
      jest.spyOn(store, 'readIdlePostings').mockReturnValueOnce(null);
      await expect(consumer.handleIssuance(issued, asOf)).rejects.toMatchObject(uncommitted);
      await expect(consumer.handleIssuance(issued, asOf)).resolves.toBe('SKIPPED');

      f.readIssuance.mockImplementationOnce(async () => {
        store.create(organizationId, privateValue);
        return evidence(issuanceId);
      });
      await expect(consumer.handleIssuance(issued, asOf)).rejects.toMatchObject(uncommitted);
      expect(store.read(organizationId)).toBe(privateValue);
      expect(store.readIssuances(organizationId)).toBe(before);
      expect(save).not.toHaveBeenCalled();
    }));

  it('refuses an unchanged issuance checkpoint after the worker loses ownership', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, journal, store } = f.restart();
      await consumer.handleIssuance(issued, asOf);
      const worker = new WorkerBoundary(jest.fn());
      const save = jest.spyOn(store, 'saveIssuance');
      f.readIssuance.mockImplementationOnce(async () => {
        worker.abandon();
        return evidence(issuanceId);
      });
      await expect(
        worker.run(() =>
          journal.dispatchIssuance(issued, asOf, {
            owner: { profile: env.RASTA_PROVINCE_PROFILE, readIssuance: f.readIssuance },
            resolveFixture: f.resolveFixture,
          }),
        ),
      ).resolves.toBeNull();
      expect(worker.abandoned).toBe(true);
      expect(save).not.toHaveBeenCalled();
    }));

  it('saves an owner-confirmed offset discovered by stale ISSUED before refusing it', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store } = f.restart();
      await consumer.handleIssuance(issued, asOf);
      f.cancelled.add(issuanceId);
      await expect(consumer.handleIssuance(issued, asOf)).rejects.toMatchObject(unconfirmed);
      const before = store.readIssuances(organizationId);
      const saved = f.restored();
      expect(runWithContext(owner, () => saved.myStatement(issuanceId))).toEqual(compensated);
      await expect(f.restart().consumer.handleIssuance(revoked, asOf)).resolves.toBe('SKIPPED');
      expect(store.readIssuances(organizationId)).toBe(before);
      expect(f.resolveFixture).toHaveBeenCalledTimes(1);
    }));

  it('reopens a pre-award revocation without granting, offsetting or exposing another user’s outcome', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const dispatch = (signal: typeof issued) =>
        f.restart().journal.dispatchIssuance(signal, asOf, {
          owner: f.source,
          resolveFixture: f.resolveFixture,
        });
      f.cancelled.add(issuanceId);
      await expect(dispatch(revoked)).resolves.toStrictEqual({
        status: 'RETAINED',
        addedPoints: 0,
      });
      const { store } = f.restart();
      const before = store.readIssuances(organizationId);
      for (const signal of [issued, revoked]) {
        f.readIssuance.mockRejectedValueOnce(new Error(privateValue));
        await expect(f.restart().consumer.handleIssuance(signal, asOf)).rejects.toMatchObject({
          code: ERROR_CODES.UPSTREAM_UNAVAILABLE,
          message: expect.not.stringContaining(privateValue),
        });
        f.readIssuance.mockResolvedValueOnce({
          ...evidence(issuanceId, signal.status === 'REVOKED'),
          beneficiaryUserId: otherUser,
        });
        await expect(f.restart().consumer.handleIssuance(signal, asOf)).rejects.toMatchObject(
          unconfirmed,
        );
      }
      await expect(dispatch(issued)).resolves.toStrictEqual({ status: 'REFUSED', ...unconfirmed });
      await expect(dispatch(revoked)).resolves.toStrictEqual({ status: 'REPLAY', addedPoints: 0 });
      expect(f.resolveFixture).not.toHaveBeenCalled();
      expect(store.readIssuances(organizationId)).toBe(before);

      f.readIssuance.mockClear();
      const saved = f.restored();
      const outcome = { status: 'REVOKED_BEFORE_AWARD', addedPoints: '0' };
      const page = { items: [{ issuanceId, outcome }] };
      runWithContext(owner, () => {
        expect(saved.myOutcome(issuanceId)).toStrictEqual(outcome);
        expect(saved.myRevocation(issuanceId)).toStrictEqual(outcome);
        expect(saved.myOutcomeHistory({})).toStrictEqual(page);
        expect(saved.myRevokedOutcomes({})).toStrictEqual(page);
        expect(saved.myStatement(issuanceId)).toBeNull();
        expect(saved.myCompensationReceipt(issuanceId)).toBeNull();
      });
      for (const change of [{ userId: otherUser }, { organizationId: otherTenant }]) {
        runWithContext({ ...owner, ...change }, () => {
          expect(saved.myOutcome(issuanceId)).toBeNull();
          expect(saved.myRevocation(issuanceId)).toBeNull();
          expect(saved.myOutcomeHistory({})).toStrictEqual({ items: [] });
          expect(saved.myRevokedOutcomes({})).toStrictEqual({ items: [] });
        });
      }
      expect(f.readIssuance).not.toHaveBeenCalled();
    }));

  it('keeps award delivery disabled when reopening retained evidence without a rule resolver', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      f.cancelled.add(issuanceId);
      await f.interrupt(revoked);
      const { journal, store } = f.restart();
      const before = store.readIssuances(organizationId);
      f.readIssuance.mockClear();
      const restored = journal.restoreIssuances({ organizationId }, f.source, asOf);
      if (!restored) throw new Error('Expected retained revocation');
      const simulation = new IssuancePostingSimulation(restored);
      const key = { organizationId, issuanceId };
      await expect(simulation.deliverPendingIssuance(key, asOf)).resolves.toStrictEqual({
        status: 'REFUSED',
        reason: 'DISABLED',
      });
      const postedOnly = { owner: f.source, postedBeneficiaryUserId: owner.userId };
      await expect(journal.dispatchIssuance(revoked, asOf, postedOnly)).resolves.toBeNull();
      expect(f.readIssuance).not.toHaveBeenCalled();
      await expect(simulation.deliverRevocation(key, asOf)).resolves.toStrictEqual({
        status: 'REPLAY',
        addedPoints: 0,
      });
      expect(runWithContext(owner, () => simulation.myOutcome(issuanceId))).toStrictEqual({
        status: 'REVOKED_BEFORE_AWARD',
        addedPoints: '0',
      });
      expect(store.readIssuances(organizationId)).toBe(before);
    }));

  it('retains a revocation that wins a race against issuance despite a lost reply', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store } = f.restart();
      f.readIssuance.mockImplementationOnce(async () => {
        f.cancelled.add(issuanceId);
        await f.interrupt(revoked);
        return evidence(issuanceId);
      });
      await expect(consumer.handleIssuance(issued, asOf)).rejects.toMatchObject(uncommitted);
      const before = store.readIssuances(organizationId);
      await expect(f.restart().consumer.handleIssuance(revoked, asOf)).resolves.toBe('SKIPPED');
      // Even if a later read is stale, the terminal fact must still win.
      f.cancelled.delete(issuanceId);
      await expect(consumer.handleIssuance(issued, asOf)).rejects.toMatchObject(unconfirmed);
      expect(store.readIssuances(organizationId)).toBe(before);
      const saved = f.restored();
      expect(saved.checkpoint({ organizationId })).toMatchObject({
        awards: [],
        retained: [{ issuanceId, status: 'REVOKED' }],
      });
      expect(runWithContext(owner, () => saved.myStatement(issuanceId))).toBeNull();
      expect(runWithContext(owner, () => saved.myCompensationReceipt(issuanceId))).toBeNull();
    }));

  it('does not acknowledge or overwrite an intervening posting or pending recovery', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store } = f.restart();
      f.readIssuance.mockImplementationOnce(async () => {
        await f.restart().consumer.handleIssuance(sibling, asOf);
        return evidence(issuanceId);
      });
      await expect(consumer.handleIssuance(issued, asOf)).rejects.toMatchObject(uncommitted);
      const winner = store.readIssuances(organizationId);
      expect(
        f
          .restored()
          .checkpoint({ organizationId })
          ?.awards.map(({ grant }) => grant.issuanceId),
      ).toEqual([sibling.issuanceId]);
      await expect(f.restart().consumer.handleIssuance(issued, asOf)).resolves.toBeUndefined();
      expect(store.readIssuances(organizationId)).not.toBe(winner);
      expect(store.create(organizationId, privateValue)).toBe(true);
      const before = store.readIssuances(organizationId);
      f.cancelled.add(issuanceId);
      f.readIssuance.mockClear();
      await expect(consumer.handleIssuance(revoked, asOf)).rejects.toMatchObject(uncommitted);
      expect(f.readIssuance).not.toHaveBeenCalled();
      expect(store.read(organizationId)).toBe(privateValue);
      expect(store.readIssuances(organizationId)).toBe(before);
    }));

  it('keeps the first revocation when a purchase wins the write race before any award', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const purchaseBytes = await f.loseToPurchase(revoked);
      const { store } = f.restart();
      const before = store.readIssuances(organizationId);

      // The next owner read is stale. A retry must not convert the lost reply into a grant.
      await expect(f.restart().consumer.handleIssuance(issued, asOf)).rejects.toMatchObject(
        unconfirmed,
      );
      f.cancelled.add(issuanceId);
      await expect(f.restart().consumer.handleIssuance(revoked, asOf)).resolves.toBe('SKIPPED');
      expect(f.resolveFixture).not.toHaveBeenCalled();
      expect(store.readPurchases(organizationId)).toBe(purchaseBytes);
      expect(store.readIssuances(organizationId)).toBe(before);
      expect(f.restored().checkpoint({ organizationId })).toStrictEqual({
        organizationId,
        awards: [],
        retained: [evidence(issuanceId, true)],
      });
    }));

  it('discards a losing grant when a purchase wins the write race before any award', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const purchaseBytes = await f.loseToPurchase(issued);
      const { store } = f.restart();
      expect(f.resolveFixture).toHaveBeenCalledTimes(1);
      expect(store.readIssuances(organizationId)).toBeNull();
      expect(store.readPurchases(organizationId)).toBe(purchaseBytes);
    }));

  it('keeps verified revocation evidence if the matching grant wins the write race', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store } = f.restart();
      f.readIssuance.mockImplementationOnce(async () => {
        await f.restart().consumer.handleIssuance(issued, asOf);
        f.cancelled.add(issuanceId);
        return evidence(issuanceId, true);
      });
      await expect(consumer.handleIssuance(revoked, asOf)).rejects.toMatchObject(uncommitted);
      const before = store.readIssuances(organizationId);
      f.readIssuance.mockRejectedValueOnce(new Error(privateValue));
      await expect(f.restart().consumer.handleIssuance(revoked, asOf)).rejects.toMatchObject({
        code: ERROR_CODES.UPSTREAM_UNAVAILABLE,
      });
      const saved = f.restored();
      expect(runWithContext(owner, () => saved.myStatement(issuanceId))).toEqual(compensated);
      await expect(f.restart().consumer.handleIssuance(revoked, asOf)).resolves.toBe('SKIPPED');
      expect(store.readIssuances(organizationId)).toBe(before);
    }));
});
