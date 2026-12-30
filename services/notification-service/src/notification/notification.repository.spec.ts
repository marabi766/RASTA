import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { parseProvinceProfile } from '@rasta/config';
import type { EventEnvelope } from '@rasta/contracts';
import {
  createSystemContext,
  EventConsumer,
  getOrganizationId,
  runWithContext,
} from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import type { ConsumerRunConfig } from 'kafkajs';
import { ulid } from 'ulid';
import { asConsumer, asUser, silentLogger } from '../../test/helpers';
import { shipmentStream } from '../../test/shipment';
import { fundsHeld, reservationNotices } from '../../test/funds-held';
import { fundsReleased, holdNotices } from '../../test/funds-released';
import { walletOpened, walletOpeningNotice } from '../../test/wallet-opened';
import { claimNotices } from '../../test/insurance-claim-opened';
import { insuranceRecorded } from '../../test/insurance-recorded';
import { offerPublished, offerUpdated } from '../../test/offer-published';
import { reviewSubmitted } from '../../test/review-submitted';
import { paymentAuthorized } from '../../test/payment-authorized';
import { purchaseOrderIssued } from '../../test/purchase-order-issued';
import { quotationEvidence, quotationSubmitted } from '../../test/quotation-submitted';
import { rfqCancelled } from '../../test/rfq-cancelled';
import { procurementDelivery, rfqIssued } from '../../test/rfq-issued';
import { inventoryDelivery, stockReleased } from '../../test/stock-released';
import { policyWorker } from '../../test/policy-worker';
import {
  disputeResolutions,
  orderCancelled,
  orderCompleted,
  orderConfirmed,
  orderCreated,
  orderDisputes,
  orderFailed,
  orderFulfilled,
  orderFundsHeld,
  orderFundsHolds,
  orderReceiptConfirmed,
  orderSettlementFailed,
  orderSettlementStarted,
} from '../../test/order-fulfilled';
import { returnAuthorization, returnDecisions, returnRejection } from '../../test/return-decisions';
import { returnInTransit } from '../../test/return-in-transit';
import { cancellationCases, returnReceipts } from '../../test/return-receipts';
import { returnInspected } from '../../test/return-inspected';
import { returnReceived } from '../../test/return-received';
import { returnResolved } from '../../test/return-resolved';
import { refundEvents } from '../../test/refund-events';
import {
  supplierDecisions,
  supplierDelivery,
  supplierTransition,
} from '../../test/supplier-suspension';
import {
  participationRuleChanged,
  recognitionRuleChanged,
  rewardLevelChanged,
  rewardRuleChanged,
} from '../../test/reward-granted';
import {
  expectPrivateSettlementNotice as expectPrivateFinanceNotice,
  settlementCompleted,
  settlementNotices,
  settlementPayeeNotice,
} from '../../test/settlement-completed';
import { Prisma, type DeliveryAttempt, type NotificationIntent } from '../generated/prisma';
import { InAppRepository } from '../api/in-app.repository';
import { NotificationApiService } from '../api/notification.service';
import type { EventPublisher } from '../events/publisher';
import { DispatcherConsumer, type ConsumerFactory } from '../intake/dispatcher.consumer';
import { decideIntake, type IntentInput } from '../intake/intake';
import { CHANNEL_DEFAULTS } from '../preferences/defaults';
import type { PrismaService } from '../prisma/prisma.service';
import { ResolutionWorker } from '../resolution/resolution.worker';
import { renderInApp } from '../rules/render';
import {
  INSPECTION_EXPIRING_RULE,
  rulesForProfile,
  subscribedTopics,
  type ActiveRules,
} from '../rules/rules';
import { LeaseLostError, NotificationRepository } from './notification.repository';

describe('quietWindowFor', () => {
  const recipient = { organizationId: 'ORG_A', userId: 'USR_1' };
  const window = { startMinute: 22 * 60, endMinute: 7 * 60, timezone: 'Asia/Tehran' };

  function lookup(row: unknown): {
    result: ReturnType<NotificationRepository['quietWindowFor']>;
    findUnique: jest.Mock;
  } {
    const findUnique = jest.fn().mockResolvedValue(row);
    const repository = new NotificationRepository({
      client: { notificationQuietHours: { findUnique } },
    } as unknown as PrismaService);
    return {
      result: repository.quietWindowFor(recipient.organizationId, recipient.userId),
      findUnique,
    };
  }

  it('reads both recipient keys and returns only the matching window', async () => {
    const { result, findUnique } = lookup({ ...recipient, ...window });
    await expect(result).resolves.toStrictEqual(window);
    expect(findUnique).toHaveBeenCalledWith({
      where: { organizationId_userId: recipient },
      select: {
        organizationId: true,
        userId: true,
        startMinute: true,
        endMinute: true,
        timezone: true,
      },
    });
  });

  it('returns null for an absent preference', async () => {
    await expect(lookup(null).result).resolves.toBeNull();
  });

  it.each([
    { ...recipient, organizationId: 'ORG_B' },
    { ...recipient, userId: 'USR_2' },
    { userId: recipient.userId },
    { organizationId: recipient.organizationId },
  ])('rejects an unconfirmed recipient %j', async (owner) => {
    await expect(lookup({ ...owner, ...window }).result).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Unexpected quiet window recipient',
    });
  });
});

const inspectionDelivery = { topic: 'rasta.insurance.v1', partition: 0 };

function inspectionEvent(organizationId: string, assetId: string): EventEnvelope {
  return {
    eventId: ulid(),
    eventName: 'INSPECTION_EXPIRING',
    eventVersion: 1,
    occurredAt: '2026-01-01T00:00:00.000Z',
    producer: 'asset-service',
    producerVersion: '0.1.0',
    aggregateType: 'TechnicalInspection',
    aggregateId: 'inspection-a',
    tenantId: organizationId,
    correlationId: 'correlation-a',
    payload: {
      assetId,
      inspectionId: 'inspection-a',
      organizationId,
      validTo: '2026-01-08T00:00:00.000Z',
      daysRemaining: 7,
    },
  };
}

const orderNotifications = [
  ...orderFundsHolds,
  { scenario: 'order placement', ruleKey: 'order.created', makeEvent: orderCreated },
  { scenario: 'supplier confirmation', ruleKey: 'order.confirmed', makeEvent: orderConfirmed },
  { scenario: 'fulfilment', ruleKey: 'order.fulfilled', makeEvent: orderFulfilled },
  {
    scenario: 'order completion',
    ruleKey: 'order.completed',
    makeEvent: (buyer: string, supplier: string) => orderCompleted(orderFulfilled(buyer, supplier)),
  },
  {
    scenario: 'cancellation',
    ruleKey: 'order.cancelled',
    makeEvent: (buyer: string, supplier: string): ReturnType<typeof orderCancelled> =>
      orderCancelled(orderFulfilled(buyer, supplier)),
  },
  { scenario: 'funding failure', ruleKey: 'order.failed', makeEvent: orderFailed },
  {
    scenario: 'settlement start',
    ruleKey: 'order.settlement-started',
    makeEvent: orderSettlementStarted,
  },
  {
    scenario: 'settlement failure',
    ruleKey: 'order.settlement-failed',
    makeEvent: orderSettlementFailed,
  },
  ...orderDisputes,
  ...disputeResolutions,
  ...returnDecisions,
  { scenario: 'return in transit', ruleKey: 'return.in-transit', makeEvent: returnInTransit },
  { scenario: 'return receipt', ruleKey: 'return.received', makeEvent: returnReceived },
  { scenario: 'return inspection', ruleKey: 'return.inspected', makeEvent: returnInspected },
  { scenario: 'physical return resolution', ruleKey: 'return.resolved', makeEvent: returnResolved },
];

const rewardRules = rulesForProfile(
  parseProvinceProfile({ provinceId: 'example', modules: ['rewards'] }),
);
const economicSource = { topic: 'rasta.economic.v1', partition: 0 };
const marketplaceSource = { topic: 'rasta.marketplace.v1', partition: 0 };
const financeRules = rulesForProfile(
  parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
);

describe('notification dedupe window', () => {
  const dayMs = 86_400_000;
  const start = Date.parse('2026-03-07T12:00:00Z');

  function intent(id: string): IntentInput {
    return {
      id,
      organizationId: 'org-a',
      sourceEventId: `event-${id}`,
      sourceEventName: 'INSPECTION_EXPIRING',
      sourceTopic: 'rasta.insurance.v1',
      sourcePartitionKey: 'inspection-a',
      sourceStreamSeq: null,
      occurredAt: new Date(start),
      correlationId: 'correlation-a',
      causationId: null,
      ruleKey: 'inspection.expiring',
      templateKey: 'inspection.expiring.in-app',
      severity: 'WARNING',
      classification: 'ROUTINE',
      subjectType: 'TechnicalInspection',
      subjectId: 'inspection-a',
      dedupeKey: 'a'.repeat(64),
      contextData: { assetId: 'AST_1', validTo: '2026-03-14', daysRemaining: 7 },
      droppedContextKeys: [],
    };
  }

  function dedupeRepository(
    db: DatabaseSync,
    now: () => number,
    result: (row: Prisma.NotificationIntentCreateInput) => unknown = (row) => row,
  ): { repository: NotificationRepository; create: jest.Mock } {
    db.function('now', now);
    db.exec(`
      CREATE TABLE processed_event (event_id, consumer_name, PRIMARY KEY (event_id, consumer_name));
      CREATE TABLE notification_intent (
        id TEXT PRIMARY KEY, organization_id, source_topic, source_partition_key,
        subject_id, source_stream_seq, status, terminal_reason, next_resolution_at,
        source_event_id UNIQUE, source_event_name, rule_key, subject_type, context_data
      );
      CREATE TABLE notification_dedupe (
        dedupe_key TEXT PRIMARY KEY, organization_id, intent_id,
        first_seen_at, last_seen_at, seen_count, expires_at
      );
    `);
    const tx = {
      notificationIntent: {
        findMany({ where, take }: { where: Record<string, string>; take: number }) {
          expect(where.organizationId).toBe(getOrganizationId());
          return db
            .prepare(
              `
            SELECT source_event_id AS sourceEventId, source_event_name AS sourceEventName,
                   source_stream_seq AS sourceStreamSeq, status, terminal_reason AS terminalReason,
                   context_data AS contextData
            FROM notification_intent
            WHERE organization_id = ? AND source_topic = ? AND source_partition_key = ?
              AND subject_type = ? AND subject_id = ? AND rule_key = ?
            ORDER BY source_stream_seq ASC LIMIT ?
          `,
            )
            .all(
              where.organizationId!,
              where.sourceTopic!,
              where.sourcePartitionKey!,
              where.subjectType!,
              where.subjectId!,
              where.ruleKey!,
              take,
            )
            .map((row) => ({
              ...row,
              sourceStreamSeq: BigInt(String(row.sourceStreamSeq)),
              contextData: JSON.parse(String(row.contextData)) as unknown,
            }));
        },
        create: jest.fn(({ data }: { data: Prisma.NotificationIntentCreateInput }) => {
          // Persist before returning so a bad result must roll back the insert too.
          db.prepare(
            'INSERT INTO notification_intent VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          ).run(
            data.id,
            data.organizationId,
            data.sourceTopic,
            data.sourcePartitionKey,
            data.subjectId,
            data.sourceStreamSeq ?? null,
            data.status ?? 'PENDING',
            data.terminalReason ?? null,
            data.nextResolutionAt?.toString() ?? null,
            data.sourceEventId,
            data.sourceEventName,
            data.ruleKey,
            data.subjectType,
            JSON.stringify(data.contextData),
          );
          return result({ terminalReason: null, ...data });
        }),
      },
      $queryRaw(
        strings: TemplateStringsArray,
        ...values: (string | number | Date)[]
      ): Record<string, SQLOutputValue>[] {
        // SQLite transactions here run serially. PostgreSQL exercises actual lock contention.
        if (strings[0]?.includes('pg_advisory_xact_lock')) {
          expect(JSON.parse(String(values[0]))).toEqual([
            'shipment.cursor',
            getOrganizationId(),
            expect.stringMatching(/^SHP_/),
          ]);
          return [];
        }
        // Execute the repository SQL with SQLite timestamps in milliseconds.
        const sql = strings
          .join('?')
          .replace("INTERVAL '24 hours'", String(dayMs))
          .replace('GREATEST(', 'max(');
        return db.prepare(sql).all(...values.map((v) => (v instanceof Date ? v.getTime() : v)));
      },
    };
    const prisma = {
      async transaction(work: (client: typeof tx) => Promise<unknown>): Promise<unknown> {
        db.exec('BEGIN');
        try {
          const result = await work(tx);
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    } as unknown as PrismaService;
    return { repository: new NotificationRepository(prisma), create: tx.notificationIntent.create };
  }

  it('stores one intent per policy tenure across exact and regenerated deliveries', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { repository, create } = dedupeRepository(db, () => start);
      const organizationId = 'ORG_' + ulid();
      const first = insuranceRecorded(organizationId, 0);
      const returned = { ...insuranceRecorded(organizationId, 2, first.aggregateId), streamSeq: 2 };
      const ingest = async (event: EventEnvelope): Promise<string> => {
        const decision = decideIntake(event, inspectionDelivery);
        if (decision.kind !== 'INTENT') throw new Error('Expected a policy recording intent');
        return (await repository.ingest(decision.intent, 1)).kind;
      };
      expect(await ingest(first)).toBe('CREATED');
      expect(await ingest(first)).toBe('DUPLICATE_EVENT');
      expect(await ingest({ ...first, eventId: ulid() })).toBe('DEDUPED');
      expect(await ingest(returned)).toBe('CREATED');
      expect(await ingest({ ...returned, eventId: ulid() })).toBe('DEDUPED');
      expect(create.mock.calls.map(([{ data }]) => data.sourceEventId)).toEqual([
        first.eventId,
        returned.eventId,
      ]);
    } finally {
      db.close();
    }
  });

  it.each(claimNotices)('deduplicates $outcome claim replays', async ({ makeEvent }) => {
    const db = new DatabaseSync(':memory:');
    try {
      const { repository, create } = dedupeRepository(db, () => start);
      const event = makeEvent('ORG_' + ulid());
      const ingest = async (envelope: EventEnvelope): Promise<string> => {
        const decision = decideIntake(envelope, inspectionDelivery);
        if (decision.kind !== 'INTENT') throw new Error('Expected a claim intent');
        return (await repository.ingest(decision.intent, 1)).kind;
      };
      expect(await ingest(event)).toBe('CREATED');
      expect(await ingest(event)).toBe('DUPLICATE_EVENT');
      expect(await ingest({ ...event, eventId: ulid() })).toBe('DEDUPED');
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it('retries a rolled-back payee receipt without duplicating the payer receipt', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const payer = 'ORG-ONE';
      const payee = 'ORG-TWO';
      const event = settlementCompleted(payer, payee);
      const failure = new Error('Temporary payee write failure');
      let failOnce = true;
      const { repository, create } = dedupeRepository(
        db,
        () => start,
        (row) => {
          expect(getOrganizationId()).toBe(row.organizationId);
          if (row.organizationId === payee && failOnce) {
            failOnce = false;
            throw failure;
          }
          return row;
        },
      );
      const consumer = partsConsumer(repository);
      const context = createSystemContext({
        organizationId: payer,
        callerService: event.producer,
        correlationId: event.correlationId,
      });
      const source = { ...economicSource, key: event.streamKey };
      const retry = { ...source, topic: source.topic + '.retry' };
      const stored = db.prepare('SELECT id FROM notification_intent WHERE organization_id = ?');
      await expect(consumer.handle(event, source)).rejects.toMatchObject({
        reason: 'TENANT_MISMATCH',
      });
      await runWithContext({ ...context, organizationId: payee }, async () => {
        await expect(consumer.handle(event, source)).rejects.toMatchObject({
          reason: 'TENANT_MISMATCH',
        });
      });
      expect(create).not.toHaveBeenCalled();
      await runWithContext(context, async () => {
        await expect(consumer.handle(event, source)).rejects.toBe(failure);
        expect(getOrganizationId()).toBe(payer);
        const payerRows = stored.all(payer);
        expect(payerRows).toHaveLength(1);
        expect(stored.all(payee)).toHaveLength(0);
        await expect(consumer.handle(event, retry)).resolves.toBeUndefined();
        await expect(consumer.handle(event, retry)).resolves.toBe('SKIPPED');
        await expect(consumer.handle({ ...event, eventId: ulid() }, retry)).resolves.toBe(
          'SKIPPED',
        );
        expect(stored.all(payer)).toEqual(payerRows);
        expect(stored.all(payee)).toHaveLength(1);
        expect(stored.all('ORG-FOREIGN')).toHaveLength(0);
        expect(getOrganizationId()).toBe(payer);
      });
    } finally {
      db.close();
    }
  });

  async function ingestFinance(
    repository: NotificationRepository,
    envelope: EventEnvelope,
  ): Promise<string> {
    const decision = decideIntake(envelope, economicSource, financeRules);
    if (decision.kind !== 'INTENT') throw new Error('Expected a finance intent');
    return (await repository.ingest(decision.intent, 1)).kind;
  }

  const payerEvents = [
    ...settlementNotices.map(({ createEvent }) => createEvent('ORG-ONE', 'ORG-TWO')),
    walletOpened('ORG-ONE'),
    ...reservationNotices.map(({ createEvent }) => createEvent('ORG-ONE')),
    fundsReleased('ORG-ONE', 'REFUNDED'),
    paymentAuthorized('ORG-ONE'),
  ];
  it.each(payerEvents)('keeps one $eventName intent on both replays ($#)', async (event) => {
    const db = new DatabaseSync(':memory:');
    try {
      const { repository, create } = dedupeRepository(db, () => start);
      const ingest = (envelope: EventEnvelope): Promise<string> =>
        ingestFinance(repository, envelope);
      await expect(ingest({ ...event, streamKey: 'TXN_' + ulid() })).rejects.toMatchObject({
        reason: 'PAYLOAD_INVALID',
      });
      expect(create).not.toHaveBeenCalled();
      expect(await ingest(event)).toBe('CREATED');
      expect(await ingest(event)).toBe('DUPLICATE_EVENT');
      expect(await ingest({ ...event, eventId: ulid() })).toBe('DEDUPED');
      expect(create).toHaveBeenCalledTimes(1);
      expect(
        db
          .prepare('SELECT subject_id FROM notification_intent WHERE organization_id = ?')
          .all('ORG-ONE'),
      ).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it.each([
    ['refunded', 'بازپرداخت شبیه‌سازی‌شده انجام شد'],
    ['declined', 'بازپرداخت شبیه‌سازی‌شده ناموفق بود'],
  ] as const)(
    'keeps the PAY_ hold notice neutral and separate from the %s outcome on replay',
    async (outcome, paymentTitle) => {
      const db = new DatabaseSync(':memory:');
      try {
        const { repository, create } = dedupeRepository(db, () => start);
        const organizationId = 'ORG-ONE';
        const notice = holdNotices.find(({ resolution }) => resolution === 'REFUNDED')!;
        const hold = notice.createEvent(organizationId);
        expect(hold.payload.reference).toMatch(/^PAY_/);
        const payment = refundEvents(organizationId, hold.payload.reference!)[outcome];
        payment.payload.walletId = hold.payload.walletId;
        payment.payload.amountMinor = hold.payload.amountMinor;
        const notices = [
          { event: hold, title: notice.title, context: { resolution: 'REFUNDED' } },
          { event: payment, title: paymentTitle, context: {} },
        ];
        // The payment and wallet hold travel on different streams.
        if (outcome === 'declined') notices.reverse();
        for (const { event, title, context } of notices) {
          await expect(
            ingestFinance(repository, { ...event, tenantId: 'ORG-TWO' }),
          ).rejects.toMatchObject({
            reason: 'TENANT_MISMATCH',
          });
          const decision = decideIntake(event, economicSource, financeRules);
          if (decision.kind !== 'INTENT') throw new Error('Expected a finance intent');
          expect(decision.intent.contextData).toEqual(context);
          const rendered = renderInApp(decision.rule.template, decision.intent.contextData);
          expect(rendered).toMatchObject({ title, actionPath: '/wallet' });
          expectPrivateFinanceNotice(rendered, hold);
          expect((await repository.ingest(decision.intent, 1)).kind).toBe('CREATED');
        }
        for (const { event } of notices) {
          expect(await ingestFinance(repository, event)).toBe('DUPLICATE_EVENT');
          expect(await ingestFinance(repository, { ...event, eventId: ulid() })).toBe('DEDUPED');
        }
        expect(create).toHaveBeenCalledTimes(2);
      } finally {
        db.close();
      }
    },
  );

  it('discards a late reservation only for the hold that was already released', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { repository } = dedupeRepository(db, () => start);
      const transactionId = 'TXN_' + ulid();
      const held = fundsHeld('ORG-ONE', 'TRANSACTION', transactionId);
      const released = fundsReleased('ORG-ONE', 'RELEASED', transactionId);
      released.aggregateId = held.aggregateId;
      released.payload.holdId = held.aggregateId;
      released.payload.walletId = held.payload.walletId!;
      expect(await ingestFinance(repository, released)).toBe('CREATED');
      expect(await ingestFinance(repository, held)).toBe('DISCARDED_STALE');
      const other = fundsHeld('ORG-ONE', 'PAYMENT_REFUND', transactionId);
      expect(await ingestFinance(repository, other)).toBe('CREATED');
    } finally {
      db.close();
    }
  });

  it.each([
    {
      makeEvent: offerPublished,
      bucket: 'version',
      nextSeq: 2,
      next: { version: 2, availableQuantity: 1 },
    },
    // After republishing at sequence 3 the same price version can become unavailable again.
    {
      makeEvent: offerUpdated,
      bucket: 'stream sequence',
      nextSeq: 4,
      next: { status: 'WITHDRAWN' },
    },
  ])(
    'recovers a failed offer write and stores one intent per $bucket',
    async ({ makeEvent, nextSeq, next }) => {
      const db = new DatabaseSync(':memory:');
      try {
        const failure = new Error('Temporary offer write failure');
        const persist = jest
          .fn((row: Prisma.NotificationIntentCreateInput) => row)
          .mockImplementationOnce(() => {
            throw failure;
          });
        const { repository } = dedupeRepository(db, () => start, persist);
        const consumer = partsConsumer(repository);
        const organizationId = 'ORG_' + ulid();
        const event = makeEvent(organizationId);
        const context = createSystemContext({
          organizationId,
          callerService: event.producer,
          correlationId: event.correlationId,
        });
        const dispatch = (record: EventEnvelope, topic = marketplaceSource.topic) =>
          runWithContext(context, () =>
            consumer.handle(record, { ...marketplaceSource, topic, key: event.aggregateId }),
          );
        const retry = marketplaceSource.topic + '.retry';
        const stored = db.prepare(`
        SELECT source_topic, source_stream_seq FROM notification_intent
        WHERE organization_id = ? AND subject_id = ? AND status = 'PENDING'
        ORDER BY source_stream_seq
      `);
        await expect(dispatch(event)).rejects.toBe(failure);
        expect(stored.all(organizationId, event.aggregateId)).toHaveLength(0);
        await expect(dispatch(event, retry)).resolves.toBeUndefined();
        await expect(dispatch(event)).resolves.toBe('SKIPPED');
        await expect(dispatch({ ...event, eventId: ulid() }, retry)).resolves.toBe('SKIPPED');
        const edit = {
          ...event,
          eventId: ulid(),
          streamSeq: nextSeq,
          payload: { ...event.payload, ...next },
        };
        await expect(dispatch(edit)).resolves.toBeUndefined();
        expect(stored.all(organizationId, event.aggregateId)).toEqual([
          { source_topic: marketplaceSource.topic, source_stream_seq: event.streamSeq },
          { source_topic: marketplaceSource.topic, source_stream_seq: nextSeq },
        ]);
      } finally {
        db.close();
      }
    },
  );

  it('retries a rolled-back wallet receipt without duplicating the related order notice', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const unavailable = new Error('Temporary write failure');
      const persist = jest
        .fn((row: Prisma.NotificationIntentCreateInput) => row)
        .mockImplementationOnce(() => {
          throw unavailable;
        });
      const { repository } = dedupeRepository(db, () => start, persist);
      const consumer = partsConsumer(repository);
      const order = orderFundsHeld.makeEvent('ORG-ONE', 'ORG-TWO');
      const held = fundsHeld('ORG-ONE', 'TRANSACTION', String(order.payload.transactionId));
      const source = createSystemContext({
        organizationId: 'ORG-ONE',
        callerService: order.producer,
        correlationId: order.correlationId,
      });
      const dispatchOrder = (record: EventEnvelope) =>
        runWithContext(source, () =>
          consumer.handle(record, { ...marketplaceSource, key: order.aggregateId }),
        );
      const retry = { ...economicSource, topic: economicSource.topic + '.retry' };
      const stored = db.prepare('SELECT id FROM notification_intent WHERE organization_id = ?');
      await expect(consumer.handle(held, economicSource)).rejects.toBe(unavailable);
      expect(stored.all('ORG-ONE')).toHaveLength(0);
      await expect(dispatchOrder(order)).resolves.toBeUndefined();
      await expect(consumer.handle(held, retry)).resolves.toBeUndefined();
      await expect(dispatchOrder(order)).resolves.toBe('SKIPPED');
      await expect(dispatchOrder({ ...order, eventId: ulid() })).resolves.toBe('SKIPPED');
      await expect(consumer.handle(held, economicSource)).resolves.toBe('SKIPPED');
      await expect(consumer.handle({ ...held, eventId: ulid() }, economicSource)).resolves.toBe(
        'SKIPPED',
      );
      expect(stored.all('ORG-ONE')).toHaveLength(2);
      expect(stored.all('ORG-TWO')).toHaveLength(1);
      const committed = persist.mock.results.filter(({ type }) => type === 'return');
      expect(committed.map(({ value }) => value)).toMatchObject([
        {
          organizationId: 'ORG-ONE',
          ruleKey: 'order.funds-held',
          contextData: { orderId: order.aggregateId, status: 'FUNDS_HELD' },
        },
        {
          organizationId: 'ORG-TWO',
          ruleKey: 'order.funds-held-supplier',
          contextData: { orderId: order.aggregateId },
        },
        { organizationId: 'ORG-ONE', ruleKey: 'funds.held', sourceTopic: economicSource.topic },
      ]);
    } finally {
      db.close();
    }
  });

  it('retains both released holds on one transaction even when the later one arrives first', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { repository } = dedupeRepository(db, () => start);
      const transactionId = 'TXN_' + ulid();
      const first = fundsReleased('ORG-ONE', 'RELEASED', transactionId);
      const later = { ...fundsReleased('ORG-ONE', 'RELEASED', transactionId), streamSeq: 3 };
      later.payload.walletId = first.payload.walletId!;
      for (const event of [later, first]) {
        expect(await ingestFinance(repository, event)).toBe('CREATED');
        expect(await ingestFinance(repository, event)).toBe('DUPLICATE_EVENT');
        expect(await ingestFinance(repository, { ...event, eventId: ulid() })).toBe('DEDUPED');
      }
      const rows = db
        .prepare(
          'SELECT DISTINCT subject_id FROM notification_intent WHERE organization_id = ? AND source_partition_key = ? AND status = ?',
        )
        .all('ORG-ONE', transactionId, 'PENDING');
      expect(rows).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it('keeps draft edits and immutable rule versions distinct across both replay forms', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { repository, create } = dedupeRepository(db, () => start);
      const ruleId = 'RWR_' + ulid();
      const versions = [
        participationRuleChanged('ORG-ONE', 'USR-ONE', 2),
        recognitionRuleChanged('ORG-ONE', 'USR-ONE', 2),
      ];
      const changes = [
        ...[1, 2, 3].map((seq) => rewardRuleChanged('ORG-ONE', 'USR-ONE', ruleId, seq)),
        participationRuleChanged('ORG-ONE', 'USR-ONE', 1),
        recognitionRuleChanged('ORG-ONE', 'USR-ONE', 1),
        ...versions,
      ];
      const ingest = async (event: EventEnvelope, delivery = economicSource): Promise<string> => {
        const decision = decideIntake(event, delivery, rewardRules);
        if (decision.kind !== 'INTENT') throw new Error('Expected a rule receipt');
        return (await repository.ingest(decision.intent, 1)).kind;
      };
      const retry = { ...economicSource, topic: economicSource.topic + '.retry' };
      for (const event of changes) {
        expect(await ingest(event)).toBe('CREATED');
        expect(await ingest(event, retry)).toBe('DUPLICATE_EVENT');
        expect(await ingest({ ...event, eventId: ulid() }, retry)).toBe('DEDUPED');
      }
      for (const event of versions) {
        expect(await ingest({ ...event, eventId: ulid(), streamSeq: 2 })).toBe('DEDUPED');
      }
      expect(create.mock.calls.map(([{ data }]) => data.sourceEventId)).toEqual(
        changes.map(({ eventId }) => eventId),
      );
    } finally {
      db.close();
    }
  });

  it('creates one intent for the 99 to 100 point Gold transition across both replay forms', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { repository, create } = dedupeRepository(db, () => start);
      const first = rewardLevelChanged('ORG-ONE', 'USR-ONE', null, 'Gold', 1, 99);
      const next = rewardLevelChanged('ORG-ONE', 'USR-ONE', 'Gold', 'Gold', 2, 100);
      const ingest = async (event: EventEnvelope, delivery = economicSource): Promise<string> => {
        const decision = decideIntake(event, delivery, rewardRules);
        if (decision.kind !== 'INTENT') throw new Error('Expected a level intent');
        return (await repository.ingest(decision.intent, 1)).kind;
      };
      const retry = { ...economicSource, topic: economicSource.topic + '.retry' };
      expect(await ingest(first)).toBe('CREATED');
      expect(await ingest(next)).toBe('CREATED');
      expect(await ingest(next, retry)).toBe('DUPLICATE_EVENT');
      expect(await ingest({ ...next, eventId: ulid() }, retry)).toBe('DEDUPED');
      expect(create.mock.calls.map(([{ data }]) => data.sourceEventId)).toEqual([
        first.eventId,
        next.eventId,
      ]);
    } finally {
      db.close();
    }
  });

  it.each(orderNotifications)('deduplicates $scenario replays', async ({ makeEvent }) => {
    const db = new DatabaseSync(':memory:');
    try {
      const { repository, create } = dedupeRepository(db, () => start);
      const rules = rulesForProfile(
        parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
      );
      const source = { topic: 'rasta.marketplace.v1', partition: 0 };
      const event = makeEvent('ORG-BUYER', 'ORG-SUPPLIER');
      const ingest = async (envelope: EventEnvelope): Promise<string> => {
        const decision = decideIntake(envelope, source, rules);
        if (decision.kind !== 'INTENT') throw new Error('Expected an order intent');
        return (await repository.ingest(decision.intent, 1)).kind;
      };
      expect(await ingest(event)).toBe('CREATED');
      expect(await ingest(event)).toBe('DUPLICATE_EVENT');
      expect(await ingest({ ...event, eventId: ulid() })).toBe('DEDUPED');
      expect(create).toHaveBeenCalledTimes(1);
      if (event.eventName === 'RETURN_IN_TRANSIT') {
        expect(await ingest({ ...event, eventId: ulid(), streamSeq: 4 })).toBe('DEDUPED');
        const returnRequestId = 'RET_' + ulid();
        const next = {
          ...event,
          eventId: ulid(),
          aggregateId: returnRequestId,
          streamKey: returnRequestId,
          payload: { ...event.payload, returnRequestId },
        };
        expect(await ingest(next)).toBe('CREATED');
        expect(await ingest({ ...next, eventId: ulid() })).toBe('DEDUPED');
        expect(create).toHaveBeenCalledTimes(2);
      }
      if (event.eventName === 'ORDER_DISPUTED' || event.eventName === 'ORDER_DISPUTE_RESOLVED') {
        expect(await ingest({ ...event, eventId: ulid(), streamSeq: 2 })).toBe('DEDUPED');
        const next = {
          ...event,
          eventId: ulid(),
          streamSeq: 3,
          payload: { ...event.payload, disputeId: 'DSP_' + ulid() },
        };
        expect(await ingest(next)).toBe('CREATED');
        expect(await ingest({ ...next, eventId: ulid() })).toBe('DEDUPED');
        expect(create).toHaveBeenCalledTimes(2);
      }
      if (
        event.eventName === 'ORDER_SETTLEMENT_STARTED' ||
        event.eventName === 'ORDER_SETTLEMENT_FAILED'
      ) {
        const next = { ...event, eventId: ulid(), streamSeq: 2 };
        expect(await ingest(next)).toBe('CREATED');
        expect(await ingest({ ...next, eventId: ulid() })).toBe('DEDUPED');
        expect(create).toHaveBeenCalledTimes(2);
      }
    } finally {
      db.close();
    }
  });

  it('deduplicates reservation expiries without dropping earlier expiries for the same item', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const owner = 'ORG_' + ulid();
      const event = stockReleased(owner);
      const rules = rulesForProfile(
        parseProvinceProfile({ provinceId: 'example', modules: ['inventory'] }),
      );
      const rows: Prisma.NotificationIntentCreateInput[] = [];
      const { repository } = dedupeRepository(
        db,
        () => start,
        (row) => {
          rows.push(row);
          return row;
        },
      );
      const ingest = async (envelope: EventEnvelope): Promise<string> => {
        const delivery = { ...inventoryDelivery, key: envelope.aggregateId };
        const decision = decideIntake(envelope, delivery, rules);
        if (decision.kind !== 'INTENT') throw new Error('Expected stock reservation expiry');
        return (await repository.ingest(decision.intent, 1)).kind;
      };
      expect(await ingest(event)).toBe('CREATED');
      expect(await ingest(event)).toBe('DUPLICATE_EVENT');
      expect(await ingest({ ...event, eventId: ulid() })).toBe('DEDUPED');
      const earlier = stockReleased(owner, event.aggregateId);
      expect(await ingest({ ...earlier, streamSeq: 4 })).toBe('CREATED');
      expect(rows.map((row) => row.subjectId)).toEqual([
        event.payload.reservationId,
        earlier.payload.reservationId,
      ]);

      const h = dispatchFixtures().fixture({ module: 'inventory' });
      Object.assign(h.intent, rows[0]);
      for (const recipient of h.recipients) recipient.role = 'ORGANIZATION_ADMIN';
      const optIn = {
        scope: 'RULE',
        scopeKey: 'stock-reservation.expired',
        channel: 'IN_APP',
        enabled: true,
      };
      h.preferences.push(
        { ...optIn, userId: 'one' },
        { ...optIn, userId: 'one', channel: 'EMAIL' },
        { ...optIn, userId: 'two', scope: 'GLOBAL', scopeKey: null },
      );
      await h.run();
      expect(h.inbox).toHaveBeenCalledTimes(1);
      expect(h.inbox).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            organizationId: owner,
            userId: 'one',
            ruleKey: optIn.scopeKey,
            subjectId: event.payload.reservationId,
            actionPath: '/inventory',
          }),
        ],
      });
      expect(h.commit).toHaveBeenCalledWith(
        expect.objectContaining({ inApp: 1, emailQueued: 0, emailDeferred: 0 }),
      );
    } finally {
      db.close();
    }
  });

  it('dispatches one buyer inbox entry on issuance and replay even with email opt-in', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const buyer = 'ORG_' + ulid();
      const event = purchaseOrderIssued(buyer, 'ORG_' + ulid());
      const rules = rulesForProfile(
        parseProvinceProfile({ provinceId: 'example', modules: ['procurement', 'rfq'] }),
      );
      const rows: Prisma.NotificationIntentCreateInput[] = [];
      const { repository } = dedupeRepository(
        db,
        () => start,
        (row) => {
          rows.push(row);
          return row;
        },
      );
      const ingest = async (envelope: EventEnvelope): Promise<string> => {
        const delivery = { ...procurementDelivery, key: envelope.aggregateId };
        const decision = decideIntake(envelope, delivery, rules);
        if (decision.kind !== 'INTENT') throw new Error('Expected a purchase order intent');
        return (await repository.ingest(decision.intent, 1)).kind;
      };
      expect(await ingest(event)).toBe('CREATED');
      expect(await ingest(event)).toBe('DUPLICATE_EVENT');
      expect(await ingest({ ...event, eventId: ulid() })).toBe('DEDUPED');
      expect(rows).toHaveLength(1);

      const h = dispatchFixtures().fixture({ module: 'rfq' });
      Object.assign(h.intent, rows[0]);
      for (const recipient of h.recipients) recipient.role = 'PROCUREMENT_USER';
      const optIn = {
        scope: 'RULE',
        scopeKey: 'purchase-order.issued',
        channel: 'IN_APP',
        enabled: true,
      };
      h.preferences.length = 0;
      h.preferences.push(
        { ...optIn, userId: 'one' },
        { ...optIn, userId: 'one', channel: 'EMAIL' },
        { ...optIn, userId: 'two', enabled: false },
        { ...optIn, userId: 'three', scope: 'GLOBAL', scopeKey: null },
      );
      await h.run();
      expect(h.findPreferences).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: buyer, userId: { in: ['one', 'two', 'three'] } },
        }),
      );
      expect(h.inbox).toHaveBeenCalledTimes(1);
      expect(h.inbox).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            organizationId: buyer,
            userId: 'one',
            ruleKey: 'purchase-order.issued',
            subjectId: event.aggregateId,
            title: 'سفارش خرید صادر شد',
            actionPath: '/procurement/discovery?view=buyer',
          }),
        ],
      });
      expect(h.writes.deliveryAttempt).toBe(1);
      expect(h.commit).toHaveBeenCalledWith(
        expect.objectContaining({ inApp: 1, emailQueued: 0, emailDeferred: 0 }),
      );
    } finally {
      db.close();
    }
  });

  async function ingestRfqReplays(
    event: EventEnvelope<{ organizationId: string }>,
  ): Promise<Prisma.NotificationIntentCreateInput[]> {
    const db = new DatabaseSync(':memory:');
    try {
      const buyer = event.payload.organizationId;
      const original = { ...procurementDelivery, key: event.aggregateId };
      const retry = { ...original, topic: original.topic + '.retry' };
      const rows: Prisma.NotificationIntentCreateInput[] = [];
      const { repository } = dedupeRepository(
        db,
        () => start,
        (row) => {
          expect(getOrganizationId()).toBe(row.organizationId);
          rows.push(row);
          return row;
        },
      );
      const consumer = new DispatcherConsumer(
        () => {
          throw new Error('Unexpected broker access');
        },
        repository,
        1,
        { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
        rulesForProfile(
          parseProvinceProfile({ provinceId: 'example', modules: ['procurement', 'rfq'] }),
        ),
      );
      const source = createSystemContext({
        organizationId: buyer,
        callerService: event.producer,
        correlationId: event.correlationId,
      });
      await runWithContext(source, async () => {
        await expect(consumer.handle(event, original)).resolves.toBeUndefined();
        await expect(consumer.handle(event, retry)).resolves.toBe('SKIPPED');
        await expect(consumer.handle({ ...event, eventId: ulid() }, retry)).resolves.toBe(
          'SKIPPED',
        );
        expect(getOrganizationId()).toBe(buyer);
      });
      return rows;
    } finally {
      db.close();
    }
  }

  it('keeps one internal grouped RFQ cancellation for the opted-in buyer on replay', async () => {
    const buyer = 'ORG_' + ulid();
    const supplier = 'ORG_' + ulid();
    const event = rfqCancelled(buyer, supplier);
    const rows = await ingestRfqReplays(event);
    expect(rows).toMatchObject([
      {
        organizationId: buyer,
        ruleKey: 'rfq.cancelled',
        subjectId: event.aggregateId,
        subjectType: event.aggregateType,
        sourcePartitionKey: event.aggregateId,
        sourceEventId: event.eventId,
        contextData: {},
      },
    ]);

    const h = dispatchFixtures().fixture({ module: 'rfq' });
    Object.assign(h.intent, rows[0]);
    for (const recipient of h.recipients) recipient.role = 'PROCUREMENT_USER';
    const optIn = { scope: 'RULE', scopeKey: 'rfq.cancelled', channel: 'IN_APP', enabled: true };
    h.preferences.length = 0;
    h.preferences.push(
      { ...optIn, userId: 'one' },
      { ...optIn, userId: 'one', channel: 'EMAIL' },
      { ...optIn, userId: 'two', enabled: false },
      { ...optIn, userId: 'three', scope: 'GLOBAL', scopeKey: null },
    );
    await h.run();
    expect(h.inbox).toHaveBeenCalledTimes(1);
    expect(h.inbox).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          organizationId: buyer,
          userId: 'one',
          ruleKey: 'rfq.cancelled',
          subjectId: event.aggregateId,
          title: 'استعلام قیمت لغو شد',
          actionPath: '/procurement/discovery?view=buyer',
        }),
      ],
    });
    expect(h.deliveries).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({
          userId: 'one',
          channel: 'EMAIL',
          status: 'SUPPRESSED',
          attemptCount: 0,
          suppressionReason: 'NO_EMAIL_TEMPLATE',
        }),
      ]),
    });
    expect(h.writes.deliveryAttempt).toBe(1);
    expect(h.commit).toHaveBeenCalledWith(
      expect.objectContaining({ inApp: 1, emailQueued: 0, emailDeferred: 0 }),
    );
    expectNotDisclosed(
      [
        rows,
        h.inbox.mock.calls,
        h.deliveries.mock.calls,
        Object.values(h.logger).map((fn) => fn.mock.calls),
      ],
      [supplier, event.payload.reasonCode, event.payload.cancelledBy, event.payload.aggregationId],
    );
  });

  it('deduplicates RFQ receipts and checks each supplier’s consent in its own organization', async () => {
    const first = 'ORG_' + ulid();
    const second = 'ORG_' + ulid();
    const event = rfqIssued('ORG_' + ulid(), [first, second]);
    const rows = await ingestRfqReplays(event);
    expect(rows.map((row) => row.organizationId)).toEqual([first, second]);
    for (const row of rows) {
      const { organizationId } = row;
      const allowed = organizationId === first ? 'one' : 'two';
      const blocked = organizationId === first ? 'two' : 'one';
      const h = dispatchFixtures().fixture({ module: 'rfq' });
      Object.assign(h.intent, row);
      for (const recipient of h.recipients) recipient.role = 'SUPPLIER';
      const optIn = {
        scope: 'CATEGORY',
        scopeKey: 'SUPPLIERS',
        channel: 'IN_APP',
        enabled: true,
      };
      h.preferences.length = 0;
      h.preferences.push(
        { ...optIn, userId: allowed },
        { ...optIn, userId: allowed, channel: 'EMAIL' },
        { ...optIn, userId: blocked },
        { ...optIn, userId: blocked, scope: 'RULE', scopeKey: row.ruleKey, enabled: false },
        { ...optIn, userId: 'three', scope: 'GLOBAL', scopeKey: null },
      );
      await h.run();
      expect(h.findPreferences).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId, userId: { in: ['one', 'two', 'three'] } },
        }),
      );
      expect(h.inbox).toHaveBeenCalledTimes(1);
      expect(h.inbox).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            organizationId,
            userId: allowed,
            ruleKey: 'rfq.invited',
            subjectId: event.aggregateId,
          }),
        ],
      });
      expect(h.writes.deliveryAttempt).toBe(1);
      expect(h.commit).toHaveBeenCalledWith(
        expect.objectContaining({ inApp: 1, emailQueued: 0, emailDeferred: 0 }),
      );
    }
  });

  it('delivers one private in-app acknowledgement to the submitting supplier on replay', async () => {
    const supplier = 'ORG_' + ulid();
    const event = quotationSubmitted('ORG_' + ulid(), supplier);
    const { submittedBy } = event.payload;
    const rows = await ingestRfqReplays(event);
    expect(rows).toHaveLength(1);
    const { sourceStreamSeq, ...intent } = rows[0]!;
    expect(sourceStreamSeq).toBe(2n);
    expect(intent).toMatchObject({
      organizationId: supplier,
      sourcePartitionKey: event.aggregateId,
      subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
      contextData: {},
    });
    const privateFields = quotationEvidence(event.payload);
    expectNotDisclosed(intent, [...privateFields, submittedBy]);
    const h = dispatchFixtures().fixture({ module: 'rfq' });
    Object.assign(h.intent, rows[0]);
    const other = 'USR_' + ulid();
    const member = { userId: submittedBy, role: 'SUPPLIER', email: 'member@example.test' };
    h.recipients.splice(0, h.recipients.length, { ...member, userId: other }, member, member);
    h.preferences.length = 0;
    for (const userId of [other, submittedBy]) {
      for (const channel of ['IN_APP', 'EMAIL']) {
        h.preferences.push({
          userId,
          scope: 'CATEGORY',
          scopeKey: 'SUPPLIERS',
          channel,
          enabled: true,
        });
      }
    }
    await h.run();
    expect(h.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: supplier,
        roles: ['SUPPLIER'],
        excludedRoles: ['AUDITOR', 'SYSTEM_ADMIN', 'UNION_ADMIN'],
        fresh: true,
        matchesUser: expect.any(Function),
      }),
    );
    expect(h.findPreferences).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: supplier, userId: { in: [submittedBy] } },
      }),
    );
    expect(h.inbox).toHaveBeenCalledTimes(1);
    expect(h.inbox).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          organizationId: supplier,
          userId: submittedBy,
          ruleKey: 'quotation.submitted',
          subjectId: intent.subjectId,
          title: 'پیشنهاد قیمت شما دریافت شد',
          actionPath: '/procurement/discovery?view=supplier',
        }),
      ],
    });
    expect(h.writes.notificationDelivery).toBe(2);
    expect(h.deliveries).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({
          userId: submittedBy,
          channel: 'EMAIL',
          status: 'SUPPRESSED',
          attemptCount: 0,
          suppressionReason: 'NO_EMAIL_TEMPLATE',
        }),
      ]),
    });
    expectNotDisclosed(
      [
        h.inbox.mock.calls,
        h.deliveries.mock.calls,
        Object.values(h.logger).map((fn) => fn.mock.calls),
      ],
      [...privateFields, event.payload.rfqId, other, member.email],
    );
    expect(h.writes.deliveryAttempt).toBe(1);
    expect(h.commit).toHaveBeenCalledWith(
      expect.objectContaining({ inApp: 1, emailQueued: 0, emailDeferred: 0 }),
    );
  });

  it.each([
    'other member',
    'buyer tenant',
    'different RFQ',
    'non-supplier',
    'AUDITOR',
    'SYSTEM_ADMIN',
    'UNION_ADMIN',
  ])('suppresses a quotation receipt before preference lookup for %s', async (scenario) => {
    const h = dispatchFixtures().fixture({ module: 'rfq' });
    const event = quotationSubmitted('ORG_' + ulid(), 'ORG_' + ulid());
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['procurement', 'rfq'] }),
    );
    const decision = decideIntake(event, { ...procurementDelivery, key: event.aggregateId }, rules);
    if (decision.kind !== 'INTENT') throw new Error('Expected a private quotation receipt');
    Object.assign(h.intent, decision.intent);
    if (scenario === 'buyer tenant') h.intent.organizationId = event.payload.organizationId;
    if (scenario === 'different RFQ') h.intent.sourcePartitionKey = 'RFQ_' + ulid();
    const userId = scenario === 'other member' ? 'USR_' + ulid() : event.payload.submittedBy;
    const role = scenario === 'non-supplier' ? 'FLEET_MANAGER' : 'SUPPLIER';
    h.recipients.splice(0, h.recipients.length, { userId, role, email: null });
    if (['AUDITOR', 'SYSTEM_ADMIN', 'UNION_ADMIN'].includes(scenario)) {
      h.recipients.push({ userId, role: scenario, email: null });
    }
    await h.run();
    expect(h.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'SUPPRESSED',
          terminalReason: 'NO_ELIGIBLE_RECIPIENT',
        }),
      }),
    );
    expect(h.findPreferences).not.toHaveBeenCalled();
    expect(h.writes).toEqual({});
  });

  const inventoryRules = rulesForProfile(
    parseProvinceProfile({ provinceId: 'example', modules: ['inventory'] }),
  );

  it('orders shipment intake across restarts and rolls back a failed consignee insert', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const owner = 'ORG_' + ulid();
      const consignee = 'ORG_' + ulid();
      const foreign = 'ORG_' + ulid();
      const { created, dispatched, delivered } = shipmentStream(owner, consignee);
      const other = shipmentStream(foreign, consignee, created.aggregateId);
      let failOnce = true;
      const { repository } = dedupeRepository(
        db,
        () => start,
        (row) => {
          expect(getOrganizationId()).toBe(row.organizationId);
          if (row.organizationId === consignee && failOnce) {
            failOnce = false;
            throw new Error(dispatched.payload.originWarehouseId);
          }
          return row;
        },
      );
      // Each attempt has to reconstruct its stream from the committed rows.
      const handle = (event: EventEnvelope, source = event.tenantId!, rules = inventoryRules) =>
        asConsumer(source, event.correlationId, event.producer, () =>
          new DispatcherConsumer(
            () => {
              throw new Error('Unexpected broker access');
            },
            repository,
            1,
            silentLogger,
            rules,
          ).handle(event, {
            ...inventoryDelivery,
            key: event.aggregateId,
          }),
        );
      const count = db.prepare(`
        SELECT (SELECT count(*) FROM processed_event) AS markers,
               (SELECT count(*) FROM notification_dedupe) AS windows,
               (SELECT count(*) FROM notification_intent WHERE status = 'SUPPRESSED') AS receipts,
               (SELECT count(*) FROM notification_intent WHERE status = 'PENDING') AS pending
      `);
      await expect(handle(created, owner, financeRules)).resolves.toBe('SKIPPED');
      await expect(handle(dispatched, owner, financeRules)).resolves.toBe('SKIPPED');
      await expect(handle(created, foreign)).rejects.toMatchObject({ reason: 'TENANT_MISMATCH' });
      await expect(handle(dispatched)).rejects.toThrow('Shipment sequence gap');
      expect(count.get()).toEqual({ markers: 0, windows: 0, receipts: 0, pending: 0 });

      await expect(handle(created)).resolves.toBeUndefined();
      await expect(handle(created)).resolves.toBe('SKIPPED');
      await expect(handle(other.dispatched)).rejects.toThrow('Shipment sequence gap');
      await expect(handle(delivered)).rejects.toThrow('Shipment sequence gap');
      await expect(
        handle({
          ...dispatched,
          payload: { ...dispatched.payload, consigneeOrganizationId: foreign },
        }),
      ).rejects.toMatchObject({ reason: 'TENANT_MISMATCH' });
      await expect(handle(dispatched)).rejects.toThrow(
        /^INTERNAL_ERROR: Shipment cursor transaction failed$/,
      );
      expect(count.get()).toEqual({ markers: 1, windows: 0, receipts: 1, pending: 0 });
      await expect(handle(dispatched)).resolves.toBeUndefined();
      await expect(handle(delivered)).resolves.toBeUndefined();
      for (const event of [created, dispatched, delivered]) {
        await expect(handle({ ...event, eventId: ulid() })).resolves.toBe('SKIPPED');
      }
      expect(count.get()).toEqual({ markers: 3, windows: 1, receipts: 3, pending: 1 });
      await expect(handle(other.created)).resolves.toBeUndefined();
      await expect(handle(other.dispatched)).resolves.toBeUndefined();
      expect(count.get()).toEqual({ markers: 5, windows: 2, receipts: 5, pending: 2 });
    } finally {
      db.close();
    }
  });

  it('routes broker shipment records to just one opted-in personal inbox on replay', async () => {
    const db = new DatabaseSync(':memory:');
    const owner = 'ORG_' + ulid();
    const consignee = 'ORG_' + ulid();
    const { created, dispatched, delivered } = shipmentStream(owner, consignee);
    const ruleKey = 'shipment.dispatched';
    const pending: Prisma.NotificationIntentCreateInput[] = [];
    const { repository, create } = dedupeRepository(
      db,
      () => start,
      (row) => {
        if (row.status === 'PENDING') pending.push(row);
        return row;
      },
    );
    const { transport, createConsumer } = testBroker(inventoryRules);
    const dispatcher = new DispatcherConsumer(
      createConsumer,
      repository,
      1,
      silentLogger,
      inventoryRules,
    );
    try {
      await dispatcher.start();
      const { topic, partition } = inventoryDelivery;
      for (const source of [topic, topic + '.retry']) {
        expect(transport.subscribe).toHaveBeenCalledWith({ topic: source, fromBeginning: false });
      }
      const deliver = transport.run.mock.calls[0]?.[0].eachMessage;
      if (!deliver) throw new Error('Missing shipment message handler');
      const records = [
        created,
        dispatched,
        dispatched,
        { ...dispatched, eventId: ulid() },
        delivered,
      ];
      for (const [offset, record] of records.entries()) {
        await deliver({
          topic: offset === 0 ? topic : topic + '.retry',
          partition,
          message: {
            key: Buffer.from(record.aggregateId),
            value: Buffer.from(JSON.stringify(record)),
            timestamp: String(start),
            offset: String(offset),
            attributes: 0,
            headers: {},
          },
          heartbeat: async () => undefined,
          pause: () => () => undefined,
        });
      }
      expect(create).toHaveBeenCalledTimes(4);
      expect(pending).toMatchObject([
        {
          ruleKey,
          organizationId: consignee,
          sourceEventId: dispatched.eventId,
          subjectId: created.aggregateId,
          sourceTopic: topic,
        },
      ]);
      expect(pending[0]?.contextData).toEqual({});

      const h = dispatchFixtures().fixture({ module: 'inventory' });
      Object.assign(h.intent, pending[0]);
      for (const recipient of h.recipients) recipient.role = 'ORGANIZATION_ADMIN';
      const optIn = { scope: 'RULE', scopeKey: ruleKey, enabled: true, channel: 'IN_APP' };
      h.preferences.push(
        { ...optIn, userId: 'one' },
        { ...optIn, userId: 'one', channel: 'EMAIL' },
        { ...optIn, userId: 'two', scope: 'GLOBAL', scopeKey: null },
      );
      await h.run();
      expect(h.commit).toHaveBeenCalledWith(
        expect.objectContaining({ inApp: 1, emailQueued: 0, emailDeferred: 0 }),
      );
      expect(h.inbox).toHaveBeenCalledTimes(1);
      const rows = h.inbox.mock.calls[0]?.[0].data as Prisma.InAppNotificationCreateManyInput[];
      expect(rows).toMatchObject([{ organizationId: consignee, userId: 'one', ruleKey }]);
      const row = rows[0]!;
      // Return the same row even to unauthorized callers to test the second
      // ownership and profile check after the scoped database query.
      const findFirst = jest.fn().mockResolvedValue({
        ...row,
        createdAt: new Date(),
        readAt: null,
        dismissedAt: null,
      });
      const api = (rules: ActiveRules) =>
        new NotificationApiService(
          new InAppRepository(
            { client: { inAppNotification: { findFirst } } } as unknown as PrismaService,
            {} as EventPublisher,
            rules,
          ),
          silentLogger,
          rules,
        );
      const read = (org: string, user: string, rules = inventoryRules) =>
        asUser(org, user, () => api(rules).get(row.id));
      const view = await read(consignee, 'one');
      expect(findFirst).toHaveBeenCalledWith({
        where: expect.objectContaining({
          id: row.id,
          organizationId: consignee,
          userId: 'one',
          ruleKey: { in: expect.arrayContaining([ruleKey]) },
        }),
      });
      expect(view).toMatchObject({
        ruleKey,
        title: 'محموله ارسال شد',
        body: 'محموله‌ای به مقصد سازمان شما ارسال شد.',
        actionPath: null,
      });
      expectNotDisclosed(
        view,
        [
          owner,
          consignee,
          dispatched.payload.originWarehouseId,
          dispatched.payload.trackingEventId,
          dispatched.payload.orderReference!,
          dispatched.payload.dispatchedBy,
        ],
        { input: dispatched.payload },
      );
      await expect(read(owner, 'one')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(read(consignee, 'two')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(read(consignee, 'one', financeRules)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(findFirst).toHaveBeenLastCalledWith({
        where: expect.objectContaining({
          ruleKey: { in: expect.not.arrayContaining([ruleKey]) },
        }),
      });
    } finally {
      await dispatcher.stop();
      db.close();
    }
  });

  function testBroker(rules: ActiveRules) {
    const transport = {
      events: { CRASH: 'consumer.crash' },
      on: jest.fn(),
      connect: jest.fn(),
      subscribe: jest.fn(),
      run: jest.fn<Promise<void>, [ConsumerRunConfig]>().mockResolvedValue(undefined),
      disconnect: jest.fn(),
    };
    const createConsumer: ConsumerFactory = (handler) => {
      const platform = new EventConsumer(
        {
          brokers: ['broker.invalid:9092'],
          clientId: 'notification-service',
          groupId: 'notification-service.dispatcher',
          topics: subscribedTopics(rules),
          deadLetterTopic: 'rasta.notification.v1.dlq',
          maxRetries: 1,
          retryBackoffMs: 0,
        },
        handler,
        { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      );
      // Replace KafkaJS before start. The platform still decodes each record
      // and establishes the tenant context used by the real dispatcher.
      Object.assign(platform, {
        kafka: {
          consumer: () => transport,
          producer: () => {
            throw new Error('Unexpected dead letter');
          },
        },
      });
      return platform;
    };
    return { transport, createConsumer };
  }

  function partsConsumer(
    repository: NotificationRepository,
    createConsumer: ConsumerFactory = () => {
      throw new Error('Unexpected broker access');
    },
  ): DispatcherConsumer {
    return new DispatcherConsumer(
      createConsumer,
      repository,
      1,
      { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
      financeRules,
    );
  }

  const supplierReturns = [
    'RETURN_REQUESTED',
    'RETURN_AUTHORIZED',
    'RETURN_REJECTED',
    'RETURN_IN_TRANSIT',
    'RETURN_RECEIVED',
    'RETURN_INSPECTED',
    'RETURN_RESOLVED',
  ] as const;
  const returnRuleKeys = {
    RETURN_REQUESTED: 'return.requested',
    RETURN_AUTHORIZED: returnAuthorization.ruleKey,
    RETURN_REJECTED: returnRejection.ruleKey,
    RETURN_CANCELLED: 'return.cancelled',
    RETURN_IN_TRANSIT: 'return.in-transit',
    RETURN_RECEIVED: 'return.received',
    RETURN_INSPECTED: 'return.inspected',
    RETURN_RESOLVED: 'return.resolved',
  } as const;
  function isSupplierReturn(name: string): name is keyof typeof returnRuleKeys {
    return Object.hasOwn(returnRuleKeys, name);
  }

  const recoveryEvents = [
    ...supplierReturns,
    'ORDER_CONFIRMED',
    'ORDER_FULFILLED',
    'ORDER_COMPLETED',
    'ORDER_FAILED',
    'ORDER_SETTLEMENT_STARTED',
    'ORDER_SETTLEMENT_FAILED',
  ] as const;
  const recoveryCases = [
    ...recoveryEvents.map((name) => ({ name })),
    ...cancellationCases.map(({ cancelledFrom }) => ({
      name: 'RETURN_CANCELLED' as const,
      cancelledFrom,
    })),
  ];
  const recoveryRuleKeys: Partial<Record<(typeof recoveryCases)[number]['name'], string>> = {
    ...returnRuleKeys,
    ORDER_CONFIRMED: 'order.confirmed',
    ORDER_FULFILLED: 'order.fulfilled',
  };
  it.each(recoveryCases)('recovers a rolled-back supplier %p exactly once', async (scenario) => {
    const db = new DatabaseSync(':memory:');
    try {
      const buyer = 'ORG_' + ulid();
      const supplier = 'ORG_' + ulid();
      const { name } = scenario;
      const event =
        name === 'RETURN_CANCELLED'
          ? returnReceipts(buyer, supplier, scenario.cancelledFrom).cancelled
          : supplierEvent(name, buyer, supplier);
      const intents: Prisma.NotificationIntentCreateInput[] = [];
      const { fixture, sellerFixture } = dispatchFixtures();
      const buyerRule = recoveryRuleKeys[name];
      const delivery = buyerRule
        ? { buyerRule, purchaser: fixture(), seller: sellerFixture(buyerRule + '-supplier') }
        : undefined;
      if (delivery) {
        delivery.purchaser.recipients[0]!.role = 'PROCUREMENT_USER';
        delivery.seller.recipients.push(
          { userId: 'four', role: 'SUPPLIER', email: null }, // Also an auditor.
          { userId: 'revoked', role: 'SUPPLIER', email: null },
        );
        delivery.seller.preferences.push({
          userId: 'revoked',
          scope: 'RULE',
          scopeKey: delivery.buyerRule + '-supplier',
          channel: 'IN_APP',
          enabled: true,
        });
      }
      const failure = new Error('Supplier write unavailable');
      let failOnce = true;
      const { repository, create } = dedupeRepository(
        db,
        () => start,
        (row) => {
          expect(getOrganizationId()).toBe(row.organizationId);
          if (row.organizationId === supplier && failOnce) {
            failOnce = false;
            throw failure;
          }
          intents.push(row);
          return row;
        },
      );
      const consumer = partsConsumer(repository);
      const context = createSystemContext({
        organizationId: buyer,
        callerService: event.producer,
        correlationId: event.correlationId,
      });
      const source = { ...marketplaceSource, key: event.aggregateId };
      const retry = { ...source, topic: source.topic + '.retry' };
      const stored = db.prepare('SELECT id FROM notification_intent WHERE organization_id = ?');
      await runWithContext(context, async () => {
        await expect(consumer.handle(event, source)).rejects.toBe(failure);
        expect(getOrganizationId()).toBe(buyer);
        const buyerRows = stored.all(buyer);
        expect(buyerRows).toHaveLength(1);
        expect(stored.all(supplier)).toHaveLength(0);
        if (delivery) {
          Object.assign(delivery.purchaser.intent, intents[0]);
          await delivery.purchaser.run();
          expect(delivery.purchaser.inbox).toHaveBeenCalledTimes(1);
          // Membership ends before replay, but the explicit opt-in still exists.
          delivery.seller.resolve.mockResolvedValue({
            recipients: delivery.seller.recipients.filter(({ userId }) => userId !== 'revoked'),
            truncated: false,
          });
        }
        await expect(consumer.handle(event, retry)).resolves.toBeUndefined();
        await expect(consumer.handle(event, retry)).resolves.toBe('SKIPPED');
        await expect(consumer.handle({ ...event, eventId: ulid() }, retry)).resolves.toBe(
          'SKIPPED',
        );
        expect(stored.all(buyer)).toEqual(buyerRows);
        expect(stored.all(supplier)).toHaveLength(1);
        if (name === 'ORDER_SETTLEMENT_STARTED' || name === 'ORDER_SETTLEMENT_FAILED') {
          // Distinct attempts can share a timestamp on the same order stream.
          const next = { ...event, eventId: ulid(), streamSeq: 3 };
          await expect(consumer.handle(next, source)).resolves.toBeUndefined();
          await expect(consumer.handle(next, retry)).resolves.toBe('SKIPPED');
          await expect(consumer.handle({ ...next, eventId: ulid() }, retry)).resolves.toBe(
            'SKIPPED',
          );
          expect(stored.all(buyer)).toHaveLength(2);
          expect(stored.all(supplier)).toHaveLength(2);
        }
        expect(getOrganizationId()).toBe(buyer);
      });
      if (delivery) {
        expect(create).toHaveBeenCalledTimes(3);
        expect(intents).toHaveLength(2);
        const { purchaser, seller } = delivery;
        Object.assign(seller.intent, intents[1]);
        await seller.run();
        expect(seller.resolve).toHaveBeenCalledTimes(1);
        expect(seller.resolve).toHaveBeenCalledWith(
          expect.objectContaining({
            organizationId: supplier,
            fresh: true,
            excludedRoles: ['AUDITOR'],
          }),
        );
        expect(seller.findPreferences).toHaveBeenCalledTimes(1);
        expect(seller.findPreferences).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { organizationId: supplier, userId: { in: ['one', 'two'] } },
          }),
        );
        const path = isSupplierReturn(name) ? '/returns/' : '/orders/';
        for (const [h, organizationId, ruleKey] of [
          [purchaser, buyer, delivery.buyerRule],
          [seller, supplier, delivery.buyerRule + '-supplier'],
        ] as const) {
          expect(h.inbox).toHaveBeenCalledTimes(1);
          expect(h.inbox).toHaveBeenCalledWith({
            data: [
              expect.objectContaining({
                organizationId,
                userId: 'one',
                ruleKey,
                subjectId: event.aggregateId,
                actionPath: path + event.aggregateId,
              }),
            ],
          });
          expect(h.commit).toHaveBeenCalledWith(
            expect.objectContaining({ inApp: 1, emailQueued: 0, emailDeferred: 0 }),
          );
        }
      }
    } finally {
      db.close();
    }
  });

  it.each([...orderDisputes, ...disputeResolutions])(
    'delivers once per party and dispute on replay for $scenario',
    async ({ makeEvent, ruleKey }) => {
      const db = new DatabaseSync(':memory:');
      try {
        const buyer = 'ORG_' + ulid();
        const supplier = 'ORG_' + ulid();
        const intents: Prisma.NotificationIntentCreateInput[] = [];
        const { repository } = dedupeRepository(
          db,
          () => start,
          (row) => {
            expect(getOrganizationId()).toBe(row.organizationId);
            intents.push(row);
            return row;
          },
        );
        const consumer = partsConsumer(repository);
        const first = makeEvent(buyer, supplier);
        const next = {
          ...first,
          eventId: ulid(),
          streamSeq: 3,
          payload: { ...first.payload, disputeId: 'DSP_' + ulid() },
        };
        const context = createSystemContext({
          organizationId: buyer,
          callerService: first.producer,
          correlationId: first.correlationId,
        });
        const source = { ...marketplaceSource, key: first.aggregateId };
        const retry = { ...source, topic: source.topic + '.retry' };
        const supplierRule = ruleKey + '-supplier';
        const h = dispatchFixtures().sellerFixture(supplierRule);
        for (const event of [first, next]) {
          await runWithContext(context, async () => {
            await expect(consumer.handle(event, source)).resolves.toBeUndefined();
            await expect(consumer.handle(event, retry)).resolves.toBe('SKIPPED');
            await expect(
              consumer.handle(
                { ...event, eventId: ulid(), streamSeq: (event.streamSeq ?? 0) + 1 },
                retry,
              ),
            ).resolves.toBe('SKIPPED');
            expect(getOrganizationId()).toBe(buyer);
          });
          expect(intents).toMatchObject([
            { organizationId: buyer, ruleKey, sourceEventId: event.eventId },
            {
              organizationId: supplier,
              ruleKey: supplierRule,
              sourceEventId: event.eventId + ':' + supplierRule,
            },
          ]);
          Object.assign(h.intent, intents[1]);
          await h.run();
          expect(h.commit).toHaveBeenLastCalledWith(
            expect.objectContaining({
              inApp: 1,
              emailQueued: 0,
              emailDeferred: 0,
              emailSuppressed: 2,
            }),
          );
          intents.length = 0;
        }
        expect(h.inbox).toHaveBeenCalledTimes(2);
        for (const [{ data }] of h.inbox.mock.calls) {
          expect(data).toMatchObject([
            {
              organizationId: supplier,
              userId: 'one',
              ruleKey: supplierRule,
              subjectId: first.aggregateId,
            },
          ]);
        }
      } finally {
        db.close();
      }
    },
  );

  const supplierReceipts = [
    ...supplierDecisions,
    ...supplierReturns,
    'RETURN_CANCELLED',
    'OFFER_UPDATED',
    'REVIEW_SUBMITTED',
    'ORDER_CREATED',
    'ORDER_FUNDS_HELD',
    'ORDER_CONFIRMED',
    'ORDER_CANCELLED',
    'ORDER_FULFILLED',
    'ORDER_RECEIPT_CONFIRMED',
    'ORDER_COMPLETED',
    'ORDER_FAILED',
    'ORDER_SETTLEMENT_STARTED',
    'ORDER_SETTLEMENT_FAILED',
  ] as const;

  function supplierEvent(
    name: (typeof supplierReceipts)[number],
    buyer: string,
    supplier: string,
  ): EventEnvelope {
    if (name === 'RETURN_REQUESTED') return returnReceipts(buyer, supplier, 'REQUESTED').requested;
    if (name === 'RETURN_AUTHORIZED') return returnAuthorization.makeEvent(buyer, supplier);
    if (name === 'RETURN_REJECTED') return returnRejection.makeEvent(buyer, supplier);
    if (name === 'RETURN_CANCELLED') return returnReceipts(buyer, supplier, 'AUTHORIZED').cancelled;
    if (name === 'RETURN_IN_TRANSIT') return returnInTransit(buyer, supplier);
    if (name === 'RETURN_RECEIVED') return returnReceived(buyer, supplier);
    if (name === 'RETURN_INSPECTED') return returnInspected(buyer, supplier);
    if (name === 'RETURN_RESOLVED') return returnResolved(buyer, supplier);
    if (name === 'ORDER_FULFILLED') return orderFulfilled(buyer, supplier);
    if (name === 'ORDER_RECEIPT_CONFIRMED')
      return orderReceiptConfirmed(orderFulfilled(buyer, supplier));
    if (name === 'ORDER_COMPLETED') return orderCompleted(orderFulfilled(buyer, supplier));
    if (name === 'ORDER_FAILED') return orderFailed(buyer, supplier);
    if (name === 'ORDER_SETTLEMENT_STARTED') return orderSettlementStarted(buyer, supplier);
    if (name === 'ORDER_SETTLEMENT_FAILED') return orderSettlementFailed(buyer, supplier);
    if (name === 'ORDER_CANCELLED') return orderCancelled(orderFulfilled(buyer, supplier));
    if (name === 'ORDER_CREATED') return orderCreated(buyer, supplier);
    if (name === 'ORDER_FUNDS_HELD') return orderFundsHeld.makeEvent(buyer, supplier);
    if (name === 'ORDER_CONFIRMED') return orderConfirmed(buyer, supplier);
    if (name === 'OFFER_UPDATED') return offerUpdated(supplier);
    if (name === 'REVIEW_SUBMITTED') return reviewSubmitted(supplier);
    return supplierTransition(name, { organizationId: supplier });
  }

  it.each(supplierReceipts)('deduplicates %s retries by event and subject', async (name) => {
    const db = new DatabaseSync(':memory:');
    const organizationId = 'ORG_' + ulid();
    const buyer = 'ORG_' + ulid();
    const supplierIntents: Prisma.NotificationIntentCreateInput[] = [];
    const { repository, create } = dedupeRepository(
      db,
      () => start,
      (row) => {
        expect(getOrganizationId()).toBe(row.organizationId);
        if (row.organizationId === organizationId) supplierIntents.push(row);
        return row;
      },
    );
    const { transport, createConsumer } = testBroker(financeRules);
    const consumer = partsConsumer(repository, createConsumer);
    try {
      await consumer.start();
      const isReturn = isSupplierReturn(name);
      const dualReceipt =
        isReturn ||
        name === 'ORDER_CREATED' ||
        name === 'ORDER_FUNDS_HELD' ||
        name === 'ORDER_CONFIRMED' ||
        name === 'ORDER_CANCELLED' ||
        name === 'ORDER_FULFILLED' ||
        name === 'ORDER_RECEIPT_CONFIRMED' ||
        name === 'ORDER_COMPLETED' ||
        name === 'ORDER_FAILED' ||
        name === 'ORDER_SETTLEMENT_STARTED' ||
        name === 'ORDER_SETTLEMENT_FAILED';
      const marketplace = dualReceipt || name === 'REVIEW_SUBMITTED' || name === 'OFFER_UPDATED';
      const { topic, partition } = marketplace ? marketplaceSource : supplierDelivery;
      const retry = topic + '.retry';
      for (const source of [topic, retry]) {
        expect(transport.subscribe).toHaveBeenCalledWith({ topic: source, fromBeginning: false });
      }
      const deliver = transport.run.mock.calls[0]?.[0].eachMessage;
      if (!deliver) throw new Error('Dispatcher did not register a message handler');
      const event = supplierEvent(name, buyer, organizationId);
      for (const [offset, record] of [event, event, { ...event, eventId: ulid() }].entries()) {
        await deliver({
          topic: offset === 0 ? topic : retry,
          partition,
          message: {
            key: Buffer.from(record.streamKey ?? record.aggregateId),
            value: Buffer.from(JSON.stringify(record)),
            timestamp: String(start),
            offset: String(offset),
            attributes: 0,
            headers: {},
          },
          heartbeat: async () => undefined,
          pause: () => () => undefined,
        });
      }
      expect(create).toHaveBeenCalledTimes(dualReceipt ? 2 : 1);
      if (dualReceipt) {
        const ruleKey = {
          ...returnRuleKeys,
          ORDER_CREATED: 'order.created',
          ORDER_FUNDS_HELD: 'order.funds-held',
          ORDER_CONFIRMED: 'order.confirmed',
          ORDER_CANCELLED: 'order.cancelled',
          ORDER_FULFILLED: 'order.fulfilled',
          ORDER_RECEIPT_CONFIRMED: 'order.receipt-confirmed',
          ORDER_COMPLETED: 'order.completed',
          ORDER_FAILED: 'order.failed',
          ORDER_SETTLEMENT_STARTED: 'order.settlement-started',
          ORDER_SETTLEMENT_FAILED: 'order.settlement-failed',
        }[name];
        expect(create.mock.calls[0]![0].data).toMatchObject({
          organizationId: buyer,
          sourceEventId: event.eventId,
          ruleKey,
          subjectId: event.aggregateId,
        });
        expect(create.mock.calls[1]![0].data).toMatchObject({
          sourceEventId: event.eventId + ':' + ruleKey + '-supplier',
          ruleKey: ruleKey + '-supplier',
        });
        expect(
          db
            .prepare('SELECT seen_count FROM notification_dedupe WHERE organization_id = ?')
            .all(buyer),
        ).toEqual([{ seen_count: 2 }]);
        const supplierRule = ruleKey + '-supplier';
        const h = dispatchFixtures().sellerFixture(supplierRule);
        for (const intent of supplierIntents) {
          Object.assign(h.intent, intent);
          await h.run();
        }
        expect(h.inbox).toHaveBeenCalledTimes(1);
        expect(h.inbox).toHaveBeenCalledWith({
          data: [
            expect.objectContaining({
              organizationId,
              userId: 'one',
              ruleKey: supplierRule,
              subjectId: event.aggregateId,
              actionPath: (isReturn ? '/returns/' : '/orders/') + event.streamKey,
            }),
          ],
        });
        expect(h.writes.deliveryAttempt).toBe(1);
        expect(h.commit).toHaveBeenCalledWith(
          expect.objectContaining({
            inApp: 1,
            emailQueued: 0,
            emailDeferred: 0,
            emailSuppressed: 2,
          }),
        );
        expect(h.deliveries).toHaveBeenCalledWith({
          data: expect.arrayContaining([
            expect.objectContaining({ channel: 'EMAIL', status: 'SUPPRESSED', attemptCount: 0 }),
          ]),
        });
      }
      const link = isReturn ? 'returnRequestId' : 'orderId';
      expect(create.mock.calls[dualReceipt ? 1 : 0]![0].data).toMatchObject({
        organizationId,
        sourceTopic: topic,
        sourcePartitionKey: event.streamKey,
        subjectId: event.aggregateId,
        contextData:
          name === 'OFFER_UPDATED' ? {} : { [marketplace ? link : 'supplierId']: event.streamKey },
      });
      expect(
        db
          .prepare('SELECT seen_count FROM notification_dedupe WHERE organization_id = ?')
          .all(organizationId),
      ).toEqual([{ seen_count: 2 }]);
    } finally {
      await consumer.stop();
      db.close();
    }
  });

  it('keeps one notice per recorded payment transition and discards late pending retries per tenant', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { repository, create } = dedupeRepository(db, () => start);
      const consumer = partsConsumer(repository);
      const economic = { topic: 'rasta.economic.v1', partition: 0 };
      const retry = { ...economic, topic: economic.topic + '.retry' };
      const a = refundEvents('org-a', 'PAY_1');
      const b = refundEvents('org-b', 'PAY_1');
      const c = refundEvents('org-c', 'PAY_1');
      const d = refundEvents('org-d', 'PAY_1');
      const e = refundEvents('org-e', 'PAY_1');
      for (const event of [
        a.capture,
        a.declined,
        a.nextDecline,
        a.refunded,
        c.resolved,
        d.escalated,
        d.refundNotReached,
        { ...d.escalated, eventId: ulid(), streamSeq: 3 },
        e.pending,
        e.refundNotReached,
        // Same detection time and retention window, different refund attempt.
        { ...e.pending, eventId: ulid(), streamSeq: 3 },
        refundEvents('org-f', 'PAY_1').compensated,
      ]) {
        await expect(consumer.handle(event, economic)).resolves.toBeUndefined();
        await expect(consumer.handle(event, retry)).resolves.toBe('SKIPPED');
        await expect(consumer.handle({ ...event, eventId: ulid() }, retry)).resolves.toBe(
          'SKIPPED',
        );
      }
      await expect(consumer.handle(a.escalated, retry)).resolves.toBe('SKIPPED');
      await expect(consumer.handle(c.uncreditedEscalated, retry)).resolves.toBe('SKIPPED');
      await expect(consumer.handle(c.capture, retry)).resolves.toBe('SKIPPED');
      await consumer.handle(a.pending, retry);
      await consumer.handle(
        {
          ...b.capture,
          payload: {
            ...b.capture.payload,
            reason: 'WALLET_BALANCE_LIMIT',
            providerRefund: 'DECLINED',
          },
        },
        economic,
      );
      await consumer.handle(b.pending, economic);
      await consumer.handle(b.declined, economic);
      await consumer.handle({ ...b.pending, eventId: ulid() }, retry);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            organizationId: 'org-f',
            ruleKey: 'payment.failed',
            severity: 'WARNING',
          }),
        }),
      );
      expect(
        create.mock.calls.map(([{ data }]) => [
          data.organizationId,
          data.ruleKey,
          data.status,
          data.terminalReason,
          data.contextData,
        ]),
      ).toEqual([
        ['org-a', 'payment.capture-unreconciled', 'PENDING', null, {}],
        ['org-a', 'payment.refund-failed', 'PENDING', null, {}],
        ['org-a', 'payment.refund-failed', 'PENDING', null, {}],
        ['org-a', 'payment.refunded', 'PENDING', null, {}],
        [
          'org-c',
          'payment.reconciliation-resolved',
          'PENDING',
          null,
          { resolution: 'UNCREDITED_REFUNDED' },
        ],
        ['org-d', 'payment.reconciliation-escalated', 'PENDING', null, { kind: 'REFUND' }],
        [
          'org-d',
          'payment.reconciliation-resolved',
          'PENDING',
          null,
          { resolution: 'REFUND_NOT_REACHED' },
        ],
        ['org-d', 'payment.reconciliation-escalated', 'PENDING', null, { kind: 'REFUND' }],
        ['org-e', 'payment.refund-unreconciled', 'PENDING', null, {}],
        [
          'org-e',
          'payment.reconciliation-resolved',
          'PENDING',
          null,
          { resolution: 'REFUND_NOT_REACHED' },
        ],
        ['org-e', 'payment.refund-unreconciled', 'PENDING', null, {}],
        ['org-f', 'payment.failed', 'PENDING', null, { reason: 'COMPENSATED' }],
        [
          'org-a',
          'payment.reconciliation-escalated',
          'DISCARDED',
          'STALE_STREAM_SEQ',
          { kind: 'REFUND' },
        ],
        [
          'org-c',
          'payment.reconciliation-escalated',
          'DISCARDED',
          'STALE_STREAM_SEQ',
          { kind: 'UNCREDITED_REFUND' },
        ],
        ['org-c', 'payment.capture-unreconciled', 'DISCARDED', 'STALE_STREAM_SEQ', {}],
        ['org-a', 'payment.refund-unreconciled', 'DISCARDED', 'STALE_STREAM_SEQ', {}],
        ['org-b', 'payment.capture-unreconciled', 'PENDING', null, {}],
        ['org-b', 'payment.refund-unreconciled', 'PENDING', null, {}],
        ['org-b', 'payment.refund-failed', 'PENDING', null, {}],
        ['org-b', 'payment.refund-unreconciled', 'DISCARDED', 'STALE_STREAM_SEQ', {}],
      ]);
    } finally {
      db.close();
    }
  });

  it('accepts one inspection per tenant across retries and repeated facts', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { repository, create } = dedupeRepository(db, () => start);
      const consumer = new DispatcherConsumer(
        () => {
          throw new Error('Unexpected broker access');
        },
        repository,
        1,
        { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
      );
      const retry = { ...inspectionDelivery, topic: inspectionDelivery.topic + '.retry' };
      for (const organizationId of ['org-a', 'org-b']) {
        const event = inspectionEvent(organizationId, 'AST-SEED-1');
        await expect(consumer.handle(event, inspectionDelivery)).resolves.toBeUndefined();
        await expect(consumer.handle(event, retry)).resolves.toBe('SKIPPED');
        await expect(
          consumer.handle({ ...event, eventId: ulid() }, inspectionDelivery),
        ).resolves.toBe('SKIPPED');
        expect(create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ organizationId, sourceEventId: event.eventId }),
          }),
        );
      }
      expect(create).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
    }
  });

  describe.each([
    { path: 'fresh', seq: 3n, kind: 'CREATED', status: 'PENDING', reason: null },
    {
      path: 'stale',
      seq: 1n,
      kind: 'DISCARDED_STALE',
      status: 'DISCARDED',
      reason: 'STALE_STREAM_SEQ',
    },
  ])('$path intent', ({ seq, kind, status, reason }) => {
    it.each([
      ['missing result', null],
      ['intent', { id: 'other' }],
      ['tenant', { organizationId: 'org-b' }],
      ['event', { sourceEventId: 'event-other' }],
      ['event name', { sourceEventName: 'OTHER' }],
      ['topic', { sourceTopic: 'other' }],
      ['partition', { sourcePartitionKey: 'other' }],
      ['sequence', { sourceStreamSeq: 2n }],
      ['dedupe key', { dedupeKey: 'b'.repeat(64) }],
      ['status', { status: status === 'PENDING' ? 'DISCARDED' : 'PENDING' }],
      ['reason', { terminalReason: reason === null ? 'STALE_STREAM_SEQ' : null }],
      ['scheduled resolution', { nextResolutionAt: new Date(start) }],
    ] as const)('rolls back on %s and permits a valid retry', async (_field, replacement) => {
      const db = new DatabaseSync(':memory:');
      try {
        const incoming = { ...intent('incoming'), sourceStreamSeq: seq };
        let corrupt = true;
        const { repository } = dedupeRepository(
          db,
          () => start,
          (row) => {
            if (!corrupt || row.id !== incoming.id) return row;
            return replacement === null ? null : { ...row, ...replacement };
          },
        );
        const previous = { ...intent('previous'), sourceStreamSeq: 2n, dedupeKey: 'c'.repeat(64) };
        await expect(repository.ingest(previous, 1)).resolves.toEqual({ kind: 'CREATED' });
        const marker = db.prepare('SELECT event_id FROM processed_event WHERE event_id = ?');
        const window = db.prepare('SELECT intent_id FROM notification_dedupe WHERE dedupe_key = ?');
        const stored = db.prepare('SELECT * FROM notification_intent WHERE id = ?');

        await expect(repository.ingest(incoming, 1)).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
          message: 'Unexpected notification intent creation result',
        });
        expect(marker.get(incoming.sourceEventId)).toBeUndefined();
        expect(window.get(incoming.dedupeKey)).toBeUndefined();
        expect(stored.get(incoming.id)).toBeUndefined();

        corrupt = false;
        await expect(repository.ingest(incoming, 1)).resolves.toEqual({ kind });
        expect(stored.get(incoming.id)).toMatchObject({
          status,
          terminal_reason: reason,
          next_resolution_at: null,
        });
        expect(window.get(incoming.dedupeKey)).toEqual(
          kind === 'CREATED' ? { intent_id: incoming.id } : undefined,
        );
        await expect(repository.ingest(incoming, 1)).resolves.toEqual({ kind: 'DUPLICATE_EVENT' });
      } finally {
        db.close();
      }
    });
  });

  it.each([
    { state: 'active', elapsed: dayMs - 1 },
    { state: 'expired', elapsed: dayMs + 1 },
  ])(
    'rejects a collision with another organization’s $state window and rolls back the marker',
    async ({ elapsed }) => {
      const db = new DatabaseSync(':memory:');
      try {
        let transactionTime = start;
        const { repository, create } = dedupeRepository(db, () => transactionTime);
        const owner = intent('owner');
        const incoming = { ...intent('collision'), organizationId: 'org-b' };
        const window = db.prepare('SELECT * FROM notification_dedupe WHERE organization_id = ?');
        const marker = db.prepare('SELECT event_id FROM processed_event WHERE event_id = ?');

        await expect(repository.ingest(owner, 1)).resolves.toEqual({ kind: 'CREATED' });
        const original = window.get(owner.organizationId);
        expect(original).toMatchObject({ intent_id: owner.id, seen_count: 1 });
        transactionTime += elapsed;

        await expect(repository.ingest(incoming, 2)).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
          message: 'Notification dedupe window did not match the incoming organization',
        });
        expect(window.get(owner.organizationId)).toEqual(original);
        expect(window.get(incoming.organizationId)).toBeUndefined();
        expect(marker.get(incoming.sourceEventId)).toBeUndefined();
        expect(marker.get(owner.sourceEventId)).toBeDefined();
        expect(create).toHaveBeenCalledTimes(1);
      } finally {
        db.close();
      }
    },
  );

  it.each(['2000-01-01', '2050-01-01'])(
    'uses transaction time for inserts and reopens with the application clock at %s',
    async (applicationDate) => {
      const db = new DatabaseSync(':memory:');
      jest.useFakeTimers({ now: Date.parse(applicationDate) });
      try {
        let transactionTime = start;
        const { repository, create } = dedupeRepository(db, () => transactionTime);
        const window = db.prepare('SELECT * FROM notification_dedupe WHERE organization_id = ?');
        const expiry = start + 2 * dayMs;
        await expect(repository.ingest(intent('first'), 2)).resolves.toEqual({ kind: 'CREATED' });
        expect(window.get('org-a')).toMatchObject({
          first_seen_at: start,
          last_seen_at: start,
          expires_at: expiry,
          seen_count: 1,
        });

        transactionTime = expiry - 1;
        await expect(repository.ingest(intent('first'), 1)).resolves.toEqual({
          kind: 'DUPLICATE_EVENT',
        });
        await expect(repository.ingest(intent('repeat'), 1)).resolves.toEqual({
          kind: 'DEDUPED',
          seenCount: 2,
        });
        expect(window.get('org-a')).toMatchObject({ last_seen_at: expiry - 1, expires_at: expiry });
        // An older transaction acquires the row lock last. GREATEST must preserve last_seen_at.
        transactionTime = start - 1;
        await expect(repository.ingest(intent('older'), 1)).resolves.toEqual({
          kind: 'DEDUPED',
          seenCount: 3,
        });
        expect(window.get('org-a')).toMatchObject({
          intent_id: 'first',
          first_seen_at: start,
          last_seen_at: expiry - 1,
          expires_at: expiry,
        });

        transactionTime = expiry;
        await expect(repository.ingest(intent('reopened'), 3)).resolves.toEqual({
          kind: 'CREATED',
        });
        expect(window.get('org-a')).toMatchObject({
          intent_id: 'reopened',
          first_seen_at: expiry,
          last_seen_at: expiry,
          expires_at: expiry + 3 * dayMs,
          seen_count: 1,
        });
        expect(create).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
        db.close();
      }
    },
  );
});

function dispatchFixtures() {
  const batches = [
    'recipientResolution',
    'notificationDelivery',
    'deliveryAttempt',
    'inAppNotification',
  ] as const;
  type Batch = (typeof batches)[number];

  function fixture(
    options: {
      shortWrite?: Batch;
      suppressAll?: boolean;
      module?: 'insurance' | 'parts' | 'rewards' | 'rfq' | 'inventory';
    } = {},
  ) {
    const now = new Date('2026-01-01T00:00:00Z');
    const intent: NotificationIntent = {
      id: 'intent-a',
      organizationId: 'org-a',
      sourceEventId: 'event-a',
      sourceEventName: 'INSPECTION_EXPIRING',
      sourceTopic: 'rasta.insurance.v1',
      sourcePartitionKey: 'inspection-a',
      sourceStreamSeq: null,
      claimToken: 'claim-a',
      claimOwner: 'resolution',
      claimExpiresAt: new Date('2026-01-01T00:01:00Z'),
      correlationId: 'correlation-a',
      causationId: null,
      ruleKey: 'inspection.expiring',
      templateKey: 'inspection.expiring.in-app',
      severity: 'WARNING',
      classification: 'ROUTINE',
      subjectType: 'TechnicalInspection',
      subjectId: 'inspection-a',
      occurredAt: now,
      dedupeKey: 'a'.repeat(64),
      contextData: { assetId: 'AST_1', validTo: '2026-01-08', daysRemaining: 7 },
      status: 'PENDING',
      resolutionAttempts: 0,
      nextResolutionAt: now,
      lastResolutionError: null,
      resolvedAt: null,
      dispatchedAt: null,
      terminalReason: null,
      createdAt: now,
      updatedAt: now,
    };
    const recipients = [
      { userId: 'one', role: 'FLEET_MANAGER', email: 'one@example.test' },
      { userId: 'two', role: 'FLEET_MANAGER', email: null },
      { userId: 'three', role: 'FLEET_MANAGER', email: 'three@example.test' },
    ];
    const preferences = recipients.flatMap(({ userId }) =>
      ['IN_APP', 'EMAIL']
        .filter((channel) => options.suppressAll || (channel === 'IN_APP' && userId === 'three'))
        .map((channel) => ({
          userId,
          scope: 'GLOBAL',
          scopeKey: null as string | null,
          channel,
          enabled: false,
        })),
    );
    const writes: Partial<Record<Batch, number>> = {};
    const table = (batch: Batch) => ({
      createMany: async ({ data }: { data: { organizationId: string }[] }) => {
        expect(data.every((row) => row.organizationId === intent.organizationId)).toBe(true);
        writes[batch] = data.length;
        return { count: data.length - (options.shortWrite === batch ? 1 : 0) };
      },
    });
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const inbox = jest.fn(table('inAppNotification').createMany);
    const deliveries = jest.fn(table('notificationDelivery').createMany);
    type PreferenceQuery = { where: { organizationId: string; userId: { in: string[] } } };
    const findPreferences = jest.fn(async (_query: PreferenceQuery) => preferences);
    const tx = {
      notificationIntent: { updateMany },
      notificationPreference: { findMany: findPreferences },
      notificationQuietHours: { findMany: async () => [] },
      recipientResolution: table('recipientResolution'),
      notificationDelivery: { createMany: deliveries },
      deliveryAttempt: table('deliveryAttempt'),
      inAppNotification: { createMany: inbox },
    };
    const commit = jest.fn();
    const transaction = jest.fn(async (work: (client: typeof tx) => Promise<unknown>) => {
      const summary = await work(tx);
      commit(summary);
      return summary;
    });
    const prisma = { client: tx, transaction } as unknown as PrismaService;
    const profile = parseProvinceProfile({
      provinceId: 'example',
      modules: options.module === 'rfq' ? ['procurement', 'rfq'] : [options.module ?? 'parts'],
    });
    const repository = new NotificationRepository(prisma, rulesForProfile(profile));
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    const resolve = jest.fn(async () => ({ recipients, truncated: false }));
    const worker = new ResolutionWorker(
      repository,
      { resolve },
      {
        owner: 'resolution',
        batchSize: 1,
        leaseSeconds: 60,
        processingBudgetMs: 1_000,
        pollIntervalMs: 60_000,
        backoffMaxSeconds: 600,
        maxRecipients: 10,
        inAppTtlDays: 60,
      },
      logger,
    );
    const dispatch = () =>
      repository.dispatch({
        intent,
        recipients,
        rendered: { errorClass: 'RENDER_FAILED' },
        templateVersion: 1,
        inAppTtlDays: 60,
        rule: INSPECTION_EXPIRING_RULE,
        channelDefaults: CHANNEL_DEFAULTS,
        emailTemplate: null,
      });
    return {
      repository,
      run: () => worker.processIntent(intent),
      defer: () => repository.deferResolution(intent, 'RETRY', now),
      suppress: () => repository.suppress(intent, 'NO_ELIGIBLE_RECIPIENT'),
      dispatch,
      inbox,
      deliveries,
      resolve,
      recipients,
      preferences,
      findPreferences,
      intent,
      updateMany,
      transaction,
      writes,
      commit,
      logger,
    };
  }

  function sellerFixture(ruleKey: string) {
    const h = fixture();
    h.recipients[0]!.role = 'SUPPLIER';
    h.recipients[1]!.role = 'ORGANIZATION_ADMIN';
    h.recipients[2]!.role = 'PROCUREMENT_USER';
    h.recipients.push({ userId: 'four', role: 'AUDITOR', email: null });
    const optIn = { scope: 'CATEGORY', scopeKey: 'SUPPLIERS', channel: 'IN_APP', enabled: true };
    h.preferences.length = 0;
    h.preferences.push(
      ...h.recipients.map(({ userId }) => ({ ...optIn, userId })),
      { ...optIn, userId: 'one', channel: 'EMAIL' },
      { ...optIn, userId: 'two', scope: 'RULE', scopeKey: ruleKey, enabled: false },
    );
    return h;
  }

  return { batches, fixture, sellerFixture };
}

describe('notification dispatch transaction', () => {
  const { batches, fixture, sellerFixture } = dispatchFixtures();

  function policyFixture() {
    const event = insuranceRecorded('ORG_' + ulid(), 2);
    const decision = decideIntake(event, inspectionDelivery);
    if (decision.kind !== 'INTENT') throw new Error('Expected a policy recording intent');
    const h = fixture({ module: 'insurance' });
    const standing = {
      transferred: false,
      counts: true,
      organizationId: event.tenantId,
      assetId: event.payload.assetId,
      policyId: event.aggregateId,
      ownershipGeneration: 2,
    };
    Object.assign(h.intent, decision.intent);
    h.preferences.length = 0;
    for (const userId of ['one', 'two'])
      h.preferences.push({
        userId,
        scope: 'RULE',
        scopeKey: 'insurance.recorded',
        channel: 'IN_APP',
        enabled: userId === 'one',
      });
    const claim = jest.spyOn(h.repository, 'claimPending').mockResolvedValue([]);
    return { ...h, event, standing, claim };
  }

  it('retries failed policy reads and delivers only the scoped opt-in on recovery', async () => {
    const h = policyFixture();
    const { event, standing } = h;
    const respond = jest
      .fn(() => Response.json(standing))
      .mockImplementationOnce(() => new Response('private refusal', { status: 403 }))
      .mockImplementationOnce(() =>
        Response.json({ transferred: false, counts: false }, { status: 503 }),
      )
      .mockImplementationOnce(() => {
        throw new Error('private outage');
      })
      .mockImplementationOnce(() =>
        Response.json({ transferred: false, counts: false, detail: 'private error' }),
      );
    const worker = await policyWorker(h.repository, { resolve: h.resolve }, h.logger, respond);
    const failures = ['REFUSED', 'REFUSED', 'UNREACHABLE', 'MALFORMED_RESPONSE'];
    for (const reason of failures) {
      const claimToken = ulid();
      h.claim.mockResolvedValueOnce([{ ...h.intent, claimToken }]);
      expect(await worker.tick()).toBe(1);
      expect(h.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: h.intent.id, status: 'PENDING', claimToken }),
          data: expect.objectContaining({
            resolutionAttempts: { increment: 1 },
            nextResolutionAt: expect.any(Date),
            lastResolutionError: reason,
            claimToken: null,
            claimOwner: null,
            claimExpiresAt: null,
          }),
        }),
      );
      expect(h.findPreferences).not.toHaveBeenCalled();
      expect(h.writes).toEqual({});
    }
    expect(
      JSON.stringify([
        ...h.logger.warn.mock.calls,
        ...h.logger.error.mock.calls,
        ...h.updateMany.mock.calls,
      ]),
    ).not.toContain('private');
    h.claim.mockResolvedValueOnce([{ ...h.intent, claimToken: ulid() }]);
    expect(await worker.tick()).toBe(1);
    expect(worker.requests).toEqual(
      Array(failures.length + 1).fill({
        url: `https://assets.example.invalid/v1/internal/assets/${standing.assetId}/insurance-policies/${event.aggregateId}/notification-standing`,
        organizationId: event.tenantId,
        correlationId: event.correlationId,
      }),
    );
    expect(h.inbox).toHaveBeenCalledTimes(1);
    expect(h.inbox).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          userId: 'one',
          organizationId: event.tenantId,
          ruleKey: 'insurance.recorded',
          subjectId: event.aggregateId,
          title: 'ثبت بیمه‌نامه در رستا',
        }),
      ],
    });
    expect(h.writes.deliveryAttempt).toBe(1);
  });

  it('isolates two tenant reads and suppresses stale and foreign claims before preferences', async () => {
    const h = policyFixture();
    const foreign = {
      ...h.intent,
      id: ulid(),
      claimToken: ulid(),
      organizationId: 'ORG_' + ulid(),
      correlationId: 'COR_' + ulid(),
    };
    h.claim.mockResolvedValueOnce([h.intent]).mockResolvedValueOnce([foreign]);
    const worker = await policyWorker(h.repository, { resolve: h.resolve }, h.logger, (tenant) =>
      Response.json(
        tenant === h.standing.organizationId
          ? { ...h.standing, ownershipGeneration: 4 }
          : { transferred: false, counts: false },
      ),
    );
    expect(await worker.tick()).toBe(2);
    expect(worker.requests).toHaveLength(2);
    for (const { id, claimToken, organizationId, correlationId } of [h.intent, foreign]) {
      expect(worker.requests).toContainEqual(
        expect.objectContaining({ organizationId, correlationId }),
      );
      expect(h.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id, claimToken, status: 'PENDING' }),
          data: expect.objectContaining({
            status: 'SUPPRESSED',
            terminalReason: 'NO_ELIGIBLE_RECIPIENT',
          }),
        }),
      );
    }
    expect(h.findPreferences).not.toHaveBeenCalled();
    expect(h.writes).toEqual({});
  });

  it('warns and defers without an asset origin', async () => {
    const h = policyFixture();
    h.claim.mockResolvedValueOnce([h.intent]);
    const worker = await policyWorker(
      h.repository,
      { resolve: h.resolve },
      h.logger,
      () => Response.json(h.standing),
      false,
    );
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining('ASSET_SERVICE_URL'));
    await worker.tick();
    expect(worker.requests).toEqual([]);
    expect(h.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastResolutionError: 'UNREACHABLE' }),
      }),
    );
    expect(h.writes).toEqual({});
  });

  const financeNotices = [
    ...settlementNotices.map((notice) => ({ ...notice, actionPath: null })),
    { ...settlementPayeeNotice, actionPath: null },
    walletOpeningNotice,
    ...reservationNotices,
    ...holdNotices,
  ];
  it.each(financeNotices)('dispatches $title once to opted-in readers ($#)', async (notice) => {
    const h = fixture();
    const event = notice.createEvent('ORG-ONE', 'ORG-TWO');
    const decision = decideIntake(event, economicSource, financeRules);
    if (decision.kind !== 'INTENT') throw new Error('Expected a finance intent');
    const isPayee = notice.ruleKey === settlementPayeeNotice.ruleKey;
    const expectedOrganizationId = isPayee ? 'ORG-TWO' : 'ORG-ONE';
    const receipt = isPayee ? decision.additional : decision;
    if (!receipt) throw new Error('Expected a payee intent');
    Object.assign(h.intent, receipt.intent);
    h.recipients[0].role = 'ORGANIZATION_ADMIN';
    h.recipients[1].role = 'SYSTEM_ADMIN';
    const readers = ['one', 'union', 'system'];
    h.recipients.push(
      { userId: 'union', role: 'UNION_ADMIN', email: null },
      { userId: 'system', role: 'SYSTEM_ADMIN', email: null },
      { userId: 'audit', role: 'AUDITOR', email: null },
      { userId: 'mixed', role: 'ORGANIZATION_ADMIN', email: null },
      { userId: 'mixed', role: 'AUDITOR', email: null },
      { userId: 'muted', role: 'UNION_ADMIN', email: null },
    );
    for (const userId of ['union', 'system', 'three', 'audit', 'mixed', 'muted', 'foreign']) {
      h.preferences.push({
        userId,
        scope: 'CATEGORY',
        scopeKey: 'FINANCE',
        channel: 'IN_APP',
        enabled: true,
      });
    }
    h.preferences.push(
      { userId: 'two', scope: 'GLOBAL', scopeKey: null, channel: 'IN_APP', enabled: true },
      { userId: 'one', scope: 'RULE', scopeKey: notice.ruleKey, channel: 'IN_APP', enabled: true },
      { userId: 'one', scope: 'CATEGORY', scopeKey: 'FINANCE', channel: 'EMAIL', enabled: true },
      {
        userId: 'muted',
        scope: 'RULE',
        scopeKey: notice.ruleKey,
        channel: 'IN_APP',
        enabled: false,
      },
    );
    const db = new DatabaseSync(':memory:');
    try {
      // No unique constraint on the inbox. The claim must fence the second dispatch.
      db.exec(`
        CREATE TABLE claim (organization_id, id, claim_token, status);
        CREATE TABLE inbox (organization_id, notice);
      `);
      const { organizationId, id, claimToken, status } = h.intent;
      db.prepare('INSERT INTO claim VALUES (?, ?, ?, ?)').run(
        organizationId,
        id,
        claimToken,
        status,
      );
      type Claim = Pick<NotificationIntent, 'id' | 'status' | 'claimToken'>;
      h.updateMany.mockImplementation(
        async ({ where, data }: { where: Claim; data: Omit<Claim, 'id'> }) => ({
          count: db
            .prepare(
              `UPDATE claim SET status = ?, claim_token = ?
            WHERE organization_id = ? AND id = ? AND claim_token = ? AND status = ?`,
            )
            .run(
              data.status,
              data.claimToken,
              organizationId,
              where.id,
              where.claimToken,
              where.status,
            ).changes,
        }),
      );
      h.inbox.mockImplementation(async ({ data }) => {
        const insert = db.prepare('INSERT INTO inbox VALUES (?, ?)');
        for (const row of data) insert.run(row.organizationId, JSON.stringify(row));
        return { count: data.length };
      });
      await h.run();
      await h.run();
      expect(h.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: expectedOrganizationId,
          fresh: true,
          roles: ['ORGANIZATION_ADMIN', 'UNION_ADMIN', 'SYSTEM_ADMIN'],
          excludedRoles: ['AUDITOR'],
        }),
      );
      const memberIds = [...readers, 'two', 'muted'];
      const filter = h.findPreferences.mock.calls[0]?.[0].where;
      expect(filter?.organizationId).toBe(expectedOrganizationId);
      expect(filter?.userId.in).toHaveLength(memberIds.length);
      expect(filter?.userId.in).toEqual(expect.arrayContaining(memberIds));
      expect(h.updateMany).toHaveBeenCalledTimes(2);
      expect(h.commit).toHaveBeenCalledTimes(1);
      expect(h.inbox).toHaveBeenCalledTimes(1);
      expect(h.inbox.mock.calls[0]?.[0].data).toHaveLength(readers.length);
      const rows = db
        .prepare('SELECT notice FROM inbox WHERE organization_id = ?')
        .all(organizationId)
        .map(({ notice }): unknown => JSON.parse(String(notice)));
      expect(rows).toHaveLength(readers.length);
      for (const userId of readers) {
        expect(rows).toContainEqual(
          expect.objectContaining({
            organizationId: expectedOrganizationId,
            userId,
            ruleKey: notice.ruleKey,
            title: notice.title,
            body: notice.body,
            actionPath: notice.actionPath,
          }),
        );
      }
      expectPrivateFinanceNotice(rows, event, expectedOrganizationId);
      expect(h.deliveries).toHaveBeenCalledTimes(1);
      expect(h.deliveries.mock.calls[0]?.[0].data).toHaveLength(memberIds.length * 2);
      expect(h.deliveries).toHaveBeenCalledWith({
        data: expect.arrayContaining(
          memberIds.map((userId) =>
            expect.objectContaining({
              userId,
              channel: 'EMAIL',
              status: 'SUPPRESSED',
              attemptCount: 0,
            }),
          ),
        ),
      });
    } finally {
      db.close();
    }
  });

  it.each(
    [
      {
        ruleKey: 'reward.rule-changed',
        event: rewardRuleChanged('ORG-ONE', 'USR-ONE', 'RWR_' + ulid(), 2),
        body: 'پیش‌نویس قاعدهٔ پاداش خرید ویرایش شد و همچنان غیرفعال است.',
      },
      {
        ruleKey: 'reward.participation-rule-changed',
        event: participationRuleChanged('ORG-ONE', 'USR-ONE', 2),
        body: 'نسخهٔ جدید قاعدهٔ امتیاز مشارکت ثبت شد.',
      },
      {
        ruleKey: 'reward.recognition-rule-changed',
        event: recognitionRuleChanged('ORG-ONE', 'USR-ONE', 2),
        body: 'نسخهٔ جدید قاعدهٔ سطح و نشان‌ها ثبت شد.',
      },
    ].flatMap((receipt) =>
      [
        { role: 'SYSTEM_ADMIN', auditor: false, consent: true, expected: 1 },
        { role: 'SYSTEM_ADMIN', auditor: false, consent: false, expected: 0 },
        { role: 'SYSTEM_ADMIN', auditor: false, consent: undefined, expected: 0 },
        { role: 'ORGANIZATION_ADMIN', auditor: false, consent: true, expected: 0 },
        { role: 'SYSTEM_ADMIN', auditor: true, consent: true, expected: 0 },
      ].map((scenario) => ({ ...receipt, ...scenario })),
    ),
  )(
    'limits $ruleKey to the current actor role=$role auditor=$auditor consent=$consent',
    async ({ role, auditor, consent, expected, event, ruleKey, body }) => {
      const h = fixture({ module: 'rewards' });
      const decision = decideIntake(event, economicSource, rewardRules);
      if (decision.kind !== 'INTENT') throw new Error('Expected a rule receipt');
      Object.assign(h.intent, decision.intent);
      h.recipients.splice(
        0,
        h.recipients.length,
        { userId: 'USR-TWO', role: 'SYSTEM_ADMIN', email: 'other@example.test' },
        { userId: 'USR-ONE', role, email: 'actor@example.test' },
      );
      if (auditor) h.recipients.push({ userId: 'USR-ONE', role: 'AUDITOR', email: null });
      for (const userId of ['USR-ONE', 'USR-TWO']) {
        const preference = { userId, scope: 'RULE', scopeKey: decision.intent.ruleKey };
        h.preferences.push({ ...preference, channel: 'EMAIL', enabled: true });
        const enabled = userId === 'USR-ONE' ? consent : true;
        if (enabled !== undefined)
          h.preferences.push({ ...preference, channel: 'IN_APP', enabled });
      }
      await h.run();
      expect(h.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'ORG-ONE',
          roles: ['SYSTEM_ADMIN'],
          excludedRoles: ['AUDITOR'],
          fresh: true,
        }),
      );
      expect(h.inbox).toHaveBeenCalledTimes(expected);
      if (expected) {
        expect(h.inbox).toHaveBeenCalledWith({
          data: [
            expect.objectContaining({
              organizationId: 'ORG-ONE',
              userId: 'USR-ONE',
              ruleKey,
              actionPath: '/rewards/rules',
              body,
            }),
          ],
        });
      }
      if (role !== 'SYSTEM_ADMIN' || auditor) {
        expect(h.deliveries).not.toHaveBeenCalled();
      } else {
        expect(h.deliveries).toHaveBeenCalledWith({
          data: expect.arrayContaining([
            expect.objectContaining({
              userId: 'USR-ONE',
              channel: 'EMAIL',
              status: 'SUPPRESSED',
              attemptCount: 0,
              suppressionReason: 'NO_EMAIL_TEMPLATE',
            }),
            expect.objectContaining({
              userId: 'USR-ONE',
              channel: 'IN_APP',
              status: expected ? 'SENT' : 'SUPPRESSED',
              attemptCount: expected,
            }),
          ]),
        });
        expect(h.writes.notificationDelivery).toBe(2);
      }
    },
  );

  it.each([
    { organizationId: 'ORG-ONE', userId: 'USR-TWO' },
    { organizationId: 'ORG-TWO', userId: 'USR-ONE' },
  ])(
    'suppresses a recognition receipt before reading preferences for $userId in $organizationId',
    async ({ organizationId, userId }) => {
      const h = fixture({ module: 'rewards' });
      const event = recognitionRuleChanged('ORG-ONE', 'USR-ONE', 1);
      const decision = decideIntake(event, economicSource, rewardRules);
      if (decision.kind !== 'INTENT') throw new Error('Expected a recognition receipt');
      Object.assign(h.intent, decision.intent, { organizationId });
      h.recipients.splice(0, h.recipients.length, {
        userId,
        role: 'SYSTEM_ADMIN',
        email: 'admin@example.test',
      });

      await h.run();

      expect(h.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'SUPPRESSED',
            terminalReason: 'NO_ELIGIBLE_RECIPIENT',
          }),
        }),
      );
      expect(h.findPreferences).not.toHaveBeenCalled();
      expect(h.writes).toEqual({});
    },
  );

  it.each([true, false])(
    'limits same-label notices to the owner with consent=%s',
    async (enabled) => {
      const h = fixture({ module: 'rewards' });
      const event = rewardLevelChanged('ORG-ONE', 'USR-ONE', 'Gold', 'Gold', 2, 100);
      const decision = decideIntake(event, economicSource, rewardRules);
      if (decision.kind !== 'INTENT') throw new Error('Expected a level intent');
      Object.assign(h.intent, decision.intent);
      h.recipients[0].userId = 'USR-ONE';
      for (const { userId } of h.recipients) {
        h.preferences.push({
          userId,
          scope: 'RULE',
          scopeKey: decision.intent.ruleKey,
          channel: 'IN_APP',
          enabled: userId !== 'USR-ONE' || enabled,
        });
      }
      await h.run();
      expect(h.inbox).toHaveBeenCalledTimes(enabled ? 1 : 0);
      if (enabled) {
        expect(h.inbox).toHaveBeenCalledWith({
          data: [
            expect.objectContaining({
              organizationId: 'ORG-ONE',
              userId: 'USR-ONE',
              ruleKey: 'reward.level-changed',
              actionPath: '/rewards',
            }),
          ],
        });
      }
    },
  );

  const sellerReceipts = [
    {
      ruleKey: 'order.cancelled-supplier',
      envelope: (supplier: string) => orderCancelled(orderFulfilled('ORG-BUYER', supplier)),
      title: 'سفارش قطعات لغو شد',
      body: 'آماده‌سازی و ارسال این سفارش را متوقف کنید. جزئیات را در صفحه سفارش ببینید.',
    },
    {
      ruleKey: 'order.created-supplier',
      envelope: (supplier: string) => orderCreated('ORG-BUYER', supplier),
      title: 'سفارش جدید قطعات دریافت شد',
      body: 'برای بررسی سفارش، جزئیات آن را ببینید.',
    },
    {
      ruleKey: 'order.funds-held-supplier',
      envelope: (supplier: string) => orderFundsHeld.makeEvent('ORG-BUYER', supplier),
      title: 'سفارش قطعات در انتظار تأیید شماست',
      body: 'جزئیات سفارش را بررسی کنید و در صورت پذیرش، آن را تأیید کنید.',
    },
    {
      ruleKey: 'order.confirmed-supplier',
      envelope: (supplier: string) => orderConfirmed('ORG-BUYER', supplier),
      title: 'پذیرش سفارش قطعات ثبت شد',
      body: 'برای پیگیری سفارش، جزئیات آن را ببینید.',
    },
    {
      ruleKey: 'order.disputed-supplier',
      envelope: (supplier: string) => orderDisputes[0]!.makeEvent('ORG-BUYER', supplier),
      title: 'برای سفارش قطعات اختلاف ثبت شد',
      body: 'برای بررسی وضعیت اختلاف، جزئیات سفارش را ببینید.',
    },
    ...disputeResolutions.map(({ makeEvent, outcome, ruleKey }) => ({
      ruleKey: ruleKey + '-supplier',
      envelope: (supplier: string) => makeEvent('ORG-BUYER', supplier),
      title: 'نتیجهٔ رسیدگی به اختلاف سفارش قطعات ثبت شد',
      body:
        (outcome === 'SETTLE'
          ? 'روند انجام سفارش از سر گرفته شد.'
          : 'فرایند لغو سفارش آغاز شد. این پیام تأیید بازگشت وجه نیست.') +
        ' برای پیگیری، جزئیات سفارش را ببینید.',
    })),
    {
      ruleKey: 'order.fulfilled-supplier',
      envelope: (supplier: string) => orderFulfilled('ORG-BUYER', supplier),
      title: 'سفارش قطعات در انتظار تأیید دریافت از سوی خریدار است',
      body: 'انجام سفارش ثبت شد. وضعیت تأیید دریافت را در صفحهٔ سفارش پیگیری کنید.',
    },
    {
      ruleKey: 'order.receipt-confirmed-supplier',
      envelope: (supplier: string) => orderReceiptConfirmed(orderFulfilled('ORG-BUYER', supplier)),
      title: 'خریدار دریافت سفارش قطعات را تأیید کرد',
      body: 'برای بررسی جزئیات، صفحهٔ سفارش را ببینید.',
    },
    {
      ruleKey: 'order.failed-supplier',
      envelope: (supplier: string) => orderFailed('ORG-BUYER', supplier),
      title: 'ادامهٔ سفارش قطعات امکان‌پذیر نیست',
      body: 'این سفارش را آماده یا ارسال نکنید. جزئیات را در صفحه سفارش ببینید.',
    },
    {
      ruleKey: 'order.settlement-started-supplier',
      envelope: (supplier: string) => orderSettlementStarted('ORG-BUYER', supplier),
      title: 'تلاش برای تسویهٔ سفارش قطعات آغاز شد',
      body: 'برای بررسی نتیجه، جزئیات سفارش را ببینید.',
    },
    {
      ruleKey: 'order.settlement-failed-supplier',
      envelope: (supplier: string) => orderSettlementFailed('ORG-BUYER', supplier),
      title: 'نتیجهٔ تلاش برای تسویهٔ سفارش قطعات تأیید نشد',
      body: 'برای بررسی وضعیت فعلی، جزئیات سفارش را ببینید.',
    },
    {
      ruleKey: 'order.completed-supplier',
      envelope: (supplier: string) => orderCompleted(orderFulfilled('ORG-BUYER', supplier)),
      title: 'سفارش قطعات تکمیل شد',
      body: 'جزئیات سفارش تکمیل‌شده را در صفحه سفارش ببینید.',
    },
    {
      ruleKey: 'offer.published',
      envelope: offerPublished,
      title: 'پیشنهاد فروش شما منتشر شد',
      body: 'برای بررسی وضعیت فعلی، فهرست پیشنهادهای فروش را ببینید.',
    },
    {
      ruleKey: 'offer.updated',
      envelope: offerUpdated,
      title: 'نمایش پیشنهاد فروش شما متوقف شد',
      body: 'برای بررسی وضعیت فعلی، فهرست پیشنهادهای فروش را ببینید.',
    },
    {
      ruleKey: 'review.submitted',
      envelope: reviewSubmitted,
      title: 'برای سفارش شما ارزیابی ثبت شد',
      body: 'جزئیات سفارش را در صفحه سفارش ببینید.',
    },
  ];

  it.each(sellerReceipts)('writes a private $ruleKey receipt with consent', async (receipt) => {
    const organizationId = 'ORG_' + ulid();
    const { ruleKey, envelope, title, body } = receipt;
    const h = sellerFixture(ruleKey);
    const event = envelope(organizationId);
    const decision = decideIntake(event, marketplaceSource, financeRules);
    if (decision.kind !== 'INTENT') throw new Error('Expected a seller receipt');
    const seller = decision.additional ?? decision;
    expect(seller.intent.ruleKey).toBe(ruleKey);
    Object.assign(h.intent, seller.intent);
    await h.run();
    expect(h.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId,
        fresh: true,
        roles: ['ORGANIZATION_ADMIN', 'SUPPLIER'],
        excludedRoles: ['AUDITOR'],
      }),
    );
    expect(h.findPreferences).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId, userId: { in: ['one', 'two'] } },
      }),
    );
    expect(h.inbox).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          organizationId,
          userId: 'one',
          ruleKey,
          subjectId: event.aggregateId,
          title,
          body,
          actionPath:
            event.aggregateType === 'Offer' ? '/marketplace/offers' : '/orders/' + event.streamKey,
        }),
      ],
    });
    expect(h.writes).toEqual({
      recipientResolution: 2,
      notificationDelivery: 4,
      deliveryAttempt: 1,
      inAppNotification: 1,
    });
    expect(h.deliveries).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        ...['one', 'two'].map((userId) =>
          expect.objectContaining({
            userId,
            channel: 'EMAIL',
            status: 'SUPPRESSED',
            attemptCount: 0,
          }),
        ),
        expect.objectContaining({
          userId: 'two',
          channel: 'IN_APP',
          status: 'SUPPRESSED',
          suppressionReason: 'PREFERENCE_OPT_OUT',
        }),
      ]),
    });
  });

  it.each([
    { makeEvent: orderConfirmed, buyerRule: 'order.confirmed' },
    ...returnDecisions.map(({ makeEvent, ruleKey }) => ({ makeEvent, buyerRule: ruleKey })),
    { makeEvent: returnReceived, buyerRule: 'return.received' },
    { makeEvent: returnInspected, buyerRule: 'return.inspected' },
    { makeEvent: returnResolved, buyerRule: 'return.resolved' },
  ])(
    'requires supplier consent for $buyerRule and excludes auditors even with consent',
    async ({ makeEvent, buyerRule }) => {
      const organizationId = 'ORG_' + ulid();
      const event = makeEvent('ORG-BUYER', organizationId);
      const decision = decideIntake(event, marketplaceSource, financeRules);
      if (decision.kind !== 'INTENT' || !decision.additional) {
        throw new Error('Expected a supplier receipt');
      }
      const h = fixture();
      Object.assign(h.intent, decision.additional.intent);
      h.recipients[0]!.role = 'SUPPLIER';
      h.recipients[1]!.role = 'ORGANIZATION_ADMIN';
      h.recipients[2]!.role = 'SUPPLIER';
      h.recipients.push(
        { userId: 'seller', role: 'SUPPLIER', email: null },
        { userId: 'foreign-consent', role: 'SUPPLIER', email: null },
        { userId: 'purchaser', role: 'PROCUREMENT_USER', email: null },
        { userId: 'auditor', role: 'AUDITOR', email: null },
        { userId: 'mixed', role: 'SUPPLIER', email: null },
        { userId: 'mixed', role: 'AUDITOR', email: null },
      );
      const ruleKey = buyerRule + '-supplier';
      const consent = {
        organizationId,
        scope: 'RULE',
        scopeKey: ruleKey,
        channel: 'IN_APP',
        enabled: true,
      };
      const saved = [
        { ...consent, userId: 'one', scope: 'GLOBAL', scopeKey: null },
        { ...consent, userId: 'two' },
        { ...consent, userId: 'three', scopeKey: buyerRule },
        { ...consent, userId: 'seller' },
        { ...consent, userId: 'foreign-consent', organizationId: 'ORG-FOREIGN' },
        { ...consent, userId: 'former-member' },
        { ...consent, userId: 'purchaser' },
        { ...consent, userId: 'auditor' },
        { ...consent, userId: 'mixed' },
      ];
      h.findPreferences.mockImplementation(async ({ where }) =>
        saved.filter(
          (row) =>
            row.organizationId === where.organizationId && where.userId.in.includes(row.userId),
        ),
      );
      await h.run();
      expect(h.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId,
          fresh: true,
          roles: ['ORGANIZATION_ADMIN', 'SUPPLIER'],
          excludedRoles: ['AUDITOR'],
        }),
      );
      expect(h.findPreferences).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId,
            userId: { in: ['one', 'two', 'three', 'seller', 'foreign-consent'] },
          },
        }),
      );
      expect(h.inbox).toHaveBeenCalledTimes(1);
      expect(h.inbox).toHaveBeenCalledWith({
        data: ['two', 'seller'].map((userId) =>
          expect.objectContaining({
            organizationId,
            userId,
            ruleKey,
            subjectId: event.aggregateId,
          }),
        ),
      });
      expect(h.commit).toHaveBeenCalledWith(
        expect.objectContaining({ inApp: 2, emailQueued: 0, emailDeferred: 0 }),
      );
    },
  );

  it.each(supplierDecisions)('applies scoped opt-in and rule opt-out to %s', async (name) => {
    const h = fixture();
    const event = supplierTransition(name);
    const decision = decideIntake(event, supplierDelivery, financeRules);
    if (decision.kind !== 'INTENT') throw new Error('Expected a supplier decision');
    Object.assign(h.intent, decision.intent);
    for (const recipient of h.recipients) recipient.role = 'SUPPLIER';
    h.preferences.length = 0;
    h.preferences.push(
      ...['one', 'two'].map((userId) => ({
        userId,
        scope: 'CATEGORY',
        scopeKey: 'SUPPLIERS',
        channel: 'IN_APP',
        enabled: true,
      })),
      {
        userId: 'two',
        scope: 'RULE',
        scopeKey: decision.rule.ruleKey,
        channel: 'IN_APP',
        enabled: false,
      },
    );
    await h.run();
    expect(h.findPreferences).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: event.tenantId, userId: { in: ['one', 'two', 'three'] } },
      }),
    );
    expect(h.inbox).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          organizationId: event.tenantId,
          userId: 'one',
          ruleKey: decision.rule.ruleKey,
          subjectId: event.aggregateId,
          actionPath: '/suppliers/' + event.streamKey,
        }),
      ],
    });
    expect(h.writes.deliveryAttempt).toBe(1);
    expect(h.deliveries).toHaveBeenCalledWith({
      data: expect.arrayContaining(
        ['two', 'three'].map((userId) =>
          expect.objectContaining({
            userId,
            channel: 'IN_APP',
            status: 'SUPPRESSED',
            suppressionReason: 'PREFERENCE_OPT_OUT',
          }),
        ),
      ),
    });
  });

  it.each(claimNotices)(
    'writes one $outcome notice per opted-in reviewer',
    async ({ makeEvent, ruleKey, body }) => {
      const h = fixture({ module: 'insurance' });
      const event = makeEvent('ORG_' + ulid());
      const decision = decideIntake(event, inspectionDelivery);
      if (decision.kind !== 'INTENT') throw new Error('Expected a claim intent');
      Object.assign(h.intent, decision.intent);
      h.preferences.length = 0;
      h.preferences.push(
        { userId: 'one', scope: 'CATEGORY', scopeKey: 'CLAIMS', channel: 'IN_APP', enabled: true },
        {
          userId: 'two',
          scope: 'RULE',
          scopeKey: decision.rule.ruleKey,
          channel: 'IN_APP',
          enabled: true,
        },
      );
      await h.run();
      expect(h.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: event.tenantId, fresh: true }),
      );
      expect(h.findPreferences).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: event.tenantId, userId: { in: ['one', 'two', 'three'] } },
        }),
      );
      expect(h.inbox).toHaveBeenCalledTimes(1);
      expect(h.inbox).toHaveBeenCalledWith({
        data: ['one', 'two'].map((userId) =>
          expect.objectContaining({
            organizationId: event.tenantId,
            userId,
            ruleKey,
            actionPath: `/assets/${event.payload.assetId}#insurance-claims`,
            body,
          }),
        ),
      });
      expect(h.writes.deliveryAttempt).toBe(2);
    },
  );

  it.each(orderNotifications)(
    'limits $scenario to eligible buyer inboxes',
    async ({ makeEvent, ruleKey }) => {
      const h = fixture();
      h.preferences.length = 0;
      for (const recipient of h.recipients) {
        recipient.role = recipient.userId === 'one' ? 'ORGANIZATION_ADMIN' : 'PROCUREMENT_USER';
        // Even an explicit opt-in cannot send order details by email.
        h.preferences.push({
          userId: recipient.userId,
          scope: 'CATEGORY',
          scopeKey: 'ORDERS',
          channel: 'EMAIL',
          enabled: true,
        });
      }
      h.preferences.push({
        userId: 'three',
        scope: 'CATEGORY',
        scopeKey: 'ORDERS',
        channel: 'IN_APP',
        enabled: false,
      });
      const event = makeEvent('ORG-BUYER', 'ORG-SUPPLIER');
      const decision = decideIntake(
        event,
        { topic: 'rasta.marketplace.v1', partition: 0 },
        rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules: ['parts'] })),
      );
      if (decision.kind !== 'INTENT') throw new Error('Expected an order intent');
      Object.assign(h.intent, decision.intent);
      await h.run();
      expect(h.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'ORG-BUYER',
          roles: ['ORGANIZATION_ADMIN', 'PROCUREMENT_USER'],
        }),
      );
      expect(h.inbox).toHaveBeenCalledTimes(1);
      expect(h.inbox).toHaveBeenCalledWith({
        data: ['one', 'two'].map((userId) =>
          expect.objectContaining({
            organizationId: 'ORG-BUYER',
            userId,
            ruleKey,
            actionPath:
              (event.aggregateType === 'ReturnRequest' ? '/returns/' : '/orders/') +
              event.aggregateId,
          }),
        ),
      });
      expect(h.deliveries).toHaveBeenCalledWith({
        data: expect.arrayContaining([
          expect.objectContaining({
            userId: 'three',
            channel: 'IN_APP',
            status: 'SUPPRESSED',
            suppressionReason: 'PREFERENCE_OPT_OUT',
          }),
          ...h.recipients.map(({ userId }) =>
            expect.objectContaining({
              userId,
              channel: 'EMAIL',
              status: 'SUPPRESSED',
              attemptCount: 0,
              suppressionReason: 'NO_EMAIL_TEMPLATE',
            }),
          ),
        ]),
      });
      expect(h.writes.notificationDelivery).toBe(2 * h.recipients.length);
    },
  );

  it.each([
    ['authorized', undefined],
    ['escalated', undefined],
    ['uncreditedEscalated', undefined],
    ['capture', undefined],
    ['compensated', undefined],
    ['declined', undefined],
    ['refunded', undefined],
    ['resolved', 'مبلغ پرداخت به پرداخت‌کننده بازگردانده شد.'],
    ['uncreditedDeclined', 'درخواست بازپرداخت رد شد.'],
    ['notReached', 'درخواست بازپرداخت به ارائه‌دهندهٔ خدمات پرداخت نرسید.'],
  ] as const)(
    'routes the %s payment notice only to opted-in admin inboxes with zero email attempts',
    async (outcome, resolutionBody) => {
      const h = fixture();
      const scope =
        outcome === 'authorized'
          ? { scope: 'RULE', scopeKey: 'payment.authorized' }
          : { scope: 'GLOBAL', scopeKey: null };
      for (const recipient of h.recipients) {
        recipient.role = 'ORGANIZATION_ADMIN';
        h.preferences.push({
          userId: recipient.userId,
          ...scope,
          channel: 'EMAIL',
          enabled: true,
        });
      }
      const muteSecond =
        outcome === 'capture' || outcome === 'compensated' || resolutionBody !== undefined;
      if (muteSecond) {
        h.preferences.push({
          userId: 'two',
          scope: 'CATEGORY',
          scopeKey: 'FINANCE',
          channel: 'IN_APP',
          enabled: false,
        });
      }
      if (outcome === 'authorized') {
        h.preferences.push({ userId: 'one', ...scope, channel: 'IN_APP', enabled: true });
      }
      const event =
        outcome === 'authorized'
          ? paymentAuthorized('org-a')
          : refundEvents('org-a', 'PAY_1')[outcome];
      const decision = decideIntake(
        event,
        { topic: 'rasta.economic.v1', partition: 0 },
        rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules: ['parts'] })),
      );
      if (decision.kind !== 'INTENT') throw new Error('Expected a payment intent');
      Object.assign(h.intent, decision.intent);
      await h.run();
      expect(h.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-a',
          roles: ['ORGANIZATION_ADMIN'],
          correlationId: event.correlationId,
        }),
      );
      expect(h.inbox).toHaveBeenCalledTimes(1);
      const eligible = muteSecond || outcome === 'authorized' ? ['one'] : ['one', 'two'];
      expect(h.inbox).toHaveBeenCalledWith({
        data: eligible.map((userId) =>
          expect.objectContaining({
            organizationId: 'org-a',
            userId,
            actionPath: '/wallet',
            title: expect.stringContaining('شبیه‌سازی‌شده'),
            ...(resolutionBody && {
              ruleKey: 'payment.reconciliation-resolved',
              title: 'نتیجهٔ بازپرداخت شبیه‌سازی‌شده',
              body: resolutionBody,
            }),
            ...(outcome === 'capture' && {
              ruleKey: 'payment.capture-unreconciled',
              severity: 'WARNING',
              title: 'پرداخت شبیه‌سازی‌شده نیاز به بررسی دارد',
              body: 'واریز به کیف پول سازمان تأیید نشده است. برای پیگیری، گردش حساب را بررسی کنید.',
            }),
            ...(outcome === 'compensated' && {
              ruleKey: 'payment.failed',
              severity: 'WARNING',
              subjectId: event.aggregateId,
              title: 'شارژ شبیه‌سازی‌شدهٔ کیف پول ناموفق بود',
              body: 'در شبیه‌سازی، مبلغ پرداخت به پرداخت‌کننده بازگردانده شد. وضعیت درخواست شارژ را در کیف پول سازمان بررسی کنید.',
            }),
          }),
        ),
      });
      expect(h.deliveries).toHaveBeenCalledTimes(1);
      expect(h.deliveries).toHaveBeenCalledWith({
        data: expect.arrayContaining(
          h.recipients.map(({ userId }) =>
            expect.objectContaining({
              userId,
              channel: 'EMAIL',
              status: 'SUPPRESSED',
              attemptCount: 0,
              suppressionReason: 'NO_EMAIL_TEMPLATE',
            }),
          ),
        ),
      });
      expect(h.writes.notificationDelivery).toBe(2 * h.recipients.length);
    },
  );

  it.each([
    ['org-a', 'AST-SEED-1'],
    ['org-b', `AST_${ulid()}`],
  ])(
    'dispatches the exact inspection link only to opted-in recipients in %s',
    async (organizationId, assetId) => {
      const h = fixture();
      const decision = decideIntake(inspectionEvent(organizationId, assetId), inspectionDelivery);
      if (decision.kind !== 'INTENT') throw new Error('Expected an inspection intent');
      Object.assign(h.intent, decision.intent);
      await h.run();
      expect(h.inbox).toHaveBeenCalledTimes(1);
      expect(h.inbox).toHaveBeenCalledWith({
        data: ['one', 'two'].map((userId) =>
          expect.objectContaining({
            organizationId,
            userId,
            subjectId: 'inspection-a',
            actionPath: `/assets/${assetId}`,
          }),
        ),
      });
    },
  );

  it.each([undefined, null, '', ' \t\n'])(
    'refuses every resolution write with claim token %p',
    async (token) => {
      const h = fixture();
      // Simulate a partial row arriving at runtime despite the generated type.
      if (token === undefined) Reflect.deleteProperty(h.intent, 'claimToken');
      else h.intent.claimToken = token;

      const deferred = await h.defer();
      const suppressed = await h.suppress();
      await expect(h.dispatch()).rejects.toBeInstanceOf(LeaseLostError);
      expect(deferred).toBe(false);
      expect(suppressed).toBe(false);
      expect(h.updateMany).not.toHaveBeenCalled();
      expect(h.transaction).not.toHaveBeenCalled();
      expect(h.writes).toEqual({});
    },
  );

  it.each(['defer', 'suppress'] as const)(
    'keeps the pending claim fence for %s',
    async (action) => {
      const h = fixture();
      h.intent.claimToken = ' claim-a ';
      await expect(h[action]()).resolves.toBe(true);
      h.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(h[action]()).resolves.toBe(false);
      expect(h.updateMany).toHaveBeenCalledTimes(2);
      expect(h.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: h.intent.id, claimToken: ' claim-a ', status: 'PENDING' },
        }),
      );
    },
  );

  it('stops dispatch before dependent writes when a valid claim has been replaced', async () => {
    const h = fixture();
    h.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(h.dispatch()).rejects.toBeInstanceOf(LeaseLostError);
    expect(h.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: h.intent.id, claimToken: 'claim-a', status: 'PENDING' },
      }),
    );
    expect(h.writes).toEqual({});
    expect(h.commit).not.toHaveBeenCalled();
  });

  it.each(batches)('rejects a short %s write before commit or success reporting', async (batch) => {
    const h = fixture({ shortWrite: batch });
    await expect(h.run()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(h.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'DISPATCHED' }) }),
    );
    expect(h.writes[batch]).toBeGreaterThan(1);
    expect(h.commit).not.toHaveBeenCalled();
    expect(h.logger.info).not.toHaveBeenCalled();
  });

  it('commits mixed channel batches at their individual sizes', async () => {
    const h = fixture();
    await h.run();
    expect(h.writes).toEqual({
      recipientResolution: 3,
      notificationDelivery: 6,
      deliveryAttempt: 2,
      inAppNotification: 2,
    });
    expect(h.commit).toHaveBeenCalledWith({
      deliveries: 6,
      inApp: 2,
      inAppSuppressed: 1,
      emailQueued: 2,
      emailSuppressed: 1,
      emailDeferred: 0,
    });
    expect(h.logger.info).toHaveBeenCalledTimes(1);
  });

  it('records failed render attempts without inbox rows', async () => {
    const h = fixture();
    h.intent.contextData = {};
    await h.run();
    expect(h.writes).toEqual({
      recipientResolution: 3,
      notificationDelivery: 6,
      deliveryAttempt: 2,
    });
    expect(h.commit).toHaveBeenCalledWith(expect.objectContaining({ inApp: 0, emailQueued: 2 }));
  });

  it('commits fully suppressed deliveries without attempts or inbox rows', async () => {
    const h = fixture({ suppressAll: true });
    await h.run();
    expect(h.writes).toEqual({ recipientResolution: 3, notificationDelivery: 6 });
    expect(h.commit).toHaveBeenCalledWith({
      deliveries: 6,
      inApp: 0,
      inAppSuppressed: 3,
      emailQueued: 0,
      emailSuppressed: 3,
      emailDeferred: 0,
    });
  });
});

describe('settleAttempt', () => {
  const delivery = {
    id: 'delivery-a',
    organizationId: 'org-a',
    claimToken: 'sample-claim',
    attemptCount: 1,
    maxAttempts: 3,
  };
  const startedAt = new Date('2026-01-01T00:00:00.123Z');
  const finishedAt = new Date('2026-01-01T00:00:00.456Z');
  const success = {
    delivery,
    startedAt,
    finishedAt,
    outcome: 'SUCCESS',
    errorClass: null,
    nextAttemptAt: null,
  } as const;
  const retry = {
    ...success,
    outcome: 'TRANSIENT_FAILURE',
    errorClass: 'TIMEOUT',
    nextAttemptAt: new Date('2026-01-01T00:00:05.456Z'),
  } as const;

  function fixture(replacement: Record<string, unknown> | null = {}, fencedCount = 1) {
    const updateMany = jest.fn().mockResolvedValue({ count: fencedCount });
    const create = jest.fn(async ({ data }: { data: Omit<DeliveryAttempt, 'createdAt'> }) =>
      replacement === null
        ? null
        : {
            ...data,
            startedAt: new Date(data.startedAt),
            finishedAt: new Date(data.finishedAt),
            ...replacement,
          },
    );
    const tx = { notificationDelivery: { updateMany }, deliveryAttempt: { create } };
    const commit = jest.fn();
    const transaction = async (work: (client: typeof tx) => Promise<unknown>) => {
      const result = await work(tx);
      commit(result);
      return result;
    };
    const repository = new NotificationRepository({ transaction } as unknown as PrismaService);
    const publish = jest.fn().mockResolvedValue(undefined);
    return { repository, tx, create, updateMany, publish, commit };
  }

  it.each([
    ['missing row', null],
    ['attempt id', { id: 'other-attempt' }],
    ['tenant', { organizationId: 'org-b' }],
    ['delivery', { deliveryId: 'delivery-b' }],
    ['sequence', { attemptNo: 1 }],
    ['outcome', { outcome: 'PERMANENT_FAILURE' }],
    ['unexpected error', { errorClass: 'TIMEOUT' }],
    ['missing error field', { errorClass: undefined }],
    ['start time', { startedAt: new Date(startedAt.getTime() + 1) }],
    ['finish time', { finishedAt: new Date(finishedAt.getTime() - 1) }],
    ['missing start time', { startedAt: null }],
    ['malformed finish time', { finishedAt: finishedAt.toISOString() }],
    ['invalid date', { finishedAt: new Date(NaN) }],
  ] as const)('rejects a mismatched %s before publication or commit', async (_field, change) => {
    const { repository, publish, commit } = fixture(change);
    await expect(repository.settleAttempt({ ...success, publish })).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Unexpected notification attempt creation result',
    });
    expect(publish).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it('rejects a retry with a different error class even without a publisher', async () => {
    const { repository, commit } = fixture({ errorClass: 'OTHER' });
    await expect(repository.settleAttempt(retry)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(commit).not.toHaveBeenCalled();
  });

  it('stops at a lost lease before writing or publishing', async () => {
    const { repository, create, publish, commit } = fixture({}, 0);
    await expect(repository.settleAttempt({ ...success, publish })).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    expect(create).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it('publishes a confirmed success once in the settlement transaction', async () => {
    const { repository, create, publish, tx, commit } = fixture();
    await expect(repository.settleAttempt({ ...success, publish })).resolves.toBe('SENT');
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0].data).toEqual({
      id: expect.any(String),
      organizationId: delivery.organizationId,
      deliveryId: delivery.id,
      attemptNo: 2,
      outcome: success.outcome,
      errorClass: null,
      startedAt,
      finishedAt,
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(tx);
    expect(commit).toHaveBeenCalledWith('SENT');
  });

  it('commits a confirmed transient failure with its retry time', async () => {
    const { repository, updateMany, commit } = fixture();
    await expect(repository.settleAttempt(retry)).resolves.toBe('RETRY');
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: delivery.id,
        organizationId: delivery.organizationId,
        claimToken: delivery.claimToken,
        status: 'SENDING',
      },
      data: expect.objectContaining({
        status: 'QUEUED',
        attemptCount: 2,
        lastErrorClass: retry.errorClass,
        nextAttemptAt: retry.nextAttemptAt,
      }),
    });
    expect(commit).toHaveBeenCalledWith('RETRY');
  });
});

describe('provincial notification claims', () => {
  const mailClaim = { id: 'delivery-a', organizationId: 'org-a', claimToken: 'first' };
  const context = createSystemContext({ organizationId: 'org-a', correlationId: 'sample-mail' });
  const databaseNow = 10_000;
  const leaseSeconds = 73;
  const liveRow = {
    ...mailClaim,
    channel: 'EMAIL',
    status: 'SENDING',
    expiresAt: databaseNow + 1,
  };

  it.each([
    ['one millisecond left', liveRow, true],
    ['another tenant', { ...liveRow, organizationId: 'org-b' }, false],
    ['another delivery', { ...liveRow, id: 'delivery-b' }, false],
    ['another channel', { ...liveRow, channel: 'IN_APP' }, false],
    ['requeued', { ...liveRow, status: 'QUEUED' }, false],
    ['reclaimed', { ...liveRow, claimToken: 'replacement' }, false],
    ['expired', { ...liveRow, expiresAt: databaseNow - 1 }, false],
    ['at expiry', { ...liveRow, expiresAt: databaseNow }, false],
    ['no expiry', { ...liveRow, expiresAt: null }, false],
  ] as const)(
    'renews only a live mail claim from database time (%s)',
    async (_case, row, expected) => {
      const db = new DatabaseSync(':memory:');
      try {
        db.function('clock_timestamp', () => databaseNow);
        db.exec(`CREATE TABLE notification_delivery (
        id, organization_id, claim_token, channel, status, claim_expires_at, updated_at
      )`);
        db.prepare('INSERT INTO notification_delivery VALUES (?, ?, ?, ?, ?, ?, NULL)').run(
          row.id,
          row.organizationId,
          row.claimToken,
          row.channel,
          row.status,
          row.expiresAt,
        );
        const query = jest.fn((strings: TemplateStringsArray, ...values: (string | number)[]) => {
          // SQLite models time in milliseconds and has no row locks.
          const sql = strings
            .join('?')
            .replace('FOR UPDATE SKIP LOCKED', '')
            .replace('make_interval(secs => ?)', '(? * 1000)');
          return db.prepare(sql).all(...values);
        });
        const prisma = { client: { $queryRaw: query } } as unknown as PrismaService;
        const repository = new NotificationRepository(prisma);
        await expect(
          runWithContext(context, () => repository.renewMailClaim(mailClaim, leaseSeconds)),
        ).resolves.toBe(expected);
        expect(query).toHaveBeenCalledTimes(1);
        expect(query).toHaveBeenCalledWith(
          expect.any(Array),
          mailClaim.organizationId,
          mailClaim.id,
          mailClaim.claimToken,
          leaseSeconds,
        );
        expect(db.prepare('SELECT * FROM notification_delivery').all()).toEqual([
          {
            id: row.id,
            organization_id: row.organizationId,
            claim_token: row.claimToken,
            channel: row.channel,
            status: row.status,
            claim_expires_at: expected ? databaseNow + leaseSeconds * 1000 : row.expiresAt,
            updated_at: expected ? databaseNow : null,
          },
        ]);
      } finally {
        db.close();
      }
    },
  );

  it('refuses another tenant’s mail claim before running raw SQL', async () => {
    const query = jest.fn();
    const prisma = { client: { $queryRaw: query } } as unknown as PrismaService;
    const repository = new NotificationRepository(prisma);
    const foreign = { ...mailClaim, organizationId: 'org-b' };
    await expect(
      runWithContext(context, () => repository.renewMailClaim(foreign, leaseSeconds)),
    ).resolves.toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  const supplierKeys = [
    'supplier.qualified',
    'supplier.rejected',
    'supplier.suspended',
    'supplier.reinstated',
  ];
  const financeKeys = [
    'settlement.completed',
    'settlement.completed-payee',
    'settlement.refused',
    'wallet.opened',
    'funds.held',
    'funds.released',
    'payment.authorized',
    'payment.completed',
    'payment.failed',
    'payment.refund-unreconciled',
    'payment.refunded',
    'payment.refund-failed',
    'payment.capture-unreconciled',
    'payment.reconciliation-resolved',
    'payment.reconciliation-escalated',
  ];
  it.each([
    {
      modules: ['parts'],
      keys: [
        'inspection.expiring',
        ...financeKeys,
        'offer.published',
        'offer.updated',
        'order.created',
        'order.created-supplier',
        'order.funds-held',
        'order.funds-held-supplier',
        'order.confirmed',
        'order.confirmed-supplier',
        'order.fulfilled',
        'order.fulfilled-supplier',
        'order.receipt-confirmed',
        'order.receipt-confirmed-supplier',
        'order.cancelled',
        'order.cancelled-supplier',
        'order.completed',
        'order.completed-supplier',
        'review.submitted',
        'order.failed',
        'order.failed-supplier',
        'order.settlement-started',
        'order.settlement-started-supplier',
        'order.settlement-failed',
        'order.settlement-failed-supplier',
        'order.disputed',
        'order.disputed-supplier',
        'order.dispute-resolved',
        'order.dispute-resolved-supplier',
        'return.requested',
        'return.requested-supplier',
        'return.authorized',
        'return.authorized-supplier',
        'return.rejected',
        'return.rejected-supplier',
        'return.cancelled',
        'return.cancelled-supplier',
        'return.in-transit',
        'return.in-transit-supplier',
        'return.received',
        'return.received-supplier',
        'return.inspected',
        'return.inspected-supplier',
        'return.resolved',
        'return.resolved-supplier',
        ...supplierKeys,
      ],
    },
    {
      modules: ['parts', 'insurance'],
      keys: [
        'insurance.expiring',
        'insurance.expired',
        'insurance.recorded',
        'insurance.claim-opened',
        'insurance.claim-document-attached',
        'insurance.claim-review-started',
        'insurance.claim-decided',
        'insurance.claim-settlement-recorded',
        'inspection.expiring',
        ...financeKeys,
        'offer.published',
        'offer.updated',
        'order.created',
        'order.created-supplier',
        'order.funds-held',
        'order.funds-held-supplier',
        'order.confirmed',
        'order.confirmed-supplier',
        'order.fulfilled',
        'order.fulfilled-supplier',
        'order.receipt-confirmed',
        'order.receipt-confirmed-supplier',
        'order.cancelled',
        'order.cancelled-supplier',
        'order.completed',
        'order.completed-supplier',
        'review.submitted',
        'order.failed',
        'order.failed-supplier',
        'order.settlement-started',
        'order.settlement-started-supplier',
        'order.settlement-failed',
        'order.settlement-failed-supplier',
        'order.disputed',
        'order.disputed-supplier',
        'order.dispute-resolved',
        'order.dispute-resolved-supplier',
        'return.requested',
        'return.requested-supplier',
        'return.authorized',
        'return.authorized-supplier',
        'return.rejected',
        'return.rejected-supplier',
        'return.cancelled',
        'return.cancelled-supplier',
        'return.in-transit',
        'return.in-transit-supplier',
        'return.received',
        'return.received-supplier',
        'return.inspected',
        'return.inspected-supplier',
        'return.resolved',
        'return.resolved-supplier',
        ...supplierKeys,
      ],
    },
    {
      modules: ['rewards'],
      keys: [
        'inspection.expiring',
        ...financeKeys,
        'reward.granted',
        'reward.level-changed',
        'reward.rule-changed',
        'reward.participation-rule-changed',
        'reward.recognition-rule-changed',
      ],
    },
    { modules: ['procurement'], keys: ['inspection.expiring', ...supplierKeys] },
    { modules: [], keys: [] },
  ])('limits both candidate sets before leasing rows for $modules', async ({ modules, keys }) => {
    const query = jest.fn().mockResolvedValue([]);
    const prisma = { client: { $queryRaw: query } } as unknown as PrismaService;
    const rules = modules.length
      ? rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules }))
      : new Map();
    const repository = new NotificationRepository(prisma, rules);
    await repository.claimPending('resolution', 1, 60);
    await repository.claimSendable('email', 1, 60);

    expect(query).toHaveBeenCalledTimes(2);
    const candidates = query.mock.calls.map(([sql, boundKeys]) => {
      expect(boundKeys).toEqual(keys);
      const [beforeLimit] = (sql as TemplateStringsArray).join('?').split('LIMIT');
      expect(beforeLimit).toContain('"rule_key" = ANY(?::text[])');
      return beforeLimit;
    });
    expect(candidates[0]).toContain('"status" = \'PENDING\'');
    expect(candidates[1]).toContain("\"status\" IN ('QUEUED', 'SENDING')");
    expect(candidates[1]).toContain('"i"."id" = "notification_delivery"."intent_id"');
    expect(candidates[1]).toContain(
      '"i"."organization_id" = "notification_delivery"."organization_id"',
    );
  });

  it('resolves only the still-owned pending intent after takeover and completion in a batch', async () => {
    const claimed = [
      { id: 'a', organizationId: 'org-a', claimToken: 'first' },
      { id: 'b', organizationId: 'org-b', claimToken: 'second' },
      { id: 'c', organizationId: 'org-a', claimToken: 'third' },
      { id: 'd', organizationId: 'org-b', claimToken: 'fourth' },
      { id: 'e', organizationId: 'org-b', claimToken: 'fifth' },
    ];
    // State at reload. Reuse another lease's token to catch independent IN filters.
    const current = [
      { id: 'a', organizationId: 'org-a', claimToken: 'third', status: 'PENDING' },
      { id: 'b', organizationId: 'org-a', claimToken: 'second', status: 'PENDING' },
      { id: 'c', organizationId: 'org-a', claimToken: 'third', status: 'DISPATCHED' },
      { id: 'd', organizationId: 'org-b', claimToken: 'fourth', status: 'PENDING' },
      { id: 'e', organizationId: 'org-b', claimToken: 'replacement', status: 'PENDING' },
      { id: 'other', organizationId: 'org-a', claimToken: 'first', status: 'PENDING' },
    ].map((row) => ({ ...row, correlationId: row.id, ruleKey: 'inspection.expiring' }));

    const query = (strings: TemplateStringsArray) => {
      const returning = strings.join('?').split('RETURNING')[1] ?? '';
      expect(returning).toContain('"i"."id"');
      expect(returning).toContain('"i"."organization_id" AS "organizationId"');
      return /"i"\."claim_token"\s+AS\s+"claimToken"/.test(returning)
        ? claimed
        : claimed.map(({ id, organizationId }) => ({ id, organizationId }));
    };
    type Filter = { status?: string; OR: Partial<(typeof claimed)[number]>[] };
    const findMany = ({ where }: { where: Filter }) =>
      current.filter(
        (row) =>
          (where.status === undefined || row.status === where.status) &&
          where.OR.some((lease) =>
            Object.entries(lease).every(([key, value]) => row[key as keyof typeof row] === value),
          ),
      );
    const prisma = {
      client: { $queryRaw: query, notificationIntent: { findMany } },
    } as unknown as PrismaService;
    const profile = parseProvinceProfile({ provinceId: 'example', modules: ['parts'] });
    const repository = new NotificationRepository(prisma, rulesForProfile(profile));
    const resolve = jest.fn().mockResolvedValue({ recipients: [], truncated: false });
    const suppress = jest.spyOn(repository, 'suppress').mockResolvedValue(true);
    const options = {
      owner: 'resolution',
      batchSize: claimed.length,
      leaseSeconds: 60,
      processingBudgetMs: 1_000,
      pollIntervalMs: 60_000,
      backoffMaxSeconds: 600,
      maxRecipients: 10,
      inAppTtlDays: 60,
    };
    const worker = new ResolutionWorker(repository, { resolve }, options, {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    });

    const batch = await repository.claimPending(
      options.owner,
      options.batchSize,
      options.leaseSeconds,
    );
    for (const intent of batch) await worker.processIntent(intent);

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-b', correlationId: 'd' }),
    );
    expect(suppress).toHaveBeenCalledTimes(1);
    expect(suppress).toHaveBeenCalledWith(expect.objectContaining(claimed[3]!), expect.any(String));
  });

  it.each([
    {
      scenario: 'another worker took over the only delivery',
      claimed: [{ id: 'a', organizationId: 'org-a', claimToken: 'first' }],
      current: [['a', 'org-a', 'replacement', 'SENDING']],
      expected: [],
    },
    {
      scenario: 'only one lease in the batch is unchanged',
      claimed: [
        { id: 'a', organizationId: 'org-a', claimToken: 'first' },
        { id: 'b', organizationId: 'org-b', claimToken: 'second' },
        { id: 'c', organizationId: 'org-a', claimToken: 'third' },
        { id: 'd', organizationId: 'org-b', claimToken: 'fourth' },
      ],
      current: [
        ['a', 'org-a', 'third', 'SENDING'],
        ['b', 'org-a', 'second', 'SENDING'],
        ['c', 'org-a', 'third', 'QUEUED'],
        ['d', 'org-b', 'fourth', 'SENDING'],
        ['other', 'org-a', 'first', 'SENDING'],
      ],
      expected: [
        expect.objectContaining({ id: 'd', organizationId: 'org-b', claimToken: 'fourth' }),
      ],
    },
  ])(
    'reloads only its own SENDING leases when $scenario',
    async ({ claimed, current, expected }) => {
      const db = new DatabaseSync(':memory:');
      try {
        // Model the rows visible after UPDATE commits, before the worker reloads them.
        db.exec(`
          CREATE TABLE notification_delivery (
            id, organization_id, claim_token, status, intent_id, user_id, template_key,
            template_version, attempt_count, max_attempts, next_attempt_at, created_at
          );
          CREATE VIEW notification_intent AS
            SELECT intent_id AS id, organization_id, 'INFO' AS severity,
                   'inspection.expiring' AS rule_key, '{}' AS context_data, id AS correlation_id
              FROM notification_delivery;
          CREATE TABLE recipient_resolution (
            intent_id, organization_id, user_id, email_snapshot, locale_snapshot, timezone_snapshot
          );
        `);
        const insert = db.prepare(`
          INSERT INTO notification_delivery (id, organization_id, claim_token, status, intent_id)
          VALUES (?, ?, ?, ?, ?)
        `);
        for (const row of current) insert.run(...row, row[0]);

        // Stub PostgreSQL locking, then execute the real parameterized reload without PG casts.
        const query = jest
          .fn()
          .mockResolvedValueOnce(claimed)
          .mockImplementationOnce((strings: TemplateStringsArray, ...values: unknown[]) => {
            const sql = Prisma.sql(strings, ...values);
            return db.prepare(sql.sql.replaceAll('::text', '')).all(...(sql.values as string[]));
          });
        const prisma = { client: { $queryRaw: query } } as unknown as PrismaService;
        const profile = parseProvinceProfile({ provinceId: 'example', modules: ['parts'] });
        const repository = new NotificationRepository(prisma, rulesForProfile(profile));
        const deliveries = await repository.claimSendable('email', claimed.length, 60);
        expect(deliveries).toEqual(expected);
        const update = (query.mock.calls[0][0] as TemplateStringsArray).join('?');
        expect(update).toMatch(/RETURNING[\s\S]*"d"\."claim_token"\s+AS\s+"claimToken"/);
      } finally {
        db.close();
      }
    },
  );
});
