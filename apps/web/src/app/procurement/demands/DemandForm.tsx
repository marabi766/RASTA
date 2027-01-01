'use client';

import { startTransition, useActionState, useEffect, useId, useRef, useState } from 'react';

import { Alert, Button, ButtonLink, Field, Identifier, IsolatedText, controlClassName } from '@/ui';
import type { CatalogueChoice } from '@/server/marketplace';
import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { IN_PROGRESS_WRITE_MESSAGE } from '@/lib/in-progress-write';
import {
  DEMAND_EXPIRED_MESSAGE,
  DEMAND_FORBIDDEN_MESSAGE,
  DEMAND_SUBMIT_CONSEQUENCE,
  EMPTY_DEMAND_FORM,
  HELD_CHANGED_MESSAGE,
  HELD_IN_PROGRESS_MESSAGE,
  HELD_OTHER_MESSAGE,
  MAX_NOTE_LENGTH,
  PENDING_CAPACITY_MESSAGE,
  PENDING_UNCHECKED_MESSAGE,
  demandFailureText,
  demandFormValues,
  parseDemandForm,
  type DemandField,
  type DemandFormValues,
} from '@/lib/demand-commands';
import { toPersianDigits } from '@/lib/format';
import { isSessionRefusal, SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';

import { Fact, formatCount } from '../ProcurementFacts';
import { AggregationPreview, useWindowOpen, type AggregationSnapshot } from './AggregationPreview';
import { submitContributionRequest, submitDemandRequest } from './demand-actions';
import { CONTRIBUTION_FIELD, IDLE_DEMAND_FORM, type DemandFormState } from './demand-form-state';

/**
 * Catalogue selection needs a local review before the explicit confirmation.
 * Manual entry and held retries work before any bundle has loaded (docs/16
 * § ۱۶٫۲). The organization is the session's; no field names it.
 *
 * The note has no `maxLength`: the browser counts UTF-16 units and the service
 * counts code points, so the limit is the action's (`lib/demand-commands.ts`),
 * said in the hint and, past it, on the field.
 */

type CatalogueCheck =
  | { product: CatalogueChoice; quantity: number }
  | { fieldErrors: Partial<Record<DemandField, string>> };

function valuesOf(state: DemandFormState): DemandFormValues {
  switch (state.kind) {
    case 'INVALID':
    case 'IN_PROGRESS':
    case 'HELD':
    case 'NOT_CHECKED':
    case 'CAPACITY':
    case 'EXPIRED':
    case 'WINDOW_UNAVAILABLE':
      return state.values;
    default:
      return EMPTY_DEMAND_FORM;
  }
}

export function DemandForm({
  csrfToken,
  recoveryHref,
  submission,
  contribution,
  aggregation,
  products = [],
}: {
  csrfToken: string;
  /** Unfiltered GET that reads the acting organization's current hold. */
  recoveryHref: string;
  contribution?: string;
  aggregation?: AggregationSnapshot;
  products?: readonly CatalogueChoice[];
  /**
   * Minted for this render and bound to this session — or, while a submission
   * is unresolved, that submission's own key and stamp from the server's record,
   * so a retry is the same request (`server/demand-replay.ts`).
   */
  submission: { readonly id: string; readonly replay: string };
}): React.JSX.Element {
  const [state, action, pending] = useActionState(
    aggregation ? submitContributionRequest : submitDemandRequest,
    IDLE_DEMAND_FORM,
  );
  const [draft, setDraft] = useState<Pick<DemandFormValues, 'productId' | 'quantity'> | null>(null);
  const choiceId = useId();
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const [check, setCheck] = useState<CatalogueCheck | null>(null);
  const reviewedPost = useRef<FormData | null>(null);
  const review = check && 'product' in check ? check : null;
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (review) reviewHeading.current?.focus();
  }, [review]);

  const values = valuesOf(state);
  const errors =
    check && 'fieldErrors' in check
      ? check.fieldErrors
      : !review && state.kind === 'INVALID'
        ? state.fieldErrors
        : {};
  const current =
    state.kind === 'INVALID' || state.kind === 'IN_PROGRESS'
      ? { id: state.submissionId, replay: state.replay, contribution: state.contribution }
      : { ...submission, contribution };
  const waiting = useRetryAfter(state);
  // A retry under the same key must carry exactly what was sent: the controls
  // are disabled (so they post nothing) and the sent values travel hidden.
  const locked = state.kind === 'IN_PROGRESS';
  const open = useWindowOpen(locked ? undefined : aggregation?.closesAt);
  const closed =
    state.kind === 'EXPIRED' || state.kind === 'UNCONFIRMED' || state.kind === 'WINDOW_UNAVAILABLE';
  const choosing = products.length > 0 && !locked && !closed && state.kind !== 'HELD';
  const disabled = pending || waiting || closed || !open || (choosing && !ready);
  const preview =
    !choosing && !pending && (state.kind === 'IDLE' || state.kind === 'INVALID')
      ? aggregation
      : undefined;

  function clearReview(): void {
    reviewedPost.current = null;
    setCheck(null);
  }

  function reviewSelection(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (disabled) return;
    const post = new FormData(event.currentTarget);
    const parsed = parseDemandForm(demandFormValues(post));
    clearReview();
    if (!parsed.ok) {
      setCheck({ fieldErrors: parsed.fieldErrors });
      return;
    }
    const product = products.find(({ id }) => id === parsed.body.productId);
    if (!product) {
      setCheck({ fieldErrors: { productId: 'کالا را از فهرست انتخاب کنید.' } });
      return;
    }
    reviewedPost.current = post;
    setCheck({ product, quantity: parsed.body.quantity });
  }

  function confirmSelection(event: React.MouseEvent<HTMLButtonElement>): void {
    const form = event.currentTarget.form;
    const post = reviewedPost.current;
    if (!form || !post || disabled) return;
    // Consume once, even on a double click. Also catch silent changes such as autofill.
    clearReview();
    const live = new FormData(form);
    for (const [name, value] of post) {
      if (live.getAll(name).length !== 1 || live.get(name) !== value) return;
    }
    startTransition(() => action(post));
  }

  function updateDraft(event: React.ChangeEvent<HTMLInputElement>): void {
    const form = event.currentTarget.form;
    if (form) syncDraft(form);
  }

  function syncDraft(form: HTMLFormElement, fill?: number): void {
    const product = form.elements.namedItem('productId');
    const quantity = form.elements.namedItem('quantity');
    const productId = product instanceof HTMLInputElement ? product.value : '';
    if (
      fill !== undefined &&
      productId === preview?.productId &&
      quantity instanceof HTMLInputElement &&
      !quantity.disabled
    ) {
      quantity.value = String(fill);
      quantity.focus();
    }
    setDraft({
      productId,
      quantity: quantity instanceof HTMLInputElement ? quantity.value : '',
    });
  }

  return (
    <form
      aria-label="ثبت نیاز"
      action={choosing ? undefined : action}
      method={choosing ? 'post' : undefined}
      onSubmit={choosing ? reviewSelection : undefined}
      onChange={choosing ? clearReview : undefined}
      onReset={() => {
        setDraft(null);
        clearReview();
      }}
      className="flex flex-col gap-4"
    >
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={current.id} />
      <input type="hidden" name={REPLAY_FIELD} value={current.replay} />
      {current.contribution && (
        <input type="hidden" name={CONTRIBUTION_FIELD} value={current.contribution} />
      )}

      <p className="text-sm text-content-muted">{DEMAND_SUBMIT_CONSEQUENCE}</p>
      <FormBanner state={state} />
      {state.kind === 'UNCONFIRMED' && (
        <div>
          <ButtonLink href={recoveryHref} tone="secondary">
            بررسی وضعیت ثبت نیاز
          </ButtonLink>
        </div>
      )}
      {locked
        ? Object.entries(values).map(([name, value]) => (
            <input key={name} type="hidden" name={name} value={value} />
          ))
        : null}

      {choosing && (
        <fieldset disabled={disabled} className="grid min-w-0 gap-2">
          <legend className="mb-2 font-medium">
            کالای مورد نیاز را با بررسی کد و واحد آن انتخاب کنید
          </legend>
          {errors.productId && <Alert tone="warning">{errors.productId}</Alert>}
          {products.map((product) => (
            <label
              key={product.id}
              htmlFor={`${choiceId}-option-${product.id}`}
              className="flex items-center gap-3 rounded-lg border border-border p-3 has-checked:bg-surface-sunken"
            >
              <input
                id={`${choiceId}-option-${product.id}`}
                type="radio"
                aria-labelledby={`${choiceId}-text-${product.id}`}
                name="productId"
                value={product.id}
                required
                defaultChecked={values.productId === product.id}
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
      <div className="grid gap-4 sm:grid-cols-2">
        {!choosing && (
          <Field
            label="شناسه کالا"
            required
            error={errors.productId}
            hint={
              aggregation
                ? 'کالای خرید تجمیعی انتخاب‌شده. پنجرهٔ تجمیع هنگام ثبت نیاز تعیین می‌شود.'
                : 'شناسه کالا در بازار، به شکل PRD_…'
            }
          >
            {(control) => (
              <input
                {...control}
                name="productId"
                readOnly={aggregation !== undefined}
                onChange={preview && updateDraft}
                defaultValue={
                  locked ? values.productId : (aggregation?.productId ?? values.productId)
                }
                dir="ltr"
                autoComplete="off"
                className={controlClassName}
                disabled={locked}
              />
            )}
          </Field>
        )}

        <Field label="مقدار" required error={errors.quantity} hint="عدد صحیح، به واحد پایه کالا.">
          {(control) => (
            <input
              {...control}
              name="quantity"
              onChange={preview && updateDraft}
              defaultValue={values.quantity}
              inputMode="numeric"
              dir="ltr"
              autoComplete="off"
              className={controlClassName}
              disabled={locked || (choosing && disabled)}
            />
          )}
        </Field>
      </div>

      {!open && !closed && !pending && (
        <Alert tone="warning">
          مهلت این پنجره گذشته است. برای بررسی وضعیت تجمیع، صفحه را تازه کنید.
        </Alert>
      )}
      {open && preview && (
        <AggregationPreview
          snapshot={preview}
          productId={
            draft?.productId ?? (state.kind === 'IDLE' ? preview.productId : values.productId)
          }
          quantity={draft?.quantity ?? values.quantity}
          onFill={syncDraft}
        />
      )}

      <Field
        label="یادداشت"
        error={errors.note}
        hint={`اختیاری، حداکثر ${toPersianDigits(String(MAX_NOTE_LENGTH))} نویسه؛ فقط سازمان شما آن را می‌بیند.`}
      >
        {(control) => (
          <textarea
            {...control}
            name="note"
            rows={3}
            defaultValue={values.note}
            className={controlClassName}
            disabled={locked || (choosing && disabled)}
          />
        )}
      </Field>

      {choosing && review ? (
        <section
          dir="rtl"
          aria-labelledby={`${choiceId}-review`}
          className="grid gap-3 rounded-lg border border-border bg-surface-sunken p-4"
        >
          <h3 id={`${choiceId}-review`} ref={reviewHeading} tabIndex={-1} className="font-medium">
            بازبینی نیاز
          </h3>
          <dl className="grid gap-3 sm:grid-cols-2">
            <Fact label="نام کالا">
              <IsolatedText>{review.product.name}</IsolatedText>
            </Fact>
            <Fact label="مقدار">
              {formatCount(review.quantity)} <IsolatedText>{review.product.unit}</IsolatedText>
            </Fact>
            <Fact label="کد کالا">
              <Identifier>{review.product.sku}</Identifier>
            </Fact>
            <Fact label="شناسه کالا">
              <Identifier>{review.product.id}</Identifier>
            </Fact>
          </dl>
          <p className="text-sm text-content-muted">
            با تغییر هر مورد، نیاز را دوباره بازبینی کنید.
          </p>
          <div>
            <Button type="button" onClick={confirmSelection} disabled={disabled}>
              تأیید و ثبت نیاز
            </Button>
          </div>
        </section>
      ) : (
        <div className="flex flex-wrap items-center gap-2 pt-2">
          <Button type="submit" disabled={disabled}>
            {pending
              ? 'در حال ثبت…'
              : waiting
                ? 'کمی صبر کنید…'
                : choosing
                  ? 'بازبینی نیاز'
                  : 'ثبت نیاز'}
          </Button>
        </div>
      )}
    </form>
  );
}

/**
 * Holds the button for the `Retry-After` an in-progress answer gave, then offers
 * the same submission again. Without JavaScript the button is never held: a post
 * too soon is answered in progress again, which is safe.
 */
function useRetryAfter(state: DemandFormState): boolean {
  const [heldFor, setHeldFor] = useState<DemandFormState | null>(null);
  useEffect(() => {
    if (state.kind !== 'IN_PROGRESS') return;
    const timer = setTimeout(() => setHeldFor(state), state.retryAfterSeconds * 1000);
    return () => clearTimeout(timer);
  }, [state]);
  return state.kind === 'IN_PROGRESS' && heldFor !== state;
}

function FormBanner({ state }: { state: DemandFormState }) {
  switch (state.kind) {
    case 'IN_PROGRESS':
      return (
        <Alert tone="info">
          {IN_PROGRESS_WRITE_MESSAGE} کد پیگیری: {state.correlationId}
        </Alert>
      );
    case 'EXPIRED':
      return <Alert tone="warning">{DEMAND_EXPIRED_MESSAGE}</Alert>;
    case 'WINDOW_UNAVAILABLE':
      return (
        <Alert tone="warning">
          باز بودن پنجرهٔ تجمیع برای این کالا تأیید نشد. برای بررسی وضعیت آن به خرید تجمیعی
          بازگردید.
        </Alert>
      );
    case 'HELD':
      return (
        <Alert tone="warning">
          {state.reason === 'CHANGED_BODY'
            ? HELD_CHANGED_MESSAGE
            : state.reason === 'IN_PROGRESS'
              ? HELD_IN_PROGRESS_MESSAGE
              : HELD_OTHER_MESSAGE}
        </Alert>
      );
    case 'NOT_CHECKED':
      return <Alert tone="warning">{PENDING_UNCHECKED_MESSAGE}</Alert>;
    case 'CAPACITY':
      return <Alert tone="warning">{PENDING_CAPACITY_MESSAGE}</Alert>;
    case 'INVALID':
      return state.message ? <Alert tone="warning">{state.message}</Alert> : null;
    case 'REFUSED':
      return (
        <Alert tone="danger">
          {isSessionRefusal(state.reason)
            ? SESSION_REFUSAL_MESSAGES[state.reason]
            : 'این درخواست معتبر شناخته نشد. صفحه را تازه کنید و دوباره تلاش کنید.'}
        </Alert>
      );
    case 'FORBIDDEN':
      return (
        <Alert tone="danger">
          {DEMAND_FORBIDDEN_MESSAGE} کد پیگیری: {state.correlationId}
        </Alert>
      );
    case 'UNCONFIRMED':
      return <UnconfirmedWriteAlert correlationId={state.correlationId} />;
    case 'FAILED':
      return (
        <Alert tone="danger">
          {demandFailureText(state.status)} کد پیگیری: {state.correlationId}
        </Alert>
      );
    case 'IDLE':
      return null;
  }
}
