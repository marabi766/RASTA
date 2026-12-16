'use server';

import { createHash } from 'node:crypto';
import { redirect } from 'next/navigation';

import { BASELINE_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageHref } from '@/server/page-context';
import { openQuotations, type OpeningResult } from '@/server/rfq-opening';
import { keepUnconfirmedWith } from '@/server/unconfirmed-retry';

type State =
  | { kind: 'IDLE' }
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | UnconfirmedWriteState
  | Exclude<OpeningResult, { kind: 'OPENED' }>;

export async function submitOpening(previous: State | null, form: FormData): Promise<State> {
  // The actual key is inside the signed intent. A retry must match both
  // that intent and the exact encrypted handoff, even after a lost response.
  const retry = new FormData();
  const request = JSON.stringify([form.getAll(BASELINE_FIELD), form.getAll('handoff')]);
  retry.set(SUBMISSION_FIELD, createHash('sha256').update(request).digest('hex'));
  return keepUnconfirmedWith<State>(
    previous ?? { kind: 'IDLE' },
    retry,
    async () => {
      const session = await currentSession();
      if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
      const result = await openQuotations(session, form);
      if (result.kind !== 'OPENED') return result;
      redirect(pageHref(session, `/procurement/discovery/${result.id}`, { side: 'BUYER' }));
    },
    (correlationId, result) =>
      result.kind === 'PROPOSED' ? result : { kind: 'UNCONFIRMED', correlationId },
  );
}
