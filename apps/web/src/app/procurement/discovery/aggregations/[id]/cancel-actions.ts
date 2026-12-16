'use server';

import { cancelAggregation, type CancelResult } from '@/server/aggregation-cancel';
import { currentSession, missingSessionReason } from '@/server/current-session';

export async function submitAggregationCancel(
  previous: Extract<CancelResult, { kind: 'UNCONFIRMED' }> | null,
  form: FormData,
): Promise<CancelResult> {
  const unknown = { kind: 'UNCONFIRMED', correlationId: '-' } as const;
  try {
    const session = await currentSession();
    const result: CancelResult = session
      ? await cancelAggregation(session, form, previous?.digest)
      : { kind: 'REFUSED', reason: await missingSessionReason() };

    // Refusal on a retry cannot disprove a commit on the original attempt.
    if (
      previous?.kind === 'UNCONFIRMED' &&
      result.kind !== 'CONFIRMED' &&
      result.kind !== 'UNCONFIRMED'
    )
      return unknown;
    return result;
  } catch {
    return unknown;
  }
}
