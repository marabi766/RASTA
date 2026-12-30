'use client';

import { digitsToBigInt, MAX_AMOUNT_MINOR } from '@rasta/contracts';
import {
  useActionState,
  useEffect,
  useId,
  useReducer,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { groupDigits, toLatinDigits, toPersianDigits } from '@/lib/format';
import { PLACE_ORDER_LIMITS } from '@/lib/place-order-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { CatalogueChoice } from '@/server/marketplace';
import type { SellerOffer } from '@/server/seller-offers';
import { Alert, Button, ButtonLink, Field, Identifier, IsolatedText, controlClassName } from '@/ui';
import { submitSellerOffer, type OfferState } from './actions';

// Mirror seller-offers' declaration fields. Restored stock can exceed this limit.
const MAX_DECLARED_QUANTITY = 10_000_000;
const MAX_PRICE_DIGITS = 30;

interface OfferValues {
  unitPriceMinor: string;
  availableQuantity: string;
  minimumQuantity: string;
  leadTimeDays: string;
}

interface OfferDraft {
  productId: string;
  values: OfferValues;
  otherProducts: ReadonlyMap<string, OfferValues>;
}

function initialValues(offer: SellerOffer | null): OfferValues {
  return {
    unitPriceMinor: toPersianDigits(offer?.unitPriceMinor ?? ''),
    availableQuantity: toPersianDigits(offer ? String(offer.availableQuantity) : ''),
    minimumQuantity: '۱',
    leadTimeDays: toPersianDigits(offer ? String(offer.leadTimeDays) : ''),
  };
}

export function initialOfferDraft(offer: SellerOffer | null): OfferDraft {
  return {
    productId: offer?.productId ?? '',
    values: initialValues(offer),
    otherProducts: new Map(),
  };
}

export function changeOfferDraft(
  draft: OfferDraft,
  change: { productId: string } | { name: keyof OfferValues; value: string },
): OfferDraft {
  if ('name' in change) {
    return { ...draft, values: { ...draft.values, [change.name]: change.value } };
  }
  // Only the active product's fields belong in the form. Keep the others in memory
  // for the lifetime of this signed submission, including validation failures.
  const otherProducts = new Map(draft.otherProducts);
  if (draft.productId) otherProducts.set(draft.productId, draft.values);
  const values = otherProducts.get(change.productId) ?? initialValues(null);
  otherProducts.delete(change.productId);
  return { productId: change.productId, values, otherProducts };
}

function declaredQuantity(raw: string, saved?: number): number | null {
  const digits = toLatinDigits(raw.trim());
  if (saved !== undefined && digits === String(saved)) return saved;
  if (!/^\d{1,8}$/.test(digits)) return null;
  const count = Number(digits);
  return count <= MAX_DECLARED_QUANTITY ? count : null;
}

function quantityLabel(count: number): string {
  return toPersianDigits(groupDigits(String(count)));
}

function orderGuidance(values: OfferValues, offer: SellerOffer | null): string | null {
  const minimum = offer?.minimumQuantity ?? declaredQuantity(values.minimumQuantity);
  if (!minimum) return null;
  const stock = declaredQuantity(values.availableQuantity, offer?.availableQuantity);
  const rawPrice = toLatinDigits(values.unitPriceMinor.trim());
  const price = rawPrice.length <= MAX_PRICE_DIGITS ? digitsToBigInt(rawPrice) : undefined;
  const limit = PLACE_ORDER_LIMITS.quantity.max;
  const issues: string[] = [];
  if (stock !== null && stock < minimum) {
    issues.push(`برای حداقل سفارش، ${quantityLabel(minimum - stock)} عدد کم دارید.`);
  }
  if (minimum > limit) {
    issues.push(`حداقل سفارش از سقف ${quantityLabel(limit)} عدد در هر سفارش بیشتر است.`);
  }
  if (price === 0n) issues.push('قیمت واحد باید بیشتر از صفر باشد.');
  if (price !== undefined && price * BigInt(minimum) > MAX_AMOUNT_MINOR) {
    issues.push('مبلغ حداقل سفارش از سقف مجاز بیشتر است. قیمت واحد را کاهش دهید.');
  }
  if (issues.length) return issues.join(' ');
  if (stock === null || !price) return null;

  const available = Math.min(stock, limit);
  const affordable = MAX_AMOUNT_MINOR / price;
  const maximum = affordable < BigInt(available) ? Number(affordable) : available;
  const range =
    minimum === maximum
      ? `فقط ${quantityLabel(minimum)}`
      : `از ${quantityLabel(minimum)} تا ${quantityLabel(maximum)}`;
  return `با این شرایط، تعداد مجاز در هر سفارش ${range} عدد است.`;
}

function feedback(state: OfferState, canReload: boolean): string | null {
  switch (state.kind) {
    case 'IDLE':
      return null;
    case 'UNCHANGED':
      return 'برای ذخیره، قیمت، موجودی، زمان تأمین یا وضعیت انتشار را تغییر دهید.';
    case 'INVALID':
      return 'کالا یا خدمت و مقادیر را بررسی کنید. قیمت، تعداد و زمان تأمین باید عدد صحیح و بدون جداکننده باشند.';
    case 'FORBIDDEN':
      return 'این پیشنهاد در دسترس نیست یا اجازهٔ تغییر آن را ندارید.';
    case 'STALE':
      if (canReload) {
        return 'پیشنهاد تغییر کرده یا فرم دیگر معتبر نیست. تغییرات شما به فرم تازه منتقل نمی‌شود. پیش از ویرایش دوباره، وضعیت، موجودی، قیمت و زمان تأمین را بررسی کنید.';
      }
      return 'پیشنهاد تغییر کرده یا فرم دیگر معتبر نیست. صفحه را تازه کنید و پیش از ثبت دوباره، موجودی، قیمت و زمان تأمین را بررسی کنید.';
    case 'REFUSED':
      return state.reason === 'CSRF'
        ? 'صفحه را تازه کنید و دوباره تلاش کنید.'
        : SESSION_REFUSAL_MESSAGES[state.reason];
    case 'UNAVAILABLE':
      return 'ارسال ممکن نشد. کمی بعد دوباره تلاش کنید.';
    case 'UNCONFIRMED':
      return 'نتیجهٔ ثبت مشخص نیست. فقط همین درخواست را دوباره بفرستید. پیش از ساخت پیشنهاد تازه، فهرست را بررسی کنید.';
  }
}

interface Props {
  csrfToken: string;
  submissionId: string;
  stamp: string;
  offer: SellerOffer | null;
  reloadHref?: string;
  supplierReviewHref?: string;
  products?: readonly CatalogueChoice[];
}

export function OfferForm({
  csrfToken,
  submissionId,
  stamp,
  offer,
  reloadHref,
  supplierReviewHref,
  products = [],
}: Props): ReactElement {
  const [state, action, pending] = useActionState(submitSellerOffer, { kind: 'IDLE' });
  const choiceId = useId();
  const selectedProduct = useRef<HTMLInputElement>(null);
  const [{ productId, values }, changeDraft] = useReducer(
    changeOfferDraft,
    offer,
    initialOfferDraft,
  );
  const visibilityId = useId();
  const receiptId = useId();
  const receiptLabel = 'افزودن کالای دریافتی به موجودی';
  // Only the absolute quantity belongs in the signed edit. Recompute it from
  // the same snapshot on every keystroke, including after an uncertain save.
  const [received, setReceived] = useState<string | null>(null);
  const receiptInput = useRef<HTMLInputElement>(null);
  const focusPrefill = useRef(false);
  useEffect(() => {
    if (focusPrefill.current) {
      focusPrefill.current = false;
      receiptInput.current?.focus();
    }
  }, [received]);
  const shortfall = offer ? offer.minimumQuantity - offer.availableQuantity : 0;
  const receiving = offer !== null && received !== null;
  const units = receiving ? declaredQuantity(received) : null;
  const total =
    receiving && units && units <= MAX_DECLARED_QUANTITY - offer.availableQuantity
      ? offer.availableQuantity + units
      : null;
  const quantityEdited =
    offer !== null &&
    toLatinDigits(values.availableQuantity.trim()) !== String(offer.availableQuantity);
  const visibilityLabel =
    offer?.status === 'DRAFT'
      ? 'انتشار پیش‌نویس برای خریداران'
      : 'توقف انتشار و بازگرداندن پیشنهاد به پیش‌نویس';
  const [changeVisibility, setChangeVisibility] = useState(false);
  const publish = changeVisibility && offer?.status === 'DRAFT';
  const withdraw = changeVisibility && offer?.status === 'PUBLISHED';
  const hasPublishedEdits =
    offer?.status === 'PUBLISHED' &&
    (toLatinDigits(values.unitPriceMinor.trim()) !== offer.unitPriceMinor ||
      quantityEdited ||
      receiving ||
      toLatinDigits(values.leadTimeDays.trim()) !== String(offer.leadTimeDays));
  const retry = state.kind === 'UNCONFIRMED';
  const retryPublish = retry && typeof state.publish === 'boolean' ? state.publish : undefined;
  const stale = offer !== null && state.kind === 'STALE';
  const locked = pending || retry || stale;
  const reviewHref = stale ? reloadHref : undefined;
  const supplierHelp =
    state.kind === 'FORBIDDEN' && !pending && (offer || productId) ? supplierReviewHref : undefined;
  const message = feedback(state, Boolean(reviewHref));
  function field(name: keyof typeof values, label: string, hint?: string): ReactElement {
    return (
      <Field label={label} hint={hint} required>
        {(control) => (
          <input
            {...control}
            name={name}
            dir="ltr"
            required
            disabled={withdraw || (!offer && !productId)}
            readOnly={locked}
            inputMode="numeric"
            className={controlClassName}
            value={values[name]}
            onChange={(event) => {
              if (!locked) changeDraft({ name, value: event.target.value });
            }}
          />
        )}
      </Field>
    );
  }
  return (
    <form
      action={action}
      aria-busy={pending}
      className="grid gap-3 py-3"
      // Saves redirect. An action that returns must keep the selected radio and visibility checkbox.
      onReset={(event) => event.preventDefault()}
    >
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submissionId} />
      <input type="hidden" name={BASELINE_FIELD} value={stamp} />
      {!offer && (
        <fieldset disabled={locked} className="grid min-w-0 gap-2">
          <legend className="mb-2 font-medium">کالا یا خدمت را با بررسی کد آن انتخاب کنید</legend>
          {products.length > 1 && (
            <p className="text-sm text-content-muted">
              تا وقتی این فرم باز است، مقادیر هر گزینه جداگانه نگه داشته می‌شود. فقط مقادیر گزینهٔ
              انتخاب‌شده ارسال می‌شود.
            </p>
          )}
          {products.map((product) => (
            <label
              key={product.id}
              htmlFor={`${choiceId}-option-${product.id}`}
              className="flex items-center gap-3 rounded-lg border border-border p-3 has-checked:bg-surface-sunken"
            >
              <input
                id={`${choiceId}-option-${product.id}`}
                ref={productId === product.id ? selectedProduct : undefined}
                type="radio"
                aria-labelledby={`${choiceId}-text-${product.id}`}
                name="productId"
                value={product.id}
                required
                checked={productId === product.id}
                onChange={() => {
                  if (!locked) changeDraft({ productId: product.id });
                }}
              />
              <span
                id={`${choiceId}-text-${product.id}`}
                className="grid min-w-0 gap-1 wrap-anywhere"
              >
                <span>
                  نام <IsolatedText>{product.name}</IsolatedText>
                </span>
                <span className="text-sm text-content-muted">
                  کد <Identifier>{product.sku}</Identifier> ·{' '}
                  <IsolatedText>{product.category}</IsolatedText> · واحد{' '}
                  <IsolatedText>{product.unit}</IsolatedText> · شناسه{' '}
                  <Identifier>{product.id}</Identifier>
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {!offer && locked && <input type="hidden" name="productId" value={productId} />}
      <div className={offer ? 'grid gap-3' : 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3'}>
        {field('unitPriceMinor', 'قیمت واحد (ریال)', 'عدد صحیح بدون جداکننده')}
        {offer && offer.availableQuantity < MAX_DECLARED_QUANTITY && (
          <label htmlFor={receiptId} className="flex items-center gap-2">
            <input
              id={receiptId}
              aria-label={receiptLabel}
              type="checkbox"
              checked={receiving}
              disabled={locked || withdraw || quantityEdited}
              onChange={(event) => setReceived(event.target.checked ? '' : null)}
            />
            {receiptLabel}
          </label>
        )}
        {shortfall > 0 && !quantityEdited && !withdraw && !received && (
          <Button
            type="button"
            tone="secondary"
            disabled={locked}
            onClick={() => {
              focusPrefill.current = true;
              setReceived(toPersianDigits(String(shortfall)));
            }}
          >
            پر کردن تعداد دریافتی برای حداقل سفارش ({quantityLabel(shortfall)} عدد)
          </Button>
        )}
        {receiving ? (
          <Field
            label="تعداد دریافتی"
            hint={`موجودی فعلی ${quantityLabel(offer.availableQuantity)} عدد است. پس از بررسی موجودی جدید، تغییرات را ذخیره کنید.`}
            required
            error={
              received !== '' && total === null
                ? `عدد صحیحی از ۱ تا ${quantityLabel(MAX_DECLARED_QUANTITY - offer.availableQuantity)} بدون جداکننده وارد کنید.`
                : undefined
            }
          >
            {(control) => (
              <input
                {...control}
                ref={receiptInput}
                dir="ltr"
                required
                readOnly={locked}
                inputMode="numeric"
                className={controlClassName}
                value={received}
                onChange={(event) => setReceived(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.preventDefault();
                }}
              />
            )}
          </Field>
        ) : (
          field(
            'availableQuantity',
            'موجودی اعلام‌شده',
            'برای اعلام موجودی جدید، عددی از صفر تا ۱۰٬۰۰۰٬۰۰۰ وارد کنید.',
          )
        )}
        {total !== null && <input type="hidden" name="availableQuantity" value={total} />}
        {!offer && field('minimumQuantity', 'حداقل تعداد سفارش', 'از ۱ تا ۱۰٬۰۰۰٬۰۰۰')}
        {field('leadTimeDays', 'زمان تأمین (روز)', 'از صفر تا ۳۶۵')}
      </div>
      {offer && (
        <dl className="grid grid-cols-field-action gap-x-3 gap-y-1 text-sm">
          <dt>حداقل تعداد سفارش</dt>
          <dd>{quantityLabel(offer.minimumQuantity)}</dd>
        </dl>
      )}
      <p
        role="status"
        aria-label="راهنمای تعداد سفارش"
        className="text-sm text-content-muted empty:sr-only"
      >
        {total !== null && `موجودی پس از دریافت ${quantityLabel(total)} عدد خواهد بود. `}
        {!withdraw && !receiving && orderGuidance(values, offer)}
        {total !== null && orderGuidance({ ...values, availableQuantity: String(total) }, offer)}
      </p>
      {(offer?.status === 'DRAFT' || offer?.status === 'PUBLISHED') && (
        <label htmlFor={visibilityId} className="flex items-center gap-2">
          <input
            id={visibilityId}
            aria-label={visibilityLabel}
            type="checkbox"
            checked={changeVisibility}
            disabled={locked || hasPublishedEdits}
            onChange={(event) => setChangeVisibility(event.target.checked)}
          />
          {visibilityLabel}
          {publish && <input type="hidden" name="publish" value="yes" />}
          {withdraw && <input type="hidden" name="withdraw" value="yes" />}
        </label>
      )}
      {(hasPublishedEdits || withdraw) && (
        <p className="text-sm text-content-muted">
          {withdraw
            ? 'تا انتشار دوباره، خریداران این پیشنهاد را نمی‌بینند و نمی‌توانند آن را سفارش دهند. شرایط پیشنهاد حفظ می‌شود.'
            : 'برای توقف انتشار، ابتدا تغییرات را ذخیره کنید یا مقادیر قبلی را برگردانید.'}
        </p>
      )}
      {!offer && retryPublish !== undefined && (
        <>
          <input type="hidden" name="publish" value={retryPublish ? 'yes' : 'no'} />
          <p>{retryPublish ? 'درخواست انتشار پیشنهاد' : 'درخواست ذخیرهٔ پیش‌نویس'}</p>
        </>
      )}
      {message && (
        <Alert
          tone="warning"
          title={retry ? 'در انتظار تأیید' : 'بررسی پیشنهاد'}
          actions={
            supplierHelp ? (
              <>
                <ButtonLink
                  href={supplierHelp}
                  tone="secondary"
                  target="_blank"
                  rel="noopener noreferrer"
                  referrerPolicy="no-referrer"
                >
                  بررسی ثبت‌نام و صلاحیت‌های تأمین‌کننده (زبانهٔ جدید)
                </ButtonLink>
                {!offer && (
                  <Button
                    type="button"
                    tone="quiet"
                    onClick={() => selectedProduct.current?.focus()}
                  >
                    بازگشت به کالای انتخاب‌شده
                  </Button>
                )}
              </>
            ) : (
              reviewHref && (
                <ButtonLink href={reviewHref} tone="secondary">
                  بررسی آخرین وضعیت همین پیشنهاد
                </ButtonLink>
              )
            )
          }
        >
          {message}
          {supplierHelp && (
            <p>
              برای حفظ اطلاعات پیشنهاد، این زبانه را باز نگه دارید. پس از بررسی به همین زبانه
              برگردید. پیشنهاد خودکار ارسال نمی‌شود.
            </p>
          )}
        </Alert>
      )}
      {!offer && !retry ? (
        <div className="flex flex-wrap gap-2">
          {/* Implicit submission with Enter must never publish an offer. */}
          <Button
            type="submit"
            tone="secondary"
            name="publish"
            value="no"
            disabled={pending || !productId}
          >
            ذخیره پیش‌نویس
          </Button>
          <Button type="submit" name="publish" value="yes" disabled={pending || !productId}>
            ثبت و انتشار پیشنهاد
          </Button>
        </div>
      ) : (
        <Button
          className="justify-self-start"
          type="submit"
          disabled={
            pending ||
            stale ||
            (receiving && total === null) ||
            (!offer && (!productId || retryPublish === undefined))
          }
        >
          {pending
            ? 'در حال ارسال…'
            : retry
              ? 'تلاش دوباره با همین مقادیر'
              : withdraw
                ? 'توقف انتشار'
                : publish
                  ? 'ذخیره و انتشار'
                  : 'ذخیره تغییرات'}
        </Button>
      )}
    </form>
  );
}
