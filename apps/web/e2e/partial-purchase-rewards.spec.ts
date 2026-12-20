import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { apiErrorSchema, ERROR_CODES, ID_PREFIXES, prefixedIdSchema } from '@rasta/contracts';
import { guardedFetch } from '@rasta/testing';
import { z } from 'zod';

import { groupDigits, toPersianDigits } from '../src/lib/format';
import { withContext } from '../src/lib/page-context';
import { tokenPerson } from '../src/server/realm-roles';
import { expect, test, type Page } from './expect';
import { runSeed } from './fixtures/credited-return';
import { installLiveSession, type LiveSession } from './live-session';

const gateway = 'http://localhost:3000';
const organizationId = 'ORG-DEH-0001';
const triggerEvent = 'ORDER_COMPLETED';
const awards = [7, 5] as const;
const orderId = prefixedIdSchema(ID_PREFIXES.order);
const grantId = prefixedIdSchema(ID_PREFIXES.reward);
const fixture = z.strictObject({
  userId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  stage: z.union([
    z.literal('evaluate'),
    z.strictObject({ sourceReference: orderId, index: z.union([z.literal(0), z.literal(1)]) }),
  ]),
});
const evaluation = z.strictObject({
  sourceReference: orderId,
  evaluatedAt: z.iso.datetime(),
  baseline: z.int32().nonnegative().nullable(),
});

// The provincial worker is disabled. Stage historical points-only evidence in
// the disposable economic stack. No payment, event delivery or settlement.
async function writeStage(): Promise<void> {
  const { userId, stage } = fixture.parse(JSON.parse(process.env.PURCHASE_STAGE ?? 'null'));
  // Reuse the credited-return harness's local profile, target and runtime-role checks.
  if (process.argv[2] !== 'economic' || process.argv[3] !== 'check')
    throw new Error('Invalid stage');
  await runSeed();
  const h = await import('../../../services/economic-service/test/helpers');
  const prisma = h.newPrisma();
  const owner = { organizationId, userId };
  const where = { organizationId_userId: owner };
  try {
    await prisma.assertRuntimeRole();
    const result = await h.asActor({ ...owner, roles: ['OPERATOR'] }, () =>
      prisma.transaction(async (tx) => {
        if (stage === 'evaluate') {
          const balance = await tx.rewardBalance.findUnique({ where });
          const sourceReference = h.id('ORD');
          const at = new Date();
          const rules = awards.map((points) => ({ ruleId: h.id('RWR'), points }));
          await tx.rewardSourceEvaluation.create({
            data: {
              organizationId,
              subjectUserId: userId,
              triggerEvent,
              sourceReference,
              ruleIds: rules.map(({ ruleId }) => ruleId),
              origin: 'EVENT',
              eventId: h.id('EVT'),
              outcome: 'EVALUATED',
              occurredAt: at,
              evaluatedAt: at,
            },
          });
          for (const { ruleId, points } of rules) {
            await tx.rewardRule.create({
              data: {
                id: ruleId,
                organizationId,
                triggerEvent,
                points,
                label: 'آزمون امتیاز مرحله‌ای خرید',
                createdBy: userId,
                updatedBy: userId,
                validFrom: at,
                validTo: new Date(at.getTime() + 1),
              },
            });
            await tx.$executeRaw`
              INSERT INTO reward_purchase_reservation_detail
                (organization_id, trigger_event, source_reference, rule_id, points, period_key)
              VALUES (${organizationId}, ${triggerEvent}, ${sourceReference}, ${ruleId}, ${points}, 'ALL')
            `;
          }
          return {
            sourceReference,
            evaluatedAt: at.toISOString(),
            baseline: balance?.totalPoints ?? null,
          };
        }

        const { sourceReference, index } = stage;
        const { ruleIds, occurredAt } = await tx.rewardSourceEvaluation.findFirstOrThrow({
          where: {
            organizationId,
            subjectUserId: userId,
            triggerEvent,
            sourceReference,
            outcome: 'EVALUATED',
          },
        });
        const ruleId = ruleIds[index];
        if (!occurredAt || !ruleId || ruleIds.length !== awards.length)
          throw new Error('Invalid evaluation');
        const points = awards[index];
        const id = h.id('RWD');
        await tx.reward.create({
          data: {
            ...owner,
            id,
            ruleId,
            triggerEvent,
            sourceReference,
            points,
            periodKey: 'ALL',
            occurredAt,
            grantedAt: new Date(),
          },
        });
        await tx.rewardBalance.upsert({
          where,
          create: { ...owner, totalPoints: points },
          update: { totalPoints: { increment: points } },
        });
        return id;
      }),
    );
    writeFileSync(4, JSON.stringify(result));
  } finally {
    await prisma.stop();
  }
}

// Load the Nest test harness under its own compiler. Descriptor 3 is the
// existing guard's acknowledgement. Keep service output out of test reports.
function stage<T>(input: z.infer<typeof fixture>, schema: z.ZodType<T>): T {
  const child = spawnSync(
    process.execPath,
    ['-r', '@swc-node/register', __filename, 'economic', 'check'],
    {
      cwd: join(__dirname, '../../../services/economic-service'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PURCHASE_STAGE: JSON.stringify(fixture.parse(input)),
      },
      input: 'null',
      timeout: 30_000,
      encoding: 'utf8',
      stdio: ['pipe', 'ignore', 'ignore', 'pipe', 'pipe'],
    },
  );
  const reply = child.output?.[4];
  if (child.status !== 0 || child.output?.[3] !== 'true' || !reply)
    throw new Error(
      input.stage === 'evaluate'
        ? 'Isolated purchase evaluation failed'
        : 'Isolated reward posting failed',
    );
  return schema.parse(JSON.parse(reply));
}

const detailTitle = 'جزئیات امتیازهای خرید';
const grossLabel = 'جمع ناخالص امتیازهای این خرید';
const balanceLabel = 'موجودی فعلی امتیازهای من';

function points(value: number): string {
  return toPersianDigits(groupDigits(String(value)));
}

async function expectBalance(page: Page, expected: number | null): Promise<void> {
  if (expected === null) {
    await expect(page.getByText(balanceLabel)).toHaveCount(0);
    return;
  }
  await expect(page.locator('dl').filter({ hasText: balanceLabel }).locator('dd')).toHaveText(
    points(expected),
  );
}

async function expectDetail(
  page: Page,
  purchase: z.infer<typeof evaluation>,
  ids: string[],
): Promise<void> {
  await expect(page.getByRole('heading', { name: detailTitle })).toBeVisible();
  const url = new URL(page.url());
  expect(url.pathname).toBe('/rewards');
  expect(url.searchParams.get('history')).toBe('purchases');
  expect(Boolean(url.searchParams.get('detail'))).toBe(true);
  expect([purchase.sourceReference, ...ids].some((id) => url.href.includes(id))).toBe(false);
  const gross = page.getByRole('heading', { name: grossLabel });
  const row = page.getByRole('listitem').filter({ has: gross });
  const posted = awards.slice(0, ids.length);
  const total = posted.reduce<number>((sum, value) => sum + value, 0);
  await expectBalance(page, (purchase.baseline ?? 0) + total);
  await expect(gross.locator('strong')).toHaveText(`${points(total)} امتیاز`);
  await expect(
    row
      .locator('p')
      .filter({ hasText: 'تعداد قواعدی که هنوز امتیازشان ثبت نشده است' })
      .locator('strong'),
  ).toHaveText(points(awards.length - ids.length));
  await expect(
    row.locator('p').filter({ hasText: 'امتیاز رزروشده در انتظار ثبت' }).locator('strong'),
  ).toHaveText(`${points(awards[ids.length] ?? 0)} امتیاز`);
  const grants = row.locator('ul > li');
  await expect(grants).toHaveCount(ids.length);
  for (const value of posted) {
    const grant = grants.filter({
      has: page.getByText(`${points(value)} امتیاز`, { exact: true }),
    });
    await expect(grant.locator('p')).toHaveText([
      'مطابق با قواعد ارزیابی اولیه',
      'امتیاز ثبت‌شده با مقدار رزروشده برابر است',
    ]);
  }
}

async function readGrant(session: LiveSession, id: string): Promise<Response> {
  return guardedFetch(`${gateway}/v1/rewards/me/purchase?grantId=${id}`, {
    headers: { authorization: `Bearer ${session.accessToken}` },
  });
}

async function journey(page: Page): Promise<void> {
  if (
    process.env.WEB_LIVE_STACK_E2E !== 'true' ||
    process.env.WEB_LIVE_STACK_E2E_RETURNS !== 'true' ||
    process.env.API_GATEWAY_URL !== gateway ||
    !/^http:\/\/(localhost|127\.0\.0\.1):\d+\/realms\/rasta\/?$/.test(
      process.env.OIDC_ISSUER_URL ?? '',
    )
  )
    throw new Error('Requires the isolated provincial fixture stack');

  const member = await installLiveSession(page.context(), 'operator');
  const userId = tokenPerson(member.accessToken)?.actorId;
  if (!userId || member.organizationId !== organizationId)
    throw new Error('Missing fixture member');
  const purchase = stage({ userId, stage: 'evaluate' }, evaluation);
  const history = withContext(member.context, '/rewards?history=purchases#recent-grants');
  const row = page.locator('#outstanding-purchases li').filter({
    has: page.locator(`time[datetime="${purchase.evaluatedAt}"]`),
  });
  const ids: string[] = [];
  for (const index of [0, 1] as const) {
    await page.goto(history);
    await expect(row.locator('strong')).toHaveText(
      `${points(awards.length - index)} قاعده بدون امتیاز ثبت‌شده`,
    );
    if (index === 0) {
      await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
      await expectBalance(page, purchase.baseline);
      await expect(row.getByText('برای این ارزیابی هنوز امتیازی ثبت نشده است.')).toBeVisible();
      await expect(row.getByRole('link')).toHaveCount(0);
    } else {
      await expect(row.getByRole('link', { name: 'امتیازهای ثبت‌شدهٔ این خرید' })).toBeVisible();
    }

    // Leave the form open across the posting so both kinds of signed recheck
    // (an evaluation reference, then an existing grant) must resolve fresh data.
    ids.push(
      stage({ userId, stage: { sourceReference: purchase.sourceReference, index } }, grantId),
    );
    await row.getByRole('button', { name: 'بررسی دوبارهٔ امتیاز این خرید' }).click();
    await expectDetail(page, purchase, ids);
    await page.reload();
    await expectDetail(page, purchase, ids);
    const response = await readGrant(member, ids[0]!);
    expect(response.status).toBe(200);
    const owner = { organizationId: z.literal(organizationId), userId: z.literal(userId) };
    const gross = awards.slice(0, ids.length).reduce<number>((sum, value) => sum + value, 0);
    // The default API view must not disclose source, rule, money or reserved amounts.
    const detail = z
      .strictObject({
        ...owner,
        totalPoints: z.literal((purchase.baseline ?? 0) + gross),
        grossPoints: z.literal(gross),
        outstandingRuleCount: z.literal(awards.length - ids.length),
        grants: z
          .array(
            z.strictObject({
              ...owner,
              id: grantId,
              points: z.int32().positive(),
              triggerEvent: z.literal(triggerEvent),
              grantedAt: z.iso.datetime(),
              matchesEvaluation: z.literal(true),
              matchesReservationPoints: z.literal(true),
            }),
          )
          .length(ids.length),
      })
      .safeParse(await response.json());
    expect(
      detail.success &&
        ids.every((id, position) =>
          detail.data.grants.some((grant) => grant.id === id && grant.points === awards[position]),
        ),
    ).toBe(true);
  }

  const previous = new URL(page.url());
  await page.goto(history);
  await expect(page.getByRole('heading', { name: 'امتیاز خریدهای تکمیل‌شده' })).toBeVisible();
  await expect(row).toHaveCount(0);

  // Replace the session in this same browser with the other tenant's existing fixture.
  const other = await installLiveSession(page.context(), 'orgAdminB');
  expect(other.organizationId).toBe('ORG-DEH-0002');
  await page.goto(previous.href);
  await expect(page.getByRole('heading', { name: 'امتیازهای اخیر' })).toBeVisible();
  await expect(page.getByRole('heading', { name: detailTitle })).toHaveCount(0);
  // Rebind only the outer query, so dropping the old ctx cannot hide a valid foreign detail.
  await page.goto(withContext(other.context, previous.pathname + previous.search));
  await expect(page.getByRole('alert')).toHaveText('پیوند سابقه امتیازها معتبر نیست');
  await expect(page.getByRole('heading', { name: detailTitle })).toHaveCount(0);
  await expect(page.getByText(grossLabel)).toHaveCount(0);
  await expect(page.getByText(balanceLabel)).toHaveCount(0);
  const denied = await readGrant(other, ids[0]!);
  expect(denied.status).toBe(400);
  const error = apiErrorSchema
    .strict()
    .extend({
      details: z.tuple([
        z.strictObject({
          path: z.literal('grantId'),
          message: z.literal('Invalid purchase grant'),
        }),
      ]),
    })
    .safeParse(await denied.json());
  expect(error.success && error.data.code === ERROR_CODES.VALIDATION_FAILED).toBe(true);
}

if (require.main === module) {
  void writeStage().catch(() => {
    process.exitCode = 1;
  });
} else {
  test.use({ trace: 'off' });
  test.describe('provincial purchase rewards', () => {
    test.skip(process.env.RASTA_PROVINCIAL_E2E !== 'true', 'Provincial stack only');
    test('a member rechecks two postings without duplicate points and loses detail access across tenants', async ({
      page,
    }) => {
      test.setTimeout(120_000);
      await journey(page);
    });
  });
}
