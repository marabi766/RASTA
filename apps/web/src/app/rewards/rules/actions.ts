'use server';

import { revalidatePath } from 'next/cache';
import type { SessionRefusal } from '@/lib/session-refusal';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { currentSession, missingSessionReason } from '@/server/current-session';
import {
  createInactiveOrderRule,
  createParticipationRule,
  previewParticipationRule as readParticipationPreview,
  previewRecognitionRule as readRecognitionPreview,
  reviewOrCreateRecognitionRule,
  type OrderRuleEditOutcome,
  type OrderRuleEditReview,
  reviewOrderRuleEdit,
  saveOrderRuleEdit,
  type ParticipationOutcome,
  type ParticipationPreview,
  type ParticipationReview,
  reviewParticipationRule,
  type RecognitionOutcome,
  type RecognitionPreview,
  type RecognitionReview,
  reviewInactiveOrderRule,
  type RuleReview,
  type RuleOutcome,
} from '@/server/rewards-rules';
import {
  isUnresolvedState,
  keepUnconfirmed,
  keepUnconfirmedWith,
} from '@/server/unconfirmed-retry';

type SessionDenied = { kind: 'REFUSED'; reason: SessionRefusal };

export async function submitOrderRuleEditReview(
  form: FormData,
  token: string | null,
): Promise<OrderRuleEditReview | SessionDenied> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return reviewOrderRuleEdit(session, form, token);
}

export async function submitOrderRuleEdit(
  form: FormData,
  token: string,
): Promise<OrderRuleEditOutcome | SessionDenied> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  const result = await saveOrderRuleEdit(session, form, token);
  if (result.kind === 'SAVED') revalidatePath('/rewards/rules');
  return result;
}

export type RuleState =
  | { kind: 'IDLE' }
  | Exclude<RuleOutcome, { kind: 'UNCONFIRMED' }>
  | SessionDenied
  | { kind: 'IN_PROGRESS'; submissionId: string; correlationId: string }
  | (UnconfirmedWriteState & { expired?: boolean });

export async function submitRewardRuleReview(
  form: FormData,
  token: string | null,
): Promise<RuleReview | SessionDenied> {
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

type PreviewState = { kind: 'IDLE' } | RecognitionPreview | SessionDenied | UnconfirmedWriteState;

export async function previewRecognitionRule(
  previous: PreviewState,
  form: FormData,
): Promise<PreviewState> {
  return keepUnconfirmed<PreviewState>(
    previous,
    form instanceof FormData ? form : new FormData(),
    async () => {
      // A preview cannot settle a pending submission or replace it with a new request.
      if (isUnresolvedState(previous)) return { kind: 'UNAVAILABLE' };
      const session = await currentSession();
      if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
      return readRecognitionPreview(session, form);
    },
  );
}

export async function submitRecognitionRule(
  form: FormData,
  token: string | null = null,
): Promise<RecognitionOutcome | RecognitionReview | SessionDenied> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  const outcome = await reviewOrCreateRecognitionRule(session, form, token);
  if (outcome === 'CREATED') revalidatePath('/rewards/rules');
  return outcome;
}

type ParticipationPreviewState =
  { kind: 'IDLE' } | ParticipationPreview | SessionDenied | UnconfirmedWriteState;

export async function submitParticipationPreview(
  previous: ParticipationPreviewState,
  form: FormData,
): Promise<ParticipationPreviewState> {
  return keepUnconfirmed<ParticipationPreviewState>(
    previous,
    form instanceof FormData ? form : new FormData(),
    async () => {
      if (isUnresolvedState(previous)) return { kind: 'UNAVAILABLE' };
      const session = await currentSession();
      if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
      return readParticipationPreview(session, form);
    },
  );
}

export async function submitParticipationReview(
  form: FormData,
  token: string | null,
): Promise<ParticipationReview | SessionDenied> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return reviewParticipationRule(session, form, token);
}

export async function submitParticipationRule(
  form: FormData,
  token: string,
): Promise<ParticipationOutcome | SessionDenied> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  const result = await createParticipationRule(session, form, token);
  if (result.kind === 'CREATED') revalidatePath('/rewards/rules');
  return result;
}
