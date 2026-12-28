import { SELLER_OFFERS } from '@/app/nav';
import { hasSellerRole } from '@/server/portal-nav';
import { provincePageEnabled } from '@/server/province';
import { OVERSIGHT_ROLE } from '@/server/roles-guard';

// A navigation hint only. Check the acting organization's roles on both pages.
export const SELLER_PREVIEW = { from: 'seller-offers' } as const;

// Keep product links distinct from static marketplace routes such as /offers.
export const PRODUCT_SEGMENT = /^PRD[_-][A-Za-z0-9_-]{1,60}$/;

export function canPreviewAsSeller(roles: readonly string[] | null): boolean {
  return (
    roles !== null &&
    hasSellerRole(roles) &&
    !roles.includes(OVERSIGHT_ROLE) &&
    provincePageEnabled('/marketplace') &&
    provincePageEnabled(SELLER_OFFERS)
  );
}
