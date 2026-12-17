import { parseProcurementProfile } from '@rasta/contracts/dist/common/procurement-profile';
import { z } from 'zod';
import { readFromGateway, type ReadResult } from './assets';
import { utcInstant } from './instant';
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
  return (
    parseProcurementProfile(process.env.RASTA_PROVINCE_PROFILE)?.modules.includes('rewards') ===
    true
  );
}

// Match the economic service's per-rule limit and cumulative integer ceiling.
const maxGrantPoints = 1_000_000;
const maxTotalPoints = 2_147_483_647;
const grant = z.object({
  points: z.number().int().positive().max(maxGrantPoints),
  grantedAt: utcInstant,
  triggerEvent: z.enum(['USAGE_RECORDED', 'MAINTENANCE_COMPLETED']),
});

interface MyRewards {
  readonly balance: number | null;
  readonly rewards: z.infer<typeof grant>[];
}

// GET /me defaults to the latest 25 grants. Never derive the total from this window.
const recentGrantLimit = 25;

export async function fetchMyRewards(session: WebSession): Promise<ReadResult<MyRewards>> {
  const authority = sessionAuthority(session);
  const userId = tokenPerson(session.accessToken)?.actorId;
  if (
    !rewardsEnabled() ||
    !authority?.organizationId ||
    !userId ||
    authority.roles.includes('AUDITOR') ||
    !authority.roles.some((role) => readerRoles.has(role))
  ) {
    return { kind: 'FORBIDDEN' };
  }

  // Check both keys on every object before projecting away identifiers and credit details.
  const owner = {
    organizationId: z.literal(authority.organizationId),
    userId: z.literal(userId),
  };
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
