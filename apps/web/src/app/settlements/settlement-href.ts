import { contextHref } from '@/lib/page-context';
import type { SettlementListQuery } from '@/server/settlements';

export const SETTLEMENT_LIST_ORIGIN = 'settlements';

export function settlementListHref(context: string, query?: SettlementListQuery): string {
  return contextHref(context, '/settlements', { view: query?.view, cursor: query?.cursor });
}

export function settlementHref(
  context: string,
  id: string,
  origin: 'transaction' | SettlementListQuery,
): string {
  const source =
    origin === 'transaction'
      ? { from: origin }
      : { from: SETTLEMENT_LIST_ORIGIN, view: origin.view, cursor: origin.cursor };
  return contextHref(context, `/settlements/${encodeURIComponent(id)}`, source);
}
