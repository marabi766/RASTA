import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

type RefundEvent = EventEnvelope<Record<string, unknown>>;

/** Two declines can be recorded in the same millisecond, at different positions. */
export function refundEvents(
  organizationId: string,
  paymentIntentId: string,
): {
  pending: RefundEvent;
  declined: RefundEvent;
  nextDecline: RefundEvent;
  refunded: RefundEvent;
} {
  const occurredAt = '2026-09-17T06:00:00.000Z';
  const common = {
    organizationId,
    paymentIntentId,
    simulated: true,
    walletId: 'WAL_PRIVATE',
    amountMinor: '92001234',
    currency: 'IRR',
    provider: 'private-pg',
  };
  function event(
    eventName: string,
    streamSeq: number,
    fields: Record<string, string>,
  ): RefundEvent {
    return {
      eventId: ulid(),
      eventName,
      eventVersion: 1,
      occurredAt,
      producer: 'economic-service',
      producerVersion: '0.1.0',
      tenantId: organizationId,
      correlationId: 'COR_' + ulid(),
      aggregateType: 'PaymentIntent',
      aggregateId: paymentIntentId,
      streamKey: paymentIntentId,
      streamSeq,
      payload: { ...common, ...fields },
    };
  }
  const failure = { reason: 'PROVIDER_DECLINED', failedAt: occurredAt };
  return {
    pending: event('PAYMENT_REFUND_UNRECONCILED', 1, {
      reason: 'PROVIDER_DECLINED_RELEASE_PENDING',
      detectedAt: occurredAt,
    }),
    declined: event('PAYMENT_REFUND_FAILED', 2, failure),
    nextDecline: event('PAYMENT_REFUND_FAILED', 3, failure),
    refunded: event('PAYMENT_REFUNDED', 4, {
      reversalJournalId: 'JRN_PRIVATE',
      refundedBy: 'USR_PRIVATE',
      refundedAt: occurredAt,
    }),
  };
}
