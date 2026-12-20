'use server';

import { ID_PREFIXES, seedIdSchema } from '@rasta/contracts';
import { redirect } from 'next/navigation';
import { z } from 'zod';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { demandReasonSchema } from '@/server/demand-commands';
import { demandReplayWindowSeconds } from '@/server/demand-replay';
import { withdrawDemand, type WithdrawalState } from '@/server/demand-withdrawal';
import { fetchDemand } from '@/server/demands';
import { utcInstant } from '@/server/instant';
import { pageHref } from '@/server/page-context';
import { discoveryViews } from '@/server/rfq-capability';
import { compareRfqInstants } from '@/server/rfq-instant';
import { verifyPayload } from '@/server/signed-payload';
import { isBoundSubmissionId } from '@/server/submission';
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

// Only the original mintWithdrawal envelope can select the demand to read.
const WITHDRAWAL_PURPOSE = 'demand-withdraw';
const withdrawalReference = z.object({
  id: seedIdSchema(ID_PREFIXES.demandRequest),
  aggregationId: z.string().min(1),
  productId: z.string().min(1),
  quantity: z.number().int().positive(),
  submittedAt: utcInstant,
  withdrawalCutoff: utcInstant.nullable(),
  expectedVersion: z.number().int().positive(),
  submissionId: z.string(),
  issuedAt: z.number().int(),
  deadline: z.number().int(),
});

export type WithdrawalCheck =
  | Extract<WithdrawalState, { kind: 'REFUSED' }>
  | { kind: 'UNAVAILABLE' | 'SUBMITTED' }
  | { kind: 'WITHDRAWN'; detailHref: string };

export async function submitWithdrawalStatus(form: FormData): Promise<WithdrawalCheck> {
  const unavailable = { kind: 'UNAVAILABLE' } as const;
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (
    !discoveryViews(session).includes('aggregations') ||
    !(form instanceof FormData) ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok ||
    form.getAll(BASELINE_FIELD).length !== 1
  )
    return unavailable;

  const now = Date.now();
  const ref = verifyPayload(
    session,
    WITHDRAWAL_PURPOSE,
    form.get(BASELINE_FIELD),
    withdrawalReference,
    now,
  );
  if (
    !ref ||
    !isBoundSubmissionId(ref.submissionId, session) ||
    now >= Math.min(ref.deadline, ref.issuedAt + demandReplayWindowSeconds() * 1000)
  )
    return unavailable;

  const result = await fetchDemand(session, ref.id);
  if (result.kind !== 'OK') return unavailable;
  const row = result.data;
  if (
    row.aggregationId !== ref.aggregationId ||
    row.productId !== ref.productId ||
    row.quantity !== ref.quantity ||
    row.submittedAt !== ref.submittedAt
  )
    return unavailable;

  if (
    row.status === 'SUBMITTED' &&
    row.version === ref.expectedVersion &&
    row.withdrawnAt === null &&
    row.withdrawReason === null
  )
    return { kind: 'SUBMITTED' };

  // An owned read establishes current status, not which request committed.
  if (
    row.status !== 'WITHDRAWN' ||
    row.version !== ref.expectedVersion + 1 ||
    !demandReasonSchema.safeParse(row.withdrawReason).success ||
    !row.withdrawnAt ||
    compareRfqInstants(row.withdrawnAt, ref.submittedAt) < 0 ||
    (ref.withdrawalCutoff !== null &&
      compareRfqInstants(row.withdrawnAt, ref.withdrawalCutoff) >= 0)
  )
    return unavailable;
  return { kind: 'WITHDRAWN', detailHref: pageHref(session, `/procurement/demands/${ref.id}`) };
}
