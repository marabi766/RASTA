import { isDeepStrictEqual } from 'node:util';
import {
  eventEnvelopeSchema,
  INVENTORY_RETURN_EVENTS,
  RETURN_SHIPMENT_AGGREGATE,
  returnShipmentReceivedPayloadSchema,
  ULID_REGEX,
  type EventEnvelope,
  type ReturnShipmentReceivedPayload,
} from '@rasta/contracts';
import { envelopeHeaders, RastaError } from '@rasta/nest-common';
import { INVENTORY_TOPIC, SERVICE_NAME } from '../config/env';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { RETURN_SHIPMENT_STATES } from './dto';
import { RETURN_SHIPMENT_VERSION_OF } from './return-shipment.state-machine';

export interface ReceiptEvidenceView {
  receipt: { dispatchedAt: string; event: EventEnvelope<ReturnShipmentReceivedPayload> } | null;
}

const RECEIPT = INVENTORY_RETURN_EVENTS.RETURN_SHIPMENT_RECEIVED;
const VERSION = RETURN_SHIPMENT_VERSION_OF.RECEIVED;

function inconsistent(): RastaError {
  return RastaError.internal('Stored return receipt evidence could not be verified');
}

/**
 * Read the original cause of a mirror move in one inventory snapshot (ADR-048, ADR-061).
 * The immutable tracking id identifies a physical operation. Only the retained outbox
 * supplies its delivery id. Once purged, a fresh id would defeat consumer deduplication.
 */
export async function readReceiptEvidence(
  tx: ExtendedPrismaClient,
  organizationId: string,
  returnRequestId: string,
): Promise<ReceiptEvidenceView> {
  const shipment = await tx.returnShipment.findFirst({
    where: { organizationId, returnRequestId },
    select: {
      id: true,
      orderId: true,
      buyerOrganizationId: true,
      destinationWarehouseId: true,
      createdAt: true,
      receivedAt: true,
      receivedBy: true,
      lineCount: true,
      version: true,
      status: true,
    },
  });
  if (!shipment?.receivedAt) return { receipt: null };
  const { id, receivedAt, receivedBy, createdAt } = shipment;
  if (
    shipment.version < VERSION ||
    RETURN_SHIPMENT_STATES[shipment.version - 1] !== shipment.status
  )
    throw inconsistent();
  const scope = { organizationId, returnShipmentId: id };
  const tracking = await tx.returnTrackingEvent.findFirst({
    where: { ...scope, type: 'RECEIVED', shipmentVersion: VERSION },
    select: { id: true, occurredAt: true, recordedAt: true, recordedBy: true, correlationId: true },
  });
  if (
    !tracking ||
    tracking.recordedBy !== receivedBy ||
    tracking.occurredAt.getTime() !== receivedAt.getTime() ||
    tracking.recordedAt.getTime() !== receivedAt.getTime() ||
    receivedAt < createdAt
  )
    throw inconsistent();

  const [stored, duplicate] = await tx.outboxMessage.findMany({
    where: {
      organizationId,
      aggregateId: id,
      aggregateType: RETURN_SHIPMENT_AGGREGATE,
      eventName: RECEIPT,
      topic: INVENTORY_TOPIC,
      partitionKey: id,
    },
    select: {
      id: true,
      eventVersion: true,
      createdAt: true,
      streamSeq: true,
      correlationId: true,
      payload: true,
      headers: true,
    },
    take: 2,
  });
  if (!stored) return { receipt: null };
  const parsed = eventEnvelopeSchema.strict().safeParse(stored.payload);
  if (!parsed.success || duplicate) throw inconsistent();
  const event = parsed.data;
  const payload = returnShipmentReceivedPayloadSchema.safeParse(event.payload);
  if (
    !payload.success ||
    !isDeepStrictEqual(stored.payload, event) ||
    !ULID_REGEX.test(stored.id) ||
    stored.id !== event.eventId ||
    stored.eventVersion !== event.eventVersion ||
    stored.createdAt.getTime() !== receivedAt.getTime() ||
    stored.streamSeq !== BigInt(VERSION) ||
    stored.correlationId !== tracking.correlationId ||
    event.eventName !== RECEIPT ||
    event.eventVersion !== 1 ||
    event.producer !== SERVICE_NAME ||
    event.tenantId !== organizationId ||
    event.aggregateType !== RETURN_SHIPMENT_AGGREGATE ||
    event.aggregateId !== id ||
    event.aggregateVersion !== undefined ||
    event.streamKey !== id ||
    event.streamSeq !== VERSION ||
    event.correlationId !== tracking.correlationId ||
    event.causationId !== undefined ||
    event.actor?.type !== 'USER' ||
    event.actor.id !== receivedBy ||
    event.anonymous ||
    event.occurredAt !== receivedAt.toISOString() ||
    !isDeepStrictEqual(stored.headers, envelopeHeaders({ ...event, payload: payload.data }))
  )
    throw inconsistent();

  const lines = await tx.returnShipmentLine.findMany({
    where: scope,
    select: { orderLineId: true, productId: true, expectedQuantity: true, receivedQuantity: true },
  });
  const receipt = payload.data;
  const byId = new Map(lines.map((line) => [line.orderLineId, line]));
  if (
    receipt.returnShipmentId !== id ||
    receipt.organizationId !== organizationId ||
    receipt.returnRequestId !== returnRequestId ||
    receipt.orderId !== shipment.orderId ||
    receipt.buyerOrganizationId !== shipment.buyerOrganizationId ||
    receipt.destinationWarehouseId !== shipment.destinationWarehouseId ||
    receipt.trackingEventId !== tracking.id ||
    receipt.receivedBy !== receivedBy ||
    receipt.receivedAt !== event.occurredAt ||
    lines.length !== shipment.lineCount ||
    lines.length !== byId.size ||
    byId.size !== receipt.lines.length ||
    !receipt.lines.every((line) => isDeepStrictEqual(byId.get(line.orderLineId), line))
  )
    throw inconsistent();

  const { traceparent: _traceparent, ...publicEvent } = event;
  return {
    receipt: { dispatchedAt: createdAt.toISOString(), event: { ...publicEvent, payload: receipt } },
  };
}
