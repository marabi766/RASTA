import { RFQ_STATES } from '@rasta/contracts';
import { notFound, redirect } from 'next/navigation';
import { z } from 'zod';
import { contextHref } from '@/lib/page-context';
import type { PageParams } from './page-context';
import { discoveryCursorSchema, rfqIdSchema } from './rfq-links';
import type { RfqSide } from './rfqs';
import type { DiscoveryView } from './rfq-capability';
export { discoveryViews, type DiscoveryView } from './rfq-capability';

// Reject even an untagged RFQ URL before login or a fallback aggregation read.
// Only pageParams can authorize carrying a cursor into the active organization.
export async function requireAggregationView(props: {
  searchParams: Promise<PageParams>;
}): Promise<void> {
  const { view } = await props.searchParams;
  if (view !== undefined && view !== 'aggregations') notFound();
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
  // A status link stripped by page context must never open an editable invitation.
  if (field === 'side' && raw.quotation !== undefined && params.quotation === undefined) notFound();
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

const rfqStatus = z.enum(RFQ_STATES).optional();
export const rfqListStateSchema = z.object({
  from: z.undefined().optional(),
  status: rfqStatus,
  cursor: discoveryCursorSchema.optional(),
});
export const quotationStatusQuery = z.strictObject({
  ...rfqListStateSchema.shape,
  side: z.literal('SUPPLIER'),
  quotation: z.literal('status'),
});
const windowStatus = z.literal('OPEN').optional();
type DiscoveryFilter =
  | { view: 'aggregations'; status: z.infer<typeof windowStatus> }
  | { view: Exclude<DiscoveryView, 'aggregations'> | undefined; status: z.infer<typeof rfqStatus> };

export function discoveryFilter(view: DiscoveryView | undefined, value: unknown): DiscoveryFilter {
  const status = value === '' ? undefined : value;
  if (view === 'aggregations') {
    const parsed = windowStatus.safeParse(status);
    if (!parsed.success) notFound();
    return { view, status: parsed.data };
  }
  const parsed = rfqStatus.safeParse(status);
  if (!parsed.success) notFound();
  return { view, status: parsed.data };
}

// Anonymous requests have no session to validate the tag against. Carry only the
// existing tag and navigation fields. After login pageParams verifies the tag
// against the new pin before any query field can influence a read.
const CONTEXT_TAG = /^[A-Za-z0-9_-]{16}$/u;
const quotationLoginQuery = quotationStatusQuery.extend({ ctx: z.string().regex(CONTEXT_TAG) });

export async function discoveryLogin(
  props: { searchParams: Promise<PageParams> },
  id?: string,
): Promise<never> {
  if (id !== undefined && !rfqIdSchema.safeParse(id).success)
    redirect('/login?returnTo=' + encodeURIComponent('/procurement/discovery'));
  const query = await props.searchParams;
  const view = discoveryView(query.view);
  const path =
    id === undefined
      ? '/procurement/discovery'
      : `/procurement/discovery/${encodeURIComponent(id)}`;
  if (id !== undefined && query.quotation !== undefined) {
    const status = quotationLoginQuery.safeParse(query);
    if (!status.success) notFound();
    const { ctx, side, quotation } = status.data;
    const target = contextHref(ctx, path, { side, quotation });
    redirect(`/login?returnTo=${encodeURIComponent(target)}`);
  }
  const target =
    typeof query.ctx === 'string' && CONTEXT_TAG.test(query.ctx)
      ? contextHref(
          query.ctx,
          path,
          id === undefined
            ? {
                ...discoveryFilter(view, query.status),
                // Session-bound history cannot be checked across login.
                cursor: query.history === undefined ? discoveryCursor(query.cursor) : undefined,
              }
            : { side: rfqSide(query.side) },
        )
      : path;
  redirect(`/login?returnTo=${encodeURIComponent(target)}`);
}
