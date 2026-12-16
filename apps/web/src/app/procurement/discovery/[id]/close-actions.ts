'use server';

import { redirect } from 'next/navigation';

import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageHref } from '@/server/page-context';
import { closeRfq, type RfqCloseState } from '@/server/rfq-close';
import { isUnresolvedState } from '@/server/unconfirmed-retry';

type PreviousClose =
  RfqCloseState | { kind: 'UNKNOWN_OUTCOME' | 'IN_PROGRESS'; correlationId: string };

const CORRELATION_ID = /^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|COR-[A-Z0-9-]{1,64})$/;

export async function submitRfqClose(
  previous: PreviousClose | null,
  form: FormData,
): Promise<RfqCloseState> {
  // Only a fresh RFQ read reconciles a lost reply. A queued submit must never
  // post again or replace the first tracking ID, even after session loss.
  if (previous && (isUnresolvedState(previous) || previous.kind === 'UNKNOWN_OUTCOME')) {
    const id = 'correlationId' in previous ? previous.correlationId : null;
    return {
      kind: 'UNCONFIRMED',
      correlationId: typeof id === 'string' && CORRELATION_ID.test(id) ? id : '-',
    };
  }

  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };

  const result = await closeRfq(session, form);
  if (result.kind !== 'CLOSED') return result;
  redirect(pageHref(session, `/procurement/discovery/${result.id}`, { side: 'BUYER' }));
}
