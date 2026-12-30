'use client';

import { Label } from '@radix-ui/react-label';
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES, type SessionRefusal } from '@/lib/session-refusal';
import type { RecognitionOutcome, RecognitionReview } from '@/server/rewards-rules';
import { Button, controlClassName } from '@/ui';
import { submitRecognitionRule } from './actions';

type Props = {
  csrf: string;
  submission: { id: string; replay: string; expectedCurrentVersion: number };
};

const limits = { levels: 50, badges: 100 } as const;
const basisLabels = {
  PARTICIPATION_SCORE: 'شاخص مشارکت',
  REWARD_POINTS_CUMULATIVE: 'مجموع امتیازهای پاداش',
};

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

function ReviewTerms({
  review,
  kind,
}: {
  review: RecognitionReview;
  kind: keyof typeof limits;
}): ReactElement {
  const { items, removed } = review[kind];
  const title = kind === 'levels' ? 'سطح‌ها' : 'نشان‌ها';
  return (
    <div className="min-w-0 space-y-3 break-words">
      <h5 className="font-bold">{title}ی پیشنهادی</h5>
      {items.length === 0 ? (
        <p>موردی پیشنهاد نشده است.</p>
      ) : (
        <ol className="divide-y divide-border">
          {items.map((item) => (
            <li key={'code' in item ? item.code : item.name} className="py-2">
              <p>
                <bdi>{item.name}</bdi> {'code' in item && <bdi dir="ltr">({item.code})</bdi>} با حد
                نصاب {toPersianDigits(String(item.threshold))}
              </p>
              <p className="text-sm text-content-muted">
                {item.previous ? (
                  <>
                    در نسخهٔ جاری، <bdi>{item.previous.name}</bdi> با حد نصاب{' '}
                    {toPersianDigits(String(item.previous.threshold))}
                  </>
                ) : (
                  'جدید'
                )}
              </p>
            </li>
          ))}
        </ol>
      )}
      <h5 className="font-bold">
        {title}ی حذف‌شونده ({toPersianDigits(String(removed.length))})
      </h5>
      {removed.length === 0 ? (
        <p>موردی حذف نمی‌شود.</p>
      ) : (
        <ul className="list-inside list-disc">
          {removed.map((item, index) => (
            <li key={index}>
              <bdi>{item.name}</bdi> با حد نصاب {toPersianDigits(String(item.threshold))}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Review({ review, version }: { review: RecognitionReview; version: number }): ReactElement {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <section
      aria-labelledby="recognition-review"
      className="space-y-3 rounded-lg border border-border p-4"
    >
      <h4 id="recognition-review" ref={heading} tabIndex={-1} className="font-bold">
        بازبینی نسخهٔ پیشنهادی
      </h4>
      <p>
        {version === 0
          ? 'این نخستین نسخهٔ قواعد سطح و نشان‌ها خواهد بود.'
          : `نسخهٔ پیشنهادی ${toPersianDigits(String(version + 1))} جایگزین نسخهٔ جاری ${toPersianDigits(String(version))} خواهد شد.`}
      </p>
      <p>
        مبنای پیشنهادی، <strong>{basisLabels[review.basis]}</strong>
      </p>
      {review.currentBasis && <p>مبنای جاری، {basisLabels[review.currentBasis]}</p>}
      {review.currentBasis && (
        <p className="text-sm text-content-muted">
          سطح‌ها بر اساس نام و نشان‌ها بر اساس کد با نسخهٔ جاری مقایسه شده‌اند.
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <ReviewTerms kind="levels" review={review} />
        <ReviewTerms kind="badges" review={review} />
      </div>
      <p>با ثبت، این نسخه بلافاصله برای همهٔ سازمان‌ها اعمال می‌شود.</p>
    </section>
  );
}

const messages = {
  INVALID: 'مبنا، نام‌ها، کدها و حد نصاب‌ها را بررسی کنید. دست‌کم یک سطح یا نشان لازم است.',
  REFUSED: 'دسترسی یا اعتبار فرم تأیید نشد.',
  STALE: 'نسخهٔ جاری تغییر کرده است. پیش از ثبت، قواعد تازه را بررسی کنید.',
  EXPIRED: 'مهلت ارسال این فرم گذشته است. فهرست نسخه‌ها را بررسی کنید.',
  UNAVAILABLE: 'بررسی نسخهٔ جاری و مجوز ثبت ممکن نشد. دوباره تلاش کنید.',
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
  const [review, setReview] = useState<{ request: FormData; details: RecognitionReview } | null>(
    null,
  );
  const basisControl = useRef<HTMLSelectElement>(null);
  const editing = useRef(false);
  useEffect(() => {
    if (!review && editing.current) {
      editing.current = false;
      basisControl.current?.focus();
    }
  }, [review]);
  const retry = outcome === 'UNCONFIRMED';
  const closed =
    (refusal !== null && refusal !== 'SESSION_UNAVAILABLE') ||
    (outcome !== null && !retry && outcome !== 'INVALID' && outcome !== 'UNAVAILABLE');
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!review) void send(new FormData(event.currentTarget));
  }
  async function send(request: FormData): Promise<void> {
    if (sending.current || closed) return;
    sending.current = true;
    setPending(true);
    let result: Awaited<ReturnType<typeof submitRecognitionRule>>;
    try {
      result = await submitRecognitionRule(request, review?.details.token ?? null);
    } catch {
      result = review ? 'UNCONFIRMED' : 'UNAVAILABLE';
    }
    setRefusal(null);
    if (typeof result !== 'string') {
      if (result.kind === 'READY') {
        setReview({ request, details: result });
        setOutcome(null);
      } else {
        setRefusal(result.reason);
        const temporary = result.reason === 'SESSION_UNAVAILABLE';
        setOutcome(retry ? (temporary ? 'UNCONFIRMED' : 'UNRESOLVED') : null);
      }
    } else if (retry && result !== 'CREATED') {
      setOutcome(
        result === 'UNAVAILABLE' || result === 'UNCONFIRMED' ? 'UNCONFIRMED' : 'UNRESOLVED',
      );
    } else {
      setOutcome(result);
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
      <fieldset disabled={pending || review !== null || closed} className="space-y-4">
        <input type="hidden" name={CSRF_FIELD} value={csrf} />
        <input type="hidden" name={SUBMISSION_FIELD} value={submission.id} />
        <input type="hidden" name={REPLAY_FIELD} value={submission.replay} />
        <input type="hidden" name="expectedCurrentVersion" value={version} />
        <div className="space-y-1">
          <Label id="recognition-basis-label" htmlFor="recognition-basis">
            مبنای ارزیابی
          </Label>
          <select
            ref={basisControl}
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
            <option value="PARTICIPATION_SCORE">{basisLabels.PARTICIPATION_SCORE}</option>
            <option value="REWARD_POINTS_CUMULATIVE">{basisLabels.REWARD_POINTS_CUMULATIVE}</option>
          </select>
        </div>
        <p>دست‌کم یک سطح یا نشان وارد کنید. حد نصاب باید عدد صحیح از ۰ تا ۲٬۱۴۷٬۴۸۳٬۶۴۷ باشد.</p>
        <Rows kind="levels" />
        <Rows kind="badges" />
      </fieldset>
      {review && !closed && <Review review={review.details} version={version} />}
      {pending ? (
        <p role="status">{review ? 'در حال ارسال درخواست…' : 'در حال بررسی نسخهٔ جاری…'}</p>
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
      ) : review ? (
        <div className="flex flex-wrap gap-3">
          {!retry && (
            <Button
              type="button"
              tone="secondary"
              disabled={pending}
              onClick={() => {
                editing.current = true;
                setReview(null);
                setOutcome(null);
                setRefusal(null);
              }}
            >
              ویرایش پیش از ثبت
            </Button>
          )}
          <Button type="button" disabled={pending} onClick={() => void send(review.request)}>
            {retry ? 'ارسال دوبارهٔ همین درخواست' : 'ثبت نسخه برای همهٔ سازمان‌ها'}
          </Button>
        </div>
      ) : (
        <Button type="submit" disabled={pending}>
          بازبینی پیش از ثبت نسخه برای همهٔ سازمان‌ها
        </Button>
      )}
    </form>
  );
}
