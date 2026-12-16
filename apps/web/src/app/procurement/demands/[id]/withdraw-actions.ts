'use server';

import { redirect } from 'next/navigation';

import { currentSession, missingSessionReason } from '@/server/current-session';
import { withdrawDemand, type WithdrawalState } from '@/server/demand-withdrawal';
import { pageHref } from '@/server/page-context';

export async function submitDemandWithdrawal(
  _previous: WithdrawalState | null,
  form: FormData,
): Promise<WithdrawalState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };

  const result = await withdrawDemand(session, form);
  if (result.kind !== 'WITHDRAWN') return result;
  redirect(pageHref(session, `/procurement/demands/${result.id}`));
}
