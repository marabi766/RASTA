import { redirect } from 'next/navigation';
import type { ReactElement } from 'react';
import { z } from 'zod';
import { canonicalQuantity } from '@/lib/place-order-fields';
import { AppShell, TopBar } from '@/ui';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode } from '@/server/demo-mode';
import { webServerEnv } from '@/server/env';
import {
  catalogueCursor,
  catalogueQuery,
  OFFER_SORTS,
  PRODUCT_SEARCH_LIMITS,
  searchProducts,
  type ProductSearchRequest,
} from '@/server/marketplace';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import {
  MAX_CATALOGUE_CATEGORY,
  MarketplaceScreen,
  type MarketplaceScreenProps,
} from './MarketplaceScreen';
import {
  actingOrganizationId,
  actingScope,
  sessionWriteRoles,
} from '@/server/session-organization';
import { canPlaceOrder } from '@/server/place-order';
import { submissionBinding } from '@/server/submission';
import { pageContext, pageParams, type PageParams } from '@/server/page-context';
import { signPayload, verifyPayload } from '@/server/signed-payload';

/**
 * The `/marketplace` route — جست‌وجوی کالا و خدمت (docs/16 § ۱۶٫۶, role
 * `PROCUREMENT_USER`).
 *
 * Read-only, matching `docs/16`'s page map: search and compare, never list-
 * your-own-offers or publish — those are `SUPPLIER` actions with no screen
 * here. **No role check here** either, for the same reason every other read
 * screen in this portal has none: hiding a control is not a security control
 * (`docs/16 § ۱۶٫۱۱`).
 */
export const dynamic = 'force-dynamic';

const RETRY_PURPOSE = 'marketplace-catalogue-retry';
const RETRY_CONTEXT_SCHEMA = z.object({});
const RETRYABLE_CLIENT_STATUSES = new Set([408, 429]);
const SERVER_ERROR_RANGE = { min: 500, max: 599 } as const;
const searchText = catalogueQuery.regex(/^\P{Cc}*$/u);
const searchTerm = searchText.optional();
const categoryTerm = searchText.max(MAX_CATALOGUE_CATEGORY).optional();

function nonBlank(value: string | string[] | undefined): string | string[] | undefined {
  return typeof value === 'string' ? value.trim() || undefined : value;
}

function sortOf(value: string | string[] | undefined): (typeof OFFER_SORTS)[number] | undefined {
  const raw = nonBlank(value);
  return OFFER_SORTS.find((sort) => sort === raw);
}

function requestedQuantity(value: string | string[] | undefined): string | null | undefined {
  if (value === undefined || value === '') return undefined;
  return typeof value === 'string' ? canonicalQuantity(value) : null;
}

export default async function MarketplacePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/marketplace');

  // ctx is shared within an organization. A retry also belongs to this login.
  // The signed marker contains only an expiry, never a filter or an identity.
  const scoped = await pageParams(session, searchParams);
  const params: PageParams =
    scoped.retryContext === undefined ||
    verifyPayload(session, RETRY_PURPOSE, scoped.retryContext, RETRY_CONTEXT_SCHEMA)
      ? scoped
      : {};
  const q = searchTerm.safeParse(nonBlank(params.q));
  const category = categoryTerm.safeParse(nonBlank(params.category));
  // Only an absent cursor starts a search. Never turn a malformed link into fresh results.
  const cursor = catalogueCursor.optional().safeParse(params.cursor);
  const query: ProductSearchRequest = {
    q: q.data,
    category: category.data,
    sort: sortOf(params.sort),
    limit: PRODUCT_SEARCH_LIMITS.find((limit) => String(limit) === params.limit),
    cursor: cursor.data,
  };

  // Quantity applies to the returned offer snapshots, outside the catalogue API query.
  const quantity = requestedQuantity(params.quantity);
  let result: MarketplaceScreenProps['result'];
  if (quantity === null) result = { kind: 'INVALID_QUANTITY' };
  else if (!q.success || !category.success) result = { kind: 'INVALID_FILTERS' };
  else if (!cursor.success) result = { kind: 'INVALID_CURSOR' };
  else result = await searchProducts(session, query);

  const retryContext =
    result.kind === 'UNAVAILABLE' &&
    (RETRYABLE_CLIENT_STATUSES.has(result.status) ||
      (result.status >= SERVER_ERROR_RANGE.min && result.status <= SERVER_ERROR_RANGE.max))
      ? signPayload(session, RETRY_PURPOSE, {}, webServerEnv().WEB_SESSION_MAX_AGE_SECONDS)
      : undefined;

  const demoMode = await fetchDemoMode(session);
  const roles = demoMode === 'SIMULATED' ? sessionWriteRoles(session) : null;

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/marketplace" />}
    >
      <MarketplaceScreen
        buyerOrganizationId={actingOrganizationId(session)}
        choiceBinding={roles && canPlaceOrder(roles) ? submissionBinding(session) : undefined}
        result={result}
        retryContext={retryContext}
        query={{ ...query, quantity: quantity ?? undefined, context: pageContext(session) }}
        demoMode={demoMode}
      />
    </AppShell>
  );
}
