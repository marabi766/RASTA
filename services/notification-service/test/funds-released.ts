import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

type HoldResolution = 'RELEASED' | 'REFUNDED';

export function fundsReleased(
  organizationId: string,
  resolution: HoldResolution,
  transactionId = 'TXN_' + ulid(),
): EventEnvelope<Record<string, string>> {
  const holdId = 'HLD_' + ulid();
  return {
    eventId: ulid(),
    eventName: 'FUNDS_RELEASED',
    eventVersion: 1,
    occurredAt: '2026-09-17T06:00:01.000Z',
    producer: 'economic-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'WalletHold',
    aggregateId: holdId,
    streamKey: transactionId,
    streamSeq: 2,
    payload: {
      holdId,
      walletId: 'WLT_' + ulid(),
      organizationId,
      transactionId,
      reference: resolution === 'RELEASED' ? transactionId : 'PAY_' + ulid(),
      amountMinor: '9007199254740993',
      currency: 'IRR',
      resolution,
      resolvedAt: '2026-09-17T06:00:00.000Z',
    },
  };
}

export const holdNotices = (['RELEASED', 'REFUNDED'] as const).map((resolution) => ({
  resolution,
  createEvent: (organizationId: string): EventEnvelope<Record<string, string>> =>
    fundsReleased(organizationId, resolution),
  ruleKey: 'funds.released',
  title:
    resolution === 'RELEASED'
      ? 'وجه رزروشدهٔ کیف پول آزاد شد'
      : 'رزرو وجه در کیف پول سازمان پایان یافت',
  body: 'جزئیات را در کیف پول سازمان ببینید. این اعلان تسویهٔ بانکی را تأیید نمی‌کند.',
  actionPath: '/wallet',
}));
