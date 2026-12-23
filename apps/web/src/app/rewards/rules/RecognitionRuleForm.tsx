'use client';

import { Label } from '@radix-ui/react-label';
import { useRef, useState, type FormEvent, type ReactElement } from 'react';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES, type SessionRefusal } from '@/lib/session-refusal';
import type { RecognitionOutcome } from '@/server/rewards-rules';
import { Button, controlClassName } from '@/ui';
import { submitRecognitionRule } from './actions';

type Props = {
  csrf: string;
  submission: { id: string; replay: string; expectedCurrentVersion: number };
};

const limits = { levels: 50, badges: 100 } as const;

function Rows({ kind }: { kind: keyof typeof limits }): ReactElement {
  const [rows, setRows] = useState<number[]>([]);
  const nextId = useRef(0);
  const isBadge = kind === 'badges';
  const term = isBadge ? 'نشان' : 'سطح';
  return (
    <fieldset className="space-y-3">
      <legend className="font-bold">
        {term}‌ها ({toPersianDigits(String(rows.length))})
      </legend>
      <p className="text-sm text-content-muted">
        {isBadge
          ? 'کد هر نشان باید یکتا باشد و با حرف بزرگ لاتین شروع شود. از ۲ تا ۶۴ حرف بزرگ لاتین، رقم لاتین یا زیرخط استفاده کنید.'
          : 'نام هر سطح باید یکتا و حد نصاب آن بیشتر از سطح قبلی باشد.'}
      </p>
      <input type="hidden" name={kind} value={rows.length} />
      {rows.map((id, index) => {
        const prefix = `${kind}.${index}`;
        const number = toPersianDigits(String(index + 1));
        return (
          <div key={id} className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label id={`${prefix}.name-label`} htmlFor={`${prefix}.name`}>
                نام {term} {number}
              </Label>
              <input
                id={`${prefix}.name`}
                aria-labelledby={`${prefix}.name-label`}
                required
                name={`${prefix}.name`}
                maxLength={80}
                className={controlClassName}
              />
            </div>
            {isBadge && (
              <div className="space-y-1">
                <Label id={`${prefix}.code-label`} htmlFor={`${prefix}.code`}>
                  کد نشان {number}
                </Label>
                <input
                  id={`${prefix}.code`}
                  aria-labelledby={`${prefix}.code-label`}
                  required
                  name={`${prefix}.code`}
                  dir="ltr"
                  pattern="[A-Z][A-Z0-9_]{1,63}"
                  maxLength={64}
                  className={controlClassName}
                />
              </div>
            )}
            <div className="space-y-1">
              <Label id={`${prefix}.threshold-label`} htmlFor={`${prefix}.threshold`}>
                حد نصاب {term} {number}
              </Label>
              <input
                id={`${prefix}.threshold`}
                aria-labelledby={`${prefix}.threshold-label`}
                required
                name={`${prefix}.threshold`}
                dir="ltr"
                inputMode="numeric"
                pattern="[0-9۰-۹٠-٩]+"
                maxLength={10}
                className={controlClassName}
              />
            </div>
            <Button
              type="button"
              tone="quiet"
              onClick={() => setRows(rows.filter((key) => key !== id))}
            >
              حذف {term} {number}
            </Button>
          </div>
        );
      })}
      <Button
        type="button"
        tone="secondary"
        disabled={rows.length >= limits[kind]}
        onClick={() => setRows([...rows, nextId.current++])}
      >
        افزودن {term}
      </Button>
    </fieldset>
  );
}

const messages = {
  INVALID: 'مبنا، نام‌ها، کدها و حد نصاب‌ها را بررسی کنید. دست‌کم یک سطح یا نشان لازم است.',
  REFUSED: 'دسترسی یا اعتبار فرم تأیید نشد.',
  STALE: 'نسخهٔ جاری تغییر کرده است. پیش از ثبت، قواعد تازه را بررسی کنید.',
  EXPIRED: 'مهلت ارسال این فرم گذشته است. فهرست نسخه‌ها را بررسی کنید.',
  UNAVAILABLE: 'امکان بررسی مجوز ثبت فراهم نشد. دوباره تلاش کنید.',
  REJECTED: 'درخواست پذیرفته نشد. فهرست نسخه‌ها را بررسی کنید.',
  UNCONFIRMED:
    'نتیجهٔ ثبت مشخص نیست. فقط همین درخواست را دوباره بفرستید یا فهرست نسخه‌ها را بررسی کنید.',
  UNRESOLVED: 'نتیجهٔ درخواست قبلی همچنان مشخص نیست. پیش از هر اقدام، فهرست نسخه‌ها را بررسی کنید.',
};

export function RecognitionRuleForm(props: Props): ReactElement {
  // Keep the version the administrator saw, even when the route refreshes during a retry.
  const [{ csrf, submission }] = useState(props);
  const [outcome, setOutcome] = useState<RecognitionOutcome | 'UNRESOLVED' | null>(null);
  const [refusal, setRefusal] = useState<SessionRefusal | null>(null);
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const held = useRef<FormData | null>(null);
  const retry = outcome === 'UNCONFIRMED';
  const closed =
    (refusal !== null && refusal !== 'SESSION_UNAVAILABLE') ||
    (outcome !== null && !retry && outcome !== 'INVALID' && outcome !== 'UNAVAILABLE');
  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (sending.current || closed) return;
    const request = held.current ?? new FormData(event.currentTarget);
    sending.current = true;
    setPending(true);
    let result: Awaited<ReturnType<typeof submitRecognitionRule>>;
    try {
      result = await submitRecognitionRule(request);
    } catch {
      result = 'UNCONFIRMED';
    }
    setRefusal(typeof result === 'string' ? null : result.reason);
    if (typeof result !== 'string') {
      const temporary = result.reason === 'SESSION_UNAVAILABLE';
      setOutcome(held.current ? (temporary ? 'UNCONFIRMED' : 'UNRESOLVED') : null);
      if (!temporary) held.current = null;
    } else if (result === 'UNCONFIRMED' || (held.current && result === 'UNAVAILABLE')) {
      held.current = request;
      setOutcome('UNCONFIRMED');
    } else {
      setOutcome(held.current && result !== 'CREATED' ? 'UNRESOLVED' : result);
      held.current = null;
    }
    sending.current = false;
    setPending(false);
  }
  const version = submission.expectedCurrentVersion;
  return (
    <form
      method="post"
      dir="rtl"
      aria-label="ثبت قواعد سطح و نشان‌ها"
      onSubmit={submit}
      className="space-y-4 border-t border-border pt-4"
    >
      <h3 className="font-bold">ثبت نسخهٔ جدید سطح و نشان‌ها</h3>
      <p>
        {version
          ? `نسخهٔ مبنا ${toPersianDigits(String(version))} است. `
          : 'هنوز نسخه‌ای ثبت نشده است. '}
        نسخهٔ جدید بلافاصله برای همهٔ سازمان‌ها اعمال می‌شود. سطح‌ها و نشان‌هایی که وارد نکنید در
        نسخهٔ جدید وجود نخواهند داشت.
      </p>
      <fieldset disabled={pending || retry || closed} className="space-y-4">
        <input type="hidden" name={CSRF_FIELD} value={csrf} />
        <input type="hidden" name={SUBMISSION_FIELD} value={submission.id} />
        <input type="hidden" name={REPLAY_FIELD} value={submission.replay} />
        <input type="hidden" name="expectedCurrentVersion" value={version} />
        <div className="space-y-1">
          <Label id="recognition-basis-label" htmlFor="recognition-basis">
            مبنای ارزیابی
          </Label>
          <select
            id="recognition-basis"
            aria-labelledby="recognition-basis-label"
            name="basis"
            className={controlClassName}
            required
            defaultValue=""
          >
            <option value="" disabled>
              مبنا را انتخاب کنید
            </option>
            <option value="PARTICIPATION_SCORE">شاخص مشارکت</option>
            <option value="REWARD_POINTS_CUMULATIVE">مجموع امتیازهای پاداش</option>
          </select>
        </div>
        <p>دست‌کم یک سطح یا نشان وارد کنید. حد نصاب باید عدد صحیح از ۰ تا ۲٬۱۴۷٬۴۸۳٬۶۴۷ باشد.</p>
        <Rows kind="levels" />
        <Rows kind="badges" />
      </fieldset>
      {pending ? (
        <p role="status">در حال ارسال درخواست…</p>
      ) : outcome === 'CREATED' ? (
        <p role="status">ثبت نسخهٔ {toPersianDigits(String(version + 1))} تأیید شد.</p>
      ) : (
        (refusal || outcome) && (
          <p role="alert">
            {refusal && SESSION_REFUSAL_MESSAGES[refusal]} {outcome && messages[outcome]}
          </p>
        )
      )}
      {closed ? (
        <Button type="button" tone="secondary" onClick={() => window.location.reload()}>
          بازخوانی نسخه‌ها
        </Button>
      ) : (
        <Button type="submit" disabled={pending}>
          {retry ? 'ارسال دوبارهٔ همین درخواست' : 'ثبت نسخه برای همهٔ سازمان‌ها'}
        </Button>
      )}
    </form>
  );
}
