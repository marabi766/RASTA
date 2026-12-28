import { rmSync } from 'node:fs';
import { Test } from '@nestjs/testing';
import { AUDIT_EVENT_RECORDED, AUDIT_TRAIL_TOPIC } from '@rasta/contracts';
import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { SERVICE_NAME } from '../src/config/env';
import { LocalIntegrationModule } from '../src/local-integration.module';
import { LocalPurchaseReversalRunner } from '../src/local-purchase-reversal-runner';
import type { PrismaService } from '../src/prisma/prisma.service';
import {
  createPendingFixtureDirectory,
  openPendingFixtureStore,
} from '../src/reward/fixture-store';
import { PurchaseReservationRepository } from '../src/reward/purchase-reservation.repository';
import type { RewardService } from '../src/reward/reward.service';
import { id, ITEST_ACTOR, newPrisma, testEnv, wire } from './helpers';

type Case = { reversalId: string; orderId: string };
type Work = () => ReturnType<RewardService['reconcilePurchaseReversalInTransaction']>;
type Intercept = (work: Work) => ReturnType<Work>;

function asEconomic<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
  return runWithContext(
    createSystemContext({ organizationId, callerService: SERVICE_NAME, correlationId: id('COR') }),
    work,
  );
}

// Model two previously granted rules on the same purchase, frozen before the refund.
async function seedGrants(
  prisma: PrismaService,
  organizationId: string,
  orderId: string,
): Promise<void> {
  const at = new Date('2026-03-01T00:00:00.000Z');
  const source = {
    organizationId,
    triggerEvent: 'ORDER_COMPLETED' as const,
    sourceReference: orderId,
  };
  const member = { organizationId, userId: ITEST_ACTOR };
  const details = [7, 11].map((points) => ({ ruleId: id('RWR'), points, periodKey: '2026-03' }));
  const totalPoints = details.reduce((sum, item) => sum + item.points, 0);
  await asEconomic(organizationId, () =>
    prisma.transaction(async (tx) => {
      for (const { ruleId, points } of details) {
        await tx.rewardRule.create({
          data: {
            id: ruleId,
            organizationId,
            triggerEvent: source.triggerEvent,
            rewardType: 'POINTS',
            points,
            periodCap: 20,
            periodType: 'MONTH',
            validFrom: at,
            status: 'ACTIVE',
            createdBy: ITEST_ACTOR,
            updatedBy: ITEST_ACTOR,
            statusHistory: { create: { status: 'ACTIVE', effectiveAt: at } },
          },
        });
      }
      expect(
        await new PurchaseReservationRepository(tx).insert(
          [source, member.userId, at],
          id('EVT'),
          details,
        ),
      ).toBe(true);
      await tx.reward.createMany({
        data: details.map((detail) => ({
          ...source,
          ...member,
          ...detail,
          id: id('RWD'),
          occurredAt: at,
          grantedAt: at,
        })),
      });
      await tx.rewardBalance.upsert({
        where: { organizationId_userId: member },
        create: { ...member, totalPoints },
        update: { totalPoints: { increment: totalPoints } },
      });
    }),
  );
}

// Recreate the Nest graph, database client and checkpoint handle on every invocation.
async function page(
  directory: string,
  organizationId: string,
  limit: number,
  first?: Intercept,
): ReturnType<LocalPurchaseReversalRunner['runPage']> {
  const prisma = newPrisma();
  try {
    const env = {
      ...testEnv(['parts', 'rewards']),
      MARKETPLACE_SERVICE_URL: 'http://127.0.0.1:9',
      ECONOMIC_PURCHASE_REWARD_MODE: 'POINTS' as const,
    };
    const { rewards } = wire(prisma, env);
    if (first) {
      const real = rewards.reconcilePurchaseReversalInTransaction.bind(rewards);
      jest
        .spyOn(rewards, 'reconcilePurchaseReversalInTransaction')
        .mockImplementationOnce((tx, request) => first(() => real(tx, request)));
    }
    const module = await Test.createTestingModule({
      imports: [
        LocalIntegrationModule.registerPurchaseReversalCatchUp(env, {
          prisma,
          rewards,
          checkpoints: openPendingFixtureStore(directory),
        }),
      ],
    }).compile();
    try {
      return await asEconomic(organizationId, () =>
        module.get(LocalPurchaseReversalRunner).runPage({ organizationId, limit }),
      );
    } finally {
      await module.close();
    }
  } finally {
    await prisma.stop();
  }
}

async function observe(
  prisma: PrismaService,
  organizationId: string,
): Promise<(cases: Case[]) => Promise<void>> {
  const db = prisma.client;
  const where = { organizationId };
  // Prisma defers a read until awaited. Consume it under the payer's context,
  // including the initial snapshot taken before the first page is processed.
  const readBalance = async () =>
    db.rewardBalance.findFirstOrThrow({ where: { organizationId, userId: ITEST_ACTOR } });
  const originals = async () => ({
    grants: await db.reward.findMany({ where, orderBy: { id: 'asc' } }),
    wallets: await db.wallet.findMany({ where, orderBy: { id: 'asc' } }),
    journals: await db.journal.count({ where }),
    entries: await db.ledgerEntry.count({ where }),
  });
  const before = await asEconomic(organizationId, originals);
  const initialBalance = await asEconomic(organizationId, readBalance);
  return (cases) =>
    asEconomic(organizationId, async () => {
      expect(await originals()).toEqual(before);
      const orders = new Set(cases.map((item) => item.orderId));
      const expected = before.grants
        .filter((grant) => orders.has(grant.sourceReference))
        .map(({ sourceReference, ruleId, points }) => ({
          orderId: sourceReference,
          ruleId,
          points: -points,
        }));
      const offsets = await db.$queryRaw`
      SELECT source_reference AS "orderId", rule_id AS "ruleId", compensation_points AS points
        FROM reward_purchase_reservation_compensation_detail
       WHERE organization_id = ${organizationId} AND trigger_event = 'ORDER_COMPLETED'
    `;
      expect(offsets).toHaveLength(cases.length * 2);
      expect(offsets).toEqual(expect.arrayContaining(expected));
      const balance = await readBalance();
      if (cases.length === 0) expect(balance).toEqual(initialBalance);
      expect(balance.totalPoints).toBe(
        before.grants
          .filter((grant) => !orders.has(grant.sourceReference))
          .reduce((sum, grant) => sum + grant.points, 0),
      );
      expect(balance.lifetimeCreditMinor).toBe(0n);
      const audits = await db.outboxMessage.findMany({
        where: { organizationId, aggregateType: 'PurchaseRewardCompensation' },
      });
      expect(audits).toHaveLength(cases.length);
      for (const { reversalId } of cases) {
        expect(audits).toContainEqual(
          expect.objectContaining({
            aggregateId: reversalId,
            topic: AUDIT_TRAIL_TOPIC,
            eventName: AUDIT_EVENT_RECORDED,
            payload: expect.objectContaining({
              tenantId: organizationId,
              payload: expect.objectContaining({
                resourceId: reversalId,
                action: 'reward.purchase.compensate',
                actor: { type: 'SERVICE', id: SERVICE_NAME, roles: ['SYSTEM'] },
              }),
            }),
          }),
        );
      }
    });
}

export async function verifyPurchaseReversalRestart(
  prisma: PrismaService,
  payer: string,
  otherPayer: string,
  createCase: (buyer: string, grant: (orderId: string) => Promise<void>) => Promise<Case>,
): Promise<void> {
  const grant = (buyer: string): Promise<Case> =>
    createCase(buyer, (orderId) => seedGrants(prisma, buyer, orderId));
  const oldest = await grant(payer);
  const middle = await grant(payer);
  const newest = await grant(payer);
  await grant(otherPayer);
  const check = await observe(prisma, payer);
  const checkOther = await observe(prisma, otherPayer);
  const directory = createPendingFixtureDirectory();
  try {
    let rolledBack: string | undefined;
    const first = await page(directory, payer, 2, async (work) => {
      rolledBack = await work();
      throw new Error('injected failure before commit');
    });
    expect(rolledBack).toBe('COMPENSATED');
    expect(first).toEqual({
      checkpointed: true,
      nextCursor: { organizationId: payer, reversalId: middle.reversalId },
      results: [
        { reversalId: newest.reversalId, status: 'UPSTREAM_UNAVAILABLE' },
        { reversalId: middle.reversalId, status: 'COMPENSATED' },
      ],
    });
    await check([middle]);
    await expect(page(directory, payer, 2)).resolves.toEqual({
      checkpointed: true,
      nextCursor: null,
      results: [{ reversalId: oldest.reversalId, status: 'COMPENSATED' }],
    });
    await check([middle, oldest]);

    // Both independent transactions must have read the completed checkpoint before either writes.
    let arrivals = 0;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const overlap: Intercept = async (work) => {
      if (++arrivals === 2) release();
      await ready;
      return work();
    };
    const replay = () => page(directory, payer, 3, overlap).finally(release);
    const pages = await Promise.all([replay(), replay()]);
    expect(arrivals).toBe(2);
    expect(pages.map((result) => result.checkpointed).sort()).toEqual([false, true]);
    expect(pages.map((result) => result.results[0]?.status).sort()).toEqual([
      'ALREADY_COMPENSATED',
      'COMPENSATED',
    ]);
    for (const result of pages) {
      expect(result.nextCursor).toBeNull();
      expect(result.results.map((item) => item.reversalId)).toEqual([
        newest.reversalId,
        middle.reversalId,
        oldest.reversalId,
      ]);
      expect(result.results.slice(1).map((item) => item.status)).toEqual([
        'ALREADY_COMPENSATED',
        'ALREADY_COMPENSATED',
      ]);
    }
    await check([newest, middle, oldest]);
    await checkOther([]);
    await asEconomic(otherPayer, async () => {
      expect(openPendingFixtureStore(directory).read(otherPayer)).toBeNull();
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
