import { ERROR_CODES, purchaseOrderApprovalActionPayloadSchema } from '@rasta/contracts';
import {
  allocateStreamSeqSql,
  buildOutboxRow,
  currentActor,
  getContext,
  RastaError,
  runUnscoped,
} from '@rasta/nest-common';
import { z } from 'zod';
import { PROCUREMENT_TOPIC, SERVICE_NAME, type ProcurementEnv } from '../config/env';
import type { ApprovalDependencies } from './approval-command';
import type { ApproverInboxDependencies } from './approver-inbox';

type Dependencies = Pick<ApprovalDependencies, 'prisma' | 'clock'> & {
  env: Pick<ProcurementEnv, 'SERVICE_VERSION'>;
};
type Callbacks = Pick<ApprovalDependencies, 'auditRefusal'> &
  Pick<ApproverInboxDependencies, 'auditInboxRefusal'>;
type InboxAttempt = Parameters<Callbacks['auditInboxRefusal']>[0];

const DENIED = 'PURCHASE_ORDER_APPROVAL_DENIED';
const request = purchaseOrderApprovalActionPayloadSchema.shape;
const refusalEvidence = z.strictObject({
  action: z.enum(['DECISION', 'INBOX']),
  organizationId: request.organizationId,
  actorId: request.actorId,
  requestId: request.requestId,
  correlationId: request.correlationId,
  refusalCode: z.enum(ERROR_CODES),
});

/** ADR-070 §§6,9. A refused attempt establishes no ownership of the supplied ID.
 * Keep it off the buyer's stream, even when a decision reached the RFQ lock.
 * Register this separate event before enabling the approval routes. */
export function createApprovalRefusalAudit({ prisma, clock, env }: Dependencies): Callbacks {
  async function persist(code: RastaError['code'], inbox?: InboxAttempt): Promise<void> {
    try {
      const context = getContext();
      const { organizationId, requestId, correlationId } = context;
      const { userId } = currentActor({ requirePlatformUserId: true });
      if (
        inbox &&
        (inbox.organizationId !== organizationId ||
          inbox.userId !== userId ||
          inbox.requestId !== requestId ||
          inbox.correlationId !== correlationId)
      ) {
        throw RastaError.internal('Approval inbox caller mismatch');
      }
      const payload = refusalEvidence.parse({
        action: inbox ? 'INBOX' : 'DECISION',
        organizationId,
        actorId: userId,
        requestId,
        correlationId,
        refusalCode: code,
      });
      const authority = payload.organizationId;
      // The command or read transaction has already unwound. Commit evidence independently.
      await prisma.transaction(async (tx) => {
        const occurredAt = await clock.now(tx);
        const streamSeq = await allocateStreamSeqSql(tx, PROCUREMENT_TOPIC, authority);
        // buildOutboxRow also takes actor and correlation from the ambient request.
        if (getContext() !== context) throw RastaError.internal('Approval audit context changed');
        const row = buildOutboxRow(
          {
            aggregateType: 'Organization',
            aggregateId: authority,
            eventName: DENIED,
            topic: PROCUREMENT_TOPIC,
            organizationId: authority,
            partitionKey: authority,
            streamKey: authority,
            streamSeq,
            occurredAt,
            payload,
          },
          { producer: SERVICE_NAME, producerVersion: env.SERVICE_VERSION },
        );
        await runUnscoped('outbox organizationId is the signed approval authority', () =>
          tx.outboxMessage.create({ data: { ...row, payload: row.payload as object } }),
        );
      });
    } catch {
      throw RastaError.internal('Could not audit purchase order approval refusal');
    }
  }

  return {
    auditRefusal: (_approvalId, code) => persist(code),
    auditInboxRefusal: (event) => persist(event.code, event),
  };
}
