'use server';

import { redirect } from 'next/navigation';

import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageHref } from '@/server/page-context';
import { closeRfq, type RfqCloseState } from '@/server/rfq-close';

export async function submitRfqClose(
  _previous: RfqCloseState | null,
  form: FormData,
): Promise<RfqCloseState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };

  const result = await closeRfq(session, form);
  if (result.kind !== 'CLOSED') return result;
  redirect(pageHref(session, `/procurement/discovery/${result.id}`, { side: 'BUYER' }));
}
