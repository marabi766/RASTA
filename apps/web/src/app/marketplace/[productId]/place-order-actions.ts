'use server';

import { redirect } from 'next/navigation';

import { currentSession, missingSessionReason } from '@/server/current-session';
import { verifyCsrf } from '@/server/csrf';
import { fetchDemoMode } from '@/server/demo-mode';
import { drawnOffer } from '@/server/offer-stamp';
import {
  placeOrder,
  parsePlaceOrderForm,
  placeOrderFormValues,
  placeOrderRequest,
  type PlaceOrderRequest,
} from '@/server/place-order';
import { isBoundSubmissionId, SUBMISSION_FIELD } from '@/server/submission';

import { withRetryNote, type PlaceOrderFormState } from './place-order-form-state';
import { flashHref } from '@/server/flash';
import { ORDER_PLACED } from '@/lib/order-fields';

/**
 * The place-order form's one server action.
 *
 * Same order as every write in this portal (ADR-059 § 3, § 5): session, CSRF,
 * submission id, the form, a fresh disclosure confirming simulation, then the
 * gateway — each gate returning before the next runs. A retry is gated the same
 * way: it is the same hold. An order is placed against an *offer*, which the form posts; the
 * service — not the portal — decides whether that offer is published, large
 * enough, and from another organization. The offer's version comes from the stamp
 * the page drew for that offer (`server/offer-stamp.ts`), never from the form: an
 * offer the page did not draw, or a stamp that does not verify, sends nothing.
 *
 * On success the redirect goes to the order the service answered with, never
 * back to the form, so a refresh cannot place a second one.
 */
export async function submitPlaceOrder(
  previous: PlaceOrderFormState,
  form: FormData,
): Promise<PlaceOrderFormState> {
  const state = await attempt(form, previous);
  if (previous.kind !== 'UNCONFIRMED') return state;
  if (previous.viewOnly || previous.sessionEnded) return previous;

  // A retry of an unconfirmed submission: no answer to it but a successful one
  // (which redirects, above) may claim the first request did not commit. The
  // idempotency record can have expired and the offer can be gone, so a 404, 409
  // or 422 on the retry says nothing about the original. The state stays — the
  // original correlation id, key and values with it: a retry that itself came
  // back unconfirmed (a 5xx, a 401/405/429 the portal cannot tell from "maybe")
  // must not swap them for the retry's own. The one authoritative thing a retry
  // can learn is that this browser's session has ended (`NO_SESSION`) — not one
  // whose refresh is only unavailable for now, which stays unknown with its
  // retry, exactly as on a dispute command (`transactions/[id]/actions.ts`).
  if (state.kind === 'REFUSED') {
    if (state.reason === 'NO_SESSION') return withRetryNote(previous, 'sessionEnded');
    if (state.reason === 'SESSION_UNAVAILABLE') return withRetryNote(previous, 'retryUnknown');
  }
  return withRetryNote(previous, state.kind === 'UNCONFIRMED' ? 'retryUnknown' : 'retryRefused');
}

function sentQuantity(request: PlaceOrderRequest): string {
  return String(request.lines[0].quantity);
}

async function attempt(
  form: FormData,
  previous: PlaceOrderFormState,
): Promise<PlaceOrderFormState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };

  const csrf = verifyCsrf(session, form);
  if (!csrf.ok) return { kind: 'REFUSED', reason: 'CSRF' };

  const submissionId = form.get(SUBMISSION_FIELD);
  if (!isBoundSubmissionId(submissionId, session)) return { kind: 'REFUSED', reason: 'SUBMISSION' };

  const values = placeOrderFormValues(form);
  // A second valid key could create a second order. The previous view can only
  // restrict dispatch: the session, key and signed stamp still verify independently.
  if (
    previous.kind === 'UNCONFIRMED' &&
    (previous.viewOnly ||
      previous.sessionEnded ||
      submissionId !== previous.submissionId ||
      values.offerId !== previous.values?.offerId ||
      values.quantity !== previous.values.quantity ||
      values.offerStamp !== previous.values.offerStamp)
  ) {
    return { kind: 'REFUSED', reason: 'SUBMISSION' };
  }
  const parsed = parsePlaceOrderForm(values);
  if (!parsed.ok) {
    return {
      kind: 'INVALID',
      submissionId,
      values,
      fieldErrors: parsed.fieldErrors,
      message: null,
    };
  }

  // The price the person agrees to is the version this page drew (D-156).
  const drawn = drawnOffer(session, values.offerStamp, parsed.line.offerId);
  if (drawn === null) return { kind: 'REFUSED', reason: 'SUBMISSION' };
  const request = placeOrderRequest(parsed.line, drawn.version);

  // The general money gate also permits real providers. Pilot orders hold
  // funds, so require explicit simulation on every attempt, including retries.
  const mode = await fetchDemoMode(session).catch(() => 'UNKNOWN' as const);
  if (mode === 'REAL') {
    return {
      kind: 'INVALID',
      submissionId,
      values,
      fieldErrors: {},
      message:
        'درخواست ارسال نشد. در دورهٔ آزمایشی، ثبت سفارش فقط با پرداخت شبیه‌سازی‌شده امکان‌پذیر است. صفحه را تازه کنید.',
    };
  }
  if (mode !== 'SIMULATED') return { kind: 'REFUSED', reason: 'PROVIDER_UNKNOWN' };

  const result = await placeOrder(session, request, submissionId, drawn);

  switch (result.kind) {
    case 'CREATED':
      redirect(
        flashHref(
          session,
          `/orders/${encodeURIComponent(result.data.id)}`,
          result.data.id,
          ORDER_PLACED,
        ),
      );
      break;
    case 'INVALID':
      return {
        kind: 'INVALID',
        submissionId,
        values,
        fieldErrors: result.fieldErrors,
        message: result.message,
      };
    case 'FORBIDDEN':
      return { kind: 'FORBIDDEN', correlationId: result.correlationId };
    case 'NOT_FOUND':
      return { kind: 'NOT_FOUND', submissionId, values };
    case 'OFFER_CHANGED':
      // Reopen comparison with the canonical count sent to the service. Never
      // carry the stale offer, signed stamp or submission key into a fresh order.
      return {
        kind: 'OFFER_CHANGED',
        correlationId: result.correlationId,
        reviewQuantity: sentQuantity(request),
      };
    case 'IN_PROGRESS':
    case 'UNKNOWN_OUTCOME':
      // Sent, maybe committed, not confirmed: never "nothing was ordered". In
      // progress is the same unknown: another request with this submission id
      // is still in flight. The values and the id come back so the retry is the
      // same request: same body, same key; the service replays or completes it.
      // What is kept for the retry is what was sent: the quantity the request
      // carries, not the text that was typed (`00003` is the order for 3).
      return {
        kind: 'UNCONFIRMED',
        correlationId: result.correlationId,
        submissionId,
        values: {
          offerId: request.lines[0].offerId,
          quantity: sentQuantity(request),
          // The stamp that was sent, so a retry is the same body at the same version.
          offerStamp: values.offerStamp,
        },
      };
  }
}
