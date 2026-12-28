'use client';

import { MAX_AMOUNT_MINOR, plainText } from '@rasta/contracts';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { formatMoney, toLatinDigits } from '@/lib/format';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type {
  QuotationFields,
  QuotationReceipt,
  QuotationRefusal,
  ReceiptCheck,
} from '@/server/rfq-quotation';
import { Alert, Button, Field, Identifier, IsolatedText, controlClassName } from '@/ui';
import { Fact, formatCount, ProcurementTime } from '../../ProcurementFacts';
import {
  checkQuotationReceipt,
  submitQuotation,
  type QuotationActionResult,
} from './quotation-actions';

const refusalMessages: Record<QuotationRefusal, string> = {
  NO_SESSION: 'نشست شما پایان یافته است. دوباره وارد شوید.',
  NO_ORGANIZATION: 'برای ادامه با همان سازمان تأمین‌کننده وارد شوید.',
  SESSION_UNAVAILABLE: 'بررسی نشست شما موقتاً ممکن نیست. کمی بعد دوباره تلاش کنید.',
  STALE_FORM: 'نشست، سازمان یا دسترسی شما تغییر کرده یا اعتبار فرم پایان یافته است.',
  STALE_RECEIPT: 'نسخه یا وضعیت پیشنهاد تغییر کرده است. این فرم دیگر معتبر نیست.',
  WINDOW_CLOSED: 'مهلت ارسال این درخواست پایان یافته است.',
};

function Receipt({
  value,
  checked,
}: {
  value: QuotationReceipt;
  checked?: 'UNCHANGED' | 'UPDATED';
}): React.JSX.Element {
  return (
    <section aria-live="polite" className="flex flex-col gap-3">
      {checked ? (
        <Alert tone="info">
          {checked === 'UNCHANGED'
            ? 'رسید نسبت به پیش از ارسال تغییری نکرده است.'
            : 'آخرین رسید با وضعیت پیش از ارسال تفاوت دارد.'}{' '}
          این رسید نتیجه درخواست شما را تأیید نمی‌کند.
        </Alert>
      ) : (
        <Alert tone="success">
          {value.status === 'WITHDRAWN'
            ? 'انصراف قطعی ثبت شد.'
            : 'آخرین رسید تأییدشده پیشنهاد محرمانه را همراه شماره نسخه برای پیگیری نگه دارید.'}
        </Alert>
      )}
      <dl className="grid gap-3 sm:grid-cols-2">
        <Fact label="شناسه پیشنهاد">
          <Identifier>{value.quotationId}</Identifier>
        </Fact>
        <Fact label="وضعیت">{value.status === 'WITHDRAWN' ? 'انصراف ثبت شده' : 'ثبت شده'}</Fact>
        <Fact label="نسخه">{formatCount(value.revision)}</Fact>
        <Fact label="زمان دریافت">
          <ProcurementTime value={value.receivedAt} />
        </Fact>
        {value.withdrawnAt && (
          <Fact label="زمان انصراف">
            <ProcurementTime value={value.withdrawnAt} />
          </Fact>
        )}
        <Fact label="اثر انگشت محتوا">
          <Identifier>{value.contentCommitment}</Identifier>
        </Fact>
        <Fact label="رسید">
          <Identifier>{value.receipt}</Identifier>
        </Fact>
      </dl>
    </section>
  );
}

type Operation = 'NEW' | 'REVISE' | 'WITHDRAW';
type Criteria = readonly { code: string; label: string }[];

type Preview = bigint | null | 'INVALID' | 'OVERFLOW';
const priceErrors = {
  INVALID: 'قیمت واحد باید عدد صحیح مثبت، بدون صفر ابتدایی و حداکثر ۱۹ رقمی باشد.',
  OVERFLOW: 'مبلغ کل پیشنهاد از سقف مجاز بیشتر است. قیمت واحد را کاهش دهید.',
};

function quotationTotal(value: FormDataEntryValue | null, quantity: number): Preview {
  if (value === '') return null;
  if (typeof value !== 'string' || value.length > MAX_AMOUNT_MINOR.toString().length)
    return 'INVALID';
  const digits = toLatinDigits(value);
  if (!/^[1-9][0-9]*$/.test(digits)) return 'INVALID';
  const total = BigInt(digits) * BigInt(quantity);
  return total > MAX_AMOUNT_MINOR ? 'OVERFLOW' : total;
}

// Match rfq-quotation's canonical text for display. Keep the original form bytes for replay.
const MAX_TEXT = 2000;
const MAX_REVISION = 2_147_483_647;
const reviewText = plainText()
  .overwrite((value) => value.replace(/\r\n?/g, '\n').normalize('NFC'))
  .refine((value) => Array.from(value).length <= MAX_TEXT);

function prepareReview(post: FormData, criteria: Criteria, total: bigint) {
  const rawRevision = post.get('expectedRevision');
  const previous = typeof rawRevision === 'string' ? toLatinDigits(rawRevision) : '';
  if (post.get('operation') === 'REVISE') {
    if (!/^[1-9][0-9]{0,9}$/.test(previous) || Number(previous) >= MAX_REVISION) return null;
  } else if (post.get('operation') !== 'NEW' || rawRevision !== null) return null;

  const answers = [];
  for (const { code, label } of criteria) {
    const answer = reviewText.safeParse(post.get('answer.' + code));
    if (!answer.success || !answer.data) return null;
    answers.push({ code, label, answer: answer.data });
  }
  const note = reviewText.safeParse(post.get('note'));
  if (!note.success) return null;
  return {
    post,
    revision: previous ? Number(previous) + 1 : 1,
    unit: toLatinDigits(String(post.get('unitPriceMinor'))),
    total,
    answers,
    note: note.data,
  };
}

export function QuotationForm({
  fields,
  initialReceipt = null,
  criteria,
}: {
  fields: QuotationFields | null;
  initialReceipt?: QuotationReceipt | null;
  criteria: Criteria;
}): React.JSX.Element {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const [current, setCurrent] = useState<QuotationFields | null>(fields);
  const [receipt, setReceipt] = useState<QuotationReceipt | null>(initialReceipt);
  const [operation, setOperation] = useState<Operation>(initialReceipt ? 'REVISE' : 'NEW');
  const [total, setTotal] = useState<Preview>(null);
  const [failure, setFailure] = useState<Exclude<
    QuotationActionResult,
    { kind: 'CONFIRMED' }
  > | null>(null);
  const [pending, setPending] = useState(false);
  const [review, setReview] = useState<ReturnType<typeof prepareReview>>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (review) heading.current?.focus();
  }, [review]);
  const busy = useRef(false);
  const [check, setCheck] = useState<ReceiptCheck | 'CHECKING' | null>(null);
  const checking = check === 'CHECKING';
  const [changed, setChanged] = useState(false);
  const [terminal, setTerminal] = useState<'WINDOW_CLOSED' | 'STALE_RECEIPT' | null>(null);
  const [refusal, setRefusal] = useState<QuotationRefusal | null>(null);
  const retryBlocked = changed || terminal !== null || refusal !== null;
  // Only the mounted form retains an uncertain post. Its key and bytes must travel together.
  const held = useRef<{ post: FormData; entries: [string, FormDataEntryValue][] } | null>(null);
  const retry = failure?.kind === 'UNCONFIRMED';
  const canCheckRefusal =
    failure?.kind === 'REFUSED' &&
    (failure.reason === 'STALE_RECEIPT' || failure.reason === 'WINDOW_CLOSED') &&
    refusal === null &&
    current !== null;

  function prepare(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!ready || busy.current || !current || review) return;
    if (retry) {
      if (held.current) void send(held.current.post);
      return;
    }
    const post = new FormData(event.currentTarget);
    if (post.get('operation') !== operation) return;
    if (operation === 'WITHDRAW') {
      if (post.get('confirm') === 'yes') void send(post);
      return;
    }
    const actual = quotationTotal(post.get('unitPriceMinor'), current.totalQuantity);
    if (typeof actual !== 'bigint' || actual !== total) {
      setTotal(actual);
      return;
    }
    const draft = prepareReview(post, criteria, actual);
    setFailure(draft ? null : { kind: 'INVALID' });
    setReview(draft);
  }

  async function inspectReceipt(): Promise<void> {
    if (busy.current || !current) return;
    const saved = retry && held.current ? new Map(held.current.entries) : null;
    if (!saved && !canCheckRefusal) return;
    busy.current = true;
    setCheck('CHECKING');
    try {
      const result = saved
        ? await checkQuotationReceipt(failure, {
            csrfToken: saved.get(CSRF_FIELD),
            baseline: saved.get(BASELINE_FIELD),
          })
        : await checkQuotationReceipt({ csrfToken: current.csrfToken, baseline: current.baseline });
      const latest = result.kind === 'UNCONFIRMED' ? result.check : result;
      if (latest.kind === 'REFUSED') setRefusal(latest.reason);
      else if (latest.kind !== 'UNAVAILABLE') setRefusal(null);
      setCheck(latest);
    } catch {
      setCheck({ kind: 'UNAVAILABLE' });
    } finally {
      busy.current = false;
    }
  }

  async function send(post: FormData): Promise<void> {
    if (busy.current || retryBlocked) return;
    const entries = Array.from(post.entries());
    const original = held.current;
    if (
      retry &&
      (!original ||
        original.entries.length !== entries.length ||
        original.entries.some(
          ([key, value], i) => entries[i][0] !== key || entries[i][1] !== value,
        ))
    ) {
      setChanged(true);
      return;
    }
    busy.current = true;
    setCheck(null);
    setPending(true);
    try {
      // A lost browser response leaves no server seal. Replay only the identical
      // original call and keep uncertainty through every refusal or failed retry.
      const result = await submitQuotation(retry && failure.seal ? failure : null, post);
      if (retry && result.kind !== 'CONFIRMED') {
        const reason =
          result.kind === 'REFUSED'
            ? result.reason
            : result.kind === 'UNCONFIRMED'
              ? result.refusal
              : undefined;
        // A receipt check cannot make the original signed revision or window current again.
        if (reason === 'WINDOW_CLOSED' || reason === 'STALE_RECEIPT') setTerminal(reason);
        else if (reason) setRefusal(reason);
        if (!failure.seal && result.kind === 'UNCONFIRMED' && result.seal)
          setFailure({ ...failure, seal: result.seal });
        return;
      }
      held.current = result.kind === 'UNCONFIRMED' ? { post, entries } : null;
      if (result.kind === 'CONFIRMED' || result.kind === 'UNCONFIRMED' || result.kind === 'REFUSED')
        setTotal(null);
      if (result.kind === 'CONFIRMED') {
        setReceipt(result.receipt);
        setCurrent(result.next);
        setOperation('REVISE');
        setFailure(null);
      } else setFailure(result);
    } catch {
      held.current = original ?? { post, entries };
      setTotal(null);
      setFailure(retry ? failure : { kind: 'UNCONFIRMED', correlationId: '-' });
    } finally {
      setReview(null);
      busy.current = false;
      setPending(false);
    }
  }

  const receiptCheck = (
    <>
      <Button type="button" disabled={pending || checking} onClick={inspectReceipt}>
        {checking ? 'در حال بررسی رسید…' : 'بررسی آخرین رسید بدون ارسال دوباره'}
      </Button>
      <div aria-live="polite">
        {check &&
          !checking &&
          check.kind !== 'REFUSED' &&
          ('receipt' in check ? (
            <Receipt value={check.receipt} checked={check.kind} />
          ) : check.kind === 'ABSENT' ? (
            <Alert tone="info">
              هنوز رسیدی دیده نشد.{retry && ' نتیجه ارسال همچنان نامشخص است.'}
            </Alert>
          ) : (
            <Alert tone="warning">
              بررسی رسید ممکن نشد.{' '}
              {retry ? 'پیش‌نویس همچنان در این صفحه است.' : 'کمی بعد دوباره تلاش کنید.'}
            </Alert>
          ))}
      </div>
    </>
  );

  if (failure?.kind === 'REFUSED') {
    return (
      <div dir="rtl" className="flex flex-col gap-4">
        <Alert tone="danger">{refusalMessages[refusal ?? failure.reason]}</Alert>
        {canCheckRefusal && receiptCheck}
      </div>
    );
  }

  return (
    <div dir="rtl" className="flex flex-col gap-4">
      {receipt && !retry && <Receipt value={receipt} />}
      {current && (
        <form
          method="post"
          onSubmit={prepare}
          autoComplete="off"
          spellCheck={false}
          className="flex flex-col gap-4"
        >
          {!retry && (
            <fieldset
              key={current.baseline}
              hidden={!!review}
              disabled={!ready || pending || !!review}
              className={review ? 'hidden' : 'flex min-w-0 flex-col gap-4'}
            >
              <input type="hidden" name={CSRF_FIELD} value={current.csrfToken} />
              <input type="hidden" name={BASELINE_FIELD} value={current.baseline} />
              <p>
                پس از ثبت فقط رسید نمایش داده می‌شود. برای تغییر یا انصراف پس از بازگشت، شماره نسخه
                آخرین رسید لازم است.
              </p>
              <Field label="نوع درخواست" required>
                {(control) => (
                  <select
                    {...control}
                    name="operation"
                    value={operation}
                    className={controlClassName}
                    onChange={(event) => {
                      if (event.target.value === 'WITHDRAW') setTotal(null);
                      setOperation(event.target.value as Operation);
                      setFailure(null);
                    }}
                  >
                    {!receipt && <option value="NEW">پیشنهاد نخست</option>}
                    <option value="REVISE">جایگزینی پیشنهاد</option>
                    <option value="WITHDRAW">انصراف از پیشنهاد</option>
                  </select>
                )}
              </Field>
              {operation !== 'NEW' && (
                <Field label="شماره نسخه آخرین رسید" required>
                  {(control) => (
                    <input
                      {...control}
                      className={controlClassName}
                      name="expectedRevision"
                      dir="ltr"
                      inputMode="numeric"
                      required
                      defaultValue={receipt?.revision}
                      readOnly={!!receipt}
                    />
                  )}
                </Field>
              )}
              {operation === 'WITHDRAW' ? (
                <Field
                  label="می‌پذیرم که پس از انصراف، ارسال دوباره پیشنهاد برای این استعلام ممکن نیست."
                  required
                >
                  {(control) => (
                    <input {...control} type="checkbox" name="confirm" value="yes" required />
                  )}
                </Field>
              ) : (
                <>
                  {operation === 'REVISE' && (
                    <p>
                      نسخه جدید جایگزین کل پیشنهاد قبلی می‌شود. همه پاسخ‌ها و قیمت را دوباره وارد
                      کنید.
                    </p>
                  )}
                  <Field
                    label="قیمت واحد (ریال)"
                    hint="عدد صحیح مثبت، بدون جداکننده یا اعشار"
                    error={typeof total === 'string' ? priceErrors[total] : undefined}
                    required
                  >
                    {(control) => (
                      <input
                        {...control}
                        name="unitPriceMinor"
                        onChange={(event) =>
                          setTotal(quotationTotal(event.target.value, current.totalQuantity))
                        }
                        inputMode="numeric"
                        dir="ltr"
                        required
                        className={controlClassName}
                      />
                    )}
                  </Field>
                  <output aria-live="polite" className="wrap-anywhere empty:hidden">
                    {!review && typeof total === 'bigint' && (
                      <>
                        مبلغ کل پیشنهاد برای {formatCount(current.totalQuantity)} واحد برابر است با{' '}
                        <bdi>{formatMoney(total)}</bdi>
                      </>
                    )}
                  </output>
                  {criteria.map(({ code, label }) => (
                    <Field
                      key={code}
                      label={
                        <>
                          <IsolatedText>{label}</IsolatedText> · <Identifier>{code}</Identifier>
                        </>
                      }
                      hint="حداکثر ۲۰۰۰ نویسه"
                      required
                    >
                      {(control) => (
                        <textarea
                          {...control}
                          className={controlClassName}
                          name={'answer.' + code}
                          required
                          dir="auto"
                        />
                      )}
                    </Field>
                  ))}
                  <Field label="یادداشت اختیاری" hint="حداکثر ۲۰۰۰ نویسه">
                    {(control) => (
                      <textarea {...control} name="note" dir="auto" className={controlClassName} />
                    )}
                  </Field>
                </>
              )}
            </fieldset>
          )}
          {failure?.kind === 'INVALID' && (
            <Alert tone="danger">
              نسخه، قیمت واحد، مبلغ کل و طول پاسخ‌ها را بررسی کنید. پاسخ به همه معیارها الزامی است.
            </Alert>
          )}
          {failure?.kind === 'REJECTED' && (
            <Alert tone="danger">
              درخواست پذیرفته نشد. نوع درخواست و نسخه آخرین رسید را بررسی کنید.
            </Alert>
          )}
          {failure?.kind === 'UNAVAILABLE' && (
            <Alert tone="warning">
              امکان ارسال نیست. برای بررسی دسترسی و مهلت، صفحه را تازه کنید.
            </Alert>
          )}
          {retry && (
            <>
              <Alert tone="warning">
                نتیجه ارسال مشخص نیست. بررسی رسید، پیش‌نویس را در همین صفحه نگه می‌دارد. با
                تازه‌سازی صفحه پیش‌نویس پاک می‌شود. فقط پیش از پایان مهلت می‌توانید همان درخواست را
                تکرار کنید.
              </Alert>
              {changed && (
                <Alert tone="danger">
                  اطلاعات درخواست تغییر کرده است. ارسال دوباره متوقف شد. آخرین رسید را بررسی کنید.
                </Alert>
              )}
              {terminal && <Alert tone="danger">{refusalMessages[terminal]}</Alert>}
              {refusal && (
                <Alert tone="danger">
                  {refusalMessages[refusal]} با همان حساب و سازمان، آخرین رسید را بررسی کنید.
                </Alert>
              )}
              {receiptCheck}
            </>
          )}
          {review ? (
            <section aria-label="بازبینی نهایی پیشنهاد" className="flex min-w-0 flex-col gap-4">
              <h3 ref={heading} tabIndex={-1} className="font-bold">
                بازبینی نهایی پیشنهاد محرمانه
              </h3>
              <p>
                نسخه پیشنهادی {formatCount(review.revision)}
                {review.revision > 1 && (
                  <> در صورت ثبت جایگزین نسخه {formatCount(review.revision - 1)} می‌شود.</>
                )}
              </p>
              <dl className="grid gap-3 sm:grid-cols-2">
                <Fact label="قیمت واحد">
                  <bdi>{formatMoney(review.unit)}</bdi>
                </Fact>
                <Fact label={`مبلغ کل برای ${formatCount(current.totalQuantity)} واحد`}>
                  <bdi>{formatMoney(review.total)}</bdi>
                </Fact>
                {review.answers.map(({ code, label, answer }) => (
                  <div key={code} className="min-w-0 wrap-anywhere sm:col-span-2">
                    <dt className="text-sm text-content-muted">
                      <IsolatedText>{label}</IsolatedText> · <Identifier>{code}</Identifier>
                    </dt>
                    <dd className="whitespace-pre-wrap">
                      <IsolatedText>{answer}</IsolatedText>
                    </dd>
                  </div>
                ))}
                <Fact label="یادداشت">
                  <IsolatedText className="whitespace-pre-wrap">
                    {review.note || 'بدون یادداشت'}
                  </IsolatedText>
                </Fact>
              </dl>
              <div className="flex flex-wrap gap-3">
                <Button
                  type="button"
                  tone="secondary"
                  disabled={pending}
                  onClick={() => setReview(null)}
                >
                  ویرایش پیشنهاد
                </Button>
                <Button type="button" disabled={pending} onClick={() => void send(review.post)}>
                  {pending
                    ? 'در حال ارسال…'
                    : review.revision === 1
                      ? 'تأیید و ارسال پیشنهاد محرمانه'
                      : 'تأیید و ثبت نسخه جدید'}
                </Button>
              </div>
            </section>
          ) : (
            <div>
              <Button
                type="submit"
                disabled={
                  !ready ||
                  pending ||
                  checking ||
                  retryBlocked ||
                  (!retry && operation !== 'WITHDRAW' && typeof total !== 'bigint')
                }
              >
                {pending
                  ? 'در حال ارسال…'
                  : retry
                    ? 'تکرار همان درخواست'
                    : operation === 'WITHDRAW'
                      ? 'انصراف قطعی'
                      : 'بازبینی پیشنهاد'}
              </Button>
            </div>
          )}
        </form>
      )}
    </div>
  );
}
