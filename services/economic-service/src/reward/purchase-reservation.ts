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
  const { organizationId } = source;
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

  // A fresh statement after the wait sees the winner at READ COMMITTED.
  return purchaseSnapshotReader(tx)(source, userId, at);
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
