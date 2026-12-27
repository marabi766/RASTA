import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

export function walletOpened(organizationId: string): EventEnvelope<Record<string, string>> {
  const walletId = 'WLT_' + ulid();
  return {
    eventId: ulid(),
    eventName: 'WALLET_OPENED',
    eventVersion: 1,
    occurredAt: '2026-09-17T05:59:01.000Z',
    producer: 'economic-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'Wallet',
    aggregateId: walletId,
    streamKey: walletId,
    streamSeq: 1,
    payload: {
      walletId,
      organizationId,
      currency: 'IRR',
      openedAt: '2026-09-17T05:59:00.000Z',
    },
  };
}

export const walletOpeningNotice = {
  createEvent: walletOpened,
  ruleKey: 'wallet.opened',
  title: 'کیف پول سازمان ایجاد شد',
  body: 'ایجاد کیف پول به معنای واریز وجه نیست. پرداخت‌ها در رستا شبیه‌سازی می‌شوند.',
  actionPath: '/wallet',
};
