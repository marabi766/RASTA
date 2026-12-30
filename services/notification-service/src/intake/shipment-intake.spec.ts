import {
  ERROR_CODES,
  INVENTORY_SHIPMENT_EVENTS,
  retryTopicFor,
  SHIPMENT_AGGREGATE,
  topicFor,
  type EventEnvelope,
  type ShipmentCreatedPayload,
  type ShipmentDeliveredPayload,
  type ShipmentDispatchedPayload,
} from '@rasta/contracts';
import { createSystemContext } from '@rasta/nest-common';
import { ulid } from 'ulid';
import { inventoryConsigneeReaderRoles } from '../config/inventory-roles';
import { CHANNEL_DEFAULTS } from '../preferences/defaults';
import { resolvePreference, type PreferenceRow } from '../preferences/precedence';
import { renderInApp } from '../rules/render';
import { RULES_BY_EVENT } from '../rules/rules';
import { decideIntake, POISON_REASONS, PoisonEventError } from './intake';
import type { ShipmentDispatchNotice } from './shipment-dispatch';
import { decideShipmentIntake, type ShipmentCursor, type ShipmentScope } from './shipment-intake';
import {
  ShipmentIntakeCaller,
  type ShipmentCursorStore,
  type ShipmentCursorTransaction,
} from './shipment-intake-caller';

const facts = {
  shipmentId: 'SHP_' + ulid(),
  organizationId: 'ORG_' + ulid(),
  consigneeOrganizationId: 'ORG_' + ulid(),
  originWarehouseId: 'WHS_' + ulid(),
  orderReference: 'PO_' + ulid(),
};
const envelope = {
  eventVersion: 1,
  producer: 'inventory-service',
  producerVersion: '1.0.0',
  tenantId: facts.organizationId,
  aggregateType: SHIPMENT_AGGREGATE,
  aggregateId: facts.shipmentId,
  streamKey: facts.shipmentId,
  correlationId: ulid(),
  occurredAt: '2026-10-14T08:00:00.000Z',
};
const created = {
  ...envelope,
  eventId: ulid(),
  eventName: INVENTORY_SHIPMENT_EVENTS.SHIPMENT_CREATED,
  streamSeq: 1,
  payload: {
    ...facts,
    shipmentVersion: 1,
    trackingEventId: 'TRK_' + ulid(),
    legCount: 2,
    createdBy: 'USR_' + ulid(),
    createdAt: envelope.occurredAt,
  },
} satisfies EventEnvelope<ShipmentCreatedPayload>;
const dispatched = {
  ...envelope,
  eventId: ulid(),
  eventName: INVENTORY_SHIPMENT_EVENTS.SHIPMENT_DISPATCHED,
  streamSeq: 2,
  payload: {
    ...facts,
    shipmentVersion: 2,
    trackingEventId: 'TRK_' + ulid(),
    dispatchedBy: 'USR_' + ulid(),
    dispatchedAt: envelope.occurredAt,
  },
} satisfies EventEnvelope<ShipmentDispatchedPayload>;
const delivered = {
  ...envelope,
  eventId: ulid(),
  eventName: INVENTORY_SHIPMENT_EVENTS.SHIPMENT_DELIVERED,
  streamSeq: 3,
  payload: {
    ...facts,
    shipmentVersion: 3,
    trackingEventId: 'TRK_' + ulid(),
    deliveredBy: 'USR_' + ulid(),
    deliveredAt: envelope.occurredAt,
  },
} satisfies EventEnvelope<ShipmentDeliveredPayload>;
const delivery = { topic: topicFor('inventory'), partition: 0, key: facts.shipmentId };
const source = createSystemContext({
  organizationId: facts.organizationId,
  callerService: envelope.producer,
  correlationId: envelope.correlationId,
});

function accept(event: EventEnvelope, previous: ShipmentCursor | null): ShipmentCursor {
  const result = decideShipmentIntake(event, delivery, source, previous);
  if (result.kind !== 'ACCEPTED') throw new Error('Expected shipment to advance');
  expect(result.cursor.streamSeq).toBe(event.streamSeq);
  return result.cursor;
}

describe('isolated shipment intake', () => {
  it('accepts a contiguous owner stream without routing or retaining order and actor data', () => {
    let cursor: ShipmentCursor | null = null;
    const stages = [created, dispatched, delivered];
    for (const stage of stages) {
      cursor = accept(stage, cursor);
      // Stock rules share the topic. No profile may bypass the shipment cursor.
      expect(RULES_BY_EVENT.has(stage.eventName)).toBe(false);
      expect(decideIntake(stage, delivery)).toEqual({ kind: 'IGNORED' });
      expect(decideShipmentIntake(stage, delivery, source, cursor)).toEqual({ kind: 'DUPLICATE' });
    }
    expect(cursor).toStrictEqual({
      organizationId: facts.organizationId,
      shipmentId: facts.shipmentId,
      originWarehouseId: facts.originWarehouseId,
      consigneeOrganizationId: facts.consigneeOrganizationId,
      streamSeq: 3,
      events: stages.map(({ eventId, payload }) => ({
        eventId,
        trackingEventId: payload.trackingEventId,
      })),
    });
    const retry = { ...delivery, topic: retryTopicFor('inventory') };
    expect(decideShipmentIntake({ ...created, eventId: ulid() }, retry, source, cursor)).toEqual({
      kind: 'DUPLICATE',
    });
  });

  it('leaves gaps unapplied until the missing stages arrive', () => {
    for (const stage of [dispatched, delivered]) {
      expect(decideShipmentIntake(stage, delivery, source, null)).toEqual({
        kind: 'GAP',
        expectedSeq: 1,
      });
    }
    const first = accept(created, null);
    expect(decideShipmentIntake(delivered, delivery, source, first)).toEqual({
      kind: 'GAP',
      expectedSeq: 2,
    });
    const second = accept(dispatched, first);
    accept(delivered, second);
    expect(first.events).toHaveLength(1);
    expect(second.events).toHaveLength(2);
  });

  it.each([
    ['absent', undefined],
    ['unscoped', createSystemContext({ correlationId: ulid(), callerService: envelope.producer })],
    ['consignee', { ...source, organizationId: facts.consigneeOrganizationId }],
    ['user', { ...source, authType: 'USER' as const }],
    ['wrong service', { ...source, callerService: 'supplier-service' }],
    ['missing role', { ...source, roles: [] }],
  ] as const)('rejects %s context even on replay', (_label, context) => {
    const first = accept(created, null);
    expect(() => decideShipmentIntake(created, delivery, context, first)).toThrow(
      POISON_REASONS.TENANT_MISMATCH,
    );
  });

  it('binds payload, envelope and cursor to one owner even if the consignee claims the stream', () => {
    const first = accept(created, null);
    const other = facts.consigneeOrganizationId;
    const payload = { ...dispatched.payload, organizationId: other };
    const claimed = { ...dispatched, payload, tenantId: other };
    expect(() => decideShipmentIntake({ ...dispatched, payload }, delivery, source, first)).toThrow(
      POISON_REASONS.TENANT_MISMATCH,
    );
    expect(() =>
      decideShipmentIntake({ ...dispatched, tenantId: other }, delivery, source, first),
    ).toThrow(POISON_REASONS.TENANT_MISMATCH);
    expect(() =>
      decideShipmentIntake(claimed, delivery, { ...source, organizationId: other }, first),
    ).toThrow(POISON_REASONS.TENANT_MISMATCH);
    expect(() =>
      decideShipmentIntake({ ...created, tenantId: undefined }, delivery, source, null),
    ).toThrow(POISON_REASONS.MISSING_TENANT);
    accept(dispatched, first);
  });

  it.each([
    ['invalid envelope', { occurredAt: 'invalid' }],
    ['unrelated event', { eventName: 'STOCK_RESERVED' }],
    ['wrong stage', { eventName: delivered.eventName }],
    ['invalid event id', { eventId: 'invalid' }],
    ['unsupported version', { eventVersion: 2 }],
    ['aggregate', { aggregateType: 'Warehouse' }],
    ['aggregate id', { aggregateId: 'SHP_' + ulid() }],
    ['aggregate version', { aggregateVersion: 2 }],
    ['missing stream', { streamKey: undefined }],
    ['wrong stream', { streamKey: 'SHP_' + ulid() }],
    ['missing sequence', { streamSeq: undefined }],
    ['wrong sequence', { streamSeq: 2 }],
    ['extra fields', { payload: { ...created.payload, notes: 'private', amountMinor: '9500' } }],
  ])('refuses %s before deduplication', (_label, patch) => {
    const first = accept(created, null);
    expect(() => decideShipmentIntake({ ...created, ...patch }, delivery, source, first)).toThrow(
      /^PAYLOAD_INVALID: [a-zA-Z ]+$/,
    );
  });

  it.each([
    { topic: topicFor('marketplace') },
    { topic: delivery.topic + '.dlq' },
    { key: 'SHP_' + ulid() },
    { key: null },
    { key: undefined },
  ])('refuses unrelated delivery metadata %#', (patch) => {
    expect(() => decideShipmentIntake(created, { ...delivery, ...patch }, source, null)).toThrow(
      PoisonEventError,
    );
  });

  it('requires an allowed inventory producer even when the context agrees', () => {
    const producer = 'marketplace-service';
    expect(() =>
      decideShipmentIntake(
        { ...created, producer },
        delivery,
        { ...source, callerService: producer },
        null,
      ),
    ).toThrow(POISON_REASONS.PAYLOAD_INVALID);
  });

  it.each([
    ['consignee', { payload: { ...dispatched.payload, consigneeOrganizationId: 'ORG_' + ulid() } }],
    ['warehouse', { payload: { ...dispatched.payload, originWarehouseId: 'WHS_' + ulid() } }],
    ['event id', { eventId: created.eventId }],
    [
      'tracking id',
      { payload: { ...dispatched.payload, trackingEventId: created.payload.trackingEventId } },
    ],
  ])('rejects conflicting %s on a new stage', (_label, patch) => {
    expect(() =>
      decideShipmentIntake({ ...dispatched, ...patch }, delivery, source, accept(created, null)),
    ).toThrow(PoisonEventError);
  });

  it('cannot advance a different shipment or an inconsistent cursor', () => {
    const first = accept(created, null);
    for (const patch of [{ shipmentId: 'SHP_' + ulid() }, { streamSeq: 2 }]) {
      expect(() =>
        decideShipmentIntake(dispatched, delivery, source, { ...first, ...patch }),
      ).toThrow(PoisonEventError);
    }
  });
});

/** Test-only transaction boundary, shared by independent callers even before the first insert. */
class TestShipmentCursors implements ShipmentCursorStore {
  readonly scopes: ShipmentScope[] = [];
  readonly commits: ShipmentCursor[] = [];
  readonly notices: ShipmentDispatchNotice[] = [];
  private readonly pending = new Map<string, Promise<void>>();
  failCommit = false;
  failStage = false;

  transaction<T>(
    scope: ShipmentScope,
    work: (tx: ShipmentCursorTransaction) => Promise<T>,
  ): Promise<T> {
    this.scopes.push(scope);
    const { organizationId, shipmentId } = scope;
    const key = JSON.stringify([organizationId, shipmentId]);
    const prior = this.pending.get(key) ?? Promise.resolve();
    const run = prior.then(async () => {
      const current = this.commits.findLast(
        (row) => row.organizationId === organizationId && row.shipmentId === shipmentId,
      );
      const staged: ShipmentCursor[] = [];
      const notices: ShipmentDispatchNotice[] = [];
      const result = await work({
        current: current ?? null,
        advance(next) {
          staged.push(next);
          return Promise.resolve();
        },
        stageDispatch: (notice) => {
          notices.push(notice);
          return this.failStage
            ? Promise.reject(new Error(facts.orderReference))
            : Promise.resolve();
        },
      });
      if (this.failCommit) throw new Error(facts.orderReference);
      this.commits.push(...staged);
      this.notices.push(...notices);
      return result;
    });
    this.pending.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }
}

describe('transactional shipment intake caller', () => {
  const scope = { organizationId: facts.organizationId, shipmentId: facts.shipmentId };
  const retry = { ...delivery, topic: retryTopicFor('inventory') };

  it('commits the cursor for each contiguous stage and stages only dispatch without returning row data', async () => {
    const store = new TestShipmentCursors();
    const caller = new ShipmentIntakeCaller(store);
    const stages = [created, dispatched, delivered];
    for (const stage of stages) {
      await expect(caller.handle(stage, delivery, source)).resolves.toStrictEqual({
        kind: 'ACCEPTED',
      });
      expect(store.notices).toHaveLength(stage === created ? 0 : 1);
    }
    expect(store.scopes).toStrictEqual([scope, scope, scope]);
    expect(store.commits.map((row) => row.streamSeq)).toEqual([1, 2, 3]);
    expect(store.commits.at(-1)).toStrictEqual({
      ...scope,
      originWarehouseId: facts.originWarehouseId,
      consigneeOrganizationId: facts.consigneeOrganizationId,
      streamSeq: 3,
      events: stages.map(({ eventId, payload }) => ({
        eventId,
        trackingEventId: payload.trackingEventId,
      })),
    });
  });

  it('stages a private Persian in-app intent requiring scoped consent from consignee readers', async () => {
    const store = new TestShipmentCursors();
    const caller = new ShipmentIntakeCaller(store);
    await caller.handle(created, delivery, source);
    await caller.handle(dispatched, retry, source);
    expect(store.notices).toHaveLength(1);
    const [notice] = store.notices;
    if (!notice) throw new Error('Missing dispatch notice');
    const { channel, rule, intent } = notice;
    expect(channel).toBe('IN_APP');
    expect(intent).toStrictEqual({
      id: expect.stringMatching(/^NTI_/),
      organizationId: facts.consigneeOrganizationId,
      sourceEventId: dispatched.eventId,
      sourceEventName: dispatched.eventName,
      sourceTopic: delivery.topic,
      sourcePartitionKey: facts.shipmentId,
      sourceStreamSeq: 2n,
      occurredAt: new Date(dispatched.occurredAt),
      correlationId: dispatched.correlationId,
      causationId: null,
      ruleKey: 'shipment.dispatched',
      templateKey: 'shipment.dispatched.in-app',
      severity: 'INFO',
      classification: 'ROUTINE',
      subjectType: SHIPMENT_AGGREGATE,
      subjectId: facts.shipmentId,
      dedupeKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      contextData: {},
      droppedContextKeys: expect.arrayContaining(Object.keys(dispatched.payload)),
    });
    expect(renderInApp(rule.template, intent.contextData)).toStrictEqual({
      title: 'محموله ارسال شد',
      body: 'محموله‌ای به مقصد سازمان شما ارسال شد.',
      actionPath: null,
    });
    expect(rule).toMatchObject({
      recipientRoles: inventoryConsigneeReaderRoles(),
      excludedRoles: ['AUDITOR', 'SYSTEM_ADMIN'],
      category: 'ORDERS',
      requiresScopedOptIn: true,
      mandatoryChannels: [],
    });
    const optedIn = (...rows: PreferenceRow[]): boolean =>
      resolvePreference(rows, rule, channel, CHANNEL_DEFAULTS).enabled;
    const category = { scope: 'CATEGORY', scopeKey: 'ORDERS', channel, enabled: true } as const;
    const exact = { scope: 'RULE', scopeKey: intent.ruleKey, channel, enabled: true } as const;
    expect(optedIn()).toBe(false);
    expect(optedIn({ scope: 'GLOBAL', scopeKey: null, channel, enabled: true })).toBe(false);
    expect(optedIn({ ...exact, channel: 'EMAIL' })).toBe(false);
    expect(optedIn({ ...category, scopeKey: 'FINANCE' })).toBe(false);
    expect(optedIn(category, { ...exact, enabled: false })).toBe(false);
    expect(optedIn(category)).toBe(true);
    expect(optedIn(exact)).toBe(true);
  });

  it('uses the authorized snapshot even when the input changes while waiting for the lock', async () => {
    const store = new TestShipmentCursors();
    const caller = new ShipmentIntakeCaller(store);
    await caller.handle(created, delivery, source);
    const event = { ...dispatched, payload: { ...dispatched.payload } };
    const metadata = { ...delivery };
    const pending = caller.handle(event, metadata, source);
    event.eventId = ulid();
    event.payload.consigneeOrganizationId = 'ORG_' + ulid();
    metadata.key = 'SHP_' + ulid();
    await expect(pending).resolves.toEqual({ kind: 'ACCEPTED' });
    expect(store.notices.map(({ intent }) => intent)).toMatchObject([
      {
        organizationId: facts.consigneeOrganizationId,
        sourceEventId: dispatched.eventId,
        sourcePartitionKey: facts.shipmentId,
      },
    ]);
  });

  it('keeps distinct dispatches for the same consignee and shipment ID under two owners', async () => {
    const store = new TestShipmentCursors();
    const caller = new ShipmentIntakeCaller(store);
    // Q-113 allows the second owner to be its own consignee.
    for (const organizationId of [facts.organizationId, facts.consigneeOrganizationId]) {
      for (const stage of [created, dispatched]) {
        const event = {
          ...stage,
          tenantId: organizationId,
          eventId: ulid(),
          payload: { ...stage.payload, organizationId, trackingEventId: 'TRK_' + ulid() },
        };
        await caller.handle(event, delivery, { ...source, organizationId });
      }
    }
    expect(store.notices.map(({ intent }) => intent.organizationId)).toEqual([
      facts.consigneeOrganizationId,
      facts.consigneeOrganizationId,
    ]);
    expect(new Set(store.notices.map(({ intent }) => intent.dedupeKey)).size).toBe(2);
  });

  it('keeps the consignee role policy independent of the owner and rejects oversight roles', () => {
    expect(inventoryConsigneeReaderRoles({ INVENTORY_OPERATOR_ROLES: 'UNION_ADMIN' })).toEqual([
      'ORGANIZATION_ADMIN',
    ]);
    expect(
      inventoryConsigneeReaderRoles({
        INVENTORY_CONSIGNEE_READER_ROLES: ' UNION_ADMIN, UNION_ADMIN ',
      }),
    ).toEqual(['UNION_ADMIN']);
    for (const role of ['', 'UNKNOWN', 'AUDITOR', 'SYSTEM_ADMIN']) {
      const configured = role ? 'ORGANIZATION_ADMIN,' + role : role;
      expect(() =>
        inventoryConsigneeReaderRoles({ INVENTORY_CONSIGNEE_READER_ROLES: configured }),
      ).toThrow('Invalid INVENTORY_CONSIGNEE_READER_ROLES');
    }
  });

  it('applies concurrent first deliveries and later replays once across callers', async () => {
    const store = new TestShipmentCursors();
    const first = new ShipmentIntakeCaller(store);
    const second = new ShipmentIntakeCaller(store);
    for (const stage of [created, dispatched]) {
      const results = await Promise.all([
        first.handle(stage, delivery, source),
        second.handle(stage, retry, source),
      ]);
      expect(results.map(({ kind }) => kind).sort()).toEqual(['ACCEPTED', 'DUPLICATE']);
    }
    await expect(second.handle(created, retry, source)).resolves.toEqual({ kind: 'DUPLICATE' });
    await expect(second.handle({ ...dispatched, eventId: ulid() }, retry, source)).resolves.toEqual(
      {
        kind: 'DUPLICATE',
      },
    );
    expect(store.commits.map((row) => row.streamSeq)).toEqual([1, 2]);
    expect(store.notices).toHaveLength(1);
  });

  it('leaves a gap eligible for the same delivery after each missing stage arrives', async () => {
    const store = new TestShipmentCursors();
    const caller = new ShipmentIntakeCaller(store);
    await expect(caller.handle(dispatched, delivery, source)).resolves.toEqual({
      kind: 'GAP',
      expectedSeq: 1,
    });
    await expect(caller.handle(delivered, delivery, source)).resolves.toEqual({
      kind: 'GAP',
      expectedSeq: 1,
    });
    expect(store.commits).toHaveLength(0);
    await caller.handle(created, delivery, source);
    await expect(caller.handle(delivered, retry, source)).resolves.toEqual({
      kind: 'GAP',
      expectedSeq: 2,
    });
    expect(store.commits).toHaveLength(1);
    expect(store.notices).toHaveLength(0);
    await caller.handle(dispatched, delivery, source);
    await expect(caller.handle(delivered, retry, source)).resolves.toEqual({ kind: 'ACCEPTED' });
    expect(store.commits.map((row) => row.streamSeq)).toEqual([1, 2, 3]);
    expect(store.notices).toHaveLength(1);
  });

  it('rejects a user ID as consignee before opening a cursor transaction', async () => {
    const store = new TestShipmentCursors();
    const caller = new ShipmentIntakeCaller(store);
    for (const stage of [created, dispatched]) {
      const payload = { ...stage.payload, consigneeOrganizationId: 'USR_' + ulid() };
      await expect(caller.handle({ ...stage, payload }, delivery, source)).rejects.toThrow(
        POISON_REASONS.PAYLOAD_INVALID,
      );
    }
    expect(store.scopes).toHaveLength(0);
    expect(store.notices).toHaveLength(0);
  });

  it('rejects foreign claims before reading and conflicting identities under the lock', async () => {
    const store = new TestShipmentCursors();
    const caller = new ShipmentIntakeCaller(store);
    await caller.handle(created, delivery, source);
    const foreign = { ...source, organizationId: facts.consigneeOrganizationId };
    await expect(caller.handle(created, delivery, foreign)).rejects.toThrow(
      POISON_REASONS.TENANT_MISMATCH,
    );
    await expect(
      caller.handle(dispatched, { ...delivery, key: 'SHP_' + ulid() }, source),
    ).rejects.toThrow(PoisonEventError);
    expect(store.scopes).toStrictEqual([scope]);
    for (const patch of [
      { consigneeOrganizationId: 'ORG_' + ulid() },
      { originWarehouseId: 'WHS_' + ulid() },
    ]) {
      const event = { ...dispatched, payload: { ...dispatched.payload, ...patch } };
      await expect(caller.handle(event, delivery, source)).rejects.toThrow(PoisonEventError);
    }
    expect(store.scopes).toStrictEqual([scope, scope, scope]);
    expect(store.commits).toStrictEqual([accept(created, null)]);
    expect(store.notices).toHaveLength(0);
    await expect(caller.handle(dispatched, delivery, source)).resolves.toEqual({
      kind: 'ACCEPTED',
    });
  });

  it('isolates another owner of the same shipment ID and another shipment of the same owner', async () => {
    const store = new TestShipmentCursors();
    const caller = new ShipmentIntakeCaller(store);
    await caller.handle(created, delivery, source);
    const otherOwner = { ...scope, organizationId: 'ORG_' + ulid() };
    const otherShipment = { ...scope, shipmentId: 'SHP_' + ulid() };
    for (const { organizationId, shipmentId } of [otherOwner, otherShipment]) {
      const event = {
        ...dispatched,
        eventId: ulid(),
        tenantId: organizationId,
        aggregateId: shipmentId,
        streamKey: shipmentId,
        payload: {
          ...dispatched.payload,
          organizationId,
          shipmentId,
          trackingEventId: 'TRK_' + ulid(),
        },
      };
      await expect(
        caller.handle(event, { ...delivery, key: shipmentId }, { ...source, organizationId }),
      ).resolves.toEqual({ kind: 'GAP', expectedSeq: 1 });
    }
    expect(store.scopes).toStrictEqual([scope, otherOwner, otherShipment]);
    expect(store.commits).toStrictEqual([accept(created, null)]);
    expect(store.notices).toHaveLength(0);
  });

  it.each(['failStage', 'failCommit'] as const)(
    'rolls back both dispatch writes on %s and permits one retry',
    async (failure) => {
      const store = new TestShipmentCursors();
      const caller = new ShipmentIntakeCaller(store);
      await caller.handle(created, delivery, source);
      store[failure] = true;
      await expect(caller.handle(dispatched, delivery, source)).rejects.toEqual(
        new Error(`${ERROR_CODES.INTERNAL_ERROR}: Shipment cursor transaction failed`),
      );
      expect(store.commits).toStrictEqual([accept(created, null)]);
      expect(store.notices).toHaveLength(0);
      store[failure] = false;
      await expect(caller.handle(dispatched, retry, source)).resolves.toEqual({ kind: 'ACCEPTED' });
      await expect(caller.handle(dispatched, delivery, source)).resolves.toEqual({
        kind: 'DUPLICATE',
      });
      expect(store.commits.map((row) => row.streamSeq)).toEqual([1, 2]);
      expect(store.notices).toHaveLength(1);
    },
  );

  it('does not acknowledge a failed commit or expose storage details and can retry', async () => {
    const store = new TestShipmentCursors();
    const caller = new ShipmentIntakeCaller(store);
    store.failCommit = true;
    await expect(caller.handle(created, delivery, source)).rejects.toEqual(
      new Error(`${ERROR_CODES.INTERNAL_ERROR}: Shipment cursor transaction failed`),
    );
    expect(store.commits).toHaveLength(0);
    store.failCommit = false;
    await expect(caller.handle(created, retry, source)).resolves.toEqual({ kind: 'ACCEPTED' });
    expect(store.commits).toStrictEqual([accept(created, null)]);
  });
});
