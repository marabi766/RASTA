'use server';

import { createHash } from 'node:crypto';
import { redirect } from 'next/navigation';

import { BASELINE_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageHref } from '@/server/page-context';
import {
  cancelRfq,
  readRfqCancellation,
  type RfqCancelCheck,
  type RfqCancelState,
} from '@/server/rfq-cancel';
import { keepUnconfirmed } from '@/server/unconfirmed-retry';

type CancelState =
  Exclude<RfqCancelState, { kind: 'UNCONFIRMED' }> | UnconfirmedWriteState | { kind: 'IDLE' };

function choiceId(form: FormData): string | null {
  if (!(form instanceof FormData) || form.getAll(BASELINE_FIELD).length !== 1) return null;
  const baseline = form.get(BASELINE_FIELD);
  return typeof baseline === 'string' ? createHash('sha256').update(baseline).digest('hex') : null;
}

export async function checkRfqCancel(
  heldChoice: string | undefined,
  form: FormData,
): Promise<RfqCancelCheck> {
  if (!heldChoice || choiceId(form) !== heldChoice) return { kind: 'UNAVAILABLE' };
  const session = await currentSession();
  return session ? readRfqCancellation(session, form) : { kind: 'UNAVAILABLE' };
}

export async function submitRfqCancel(
  previous: CancelState | null,
  form: FormData,
): Promise<CancelState> {
  // The key lives inside the signed choice. Compare the entire envelope for
  // retries, ignoring any browser-supplied submission id. The digest only
  // identifies a choice. Both operations verify the signed envelope separately.
  const id = choiceId(form);
  const retry = new FormData();
  if (id) retry.set(SUBMISSION_FIELD, id);

  return keepUnconfirmed<CancelState>(previous ?? { kind: 'IDLE' }, retry, async () => {
    const session = await currentSession();
    if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };

    const result = await cancelRfq(session, form);
    if (result.kind !== 'CANCELLED') return result;
    redirect(pageHref(session, `/procurement/discovery/${result.id}`, { side: 'BUYER' }));
  });
}
