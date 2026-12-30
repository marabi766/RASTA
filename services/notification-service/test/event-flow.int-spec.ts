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
import { expectNotDisclosed } from '@rasta/testing';
import { InAppRepository } from '../src/api/in-app.repository';
import { NotificationApiService } from '../src/api/notification.service';
import type { NotificationEnv } from '../src/config/env';
import { EventPublisher } from '../src/events/publisher';
import { PreferencesRepository } from '../src/preferences/preferences.repository';
import { PreferencesService } from '../src/preferences/preferences.service';
import { fundsReleased, holdNotices } from './funds-released';
import { claimNotices } from './insurance-claim-opened';
import { insuranceRecorded } from './insurance-recorded';
import { shipmentStream } from './shipment';
import { policyWorker } from './policy-worker';
import {
  participationRuleChanged,
  privateRecognitionTerms,
  recognitionRuleChanged,
  rewardGranted,
  rewardLevelChanged,
  rewardRuleChanged,
} from './reward-granted';
import { refundEvents } from './refund-events';
import { returnInspected } from './return-inspected';
import { cancellationCases, returnReceipts } from './return-receipts';
import { offerUpdated } from './offer-published';
import {
  disputeFlows,
  orderCompleted,
  orderFulfilled,
  orderReceiptConfirmed,
} from './order-fulfilled';
import { reviewSubmitted } from './review-submitted';
import {
  privateActor,
  privateReason,
  supplierDecisions,
  supplierTransition,
} from './supplier-suspension';
import { DispatcherConsumer } from '../src/intake/dispatcher.consumer';
import { rulesForProfile, SOURCE_TOPICS, subscribedTopics } from '../src/rules/rules';
import {
  asConsumer,
  asUser,
  cleanup,
  deliver,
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
 * substituted except the identity and policy standing lookups behind their ports.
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
  let inbox: NotificationApiService;
  let disabledInbox: NotificationApiService;
  let preferences: PreferencesService;
  const parts = rulesForProfile(
    parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
  );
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
      messages: [
        { key: envelope.streamKey ?? envelope.aggregateId, value: JSON.stringify(envelope) },
      ],
    });
  }

  function intentFor(
    sourceEventId: string,
    organizationId = organizations[organizations.length - 1]!,
  ) {
    return () =>
      rowsFor(w.prisma, organizationId).then(
        (rows) => rows.intents.find((intent) => intent.sourceEventId === sourceEventId) ?? null,
      );
  }

  beforeAll(async () => {
    const rules = rulesForProfile(
      parseProvinceProfile({
        provinceId: 'example',
        modules: ['insurance', 'parts', 'rewards', 'inventory'],
      }),
    );
    w = wire(silentLogger, {}, rules);
    await w.prisma.onModuleInit();
    const events = new EventPublisher({ SERVICE_VERSION: '0.1.0' } as NotificationEnv);
    preferences = new PreferencesService(new PreferencesRepository(w.prisma, events), rules);
    inbox = new NotificationApiService(
      new InAppRepository(w.prisma, events, rules),
      silentLogger,
      rules,
    );
    disabledInbox = new NotificationApiService(
      new InAppRepository(w.prisma, events, parts),
      silentLogger,
      parts,
    );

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
    await runUnscoped('remove notification opt-outs seeded by this suite', () =>
      w.prisma.client.notificationPreference.deleteMany({
        where: { organizationId: { in: organizations } },
      }),
    );
    await w.prisma.stop();
  }, 120_000);

  async function optIntoRule(
    organizationId: string,
    userId: string,
    scopeKey: string,
  ): Promise<void> {
    await runUnscoped('seed scoped in-app rule consent', () =>
      w.prisma.client.notificationPreference.create({
        data: {
          id: 'NPF_' + ulid(),
          organizationId,
          userId,
          scope: 'RULE',
          scopeKey,
          channel: 'IN_APP',
          enabled: true,
          updatedBy: userId,
        },
      }),
    );
  }

  async function financeAdmins(organizationId: string): Promise<{ user: string; muted: string }> {
    const user = newUserId();
    const muted = newUserId();
    w.recipients.answers.set(
      organizationId,
      [user, muted].map((userId) => ({ userId, role: 'ORGANIZATION_ADMIN' })),
    );
    await optOutOfCategory(organizationId, muted, 'FINANCE');
    return { user, muted };
  }

  async function optOutOfCategory(
    organizationId: string,
    userId: string,
    scopeKey: 'FINANCE' | 'ORDERS' | 'SUPPLIERS',
  ): Promise<void> {
    await runUnscoped('seed scoped in-app category opt-out', () =>
      w.prisma.client.notificationPreference.create({
        data: {
          id: 'NPF_' + ulid(),
          organizationId,
          userId,
          scope: 'CATEGORY',
          scopeKey,
          channel: 'IN_APP',
          enabled: false,
          updatedBy: userId,
        },
      }),
    );
  }

  async function replayAndWait(
    topic: string,
    organizationId: string,
    event: EventEnvelope,
    sourceEventId = event.eventId,
  ): Promise<void> {
    // The new event id increments seenCount on the same partition only after the exact replay.
    await publish(topic, event);
    await publish(topic, { ...event, eventId: ulid() });
    await waitFor(
      'deduplicated ' + event.eventName,
      async () => {
        const { intents, dedupe } = await rowsFor(w.prisma, organizationId);
        const intent = intents.find((row) => row.sourceEventId === sourceEventId);
        return dedupe.find((row) => row.intentId === intent?.id && row.seenCount === 2) ?? null;
      },
      DELIVERY_TIMEOUT_MS,
      250,
    );
  }

  async function marketplaceAudience(...supplierRules: string[]) {
    const buyer = 'ORG_' + ulid();
    const supplier = 'ORG_' + ulid();
    organizations.push(buyer, supplier);
    const foreign = organization();
    const userId = newUserId();
    const muted = newUserId();
    const driver = newUserId();
    w.recipients.answers.set(buyer, [
      { userId, role: 'PROCUREMENT_USER' },
      { userId: muted, role: 'ORGANIZATION_ADMIN' },
      { userId: driver, role: 'DRIVER' },
    ]);
    const seller = newUserId();
    w.recipients.answers.set(supplier, [
      { userId, role: 'ORGANIZATION_ADMIN' },
      { userId: seller, role: 'SUPPLIER' },
    ]);
    w.recipients.answers.set(foreign, [
      { userId, role: 'ORGANIZATION_ADMIN' },
      { userId: seller, role: 'SUPPLIER' },
    ]);
    for (const rule of supplierRules) await optIntoRule(supplier, seller, rule);
    await optOutOfCategory(buyer, muted, 'ORDERS');
    return { buyer, supplier, foreign, userId, muted, driver, seller };
  }

  it(
    'delivers one opted-in consignee notice through ordered inventory intake and the personal inbox',
    async () => {
      const owner = 'ORG_' + ulid();
      const consignee = 'ORG_' + ulid();
      organizations.push(owner, consignee);
      const reader = newUserId();
      const silent = newUserId();
      const excluded = newUserId();
      const ruleKey = 'shipment.dispatched';
      const { created, dispatched, delivered } = shipmentStream(owner, consignee);
      w.recipients.answers.set(consignee, [
        { userId: reader, role: 'ORGANIZATION_ADMIN' },
        { userId: silent, role: 'ORGANIZATION_ADMIN' },
        { userId: excluded, role: 'ORGANIZATION_ADMIN' },
        { userId: excluded, role: 'AUDITOR' },
      ]);
      await asUser(consignee, reader, async () => {
        const optIn = {
          scope: 'RULE',
          scopeKey: ruleKey,
          channel: 'IN_APP',
          enabled: true,
        } as const;
        await expect(
          preferences.replaceOwn([{ ...optIn, channel: 'EMAIL' }]),
        ).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        await expect(preferences.replaceOwn([optIn])).resolves.toEqual({ preferences: [optIn] });
        await expect(preferences.effective({ ruleKey, channel: 'IN_APP' })).resolves.toMatchObject({
          enabled: true,
          decidedBy: 'RULE',
        });
      });
      await optIntoRule(consignee, excluded, ruleKey);

      const disabled = wire(silentLogger, {}, parts, w.prisma);
      const topic = SOURCE_TOPICS.inventory;
      const direct = (consumer: DispatcherConsumer, event: EventEnvelope) =>
        asConsumer(owner, event.correlationId, event.producer, () =>
          consumer.handle(event, { topic, partition: 0, key: event.aggregateId }),
        );
      await expect(direct(disabled.consumer, created)).resolves.toBe('SKIPPED');
      await expect(direct(disabled.consumer, dispatched)).resolves.toBe('SKIPPED');
      await expect(direct(dispatcher, dispatched)).rejects.toThrow('Shipment sequence gap');
      expect((await rowsFor(w.prisma, owner)).intents).toHaveLength(0);
      expect((await rowsFor(w.prisma, consignee)).intents).toHaveLength(0);

      // All records share a partition key. The terminal owner receipt is the
      // barrier after both an exact replay and a fresh ID for the same stage.
      for (const event of [
        created,
        dispatched,
        dispatched,
        { ...dispatched, eventId: ulid() },
        delivered,
      ]) {
        await publish(topic, event);
      }
      await waitFor(
        'shipment delivery receipt',
        intentFor(delivered.eventId, owner),
        DELIVERY_TIMEOUT_MS,
        250,
      );
      await disabled.worker.tick();
      const queued = await rowsFor(w.prisma, consignee);
      expect(queued.intents).toMatchObject([
        { ruleKey, status: 'PENDING', sourceEventId: dispatched.eventId },
      ]);
      expect(queued.intents[0]?.contextData).toEqual({});
      expect(queued.inApp).toHaveLength(0);

      await w.worker.tick();
      const history = await rowsFor(w.prisma, owner);
      expect(history.intents).toHaveLength(3);
      expect(
        history.intents.every(
          (row) => row.status === 'SUPPRESSED' && row.ruleKey === 'shipment.cursor',
        ),
      ).toBe(true);
      expect(history.inApp).toHaveLength(0);
      const rows = await rowsFor(w.prisma, consignee);
      expect(rows.inApp).toMatchObject([{ userId: reader, organizationId: consignee }]);
      expect(
        rows.emailDeliveries.every((row) => row.status === 'SUPPRESSED' && row.attemptCount === 0),
      ).toBe(true);
      const id = rows.inApp[0]!.id;
      await asUser(consignee, reader, async () => {
        const page = await inbox.list({ limit: 2, ruleKey });
        expect(page.items).toMatchObject([
          {
            id,
            ruleKey,
            title: 'محموله ارسال شد',
            body: 'محموله‌ای به مقصد سازمان شما ارسال شد.',
            actionPath: null,
          },
        ]);
        expectNotDisclosed(
          page,
          [
            owner,
            consignee,
            dispatched.payload.originWarehouseId,
            dispatched.payload.dispatchedBy,
            dispatched.payload.trackingEventId,
            dispatched.payload.orderReference!,
          ],
          { input: dispatched.payload },
        );
        expect(await inbox.get(id)).toEqual(page.items[0]);
        expect(await inbox.unreadCount()).toEqual({ count: 1, capped: false });
      });
      for (const [org, user, api] of [
        [owner, reader, inbox],
        [consignee, silent, inbox],
        [consignee, excluded, inbox],
        [consignee, reader, disabledInbox],
      ] as const) {
        await asUser(org, user, async () => {
          expect((await api.list({ limit: 2 })).items).toHaveLength(0);
          expect(await api.unreadCount()).toEqual({ count: 0, capped: false });
          await expect(api.get(id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
          await expect(api.markRead(id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
        });
      }
      await asUser(consignee, reader, async () => {
        expect((await inbox.markRead(id)).state).toBe('READ');
        expect(await inbox.unreadCount()).toEqual({ count: 0, capped: false });
      });
    },
    2 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  async function expectPrivateRewards(
    organizationId: string,
    userId: string,
    other: string,
    receipts: readonly { id: string }[],
  ): Promise<void> {
    for (const [tenant, reader, api] of [
      [organizationId, other, inbox],
      [organization(), userId, inbox],
      [organizationId, userId, disabledInbox],
    ] as const) {
      await asUser(tenant, reader, async () => {
        expect((await api.list({ limit: 1 })).items).toHaveLength(0);
        for (const receipt of receipts) {
          await expect(api.get(receipt.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
        }
      });
    }
  }

  async function expectPrivateMarketplaceNotices(
    {
      buyer,
      supplier,
      foreign,
      userId,
      muted,
      driver,
      seller,
    }: Awaited<ReturnType<typeof marketplaceAudience>>,
    notices: readonly { id: string }[],
    supplierNotices: readonly { id: string }[],
  ): Promise<void> {
    expect(await rowsFor(w.prisma, foreign)).toMatchObject({
      intents: [],
      dedupe: [],
      resolutions: [],
      deliveries: [],
      emailDeliveries: [],
      attempts: [],
      inApp: [],
    });
    for (const [tenant, actor] of [
      [buyer, muted],
      [buyer, driver],
      [supplier, userId],
      [foreign, userId],
      [foreign, seller],
    ] as const) {
      await asUser(tenant, actor, async () => {
        expect((await inbox.list({ limit: 2 })).items).toEqual([]);
        expect(await inbox.unreadCount()).toEqual({ count: 0, capped: false });
        for (const notice of [...notices, ...supplierNotices]) {
          await expect(inbox.get(notice.id)).rejects.toMatchObject({
            code: 'NOT_FOUND',
            status: 404,
          });
        }
      });
    }
  }

  it(
    'delivers each order update once per party and keeps receipt prompts retired after late fulfilment',
    async () => {
      const prompt = {
        buyer: {
          ruleKey: 'order.fulfilled',
          title: 'سفارش قطعات در انتظار تأیید دریافت است',
          body: 'تأمین‌کننده انجام سفارش را ثبت کرده است. جزئیات سفارش را بررسی کنید و فقط پس از تحویل، دریافت آن را تأیید کنید.',
        },
        supplier: {
          ruleKey: 'order.fulfilled-supplier',
          title: 'سفارش قطعات در انتظار تأیید دریافت از سوی خریدار است',
          body: 'انجام سفارش ثبت شد. وضعیت تأیید دریافت را در صفحهٔ سفارش پیگیری کنید.',
        },
      };
      const receipt = {
        buyer: {
          ruleKey: 'order.receipt-confirmed',
          title: 'دریافت سفارش قطعات تأیید شد',
          body: 'تأیید دریافت این سفارش ثبت شد. جزئیات را در صفحه سفارش ببینید.',
        },
        supplier: {
          ruleKey: 'order.receipt-confirmed-supplier',
          title: 'خریدار دریافت سفارش قطعات را تأیید کرد',
          body: 'برای بررسی جزئیات، صفحهٔ سفارش را ببینید.',
        },
      };
      const completedCopy = {
        title: 'سفارش قطعات تکمیل شد',
        body: 'جزئیات سفارش تکمیل‌شده را در صفحه سفارش ببینید.',
      };
      const completion = {
        buyer: { ruleKey: 'order.completed', ...completedCopy },
        supplier: { ruleKey: 'order.completed-supplier', ...completedCopy },
      };
      const audience = await marketplaceAudience(
        prompt.supplier.ruleKey,
        receipt.supplier.ruleKey,
        completion.supplier.ruleKey,
      );
      const { buyer, supplier, userId, muted, seller } = audience;
      const topic = SOURCE_TOPICS.marketplace;
      const fulfilled = orderFulfilled(buyer, supplier);
      const confirmed = orderReceiptConfirmed(fulfilled);
      const completed = orderCompleted(confirmed);
      const orderId = fulfilled.aggregateId;
      const subject = {
        subjectType: 'Order',
        subjectId: orderId,
        actionPath: '/orders/' + orderId,
      };
      const stages = [
        { event: fulfilled, notice: prompt, visible: [prompt] },
        { event: confirmed, notice: receipt, visible: [receipt] },
        { event: completed, notice: completion, visible: [completion, receipt] },
      ];
      const parties = [
        { side: 'buyer', organizationId: buyer, recipient: userId, suppressed: muted },
        { side: 'supplier', organizationId: supplier, recipient: seller, suppressed: userId },
      ] as const;
      const privateValues = [
        buyer,
        supplier,
        String(fulfilled.payload.fulfillmentId),
        String(fulfilled.payload.receiptDueAt),
        'PRIVATE-TRACK',
        'USR_PRIVATE',
        String(completed.payload.settlementId),
        'IRR',
        '918273645',
        '12123456',
        '906150189',
      ];

      const noticeIds = new Map<string, string>();
      async function expectInboxes(visible: readonly (typeof prompt)[]): Promise<void> {
        for (const { side, organizationId, recipient } of parties) {
          await asUser(organizationId, recipient, async () => {
            const page = await inbox.list({ limit: stages.length });
            expect(page.hasMore).toBe(false);
            expect(page.items).toMatchObject(
              visible.map((notice) => ({ ...subject, ...notice[side], state: 'UNREAD' })),
            );
            expectNotDisclosed(page, privateValues, {
              input: stages.map(({ event }) => event.payload),
            });
            expect(await inbox.unreadCount()).toEqual({ count: visible.length, capped: false });
            for (const item of page.items) {
              if (!noticeIds.has(item.ruleKey)) noticeIds.set(item.ruleKey, item.id);
              expect(item.id).toBe(noticeIds.get(item.ruleKey));
              expect(await inbox.get(item.id)).toEqual(item);
            }
            if (!visible.includes(prompt)) {
              const retiredId = noticeIds.get(prompt[side].ruleKey)!;
              await expect(inbox.get(retiredId)).rejects.toMatchObject({
                code: 'NOT_FOUND',
                status: 404,
              });
            }
          });
        }
      }

      for (const { event, notice, visible } of stages) {
        // The supplier intent is committed second, after the buyer has processed the same message.
        const supplierSourceId = event.eventId + ':' + notice.supplier.ruleKey;
        await publish(topic, event);
        await waitFor(
          event.eventName,
          intentFor(supplierSourceId, supplier),
          DELIVERY_TIMEOUT_MS,
          250,
        );
        await w.worker.tick();
        await replayAndWait(topic, supplier, event, supplierSourceId);
        await w.worker.tick();
        await expectInboxes(visible);
        if (notice === prompt) {
          // Check access while the prompt is still visible to both intended recipients.
          await expectPrivateMarketplaceNotices(
            audience,
            [{ id: noticeIds.get(prompt.buyer.ruleKey)! }],
            [{ id: noticeIds.get(prompt.supplier.ruleKey)! }],
          );
        }
      }

      // The exact replay is ignored. A fresh ID on the same partition must be discarded before dedupe.
      const late = { ...fulfilled, eventId: ulid() };
      await publish(topic, fulfilled);
      await publish(topic, late);
      await waitFor(
        'late supplier fulfilment',
        intentFor(late.eventId + ':' + prompt.supplier.ruleKey, supplier),
        DELIVERY_TIMEOUT_MS,
        250,
      );
      await w.worker.tick();
      await expectInboxes([completion, receipt]);

      const rows = {
        buyer: await rowsFor(w.prisma, buyer),
        supplier: await rowsFor(w.prisma, supplier),
      };
      for (const { side, organizationId, recipient, suppressed } of parties) {
        const { intents, dedupe, deliveries, emailDeliveries, inApp } = rows[side];
        const sourceId = (id: string, key: string): string =>
          side === 'buyer' ? id : id + ':' + key;
        expect(intents).toMatchObject([
          ...stages.map(({ event, notice }) => ({
            sourceEventId: sourceId(event.eventId, notice[side].ruleKey),
            ruleKey: notice[side].ruleKey,
            status: 'DISPATCHED',
          })),
          {
            sourceEventId: sourceId(late.eventId, prompt[side].ruleKey),
            ruleKey: prompt[side].ruleKey,
            sourceStreamSeq: 1n,
            status: 'DISCARDED',
            terminalReason: 'STALE_STREAM_SEQ',
          },
        ]);
        for (const intent of intents) expect(intent.contextData).toEqual({ orderId });
        expect(dedupe).toMatchObject(stages.map(() => ({ seenCount: 2 })));
        expect(deliveries).toHaveLength(stages.length * 2);
        for (const { id: intentId } of intents.filter((intent) => intent.status === 'DISPATCHED')) {
          expect(deliveries).toContainEqual(
            expect.objectContaining({
              intentId,
              userId: recipient,
              status: 'SENT',
              attemptCount: 1,
            }),
          );
          expect(deliveries).toContainEqual(
            expect.objectContaining({
              intentId,
              userId: suppressed,
              status: 'SUPPRESSED',
              attemptCount: 0,
              suppressionReason: 'PREFERENCE_OPT_OUT',
            }),
          );
        }
        expect(emailDeliveries).toHaveLength(stages.length * 2);
        for (const email of emailDeliveries) {
          expect(email).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
        }
        expect(inApp).toMatchObject(
          stages.map(({ notice }) => ({
            id: noticeIds.get(notice[side].ruleKey),
            organizationId,
            userId: recipient,
            ...subject,
            ...notice[side],
          })),
        );
        await asUser(organizationId, recipient, async () => {
          for (const notice of rows[side === 'buyer' ? 'supplier' : 'buyer'].inApp) {
            await expect(inbox.get(notice.id)).rejects.toMatchObject({
              code: 'NOT_FOUND',
              status: 404,
            });
          }
        });
      }
      await expectPrivateMarketplaceNotices(audience, rows.buyer.inApp, rows.supplier.inApp);
    },
    7 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  it.each(disputeFlows)(
    'delivers ORDER_DISPUTED ($scenario) through ORDER_DISPUTE_RESOLVED ($outcome) once to each consenting party across replays',
    async ({ events, outcome }) => {
      const disputedSupplier = 'order.disputed-supplier';
      const resolvedSupplier = 'order.dispute-resolved-supplier';
      const audience = await marketplaceAudience(disputedSupplier, resolvedSupplier);
      const { buyer, supplier, foreign, userId, muted, seller } = audience;
      const { opened, resolved } = events(buyer, supplier);
      const orderId = opened.aggregateId;
      const stages = [
        {
          event: opened,
          buyer: 'order.disputed',
          supplier: disputedSupplier,
          context: { orderId },
          copy: {
            title: 'برای سفارش قطعات اختلاف ثبت شد',
            body: 'برای بررسی وضعیت اختلاف، جزئیات سفارش را ببینید.',
          },
        },
        {
          event: resolved,
          buyer: 'order.dispute-resolved',
          supplier: resolvedSupplier,
          context: { orderId, outcome },
          copy: {
            title: 'نتیجهٔ رسیدگی به اختلاف سفارش قطعات ثبت شد',
            body:
              outcome === 'SETTLE'
                ? 'روند انجام سفارش از سر گرفته شد. برای پیگیری، جزئیات سفارش را ببینید.'
                : 'فرایند لغو سفارش آغاز شد. این پیام تأیید بازگشت وجه نیست. برای پیگیری، جزئیات سفارش را ببینید.',
          },
        },
      ];
      const parties = [
        { side: 'buyer', organizationId: buyer, recipient: userId, suppressed: muted },
        { side: 'supplier', organizationId: supplier, recipient: seller, suppressed: userId },
      ] as const;
      const privateValues = [
        buyer,
        supplier,
        opened.payload.disputeId,
        opened.payload.raisedBy,
        opened.payload.reason,
        resolved.payload.resolvedBy,
        resolved.payload.reason,
        resolved.payload.resolution,
        resolved.payload.responsibility,
        resolved.payload.orderStatus,
        outcome,
      ].map(String);
      const noticeIds = new Map<string, string>();
      const visible: typeof stages = [];
      async function expectInboxes(): Promise<void> {
        for (const { side, organizationId, recipient } of parties) {
          await asUser(organizationId, recipient, async () => {
            const page = await inbox.list({ limit: stages.length });
            expect(page.hasMore).toBe(false);
            expect(page.items).toMatchObject(
              visible.map((stage) => ({
                ruleKey: stage[side],
                ...stage.copy,
                subjectType: 'Order',
                subjectId: orderId,
                actionPath: '/orders/' + orderId,
                state: 'UNREAD',
              })),
            );
            expectNotDisclosed(page, privateValues, {
              input: stages.map(({ event }) => event.payload),
            });
            expect(await inbox.unreadCount()).toEqual({ count: visible.length, capped: false });
            for (const item of page.items) {
              if (!noticeIds.has(item.ruleKey)) noticeIds.set(item.ruleKey, item.id);
              expect(item.id).toBe(noticeIds.get(item.ruleKey));
              expect(await inbox.get(item.id)).toEqual(item);
            }
          });
        }
      }

      const topic = SOURCE_TOPICS.marketplace;
      for (const stage of stages) {
        await optIntoRule(buyer, userId, stage.buyer);
        // Consent by the same accounts elsewhere must not hide a tenant routing error.
        await optIntoRule(foreign, userId, stage.buyer);
        await optIntoRule(foreign, seller, stage.supplier);
        const { event } = stage;
        const supplierSourceId = event.eventId + ':' + stage.supplier;
        await publish(topic, event);
        await waitFor(
          event.eventName,
          intentFor(supplierSourceId, supplier),
          DELIVERY_TIMEOUT_MS,
          250,
        );
        await w.worker.tick();
        visible.unshift(stage);
        await expectInboxes();
        await replayAndWait(topic, supplier, event, supplierSourceId);
        await w.worker.tick();
        await expectInboxes();
      }

      const rows = {
        buyer: await rowsFor(w.prisma, buyer),
        supplier: await rowsFor(w.prisma, supplier),
      };
      for (const { side, organizationId, recipient, suppressed } of parties) {
        const { intents, dedupe, deliveries, emailDeliveries, attempts, inApp } = rows[side];
        expect(intents).toHaveLength(stages.length);
        expect(dedupe).toHaveLength(stages.length);
        expect(inApp).toHaveLength(stages.length);
        expect(attempts).toHaveLength(stages.length);
        expect(deliveries).toHaveLength(stages.length * 2);
        expect(emailDeliveries).toHaveLength(stages.length * 2);
        for (const email of emailDeliveries) {
          expect(email).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
        }
        for (const stage of stages) {
          const ruleKey = stage[side];
          const { event } = stage;
          const intent = intents.find((row) => row.ruleKey === ruleKey);
          expect(intent).toMatchObject({
            sourceEventId: side === 'buyer' ? event.eventId : event.eventId + ':' + ruleKey,
            sourceEventName: event.eventName,
            sourceStreamSeq: BigInt(event.streamSeq!),
            status: 'DISPATCHED',
          });
          expect(intent!.contextData).toStrictEqual(stage.context);
          const intentId = intent!.id;
          expect(dedupe.find((row) => row.intentId === intentId)).toMatchObject({ seenCount: 2 });
          const notice = inApp.find((row) => row.intentId === intentId);
          expect(notice).toMatchObject({
            id: noticeIds.get(ruleKey),
            ruleKey,
            organizationId,
            userId: recipient,
          });
          const deliveryId = notice!.deliveryId;
          expect(deliveries.find((row) => row.id === deliveryId)).toMatchObject({
            intentId,
            userId: recipient,
            status: 'SENT',
            attemptCount: 1,
          });
          expect(attempts.find((row) => row.deliveryId === deliveryId)).toMatchObject({
            outcome: 'SUCCESS',
          });
          expect(
            deliveries.find((row) => row.intentId === intentId && row.userId === suppressed),
          ).toMatchObject({
            status: 'SUPPRESSED',
            attemptCount: 0,
            suppressionReason: 'PREFERENCE_OPT_OUT',
          });
        }
        await asUser(organizationId, recipient, async () => {
          for (const notice of rows[side === 'buyer' ? 'supplier' : 'buyer'].inApp) {
            await expect(inbox.get(notice.id)).rejects.toMatchObject({
              code: 'NOT_FOUND',
              status: 404,
            });
          }
        });
      }
      await expectPrivateMarketplaceNotices(audience, rows.buyer.inApp, rows.supplier.inApp);
    },
    4 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  it.each(cancellationCases)(
    'delivers one cancellation from $cancelledFrom to each eligible recipient across replays',
    async ({ cancelledFrom, body }) => {
      const supplierRule = 'return.cancelled-supplier';
      const audience = await marketplaceAudience(supplierRule);
      const { buyer, supplier, userId, muted, seller } = audience;
      const { requested, cancelled } = returnReceipts(buyer, supplier, cancelledFrom);
      const topic = SOURCE_TOPICS.marketplace;
      for (const [event, ruleKey] of [
        [requested, 'return.requested-supplier'],
        [cancelled, supplierRule],
      ] as const) {
        const supplierSourceId = event.eventId + ':' + ruleKey;
        await publish(topic, event);
        await waitFor(event.eventName, intentFor(event.eventId, buyer), DELIVERY_TIMEOUT_MS, 250);
        await waitFor(ruleKey, intentFor(supplierSourceId, supplier), DELIVERY_TIMEOUT_MS, 250);
        await w.worker.tick();
        // The supplier is written second, so both sides have processed the replay at this point.
        await replayAndWait(topic, supplier, event, supplierSourceId);
        await w.worker.tick();
      }

      const rows = await rowsFor(w.prisma, buyer);
      expect(rows.intents).toMatchObject([
        { sourceEventId: requested.eventId, ruleKey: 'return.requested', status: 'DISPATCHED' },
        { sourceEventId: cancelled.eventId, ruleKey: 'return.cancelled', status: 'DISPATCHED' },
      ]);
      expect(rows.dedupe).toMatchObject([{ seenCount: 2 }, { seenCount: 2 }]);
      expect(rows.deliveries).toHaveLength(4);
      for (const { id: intentId } of rows.intents) {
        expect(rows.deliveries).toContainEqual(
          expect.objectContaining({ intentId, userId, status: 'SENT', attemptCount: 1 }),
        );
        expect(rows.deliveries).toContainEqual(
          expect.objectContaining({
            intentId,
            userId: muted,
            status: 'SUPPRESSED',
            attemptCount: 0,
            suppressionReason: 'PREFERENCE_OPT_OUT',
          }),
        );
      }
      for (const email of rows.emailDeliveries) {
        expect(email).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
      }

      const subject = {
        organizationId: buyer,
        userId,
        subjectType: 'ReturnRequest',
        subjectId: requested.aggregateId,
        actionPath: '/returns/' + requested.aggregateId,
      };
      expect(rows.inApp).toMatchObject([
        {
          ...subject,
          ruleKey: 'return.requested',
          title: 'درخواست مرجوعی ثبت شد',
          body: 'برای پیگیری، صفحهٔ درخواست مرجوعی را ببینید.',
        },
        { ...subject, ruleKey: 'return.cancelled', title: 'درخواست مرجوعی لغو شد', body },
      ]);
      const page = await asUser(buyer, userId, () => inbox.list({ limit: 3 }));
      expect(page.items.map(({ id }) => id).sort()).toEqual(rows.inApp.map(({ id }) => id).sort());
      const privateValues = [
        requested.payload.orderId,
        requested.payload.requestedBy,
        cancelled.payload.cancelledBy,
        'PRIVATE-LINE',
        'PRIVATE-PRODUCT',
        cancelledFrom,
      ];
      const input = [requested.payload, cancelled.payload];
      expectNotDisclosed(page, [supplier, ...privateValues], { input });

      const supplierRows = await rowsFor(w.prisma, supplier);
      expect(supplierRows.intents).toMatchObject([
        {
          sourceEventId: requested.eventId + ':return.requested-supplier',
          ruleKey: 'return.requested-supplier',
        },
        {
          sourceEventId: cancelled.eventId + ':' + supplierRule,
          ruleKey: supplierRule,
          status: 'DISPATCHED',
        },
      ]);
      expect(supplierRows.intents[1]?.contextData).toEqual({
        returnRequestId: requested.aggregateId,
      });
      expect(supplierRows.dedupe).toMatchObject([{ seenCount: 2 }, { seenCount: 2 }]);
      expect(supplierRows.deliveries).toHaveLength(4);
      const suppressed = {
        status: 'SUPPRESSED',
        suppressionReason: 'PREFERENCE_OPT_OUT',
        attemptCount: 0,
      };
      for (const { id: intentId, ruleKey } of supplierRows.intents) {
        expect(supplierRows.deliveries).toContainEqual(
          expect.objectContaining({ intentId, userId, ...suppressed }),
        );
        expect(supplierRows.deliveries).toContainEqual(
          expect.objectContaining({
            intentId,
            userId: seller,
            ...(ruleKey === supplierRule ? { status: 'SENT', attemptCount: 1 } : suppressed),
          }),
        );
      }
      expect(supplierRows.emailDeliveries).toHaveLength(4);
      for (const email of supplierRows.emailDeliveries) {
        expect(email).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
      }
      expect(supplierRows.inApp).toMatchObject([
        {
          ...subject,
          organizationId: supplier,
          userId: seller,
          ruleKey: supplierRule,
          title: 'درخواست مرجوعی لغو شد',
          body: 'خریدار درخواست را لغو کرد. پردازش این مرجوعی را متوقف کنید.',
        },
      ]);
      const sellerPage = await asUser(supplier, seller, () => inbox.list({ limit: 2 }));
      expect(sellerPage.items.map(({ id }) => id)).toEqual([supplierRows.inApp[0]!.id]);
      expectNotDisclosed(sellerPage, [buyer, ...privateValues], { input });
      await asUser(supplier, seller, async () => {
        for (const notice of rows.inApp) {
          await expect(inbox.get(notice.id)).rejects.toMatchObject({
            code: 'NOT_FOUND',
            status: 404,
          });
        }
      });
      await asUser(buyer, userId, async () => {
        await expect(inbox.get(supplierRows.inApp[0]!.id)).rejects.toMatchObject({
          code: 'NOT_FOUND',
          status: 404,
        });
      });
      await expectPrivateMarketplaceNotices(audience, rows.inApp, supplierRows.inApp);
    },
    5 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  it(
    'persists one private inspection notice per eligible party across replay',
    async () => {
      const supplierRule = 'return.inspected-supplier';
      const audience = await marketplaceAudience(supplierRule);
      const { buyer, supplier, userId, muted, seller } = audience;
      const event = returnInspected(buyer, supplier);
      const supplierSourceId = event.eventId + ':' + supplierRule;
      const topic = SOURCE_TOPICS.marketplace;
      await publish(topic, event);
      await waitFor(supplierRule, intentFor(supplierSourceId, supplier), DELIVERY_TIMEOUT_MS, 250);
      await w.worker.tick();
      const buyerPage = await asUser(buyer, userId, () => inbox.list({ limit: 2 }));
      const sellerPage = await asUser(supplier, seller, () => inbox.list({ limit: 2 }));
      await replayAndWait(topic, supplier, event, supplierSourceId);
      await w.worker.tick();
      const queries = w.recipients.queries.filter((q) => q.correlationId === event.correlationId);
      expect(queries).toHaveLength(2);
      expect(queries).toContainEqual(
        expect.objectContaining({
          organizationId: buyer,
          roles: ['ORGANIZATION_ADMIN', 'PROCUREMENT_USER'],
        }),
      );
      expect(queries).toContainEqual(
        expect.objectContaining({
          organizationId: supplier,
          roles: ['ORGANIZATION_ADMIN', 'SUPPLIER'],
        }),
      );
      const content = {
        subjectType: 'ReturnRequest',
        subjectId: event.aggregateId,
        actionPath: '/returns/' + event.aggregateId,
        title: 'بازرسی کالای مرجوعی ثبت شد',
        body: 'برای پیگیری، صفحهٔ درخواست مرجوعی را ببینید.',
      };
      const privateValues = [
        event.payload.orderId,
        event.payload.returnShipmentId,
        event.payload.reportDocumentId!,
        event.payload.inspectedAt,
        'PRIVATE-RETURN-LINE',
        'PRIVATE-PRODUCT',
      ];
      for (const {
        organizationId,
        recipient,
        suppressed,
        ruleKey,
        sourceEventId,
        page,
        other,
        otherPage,
      } of [
        {
          organizationId: buyer,
          recipient: userId,
          suppressed: muted,
          ruleKey: 'return.inspected',
          sourceEventId: event.eventId,
          page: buyerPage,
          other: supplier,
          otherPage: sellerPage,
        },
        {
          organizationId: supplier,
          recipient: seller,
          suppressed: userId,
          ruleKey: supplierRule,
          sourceEventId: supplierSourceId,
          page: sellerPage,
          other: buyer,
          otherPage: buyerPage,
        },
      ]) {
        expect(page.items).toMatchObject([{ ...content, ruleKey }]);
        expectNotDisclosed(page, [other, ...privateValues], { input: event.payload });
        const notice = page.items[0]!;
        expect([notice.title, notice.body].join(' ')).not.toMatch(/بازپرداخت|استرداد|بازگشت وجه/);
        const rows = await rowsFor(w.prisma, organizationId);
        expect(rows.intents).toMatchObject([{ sourceEventId, ruleKey, status: 'DISPATCHED' }]);
        expect(rows.intents[0]?.contextData).toEqual({ returnRequestId: event.aggregateId });
        expect(rows.dedupe).toMatchObject([{ seenCount: 2 }]);
        expect(rows.deliveries).toHaveLength(2);
        expect(rows.deliveries).toContainEqual(
          expect.objectContaining({ userId: recipient, status: 'SENT', attemptCount: 1 }),
        );
        expect(rows.deliveries).toContainEqual(
          expect.objectContaining({
            userId: suppressed,
            status: 'SUPPRESSED',
            attemptCount: 0,
            suppressionReason: 'PREFERENCE_OPT_OUT',
          }),
        );
        expect(rows.emailDeliveries).toHaveLength(2);
        for (const email of rows.emailDeliveries) {
          expect(email).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
        }
        expect(rows.inApp).toMatchObject([
          { ...content, id: notice.id, organizationId, userId: recipient, ruleKey },
        ]);
        await asUser(organizationId, recipient, async () => {
          expect(await inbox.list({ limit: 2 })).toEqual(page);
          expect(await inbox.get(notice.id)).toEqual(notice);
          await expect(inbox.get(otherPage.items[0]!.id)).rejects.toMatchObject({
            code: 'NOT_FOUND',
            status: 404,
          });
        });
      }
      await expectPrivateMarketplaceNotices(audience, buyerPage.items, sellerPage.items);
    },
    2 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  it(
    'delivers one private reward notice after broker replay and hides it when rewards are disabled',
    async () => {
      const organizationId = 'ORG_' + ulid();
      organizations.push(organizationId);
      const userId = newUserId();
      const other = newUserId();
      const event = rewardGranted(organizationId, userId);
      w.recipients.answers.set(organizationId, [
        { userId: other, role: 'ORGANIZATION_ADMIN' },
        { userId, role: 'DRIVER' },
      ]);
      await optIntoRule(organizationId, userId, 'reward.granted');
      await optIntoRule(organizationId, other, 'reward.granted');

      const disabled = wire(silentLogger, {}, parts, w.prisma);
      await expect(deliver(disabled, event, SOURCE_TOPICS.economic)).resolves.toBe('SKIPPED');
      expect((await rowsFor(w.prisma, organizationId)).intents).toHaveLength(0);

      await publish(SOURCE_TOPICS.economic, event);
      await waitFor(
        'grant intent',
        intentFor(event.eventId, organizationId),
        DELIVERY_TIMEOUT_MS,
        250,
      );
      await disabled.worker.tick();
      expect((await rowsFor(w.prisma, organizationId)).intents).toMatchObject([
        { status: 'PENDING' },
      ]);
      await w.worker.tick();
      await replayAndWait(SOURCE_TOPICS.economic, organizationId, event);
      await w.worker.tick();
      const rows = await rowsFor(w.prisma, organizationId);
      expect(rows.intents).toHaveLength(1);
      expect(rows.intents[0]?.contextData).toEqual({});
      expect(rows.resolutions).toMatchObject([{ userId, emailSnapshot: null }]);
      expect(rows.deliveries).toMatchObject([{ userId, status: 'SENT', attemptCount: 1 }]);
      expect(rows.emailDeliveries).toMatchObject([
        { userId, status: 'SUPPRESSED', attemptCount: 0 },
      ]);
      expect(rows.inApp).toMatchObject([{ organizationId, userId }]);
      const page = await asUser(organizationId, userId, () => inbox.list({ limit: 2 }));
      expect(page.items).toMatchObject([
        {
          ruleKey: 'reward.granted',
          actionPath: '/rewards',
          subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
          title: 'پاداش تازه‌ای برای شما ثبت شد',
          body: 'برای بررسی جزئیات، به بخش پاداش‌ها بروید.',
        },
      ]);
      expectNotDisclosed(
        page,
        [userId, event.aggregateId, /\b98765\b/, /\b45678901\b/, 'IRR', 'private-reference'],
        { input: event.payload },
      );
      await expectPrivateRewards(organizationId, userId, other, page.items);
    },
    2 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  it.each([
    {
      ruleKey: 'reward.rule-changed',
      createVersion: undefined,
      terms: ['ORDER_COMPLETED', 'private-value'],
    },
    {
      ruleKey: 'reward.participation-rule-changed',
      createVersion: participationRuleChanged,
      terms: ['ORDER_COMPLETED'],
    },
    {
      ruleKey: 'reward.recognition-rule-changed',
      createVersion: recognitionRuleChanged,
      terms: privateRecognitionTerms,
    },
  ])(
    'delivers one private in-app receipt per $ruleKey change across broker replays',
    async ({ ruleKey, createVersion, terms }) => {
      const organizationId = 'ORG_' + ulid();
      organizations.push(organizationId);
      const userId = newUserId();
      const other = newUserId();
      w.recipients.answers.set(organizationId, [
        { userId: other, role: 'SYSTEM_ADMIN' },
        { userId, role: 'SYSTEM_ADMIN' },
      ]);
      await optIntoRule(organizationId, userId, ruleKey);
      await optIntoRule(organizationId, other, ruleKey);
      const ruleId = 'RWR_' + ulid();
      const changes = createVersion
        ? [1, 2].map((version) => createVersion(organizationId, userId, version))
        : [1, 2, 3].map((seq) => rewardRuleChanged(organizationId, userId, ruleId, seq));
      for (const event of changes) {
        await publish(SOURCE_TOPICS.economic, event);
        await waitFor(
          'rule change intent',
          intentFor(event.eventId, organizationId),
          DELIVERY_TIMEOUT_MS,
          250,
        );
        await w.worker.tick();
        await replayAndWait(SOURCE_TOPICS.economic, organizationId, event);
        await w.worker.tick();
      }

      const rows = await rowsFor(w.prisma, organizationId);
      expect(rows.intents).toHaveLength(changes.length);
      expect(rows.inApp).toHaveLength(changes.length);
      expect(rows.resolutions).toHaveLength(changes.length);
      expect(rows.emailDeliveries).toHaveLength(changes.length);
      for (const event of changes) {
        const intent = rows.intents.find((row) => row.sourceEventId === event.eventId);
        expect(intent?.contextData).toEqual(
          createVersion ? {} : { notice: 'DRAFT_' + event.payload.change },
        );
        const recipient = { userId, intentId: intent!.id };
        expect(rows.resolutions).toContainEqual(
          expect.objectContaining({ ...recipient, emailSnapshot: null }),
        );
        expect(rows.emailDeliveries).toContainEqual(
          expect.objectContaining({ ...recipient, status: 'SUPPRESSED', attemptCount: 0 }),
        );
        expect(rows.inApp).toContainEqual(expect.objectContaining({ ...recipient, ruleKey }));
      }
      const page = await asUser(organizationId, userId, () =>
        inbox.list({ limit: changes.length + 1 }),
      );
      expect(page.items).toHaveLength(changes.length);
      expectNotDisclosed(
        page,
        [
          userId,
          ...new Set(changes.map(({ payload }) => payload.ruleId)),
          'private-label',
          ...terms,
          /\b98765\b/,
          /\b76543\b/,
        ],
        {
          input: changes,
        },
      );
      await expectPrivateRewards(organizationId, userId, other, page.items);
    },
    6 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  const levelRuleKey = 'reward.level-changed';

  it(
    'delivers each level transition privately once across broker replays, even for equal labels',
    async () => {
      const organizationId = 'ORG_' + ulid();
      organizations.push(organizationId);
      const userId = newUserId();
      const other = newUserId();
      w.recipients.answers.set(organizationId, [
        { userId: other, role: 'ORGANIZATION_ADMIN' },
        { userId, role: 'DRIVER' },
      ]);
      await optIntoRule(organizationId, userId, levelRuleKey);
      await optIntoRule(organizationId, other, levelRuleKey);
      const first = rewardLevelChanged(organizationId, userId, null, 'private-first', 1);
      const next = rewardLevelChanged(organizationId, userId, 'private-first', 'private-next', 2);
      const sameName = rewardLevelChanged(
        organizationId,
        userId,
        'private-next',
        'private-next',
        3,
      );
      const transitions = [first, next, sameName];
      for (const event of transitions) {
        await publish(SOURCE_TOPICS.economic, event);
        await waitFor(
          'level intent',
          intentFor(event.eventId, organizationId),
          DELIVERY_TIMEOUT_MS,
          250,
        );
        await w.worker.tick();
        await replayAndWait(SOURCE_TOPICS.economic, organizationId, event);
        await w.worker.tick();
      }

      const rows = await rowsFor(w.prisma, organizationId);
      expect(rows.intents).toHaveLength(transitions.length);
      expect(rows.deliveries).toHaveLength(transitions.length);
      expect(rows.inApp).toHaveLength(transitions.length);
      expect(rows.resolutions).toHaveLength(transitions.length);
      expect(rows.emailDeliveries).toHaveLength(transitions.length);
      for (const event of transitions) {
        const intent = rows.intents.find((row) => row.sourceEventId === event.eventId);
        expect(intent?.contextData).toEqual({});
        const recipient = { userId, intentId: intent!.id };
        expect(rows.resolutions).toContainEqual(
          expect.objectContaining({ ...recipient, emailSnapshot: null }),
        );
        expect(rows.deliveries).toContainEqual(
          expect.objectContaining({ ...recipient, status: 'SENT', attemptCount: 1 }),
        );
        expect(rows.emailDeliveries).toContainEqual(
          expect.objectContaining({ ...recipient, status: 'SUPPRESSED', attemptCount: 0 }),
        );
        expect(rows.inApp).toContainEqual(expect.objectContaining(recipient));
      }
      const page = await asUser(organizationId, userId, () =>
        inbox.list({ limit: transitions.length + 1 }),
      );
      expect(page.items).toHaveLength(transitions.length);
      for (const item of page.items) {
        expect(item).toMatchObject({
          ruleKey: levelRuleKey,
          actionPath: '/rewards',
          title: 'سطح مشارکت شما تغییر کرد',
          body: 'برای بررسی جزئیات، به بخش پاداش‌ها بروید.',
          subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
      }
      expectNotDisclosed(
        page,
        [userId, first.aggregateId, /\b98765\b/, 'private-first', 'private-next'],
        { input: next },
      );
      await asUser(organizationId, other, async () => {
        expect((await inbox.list({ limit: 3 })).items).toHaveLength(0);
        await expect(inbox.get(page.items[0]!.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      });
    },
    6 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  it(
    'rejects malformed or cross-tenant level changes and honours withdrawal before dispatch',
    async () => {
      const organizationId = 'ORG_' + ulid();
      const foreign = 'ORG_' + ulid();
      const userId = newUserId();
      for (const tenant of [organizationId, foreign]) {
        organizations.push(tenant);
        w.recipients.answers.set(tenant, [{ userId, role: 'DRIVER' }]);
        await optIntoRule(tenant, userId, levelRuleKey);
      }
      // A valid record on the same partition fences the preceding rejected records.
      for (const event of [
        rewardLevelChanged(organizationId, userId, null, ' ', 1),
        rewardLevelChanged(organizationId, userId, ' ', 'level', 2),
        { ...rewardLevelChanged(organizationId, userId, null, 'level', 3), tenantId: foreign },
      ]) {
        await publish(SOURCE_TOPICS.economic, event);
      }
      const valid = rewardLevelChanged(organizationId, userId, 'level', 'level', 4);
      await publish(SOURCE_TOPICS.economic, valid);
      await waitFor(
        'pending level intent',
        intentFor(valid.eventId, organizationId),
        DELIVERY_TIMEOUT_MS,
        250,
      );
      const result = await runUnscoped('withdraw scoped level consent before resolution', () =>
        w.prisma.client.notificationPreference.updateMany({
          where: {
            organizationId,
            userId,
            scope: 'RULE',
            scopeKey: levelRuleKey,
            channel: 'IN_APP',
          },
          data: { enabled: false },
        }),
      );
      expect(result.count).toBe(1);
      await w.worker.tick();
      const rows = await rowsFor(w.prisma, organizationId);
      expect(rows.intents).toMatchObject([{ sourceEventId: valid.eventId }]);
      expect(rows.deliveries).toMatchObject([
        { userId, status: 'SUPPRESSED', suppressionReason: 'PREFERENCE_OPT_OUT', attemptCount: 0 },
      ]);
      expect(rows.emailDeliveries).toMatchObject([
        { userId, status: 'SUPPRESSED', attemptCount: 0 },
      ]);
      expect(rows.inApp).toHaveLength(0);
      const other = await rowsFor(w.prisma, foreign);
      expect(other.intents).toHaveLength(0);
      expect(other.deliveries).toHaveLength(0);
      expect(other.inApp).toHaveLength(0);
    },
    DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  it.each(['revoked', 'foreign', 'no consent'])(
    'suppresses a broker grant for an ineligible recipient (%s)',
    async (scenario) => {
      const organizationId = 'ORG_' + ulid();
      organizations.push(organizationId);
      const userId = newUserId();
      const event = rewardGranted(organizationId, userId);
      const other = { userId: newUserId(), role: 'DRIVER' };
      const owner = { userId, role: 'DRIVER' };
      await optIntoRule(organizationId, other.userId, 'reward.granted');
      const membershipTenant = scenario === 'foreign' ? organization() : organizationId;
      if (scenario !== 'no consent') await optIntoRule(membershipTenant, userId, 'reward.granted');
      w.recipients.answers.set(organizationId, [other]);
      w.recipients.answers.set(membershipTenant, [
        owner,
        ...(membershipTenant === organizationId ? [other] : []),
      ]);
      await publish(SOURCE_TOPICS.economic, event);
      await waitFor(
        'grant awaiting eligibility',
        intentFor(event.eventId, organizationId),
        DELIVERY_TIMEOUT_MS,
        250,
      );
      if (scenario === 'revoked') w.recipients.answers.set(organizationId, [other]);
      await w.worker.tick();
      const rows = await rowsFor(w.prisma, organizationId);
      expect(w.recipients.queries).toContainEqual(
        expect.objectContaining({ organizationId, fresh: true }),
      );
      expect(rows.inApp).toHaveLength(0);
      if (scenario === 'no consent') {
        expect(rows.deliveries).toMatchObject([
          { userId, status: 'SUPPRESSED', suppressionReason: 'PREFERENCE_OPT_OUT' },
        ]);
      } else {
        expect(rows.intents).toMatchObject([
          { status: 'SUPPRESSED', terminalReason: 'NO_ELIGIBLE_RECIPIENT' },
        ]);
        expect(rows.resolutions).toHaveLength(0);
        expect(rows.deliveries).toHaveLength(0);
      }
    },
    DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  it(
    'delivers one private wallet link per resolved hold to consenting readers of its organization',
    async () => {
      const organizationId = 'ORG_' + ulid();
      const foreign = 'ORG_' + ulid();
      organizations.push(organizationId, foreign);
      const roles = ['ORGANIZATION_ADMIN', 'UNION_ADMIN', 'SYSTEM_ADMIN'];
      const readers = roles.map((role) => ({ userId: newUserId(), role }));
      const mixed = newUserId();
      const auditor = newUserId();
      const driver = newUserId();
      const unconsented = newUserId();
      w.recipients.answers.set(organizationId, [
        ...readers,
        { userId: mixed, role: 'ORGANIZATION_ADMIN' },
        { userId: mixed, role: 'AUDITOR' },
        { userId: auditor, role: 'AUDITOR' },
        { userId: driver, role: 'DRIVER' },
        { userId: unconsented, role: 'SYSTEM_ADMIN' },
      ]);
      for (const userId of [...readers.map((reader) => reader.userId), mixed, auditor, driver]) {
        await optIntoRule(organizationId, userId, 'funds.released');
      }
      // Consent and membership in the other tenant cannot authorize a local delivery.
      w.recipients.answers.set(foreign, [{ userId: unconsented, role: 'SYSTEM_ADMIN' }]);
      await optIntoRule(foreign, unconsented, 'funds.released');

      const topic = SOURCE_TOPICS.economic;
      const transactionId = 'TXN_' + ulid();
      const events = holdNotices.map(({ resolution }, index) => ({
        ...fundsReleased(organizationId, resolution, transactionId),
        streamSeq: index + 2,
      }));
      const invalid = fundsReleased(organizationId, 'REFUNDED', transactionId);
      await expect(deliver(w, { ...invalid, tenantId: foreign }, topic)).rejects.toMatchObject({
        reason: 'TENANT_MISMATCH',
      });
      for (const patch of [{ aggregateId: 'HLD_' + ulid() }, { streamKey: 'TXN_' + ulid() }]) {
        await expect(deliver(w, { ...invalid, ...patch }, topic)).rejects.toMatchObject({
          reason: 'PAYLOAD_INVALID',
        });
      }
      for (const event of events) {
        await publish(topic, event);
        await waitFor(
          'hold intent',
          intentFor(event.eventId, organizationId),
          DELIVERY_TIMEOUT_MS,
          250,
        );
        await w.worker.tick();
        await replayAndWait(topic, organizationId, event);
        expect(w.recipients.queries).toContainEqual(
          expect.objectContaining({
            organizationId,
            roles,
            excludedRoles: ['AUDITOR'],
            fresh: true,
            correlationId: event.correlationId,
          }),
        );
      }
      await w.worker.tick();
      const rows = await rowsFor(w.prisma, organizationId);
      expect(rows.intents).toHaveLength(events.length);
      expect(new Set(rows.intents.map(({ subjectId }) => subjectId)).size).toBe(events.length);
      for (const event of events) {
        const intent = rows.intents.find(({ sourceEventId }) => sourceEventId === event.eventId);
        expect(intent).toMatchObject({
          sourcePartitionKey: transactionId,
          status: 'DISPATCHED',
          subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect(intent?.contextData).toEqual({ resolution: event.payload.resolution });
      }
      expect(rows.inApp).toHaveLength(events.length * readers.length);
      const resolved = rows.resolutions.map(({ userId }) => userId);
      for (const excluded of [mixed, auditor, driver]) expect(resolved).not.toContain(excluded);
      expect(rows.emailDeliveries).toHaveLength((readers.length + 1) * events.length);
      for (const delivery of rows.emailDeliveries) {
        expect(delivery).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
      }
      expect(await rowsFor(w.prisma, foreign)).toMatchObject({ intents: [], inApp: [] });
      for (const { userId } of readers) {
        const page = await asUser(organizationId, userId, () => inbox.list({ limit: 3 }));
        expect(page.items).toHaveLength(events.length);
        for (const { ruleKey, title, body, actionPath } of holdNotices) {
          expect(page.items).toContainEqual(
            expect.objectContaining({
              ruleKey,
              title,
              body,
              actionPath,
              subjectType: 'WalletHold',
            }),
          );
        }
        for (const { payload } of events) {
          expectNotDisclosed(page, Object.values(payload), { input: payload });
        }
      }
      for (const [tenant, userId] of [
        [organizationId, mixed],
        [organizationId, auditor],
        [organizationId, driver],
        [organizationId, unconsented],
        [foreign, readers[0]!.userId],
        [foreign, unconsented],
      ] as const) {
        await asUser(tenant, userId, async () => {
          expect((await inbox.list({ limit: 3 })).items).toEqual([]);
          await expect(inbox.get(rows.inApp[0]!.id)).rejects.toMatchObject({
            code: 'NOT_FOUND',
            status: 404,
          });
        });
      }
    },
    4 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  it(
    'keeps a reconciled simulated top-up visible once only to the opted-in administrator after replay',
    async () => {
      const organizationId = organization();
      const { user, muted } = await financeAdmins(organizationId);
      const payload = {
        organizationId,
        paymentIntentId: 'PAY_' + ulid(),
        transactionId: 'TXN_' + ulid(),
        journalId: 'JRN_' + ulid(),
        walletId: 'WAL_' + ulid(),
        amountMinor: '92001234',
        currency: 'IRR',
        provider: 'PRIVATE_PROVIDER',
        simulated: true,
        completedAt: '2026-09-17T06:00:00.000Z',
      };
      const event: EventEnvelope = {
        eventId: ulid(),
        eventName: 'PAYMENT_COMPLETED',
        eventVersion: 1,
        occurredAt: payload.completedAt,
        producer: 'economic-service',
        producerVersion: '0.1.0',
        tenantId: organizationId,
        correlationId: 'COR_' + ulid(),
        aggregateType: 'PaymentIntent',
        aggregateId: payload.paymentIntentId,
        streamKey: payload.transactionId,
        streamSeq: 1,
        payload,
      };
      await publish(SOURCE_TOPICS.economic, event);
      await waitFor('completed payment intent', intentFor(event.eventId), DELIVERY_TIMEOUT_MS, 250);
      await w.worker.tick();
      const original = await asUser(organizationId, user, () => inbox.list({ limit: 2 }));
      expect(original.items).toHaveLength(1);
      const notice = original.items[0]!;
      expect(notice).toMatchObject({
        state: 'UNREAD',
        ruleKey: 'payment.completed',
        severity: 'INFO',
        subjectType: 'PaymentIntent',
        subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
        title: 'شارژ شبیه‌سازی‌شدهٔ کیف پول انجام شد',
        body: 'برای مشاهدهٔ جزئیات، گردش کیف پول سازمان را بررسی کنید.',
        actionPath: '/wallet',
      });
      expectNotDisclosed(
        original,
        [
          payload.paymentIntentId,
          payload.transactionId,
          payload.journalId,
          payload.walletId,
          payload.amountMinor,
          payload.currency,
          payload.provider,
        ],
        { input: payload },
      );

      await replayAndWait(SOURCE_TOPICS.economic, organizationId, event);
      await w.worker.tick();
      const rows = await rowsFor(w.prisma, organizationId);
      expect(w.recipients.queries).toContainEqual(
        expect.objectContaining({
          organizationId,
          roles: ['ORGANIZATION_ADMIN'],
          correlationId: event.correlationId,
        }),
      );
      expect(rows.intents).toMatchObject([
        {
          sourceEventId: event.eventId,
          sourcePartitionKey: payload.transactionId,
          status: 'DISPATCHED',
        },
      ]);
      expect(rows.intents[0]!.contextData).toEqual({});
      expect(rows.deliveries).toHaveLength(2);
      expect(rows.deliveries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ userId: user, status: 'SENT', attemptCount: 1 }),
          expect.objectContaining({
            userId: muted,
            status: 'SUPPRESSED',
            suppressionReason: 'PREFERENCE_OPT_OUT',
          }),
        ]),
      );
      expect(rows.inApp).toMatchObject([{ id: notice.id, organizationId, userId: user }]);
      expect(rows.emailDeliveries).toHaveLength(2);
      for (const email of rows.emailDeliveries) {
        expect(email).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
      }
      await asUser(organizationId, user, async () => {
        expect(await inbox.list({ limit: 2 })).toEqual(original);
        expect(await inbox.unreadCount()).toEqual({ count: 1, capped: false });
        expect(await inbox.get(notice.id)).toEqual(notice);
      });
      for (const [tenant, actor] of [
        [organizationId, muted],
        [organization(), user],
      ] as const) {
        await asUser(tenant, actor, async () => {
          expect(await inbox.list({ limit: 2 })).toEqual({
            items: [],
            nextCursor: null,
            hasMore: false,
          });
          expect(await inbox.unreadCount()).toEqual({ count: 0, capped: false });
          await expect(inbox.get(notice.id)).rejects.toMatchObject({
            code: 'NOT_FOUND',
            status: 404,
          });
        });
      }
    },
    2 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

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
      const { user, muted } = await financeAdmins(organizationId);
      const event = refundEvents(organizationId, 'PAY_' + ulid())[kind];
      await publish(SOURCE_TOPICS.economic, event);
      await replayAndWait(SOURCE_TOPICS.economic, organizationId, event);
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

  it(
    'INSURANCE_EXPIRING reaches only the owning inbox once across replay and honors email opt-out',
    async () => {
      const foreign = organization();
      const organizationId = organization();
      const userId = newUserId();
      const assetId = `AST_${ulid()}`;
      const event = insuranceExpiring({
        organizationId,
        assetId,
        policyId: `POL_${ulid()}`,
        daysRemaining: 20,
      });
      for (const tenant of [organizationId, foreign]) {
        w.recipients.answers.set(tenant, [{ userId, role: 'FLEET_MANAGER' }]);
      }
      await runUnscoped('seed the fleet manager’s email opt-out', () =>
        w.prisma.client.notificationPreference.create({
          data: {
            id: `NPF_${ulid()}`,
            organizationId,
            userId,
            scope: 'GLOBAL',
            scopeKey: null,
            channel: 'EMAIL',
            enabled: false,
            updatedBy: userId,
          },
        }),
      );

      await publish(INSURANCE_TOPIC, event);
      const intent = await waitFor(
        'insurance expiry intent',
        intentFor(event.eventId, organizationId),
        DELIVERY_TIMEOUT_MS,
        250,
      );
      await w.worker.tick();
      const original = await asUser(organizationId, userId, () => inbox.list({ limit: 2 }));
      expect(original.items).toMatchObject([
        {
          state: 'UNREAD',
          ruleKey: 'insurance.expiring',
          subjectType: 'InsurancePolicy',
          subjectId: event.aggregateId,
          actionPath: `/assets/${assetId}`,
        },
      ]);
      const notice = original.items[0]!;

      await replayAndWait(INSURANCE_TOPIC, organizationId, event);
      await w.worker.tick();
      const rows = await rowsFor(w.prisma, organizationId);
      expect(
        w.recipients.queries.filter((query) => query.correlationId === event.correlationId),
      ).toMatchObject([{ organizationId }]);
      expect(rows.intents).toMatchObject([{ id: intent.id, status: 'DISPATCHED' }]);
      expect(rows.deliveries).toMatchObject([
        { intentId: intent.id, userId, status: 'SENT', attemptCount: 1 },
      ]);
      expect(rows.attempts).toMatchObject([
        { deliveryId: rows.deliveries[0]!.id, outcome: 'SUCCESS' },
      ]);
      expect(rows.emailDeliveries).toMatchObject([
        {
          intentId: intent.id,
          userId,
          status: 'SUPPRESSED',
          suppressionReason: 'PREFERENCE_OPT_OUT',
          attemptCount: 0,
        },
      ]);
      expect(rows.inApp).toMatchObject([{ id: notice.id, intentId: intent.id, userId }]);
      await asUser(organizationId, userId, async () => {
        expect(await inbox.list({ limit: 2 })).toEqual(original);
        expect(await inbox.get(notice.id)).toEqual(notice);
        expect(await inbox.unreadCount()).toEqual({ count: 1, capped: false });
      });
      await asUser(foreign, userId, async () => {
        expect((await inbox.list({ limit: 2 })).items).toEqual([]);
        expect(await inbox.unreadCount()).toEqual({ count: 0, capped: false });
        await expect(inbox.get(notice.id)).rejects.toMatchObject({
          code: 'NOT_FOUND',
          status: 404,
        });
      });
      expect(await rowsFor(w.prisma, foreign)).toMatchObject({
        intents: [],
        deliveries: [],
        emailDeliveries: [],
        attempts: [],
        inApp: [],
      });
    },
    2 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  it(
    'persists one recording across replays only for an opted-in reviewer in the current tenure',
    async () => {
      const organizationId = 'ORG_' + ulid();
      const foreign = 'ORG_' + ulid();
      organizations.push(organizationId, foreign);
      // A → B → A. Both messages from A refer to the same policy.
      const stale = insuranceRecorded(organizationId, 0);
      const current = { ...insuranceRecorded(organizationId, 2, stale.aggregateId), streamSeq: 2 };
      const other = insuranceRecorded(foreign, 2, stale.aggregateId);
      const { repository, recipients } = wire(
        silentLogger,
        {},
        rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules: ['insurance'] })),
        w.prisma,
      );
      const policy = {
        transferred: false,
        assetId: current.payload.assetId,
        policyId: current.aggregateId,
      };
      const worker = await policyWorker(repository, recipients, silentLogger, (tenant) =>
        Response.json(
          tenant === organizationId
            ? { ...policy, counts: true, organizationId, ownershipGeneration: 2 }
            : { transferred: false, counts: false },
        ),
      );
      const manager = newUserId();
      const muted = newUserId();
      const unsubscribed = newUserId();
      const driver = newUserId();
      recipients.answers.set(organizationId, [
        { userId: manager, role: 'FLEET_MANAGER' },
        { userId: muted, role: 'ORGANIZATION_ADMIN' },
        { userId: unsubscribed, role: 'UNION_ADMIN' },
        { userId: driver, role: 'DRIVER' },
      ]);
      recipients.answers.set(foreign, [{ userId: manager, role: 'FLEET_MANAGER' }]);
      await runUnscoped('seed isolated policy subscriptions', () =>
        w.prisma.client.notificationPreference.createMany({
          data: [
            { organizationId, userId: manager },
            { organizationId, userId: muted },
            { organizationId, userId: driver },
            { organizationId: foreign, userId: manager },
          ].map((subscriber) => ({
            ...subscriber,
            id: 'NPF_' + ulid(),
            scope: 'RULE' as const,
            scopeKey: 'insurance.recorded',
            channel: 'IN_APP' as const,
            enabled: subscriber.userId !== muted,
            updatedBy: subscriber.userId,
          })),
        }),
      );

      for (const [event, tenant] of [
        [stale, organizationId],
        [other, foreign],
        [current, organizationId],
      ] as const) {
        await publish(INSURANCE_TOPIC, event);
        await waitFor(
          'recording intent',
          intentFor(event.eventId, tenant),
          DELIVERY_TIMEOUT_MS,
          250,
        );
      }
      await worker.tick();
      await replayAndWait(INSURANCE_TOPIC, organizationId, current);
      await worker.tick();
      expect(worker.requests).toHaveLength(3);
      for (const event of [stale, other, current]) {
        expect(worker.requests).toContainEqual({
          organizationId: event.tenantId,
          correlationId: event.correlationId,
          url: `https://assets.example.invalid/v1/internal/assets/${policy.assetId}/insurance-policies/${policy.policyId}/notification-standing`,
        });
      }

      const rows = await rowsFor(w.prisma, organizationId);
      expect(rows.intents).toHaveLength(2);
      expect(rows.intents.find((row) => row.sourceEventId === stale.eventId)).toMatchObject({
        status: 'SUPPRESSED',
        terminalReason: 'NO_ELIGIBLE_RECIPIENT',
      });
      expect(rows.intents.find((row) => row.sourceEventId === current.eventId)).toMatchObject({
        status: 'DISPATCHED',
        contextData: { assetId: current.payload.assetId, ownershipGeneration: 2 },
      });
      expect(rows.inApp).toHaveLength(1);
      expect(rows.attempts).toHaveLength(1);
      expect(rows.resolutions.every((row) => row.emailSnapshot === null)).toBe(true);
      expect(rows.deliveries).toHaveLength(3);
      for (const userId of [muted, unsubscribed]) {
        expect(rows.deliveries.find((row) => row.userId === userId)).toMatchObject({
          status: 'SUPPRESSED',
          suppressionReason: 'PREFERENCE_OPT_OUT',
          attemptCount: 0,
        });
      }
      const page = await asUser(organizationId, manager, () => inbox.list({ limit: 2 }));
      expect(page.items).toMatchObject([
        {
          ruleKey: 'insurance.recorded',
          title: 'ثبت بیمه‌نامه در رستا',
          subjectId: current.aggregateId,
          actionPath: '/assets/AST-SEED-1',
        },
      ]);
      for (const userId of [muted, unsubscribed, driver]) {
        expect(
          (await asUser(organizationId, userId, () => inbox.list({ limit: 2 }))).items,
        ).toEqual([]);
      }
      expect((await asUser(foreign, manager, () => inbox.list({ limit: 2 }))).items).toEqual([]);
      expect(await rowsFor(w.prisma, foreign)).toMatchObject({
        intents: [{ status: 'SUPPRESSED', terminalReason: 'NO_ELIGIBLE_RECIPIENT' }],
        inApp: [],
        deliveries: [],
        attempts: [],
        resolutions: [],
      });
    },
    2 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  it.each(['review.submitted', 'offer.updated'])(
    'delivers %s once to the opted-in supplier across stream and tenant mismatches',
    async (ruleKey) => {
      const isOffer = ruleKey === 'offer.updated';
      const foreign = 'ORG_' + ulid();
      const supplier = 'ORG_' + ulid();
      organizations.push(foreign, supplier);
      const userId = newUserId();
      const muted = newUserId();
      const other = newUserId();
      const auditor = newUserId();
      w.recipients.answers.set(supplier, [
        { userId, role: 'SUPPLIER' },
        { userId: muted, role: 'ORGANIZATION_ADMIN' },
        { userId: other, role: 'PROCUREMENT_USER' },
        { userId: auditor, role: 'SUPPLIER' },
        { userId: auditor, role: 'AUDITOR' },
      ]);
      w.recipients.answers.set(foreign, [{ userId, role: 'SUPPLIER' }]);
      await optIntoRule(supplier, userId, ruleKey);
      await optIntoRule(supplier, other, ruleKey);
      await optIntoRule(supplier, auditor, ruleKey);
      await optOutOfCategory(supplier, muted, 'SUPPLIERS');
      await optIntoRule(foreign, userId, ruleKey);

      const topic = SOURCE_TOPICS.marketplace;
      const event = isOffer ? offerUpdated(supplier) : reviewSubmitted(supplier, foreign);
      await publish(topic, { ...event, eventId: ulid(), tenantId: isOffer ? foreign : supplier });
      await publish(topic, {
        ...event,
        eventId: ulid(),
        payload: isOffer
          ? { ...event.payload, offerId: 'OFR_' + ulid() }
          : { ...event.payload, orderId: 'ORD_' + ulid() },
      });
      if (isOffer) {
        await publish(topic, {
          ...event,
          eventId: ulid(),
          payload: {
            ...event.payload,
            previousStatus: 'DRAFT',
            changedFields: ['availableQuantity'],
          },
        });
      }
      await publish(topic, event);
      await waitFor(ruleKey, intentFor(event.eventId, supplier), DELIVERY_TIMEOUT_MS, 250);
      await w.worker.tick();
      await replayAndWait(topic, supplier, event);
      await w.worker.tick();

      const rows = await rowsFor(w.prisma, supplier);
      expect(rows.intents).toMatchObject([
        { sourceEventId: event.eventId, ruleKey, status: 'DISPATCHED' },
      ]);
      expect(rows.intents[0]?.contextData).toEqual(isOffer ? {} : { orderId: event.streamKey });
      expect(rows.dedupe).toMatchObject([{ seenCount: 2 }]);
      expect(rows.emailDeliveries).toHaveLength(2);
      expect(
        rows.emailDeliveries.every((row) => row.status === 'SUPPRESSED' && row.attemptCount === 0),
      ).toBe(true);
      expect(rows.attempts).toHaveLength(1);
      expect(rows.inApp).toMatchObject([{ organizationId: supplier, userId }]);
      const page = await asUser(supplier, userId, () => inbox.list({ limit: 2 }));
      const actionPath = isOffer ? '/marketplace/offers' : '/orders/' + event.streamKey;
      expect(page.items).toMatchObject([{ ruleKey, subjectId: event.aggregateId, actionPath }]);
      const withheld = isOffer
        ? [event.payload.productId, event.payload.unitPriceMinor, event.payload.updatedBy].map(
            String,
          )
        : [foreign];
      expectNotDisclosed(page, withheld, { input: event.payload });
      expect(await rowsFor(w.prisma, foreign)).toMatchObject({
        intents: [],
        inApp: [],
        attempts: [],
        emailDeliveries: [],
      });
      for (const [tenant, actor] of [
        [foreign, userId],
        [supplier, muted],
        [supplier, other],
        [supplier, auditor],
      ] as const) {
        await asUser(tenant, actor, async () => {
          expect((await inbox.list({ limit: 2 })).items).toEqual([]);
          await expect(inbox.get(page.items[0]!.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
        });
      }
    },
    2 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  it.each(supplierDecisions)(
    'delivers %s once to a consenting supplier in the affected organization only',
    async (name) => {
      const organizationId = 'ORG_' + ulid();
      const foreign = 'ORG_' + ulid();
      organizations.push(organizationId, foreign);
      const event = supplierTransition(name, { organizationId });
      const approved = name === 'SUPPLIER_QUALIFIED';
      const ruleKey = approved ? 'supplier.qualified' : 'supplier.rejected';
      const supplier = newUserId();
      const muted = newUserId();
      const foreignOptIn = newUserId();
      const auditor = newUserId();
      const buyer = newUserId();
      w.recipients.answers.set(organizationId, [
        { userId: supplier, role: 'SUPPLIER' },
        { userId: muted, role: 'ORGANIZATION_ADMIN' },
        { userId: foreignOptIn, role: 'WORKSHOP' },
        { userId: auditor, role: 'CONTRACTOR' },
        { userId: auditor, role: 'AUDITOR' },
        { userId: buyer, role: 'PROCUREMENT_USER' },
      ]);
      w.recipients.answers.set(foreign, [{ userId: supplier, role: 'SUPPLIER' }]);
      for (const userId of [supplier, auditor, buyer]) {
        await optIntoRule(organizationId, userId, ruleKey);
      }
      await optOutOfCategory(organizationId, muted, 'SUPPLIERS');
      await optIntoRule(foreign, foreignOptIn, ruleKey);
      await optIntoRule(foreign, supplier, ruleKey);

      // Same supplier partition. The valid record and both replays must advance past the mismatch.
      const topic = SOURCE_TOPICS.supplier;
      await publish(topic, { ...event, eventId: ulid(), tenantId: foreign });
      await publish(topic, event);
      await waitFor(
        'supplier decision',
        intentFor(event.eventId, organizationId),
        DELIVERY_TIMEOUT_MS,
        250,
      );
      await w.worker.tick();
      await replayAndWait(topic, organizationId, event);
      await w.worker.tick();

      const rows = await rowsFor(w.prisma, organizationId);
      expect(rows.intents).toMatchObject([
        {
          sourceEventId: event.eventId,
          sourcePartitionKey: event.streamKey,
          subjectType: 'Qualification',
          subjectId: event.aggregateId,
          ruleKey,
          status: 'DISPATCHED',
        },
      ]);
      expect(rows.intents[0]?.contextData).toEqual({ supplierId: event.streamKey });
      expect(rows.dedupe).toMatchObject([{ seenCount: 2 }]);
      expect(rows.resolutions).toHaveLength(3);
      expect(rows.resolutions.every((row) => row.emailSnapshot === null)).toBe(true);
      expect(rows.emailDeliveries).toHaveLength(3);
      expect(rows.emailDeliveries.every((row) => row.status === 'SUPPRESSED')).toBe(true);
      expect(rows.deliveries).toHaveLength(3);
      expect(rows.deliveries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ userId: supplier, status: 'SENT' }),
          ...[muted, foreignOptIn].map((userId) =>
            expect.objectContaining({
              userId,
              status: 'SUPPRESSED',
              suppressionReason: 'PREFERENCE_OPT_OUT',
              attemptCount: 0,
            }),
          ),
        ]),
      );
      expect(rows.attempts).toHaveLength(1);
      expect(rows.inApp).toHaveLength(1);
      const page = await asUser(organizationId, supplier, () => inbox.list({ limit: 2 }));
      expect(page.items).toMatchObject([
        {
          ruleKey,
          subjectId: event.aggregateId,
          title: approved
            ? 'درخواست احراز صلاحیت تأمین‌کننده تأیید شد'
            : 'درخواست احراز صلاحیت تأمین‌کننده رد شد',
          actionPath: '/suppliers/' + event.streamKey,
        },
      ]);
      expectNotDisclosed(
        [rows.inApp, page],
        approved
          ? [privateActor, 'GOODS_SUPPLY']
          : [privateActor, privateReason, 'WORKSHOP_SERVICE'],
        { input: event.payload },
      );
      for (const [tenant, actor] of [
        [organizationId, muted],
        [organizationId, foreignOptIn],
        [organizationId, auditor],
        [organizationId, buyer],
        [foreign, supplier],
      ] as const) {
        await asUser(tenant, actor, async () => {
          expect((await inbox.list({ limit: 2 })).items).toEqual([]);
          await expect(inbox.get(rows.inApp[0]!.id)).rejects.toMatchObject({
            code: 'NOT_FOUND',
            status: 404,
          });
        });
      }
      expect(await rowsFor(w.prisma, foreign)).toMatchObject({
        intents: [],
        dedupe: [],
        deliveries: [],
        emailDeliveries: [],
        inApp: [],
      });
    },
    2 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

  it.each(claimNotices)(
    'delivers one private $outcome claim notice per opted-in tenant reviewer across broker replays',
    async ({ outcome, makeEvent, ruleKey, title, body }) => {
      const organizationId = 'ORG_' + ulid();
      const foreign = 'ORG_' + ulid();
      organizations.push(organizationId, foreign);
      const event = makeEvent(organizationId);
      const manager = newUserId();
      const admin = newUserId();
      const muted = newUserId();
      const unsubscribed = newUserId();
      const driver = newUserId();
      w.recipients.answers.set(organizationId, [
        { userId: manager, role: 'FLEET_MANAGER' },
        { userId: admin, role: 'ORGANIZATION_ADMIN' },
        { userId: muted, role: 'UNION_ADMIN' },
        { userId: unsubscribed, role: 'FLEET_MANAGER' },
        { userId: driver, role: 'DRIVER' },
      ]);
      w.recipients.answers.set(foreign, [
        { userId: manager, role: 'FLEET_MANAGER' },
        { userId: unsubscribed, role: 'FLEET_MANAGER' },
      ]);
      await runUnscoped('seed isolated claim subscriptions', () =>
        w.prisma.client.notificationPreference.createMany({
          data: [manager, admin, muted, driver, unsubscribed].map((userId) => ({
            id: 'NPF_' + ulid(),
            organizationId: userId === unsubscribed ? foreign : organizationId,
            userId,
            scope: userId === admin ? ('CATEGORY' as const) : ('RULE' as const),
            scopeKey: userId === admin ? 'CLAIMS' : ruleKey,
            channel: 'IN_APP' as const,
            enabled: userId !== muted,
            updatedBy: userId,
          })),
        }),
      );

      // Keep all three on the same partition. The valid intent proves the consumer advanced.
      await publish(INSURANCE_TOPIC, { ...event, eventId: ulid(), tenantId: foreign });
      await publish(INSURANCE_TOPIC, {
        ...event,
        eventId: ulid(),
        payload: {
          ...event.payload,
          ...(outcome === 'REVIEW_STARTED' || outcome === 'DOCUMENT_ATTACHED'
            ? { claimId: 'invalid-claim' }
            : { [outcome === 'OPENED' ? 'claimedAmountMinor' : 'approvedAmountMinor']: 123 }),
        },
      });
      await publish(INSURANCE_TOPIC, event);
      await waitFor(
        'claim intent',
        intentFor(event.eventId, organizationId),
        DELIVERY_TIMEOUT_MS,
        250,
      );
      await w.worker.tick();
      await replayAndWait(INSURANCE_TOPIC, organizationId, event);
      await w.worker.tick();

      const rows = await rowsFor(w.prisma, organizationId);
      expect(rows.intents).toMatchObject([
        {
          sourceEventId: event.eventId,
          subjectId: event.aggregateId,
          ruleKey,
          status: 'DISPATCHED',
        },
      ]);
      expect(
        w.recipients.queries.filter((q) => q.correlationId === event.correlationId),
      ).toMatchObject([
        {
          organizationId,
          fresh: true,
          roles: ['FLEET_MANAGER', 'ORGANIZATION_ADMIN', 'UNION_ADMIN'],
        },
      ]);
      expect(rows.intents[0]?.contextData).toEqual({
        assetId: event.payload.assetId,
        ...(outcome === 'APPROVED' || outcome === 'REJECTED' ? { decision: outcome } : {}),
      });
      expect(rows.dedupe).toMatchObject([{ seenCount: 2 }]);
      expect(rows.resolutions.every((row) => row.emailSnapshot === null)).toBe(true);
      expect(rows.inApp).toHaveLength(2);
      expect(rows.attempts).toHaveLength(2);
      expect(
        rows.deliveries
          .filter((d) => d.status === 'SENT')
          .map((d) => d.userId)
          .sort(),
      ).toEqual([manager, admin].sort());
      expect(rows.emailDeliveries.every((d) => d.status === 'SUPPRESSED')).toBe(true);
      for (const userId of [manager, admin, muted, unsubscribed, driver]) {
        const page = await asUser(organizationId, userId, () => inbox.list({ limit: 2 }));
        expect(page.items).toMatchObject(
          [manager, admin].includes(userId)
            ? [
                {
                  ruleKey,
                  title,
                  body,
                  subjectId: event.aggregateId,
                  actionPath: `/assets/${event.payload.assetId}#insurance-claims`,
                },
              ]
            : [],
        );
        expectNotDisclosed(
          page,
          [
            event.payload.claimedAmountMinor,
            event.payload.approvedAmountMinor,
            event.payload.policyId,
            event.payload.notes,
            event.payload.reviewedBy,
            event.payload.documentId,
            event.payload.attachedBy,
            event.payload.decidedBy,
            event.payload.recordedBy,
            event.payload.settlementReference,
          ].filter((field): field is string => typeof field === 'string'),
          { input: event.payload },
        );
      }
      for (const userId of [manager, unsubscribed]) {
        const other = await asUser(foreign, userId, () => inbox.list({ limit: 2 }));
        expect(other.items).toEqual([]);
      }
      expect(await rowsFor(w.prisma, foreign)).toMatchObject({
        intents: [],
        deliveries: [],
        inApp: [],
      });
    },
    2 * DELIVERY_TIMEOUT_MS + GROUP_JOIN_TIMEOUT_MS,
  );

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
      eventName: 'INSURANCE_UNHANDLED',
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
