import { parseProvinceProfile } from '@rasta/config';
import { InAppRepository } from '../src/api/in-app.repository';
import type { EventPublisher } from '../src/events/publisher';
import { PoisonEventError } from '../src/intake/intake';
import { NotificationRepository } from '../src/notification/notification.repository';
import { RULES_BY_EVENT, rulesForProfile, SOURCE_TOPICS } from '../src/rules/rules';
import { refundEvents } from './refund-events';
import { rfqCancelled } from './rfq-cancelled';
import { procurementDelivery, rfqIssued } from './rfq-issued';
import { inventoryDelivery, stockReleased } from './stock-released';
import { purchaseOrderIssued } from './purchase-order-issued';
import { insuranceExpired } from './insurance-expired';
import {
  orderCancelled,
  orderCompleted,
  orderFulfilled,
  orderReceiptConfirmed,
  orderSettlementFailed,
  orderSettlementStarted,
} from './order-fulfilled';
import { setTenantEligibilityFixture } from '@rasta/testing';
import { runUnscoped } from '@rasta/nest-common';
import { ulid } from 'ulid';
import {
  asUser,
  asWorker,
  cleanup,
  inspectionExpiring,
  deliver,
  insuranceExpiring,
  maintenanceDue,
  MAINTENANCE_TOPIC,
  newOrganizationId,
  newUserId,
  rowsFor,
  wire,
  type Wiring,
} from './helpers';

/**
 * The regression ADR-054 § 3 exists for, at the database level.
 *
 * 120 `INSURANCE_EXPIRING` events with 120 distinct event ids — the insurance
 * sweep's actual output over a 30-day window at four sweeps a day — must
 * produce at most five in-app notifications per recipient, one per band. And
 * the two layers that make that true are proven separately, because they
 * answer different questions: the same event id twice is layer 1; different
 * event ids for one fact is layer 2. Both are required (ADR § 9 invariant 2).
 */
describe('semantic deduplication against PostgreSQL', () => {
  let w: Wiring;
  let historical: Wiring;
  const organizations: string[] = [];

  function organization(): string {
    const id = newOrganizationId();
    organizations.push(id);
    return id;
  }

  beforeAll(async () => {
    w = wire();
    // Only the historical fixture can create maintenance rows from before the provincial cutover.
    historical = wire(undefined, {}, RULES_BY_EVENT, w.prisma);
    await w.prisma.onModuleInit();
  });

  afterAll(async () => {
    await cleanup(w.prisma, organizations);
    await w.prisma.stop();
  });

  it('delivers one expiry notice per eligible operator in the policy tenant across both replay layers', async () => {
    const organizationId = 'ORG_' + ulid();
    const foreign = 'ORG_' + ulid();
    organizations.push(organizationId, foreign);
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['insurance'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    const recipients = [
      { userId: newUserId(), role: 'FLEET_MANAGER' },
      { userId: newUserId(), role: 'ORGANIZATION_ADMIN' },
    ];
    current.recipients.answers.set(organizationId, recipients);
    current.recipients.answers.set(foreign, [{ userId: newUserId(), role: 'FLEET_MANAGER' }]);
    const event = insuranceExpired(organizationId);
    await deliver(current, event);
    await current.worker.tick();
    for (const replay of [event, { ...event, eventId: ulid(), streamSeq: 2 }]) {
      await expect(deliver(current, replay, SOURCE_TOPICS.insurance + '.retry')).resolves.toBe(
        'SKIPPED',
      );
    }
    await current.worker.tick();

    expect(current.recipients.queries).toEqual([
      expect.objectContaining({ organizationId, roles: recipients.map(({ role }) => role) }),
    ]);
    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents).toHaveLength(1);
    expect(rows.inApp.map(({ userId }) => userId).sort()).toEqual(
      recipients.map(({ userId }) => userId).sort(),
    );
    for (const notice of rows.inApp) {
      expect(notice).toMatchObject({
        subjectType: 'InsurancePolicy',
        subjectId: event.aggregateId,
        actionPath: '/assets/AST-SEED-1',
      });
      expect(notice.title).toContain('منقضی شد');
      expect(notice.body).toContain('تمدید بیمه‌نامه را تأیید نمی‌کند');
    }
    for (const delivery of rows.emailDeliveries) {
      expect(delivery).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
    }
    expect((await rowsFor(w.prisma, foreign)).inApp).toHaveLength(0);
  });

  it('keeps one fulfillment notice per buyer and suppresses a supplier without opt-in on replay', async () => {
    const buyer = 'ORG_' + ulid();
    const supplier = 'ORG_' + ulid();
    organizations.push(buyer, supplier);
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    const recipients = [
      { userId: newUserId(), role: 'ORGANIZATION_ADMIN' },
      { userId: newUserId(), role: 'PROCUREMENT_USER' },
    ];
    current.recipients.answers.set(buyer, recipients);
    current.recipients.answers.set(supplier, [{ userId: newUserId(), role: 'ORGANIZATION_ADMIN' }]);
    const event = orderFulfilled(buyer, supplier);
    await deliver(current, event, SOURCE_TOPICS.marketplace);
    await current.worker.tick();
    for (const replay of [event, { ...event, eventId: ulid() }]) {
      await expect(deliver(current, replay, SOURCE_TOPICS.marketplace + '.retry')).resolves.toBe(
        'SKIPPED',
      );
    }
    await current.worker.tick();

    expect(current.recipients.queries).toHaveLength(2);
    expect(current.recipients.queries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          organizationId: buyer,
          roles: recipients.map(({ role }) => role),
        }),
        expect.objectContaining({
          organizationId: supplier,
          roles: ['ORGANIZATION_ADMIN', 'SUPPLIER'],
          excludedRoles: ['AUDITOR'],
          fresh: true,
        }),
      ]),
    );
    const rows = await rowsFor(w.prisma, buyer);
    expect(rows.intents).toHaveLength(1);
    expect(rows.intents[0]?.contextData).toEqual({ orderId: event.aggregateId });
    expect(rows.emailDeliveries).toHaveLength(recipients.length);
    for (const delivery of rows.emailDeliveries) {
      expect(delivery).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
    }
    expect(rows.inApp.map(({ userId }) => userId).sort()).toEqual(
      recipients.map(({ userId }) => userId).sort(),
    );
    for (const notice of rows.inApp) {
      expect(notice).toMatchObject({
        subjectType: 'Order',
        subjectId: event.aggregateId,
        actionPath: '/orders/' + event.aggregateId,
      });
      expect(JSON.stringify(notice)).not.toContain('PRIVATE-TRACK');
    }
    const sellerRows = await rowsFor(w.prisma, supplier);
    expect(sellerRows.inApp).toHaveLength(0);
    expect(sellerRows.deliveries).toEqual([
      expect.objectContaining({ status: 'SUPPRESSED', suppressionReason: 'PREFERENCE_OPT_OUT' }),
    ]);
  });

  it.each([
    { ruleKey: 'order.settlement-started', makeEvent: orderSettlementStarted },
    { ruleKey: 'order.settlement-failed', makeEvent: orderSettlementFailed },
  ])('deduplicates $ruleKey per attempt', async ({ ruleKey, makeEvent }) => {
    const buyer = 'ORG_' + ulid();
    const supplier = 'ORG_' + ulid();
    organizations.push(buyer, supplier);
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    const recipient = { userId: newUserId(), role: 'PROCUREMENT_USER' };
    current.recipients.answers.set(buyer, [recipient]);
    current.recipients.answers.set(supplier, [{ userId: newUserId(), role: 'ORGANIZATION_ADMIN' }]);
    const first = makeEvent(buyer, supplier);
    for (const event of [first, { ...first, eventId: ulid(), streamSeq: 2 }]) {
      await deliver(current, event, SOURCE_TOPICS.marketplace);
      for (const replay of [event, { ...event, eventId: ulid() }]) {
        await expect(deliver(current, replay, SOURCE_TOPICS.marketplace + '.retry')).resolves.toBe(
          'SKIPPED',
        );
      }
      await current.worker.tick();
    }
    const rows = await rowsFor(w.prisma, buyer);
    expect(rows.dedupe).toHaveLength(2);
    expect(rows.inApp).toHaveLength(2);
    for (const notice of rows.inApp) {
      expect(notice).toMatchObject({
        userId: recipient.userId,
        ruleKey,
        actionPath: '/orders/' + first.aggregateId,
      });
    }
    const seller = await rowsFor(w.prisma, supplier);
    expect(seller.dedupe).toHaveLength(2);
    expect(seller.intents).toHaveLength(2);
    for (const intent of seller.intents) {
      expect(intent).toMatchObject({
        ruleKey: ruleKey + '-supplier',
        contextData: { orderId: first.aggregateId },
      });
    }
    // Supplier administrators also need scoped consent before delivery.
    expect(seller.inApp).toHaveLength(0);
  });

  it('keeps one expiry per reservation in the consenting owner operator’s inbox on replay', async () => {
    const owner = 'ORG_' + ulid();
    const foreign = 'ORG_' + ulid();
    organizations.push(owner, foreign);
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['inventory'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    const event = stockReleased(owner);
    const { topic } = inventoryDelivery;
    const userId = newUserId();
    const inbox = new InAppRepository(
      w.prisma,
      { enqueue: jest.fn() } as unknown as EventPublisher,
      rules,
    );
    const operator = { userId, role: 'ORGANIZATION_ADMIN' };
    current.recipients.answers.set(owner, [operator, { ...operator, userId: newUserId() }]);
    current.recipients.answers.set(foreign, [operator]);
    const id = 'NPF_' + ulid();
    const ruleKey = 'stock-reservation.expired';
    await asUser(owner, userId, () =>
      w.prisma.client.notificationPreference.create({
        data: {
          id,
          organizationId: owner,
          userId,
          scope: 'RULE',
          scopeKey: ruleKey,
          channel: 'IN_APP',
          enabled: true,
          updatedBy: userId,
        },
      }),
    );
    try {
      await deliver(current, event, topic);
      await current.worker.tick();
      for (const replay of [event, { ...event, eventId: ulid() }]) {
        await expect(deliver(current, replay, topic + '.retry')).resolves.toBe('SKIPPED');
      }
      await current.worker.tick();
      const rows = await rowsFor(w.prisma, owner);
      const subjectId = event.payload.reservationId;
      expect(rows.intents).toMatchObject([{ organizationId: owner, contextData: {}, subjectId }]);
      expect(rows.inApp).toMatchObject([
        { organizationId: owner, userId, ruleKey, subjectId, actionPath: '/inventory' },
      ]);
      expect(rows.emailDeliveries).toHaveLength(2);
      for (const delivery of rows.emailDeliveries) {
        expect(delivery).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
      }
      expect(await rowsFor(w.prisma, foreign)).toMatchObject({
        intents: [],
        resolutions: [],
        inApp: [],
        deliveries: [],
        emailDeliveries: [],
      });
      const [notice] = rows.inApp;
      if (!notice) throw new Error('Missing stock reservation expiry');
      const now = new Date();
      await asUser(owner, userId, async () => {
        expect(
          await inbox.findOwned({ organizationId: owner, userId }, notice.id, now),
        ).toMatchObject({ id: notice.id });
      });
      await asUser(foreign, userId, async () => {
        const principal = { organizationId: foreign, userId };
        expect(await inbox.findOwned(principal, notice.id, now)).toBeNull();
      });
    } finally {
      await asUser(owner, userId, () =>
        w.prisma.client.notificationPreference.deleteMany({
          where: { organizationId: owner, userId, id },
        }),
      );
    }
  });

  const buyerReceipts = [
    { build: purchaseOrderIssued, ruleKey: 'purchase-order.issued', title: 'سفارش خرید صادر شد' },
    { build: rfqCancelled, ruleKey: 'rfq.cancelled', title: 'استعلام قیمت لغو شد' },
  ];
  it.each(buyerReceipts)('one buyer notice per $ruleKey', async ({ build, ruleKey, title }) => {
    const buyer = 'ORG_' + ulid();
    const supplier = 'ORG_' + ulid();
    const outsider = 'ORG_' + ulid();
    organizations.push(buyer, supplier, outsider);
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['procurement', 'rfq'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    const event = build(buyer, supplier);
    const { topic } = procurementDelivery;
    const userId = newUserId();
    const inbox = new InAppRepository(
      w.prisma,
      { enqueue: jest.fn() } as unknown as EventPublisher,
      rules,
    );
    for (const organizationId of [buyer, supplier, outsider]) {
      current.recipients.answers.set(organizationId, [{ userId, role: 'PROCUREMENT_USER' }]);
    }
    const id = 'NPF_' + ulid();
    await asUser(buyer, userId, () =>
      w.prisma.client.notificationPreference.create({
        data: {
          id,
          organizationId: buyer,
          userId,
          scope: 'RULE',
          scopeKey: ruleKey,
          channel: 'IN_APP',
          enabled: true,
          updatedBy: userId,
        },
      }),
    );
    try {
      await deliver(current, event, topic);
      await current.worker.tick();
      for (const replay of [event, { ...event, eventId: ulid() }]) {
        await expect(deliver(current, replay, topic + '.retry')).resolves.toBe('SKIPPED');
      }
      await current.worker.tick();
      const rows = await rowsFor(w.prisma, buyer);
      expect(rows.intents).toMatchObject([
        { organizationId: buyer, contextData: {}, subjectId: event.aggregateId },
      ]);
      expect(rows.inApp).toMatchObject([
        {
          organizationId: buyer,
          userId,
          ruleKey,
          title,
          actionPath: '/procurement/discovery?view=buyer',
        },
      ]);
      expect(rows.emailDeliveries).toMatchObject([{ status: 'SUPPRESSED', attemptCount: 0 }]);
      const [notice] = rows.inApp;
      if (!notice) throw new Error('Missing buyer notice');
      const now = new Date();
      await asUser(buyer, userId, async () => {
        expect(
          await inbox.findOwned({ organizationId: buyer, userId }, notice.id, now),
        ).toMatchObject({
          id: notice.id,
        });
      });
      for (const organizationId of [supplier, outsider]) {
        expect(await rowsFor(w.prisma, organizationId)).toMatchObject({
          intents: [],
          inApp: [],
          deliveries: [],
          emailDeliveries: [],
        });
        await asUser(organizationId, userId, async () => {
          expect(await inbox.findOwned({ organizationId, userId }, notice.id, now)).toBeNull();
        });
      }
    } finally {
      await asUser(buyer, userId, () =>
        w.prisma.client.notificationPreference.deleteMany({
          where: { organizationId: buyer, userId, id },
        }),
      );
    }
  });

  it('delivers an RFQ invitation once to each consenting supplier in its own inbox', async () => {
    const buyer = 'ORG_' + ulid();
    const first = 'ORG_' + ulid();
    const second = 'ORG_' + ulid();
    const outsider = 'ORG_' + ulid();
    organizations.push(buyer, first, second, outsider);
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['procurement', 'rfq'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    const event = rfqIssued(buyer, [first, second]);
    const { topic } = procurementDelivery;
    const alice = newUserId();
    const bob = newUserId();
    const unconfigured = newUserId();
    const inbox = new InAppRepository(
      w.prisma,
      { enqueue: jest.fn() } as unknown as EventPublisher,
      rules,
    );
    const preferences: { organizationId: string; userId: string; id: string }[] = [];
    try {
      // The same users exist in both supplier directories, with opposite choices.
      for (const organizationId of [buyer, first, second, outsider]) {
        current.recipients.answers.set(
          organizationId,
          [alice, bob, unconfigured].map((userId) => ({ userId, role: 'SUPPLIER' })),
        );
        for (const userId of [alice, bob]) {
          const id = 'NPF_' + ulid();
          await asUser(organizationId, userId, () =>
            w.prisma.client.notificationPreference.create({
              data: {
                id,
                organizationId,
                userId,
                scope: 'CATEGORY',
                scopeKey: 'SUPPLIERS',
                channel: 'IN_APP',
                enabled: organizationId === second ? userId === bob : userId === alice,
                updatedBy: userId,
              },
            }),
          );
          preferences.push({ organizationId, userId, id });
        }
      }
      await expect(
        deliver(current, { ...event, tenantId: outsider }, topic),
      ).rejects.toBeInstanceOf(PoisonEventError);
      for (const organizationId of [first, second]) {
        expect((await rowsFor(w.prisma, organizationId)).intents).toHaveLength(0);
      }
      await deliver(current, event, topic);
      await current.worker.tick();
      for (const replay of [event, { ...event, eventId: ulid() }]) {
        await expect(deliver(current, replay, topic + '.retry')).resolves.toBe('SKIPPED');
      }
      await current.worker.tick();
      for (const organizationId of [buyer, outsider]) {
        expect(await rowsFor(w.prisma, organizationId)).toMatchObject({
          intents: [],
          inApp: [],
          deliveries: [],
          emailDeliveries: [],
        });
      }
      for (const [organizationId, userId, other] of [
        [first, alice, second],
        [second, bob, first],
      ] as const) {
        const rows = await rowsFor(w.prisma, organizationId);
        expect(rows.intents).toMatchObject([
          { organizationId, contextData: {}, subjectId: event.aggregateId },
        ]);
        expect(rows.inApp).toMatchObject([
          {
            organizationId,
            userId,
            ruleKey: 'rfq.invited',
            title: 'دعوت به استعلام قیمت محرمانه',
            actionPath: '/procurement/discovery?view=supplier',
          },
        ]);
        expect(rows.emailDeliveries).toHaveLength(3);
        for (const delivery of rows.emailDeliveries) {
          expect(delivery).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
        }
        const [notice] = rows.inApp;
        if (!notice) throw new Error('Missing RFQ invitation');
        const now = new Date();
        await asUser(organizationId, userId, async () => {
          expect(await inbox.findOwned({ organizationId, userId }, notice.id, now)).toMatchObject({
            id: notice.id,
          });
        });
        await asUser(other, userId, async () => {
          expect(
            await inbox.findOwned({ organizationId: other, userId }, notice.id, now),
          ).toBeNull();
        });
      }
    } finally {
      for (const { organizationId, userId, id } of preferences) {
        await asUser(organizationId, userId, () =>
          w.prisma.client.notificationPreference.deleteMany({
            where: { organizationId, userId, id },
          }),
        );
      }
    }
  });

  it('delivers fulfillment, receipt, completion and settlement notices once per party across retries', async () => {
    const buyer = 'ORG_' + ulid();
    const supplier = 'ORG_' + ulid();
    organizations.push(buyer, supplier);
    const userId = newUserId();
    const actor = { organizationId: buyer, userId };
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    current.recipients.answers.set(buyer, [{ userId, role: 'PROCUREMENT_USER' }]);
    current.recipients.answers.set(supplier, [{ userId, role: 'ORGANIZATION_ADMIN' }]);
    const pending = orderFulfilled(buyer, supplier);
    const receipt = orderReceiptConfirmed(orderFulfilled(buyer, supplier));
    const completed = orderCompleted(receipt);
    const other = orderCompleted(orderFulfilled(buyer, supplier));
    const started = orderSettlementStarted(buyer, supplier);
    const failed = orderSettlementFailed(buyer, supplier);
    const events = [pending, receipt, completed, other, started, failed];
    const topic = SOURCE_TOPICS.marketplace;
    await expect(
      deliver(current, { ...completed, tenantId: supplier }, topic),
    ).rejects.toBeInstanceOf(PoisonEventError);
    await expect(
      deliver(
        current,
        {
          ...completed,
          payload: { ...completed.payload, buyerOrganizationId: 'ORG_' + ulid() },
        },
        topic,
      ),
    ).rejects.toBeInstanceOf(PoisonEventError);
    expect((await rowsFor(w.prisma, buyer)).intents).toHaveLength(0);
    expect((await rowsFor(w.prisma, supplier)).intents).toHaveLength(0);

    const preference = await asUser(supplier, userId, () =>
      w.prisma.client.notificationPreference.create({
        data: {
          id: 'NPF_' + ulid(),
          organizationId: supplier,
          userId,
          scope: 'CATEGORY',
          scopeKey: 'SUPPLIERS',
          channel: 'IN_APP',
          enabled: true,
          updatedBy: userId,
        },
      }),
    );
    try {
      for (const event of events) {
        await deliver(current, event, topic);
        await current.worker.tick();
        for (const replay of [event, { ...event, eventId: ulid() }]) {
          await expect(deliver(current, replay, topic + '.retry')).resolves.toBe('SKIPPED');
        }
      }
      await current.worker.tick();
    } finally {
      await asUser(supplier, userId, () =>
        w.prisma.client.notificationPreference.deleteMany({
          where: { organizationId: supplier, userId, id: preference.id },
        }),
      );
    }
    const rows = await rowsFor(w.prisma, buyer);
    expect(rows.intents).toHaveLength(events.length);
    for (const intent of rows.intents) {
      expect(intent.contextData).toEqual({ orderId: intent.subjectId });
    }
    expect(rows.inApp).toHaveLength(events.length);
    const supplierRows = await rowsFor(w.prisma, supplier);
    const supplierNotices = [
      { ruleKey: 'order.fulfilled-supplier', subjectId: pending.aggregateId },
      { ruleKey: 'order.receipt-confirmed-supplier', subjectId: receipt.aggregateId },
      { ruleKey: 'order.completed-supplier', subjectId: completed.aggregateId },
      { ruleKey: 'order.completed-supplier', subjectId: other.aggregateId },
      { ruleKey: 'order.settlement-started-supplier', subjectId: started.aggregateId },
      { ruleKey: 'order.settlement-failed-supplier', subjectId: failed.aggregateId },
    ];
    expect(supplierRows.intents).toHaveLength(supplierNotices.length);
    for (const notice of supplierNotices) {
      expect(supplierRows.intents).toContainEqual(
        expect.objectContaining({ ...notice, contextData: { orderId: notice.subjectId } }),
      );
    }
    expect(supplierRows.inApp).toHaveLength(supplierNotices.length);
    expect(supplierRows.emailDeliveries).toHaveLength(supplierNotices.length);
    for (const delivery of supplierRows.emailDeliveries) {
      expect(delivery).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
    }
    const inbox = new InAppRepository(
      w.prisma,
      { enqueue: jest.fn() } as unknown as EventPublisher,
      rules,
    );
    await asUser(supplier, userId, async () => {
      const seller = { organizationId: supplier, userId };
      const now = new Date();
      const page = await inbox.listPage({ actor: seller, now, limit: supplierNotices.length });
      expect(page.hasMore).toBe(false);
      expect(page.rows).toHaveLength(supplierNotices.length);
      for (const notice of supplierNotices) {
        expect(page.rows).toContainEqual(
          expect.objectContaining({ ...notice, actionPath: '/orders/' + notice.subjectId }),
        );
      }
      for (const { id } of rows.inApp) {
        expect(await inbox.findOwned(seller, id, now)).toBeNull();
      }
    });
    await asUser(buyer, userId, async () => {
      const now = new Date();
      for (const { id } of supplierRows.inApp) {
        expect(await inbox.findOwned(actor, id, now)).toBeNull();
      }
      const page = await inbox.listPage({ actor, now, limit: events.length });
      expect(page.hasMore).toBe(false);
      expect(page.rows).toHaveLength(events.length);
      expect(page.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ruleKey: 'order.receipt-confirmed',
            subjectId: receipt.aggregateId,
          }),
          expect.objectContaining({
            ruleKey: 'order.settlement-started',
            subjectId: started.aggregateId,
          }),
          expect.objectContaining({
            ruleKey: 'order.settlement-failed',
            subjectId: failed.aggregateId,
          }),
          ...[completed, other].map(({ aggregateId }) =>
            expect.objectContaining({
              ruleKey: 'order.completed',
              subjectId: aggregateId,
              actionPath: '/orders/' + aggregateId,
              title: 'سفارش قطعات تکمیل شد',
              body: 'جزئیات سفارش تکمیل‌شده را در صفحه سفارش ببینید.',
            }),
          ),
        ]),
      );
      expect(await inbox.unreadCount(actor, events.length + 1, now)).toBe(events.length);
    });
  });

  it.each(
    [
      { key: 'order.receipt-confirmed', make: orderReceiptConfirmed },
      { key: 'order.cancelled', make: orderCancelled },
    ].flatMap((outcome) => [true, false].map((first) => ({ ...outcome, first }))),
  )('keeps one buyer $key across retries, outcome first = $first', async ({ first, key, make }) => {
    const buyer = 'ORG_' + ulid();
    const supplier = 'ORG_' + ulid();
    organizations.push(buyer, supplier);
    const userId = newUserId();
    const actor = { organizationId: buyer, userId };
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    current.recipients.answers.set(buyer, [{ userId, role: 'PROCUREMENT_USER' }]);
    current.recipients.answers.set(supplier, [{ userId, role: 'ORGANIZATION_ADMIN' }]);
    const prompt = orderFulfilled(buyer, supplier);
    const outcome = make(prompt);
    const latePrompt = { ...prompt, eventId: ulid() };
    for (const event of first ? [outcome, prompt] : [prompt, outcome]) {
      await deliver(current, event, SOURCE_TOPICS.marketplace);
      await current.worker.tick();
    }
    for (const replay of [prompt, outcome, latePrompt, { ...outcome, eventId: ulid() }]) {
      await expect(deliver(current, replay, SOURCE_TOPICS.marketplace + '.retry')).resolves.toBe(
        'SKIPPED',
      );
    }
    await current.worker.tick();
    const rows = await rowsFor(w.prisma, buyer);
    expect(rows.inApp).toHaveLength(first ? 1 : 2);
    expect(rows.emailDeliveries).toHaveLength(rows.inApp.length);
    for (const delivery of rows.emailDeliveries) {
      expect(delivery).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
    }
    const sellerRows = await rowsFor(w.prisma, supplier);
    const expected = first ? [key + '-supplier'] : [key + '-supplier', 'order.fulfilled-supplier'];
    // ADR-054: a stale stream position is audited before semantic deduplication.
    // The same event ID is ignored. A new, stale ID creates no delivery.
    const stale = sellerRows.intents.filter((intent) => intent.status === 'DISCARDED');
    const currentRows = sellerRows.intents.filter((intent) => intent.status !== 'DISCARDED');
    const staleEvents = first ? [prompt, latePrompt] : [latePrompt];
    expect(stale.map(({ sourceEventId }) => sourceEventId).sort()).toEqual(
      staleEvents.map(({ eventId }) => eventId + ':order.fulfilled-supplier').sort(),
    );
    for (const entry of stale) {
      expect(entry).toMatchObject({
        organizationId: supplier,
        subjectId: prompt.aggregateId,
        ruleKey: 'order.fulfilled-supplier',
        sourceStreamSeq: 1n,
        terminalReason: 'STALE_STREAM_SEQ',
      });
    }
    expect(currentRows.map(({ ruleKey }) => ruleKey).sort()).toEqual(expected.sort());
    expect(sellerRows.dedupe).toHaveLength(expected.length);
    expect(sellerRows.deliveries).toHaveLength(expected.length);
    for (const delivery of sellerRows.deliveries) {
      expect(delivery).toMatchObject({
        status: 'SUPPRESSED',
        suppressionReason: 'PREFERENCE_OPT_OUT',
        attemptCount: 0,
      });
    }
    expect(sellerRows.inApp).toHaveLength(0);
    const inbox = new InAppRepository(
      w.prisma,
      { enqueue: jest.fn() } as unknown as EventPublisher,
      rules,
    );
    const now = new Date();
    const alertId = rows.inApp.find((row) => row.ruleKey === key)!.id;
    for (const other of [
      { organizationId: supplier, userId },
      { organizationId: buyer, userId: newUserId() },
    ]) {
      await asUser(other.organizationId, other.userId, async () => {
        expect((await inbox.listPage({ actor: other, now, limit: 1 })).rows).toEqual([]);
        expect(await inbox.unreadCount(other, 3, now)).toBe(0);
        expect(await inbox.findOwned(other, alertId, now)).toBeNull();
      });
    }
    await asUser(buyer, userId, async () => {
      const page = await inbox.listPage({ actor, now, limit: 1 });
      expect(page.hasMore).toBe(false);
      expect(page.rows.map((row) => row.ruleKey)).toEqual([key]);
      expect(await inbox.findOwned(actor, alertId, now)).toMatchObject({
        ruleKey: key,
        subjectId: prompt.aggregateId,
      });
      if (!first) {
        const promptId = rows.inApp.find((row) => row.ruleKey === 'order.fulfilled')!.id;
        expect(await inbox.findOwned(actor, promptId, now)).toBeNull();
      }
      expect(await inbox.unreadCount(actor, 3, now)).toBe(1);
      expect(await inbox.markAllRead(actor, now)).toBe(1);
    });
  });

  it.each([true, false])(
    'retires the receipt prompt only for the opted-out cancellation recipient, cancellation first = %s',
    async (first) => {
      const buyer = 'ORG_' + ulid();
      const supplier = 'ORG_' + ulid();
      const otherBuyer = 'ORG_' + ulid();
      organizations.push(buyer, supplier, otherBuyer);
      const recipient = { userId: newUserId(), role: 'PROCUREMENT_USER' };
      const peer = { ...recipient, userId: newUserId() };
      const { userId } = recipient;
      const rules = rulesForProfile(
        parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
      );
      const current = wire(undefined, {}, rules, w.prisma);
      const fulfilled = orderFulfilled(buyer, supplier);
      const cancellation = orderCancelled(fulfilled);
      // A late legacy event has no sequence for the stale-event guard to compare.
      const prompt = first
        ? { ...fulfilled, streamKey: undefined, streamSeq: undefined }
        : fulfilled;
      const otherPrompt = {
        ...fulfilled,
        eventId: ulid(),
        tenantId: otherBuyer,
        payload: { ...fulfilled.payload, buyerOrganizationId: otherBuyer },
      };
      current.recipients.answers.set(otherBuyer, [recipient]);
      const topic = SOURCE_TOPICS.marketplace;
      const preference = await asUser(buyer, userId, () =>
        w.prisma.client.notificationPreference.create({
          data: {
            id: 'NPF_' + ulid(),
            organizationId: buyer,
            userId,
            scope: 'RULE',
            scopeKey: 'order.cancelled',
            channel: 'IN_APP',
            enabled: false,
            updatedBy: userId,
          },
        }),
      );
      try {
        await deliver(current, otherPrompt, topic);
        await current.worker.tick();
        for (const event of first ? [cancellation, prompt] : [prompt, cancellation]) {
          current.recipients.answers.set(
            buyer,
            event === cancellation ? [recipient] : [recipient, peer],
          );
          await deliver(current, event, topic);
          await current.worker.tick();
        }
        for (const event of [prompt, cancellation]) {
          for (const replay of [event, { ...event, eventId: ulid() }]) {
            await expect(deliver(current, replay, topic + '.retry')).resolves.toBe('SKIPPED');
          }
        }
        await current.worker.tick();
      } finally {
        // Removing the preference must not revive the prompt.
        await asUser(buyer, userId, () =>
          w.prisma.client.notificationPreference.deleteMany({
            where: { organizationId: buyer, userId, id: preference.id },
          }),
        );
      }

      const rows = await rowsFor(w.prisma, buyer);
      const outcome = rows.intents.find((row) => row.ruleKey === 'order.cancelled')!;
      expect(outcome.contextData).toEqual({ orderId: prompt.aggregateId });
      expect(rows.deliveries.filter((row) => row.intentId === outcome.id)).toEqual([
        expect.objectContaining({
          userId,
          status: 'SUPPRESSED',
          suppressionReason: 'PREFERENCE_OPT_OUT',
          attemptCount: 0,
          sentAt: null,
        }),
      ]);
      expect(rows.inApp.map((row) => row.ruleKey)).toEqual(['order.fulfilled', 'order.fulfilled']);
      const inbox = new InAppRepository(
        w.prisma,
        { enqueue: jest.fn() } as unknown as EventPublisher,
        rules,
      );
      const now = new Date();
      for (const { actor, expected } of [
        { actor: { organizationId: buyer, userId }, expected: [] },
        { actor: { organizationId: buyer, userId: peer.userId }, expected: [prompt.aggregateId] },
        { actor: { organizationId: otherBuyer, userId }, expected: [prompt.aggregateId] },
      ]) {
        await asUser(actor.organizationId, actor.userId, async () => {
          const page = await inbox.listPage({ actor, now, limit: 1 });
          expect(page.hasMore).toBe(false);
          expect(page.rows.map((row) => row.subjectId)).toEqual(expected);
          expect(await inbox.unreadCount(actor, 2, now)).toBe(expected.length);
        });
      }
    },
  );

  it('delivers one private top-up failure per intent to opted-in admins of its tenant', async () => {
    const organizationId = organization();
    const foreign = organization();
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    const admin = { userId: newUserId(), role: 'ORGANIZATION_ADMIN' };
    const muted = { userId: newUserId(), role: 'ORGANIZATION_ADMIN' };
    current.recipients.answers.set(organizationId, [admin, muted]);
    current.recipients.answers.set(foreign, [{ userId: newUserId(), role: 'ORGANIZATION_ADMIN' }]);
    const topic = SOURCE_TOPICS.economic;
    const failures = [
      refundEvents(organizationId, 'PAY_' + ulid()).compensated,
      {
        ...refundEvents(organizationId, 'PAY_' + ulid()).declined,
        eventName: 'PAYMENT_FAILED',
      },
    ];
    const first = failures[0]!;
    await expect(deliver(current, { ...first, tenantId: foreign }, topic)).rejects.toBeInstanceOf(
      PoisonEventError,
    );
    await expect(
      deliver(current, { ...first, aggregateId: 'PAY_' + ulid() }, topic),
    ).rejects.toBeInstanceOf(PoisonEventError);
    expect((await rowsFor(w.prisma, organizationId)).intents).toHaveLength(0);

    const userId = muted.userId;
    const preference = await asUser(organizationId, userId, () =>
      w.prisma.client.notificationPreference.create({
        data: {
          id: 'NPF_' + ulid(),
          organizationId,
          userId,
          scope: 'RULE',
          scopeKey: 'payment.failed',
          channel: 'IN_APP',
          enabled: false,
          updatedBy: userId,
        },
      }),
    );
    try {
      for (const event of failures) {
        await deliver(current, event, topic);
        await current.worker.tick();
        for (const replay of [event, { ...event, eventId: ulid() }]) {
          await expect(deliver(current, replay, topic + '.retry')).resolves.toBe('SKIPPED');
        }
      }
      await current.worker.tick();
    } finally {
      await asUser(organizationId, userId, () =>
        w.prisma.client.notificationPreference.deleteMany({
          where: { organizationId, userId, id: preference.id },
        }),
      );
    }

    expect(current.recipients.queries).toEqual(
      failures.map(() => expect.objectContaining({ organizationId, roles: [admin.role] })),
    );
    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents).toHaveLength(2);
    expect(rows.inApp.map((row) => row.subjectId).sort()).toEqual(
      failures.map((event) => event.aggregateId).sort(),
    );
    for (const intent of rows.intents) {
      expect(intent.contextData).toEqual(
        intent.subjectId === first.aggregateId ? { reason: 'COMPENSATED' } : {},
      );
      expect(
        rows.deliveries.find((row) => row.intentId === intent.id && row.userId === userId),
      ).toMatchObject({
        status: 'SUPPRESSED',
        suppressionReason: 'PREFERENCE_OPT_OUT',
        attemptCount: 0,
      });
    }
    for (const notice of rows.inApp) {
      expect(notice).toMatchObject({
        userId: admin.userId,
        ruleKey: 'payment.failed',
        subjectType: 'PaymentIntent',
        actionPath: '/wallet',
        title: 'شارژ شبیه‌سازی‌شدهٔ کیف پول ناموفق بود',
        body:
          notice.subjectId === first.aggregateId
            ? 'در شبیه‌سازی، مبلغ پرداخت به پرداخت‌کننده بازگردانده شد. وضعیت درخواست شارژ را در کیف پول سازمان بررسی کنید.'
            : 'برای پیگیری، وضعیت درخواست شارژ را در کیف پول سازمان بررسی کنید.',
      });
    }
    expect(rows.emailDeliveries).toHaveLength(4);
    for (const delivery of rows.emailDeliveries) {
      expect(delivery).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
    }
    expect((await rowsFor(w.prisma, foreign)).intents).toHaveLength(0);
  });

  it('reopens the refund warning once for a new attempt within retention', async () => {
    const organizationId = organization();
    const admin = { userId: newUserId(), role: 'ORGANIZATION_ADMIN' };
    const other = { userId: newUserId(), role: 'ORGANIZATION_ADMIN' };
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    const inbox = new InAppRepository(
      w.prisma,
      { enqueue: jest.fn() } as unknown as EventPublisher,
      rules,
    );
    const warnings = (userId: string) =>
      asUser(organizationId, userId, async () => {
        const page = await inbox.listPage({
          actor: { organizationId, userId },
          now: new Date(),
          limit: 2,
          ruleKey: 'payment.refund-unreconciled',
        });
        return page.rows.map((row) => row.id);
      });

    const { pending, refundNotReached } = refundEvents(organizationId, 'PAY_' + ulid());
    current.recipients.answers.set(organizationId, [admin, other]);
    await deliver(current, pending, SOURCE_TOPICS.economic);
    await current.worker.tick();
    const first = await warnings(admin.userId);
    const untouched = await warnings(other.userId);
    expect(first).toHaveLength(1);
    expect(untouched).toHaveLength(1);

    current.recipients.answers.set(organizationId, [admin]);
    await deliver(current, refundNotReached, SOURCE_TOPICS.economic);
    await current.worker.tick();
    expect(await warnings(admin.userId)).toEqual([]);

    const next = { ...pending, streamSeq: 3, eventId: ulid() };
    await deliver(current, next, SOURCE_TOPICS.economic);
    for (const replay of [next, { ...next, eventId: ulid() }]) {
      await expect(deliver(current, replay, SOURCE_TOPICS.economic + '.retry')).resolves.toBe(
        'SKIPPED',
      );
    }
    await current.worker.tick();
    const active = await warnings(admin.userId);
    expect(active).toHaveLength(1);
    expect(active).not.toEqual(first);
    expect(await warnings(other.userId)).toEqual(untouched);
    expect((await rowsFor(w.prisma, organizationId)).inApp).toHaveLength(4);
  });

  it.each([
    ['declined', 'pending', 'payment.refund-failed'],
    ['refunded', 'pending', 'payment.refunded'],
    ['resolved', 'uncreditedEscalated', 'payment.reconciliation-resolved'],
    ['refundNotReached', 'escalated', 'payment.reconciliation-resolved'],
    ['declined', 'escalated', 'payment.refund-failed'],
    ['resolved', 'capture', 'payment.reconciliation-resolved'],
    ['uncreditedDeclined', 'capture', 'payment.reconciliation-resolved'],
    ['notReached', 'capture', 'payment.reconciliation-resolved'],
  ] as const)(
    'keeps one active %s outcome after replays and preserves the original warning',
    async (result, previous, ruleKey) => {
      const organizationId = organization();
      const userId = newUserId();
      const actor = { organizationId, userId };
      const rules = rulesForProfile(
        parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
      );
      const current = wire(undefined, {}, rules, w.prisma);
      current.recipients.answers.set(organizationId, [{ userId, role: 'ORGANIZATION_ADMIN' }]);
      const enqueue = jest.fn();
      const inbox = new InAppRepository(w.prisma, { enqueue } as unknown as EventPublisher, rules);
      const events = refundEvents(organizationId, 'PAY_' + ulid());
      const outcome = events[result];
      await deliver(current, events[previous], SOURCE_TOPICS.economic);
      await current.worker.tick();
      const warning = await asUser(organizationId, userId, async () => {
        const page = await inbox.listPage({ actor, now: new Date(), limit: 1 });
        expect(page.rows[0]?.ruleKey).toBe(
          {
            capture: 'payment.capture-unreconciled',
            pending: 'payment.refund-unreconciled',
            escalated: 'payment.reconciliation-escalated',
            uncreditedEscalated: 'payment.reconciliation-escalated',
          }[previous],
        );
        return page.rows[0]!.id;
      });

      await deliver(current, outcome, SOURCE_TOPICS.economic);
      for (const replay of [outcome, { ...outcome, eventId: ulid() }]) {
        await expect(deliver(current, replay, SOURCE_TOPICS.economic + '.retry')).resolves.toBe(
          'SKIPPED',
        );
      }
      await asUser(organizationId, userId, async () => {
        const page = await inbox.listPage({ actor, now: new Date(), limit: 1 });
        expect(page.rows.map((row) => row.id)).toEqual([warning]);
      });
      await current.worker.tick();
      const { emailDeliveries } = await rowsFor(current.prisma, organizationId);
      expect(emailDeliveries).toHaveLength(2);
      for (const delivery of emailDeliveries) {
        expect(delivery).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
      }
      await asUser(organizationId, userId, async () => {
        const now = new Date();
        const page = await inbox.listPage({ actor, now, limit: 1 });
        expect(page.hasMore).toBe(false);
        expect(page.rows.map((row) => row.ruleKey)).toEqual([ruleKey]);
        expect(await inbox.unreadCount(actor, 3, now)).toBe(1);
        expect(await inbox.findOwned(actor, warning, now)).toMatchObject({
          readAt: null,
          dismissedAt: null,
        });
      });
      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  it('leaves maintenance pending, queued and expired in flight while dispatching inspections', async () => {
    const tenants = [organization(), organization()];
    const scheduleId = `SCH_${ulid()}`;
    const current = wire(
      undefined,
      {},
      rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules: ['parts'] })),
      w.prisma,
    );
    for (const organizationId of tenants) {
      const recipients = [{ userId: newUserId(), role: 'FLEET_MANAGER' }];
      historical.recipients.answers.set(organizationId, recipients);
      current.recipients.answers.set(organizationId, recipients);
      await deliver(historical, maintenanceDue({ organizationId, scheduleId }), MAINTENANCE_TOPIC);
    }
    await historical.worker.tick();
    const expired = tenants[1]!;
    await asWorker(expired, async () => {
      const result = await w.prisma.client.notificationDelivery.updateMany({
        where: { organizationId: expired, channel: 'EMAIL', status: 'QUEUED' },
        data: {
          status: 'SENDING',
          claimToken: 'expired',
          claimOwner: 'old',
          claimExpiresAt: new Date(0),
        },
      });
      expect(result.count).toBe(1);
    });
    for (const organizationId of tenants) {
      const pending = maintenanceDue({ organizationId, scheduleId, state: 'OVERDUE' });
      await deliver(historical, pending, MAINTENANCE_TOPIC);
      await expect(deliver(current, pending, MAINTENANCE_TOPIC)).resolves.toBe('SKIPPED');
      await expect(deliver(current, pending, `${MAINTENANCE_TOPIC}.retry`)).resolves.toBe(
        'SKIPPED',
      );
      const inspection = inspectionExpiring(organizationId);
      await expect(deliver(current, inspection)).resolves.toBeUndefined();
      await expect(deliver(current, inspection)).resolves.toBe('SKIPPED');
    }

    await current.worker.tick();
    const mail = await current.repository.claimSendable('current', tenants.length, 60);
    expect(await current.repository.claimSendable('retry', tenants.length, 60)).toEqual([]);
    for (const organizationId of tenants) {
      const rows = await rowsFor(w.prisma, organizationId);
      expect(rows.intents).toHaveLength(3);
      expect(rows.intents).toContainEqual(
        expect.objectContaining({
          ruleKey: 'maintenance.due',
          status: 'PENDING',
          claimToken: null,
        }),
      );
      expect(rows.inApp).toHaveLength(2);
      const maintenance = rows.inApp.find((row) => row.ruleKey === 'maintenance.due');
      const inspection = rows.inApp.find((row) => row.ruleKey === 'inspection.expiring');
      expect(rows.emailDeliveries).toHaveLength(2);
      expect(
        rows.emailDeliveries.find((row) => row.intentId === maintenance?.intentId),
      ).toMatchObject({
        status: organizationId === expired ? 'SENDING' : 'QUEUED',
        claimToken: organizationId === expired ? 'expired' : null,
        attemptCount: 0,
      });
      // Both in-app notifications have already been delivered. Neither the
      // older maintenance email nor the just-claimed inspection email ran.
      expect(rows.deliveries).toHaveLength(2);
      expect(rows.attempts).toHaveLength(2);
      for (const notice of rows.inApp) {
        expect(rows.deliveries).toContainEqual(
          expect.objectContaining({ id: notice.deliveryId, status: 'SENT', attemptCount: 1 }),
        );
        expect(rows.attempts).toContainEqual(
          expect.objectContaining({
            deliveryId: notice.deliveryId,
            attemptNo: 1,
            outcome: 'SUCCESS',
          }),
        );
      }
      for (const email of rows.emailDeliveries) {
        expect(email.attemptCount).toBe(0);
        expect(rows.attempts.some((attempt) => attempt.deliveryId === email.id)).toBe(false);
      }
      expect(mail.filter((row) => row.organizationId === organizationId)).toEqual([
        expect.objectContaining({
          ruleKey: 'inspection.expiring',
          intentId: inspection?.intentId,
          userId: inspection?.userId,
        }),
      ]);
    }
  });

  it('leaves pending and queued policy reminders unclaimed until insurance is enabled again', async () => {
    const organizationId = organization();
    const policy = () =>
      insuranceExpiring({ organizationId, policyId: 'POL_' + ulid(), daysRemaining: 7 });
    w.recipients.answers.set(organizationId, [{ userId: newUserId(), role: 'FLEET_MANAGER' }]);
    await deliver(w, policy());
    await w.worker.tick();
    await deliver(w, policy());

    const paused = new NotificationRepository(
      w.prisma,
      rulesForProfile(
        parseProvinceProfile({ provinceId: 'example', modules: ['parts', 'procurement', 'rfq'] }),
      ),
    );
    await paused.claimPending('paused', 100, 60);
    await paused.claimSendable('paused', 100, 60);
    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents).toContainEqual(
      expect.objectContaining({ status: 'PENDING', claimToken: null }),
    );
    expect(rows.emailDeliveries).toEqual([
      expect.objectContaining({ status: 'QUEUED', claimToken: null }),
    ]);

    const resumed = expect.objectContaining({ organizationId, claimToken: expect.any(String) });
    expect(await w.repository.claimPending('resumed', 100, 60)).toContainEqual(resumed);
    expect(await w.repository.claimSendable('resumed', 100, 60)).toContainEqual(resumed);
  });

  it('collapses 120 distinct sweep emissions into at most five intents, and five in-app rows per recipient', async () => {
    const organizationId = organization();
    const policyId = `POL_${ulid()}`;
    const manager = newUserId();
    const admin = newUserId();
    w.recipients.answers.set(organizationId, [
      { userId: manager, role: 'FLEET_MANAGER' },
      { userId: admin, role: 'ORGANIZATION_ADMIN' },
    ]);

    const eventIds = new Set<string>();
    let created = 0;
    let deduped = 0;
    for (let hour = 0; hour < 30 * 24; hour += 6) {
      const envelope = insuranceExpiring({
        organizationId,
        policyId,
        daysRemaining: 30 - Math.floor(hour / 24),
      });
      eventIds.add(envelope.eventId);
      const outcome = await deliver(w, envelope);
      if (outcome === 'SKIPPED') deduped += 1;
      else created += 1;
    }

    expect(eventIds.size).toBe(120);
    expect(created).toBe(5);
    expect(deduped).toBe(115);

    // The dedupe rows say how often each window was hit: the bands are uneven
    // (16, 7, 4, 2 and 1 days wide) and the sweep runs four times a day.
    const before = await rowsFor(w.prisma, organizationId);
    expect(before.intents).toHaveLength(5);
    expect(before.intents.every((intent) => intent.status === 'PENDING')).toBe(true);
    expect(before.dedupe).toHaveLength(5);
    expect(before.dedupe.map((row) => row.seenCount).sort((a, b) => a - b)).toEqual([
      4, 8, 16, 28, 64,
    ]);
    expect(new Set(before.intents.map((intent) => intent.dedupeKey)).size).toBe(5);

    // Resolution: two recipients × five intents.
    await w.worker.tick();

    const after = await rowsFor(w.prisma, organizationId);
    expect(after.intents.every((intent) => intent.status === 'DISPATCHED')).toBe(true);
    expect(after.deliveries).toHaveLength(10);
    expect(
      after.deliveries.every((delivery) => delivery.status === 'SENT' && delivery.sentAt !== null),
    ).toBe(true);
    expect(after.attempts).toHaveLength(10);
    expect(after.attempts.every((attempt) => attempt.outcome === 'SUCCESS')).toBe(true);
    expect(after.inApp).toHaveLength(10);
    expect(after.inApp.filter((row) => row.userId === manager)).toHaveLength(5);
    expect(after.inApp.filter((row) => row.userId === admin)).toHaveLength(5);
    // One per band, and every band is a different message.
    const bodies = new Set(
      after.inApp.filter((row) => row.userId === manager).map((row) => row.body),
    );
    expect(bodies.size).toBe(5);
  }, 120_000);

  it('layer 1: the same event id twice is one intent — a redelivery, not a repeat', async () => {
    const organizationId = organization();
    const envelope = insuranceExpiring({
      organizationId,
      policyId: `POL_${ulid()}`,
      daysRemaining: 10,
    });

    await expect(deliver(w, envelope)).resolves.toBeUndefined();
    await expect(deliver(w, envelope)).resolves.toBe('SKIPPED');

    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents).toHaveLength(1);
    expect(rows.dedupe[0]?.seenCount).toBe(1);
    const marker = await w.prisma.client.processedEvent.findUnique({
      where: {
        eventId_consumerName: {
          eventId: envelope.eventId,
          consumerName: 'notification-service.dispatcher',
        },
      },
    });
    expect(marker).not.toBeNull();
  });

  it('layer 2: two distinct event ids in the same band are one intent; a new band is a second', async () => {
    const organizationId = organization();
    const policyId = `POL_${ulid()}`;

    await expect(
      deliver(w, insuranceExpiring({ organizationId, policyId, daysRemaining: 12 })),
    ).resolves.toBeUndefined();
    await expect(
      deliver(w, insuranceExpiring({ organizationId, policyId, daysRemaining: 9 })),
    ).resolves.toBe('SKIPPED');
    await expect(
      deliver(w, insuranceExpiring({ organizationId, policyId, daysRemaining: 6 })),
    ).resolves.toBeUndefined();

    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents).toHaveLength(2);
    expect(rows.dedupe.map((row) => row.seenCount).sort()).toEqual([1, 2]);
  });

  it('keeps two policies and two tenants apart even in the same band', async () => {
    const a = organization();
    const b = organization();

    await deliver(
      w,
      insuranceExpiring({ organizationId: a, policyId: 'POL_SHARED_ID', daysRemaining: 20 }),
    );
    await deliver(
      w,
      insuranceExpiring({ organizationId: b, policyId: 'POL_SHARED_ID', daysRemaining: 20 }),
    );
    await deliver(
      w,
      insuranceExpiring({ organizationId: a, policyId: 'POL_OTHER', daysRemaining: 20 }),
    );

    expect((await rowsFor(w.prisma, a)).intents).toHaveLength(2);
    expect((await rowsFor(w.prisma, b)).intents).toHaveLength(1);
  });

  it('notifies again once the window has expired — the declared bound, proven rather than assumed', async () => {
    const organizationId = organization();
    const policyId = `POL_${ulid()}`;

    await deliver(w, insuranceExpiring({ organizationId, policyId, daysRemaining: 20 }));
    const first = (await rowsFor(w.prisma, organizationId)).intents[0]!;

    // Replay inside the window: nothing new.
    await expect(
      deliver(w, insuranceExpiring({ organizationId, policyId, daysRemaining: 19 })),
    ).resolves.toBe('SKIPPED');

    // Age the window past its retention, as the NTF-005 sweep will one day
    // find it, then replay again. By the database clock, which the decision
    // reads (`expires_at <= now()`), and exactly this organization's one window.
    await runUnscoped('the test ages a dedupe window to simulate retention passing', () =>
      setTenantEligibilityFixture(w.prisma, 'dedupeWindowExpired', organizationId, [
        first.dedupeKey,
      ]),
    );
    await expect(
      deliver(w, insuranceExpiring({ organizationId, policyId, daysRemaining: 18 })),
    ).resolves.toBeUndefined();

    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents).toHaveLength(2);
    expect(rows.dedupe).toHaveLength(1);
    expect(rows.dedupe[0]!.intentId).not.toBe(first.id);
    expect(rows.dedupe[0]!.seenCount).toBe(1);
    expect(rows.dedupe[0]!.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('buckets MAINTENANCE_DUE by state: DUE_SOON then OVERDUE are two, a second DUE_SOON is not', async () => {
    const organizationId = organization();
    const scheduleId = `SCH_${ulid()}`;

    await expect(
      deliver(
        historical,
        maintenanceDue({ organizationId, scheduleId, state: 'DUE_SOON' }),
        MAINTENANCE_TOPIC,
      ),
    ).resolves.toBeUndefined();
    await expect(
      deliver(
        historical,
        maintenanceDue({ organizationId, scheduleId, state: 'DUE_SOON' }),
        MAINTENANCE_TOPIC,
      ),
    ).resolves.toBe('SKIPPED');
    await expect(
      deliver(
        historical,
        maintenanceDue({ organizationId, scheduleId, state: 'OVERDUE' }),
        MAINTENANCE_TOPIC,
      ),
    ).resolves.toBeUndefined();

    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents).toHaveLength(2);
    expect(rows.intents.map((intent) => intent.sourceTopic)).toEqual([
      MAINTENANCE_TOPIC,
      MAINTENANCE_TOPIC,
    ]);
  });

  it('discards a stale stream position as DISCARDED, and processes an envelope without one normally', async () => {
    const organizationId = organization();
    const policyId = `POL_${ulid()}`;

    await expect(
      deliver(w, insuranceExpiring({ organizationId, policyId, daysRemaining: 20, streamSeq: 10 })),
    ).resolves.toBeUndefined();
    // An older position for the same subject, in a *different* band so
    // dedupe cannot be what stops it.
    await expect(
      deliver(w, insuranceExpiring({ organizationId, policyId, daysRemaining: 5, streamSeq: 9 })),
    ).resolves.toBe('SKIPPED');
    // No sequence at all: today's behaviour, unchanged.
    await expect(
      deliver(w, insuranceExpiring({ organizationId, policyId, daysRemaining: 2 })),
    ).resolves.toBeUndefined();

    const rows = await rowsFor(w.prisma, organizationId);
    const byStatus = rows.intents.map((intent) => [intent.status, intent.terminalReason]);
    expect(byStatus).toEqual(
      expect.arrayContaining([
        ['PENDING', null],
        ['DISCARDED', 'STALE_STREAM_SEQ'],
        ['PENDING', null],
      ]),
    );
    expect(rows.intents).toHaveLength(3);
    expect(rows.dedupe).toHaveLength(2);
  });

  it('treats a DUE_SOON replayed on .retry after a newer OVERDUE as stale, under the original topic (D-039)', async () => {
    const organizationId = organization();
    const scheduleId = `SCH_${ulid()}`;

    // The newer state is applied first on the original topic; the older
    // DUE_SOON had failed and is replayed afterwards on the retry twin.
    await expect(
      deliver(
        historical,
        maintenanceDue({ organizationId, scheduleId, state: 'OVERDUE', streamSeq: 11 }),
        MAINTENANCE_TOPIC,
      ),
    ).resolves.toBeUndefined();
    await expect(
      deliver(
        historical,
        maintenanceDue({ organizationId, scheduleId, state: 'DUE_SOON', streamSeq: 10 }),
        `${MAINTENANCE_TOPIC}.retry`,
      ),
    ).resolves.toBe('SKIPPED');

    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents.map((intent) => [intent.sourceTopic, intent.status])).toEqual(
      expect.arrayContaining([
        [MAINTENANCE_TOPIC, 'PENDING'],
        [MAINTENANCE_TOPIC, 'DISCARDED'],
      ]),
    );
    expect(rows.intents.every((intent) => intent.sourceTopic === MAINTENANCE_TOPIC)).toBe(true);
    expect(rows.intents.filter((intent) => intent.status === 'PENDING')).toHaveLength(1);
  });

  it('preserves source provenance and correlation on the intent', async () => {
    const organizationId = organization();
    const envelope = insuranceExpiring({
      organizationId,
      policyId: `POL_${ulid()}`,
      daysRemaining: 20,
      streamSeq: 7,
      occurredAt: '2026-09-17T03:00:00.000Z',
    });
    await deliver(w, envelope);

    const intent = (await rowsFor(w.prisma, organizationId)).intents[0]!;
    expect(intent.sourceEventId).toBe(envelope.eventId);
    expect(intent.sourceEventName).toBe('INSURANCE_EXPIRING');
    expect(intent.sourceTopic).toBe('rasta.insurance.v1');
    expect(intent.sourcePartitionKey).toBe(envelope.aggregateId);
    expect(intent.sourceStreamSeq).toBe(7n);
    expect(intent.occurredAt.toISOString()).toBe('2026-09-17T03:00:00.000Z');
    expect(intent.correlationId).toBe(envelope.correlationId);
    expect(intent.contextData).not.toHaveProperty('organizationId');
    expect(intent.contextData).toHaveProperty('daysRemaining', 20);
  });
});
