import { MAX_AMOUNT_MINOR, moneySchema } from '@rasta/contracts';
import { PLACE_ORDER_LIMITS } from '@/lib/place-order-fields';
import type { Offer } from '@/server/marketplace';

// The signed version and the service's createOrderSchema both require an INT.
const MAX_OFFER_VERSION = 2_147_483_647;
const MAX_OFFER_ID_LENGTH = 64;
const CATALOGUE_ID = /^[A-Za-z0-9_-]+$/;

/** Match the seller catalogue's ID alphabet when building public fragment targets. */
export function offerRowId(offerId: string): string | undefined {
  return offerId.length <= MAX_OFFER_ID_LENGTH && CATALOGUE_ID.test(offerId)
    ? `offer-${offerId}`
    : undefined;
}

// Zero is valid money for comparison, but cannot fund a single-line order.
function comparisonPrice({ unitPriceMinor: amountMinor, currency }: Offer): bigint | null {
  return moneySchema.safeParse({ amountMinor, currency }).success ? BigInt(amountMinor) : null;
}

export function validOfferPrice(offer: Offer): boolean {
  const price = comparisonPrice(offer);
  return price !== null && price > 0n;
}

export function maximumQuantity(offer: Offer): number {
  const price = comparisonPrice(offer);
  if (price === null || price === 0n) return 0;
  const cap = PLACE_ORDER_LIMITS.quantity.max;
  // Only convert a bounded unit count to number.
  const byAmount = MAX_AMOUNT_MINOR / price;
  return Math.min(offer.availableQuantity, byAmount < BigInt(cap) ? Number(byAmount) : cap);
}

export function minimumAmountIssue(offer: Offer): string | null {
  const price = comparisonPrice(offer);
  if (price === null || !Number.isSafeInteger(offer.minimumQuantity)) return null;
  if (price === 0n) return 'مبلغ سفارش باید بیشتر از صفر باشد';
  return price * BigInt(offer.minimumQuantity) > MAX_AMOUNT_MINOR
    ? 'مبلغ حداقل سفارش از سقف مجاز بیشتر است'
    : null;
}

export function hasPermittedQuantity(offer: Offer): boolean {
  return (
    Number.isSafeInteger(offer.minimumQuantity) &&
    Number.isSafeInteger(offer.availableQuantity) &&
    offer.minimumQuantity >= 1 &&
    offer.minimumQuantity <= maximumQuantity(offer)
  );
}

export interface OfferLeaders {
  readonly cheapest: Offer;
  readonly fastest: Offer;
}

// Break ties on the other term first so an offer winning both needs no choice.
function ranksFirst(offer: Offer, current: Offer | undefined, by: keyof OfferLeaders): boolean {
  if (!current) return true;
  const price = BigInt(offer.unitPriceMinor) - BigInt(current.unitPriceMinor);
  const days = offer.leadTimeDays - current.leadTimeDays;
  const difference = by === 'cheapest' ? price || days : days || price;
  return difference ? difference < 0 : offer.id < current.id;
}

/** Rank a validated snapshot independently of the order in which the rows arrived. */
export function offerLeaders(
  offers: readonly Offer[],
  buyerOrganizationId: string | null,
  quantity: number | undefined,
): OfferLeaders | null {
  if (!buyerOrganizationId) return null;
  let cheapest: Offer | undefined;
  let fastest: Offer | undefined;
  for (const offer of offers) {
    if (
      offer.supplierQualification !== 'QUALIFIED' ||
      offer.supplierOrganizationId === buyerOrganizationId ||
      !hasPermittedQuantity(offer) ||
      (quantity !== undefined &&
        (quantity < offer.minimumQuantity || quantity > maximumQuantity(offer)))
    )
      continue;

    if (ranksFirst(offer, cheapest, 'cheapest')) cheapest = offer;
    if (ranksFirst(offer, fastest, 'fastest')) fastest = offer;
  }
  return cheapest && fastest ? { cheapest, fastest } : null;
}

/** A duplicate id could pair the first row's price with the last row's signed version. */
export function validOfferSnapshot(productId: string, offers: readonly Offer[]): boolean {
  const ids = new Set<string>();
  for (const offer of offers) {
    if (
      offer.productId !== productId ||
      !offer.id ||
      offer.id !== offer.id.trim() ||
      offer.id.length > MAX_OFFER_ID_LENGTH ||
      ids.has(offer.id) ||
      !offer.supplierOrganizationId ||
      offer.supplierOrganizationId !== offer.supplierOrganizationId.trim() ||
      offer.version > MAX_OFFER_VERSION ||
      offer.minimumQuantity < 1 ||
      offer.availableQuantity < 0 ||
      comparisonPrice(offer) === null
    ) {
      return false;
    }
    ids.add(offer.id);
  }
  return true;
}
