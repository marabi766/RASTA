'use server';

import { revalidatePath } from 'next/cache';
import type { SessionRefusal } from '@/lib/session-refusal';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { currentSession, missingSessionReason } from '@/server/current-session';
import {
  createInactiveOrderRule,
  createParticipationRule,
  createRecognitionRule,
  type ParticipationOutcome,
  type ParticipationReview,
  reviewParticipationRule,
  type RecognitionOutcome,
  reviewInactiveOrderRule,
  type RuleReview,
  type RuleOutcome,
} from '@/server/rewards-rules';
import { keepUnconfirmedWith } from '@/server/unconfirmed-retry';

export type RuleState =
  | { kind: 'IDLE' }
  | Exclude<RuleOutcome, { kind: 'UNCONFIRMED' }>
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | { kind: 'IN_PROGRESS'; submissionId: string; correlationId: string }
  | (UnconfirmedWriteState & { expired?: boolean });

export async function submitRewardRuleReview(
  form: FormData,
  token: string | null,
): Promise<RuleReview | { kind: 'REFUSED'; reason: SessionRefusal }> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return reviewInactiveOrderRule(session, form, token);
}

export async function submitRewardRule(previous: RuleState, form: FormData): Promise<RuleState> {
  const result = await keepUnconfirmedWith<RuleState>(
    previous,
    form instanceof FormData ? form : new FormData(),
    async () => {
      const session = await currentSession();
      if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
      return createInactiveOrderRule(session, form);
    },
    // This form confirms inline. Only the validated receipt can settle the held request.
    (correlationId, attempt) =>
      attempt.kind === 'CREATED'
        ? attempt
        : {
            kind: 'UNCONFIRMED',
            correlationId,
            ...(attempt.kind === 'EXPIRED' && { expired: true }),
          },
  );
  if (result.kind !== 'CREATED') return result;
  revalidatePath('/rewards/rules');
  return { kind: 'CREATED' };
}

export async function submitRecognitionRule(form: FormData): Promise<RecognitionOutcome> {
  const session = await currentSession();
  if (!session) return 'REFUSED';
  const outcome = await createRecognitionRule(session, form);
  if (outcome === 'CREATED') revalidatePath('/rewards/rules');
  return outcome;
}

export async function submitParticipationReview(
  form: FormData,
  token: string | null,
): Promise<ParticipationReview> {
  const session = await currentSession();
  return session ? reviewParticipationRule(session, form, token) : { kind: 'REFUSED' };
}

export async function submitParticipationRule(
  form: FormData,
  token: string,
): Promise<ParticipationOutcome> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED' };
  const result = await createParticipationRule(session, form, token);
  if (result.kind === 'CREATED') revalidatePath('/rewards/rules');
  return result;
}
