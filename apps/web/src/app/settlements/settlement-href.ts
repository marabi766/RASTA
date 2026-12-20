import { contextHref } from '@/lib/page-context';

export function settlementHref(
  context: string,
  id: string,
  from: 'transaction' | 'settlements',
): string {
  // contextHref leaves queryless paths bare, even for records both parties can read.
  return contextHref(context, `/settlements/${encodeURIComponent(id)}`, { from });
}
