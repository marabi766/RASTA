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

export function settlementRefused(
  payerOrganizationId: string,
  payeeOrganizationId: string,
): EventEnvelope<Record<string, string>> {
  const transactionId = 'TXN_' + ulid();
  return {
    eventId: ulid(),
    eventName: 'SETTLEMENT_REFUSED',
    eventVersion: 1,
    occurredAt: '2026-09-17T06:00:01.000Z',
    producer: 'economic-service',
    producerVersion: '0.1.0',
    tenantId: payerOrganizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'Transaction',
    aggregateId: transactionId,
    streamKey: transactionId,
    streamSeq: 2,
    payload: {
      transactionId,
      organizationId: payerOrganizationId,
      payerOrganizationId,
      payeeOrganizationId,
      transactionType: 'MARKETPLACE_ORDER',
      businessLine: 'PARTS',
      reason: 'NO_ACTIVE_RULE',
      refusedBy: 'USR_' + ulid(),
      refusedAt: '2026-09-17T06:00:00.000Z',
    },
  };
}

export const settlementNotices = [
  {
    createEvent: settlementCompleted,
    ruleKey: 'settlement.completed',
    title: 'تسویه در دفتر کل رستا ثبت شد',
    body: 'این اعلان وضعیت درگاه پرداخت یا واریز بانکی را تأیید نمی‌کند.',
  },
  {
    createEvent: settlementRefused,
    ruleKey: 'settlement.refused',
    title: 'درخواست تسویه رد شد',
    body: 'هنگام درخواست تسویه، قاعدهٔ فعالی برای محاسبهٔ کارمزد وجود نداشت.',
  },
] as const;

export const settlementPayeeNotice = {
  ...settlementNotices[0],
  ruleKey: 'settlement.completed-payee',
} as const;

export function expectPrivateSettlementNotice(
  inbox: unknown,
  event: EventEnvelope<Record<string, string>>,
  recipientOrganizationId = event.tenantId,
): void {
  expectNotDisclosed(
    inbox,
    Object.values(event.payload).filter((value) => value !== recipientOrganizationId),
    { input: event.payload },
  );
}
