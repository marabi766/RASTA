import {
  eventEnvelopeSchema,
  INVENTORY_SHIPMENT_EVENTS,
  INVENTORY_SHIPMENT_EVENT_SCHEMAS,
  isAllowedProducer,
  legacyParse,
  organizationIdSchema,
  ownerTopicOf,
  SHIPMENT_AGGREGATE,
  topicFor,
  ULID_REGEX,
} from '@rasta/contracts';
import type { EventDelivery, RequestContext } from '@rasta/nest-common';
import { POISON_REASONS, PoisonEventError } from './intake';

const INVENTORY_TOPIC = topicFor('inventory');
const SHIPMENT_EVENT_VERSION = 1;

/** Owner-private stream state. Each of the three stages has one event and one tracking record. */
export interface ShipmentCursor {
  readonly organizationId: string;
  readonly shipmentId: string;
  readonly originWarehouseId: string;
  readonly consigneeOrganizationId: string;
  readonly streamSeq: number;
  readonly events: readonly { readonly eventId: string; readonly trackingEventId: string }[];
}

export type ShipmentIntakeDecision =
  | { readonly kind: 'ACCEPTED'; readonly cursor: ShipmentCursor }
  | { readonly kind: 'DUPLICATE' }
  | { readonly kind: 'GAP'; readonly expectedSeq: number };

/**
 * ADR-056 § 6. Pure transition for one owner and shipment. The caller supplies the
 * service context and last committed cursor (null at creation). Only ACCEPTED can
 * advance it, atomically against the previous sequence. A gap needs redelivery.
 * No broker subscription, recipient selection or notification intent.
 */
export function decideShipmentIntake(
  raw: unknown,
  delivery: EventDelivery,
  source: RequestContext | undefined,
  previous: ShipmentCursor | null,
): ShipmentIntakeDecision {
  const parsed = legacyParse(eventEnvelopeSchema, raw);
  if (!parsed.success) {
    throw new PoisonEventError(POISON_REASONS.PAYLOAD_INVALID, 'Invalid shipment envelope');
  }
  const envelope = parsed.data;
  const name = Object.values(INVENTORY_SHIPMENT_EVENTS).find((key) => key === envelope.eventName);
  if (
    !name ||
    envelope.eventVersion !== SHIPMENT_EVENT_VERSION ||
    !ULID_REGEX.test(envelope.eventId) ||
    ownerTopicOf(delivery.topic) !== INVENTORY_TOPIC ||
    !isAllowedProducer(delivery.topic, envelope.producer)
  ) {
    throw new PoisonEventError(POISON_REASONS.PAYLOAD_INVALID, 'Invalid shipment source');
  }
  if (!envelope.tenantId) {
    throw new PoisonEventError(POISON_REASONS.MISSING_TENANT, 'Missing shipment owner');
  }
  const payload = legacyParse(INVENTORY_SHIPMENT_EVENT_SCHEMAS[name], envelope.payload);
  if (!payload.success) {
    throw new PoisonEventError(POISON_REASONS.PAYLOAD_INVALID, 'Invalid shipment payload');
  }
  const {
    organizationId,
    shipmentId,
    shipmentVersion,
    originWarehouseId,
    consigneeOrganizationId,
    trackingEventId,
  } = payload.data;
  if (
    source?.authType !== 'SERVICE' ||
    !source.roles.includes('SYSTEM') ||
    source.callerService !== envelope.producer ||
    source.organizationId !== organizationId ||
    !legacyParse(organizationIdSchema, organizationId).success ||
    envelope.tenantId !== organizationId ||
    (previous &&
      (previous.organizationId !== organizationId ||
        previous.consigneeOrganizationId !== consigneeOrganizationId))
  ) {
    throw new PoisonEventError(POISON_REASONS.TENANT_MISMATCH, 'Shipment tenant mismatch');
  }
  if (
    envelope.aggregateType !== SHIPMENT_AGGREGATE ||
    envelope.aggregateId !== shipmentId ||
    envelope.streamKey !== shipmentId ||
    delivery.key !== shipmentId ||
    envelope.streamSeq !== shipmentVersion ||
    (envelope.aggregateVersion !== undefined && envelope.aggregateVersion !== shipmentVersion) ||
    (previous &&
      (previous.shipmentId !== shipmentId ||
        previous.originWarehouseId !== originWarehouseId ||
        previous.events.length !== previous.streamSeq))
  ) {
    throw new PoisonEventError(POISON_REASONS.PAYLOAD_INVALID, 'Shipment stream mismatch');
  }

  const events = previous?.events ?? [];
  if (
    events.some(
      (event, index) =>
        index + 1 !== shipmentVersion &&
        (event.eventId === envelope.eventId || event.trackingEventId === trackingEventId),
    )
  ) {
    throw new PoisonEventError(POISON_REASONS.PAYLOAD_INVALID, 'Reused shipment stage identity');
  }
  if (shipmentVersion <= events.length) return { kind: 'DUPLICATE' };
  const expectedSeq = events.length + 1;
  if (shipmentVersion !== expectedSeq) return { kind: 'GAP', expectedSeq };
  return {
    kind: 'ACCEPTED',
    cursor: {
      organizationId,
      shipmentId,
      originWarehouseId,
      consigneeOrganizationId,
      streamSeq: shipmentVersion,
      events: [...events, { eventId: envelope.eventId, trackingEventId }],
    },
  };
}
