'use server';

import { redirect } from 'next/navigation';
import type { SessionRefusal } from '@/lib/session-refusal';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { flashHref } from '@/server/flash';
import { NEW_PRODUCT_PATH, PRODUCT_CREATED, saveSellerProduct } from '@/server/seller-products';
import { keepUnconfirmed } from '@/server/unconfirmed-retry';

export type ProductState =
  | { kind: 'IDLE' | 'FORBIDDEN' | 'INVALID' | 'DUPLICATE' | 'STALE' | 'UNAVAILABLE' }
  | { kind: 'REFUSED'; reason: SessionRefusal | 'CSRF' }
  | (UnconfirmedWriteState & { values?: string });

export async function submitSellerProduct(
  previous: ProductState,
  form: FormData,
): Promise<ProductState> {
  return keepUnconfirmed<ProductState>(previous, form, async () => {
    const session = await currentSession();
    if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
    if (!verifyCsrf(session, form).ok) return { kind: 'REFUSED', reason: 'CSRF' };
    const retry = previous.kind === 'UNCONFIRMED';
    if (retry && typeof previous.values !== 'string') return { kind: 'STALE' };
    const result = await saveSellerProduct(session, form, retry ? previous.values : undefined);
    if (result.kind === 'SAVED')
      redirect(flashHref(session, NEW_PRODUCT_PATH, result.id, PRODUCT_CREATED, { id: result.id }));
    return result;
  });
}
