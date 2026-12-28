'use server';

import { createHash } from 'node:crypto';
import { redirect } from 'next/navigation';
import { z } from 'zod';

import { BASELINE_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { verifyCsrf } from '@/server/csrf';
import { demandReplayWindowSeconds } from '@/server/demand-replay';
import { pageHref } from '@/server/page-context';
import {
  finalizeEvaluation,
  evaluateQuotation,
  readEvaluationStatus,
  type EvaluationResult,
  type EvaluationCheck,
} from '@/server/rfq-evaluation';
import { rfqIdSchema } from '@/server/rfq-links';
import { canRequestReview, fetchBuyerEvaluation, fetchRfq } from '@/server/rfqs';
import type { WebSession } from '@/server/session';
import { verifyPayload } from '@/server/signed-payload';
import { isBoundSubmissionId } from '@/server/submission';
import { keepUnconfirmedWith } from '@/server/unconfirmed-retry';

type State =
  | { kind: 'IDLE' }
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | (UnconfirmedWriteState & { baseline?: string; evaluationCheck?: string })
  | Exclude<EvaluationResult, { kind: 'UNCONFIRMED' }>;

// Match mintFinalization's signed envelope. No RFQ or organization from the URL.
const FINALIZE = 'rfq-finalize';
const stampSchema = z.object({
  organizationId: z.string().min(1),
  id: rfqIdSchema,
  version: z.number().int().positive(),
  submissionId: z.string(),
  issuedAt: z.number().int(),
  deadline: z.number().int(),
});

function rankings(session: WebSession, id: string): string {
  return (
    pageHref(session, '/procurement/discovery/' + encodeURIComponent(id), {
      side: 'BUYER',
      evaluation: '1',
    }) + '#rfq-evaluation'
  );
}

type Check = UnconfirmedWriteState & { status?: 'PENDING' | 'UNAVAILABLE' };

// Hydrated React forms can include the server-rendered action reference. Keep it
// out of the signed-field checks and retry fingerprint, preserving duplicates.
function evaluationFields(form: FormData): FormData {
  const fields = new FormData();
  for (const [name, value] of form) {
    if (!/^\$ACTION_(?:KEY|REF_\d+|\d+:\d+)$/.test(name)) fields.append(name, value);
  }
  return fields;
}

export async function checkFinalization(previous: Check, form: FormData): Promise<Check> {
  // A read that cannot confirm rankings leaves the first send unresolved.
  // Browser state supplies display text only, never the authority or the outcome.
  const id = previous?.correlationId;
  const correlationId = typeof id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(id) ? id : '-';
  return {
    kind: 'UNCONFIRMED',
    correlationId,
    status: await readFinalization(evaluationFields(form)),
  };
}

async function readFinalization(form: FormData): Promise<'PENDING' | 'UNAVAILABLE'> {
  let href: string;
  try {
    const session = await currentSession();
    if (!session || Array.from(form.keys()).length !== 2 || !verifyCsrf(session, form).ok)
      return 'UNAVAILABLE';
    const now = Date.now();
    const stamp = verifyPayload(session, FINALIZE, form.get(BASELINE_FIELD), stampSchema, now);
    if (
      !stamp ||
      !canRequestReview(session, stamp) ||
      !isBoundSubmissionId(stamp.submissionId, session) ||
      now >= Math.min(stamp.deadline, stamp.issuedAt + demandReplayWindowSeconds() * 1000)
    )
      return 'UNAVAILABLE';

    const rfq = await fetchRfq(session, stamp.id, 'BUYER');
    if (rfq.kind !== 'OK' || rfq.data.organizationId !== stamp.organizationId) return 'UNAVAILABLE';
    if (rfq.data.status === 'EVALUATING' && rfq.data.version === stamp.version) return 'PENDING';
    if (rfq.data.status !== 'EVALUATED' || rfq.data.version !== stamp.version + 1)
      return 'UNAVAILABLE';
    // The audited matrix read checks current evaluator access and conflicts.
    const matrix = await fetchBuyerEvaluation(session, rfq.data);
    if (matrix.kind !== 'OK') return 'UNAVAILABLE';
    href = rankings(session, stamp.id);
  } catch {
    return 'UNAVAILABLE';
  }
  redirect(href);
}

export async function checkEvaluation(form: FormData): Promise<EvaluationCheck> {
  try {
    const session = await currentSession();
    if (session) return await readEvaluationStatus(session, evaluationFields(form));
  } catch {
    // Keep an uncertain submission unresolved even when the audited read fails.
  }
  return { status: 'UNAVAILABLE' };
}

export async function submitEvaluation(previous: State | null, form: FormData): Promise<State> {
  return submit(previous, evaluationFields(form), false);
}

export async function submitFinalization(previous: State | null, form: FormData): Promise<State> {
  return submit(previous, evaluationFields(form), true);
}

async function submit(previous: State | null, form: FormData, finalize: boolean): Promise<State> {
  // An uncertain disqualification has only a read token. Never return a retry
  // fingerprint over its reason or dispatch a second write for that state.
  const retry = new FormData();
  if (finalize || form.get('decision') !== 'DISQUALIFIED') {
    const request = JSON.stringify(Array.from(form.entries()));
    retry.set(SUBMISSION_FIELD, createHash('sha256').update(request).digest('hex'));
  }
  return keepUnconfirmedWith<State>(
    previous ?? { kind: 'IDLE' },
    retry,
    async () => {
      const session = await currentSession();
      if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
      if (!finalize) return evaluateQuotation(session, form);
      const result = await finalizeEvaluation(session, form);
      if (result.kind === 'EVALUATED') redirect(rankings(session, result.id));
      // Hold the original signed target even if a refresh replaces the form props.
      const baseline = form.get(BASELINE_FIELD);
      return result.kind === 'UNCONFIRMED' && typeof baseline === 'string'
        ? { ...result, baseline }
        : result;
    },
    (correlationId, result, held) => {
      if (result.kind === 'RECORDED') return result;
      const evaluationCheck = held.kind === 'UNCONFIRMED' && held.evaluationCheck;
      return typeof evaluationCheck === 'string'
        ? { kind: 'UNCONFIRMED', correlationId, evaluationCheck }
        : { kind: 'UNCONFIRMED', correlationId };
    },
  );
}
