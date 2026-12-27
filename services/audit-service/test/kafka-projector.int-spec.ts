import { randomBytes, randomUUID } from 'node:crypto';
import { CompressionTypes, Kafka, type Consumer, type Producer } from 'kafkajs';
import { ulid } from 'ulid';
import {
  DLQ_ADDED_HEADERS_MAX_BYTES,
  EventConsumer,
  UnprocessableEventError,
  deadLetterHeaders,
  kafkaClientConfig,
  kafkaConnectionFor,
} from '@rasta/nest-common';
import {
  AUDIT_EVENT_RECORDED,
  AUDIT_EVENT_RECORDED_VERSION,
  AUDIT_TRAIL_TOPIC,
  DLQ_HEADERS,
  DLQ_HEADER_VALUE_MAX_BYTES,
  DLQ_REASONS,
  EVENT_HEADERS,
  OPS_REPLAY_TOPIC,
  PURCHASE_COMPENSATION_AUDIT,
  brokerTopics,
  REPLAY_EXECUTED,
  ERROR_CODES,
  producersOf,
  type DlqReason,
  type EventEnvelope,
} from '@rasta/contracts';
import type { PrismaService } from '../src/prisma/prisma.service';
import { AuditRepository } from '../src/audit/audit.repository';
import { DomainProjectorConsumer } from '../src/consumers/domain-projector.consumer';
import { AuditTrailConsumer } from '../src/consumers/audit-trail.consumer';
import {
  AUDIT_DEAD_LETTER_TOPIC,
  DOMAIN_PROJECTOR_CONSUMER,
  DOMAIN_TOPICS,
} from '../src/audit/audit.mapper';
import { AUDIT_TRAIL_CONSUMER } from '../src/audit/audit-trail.mapper';
import { OpsReplayConsumer } from '../src/consumers/ops-replay.consumer';
import { OPS_REPLAY_CONSUMER } from '../src/audit/ops-replay.mapper';
import {
  brokers,
  cleanupRun,
  compensationEvent,
  id,
  instantIn,
  newMigratorPrisma,
  newPrisma,
  runMonth,
  RUN_TAG,
  waitFor,
} from './helpers';

/**
 * The projector over a real broker and a real database.
 *
 * Nothing is mocked. The claim AUD-001 makes is that a domain event published
 * by another service becomes a durable audit row, and every link in that
 * sentence — the broker, the envelope, the consumer group, the transaction,
 * the append-only table — has to be the real one for the claim to mean
 * anything.
 *
 * ## Isolation
 *
 * The consumer group is unique per run, so this suite never competes with a
 * developer's running stack or a concurrent CI shard for partitions, and
 * `fromBeginning: true` on a fresh group replays whatever the broker still
 * holds — including other runs' messages. Every assertion therefore selects by
 * *this run's* identifiers and never by a global count.
 */
const brokerList = brokers();
const describeWithKafka = brokerList ? describe : describe.skip;

/**
 * How long a consumer group may take to join before the wait gives up.
 *
 * Finite on purpose. A broker that never assigns a partition is a real
 * failure, and a test that waits forever for it reports nothing.
 */
const GROUP_JOIN_TIMEOUT_MS = 45_000;

/**
 * How long a message may take to reach the dead-letter topic, or the store.
 *
 * The projector consumes with a 60-second session timeout, so a connection lost
 * mid-flight can cost a whole session before the partition is reassigned and
 * the message is delivered at all. A bound shorter than that cannot tell a slow
 * rejoin from a broken projector, which would make the failure it reports a
 * lie. It is a deadline and not a sleep: the passing path costs a few seconds.
 */
const DELIVERY_TIMEOUT_MS = 120_000;

/**
 * Pins a consumer to a fixed start offset, re-applied on every group join.
 *
 * `fromBeginning: false` is honoured only while a group has nothing committed,
 * and it resolves to *the end of the topic at the instant of the join*. That
 * makes it useless as a synchronisation point on a broker that drops
 * connections: the member joins, is reset, rejoins with still nothing
 * committed, and silently restarts past a message produced in between — after
 * which no amount of waiting can deliver it. The local docker broker does
 * exactly this, and no sleep in front of `run()`, of any length, covers it.
 *
 * Seeking to offsets captured *before* the message was produced removes the
 * question. Every join — the first, and every recovery after it — starts from
 * the same recorded position, so a message published after that position is
 * delivered however often the connection is lost. Re-delivery is harmless here:
 * the caller searches what it collected rather than counting it.
 *
 * `consumer.seek` needs `run()` to have created the consumer group; kafkajs
 * emits `GROUP_JOIN` from inside the join that follows, and applies pending
 * seeks at the top of the next fetch, so a seek issued from this listener lands
 * before the first record is read.
 *
 * `stop()` removes the listener. The wait holds no timer of its own beyond the
 * poll interval `waitFor` already awaits, so nothing is left open.
 */
function pinToOffsets(
  consumer: Consumer,
  topic: string,
  startAt: ReadonlyMap<number, string>,
): { joined: (timeoutMs?: number) => Promise<number>; stop: () => void } {
  let joins = 0;

  const stop = consumer.on(consumer.events.GROUP_JOIN, ({ payload }) => {
    for (const partition of payload.memberAssignment[topic] ?? []) {
      const offset = startAt.get(partition);
      if (offset !== undefined) consumer.seek({ topic, partition, offset });
    }
    joins += 1;
  });

  return {
    joined: (timeoutMs = GROUP_JOIN_TIMEOUT_MS) =>
      waitFor(
        `the dlq reader to join its group and take its start offsets on ${topic}`,
        async () => (joins > 0 ? joins : null),
        timeoutMs,
        100,
      ),
    stop,
  };
}

if (!brokerList) {
  console.warn('[audit] KAFKA_BROKERS is not set — skipping the projector tests');
}

/**
 * Every `[retry-replay]` test is in a suite that skips without a broker. Where
 * RETRY_REPLAY_REQUIRED says they must run (CI's "Retry replay, published as
 * ops-replay" step), a missing or empty KAFKA_BROKERS fails here instead, so
 * that step cannot pass having run none of them.
 */
if (!brokerList && process.env.RETRY_REPLAY_REQUIRED === 'true') {
  describe('retry replay without a broker', () => {
    it('[retry-replay] needs KAFKA_BROKERS, which RETRY_REPLAY_REQUIRED requires', () => {
      throw new Error(
        'RETRY_REPLAY_REQUIRED is true and KAFKA_BROKERS names no broker: the [retry-replay] tests would all be skipped',
      );
    });
  });
}

describeWithKafka('domain projector over Kafka', () => {
  let prisma: PrismaService;
  let migrator: PrismaService;
  let repository: AuditRepository;
  let projector: DomainProjectorConsumer;
  // RUN-006: one producer per topic owner, created on first use — the broker
  // lets only a topic's declared producer write it.
  const producers = new Map<string, Promise<Producer>>();

  const groupId = `audit-service.itest-${ulid().slice(-12)}`;
  const silentLogger = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
    fatal: () => undefined,
    trace: () => undefined,
    child: () => silentLogger,
  } as unknown as ConstructorParameters<typeof DomainProjectorConsumer>[2];

  function envelope(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
    return {
      eventId: id('EVT'),
      eventName: 'ASSET_DECOMMISSIONED',
      eventVersion: 1,
      occurredAt: '2026-12-01T09:00:00.000Z',
      producer: 'asset-service',
      producerVersion: '3.0.0',
      aggregateType: 'Asset',
      aggregateId: id('AST'),
      tenantId: id('ORG'),
      correlationId: id('COR'),
      payload: { reason: 'sold' },
      ...overrides,
    } as EventEnvelope;
  }

  async function publish(topic: string, body: unknown): Promise<void> {
    const producer = await producerFor(topic);
    await producer.send({
      topic,
      messages: [{ key: ulid(), value: JSON.stringify(body) }],
    });
  }

  /**
   * The service allowed to publish on `topic` (ADR-061 § 1). The shared
   * consumer dead-letters any other producer before the projector sees it, so
   * a fixture meant to become a row has to name the topic's owner.
   */
  function ownerOf(topic: string): string {
    const owner = producersOf(topic)[0];
    if (!owner) throw new Error(`${topic} has no producer declared in TOPIC_PRODUCERS`);
    return owner;
  }

  /** A producer authenticated as `topic`'s owner, connected once per owner. */
  function producerFor(topic: string): Promise<Producer> {
    const owner = ownerOf(topic);
    let producer = producers.get(owner);
    if (!producer) {
      const client = new Kafka({
        ...kafkaClientConfig(kafkaConnectionFor(owner, `audit-itest-${owner}`)),
        logLevel: 1,
      });
      const created = client.producer({ idempotent: true, maxInFlightRequests: 1 });
      producer = created.connect().then(() => created);
      producers.set(owner, producer);
    }
    return producer;
  }

  /** This run's row for a given source event id, or undefined. */
  function rowFor(sourceEventId: string) {
    return () => prisma.client.auditEvent.findFirst({ where: { sourceEventId } });
  }

  beforeAll(async () => {
    prisma = newPrisma();
    migrator = newMigratorPrisma();
    await prisma.onModuleInit();
    await migrator.onModuleInit();
    repository = new AuditRepository(prisma);

    projector = new DomainProjectorConsumer(
      (handler) =>
        new EventConsumer(
          {
            ...kafkaConnectionFor('audit-service', 'audit-itest'),
            groupId,
            topics: [...DOMAIN_TOPICS],
            fromBeginning: true,
            deadLetterTopic: 'rasta.audit.v1.dlq',
          },
          handler,
          { log: () => undefined, warn: () => undefined, error: () => undefined },
        ),
      repository,
      silentLogger,
    );
    await projector.start();

    // Drain once, before any assertion depends on timing.
    //
    // `fromBeginning: true` is the correct production setting — the store must
    // be able to rebuild from whatever the broker still holds — but on a shared
    // developer broker it means this fresh group first replays days of other
    // runs' traffic, several thousand messages, each of which is a real audit
    // insert. CI never sees this because it creates the topics in the same job.
    //
    // A sentinel published now and waited for is caught up by definition: the
    // consumer reaches it only after everything before it. Every later wait in
    // this file is then a real assertion about the projector rather than a
    // race against a backlog.
    const sentinel = envelope({
      aggregateType: 'Sentinel',
      producer: ownerOf('rasta.identity.v1'),
    });
    await publish('rasta.identity.v1', sentinel);
    await waitFor(
      'the projector to catch up with the broker backlog',
      rowFor(sentinel.eventId),
      600_000,
      1000,
    );
  }, 660_000);

  afterAll(async () => {
    await projector?.onModuleDestroy();
    for (const producer of producers.values()) await (await producer).disconnect();
    await cleanupRun(migrator);
    await prisma.onModuleDestroy();
    await migrator.onModuleDestroy();
  }, 120_000);

  it('records one event from each of the ten topics, with the topic it arrived on', async () => {
    // The breadth claim. Each topic gets its own event, and each row must name
    // the topic the broker delivered it on rather than anything derived from
    // the producer.
    const sent = new Map<string, string>();
    for (const topic of DOMAIN_TOPICS) {
      const source = envelope({ aggregateType: 'Probe', producer: ownerOf(topic) });
      sent.set(topic, source.eventId);
      await publish(topic, source);
    }

    for (const [topic, eventId] of sent) {
      const row = await waitFor(`a row for ${eventId} from ${topic}`, rowFor(eventId));
      expect(row.sourceTopic).toBe(topic);
    }
  }, 180_000);

  it('preserves actor, tenant, source, time and correlation on a real ASSET_DECOMMISSIONED', async () => {
    const source = envelope({
      actor: { type: 'USER', id: id('USR') },
      causationId: id('CAU'),
      traceparent: '00-1234-5678-01',
    });
    await publish('rasta.asset.v1', source);

    const row = await waitFor('the decommission row', rowFor(source.eventId));

    expect(row.actorType).toBe('USER');
    expect(row.actorId).toBe(source.actor?.id);
    expect(row.organizationId).toBe(source.tenantId);
    expect(row.sourceService).toBe('asset-service');
    expect(row.sourceServiceVersion).toBe('3.0.0');
    expect(row.sourceEventName).toBe('ASSET_DECOMMISSIONED');
    expect(row.sourceTopic).toBe('rasta.asset.v1');
    expect(row.occurredAt.toISOString()).toBe('2026-12-01T09:00:00.000Z');
    expect(row.correlationId).toBe(source.correlationId);
    expect(row.causationId).toBe(source.causationId);
    expect(row.traceparent).toBe('00-1234-5678-01');
    // Path A is honestly incomplete, and the incompleteness is visible.
    expect(row.actorRoles).toEqual([]);
    expect(row.sourceIp).toBeNull();
    expect(row.outcome).toBe('SUCCESS');
  }, 120_000);

  it('records compensation from the economic principal with the original order stream', async () => {
    const { topic } = PURCHASE_COMPENSATION_AUDIT;
    const source = compensationEvent();
    const producer = await producerFor(topic);
    await producer.send({
      topic,
      messages: [{ key: source.streamKey, value: JSON.stringify(source) }],
    });

    const row = await waitFor('economic compensation evidence', () =>
      prisma.client.auditEvent.findFirst({
        where: { organizationId: source.tenantId, sourceEventId: source.eventId },
      }),
    );
    expect(row).toMatchObject({
      sourceTopic: topic,
      sourceService: source.producer,
      sourceEventName: source.eventName,
      sourceStreamSeq: 1n,
      actorId: source.actor.id,
      actorType: source.actor.type,
      actorRoles: [],
      action: source.payload.action,
      resourceId: source.aggregateId,
      changes: source.payload.changes,
      outcome: 'SUCCESS',
    });
  }, 120_000);

  it('writes one row for a message delivered twice', async () => {
    const source = envelope({ producer: ownerOf('rasta.fleet.v1') });

    await publish('rasta.fleet.v1', source);
    await waitFor('the first delivery', rowFor(source.eventId));

    // The same envelope again, exactly as an at-least-once redelivery would be.
    await publish('rasta.fleet.v1', source);

    // Settle, then count. A count taken immediately could pass simply because
    // the second message had not arrived yet, which would prove nothing.
    await new Promise((resolve) => setTimeout(resolve, 3000));

    expect(await prisma.client.auditEvent.count({ where: { sourceEventId: source.eventId } })).toBe(
      1,
    );
  }, 120_000);

  it('does not duplicate rows when a new group replays from offset zero', async () => {
    // `fromBeginning: true` means a rebalance or a fresh replica re-reads the
    // log. That must be safe, because the alternative is an audit store that
    // multiplies its own evidence.
    const source = envelope({ producer: ownerOf('rasta.maintenance.v1') });
    await publish('rasta.maintenance.v1', source);
    await waitFor('the original row', rowFor(source.eventId));

    const replayGroup = `${groupId}-replay`;
    const replay = new DomainProjectorConsumer(
      (handler) =>
        new EventConsumer(
          {
            ...kafkaConnectionFor('audit-service', 'audit-itest-replay'),
            groupId: replayGroup,
            topics: ['rasta.maintenance.v1'],
            // Required of every audit-service consumer (TOPIC_CONSUMERS).
            deadLetterTopic: 'rasta.audit.v1.dlq',
            fromBeginning: true,
          },
          handler,
          { log: () => undefined, warn: () => undefined, error: () => undefined },
        ),
      repository,
      silentLogger,
    );

    try {
      await replay.start();
      // Long enough for a fresh group to join and drain the partition.
      await new Promise((resolve) => setTimeout(resolve, 8000));

      // The replay group has its own `processed_event` key, so it does not see
      // the first group's marker. The unique index on
      // (occurred_at, source_event_id, source_topic) is what stops the second
      // row — which is exactly the layer ADR § 8 puts there for this case.
      expect(
        await prisma.client.auditEvent.count({ where: { sourceEventId: source.eventId } }),
      ).toBe(1);
    } finally {
      await replay.onModuleDestroy();
    }
  }, 180_000);

  it('stores an event whose name nothing declares', async () => {
    const source = envelope({
      eventName: 'A_NAME_NO_SERVICE_HAS_DECLARED',
      producer: ownerOf('rasta.supplier.v1'),
    });
    await publish('rasta.supplier.v1', source);

    const row = await waitFor('the unknown-name row', rowFor(source.eventId));

    expect(row.sourceEventName).toBe('A_NAME_NO_SERVICE_HAS_DECLARED');
    expect(row.action).toBe('A_NAME_NO_SERVICE_HAS_DECLARED');
  }, 120_000);

  it('keeps an out-of-order streamSeq event and one with none at all', async () => {
    // ADR § 8: audit never discards on sequence. A stale event is still
    // evidence that the event existed, and ordering is a read-time question.
    // This asserts storage and nothing about D-027 or ADR-051 B4-B6, neither of
    // which is implemented.
    const economic = ownerOf('rasta.economic.v1');
    const later = envelope({ producer: economic, streamSeq: 9 });
    const earlier = envelope({ producer: economic, streamSeq: 2 });
    const none = envelope({ producer: economic, streamSeq: undefined });

    await publish('rasta.economic.v1', later);
    await publish('rasta.economic.v1', earlier);
    await publish('rasta.economic.v1', none);

    const laterRow = await waitFor('the later-seq row', rowFor(later.eventId));
    const earlierRow = await waitFor('the earlier-seq row', rowFor(earlier.eventId));
    const noneRow = await waitFor('the no-seq row', rowFor(none.eventId));

    expect(laterRow.sourceStreamSeq).toBe(9n);
    expect(earlierRow.sourceStreamSeq).toBe(2n);
    expect(noneRow.sourceStreamSeq).toBeNull();
  }, 120_000);

  it('dead-letters a malformed envelope without leaking its body, refuses a foreign producer, and keeps consuming', async () => {
    const dlqTopic = 'rasta.audit.v1.dlq';
    const dlq = new Kafka({
      ...kafkaClientConfig(kafkaConnectionFor('itest-observer', 'audit-itest-dlq-reader')),
      logLevel: 1,
    });
    const dlqConsumer = dlq.consumer({ groupId: `itest-observer.audit-dlq-${ulid().slice(-12)}` });
    const dlqMessages: {
      reason?: string;
      originalTopic?: string;
      error?: string;
      body: string;
    }[] = [];

    // The end of the dead-letter topic *before* anything below is published.
    // Every join the reader makes starts from here, so nothing produced after
    // this line can be skipped past by a reconnect.
    const admin = dlq.admin();
    await admin.connect();
    let startAt: ReadonlyMap<number, string>;
    try {
      startAt = new Map(
        (await admin.fetchTopicOffsets(dlqTopic)).map(({ partition, offset }) => [
          partition,
          offset,
        ]),
      );
    } finally {
      await admin.disconnect();
    }

    // Attached before `run()`, because the first join happens inside it.
    const reader = pinToOffsets(dlqConsumer, dlqTopic, startAt);

    try {
      await dlqConsumer.connect();
      await dlqConsumer.subscribe({ topic: dlqTopic, fromBeginning: false });
      await dlqConsumer.run({
        eachMessage: async ({ message }) => {
          dlqMessages.push({
            reason: message.headers?.[DLQ_HEADERS.reason]?.toString(),
            originalTopic: message.headers?.[DLQ_HEADERS.originalTopic]?.toString(),
            error: message.headers?.[DLQ_HEADERS.error]?.toString(),
            body: message.value?.toString('utf8') ?? '',
          });
        },
      });
      await reader.joined();

      const secret = `SECRET-${RUN_TAG}`;
      // Structurally invalid: `eventName` must be SCREAMING_SNAKE_CASE and
      // `correlationId` is required. It carries a run-unique secret, which does
      // two jobs — it makes the leak check below mean something, and it stops a
      // concurrent run's malformed message from satisfying the wait.
      await publish('rasta.document.v1', {
        eventId: id('EVT'),
        eventName: 'not a valid name',
        occurredAt: '2026-12-01T09:00:00.000Z',
        producer: 'document-service',
        aggregateType: 'Document',
        aggregateId: id('DOC'),
        payload: { password: secret },
      });

      const dead = await waitFor(
        'the malformed message on the dlq',
        async () => dlqMessages.find((message) => message.body.includes(secret)),
        DELIVERY_TIMEOUT_MS,
      );
      expect(dead.reason).toBe('VALIDATION_FAILED');
      // The original topic rides along, so a replay knows where it came from.
      expect(dead.originalTopic).toBe('rasta.document.v1');
      // The triage headers explain the failure without repeating the payload.
      // Only the untouched body carries it, for whoever replays the message.
      expect(dead.error).toBeDefined();
      expect(dead.error).not.toContain(secret);

      // ADR-061 § 2 over the real broker: a well-formed envelope on the
      // document topic that names another service as its producer is refused
      // before the projector runs — dead-lettered, and never an audit row.
      const forged = envelope({
        producer: ownerOf('rasta.asset.v1'),
        aggregateType: 'Document',
        payload: { probe: `FORGED-${RUN_TAG}` },
      });
      await publish('rasta.document.v1', forged);
      const refused = await waitFor(
        'the foreign-producer message on the dlq',
        async () => dlqMessages.find((message) => message.body.includes(forged.eventId)),
        DELIVERY_TIMEOUT_MS,
      );
      expect(refused.reason).toBe('PRODUCER_NOT_ALLOWED');
      expect(refused.originalTopic).toBe('rasta.document.v1');

      // The authorized writer and a matching order key cannot legitimize
      // an invented service actor, even if both actor claims agree.
      const evidence = compensationEvent();
      const economicTopic = PURCHASE_COMPENSATION_AUDIT.topic;
      const economic = await producerFor(economicTopic);
      const actor = { ...evidence.actor, id: `invented-${RUN_TAG}` };
      const invented = {
        ...evidence,
        actor,
        payload: { ...evidence.payload, actor: { ...evidence.payload.actor, ...actor } },
      };
      await economic.send({
        topic: economicTopic,
        messages: [{ key: evidence.streamKey, value: JSON.stringify(invented) }],
      });
      const rejected = await waitFor(
        'the invented compensation actor on the dlq',
        async () => dlqMessages.find((message) => message.body.includes(evidence.eventId)),
        DELIVERY_TIMEOUT_MS,
      );
      expect(rejected.reason).toBe(DLQ_REASONS.VALIDATION_FAILED);
      expect(rejected.originalTopic).toBe(economicTopic);
      expect(rejected.error).not.toContain(actor.id);
      expect(
        await prisma.client.auditEvent.count({
          where: { organizationId: evidence.tenantId, sourceEventId: evidence.eventId },
        }),
      ).toBe(0);
      expect(
        await prisma.client.processedEvent.count({ where: { eventId: evidence.eventId } }),
      ).toBe(0);

      // A valid message on the same topic afterwards still lands, which is the
      // real assertion: one bad message must not stop the partition.
      const good = envelope({ producer: 'document-service', aggregateType: 'Document' });
      await publish('rasta.document.v1', good);
      const row = await waitFor(
        'the following valid row',
        rowFor(good.eventId),
        DELIVERY_TIMEOUT_MS,
      );
      expect(row.sourceTopic).toBe('rasta.document.v1');
      // The consumer dead-letters a message only once it is done with it, so
      // the forged event, already on the dlq, has had every chance to land.
      expect(
        await prisma.client.auditEvent.count({ where: { sourceEventId: forged.eventId } }),
      ).toBe(0);
      expect(await prisma.client.processedEvent.count({ where: { eventId: forged.eventId } })).toBe(
        0,
      );
    } finally {
      reader.stop();
      await dlqConsumer.disconnect();
    }
  }, 300_000);

  /**
   * PR #378 r1 F2, over the real broker: a message the broker admitted
   * GZIP-compressed whose **decompressed** bytes exceed the size limit is
   * refused, dead-lettered with its original bytes and key, and the next
   * message on the same partition is consumed.
   *
   * The dead letter carries the decompressed bytes (that is what the consumer
   * holds); sent uncompressed it would exceed the limit the original passed,
   * the send would fail, and the partition would retry the same message
   * forever. The limits are asserted first, by the broker itself: the same
   * bytes sent uncompressed are refused `MESSAGE_TOO_LARGE` on both the source
   * topic and the dead-letter topic, so the test cannot pass because a broker
   * happened to allow more. (No test principal may read broker or topic
   * configs; the refusal is the effective limit, whatever its source.)
   */
  it('dead-letters a refused compressed message larger than the broker limit once decompressed, and consumes the next one on its partition (PR #378 r1 F2)', async () => {
    const sourceTopic = 'rasta.organization.v1';
    const dlqTopic = 'rasta.audit.v1.dlq';
    const sentinelKey = `customer-SENTINEL-${RUN_TAG}@example.test`;
    const partitionKey = id('ORG-F2-KEY');

    // A real-shaped cascade (100,001 distinct ids) that projection refuses
    // for another reason — `newStatus` is not a string — plus a property name
    // carrying a sentinel (F3: it must reach no header).
    const subject = id('ORG-F2');
    const refused = envelope({
      eventName: 'ORGANIZATION_STATUS_CHANGED',
      producer: ownerOf(sourceTopic),
      aggregateType: 'Organization',
      aggregateId: subject,
      tenantId: subject,
      payload: {
        organizationId: subject,
        newStatus: 42,
        affectedIds: Array.from(
          { length: 100_001 },
          (_, index) => `${subject}-${String(index).padStart(6, '0')}`,
        ),
        [sentinelKey]: 'x',
      },
    });
    const refusedBytes = Buffer.from(JSON.stringify(refused), 'utf8');

    const isTooLarge = (error: unknown): boolean => {
      const seen = error as { type?: string; cause?: { type?: string } } | null;
      return seen?.type === 'MESSAGE_TOO_LARGE' || seen?.cause?.type === 'MESSAGE_TOO_LARGE';
    };

    /** Sends `value` uncompressed as `owner` and returns what the broker said. */
    async function uncompressedVerdict(owner: string, topic: string): Promise<unknown> {
      const client = new Kafka({
        ...kafkaClientConfig(kafkaConnectionFor(owner, `audit-itest-limit-${owner}`)),
        logLevel: 0,
      });
      const producer = client.producer({ retry: { retries: 0 } });
      await producer.connect();
      try {
        await producer.send({
          topic,
          acks: -1,
          messages: [{ key: partitionKey, value: refusedBytes }],
        });
        return 'ACCEPTED';
      } catch (error) {
        return error;
      } finally {
        await producer.disconnect();
      }
    }

    // The effective limits: neither topic takes these bytes uncompressed.
    expect(isTooLarge(await uncompressedVerdict(ownerOf(sourceTopic), sourceTopic))).toBe(true);
    expect(isTooLarge(await uncompressedVerdict('audit-service', dlqTopic))).toBe(true);

    const dlq = new Kafka({
      ...kafkaClientConfig(kafkaConnectionFor('itest-observer', 'audit-itest-dlq-f2')),
      logLevel: 1,
    });
    const admin = dlq.admin();
    await admin.connect();
    let startAt: ReadonlyMap<number, string>;
    try {
      startAt = new Map(
        (await admin.fetchTopicOffsets(dlqTopic)).map(({ partition, offset }) => [
          partition,
          offset,
        ]),
      );
    } finally {
      await admin.disconnect();
    }

    const dlqConsumer = dlq.consumer({
      groupId: `itest-observer.audit-dlq-f2-${ulid().slice(-12)}`,
    });
    const letters: { key: Buffer | null; value: Buffer | null; headers: Record<string, string> }[] =
      [];
    const reader = pinToOffsets(dlqConsumer, dlqTopic, startAt);

    try {
      await dlqConsumer.connect();
      await dlqConsumer.subscribe({ topic: dlqTopic, fromBeginning: false });
      await dlqConsumer.run({
        eachMessage: async ({ message }) => {
          letters.push({
            key: message.key,
            value: message.value,
            headers: Object.fromEntries(
              Object.entries(message.headers ?? {}).map(([name, header]) => [
                name,
                header?.toString() ?? '',
              ]),
            ),
          });
        },
      });
      await reader.joined();

      // Admitted compressed: the broker checks the compressed batch.
      const producer = await producerFor(sourceTopic);
      const [sent] = await producer.send({
        topic: sourceTopic,
        compression: CompressionTypes.GZIP,
        messages: [{ key: partitionKey, value: refusedBytes }],
      });

      // The next message on the same partition: the same key, a valid event.
      const next = envelope({
        eventName: 'ORGANIZATION_PROBE',
        producer: ownerOf(sourceTopic),
        aggregateType: 'Organization',
        aggregateId: id('ORG-F2-NEXT'),
      });
      const [following] = await producer.send({
        topic: sourceTopic,
        messages: [{ key: partitionKey, value: JSON.stringify(next) }],
      });
      expect(following?.partition).toBe(sent?.partition);
      expect(BigInt(following?.baseOffset ?? '0')).toBeGreaterThan(BigInt(sent?.baseOffset ?? '0'));

      const letter = await waitFor(
        'the oversized refused message on the dlq',
        async () => letters.find((candidate) => candidate.value?.equals(refusedBytes)),
        DELIVERY_TIMEOUT_MS,
      );
      expect(refusedBytes.length).toBeGreaterThan(1_048_588);
      expect(letter.key?.toString()).toBe(partitionKey);
      expect(letter.headers[DLQ_HEADERS.reason]).toBe('MAX_RETRIES_EXCEEDED');
      expect(letter.headers[DLQ_HEADERS.originalTopic]).toBe(sourceTopic);
      expect(letter.headers[DLQ_HEADERS.originalPartition]).toBe(String(sent?.partition));
      expect(letter.headers[DLQ_HEADERS.error]).toContain('newStatus invalid_type');
      expect(Object.values(letter.headers).join('\n')).not.toContain('SENTINEL');

      const row = await waitFor(
        'the next message on the partition',
        rowFor(next.eventId),
        DELIVERY_TIMEOUT_MS,
      );
      expect(row.sourceTopic).toBe(sourceTopic);
      expect(
        await prisma.client.auditEvent.count({ where: { sourceEventId: refused.eventId } }),
      ).toBe(0);
    } finally {
      reader.stop();
      await dlqConsumer.disconnect();
    }
  }, 300_000);

  /**
   * PR #378 r2 F1: the dead letter of a record admitted uncompressed at the
   * source topic's limit fits its dead-letter topic — the case the headroom is
   * proved for. A source compressed at a higher level than the dead letter's
   * does not (known escape (i), `scripts/dead-letter-escape.broker.test.mjs`).
   *
   * The record is incompressible and sent uncompressed, so its batch is
   * exactly the source limit — one byte more is refused. Its bulk is random
   * bytes in a platform header, which the dead letter forwards byte for byte:
   * the value must stay an envelope for a handler to refuse it (and JSON text
   * compresses), and a large key would be hashed by kafkajs's default
   * partitioner on the dead-letter send, which takes minutes for a megabyte. A consumer of the shared kind refuses it with the largest headers
   * it adds: the longest reason, a handler message at its cap in four-byte
   * characters, a client id at its cap. Then:
   *
   *   1. the dead letter lands with the original key, value and header bytes,
   *      and the next message on the partition is consumed;
   *   2. the same dead letter is refused by a topic limited like its source —
   *      the equal limits this replaces;
   *   3. a dead letter whose added bytes do not compress either — more than
   *      the source limit plus the header bound — still fits: the GZIP margin
   *      is what admits it. The consumer's own headers are text, which GZIP
   *      shrinks; this one is written directly, as audit-service, to hold the
   *      provisioned limit to the bound's worst case.
   *
   * The limits are the ones `create-topics.sh` provisions from topics.txt,
   * which `brokerTopics()` generates; the broker's verdicts are the assertions.
   */
  it('dead-letters an incompressible record at the source limit with the largest added headers, and consumes the next one on its partition (PR #378 r2 F1)', async () => {
    type Encoded = { size(): number };
    const encodeRecord = jest.requireActual<
      (args: { key: Buffer; value: Buffer; headers?: Record<string, Buffer | string> }) => Encoded
    >('kafkajs/src/protocol/recordBatch/record/v0');
    const { RecordBatch } = jest.requireActual<{
      RecordBatch: (args: { compression: number; records: Encoded[] }) => Promise<Encoded>;
    }>('kafkajs/src/protocol/recordBatch/v0');
    const batchSize = async (
      compression: CompressionTypes,
      message: { key: Buffer; value: Buffer; headers?: Record<string, Buffer | string> },
    ): Promise<number> =>
      (await RecordBatch({ compression, records: [encodeRecord(message)] })).size();

    const sourceTopic = 'rasta.organization.v1';
    const dlqTopic = 'rasta.audit.v1.dlq';
    const limitOf = (name: string): number => {
      const topic = brokerTopics().find((candidate) => candidate.name === name);
      if (!topic) throw new Error(`${name} is not provisioned`);
      return topic.maxMessageBytes;
    };
    const sourceLimit = limitOf(sourceTopic);
    const dlqLimit = limitOf(dlqTopic);
    const partition = 0;
    const longestReason = Object.values(DLQ_REASONS).reduce((a, b) =>
      b.length > a.length ? b : a,
    ) as DlqReason;
    const clientId = `audit-itest-f1-${ulid()}`.padEnd(DLQ_HEADER_VALUE_MAX_BYTES.producer, 'x');

    const refused = envelope({
      eventName: 'ORGANIZATION_PROBE',
      producer: ownerOf(sourceTopic),
      aggregateType: 'Organization',
      aggregateId: id('ORG-R2F1'),
    });
    const value = Buffer.from(JSON.stringify(refused), 'utf8');

    const key = Buffer.from(refused.aggregateId);
    /** A platform header, so the dead letter forwards it. */
    const bulkHeader = EVENT_HEADERS.causationId;

    /** The record, its bulk random, whose uncompressed batch is exactly `size` bytes. */
    async function recordOf(size: number): Promise<{
      key: Buffer;
      value: Buffer;
      headers: Record<string, Buffer>;
    }> {
      let length = size - 1_000;
      for (let tries = 0; ; tries += 1) {
        const headers = { [bulkHeader]: Buffer.alloc(length) };
        const at = await batchSize(CompressionTypes.None, { key, value, headers });
        if (at === size) return { key, value, headers: { [bulkHeader]: randomBytes(length) } };
        if (tries > 20) throw new Error(`no header length makes a ${size}-byte batch`);
        length += size - at;
      }
    }
    const source = await recordOf(sourceLimit);
    const oneOver = await recordOf(sourceLimit + 1);

    const isTooLarge = (error: unknown): boolean => {
      const seen = error as { type?: string; cause?: { type?: string } } | null;
      return seen?.type === 'MESSAGE_TOO_LARGE' || seen?.cause?.type === 'MESSAGE_TOO_LARGE';
    };
    /** Sends one message as `owner`, retrying nothing, and returns what the broker said. */
    async function verdict(
      owner: string,
      topic: string,
      message: { key: Buffer; value: Buffer; headers?: Record<string, Buffer | string> },
      compression: CompressionTypes,
    ): Promise<unknown> {
      const client = new Kafka({
        ...kafkaClientConfig(kafkaConnectionFor(owner, `audit-itest-r2f1-${owner}`)),
        logLevel: 0,
      });
      const producer = client.producer({ retry: { retries: 0 } });
      await producer.connect();
      try {
        const [sent] = await producer.send({
          topic,
          acks: -1,
          compression,
          messages: [{ ...message, partition }],
        });
        return sent;
      } catch (error) {
        return error;
      } finally {
        await producer.disconnect();
      }
    }

    // The consumer: the shared one, as audit-service, refusing this event alone.
    const seen: string[] = [];
    const consumer = new EventConsumer(
      {
        ...kafkaConnectionFor('audit-service', clientId),
        groupId: `audit-service.itest-r2f1-${ulid().slice(-12)}`,
        topics: [sourceTopic],
        fromBeginning: true,
        deadLetterTopic: dlqTopic,
      },
      async (event) => {
        if (event.eventId === refused.eventId) {
          throw new UnprocessableEventError(longestReason, '\u{1F512}'.repeat(300));
        }
        seen.push(event.eventId);
      },
      { log: () => undefined, warn: () => undefined, error: () => undefined },
    );

    const dlq = new Kafka({
      ...kafkaClientConfig(kafkaConnectionFor('itest-observer', 'audit-itest-dlq-r2f1')),
      logLevel: 1,
    });
    const admin = dlq.admin();
    await admin.connect();
    let startAt: ReadonlyMap<number, string>;
    try {
      startAt = new Map(
        (await admin.fetchTopicOffsets(dlqTopic)).map(({ partition: p, offset }) => [p, offset]),
      );
    } finally {
      await admin.disconnect();
    }
    const dlqConsumer = dlq.consumer({
      groupId: `itest-observer.audit-dlq-r2f1-${ulid().slice(-12)}`,
    });
    const letters: { key: Buffer | null; value: Buffer | null; headers: Record<string, Buffer> }[] =
      [];
    const reader = pinToOffsets(dlqConsumer, dlqTopic, startAt);

    try {
      await dlqConsumer.connect();
      await dlqConsumer.subscribe({ topic: dlqTopic, fromBeginning: false });
      await dlqConsumer.run({
        eachMessage: async ({ message }) => {
          letters.push({
            key: message.key,
            value: message.value,
            headers: Object.fromEntries(
              Object.entries(message.headers ?? {}).map(([name, header]) => [
                name,
                Buffer.isBuffer(header) ? header : Buffer.from(String(header ?? '')),
              ]),
            ),
          });
        },
      });
      await reader.joined();
      await consumer.start();

      // The source limit is exactly what topics.txt states: one byte more is refused.
      expect(
        isTooLarge(
          await verdict(ownerOf(sourceTopic), sourceTopic, oneOver, CompressionTypes.None),
        ),
      ).toBe(true);
      const sent = (await verdict(
        ownerOf(sourceTopic),
        sourceTopic,
        source,
        CompressionTypes.None,
      )) as { partition?: number; baseOffset?: string };
      expect(sent.partition).toBe(partition);

      const next = envelope({
        eventName: 'ORGANIZATION_PROBE',
        producer: ownerOf(sourceTopic),
        aggregateType: 'Organization',
        aggregateId: id('ORG-R2F1-NEXT'),
      });
      const following = (await verdict(
        ownerOf(sourceTopic),
        sourceTopic,
        { key: Buffer.from(next.aggregateId), value: Buffer.from(JSON.stringify(next)) },
        CompressionTypes.None,
      )) as { partition?: number; baseOffset?: string };
      expect(following.partition).toBe(partition);
      expect(BigInt(following.baseOffset ?? '0')).toBeGreaterThan(BigInt(sent.baseOffset ?? '0'));

      // 1. In the dead-letter topic, with the original bytes, key and header; the next one consumed.
      const letter = await waitFor(
        'the dead letter of the record at the source limit',
        async () =>
          letters.find(
            (candidate) =>
              candidate.value?.equals(value) &&
              candidate.key?.equals(key) &&
              candidate.headers[bulkHeader]?.equals(source.headers[bulkHeader] ?? Buffer.alloc(0)),
          ),
        DELIVERY_TIMEOUT_MS,
      );
      await waitFor(
        'the next message on the partition',
        async () => (seen.includes(next.eventId) ? true : null),
        DELIVERY_TIMEOUT_MS,
      );
      expect(letter.headers[DLQ_HEADERS.reason]?.toString()).toBe(longestReason);
      expect(letter.headers[DLQ_HEADERS.originalPartition]?.toString()).toBe(String(partition));
      expect(letter.headers['x-producer']?.toString()).toBe(clientId);
      const letterMessage = { key, value, headers: letter.headers };
      const letterBatch = await batchSize(CompressionTypes.GZIP, letterMessage);
      expect(letterBatch).toBeGreaterThan(sourceLimit);
      expect(letterBatch).toBeLessThanOrEqual(dlqLimit);

      // 2. Under the equal limits this replaces, the same dead letter is refused:
      //    a topic limited like the source, sent the same way.
      expect(
        isTooLarge(
          await verdict(ownerOf(sourceTopic), sourceTopic, letterMessage, CompressionTypes.GZIP),
        ),
      ).toBe(true);

      // 3. The bound's worst case: every added header at its cap, in bytes that
      //    do not compress. Larger than the source limit plus the header bound,
      //    so only the GZIP margin admits it.
      const added = deadLetterHeaders(undefined, {
        reason: longestReason,
        originalTopic: 't'.repeat(DLQ_HEADER_VALUE_MAX_BYTES.originalTopic),
        originalPartition: 2_147_483_647,
        originalOffset: '9223372036854775807',
        attempts: Number.MAX_SAFE_INTEGER,
        detail: '\u{1F512}'.repeat(1000),
        producer: 'p'.repeat(1000),
        failedAt: new Date(8.64e15),
      });
      const worst = {
        key,
        value,
        headers: {
          [bulkHeader]: randomBytes(source.headers[bulkHeader]?.length ?? 0),
          ...Object.fromEntries(
            Object.entries(added).map(([name, text]) => [
              name,
              randomBytes(Buffer.byteLength(String(text))),
            ]),
          ),
        },
      };
      const worstBatch = await batchSize(CompressionTypes.GZIP, worst);
      expect(worstBatch).toBeGreaterThan(sourceLimit + DLQ_ADDED_HEADERS_MAX_BYTES);
      expect(worstBatch).toBeLessThanOrEqual(dlqLimit);
      const admitted = (await verdict('audit-service', dlqTopic, worst, CompressionTypes.GZIP)) as {
        baseOffset?: string;
      };
      expect(isTooLarge(admitted)).toBe(false);
      expect(admitted.baseOffset).toBeDefined();
    } finally {
      reader.stop();
      await dlqConsumer.disconnect();
      await consumer.stop();
    }
  }, 300_000);

  /**
   * D-039: what `ops-replay` republishes on `<topic>.retry` is consumed like the
   * original. Only `ops-replay` may write a `.retry` topic (RUN-006), and its
   * password is deliberately not in the shared `.env` nor in the `tests` scope
   * (`bootstrap.env` locally). Without it these tests are skipped, and say so;
   * CI's "Retry replay, published as ops-replay" step sets RETRY_REPLAY_REQUIRED
   * and takes the `replay` scope, and there a missing credential fails them.
   * Their titles carry `retry-replay`, which is how that step selects them.
   */
  const replayPassword = process.env.KAFKA_SASL_PASSWORD_OPS_REPLAY;
  const replayRequired = process.env.RETRY_REPLAY_REQUIRED === 'true';
  const itWithReplay = replayPassword || replayRequired ? it : it.skip;
  if (!replayPassword && !replayRequired) {
    console.warn('[audit] KAFKA_SASL_PASSWORD_OPS_REPLAY is not set — skipping the .retry tests');
  }

  async function publishRetry(topic: string, body: unknown, key: string): Promise<void> {
    if (!replayPassword) {
      throw new Error('KAFKA_SASL_PASSWORD_OPS_REPLAY is required here and is not set');
    }
    const client = new Kafka({
      ...kafkaClientConfig(kafkaConnectionFor('ops-replay', 'audit-itest-ops-replay')),
      logLevel: 1,
    });
    const producer = client.producer({ idempotent: true, maxInFlightRequests: 1 });
    await producer.connect();
    try {
      await producer.send({
        topic: `${topic}.retry`,
        messages: [{ key, value: JSON.stringify(body) }],
      });
    } finally {
      await producer.disconnect();
    }
  }

  itWithReplay(
    '[retry-replay] applies a record replayed on .retry exactly once, and a second replay or an already-processed eventId is a duplicate',
    async () => {
      const replayed = envelope({ producer: ownerOf('rasta.fleet.v1') });
      await publishRetry('rasta.fleet.v1', replayed, replayed.aggregateId);
      const row = await waitFor('the replayed row', rowFor(replayed.eventId), DELIVERY_TIMEOUT_MS);
      // A replay is the same event as the original: recorded under its topic.
      expect(row.sourceTopic).toBe('rasta.fleet.v1');

      // The same record replayed again, and the original published afterwards.
      await publishRetry('rasta.fleet.v1', replayed, replayed.aggregateId);
      await publish('rasta.fleet.v1', replayed);

      // An event processed first on the original topic, then replayed.
      const original = envelope({ producer: ownerOf('rasta.maintenance.v1') });
      await publish('rasta.maintenance.v1', original);
      await waitFor('the original row', rowFor(original.eventId), DELIVERY_TIMEOUT_MS);
      await publishRetry('rasta.maintenance.v1', original, original.aggregateId);

      // Settle, then count: a count taken at once could pass because the
      // duplicates had not arrived yet.
      await new Promise((resolve) => setTimeout(resolve, 5000));
      for (const source of [replayed, original]) {
        expect(
          await prisma.client.auditEvent.count({ where: { sourceEventId: source.eventId } }),
        ).toBe(1);
        expect(
          await prisma.client.processedEvent.count({ where: { eventId: source.eventId } }),
        ).toBe(1);
      }
    },
    300_000,
  );

  itWithReplay(
    '[retry-replay] dead-letters a forged producer on .retry as PRODUCER_NOT_ALLOWED, keeping the message key',
    async () => {
      const dlqTopic = 'rasta.audit.v1.dlq';
      const dlq = new Kafka({
        ...kafkaClientConfig(kafkaConnectionFor('itest-observer', 'audit-itest-retry-dlq-reader')),
        logLevel: 1,
      });
      const dlqConsumer = dlq.consumer({
        groupId: `itest-observer.audit-retry-dlq-${ulid().slice(-12)}`,
      });
      const seen: { key?: string; reason?: string; originalTopic?: string; body: string }[] = [];

      const admin = dlq.admin();
      await admin.connect();
      let startAt: ReadonlyMap<number, string>;
      try {
        startAt = new Map(
          (await admin.fetchTopicOffsets(dlqTopic)).map(({ partition, offset }) => [
            partition,
            offset,
          ]),
        );
      } finally {
        await admin.disconnect();
      }
      const reader = pinToOffsets(dlqConsumer, dlqTopic, startAt);

      try {
        await dlqConsumer.connect();
        await dlqConsumer.subscribe({ topic: dlqTopic, fromBeginning: false });
        await dlqConsumer.run({
          eachMessage: async ({ message }) => {
            seen.push({
              key: message.key?.toString('utf8'),
              reason: message.headers?.[DLQ_HEADERS.reason]?.toString(),
              originalTopic: message.headers?.[DLQ_HEADERS.originalTopic]?.toString(),
              body: message.value?.toString('utf8') ?? '',
            });
          },
        });
        await reader.joined();

        const forged = envelope({
          producer: ownerOf('rasta.asset.v1'),
          aggregateType: 'Document',
          payload: { probe: `FORGED-RETRY-${RUN_TAG}` },
        });
        const key = `KEY-${RUN_TAG}-${forged.eventId}`;
        await publishRetry('rasta.document.v1', forged, key);

        const dead = await waitFor(
          'the forged .retry record on the dlq',
          async () => seen.find((message) => message.body.includes(forged.eventId)),
          DELIVERY_TIMEOUT_MS,
        );
        expect(dead.reason).toBe('PRODUCER_NOT_ALLOWED');
        expect(dead.originalTopic).toBe('rasta.document.v1.retry');
        expect(dead.key).toBe(key);
        expect(
          await prisma.client.auditEvent.count({ where: { sourceEventId: forged.eventId } }),
        ).toBe(0);
      } finally {
        reader.stop();
        await dlqConsumer.disconnect();
      }
    },
    300_000,
  );

  it('records a real payment-reconciliation approval with its evidence, and dead-letters a malformed one with neither row (D-046)', async () => {
    const economic = ownerOf('rasta.economic.v1');
    const org = id('ORG');
    const intent = id('PI');
    const resolvedPayload = {
      paymentIntentId: intent,
      organizationId: org,
      walletId: 'wal_1',
      kind: 'REFUND',
      marker: 'REFUND_UNKNOWN',
      providerRefund: null,
      resolution: 'REFUNDED',
      resolvedBy: 'usr_approver',
      attempts: 2,
      amountMinor: '120000',
      currency: 'IRR',
      provider: 'mock',
      simulated: true,
      resolvedAt: '2026-12-01T09:00:00.000Z',
      resolutionId: 'res_1',
      proposedBy: 'usr_proposer',
      approvedBy: 'usr_approver',
      evidenceReference: 'TICKET-42',
      fourEyes: true,
    };
    const reconciliationEnvelope = (payload: Record<string, unknown>) =>
      envelope({
        eventName: 'PAYMENT_RECONCILIATION_RESOLVED',
        producer: economic,
        aggregateType: 'PaymentIntent',
        aggregateId: intent,
        tenantId: org,
        payload,
      });

    const dlqTopic = 'rasta.audit.v1.dlq';
    const dlq = new Kafka({
      ...kafkaClientConfig(kafkaConnectionFor('itest-observer', 'audit-itest-dlq-recon')),
      logLevel: 1,
    });
    const dlqConsumer = dlq.consumer({
      groupId: `itest-observer.audit-dlq-recon-${ulid().slice(-12)}`,
    });
    const dlqMessages: { reason?: string; error?: string; body: string }[] = [];
    const admin = dlq.admin();
    await admin.connect();
    let startAt: ReadonlyMap<number, string>;
    try {
      startAt = new Map(
        (await admin.fetchTopicOffsets(dlqTopic)).map(({ partition, offset }) => [
          partition,
          offset,
        ]),
      );
    } finally {
      await admin.disconnect();
    }
    const reader = pinToOffsets(dlqConsumer, dlqTopic, startAt);

    try {
      await dlqConsumer.connect();
      await dlqConsumer.subscribe({ topic: dlqTopic, fromBeginning: false });
      await dlqConsumer.run({
        eachMessage: async ({ message }) => {
          dlqMessages.push({
            reason: message.headers?.[DLQ_HEADERS.reason]?.toString(),
            error: message.headers?.[DLQ_HEADERS.error]?.toString(),
            body: message.value?.toString('utf8') ?? '',
          });
        },
      });
      await reader.joined();

      // A malformed approval first: prose where the evidence reference goes.
      const secret = `SECRET evidence prose ${RUN_TAG}`;
      const malformed = reconciliationEnvelope({ ...resolvedPayload, evidenceReference: secret });
      await publish('rasta.economic.v1', malformed);

      // Then a well-formed one, which must still land: one refusal does not
      // stop the partition.
      const good = reconciliationEnvelope({ ...resolvedPayload, reason: `SMUGGLED-${RUN_TAG}` });
      await publish('rasta.economic.v1', good);

      const dead = await waitFor(
        'the malformed reconciliation event on the dlq',
        async () => dlqMessages.find((message) => message.body.includes(malformed.eventId)),
        DELIVERY_TIMEOUT_MS,
      );
      // Refused by the handler at once, not after the retries ran out.
      expect(dead.reason).toBe('VALIDATION_FAILED');
      expect(dead.error).toContain('evidenceReference');
      expect(dead.error).not.toContain(secret);

      const row = await waitFor('the approval row', rowFor(good.eventId), DELIVERY_TIMEOUT_MS);
      const [evidence] = await prisma.client.$queryRawUnsafe<Record<string, unknown>[]>(
        'SELECT * FROM payment_reconciliation_evidence WHERE source_event_id = $1',
        good.eventId,
      );
      expect(evidence).toMatchObject({
        audit_event_id: row.id,
        organization_id: org,
        payment_intent_id: intent,
        projection_version: 1,
        proposed_by: 'usr_proposer',
        approved_by: 'usr_approver',
        evidence_reference: 'TICKET-42',
        four_eyes: true,
      });
      expect(JSON.stringify(evidence)).not.toContain('SMUGGLED');

      // Neither row, and no marker, for the refused one.
      expect(
        await prisma.client.auditEvent.count({ where: { sourceEventId: malformed.eventId } }),
      ).toBe(0);
      expect(
        await prisma.client.processedEvent.count({ where: { eventId: malformed.eventId } }),
      ).toBe(0);
      expect(
        await prisma.client.paymentReconciliationEvidence.count({
          where: { sourceEventId: malformed.eventId },
        }),
      ).toBe(0);
    } finally {
      reader.stop();
      await dlqConsumer.disconnect();
    }
  }, 300_000);

  it('never marks an event processed when the write fails', async () => {
    // The invariant that matters most: an event marked processed without its
    // row is evidence lost with no trace it was lost. Forced by handing the
    // consumer a repository whose write always fails.
    const failing = {
      ingest: async (): Promise<never> => {
        throw new Error('database unavailable (injected)');
      },
    } as unknown as AuditRepository;

    const source = envelope();
    const consumer = new DomainProjectorConsumer(
      () => ({}) as EventConsumer,
      failing,
      silentLogger,
    );

    await expect(
      consumer.handle(source, Object.freeze({ topic: 'rasta.identity.v1', partition: 0 })),
    ).rejects.toThrow(/injected/);

    // Nothing recorded, in either table. The shared consumer's retry and DLQ
    // policy then applies, which is what leaves the event replayable.
    expect(
      await prisma.client.processedEvent.count({
        where: { eventId: source.eventId, consumerName: DOMAIN_PROJECTOR_CONSUMER },
      }),
    ).toBe(0);
    expect(await prisma.client.auditEvent.count({ where: { sourceEventId: source.eventId } })).toBe(
      0,
    );
  }, 60_000);
});

/**
 * Path B over a real broker and a real database (AUD-004 Phase B).
 *
 * The trail topic and the dead-letter topic are the real ones. The consumer
 * group is unique per run, for the isolation reason at the top of this file;
 * that the deployed group is exactly `audit-service.trail` is pinned by the
 * composition-root spec, and the idempotency key this suite asserts is the
 * constant, not the run's group.
 *
 * Fixtures are published straight onto the topic rather than through
 * identity-service, the producer that exists today — which is also the only
 * honest way to prove what this consumer does with a message a producer gets
 * wrong, since the real producer validates before it publishes.
 */
describeWithKafka('audit-trail consumer over Kafka', () => {
  let prisma: PrismaService;
  let migrator: PrismaService;
  let repository: AuditRepository;
  let trail: AuditTrailConsumer;
  let producer: Producer;

  const groupId = `audit-service.itest-trail-${ulid().slice(-12)}`;
  const silentLogger = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
    fatal: () => undefined,
    trace: () => undefined,
    child: () => silentLogger,
  } as unknown as ConstructorParameters<typeof AuditTrailConsumer>[2];

  interface TrailMessageOptions {
    tenant?: string;
    payload?: Record<string, unknown>;
    envelope?: Record<string, unknown>;
  }

  function trailMessage(options: TrailMessageOptions = {}): EventEnvelope {
    const tenant = options.tenant ?? id('ORG');
    return {
      eventId: id('EVT'),
      eventName: AUDIT_EVENT_RECORDED,
      eventVersion: AUDIT_EVENT_RECORDED_VERSION,
      occurredAt: '2026-12-01T09:00:00.000Z',
      producer: 'identity-service',
      producerVersion: '1.0.0',
      aggregateType: 'AuditEvent',
      aggregateId: id('RES'),
      tenantId: tenant,
      correlationId: id('COR'),
      payload: {
        actor: { type: 'USER', id: id('USR'), roles: ['UNION_ADMIN'] },
        organizationId: tenant,
        action: 'audit.access.refuse',
        resourceType: 'AuditEvent',
        resourceId: id('RES'),
        outcome: 'REFUSED',
        errorCode: ERROR_CODES.TENANT_MISMATCH,
        occurrenceCount: 1,
        source: { ip: '10.0.0.7', userAgent: 'audit-itest' },
        ...options.payload,
      },
      ...options.envelope,
    } as EventEnvelope;
  }

  async function publish(body: unknown): Promise<void> {
    await producer.send({
      topic: AUDIT_TRAIL_TOPIC,
      messages: [{ key: ulid(), value: JSON.stringify(body) }],
    });
  }

  const rowFor = (sourceEventId: string) => () =>
    prisma.client.auditEvent.findFirst({
      where: { sourceEventId, sourceTopic: AUDIT_TRAIL_TOPIC },
    });

  beforeAll(async () => {
    prisma = newPrisma();
    migrator = newMigratorPrisma();
    await prisma.onModuleInit();
    await migrator.onModuleInit();
    repository = new AuditRepository(prisma);

    // As identity-service, the trail topic's only declared producer (RUN-006).
    const kafka = new Kafka({
      ...kafkaClientConfig(kafkaConnectionFor('identity-service', 'audit-itest-trail-producer')),
      logLevel: 1,
    });
    producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
    await producer.connect();

    trail = new AuditTrailConsumer(
      (handler) =>
        new EventConsumer(
          {
            ...kafkaConnectionFor('audit-service', 'audit-itest-trail'),
            groupId,
            topics: [AUDIT_TRAIL_TOPIC],
            fromBeginning: true,
            deadLetterTopic: AUDIT_DEAD_LETTER_TOPIC,
            // The production retry count, with a shorter pause between
            // attempts. A refused trail message is refused identically on
            // every attempt, and replaying earlier runs' refused fixtures at
            // the default backoff would spend this suite's budget waiting.
            retryBackoffMs: 50,
          },
          handler,
          { log: () => undefined, warn: () => undefined, error: () => undefined },
        ),
      repository,
      silentLogger,
    );
    await trail.start();

    // Drain once, as the projector suite does: a sentinel published now is
    // reached only after everything the trail topic already holds.
    const sentinel = trailMessage();
    await publish(sentinel);
    await waitFor('the trail consumer to catch up', rowFor(sentinel.eventId), 600_000, 1000);
  }, 660_000);

  afterAll(async () => {
    await trail?.onModuleDestroy();
    await producer?.disconnect();
    await cleanupRun(migrator);
    await prisma.onModuleDestroy();
    await migrator.onModuleDestroy();
  }, 120_000);

  it('records a real AUDIT_EVENT_RECORDED envelope from the trail topic as a path-B row', async () => {
    const source = trailMessage({
      payload: { actor: { type: 'USER', id: id('USR'), roles: ['UNION_ADMIN', 'FLEET_MANAGER'] } },
    });
    await publish(source);

    const row = await waitFor('the trail row', rowFor(source.eventId), DELIVERY_TIMEOUT_MS);

    expect(row.sourceTopic).toBe(AUDIT_TRAIL_TOPIC);
    expect(row.sourceEventName).toBe(AUDIT_EVENT_RECORDED);
    expect(row.organizationId).toBe(source.tenantId);
    expect(row.actorRoles).toEqual(['UNION_ADMIN', 'FLEET_MANAGER']);
    expect(row.outcome).toBe('REFUSED');
    expect(row.errorCode).toBe('TENANT_MISMATCH');
    expect(row.sourceIp).toBe('10.0.0.7');
    expect(row.sourceUserAgent).toBe('audit-itest');
    expect(row.recordHash).not.toBeNull();

    expect(
      await prisma.client.processedEvent.count({
        where: { eventId: source.eventId, consumerName: AUDIT_TRAIL_CONSUMER },
      }),
    ).toBe(1);
  }, 180_000);

  it('dead-letters malformed and tenant-mismatched trail messages, records neither, and keeps consuming', async () => {
    const dlq = new Kafka({
      ...kafkaClientConfig(kafkaConnectionFor('itest-observer', 'audit-itest-trail-dlq-reader')),
      logLevel: 1,
    });
    const dlqConsumer = dlq.consumer({
      groupId: `itest-observer.audit-trail-dlq-${ulid().slice(-12)}`,
    });
    const dlqMessages: {
      reason?: string;
      originalTopic?: string;
      error?: string;
      body: string;
    }[] = [];

    const admin = dlq.admin();
    await admin.connect();
    let startAt: ReadonlyMap<number, string>;
    try {
      startAt = new Map(
        (await admin.fetchTopicOffsets(AUDIT_DEAD_LETTER_TOPIC)).map(({ partition, offset }) => [
          partition,
          offset,
        ]),
      );
    } finally {
      await admin.disconnect();
    }

    const reader = pinToOffsets(dlqConsumer, AUDIT_DEAD_LETTER_TOPIC, startAt);

    try {
      await dlqConsumer.connect();
      await dlqConsumer.subscribe({ topic: AUDIT_DEAD_LETTER_TOPIC, fromBeginning: false });
      await dlqConsumer.run({
        eachMessage: async ({ message }) => {
          dlqMessages.push({
            reason: message.headers?.[DLQ_HEADERS.reason]?.toString(),
            originalTopic: message.headers?.[DLQ_HEADERS.originalTopic]?.toString(),
            error: message.headers?.[DLQ_HEADERS.error]?.toString(),
            body: message.value?.toString('utf8') ?? '',
          });
        },
      });
      await reader.joined();

      // Run-unique and lower-case, so none of them can satisfy — or be
      // satisfied by — the projector suite's upper-case `SECRET-` probe.
      const secret = (label: string): string => `trail-secret-${label}-${RUN_TAG}`;

      // 1. Not an envelope at all: the shared consumer refuses it before the
      //    handler runs.
      const unparseable = {
        eventId: id('EVT'),
        eventName: 'not a valid name',
        occurredAt: '2026-12-01T09:00:00.000Z',
        producer: 'identity-service',
        aggregateType: 'AuditEvent',
        aggregateId: id('RES'),
        payload: { reason: secret('envelope') },
      };
      // 2. A real envelope carrying a payload outside the v1 contract.
      const malformed = trailMessage({
        payload: { outcome: 'MAYBE', reason: secret('payload') },
      });
      // 3. A valid payload for a tenant the envelope does not name.
      const mismatched = trailMessage({
        payload: { organizationId: id('ORG'), reason: secret('tenant') },
      });
      // 4. A valid path-B writer cannot claim the reserved economic action.
      const evidence = compensationEvent();
      const identity = { type: 'SERVICE', id: 'identity-service' };
      const reserved = {
        ...evidence,
        producer: identity.id,
        eventName: AUDIT_EVENT_RECORDED,
        actor: identity,
        payload: { ...evidence.payload, actor: { ...evidence.payload.actor, ...identity } },
      };

      await publish(unparseable);
      await publish(malformed);
      await publish(mismatched);
      await publish(reserved);

      const deadFor = (label: string) =>
        waitFor(
          `the ${label} trail message on the dlq`,
          async () => dlqMessages.find((message) => message.body.includes(secret(label))),
          DELIVERY_TIMEOUT_MS,
        );

      const deadEnvelope = await deadFor('envelope');
      expect(deadEnvelope.reason).toBe('VALIDATION_FAILED');
      expect(deadEnvelope.originalTopic).toBe(AUDIT_TRAIL_TOPIC);
      expect(deadEnvelope.error).not.toContain(secret('envelope'));

      const deadPayload = await deadFor('payload');
      expect(deadPayload.reason).toBe('MAX_RETRIES_EXCEEDED');
      expect(deadPayload.originalTopic).toBe(AUDIT_TRAIL_TOPIC);
      expect(deadPayload.error).toContain('AuditTrailRejectedError');
      expect(deadPayload.error).toContain('trail_invalid_payload');
      expect(deadPayload.error).not.toContain(secret('payload'));
      expect(deadPayload.error).not.toContain('MAYBE');

      const deadTenant = await deadFor('tenant');
      expect(deadTenant.reason).toBe('MAX_RETRIES_EXCEEDED');
      expect(deadTenant.error).toContain('trail_tenant_mismatch');
      expect(deadTenant.error).not.toContain(secret('tenant'));
      expect(deadTenant.error).not.toContain(mismatched.tenantId as string);

      const deadReserved = await waitFor(
        'the unauthorized compensation claim on the dlq',
        async () => dlqMessages.find((message) => message.body.includes(reserved.eventId)),
        DELIVERY_TIMEOUT_MS,
      );
      expect(deadReserved.reason).toBe(DLQ_REASONS.MAX_RETRIES_EXCEEDED);
      expect(deadReserved.originalTopic).toBe(AUDIT_TRAIL_TOPIC);
      expect(deadReserved.error).toContain('reserved economic audit subject');
      expect(
        await prisma.client.auditEvent.count({
          where: { organizationId: reserved.tenantId, sourceEventId: reserved.eventId },
        }),
      ).toBe(0);
      expect(
        await prisma.client.processedEvent.count({ where: { eventId: reserved.eventId } }),
      ).toBe(0);

      // None of the refused messages left evidence or a marker behind.
      for (const refused of [malformed, mismatched]) {
        expect(
          await prisma.client.auditEvent.count({ where: { sourceEventId: refused.eventId } }),
        ).toBe(0);
        expect(
          await prisma.client.processedEvent.count({ where: { eventId: refused.eventId } }),
        ).toBe(0);
      }

      // And the partition kept moving: a valid message afterwards still lands.
      const good = trailMessage();
      await publish(good);
      const row = await waitFor(
        'the following valid trail row',
        rowFor(good.eventId),
        DELIVERY_TIMEOUT_MS,
      );
      expect(row.sourceTopic).toBe(AUDIT_TRAIL_TOPIC);
    } finally {
      reader.stop();
      await dlqConsumer.disconnect();
    }
  }, 300_000);

  it('records a correction as one linked row after duplicate delivery, and leaves the original untouched (AUD-003 correction)', async () => {
    const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    const flatten = (row: unknown): string =>
      JSON.stringify(row, (_key, value: unknown) =>
        typeof value === 'bigint'
          ? value.toString()
          : value instanceof Uint8Array
            ? Buffer.from(value).toString('hex')
            : value,
      );

    const source = trailMessage();
    await publish(source);
    const target = await waitFor(
      'the original trail row',
      rowFor(source.eventId),
      DELIVERY_TIMEOUT_MS,
    );
    const before = flatten(target);

    // Exactly the envelope identity-service's correction command produces.
    const correction = {
      eventId: id('EVT'),
      eventName: AUDIT_EVENT_RECORDED,
      eventVersion: AUDIT_EVENT_RECORDED_VERSION,
      occurredAt: '2026-12-01T09:30:00.000Z',
      producer: 'identity-service',
      producerVersion: '0.1.0',
      aggregateType: 'AuditEvent',
      aggregateId: target.id,
      tenantId: source.tenantId,
      correlationId: id('COR'),
      actor: { type: 'USER', id: id('USRADMIN') },
      streamKey: target.id,
      streamSeq: 1,
      payload: {
        actor: { type: 'USER', id: id('USRADMIN'), roles: ['SYSTEM_ADMIN'] },
        organizationId: source.tenantId,
        action: 'audit.correction',
        resourceType: 'AuditEvent',
        resourceId: target.id,
        outcome: 'SUCCESS',
        reason: 'Recorded against the wrong resource (INC-5120)',
        changes: [
          { field: 'outcome', from: 'REFUSED', to: 'SUCCESS' },
          { field: 'credentials.password', from: { redacted: true }, to: { redacted: true } },
        ],
        occurrenceCount: 1,
        correctionOf: target.id,
      },
    };

    // Delivered twice, keyed by the target exactly as identity's relay keys it.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await producer.send({
        topic: AUDIT_TRAIL_TOPIC,
        messages: [{ key: target.id, value: JSON.stringify(correction) }],
      });
    }

    const row = await waitFor(
      'the correction row',
      rowFor(correction.eventId),
      DELIVERY_TIMEOUT_MS,
    );
    await pause(3_000);

    // eventId idempotency: one row and one processed marker, however many copies.
    expect(
      await prisma.client.auditEvent.count({
        where: { sourceEventId: correction.eventId, sourceTopic: AUDIT_TRAIL_TOPIC },
      }),
    ).toBe(1);
    expect(
      await prisma.client.processedEvent.count({
        where: { eventId: correction.eventId, consumerName: AUDIT_TRAIL_CONSUMER },
      }),
    ).toBe(1);

    expect(row).toMatchObject({
      correctionOf: target.id,
      organizationId: source.tenantId,
      action: 'audit.correction',
      resourceType: 'AuditEvent',
      resourceId: target.id,
      outcome: 'SUCCESS',
      errorCode: null,
      actorType: 'USER',
      actorRoles: ['SYSTEM_ADMIN'],
      correlationId: correction.correlationId,
      sourceTopic: AUDIT_TRAIL_TOPIC,
    });
    expect(row.changes).toEqual(correction.payload.changes);

    // Both link directions resolve under the tenant's own scope.
    const links = await repository.findCorrectionIds(
      { kind: 'ORGANIZATION', organizationId: source.tenantId as string },
      [target],
    );
    expect(links.get(target.id)).toEqual([row.id]);

    // Append-only: the original is exactly what it was.
    const after = await rowFor(source.eventId)();
    expect(flatten(after)).toBe(before);
  });
});

/**
 * The replay record end to end: a `REPLAY_EXECUTED` published on
 * `rasta.ops.replay.v1` with ops-replay's own credential — the topic's only
 * producer (RUN-006) — becomes one audit row under the replayed event's tenant.
 *
 * ops-replay's password is not in the shared `.env` nor in the `tests` scope,
 * so, like the `.retry` tests above, these run in CI's "Retry replay, published
 * as ops-replay" step (the `[retry-replay]` tag selects them) and are skipped,
 * saying so, without the credential — or fail, where RETRY_REPLAY_REQUIRED says
 * the credential must be there.
 */
const opsReplayPassword = process.env.KAFKA_SASL_PASSWORD_OPS_REPLAY;
const opsReplayRequired = process.env.RETRY_REPLAY_REQUIRED === 'true';
const describeWithOpsReplay =
  brokerList && (opsReplayPassword || opsReplayRequired) ? describe : describe.skip;
if (brokerList && !opsReplayPassword && !opsReplayRequired) {
  console.warn(
    '[audit] KAFKA_SASL_PASSWORD_OPS_REPLAY is not set — skipping the replay-record tests',
  );
}

describeWithOpsReplay('replay-record consumer over Kafka, published as ops-replay', () => {
  let prisma: PrismaService;
  let migrator: PrismaService;
  let consumer: OpsReplayConsumer;
  let producer: Producer;
  const groupId = `audit-service.itest-ops-replay-${ulid().slice(-12)}`;
  const silentLogger = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  } as unknown as ConstructorParameters<typeof OpsReplayConsumer>[2];

  let minute = 0;
  function replayRecord(tenant: string | null): EventEnvelope {
    const reportId = `rpl-${randomUUID()}`;
    const replayed = id('EVT');
    return {
      eventId: id('RPL'),
      eventName: REPLAY_EXECUTED,
      eventVersion: 1,
      // In this run's own month, never now: a platform record joins the
      // platform chain of its month, and `cleanupRun` rightly refuses to cut
      // a chain other suites' platform rows are in (ADR-053 § 6).
      occurredAt: instantIn(runMonth(20), (minute += 1)).toISOString(),
      producer: 'ops-replay',
      producerVersion: '1.0.0',
      aggregateType: 'ReplayRun',
      aggregateId: reportId,
      ...(tenant === null ? {} : { tenantId: tenant }),
      correlationId: reportId,
      causationId: replayed,
      actor: { type: 'USER', id: 'ops.itest' },
      payload: {
        reportId,
        operator: 'ops.itest',
        replayedEvent: {
          eventId: replayed,
          eventName: 'USAGE_RECORDED',
          ...(tenant === null ? {} : { tenantId: tenant }),
        },
        dlq: { topic: 'rasta.maintenance.v1.dlq', partition: 0, offset: '7' },
        target: { topic: 'rasta.fleet.v1.retry', partition: 2, offset: '19' },
        stale: false,
      },
    } as EventEnvelope;
  }

  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  async function publish(body: EventEnvelope): Promise<void> {
    await producer.send({
      topic: OPS_REPLAY_TOPIC,
      acks: -1,
      messages: [{ key: body.correlationId, value: JSON.stringify(body) }],
    });
  }

  const rowFor = (sourceEventId: string) => () =>
    prisma.client.auditEvent.findFirst({ where: { sourceEventId, sourceTopic: OPS_REPLAY_TOPIC } });

  beforeAll(async () => {
    if (!opsReplayPassword) {
      throw new Error('KAFKA_SASL_PASSWORD_OPS_REPLAY is required here and is not set');
    }
    prisma = newPrisma();
    migrator = newMigratorPrisma();
    await prisma.onModuleInit();
    await migrator.onModuleInit();

    const kafka = new Kafka({
      ...kafkaClientConfig(kafkaConnectionFor('ops-replay', 'audit-itest-ops-replay-record')),
      logLevel: 1,
    });
    producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
    await producer.connect();

    consumer = new OpsReplayConsumer(
      (handler) =>
        new EventConsumer(
          {
            ...kafkaConnectionFor('audit-service', 'audit-itest-ops-replay'),
            groupId,
            topics: [OPS_REPLAY_TOPIC],
            // Only this run's records: a fresh group joins at the end, and a
            // warm-up record published until one lands proves it has joined.
            fromBeginning: false,
            deadLetterTopic: AUDIT_DEAD_LETTER_TOPIC,
            retryBackoffMs: 50,
          },
          handler,
          { log: () => undefined, warn: () => undefined, error: () => undefined },
        ),
      new AuditRepository(prisma),
      silentLogger,
    );
    await consumer.start();

    await waitFor(
      'the replay-record consumer to join and record a warm-up record',
      async () => {
        const warmUp = replayRecord(id('ORG'));
        await publish(warmUp);
        await pause(1_000);
        return rowFor(warmUp.eventId)();
      },
      GROUP_JOIN_TIMEOUT_MS * 2,
      500,
    );
  }, 180_000);

  afterAll(async () => {
    await consumer?.onModuleDestroy();
    await producer?.disconnect();
    await cleanupRun(migrator);
    await prisma?.onModuleDestroy();
    await migrator?.onModuleDestroy();
  }, 120_000);

  it('[retry-replay] records a REPLAY_EXECUTED published as ops-replay, under the replayed event’s tenant', async () => {
    const tenant = id('ORG');
    const source = replayRecord(tenant);
    await publish(source);

    const row = await waitFor('the replay row', rowFor(source.eventId), DELIVERY_TIMEOUT_MS);
    const payload = source.payload as { reportId: string; replayedEvent: { eventId: string } };
    expect(row).toMatchObject({
      actorType: 'USER',
      actorId: 'ops.itest',
      organizationId: tenant,
      action: REPLAY_EXECUTED,
      resourceType: 'Event',
      resourceId: payload.replayedEvent.eventId,
      sourceService: 'ops-replay',
      sourceTopic: OPS_REPLAY_TOPIC,
      correlationId: payload.reportId,
    });
    expect(
      await prisma.client.processedEvent.count({
        where: { eventId: source.eventId, consumerName: OPS_REPLAY_CONSUMER },
      }),
    ).toBe(1);
  }, 180_000);

  it('[retry-replay] records the replay of an event with no tenant as a platform record', async () => {
    const source = replayRecord(null);
    await publish(source);

    const row = await waitFor(
      'the platform replay row',
      rowFor(source.eventId),
      DELIVERY_TIMEOUT_MS,
    );
    expect(row.organizationId).toBeNull();
  }, 180_000);
});
