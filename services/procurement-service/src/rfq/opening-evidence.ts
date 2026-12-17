import { eventEnvelopeSchema } from '@rasta/contracts';
import { PROCUREMENT_TOPIC, SERVICE_NAME } from '../config/env';
import { RFQ_AGGREGATE_TYPE } from '../events/routing';
import type { OutboxMessage } from '../generated/prisma';

const OPENING_EVENT_VERSION = 1;

export const openingFactSelect = {
  id: true,
  eventVersion: true,
  payload: true,
  createdAt: true,
  streamSeq: true,
} as const;

type Fact = Pick<OutboxMessage, keyof typeof openingFactSelect>;
type EventName = 'QUOTATION_WITHDRAWN' | 'RFQ_OPENING' | 'QUOTATIONS_OPENED';

export function openingFactScope(
  organizationId: string,
  rfqId: string,
  eventName: EventName,
): Pick<
  OutboxMessage,
  'organizationId' | 'aggregateType' | 'aggregateId' | 'topic' | 'partitionKey' | 'eventName'
> {
  return {
    organizationId,
    aggregateType: RFQ_AGGREGATE_TYPE,
    aggregateId: rfqId,
    topic: PROCUREMENT_TOPIC,
    partitionKey: rfqId,
    eventName,
  };
}

/** Verify the local outbox envelope before trusting the actor or parsing the event-specific payload. */
export function openingFact(
  row: Fact,
  scope: ReturnType<typeof openingFactScope>,
): { actorId: string; at: Date; sequence: bigint; payload: unknown } | undefined {
  const parsed = eventEnvelopeSchema.safeParse(row.payload);
  if (!parsed.success || !row.streamSeq) return undefined;
  const event = parsed.data;
  if (
    event.eventId !== row.id ||
    event.eventName !== scope.eventName ||
    event.eventVersion !== OPENING_EVENT_VERSION ||
    event.eventVersion !== row.eventVersion ||
    event.producer !== SERVICE_NAME ||
    event.tenantId !== scope.organizationId ||
    event.aggregateType !== scope.aggregateType ||
    event.aggregateId !== scope.aggregateId ||
    event.streamKey !== scope.partitionKey ||
    event.streamSeq !== Number(row.streamSeq) ||
    event.occurredAt !== row.createdAt.toISOString() ||
    event.actor?.type !== 'USER' ||
    event.anonymous
  )
    return undefined;
  return {
    actorId: event.actor.id,
    at: row.createdAt,
    sequence: row.streamSeq,
    payload: event.payload,
  };
}
