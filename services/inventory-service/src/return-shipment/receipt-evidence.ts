import { isDeepStrictEqual } from 'node:util';
import {
  eventEnvelopeSchema,
  INVENTORY_RETURN_EVENTS,
  RETURN_SHIPMENT_AGGREGATE,
  returnShipmentDispatchedPayloadSchema,
  returnShipmentReceivedPayloadSchema,
  ULID_REGEX,
  type EventEnvelope,
  type ReturnShipmentDispatchedPayload,
  type ReturnShipmentReceivedPayload,
} from '@rasta/contracts';
import { envelopeHeaders, RastaError } from '@rasta/nest-common';
import { INVENTORY_TOPIC, SERVICE_NAME } from '../config/env';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { dispatchReservationIdSchema, RETURN_SHIPMENT_STATES } from './dto';
import { RETURN_SHIPMENT_VERSION_OF } from './return-shipment.state-machine';

interface ReceiptEvidence {
  dispatchedAt: string;
  event: EventEnvelope<ReturnShipmentReceivedPayload>;
  dispatch?: { reservationId: string; event: EventEnvelope<ReturnShipmentDispatchedPayload> };
}

export interface ReceiptEvidenceView {
  receipt: ReceiptEvidence | null;
}

function inconsistent(): RastaError {
  return RastaError.internal('Stored return receipt evidence could not be verified');
}

type Operation = { at: Date; actor: string | null } & (
  { type: 'RECEIVED' } | { type: 'IN_TRANSIT'; correlationId: string; commandKeyHash: string }
);

/** Only the retained outbox supplies the original delivery id. Never mint a replacement. */
async function originalDelivery(
  tx: ExtendedPrismaClient,
  scope: { organizationId: string; returnShipmentId: string },
  operation: Operation,
): Promise<{ event: EventEnvelope; trackingId: string } | null> {
  const { organizationId, returnShipmentId: id } = scope;
  const { type, actor, at } = operation;
  const version = RETURN_SHIPMENT_VERSION_OF[type];
  const eventName =
    type === 'RECEIVED'
      ? INVENTORY_RETURN_EVENTS.RETURN_SHIPMENT_RECEIVED
      : INVENTORY_RETURN_EVENTS.RETURN_SHIPMENT_DISPATCHED;
  const tracking = await tx.returnTrackingEvent.findFirst({
    where: { ...scope, type, shipmentVersion: version },
    select: {
      id: true,
      occurredAt: true,
      recordedAt: true,
      recordedBy: true,
      correlationId: true,
      commandKeyHash: true,
    },
  });
  if (
    !tracking ||
    tracking.recordedBy !== actor ||
    tracking.occurredAt.getTime() !== at.getTime() ||
    tracking.recordedAt.getTime() !== at.getTime() ||
    (operation.type === 'IN_TRANSIT' &&
      (tracking.correlationId !== operation.correlationId ||
        tracking.commandKeyHash !== operation.commandKeyHash))
  )
    throw inconsistent();

  const [stored, duplicate] = await tx.outboxMessage.findMany({
    where: {
      organizationId,
      aggregateId: id,
      aggregateType: RETURN_SHIPMENT_AGGREGATE,
      eventName,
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
  if (!stored) return null;
  const parsed = eventEnvelopeSchema.strict().safeParse(stored.payload);
  if (!parsed.success || duplicate) throw inconsistent();
  const event = parsed.data;
  if (
    !isDeepStrictEqual(stored.payload, event) ||
    !ULID_REGEX.test(stored.id) ||
    stored.id !== event.eventId ||
    stored.eventVersion !== event.eventVersion ||
    stored.createdAt.getTime() !== at.getTime() ||
    stored.streamSeq !== BigInt(version) ||
    stored.correlationId !== tracking.correlationId ||
    event.eventName !== eventName ||
    event.eventVersion !== 1 ||
    event.producer !== SERVICE_NAME ||
    event.tenantId !== organizationId ||
    event.aggregateType !== RETURN_SHIPMENT_AGGREGATE ||
    event.aggregateId !== id ||
    event.aggregateVersion !== undefined ||
    event.streamKey !== id ||
    event.streamSeq !== version ||
    event.correlationId !== tracking.correlationId ||
    event.causationId !== undefined ||
    event.actor?.type !== 'USER' ||
    event.actor.id !== actor ||
    event.anonymous ||
    event.occurredAt !== at.toISOString() ||
    !isDeepStrictEqual(stored.headers, envelopeHeaders({ ...event, payload: event.payload }))
  )
    throw inconsistent();

  const { traceparent: _traceparent, ...publicEvent } = event;
  return { event: { ...publicEvent, payload: event.payload }, trackingId: tracking.id };
}

/** Bind both original causes to the same physical shipment in one snapshot (ADR-048, ADR-061). */
export async function readReceiptEvidence(
  tx: ExtendedPrismaClient,
  organizationId: string,
  returnRequestId: string,
  includeDispatch = false,
): Promise<ReceiptEvidenceView> {
  const shipment = await tx.returnShipment.findFirst({
    where: { organizationId, returnRequestId },
    select: {
      id: true,
      orderId: true,
      buyerOrganizationId: true,
      destinationWarehouseId: true,
      createdAt: true,
      createdBy: true,
      createdCorrelationId: true,
      commandKeyHash: true,
      dispatchReservationId: true,
      receivedAt: true,
      receivedBy: true,
      lineCount: true,
      version: true,
      status: true,
    },
  });
  if (!shipment?.receivedAt) return { receipt: null };
  const { id, receivedAt, receivedBy, createdAt, dispatchReservationId } = shipment;
  if (
    shipment.version < RETURN_SHIPMENT_VERSION_OF.RECEIVED ||
    RETURN_SHIPMENT_STATES[shipment.version - 1] !== shipment.status ||
    receivedAt < createdAt
  )
    throw inconsistent();
  const scope = { organizationId, returnShipmentId: id };
  const received = await originalDelivery(tx, scope, {
    type: 'RECEIVED',
    at: receivedAt,
    actor: receivedBy,
  });
  if (!received) return { receipt: null };
  const payload = returnShipmentReceivedPayloadSchema.safeParse(received.event.payload);
  if (!payload.success) throw inconsistent();
  const lines = await tx.returnShipmentLine.findMany({
    where: scope,
    select: { orderLineId: true, productId: true, expectedQuantity: true, receivedQuantity: true },
  });
  const matchesShipment = (
    fact: ReturnShipmentReceivedPayload | ReturnShipmentDispatchedPayload,
  ): boolean =>
    fact.returnShipmentId === id &&
    fact.organizationId === organizationId &&
    fact.returnRequestId === returnRequestId &&
    fact.orderId === shipment.orderId &&
    fact.buyerOrganizationId === shipment.buyerOrganizationId &&
    fact.destinationWarehouseId === shipment.destinationWarehouseId;
  const receipt = payload.data;
  const byId = new Map(lines.map((line) => [line.orderLineId, line]));
  if (
    !matchesShipment(receipt) ||
    receipt.trackingEventId !== received.trackingId ||
    receipt.receivedBy !== receivedBy ||
    receipt.receivedAt !== received.event.occurredAt ||
    lines.length !== shipment.lineCount ||
    lines.length !== byId.size ||
    byId.size !== receipt.lines.length ||
    !receipt.lines.every((line) => isDeepStrictEqual(byId.get(line.orderLineId), line))
  )
    throw inconsistent();

  const evidence: ReceiptEvidence = {
    dispatchedAt: createdAt.toISOString(),
    event: { ...received.event, payload: receipt },
  };
  if (!includeDispatch) return { receipt: evidence };
  if (dispatchReservationId === null) return { receipt: null };
  if (!dispatchReservationIdSchema.safeParse(dispatchReservationId).success) throw inconsistent();
  const dispatched = await originalDelivery(tx, scope, {
    type: 'IN_TRANSIT',
    at: createdAt,
    actor: shipment.createdBy,
    correlationId: shipment.createdCorrelationId,
    commandKeyHash: shipment.commandKeyHash,
  });
  if (!dispatched) return { receipt: null };
  const dispatch = returnShipmentDispatchedPayloadSchema.safeParse(dispatched.event.payload);
  if (
    !dispatch.success ||
    !matchesShipment(dispatch.data) ||
    dispatched.event.eventId === received.event.eventId ||
    dispatched.trackingId === received.trackingId ||
    dispatch.data.trackingEventId !== dispatched.trackingId ||
    dispatch.data.dispatchedBy !== shipment.createdBy ||
    dispatch.data.dispatchedAt !== evidence.dispatchedAt ||
    dispatch.data.lines.length !== byId.size ||
    !dispatch.data.lines.every((line) => {
      const expected = byId.get(line.orderLineId);
      return (
        expected?.productId === line.productId &&
        expected.expectedQuantity === line.expectedQuantity
      );
    })
  )
    throw inconsistent();
  evidence.dispatch = {
    reservationId: dispatchReservationId,
    event: { ...dispatched.event, payload: dispatch.data },
  };
  return { receipt: evidence };
}
