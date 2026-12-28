'use server';

import { createHash } from 'node:crypto';
import { redirect } from 'next/navigation';

import { BASELINE_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageHref } from '@/server/page-context';
import { openQuotations, readOpeningStatus, type OpeningResult } from '@/server/rfq-opening';
import type { WebSession } from '@/server/session';
import { keepUnconfirmedWith } from '@/server/unconfirmed-retry';

type State =
  | { kind: 'IDLE' }
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | UnconfirmedWriteState
  | { kind: 'OPENED'; evaluationHref: string }
  | Exclude<OpeningResult, { kind: 'OPENED' }>;

export type OpeningCheck =
  { kind: 'CLOSED' | 'UNAVAILABLE' } | { kind: 'OPENED'; evaluationHref: string };

function buyerEvaluationHref(session: WebSession, id: string): string {
  return pageHref(session, `/procurement/discovery/${encodeURIComponent(id)}#rfq-review`, {
    side: 'BUYER',
    review: '1',
    assess: '1',
  });
}

export async function checkRfqOpening(form: FormData): Promise<OpeningCheck> {
  const session = await currentSession();
  if (!session) return { kind: 'UNAVAILABLE' };
  const status = await readOpeningStatus(session, form);
  if (status.kind !== 'OPENED') return status;
  return { kind: 'OPENED', evaluationHref: buyerEvaluationHref(session, status.id) };
}

export async function submitOpening(
  previous: State | null,
  form: FormData,
  navigation: 'redirect' | 'document' = 'redirect',
): Promise<State> {
  // The actual key is inside the signed intent. A retry must match both
  // that intent and the exact encrypted handoff, even after a lost response.
  const retry = new FormData();
  const request = JSON.stringify([form.getAll(BASELINE_FIELD), form.getAll('handoff')]);
  retry.set(SUBMISSION_FIELD, createHash('sha256').update(request).digest('hex'));
  const outcome = await keepUnconfirmedWith<State>(
    previous ?? { kind: 'IDLE' },
    retry,
    async () => {
      const session = await currentSession();
      if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
      const result = await openQuotations(session, form);
      if (result.kind !== 'OPENED') return result;
      const evaluationHref = buyerEvaluationHref(session, result.id);
      // The browser can request a small receipt instead of streaming the evaluation
      // in the response to a write. Only a confirmed transition can choose the URL.
      if (navigation === 'document') return { kind: 'OPENED', evaluationHref };
      redirect(evaluationHref);
    },
    (correlationId, result) =>
      result.kind === 'PROPOSED' || result.kind === 'OPENED'
        ? result
        : { kind: 'UNCONFIRMED', correlationId },
  );
  // Drop the held submission fingerprint after a confirmed replay.
  return outcome.kind === 'OPENED'
    ? { kind: 'OPENED', evaluationHref: outcome.evaluationHref }
    : outcome;
}
