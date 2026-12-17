import { z } from 'zod';
import { readFromGateway, type ReadResult } from './assets';
import { utcInstant } from './instant';
import { tokenPerson } from './realm-roles';
import { participationRulesSchema, rewardsEnabled } from './rewards';
import type { WebSession } from './session';
import { sessionAuthority } from './session-organization';

const administrators = new Set(['SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN']);

function ruleOrganization(session: WebSession): string | null {
  const authority = sessionAuthority(session);
  if (
    !rewardsEnabled() ||
    !authority?.organizationId ||
    !tokenPerson(session.accessToken)?.actorId ||
    authority.roles.includes('AUDITOR') ||
    !authority.roles.some((role) => administrators.has(role))
  )
    return null;
  return authority.organizationId;
}

export function canReadRewardRules(session: WebSession): boolean {
  return ruleOrganization(session) !== null;
}

// The list is unfiltered. A configured trigger does not imply a grant.
const maxGrantPoints = 1_000_000;
const maxPeriodPoints = 10_000_000;
function rulesFor(organizationId: string) {
  const rule = z
    .object({
      organizationId: z.literal(organizationId).nullable(),
      triggerEvent: z.enum(['USAGE_RECORDED', 'MAINTENANCE_COMPLETED', 'ORDER_COMPLETED']),
      status: z.enum(['ACTIVE', 'INACTIVE']),
      points: z.int().positive().max(maxGrantPoints),
      periodCap: z.int().positive().max(maxPeriodPoints).nullable(),
      periodType: z.enum(['DAY', 'WEEK', 'MONTH']).nullable(),
      validFrom: utcInstant,
      validTo: utcInstant.nullable(),
    })
    .refine(({ periodCap, periodType }) => (periodCap === null) === (periodType === null))
    .refine(
      ({ validFrom, validTo }) => validTo === null || Date.parse(validFrom) < Date.parse(validTo),
    )
    .transform(({ organizationId: owner, ...fields }) => ({ ...fields, platform: owner === null }));
  return z.object({ items: z.array(rule) });
}

export async function fetchRewardRules(
  session: WebSession,
): Promise<ReadResult<z.infer<ReturnType<typeof rulesFor>>>> {
  const organizationId = ruleOrganization(session);
  if (!organizationId) return { kind: 'FORBIDDEN' };
  return readFromGateway(session, '/v1/rewards/rules', rulesFor(organizationId));
}

export async function fetchParticipationRules(
  session: WebSession,
): Promise<ReadResult<z.infer<typeof participationRulesSchema>>> {
  if (!canReadRewardRules(session)) return { kind: 'FORBIDDEN' };
  return readFromGateway(session, '/v1/rewards/participation-rules', participationRulesSchema);
}
