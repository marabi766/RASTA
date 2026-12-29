import { isDemandStatus, type DemandStatus } from '@/lib/demand-commands';
import type { PageParams } from './page-context';
import { discoveryPosition, type DiscoveryPagination } from './rfq-discovery-history';
import { discoveryCursorSchema } from './rfq-links';
import type { WebSession } from './session';

export interface DemandListNavigation {
  readonly status?: DemandStatus;
  readonly cursor?: string;
  readonly history?: string;
}

export function demandListNavigation(
  session: WebSession,
  params: PageParams,
): {
  query: DemandListNavigation;
  pagination: (nextCursor: string | null) => DiscoveryPagination;
} {
  const rawStatus = typeof params.status === 'string' ? params.status.trim() : undefined;
  const status = isDemandStatus(rawStatus) ? rawStatus : undefined;
  // Legacy links trim the cursor. A signed trail authenticates its exact target.
  const hasHistory = params.history !== undefined;
  const rawCursor =
    !hasHistory && typeof params.cursor === 'string' ? params.cursor.trim() : params.cursor;
  // An invalid supplied filter cannot authenticate a history from the unfiltered list.
  const cursor =
    hasHistory && params.status !== undefined && !status
      ? undefined
      : discoveryCursorSchema.safeParse(rawCursor).data;
  const {
    cursor: current,
    history,
    pagination,
  } = discoveryPosition(session, 'demands', status, cursor, params.history);
  return { query: { status, cursor: current, history }, pagination };
}
