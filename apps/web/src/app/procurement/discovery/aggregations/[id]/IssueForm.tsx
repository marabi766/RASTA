import { useEffect, useRef, useState, type FormEvent } from 'react';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { groupDigits, toLatinDigits, toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { scoringMethodLabel, tenderNatureLabel } from '@/lib/tender-fields';
import type { IssueFields, IssueResult } from '@/server/rfq-issue';
import {
  Alert,
  Button,
  ButtonLink,
  Field,
  Identifier,
  JalaliDateInput,
  controlClassName,
} from '@/ui';
import { loadRfqSuppliers, submitRfqIssue, type RfqSupplierPage } from './issue-actions';

function Invitees({ fields }: { fields: IssueFields }): React.JSX.Element {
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
                    onChange={(event) => toggle(organizationId, event.target.checked)}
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

export function IssueForm({
  fields,
  onLockChange,
  natures,
  maxCriteria,
}: {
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
  const [result, setResult] = useState<IssueResult | null>(null);
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const held = useRef<FormData | null>(null);
  const retry = result?.kind === 'UNCONFIRMED' ? result : null;
  async function send(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!ready || sending.current) return;
    if (!retry && !balanced) return;
    const post = retry ? held.current : new FormData(event.currentTarget);
    if (!post) return;
    // Only send the weights the buyer saw balanced. Retries reuse the sealed post.
    if (!retry && rows.some((row, i) => post.get(`weightBp.${i}`) !== row.weight)) return;
    sending.current = true;
    setPending(true);
    onLockChange?.('pending');
    try {
      const response = await submitRfqIssue(retry, post);
      held.current = response.kind === 'UNCONFIRMED' ? post : null;
      setResult(response);
      onLockChange?.(response.kind === 'INVALID' ? null : 'locked');
    } catch {
      onLockChange?.('locked');
      held.current = post;
      setResult(retry ?? { kind: 'UNCONFIRMED', correlationId: '-' });
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  if (result?.kind === 'CONFIRMED')
    return (
      <div className="flex flex-col items-start gap-3">
        <Alert tone="success">صدور استعلام تأیید شد.</Alert>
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
      onSubmit={send}
      autoComplete="off"
      spellCheck={false}
      className="flex flex-col gap-4"
    >
      {!retry && (
        <fieldset className="flex min-w-0 flex-col gap-4" disabled={!ready || pending}>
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
          <Invitees fields={fields} />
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
          نتیجه صدور هنوز تأیید نشده است. فقط همین درخواست را دوباره بررسی کنید یا وضعیت خرید تجمیعی
          را ببینید. شناسه پیگیری <Identifier>{retry.correlationId}</Identifier>
        </Alert>
      )}
      <Button type="submit" disabled={!ready || pending || (!retry && !balanced)}>
        {pending ? 'در حال بررسی…' : retry ? 'بررسی دوباره همین درخواست' : 'صدور استعلام محرمانه'}
      </Button>
    </form>
  );
}
