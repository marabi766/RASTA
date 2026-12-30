'use client';

import { startTransition, useActionState, useId, useState, type JSX } from 'react';
import { formatJalaliDateTime, toPersianDigits } from '@/lib/format';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { isSessionRefusal, SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { PaymentDetail } from '@/server/payment-intents';
import type { ReconciliationState, RequeueStatus } from '@/server/refund-reconciliation';
import { Button, controlClassName, Field } from '@/ui';
import { refreshRequeueStatus, submitProposal, submitRejection, submitRequeue } from './actions';

type Operation = 'propose' | 'reject' | 'requeue';

function message(state: ReconciliationState, operation: Operation): string {
  const proposing = operation === 'propose';
  const rejecting = operation === 'reject';
  switch (state.kind) {
    case 'IDLE':
      return '';
    case 'RESOLUTION_RECORDED':
      return proposing
        ? 'پیشنهاد شما ثبت شده است. این به معنی تکمیل بازپرداخت نیست. برای دیدن وضعیت کنونی صف را تازه کنید.'
        : 'رد پیشنهاد از سوی شما ثبت شده است. این به معنی تکمیل بازپرداخت نیست.';
    case 'REQUEUE_CONFIRMED':
      return 'رسید درخواست اصلی شما برای بازگرداندن به صف تأیید شد. این به معنی تکمیل بازپرداخت نیست.';
    case 'REQUEUE_RECORDED':
      return 'در سابقهٔ این پرونده، بازگرداندن به صف از سوی شما با همین دلیل ثبت شده است. رسید درخواست اصلی هنوز تأیید نشده است. این به معنی تکمیل بازپرداخت نیست.';
    case 'CONFIRMED':
      if (proposing)
        return 'پیشنهاد ثبت شد و در انتظار تأیید بررسی‌کنندهٔ دیگری است. ثبت پیشنهاد موجودی و مسدودی را تغییر نمی‌دهد. صف را تازه کنید.';
      if (rejecting)
        return 'پیشنهاد رد شد. وجهی جابه‌جا نشد و وضعیت مسدودی تغییر نکرد. صف را تازه کنید.';
      return 'درخواست بررسی دوباره ثبت شد. این به معنی تکمیل بازپرداخت نیست.';
    case 'CONFLICT':
      if (proposing) return 'ثبت پیشنهاد ممکن نشد. صف را تازه کنید و وضعیت پرونده را بررسی کنید.';
      if (rejecting) return 'رد پیشنهاد ممکن نشد. صف را تازه کنید و وضعیت پیشنهاد را بررسی کنید.';
      return 'بازگرداندن به صف ممکن نشد. ممکن است بررسی در جریان باشد یا پیشنهادی در انتظار تأیید باشد. صف را تازه کنید.';
    case 'STALE':
      return 'وضعیت یا اعتبار انتخاب تغییر کرده است. صف را تازه کنید و جزئیات را دوباره بخوانید.';
    case 'INVALID':
      if (proposing) return 'نتیجه، شناسهٔ مدرک و دلیل را بررسی و ثبت پیشنهاد را تأیید کنید.';
      if (rejecting) return 'دلیل را با ۳ تا ۵۰۰ نویسه بنویسید و رد پیشنهاد را تأیید کنید.';
      return 'دلیل را با ۳ تا ۵۰۰ نویسه بنویسید و بازگرداندن به صف را تأیید کنید.';
    case 'UNAVAILABLE':
      return 'بررسی درخواست ممکن نشد. کمی بعد صف را تازه کنید.';
    case 'UNCONFIRMED':
      if (state.retryAllowed && operation !== 'requeue')
        return 'در سابقهٔ فعلی، ثبت این درخواست دیده نشد. نتیجه همچنان نامشخص است. می‌توانید دوباره وضعیت را بررسی کنید یا با تأیید خودتان همین درخواست را دوباره بفرستید.';
      if (state.checked && operation !== 'requeue')
        return 'ثبت این درخواست قابل تأیید نبود. نتیجه همچنان نامشخص است. می‌توانید دوباره وضعیت را بررسی کنید.';
      if (state.checked)
        return 'ثبت بازگرداندن به صف قابل تأیید نبود. نتیجه همچنان نامشخص است. کمی بعد وضعیت همین پرونده را دوباره بررسی کنید یا صف را تازه کنید.';
      if (operation === 'requeue')
        return 'نتیجهٔ درخواست مشخص نیست. می‌توانید بدون ارسال دوباره، رسید درخواست و سابقهٔ همین پرونده را بررسی کنید.';
      return 'نتیجهٔ درخواست مشخص نیست. وضعیت همین پرونده را دوباره بررسی کنید.';
    case 'REFUSED':
      return isSessionRefusal(state.reason)
        ? SESSION_REFUSAL_MESSAGES[state.reason]
        : state.reason === 'CSRF'
          ? 'اعتبار فرم پایان یافته است. صفحه را تازه کنید.'
          : proposing
            ? 'اجازهٔ ثبت پیشنهاد برای این مورد را ندارید.'
            : rejecting
              ? 'اجازهٔ رد این پیشنهاد را ندارید.'
              : 'اجازهٔ بازگرداندن این مورد به صف را ندارید.';
  }
}

function gatewayOutcome(progress: PaymentDetail['progress']): string {
  switch (progress) {
    case 'REFUNDED':
    case 'REFUNDED_NOT_REVERSED':
      return 'درگاه بازپرداخت را گزارش کرده است.';
    case 'REFUND_DECLINED_RELEASE_PENDING':
      return 'درگاه درخواست بازپرداخت را رد کرده است.';
    case 'REFUND_REQUESTED':
      return 'درخواست بازپرداخت در حال بررسی است.';
    default:
      return 'نتیجهٔ بازپرداخت هنوز مشخص نیست.';
  }
}

export function PaymentEvidence({
  progress,
  posting,
}: {
  progress: PaymentDetail['progress'];
  posting?: JSX.Element;
}): JSX.Element {
  return (
    <dl className="grid gap-3 sm:grid-cols-2">
      <div>
        <dt className="text-sm text-content-muted">نتیجهٔ درگاه پرداخت</dt>
        <dd>{gatewayOutcome(progress)}</dd>
      </div>
      <div>
        <dt className="text-sm text-content-muted">سند برگشت در دفتر کل</dt>
        <dd>{posting ?? 'ثبت سند برگشت این پرداخت در دفتر کل قابل تأیید نیست.'}</dd>
      </div>
    </dl>
  );
}

function RequeueFollowUp({
  csrfToken,
  statusTicket,
}: {
  csrfToken: string;
  statusTicket: string;
}): JSX.Element {
  const [status, refresh, busy] = useActionState<RequeueStatus | null, FormData>(
    async (_, form) => {
      try {
        return await refreshRequeueStatus(form);
      } catch {
        return { kind: 'UNAVAILABLE' };
      }
    },
    null,
  );
  function check(): void {
    const form = new FormData();
    form.set(CSRF_FIELD, csrfToken);
    form.set('statusTicket', statusTicket);
    startTransition(() => refresh(form));
  }
  return (
    <div className="space-y-2" aria-busy={busy}>
      <Button type="button" disabled={busy} onClick={check}>
        {busy ? 'در حال بررسی…' : 'پیگیری وضعیت بازپرداخت'}
      </Button>
      {!busy && status?.kind === 'UNAVAILABLE' && (
        <p role="alert">
          وضعیت کنونی یا سند برگشت وجه قابل تأیید نیست. می‌توانید دوباره پیگیری کنید. درخواست
          تازه‌ای ارسال نشد.
        </p>
      )}
      {!busy && status?.kind === 'PENDING' && (
        <p role="status">
          پرونده در صف بررسی است. تعداد تلاش‌ها پس از بازگشت به صف{' '}
          {toPersianDigits(String(status.attempts))} است. زمان بررسی بعدی{' '}
          <time dateTime={status.nextAttemptAt}>{formatJalaliDateTime(status.nextAttemptAt)}</time>
        </p>
      )}
      {!busy && (status?.kind === 'CLOSED' || status?.kind === 'POSTED') && (
        <div role="status" className="space-y-2">
          <p>
            بررسی پرونده در{' '}
            <time dateTime={status.doneAt}>{formatJalaliDateTime(status.doneAt)}</time> پایان یافت.{' '}
            {status.kind === 'CLOSED' && 'پایان بررسی به معنی تأیید برگشت وجه نیست.'}
          </p>
          {status.progress && (
            <PaymentEvidence
              progress={status.progress}
              posting={
                status.kind === 'POSTED' ? (
                  <>
                    ثبت سند برگشت وجه در دفتر کل شبیه‌سازی‌شده تأیید شد. زمان ثبت{' '}
                    <time dateTime={status.postedAt}>{formatJalaliDateTime(status.postedAt)}</time>
                  </>
                ) : undefined
              }
            />
          )}
        </div>
      )}
      {!busy && status?.kind === 'CLOSED' && status.progress === null && (
        <p role="alert">
          وضعیت فعلی پرداخت قابل تأیید نیست. می‌توانید دوباره پیگیری کنید. درخواست تازه‌ای ارسال
          نشد.
        </p>
      )}
    </div>
  );
}

export function ReconciliationForm({
  operation,
  csrfToken,
  ticket,
  submissionId,
  paymentLink,
}: {
  operation: Operation;
  csrfToken: string;
  ticket: string;
  submissionId: string;
  paymentLink?: JSX.Element;
}): JSX.Element {
  const rejecting = operation === 'reject';
  const proposing = operation === 'propose';
  const label = proposing
    ? 'ثبت پیشنهاد بازپرداخت'
    : rejecting
      ? 'رد پیشنهاد'
      : 'بازگرداندن به صف بررسی';
  const submit = proposing ? submitProposal : rejecting ? submitRejection : submitRequeue;
  const confirmId = useId();
  const [outcome, setOutcome] = useState('');
  const [evidence, setEvidence] = useState('');
  const [reason, setReason] = useState('');

  function statusForm(): FormData {
    const form = new FormData();
    form.set(operation === 'requeue' ? 'checkRequeue' : 'checkResolution', '1');
    if (proposing) {
      form.set('providerOutcome', outcome);
      form.set('evidenceReference', evidence);
    }
    form.set(CSRF_FIELD, csrfToken);
    form.set(SUBMISSION_FIELD, submissionId);
    form.set('ticket', ticket);
    form.set('reason', reason);
    return form;
  }

  const [state, send, busy] = useActionState<ReconciliationState, FormData>(submitAndCheck, {
    kind: 'IDLE',
  });
  const retry = state.kind === 'UNCONFIRMED';
  const showForm = state.kind === 'IDLE' || state.kind === 'INVALID' || retry;
  const canConfirm = !retry || (operation !== 'requeue' && state.checked && state.retryAllowed);

  async function submitOnce(
    previous: ReconciliationState,
    form: FormData,
  ): Promise<ReconciliationState> {
    try {
      return await submit(previous, form);
    } catch {
      // The browser may also lose the server action's answer after dispatch.
      return {
        kind: 'UNCONFIRMED',
        correlationId: previous.kind === 'UNCONFIRMED' ? previous.correlationId : '-',
        submissionId: previous.kind === 'UNCONFIRMED' ? previous.submissionId : submissionId,
        checked: form.has('checkRequeue') || form.has('checkResolution'),
      };
    }
  }

  async function submitAndCheck(
    previous: ReconciliationState,
    form: FormData,
  ): Promise<ReconciliationState> {
    // A second click queued from an older render is never a new confirmation.
    if (previous !== state || !showForm) return previous;
    if (form.has('checkRequeue') || form.has('checkResolution')) return submitOnce(previous, form);
    if (!canConfirm) return previous;
    const result = await submitOnce(previous, form);
    // Read once per lost write. Checking the status can never dispatch a decision.
    return result.kind === 'UNCONFIRMED' ? submitOnce(result, statusForm()) : result;
  }

  function checkStatus(): void {
    startTransition(() => send(statusForm()));
  }

  return (
    <div dir="rtl" className="mt-4 space-y-3 border-t border-border pt-4 text-sm">
      {/* The signed queue selection expires when the task leaves the queue. */}
      {!busy && showForm && !retry && paymentLink}
      {state.kind !== 'IDLE' && (
        <p
          role={
            state.kind === 'CONFIRMED' ||
            state.kind === 'REQUEUE_CONFIRMED' ||
            state.kind === 'REQUEUE_RECORDED' ||
            state.kind === 'RESOLUTION_RECORDED'
              ? 'status'
              : 'alert'
          }
        >
          {message(state, operation)}
          {(state.kind === 'REQUEUE_RECORDED' || state.kind === 'RESOLUTION_RECORDED') && (
            <>
              {' '}
              زمان ثبت{' '}
              <time dateTime={state.recordedAt}>{formatJalaliDateTime(state.recordedAt)}</time>
            </>
          )}
        </p>
      )}
      {retry && (
        <Button type="button" disabled={busy} onClick={checkStatus}>
          بررسی وضعیت بدون ارسال دوباره
        </Button>
      )}
      {operation === 'requeue' &&
        (state.kind === 'CONFIRMED' ||
          state.kind === 'REQUEUE_CONFIRMED' ||
          state.kind === 'REQUEUE_RECORDED') &&
        state.statusTicket && (
          <RequeueFollowUp csrfToken={csrfToken} statusTicket={state.statusTicket} />
        )}
      {showForm && (
        <form action={send} className="space-y-3" aria-label={label}>
          <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
          <input type="hidden" name="ticket" value={ticket} />
          <input type="hidden" name={SUBMISSION_FIELD} value={submissionId} />
          {proposing && (
            <>
              <Field label="نتیجهٔ اعلام‌شده از سوی ارائه‌دهنده" required>
                {(props) => (
                  <select
                    {...props}
                    className={controlClassName}
                    name="providerOutcome"
                    required
                    value={outcome}
                    disabled={busy || retry}
                    onChange={(event) => setOutcome(event.target.value)}
                  >
                    <option value="" disabled>
                      نتیجه را انتخاب کنید
                    </option>
                    <option value="REFUNDED">وجه بازپرداخت شده است</option>
                    <option value="DECLINED">ارائه‌دهنده بازپرداخت را رد کرده است</option>
                    <option value="NOT_REACHED">درخواست به ارائه‌دهنده نرسیده است</option>
                  </select>
                )}
              </Field>
              {retry && <input type="hidden" name="providerOutcome" value={outcome} />}
              <Field
                label="شناسهٔ مدرک"
                required
                hint="فقط شناسهٔ پیگیری را وارد کنید. از ۳ تا ۱۲۸ نویسه با حروف لاتین یا عدد شروع کنید. نقطه، زیرخط، دونقطه، ممیز و خط تیره نیز مجازند. اطلاعات شخصی یا بانکی وارد نکنید."
              >
                {(props) => (
                  <input
                    {...props}
                    className={controlClassName}
                    name="evidenceReference"
                    dir="ltr"
                    required
                    autoComplete="off"
                    spellCheck={false}
                    minLength={3}
                    maxLength={128}
                    pattern="[A-Za-z0-9][A-Za-z0-9._:\/\-]{2,127}"
                    readOnly={busy || retry}
                    value={evidence}
                    onChange={(event) => setEvidence(event.target.value)}
                  />
                )}
              </Field>
            </>
          )}
          <Field
            label={
              proposing ? 'دلیل پیشنهاد' : rejecting ? 'دلیل رد پیشنهاد' : 'دلیل بازگرداندن به صف'
            }
            required
            hint="۳ تا ۵۰۰ نویسه بنویسید. اطلاعات بانکی یا شخصی وارد نکنید."
          >
            {(props) => (
              <textarea
                {...props}
                className={controlClassName}
                name="reason"
                required
                minLength={3}
                maxLength={500}
                rows={3}
                value={reason}
                readOnly={busy || retry}
                onChange={(event) => setReason(event.target.value)}
              />
            )}
          </Field>
          {canConfirm && (
            <>
              <label
                className="flex items-start gap-2"
                htmlFor={confirmId}
                id={confirmId + '-label'}
              >
                <input
                  id={confirmId}
                  aria-labelledby={confirmId + '-label'}
                  type="checkbox"
                  name="confirm"
                  value={operation}
                  required
                  disabled={busy}
                />
                {proposing
                  ? 'تأیید می‌کنم که فقط پیشنهاد بررسی بازپرداخت شبیه‌سازی‌شده ثبت شود. تصمیم نهایی با بررسی‌کنندهٔ دیگری است.'
                  : rejecting
                    ? 'تأیید می‌کنم که فقط این پیشنهاد رد شود. وجهی جابه‌جا نمی‌شود و وضعیت مسدودی تغییر نمی‌کند.'
                    : 'تأیید می‌کنم که تعداد تلاش‌ها صفر شود و وضعیت این بازپرداخت دوباره از ارائه‌دهنده پرسیده شود.'}
              </label>
              <Button type="submit" disabled={busy}>
                {busy ? 'در حال پردازش…' : retry ? 'ارسال دوبارهٔ همین درخواست' : label}
              </Button>
            </>
          )}
        </form>
      )}
    </div>
  );
}
