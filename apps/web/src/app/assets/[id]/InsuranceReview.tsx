'use client';

import { useActionState } from 'react';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { formatJalaliDateTime, formatMoney } from '@/lib/format';
import { policyCoverageLabel } from '@/lib/labels';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { InsuranceReviewForm } from '@/server/asset-records';
import { Alert, Button, Identifier } from '@/ui';
import { submitInsuranceReview, type InsuranceReviewState } from './insurance-actions';

type Labels = Record<keyof InsuranceReviewForm['tokens'], string>;

function reviewMessage(state: InsuranceReviewState): string | null {
  switch (state.kind) {
    case 'REFUSED':
      return state.reason === 'CSRF'
        ? 'فرم معتبر نیست. صفحه را تازه کنید.'
        : SESSION_REFUSAL_MESSAGES[state.reason];
    case 'CHANGED':
      return 'شرایط پیشنهاد تغییر کرده است. صفحه را تازه کنید و دوباره مقایسه کنید.';
    case 'UNAVAILABLE':
      return 'بررسی این پیشنهاد در دسترس نیست. صفحه را تازه کنید و دوباره تلاش کنید.';
    default:
      return null;
  }
}

export function InsuranceReview({
  review,
  samples,
}: {
  review: InsuranceReviewForm;
  samples: Labels;
}) {
  const [state, action, pending] = useActionState(
    submitInsuranceReview.bind(null, review.assetId, review.renewalPolicyId),
    { kind: 'IDLE' },
  );
  const message = reviewMessage(state);
  return (
    <div dir="rtl" className="flex flex-col gap-3">
      <h3 className="font-medium text-content">
        {review.renewalPolicyId === null
          ? 'بررسی آزمایشی بیمه‌نامهٔ جدید'
          : 'بررسی آزمایشی تمدید بیمه‌نامه'}
      </h3>
      <p className="text-sm text-content-muted">
        با انتخاب پیشنهاد، شرایط آن دوباره بررسی می‌شود. هیچ پرداختی انجام نمی‌شود، بیمه‌نامه‌ای
        صادر یا تمدید نمی‌شود و پوششی ایجاد نمی‌شود.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        {(['sampleA', 'sampleB'] as const).map((id) =>
          review.tokens[id] ? (
            <form key={id} action={action}>
              <input type="hidden" name={CSRF_FIELD} value={review.csrfToken} />
              <input type="hidden" name={BASELINE_FIELD} value={review.tokens[id]} />
              <Button type="submit" className="w-full" disabled={pending}>
                بررسی پیشنهاد {samples[id]}
              </Button>
            </form>
          ) : null,
        )}
      </div>
      <div aria-live="polite">
        {pending ? (
          <p>در حال بررسی دوبارهٔ پیشنهاد…</p>
        ) : message ? (
          <Alert tone="info">{message}</Alert>
        ) : state.kind === 'REVIEWED' ? (
          <div className="flex flex-col gap-2 rounded-lg border border-border p-4 text-sm">
            <h4 className="font-bold">شرایط آزمایشی {samples[state.sample]}</h4>
            <p>پوشش پیشنهادی {policyCoverageLabel(state.window.coverage)}</p>
            <p>
              از <Identifier>{formatJalaliDateTime(state.window.validFrom)}</Identifier> تا{' '}
              <Identifier>{formatJalaliDateTime(state.window.validTo)}</Identifier> به وقت تهران
            </p>
            <p>حق بیمهٔ نمونه {formatMoney(state.offer.premiumMinor)}</p>
            <p>فرانشیز نمونه {formatMoney(state.offer.deductibleMinor)}</p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
