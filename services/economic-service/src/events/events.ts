import { z } from 'zod';
import { BUSINESS_LINES, describeLegacyRefusal, legacyParse } from '@rasta/contracts';
import { COMMISSION_OUTCOMES } from '../commission/rule-engine';

/**
 * Events published by economic-service, on `rasta.economic.v1`.
 *
 * The names come from the platform catalogue (docs/events/README.md § Economic
 * and docs/07 § 7.5) rather than being coined here. Every one of them is in
 * `NEVER_AUTO_REPLAY` in `@rasta/contracts`, which is not decoration: replaying
 * a settlement out of a dead-letter topic without first establishing what
 * actually happened to the money is a larger risk than the original failure
 * (docs/runbooks/replay-dlq.md).
 *
 * ## Money on these events
 *
 * Amounts are **strings in minor units** beside an explicit `currency`, never
 * JSON numbers — a rial figure past `Number.MAX_SAFE_INTEGER` does not survive
 * a JSON round trip (ADR-022). Rates are integer basis points.
 *
 * The flat `amountMinor` + `currency` pair is used rather than the nested
 * `{ amountMinor, currency }` object, matching the shape maintenance-service
 * already publishes and asset-service already reads. One representation on the
 * wire is worth more than the tidier of two.
 *
 * ## What these payloads never carry
 *
 * No account numbers, no provider tokens, no personal data. An event lives in
 * a durable log every service reads and retains for seven days (docs/07 §
 * 7.3), and a financial payload sitting there is a liability rather than a
 * convenience (AGENTS.md S-09). Consumers that need detail read it back
 * through the API, under authorization.
 */

export const ECONOMIC_EVENTS = {
  WALLET_OPENED: 'WALLET_OPENED',
  FUNDS_HELD: 'FUNDS_HELD',
  FUNDS_RELEASED: 'FUNDS_RELEASED',
  PAYMENT_AUTHORIZED: 'PAYMENT_AUTHORIZED',
  PAYMENT_COMPLETED: 'PAYMENT_COMPLETED',
  PAYMENT_FAILED: 'PAYMENT_FAILED',
  PAYMENT_CAPTURE_UNRECONCILED: 'PAYMENT_CAPTURE_UNRECONCILED',
  PAYMENT_REFUND_UNRECONCILED: 'PAYMENT_REFUND_UNRECONCILED',
  PAYMENT_REFUNDED: 'PAYMENT_REFUNDED',
  PAYMENT_REFUND_FAILED: 'PAYMENT_REFUND_FAILED',
  PAYMENT_RECONCILIATION_ESCALATED: 'PAYMENT_RECONCILIATION_ESCALATED',
  PAYMENT_RECONCILIATION_RESOLVED: 'PAYMENT_RECONCILIATION_RESOLVED',
  PAYMENT_RECONCILIATION_OPERATOR_ACTION: 'PAYMENT_RECONCILIATION_OPERATOR_ACTION',
  COMMISSION_APPLIED: 'COMMISSION_APPLIED',
  REWARD_GRANTED: 'REWARD_GRANTED',
  REWARD_LEVEL_CHANGED: 'REWARD_LEVEL_CHANGED',
  SETTLEMENT_COMPLETED: 'SETTLEMENT_COMPLETED',
  SETTLEMENT_REFUSED: 'SETTLEMENT_REFUSED',
  JOURNAL_POSTED: 'JOURNAL_POSTED',
  COMMISSION_RULE_CHANGED: 'COMMISSION_RULE_CHANGED',
  REWARD_RULE_CHANGED: 'REWARD_RULE_CHANGED',
  PARTICIPATION_RULE_CHANGED: 'PARTICIPATION_RULE_CHANGED',
  RECOGNITION_RULE_CHANGED: 'RECOGNITION_RULE_CHANGED',
  TRANSACTION_STATUS_CHANGED: 'TRANSACTION_STATUS_CHANGED',
} as const;

export type EconomicEventName = (typeof ECONOMIC_EVENTS)[keyof typeof ECONOMIC_EVENTS];

/** A non-negative integer amount in minor units, as a string (ADR-022). */
const amountMinor = z.string().regex(/^\d{1,30}$/);

const currency = z.string().min(3).max(8);

// ---------------------------------------------------------------------------
// Wallet
// ---------------------------------------------------------------------------

/**
 * An organization now has a wallet.
 *
 * notification-service is the catalogue's consumer. Carries no balance,
 * because a newly opened wallet has none and an event that announces "0" would
 * be read by somebody as a balance update.
 */
export const walletOpenedPayload = z.object({
  walletId: z.string(),
  organizationId: z.string(),
  currency,
  openedAt: z.string(),
});

/**
 * Funds moved into escrow against an obligation.
 *
 * The Saga event: marketplace-service advances an order on it. `reference` is
 * the transaction the hold secures, which is how a consumer correlates it back
 * to its own order without this service knowing what an order is.
 */
export const fundsHeldPayload = z.object({
  holdId: z.string(),
  walletId: z.string(),
  organizationId: z.string(),
  transactionId: z.string(),
  reference: z.string(),
  referenceType: z.string(),
  amountMinor,
  currency,
  heldAt: z.string(),
});

/**
 * An escrow hold was resolved.
 *
 * `resolution` distinguishes the two outcomes — `RELEASED` to the payee as
 * part of a settlement, `REFUNDED` back to the payer — because a consumer
 * compensating a cancelled order and a consumer completing a fulfilled one
 * need opposite reactions, and inferring which from the absence of a later
 * event is how a Saga hangs.
 */
export const fundsReleasedPayload = z.object({
  holdId: z.string(),
  walletId: z.string(),
  organizationId: z.string(),
  transactionId: z.string(),
  reference: z.string(),
  amountMinor,
  currency,
  resolution: z.enum(['RELEASED', 'REFUNDED']),
  resolvedAt: z.string(),
});

// ---------------------------------------------------------------------------
// Payment
// ---------------------------------------------------------------------------

/**
 * The provider authorised a payment.
 *
 * `simulated` is on the wire, not only in the database. A consumer, a
 * dashboard or an operator reading the topic must be able to tell that no real
 * money moved without knowing which provider was configured at the time —
 * ADR-024 forbids any claim of a bank connection, and silence is a claim.
 */
export const paymentAuthorizedPayload = z.object({
  paymentIntentId: z.string(),
  organizationId: z.string(),
  walletId: z.string(),
  amountMinor,
  currency,
  provider: z.string(),
  simulated: z.boolean(),
  authorizedAt: z.string(),
});

/** The payment completed and the wallet was credited. */
export const paymentCompletedPayload = z.object({
  paymentIntentId: z.string(),
  organizationId: z.string(),
  walletId: z.string(),
  transactionId: z.string(),
  journalId: z.string(),
  amountMinor,
  currency,
  provider: z.string(),
  simulated: z.boolean(),
  completedAt: z.string(),
});

/**
 * The payment failed.
 *
 * Immediate compensation emits CAPTURE_COMPENSATED unless the more specific
 * WALLET_BALANCE_LIMIT applies. Reconciliation emits CAPTURE_NOT_CREDITED
 * alongside the UNCREDITED_REFUNDED resolution.
 * `reason` is a failure code, never a raw provider message: a
 * message can contain a masked card number or an account reference, and this
 * payload is retained for seven days in a log every service can read
 * (AGENTS.md S-09).
 */
export const paymentFailedPayload = z.object({
  paymentIntentId: z.string(),
  organizationId: z.string(),
  amountMinor,
  currency,
  provider: z.string(),
  simulated: z.boolean(),
  reason: z.string(),
  failedAt: z.string(),
});
/**
 * The provider captured the money, the wallet could not be credited, and
 * returning the capture at the provider did not succeed (Codex round 2 on
 * #121, F2). The intent stays AUTHORIZED: the payer has been charged and
 * nothing is credited.
 *
 * `providerRefund` says which of two very different states that is (ADR-064,
 * U6):
 *
 *   `DECLINED` — the provider answered and refused the refund, so it still
 *     holds the capture. `failure_reason = CAPTURED_NOT_CREDITED`; a same-key
 *     retry credits it once the wallet has room.
 *   `UNKNOWN`  — the refund call failed without an answer. The provider may
 *     have refunded. `failure_reason = CAPTURED_REFUND_UNKNOWN`; nothing
 *     credits it until the provider's own state is established.
 *
 * Published in the transaction that records the failure reason, so the alert
 * cannot be lost while the state persists. Codes only, no free text
 * (AGENTS.md S-09).
 */
export const paymentCaptureUnreconciledPayload = z.object({
  paymentIntentId: z.string(),
  organizationId: z.string(),
  walletId: z.string(),
  amountMinor,
  currency,
  provider: z.string(),
  simulated: z.boolean(),
  reason: z.enum(['WALLET_BALANCE_LIMIT', 'CAPTURE_NOT_CREDITED']),
  providerRefund: z.enum(['DECLINED', 'UNKNOWN']),
  detectedAt: z.string(),
});

/**
 * An operator refund whose outcome the ledger could not record (ADR-064, R2).
 *
 * The refund holds the amount in escrow before the provider is asked, so the
 * money cannot be spent while the answer is outstanding. Two outcomes leave
 * the intent CAPTURED with that hold still in place:
 *
 *   `PROVIDER_OUTCOME_UNKNOWN` — the provider call failed without an answer.
 *     The payer may have the money back. `failure_reason = REFUND_UNKNOWN`;
 *     a second refund is refused until the provider's state is established.
 *   `PROVIDER_DECLINED_RELEASE_PENDING` — the provider declined, and returning
 *     the held amount failed. `failure_reason =
 *     REFUND_DECLINED_RELEASE_PENDING`; a retry of the refund returns the hold
 *     and never asks the provider again.
 *   `REVERSAL_FAILED` / `INSUFFICIENT_BALANCE` — the provider refunded and the
 *     reversal could not be written. `failure_reason = REFUNDED_NOT_REVERSED`;
 *     a retry of the refund reverses it without asking the provider again.
 *   `WALLET_NOT_ACTIVE` — the provider refunded and the wallet was frozen or
 *     closed by the time the reversal was recorded (under its lock). The same
 *     `REFUNDED_NOT_REVERSED`, the amount still held; the reconciler defers it
 *     until the wallet is ACTIVE, then reverses it once — while its task is
 *     PENDING. Past `ECONOMIC_PAYMENT_RECONCILER_MAX_AGE_HOURS` (72 h by
 *     default) the task is ESCALATED, which reactivation alone does not
 *     resume: the operator's procedure is docs/runbooks/payment-refund-stuck.md
 *     § 2.
 *
 * Published in the transaction that records the failure reason. Codes only.
 */
export const paymentRefundUnreconciledPayload = z.object({
  paymentIntentId: z.string(),
  organizationId: z.string(),
  walletId: z.string(),
  amountMinor,
  currency,
  provider: z.string(),
  simulated: z.boolean(),
  reason: z.enum([
    'PROVIDER_OUTCOME_UNKNOWN',
    'PROVIDER_DECLINED_RELEASE_PENDING',
    'INSUFFICIENT_BALANCE',
    'WALLET_NOT_ACTIVE',
    'REVERSAL_FAILED',
  ]),
  detectedAt: z.string(),
});

/**
 * A top-up was refunded (ADR-064 § 9): the provider returned the money, the
 * refund hold went back to the wallet, the top-up journal was reversed and
 * the intent is `REFUNDED`.
 *
 * Published in the transaction that records the refund — `recordRefund`, the
 * one path the operator's HTTP refund, the reconciler and an approved operator
 * resolution all share — so it is announced exactly when, and only when, the
 * refund is on the ledger. `reversalJournalId` is the `REVERSAL` journal that
 * undid the top-up; `refundedBy` the actor recorded on it. Codes and
 * identifiers only: no instrument, no free-text reason (S-09).
 */
export const paymentRefundedPayload = z.object({
  paymentIntentId: z.string(),
  organizationId: z.string(),
  walletId: z.string(),
  amountMinor,
  currency,
  reversalJournalId: z.string(),
  refundedBy: z.string().min(1),
  provider: z.string(),
  simulated: z.boolean(),
  refundedAt: z.string(),
});

/**
 * The provider declined a refund (ADR-064 § 9): it still holds the money, the
 * refund hold went back to the wallet and the intent is an ordinary CAPTURED
 * top-up again.
 *
 * Published in the transaction that returns the hold — `returnDeclinedHold`,
 * shared by the HTTP refund and the reconciler — and only when that
 * transaction is the one that returned it, so a retry after an ambiguous
 * failure does not announce the decline twice. And at most once per intent and
 * provider refund key (`payment_refund_decline`'s primary key), so the same
 * request replayed after its idempotency key was released does not either. A
 * refund that never reached the provider is not a decline and is not announced
 * here (its resolution is `PAYMENT_RECONCILIATION_RESOLVED` with
 * `REFUND_NOT_REACHED`). Codes only.
 */
export const paymentRefundFailedPayload = z.object({
  paymentIntentId: z.string(),
  organizationId: z.string(),
  walletId: z.string(),
  amountMinor,
  currency,
  reason: z.enum(['PROVIDER_DECLINED']),
  provider: z.string(),
  simulated: z.boolean(),
  failedAt: z.string(),
});

/** What a reconciliation task is for (ADR-064 step B). */
const reconciliationKind = z.enum(['REFUND', 'UNCREDITED_REFUND']);

/** The markers a reconciliation task can find on its intent (B0). */
const unfinishedRefundMarker = z.enum([
  'REFUND_REQUESTED',
  'REFUND_UNKNOWN',
  'REFUNDED_NOT_REVERSED',
  'REFUND_DECLINED_RELEASE_PENDING',
  'CAPTURED_REFUND_UNKNOWN',
]);

/** A closed code: upper-case letters and underscores, never free text (S-09). */
const code = z.string().regex(/^[A-Z][A-Z_]{0,63}$/);

/**
 * A reference to an operator's evidence — a ticket or a document id — never
 * free text (ADR-064 step B3, Q-82). The table's `ck_payment_resolution_evidence`
 * is the same pattern; the request DTO validates with it too.
 */
export const EVIDENCE_REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{2,127}$/;
const evidenceReference = z.string().regex(EVIDENCE_REFERENCE_PATTERN);

/**
 * The reconciler gave up on its own and handed an unfinished refund to a
 * person (ADR-064 step B2).
 *
 * After `ECONOMIC_PAYMENT_RECONCILER_MAX_ATTEMPTS` unanswered questions, or
 * `…_MAX_AGE_HOURS` since the task was opened, or on a state it must not
 * guess about (`HOLD_WITHOUT_MARKER`). **The hold stays**: escalation changes
 * who decides, not where the money is. Published in the transaction that
 * marks the task ESCALATED; audit-service keeps it as the record. `marker` is
 * null only when the intent no longer carries one.
 */
export const paymentReconciliationEscalatedPayload = z.object({
  paymentIntentId: z.string(),
  organizationId: z.string(),
  walletId: z.string(),
  kind: reconciliationKind,
  marker: unfinishedRefundMarker.nullable(),
  lastOutcome: code,
  attempts: z.number().int().nonnegative(),
  amountMinor,
  currency,
  provider: z.string(),
  simulated: z.boolean(),
  escalatedAt: z.string(),
});

/**
 * An unfinished refund was resolved by the reconciler (ADR-064 step B2) —
 * and, from step B3, by an approved operator resolution.
 *
 * `providerRefund` is the provider's answer the resolution rests on, or null
 * when the marker was a known outcome and nobody was asked. `resolvedBy` is
 * `PAYMENT_RECONCILER` for the sweeper. Published in the transaction that
 * moves the money (if any) and marks the task DONE. Codes only.
 */
export const paymentReconciliationResolvedPayload = z.object({
  paymentIntentId: z.string(),
  organizationId: z.string(),
  walletId: z.string(),
  kind: reconciliationKind,
  marker: unfinishedRefundMarker.nullable(),
  providerRefund: z.enum(['REFUNDED', 'DECLINED', 'NOT_FOUND']).nullable(),
  resolution: z.enum([
    'REFUNDED',
    'REFUND_DECLINED',
    'REFUND_NOT_REACHED',
    'UNCREDITED_REFUNDED',
    'UNCREDITED_DECLINED',
    'UNCREDITED_NOT_REACHED',
    'NOTHING_TO_RECONCILE',
  ]),
  resolvedBy: z.string().min(1),
  attempts: z.number().int().nonnegative(),
  amountMinor,
  currency,
  provider: z.string(),
  simulated: z.boolean(),
  resolvedAt: z.string(),
  // An operator resolution (step B3) also names both actors and the evidence:
  // `resolvedBy` is then the approver.
  resolutionId: z.string().optional(),
  proposedBy: z.string().min(1).optional(),
  approvedBy: z.string().min(1).optional(),
  evidenceReference: evidenceReference.optional(),
  fourEyes: z.boolean().optional(),
});

/**
 * An operator acted on a payment reconciliation without moving money
 * (ADR-064 § 6, step B3): `REQUEUED` an escalated task, `PROPOSED` a
 * resolution for a second resolver's approval, or `REJECTED` one. An approval
 * is `PAYMENT_RECONCILIATION_RESOLVED`. audit-service keeps it as the record
 * of who did what on which evidence. Codes, actors and the pattern-checked
 * evidence reference only — the free-text reason stays in this service.
 */
export const paymentReconciliationOperatorActionPayload = z.object({
  paymentIntentId: z.string(),
  organizationId: z.string(),
  walletId: z.string(),
  kind: reconciliationKind,
  action: z.enum(['REQUEUED', 'PROPOSED', 'REJECTED']),
  actor: z.string().min(1),
  /** For `REQUEUED`: the requeue row that keeps the reason (never on the event). */
  requeueId: z.string().nullable(),
  resolutionId: z.string().nullable(),
  providerOutcome: z.enum(['REFUNDED', 'DECLINED', 'NOT_REACHED']).nullable(),
  evidenceReference: evidenceReference.nullable(),
  /** For `REJECTED`: who proposed what was rejected. */
  proposedBy: z.string().min(1).nullable(),
  fourEyes: z.boolean(),
  amountMinor,
  currency,
  provider: z.string(),
  simulated: z.boolean(),
  occurredAt: z.string(),
});

// ---------------------------------------------------------------------------
// Commission
// ---------------------------------------------------------------------------

/**
 * Commission was charged on a settled transaction.
 *
 * analytics-service builds platform revenue from this, and audit-service keeps
 * it. `rateBasisPoints` and `ruleId` travel with the amount so the charge is
 * explicable years later, after the rule that produced it has been superseded
 * (docs/10 § 10.7).
 *
 * `ruleId` is nullable and that case is real rather than defensive: with no
 * active rule the commission is zero, and a zero commission with no rule is
 * exactly what ADR-023 requires the platform to record instead of guessing.
 *
 * ## Versions (docs/07 § 7.8)
 *
 * **v1** is the shape published before ADR-045, kept as a decoder so that
 * every v1 record already in the log, a dead-letter topic or a replay still
 * reads. **v2** — published from ADR-045 on — adds `businessLine` and
 * `outcome`, both required: revenue per line, and `NO_ACTIVE_RULE` named
 * rather than left to be read off a null `ruleId`. `businessLine` is null
 * where the transaction's source sent none (docs/24 Q-130).
 */
export const commissionAppliedPayloadV1 = z.object({
  commissionId: z.string(),
  transactionId: z.string(),
  organizationId: z.string(),
  ruleId: z.string().nullable(),
  rateBasisPoints: z.number().int().min(0).max(10_000),
  grossAmountMinor: amountMinor,
  amountMinor,
  currency,
  appliedAt: z.string(),
});

export const commissionAppliedPayloadV2 = z
  .object({
    commissionId: z.string(),
    transactionId: z.string(),
    organizationId: z.string(),
    ruleId: z.string().nullable(),
    businessLine: z.enum(BUSINESS_LINES).nullable(),
    outcome: z.enum(COMMISSION_OUTCOMES),
    rateBasisPoints: z.number().int().min(0).max(10_000),
    grossAmountMinor: amountMinor,
    amountMinor,
    currency,
    appliedAt: z.string(),
  })
  .refine(
    // As `ck_commission_outcome` holds the row: the two never tell two stories.
    (applied) => (applied.outcome === 'NO_ACTIVE_RULE') === (applied.ruleId === null),
    'outcome is NO_ACTIVE_RULE exactly when ruleId is null',
  );

// ---------------------------------------------------------------------------
// Reward
// ---------------------------------------------------------------------------

/**
 * A reward was granted.
 *
 * `monetised` says whether it carried rial value (ADR-033). Without it a
 * consumer would have to infer the answer from `creditAmountMinor === "0"`,
 * which is the same shape as a rule whose rate is configured but rounds to
 * nothing — two different facts that must not look identical.
 */
export const rewardGrantedPayload = z.object({
  rewardId: z.string(),
  organizationId: z.string(),
  userId: z.string(),
  ruleId: z.string(),
  triggerEvent: z.string(),
  sourceReference: z.string(),
  points: z.number().int().positive(),
  creditAmountMinor: amountMinor,
  currency,
  monetised: z.boolean(),
  journalId: z.string().nullable(),
  grantedAt: z.string(),
});

/**
 * A subject crossed a level threshold.
 *
 * `from` is nullable for the first level a subject ever reaches — there is no
 * previous level, and an empty string would be a value that looks like one.
 */
export const rewardLevelChangedPayload = z.object({
  organizationId: z.string(),
  userId: z.string(),
  from: z.string().nullable(),
  to: z.string(),
  totalPoints: z.number().int().nonnegative(),
  changedAt: z.string(),
});

// ---------------------------------------------------------------------------
// Transaction lifecycle
// ---------------------------------------------------------------------------

/** Every status a transaction can hold (the Prisma enum, restated for the wire). */
const transactionStatus = z.enum([
  'CREATED',
  'HELD',
  'PENDING_SETTLEMENT',
  'DISPUTED',
  'SETTLED',
  'PARTIALLY_REVERSED',
  'REVERSED',
  'REFUNDED',
  'CANCELLED',
  'FAILED',
]);

/**
 * A transaction was recorded, or moved from one status to another, by whom
 * and when (AGENTS.md S-06; economic batch 2, item b).
 *
 * The audit record of every lifecycle step that has no money event of its
 * own: an obligation recorded with or without a hold, a receipt confirmed,
 * a cancellation, a dispute and its resolution, a refund. Settlement keeps
 * `SETTLEMENT_COMPLETED`, which already says who and when. audit-service
 * keeps it (the economic topic is projected into the trail as a whole).
 *
 * `action` is the state-machine event that caused the move, or `CREATE` /
 * `RECORD_AUTHORISED_OBLIGATION` for a transaction that did not exist
 * before, in which case `fromStatus` is null. No free-text reason travels:
 * a dispute reason is whatever a person typed, and this log is retained
 * where every service can read it (S-09). It stays on the row, under
 * authorization.
 */
export const transactionStatusChangedPayload = z
  .object({
    transactionId: z.string(),
    organizationId: z.string(),
    counterpartyOrganizationId: z.string().nullable(),
    transactionType: z.string(),
    action: z.enum([
      'CREATE',
      'RECORD_AUTHORISED_OBLIGATION',
      'AUTHORISE_SETTLEMENT',
      'DISPUTE',
      'RESOLVE_DISPUTE',
      'CANCEL',
      'REFUND',
    ]),
    fromStatus: transactionStatus.nullable(),
    toStatus: transactionStatus,
    grossAmountMinor: amountMinor,
    currency,
    changedBy: z.string(),
    changedAt: z.string(),
  })
  .refine(
    (change) =>
      (change.fromStatus === null) ===
      (change.action === 'CREATE' || change.action === 'RECORD_AUTHORISED_OBLIGATION'),
    'fromStatus is null exactly when the transaction was created',
  );

// ---------------------------------------------------------------------------
// Settlement and ledger
// ---------------------------------------------------------------------------

/**
 * A transaction was settled: escrow released, payee credited, commission
 * recognised — all in one journal (ADR-031).
 *
 * marketplace-service, supplier-service and notification-service are the
 * catalogue's consumers.
 */
export const settlementCompletedPayload = z.object({
  settlementId: z.string(),
  transactionId: z.string(),
  organizationId: z.string(),
  payerOrganizationId: z.string(),
  payeeOrganizationId: z.string(),
  journalId: z.string(),
  grossAmountMinor: amountMinor,
  commissionAmountMinor: amountMinor,
  netAmountMinor: amountMinor,
  currency,
  settledAt: z.string(),
});

/**
 * Why a settlement was refused with nothing moved — a closed list, recorded as
 * the refusal's audit trail (`SETTLEMENT_REFUSED`).
 *
 * `NO_ACTIVE_RULE`: no active commission rule covers the transaction's
 * business line, and settlement fails closed (docs/24 Q-29).
 */
export const SETTLEMENT_REFUSAL_REASONS = ['NO_ACTIVE_RULE'] as const;

/**
 * The transaction types a settlement can be refused for: every type an
 * obligation is recorded as (`TRANSACTION_TYPES`, `transaction/dto.ts` —
 * `events.spec.ts` holds the two equal); a top-up never settles. A closed list
 * here because audit-service stores the type of a refusal it projects, and
 * stores only what it can name (`settlement-refusal-projection.ts`).
 */
export const SETTLEMENT_REFUSAL_TRANSACTION_TYPES = [
  'MARKETPLACE_ORDER',
  'MAINTENANCE_SERVICE',
  'LOGISTICS',
  'CONSTRUCTION_STATEMENT',
  'PROCUREMENT_ORDER',
] as const;

/**
 * A settlement was refused, and nothing it would have written was: no journal,
 * no commission, no settlement, the transaction and the hold as they were.
 *
 * The audit record of the refusal (AGENTS.md S-06), written in the
 * settlement's own transaction once everything it wrote has been rolled back
 * to a savepoint, and committed before the 422 is answered: no refusal is
 * answered without its record. One per refused attempt. audit-service is the
 * consumer and projects it as `outcome=REFUSED` with the reason, the line and
 * the transaction type; an operator reads `reason` to know what to configure.
 */
export const settlementRefusedPayload = z
  .object({
    transactionId: z.string(),
    organizationId: z.string(),
    payerOrganizationId: z.string(),
    payeeOrganizationId: z.string(),
    transactionType: z.enum(SETTLEMENT_REFUSAL_TRANSACTION_TYPES),
    businessLine: z.enum(BUSINESS_LINES),
    reason: z.enum(SETTLEMENT_REFUSAL_REASONS),
    refusedBy: z.string(),
    refusedAt: z.string(),
  })
  .strict();

/**
 * A journal was posted.
 *
 * audit-service and analytics-service consume it, and between them they are
 * the reason the entries travel with it: an auditor reconstructing the ledger
 * from the event log must see both sides of every movement, or the log proves
 * nothing.
 *
 * It is the one payload here that grows with the size of the journal. Journals
 * in this domain have two or three legs; a bulk import that produced hundreds
 * would need a different shape, and does not exist.
 */
export const journalPostedPayload = z.object({
  journalId: z.string(),
  organizationId: z.string(),
  transactionId: z.string().nullable(),
  journalType: z.string(),
  currency,
  postedAt: z.string(),
  reversesJournalId: z.string().nullable(),
  entries: z
    .array(
      z.object({
        accountId: z.string(),
        organizationId: z.string(),
        direction: z.enum(['DEBIT', 'CREDIT']),
        amountMinor,
        currency,
      }),
    )
    .min(2),
});

// ---------------------------------------------------------------------------
// Governance configuration
// ---------------------------------------------------------------------------

/**
 * Whether a change record is internally consistent: a rule that was just
 * created had nothing before it, and a rule that was updated did.
 */
const changeIsCoherent = (change: { change: 'CREATED' | 'UPDATED'; before: unknown }) =>
  (change.change === 'CREATED') === (change.before === null);

const CHANGE_KINDS = ['CREATED', 'UPDATED'] as const;

/** A commission rule's terms at one moment, as v1 carried them: a type-only rule. */
const commissionRuleTermsV1 = z.object({
  organizationId: z.string().nullable(),
  transactionType: z.string(),
  rateBasisPoints: z.number().int().min(0).max(10_000),
  minAmountMinor: amountMinor.nullable(),
  maxAmountMinor: amountMinor.nullable(),
  validFrom: z.string(),
  validTo: z.string().nullable(),
  status: z.string(),
  label: z.string().nullable(),
});

/**
 * A commission rule's terms at one moment — the thing an auditor compares
 * (v2, ADR-045). `transactionType` is nullable, which v1 consumers would
 * misread as a different rule, hence the new version rather than an optional
 * field.
 */
const commissionRuleTermsV2 = z.object({
  organizationId: z.string().nullable(),
  /** Null only on a type-only rule from before business lines (docs/23 D-057). */
  businessLine: z.enum(BUSINESS_LINES).nullable(),
  /** Null for a rule that covers its whole line. */
  transactionType: z.string().nullable(),
  rateBasisPoints: z.number().int().min(0).max(10_000),
  minAmountMinor: amountMinor.nullable(),
  maxAmountMinor: amountMinor.nullable(),
  validFrom: z.string(),
  validTo: z.string().nullable(),
  status: z.string(),
  label: z.string().nullable(),
});

/**
 * A commission rule was created or changed, by whom, and from what to what.
 *
 * docs/10 § 10.7 and ADR-023 require every rate change to be recorded with
 * who applied the steering group's decision. `updatedBy` on the row says who
 * touched it last and nothing about what it was before; this event is the
 * record, and audit-service keeps it (the economic topic is projected into
 * the audit trail as a whole).
 *
 * The rate itself never appears as a change: once a rule exists its rate is
 * fixed, and a new rate is a new rule. So an `UPDATED` record shows a rule
 * ended, withdrawn, reinstated or relabelled — never repriced (docs/23 D-057).
 *
 * v1 is the type-only shape published before ADR-045, kept as a decoder; v2
 * is published from ADR-045 on (docs/07 § 7.8).
 */
export const commissionRuleChangedPayloadV1 = z
  .object({
    ruleId: z.string(),
    change: z.enum(CHANGE_KINDS),
    changedBy: z.string(),
    changedAt: z.string(),
    before: commissionRuleTermsV1.nullable(),
    after: commissionRuleTermsV1,
  })
  .refine(changeIsCoherent, 'before is null exactly when the rule was created');

export const commissionRuleChangedPayloadV2 = z
  .object({
    ruleId: z.string(),
    change: z.enum(CHANGE_KINDS),
    changedBy: z.string(),
    changedAt: z.string(),
    before: commissionRuleTermsV2.nullable(),
    after: commissionRuleTermsV2,
  })
  .refine(changeIsCoherent, 'before is null exactly when the rule was created');

/** A reward rule's terms at one moment. */
const rewardRuleTerms = z.object({
  organizationId: z.string().nullable(),
  triggerEvent: z.string(),
  rewardType: z.string(),
  condition: z.record(z.string(), z.unknown()).nullable(),
  points: z.number().int().positive(),
  creditPerPointMinor: amountMinor.nullable(),
  periodCap: z.number().int().positive().nullable(),
  periodType: z.string().nullable(),
  validFrom: z.string(),
  validTo: z.string().nullable(),
  status: z.string(),
  label: z.string().nullable(),
});

/** The reward counterpart of `COMMISSION_RULE_CHANGED`, for the same reason. */
export const rewardRuleChangedPayload = z
  .object({
    ruleId: z.string(),
    change: z.enum(CHANGE_KINDS),
    changedBy: z.string(),
    changedAt: z.string(),
    before: rewardRuleTerms.nullable(),
    after: rewardRuleTerms,
  })
  .refine(changeIsCoherent, 'before is null exactly when the rule was created');

/** A participation rule version's terms (ADR-047 § 1, docs/24 Q-139). */
const participationRuleTerms = z.object({
  version: z.number().int().positive(),
  windowDays: z.number().int().positive(),
  contributions: z
    .array(
      z.object({
        triggerEvent: z.string(),
        weight: z.number().int().positive(),
        maxPerWindow: z.number().int().positive().nullable(),
      }),
    )
    .min(1),
  label: z.string().nullable(),
});

/**
 * A new participation rule version, and who created it — the audit record of
 * the rule (AGENTS.md S-06). A version is never edited, so `change` is only
 * ever `CREATED` and `before` is the version it replaced, or null for the
 * first: the before/after pair the other rule events carry, across versions.
 */
export const participationRuleChangedPayload = z
  .object({
    ruleId: z.string(),
    change: z.literal('CREATED'),
    changedBy: z.string(),
    changedAt: z.string(),
    before: participationRuleTerms.nullable(),
    after: participationRuleTerms,
  })
  .refine(
    (payload) => payload.after.version === (payload.before ? payload.before.version + 1 : 1),
    'after is the version following before, and the first version follows none',
  );

/** A levels-and-badges version's terms (COM-012 criterion 2, docs/24 Q-140). */
const recognitionRuleTerms = z.object({
  version: z.number().int().positive(),
  basis: z.enum(['REWARD_POINTS_CUMULATIVE', 'PARTICIPATION_SCORE']),
  levels: z.array(
    z.object({
      rank: z.number().int().positive(),
      name: z.string(),
      threshold: z.number().int().nonnegative(),
    }),
  ),
  badges: z.array(
    z.object({ code: z.string(), name: z.string(), threshold: z.number().int().nonnegative() }),
  ),
  label: z.string().nullable(),
});

/**
 * A new levels-and-badges version, and who created it — the audit record of
 * the configuration (AGENTS.md S-06). As for the participation rule, a version
 * is never edited: `change` is only `CREATED`, and `before` is the version it
 * replaced, or null for the first.
 */
export const recognitionRuleChangedPayload = z
  .object({
    ruleId: z.string(),
    change: z.literal('CREATED'),
    changedBy: z.string(),
    changedAt: z.string(),
    before: recognitionRuleTerms.nullable(),
    after: recognitionRuleTerms,
  })
  .refine(
    (payload) => payload.after.version === (payload.before ? payload.before.version + 1 : 1),
    'after is the version following before, and the first version follows none',
  );

/**
 * The schema each event is published with now — its current version
 * ({@link ECONOMIC_EVENT_VERSIONS}).
 */
export const ECONOMIC_EVENT_SCHEMAS = {
  [ECONOMIC_EVENTS.WALLET_OPENED]: walletOpenedPayload,
  [ECONOMIC_EVENTS.FUNDS_HELD]: fundsHeldPayload,
  [ECONOMIC_EVENTS.FUNDS_RELEASED]: fundsReleasedPayload,
  [ECONOMIC_EVENTS.PAYMENT_AUTHORIZED]: paymentAuthorizedPayload,
  [ECONOMIC_EVENTS.PAYMENT_COMPLETED]: paymentCompletedPayload,
  [ECONOMIC_EVENTS.PAYMENT_FAILED]: paymentFailedPayload,
  [ECONOMIC_EVENTS.PAYMENT_CAPTURE_UNRECONCILED]: paymentCaptureUnreconciledPayload,
  [ECONOMIC_EVENTS.PAYMENT_REFUND_UNRECONCILED]: paymentRefundUnreconciledPayload,
  [ECONOMIC_EVENTS.PAYMENT_REFUNDED]: paymentRefundedPayload,
  [ECONOMIC_EVENTS.PAYMENT_REFUND_FAILED]: paymentRefundFailedPayload,
  [ECONOMIC_EVENTS.PAYMENT_RECONCILIATION_ESCALATED]: paymentReconciliationEscalatedPayload,
  [ECONOMIC_EVENTS.PAYMENT_RECONCILIATION_RESOLVED]: paymentReconciliationResolvedPayload,
  [ECONOMIC_EVENTS.PAYMENT_RECONCILIATION_OPERATOR_ACTION]:
    paymentReconciliationOperatorActionPayload,
  [ECONOMIC_EVENTS.COMMISSION_APPLIED]: commissionAppliedPayloadV2,
  [ECONOMIC_EVENTS.REWARD_GRANTED]: rewardGrantedPayload,
  [ECONOMIC_EVENTS.REWARD_LEVEL_CHANGED]: rewardLevelChangedPayload,
  [ECONOMIC_EVENTS.SETTLEMENT_COMPLETED]: settlementCompletedPayload,
  [ECONOMIC_EVENTS.SETTLEMENT_REFUSED]: settlementRefusedPayload,
  [ECONOMIC_EVENTS.JOURNAL_POSTED]: journalPostedPayload,
  [ECONOMIC_EVENTS.COMMISSION_RULE_CHANGED]: commissionRuleChangedPayloadV2,
  [ECONOMIC_EVENTS.REWARD_RULE_CHANGED]: rewardRuleChangedPayload,
  [ECONOMIC_EVENTS.PARTICIPATION_RULE_CHANGED]: participationRuleChangedPayload,
  [ECONOMIC_EVENTS.RECOGNITION_RULE_CHANGED]: recognitionRuleChangedPayload,
  [ECONOMIC_EVENTS.TRANSACTION_STATUS_CHANGED]: transactionStatusChangedPayload,
} as const satisfies Record<EconomicEventName, z.ZodTypeAny>;

/**
 * The `eventVersion` each event is published with (docs/07 § 7.8). 1 unless a
 * breaking change gave it a new one; the envelope carries it, and a consumer
 * decodes by it ({@link decodeEconomicPayload}).
 *
 * ADR-045 is the one breaking change so far: both commission events gained
 * required fields, and a rule's `transactionType` became nullable.
 */
export const ECONOMIC_EVENT_VERSIONS = {
  ...(Object.fromEntries(Object.values(ECONOMIC_EVENTS).map((name) => [name, 1])) as Record<
    EconomicEventName,
    number
  >),
  [ECONOMIC_EVENTS.COMMISSION_APPLIED]: 2,
  [ECONOMIC_EVENTS.COMMISSION_RULE_CHANGED]: 2,
} as const satisfies Record<EconomicEventName, number>;

/**
 * Every version of every event a reader may meet: the current one, and each
 * earlier one still in the log. A version is never removed while records of
 * it may be replayed (docs/07 § 7.8).
 */
export const ECONOMIC_EVENT_DECODERS: Readonly<
  Record<EconomicEventName, Readonly<Record<number, z.ZodTypeAny>>>
> = {
  ...(Object.fromEntries(
    Object.entries(ECONOMIC_EVENT_SCHEMAS).map(([name, schema]) => [
      name,
      { 1: schema } as Record<number, z.ZodTypeAny>,
    ]),
  ) as Record<EconomicEventName, Record<number, z.ZodTypeAny>>),
  [ECONOMIC_EVENTS.COMMISSION_APPLIED]: {
    1: commissionAppliedPayloadV1,
    2: commissionAppliedPayloadV2,
  },
  [ECONOMIC_EVENTS.COMMISSION_RULE_CHANGED]: {
    1: commissionRuleChangedPayloadV1,
    2: commissionRuleChangedPayloadV2,
  },
};

/**
 * Decodes a payload by the version its envelope names.
 *
 * A version this service never published is refused rather than read as the
 * nearest one: the shape it describes is unknown.
 */
export function decodeEconomicPayload(
  eventName: EconomicEventName,
  eventVersion: number,
  payload: unknown,
): unknown {
  const schema = ECONOMIC_EVENT_DECODERS[eventName][eventVersion];
  if (!schema) {
    throw new Error(`${eventName} has no version ${String(eventVersion)}`);
  }
  return schema.parse(payload);
}

/**
 * Validates before the payload reaches the outbox.
 *
 * Publish-time validation is what keeps a malformed event out of the log
 * entirely (docs/07 § 7.8). For this domain the alternative is worse than
 * usual: an unreadable `SETTLEMENT_COMPLETED` is a payment that other services
 * never learn about, discovered in someone else's dead-letter topic where it
 * may not be replayed automatically.
 *
 * Returns the parsed payload typed to the event it belongs to, so that
 * whatever reads a field off it afterwards — the partition-key policy, above
 * all — is checked against that event's own schema rather than against
 * `unknown` (ADR-036).
 */
export function validateEconomicPayload<N extends EconomicEventName>(
  eventName: N,
  payload: unknown,
): z.infer<(typeof ECONOMIC_EVENT_SCHEMAS)[N]> {
  // The schema is selected by the same key as the return type; TypeScript
  // cannot correlate the two through a generic parameter, hence the assertion.
  const parsed = legacyParse(ECONOMIC_EVENT_SCHEMAS[eventName], payload);
  if (!parsed.success) {
    throw new Error(
      `${eventName} payload does not match its published contract: ${describeLegacyRefusal(parsed.refusal)}`,
    );
  }
  return parsed.data as z.infer<(typeof ECONOMIC_EVENT_SCHEMAS)[N]>;
}
