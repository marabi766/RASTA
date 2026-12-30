import {
  INVENTORY_SHIPMENT_EVENTS,
  SHIPMENT_AGGREGATE,
  type EventEnvelope,
  type ShipmentCreatedPayload,
  type ShipmentDeliveredPayload,
  type ShipmentDispatchedPayload,
} from '@rasta/contracts';
import { ulid } from 'ulid';

export function shipmentStream(
  organizationId: string,
  consigneeOrganizationId: string,
  shipmentId = 'SHP_' + ulid(),
): {
  created: EventEnvelope<ShipmentCreatedPayload & { orderReference: string }>;
  dispatched: EventEnvelope<ShipmentDispatchedPayload>;
  delivered: EventEnvelope<ShipmentDeliveredPayload>;
} {
  const facts = {
    shipmentId,
    organizationId,
    consigneeOrganizationId,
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
  return { created, dispatched, delivered };
}
