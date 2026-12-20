import {
  ID_PREFIXES,
  organizationIdSchema,
  prefixedIdSchema,
  userIdSchema,
} from '@rasta/contracts';
import { z } from 'zod';
import { createRewardRuleSchema } from './dto';
import type { PurchasePointsDecision } from './purchase-points';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';

const scopeSchema = z.strictObject({
  organizationId: organizationIdSchema,
  userId: userIdSchema,
  orderId: prefixedIdSchema(ID_PREFIXES.order),
});
type Scope = z.infer<typeof scopeSchema>;

function authorizedScope(scope: Scope): Scope | null {
  const parsed = scopeSchema.safeParse(scope);
  return parsed.success && canAccessPurchaseReservation(parsed.data.organizationId)
    ? parsed.data
    : null;
}

const source = z.strictObject({
  organizationId: organizationIdSchema,
  triggerEvent: z.literal('ORDER_COMPLETED'),
  sourceReference: scopeSchema.shape.orderId,
});
const ruleId = z.string().regex(/^\S+$/u);
const detail = z.strictObject({
  ruleId,
  points: createRewardRuleSchema.shape.points,
  periodKey: z.string().regex(/^\S+$/u),
});
const evidenceSchema = z.strictObject({
  decision: z.strictObject({
    eligible: z.literal(true),
    source,
    userId: userIdSchema,
    candidates: z.array(detail).nonempty(),
  }),
  evaluation: source.extend({
    origin: z.literal('EVENT'),
    outcome: z.literal('EVALUATED'),
    subjectUserId: userIdSchema,
    ruleIds: z.array(ruleId).nonempty(),
  }),
  details: z.array(detail).nonempty(),
});

// Return the original verified reservePurchasePoints result together with its
// frozen evaluation and source-scoped detail rows. A preview alone cannot post.
type ReadFixture = (scope: Readonly<Scope>) => Promise<{
  decision: PurchasePointsDecision;
  evaluation: unknown;
  details: unknown;
} | null>;

type Rules = ReadonlyMap<string, z.infer<typeof detail>>;

function matches(rules: Rules, rows: readonly z.infer<typeof detail>[]): boolean {
  if (new Set(rows.map((row) => row.ruleId)).size !== rules.size || rows.length !== rules.size)
    return false;
  return rows.every(({ ruleId, points, periodKey }) => {
    const frozen = rules.get(ruleId);
    return frozen?.points === points && frozen.periodKey === periodKey;
  });
}

/** Per-fixture points only. No grant, wallet, journal, outbox or persistence adapter. */
export class PurchasePostingSimulation {
  // A tenant/order has exactly one frozen buyer. Bind that buyer and the entire
  // rule map in one insertion so a retry cannot switch subjects or append rules.
  private readonly orders = new Map<string, { userId: string; rules: Rules }>();

  constructor(private readonly readFixture: ReadFixture) {}

  postedPoints(scope: Scope, ruleId: string): number | undefined {
    const authorized = authorizedScope(scope);
    if (!authorized) return undefined;
    const { organizationId, userId, orderId } = authorized;
    const order = this.orders.get(JSON.stringify([organizationId, orderId]));
    return order?.userId === userId ? order.rules.get(ruleId)?.points : undefined;
  }

  /** Added fixture points, zero on exact replay, null when evidence cannot be confirmed. */
  async simulate(scope: Scope): Promise<number | null> {
    const authorized = authorizedScope(scope);
    if (!authorized) return null;
    const { organizationId, userId, orderId } = authorized;
    let evidence: z.infer<typeof evidenceSchema>;
    try {
      evidence = evidenceSchema.parse(await this.readFixture(authorized));
    } catch {
      return null;
    }

    const { decision, evaluation, details } = evidence;
    if (
      evaluation.organizationId !== organizationId ||
      evaluation.subjectUserId !== userId ||
      evaluation.sourceReference !== orderId ||
      decision.source.organizationId !== organizationId ||
      decision.userId !== userId ||
      decision.source.sourceReference !== orderId
    )
      return null;

    const rules = new Map(details.map((row) => [row.ruleId, row]));
    const frozen = new Set(evaluation.ruleIds);
    if (
      frozen.size !== evaluation.ruleIds.length ||
      frozen.size !== rules.size ||
      rules.size !== details.length ||
      details.some((row) => !frozen.has(row.ruleId)) ||
      !matches(rules, decision.candidates)
    )
      return null;

    // No await between checking the ledger and recording the complete purchase.
    const key = JSON.stringify([organizationId, orderId]);
    const prior = this.orders.get(key);
    if (prior) return prior.userId === userId && matches(prior.rules, details) ? 0 : null;
    this.orders.set(key, { userId, rules });
    return details.reduce((sum, row) => sum + row.points, 0);
  }
}
