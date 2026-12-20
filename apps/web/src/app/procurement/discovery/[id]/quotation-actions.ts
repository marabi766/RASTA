'use server';

import { createHmac, timingSafeEqual } from 'node:crypto';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { webServerEnv } from '@/server/env';
import {
  checkReceipt,
  writeQuotation,
  type QuotationRefusal,
  type QuotationResult,
  type ReceiptCheck,
} from '@/server/rfq-quotation';
import { isUnresolvedState } from '@/server/unconfirmed-retry';

const CORRELATION_ID = /^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|COR-[A-Z0-9-]{1,64})$/;
const RETRY_SEAL = /^[a-f0-9]{64}$/;
type Unconfirmed = Extract<QuotationResult, { kind: 'UNCONFIRMED' }> & {
  seal?: string;
  refusal?: QuotationRefusal;
};
export type QuotationActionResult = Exclude<QuotationResult, { kind: 'UNCONFIRMED' }> | Unconfirmed;

function unresolved(previous: unknown): Unconfirmed | null {
  if (!isUnresolvedState(previous)) return null;
  const { correlationId, seal } = previous as { correlationId?: unknown; seal?: unknown };
  return {
    kind: 'UNCONFIRMED',
    correlationId:
      typeof correlationId === 'string' && CORRELATION_ID.test(correlationId) ? correlationId : '-',
    ...(typeof seal === 'string' && RETRY_SEAL.test(seal) ? { seal } : {}),
  };
}

async function inspect(input: unknown): Promise<ReceiptCheck> {
  try {
    const session = await currentSession();
    if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
    return await checkReceipt(session, input);
  } catch {
    // Keep transport details private.
  }
  return { kind: 'UNAVAILABLE' };
}

// A read describes the latest receipt, never the outcome of the held command.
export async function checkQuotationReceipt(
  previousOrReference: unknown,
  reference?: unknown,
): Promise<ReceiptCheck | (Unconfirmed & { check: ReceiptCheck })> {
  const held = unresolved(previousOrReference);
  if (!held) return inspect(previousOrReference);
  return { ...held, check: await inspect(reference) };
}

// Include the session-bound signed baseline (with its submission ID), CSRF and
// every entry including duplicates. Never expose a guessable hash of bid terms.
function retrySeal(form: FormData): string | null {
  const entries = Array.from(form.entries());
  if (entries.some(([, value]) => typeof value !== 'string')) return null;
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update('rfq-quotation-retry:v1\0')
    .update(JSON.stringify(entries))
    .digest('hex');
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

// Only an inline validated receipt for the exact same request settles an uncertain send.
export async function submitQuotation(
  previous: Unconfirmed | null,
  form: FormData,
): Promise<QuotationActionResult> {
  const held = unresolved(previous);
  if (previous !== null && !held) return { kind: 'INVALID' };
  if (!(form instanceof FormData)) return held ?? { kind: 'INVALID' };
  const seal = retrySeal(form);
  if (!seal) return held ?? { kind: 'INVALID' };
  if (held && (!held.seal || !timingSafeEqual(Buffer.from(held.seal), Buffer.from(seal))))
    return held;

  const result = await attempt(form);
  if (held && result.kind === 'REFUSED') return { ...held, refusal: result.reason };
  if (held && result.kind !== 'CONFIRMED') return held;
  return result.kind === 'UNCONFIRMED' ? { ...result, seal } : result;
}
