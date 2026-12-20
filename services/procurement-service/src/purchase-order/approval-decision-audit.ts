import {
  PROCUREMENT_APPROVAL_EVENTS,
  PURCHASE_ORDER_APPROVAL_AGGREGATE,
  purchaseOrderApprovalDecisionPayloadSchema,
} from '@rasta/contracts';
import {
  allocateStreamSeqSql,
  buildOutboxRow,
  currentActor,
  getContext,
  RastaError,
  runUnscoped,
} from '@rasta/nest-common';
import { PROCUREMENT_TOPIC, SERVICE_NAME, type ProcurementEnv } from '../config/env';
import type { ApprovalDependencies } from './approval-command';

/** ADR-070 §§6,9. Step audit is separate from the final issuance event.
 * ApprovalCommand verifies the buyer and RFQ against the locked round before recording
 * the step. The signed tenant is the authority, which may differ from the buyer. */
export function createEnqueueDecisionAudit(
  env: Pick<ProcurementEnv, 'SERVICE_VERSION'>,
): ApprovalDependencies['enqueueAudit'] {
  return async (tx, audit): Promise<void> => {
    const { organizationId, requestId, correlationId } = getContext();
    const actor = currentActor({ requirePlatformUserId: true });
    const parsed = purchaseOrderApprovalDecisionPayloadSchema.safeParse({
      action: 'DECIDED',
      ...audit,
    });
    if (
      !parsed.success ||
      parsed.data.authorityOrganizationId !== organizationId ||
      parsed.data.actorId !== actor.userId ||
      parsed.data.requestId !== requestId ||
      parsed.data.correlationId !== correlationId
    ) {
      throw RastaError.internal('Invalid purchase order approval decision evidence');
    }

    const evidence = parsed.data;
    const streamKey = evidence.rfqId;
    try {
      const streamSeq = await allocateStreamSeqSql(tx, PROCUREMENT_TOPIC, streamKey);
      const row = buildOutboxRow(
        {
          aggregateType: PURCHASE_ORDER_APPROVAL_AGGREGATE,
          aggregateId: evidence.approvalId,
          eventName: PROCUREMENT_APPROVAL_EVENTS.PURCHASE_ORDER_APPROVAL_ACTION,
          topic: PROCUREMENT_TOPIC,
          organizationId: evidence.organizationId,
          partitionKey: streamKey,
          streamKey,
          streamSeq,
          occurredAt: new Date(evidence.decidedAt),
          payload: evidence,
        },
        { producer: SERVICE_NAME, producerVersion: env.SERVICE_VERSION },
      );
      await runUnscoped('outbox organizationId is the buyer verified under the RFQ lock', () =>
        tx.outboxMessage.create({ data: { ...row, payload: row.payload as object } }),
      );
    } catch {
      throw RastaError.internal('Could not enqueue purchase order approval decision audit');
    }
  };
}
