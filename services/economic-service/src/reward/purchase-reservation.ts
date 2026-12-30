import { eventEnvelopeSchema } from '@rasta/contracts';
import type { ProvinceProfileInput } from '../config/province-profile';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { ORDER_SOURCE_TYPE } from '../transaction/recorded-sources';
import { lockRewardConfiguration } from './configuration-lock';
import {
  decidePurchasePoints,
  type PurchasePointsDecision,
  type PurchasePointsReader,
} from './purchase-points';
import {
  canAccessPurchaseReservation,
  PurchaseReservationRepository,
} from './purchase-reservation.repository';
import { purchaseSettlementReader } from './purchase-settlement';
import { purchaseSnapshotReader } from './purchase-snapshot';

interface ReservationDependencies {
  db: Pick<PrismaService, 'transaction'>;
  platformOrganizationId: string | undefined;
  /** Authenticated tenant-bound owner read, including explicit return clearance. */
  marketplace: Pick<PurchasePointsReader, 'order'>;
  profile: ProvinceProfileInput;
  /** A known posting must still have its original reservation. Never recreate it on replay. */
  requireExisting?: boolean;
  /** Same transaction as the frozen decision. Failure rolls back every rule and its outbox. */
  onReserved?: (
    tx: ExtendedPrismaClient,
    decision: Extract<PurchasePointsDecision, { eligible: true }>,
    occurredAt: Date,
  ) => Promise<void>;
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
  if (!(await lockPurchaseSubject(tx, organizationId, userId))) return null;

  // A fresh statement after the wait sees the winner at READ COMMITTED.
  return purchaseSnapshotReader(tx)(source, userId, at);
}

/** Recovery must find the original subject lock row. Never recreate it on a read. */
export async function lockPurchaseSubject(
  tx: ExtendedPrismaClient,
  organizationId: string,
  userId: string,
): Promise<boolean> {
  if (!canAccessPurchaseReservation(organizationId)) return false;
  const locked = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT user_id FROM reward_balance
     WHERE organization_id = ${organizationId} AND user_id = ${userId}
     FOR UPDATE
  `;
  return locked.length === 1 && locked[0]?.user_id === userId;
}

/** No database locks during the owner read. Re-read settlement evidence in
 * a fresh statement after the READ COMMITTED gate and the obligation lock. */
export function lockedPurchaseReader(
  tx: ExtendedPrismaClient,
  marketplace: ReservationDependencies['marketplace'],
  platformOrganizationId: ReservationDependencies['platformOrganizationId'],
): Pick<PurchasePointsReader, 'order' | 'settlement'> {
  return {
    order: (tenant, orderId) => marketplace.order(tenant, orderId),
    async settlement(tenant, orderId) {
      if (!canAccessPurchaseReservation(tenant)) return null;
      await lockRewardConfiguration(tx, 'read');
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT t.id FROM "transaction" t
        JOIN settlement s ON s.transaction_id = t.id AND s.organization_id = ${tenant}
        WHERE t.organization_id = ${tenant} AND t.source_type = ${ORDER_SOURCE_TYPE}
          AND t.source_reference = ${orderId}
        FOR UPDATE OF t, s
      `;
      if (locked.length !== 1) return null;
      return purchaseSettlementReader(tx, platformOrganizationId)(tenant, orderId);
    },
  };
}

/**
 * Internal only. Freeze the first verified source decision, including NO_RULE.
 * With no posting callback this only reserves. A replay never invokes the callback.
 */
export async function reservePurchasePoints(
  event: unknown,
  {
    db,
    marketplace,
    platformOrganizationId,
    profile,
    onReserved,
    requireExisting,
  }: ReservationDependencies,
  asOf: Date,
): Promise<PurchasePointsDecision> {
  try {
    const envelope = eventEnvelopeSchema.safeParse(event);
    if (!envelope.success || !canAccessPurchaseReservation(envelope.data.tenantId))
      return unconfirmed;

    return await db.transaction(async (tx) => {
      let subject: Subject | undefined;
      const reader: PurchasePointsReader = {
        ...lockedPurchaseReader(tx, marketplace, platformOrganizationId),
        async snapshot(...verified) {
          subject = verified;
          return lockedSnapshot(tx, ...verified);
        },
      };
      const decision = await decidePurchasePoints(envelope.data, profile, reader, asOf);
      if (!decision.eligible && decision.reason !== 'NO_ELIGIBLE_RULE') throw new Refusal(decision);
      if (requireExisting) throw new Refusal(unconfirmed);
      if (!subject) throw new Refusal(unavailable);

      const inserted = await new PurchaseReservationRepository(tx).insert(
        subject,
        envelope.data.eventId,
        decision.eligible ? decision.candidates : [],
      );
      if (!inserted) throw new Refusal(duplicate);
      if (decision.eligible && onReserved) await onReserved(tx, decision, subject[2]);
      return decision;
    });
  } catch (error) {
    return error instanceof Refusal ? error.decision : unavailable;
  }
}
