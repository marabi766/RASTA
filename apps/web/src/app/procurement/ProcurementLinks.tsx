import Link from 'next/link';
import { Identifier } from '@/ui';
import { contextHref } from '@/lib/page-context';
import type { RfqDiscovery, RfqSide } from '@/server/rfqs';

type RfqListOrigin =
  | { from?: undefined; status?: RfqDiscovery['status']; cursor?: string }
  | { from: 'aggregations'; status?: 'OPEN'; cursor?: string };

export function rfqHref(
  context: string,
  id: string,
  side: RfqSide,
  origin: RfqListOrigin = {},
): string {
  return contextHref(context, `/procurement/discovery/${encodeURIComponent(id)}`, {
    side,
    ...origin,
  });
}

export type AggregationOrigin = {
  context: string;
  status?: 'OPEN';
  listCursor?: string;
};

export function aggregationHref(
  id: string,
  origin?: AggregationOrigin,
  members?: { cursor?: string },
): string {
  const path = `/procurement/discovery/aggregations/${encodeURIComponent(id)}`;
  if (!origin) return path;
  return contextHref(origin.context, members ? path + '#contributions' : path, {
    status: origin.status,
    listCursor: origin.listCursor,
    contributions: members ? '1' : undefined,
    cursor: members?.cursor,
  });
}

export function AggregationLink({
  id,
  origin,
}: {
  id: string;
  origin?: AggregationOrigin;
}): React.JSX.Element {
  return (
    <Link className="font-medium underline" href={aggregationHref(id, origin)}>
      پنجره تجمیع <Identifier>{id}</Identifier>
    </Link>
  );
}
