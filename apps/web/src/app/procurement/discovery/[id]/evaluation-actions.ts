'use server';

import { createHash } from 'node:crypto';
import { SUBMISSION_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { evaluateQuotation, type EvaluationResult } from '@/server/rfq-evaluation';
import { keepUnconfirmedWith } from '@/server/unconfirmed-retry';

type State =
  | { kind: 'IDLE' }
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | UnconfirmedWriteState
  | EvaluationResult;

export async function submitEvaluation(previous: State | null, form: FormData): Promise<State> {
  // Lock retries to the signed quotation and the exact original decision.
  const retry = new FormData();
  const request = JSON.stringify(Array.from(form.entries()));
  retry.set(SUBMISSION_FIELD, createHash('sha256').update(request).digest('hex'));
  return keepUnconfirmedWith<State>(
    previous ?? { kind: 'IDLE' },
    retry,
    async () => {
      const session = await currentSession();
      if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
      return evaluateQuotation(session, form);
    },
    (correlationId, result) =>
      result.kind === 'RECORDED' ? result : { kind: 'UNCONFIRMED', correlationId },
  );
}
