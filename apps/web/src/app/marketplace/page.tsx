import { redirect } from 'next/navigation';
import { AppShell, TopBar } from '@/ui';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode } from '@/server/demo-mode';
import {
  OFFER_SORTS,
  PRODUCT_SEARCH_LIMITS,
  searchProducts,
  type ProductSearchQuery,
} from '@/server/marketplace';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { MarketplaceScreen } from './MarketplaceScreen';
import { actingOrganizationId, actingScope } from '@/server/session-organization';
import { pageContext, pageParams } from '@/server/page-context';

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

function one(value: string | string[] | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sortOf(value: string | string[] | undefined): (typeof OFFER_SORTS)[number] | undefined {
  const raw = one(value);
  return raw && (OFFER_SORTS as readonly string[]).includes(raw)
    ? (raw as (typeof OFFER_SORTS)[number])
    : undefined;
}

export default async function MarketplacePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/marketplace');

  const params = await pageParams(session, searchParams);
  const query: ProductSearchQuery = {
    q: one(params.q),
    category: one(params.category),
    sort: sortOf(params.sort),
    limit: PRODUCT_SEARCH_LIMITS.find((limit) => String(limit) === params.limit),
  };

  const result = await searchProducts(session, query);

  const demoMode = await fetchDemoMode(session);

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
        result={result}
        query={{ ...query, context: pageContext(session) }}
        demoMode={demoMode}
      />
    </AppShell>
  );
}
