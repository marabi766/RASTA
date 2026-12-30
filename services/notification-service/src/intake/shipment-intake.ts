import {
  type EventEnvelope,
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
import { shipmentDispatchNotice, type ShipmentDispatchNotice } from './shipment-dispatch';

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

type ShipmentAdvance = { readonly kind: 'ACCEPTED'; readonly cursor: ShipmentCursor };
type ShipmentUnchanged =
  { readonly kind: 'DUPLICATE' } | { readonly kind: 'GAP'; readonly expectedSeq: number };

export type ShipmentIntakeDecision = ShipmentAdvance | ShipmentUnchanged;
export type ShipmentScope = Pick<ShipmentCursor, 'organizationId' | 'shipmentId'>;

export type ShipmentProvenance = Pick<
  EventEnvelope,
  'eventName' | 'occurredAt' | 'correlationId' | 'causationId'
>;

interface PreparedShipmentIntake {
  readonly provenance: ShipmentProvenance;
  readonly scope: ShipmentScope;
  decide(
    previous: ShipmentCursor | null,
  ): ShipmentUnchanged | (ShipmentAdvance & { readonly dispatch: ShipmentDispatchNotice | null });
}

/**
 * ADR-056 § 6. Without a cursor, validate the owner and stream before accessing
 * storage and defer the pure transition until the caller holds the lock.
 * An explicit null means the locked stream has no committed cursor yet.
 */
export function decideShipmentIntake(
  raw: unknown,
  delivery: EventDelivery,
  source: RequestContext | undefined,
): PreparedShipmentIntake;
export function decideShipmentIntake(
  raw: unknown,
  delivery: EventDelivery,
  source: RequestContext | undefined,
  previous: ShipmentCursor | null,
): ShipmentIntakeDecision;
export function decideShipmentIntake(
  raw: unknown,
  delivery: EventDelivery,
  source: RequestContext | undefined,
  previous?: ShipmentCursor | null,
): ShipmentIntakeDecision | PreparedShipmentIntake {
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
    envelope.tenantId !== organizationId
  ) {
    throw new PoisonEventError(POISON_REASONS.TENANT_MISMATCH, 'Shipment tenant mismatch');
  }
  if (
    envelope.aggregateType !== SHIPMENT_AGGREGATE ||
    envelope.aggregateId !== shipmentId ||
    envelope.streamKey !== shipmentId ||
    delivery.key !== shipmentId ||
    envelope.streamSeq !== shipmentVersion ||
    (envelope.aggregateVersion !== undefined && envelope.aggregateVersion !== shipmentVersion)
  ) {
    throw new PoisonEventError(POISON_REASONS.PAYLOAD_INVALID, 'Shipment stream mismatch');
  }

  const { eventId } = envelope;
  function transition(current: ShipmentCursor | null): ShipmentIntakeDecision {
    if (
      current &&
      (current.organizationId !== organizationId ||
        current.consigneeOrganizationId !== consigneeOrganizationId)
    ) {
      throw new PoisonEventError(POISON_REASONS.TENANT_MISMATCH, 'Shipment tenant mismatch');
    }
    if (
      current &&
      (current.shipmentId !== shipmentId ||
        current.originWarehouseId !== originWarehouseId ||
        current.events.length !== current.streamSeq)
    ) {
      throw new PoisonEventError(POISON_REASONS.PAYLOAD_INVALID, 'Shipment stream mismatch');
    }

    const events = current?.events ?? [];
    if (
      events.some(
        (event, index) =>
          index + 1 !== shipmentVersion &&
          (event.eventId === eventId || event.trackingEventId === trackingEventId),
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
        events: [...events, { eventId, trackingEventId }],
      },
    };
  }

  if (previous !== undefined) return transition(previous);
  // Capture the validated stream before awaiting the lock. Build the intent
  // only after checking the consignee and sequence against the locked cursor.
  const original = { topic: INVENTORY_TOPIC, key: shipmentId, partition: delivery.partition };
  return {
    scope: { organizationId, shipmentId },
    provenance: {
      eventName: name,
      occurredAt: envelope.occurredAt,
      correlationId: envelope.correlationId,
      causationId: envelope.causationId,
    },
    decide(current) {
      const decision = transition(current);
      if (decision.kind !== 'ACCEPTED') return decision;
      const dispatch =
        name === INVENTORY_SHIPMENT_EVENTS.SHIPMENT_DISPATCHED
          ? shipmentDispatchNotice(
              { ...envelope, payload: payload.data },
              original,
              decision.cursor.consigneeOrganizationId,
            )
          : null;
      return { ...decision, dispatch };
    },
  };
}
