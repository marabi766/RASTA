import { isoDateTime, organizationIdSchema } from '@rasta/contracts';
import {
  allocateStreamSeqSql,
  buildOutboxRow,
  currentActor,
  getContext,
  isWellFormedCorrelationId,
  RastaError,
  runUnscoped,
} from '@rasta/nest-common';
import { z } from 'zod';
import { PROCUREMENT_TOPIC, SERVICE_NAME, type ProcurementEnv } from '../config/env';
import { openingId } from '../rfq/opening.dto';
import type { EnqueueRequestAudit } from './approval-request';

const EVENT_NAME = 'PURCHASE_ORDER_APPROVAL_ACTION';
const AGGREGATE_TYPE = 'PurchaseOrderApprovalRequest';
const requestIdentifier = z.string().refine(isWellFormedCorrelationId);

// ADR-070 §9. Keep the frozen terms, policy, supplier and requester claims off the wire.
const requestEvidence = z.strictObject({
  action: z.literal('REQUESTED'),
  organizationId: organizationIdSchema,
  rfqId: openingId,
  approvalId: z.string().regex(/^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  // A verified rasta_uid can also be a short platform identifier.
  actorId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  requestedAt: z.string().check(isoDateTime({ offset: false })),
  requestId: requestIdentifier,
  correlationId: requestIdentifier,
});

/** Use the request writer's transaction for both stream allocation and enqueue. */
export function createEnqueueRequestAudit(
  env: Pick<ProcurementEnv, 'SERVICE_VERSION'>,
): EnqueueRequestAudit {
  return async (tx, audit): Promise<void> => {
    const { organizationId, requestId, correlationId } = getContext();
    const actor = currentActor({ requirePlatformUserId: true });
    const parsed = requestEvidence.safeParse(audit);
    if (
      !parsed.success ||
      parsed.data.organizationId !== organizationId ||
      parsed.data.actorId !== actor.userId ||
      parsed.data.requestId !== requestId ||
      parsed.data.correlationId !== correlationId
    ) {
      throw RastaError.internal('Invalid purchase order approval evidence');
    }

    const payload = parsed.data;
    // The order does not exist yet. Sequence the request with its locked RFQ.
    const streamKey = payload.rfqId;
    try {
      const streamSeq = await allocateStreamSeqSql(tx, PROCUREMENT_TOPIC, streamKey);
      const row = buildOutboxRow(
        {
          aggregateType: AGGREGATE_TYPE,
          aggregateId: payload.approvalId,
          eventName: EVENT_NAME,
          topic: PROCUREMENT_TOPIC,
          organizationId,
          partitionKey: streamKey,
          streamKey,
          streamSeq,
          occurredAt: new Date(payload.requestedAt),
          payload,
        },
        { producer: SERVICE_NAME, producerVersion: env.SERVICE_VERSION },
      );
      await runUnscoped('outbox infrastructure carries the verified tenant in organizationId', () =>
        tx.outboxMessage.create({ data: { ...row, payload: row.payload as object } }),
      );
    } catch {
      throw RastaError.internal('Could not enqueue purchase order approval audit');
    }
  };
}
