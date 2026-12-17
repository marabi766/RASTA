import { getOrganizationId } from '@rasta/nest-common';
import type { Prisma } from '../generated/prisma';
import type { PurchasePointsReader } from './purchase-points';
import { isoWeekWindow, periodKeyFor, type RewardRuleView } from './rule-engine';

type SnapshotRow = {
  cutoverAt: Date;
  evaluated: boolean;
} & ({ id: null } | (RewardRuleView & { historyId: bigint; effectiveAt: Date; used: bigint }));

/**
 * One PostgreSQL statement gives the entire preview one MVCC snapshot, even at
 * READ COMMITTED. No claim or balance lock here. Issuance must recheck both.
 */
export function purchaseSnapshotReader(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
): PurchasePointsReader['snapshot'] {
  return async ({ organizationId, triggerEvent, sourceReference }, userId, at) => {
    if (
      !organizationId ||
      getOrganizationId() !== organizationId ||
      !sourceReference ||
      !userId ||
      triggerEvent !== 'ORDER_COMPLETED'
    )
      return null;

    // Match RewardService.pointsInPeriod, including ambiguous legacy week keys.
    const { start, end, legacyKeys } = isoWeekWindow(at);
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
                 ) END AS used
            FROM reward_rule r
            CROSS JOIN LATERAL (
              SELECT id, status, effective_at FROM reward_rule_status_history
               WHERE rule_id = r.id AND effective_at <= ${at}
               ORDER BY effective_at DESC, id DESC LIMIT 1
            ) h
           WHERE NOT s.evaluated AND s."cutoverAt" <= ${at}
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
        cutoverAt: _cutover,
        evaluated: _evaluated,
        ...rule
      } = row;
      const points = Number(used);
      if (!Number.isSafeInteger(points) || points < 0) return null;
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
