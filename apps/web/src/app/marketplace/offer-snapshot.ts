import { moneySchema } from '@rasta/contracts';
import { PLACE_ORDER_LIMITS } from '@/lib/place-order-fields';
import type { Offer } from '@/server/marketplace';

// The signed version and the service's createOrderSchema both require an INT.
const MAX_OFFER_VERSION = 2_147_483_647;
const MAX_OFFER_ID_LENGTH = 64;

export function maximumQuantity(offer: Offer): number {
  return Math.min(offer.availableQuantity, PLACE_ORDER_LIMITS.quantity.max);
}

export function hasPermittedQuantity(offer: Offer): boolean {
  return (
    Number.isSafeInteger(offer.minimumQuantity) &&
    Number.isSafeInteger(offer.availableQuantity) &&
    offer.minimumQuantity >= 1 &&
    offer.minimumQuantity <= maximumQuantity(offer)
  );
}

export function validOfferPrice(offer: Offer): boolean {
  const { unitPriceMinor: amountMinor, currency } = offer;
  return moneySchema.safeParse({ amountMinor, currency }).success;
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
      !validOfferPrice(offer)
    ) {
      return false;
    }
    ids.add(offer.id);
  }
  return true;
}
