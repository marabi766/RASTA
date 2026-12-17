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

  async function createRule(
    owner: typeof member,
    points: number,
    trigger = triggerEvent,
  ): Promise<string> {
    const ruleId = `RWR_${ulid()}`;
    await asActor(owner, () =>
      prisma.client.rewardRule.create({
        data: {
          id: ruleId,
          label: `private-${ruleId}`,
          organizationId: owner.organizationId,
          triggerEvent: trigger,
          points,
          validFrom: at,
          createdBy: ITEST_ACTOR,
          updatedBy: ITEST_ACTOR,
        },
      }),
    );
    return ruleId;
  }

  async function seed(
    owner: typeof member,
    points: number,
    sourceReference = order(),
    trigger = triggerEvent,
    grantedAt = at,
    existingRuleId?: string,
  ): Promise<string> {
    const id = `RWD_${ulid()}`;
    const ruleId = existingRuleId ?? (await createRule(owner, points, trigger));
    await asActor(owner, async () => {
      await prisma.client.reward.create({
        data: {
          ...owner,
          id,
          ruleId,
          triggerEvent: trigger,
          points,
          sourceReference,
          periodKey: '2026-01',
          occurredAt: at,
          grantedAt,
        },
      });
    });
    return id;
  }

  try {
    const { rewards } = wire(prisma);
    const start = new Date('2026-01-15T20:30:00Z');
    const end = new Date('2026-01-16T20:30:00Z');
    const foreign = { ...member, organizationId: org.b };
    const localRule = await createRule(member, 7);
    // Legacy references can point outside the reader's visible rules. Only
    // the member's saved grants are authoritative for historical points.
    const hiddenRule = await createRule(foreign, 11);
    const before = await seed(
      member,
      5,
      order(),
      triggerEvent,
      new Date(start.getTime() - 1),
      localRule,
    );
    await seed(member, 7, sharedOrder, triggerEvent, start, localRule);
    await seed(member, 11, sharedOrder, triggerEvent, new Date(end.getTime() - 1), hiddenRule);
    const after = await seed(member, 19, order(), triggerEvent, end, hiddenRule);
    await seed(member, 13, order(), triggerEvent, at, localRule);
    await seed(member, 17, `USG_${ulid()}`, 'USAGE_RECORDED', start);
    const peer = { ...member, userId: `${ITEST_ACTOR}-PEER` };
    const peerId = await seed(peer, 101, sharedOrder, triggerEvent, start);
    const foreignId = await seed(foreign, 103, sharedOrder, triggerEvent, start);
    const peerOnly = order();
    const foreignOnly = order();
    await seed(peer, 101, peerOnly);
    await seed(foreign, 103, foreignOnly);
    await asActor(member, () =>
      prisma.client.rewardBalance.create({ data: { ...member, totalPoints: 72 } }),
    );

    const read = (cursor?: string) =>
      asActor(member, () => rewards.myRewards(1, cursor, triggerEvent));
    const first = await read();
    const second = await read(first.rewards[0]?.id);
    const last = await read(second.rewards[0]?.id);
    const fourth = await read(last.rewards[0]?.id);
    const fifth = await read(fourth.rewards[0]?.id);
    const pages = [first, second, last, fourth, fifth];
    expect(pages.map((page) => page.hasMore)).toEqual([true, true, true, true, false]);
    expect(
      pages.flatMap((page) => page.rewards.map((row) => row.points)).sort((a, b) => a - b),
    ).toEqual([5, 7, 11, 13, 19]);
    for (const page of pages) {
      expect(page.balance?.totalPoints).toBe(72);
      expect(page.purchaseSummary).toEqual({
        ...member,
        triggerEvent,
        grossPoints: 55,
        orderCount: 4,
        byRule: [
          { grossPoints: 30, grantCount: 2 },
          { grossPoints: 25, grantCount: 3 },
        ],
      });
    }
    const range = { grantedFrom: '2026-01-16', grantedThrough: '2026-01-16' };
    const filtered = (cursor?: string) =>
      asActor(member, () => rewards.myRewards(1, cursor, triggerEvent, range));
    const newer = await filtered();
    const older = await filtered(newer.rewards[0]?.id);
    expect([newer, older].map((page) => page.rewards.map((row) => row.points))).toEqual([
      [11],
      [7],
    ]);
    expect([newer.hasMore, older.hasMore]).toEqual([true, false]);
    for (const page of [newer, older]) {
      expect(page.balance?.totalPoints).toBe(72);
      expect(page.purchaseSummary).toEqual({
        ...member,
        triggerEvent,
        grossPoints: 18,
        orderCount: 1,
        byRule: [
          { grossPoints: 11, grantCount: 1 },
          { grossPoints: 7, grantCount: 1 },
        ],
      });
    }
    for (const id of [before, after, peerId, foreignId]) {
      await expect(filtered(id)).rejects.toThrow();
    }
    const siblings = pages
      .flatMap((page) => page.rewards)
      .filter((row) => row.sourceReference === sharedOrder);
    expect(siblings).toHaveLength(2);
    const lookup = (orderId: string) => asActor(member, () => rewards.lookupPurchase(orderId));
    for (const orderId of [order(), peerOnly, foreignOnly]) {
      expect(await lookup(orderId)).toEqual({ ...member, grantId: null });
    }
    const { grantId } = await lookup(sharedOrder);
    expect(grantId).toBe(siblings[0]?.id);
    if (!grantId) throw new Error('Expected an owned purchase grant');
    const purchase = await asActor(member, () => rewards.myPurchase(grantId));
    expect(purchase.grants.map((row) => row.points)).toEqual([11, 7]);
    expect(purchase).toMatchObject({ ...member, grossPoints: 18, totalPoints: 72 });
    for (const { id } of siblings) {
      const detail = await asActor(member, () => rewards.myPurchase(id));
      expect(detail.grants.map((row) => row.id)).toEqual(siblings.map((row) => row.id));
      expect(detail.grossPoints).toBe(18);
      expect(detail.totalPoints).toBe(72);
      expect(JSON.stringify(detail)).not.toContain(sharedOrder);
      for (const actor of [peer, foreign]) {
        await expect(asActor(actor, () => rewards.myPurchase(id))).rejects.toThrow(
          'Invalid purchase grant',
        );
      }
    }
    expect((await read()).balance?.totalPoints).toBe(72);
  } finally {
    await cleanup(prisma, [org.a, org.b]);
    await prisma.stop();
  }
});
