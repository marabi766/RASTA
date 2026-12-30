'use client';

import { ContextField } from '@/app/ContextField';

import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import {
  Alert,
  Button,
  ButtonLink,
  EmptyState,
  Field,
  Identifier,
  IsolatedText,
  controlClassName,
} from '@/ui';
import { ProviderUnknownRefusal } from '@/app/DemoModeNotice';
import type { SupplierComparison } from '@/app/suppliers/supplier-record-link';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { formatMoney, toPersianDigits, withoutBidiControls } from '@/lib/format';
import { contextHref } from '@/lib/page-context';
import { fingerprintOf } from '@/lib/record-fingerprint';
import {
  canonicalQuantity,
  EMPTY_PLACE_ORDER_FORM,
  OFFER_CHANGED_MESSAGE,
  offerStampField,
  PLACE_ORDER_LIMITS,
  type PlaceOrderFormValues,
} from '@/lib/place-order-fields';
import {
  advanceUnresolvedOrder,
  answerUnresolvedOrder,
  clearUnresolvedOrder,
  restoreUnresolvedOrder,
  saveUnresolvedOrder,
  settleUnresolvedOrder,
  type Binding,
  type RestoredOrder,
  type UnresolvedOrder,
  orderQuarantine,
} from '@/lib/unresolved-order';
import type { Offer } from '@/server/marketplace';
import { isSessionRefusal, SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { submitThroughSlot, useSlotActionState } from '@/lib/fenced-submission';
import { setAsideOnOpen } from '@/lib/set-aside-link';
import { ownText, ownValue } from '@/lib/own-key';

import { submitPlaceOrder } from './place-order-actions';
import {
  reviewedOffer,
  saveSortedChoice,
  takeSortedChoice,
  type SortChoice,
} from './offer-sort-choice';
import {
  maximumQuantity,
  hasPermittedQuantity,
  minimumAmountIssue,
  offerLeaders,
  validOfferPrice,
} from '../offer-snapshot';
import {
  IDLE_PLACE_ORDER_FORM,
  withRetryNote,
  type PlaceOrderFormState,
  type UnconfirmedPlaceOrder,
} from './place-order-form-state';
import { UnresolvedForm } from '@/app/UnresolvedQuarantine';

// Only a mounted, editable checkout can offer row shortcuts. A retry or a
// stale snapshot must never let a comparison row replace the original choice.
interface Choice {
  offer: Offer;
  supplierName: string | undefined;
  issue: string | null;
  total: bigint | null;
}

interface Checkout {
  choices: ReadonlyMap<string, Choice>;
  quantity: string;
  count: string | null;
  setQuantity: (quantity: string) => void;
  selected: string;
  choose: (offerId: string) => void;
  restore: ((offerId: string | undefined) => void) | null;
}

// Only called for a canonical count and an offer with a payable minimum.
function quantityIssue(offer: Offer, count: string): string | null {
  const units = Number(count);
  if (units < offer.minimumQuantity) return 'تعداد کمتر از حداقل سفارش است';
  if (units > offer.availableQuantity) return 'موجودی کافی نیست';
  if (units > maximumQuantity(offer)) return 'مبلغ سفارش از سقف مجاز بیشتر است';
  return null;
}

function sortedPage(scope: string, sort: string | undefined, count: string | null): string {
  return fingerprintOf(JSON.stringify([scope, sort, count]));
}

// A definitive refusal can carry a count into a fresh comparison without
// exposing the old terms to selection, estimates or sort restoration.
type Comparison = (Checkout & { kind: 'editable' }) | { kind: 'review'; count: string | null };
const RegisterComparison = createContext<((comparison: Comparison | null) => void) | null>(null);
const ActiveCheckout = createContext<(Checkout & { scope?: string }) | null>(null);
const ComparisonCount = createContext<string | null | undefined>(undefined);

export function OfferSelection({
  children,
  scope,
  sort,
  catalogue,
}: {
  children: ReactNode;
  scope?: string;
  sort?: string;
  catalogue?: { expectedChoice: SortChoice | null; quantity?: string };
}): React.JSX.Element {
  const [comparison, register] = useState<Comparison | null>(null);
  const checkout = comparison?.kind === 'editable' ? comparison : null;
  const arrival = useRef<{ saved: SortChoice | null } | null | undefined>(undefined);
  useLayoutEffect(() => {
    // Consume on arrival, including on an unavailable page. The checkout
    // registers only after checking for an unresolved order.
    if (arrival.current === undefined) arrival.current = { saved: takeSortedChoice() };
    if (!arrival.current || !checkout) return;
    const { saved } = arrival.current;
    arrival.current = null;
    if (!scope || !checkout.restore || checkout.selected) return;
    if (catalogue) {
      if (
        !saved ||
        !catalogue.expectedChoice ||
        saved.page !== catalogue.expectedChoice.page ||
        saved.terms !== catalogue.expectedChoice.terms ||
        checkout.quantity !== (catalogue.quantity ?? '')
      )
        return checkout.restore(undefined);
    } else if (!saved || saved.page !== sortedPage(scope, sort, checkout.count)) {
      return;
    }
    const { page, terms } = saved;
    const match = Array.from(checkout.choices.values()).find(
      ({ offer, total }) =>
        (checkout.quantity === '' || total !== null) && reviewedOffer(page, offer) === terms,
    );
    checkout.restore(match?.offer.id);
  }, [scope, sort, catalogue, checkout]);

  return (
    <RegisterComparison.Provider value={register}>
      <ComparisonCount.Provider value={comparison?.count}>
        <ActiveCheckout.Provider value={checkout && { ...checkout, scope }}>
          {children}
        </ActiveCheckout.Provider>
      </ComparisonCount.Provider>
    </RegisterComparison.Provider>
  );
}

type OfferComparisonFormProps = {
  context: string;
  action: string;
  label: string;
  children: ReactNode;
} & ({ sortName: 'sort' | 'offerSort' } | { appliedSort: string | undefined });

export function OfferComparisonForm(props: OfferComparisonFormProps): React.JSX.Element {
  const checkout = useContext(ActiveCheckout);
  return (
    <form
      method="get"
      action={props.action}
      rel="noreferrer"
      className="flex flex-wrap items-end gap-4"
      aria-label={props.label}
      onSubmit={(event) => {
        const choice = checkout?.choices.get(checkout.selected);
        if (!checkout?.scope || !choice) return saveSortedChoice(null);
        if (checkout.quantity !== '' && choice.total === null) return saveSortedChoice(null);
        // A standing retry keeps the applied ordering, including the default,
        // even if the buyer has edited the separate sort control.
        const sort =
          'sortName' in props
            ? new FormData(event.currentTarget).get(props.sortName)
            : props.appliedSort;
        if (sort !== undefined && typeof sort !== 'string') return saveSortedChoice(null);
        const page = sortedPage(checkout.scope, sort, checkout.count);
        saveSortedChoice({ page, terms: reviewedOffer(page, choice.offer) });
      }}
    >
      <ContextField context={props.context} />
      {props.children}
    </form>
  );
}

// No registration keeps the page's applied filter. An invalid or cleared
// edit explicitly drops it, even when the page arrived with a quantity.
function useComparisonQuantity(original?: string): string | undefined {
  const count = useContext(ComparisonCount);
  return count === undefined ? original : (count ?? undefined);
}

export function SortQuantity(): React.JSX.Element | null {
  const quantity = useComparisonQuantity();
  return quantity ? <input type="hidden" name="quantity" value={quantity} /> : null;
}

export function CatalogueResultsLink({
  context,
  selection,
}: {
  context: string;
  selection: Readonly<Record<string, string | undefined>>;
}): React.JSX.Element {
  const quantity = useComparisonQuantity(selection.quantity);
  return (
    <ButtonLink
      href={contextHref(context, '/marketplace', { ...selection, quantity })}
      tone="quiet"
      referrerPolicy="no-referrer"
    >
      بازگشت به نتایج جست‌وجو
    </ButtonLink>
  );
}

export interface SupplierReview {
  readonly href: string;
  readonly context: string;
  readonly comparison?: SupplierComparison;
}

export function SupplierComparisonLink({
  href,
  context,
  comparison,
  children,
}: SupplierReview & { children: ReactNode }): React.JSX.Element {
  const quantity = useComparisonQuantity(comparison?.quantity);
  return (
    <a
      href={contextHref(context, href, comparison ? { ...comparison, quantity } : {}, {
        bindPath: true,
      })}
      className="font-medium underline"
      referrerPolicy="no-referrer"
    >
      {children}
    </a>
  );
}

const RANK_LABELS = {
  both: 'انتخاب ارزان‌ترین و سریع‌ترین پیشنهاد',
  cheapest: 'انتخاب ارزان‌ترین پیشنهاد',
  fastest: 'انتخاب سریع‌ترین پیشنهاد',
};

function rankedButton(
  checkout: Checkout,
  offer: Offer,
  rank: keyof typeof RANK_LABELS,
): React.JSX.Element | null {
  const choice = checkout.choices.get(offer.id);
  if (!choice || choice.total === null || checkout.count === null) return null;
  const selected = checkout.selected === offer.id;
  return (
    <Button
      type="button"
      tone={selected ? 'primary' : 'secondary'}
      aria-pressed={selected}
      onClick={() => checkout.choose(offer.id)}
    >
      <span className="min-w-0 wrap-anywhere">
        {RANK_LABELS[rank]}
        <span className="block font-normal">
          {choice.supplierName ? (
            <IsolatedText>{choice.supplierName}</IsolatedText>
          ) : (
            <Identifier>{offer.supplierOrganizationId}</Identifier>
          )}
          {' — '}
          {rank !== 'both' && `${formatMoney(choice.total)} برای `}
          {toPersianDigits(checkout.count)} واحد، تحویل در{' '}
          {toPersianDigits(String(offer.leadTimeDays))} روز
        </span>
      </span>
    </Button>
  );
}

// An unnamed editor outside both forms. Keep the buyer's original digits here.
export function ComparisonQuantity(): React.JSX.Element | null {
  const checkout = useContext(ActiveCheckout);
  if (!checkout?.choices.size) return null;
  const invalid = checkout.quantity !== '' && checkout.count === null;
  const matches = Array.from(checkout.choices.values()).filter((choice) => choice.total !== null);
  // OffersScreen excludes the buyer's own offers before signing. Only the opaque
  // buyer-bound comparison scope and the remaining signed choices reach this client.
  const leaders =
    checkout.count !== null && checkout.scope
      ? offerLeaders(
          matches.map(({ offer }) => offer),
          checkout.scope,
          Number(checkout.count),
        )
      : null;
  const field = (
    <Field
      className="my-4 max-w-sm"
      label="تعداد برای مقایسه"
      hint={
        <>
          جمع برآوردی هر پیشنهاد را ببینید. همین تعداد برای سفارش استفاده می‌شود.
          <span
            role="status"
            aria-label="نتیجهٔ مقایسهٔ تعداد"
            className="block text-sm font-medium text-content"
          >
            {checkout.count !== null &&
              `از ${toPersianDigits(String(checkout.choices.size))} پیشنهاد قابل مقایسه در این صفحه، ${toPersianDigits(String(matches.length))} مورد با این تعداد سازگار است.`}
          </span>
        </>
      }
      error={
        invalid
          ? `عدد صحیح از ۱ تا ${toPersianDigits(String(PLACE_ORDER_LIMITS.quantity.max))} وارد کنید.`
          : undefined
      }
    >
      {(control) => (
        <input
          {...control}
          inputMode="numeric"
          autoComplete="off"
          value={checkout.quantity}
          onChange={(event) => checkout.setQuantity(event.target.value)}
          className={controlClassName}
        />
      )}
    </Field>
  );
  return (
    <>
      {field}
      {leaders && (
        <div
          role="group"
          aria-label="انتخاب از پیشنهادهای سازگار با این تعداد در این صفحه"
          dir="rtl"
          className="mb-4 flex flex-wrap gap-2"
        >
          {leaders.cheapest.id === leaders.fastest.id ? (
            rankedButton(checkout, leaders.cheapest, 'both')
          ) : (
            <>
              {rankedButton(checkout, leaders.cheapest, 'cheapest')}
              {rankedButton(checkout, leaders.fastest, 'fastest')}
            </>
          )}
        </div>
      )}
    </>
  );
}

export function OfferEstimate({
  offerId,
  version,
}: {
  offerId: string;
  version: number;
}): React.JSX.Element | null {
  const choice = useContext(ActiveCheckout)?.choices.get(offerId);
  if (choice?.offer.version !== version || (choice.issue === null && choice.total === null))
    return null;
  return (
    <div className="mt-1 font-medium">
      {choice.total === null ? choice.issue : `جمع برآوردی: ${formatMoney(choice.total)}`}
    </div>
  );
}

export function ChooseOffer({
  offerId,
  version,
  leadTimeDays,
}: {
  offerId: string;
  version: number;
  leadTimeDays: number;
}): React.JSX.Element | null {
  const checkout = useContext(ActiveCheckout);
  const choice = checkout?.choices.get(offerId);
  if (!checkout || choice?.offer.version !== version) return null;
  const selected = checkout.selected === offerId;
  return (
    <div className="mt-2">
      <Button
        type="button"
        disabled={checkout.quantity !== '' && choice.total === null}
        tone={selected ? 'primary' : 'secondary'}
        aria-pressed={selected}
        onClick={() => checkout.choose(offerId)}
      >
        انتخاب پیشنهاد
        <span className="sr-only"> با تحویل {toPersianDigits(String(leadTimeDays))} روزه</span>
      </Button>
    </div>
  );
}

/**
 * Placing an order for one offer.
 *
 * What it says about money is limited to what is true. The portal is not
 * connected to a bank (`CLAUDE.md`): the platform holds the order's amount from
 * the organization's wallet balance, which is itself simulated — so the copy
 * says "wallet", says "simulated", and never says "pay". It does not say the
 * order is confirmed either: placing it asks the supplier to accept, and the
 * order page shows where it is.
 *
 * The price is not a field. The service prices the order from its own offer
 * (and refuses a body that carries a price) — but only at the offer version this
 * page drew (D-156): each offer's signed stamp is posted with the choice, so the
 * figure in the option text is the price charged, or the order is refused and
 * nothing is placed.
 *
 * The offers it is given are the ones this organization may order from —
 * `OffersScreen` leaves out its own. That is a convenience; the service refuses
 * an order from oneself on its own account.
 */

export interface PlaceOrderFormProps {
  readonly initialQuantity?: string;
  readonly offers: readonly Offer[];
  readonly product?: { readonly name: string; readonly sku: string; readonly unit: string };
  readonly supplierNames?: Readonly<Record<string, string>>;
  /** Only readable supplier records with a return target for this exact offer. */
  readonly supplierReviews?: Readonly<Record<string, SupplierReview>>;
  /** The signed stamp of each drawn offer's version, by offer id (`server/offer-stamp.ts`). */
  readonly offerStamps: Readonly<Record<string, string>>;
  readonly csrfToken: string;
  readonly submissionId: string;
  /** The page's opaque organization tag. Without it there is no safe orders shortcut. */
  readonly context?: string;
  /** Applied comparison and catalogue fields from the page, never the raw search query. */
  readonly reviewParams?: Readonly<Record<string, string | undefined>>;
  /** This page's own address: following it is a full navigation that mints a new submission id. */
  readonly newOrderHref: string;
  /** The product this form orders for: an unresolved order is remembered per product. */
  readonly productId: string;
  /** Whose login this page was drawn for (`submissionBinding`); one-way tags, not session values. */
  readonly binding: Binding;
  /** How long a remembered order outlives its login at most: the session's lifetime. */
  readonly sessionMaxAgeSeconds: number;
}

/**
 * The form, drawn the one way every fenced form is (`UnresolvedForm`): behind
 * the device's quarantine of this kind — while an earlier request this person
 * cannot be shown has an unknown outcome, the fixed warning comes first — and,
 * every time it mounts, from the unresolved order `sessionStorage` keeps for
 * this product and person (F1): its uncertainty view with its original key.
 * The first paint is the server's (nothing), so hydration agrees.
 */
export function PlaceOrderForm(props: PlaceOrderFormProps) {
  const { productId, binding, sessionMaxAgeSeconds } = props;
  const restore = () => {
    const restored = restoreUnresolvedOrder(productId, binding, sessionMaxAgeSeconds);
    return restored
      ? { submissionId: restored.order.submissionId, state: unconfirmedFrom(restored) }
      : null;
  };
  return (
    <UnresolvedForm
      key={props.submissionId}
      source={orderQuarantine}
      account={binding}
      scope={productId}
      restore={restore}
    >
      {(restored) => <OrderForm {...props} initial={restored ?? IDLE_PLACE_ORDER_FORM} />}
    </UnresolvedForm>
  );
}

function unconfirmedFrom(restored: RestoredOrder): UnconfirmedPlaceOrder {
  const { correlationId, submissionId, values } = restored.order;
  return {
    kind: 'UNCONFIRMED',
    correlationId,
    submissionId,
    values,
    ...(restored.kind === 'VIEW_ONLY' ? { viewOnly: true as const } : {}),
  };
}

/**
 * The submission as the action will validate it — the same offer text, the
 * quantity as a count — or null when the action would refuse it before sending
 * anything (nothing to remember then).
 */
function pendingFrom(form: FormData): Omit<UnresolvedOrder, 'savedAt'> | null {
  const submissionId = form.get(SUBMISSION_FIELD);
  const offerId = form.get('offerId');
  const quantity = form.get('quantity');
  if (typeof submissionId !== 'string' || typeof offerId !== 'string') return null;
  if (typeof quantity !== 'string') return null;

  const canonical = canonicalQuantity(quantity);
  const offer = offerId.trim();
  if (canonical === null || offer === '' || offer.length > 64) return null;
  // The action refuses an offer without its stamp before sending anything.
  const offerStamp = form.get(offerStampField(offer));
  if (typeof offerStamp !== 'string' || offerStamp === '') return null;
  if (offerStamp.length > PLACE_ORDER_LIMITS.offerStamp.max) return null;
  return {
    submissionId,
    values: { offerId: offer, quantity: canonical, offerStamp },
    correlationId: null,
  };
}

function OrderForm({
  initialQuantity = '',
  offers,
  offerStamps,
  product,
  supplierNames,
  supplierReviews,
  csrfToken,
  submissionId,
  context,
  reviewParams,
  newOrderHref,
  productId,
  binding,
  sessionMaxAgeSeconds,
  initial,
}: PlaceOrderFormProps & { initial: PlaceOrderFormState }) {
  const send = useCallback(
    async (previous: PlaceOrderFormState, form: FormData): Promise<PlaceOrderFormState> => {
      const retrying = previous.kind === 'UNCONFIRMED' ? previous : null;
      // Remembered BEFORE it is sent (F1): from here until an answer, a reload or
      // a lost response must find the same key, not mint another.
      const unsent = retrying ? null : pendingFrom(form);
      const submissionId = retrying
        ? retrying.submissionId
        : String(form.get(SUBMISSION_FIELD) ?? '');
      return submitThroughSlot<PlaceOrderFormState>({
        submissionId,
        retrying,
        stored: () => {
          const stored = restoreUnresolvedOrder(productId, binding, sessionMaxAgeSeconds);
          return stored
            ? { submissionId: stored.order.submissionId, state: unconfirmedFrom(stored) }
            : null;
        },
        // If it cannot be remembered it is not sent: a lost response would leave a
        // committed order and a reload that mints another key.
        remember: () => (unsent ? saveUnresolvedOrder(productId, unsent, binding) : null),
        // The same request is sent again only while its own entry still holds the
        // slot, from the login it is bound to: once set aside — another order may
        // have taken the slot since — this view no longer re-sends.
        admitRetry: (view) => {
          const stored = restoreUnresolvedOrder(productId, binding, sessionMaxAgeSeconds);
          return stored?.kind === 'RETRYABLE' && stored.order.submissionId === view.submissionId
            ? null
            : { ...view, viewOnly: true };
        },
        // Its own send identity recorded before it leaves (`lib/unresolved-tenancy.ts`).
        advance: () => advanceUnresolvedOrder(productId, submissionId, binding),
        send: () => submitPlaceOrder(previous, form),
        // The call itself failed — a lost response after the order may have
        // committed, or the portal's own gate answering 401 JSON to an action POST
        // whose session has ended. Either way the doubt is still there; only
        // `/auth/session` answering 401 says the session ended (same key, same body).
        failed: (ended) => {
          if (retrying) return withRetryNote(retrying, ended ? 'sessionEnded' : 'retryUnknown');
          if (!unsent) return null;
          return ended
            ? { kind: 'UNCONFIRMED', ...unsent, sessionEnded: true }
            : { kind: 'UNCONFIRMED', ...unsent };
        },
        answer: (state, attempt) => answerUnresolvedOrder(productId, state, binding, attempt),
        settle: (attempt, settlement) =>
          settleUnresolvedOrder(productId, submissionId, binding, attempt, settlement),
        held: { kind: 'HELD' },
        unavailable: { kind: 'STORAGE_UNAVAILABLE' },
      });
    },
    [productId, binding, sessionMaxAgeSeconds],
  );
  const [state, action, pending] = useSlotActionState<PlaceOrderFormState>(send, initial);
  // Keep missing offers across refusals, only for this page's snapshot.
  const [missing, setMissing] = useState<ReadonlySet<string>>(() => new Set());
  if (state.kind === 'NOT_FOUND' && !missing.has(state.values.offerId)) {
    setMissing(new Set(missing).add(state.values.offerId));
  }

  // Full navigation lets the orders page check the current session before reading the buyer list.
  const ordersLink = context?.trim() ? (
    <a
      href={contextHref(context, '/orders', { role: 'BUYER' })}
      className="underline"
      referrerPolicy="no-referrer"
    >
      فهرست سفارش‌ها
    </a>
  ) : null;

  if (state.kind === 'UNCONFIRMED') {
    return (
      <UnconfirmedOrder
        state={state}
        action={action}
        pending={pending}
        csrfToken={csrfToken}
        offers={offers}
        ordersLink={ordersLink}
        newOrderHref={newOrderHref}
        onStartNew={() => clearUnresolvedOrder(productId, state.submissionId, binding)}
      />
    );
  }

  function reviewHref(quantity: string | null): string | null {
    return context?.trim()
      ? contextHref(context, newOrderHref, { ...reviewParams, quantity }, { bindPath: true })
      : null;
  }

  if (state.kind === 'OFFER_CHANGED') {
    return <OfferChanged state={state} reviewHref={reviewHref(state.reviewQuantity)} />;
  }

  // An empty catalogue rules out a fresh order, never a replay of a prior send.
  if (offers.length === 0) {
    return (
      <EmptyState
        title="پیشنهادی برای سفارش نیست"
        description="برای ثبت سفارش، قیمت واحد باید بیشتر از صفر و حداقل سفارش در محدودهٔ موجودی و سقف مجاز باشد. تأمین‌کننده باید از سازمانی دیگر باشد و صلاحیت فعال تأمین کالا داشته باشد."
      />
    );
  }

  const kept = state.kind === 'INVALID' || state.kind === 'NOT_FOUND';
  const freshValues =
    state.kind === 'IDLE'
      ? { ...EMPTY_PLACE_ORDER_FORM, quantity: initialQuantity }
      : EMPTY_PLACE_ORDER_FORM;
  const values: PlaceOrderFormValues = kept ? state.values : freshValues;
  const errors = state.kind === 'INVALID' ? state.fieldErrors : {};
  const currentSubmissionId = kept ? state.submissionId : submissionId;

  return (
    <OrderEntry
      key={`${state.kind}:${currentSubmissionId}:${values.offerId}`}
      action={action}
      pending={pending}
      state={state}
      values={values}
      errors={errors}
      missing={missing}
      ordersLink={ordersLink}
      reviewHref={reviewParams ? reviewHref : () => newOrderHref}
      offers={offers}
      offerStamps={offerStamps}
      product={product}
      supplierNames={supplierNames}
      supplierReviews={supplierReviews}
      csrfToken={csrfToken}
      submissionId={currentSubmissionId}
    />
  );
}

function OrderEntry({
  action,
  pending,
  state,
  values,
  errors,
  missing,
  ordersLink,
  reviewHref,
  offers,
  offerStamps,
  product,
  supplierNames,
  supplierReviews,
  csrfToken,
  submissionId,
}: {
  action: (form: FormData) => void;
  pending: boolean;
  state: PlaceOrderFormState;
  values: PlaceOrderFormValues;
  errors: Partial<Record<'offerId' | 'quantity' | 'offerStamp', string>>;
  missing: ReadonlySet<string>;
  ordersLink: ReactNode;
  reviewHref: (quantity: string | null) => string | null;
  offers: readonly Offer[];
  offerStamps: Readonly<Record<string, string>>;
  product?: PlaceOrderFormProps['product'];
  supplierNames?: PlaceOrderFormProps['supplierNames'];
  supplierReviews?: PlaceOrderFormProps['supplierReviews'];
  csrfToken: string;
  submissionId: string;
}) {
  const [offerId, setOfferId] = useState(values.offerId);
  const [reviewRequired, setReviewRequired] = useState(false);
  const [quantity, setQuantity] = useState(values.quantity);
  const [mismatched, setMismatched] = useState(false);
  const offer = offers.find((item) => item.id === offerId);
  const count = canonicalQuantity(quantity);
  const priceValid = offer !== undefined && validOfferPrice(offer);
  const unavailable = !offer || missing.has(offerId) || !hasPermittedQuantity(offer);
  // Stock can change without a new price version. A refusal without a field
  // gives us no verified replacement limits (and can also mean a used key).
  const needsRefresh = mismatched || (state.kind === 'INVALID' && state.message !== null);
  const refreshHref = needsRefresh || state.kind === 'NOT_FOUND' ? reviewHref(count) : null;
  const stamp = offer ? ownText(offerStamps, offer.id) : undefined;
  const inRange = !unavailable && count !== null && quantityIssue(offer, count) === null;
  const rangeHint =
    !needsRefresh && !unavailable
      ? `عدد صحیح از ${toPersianDigits(String(offer.minimumQuantity))} تا ${toPersianDigits(String(maximumQuantity(offer)))} وارد کنید.`
      : undefined;
  const quantityError =
    offerId === values.offerId && quantity === values.quantity ? errors.quantity : undefined;
  const rangeError = !quantityError && quantity !== '' && !inRange ? rangeHint : undefined;
  const hasStamp = !!stamp && stamp.length <= PLACE_ORDER_LIMITS.offerStamp.max;
  const ready = !needsRefresh && inRange && priceValid && hasStamp;
  const review = !pending && hasStamp ? ownValue(supplierReviews, offerId) : undefined;
  const total = ready ? BigInt(offer.unitPriceMinor) * BigInt(count) : null;
  const valid = total !== null && total > 0n && total <= MAX_AMOUNT_MINOR;

  const register = useContext(RegisterComparison);
  const selectRef = useRef<HTMLSelectElement>(null);
  useLayoutEffect(() => {
    if (!register || pending) return;
    if (needsRefresh) {
      register({ kind: 'review', count });
      return () => register(null);
    }
    const choices = new Map<string, Choice>();
    for (const item of offers) {
      const signed = ownText(offerStamps, item.id);
      if (
        signed &&
        signed.length <= PLACE_ORDER_LIMITS.offerStamp.max &&
        !missing.has(item.id) &&
        hasPermittedQuantity(item)
      ) {
        const issue = count === null ? null : quantityIssue(item, count);
        const total = count !== null && !issue ? BigInt(item.unitPriceMinor) * BigInt(count) : null;
        choices.set(item.id, {
          offer: item,
          supplierName: ownText(supplierNames, item.supplierOrganizationId),
          issue,
          total,
        });
      }
    }
    register({
      kind: 'editable',
      choices,
      quantity,
      count,
      setQuantity,
      selected: offerId,
      restore:
        state.kind === 'IDLE'
          ? (id) => {
              if (id) setOfferId(id);
              else setReviewRequired(true);
            }
          : null,
      choose(id) {
        const choice = choices.get(id);
        if (!choice || (quantity !== '' && choice.total === null)) return;
        setOfferId(id);
        selectRef.current?.focus();
      },
    });
    return () => register(null);
  }, [
    register,
    pending,
    needsRefresh,
    offers,
    offerStamps,
    supplierNames,
    missing,
    offerId,
    quantity,
    count,
    state.kind,
  ]);

  return (
    <form
      action={action}
      onReset={() => setOfferId(values.offerId)}
      onSubmit={(event) => {
        // A missing or malformed count can only reach local field validation.
        if (pending || needsRefresh || unavailable || (count !== null && !valid)) {
          event.preventDefault();
          return;
        }
        // A browser can restore controls without firing change. Never dispatch
        // a different line or stamp from the one behind the visible estimate.
        const form = new FormData(event.currentTarget);
        if (
          form.get(SUBMISSION_FIELD) !== submissionId ||
          form.get('offerId') !== offerId ||
          form.get('quantity') !== quantity ||
          form.get(offerStampField(offerId)) !== stamp
        ) {
          event.preventDefault();
          setMismatched(true);
        }
      }}
      aria-labelledby="place-order-heading"
      className="flex min-w-0 flex-col gap-4"
    >
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submissionId} />
      {/* What the page drew, per offer: the action sends the chosen offer's version from it. */}
      {offers
        .filter((offer) => !needsRefresh && !missing.has(offer.id))
        .map((offer) => (
          <input
            key={offer.id}
            type="hidden"
            name={offerStampField(offer.id)}
            value={ownText(offerStamps, offer.id) ?? ''}
          />
        ))}

      <h3 id="place-order-heading" className="text-base font-medium">
        ثبت سفارش
      </h3>
      <p className="text-sm text-content-muted">
        سفارش فقط با قیمت و زمان تحویلی که در این صفحه می‌بینید ثبت می‌شود. اگر تأمین‌کننده یکی از
        این دو را تغییر دهد، باید پیشنهاد را دوباره بررسی کنید. پلتفرم به بانک واقعی وصل نیست: وجه
        سفارش از موجودی کیف پول شبیه‌سازی‌شدهٔ سازمان شما نگه داشته می‌شود و سفارش تا پذیرش
        تأمین‌کننده قطعی نیست.
      </p>

      <FormBanner state={state} />
      {reviewRequired && !offerId ? (
        <Alert tone="warning">
          پیشنهاد انتخاب‌شده تغییر کرده یا دیگر در دسترس نیست. پیشنهادها را دوباره بررسی و انتخاب
          کنید.
        </Alert>
      ) : null}
      {mismatched ? (
        <Alert tone="warning">اطلاعات فرم با خلاصهٔ سفارش یکسان نیست. درخواست ارسال نشد.</Alert>
      ) : null}
      {refreshHref ? (
        <div className="flex flex-wrap gap-4 text-sm">
          {needsRefresh ? ordersLink : null}
          <a href={refreshHref} referrerPolicy="no-referrer" className="underline">
            دیدن دوبارهٔ پیشنهادها
          </a>
        </div>
      ) : null}

      <Field
        label="پیشنهاد"
        required
        error={offerId === values.offerId ? errors.offerId : undefined}
        className="min-w-0"
      >
        {(control) => (
          <select
            {...control}
            ref={selectRef}
            name="offerId"
            disabled={pending || needsRefresh}
            value={offerId}
            onChange={(event) => setOfferId(event.target.value)}
            className={`min-w-0 ${controlClassName}`}
          >
            <option value="" disabled>
              انتخاب کنید
            </option>
            {offers.map((item) => {
              const reason = missing.has(item.id)
                ? 'دیگر در دسترس نیست'
                : !hasPermittedQuantity(item)
                  ? (minimumAmountIssue(item) ?? 'تعداد مجاز برای سفارش ندارد')
                  : null;
              const price = validOfferPrice(item)
                ? formatMoney(item.unitPriceMinor)
                : 'قیمت نامعتبر';
              const minimum = toPersianDigits(String(item.minimumQuantity));
              const available = toPersianDigits(String(item.availableQuantity));
              const delivery = toPersianDigits(String(item.leadTimeDays));
              const details =
                reason ??
                `${price} — تحویل ${delivery} روز — کمینه ${minimum} — موجودی ${available}`;
              const name = ownText(supplierNames ?? {}, item.supplierOrganizationId);
              const supplier = name
                ? `${name} — ${item.supplierOrganizationId}`
                : item.supplierOrganizationId;
              return (
                <option key={item.id} value={item.id} disabled={reason !== null}>
                  {`${withoutBidiControls(supplier)} — ${details}`}
                </option>
              );
            })}
          </select>
        )}
      </Field>

      <Field
        label="تعداد"
        required
        hint={rangeError ? undefined : rangeHint}
        error={quantityError ?? rangeError}
      >
        {(control) => (
          <input
            {...control}
            name="quantity"
            disabled={pending || needsRefresh}
            inputMode="numeric"
            autoComplete="off"
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
            className={controlClassName}
          />
        )}
      </Field>

      <section
        aria-labelledby="order-summary-heading"
        aria-live="polite"
        className="min-w-0 wrap-anywhere rounded-md border border-border p-4 text-sm"
      >
        <h4 id="order-summary-heading" className="font-medium">
          خلاصهٔ سفارش
        </h4>
        {product ? (
          <p>
            کالا: <IsolatedText>{product.name}</IsolatedText> — کد کالا:{' '}
            <Identifier>{product.sku}</Identifier> — واحد:{' '}
            <IsolatedText>{product.unit}</IsolatedText>
          </p>
        ) : null}
        {offer && !needsRefresh && !unavailable ? (
          <>
            <p>
              تأمین‌کننده:{' '}
              <IsolatedText>
                {ownText(supplierNames ?? {}, offer.supplierOrganizationId) ??
                  'نام تأمین‌کننده در دسترس نیست'}
              </IsolatedText>{' '}
              — شناسه: <Identifier>{offer.supplierOrganizationId}</Identifier>
            </p>
            {review ? (
              <p>
                <SupplierComparisonLink {...review}>بررسی تأمین‌کننده</SupplierComparisonLink>
              </p>
            ) : null}
            <p>
              قیمت واحد پیشنهاد:{' '}
              {priceValid ? formatMoney(offer.unitPriceMinor) : 'نامعتبر یا در دسترس نیست'}
            </p>
            <p>زمان تحویل: {toPersianDigits(String(offer.leadTimeDays))} روز</p>
            <p>
              کمینه: {toPersianDigits(String(offer.minimumQuantity))} — موجودی اعلام‌شده:{' '}
              {toPersianDigits(String(offer.availableQuantity))}
            </p>
          </>
        ) : null}
        {needsRefresh ? (
          <p>پیش از ثبت سفارش، پیشنهادها را دوباره ببینید.</p>
        ) : valid ? (
          <>
            <p>
              تعداد: {toPersianDigits(count ?? '')}{' '}
              {product && <IsolatedText>{product.unit}</IsolatedText>}
            </p>
            <p>جمع برآوردی: {formatMoney(total)}</p>
            <p>موجودی و شرایط هنگام ثبت دوباره توسط سامانه بررسی می‌شود.</p>
          </>
        ) : total === 0n ? (
          <p>مبلغ سفارش باید بیشتر از صفر باشد. پیشنهاد دیگری انتخاب کنید.</p>
        ) : total !== null ? (
          <p>مبلغ سفارش از سقف مجاز بیشتر است. تعداد را کاهش دهید یا پیشنهاد دیگری انتخاب کنید.</p>
        ) : (
          <p>
            {unavailable && offer && priceValid
              ? 'این پیشنهاد در دسترس نیست؛ پیشنهاد دیگری انتخاب کنید.'
              : !offer
                ? 'برای دیدن برآورد، پیشنهاد و تعداد را انتخاب کنید.'
                : !priceValid || !stamp
                  ? 'قیمت یا اطلاعات پیشنهاد معتبر نیست؛ صفحه را تازه کنید.'
                  : 'برای دیدن برآورد، تعداد مجاز را وارد کنید.'}
          </p>
        )}
      </section>

      <div>
        <Button type="submit" disabled={pending || !valid}>
          {pending ? 'در حال ثبت…' : 'ثبت سفارش'}
        </Button>
      </div>
    </form>
  );
}

export const HELD_MESSAGE =
  'سفارش فرستاده نشد: درخواست دیگری برای همین کالا از همین مرورگر فرستاده شده و نتیجه‌اش هنوز معلوم نیست؛ ممکن است سفارش ثبت شده باشد. پیش از هر کار دیگر فهرست سفارش‌ها را ببینید و سپس صفحه را تازه کنید.';

function FormBanner({ state }: { state: PlaceOrderFormState }) {
  if (state.kind === 'INVALID' && state.message) {
    return <Alert tone="warning">{state.message}</Alert>;
  }

  if (state.kind === 'REFUSED' && state.reason === 'PROVIDER_UNKNOWN') {
    return <ProviderUnknownRefusal />;
  }

  if (state.kind === 'REFUSED') {
    return (
      <Alert tone="danger">
        {isSessionRefusal(state.reason)
          ? SESSION_REFUSAL_MESSAGES[state.reason]
          : 'این درخواست معتبر شناخته نشد. صفحه را تازه کنید و دوباره تلاش کنید.'}
      </Alert>
    );
  }

  if (state.kind === 'HELD') return <Alert tone="warning">{HELD_MESSAGE}</Alert>;

  if (state.kind === 'STORAGE_UNAVAILABLE') {
    return (
      <Alert tone="danger">
        سفارش ارسال نشد: در این مرورگر نمی‌توان سفارش را به‌طور امن ثبت کرد، چون ذخیره‌سازی مرورگر
        در دسترس نیست (مثلاً حالت خصوصی یا حافظهٔ پر). از مرورگر دیگری استفاده کنید یا فضا را آزاد
        کنید و دوباره تلاش کنید.
      </Alert>
    );
  }

  if (state.kind === 'FORBIDDEN') {
    return (
      <Alert tone="danger">ثبت سفارش در اختیار شما نیست. کد پیگیری: {state.correlationId}</Alert>
    );
  }

  if (state.kind === 'NOT_FOUND') {
    // Absent and unpublished read the same: the service answers one 404 for both.
    return (
      <Alert tone="warning">
        این پیشنهاد دیگر در دسترس نیست و سفارشی ثبت نشد. صفحه را تازه کنید و پیشنهاد دیگری را
        برگزینید.
      </Alert>
    );
  }

  return null;
}

/**
 * The offer was repriced after this page drew it (D-156). A definite refusal —
 * nothing was placed — so it says so; and no form is offered on the old stamps:
 * the one way on is a fresh read of the offers (a full navigation, which also
 * mints a new submission id).
 */
function OfferChanged({
  state,
  reviewHref,
}: {
  state: Extract<PlaceOrderFormState, { kind: 'OFFER_CHANGED' }>;
  reviewHref: string | null;
}): React.JSX.Element {
  const register = useContext(RegisterComparison);
  useLayoutEffect(() => {
    if (!register) return;
    register({ kind: 'review', count: state.reviewQuantity });
    return () => register(null);
  }, [register, state.reviewQuantity]);

  return (
    <section aria-labelledby="place-order-heading" className="flex flex-col gap-4">
      <h3 id="place-order-heading" className="text-base font-medium">
        ثبت سفارش
      </h3>
      <Alert tone="warning">
        {OFFER_CHANGED_MESSAGE} کد پیگیری: {state.correlationId}
      </Alert>
      {reviewHref && (
        <a href={reviewHref} referrerPolicy="no-referrer" className="underline self-start text-sm">
          دیدن دوبارهٔ پیشنهادها
        </a>
      )}
    </section>
  );
}

/**
 * Sent, maybe placed, not confirmed. A response can be lost after commit —
 * this never says "not placed". The retry re-sends the kept values under the kept
 * submission id (the service replays or completes the first request); starting a
 * new order is a separate, labelled action and the only one that mints a new id.
 */
function UnconfirmedOrder({
  state,
  action,
  pending,
  csrfToken,
  offers,
  ordersLink,
  newOrderHref,
  onStartNew,
}: {
  state: UnconfirmedPlaceOrder;
  action: (form: FormData) => void;
  pending: boolean;
  csrfToken: string;
  offers: readonly Offer[];
  ordersLink: ReactNode;
  newOrderHref: string;
  /** Forgets the unresolved order: called by the one action that is allowed to. */
  onStartNew: () => void;
}) {
  const offer = offers.find((candidate) => candidate.id === state.values.offerId);
  // A restored order from another login, or a call the gate refused because the
  // session ended: its id cannot be sent now, and sending it after a re-login is
  // not an option either (the id is bound to the old login).
  const canRetry = !state.viewOnly && !state.sessionEnded && state.values.offerStamp !== '';
  const canStartNew = !pending && offers.length > 0;
  return (
    <form action={action} aria-labelledby="place-order-heading" className="flex flex-col gap-4">
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={state.submissionId} />
      <input type="hidden" name="offerId" value={state.values.offerId} />
      <input type="hidden" name="quantity" value={state.values.quantity} />
      {/* The stamp the first send carried: the retry is the same body, at the same version. */}
      <input
        type="hidden"
        name={offerStampField(state.values.offerId)}
        value={state.values.offerStamp}
      />

      <h3 id="place-order-heading" className="text-base font-medium">
        ثبت سفارش
      </h3>
      <Alert tone="warning">
        نتوانستیم تأیید کنیم که سفارش ثبت شد یا نه؛ ممکن است سفارش ثبت شده باشد. پیش از هر کار دیگر،{' '}
        {ordersLink ?? 'فهرست سفارش‌ها'} را ببینید.
        {state.correlationId ? ` کد پیگیری: ${state.correlationId}` : ''}
      </Alert>
      {state.retryRefused ? (
        <Alert tone="warning">
          ارسال دوباره رد شد و نتیجهٔ درخواست نخست همچنان معلوم نیست؛ ممکن است سفارش ثبت شده باشد.
          فهرست سفارش‌ها را ببینید.
        </Alert>
      ) : null}
      {state.retryUnknown ? (
        <Alert tone="warning">
          ارسال دوباره نیز نتیجهٔ روشنی نداشت و وضعیت درخواست نخست همچنان معلوم نیست؛ ممکن است سفارش
          ثبت شده باشد. فهرست سفارش‌ها را ببینید.
        </Alert>
      ) : null}
      {state.sessionEnded ? (
        <Alert tone="danger">
          نشست شما پایان یافته است. دوباره وارد شوید و پیش از ثبت سفارش تازه، فهرست سفارش‌ها را
          ببینید؛ ممکن است سفارش ثبت شده باشد.
        </Alert>
      ) : null}
      {state.values.offerStamp === '' ? (
        <Alert tone="warning">
          اطلاعات پیشنهاد اولیه برای ارسال دوباره کافی نیست. پیش از ثبت سفارش تازه، فهرست سفارش‌ها
          را ببینید.
        </Alert>
      ) : state.viewOnly ? (
        <Alert tone="warning">
          این سفارش در نشست پیشین فرستاده شده بود و از این نشست نمی‌توان آن را دوباره فرستاد. پیش از
          ثبت سفارش تازه، فهرست سفارش‌ها را ببینید.
        </Alert>
      ) : null}
      <p className="text-sm text-content-muted">
        {offer ? `${offer.supplierOrganizationId} — ` : ''}
        تعداد {toPersianDigits(state.values.quantity)}
      </p>
      {canRetry ? (
        <p className="text-sm text-content-muted">
          درخواست با همان نسخهٔ پیشنهاد و تعداد اولیه فرستاده می‌شود. اگر سفارش ثبت شود، ممکن است
          مبلغ آن از کیف پول شبیه‌سازی‌شدهٔ سازمان نگه داشته شود. سامانه به بانک واقعی وصل نیست.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {canRetry ? (
          <Button type="submit" disabled={pending}>
            {pending ? 'در حال ارسال…' : 'ارسال دوبارهٔ همین درخواست'}
          </Button>
        ) : null}
        {/* A full navigation: the page mints a fresh submission id. Forgets the unresolved order first. */}
        {canStartNew ? (
          <a
            href={newOrderHref}
            {...setAsideOnOpen(onStartNew)}
            className="underline self-center text-sm"
          >
            شروع سفارش تازه
          </a>
        ) : null}
      </div>
      <p className="text-sm text-content-muted">
        {canRetry
          ? '«ارسال دوباره» همان درخواست را با همان شناسهٔ ارسال می‌فرستد و ممکن است سفارش پیشین را برگرداند، اما این تضمین نیست؛ فهرست سفارش‌ها مرجع است. '
          : 'فهرست سفارش‌ها مرجع است. '}
        {canStartNew
          ? '«شروع سفارش تازه» درخواست جدیدی است و ممکن است به ثبت سفارش تکراری بینجامد.'
          : null}
      </p>
    </form>
  );
}
