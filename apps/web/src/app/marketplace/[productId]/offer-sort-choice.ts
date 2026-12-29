import type { InContext } from '@/lib/page-context';
import { fingerprintOf } from '@/lib/record-fingerprint';
import type { Binding } from '@/lib/unresolved-tenancy';
import type { Offer, ProductSearchRequest } from '@/server/marketplace';
import type { OfferLeaders } from '../offer-snapshot';

// A GET reloads the document. Carry only two fingerprints to the next
// comparison in this tab, never an id, a stamp or an order submission key.
export interface SortChoice {
  readonly page: string;
  readonly terms: string;
}

const SORT_CHOICE_KEY = 'rasta.marketplace.sort-choice.v1';
const SORT_CHOICE_MAX_AGE_MS = 60_000;

export type CataloguePick = keyof OfferLeaders;

export function reviewedOffer(page: string, offer: Offer): string {
  return fingerprintOf(
    JSON.stringify([
      page,
      offer.id,
      offer.productId,
      offer.supplierOrganizationId,
      offer.version,
      offer.unitPriceMinor,
      offer.currency,
      offer.minimumQuantity,
      offer.availableQuantity,
      offer.leadTimeDays,
    ]),
  );
}

/** Recomputed on comparison from the current eligible winner for the requested terms. */
export function catalogueChoice(
  binding: Binding,
  {
    context,
    q,
    category,
    sort,
    quantity,
    limit,
    cursor,
  }: InContext<ProductSearchRequest & { quantity?: string }>,
  unit: string,
  pick: CataloguePick,
  offer: Offer,
): SortChoice {
  const page = fingerprintOf(
    JSON.stringify([
      'catalogue',
      binding.session,
      binding.owner,
      context,
      q,
      category,
      sort,
      quantity,
      limit,
      cursor,
      unit,
      pick,
    ]),
  );
  return { page, terms: reviewedOffer(page, offer) };
}

export function saveSortedChoice(choice: SortChoice | null): void {
  try {
    window.sessionStorage.removeItem(SORT_CHOICE_KEY);
    if (choice) {
      window.sessionStorage.setItem(
        SORT_CHOICE_KEY,
        `${Date.now()}:${choice.page}:${choice.terms}`,
      );
    }
  } catch {
    // Storage may be disabled. Keep the normal GET and require a new choice.
  }
}

export function takeSortedChoice(): SortChoice | null {
  try {
    const saved = window.sessionStorage.getItem(SORT_CHOICE_KEY);
    if (saved === null) return null;
    window.sessionStorage.removeItem(SORT_CHOICE_KEY);
    const [time, page, terms, extra] = saved.split(':', 4);
    const age = Date.now() - Number(time);
    if (!page || !terms || extra !== undefined) return null;
    if (!Number.isSafeInteger(age) || age < 0 || age > SORT_CHOICE_MAX_AGE_MS) return null;
    return { page, terms };
  } catch {
    return null;
  }
}
