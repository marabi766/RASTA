import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import {
  issuanceHistoryDefaultLimit,
  issuanceHistoryRequest,
  type IssuancePostingSimulation,
} from './issuance-posting-simulation';
import {
  purchaseHistoryRequest,
  type PurchasePostingSimulation,
} from './purchase-posting-simulation';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';

type Purchases = Pick<PurchasePostingSimulation, 'reconcileTenant'>;
type Issuances = Pick<IssuancePostingSimulation, 'reconcileTenant'>;
type PurchaseResult = NonNullable<Awaited<ReturnType<Purchases['reconcileTenant']>>>;
type IssuanceResult = NonNullable<Awaited<ReturnType<Issuances['reconcileTenant']>>>;

const start = z.strictObject({
  organizationId: organizationIdSchema,
  purchaseLimit: purchaseHistoryRequest.shape.limit,
  issuanceLimit: issuanceHistoryRequest.shape.limit.unwrap().prefault(issuanceHistoryDefaultLimit),
});
type Page = Readonly<{ cursor?: string; limit: number }>;
type Continuation = Readonly<{
  organizationId: string;
  purchases: Page | null;
  issuances: Page | null;
}>;
type Recovery = {
  purchases: PurchaseResult['items'] | null;
  issuances: IssuanceResult['items'] | null;
  next: Continuation | null;
};

function advance(page: Page, result: PurchaseResult | IssuanceResult): Page | null {
  // A retry can coexist with nextCursor. Replay the pinned range first.
  if (result.retryPage) return Object.freeze({ ...result.retryPage });
  return result.nextCursor === undefined
    ? null
    : Object.freeze({ cursor: result.nextCursor, limit: page.limit });
}

/** Local points fixtures only. Pass next back unchanged to this instance.
 * A null stream is exhausted. If either store refuses a page, no continuation
 * is issued. Retrying the same input is safe even if its sibling already ran. */
export class RewardFixtureRecovery {
  // Validate both positions before either store can offset points. Frozen local
  // continuations cannot be spliced across tenants or unrelated fixture stores.
  readonly #continuations = new WeakSet<object>();

  constructor(
    private readonly purchases: Purchases,
    private readonly issuances: Issuances,
  ) {}

  private request(input: unknown): Continuation | null {
    if (!input || typeof input !== 'object') return null;
    if (this.#continuations.has(input)) return input as Continuation;
    const initial = start.safeParse(input).data;
    if (!initial) return null;
    return {
      organizationId: initial.organizationId,
      purchases: { limit: initial.purchaseLimit },
      issuances: { limit: initial.issuanceLimit },
    };
  }

  async reconcileTenant(input: unknown, asOf: Date): Promise<Recovery | null> {
    const request = this.request(input);
    if (!request || !canAccessPurchaseReservation(request.organizationId)) return null;
    const cutoff = z.date().safeParse(asOf).data;
    if (!cutoff) return null;

    const { organizationId, purchases, issuances } = request;
    const [orders, awards] = await Promise.all([
      purchases && this.purchases.reconcileTenant({ organizationId, ...purchases }),
      issuances &&
        this.issuances.reconcileTenant({ organizationId, ...issuances }, new Date(cutoff)),
    ]);
    if (
      !canAccessPurchaseReservation(organizationId) ||
      (purchases && !orders) ||
      (issuances && !awards)
    )
      return null;

    const nextOrders = purchases && orders && advance(purchases, orders);
    const nextAwards = issuances && awards && advance(issuances, awards);
    const next =
      nextOrders || nextAwards
        ? Object.freeze({ organizationId, purchases: nextOrders, issuances: nextAwards })
        : null;
    if (next) this.#continuations.add(next);
    return { purchases: orders?.items ?? null, issuances: awards?.items ?? null, next };
  }
}
