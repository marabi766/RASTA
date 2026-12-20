'use server';

import { redirect } from 'next/navigation';
import type { SessionRefusal } from '@/lib/session-refusal';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { flashHref } from '@/server/flash';
import { OFFER_SAVED, saveSellerOffer } from '@/server/seller-offers';
import { keepUnconfirmedWith } from '@/server/unconfirmed-retry';

export type OfferState =
  | { kind: 'IDLE' | 'FORBIDDEN' | 'INVALID' | 'UNCHANGED' | 'STALE' | 'UNAVAILABLE' }
  | { kind: 'REFUSED'; reason: SessionRefusal | 'CSRF' }
  | (UnconfirmedWriteState & { values?: string; publish?: boolean });

export async function submitSellerOffer(previous: OfferState, form: FormData): Promise<OfferState> {
  return keepUnconfirmedWith<OfferState>(
    previous,
    form,
    async () => {
      const session = await currentSession();
      if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
      if (!verifyCsrf(session, form).ok) return { kind: 'REFUSED', reason: 'CSRF' };
      const retry = previous.kind === 'UNCONFIRMED';
      if (retry && typeof previous.values !== 'string') return { kind: 'STALE' };
      const result = await saveSellerOffer(session, form, retry ? previous.values : undefined);
      if (result.kind === 'SAVED')
        redirect(
          flashHref(session, '/marketplace/offers', result.offerId, OFFER_SAVED, {
            ...result.filters,
            saved: result.linkToken,
          }),
        );
      return result;
    },
    (correlationId, _attempt, held) => ({
      kind: 'UNCONFIRMED',
      correlationId,
      ...(held.kind === 'UNCONFIRMED' && typeof held.publish === 'boolean'
        ? { publish: held.publish }
        : {}),
    }),
  );
}
