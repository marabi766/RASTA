import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

type PaymentEvent = EventEnvelope<Record<string, unknown>>;

/** Two declines can be recorded in the same millisecond, at different positions. */
export function refundEvents(
  organizationId: string,
  paymentIntentId: string,
): {
  escalated: PaymentEvent;
  uncreditedEscalated: PaymentEvent;
  refundNotReached: PaymentEvent;
  capture: PaymentEvent;
  compensated: PaymentEvent;
  resolved: PaymentEvent;
  uncreditedDeclined: PaymentEvent;
  notReached: PaymentEvent;
  pending: PaymentEvent;
  declined: PaymentEvent;
  nextDecline: PaymentEvent;
  refunded: PaymentEvent;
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
    fields: Record<string, unknown>,
  ): PaymentEvent {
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
  const reconciliation = {
    kind: 'UNCREDITED_REFUND',
    marker: 'CAPTURED_REFUND_UNKNOWN',
    resolvedAt: occurredAt,
    resolvedBy: 'USR_PRIVATE',
    attempts: 1,
    evidenceReference: 'REF_PRIVATE',
  };
  const escalation = { attempts: 3, lastOutcome: 'PROVIDER_UNKNOWN', escalatedAt: occurredAt };
  const failure = { reason: 'PROVIDER_DECLINED', failedAt: occurredAt };
  return {
    escalated: event('PAYMENT_RECONCILIATION_ESCALATED', 1, {
      ...escalation,
      kind: 'REFUND',
      marker: 'REFUND_UNKNOWN',
    }),
    uncreditedEscalated: event('PAYMENT_RECONCILIATION_ESCALATED', 1, {
      ...escalation,
      kind: 'UNCREDITED_REFUND',
      marker: 'CAPTURED_REFUND_UNKNOWN',
    }),
    refundNotReached: event('PAYMENT_RECONCILIATION_RESOLVED', 2, {
      ...reconciliation,
      kind: 'REFUND',
      marker: 'REFUND_UNKNOWN',
      providerRefund: 'NOT_FOUND',
      resolution: 'REFUND_NOT_REACHED',
    }),
    capture: event('PAYMENT_CAPTURE_UNRECONCILED', 1, {
      reason: 'CAPTURE_NOT_CREDITED',
      providerRefund: 'UNKNOWN',
      detectedAt: occurredAt,
    }),
    compensated: event('PAYMENT_FAILED', 1, {
      reason: 'CAPTURE_COMPENSATED',
      failedAt: occurredAt,
    }),
    resolved: event('PAYMENT_RECONCILIATION_RESOLVED', 2, {
      ...reconciliation,
      providerRefund: 'REFUNDED',
      resolution: 'UNCREDITED_REFUNDED',
    }),
    uncreditedDeclined: event('PAYMENT_RECONCILIATION_RESOLVED', 2, {
      ...reconciliation,
      providerRefund: 'DECLINED',
      resolution: 'UNCREDITED_DECLINED',
    }),
    notReached: event('PAYMENT_RECONCILIATION_RESOLVED', 2, {
      ...reconciliation,
      providerRefund: 'NOT_FOUND',
      resolution: 'UNCREDITED_NOT_REACHED',
    }),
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
