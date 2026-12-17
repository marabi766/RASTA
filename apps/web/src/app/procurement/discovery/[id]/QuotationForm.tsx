'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { QuotationFields, QuotationReceipt, QuotationResult } from '@/server/rfq-quotation';
import { Alert, Button, Field, Identifier, IsolatedText, controlClassName } from '@/ui';
import { Fact, formatCount, ProcurementTime } from '../../ProcurementFacts';
import { submitQuotation } from './quotation-actions';

function Receipt({ value }: { value: QuotationReceipt }): React.JSX.Element {
  return (
    <section aria-live="polite" className="flex flex-col gap-3">
      <Alert tone="success">
        {value.status === 'WITHDRAWN'
          ? 'انصراف قطعی ثبت شد.'
          : 'آخرین رسید تأییدشده پیشنهاد محرمانه را همراه شماره نسخه برای پیگیری نگه دارید.'}
      </Alert>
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
const labels = { NEW: 'ارسال پیشنهاد محرمانه', REVISE: 'ثبت نسخه جدید', WITHDRAW: 'انصراف قطعی' };
type Criteria = readonly { code: string; label: string }[];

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
  const [failure, setFailure] = useState<Exclude<QuotationResult, { kind: 'CONFIRMED' }> | null>(
    null,
  );
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  // Only the mounted form retains an uncertain post. Its key and bytes must travel together.
  const held = useRef<FormData | null>(null);
  const retry = failure?.kind === 'UNCONFIRMED';
  async function send(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!ready || sending.current || !current) return;
    const post = held.current ?? new FormData(event.currentTarget);
    sending.current = true;
    setPending(true);
    try {
      const result = await submitQuotation(retry ? failure : null, post);
      held.current = result.kind === 'UNCONFIRMED' ? post : null;
      if (result.kind === 'CONFIRMED') {
        setReceipt(result.receipt);
        setCurrent(result.next);
        setOperation('REVISE');
        setFailure(null);
      } else setFailure(result);
    } catch {
      held.current = post;
      setFailure(retry ? failure : { kind: 'UNCONFIRMED', correlationId: '-' });
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  return (
    <div dir="rtl" className="flex flex-col gap-4">
      {receipt && <Receipt value={receipt} />}
      {current && (
        <form
          method="post"
          onSubmit={send}
          autoComplete="off"
          spellCheck={false}
          className="flex flex-col gap-4"
        >
          {!retry && (
            <fieldset
              key={current.baseline}
              disabled={!ready || pending}
              className="flex min-w-0 flex-col gap-4"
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
                    required
                  >
                    {(control) => (
                      <input
                        {...control}
                        name="unitPriceMinor"
                        inputMode="numeric"
                        dir="ltr"
                        required
                        className={controlClassName}
                      />
                    )}
                  </Field>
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
          {failure?.kind === 'REFUSED' && (
            <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[failure.reason]}</Alert>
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
            <Alert tone="warning">
              نتیجه ارسال مشخص نیست. فقط پیش از پایان مهلت می‌توانید همان درخواست را تکرار کنید. با
              تازه‌سازی صفحه، پیش‌نویس پاک می‌شود و آخرین رسید ثبت‌شده را می‌بینید. این رسید ممکن
              است مربوط به نسخه قبلی باشد.
              <Button type="button" onClick={() => window.location.reload()}>
                بررسی آخرین رسید بدون ارسال دوباره
              </Button>
            </Alert>
          )}
          <div>
            <Button type="submit" disabled={!ready || pending}>
              {pending ? 'در حال ارسال…' : retry ? 'تکرار همان درخواست' : labels[operation]}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
