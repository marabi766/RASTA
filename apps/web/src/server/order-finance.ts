import { presentTransactionStatus } from '@/lib/labels';
import { CONTEXT_PARAM } from '@/lib/page-context';
import { financialReader } from './financial-read';
import { fetchReturnOrder, type OrderDetail } from './orders';
import { pageContext } from './page-context';
import { moduleEnabled, provincePageEnabled } from './province';
import type { WebSession } from './session';
import { fetchTransaction } from './transactions';

export type OrderFinance =
  | {
      readonly kind: 'VERIFIED';
      readonly status: string;
      readonly label: string;
      readonly transactionHref: string;
    }
  | { readonly kind: 'UNVERIFIED' };

const unverified = { kind: 'UNVERIFIED' } as const;
const settledStatuses = new Set(['SETTLED', 'PARTIALLY_REVERSED', 'REVERSED']);

/** Only the buyer may see this projection, even for platform-wide transaction readers. */
export async function readOrderFinance(
  session: WebSession,
  order: OrderDetail,
): Promise<OrderFinance | null> {
  if (
    financialReader(session)?.organizationId !== order.buyerOrganizationId ||
    order.buyerOrganizationId === order.supplierOrganizationId ||
    !moduleEnabled('parts') ||
    !provincePageEnabled('/transactions')
  )
    return null;

  // The screen's OrderDetail deliberately omits financial references. Recheck
  // the snapshot before following the server-only reference (never a query param).
  const linked = await fetchReturnOrder(session, order.id);
  if (
    linked.kind !== 'OK' ||
    linked.data.status !== order.status ||
    linked.data.buyerOrganizationId !== order.buyerOrganizationId ||
    linked.data.supplierOrganizationId !== order.supplierOrganizationId ||
    linked.data.currency !== order.currency ||
    linked.data.totalAmountMinor !== order.totalAmountMinor ||
    (order.status === 'COMPLETED' && !linked.data.economicSettlementId) ||
    !linked.data.economicTransactionId
  )
    return unverified;

  const result = await fetchTransaction(session, linked.data.economicTransactionId);
  if (result.kind !== 'OK') return unverified;
  const transaction = result.data;
  if (
    transaction.transactionType !== 'MARKETPLACE_ORDER' ||
    (transaction.businessLine !== null && transaction.businessLine !== 'PARTS') ||
    transaction.sourceType !== 'ORDER' ||
    transaction.sourceReference !== order.id ||
    transaction.organizationId !== order.buyerOrganizationId ||
    transaction.counterpartyOrganizationId !== order.supplierOrganizationId ||
    transaction.currency !== order.currency ||
    transaction.grossAmountMinor !== order.totalAmountMinor ||
    (linked.data.economicSettlementId ?? null) !== (transaction.settlement?.id ?? null) ||
    settledStatuses.has(transaction.status) !== (transaction.settlement !== null)
  )
    return unverified;

  // The shared presenter echoes unknown values. Never serialize those, the
  // transaction itself, or its original gross as a reversal amount (ADR-022).
  const label = presentTransactionStatus(transaction);
  if (label === transaction.status) return unverified;
  // Carry only the acting organization's tag. The transaction ID belongs in
  // the verified detail path, never in the query or a separate screen field.
  const query = new URLSearchParams({ [CONTEXT_PARAM]: pageContext(session) });
  return {
    kind: 'VERIFIED',
    status: transaction.status,
    label,
    transactionHref: `/transactions/${encodeURIComponent(transaction.id)}?${query}`,
  };
}
