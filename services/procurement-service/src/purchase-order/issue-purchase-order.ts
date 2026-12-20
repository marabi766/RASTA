import { isDeepStrictEqual } from 'node:util';
import { isoDateTime } from '@rasta/contracts';
import {
  allocateStreamSeqSql,
  buildOutboxRow,
  currentActor,
  getContext,
  RastaError,
  runUnscoped,
} from '@rasta/nest-common';
import { ulid } from 'ulid';
import { z } from 'zod';
import { PROCUREMENT_TOPIC, SERVICE_NAME, type ProcurementEnv } from '../config/env';
import type { ApprovalDependencies } from './approval-command';
import { approvalPreviewSchema } from './approval-preview';

const ACCESS = 'ADR-070 §6: buyer scoped by locked RFQ and final signed authority decision';
const issuedSchema = approvalPreviewSchema
  .pick({
    rfqId: true,
    supplierOrganizationId: true,
    quotationId: true,
    quantity: true,
  })
  .extend({
    purchaseOrderId: z.string().regex(/^PO_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
    approvalRequestId: z.string().regex(/^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
    issuedAt: z.string().check(isoDateTime()),
  });

/** ADR-070 §§6,9. The decision, award, private lines, audit, event and replay
 * receipt share the caller's transaction. Never mutate the sealed bids. */
export function createIssuePurchaseOrder(
  env: Pick<ProcurementEnv, 'SERVICE_VERSION'>,
): ApprovalDependencies['issue'] {
  return async (tx, scope, evidence, final): Promise<void> => {
    const { organizationId, rfqId, id, authorityOrganizationId, currentStepOrder } = scope;
    const { round, qualifiedIds, standingAsOf, evaluatedAt } = evidence;
    const { terms } = round;
    const { quotationId, supplierOrganizationId, quantity } = terms;
    const { requestId, correlationId, organizationId: authority } = getContext();
    const actor = currentActor({ requirePlatformUserId: true });
    const purchaseOrderId = 'PO_' + ulid();
    const issuedAt = final.step.decidedAt;
    const payload = issuedSchema.safeParse({
      purchaseOrderId,
      rfqId,
      quotationId,
      supplierOrganizationId,
      quantity,
      approvalRequestId: id,
      issuedAt,
    });
    if (
      typeof tx.$transaction === 'function' ||
      !payload.success ||
      authority !== authorityOrganizationId ||
      !isDeepStrictEqual(actor, final.step.actor) ||
      final.step.stepOrder !== currentStepOrder ||
      final.step.decision !== 'APPROVED' ||
      round.id !== id ||
      terms.organizationId !== organizationId ||
      terms.rfqId !== rfqId ||
      !qualifiedIds.includes(quotationId) ||
      new Set(qualifiedIds).size !== qualifiedIds.length
    )
      throw RastaError.internal('Invalid final approval evidence');

    try {
      // Only a matching unconsumed grant can feed the award. Every dependent
      // insert must succeed before the final row count allows a commit.
      const written = await runUnscoped(
        ACCESS,
        () => tx.$executeRaw`
        WITH consumed AS (
          UPDATE purchase_order_approval_request r SET status = 'CONSUMED'
          WHERE r.organization_id = ${organizationId} AND r.rfq_id = ${rfqId} AND r.id = ${id}
            AND r.status = 'APPROVED' AND r.current_step_order IS NULL
            AND r.quotation_id = ${quotationId} AND r.terms = ${JSON.stringify(terms)}::jsonb
            AND EXISTS (
              SELECT 1 FROM purchase_order_approval_decision d
              WHERE d.organization_id = r.organization_id AND d.rfq_id = r.rfq_id
                AND d.approval_id = r.id AND d.step_order = ${currentStepOrder}
                AND d.decision = 'APPROVED' AND d.authority_organization_id = ${authority}
                AND d.actor = ${JSON.stringify(actor)}::jsonb AND d.request_id = ${requestId}
                AND d.correlation_id = ${correlationId} AND d.decided_at = ${issuedAt}::timestamptz)
          RETURNING r.organization_id, r.rfq_id
        ), awarded AS (
          UPDATE rfq f SET status = 'AWARDED', version = f.version + 1, updated_at = ${issuedAt}::timestamptz
          FROM consumed c WHERE f.organization_id = c.organization_id AND f.id = c.rfq_id
            AND f.status = 'EVALUATED' AND f.version = ${terms.rfqVersion}
            AND f.total_quantity = ${quantity} AND f.updated_at = ${evaluatedAt}
          RETURNING f.organization_id, f.id
        ), issued AS (
          INSERT INTO purchase_order (organization_id, id, rfq_id, approval_request_id,
            quotation_id, supplier_organization_id, status, amount_minor, evaluated_at, issued_at,
            issued_by, request_id, correlation_id, read_purpose)
          SELECT organization_id, ${purchaseOrderId}, id, ${id}, ${quotationId}, ${supplierOrganizationId},
            'ISSUED', ${BigInt(terms.amountMinor)}, ${evaluatedAt}, ${issuedAt}::timestamptz,
            ${actor.userId}, ${requestId}, ${correlationId}, 'ISSUE_PURCHASE_ORDER'
          FROM awarded RETURNING organization_id, id, rfq_id
        ), line AS (
          INSERT INTO purchase_order_line (organization_id, purchase_order_id, quantity, unit_price_minor)
          SELECT organization_id, id, ${quantity}, ${BigInt(terms.unitPriceMinor)} FROM issued RETURNING 1
        ), outcomes AS (
          INSERT INTO purchase_order_quotation_result (organization_id, purchase_order_id, quotation_id, status)
          SELECT i.organization_id, i.id, q.id,
            CASE WHEN q.id = ${quotationId} THEN 'SELECTED' ELSE 'NOT_SELECTED' END
          FROM issued i JOIN quotation q ON q.organization_id = i.organization_id AND q.rfq_id = i.rfq_id
          WHERE q.id = ANY(${qualifiedIds}::text[]) AND q.status = 'SUBMITTED' AND q.withdrawn_at IS NULL
          RETURNING 1
        )
        INSERT INTO purchase_order_standing_check (organization_id, purchase_order_id, supplier_organization_id, as_of)
        SELECT organization_id, id, ${supplierOrganizationId}, ${standingAsOf}::timestamptz FROM issued
        WHERE (SELECT count(*) FROM line) = 1 AND (SELECT count(*) FROM outcomes) = ${qualifiedIds.length}`,
      );
      if (written !== 1) throw new RastaError('CONFLICT', 'Purchase order approval changed');

      const streamSeq = await allocateStreamSeqSql(tx, PROCUREMENT_TOPIC, purchaseOrderId);
      const row = buildOutboxRow(
        {
          aggregateType: 'PurchaseOrder',
          aggregateId: purchaseOrderId,
          eventName: 'PURCHASE_ORDER_ISSUED',
          topic: PROCUREMENT_TOPIC,
          organizationId,
          partitionKey: purchaseOrderId,
          streamKey: purchaseOrderId,
          streamSeq,
          occurredAt: new Date(issuedAt),
          payload: payload.data,
        },
        { producer: SERVICE_NAME, producerVersion: env.SERVICE_VERSION },
      );
      await runUnscoped(ACCESS, () =>
        tx.outboxMessage.create({ data: { ...row, payload: row.payload as object } }),
      );
    } catch (error) {
      if (error instanceof RastaError && error.code === 'CONFLICT') throw error;
      throw RastaError.internal('Could not issue purchase order');
    }
  };
}
