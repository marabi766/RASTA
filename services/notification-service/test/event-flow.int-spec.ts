import { Kafka, type Producer } from 'kafkajs';
import { ulid } from 'ulid';
import { parseProvinceProfile } from '@rasta/config';
import {
  runUnscoped,
  EventConsumer,
  kafkaClientConfig,
  kafkaConnectionFor,
} from '@rasta/nest-common';
import { DLQ_HEADERS, producersOf, type EventEnvelope } from '@rasta/contracts';
import { refundEvents } from './refund-events';
import { DispatcherConsumer } from '../src/intake/dispatcher.consumer';
import { rulesForProfile, SOURCE_TOPICS, subscribedTopics } from '../src/rules/rules';
import {
  cleanup,
  brokers,
  DEDUPE_RETENTION_DAYS,
  insuranceExpiring,
  INSURANCE_TOPIC,
  inspectionExpiring,
  newOrganizationId,
  newUserId,
  rowsFor,
  silentLogger,
  waitFor,
  wire,
  type Wiring,
} from './helpers';

/**
 * The pipeline over a real broker and a real database.
 *
 * Publish → the shared `EventConsumer` → `DispatcherConsumer.handle` →
 * intent → worker → in-app row. Nothing between the producer and the table is
 * substituted except identity-service, behind the port.
 *
 * ## Isolation
 *
 * The consumer group is unique per run and starts at the topic's tail
 * (`fromBeginning: false`, the production setting), so a developer's stack
 * or a concurrent shard never steals partitions from this suite. Every
 * assertion selects by this run's organization ids, never by a global count.
 *
 * ## The tail race, and how it is closed
 *
 * `fromBeginning: false` resolves to "the end of the topic at the instant the
 * group first fetches", so a message published before that instant is never
 * delivered — and on a broker that drops a connection during the join, the
 * instant moves. So `beforeAll` publishes sentinels, one every ten seconds,
 * until one of them comes back as an intent: only then is the pipe known to be
 * flowing from the tail, and every later publish lands after it.
 */
const brokerList = brokers();
const describeWithKafka = brokerList ? describe : describe.skip;

const GROUP_JOIN_TIMEOUT_MS = 60_000;
const DELIVERY_TIMEOUT_MS = 90_000;

if (!brokerList) {
  console.warn('[notification] KAFKA_BROKERS is not set — skipping the event-flow tests');
}

describeWithKafka('event flow over Kafka', () => {
  let w: Wiring;
  let dispatcher: DispatcherConsumer;
  // RUN-006: publish each active topic as its owner.
  const producers = new Map<string, Producer>();
  let kafka: Kafka;
  const organizations: string[] = [];
  const groupId = `notification-service.itest-${ulid().slice(-12)}`;
  const dlqTopic = 'rasta.notification.v1.dlq';

  function organization(): string {
    const id = newOrganizationId();
    organizations.push(id);
    return id;
  }

  async function publish(topic: string, envelope: EventEnvelope): Promise<void> {
    const producer = producers.get(topic);
    if (!producer) throw new Error(`no producer for ${topic} in this suite`);
    await producer.send({
      topic,
      messages: [{ key: envelope.aggregateId, value: JSON.stringify(envelope) }],
    });
  }

  function intentFor(sourceEventId: string) {
    return () =>
      rowsFor(w.prisma, organizations[organizations.length - 1]!).then(
        (rows) => rows.intents.find((intent) => intent.sourceEventId === sourceEventId) ?? null,
      );
  }

  beforeAll(async () => {
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['insurance', 'parts'] }),
    );
    w = wire(silentLogger, {}, rules);
    await w.prisma.onModuleInit();

    const topics = subscribedTopics(rules);
    for (const topic of topics) {
      const [owner] = producersOf(topic);
      const client = new Kafka({
        ...kafkaClientConfig(kafkaConnectionFor(owner!, `notification-itest-${owner}`)),
        logLevel: 1,
      });
      const producer = client.producer({ idempotent: true, maxInFlightRequests: 1 });
      await producer.connect();
      producers.set(topic, producer);
    }
    // The dead-letter reader below, as the development observer.
    kafka = new Kafka({
      ...kafkaClientConfig(kafkaConnectionFor('itest-observer', 'notification-itest-dlq')),
      logLevel: 1,
    });

    dispatcher = new DispatcherConsumer(
      (handler) =>
        new EventConsumer(
          {
            ...kafkaConnectionFor('notification-service', 'notification-itest'),
            groupId,
            topics,
            fromBeginning: false,
            deadLetterTopic: dlqTopic,
            maxRetries: 2,
            retryBackoffMs: 50,
          },
          handler,
          { log: () => undefined, warn: () => undefined, error: () => undefined },
        ),
      w.repository,
      DEDUPE_RETENTION_DAYS,
      silentLogger,
      rules,
    );
    await dispatcher.start();

    // Sentinels until one flows: proves the group is consuming from the tail
    // before any timing-sensitive assertion is made.
    const organizationId = organization();
    const deadline = Date.now() + GROUP_JOIN_TIMEOUT_MS + DELIVERY_TIMEOUT_MS;
    for (;;) {
      const sentinel = insuranceExpiring({
        organizationId,
        policyId: `POL_${ulid()}`,
        daysRemaining: 20,
      });
      await publish(INSURANCE_TOPIC, sentinel);
      try {
        await waitFor('a sentinel intent', intentFor(sentinel.eventId), 10_000, 250);
        break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
      }
    }
  }, 200_000);

  afterAll(async () => {
    await dispatcher?.stop();
    await Promise.all([...producers.values()].map((producer) => producer.disconnect()));
    await cleanup(w.prisma, organizations);
    await w.prisma.stop();
  }, 120_000);

  const walletWarnings = [
    {
      kind: 'pending',
      ruleKey: 'payment.refund-unreconciled',
      title: 'بازپرداخت شبیه‌سازی‌شده در انتظار بررسی است',
      body: 'نتیجهٔ بازپرداخت هنوز قطعی نیست. برای پیگیری، کیف پول سازمان را بررسی کنید.',
    },
    {
      kind: 'capture',
      ruleKey: 'payment.capture-unreconciled',
      title: 'پرداخت شبیه‌سازی‌شده نیاز به بررسی دارد',
      body: 'واریز به کیف پول سازمان تأیید نشده است. برای پیگیری، گردش حساب را بررسی کنید.',
    },
  ] as const;
  it.each(walletWarnings)(
    'honors finance opt-out for $ruleKey',
    async ({ kind, ...expected }) => {
      const organizationId = organization();
      const user = newUserId();
      const muted = newUserId();
      w.recipients.answers.set(
        organizationId,
        [user, muted].map((userId) => ({ userId, role: 'ORGANIZATION_ADMIN' })),
      );
      await runUnscoped('seed one administrator finance opt-out', () =>
        w.prisma.client.notificationPreference.create({
          data: {
            id: 'NPF_' + ulid(),
            organizationId,
            userId: muted,
            scope: 'CATEGORY',
            scopeKey: 'FINANCE',
            channel: 'IN_APP',
            enabled: false,
            updatedBy: muted,
          },
        }),
      );
      const event = refundEvents(organizationId, 'PAY_' + ulid())[kind];
      // Same partition: the final fact proves both copies have been consumed.
      await publish(SOURCE_TOPICS.economic, event);
      await publish(SOURCE_TOPICS.economic, event);
      await publish(SOURCE_TOPICS.economic, { ...event, eventId: ulid() });
      await waitFor(
        'deduplicated payment warning',
        async () => {
          const { dedupe } = await rowsFor(w.prisma, organizationId);
          return dedupe[0]?.seenCount === 2 ? dedupe[0] : null;
        },
        DELIVERY_TIMEOUT_MS,
        250,
      );
      await w.worker.tick();

      const rows = await rowsFor(w.prisma, organizationId);
      expect(w.recipients.queries).toContainEqual(
        expect.objectContaining({
          organizationId,
          roles: ['ORGANIZATION_ADMIN'],
          correlationId: event.correlationId,
        }),
      );
      expect(rows.intents).toHaveLength(1);
      expect(rows.intents[0]).toMatchObject({ sourceEventId: event.eventId, status: 'DISPATCHED' });
      expect(rows.intents[0]!.contextData).toEqual({});
      expect(rows.deliveries).toHaveLength(2);
      expect(rows.deliveries).toContainEqual(
        expect.objectContaining({
          userId: muted,
          status: 'SUPPRESSED',
          suppressionReason: 'PREFERENCE_OPT_OUT',
        }),
      );
      expect(rows.inApp).toHaveLength(1);
      expect(rows.inApp[0]).toMatchObject({
        organizationId,
        userId: user,
        ...expected,
        actionPath: '/wallet',
      });
      expect(rows.emailDeliveries).toHaveLength(2);
      for (const email of rows.emailDeliveries) {
        expect(email).toMatchObject({
          status: 'SUPPRESSED',
          suppressionReason: 'NO_EMAIL_TEMPLATE',
          attemptCount: 0,
        });
      }
    },
    150_000,
  );

  it('delivers each simulated terminal transition once and discards late pending notices', async () => {
    const organizationId = organization();
    const userId = newUserId();
    w.recipients.answers.set(organizationId, [{ userId, role: 'ORGANIZATION_ADMIN' }]);
    const { pending, declined, nextDecline, refunded } = refundEvents(
      organizationId,
      'PAY_' + ulid(),
    );
    for (const event of [declined, nextDecline, refunded]) {
      await publish(SOURCE_TOPICS.economic, event);
      await publish(SOURCE_TOPICS.economic, event);
      await publish(SOURCE_TOPICS.economic, { ...event, eventId: ulid() });
    }
    // Same partition, sent last so its intent also marks consumption of all replays.
    await publish(SOURCE_TOPICS.economic, pending);
    await waitFor('late refund warning', intentFor(pending.eventId), DELIVERY_TIMEOUT_MS, 250);
    await w.worker.tick();
    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents).toHaveLength(4);
    expect(rows.intents.find((row) => row.sourceEventId === pending.eventId)).toMatchObject({
      status: 'DISCARDED',
      terminalReason: 'STALE_STREAM_SEQ',
    });
    expect(rows.inApp.map((row) => row.ruleKey).sort()).toEqual([
      'payment.refund-failed',
      'payment.refund-failed',
      'payment.refunded',
    ]);
    for (const row of rows.inApp) {
      expect(row).toMatchObject({
        organizationId,
        userId,
        actionPath: '/wallet',
        title: expect.stringContaining('شبیه‌سازی‌شده'),
      });
    }
    expect(rows.emailDeliveries).toHaveLength(3);
    // INFO defaults to email off. Both warnings reach the missing-template guard.
    expect(rows.emailDeliveries.map((row) => row.suppressionReason).sort()).toEqual([
      'NO_EMAIL_TEMPLATE',
      'NO_EMAIL_TEMPLATE',
      'PREFERENCE_OPT_OUT',
    ]);
    for (const row of rows.emailDeliveries) {
      expect(row).toMatchObject({
        status: 'SUPPRESSED',
        attemptCount: 0,
      });
    }
  }, 150_000);

  it('INSPECTION_EXPIRING → intent → resolution → in-app row, with the correlation id carried through', async () => {
    const organizationId = organization();
    const user = newUserId();
    w.recipients.answers.set(organizationId, [{ userId: user, role: 'FLEET_MANAGER' }]);
    const envelope = inspectionExpiring(organizationId);

    await publish(INSURANCE_TOPIC, envelope);
    const intent = await waitFor(
      'the inspection intent',
      intentFor(envelope.eventId),
      DELIVERY_TIMEOUT_MS,
      250,
    );
    expect(intent.sourceTopic).toBe(INSURANCE_TOPIC);
    expect(intent.correlationId).toBe(envelope.correlationId);
    expect(intent.status).toBe('PENDING');

    await w.worker.tick();

    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents[0]!.status).toBe('DISPATCHED');
    expect(rows.inApp).toHaveLength(1);
    expect(rows.inApp[0]).toMatchObject({
      userId: user,
      intentId: intent.id,
      ruleKey: 'inspection.expiring',
    });
    // The worker is cross-tenant, so the last query may belong to another
    // suite's event on the shared broker; the claim is that *this* intent's
    // resolution asked identity under *this* event's correlation id.
    expect(
      w.recipients.queries.some(
        (query) =>
          query.organizationId === organizationId && query.correlationId === envelope.correlationId,
      ),
    ).toBe(true);
  }, 150_000);

  it('the same eventId published twice is one intent (layer 1)', async () => {
    const organizationId = organization();
    const envelope = insuranceExpiring({
      organizationId,
      policyId: `POL_${ulid()}`,
      daysRemaining: 20,
    });

    await publish(INSURANCE_TOPIC, envelope);
    await waitFor('the first delivery', intentFor(envelope.eventId), DELIVERY_TIMEOUT_MS, 250);
    await publish(INSURANCE_TOPIC, envelope);
    await new Promise((resolve) => setTimeout(resolve, 3_000));

    expect((await rowsFor(w.prisma, organizationId)).intents).toHaveLength(1);
  }, 150_000);

  it('different eventIds for one fact in one band are one intent; a new band is a second (layer 2)', async () => {
    const organizationId = organization();
    const policyId = `POL_${ulid()}`;
    const first = insuranceExpiring({ organizationId, policyId, daysRemaining: 20 });
    const repeat = insuranceExpiring({ organizationId, policyId, daysRemaining: 17 });
    const newBand = insuranceExpiring({ organizationId, policyId, daysRemaining: 6 });

    await publish(INSURANCE_TOPIC, first);
    await waitFor('the first intent', intentFor(first.eventId), DELIVERY_TIMEOUT_MS, 250);
    await publish(INSURANCE_TOPIC, repeat);
    await publish(INSURANCE_TOPIC, newBand);
    await waitFor('the new-band intent', intentFor(newBand.eventId), DELIVERY_TIMEOUT_MS, 250);

    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents.map((intent) => intent.sourceEventId).sort()).toEqual(
      [first.eventId, newBand.eventId].sort(),
    );
    expect(rows.dedupe.map((row) => row.seenCount).sort()).toEqual([1, 2]);
  }, 150_000);

  it('a poison payload is dead-lettered with the original bytes and the partition keeps moving', async () => {
    const organizationId = organization();
    const poison = {
      ...insuranceExpiring({ organizationId, policyId: `POL_${ulid()}`, daysRemaining: 20 }),
      payload: { policyId: 'x', daysRemaining: 'many' },
    };
    const healthy = insuranceExpiring({
      organizationId,
      policyId: `POL_${ulid()}`,
      daysRemaining: 20,
    });

    // A reader on the dlq, pinned to the tail before the poison is published.
    const reader = kafka.consumer({
      groupId: `itest-observer.notification-dlq-${ulid().slice(-12)}`,
      sessionTimeout: 60_000,
    });
    await reader.connect();
    await reader.subscribe({ topic: dlqTopic, fromBeginning: false });
    const seen: { eventId?: string; reason?: string; value: string }[] = [];
    let readerJoined = false;
    reader.on(reader.events.GROUP_JOIN, () => {
      readerJoined = true;
    });
    await reader.run({
      eachMessage: async ({ message }) => {
        const value = message.value?.toString('utf8') ?? '';
        seen.push({
          eventId: (JSON.parse(value) as { eventId?: string }).eventId,
          reason: message.headers?.[DLQ_HEADERS.reason]?.toString(),
          value,
        });
      },
    });
    try {
      await waitFor(
        'the dlq reader to join',
        async () => readerJoined || null,
        GROUP_JOIN_TIMEOUT_MS,
        250,
      );

      await publish(INSURANCE_TOPIC, poison as EventEnvelope);
      await publish(INSURANCE_TOPIC, healthy);

      const dead = await waitFor(
        'the poison event on the dlq',
        async () => seen.find((entry) => entry.eventId === poison.eventId) ?? null,
        DELIVERY_TIMEOUT_MS,
        250,
      );
      expect(dead.reason).toBe('MAX_RETRIES_EXCEEDED');
      expect(JSON.parse(dead.value)).toEqual(poison);

      await waitFor(
        'the healthy intent behind it',
        intentFor(healthy.eventId),
        DELIVERY_TIMEOUT_MS,
        250,
      );
      const rows = await rowsFor(w.prisma, organizationId);
      expect(rows.intents.map((intent) => intent.sourceEventId)).toEqual([healthy.eventId]);
    } finally {
      await reader.disconnect();
    }
  }, 200_000);

  it('an event no rule claims on a subscribed topic is skipped, and the next one still arrives', async () => {
    const organizationId = organization();
    const unclaimed = {
      ...insuranceExpiring({ organizationId, policyId: `POL_${ulid()}`, daysRemaining: 20 }),
      eventName: 'INSURANCE_RECORDED',
    };
    const claimed = insuranceExpiring({
      organizationId,
      policyId: `POL_${ulid()}`,
      daysRemaining: 20,
    });

    await publish(INSURANCE_TOPIC, unclaimed as EventEnvelope);
    await publish(INSURANCE_TOPIC, claimed);
    await waitFor('the claimed intent', intentFor(claimed.eventId), DELIVERY_TIMEOUT_MS, 250);

    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents.map((intent) => intent.sourceEventId)).toEqual([claimed.eventId]);
  }, 150_000);
});
