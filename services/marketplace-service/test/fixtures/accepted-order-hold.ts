import { getOrganizationId } from '@rasta/nest-common';
import { ulid } from 'ulid';
import type {
  EconomicClient,
  ObligationTerms,
  TransactionDetailView,
} from '../../src/economic/economic.client';
import type { OrderService } from '../../src/order/order.service';
import { createActivities, type OrderActivities } from '../../src/temporal/activities';
import { holdDeadlineFrom } from '../../src/temporal/economic-refusal';
import { sagaStep } from '../helpers';

/** Drive the two hold activities and their retries against the real order and saga records. */
export async function holdAcceptedOrder(
  orders: OrderService,
  terms: ObligationTerms,
): Promise<string> {
  const { orderId, buyerOrganizationId, supplierOrganizationId, totalAmountMinor, currency } =
    terms;
  const createStep = sagaStep();
  const holdNotAfter = holdDeadlineFrom(createStep.scheduledAt.getTime());
  const transaction: TransactionDetailView = {
    id: `TXN_${ulid()}`,
    organizationId: buyerOrganizationId,
    counterpartyOrganizationId: supplierOrganizationId,
    transactionType: 'MARKETPLACE_ORDER',
    sourceType: 'ORDER',
    sourceReference: orderId,
    grossAmountMinor: totalAmountMinor.toString(),
    commissionAmountMinor: '0',
    netAmountMinor: totalAmountMinor.toString(),
    currency,
    status: 'HELD',
    heldProven: true,
    disputedAt: null,
    disputeReason: null,
    settlement: null,
    settlementAuthorisation: null,
  };
  let creates = 0;
  let reads = 0;
  const settlementDisabled = async (): Promise<never> => {
    throw new Error('Settlement is disabled in the order hold fixture');
  };
  const economic: Pick<
    EconomicClient,
    | 'requiresOrderHoldDeadline'
    | 'createObligation'
    | 'readObligation'
    | 'authoriseSettlement'
    | 'settle'
  > = {
    async requiresOrderHoldDeadline() {
      expect(getOrganizationId()).toBe(buyerOrganizationId);
      return true;
    },
    async createObligation(input) {
      expect(getOrganizationId()).toBe(buyerOrganizationId);
      expect(input).toMatchObject({ ...terms, holdNotAfter });
      creates += 1;
      return transaction;
    },
    async readObligation(input) {
      expect(getOrganizationId()).toBe(buyerOrganizationId);
      expect(input).toMatchObject({ orderId, buyerOrganizationId, transactionId: transaction.id });
      expect(creates).toBe(1);
      reads += 1;
      return transaction;
    },
    authoriseSettlement: settlementDisabled,
    settle: settlementDisabled,
  };
  const activities = (step: ReturnType<typeof sagaStep>, attempt: number): OrderActivities =>
    createActivities({
      orders,
      economic: economic as EconomicClient,
      currentStep: () => step,
      currentAttempt: () => attempt,
    });

  // A replay must verify the live hold again without sending another obligation.
  for (const attempt of [1, 2]) {
    const held = await activities(createStep, attempt).createObligation(orderId, holdNotAfter);
    expect(held.transactionId).toBe(transaction.id);
    expect(creates).toBe(1);
    expect(reads).toBe(attempt);
  }
  const markStep = sagaStep();
  for (const attempt of [1, 2]) {
    const status = await activities(markStep, attempt).markFundsHeld(orderId, transaction.id);
    expect(status).toBe('FUNDS_HELD');
  }
  return transaction.id;
}
