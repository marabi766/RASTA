import { randomUUID } from 'node:crypto';
import { ulid } from 'ulid';
import { Prisma } from '../src/generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../src/prisma/prisma.service';
import {
  asActor,
  cleanup,
  id as fixtureId,
  ITEST_ACTOR,
  newPrisma,
  ownerDatabaseUrl,
  tenants,
  wire,
} from './helpers';

it('lists only the latest owned purchase evaluations even before the first grant', async () => {
  const prisma = newPrisma();
  const { rewards } = wire(prisma);
  const org = tenants();
  const member = { organizationId: org.a, userId: ITEST_ACTOR };
  const foreign = { ...member, organizationId: org.b };
  const triggerEvent = 'ORDER_COMPLETED';
  const rule = `RWR_${ulid()}`;
  const instant = (day: number) => new Date(Date.UTC(2026, 0, day));
  const evaluation = (day: number) => ({
    organizationId: org.a,
    subjectUserId: member.userId,
    triggerEvent,
    sourceReference: `ORD_${ulid()}`,
    eventId: `EVT_${ulid()}`,
    origin: 'EVENT',
    outcome: 'EVALUATED',
    ruleIds: [rule, rule],
    occurredAt: instant(1),
    evaluatedAt: instant(day),
  });
  const noRule = { ...evaluation(7), outcome: 'NO_RULE' };
  try {
    await asActor(member, () =>
      prisma.client.rewardSourceEvaluation.createMany({
        data: [
          ...[1, 2, 3, 4, 5, 6].map(evaluation),
          noRule,
          { ...evaluation(8), subjectUserId: `${ITEST_ACTOR}-PEER` },
          { ...evaluation(9), ruleIds: [] },
          { ...evaluation(10), origin: 'BACKFILL', eventId: null },
          { ...evaluation(12), ruleIds: [rule, '\u00a0'] },
        ],
      }),
    );
    await asActor(foreign, () =>
      prisma.client.rewardSourceEvaluation.create({
        data: { ...evaluation(11), organizationId: org.b },
      }),
    );
    const page = await asActor(member, () =>
      rewards.myRewards(1, undefined, triggerEvent, { includeReservedPoints: 'true' }),
    );
    expect(page).toMatchObject({
      balance: null,
      outstandingSummary: { ...member, triggerEvent, orderCount: 6, outstandingPoints: null },
      rewards: [],
      purchaseSummary: { grossPoints: 0, orderCount: 0 },
    });
    expect(page.outstandingPurchases).toEqual(
      [6, 5, 4, 3, 2].map((day) => ({
        ...member,
        triggerEvent,
        outcome: 'EVALUATED',
        evaluatedAt: instant(day).toISOString(),
        outstandingRuleCount: 1,
        matchedGrantId: null,
        evaluationRef: expect.stringMatching(/^[a-f0-9]{64}$/),
      })),
    );
    const latest = page.outstandingPurchases?.[0];
    if (!latest?.evaluationRef) throw new Error('Expected recheck reference');
    const input = { evaluatedAt: latest.evaluatedAt, evaluationRef: latest.evaluationRef };
    expect(
      await asActor(member, () => rewards.lookupPurchase(noRule.sourceReference, true)),
    ).toEqual({
      ...member,
      grantId: null,
      evaluation: 'NO_RULE',
    });
    expect(await asActor(member, () => rewards.lookupPurchase(input))).toEqual({
      ...member,
      grantId: null,
      evaluation: 'EVALUATED',
      outstandingRuleCount: 1,
    });
    for (const actor of [foreign, { ...member, userId: ITEST_ACTOR + '-PEER' }]) {
      expect(await asActor(actor, () => rewards.lookupPurchase(input))).toEqual({
        ...actor,
        grantId: null,
      });
    }
  } finally {
    for (const actor of [member, foreign]) {
      await asActor(actor, () =>
        prisma.client.rewardSourceEvaluation.deleteMany({
          where: { organizationId: actor.organizationId, triggerEvent },
        }),
      );
    }
    await prisma.stop();
  }
});

// Reservation details are immutable. Keep history reads inside the fixture rollback.
function transactionHistory(
  prisma: ReturnType<typeof newPrisma>,
  tx: ReturnType<typeof newPrisma>['client'],
): ReturnType<typeof wire>['rewards'] {
  const scoped = new Proxy(prisma, {
    get(target, key, receiver): unknown {
      if (key !== 'client') return Reflect.get(target, key, receiver);
      return {
        $transaction: (read: (client: typeof tx) => Promise<unknown>) => read(tx),
      };
    },
  });
  return wire(scoped).rewards;
}

// Neither role may commit immutable fixture rows, even on an early return.
async function withDetailFixture(
  fixture: PrismaService,
  run: (tx: ExtendedPrismaClient) => Promise<void>,
): Promise<void> {
  const rollback = new Error('rollback purchase detail fixture');
  await expect(
    fixture.transaction(async (tx) => {
      await run(tx);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
}

async function seedAppliedReversal(
  tx: ExtendedPrismaClient,
  schemaName: string,
  buyer: string,
  supplier: string,
  orderId: string,
): Promise<void> {
  const transaction = fixtureId('TXN');
  const settlement = fixtureId('STL');
  const journal = fixtureId('JRN');
  const gross = 10n;
  const fee = 1n;
  const net = gross - fee;
  // The SQL identifier consists solely of a fixed prefix and locally generated hex.
  const schema = Prisma.raw(schemaName);
  await tx.$executeRaw`CREATE SCHEMA ${schema}`;
  await tx.$executeRaw`CREATE TABLE ${schema}."transaction" AS TABLE public."transaction" WITH NO DATA`;
  await tx.$executeRaw`CREATE TABLE ${schema}.settlement AS TABLE public.settlement WITH NO DATA`;
  await tx.$executeRaw`CREATE TABLE ${schema}.settlement_reversal AS TABLE public.settlement_reversal WITH NO DATA`;
  await tx.$executeRaw`CREATE TABLE ${schema}.journal AS TABLE public.journal WITH NO DATA`;
  await tx.$executeRaw`
    INSERT INTO ${schema}."transaction" (id, organization_id, counterparty_organization_id, source_type,
      source_reference, transaction_type, business_line, status, gross_amount_minor,
      commission_amount_minor, net_amount_minor, currency)
    VALUES (${transaction}, ${buyer}, ${supplier}, 'ORDER', ${orderId}, 'MARKETPLACE_ORDER', 'PARTS',
            'REVERSED', ${gross}, ${fee}, ${net}, 'IRR')
  `;
  await tx.$executeRaw`
    INSERT INTO ${schema}.settlement (id, organization_id, transaction_id, payer_organization_id,
      payee_organization_id, gross_amount_minor, commission_amount_minor, net_amount_minor, currency)
    VALUES (${settlement}, ${buyer}, ${transaction}, ${buyer}, ${supplier}, ${gross}, ${fee}, ${net}, 'IRR')
  `;
  await tx.$executeRaw`
    INSERT INTO ${schema}.journal (id, organization_id, transaction_id, journal_type)
    VALUES (${journal}, ${buyer}, ${transaction}, 'SETTLEMENT_REVERSAL')
  `;
  await tx.$executeRaw`
    INSERT INTO ${schema}.settlement_reversal (id, organization_id, transaction_id, settlement_id,
      status, gross_minor, commission_minor, net_minor, journal_id)
    VALUES (${fixtureId('SRV')}, ${buyer}, ${transaction}, ${settlement}, 'APPLIED',
            ${gross}, ${fee}, ${net}, ${journal})
  `;
  await tx.$queryRaw`SELECT set_config('search_path', ${schemaName + ', public'}, true)`;
}

it('keeps six frozen purchases across both cursors and subtracts each posted rule once', async () => {
  const prisma = newPrisma();
  const member = { organizationId: tenants().a, userId: ITEST_ACTOR };
  const { organizationId, userId } = member;
  const triggerEvent = 'ORDER_COMPLETED';
  const at = new Date('2026-01-15T00:00:00Z');
  const firstRule = 'RWR_' + ulid();
  const secondRule = 'RWR_' + ulid();
  const orders = Array.from({ length: 6 }, () => 'ORD_' + ulid());
  const oldest = orders[0]!;
  const rollback = new Error('rollback outstanding fixture');
  try {
    await expect(
      asActor(member, () =>
        prisma.transaction(async (tx) => {
          const history = transactionHistory(prisma, tx);
          await tx.rewardRule.createMany({
            data: [firstRule, secondRule].map((id) => ({
              id,
              organizationId,
              label: 'private-' + id,
              triggerEvent,
              points: 15,
              validFrom: at,
              createdBy: userId,
              updatedBy: userId,
            })),
          });
          await tx.rewardBalance.create({ data: { ...member, totalPoints: 0 } });
          const evaluation = (sourceReference: string, index: number) => ({
            organizationId,
            subjectUserId: userId,
            triggerEvent,
            sourceReference,
            eventId: 'EVT_' + ulid(),
            origin: 'EVENT',
            outcome: 'EVALUATED',
            occurredAt: at,
            evaluatedAt: new Date(at.getTime() + index * 1000),
            ruleIds: [firstRule, secondRule, firstRule],
          });
          await tx.rewardSourceEvaluation.createMany({ data: orders.map(evaluation) });
          // Only the sixth order, hidden on the next page, lacks one frozen amount.
          await tx.$executeRaw`
            INSERT INTO reward_purchase_reservation_detail
              (organization_id, trigger_event, source_reference, rule_id, points, period_key)
            SELECT e.organization_id, e.trigger_event, e.source_reference, f.rule_id, f.points, '2026-01'
            FROM reward_source_evaluation e
            CROSS JOIN (VALUES (${firstRule}::text, 7), (${secondRule}::text, 5)) AS f(rule_id, points)
            WHERE e.organization_id = ${organizationId} AND e.subject_user_id = ${userId}
              AND e.trigger_event = ${triggerEvent}
              AND (e.source_reference <> ${oldest} OR f.rule_id <> ${firstRule})
          `;
          const read = (outstandingCursor?: string) =>
            history.myRewards(1, undefined, triggerEvent, {
              includeReservedPoints: 'true',
              ...(outstandingCursor ? { outstandingCursor } : {}),
            });
          expect((await read()).outstandingSummary).toEqual({
            ...member,
            triggerEvent,
            orderCount: 6,
            outstandingPoints: null,
          });
          await tx.$executeRaw`
            INSERT INTO reward_purchase_reservation_detail
              (organization_id, trigger_event, source_reference, rule_id, points, period_key)
            VALUES (${organizationId}, ${triggerEvent}, ${oldest}, ${firstRule}, 7, '2026-01')
          `;
          const first = await read();
          expect(first.outstandingSummary).toEqual({
            ...member,
            triggerEvent,
            orderCount: 6,
            outstandingPoints: 72,
          });
          expect(first.outstandingPurchases).toHaveLength(5);
          expect(first.nextOutstandingCursor).toBeDefined();
          const tail = await read(first.nextOutstandingCursor);
          expect(tail.outstandingPurchases).toHaveLength(1);
          expect(tail.outstandingSummary).toEqual(first.outstandingSummary);

          async function post(
            sourceReference: string,
            ruleId: string,
            points: number,
          ): Promise<number> {
            const { count } = await tx.reward.createMany({
              data: [
                {
                  ...member,
                  id: 'RWD_' + ulid(),
                  ruleId,
                  sourceReference,
                  points,
                  triggerEvent,
                  periodKey: '2026-01',
                  occurredAt: at,
                  grantedAt: at,
                },
              ],
              skipDuplicates: true,
            });
            if (count)
              await tx.rewardBalance.updateMany({
                where: member,
                data: { totalPoints: { increment: points } },
              });
            return count;
          }
          expect(await post(oldest, firstRule, 7)).toBe(1);
          const partial = await read(first.nextOutstandingCursor);
          expect(partial).toMatchObject({
            balance: { totalPoints: 7 },
            outstandingSummary: { orderCount: 6, outstandingPoints: 65 },
            outstandingPurchases: [{ outstandingRuleCount: 1 }],
          });
          expect(await post(oldest, firstRule, 7)).toBe(0);
          expect(await read()).toMatchObject({
            balance: { totalPoints: 7 },
            outstandingSummary: partial.outstandingSummary,
          });
          expect(await post(oldest, secondRule, 5)).toBe(1);
          expect(await read()).toMatchObject({
            balance: { totalPoints: 12 },
            outstandingSummary: { orderCount: 5, outstandingPoints: 60 },
          });
          expect(await post(orders[1]!, firstRule, 7)).toBe(1);
          const grants = await read();
          expect(grants.nextCursor).toBeDefined();
          const next = await history.myRewards(1, grants.nextCursor, triggerEvent, {
            includeReservedPoints: 'true',
          });
          expect(next.outstandingSummary).toMatchObject({ orderCount: 5, outstandingPoints: 53 });
          expect(next.outstandingSummary).toEqual(grants.outstandingSummary);

          // Interleave six purchases per status. Order zero is already complete.
          const more = Array.from({ length: 7 }, () => 'ORD_' + ulid());
          await tx.rewardSourceEvaluation.createMany({
            data: more.map((id, i) => evaluation(id, orders.length + i)),
          });
          orders.push(...more);
          for (const index of [3, 5, 7, 9, 11])
            expect(await post(orders[index]!, firstRule, 7)).toBe(1);
          const page = async (
            outstandingStatus: 'partial' | 'unposted',
            indices: number[],
            outstandingCursor?: string,
          ): Promise<string | undefined> => {
            const result = await history.myRewards(1, undefined, triggerEvent, {
              outstandingStatus,
              outstandingCursor,
              includeReservedPoints: 'true',
            });
            expect(result.outstandingSummary).toMatchObject({
              orderCount: 12,
              outstandingPoints: null,
            });
            expect(result.outstandingPurchases).toMatchObject(
              indices.map((index) => ({
                evaluatedAt: new Date(at.getTime() + index * 1000).toISOString(),
                outstandingRuleCount: outstandingStatus === 'partial' ? 1 : 2,
                matchedGrantId: outstandingStatus === 'partial' ? expect.any(String) : null,
              })),
            );
            return result.nextOutstandingCursor;
          };
          const unpostedCursor = await page('unposted', [12, 10, 8, 6, 4]);
          const partialCursor = await page('partial', [11, 9, 7, 5, 3]);
          expect(unpostedCursor).toBeDefined();
          expect(partialCursor).toBeDefined();
          expect(await page('partial', [1], partialCursor)).toBeUndefined();
          // The boundary remains usable after its purchase moves into the other list.
          expect(await post(orders[4]!, firstRule, 7)).toBe(1);
          expect(await page('unposted', [2], unpostedCursor)).toBeUndefined();
          expect(await page('unposted', [12, 10, 8, 6, 2])).toBeUndefined();
          const moved = await page('partial', [11, 9, 7, 5, 4]);
          expect(await page('partial', [3, 1], moved)).toBeUndefined();
          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  } finally {
    await prisma.stop();
  }
});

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
    id = `RWD_${ulid()}`,
  ): Promise<string> {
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
    const before = await seed(member, 5, sharedOrder, triggerEvent, new Date(start.getTime() - 1));
    const sibling = await seed(member, 7, sharedOrder, triggerEvent, start, localRule);
    const tied = new Date(end.getTime() - 1);
    const head = await seed(
      member,
      11,
      sharedOrder,
      triggerEvent,
      tied,
      hiddenRule,
      `RWD_${ulid(end.getTime())}`,
    );
    const unknownOrder = order();
    const after = await seed(member, 19, unknownOrder, triggerEvent, end, hiddenRule);
    const otherOrder = order();
    const other = await seed(
      member,
      13,
      otherOrder,
      triggerEvent,
      tied,
      localRule,
      `RWD_${ulid(tied.getTime())}`,
    );
    await seed(member, 17, `USG_${ulid()}`, 'USAGE_RECORDED', start);
    const peer = { ...member, userId: `${ITEST_ACTOR}-PEER` };
    const peerRule = await createRule(peer, 101);
    const peerId = await seed(peer, 101, sharedOrder, triggerEvent, start, peerRule);
    const foreignRule = await createRule(foreign, 103);
    const foreignId = await seed(foreign, 103, sharedOrder, triggerEvent, start, foreignRule);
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
    const second = await read(first.nextCursor);
    const last = await read(second.nextCursor);
    const pages = [first, second, last];
    expect(pages.map((page) => page.nextCursor)).toEqual([after, head, undefined]);
    expect(pages.map((page) => page.rewards.map((row) => row.points))).toEqual([
      [19],
      [11, 7, 5],
      [13],
    ]);
    expect(
      new Set(pages.flatMap((page) => page.rewards.map((row) => row.sourceReference))).size,
    ).toBe(3);
    const ordinary = (cursor?: string) => asActor(member, () => rewards.myRewards(1, cursor));
    const ordinaryFirst = await ordinary();
    const ordinarySecond = await ordinary(ordinaryFirst.nextCursor);
    const ordinaryThird = await ordinary(ordinarySecond.nextCursor);
    expect(
      [ordinaryFirst, ordinarySecond, ordinaryThird].map((page) =>
        page.rewards.map((row) => row.id),
      ),
    ).toEqual([[after], [head], [other]]);
    for (const page of pages) {
      expect(page.balance?.totalPoints).toBe(72);
      expect(page.purchaseSummary).toEqual({
        ...member,
        triggerEvent,
        grossPoints: 55,
        orderCount: 3,
        byRule: [
          { ruleGrantId: [head, after].sort()[0], grossPoints: 30, grantCount: 2 },
          { ruleGrantId: [other, sibling].sort()[0], grossPoints: 20, grantCount: 2 },
          { ruleGrantId: before, grossPoints: 5, grantCount: 1 },
        ],
      });
    }
    const range = { grantedFrom: '2026-01-16', grantedThrough: '2026-01-16' };
    const filtered = (cursor?: string) =>
      asActor(member, () => rewards.myRewards(1, cursor, triggerEvent, range));
    const newer = await filtered();
    const older = await filtered(newer.nextCursor);
    expect([newer, older].map((page) => page.rewards.map((row) => row.points))).toEqual([
      [11, 7],
      [13],
    ]);
    expect(newer.nextCursor).toBe(head);
    expect([newer.hasMore, older.hasMore]).toEqual([true, false]);
    for (const page of [newer, older]) {
      expect(page.balance?.totalPoints).toBe(72);
      expect(page.purchaseSummary).toEqual({
        ...member,
        triggerEvent,
        grossPoints: 31,
        orderCount: 2,
        byRule: [
          { ruleGrantId: [other, sibling].sort()[0], grossPoints: 20, grantCount: 2 },
          { ruleGrantId: head, grossPoints: 11, grantCount: 1 },
        ],
      });
    }
    for (const id of [before, after, sibling, peerId, foreignId]) {
      await expect(filtered(id)).rejects.toThrow();
    }
    const selected = newer.purchaseSummary?.byRule[0];
    if (!selected) throw new Error('Expected the highest purchase subtotal');
    const drill = (ruleGrantId: string, cursor?: string) =>
      asActor(member, () => rewards.myRewards(1, cursor, triggerEvent, { ...range, ruleGrantId }));
    const firstMatch = await drill(selected.ruleGrantId);
    expect(firstMatch.nextCursor).toBe(other);
    const lastMatch = await drill(selected.ruleGrantId, firstMatch.nextCursor);
    expect(lastMatch.nextCursor).toBeUndefined();
    expect([firstMatch, lastMatch].map((page) => page.rewards.map((row) => row.id))).toEqual([
      [other],
      [sibling],
    ]);
    for (const page of [firstMatch, lastMatch]) {
      expect(page.balance?.totalPoints).toBe(72);
      expect(page.purchaseSummary).toEqual({
        ...member,
        triggerEvent,
        grossPoints: 20,
        orderCount: 2,
        byRule: [selected],
      });
    }
    const narrowed = await drill(after);
    expect(narrowed.rewards.map((row) => row.id)).toEqual([head]);
    expect(narrowed.purchaseSummary).toMatchObject({
      grossPoints: 11,
      orderCount: 1,
      byRule: [{ ruleGrantId: after }],
    });
    expect((await drill(before)).purchaseSummary).toMatchObject({
      grossPoints: 0,
      orderCount: 0,
      byRule: [],
    });
    await expect(drill(selected.ruleGrantId, head)).rejects.toThrow();
    for (const id of [peerId, foreignId])
      await expect(drill(id)).rejects.toThrow('Invalid purchase grant');
    for (const actor of [peer, foreign]) {
      await expect(
        asActor(actor, () =>
          rewards.myRewards(1, undefined, triggerEvent, { ruleGrantId: selected.ruleGrantId }),
        ),
      ).rejects.toThrow('Invalid purchase grant');
    }
    const siblings = pages
      .flatMap((page) => page.rewards)
      .filter((row) => row.sourceReference === sharedOrder);
    expect(siblings).toHaveLength(3);
    const lookup = (orderId: string) => asActor(member, () => rewards.lookupPurchase(orderId));
    for (const orderId of [order(), peerOnly, foreignOnly]) {
      expect(await lookup(orderId)).toEqual({ ...member, grantId: null });
    }
    const legacy = await lookup(sharedOrder);
    expect(legacy).toEqual({ ...member, grantId: head });
    const { grantId } = legacy;
    expect(grantId).toBe(siblings[0]?.id);
    if (!grantId) throw new Error('Expected an owned purchase grant');
    const purchase = await asActor(member, () => rewards.myPurchase(grantId));
    expect(purchase.grants.map((row) => row.points)).toEqual([11, 7, 5]);
    for (const grant of purchase.grants) expect(grant).not.toHaveProperty('matchesEvaluation');
    expect(purchase).toMatchObject({ ...member, grossPoints: 23, totalPoints: 72 });
    for (const { id } of siblings) {
      const detail = await asActor(member, () => rewards.myPurchase(id));
      expect(detail.grants.map((row) => row.id)).toEqual(siblings.map((row) => row.id));
      expect(detail.grossPoints).toBe(23);
      expect(detail.totalPoints).toBe(72);
      expect(JSON.stringify(detail)).not.toContain(sharedOrder);
      for (const actor of [peer, foreign]) {
        await expect(asActor(actor, () => rewards.myPurchase(id))).rejects.toThrow(
          'Invalid purchase grant',
        );
        await expect(asActor(actor, () => rewards.myPurchase(id, true))).rejects.toThrow(
          'Invalid purchase grant',
        );
      }
    }
    expect((await read()).balance?.totalPoints).toBe(72);

    // The peer's posted grant cannot satisfy this member's frozen rule.
    const sharedSource = {
      organizationId: member.organizationId,
      triggerEvent,
      sourceReference: sharedOrder,
    };
    await asActor(member, () =>
      prisma.client.rewardSourceEvaluation.create({
        data: {
          ...sharedSource,
          origin: 'EVENT',
          outcome: 'EVALUATED',
          eventId: `EVT_${ulid()}`,
          subjectUserId: member.userId,
          occurredAt: at,
          ruleIds: [localRule, peerRule],
        },
      }),
    );
    try {
      expect(await lookup(sharedOrder)).toEqual({ ...member, grantId: sibling });
      const mixed = await asActor(member, () => rewards.myPurchase(grantId));
      expect((await read()).outstandingPurchases).toMatchObject([
        { matchedGrantId: sibling, outstandingRuleCount: 1 },
      ]);
      expect(mixed).toMatchObject({
        grossPoints: 23,
        totalPoints: 72,
        outstandingRuleCount: 1,
        grants: [
          { id: head, matchesEvaluation: false },
          { id: sibling, matchesEvaluation: true },
          { id: before, matchesEvaluation: false },
        ],
      });
      expect(mixed.grants[1]).not.toHaveProperty('matchesReservationPoints');
      expect(await asActor(member, () => rewards.myPurchase(grantId, true))).toEqual(mixed);
      for (const privateId of [peerId, peerRule, localRule, hiddenRule, sharedOrder])
        expect(JSON.stringify(mixed)).not.toContain(privateId);
    } finally {
      await asActor(member, () =>
        prisma.client.rewardSourceEvaluation.deleteMany({ where: sharedSource }),
      );
    }

    const detail = () => asActor(member, () => rewards.myPurchase(other));
    expect(await detail()).not.toHaveProperty('outstandingRuleCount');
    const nextRule = await createRule(member, 15);
    const source = {
      organizationId: member.organizationId,
      triggerEvent,
      sourceReference: otherOrder,
    };
    await asActor(member, () =>
      prisma.client.rewardSourceEvaluation.create({
        data: {
          ...source,
          origin: 'EVENT',
          outcome: 'EVALUATED',
          eventId: `EVT_${ulid()}`,
          subjectUserId: member.userId,
          occurredAt: at,
          evaluatedAt: at,
          ruleIds: [localRule, nextRule],
        },
      }),
    );
    try {
      const partial = await detail();
      expect(await read()).toMatchObject({
        balance: { totalPoints: 72 },
        outstandingPurchases: [{ matchedGrantId: other, outstandingRuleCount: 1 }],
      });
      expect(partial).toMatchObject({ grossPoints: 13, totalPoints: 72, outstandingRuleCount: 1 });
      expect(await detail()).toEqual(partial);
      const next = await seed(member, 5, otherOrder, triggerEvent, end, nextRule);
      await asActor(member, () =>
        prisma.client.rewardBalance.update({
          where: { organizationId_userId: member },
          data: { totalPoints: { increment: 5 } },
        }),
      );
      const complete = await detail();
      expect(await read()).toMatchObject({
        balance: { totalPoints: 77 },
        outstandingPurchases: [],
      });
      expect(complete).toMatchObject({ grossPoints: 18, totalPoints: 77, outstandingRuleCount: 0 });
      expect(await asActor(member, () => rewards.myPurchase(next))).toEqual(complete);
      const differences = { discrepancy: 'points' } as const;
      // Even an evaluated purchase has no proven difference without frozen amounts.
      for (const discrepancy of ['points', 'shortfall', 'excess'] as const) {
        expect(
          await asActor(member, () =>
            rewards.myRewards(1, undefined, triggerEvent, { discrepancy }),
          ),
        ).toMatchObject({ rewards: [], purchaseSummary: { grossPoints: 0, orderCount: 0 } });
      }

      // Detail is immutable. Bind the read to the fixture transaction and roll it back.
      const outsideRule = await createRule(member, 3);
      const schemaName = 'history_' + randomUUID().replaceAll('-', '');
      const pendingOrder = order();
      // Preserve the full runtime-role pass. Only the independent rollback
      // fixture that shadows settlement tables needs the database owner.
      const exercise = (fixture: typeof prisma, withReversal: boolean) =>
        asActor(member, () =>
          withDetailFixture(fixture, async (tx) => {
            const matchingOrder = order();
            const shortOrder = order();
            const incompleteOrder = order();
            const pendingAt = new Date('2026-01-16T00:00:00Z');
            const malformedOrder = order();
            const matchingGrant = await tx.reward.create({
              data: {
                ...member,
                id: `RWD_${ulid()}`,
                triggerEvent,
                ruleId: localRule,
                sourceReference: matchingOrder,
                points: 7,
                periodKey: '2026-01',
                occurredAt: at,
                grantedAt: new Date(end.getTime() + 1000),
              },
            });
            // Same order key as the member, but different owners of the evidence.
            for (const [actor, sourceReference, ruleIds] of [
              [member, matchingOrder, [localRule, nextRule]],
              [member, shortOrder, [localRule]],
              [member, incompleteOrder, [localRule, nextRule, foreignRule]],
              [member, pendingOrder, [nextRule, localRule, nextRule]],
              [member, unknownOrder, []],
              [member, malformedOrder, [localRule, '\u00a0']],
              [peer, sharedOrder, [peerRule, localRule]],
              [foreign, sharedOrder, [foreignRule, hiddenRule]],
            ] as const) {
              await asActor(actor, () =>
                tx.rewardSourceEvaluation.create({
                  data: {
                    organizationId: actor.organizationId,
                    subjectUserId: actor.userId,
                    triggerEvent,
                    sourceReference,
                    ruleIds: [...ruleIds],
                    eventId: `EVT_${ulid()}`,
                    origin: 'EVENT',
                    outcome: 'EVALUATED',
                    occurredAt: at,
                    evaluatedAt: sourceReference === pendingOrder ? pendingAt : at,
                  },
                }),
              );
            }
            await tx.$executeRaw`
              INSERT INTO reward_purchase_reservation_detail
                (organization_id, trigger_event, source_reference, rule_id, points, period_key)
              VALUES
                (${org.a}, ${triggerEvent}, ${matchingOrder}, ${localRule}, 7, '2026-01'),
                (${org.a}, ${triggerEvent}, ${matchingOrder}, ${nextRule}, 5, '2026-01'),
                (${org.a}, ${triggerEvent}, ${shortOrder}, ${localRule}, 7, '2026-01'),
                (${org.a}, ${triggerEvent}, ${incompleteOrder}, ${nextRule}, 5, '2026-01'),
                (${org.a}, ${triggerEvent}, ${incompleteOrder}, ${foreignRule}, 1, '2026-01'),
                (${org.a}, ${triggerEvent}, ${pendingOrder}, ${nextRule}, 15, '2026-01'),
                (${org.a}, ${triggerEvent}, ${sharedOrder}, ${peerRule}, 1, '2026-01'),
                (${org.a}, ${triggerEvent}, ${sharedOrder}, ${localRule}, 1, '2026-01'),
                (${org.b}, ${triggerEvent}, ${sharedOrder}, ${foreignRule}, 1, '2026-01'),
                (${org.b}, ${triggerEvent}, ${sharedOrder}, ${hiddenRule}, 1, '2026-01'),
                (${org.a}, ${triggerEvent}, ${otherOrder}, ${localRule}, 7, '2026-01'),
                (${org.a}, ${triggerEvent}, ${otherOrder}, ${nextRule}, 5, '2026-01')
            `;
            const history = transactionHistory(fixture, tx);
            const before = await history.myRewards(1, undefined, triggerEvent);
            expect(before.balance?.totalPoints).toBe(77);
            const pending = before.outstandingPurchases?.find(
              (row) => row.evaluatedAt === pendingAt.toISOString(),
            );
            if (!pending?.evaluationRef) throw new Error('Expected pending purchase reference');
            const recheck = {
              evaluatedAt: pending.evaluatedAt,
              evaluationRef: pending.evaluationRef,
            };
            const counted = {
              ...member,
              grantId: null,
              evaluation: 'EVALUATED',
              outstandingRuleCount: 2,
            };
            expect(await history.lookupPurchase(pendingOrder, true)).toEqual(counted);
            expect(await history.lookupPurchase(recheck, true)).toEqual(counted);
            await tx.$executeRaw`
              INSERT INTO reward_purchase_reservation_detail
                (organization_id, trigger_event, source_reference, rule_id, points, period_key)
              VALUES (${org.a}, ${triggerEvent}, ${pendingOrder}, ${localRule}, 5, '2026-01')
            `;
            for (const input of [pendingOrder, recheck]) {
              expect(await history.lookupPurchase(input, true)).toEqual({
                ...counted,
                outstandingPoints: 20,
              });
              for (const actor of [peer, foreign]) {
                expect(await asActor(actor, () => history.lookupPurchase(input, true))).toEqual({
                  ...actor,
                  grantId: null,
                });
              }
            }
            expect(await history.myRewards(1, undefined, triggerEvent)).toEqual(before);
            // nextRule is configured for 15, but only 5 survived the cap at evaluation.
            expect(await history.myPurchase(matchingGrant.id, true)).toMatchObject({
              grossPoints: 7,
              totalPoints: 77,
              reservationShortfallPoints: 0,
              reservationExcessPoints: 0,
              outstandingRuleCount: 1,
              outstandingPoints: 5,
            });
            const filtered = await history.myRewards(1, undefined, triggerEvent, differences);
            expect(filtered.rewards.map(({ id }) => id)).toEqual([next, other]);
            expect(filtered.purchaseSummary).toMatchObject({ grossPoints: 18, orderCount: 1 });
            expect(filtered.nextCursor).toBeUndefined();
            expect(filtered).not.toHaveProperty('outstandingPurchases');
            const posted = await history.myPurchase(next);
            expect(posted).toEqual({
              ...complete,
              grants: complete.grants.map((grant) => ({
                ...grant,
                matchesReservationPoints: grant.id === next,
              })),
            });
            expect(await history.myPurchase(next, true)).toEqual({
              ...posted,
              reservationShortfallPoints: 0,
              reservationExcessPoints: 6,
              outstandingPoints: 0,
              grants: posted.grants.map((grant) => ({
                ...grant,
                reservedPoints: grant.id === next ? 5 : 7,
              })),
            });
            const extraGrant = (sourceReference: string) => ({
              ...member,
              id: `RWD_${ulid()}`,
              ruleId: outsideRule,
              triggerEvent,
              sourceReference,
              points: 3,
              periodKey: '2026-01',
              occurredAt: at,
              grantedAt: at,
            });
            await tx.reward.create({ data: extraGrant(malformedOrder) });
            // Foreign grants on an owned source must not qualify it either.
            for (const [actor, ruleId] of [
              [peer, peerRule],
              [foreign, foreignRule],
            ] as const) {
              await asActor(actor, () =>
                tx.reward.create({ data: { ...extraGrant(matchingOrder), ...actor, ruleId } }),
              );
            }
            const outside = { discrepancy: 'evaluation' } as const;
            const page = (cursor?: string) => history.myRewards(1, cursor, triggerEvent, outside);
            expect(await page()).toMatchObject({
              rewards: [],
              purchaseSummary: { grossPoints: 0, orderCount: 0 },
            });
            // Only older siblings fall outside the evaluation. Neither has a reservation.
            const oldest = extraGrant(otherOrder);
            await tx.reward.createMany({ data: [extraGrant(matchingOrder), oldest] });
            const first = await page();
            expect(first.rewards.map((row) => row.sourceReference)).toEqual([
              matchingOrder,
              matchingOrder,
            ]);
            expect(first.nextCursor).toBe(first.rewards[0]?.id);
            expect(first.purchaseSummary).toMatchObject({ grossPoints: 31, orderCount: 2 });
            const last = await page(first.nextCursor);
            expect(last.rewards.map((row) => row.id)).toEqual([next, other, oldest.id]);
            expect(last.nextCursor).toBeUndefined();
            expect(last.purchaseSummary).toEqual(first.purchaseSummary);
            expect(last.balance?.totalPoints).toBe(77);
            expect(await history.myPurchase(next)).toMatchObject({
              grossPoints: 21,
              totalPoints: 77,
              grants: [
                { id: next, matchesEvaluation: true },
                { id: other, matchesEvaluation: true },
                { id: oldest.id, matchesEvaluation: false },
              ],
            });
            const narrowed = await history.myRewards(1, undefined, triggerEvent, {
              ...outside,
              ruleGrantId: next,
            });
            expect(narrowed.rewards.map((row) => row.id)).toEqual([next]);
            expect(narrowed.purchaseSummary).toMatchObject({ grossPoints: 5, orderCount: 1 });

            // The owned grant lacks detail. Only another member and another tenant
            // have grants matching these frozen amounts, one below and one above.
            for (const [actor, ruleId] of [
              [member, localRule],
              [peer, nextRule],
              [foreign, foreignRule],
            ] as const) {
              await asActor(actor, () =>
                tx.reward.create({ data: { ...extraGrant(incompleteOrder), ...actor, ruleId } }),
              );
            }
            // The two grants offset exactly against the frozen 5 and 15 points.
            const above = { ...extraGrant(pendingOrder), ruleId: localRule, points: 10 };
            const below = { ...extraGrant(pendingOrder), ruleId: nextRule, points: 10 };
            const short = { ...extraGrant(shortOrder), ruleId: localRule, points: 4 };
            await tx.reward.createMany({
              data: [
                { ...above, grantedAt: new Date(end.getTime() + 2000) },
                { ...below, grantedAt: new Date(end.getTime() + 1000) },
                { ...short, grantedAt: new Date(end.getTime() + 3000) },
              ],
            });
            expect(await history.myPurchase(above.id, true)).toMatchObject({
              grossPoints: 20,
              totalPoints: 77,
              reservationShortfallPoints: 5,
              reservationExcessPoints: 5,
              outstandingPoints: 0,
            });
            for (const [discrepancy, firstIds, lastIds, grossPoints] of [
              ['shortfall', [short.id], [above.id, below.id], 24],
              ['excess', [above.id, below.id], [next, other, oldest.id], 41],
            ] as const) {
              const readPage = (cursor?: string) =>
                history.myRewards(1, cursor, triggerEvent, { discrepancy });
              const firstPage = await readPage();
              expect(firstPage.rewards.map(({ id }) => id)).toEqual(firstIds);
              expect(firstPage.nextCursor).toBe(firstIds[0]);
              expect(firstPage.purchaseSummary).toMatchObject({ grossPoints, orderCount: 2 });
              const lastPage = await readPage(firstPage.nextCursor);
              expect(lastPage.rewards.map(({ id }) => id)).toEqual(lastIds);
              expect(lastPage.nextCursor).toBeUndefined();
              expect(lastPage.purchaseSummary).toEqual(firstPage.purchaseSummary);
              expect(lastPage.balance?.totalPoints).toBe(77);
            }

            // A newer legacy grant must not mask the reversal of the newest frozen grant.
            if (withReversal) {
              await seedAppliedReversal(tx, schemaName, org.a, org.c, pendingOrder);
            }
            await tx.reward.create({
              data: { ...extraGrant(pendingOrder), grantedAt: new Date(end.getTime() + 4000) },
            });
            for (const input of [pendingOrder, recheck]) {
              const expected = {
                ...member,
                grantId: above.id,
                ...(withReversal ? { reversal: { status: 'APPLIED', hasPendingCase: false } } : {}),
              };
              expect(await history.lookupPurchase(input)).toEqual(expected);
              expect(await history.lookupPurchase(input)).toEqual(expected);
              for (const actor of [peer, foreign]) {
                expect(await asActor(actor, () => history.lookupPurchase(input))).toEqual({
                  ...actor,
                  grantId: null,
                });
              }
            }
          }),
        );
      await exercise(prisma, false);
      expect(await lookup(pendingOrder)).toEqual({ ...member, grantId: null });
      const fixture = new PrismaService(ownerDatabaseUrl());
      try {
        await exercise(fixture, true);
      } finally {
        await fixture.stop();
      }
      expect(await lookup(pendingOrder)).toEqual({ ...member, grantId: null });
      expect(
        await prisma.client
          .$queryRaw`SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = ${schemaName}`,
      ).toEqual([]);

      // Six grantless orders and one partially rewarded order tie with the
      // completed order above. Mirror their keys under the same user in B.
      const openOrders = [sharedOrder, ...Array.from({ length: 6 }, order)];
      try {
        for (const actor of [member, foreign]) {
          await asActor(actor, () =>
            prisma.client.rewardSourceEvaluation.createMany({
              data: openOrders.map((sourceReference) => ({
                organizationId: actor.organizationId,
                subjectUserId: actor.userId,
                triggerEvent,
                sourceReference,
                origin: 'EVENT',
                outcome: 'EVALUATED',
                eventId: `EVT_${ulid()}`,
                occurredAt: at,
                evaluatedAt: at,
                ruleIds: [localRule, nextRule],
              })),
            }),
          );
        }
        const recent = await read();
        expect(recent.outstandingPurchases).toHaveLength(5);
        const { nextOutstandingCursor: outstandingCursor } = recent;
        if (!outstandingCursor) throw new Error('Missing outstanding cursor');
        const more = (actor: typeof member) =>
          asActor(actor, () =>
            rewards.myRewards(1, undefined, triggerEvent, { outstandingCursor }),
          );
        const older = await more(member);
        expect(older.outstandingPurchases).toHaveLength(2);
        expect(older).not.toHaveProperty('nextOutstandingCursor');
        expect(older.nextCursor).toBe(recent.nextCursor);
        expect(older.purchaseSummary).toEqual(recent.purchaseSummary);
        const rows = [recent, older].flatMap((page) => page.outstandingPurchases ?? []);
        expect(rows.every((row) => row.evaluatedAt === at.toISOString())).toBe(true);
        expect(
          rows.filter((row) => row.matchedGrantId !== null).map((row) => row.matchedGrantId),
        ).toEqual([sibling]);
        const references = rows
          .filter((row) => row.matchedGrantId === null)
          .map((row) => row.evaluationRef);
        expect(references).not.toContain(undefined);
        expect(new Set(references).size).toBe(6);
        for (const actor of [foreign, peer]) {
          await expect(more(actor)).rejects.toThrow('Invalid outstanding purchase cursor');
        }
      } finally {
        for (const actor of [member, foreign]) {
          await asActor(actor, () =>
            prisma.client.rewardSourceEvaluation.deleteMany({
              where: {
                organizationId: actor.organizationId,
                triggerEvent,
                sourceReference: { in: openOrders },
              },
            }),
          );
        }
      }
    } finally {
      await asActor(member, () =>
        prisma.client.rewardSourceEvaluation.deleteMany({ where: source }),
      );
    }
  } finally {
    await cleanup(prisma, [org.a, org.b]);
    await prisma.stop();
  }
});
