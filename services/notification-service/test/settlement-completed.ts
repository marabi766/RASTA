import type { EventEnvelope } from '@rasta/contracts';
import { expectNotDisclosed } from '@rasta/testing';
import { ulid } from 'ulid';

export function settlementCompleted(
  payerOrganizationId: string,
  payeeOrganizationId: string,
): EventEnvelope<Record<string, string>> {
  const settledAt = '2026-09-17T06:00:00.000Z';
  const settlementId = 'STL_' + ulid();
  const transactionId = 'TXN_' + ulid();
  return {
    eventId: ulid(),
    eventName: 'SETTLEMENT_COMPLETED',
    eventVersion: 1,
    // The inbox retains the event time. Keep it distinct from the private ledger time.
    occurredAt: '2026-09-17T06:00:01.000Z',
    producer: 'economic-service',
    producerVersion: '0.1.0',
    tenantId: payerOrganizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'Settlement',
    aggregateId: settlementId,
    streamKey: transactionId,
    streamSeq: 2,
    payload: {
      settlementId,
      transactionId,
      organizationId: payerOrganizationId,
      payerOrganizationId,
      payeeOrganizationId,
      journalId: 'JRN_' + ulid(),
      grossAmountMinor: '9007199254740993',
      commissionAmountMinor: '12345678',
      netAmountMinor: '9007199242395315',
      currency: 'IRR',
      settledAt,
    },
  };
}

export function expectPrivateSettlementNotice(
  inbox: unknown,
  event: EventEnvelope<Record<string, string>>,
): void {
  expectNotDisclosed(
    inbox,
    Object.values(event.payload).filter((value) => value !== event.tenantId),
    { input: event.payload },
  );
}
