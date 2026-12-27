import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Fact, formatCount } from '@/app/procurement/ProcurementFacts';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { groupDigits, toLatinDigits, toPersianDigits } from '@/lib/format';
import { toJalaliInput } from '@/lib/format/jalali-input';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { scoringMethodLabel, tenderNatureLabel } from '@/lib/tender-fields';
import type { AggregationRecord } from '@/server/demands';
import type { IssueFields, IssueResult } from '@/server/rfq-issue';
import {
  Alert,
  Button,
  ButtonLink,
  Field,
  Identifier,
  IsolatedText,
  JalaliDateInput,
  controlClassName,
} from '@/ui';
import {
  checkRfqIssue,
  loadRfqSuppliers,
  submitRfqIssue,
  type RfqSupplierPage,
} from './issue-actions';

function Invitees({
  fields,
  onSelect,
}: {
  fields: IssueFields;
  onSelect: (id: string, name: string) => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState('');
  const [page, setPage] = useState<RfqSupplierPage | null>(null);
  const [history, setHistory] = useState<(string | null)[]>([]);
  const [loading, setLoading] = useState(false);
  const lines = draft.split('\n');
  const selected = new Set(lines.map((line) => line.trim()));

  async function browse(path: (string | null)[]): Promise<void> {
    if (loading) return;
    setLoading(true);
    try {
      const result = await loadRfqSuppliers({
        csrfToken: fields.csrfToken,
        baseline: fields.baseline,
        cursor: path.at(-1) ?? null,
      });
      if (result.kind === 'OK' && result.nextCursor && path.includes(result.nextCursor)) {
        setPage({ kind: 'UNAVAILABLE' });
        return;
      }
      setHistory(path);
      setPage(result);
    } catch {
      setPage({ kind: 'UNAVAILABLE' });
    } finally {
      setLoading(false);
    }
  }

  function toggle(id: string, checked: boolean): void {
    if (checked) {
      const prefix = draft.trimEnd();
      setDraft(prefix ? `${prefix}\n${id}` : id);
    } else {
      setDraft(lines.filter((line) => line.trim() !== id).join('\n'));
    }
  }

  return (
    <>
      {fields.canBrowseSuppliers && (
        <fieldset
          className="grid min-w-0 gap-3 rounded-lg border border-border p-4"
          disabled={loading}
          aria-busy={loading}
        >
          <legend className="px-2 font-medium">تأمین‌کنندگان کالا</legend>
          {loading && <p role="status">در حال دریافت فهرست…</p>}
          {page?.kind === 'REFUSED' && (
            <Alert tone="warning">دسترسی به فهرست تأیید نشد. شناسه‌ها را دستی وارد کنید.</Alert>
          )}
          {page?.kind === 'UNAVAILABLE' && (
            <Alert tone="warning">دریافت فهرست ممکن نشد. شناسه‌های واردشده حفظ شده‌اند.</Alert>
          )}
          {page?.kind === 'OK' ? (
            <>
              {page.items.length === 0 && <p>در این صفحه تأمین‌کننده‌ای برای انتخاب نیست.</p>}
              {page.items.map(({ organizationId, displayName }) => (
                <label
                  key={organizationId}
                  htmlFor={`invite-${organizationId}`}
                  className="flex flex-wrap items-center gap-2"
                >
                  <input
                    id={`invite-${organizationId}`}
                    aria-label={`${displayName} ${organizationId}`}
                    type="checkbox"
                    checked={selected.has(organizationId)}
                    onChange={(event) => {
                      if (event.target.checked) onSelect(organizationId, displayName);
                      toggle(organizationId, event.target.checked);
                    }}
                  />
                  <bdi className="break-words">{displayName}</bdi>
                  <Identifier>{organizationId}</Identifier>
                </label>
              ))}
              <div className="flex flex-wrap items-center gap-3">
                {history.length > 1 && (
                  <Button
                    type="button"
                    tone="quiet"
                    onClick={() => void browse(history.slice(0, -1))}
                  >
                    صفحه قبل
                  </Button>
                )}
                <span aria-live="polite">صفحه {toPersianDigits(String(history.length))}</span>
                {page.nextCursor && (
                  <Button
                    type="button"
                    tone="quiet"
                    onClick={() => void browse([...history, page.nextCursor])}
                  >
                    صفحه بعد
                  </Button>
                )}
              </div>
            </>
          ) : (
            page?.kind !== 'REFUSED' && (
              <Button type="button" tone="quiet" onClick={() => void browse([null])}>
                انتخاب از فهرست تأمین‌کنندگان
              </Button>
            )
          )}
        </fieldset>
      )}
      <Field
        label="شناسه سازمان‌های دعوت‌شده"
        hint="شناسه هر سازمان تأمین‌کننده را در یک سطر بنویسید. صلاحیت تأمین کالا هنگام صدور بررسی می‌شود."
        required
      >
        {(control) => (
          <textarea
            {...control}
            dir="ltr"
            rows={3}
            name="invitedSupplierOrganizationIds"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            className={controlClassName}
            required
          />
        )}
      </Field>
    </>
  );
}

const TOTAL_WEIGHT_BP = 10_000;

function parseWeight(raw: string): number | null {
  const digits = toLatinDigits(raw.trim());
  if (!/^\d+$/.test(digits)) return null;
  const weight = Number(digits);
  return weight >= 1 && weight <= TOTAL_WEIGHT_BP ? weight : null;
}

function formatWeight(weight: number): string {
  return toPersianDigits(groupDigits(String(weight)));
}

function Criterion({
  index,
  weight,
  onWeightChange,
  remove,
}: {
  index: number;
  weight: string;
  onWeightChange: (value: string) => void;
  remove?: () => void;
}): React.JSX.Element {
  const number = toPersianDigits(String(index + 1));
  return (
    <fieldset className="grid gap-3 rounded-lg border border-border p-4 sm:grid-cols-2">
      <legend className="px-2 font-medium">معیار {number}</legend>
      <Field
        label="کد معیار"
        hint="حروف لاتین یا عدد، با امکان استفاده از نقطه، خط تیره و زیرخط پس از نویسه اول"
        required
      >
        {(control) => (
          <input
            {...control}
            name={`code.${index}`}
            className={controlClassName}
            dir="ltr"
            maxLength={50}
            required
          />
        )}
      </Field>
      <Field label="عنوان معیار" hint="حداکثر ۲۰۰ نویسه" required>
        {(control) => (
          <input {...control} name={`label.${index}`} className={controlClassName} required />
        )}
      </Field>
      <Field label="روش امتیازدهی" required>
        {(control) => (
          <select
            {...control}
            className={controlClassName}
            name={`scoringMethod.${index}`}
            required
          >
            <option value="">انتخاب کنید</option>
            {['MANUAL_SCORE', 'PASS_FAIL'].map((method) => (
              <option key={method} value={method}>
                {scoringMethodLabel(method)}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field
        label="حداکثر امتیاز"
        hint="عدد صحیح از ۱ تا ۱٬۰۰۰٬۰۰۰ و برای قبول یا رد فقط ۱"
        required
      >
        {(control) => (
          <input
            {...control}
            name={`maxScore.${index}`}
            className={controlClassName}
            inputMode="numeric"
            required
          />
        )}
      </Field>
      <Field
        label="وزن به واحد پایه"
        hint="مثلاً ۲۵۰۰ برای ۲۵ درصد"
        error={
          weight !== '' && parseWeight(weight) === null
            ? 'وزن باید عدد صحیحی از ۱ تا ۱۰٬۰۰۰ باشد.'
            : undefined
        }
        required
      >
        {(control) => (
          <input
            {...control}
            name={`weightBp.${index}`}
            value={weight}
            onChange={(event) => onWeightChange(event.target.value)}
            className={controlClassName}
            inputMode="numeric"
            required
          />
        )}
      </Field>
      {remove && (
        <div className="self-center">
          <Button type="button" tone="quiet" onClick={remove}>
            حذف معیار {number}
          </Button>
        </div>
      )}
    </fieldset>
  );
}

interface Review {
  post: FormData;
  deadline: string;
  invitees: string[];
  weights: number[];
}

type IssueGroup = Pick<AggregationRecord, 'id' | 'productId' | 'demandCount' | 'totalQuantity'>;

function IssueReview({
  aggregation,
  review,
  names,
}: {
  aggregation: IssueGroup;
  review: Review;
  names: ReadonlyMap<string, string>;
}): React.JSX.Element {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const value = (name: string): string => String(review.post.get(name) ?? '').trim();
  return (
    <section
      aria-label="بازبینی استعلام محرمانه"
      className="grid min-w-0 gap-3 rounded-lg border border-border p-4"
    >
      <h3 ref={heading} tabIndex={-1} className="font-bold">
        بازبینی استعلام محرمانه
      </h3>
      <p>با تأیید شما، یک استعلام برای همه نیازهای زنده این تجمیع صادر می‌شود.</p>
      <dl className="grid gap-2 sm:grid-cols-2">
        <Fact label="شناسه تجمیع">
          <Identifier>{aggregation.id}</Identifier>
        </Fact>
        <Fact label="کالا">
          <Identifier>{aggregation.productId}</Identifier>
        </Fact>
        <Fact label="شمار نیازهای زنده">{formatCount(aggregation.demandCount)}</Fact>
        <Fact label="جمع مقدار نیازهای زنده">{formatCount(aggregation.totalQuantity)}</Fact>
        <div>
          <dt className="text-sm text-content-subtle">ماهیت خرید</dt>
          <dd>{tenderNatureLabel(value('procurementNature'))}</dd>
        </div>
        <div>
          <dt className="text-sm text-content-subtle">مهلت دریافت پیشنهادها به وقت تهران</dt>
          <dd>
            <bdi dir="ltr">{review.deadline}</bdi>
          </dd>
        </div>
      </dl>
      <h4 className="font-medium">
        تأمین‌کنندگان دعوت‌شده ({toPersianDigits(String(review.invitees.length))})
      </h4>
      <ul className="grid gap-2">
        {review.invitees.map((id) => (
          <li key={id} className="flex flex-wrap gap-2">
            {names.has(id) && <IsolatedText>{names.get(id)}</IsolatedText>}
            <Identifier>{id}</Identifier>
          </li>
        ))}
      </ul>
      <h4 className="font-medium">معیارهای ارزیابی</h4>
      <ol className="grid gap-2">
        {review.weights.map((weight, i) => (
          <li key={i} className="break-words border-t border-border pt-2">
            <IsolatedText className="font-medium">{value(`label.${i}`)}</IsolatedText>{' '}
            <Identifier>{value(`code.${i}`)}</Identifier>
            <p>
              {scoringMethodLabel(value(`scoringMethod.${i}`))}، حداکثر امتیاز{' '}
              <IsolatedText>{toPersianDigits(value(`maxScore.${i}`))}</IsolatedText>، وزن{' '}
              {formatWeight(weight)} واحد پایه
            </p>
          </li>
        ))}
      </ol>
      <p>پس از صدور، معیارها قابل تغییر نیستند.</p>
    </section>
  );
}

export function IssueForm({
  aggregation,
  fields,
  onLockChange,
  natures,
  maxCriteria,
}: {
  aggregation: IssueGroup;
  fields: IssueFields;
  onLockChange?: (state: 'pending' | 'locked' | null) => void;
  natures: readonly string[];
  maxCriteria: number;
}): React.JSX.Element {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const [rows, setRows] = useState([{ key: 0, weight: '' }]);
  const weights = rows.map((row) => parseWeight(row.weight));
  const allocated = weights.reduce<number>((sum, weight) => sum + (weight ?? 0), 0);
  const remaining = TOTAL_WEIGHT_BP - allocated;
  const hasInvalidWeight = weights.includes(null);
  const balanced = remaining === 0 && !hasInvalidWeight;
  const next = useRef(1);
  const [result, setResult] = useState<IssueResult | { kind: 'LINKED'; href: string } | null>(null);
  const [check, setCheck] = useState<'checking' | 'unresolved' | null>(null);
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const [names, setNames] = useState(new Map<string, string>());
  const [review, setReview] = useState<Review | null>(null);
  const retry = result?.kind === 'UNCONFIRMED' ? result : null;

  // Submitting the editor (including Enter) can only open the review.
  function preview(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!ready || sending.current || review || !balanced || !event.currentTarget.reportValidity())
      return;
    const post = new FormData(event.currentTarget);
    if (rows.some((row, i) => post.get(`weightBp.${i}`) !== row.weight)) return;
    const deadline = toJalaliInput(String(post.get('quotationClosingAt') ?? ''));
    if (!deadline) return;
    const invitees = String(post.get('invitedSupplierOrganizationIds') ?? '')
      .trim()
      .split(/\r?\n/)
      .map((id) => id.trim());
    if (invitees.includes('') || new Set(invitees).size !== invitees.length) {
      setResult({ kind: 'INVALID', message: 'در هر سطر یک شناسهٔ غیرتکراری وارد کنید.' });
      return;
    }
    setResult(null);
    setReview({ post, deadline, invitees, weights: weights.filter((weight) => weight !== null) });
  }

  async function checkLink(): Promise<void> {
    if (!review || !retry || sending.current) return;
    sending.current = true;
    setCheck('checking');
    try {
      const href = await checkRfqIssue({
        csrfToken: review.post.get(CSRF_FIELD),
        baseline: review.post.get(BASELINE_FIELD),
      });
      if (href) setResult({ kind: 'LINKED', href });
      setCheck(href ? null : 'unresolved');
    } catch {
      setCheck('unresolved');
    } finally {
      sending.current = false;
    }
  }

  async function send(): Promise<void> {
    if (!review || sending.current) return;
    // The signed baseline carries the submission ID. Never rebuild a reviewed post on retry.
    const { post } = review;
    sending.current = true;
    setCheck(null);
    setPending(true);
    onLockChange?.('pending');
    try {
      const response = await submitRfqIssue(retry, post);
      if (response.kind === 'INVALID') setReview(null);
      setResult(response);
      onLockChange?.(response.kind === 'INVALID' ? null : 'locked');
    } catch {
      onLockChange?.('locked');
      setResult(retry ?? { kind: 'UNCONFIRMED', correlationId: '-' });
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  if (result?.kind === 'CONFIRMED' || result?.kind === 'LINKED')
    return (
      <div dir="rtl" className="flex flex-col items-start gap-3">
        {result.kind === 'CONFIRMED' ? (
          <Alert tone="success">صدور استعلام تأیید شد.</Alert>
        ) : (
          <p role="status">برای این خرید تجمیعی استعلامی ثبت شده است.</p>
        )}
        <ButtonLink href={result.href}>مشاهده استعلام</ButtonLink>
      </div>
    );
  if (result?.kind === 'REFUSED')
    return <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[result.reason]}</Alert>;
  if (result?.kind === 'RELOAD') return <Alert tone="danger">{result.message}</Alert>;
  return (
    <form
      dir="rtl"
      method="post"
      onSubmit={preview}
      autoComplete="off"
      spellCheck={false}
      className="flex flex-col gap-4"
    >
      {!retry && (
        <fieldset
          hidden={!!review}
          className={review ? 'hidden' : 'flex min-w-0 flex-col gap-4'}
          disabled={!ready || !!review}
        >
          <input type="hidden" name={CSRF_FIELD} value={fields.csrfToken} />
          <input type="hidden" name={BASELINE_FIELD} value={fields.baseline} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="ماهیت خرید" required>
              {(control) => (
                <select {...control} name="procurementNature" className={controlClassName} required>
                  <option value="">انتخاب کنید</option>
                  {natures.map((nature) => (
                    <option key={nature} value={nature}>
                      {tenderNatureLabel(nature)}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="مهلت دریافت پیشنهادها به وقت تهران" required>
              {(control) => (
                <JalaliDateInput
                  {...control}
                  name="quotationClosingAt"
                  type="datetime-local"
                  className={controlClassName}
                  required
                />
              )}
            </Field>
          </div>
          <Invitees
            fields={fields}
            onSelect={(id, name) => setNames((current) => new Map(current).set(id, name))}
          />
          <p>مجموع وزن معیارها باید دقیقاً ۱۰٬۰۰۰ واحد پایه باشد.</p>
          {rows.map(({ key, weight }, index) => (
            <Criterion
              key={key}
              index={index}
              weight={weight}
              onWeightChange={(value) =>
                setRows((current) =>
                  current.map((row) => (row.key === key ? { ...row, weight: value } : row)),
                )
              }
              remove={
                rows.length > 1 ? () => setRows(rows.filter((row) => row.key !== key)) : undefined
              }
            />
          ))}
          <div>
            <Button
              type="button"
              tone="quiet"
              disabled={rows.length >= maxCriteria}
              onClick={() => setRows([...rows, { key: next.current++, weight: '' }])}
            >
              افزودن معیار
            </Button>
          </div>
          <div role="status" aria-atomic="true" className="text-sm">
            <p>مجموع وزن‌های معتبر {formatWeight(allocated)} واحد پایه است.</p>
            {remaining < 0 ? (
              <p className="text-danger-text">
                {formatWeight(-remaining)} واحد پایه بیش از حد مجاز است.
              </p>
            ) : (
              <p>{formatWeight(remaining)} واحد پایه باقی مانده است.</p>
            )}
            {hasInvalidWeight && <p>برای هر معیار یک وزن معتبر وارد کنید.</p>}
          </div>
        </fieldset>
      )}
      {result?.kind === 'INVALID' && <Alert tone="danger">{result.message}</Alert>}
      {retry && (
        <Alert tone="warning">
          نتیجه صدور هنوز تأیید نشده است. می‌توانید وضعیت استعلام را بدون ارسال دوباره درخواست بررسی
          کنید. شناسه پیگیری <Identifier>{retry.correlationId}</Identifier>
        </Alert>
      )}
      {check === 'unresolved' && (
        <p role="status">وضعیت استعلام هنوز مشخص نیست. درخواستی دوباره ارسال نشد.</p>
      )}
      {review ? (
        <>
          {!retry && <IssueReview aggregation={aggregation} review={review} names={names} />}
          <div className="flex flex-wrap gap-3">
            {!retry && (
              <Button
                type="button"
                tone="secondary"
                disabled={pending}
                onClick={() => setReview(null)}
              >
                ویرایش استعلام
              </Button>
            )}
            {retry && (
              <Button
                type="button"
                disabled={pending || check === 'checking'}
                onClick={() => void checkLink()}
              >
                {check === 'checking' ? 'در حال بررسی…' : 'بررسی وضعیت استعلام'}
              </Button>
            )}
            <Button
              type="button"
              tone={retry ? 'secondary' : 'primary'}
              disabled={pending || check === 'checking'}
              onClick={() => void send()}
            >
              {pending
                ? 'در حال ارسال…'
                : retry
                  ? 'ارسال دوباره همین درخواست'
                  : 'تأیید و صدور استعلام محرمانه'}
            </Button>
          </div>
        </>
      ) : (
        <Button type="submit" disabled={!ready || !balanced}>
          بازبینی استعلام محرمانه
        </Button>
      )}
    </form>
  );
}
