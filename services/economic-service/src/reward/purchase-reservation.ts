import { eventEnvelopeSchema } from '@rasta/contracts';
import { tryGetContext } from '@rasta/nest-common';
import { SERVICE_NAME } from '../config/env';
import type { ProvinceProfileInput } from '../config/province-profile';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { ORDER_SOURCE_TYPE } from '../transaction/recorded-sources';
import { lockRewardConfiguration } from './configuration-lock';
import {
  decidePurchasePoints,
  type PurchasePointsDecision,
  type PurchasePointsReader,
} from './purchase-points';
import { purchaseSettlementReader } from './purchase-settlement';
import { purchaseSnapshotReader } from './purchase-snapshot';

interface ReservationDependencies {
  db: Pick<PrismaService, 'transaction'>;
  /** Authenticated tenant-bound owner read, including explicit return clearance. */
  marketplace: Pick<PurchasePointsReader, 'order'>;
  profile: ProvinceProfileInput;
}

type Subject = Parameters<PurchasePointsReader['snapshot']>;
const unavailable = { eligible: false, reason: 'UPSTREAM_UNAVAILABLE' } as const;
const unconfirmed = { eligible: false, reason: 'SOURCE_UNCONFIRMED' } as const;
const duplicate = { eligible: false, reason: 'ALREADY_EVALUATED' } as const;

// Roll back even the zero balance inserted to acquire a first subject lock.
class Refusal extends Error {
  constructor(readonly decision: Extract<PurchasePointsDecision, { eligible: false }>) {
    super(decision.reason);
  }
}

async function lockedSnapshot(
  tx: ExtendedPrismaClient,
  ...[source, userId, at]: Subject
): ReturnType<PurchasePointsReader['snapshot']> {
  const { organizationId, triggerEvent } = source;
  await tx.$executeRaw`
    INSERT INTO reward_balance (organization_id, user_id, total_points, lifetime_credit_minor, updated_at)
    VALUES (${organizationId}, ${userId}, 0, 0, now() AT TIME ZONE 'UTC')
    ON CONFLICT (organization_id, user_id) DO NOTHING
  `;
  const locked = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT user_id FROM reward_balance
     WHERE organization_id = ${organizationId} AND user_id = ${userId}
     FOR UPDATE
  `;
  if (locked.length !== 1) return null;

  // Separate statements after the wait see the winning transaction at READ COMMITTED.
  const snapshot = await purchaseSnapshotReader(tx)(source, userId, at);
  if (!snapshot || snapshot.evaluated || !snapshot.rules.some((r) => r.periodCap !== null))
    return snapshot;

  // Grants (including legacy week keys) are already in the snapshot. Count only
  // outstanding rules. UTC timestamp weeks start Monday, as in periodKeyFor.
  const rows = await tx.$queryRaw<{ id: string; reservations: bigint }[]>`
    SELECT r.id, count(*) AS reservations
      FROM reward_source_evaluation e
      JOIN reward_rule r ON r.id = ANY(e.rule_ids) AND r.trigger_event = e.trigger_event
       AND (r.organization_id = ${organizationId} OR r.organization_id IS NULL)
     WHERE e.organization_id = ${organizationId} AND e.subject_user_id = ${userId}
       AND e.trigger_event = ${triggerEvent} AND e.outcome = 'EVALUATED'
       AND r.period_cap IS NOT NULL
       AND e.occurred_at >= LEAST(date_trunc('month', ${at}::timestamp), date_trunc('week', ${at}::timestamp))
       AND e.occurred_at < GREATEST(date_trunc('month', ${at}::timestamp) + interval '1 month',
                                    date_trunc('week', ${at}::timestamp) + interval '1 week')
       AND date_trunc(lower(r.period_type::text), e.occurred_at)
         = date_trunc(lower(r.period_type::text), ${at}::timestamp)
       AND NOT EXISTS (
         SELECT 1 FROM reward g
          WHERE g.organization_id = ${organizationId} AND g.user_id = ${userId} AND g.rule_id = r.id
            AND g.trigger_event = e.trigger_event AND g.source_reference = e.source_reference
       )
     GROUP BY r.id
  `;
  const reserved = new Map(rows.map(({ id, reservations }) => [id, reservations]));
  const rules = new Map(snapshot.rules.map((rule) => [rule.id, rule]));
  return {
    ...snapshot,
    pointsInPeriod(ruleId, periodKey): number {
      const used = snapshot.pointsInPeriod(ruleId, periodKey);
      const rule = rules.get(ruleId);
      if (!rule || rule.periodCap === null) throw new Refusal(unavailable);
      // A fixed-points rule can only clip its last reservation. Saturating
      // at the cap is exact for remaining capacity, never an issuance amount.
      const total = BigInt(used) + (reserved.get(ruleId) ?? 0n) * BigInt(rule.points);
      return total >= BigInt(rule.periodCap) ? rule.periodCap : Number(total);
    },
  };
}

/**
 * Internal only. Freeze the first verified source decision, including NO_RULE.
 * The evaluation is the reservation record. No grant, credit or event is issued.
 */
export async function reservePurchasePoints(
  event: unknown,
  { db, marketplace, profile }: ReservationDependencies,
  asOf: Date,
): Promise<PurchasePointsDecision> {
  try {
    const envelope = eventEnvelopeSchema.safeParse(event);
    const caller = tryGetContext();
    if (
      !envelope.success ||
      caller?.authType !== 'SERVICE' ||
      caller.callerService !== SERVICE_NAME ||
      !caller.roles.includes('SYSTEM') ||
      !caller.organizationId ||
      caller.organizationId !== envelope.data.tenantId
    )
      return unconfirmed;

    return await db.transaction(async (tx) => {
      let subject: Subject | undefined;
      const reader: PurchasePointsReader = {
        order: (tenant, orderId) => marketplace.order(tenant, orderId),
        async settlement(tenant, orderId) {
          // No database locks during the owner read. The configuration gate
          // rejects stale isolation levels. Read evidence afresh after locking.
          await lockRewardConfiguration(tx, 'read');
          const locked = await tx.$queryRaw<{ id: string }[]>`
            SELECT t.id FROM "transaction" t
            JOIN settlement s ON s.transaction_id = t.id AND s.organization_id = ${tenant}
            WHERE t.organization_id = ${tenant} AND t.source_type = ${ORDER_SOURCE_TYPE}
              AND t.source_reference = ${orderId}
            FOR UPDATE OF t, s
          `;
          if (locked.length !== 1) return null;
          return purchaseSettlementReader(tx)(tenant, orderId);
        },
        async snapshot(...verified) {
          subject = verified;
          return lockedSnapshot(tx, ...verified);
        },
      };
      const decision = await decidePurchasePoints(envelope.data, profile, reader, asOf);
      if (!decision.eligible && decision.reason !== 'NO_ELIGIBLE_RULE') throw new Refusal(decision);
      if (!subject) throw new Refusal(unavailable);

      const [source, userId, occurredAt] = subject;
      const ruleIds = decision.eligible ? decision.candidates.map((item) => item.ruleId) : [];
      const inserted = await tx.$executeRaw`
        INSERT INTO reward_source_evaluation
          (organization_id, trigger_event, source_reference, origin, event_id,
           outcome, rule_ids, subject_user_id, occurred_at)
        VALUES (${source.organizationId}, ${source.triggerEvent}, ${source.sourceReference},
                'EVENT', ${envelope.data.eventId}, ${decision.eligible ? 'EVALUATED' : 'NO_RULE'},
                ${ruleIds}::text[], ${userId}, ${occurredAt})
        ON CONFLICT (organization_id, trigger_event, source_reference) DO NOTHING
      `;
      if (inserted !== 1) throw new Refusal(duplicate);
      return decision;
    });
  } catch (error) {
    return error instanceof Refusal ? error.decision : unavailable;
  }
}
