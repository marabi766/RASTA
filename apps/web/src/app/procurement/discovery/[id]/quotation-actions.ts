'use server';

import { currentSession, missingSessionReason } from '@/server/current-session';
import {
  checkReceipt,
  writeQuotation,
  type QuotationResult,
  type ReceiptCheck,
} from '@/server/rfq-quotation';
import { isUnresolvedState } from '@/server/unconfirmed-retry';

export async function checkQuotationReceipt(input: unknown): Promise<ReceiptCheck> {
  try {
    const session = await currentSession();
    if (session) return await checkReceipt(session, input);
  } catch {
    // Keep transport details and the reason for an access denial private.
  }
  return { kind: 'UNAVAILABLE' };
}

async function attempt(form: FormData): Promise<QuotationResult> {
  try {
    const session = await currentSession();
    if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
    return await writeQuotation(session, form);
  } catch {
    // A transport failure may follow a commit. Never serialize the exception to the client.
    return { kind: 'UNCONFIRMED', correlationId: '-' };
  }
}

// Unlike redirecting actions, only an inline validated receipt settles an uncertain send.
export async function submitQuotation(
  previous: Extract<QuotationResult, { kind: 'UNCONFIRMED' }> | null,
  form: FormData,
): Promise<QuotationResult> {
  const result = await attempt(form);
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
