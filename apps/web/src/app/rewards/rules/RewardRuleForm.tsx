'use client';

import { Label } from '@radix-ui/react-label';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Button, controlClassName, JalaliDateInput } from '@/ui';
import { submitRewardRule, submitRewardRuleReview, type RuleState } from './actions';

const recoveryKey = 'rewards.inactive-order-rule.v1';
const maxTimerMs = 2_147_483_647;

function discard(token: string): void {
  try {
    if (sessionStorage.getItem(recoveryKey) === token) sessionStorage.removeItem(recoveryKey);
  } catch {
    // Cleanup is best effort. A surviving copy still carries the original key and deadline.
  }
}

type Held = { request: FormData; token: string; until: number };

const messages = {
  RECOVERY_FAILED:
    'بازیابی یا نگهداری درخواست در این زبانه ممکن نشد. صفحه را دوباره باز کنید و فهرست قواعد را بررسی کنید.',
  RESTRICTED: 'تا زمان تأیید رویداد تکمیل سفارش، ثبت قاعده حتی به‌صورت غیرفعال در دسترس نیست.',
  UNAVAILABLE: 'امکان ثبت قاعده تأیید نشد. صفحه را دوباره باز کنید.',
  REFUSED: 'دسترسی یا اعتبار فرم تأیید نشد. صفحه را دوباره باز کنید.',
  INVALID:
    'امتیاز و تاریخ‌ها را بررسی کنید. پایان باید پس از آغاز باشد. سقف و دوره را با هم وارد کنید یا هر دو را خالی بگذارید.',
  EXPIRED: 'مهلت ارسال این فرم گذشته است. پیش از ثبت دوباره، فهرست قواعد را بررسی کنید.',
  REJECTED: 'درخواست پذیرفته نشد. دسترسی و اطلاعات قاعده را بررسی کنید.',
  IN_PROGRESS: 'درخواست در حال بررسی است. پیش از ارسال دوباره، فهرست قواعد را بررسی کنید.',
  UNCONFIRMED:
    'نتیجهٔ ثبت مشخص نیست. فقط همین درخواست را دوباره بفرستید یا فهرست قواعد را بررسی کنید.',
};

export function RewardRuleForm({
  csrf,
  submission,
  ordersHref = '/rewards/rules',
}: {
  csrf: string;
  submission: { id: string; replay: string };
  ordersHref?: string;
}): React.JSX.Element {
  const [state, setState] = useState<RuleState | { kind: 'RECOVERY_FAILED' }>({ kind: 'IDLE' });
  const [checking, setChecking] = useState(true);
  const [pending, setPending] = useState(false);
  const [held, setHeld] = useState<Held | null>(null);
  const [restored, setRestored] = useState<Record<string, string> | null>(null);
  const sending = useRef(false);
  const mounted = useRef(false);
  const retrying = state.kind === 'UNCONFIRMED' || state.kind === 'IN_PROGRESS';
  const expired = state.kind === 'EXPIRED' || (state.kind === 'UNCONFIRMED' && state.expired);
  const locked =
    checking ||
    expired ||
    state.kind === 'RECOVERY_FAILED' ||
    state.kind === 'REFUSED' ||
    state.kind === 'RESTRICTED' ||
    state.kind === 'UNAVAILABLE';

  // The page remounts on login or acting organization changes. A refresh in the
  // same scope must not replace the reviewed request with a newly minted id.
  const [context] = useState({ csrf, id: submission.id });
  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    async function restore(): Promise<void> {
      try {
        const token = sessionStorage.getItem(recoveryKey);
        if (token === null) return;
        const form = new FormData();
        form.set(CSRF_FIELD, context.csrf);
        form.set(SUBMISSION_FIELD, context.id);
        const start = performance.now();
        const result = await submitRewardRuleReview(form, token);
        if (cancelled) return;
        if (result.kind !== 'READY') {
          if (!('reason' in result)) discard(token);
          setState(result.kind === 'INVALID' ? { kind: 'RECOVERY_FAILED' } : result);
          return;
        }
        const until = start + result.remainingMs;
        if (performance.now() >= until) {
          discard(token);
          setState({ kind: 'EXPIRED' });
          return;
        }
        const request = new FormData();
        request.set(CSRF_FIELD, context.csrf);
        for (const [name, value] of Object.entries(result.fields)) request.set(name, value);
        const submissionId = String(request.get(SUBMISSION_FIELD));
        setHeld({ request, token, until });
        setRestored(result.fields);
        setState({ kind: 'UNCONFIRMED', submissionId, correlationId: '-' });
      } catch {
        if (!cancelled) setState({ kind: 'RECOVERY_FAILED' });
      } finally {
        if (!cancelled) setChecking(false);
      }
    }
    void restore();
    return () => {
      cancelled = true;
      mounted.current = false;
    };
  }, [context]);

  useEffect(() => {
    if (!held) return;
    let timer: ReturnType<typeof setTimeout>;
    function expire(copy: Held): void {
      const remaining = copy.until - performance.now();
      if (remaining > 0) {
        timer = setTimeout(() => expire(copy), Math.min(remaining, maxTimerMs));
        return;
      }
      discard(copy.token);
      setHeld(null);
      setRestored(null);
      setPending(false);
      setState({ kind: 'EXPIRED' });
    }
    expire(held);
    return () => clearTimeout(timer);
  }, [held]);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (sending.current || state.kind === 'CREATED' || locked) return;
    const request = held?.request ?? new FormData(event.currentTarget);
    sending.current = true;
    setPending(true);
    let dispatched: Held | null = null;
    try {
      let copy = held;
      if (!copy) {
        const start = performance.now();
        const review = await submitRewardRuleReview(request, null);
        if (!mounted.current) return;
        if (review.kind !== 'READY') {
          setState(review);
          return;
        }
        if (sessionStorage.getItem(recoveryKey) !== null) {
          setState({ kind: 'RECOVERY_FAILED' });
          return;
        }
        copy = { request, token: review.token, until: start + review.remainingMs };
        sessionStorage.setItem(recoveryKey, copy.token);
      }
      if (sessionStorage.getItem(recoveryKey) !== copy.token) {
        setState({ kind: 'RECOVERY_FAILED' });
        return;
      }
      if (performance.now() >= copy.until) {
        discard(copy.token);
        setHeld(null);
        setRestored(null);
        setState({ kind: 'EXPIRED' });
        return;
      }
      setHeld(copy);
      dispatched = copy;
      const result = await submitRewardRule(state, request);
      // An overdue response can still prove creation, but cannot reopen a retry.
      if (result.kind !== 'CREATED' && performance.now() >= copy.until) return;
      const settled =
        result.kind === 'CREATED' ||
        result.kind === 'EXPIRED' ||
        (result.kind === 'UNCONFIRMED' && result.expired);
      if (
        settled ||
        (!retrying && result.kind !== 'UNCONFIRMED' && result.kind !== 'IN_PROGRESS')
      ) {
        discard(copy.token);
        setHeld(null);
        setRestored(null);
      }
      if (retrying && result.kind !== 'CREATED' && result.kind !== 'EXPIRED') {
        setState({
          ...state,
          kind: 'UNCONFIRMED',
          ...(result.kind === 'UNCONFIRMED' && result.expired && { expired: true }),
        });
      } else setState(result);
    } catch {
      if (!dispatched) setState({ kind: 'RECOVERY_FAILED' });
      else if (!retrying && performance.now() < dispatched.until)
        setState({
          kind: 'UNCONFIRMED',
          submissionId: String(request.get(SUBMISSION_FIELD)),
          correlationId: '-',
        });
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  if (state.kind === 'CREATED')
    return (
      <p role="status">
        ثبت قاعدهٔ غیرفعال تأیید شد.{' '}
        <a className="underline" href={`${ordersHref}#rules`}>
          مشاهدهٔ همهٔ قواعد تکمیل سفارش
        </a>
      </p>
    );
  return (
    <form method="post" onSubmit={submit} className="space-y-4" aria-busy={pending || checking}>
      <input type="hidden" name={CSRF_FIELD} value={csrf} />
      <input
        type="hidden"
        name={SUBMISSION_FIELD}
        value={restored?.[SUBMISSION_FIELD] ?? submission.id}
      />
      <input
        type="hidden"
        name={REPLAY_FIELD}
        value={restored?.[REPLAY_FIELD] ?? submission.replay}
      />
      <fieldset
        key={restored ? 'restored' : 'draft'}
        disabled={pending || locked || retrying}
        className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3"
      >
        <div className="space-y-1">
          <Label id="points-label" htmlFor="points">
            امتیاز هر سفارش
          </Label>
          <input
            id="points"
            name="points"
            defaultValue={restored?.points}
            aria-labelledby="points-label"
            required
            dir="ltr"
            inputMode="numeric"
            pattern="[0-9۰-۹٠-٩]+"
            maxLength={7}
            className={controlClassName}
          />
          <p className="text-sm text-content-muted">از ۱ تا ۱٬۰۰۰٬۰۰۰ امتیاز</p>
        </div>
        <div className="space-y-1">
          <Label id="periodCap-label" htmlFor="periodCap">
            سقف امتیاز هر فرد در دوره (اختیاری)
          </Label>
          <input
            id="periodCap"
            name="periodCap"
            defaultValue={restored?.periodCap}
            aria-labelledby="periodCap-label"
            dir="ltr"
            inputMode="numeric"
            pattern="[0-9۰-۹٠-٩]+"
            maxLength={8}
            className={controlClassName}
          />
          <p className="text-sm text-content-muted">از ۱ تا ۱۰٬۰۰۰٬۰۰۰ امتیاز</p>
        </div>
        <div className="space-y-1">
          <Label htmlFor="periodType">دورهٔ سقف امتیاز</Label>
          <select
            id="periodType"
            name="periodType"
            defaultValue={restored?.periodType}
            className={controlClassName}
          >
            <option value="">بدون سقف</option>
            <option value="DAY">روزانه</option>
            <option value="WEEK">هفتگی</option>
            <option value="MONTH">ماهانه</option>
          </select>
        </div>
        {(['validFrom', 'validTo'] as const).map((name) => (
          <div className="space-y-1" key={name}>
            <Label htmlFor={name}>
              {name === 'validFrom' ? 'آغاز اعتبار' : 'پایان اعتبار (اختیاری)'} به وقت تهران
            </Label>
            <JalaliDateInput
              id={name}
              name={name}
              defaultValue={restored?.[name]}
              type="datetime-local"
              step={1}
              required={name === 'validFrom'}
              dir="ltr"
              className={controlClassName}
            />
          </div>
        ))}
      </fieldset>
      {state.kind !== 'IDLE' && (
        <p role="alert" className="text-sm text-danger">
          {'reason' in state
            ? SESSION_REFUSAL_MESSAGES[state.reason]
            : expired
              ? messages.EXPIRED
              : state.kind === 'REJECTED'
                ? (state.message ?? messages.REJECTED)
                : messages[state.kind]}
        </p>
      )}
      {checking && <p role="status">در حال بررسی درخواست پیشین…</p>}
      <Button type="submit" disabled={pending || locked}>
        {pending ? 'در حال ارسال…' : retrying ? 'ارسال دوبارهٔ همین درخواست' : 'ثبت قاعدهٔ غیرفعال'}
      </Button>
    </form>
  );
}
