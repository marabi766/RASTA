'use server';

import { createHash } from 'node:crypto';
import { redirect } from 'next/navigation';

import { BASELINE_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageHref } from '@/server/page-context';
import { cancelRfq, type RfqCancelState } from '@/server/rfq-cancel';
import { keepUnconfirmed } from '@/server/unconfirmed-retry';

type CancelState = RfqCancelState | UnconfirmedWriteState | { kind: 'IDLE' };

export async function submitRfqCancel(
  previous: CancelState | null,
  form: FormData,
): Promise<CancelState> {
  // The key lives inside the signed choice. Compare the entire envelope for
  // retries, ignoring any browser-supplied submission id. Only cancelRfq can
  // verify the envelope and extract the gateway key.
  const baseline = form.get(BASELINE_FIELD);
  const retry = new FormData();
  if (typeof baseline === 'string') {
    retry.set(SUBMISSION_FIELD, createHash('sha256').update(baseline).digest('hex'));
  }

  return keepUnconfirmed<CancelState>(previous ?? { kind: 'IDLE' }, retry, async () => {
    const session = await currentSession();
    if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };

    const result = await cancelRfq(session, form);
    if (result.kind !== 'CANCELLED') return result;
    redirect(pageHref(session, `/procurement/discovery/${result.id}`, { side: 'BUYER' }));
  });
}
