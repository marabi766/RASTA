import {
  ID_PREFIXES,
  organizationIdSchema,
  prefixedIdSchema,
  ULID_REGEX,
  userIdSchema,
} from '@rasta/contracts';
import { z } from 'zod';
import type { Prisma } from '../generated/prisma';
import { settlementIdSchema } from '../settlement/dto';
import { createRewardRuleSchema } from './dto';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';
import {
  readAppliedPurchaseReversalCases,
  readPurchaseReversalCase,
  readPurchaseReversalGrants,
} from './purchase-reversal';

const scopeSchema = z.strictObject({
  organizationId: organizationIdSchema,
  userId: userIdSchema,
  orderId: prefixedIdSchema(ID_PREFIXES.order),
  settlementId: settlementIdSchema,
});
const grantSchema = z.strictObject({
  id: prefixedIdSchema(ID_PREFIXES.reward),
  ruleId: z.string().regex(new RegExp(`^RWR_${ULID_REGEX.source.slice(1)}`)),
  points: createRewardRuleSchema.shape.points,
});
type Scope = z.infer<typeof scopeSchema>;
type Grant = z.infer<typeof grantSchema>;
export type ReversalReader = Pick<Prisma.TransactionClient, '$queryRaw'>;
type Balance = {
  netPoints: bigint;
  compensations: { grantId: string; points: bigint }[];
};
type PointTotals = {
  awardedPoints: bigint;
  compensationPoints: bigint;
  netPoints: bigint;
};
export type PurchasePointsStatement = PointTotals & {
  orderId: string;
  settlementId: string;
  lines: (PointTotals & { ruleId: string; grantId: string })[];
};

function authorized(scope: Scope): Scope | null {
  const parsed = scopeSchema.safeParse(scope);
  return parsed.success && canAccessPurchaseReservation(parsed.data.organizationId)
    ? parsed.data
    : null;
}

/** Only the original posting can supply the opening balance. The reversal
 * snapshot must independently confirm every grant before compensation. */
export class PurchaseReversalSimulation {
  private compensations = new Map<string, bigint>();

  private constructor(
    private readonly db: ReversalReader,
    private readonly purchase: Scope,
    private readonly grants: Grant[],
  ) {}

  static seed(
    db: ReversalReader,
    scope: Scope,
    grants: readonly Grant[],
  ): PurchaseReversalSimulation | null {
    const purchase = authorized(scope);
    if (!purchase) return null;
    const parsed = grantSchema.array().nonempty().safeParse(grants);
    if (!parsed.success) return null;
    const rows = parsed.data;
    if (
      new Set(rows.map((g) => g.id)).size !== rows.length ||
      new Set(rows.map((g) => g.ruleId)).size !== rows.length
    )
      return null;
    return new PurchaseReversalSimulation(db, purchase, rows);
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

  /** Detached rows for the fixture's grant projection, including the original IDs. */
  postedGrants(scope: Scope): Grant[] | null {
    return this.permits(scope) ? this.grants.map((grant) => ({ ...grant })) : null;
  }

  /** Detached fixture snapshot. Only verified offsets change the net, never
   * the frozen awards, even when later evidence arrives in a different order. */
  statement(scope: Scope): PurchasePointsStatement | null {
    if (!this.permits(scope)) return null;
    const lines = this.grants.map(({ id: grantId, ruleId, points }) => {
      const awardedPoints = BigInt(points);
      const compensationPoints = this.compensations.get(grantId) ?? 0n;
      return {
        grantId,
        ruleId,
        awardedPoints,
        compensationPoints,
        netPoints: awardedPoints + compensationPoints,
      };
    });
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

  private async confirmed(reversalId: string): Promise<boolean> {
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
    if (
      snapshot?.status !== 'APPLIED' ||
      snapshot.hasPendingCase ||
      snapshot.evaluation?.userId !== userId ||
      snapshot.grants.length !== this.grants.length ||
      snapshot.evaluation.rules.length !== this.grants.length
    )
      return false;

    // Require a bijection across posting, actual grants and frozen reservations.
    // Equal totals cannot justify offsetting a different grant or rule.
    const posted = new Map(snapshot.grants.map((grant) => [grant.id, grant]));
    const frozen = new Map(
      snapshot.evaluation.rules.map((rule) => [rule.ruleId, rule.reservedPoints]),
    );
    return this.grants.every(({ id, ruleId, points }) => {
      const grant = posted.get(id);
      return (
        grant?.userId === userId &&
        grant.ruleId === ruleId &&
        grant.points === points &&
        frozen.get(ruleId) === points
      );
    });
  }

  /** One applied sibling is enough to locate a missed delivery. Its ID is only
   * a hint: the event path still verifies the exact case and aggregate coverage. */
  async reconcile(scope: Scope): Promise<number | null> {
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
      const reversalId = cases?.items[0]?.reversalId;
      return reversalId ? this.simulate(this.purchase, reversalId) : null;
    } catch {
      return null;
    }
  }

  /** Newly compensated grant count, zero for verified replay, null if unresolved. */
  async simulate(scope: Scope, reversalId: string): Promise<number | null> {
    if (!this.permits(scope)) return null;
    try {
      if (!(await this.confirmed(reversalId)) || !this.permits(this.purchase)) return null;
    } catch {
      return null;
    }
    // Applied siblings share the original grants. Publish the entire set in
    // one synchronous step after the last await, including on concurrent retries.
    if (this.compensations.size) return 0;
    this.compensations = new Map(this.grants.map(({ id, points }) => [id, -BigInt(points)]));
    return this.compensations.size;
  }
}
