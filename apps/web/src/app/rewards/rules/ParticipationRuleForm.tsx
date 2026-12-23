'use client';

import { Label } from '@radix-ui/react-label';
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { ParticipationReview } from '@/server/rewards-rules';
import { Button, controlClassName } from '@/ui';
import { submitParticipationReview, submitParticipationRule } from './actions';

type Props = {
  csrf: string;
  binding: string;
  submission: { id: string; replay: string; expectedCurrentVersion: number };
};
type Review = Extract<ParticipationReview, { kind: 'READY' }>;
type State =
  | { kind: 'RESTORING'; token?: string }
  | { kind: 'RESTORE_UNAVAILABLE'; token: string }
  | { kind: 'EDIT'; error?: string }
  | { kind: 'REVIEW' | 'RETRY'; review: Review; sessionUnavailable?: boolean }
  | { kind: 'CLOSED'; error: string }
  | { kind: 'CREATED'; version: number };

const events = [
  { key: 'usage', trigger: 'USAGE_RECORDED', name: 'ثبت کارکرد' },
  { key: 'maintenance', trigger: 'MAINTENANCE_COMPLETED', name: 'تکمیل تعمیر و نگهداری' },
] as const;
const errors = {
  INVALID: 'بازه، وزن و سقف را بررسی کنید. دست‌کم یک نوع رویداد باید در محاسبه باشد.',
  EXPIRED: 'مهلت ثبت این درخواست پایان یافته است.',
  REFUSED: 'نشست یا مجوز ثبت معتبر نیست.',
  UNAVAILABLE: 'امکان ثبت قاعده در حال حاضر تأیید نشد.',
  STALE: 'نسخهٔ جاری تغییر کرده است. ابتدا نسخهٔ تازه را بخوانید و دوباره تصمیم بگیرید.',
  REJECTED: 'درخواست پذیرفته نشد. قواعد جاری را دوباره بررسی کنید.',
};
const unresolved = 'نتیجهٔ ثبت قبلی نامشخص است. پیش از هر اقدام، تاریخچهٔ نسخه‌ها را بررسی کنید.';
const storageError = 'دسترسی به درخواست ذخیره‌شده در این زبانه ممکن نیست.';

function discard(key: string, token: string): void {
  try {
    if (sessionStorage.getItem(key) === token) sessionStorage.removeItem(key);
  } catch {
    // Losing storage access after dispatch cannot change a confirmed outcome.
  }
}

function digits(value: number): string {
  return toPersianDigits(String(value));
}

function Count({ name, label, max }: { name: string; label: string; max: number }): ReactElement {
  const id = 'participation-' + name;
  return (
    <div className="space-y-1">
      <Label id={id + '-label'} htmlFor={id}>
        {label} (۱ تا {digits(max)})
      </Label>
      <input
        id={id}
        aria-labelledby={id + '-label'}
        name={name}
        required
        dir="ltr"
        inputMode="numeric"
        pattern="[0-9۰-۹٠-٩]+"
        maxLength={String(max).length}
        className={controlClassName}
      />
    </div>
  );
}

function EventFields({ event }: { event: (typeof events)[number] }): ReactElement {
  const [mode, setMode] = useState('');
  const id = 'participation-' + event.key;
  return (
    <fieldset className="grid gap-3 sm:grid-cols-3">
      <div className="space-y-1">
        <Label id={id + '-label'} htmlFor={id}>
          شمارش {event.name}
        </Label>
        <select
          id={id}
          aria-labelledby={id + '-label'}
          name={event.key}
          required
          value={mode}
          className={controlClassName}
          onChange={(e) => setMode(e.target.value)}
        >
          <option value="" disabled>
            انتخاب کنید
          </option>
          <option value="EXCLUDED">محاسبه نشود</option>
          <option value="UNLIMITED">بدون سقف تعداد</option>
          <option value="CAPPED">با سقف تعداد در هر بازه</option>
        </select>
      </div>
      {(mode === 'UNLIMITED' || mode === 'CAPPED') && (
        <Count name={event.key + 'Weight'} label={'وزن هر رویداد ' + event.name} max={1000} />
      )}
      {mode === 'CAPPED' && (
        <Count name={event.key + 'Cap'} label={'سقف تعداد ' + event.name} max={100_000} />
      )}
    </fieldset>
  );
}

function confirmation(csrf: string): FormData {
  const form = new FormData();
  form.set(CSRF_FIELD, csrf);
  return form;
}

export function ParticipationRuleForm({ binding, csrf, submission }: Props): ReactElement {
  const [base] = useState(submission);
  const [state, setState] = useState<State>({ kind: 'RESTORING' });
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const storageKey = 'rewards.participation.v1.' + binding;

  useEffect(() => {
    if (state.kind !== 'RESTORING') return;
    const expectedToken = state.token;
    let active = true;
    async function restore(): Promise<State> {
      const token = sessionStorage.getItem(storageKey);
      if (expectedToken !== undefined && token !== expectedToken)
        return { kind: 'CLOSED', error: unresolved };
      if (token === null) return { kind: 'EDIT' };
      const review = await submitParticipationReview(confirmation(csrf), token);
      if ('reason' in review) {
        return review.reason === 'SESSION_UNAVAILABLE'
          ? { kind: 'RESTORE_UNAVAILABLE', token }
          : { kind: 'CLOSED', error: SESSION_REFUSAL_MESSAGES[review.reason] + ' ' + unresolved };
      }
      if (active && review.kind === 'EXPIRED') {
        discard(storageKey, token);
        return { kind: 'CLOSED', error: errors.EXPIRED + ' ' + unresolved };
      }
      return review.kind === 'READY'
        ? { kind: 'RETRY', review }
        : { kind: 'CLOSED', error: unresolved };
    }
    void restore().then(
      (result) => {
        if (active) setState(result);
      },
      () => {
        if (active) setState({ kind: 'CLOSED', error: storageError + ' ' + unresolved });
      },
    );
    return () => {
      active = false;
    };
  }, [csrf, storageKey, state]);

  async function reviewDraft(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (sending.current || state.kind !== 'EDIT') return;
    sending.current = true;
    setBusy(true);
    try {
      const review = await submitParticipationReview(new FormData(event.currentTarget), null);
      if (review.kind === 'READY') setState({ kind: 'REVIEW', review });
      else if ('reason' in review)
        setState({
          kind: review.reason === 'SESSION_UNAVAILABLE' ? 'EDIT' : 'CLOSED',
          error: SESSION_REFUSAL_MESSAGES[review.reason],
        });
      else
        setState({
          kind: review.kind === 'INVALID' ? 'EDIT' : 'CLOSED',
          error: errors[review.kind],
        });
    } catch {
      setState({ kind: 'EDIT', error: 'بازبینی ممکن نشد. دوباره تلاش کنید.' });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  async function confirm(): Promise<void> {
    if (sending.current || (state.kind !== 'REVIEW' && state.kind !== 'RETRY')) return;
    const { review } = state;
    const retry = state.kind === 'RETRY';
    sending.current = true;
    setBusy(true);
    try {
      // A stale page must never replace a different pending attempt in this tab.
      if (!retry && !state.sessionUnavailable && sessionStorage.getItem(storageKey) === null)
        sessionStorage.setItem(storageKey, review.token);
      if (sessionStorage.getItem(storageKey) !== review.token) {
        setState({ kind: 'CLOSED', error: unresolved });
        return;
      }
      let result: Awaited<ReturnType<typeof submitParticipationRule>>;
      try {
        result = await submitParticipationRule(confirmation(csrf), review.token);
      } catch {
        result = { kind: 'UNCONFIRMED' };
      }
      if ('reason' in result) {
        if (result.reason === 'SESSION_UNAVAILABLE') {
          setState({ ...state, sessionUnavailable: true });
        } else {
          if (!retry) discard(storageKey, review.token);
          setState({
            kind: 'CLOSED',
            error: SESSION_REFUSAL_MESSAGES[result.reason] + (retry ? ' ' + unresolved : ''),
          });
        }
      } else if (result.kind === 'UNCONFIRMED' || (retry && result.kind === 'UNAVAILABLE')) {
        setState({ kind: 'RETRY', review });
      } else if (retry && result.kind === 'EXPIRED') {
        discard(storageKey, review.token);
        setState({ kind: 'CLOSED', error: errors.EXPIRED + ' ' + unresolved });
      } else if (retry && result.kind !== 'CREATED') {
        // A refusal of a retry cannot decide the outcome of the original request.
        setState({ kind: 'CLOSED', error: unresolved });
      } else {
        discard(storageKey, review.token);
        setState(
          result.kind === 'CREATED' ? result : { kind: 'CLOSED', error: errors[result.kind] },
        );
      }
    } catch {
      setState({
        kind: 'CLOSED',
        error: storageError + (retry ? ' ' + unresolved : ' درخواستی ارسال نشد.'),
      });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const review = state.kind === 'REVIEW' || state.kind === 'RETRY' ? state.review : null;
  const sessionUnavailable = 'sessionUnavailable' in state && state.sessionUnavailable;
  const version = review?.expectedCurrentVersion ?? base.expectedCurrentVersion;
  return (
    <div dir="rtl" className="space-y-4 border-t border-border pt-4" aria-busy={busy}>
      <h3 className="font-bold">ثبت نسخهٔ جدید شاخص مشارکت</h3>
      {state.kind === 'CREATED' ? (
        <p role="status">ثبت نسخهٔ {digits(state.version)} شاخص مشارکت تأیید شد.</p>
      ) : state.kind === 'RESTORE_UNAVAILABLE' ? (
        <>
          <p role="alert">
            {SESSION_REFUSAL_MESSAGES.SESSION_UNAVAILABLE} {unresolved}
          </p>
          <Button type="button" onClick={() => setState({ kind: 'RESTORING', token: state.token })}>
            بازیابی دوبارهٔ درخواست
          </Button>
        </>
      ) : state.kind === 'CLOSED' ? (
        <>
          <p role="alert">{state.error}</p>
          <Button type="button" tone="quiet" onClick={() => window.location.reload()}>
            دریافت نسخهٔ جاری
          </Button>
        </>
      ) : (
        <>
          <p>
            {version ? `نسخهٔ مبنا ${digits(version)} است. ` : 'این نخستین نسخه است. '}
            نسخهٔ جدید بلافاصله برای همهٔ سازمان‌ها اعمال می‌شود و جای همهٔ قواعد قبلی مشارکت را
            می‌گیرد. تغییر شاخص مشارکت موجودی قابل خرج را تغییر نمی‌دهد.
          </p>
          <form
            method="post"
            onSubmit={reviewDraft}
            hidden={!!review}
            aria-label="قواعد جدید مشارکت"
          >
            <fieldset disabled={busy || state.kind !== 'EDIT'} className="space-y-4">
              <p>
                برای دست‌کم یک رویداد، وزن و شیوهٔ شمارش را تعیین کنید. همهٔ اعداد باید صحیح باشند.
              </p>
              <input type="hidden" name={CSRF_FIELD} value={csrf} />
              <input type="hidden" name={SUBMISSION_FIELD} value={base.id} />
              <input type="hidden" name={REPLAY_FIELD} value={base.replay} />
              <input
                type="hidden"
                name="expectedCurrentVersion"
                value={base.expectedCurrentVersion}
              />
              <Count name="windowDays" label="طول بازهٔ متحرک به روز" max={366} />
              {events.map((event) => (
                <EventFields key={event.key} event={event} />
              ))}
              {state.kind === 'EDIT' && state.error && <p role="alert">{state.error}</p>}
              <Button type="submit">بازبینی قاعدهٔ مشارکت</Button>
            </fieldset>
          </form>
          {review && (
            <div className="space-y-3">
              <h4 className="font-bold">بازبینی بازهٔ {digits(review.windowDays)} روزه</h4>
              <ul className="space-y-2">
                {events.map((event) => {
                  const row = review.contributions.find(
                    (item) => item.triggerEvent === event.trigger,
                  );
                  return (
                    <li key={event.key}>
                      {event.name} —{' '}
                      {row
                        ? `وزن هر رویداد ${digits(row.weight)}، ${row.maxPerWindow === undefined ? 'بدون سقف تعداد' : `حداکثر ${digits(row.maxPerWindow)} رویداد در هر بازه`}`
                        : 'محاسبه نمی‌شود'}
                    </li>
                  );
                })}
              </ul>
              {(sessionUnavailable || state.kind === 'RETRY') && (
                <p role="alert">
                  {sessionUnavailable && SESSION_REFUSAL_MESSAGES.SESSION_UNAVAILABLE}{' '}
                  {state.kind === 'RETRY' &&
                    'نتیجهٔ ثبت نامشخص است. فقط همان درخواست را دوباره بفرستید.'}
                </p>
              )}
              <div className="flex flex-wrap gap-3">
                <Button type="button" disabled={busy} onClick={confirm}>
                  {state.kind === 'RETRY' || sessionUnavailable
                    ? 'تلاش دوباره با همان درخواست'
                    : 'تأیید و ثبت مشارکت برای همهٔ سازمان‌ها'}
                </Button>
                {state.kind === 'REVIEW' && !sessionUnavailable && (
                  <Button
                    type="button"
                    tone="quiet"
                    disabled={busy}
                    onClick={() => setState({ kind: 'EDIT' })}
                  >
                    ویرایش پیش از ثبت
                  </Button>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
