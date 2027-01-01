import { AGGREGATIONS, BUYER_RFQS, DEMANDS_NAV_ITEM, SELLER_OFFERS } from '@/app/nav';
import { rfqHref } from '@/app/procurement/ProcurementLinks';
import { supplierRecordHref, supplierRecordScope } from '@/app/suppliers/supplier-record-link';
import { PRODUCT_ID_PATTERN } from '@/lib/demand-commands';
import { MONEY_EFFECTS, mayOffer } from '@/lib/demo-mode';
import { withoutBidiControls } from '@/lib/format';
import { contextHref } from '@/lib/page-context';
import { fetchAssets, type ReadResult } from '@/server/assets';
import { fetchDemoMode } from '@/server/demo-mode';
import { fetchWarehouses } from '@/server/inventory';
import { searchProducts, type Product } from '@/server/marketplace';
import { fetchOrders } from '@/server/orders';
import { pageContext, pageHref } from '@/server/page-context';
import { canPlaceOrder } from '@/server/place-order';
import { hasSellerRole } from '@/server/portal-nav';
import { fetchProjects } from '@/server/projects';
import { discoveryViews } from '@/server/rfq-capability';
import { fetchRfqs } from '@/server/rfqs';
import { OVERSIGHT_ROLE } from '@/server/roles-guard';
import { listSellerOffers } from '@/server/seller-offers';
import type { WebSession } from '@/server/session';
import { actingOrganizationId, sessionRoles } from '@/server/session-organization';
import { fetchSuppliers } from '@/server/suppliers';

import type { RecordSearchGroup, SearchEntry } from './match';

export const SEARCH_RECORDS_PER_SOURCE = 20;
export const SUPPLIER_DIRECTORY = '/suppliers';
const SEARCH_SOURCE_DEADLINE_MS = 1200;
const BUYER_QUERY = { role: 'BUYER' } as const;
const SUPPLIER_QUERY = { role: 'SUPPLIER' } as const;
// Control characters can disguise a reference and lone surrogates break URL encoding.
const UNSAFE_SUPPLIER_ID = /[\p{Cc}\p{Cf}\p{Cs}]/u;

function supplierSearchHref(context: string, path = SUPPLIER_DIRECTORY): string {
  return contextHref(context, path, {}, { bindPath: true });
}

export interface SearchRecordCoverage {
  readonly group: RecordSearchGroup;
  readonly label: string;
  readonly href: string;
  readonly state: 'READY' | 'UNAVAILABLE';
  readonly count: number;
  readonly limited: boolean;
}

interface SourcePage<T> {
  readonly items: readonly T[];
  readonly hasMore?: boolean;
  readonly nextCursor?: string | null;
}

export interface SearchResultEntry extends SearchEntry {
  readonly demandHref?: string;
}

type EntryProjection<T> = (item: T) => {
  title: string;
  identifier: string;
  href: string;
  demandHref?: string;
} | null;

interface SourceResult {
  readonly entries: SearchResultEntry[];
  readonly coverage: SearchRecordCoverage | null;
}

/**
 * Each source gets the same independent deadline. Search still responds with
 * the pages and records that loaded when another upstream is slow or fails.
 */
export async function readWithinSearchDeadline<T>(request: Promise<T>): Promise<T | null> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<null>((resolve) => {
      timeout = setTimeout(() => resolve(null), SEARCH_SOURCE_DEADLINE_MS);
    });
    return await Promise.race([request, deadline]);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function readSource<T extends { readonly id: string }>(
  group: RecordSearchGroup,
  label: string,
  href: string,
  request: Promise<ReadResult<SourcePage<T>> | { readonly kind: `INVALID_${string}` }>,
  projection: EntryProjection<T> | Promise<EntryProjection<T>>,
): Promise<SourceResult> {
  const [result, toEntry] = await Promise.all([readWithinSearchDeadline(request), projection]);
  if (result?.kind === 'FORBIDDEN') return { entries: [], coverage: null };
  if (result?.kind !== 'OK') {
    return {
      entries: [],
      coverage: { group, label, href, state: 'UNAVAILABLE', count: 0, limited: false },
    };
  }

  const entries = result.data.items
    .slice(0, SEARCH_RECORDS_PER_SOURCE)
    .flatMap((item): SearchResultEntry[] => {
      const entry = toEntry(item);
      return entry ? [{ ...entry, id: group + ':' + item.id, group }] : [];
    });
  return {
    entries,
    coverage: {
      group,
      label,
      href,
      state: 'READY',
      count: entries.length,
      limited:
        result.data.hasMore === true ||
        Boolean(result.data.nextCursor) ||
        result.data.items.length > SEARCH_RECORDS_PER_SOURCE,
    },
  };
}

// Read disclosure once alongside the catalogue, within the same search budget.
async function productProjection(
  session: WebSession,
  visibleLinks: ReadonlySet<string>,
): Promise<EntryProjection<Product>> {
  const canRequest =
    visibleLinks.has(DEMANDS_NAV_ITEM.href) &&
    canPlaceOrder(sessionRoles(session) ?? []) &&
    discoveryViews(session).includes('aggregations');
  const suggestDemand =
    canRequest &&
    !mayOffer(
      (await readWithinSearchDeadline(fetchDemoMode(session))) ?? 'UNKNOWN',
      MONEY_EFFECTS.placeOrder,
    );

  return ({ id, name, sku, kind }) => ({
    title: name,
    identifier: sku,
    href: '/marketplace/' + encodeURIComponent(id),
    ...(suggestDemand && kind === 'GOOD' && PRODUCT_ID_PATTERN.test(id)
      ? { demandHref: pageHref(session, DEMANDS_NAV_ITEM.href, { q: id }) }
      : {}),
  });
}

/** Every operational reader keeps the credential pinned to the active tenant. */
export function readOperationalSearchSources(
  session: WebSession,
  visibleLinks: ReadonlySet<string>,
): Promise<SourceResult>[] {
  if (actingOrganizationId(session) === null) return [];
  const reads: Promise<SourceResult>[] = [];
  if (visibleLinks.has('/marketplace')) {
    reads.push(
      readSource(
        'product',
        'کالاها و خدمات',
        '/marketplace',
        searchProducts(session),
        productProjection(session, visibleLinks),
      ),
    );
  }
  if (visibleLinks.has('/orders')) {
    const roles = sessionRoles(session) ?? [];
    if (canPlaceOrder(roles)) {
      reads.push(
        readSource(
          'order',
          'سفارش‌های خرید',
          '/orders',
          fetchOrders(session, BUYER_QUERY),
          ({ id }) => ({
            title: 'سفارش خرید',
            identifier: id,
            href: pageHref(session, '/orders/' + encodeURIComponent(id), BUYER_QUERY),
          }),
        ),
      );
    }
    if (!roles.includes(OVERSIGHT_ROLE) && hasSellerRole(roles)) {
      reads.push(
        readSource(
          'supplierOrder',
          'سفارش‌های دریافتی',
          pageHref(session, '/orders', SUPPLIER_QUERY),
          fetchOrders(session, SUPPLIER_QUERY),
          ({ id }) => ({
            title: 'سفارش دریافتی',
            identifier: id,
            href: pageHref(session, '/orders/' + encodeURIComponent(id), SUPPLIER_QUERY),
          }),
        ),
      );
    }
  }
  if (visibleLinks.has(BUYER_RFQS)) {
    const context = pageContext(session);
    reads.push(
      readSource(
        'buyerRfq',
        'استعلام‌های خرید',
        contextHref(context, AGGREGATIONS, { view: 'buyer' }),
        fetchRfqs(session, 'BUYER'),
        ({ id }) => ({
          title: 'استعلام خرید',
          identifier: id,
          href: rfqHref(context, id, 'BUYER'),
        }),
      ),
    );
  }
  if (visibleLinks.has(SELLER_OFFERS)) {
    reads.push(
      readSource(
        'sellerOffer',
        'پیشنهادهای فروش سازمان',
        SELLER_OFFERS,
        listSellerOffers(session),
        ({ id }) => ({
          title: 'پیشنهاد فروش',
          identifier: id,
          href: pageHref(session, SELLER_OFFERS, { offerQ: id }),
        }),
      ),
    );
  }
  const scope = visibleLinks.has(SUPPLIER_DIRECTORY) && supplierRecordScope(session);
  if (scope) {
    const context = pageContext(session);
    reads.push(
      readSource(
        'supplier',
        'تأمین‌کنندگان',
        supplierSearchHref(context),
        fetchSuppliers(session, {
          limit: SEARCH_RECORDS_PER_SOURCE,
          ...(scope.kind === 'ORGANIZATION' ? { organizationIds: [scope.organizationId] } : {}),
        }),
        (supplier) => {
          // The directory spans organizations. Only project a name if this reader can open the record.
          if (!supplier.organizationId.trim() || UNSAFE_SUPPLIER_ID.test(supplier.id)) return null;
          const path = supplierRecordHref(scope, supplier);
          if (!path) return null;
          const title = withoutBidiControls(supplier.displayName).trim();
          if (!title) return null;
          return {
            title,
            identifier: supplier.id,
            href: supplierSearchHref(context, path),
          };
        },
      ),
    );
  }
  if (visibleLinks.has('/assets')) {
    reads.push(
      readSource('asset', 'ماشین‌آلات', '/assets', fetchAssets(session), ({ id, name }) => ({
        title: name,
        identifier: id,
        href: '/assets/' + encodeURIComponent(id),
      })),
    );
  }
  if (visibleLinks.has('/projects')) {
    reads.push(
      readSource('project', 'پروژه‌ها', '/projects', fetchProjects(session), ({ id, title }) => ({
        title,
        identifier: id,
        href: '/projects/' + encodeURIComponent(id),
      })),
    );
  }
  if (visibleLinks.has('/inventory')) {
    reads.push(
      readSource(
        'warehouse',
        'انبارها',
        '/inventory',
        fetchWarehouses(session),
        ({ id, name }) => ({
          title: name,
          identifier: id,
          href: pageHref(session, '/inventory', { warehouse: id }),
        }),
      ),
    );
  }
  return reads;
}
