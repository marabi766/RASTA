import Link from 'next/link';
import { Identifier } from '@/ui';
import { contextHref } from '@/lib/page-context';
import type { RfqSide } from '@/server/rfqs';

export function rfqHref(context: string, id: string, side: RfqSide): string {
  return contextHref(context, `/procurement/discovery/${encodeURIComponent(id)}`, { side });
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
