import { plainText } from '@rasta/contracts';
import { codePointLength, RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import { canonicalText } from '../quotation/dto';
import { prepareApprovalActor } from './approval-actors';
import {
  assertApprovalTermsCurrent,
  type ApprovalTerms,
  type VerifiedOpenedBid,
} from './approval-terms';
import type { SelectionBinding } from './selection';

const MAX_REASON_LENGTH = 500;
const command = z.strictObject({
  decision: z.enum(['GRANT', 'REJECT']),
  reason: codePointLength(plainText().overwrite(canonicalText), 0, MAX_REASON_LENGTH).optional(),
});

type Authorize = Awaited<ReturnType<typeof prepareApprovalActor>>;
type LockedRound = Omit<Parameters<Authorize>[0], 'currentStepOrder'> & {
  readonly id: string;
  readonly status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CONSUMED' | 'STALE';
  readonly currentStepOrder: number | null;
  readonly terms: ApprovalTerms;
};
type Target = Readonly<{ id: string; organizationId: string; currentStepOrder: number }>;
type Evidence = ReturnType<Authorize> & Readonly<{ decidedAt: string; reason: string | null }>;
type Transition =
  | { status: 'PENDING'; currentStepOrder: number; step: Evidence & { decision: 'APPROVED' } }
  | { status: 'APPROVED'; currentStepOrder: null; step: Evidence & { decision: 'APPROVED' } }
  | { status: 'REJECTED'; currentStepOrder: null; step: Evidence & { decision: 'REJECTED' } };

type Decide = (
  round: LockedRound,
  selection: SelectionBinding,
  opened: VerifiedOpenedBid,
  now: Date,
) => Readonly<Transition>;

function stale(): never {
  const message = 'Purchase order approval changed';
  throw new RastaError('CONFLICT', message, {
    details: [{ path: 'purchaseOrder', code: 'APPROVAL_STALE', message }],
    internalContext: { refusals: ['APPROVAL_STALE'] },
  });
}

/**
 * ADR-070 §6. Pin the authority-scoped request and step observed before locking.
 * Only input is client-supplied. Under the RFQ and request locks, pass the stored
 * round, verified selection and opened bid, and database time. The internal delta
 * is for atomic persistence and audit by the caller. It never issues an order.
 */
export async function prepareApprovalDecision(
  { id, organizationId, currentStepOrder }: Target,
  input: unknown,
  ...dependencies: Parameters<typeof prepareApprovalActor>
): Promise<Decide> {
  const parsed = command.safeParse(input);
  if (!parsed.success) throw RastaError.validation([]);
  const authorize = await prepareApprovalActor(...dependencies);

  return (round, selection, opened, now) => {
    if (
      round.id !== id ||
      round.terms.organizationId !== organizationId ||
      selection.organizationId !== organizationId
    )
      throw RastaError.notFound('PurchaseOrderApproval');
    if (round.status !== 'PENDING' || round.currentStepOrder !== currentStepOrder) stale();

    const actor = authorize({ ...round, currentStepOrder }, now);
    assertApprovalTermsCurrent(round.terms, selection, opened);
    const evidence = {
      ...actor,
      decidedAt: now.toISOString(),
      reason: parsed.data.reason ?? null,
    };
    if (parsed.data.decision === 'REJECT')
      return Object.freeze({
        status: 'REJECTED',
        currentStepOrder: null,
        step: Object.freeze({ ...evidence, decision: 'REJECTED' }),
      });

    // authorize validated the full snapshot and applicable prefix. Keep original
    // policy ordinals even across gaps in the half-open amount ranges.
    const amount = BigInt(round.terms.amountMinor);
    const next = round.policy.steps.find(
      ({ stepOrder, minAmountMinor, maxAmountMinor }) =>
        stepOrder > actor.stepOrder &&
        (minAmountMinor === undefined || amount >= BigInt(minAmountMinor)) &&
        (maxAmountMinor === undefined || amount < BigInt(maxAmountMinor)),
    );
    const step = Object.freeze({ ...evidence, decision: 'APPROVED' });
    return next
      ? Object.freeze({ status: 'PENDING', currentStepOrder: next.stepOrder, step })
      : Object.freeze({ status: 'APPROVED', currentStepOrder: null, step });
  };
}
