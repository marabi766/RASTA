import {
  INVENTORY_SHIPMENT_EVENTS,
  SHIPMENT_AGGREGATE,
  shipmentCreatedPayloadSchema,
  ULID_REGEX,
} from '@rasta/contracts';
import { getOrganizationId, RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import { newId, type IntentInput } from '../intake/intake';
import type { ShipmentCursor, ShipmentProvenance, ShipmentScope } from '../intake/shipment-intake';
import type { ShipmentCursorTransaction } from '../intake/shipment-intake-caller';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { organizationReceiptId } from '../recipients/organization-receipts';
import { dedupeKeyFor } from '../rules/dedupe';
import { SHIPMENT_DISPATCHED_RULE, SOURCE_TOPICS } from '../rules/rules';

const CURSOR_RULE = 'shipment.cursor';
export const SHIPMENT_CURSOR_REASON = 'SHIPMENT_CURSOR';
const STAGES = [
  INVENTORY_SHIPMENT_EVENTS.SHIPMENT_CREATED,
  INVENTORY_SHIPMENT_EVENTS.SHIPMENT_DISPATCHED,
  INVENTORY_SHIPMENT_EVENTS.SHIPMENT_DELIVERED,
] as const;

// Only identifiers needed to revalidate the chain. These never enter the consignee intent.
const cursorContext = shipmentCreatedPayloadSchema
  .pick({ originWarehouseId: true, consigneeOrganizationId: true, trackingEventId: true })
  .extend({ eventId: z.string().regex(ULID_REGEX) });

function receiptId(eventId: string, eventName: string, owner: string): string {
  // The pending consignee intent carries the original event ID on dispatch.
  return eventName === INVENTORY_SHIPMENT_EVENTS.SHIPMENT_DISPATCHED
    ? organizationReceiptId(eventId, CURSOR_RULE, owner)
    : eventId;
}

/** One terminal, owner-only audit receipt per stage, never a resolution candidate. */
function receipt(next: ShipmentCursor, source: ShipmentProvenance): IntentInput {
  const { organizationId, shipmentId, originWarehouseId, consigneeOrganizationId } = next;
  const event = next.events[next.streamSeq - 1];
  if (!event || STAGES[next.streamSeq - 1] !== source.eventName) {
    throw RastaError.internal('Invalid shipment receipt stage');
  }
  return {
    id: newId('intent'),
    organizationId,
    sourceEventId: receiptId(event.eventId, source.eventName, organizationId),
    sourceEventName: source.eventName,
    sourceTopic: SOURCE_TOPICS.inventory,
    sourcePartitionKey: shipmentId,
    sourceStreamSeq: BigInt(next.streamSeq),
    occurredAt: new Date(source.occurredAt),
    correlationId: source.correlationId,
    causationId: source.causationId ?? null,
    ruleKey: CURSOR_RULE,
    templateKey: CURSOR_RULE,
    severity: 'INFO',
    classification: 'ROUTINE',
    subjectType: SHIPMENT_AGGREGATE,
    subjectId: shipmentId,
    dedupeKey: dedupeKeyFor({
      organizationId,
      ruleKey: CURSOR_RULE,
      subjectType: SHIPMENT_AGGREGATE,
      subjectId: shipmentId,
      bucket: source.eventName,
    }),
    contextData: cursorContext.parse({ ...event, originWarehouseId, consigneeOrganizationId }),
    droppedContextKeys: [],
  };
}

async function lockCursor(
  tx: ExtendedPrismaClient,
  scope: ShipmentScope,
): Promise<ShipmentCursor | null> {
  const { organizationId, shipmentId } = scope;
  if (getOrganizationId() !== organizationId) {
    throw RastaError.internal('Shipment owner context mismatch');
  }

  // A row lock cannot serialize two first arrivals. Lock the owner/stream pair
  // until commit, then read the latest chain in a separate statement.
  const key = JSON.stringify([CURSOR_RULE, organizationId, shipmentId]);
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  const rows = await tx.notificationIntent.findMany({
    where: {
      organizationId,
      ruleKey: CURSOR_RULE,
      sourceTopic: SOURCE_TOPICS.inventory,
      sourcePartitionKey: shipmentId,
      subjectType: SHIPMENT_AGGREGATE,
      subjectId: shipmentId,
    },
    orderBy: { sourceStreamSeq: 'asc' },
    take: STAGES.length + 1,
    select: {
      sourceEventId: true,
      sourceEventName: true,
      sourceStreamSeq: true,
      status: true,
      terminalReason: true,
      contextData: true,
    },
  });
  return rows.reduce<ShipmentCursor | null>((current, row, index) => {
    const { originWarehouseId, consigneeOrganizationId, eventId, trackingEventId } =
      cursorContext.parse(row.contextData);
    if (
      row.status !== 'SUPPRESSED' ||
      row.terminalReason !== SHIPMENT_CURSOR_REASON ||
      row.sourceStreamSeq !== BigInt(index + 1) ||
      row.sourceEventName !== STAGES[index] ||
      row.sourceEventId !== receiptId(eventId, row.sourceEventName, organizationId) ||
      (current &&
        (current.originWarehouseId !== originWarehouseId ||
          current.consigneeOrganizationId !== consigneeOrganizationId))
    ) {
      throw RastaError.internal('Invalid shipment cursor history');
    }
    return {
      ...scope,
      originWarehouseId,
      consigneeOrganizationId,
      streamSeq: index + 1,
      events: [...(current?.events ?? []), { eventId, trackingEventId }],
    };
  }, null);
}

/** Stage both writes under the same lock. A gap or replay stages neither. */
export async function withShipmentCursor<T>(
  tx: ExtendedPrismaClient,
  scope: ShipmentScope,
  work: (cursor: ShipmentCursorTransaction) => Promise<T>,
  save: (audit: IntentInput, dispatch?: IntentInput) => Promise<void>,
): Promise<T> {
  const current = await lockCursor(tx, scope);
  let audit: IntentInput | undefined;
  let dispatch: IntentInput | undefined;
  const result = await work({
    current,
    async advance(next, source) {
      if (
        audit ||
        next.organizationId !== scope.organizationId ||
        next.shipmentId !== scope.shipmentId ||
        next.streamSeq !== (current?.streamSeq ?? 0) + 1
      ) {
        throw RastaError.internal('Shipment advance outside locked stream');
      }
      audit = receipt(next, source);
    },
    async stageDispatch({ channel, intent }) {
      if (
        !audit ||
        dispatch ||
        channel !== 'IN_APP' ||
        intent.ruleKey !== SHIPMENT_DISPATCHED_RULE.ruleKey ||
        intent.organizationId !== audit.contextData.consigneeOrganizationId ||
        intent.sourceEventId !== audit.contextData.eventId ||
        intent.sourceEventName !== audit.sourceEventName ||
        intent.sourceStreamSeq !== audit.sourceStreamSeq ||
        intent.subjectId !== scope.shipmentId
      ) {
        throw RastaError.internal('Shipment dispatch outside locked stream');
      }
      dispatch = intent;
    },
  });
  if (audit) {
    if ((audit.sourceEventName === SHIPMENT_DISPATCHED_RULE.eventName) !== Boolean(dispatch)) {
      throw RastaError.internal('Shipment receipt and dispatch disagree');
    }
    await save(audit, dispatch);
  }
  return result;
}
