import { contextHref, type InContext } from '@/lib/page-context';
import { isSupplierCapability, isSupplierStatus } from '@/lib/supplier-fields';
import type { PageParams } from '@/server/page-context';
import type { SupplierListQuery, SupplierPage } from '@/server/suppliers';

// Supplier pages currently issue URL-safe IDs. Keep the token opaque and
// bounded by the cursor pagination contract on both incoming and outgoing URLs.
const SUPPLIER_CURSOR = /^[A-Za-z0-9_-]{1,512}$/;
const MAX_HISTORY_CURSORS = 16;
const MAX_HISTORY_LENGTH = 1536;
const TRUNCATED_HISTORY = '~';

type DirectoryFilters = Pick<SupplierListQuery, 'status' | 'capability'>;
export type SupplierDirectoryQuery = DirectoryFilters & {
  readonly cursor?: string;
  readonly history?: string;
};

interface DirectoryPosition {
  readonly query: SupplierDirectoryQuery;
  readonly cursors: readonly string[];
  readonly truncated: boolean;
}

export function isSupplierCursor(value: unknown): value is string {
  return typeof value === 'string' && SUPPLIER_CURSOR.test(value);
}

// Neither separator occurs in a cursor or a filter. The last entry also has
// to match the current API cursor, so a stale trail cannot move a new selection.
function historyPrefix({ status, capability }: DirectoryFilters): string {
  return `${status ?? 'all'}.${capability ?? 'all'}.`;
}

function directoryPosition(params: PageParams | SupplierDirectoryQuery): DirectoryPosition {
  const status = typeof params.status === 'string' ? params.status.trim() : undefined;
  const capability = typeof params.capability === 'string' ? params.capability.trim() : undefined;
  const validStatus = isSupplierStatus(status) ? status : undefined;
  const validCapability = isSupplierCapability(capability) ? capability : undefined;
  const filters = { status: validStatus, capability: validCapability };
  const first = { query: filters, cursors: [], truncated: false };
  const { cursor, history } = params;
  if (
    (params.status !== undefined && !validStatus) ||
    (params.capability !== undefined && !validCapability) ||
    !isSupplierCursor(cursor)
  )
    return first;

  // A cursor alone is the original link format and suffices for page two.
  if (history === undefined)
    return { query: { ...filters, cursor }, cursors: [cursor], truncated: false };
  const prefix = historyPrefix(filters);
  if (
    typeof history !== 'string' ||
    history.length > MAX_HISTORY_LENGTH ||
    !history.startsWith(prefix)
  )
    return first;
  const truncated = history.startsWith(TRUNCATED_HISTORY, prefix.length);
  const tokens = history.slice(prefix.length + (truncated ? TRUNCATED_HISTORY.length : 0));
  const cursors = tokens.split('.', MAX_HISTORY_CURSORS + 1);
  if (
    (!truncated && cursors.length < 2) ||
    cursors.length > MAX_HISTORY_CURSORS ||
    cursors.at(-1) !== cursor ||
    !cursors.every(isSupplierCursor) ||
    new Set(cursors).size !== cursors.length
  )
    return first;
  return { query: { ...filters, cursor, history }, cursors, truncated };
}

/** Project only directory state, after the page has checked the acting context. */
export function supplierDirectoryParams(
  params: PageParams | SupplierDirectoryQuery,
): SupplierDirectoryQuery {
  return directoryPosition(params).query;
}

export function supplierDirectoryHref(
  context: string,
  params: PageParams | SupplierDirectoryQuery,
): string {
  return contextHref(context, '/suppliers', supplierDirectoryParams(params));
}

export function supplierDirectoryNavigation(
  params: InContext<SupplierDirectoryQuery>,
  { items, hasMore, nextCursor }: SupplierPage,
): { previousHref?: string; nextHref?: string; firstOnly: boolean } {
  const { query, cursors, truncated } = directoryPosition(params);
  const { status, capability } = query;

  function pageHref(ids: readonly string[]): string {
    const cursor = ids.at(-1);
    if (!cursor || (ids.length === 1 && !truncated)) {
      return contextHref(params.context, '/suppliers', { status, capability, cursor });
    }
    // Keep the nearest pages even when the API uses long opaque cursors.
    const prefix = historyPrefix(query);
    let start = Math.max(0, ids.length - MAX_HISTORY_CURSORS);
    let history: string;
    do {
      const marker = truncated || start > 0 ? TRUNCATED_HISTORY : '';
      history = prefix + marker + ids.slice(start).join('.');
      start += 1;
    } while (history.length > MAX_HISTORY_LENGTH);
    return contextHref(params.context, '/suppliers', { status, capability, cursor, history });
  }

  const previousHref = items.length && cursors.length ? pageHref(cursors.slice(0, -1)) : undefined;
  // An empty page has its own recovery link. Skip it on the next backward trip.
  const visited = items.length ? cursors : cursors.slice(0, -1);
  const nextHref =
    hasMore && isSupplierCursor(nextCursor) && !cursors.includes(nextCursor)
      ? pageHref([...visited, nextCursor])
      : undefined;
  return { previousHref, nextHref, firstOnly: truncated && cursors.length === 1 };
}
