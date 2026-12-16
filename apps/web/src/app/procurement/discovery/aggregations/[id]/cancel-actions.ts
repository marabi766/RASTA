'use server';

import { z } from 'zod';

import { cancelAggregation, type CancelResult } from '@/server/aggregation-cancel';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { isUnresolvedState } from '@/server/unconfirmed-retry';

const retrySchema = z.object({
  correlationId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  digest: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .optional(),
});

export async function submitAggregationCancel(
  previous: Extract<CancelResult, { kind: 'UNCONFIRMED' }> | null,
  form: FormData,
): Promise<CancelResult> {
  const retry = isUnresolvedState(previous);
  const held = retry ? retrySchema.safeParse(previous).data : undefined;
  const unknown = {
    kind: 'UNCONFIRMED',
    correlationId: held?.correlationId ?? '-',
    ...(held?.digest ? { digest: held.digest } : {}),
  } as const;
  if (retry && !held) return unknown;
  try {
    const session = await currentSession();
    const result: CancelResult = session
      ? await cancelAggregation(session, form, previous?.digest)
      : { kind: 'REFUSED', reason: await missingSessionReason() };

    // Refusal on a retry cannot disprove a commit on the original attempt.
    if (!held || result.kind === 'CONFIRMED') return result;
    if (result.kind !== 'UNCONFIRMED') return unknown;
    return held.correlationId === '-' ? result : { ...result, correlationId: held.correlationId };
  } catch {
    return unknown;
  }
}
