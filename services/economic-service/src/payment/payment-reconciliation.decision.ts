import { matchesRefundAttempt, refundStatusSchema, type RefundAttempt } from './refund-evidence';
import type { RefundStatusResult } from './provider';
import type { PaymentReconciliationKind } from './payment-reconciliation.repository';

/**
 * The reconciler's decision table (ADR-064 step B2, plan § 2.3), as a pure
 * function of what is on the row under lock and what the provider said.
 *
 * The rule it rests on: **nothing moves on an answer that is not an answer.**
 * `UNKNOWN`, a timeout, and a `NOT_FOUND` the provider does not vouch for all
 * mean "ask again later". Money moves only through the paths the request
 * already uses — step 3's reversal, the declined-hold release, `fail` — and a
 * reversal never takes money out of a wallet that is not ACTIVE.
 */

// Provider evidence retains the full attempt. Operator decisions use a separate path.
export type ProviderRefundAnswer = RefundStatusResult | 'UNREACHABLE' | null;

interface DecisionState {
  kind: PaymentReconciliationKind;
  intentStatus: string;
  /** `payment_intent.failure_reason`, read under the intent's row lock. */
  marker: string | null;
  walletStatus: string;
  /** For a REFUND task: whether the refund's escrow hold is still ACTIVE. */
  refundHoldActive: boolean;
}

export interface DecisionInput extends DecisionState {
  expected: RefundAttempt;
  /** Null when the provider was not asked (a known marker needs no question). */
  answer: ProviderRefundAnswer;
}

export type Resolution =
  | 'REFUNDED'
  | 'REFUND_DECLINED'
  | 'REFUND_NOT_REACHED'
  | 'UNCREDITED_REFUNDED'
  | 'UNCREDITED_DECLINED'
  | 'UNCREDITED_NOT_REACHED'
  | 'NOTHING_TO_RECONCILE';

export type Verdict =
  | { action: 'RECORD_REFUNDED'; resolution: 'REFUNDED' }
  | { action: 'RETURN_HOLD'; resolution: 'REFUND_DECLINED' | 'REFUND_NOT_REACHED' }
  | { action: 'FAIL_UNCREDITED'; resolution: 'UNCREDITED_REFUNDED' }
  | { action: 'MARK_CREDITABLE'; resolution: 'UNCREDITED_DECLINED' | 'UNCREDITED_NOT_REACHED' }
  | { action: 'NOOP'; resolution: 'NOTHING_TO_RECONCILE' }
  | { action: 'DEFER'; outcome: 'WALLET_NOT_ACTIVE' }
  | {
      action: 'RETRY';
      outcome: 'PROVIDER_OUTCOME_UNKNOWN' | 'PROVIDER_NOT_FOUND_UNCERTAIN' | 'PROVIDER_UNREACHABLE';
    }
  | {
      action: 'ESCALATE';
      outcome: 'HOLD_WITHOUT_MARKER' | 'PROVIDER_MISMATCH' | 'WALLET_MISMATCH' | 'INTENT_MISMATCH';
    };

const UNKNOWN_REFUND = new Set(['REFUND_REQUESTED', 'REFUND_UNKNOWN']);
export const REFUND_MARKERS: ReadonlySet<string> = new Set([
  'REFUND_REQUESTED',
  'REFUND_UNKNOWN',
  'REFUNDED_NOT_REVERSED',
  'REFUND_DECLINED_RELEASE_PENDING',
]);

/** Whether the provider must be asked before this marker can be resolved. */
export function needsProviderAnswer(
  kind: PaymentReconciliationKind,
  marker: string | null,
): boolean {
  if (marker === null) return false;
  return kind === 'REFUND' ? UNKNOWN_REFUND.has(marker) : marker === 'CAPTURED_REFUND_UNKNOWN';
}

/** The retry an answer that is not an answer calls for. */
function retryFor(answer: ProviderRefundAnswer): Verdict {
  if (answer === 'UNREACHABLE') return { action: 'RETRY', outcome: 'PROVIDER_UNREACHABLE' };
  if (answer?.refund === 'NOT_FOUND') {
    return { action: 'RETRY', outcome: 'PROVIDER_NOT_FOUND_UNCERTAIN' };
  }
  return { action: 'RETRY', outcome: 'PROVIDER_OUTCOME_UNKNOWN' };
}

/** What the provider's answer established, or null when it established nothing. */
export function established(
  answer: ProviderRefundAnswer,
  expected?: RefundAttempt,
): RefundOutcome | null {
  const parsed = refundStatusSchema.safeParse(answer);
  if (!parsed.success || !parsed.data.authoritative) return null;
  // A standalone classification has no effect. Every decision binds the locked attempt.
  if (!matchesRefundAttempt(parsed.data, expected ?? parsed.data)) return null;
  const { refund } = parsed.data;
  if (refund === 'NOT_FOUND') return 'NOT_REACHED';
  return refund === 'UNKNOWN' ? null : refund;
}

export type RefundOutcome = 'REFUNDED' | 'DECLINED' | 'NOT_REACHED';

export function decideReconciliation(input: DecisionInput): Verdict {
  const confirmed = input.expected ? established(input.answer, input.expected) : null;
  return decide(input, confirmed, input.answer);
}

// ADR-064 § 6: operator evidence goes through proposal and approval independently
// of the provider port. It cannot confer authority on a provider reply.
export function decideOperatorReconciliation(
  state: DecisionState,
  outcome: RefundOutcome,
): Verdict {
  return decide(state, outcome, null);
}

function decide(
  input: DecisionState,
  confirmed: RefundOutcome | null,
  answer: ProviderRefundAnswer,
): Verdict {
  if (input.kind === 'UNCREDITED_REFUND') return decideUncredited(input, confirmed, answer);
  const marker = input.marker;
  if (input.intentStatus !== 'CAPTURED' || marker === null || !REFUND_MARKERS.has(marker)) {
    // Settled elsewhere — unless its hold is still out, which nothing here may
    // guess about: that is a person's.
    return input.intentStatus === 'CAPTURED' && input.refundHoldActive
      ? { action: 'ESCALATE', outcome: 'HOLD_WITHOUT_MARKER' }
      : { action: 'NOOP', resolution: 'NOTHING_TO_RECONCILE' };
  }

  // Money back into the wallet: allowed whatever the wallet's status.
  if (marker === 'REFUND_DECLINED_RELEASE_PENDING') {
    return { action: 'RETURN_HOLD', resolution: 'REFUND_DECLINED' };
  }

  const outcome = marker === 'REFUNDED_NOT_REVERSED' ? 'REFUNDED' : confirmed;
  if (outcome === 'REFUNDED') {
    // The reversal takes money out of the wallet: never from one that is not
    // ACTIVE (PM ruling, round 2 on #143). It waits, held.
    return input.walletStatus === 'ACTIVE'
      ? { action: 'RECORD_REFUNDED', resolution: 'REFUNDED' }
      : { action: 'DEFER', outcome: 'WALLET_NOT_ACTIVE' };
  }
  if (outcome === 'DECLINED') return { action: 'RETURN_HOLD', resolution: 'REFUND_DECLINED' };
  if (outcome === 'NOT_REACHED') return { action: 'RETURN_HOLD', resolution: 'REFUND_NOT_REACHED' };
  return retryFor(answer);
}

function decideUncredited(
  input: DecisionState,
  outcome: RefundOutcome | null,
  answer: ProviderRefundAnswer,
): Verdict {
  if (input.intentStatus !== 'AUTHORIZED' || input.marker !== 'CAPTURED_REFUND_UNKNOWN') {
    return { action: 'NOOP', resolution: 'NOTHING_TO_RECONCILE' };
  }
  // No wallet money moves on either branch: nothing was credited.
  if (outcome === 'REFUNDED')
    return { action: 'FAIL_UNCREDITED', resolution: 'UNCREDITED_REFUNDED' };
  if (outcome === 'DECLINED') {
    return { action: 'MARK_CREDITABLE', resolution: 'UNCREDITED_DECLINED' };
  }
  if (outcome === 'NOT_REACHED') {
    return { action: 'MARK_CREDITABLE', resolution: 'UNCREDITED_NOT_REACHED' };
  }
  return retryFor(answer);
}

/** `min(base · 2^attempts, max)`, without overflowing on a large count. */
export function backoffSeconds(attempts: number, baseSeconds: number, maxSeconds: number): number {
  return Math.min(maxSeconds, baseSeconds * 2 ** Math.min(Math.max(attempts, 0), 30));
}

/** Past what the sweeper may try on its own: the attempt limit or the age limit. */
export function shouldEscalate(input: {
  /** Attempts including the one just made. */
  attempts: number;
  createdAt: Date;
  now: Date;
  maxAttempts: number;
  maxAgeHours: number;
}): boolean {
  const ageMs = input.now.getTime() - input.createdAt.getTime();
  return input.attempts >= input.maxAttempts || ageMs >= input.maxAgeHours * 3_600_000;
}
