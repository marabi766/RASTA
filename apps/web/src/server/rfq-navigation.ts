import { notFound, redirect } from 'next/navigation';
import { contextHref } from '@/lib/page-context';
import { canUseDemands, hasProcurementRole } from './demand-commands';
import { webServerEnv } from './env';
import type { PageParams } from './page-context';
import { discoveryCursorSchema, rfqIdSchema } from './rfq-links';
import type { RfqSide } from './rfqs';
import type { WebSession } from './session';
import { procurementEnabled, rfqEnabled } from './rfq-capability';
import { sessionWriteRoles } from './session-organization';

export type DiscoveryView = 'buyer' | 'supplier' | 'aggregations';

// Reject even an untagged RFQ URL before login or a fallback aggregation read.
// Only pageParams can authorize carrying a cursor into the active organization.
export async function requireAggregationView(props: {
  searchParams: Promise<PageParams>;
}): Promise<void> {
  const { view } = await props.searchParams;
  if (view !== undefined && view !== 'aggregations') notFound();
}

// Mirror ADR-070's default issuer and supplier grants. Only the service can
// authorize a specific RFQ or confirm an invitation for this organization.
const ISSUER_ROLES = ['ORGANIZATION_ADMIN'];
const SUPPLIER_ROLES = ['SUPPLIER'];

export function discoveryViews(session: WebSession): readonly DiscoveryView[] {
  if (!procurementEnabled()) return [];
  const roles = sessionWriteRoles(session);
  const demands = canUseDemands(roles, webServerEnv());
  const views: DiscoveryView[] = demands ? ['aggregations'] : [];
  if (rfqEnabled()) {
    if (demands || hasProcurementRole(roles, ISSUER_ROLES)) views.push('buyer');
    if (hasProcurementRole(roles, SUPPLIER_ROLES)) views.push('supplier');
  }
  return views;
}

// An untagged URL can be refused, but cannot select a tab, side or cursor.
// A stale tag resets everything through pageParams on an organization switch.
export async function requirePermittedTarget(
  props: { searchParams: Promise<PageParams> },
  params: PageParams,
  views: readonly DiscoveryView[],
  field: 'view' | 'side',
): Promise<void> {
  const raw = await props.searchParams;
  const target = raw.ctx === undefined ? raw[field] : params[field];
  if (target === undefined) return;
  const view = field === 'view' ? discoveryView(target) : rfqSide(target)?.toLowerCase();
  if (!views.some((allowed) => allowed === view)) notFound();
}

export function discoveryView(value: unknown): DiscoveryView | undefined {
  return value === 'buyer' || value === 'supplier' || value === 'aggregations' ? value : undefined;
}

export function rfqSide(value: unknown): RfqSide | undefined {
  return value === 'BUYER' || value === 'SUPPLIER' ? value : undefined;
}

export function discoveryCursor(value: unknown): string | undefined {
  return discoveryCursorSchema.safeParse(value).data;
}

// Anonymous requests have no session to validate the tag against. Carry only the
// existing tag and navigation fields. After login pageParams verifies the tag
// against the new pin before any query field can influence a read.
const CONTEXT_TAG = /^[A-Za-z0-9_-]{16}$/u;
export async function discoveryLogin(
  props: { searchParams: Promise<PageParams> },
  id?: string,
): Promise<never> {
  if (id !== undefined && !rfqIdSchema.safeParse(id).success)
    redirect('/login?returnTo=' + encodeURIComponent('/procurement/discovery'));
  const query = await props.searchParams;
  const path =
    id === undefined
      ? '/procurement/discovery'
      : `/procurement/discovery/${encodeURIComponent(id)}`;
  const target =
    typeof query.ctx === 'string' && CONTEXT_TAG.test(query.ctx)
      ? contextHref(
          query.ctx,
          path,
          id === undefined
            ? { view: discoveryView(query.view), cursor: discoveryCursor(query.cursor) }
            : { side: rfqSide(query.side) },
        )
      : path;
  redirect(`/login?returnTo=${encodeURIComponent(target)}`);
}
