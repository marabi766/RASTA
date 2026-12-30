import { eventEnvelopeSchema } from '@rasta/contracts';
import { tryGetContext } from '@rasta/nest-common';
import { z } from 'zod';
import type { ProvinceProfileInput } from '../config/province-profile';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import {
  matchesReservedPoints,
  verifyPurchaseCompletion,
  type PurchasePointsReader,
} from './purchase-points';
import { lockedPurchaseReader, lockPurchaseSubject } from './purchase-reservation';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';
import { frozenRuleIdSchema } from './purchase-reversal';
import { purchaseSnapshotReader } from './purchase-snapshot';

const retainedDetail = z.object({
  ruleId: frozenRuleIdSchema,
  points: z.int().positive(),
  periodKey: z.string().min(1),
  compensationPoints: z.int().negative().nullable(),
  granted: z.boolean(),
  grantMatches: z.boolean(),
});

type ReservationEvidence =
  | 'DISABLED'
  | 'SOURCE_UNCONFIRMED'
  | 'UPSTREAM_UNAVAILABLE'
  | 'ALREADY_GRANTED'
  | 'ALREADY_COMPENSATED'
  | {
      status: 'RESERVATION_VERIFIED';
      organizationId: string;
      triggerEvent: 'ORDER_COMPLETED';
      sourceReference: string;
      eventId: string;
      correlationId: string;
      userId: string;
      transactionId: string;
      settlementId: string;
      occurredAt: string;
      ruleId: string;
      points: number;
      periodKey: string;
    };

/**
 * Internal read prerequisite only. The links are valid under these locks and
 * identify the original completion for a mandatory same-transaction audit.
 * They cannot prove that a later refund will be reconciled (Q-76) or authorize
 * posting. A return, a pending case or any applied amount blocks recovery.
 */
export async function inspectPurchaseReservationInTransaction(
  tx: ExtendedPrismaClient,
  event: unknown,
  ruleId: string,
  dependencies: {
    marketplace: Pick<PurchasePointsReader, 'order'>;
    platformOrganizationId: string;
    profile: ProvinceProfileInput;
  },
  asOf: Date,
): Promise<ReservationEvidence> {
  const caller = tryGetContext();
  const envelope = eventEnvelopeSchema.safeParse(event);
  if (
    !envelope.success ||
    !canAccessPurchaseReservation(envelope.data.tenantId) ||
    caller?.userId !== undefined ||
    !caller?.correlationId?.trim() ||
    caller.correlationId !== envelope.data.correlationId ||
    !envelope.data.eventId.trim() ||
    !frozenRuleIdSchema.safeParse(ruleId).success ||
    typeof tx.$transaction === 'function'
  )
    return 'SOURCE_UNCONFIRMED';

  const { eventId, correlationId } = envelope.data;
  try {
    const verified = await verifyPurchaseCompletion(
      envelope.data,
      dependencies.profile,
      lockedPurchaseReader(tx, dependencies.marketplace, dependencies.platformOrganizationId),
    );
    if ('reason' in verified)
      return verified.reason === 'DISABLED' || verified.reason === 'UPSTREAM_UNAVAILABLE'
        ? verified.reason
        : 'SOURCE_UNCONFIRMED';

    const { source, userId, at, transactionId, payload } = verified;
    const { organizationId, triggerEvent, sourceReference } = source;
    if (!(await lockPurchaseSubject(tx, organizationId, userId))) return 'SOURCE_UNCONFIRMED';

    // Rule IDs are immutable versions. A new matching rule or another event
    // for the same order cannot take over an earlier evaluation.
    const rows = await tx.$queryRaw<unknown[]>`
      SELECT d.rule_id AS "ruleId", d.points, d.period_key AS "periodKey",
             c.compensation_points AS "compensationPoints", g.id IS NOT NULL AS granted,
             (g.id IS NULL OR (g.user_id = e.subject_user_id AND g.trigger_event = e.trigger_event
               AND g.occurred_at = e.occurred_at AND g.period_key = d.period_key AND g.points = d.points
               AND NOT g.monetised AND g.credit_amount_minor = 0 AND g.currency = 'IRR'
               AND g.journal_id IS NULL)) AS "grantMatches"
        FROM reward_source_evaluation e
        JOIN reward_purchase_reservation_detail d
          ON d.organization_id = e.organization_id AND d.trigger_event = e.trigger_event
         AND d.source_reference = e.source_reference AND d.rule_id = ${ruleId}
        LEFT JOIN reward_purchase_reservation_compensation_detail c
          ON c.organization_id = d.organization_id AND c.trigger_event = d.trigger_event
         AND c.source_reference = d.source_reference AND c.rule_id = d.rule_id
        LEFT JOIN reward g
          ON g.organization_id = d.organization_id AND g.source_reference = d.source_reference
         AND g.rule_id = d.rule_id
       WHERE e.organization_id = ${organizationId} AND e.trigger_event = ${triggerEvent}
         AND e.source_reference = ${sourceReference} AND e.origin = 'EVENT' AND e.outcome = 'EVALUATED'
         AND e.event_id = ${eventId} AND e.subject_user_id = ${userId} AND e.occurred_at = ${at}
         AND d.rule_id = ANY(e.rule_ids)
         AND (
           SELECT count(*) = cardinality(e.rule_ids)
              AND bool_and((sibling.rule_id = ANY(e.rule_ids)) IS TRUE)
             FROM reward_purchase_reservation_detail sibling
            WHERE sibling.organization_id = e.organization_id AND sibling.trigger_event = e.trigger_event
              AND sibling.source_reference = e.source_reference
         )
    `;
    const parsed = retainedDetail.safeParse(rows[0]);
    if (rows.length !== 1 || !parsed.success) return 'SOURCE_UNCONFIRMED';
    const detail = parsed.data;
    if (detail.ruleId !== ruleId || !detail.grantMatches) return 'SOURCE_UNCONFIRMED';
    // Terminal outcomes precede any cap calculation, including a partial offset.
    if (detail.compensationPoints !== null)
      return detail.compensationPoints < -detail.points
        ? 'SOURCE_UNCONFIRMED'
        : 'ALREADY_COMPENSATED';
    if (detail.granted) return 'ALREADY_GRANTED';

    const state = await purchaseSnapshotReader(tx, ruleId)(source, userId, at);
    if (!state || !matchesReservedPoints(verified, state, detail, asOf))
      return 'SOURCE_UNCONFIRMED';
    return {
      status: 'RESERVATION_VERIFIED',
      ...source,
      eventId,
      correlationId,
      userId,
      transactionId,
      settlementId: payload.settlementId,
      occurredAt: at.toISOString(),
      ruleId,
      points: detail.points,
      periodKey: detail.periodKey,
    };
  } catch {
    // Never propagate owner responses or database values into consumer errors.
    return 'UPSTREAM_UNAVAILABLE';
  }
}
