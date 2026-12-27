import { DLQ_HEADERS, DLQ_REASONS } from '@rasta/contracts';
import { FakeDlqProducer, FakeKafkaConsumer, withFakeKafka } from './__tests__/fake-kafka';
import { EventConsumer, type EventHandler } from './event-consumer';

const source = 'rasta.supplier.v1';
const replay = 'rasta.supplier.v1.retry';
const options = {
  brokers: ['broker.invalid:9092'],
  clientId: 'notification-service',
  groupId: 'notification-service.dispatcher',
  topics: [source],
  deadLetterTopic: 'rasta.notification.v1.dlq',
  maxRetries: 2,
  retryBackoffMs: 0,
};
const createLogger = () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });
const occurredAt = '2026-10-18T07:00:00.000Z';
const supplierId = 'SUP_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const suspensionId = 'SSP_01ARZ3NDEKTSV4RRFFQ69G5FAW';
const suspension = {
  eventId: '01ARZ3NDEKTSV4RRFFQ69G5FAX',
  eventName: 'SUPPLIER_SUSPENDED',
  eventVersion: 1,
  occurredAt,
  producer: 'supplier-service',
  producerVersion: '0.1.0',
  tenantId: 'ORG_A',
  correlationId: 'corr-supplier-1',
  aggregateType: 'Suspension',
  aggregateId: suspensionId,
  streamKey: supplierId,
  streamSeq: 2,
  payload: {
    organizationId: 'ORG_A',
    supplierId,
    suspensionId,
    reason: 'PRIVATE-DECISION-REASON',
    suspendedAt: occurredAt,
    suspendedBy: 'USR_1',
    until: null,
  },
};

// Exercise the real startup, provenance, retry and dead-letter paths without a live broker.
async function deliver(
  topic: string,
  handler: EventHandler,
  producer = suspension.producer,
): Promise<FakeDlqProducer['sent']> {
  const kafka = new FakeKafkaConsumer();
  const subscribe = jest.spyOn(kafka, 'subscribe');
  const dlq = new FakeDlqProducer();
  const logger = createLogger();
  const consumer = withFakeKafka(new EventConsumer(options, handler, logger), kafka, dlq);
  try {
    await consumer.start();
    expect(subscribe.mock.calls).toEqual([
      [{ topic: source, fromBeginning: false }],
      [{ topic: replay, fromBeginning: false }],
    ]);
    const value = Buffer.from(JSON.stringify({ ...suspension, producer }));
    await kafka.deliver({ topic, partition: 0, offset: '17', value });
    expect(kafka.uncommitted).toEqual([]);
    expect(kafka.committed).toEqual(['17']);
    for (const method of Object.values(logger)) {
      expect(JSON.stringify(method.mock.calls)).not.toContain(suspension.payload.reason);
    }
    return dlq.sent;
  } finally {
    await consumer.stop();
  }
}

describe.each([source, replay])('supplier notifications on %s', (topic) => {
  it('delivers the owner’s event once with the original tenant and delivery topic', async () => {
    const handler = jest.fn(async () => undefined);
    expect(await deliver(topic, handler)).toEqual([]);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining(suspension),
      expect.objectContaining({ topic, offset: '17' }),
    );
  });

  it('parks one record in the dispatcher DLQ after exhausting handler attempts', async () => {
    const handler = jest.fn().mockRejectedValue(new Error('delivery unavailable'));
    const sent = await deliver(topic, handler);
    expect(handler).toHaveBeenCalledTimes(options.maxRetries);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.topic).toBe(options.deadLetterTopic);
    expect(sent[0]?.messages).toHaveLength(1);
    const headers = sent[0]?.messages?.[0]?.headers;
    expect(headers).toMatchObject({
      [DLQ_HEADERS.reason]: DLQ_REASONS.MAX_RETRIES_EXCEEDED,
      [DLQ_HEADERS.originalTopic]: topic,
      [DLQ_HEADERS.attempts]: String(options.maxRetries),
    });
    expect(JSON.stringify(headers)).not.toContain(suspension.payload.reason);
  });

  it('refuses another producer before dispatch', async () => {
    const handler = jest.fn(async () => undefined);
    const sent = await deliver(topic, handler, 'marketplace-service');
    expect(handler).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.topic).toBe(options.deadLetterTopic);
    expect(sent[0]?.messages?.[0]?.headers).toMatchObject({
      [DLQ_HEADERS.reason]: DLQ_REASONS.PRODUCER_NOT_ALLOWED,
      [DLQ_HEADERS.originalTopic]: topic,
    });
  });

  it('refuses the marketplace consumer even in its own group before connecting', () => {
    const unauthorized = {
      ...options,
      clientId: 'marketplace-service',
      groupId: 'marketplace-service.return-mirror',
      topics: [topic],
      deadLetterTopic: 'rasta.marketplace.v1.dlq',
    };
    expect(() => new EventConsumer(unauthorized, jest.fn(), createLogger())).toThrow(
      `marketplace-service does not declare a subscription to ${topic}`,
    );
  });
});
