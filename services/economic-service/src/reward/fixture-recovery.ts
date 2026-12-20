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

// Bound both evidence reads and retained results, even as new fixtures arrive.
const maxPagesPerRun = 10;
const pageBudget = z.number().int().min(1).max(maxPagesPerRun);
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
type RecoveryRequest = Readonly<{ position: Continuation; cutoff: number }>;
type PageItems = {
  purchases: PurchaseResult['items'] | null;
  issuances: IssuanceResult['items'] | null;
};
type Recovery = PageItems & { next: Continuation | null };
type RecoveryRun = { pages: PageItems[] } & (
  | { stopReason: 'EXHAUSTED'; next: null }
  | { stopReason: 'RETRY' | 'BUDGET_EXHAUSTED'; next: Continuation }
);

function advance(page: Page, result: PurchaseResult | IssuanceResult): Page | null {
  // A retry can coexist with nextCursor. Replay the pinned range first.
  if (result.retryPage) return Object.freeze({ ...result.retryPage });
  return result.nextCursor === undefined
    ? null
    : Object.freeze({ cursor: result.nextCursor, limit: page.limit });
}

/** Local points fixtures only. Pass next back unchanged to this instance.
 * Both cursors resume the original scan. Only a fresh start sets a new cutoff.
 * A null stream is exhausted. If either store refuses a page, no continuation
 * is issued. Retrying the same input is safe even if its sibling already ran. */
export class RewardFixtureRecovery {
  // Validate both positions before either store can offset points. Frozen local
  // continuations cannot be spliced across tenants or unrelated fixture stores.
  readonly #continuations = new WeakMap<object, RecoveryRequest>();

  constructor(
    private readonly purchases: Purchases,
    private readonly issuances: Issuances,
  ) {}

  #request(input: unknown, asOf: Date): RecoveryRequest | null {
    if (!input || typeof input !== 'object') return null;
    const cutoff = z.date().safeParse(asOf).data?.getTime();
    if (cutoff === undefined) return null;
    const saved = this.#continuations.get(input);
    if (saved) return saved;
    const initial = start.safeParse(input).data;
    if (!initial) return null;
    return {
      cutoff,
      position: {
        organizationId: initial.organizationId,
        purchases: { limit: initial.purchaseLimit },
        issuances: { limit: initial.issuanceLimit },
      },
    };
  }

  async reconcileTenant(input: unknown, asOf: Date): Promise<Recovery | null> {
    const request = this.#request(input, asOf);
    if (!request) return null;
    const result = await this.#reconcilePage(request.position, request.cutoff);
    return result?.page ?? null;
  }

  /** One budget unit covers one page of each unfinished stream. A retry
   * ends the run immediately, even when it also consumes the last unit. */
  async runTenant(input: unknown, asOf: Date, maxPages: number): Promise<RecoveryRun | null> {
    const budget = pageBudget.safeParse(maxPages).data;
    const request = this.#request(input, asOf);
    if (!budget || !request) return null;

    const pages: PageItems[] = [];
    let position = request.position;
    while (pages.length < budget) {
      const result = await this.#reconcilePage(position, request.cutoff);
      if (!result) return null;
      const { next, ...items } = result.page;
      pages.push(items);
      if (!next) return { pages, stopReason: 'EXHAUSTED', next: null };
      if (result.retry) return { pages, stopReason: 'RETRY', next };
      position = next;
    }
    return { pages, stopReason: 'BUDGET_EXHAUSTED', next: position };
  }

  async #reconcilePage(
    request: Continuation,
    cutoff: number,
  ): Promise<{ page: Recovery; retry: boolean } | null> {
    const { organizationId, purchases, issuances } = request;
    if (!canAccessPurchaseReservation(organizationId)) return null;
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
    if (next) this.#continuations.set(next, { position: next, cutoff });
    return {
      page: { purchases: orders?.items ?? null, issuances: awards?.items ?? null, next },
      retry: !!(orders?.retryPage || awards?.retryPage),
    };
  }
}
