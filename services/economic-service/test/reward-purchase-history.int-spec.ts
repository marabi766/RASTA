import { ulid } from 'ulid';
import { asActor, cleanup, ITEST_ACTOR, newPrisma, tenants, wire } from './helpers';

it('counts every purchase grant but each member order once across cursor pages', async () => {
  const prisma = newPrisma();
  const org = tenants();
  const member = { organizationId: org.a, userId: ITEST_ACTOR };
  const triggerEvent = 'ORDER_COMPLETED';
  const at = new Date('2026-01-15T00:00:00Z');
  const order = () => `ORD_${ulid()}`;
  const sharedOrder = order();

  async function seed(
    owner: typeof member,
    points: number,
    sourceReference = order(),
    trigger = triggerEvent,
  ): Promise<void> {
    await asActor(owner, async () => {
      const ruleId = `RWR_${ulid()}`;
      await prisma.client.rewardRule.create({
        data: {
          id: ruleId,
          organizationId: owner.organizationId,
          triggerEvent: trigger,
          points,
          validFrom: at,
          createdBy: ITEST_ACTOR,
          updatedBy: ITEST_ACTOR,
        },
      });
      await prisma.client.reward.create({
        data: {
          ...owner,
          id: `RWD_${ulid()}`,
          ruleId,
          triggerEvent: trigger,
          points,
          sourceReference,
          periodKey: '2026-01',
          occurredAt: at,
          grantedAt: at,
        },
      });
    });
  }

  try {
    const { rewards } = wire(prisma);
    await seed(member, 7, sharedOrder);
    await seed(member, 11, sharedOrder);
    await seed(member, 13);
    await seed(member, 17, `USG_${ulid()}`, 'USAGE_RECORDED');
    await seed({ ...member, userId: `${ITEST_ACTOR}-PEER` }, 101);
    await seed({ ...member, organizationId: org.b }, 103);
    await asActor(member, () =>
      prisma.client.rewardBalance.create({ data: { ...member, totalPoints: 48 } }),
    );

    const read = (cursor?: string) =>
      asActor(member, () => rewards.myRewards(1, cursor, triggerEvent));
    const first = await read();
    const second = await read(first.rewards[0]?.id);
    const last = await read(second.rewards[0]?.id);
    const pages = [first, second, last];
    expect(pages.map((page) => page.hasMore)).toEqual([true, true, false]);
    expect(
      pages.flatMap((page) => page.rewards.map((row) => row.points)).sort((a, b) => a - b),
    ).toEqual([7, 11, 13]);
    for (const page of pages) {
      expect(page.balance?.totalPoints).toBe(48);
      expect(page.purchaseSummary).toEqual({
        ...member,
        triggerEvent,
        grossPoints: 31,
        orderCount: 2,
      });
    }
  } finally {
    await cleanup(prisma, [org.a, org.b]);
    await prisma.stop();
  }
});
