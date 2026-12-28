import Link from 'next/link';
import { Identifier } from '@/ui';
import { contextHref } from '@/lib/page-context';
import type { RfqDiscovery, RfqSide } from '@/server/rfqs';

type RfqListOrigin = { cursor?: string; history?: string } & (
  { from?: undefined; status?: RfqDiscovery['status'] } | { from: 'aggregations'; status?: 'OPEN' }
);

export function rfqHref(
  context: string,
  id: string,
  side: RfqSide,
  origin: RfqListOrigin = {},
): string {
  return contextHref(context, `/procurement/discovery/${encodeURIComponent(id)}`, {
    side,
    from: origin.from,
    status: origin.status,
    cursor: origin.cursor,
    history: origin.history,
  });
}

export type AggregationListState = {
  status?: 'OPEN';
  listCursor?: string;
  history?: string;
};

export type AggregationOrigin = AggregationListState & { context: string };

export function IssuedRfqLink({
  id,
  context,
  listOrigin,
}: {
  id: string;
  context: string;
  listOrigin?: AggregationListState;
}): React.JSX.Element {
  const href = rfqHref(
    context,
    id,
    'BUYER',
    listOrigin && {
      from: 'aggregations',
      status: listOrigin.status,
      cursor: listOrigin.listCursor,
      history: listOrigin.history,
    },
  );
  return (
    <Link className="underline" href={href}>
      مشاهده استعلام <Identifier>{id}</Identifier>
    </Link>
  );
}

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
    history: origin.history,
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
