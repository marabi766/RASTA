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
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { ParticipationPreview, ParticipationReview } from '@/server/rewards-rules';
import { Button, controlClassName } from '@/ui';
import {
  submitParticipationPreview,
  submitParticipationReview,
  submitParticipationRule,
} from './actions';
import { instant } from './ruleInstant';

type PersonalPreview = Extract<ParticipationPreview, { kind: 'PREVIEW' }>;
type Review = Extract<ParticipationReview, { kind: 'READY' }>;
type Submission = { id: string; replay: string; expectedCurrentVersion: number };
type Contribution = {
  triggerEvent: Review['contributions'][number]['triggerEvent'];
  weight: number;
  // The history returns null for an unlimited count. The sealed review omits the cap.
  maxPerWindow?: number | null;
};
type Terms = { windowDays: number; contributions: readonly Contribution[] };
type Props = {
  csrf: string;
  binding: string;
  submission: Submission | null;
  current?: Terms & { version: number };
};
type State =
  | { kind: 'RESTORING'; token?: string }
  | { kind: 'RESTORE_UNAVAILABLE'; token: string }
  | { kind: 'EDIT'; error?: string }
  | { kind: 'REVIEW' | 'RETRY'; review: Review; sessionUnavailable?: boolean }
  | { kind: 'STALE'; draft: Terms }
  | { kind: 'CLOSED'; error: string }
  | { kind: 'CREATED'; version: number };

const events = [
  { key: 'usage', trigger: 'USAGE_RECORDED', name: 'ثبت کارکرد' },
  { key: 'maintenance', trigger: 'MAINTENANCE_COMPLETED', name: 'تکمیل تعمیر و نگهداری' },
] as const;
const errors = {
  INVALID: 'بازه، وزن و سقف را بررسی کنید. دست‌کم یک نوع رویداد باید در محاسبه باشد.',
  EXPIRED: 'مهلت ثبت این درخواست پایان یافته است.',
  REFUSED: 'نشست یا مجوز ثبت معتبر نیست.',
  UNAVAILABLE: 'امکان ثبت قاعده در حال حاضر تأیید نشد.',
  STALE: 'نسخهٔ جاری تغییر کرده است. ابتدا نسخهٔ تازه را بخوانید و دوباره تصمیم بگیرید.',
  REJECTED: 'درخواست پذیرفته نشد. قواعد جاری را دوباره بررسی کنید.',
};
const unresolved = 'نتیجهٔ ثبت قبلی نامشخص است. پیش از هر اقدام، تاریخچهٔ نسخه‌ها را بررسی کنید.';
const storageError = 'دسترسی به درخواست ذخیره‌شده در این زبانه ممکن نیست.';

function discard(key: string, token: string): void {
  try {
    if (sessionStorage.getItem(key) === token) sessionStorage.removeItem(key);
  } catch {
    // Losing storage access after dispatch cannot change a confirmed outcome.
  }
}

function digits(value: number): string {
  return toPersianDigits(String(value));
}

function Count({
  name,
  label,
  max,
  initial,
}: {
  name: string;
  label: string;
  max: number;
  initial?: number | null;
}): ReactElement {
  const id = 'participation-' + name;
  return (
    <div className="space-y-1">
      <Label id={id + '-label'} htmlFor={id}>
        {label} (۱ تا {digits(max)})
      </Label>
      <input
        id={id}
        aria-labelledby={id + '-label'}
        name={name}
        defaultValue={initial == null ? '' : digits(initial)}
        required
        dir="ltr"
        inputMode="numeric"
        pattern="[0-9۰-۹٠-٩]+"
        maxLength={String(max).length}
        className={controlClassName}
      />
    </div>
  );
}

type RuleEvent = (typeof events)[number];

function contribution(terms: Terms, event: RuleEvent): Contribution | undefined {
  return terms.contributions.find((item) => item.triggerEvent === event.trigger);
}

function describe(row: Contribution | undefined): string {
  if (!row) return 'محاسبه نمی‌شود';
  const cap =
    row.maxPerWindow == null
      ? 'بدون سقف تعداد'
      : `حداکثر ${digits(row.maxPerWindow)} رویداد در هر بازه`;
  return `وزن هر رویداد ${digits(row.weight)}، ${cap}`;
}

function Summary({ terms }: { terms: Terms }): ReactElement {
  return (
    <ul className="space-y-2">
      {events.map((event) => (
        <li key={event.key}>
          {event.name} — {describe(contribution(terms, event))}
        </li>
      ))}
    </ul>
  );
}

const millisecondsPerDay = 24 * 60 * 60 * 1000;

function Score({ result }: { result: PersonalPreview['current'] }): ReactElement {
  if (result.status === 'NO_RULE') return <p>هنوز قاعده‌ای برای مشارکت ثبت نشده است.</p>;
  const days = (Date.parse(result.window.to) - Date.parse(result.window.from)) / millisecondsPerDay;
  return (
    <>
      <p className="font-bold">شاخص مشارکت من {digits(result.score)}</p>
      <p className="text-sm">
        بازهٔ {digits(days)} روزه، رویدادهای پس از {instant(result.window.from, true)}
      </p>
      <ul className="space-y-2 text-sm">
        {events.map(({ key, name, trigger }) => {
          const row = result.breakdown.find((item) => item.triggerEvent === trigger);
          return (
            <li key={key}>
              <p>
                {name} — {describe(row)}
              </p>
              {row && (
                <p>
                  از {digits(row.facts)} رویداد، {digits(row.counted)} مورد محاسبه شد. سهم در شاخص{' '}
                  {digits(row.contribution)}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function Preview({ result }: { result: PersonalPreview }): ReactElement {
  return (
    <section
      aria-labelledby="participation-preview"
      className="space-y-3 rounded-lg border border-border p-4"
    >
      <h4 id="participation-preview" className="font-bold">
        پیش‌نمایش شاخص مشارکت من
      </h4>
      <p className="text-sm text-content-muted">
        پایان بازهٔ محاسبه {instant(result.asOf, true)} به وقت تهران است. رویدادهای لحظهٔ پایان هم
        شمرده می‌شوند. شاخص مشارکت قابل خرج کردن نیست.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="min-w-0 space-y-2 break-words">
          <h5 className="font-bold">
            {result.currentVersion ? `نسخهٔ جاری ${digits(result.currentVersion)}` : 'وضعیت جاری'}
          </h5>
          <Score result={result.current} />
        </div>
        <div className="min-w-0 space-y-2 break-words">
          <h5 className="font-bold">نسخهٔ پیشنهادی</h5>
          <Score result={result.proposed} />
        </div>
      </div>
    </section>
  );
}

function EventFields({ event, initial }: { event: RuleEvent; initial?: Terms }): ReactElement {
  const row = initial && contribution(initial, event);
  const [mode, setMode] = useState(
    !initial ? '' : !row ? 'EXCLUDED' : row.maxPerWindow == null ? 'UNLIMITED' : 'CAPPED',
  );
  const id = 'participation-' + event.key;
  return (
    <fieldset className="grid gap-3 sm:grid-cols-3">
      <div className="space-y-1">
        <Label id={id + '-label'} htmlFor={id}>
          شمارش {event.name}
        </Label>
        <select
          id={id}
          aria-labelledby={id + '-label'}
          name={event.key}
          required
          value={mode}
          className={controlClassName}
          onChange={(e) => setMode(e.target.value)}
        >
          <option value="" disabled>
            انتخاب کنید
          </option>
          <option value="EXCLUDED">محاسبه نشود</option>
          <option value="UNLIMITED">بدون سقف تعداد</option>
          <option value="CAPPED">با سقف تعداد در هر بازه</option>
        </select>
      </div>
      {(mode === 'UNLIMITED' || mode === 'CAPPED') && (
        <Count
          name={event.key + 'Weight'}
          label={'وزن هر رویداد ' + event.name}
          max={1000}
          initial={row?.weight}
        />
      )}
      {mode === 'CAPPED' && (
        <Count
          name={event.key + 'Cap'}
          label={'سقف تعداد ' + event.name}
          max={100_000}
          initial={row?.maxPerWindow}
        />
      )}
    </fieldset>
  );
}

function Comparison({
  draft,
  current,
  onContinue,
}: {
  draft: Terms;
  current: Terms & { version: number };
  onContinue: (selection: Terms) => void;
}): ReactElement {
  type Field = 'windowDays' | RuleEvent['key'];
  const [choices, setChoices] = useState<Partial<Record<Field, 'draft' | 'current'>>>({});
  const rows = [
    {
      key: 'windowDays' as const,
      name: 'طول بازه',
      draft: digits(draft.windowDays) + ' روز',
      current: digits(current.windowDays) + ' روز',
      same: draft.windowDays === current.windowDays,
    },
    ...events.map((event) => {
      const mine = contribution(draft, event);
      const fresh = contribution(current, event);
      return {
        key: event.key,
        name: event.name,
        draft: describe(mine),
        current: describe(fresh),
        same:
          mine?.weight === fresh?.weight &&
          (mine?.maxPerWindow ?? null) === (fresh?.maxPerWindow ?? null),
      };
    }),
  ];
  const complete = rows.every((row) => row.same || choices[row.key] !== undefined);
  function resume(): void {
    if (!complete) return;
    onContinue({
      windowDays: choices.windowDays === 'draft' ? draft.windowDays : current.windowDays,
      contributions: events.flatMap((event) => {
        const row = contribution(choices[event.key] === 'draft' ? draft : current, event);
        return row ? [row] : [];
      }),
    });
  }
  return (
    <div className="space-y-3">
      <h4 className="font-bold">مقایسه با نسخهٔ تازه {digits(current.version)}</h4>
      <p>
        برای هر تفاوت یک مقدار را انتخاب کنید. پس از ویرایش، قاعده را دوباره بازبینی و تأیید کنید.
      </p>
      {rows.map((row) => (
        <fieldset key={row.key} className="grid gap-2 sm:grid-cols-2">
          <legend className="font-medium">{row.name}</legend>
          {row.same ? (
            <p className="sm:col-span-2">در هر دو نسخه {row.current}</p>
          ) : (
            (['draft', 'current'] as const).map((source) => {
              const labelId = 'participation-' + row.key + '-' + source;
              return (
                <Label key={source} className="flex min-h-11 cursor-pointer items-center gap-2">
                  <input
                    type="radio"
                    aria-labelledby={labelId}
                    name={'participation-' + row.key}
                    checked={choices[row.key] === source}
                    onChange={() => setChoices({ ...choices, [row.key]: source })}
                  />
                  <span id={labelId}>
                    {source === 'draft' ? 'پیش‌نویس من' : 'نسخهٔ تازه'} — {row[source]}
                  </span>
                </Label>
              );
            })
          )}
        </fieldset>
      ))}
      <Button type="button" disabled={!complete} onClick={resume}>
        ادامهٔ ویرایش بر پایهٔ نسخهٔ تازه
      </Button>
    </div>
  );
}

function confirmation(csrf: string): FormData {
  const form = new FormData();
  form.set(CSRF_FIELD, csrf);
  return form;
}

export function ParticipationRuleForm(props: Props): ReactElement {
  return <Editor key={props.binding} {...props} />;
}

function Editor({ binding, csrf, submission, current }: Props): ReactElement | null {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [base, setBase] = useState(submission);
  const [initial, setInitial] = useState<Terms>();
  const [state, setState] = useState<State>({ kind: 'RESTORING' });
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [preview, setPreview] = useState<PersonalPreview | 'LOADING' | null>(null);
  const previewRequest = useRef<symbol | null>(null);
  const storageKey = 'rewards.participation.v1.' + binding;
  const available = submission !== null;

  // Pin the first authorized submission, including after an unavailable initial read.
  if (!base && submission) setBase(submission);

  function refreshRules(): void {
    startRefresh(() => router.refresh());
  }

  function resumeDraft(selection: Terms): void {
    if (!submission || state.kind !== 'STALE') return;
    try {
      if (sessionStorage.getItem(storageKey) !== null) {
        setState({ kind: 'CLOSED', error: unresolved });
        return;
      }
    } catch {
      setState({ kind: 'CLOSED', error: storageError + ' ' + unresolved });
      return;
    }
    setBase(submission);
    setInitial(selection);
    setState({ kind: 'EDIT' });
  }

  useEffect(() => {
    if (!available || state.kind !== 'RESTORING') return;
    const expectedToken = state.token;
    let active = true;
    async function restore(): Promise<State> {
      const token = sessionStorage.getItem(storageKey);
      if (expectedToken !== undefined && token !== expectedToken)
        return { kind: 'CLOSED', error: unresolved };
      if (token === null) return { kind: 'EDIT' };
      const review = await submitParticipationReview(confirmation(csrf), token);
      if ('reason' in review) {
        return review.reason === 'SESSION_UNAVAILABLE'
          ? { kind: 'RESTORE_UNAVAILABLE', token }
          : { kind: 'CLOSED', error: SESSION_REFUSAL_MESSAGES[review.reason] + ' ' + unresolved };
      }
      if (active && review.kind === 'EXPIRED') {
        discard(storageKey, token);
        return { kind: 'CLOSED', error: errors.EXPIRED + ' ' + unresolved };
      }
      return review.kind === 'READY'
        ? { kind: 'RETRY', review }
        : { kind: 'CLOSED', error: unresolved };
    }
    void restore().then(
      (result) => {
        if (active) setState(result);
      },
      () => {
        if (active) setState({ kind: 'CLOSED', error: storageError + ' ' + unresolved });
      },
    );
    return () => {
      active = false;
    };
  }, [available, csrf, storageKey, state]);

  function discardPreview(): void {
    // An editable draft can change before its private read completes.
    previewRequest.current = null;
    setPreview(null);
  }

  useEffect(() => {
    setPreview(null);
    return () => {
      previewRequest.current = null;
    };
  }, [
    csrf,
    submission?.id,
    submission?.replay,
    submission?.expectedCurrentVersion,
    current?.version,
  ]);

  async function previewDraft(form: HTMLFormElement | null): Promise<void> {
    if (
      !base ||
      !submission ||
      sending.current ||
      state.kind !== 'EDIT' ||
      preview === 'LOADING' ||
      !form?.reportValidity()
    )
      return;
    const request = Symbol();
    previewRequest.current = request;
    setPreview('LOADING');
    setState({ kind: 'EDIT' });
    let result: Awaited<ReturnType<typeof submitParticipationPreview>>;
    try {
      result = await submitParticipationPreview({ kind: 'IDLE' }, new FormData(form));
    } catch {
      result = { kind: 'UNAVAILABLE' };
    }
    if (request !== previewRequest.current) return;
    if (
      result.kind === 'PREVIEW' &&
      result.currentVersion === base.expectedCurrentVersion &&
      result.currentVersion === submission.expectedCurrentVersion
    ) {
      setPreview(result);
      return;
    }
    setPreview(null);
    if (result.kind === 'STALE') {
      setState(result);
      refreshRules();
    } else if ('reason' in result) {
      setState({
        kind: result.reason === 'SESSION_UNAVAILABLE' ? 'EDIT' : 'CLOSED',
        error: SESSION_REFUSAL_MESSAGES[result.reason],
      });
    } else if (result.kind === 'REFUSED' || result.kind === 'EXPIRED') {
      setState({ kind: 'CLOSED', error: errors[result.kind] });
    } else {
      setState({
        kind: 'EDIT',
        error:
          result.kind === 'INVALID' ? errors.INVALID : 'پیش‌نمایش در دسترس نیست. دوباره تلاش کنید.',
      });
    }
  }

  async function reviewDraft(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!available || sending.current || state.kind !== 'EDIT' || preview === 'LOADING') return;
    discardPreview();
    sending.current = true;
    setBusy(true);
    try {
      const review = await submitParticipationReview(new FormData(event.currentTarget), null);
      if (review.kind === 'READY') setState({ kind: 'REVIEW', review });
      else if ('reason' in review)
        setState({
          kind: review.reason === 'SESSION_UNAVAILABLE' ? 'EDIT' : 'CLOSED',
          error: SESSION_REFUSAL_MESSAGES[review.reason],
        });
      else
        setState({
          kind: review.kind === 'INVALID' ? 'EDIT' : 'CLOSED',
          error: errors[review.kind],
        });
    } catch {
      setState({ kind: 'EDIT', error: 'بازبینی ممکن نشد. دوباره تلاش کنید.' });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  async function confirm(): Promise<void> {
    if (!available || sending.current || (state.kind !== 'REVIEW' && state.kind !== 'RETRY'))
      return;
    const { review } = state;
    const retry = state.kind === 'RETRY';
    sending.current = true;
    setBusy(true);
    try {
      // A stale page must never replace a different pending attempt in this tab.
      if (!retry && !state.sessionUnavailable && sessionStorage.getItem(storageKey) === null)
        sessionStorage.setItem(storageKey, review.token);
      if (sessionStorage.getItem(storageKey) !== review.token) {
        setState({ kind: 'CLOSED', error: unresolved });
        return;
      }
      let result: Awaited<ReturnType<typeof submitParticipationRule>>;
      try {
        result = await submitParticipationRule(confirmation(csrf), review.token);
      } catch {
        result = { kind: 'UNCONFIRMED' };
      }
      if ('reason' in result) {
        if (result.reason === 'SESSION_UNAVAILABLE') {
          setState({ ...state, sessionUnavailable: true });
        } else {
          if (!retry) discard(storageKey, review.token);
          setState({
            kind: 'CLOSED',
            error: SESSION_REFUSAL_MESSAGES[result.reason] + (retry ? ' ' + unresolved : ''),
          });
        }
      } else if (result.kind === 'UNCONFIRMED' || (retry && result.kind === 'UNAVAILABLE')) {
        setState({ kind: 'RETRY', review });
      } else if (retry && result.kind === 'EXPIRED') {
        discard(storageKey, review.token);
        setState({ kind: 'CLOSED', error: errors.EXPIRED + ' ' + unresolved });
      } else if (retry && result.kind !== 'CREATED') {
        // A refusal of a retry cannot decide the outcome of the original request.
        setState({ kind: 'CLOSED', error: unresolved });
      } else if (result.kind === 'STALE') {
        discard(storageKey, review.token);
        const { windowDays, contributions } = review;
        setState({ kind: 'STALE', draft: { windowDays, contributions } });
        refreshRules();
      } else {
        discard(storageKey, review.token);
        setState(
          result.kind === 'CREATED' ? result : { kind: 'CLOSED', error: errors[result.kind] },
        );
      }
    } catch {
      setState({
        kind: 'CLOSED',
        error: storageError + (retry ? ' ' + unresolved : ' درخواستی ارسال نشد.'),
      });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  if (!base || (!submission && state.kind !== 'STALE')) return null;
  const review = state.kind === 'REVIEW' || state.kind === 'RETRY' ? state.review : null;
  const sessionUnavailable = 'sessionUnavailable' in state && state.sessionUnavailable;
  const version = review?.expectedCurrentVersion ?? base.expectedCurrentVersion;
  return (
    <div dir="rtl" className="space-y-4 border-t border-border pt-4" aria-busy={busy || refreshing}>
      <h3 className="font-bold">ثبت نسخهٔ جدید شاخص مشارکت</h3>
      {state.kind === 'CREATED' ? (
        <p role="status">ثبت نسخهٔ {digits(state.version)} شاخص مشارکت تأیید شد.</p>
      ) : state.kind === 'RESTORE_UNAVAILABLE' ? (
        <>
          <p role="alert">
            {SESSION_REFUSAL_MESSAGES.SESSION_UNAVAILABLE} {unresolved}
          </p>
          <Button type="button" onClick={() => setState({ kind: 'RESTORING', token: state.token })}>
            بازیابی دوبارهٔ درخواست
          </Button>
        </>
      ) : state.kind === 'STALE' ? (
        <>
          <p role="alert">{errors.STALE}</p>
          <h4 className="font-bold">
            پیش‌نویس من — {version ? 'نسخهٔ مبنا ' + digits(version) : 'پیش از ثبت نخستین نسخه'}
          </h4>
          {!refreshing &&
          current &&
          submission &&
          current.version === submission.expectedCurrentVersion &&
          current.version > base.expectedCurrentVersion &&
          submission.id !== base.id &&
          submission.replay !== base.replay ? (
            <Comparison
              key={current.version}
              draft={state.draft}
              current={current}
              onContinue={resumeDraft}
            />
          ) : (
            <>
              <p>بازهٔ {digits(state.draft.windowDays)} روزه</p>
              <Summary terms={state.draft} />
              <Button type="button" tone="quiet" disabled={refreshing} onClick={refreshRules}>
                {refreshing ? 'در حال دریافت نسخهٔ جاری' : 'دریافت نسخهٔ جاری'}
              </Button>
            </>
          )}
        </>
      ) : state.kind === 'CLOSED' ? (
        <>
          <p role="alert">{state.error}</p>
          <Button type="button" tone="quiet" onClick={() => window.location.reload()}>
            دریافت نسخهٔ جاری
          </Button>
        </>
      ) : (
        <>
          <p>
            {version ? `نسخهٔ مبنا ${digits(version)} است. ` : 'این نخستین نسخه است. '}
            نسخهٔ جدید بلافاصله برای همهٔ سازمان‌ها اعمال می‌شود و جای همهٔ قواعد قبلی مشارکت را
            می‌گیرد. تغییر شاخص مشارکت موجودی قابل خرج را تغییر نمی‌دهد.
          </p>
          <form
            method="post"
            onChange={discardPreview}
            onReset={discardPreview}
            onSubmit={reviewDraft}
            hidden={!!review}
            aria-label="قواعد جدید مشارکت"
          >
            <fieldset disabled={busy || state.kind !== 'EDIT'} className="space-y-4">
              <p>
                برای دست‌کم یک رویداد، وزن و شیوهٔ شمارش را تعیین کنید. همهٔ اعداد باید صحیح باشند.
              </p>
              <input type="hidden" name={CSRF_FIELD} value={csrf} />
              <input type="hidden" name={SUBMISSION_FIELD} value={base.id} />
              <input type="hidden" name={REPLAY_FIELD} value={base.replay} />
              <input
                type="hidden"
                name="expectedCurrentVersion"
                value={base.expectedCurrentVersion}
              />
              <Count
                name="windowDays"
                label="طول بازهٔ متحرک به روز"
                max={366}
                initial={initial?.windowDays}
              />
              {events.map((event) => (
                <EventFields key={event.key} event={event} initial={initial} />
              ))}
              {state.kind === 'EDIT' && (
                <>
                  <p className="text-sm text-content-muted">
                    پیش‌نمایش فقط رویدادهای تأییدشدهٔ شما در سازمان جاری را بررسی می‌کند. هیچ قاعده
                    یا امتیازی ثبت نمی‌شود.
                  </p>
                  <Button
                    type="button"
                    tone="secondary"
                    disabled={preview === 'LOADING'}
                    onClick={(event) => void previewDraft(event.currentTarget.form)}
                  >
                    پیش‌نمایش مشارکت من
                  </Button>
                  <div aria-live="polite">
                    {preview === 'LOADING' ? (
                      <p role="status">در حال محاسبهٔ شاخص مشارکت شما…</p>
                    ) : preview && preview.currentVersion === submission?.expectedCurrentVersion ? (
                      <Preview result={preview} />
                    ) : null}
                  </div>
                  {state.error && <p role="alert">{state.error}</p>}
                </>
              )}
              <Button type="submit" disabled={preview === 'LOADING'}>
                بازبینی قاعدهٔ مشارکت
              </Button>
            </fieldset>
          </form>
          {review && (
            <div className="space-y-3">
              <h4 className="font-bold">بازبینی بازهٔ {digits(review.windowDays)} روزه</h4>
              <Summary terms={review} />
              {(sessionUnavailable || state.kind === 'RETRY') && (
                <p role="alert">
                  {sessionUnavailable && SESSION_REFUSAL_MESSAGES.SESSION_UNAVAILABLE}{' '}
                  {state.kind === 'RETRY' &&
                    'نتیجهٔ ثبت نامشخص است. فقط همان درخواست را دوباره بفرستید.'}
                </p>
              )}
              <div className="flex flex-wrap gap-3">
                <Button type="button" disabled={busy} onClick={confirm}>
                  {state.kind === 'RETRY' || sessionUnavailable
                    ? 'تلاش دوباره با همان درخواست'
                    : 'تأیید و ثبت مشارکت برای همهٔ سازمان‌ها'}
                </Button>
                {state.kind === 'REVIEW' && !sessionUnavailable && (
                  <Button
                    type="button"
                    tone="quiet"
                    disabled={busy}
                    onClick={() => setState({ kind: 'EDIT' })}
                  >
                    ویرایش پیش از ثبت
                  </Button>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
