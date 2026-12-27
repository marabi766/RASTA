import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

export function fundsHeld(
  organizationId: string,
  referenceType: 'TRANSACTION' | 'PAYMENT_REFUND' = 'TRANSACTION',
  transactionId = 'TXN_' + ulid(),
): EventEnvelope<Record<string, string>> {
  const holdId = 'HLD_' + ulid();
  return {
    eventId: ulid(),
    eventName: 'FUNDS_HELD',
    eventVersion: 1,
    occurredAt: '2026-09-17T05:59:01.000Z',
    producer: 'economic-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'WalletHold',
    aggregateId: holdId,
    streamKey: transactionId,
    streamSeq: 1,
    payload: {
      holdId,
      walletId: 'WLT_' + ulid(),
      organizationId,
      transactionId,
      reference: referenceType === 'TRANSACTION' ? transactionId : 'PAY_' + ulid(),
      referenceType,
      amountMinor: '9007199254740993',
      currency: 'IRR',
      heldAt: '2026-09-17T05:59:00.000Z',
    },
  };
}

export const reservationNotices = (['TRANSACTION', 'PAYMENT_REFUND'] as const).map(
  (referenceType) => ({
    referenceType,
    createEvent: (organizationId: string): EventEnvelope<Record<string, string>> =>
      fundsHeld(organizationId, referenceType),
    ruleKey: 'funds.held',
    title: 'وجه در کیف پول سازمان رزرو شد',
    body: 'این رزرو به معنای پرداخت یا تسویه نیست. جزئیات را در کیف پول سازمان ببینید.',
    actionPath: '/wallet',
  }),
);
