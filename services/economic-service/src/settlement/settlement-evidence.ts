import type { Prisma, Settlement } from '../generated/prisma';

export const settlementTransactionSelect = {
  id: true,
  organizationId: true,
  counterpartyOrganizationId: true,
  status: true,
  settledAt: true,
  businessLine: true,
  currency: true,
  grossAmountMinor: true,
  netAmountMinor: true,
  commissionAmountMinor: true,
  commission: {
    select: {
      organizationId: true,
      transactionId: true,
      journalId: true,
      appliedAt: true,
      currency: true,
      businessLine: true,
      grossAmountMinor: true,
      amountMinor: true,
      ruleId: true,
      outcome: true,
    },
  },
} satisfies Prisma.TransactionSelect;

export type SettlementTransaction = Prisma.TransactionGetPayload<{
  select: typeof settlementTransactionSelect;
}>;

/** The immutable settlement and commission must both account for the same transaction. */
export function settlementTransactionEvidence(
  settlement: Settlement,
  transaction: SettlementTransaction,
): {
  commission: NonNullable<SettlementTransaction['commission']>;
  counterpartyOrganizationId: string;
  settledAt: Date;
} | null {
  const {
    id: transactionId,
    commission,
    organizationId,
    counterpartyOrganizationId,
    settledAt,
  } = transaction;
  if (
    !['SETTLED', 'PARTIALLY_REVERSED', 'REVERSED'].includes(transaction.status) ||
    !counterpartyOrganizationId ||
    !settledAt ||
    !settlement.id ||
    !settlement.journalId ||
    !settlement.settledBy ||
    settlement.transactionId !== transactionId ||
    settlement.organizationId !== organizationId ||
    settlement.payerOrganizationId !== organizationId ||
    settlement.payeeOrganizationId !== counterpartyOrganizationId ||
    settlement.settledAt?.getTime() !== settledAt.getTime() ||
    settlement.currency !== transaction.currency ||
    settlement.grossAmountMinor !== transaction.grossAmountMinor ||
    settlement.netAmountMinor !== transaction.netAmountMinor ||
    settlement.commissionAmountMinor !== transaction.commissionAmountMinor ||
    settlement.grossAmountMinor <= 0n ||
    settlement.netAmountMinor < 0n ||
    settlement.commissionAmountMinor < 0n ||
    settlement.grossAmountMinor !== settlement.netAmountMinor + settlement.commissionAmountMinor
  )
    return null;

  if (
    !commission ||
    commission.organizationId !== counterpartyOrganizationId ||
    commission.transactionId !== transactionId ||
    commission.journalId !== settlement.journalId ||
    commission.appliedAt?.getTime() !== settledAt.getTime() ||
    commission.currency !== transaction.currency ||
    commission.businessLine !== transaction.businessLine ||
    commission.grossAmountMinor !== settlement.grossAmountMinor ||
    commission.amountMinor !== settlement.commissionAmountMinor ||
    (commission.ruleId === null
      ? commission.outcome !== 'NO_ACTIVE_RULE' || commission.amountMinor !== 0n
      : !commission.ruleId || commission.outcome !== 'RULE_APPLIED')
  )
    return null;

  return { commission, counterpartyOrganizationId, settledAt };
}
