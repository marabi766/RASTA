'use client';

import { startTransition, useActionState, useState, type ReactNode } from 'react';

import { Alert, Button, Field, IsolatedText, controlClassName } from '@/ui';
import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { isSessionRefusal, SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import {
  EMPTY_APPROVE_FORM,
  EMPTY_REASON_FORM,
  EMPTY_REGISTER_FORM,
  EMPTY_REJECT_FORM,
  EMPTY_SUBMIT_FORM,
  EVIDENCE_ID_PREFIX,
  EVIDENCE_LABEL_PREFIX,
  HELD_IN_PROGRESS_MESSAGE,
  INITIAL_EVIDENCE_ROWS,
  MAX_DISPLAY_NAME_LENGTH,
  MAX_DOCUMENT_ID_LENGTH,
  MAX_EVIDENCE_ITEMS,
  MAX_EVIDENCE_LABEL_LENGTH,
  MAX_NOTE_LENGTH,
  MAX_REASON_LENGTH,
  MAX_STATEMENT_LENGTH,
  MIN_REASON_LENGTH,
  PENDING_CAPACITY_MESSAGE,
  PENDING_UNCHECKED_MESSAGE,
  REVIEWER_NOTE_HINT,
  SUPPLIER_COMMAND_CONSEQUENCES,
  SUPPLIER_FORBIDDEN_MESSAGE,
  SUPPLIER_NOT_FOUND_MESSAGE,
  parseRegisterForm,
  registerFormValues,
  supplierFailureText,
  type ApproveField,
  type ApproveFormValues,
  type ReasonField,
  type ReasonFormValues,
  type RegisterBody,
  type RegisterField,
  type RegisterFormValues,
  type RejectField,
  type RejectFormValues,
  type SubmitField,
  type SubmitFormValues,
  type SupplierCommand,
} from '@/lib/supplier-commands';
import {
  SUPPLIER_CAPABILITIES,
  supplierCapabilityLabel,
  type SupplierCapability,
} from '@/lib/supplier-fields';

import {
  submitApproveQualification,
  submitQualificationRequest,
  submitRegisterSupplier,
  submitReinstateSupplier,
  submitRejectQualification,
  submitSuspendSupplier,
} from './supplier-actions';
import { IDLE_SUPPLIER_FORM, type SupplierFormState } from './supplier-form-state';

/**
 * The six supplier commands use server actions (docs/16 § ۱۶٫۲). Registration
 * first reviews a draft locally. Its first submit can never create a supplier.
 *
 * None of them names its supplier or qualification in a field. A command on an
 * existing supplier carries `baseline`, a token the page signed for this
 * command, this person and this supplier (`sealSupplierBaseline`), and the
 * action reads everything but what a person types from it.
 *
 * Each carries the submission id minted for it and keeps it across an attempt
 * that came back with something to read. supplier-service takes no key on any
 * of these routes: the id only proves the form was drawn for this session, and
 * what makes a second press harmless is the service's own state rules.
 */

export interface SupplierIdentity {
  readonly csrfToken: string;
  /** Minted for this render and bound to this session. */
  readonly submissionId: string;
  /**
   * An earlier write here is unresolved (`UnresolvedSupplierNotice`): the send
   * is disabled, and the action refuses it as well.
   */
  readonly held?: boolean;
}

export interface SupplierBoundIdentity extends SupplierIdentity {
  /** The page's supplier: bound to the action, and the baseline must name the same one. */
  readonly supplierId: string;
  /** Signed for this command, this supplier and this person. */
  readonly baseline: string;
}

function Hidden({
  csrfToken,
  submissionId,
  baseline,
}: SupplierIdentity & { baseline?: string }): ReactNode {
  return (
    <>
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submissionId} />
      {baseline === undefined ? null : (
        <input type="hidden" name={BASELINE_FIELD} value={baseline} />
      )}
    </>
  );
}

/** No new send while this form or the page holds a write whose answer was lost. */
function blocked(identity: { readonly held?: boolean }, state: { kind: string }): boolean {
  return identity.held === true || state.kind === 'UNCONFIRMED';
}

/** A retry of the same form carries the same reference. */
function submissionOf(state: { kind: string; submissionId?: string }, minted: string): string {
  return state.kind === 'INVALID' && state.submissionId ? state.submissionId : minted;
}

function Banner({ state }: { state: SupplierFormState<unknown, string> }) {
  switch (state.kind) {
    case 'INVALID':
      return state.message ? <Alert tone="warning">{state.message}</Alert> : null;
    case 'REFUSED':
      return (
        <Alert tone="danger">
          {isSessionRefusal(state.reason)
            ? SESSION_REFUSAL_MESSAGES[state.reason]
            : state.reason === 'BASELINE'
              ? 'این فرم منقضی شده است یا با صفحه نمایش‌داده‌شده نمی‌خواند. صفحه را تازه کنید و دوباره تلاش کنید.'
              : 'این درخواست معتبر شناخته نشد. صفحه را تازه کنید و دوباره تلاش کنید.'}
        </Alert>
      );
    case 'FORBIDDEN':
      return (
        <Alert tone="danger">
          {SUPPLIER_FORBIDDEN_MESSAGE} کد پیگیری: {state.correlationId}
        </Alert>
      );
    case 'NOT_FOUND':
      return (
        <Alert tone="danger">
          {SUPPLIER_NOT_FOUND_MESSAGE} کد پیگیری: {state.correlationId}
        </Alert>
      );
    case 'UNCONFIRMED':
      return <UnconfirmedWriteAlert correlationId={state.correlationId} />;
    case 'FAILED':
      return (
        <Alert tone="danger">
          {supplierFailureText(state.status)} کد پیگیری: {state.correlationId}
        </Alert>
      );
    case 'BUSY':
      return <Alert tone="warning">{HELD_IN_PROGRESS_MESSAGE}</Alert>;
    case 'NOT_CHECKED':
      return <Alert tone="warning">{PENDING_UNCHECKED_MESSAGE}</Alert>;
    case 'CAPACITY':
      return <Alert tone="warning">{PENDING_CAPACITY_MESSAGE}</Alert>;
    case 'IDLE':
      return null;
  }
}

function Consequence({ command }: { command: SupplierCommand }) {
  return <p className="text-sm text-content-muted">{SUPPLIER_COMMAND_CONSEQUENCES[command]}</p>;
}

function CapabilityBoxes({
  idPrefix,
  name,
  capabilities,
  selected,
  error,
}: {
  idPrefix: string;
  name: string;
  capabilities: readonly SupplierCapability[];
  selected: readonly string[];
  error: string | undefined;
}) {
  const errorId = `${idPrefix}-error`;
  return (
    // Keyed by its selection: a form reset after an answer reads `defaultChecked` again.
    <fieldset
      key={selected.join(',')}
      className="flex flex-col gap-2"
      aria-describedby={error ? errorId : undefined}
    >
      <legend className="text-sm font-medium">دسته‌های فعالیت</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {capabilities.map((capability) => {
          const id = `${idPrefix}-${capability}`;
          return (
            <label key={capability} htmlFor={id} className="flex items-center gap-2 text-sm">
              <input
                id={id}
                type="checkbox"
                name={name}
                value={capability}
                aria-label={supplierCapabilityLabel(capability)}
                defaultChecked={selected.includes(capability)}
              />
              {supplierCapabilityLabel(capability)}
            </label>
          );
        })}
      </div>
      {error ? (
        <p id={errorId} role="alert" className="text-xs text-danger-text">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

type RegisterReply = SupplierFormState<RegisterFormValues, RegisterField>;

interface RegisterStep {
  readonly reply: RegisterReply;
  readonly submissionId: string;
  readonly values: RegisterFormValues;
  readonly errors: Partial<Record<RegisterField, string>>;
  readonly review: RegisterBody | null;
}

function registrationEditor(reply: RegisterReply, minted: string): RegisterStep {
  return {
    reply,
    submissionId: submissionOf(reply, minted),
    values: reply.kind === 'INVALID' ? reply.values : EMPTY_REGISTER_FORM,
    errors: reply.kind === 'INVALID' ? reply.fieldErrors : {},
    review: null,
  };
}

type RegisterIntent =
  { from: RegisterStep; kind: 'EDIT' } | { from: RegisterStep; kind: 'SUBMIT'; form: FormData };

export function RegisterSupplierForm(identity: SupplierIdentity): ReactNode {
  // A new session-bound proof or a hold retires the entire draft, including any refusal.
  const scope = JSON.stringify([identity.submissionId, identity.csrfToken, identity.held === true]);
  return <RegistrationSteps key={scope} {...identity} />;
}

function RegistrationSteps(identity: SupplierIdentity): ReactNode {
  function advance(
    current: RegisterStep,
    intent: RegisterIntent,
  ): RegisterStep | Promise<RegisterStep> {
    // React serializes actions. Two presses from one render must never advance two steps
    // or replay a confirmation after the first request has returned.
    if (intent.from !== current || blocked(identity, current.reply)) return current;
    if (intent.kind === 'EDIT') return { ...current, review: null };

    const { form } = intent;
    const csrf = form.getAll(CSRF_FIELD);
    if (csrf.length !== 1 || csrf[0] !== identity.csrfToken) {
      return registrationEditor({ kind: 'REFUSED', reason: 'CSRF' }, identity.submissionId);
    }
    const submissions = form.getAll(SUBMISSION_FIELD);
    if (submissions.length !== 1 || submissions[0] !== current.submissionId) {
      return registrationEditor({ kind: 'REFUSED', reason: 'SUBMISSION' }, identity.submissionId);
    }
    if (!current.review) {
      const normalized = registerFormValues(form);
      const parsed = parseRegisterForm(normalized);
      const rawName = form.get('displayName');
      return {
        reply: IDLE_SUPPLIER_FORM,
        submissionId: current.submissionId,
        values: { ...normalized, displayName: typeof rawName === 'string' ? rawName : '' },
        errors: parsed.ok ? {} : parsed.fieldErrors,
        review: parsed.ok ? parsed.body : null,
      };
    }

    // Only the reviewed body and the original proofs go to the server. It validates
    // the session, organization, permission, pending write and body again.
    const request = new FormData();
    request.set(CSRF_FIELD, identity.csrfToken);
    request.set(SUBMISSION_FIELD, current.submissionId);
    request.set('displayName', current.review.displayName);
    for (const capability of current.review.capabilities)
      request.append('capabilities', capability);
    return submitRegisterSupplier(current.reply, request).then((reply) =>
      registrationEditor(reply, identity.submissionId),
    );
  }

  const [step, dispatch, pending] = useActionState(
    advance,
    registrationEditor(IDLE_SUPPLIER_FORM, identity.submissionId),
  );
  const { reply, values, errors, review } = step;
  const disabled = pending || blocked(identity, reply);

  function submit(form: FormData): void {
    dispatch({ from: step, kind: 'SUBMIT', form });
  }

  if (review) {
    return (
      <form key="review" action={submit} aria-busy={pending} className="flex flex-col gap-4">
        <Hidden {...identity} submissionId={step.submissionId} />
        <h3 ref={focusRegistrationStep} tabIndex={-1} className="font-bold">
          بازبینی پرونده تأمین‌کننده
        </h3>
        <dl className="flex min-w-0 flex-col gap-3 rounded-md border border-border p-4">
          <div>
            <dt className="text-sm text-content-muted">نام تأمین‌کننده</dt>
            <dd className="font-bold [overflow-wrap:anywhere]">
              <IsolatedText>{review.displayName}</IsolatedText>
            </dd>
          </div>
          <div>
            <dt className="text-sm text-content-muted">دسته‌های فعالیت پیشنهادی</dt>
            <dd>
              <ul className="list-inside list-disc">
                {review.capabilities.map((capability) => (
                  <li key={capability}>{supplierCapabilityLabel(capability)}</li>
                ))}
              </ul>
            </dd>
          </div>
        </dl>
        <Consequence command="REGISTER" />
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button
            type="button"
            tone="secondary"
            disabled={disabled}
            onClick={() => startTransition(() => dispatch({ from: step, kind: 'EDIT' }))}
          >
            ویرایش اطلاعات
          </Button>
          <Button type="submit" disabled={disabled}>
            {pending ? 'کمی صبر کنید…' : 'ثبت پرونده تأمین‌کننده'}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <form key="edit" action={submit} aria-busy={pending} className="flex flex-col gap-4">
      <Hidden {...identity} submissionId={step.submissionId} />
      <Banner state={reply} />
      <Consequence command="REGISTER" />

      <Field label="نام تأمین‌کننده" required error={errors.displayName}>
        {(control) => (
          <input
            {...control}
            ref={values === EMPTY_REGISTER_FORM ? undefined : focusRegistrationStep}
            name="displayName"
            defaultValue={values.displayName}
            maxLength={MAX_DISPLAY_NAME_LENGTH}
            className={controlClassName}
          />
        )}
      </Field>

      <CapabilityBoxes
        idPrefix="register-capability"
        name="capabilities"
        capabilities={SUPPLIER_CAPABILITIES}
        selected={values.capabilities}
        error={errors.capabilities}
      />

      <div>
        <Button type="submit" disabled={disabled}>
          بازبینی اطلاعات
        </Button>
      </div>
    </form>
  );
}

function focusRegistrationStep(node: HTMLElement | null): void {
  node?.focus();
}

// ---------------------------------------------------------------------------
// Submit a qualification
// ---------------------------------------------------------------------------

/** How many evidence rows to draw: the last one holding anything, at least the initial few. */
function rowCount(values: SubmitFormValues): number {
  return Math.max(INITIAL_EVIDENCE_ROWS, values.evidence.length);
}

export function SubmitQualificationForm({
  capabilities,
  ...identity
}: SupplierBoundIdentity & {
  /** The capabilities the page found open: none awaiting a decision, none approved. */
  readonly capabilities: readonly SupplierCapability[];
}) {
  const [state, action, pending] = useActionState<
    SupplierFormState<SubmitFormValues, SubmitField>,
    FormData
  >(submitQualificationRequest.bind(null, identity.supplierId), IDLE_SUPPLIER_FORM);
  const [added, setAdded] = useState(0);

  const values = state.kind === 'INVALID' ? state.values : EMPTY_SUBMIT_FORM;
  const errors = state.kind === 'INVALID' ? state.fieldErrors : {};
  const rows = Math.min(MAX_EVIDENCE_ITEMS, rowCount(values) + added);

  return (
    <form action={action} className="flex flex-col gap-4">
      <Hidden {...identity} submissionId={submissionOf(state, identity.submissionId)} />
      <Banner state={state} />
      <Consequence command="SUBMIT_QUALIFICATION" />

      <Field label="دسته" required error={errors.capability}>
        {(control) => (
          <select
            // Keyed by its default: a select reads `defaultValue` only at mount (docs/16 § ۱۶٫۱).
            key={values.capability}
            {...control}
            name="capability"
            defaultValue={values.capability}
            className={controlClassName}
          >
            <option value="">انتخاب کنید…</option>
            {capabilities.map((capability) => (
              <option key={capability} value={capability}>
                {supplierCapabilityLabel(capability)}
              </option>
            ))}
          </select>
        )}
      </Field>

      <Field
        label="توضیح"
        error={errors.statement}
        hint="اختیاری؛ حرف خود تأمین‌کننده است، نه تصمیم."
      >
        {(control) => (
          <textarea
            {...control}
            name="statement"
            rows={3}
            defaultValue={values.statement}
            maxLength={MAX_STATEMENT_LENGTH}
            className={controlClassName}
          />
        )}
      </Field>

      <fieldset className="flex flex-col gap-3">
        <legend className="text-sm font-medium">سند پیوست (اختیاری)</legend>
        <p className="text-xs text-content-muted">
          فقط شناسه سند در سرویس اسناد را بنویسید؛ این صفحه سند را نمی‌گشاید. هیچ سندی اجباری نیست و
          بازبین تصمیم می‌گیرد چه چیزی کافی است. حداکثر {MAX_EVIDENCE_ITEMS} سند.
        </p>
        {Array.from({ length: rows }, (_, index) => {
          const row = values.evidence[index];
          return (
            <div key={`${index}-${row?.documentId ?? ''}`} className="grid gap-3 sm:grid-cols-2">
              <Field label={`شناسه سند ${index + 1}`}>
                {(control) => (
                  <input
                    {...control}
                    name={`${EVIDENCE_ID_PREFIX}${index}`}
                    defaultValue={row?.documentId ?? ''}
                    maxLength={MAX_DOCUMENT_ID_LENGTH}
                    dir="ltr"
                    className={controlClassName}
                  />
                )}
              </Field>
              <Field label={`برچسب سند ${index + 1}`}>
                {(control) => (
                  <input
                    {...control}
                    name={`${EVIDENCE_LABEL_PREFIX}${index}`}
                    defaultValue={row?.label ?? ''}
                    maxLength={MAX_EVIDENCE_LABEL_LENGTH}
                    className={controlClassName}
                  />
                )}
              </Field>
            </div>
          );
        })}
        {errors.evidence ? (
          <p role="alert" className="text-xs text-danger-text">
            {errors.evidence}
          </p>
        ) : null}
        {rows < MAX_EVIDENCE_ITEMS ? (
          <div>
            <Button type="button" tone="quiet" onClick={() => setAdded((count) => count + 1)}>
              افزودن سند
            </Button>
          </div>
        ) : null}
      </fieldset>

      <div>
        <Button type="submit" disabled={pending || blocked(identity, state)}>
          {pending ? 'در حال ارسال…' : 'ارسال درخواست صلاحیت'}
        </Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Decide a qualification
// ---------------------------------------------------------------------------

export function ApproveQualificationForm({
  capabilityLabel,
  ...identity
}: SupplierBoundIdentity & { readonly capabilityLabel: string }) {
  const [state, action, pending] = useActionState<
    SupplierFormState<ApproveFormValues, ApproveField>,
    FormData
  >(submitApproveQualification.bind(null, identity.supplierId), IDLE_SUPPLIER_FORM);

  const values = state.kind === 'INVALID' ? state.values : EMPTY_APPROVE_FORM;
  const errors = state.kind === 'INVALID' ? state.fieldErrors : {};

  return (
    <form action={action} className="flex flex-col gap-3">
      <Hidden {...identity} submissionId={submissionOf(state, identity.submissionId)} />
      <Banner state={state} />
      <Consequence command="APPROVE_QUALIFICATION" />
      <Field
        label={`یادداشت تأیید ${capabilityLabel}`}
        error={errors.note}
        hint={REVIEWER_NOTE_HINT}
      >
        {(control) => (
          <textarea
            {...control}
            name="note"
            rows={2}
            defaultValue={values.note}
            maxLength={MAX_NOTE_LENGTH}
            className={controlClassName}
          />
        )}
      </Field>
      <div>
        <Button type="submit" disabled={pending || blocked(identity, state)}>
          {pending ? 'در حال ثبت…' : `تأیید صلاحیت ${capabilityLabel}`}
        </Button>
      </div>
    </form>
  );
}

export function RejectQualificationForm({
  capabilityLabel,
  ...identity
}: SupplierBoundIdentity & { readonly capabilityLabel: string }) {
  const [state, action, pending] = useActionState<
    SupplierFormState<RejectFormValues, RejectField>,
    FormData
  >(submitRejectQualification.bind(null, identity.supplierId), IDLE_SUPPLIER_FORM);

  const values = state.kind === 'INVALID' ? state.values : EMPTY_REJECT_FORM;
  const errors = state.kind === 'INVALID' ? state.fieldErrors : {};

  return (
    <form action={action} className="flex flex-col gap-3">
      <Hidden {...identity} submissionId={submissionOf(state, identity.submissionId)} />
      <Banner state={state} />
      <Consequence command="REJECT_QUALIFICATION" />
      <Field
        label={`دلیل رد ${capabilityLabel}`}
        required
        error={errors.reason}
        hint={`دست‌کم ${MIN_REASON_LENGTH} نویسه؛ روی پرونده تأمین‌کننده نمایش داده و منتشر می‌شود.`}
      >
        {(control) => (
          <textarea
            {...control}
            name="reason"
            rows={2}
            defaultValue={values.reason}
            maxLength={MAX_REASON_LENGTH}
            className={controlClassName}
          />
        )}
      </Field>
      <Field label="یادداشت خصوصی بازبین" error={errors.note} hint={REVIEWER_NOTE_HINT}>
        {(control) => (
          <textarea
            {...control}
            name="note"
            rows={2}
            defaultValue={values.note}
            maxLength={MAX_NOTE_LENGTH}
            className={controlClassName}
          />
        )}
      </Field>
      <div>
        <Button type="submit" tone="secondary" disabled={pending || blocked(identity, state)}>
          {pending ? 'در حال ثبت…' : `رد صلاحیت ${capabilityLabel}`}
        </Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Suspend and reinstate
// ---------------------------------------------------------------------------

function ReasonForm({
  command,
  label,
  hint,
  submitLabel,
  pendingLabel,
  tone,
  actionFor,
  ...identity
}: SupplierBoundIdentity & {
  readonly command: SupplierCommand;
  readonly label: string;
  readonly hint: string;
  readonly submitLabel: string;
  readonly pendingLabel: string;
  readonly tone: 'primary' | 'secondary';
  readonly actionFor: typeof submitSuspendSupplier;
}) {
  const [state, action, pending] = useActionState<
    SupplierFormState<ReasonFormValues, ReasonField>,
    FormData
  >(actionFor.bind(null, identity.supplierId), IDLE_SUPPLIER_FORM);

  const values = state.kind === 'INVALID' ? state.values : EMPTY_REASON_FORM;
  const errors = state.kind === 'INVALID' ? state.fieldErrors : {};

  return (
    <form action={action} className="flex flex-col gap-3">
      <Hidden {...identity} submissionId={submissionOf(state, identity.submissionId)} />
      <Banner state={state} />
      <Consequence command={command} />
      <Field label={label} required error={errors.reason} hint={hint}>
        {(control) => (
          <textarea
            {...control}
            name="reason"
            rows={2}
            defaultValue={values.reason}
            maxLength={MAX_REASON_LENGTH}
            className={controlClassName}
          />
        )}
      </Field>
      <div>
        <Button type="submit" tone={tone} disabled={pending || blocked(identity, state)}>
          {pending ? pendingLabel : submitLabel}
        </Button>
      </div>
    </form>
  );
}

export function SuspendSupplierForm(identity: SupplierBoundIdentity) {
  return (
    <ReasonForm
      {...identity}
      command="SUSPEND"
      label="دلیل تعلیق"
      hint={`دست‌کم ${MIN_REASON_LENGTH} نویسه؛ در سابقه تعلیق و رویداد منتشرشده می‌ماند.`}
      submitLabel="تعلیق تأمین‌کننده"
      pendingLabel="در حال تعلیق…"
      tone="secondary"
      actionFor={submitSuspendSupplier}
    />
  );
}

export function ReinstateSupplierForm(identity: SupplierBoundIdentity) {
  return (
    <ReasonForm
      {...identity}
      command="REINSTATE"
      label="دلیل رفع تعلیق"
      hint={`دست‌کم ${MIN_REASON_LENGTH} نویسه؛ روی دوره تعلیقی که بسته می‌شود ثبت می‌ماند.`}
      submitLabel="رفع تعلیق"
      pendingLabel="در حال ثبت…"
      tone="primary"
      actionFor={submitReinstateSupplier}
    />
  );
}
