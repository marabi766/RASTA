'use server';

import { notFound, redirect } from 'next/navigation';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageHref } from '@/server/page-context';
import {
  lookupPurchase,
  orderPurchaseLookupEnabled,
  PURCHASE_HISTORY,
  rewardsEnabled,
} from '@/server/rewards';
import { sessionOrganization } from '@/server/session-organization';
import { isBoundSubmissionId } from '@/server/submission';
import { keepUnconfirmed } from '@/server/unconfirmed-retry';

const purchasePath = '/rewards#recent-grants';

export type OrderPurchaseState =
  | { kind: 'READY' }
  | { kind: 'REFUSED'; reason: 'SESSION_UNAVAILABLE' }
  | { kind: 'stale' }
  | UnconfirmedWriteState;

export async function submitOrderPurchaseLookup(
  previous: OrderPurchaseState,
  form: FormData,
): Promise<OrderPurchaseState> {
  if (!rewardsEnabled()) notFound();
  if (!(form instanceof FormData)) return { kind: 'stale' };

  return keepUnconfirmed<OrderPurchaseState>(previous, form, async () => {
    // Only the initial read or a temporary refusal can start a lookup. It cannot settle a write.
    if (
      previous?.kind !== 'READY' &&
      !(previous?.kind === 'REFUSED' && previous.reason === 'SESSION_UNAVAILABLE')
    ) {
      return { kind: 'stale' };
    }
    const session = await currentSession();
    if (!session) {
      const reason = await missingSessionReason();
      if (reason === 'SESSION_UNAVAILABLE') return { kind: 'REFUSED', reason };
      redirect('/login?returnTo=/rewards');
    }
    if (!sessionOrganization(session)) notFound();

    const history = PURCHASE_HISTORY;
    if (
      [CSRF_FIELD, SUBMISSION_FIELD, 'orderId'].some((field) => form.getAll(field).length !== 1) ||
      form.has('recheck') ||
      form.has('purchaseReturn') ||
      !verifyCsrf(session, form).ok ||
      !isBoundSubmissionId(form.get(SUBMISSION_FIELD), session)
    ) {
      redirect(pageHref(session, purchasePath, { history, lookup: 'stale' }));
    }
    const orderId = form.get('orderId');
    if (typeof orderId !== 'string' || !orderPurchaseLookupEnabled(session, orderId)) {
      redirect(pageHref(session, purchasePath, { history, lookup: 'unavailable' }));
    }
    const result = await lookupPurchase(session, orderId);
    redirect(pageHref(session, purchasePath, { history, ...result }));
  });
}
