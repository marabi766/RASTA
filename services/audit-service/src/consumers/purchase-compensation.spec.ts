import {
  AUDIT_EVENT_RECORDED,
  AUDIT_TRAIL_TOPIC,
  DLQ_REASONS,
  EVENT_HEADERS,
  NEVER_AUTO_REPLAY,
  PURCHASE_COMPENSATION_AUDIT,
  auditTrailPayloadSchemaV1,
  isAllowedProducer,
  parseEnvelope,
  purchaseCompensationEventSchema,
  type EventEnvelope,
} from '@rasta/contracts';
import type { Logger } from '@rasta/logging';
import {
  buildOutboxRow,
  buildRestoredOutboxRow,
  captureOutboxProvenance,
  createSystemContext,
  OutboxRelay,
  runWithContext,
  UnprocessableEventError,
  EventConsumer,
  type OutboxRow,
  type OutboxStore,
} from '@rasta/nest-common';
import type { AuditRepository } from '../audit/audit.repository';
import { AuditTrailRejectedError } from '../audit/audit-trail.mapper';
import { AUDIT_DEAD_LETTER_TOPIC, DOMAIN_PROJECTOR_CONSUMER } from '../audit/audit.mapper';
import { AuditTrailConsumer } from './audit-trail.consumer';
import { DomainProjectorConsumer } from './domain-projector.consumer';

const organizationId = 'ORG-TEST-BUYER';
const reversalId = `SRV_${'1'.repeat(26)}`;
const partitionKey = `${organizationId}:ORD_${'2'.repeat(26)}`;
const producer = 'economic-service';
const principal = createSystemContext({
  organizationId,
  callerService: producer,
  correlationId: 'test-compensation',
});
const changes = [
  { field: 'totalPoints', from: 50, to: 32 },
  { field: 'levelId', from: 'gold', to: null },
];
const input = {
  topic: AUDIT_TRAIL_TOPIC,
  aggregateType: 'PurchaseRewardCompensation',
  aggregateId: reversalId,
  organizationId,
  partitionKey,
  streamKey: partitionKey,
  streamSeq: 1,
  eventName: AUDIT_EVENT_RECORDED,
  payload: {
    organizationId,
    actor: { type: 'SERVICE', id: producer, roles: ['SYSTEM'] },
    action: 'reward.purchase.compensate',
    resourceType: 'PurchaseRewardCompensation',
    resourceId: reversalId,
    outcome: 'SUCCESS',
    changes,
  },
};

// RewardService parses its mandatory trail envelope inside the reward transaction.
function source(): OutboxRow {
  const row = runWithContext(principal, () => buildOutboxRow(input, { producer }));
  return {
    ...row,
    payload: parseEnvelope(row.payload, auditTrailPayloadSchemaV1),
    publishedAt: null,
    lastError: null,
    attempts: 0,
  };
}

function relay(row: OutboxRow): {
  relay: OutboxRelay;
  store: OutboxStore;
  publish: jest.Mock<Promise<void>, [readonly OutboxRow[]]>;
} {
  const store: OutboxStore = {
    claimPending: jest.fn().mockResolvedValue({ token: 'claim', rows: [row], reclaimed: 0 }),
    markPublished: jest.fn().mockResolvedValue(1),
    markFailed: jest.fn().mockResolvedValue(1),
    renew: jest.fn().mockResolvedValue(1),
    release: jest.fn().mockResolvedValue(0),
    oldestPendingAgeSeconds: jest.fn().mockResolvedValue(0),
  };
  const publish = jest.fn().mockResolvedValue(undefined);
  return { store, publish, relay: new OutboxRelay({ store, publisher: { publish } }) };
}

function consumers(): {
  domain: DomainProjectorConsumer;
  trail: AuditTrailConsumer;
  ingest: jest.Mock;
  log: jest.Mock;
} {
  const ingest = jest.fn().mockResolvedValue('WRITTEN');
  const repository = { ingest } as unknown as AuditRepository;
  const log = jest.fn();
  const logger = { info: log, debug: log, warn: log, error: log } as unknown as Logger;
  const factory = (): EventConsumer => ({}) as EventConsumer;
  return {
    domain: new DomainProjectorConsumer(factory, repository, logger),
    trail: new AuditTrailConsumer(factory, repository, logger),
    ingest,
    log,
  };
}

describe('purchase compensation evidence across outbox and audit ingress', () => {
  it('preserves one event identity and the normal chain path, including individual retry', async () => {
    const row = source();
    const client = relay(row);
    client.publish.mockRejectedValueOnce(new Error('synthetic batch failure'));
    await client.relay.tick();
    expect(client.publish).toHaveBeenCalledTimes(2);
    expect(client.publish.mock.calls[0]).toEqual(client.publish.mock.calls[1]);
    expect(client.store.markPublished).toHaveBeenCalledTimes(1);
    expect(client.store.markFailed).not.toHaveBeenCalled();
    expect(row.topic).toBe(AUDIT_TRAIL_TOPIC);
    expect(isAllowedProducer(row.topic, producer)).toBe(false);
    const sent = client.publish.mock.calls[0]![0][0]!;
    expect(sent.topic).toBe('rasta.economic.v1');
    expect(isAllowedProducer(sent.topic, producer)).toBe(true);
    expect(isAllowedProducer(sent.topic, 'identity-service')).toBe(false);
    expect(sent.partitionKey).toBe(`compensation:${partitionKey}`);
    const wire = purchaseCompensationEventSchema.parse(sent.payload);
    expect(NEVER_AUTO_REPLAY.has(wire.eventName)).toBe(true);
    expect(sent.headers).toMatchObject({
      [EVENT_HEADERS.eventName]: wire.eventName,
      [EVENT_HEADERS.eventId]: row.id,
      [EVENT_HEADERS.producer]: producer,
      [EVENT_HEADERS.tenantId]: organizationId,
      [EVENT_HEADERS.streamSeq]: '1',
    });
    expect(wire).toMatchObject({
      eventId: row.id,
      eventName: 'PURCHASE_REWARD_COMPENSATED',
      streamKey: sent.partitionKey,
      streamSeq: row.streamSeq,
      payload: { ...input.payload, occurrenceCount: 1 },
    });

    const { domain, ingest } = consumers();
    const delivery = { topic: sent.topic, key: sent.partitionKey, partition: 0 };
    await domain.handle(wire, delivery);
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest.mock.calls[0][0]).toMatchObject({
      sourceTopic: sent.topic,
      sourceEventId: row.id,
      sourceEventName: wire.eventName,
      sourceService: producer,
      sourceStreamSeq: 1n,
      actorType: 'SERVICE',
      actorId: producer,
      actorRoles: [],
      organizationId,
      action: input.payload.action,
      resourceId: reversalId,
      resourceType: input.payload.resourceType,
      outcome: 'SUCCESS',
      occurrenceCount: 1,
      changes,
    });
    expect(ingest.mock.calls[0].slice(1)).toEqual([DOMAIN_PROJECTOR_CONSUMER, null, null]);
  });

  it('preserves a full points reversal with no level change and one default occurrence', async () => {
    const points = [{ field: 'totalPoints', from: 10, to: 0 }];
    const row = runWithContext(principal, () =>
      buildOutboxRow({ ...input, payload: { ...input.payload, changes: points } }, { producer }),
    );
    const client = relay({ ...row, publishedAt: null, attempts: 0, lastError: null });
    await client.relay.tick();
    const sent = client.publish.mock.calls[0]![0][0]!;
    const wire = purchaseCompensationEventSchema.parse(sent.payload);
    const { domain, ingest } = consumers();
    await domain.handle(wire, { topic: sent.topic, key: sent.partitionKey, partition: 0 });
    expect(ingest).toHaveBeenCalledWith(
      expect.objectContaining({ changes: points, occurrenceCount: 1 }),
      DOMAIN_PROJECTOR_CONSUMER,
      null,
      null,
    );
  });

  it('rejects foreign writers, retry topics and extra actor fields before ingestion', async () => {
    const client = relay(source());
    await client.relay.tick();
    const sent = client.publish.mock.calls[0]![0][0]!;
    const wire = purchaseCompensationEventSchema.parse(sent.payload);
    const { domain, ingest, log } = consumers();
    // Exercise the same byte parser and producer gate as the broker driver without connecting.
    const consumer = new EventConsumer(
      {
        brokers: ['localhost:9092'],
        clientId: 'audit-service',
        groupId: DOMAIN_PROJECTOR_CONSUMER,
        topics: [sent.topic],
        deadLetterTopic: AUDIT_DEAD_LETTER_TOPIC,
      },
      (envelope, delivery) => domain.handle(envelope, delivery),
      { log, warn: log, error: log },
    );
    const send = jest.fn().mockResolvedValue(undefined);
    const driver = consumer as unknown as {
      dlqProducer: { send: typeof send };
      handleMessage(
        topic: string,
        partition: number,
        value: Buffer,
        headers: undefined,
        offset: string,
        key: Buffer,
      ): Promise<void>;
    };
    driver.dlqProducer = { send };
    const deliver = (body: unknown, topic = sent.topic): Promise<void> =>
      driver.handleMessage(
        topic,
        0,
        Buffer.from(JSON.stringify(body)),
        undefined,
        '5',
        Buffer.from(sent.partitionKey),
      );
    const rejectedRole = 'sample-unexpected-role';
    await deliver(source().payload, AUDIT_TRAIL_TOPIC);
    await deliver({ ...wire, producer: 'identity-service' });
    await deliver({ ...wire, actor: { ...wire.actor, roles: [rejectedRole] } });
    await deliver({ ...wire, eventVersion: undefined });
    await deliver(wire, `${sent.topic}.retry`);
    expect(ingest).not.toHaveBeenCalled();
    const headers = send.mock.calls.map(([batch]) => batch.messages[0].headers);
    expect(headers.map((header) => header['x-dlq-reason'])).toEqual([
      DLQ_REASONS.PRODUCER_NOT_ALLOWED,
      DLQ_REASONS.PRODUCER_NOT_ALLOWED,
      DLQ_REASONS.VALIDATION_FAILED,
      DLQ_REASONS.VALIDATION_FAILED,
      DLQ_REASONS.VALIDATION_FAILED,
    ]);
    expect(JSON.stringify([log.mock.calls, headers])).not.toContain(rejectedRole);
    await deliver(wire);
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(5);
  });

  it('requires the actual tenant system principal even for an otherwise valid claim', () => {
    for (const context of [
      { ...principal, callerService: 'identity-service' },
      { ...principal, organizationId: 'ORG-OTHER' },
      { ...principal, roles: [] },
      { ...principal, userId: 'invented-user' },
    ]) {
      expect(() => runWithContext(context, () => buildOutboxRow(input, { producer }))).toThrow();
    }
    expect(() => buildOutboxRow(input, { producer })).toThrow();
    const captured = runWithContext(principal, () => captureOutboxProvenance());
    expect(() => buildRestoredOutboxRow(input, captured, { producer })).toThrow(
      'Invalid purchase compensation audit source',
    );
    expect(() =>
      runWithContext(principal, () =>
        buildOutboxRow({ ...input, partitionKey: 'other' }, { producer }),
      ),
    ).toThrow('Invalid purchase compensation audit source');
    expect(() =>
      runWithContext(principal, () => buildOutboxRow(input, { producer: 'identity-service' })),
    ).toThrow();
  });

  it('refuses tampered rows and direct wire events on both relay paths', async () => {
    const row = source();
    const envelope = parseEnvelope(row.payload, auditTrailPayloadSchemaV1);
    for (const altered of [
      { ...row, organizationId: 'ORG-OTHER' },
      { ...row, streamSeq: 2 },
      { ...row, partitionKey: 'foreign' },
      { ...row, topic: PURCHASE_COMPENSATION_AUDIT.topic },
      { ...row, payload: { ...envelope, producer: 'identity-service' } },
      { ...row, payload: { ...envelope, eventName: PURCHASE_COMPENSATION_AUDIT.eventName } },
      { ...row, payload: { ...envelope, payload: { ...envelope.payload, amountMinor: '123' } } },
    ]) {
      const client = relay(altered);
      await client.relay.tick();
      expect(client.publish).not.toHaveBeenCalled();
      expect(client.store.markPublished).not.toHaveBeenCalled();
      expect(client.store.markFailed).toHaveBeenCalledTimes(1);
    }
  });

  it('denies the reserved action and subject to general trail writers', async () => {
    const { trail, ingest } = consumers();
    const original = parseEnvelope(source().payload, auditTrailPayloadSchemaV1);
    const actor = { type: 'SERVICE', id: 'identity-service' } as const;
    const identity = {
      ...original,
      producer: actor.id,
      actor,
      payload: { ...original.payload, actor: { ...actor, roles: ['SYSTEM'] } },
    };
    for (const attempted of [
      original,
      identity,
      { ...identity, payload: { ...identity.payload, action: 'audit.correction' } },
      {
        ...identity,
        aggregateType: 'Other',
        payload: { ...identity.payload, resourceType: 'Other' },
      },
    ]) {
      await expect(
        trail.handle(attempted, { topic: AUDIT_TRAIL_TOPIC, partition: 0 }),
      ).rejects.toBeInstanceOf(AuditTrailRejectedError);
    }
    expect(ingest).not.toHaveBeenCalled();
  });

  it('fails closed ahead of generic projection without disclosing rejected payloads', async () => {
    const client = relay(source());
    await client.relay.tick();
    const sent = client.publish.mock.calls[0]![0][0]!;
    const wire = purchaseCompensationEventSchema.parse(sent.payload);
    const { payload } = wire;
    const delivery = { topic: sent.topic, key: sent.partitionKey, partition: 0 };
    const { domain, ingest, log } = consumers();
    const secret = 'synthetic-private-value';
    const invalid: EventEnvelope[] = [
      { ...wire, producer: 'identity-service' },
      { ...wire, actor: { type: 'SERVICE', id: 'invented' } },
      { ...wire, actor: { type: 'USER', id: producer } },
      { ...wire, anonymous: true },
      { ...wire, tenantId: 'ORG-OTHER' },
      { ...wire, aggregateId: `SRV_${'3'.repeat(26)}` },
      { ...wire, aggregateId: 'invented', payload: { ...payload, resourceId: 'invented' } },
      { ...wire, aggregateType: 'Payment' },
      { ...wire, eventName: AUDIT_EVENT_RECORDED },
      { ...wire, eventName: 'PAYMENT_SETTLED' },
      { ...wire, eventName: payload.action, aggregateType: 'Other', payload: {} },
      { ...wire, eventVersion: 2 },
      { ...wire, payload: { ...payload, actor: { ...payload.actor, id: 'invented' } } },
      { ...wire, payload: { ...payload, actor: { ...payload.actor, roles: ['SYSTEM', 'ADMIN'] } } },
      { ...wire, payload: { ...payload, resourceType: 'Other' } },
      { ...wire, payload: { ...payload, action: 'audit.correction' } },
      { ...wire, payload: { ...payload, outcome: 'DENIED' } },
      { ...wire, payload: { ...payload, occurrenceCount: 2 } },
      { ...wire, payload: { ...payload, metadata: { note: secret } } },
      { ...wire, payload: { ...payload, bypass: true } },
      { ...wire, payload: { ...payload, correctionOf: wire.eventId } },
      { ...wire, payload: { ...payload, changes: [] } },
      {
        ...wire,
        payload: { ...payload, changes: [{ field: 'amountMinor', from: secret, to: 1 }] },
      },
      { ...wire, payload: { ...payload, changes: [{ field: 'totalPoints', from: 1, to: 2 }] } },
      {
        ...wire,
        payload: { ...payload, changes: [{ field: 'totalPoints', from: 2_147_483_648, to: 0 }] },
      },
      { ...wire, payload: { ...payload, changes: [{ field: 'totalPoints', from: 1, to: -1 }] } },
      {
        ...wire,
        payload: {
          ...payload,
          changes: [changes[0], { field: 'levelId', from: 'gold', to: 'gold' }],
        },
      },
      {
        ...wire,
        payload: {
          ...payload,
          changes: [changes[0], { field: 'levelId', from: null, to: 'free text' }],
        },
      },
    ];
    for (const attempted of invalid) {
      await expect(domain.handle(attempted, delivery)).rejects.toBeInstanceOf(
        UnprocessableEventError,
      );
    }
    const streamKey = wire.streamKey.replace(organizationId, 'ORG-OTHER');
    await expect(
      domain.handle({ ...wire, streamKey }, { ...delivery, key: streamKey }),
    ).rejects.toBeInstanceOf(UnprocessableEventError);
    for (const attempted of [
      { ...delivery, topic: 'rasta.identity.v1' },
      { ...delivery, key: 'other' },
    ]) {
      await expect(domain.handle(wire, attempted)).rejects.toBeInstanceOf(UnprocessableEventError);
    }
    expect(ingest).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
  });
});
