'use client';

import { TZDate } from '@date-fns/tz';
import {
  useActionState,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

import {
  Alert,
  Button,
  Field,
  Identifier,
  IsolatedText,
  controlClassName,
  JalaliDateInput,
} from '@/ui';
import {
  DISPLAY_TIME_ZONE,
  formatJalaliDateLong,
  formatJalaliDateTime,
  normalizePersianLetters,
  normalizePersianText,
  toLatinDigits,
  toPersianDigits,
} from '@/lib/format';
import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import {
  EMPTY_RECORD_INSPECTION_FORM,
  EMPTY_RECORD_POLICY_FORM,
  POLICY_COVERAGES,
  RECORD_POLICY_FIELDS,
  type RecordInspectionField,
  type RecordInspectionFormValues,
} from '@/lib/asset-record-fields';
import { INSPECTION_RESULTS } from '@/lib/asset-fields';
import { inspectionResultLabel, policyCoverageLabel } from '@/lib/labels';
import { isSessionRefusal, SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type {
  ClaimOption,
  CorrectionDocument,
  PolicyDocumentOption,
  PolicyHistoryCheck,
  RecordPolicyFormValues,
} from '@/server/asset-records';

import { CLAIM_DOCUMENT_SEPARATOR, MAX_CLAIM_DOCUMENTS } from './insurance-form-fields';
import { IDLE_RECORD_FORM, type RecordFormState } from './record-form-state';
import {
  preflightPolicy,
  submitClaimRecord,
  submitRecordInspection,
  submitRecordPolicy,
} from './record-actions';

/**
 * The record commands on a machine's page, as plain `<form>`s around server
 * actions so each works before any bundle has loaded (docs/16 § ۱۶٫۲).
 *
 * Neither names its asset in a field: the action is bound to the page's asset
 * (`action.bind(null, assetId)`), the signed baseline beside it names the same
 * asset and form, and what a person types is only the record.
 *
 * Each carries the submission id minted for it and keeps it across an attempt
 * that came back with something to read. asset-service stores the answer under
 * it, so what makes a second press — or a send after an unconfirmed one —
 * harmless is that the same id replays the first answer and records nothing.
 */

export interface RecordIdentity {
  /** The page's asset, which the action is bound to. */
  readonly assetId: string;
  readonly csrfToken: string;
  /** Minted for this render and bound to this session. */
  readonly submissionId: string;
  /** The asset and the form, signed for this session (`sealAssetRecordBaseline`). */
  readonly baseline: string;
}

function Hidden({ csrfToken, submissionId, baseline }: Omit<RecordIdentity, 'assetId'>): ReactNode {
  return (
    <>
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submissionId} />
      <input type="hidden" name={BASELINE_FIELD} value={baseline} />
    </>
  );
}

/** A retry of the same form carries the same reference. */
function submissionOf(state: { kind: string; submissionId?: string }, minted: string): string {
  return state.kind === 'INVALID' && state.submissionId ? state.submissionId : minted;
}

function Banner({
  state,
  forbidden,
}: {
  state: RecordFormState<unknown, string>;
  forbidden: string;
}) {
  switch (state.kind) {
    case 'INVALID':
      return state.message ? <Alert tone="warning">{state.message}</Alert> : null;
    case 'REFUSED':
      return (
        <Alert tone="danger">
          {isSessionRefusal(state.reason)
            ? SESSION_REFUSAL_MESSAGES[state.reason]
            : 'این درخواست معتبر شناخته نشد. صفحه را تازه کنید و دوباره تلاش کنید.'}
        </Alert>
      );
    case 'FORBIDDEN':
      return (
        <Alert tone="danger">
          {forbidden} کد پیگیری: {state.correlationId}
        </Alert>
      );
    case 'NOT_FOUND':
      // The platform answers "no such machine" and "somebody else's" the same way.
      return (
        <Alert tone="danger">
          این دارایی پیدا نشد یا در سازمان فعال شما نیست. کد پیگیری: {state.correlationId}
        </Alert>
      );
    case 'UNCONFIRMED':
      return <UnconfirmedWriteAlert correlationId={state.correlationId} />;
    case 'FAILED':
      return (
        <Alert tone="danger">
          انجام نشد و چیزی ثبت نشد. می‌توانید دوباره بفرستید. کد پیگیری: {state.correlationId}
        </Alert>
      );
    case 'IDLE':
      return null;
  }
}

/**
 * Stays closed until asked for, and opens again when an attempt came back with
 * something to read.
 */
function Disclosure({
  summary,
  open,
  children,
}: {
  summary: string;
  open: boolean;
  children: ReactNode;
}) {
  return (
    <details open={open ? true : undefined}>
      <summary className="cursor-pointer text-content underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
        {summary}
      </summary>
      <div className="mt-4">{children}</div>
    </details>
  );
}

// ---------------------------------------------------------------------------
// Record a policy
// ---------------------------------------------------------------------------

type PolicyKey = Pick<RecordPolicyFormValues, 'policyNumber' | 'insurerName'>;
type PolicyPeriod = Pick<RecordPolicyFormValues, 'coverage' | 'validFrom' | 'validTo'>;
type ExistingPolicy = PolicyKey & PolicyPeriod;

interface PolicyFormProps extends RecordIdentity {
  readonly policies?: readonly ExistingPolicy[];
  readonly documents?: readonly PolicyDocumentOption[];
}

// Mirror canonicalAssetIdentifier without importing server code. Case, punctuation
// and ZWNJ are significant. Only the insurer passes through displayText first.
function canonicalIdentifier(value: string): string {
  return toLatinDigits(normalizePersianLetters(value.normalize('NFKC')))
    .replace(/ـ/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchingPolicy(
  draft: PolicyKey,
  policies: readonly ExistingPolicy[],
): ExistingPolicy | undefined {
  if (!draft.policyNumber || !draft.insurerName) return undefined;
  const number = canonicalIdentifier(draft.policyNumber);
  const insurer = canonicalIdentifier(normalizePersianText(draft.insurerName));
  if (!number || !insurer) return undefined;
  return policies.find(
    (policy) =>
      canonicalIdentifier(policy.policyNumber) === number &&
      canonicalIdentifier(policy.insurerName) === insurer,
  );
}

// Mirror localDateToIso in server/drivers for the canonical days submitted by JalaliDateInput.
function dayStart(day: string): number {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!parts) return NaN;
  const [, year, month, date] = parts;
  const start = new TZDate(
    Number(year),
    Number(month) - 1,
    Number(date),
    0,
    0,
    0,
    DISPLAY_TIME_ZONE,
  );
  return start.getMonth() === Number(month) - 1 && start.getDate() === Number(date)
    ? start.getTime()
    : NaN;
}

function overlapTime(instant: number): ReactNode {
  const date = new Date(instant);
  // Keep sub-minute intersections visible, as in the quote comparison.
  const seconds = date.getUTCSeconds();
  const milliseconds = date.getUTCMilliseconds();
  const suffix = seconds || milliseconds ? `:${String(seconds).padStart(2, '0')}` : '';
  const fraction = milliseconds ? `٫${String(milliseconds).padStart(3, '0')}` : '';
  return (
    <time dir="ltr" dateTime={date.toISOString()}>
      {formatJalaliDateTime(date)}
      {toPersianDigits(suffix + fraction)}
    </time>
  );
}

function PeriodPreview({
  period,
  policies,
}: {
  period: PolicyPeriod;
  policies: readonly ExistingPolicy[];
}): ReactNode {
  const { coverage, validFrom, validTo } = period;
  if (!POLICY_COVERAGES.some((choice) => choice === coverage)) return null;
  const start = dayStart(validFrom);
  const end = dayStart(validTo);
  if (!(start < end)) return null;

  const overlaps = policies.flatMap((policy) => {
    if (policy.coverage !== coverage) return [];
    const from = Math.max(start, Date.parse(policy.validFrom));
    const to = Math.min(end, Date.parse(policy.validTo));
    return from < to ? [{ policy, from, to }] : [];
  });
  if (!overlaps.length) return null;
  return (
    <Alert tone="warning" className="sm:col-span-2 [overflow-wrap:anywhere]">
      دورهٔ پیشنهادی با سوابق ثبت‌شدهٔ پوشش {policyCoverageLabel(coverage)} برای این دارایی
      هم‌پوشانی دارد. پیش از ثبت، بازه‌های مشترک را به وقت تهران بررسی کنید.
      <ul className="mt-2 flex flex-col gap-2">
        {overlaps.map(({ policy, from, to }, index) => (
          <li key={index}>
            <IsolatedText>{policy.insurerName}</IsolatedText>، شمارهٔ{' '}
            <Identifier>{policy.policyNumber}</Identifier>، از {overlapTime(from)} تا پیش از{' '}
            {overlapTime(to)}
          </li>
        ))}
      </ul>
    </Alert>
  );
}

export function RecordPolicyForm(identity: PolicyFormProps): ReactNode {
  // A new render may mint another submission id. Only changing the asset or
  // login should discard the local action state.
  return <PolicyForm key={`${identity.assetId}:${identity.csrfToken}`} {...identity} />;
}

const HISTORY_MESSAGES: Record<PolicyHistoryCheck['history'], string> = {
  MATCH: 'در سوابق قابل بررسی، بیمه‌نامه‌ای با همین مشخصات پیدا شد.',
  CONFLICT:
    'شماره و نام بیمه‌گر در سوابق قابل بررسی دیده شد، اما مشخصات متفاوت است یا چند سابقه وجود دارد.',
  ABSENT: 'در سوابق قابل بررسی، بیمه‌نامه‌ای با همین شماره و نام بیمه‌گر پیدا نشد.',
  UNAVAILABLE: 'بررسی سوابق ممکن نشد. بعداً دوباره بررسی کنید.',
};

const DOCUMENT_LINK_MESSAGES: Record<NonNullable<PolicyHistoryCheck['documentLink']>, string> = {
  LINKED: 'سند انتخاب‌شده به این سابقه پیوست شده است.',
  ABSENT: 'این سابقه پیوست ندارد.',
  DIFFERENT: 'سند دیگری به این سابقه پیوست شده است.',
  UNKNOWN: 'وضعیت پیوست سند انتخاب‌شده مشخص نیست.',
};

function documentLinkMessage(link?: PolicyHistoryCheck['documentLink']): string {
  return DOCUMENT_LINK_MESSAGES[link ?? 'UNKNOWN'];
}

const subscribeNever = (): (() => void) => () => {};
function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
}
type DraftCheck = {
  baseline: string;
  result?: Awaited<ReturnType<typeof preflightPolicy>>;
};

function HistoryLink({ href }: { href: string }): ReactNode {
  return (
    <a
      className="block font-medium underline underline-offset-4"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
    >
      مشاهدهٔ بیمه‌نامه در سوابق (زبانهٔ جدید)
    </a>
  );
}

function PolicyForm(identity: PolicyFormProps): ReactNode {
  const [state, action, pending] = useActionState<
    Awaited<ReturnType<typeof submitRecordPolicy>>,
    FormData
  >(submitRecordPolicy.bind(null, identity.assetId), IDLE_RECORD_FORM);

  const retry = state.kind === 'UNCONFIRMED';
  const values: RecordPolicyFormValues =
    (state.kind === 'INVALID' || retry ? state.values : null) ?? EMPTY_RECORD_POLICY_FORM;
  const documents = identity.documents ?? [];
  const [selection, setSelection] = useState<{ source: typeof state; id: string }>();
  const documentId =
    !retry && selection?.source === state ? selection.id : (values.documentId ?? '');
  const missingRequest = retry && (!state.submissionId || !state.values);
  const hydrated = useHydrated();
  const [check, setCheck] = useState<DraftCheck>();
  const draft = !retry && !pending && check?.baseline === identity.baseline ? check : undefined;
  const result = draft?.result;
  const checking = !!draft && !result;
  const errors =
    result?.history === 'INVALID'
      ? result.fieldErrors
      : state.kind === 'INVALID' && !draft
        ? state.fieldErrors
        : {};

  async function checkDraft(form: HTMLFormElement): Promise<void> {
    const request = { baseline: identity.baseline };
    setCheck(request);
    const response = await preflightPolicy(identity.assetId, new FormData(form)).catch(
      () => ({ history: 'UNAVAILABLE' }) as const,
    );
    // Edits, a submit or a newer check retire even an in-flight match.
    setCheck((current) => (current === request ? { ...request, result: response } : current));
  }
  // A new action result owns the fields again. Never use an edit to reconstruct a retry.
  const [edit, setEdit] = useState<{ source: typeof state; fields: PolicyKey }>();
  const { policyNumber, insurerName } = edit?.source === state ? edit.fields : values;
  const match = retry
    ? undefined
    : matchingPolicy({ policyNumber, insurerName }, identity.policies ?? []);
  const fields = useRef<HTMLFieldSetElement>(null);
  const [period, setPeriod] = useState<PolicyPeriod>();
  useEffect(() => {
    const group = fields.current;
    if (!group || retry) return;
    const coverage = group.querySelector<HTMLSelectElement>('select[name="coverage"]');
    if (!coverage) return;
    let last: PolicyPeriod | undefined;
    const readPeriod = (): void => {
      const validFrom =
        group.querySelector<HTMLInputElement>('input[name="validFrom"]')?.value ?? '';
      const validTo = group.querySelector<HTMLInputElement>('input[name="validTo"]')?.value ?? '';
      const choice = coverage.value;
      if (last?.coverage === choice && last.validFrom === validFrom && last.validTo === validTo)
        return;
      if (last) setCheck(undefined);
      last = { coverage: choice, validFrom, validTo };
      if (identity.policies?.length) setPeriod(last);
    };
    // The calendar picker updates the named hidden input without a text change event.
    // Observe the canonical values so both entry paths preview exactly what will be sent.
    const observer = new MutationObserver(readPeriod);
    observer.observe(group, { subtree: true, attributeFilter: ['value'], childList: true });
    coverage.addEventListener('change', readPeriod);
    readPeriod();
    return () => {
      observer.disconnect();
      coverage.removeEventListener('change', readPeriod);
    };
  }, [retry, state, identity.policies?.length]);

  return (
    <Disclosure summary="ثبت بیمه‌نامه…" open={state.kind !== 'IDLE'}>
      <form
        action={action}
        className="flex flex-col gap-4"
        aria-label="ثبت بیمه‌نامه"
        onChangeCapture={() => setCheck(undefined)}
        onReset={() => setCheck(undefined)}
        onSubmit={() => setCheck(undefined)}
      >
        <Hidden
          csrfToken={identity.csrfToken}
          submissionId={
            retry ? (state.submissionId ?? '') : submissionOf(state, identity.submissionId)
          }
          baseline={identity.baseline}
        />
        {retry && !missingRequest ? (
          <Alert tone="warning">
            ثبت بیمه‌نامه هنوز تأیید نشده است.{' '}
            {state.history
              ? HISTORY_MESSAGES[state.history]
              : 'می‌توانید بدون ارسال دوبارهٔ درخواست، سوابق را بررسی کنید.'}{' '}
            {documentId &&
              documentLinkMessage(
                state.history === 'MATCH' && !pending ? state.documentLink : undefined,
              )}{' '}
            بررسی سوابق، ثبت این درخواست یا صدور بیمه‌نامه را تأیید نمی‌کند. کد پیگیری:{' '}
            {state.correlationId}
            {state.history === 'MATCH' && !pending && <HistoryLink href={state.historyHref} />}
          </Alert>
        ) : (
          <Banner state={state} forbidden="اجازهٔ ثبت بیمه‌نامه به شما داده نشده است." />
        )}

        {retry &&
          !missingRequest &&
          RECORD_POLICY_FIELDS.map((name) => (
            <input key={name} type="hidden" name={name} value={values[name]} />
          ))}
        {retry && !missingRequest && values.documentId && (
          <input type="hidden" name="documentId" value={values.documentId} />
        )}
        <fieldset
          ref={fields}
          key={retry ? 'retry' : 'edit'}
          disabled={retry}
          className="grid gap-4 sm:grid-cols-2"
        >
          <Field label="شمارهٔ بیمه‌نامه" required error={errors.policyNumber}>
            {(control) => (
              <input
                {...control}
                name="policyNumber"
                type="text"
                dir="ltr"
                value={policyNumber}
                onChange={(event) =>
                  setEdit({
                    source: state,
                    fields: { policyNumber: event.currentTarget.value, insurerName },
                  })
                }
                maxLength={64}
                autoComplete="off"
                className={controlClassName}
              />
            )}
          </Field>
          <Field label="شرکت بیمه" required error={errors.insurerName}>
            {(control) => (
              <input
                {...control}
                name="insurerName"
                type="text"
                value={insurerName}
                onChange={(event) =>
                  setEdit({
                    source: state,
                    fields: { policyNumber, insurerName: event.currentTarget.value },
                  })
                }
                maxLength={200}
                autoComplete="off"
                className={controlClassName}
              />
            )}
          </Field>
          {match && (
            <Alert tone="warning" className="sm:col-span-2 [overflow-wrap:anywhere]">
              بیمه‌نامه‌ای با همین شماره و شرکت بیمه برای این دارایی ثبت شده است. پیش از ثبت، این
              سابقه را بررسی کنید.
              <p>
                <IsolatedText>{match.insurerName}</IsolatedText>، شمارهٔ{' '}
                <Identifier>{match.policyNumber}</Identifier>، {policyCoverageLabel(match.coverage)}
                ، از {formatJalaliDateLong(match.validFrom)} تا{' '}
                {formatJalaliDateLong(match.validTo)}
              </p>
            </Alert>
          )}
          <Field label="نوع پوشش" required error={errors.coverage}>
            {(control) => (
              <select
                // Keyed by its default: a select reads `defaultValue` only at mount (docs/16 § ۱۶٫۱).
                key={values.coverage}
                {...control}
                name="coverage"
                defaultValue={values.coverage}
                className={controlClassName}
              >
                <option value="">انتخاب کنید…</option>
                {POLICY_COVERAGES.map((coverage) => (
                  <option key={coverage} value={coverage}>
                    {policyCoverageLabel(coverage)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {documents.length || documentId || errors.documentId ? (
            <Field
              label="سند بیمه‌نامه (اختیاری)"
              error={errors.documentId}
              hint="اگر مشخصات بیمه‌نامه با یک سابقه مطابقت داشته باشد، وضعیت پیوست سند انتخاب‌شده هم بررسی می‌شود."
            >
              {(control) => (
                <select
                  {...control}
                  name="documentId"
                  className={controlClassName}
                  value={documentId}
                  onChange={(event) =>
                    setSelection({ source: state, id: event.currentTarget.value })
                  }
                >
                  <option value="">بدون پیوست</option>
                  {documentId && !documents.some((doc) => doc.documentId === documentId) && (
                    <option value={documentId}>سند انتخاب‌شده دیگر در فهرست نیست</option>
                  )}
                  {documents.map((doc, index) => (
                    <option key={doc.documentId} value={doc.documentId}>
                      {(index + 1).toLocaleString('fa-IR')} ـ {doc.title}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          ) : (
            <div className="hidden sm:block" aria-hidden="true" />
          )}
          <Field label="تاریخ شروع" required error={errors.validFrom} hint="از آغاز همین روز.">
            {(control) => (
              <JalaliDateInput
                {...control}
                name="validFrom"
                type="date"
                defaultValue={values.validFrom}
                className={controlClassName}
              />
            )}
          </Field>
          <Field
            label="تاریخ پایان"
            required
            error={errors.validTo}
            hint="بیمه‌نامه از آغاز این روز دیگر معتبر شمرده نمی‌شود."
          >
            {(control) => (
              <JalaliDateInput
                {...control}
                name="validTo"
                type="date"
                defaultValue={values.validTo}
                className={controlClassName}
              />
            )}
          </Field>
          {!retry && period && identity.policies?.length ? (
            <PeriodPreview period={period} policies={identity.policies} />
          ) : null}
          <Field label="حق بیمه (ریال)" error={errors.premium} hint="اختیاری.">
            {(control) => (
              <input
                {...control}
                name="premium"
                type="text"
                inputMode="numeric"
                dir="ltr"
                defaultValue={values.premium}
                autoComplete="off"
                className={controlClassName}
              />
            )}
          </Field>
          <Field label="سرمایهٔ بیمه (ریال)" error={errors.insuredValue} hint="اختیاری.">
            {(control) => (
              <input
                {...control}
                name="insuredValue"
                type="text"
                inputMode="numeric"
                dir="ltr"
                defaultValue={values.insuredValue}
                autoComplete="off"
                className={controlClassName}
              />
            )}
          </Field>
        </fieldset>

        {result && (
          <Alert tone="warning">
            {result.history === 'INVALID'
              ? 'برای بررسی سوابق، خطاهای فرم را برطرف کنید.'
              : HISTORY_MESSAGES[result.history]}{' '}
            {documentId &&
              documentLinkMessage(
                result.history === 'MATCH' ? result.documentLink : undefined,
              )}{' '}
            این بررسی چیزی ثبت نمی‌کند و صدور بیمه‌نامه را تأیید نمی‌کند.
            {result.history === 'MATCH' && <HistoryLink href={result.historyHref} />}
          </Alert>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {retry ? (
            <>
              <Button
                type="submit"
                name="policyIntent"
                value="refresh"
                disabled={pending || missingRequest}
              >
                {pending ? 'لطفاً صبر کنید…' : 'بررسی دوبارهٔ سوابق بیمه'}
              </Button>
              <Button
                type="submit"
                tone="secondary"
                name="policyIntent"
                value="retry"
                disabled={pending || missingRequest}
              >
                ارسال دوبارهٔ همین بیمه‌نامه
              </Button>
            </>
          ) : (
            <>
              {hydrated && (
                <Button
                  type="button"
                  tone="secondary"
                  disabled={pending || checking}
                  onClick={(event) => {
                    const form = event.currentTarget.form;
                    if (form?.reportValidity()) void checkDraft(form);
                  }}
                >
                  {checking ? 'در حال بررسی سوابق…' : 'بررسی سوابق پیش از ثبت'}
                </Button>
              )}
              <Button type="submit" disabled={pending}>
                {pending ? 'در حال ثبت…' : 'ثبت بیمه‌نامه'}
              </Button>
            </>
          )}
        </div>
      </form>
    </Disclosure>
  );
}

// ---------------------------------------------------------------------------
// File a claim or attach a dossier document to a specific claim
// ---------------------------------------------------------------------------

export interface ClaimCorrection {
  readonly anchor: string;
  readonly policy: string;
  readonly incidentAt: string;
  readonly documents: readonly CorrectionDocument[] | null;
}

interface ClaimFormProps extends RecordIdentity {
  claimAnchor: string | null;
  options: readonly ClaimOption[];
  documentOptions?: readonly ClaimOption[] | undefined;
  registration?: { filingKey: string; form: ReactNode } | undefined;
  filingReturn?: { filingKey: string; value: string } | null | undefined;
  // A rejected policy link (null) must open a blank form, unlike an ordinary visit.
  initialSelection?: string | null | undefined;
  correction?: ClaimCorrection | null | undefined;
}

// Never a valid document token. Require an explicit replacement or opt-out.
const UNAVAILABLE_DOCUMENT = 'unavailable';

function ClaimDocuments({
  options,
  selected,
  missing,
  required,
  pending,
  error,
  onChange,
}: {
  options: readonly ClaimOption[];
  selected: readonly string[];
  missing: readonly string[];
  required: boolean;
  pending: boolean;
  error: string | undefined;
  onChange: (selection: string[]) => void;
}): ReactNode {
  const groupId = useId();
  const [first = '', ...extras] = selected;
  if (!required && !options.length && !first) return null;
  const missingFirst = missing.includes(first);
  const firstOptions = options.filter(({ value }) => !extras.includes(value));
  const moreOptions = [
    ...missing.map((value) => ({ value, label: 'مدرک قبلی در دسترس نیست' })),
    ...options,
  ].filter(({ value }) => value !== first);
  const atLimit = selected.length >= MAX_CLAIM_DOCUMENTS;
  return (
    <>
      <Field
        label="مدرک پیوست از پروندهٔ همین دارایی"
        required={required}
        hint={
          !options.length
            ? 'مدرک قابل انتخابی برای این دارایی در دسترس نیست.'
            : (required ? '' : 'اختیاری. ') +
              'هر مدرک پس از ثبت درخواست، جداگانه پیوست می‌شود.' +
              (options.length > 1
                ? ' پس از انتخاب مدرک اول، می‌توانید مدارک دیگری هم انتخاب کنید.'
                : '')
        }
        error={
          missingFirst
            ? 'مدرک قبلی در دسترس نیست. دوباره انتخاب کنید.'
            : missing.length
              ? 'در بخش مدارک دیگر، انتخاب مدرک خارج از دسترس را بردارید.'
              : error
        }
      >
        {(control) => (
          <select
            {...control}
            name={extras.length ? undefined : 'claimDocument'}
            required={required}
            disabled={pending}
            size={Math.min(4, firstOptions.length + (missingFirst ? 2 : 1))}
            value={first}
            onChange={(event) => {
              const value = event.currentTarget.value;
              onChange(value ? [value, ...extras] : []);
            }}
            className={controlClassName}
          >
            <option value="">
              {extras.length
                ? 'حذف همهٔ انتخاب‌ها'
                : required
                  ? 'مدرک را انتخاب کنید'
                  : 'بدون پیوست'}
            </option>
            {missingFirst && <option value={first}>مدرک قبلی در دسترس نیست</option>}
            {firstOptions.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        )}
      </Field>
      {/* Keep the native single selection and the signed retry on the same form field. */}
      {extras.length > 0 && (
        <input type="hidden" name="claimDocument" value={selected.join(CLAIM_DOCUMENT_SEPARATOR)} />
      )}
      {first && moreOptions.length > 0 && (
        <fieldset className="flex flex-col gap-1" disabled={pending}>
          <legend className="text-sm font-medium">مدارک دیگر از همین پرونده</legend>
          <p className="text-sm" aria-live="polite">
            تعداد مدارک انتخاب‌شده: {toPersianDigits(String(selected.length))} از{' '}
            {toPersianDigits(String(MAX_CLAIM_DOCUMENTS))}
          </p>
          {moreOptions.map(({ value, label }, index) => {
            const checked = extras.includes(value);
            const id = `${groupId}-document-${index}`;
            return (
              <label key={value} htmlFor={id} className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  id={id}
                  aria-label={label}
                  type="checkbox"
                  checked={checked}
                  disabled={!checked && atLimit}
                  onChange={() =>
                    onChange(
                      checked ? selected.filter((token) => token !== value) : [...selected, value],
                    )
                  }
                />
                <IsolatedText>{label}</IsolatedText>
              </label>
            );
          })}
        </fieldset>
      )}
    </>
  );
}

export function RecordClaimForm({
  refreshKey,
  submitKey,
  submissionId,
  baseline,
  ...props
}: ClaimFormProps & { submitKey: string; refreshKey: string | undefined }): ReactNode {
  // Keep the signed pair across reads and document uploads. A different
  // correction starts a new filing only if the previous write is settled.
  const next = { submitKey, submissionId, baseline };
  const [issued, setIssued] = useState(next);
  if (refreshKey === issued.submitKey && issued.submitKey !== submitKey) {
    setIssued(next);
  }
  return (
    <ClaimFields
      key={issued.submitKey}
      {...props}
      submissionId={issued.submissionId}
      baseline={issued.baseline}
      startFiling={issued.submitKey === submitKey ? undefined : () => setIssued(next)}
    />
  );
}

function ClaimFields({
  claimAnchor,
  options,
  documentOptions: filingDocuments = [],
  registration,
  filingReturn,
  initialSelection,
  correction,
  startFiling,
  ...identity
}: ClaimFormProps & { startFiling: (() => void) | undefined }): ReactNode {
  const [response, action, pending] = useActionState<
    Awaited<ReturnType<typeof submitClaimRecord>>,
    FormData
  >(submitClaimRecord.bind(null, identity.assetId, claimAnchor), IDLE_RECORD_FORM);

  const filing = claimAnchor === null;
  const hydrated = useHydrated();
  const [source] = useState(correction);
  const [returned, setReturned] = useState(false);
  // A document return carries no original URL selection. Preserve the active
  // draft through that round trip, but clear it on an explicit new filing.
  const switching =
    !!startFiling &&
    (correction === undefined
      ? source !== undefined && (initialSelection !== undefined || filingReturn === undefined)
      : returned ||
        source?.anchor !== correction?.anchor ||
        source?.policy !== correction?.policy ||
        source?.incidentAt !== correction?.incidentAt ||
        source === undefined);
  const canStart =
    !pending &&
    response.kind !== 'UNCONFIRMED' &&
    response.kind !== 'ATTACHMENT_PENDING' &&
    response.kind !== 'ATTACHMENT_BLOCKED';
  useEffect(() => {
    if (canStart && switching) startFiling();
  }, [canStart, switching, startFiling]);
  // The page keys this form by actor, login, organization and asset. Within
  // that scope only the claim number belongs to the selected policy.
  const [choice, setChoice] = useState({
    link: initialSelection,
    value: initialSelection ?? '',
    draft: 0,
  });
  const [submission, setSubmission] = useState({ current: choice, previous: choice });
  const [documentChoice, setDocumentChoice] = useState<{ draft: number; values: string[] }>({
    draft: choice.draft,
    values: [],
  });
  const [registering, setRegistering] = useState<ClaimFormProps['registration']>();
  const hasPolicy = filing && options.some(({ value }) => value === choice.value);
  const missingPolicy = returned && !hasPolicy;
  const correcting = !!source && choice.draft === 0;
  // The upload redirect drops the correction link. Preserve only choices
  // whose exact dossier link is still present in the new read.
  const references = correcting
    ? correction === undefined
      ? source.documents
      : correction?.documents
    : undefined;
  const reuseByDocument = new Map(
    references?.map(({ filingValue, reuseValue }) => [filingValue, reuseValue] as const),
  );
  const documentOptions =
    references === null
      ? []
      : filingDocuments.flatMap(({ value, label }) => {
          const reuse = reuseByDocument.get(value);
          if (reuse === null) return [];
          if (reuse) return [{ value: reuse, label: `استفادهٔ دوباره از «${label}»` }];
          // A dossier title could itself look like a reuse option.
          return [{ value, label: reuseByDocument.size ? `از پروندهٔ دارایی «${label}»` : label }];
        });
  const selectedDocuments = documentChoice.draft === choice.draft ? documentChoice.values : [];
  const missingDocuments = selectedDocuments.filter(
    (token) => !documentOptions.some(({ value }) => value === token),
  );
  const missingDocument = missingDocuments.length > 0;
  const atDocumentLimit = selectedDocuments.length >= MAX_CLAIM_DOCUMENTS;
  // Only consume the return for the upload opened here. Reloading a link or
  // opening a second upload must never overwrite a later manual selection.
  if (
    registering &&
    registration?.filingKey !== registering.filingKey &&
    filingReturn !== undefined
  ) {
    setRegistering(undefined);
    setReturned(true);
    const registered =
      filingReturn?.filingKey === registering.filingKey ? filingReturn.value : UNAVAILABLE_DOCUMENT;
    setDocumentChoice({
      draft: choice.draft,
      values: [registered, ...selectedDocuments.filter((value) => value !== registered)],
    });
    // The upload redirect drops the original policy link. Keep the actual
    // dropdown choice and the mounted incident fields, including any edits.
    setChoice({
      ...choice,
      link: initialSelection,
      value: hasPolicy ? choice.value : '',
    });
  } else if (!switching && choice.link !== initialSelection) {
    setRegistering(undefined);
    setReturned(false);
    setChoice({
      link: initialSelection,
      value: initialSelection ?? '',
      // Start blank on a rejected link. Keep any new edits made after that reset.
      draft: filing && initialSelection === null ? choice.draft + 1 : choice.draft,
    });
  }
  const form = useRef<HTMLFormElement>(null);
  const upload = useRef<HTMLElement>(null);
  useEffect(() => {
    const details = upload.current?.querySelector('details');
    if (registering && details) {
      details.open = true;
      details.querySelector('summary')?.focus();
    }
  }, [registering]);
  useEffect(() => {
    // A history link also reopens a manually collapsed draft.
    const disclosure = form.current?.closest('details');
    if (filing && (initialSelection !== undefined || returned) && disclosure)
      disclosure.open = true;
  }, [filing, initialSelection, returned]);

  // While a new request is pending, useActionState still holds the previous
  // response. Keep validation with its choice, even on a round trip. An
  // uncertain write always keeps its original payload and submission key.
  const submittedFrom = pending ? submission.previous : submission.current;
  const state =
    response.kind === 'INVALID' && submittedFrom !== choice ? IDLE_RECORD_FORM : response;
  const incident =
    response.kind === 'INVALID' && submittedFrom.draft === choice.draft
      ? response.values
      : undefined;
  // A native form reset restores the mounted default. Refresh it for links and
  // submissions, leaving keyboard focus in place during dropdown edits.
  const selectionKey = filing
    ? `${initialSelection}:${submission.current.value}`
    : (initialSelection ?? '');
  const title = filing ? 'ثبت درخواست خسارت' : 'افزودن مدرک به پروندهٔ خسارت';
  if (switching && canStart) return null;
  if (state.kind === 'ATTACHMENT_BLOCKED') {
    return (
      <Alert tone="warning">
        ادامهٔ پیوست مدرک در این فرم ممکن نیست. پیش از هر اقدام، سوابق خسارت و مدارک پرونده را
        دوباره بررسی کنید.
      </Alert>
    );
  }
  if (state.kind === 'ATTACHMENT_PENDING') {
    return (
      <Disclosure summary="پیگیری پیوست مدرک خسارت…" open>
        <form
          ref={form}
          action={action}
          aria-label="پیگیری پیوست مدرک خسارت"
          className="flex flex-col gap-4"
          dir="rtl"
        >
          <Hidden
            csrfToken={identity.csrfToken}
            baseline={state.baseline}
            submissionId={state.submissionId}
          />
          <input type="hidden" name="attachmentReceipt" value={state.receipt} />
          <input type="hidden" name="claimIntent" value="attach" />
          <Alert tone="warning">
            درخواست خسارت ثبت شد، اما پیوست مدرک هنوز تأیید نشده است. ثبت درخواست به معنی تأیید
            خسارت یا پرداخت نیست. با تلاش دوباره فقط مدارکی ارسال می‌شوند که هنوز پیوست نشده‌اند. کد
            پیگیری: {state.correlationId}
          </Alert>
          <Button type="submit" disabled={pending}>
            تلاش دوباره فقط برای پیوست مدرک
          </Button>
        </form>
      </Disclosure>
    );
  }
  const retry = state.kind === 'UNCONFIRMED';
  const submissionBlocked =
    !!registering ||
    pending ||
    (!retry &&
      (missingDocument ||
        missingPolicy ||
        references === null ||
        (correcting && !selectedDocuments.length)));
  const values = retry || state.kind === 'INVALID' ? state.values : undefined;
  const errors = state.kind === 'INVALID' ? state.fieldErrors : {};
  const banner =
    state.kind === 'NOT_FOUND' ? (
      <Alert tone="danger">
        دارایی، بیمه‌نامه، پرونده یا مدرک مورد نظر در دسترس نیست.{' '}
        {!filing && 'صفحه را تازه کنید و مدرک را دوباره انتخاب کنید. '}
        کد پیگیری: {state.correlationId}
      </Alert>
    ) : (
      <Banner state={state} forbidden="اجازهٔ ثبت یا تکمیل این پروندهٔ خسارت را ندارید." />
    );
  if (retry && (!state.submissionId || !values)) return banner;

  return (
    <Disclosure
      key={choice.draft}
      summary={title + '…'}
      open={response.kind !== 'IDLE' || initialSelection !== undefined || returned}
    >
      <form
        ref={form}
        action={action}
        inert={!!registering}
        onSubmit={(event) => {
          if (submissionBlocked) {
            event.preventDefault();
            return;
          }
          setSubmission({ current: choice, previous: submission.current });
        }}
        aria-label={title}
        className="flex flex-col gap-4"
        dir="rtl"
      >
        <Hidden
          csrfToken={identity.csrfToken}
          baseline={values?.baseline ?? identity.baseline}
          submissionId={
            retry ? (state.submissionId ?? '') : submissionOf(state, identity.submissionId)
          }
        />
        {banner}
        {correcting && !retry && (
          <Alert tone="info">
            درخواست اصلاح‌شده به‌صورت پرونده‌ای تازه ثبت می‌شود. پروندهٔ ردشده در سوابق می‌ماند.
            بیمه‌نامه و زمان حادثه را بررسی کنید و مدرک را دوباره انتخاب کنید.
            {references?.some(({ reuseValue }) => reuseValue) &&
              ' برای پیوست مدرک پروندهٔ ردشده، گزینهٔ «استفادهٔ دوباره» را انتخاب کنید. هیچ مدرکی خودکار منتقل نمی‌شود.'}
          </Alert>
        )}
        {references === null && !retry && (
          <Alert tone="warning">
            بررسی مدارک پروندهٔ ردشده ممکن نشد. برای ثبت درخواست اصلاح‌شده صفحه را تازه کنید.
          </Alert>
        )}
        {retry && switching && (
          <Alert tone="warning">پیش از ثبت درخواست تازه، نتیجهٔ درخواست قبلی را پیگیری کنید.</Alert>
        )}
        {filing && initialSelection === null && !choice.value && state.kind === 'IDLE' && (
          <Alert tone="warning">
            بیمه‌نامهٔ انتخاب‌شده در دسترس نیست. بیمه‌نامهٔ زمان حادثه را از فهرست انتخاب کنید.
          </Alert>
        )}
        {retry && values ? (
          <>
            {filing && initialSelection !== undefined && initialSelection !== values.selection && (
              <p>بیمه‌نامه تغییر نکرد. ارسال دوباره فقط برای بیمه‌نامهٔ درخواست قبلی است.</p>
            )}
            <input type="hidden" name="selection" value={values.selection} />
            {filing && (
              <>
                <input type="hidden" name="incidentAt" value={values.incidentAt} />
                <input type="hidden" name="description" value={values.description} />
                <input type="hidden" name="claimNumber" value={values.claimNumber} />
                <input type="hidden" name="claimedAmountMinor" value={values.claimedAmountMinor} />
                {values.claimDocument && (
                  <input type="hidden" name="claimDocument" value={values.claimDocument} />
                )}
              </>
            )}
            <input type="hidden" name="claimIntent" value="retry" />
            <Button type="submit" disabled={pending}>
              ارسال دوبارهٔ همین درخواست
            </Button>
          </>
        ) : (
          <>
            <Field
              label={filing ? 'بیمه‌نامهٔ زمان حادثه' : 'مدرک از پروندهٔ همین دارایی'}
              required
              error={
                missingPolicy
                  ? 'بیمه‌نامهٔ انتخاب‌شده در دسترس نیست. بیمه‌نامهٔ زمان حادثه را از فهرست انتخاب کنید.'
                  : errors.selection
              }
              hint={
                filing
                  ? undefined
                  : 'برای تشخیص مدارک هم‌نام، نوع و تاریخ‌های صدور و انقضا را بررسی کنید. مدارک با مشخصات یکسان نمایش داده نمی‌شوند.'
              }
            >
              {(control) => (
                <select
                  key={selectionKey}
                  {...control}
                  name="selection"
                  className={controlClassName}
                  defaultValue={
                    filing ? choice.value : (values?.selection ?? initialSelection ?? '')
                  }
                  onChange={(event) => {
                    if (filing) setChoice({ ...choice, value: event.currentTarget.value });
                  }}
                >
                  <option value="">انتخاب کنید</option>
                  {options.map(({ value, label }) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {filing && (
              <>
                <Field label="تاریخ و ساعت حادثه به وقت تهران" required error={errors.incidentAt}>
                  {(control) => (
                    <JalaliDateInput
                      {...control}
                      name="incidentAt"
                      type="datetime-local"
                      step={1}
                      defaultValue={incident?.incidentAt ?? (correcting ? source.incidentAt : '')}
                      className={controlClassName}
                    />
                  )}
                </Field>
                <Field
                  label="شرح حادثه"
                  required
                  error={errors.description}
                  hint="از ۱۰ تا ۲۰۰۰ نویسه."
                >
                  {(control) => (
                    <textarea
                      {...control}
                      name="description"
                      minLength={10}
                      maxLength={2000}
                      defaultValue={incident?.description ?? ''}
                      className={controlClassName}
                    />
                  )}
                </Field>
                <Field label="شمارهٔ پرونده" error={errors.claimNumber} hint="اختیاری.">
                  {(control) => (
                    <input
                      key={choice.value}
                      {...control}
                      name="claimNumber"
                      maxLength={64}
                      defaultValue={values?.claimNumber ?? ''}
                      className={controlClassName}
                    />
                  )}
                </Field>
                <Field
                  label="مبلغ درخواستی (ریال)"
                  error={errors.claimedAmountMinor}
                  hint="اختیاری. ثبت این مبلغ به معنی تأیید خسارت یا پرداخت نیست."
                >
                  {(control) => (
                    <input
                      {...control}
                      name="claimedAmountMinor"
                      inputMode="numeric"
                      dir="ltr"
                      defaultValue={incident?.claimedAmountMinor ?? ''}
                      className={controlClassName}
                    />
                  )}
                </Field>
                <ClaimDocuments
                  options={documentOptions}
                  selected={selectedDocuments}
                  missing={missingDocuments}
                  required={correcting}
                  pending={pending}
                  error={errors.claimDocument}
                  onChange={(values) => setDocumentChoice({ draft: choice.draft, values })}
                />
                {hydrated && registration && hasPolicy && references !== null && (
                  <Button
                    type="button"
                    tone="secondary"
                    disabled={pending || !!registering || missingDocument || atDocumentLimit}
                    onClick={() => setRegistering(registration)}
                  >
                    ثبت مدرک تازه برای این درخواست
                  </Button>
                )}
              </>
            )}
            <Button type="submit" disabled={submissionBlocked}>
              {title}
            </Button>
          </>
        )}
      </form>
      {registering && (
        <section
          ref={upload}
          aria-label="ثبت مدرک برای درخواست تازه"
          className="flex flex-col gap-4"
          dir="rtl"
        >
          <p className="text-sm">
            پیش‌نویس شما در همین صفحه می‌ماند. پس از ثبت مدرک، پیوست را بررسی کنید و درخواست خسارت
            را جداگانه بفرستید.
          </p>
          {registering.form}
          <Button type="button" tone="secondary" onClick={() => setRegistering(undefined)}>
            بازگشت به پیش‌نویس خسارت
          </Button>
        </section>
      )}
    </Disclosure>
  );
}

// ---------------------------------------------------------------------------
// Record an inspection
// ---------------------------------------------------------------------------

export function RecordInspectionForm(identity: RecordIdentity) {
  const [state, action, pending] = useActionState<
    RecordFormState<RecordInspectionFormValues, RecordInspectionField>,
    FormData
  >(submitRecordInspection.bind(null, identity.assetId), IDLE_RECORD_FORM);

  const values = state.kind === 'INVALID' ? state.values : EMPTY_RECORD_INSPECTION_FORM;
  const errors = state.kind === 'INVALID' ? state.fieldErrors : {};

  return (
    <Disclosure summary="ثبت معاینهٔ فنی…" open={state.kind !== 'IDLE'}>
      <form action={action} className="flex flex-col gap-4" aria-label="ثبت معاینهٔ فنی">
        <Hidden
          csrfToken={identity.csrfToken}
          submissionId={submissionOf(state, identity.submissionId)}
          baseline={identity.baseline}
        />
        <Banner state={state} forbidden="اجازهٔ ثبت معاینهٔ فنی به شما داده نشده است." />

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="شمارهٔ گواهی" required error={errors.certificateNo}>
            {(control) => (
              <input
                {...control}
                name="certificateNo"
                type="text"
                dir="ltr"
                defaultValue={values.certificateNo}
                maxLength={64}
                autoComplete="off"
                className={controlClassName}
              />
            )}
          </Field>
          <Field label="مرکز معاینه" error={errors.centerName} hint="اختیاری.">
            {(control) => (
              <input
                {...control}
                name="centerName"
                type="text"
                defaultValue={values.centerName}
                maxLength={200}
                autoComplete="off"
                className={controlClassName}
              />
            )}
          </Field>
          <Field label="نتیجهٔ معاینه" required error={errors.result}>
            {(control) => (
              <select
                // Keyed by its default: a select reads `defaultValue` only at mount (docs/16 § ۱۶٫۱).
                key={values.result}
                {...control}
                name="result"
                defaultValue={values.result}
                className={controlClassName}
              >
                <option value="">انتخاب کنید…</option>
                {INSPECTION_RESULTS.map((result) => (
                  <option key={result} value={result}>
                    {inspectionResultLabel(result)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <div className="hidden sm:block" aria-hidden="true" />
          <Field label="تاریخ معاینه" required error={errors.inspectedAt}>
            {(control) => (
              <JalaliDateInput
                {...control}
                name="inspectedAt"
                type="date"
                defaultValue={values.inspectedAt}
                className={controlClassName}
              />
            )}
          </Field>
          <Field
            label="تاریخ پایان اعتبار"
            required
            error={errors.validTo}
            hint="موعد معاینهٔ بعدی؛ گواهی از آغاز این روز دیگر معتبر شمرده نمی‌شود."
          >
            {(control) => (
              <JalaliDateInput
                {...control}
                name="validTo"
                type="date"
                defaultValue={values.validTo}
                className={controlClassName}
              />
            )}
          </Field>
        </div>

        <Field label="یادداشت" error={errors.notes} hint="اختیاری؛ حداکثر ۱۰۰۰ نویسه.">
          {(control) => (
            <textarea
              {...control}
              name="notes"
              rows={2}
              defaultValue={values.notes}
              maxLength={1000}
              className={controlClassName}
            />
          )}
        </Field>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" disabled={pending}>
            {pending ? 'در حال ثبت…' : 'ثبت معاینهٔ فنی'}
          </Button>
        </div>
      </form>
    </Disclosure>
  );
}
