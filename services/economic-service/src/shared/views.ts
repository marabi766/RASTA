import { HttpStatus } from '@nestjs/common';
import { RastaError } from '@rasta/nest-common';
import { canonicalText } from './canonical';
import { formatMinor } from './money';
import type { JournalView, LedgerAccountView, LedgerEntryView } from '../ledger/dto';
import type { WalletHoldView, WalletView } from '../wallet/dto';
import type {
  DisputeTransactionDto,
  ResolveDisputeDto,
  TransactionDetailView,
  TransactionView,
} from '../transaction/dto';
import type { CommissionRuleView, CommissionView } from '../commission/dto';
import type { RewardBalanceView, RewardRuleApiView, RewardView } from '../reward/dto';
import type { PaymentIntentView } from '../payment/dto';

/**
 * Row-to-view mapping.
 *
 * Explicit whitelists rather than spreading the row, so a column added to the
 * schema is never published by accident — the difference between a considered
 * API and one that leaks whatever the last migration happened to add. In this
 * service that matters more than usual: several columns exist for the audit
 * trail and for reconciliation, and none of them belongs in a response.
 *
 * One conversion runs through every function here: **`bigint.toString()`, never
 * `Number(...)`.** Money crosses the wire as a string in minor units
 * (ADR-022), and a rial amount past 9.007e15 does not survive a JSON number.
 * The mapping layer is the last place that could get this wrong, which is why
 * it is the one place it is written.
 */

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

// ---------------------------------------------------------------------------
// Wallet
// ---------------------------------------------------------------------------

export interface WalletRow {
  id: string;
  organizationId: string;
  currency: string;
  status: string;
  ledgerBalanceMinor: bigint;
  pendingBalanceMinor: bigint;
  availableBalanceMinor: bigint;
  createdAt: Date;
  updatedAt: Date;
}

export function toWalletView(row: WalletRow): WalletView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    currency: row.currency,
    status: row.status,
    ledgerBalanceMinor: formatMinor(row.ledgerBalanceMinor),
    pendingBalanceMinor: formatMinor(row.pendingBalanceMinor),
    availableBalanceMinor: formatMinor(row.availableBalanceMinor),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface HoldRow {
  id: string;
  walletId: string;
  amountMinor: bigint;
  currency: string;
  status: string;
  reference: string;
  referenceType: string;
  placedAt: Date;
  placedBy: string;
  resolvedAt: Date | null;
  resolutionNote: string | null;
}

export function toHoldView(row: HoldRow): WalletHoldView {
  return {
    id: row.id,
    walletId: row.walletId,
    amountMinor: formatMinor(row.amountMinor),
    currency: row.currency,
    status: row.status,
    reference: row.reference,
    referenceType: row.referenceType,
    placedAt: row.placedAt.toISOString(),
    placedBy: row.placedBy,
    resolvedAt: iso(row.resolvedAt),
    resolutionNote: row.resolutionNote,
  };
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export interface AccountRow {
  id: string;
  organizationId: string;
  accountType: string;
  accountCode: string;
  purpose: string;
  currency: string;
  status: string;
  title: string | null;
}

export function toAccountView(row: AccountRow): LedgerAccountView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    accountType: row.accountType,
    accountCode: row.accountCode,
    purpose: row.purpose,
    currency: row.currency,
    status: row.status,
    title: row.title,
  };
}

export interface EntryRow {
  id: string;
  journalId: string;
  accountId: string;
  direction: string;
  amountMinor: bigint;
  currency: string;
  postedAt: Date;
  journal: { journalType: string; description: string; transactionId: string | null };
}

// A hold description repeats its transaction ID. Treat free text and the
// structured reference as one disclosure, closed by default on both reads.
export function toEntryView(row: EntryRow, visible?: ReadonlySet<string>): LedgerEntryView {
  const disclose = visible?.has(row.journalId);
  return {
    id: row.id,
    journalId: row.journalId,
    accountId: row.accountId,
    direction: row.direction,
    amountMinor: formatMinor(row.amountMinor),
    currency: row.currency,
    postedAt: row.postedAt.toISOString(),
    journalType: row.journal.journalType,
    description: disclose ? row.journal.description : row.journal.journalType,
    transactionId: disclose ? row.journal.transactionId : null,
  };
}

export interface JournalRow {
  id: string;
  organizationId: string;
  transactionId: string | null;
  journalType: string;
  description: string;
  postedAt: Date;
  postedBy: string;
  reversesId: string | null;
  reversalReason: string | null;
  correlationId: string;
  entries: {
    id: string;
    accountId: string;
    organizationId: string;
    direction: string;
    amountMinor: bigint;
    currency: string;
  }[];
}

export function toJournalView(row: JournalRow, visible?: ReadonlySet<string>): JournalView {
  const disclose = visible?.has(row.id);
  return {
    id: row.id,
    organizationId: row.organizationId,
    transactionId: disclose ? row.transactionId : null,
    journalType: row.journalType,
    description: disclose ? row.description : row.journalType,
    postedAt: row.postedAt.toISOString(),
    postedBy: row.postedBy,
    reversesId: row.reversesId,
    reversalReason: disclose ? row.reversalReason : null,
    correlationId: row.correlationId,
    entries: row.entries.map((entry) => ({
      id: entry.id,
      accountId: entry.accountId,
      organizationId: entry.organizationId,
      direction: entry.direction,
      amountMinor: formatMinor(entry.amountMinor),
      currency: entry.currency,
    })),
  };
}

// ---------------------------------------------------------------------------
// Transaction
// ---------------------------------------------------------------------------

export interface TransactionRowLike {
  id: string;
  organizationId: string;
  counterpartyOrganizationId: string | null;
  transactionType: string;
  businessLine: string | null;
  status: string;
  grossAmountMinor: bigint;
  commissionAmountMinor: bigint;
  netAmountMinor: bigint;
  currency: string;
  occurredAt: Date;
  sourceType: string | null;
  sourceReference: string | null;
  disputedAt: Date | null;
  disputedBy: string | null;
  disputeReason: string | null;
  disputeResolvedAt: Date | null;
  disputeResolvedBy: string | null;
  disputeResolution: string | null;
  settledAt: Date | null;
  failureReason: string | null;
  createdAt: Date;
  createdBy: string;
  /** Absent on a row that was not asked: not proven. */
  heldProven?: boolean;
}

export function toTransactionView(row: TransactionRowLike): TransactionView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    counterpartyOrganizationId: row.counterpartyOrganizationId,
    transactionType: row.transactionType,
    businessLine: row.businessLine,
    status: row.status,
    grossAmountMinor: formatMinor(row.grossAmountMinor),
    commissionAmountMinor: formatMinor(row.commissionAmountMinor),
    netAmountMinor: formatMinor(row.netAmountMinor),
    currency: row.currency,
    occurredAt: row.occurredAt.toISOString(),
    sourceType: row.sourceType,
    sourceReference: row.sourceReference,
    disputedAt: iso(row.disputedAt),
    disputedBy: row.disputedBy,
    disputeReason: row.disputeReason,
    disputeResolvedAt: iso(row.disputeResolvedAt),
    disputeResolvedBy: row.disputeResolvedBy,
    disputeResolution: row.disputeResolution,
    settledAt: iso(row.settledAt),
    failureReason: row.failureReason,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    heldProven: row.heldProven === true,
  };
}

export function toTransactionDetailView(
  row: TransactionRowLike & {
    legs: { organizationId: string; role: string; amountMinor: bigint; currency: string }[];
    commission: {
      id: string;
      ruleId: string | null;
      outcome: string;
      rateBasisPoints: number;
      amountMinor: bigint;
    } | null;
    settlement: { id: string; journalId: string; settledAt: Date } | null;
    // Optional so that a row built by hand without them — the documented
    // view's own spec builds one — still makes a view; absent reads as null.
    // A row read from the database always has them.
    settlementAuthorisedAt?: Date | null;
    settlementAuthorisedService?: string | null;
    settlementAuthorisationKey?: string | null;
    disputeId?: string | null;
    resolvedDisputeId?: string | null;
  },
): TransactionDetailView {
  return {
    ...toTransactionView(row),
    settlementAuthorisation: row.settlementAuthorisedAt
      ? {
          authorisedAt: row.settlementAuthorisedAt.toISOString(),
          service: row.settlementAuthorisedService ?? null,
          idempotencyKey: row.settlementAuthorisationKey ?? null,
        }
      : null,
    disputeId: row.disputeId ?? null,
    resolvedDisputeId: row.resolvedDisputeId ?? null,
    legs: row.legs.map((leg) => ({
      role: leg.role,
      organizationId: leg.organizationId,
      amountMinor: formatMinor(leg.amountMinor),
      currency: leg.currency,
    })),
    commission: row.commission
      ? {
          id: row.commission.id,
          ruleId: row.commission.ruleId,
          outcome: row.commission.outcome,
          rateBasisPoints: row.commission.rateBasisPoints,
          amountMinor: formatMinor(row.commission.amountMinor),
        }
      : null,
    settlement: row.settlement
      ? {
          id: row.settlement.id,
          journalId: row.settlement.journalId,
          settledAt: row.settlement.settledAt.toISOString(),
        }
      : null,
  };
}

/**
 * A transaction command's stored answer, as it is replayed (Codex on #352,
 * finding 2). One stored by the release before `resolvedDisputeId` existed
 * lacks it, and the documented view requires it: it is replayed with `null`,
 * which the view documents as "not attributed by identity": a reader cannot
 * tell which dispute that answer's resolution decided, and says so. An
 * answer that has the field is replayed as stored.
 */
export function storedTransactionDetailView(
  answer: TransactionDetailView | Omit<TransactionDetailView, 'resolvedDisputeId'>,
): TransactionDetailView {
  return 'resolvedDisputeId' in answer ? answer : { ...answer, resolvedDisputeId: null };
}

/** Match only the public fields. The returned view always comes from trusted evidence. */
export function matchesView(value: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') return value === expected;
  if (Array.isArray(expected)) {
    return (
      Array.isArray(value) &&
      value.length === expected.length &&
      expected.every((item, index) => matchesView(value[index], item))
    );
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(expected).every(([field, item]) =>
    matchesView((value as Record<string, unknown>)[field], item),
  );
}

function beforeSettlementView(
  row: Parameters<typeof toTransactionDetailView>[0],
  stored: Record<string, unknown>,
): TransactionDetailView {
  // Both legs carry the gross until settlement. Relation order is unspecified.
  const legs = [{ role: 'PAYER', organizationId: row.organizationId }];
  if (row.counterpartyOrganizationId) {
    legs.push({ role: 'PAYEE', organizationId: row.counterpartyOrganizationId });
    if (Array.isArray(stored.legs) && stored.legs[0]?.role === 'PAYEE') legs.reverse();
  }
  return toTransactionDetailView({
    ...row,
    heldProven: false,
    commissionAmountMinor: 0n,
    netAmountMinor: 0n,
    commission: null,
    settlement: null,
    settledAt: null,
    legs: legs.map((leg) => ({
      ...leg,
      amountMinor: row.grossAmountMinor,
      currency: row.currency,
    })),
  });
}

function checkedTransactionView(
  stored: Record<string, unknown>,
  expected: TransactionDetailView,
  verified: boolean,
  invalid: () => RastaError,
): TransactionDetailView {
  // Older responses did not attribute a resolution by identity (D-060).
  if (!verified && !('resolvedDisputeId' in stored)) {
    expected.resolvedDisputeId = null;
    if (!matchesView({ ...stored, resolvedDisputeId: null }, expected)) throw invalid();
  } else if (!matchesView(stored, expected)) throw invalid();
  return expected;
}

export function storedTerminalTransactionView(
  body: unknown,
  status: number | null,
  row: Parameters<typeof toTransactionDetailView>[0],
  verified = false,
): TransactionDetailView {
  const invalid = () => RastaError.internal('Inconsistent terminal transaction response');
  if (status !== HttpStatus.OK || !body || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid();
  }
  const stored = body as Record<string, unknown>;
  const expected = beforeSettlementView(row, stored);
  // Unlike a confirmation, these terminal outcomes can never have repriced legs.
  const { legs } = toTransactionDetailView(row);
  if (!matchesView(legs, expected.legs) && !matchesView(legs.reverse(), expected.legs)) {
    throw invalid();
  }
  return checkedTransactionView(stored, expected, verified, invalid);
}

const disputeFields = [
  'disputeId',
  'resolvedDisputeId',
  'disputedAt',
  'disputedBy',
  'disputeReason',
  'disputeResolvedAt',
  'disputeResolvedBy',
  'disputeResolution',
] as const;

function restoreDisputeFields(
  stored: Record<string, unknown>,
  expected: TransactionDetailView,
  invalid: () => RastaError,
): void {
  for (const field of disputeFields) {
    const value = stored[field];
    if (value !== null && typeof value !== 'string') throw invalid();
    expected[field] = value;
  }
}

/** Rebuild the public snapshot at the command, before any settlement or refund. */
export function storedDisputeView(
  body: unknown,
  status: number | null,
  row: Parameters<typeof toTransactionDetailView>[0] & { resolvedToPending: boolean },
  dto: DisputeTransactionDto | ResolveDisputeDto,
  verified = false,
): TransactionDetailView {
  const invalid = () => RastaError.internal('Inconsistent dispute response');
  if (
    status !== HttpStatus.OK ||
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    !row.disputeId
  ) {
    throw invalid();
  }
  const stored = body as Record<string, unknown>;
  const expected = beforeSettlementView({ ...row, failureReason: null }, stored);
  const live = toTransactionDetailView(row);
  if (
    !row.settledAt &&
    (row.commissionAmountMinor !== 0n ||
      row.netAmountMinor !== 0n ||
      row.commission ||
      row.settlement ||
      (!matchesView(live.legs, expected.legs) && !matchesView(live.legs.reverse(), expected.legs)))
  ) {
    throw invalid();
  }

  // Leaving a dispute requires its resolution, except for a direct refund.
  // A new dispute retains the preceding resolution until it too is decided.
  const resolved = live.resolvedDisputeId === live.disputeId;
  if (
    (live.status === 'DISPUTED' && resolved) ||
    (live.status !== 'DISPUTED' && live.status !== 'REFUNDED' && !resolved) ||
    (live.disputeId !== stored.disputeId && !live.resolvedDisputeId) ||
    ('resolution' in dto && live.disputeId === stored.disputeId && !resolved)
  ) {
    throw invalid();
  }

  // Only the receipt can witness history overwritten by another dispute, a
  // later authorisation or a change to the proof of escrow. Legacy keys must
  // still be corroborated by the current record, including the outcome.
  if (verified) {
    restoreDisputeFields(stored, expected, invalid);
    if (stored.settlementAuthorisation === null) expected.settlementAuthorisation = null;
    if (
      expected.disputeId === live.disputeId &&
      (expected.disputedBy !== live.disputedBy ||
        expected.disputedAt !== live.disputedAt ||
        expected.disputeReason !== live.disputeReason)
    )
      throw invalid();
    if (
      expected.resolvedDisputeId === live.resolvedDisputeId &&
      (expected.disputeResolvedBy !== live.disputeResolvedBy ||
        expected.disputeResolvedAt !== live.disputeResolvedAt ||
        expected.disputeResolution !== live.disputeResolution)
    )
      throw invalid();
  }

  if (
    !expected.disputeId ||
    !expected.disputedAt ||
    !expected.disputedBy ||
    !expected.disputeReason
  ) {
    throw invalid();
  }
  if ('reason' in dto) {
    if (
      expected.disputeId === expected.resolvedDisputeId ||
      canonicalText(expected.disputeReason) !== canonicalText(dto.reason)
    )
      throw invalid();
    expected.status = 'DISPUTED';
  } else {
    if (
      expected.disputeId !== expected.resolvedDisputeId ||
      (dto.disputeId !== undefined && dto.disputeId !== expected.disputeId) ||
      !expected.disputeResolvedAt ||
      !expected.disputeResolvedBy ||
      canonicalText(expected.disputeResolution) !== canonicalText(dto.resolution)
    )
      throw invalid();
    // A legacy response cannot establish which dispute an unnamed command decided.
    const corroborated =
      row.resolvedToPending && dto.disputeId !== undefined ? 'PENDING_SETTLEMENT' : live.status;
    const outcome = verified ? stored.status : corroborated;
    if (outcome !== 'HELD' && outcome !== 'PENDING_SETTLEMENT') throw invalid();
    expected.status = outcome;
    expected.heldProven =
      outcome === 'HELD' && (verified ? stored.heldProven === true : live.heldProven);
  }
  return checkedTransactionView(stored, expected, verified, invalid);
}

/**
 * Replay the confirmation at PENDING_SETTLEMENT, even if a later command
 * settled or disputed it. Never substitute the live breakdown or dispute.
 */
export function storedSettlementAuthorisationView(
  body: unknown,
  row: Parameters<typeof toTransactionDetailView>[0],
  verified = false,
): TransactionDetailView {
  const invalid = () => RastaError.internal('Inconsistent settlement authorisation response');
  if (!body || typeof body !== 'object' || Array.isArray(body) || !row.settlementAuthorisedAt) {
    throw invalid();
  }
  const stored = body as Record<string, unknown>;
  const expected = beforeSettlementView(
    { ...row, status: 'PENDING_SETTLEMENT', failureReason: null },
    stored,
  );

  if (verified) {
    // The completed key binds these exact public fields, even after another
    // dispute and resolution have replaced both halves of the live record.
    restoreDisputeFields(stored, expected, invalid);
  } else {
    // Legacy receipts have no digest. Establish the history independently of
    // the answer. A later first dispute leaves no earlier resolution behind.
    // Once a subsequent resolution has overwritten it, fail closed.
    const noResolution =
      expected.resolvedDisputeId === null &&
      !row.disputeResolvedAt &&
      row.disputeResolvedBy === null &&
      row.disputeResolution === null;
    if (noResolution) {
      if (row.disputeId && row.disputedAt && row.disputedAt > row.settlementAuthorisedAt) {
        for (const field of disputeFields) expected[field] = null;
      } else if (disputeFields.some((field) => expected[field] !== null)) throw invalid();
    } else if (
      !row.disputeId ||
      row.disputeId !== row.resolvedDisputeId ||
      !row.disputedAt ||
      !row.disputeResolvedAt ||
      row.disputedAt > row.disputeResolvedAt ||
      row.disputeResolvedAt > row.settlementAuthorisedAt
    )
      throw invalid();
  }
  return checkedTransactionView(stored, expected, verified, invalid);
}

// ---------------------------------------------------------------------------
// Commission
// ---------------------------------------------------------------------------

export interface CommissionRuleRow {
  id: string;
  organizationId: string | null;
  businessLine: string | null;
  transactionType: string | null;
  rateBasisPoints: number;
  minAmountMinor: bigint | null;
  maxAmountMinor: bigint | null;
  validFrom: Date;
  validTo: Date | null;
  status: string;
  label: string | null;
}

export function toCommissionRuleView(row: CommissionRuleRow): CommissionRuleView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    businessLine: row.businessLine,
    transactionType: row.transactionType,
    rateBasisPoints: row.rateBasisPoints,
    minAmountMinor: row.minAmountMinor === null ? null : formatMinor(row.minAmountMinor),
    maxAmountMinor: row.maxAmountMinor === null ? null : formatMinor(row.maxAmountMinor),
    validFrom: row.validFrom.toISOString(),
    validTo: iso(row.validTo),
    status: row.status,
    label: row.label,
  };
}

export interface CommissionRow {
  id: string;
  transactionId: string;
  organizationId: string;
  ruleId: string | null;
  businessLine: string | null;
  outcome: string;
  rateBasisPoints: number;
  grossAmountMinor: bigint;
  amountMinor: bigint;
  currency: string;
  appliedAt: Date;
}

export function toCommissionView(row: CommissionRow): CommissionView {
  return {
    id: row.id,
    transactionId: row.transactionId,
    organizationId: row.organizationId,
    ruleId: row.ruleId,
    businessLine: row.businessLine,
    outcome: row.outcome,
    rateBasisPoints: row.rateBasisPoints,
    grossAmountMinor: formatMinor(row.grossAmountMinor),
    amountMinor: formatMinor(row.amountMinor),
    currency: row.currency,
    appliedAt: row.appliedAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Reward
// ---------------------------------------------------------------------------

export interface RewardRow {
  id: string;
  organizationId: string;
  userId: string;
  ruleId: string;
  triggerEvent: string;
  sourceReference: string;
  points: number;
  creditAmountMinor: bigint;
  currency: string;
  monetised: boolean;
  journalId: string | null;
  grantedAt: Date;
}

export function toRewardView(row: RewardRow): RewardView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    userId: row.userId,
    ruleId: row.ruleId,
    triggerEvent: row.triggerEvent,
    sourceReference: row.sourceReference,
    points: row.points,
    creditAmountMinor: formatMinor(row.creditAmountMinor),
    currency: row.currency,
    monetised: row.monetised,
    journalId: row.journalId,
    grantedAt: row.grantedAt.toISOString(),
  };
}

export interface RewardBalanceRow {
  organizationId: string;
  userId: string;
  totalPoints: number;
  lifetimeCreditMinor: bigint;
  updatedAt: Date;
  level: { id: string; name: string; rank: number; minPoints: number } | null;
}

export function toRewardBalanceView(row: RewardBalanceRow): RewardBalanceView {
  return {
    organizationId: row.organizationId,
    userId: row.userId,
    totalPoints: row.totalPoints,
    level: row.level
      ? {
          id: row.level.id,
          name: row.level.name,
          rank: row.level.rank,
          minPoints: row.level.minPoints,
        }
      : null,
    lifetimeCreditMinor: formatMinor(row.lifetimeCreditMinor),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface RewardRuleRow {
  id: string;
  organizationId: string | null;
  triggerEvent: string;
  rewardType: string;
  condition: unknown;
  points: number;
  creditPerPointMinor: bigint | null;
  periodCap: number | null;
  periodType: string | null;
  validFrom: Date;
  validTo: Date | null;
  status: string;
  label: string | null;
  createdAt: Date;
  createdBy: string;
  updatedAt: Date;
  updatedBy: string;
}

/**
 * Every reward rule route answers through this (economic audit F1). The rule
 * row used to be returned as Prisma read it, with `creditPerPointMinor` a
 * native `bigint`: nothing in production serialises one, so a monetised
 * rule's create committed and then answered 500, and the retry created a
 * second paying rule. Only the test runner had been taught to serialise it
 * (`jest.setup.cjs`), which is why no test saw it.
 */
export function toRewardRuleView(row: RewardRuleRow): RewardRuleApiView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    triggerEvent: row.triggerEvent,
    rewardType: row.rewardType,
    condition: row.condition ?? null,
    points: row.points,
    creditPerPointMinor:
      row.creditPerPointMinor === null ? null : formatMinor(row.creditPerPointMinor),
    periodCap: row.periodCap,
    periodType: row.periodType,
    validFrom: row.validFrom.toISOString(),
    validTo: iso(row.validTo),
    status: row.status,
    label: row.label,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  };
}

// ---------------------------------------------------------------------------
// Payment
// ---------------------------------------------------------------------------

export interface PaymentIntentRow {
  id: string;
  organizationId: string;
  walletId: string;
  transactionId: string | null;
  provider: string;
  simulated: boolean;
  amountMinor: bigint;
  currency: string;
  status: string;
  providerReference: string | null;
  failureReason: string | null;
  createdAt: Date;
  authorizedAt: Date | null;
  capturedAt: Date | null;
  failedAt: Date | null;
  refundedAt: Date | null;
}

export function toPaymentIntentView(row: PaymentIntentRow): PaymentIntentView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    walletId: row.walletId,
    transactionId: row.transactionId,
    provider: row.provider,
    simulated: row.simulated,
    amountMinor: formatMinor(row.amountMinor),
    currency: row.currency,
    status: row.status,
    providerReference: row.providerReference,
    failureReason: row.failureReason,
    createdAt: row.createdAt.toISOString(),
    authorizedAt: iso(row.authorizedAt),
    capturedAt: iso(row.capturedAt),
    failedAt: iso(row.failedAt),
    refundedAt: iso(row.refundedAt),
  };
}
