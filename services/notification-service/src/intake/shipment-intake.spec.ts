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
import { RULES_BY_EVENT } from '../rules/rules';
import { decideIntake, POISON_REASONS, PoisonEventError } from './intake';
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
  private readonly pending = new Map<string, Promise<void>>();
  failCommit = false;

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
      const result = await work({
        current: current ?? null,
        advance(next) {
          staged.push(next);
          return Promise.resolve();
        },
      });
      if (this.failCommit) throw new Error(facts.orderReference);
      this.commits.push(...staged);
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

  it('commits only the private cursor for each contiguous stage and returns no row data', async () => {
    const store = new TestShipmentCursors();
    const caller = new ShipmentIntakeCaller(store);
    const stages = [created, dispatched, delivered];
    for (const stage of stages) {
      await expect(caller.handle(stage, delivery, source)).resolves.toStrictEqual({
        kind: 'ACCEPTED',
      });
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
    expect(store.commits.map((row) => row.streamSeq)).toEqual([1, 2]);
  });

  it('leaves a gap eligible for the same delivery after each missing stage arrives', async () => {
    const store = new TestShipmentCursors();
    const caller = new ShipmentIntakeCaller(store);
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
    await caller.handle(dispatched, delivery, source);
    await expect(caller.handle(delivered, retry, source)).resolves.toEqual({ kind: 'ACCEPTED' });
    expect(store.commits.map((row) => row.streamSeq)).toEqual([1, 2, 3]);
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
  });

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
