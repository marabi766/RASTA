import { parseProvinceProfile } from '@rasta/config';
import type { EventEnvelope } from '@rasta/contracts';
import { createSystemContext, runUnscoped, runWithContext } from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import { ulid } from 'ulid';
import { rulesForProfile, SOURCE_TOPICS } from '../src/rules/rules';
import {
  cleanup,
  deliver,
  insuranceExpiring,
  newOrganizationId,
  newUserId,
  rowsFor,
  wire,
  type Wiring,
} from './helpers';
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
  orderHoldWhileCancelling,
} from './order-fulfilled';
import { expectPrivateAuthorization, paymentAuthorized } from './payment-authorized';
import { returnDecisions } from './return-decisions';
import { returnInTransit } from './return-in-transit';
import { returnInspected } from './return-inspected';
import { returnReceipts } from './return-receipts';
import { returnReceived } from './return-received';
import { returnResolved } from './return-resolved';
import {
  expectPrivateSettlementNotice,
  settlementNotices,
  settlementPayeeNotice,
} from './settlement-completed';
import { walletOpeningNotice } from './wallet-opened';

/**
 * `NTF-003` — a preference actually suppresses a delivery.
 *
 * The ladder itself is exercised rung by rung in `precedence.spec.ts`, where it
 * is a pure function and every combination is cheap. What needs a real database
 * is the other half: that a stored row is read inside the dispatch transaction,
 * that the suppressed delivery satisfies `ck_delivery_suppressed_shape` — zero
 * attempts, a bounded reason, and no row the person can see — and that
 * silencing one recipient leaves the others untouched.
 *
 * That last one is the point of the whole story. A preference that quietly
 * silenced everybody would be a bug nobody notices until an organization stops
 * being told its insurance is expiring.
 */
describe('preferences decide who is told', () => {
  let w: Wiring;
  const organizations: string[] = [];

  function organization(): string {
    const id = newOrganizationId();
    organizations.push(id);
    return id;
  }

  beforeAll(async () => {
    w = wire();
    await w.prisma.onModuleInit();
  }, 120_000);

  afterAll(async () => {
    await cleanup(w.prisma, organizations);
    await w.prisma.stop();
  }, 120_000);

  /** Writes a preference the way the API will, and unscoped for the same reason a seed is. */
  async function storePreference(input: {
    organizationId: string;
    userId: string;
    scope: 'GLOBAL' | 'CATEGORY' | 'RULE';
    scopeKey: string | null;
    enabled: boolean;
    /** Defaults to `IN_APP`, which is what every test written before NTF-004 meant. */
    channel?: 'IN_APP' | 'EMAIL';
  }): Promise<void> {
    await runUnscoped('a test seeding a preference the way the API writes it', () =>
      w.prisma.client.notificationPreference.create({
        data: {
          id: `NPF_${ulid()}`,
          organizationId: input.organizationId,
          userId: input.userId,
          scope: input.scope,
          scopeKey: input.scopeKey,
          channel: input.channel ?? 'IN_APP',
          enabled: input.enabled,
          updatedBy: input.userId,
        },
      }),
    );
  }

  const dualReceipts = [
    { scenario: 'order placement', ruleKey: 'order.created', makeEvent: orderCreated },
    orderFundsHeld,
    { scenario: 'supplier confirmation', ruleKey: 'order.confirmed', makeEvent: orderConfirmed },
    { scenario: 'funding failure', ruleKey: 'order.failed', makeEvent: orderFailed },
    {
      scenario: 'order cancellation',
      ruleKey: 'order.cancelled',
      makeEvent: (buyer: string, supplier: string) =>
        orderCancelled(orderFulfilled(buyer, supplier)),
    },
    {
      scenario: 'order completion',
      ruleKey: 'order.completed',
      makeEvent: (buyer: string, supplier: string) =>
        orderCompleted(orderFulfilled(buyer, supplier)),
    },
    ...orderDisputes,
    ...disputeResolutions,
    {
      scenario: 'return filing',
      ruleKey: 'return.requested',
      makeEvent: (buyer: string, supplier: string) =>
        returnReceipts(buyer, supplier, 'REQUESTED').requested,
    },
    ...returnDecisions,
    { scenario: 'return in transit', ruleKey: 'return.in-transit', makeEvent: returnInTransit },
    { scenario: 'return receipt', ruleKey: 'return.received', makeEvent: returnReceived },
    { scenario: 'return inspection', ruleKey: 'return.inspected', makeEvent: returnInspected },
    {
      scenario: 'physical return resolution',
      ruleKey: 'return.resolved',
      makeEvent: returnResolved,
    },
  ];
  it.each(dualReceipts)('delivers $scenario once to each authorized inbox', async (receipt) => {
    const { ruleKey, makeEvent } = receipt;
    const buyer = 'ORG_' + ulid();
    const supplier = 'ORG_' + ulid();
    organizations.push(buyer, supplier);
    const foreign = organization();
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    const purchaser = newUserId();
    const admin = newUserId();
    const mutedBuyer = newUserId();
    const seller = newUserId();
    const mutedSeller = newUserId();
    const globalOnly = newUserId();
    const unauthorized = newUserId();
    const supplierAuditor = newUserId();
    const otherTenantOnly = newUserId();
    current.recipients.answers.set(buyer, [
      { userId: purchaser, role: 'PROCUREMENT_USER' },
      { userId: admin, role: 'ORGANIZATION_ADMIN' },
      { userId: mutedBuyer, role: 'PROCUREMENT_USER' },
    ]);
    const supplierMembers = [
      { userId: seller, role: 'SUPPLIER' },
      { userId: mutedSeller, role: 'SUPPLIER' },
      { userId: globalOnly, role: 'ORGANIZATION_ADMIN' },
      { userId: unauthorized, role: 'PROCUREMENT_USER' },
      { userId: supplierAuditor, role: 'SUPPLIER' },
      { userId: supplierAuditor, role: 'AUDITOR' },
      { userId: otherTenantOnly, role: 'SUPPLIER' },
    ];
    current.recipients.answers.set(supplier, supplierMembers);
    current.recipients.answers.set(foreign, [{ userId: otherTenantOnly, role: 'SUPPLIER' }]);
    const orders = { organizationId: buyer, scope: 'CATEGORY', scopeKey: 'ORDERS' } as const;
    await storePreference({ ...orders, userId: mutedBuyer, enabled: false });
    for (const userId of [purchaser, admin, mutedBuyer]) {
      await storePreference({ ...orders, userId, channel: 'EMAIL', enabled: true });
    }
    const consent = { scope: 'RULE', scopeKey: ruleKey + '-supplier', enabled: true } as const;
    for (const userId of [seller, unauthorized, supplierAuditor]) {
      await storePreference({ ...consent, organizationId: supplier, userId });
    }
    await storePreference({
      ...consent,
      organizationId: supplier,
      userId: seller,
      channel: 'EMAIL',
    });
    await storePreference({ ...consent, organizationId: foreign, userId: otherTenantOnly });
    await storePreference({
      organizationId: supplier,
      userId: mutedSeller,
      scope: 'CATEGORY',
      scopeKey: 'SUPPLIERS',
      enabled: true,
    });
    await storePreference({
      ...consent,
      organizationId: supplier,
      userId: mutedSeller,
      enabled: false,
    });
    await storePreference({
      organizationId: supplier,
      userId: globalOnly,
      scope: 'GLOBAL',
      scopeKey: null,
      enabled: true,
    });

    const event: EventEnvelope<Record<string, unknown>> = makeEvent(buyer, supplier);
    const isReturn = event.aggregateType === 'ReturnRequest';
    const source = createSystemContext({
      organizationId: buyer,
      callerService: event.producer,
      correlationId: event.correlationId,
    });
    const dispatch = (record: EventEnvelope, topic: string) =>
      runWithContext(source, () =>
        current.consumer.handle(record, {
          topic,
          partition: 0,
          key: event.aggregateId,
        }),
      );
    const topic = SOURCE_TOPICS.marketplace;
    await expect(dispatch({ ...event, tenantId: supplier }, topic)).rejects.toMatchObject({
      reason: 'TENANT_MISMATCH',
    });
    for (const org of [buyer, supplier]) {
      expect(await rowsFor(w.prisma, org)).toMatchObject({ intents: [], inApp: [] });
    }
    if (event.eventName === 'ORDER_CONFIRMED' || event.eventName === 'ORDER_FAILED' || isReturn) {
      const revoked = newUserId();
      await storePreference({ ...consent, organizationId: supplier, userId: revoked });
      current.recipients.answers.set(supplier, [
        ...supplierMembers,
        { userId: revoked, role: 'SUPPLIER' },
      ]);
      // Let the buyer commit and receive the notice before the failed supplier write is retried.
      const ingest = current.repository.ingest.bind(current.repository);
      const unavailable = new Error('Supplier write unavailable');
      const writes = jest
        .spyOn(current.repository, 'ingest')
        .mockImplementationOnce(ingest)
        .mockRejectedValueOnce(unavailable);
      try {
        await expect(dispatch(event, topic)).rejects.toBe(unavailable);
      } finally {
        writes.mockRestore();
      }
      await current.worker.tick();
      expect((await rowsFor(w.prisma, buyer)).inApp).toHaveLength(2);
      expect(await rowsFor(w.prisma, supplier)).toMatchObject({ intents: [], inApp: [] });
      await expect(dispatch(event, topic + '.retry')).resolves.toBeUndefined();
      // Revoke membership after intake but before resolution, leaving the opt-in intact.
      current.recipients.answers.set(supplier, supplierMembers);
    } else {
      await expect(dispatch(event, topic)).resolves.toBeUndefined();
    }
    await current.worker.tick();
    for (const replay of [event, { ...event, eventId: ulid() }]) {
      await expect(dispatch(replay, topic + '.retry')).resolves.toBe('SKIPPED');
    }
    await current.worker.tick();

    expect(current.recipients.queries).toHaveLength(2);
    expect(current.recipients.queries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          organizationId: buyer,
          roles: ['ORGANIZATION_ADMIN', 'PROCUREMENT_USER'],
        }),
        expect.objectContaining({
          organizationId: supplier,
          roles: ['ORGANIZATION_ADMIN', 'SUPPLIER'],
          excludedRoles: ['AUDITOR'],
          fresh: true,
        }),
      ]),
    );
    const subjectId = event.aggregateId;
    const actionPath = (isReturn ? '/returns/' : '/orders/') + subjectId;
    const context = {
      [isReturn ? 'returnRequestId' : 'orderId']: subjectId,
      ...(event.eventName === 'ORDER_DISPUTE_RESOLVED' ? { outcome: event.payload.outcome } : {}),
    };
    const buyerRows = await rowsFor(w.prisma, buyer);
    const supplierRows = await rowsFor(w.prisma, supplier);
    expect(buyerRows.intents).toHaveLength(1);
    expect(buyerRows.intents[0]?.sourceEventId).toBe(event.eventId);
    expect(buyerRows.intents[0]?.contextData).toEqual({
      ...context,
      ...(event.eventName === 'ORDER_FUNDS_HELD' ? { status: event.payload.status } : {}),
      ...(ruleKey === 'order.created'
        ? { promisedDeliveryAt: event.payload.promisedDeliveryAt }
        : {}),
    });
    expect(buyerRows.inApp.map(({ userId }) => userId).sort()).toEqual([admin, purchaser].sort());
    for (const notice of buyerRows.inApp) {
      expect(notice).toMatchObject({
        ruleKey,
        subjectId,
        actionPath,
      });
    }
    expect(buyerRows.deliveries.find(({ userId }) => userId === mutedBuyer)).toMatchObject({
      status: 'SUPPRESSED',
      suppressionReason: 'PREFERENCE_OPT_OUT',
      attemptCount: 0,
    });
    expect(supplierRows.intents).toHaveLength(1);
    expect(supplierRows.intents[0]?.sourceEventId).toBe(event.eventId + ':' + consent.scopeKey);
    expect(supplierRows.intents[0]?.contextData).toEqual(context);
    expect(supplierRows.inApp).toMatchObject([
      {
        userId: seller,
        ruleKey: consent.scopeKey,
        subjectId,
        actionPath,
      },
    ]);
    expect(supplierRows.deliveries.find(({ userId }) => userId === mutedSeller)).toMatchObject({
      status: 'SUPPRESSED',
      suppressionReason: 'PREFERENCE_OPT_OUT',
      attemptCount: 0,
    });
    if (isReturn) {
      const privateFacts = [
        String(event.payload.orderId),
        String(
          event.payload.requestedBy ??
            event.payload.authorizedBy ??
            event.payload.rejectedBy ??
            event.payload.returnShipmentId,
        ),
        'PRIVATE-PRODUCT',
        ['RETURN_REQUESTED', 'RETURN_AUTHORIZED', 'RETURN_REJECTED'].includes(event.eventName)
          ? 'PRIVATE-LINE'
          : 'PRIVATE-RETURN-LINE',
        ...(event.eventName === 'RETURN_INSPECTED'
          ? [String(event.payload.reportDocumentId), String(event.payload.inspectedAt)]
          : []),
        ...(event.eventName === 'RETURN_RESOLVED' ? ['RESTOCK'] : []),
      ];
      expectNotDisclosed(buyerRows.inApp, [supplier, ...privateFacts], { input: event.payload });
      expectNotDisclosed(supplierRows.inApp, [buyer, ...privateFacts], { input: event.payload });
    }
    if (event.eventName === 'ORDER_FUNDS_HELD' || event.eventName === 'ORDER_FAILED') {
      const financial = [String(event.payload.totalAmountMinor), String(event.payload.currency)];
      if (event.eventName === 'ORDER_FUNDS_HELD')
        financial.push(String(event.payload.transactionId));
      expectNotDisclosed(buyerRows.inApp, [supplier, ...financial], { input: event.payload });
      expectNotDisclosed(supplierRows.inApp, [buyer, ...financial], { input: event.payload });
    }
    if (event.eventName === 'ORDER_DISPUTED') {
      expectNotDisclosed(
        [...buyerRows.inApp, ...supplierRows.inApp],
        ['reason', 'raisedBy', 'disputeId'].map((key) => String(event.payload[key])),
        { input: event.payload },
      );
    }
    if (event.eventName === 'ORDER_DISPUTE_RESOLVED') {
      expectNotDisclosed(
        [...buyerRows.inApp, ...supplierRows.inApp],
        ['resolvedBy', 'responsibility', 'disputeId', 'reason', 'resolution'].map((key) =>
          String(event.payload[key]),
        ),
        { input: event.payload },
      );
    }
    expect(supplierRows.resolutions.map(({ userId }) => userId).sort()).toEqual(
      [seller, mutedSeller, globalOnly, otherTenantOnly].sort(),
    );
    for (const row of supplierRows.resolutions) expect(row.emailSnapshot).toBeNull();
    expect(buyerRows.emailDeliveries).toHaveLength(3);
    expect(supplierRows.emailDeliveries).toHaveLength(4);
    for (const rows of [buyerRows, supplierRows]) {
      expect(rows.attempts.map(({ deliveryId }) => deliveryId).sort()).toEqual(
        rows.inApp.map(({ deliveryId }) => deliveryId).sort(),
      );
    }
    for (const email of buyerRows.emailDeliveries) {
      expect(email).toMatchObject({
        status: 'SUPPRESSED',
        suppressionReason: 'NO_EMAIL_TEMPLATE',
        attemptCount: 0,
      });
    }
    for (const email of supplierRows.emailDeliveries) {
      expect(email).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
    }
    expect(await rowsFor(w.prisma, foreign)).toMatchObject({ intents: [], inApp: [] });
  });

  it('delivers a hold during cancellation once per opted-in buyer, in-app only', async () => {
    const testCase = orderHoldWhileCancelling;
    const buyer = 'ORG_' + ulid();
    const supplier = 'ORG_' + ulid();
    organizations.push(buyer, supplier);
    const foreign = organization();
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    const recipients = [
      { userId: newUserId(), role: 'ORGANIZATION_ADMIN' },
      { userId: newUserId(), role: 'PROCUREMENT_USER' },
    ];
    const muted = newUserId();
    current.recipients.answers.set(buyer, [
      ...recipients,
      { userId: muted, role: 'PROCUREMENT_USER' },
    ]);
    current.recipients.answers.set(supplier, [{ userId: newUserId(), role: 'ORGANIZATION_ADMIN' }]);
    current.recipients.answers.set(foreign, [{ userId: newUserId(), role: 'PROCUREMENT_USER' }]);
    // Exercise the missing email template even for INFO, where email defaults off.
    for (const userId of [...recipients.map((recipient) => recipient.userId), muted]) {
      await storePreference({
        organizationId: buyer,
        userId,
        scope: 'CATEGORY',
        scopeKey: 'ORDERS',
        channel: 'EMAIL',
        enabled: true,
      });
    }
    await storePreference({
      organizationId: buyer,
      userId: muted,
      scope: 'CATEGORY',
      scopeKey: 'ORDERS',
      enabled: false,
    });

    const event: EventEnvelope<Record<string, unknown>> = testCase.makeEvent(buyer, supplier);
    await deliver(current, event, SOURCE_TOPICS.marketplace);
    await current.worker.tick();
    for (const replay of [event, { ...event, eventId: ulid() }]) {
      await expect(deliver(current, replay, SOURCE_TOPICS.marketplace + '.retry')).resolves.toBe(
        'SKIPPED',
      );
    }
    await current.worker.tick();

    expect(current.recipients.queries).toEqual([
      expect.objectContaining({ organizationId: buyer, roles: recipients.map(({ role }) => role) }),
    ]);
    const rows = await rowsFor(w.prisma, buyer);
    expect(rows.intents).toHaveLength(1);
    expect(rows.intents[0]?.contextData).toEqual({
      orderId: event.aggregateId,
      ...(event.eventName === 'ORDER_FUNDS_HELD' ? { status: event.payload.status } : {}),
    });
    expect(rows.inApp.map(({ userId }) => userId).sort()).toEqual(
      recipients.map(({ userId }) => userId).sort(),
    );
    for (const notice of rows.inApp) {
      expect(notice).toMatchObject({
        ruleKey: testCase.ruleKey,
        subjectId: event.aggregateId,
        actionPath: '/orders/' + event.aggregateId,
      });
      if (event.eventName === 'ORDER_FUNDS_HELD') {
        expectNotDisclosed(
          notice,
          ['transactionId', 'totalAmountMinor', 'currency', 'supplierOrganizationId'].map((key) =>
            String(event.payload[key]),
          ),
          { input: event.payload },
        );
      }
    }
    expect(rows.deliveries.find(({ userId }) => userId === muted)).toMatchObject({
      status: 'SUPPRESSED',
      suppressionReason: 'PREFERENCE_OPT_OUT',
      attemptCount: 0,
    });
    expect(rows.emailDeliveries).toHaveLength(recipients.length + 1);
    for (const delivery of rows.emailDeliveries) {
      expect(delivery).toMatchObject({
        status: 'SUPPRESSED',
        suppressionReason: 'NO_EMAIL_TEMPLATE',
        attemptCount: 0,
      });
    }
    for (const other of [supplier, foreign]) {
      const excluded = await rowsFor(w.prisma, other);
      expect(excluded.intents).toHaveLength(0);
      expect(excluded.inApp).toHaveLength(0);
    }
  });

  const financeNotices = [
    ...settlementNotices.map((notice) => ({ ...notice, actionPath: null })),
    { ...settlementPayeeNotice, actionPath: null },
    walletOpeningNotice,
  ];
  it.each(financeNotices)('limits $ruleKey to consenting organization admins', async (notice) => {
    // Financial events use the public contract for every party identifier.
    // Use valid IDs so a foreign envelope actually reaches the tenant check.
    const payer = 'ORG_' + ulid();
    const payee = 'ORG_' + ulid();
    const otherOrganizationId = 'ORG_' + ulid();
    organizations.push(payer, payee, otherOrganizationId);
    const isPayee = notice.ruleKey === settlementPayeeNotice.ruleKey;
    const organizationId = isPayee ? payee : payer;
    const counterparty = isPayee ? payer : payee;
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    const admin = newUserId();
    const muted = newUserId();
    const unauthorized = newUserId();
    const globalOnly = newUserId();
    const otherAdmin = newUserId();
    current.recipients.answers.set(organizationId, [
      { userId: admin, role: 'ORGANIZATION_ADMIN', email: 'private@example.test' },
      { userId: muted, role: 'UNION_ADMIN' },
      { userId: globalOnly, role: 'SYSTEM_ADMIN' },
      { userId: unauthorized, role: 'ORGANIZATION_ADMIN' },
      { userId: unauthorized, role: 'AUDITOR' },
    ]);
    current.recipients.answers.set(otherOrganizationId, [
      { userId: otherAdmin, role: 'ORGANIZATION_ADMIN' },
    ]);
    const finance = {
      organizationId,
      scope: 'CATEGORY',
      scopeKey: 'FINANCE',
      enabled: true,
    } as const;
    for (const userId of [admin, muted, unauthorized])
      await storePreference({ ...finance, userId });
    await storePreference({ ...finance, organizationId: otherOrganizationId, userId: otherAdmin });
    await storePreference({ ...finance, userId: admin, channel: 'EMAIL' });
    await storePreference({
      organizationId,
      userId: globalOnly,
      scope: 'GLOBAL',
      scopeKey: null,
      enabled: true,
    });
    await storePreference({
      organizationId,
      userId: muted,
      scope: 'RULE',
      scopeKey: notice.ruleKey,
      enabled: false,
    });

    const event = notice.createEvent(payer, payee);
    const completed = event.eventName === 'SETTLEMENT_COMPLETED';
    if (completed) {
      // Membership in both parties must not transfer consent between them.
      current.recipients.answers.set(counterparty, [{ userId: admin, role: 'ORGANIZATION_ADMIN' }]);
    }
    const topic = SOURCE_TOPICS.economic;
    // Retain separate coverage of the malformed identifier rejection before routing.
    await expect(
      deliver(current, notice.createEvent('ORG_INVALID_' + ulid(), payee), topic),
    ).rejects.toMatchObject({
      reason: 'PAYLOAD_INVALID',
    });
    await expect(
      deliver(current, { ...event, streamKey: 'TXN_' + ulid() }, topic),
    ).rejects.toMatchObject({ reason: 'PAYLOAD_INVALID' });
    await expect(
      deliver(current, { ...event, tenantId: otherOrganizationId }, topic),
    ).rejects.toMatchObject({
      reason: 'TENANT_MISMATCH',
    });
    expect(current.recipients.queries).toHaveLength(0);
    expect(await rowsFor(w.prisma, organizationId)).toMatchObject({ intents: [], inApp: [] });
    expect(await rowsFor(w.prisma, counterparty)).toMatchObject({ intents: [], inApp: [] });
    await deliver(current, event, topic);
    await expect(deliver(current, event, topic)).resolves.toBe('SKIPPED');
    await current.worker.tick();
    await expect(deliver(current, { ...event, eventId: ulid() }, topic + '.retry')).resolves.toBe(
      'SKIPPED',
    );
    await current.worker.tick();

    const queried = completed ? [payer, payee] : [payer];
    expect(current.recipients.queries).toHaveLength(queried.length);
    expect(current.recipients.queries).toEqual(
      expect.arrayContaining(
        queried.map((id) => expect.objectContaining({ organizationId: id, fresh: true })),
      ),
    );
    expect((await rowsFor(w.prisma, counterparty)).inApp).toEqual([]);
    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents).toHaveLength(1);
    expect(rows.intents[0]?.contextData).toEqual({});
    expect(rows.inApp).toMatchObject([
      {
        userId: admin,
        ruleKey: notice.ruleKey,
        title: notice.title,
        body: notice.body,
        actionPath: notice.actionPath,
      },
    ]);
    expectPrivateSettlementNotice(rows.inApp, event, organizationId);
    expect(rows.resolutions.map(({ userId }) => userId)).not.toContain(unauthorized);
    for (const row of rows.resolutions) expect(row.emailSnapshot).toBeNull();
    expect(rows.emailDeliveries).toHaveLength(3);
    for (const email of rows.emailDeliveries)
      expect(email).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
    expect(await rowsFor(w.prisma, otherOrganizationId)).toMatchObject({ intents: [], inApp: [] });
  });

  it('deduplicates authorization for consenting admins within the payer organization', async () => {
    const payer = organization();
    const foreign = organization();
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    const admin = newUserId();
    const foreignOnly = newUserId();
    const globalOnly = newUserId();
    current.recipients.answers.set(payer, [
      { userId: admin, role: 'ORGANIZATION_ADMIN' },
      { userId: foreignOnly, role: 'ORGANIZATION_ADMIN' },
      { userId: globalOnly, role: 'ORGANIZATION_ADMIN' },
    ]);
    const preference = { scope: 'RULE', scopeKey: 'payment.authorized', enabled: true } as const;
    await storePreference({ ...preference, organizationId: payer, userId: admin });
    await storePreference({
      ...preference,
      organizationId: payer,
      userId: admin,
      channel: 'EMAIL',
    });
    await storePreference({ ...preference, organizationId: foreign, userId: foreignOnly });
    await storePreference({
      organizationId: payer,
      userId: globalOnly,
      scope: 'GLOBAL',
      scopeKey: null,
      enabled: true,
    });

    const event = paymentAuthorized(payer);
    const topic = SOURCE_TOPICS.economic;
    await deliver(current, event, topic);
    await expect(deliver(current, event, topic)).resolves.toBe('SKIPPED');
    await current.worker.tick();
    await expect(deliver(current, { ...event, eventId: ulid() }, topic + '.retry')).resolves.toBe(
      'SKIPPED',
    );
    await current.worker.tick();

    expect(current.recipients.queries).toEqual([
      expect.objectContaining({
        organizationId: payer,
        roles: ['ORGANIZATION_ADMIN'],
        fresh: true,
      }),
    ]);
    const rows = await rowsFor(w.prisma, payer);
    expect(rows.intents).toMatchObject([{ contextData: {} }]);
    expect(rows.inApp).toMatchObject([
      {
        userId: admin,
        ruleKey: 'payment.authorized',
        title: 'مجوز پرداخت شبیه‌سازی‌شده صادر شد',
        body: expect.stringContaining('در انتظار تکمیل'),
        actionPath: '/wallet',
      },
    ]);
    expectPrivateAuthorization(rows.inApp, event);
    for (const row of rows.resolutions) expect(row.emailSnapshot).toBeNull();
    expect(rows.emailDeliveries).toHaveLength(3);
    for (const email of rows.emailDeliveries)
      expect(email).toMatchObject({ status: 'SUPPRESSED', attemptCount: 0 });
    expect(await rowsFor(w.prisma, foreign)).toMatchObject({ intents: [], inApp: [] });
  });

  it('delivers one private simulated wallet notice to the opted-in organization admin on replay', async () => {
    const organizationId = organization();
    const foreign = organization();
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const current = wire(undefined, {}, rules, w.prisma);
    const admin = newUserId();
    const muted = newUserId();
    current.recipients.answers.set(organizationId, [
      { userId: admin, role: 'ORGANIZATION_ADMIN' },
      { userId: muted, role: 'ORGANIZATION_ADMIN' },
    ]);
    current.recipients.answers.set(foreign, [{ userId: newUserId(), role: 'ORGANIZATION_ADMIN' }]);
    const finance = { organizationId, scope: 'CATEGORY', scopeKey: 'FINANCE' } as const;
    await storePreference({ ...finance, userId: muted, enabled: false });
    for (const userId of [admin, muted]) {
      await storePreference({ ...finance, userId, channel: 'EMAIL', enabled: true });
    }

    const payload = {
      organizationId,
      paymentIntentId: 'PAY_' + ulid(),
      walletId: 'WAL_' + ulid(),
      transactionId: 'TXN_' + ulid(),
      journalId: 'JRN_' + ulid(),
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
    const topic = SOURCE_TOPICS.economic;
    await expect(deliver(current, { ...event, tenantId: foreign }, topic)).rejects.toMatchObject({
      reason: 'TENANT_MISMATCH',
    });
    await expect(
      deliver(current, { ...event, payload: { ...payload, simulated: false } }, topic),
    ).rejects.toMatchObject({ reason: 'PAYLOAD_INVALID' });
    await deliver(current, event, topic);
    await current.worker.tick();
    for (const replay of [event, { ...event, eventId: ulid() }]) {
      await expect(deliver(current, replay, topic + '.retry')).resolves.toBe('SKIPPED');
    }
    await current.worker.tick();

    expect(current.recipients.queries).toEqual([
      expect.objectContaining({ organizationId, roles: ['ORGANIZATION_ADMIN'] }),
    ]);
    const rows = await rowsFor(w.prisma, organizationId);
    expect(rows.intents).toHaveLength(1);
    expect(rows.intents[0]?.contextData).toEqual({});
    expect(rows.inApp).toMatchObject([
      {
        userId: admin,
        ruleKey: 'payment.completed',
        title: 'شارژ شبیه‌سازی‌شدهٔ کیف پول انجام شد',
        body: 'برای مشاهدهٔ جزئیات، گردش کیف پول سازمان را بررسی کنید.',
        actionPath: '/wallet',
      },
    ]);
    expectNotDisclosed(
      rows.inApp,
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
    expect(rows.deliveries.find(({ userId }) => userId === muted)).toMatchObject({
      status: 'SUPPRESSED',
      suppressionReason: 'PREFERENCE_OPT_OUT',
      attemptCount: 0,
    });
    expect(rows.emailDeliveries).toHaveLength(2);
    for (const delivery of rows.emailDeliveries) {
      expect(delivery).toMatchObject({
        status: 'SUPPRESSED',
        suppressionReason: 'NO_EMAIL_TEMPLATE',
        attemptCount: 0,
      });
    }
    const excluded = await rowsFor(w.prisma, foreign);
    expect(excluded.intents).toHaveLength(0);
    expect(excluded.inApp).toHaveLength(0);
  });

  /** One notification for one organization, from event to dispatched rows. */
  async function notify(organizationId: string, recipients: readonly string[]): Promise<void> {
    w.recipients.answers.set(
      organizationId,
      recipients.map((userId) => ({ userId, role: 'FLEET_MANAGER' })),
    );
    await deliver(
      w,
      insuranceExpiring({ organizationId, policyId: `POL_${ulid()}`, daysRemaining: 20 }),
    );
    await w.worker.tick();
  }

  /**
   * The in-app rows only.
   *
   * Narrowed when NTF-004 gave every recipient a second delivery. Every
   * assertion below is about an `IN_APP` preference deciding an `IN_APP`
   * delivery, and counting both channels here would make each expected number
   * twice what the test is actually about. The email channel has its own
   * assertions at the end of this file.
   */
  const deliveriesFor = (organizationId: string) =>
    runUnscoped('a test reading its own run rows', () =>
      w.prisma.client.notificationDelivery.findMany({
        where: { organizationId, channel: 'IN_APP' },
        orderBy: { createdAt: 'asc' },
      }),
    );

  const emailDeliveriesFor = (organizationId: string) =>
    runUnscoped('a test reading its own run rows', () =>
      w.prisma.client.notificationDelivery.findMany({
        where: { organizationId, channel: 'EMAIL' },
        orderBy: { createdAt: 'asc' },
      }),
    );

  const inAppFor = (organizationId: string) =>
    runUnscoped('a test reading its own run rows', () =>
      w.prisma.client.inAppNotification.findMany({ where: { organizationId } }),
    );

  it('delivers to everybody when nobody has stored a preference', async () => {
    const org = organization();
    const [first, second] = [newUserId(), newUserId()];

    await notify(org, [first, second]);

    const deliveries = await deliveriesFor(org);
    expect(deliveries).toHaveLength(2);
    expect(deliveries.every((row) => row.status === 'SENT')).toBe(true);
    expect(await inAppFor(org)).toHaveLength(2);
  });

  // The whole story in one test.
  it('suppresses only the person who opted out', async () => {
    const org = organization();
    const [quiet, loud] = [newUserId(), newUserId()];
    await storePreference({
      organizationId: org,
      userId: quiet,
      scope: 'GLOBAL',
      scopeKey: null,
      enabled: false,
    });

    await notify(org, [quiet, loud]);

    const deliveries = await deliveriesFor(org);
    expect(deliveries).toHaveLength(2);

    expect(deliveries.find((row) => row.userId === quiet)).toMatchObject({
      status: 'SUPPRESSED',
      suppressionReason: 'PREFERENCE_OPT_OUT',
      // Suppression is a decision, not a failure, so it carries no attempts.
      attemptCount: 0,
      sentAt: null,
    });
    expect(deliveries.find((row) => row.userId === loud)).toMatchObject({ status: 'SENT' });

    const rows = await inAppFor(org);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.userId).toBe(loud);
  });

  it('records the entitlement even for the person who opted out', async () => {
    const org = organization();
    const quiet = newUserId();
    await storePreference({
      organizationId: org,
      userId: quiet,
      scope: 'GLOBAL',
      scopeKey: null,
      enabled: false,
    });

    await notify(org, [quiet]);

    // The resolution records that this person *was* entitled, which stays true
    // even though they asked not to be told. Without it the suppressed delivery
    // would have no explanation of why it existed at all.
    const resolutions = await runUnscoped('a test reading its own run rows', () =>
      w.prisma.client.recipientResolution.findMany({ where: { organizationId: org } }),
    );
    expect(resolutions).toHaveLength(1);
    expect(resolutions[0]?.userId).toBe(quiet);
  });

  it('lets a narrower yes beat a broader no', async () => {
    const org = organization();
    const user = newUserId();
    await storePreference({
      organizationId: org,
      userId: user,
      scope: 'GLOBAL',
      scopeKey: null,
      enabled: false,
    });
    await storePreference({
      organizationId: org,
      userId: user,
      scope: 'RULE',
      scopeKey: 'insurance.expiring',
      enabled: true,
    });

    await notify(org, [user]);

    expect((await deliveriesFor(org))[0]).toMatchObject({ status: 'SENT' });
  });

  it('lets a category-level no cover every rule in that category', async () => {
    const org = organization();
    const user = newUserId();
    await storePreference({
      organizationId: org,
      userId: user,
      scope: 'CATEGORY',
      scopeKey: 'EXPIRY',
      enabled: false,
    });

    await notify(org, [user]);

    expect((await deliveriesFor(org))[0]).toMatchObject({
      status: 'SUPPRESSED',
      suppressionReason: 'PREFERENCE_OPT_OUT',
    });
  });

  /**
   * Preferences are per tenant, and ADR-054 § 5 says why in one sentence: one
   * human administering three dehyaris is one user with three memberships, and
   * has to be able to silence one without silencing the others.
   */
  it('silences one organization without silencing another', async () => {
    const quietOrg = organization();
    const loudOrg = organization();
    const user = newUserId();

    await storePreference({
      organizationId: quietOrg,
      userId: user,
      scope: 'GLOBAL',
      scopeKey: null,
      enabled: false,
    });

    await notify(quietOrg, [user]);
    await notify(loudOrg, [user]);

    expect((await deliveriesFor(quietOrg))[0]).toMatchObject({ status: 'SUPPRESSED' });
    expect((await deliveriesFor(loudOrg))[0]).toMatchObject({ status: 'SENT' });
  });

  describe('the shapes the database refuses', () => {
    it('refuses a GLOBAL row that carries a scope key', async () => {
      await expect(
        storePreference({
          organizationId: organization(),
          userId: newUserId(),
          scope: 'GLOBAL',
          scopeKey: 'EXPIRY',
          enabled: false,
        }),
      ).rejects.toThrow();
    });

    it('refuses a RULE row with no scope key', async () => {
      await expect(
        storePreference({
          organizationId: organization(),
          userId: newUserId(),
          scope: 'RULE',
          scopeKey: null,
          enabled: false,
        }),
      ).rejects.toThrow();
    });

    /**
     * PostgreSQL treats NULLs as distinct in a unique index, so the composite
     * key alone would let two GLOBAL rows exist for one channel — and the
     * winning layer would then depend on row order.
     * `ux_preference_global_channel` is the partial index that closes it, and
     * this is what proves it is really there.
     */
    it('refuses a second GLOBAL row for the same person and channel', async () => {
      const org = organization();
      const user = newUserId();
      await storePreference({
        organizationId: org,
        userId: user,
        scope: 'GLOBAL',
        scopeKey: null,
        enabled: true,
      });

      await expect(
        storePreference({
          organizationId: org,
          userId: user,
          scope: 'GLOBAL',
          scopeKey: null,
          enabled: false,
        }),
      ).rejects.toThrow();
    });
  });
  /**
   * NTF-004 — the second channel, and the three ways it can decline to write.
   *
   * The ladder is the same one; what is new is that an email delivery can be
   * suppressed for reasons that have nothing to do with a preference, and each
   * of those has to be distinguishable from somebody having opted out. An
   * operator looking at a tenant that receives no email needs to know whether
   * people turned it off, whether identity holds no addresses, or whether a
   * rule was added without email text.
   */
  describe('the email channel writes its own row, with its own reason', () => {
    it('queues an email beside the in-app delivery when nobody has said otherwise', async () => {
      const org = organization();
      const user = newUserId();

      await notify(org, [user]);

      const email = await emailDeliveriesFor(org);
      expect(email).toHaveLength(1);
      expect(email[0]).toMatchObject({
        status: 'QUEUED',
        attemptCount: 0,
        maxAttempts: 6,
        suppressionReason: null,
        sentAt: null,
        // Queued is not sent. Nothing left this platform inside the dispatch
        // transaction, and the row says so.
        renderedHash: null,
      });
      expect(email[0]!.nextAttemptAt).not.toBeNull();
      // The in-app half is untouched by any of it.
      expect(await deliveriesFor(org)).toHaveLength(1);
    });

    it('suppresses the email and keeps the in-app row when the person opted out of email', async () => {
      const org = organization();
      const user = newUserId();
      await storePreference({
        organizationId: org,
        userId: user,
        scope: 'GLOBAL',
        scopeKey: null,
        enabled: false,
        channel: 'EMAIL',
      });

      await notify(org, [user]);

      expect((await emailDeliveriesFor(org))[0]).toMatchObject({
        status: 'SUPPRESSED',
        suppressionReason: 'PREFERENCE_OPT_OUT',
        attemptCount: 0,
      });
      // Turning off email must not turn off the inbox. They are separate
      // rungs of separate ladders, and conflating them would silence a person
      // who asked for one thing.
      expect((await deliveriesFor(org))[0]).toMatchObject({ status: 'SENT' });
    });

    it('suppresses with NO_ADDRESS when identity holds none, and still notifies in-app', async () => {
      const org = organization();
      const user = newUserId();
      w.recipients.answers.set(org, [{ userId: user, role: 'FLEET_MANAGER', email: null }]);
      await deliver(
        w,
        insuranceExpiring({ organizationId: org, policyId: `POL_${ulid()}`, daysRemaining: 20 }),
      );
      await w.worker.tick();

      expect((await emailDeliveriesFor(org))[0]).toMatchObject({
        status: 'SUPPRESSED',
        suppressionReason: 'NO_ADDRESS',
      });
      expect((await deliveriesFor(org))[0]).toMatchObject({ status: 'SENT' });
    });

    it('snapshots the address on the resolution, so the row can answer where it wrote', async () => {
      const org = organization();
      const user = newUserId();
      w.recipients.answers.set(org, [
        { userId: user, role: 'FLEET_MANAGER', email: 'someone@example.invalid' },
      ]);
      await deliver(
        w,
        insuranceExpiring({ organizationId: org, policyId: `POL_${ulid()}`, daysRemaining: 20 }),
      );
      await w.worker.tick();

      const resolutions = await runUnscoped('a test reading its own run rows', () =>
        w.prisma.client.recipientResolution.findMany({ where: { organizationId: org } }),
      );
      expect(resolutions[0]!.emailSnapshot).toBe('someone@example.invalid');
    });
  });
});
