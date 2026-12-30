'use server';

import { notFound, redirect } from 'next/navigation';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { fetchOrder } from '@/server/orders';
import { pageHref } from '@/server/page-context';
import {
  isCompletedBuyerOrder,
  isTemporaryPurchaseFailure,
  lookupOrderPurchase,
  PURCHASE_HISTORY,
  readOrderPurchaseFields,
  rewardsEnabled,
} from '@/server/rewards';
import { sessionOrganization } from '@/server/session-organization';
import { isBoundSubmissionId } from '@/server/submission';
import { keepUnconfirmed } from '@/server/unconfirmed-retry';

const purchasePath = '/rewards#recent-grants';

export type OrderPurchaseState =
  | { kind: 'READY' }
  | { kind: 'REFUSED'; reason: 'SESSION_UNAVAILABLE' }
  | { kind: 'ORDER_UNAVAILABLE' }
  | { kind: 'REWARD_UNAVAILABLE' }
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
      previous?.kind !== 'ORDER_UNAVAILABLE' &&
      previous?.kind !== 'REWARD_UNAVAILABLE' &&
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
    const submissionId = form.get(SUBMISSION_FIELD);
    if (
      [CSRF_FIELD, SUBMISSION_FIELD, 'orderProof'].some(
        (field) => form.getAll(field).length !== 1,
      ) ||
      form.has('orderId') ||
      form.has('recheck') ||
      form.has('purchaseReturn') ||
      !verifyCsrf(session, form).ok ||
      !isBoundSubmissionId(submissionId, session)
    ) {
      redirect(pageHref(session, purchasePath, { history, lookup: 'stale' }));
    }
    const bound = readOrderPurchaseFields(session, submissionId, form.get('orderProof'));
    if ('lookup' in bound) {
      redirect(pageHref(session, purchasePath, { history, lookup: bound.lookup }));
    }

    // Order visibility can also come from the seller or a platform role. Check the buyer anew.
    const order = await fetchOrder(session, bound.orderId);
    if (order.kind === 'UNAVAILABLE' && isTemporaryPurchaseFailure(order.status)) {
      return { kind: 'ORDER_UNAVAILABLE' };
    }
    if (
      order.kind !== 'OK' ||
      order.data.id !== bound.orderId ||
      !isCompletedBuyerOrder(session, order.data) ||
      order.data.supplierOrganizationId !== bound.supplierOrganizationId
    ) {
      redirect(pageHref(session, purchasePath, { history, lookup: 'unavailable' }));
    }
    const result = await lookupOrderPurchase(session, bound.orderId);
    if ('kind' in result) return result;
    redirect(pageHref(session, purchasePath, { history, ...result }));
  });
}
