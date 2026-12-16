import { notFound, redirect } from 'next/navigation';
import { contextHref } from '@/lib/page-context';
import { canUseDemands } from './demand-commands';
import { webServerEnv } from './env';
import type { PageParams } from './page-context';
import { discoveryCursorSchema, rfqIdSchema } from './rfq-links';
import type { RfqSide } from './rfqs';
import type { WebSession } from './session';
import { sessionRoles } from './session-organization';

export type DiscoveryView = 'buyer' | 'supplier' | 'aggregations';

// Reject even an untagged RFQ URL before login or a fallback aggregation read.
// Only pageParams can authorize carrying a cursor into the active organization.
export async function requireAggregationView(props: {
  searchParams: Promise<PageParams>;
}): Promise<void> {
  const { view } = await props.searchParams;
  if (view !== undefined && view !== 'aggregations') notFound();
}

export function defaultView(session: WebSession): DiscoveryView {
  const roles = sessionRoles(session);
  if (canUseDemands(roles, webServerEnv())) return 'aggregations';
  // A landing preference only. The service decides the configured grants and invitations.
  return roles?.includes('SUPPLIER') ? 'supplier' : 'buyer';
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
