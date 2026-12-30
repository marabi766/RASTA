import {
  ID_PREFIXES,
  organizationIdSchema,
  prefixedIdSchema,
  userIdSchema,
} from '@rasta/contracts';
import { z } from 'zod';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { lockRewardConfiguration } from './configuration-lock';
import { createRewardRuleSchema, PURCHASE_TRIGGER } from './dto';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';
import {
  frozenRuleIdSchema,
  readPurchaseCompensationGrants,
  readPurchaseReversalCase,
  reversalIdSchema,
} from './purchase-reversal';

export const compensationRequest = z
  .strictObject({
    organizationId: organizationIdSchema,
    reversalId: reversalIdSchema,
  })
  .refine(({ organizationId }) => canAccessPurchaseReservation(organizationId));

const grantSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.reward),
  userId: userIdSchema,
  ruleId: frozenRuleIdSchema,
  points: createRewardRuleSchema.shape.points,
});
type Grant = z.output<typeof grantSchema>;
export type PurchaseCompensationRequest = z.output<typeof compensationRequest>;
export type VerifiedPartialRefund = PurchaseCompensationRequest & {
  status: 'PARTIALLY_APPLIED';
};
type Plan = PurchaseCompensationRequest & {
  orderId: string;
  settlementId: string;
  userId: string;
  grants: Grant[];
  points: number;
};
type NoChange = 'SOURCE_UNCONFIRMED' | 'PARTIALLY_APPLIED' | 'NO_GRANTS' | 'ALREADY_COMPENSATED';
export type PurchaseCompensationTransactionResult = NoChange | 'DISABLED' | 'COMPENSATED';
export type PurchaseCompensationResult =
  PurchaseCompensationTransactionResult | 'UPSTREAM_UNAVAILABLE';

export type PurchaseCompensationEntry = Plan & {
  actor: string;
  correlationId: string;
  occurredAt: string;
  totalPoints: number;
  previousLevelId: string | null;
  levelId: string | null;
};
export type PurchaseCompensationEffect = NoChange | PurchaseCompensationEntry;

/** Legacy recovery fixtures supply their own transactional audit writer. */
export type PurchaseCompensationAudit = (
  tx: ExtendedPrismaClient,
  entry: PurchaseCompensationEntry,
) => Promise<number>;

type Link = {
  id: string;
  ruleCount: number | null;
  reservedPoints: number | null;
  compensationPoints: number | null;
};

/** Only economic's own settlement records can establish reversal coverage.
 * Serialize with posting and sibling cases, then re-read all evidence under
 * READ COMMITTED. No order, member, points or refund amount comes from a claim. */
export async function lockPurchaseCompensation(
  tx: ExtendedPrismaClient,
  { organizationId, reversalId }: PurchaseCompensationRequest,
  platformOrganizationId: string | undefined,
): Promise<Plan | VerifiedPartialRefund | NoChange> {
  if (!canAccessPurchaseReservation(organizationId) || typeof tx.$transaction === 'function')
    return 'SOURCE_UNCONFIRMED';
  await lockRewardConfiguration(tx, 'read');
  const locks = await tx.$queryRaw<{ orderId: string; settlementId: string }[]>`
    SELECT t.source_reference AS "orderId", s.id AS "settlementId"
      FROM "transaction" t
      JOIN settlement s ON s.transaction_id = t.id AND s.organization_id = ${organizationId}
      JOIN settlement_reversal r ON r.settlement_id = s.id AND r.transaction_id = t.id
       AND r.organization_id = ${organizationId}
     WHERE t.organization_id = ${organizationId} AND r.id = ${reversalId} AND r.status = 'APPLIED'
     FOR UPDATE OF t, s
  `;
  if (locks.length !== 1) return 'SOURCE_UNCONFIRMED';
  const target = await readPurchaseReversalCase(tx, organizationId, reversalId);
  if (
    target?.status !== 'APPLIED' ||
    target.orderId !== locks[0]?.orderId ||
    target.settlementId !== locks[0]?.settlementId
  )
    return 'SOURCE_UNCONFIRMED';

  const { orderId, settlementId } = target;
  // Grants carry the order key alone. A second eligible settlement for that
  // key makes attribution ambiguous, even if the case has a unique ID.
  const snapshot = await readPurchaseCompensationGrants(
    tx,
    organizationId,
    orderId,
    platformOrganizationId,
  );
  const partial = snapshot?.status === 'PARTIALLY_APPLIED';
  if (!snapshot || (!partial && snapshot.status !== 'APPLIED')) return 'SOURCE_UNCONFIRMED';
  // Keep incomplete coverage deferred. Only attest to a settled case with
  // verified, uncompensated grants and no outstanding sibling decision.
  if (snapshot.hasPendingCase) return partial ? 'PARTIALLY_APPLIED' : 'SOURCE_UNCONFIRMED';

  // Start with ALL order grants. An ineligible row omitted by the points-only
  // reader, a changed owner, or a stale period must block the whole correction.
  const links = await tx.$queryRaw<Link[]>`
    SELECT g.id, cardinality(e.rule_ids) AS "ruleCount", d.points AS "reservedPoints",
           c.compensation_points AS "compensationPoints"
      FROM reward g
      LEFT JOIN reward_source_evaluation e
        ON e.organization_id = g.organization_id AND e.trigger_event = g.trigger_event
       AND e.source_reference = g.source_reference AND e.subject_user_id = g.user_id
       AND e.occurred_at = g.occurred_at AND g.rule_id = ANY(e.rule_ids)
       AND e.origin = 'EVENT' AND e.outcome = 'EVALUATED'
      LEFT JOIN reward_purchase_reservation_detail d
        ON d.organization_id = e.organization_id AND d.trigger_event = e.trigger_event
       AND d.source_reference = e.source_reference AND d.rule_id = g.rule_id
       AND d.period_key = g.period_key AND d.points = g.points
      LEFT JOIN reward_purchase_reservation_compensation_detail c
        ON c.organization_id = d.organization_id AND c.trigger_event = d.trigger_event
       AND c.source_reference = d.source_reference AND c.rule_id = d.rule_id
     WHERE g.organization_id = ${organizationId} AND g.trigger_event = ${PURCHASE_TRIGGER}
       AND g.source_reference = ${orderId}
  `;
  const byId = new Map(links.map((link) => [link.id, link]));
  if (links.length !== snapshot.grants.length || byId.size !== links.length)
    return 'SOURCE_UNCONFIRMED';
  if (!links.length) return partial ? 'PARTIALLY_APPLIED' : 'NO_GRANTS';

  const evaluation = snapshot.evaluation;
  if (!evaluation || !userIdSchema.safeParse(evaluation.userId).success)
    return 'SOURCE_UNCONFIRMED';
  const frozen = new Map(evaluation.rules.map((rule) => [rule.ruleId, rule.reservedPoints]));
  if (
    frozen.size !== evaluation.rules.length ||
    evaluation.rules.some(
      (rule) =>
        !grantSchema.shape.ruleId.safeParse(rule.ruleId).success ||
        !grantSchema.shape.points.safeParse(rule.reservedPoints).success,
    )
  )
    return 'SOURCE_UNCONFIRMED';

  const grants: Grant[] = [];
  let points = 0;
  for (const row of snapshot.grants) {
    const grant = grantSchema.safeParse(row);
    const link = byId.get(row.id);
    if (
      !grant.success ||
      grant.data.userId !== evaluation.userId ||
      link?.ruleCount !== frozen.size ||
      link.reservedPoints !== grant.data.points ||
      frozen.get(grant.data.ruleId) !== grant.data.points
    )
      return 'SOURCE_UNCONFIRMED';
    if (!partial && link.compensationPoints === -grant.data.points) continue;
    if (link.compensationPoints !== null) return 'SOURCE_UNCONFIRMED';
    grants.push(grant.data);
    points += grant.data.points;
  }
  if (!grants.length) return 'ALREADY_COMPENSATED';
  if (!Number.isSafeInteger(points)) return 'SOURCE_UNCONFIRMED';
  if (partial) return { organizationId, reversalId, status: 'PARTIALLY_APPLIED' };
  return {
    organizationId,
    reversalId,
    orderId,
    settlementId,
    userId: evaluation.userId,
    grants,
    points,
  };
}
