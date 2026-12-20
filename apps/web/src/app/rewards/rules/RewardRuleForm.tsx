'use client';

import { Label } from '@radix-ui/react-label';
import { useRef, useState, type FormEvent } from 'react';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Button, controlClassName, JalaliDateInput } from '@/ui';
import { submitRewardRule, type RuleState } from './actions';

const messages = {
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
}: {
  csrf: string;
  submission: { id: string; replay: string };
}): React.JSX.Element {
  const [state, setState] = useState<RuleState>({ kind: 'IDLE' });
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const retry = useRef<FormData | null>(null);
  const retrying = state.kind === 'UNCONFIRMED' || state.kind === 'IN_PROGRESS';
  const expired = state.kind === 'EXPIRED' || (state.kind === 'UNCONFIRMED' && state.expired);
  const locked =
    expired ||
    state.kind === 'REFUSED' ||
    state.kind === 'RESTRICTED' ||
    state.kind === 'UNAVAILABLE';

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (sending.current || state.kind === 'CREATED' || locked) return;
    const request = retry.current ?? new FormData(event.currentTarget);
    sending.current = true;
    setPending(true);
    try {
      const result = await submitRewardRule(state, request);
      if (result.kind === 'UNCONFIRMED' || result.kind === 'IN_PROGRESS') retry.current = request;
      if (retrying && result.kind !== 'CREATED' && result.kind !== 'EXPIRED') {
        setState({
          ...state,
          kind: 'UNCONFIRMED',
          ...(result.kind === 'UNCONFIRMED' && result.expired && { expired: true }),
        });
      } else setState(result);
    } catch {
      retry.current = request;
      // The action response itself may be lost. Keep the signed key even without a trace id.
      if (!retrying)
        setState({ kind: 'UNCONFIRMED', submissionId: submission.id, correlationId: '-' });
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  if (state.kind === 'CREATED')
    return (
      <p role="status">
        ثبت قاعدهٔ غیرفعال تأیید شد.{' '}
        <a className="underline" href="/rewards/rules#rules">
          مشاهدهٔ فهرست به‌روز
        </a>
      </p>
    );
  return (
    <form method="post" onSubmit={submit} className="space-y-4" aria-busy={pending}>
      <input type="hidden" name={CSRF_FIELD} value={csrf} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submission.id} />
      <input type="hidden" name={REPLAY_FIELD} value={submission.replay} />
      <fieldset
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
          <select id="periodType" name="periodType" className={controlClassName}>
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
              : messages[state.kind]}
        </p>
      )}
      <Button type="submit" disabled={pending || locked}>
        {pending ? 'در حال ارسال…' : retrying ? 'ارسال دوبارهٔ همین درخواست' : 'ثبت قاعدهٔ غیرفعال'}
      </Button>
    </form>
  );
}
