import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  amountMinorSchema,
  currencySchema,
  ID_PREFIXES,
  legacyParse,
  MAX_AMOUNT_MINOR,
  prefixedIdSchema,
} from '@rasta/contracts';

import { firstIssuePerField } from '@/lib/form-issues';
import { BIDI_CONTROL, toLatinDigits, toPersianDigits } from '@/lib/format';
import {
  EMPTY_PLACE_ORDER_FORM,
  OFFER_CHANGED_MESSAGE,
  offerStampField,
  PLACE_ORDER_FIELDS,
  PLACE_ORDER_LIMITS as LIMITS,
  type PlaceOrderField,
  type PlaceOrderFormValues,
} from '@/lib/place-order-fields';

import { matchesPlacementTerms, type DrawnOffer } from './offer-stamp';
import type { WebSession } from './session';
import { actingOrganizationId } from './session-organization';
import { writeThroughGateway, type FieldMapping, type WriteResult } from './write';
import { rolesGuardAdmits } from './roles-guard';
import { formMessage } from '@/lib/form-issues';

/**
 * Placing an order, through the gateway: `POST /v1/orders`.
 *
 * The `orders` prefix is `requiresIdempotencyKey` at the gateway and
 * marketplace-service requires the key again itself, so the form's submission id
 * is the `Idempotency-Key` — and the service really replays: the same key with
 * the same body returns the original order instead of placing a second one.
 *
 * ## One line, no price, the version that was drawn
 *
 * The form places an order for **one offer**. The service accepts up to fifty
 * lines from one supplier, but a cart is deferred (ADR-037 § 3) and a multi-line
 * form would be a cart under another name. The body carries no price: the service
 * prices the order from its own offers and refuses a body that has one. It does
 * carry the offer's `offerVersion` — the one the page drew, from its signed stamp
 * (`offer-stamp.ts`) — and the service places the order only at that version
 * (D-156). An offer repriced since is a definite refusal: {@link placeOrder}
 * answers `OFFER_CHANGED`, nothing was placed, and the offers are read again.
 *
 * ## Refusals
 *
 * Every business refusal on this path is `BUSINESS_RULE_VIOLATION` (422); the
 * code does not say which rule. The sentences that are fixed are translated by
 * exact match; the two that carry the offer id and the live quantity
 * (minimum / available) are not matched — the code's fallback tells the person
 * the offer changed, which is true of both, and the screen already shows the
 * limits it read. An offer that is absent *or not published* answers 404, and
 * both read as "no longer on offer".
 */

/**
 * The roles `POST /v1/orders` admits (`order.controller.ts`). A Route Guard as
 * UX, not as security (`docs/16 § ۱۶٫۱۱`): it hides a form nobody in another
 * role could use, and marketplace-service refuses again.
 * `place-order.contract.spec.ts` fails the moment the two disagree.
 */
const PLACING_ROLES: readonly string[] = [
  'SYSTEM_ADMIN',
  'UNION_ADMIN',
  'ORGANIZATION_ADMIN',
  'PROCUREMENT_USER',
];

export function canPlaceOrder(roles: readonly string[]): boolean {
  return rolesGuardAdmits(roles, PLACING_ROLES);
}

export function placeOrderFormValues(form: FormData): PlaceOrderFormValues {
  const values: Record<PlaceOrderField, string> = { ...EMPTY_PLACE_ORDER_FORM };
  for (const field of PLACE_ORDER_FIELDS) {
    // The stamp of the offer chosen, of the ones the page drew: `offerId` is read first.
    const raw = form.get(field === 'offerStamp' ? offerStampField(values.offerId) : field);
    if (typeof raw !== 'string') continue;
    // An id is compared, not read: it is trimmed and nothing else. A quantity
    // is typed on a Persian keyboard as often as not.
    values[field] = field === 'quantity' ? toLatinDigits(raw).trim() : raw.trim();
  }
  return values;
}

/** A quantity is a count, not money: a `number` is the service's own type for it. */
const quantitySchema = z
  .string()
  .regex(/^[0-9]+$/, formMessage('تعداد را به‌صورت عدد صحیح وارد کنید'))
  .transform((value) => Number(value))
  .pipe(
    z
      .number()
      .min(1, formMessage('تعداد باید دست‌کم ۱ باشد'))
      // Before `.int()`: 400 digits parse to Infinity, which is both too big and
      // not an integer, and the person should read the first (the limit).
      .max(
        LIMITS.quantity.max,
        formMessage(`تعداد نباید بیش از ${toPersianDigits(String(LIMITS.quantity.max))} باشد`),
      )
      .int(formMessage('تعداد را به‌صورت عدد صحیح وارد کنید')),
  );

const placeOrderSchema = z.object({
  // An id is picked from a list; anything with control or bidi characters is not
  // one, and is refused here rather than echoed back by the service.
  offerId: z
    .string()
    .min(1, formMessage('پیشنهاد را انتخاب کنید'))
    .max(64, formMessage('پیشنهاد را انتخاب کنید'))
    .refine(
      (value) => !BIDI_CONTROL.test(value) && !/\p{Cc}/u.test(value),
      formMessage('پیشنهاد را انتخاب کنید'),
    ),
  quantity: quantitySchema,
});

export interface PlaceOrderLine {
  readonly offerId: string;
  readonly quantity: number;
}

export interface PlaceOrderRequest {
  readonly lines: readonly (PlaceOrderLine & { readonly offerVersion: number })[];
}

export type ParsedPlaceOrderForm =
  | { readonly ok: true; readonly line: PlaceOrderLine }
  | { readonly ok: false; readonly fieldErrors: Partial<Record<PlaceOrderField, string>> };

export function parsePlaceOrderForm(values: PlaceOrderFormValues): ParsedPlaceOrderForm {
  const parsed = legacyParse(placeOrderSchema, values);
  if (!parsed.success) {
    return {
      ok: false,
      fieldErrors: firstIssuePerField(parsed.refusal, PLACE_ORDER_FIELDS),
    };
  }

  const { offerId, quantity } = parsed.data;
  return { ok: true, line: { offerId, quantity } };
}

/** The body: the typed line, at the version the page's verified stamp drew — never a posted number. */
export function placeOrderRequest(line: PlaceOrderLine, offerVersion: number): PlaceOrderRequest {
  return { lines: [{ offerId: line.offerId, offerVersion, quantity: line.quantity }] };
}

export const PLACE_ORDER_FIELD_MAPPING: FieldMapping<PlaceOrderField> = {
  paths: {
    'lines[0].offerId': 'offerId',
    'lines[0].quantity': 'quantity',
    // The version came from the stamp: a refusal of it is a refusal of what the page drew.
    'lines[0].offerVersion': 'offerStamp',
  },
  messages: {
    'An organization cannot order from itself': 'سازمان شما نمی‌تواند از پیشنهاد خودش سفارش بدهد.',
    'An order must have a positive total': 'مجموع سفارش باید بیشتر از صفر باشد.',
    // Q-110: the service refuses an order note. The form never sends one (see
    // `parsePlaceOrderForm`: the body is `{ lines }` and nothing else); this is
    // only the Persian for a post that got past it.
    'An order note is not stored yet (open question Q-110); leave it out':
      'یادداشت سفارش هنوز ذخیره نمی‌شود؛ بدون یادداشت ثبت کنید.',
    'Missing Idempotency-Key': 'درخواست دوباره ارسال شد؛ صفحه را تازه کنید.',
  },
  byDetailCode: {
    OFFER_VERSION_CHANGED: OFFER_CHANGED_MESSAGE,
    ORDER_REQUIRES_GOODS: 'سفارش قطعات فقط برای کالاهاست. برای ثبت سفارش، یک کالا انتخاب کنید.',
    SUPPLIER_NOT_ELIGIBLE:
      'این تأمین‌کننده اکنون شرایط ثبت سفارش را ندارد. صفحه را تازه کنید و پیشنهاد دیگری برگزینید.',
  },
  byCode: {
    OPTIMISTIC_LOCK_FAILED: OFFER_CHANGED_MESSAGE,
    // The minimum or the available quantity, or a rule this portal has no
    // sentence for. Nothing was placed.
    BUSINESS_RULE_VIOLATION:
      'سفارش با شرایط کنونی این پیشنهاد جور نیست؛ کمینهٔ سفارش یا موجودی ممکن است عوض شده باشد. صفحه را تازه کنید و دوباره بسنجید.',
    CONFLICT:
      'با همین ارسال پیش‌تر سفارشی ثبت شده است. فهرست سفارش‌ها را ببینید، و اگر لازم است سفارش تازه‌ای بدهید.',
    IDEMPOTENCY_KEY_REUSED:
      'این فرم پیش‌تر با اطلاعات دیگری فرستاده شده بود و ممکن است سفارش ثبت شده باشد. فهرست سفارش‌ها را ببینید و اگر لازم بود سفارش تازه‌ای بدهید.',
    VALIDATION_FAILED: 'اطلاعات واردشده پذیرفته نشد؛ پیشنهاد و تعداد را بررسی کنید.',
  },
  // Never the service's own sentence: it is English and may echo input.
  fallback: 'سفارش با این اطلاعات پذیرفته نشد و ثبت نشد؛ پیشنهاد و تعداد را بررسی کنید.',
};

// OrderView serializes prices and totals as canonical decimal strings (ADR-022).
const positiveMinor = z
  .string()
  .max(MAX_AMOUNT_MINOR.toString().length)
  .regex(/^[1-9]\d*$/)
  .pipe(amountMinorSchema);

// Never normalize a substituted identifier into a match with the signed terms.
const exactId = z
  .string()
  .min(1)
  .refine((id) => id === id.trim());

const placedLineSchema = z.object({
  id: z.string().trim().min(1),
  offerId: z.string().min(1),
  offerVersion: z.number().int().positive(),
  productId: exactId,
  productName: z.string().trim().min(1),
  quantity: z.number().int().positive().max(LIMITS.quantity.max),
  unitPriceMinor: positiveMinor,
  lineTotalMinor: positiveMinor,
  currency: currencySchema,
});

// Both placement and an idempotent replay return the original, single-offer snapshot.
const PLACEMENT_PATH = '/v1/orders';
const placementReceiptSchema = z.object({
  id: prefixedIdSchema(ID_PREFIXES.order),
  placementProof: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.literal('PENDING'),
  buyerOrganizationId: z.string().min(1),
  supplierOrganizationId: exactId,
  currency: currencySchema,
  totalAmountMinor: positiveMinor,
  lines: z.tuple([placedLineSchema]),
});

export type PlaceOrderResult =
  | Exclude<WriteResult<{ id: string }, PlaceOrderField>, { readonly kind: 'UNAVAILABLE' }>
  /** A definite refusal of the version the page drew (D-156): nothing was placed. */
  | { readonly kind: 'OFFER_CHANGED'; readonly correlationId: string };

/**
 * The order may have committed even if the response is lost or inconsistent.
 * A failed receipt check takes the gateway's UNKNOWN_OUTCOME path so the form
 * retries with the original key. Only the verified id reaches the redirect.
 */
export async function placeOrder(
  session: WebSession,
  request: PlaceOrderRequest,
  submissionId: string,
  drawn: DrawnOffer,
  fetchImpl?: typeof fetch,
): Promise<PlaceOrderResult> {
  const buyerOrganizationId = actingOrganizationId(session);
  const result = await writeThroughGateway(session, {
    path: PLACEMENT_PATH,
    body: request,
    submissionId,
    schema: placementReceiptSchema,
    mapping: PLACE_ORDER_FIELD_MAPPING,
    fetchImpl,
  });
  if (result.kind === 'CREATED') {
    // Convert only after schema validation. A Zod refinement can still run on malformed amounts.
    const { data: order, correlationId } = result;
    const [submitted] = request.lines;
    const [line] = order.lines;
    // Equal terms can describe distinct purchases. Correlate this receipt with this submission.
    const expectedProof = createHmac('sha256', submissionId)
      .update(JSON.stringify([`POST ${PLACEMENT_PATH}`, buyerOrganizationId, order.id]))
      .digest();
    if (
      order.buyerOrganizationId !== buyerOrganizationId ||
      !timingSafeEqual(expectedProof, Buffer.from(order.placementProof, 'hex')) ||
      order.supplierOrganizationId === order.buyerOrganizationId ||
      request.lines.length !== 1 ||
      !submitted ||
      line.offerId !== submitted.offerId ||
      line.offerVersion !== submitted.offerVersion ||
      line.offerId !== drawn.offerId ||
      line.offerVersion !== drawn.version ||
      !matchesPlacementTerms(session, drawn, {
        id: line.offerId,
        version: line.offerVersion,
        productId: line.productId,
        supplierOrganizationId: order.supplierOrganizationId,
        unitPriceMinor: line.unitPriceMinor,
        currency: line.currency,
      }) ||
      line.quantity !== submitted.quantity ||
      line.currency !== order.currency ||
      BigInt(line.unitPriceMinor) * BigInt(line.quantity) !== BigInt(line.lineTotalMinor) ||
      line.lineTotalMinor !== order.totalAmountMinor
    ) {
      return { kind: 'UNKNOWN_OUTCOME', correlationId };
    }
    return { kind: 'CREATED', data: { id: order.id }, correlationId };
  }
  if (result.kind === 'UNAVAILABLE') {
    return { kind: 'UNKNOWN_OUTCOME', correlationId: result.correlationId };
  }
  // Only a refusal the mapping placed on the stamp: `lines[0].offerVersion`, a proven 4xx.
  if (result.kind === 'INVALID' && result.fieldErrors.offerStamp !== undefined) {
    return { kind: 'OFFER_CHANGED', correlationId: result.correlationId };
  }
  return result;
}
