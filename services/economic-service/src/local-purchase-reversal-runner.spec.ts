import { rmSync } from 'node:fs';
import { Test, type TestingModule } from '@nestjs/testing';
import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { SERVICE_NAME } from './config/env';
import { Prisma } from './generated/prisma';
import { LocalIntegrationModule } from './local-integration.module';
import { LocalPurchaseReversalRunner } from './local-purchase-reversal-runner';
import type { ExtendedPrismaClient, PrismaService } from './prisma/prisma.service';
import { createPendingFixtureDirectory, openPendingFixtureStore } from './reward/fixture-store';
import type { RewardService } from './reward/reward.service';

const profile = { provinceId: 'test', modules: ['parts', 'rewards'] } as const;
const env = { NODE_ENV: 'test', RASTA_PROVINCE_PROFILE: profile } as const;
const organizationId = 'ORG-PAYER';
const other = 'ORG-OTHER';
const actor = createSystemContext({
  organizationId,
  callerService: SERVICE_NAME,
  correlationId: 'sweep',
});
const rows = ['C', 'B', 'A'].map((digit) => ({ reversalId: 'SRV_' + digit.repeat(26) }));
const unavailable = {
  code: 'UPSTREAM_UNAVAILABLE',
  message: expect.not.stringContaining('private'),
};
type Reconcile = RewardService['reconcilePurchaseReversalInTransaction'];

describe('local purchase reversal runner', () => {
  const query = jest.fn<Promise<typeof rows>, [TemplateStringsArray, ...unknown[]]>();
  const reconcile = jest.fn<ReturnType<Reconcile>, Parameters<Reconcile>>();
  const prisma = {
    client: { $queryRaw: query },
    transaction: async <T>(work: (tx: ExtendedPrismaClient) => Promise<T>): Promise<T> =>
      work({} as ExtendedPrismaClient),
  } as unknown as PrismaService;
  const rewards = { reconcilePurchaseReversalInTransaction: reconcile } as unknown as RewardService;
  let directory: string;
  let checkpoints: ReturnType<typeof openPendingFixtureStore>;
  const modules: TestingModule[] = [];

  beforeEach(() => {
    directory = createPendingFixtureDirectory();
    checkpoints = openPendingFixtureStore(directory);
    query.mockReset().mockResolvedValue([]);
    reconcile.mockReset().mockResolvedValue('ALREADY_COMPENSATED');
  });
  afterEach(async () => {
    for (const module of modules.splice(0)) await module.close();
    rmSync(directory, { recursive: true, force: true });
  });

  async function start(
    store = openPendingFixtureStore(directory),
  ): Promise<LocalPurchaseReversalRunner> {
    const root = LocalIntegrationModule.registerPurchaseReversalCatchUp(env, {
      prisma,
      rewards,
      checkpoints: store,
    });
    const module = await Test.createTestingModule({ imports: [root] }).compile();
    modules.push(module);
    return module.get(LocalPurchaseReversalRunner);
  }

  it('only registers for test profiles with both parts and rewards', () => {
    for (const invalid of [
      { ...env, NODE_ENV: 'production' as const },
      { ...env, NODE_ENV: 'development' as const },
      { ...env, RASTA_PROVINCE_PROFILE: { ...profile, modules: ['parts'] as const } },
      { ...env, RASTA_PROVINCE_PROFILE: { ...profile, modules: ['rewards'] as const } },
    ]) {
      expect(() =>
        LocalIntegrationModule.registerPurchaseReversalCatchUp(invalid, {
          prisma,
          rewards,
          checkpoints,
        }),
      ).toThrow();
    }
  });

  it('rejects delegated or foreign callers and external cursors before any storage access', async () => {
    const read = jest.spyOn(checkpoints, 'read');
    const runner = await start(checkpoints);
    const run = () => runner.runPage({ organizationId });
    await expect(run()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const override of [
      { authType: 'USER' as const },
      { userId: 'USR-DELEGATE' },
      { callerService: 'marketplace-service' },
      { roles: ['ADMIN'] },
      { organizationId: other },
      { correlationId: '' },
    ])
      await expect(runWithContext({ ...actor, ...override }, run)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    for (const invalid of [{ cursor: null }, { limit: 0 }, { limit: 26 }, { organizationId: '' }])
      await expect(
        runWithContext(actor, () => runner.runPage({ organizationId, ...invalid })),
      ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(read).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('resumes past a failed case after reopening and revisits it only on a fresh sweep', () =>
    runWithContext(actor, async () => {
      const runner = await start();
      query
        .mockResolvedValueOnce(rows)
        .mockRejectedValueOnce(new Error('private'))
        .mockResolvedValueOnce(rows.slice(2))
        .mockResolvedValueOnce(rows);
      reconcile.mockRejectedValueOnce(new Error('private')).mockResolvedValueOnce('COMPENSATED');
      const first = await runner.runPage({ organizationId, limit: 2 });
      expect(first.results.map((row) => row.status)).toEqual([
        'UPSTREAM_UNAVAILABLE',
        'COMPENSATED',
      ]);
      expect(first.nextCursor).toEqual({ organizationId, ...rows[1] });
      const saved = checkpoints.read(organizationId);
      expect(saved).not.toContain('private');
      const restarted = await start();
      await expect(restarted.runPage({ organizationId })).rejects.toMatchObject(unavailable);
      expect(checkpoints.read(organizationId)).toBe(saved);
      expect((await restarted.runPage({ organizationId })).nextCursor).toBeNull();
      expect(Prisma.sql(...query.mock.calls[2]!).values).toContain(rows[1]!.reversalId);
      const fresh = await start();
      expect((await fresh.runPage({ organizationId })).results).toHaveLength(rows.length);
      expect(Prisma.sql(...query.mock.calls[3]!).values).not.toContain(rows[1]!.reversalId);
    }));

  it('keeps independent payer positions and refuses damaged, foreign or mismatched checkpoints', () =>
    runWithContext(actor, async () => {
      const runner = await start();
      query.mockResolvedValueOnce(rows);
      await runner.runPage({ organizationId, limit: 1 });
      const saved = checkpoints.read(organizationId)!;
      await runWithContext({ ...actor, organizationId: other }, () =>
        runner.runPage({ organizationId: other }),
      );
      expect(Prisma.sql(...query.mock.calls[1]!).values).not.toContain(rows[0]!.reversalId);
      expect(checkpoints.read(organizationId)).toBe(saved);
      for (const bad of [
        'private',
        saved.replace(organizationId, other),
        saved.replace(profile.provinceId, 'other'),
        saved.replace(rows[0]!.reversalId, 'invalid'),
      ]) {
        expect(checkpoints.replace(organizationId, saved, bad)).toBe(true);
        await expect(runner.runPage({ organizationId })).rejects.toMatchObject(unavailable);
        expect(checkpoints.replace(organizationId, bad, saved)).toBe(true);
      }
      expect(query).toHaveBeenCalledTimes(2);
    }));

  it('does not rewind a completed sweep when a slower overlapping page finishes', () =>
    runWithContext(actor, async () => {
      const slow = await start();
      const fast = await start();
      let release!: (value: typeof rows) => void;
      query
        .mockReturnValueOnce(
          new Promise((resolve) => {
            release = resolve;
          }),
        )
        .mockResolvedValueOnce(rows);
      const pending = slow.runPage({ organizationId, limit: 1 });
      expect(await fast.runPage({ organizationId })).toMatchObject({
        checkpointed: true,
        nextCursor: null,
      });
      const saved = checkpoints.read(organizationId);
      release(rows);
      expect(await pending).toMatchObject({
        checkpointed: false,
        nextCursor: { organizationId, ...rows[0] },
      });
      expect(checkpoints.read(organizationId)).toBe(saved);
    }));

  it('fails closed on unavailable storage and never reports a failed save as progress', () =>
    runWithContext(actor, async () => {
      const runner = await start(checkpoints);
      jest.spyOn(checkpoints, 'create').mockReturnValueOnce(false);
      await expect(runner.runPage({ organizationId })).rejects.toMatchObject(unavailable);
      expect(query).not.toHaveBeenCalled();
      jest
        .spyOn(checkpoints, 'replace')
        .mockReturnValueOnce(false)
        .mockImplementationOnce(() => {
          throw new Error('private');
        });
      await expect(runner.runPage({ organizationId })).rejects.toMatchObject(unavailable);
      await expect(runner.runPage({ organizationId })).rejects.toMatchObject(unavailable);
      expect((await runner.runPage({ organizationId })).checkpointed).toBe(true);
    }));
});
