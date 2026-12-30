import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  ID_PREFIXES,
  organizationIdSchema,
  prefixedIdSchema,
  ULID_REGEX,
  userIdSchema,
} from '@rasta/contracts';
import { assertWorkerActive, WorkerAbandonedError } from '@rasta/nest-common';
import { z } from 'zod';
import { ORDER_OBLIGATION_TYPE } from '../access/access';
import type { Prisma } from '../generated/prisma';
import { settlementIdSchema } from '../settlement/dto';
import { ORDER_SOURCE_TYPE } from '../transaction/recorded-sources';
import { createRewardRuleSchema } from './dto';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';
import {
  readAppliedPurchaseReversalCases,
  readPurchaseReversalCase,
  readPurchaseReversalGrants,
  reversalIdSchema,
} from './purchase-reversal';
import { purchaseSettlementReader } from './purchase-settlement';

const scopeSchema = z.strictObject({
  organizationId: organizationIdSchema,
  userId: userIdSchema,
  orderId: prefixedIdSchema(ID_PREFIXES.order),
  settlementId: settlementIdSchema,
});
const reservedRule = z.object({
  ruleId: z.string().regex(new RegExp(`^RWR_${ULID_REGEX.source.slice(1)}`)),
  points: createRewardRuleSchema.shape.points,
});
export const purchaseFixtureGrant = z.strictObject({
  id: prefixedIdSchema(ID_PREFIXES.reward),
  ...reservedRule.shape,
});
const savedOffsets = z.array(
  z.strictObject({ grantId: purchaseFixtureGrant.shape.id, points: z.string() }),
);
const compensationReferenceVersion = 'purchase-compensation-v1';
const partialRefundReferenceVersion = 'purchase-partial-refund-v1';
export const partialRefundReceipts = z
  .array(
    z.strictObject({
      reversalId: reversalIdSchema,
      receiptRef: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  )
  .nonempty();
type Scope = z.infer<typeof scopeSchema>;
type Grant = z.infer<typeof purchaseFixtureGrant>;
export type ReversalReader = Pick<Prisma.TransactionClient, '$queryRaw'> & {
  /** Isolated economic adapter configuration. A fee cannot be verified without it. */
  readonly platformOrganizationId?: string;
};
export type PurchaseRefusal = {
  status: 'REFUSED';
  reason: 'SOURCE_UNCONFIRMED' | 'UPSTREAM_UNAVAILABLE';
};
type Refuse = (reason: PurchaseRefusal['reason']) => void;
export type PurchaseReconciliation =
  | { status: 'COMPENSATED'; compensatedGrants: number }
  | { status: 'ALREADY_COMPENSATED' | 'NO_APPLIED_REVERSAL'; compensatedGrants: 0 }
  | { status: 'UNRESOLVED'; compensatedGrants: null };
const unresolved = Object.freeze({ status: 'UNRESOLVED', compensatedGrants: null } as const);

// Keep the public UNRESOLVED result identical for all failures. Only the
// current worker page may distinguish a verified partial from a failed read.
const coverage = new AsyncLocalStorage<{ organizationId: string; partial?: Set<string> }>();
export function withPurchaseDeferrals<T>(
  organizationId: string,
  run: () => Promise<T>,
): Promise<T> {
  return coverage.run({ organizationId }, run);
}

export function trackPartialPurchases<T>(
  organizationId: string,
  partial: Set<string>,
  read: () => Promise<T>,
): Promise<T> {
  if (coverage.getStore()?.organizationId !== organizationId) return read();
  return coverage.run({ organizationId, partial }, read);
}

const clearedSettlement = z.object({
  id: settlementIdSchema,
  organizationId: organizationIdSchema,
  payerOrganizationId: organizationIdSchema,
  reversalClear: z.literal(true),
  transaction: z.object({
    sourceType: z.literal(ORDER_SOURCE_TYPE),
    sourceReference: scopeSchema.shape.orderId,
    transactionType: z.literal(ORDER_OBLIGATION_TYPE),
    businessLine: z.literal('PARTS'),
    status: z.literal('SETTLED'),
  }),
});
type Balance = {
  netPoints: bigint;
  compensations: { grantId: string; points: bigint }[];
};
type PointTotals = {
  awardedPoints: bigint;
  compensationPoints: bigint;
  netPoints: bigint;
};
type PointLine = PointTotals & { ruleId: string; grantId: string };
export type PurchasePointsStatement = PointTotals & {
  orderId: string;
  settlementId: string;
  lines: PointLine[];
};

function authorized(scope: Scope): Scope | null {
  const parsed = scopeSchema.safeParse(scope);
  return parsed.success && canAccessPurchaseReservation(parsed.data.organizationId)
    ? parsed.data
    : null;
}

function pointLine({ id: grantId, ruleId, points }: Grant, compensated: boolean): PointLine {
  const awardedPoints = BigInt(points);
  const compensationPoints = compensated ? -awardedPoints : 0n;
  return {
    grantId,
    ruleId,
    awardedPoints,
    compensationPoints,
    netPoints: awardedPoints + compensationPoints,
  };
}

/** Only the original posting can supply the opening balance. The reversal
 * snapshot must independently confirm every grant before compensation. */
export class PurchaseReversalSimulation {
  // Applied partials accumulate in the settlement journals. Recovery rechecks
  // their coverage and can only offset the entire original posting once.
  // Legacy checkpoints can contain exact offsets without a receipt.
  private compensation: { receiptRef: string | null; lines: readonly PointLine[] } | null = null;
  private readonly partialRefunds = new Map<string, string>();

  private constructor(
    private readonly db: ReversalReader,
    private readonly purchase: Scope,
    private readonly grants: Grant[],
    private readonly reservations: ReadonlyMap<string, number>,
  ) {}

  static seed(
    db: ReversalReader,
    scope: Scope,
    grants: readonly Grant[],
    reservations: readonly z.infer<typeof reservedRule>[] = grants,
  ): PurchaseReversalSimulation | null {
    const purchase = authorized(scope);
    if (!purchase) return null;
    const parsed = purchaseFixtureGrant.array().nonempty().safeParse(grants);
    const frozen = reservedRule.array().nonempty().safeParse(reservations);
    if (!parsed.success || !frozen.success) return null;
    const rows = parsed.data;
    const rules = new Map(frozen.data.map(({ ruleId, points }) => [ruleId, points]));
    if (
      rules.size !== frozen.data.length ||
      new Set(rows.map((g) => g.id)).size !== rows.length ||
      new Set(rows.map((g) => g.ruleId)).size !== rows.length ||
      rows.some(({ ruleId, points }) => rules.get(ruleId) !== points)
    )
      return null;
    return new PurchaseReversalSimulation(db, purchase, rows, rules);
  }

  /** Trusted fixture storage only. A committed offset covers every original
   * grant exactly once. Never infer one from a reversal claim or a net total. */
  static restore(
    db: ReversalReader,
    scope: Scope,
    grants: readonly Grant[],
    offsets: unknown,
    reservations: readonly z.infer<typeof reservedRule>[] = grants,
    compensationRef?: string,
    partialRefunds?: unknown,
  ): PurchaseReversalSimulation | null {
    const seed = this.seed(db, scope, grants, reservations);
    if (!seed) return null;
    if (partialRefunds !== undefined) {
      const receipts = partialRefundReceipts.safeParse(partialRefunds).data;
      if (!receipts) return null;
      for (const { reversalId, receiptRef } of receipts) {
        if (seed.partialRefunds.has(reversalId) || seed.partialReference(reversalId) !== receiptRef)
          return null;
        seed.partialRefunds.set(reversalId, receiptRef);
      }
    }
    const saved = savedOffsets.safeParse(offsets).data;
    if (!saved) return null;
    if (!saved.length) return compensationRef === undefined ? seed : null;
    if (saved.length !== seed.grants.length) return null;
    const byGrant = new Map(saved.map(({ grantId, points }) => [grantId, points]));
    const lines = seed.grants.map((grant) => pointLine(grant, true));
    if (
      lines.some(
        ({ grantId, compensationPoints }) => byGrant.get(grantId) !== compensationPoints.toString(),
      )
    )
      return null;
    if (compensationRef !== undefined && compensationRef !== seed.receiptReference(lines))
      return null;
    seed.compensation = { receiptRef: compensationRef ?? null, lines };
    return seed;
  }

  private permits(scope: Scope): boolean {
    const caller = authorized(scope);
    return (
      caller?.organizationId === this.purchase.organizationId &&
      caller.userId === this.purchase.userId &&
      caller.orderId === this.purchase.orderId &&
      caller.settlementId === this.purchase.settlementId
    );
  }

  // Sibling case IDs are delivery triggers. The verified fact is the full
  // settlement reversal against this buyer's exact set of posted grants.
  private receiptReference(lines: readonly PointLine[]): string {
    const { organizationId, userId, orderId, settlementId } = this.purchase;
    const grants = lines
      .map(
        ({ grantId, ruleId, awardedPoints, compensationPoints }) =>
          [grantId, ruleId, awardedPoints.toString(), compensationPoints.toString()] as const,
      )
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return createHash('sha256')
      .update(
        JSON.stringify([
          compensationReferenceVersion,
          organizationId,
          userId,
          orderId,
          settlementId,
          grants,
        ]),
      )
      .digest('hex');
  }

  compensationReference(scope: Scope): string | null {
    return this.permits(scope) ? (this.compensation?.receiptRef ?? null) : null;
  }

  // One observation per applied case. Neither replay nor recovery can use
  // these references to infer the amount reversed or authorize an offset.
  private partialReference(reversalId: string): string {
    const { organizationId, userId, orderId, settlementId } = this.purchase;
    const grants = this.grants
      .map(({ id, ruleId, points }) => [id, ruleId, points] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const rules = [...this.reservations].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return createHash('sha256')
      .update(
        JSON.stringify([
          partialRefundReferenceVersion,
          organizationId,
          userId,
          orderId,
          settlementId,
          reversalId,
          grants,
          rules,
        ]),
      )
      .digest('hex');
  }

  partialRefundReceipts(scope: Scope): z.infer<typeof partialRefundReceipts> | null {
    if (!this.permits(scope) || !this.partialRefunds.size) return null;
    return Array.from(this.partialRefunds, ([reversalId, receiptRef]) => ({
      reversalId,
      receiptRef,
    }));
  }

  /** Detached rows for the fixture's grant projection, including the original IDs. */
  postedGrants(scope: Scope): Grant[] | null {
    return this.permits(scope) ? this.grants.map((grant) => ({ ...grant })) : null;
  }

  /** Detached fixture snapshot. Only verified offsets change the net, never
   * the frozen awards, even when later evidence arrives in a different order. */
  statement(scope: Scope): PurchasePointsStatement | null {
    if (!this.permits(scope)) return null;
    const lines = this.compensation
      ? this.compensation.lines.map((line) => ({ ...line }))
      : this.grants.map((grant) => pointLine(grant, false));
    const awardedPoints = lines.reduce((sum, line) => sum + line.awardedPoints, 0n);
    const compensationPoints = lines.reduce((sum, line) => sum + line.compensationPoints, 0n);
    return {
      orderId: this.purchase.orderId,
      settlementId: this.purchase.settlementId,
      lines,
      awardedPoints,
      compensationPoints,
      netPoints: awardedPoints + compensationPoints,
    };
  }

  balance(scope: Scope): Balance | null {
    const statement = this.statement(scope);
    if (!statement) return null;
    return {
      netPoints: statement.netPoints,
      compensations: statement.lines
        .filter((line) => line.compensationPoints !== 0n)
        .map(({ grantId, compensationPoints }) => ({ grantId, points: compensationPoints })),
    };
  }

  /** Partial coverage or a pending sibling needs a retry, unlike a conflicting owner. */
  private async confirmed(reversalId: string): Promise<boolean | null> {
    const { organizationId, orderId, settlementId, userId } = this.purchase;
    const target = await readPurchaseReversalCase(this.db, organizationId, reversalId);
    if (
      target?.status !== 'APPLIED' ||
      target.orderId !== orderId ||
      target.settlementId !== settlementId
    )
      return false;

    const snapshot = await readPurchaseReversalGrants(
      this.db,
      organizationId,
      orderId,
      settlementId,
    );
    if (!snapshot || snapshot.status === 'REJECTED') return false;
    if (snapshot.status === 'PENDING' || snapshot.hasPendingCase) return null;
    if (
      snapshot.evaluation?.userId !== userId ||
      snapshot.grants.length !== this.grants.length ||
      snapshot.evaluation.rules.length !== this.reservations.size
    )
      return false;

    // A refund can interrupt a multi-rule posting. Confirm the whole frozen
    // evaluation independently of the exact subset that reached the journal.
    const posted = new Map(snapshot.grants.map((grant) => [grant.id, grant]));
    const frozen = new Map(
      snapshot.evaluation.rules.map((rule) => [rule.ruleId, rule.reservedPoints]),
    );
    for (const [ruleId, points] of this.reservations) {
      if (frozen.get(ruleId) !== points) return false;
    }
    const matches = this.grants.every(({ id, ruleId, points }) => {
      const grant = posted.get(id);
      return grant?.userId === userId && grant.ruleId === ruleId && grant.points === points;
    });
    if (!matches) return false;
    if (snapshot.status === 'PARTIALLY_APPLIED') {
      if (this.compensation || !this.permits(this.purchase)) return null;
      assertWorkerActive();
      if (!this.partialRefunds.has(reversalId))
        this.partialRefunds.set(reversalId, this.partialReference(reversalId));
      const page = coverage.getStore();
      if (page?.organizationId === organizationId) page.partial?.add(orderId);
      return null;
    }
    return snapshot.status === 'APPLIED';
  }

  // Applied discovery also returns no rows for missing or unverified purchases.
  // Only a fresh settled order with no non-rejected cases proves clearance.
  private async confirmedClear(): Promise<boolean> {
    if (this.compensation || !this.permits(this.purchase)) return false;
    const { organizationId, orderId, settlementId } = this.purchase;
    const settlement = clearedSettlement.safeParse(
      await purchaseSettlementReader(this.db, this.db.platformOrganizationId)(
        organizationId,
        orderId,
      ),
    ).data;
    return (
      settlement?.id === settlementId &&
      settlement.organizationId === organizationId &&
      settlement.payerOrganizationId === organizationId &&
      settlement.transaction.sourceReference === orderId
    );
  }

  /** One applied sibling locates a missed delivery. Recheck exact evidence
   * through the delivery path even when this purchase was already offset. */
  async reconcile(scope: Scope, refuse?: Refuse): Promise<PurchaseReconciliation | null> {
    if (!this.permits(scope)) return null;
    const { organizationId, orderId, settlementId } = this.purchase;
    try {
      const cases = await readAppliedPurchaseReversalCases(
        this.db,
        organizationId,
        orderId,
        settlementId,
        { limit: 1 },
      );
      const candidate = cases?.items[0];
      if (!candidate) {
        const clear = await this.confirmedClear();
        if (!this.permits(this.purchase)) return null;
        return clear && !this.compensation && !this.partialRefunds.size
          ? { status: 'NO_APPLIED_REVERSAL', compensatedGrants: 0 }
          : unresolved;
      }
      const compensatedGrants = await this.simulate(this.purchase, candidate.reversalId, refuse);
      if (!this.permits(this.purchase)) return null;
      if (compensatedGrants === null) return unresolved;
      return compensatedGrants === 0
        ? { status: 'ALREADY_COMPENSATED', compensatedGrants }
        : { status: 'COMPENSATED', compensatedGrants };
    } catch {
      refuse?.('UPSTREAM_UNAVAILABLE');
      return this.permits(this.purchase) ? unresolved : null;
    }
  }

  /** Newly compensated grant count, zero for verified replay, null if unresolved. */
  async simulate(scope: Scope, reversalId: string, refuse?: Refuse): Promise<number | null> {
    if (!this.permits(scope)) return null;
    try {
      const confirmed = await this.confirmed(reversalId);
      if (confirmed === false) refuse?.('SOURCE_UNCONFIRMED');
      if (!confirmed || !this.permits(this.purchase)) return null;

      // A worker can expire between rules. Stage every inverse locally and
      // publish the lines and receipt together, synchronously after the last read.
      const lines =
        this.compensation?.lines ??
        this.grants.map((grant) => {
          assertWorkerActive();
          return pointLine(grant, true);
        });
      const receiptRef = this.compensation?.receiptRef ?? this.receiptReference(lines);
      assertWorkerActive();
      const added = this.compensation ? 0 : lines.length;
      if (!this.compensation?.receiptRef) this.compensation = { receiptRef, lines };
      return added;
    } catch (error) {
      if (!(error instanceof WorkerAbandonedError)) refuse?.('UPSTREAM_UNAVAILABLE');
      return null;
    }
  }
}
