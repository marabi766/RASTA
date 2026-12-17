'use server';

import { currentSession, missingSessionReason } from '@/server/current-session';
import { issueRfq, type IssueResult } from '@/server/rfq-issue';
import { isUnresolvedState } from '@/server/unconfirmed-retry';

async function attempt(form: FormData): Promise<IssueResult> {
  try {
    const session = await currentSession();
    if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
    return await issueRfq(session, form);
  } catch {
    return { kind: 'UNCONFIRMED', correlationId: '-' };
  }
}

export async function submitRfqIssue(
  previous: Extract<IssueResult, { kind: 'UNCONFIRMED' }> | null,
  form: FormData,
): Promise<IssueResult> {
  const result = await attempt(form);
  // A refused retry cannot settle an earlier post whose receipt was lost.
  if (result.kind !== 'CONFIRMED' && isUnresolvedState(previous)) {
    const id = previous?.correlationId;
    return {
      kind: 'UNCONFIRMED',
      correlationId:
        typeof id === 'string' &&
        /^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|COR-[A-Z0-9-]{1,64})$/.test(id)
          ? id
          : '-',
    };
  }
  return result;
}
