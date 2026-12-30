'use server';

import type { SessionRefusal } from '@/lib/session-refusal';
import { currentSession, missingSessionReason } from './current-session';
import { policyProposer } from './rfq-policy-proposer-transport';

type Proposer = ReturnType<typeof policyProposer>;
type ProposalResult<Operation extends keyof Proposer> =
  { kind: 'REFUSED'; reason: SessionRefusal } | Awaited<ReturnType<Proposer[Operation]>>;

// Keep the original form for duplicate-field and signature checks. ADR-070 §6
// leaves the proposer without a production transport.
export async function submitRfqPolicyDraft(form: FormData): Promise<ProposalResult<'create'>> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (!(form instanceof FormData)) return { kind: 'UNAVAILABLE' };
  return policyProposer().create(session, form);
}

export async function submitRfqPolicyProposal(form: FormData): Promise<ProposalResult<'submit'>> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (!(form instanceof FormData)) return { kind: 'UNAVAILABLE' };
  return policyProposer().submit(session, form);
}
