import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

export function orderFulfilled(
  buyerOrganizationId: string,
  supplierOrganizationId: string,
): EventEnvelope<Record<string, unknown>> {
  const orderId = 'ORD_' + ulid();
  const occurredAt = '2026-09-17T06:00:00.000Z';
  return {
    eventId: ulid(),
    eventName: 'ORDER_FULFILLED',
    eventVersion: 1,
    occurredAt,
    producer: 'marketplace-service',
    producerVersion: '0.1.0',
    tenantId: buyerOrganizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'Order',
    aggregateId: orderId,
    streamKey: orderId,
    streamSeq: 1,
    payload: {
      orderId,
      fulfillmentId: 'FUL_' + ulid(),
      buyerOrganizationId,
      supplierOrganizationId,
      trackingReference: 'PRIVATE-TRACK',
      fulfilledAt: occurredAt,
      receiptDueAt: '2026-09-20T06:00:00.000Z',
    },
  };
}

export function orderCreated(
  buyerOrganizationId: string,
  supplierOrganizationId: string,
): EventEnvelope<Record<string, unknown>> {
  const envelope = orderFulfilled(buyerOrganizationId, supplierOrganizationId);
  return {
    ...envelope,
    eventName: 'ORDER_CREATED',
    payload: {
      orderId: envelope.aggregateId,
      buyerOrganizationId,
      supplierOrganizationId,
      createdAt: envelope.occurredAt,
      promisedDeliveryAt: '2026-09-20T22:00:00.000Z',
      totalAmountMinor: '918273646',
      currency: 'IRR',
      lines: [
        {
          offerId: 'PRIVATE-OFFER',
          productId: 'PRIVATE-PRODUCT',
          quantity: 2,
          unitPriceMinor: '459136823',
          lineTotalMinor: '918273646',
          offerVersion: 1,
        },
      ],
    },
  };
}

export function orderConfirmed(
  buyerOrganizationId: string,
  supplierOrganizationId: string,
): EventEnvelope<Record<string, unknown>> {
  const envelope = orderFulfilled(buyerOrganizationId, supplierOrganizationId);
  return {
    ...envelope,
    eventName: 'ORDER_CONFIRMED',
    payload: {
      orderId: envelope.aggregateId,
      buyerOrganizationId,
      supplierOrganizationId,
      confirmedAt: envelope.occurredAt,
    },
  };
}

export function orderCancelled(
  fulfilled: ReturnType<typeof orderFulfilled>,
): ReturnType<typeof orderFulfilled> {
  const occurredAt = '2026-09-17T07:00:00.000Z';
  const { orderId, buyerOrganizationId, supplierOrganizationId } = fulfilled.payload;
  return {
    ...fulfilled,
    eventId: ulid(),
    eventName: 'ORDER_CANCELLED',
    occurredAt,
    streamSeq: 2,
    payload: {
      orderId,
      buyerOrganizationId,
      supplierOrganizationId,
      totalAmountMinor: '918273645',
      currency: 'IRR',
      reason: 'PRIVATE-REASON',
      cancelledBy: 'PRIVATE-ACTOR',
      cancelledAt: occurredAt,
      cancellationCause: 'BUYER',
    },
  };
}

function orderDisputed(
  buyerOrganizationId: string,
  supplierOrganizationId: string,
  raisedBy: string,
  reason: string,
): ReturnType<typeof orderFulfilled> {
  const envelope = orderFulfilled(buyerOrganizationId, supplierOrganizationId);
  return {
    ...envelope,
    eventName: 'ORDER_DISPUTED',
    payload: {
      orderId: envelope.aggregateId,
      disputeId: 'DSP_' + ulid(),
      buyerOrganizationId,
      supplierOrganizationId,
      reason,
      raisedBy,
      raisedAt: envelope.occurredAt,
    },
  };
}

export const orderDisputes = [
  {
    scenario: 'buyer filing',
    ruleKey: 'order.disputed',
    makeEvent: (buyer: string, supplier: string) =>
      orderDisputed(buyer, supplier, 'USR_' + ulid(), 'PRIVATE-DISPUTE-REASON'),
  },
  {
    scenario: 'automated escalation',
    ruleKey: 'order.disputed',
    makeEvent: (buyer: string, supplier: string) =>
      orderDisputed(buyer, supplier, 'economic-service', 'PRIVATE-ESCALATION\u200f-REASON'),
  },
];

const orderHoldCase = (status: 'FUNDS_HELD' | 'CANCELLING') => ({
  scenario: 'funds hold ' + status,
  ruleKey: 'order.funds-held',
  status,
  makeEvent(buyer: string, supplier: string): ReturnType<typeof orderFulfilled> {
    const envelope = orderFulfilled(buyer, supplier);
    return {
      ...envelope,
      eventName: 'ORDER_FUNDS_HELD',
      payload: {
        orderId: envelope.aggregateId,
        buyerOrganizationId: buyer,
        supplierOrganizationId: supplier,
        totalAmountMinor: '918273645',
        currency: 'IRR',
        transactionId: 'TXN_' + ulid(),
        status,
        heldAt: envelope.occurredAt,
      },
    };
  },
});

export const orderFundsHeld = orderHoldCase('FUNDS_HELD');
export const orderHoldWhileCancelling = orderHoldCase('CANCELLING');
export const orderFundsHolds = [orderFundsHeld, orderHoldWhileCancelling];

export const disputeResolutions = (['SETTLE', 'REFUND'] as const).map((outcome) => ({
  scenario: 'dispute resolution ' + outcome,
  ruleKey: 'order.dispute-resolved',
  outcome,
  makeEvent(buyer: string, supplier: string): ReturnType<typeof orderFulfilled> {
    const envelope = orderFulfilled(buyer, supplier);
    return {
      ...envelope,
      eventName: 'ORDER_DISPUTE_RESOLVED',
      payload: {
        orderId: envelope.aggregateId,
        disputeId: 'DSP_' + ulid(),
        buyerOrganizationId: buyer,
        supplierOrganizationId: supplier,
        outcome,
        orderStatus: outcome === 'SETTLE' ? 'CONFIRMED' : 'CANCELLING',
        responsibility: 'UNDETERMINED',
        resolvedBy: 'USR_PRIVATE',
        resolvedAt: envelope.occurredAt,
        reason: 'PRIVATE-REASON',
        resolution: 'PRIVATE-RESOLUTION',
      },
    };
  },
}));

export const disputeFlows = orderDisputes.flatMap(({ scenario, makeEvent: open }) =>
  disputeResolutions.map(({ outcome, makeEvent: resolve }) => ({
    scenario,
    outcome,
    events(
      buyer: string,
      supplier: string,
    ): {
      opened: ReturnType<typeof orderDisputed>;
      resolved: ReturnType<typeof resolve>;
    } {
      const opened = open(buyer, supplier);
      const decision = resolve(buyer, supplier);
      const resolvedAt = '2026-09-17T07:00:00.000Z';
      // The resolution continues the same order stream and names the original dispute.
      const resolved = {
        ...opened,
        eventId: decision.eventId,
        eventName: decision.eventName,
        streamSeq: 2,
        occurredAt: resolvedAt,
        payload: {
          ...decision.payload,
          orderId: opened.aggregateId,
          disputeId: opened.payload.disputeId,
          resolvedAt,
        },
      };
      return { opened, resolved };
    },
  })),
);

export function orderFailed(
  buyerOrganizationId: string,
  supplierOrganizationId: string,
): ReturnType<typeof orderFulfilled> {
  const envelope = orderFulfilled(buyerOrganizationId, supplierOrganizationId);
  return {
    ...envelope,
    eventName: 'ORDER_FAILED',
    payload: {
      orderId: envelope.aggregateId,
      buyerOrganizationId,
      supplierOrganizationId,
      totalAmountMinor: '918273645',
      currency: 'IRR',
      failedAt: envelope.occurredAt,
    },
  };
}

export function orderSettlementStarted(
  buyerOrganizationId: string,
  supplierOrganizationId: string,
): ReturnType<typeof orderFulfilled> {
  const envelope = orderFulfilled(buyerOrganizationId, supplierOrganizationId);
  return {
    ...envelope,
    eventName: 'ORDER_SETTLEMENT_STARTED',
    payload: {
      orderId: envelope.aggregateId,
      buyerOrganizationId,
      supplierOrganizationId,
      totalAmountMinor: '918273645',
      currency: 'IRR',
      startedAt: envelope.occurredAt,
    },
  };
}

export function orderSettlementFailed(
  buyerOrganizationId: string,
  supplierOrganizationId: string,
): ReturnType<typeof orderFailed> {
  return {
    ...orderFailed(buyerOrganizationId, supplierOrganizationId),
    eventName: 'ORDER_SETTLEMENT_FAILED',
  };
}

export function orderReceiptConfirmed(
  fulfilled: ReturnType<typeof orderFulfilled>,
): ReturnType<typeof orderFulfilled> {
  const occurredAt = '2026-09-17T07:00:00.000Z';
  const { orderId, buyerOrganizationId, supplierOrganizationId } = fulfilled.payload;
  return {
    ...fulfilled,
    eventId: ulid(),
    eventName: 'ORDER_RECEIPT_CONFIRMED',
    occurredAt,
    streamSeq: 2,
    payload: {
      orderId,
      buyerOrganizationId,
      supplierOrganizationId,
      totalAmountMinor: '918273645',
      currency: 'IRR',
      confirmedBy: 'USR_PRIVATE',
      confirmedAt: occurredAt,
    },
  };
}

export function orderCompleted(
  order: ReturnType<typeof orderFulfilled>,
): ReturnType<typeof orderFulfilled> {
  const occurredAt = '2026-09-17T08:00:00.000Z';
  const { orderId, buyerOrganizationId, supplierOrganizationId } = order.payload;
  return {
    ...order,
    eventId: ulid(),
    eventName: 'ORDER_COMPLETED',
    occurredAt,
    streamSeq: 3,
    payload: {
      orderId,
      buyerOrganizationId,
      supplierOrganizationId,
      totalAmountMinor: '918273645',
      commissionAmountMinor: '12123456',
      netAmountMinor: '906150189',
      currency: 'IRR',
      settlementId: 'STL_' + ulid(),
      completedAt: occurredAt,
    },
  };
}
