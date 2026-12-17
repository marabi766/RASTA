'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';

import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { withdrawDemand, type WithdrawalState } from '@/server/demand-withdrawal';
import { pageHref } from '@/server/page-context';
import { isUnresolvedState } from '@/server/unconfirmed-retry';

type PreviousWithdrawal =
  | WithdrawalState
  | (Omit<UnconfirmedWriteState, 'kind'> & { kind: 'UNKNOWN_OUTCOME' | 'IN_PROGRESS' });

const correlation = z
  .string()
  .regex(/^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|COR-[A-Z0-9-]{1,64})$/);
const submission = z.string().regex(/^sub_[A-Za-z0-9_-]{8,128}$/);

export async function submitDemandWithdrawal(
  previous: PreviousWithdrawal | null,
  form: FormData,
): Promise<WithdrawalState> {
  // The form locks after an uncertain send. A queued submit cannot replace it
  // or replay it with another reason. Only the fresh demand read reconciles it.
  if (previous && (isUnresolvedState(previous) || previous.kind === 'UNKNOWN_OUTCOME')) {
    const id = correlation.safeParse('correlationId' in previous ? previous.correlationId : null);
    const key = submission.safeParse('submissionId' in previous ? previous.submissionId : null);
    return {
      kind: 'UNCONFIRMED',
      correlationId: id.success ? id.data : '-',
      ...(key.success ? { submissionId: key.data } : {}),
    };
  }

  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };

  const result = await withdrawDemand(session, form);
  if (result.kind !== 'WITHDRAWN') return result;
  redirect(pageHref(session, `/procurement/demands/${result.id}`));
}
