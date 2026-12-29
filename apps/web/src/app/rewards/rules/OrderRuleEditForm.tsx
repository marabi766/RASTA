'use client';

import { Label } from '@radix-ui/react-label';
import { useRouter } from 'next/navigation';
import {
  useEffect,
  useId,
  useRef,
  useState,
  useTransition,
  type FormEvent,
  type ReactElement,
} from 'react';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { toJalaliInput } from '@/lib/format/jalali-input';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { OrderRuleEdit, OrderRuleEditReview } from '@/server/rewards-rules';
import { Button, controlClassName, JalaliDateInput } from '@/ui';
import { submitOrderRuleEdit, submitOrderRuleEditReview } from './actions';
import { instant } from './ruleInstant';

type Props = { csrf: string; draft: OrderRuleEdit; ended: boolean };
type Review = Extract<OrderRuleEditReview, { kind: 'READY' }>;
// Missing fields follow the fresh draft. An empty label or a null end is an explicit removal.
type Changes = { label?: string; validTo?: string | null };
type Opened = Pick<Props, 'draft' | 'ended'> & { changes: Changes };
type State =
  | { kind: 'RESTORING' | 'IDLE' }
  | { kind: 'EDIT'; error?: string }
  | { kind: 'STALE'; changes: Changes }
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
const checkboxClassName =
  'size-5 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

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

function unsentChanges(form: FormData, base: OrderRuleEdit): Changes {
  const changes: Changes = {};
  const label = form.get('label');
  const original = base.label ?? '';
  if (typeof label === 'string' && label !== original && label.trim() !== original)
    changes.label = label;
  const mode = form.get('endMode');
  const end = form.get('validTo');
  if (mode === 'SET' && typeof end === 'string') changes.validTo = end;
  if (mode === 'CLEAR') changes.validTo = null;
  return changes;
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

function Comparison({
  base,
  fresh,
  ended,
  changes,
  onContinue,
}: {
  base: OrderRuleEdit;
  fresh: OrderRuleEdit;
  ended: boolean;
  changes: Changes;
  onContinue: (selected: Changes) => void;
}): ReactElement {
  // Overlapping edits need a new choice for each revision.
  const id = useId();
  const [keepLabel, setKeepLabel] = useState(
    changes.label !== undefined && fresh.label === base.label,
  );
  const alreadyCleared = changes.validTo === null && fresh.validTo === null;
  const canKeepEnd = !ended && !alreadyCleared;
  const [keepEnd, setKeepEnd] = useState(
    changes.validTo !== undefined && fresh.validTo === base.validTo,
  );
  const selected: Changes = {};
  if (keepLabel && changes.label !== undefined) selected.label = changes.label;
  if (canKeepEnd && keepEnd && changes.validTo !== undefined) selected.validTo = changes.validTo;
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <Values title="نسخهٔ آغاز ویرایش" values={base} />
        <Values title="نسخهٔ تازه" values={fresh} />
      </div>
      <fieldset className="space-y-2">
        <legend className="font-bold">تغییرات ارسال‌نشدهٔ شما</legend>
        <p>
          برای موارد انتخاب‌نشده، مقدار نسخهٔ تازه حفظ می‌شود. پیش از ذخیره دوباره بازبینی کنید.
        </p>
        {changes.label !== undefined && (
          <Label className="flex min-h-11 cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              aria-labelledby={id + '-my-label'}
              className={checkboxClassName}
              checked={keepLabel}
              onChange={(event) => setKeepLabel(event.target.checked)}
            />
            <span id={id + '-my-label'} className="min-w-0 break-words">
              حفظ عنوان من <bdi>{changes.label.trim() || 'بدون عنوان'}</bdi>
            </span>
          </Label>
        )}
        {changes.validTo !== undefined && (
          <Label className="flex min-h-11 cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              aria-labelledby={id + '-my-end'}
              className={checkboxClassName}
              disabled={!canKeepEnd}
              checked={canKeepEnd && keepEnd}
              onChange={(event) => setKeepEnd(event.target.checked)}
            />
            <span id={id + '-my-end'}>
              حفظ تغییر پایان اعتبار من به وقت تهران{' '}
              {changes.validTo === null ? (
                'حذف تاریخ پایان'
              ) : (
                <bdi dir="ltr">{toJalaliInput(changes.validTo)}</bdi>
              )}
            </span>
          </Label>
        )}
        {alreadyCleared && <p>تاریخ پایان در نسخهٔ تازه حذف شده است.</p>}
        {ended && <p>اعتبار پیش‌نویس پایان یافته است. فقط عنوان را می‌توانید تغییر دهید.</p>}
        <Button type="button" onClick={() => onContinue(selected)}>
          {selected.label !== undefined || selected.validTo !== undefined
            ? 'حفظ انتخاب‌ها و ادامهٔ ویرایش'
            : 'ادامه با نسخهٔ تازه'}
        </Button>
      </fieldset>
    </>
  );
}

export function OrderRuleEditForm(props: Props): ReactElement {
  return <Editor key={props.draft.binding} {...props} />;
}

function Editor(props: Props): ReactElement {
  const id = useId();
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const { csrf } = props;
  // Sibling saves can refresh the list. Only pin the revision and key once editing starts.
  const [opened, setOpened] = useState<Opened | null>(null);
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

  function canEdit(): boolean {
    try {
      if (sessionStorage.getItem(storageKey) === null) return true;
      setState({ kind: 'CLOSED', error: unresolved });
    } catch {
      setState({ kind: 'CLOSED', error: storageError });
    }
    return false;
  }

  function openEditor(changes: Changes): void {
    if (!canEdit()) return;
    setOpened({ draft: props.draft, ended: props.ended, changes });
    setEndMode(changes.validTo === undefined ? 'KEEP' : changes.validTo === null ? 'CLEAR' : 'SET');
    setState({ kind: 'EDIT' });
  }

  function cancel(): void {
    setOpened(null);
    setEndMode('KEEP');
    setState({ kind: 'IDLE' });
  }

  function refreshDraft(): void {
    startRefresh(() => router.refresh());
  }

  async function reviewDraft(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (sending.current || state.kind !== 'EDIT' || !canEdit()) return;
    sending.current = true;
    setBusy(true);
    try {
      const form = new FormData(event.currentTarget);
      const review = await submitOrderRuleEditReview(form, null);
      if (review.kind === 'READY') setState({ kind: 'REVIEW', review });
      else if ('reason' in review)
        setState({ kind: 'CLOSED', error: SESSION_REFUSAL_MESSAGES[review.reason] });
      else if (review.kind === 'STALE') {
        if (!canEdit()) return;
        setState({ kind: 'STALE', changes: unsentChanges(form, base) });
        refreshDraft();
      } else if (review.kind === 'INVALID' || review.kind === 'UNAVAILABLE')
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
    <div dir="rtl" className="space-y-3 border-t border-border pt-3" aria-busy={busy || refreshing}>
      {(state.kind === 'RESTORING' || state.kind === 'IDLE') && (
        <div className="flex flex-wrap items-center gap-3">
          <span className="break-words">
            عنوان پیش‌نویس خرید <bdi>{base.label || 'بدون عنوان'}</bdi>
          </span>
          <Button
            type="button"
            tone="quiet"
            disabled={state.kind === 'RESTORING'}
            onClick={() => openEditor({})}
          >
            ویرایش پیش‌نویس خرید
          </Button>
        </div>
      )}
      <form key={opened?.draft.revision} method="post" hidden={!editing} onSubmit={reviewDraft}>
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
                defaultValue={opened?.changes.label ?? base.label ?? ''}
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
                  defaultValue={opened?.changes.validTo ?? ''}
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
            <Button type="button" tone="quiet" onClick={cancel}>
              انصراف
            </Button>
          </div>
        </fieldset>
      </form>
      {state.kind === 'STALE' && (
        <>
          <p role="alert">{errors.STALE}</p>
          {refreshing ? (
            <p role="status">در حال دریافت نسخهٔ تازه…</p>
          ) : props.draft.revision !== base.revision &&
            props.draft.submission.id !== base.submission.id ? (
            <Comparison
              key={props.draft.revision}
              base={base}
              fresh={props.draft}
              ended={props.ended}
              changes={state.changes}
              onContinue={openEditor}
            />
          ) : (
            <Button type="button" onClick={refreshDraft}>
              دریافت دوبارهٔ نسخهٔ تازه
            </Button>
          )}
          <Button type="button" tone="quiet" onClick={cancel}>
            انصراف
          </Button>
        </>
      )}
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
