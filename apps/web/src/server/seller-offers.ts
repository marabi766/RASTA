import { amountMinorSchema, currencySchema } from '@rasta/contracts';
import { z } from 'zod';
import type { ReadResult } from './assets';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import type { WebSession } from './session';
import { sessionAuthority, tenantCredential } from './session-organization';

// Mirror the catalogue's list permission and auditor veto. The service authorizes every read.
const SELLER_READ_ROLES = new Set([
  'SUPPLIER',
  'ORGANIZATION_ADMIN',
  'UNION_ADMIN',
  'SYSTEM_ADMIN',
]);
const MAX_DECLARED_QUANTITY = 10_000_000;
const MAX_ID_LENGTH = 64;
const catalogueId = z
  .string()
  .max(MAX_ID_LENGTH)
  .regex(/^[A-Za-z0-9_-]+$/);

const sellerOffer = z.object({
  id: catalogueId,
  productId: catalogueId,
  supplierOrganizationId: z.string(),
  status: z.enum(['DRAFT', 'PUBLISHED', 'SUSPENDED', 'WITHDRAWN']),
  unitPriceMinor: amountMinorSchema,
  currency: currencySchema,
  availableQuantity: z.number().int().min(0).max(MAX_DECLARED_QUANTITY),
});

const MAX_PAGE_SIZE = 100;
const sellerPage = z
  .object({ items: z.array(sellerOffer).max(MAX_PAGE_SIZE), nextCursor: catalogueId.nullable() })
  .refine(({ items, nextCursor }) => nextCursor === null || nextCursor === items.at(-1)?.id);
export type SellerOffer = z.infer<typeof sellerOffer>;
type SellerOffersResult =
  | Exclude<ReadResult<z.infer<typeof sellerPage>>, { kind: 'NOT_FOUND' }>
  | { kind: 'INVALID_CURSOR' };

export async function listSellerOffers(
  session: WebSession,
  cursor?: string | string[],
): Promise<SellerOffersResult> {
  const authority = sessionAuthority(session);
  if (
    !authority?.organizationId ||
    authority.roles.includes('AUDITOR') ||
    !authority.roles.some((role) => SELLER_READ_ROLES.has(role))
  ) {
    return { kind: 'FORBIDDEN' };
  }

  const anchor = catalogueId.optional().safeParse(cursor);
  if (!anchor.success) return { kind: 'INVALID_CURSOR' };
  const query = anchor.data ? `?cursor=${encodeURIComponent(anchor.data)}` : '';
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `/v1/offers${query}`,
      credential: tenantCredential(session),
    });

    // A mixed response must never become a partial list or an apparent empty catalogue.
    const parsed = sellerPage.safeParse(response.data);
    if (
      !parsed.success ||
      parsed.data.items.some(
        (offer) =>
          offer.supplierOrganizationId !== authority.organizationId || offer.id === anchor.data,
      ) ||
      new Set(parsed.data.items.map((offer) => offer.id)).size !== parsed.data.items.length
    ) {
      return { kind: 'MALFORMED', correlationId: response.correlationId };
    }
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 400 && anchor.data) return { kind: 'INVALID_CURSOR' };
    if (error.status === 403) return { kind: 'FORBIDDEN' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}
