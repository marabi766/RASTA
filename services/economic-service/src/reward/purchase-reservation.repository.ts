import { tryGetContext } from '@rasta/nest-common';
import { SERVICE_NAME } from '../config/env';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { PurchasePointsDecision, PurchasePointsReader } from './purchase-points';

type Subject = Parameters<PurchasePointsReader['snapshot']>;
type Source = Subject[0];
type Detail = Extract<PurchasePointsDecision, { eligible: true }>['candidates'][number];
type ReservationClient = Pick<ExtendedPrismaClient, '$queryRaw' | '$executeRaw'> & {
  readonly $transaction?: unknown;
};

export function canAccessPurchaseReservation(organizationId: string | undefined): boolean {
  const caller = tryGetContext();
  return (
    !!organizationId &&
    caller?.authType === 'SERVICE' &&
    caller.callerService === SERVICE_NAME &&
    caller.roles.includes('SYSTEM') &&
    caller.organizationId === organizationId
  );
}

/** Internal only. The caller holds the configuration, settlement and subject locks. */
export class PurchaseReservationRepository {
  constructor(private readonly tx: ReservationClient) {
    // PrismaService types both the root client and its interactive transaction alike.
    if (typeof tx.$transaction === 'function') throw new Error('TRANSACTION_REQUIRED');
  }

  async insert(
    [source, userId, occurredAt]: Subject,
    eventId: string,
    details: readonly Detail[],
  ): Promise<boolean> {
    const { organizationId, triggerEvent, sourceReference } = source;
    if (!canAccessPurchaseReservation(organizationId)) throw new Error('SOURCE_UNCONFIRMED');
    // Capture all parallel columns before the first await so they cannot drift apart.
    const ruleIds = details.map((item) => item.ruleId);
    const points = details.map((item) => item.points);
    const periodKeys = details.map((item) => item.periodKey);
    const inserted = await this.tx.$executeRaw`
      INSERT INTO reward_source_evaluation
        (organization_id, trigger_event, source_reference, origin, event_id,
         outcome, rule_ids, subject_user_id, occurred_at)
      VALUES (${organizationId}, ${triggerEvent}, ${sourceReference},
              'EVENT', ${eventId}, ${ruleIds.length ? 'EVALUATED' : 'NO_RULE'},
              ${ruleIds}::text[], ${userId}, ${occurredAt})
      ON CONFLICT (organization_id, trigger_event, source_reference) DO NOTHING
    `;
    if (inserted === 0) return false;
    if (inserted !== 1) throw new Error('UPSTREAM_UNAVAILABLE');
    if (!ruleIds.length) return true;

    // A conflicting or incomplete detail batch must roll back the evaluation too.
    const written = await this.tx.$executeRaw`
      INSERT INTO reward_purchase_reservation_detail
        (organization_id, trigger_event, source_reference, rule_id, points, period_key)
      SELECT ${organizationId}, ${triggerEvent}, ${sourceReference}, d.rule_id, d.points, d.period_key
      FROM unnest(${ruleIds}::text[], ${points}::integer[], ${periodKeys}::text[])
        AS d(rule_id, points, period_key)
    `;
    if (written !== ruleIds.length) throw new Error('UPSTREAM_UNAVAILABLE');
    return true;
  }

  async read({
    organizationId,
    triggerEvent,
    sourceReference,
  }: Source): Promise<readonly Detail[]> {
    if (!canAccessPurchaseReservation(organizationId)) throw new Error('SOURCE_UNCONFIRMED');
    return this.tx.$queryRaw<Detail[]>`
      SELECT rule_id AS "ruleId", points, period_key AS "periodKey"
      FROM reward_purchase_reservation_detail
      WHERE organization_id = ${organizationId} AND trigger_event = ${triggerEvent}
        AND source_reference = ${sourceReference}
      ORDER BY rule_id
    `;
  }
}
