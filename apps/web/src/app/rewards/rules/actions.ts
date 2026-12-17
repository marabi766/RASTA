'use server';

import type { SessionRefusal } from '@/lib/session-refusal';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { createInactiveOrderRule, type RuleOutcome } from '@/server/rewards-rules';

export type RuleState =
  { kind: 'IDLE' | RuleOutcome } | { kind: 'REFUSED'; reason: SessionRefusal };

export async function submitRewardRule(form: FormData): Promise<RuleState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return { kind: await createInactiveOrderRule(session, form) };
}
