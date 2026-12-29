'use client';

import { plainText } from '@rasta/contracts';
import { useActionState, useId, useState } from 'react';
import { CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES, type SessionRefusal } from '@/lib/session-refusal';
import type { DecisionResult, ReviewResult } from '@/server/rfq-approver-decision';
import { Alert, Button, Field, controlClassName } from '@/ui';
import { formatCount } from '../../ProcurementFacts';
import { submitReview, submitDecision, submitDecisionReceipt } from './actions';

const CONFIRMATION = 'شرایط و مبلغ این گام را بررسی کردم.';
const REVIEW_UNKNOWN = 'نتیجهٔ ثبت بررسی مشخص نیست.';
const DECISION_UNKNOWN = 'نتیجهٔ ثبت تصمیم مشخص نیست.';
// Only the receipt lookup was refused. The usual write messages can suggest resending the decision.
const RECEIPT_REFUSAL_MESSAGES: Readonly<Record<SessionRefusal, string>> = {
  NO_SESSION: 'نشست شما پایان یافته است. دوباره وارد شوید.',
  NO_ORGANIZATION:
    'برای این ورود هیچ سازمانی انتخاب نشده است. با عضویت در همان سازمان دوباره وارد شوید.',
  SESSION_UNAVAILABLE: 'بررسی نشست شما موقتاً ممکن نیست.',
};
const GRANT_LABEL = 'تأیید این گام';
const REJECT_LABEL = 'رد این گام';
const MAX_REASON_LENGTH = 500;
const reasonText = plainText();

// Count as rfq-approver-decision does, leaving the draft and receipt payload untouched.
function rejectionError(reason: string): string | undefined {
  const parsed = reasonText.safeParse(reason);
  if (!parsed.success) return 'نویسه‌های کنترل جهت متن را از دلیل رد حذف کنید.';
  if (!parsed.data) return 'دلیل رد را وارد کنید.';
  const normalized = parsed.data.replace(/\r\n?/g, '\n').normalize('NFC');
  const excess = Array.from(normalized).length - MAX_REASON_LENGTH;
  if (excess > 0) return `برای ثبت دلیل رد، دست‌کم ${formatCount(excess)} نویسه کم کنید.`;
  return undefined;
}

type ReviewState = ReviewResult | { kind: 'RETRY_REFUSED'; reason: SessionRefusal };

async function confirmReview(previous: ReviewState | null, form: FormData): Promise<ReviewState> {
  // A queued submission must not reopen a refused or already recorded review.
  if (previous && previous.kind !== 'UNKNOWN_OUTCOME' && previous.kind !== 'UNAVAILABLE')
    return previous;
  try {
    const result = await submitReview(form);
    if (previous?.kind !== 'UNKNOWN_OUTCOME' || result.kind === 'RECORDED') return result;
    // The refusal applies to this retry only. The original review may have been recorded.
    return result.kind === 'REFUSED' ? { kind: 'RETRY_REFUSED', reason: result.reason } : previous;
  } catch {
    return { kind: 'UNKNOWN_OUTCOME' };
  }
}

type StepControls = { csrf: string; refreshLink: React.ReactElement };
type ReviewControls = StepControls & { review: string };
type DecisionState =
  | DecisionResult
  | { kind: 'RECOVER'; original: FormData }
  | { kind: 'RECEIPT_REFUSED'; reason: SessionRefusal };
type DecisionControls = {
  result: Exclude<DecisionState, { kind: 'REFUSED' | 'RECEIPT_REFUSED' }> | null;
  action: (form: FormData) => void;
  pending: boolean;
};

export function ReviewForm({
  scope,
  ...props
}: ReviewControls & { scope: string }): React.JSX.Element {
  // Reset the checkbox, action results and any receipt retry together, before
  // rendering the next review. A late reply stays with the unmounted form.
  return <ScopedReview key={scope} {...props} />;
}

function ScopedReview(props: ReviewControls): React.JSX.Element {
  const [result, action, pending] = useActionState(confirmDecision, null);
  // Unmount the recorded proof and draft on refusal, keeping only the terminal result in this scope.
  if (result?.kind === 'RECEIPT_REFUSED')
    return (
      <Alert tone="danger" title={DECISION_UNKNOWN}>
        <p>{RECEIPT_REFUSAL_MESSAGES[result.reason]}</p>
        <p>تصمیم را دوباره ارسال نکنید. پس از دسترسی به کارتابل، وضعیت این گام را بررسی کنید.</p>
      </Alert>
    );
  if (result?.kind === 'REFUSED')
    return <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[result.reason]}</Alert>;
  return <ReviewStep {...props} decision={{ result, action, pending }} />;
}

function ReviewStep({
  csrf,
  review,
  refreshLink,
  decision,
}: ReviewControls & { decision: DecisionControls }): React.JSX.Element {
  const [result, action, pending] = useActionState(confirmReview, null);
  const confirmationId = useId();
  if (result?.kind === 'RETRY_REFUSED')
    return (
      <Alert tone="danger" title={REVIEW_UNKNOWN}>
        <p>{SESSION_REFUSAL_MESSAGES[result.reason]}</p>
        <p>پیش از ارسال دوباره، نتیجهٔ تلاش قبلی را در کارتابل بررسی کنید.</p>
      </Alert>
    );
  if (result?.kind === 'REFUSED')
    return <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[result.reason]}</Alert>;
  if (result?.kind === 'RECORDED')
    return (
      <>
        <Alert className="mt-4" tone="success" title="بررسی این گام ثبت شد.">
          ثبت بررسی به معنای تأیید یا رد درخواست یا صدور سفارش خرید نیست.
        </Alert>
        {'proof' in result ? (
          <DecisionForm {...decision} csrf={csrf} proof={result.proof} refreshLink={refreshLink} />
        ) : (
          refreshLink
        )}
      </>
    );

  const form = (
    <form action={action} aria-busy={pending} className="mt-4 flex flex-col items-start gap-3">
      <input type="hidden" name={CSRF_FIELD} value={csrf} />
      <input type="hidden" name="review" value={review} />
      {result?.kind === 'UNKNOWN_OUTCOME' && (
        <Alert tone="warning" title={REVIEW_UNKNOWN}>
          برای پیگیری با همان شناسه، از همین فرم دوباره تلاش کنید.
        </Alert>
      )}
      {result?.kind === 'UNAVAILABLE' && (
        <Alert tone="warning">ثبت بررسی تأیید نشد. این گام را دوباره به‌روزرسانی کنید.</Alert>
      )}
      <label htmlFor={confirmationId} className="flex items-center gap-2">
        <input
          id={confirmationId}
          aria-label={CONFIRMATION}
          type="checkbox"
          name="confirmed"
          value="yes"
          required
          disabled={pending}
        />
        {CONFIRMATION}
      </label>
      <p className="text-sm text-content-muted">
        با ثبت بررسی، درخواست تأیید یا رد نمی‌شود و سفارش خرید صادر نمی‌شود.
      </p>
      <Button type="submit" disabled={pending}>
        {pending
          ? 'در حال ثبت بررسی…'
          : result?.kind === 'UNKNOWN_OUTCOME'
            ? 'تلاش دوباره برای ثبت بررسی'
            : 'ثبت بررسی این گام'}
      </Button>
    </form>
  );
  return (
    <>
      {form}
      {refreshLink}
    </>
  );
}

// Retain the original request locally even if the server action reply itself is lost.
async function confirmDecision(
  previous: DecisionState | null,
  form: FormData,
): Promise<DecisionState> {
  if (previous && previous.kind !== 'INVALID' && previous.kind !== 'RECOVER') return previous;
  const recovery = previous?.kind === 'RECOVER' ? previous : null;
  try {
    if (recovery) {
      const receipt = await submitDecisionReceipt(recovery.original);
      if (receipt.kind === 'REFUSED') return { kind: 'RECEIPT_REFUSED', reason: receipt.reason };
      return receipt.kind === 'CONFIRMED' ? receipt : recovery;
    }
    const result = await submitDecision(form);
    if (result.kind !== 'UNKNOWN_OUTCOME') return result;
  } catch {
    // Only a matching receipt can settle the attempt.
  }
  return recovery ?? { kind: 'RECOVER', original: form };
}

function DecisionForm({
  csrf,
  proof,
  refreshLink,
  result,
  action,
  pending,
}: StepControls & DecisionControls & { proof: string }): React.JSX.Element {
  const grantId = useId();
  const rejectId = useId();
  const [choice, setChoice] = useState<'GRANT' | 'REJECT'>();
  const [reason, setReason] = useState('');
  const reasonError = choice === 'REJECT' ? rejectionError(reason) : undefined;
  const invalidDecision = !choice || reasonError !== undefined;
  if (result?.kind === 'UNAVAILABLE')
    return (
      <Alert className="mt-4" tone="warning" title="ثبت تصمیم تأیید نشد." actions={refreshLink}>
        برای دیدن وضعیت فعلی، همین گام را به‌روزرسانی کنید. تصمیم دوباره ارسال نمی‌شود و
        به‌روزرسانی، صدور سفارش خرید را تأیید نمی‌کند.
      </Alert>
    );
  if (result?.kind === 'CONFIRMED')
    return (
      <>
        <Alert
          tone="success"
          title={result.decision === 'APPROVED' ? 'تأیید این گام ثبت شد.' : 'رد این گام ثبت شد.'}
        >
          این رسید فقط مربوط به تصمیم همین گام است و صدور سفارش خرید را تأیید نمی‌کند.
        </Alert>
        {refreshLink}
      </>
    );
  const form = (
    <form
      dir="rtl"
      action={action}
      onSubmit={(event) => {
        if (result?.kind !== 'RECOVER' && invalidDecision) event.preventDefault();
      }}
      aria-busy={pending}
      className="mt-4 flex flex-col items-start gap-3"
    >
      {result?.kind === 'RECOVER' ? (
        <>
          <Alert tone="warning" title={DECISION_UNKNOWN}>
            فقط رسید همین تصمیم را پیگیری کنید. تصمیم دوباره ارسال نمی‌شود.
          </Alert>
          <Button type="submit" disabled={pending}>
            {pending ? 'در حال پیگیری…' : 'پیگیری رسید تصمیم'}
          </Button>
        </>
      ) : (
        <>
          <input type="hidden" name={CSRF_FIELD} value={csrf} />
          <input type="hidden" name="proof" value={proof} />
          <fieldset disabled={pending} className="flex flex-col gap-2">
            <legend>تصمیم شما برای این گام</legend>
            <label htmlFor={grantId} className="flex items-center gap-2">
              <input
                id={grantId}
                aria-label={GRANT_LABEL}
                type="radio"
                name="decision"
                value="GRANT"
                required
                checked={choice === 'GRANT'}
                onChange={() => setChoice('GRANT')}
              />
              {GRANT_LABEL}
            </label>
            <label htmlFor={rejectId} className="flex items-center gap-2">
              <input
                id={rejectId}
                aria-label={REJECT_LABEL}
                type="radio"
                name="decision"
                value="REJECT"
                required
                checked={choice === 'REJECT'}
                onChange={() => setChoice('REJECT')}
              />
              {REJECT_LABEL}
            </label>
            {choice === 'REJECT' && (
              <Field
                label="دلیل رد"
                required
                hint={`حداکثر ${formatCount(MAX_REASON_LENGTH)} نویسه`}
                error={reasonError}
              >
                {(control) => (
                  <textarea
                    {...control}
                    name="reason"
                    required
                    className={controlClassName}
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                  />
                )}
              </Field>
            )}
          </fieldset>
          {result?.kind === 'INVALID' && (
            <Alert tone="danger">
              انتخاب و دلیل رد را بررسی کنید. دلیل رد باید بین ۱ تا ۵۰۰ نویسه باشد.
            </Alert>
          )}
          <Button type="submit" disabled={pending || invalidDecision}>
            {pending ? 'در حال ثبت تصمیم…' : 'ثبت تصمیم این گام'}
          </Button>
        </>
      )}
    </form>
  );
  return (
    <>
      {form}
      {!pending && result?.kind !== 'RECOVER' && refreshLink}
    </>
  );
}
