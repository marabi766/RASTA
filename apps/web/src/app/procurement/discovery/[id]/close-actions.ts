'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { demandReplayWindowSeconds } from '@/server/demand-replay';
import { utcInstant } from '@/server/instant';
import { pageHref } from '@/server/page-context';
import { canIssueRfq } from '@/server/rfq-capability';
import { closeRfq, type RfqCloseState } from '@/server/rfq-close';
import { rfqIdSchema } from '@/server/rfq-links';
import { canRequestReview, fetchRfq } from '@/server/rfqs';
import { verifyPayload } from '@/server/signed-payload';
import { isBoundSubmissionId } from '@/server/submission';
import { isUnresolvedState } from '@/server/unconfirmed-retry';

export type CloseReceipt = RfqCloseState | { kind: 'CLOSED'; detailHref: string };

type PreviousClose =
  CloseReceipt | { kind: 'UNKNOWN_OUTCOME' | 'IN_PROGRESS'; correlationId: string };

const CORRELATION_ID = /^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|COR-[A-Z0-9-]{1,64})$/;

export async function submitRfqClose(
  previous: PreviousClose | null,
  form: FormData,
  navigation: 'redirect' | 'document' = 'redirect',
): Promise<CloseReceipt> {
  // A queued action cannot resubmit a confirmed close or supply its own destination.
  if (previous?.kind === 'CLOSED')
    return { kind: 'RELOAD', message: 'برای بررسی وضعیت استعلام، صفحه را تازه کنید.' };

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
  const detailHref = pageHref(session, `/procurement/discovery/${result.id}`, { side: 'BUYER' });
  if (navigation === 'document') return { kind: 'CLOSED', detailHref };
  redirect(detailHref);
}

// Read the original mintRfqClose envelope. No client-supplied path, status or
// previous action result can select a different RFQ or authorize opening.
const CLOSE_PURPOSE = 'rfq-close';
const closeReference = z.object({
  id: rfqIdSchema,
  rfqIssuedAt: utcInstant,
  quotationClosingAt: utcInstant,
  submissionId: z.string(),
  issuedAt: z.number().int(),
  deadline: z.number().int(),
});

export type CloseCheck =
  { kind: 'PUBLISHED' | 'CHANGED' | 'UNAVAILABLE' } | { kind: 'CLOSED'; openingHref: string };

export async function checkRfqClose(form: FormData): Promise<CloseCheck> {
  const unavailable = { kind: 'UNAVAILABLE' } as const;
  const session = await currentSession();
  if (
    !session ||
    !canIssueRfq(session) ||
    !(form instanceof FormData) ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok ||
    form.getAll(BASELINE_FIELD).length !== 1
  )
    return unavailable;

  const now = Date.now();
  const ref = verifyPayload(session, CLOSE_PURPOSE, form.get(BASELINE_FIELD), closeReference, now);
  if (
    !ref ||
    !isBoundSubmissionId(ref.submissionId, session) ||
    now >= Math.min(ref.deadline, ref.issuedAt + demandReplayWindowSeconds() * 1000)
  )
    return unavailable;

  const result = await fetchRfq(session, ref.id, 'BUYER');
  if (
    result.kind !== 'OK' ||
    result.data.issuedAt !== ref.rfqIssuedAt ||
    result.data.quotationClosingAt !== ref.quotationClosingAt ||
    !canRequestReview(session, result.data)
  )
    return unavailable;

  // The sweeper can also close the RFQ. Report only the observed state.
  if (result.data.status === 'PUBLISHED') return { kind: 'PUBLISHED' };
  if (result.data.status !== 'CLOSED') return { kind: 'CHANGED' };
  return {
    kind: 'CLOSED',
    openingHref: pageHref(
      session,
      `/procurement/discovery/${encodeURIComponent(ref.id)}#rfq-review`,
      {
        side: 'BUYER',
        opening: '1',
      },
    ),
  };
}
