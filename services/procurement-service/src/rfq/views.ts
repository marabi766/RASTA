import { RastaError } from '@rasta/nest-common';
import { MAX_INVITEES_LIMIT } from '../config/env';
import type { RfqCriterion } from '../generated/prisma';
import type { RfqStateName } from './rfq.state-machine';
import { criteriaDigest, MAX_CRITERIA, type Criterion, type RfqView } from './dto';
import type { RfqRecord } from './rfq.repository';

/** Which side reads an RFQ: what the view shows follows from it (ADR-070 § 10). */
export type RfqSide = 'BUYER' | 'SUPPLIER';

export function toCriterionView(row: RfqCriterion): Criterion {
  return {
    code: row.code,
    label: row.label,
    weightBp: row.weightBp,
    scoringMethod: row.scoringMethod as Criterion['scoringMethod'],
    maxScore: row.maxScore,
  };
}

/** Authenticate the complete list in issue order, including the scope omitted from the digest. */
export function matchesIssuedCriteria(
  rfq: Pick<RfqRecord['rfq'], 'id' | 'organizationId' | 'criteriaCount' | 'criteriaDigest'>,
  criteria: RfqRecord['criteria'],
): boolean {
  return (
    criteria.length > 0 &&
    criteria.length <= MAX_CRITERIA &&
    criteria.length === rfq.criteriaCount &&
    criteria.every(
      (row, index) =>
        row.organizationId === rfq.organizationId &&
        row.rfqId === rfq.id &&
        row.position === index + 1,
    ) &&
    criteriaDigest(criteria.map(toCriterionView)) === rfq.criteriaDigest
  );
}

/**
 * The RFQ as `side` reads it. The buyer sees whom it invited and why it cancelled; an invited
 * supplier sees what it is asked to quote for — the product, the total quantity, the criteria and
 * the deadline — never the other invitees, nor who registered the demands.
 */
export function toRfqView(record: RfqRecord, side: RfqSide): RfqView {
  const { rfq } = record;
  // The repository reads in issue order. Verify exactly what both sides will see.
  const criteria = record.criteria.map(toCriterionView);
  if (criteria.length === 0 || criteriaDigest(criteria) !== rfq.criteriaDigest) {
    throw RastaError.internal('RFQ criteria are inconsistent');
  }

  const view: RfqView = {
    id: rfq.id,
    organizationId: rfq.organizationId,
    aggregationId: rfq.aggregationId,
    productId: rfq.productId,
    totalQuantity: rfq.totalQuantity,
    status: rfq.status as RfqStateName,
    procurementNature: rfq.procurementNature as RfqView['procurementNature'],
    quotationClosingAt: rfq.quotationClosingAt.toISOString(),
    criteria,
    criteriaDigest: rfq.criteriaDigest,
    issuedAt: rfq.issuedAt.toISOString(),
    closedAt: rfq.closedAt?.toISOString() ?? null,
    cancelledAt: rfq.cancelledAt?.toISOString() ?? null,
    cancelReasonCode: (rfq.cancelReasonCode as RfqView['cancelReasonCode']) ?? null,
    version: rfq.version,
  };
  if (side !== 'BUYER') return view;
  return {
    ...view,
    invitedSupplierOrganizationIds: invitedIds(record),
    cancelReason: rfq.cancelReason ?? null,
  };
}

function invitedIds({ rfq, invitations }: RfqRecord): string[] {
  if (
    !invitations ||
    invitations.length === 0 ||
    invitations.length > MAX_INVITEES_LIMIT ||
    invitations.length !== rfq.invitationCount
  ) {
    throw RastaError.internal('RFQ invitations are inconsistent');
  }

  const ids = new Set<string>();
  for (const row of invitations) {
    const id = row.supplierOrganizationId;
    if (
      row.organizationId !== rfq.organizationId ||
      row.rfqId !== rfq.id ||
      !id?.trim() ||
      id === rfq.organizationId ||
      ids.has(id)
    ) {
      throw RastaError.internal('RFQ invitations are inconsistent');
    }
    ids.add(id);
  }
  return [...ids];
}
