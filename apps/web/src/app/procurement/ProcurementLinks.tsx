import Link from 'next/link';
import { Identifier } from '@/ui';
import { contextHref } from '@/lib/page-context';
import type { RfqDiscovery, RfqSide } from '@/server/rfqs';

export function rfqHref(
  context: string,
  id: string,
  side: RfqSide,
  { status, cursor }: { status?: RfqDiscovery['status']; cursor?: string } = {},
): string {
  return contextHref(context, `/procurement/discovery/${encodeURIComponent(id)}`, {
    side,
    status,
    cursor,
  });
}

export function AggregationLink({ id }: { id: string }): React.JSX.Element {
  return (
    <Link
      className="font-medium underline"
      href={`/procurement/discovery/aggregations/${encodeURIComponent(id)}`}
    >
      پنجره تجمیع <Identifier>{id}</Identifier>
    </Link>
  );
}
