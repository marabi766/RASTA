'use client';

import { Label } from '@radix-ui/react-label';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { OrderRuleEdit, OrderRuleEditReview } from '@/server/rewards-rules';
import { Button, controlClassName, JalaliDateInput } from '@/ui';
import { submitOrderRuleEdit, submitOrderRuleEditReview } from './actions';
import { instant } from './ruleInstant';

type Props = { csrf: string; draft: OrderRuleEdit; ended: boolean };
type Review = Extract<OrderRuleEditReview, { kind: 'READY' }>;
type State =
  | { kind: 'RESTORING' | 'IDLE' }
  | { kind: 'EDIT'; error?: string }
  | { kind: 'REVIEW' | 'RETRY'; review: Review; error?: string }
  | { kind: 'CLOSED'; error: string }
  | { kind: 'SAVED'; values: Review['after'] };

const errors = {
  REFUSED: 'نشست یا مجوز ویرایش این پیش‌نویس تأیید نشد.',
  EXPIRED: 'مهلت ارسال این ویرایش پایان یافته است. فهرست تازهٔ قواعد را بررسی کنید.',
  INVALID:
    'عنوان یا پایان اعتبار باید تغییر کند. پایان تازه باید در آینده و پس از آغاز اعتبار باشد.',
  STALE: 'پیش‌نویس تغییر کرده است. پیش از ویرایش، اطلاعات تازه را بررسی کنید.',
  UNAVAILABLE: 'بررسی پیش‌نویس ممکن نشد. کمی بعد دوباره تلاش کنید.',
  REJECTED: 'ویرایش پذیرفته نشد. اطلاعات پیش‌نویس و دسترسی خود را بررسی کنید.',
};
const unresolved = 'نتیجهٔ ویرایش مشخص نیست. پیش از هر ویرایش دیگری فهرست قواعد را بررسی کنید.';
const storageError = 'نگهداری یا بازیابی درخواست در این زبانه ممکن نشد. فهرست قواعد را بررسی کنید.';

function reference(csrf: string, binding: string): FormData {
  const form = new FormData();
  form.set(CSRF_FIELD, csrf);
  form.set('binding', binding);
  return form;
}

function discard(key: string, token: string): void {
  try {
    if (sessionStorage.getItem(key) === token) sessionStorage.removeItem(key);
  } catch {
    // A surviving envelope can only recover the original key within its signed window.
  }
}

function Values({ title, values }: { title: string; values: Review['before'] }): ReactElement {
  return (
    <div className="space-y-1">
      <h5 className="font-bold">{title}</h5>
      <dl>
        <dt className="text-sm text-content-muted">عنوان پیش‌نویس</dt>
        <dd className="break-words">
          <bdi>{values.label || 'بدون عنوان'}</bdi>
        </dd>
        <dt className="text-sm text-content-muted">پایان اعتبار به وقت تهران</dt>
        <dd>{values.validTo ? instant(values.validTo, true) : 'بدون تاریخ پایان'}</dd>
      </dl>
    </div>
  );
}

export function OrderRuleEditForm(props: Props): ReactElement {
  const id = useId();
  const { csrf } = props;
  // Sibling saves can refresh the list. Only pin the revision and key once editing starts.
  const [opened, setOpened] = useState<Pick<Props, 'draft' | 'ended'> | null>(null);
  const { draft: base, ended } = opened ?? props;
  const [state, setState] = useState<State>({ kind: 'RESTORING' });
  const [endMode, setEndMode] = useState('KEEP');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const { binding } = base;
  const storageKey = 'rewards.order-rule-edit.v1.' + binding;

  useEffect(() => {
    let active = true;
    async function restore(): Promise<State> {
      const token = sessionStorage.getItem(storageKey);
      if (token === null) return { kind: 'IDLE' };
      const review = await submitOrderRuleEditReview(reference(csrf, binding), token);
      if (review.kind === 'READY') return { kind: 'RETRY', review };
      if (active && review.kind === 'EXPIRED') discard(storageKey, token);
      const error =
        'reason' in review ? SESSION_REFUSAL_MESSAGES[review.reason] : errors[review.kind];
      return { kind: 'CLOSED', error: error + ' ' + unresolved };
    }
    void restore().then(
      (result) => {
        if (active) setState(result);
      },
      () => {
        if (active) setState({ kind: 'CLOSED', error: storageError });
      },
    );
    return () => {
      active = false;
    };
  }, [binding, csrf, storageKey]);

  async function reviewDraft(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (sending.current || state.kind !== 'EDIT') return;
    sending.current = true;
    setBusy(true);
    try {
      const review = await submitOrderRuleEditReview(new FormData(event.currentTarget), null);
      if (review.kind === 'READY') setState({ kind: 'REVIEW', review });
      else if ('reason' in review)
        setState({ kind: 'CLOSED', error: SESSION_REFUSAL_MESSAGES[review.reason] });
      else if (review.kind === 'INVALID' || review.kind === 'UNAVAILABLE')
        setState({ kind: 'EDIT', error: errors[review.kind] });
      else setState({ kind: 'CLOSED', error: errors[review.kind] });
    } catch {
      setState({ kind: 'EDIT', error: errors.UNAVAILABLE });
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
      // Preserve the exact request before dispatch. Never replace a different pending edit.
      if (!retry && sessionStorage.getItem(storageKey) === null)
        sessionStorage.setItem(storageKey, review.token);
      if (sessionStorage.getItem(storageKey) !== review.token) {
        setState({ kind: 'CLOSED', error: unresolved });
        return;
      }
      let result: Awaited<ReturnType<typeof submitOrderRuleEdit>>;
      try {
        result = await submitOrderRuleEdit(reference(csrf, binding), review.token);
      } catch {
        setState({ kind: 'RETRY', review });
        return;
      }
      if (result.kind === 'SAVED') {
        discard(storageKey, review.token);
        setState({ kind: 'SAVED', values: review.after });
      } else if (result.kind === 'UNCONFIRMED') {
        setState({ kind: 'RETRY', review });
      } else {
        const error =
          'reason' in result ? SESSION_REFUSAL_MESSAGES[result.reason] : errors[result.kind];
        // A refusal of a retry says nothing about the first attempt.
        if (!retry || result.kind === 'EXPIRED') discard(storageKey, review.token);
        if (
          result.kind === 'UNAVAILABLE' ||
          ('reason' in result && result.reason === 'SESSION_UNAVAILABLE')
        )
          setState({ kind: retry ? 'RETRY' : 'REVIEW', review, error });
        else setState({ kind: 'CLOSED', error: retry ? error + ' ' + unresolved : error });
      }
    } catch {
      setState({ kind: 'CLOSED', error: storageError + (retry ? ' ' + unresolved : '') });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const editing = state.kind === 'EDIT';
  return (
    <div dir="rtl" className="space-y-3 border-t border-border pt-3" aria-busy={busy}>
      {(state.kind === 'RESTORING' || state.kind === 'IDLE') && (
        <div className="flex flex-wrap items-center gap-3">
          <span className="break-words">
            عنوان پیش‌نویس خرید <bdi>{base.label || 'بدون عنوان'}</bdi>
          </span>
          <Button
            type="button"
            tone="quiet"
            disabled={state.kind === 'RESTORING'}
            onClick={() => {
              setOpened({ draft: props.draft, ended: props.ended });
              setState({ kind: 'EDIT' });
            }}
          >
            ویرایش پیش‌نویس خرید
          </Button>
        </div>
      )}
      <form key={base.revision} method="post" hidden={!editing} onSubmit={reviewDraft}>
        <fieldset disabled={busy || !editing} className="space-y-3">
          <legend className="font-bold">ویرایش پیش‌نویس غیرفعال خرید</legend>
          <input type="hidden" name={CSRF_FIELD} value={csrf} />
          <input type="hidden" name="binding" value={binding} />
          <input type="hidden" name="revision" value={base.revision} />
          <input type="hidden" name={SUBMISSION_FIELD} value={base.submission.id} />
          <input type="hidden" name={REPLAY_FIELD} value={base.submission.replay} />
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label id={id + '-label-text'} htmlFor={id + '-label'}>
                عنوان پیش‌نویس (اختیاری، تا ۲۰۰ نویسه)
              </Label>
              <input
                id={id + '-label'}
                aria-labelledby={id + '-label-text'}
                name="label"
                dir="auto"
                defaultValue={base.label ?? ''}
                maxLength={200}
                className={controlClassName}
              />
            </div>
            {ended ? (
              <>
                <input type="hidden" name="endMode" value="KEEP" />
                <p>اعتبار این پیش‌نویس پایان یافته است. فقط عنوان را می‌توانید تغییر دهید.</p>
              </>
            ) : (
              <div className="space-y-1">
                <Label htmlFor={id + '-mode'}>پایان اعتبار پیش‌نویس</Label>
                <select
                  id={id + '-mode'}
                  name="endMode"
                  className={controlClassName}
                  value={endMode}
                  onChange={(event) => setEndMode(event.target.value)}
                >
                  <option value="KEEP">بدون تغییر</option>
                  <option value="SET">تعیین تاریخ پایان تازه</option>
                  {base.validTo && <option value="CLEAR">حذف تاریخ پایان</option>}
                </select>
              </div>
            )}
            {!ended && endMode === 'SET' && (
              <div className="space-y-1">
                <Label htmlFor={id + '-end'}>پایان اعتبار تازه به وقت تهران</Label>
                <JalaliDateInput
                  id={id + '-end'}
                  name="validTo"
                  type="datetime-local"
                  step={1}
                  required
                  dir="ltr"
                  className={controlClassName}
                />
              </div>
            )}
          </div>
          {editing && state.error && <p role="alert">{state.error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit">بازبینی ویرایش</Button>
            <Button
              type="button"
              tone="quiet"
              onClick={(event) => {
                event.currentTarget.form?.reset();
                setEndMode('KEEP');
                setOpened(null);
                setState({ kind: 'IDLE' });
              }}
            >
              انصراف
            </Button>
          </div>
        </fieldset>
      </form>
      {(state.kind === 'REVIEW' || state.kind === 'RETRY') && (
        <>
          <h4 className="font-bold">بازبینی ویرایش پیش‌نویس خرید</h4>
          <div className="grid gap-3 sm:grid-cols-2">
            <Values title="پیش از ویرایش" values={state.review.before} />
            <Values title="پس از ویرایش" values={state.review.after} />
          </div>
          <p>قاعده غیرفعال می‌ماند. این ویرایش امتیاز یا اعتبار مالی ایجاد نمی‌کند.</p>
          {state.error && <p role="alert">{state.error}</p>}
          {state.kind === 'RETRY' && <p role="alert">{unresolved}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={busy} onClick={confirm}>
              {state.kind === 'RETRY' ? 'ارسال دوبارهٔ همین ویرایش' : 'تأیید و ذخیرهٔ ویرایش'}
            </Button>
            {state.kind === 'REVIEW' && (
              <Button
                type="button"
                tone="quiet"
                disabled={busy}
                onClick={() => setState({ kind: 'EDIT' })}
              >
                بازگشت به ویرایش
              </Button>
            )}
          </div>
        </>
      )}
      {state.kind === 'SAVED' && (
        <div role="status">
          <p>ذخیرهٔ ویرایش پیش‌نویس غیرفعال خرید تأیید شد.</p>
          <Values title="اطلاعات ثبت‌شده" values={state.values} />
        </div>
      )}
      {state.kind === 'CLOSED' && <p role="alert">{state.error}</p>}
      {(state.kind === 'CLOSED' || state.kind === 'SAVED') && (
        <Button type="button" tone="quiet" onClick={() => window.location.reload()}>
          دریافت فهرست تازه
        </Button>
      )}
    </div>
  );
}
