import type { WebSession } from './session';
import { actingOrganizationId } from './session-organization';
import { fetchSettlement, type Settlement } from './settlements';
import { isPostedStatus, type Transaction } from './transactions';

// Compare the original posting in both directions. Amounts are canonical minor-unit strings.
export function matchesPosting(transaction: Transaction, settlement: Settlement): boolean {
  return (
    isPostedStatus(transaction.status) &&
    transaction.id === settlement.transactionId &&
    transaction.settlement?.id === settlement.id &&
    transaction.organizationId === settlement.payerOrganizationId &&
    transaction.counterpartyOrganizationId === settlement.payeeOrganizationId &&
    transaction.settledAt === settlement.settledAt &&
    transaction.settlement.settledAt === settlement.settledAt &&
    transaction.currency === settlement.currency &&
    transaction.grossAmountMinor === settlement.grossAmountMinor &&
    transaction.commissionAmountMinor === settlement.commissionAmountMinor &&
    transaction.netAmountMinor === settlement.netAmountMinor
  );
}

export type SettlementEvidence = 'VERIFIED' | 'UNVERIFIED' | 'UNPOSTED';

export async function readSettlementEvidence(
  session: WebSession,
  transaction: Transaction,
): Promise<SettlementEvidence> {
  if (!isPostedStatus(transaction.status)) return 'UNPOSTED';
  // A platform reader may see a transaction without being a party to its settlement.
  const organizationId = actingOrganizationId(session);
  if (
    !transaction.counterpartyOrganizationId ||
    (organizationId !== transaction.organizationId &&
      organizationId !== transaction.counterpartyOrganizationId) ||
    !transaction.settlement ||
    transaction.settlement.settledAt !== transaction.settledAt
  )
    return 'UNVERIFIED';

  const result = await fetchSettlement(session, transaction.settlement.id);
  return result.kind === 'OK' && matchesPosting(transaction, result.data)
    ? 'VERIFIED'
    : 'UNVERIFIED';
}
