'use client';

import { Label } from '@radix-ui/react-label';
import { useRouter } from 'next/navigation';
import {
  useEffect,
  useRef,
  useState,
  useTransition,
  type FormEvent,
  type ReactElement,
} from 'react';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES, type SessionRefusal } from '@/lib/session-refusal';
import type {
  RecognitionOutcome,
  RecognitionPreview,
  RecognitionReview,
} from '@/server/rewards-rules';
import { Button, controlClassName } from '@/ui';
import { previewRecognitionRule, submitRecognitionRule } from './actions';
import { instant } from './ruleInstant';

type Props = {
  csrf: string;
  submission: { id: string; replay: string; expectedCurrentVersion: number };
};

const limits = { levels: 50, badges: 100 } as const;
const basisLabels = {
  PARTICIPATION_SCORE: 'شاخص مشارکت',
  REWARD_POINTS_CUMULATIVE: 'مجموع امتیازهای پاداش',
};

function Rows({ kind, onEdit }: { kind: keyof typeof limits; onEdit: () => void }): ReactElement {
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
              onClick={() => {
                onEdit();
                setRows(rows.filter((key) => key !== id));
              }}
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
        onClick={() => {
          onEdit();
          setRows([...rows, nextId.current++]);
        }}
      >
        افزودن {term}
      </Button>
    </fieldset>
  );
}

type PersonalPreview = Extract<RecognitionPreview, { kind: 'PREVIEW' }>;

function Standing({ result }: { result: PersonalPreview['current'] }): ReactElement {
  if (result.status === 'NO_RULE') return <p>هنوز نسخه‌ای ثبت نشده است.</p>;
  if (result.status === 'NO_BASIS') return <p>شاخص مشارکت برای این ارزیابی موجود نیست.</p>;
  const { basis, level, badges } = result;
  return (
    <>
      <p>
        {basisLabels[basis.kind]} شما، <strong>{toPersianDigits(String(basis.value))}</strong>
        {basis.participationRuleVersion !== null &&
          ` (نسخهٔ ${toPersianDigits(String(basis.participationRuleVersion))} قواعد مشارکت)`}
      </p>
      {level ? (
        <p>
          سطح <bdi>{level.name}</bdi> با حد نصاب {toPersianDigits(String(level.threshold))}
        </p>
      ) : (
        <p>بدون سطح</p>
      )}
      {badges.length ? (
        <ul aria-label="نشان‌ها" className="list-inside list-disc">
          {badges.map(({ name, threshold }, index) => (
            <li key={index}>
              نشان <bdi>{name}</bdi> با حد نصاب {toPersianDigits(String(threshold))}
            </li>
          ))}
        </ul>
      ) : (
        <p>بدون نشان</p>
      )}
    </>
  );
}

function Preview({ result }: { result: PersonalPreview }): ReactElement {
  return (
    <section
      aria-labelledby="recognition-preview"
      className="space-y-3 rounded-lg border border-border p-4"
    >
      <h4 id="recognition-preview" className="font-bold">
        پیش‌نمایش سطح و نشان‌های من
      </h4>
      <p className="text-sm text-content-muted">
        بر اساس داده‌های شما در سازمان جاری تا {instant(result.asOf, true)} به وقت تهران
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="min-w-0 space-y-2 break-words">
          <h5 className="font-bold">
            {result.currentVersion
              ? `نسخهٔ جاری ${toPersianDigits(String(result.currentVersion))}`
              : 'وضعیت جاری'}
          </h5>
          <Standing result={result.current} />
        </div>
        <div className="min-w-0 space-y-2 break-words">
          <h5 className="font-bold">نسخهٔ پیشنهادی</h5>
          <Standing result={result.proposed} />
        </div>
      </div>
    </section>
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
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  // The page keys the editor by session, organization and actor. Keep edits only in
  // these mounted controls and pin the original submission until recovery is explicit.
  const [{ csrf, submission }, setBase] = useState(props);
  const [conflictVersion, setConflictVersion] = useState<number | null>(null);
  const [lostScope, setLostScope] = useState(false);
  const [outcome, setOutcome] = useState<RecognitionOutcome | 'UNRESOLVED' | null>(null);
  const [refusal, setRefusal] = useState<SessionRefusal | null>(null);
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const [preview, setPreview] = useState<PersonalPreview | 'LOADING' | 'UNAVAILABLE' | null>(null);
  const previewRequest = useRef(0);
  const [review, setReview] = useState<{ request: FormData; details: RecognitionReview } | null>(
    null,
  );
  const basisControl = useRef<HTMLSelectElement>(null);
  const editing = useRef(false);
  const version = submission.expectedCurrentVersion;
  const currentVersion = props.submission.expectedCurrentVersion;
  const versionChanged = currentVersion !== version;
  const scopeChanged = lostScope || props.csrf !== csrf;
  const denied =
    scopeChanged ||
    outcome === 'REFUSED' ||
    (refusal !== null && refusal !== 'SESSION_UNAVAILABLE');
  // An unresolved retry may also have been refused. Drop its private values
  // without implying that the original write failed.
  const hideDraft = denied || outcome === 'UNRESOLVED';
  const retry = outcome === 'UNCONFIRMED';
  const editable =
    outcome === null || outcome === 'INVALID' || outcome === 'UNAVAILABLE' || outcome === 'STALE';
  const stale =
    !denied && editable && (outcome === 'STALE' || versionChanged || conflictVersion !== null);
  const closed = denied || stale || (!editable && !retry);
  const canResume =
    stale &&
    !pending &&
    !refreshing &&
    Number.isSafeInteger(currentVersion) &&
    currentVersion > version &&
    currentVersion >= (conflictVersion ?? version) &&
    props.submission.id.length > 0 &&
    props.submission.id !== submission.id &&
    props.submission.replay.length > 0 &&
    props.submission.replay !== submission.replay;

  useEffect(() => {
    if (!review && editing.current) {
      editing.current = false;
      basisControl.current?.focus();
    }
  }, [review, version]);
  function discardPreview(): void {
    // Edits can happen while an earlier request is still in flight.
    previewRequest.current++;
    setPreview(null);
  }
  useEffect(() => {
    // Out-of-order refreshes cannot revive an earlier confirmation.
    if (versionChanged) setConflictVersion((seen) => Math.max(seen ?? version, currentVersion));
    if (scopeChanged) setLostScope(true);
  }, [currentVersion, version, versionChanged, scopeChanged]);
  useEffect(() => {
    if (stale || hideDraft) {
      discardPreview();
      // An in-flight write may still require an exact, signed retry.
      if (!pending) setReview(null);
    }
  }, [stale, hideDraft, pending]);

  function resumeDraft(): void {
    if (!canResume || sending.current) return;
    discardPreview();
    editing.current = true;
    setReview(null);
    setOutcome(null);
    setRefusal(null);
    setConflictVersion(null);
    setBase(props);
  }

  async function previewDraft(form: HTMLFormElement | null): Promise<void> {
    if (sending.current || closed || review || preview === 'LOADING' || !form?.reportValidity())
      return;
    const request = ++previewRequest.current;
    setPreview('LOADING');
    setOutcome(null);
    setRefusal(null);
    let result: Awaited<ReturnType<typeof previewRecognitionRule>>;
    try {
      result = await previewRecognitionRule({ kind: 'IDLE' }, new FormData(form));
    } catch {
      result = { kind: 'UNAVAILABLE' };
    }
    if (request !== previewRequest.current) return;
    if (result.kind === 'PREVIEW' && result.currentVersion === version) {
      setPreview(result);
    } else if (result.kind === 'REFUSED' && 'reason' in result) {
      setPreview(null);
      setRefusal(result.reason);
    } else if (
      result.kind === 'INVALID' ||
      result.kind === 'REFUSED' ||
      result.kind === 'EXPIRED' ||
      result.kind === 'STALE'
    ) {
      setPreview(null);
      setOutcome(result.kind);
    } else {
      setPreview('UNAVAILABLE');
    }
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!review && preview !== 'LOADING') void send(new FormData(event.currentTarget));
  }
  async function send(request: FormData): Promise<void> {
    if (sending.current || closed) return;
    discardPreview();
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
      <fieldset
        key={hideDraft ? 'closed' : 'editor'}
        disabled={pending || review !== null || closed}
        className="space-y-4"
        onChange={discardPreview}
      >
        {!hideDraft && (
          <>
            <input type="hidden" name={CSRF_FIELD} value={csrf} />
            <input type="hidden" name={SUBMISSION_FIELD} value={submission.id} />
            <input type="hidden" name={REPLAY_FIELD} value={submission.replay} />
            <input type="hidden" name="expectedCurrentVersion" value={version} />
          </>
        )}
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
        <Rows kind="levels" onEdit={discardPreview} />
        <Rows kind="badges" onEdit={discardPreview} />
      </fieldset>
      {!review && !closed && !pending && (
        <div className="space-y-3">
          <p className="text-sm text-content-muted">
            پیش‌نمایش فقط داده‌های شما را در سازمان جاری بررسی می‌کند. هیچ نسخه‌ای ثبت یا فعال
            نمی‌شود.
          </p>
          <Button
            type="button"
            tone="secondary"
            disabled={preview === 'LOADING'}
            onClick={(event) => void previewDraft(event.currentTarget.form)}
          >
            پیش‌نمایش برای من
          </Button>
          <div aria-live="polite">
            {preview === 'LOADING' ? (
              <p role="status">در حال بررسی سطح و نشان‌های شما…</p>
            ) : preview === 'UNAVAILABLE' ? (
              <p role="alert">پیش‌نمایش در دسترس نیست. دوباره تلاش کنید.</p>
            ) : preview ? (
              <Preview result={preview} />
            ) : null}
          </div>
        </div>
      )}
      {review && !closed && <Review review={review.details} version={version} />}
      {scopeChanged ? (
        <p role="alert">
          {versionChanged && messages.STALE} {messages.REFUSED}
        </p>
      ) : pending ? (
        <p role="status">{review ? 'در حال ارسال درخواست…' : 'در حال بررسی نسخهٔ جاری…'}</p>
      ) : outcome === 'CREATED' ? (
        <p role="status">ثبت نسخهٔ {toPersianDigits(String(version + 1))} تأیید شد.</p>
      ) : stale ? (
        <p role="alert">{messages.STALE}</p>
      ) : (
        (refusal || outcome) && (
          <p role="alert">
            {refusal && SESSION_REFUSAL_MESSAGES[refusal]} {outcome && messages[outcome]}
          </p>
        )
      )}
      {stale ? (
        !pending && (
          <div className="space-y-3">
            <p>
              پیش‌نویس شما در همین صفحه نگه داشته شده است. پیش از ثبت، تغییرات و حذف‌ها را با نسخهٔ
              جاری دوباره بازبینی کنید.
            </p>
            {canResume ? (
              <>
                <p role="status">نسخهٔ جاری {toPersianDigits(String(currentVersion))} است.</p>
                <Button type="button" tone="secondary" onClick={resumeDraft}>
                  ادامهٔ ویرایش پیش‌نویس
                </Button>
              </>
            ) : (
              <Button
                type="button"
                tone="secondary"
                disabled={refreshing}
                onClick={() => startRefresh(() => router.refresh())}
              >
                {refreshing ? 'در حال دریافت نسخهٔ جاری…' : 'دریافت نسخهٔ جاری'}
              </Button>
            )}
          </div>
        )
      ) : closed ? (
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
        <Button type="submit" disabled={pending || preview === 'LOADING'}>
          بازبینی پیش از ثبت نسخه برای همهٔ سازمان‌ها
        </Button>
      )}
    </form>
  );
}
