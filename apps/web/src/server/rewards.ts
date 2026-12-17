import { EnvValidationError } from '@rasta/config';
import { z } from 'zod';
import { readFromGateway, type ReadResult } from './assets';
import { utcInstant } from './instant';
import { moduleEnabled } from './province';
import { tokenPerson } from './realm-roles';
import type { WebSession } from './session';
import { sessionAuthority } from './session-organization';

const readerRoles = new Set([
  'SYSTEM_ADMIN',
  'UNION_ADMIN',
  'ORGANIZATION_ADMIN',
  'FLEET_MANAGER',
  'OPERATOR',
  'DRIVER',
]);

export function rewardsEnabled(): boolean {
  try {
    return moduleEnabled('rewards');
  } catch (error) {
    if (error instanceof EnvValidationError) return false;
    throw error;
  }
}

// Match the economic service's per-rule limit and cumulative integer ceiling.
const maxGrantPoints = 1_000_000;
const maxTotalPoints = 2_147_483_647;
const triggerEvent = z.enum(['USAGE_RECORDED', 'MAINTENANCE_COMPLETED']);
const grant = z.object({
  points: z.number().int().positive().max(maxGrantPoints),
  grantedAt: utcInstant,
  triggerEvent,
});

interface MyRewards {
  readonly balance: number | null;
  readonly rewards: z.infer<typeof grant>[];
}

// GET /me defaults to the latest 25 grants. Never derive the total from this window.
const recentGrantLimit = 25;

function rewardOwner(session: WebSession): {
  organizationId: z.ZodLiteral<string>;
  userId: z.ZodLiteral<string>;
} | null {
  const authority = sessionAuthority(session);
  const userId = tokenPerson(session.accessToken)?.actorId;
  if (
    !rewardsEnabled() ||
    !authority?.organizationId ||
    !userId ||
    authority.roles.includes('AUDITOR') ||
    !authority.roles.some((role) => readerRoles.has(role))
  ) {
    return null;
  }

  // Check both keys on every object before projecting away identifiers and credit details.
  return {
    organizationId: z.literal(authority.organizationId),
    userId: z.literal(userId),
  };
}

export async function fetchMyRewards(session: WebSession): Promise<ReadResult<MyRewards>> {
  const owner = rewardOwner(session);
  if (!owner) return { kind: 'FORBIDDEN' };
  const schema = z
    .object({
      balance: z
        .object({ ...owner, totalPoints: z.number().int().nonnegative().max(maxTotalPoints) })
        .nullable(),
      rewards: z
        .array(grant.extend({ ...owner, id: z.string().regex(/^\S+$/u) }))
        .max(recentGrantLimit),
    })
    .refine(({ balance, rewards }) => {
      if (!balance) return rewards.length === 0;
      const ids = new Set(rewards.map(({ id }) => id));
      const recentPoints = rewards.reduce((sum, { points }) => sum + points, 0);
      return ids.size === rewards.length && recentPoints <= balance.totalPoints;
    });

  const result = await readFromGateway(session, '/v1/rewards/me', schema);
  if (result.kind !== 'OK') return result;
  const { balance, rewards } = result.data;
  return {
    kind: 'OK',
    data: {
      balance: balance?.totalPoints ?? null,
      rewards: rewards.map(({ points, grantedAt, triggerEvent }) => ({
        points,
        grantedAt,
        triggerEvent,
      })),
    },
  };
}

// ADR-047. Verify the explanation against the returned rule, never the recent facts page.
const dayMs = 24 * 60 * 60 * 1000;
const maxWindowDays = 366;
const maxWeight = 1000;
const maxPerWindow = 100_000;
const term = z.object({
  triggerEvent,
  weight: z.number().int().positive().max(maxWeight),
  maxPerWindow: z.number().int().positive().max(maxPerWindow).nullable(),
});
const count = z.int().nonnegative();
const line = term.extend({ facts: count, counted: count, contribution: count });
const scored = z
  .object({
    status: z.literal('SCORED'),
    asOf: utcInstant,
    score: count,
    window: z.object({ from: utcInstant, to: utcInstant }),
    rule: z.object({
      windowDays: z.number().int().positive().max(maxWindowDays),
      contributions: z.array(term).min(1).max(triggerEvent.options.length),
    }),
    breakdown: z.array(line).min(1).max(triggerEvent.options.length),
  })
  .refine(({ rule, window, asOf, score, breakdown }) => {
    const end = Date.parse(window.to);
    if (end !== Date.parse(asOf) || end - Date.parse(window.from) !== rule.windowDays * dayMs)
      return false;
    const terms = new Map(rule.contributions.map((item) => [item.triggerEvent, item]));
    if (terms.size !== rule.contributions.length || terms.size !== breakdown.length) return false;
    let total = 0;
    for (const row of breakdown) {
      const expected = terms.get(row.triggerEvent);
      if (!expected || expected.weight !== row.weight || expected.maxPerWindow !== row.maxPerWindow)
        return false;
      terms.delete(row.triggerEvent);
      const counted = Math.min(row.facts, row.maxPerWindow ?? row.facts);
      if (row.counted !== counted || row.contribution !== counted * row.weight) return false;
      total += row.contribution;
    }
    return total === score;
  });
const noRule = z.object({
  status: z.literal('NO_RULE'),
  asOf: utcInstant,
  score: z.null(),
  rule: z.null(),
  window: z.null(),
  breakdown: z.tuple([]),
  recentFacts: z.tuple([]),
});

type Participation =
  { status: 'NO_RULE' } | Pick<z.infer<typeof scored>, 'status' | 'score' | 'window' | 'breakdown'>;

export async function fetchMyParticipation(
  session: WebSession,
): Promise<ReadResult<Participation>> {
  const owner = rewardOwner(session);
  if (!owner) return { kind: 'FORBIDDEN' };
  const schema = z
    .object({ ...owner, spendable: z.literal(false) })
    .and(z.discriminatedUnion('status', [noRule, scored]))
    .transform((value): Participation => {
      if (value.status === 'NO_RULE') return { status: value.status };
      const { status, score, window, breakdown } = value;
      return { status, score, window, breakdown };
    });
  return readFromGateway(session, '/v1/rewards/me/participation', schema);
}
