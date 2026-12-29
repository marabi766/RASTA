import type {
  EventEnvelope,
  ReturnAuthorizedPayload,
  ReturnRejectedPayload,
} from '@rasta/contracts';
import { ulid } from 'ulid';

type DecisionFacts = Omit<ReturnAuthorizedPayload, 'authorizedBy' | 'authorizedAt'>;

function decision(
  buyerOrganizationId: string,
  supplierOrganizationId: string,
  orderId = 'ORD_' + ulid(),
): Omit<EventEnvelope<DecisionFacts>, 'eventName'> {
  const returnRequestId = 'RET_' + ulid();
  return {
    eventId: ulid(),
    eventVersion: 1,
    occurredAt: '2026-09-22T06:00:00.000Z',
    producer: 'marketplace-service',
    producerVersion: '0.1.0',
    tenantId: buyerOrganizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'ReturnRequest',
    aggregateId: returnRequestId,
    streamKey: returnRequestId,
    streamSeq: 2,
    payload: {
      returnRequestId,
      orderId,
      buyerOrganizationId,
      supplierOrganizationId,
      lines: [{ orderLineId: 'PRIVATE-LINE', productId: 'PRIVATE-PRODUCT', quantity: 2 }],
      returnVersion: 2,
    },
  };
}

function returnAuthorized(
  ...args: Parameters<typeof decision>
): EventEnvelope<ReturnAuthorizedPayload> {
  const event = decision(...args);
  return {
    ...event,
    eventName: 'RETURN_AUTHORIZED',
    payload: { ...event.payload, authorizedBy: 'PRIVATE-ACTOR', authorizedAt: event.occurredAt },
  };
}

function returnRejected(
  ...args: Parameters<typeof decision>
): EventEnvelope<ReturnRejectedPayload> {
  const event = decision(...args);
  return {
    ...event,
    eventName: 'RETURN_REJECTED',
    payload: { ...event.payload, rejectedBy: 'PRIVATE-ACTOR', rejectedAt: event.occurredAt },
  };
}

export const returnAuthorization = {
  scenario: 'return authorization',
  ruleKey: 'return.authorized',
  makeEvent: returnAuthorized,
  title: 'تأمین‌کننده درخواست مرجوعی را پذیرفت',
  supplierNotice: {
    title: 'پذیرش درخواست مرجوعی ثبت شد',
    body: 'برای پیگیری ارسال کالا از سوی خریدار، جزئیات مرجوعی را ببینید.',
  },
} as const;

export const returnRejection = {
  scenario: 'return rejection',
  ruleKey: 'return.rejected',
  makeEvent: returnRejected,
  title: 'تأمین‌کننده درخواست مرجوعی را رد کرد',
  supplierNotice: {
    title: 'رد درخواست مرجوعی ثبت شد',
    body: 'برای مشاهدهٔ نتیجه، صفحهٔ درخواست مرجوعی را ببینید.',
  },
} as const;

export const returnDecisions = [returnAuthorization, returnRejection] as const;
