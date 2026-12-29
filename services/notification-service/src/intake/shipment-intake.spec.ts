import {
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
import { SOURCE_TOPICS } from '../rules/rules';
import { decideIntake, POISON_REASONS, PoisonEventError } from './intake';
import { decideShipmentIntake, type ShipmentCursor } from './shipment-intake';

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
      expect(decideIntake(stage, delivery)).toEqual({ kind: 'IGNORED' });
      expect(decideShipmentIntake(stage, delivery, source, cursor)).toEqual({ kind: 'DUPLICATE' });
    }
    expect(Object.values(SOURCE_TOPICS)).not.toContain(delivery.topic);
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
