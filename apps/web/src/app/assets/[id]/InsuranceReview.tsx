'use client';

import {
  Fragment,
  startTransition,
  useActionState,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type ReactElement,
  type Ref,
} from 'react';
import { z } from 'zod';
import { amountMinorSchema, MAX_AMOUNT_MINOR } from '@rasta/contracts/dist/common/money';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { NEW_SALE_STATUS_FIELD, RENEWAL_STATUS_FIELD } from './insurance-form-fields';
import { formatJalaliDateTime, formatMoney, toLatinDigits, toPersianDigits } from '@/lib/format';
import { policyCoverageLabel } from '@/lib/labels';
import { CONTEXT_PARAM, contextHref } from '@/lib/page-context';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { InsuranceReviewForm } from '@/server/asset-records';
import {
  Alert,
  Button,
  Field,
  Identifier,
  IsolatedText,
  TableScroll,
  controlClassName,
} from '@/ui';
import {
  MatchedPolicyBatch,
  MatchedPolicyVerification,
  RenewalPolicyVerification,
  useVerificationDossier,
  VerificationProvider,
  type ReceiptRefresh,
  type ReceiptScope,
} from './InsuranceVerification';
import {
  refreshInsuranceComparison,
  submitInsuranceReview,
  submitNewSaleRecovery,
  submitNewSaleChoice,
  submitReceiptPolicies,
  submitRenewalRecovery,
  submitReviewedNewSaleRecovery,
  submitReviewedRenewalRecovery,
  type ComparisonState,
  type InsuranceRecoveryState,
  type InsuranceReviewState,
  type ReceiptPoliciesState,
} from './insurance-actions';

type Labels = Record<keyof InsuranceReviewForm['tokens'], string>;
type Preview = NonNullable<InsuranceReviewForm['preview']>;
type RenewalSource = Pick<Preview['current'], 'validTo' | 'premiumMinor'>;
type CoverageWindow = Pick<Preview['current'], 'coverage' | 'validFrom' | 'validTo'>;
type Quote = Pick<Preview, 'window' | 'offers' | 'saleCapabilities'>;
const SAMPLES = ['sampleA', 'sampleB'] as const;
const MINUTE_MS = 60_000;
const PREMIUM_NOTE =
  'این مقایسه فقط دربارهٔ مبلغ حق بیمه است و یکسان بودن پوشش‌ها را نشان نمی‌دهد.';

function priceDifference(original: string, fresh: string): string {
  const delta = BigInt(fresh) - BigInt(original);
  if (delta === 0n) return 'بدون تغییر';
  return `${formatMoney(delta < 0n ? -delta : delta)} ${delta < 0n ? 'کاهش' : 'افزایش'}`;
}

function RepricedOffer({
  change: { sample, original, fresh },
  samples,
  receiptSample,
}: {
  change: NonNullable<Extract<InsuranceReviewState, { kind: 'CHANGED' }>['repricing']>;
  samples: Labels;
  receiptSample?: keyof Labels;
}): ReactElement {
  const caption = receiptSample
    ? receiptSample === sample
      ? `مقایسهٔ رسید شبیه‌سازی با پیشنهاد تازهٔ ${samples[sample]} در همان دورهٔ پوشش`
      : `مقایسهٔ رسید شبیه‌سازی ${samples[receiptSample]} با پیشنهاد جایگزین ${samples[sample]} در همان دورهٔ پوشش`
    : `تغییر مبالغ پیشنهادی ${samples[sample]} در همان دورهٔ پوشش`;
  const headings = receiptSample
    ? ['مورد', 'مبلغ روی رسید', 'پیشنهاد تازه', 'تفاوت']
    : ['مورد', 'مبلغ قبلی', 'مبلغ تازه', 'تفاوت'];
  return (
    <OfferAmountTable
      caption={caption}
      headings={headings}
      first={original}
      second={fresh}
      difference={priceDifference}
    />
  );
}

type OfferAmounts = { premiumMinor: string; deductibleMinor: string };

function OfferAmountTable({
  caption,
  headings,
  first,
  second,
  difference,
}: {
  caption: string;
  headings: string[];
  first: OfferAmounts;
  second: OfferAmounts;
  difference: (first: string, second: string) => string;
}): ReactElement {
  const rows = [
    ['حق بیمه', first.premiumMinor, second.premiumMinor],
    ['فرانشیز', first.deductibleMinor, second.deductibleMinor],
  ] as const;
  return (
    <TableScroll label={caption}>
      <table className="w-full text-start text-sm">
        <caption className="pb-2 text-start">{caption}</caption>
        <thead>
          <tr>
            {headings.map((heading) => (
              <th key={heading} scope="col" className="p-2 text-start">
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, before, after]) => (
            <tr key={label} className="border-t border-border">
              <th scope="row" className="p-2 text-start font-medium">
                {label}
              </th>
              <td className="p-2">{formatMoney(before)}</td>
              <td className="p-2">{formatMoney(after)}</td>
              <td className="p-2">{difference(before, after)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

function premiumChange(recorded: string | null, proposed: string): string {
  if (recorded === null) {
    return 'حق بیمهٔ فعلی ثبت نشده و محاسبهٔ تفاوت ممکن نیست.';
  }
  const delta = BigInt(proposed) - BigInt(recorded);
  if (delta === 0n) return 'حق بیمهٔ پیشنهادی با حق بیمهٔ فعلی برابر است.';
  const amount = formatMoney(delta < 0n ? -delta : delta);
  return `حق بیمهٔ پیشنهادی ${amount} ${delta < 0n ? 'کمتر' : 'بیشتر'} از حق بیمهٔ فعلی است.`;
}

function RenewalComparison({
  preview: { current, window, offers },
  sample,
  label,
}: {
  preview: Preview;
  sample: keyof Labels;
  label: string;
}): ReactElement | null {
  const offer = offers[sample];
  if (offer.status !== 'AVAILABLE') return null;
  const gap = Date.parse(window.validFrom) - Date.parse(current.validTo);
  const rows = [
    ['نوع پوشش', policyCoverageLabel(current.coverage), policyCoverageLabel(window.coverage)],
    ['شروع', formatJalaliDateTime(current.validFrom), formatJalaliDateTime(window.validFrom)],
    ['پایان', formatJalaliDateTime(current.validTo), formatJalaliDateTime(window.validTo)],
    [
      'حق بیمه',
      current.premiumMinor === null ? 'ثبت نشده' : formatMoney(current.premiumMinor),
      formatMoney(offer.premiumMinor),
    ],
    ['فرانشیز', 'در دسترس نیست', formatMoney(offer.deductibleMinor)],
    [
      'سرمایهٔ بیمه',
      current.insuredValueMinor === null ? 'ثبت نشده' : formatMoney(current.insuredValueMinor),
      'در پیشنهاد نیامده',
    ],
  ] as const;
  return (
    <>
      <TableScroll label="شرایط تمدید">
        <table className="w-full text-start text-sm">
          <caption className="pb-2 text-start">مقایسهٔ پیش از بررسی به وقت تهران</caption>
          <thead>
            <tr>
              <th scope="col" className="p-2 text-start">
                شرایط
              </th>
              <th scope="col" className="p-2 text-start">
                بیمه‌نامهٔ فعلی
              </th>
              <th scope="col" className="p-2 text-start">
                {label}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([term, recorded, proposed]) => (
              <tr key={term} className="border-t border-border">
                <th scope="row" className="p-2 text-start font-medium">
                  {term}
                </th>
                <td className="p-2">
                  <Identifier>{recorded}</Identifier>
                </td>
                <td className="p-2">
                  <Identifier>{proposed}</Identifier>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
      <div className="text-sm">
        <p role="status" aria-label="تفاوت حق بیمهٔ تمدید" className="font-medium">
          {premiumChange(current.premiumMinor, offer.premiumMinor)}
        </p>
        <p className="text-content-muted">{PREMIUM_NOTE}</p>
      </div>
      {gap > 0 ? (
        <Alert tone="warning">
          بین پایان بیمه‌نامهٔ فعلی و شروع پیشنهاد نمونه وقفهٔ پوشش وجود دارد.
          {gap % MINUTE_MS === 0 &&
            ` مدت وقفه ${toPersianDigits(String(gap / MINUTE_MS))} دقیقه است.`}
        </Alert>
      ) : (
        <p className="text-sm">شروع پیشنهاد نمونه با پایان بیمه‌نامهٔ فعلی هم‌زمان است.</p>
      )}
    </>
  );
}

type PreviousTerms = Pick<
  Extract<InsuranceReviewState, { kind: 'REVIEWED' }>,
  'sample' | 'window' | 'offer'
>;
type OfferPair = Record<keyof Labels, OfferAmounts>;
// Only display data survives a failed read. A snapshot can never authorize a review.
type ComparisonSnapshot = PreviousTerms & { history?: OfferPair | { updated: OfferAmounts } };
type AlternativeRequest = { sample: keyof Labels; current: Preview['current'] | undefined };
// Pre-review reads and a changed receipt both lack a reviewed selection,
// but only the receipt needs its own recovery controls when the read fails.
type RefreshRequest =
  | { origin: 'SALE'; originalWindow: Quote['window']; saleDraft?: string; previous?: never }
  | { origin: 'RENEWAL' | 'PARTIAL' | 'RECEIPT'; previous?: never }
  | {
      origin: 'REVIEW';
      previous: ComparisonSnapshot;
      savedChoice?: SavedChoice;
      requestedAlternative?: AlternativeRequest;
    };
type RefreshedComparison = RefreshRequest & {
  result: ComparisonState;
  afterRefusal?: 'REVIEW' | 'CONFIRM' | 'STATUS';
};
type RefreshOffers = (
  request: RefreshRequest,
  replacement?: Extract<ComparisonState, { kind: 'COMPARISON' }>,
  stage?: RefreshedComparison['afterRefusal'],
) => Promise<void>;
type SavedChoice = {
  references: string[];
  label: string;
  renewal?: Preview['current'];
  second?: { label: string; previous: PreviousTerms };
};
type SaleContext = {
  recoveryKey: string;
  quote: Quote | undefined;
  comparisonHref: string | undefined;
};

// History and the purchase form mount separately. Only the matching live form can
// accept terms directly. Reopening offers requires a new status read for each receipt.
type SaleReviewTarget = {
  recoveryKey: string;
  quote: Quote;
  assetId: string;
  csrfToken: string;
  refreshOffers: (request: RefreshRequest) => Promise<void>;
};
const saleReviews = new Set<SaleReviewTarget>();
const saleReviewListeners = new Set<() => void>();

function subscribeToSaleReviews(notify: () => void): () => void {
  saleReviewListeners.add(notify);
  return () => saleReviewListeners.delete(notify);
}

function findSaleReview(scope: ReceiptScope, context: SaleContext): SaleReviewTarget | undefined {
  if (scope.renewalPolicyId !== null || !context.quote) return;
  const matches = [...saleReviews].filter(
    (target) =>
      target.recoveryKey === context.recoveryKey &&
      target.assetId === scope.assetId &&
      target.csrfToken === scope.csrfToken,
  );
  const [target] = matches;
  if (!target || matches.length !== 1) return;
  // Match the two page contexts, never the historical price against today's offer.
  const { window, offers } = context.quote;
  const sameQuote = SAMPLES.every((sample) => {
    const offer = offers[sample];
    return offer.status === 'AVAILABLE'
      ? matchesQuote(target.quote, { sample, window, offer })
      : target.quote.offers[sample].status === 'UNAVAILABLE';
  });
  return sameQuote ? target : undefined;
}

function displayedTerms({ sample, window, offer }: PreviousTerms): PreviousTerms {
  return { sample, window, offer };
}

// Re-read only the signed baseline. Never replay the previous confirmation.
type SaleReview = {
  baseline: string;
  selection: string | undefined;
  draft: string | undefined;
  restarted: boolean;
};

type LocalState =
  | (InsuranceReviewState & {
      recoveryReference?: string;
      saleReview?: SaleReview;
      statusRetry?: boolean;
      reopened?: true;
      restarted?: true;
      restartFailed?: true;
      previousTerms?: PreviousTerms;
      failedSample?: keyof Labels;
    })
  | {
      kind: 'SALE_STORAGE_FAILED';
      saleReview: SaleReview;
      previousTerms: PreviousTerms;
      referenceLength: number;
      unverifiedWrite?: string;
      reviewFailed?: boolean;
    }
  | { kind: 'REVIEW_RETRY'; sample: keyof Labels }
  | { kind: 'STATUS_UNAVAILABLE'; confirmation: string }
  | { kind: 'STATUS_REFUSED'; confirmation: string; reason: RefusalReason }
  | { kind: 'SAVED_RECEIPT' | 'RECEIPT_RETRY'; reference: string; statusRetry?: boolean }
  | { kind: 'RENEWAL_CHANGED'; reference: string }
  | { kind: 'RENEWAL_WINDOW_MISMATCH' }
  | { kind: 'STORAGE_FAILED' | 'RECOVERY_FAILED' | 'RECEIPT_UNAVAILABLE' };

type RefusalReason = Extract<InsuranceReviewState, { kind: 'REFUSED' }>['reason'];
const STATUS_TERMS_CHANGED_MESSAGE =
  'شرایط پیشنهاد تغییر کرده است. نتیجهٔ شبیه‌سازی قبلی هنوز مشخص نیست. بعداً وضعیت همان درخواست را دوباره بررسی کنید.';
const STATUS_GUIDANCE: Record<RefusalReason, string> = {
  CSRF: 'فرم معتبر نیست. صفحه را تازه کنید.',
  NO_SESSION: 'نشست شما پایان یافته است. دوباره وارد شوید.',
  SESSION_UNAVAILABLE: 'نشست شما فعلاً در دسترس نیست. چند لحظه صبر کنید.',
  NO_ORGANIZATION: 'با عضویت در همان سازمان دوباره وارد شوید.',
};

function reviewMessage(state: LocalState): string | null {
  switch (state.kind) {
    case 'RENEWAL_WINDOW_MISMATCH':
      return 'برای مقایسه، نوع و دورهٔ پوشش باید با رسید بازیابی‌شده یکسان باشد.';
    case 'STORAGE_FAILED':
      return 'ذخیرهٔ شناسهٔ پیگیری در این زبانه ممکن نیست. دسترسی مرورگر به حافظهٔ نشست را بررسی و صفحه را تازه کنید. سپس پیشنهاد را دوباره بررسی کنید.';
    case 'SALE_STORAGE_FAILED':
      return state.reviewFailed
        ? 'پاسخ بررسی پیشنهاد دریافت نشد. درخواستی برای شبیه‌سازی ارسال نشد. پیشنهاد را دوباره بررسی کنید.'
        : 'ذخیرهٔ شناسهٔ پیگیری در این زبانه ممکن نیست. درخواستی برای شبیه‌سازی ارسال نشد. پس از فعال کردن حافظهٔ نشست، پیشنهاد را دوباره بررسی و تأیید کنید.';
    case 'RECOVERY_FAILED':
      return 'شناسهٔ پیگیری معتبر نیست یا مهلت پیگیری پایان یافته است. نتیجهٔ شبیه‌سازی قبلی مشخص نیست.';
    case 'STATUS_UNAVAILABLE':
      return 'بررسی وضعیت فعلاً در دسترس نیست. نتیجهٔ شبیه‌سازی مشخص نیست. با همان حساب و در همان سازمان وضعیت همین درخواست را دوباره بررسی کنید.';
    case 'STATUS_REFUSED':
      return `نتیجهٔ شبیه‌سازی مشخص نیست. ${STATUS_GUIDANCE[state.reason]} سپس وضعیت همین درخواست را بررسی کنید.`;
    case 'UNCONFIRMED':
    case 'IN_PROGRESS':
      return 'نتیجهٔ شبیه‌سازی مشخص نیست. برای پیگیری همین درخواست صفحه را تازه کنید.';
    case 'STATUS_TERMS_CHANGED':
      return STATUS_TERMS_CHANGED_MESSAGE;
    case 'UNVERIFIED':
      return 'پاسخ شبیه‌ساز تأیید نشد. هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد.';
    case 'RETRY':
      return state.retryConfirmation
        ? 'بررسی دوبارهٔ پیشنهاد ممکن نشد. برای تأیید همین درخواست دوباره تلاش کنید.'
        : 'نتیجهٔ شبیه‌سازی مشخص نیست. وضعیت همین درخواست را بررسی کنید.';
    case 'REFUSED':
      return state.reason === 'CSRF'
        ? 'فرم معتبر نیست. صفحه را تازه کنید.'
        : SESSION_REFUSAL_MESSAGES[state.reason];
    case 'CHANGED':
      if (state.restartFailed)
        return 'پاسخ بررسی مبالغ تازه دریافت نشد. برای دیدن شرایط، پیشنهاد را دوباره بررسی کنید.';
      if (state.restartToken && state.repricing)
        return 'مبالغ پیشنهاد نمونه تغییر کرده است. در این مرحله درخواستی برای شبیه‌سازی ارسال نشد. تأیید شبیه‌سازی به بررسی دوبارهٔ شرایط تازه نیاز دارد.';
      if (state.repricing)
        return 'مبالغ پیشنهاد نمونه تغییر کرده است. در این مرحله درخواستی برای شبیه‌سازی ارسال نشد. برای بررسی دوباره، پیشنهاد را از مقایسهٔ تازه انتخاب کنید.';
      return 'اطلاعات بیمه‌نامه یا شرایط پیشنهاد تغییر کرده است. پس از مقایسهٔ دوباره، پیشنهاد را از نو انتخاب کنید.';
    case 'UNAVAILABLE':
      return state.comparisonHref || state.previousTerms || state.failedSample
        ? 'بررسی این پیشنهاد در دسترس نیست. پس از مقایسهٔ دوباره، از میان پیشنهادهای موجود انتخاب کنید.'
        : 'بررسی این پیشنهاد در دسترس نیست. صفحه را تازه کنید و دوباره تلاش کنید.';
    default:
      return null;
  }
}

type ActivePolicy = {
  coverage: string;
  start: number;
  end: number;
  insurerName: string;
  policyNumber: string;
  // Sale history and reviewed renewals have separate scopes.
  href: string | undefined;
  renewalReviewHref?: string | undefined;
};

type RenewalLinks = {
  renewalHref?: string | undefined;
  renewalComparisonHref?: string | undefined;
};

type ReviewProps = RenewalLinks & {
  canRecoverWithoutQuotes?: boolean;
  canRefreshSale?: boolean;
  renewalWindow?: Quote['window'] | undefined;
  comparisonRetryHref?: string | undefined;
  refresh?: ReceiptRefresh | undefined;
  review: InsuranceReviewForm;
  source?: RenewalSource | undefined;
  newSale: Quote | undefined;
  reopenedSale?:
    | {
        context: string;
        expiredPolicyId?: string | undefined;
        quote: Extract<ComparisonState, { kind: 'COMPARISON' }>['quote'];
      }
    | undefined;
  overlapCandidates?: readonly ActivePolicy[] | undefined;
  samples: Labels;
  requireSelection: boolean;
};

const CEILINGS = [
  ['premium', 'سقف حق بیمه (ریال)'],
  ['deductible', 'سقف فرانشیز (ریال)'],
] as const;
type Limits = Record<(typeof CEILINGS)[number][0], string> & { fromPolicy?: boolean };
const EMPTY_LIMITS: Limits = { premium: '', deductible: '' };
const MAX_CEILING_LENGTH = formatMoney(MAX_AMOUNT_MINOR, undefined, { withLabel: false }).length;
type ParsedLimits = {
  premium: bigint | null | undefined;
  deductible: bigint | null | undefined;
  active: boolean;
};
type Comparison = ParsedLimits & {
  matches: (keyof Labels)[];
  excesses: { id: keyof Labels; offer: OfferAmounts; premium: bigint; deductible: bigint }[];
};

// Blank is unbounded. Invalid input must never silently relax a ceiling.
function ceiling(raw: string): bigint | undefined | null {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_CEILING_LENGTH) return null;
  const text = toLatinDigits(trimmed);
  const digits = /^\d{1,3}(?:[٬,]\d{3})+$/.test(text) ? text.replace(/[٬,]/g, '') : text;
  const parsed = amountMinorSchema.safeParse(digits);
  return parsed.success ? BigInt(parsed.data) : null;
}

function ceilingExcess(amount: string, limit: bigint | undefined): bigint {
  if (limit === undefined) return 0n;
  const difference = BigInt(amount) - limit;
  return difference > 0n ? difference : 0n;
}

function parseLimits(limits: Limits): ParsedLimits {
  const premium = ceiling(limits.premium);
  const deductible = ceiling(limits.deductible);
  const active = premium !== undefined || deductible !== undefined;
  return { premium, deductible, active };
}

function compareOffers(offers: Preview['offers'] | undefined, limits: Limits): Comparison {
  const { premium, deductible, active } = parseLimits(limits);
  const matches: Comparison['matches'] = [];
  const excesses: Comparison['excesses'] = [];
  if (premium !== null && deductible !== null) {
    for (const id of SAMPLES) {
      const offer = offers?.[id];
      if (offer?.status !== 'AVAILABLE') continue;
      const premiumExcess = ceilingExcess(offer.premiumMinor, premium);
      const deductibleExcess = ceilingExcess(offer.deductibleMinor, deductible);
      if (premiumExcess === 0n && deductibleExcess === 0n) matches.push(id);
      else excesses.push({ id, offer, premium: premiumExcess, deductible: deductibleExcess });
    }
  }
  return { premium, deductible, active, matches, excesses };
}

const EXCESS_CAPTION = 'مبلغ مازاد بر سقف‌ها برای هر پیشنهاد';

type CeilingControls = {
  limits: Limits;
  recordedPremium?: string | null;
  onChange: (limits: Limits) => void;
  disabled?: boolean;
};

function CeilingFields({
  limits,
  comparison,
  recordedPremium = null,
  onChange,
  disabled,
  legend,
  children,
}: CeilingControls & {
  comparison: ParsedLimits;
  legend: string;
  children: ReactElement;
}): ReactElement {
  return (
    <fieldset dir="rtl" disabled={disabled} className="flex min-w-0 flex-col gap-2 text-sm">
      <legend className="mb-1 font-medium">{legend}</legend>
      <p className="text-content-muted">
        مبلغ برابر با سقف هم پذیرفته می‌شود. برای برداشتن هر محدودیت، کادر آن را خالی بگذارید.
      </p>
      {recordedPremium !== null && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            tone="secondary"
            onClick={() => onChange({ ...limits, premium: recordedPremium, fromPolicy: true })}
          >
            استفاده از حق بیمهٔ فعلی به‌عنوان سقف
          </Button>
          <Button
            type="button"
            tone="secondary"
            disabled={!limits.premium}
            onClick={() => onChange({ ...limits, premium: '', fromPolicy: false })}
          >
            پاک کردن سقف حق بیمه
          </Button>
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        {CEILINGS.map(([key, label]) => (
          <Field
            key={key}
            label={label}
            error={
              comparison[key] === null
                ? `عدد صحیح بین ۰ و ${formatMoney(MAX_AMOUNT_MINOR)} وارد کنید.`
                : undefined
            }
          >
            {(control) => (
              <input
                {...control}
                className={controlClassName}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                dir="ltr"
                value={limits[key]}
                onChange={(event) =>
                  onChange({
                    ...limits,
                    [key]: event.target.value,
                    fromPolicy: key === 'deductible' && limits.fromPolicy === true,
                  })
                }
              />
            )}
          </Field>
        ))}
      </div>
      <div aria-live="polite" aria-atomic="true">
        {children}
      </div>
    </fieldset>
  );
}

function ReceiptCeilings({
  offer,
  renewal,
  recordedPremium = null,
  ...controls
}: CeilingControls & { offer: OfferAmounts; renewal: boolean }): ReactElement {
  const comparison = parseLimits(controls.limits);
  const label = renewal ? 'رسید تمدید' : 'رسید خرید بیمهٔ جدید';
  return (
    <CeilingFields
      {...controls}
      recordedPremium={renewal ? recordedPremium : null}
      comparison={comparison}
      legend={`مقایسهٔ ${label} با سقف‌ها`}
    >
      <ReceiptExcesses label={label} offer={offer} comparison={comparison} />
    </CeilingFields>
  );
}

function ReceiptExcesses({
  label,
  offer,
  comparison,
}: {
  label: string;
  offer: OfferAmounts;
  comparison: ParsedLimits;
}): ReactElement | null {
  const { active, premium, deductible } = comparison;
  if (!active || premium === null || deductible === null) return null;
  const premiumExcess = ceilingExcess(offer.premiumMinor, premium);
  const deductibleExcess = ceilingExcess(offer.deductibleMinor, deductible);
  return (
    <div className="flex flex-col gap-1 break-words">
      <p className="font-medium">
        {premiumExcess === 0n && deductibleExcess === 0n
          ? `مبالغ ${label} در محدودهٔ سقف‌های واردشده است.`
          : `مبالغ ${label} از یک یا هر دو سقف واردشده بیشتر است.`}
      </p>
      <p>مازاد حق بیمهٔ رسید {premium === undefined ? 'بدون سقف' : formatMoney(premiumExcess)}</p>
      <p>
        مازاد فرانشیز رسید {deductible === undefined ? 'بدون سقف' : formatMoney(deductibleExcess)}
      </p>
    </div>
  );
}

type CeilingAdjustment = { adjusted: Limits; sample: keyof Labels };

function OfferCeilings({
  comparison,
  samples,
  adjustment,
  ...controls
}: CeilingControls & {
  comparison: Comparison;
  samples: Labels;
  adjustment?:
    { eligible: readonly (keyof Labels)[]; apply: (change: CeilingAdjustment) => void } | undefined;
}): ReactElement {
  const { active, matches, premium, deductible, excesses } = comparison;
  const adjustable =
    adjustment && !matches.some((id) => adjustment.eligible.includes(id))
      ? excesses.filter(({ id }) => adjustment.eligible.includes(id))
      : [];
  return (
    <CeilingFields
      {...controls}
      comparison={comparison}
      legend="سقف‌های اختیاری برای مقایسهٔ پیشنهادها"
    >
      <>
        {active &&
          premium !== null &&
          deductible !== null &&
          (matches.length > 0 || excesses.length > 0) &&
          (matches.length
            ? `پیشنهادهای مطابق با سقف‌ها متعلق به ${matches.map((id) => samples[id]).join(' و ')} است.`
            : 'هیچ‌یک از پیشنهادهای موجود با سقف‌های واردشده مطابقت ندارد.')}
        {!matches.length && excesses.length > 0 && (
          <TableScroll label={EXCESS_CAPTION}>
            <table className="w-full text-start text-sm">
              <caption className="pt-2 text-start font-medium">{EXCESS_CAPTION}</caption>
              <thead>
                <tr>
                  <th scope="col" className="p-2 text-start">
                    بیمه‌گر
                  </th>
                  <th scope="col" className="p-2 text-start">
                    مازاد حق بیمه
                  </th>
                  <th scope="col" className="p-2 text-start">
                    مازاد فرانشیز
                  </th>
                </tr>
              </thead>
              <tbody>
                {excesses.map((row) => (
                  <tr key={row.id} className="border-t border-border">
                    <th scope="row" className="p-2 text-start font-medium">
                      {samples[row.id]}
                    </th>
                    <td className="p-2">
                      {premium === undefined ? 'بدون سقف' : formatMoney(row.premium)}
                    </td>
                    <td className="p-2">
                      {deductible === undefined ? 'بدون سقف' : formatMoney(row.deductible)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )}
        {adjustment && adjustable.length > 0 && (
          <div className="mt-3 flex flex-col gap-2">
            <p>
              فقط سقف‌های کمتر از مبلغ پیشنهاد افزایش می‌یابند. انتخاب و بررسی پیشنهاد جداگانه است.
            </p>
            {adjustable.map(({ id, offer, premium: raisePremium, deductible: raiseDeductible }) => (
              <Button
                key={id}
                type="button"
                tone="secondary"
                className="flex-col break-words"
                onClick={() =>
                  adjustment.apply({
                    sample: id,
                    adjusted: {
                      premium: raisePremium > 0n ? offer.premiumMinor : controls.limits.premium,
                      fromPolicy: raisePremium === 0n && controls.limits.fromPolicy === true,
                      deductible:
                        raiseDeductible > 0n ? offer.deductibleMinor : controls.limits.deductible,
                    },
                  })
                }
              >
                تنظیم سقف‌ها برای پیشنهاد {samples[id]}
                {raisePremium > 0n && <span>سقف حق بیمه {formatMoney(offer.premiumMinor)}</span>}
                {raiseDeductible > 0n && (
                  <span>سقف فرانشیز {formatMoney(offer.deductibleMinor)}</span>
                )}
              </Button>
            ))}
          </div>
        )}
      </>
    </CeilingFields>
  );
}

export function ReadOnlyOfferCeilings({
  offers,
  samples,
}: {
  offers: Preview['offers'];
  samples: Labels;
}): ReactElement | null {
  const [limits, setLimits] = useState(EMPTY_LIMITS);
  if (!SAMPLES.some((id) => offers[id].status === 'AVAILABLE')) return null;
  return (
    <OfferCeilings
      limits={limits}
      comparison={compareOffers(offers, limits)}
      samples={samples}
      onChange={setLimits}
    />
  );
}

type Selection = {
  picked: keyof Labels | undefined;
  revision: number;
  // Only an untouched renewal may use the initial default offer.
  limits: Limits | undefined;
  focus: keyof Labels | 'first' | undefined;
  returnedFromReceipt: boolean;
};
type SelectionChange = Selection['picked'] | Limits | CeilingAdjustment | 'LEAVE_RECEIPT';

const subscribe = (): (() => void) => () => {};

// Only bound new-sale offers have selection hints. An outage must never
// implicitly choose the other provider, even on a return to the same tab.
function unavailableSaleSibling(
  review: InsuranceReviewForm,
  sale: Quote | undefined,
): keyof Labels | undefined {
  if (review.renewalPolicyId !== null || !review.selections) return;
  return SAMPLES.find((id) => sale?.offers[id].status === 'UNAVAILABLE');
}

export function InsuranceReview(props: ReviewProps): ReactElement {
  // Don't offer a fresh submission before the tab's pending status is known.
  const hydrated = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  if (props.review.recoveryKey && !hydrated) return <p dir="rtl">در حال بررسی درخواست قبلی…</p>;
  const { recoveryKey, assetId, renewalPolicyId } = props.review;
  const scope = JSON.stringify([
    recoveryKey,
    assetId,
    renewalPolicyId,
    props.review.csrfToken,
    props.canRecoverWithoutQuotes,
    props.reopenedSale?.context,
    // A comparison-only sibling can disappear without changing any review token.
    unavailableSaleSibling(props.review, props.newSale),
  ]);
  return <ScopedReview key={scope} {...props} />;
}

function ScopedReview(props: ReviewProps): ReactElement {
  const [choice] = useState(() => readSaleChoice(props));
  return choice ? <ReopenSale {...props} choice={choice} /> : <OfferSession {...props} />;
}

function readFreshOffers(
  { assetId, renewalPolicyId, csrfToken }: ReceiptScope,
  recoveryKey: string,
  saleDraft?: string,
): Promise<ComparisonState> {
  const form = new FormData();
  form.set(CSRF_FIELD, csrfToken);
  return saleDraft
    ? refreshInsuranceComparison(assetId, renewalPolicyId, recoveryKey, form, saleDraft)
    : refreshInsuranceComparison(assetId, renewalPolicyId, recoveryKey, form);
}

function OfferSession({
  initial,
  ...props
}: ReviewProps & { initial?: RefreshedComparison }): ReactElement {
  const [read, setRead] = useState<RefreshRequest | RefreshedComparison | undefined>(initial);
  const refreshed = read && 'result' in read ? read : undefined;
  const loading = refreshed ? undefined : read;
  const savedChoice = read?.origin === 'REVIEW' ? read.savedChoice : undefined;
  const historyCurrent = useSyncExternalStore(
    savedChoice ? subscribeToReceipts : subscribe,
    () =>
      !savedChoice ||
      (!!props.review.recoveryKey &&
        matchesReceiptList(recoverySlot(props.review.recoveryKey), savedChoice.references)),
    () => true,
  );
  // Retire the historical amounts if the tab's receipts change, including while
  // waiting for offers. Keep an independent review/confirmation in flight mounted.
  if (!historyCurrent) {
    setRead({ origin: 'PARTIAL', result: refreshed?.result ?? { kind: 'UNAVAILABLE' } });
  }
  // Remount the action even when discarding a default offer with no explicit selection.
  const [selection, select] = useReducer(
    (current: Selection, change: SelectionChange): Selection => {
      if (typeof change === 'object' && !('adjusted' in change))
        return { ...current, limits: change, picked: undefined, focus: undefined };
      // An adjustment removes its own button. Focus the fresh choices without picking one.
      const adjusting = typeof change === 'object';
      const picked = adjusting || change === 'LEAVE_RECEIPT' ? undefined : change;
      return {
        ...current,
        limits: adjusting ? change.adjusted : current.limits,
        picked,
        returnedFromReceipt: change === 'LEAVE_RECEIPT' || current.returnedFromReceipt,
        revision: current.revision + 1,
        focus: adjusting ? change.sample : (picked ?? 'first'),
      };
    },
    {
      picked: undefined,
      revision: 0,
      limits: undefined,
      focus: undefined,
      returnedFromReceipt: false,
    },
  );
  // Keep the original, signed comparison as the anchor even after a failed read.
  const { preview } = props.review;
  const fresh = refreshed?.result.kind === 'COMPARISON' ? refreshed.result : undefined;
  const renewalWindow =
    props.renewalWindow &&
    preview &&
    matchesRenewalComparison(props, props.renewalComparisonHref) &&
    sameCoverageWindow(props.renewalWindow, preview.window) &&
    (!fresh || matchesRenewalTerms(preview, fresh))
      ? props.renewalWindow
      : undefined;
  // A receipt can outlive its policy's eligibility, even while a refresh is in flight.
  if (
    savedChoice?.renewal &&
    (!renewalWindow ||
      !sameRenewalSource(savedChoice.renewal, preview?.current) ||
      !read?.previous ||
      !sameCoverageWindow(read.previous.window, renewalWindow))
  ) {
    setRead({ origin: 'PARTIAL', result: { kind: 'UNAVAILABLE' } });
  }
  // Losing access to policy history cancels this read without discarding a
  // recovered receipt or a review that is already in progress.
  if (
    (loading?.origin === 'SALE' && !props.canRefreshSale) ||
    (loading?.origin === 'RENEWAL' && !renewalWindow)
  ) {
    setRead({ ...loading, result: { kind: 'UNAVAILABLE' } });
    select(EMPTY_LIMITS);
  }
  const refreshOffers: RefreshOffers = async (request, replacement, stage = 'CONFIRM') => {
    const { renewalPolicyId, recoveryKey } = props.review;
    if (!isReference(recoveryKey) || loading || (request.origin === 'RENEWAL' && !renewalWindow))
      return;
    const slot = recoverySlot(recoveryKey);
    const saved = request.origin === 'REVIEW' ? request.savedChoice : undefined;
    if (saved && !checkComparisonHistory(slot, saved.references)) {
      if (saved.renewal) select(undefined);
      return;
    }
    // Remount for a status check if a request appeared since the review opened.
    select(undefined);
    const existing = restore(slot);
    if (existing.kind !== 'IDLE' && existing.kind !== 'SAVED_RECEIPT') return;
    const retryDraft =
      request.origin === 'SALE' && request.saleDraft?.startsWith(`${SALE_COMPARISON}:`)
        ? request.saleDraft
        : undefined;
    if (retryDraft) {
      if (readSelection(slot) !== retryDraft) return;
    } else rememberSelection(slot, props.review, undefined);
    // The server already read the replacement under the active session.
    // Discard the whole previous form, even when just one offer remains.
    if (replacement && request.origin === 'REVIEW') {
      const { previous } = request;
      const updated = comparableOffer(replacement.quote, previous);
      const scoped =
        renewalPolicyId === null
          ? !replacement.current
          : preview &&
            matchesRenewalTerms(preview, replacement) &&
            updated &&
            !sameAmounts(updated, previous.offer) &&
            replacement.quote.saleCapabilities?.[previous.sample] !== 'COMPARISON_ONLY' &&
            replacement.tokens[previous.sample];
      setRead(
        scoped
          ? { ...request, result: replacement, afterRefusal: stage }
          : { ...request, result: { kind: 'UNAVAILABLE' } },
      );
      return;
    }
    setRead(request);
    let result: ComparisonState;
    let interrupted = false;
    try {
      result = await readFreshOffers(
        props.review,
        recoveryKey,
        request.origin === 'SALE' ? request.saleDraft : undefined,
      );
    } catch {
      // A transport interruption cannot invalidate the sealed comparison.
      interrupted = true;
      result = { kind: 'UNAVAILABLE' };
    }
    if (retryDraft && readSelection(slot) !== retryDraft) result = { kind: 'UNAVAILABLE' };
    if (request.origin === 'SALE' && request.saleDraft && result.kind === 'COMPARISON') {
      const previous = result.previousSale;
      const updated = previous && comparableOffer(result.quote, previous);
      if (
        renewalPolicyId === null &&
        !result.current &&
        offerPair(result.quote) &&
        previous &&
        updated &&
        result.tokens[previous.sample] &&
        (retryDraft || !sameAmounts(previous.offer, updated))
      ) {
        const next: RefreshedComparison = { origin: 'REVIEW', previous, result };
        setRead((current) => (current === request ? next : current));
        return;
      }
      // During a continuing outage only the newly signed individual offer
      // may be reviewed. Never treat a partial read as a restored comparison.
      if (
        !retryDraft ||
        !result.retrySaleComparison ||
        previous ||
        result.current ||
        offerPair(result.quote)
      )
        result = { kind: 'UNAVAILABLE' };
    }
    if (
      !interrupted &&
      retryDraft &&
      result.kind !== 'COMPARISON' &&
      readSelection(slot) === retryDraft
    )
      rememberSelection(slot, props.review, undefined);
    if (saved && !checkComparisonHistory(slot, saved.references)) result = { kind: 'UNAVAILABLE' };
    // Discard the whole response, including all tokens, when the policy or period changes.
    const receiptSample = saved?.renewal ? request.previous?.sample : undefined;
    const expected =
      request.origin === 'RENEWAL' || saved?.renewal
        ? preview
        : request.origin === 'REVIEW' && request.requestedAlternative
          ? { current: request.requestedAlternative.current, window: request.previous.window }
          : undefined;
    if (
      renewalPolicyId !== null &&
      expected &&
      result.kind === 'COMPARISON' &&
      (!matchesRenewalTerms(expected, result) ||
        (receiptSample &&
          result.quote.offers[receiptSample].status === 'AVAILABLE' &&
          result.quote.saleCapabilities?.[receiptSample] !== 'COMPARISON_ONLY' &&
          !result.tokens[receiptSample]))
    )
      result = { kind: 'UNAVAILABLE' };
    const next =
      request.origin === 'REVIEW' && result.kind === 'COMPARISON'
        ? { ...request, previous: displayedTerms(request.previous) }
        : request;
    setRead((current) => (current === request ? { ...next, result } : current));
  };

  if (savedChoice && refreshed?.result.kind === 'REFUSED') {
    return (
      <div dir="rtl" role="status">
        <FreshOfferDetails result={refreshed.result} samples={props.samples} />
      </div>
    );
  }
  if (loading)
    return (
      <div dir="rtl" className="flex flex-col gap-3">
        <p role="status">در حال دریافت پیشنهادهای تازه…</p>
        {loading.previous && (
          <PreviousComparison
            previous={loading.previous}
            receiptLabel={savedChoice?.label}
            second={savedChoice?.second}
            samples={props.samples}
          />
        )}
      </div>
    );
  const source = refreshed ? fresh?.current : props.source;
  // Invalidate a copied ceiling without remounting a pending review or a recovered receipt.
  const { limits } = selection;
  const recordedPremium =
    (refreshed ? fresh?.current : (props.source ?? props.review.preview?.current))?.premiumMinor ??
    null;
  if (limits?.fromPolicy && (!refreshed || fresh) && limits.premium !== recordedPremium) {
    select({ premium: '', deductible: limits.deductible });
  }
  // Replace the entire set, including unavailable offers. Never reuse an old
  // selection token or fall back to the page's original preview after a failure.
  const review: InsuranceReviewForm = refreshed
    ? {
        assetId: props.review.assetId,
        renewalPolicyId: props.review.renewalPolicyId,
        csrfToken: props.review.csrfToken,
        ...(props.review.recoveryKey && { recoveryKey: props.review.recoveryKey }),
        tokens: fresh?.tokens ?? {},
        ...(fresh?.selections && { selections: fresh.selections }),
        ...(fresh?.renewalSelections && { renewalSelections: fresh.renewalSelections }),
        ...(fresh?.saleDrafts && { saleDrafts: fresh.saleDrafts }),
        ...(fresh?.current && { preview: { ...fresh.quote, current: fresh.current } }),
      }
    : props.review;
  return (
    <OfferReview
      key={selection.revision}
      saleQuote={
        props.review.renewalPolicyId === null &&
        SAMPLES.some(
          (id) => props.newSale?.offers[id].status === 'AVAILABLE' && props.review.tokens[id],
        )
          ? props.newSale
          : undefined
      }
      recordedPremium={recordedPremium}
      {...props}
      renewalWindow={renewalWindow}
      review={review}
      source={source}
      newSale={refreshed ? (fresh?.current ? undefined : fresh?.quote) : props.newSale}
      requireSelection={!!refreshed || props.requireSelection}
      refreshed={refreshed}
      refreshOffers={refreshOffers}
      {...selection}
      select={select}
    />
  );
}

function recoverySlot(key: string): string {
  return `rasta:insurance:${key}`;
}

function receiptSlot(slot: string): string {
  return `${slot}:receipt`;
}

// Only a new sale may pair its hint with a sealed, read-only price reference.
// A pending attempt always wins. Never persist a review or confirmation token here.
const SELECTION_HINT = /^[\w-]{43}$/;
const SALE_DRAFT = /^[\w-]+\.\.[\w-]+\.[\w-]+\.[\w-]+$/;
// A read-only retry replaces the equality hint so a restored price cannot
// silently reactivate the old choice, even on a subsequent page load.
const SALE_COMPARISON = 'compare';

function selectionSlot(slot: string): string {
  return `${slot}:selection`;
}

function selectionHints(review: InsuranceReviewForm): InsuranceReviewForm['selections'] {
  return review.renewalPolicyId === null ? review.selections : review.renewalSelections;
}

function rememberSelection(
  slot: string | undefined,
  review: InsuranceReviewForm,
  hint: string | undefined,
  draft?: string,
): void {
  if (!slot) return;
  const key = selectionSlot(slot);
  try {
    const sealed = review.renewalPolicyId === null && isReference(draft) && SALE_DRAFT.test(draft);
    if (hint === SALE_COMPARISON && sealed) {
      const value = `${hint}:${draft}`;
      if (value.length <= REFERENCE_LIMIT) sessionStorage.setItem(key, value);
      else sessionStorage.removeItem(key);
    } else if (hint && SELECTION_HINT.test(hint)) {
      const value = sealed ? `${hint}:${draft}` : hint;
      sessionStorage.setItem(key, value.length <= REFERENCE_LIMIT ? value : hint);
    } else sessionStorage.removeItem(key);
  } catch {
    // Saving a choice is optional. Persisting a status reference before dispatch is mandatory.
  }
}

function readSelection(slot: string | undefined): string | undefined {
  if (!slot) return;
  try {
    const raw = sessionStorage.getItem(selectionSlot(slot));
    if (raw === null) return;
    if (raw.length > REFERENCE_LIMIT) return '';
    const [hint, draft, ...extra] = raw.split(':');
    if (!hint || extra.length) return '';
    if (draft === undefined) return SELECTION_HINT.test(hint) ? raw : '';
    return (hint === SALE_COMPARISON || SELECTION_HINT.test(hint)) &&
      isReference(draft) &&
      SALE_DRAFT.test(draft)
      ? raw
      : '';
  } catch {
    // Storage access for the pending request has its own fail-closed check.
  }
  return undefined;
}

const RECEIPT_LIMIT = 10;
// Matches the opaque status token limit in server/asset-records.
const REFERENCE_LIMIT = 2048;
// Status checks also accept signed confirmations (server/signed-payload). Never
// retain a dispatch credential as a manually recovered tracking reference.
const SIGNED_PAYLOAD_PATTERN = /^[\w-]+\.[\w-]{43}$/;
// Two quotes and a separator per entry, plus the opening bracket.
const MAX_HISTORY_LENGTH = RECEIPT_LIMIT * (REFERENCE_LIMIT + 3) + 1;

function isReference(value: unknown): value is string {
  return typeof value === 'string' && value.length <= REFERENCE_LIMIT && /^[\w.-]+$/.test(value);
}

function storedReceiptValues(raw: string): unknown[] | null {
  if (!raw) return [];
  if (raw.length > MAX_HISTORY_LENGTH) return null;
  // Earlier tabs stored a single opaque reference without JSON encoding.
  if (isReference(raw)) return [raw];
  try {
    const values: unknown = JSON.parse(raw);
    return Array.isArray(values) ? values : null;
  } catch {
    return null;
  }
}

function receiptReferences(raw: string | null): string[] {
  const values = storedReceiptValues(raw ?? '') ?? [];
  return [...new Set(values.filter(isReference))].slice(0, RECEIPT_LIMIT);
}

function updateReceipts(slot: string, reference: string, operation: 'SAVE' | 'REMOVE'): void {
  const key = receiptSlot(slot);
  const current = receiptReferences(sessionStorage.getItem(key));
  const others = current.filter((value) => value !== reference);
  if (operation === 'SAVE') others.unshift(reference);
  else if (others.length === current.length) return;
  if (others.length) sessionStorage.setItem(key, JSON.stringify(others.slice(0, RECEIPT_LIMIT)));
  else sessionStorage.removeItem(key);
}

function restore(slot: string | undefined): LocalState {
  try {
    const reference = slot && sessionStorage.getItem(slot);
    if (reference) return { kind: 'RETRY', confirmation: reference };
    const saved = slot && receiptReferences(sessionStorage.getItem(receiptSlot(slot)))[0];
    return saved ? { kind: 'SAVED_RECEIPT', reference: saved } : { kind: 'IDLE' };
  } catch {
    return { kind: 'STORAGE_FAILED' };
  }
}

function canStoreSaleReference(slot: string, length: number): boolean {
  // Probe the space needed without creating a pending request or exposing terms.
  // The actual reference must still round-trip at confirmation.
  const key = `${slot}:probe`;
  const probe = '0'.repeat(length);
  try {
    sessionStorage.setItem(key, probe);
    try {
      return sessionStorage.getItem(key) === probe;
    } finally {
      sessionStorage.removeItem(key);
    }
  } catch {
    return false;
  }
}

function subscribeToPageShow(refresh: () => void): () => void {
  window.addEventListener('pageshow', refresh);
  return () => window.removeEventListener('pageshow', refresh);
}

// A storage event does not fire in the writing tab. Keep history and comparison
// in sync without including references or terms in the notification.
const RECEIPT_CHANGE = 'rasta:insurance:receipt-change';

function subscribeToReceipts(refresh: () => void): () => void {
  const unsubscribe = subscribeToPageShow(refresh);
  window.addEventListener(RECEIPT_CHANGE, refresh);
  return () => {
    unsubscribe();
    window.removeEventListener(RECEIPT_CHANGE, refresh);
  };
}

function receiptSnapshot(slot: string | undefined, pendingReference = ''): string | null {
  try {
    // Only the read-only history for this exact unresolved request can opt in.
    return slot && (sessionStorage.getItem(slot) ?? '') === pendingReference
      ? (sessionStorage.getItem(receiptSlot(slot)) ?? '')
      : null;
  } catch {
    return null;
  }
}

function matchesReceiptList(slot: string, references: string[], pendingReference = ''): boolean {
  const raw = receiptSnapshot(slot, pendingReference);
  if (raw === null) return false;
  const saved = receiptReferences(raw).filter((ref) => ref !== pendingReference);
  return sameReceiptList(saved, references);
}

function sameReceiptList(saved: string[], references: string[]): boolean {
  return (
    saved.length === references.length && saved.every((ref, index) => references[index] === ref)
  );
}

function checkComparisonHistory(slot: string, references: string[]): boolean {
  if (matchesReceiptList(slot, references)) return true;
  // Same-tab storage changes may not notify the separate history and review panels.
  window.dispatchEvent(new Event(RECEIPT_CHANGE));
  return false;
}

function storeRecoveredReceipt(
  slot: string,
  references: string[],
  reference: string,
  replace?: string,
): boolean {
  // Check the complete list, including entries hidden by the reader. A full
  // history may lose only the specific reference the user just confirmed.
  const raw = receiptSnapshot(slot);
  const stored = raw === null ? null : storedReceiptValues(raw);
  if (
    !stored ||
    stored.length !== references.length ||
    stored.some((value, index) => value !== references[index]) ||
    (replace === undefined
      ? stored.length >= RECEIPT_LIMIT
      : stored.length !== RECEIPT_LIMIT || !references.includes(replace)) ||
    !isReference(reference) ||
    references.includes(reference)
  )
    return false;
  const updated = JSON.stringify([reference, ...references.filter((ref) => ref !== replace)]);
  try {
    sessionStorage.setItem(receiptSlot(slot), updated);
    return receiptSnapshot(slot) === updated;
  } catch {
    return false;
  }
}

function pendingSnapshot(slot: string | undefined): string | null {
  if (!slot) return null;
  const state = restore(slot);
  return state.kind === 'RETRY' && isReference(state.confirmation) ? state.confirmation : null;
}

function changedPending(slot: string, reference: string): LocalState | undefined {
  const current = restore(slot);
  return current.kind === 'RETRY' && current.confirmation === reference ? undefined : current;
}

function finishPending(slot: string, reference: string, save: boolean): boolean {
  // A late reply cannot replace a newer request or receipt.
  if (sessionStorage.getItem(slot) !== reference) return false;
  if (save && isReference(reference)) updateReceipts(slot, reference, 'SAVE');
  sessionStorage.removeItem(slot);
  window.dispatchEvent(new Event(RECEIPT_CHANGE));
  return true;
}

function useSavedReferences(slot: string | undefined): string[] | null {
  // Subscribe to a stable primitive, then decode outside getSnapshot.
  const raw = useSyncExternalStore(
    slot ? subscribeToReceipts : subscribe,
    () => receiptSnapshot(slot),
    () => null,
  );
  return raw === null ? null : receiptReferences(raw);
}

export function RenewalLink({
  href,
  policyNumber,
  recoveryKey,
}: {
  href: string;
  policyNumber: string;
  recoveryKey: string | undefined;
}): ReactElement {
  // Storage can change the label only. The pinned review restores and verifies the reference.
  const pending = useSyncExternalStore(
    recoveryKey ? subscribeToPageShow : subscribe,
    () => !!recoveryKey && restore(recoverySlot(recoveryKey)).kind === 'RETRY',
    () => false,
  );
  const label = pending ? 'پیگیری وضعیت شبیه‌سازی تمدید' : 'بررسی پیشنهادهای تمدید آزمایشی';
  return (
    <a
      className="self-start text-sm font-medium underline underline-offset-4"
      aria-label={`${label} برای بیمه‌نامهٔ ${policyNumber}`}
      href={href}
    >
      {label}
    </a>
  );
}

function useReceiptScopeActive(): () => boolean {
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  return () => active.current;
}

async function readReceiptStatus(
  review: ReceiptScope,
  reference: string,
): Promise<InsuranceReviewState | undefined> {
  const form = new FormData();
  form.set(CSRF_FIELD, review.csrfToken);
  form.set(
    review.renewalPolicyId === null ? NEW_SALE_STATUS_FIELD : RENEWAL_STATUS_FIELD,
    reference,
  );
  try {
    return await submitInsuranceReview(
      review.assetId,
      review.renewalPolicyId,
      { kind: 'IDLE' },
      form,
    );
  } catch {
    return undefined;
  }
}

function canRetryReceipt(result: InsuranceReviewState, reference: string): boolean {
  return result.kind === 'RETRY' && !result.retryConfirmation && result.confirmation === reference;
}

function isTransientStatus(result: InsuranceReviewState): boolean {
  return result.kind === 'RETRY' || result.kind === 'UNCONFIRMED' || result.kind === 'IN_PROGRESS';
}

async function reopenReceipt(
  review: ReceiptScope,
  slot: string,
  reference: string,
  isActive: () => boolean,
  source: 'SAVED' | 'PENDING' = 'SAVED',
  onStatus?: (result: InsuranceReviewState | undefined) => void,
): Promise<LocalState> {
  const retry = { kind: 'RECEIPT_RETRY', reference } as const;
  if (!isActive()) return retry;
  // Storage is untrusted. Only the scoped status action can supply receipt terms.
  if (source === 'PENDING') {
    if (pendingSnapshot(slot) !== reference) return retry;
  } else if (!receiptReferences(receiptSnapshot(slot)).includes(reference))
    return { kind: 'RECEIPT_UNAVAILABLE' };
  const result = await readReceiptStatus(review, reference);
  // Ignore responses for a discarded scope before changing its saved references.
  if (!isActive()) return retry;
  onStatus?.(result);
  if (!result) return { ...retry, statusRetry: source === 'PENDING' };
  if (result.kind === 'REFUSED') return result;
  if (source === 'PENDING') {
    // A failed lookup says nothing about whether the original request completed.
    if (result.kind !== 'SIMULATED') return { ...retry, statusRetry: isTransientStatus(result) };
    try {
      if (!finishPending(slot, reference, true)) return retry;
    } catch {
      return { kind: 'STORAGE_FAILED' };
    }
  } else if (
    review.renewalPolicyId !== null &&
    result.kind === 'STATUS_TERMS_CHANGED' &&
    result.confirmation === reference
  ) {
    return { kind: 'RENEWAL_CHANGED', reference };
  }
  if (result.kind === 'SIMULATED')
    return { ...result, reopened: true, recoveryReference: reference };
  if (result.kind !== 'UNAVAILABLE' && result.kind !== 'CHANGED')
    return { ...retry, statusRetry: canRetryReceipt(result, reference) };
  try {
    updateReceipts(slot, reference, 'REMOVE');
    window.dispatchEvent(new Event(RECEIPT_CHANGE));
  } catch {
    // A surviving reference still requires server verification.
  }
  return { kind: 'RECEIPT_UNAVAILABLE' };
}

const RECEIPT_RETRY_MESSAGE = 'تأیید رسید فعلاً ممکن نیست. کمی بعد دوباره بررسی کنید.';
const RENEWAL_CHANGED_MESSAGE = 'اطلاعات بیمه‌نامهٔ فعلی یا شرایط تمدید تغییر کرده است.';
const RECEIPT_UNAVAILABLE_MESSAGE = 'رسید در دسترس نیست یا مهلت نمایش آن پایان یافته است.';

function RenewalReceiptComparison({
  source,
  receipt,
}: {
  source: RenewalSource;
  receipt: Extract<InsuranceReviewState, { kind: 'SIMULATED' }>;
}): ReactElement {
  const label = 'مقایسهٔ رسید شبیه‌سازی با بیمه‌نامهٔ فعلی';
  const gap = Date.parse(receipt.window.validFrom) - Date.parse(source.validTo);
  const minutes = Math.abs(gap) / MINUTE_MS;
  const duration = Number.isInteger(minutes) ? `${toPersianDigits(String(minutes))} دقیقه` : null;
  return (
    <div
      role="group"
      aria-label={label}
      className="flex flex-col gap-2 border-t border-border pt-2"
    >
      <h5 className="font-medium">{label}</h5>
      {source.premiumMinor !== null && <p>حق بیمهٔ فعلی {formatMoney(source.premiumMinor)}</p>}
      <p>{premiumChange(source.premiumMinor, receipt.offer.premiumMinor)}</p>
      {source.premiumMinor !== null && <p className="text-content-muted">{PREMIUM_NOTE}</p>}
      <p>
        پایان بیمه‌نامهٔ فعلی <Identifier>{formatJalaliDateTime(source.validTo)}</Identifier> به وقت
        تهران
      </p>
      {gap === 0 ? (
        <p>شروع پیشنهادی روی رسید با پایان بیمه‌نامهٔ فعلی هم‌زمان است.</p>
      ) : (
        <Alert tone="warning">
          {gap > 0
            ? 'بین پایان بیمه‌نامهٔ فعلی و شروع پیشنهادی روی رسید وقفه وجود دارد.'
            : 'دورهٔ پیشنهادی روی رسید با بیمه‌نامهٔ فعلی هم‌پوشانی دارد.'}
          {duration && ` اختلاف دو زمان ${duration} است.`}
          {minutes < 1 && ' اختلاف دو زمان کمتر از یک دقیقه است.'}
        </Alert>
      )}
    </div>
  );
}

function CoveragePeriod({
  period,
}: {
  period: Pick<Quote['window'], 'validFrom' | 'validTo'>;
}): ReactElement {
  return (
    <>
      از <Identifier>{formatJalaliDateTime(period.validFrom)}</Identifier> تا{' '}
      <Identifier>{formatJalaliDateTime(period.validTo)}</Identifier> به وقت تهران
    </>
  );
}

function RenewalReviewCoverage({
  currentEnd,
  period,
}: {
  currentEnd: string | undefined;
  period: Quote['window'];
}): ReactElement {
  const end = Date.parse(currentEnd ?? '');
  const start = Date.parse(period.validFrom);
  const hasPeriod = start < Date.parse(period.validTo);
  const gap = hasPeriod ? start - end : NaN;

  return (
    <div role="group" aria-label="مقایسهٔ زمان پوشش تمدید" className="flex flex-col gap-2">
      <p>
        پایان بیمه‌نامهٔ فعلی{' '}
        {currentEnd && Number.isFinite(end) ? (
          <>
            <Identifier>{formatJalaliDateTime(currentEnd)}</Identifier> به وقت تهران
          </>
        ) : (
          'در دسترس نیست.'
        )}
      </p>
      <p>
        دورهٔ پیشنهاد انتخاب‌شده {hasPeriod ? <CoveragePeriod period={period} /> : 'در دسترس نیست.'}
      </p>
      {Number.isNaN(gap) ? (
        <p>مقایسهٔ زمان پوشش در دسترس نیست.</p>
      ) : gap === 0 ? (
        <p>شروع پیشنهاد با پایان بیمه‌نامهٔ فعلی هم‌زمان است.</p>
      ) : (
        <Alert tone="warning">
          {gap > 0
            ? 'بین پایان بیمه‌نامهٔ فعلی و شروع پیشنهاد وقفه وجود دارد.'
            : 'دورهٔ پیشنهاد با بیمه‌نامهٔ فعلی هم‌پوشانی دارد.'}
        </Alert>
      )}
    </div>
  );
}

function coverageDateChange(
  first: CoverageWindow,
  second: CoverageWindow,
): 'start' | 'end' | 'both' | null {
  // Both windows are validated UTC midnights. Equivalent wire formats may differ.
  const start = Date.parse(first.validFrom) !== Date.parse(second.validFrom);
  const end = Date.parse(first.validTo) !== Date.parse(second.validTo);
  if (start && end) return 'both';
  if (start) return 'start';
  return end ? 'end' : null;
}

function sameCoverageWindow(first: CoverageWindow, second: CoverageWindow): boolean {
  return first.coverage === second.coverage && coverageDateChange(first, second) === null;
}

function sameRenewalSource(
  first: Preview['current'] | undefined,
  second: Preview['current'] | undefined,
): boolean {
  return (
    !!first &&
    !!second &&
    sameCoverageWindow(first, second) &&
    first.premiumMinor === second.premiumMinor &&
    first.insuredValueMinor === second.insuredValueMinor
  );
}

function matchesRenewalTerms(
  expected: { current: Preview['current'] | undefined; window: CoverageWindow },
  result: Extract<ComparisonState, { kind: 'COMPARISON' }>,
): boolean {
  return (
    sameRenewalSource(expected.current, result.current) &&
    !result.quote.coverageOverlap &&
    sameCoverageWindow(expected.window, result.quote.window)
  );
}

const DATE_CHANGE_LABEL = {
  start: 'تاریخ شروع پوشش تغییر کرده است.',
  end: 'تاریخ پایان پوشش تغییر کرده است.',
  both: 'تاریخ شروع و پایان پوشش تغییر کرده است.',
};

function sameAmounts(first: OfferAmounts, second: OfferAmounts): boolean {
  return (
    first.premiumMinor === second.premiumMinor && first.deductibleMinor === second.deductibleMinor
  );
}

function comparableOffer(quote: Quote, terms: PreviousTerms): OfferAmounts | undefined {
  const selected = quote.offers[terms.sample];
  if (selected.status !== 'AVAILABLE' || !sameCoverageWindow(quote.window, terms.window)) return;
  return selected;
}

function matchesQuote(quote: Quote, terms: PreviousTerms): boolean {
  const selected = comparableOffer(quote, terms);
  return !!selected && sameAmounts(selected, terms.offer);
}

function offerPair(quote: Quote, reviewed?: PreviousTerms): OfferPair | undefined {
  const { sampleA, sampleB } = quote.offers;
  if (sampleA.status !== 'AVAILABLE' || sampleB.status !== 'AVAILABLE') return;
  if (reviewed && !matchesQuote(quote, reviewed)) return;
  return { sampleA, sampleB };
}

function CoverageChange({
  previous,
  fresh,
}: {
  previous: Quote['window'];
  fresh: Quote['window'];
}): ReactElement | null {
  const shifted = coverageDateChange(previous, fresh);
  const changedCoverage = previous.coverage !== fresh.coverage;
  if (!shifted && !changedCoverage) return null;
  return (
    <Alert tone="info">
      {changedCoverage && 'نوع پوشش تغییر کرده است. '}
      {shifted && DATE_CHANGE_LABEL[shifted]} مبالغ این دو پوشش را نمی‌توان مستقیم مقایسه کرد.
    </Alert>
  );
}

function FreshOfferDetails({
  result,
  samples,
  previousWindow,
}: {
  result: ComparisonState;
  samples: Labels;
  previousWindow?: Quote['window'];
}): ReactElement {
  if (result.kind === 'REFUSED') return <Alert tone="info">{STATUS_GUIDANCE[result.reason]}</Alert>;
  if (result.kind === 'UNAVAILABLE')
    return <Alert tone="info">دریافت پیشنهادهای تازه ممکن نشد. دوباره تلاش کنید.</Alert>;
  const { quote } = result;
  return (
    <>
      <p>
        پوشش تازهٔ پیشنهادی {policyCoverageLabel(quote.window.coverage)}{' '}
        <CoveragePeriod period={quote.window} />
      </p>
      {previousWindow && <CoverageChange previous={previousWindow} fresh={quote.window} />}
      {quote.coverageOverlap && (
        <Alert tone="info">
          دورهٔ تازه با بیمه‌نامهٔ فعال هم‌پوشانی دارد. پیش از انتخاب، دوره‌ها را بررسی کنید.
        </Alert>
      )}
      {SAMPLES.map((id) => {
        const offer = quote.offers[id];
        if (offer.status !== 'AVAILABLE')
          return (
            <p key={id}>پیشنهاد تازهٔ {samples[id]} در دسترس نیست. می‌توانید دوباره تلاش کنید.</p>
          );
        if (quote.saleCapabilities?.[id] !== 'COMPARISON_ONLY') return null;
        return (
          <p key={id}>
            پیشنهاد تازهٔ {samples[id]} فقط برای مقایسه است. حق بیمه{' '}
            {formatMoney(offer.premiumMinor)}، فرانشیز {formatMoney(offer.deductibleMinor)}
          </p>
        );
      })}
      <p>
        ملاک بررسی، پیشنهادهای تازهٔ همین بخش است. با دریافت پیشنهادها، مبلغی پرداخت نمی‌شود و پوششی
        ایجاد نمی‌شود. شبیه‌سازی پس از بررسی به تأیید جداگانهٔ شما نیاز دارد.
      </p>
    </>
  );
}

function ComparisonRefresh({
  result,
  previousWindow,
  samples,
  onRetry,
  compareDraft,
}: {
  result: ComparisonState | undefined;
  previousWindow: Quote['window'] | undefined;
  samples: Labels;
  onRetry: (() => void) | undefined;
  compareDraft?: boolean;
}): ReactElement {
  const canRetry =
    !result ||
    result.kind === 'UNAVAILABLE' ||
    (result.kind === 'COMPARISON' &&
      (!!previousWindow || SAMPLES.some((id) => result.quote.offers[id].status === 'UNAVAILABLE')));
  return (
    <div dir="rtl" aria-live="polite" className="flex flex-col gap-2 text-sm text-content">
      {result && (
        <>
          <p>پیشنهادهای بالای صفحه مربوط به مقایسهٔ قبلی‌اند و دیگر قابل انتخاب نیستند.</p>
          {!onRetry && result.kind === 'UNAVAILABLE' ? (
            <Alert tone="info">
              با دسترسی فعلی به سوابق بیمه، دریافت پیشنهادهای تازه ممکن نیست.
            </Alert>
          ) : (
            <FreshOfferDetails result={result} samples={samples} previousWindow={previousWindow} />
          )}
        </>
      )}
      {canRetry && onRetry && (
        <>
          <p>
            {compareDraft
              ? 'انتخاب قبلی فقط برای مقایسه نگه داشته شده است. پس از دریافت هر دو پیشنهاد، دوباره انتخاب و بررسی کنید.'
              : previousWindow
                ? 'سقف‌های واردشده حفظ می‌شوند. برای ادامه باید یک پیشنهاد تازه انتخاب کنید و شرایط آن را بررسی کنید.'
                : 'با دریافت دوباره، سقف‌های واردشده حفظ می‌شوند و باید پیشنهاد را دوباره انتخاب کنید.'}
          </p>
          <Button type="button" tone="secondary" onClick={onRetry}>
            {compareDraft
              ? 'مقایسهٔ انتخاب قبلی با پیشنهادهای تازه'
              : previousWindow
                ? 'دریافت پیشنهادهای تازه برای مقایسه'
                : 'دریافت دوبارهٔ پیشنهادهای بیمه'}
          </Button>
        </>
      )}
    </div>
  );
}

function focusReceiptComparison(section: HTMLElement | null): void {
  section?.focus();
}

function PreviousBaseline({
  previous,
  receiptLabel,
  samples,
  fresh,
  selectable,
}: {
  previous: ComparisonSnapshot;
  receiptLabel: string | undefined;
  samples: Labels;
  fresh: Extract<ComparisonState, { kind: 'COMPARISON' }>['quote'] | undefined;
  selectable: boolean;
}): ReactElement {
  const counterpart = fresh?.offers[previous.sample];
  const label = samples[previous.sample];
  const { history } = previous;
  const updated = history && 'updated' in history ? history.updated : undefined;
  const compared = updated ?? (fresh && !fresh.coverageOverlap && comparableOffer(fresh, previous));
  return (
    <>
      <h4 className="font-medium">
        {receiptLabel ?? 'انتخاب قبلی شما'} از {label}، فقط برای مقایسه
      </h4>
      {receiptLabel && fresh && compared && !sameAmounts(compared, previous.offer) && (
        <Alert tone="warning">
          مبالغ پیشنهاد تازه با رسید تفاوت دارند. پیش از تأیید شبیه‌سازی، حق بیمه و فرانشیز تازه را
          بررسی کنید.
        </Alert>
      )}
      <p>
        {policyCoverageLabel(previous.window.coverage)} <CoveragePeriod period={previous.window} />
      </p>
      {history && 'sampleA' in history ? (
        <OfferPairTable pair={history} samples={samples} historical />
      ) : compared ? (
        <OfferAmountTable
          caption={
            updated
              ? `تغییر مبالغ در مقایسهٔ قبلی ${label}`
              : `مقایسهٔ انتخاب قبلی با پیشنهاد تازهٔ ${label} در همان دورهٔ پوشش`
          }
          headings={[
            'مورد',
            'انتخاب قبلی',
            updated ? 'آخرین مبلغ مشاهده‌شده' : 'پیشنهاد تازه',
            'تفاوت',
          ]}
          first={previous.offer}
          second={compared}
          difference={priceDifference}
        />
      ) : (
        <p>
          حق بیمهٔ قبلی {formatMoney(previous.offer.premiumMinor)}، فرانشیز قبلی{' '}
          {formatMoney(previous.offer.deductibleMinor)}
        </p>
      )}
      {fresh && <CoverageChange previous={previous.window} fresh={fresh.window} />}
      {counterpart?.status === 'AVAILABLE' && !selectable && (
        <p>پیشنهاد تازهٔ {label} در حال حاضر قابل انتخاب نیست.</p>
      )}
      {selectable && counterpart?.status === 'AVAILABLE' && !compared && (
        <p>
          حق بیمهٔ تازهٔ {label} {formatMoney(counterpart.premiumMinor)}، فرانشیز تازه{' '}
          {formatMoney(counterpart.deductibleMinor)}
        </p>
      )}
    </>
  );
}

function PreviousComparison({
  previous,
  receiptLabel,
  second,
  samples,
  result,
  selected,
  choices = [],
  onSelect,
}: {
  previous: ComparisonSnapshot;
  receiptLabel?: string | undefined;
  second?: SavedChoice['second'];
  samples: Labels;
  result?: ComparisonState;
  selected?: keyof Labels | undefined;
  choices?: Comparison['matches'];
  onSelect?: (id: keyof Labels) => void;
}): ReactElement {
  const fresh = result?.kind === 'COMPARISON' ? result.quote : undefined;
  const baselines = [{ previous, label: receiptLabel }, ...(second ? [second] : [])];
  return (
    <section
      aria-label="مقایسه با انتخاب قبلی"
      tabIndex={receiptLabel ? -1 : undefined}
      ref={receiptLabel && !selected ? focusReceiptComparison : null}
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3 text-sm"
    >
      {(result?.kind === 'REFUSED' || result?.kind === 'UNAVAILABLE') && (
        <Alert tone="warning">
          این مقایسه به‌روز نیست. برای تأیید شبیه‌سازی، پیشنهادهای تازه را دریافت کنید و پیشنهاد
          مورد نظر را دوباره انتخاب و بررسی کنید.
        </Alert>
      )}
      {baselines.map(({ previous: terms, label }) => (
        <div
          key={label ?? terms.sample}
          role={second ? 'group' : undefined}
          aria-label={second ? label : undefined}
          className="flex min-w-0 flex-col gap-2 border-t border-border pt-3 first:border-t-0 first:pt-0"
        >
          <PreviousBaseline
            previous={terms}
            receiptLabel={label}
            samples={samples}
            fresh={fresh}
            selectable={choices.includes(terms.sample)}
          />
        </div>
      ))}
      {result && <FreshOfferDetails result={result} samples={samples} />}
      {fresh &&
        onSelect &&
        choices
          .filter((id) => baselines.some(({ previous: terms }) => terms.sample === id))
          .map((id) =>
            selected === id ? (
              <p key={id} role="status">
                پیشنهاد تازهٔ {samples[id]} انتخاب شده است.
              </p>
            ) : (
              <Button key={id} type="button" tone="secondary" onClick={() => onSelect(id)}>
                انتخاب پیشنهاد تازهٔ {samples[id]} برای بررسی
              </Button>
            ),
          )}
    </section>
  );
}

function currentDifference(first: string, second: string): string {
  const delta = BigInt(first) - BigInt(second);
  if (delta === 0n) return 'برابر';
  return `${formatMoney(delta < 0n ? -delta : delta)} ${delta < 0n ? 'کمتر' : 'بیشتر'}`;
}

function OfferPairTable({
  pair,
  samples,
  historical = false,
}: {
  pair: OfferPair;
  samples: Labels;
  historical?: boolean;
}): ReactElement {
  return (
    <OfferAmountTable
      caption={
        historical
          ? 'حق بیمه و فرانشیز دو پیشنهاد در مقایسهٔ قبلی'
          : 'حق بیمه و فرانشیز دو پیشنهاد در همین دورهٔ پوشش'
      }
      headings={[
        'مورد',
        samples.sampleA,
        samples.sampleB,
        `تفاوت ${samples.sampleA} نسبت به ${samples.sampleB}`,
      ]}
      first={pair.sampleA}
      second={pair.sampleB}
      difference={currentDifference}
    />
  );
}

function CurrentOfferComparison({
  quote,
  samples,
  choices,
  excesses,
  reviewed,
  onSelect,
}: {
  quote: Quote;
  samples: Labels;
  choices: Comparison['matches'];
  excesses: Comparison['excesses'];
  reviewed: Extract<InsuranceReviewState, { kind: 'REVIEWED' }> | undefined;
  onSelect: (id: keyof Labels) => void;
}): ReactElement | null {
  const [open, setOpen] = useState(false);
  // Both samples belong to one quote window. Never mix a new pair with stale reviewed terms.
  const pair = offerPair(quote, reviewed);
  if (!pair) return null;
  const { window } = quote;
  return (
    <details
      className="min-w-0 rounded-lg border border-border p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">مقایسهٔ دو پیشنهاد موجود</summary>
      {open && (
        <div className="mt-3 flex flex-col gap-2">
          <p>
            {policyCoverageLabel(window.coverage)} <CoveragePeriod period={window} />
          </p>
          <OfferPairTable pair={pair} samples={samples} />
          <p className="text-content-muted">
            یکسان بودن دوره به معنی یکسان بودن شرایط پوشش نیست. پس از انتخاب، شرایط پیشنهاد را
            دوباره بررسی کنید. شبیه‌سازی به تأیید جداگانهٔ شما نیاز دارد.
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            {SAMPLES.map((id) => {
              if (choices.includes(id))
                return (
                  <Button key={id} type="button" tone="secondary" onClick={() => onSelect(id)}>
                    انتخاب پیشنهاد {samples[id]} برای بررسی
                  </Button>
                );
              if (quote.saleCapabilities?.[id] === 'COMPARISON_ONLY')
                return <p key={id}>پیشنهاد {samples[id]} فقط برای مقایسه است.</p>;
              const excess = excesses.find((item) => item.id === id);
              if (!excess) return null;
              return (
                <div key={id} className="min-w-0 break-words" role="status">
                  <p className="font-medium">پیشنهاد {samples[id]} قابل انتخاب نیست.</p>
                  {excess.premium > 0n && <p>مازاد بر سقف حق بیمه {formatMoney(excess.premium)}</p>}
                  {excess.deductible > 0n && (
                    <p>مازاد بر سقف فرانشیز {formatMoney(excess.deductible)}</p>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </details>
  );
}

function PolicyOverlaps({
  period,
  policies,
  renewal,
  simulated,
  saleHistoryLinks,
}: {
  period: Quote['window'];
  policies: ReviewProps['overlapCandidates'];
  renewal: boolean;
  simulated: boolean;
  saleHistoryLinks: ReadonlySet<string> | undefined;
}): ReactElement | null {
  const start = Date.parse(period.validFrom);
  const end = Date.parse(period.validTo);
  const matches: { policy: ActivePolicy; from: number; to: number }[] = [];
  let incomplete = !policies || !(start < end);
  for (const policy of policies ?? []) {
    if (policy.coverage !== period.coverage) continue;
    if (
      !Number.isFinite(policy.start) ||
      !Number.isFinite(policy.end) ||
      policy.start >= policy.end
    ) {
      incomplete = true;
      continue;
    }
    const from = Math.max(start, policy.start);
    const to = Math.min(end, policy.end);
    if (from < to) matches.push({ policy, from, to });
  }
  const unavailable =
    !simulated && incomplete ? (
      <p>اطلاعات برای بررسی کامل هم‌پوشانی این پیشنهاد با بیمه‌نامه‌های فعال کافی نیست.</p>
    ) : null;
  if (!matches.length) return unavailable;
  const inspectSeparately = !renewal && (!simulated || saleHistoryLinks !== undefined);
  const label = simulated
    ? 'بیمه‌نامه‌های فعال دارای هم‌پوشانی با دورهٔ رسید شبیه‌سازی'
    : 'بیمه‌نامه‌های فعال دارای هم‌پوشانی با دورهٔ پیشنهاد انتخاب‌شده';
  return (
    <div dir="rtl" className="flex flex-col gap-2">
      {simulated ? (
        <p className="font-medium">{label}</p>
      ) : (
        <Alert tone="warning">
          دورهٔ پیشنهاد انتخاب‌شده با بیمه‌نامه‌های فعال همین پوشش هم‌پوشانی دارد. پیش از تأیید
          شبیه‌سازی، تاریخ‌ها را بررسی کنید.
        </Alert>
      )}
      <p className="text-content-muted">
        این مقایسه فقط بر اساس تاریخ‌های ثبت‌شده در سوابق قابل مشاهدهٔ این دارایی است.
      </p>
      {unavailable}
      <ul aria-label={label} className="flex flex-col gap-2">
        {matches.map(
          (
            {
              policy: {
                href: historyHref,
                renewalReviewHref,
                insurerName,
                policyNumber,
                start,
                end,
              },
              from,
              to,
            },
            index,
          ) => {
            const destination = renewal ? renewalReviewHref : historyHref;
            const href =
              destination && (!inspectSeparately || saleHistoryLinks?.has(destination))
                ? destination
                : undefined;
            const title = (
              <>
                <IsolatedText>{insurerName}</IsolatedText>، شمارهٔ{' '}
                <Identifier>{policyNumber}</Identifier>
              </>
            );
            return (
              <li key={href ?? index} className="break-words">
                {href ? (
                  <a
                    href={href}
                    target={inspectSeparately ? '_blank' : undefined}
                    rel={inspectSeparately ? 'noopener noreferrer' : undefined}
                    className="underline underline-offset-4"
                  >
                    {title}
                    {inspectSeparately && ' (مشاهدهٔ سابقه در برگهٔ جدید)'}
                  </a>
                ) : (
                  title
                )}
                {!simulated && (
                  <>
                    <p>
                      دورهٔ ثبت‌شدهٔ بیمه‌نامه از{' '}
                      <Identifier>{formatJalaliDateTime(start)}</Identifier> تا{' '}
                      <Identifier>{formatJalaliDateTime(end)}</Identifier> به وقت تهران
                    </p>
                    <p>
                      بازهٔ هم‌پوشانی از <Identifier>{formatJalaliDateTime(from)}</Identifier> تا{' '}
                      <Identifier>{formatJalaliDateTime(to)}</Identifier> به وقت تهران
                    </p>
                  </>
                )}
              </li>
            );
          },
        )}
      </ul>
    </div>
  );
}

const recordStatus = {
  ACTIVE: 'فعال',
  EXPIRED: 'منقضی',
  CANCELLED: 'لغوشده',
} as const;

function receiptPolicyKey(review: ReceiptScope, receipt: SavedReceipt): string {
  return JSON.stringify([
    review.assetId,
    review.renewalPolicyId,
    review.csrfToken,
    receipt.sample,
    receipt.policyLookup,
  ]);
}

function ReceiptPolicyLookup({
  review,
  token,
  compared = false,
}: {
  review: ReceiptScope;
  token: string;
  compared?: boolean;
}): ReactElement {
  const PolicyBoundary = compared ? Fragment : VerificationProvider;
  // React can batch overlapping transitions. A slow lookup must not hold up the
  // other receipt or a new comparison after the receipt scope changes.
  const isActive = useReceiptScopeActive();
  const [result, setResult] = useState<ReceiptPoliciesState | { kind: 'PENDING' } | null>(null);
  const pending = result?.kind === 'PENDING';
  async function check(): Promise<void> {
    if (pending || !isActive()) return;
    setResult({ kind: 'PENDING' });
    const form = new FormData();
    form.set(CSRF_FIELD, review.csrfToken);
    let records: ReceiptPoliciesState;
    try {
      records = await submitReceiptPolicies(review.assetId, review.renewalPolicyId, token, form);
    } catch {
      records = { kind: 'UNAVAILABLE' };
    }
    if (isActive()) setResult(records);
  }
  return (
    <div dir="rtl" aria-live="polite" className="flex flex-col items-start gap-2">
      <Button
        type="button"
        tone="secondary"
        disabled={pending}
        aria-busy={pending}
        onClick={() => void check()}
      >
        بررسی سوابق و مدرک صدور
      </Button>
      {pending ? (
        <p>در حال بررسی سوابق بیمهٔ این دارایی…</p>
      ) : result?.kind === 'REFUSED' ? (
        <Alert tone="info">{STATUS_GUIDANCE[result.reason]}</Alert>
      ) : result?.kind === 'UNAVAILABLE' ? (
        <Alert tone="info">
          بررسی سوابق ممکن نشد. دوباره تلاش کنید یا صفحه را تازه کنید و وضعیت همین درخواست را پیگیری
          کنید.
        </Alert>
      ) : result?.kind === 'POLICIES' ? (
        <PolicyBoundary>
          {result.policies.length === 0 ? (
            <p>
              در سوابق قابل بررسی برای مالک فعلی، بیمه‌نامه‌ای با نوع پوشش و تاریخ‌های روی رسید پیدا
              نشد. از این جست‌وجو نمی‌توان نتیجه گرفت که دارایی بیمه ندارد.
            </p>
          ) : (
            <>
              <p>
                این سوابق مالک فعلی بر اساس نوع پوشش و تاریخ شروع و پایان پیدا شده‌اند. مدرک صدور هر
                بیمه‌نامه مستقل است و ارتباط آن با شبیه‌سازی، پرداخت یا اعتبار فعلی پوشش را ثابت
                نمی‌کند.
              </p>
              {result.policies.length > 1 && (
                <p>
                  چند سابقه پیدا شد. برای ادامه، بیمه‌نامهٔ موردنظر را با شمارهٔ آن انتخاب کنید.
                </p>
              )}
              <MatchedPolicyBatch review={review} policies={result.policies} />
              <ul className="flex flex-col gap-3">
                {result.policies.map((policy) => (
                  <li key={policy.href} className="flex flex-col items-start gap-1">
                    <a className="underline underline-offset-4" href={policy.href}>
                      مشاهدهٔ بیمه‌نامهٔ <IsolatedText>{policy.insurerName}</IsolatedText>، شمارهٔ{' '}
                      <Identifier>{policy.policyNumber}</Identifier>
                      {result.canResume &&
                        result.policies.length === 1 &&
                        ' و ادامهٔ بررسی در پرونده'}
                    </a>
                    {policy.period.kind === 'EXACT' ? (
                      <p>زمان شروع و پایان با رسید یکسان است.</p>
                    ) : (
                      <p>
                        روزهای شروع و پایان یکسان‌اند، اما ساعت‌ها با رسید فرق دارند. دورهٔ ثبت‌شده{' '}
                        <CoveragePeriod period={policy.period} />
                      </p>
                    )}
                    <p>وضعیت ثبت‌شده در سامانه «{recordStatus[policy.status]}»</p>
                    <MatchedPolicyVerification
                      review={review}
                      policy={policy}
                      receiptToken={token}
                    />
                  </li>
                ))}
              </ul>
            </>
          )}
          <a className="underline underline-offset-4" href={result.historyHref}>
            مشاهدهٔ همهٔ سوابق بیمهٔ این دارایی
          </a>
        </PolicyBoundary>
      ) : null}
    </div>
  );
}

function OfferTerms({
  state,
  samples,
  review,
  refresh,
  renewalHref,
  source,
  quote,
  eligibleSamples,
  overlapCandidates,
  saleHistoryLinks,
}: {
  state:
    | Extract<InsuranceReviewState, { kind: 'REVIEWED' | 'SIMULATED' }>
    | Extract<InsuranceRecoveryState, { kind: 'PENDING_REVIEW' }>;
  samples: Labels;
  review: ReceiptScope;
  refresh: ReviewProps['refresh'];
  renewalHref: string | undefined;
  source: RenewalSource | undefined;
  quote: Quote | undefined;
  eligibleSamples: readonly (keyof Labels)[];
  overlapCandidates: ReviewProps['overlapCandidates'];
  saleHistoryLinks?: ReadonlySet<string> | undefined;
}): ReactElement {
  const simulated = state.kind === 'SIMULATED';
  const renewal = review.renewalPolicyId !== null;
  const comparable =
    simulated && quote?.window.coverage === state.window.coverage ? quote : undefined;
  const available = eligibleSamples.flatMap((sample) => {
    const fresh = comparable?.offers[sample];
    return fresh?.status === 'AVAILABLE' ? [{ sample, fresh }] : [];
  });
  const shifted =
    comparable && available.length > 0 && coverageDateChange(comparable.window, state.window);
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-4 text-sm">
      <h4 className="font-bold">
        {simulated
          ? 'رسید شبیه‌سازی'
          : state.kind === 'PENDING_REVIEW'
            ? renewal
              ? 'شرایط ثبت‌شدهٔ تمدید بی‌پاسخ'
              : 'شرایط ثبت‌شدهٔ خرید بیمهٔ بی‌پاسخ'
            : 'شرایط آزمایشی'}{' '}
        {samples[state.sample]}
      </h4>
      {simulated && (
        <Alert tone="info">
          هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد.
          {renewal && ' بیمه‌نامهٔ فعلی تمدید نشد.'}
        </Alert>
      )}
      {simulated && <RenewalPolicyVerification review={review} refresh={refresh} />}
      {simulated && renewal && <RenewalRecordLink href={renewalHref} />}
      <p>پوشش پیشنهادی {policyCoverageLabel(state.window.coverage)}</p>
      {shifted ? (
        <div
          role="group"
          aria-label={`دوره‌های پیشنهادی برای مقایسه با رسید ${samples[state.sample]}`}
          className="flex flex-col gap-2"
        >
          <p>
            <span className="font-medium">دورهٔ روی رسید</span>{' '}
            <CoveragePeriod period={state.window} />
          </p>
          <p>
            <span className="font-medium">دورهٔ پیشنهاد تازه</span>{' '}
            <CoveragePeriod period={comparable.window} />
          </p>
          <Alert tone="info">
            {DATE_CHANGE_LABEL[shifted]} دوره‌های پوشش متفاوت‌اند، بنابراین نمی‌توان حق بیمه و
            فرانشیز روی رسید را مستقیماً با مبالغ پیشنهادهای تازه مقایسه کرد.
          </Alert>
        </div>
      ) : state.kind === 'REVIEWED' && renewal ? (
        <RenewalReviewCoverage currentEnd={source?.validTo} period={state.window} />
      ) : !simulated && !(Date.parse(state.window.validFrom) < Date.parse(state.window.validTo)) ? (
        <p>دورهٔ پیشنهاد انتخاب‌شده در دسترس نیست.</p>
      ) : (
        <p>
          <CoveragePeriod period={state.window} />
        </p>
      )}
      <p>حق بیمهٔ نمونه {formatMoney(state.offer.premiumMinor)}</p>
      <p>فرانشیز نمونه {formatMoney(state.offer.deductibleMinor)}</p>
      {state.kind === 'PENDING_REVIEW' && state.coverageOverlap && (
        <Alert tone="warning">
          هنگام ثبت این درخواست، دورهٔ پیشنهادی با بیمه‌نامهٔ فعال هم‌پوشانی داشت.
        </Alert>
      )}
      {simulated && (
        <ReceiptPolicyLookup
          key={receiptPolicyKey(review, state)}
          review={review}
          token={state.policyLookup}
        />
      )}
      {simulated && renewal && source && (
        <RenewalReceiptComparison source={source} receipt={state} />
      )}
      {(!renewal || !simulated) && (
        <PolicyOverlaps
          period={state.window}
          policies={overlapCandidates}
          renewal={renewal}
          simulated={simulated}
          saleHistoryLinks={saleHistoryLinks}
        />
      )}
      {!shifted && available.length > 0 && (
        <>
          <p className="text-content-muted">
            این مقایسه فقط برای بررسی مبالغ است و یکسان بودن شرایط پوشش را نشان نمی‌دهد. برای
            شبیه‌سازی، پیشنهاد دلخواه را انتخاب و شرایط آن را دوباره بررسی کنید.
          </p>
          {available.map(({ sample, fresh }) => (
            <RepricedOffer
              key={sample}
              receiptSample={state.sample}
              samples={samples}
              change={{ sample, original: state.offer, fresh }}
            />
          ))}
        </>
      )}
    </div>
  );
}

type SavedReceipt = Extract<InsuranceReviewState, { kind: 'SIMULATED' }>;
type ReceiptPair = [string, string];
type SavedSelection = [string] | ReceiptPair;
type ReceiptSelection = SavedSelection | 'RETRY_MISSING' | null;
type ReceiptLookup =
  | { kind: 'SINGLE'; reference: string; result: LocalState }
  | { kind: 'PAIR_RETRY'; references: ReceiptPair }
  | { kind: 'PARTIAL'; references: ReceiptPair; verified: string; receipt: SavedReceipt }
  | { kind: 'PAIR'; references: ReceiptPair; receipts: [SavedReceipt, SavedReceipt] };

// Only an explicit retry of this pair may reuse its verified side. Opening a new
// comparison always checks both references, including the previously open receipt.
async function compareReceipts(
  selection: ReceiptPair | 'RETRY_MISSING',
  previous: ReceiptLookup | null,
  read: (reference: string, pair: ReceiptPair) => Promise<LocalState | null>,
): Promise<ReceiptLookup | null> {
  const retained = selection === 'RETRY_MISSING' && previous?.kind === 'PARTIAL' ? previous : null;
  const references = selection === 'RETRY_MISSING' ? retained?.references : selection;
  if (!references || references[0] === references[1]) return null;
  let partial: Extract<ReceiptLookup, { kind: 'PARTIAL' }> | undefined;
  for (const reference of references) {
    const result =
      retained?.verified === reference ? retained.receipt : await read(reference, references);
    if (!result) return null;
    if (result.kind === 'RECEIPT_RETRY') {
      // An unverified response cannot establish which side is safe to retain.
      if (!result.statusRetry) return { kind: 'PAIR_RETRY', references };
      continue;
    }
    if (result.kind !== 'SIMULATED') return { kind: 'SINGLE', reference, result };
    if (partial) return { kind: 'PAIR', references, receipts: [partial.receipt, result] };
    partial = { kind: 'PARTIAL', references, verified: reference, receipt: result };
  }
  return partial ?? { kind: 'PAIR_RETRY', references };
}

function sameReceiptWindow(first: SavedReceipt, second: SavedReceipt): boolean {
  return (
    first.window.coverage === second.window.coverage &&
    coverageDateChange(first.window, second.window) === null
  );
}

function SavedReceiptComparison({
  pair,
  receiptLabel,
  samples,
  review,
}: {
  pair: Extract<ReceiptLookup, { kind: 'PAIR' }>;
  receiptLabel: (reference: string) => string;
  samples: Labels;
  review: ReceiptScope;
}): ReactElement {
  const caption = 'مقایسهٔ دو رسید شبیه‌سازی';
  const [first, second] = pair.receipts;
  const comparable = sameReceiptWindow(first, second);
  function difference(label: string, field: 'premiumMinor' | 'deductibleMinor'): string {
    const delta = BigInt(second.offer[field]) - BigInt(first.offer[field]);
    if (delta === 0n) return `${label} دو رسید برابر است.`;
    const amount = formatMoney(delta < 0n ? -delta : delta);
    const direction = delta < 0n ? 'کمتر' : 'بیشتر';
    const [base, compared] = pair.references;
    return `${label} ${receiptLabel(compared)}، ${amount} ${direction} از ${receiptLabel(base)} است.`;
  }
  const rows = [
    ['پیشنهاد', (receipt: SavedReceipt) => samples[receipt.sample]],
    ['پوشش پیشنهادی', (receipt: SavedReceipt) => policyCoverageLabel(receipt.window.coverage)],
    ['حق بیمهٔ نمونه', (receipt: SavedReceipt) => formatMoney(receipt.offer.premiumMinor)],
    ['فرانشیز نمونه', (receipt: SavedReceipt) => formatMoney(receipt.offer.deductibleMinor)],
    ['شروع پوشش', (receipt: SavedReceipt) => formatJalaliDateTime(receipt.window.validFrom)],
    ['پایان پوشش', (receipt: SavedReceipt) => formatJalaliDateTime(receipt.window.validTo)],
  ] as const;
  return (
    <div className="flex min-w-0 max-w-full flex-col gap-2 text-sm">
      <TableScroll label={caption}>
        <table className="w-full text-start">
          <caption className="pb-2 text-start font-bold">{caption}</caption>
          <thead>
            <tr>
              <th scope="col" className="p-2 text-start">
                مورد
              </th>
              {pair.references.map((reference) => (
                <th scope="col" key={reference} className="p-2 text-start">
                  {receiptLabel(reference)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, value]) => (
              <tr key={label} className="border-t border-border">
                <th scope="row" className="p-2 text-start font-medium">
                  {label}
                </th>
                {pair.receipts.map((receipt, index) => (
                  <td key={pair.references[index]} className="p-2">
                    <bdi>{value(receipt)}</bdi>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
      <p>زمان‌ها به وقت تهران است.</p>
      {comparable ? (
        <div role="group" aria-label="تفاوت مبالغ دو رسید" className="flex flex-col gap-1">
          <p>{difference('حق بیمهٔ', 'premiumMinor')}</p>
          <p>{difference('فرانشیز', 'deductibleMinor')}</p>
        </div>
      ) : (
        <p>نوع یا دورهٔ پوشش دو رسید متفاوت است، بنابراین تفاوت مبالغ محاسبه نمی‌شود.</p>
      )}
      <Alert tone="info">
        هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد.
        {review.renewalPolicyId !== null && ' بیمه‌نامهٔ فعلی تمدید نشد.'}
      </Alert>
      <div dir="rtl" className="grid min-w-0 gap-3 sm:grid-cols-2">
        {pair.references.map((reference, index) => {
          const receipt = pair.receipts[index];
          if (!receipt) return null;
          return (
            <fieldset
              key={reference}
              className="min-w-0 break-words rounded-lg border border-border p-3"
            >
              <legend className="px-1 font-medium">
                سوابق بیمه برای دورهٔ {receiptLabel(reference)}
              </legend>
              <ReceiptPolicyLookup
                key={receiptPolicyKey(review, receipt)}
                compared
                review={review}
                token={receipt.policyLookup}
              />
            </fieldset>
          );
        })}
      </div>
    </div>
  );
}

type ReceiptViewProps = RenewalLinks & Pick<HistoryProps, 'review' | 'samples' | 'refresh'>;

function ReadOnlyReceipt({
  receipt,
  samples,
  review,
  refresh,
  renewalHref,
}: ReceiptViewProps & { receipt: SavedReceipt }): ReactElement {
  return (
    <OfferTerms
      state={receipt}
      eligibleSamples={SAMPLES}
      samples={samples}
      review={review}
      refresh={refresh}
      renewalHref={renewalHref}
      source={undefined}
      quote={undefined}
      overlapCandidates={undefined}
    />
  );
}

type ReceiptChoice = { receipt: SavedReceipt; label: string };
const COMPARE_BOTH_SALES = 'مقایسهٔ هر دو رسید با پیشنهادهای تازه';

function recoveredSaleChoice(receipt: SavedReceipt): ReceiptChoice {
  return { receipt, label: 'انتخاب رسید بازیابی‌شده' };
}

function savedSaleRequest(
  references: string[],
  first: ReceiptChoice,
  second?: ReceiptChoice,
): Extract<RefreshRequest, { origin: 'REVIEW' }> {
  return {
    origin: 'REVIEW',
    previous: displayedTerms(first.receipt),
    savedChoice: {
      references,
      label: first.label,
      ...(second && { second: { label: second.label, previous: displayedTerms(second.receipt) } }),
    },
  };
}

// Keep the choice in this tab, bound to one fresh-offers link and the exact
// ordered status history. Neither the selection tokens nor receipt terms persist.
function saleChoiceSlot(slot: string): string {
  return slot + ':comparison';
}

const receiptPosition = z
  .number()
  .int()
  .min(0)
  .max(RECEIPT_LIMIT - 1);
const saleChoiceSchema = z
  .object({
    href: z.string(),
    references: z
      .array(
        z.string().refine((value) => isReference(value) && !SIGNED_PAYLOAD_PATTERN.test(value)),
      )
      .min(1)
      .max(RECEIPT_LIMIT),
    positions: z.union([z.tuple([receiptPosition]), z.tuple([receiptPosition, receiptPosition])]),
    both: z.literal(true).optional(),
    retryOnly: z.literal(true).optional(),
  })
  .strict();

type SaleChoice = {
  slot: string;
  raw: string;
  href: string;
  references: string[];
  selection: SavedSelection;
  both?: true | undefined;
  retryOnly?: true | undefined;
};

function readSaleChoice({
  review,
  reopenedSale,
  requireSelection,
}: ReviewProps): SaleChoice | undefined {
  if (
    !requireSelection ||
    !reopenedSale ||
    review.renewalPolicyId !== null ||
    !isReference(review.recoveryKey) ||
    !SAMPLES.some((id) => reopenedSale.quote.offers[id].status === 'AVAILABLE' && review.tokens[id])
  )
    return;
  const slot = recoverySlot(review.recoveryKey);
  try {
    const raw = sessionStorage.getItem(saleChoiceSlot(slot));
    if (!raw || raw.length > 2 * MAX_HISTORY_LENGTH) return;
    const parsed = saleChoiceSchema.safeParse(JSON.parse(raw));
    const recompare = recompareSchema.safeParse(
      new URLSearchParams(location.search).get('recompare'),
    );
    if (!parsed.success || !recompare.success) return;
    const { href, references, positions, both, retryOnly } = parsed.data;
    const target = contextHref(
      reopenedSale.context,
      `/assets/${encodeURIComponent(review.assetId)}#insurance-quotes`,
      { expiredPolicyId: reopenedSale.expiredPolicyId, recompare: recompare.data },
    );
    if (href !== target || href !== location.pathname + location.search + location.hash) return;
    const first = references[positions[0]];
    if (!first) return;
    if (positions.length === 1)
      return both ? undefined : { slot, raw, href, references, selection: [first], retryOnly };
    const second = references[positions[1]];
    if (!retryOnly && second && first !== second)
      return { slot, raw, href, references, selection: [first, second], both };
  } catch {
    // A disabled or corrupt tab store cannot supply a historical baseline.
  }
  return;
}

type RecheckedSale =
  | { kind: 'VERIFIED'; request: Extract<RefreshRequest, { origin: 'REVIEW' }> }
  | Extract<InsuranceReviewState, { kind: 'REFUSED' }>;

type SaleCheck = { kind: 'CHECKING' | 'AWAITING_RETRY'; raw: string };

function consumeSaleChoice(key: string, raw: string): boolean {
  try {
    if (sessionStorage.getItem(key) !== raw) return false;
    sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

function retainSaleForRetry(choice: SaleChoice): SaleCheck | undefined {
  // A session refresh may remount the review. Restore only the lookup
  // coordinates, never a dispatch token or permission to run on mount.
  const raw = JSON.stringify({
    href: choice.href,
    references: choice.references,
    positions: [choice.references.indexOf(choice.selection[0])],
    retryOnly: true,
  });
  try {
    sessionStorage.setItem(saleChoiceSlot(choice.slot), raw);
    return { kind: 'AWAITING_RETRY', raw };
  } catch {
    // Keep the refusal visible if this tab cannot retain the choice.
    return;
  }
}

function ReopenSale({ choice, ...props }: ReviewProps & { choice: SaleChoice }): ReactElement {
  const [lookup, finish] = useState<RecheckedSale | SaleCheck | null>({
    kind: choice.retryOnly ? 'AWAITING_RETRY' : 'CHECKING',
    raw: choice.raw,
  });
  const isActive = useReceiptScopeActive();
  const started = useRef<SaleCheck | null>(null);
  const stale = useRef(false);
  useLayoutEffect(() => {
    if (lookup?.kind !== 'CHECKING' && lookup?.kind !== 'AWAITING_RETRY') return;
    const key = saleChoiceSlot(choice.slot);
    // While the one-shot choice is being checked, a new value belongs to a
    // different comparison even if its receipt list is identical.
    const expected = lookup.kind === 'AWAITING_RETRY' ? lookup.raw : null;
    const current = (): boolean => {
      try {
        return (
          isActive() &&
          !stale.current &&
          choice.href === location.pathname + location.search + location.hash &&
          sessionStorage.getItem(key) === expected &&
          matchesReceiptList(choice.slot, choice.references)
        );
      } catch {
        return false;
      }
    };
    if (lookup.kind === 'AWAITING_RETRY') {
      const validate = (): void => {
        if (current()) return;
        consumeSaleChoice(key, lookup.raw);
        finish(null);
      };
      validate();
      return subscribeToReceipts(validate);
    }
    if (started.current !== lookup) {
      started.current = lookup;
      if (!consumeSaleChoice(key, lookup.raw)) return finish(null);
      // The selected receipt comes first. A pair still needs both status checks.
      async function recheck(): Promise<RecheckedSale | null> {
        const verified: ReceiptChoice[] = [];
        for (const reference of choice.selection) {
          if (!current()) return null;
          const status = await readReceiptStatus(props.review, reference);
          if (!current() || !status) return null;
          if (status.kind !== 'SIMULATED') return status.kind === 'REFUSED' ? status : null;
          const number = toPersianDigits(String(choice.references.indexOf(reference) + 1));
          verified.push({ receipt: status, label: 'انتخاب رسید شمارهٔ ' + number });
        }
        const [first, second] = verified;
        if (!first || (choice.both && !second)) return null;
        return {
          kind: 'VERIFIED',
          request: savedSaleRequest(choice.references, first, choice.both ? second : undefined),
        };
      }
      void recheck().then((result) => {
        if (!isActive()) return;
        if (!current()) return finish(null);
        if (
          choice.selection.length === 1 &&
          result?.kind === 'REFUSED' &&
          result.reason === 'SESSION_UNAVAILABLE'
        ) {
          return finish(retainSaleForRetry(choice) ?? result);
        }
        finish(result);
      });
    }
    return subscribeToReceipts(() => {
      if (!current()) stale.current = true;
    });
  }, [choice, isActive, lookup, props.review]);

  const single = choice.selection.length === 1;
  if (lookup?.kind === 'CHECKING')
    return (
      <p dir="rtl" role="status">
        {single ? 'در حال بررسی دوبارهٔ رسید…' : 'در حال بررسی دوبارهٔ دو رسید…'}
      </p>
    );
  if (lookup?.kind === 'AWAITING_RETRY')
    return (
      <div dir="rtl" className="flex flex-col items-start gap-2">
        <Alert tone="info">
          {STATUS_GUIDANCE.SESSION_UNAVAILABLE} انتخاب رسید در این برگه حفظ شده است. بررسی دوباره
          فقط برای مقایسه است و خریدی ثبت نمی‌کند.
        </Alert>
        <Button
          type="button"
          tone="secondary"
          onClick={() => finish({ kind: 'CHECKING', raw: lookup.raw })}
        >
          بررسی دوبارهٔ رسید برای مقایسه
        </Button>
      </div>
    );
  if (lookup?.kind === 'REFUSED')
    return <Alert tone="info">{STATUS_GUIDANCE[lookup.reason]}</Alert>;
  if (lookup?.kind !== 'VERIFIED' || !props.reopenedSale)
    return (
      <>
        <Alert tone="info">
          {single ? 'رسید دوباره تأیید نشد.' : 'دو رسید دوباره تأیید نشدند.'} برای مقایسه، از فهرست
          رسیدها دوباره انتخاب کنید.
        </Alert>
        <OfferSession {...props} />
      </>
    );
  return (
    <OfferSession
      {...props}
      initial={{
        ...lookup.request,
        result: {
          kind: 'COMPARISON',
          quote: props.reopenedSale.quote,
          tokens: props.review.tokens,
        },
      }}
    />
  );
}

function FreshSaleComparison({
  href,
  recoveryKey,
  references,
  saved,
}: {
  href: string;
  recoveryKey: string;
  references: string[];
  saved?: { selection: SavedSelection; choices: ReceiptChoice[]; samples: Labels } | undefined;
}): ReactElement {
  const [unavailable, setUnavailable] = useState(false);
  const slot = recoverySlot(recoveryKey);
  function prepare(event: MouseEvent<HTMLAnchorElement>, positions?: number[], both?: true): void {
    const checkHistory = saved ? checkComparisonHistory : matchesReceiptList;
    if (!checkHistory(slot, references)) {
      event.preventDefault();
      setUnavailable(true);
      return;
    }
    try {
      const key = saleChoiceSlot(slot);
      if (!positions) {
        sessionStorage.removeItem(key);
        return;
      }
      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        !event.altKey &&
        !references.some((reference) => SIGNED_PAYLOAD_PATTERN.test(reference)) &&
        !positions.includes(-1)
      ) {
        sessionStorage.setItem(key, JSON.stringify({ href, references, positions, both }));
        return;
      }
    } catch {
      // Keep verified receipts visible if the tab cannot retain the choice.
    }
    event.preventDefault();
    setUnavailable(true);
  }
  return (
    <>
      <p>
        برای شبیه‌سازی خرید جدید، یک پیشنهاد تازه را انتخاب و بررسی کنید و سپس جداگانه تأیید کنید.
        رسیدهای قبلی تغییر نمی‌کنند.
      </p>
      {saved?.selection.length === 2 && (
        <a
          className="self-start font-medium underline underline-offset-4"
          href={href}
          onClick={(event) =>
            prepare(
              event,
              saved.selection.map((ref) => references.indexOf(ref)),
              true,
            )
          }
        >
          {COMPARE_BOTH_SALES}
        </a>
      )}
      {saved?.choices.map((choice, index) => {
        const positions = saved.selection.map((ref) => references.indexOf(ref));
        if (index === 1) positions.reverse();
        return (
          <a
            key={choice.label}
            className="self-start font-medium underline underline-offset-4"
            href={href}
            onClick={(event) => prepare(event, positions)}
          >
            مقایسهٔ {choice.label} ({saved.samples[choice.receipt.sample]}) با پیشنهادهای تازه
          </a>
        );
      })}
      {unavailable && (
        <Alert tone="info">انتخاب رسید در این برگه ذخیره نشد. رسیدها را دوباره بررسی کنید.</Alert>
      )}
      <a
        className="self-start font-medium underline underline-offset-4"
        href={href}
        onClick={(event) => prepare(event)}
      >
        مقایسهٔ تازهٔ پیشنهادهای خرید بیمهٔ جدید
      </a>
    </>
  );
}

type SaleComparisonOptions = {
  references: string[];
  pair?: ReceiptPair | undefined;
  choices: ReceiptChoice[];
  samples: Labels;
};

function HistorySaleComparisonActions({
  review,
  saleContext,
  ...options
}: SaleComparisonOptions & {
  review: ReceiptScope;
  saleContext: SaleContext;
}): ReactElement | null {
  const sale = useSyncExternalStore(
    subscribeToSaleReviews,
    () => findSaleReview(review, saleContext),
    () => undefined,
  );
  if (!sale) {
    if (!saleContext.comparisonHref) return null;
    const { references, pair, choices, samples } = options;
    return (
      <FreshSaleComparison
        href={saleContext.comparisonHref}
        recoveryKey={saleContext.recoveryKey}
        references={references}
        saved={pair ? { selection: pair, choices, samples } : undefined}
      />
    );
  }
  function compare(request: RefreshRequest): void {
    if (!sale || findSaleReview(review, saleContext) !== sale) return;
    void sale.refreshOffers(request);
  }
  return <SaleComparisonActions {...options} onCompare={compare} />;
}

function SaleComparisonActions({
  references,
  pair,
  choices,
  samples,
  onCompare,
}: SaleComparisonOptions & {
  onCompare: (request: RefreshRequest) => void;
}): ReactElement {
  const [first, second] = choices;
  function compare(choice: ReceiptChoice, other?: ReceiptChoice): void {
    onCompare(savedSaleRequest(references, choice, other));
  }
  return (
    <>
      <p>
        مقایسه با پیشنهادهای تازه، انتخاب فعلی را کنار می‌گذارد. برای شبیه‌سازی جدید باید پیشنهاد را
        دوباره بررسی و جداگانه تأیید کنید. رسیدهای قبلی تغییر نمی‌کنند.
      </p>
      {pair && first && second && (
        <Button type="button" tone="secondary" onClick={() => compare(first, second)}>
          {COMPARE_BOTH_SALES}
        </Button>
      )}
      {choices.map((choice) => (
        <Button key={choice.label} type="button" tone="secondary" onClick={() => compare(choice)}>
          مقایسهٔ {choice.label} ({samples[choice.receipt.sample]}) با پیشنهادهای تازه
        </Button>
      ))}
    </>
  );
}

type RenewalPairContext = { current: Preview['current']; recoveryKey: string };

function RecoveredRenewalComparison({
  review,
  context,
  slot,
  references,
  first,
  second,
  samples,
}: {
  review: ReceiptScope;
  context: RenewalPairContext;
  slot: string;
  references: string[];
  first: ReceiptChoice;
  second: ReceiptChoice;
  samples: Labels;
}): ReactElement {
  const isActive = useReceiptScopeActive();
  const [result, setResult] = useState<ComparisonState | { kind: 'LOADING' }>();
  async function compare(): Promise<void> {
    const current = (): boolean => isActive() && checkComparisonHistory(slot, references);
    if (result?.kind === 'LOADING' || !current()) return;
    setResult({ kind: 'LOADING' });
    let fresh: ComparisonState;
    try {
      fresh = await readFreshOffers(review, context.recoveryKey);
    } catch {
      fresh = { kind: 'UNAVAILABLE' };
    }
    if (!current()) return;
    if (fresh.kind !== 'COMPARISON') {
      setResult(fresh);
      return;
    }
    const valid = [first, second].every(
      ({ receipt }) =>
        matchesRenewalTerms({ current: context.current, window: receipt.window }, fresh) &&
        (fresh.quote.offers[receipt.sample].status !== 'AVAILABLE' ||
          fresh.quote.saleCapabilities?.[receipt.sample] === 'COMPARISON_ONLY' ||
          !!fresh.tokens[receipt.sample]),
    );
    // History is read-only. Never retain credentials for selecting or confirming an offer here.
    setResult(
      valid ? { kind: 'COMPARISON', quote: fresh.quote, tokens: {} } : { kind: 'UNAVAILABLE' },
    );
  }
  return (
    <>
      {result?.kind !== 'REFUSED' && (
        <Button
          type="button"
          tone="secondary"
          disabled={result?.kind === 'LOADING'}
          onClick={() => void compare()}
        >
          مقایسهٔ هر دو رسید تمدید با پیشنهادهای تازه
        </Button>
      )}
      {result?.kind === 'LOADING' ? (
        <p role="status">در حال دریافت پیشنهادهای تازهٔ تمدید…</p>
      ) : result?.kind === 'COMPARISON' ? (
        <PreviousComparison
          previous={displayedTerms(first.receipt)}
          receiptLabel={first.label}
          second={{ label: second.label, previous: displayedTerms(second.receipt) }}
          samples={samples}
          result={result}
          choices={SAMPLES.filter((id) => result.quote.offers[id].status === 'AVAILABLE')}
        />
      ) : (
        result && <FreshOfferDetails result={result} samples={samples} />
      )}
    </>
  );
}

function ReceiptPairResult({
  comparison,
  saleContext,
  renewalContext,
  slot,
  references,
  recoveredReference,
  samples,
  review,
  refresh,
  renewalHref,
  renewalComparisonHref,
  policyLabel,
  check,
}: ReceiptViewProps & {
  comparison: Exclude<ReceiptLookup, { kind: 'SINGLE' }>;
  saleContext?: SaleContext | undefined;
  renewalContext?: RenewalPairContext | undefined;
  slot: string;
  references: string[];
  recoveredReference?: string | undefined;
  policyLabel: string;
  check: (selection: ReceiptSelection) => void;
}): ReactElement {
  const number = (ref: string): string => toPersianDigits(String(references.indexOf(ref) + 1));
  const [first, second] = comparison.references;
  function receiptLabel(ref: string): string {
    if (first === recoveredReference && !references.includes(second))
      return ref === first ? 'رسید بازیابی‌شدهٔ اول' : 'رسید بازیابی‌شدهٔ دوم';
    return ref === recoveredReference ? 'رسید بازیابی‌شده' : 'رسید شمارهٔ ' + number(ref);
  }
  if (comparison.kind === 'PAIR_RETRY') {
    const pairLabel = recoveredReference
      ? comparison.references.map(receiptLabel).join(' با ')
      : 'رسیدهای شمارهٔ ' + comparison.references.map(number).join(' و ');
    return (
      <>
        <Alert tone="info">{RECEIPT_RETRY_MESSAGE}</Alert>
        <Button
          type="button"
          tone="secondary"
          onClick={() => startTransition(() => check(comparison.references))}
        >
          تلاش دوباره برای مقایسهٔ {pairLabel}
          {policyLabel}
        </Button>
      </>
    );
  }
  const numbered = (receipt: SavedReceipt, reference: string): ReceiptChoice => ({
    receipt,
    label: 'انتخاب ' + receiptLabel(reference),
  });
  const saleActions = saleContext && (
    <HistorySaleComparisonActions
      review={review}
      saleContext={saleContext}
      references={references}
      pair={comparison.kind === 'PAIR' && !recoveredReference ? comparison.references : undefined}
      samples={samples}
      choices={
        comparison.kind === 'PARTIAL'
          ? [numbered(comparison.receipt, comparison.verified)]
          : ([0, 1] as const).map((i) => numbered(comparison.receipts[i], comparison.references[i]))
      }
    />
  );
  if (comparison.kind === 'PARTIAL') {
    const missing = comparison.verified === first ? second : first;
    return (
      <>
        <Alert tone="info">
          فقط {receiptLabel(comparison.verified)} تأیید شد. برای مقایسهٔ دو رسید،{' '}
          {receiptLabel(missing)} را دوباره بررسی کنید.
        </Alert>
        <Button
          type="button"
          tone="secondary"
          onClick={() => startTransition(() => check('RETRY_MISSING'))}
        >
          تلاش دوباره برای بررسی {receiptLabel(missing)}
          {policyLabel}
        </Button>
        <ReadOnlyReceipt
          receipt={comparison.receipt}
          samples={samples}
          review={review}
          renewalHref={renewalHref}
        />
        {saleActions}
      </>
    );
  }
  return (
    <>
      <VerificationProvider
        key={JSON.stringify([
          comparison.references,
          comparison.receipts.map((receipt) => receiptPolicyKey(review, receipt)),
        ])}
      >
        <SavedReceiptComparison
          pair={comparison}
          receiptLabel={receiptLabel}
          samples={samples}
          review={review}
        />
      </VerificationProvider>
      {saleActions}
      <RenewalPolicyVerification review={review} refresh={refresh} />
      <RenewalRecordLink href={renewalHref} />
      {renewalComparisonHref && sameReceiptWindow(...comparison.receipts) && (
        <>
          {renewalContext && (
            <RecoveredRenewalComparison
              key={JSON.stringify([renewalContext, references, comparison.references])}
              review={review}
              context={renewalContext}
              slot={slot}
              references={references}
              first={numbered(comparison.receipts[0], first)}
              second={numbered(comparison.receipts[1], second)}
              samples={samples}
            />
          )}
          <p>
            برای شبیه‌سازی تمدید، یک پیشنهاد تازه را انتخاب و بررسی کنید و سپس جداگانه تأیید کنید.
            رسیدهای قبلی تغییر نمی‌کنند.
          </p>
          <RenewalComparisonLink
            href={renewalComparisonHref}
            isCurrent={() => matchesReceiptList(slot, references)}
          />
        </>
      )}
      <Button type="button" tone="secondary" onClick={() => startTransition(() => check(null))}>
        بستن مقایسهٔ رسیدها
      </Button>
    </>
  );
}

type EarlierReceiptsProps = ReceiptViewProps & {
  recoveryKey: string | undefined;
  slot: string;
  pendingReference: string;
  policyLabel?: string;
};

type EarlierReceiptListProps = EarlierReceiptsProps & { references: string[] };
type RecoveredReceipt = { reference: string; receipt: SavedReceipt };
type ReceiptRecoveryActions = {
  onBack: () => void;
  renewalContext?: RenewalPairContext | undefined;
  saveReceipt?: ((reference: string, replace?: string) => boolean) | undefined;
  saleContext?: SaleContext | undefined;
};

const POLICY_ANCHOR_PREFIX = 'policy-';
const recompareSchema = z.string().uuid();

// Only accept the canonical history destination supplied by AssetRecords.
function policyRecordContext(assetId: string, href: string): string | undefined {
  const [path, anchor] = href.split('#');
  if (!anchor?.startsWith(POLICY_ANCHOR_PREFIX)) return;
  const suffix = anchor.slice(POLICY_ANCHOR_PREFIX.length);
  if (!/^[\w-]+$/.test(suffix)) return;
  const context = new URLSearchParams(path?.split('?')[1]).get(CONTEXT_PARAM);
  if (!context || !/^[\w-]+$/.test(context)) return;
  const expected = contextHref(context, `/assets/${encodeURIComponent(assetId)}#${anchor}`, {
    policyFocus: anchor,
  });
  return href === expected ? context : undefined;
}

function validatedSaleHistoryLinks(
  assetId: string,
  context: string | undefined,
  policies: readonly ActivePolicy[],
): ReadonlySet<string> | undefined {
  const links = new Set<string>();
  // Direct sales receive their page context only through the scoped history links.
  let pageContext = context;
  for (const { href, renewalReviewHref } of policies) {
    if (renewalReviewHref !== undefined) return;
    if (!href) continue;
    const scope = policyRecordContext(assetId, href);
    if (!scope) continue;
    pageContext ??= scope;
    if (scope !== pageContext || links.has(href)) return;
    links.add(href);
  }
  return links;
}

// Never use a URL or policy supplied by a receipt.
function validatedRenewalLinks({
  review,
  renewalHref,
  renewalComparisonHref,
}: RenewalLinks & { review: ReceiptScope }): RenewalLinks {
  if (!review.renewalPolicyId || !renewalHref) return {};
  const context = policyRecordContext(review.assetId, renewalHref);
  if (!context) return {};
  if (!renewalComparisonHref) return { renewalHref };
  const params = new URLSearchParams(renewalComparisonHref.split('#')[0]?.split('?')[1]);
  const recompare = recompareSchema.safeParse(params.get('recompare'));
  if (!recompare.success) return { renewalHref };
  const comparison = contextHref(
    context,
    `/assets/${encodeURIComponent(review.assetId)}#insurance-quotes`,
    {
      renewalPolicyId: review.renewalPolicyId,
      recompare: recompare.data,
    },
  );
  return comparison === renewalComparisonHref
    ? { renewalHref, renewalComparisonHref }
    : { renewalHref };
}

function matchesReceiptScope(review: ReceiptScope, refresh: ReceiptViewProps['refresh']): boolean {
  if (!review.assetId || !review.csrfToken) return false;
  if (review.renewalPolicyId === null) return !refresh;
  return (
    !!review.renewalPolicyId &&
    (!refresh ||
      (refresh.policyId === review.renewalPolicyId &&
        refresh.assetId === review.assetId &&
        refresh.csrfToken === review.csrfToken))
  );
}

// The comparison link can corroborate the page scope, never supply a policy to the action.
function matchesRenewalComparison(
  {
    review,
    renewalHref,
    refresh,
    source,
  }: Pick<ReviewProps, 'review' | 'renewalHref' | 'refresh' | 'source'>,
  comparisonHref: string | undefined,
): boolean {
  const { renewalPolicyId, preview } = review;
  if (!renewalPolicyId || !preview || !comparisonHref) return false;
  if (!matchesReceiptScope(review, refresh)) return false;
  if (
    source &&
    (Date.parse(source.validTo) !== Date.parse(preview.current.validTo) ||
      source.premiumMinor !== preview.current.premiumMinor)
  )
    return false;
  if (renewalHref)
    return !!validatedRenewalLinks({ review, renewalHref, renewalComparisonHref: comparisonHref })
      .renewalComparisonHref;
  const prefix = `/assets/${encodeURIComponent(review.assetId)}?`;
  const anchor = '#insurance-quotes';
  if (!comparisonHref.startsWith(prefix) || !comparisonHref.endsWith(anchor)) return false;
  const params = new URLSearchParams(comparisonHref.slice(prefix.length, -anchor.length));
  return (
    params.getAll('renewalPolicyId').length === 1 &&
    params.get('renewalPolicyId') === renewalPolicyId &&
    !params.has('expiredPolicyId')
  );
}

function EarlierReceipts(props: EarlierReceiptsProps): ReactElement | null {
  const { slot, pendingReference, review } = props;
  const raw = useSyncExternalStore(
    subscribeToReceipts,
    () => receiptSnapshot(slot, pendingReference),
    () => null,
  );
  if (raw === null || !isReference(pendingReference)) return null;
  const references = receiptReferences(raw).filter((ref) => ref !== pendingReference);
  const { renewalHref } = validatedRenewalLinks(props);
  // Discard verified terms on any change to the source, pending request or saved list.
  const key = JSON.stringify([
    slot,
    review.assetId,
    review.renewalPolicyId,
    review.csrfToken,
    renewalHref,
    pendingReference,
    references,
  ]);
  return (
    <EarlierReceiptOptions key={key} {...props} renewalHref={renewalHref} references={references} />
  );
}

// Keep the pending sale retry primary when there is no pair to compare.
function SingleEarlierSale(props: EarlierReceiptListProps): ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <details
      dir="rtl"
      className="min-w-0 rounded-lg border border-border p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">رسید قبلی خرید بیمهٔ جدید</summary>
      {open && <ReadOnlyReceiptList {...props} />}
    </details>
  );
}

function EarlierReceiptOptions(props: EarlierReceiptListProps): ReactElement {
  const [open, setOpen] = useState(false);
  const { references, policyLabel = '' } = props;
  return (
    <>
      {!open &&
        references.length > 0 &&
        (props.review.renewalPolicyId === null && references.length === 1 ? (
          <SingleEarlierSale {...props} />
        ) : (
          <ReadOnlyReceiptList {...props} />
        ))}
      <details
        dir="rtl"
        className="min-w-0 rounded-lg border border-border p-3 text-sm"
        open={open}
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary className="cursor-pointer font-medium">
          {knownReceiptLabel(props.review)}
          {policyLabel}
        </summary>
        {open && (
          <KnownReceipt {...props} policyLabel={policyLabel} onBack={() => setOpen(false)} />
        )}
      </details>
    </>
  );
}

function ReceiptReferenceField({
  label,
  input,
  onChange,
  disabled = false,
}: {
  label: string;
  input: Ref<HTMLInputElement>;
  onChange: () => void;
  disabled?: boolean;
}): ReactElement {
  return (
    <Field label={label}>
      {(control) => (
        <input
          {...control}
          ref={input}
          className={controlClassName}
          type="password"
          onChange={onChange}
          autoComplete="off"
          spellCheck={false}
          dir="ltr"
          disabled={disabled}
        />
      )}
    </Field>
  );
}

function receiptKindLabel(renewal: boolean): string {
  return renewal ? 'تمدید' : 'خرید بیمهٔ جدید';
}

function ReplaceReceiptReference({
  receiptKind,
  references,
  onReplace,
}: {
  receiptKind: string;
  references: string[];
  onReplace: (reference: string) => boolean;
}): ReactElement {
  const picker = useRef<HTMLSelectElement>(null);
  const [selected, setSelected] = useState<string>();
  const [failed, setFailed] = useState(false);
  const position = selected ? references.indexOf(selected) + 1 : 0;
  const number = toPersianDigits(String(position));
  return (
    <>
      <Alert tone="info">
        فهرست رسیدهای {receiptKind} این زبانه پر است. برای ذخیرهٔ شناسهٔ بازیابی‌شده، رسیدی را که
        دیگر لازم ندارید انتخاب و جایگزینی را تأیید کنید.
      </Alert>
      <Field label={'رسید ' + receiptKind + ' برای جایگزینی'}>
        {(control) => (
          <select
            {...control}
            ref={picker}
            className={controlClassName}
            value={position || ''}
            onChange={(event) => {
              setSelected(references[event.currentTarget.selectedIndex - 1]);
              setFailed(false);
            }}
          >
            <option value="">انتخاب رسید</option>
            {references.map((ref, index) => (
              <option key={ref} value={index + 1}>
                رسید شمارهٔ {toPersianDigits(String(index + 1))}
              </option>
            ))}
          </select>
        )}
      </Field>
      {selected && position > 0 && (
        <>
          <p className="text-sm text-content-muted">
            فقط شناسهٔ رسید شمارهٔ {number} از این زبانه حذف می‌شود و شناسهٔ بازیابی‌شده به ابتدای
            فهرست می‌آید. برای پیگیری دوبارهٔ رسید قبلی، شناسهٔ آن را نزد خود نگه دارید.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" tone="secondary" onClick={() => setFailed(!onReplace(selected))}>
              تأیید جایگزینی رسید شمارهٔ {number}
            </Button>
            <Button
              type="button"
              tone="quiet"
              onClick={() => {
                setSelected(undefined);
                setFailed(false);
                picker.current?.focus();
              }}
            >
              انصراف از جایگزینی
            </Button>
          </div>
          {failed && (
            <Alert tone="info">
              جایگزینی تأیید نشد. شناسهٔ بازیابی‌شده را نزد خود نگه دارید و فهرست را دوباره بررسی
              کنید.
            </Alert>
          )}
        </>
      )}
    </>
  );
}

function SaveRecoveredReceipt({
  renewal,
  references,
  onSave,
}: {
  renewal: boolean;
  references: string[];
  onSave: (replace?: string) => boolean;
}): ReactElement {
  const [failed, setFailed] = useState(false);
  const receiptKind = receiptKindLabel(renewal);
  const label = 'ذخیرهٔ شناسهٔ ' + receiptKind + ' در این زبانه';
  if (references.length >= RECEIPT_LIMIT)
    return (
      <ReplaceReceiptReference
        receiptKind={receiptKind}
        references={references}
        onReplace={onSave}
      />
    );
  return (
    <>
      <p className="text-sm text-content-muted">
        فقط شناسهٔ پیگیری ذخیره می‌شود. برای نمایش دوبارهٔ رسید، وضعیت آن بررسی می‌شود.
      </p>
      <Button type="button" tone="secondary" onClick={() => setFailed(!onSave())}>
        {label}
      </Button>
      {failed && <Alert tone="info">{label} تأیید نشد. شناسه را نزد خود نگه دارید.</Alert>}
    </>
  );
}

function ReadOnlyReceiptList({
  review,
  refresh,
  samples,
  renewalHref,
  renewalComparisonHref,
  slot,
  pendingReference,
  policyLabel = '',
  references,
  recovered,
}: Omit<EarlierReceiptListProps, 'recoveryKey'> & {
  recovered?: RecoveredReceipt & ReceiptRecoveryActions;
}): ReactElement {
  const isActive = useReceiptScopeActive();
  const renewal = review.renewalPolicyId !== null;
  // Comparing a recovered receipt leaves the original saved list and pending request intact.
  const recoveredReference = recovered?.reference;
  const hasSavedRenewals = renewal && references.length > 0;
  const [manualOpen, setManualOpen] = useState(false);
  const canEnterSecond = !hasSavedRenewals || manualOpen;
  const saleContext = pendingReference ? undefined : recovered?.saleContext;
  const secondInput = useRef<HTMLInputElement>(null);
  const [secondError, setSecondError] = useState('');
  function secondReferenceError(reference: string): string {
    if (!isReference(reference)) return 'شناسهٔ پیگیری رسید دوم معتبر نیست.';
    if (reference === recoveredReference) return 'شناسهٔ رسید دوم باید با رسید اول متفاوت باشد.';
    if (reference === pendingReference || references.includes(reference)) {
      if (!renewal) return 'شناسهٔ خرید دیگری را وارد کنید که در فهرست رسیدها نیست.';
      return reference === pendingReference
        ? 'شناسهٔ رسید تمدید دیگری را وارد کنید که مربوط به درخواست در انتظار نیست.'
        : 'این رسید تمدید ذخیره شده است. آن را از فهرست رسیدها انتخاب کنید.';
    }
    return '';
  }
  const [lookup, check, busy] = useActionState<ReceiptLookup | null, ReceiptSelection>(
    async (previous, selection) => {
      if (!selection) return null;
      const current = (): boolean =>
        isActive() && matchesReceiptList(slot, references, pendingReference);
      // Reading an older receipt must never finish recovery or modify saved references.
      async function read(reference: string, pair?: ReceiptPair): Promise<LocalState | null> {
        // A second manual reference is valid only alongside the receipt already verified here.
        const manualSecond =
          canEnterSecond &&
          recoveredReference &&
          pair?.[0] === recoveredReference &&
          pair[1] === reference &&
          !secondReferenceError(reference);
        if (!manualSecond && reference !== recoveredReference && !references.includes(reference))
          return null;
        if (!current()) return null;
        const result = await readReceiptStatus(review, reference);
        if (!current()) return null;
        if (!result || canRetryReceipt(result, reference))
          return { kind: 'RECEIPT_RETRY', reference, statusRetry: true };
        // The status action binds each reference to this asset and source policy.
        // Both fresh results must also match the window the user recovered.
        if (
          renewal &&
          recovered &&
          result.kind === 'SIMULATED' &&
          !sameReceiptWindow(recovered.receipt, result)
        )
          return { kind: 'RENEWAL_WINDOW_MISMATCH' };
        if (result.kind === 'SIMULATED' || result.kind === 'REFUSED') return result;
        if (isTransientStatus(result)) return { kind: 'RECEIPT_RETRY', reference };
        return { kind: 'RECEIPT_UNAVAILABLE' };
      }
      if (selection === 'RETRY_MISSING' || selection.length === 2)
        return compareReceipts(selection, previous, read);
      const [reference] = selection;
      const result = await read(reference);
      return result && { kind: 'SINGLE', reference, result };
    },
    recovered
      ? { kind: 'SINGLE', reference: recovered.reference, result: recovered.receipt }
      : null,
  );
  const single = !busy && lookup?.kind === 'SINGLE' ? lookup : null;
  const result = single?.result;
  const opened = result?.kind === 'SIMULATED' ? single?.reference : undefined;
  const recoveredOpen = !!recoveredReference && opened === recoveredReference;
  const saveReceipt = !pendingReference && recoveredOpen ? recovered?.saveReceipt : undefined;
  const candidates = !recovered || opened ? references : [];
  const titlePrefix = renewal
    ? 'مشاهدهٔ رسید قبلی تمدید شمارهٔ '
    : 'مشاهدهٔ رسید قبلی خرید بیمهٔ جدید شمارهٔ ';
  return (
    <div
      dir="rtl"
      aria-live={recovered ? undefined : 'polite'}
      className="mt-3 flex min-w-0 max-w-full flex-col items-start gap-2"
    >
      {!recovered && (
        <p className="text-sm">
          {renewal
            ? 'این رسیدها مربوط به تمدیدهای آزمایشی قبلی‌اند و نتیجهٔ درخواست در انتظار را نشان نمی‌دهند.'
            : 'این رسیدها شبیه‌سازی‌های قبلی خرید بیمهٔ جدید را نشان می‌دهند. نتیجهٔ درخواست در انتظار هنوز مشخص نیست.'}
        </p>
      )}
      {hasSavedRenewals && recoveredOpen && (
        <Button
          type="button"
          tone="secondary"
          aria-expanded={manualOpen}
          onClick={() => {
            setSecondError('');
            setManualOpen(!manualOpen);
          }}
        >
          {manualOpen ? 'بستن فرم رسید دوم تمدید' : 'ورود شناسهٔ رسید دوم تمدید'}
        </Button>
      )}
      {canEnterSecond && recoveredOpen && (
        <form
          className="flex flex-col items-start gap-2"
          aria-label="مقایسهٔ دو رسید بازیابی‌شده"
          onSubmit={(event) => {
            event.preventDefault();
            const second = secondInput.current?.value ?? '';
            const error = secondReferenceError(second);
            setSecondError(error);
            if (!error) startTransition(() => check([recoveredReference, second]));
          }}
        >
          <p className="text-sm text-content-muted">
            {renewal
              ? 'برای مقایسه، شناسهٔ رسید تمدید دیگری برای همین دارایی، بیمه‌نامه و دورهٔ پوشش را وارد کنید. فقط وضعیت هر دو رسید بررسی می‌شود. شناسه‌ها ذخیره نمی‌شوند و درخواست تمدید، صدور یا پرداخت ارسال نمی‌شود.'
              : 'برای مقایسه، شناسهٔ خرید قبلی دیگری برای همین دارایی را وارد کنید. فقط وضعیت هر دو رسید بررسی می‌شود. شناسه‌ها ذخیره نمی‌شوند و درخواست خرید یا پرداخت ارسال نمی‌شود.'}
          </p>
          <ReceiptReferenceField
            label={
              renewal ? 'شناسهٔ پیگیری رسید دوم تمدید' : 'شناسهٔ پیگیری رسید دوم خرید بیمهٔ جدید'
            }
            input={secondInput}
            onChange={() => setSecondError('')}
          />
          {secondError && <Alert tone="info">{secondError}</Alert>}
          <Button type="submit" tone="secondary">
            مقایسه با رسید دوم
          </Button>
        </form>
      )}
      {recovered && candidates.some((reference) => reference !== opened) && (
        <p className="text-sm">
          {renewal
            ? 'برای مقایسه با رسید بازیابی‌شده، رسید ذخیره‌شدهٔ همین بیمه‌نامه و دورهٔ تمدید را انتخاب کنید.'
            : 'برای مقایسه با رسید بازیابی‌شده، یک رسید ذخیره‌شده را انتخاب کنید.'}
        </p>
      )}
      {candidates.map((reference, index) => {
        if (recovered && reference === opened) return null;
        const number = toPersianDigits(String(index + 1));
        const title = titlePrefix + number;
        const compare = 'مقایسه با رسید شمارهٔ ' + number;
        return (
          <div key={reference} className="flex flex-col items-start gap-2">
            {!recovered && (
              <Button
                type="button"
                tone="secondary"
                disabled={busy}
                aria-label={title + policyLabel}
                onClick={() => startTransition(() => check([reference]))}
              >
                {title}
              </Button>
            )}
            {opened && opened !== reference && (
              <Button
                type="button"
                tone="secondary"
                aria-label={compare + policyLabel}
                onClick={() => startTransition(() => check([opened, reference]))}
              >
                {compare}
              </Button>
            )}
          </div>
        );
      })}
      {busy && <p>{recovered ? 'در حال بررسی رسیدها…' : 'در حال بررسی رسید قبلی…'}</p>}
      {!busy && lookup && lookup.kind !== 'SINGLE' && (
        <ReceiptPairResult
          comparison={lookup}
          saleContext={saleContext}
          renewalContext={recovered?.renewalContext}
          slot={slot}
          references={references}
          recoveredReference={recoveredReference}
          review={review}
          refresh={refresh}
          samples={samples}
          renewalHref={renewalHref}
          renewalComparisonHref={pendingReference ? undefined : renewalComparisonHref}
          check={(selection) => {
            if (recovered && !selection) recovered.onBack();
            else check(selection);
          }}
          policyLabel={policyLabel}
        />
      )}
      {result?.kind === 'SIMULATED' ? (
        <>
          <ReadOnlyReceipt
            receipt={result}
            samples={samples}
            review={review}
            refresh={recovered ? refresh : undefined}
            renewalHref={renewalHref}
          />
          {saveReceipt && opened && !references.includes(opened) && (
            <SaveRecoveredReceipt
              renewal={renewal}
              references={references}
              onSave={(replace) => isActive() && saveReceipt(opened, replace)}
            />
          )}
          {saleContext && (
            <HistorySaleComparisonActions
              review={review}
              saleContext={saleContext}
              references={references}
              samples={samples}
              choices={[recoveredSaleChoice(result)]}
            />
          )}
        </>
      ) : result ? (
        <Alert tone="info">
          {result.kind === 'REFUSED' || result.kind === 'RENEWAL_WINDOW_MISMATCH'
            ? reviewMessage(result)
            : result.kind === 'RECEIPT_RETRY'
              ? RECEIPT_RETRY_MESSAGE
              : RECEIPT_UNAVAILABLE_MESSAGE}
        </Alert>
      ) : null}
    </div>
  );
}

type LostReceiptProps = RenewalLinks & {
  review: ReceiptScope & Pick<InsuranceReviewForm, 'recoveryKey'>;
  reviewedOffer?: { sample: keyof Labels; reference: string } | undefined;
  samples: Labels;
  refresh: ReviewProps['refresh'];
  isCurrent: () => boolean;
  overlapCandidates: ReviewProps['overlapCandidates'];
  pageContext?: string | undefined;
  freshSaleComparison?: ReactElement | null;
  onCompareSale?: ((request: RefreshRequest) => void) | undefined;
  policyLabel?: string;
  compact?: boolean;
  onStart?: () => void;
  onReturn?: () => void;
};

function LostReceipt(props: LostReceiptProps): ReactElement {
  const { renewalHref, renewalComparisonHref } = validatedRenewalLinks(props);
  const dossier = useVerificationDossier();
  const pageContext = dossier?.context ?? props.pageContext;
  const sale = props.review.renewalPolicyId === null;
  const matchesScope = matchesReceiptScope(props.review, props.refresh);
  const comparisonHref =
    matchesScope &&
    (!dossier ||
      (renewalHref &&
        dossier.assetId === props.review.assetId &&
        policyRecordContext(dossier.assetId, renewalHref) === dossier.context))
      ? renewalComparisonHref
      : undefined;
  const scopedSale =
    sale &&
    !props.renewalHref &&
    matchesScope &&
    (!dossier || dossier.assetId === props.review.assetId) &&
    (!props.pageContext || props.pageContext === pageContext);
  // A completed or in-flight lookup belongs to its original policy and context.
  return (
    <LostReceiptLookup
      key={JSON.stringify(
        sale
          ? [
              props.review.assetId,
              props.review.recoveryKey,
              props.reviewedOffer?.reference,
              dossier?.assetId,
              pageContext,
            ]
          : [
              props.review.assetId,
              props.review.renewalPolicyId,
              props.reviewedOffer?.reference,
              renewalHref,
              !!comparisonHref,
            ],
      )}
      {...props}
      renewalHref={renewalHref}
      renewalComparisonHref={comparisonHref}
      pageContext={pageContext}
      overlapCandidates={scopedSale ? props.overlapCandidates : undefined}
      onCompareSale={scopedSale ? props.onCompareSale : undefined}
    />
  );
}

// Keep the selected sibling only for the immediately following inspection.
// It cannot substitute for the pending attempt's status reference.
type LostReceiptState = InsuranceRecoveryState & {
  savedChoice?: string;
  comparedReceipt?: SavedReceipt;
};

function unansweredChoice(result: LostReceiptState | null): string | undefined {
  if (result?.kind === 'CHOICES' && result.unresolved) return result.choices[0];
  if (result?.kind === 'SIMULATED' && result.unresolved) return result.savedChoice;
  return undefined;
}

const originalQuoteDay = z.iso.date();

function LostReceiptLookup({
  review,
  reviewedOffer,
  samples,
  refresh,
  renewalHref,
  renewalComparisonHref,
  isCurrent,
  pageContext,
  overlapCandidates,
  freshSaleComparison,
  onCompareSale,
  policyLabel = '',
  compact = false,
  onStart,
  onReturn,
}: LostReceiptProps): ReactElement {
  const renewal = review.renewalPolicyId !== null;
  const [open, setOpen] = useState(false);
  const [dayInput, setDayInput] = useState('');
  const [dayEdited, setDayEdited] = useState(false);
  const quoteDay = toLatinDigits(dayInput);
  const invalidDay = quoteDay !== '' && !originalQuoteDay.safeParse(quoteDay).success;
  const attemptInput = useRef<HTMLInputElement>(null);
  const [validAttempt, setValidAttempt] = useState(false);
  const [exact, setExact] = useState(false);
  const [checkedGroup, setCheckedGroup] = useState<'all' | 'saved' | 'inspect' | 'reconcile'>();
  const checkingUnanswered = checkedGroup === 'inspect' || checkedGroup === 'reconcile';
  const fromSavedList = checkedGroup === 'saved' || checkingUnanswered;
  const [chosenNumber, setChosenNumber] = useState<string>();
  const [lastResponse, check, pending] = useActionState<
    LostReceiptState | null,
    | string
    | { choice: string }
    | { listPrices: true }
    | { savedOnly: true }
    | { inspectPending: true }
    | { reconcilePending: true }
    | { reconcile: true }
    | undefined
  >(async (previous, reference): Promise<LostReceiptState> => {
    const form = new FormData();
    form.set(CSRF_FIELD, review.csrfToken);
    try {
      if (typeof reference === 'object' && 'inspectPending' in reference) {
        // Every saved choice authenticates the same set, including the unresolved attempt.
        const inspectPending = unansweredChoice(previous);
        if (reviewedOffer || !isReference(inspectPending)) return { kind: 'UNVERIFIED' };
        if (review.renewalPolicyId)
          return await submitRenewalRecovery(review.assetId, review.renewalPolicyId, form, {
            inspectPending,
          });
        if (renewal || !isReference(review.recoveryKey)) return { kind: 'UNVERIFIED' };
        const inspected = await submitNewSaleRecovery(review.assetId, review.recoveryKey, form, {
          inspectPending,
        });
        return inspected.kind === 'PENDING_REVIEW' && previous?.kind === 'SIMULATED'
          ? { ...inspected, comparedReceipt: previous }
          : inspected;
      }
      if (typeof reference === 'object' && 'reconcilePending' in reference) {
        if (
          reviewedOffer ||
          previous?.kind !== 'PENDING_REVIEW' ||
          previous.renewalWindowClosed ||
          !isReference(previous.reference)
        )
          return { kind: 'UNVERIFIED' };
        if (review.renewalPolicyId)
          return await submitRenewalRecovery(review.assetId, review.renewalPolicyId, form, {
            reconcilePending: previous.reference,
          });
        if (renewal || !isReference(review.recoveryKey)) return { kind: 'UNVERIFIED' };
        return await submitNewSaleRecovery(review.assetId, review.recoveryKey, form, {
          reconcilePending: previous.reference,
        });
      }
      if (typeof reference === 'object' && 'choice' in reference) {
        if (!isReference(reference.choice)) return { kind: 'UNVERIFIED' };
        if (review.renewalPolicyId !== null) {
          if (!review.renewalPolicyId) return { kind: 'UNVERIFIED' };
          if (!reviewedOffer)
            return await submitRenewalRecovery(review.assetId, review.renewalPolicyId, form, {
              choice: reference.choice,
            });
          if (!isReference(reviewedOffer.reference)) return { kind: 'UNVERIFIED' };
          return await submitReviewedRenewalRecovery(
            review.assetId,
            review.renewalPolicyId,
            reviewedOffer.reference,
            form,
            { choice: reference.choice },
          );
        }
        if (
          !isReference(review.recoveryKey) ||
          (reviewedOffer && !isReference(reviewedOffer.reference))
        )
          return { kind: 'UNVERIFIED' };
        const selected = await submitNewSaleChoice(
          review.assetId,
          review.recoveryKey,
          reference.choice,
          reviewedOffer?.reference ?? null,
          form,
        );
        return !reviewedOffer &&
          previous?.kind === 'CHOICES' &&
          previous.unresolved &&
          previous.choices.includes(reference.choice) &&
          selected.kind === 'SIMULATED' &&
          selected.unresolved
          ? { ...selected, savedChoice: reference.choice }
          : selected;
      }
      if (typeof reference === 'string') {
        if (renewal || !isReference(review.recoveryKey) || !isReference(reference))
          return { kind: 'UNVERIFIED' };
        return await submitReviewedNewSaleRecovery(
          review.assetId,
          review.recoveryKey,
          reference,
          form,
          'ATTEMPT',
        );
      }
      if (invalidDay) return { kind: 'UNVERIFIED' };
      const savedOnly = reference && 'savedOnly' in reference;
      if ((savedOnly || (!reference && quoteDay)) && !reviewedOffer && !renewal) {
        if (!isReference(review.recoveryKey)) return { kind: 'UNVERIFIED' };
        return await submitNewSaleRecovery(
          review.assetId,
          review.recoveryKey,
          form,
          savedOnly ? 'SAVED_CHOICES' : 'PRICE_CHOICES',
          quoteDay || undefined,
        );
      }
      if ((reference && 'listPrices' in reference) || (savedOnly && !reviewedOffer)) {
        if (!review.renewalPolicyId || reviewedOffer) return { kind: 'UNVERIFIED' };
        return await submitRenewalRecovery(
          review.assetId,
          review.renewalPolicyId,
          form,
          savedOnly ? 'SAVED_CHOICES' : 'PRICE_CHOICES',
        );
      }
      const reconcile = reference && 'reconcile' in reference;
      if ((reconcile || savedOnly) && (!renewal || !reviewedOffer)) return { kind: 'UNVERIFIED' };
      if (reviewedOffer) {
        if (!isReference(reviewedOffer.reference)) return { kind: 'UNVERIFIED' };
        if (review.renewalPolicyId === null) {
          if (!isReference(review.recoveryKey)) return { kind: 'UNVERIFIED' };
          return await submitReviewedNewSaleRecovery(
            review.assetId,
            review.recoveryKey,
            reviewedOffer.reference,
            form,
          );
        }
        if (!review.renewalPolicyId) return { kind: 'UNVERIFIED' };
        return await submitReviewedRenewalRecovery(
          review.assetId,
          review.renewalPolicyId,
          reviewedOffer.reference,
          form,
          savedOnly
            ? 'SAVED_CHOICES'
            : reconcile
              ? 'RECONCILE_WITH_CHOICES'
              : 'REVIEW_WITH_CHOICES',
        );
      }
      if (review.renewalPolicyId === null) {
        if (!isReference(review.recoveryKey)) return { kind: 'UNAVAILABLE' };
        return await submitNewSaleRecovery(review.assetId, review.recoveryKey, form);
      }
      if (!review.renewalPolicyId) return { kind: 'UNAVAILABLE' };
      return await submitRenewalRecovery(review.assetId, review.renewalPolicyId, form);
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }, null);
  // Restoring a previous day still requires a fresh list and ownership check.
  const response = dayEdited ? null : lastResponse;
  const result = pending ? null : response;
  const canListSaved =
    (renewal
      ? !reviewedOffer || isReference(reviewedOffer.reference)
      : !reviewedOffer && isReference(review.recoveryKey)) &&
    (!response ||
      response.kind === 'UNVERIFIED' ||
      (fromSavedList &&
        (response.kind === 'SIMULATED' ||
          response.kind === 'PENDING_REVIEW' ||
          response.kind === 'UNAVAILABLE' ||
          (!reviewedOffer &&
            (response.kind === 'EXPIRED' ||
              (!renewal && checkingUnanswered && response.kind === 'TERMS_CHANGED'))))));
  const label = reviewedOffer
    ? renewal
      ? 'پیگیری تمدید با همین شرایط'
      : 'پیگیری خرید بیمه با همین شرایط'
    : renewal
      ? 'پیگیری تمدید بدون رسید'
      : 'پیگیری خرید بیمهٔ جدید بدون رسید';
  const savedLabel = renewal
    ? 'فقط رسیدهای ثبت‌شدهٔ تمدید، بدون استعلام'
    : 'فقط رسیدهای ثبت‌شدهٔ خرید بیمه، بدون استعلام';
  const unverified = exact
    ? 'نتیجهٔ خرید آزمایشی با این شناسه تأیید نشد.'
    : reviewedOffer
      ? `درخواست یکتایی با این شرایط پیدا نشد. نتیجهٔ ${renewal ? 'تمدید' : 'خرید'} آزمایشی مشخص نیست. اگر رسید را دارید، وضعیت را با همان رسید بررسی کنید.`
      : renewal
        ? 'درخواست یکتایی برای این بیمه‌نامه تأیید نشد. نتیجهٔ تمدید آزمایشی مشخص نیست.' +
          (onReturn
            ? ' به بررسی بیمه برگردید، پیشنهاد قبلی را با همان مبالغ و دوره بررسی کنید و «پیگیری تمدید با همین شرایط» را بزنید.'
            : '')
        : 'درخواست یکتایی برای این دارایی تأیید نشد. نتیجهٔ خرید آزمایشی مشخص نیست.' +
          (onReturn
            ? ' به بررسی بیمه برگردید، پیشنهاد قبلی را با همان مبالغ و دوره بررسی کنید و «پیگیری خرید بیمه با همین شرایط» را بزنید.'
            : '');
  const unavailable = renewal
    ? 'پیگیری فعلاً ممکن نیست. نتیجهٔ تمدید آزمایشی مشخص نیست.'
    : 'پیگیری فعلاً ممکن نیست. نتیجهٔ خرید آزمایشی مشخص نیست.';
  const saleHistoryLinks =
    (result?.kind === 'SIMULATED' ||
      (result?.kind === 'PENDING_REVIEW' && result.comparedReceipt)) &&
    pageContext &&
    overlapCandidates
      ? validatedSaleHistoryLinks(review.assetId, pageContext, overlapCandidates)
      : undefined;
  const unanswered = renewal ? 'تمدید بی‌پاسخ' : 'خرید بیمهٔ بی‌پاسخ';
  const inspectLabel = 'نمایش شرایط ' + unanswered + '، بدون استعلام';
  const reconcileLabel = 'پیگیری ' + unanswered + ' با همین شرایط ثبت‌شده';
  const renderReceipt = (receipt: SavedReceipt): ReactElement => (
    <div className="flex min-w-0 flex-col gap-2">
      {chosenNumber && (
        <strong>
          رسید {renewal ? 'تمدید' : 'خرید'} آزمایشی شمارهٔ {chosenNumber}
        </strong>
      )}
      <OfferTerms
        state={receipt}
        eligibleSamples={SAMPLES}
        samples={samples}
        review={review}
        refresh={refresh}
        renewalHref={renewalHref}
        source={undefined}
        quote={undefined}
        overlapCandidates={overlapCandidates?.filter(
          ({ href }) => href && saleHistoryLinks?.has(href),
        )}
        saleHistoryLinks={saleHistoryLinks}
      />
    </div>
  );
  const lookup = (
    <div dir="rtl" aria-live="polite" className="flex flex-col items-start gap-2">
      <p className="text-sm text-content-muted">
        {reviewedOffer
          ? `فقط درخواست قبلی ${renewal ? 'تمدید' : 'خرید بیمه'} با پیشنهاد ${samples[reviewedOffer.sample]}، همین دوره و همین مبالغ بررسی می‌شود.`
          : renewal
            ? 'اگر به رسید دسترسی ندارید، می‌توانید با همین بیمه‌نامه وضعیت درخواست قبلی خود را بررسی کنید.'
            : 'اگر به رسید دسترسی ندارید، می‌توانید وضعیت درخواست قبلی خرید بیمه برای همین دارایی را بررسی کنید.'}{' '}
        درخواست تازه‌ای برای شبیه‌سازی، صدور یا پرداخت ارسال نمی‌شود.
      </p>
      {!renewal && !reviewedOffer && (
        <Field
          label="روز دریافت پیشنهاد اولیه (میلادی، UTC، اختیاری)"
          hint={
            <>
              برای محدود کردن جست‌وجو، تاریخ دریافت قیمت را به وقت جهانی بنویسید، مثلاً{' '}
              <bdi dir="ltr">2028-02-29</bdi>. دورهٔ پوشش پیشنهادی از روز بعد شروع می‌شود.
            </>
          }
          error={
            invalidDay ? 'تاریخ معتبر را به ترتیب سال، ماه و روز با خط تیره وارد کنید.' : undefined
          }
        >
          {(control) => (
            <input
              {...control}
              className={controlClassName}
              type="text"
              dir="ltr"
              autoComplete="off"
              spellCheck={false}
              placeholder="YYYY-MM-DD"
              value={dayInput}
              disabled={pending}
              onChange={(event) => {
                setDayInput(event.currentTarget.value);
                setDayEdited(true);
                setExact(false);
                setCheckedGroup(undefined);
                setChosenNumber(undefined);
                setValidAttempt(false);
              }}
            />
          )}
        </Field>
      )}
      <Button
        type="button"
        tone="secondary"
        disabled={pending || invalidDay}
        aria-label={label + policyLabel}
        aria-busy={pending && !checkedGroup}
        onClick={() => {
          onStart?.();
          setDayEdited(false);
          setExact(false);
          setCheckedGroup(undefined);
          setChosenNumber(undefined);
          setValidAttempt(false);
          startTransition(() => check(undefined));
        }}
      >
        {pending && !checkedGroup ? 'در حال بررسی وضعیت…' : label}
      </Button>
      {canListSaved && (
        <Button
          type="button"
          tone="secondary"
          disabled={pending || invalidDay}
          aria-busy={pending && checkedGroup === 'saved'}
          aria-label={savedLabel + policyLabel}
          onClick={() => {
            onStart?.();
            setDayEdited(false);
            setExact(false);
            setCheckedGroup('saved');
            setChosenNumber(undefined);
            setValidAttempt(false);
            startTransition(() => check({ savedOnly: true }));
          }}
        >
          {pending && checkedGroup === 'saved' ? 'در حال بررسی رسیدها…' : savedLabel}
        </Button>
      )}
      {pending && checkedGroup && !checkingUnanswered && chosenNumber && (
        <p role="status">در حال بررسی رسید {renewal ? 'تمدید' : 'خرید'} انتخاب‌شده…</p>
      )}
      {pending && checkingUnanswered && (
        <p role="status">
          {checkedGroup === 'inspect'
            ? renewal
              ? 'در حال خواندن شرایط ثبت‌شدهٔ تمدید…'
              : 'در حال خواندن شرایط ثبت‌شدهٔ خرید بیمه…'
            : 'در حال پیگیری ' + unanswered + '…'}
        </p>
      )}
      {(result?.kind === 'CHOICES' || result?.kind === 'SIMULATED') && result.unresolved && (
        <Alert tone="warning">
          یک درخواست {renewal ? 'تمدید' : 'خرید بیمه'} آزمایشی هنوز بی‌پاسخ است. برای آن رسیدی نمایش
          داده نمی‌شود. نتیجهٔ آن مشخص نیست و این رسیدها به معنی صدور بیمه‌نامه یا پرداخت نیستند.
        </Alert>
      )}
      {!reviewedOffer && checkedGroup === 'saved' && isReference(unansweredChoice(result)) && (
        <Button
          type="button"
          tone="secondary"
          disabled={pending}
          aria-label={inspectLabel + policyLabel}
          onClick={() => {
            setCheckedGroup('inspect');
            startTransition(() => check({ inspectPending: true }));
          }}
        >
          {inspectLabel}
        </Button>
      )}
      {result?.kind === 'PENDING_REVIEW' ? (
        !reviewedOffer &&
        checkedGroup === 'inspect' &&
        (result.renewalWindowClosed ? renewal : isReference(result.reference)) && (
          <>
            <Alert tone="warning">
              {result.renewalWindowClosed ? (
                <>
                  بازهٔ تمدید این بیمه‌نامه بسته است. نتیجهٔ تمدید آزمایشی هنوز مشخص نیست و امکان
                  استعلام آن وجود ندارد. می‌توانید رسیدهای ثبت‌شده را بدون استعلام ببینید.
                </>
              ) : (
                <>
                  نتیجهٔ این {renewal ? 'تمدید' : 'خرید بیمهٔ'} آزمایشی هنوز مشخص نیست. این شرایط
                  هنگام درخواست ثبت شده‌اند و ممکن است با پیشنهاد امروز متفاوت باشند. پیش از پیگیری،
                  دورهٔ پوشش و مبالغ را بررسی کنید.
                </>
              )}
            </Alert>
            <div
              className={result.comparedReceipt ? 'grid w-full gap-3 md:grid-cols-2' : undefined}
            >
              {result.comparedReceipt && renderReceipt(result.comparedReceipt)}
              <OfferTerms
                state={result}
                eligibleSamples={SAMPLES}
                samples={samples}
                review={review}
                refresh={refresh}
                renewalHref={renewalHref}
                source={undefined}
                quote={undefined}
                overlapCandidates={undefined}
              />
            </div>
            {!result.renewalWindowClosed && (
              <Button
                type="button"
                disabled={pending}
                aria-label={reconcileLabel + policyLabel}
                onClick={() => {
                  setChosenNumber(undefined);
                  setCheckedGroup('reconcile');
                  startTransition(() => check({ reconcilePending: true }));
                }}
              >
                {reconcileLabel}
              </Button>
            )}
          </>
        )
      ) : result?.kind === 'SIMULATED' ? (
        <>
          {renderReceipt(result)}
          {renewal ? (
            <RenewalComparisonLink href={renewalComparisonHref} isCurrent={isCurrent} />
          ) : onCompareSale ? (
            <SaleComparisonActions
              references={[]}
              choices={[recoveredSaleChoice(result)]}
              samples={samples}
              onCompare={onCompareSale}
            />
          ) : (
            freshSaleComparison
          )}
        </>
      ) : result?.kind === 'CHOICES' ? (
        (!renewal || reviewedOffer || checkedGroup) && (
          <div
            role="group"
            aria-label={renewal ? 'انتخاب رسید تمدید بیمه' : 'انتخاب رسید خرید بیمه'}
            className="flex flex-col items-start gap-2"
          >
            <p className="text-sm text-content-muted">
              {result.choices.length === 1
                ? renewal
                  ? 'یک رسید تمدید آزمایشی برای همین بیمه‌نامه و دوره ثبت شده است. برای دیدن مبالغ اصلی، رسید را انتخاب کنید.'
                  : 'یک رسید خرید آزمایشی برای همین دارایی و دوره ثبت شده است. برای دیدن مبالغ اصلی، رسید را انتخاب کنید.'
                : renewal
                  ? reviewedOffer
                    ? 'چند درخواست تمدید آزمایشی برای همین بیمه‌نامه با شرایط و مبالغ یکسان پیدا شد. درخواست‌ها از قدیمی‌ترین به جدیدترین مرتب شده‌اند. برای دیدن رسید، یکی را انتخاب کنید.'
                    : 'چند رسید تمدید آزمایشی برای همین بیمه‌نامه و دوره پیدا شد. حق بیمه و فرانشیز هر تمدید ممکن است متفاوت باشد. رسیدها از قدیمی‌ترین به جدیدترین مرتب شده‌اند. برای دیدن مبالغ اصلی، یک رسید را انتخاب کنید.'
                  : reviewedOffer
                    ? 'چند خرید آزمایشی با شرایط و مبالغ یکسان پیدا شد. خریدها از قدیمی‌ترین به جدیدترین مرتب شده‌اند. برای دیدن رسید، یکی را انتخاب کنید.'
                    : 'چند خرید آزمایشی برای همین دوره پیدا شد. حق بیمه و فرانشیز هر خرید ممکن است متفاوت باشد. خریدها از قدیمی‌ترین به جدیدترین مرتب شده‌اند. برای دیدن مبالغ اصلی، رسید موردنظر را انتخاب کنید.'}
            </p>
            {result.choices.map((choice, index) => {
              const number = toPersianDigits(String(index + 1));
              return (
                <Button
                  key={choice}
                  type="button"
                  tone="secondary"
                  disabled={pending}
                  onClick={() => {
                    setChosenNumber(number);
                    startTransition(() => check({ choice }));
                  }}
                >
                  نمایش رسید {renewal ? 'تمدید' : 'خرید'} شمارهٔ {number}
                </Button>
              );
            })}
          </div>
        )
      ) : result ? (
        <Alert tone="info">
          {result.kind === 'REFUSED'
            ? reviewMessage(result)
            : {
                UNVERIFIED: checkingUnanswered
                  ? renewal
                    ? 'نتیجهٔ تمدید آزمایشی مشخص نیست. فهرست رسیدهای ذخیره‌شده را دوباره بررسی کنید.'
                    : 'نتیجهٔ خرید آزمایشی مشخص نیست. فهرست رسیدهای ذخیره‌شده را دوباره بررسی کنید.'
                  : !renewal && fromSavedList
                    ? chosenNumber
                      ? 'رسید خرید انتخاب‌شده تأیید نشد. فهرست رسیدهای ذخیره‌شده را دوباره بررسی کنید.'
                      : 'رسید ذخیره‌شده‌ای برای نمایش تأیید نشد. نتیجهٔ خرید آزمایشی مشخص نیست.'
                    : renewal && chosenNumber
                      ? reviewedOffer
                        ? 'رسید تمدید انتخاب‌شده تأیید نشد. برای دیدن فهرست به‌روز، دوباره با همین شرایط پیگیری کنید.'
                        : 'رسید تمدید انتخاب‌شده تأیید نشد. فهرست رسیدهای ذخیره‌شده را دوباره بررسی کنید.'
                      : checkedGroup === 'saved'
                        ? 'رسید ذخیره‌شده‌ای برای نمایش تأیید نشد. نتیجهٔ تمدید آزمایشی مشخص نیست.'
                        : checkedGroup
                          ? reviewedOffer
                            ? 'همهٔ رسیدهای تمدید آزمایشی تأیید نشدند. نتیجهٔ درخواست بی‌پاسخ همچنان مشخص نیست.'
                            : 'فهرست رسیدهای تمدید آزمایشی تأیید نشد. نتیجهٔ تمدید همچنان مشخص نیست.'
                          : unverified,
                EXPIRED: checkingUnanswered
                  ? 'مهلت بررسی شرایط ' +
                    unanswered +
                    ' تمام شده است. فهرست رسیدهای ذخیره‌شده را دوباره بررسی کنید.'
                  : (renewal || fromSavedList) && !reviewedOffer && chosenNumber
                    ? 'مهلت انتخاب این رسید تمام شده است. فهرست رسیدهای ذخیره‌شده را دوباره بررسی کنید.'
                    : 'مهلت پیگیری با این بررسی تمام شده است. پیشنهاد را دوباره بررسی کنید.',
                TERMS_CHANGED:
                  !renewal && checkingUnanswered
                    ? 'شرایط یا مبالغ خرید بیمه تغییر کرده است. فهرست رسیدهای ذخیره‌شده را دوباره بررسی کنید.'
                    : 'شرایط یا مبالغ بیمه‌نامه تغییر کرده است. پیش از پیگیری، شرایط تازه را بررسی کنید.',
                DENIED: renewal
                  ? 'اجازهٔ پیگیری این درخواست تمدید را ندارید.'
                  : 'اجازهٔ پیگیری این درخواست خرید بیمه را ندارید.',
                UNAVAILABLE: unavailable,
              }[result.kind]}
        </Alert>
      ) : null}
      {renewal &&
        !reviewedOffer &&
        !fromSavedList &&
        (response?.kind === 'UNVERIFIED' ||
          (checkedGroup && (response?.kind === 'EXPIRED' || response?.kind === 'UNAVAILABLE'))) && (
          <>
            <p className="text-sm text-content-muted">
              اگر برای همین دوره چند تمدید آزمایشی دارید، حتی پس از تغییر قیمت می‌توانید رسیدهای
              ذخیره‌شده را بررسی کنید. فقط مبلغ ثبت‌شده در رسید انتخابی نمایش داده می‌شود.
            </p>
            <Button
              type="button"
              tone="secondary"
              disabled={pending}
              aria-busy={pending}
              aria-label={'مشاهدهٔ رسیدهای ذخیره‌شدهٔ تمدید' + policyLabel}
              onClick={() => {
                setCheckedGroup('all');
                setChosenNumber(undefined);
                startTransition(() => check({ listPrices: true }));
              }}
            >
              {checkedGroup && pending
                ? 'در حال بررسی رسیدها…'
                : 'مشاهدهٔ رسیدهای ذخیره‌شدهٔ تمدید'}
            </Button>
          </>
        )}
      {renewal &&
        reviewedOffer &&
        isReference(reviewedOffer.reference) &&
        !chosenNumber &&
        response?.kind === 'UNVERIFIED' && (
          <>
            <p className="text-sm text-content-muted">
              اگر چند تمدید آزمایشی با همین شرایط دارید و پاسخ یکی را نگرفته‌اید، وضعیت آن را بدون
              ارسال درخواست تازه بررسی کنید. فهرست کامل رسیدها فقط پس از تأیید همهٔ آن‌ها نمایش داده
              می‌شود.
            </p>
            <Button
              type="button"
              tone="secondary"
              disabled={pending}
              aria-busy={pending}
              aria-label={'پیگیری تمدید بی‌پاسخ' + policyLabel}
              onClick={() => {
                setCheckedGroup('all');
                startTransition(() => check({ reconcile: true }));
              }}
            >
              {checkedGroup === 'all' && pending ? 'در حال پیگیری تمدید…' : 'پیگیری تمدید بی‌پاسخ'}
            </Button>
          </>
        )}
      {!renewal &&
        isReference(review.recoveryKey) &&
        (result?.kind === 'UNVERIFIED' ||
          (exact && (pending || result?.kind === 'UNAVAILABLE'))) && (
          <>
            <p className="text-sm text-content-muted">
              اگر چند خرید با شرایط یکسان دارید، شناسهٔ پیگیری خرید موردنظر را وارد کنید. فقط همان
              درخواست با مبالغ و دورهٔ اصلی خودش بررسی می‌شود.
            </p>
            <ReceiptReferenceField
              label="شناسهٔ پیگیری خرید موردنظر"
              input={attemptInput}
              onChange={() => setValidAttempt(isReference(attemptInput.current?.value))}
              disabled={pending}
            />
            <Button
              type="button"
              tone="secondary"
              disabled={pending || !validAttempt}
              onClick={() => {
                const reference = attemptInput.current?.value;
                if (!isReference(reference)) return;
                setExact(true);
                setCheckedGroup(undefined);
                setChosenNumber(undefined);
                startTransition(() => check(reference));
              }}
            >
              پیگیری فقط همین درخواست خرید
            </Button>
          </>
        )}
      {onReturn && result && (
        <Button type="button" tone="secondary" onClick={onReturn}>
          بازگشت به بررسی بیمه
        </Button>
      )}
    </div>
  );
  if (!compact) return lookup;
  return (
    <details
      dir="rtl"
      className="min-w-0 rounded-lg border border-border p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">رسید خرید قبلی بیمه را ندارم</summary>
      {open && lookup}
    </details>
  );
}

function knownReceiptLabel(review: ReceiptScope): string {
  return review.renewalPolicyId === null
    ? 'پیگیری رسید خرید بیمهٔ جدید با شناسه'
    : 'پیگیری رسید تمدید با شناسه';
}

function RenewalRecordLink({ href }: { href: string | undefined }): ReactElement | null {
  if (!href) return null;
  return (
    <a href={href} className="self-start underline underline-offset-4">
      مشاهدهٔ سابقهٔ بیمه‌نامهٔ فعلی
    </a>
  );
}

function RenewalComparisonLink({
  href,
  isCurrent,
}: {
  href: string | undefined;
  isCurrent?: () => boolean;
}): ReactElement | null {
  if (!href) return null;
  return (
    <a
      className="self-start font-medium underline underline-offset-4"
      href={href}
      onClick={(event) => {
        if (isCurrent && !isCurrent()) event.preventDefault();
      }}
    >
      مقایسهٔ تازهٔ پیشنهادهای تمدید
    </a>
  );
}

type KnownReceiptResult = RecoveredReceipt | { kind: 'TERMS_CHANGED' } | string | null;

function KnownReceipt({
  review,
  recoveryKey,
  samples,
  refresh,
  renewalHref,
  renewalComparisonHref,
  saleContext,
  renewalContext,
  freshSaleComparison,
  slot,
  references,
  pendingReference = '',
  policyLabel,
  onBack,
  saveReceipt,
}: ReceiptViewProps &
  ReceiptRecoveryActions & {
    recoveryKey: string | undefined;
    slot: string;
    references: string[];
    pendingReference?: string;
    freshSaleComparison?: ReactElement | null;
    policyLabel: string;
  }): ReactElement {
  const input = useRef<HTMLInputElement>(null);
  const [edited, setEdited] = useState(false);
  const isActive = useReceiptScopeActive();
  const renewal = review.renewalPolicyId !== null;
  const fieldLabel = renewal ? 'شناسهٔ پیگیری تمدید' : 'شناسهٔ پیگیری خرید بیمهٔ جدید';
  const [savedOnly, setSavedOnly] = useState(false);
  const savedOnlyId = useId();
  const savedOnlyLabel = 'فقط رسید ذخیره‌شدهٔ همین درخواست را نمایش بده';
  const [result, check, pending] = useActionState<KnownReceiptResult, string>(
    async (_, reference) => {
      if (!isReference(reference)) return fieldLabel + ' معتبر نیست.';
      if (
        ((!renewal && !savedOnly) || pendingReference) &&
        (reference === pendingReference || references.includes(reference))
      )
        return renewal
          ? 'شناسهٔ تمدید دیگری را وارد کنید که در فهرست رسیدها نیست.'
          : 'شناسهٔ خرید دیگری را وارد کنید که در فهرست رسیدها نیست.';
      // Looking up status alone must never replace saved receipts or resolve a pending request.
      const current = (): boolean =>
        isActive() && matchesReceiptList(slot, references, pendingReference);
      if ((renewal && !review.renewalPolicyId) || !current()) return null;
      if (savedOnly) {
        const target = review.renewalPolicyId ?? recoveryKey;
        if (!target || (!renewal && !isReference(target))) return RECEIPT_RETRY_MESSAGE;
        const form = new FormData();
        form.set(CSRF_FIELD, review.csrfToken);
        try {
          const read = renewal ? submitReviewedRenewalRecovery : submitReviewedNewSaleRecovery;
          const saved = await read(review.assetId, target, reference, form, 'SAVED');
          if (!current()) return null;
          if (saved.kind === 'SIMULATED') return { reference, receipt: saved };
          if (saved.kind === 'REFUSED') return reviewMessage(saved);
          if (saved.kind === 'TERMS_CHANGED') return { kind: 'TERMS_CHANGED' };
          if (saved.kind === 'CHOICES' || saved.kind === 'PENDING_REVIEW')
            return RECEIPT_RETRY_MESSAGE;
          return {
            UNVERIFIED: renewal
              ? 'رسید ذخیره‌شده برای این شناسه تأیید نشد. نتیجهٔ تمدید مشخص نیست.'
              : 'رسید ذخیره‌شده برای این شناسه تأیید نشد. نتیجهٔ خرید آزمایشی مشخص نیست.',
            EXPIRED: renewal
              ? 'مهلت نمایش این رسید تمدید پایان یافته است.'
              : 'مهلت نمایش این رسید خرید بیمه پایان یافته است.',
            DENIED: renewal
              ? 'اجازهٔ پیگیری این درخواست تمدید را ندارید.'
              : 'اجازهٔ پیگیری این درخواست خرید بیمه را ندارید.',
            UNAVAILABLE: RECEIPT_RETRY_MESSAGE,
          }[saved.kind];
        } catch {
          return current() ? RECEIPT_RETRY_MESSAGE : null;
        }
      }
      const status = await readReceiptStatus(review, reference);
      if (!current()) return null;
      if (status?.kind === 'SIMULATED') return { reference, receipt: status };
      if (status?.kind === 'STATUS_TERMS_CHANGED') {
        if (pendingReference) return reviewMessage(status);
        return status.confirmation === reference
          ? { kind: 'TERMS_CHANGED' }
          : RECEIPT_RETRY_MESSAGE;
      }
      if (status?.kind === 'REFUSED') return reviewMessage(status);
      if (!renewal && status?.kind === 'UNVERIFIED')
        return 'پاسخ شبیه‌ساز تأیید نشد. نتیجهٔ خرید آزمایشی مشخص نیست.';
      if (!renewal && status && isTransientStatus(status))
        return 'نتیجهٔ شبیه‌سازی خرید بیمهٔ جدید هنوز مشخص نیست. کمی بعد وضعیت همین درخواست را دوباره بررسی کنید.';
      return status?.kind === 'UNAVAILABLE' || status?.kind === 'CHANGED'
        ? RECEIPT_UNAVAILABLE_MESSAGE
        : RECEIPT_RETRY_MESSAGE;
    },
    null,
  );
  return (
    <div dir="rtl" aria-live="polite" className="flex flex-col items-start gap-2">
      {pendingReference && (
        <p className="text-sm">
          {renewal
            ? 'این بررسی فقط مربوط به تمدید آزمایشی قبلی است.'
            : 'این بررسی فقط مربوط به خرید آزمایشی قبلی است.'}{' '}
          نتیجهٔ درخواست در انتظار هنوز مشخص نیست.
        </p>
      )}
      {result && typeof result !== 'string' && 'receipt' in result ? (
        <ReadOnlyReceiptList
          review={review}
          samples={samples}
          refresh={refresh}
          renewalHref={renewalHref}
          renewalComparisonHref={renewalComparisonHref}
          slot={slot}
          references={references}
          pendingReference={pendingReference}
          policyLabel={policyLabel}
          recovered={{
            ...result,
            onBack,
            saveReceipt:
              pending || SIGNED_PAYLOAD_PATTERN.test(result.reference) ? undefined : saveReceipt,
            saleContext: pending ? undefined : saleContext,
            renewalContext: pending ? undefined : renewalContext,
          }}
        />
      ) : (
        <form
          className="flex flex-col items-start gap-2"
          aria-label={knownReceiptLabel(review) + policyLabel}
          onSubmit={(event) => {
            event.preventDefault();
            const reference = input.current?.value ?? '';
            if (pending) return;
            setEdited(false);
            startTransition(() => check(reference));
          }}
        >
          <p className="text-sm text-content-muted">
            {renewal
              ? 'شناسهٔ درخواست قبلی همین بیمه‌نامه را وارد کنید. فقط وضعیت بررسی می‌شود و درخواست تازه‌ای برای تمدید، صدور یا پرداخت ارسال نمی‌شود.'
              : 'شناسهٔ درخواست قبلی خرید بیمه برای همین دارایی را وارد کنید. فقط وضعیت بررسی می‌شود و درخواست تازه‌ای برای خرید، صدور یا پرداخت ارسال نمی‌شود.'}
          </p>
          <ReceiptReferenceField
            label={fieldLabel}
            input={input}
            onChange={() => setEdited(true)}
            disabled={pending}
          />
          {(renewal || isReference(recoveryKey)) && (
            <label htmlFor={savedOnlyId} className="flex items-center gap-2 text-sm">
              <input
                id={savedOnlyId}
                aria-label={savedOnlyLabel}
                type="checkbox"
                checked={savedOnly}
                disabled={pending}
                onChange={(event) => {
                  setEdited(true);
                  setSavedOnly(event.currentTarget.checked);
                }}
              />
              {savedOnlyLabel}
            </label>
          )}
          {!pending && !edited && result && (
            <>
              <Alert tone="info">
                {typeof result === 'string' ? result : STATUS_TERMS_CHANGED_MESSAGE}
              </Alert>
              {typeof result !== 'string' &&
                (renewal ? (
                  <RenewalComparisonLink href={renewalComparisonHref} />
                ) : (
                  freshSaleComparison
                ))}
            </>
          )}
          <Button type="submit" tone="secondary" disabled={pending} aria-busy={pending}>
            {pending ? 'در حال بررسی وضعیت…' : 'بررسی وضعیت رسید'}
          </Button>
        </form>
      )}
      <Button type="button" tone="secondary" onClick={onBack}>
        {pendingReference
          ? 'بازگشت به درخواست در انتظار'
          : renewal && references.length === 0
            ? 'بازگشت به پیگیری تمدید'
            : 'بازگشت به رسیدهای ذخیره‌شده'}
      </Button>
    </div>
  );
}

type HistoryProps = RenewalLinks & {
  allowPending: boolean;
  emptyMessage?: string;
  refresh?: ReceiptRefresh | undefined;
  review: ReceiptScope;
  recoveryKey: string;
  policyNumber?: string;
  source?: Preview['current'];
  samples: Labels;
  newSale?: Quote | undefined;
  saleComparisonHref?: string | undefined;
  overlapCandidates?: ReviewProps['overlapCandidates'];
};

export function HistoryReceipt(props: HistoryProps): ReactElement | null {
  const { assetId, renewalPolicyId, csrfToken } = props.review;
  const slot = recoverySlot(props.recoveryKey);
  const references = useSavedReferences(slot);
  const pendingSlot = props.allowPending ? slot : undefined;
  const pendingReference = useSyncExternalStore(
    pendingSlot ? subscribeToReceipts : subscribe,
    () => pendingSnapshot(pendingSlot),
    () => null,
  );
  // With no new-sale comparison, the asset's history is the only recovery surface.
  const canFindReceipt =
    props.allowPending &&
    (renewalPolicyId !== null || (!props.newSale && isReference(props.recoveryKey)));
  // An empty history allows manual recovery. A null snapshot can hide a pending request.
  const canEnterReference =
    isReference(props.recoveryKey) &&
    references !== null &&
    (renewalPolicyId !== null || props.allowPending);
  if (!references && !pendingReference && !props.emptyMessage && !canFindReceipt) return null;
  return (
    <ReceiptHistory
      key={JSON.stringify([props.recoveryKey, assetId, renewalPolicyId, csrfToken])}
      {...props}
      canFindReceipt={canFindReceipt}
      canEnterReference={canEnterReference}
      references={references ?? []}
      pendingReference={pendingReference}
    />
  );
}

type ReceiptHistoryProps = HistoryProps & {
  canFindReceipt: boolean;
  canEnterReference: boolean;
  references: string[];
  pendingReference: string | null;
};

type SavedReceiptStatus = SavedReceipt | 'RETRY' | 'CHANGED' | 'UNAVAILABLE' | 'UNVERIFIED';
type ReceiptStatusBatch = {
  historyKey: string;
  statuses: ReadonlyMap<string, SavedReceiptStatus>;
  pending: boolean;
  opening?: string;
  refused?: Extract<InsuranceReviewState, { kind: 'REFUSED' }>;
};

function confirmedReceipts(lookup: ReceiptLookup | null): Map<string, SavedReceiptStatus> {
  const statuses = new Map<string, SavedReceiptStatus>();
  if (lookup?.kind === 'SINGLE' && lookup.result.kind === 'SIMULATED')
    statuses.set(lookup.reference, lookup.result);
  if (lookup?.kind === 'PARTIAL') statuses.set(lookup.verified, lookup.receipt);
  if (lookup?.kind === 'PAIR') {
    statuses.set(lookup.references[0], lookup.receipts[0]);
    statuses.set(lookup.references[1], lookup.receipts[1]);
  }
  return statuses;
}

function savedReceiptStatus(
  result: InsuranceReviewState | undefined,
  reference: string,
): SavedReceiptStatus {
  if (!result || canRetryReceipt(result, reference)) return 'RETRY';
  if (result.kind === 'SIMULATED') return result;
  if (result.kind === 'STATUS_TERMS_CHANGED' && result.confirmation === reference) return 'CHANGED';
  if (result.kind === 'UNAVAILABLE' || result.kind === 'CHANGED') return 'UNAVAILABLE';
  return 'UNVERIFIED';
}

function ReceiptStatusSummary({
  status,
  samples,
  renewal,
}: {
  status: SavedReceiptStatus;
  samples: Labels;
  renewal: boolean;
}): ReactElement {
  if (status === 'RETRY') return <p>{RECEIPT_RETRY_MESSAGE}</p>;
  if (status === 'CHANGED')
    return <p>{renewal ? RENEWAL_CHANGED_MESSAGE : STATUS_TERMS_CHANGED_MESSAGE}</p>;
  if (status === 'UNAVAILABLE') return <p>{RECEIPT_UNAVAILABLE_MESSAGE}</p>;
  if (status === 'UNVERIFIED') return <p>وضعیت این رسید تأیید نشد.</p>;
  return (
    <div className="flex flex-col gap-1">
      <p className="font-medium">رسید شبیه‌سازی {samples[status.sample]} تأیید شد.</p>
      <p>
        <CoveragePeriod period={status.window} />
      </p>
      <p>
        حق بیمهٔ نمونه {formatMoney(status.offer.premiumMinor)}، فرانشیز نمونه{' '}
        {formatMoney(status.offer.deductibleMinor)}
      </p>
    </div>
  );
}

function ReceiptHistory(props: ReceiptHistoryProps): ReactElement {
  const [enterReference, setEnterReference] = useState(false);
  const { renewalHref, renewalComparisonHref } = validatedRenewalLinks(props);
  // Keep the manual lookup open, but discard status results on a change of
  // source or eligibility. A new comparison UUID alone does not change policy.
  return (
    <ReceiptHistoryContent
      key={JSON.stringify([renewalHref, !!renewalComparisonHref])}
      {...props}
      renewalHref={renewalHref}
      renewalComparisonHref={renewalComparisonHref}
      enterReference={enterReference}
      setEnterReference={setEnterReference}
    />
  );
}

function ReceiptHistoryContent({
  review,
  canFindReceipt,
  canEnterReference,
  enterReference,
  setEnterReference,
  refresh,
  emptyMessage,
  recoveryKey,
  policyNumber,
  renewalHref,
  renewalComparisonHref,
  source,
  samples,
  newSale,
  saleComparisonHref,
  overlapCandidates,
  references,
  pendingReference,
}: ReceiptHistoryProps & {
  enterReference: boolean;
  setEnterReference: (enter: boolean) => void;
}): ReactElement | null {
  const slot = recoverySlot(recoveryKey);
  const [limits, setLimits] = useState(EMPTY_LIMITS);
  if (limits.fromPolicy && limits.premium !== source?.premiumMinor) {
    setLimits({ premium: '', deductible: limits.deductible });
  }
  const renewal = review.renewalPolicyId !== null;
  const receiptKind = receiptKindLabel(renewal);
  const label = 'نمایش رسید شبیه‌سازی ' + receiptKind;
  const isActive = useReceiptScopeActive();
  const historyVersion = useRef(0);
  const historyKey = JSON.stringify([pendingReference, references]);
  useLayoutEffect(() => {
    // Removing and restoring the same reference must still invalidate in-flight checks.
    historyVersion.current += 1;
  }, [historyKey]);
  // Keep bulk reads outside React's shared transition queue so a slow previous
  // asset or policy cannot delay the current history's status results.
  const [batch, setBatch] = useState<ReceiptStatusBatch | null>(null);
  if (batch && batch.historyKey !== historyKey) setBatch(null);
  const renewalBatch = renewal && batch && !batch.refused ? batch : null;
  type HistoryLookup = ReceiptLookup & { historyKey: string };
  const [lookup, check, checking] = useActionState<HistoryLookup | null, ReceiptSelection>(
    async (previous, selection) => {
      if (!selection || !isActive()) return null;
      const version = historyVersion.current;
      const current = (): boolean =>
        isActive() && version === historyVersion.current && matchesReceiptList(slot, references);
      if (selection !== 'RETRY_MISSING' && selection.length === 1) {
        const [reference] = selection;
        const source = reference === pendingReference ? 'PENDING' : 'SAVED';
        const next = source === 'SAVED' && renewalBatch ? new Map(renewalBatch.statuses) : null;
        const result = await reopenReceipt(
          review,
          slot,
          reference,
          next ? current : isActive,
          source,
          (response) => next?.set(reference, savedReceiptStatus(response, reference)),
        );
        if (next) {
          if (!isActive()) return null;
          // Expiry removes the reference itself. Keep its notice without restoring the old list.
          if (result.kind === 'RECEIPT_UNAVAILABLE' || result.kind === 'REFUSED') {
            setBatch(null);
          } else {
            if (version !== historyVersion.current) return null;
            if (!matchesReceiptList(slot, references)) {
              setBatch(null);
              return null;
            }
            setBatch({ historyKey, statuses: next, pending: false });
          }
        }
        // A successful pending lookup just promoted this reference into saved history.
        const verifiedHistory =
          source === 'PENDING' && result.kind === 'SIMULATED'
            ? JSON.stringify([null, receiptReferences(receiptSnapshot(slot))])
            : historyKey;
        return { kind: 'SINGLE', reference, result, historyKey: verifiedHistory };
      }
      const compared = await compareReceipts(selection, previous, async (reference) => {
        if (!references.includes(reference) || !current()) return null;
        const result = await reopenReceipt(review, slot, reference, current);
        return result.kind === 'RECEIPT_UNAVAILABLE' || current() ? result : null;
      });
      return compared && { ...compared, historyKey };
    },
    null,
  );
  const pending = checking || !!batch?.pending;
  const [savedReference, setSavedReference] = useState<string>();
  if (savedReference && (enterReference || pending || savedReference !== references[0])) {
    setSavedReference(undefined);
  }
  const statuses =
    batch?.statuses ?? confirmedReceipts(lookup?.historyKey === historyKey ? lookup : null);
  const outstanding = references.filter(
    (ref) => !statuses.has(ref) || statuses.get(ref) === 'RETRY',
  );
  async function refreshReceipts(): Promise<void> {
    if (
      pending ||
      pendingReference ||
      batch?.refused ||
      !outstanding.length ||
      !isActive() ||
      !matchesReceiptList(slot, references)
    )
      return;
    const version = historyVersion.current;
    if (lookup) startTransition(() => check(null));
    setBatch({ historyKey, statuses, pending: true });
    const next = new Map(statuses);
    // receiptReferences caps and deduplicates this list. Stop serial reads on
    // scope change or refusal, without ever mutating saved references.
    for (const reference of outstanding) {
      const result = await readReceiptStatus(review, reference);
      if (!isActive() || version !== historyVersion.current) return;
      if (!matchesReceiptList(slot, references)) {
        setBatch(null);
        return;
      }
      if (result?.kind === 'REFUSED') {
        setBatch({ historyKey, pending: false, statuses: new Map(), refused: result });
        return;
      }
      next.set(reference, savedReceiptStatus(result, reference));
    }
    setBatch({ historyKey, statuses: next, pending: false });
  }
  // Both live comparisons and reopen links identify receipts by their position in this history.
  const sameHistory = (!newSale && !saleComparisonHref) || lookup?.historyKey === historyKey;
  const single = !pending && lookup?.kind === 'SINGLE' ? lookup : null;
  const opened =
    sameHistory && single?.result.kind === 'SIMULATED' && references.includes(single.reference)
      ? single.reference
      : null;
  const pair = !pending && lookup?.kind !== 'SINGLE' ? lookup : null;
  const comparison =
    sameHistory && pair?.references.every((ref) => references.includes(ref)) ? pair : null;
  const removed =
    (single?.result.kind === 'SIMULATED' && opened === null) ||
    (single?.result.kind === 'RENEWAL_CHANGED' && !references.includes(single.reference)) ||
    (pair !== null && comparison === null);
  useLayoutEffect(() => {
    // Restoring a removed reference in session storage must require a fresh status check.
    if (removed) startTransition(() => check(null));
  }, [removed, check]);
  const unavailable = single?.result.kind === 'RECEIPT_UNAVAILABLE';
  const policyLabel = policyNumber ? ' برای بیمه‌نامهٔ ' + policyNumber : '';
  if (pendingReference) {
    const result = single?.reference === pendingReference ? single.result : undefined;
    const label = renewal
      ? 'پیگیری وضعیت شبیه‌سازی تمدید'
      : 'پیگیری وضعیت شبیه‌سازی خرید بیمهٔ جدید';
    const unknown = renewal
      ? 'نتیجهٔ شبیه‌سازی تمدید مشخص نیست. فقط وضعیت همان درخواست بررسی می‌شود.'
      : 'نتیجهٔ شبیه‌سازی خرید بیمهٔ جدید مشخص نیست. فقط وضعیت همان درخواست بررسی می‌شود.';
    return (
      <div dir="rtl" aria-live="polite" className="flex flex-col items-start gap-2">
        <Alert tone="info">
          {result?.kind === 'REFUSED'
            ? reviewMessage({
                kind: 'STATUS_REFUSED',
                reason: result.reason,
                confirmation: pendingReference,
              })
            : result?.kind === 'STORAGE_FAILED'
              ? reviewMessage(result)
              : result
                ? RECEIPT_RETRY_MESSAGE
                : unknown}
        </Alert>
        <Button
          type="button"
          tone="secondary"
          disabled={pending}
          aria-label={label + policyLabel}
          onClick={() => startTransition(() => check([pendingReference]))}
        >
          {pending ? 'در حال بررسی وضعیت…' : label}
        </Button>
        {result?.kind === 'RECEIPT_RETRY' && result.statusRetry && isReference(recoveryKey) && (
          <EarlierReceipts
            review={review}
            recoveryKey={recoveryKey}
            refresh={refresh}
            samples={samples}
            renewalHref={renewalHref}
            slot={slot}
            pendingReference={pendingReference}
            policyLabel={policyLabel}
          />
        )}
      </div>
    );
  }
  const empty = !references.length && !unavailable;
  const saleContext =
    !renewal && (newSale || saleComparisonHref)
      ? { recoveryKey, quote: newSale, comparisonHref: saleComparisonHref }
      : undefined;
  if (empty && !canFindReceipt && !canEnterReference)
    return emptyMessage ? <Alert tone="info">{emptyMessage}</Alert> : null;
  const offerBothLookups = renewal && empty && canFindReceipt && canEnterReference;
  function saveReceipt(reference: string, replace?: string): boolean {
    if (!isActive()) return false;
    if (!storeRecoveredReceipt(slot, references, reference, replace)) return false;
    setSavedReference(reference);
    setEnterReference(false);
    window.dispatchEvent(new Event(RECEIPT_CHANGE));
    return true;
  }
  const saleNavigation = saleContext?.comparisonHref
    ? { href: saleContext.comparisonHref, recoveryKey, references }
    : null;
  const freshSaleComparison = saleNavigation && <FreshSaleComparison {...saleNavigation} />;
  const renewalContext =
    renewal && source && renewalComparisonHref && matchesReceiptScope(review, refresh)
      ? { recoveryKey, current: source }
      : undefined;
  let manualLookup: ReactElement | null = null;
  if (canEnterReference && enterReference) {
    manualLookup = (
      <KnownReceipt
        key={JSON.stringify([historyKey, renewalComparisonHref, renewalContext])}
        review={review}
        recoveryKey={recoveryKey}
        saleContext={saleContext}
        renewalContext={renewalContext}
        freshSaleComparison={freshSaleComparison}
        refresh={refresh}
        renewalHref={renewalHref}
        renewalComparisonHref={renewalComparisonHref}
        samples={samples}
        slot={slot}
        references={references}
        policyLabel={policyLabel}
        saveReceipt={matchesReceiptScope(review, refresh) ? saveReceipt : undefined}
        onBack={() => setEnterReference(false)}
      />
    );
    if (!offerBothLookups) return manualLookup;
  }
  const isCurrent = (): boolean => isActive() && matchesReceiptList(slot, references);
  const changedStatusComparison = renewal
    ? !pending &&
      matchesReceiptScope(review, refresh) && (
        <RenewalComparisonLink href={renewalComparisonHref} isCurrent={isCurrent} />
      )
    : freshSaleComparison;
  return (
    <div dir="rtl" aria-live="polite" className="flex flex-col items-start gap-2">
      {savedReference && (
        <Alert tone="info">
          {renewal
            ? 'شناسهٔ تمدید آزمایشی در این زبانه ذخیره شد.'
            : 'شناسهٔ خرید آزمایشی بیمهٔ جدید در این زبانه ذخیره شد.'}
        </Alert>
      )}
      {empty && !manualLookup && emptyMessage && <Alert tone="info">{emptyMessage}</Alert>}
      {empty && !manualLookup && canFindReceipt && (
        <LostReceipt
          review={{ ...review, recoveryKey }}
          samples={samples}
          refresh={refresh}
          renewalHref={renewalHref}
          renewalComparisonHref={renewalComparisonHref}
          isCurrent={isCurrent}
          overlapCandidates={overlapCandidates}
          freshSaleComparison={freshSaleComparison}
          policyLabel={policyLabel}
        />
      )}
      {unavailable && <Alert tone="info">{RECEIPT_UNAVAILABLE_MESSAGE}</Alert>}
      {comparison && (
        <ReceiptPairResult
          comparison={comparison}
          saleContext={saleContext}
          renewalContext={renewalContext}
          slot={slot}
          references={references}
          review={review}
          refresh={refresh}
          samples={samples}
          renewalHref={renewalHref}
          renewalComparisonHref={renewalComparisonHref}
          check={check}
          policyLabel={policyLabel}
        />
      )}
      {references.length > 1 && <p>رسیدهای این زبانه از تازه‌ترین به قدیمی‌ترین</p>}
      {references.length > 1 && outstanding.length > 0 && !batch?.refused && (
        <Button
          type="button"
          tone="secondary"
          disabled={pending}
          aria-busy={batch?.pending}
          onClick={() => void refreshReceipts()}
        >
          {batch?.pending
            ? 'در حال بررسی وضعیت رسیدهای ' + receiptKind + '…'
            : batch
              ? 'بررسی دوبارهٔ رسیدهای ناموفق ' + receiptKind
              : 'بررسی وضعیت رسیدهای باقی‌ماندهٔ ' + receiptKind}
          {policyLabel} ({toPersianDigits(String(outstanding.length))})
        </Button>
      )}
      {batch?.refused && <Alert tone="info">{reviewMessage(batch.refused)}</Alert>}
      {batch && !batch.refused && (
        <Alert tone="info">
          این بررسی فقط برای نمایش وضعیت شبیه‌سازی است. هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد
          و پوششی ایجاد نشد.
          {renewal && ' بیمه‌نامهٔ فعلی تمدید نشد.'}
        </Alert>
      )}
      {references.length > 1 && !opened && !pending && !comparison && (
        <p>برای مقایسه، ابتدا یکی از رسیدها را باز کنید.</p>
      )}
      {references.map((reference, index) => {
        const number = toPersianDigits(String(index + 1));
        const title = references.length > 1 ? label + ' شمارهٔ ' + number : label;
        const result = !removed && single?.reference === reference ? single.result : undefined;
        const status = !result && batch?.opening !== reference && batch?.statuses.get(reference);
        const compare = 'مقایسه با رسید شمارهٔ ' + number;
        return (
          <div key={reference} className="flex min-w-0 max-w-full flex-col items-start gap-2">
            {status && (
              <div role="group" aria-label={'وضعیت رسید شمارهٔ ' + number + policyLabel}>
                <p className="font-medium">وضعیت رسید شمارهٔ {number}</p>
                <ReceiptStatusSummary status={status} samples={samples} renewal={renewal} />
                {status === 'CHANGED' && changedStatusComparison}
              </div>
            )}
            {result?.kind === 'SIMULATED' ? (
              <>
                <OfferTerms
                  state={result}
                  eligibleSamples={SAMPLES}
                  samples={samples}
                  review={review}
                  refresh={refresh}
                  renewalHref={renewalHref}
                  source={source}
                  quote={renewal ? undefined : newSale}
                  overlapCandidates={overlapCandidates}
                />
                <ReceiptCeilings
                  renewal={renewal}
                  offer={result.offer}
                  limits={limits}
                  onChange={setLimits}
                  recordedPremium={source?.premiumMinor ?? null}
                />
                {saleNavigation && (
                  <FreshSaleComparison
                    {...saleNavigation}
                    saved={{
                      selection: [reference],
                      choices: [{ receipt: result, label: 'انتخاب رسید شمارهٔ ' + number }],
                      samples,
                    }}
                  />
                )}
              </>
            ) : (
              <>
                <Button
                  type="button"
                  tone="secondary"
                  disabled={pending}
                  onClick={() => {
                    setBatch(renewalBatch ? { ...renewalBatch, opening: reference } : null);
                    startTransition(() => check([reference]));
                  }}
                  aria-label={title + policyLabel}
                >
                  {title}
                </Button>
                {opened && (
                  <Button
                    type="button"
                    tone="secondary"
                    onClick={() => {
                      setBatch(null);
                      startTransition(() => check([opened, reference]));
                    }}
                    aria-label={compare + policyLabel}
                  >
                    {compare}
                  </Button>
                )}
              </>
            )}
            {result?.kind === 'RECEIPT_RETRY' && <Alert tone="info">{RECEIPT_RETRY_MESSAGE}</Alert>}
            {result?.kind === 'RENEWAL_CHANGED' && (
              <>
                <Alert tone="info">تأیید رسید فعلاً ممکن نیست. {RENEWAL_CHANGED_MESSAGE}</Alert>
                <RenewalComparisonLink href={renewalComparisonHref} />
              </>
            )}
            {result?.kind === 'REFUSED' && <Alert tone="info">{reviewMessage(result)}</Alert>}
          </div>
        );
      })}
      {offerBothLookups ? (
        <details
          className="min-w-0 rounded-lg border border-border p-3 text-sm"
          open={enterReference}
          onToggle={(event) => setEnterReference(event.currentTarget.open)}
        >
          <summary className="cursor-pointer font-medium">
            {knownReceiptLabel(review)}
            {policyLabel}
          </summary>
          {manualLookup}
        </details>
      ) : (
        canEnterReference && (
          <Button
            type="button"
            tone="secondary"
            disabled={pending}
            aria-label={knownReceiptLabel(review) + policyLabel}
            onClick={() => {
              if (renewalBatch) setBatch(null);
              setEnterReference(true);
              startTransition(() => check(null));
            }}
          >
            {knownReceiptLabel(review)}
          </Button>
        )
      )}
      {pending && <p>در حال بررسی رسید…</p>}
    </div>
  );
}

type RenewalReceiptChoice = {
  reference: string;
  references: string[];
  preview: Preview;
};
type OfferReviewState = LocalState & { renewalReceipt?: RenewalReceiptChoice };

async function submitWithRecovery(
  review: InsuranceReviewForm,
  slot: string | undefined,
  isActive: () => boolean,
  {
    expectedQuote,
    newSale,
    selectedSale,
  }: { expectedQuote: Quote | undefined; newSale: Quote | undefined; selectedSale: boolean },
  refreshOffers: RefreshOffers,
  previous: OfferReviewState,
  form: FormData | RenewalReceiptChoice,
): Promise<OfferReviewState> {
  if ('references' in form) {
    if (
      !slot ||
      !review.renewalPolicyId ||
      (previous.kind !== 'SAVED_RECEIPT' && previous.kind !== 'RECEIPT_RETRY') ||
      !form.references.includes(form.reference)
    )
      return { kind: 'RECEIPT_UNAVAILABLE' };
    // Keep ordinals tied to the list the operator saw, including across a slow status read.
    const current = (): boolean => isActive() && checkComparisonHistory(slot, form.references);
    const result = await reopenReceipt(review, slot, form.reference, current);
    return result.kind === 'SIMULATED' ||
      result.kind === 'RECEIPT_RETRY' ||
      result.kind === 'RENEWAL_CHANGED'
      ? { ...result, renewalReceipt: form }
      : result;
  }
  const submit = () =>
    submitInsuranceReview(review.assetId, review.renewalPolicyId, { kind: 'IDLE' }, form);
  const sending = form.has(SUBMISSION_FIELD);
  const retry = previous.kind === 'SALE_STORAGE_FAILED' ? previous : undefined;
  if (retry) {
    if (
      !slot ||
      !isActive() ||
      review.renewalPolicyId !== null ||
      form.get(BASELINE_FIELD) !== retry.saleReview.baseline ||
      form.getAll(BASELINE_FIELD).length !== 1 ||
      Array.from(form.keys()).some((key) => key !== CSRF_FIELD && key !== BASELINE_FIELD)
    )
      return previous;
    // A write can succeed even when its verification read throws. Retire
    // only that exact undispatched reference. A different request always wins.
    if (retry.unverifiedWrite) {
      try {
        finishPending(slot, retry.unverifiedWrite, false);
      } catch {
        return { ...retry, reviewFailed: false };
      }
    }
    const current = restore(slot);
    if (current.kind === 'RETRY' && current.confirmation !== retry.unverifiedWrite) return current;
    if (
      current.kind === 'STORAGE_FAILED' ||
      current.kind === 'RETRY' ||
      !canStoreSaleReference(slot, retry.referenceLength)
    )
      return { ...retry, reviewFailed: false };
  }
  if (form.has(BASELINE_FIELD)) {
    // A baseline only reads terms. Never carry a previous confirmation into a retry.
    const baseline = form.get(BASELINE_FIELD);
    const restart = previous.kind === 'CHANGED';
    const sample = retry
      ? retry.previousTerms.sample
      : restart
        ? previous.restartToken === baseline && previous.repricing?.sample
        : SAMPLES.find((id) => review.tokens[id] === baseline);
    if (
      !sample ||
      typeof baseline !== 'string' ||
      form.getAll(BASELINE_FIELD).length !== 1 ||
      sending ||
      form.has(NEW_SALE_STATUS_FIELD) ||
      form.has(RENEWAL_STATUS_FIELD)
    )
      return { kind: 'UNAVAILABLE' };
    // Repricing alone is not consent. Remember the new terms only once the
    // buyer asks to review them using the replacement baseline.
    const selection = retry
      ? retry.saleReview.selection
      : restart
        ? previous.restartSelection
        : selectionHints(review)?.[sample];
    const draft = retry
      ? retry.saleReview.draft
      : restart
        ? previous.restartDraft
        : review.saleDrafts?.[sample];
    if (isActive()) rememberSelection(slot, review, selection, draft);
    try {
      const result = retry
        ? await submitInsuranceReview(review.assetId, null, { kind: 'IDLE' }, form, 'REVIEW_SALE')
        : await submit();
      if (retry) {
        if (!isActive()) return previous;
        const current = restore(slot);
        if (current.kind === 'RETRY') return current;
        if (current.kind === 'STORAGE_FAILED') return previous;
      }
      if (
        isActive() &&
        ((result.kind === 'CHANGED' && !(draft && result.repricing?.sample === sample)) ||
          result.kind === 'REFUSED')
      )
        rememberSelection(slot, review, undefined);
      if (result.kind === 'REVIEWED' && result.sample === sample) {
        // Check the period and amounts actually chosen, including an explicit
        // restart at the new price while the original comparison stays visible.
        const repriced = restart && previous.repricing;
        const exact = retry
          ? sameCoverageWindow(retry.previousTerms.window, result.window) &&
            sameAmounts(retry.previousTerms.offer, result.offer)
          : !expectedQuote ||
            (repriced
              ? sameCoverageWindow(expectedQuote.window, result.window) &&
                sameAmounts(repriced.fresh, result.offer)
              : matchesQuote(expectedQuote, result));
        if (!exact) {
          if (isActive()) rememberSelection(slot, review, undefined);
          return { kind: 'CHANGED', failedSample: sample };
        }
        const restarted = restart || !!retry?.saleReview.restarted;
        return {
          ...result,
          ...(restarted && { restarted: true }),
          ...(review.renewalPolicyId === null &&
            (selectedSale || selection) && {
              saleReview: { baseline, selection, draft, restarted },
            }),
        };
      }
      if (result.kind === 'REFUSED') return result;
      if (result.kind === 'CHANGED' || result.kind === 'UNAVAILABLE') {
        const priorOffer = newSale?.offers[sample];
        if (
          result.kind === 'CHANGED' &&
          result.replacement &&
          (result.replacement.quote.offers[sample].status === 'UNAVAILABLE' ||
            result.replacement.quote.saleCapabilities?.[sample] === 'COMPARISON_ONLY') &&
          review.renewalPolicyId === null &&
          newSale &&
          priorOffer?.status === 'AVAILABLE' &&
          isActive()
        ) {
          // Keep the displayed terms for comparison only. No command was issued.
          const terms = retry?.previousTerms ?? {
            sample,
            window: newSale.window,
            offer: priorOffer,
          };
          await refreshOffers({ origin: 'REVIEW', previous: terms }, result.replacement, 'REVIEW');
        }
        if (retry) return { ...result, previousTerms: retry.previousTerms };
        if (previous.kind === 'REVIEWED' && previous.sample === sample)
          return { ...result, previousTerms: displayedTerms(previous) };
        if (restart && previous.previousTerms)
          return { ...result, previousTerms: previous.previousTerms };
        return { ...result, failedSample: sample };
      }
      return { kind: 'UNAVAILABLE' };
    } catch {
      if (retry) return { ...retry, reviewFailed: true };
      if (restart) return { ...previous, restartFailed: true };
      return { kind: 'REVIEW_RETRY', sample };
    }
  }
  if (!slot) return { kind: 'STORAGE_FAILED' };
  // An obsolete form must never dispatch under the new review's recovery reference.
  if (
    sending &&
    ((previous.kind !== 'REVIEWED' && !(previous.kind === 'RETRY' && previous.retryConfirmation)) ||
      !previous.confirmation ||
      form.getAll(SUBMISSION_FIELD).length !== 1 ||
      form.get(SUBMISSION_FIELD) !== previous.confirmation ||
      form.has(NEW_SALE_STATUS_FIELD) ||
      form.has(RENEWAL_STATUS_FIELD))
  )
    return previous;
  if (previous.kind === 'SAVED_RECEIPT' || previous.kind === 'RECEIPT_RETRY')
    return reopenReceipt(review, slot, previous.reference, isActive);
  const reference = sending
    ? 'recoveryReference' in previous && previous.recoveryReference
    : form.get(review.renewalPolicyId === null ? NEW_SALE_STATUS_FIELD : RENEWAL_STATUS_FIELD);
  if (!reference || typeof reference !== 'string') return { kind: 'STORAGE_FAILED' };
  const previousTerms =
    previous.kind === 'REVIEWED'
      ? displayedTerms(previous)
      : previous.kind === 'RETRY' && previous.retryConfirmation
        ? previous.previousTerms
        : undefined;
  const saleReview = 'saleReview' in previous ? previous.saleReview : undefined;
  if (sending) {
    if (!isReference(reference)) return { kind: 'STORAGE_FAILED' };
    let written = false;
    const storageFailure = (): OfferReviewState =>
      saleReview && previousTerms && review.renewalPolicyId === null
        ? {
            kind: 'SALE_STORAGE_FAILED',
            saleReview,
            previousTerms,
            referenceLength: reference.length,
            ...(written && { unverifiedWrite: reference }),
          }
        : { kind: 'STORAGE_FAILED' };
    const existing = restore(slot);
    if (existing.kind === 'STORAGE_FAILED') return storageFailure();
    if (existing.kind !== 'IDLE' && existing.kind !== 'SAVED_RECEIPT') return existing;
    try {
      // Persist before dispatch, including when navigation interrupts the action itself.
      sessionStorage.setItem(slot, reference);
      written = true;
      if (sessionStorage.getItem(slot) !== reference) return storageFailure();
      rememberSelection(slot, review, undefined);
      window.dispatchEvent(new Event(RECEIPT_CHANGE));
    } catch {
      return storageFailure();
    }
  } else {
    const replacement = changedPending(slot, reference);
    if (replacement) return replacement;
  }
  let result: InsuranceReviewState;
  try {
    result =
      !sending && review.renewalPolicyId === null
        ? await submitInsuranceReview(review.assetId, null, { kind: 'IDLE' }, form, 'COMPARE')
        : await submit();
  } catch {
    return { kind: 'RETRY', confirmation: reference, statusRetry: !sending };
  }
  // Lost access can make a lookup unavailable without settling the original request.
  if (!sending && (result.kind === 'UNAVAILABLE' || result.kind === 'CHANGED')) {
    if (!isActive()) return previous;
    const replacement = changedPending(slot, reference);
    if (replacement) return replacement;
    if (isReference(reference)) return { kind: 'STATUS_UNAVAILABLE', confirmation: reference };
  }
  // Refusing access to a lookup says nothing about dispatch.
  if (result.kind === 'REFUSED' && !sending)
    return { kind: 'STATUS_REFUSED', confirmation: reference, reason: result.reason };
  if (
    isTransientStatus(result) &&
    !(sending && result.kind === 'RETRY' && result.retryConfirmation)
  )
    return { kind: 'RETRY', confirmation: reference, statusRetry: !sending };
  if (result.kind === 'UNVERIFIED' || result.kind === 'STATUS_TERMS_CHANGED')
    return { ...result, confirmation: reference };
  if (result.kind === 'PRE_DISPATCH_REFUSED') {
    // A verified, exact-key refusal can retire only its own pending sale.
    // Never save it as a receipt or carry consent into the new selection.
    if (!isActive()) return previous;
    if (
      sending ||
      review.renewalPolicyId !== null ||
      result.replacement.current ||
      !isReference(reference)
    )
      return { kind: 'STATUS_UNAVAILABLE', confirmation: reference };
    try {
      if (!finishPending(slot, reference, false)) return restore(slot);
    } catch {
      return restore(slot);
    }
    await refreshOffers(
      { origin: 'REVIEW', previous: displayedTerms(result.previousTerms) },
      result.replacement,
      'STATUS',
    );
    return { kind: 'IDLE' };
  }
  const replacement = sending && result.kind === 'CHANGED' && result.replacement;
  try {
    const finished = finishPending(slot, reference, result.kind === 'SIMULATED');
    if (replacement && !finished) return restore(slot);
  } catch {
    if (replacement) return restore(slot);
    // A surviving reference can only repeat a status check.
  }
  // A pending reference discovered at confirmation may belong to a different offer.
  if (!sending && result.kind === 'SIMULATED')
    return { ...result, reopened: true, recoveryReference: reference };
  if (!sending && result.kind === 'UNAVAILABLE') return { kind: 'RECOVERY_FAILED' };
  if (replacement && previousTerms && isActive())
    await refreshOffers({ origin: 'REVIEW', previous: previousTerms }, replacement);
  if (sending && previousTerms && (result.kind === 'CHANGED' || result.kind === 'UNAVAILABLE'))
    return { ...result, previousTerms };
  if (result.kind === 'RETRY')
    return {
      ...result,
      recoveryReference: reference,
      ...(previousTerms && { previousTerms }),
      ...(result.retryConfirmation && saleReview && { saleReview }),
    };
  return result;
}

// Restore focus after a switch or discard. Direct offers have a review button instead of a radio.
function focusOfferControl(control: HTMLInputElement | HTMLFormElement | null): void {
  const target = control instanceof HTMLFormElement ? control.querySelector('button') : control;
  target?.focus({ preventScroll: true });
}

function OfferReview({
  review,
  saleQuote,
  refreshed,
  refreshOffers,
  canRecoverWithoutQuotes,
  canRefreshSale,
  renewalWindow,
  comparisonRetryHref,
  refresh,
  renewalHref,
  renewalComparisonHref,
  source,
  newSale,
  reopenedSale,
  overlapCandidates,
  samples,
  requireSelection,
  picked,
  revision,
  limits,
  focus,
  returnedFromReceipt,
  recordedPremium,
  select: changeSelection,
}: ReviewProps &
  Selection & {
    saleQuote: Quote | undefined;
    refreshed: RefreshedComparison | undefined;
    refreshOffers: RefreshOffers;
    recordedPremium: string | null;
    select: (change: SelectionChange) => void;
  }): ReactElement | null {
  const slot = isReference(review.recoveryKey) ? recoverySlot(review.recoveryKey) : undefined;
  const references = useSavedReferences(slot);
  const saved = references ?? [];
  const [initial] = useState(() => restore(slot));
  const unavailableSibling = unavailableSaleSibling(review, newSale);
  const { preview } = review;
  const renewal = review.renewalPolicyId !== null;
  const quote = renewal ? preview : newSale;
  const hints = selectionHints(review);
  const [storedSelection] = useState(() => {
    if (initial.kind !== 'IDLE' && initial.kind !== 'SAVED_RECEIPT') return;
    if (!revision && !refreshed) return readSelection(slot);
    if (
      !picked &&
      refreshed?.origin === 'SALE' &&
      refreshed.saleDraft?.startsWith(`${SALE_COMPARISON}:`) &&
      readSelection(slot) === refreshed.saleDraft
    )
      return refreshed.saleDraft;
  });
  // A renewal must match the whole stored hint. Never accept a sale draft suffix.
  const [savedSelection, saleDraft] = renewal
    ? [storedSelection]
    : (storedSelection?.split(':') ?? []);
  const retryDraft =
    saleDraft && (unavailableSibling || savedSelection === SALE_COMPARISON)
      ? `${SALE_COMPARISON}:${saleDraft}`
      : undefined;
  useLayoutEffect(() => {
    // A changed comparison invalidates the old choice, even if a price later
    // reverts. Don't erase a newer choice written by another mounted view.
    if (
      savedSelection !== undefined &&
      savedSelection !== SALE_COMPARISON &&
      quote &&
      (unavailableSibling || !SAMPLES.some((id) => hints?.[id] === savedSelection)) &&
      readSelection(slot) === storedSelection
    )
      rememberSelection(slot, review, retryDraft ? SALE_COMPARISON : undefined, saleDraft);
  }, [
    hints,
    quote,
    review,
    retryDraft,
    saleDraft,
    savedSelection,
    slot,
    storedSelection,
    unavailableSibling,
  ]);
  function select(change: SelectionChange): void {
    rememberSelection(
      slot,
      review,
      change === 'sampleA' || change === 'sampleB' ? hints?.[change] : undefined,
      change === 'sampleA' || change === 'sampleB' ? review.saleDrafts?.[change] : undefined,
    );
    changeSelection(change);
  }
  const [recovering, setRecovering] = useState(false);
  const isActive = useReceiptScopeActive();
  const refreshedQuote =
    refreshed?.result.kind === 'COMPARISON' ? refreshed.result.quote : undefined;
  const [state, action, pending] = useActionState<
    OfferReviewState,
    FormData | RenewalReceiptChoice
  >(
    submitWithRecovery.bind(
      null,
      review,
      slot,
      isActive,
      {
        expectedQuote:
          refreshedQuote ?? (unavailableSibling || (renewal && hints) ? quote : undefined),
        newSale,
        selectedSale: !!requireSelection || picked !== undefined || !!unavailableSibling,
      },
      refreshOffers,
    ),
    initial,
  );
  const groupId = useId();
  // Once superseded, even a reference that returns to its position needs a fresh status check.
  const [invalidated, setInvalidated] = useState(false);
  const { assetId, csrfToken, recoveryKey } = review;
  const canStartComparison =
    saleQuote &&
    !pending &&
    !recovering &&
    !invalidated &&
    refreshed?.result.kind !== 'REFUSED' &&
    (state.kind === 'IDLE' ||
      state.kind === 'SAVED_RECEIPT' ||
      state.kind === 'RECEIPT_RETRY' ||
      state.kind === 'REVIEWED' ||
      state.kind === 'REVIEW_RETRY' ||
      state.kind === 'SIMULATED' ||
      state.kind === 'CHANGED' ||
      state.kind === 'UNAVAILABLE');
  useLayoutEffect(() => {
    if (!canStartComparison || !isReference(recoveryKey)) return;
    const target = { assetId, csrfToken, recoveryKey, quote: saleQuote, refreshOffers };
    saleReviews.add(target);
    saleReviewListeners.forEach((notify) => notify());
    return () => {
      saleReviews.delete(target);
      saleReviewListeners.forEach((notify) => notify());
    };
  }, [assetId, csrfToken, recoveryKey, saleQuote, canStartComparison, refreshOffers]);
  const chosen = state.renewalReceipt;
  const expectedReference = chosen?.reference ?? saved[0];
  if (
    invalidated ||
    (chosen &&
      (!renewalWindow ||
        !sameRenewalSource(chosen.preview.current, preview?.current) ||
        !sameCoverageWindow(chosen.preview.window, renewalWindow) ||
        !sameReceiptList(saved, chosen.references))) ||
    (state.kind === 'RENEWAL_CHANGED' && state.reference !== expectedReference) ||
    (state.kind === 'SIMULATED' &&
      state.reopened &&
      (!state.recoveryReference || state.recoveryReference !== expectedReference))
  ) {
    if (!invalidated) setInvalidated(true);
    return (
      <div dir="rtl" className="flex flex-col gap-2">
        <Alert tone="info">
          {chosen
            ? 'فهرست رسیدها یا شرایط تمدید تغییر کرده است. رسید را دوباره انتخاب کنید.'
            : 'آخرین رسید این زبانه تغییر کرده یا دیگر در دسترس نیست.'}
        </Alert>
        <Button type="button" tone="secondary" onClick={() => select('LEAVE_RECEIPT')}>
          بازگشت به بررسی بیمه
        </Button>
      </div>
    );
  }
  const message = reviewMessage(state);
  const receiptComparison =
    renewal &&
    refreshed?.origin === 'RECEIPT' &&
    (state.kind === 'IDLE' || state.kind === 'SAVED_RECEIPT')
      ? refreshed.result
      : undefined;
  const changedReceipt = state.kind === 'RENEWAL_CHANGED';
  if (
    changedReceipt ||
    (receiptComparison &&
      (!preview ||
        !SAMPLES.some((id) => preview.offers[id].status === 'AVAILABLE' && review.tokens[id])))
  ) {
    const refused = receiptComparison?.kind === 'REFUSED';
    return (
      <div dir="rtl" className="flex flex-col gap-2" aria-live="polite">
        <Alert tone="info">
          {changedReceipt
            ? RENEWAL_CHANGED_MESSAGE +
              ' برای شبیه‌سازی تمدید، پیشنهاد تازه‌ای انتخاب و پس از بررسی تأیید کنید.'
            : refused
              ? STATUS_GUIDANCE[receiptComparison.reason]
              : 'مقایسهٔ تازهٔ تمدید در دسترس نیست. امکان تمدید را در سابقهٔ بیمه‌نامه بررسی کنید یا دوباره تلاش کنید.'}
        </Alert>
        <p className="text-sm text-content-muted">درخواست قبلی دوباره ارسال نمی‌شود.</p>
        {!refused && (
          <Button
            type="button"
            tone="secondary"
            onClick={() => refreshOffers({ origin: 'RECEIPT' })}
          >
            دریافت پیشنهادهای تازه برای مقایسه
          </Button>
        )}
      </div>
    );
  }
  const comparison = compareOffers(quote?.offers, limits ?? EMPTY_LIMITS);
  const eligible = SAMPLES.filter(
    (id) => review.tokens[id] && quote?.saleCapabilities?.[id] !== 'COMPARISON_ONLY',
  );
  const choices = comparison.matches.filter((id) => eligible.includes(id));
  const resuming = !unavailableSibling && savedSelection !== undefined && !limits && !refreshed;
  const resumed =
    resuming && !retryDraft
      ? choices.find((id) => savedSelection && hints?.[id] === savedSelection)
      : undefined;
  const explicit =
    !!unavailableSibling ||
    resuming ||
    requireSelection ||
    (renewal && (limits !== undefined || returnedFromReceipt));
  const reopened = state.kind === 'SIMULATED' && state.reopened;
  const chosenLabel = chosen
    ? 'رسید شبیه‌سازی تمدید شمارهٔ ' + toPersianDigits(String(saved.indexOf(chosen.reference) + 1))
    : undefined;
  const receiptRequest: RefreshRequest | undefined =
    !pending &&
    reopened &&
    initial.kind === 'SAVED_RECEIPT' &&
    (chosen
      ? matchesQuote(chosen.preview, state)
      : saved.length === 1 && initial.reference === state.recoveryReference) &&
    renewalWindow &&
    preview &&
    review.tokens[state.sample] &&
    matchesQuote(preview, state)
      ? {
          origin: 'REVIEW',
          previous: displayedTerms(state),
          savedChoice: {
            references: saved,
            label: chosenLabel ?? 'رسید شبیه‌سازی تمدید',
            renewal: preview.current,
          },
        }
      : undefined;
  const selected = reopened
    ? state.sample
    : (picked ?? (state.kind === 'SIMULATED' ? state.sample : explicit ? resumed : choices[0]));
  // A direct sale also uses the radio group once the buyer chooses from the comparison.
  const chooseOffer = renewal || explicit || picked !== undefined;
  const restart =
    state.kind === 'CHANGED' &&
    !refreshed &&
    state.restartToken &&
    state.repricing &&
    choices.includes(state.repricing.sample) &&
    (!chooseOffer || state.repricing.sample === selected)
      ? { token: state.restartToken, ...state.repricing }
      : undefined;
  const withinLimits =
    restart &&
    comparison.premium !== null &&
    comparison.deductible !== null &&
    ceilingExcess(restart.fresh.premiumMinor, comparison.premium) === 0n &&
    ceilingExcess(restart.fresh.deductibleMinor, comparison.deductible) === 0n;
  // The page comparison still contains the original prices after an in-place restart.
  const restarted = state.kind === 'REVIEWED' && state.restarted;
  const showRadios = chooseOffer && (choices.length > 1 || explicit);
  const savedChoice = refreshed?.origin === 'REVIEW' ? refreshed.savedChoice : undefined;
  const alternativeRequest =
    refreshed?.origin === 'REVIEW' ? refreshed.requestedAlternative : undefined;
  const requestedAlternative = alternativeRequest?.sample;
  const focusOffer =
    focus === 'first' && !savedChoice ? (requestedAlternative ?? choices[0]) : focus;
  const reviewed = state.kind === 'REVIEWED' && (!chooseOffer || state.sample === selected);
  // A verified status receipt can arrive before this page has any fresh offers.
  const restored = initial.kind === 'RETRY' || reopened;
  const canReopen =
    (state.kind === 'SAVED_RECEIPT' || state.kind === 'RECEIPT_RETRY') &&
    state.reference === expectedReference;
  const simulated =
    state.kind === 'SIMULATED' &&
    (restored || choices.includes(state.sample)) &&
    (!chooseOffer || state.sample === selected);
  const checking =
    state.kind === 'STATUS_UNAVAILABLE' ||
    state.kind === 'STATUS_REFUSED' ||
    state.kind === 'STATUS_TERMS_CHANGED' ||
    state.kind === 'UNVERIFIED' ||
    (state.kind === 'RETRY' && !state.retryConfirmation);
  // History may have verified this request while the comparison was still open.
  // Retire its status form without deriving any receipt terms from storage.
  if (!pending && checking && state.confirmation === saved[0]) {
    return quote ? (
      <Button type="button" tone="secondary" onClick={() => select('LEAVE_RECEIPT')}>
        بازگشت به بررسی بیمه
      </Button>
    ) : null;
  }
  const reviewedOffer =
    reviewed && state.confirmation && isReference(state.recoveryReference)
      ? { sample: state.sample, reference: state.recoveryReference }
      : undefined;
  const findReceipt =
    slot &&
    !pending &&
    (reviewedOffer ||
      recovering ||
      (state.kind === 'IDLE' && revision === 0 && (quote || canRecoverWithoutQuotes)) ||
      (renewal &&
        (state.kind === 'STORAGE_FAILED' ||
          state.kind === 'RECOVERY_FAILED' ||
          state.kind === 'RECEIPT_UNAVAILABLE'))) ? (
      <LostReceipt
        key={reviewedOffer?.sample ?? 'receipt-recovery'}
        review={review}
        reviewedOffer={reviewedOffer}
        samples={samples}
        refresh={refresh}
        renewalHref={renewalHref}
        renewalComparisonHref={renewalComparisonHref}
        isCurrent={() => isActive() && matchesReceiptList(slot, saved)}
        onCompareSale={
          saleQuote && recovering && state.kind === 'IDLE' && references?.length === 0
            ? (request) => {
                if (isActive()) void refreshOffers(request);
              }
            : undefined
        }
        overlapCandidates={overlapCandidates}
        pageContext={reopenedSale?.context}
        compact={
          !reviewedOffer && !renewal && !requireSelection && choices.length > 0 && !recovering
        }
        onStart={() => setRecovering(true)}
        {...(choices.length > 0 && { onReturn: () => select('LEAVE_RECEIPT') })}
      />
    ) : null;
  const statusField = renewal ? RENEWAL_STATUS_FIELD : NEW_SALE_STATUS_FIELD;
  const confirmation = (reviewed || checking || state.kind === 'RETRY') && state.confirmation;
  const recoveryUnavailable =
    !checking && (!slot || !('recoveryReference' in state && isReference(state.recoveryReference)));
  // A new sale has no renewal destination. Mixed scopes must not expose receipt links early.
  const saleHistoryLinks =
    reviewed &&
    !renewal &&
    !renewalHref &&
    !pending &&
    !recoveryUnavailable &&
    newSale &&
    matchesQuote(newSale, state) &&
    overlapCandidates
      ? validatedSaleHistoryLinks(assetId, reopenedSale?.context, overlapCandidates)
      : undefined;
  const expired = state.kind === 'CHANGED' || state.kind === 'UNAVAILABLE' ? state : undefined;
  const failed = expired?.failedSample;
  const priorOffer = failed && quote?.offers[failed];
  const previous: ComparisonSnapshot | undefined = reviewed
    ? displayedTerms(state)
    : (expired?.previousTerms ??
      (failed && quote && priorOffer?.status === 'AVAILABLE'
        ? { sample: failed, window: quote.window, offer: priorOffer }
        : refreshed?.previous));
  const choosing = state.kind === 'IDLE' || canReopen || state.kind === 'REVIEW_RETRY';
  function snapshot(terms: ComparisonSnapshot): ComparisonSnapshot {
    if (!quote) return terms;
    const change = expired?.kind === 'CHANGED' ? expired.repricing : undefined;
    if (change?.sample === terms.sample && sameAmounts(change.original, terms.offer))
      return { ...terms, history: { updated: change.fresh } };
    if (choosing && refreshedQuote && !refreshedQuote.coverageOverlap) {
      const selected = comparableOffer(refreshedQuote, terms);
      if (selected && !sameAmounts(selected, terms.offer))
        return { ...terms, history: { updated: selected } };
    }
    const pair = !restarted && choices.length === SAMPLES.length && offerPair(quote, terms);
    return pair ? { ...terms, history: pair } : terms;
  }
  // A changed scope without verified repricing must discard the previous terms.
  const needsFreshPage =
    expired?.kind === 'CHANGED' && expired.comparisonHref && !expired.repricing;
  const repricing = expired?.kind === 'CHANGED' ? expired.repricing : undefined;
  const comparisonHref =
    renewal &&
    repricing &&
    !matchesRenewalComparison({ review, renewalHref, refresh, source }, expired?.comparisonHref)
      ? undefined
      : expired?.comparisonHref;
  const otherSample =
    repricing &&
    previous?.sample === repricing.sample &&
    (!renewal ||
      (comparisonHref &&
        preview &&
        sameCoverageWindow(preview.window, previous.window) &&
        sameAmounts(repricing.original, previous.offer)))
      ? SAMPLES.find((id) => id !== repricing.sample)
      : undefined;
  const previousSample = refreshed?.previous?.sample;
  const comparisonOnly =
    !renewal &&
    (refreshed?.afterRefusal === 'REVIEW' || refreshed?.afterRefusal === 'CONFIRM') &&
    previousSample &&
    refreshedQuote?.offers[previousSample].status === 'AVAILABLE' &&
    refreshedQuote.saleCapabilities?.[previousSample] === 'COMPARISON_ONLY';
  // The request only identifies which fresh terms to highlight. It never selects an offer.
  const alternative =
    choosing && previousSample
      ? choices.find(
          (id) =>
            id !== previousSample &&
            id !== savedChoice?.second?.previous.sample &&
            (id === requestedAlternative ||
              comparisonOnly ||
              refreshedQuote?.offers[previousSample].status === 'UNAVAILABLE'),
        )
      : undefined;
  const alternativeOffer = alternative && refreshedQuote?.offers[alternative];
  function requestTerms(terms: ComparisonSnapshot, target?: AlternativeRequest): Promise<void> {
    // Both receipts stay fixed across retries, even if a reviewed fresh offer expired.
    const paired = savedChoice?.second && refreshed?.previous;
    return refreshOffers({
      origin: 'REVIEW',
      previous: paired ?? snapshot(terms),
      ...(savedChoice && (paired || terms === refreshed?.previous) && { savedChoice }),
      ...(target && { requestedAlternative: target }),
    });
  }
  const refreshControl =
    previous &&
    slot &&
    !needsFreshPage &&
    !pending &&
    !restored &&
    !recovering &&
    (choosing || reviewed || expired) ? (
      <div dir="rtl" className="flex flex-col gap-2">
        {choosing && refreshed?.result.kind === 'COMPARISON' && refreshed.result.previousSale && (
          <Alert tone="info">
            {matchesQuote(refreshed.result.quote, refreshed.result.previousSale)
              ? 'مبالغ انتخاب قبلی تغییری نکرده‌اند. '
              : 'مبالغ انتخاب قبلی تغییر کرده‌اند. '}
            برای شبیه‌سازی، پیشنهاد تازه‌ای انتخاب کنید و پس از بررسی دوباره آن را تأیید کنید.
          </Alert>
        )}
        {choosing && refreshed?.afterRefusal && (
          <Alert tone="info">
            {review.renewalPolicyId
              ? 'مبلغ پیشنهاد تمدید پیش از ثبت درخواست تغییر کرد. '
              : comparisonOnly
                ? 'پیشنهاد انتخابی اکنون فقط برای مقایسه است. '
                : refreshed.afterRefusal === 'REVIEW'
                  ? 'پیشنهاد انتخابی هنگام بررسی دیگر در دسترس نبود. '
                  : refreshed.afterRefusal === 'STATUS'
                    ? 'بررسی وضعیت نشان داد درخواست قبلی پیش از ارسال به شبیه‌ساز رد شد. '
                    : 'پیشنهاد هنگام تأیید تغییر کرد یا دیگر در دسترس نبود. '}
            {choices.length
              ? 'برای شبیه‌سازی، پیشنهاد تازه‌ای انتخاب کنید و پس از بررسی دوباره تأیید کنید.'
              : 'فعلاً پیشنهادی برای انتخاب نیست. می‌توانید پیشنهادها را دوباره دریافت کنید.'}
          </Alert>
        )}
        {(choosing || reviewed) && refreshed?.previous && (
          <PreviousComparison
            previous={refreshed.previous}
            receiptLabel={savedChoice?.label}
            second={savedChoice?.second}
            samples={samples}
            result={refreshed.result}
            selected={selected}
            choices={choices}
            onSelect={select}
          />
        )}
        {choosing &&
          requestedAlternative &&
          !choices.includes(requestedAlternative) &&
          refreshedQuote?.offers[requestedAlternative].status === 'AVAILABLE' && (
            <Alert tone="info">
              {comparison.excesses.some(({ id }) => id === requestedAlternative)
                ? `پیشنهاد تازهٔ ${samples[requestedAlternative]} از سقف‌های انتخابی شما بیشتر است.`
                : `بررسی پیشنهاد تازهٔ ${samples[requestedAlternative]} در دسترس نیست.`}
            </Alert>
          )}
        {alternative && refreshedQuote && alternativeOffer?.status === 'AVAILABLE' && (
          <section
            aria-label="پیشنهاد جایگزین برای بررسی"
            className="flex min-w-0 flex-col gap-2 break-words rounded-lg border border-border p-3 text-sm"
          >
            <h4 className="font-medium">پیشنهاد جایگزین {samples[alternative]}</h4>
            <div id={`${groupId}-alternative-terms`} className="flex flex-col gap-1">
              <p>
                {policyCoverageLabel(refreshedQuote.window.coverage)}{' '}
                <CoveragePeriod period={refreshedQuote.window} />
              </p>
              <p>
                حق بیمه {formatMoney(alternativeOffer.premiumMinor)}، فرانشیز{' '}
                {formatMoney(alternativeOffer.deductibleMinor)}
              </p>
            </div>
            {selected === alternative ? (
              <p role="status">پیشنهاد جایگزین {samples[alternative]} برای بررسی انتخاب شده است.</p>
            ) : (
              <Button
                type="button"
                tone="secondary"
                aria-describedby={`${groupId}-alternative-terms`}
                onClick={() => select(alternative)}
              >
                انتخاب پیشنهاد جایگزین {samples[alternative]} برای بررسی
              </Button>
            )}
          </section>
        )}
        {expired && (expired.kind !== 'CHANGED' || !expired.repricing) && (
          <PreviousComparison previous={previous} samples={samples} />
        )}
        {otherSample && (
          <Button
            type="button"
            tone="secondary"
            onClick={() =>
              requestTerms(previous, { sample: otherSample, current: preview?.current })
            }
          >
            دریافت شرایط تازهٔ پیشنهاد جایگزین {samples[otherSample]}
          </Button>
        )}
        <Button
          type="button"
          tone="secondary"
          onClick={() => requestTerms(previous, choosing ? alternativeRequest : undefined)}
        >
          دریافت پیشنهادهای تازه برای مقایسه
        </Button>
      </div>
    ) : null;
  // Comparison-only terms have no signing token. At least one offer must be reviewable.
  const canComparePair =
    eligible.length > 0 &&
    SAMPLES.every((id) => review.tokens[id] || quote?.saleCapabilities?.[id] === 'COMPARISON_ONLY');
  // After a read, keep refresh available even if a provider drops out or the read fails.
  const beforeReview = !pending && !recovering && (state.kind === 'IDLE' || canReopen);
  const completeComparison =
    (!refreshed || refreshed.origin === 'PARTIAL') &&
    canComparePair &&
    SAMPLES.every((id) => quote?.offers[id].status === 'AVAILABLE');
  // An outage can leave only comparison-only prices. Keep the validated dates
  // for retry without promoting unsigned prices to review or receipt terms.
  const unavailableWindow =
    !refreshed &&
    !renewal &&
    newSale &&
    SAMPLES.some((id) => newSale.offers[id].status === 'UNAVAILABLE') &&
    SAMPLES.every(
      (id) =>
        newSale.offers[id].status === 'UNAVAILABLE' ||
        newSale.saleCapabilities?.[id] === 'COMPARISON_ONLY',
    )
      ? newSale.window
      : undefined;
  // A withdrawal during review keeps the previous terms and its own retry control.
  const initialSaleWindow =
    completeComparison || (!refreshed && unavailableSibling)
      ? saleQuote?.window
      : unavailableWindow;
  const saleWindow =
    beforeReview && refreshed?.origin === 'SALE'
      ? refreshed.originalWindow
      : beforeReview && canRefreshSale
        ? initialSaleWindow
        : undefined;
  const completeWindow =
    saleWindow ??
    (beforeReview && (completeComparison || refreshed?.origin === 'RENEWAL')
      ? renewalWindow
      : undefined);
  const retryHref = beforeReview && state.kind === 'IDLE' ? comparisonRetryHref : undefined;
  const retryPartial =
    retryHref && (refreshed ? refreshed.origin === 'PARTIAL' : quote && comparison.active);
  const retry =
    slot && (completeWindow || retryPartial) ? (
      <ComparisonRefresh
        result={refreshed?.result}
        previousWindow={completeWindow}
        samples={samples}
        compareDraft={!!retryDraft && !!saleWindow}
        onRetry={
          saleWindow && !canRefreshSale
            ? undefined
            : () =>
                refreshOffers(
                  saleWindow
                    ? { origin: 'SALE', originalWindow: saleWindow, saleDraft: retryDraft }
                    : { origin: completeWindow ? 'RENEWAL' : 'PARTIAL' },
                )
        }
      />
    ) : retryHref && !refreshed ? (
      <p dir="rtl" className="text-sm text-content">
        با تلاش دوباره، همهٔ پیشنهادها به‌روز می‌شوند و باید پیشنهاد را دوباره انتخاب کنید.
        <a className="mt-2 block font-medium underline underline-offset-4" href={retryHref}>
          دریافت دوبارهٔ پیشنهادهای بیمه
        </a>
      </p>
    ) : choosing ? (
      refreshControl
    ) : null;
  // Keep the lookup mounted without submission controls, including during a quote outage.
  if (
    recovering ||
    (!comparison.active && !choices.length && !restored && initial.kind !== 'SAVED_RECEIPT')
  )
    return findReceipt ? (
      <div dir="rtl" className="flex flex-col gap-3">
        {findReceipt}
        {!choices.length && retry}
      </div>
    ) : (
      retry
    );
  const termsId = (id: keyof Labels): string | undefined =>
    renewal && !refreshed ? undefined : `${groupId}-${id}-terms`;
  function choiceTerms(id: keyof Labels): ReactElement | null {
    const offer = quote?.offers[id];
    if ((renewal && !refreshed) || offer?.status !== 'AVAILABLE') return null;
    return (
      <span id={termsId(id)} className="flex flex-col gap-1 break-words text-sm text-content">
        <span>حق بیمه {formatMoney(offer.premiumMinor)}</span>
        <span>فرانشیز {formatMoney(offer.deductibleMinor)}</span>
      </span>
    );
  }
  return (
    <div dir="rtl" className="flex flex-col gap-3">
      {findReceipt}
      {retry}
      <h3 className="font-medium text-content">
        {review.renewalPolicyId === null
          ? 'بررسی آزمایشی بیمه‌نامهٔ جدید'
          : 'بررسی آزمایشی تمدید بیمه‌نامه'}
      </h3>
      {chosenLabel && <p className="text-sm text-content-muted">{chosenLabel}</p>}
      {canReopen && (
        <form action={action} className="flex flex-col gap-2">
          {state.kind === 'RECEIPT_RETRY' && !pending && (
            <Alert tone="info">{RECEIPT_RETRY_MESSAGE}</Alert>
          )}
          {!chosen && (
            <Button type="submit" tone="secondary" disabled={pending}>
              نمایش آخرین رسید شبیه‌سازی در این زبانه
            </Button>
          )}
          {renewalWindow && preview && saved.length > 1 && (
            <fieldset disabled={pending} className="flex min-w-0 flex-wrap gap-2 text-sm">
              <legend>انتخاب رسید تمدید برای مقایسه با پیشنهادهای تازه</legend>
              <p className="w-full text-content-muted">
                رسیدهای این زبانه از تازه‌ترین به قدیمی‌ترین
              </p>
              {saved.map((reference, index) => (
                <Button
                  key={reference}
                  type="button"
                  tone="secondary"
                  onClick={() =>
                    startTransition(() => action({ reference, references: saved, preview }))
                  }
                >
                  بررسی رسید تمدید شمارهٔ {toPersianDigits(String(index + 1))}
                </Button>
              ))}
            </fieldset>
          )}
        </form>
      )}
      {state.kind === 'RECEIPT_UNAVAILABLE' && (
        <Alert tone="info">{RECEIPT_UNAVAILABLE_MESSAGE}</Alert>
      )}
      {!restored &&
        !message &&
        !simulated &&
        !reviewed &&
        (choices.length > 0 || comparison.active) && (
          <OfferCeilings
            limits={limits ?? EMPTY_LIMITS}
            recordedPremium={renewal ? recordedPremium : null}
            adjustment={{ eligible, apply: select }}
            comparison={comparison}
            samples={samples}
            onChange={select}
            disabled={pending}
          />
        )}
      {!pending &&
        !restored &&
        !message &&
        !simulated &&
        !restarted &&
        quote &&
        choices.length > 0 &&
        canComparePair && (
          <CurrentOfferComparison
            quote={quote}
            samples={samples}
            choices={choices}
            excesses={comparison.excesses}
            reviewed={state.kind === 'REVIEWED' ? state : undefined}
            onSelect={select}
          />
        )}
      {comparison.active &&
        !restored &&
        !message &&
        comparison.matches.length > 0 &&
        !choices.length && <p>بررسی پیشنهادهای مطابق با سقف‌ها در دسترس نیست.</p>}
      {!restored && choices.length > 0 && (
        <p className="text-sm text-content-muted">
          با زدن دکمهٔ بررسی، شرایط پیشنهاد نمونه دوباره بررسی می‌شود. هیچ پرداختی انجام نمی‌شود،
          بیمه‌نامه‌ای صادر یا تمدید نمی‌شود و پوششی ایجاد نمی‌شود.
        </p>
      )}
      {chooseOffer && choices.length > 0 && !message && !restored && !restarted ? (
        <>
          {resuming && !retryDraft && choosing && !pending && (
            <Alert tone="info">
              {resumed ? (
                'انتخاب قبلی این زبانه بازیابی شد. برای شبیه‌سازی، شرایط را دوباره بررسی و تأیید کنید.'
              ) : saleDraft && canRefreshSale && newSale && slot ? (
                <>
                  انتخاب قبلی این زبانه دیگر معتبر نیست. پیش از انتخاب دوباره می‌توانید تغییر مبالغ
                  را بررسی کنید.
                  <Button
                    type="button"
                    tone="secondary"
                    onClick={() =>
                      refreshOffers({ origin: 'SALE', originalWindow: newSale.window, saleDraft })
                    }
                  >
                    مقایسهٔ انتخاب قبلی با پیشنهادهای تازه
                  </Button>
                </>
              ) : (
                'انتخاب قبلی این زبانه دیگر معتبر نیست. یکی از پیشنهادهای فعلی را انتخاب کنید.'
              )}
            </Alert>
          )}
          {showRadios && (
            <fieldset disabled={pending} className="flex flex-wrap gap-3">
              <legend className="mb-2 text-sm">
                {unavailableSibling
                  ? `پیشنهاد ${samples[unavailableSibling]} در دسترس نیست. پیشنهاد موجود را برای بررسی جداگانه انتخاب کنید.`
                  : renewal
                    ? 'پیشنهاد تمدید را انتخاب کنید'
                    : 'پیشنهاد بیمه را انتخاب کنید'}
              </legend>
              {choices.map((id) => (
                <label
                  key={id}
                  htmlFor={`${groupId}-${id}`}
                  className="flex min-w-0 items-center gap-2"
                >
                  <input
                    id={`${groupId}-${id}`}
                    type="radio"
                    name={groupId}
                    aria-label={samples[id]}
                    aria-describedby={termsId(id)}
                    ref={focusOffer === id ? focusOfferControl : null}
                    checked={selected === id}
                    onChange={() => select(id)}
                  />
                  <span className="min-w-0">
                    {samples[id]}
                    {choiceTerms(id)}
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          {renewal && preview && selected && (
            <RenewalComparison preview={preview} sample={selected} label={samples[selected]} />
          )}
        </>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        {choices.map((id) =>
          !message && !simulated && !restarted && (!chooseOffer || id === selected) ? (
            <form
              key={id}
              action={action}
              className="flex min-w-0 flex-col gap-2"
              ref={!showRadios && focusOffer === id ? focusOfferControl : null}
            >
              <input type="hidden" name={CSRF_FIELD} value={review.csrfToken} />
              <input type="hidden" name={BASELINE_FIELD} value={review.tokens[id]} />
              {!showRadios && choiceTerms(id)}
              <Button
                type="submit"
                className="w-full"
                disabled={pending}
                aria-describedby={termsId(id)}
              >
                {state.kind === 'REVIEW_RETRY' && state.sample === id
                  ? 'بررسی دوبارهٔ پیشنهاد'
                  : 'بررسی پیشنهاد'}{' '}
                {samples[id]}
              </Button>
            </form>
          ) : null,
        )}
      </div>
      <div aria-live="polite">
        {pending ? (
          <p>
            {checking
              ? 'در حال بررسی وضعیت شبیه‌سازی…'
              : canReopen
                ? 'در حال بررسی…'
                : 'در حال بررسی دوبارهٔ پیشنهاد…'}
          </p>
        ) : state.kind === 'REVIEW_RETRY' && choices.includes(state.sample) ? (
          <Alert tone="info">
            پاسخ بررسی پیشنهاد {samples[state.sample]} دریافت نشد. برای دیدن شرایط، پیشنهاد را
            دوباره بررسی کنید.
          </Alert>
        ) : message ? (
          <div className="flex flex-col gap-2">
            <Alert tone="info">{message}</Alert>
            {state.kind === 'SALE_STORAGE_FAILED' &&
              choices.includes(state.previousTerms.sample) &&
              (!chooseOffer || selected === state.previousTerms.sample) && (
                <form action={action} className="flex flex-col gap-2">
                  <PreviousComparison previous={state.previousTerms} samples={samples} />
                  <input type="hidden" name={CSRF_FIELD} value={review.csrfToken} />
                  <input type="hidden" name={BASELINE_FIELD} value={state.saleReview.baseline} />
                  <Button type="submit" disabled={pending}>
                    بررسی دوبارهٔ پیشنهاد {samples[state.previousTerms.sample]}
                  </Button>
                </form>
              )}
            {state.kind === 'CHANGED' && state.repricing && (
              <RepricedOffer change={state.repricing} samples={samples} />
            )}
            {refreshControl}
            {restart &&
              (withinLimits ? (
                <form action={action}>
                  <input type="hidden" name={CSRF_FIELD} value={review.csrfToken} />
                  <input type="hidden" name={BASELINE_FIELD} value={restart.token} />
                  <Button type="submit" disabled={pending}>
                    بررسی دوبارهٔ پیشنهاد {samples[restart.sample]} با مبالغ تازه
                  </Button>
                </form>
              ) : (
                <p>مبالغ تازه با سقف‌های انتخابی شما سازگار نیست. به مقایسهٔ تازه بازگردید.</p>
              ))}
            {comparisonHref && (
              <a className="text-sm underline underline-offset-4" href={comparisonHref}>
                {renewal ? 'بازگشت به مقایسهٔ تازهٔ تمدید' : 'بازگشت به مقایسهٔ تازهٔ بیمه'}
              </a>
            )}
          </div>
        ) : reviewed || simulated ? (
          <OfferTerms
            state={state}
            samples={samples}
            review={review}
            refresh={refresh}
            renewalHref={renewalHref}
            source={reviewed || restored ? (source ?? preview?.current) : undefined}
            quote={restored ? quote : undefined}
            eligibleSamples={renewal ? choices : SAMPLES}
            overlapCandidates={overlapCandidates}
            saleHistoryLinks={saleHistoryLinks}
          />
        ) : null}
        {reviewed && refreshControl}
        {chosen && reopened && !pending && !receiptRequest && (
          <Alert tone="info">این رسید با شرایط فعلی تمدید قابل مقایسه نیست.</Alert>
        )}
        {receiptRequest && (
          <Button type="button" tone="secondary" onClick={() => refreshOffers(receiptRequest)}>
            مقایسهٔ رسید تمدید با پیشنهادهای تازه
          </Button>
        )}
        {!pending && reopened && (
          <ReceiptCeilings
            renewal={renewal}
            offer={state.offer}
            limits={limits ?? EMPTY_LIMITS}
            onChange={select}
            recordedPremium={recordedPremium}
          />
        )}
        {!pending && confirmation && recoveryUnavailable && (
          <Alert tone="info">
            پیگیری شبیه‌سازی برای این دارایی در سازمان فعلی در دسترس نیست. پس از فعال شدن پیگیری،
            صفحه را تازه کنید و پیشنهاد را دوباره بررسی کنید.
          </Alert>
        )}
        {!pending && confirmation && !recoveryUnavailable && (
          <form action={action} className="mt-3 flex flex-col gap-2">
            <input type="hidden" name={CSRF_FIELD} value={review.csrfToken} />
            <input
              type="hidden"
              name={checking ? statusField : SUBMISSION_FIELD}
              value={confirmation}
            />
            <p className="text-sm text-content-muted">
              {checking
                ? 'فقط وضعیت همین درخواست بررسی می‌شود. درخواست شبیه‌سازی دوباره ارسال نمی‌شود.'
                : 'این تأیید فقط برای شبیه‌سازی است و به پرداخت، صدور بیمه‌نامه یا ایجاد پوشش منجر نمی‌شود.'}
            </p>
            <Button type="submit">
              {checking
                ? 'بررسی وضعیت شبیه‌سازی'
                : state.kind === 'RETRY'
                  ? 'تلاش دوباره برای همان شبیه‌سازی'
                  : renewal
                    ? 'تأیید شبیه‌سازی تمدید'
                    : 'تأیید شبیه‌سازی پیشنهاد'}
            </Button>
          </form>
        )}
        {!pending && slot && state.kind === 'RETRY' && state.statusRetry && (
          <EarlierReceipts
            review={review}
            recoveryKey={review.recoveryKey}
            refresh={refresh}
            samples={samples}
            renewalHref={renewalHref}
            slot={slot}
            pendingReference={state.confirmation}
          />
        )}
        {!pending &&
          (reviewed || (reopened && (choices.length > 0 || (comparison.active && quote)))) && (
            <Button
              type="button"
              tone="secondary"
              className="mt-2 w-full"
              onClick={() => select(reopened ? 'LEAVE_RECEIPT' : undefined)}
            >
              {reopened
                ? 'بازگشت به انتخاب پیشنهاد'
                : 'کنار گذاشتن شرایط و بازگشت به انتخاب پیشنهاد'}
            </Button>
          )}
      </div>
    </div>
  );
}
