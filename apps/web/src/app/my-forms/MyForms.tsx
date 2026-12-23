'use client';
import { ownValue } from '@/lib/own-key';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ArrowRight,
  ArrowUpLeft,
  Check,
  ClipboardList,
  Copy,
  FileText,
  History,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { readBoundedJson } from '../../server/bounded-body';
import { readMyForms, sendMyForm } from './form-transport';
import styles from './my-forms.module.css';
type Field = { key: string; type: string; label: string; required: boolean; options: string[] };
type Survey = {
  id: number;
  nonce: string;
  title: string;
  description: string;
  group: string;
  fields: Field[];
  restricted: boolean;
};
type Answers = Record<string, string | string[]>;
const statuses = { new: 'ثبت‌شده', following: 'در حال پیگیری', closed: 'پایان‌یافته' };
type Receipt = {
  id: number;
  title: string;
  created: number;
  status: keyof typeof statuses;
  reference: string;
  fields: Field[];
  answers: Answers;
};
type Inbox = { forms: Survey[]; requests: Receipt[]; memberCode: string };
const date = new Intl.DateTimeFormat('fa-IR', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Tehran',
});

function FieldControl({ field: f }: { field: Field }): React.JSX.Element {
  const id = 'answer_' + f.key;
  const common = { id, name: 'field_' + f.key, required: f.required, 'aria-label': f.label };
  const title = (
    <>
      {f.label}
      {f.required && <span aria-label="الزامی"> *</span>}
    </>
  );
  if (f.type === 'radio' || f.type === 'checkbox')
    return (
      <fieldset>
        <legend>{title}</legend>
        {f.options.map((v, index) => (
          <label htmlFor={id + '_' + index} key={v} className={styles.pick}>
            <input
              {...common}
              id={id + '_' + index}
              aria-label={v}
              type={f.type}
              required={f.required && f.type === 'radio'}
              value={v}
            />
            {v}
          </label>
        ))}
      </fieldset>
    );
  if (f.type === 'textarea')
    return (
      <label htmlFor={id}>
        {title}
        <textarea {...common} maxLength={4000} rows={4} />
      </label>
    );
  if (f.type === 'select')
    return (
      <label htmlFor={id}>
        {title}
        <select {...common} defaultValue="">
          <option value="">انتخاب کنید</option>
          {f.options.map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>
    );
  return (
    <label htmlFor={id}>
      {title}
      <input
        {...common}
        type={f.type === 'number' ? 'text' : f.type}
        inputMode={f.type === 'number' ? 'decimal' : undefined}
        dir={['tel', 'number', 'date', 'email'].includes(f.type) ? 'ltr' : 'auto'}
        maxLength={512}
      />
    </label>
  );
}
export function MyForms(): React.JSX.Element {
  const [box, setBox] = useState<Inbox | null>(null),
    [form, setForm] = useState<Survey | null>(null),
    [history, setHistory] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [note, setNote] = useState(''),
    [copy, setCopy] = useState(false);
  const serial = useRef(0);
  async function load(reference?: string): Promise<void> {
    const n = ++serial.current;
    setBusy(true);
    setError('');
    setNote('');
    setBox(null);
    setForm(null);
    try {
      const r = await readMyForms();
      if (!r.ok) throw Error();
      const v = (await readBoundedJson(r, 2 * 1024 * 1024, performance.now() + 15000)) as Inbox;
      if (n !== serial.current) return;
      if (!v.forms.every((f) => typeof f.nonce === 'string' && f.nonce)) throw Error();
      setBox(v);
      if (reference && v.requests.some((request) => request.reference === reference))
        setNote('پاسخ شما ثبت شد. کد پیگیری ' + reference);
    } catch {
      if (n === serial.current)
        setError(
          'دریافت اطلاعات ممکن نشد. صفحه را دوباره بارگذاری کنید. در صورت پایان نشست، دوباره وارد سامانه شوید.',
        );
    } finally {
      if (n === serial.current) setBusy(false);
    }
  }
  useEffect(() => {
    void load();
    const restore = (e: PageTransitionEvent) => {
      if (e.persisted) void load();
    };
    window.addEventListener('pageshow', restore);
    return () => {
      window.removeEventListener('pageshow', restore);
    };
  }, []);
  async function submit(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (!form || busy) return;
    const data = new FormData(e.currentTarget),
      answers: Answers = Object.create(null) as Answers;
    for (const f of form.fields) {
      const values = data.getAll('field_' + f.key).map((v) => String(v).trim());
      const value = f.type === 'checkbox' ? values : (values[0] ?? '');
      if (f.required && !value.length) {
        setError('تکمیل «' + f.label + '» الزامی است.');
        return;
      }
      answers[f.key] = value;
    }
    setBusy(true);
    setError('');
    const n = ++serial.current;
    try {
      const r = await sendMyForm(form.id, answers, form.nonce);
      const result = (await readBoundedJson(r, 2 * 1024 * 1024, performance.now() + 15000)) as {
        ok?: boolean;
        reference?: string;
        error?: string;
        code?: string;
      };
      if (n !== serial.current) return;
      if (result.code === 'STALE_FORM' || r.status === 401 || r.status === 404) {
        setBox(null);
        setForm(null);
        setError('فرم یا دسترسی شما تغییر کرده است. صفحه را دوباره بارگذاری کنید.');
        return;
      }
      if (!r.ok || !result.ok || !result.reference) {
        setError(result.error || 'ثبت پاسخ تأیید نشد. اطلاعات فرم و دسترسی خود را بررسی کنید.');
        return;
      }
      setHistory(true);
      await load(result.reference);
    } catch {
      if (n === serial.current)
        setError('ثبت پاسخ تأیید نشد. پیش از ارسال مجدد، بخش پیگیری درخواست‌ها را بررسی کنید.');
    } finally {
      if (n === serial.current) setBusy(false);
    }
  }
  const tab = (v: boolean) => {
    setHistory(v);
    setError('');
    setNote('');
    setForm(null);
  };
  const alert = error ? (
    <p role="alert" className={styles.error}>
      {error}
    </p>
  ) : null;
  return (
    <section className={styles.page}>
      <div className={styles.hero}>
        <div>
          <h1>فرم‌های من</h1>
          <p>فرم‌های در دسترس را تکمیل و وضعیت درخواست‌های خود را پیگیری کنید.</p>
        </div>
        {box?.memberCode && (
          <div className={styles.code}>
            <span>کد عضویت شخصی</span>
            <button
              type="button"
              aria-label="کپی کد عضویت"
              onClick={() => {
                void navigator.clipboard
                  .writeText(box.memberCode)
                  .then(() => {
                    setCopy(true);
                    setTimeout(() => setCopy(false), 2200);
                  })
                  .catch(() => setError('کد را انتخاب و کپی کنید.'));
              }}
            >
              <bdi dir="ltr">{box.memberCode}</bdi>
              {copy ? <Check size={18} /> : <Copy size={18} />}
            </button>
            <small>برای عضویت در گروه، این کد را به مدیر سایت ارائه کنید.</small>
          </div>
        )}
      </div>
      <div className={styles.toolbar}>
        <button disabled={busy || !box} aria-pressed={!history} onClick={() => tab(false)}>
          <ClipboardList size={18} />
          فرم‌ها {box && box.forms.length.toLocaleString('fa-IR')}
        </button>
        <button disabled={busy || !box} aria-pressed={history} onClick={() => tab(true)}>
          <History size={18} />
          پیگیری درخواست‌ها
        </button>
        {!form && (
          <button
            disabled={busy}
            onClick={() => (box ? void load() : window.location.reload())}
            aria-label="به‌روزرسانی"
            title="به‌روزرسانی"
          >
            <RefreshCw size={18} />
          </button>
        )}
      </div>
      {note && (
        <p role="status" className={styles.notice}>
          {note}
        </p>
      )}
      {!form && alert}
      {!box && busy && <p role="status">در حال دریافت اطلاعات…</p>}
      {box && form ? (
        <form className={styles.card} onSubmit={(e) => void submit(e)}>
          <button type="button" disabled={busy} onClick={() => tab(false)}>
            <ArrowRight size={17} />
            بازگشت به فرم‌ها
          </button>
          <h2>{form.title}</h2>
          <p>{form.description}</p>
          <small>تکمیل موارد ستاره‌دار الزامی است.</small>
          <fieldset disabled={busy}>
            {form.fields.map((f) => (
              <FieldControl key={f.key} field={f} />
            ))}
          </fieldset>
          {alert}
          <button className={styles.primary} disabled={busy} type="submit">
            {busy ? 'در حال ثبت…' : 'ثبت و ارسال'}
          </button>
        </form>
      ) : box && history ? (
        <div className={styles.list}>
          {!box.requests.length && <p>هنوز درخواستی از این حساب ثبت نشده است.</p>}
          {box.requests.map((r) => (
            <details className={styles.card} key={r.id}>
              <summary>
                <strong>{r.title}</strong>
                <span className={styles.badge} data-state={r.status}>
                  {statuses[r.status]}
                </span>
                <div className={styles.meta}>
                  {date.format(new Date(r.created * 1000))} · کد پیگیری{' '}
                  <bdi dir="ltr">{r.reference}</bdi>
                </div>
              </summary>
              <dl>
                {r.fields.map((f) => {
                  const a = ownValue(r.answers, f.key);
                  return (
                    <div key={f.key}>
                      <dt>{f.label}</dt>
                      <dd>{(Array.isArray(a) ? a.join('، ') : a) || '—'}</dd>
                    </div>
                  );
                })}
              </dl>
            </details>
          ))}
        </div>
      ) : box ? (
        <div className={styles.list}>
          {!box.forms.length && <p>در حال حاضر فرمی برای شما منتشر نشده است.</p>}
          {box.forms.map((f) => (
            <article key={f.id} className={styles.card}>
              <div className={styles.row}>
                <div>
                  <small>
                    {f.group} {f.restricted ? '· اختصاصی' : '· عمومی'}
                  </small>
                  <h2>{f.title}</h2>
                </div>
                {f.restricted ? <ShieldCheck /> : <FileText />}
              </div>
              <p>{f.description}</p>
              <div className={styles.row}>
                <small>{f.fields.length.toLocaleString('fa-IR')} پرسش</small>
                <button
                  className={styles.primary}
                  onClick={() => {
                    setForm(f);
                    setError('');
                    setNote('');
                    window.scrollTo(0, 0);
                  }}
                >
                  تکمیل فرم <ArrowUpLeft size={17} />
                </button>
              </div>
            </article>
          ))}
        </div>
      ) : null}
    </section>
  );
}
