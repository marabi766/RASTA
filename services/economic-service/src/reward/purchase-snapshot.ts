import { getOrganizationId } from '@rasta/nest-common';
import { Prisma } from '../generated/prisma';
import type { PurchasePointsReader } from './purchase-points';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';
import { isoWeekWindow, periodKeyFor, type RewardRuleView } from './rule-engine';

type SnapshotRow = {
  cutoverAt: Date;
  evaluated: boolean;
} & (
  | { id: null }
  | (RewardRuleView & {
      historyId: bigint;
      effectiveAt: Date;
      used: bigint;
      reservations: bigint;
    })
);

/**
 * Read grants and outstanding evaluations in one MVCC snapshot so a concurrent
 * grant cannot be missed or counted twice. Only the reservation caller locks.
 */
export function purchaseSnapshotReader(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  retainedRuleId?: string,
): PurchasePointsReader['snapshot'] {
  return async ({ organizationId, triggerEvent, sourceReference }, userId, at) => {
    if (
      !organizationId ||
      getOrganizationId() !== organizationId ||
      (retainedRuleId !== undefined && !canAccessPurchaseReservation(organizationId)) ||
      !sourceReference ||
      !userId ||
      triggerEvent !== 'ORDER_COMPLETED'
    )
      return null;

    // Match RewardService.pointsInPeriod, including ambiguous legacy week keys.
    const { start, end, legacyKeys } = isoWeekWindow(at);
    // On a retained read a later reservation may already be clipped. Count
    // its actual points and fail closed at the cap if its detail is absent.
    const outstanding =
      retainedRuleId === undefined
        ? Prisma.sql`SELECT count(*) FROM reward_source_evaluation e`
        : Prisma.sql`SELECT COALESCE(SUM(COALESCE(d.points, r.period_cap)), 0)
                     FROM reward_source_evaluation e
                     LEFT JOIN reward_purchase_reservation_detail d
                       ON d.organization_id = e.organization_id AND d.trigger_event = e.trigger_event
                      AND d.source_reference = e.source_reference AND d.rule_id = r.id`;
    const selection =
      retainedRuleId === undefined
        ? Prisma.sql`NOT s.evaluated`
        : Prisma.sql`s.evaluated AND r.id = ${retainedRuleId}`;
    const rows = await db.$queryRaw<SnapshotRow[]>`
      WITH source_state AS (
        SELECT c.cutover_at AS "cutoverAt", EXISTS (
          SELECT 1 FROM reward_source_evaluation e
           WHERE e.organization_id = ${organizationId} AND e.trigger_event = ${triggerEvent}
             AND e.source_reference = ${sourceReference}
        ) AS evaluated
        FROM reward_evaluation_cutover c WHERE c.singleton
      )
      SELECT s.*, candidate.*
        FROM source_state s
        LEFT JOIN LATERAL (
          SELECT r.id, r.organization_id AS "organizationId", r.trigger_event AS "triggerEvent",
                 r.reward_type AS "rewardType", r.credit_per_point_minor AS "creditPerPointMinor",
                 r.condition, r.points, r.period_cap AS "periodCap", r.period_type AS "periodType",
                 r.valid_from AS "validFrom", r.valid_to AS "validTo", r.status,
                 h.id AS "historyId", h.effective_at AS "effectiveAt",
                 CASE WHEN r.period_cap IS NULL THEN 0
                 WHEN r.period_type = 'WEEK' THEN (
                   SELECT COALESCE(SUM(g.points), 0)
                     FROM reward g
                     LEFT JOIN reward_source_evaluation e
                       ON e.organization_id = g.organization_id AND e.trigger_event = g.trigger_event
                      AND e.source_reference = g.source_reference AND g.occurred_at IS NULL
                    WHERE g.organization_id = ${organizationId} AND g.user_id = ${userId}
                      AND g.rule_id = r.id
                      AND ((COALESCE(g.occurred_at, e.occurred_at) >= ${start}
                            AND COALESCE(g.occurred_at, e.occurred_at) < ${end})
                           OR (COALESCE(g.occurred_at, e.occurred_at) IS NULL
                               AND g.period_key = ANY(${legacyKeys}::text[])))
                 ) ELSE (
                   SELECT COALESCE(SUM(g.points), 0)
                     FROM reward g
                    WHERE g.organization_id = ${organizationId} AND g.user_id = ${userId}
                      AND g.rule_id = r.id
                      AND g.period_key = CASE r.period_type
                        WHEN 'DAY' THEN ${periodKeyFor('DAY', at)}
                        WHEN 'MONTH' THEN ${periodKeyFor('MONTH', at)}
                      END
                 ) END AS used,
                 CASE WHEN r.period_cap IS NULL THEN 0 ELSE (
                   ${outstanding}
                    WHERE e.organization_id = ${organizationId} AND e.subject_user_id = ${userId}
                      AND e.source_reference <> ${sourceReference}
                      AND e.trigger_event = r.trigger_event AND e.outcome = 'EVALUATED'
                      AND r.id = ANY(e.rule_ids)
                      AND e.occurred_at >= date_trunc(lower(r.period_type::text), ${at}::timestamp)
                      AND e.occurred_at < date_trunc(lower(r.period_type::text), ${at}::timestamp)
                        + CASE r.period_type
                            WHEN 'DAY' THEN interval '1 day'
                            WHEN 'WEEK' THEN interval '1 week'
                            WHEN 'MONTH' THEN interval '1 month'
                          END
                      AND NOT EXISTS (
                        SELECT 1 FROM reward g
                         WHERE g.organization_id = ${organizationId} AND g.user_id = ${userId}
                           AND g.rule_id = r.id AND g.trigger_event = e.trigger_event
                           AND g.source_reference = e.source_reference
                      )
                 ) END AS reservations
            FROM reward_rule r
            CROSS JOIN LATERAL (
              SELECT id, status, effective_at FROM reward_rule_status_history
               WHERE rule_id = r.id AND effective_at <= ${at}
               ORDER BY effective_at DESC, id DESC LIMIT 1
            ) h
           WHERE ${selection} AND s."cutoverAt" <= ${at}
             AND (r.organization_id = ${organizationId} OR r.organization_id IS NULL)
             AND r.trigger_event = ${triggerEvent}
             AND r.reward_type = 'POINTS' AND r.credit_per_point_minor IS NULL
             AND r.valid_from <= ${at} AND (r.valid_to IS NULL OR r.valid_to > ${at})
             AND h.status = 'ACTIVE'
        ) candidate ON TRUE
       ORDER BY candidate.id
    `;
    const state = rows[0];
    if (!state) return null;

    const rules: RewardRuleView[] = [];
    const totals = new Map<string, { key: string; points: number }>();
    for (const row of rows) {
      if (row.id === null) continue;
      const {
        historyId,
        effectiveAt,
        used,
        reservations,
        cutoverAt: _cutover,
        evaluated: _evaluated,
        ...rule
      } = row;
      if (!Number.isSafeInteger(Number(used)) || used < 0n || reservations < 0n) return null;
      // Only the last fixed-points reservation can be clipped. Saturate at
      // the cap before converting to number, even for very large counts.
      const total =
        used + (retainedRuleId === undefined ? reservations * BigInt(rule.points) : reservations);
      const points =
        rule.periodCap !== null && total >= BigInt(rule.periodCap) ? rule.periodCap : Number(total);
      rules.push({ ...rule, statusHistory: [{ id: historyId, effectiveAt, status: 'ACTIVE' }] });
      totals.set(rule.id, { key: periodKeyFor(rule.periodType, at), points });
    }
    return {
      cutoverAt: state.cutoverAt,
      evaluated: state.evaluated,
      rules,
      pointsInPeriod(ruleId, periodKey): number {
        const total = totals.get(ruleId);
        if (!total || total.key !== periodKey) throw new Error('UPSTREAM_UNAVAILABLE');
        return total.points;
      },
    };
  };
}
