import type { EventEnvelope } from '@rasta/contracts';
import { expectNotDisclosed } from '@rasta/testing';
import { ulid } from 'ulid';

type Authorization = EventEnvelope<Record<string, string | boolean>>;

export function paymentAuthorized(
  organizationId: string,
  paymentIntentId = 'PAY_' + ulid(),
): Authorization {
  return {
    eventId: ulid(),
    eventName: 'PAYMENT_AUTHORIZED',
    eventVersion: 1,
    occurredAt: '2026-09-17T06:00:01.000Z',
    producer: 'economic-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'PaymentIntent',
    aggregateId: paymentIntentId,
    streamKey: paymentIntentId,
    streamSeq: 1,
    payload: {
      paymentIntentId,
      organizationId,
      walletId: 'WLT_' + ulid(),
      amountMinor: '9007199254740993',
      currency: 'IRR',
      provider: 'PRIVATE_PROVIDER',
      simulated: true,
      authorizedAt: '2026-09-17T06:00:00.000Z',
    },
  };
}

export function expectPrivateAuthorization(output: unknown, event: Authorization): void {
  const sensitive = Object.values(event.payload).filter(
    (value): value is string => typeof value === 'string' && value !== event.tenantId,
  );
  expectNotDisclosed(output, sensitive, { input: event.payload });
}
