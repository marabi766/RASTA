import { redirect } from 'next/navigation';
import type { ReactElement } from 'react';
import { currentSession } from '@/server/current-session';
import { pageParams, type PageParams } from '@/server/page-context';
import { NoAccessState } from '@/ui';
import { focusedOffer, sellerShell } from '../SellerOffersView';

export const dynamic = 'force-dynamic';

export default async function ContinueOfferPage({
  searchParams,
}: {
  searchParams: Promise<PageParams>;
}): Promise<ReactElement> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/marketplace/offers');

  // A discarded query must never restart the search or open the seller list.
  const params = await pageParams(session, searchParams);
  if (typeof params.resume !== 'string') return sellerShell(session, null, <NoAccessState />);
  return focusedOffer(session, params);
}
