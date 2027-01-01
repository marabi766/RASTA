'use client';

import {
  createContext,
  startTransition,
  useActionState,
  useContext,
  useEffect,
  useRef,
  useState,
  useTransition,
  type ReactNode,
} from 'react';

import { Alert, Button, Field, Identifier, IsolatedText, controlClassName } from '@/ui';
import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { isSessionRefusal, SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import {
  EMPTY_REASON_FORM,
  EMPTY_REGISTER_FORM,
  EMPTY_REJECT_FORM,
  EMPTY_SUBMIT_FORM,
  EVIDENCE_ID_PREFIX,
  EVIDENCE_LABEL_PREFIX,
  HELD_IN_PROGRESS_MESSAGE,
  INITIAL_EVIDENCE_ROWS,
  MAX_DISPLAY_NAME_LENGTH,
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
  approveFormValues,
  parseApproveForm,
  parseReinstateForm,
  parseRegisterForm,
  parseRejectForm,
  parseSubmitForm,
  parseSuspendForm,
  reasonFormValues,
  registerFormValues,
  rejectFormValues,
  submitFormValues,
  supplierFailureText,
  type ApproveBody,
  type ApproveFormValues,
  type ParsedSupplierForm,
  type ReasonField,
  type ReasonFormValues,
  type RegisterBody,
  type RegisterField,
  type RegisterFormValues,
  type RejectBody,
  type RejectField,
  type RejectFormValues,
  type SubmitBody,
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
  CredentialName,
  CredentialRefusal,
  EvidenceFields,
  useCredentialPages,
  type CredentialPicker,
} from './CredentialPicker';
import { DecisionRecoveryContext, type BeginDecision } from './DecisionRecovery';
import {
  submitApproveQualification,
  submitQualificationRequest,
  submitRegisterSupplier,
  submitReinstateSupplier,
  submitRejectQualification,
  submitSuspendSupplier,
} from './supplier-actions';
import { IDLE_SUPPLIER_FORM, type SupplierFormState } from './supplier-form-state';
import {
  QualificationReceiptLookup,
  RegistrationReceiptLookup,
  SupplierWriteWarning,
  SuspensionReceiptLookup,
} from './SupplierWriteWarning';

/**
 * The six supplier commands use server actions (docs/16 § ۱۶٫۲). Each first
 * reviews a draft locally, without a write.
 *
 * None of them names its supplier or qualification in a field. A command on an
 * existing supplier carries `baseline`, a token the page signed for this
 * command, this person and this supplier (`sealSupplierBaseline`), and the
 * action reads everything but what a person types from it.
 *
 * Each carries the submission id minted for it and keeps it across an attempt
 * that came back with something to read. supplier-service takes no key on any
 * of these routes. The id only proves the form was drawn for this session.
 * An unresolved write blocks another send until it is reconciled separately.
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

type ReviewIntent<Step> =
  { from: Step; kind: 'EDIT' } | { from: Step; kind: 'SUBMIT'; form: FormData };

function proofRefusal(
  form: FormData,
  identity: SupplierIdentity & { baseline?: string },
  submissionId: string,
): 'CSRF' | 'SUBMISSION' | 'BASELINE' | null {
  function matches(name: string, expected: string): boolean {
    const values = form.getAll(name);
    return values.length === 1 && values[0] === expected;
  }
  if (!matches(CSRF_FIELD, identity.csrfToken)) return 'CSRF';
  if (!matches(SUBMISSION_FIELD, submissionId)) return 'SUBMISSION';
  if (identity.baseline !== undefined && !matches(BASELINE_FIELD, identity.baseline))
    return 'BASELINE';
  return null;
}

export function RegisterSupplierForm(identity: SupplierIdentity): ReactNode {
  // A new session-bound proof or a hold retires the entire draft, including any refusal.
  const scope = JSON.stringify([identity.submissionId, identity.csrfToken, identity.held === true]);
  return <RegistrationSteps key={scope} {...identity} />;
}

function RegistrationSteps(identity: SupplierIdentity): ReactNode {
  function advance(
    current: RegisterStep,
    intent: ReviewIntent<RegisterStep>,
  ): RegisterStep | Promise<RegisterStep> {
    // React serializes actions. Two presses from one render must never advance two steps
    // or replay a confirmation after the first request has returned.
    if (intent.from !== current || blocked(identity, current.reply)) return current;
    if (intent.kind === 'EDIT') return { ...current, review: null };

    const { form } = intent;
    const reason = proofRefusal(form, identity, current.submissionId);
    if (reason) return registrationEditor({ kind: 'REFUSED', reason }, identity.submissionId);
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

  if (reply.kind === 'UNCONFIRMED' && reply.recoveryToken) {
    return (
      <div className="flex min-w-0 flex-col gap-4" dir="rtl">
        <h3 ref={focusStep} tabIndex={-1} className="font-bold">
          پیگیری ثبت تأمین‌کننده
        </h3>
        <Alert tone="warning">
          <SupplierWriteWarning correlationId={reply.correlationId} lookup="registration" />
        </Alert>
        <RegistrationReceiptLookup
          csrfToken={identity.csrfToken}
          recoveryToken={reply.recoveryToken}
        />
      </div>
    );
  }

  if (review) {
    return (
      <form key="review" action={submit} aria-busy={pending} className="flex flex-col gap-4">
        <Hidden {...identity} submissionId={step.submissionId} />
        <h3 ref={focusStep} tabIndex={-1} className="font-bold">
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
            ref={values === EMPTY_REGISTER_FORM ? undefined : focusStep}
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

function focusStep(node: HTMLElement | null): void {
  node?.focus();
}

// ---------------------------------------------------------------------------
// Submit a qualification
// ---------------------------------------------------------------------------

export interface QualificationCorrection {
  readonly id: string;
  readonly capability: SupplierCapability;
  readonly reason: string | null;
  readonly previousDocuments: readonly string[];
}

const CorrectionContext = createContext<{
  readonly corrections: readonly QualificationCorrection[];
  readonly start: (capability: SupplierCapability) => void;
} | null>(null);

export function CorrectQualificationButton({ id }: { id: string }): ReactNode {
  const context = useContext(CorrectionContext);
  const source = context?.corrections.find((item) => item.id === id);
  if (!context || !source) return null;
  return (
    <div className="mt-3">
      <Button type="button" tone="secondary" onClick={() => context.start(source.capability)}>
        اصلاح درخواست {supplierCapabilityLabel(source.capability)}
      </Button>
    </div>
  );
}

interface QualificationProps extends SupplierBoundIdentity {
  /** The capabilities the page found open: none awaiting a decision, none approved. */
  readonly capabilities: readonly SupplierCapability[];
  readonly corrections?: readonly QualificationCorrection[];
  readonly picker?: CredentialPicker;
  readonly children?: ReactNode;
}

type QualificationReply = SupplierFormState<SubmitFormValues, SubmitField>;
const UNAUTHORIZED_STATUS = 401;

interface QualificationStep {
  readonly reply: QualificationReply;
  readonly submissionId: string;
  readonly values: SubmitFormValues;
  readonly errors: Partial<Record<SubmitField, string>>;
  readonly review: SubmitBody | null;
  /** An empty string is a request to return to the category placeholder. */
  readonly switchTo: string | null;
}

function qualificationEditor(
  reply: QualificationReply,
  submissionId: string,
  values: SubmitFormValues = EMPTY_SUBMIT_FORM,
): QualificationStep {
  return { reply, submissionId, values, errors: {}, review: null, switchTo: null };
}

function emptyCategory(submissionId: string, capability: string): QualificationStep {
  return qualificationEditor(IDLE_SUPPLIER_FORM, submissionId, {
    ...EMPTY_SUBMIT_FORM,
    capability,
  });
}

/** The command trims text and compacts evidence. Keep the editor's exact rows for corrections. */
function qualificationDraft(form: FormData, rows: number): SubmitFormValues {
  function read(name: string): string {
    const value = form.get(name);
    return typeof value === 'string' ? value : '';
  }
  return {
    capability: read('capability'),
    statement: read('statement'),
    evidence: Array.from({ length: rows }, (_, index) => ({
      documentId: read(`${EVIDENCE_ID_PREFIX}${index}`),
      label: read(`${EVIDENCE_LABEL_PREFIX}${index}`),
    })),
  };
}

interface DraftTransfer {
  readonly audience: string;
  readonly draft: SubmitFormValues;
  readonly interruptedCursor?: string;
}

export function SubmitQualificationForm(props: QualificationProps): ReactNode {
  const picker =
    !props.held && props.picker?.supplierId === props.supplierId ? props.picker : undefined;
  const [reading, startRead] = useTransition();
  const [transfer, setTransfer] = useState<DraftTransfer | null>(null);
  const audience = JSON.stringify([
    props.supplierId,
    props.csrfToken,
    props.held === true,
    props.capabilities,
    props.corrections,
    picker?.context,
  ]);
  // The server mints fresh proofs. Transfer the unreviewed draft and interrupted
  // position only on an explicit read for the same authority and unchanged offer.
  const result = picker?.result;
  const scope = JSON.stringify([
    audience,
    props.baseline,
    props.submissionId,
    picker?.capability,
    result?.kind,
    result?.kind === 'OK' ? result.data.nextCursor : undefined,
  ]);
  const restored =
    transfer?.audience === audience &&
    transfer.draft.capability === (picker?.capability ?? '') &&
    (result?.kind === 'OK' || result?.kind === 'UNAVAILABLE')
      ? transfer
      : undefined;
  const initialDraft =
    restored?.draft ??
    (picker?.capability ? { ...EMPTY_SUBMIT_FORM, capability: picker.capability } : undefined);
  useEffect(() => {
    if (!reading && transfer) setTransfer(null);
  }, [reading, transfer]);

  return (
    <QualificationSteps
      key={scope}
      {...props}
      picker={picker}
      initialDraft={initialDraft}
      interruptedCursor={restored?.interruptedCursor}
      focusResult={!reading && transfer?.audience === audience}
      reading={reading}
      onRead={(draft, navigate, interruptedCursor) => {
        setTransfer({ audience, draft, interruptedCursor });
        startRead(navigate);
      }}
    />
  );
}

function QualificationSteps({
  capabilities,
  corrections = [],
  children,
  picker,
  initialDraft,
  interruptedCursor,
  focusResult,
  reading: refreshing,
  onRead,
  ...identity
}: QualificationProps & {
  initialDraft?: SubmitFormValues;
  interruptedCursor?: string;
  focusResult: boolean;
  reading: boolean;
  onRead: (draft: SubmitFormValues, navigate: () => void, interruptedCursor?: string) => void;
}): ReactNode {
  const [rows, setRows] = useState(
    Math.max(INITIAL_EVIDENCE_ROWS, initialDraft?.evidence.length ?? 0),
  );
  const [retired, setRetired] = useState(false);
  const editorRef = useRef<HTMLFormElement>(null);

  function correctionFor(capability: string): QualificationCorrection | undefined {
    return corrections.find((item) => item.capability === capability);
  }

  function retire(reply: QualificationReply): QualificationStep {
    setRetired(true);
    return qualificationEditor(reply, identity.submissionId);
  }

  function advance(
    current: QualificationStep,
    intent:
      | ReviewIntent<QualificationStep>
      | { kind: 'SELECT'; from: QualificationStep; capability: string; draft: SubmitFormValues }
      | { kind: 'CANCEL_SWITCH'; from: QualificationStep }
      | { kind: 'DISCARD'; from: QualificationStep },
  ): QualificationStep | Promise<QualificationStep> {
    // A queued second press cannot confirm a new review or repeat a completed attempt.
    if (reading || pages.refusal || intent.from !== current || blocked(identity, current.reply))
      return current;
    if (intent.kind === 'CANCEL_SWITCH' || intent.kind === 'DISCARD') {
      if (current.switchTo === null) return current;
      return intent.kind === 'CANCEL_SWITCH'
        ? { ...current, switchTo: null }
        : emptyCategory(current.submissionId, current.switchTo);
    }
    if (current.switchTo !== null) return current;
    if (intent.kind === 'EDIT') return { ...current, reply: IDLE_SUPPLIER_FORM, review: null };
    if (intent.kind === 'SELECT') {
      const { capability, draft } = intent;
      const original = current.values.capability;
      if (
        current.review ||
        capability === original ||
        (capability && !capabilities.some((c) => c === capability))
      ) {
        return current;
      }
      if (!correctionFor(original) && !correctionFor(capability)) {
        return { ...current, values: { ...current.values, capability } };
      }
      if (draft.statement || draft.evidence.some(({ documentId, label }) => documentId || label)) {
        // The select already shows the destination. The live text and rows still belong to the source.
        return { ...current, values: { ...draft, capability: original }, switchTo: capability };
      }
      return emptyCategory(current.submissionId, capability);
    }

    const { form } = intent;
    const reason = proofRefusal(form, identity, current.submissionId);
    if (reason) return retire({ kind: 'REFUSED', reason });
    if (!current.review) {
      const draft = qualificationDraft(form, rows);
      const source = correctionFor(current.values.capability);
      if (correctionFor(draft.capability) !== source) {
        return retire({ kind: 'REFUSED', reason: 'BASELINE' });
      }
      const parsed = parseSubmitForm(submitFormValues(form));
      const editor = qualificationEditor(IDLE_SUPPLIER_FORM, current.submissionId, draft);
      if (!parsed.ok) return { ...editor, errors: parsed.fieldErrors };
      const { capability, evidence } = parsed.body;
      if (!capabilities.includes(capability)) {
        return retire({ kind: 'REFUSED', reason: 'BASELINE' });
      }
      if (
        source &&
        (evidence.length === 0 ||
          evidence.some((item) => source.previousDocuments.includes(item.documentId)))
      ) {
        return {
          ...editor,
          errors: {
            evidence:
              'برای اصلاح درخواست، شناسه سند تازه وارد کنید. سندهای درخواست‌های ردشده این دسته را دوباره نفرستید.',
          },
        };
      }
      return { ...editor, review: parsed.body };
    }

    // Rebuild only what was reviewed. The server still checks the bound supplier and all proofs.
    const request = new FormData();
    request.set(CSRF_FIELD, identity.csrfToken);
    request.set(SUBMISSION_FIELD, current.submissionId);
    request.set(BASELINE_FIELD, identity.baseline);
    request.set('capability', current.review.capability);
    if (current.review.statement !== undefined) request.set('statement', current.review.statement);
    current.review.evidence.forEach(({ documentId, label }, index) => {
      request.set(`${EVIDENCE_ID_PREFIX}${index}`, documentId);
      if (label !== undefined) request.set(`${EVIDENCE_LABEL_PREFIX}${index}`, label);
    });
    return submitQualificationRequest(identity.supplierId, current.reply, request).then((reply) => {
      switch (reply.kind) {
        case 'INVALID':
          return {
            ...current,
            reply,
            submissionId: submissionOf(reply, current.submissionId),
            errors: reply.fieldErrors,
            review: null,
          };
        case 'BUSY':
        case 'NOT_CHECKED':
        case 'CAPACITY':
          return { ...current, reply };
        case 'FAILED':
          return reply.status === UNAUTHORIZED_STATUS ? retire(reply) : { ...current, reply };
        case 'UNCONFIRMED':
          // Receipt recovery needs no private draft, evidence picker or submission controls.
          if (reply.recoveryToken) return retire(reply);
          // Retain the unresolved command's reference. Only reconciliation can lift the hold.
          return { ...current, reply, submissionId: reply.submissionId ?? current.submissionId };
        default:
          return retire(reply);
      }
    });
  }

  const [step, dispatch, pending] = useActionState(
    advance,
    qualificationEditor(IDLE_SUPPLIER_FORM, identity.submissionId, initialDraft),
  );
  const { reply, values, errors, review, switchTo } = step;
  const correction = correctionFor(values.capability);
  const pages = useCredentialPages(
    retired ? undefined : picker,
    identity,
    values.capability,
    correction ? { interruptedCursor } : undefined,
  );
  const reading = refreshing || pages.reading;
  const disabled = reading || pending || blocked(identity, reply);
  const available = pages.picker;
  const documents = !reading && available?.result?.kind === 'OK' ? available.result.data.items : [];
  const correctionNotice = correction ? (
    <div className="flex flex-col gap-2 rounded-md border border-border p-4 text-sm">
      <p className="font-bold">اصلاح درخواست {supplierCapabilityLabel(correction.capability)}</p>
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
        دلیل رد پیشین:{' '}
        <IsolatedText>{correction.reason ?? 'دلیلی روی این پرونده ثبت نشده است.'}</IsolatedText>
      </p>
      <p>درخواست تازه برای بررسی فرستاده می‌شود و سابقه رد قبلی باقی می‌ماند.</p>
    </div>
  ) : null;

  function request(navigate: () => void): void {
    if (disabled || review || switchTo !== null || !editorRef.current) return;
    const draft = qualificationDraft(new FormData(editorRef.current), rows);
    if (draft.capability !== values.capability) return;
    onRead(draft, navigate, pages.interruptedCursor);
  }

  function selectCategory(capability: string): void {
    if (disabled || !editorRef.current) return;
    const draft = qualificationDraft(new FormData(editorRef.current), rows);
    startTransition(() => dispatch({ from: step, kind: 'SELECT', capability, draft }));
  }

  function withHistory(form: ReactNode): ReactNode {
    if (!children) return form;
    return (
      <>
        <CorrectionContext.Provider
          value={
            disabled || review || switchTo !== null
              ? null
              : {
                  corrections: corrections.filter((item) => item !== correction),
                  start: selectCategory,
                }
          }
        >
          {children}
        </CorrectionContext.Provider>
        <div className="mt-6 border-t border-border pt-4">
          <h3 className="mb-3 text-base font-semibold text-content">ارسال درخواست صلاحیت</h3>
          {form}
        </div>
      </>
    );
  }

  function submit(form: FormData): void {
    dispatch({ from: step, kind: 'SUBMIT', form });
  }

  if (pages.refusal) return <CredentialRefusal reason={pages.refusal} />;

  if (reply.kind === 'UNCONFIRMED' && reply.recoveryToken) {
    return withHistory(
      <div className="flex min-w-0 flex-col gap-4">
        <h3 ref={focusStep} tabIndex={-1} className="font-bold">
          پیگیری درخواست صلاحیت
        </h3>
        <Alert tone="warning">
          <SupplierWriteWarning correlationId={reply.correlationId} lookup="qualification" />
        </Alert>
        <QualificationReceiptLookup
          supplierId={identity.supplierId}
          csrfToken={identity.csrfToken}
          recoveryToken={reply.recoveryToken}
        />
      </div>,
    );
  }

  if (switchTo !== null) {
    return withHistory(
      <div className="flex flex-col gap-4">
        <h3 ref={focusStep} tabIndex={-1} className="font-bold">
          تغییر دسته درخواست صلاحیت
        </h3>
        <Alert tone="warning">
          {switchTo
            ? `با انتخاب دسته «${supplierCapabilityLabel(switchTo)}»`
            : 'با برداشتن انتخاب دسته'}{' '}
          توضیح، شناسه‌ها و برچسب‌های اسناد پیش‌نویس فعلی پاک می‌شوند.
        </Alert>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button
            type="button"
            disabled={disabled}
            onClick={() => startTransition(() => dispatch({ from: step, kind: 'CANCEL_SWITCH' }))}
          >
            انصراف از تغییر دسته
          </Button>
          <Button
            type="button"
            tone="secondary"
            disabled={disabled}
            onClick={() => startTransition(() => dispatch({ from: step, kind: 'DISCARD' }))}
          >
            حذف پیش‌نویس و تغییر دسته
          </Button>
        </div>
      </div>,
    );
  }

  if (review) {
    return withHistory(
      <form key="review" action={submit} aria-busy={pending} className="flex flex-col gap-4">
        <Hidden {...identity} submissionId={step.submissionId} />
        <h3 ref={focusStep} tabIndex={-1} className="font-bold">
          بازبینی درخواست صلاحیت
        </h3>
        <Banner state={reply} />
        {correctionNotice}
        <dl className="flex min-w-0 flex-col gap-3 rounded-md border border-border p-4">
          <div>
            <dt className="text-sm text-content-muted">دسته</dt>
            <dd className="font-bold">{supplierCapabilityLabel(review.capability)}</dd>
          </div>
          <div>
            <dt className="text-sm text-content-muted">توضیح</dt>
            <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
              <IsolatedText>{review.statement ?? 'توضیحی وارد نشده است.'}</IsolatedText>
            </dd>
          </div>
          <div>
            <dt className="text-sm text-content-muted">شناسه و برچسب اسناد پیوست</dt>
            <dd className="[overflow-wrap:anywhere]">
              {review.evidence.length === 0 ? (
                'سندی پیوست نشده است.'
              ) : (
                <ul className="flex flex-col gap-2">
                  {review.evidence.map(({ documentId, label }) => (
                    <li key={documentId} className="flex flex-wrap gap-2 whitespace-pre-wrap">
                      <CredentialName
                        option={documents.find((item) => item.documentId === documentId)}
                      />
                      <Identifier>{documentId}</Identifier>
                      {label ? <IsolatedText>{label}</IsolatedText> : null}
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </div>
        </dl>
        <Consequence command="SUBMIT_QUALIFICATION" />
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button
            type="button"
            tone="secondary"
            disabled={disabled}
            onClick={() => startTransition(() => dispatch({ from: step, kind: 'EDIT' }))}
          >
            ویرایش درخواست
          </Button>
          <Button type="submit" disabled={disabled}>
            {pending ? 'در حال ارسال…' : 'ارسال درخواست صلاحیت'}
          </Button>
        </div>
      </form>,
    );
  }

  return withHistory(
    <form
      key={`edit-${correction?.id ?? ''}-${retired}`}
      ref={editorRef}
      action={submit}
      aria-busy={pending || reading}
      className="flex flex-col gap-4"
    >
      <Hidden {...identity} submissionId={step.submissionId} />
      <Banner state={reply} />
      {correctionNotice}
      <Consequence command="SUBMIT_QUALIFICATION" />

      <Field label="دسته" required error={errors.capability}>
        {(control) => (
          <select
            // Keyed by its default: a select reads `defaultValue` only at mount (docs/16 § ۱۶٫۱).
            key={values.capability}
            {...control}
            ref={values === EMPTY_SUBMIT_FORM ? undefined : focusStep}
            name="capability"
            disabled={disabled}
            defaultValue={values.capability}
            onChange={(event) => {
              if (picker || corrections.length > 0) selectCategory(event.currentTarget.value);
            }}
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
            readOnly={reading}
            rows={3}
            defaultValue={values.statement}
            maxLength={MAX_STATEMENT_LENGTH}
            className={controlClassName}
          />
        )}
      </Field>

      <EvidenceFields
        picker={available}
        initial={values.evidence}
        rows={rows}
        addRow={() => setRows(rows + 1)}
        previous={correction?.previousDocuments}
        error={errors.evidence}
        disabled={disabled}
        reading={reading}
        resume={pages.resume}
        focusResult={focusResult || pages.reading ? focusStep : undefined}
        request={request}
      />

      <div>
        <Button type="submit" disabled={disabled}>
          بازبینی درخواست صلاحیت
        </Button>
      </div>
    </form>,
  );
}

// ---------------------------------------------------------------------------
// Decide a qualification
// ---------------------------------------------------------------------------

type DecisionCommand = 'APPROVE_QUALIFICATION' | 'REJECT_QUALIFICATION';
type DecisionValues = ApproveFormValues | RejectFormValues;
type DecisionReply = SupplierFormState<DecisionValues, RejectField>;

interface DecisionStep {
  readonly command: DecisionCommand | null;
  readonly submissionId: string | null;
  readonly reply: DecisionReply;
  readonly values: DecisionValues;
  readonly review: ApproveBody | RejectBody | null;
}

type DecisionIntent = (ReviewIntent<DecisionStep> | { from: DecisionStep; kind: 'CANCEL' }) & {
  command: DecisionCommand;
  identity: SupplierBoundIdentity;
};

function decisionEditor(
  command: DecisionCommand | null,
  reply: DecisionReply = IDLE_SUPPLIER_FORM,
): DecisionStep {
  return {
    command,
    submissionId: reply.kind === 'INVALID' ? reply.submissionId : null,
    reply,
    values: reply.kind === 'INVALID' ? reply.values : EMPTY_REJECT_FORM,
    review: null,
  };
}

function decisionClosed(reply: DecisionReply): boolean {
  return (
    reply.kind === 'UNCONFIRMED' ||
    reply.kind === 'REFUSED' ||
    reply.kind === 'FORBIDDEN' ||
    reply.kind === 'NOT_FOUND' ||
    (reply.kind === 'FAILED' && reply.status === UNAUTHORIZED_STATUS)
  );
}

function decisionLocked(
  step: DecisionStep,
  command: DecisionCommand,
  identity: SupplierBoundIdentity,
): boolean {
  return (
    identity.held === true ||
    decisionClosed(step.reply) ||
    (step.review !== null && step.command !== command)
  );
}

function readDecision(
  command: DecisionCommand,
  form: FormData,
): {
  values: DecisionValues;
  parsed: ParsedSupplierForm<ApproveBody | RejectBody, RejectField>;
} {
  if (command === 'REJECT_QUALIFICATION') {
    const values = rejectFormValues(form);
    return { values, parsed: parseRejectForm(values) };
  }
  const values = approveFormValues(form);
  return { values, parsed: parseApproveForm(values) };
}

function advanceDecision(
  current: DecisionStep,
  intent: DecisionIntent,
  begin: BeginDecision | undefined,
): DecisionStep | Promise<DecisionStep> {
  const { command, identity } = intent;
  // Both disclosures share one queue. A second press from the same render can
  // neither confirm a draft nor send the opposite decision after a failed write.
  if (intent.from !== current || decisionLocked(current, command, identity)) return current;
  if (intent.kind === 'CANCEL') return decisionEditor(command);
  if (intent.kind === 'EDIT') return { ...current, review: null };

  const submissionId =
    current.command === command
      ? (current.submissionId ?? identity.submissionId)
      : identity.submissionId;
  const reason = proofRefusal(intent.form, identity, submissionId);
  if (reason) return decisionEditor(command, { kind: 'REFUSED', reason });

  if (!current.review) {
    const { values, parsed } = readDecision(command, intent.form);
    if (!parsed.ok) {
      return decisionEditor(command, {
        kind: 'INVALID',
        submissionId,
        values,
        fieldErrors: parsed.fieldErrors,
        message: null,
      });
    }
    return { command, submissionId, reply: IDLE_SUPPLIER_FORM, values, review: parsed.body };
  }

  // Rebuild the request from the reviewed data. Never take a reason, note or
  // qualification id from a field added to the confirmation form.
  const request = new FormData();
  request.set(CSRF_FIELD, identity.csrfToken);
  request.set(SUBMISSION_FIELD, submissionId);
  request.set(BASELINE_FIELD, identity.baseline);
  if ('reason' in current.review) request.set('reason', current.review.reason);
  if (current.review.note !== undefined) request.set('note', current.review.note);
  const send =
    command === 'REJECT_QUALIFICATION' ? submitRejectQualification : submitApproveQualification;
  const finish = begin?.();
  if (finish === null) return current;
  return send(identity.supplierId, IDLE_SUPPLIER_FORM, request).then((result) => {
    finish?.(result.kind === 'UNCONFIRMED');
    const editor = decisionEditor(command, result);
    if (result.kind === 'INVALID' || decisionLocked(editor, command, identity)) return editor;
    // A known unwritten failure requires a new review, even if the draft is unchanged.
    return { ...editor, submissionId, values: current.values };
  });
}

const DecisionContext = createContext<
  readonly [DecisionStep, (intent: DecisionIntent) => void, boolean] | null
>(null);

export function QualificationDecisionGroup({ children }: { children: ReactNode }): ReactNode {
  const recovery = useContext(DecisionRecoveryContext);
  const state = useActionState(
    (current: DecisionStep, intent: DecisionIntent) =>
      advanceDecision(current, intent, recovery?.begin),
    decisionEditor(null),
  );
  const { reply } = state[0];
  return (
    <DecisionContext.Provider value={state}>
      <div className="flex flex-col gap-4">
        {decisionClosed(reply) ? <Banner state={reply} /> : null}
        {children}
      </div>
    </DecisionContext.Provider>
  );
}

export function QualificationDecisionForm({
  command,
  capabilityLabel,
  ...identity
}: SupplierBoundIdentity & {
  readonly command: DecisionCommand;
  readonly capabilityLabel: string;
}): ReactNode {
  const context = useContext(DecisionContext);
  const recovery = useContext(DecisionRecoveryContext);
  if (!context) return null;
  const [step, dispatch, pending] = context;
  const own = step.command === command ? step : decisionEditor(null);
  const { reply, values, review } = own;
  const errors = reply.kind === 'INVALID' ? reply.fieldErrors : {};
  const disabled = pending || recovery?.busy || decisionLocked(step, command, identity);
  const closed = decisionClosed(step.reply);
  const rejecting = command === 'REJECT_QUALIFICATION';
  const decision = rejecting ? 'رد صلاحیت' : 'تأیید صلاحیت';
  const submissionId = own.submissionId ?? identity.submissionId;

  function submit(form: FormData): void {
    if (disabled) return;
    dispatch({ from: step, kind: 'SUBMIT', form, command, identity });
  }

  function leaveReview(kind: 'EDIT' | 'CANCEL'): void {
    startTransition(() => dispatch({ from: step, kind, command, identity }));
  }

  if (review) {
    return (
      <form key="review" action={submit} aria-busy={pending} className="flex flex-col gap-4">
        <Hidden {...identity} submissionId={submissionId} />
        <h3 ref={focusStep} tabIndex={-1} className="font-bold">
          بازبینی {decision}
        </h3>
        <dl className="flex min-w-0 flex-col gap-3 rounded-md border border-border p-4">
          <div>
            <dt className="text-sm text-content-muted">دسته فعالیت</dt>
            <dd className="font-bold">{capabilityLabel}</dd>
          </div>
          {'reason' in review ? (
            <div>
              <dt className="text-sm text-content-muted">دلیل رد برای انتشار در پرونده</dt>
              <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                <IsolatedText>{review.reason}</IsolatedText>
              </dd>
            </div>
          ) : null}
          <div>
            <dt className="text-sm text-content-muted">یادداشت خصوصی بازبین</dt>
            <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
              <IsolatedText>{review.note ?? 'بدون یادداشت'}</IsolatedText>
            </dd>
          </div>
        </dl>
        <Consequence command={command} />
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <Button
            type="button"
            tone="secondary"
            disabled={disabled}
            onClick={() => leaveReview('EDIT')}
          >
            ویرایش تصمیم
          </Button>
          <Button
            type="button"
            tone="secondary"
            disabled={disabled}
            onClick={() => leaveReview('CANCEL')}
          >
            لغو تصمیم
          </Button>
          <Button type="submit" tone={rejecting ? 'secondary' : 'primary'} disabled={disabled}>
            {pending ? 'در حال ثبت…' : `${decision} ${capabilityLabel}`}
          </Button>
        </div>
      </form>
    );
  }

  // Retire both uncontrolled drafts when a refusal or unknown outcome closes the pair.
  return (
    <form
      key={closed ? 'closed' : 'editor'}
      action={submit}
      aria-busy={pending}
      className="flex flex-col gap-3"
    >
      <Hidden {...identity} submissionId={submissionId} />
      {!closed ? <Banner state={reply} /> : null}
      {step.review ? <p role="status">برای تغییر تصمیم، ابتدا بازبینی قبلی را لغو کنید.</p> : null}
      <Consequence command={command} />
      {rejecting ? (
        <Field
          label={`دلیل رد ${capabilityLabel}`}
          required
          error={errors.reason}
          hint={`دست‌کم ${MIN_REASON_LENGTH} نویسه؛ روی پرونده تأمین‌کننده نمایش داده و منتشر می‌شود.`}
        >
          {(control) => (
            <textarea
              {...control}
              ref={step.command === command ? focusStep : undefined}
              name="reason"
              rows={2}
              disabled={disabled}
              defaultValue={'reason' in values ? values.reason : ''}
              maxLength={MAX_REASON_LENGTH}
              className={controlClassName}
            />
          )}
        </Field>
      ) : null}
      <Field
        label={rejecting ? 'یادداشت خصوصی بازبین' : `یادداشت تأیید ${capabilityLabel}`}
        error={errors.note}
        hint={REVIEWER_NOTE_HINT}
      >
        {(control) => (
          <textarea
            {...control}
            ref={!rejecting && step.command === command ? focusStep : undefined}
            name="note"
            rows={2}
            disabled={disabled}
            defaultValue={values.note}
            maxLength={MAX_NOTE_LENGTH}
            className={controlClassName}
          />
        )}
      </Field>
      <div>
        <Button type="submit" tone={rejecting ? 'secondary' : 'primary'} disabled={disabled}>
          بازبینی {decision}
        </Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Suspend and reinstate
// ---------------------------------------------------------------------------

interface ReasonIdentity extends SupplierBoundIdentity {
  /** Display only. The signed baseline binds the command to the supplier and episode. */
  readonly supplierName: string;
}

type ReasonReply = SupplierFormState<ReasonFormValues, ReasonField>;

interface ReasonStep {
  readonly phase: 'INITIAL' | 'EDIT' | 'REVIEW';
  readonly reply: ReasonReply;
  readonly submissionId: string;
  readonly values: ReasonFormValues;
}

type ReasonIntent = ReviewIntent<ReasonStep> | { from: ReasonStep; kind: 'CANCEL' };

function reasonFormScope(identity: ReasonIdentity): string {
  return JSON.stringify([
    identity.supplierId,
    identity.supplierName,
    identity.baseline,
    identity.submissionId,
    identity.csrfToken,
    identity.held === true,
  ]);
}

function ReasonForm({
  supplierName,
  command,
  label,
  hint,
  submitLabel,
  pendingLabel,
  tone,
  actionFor,
  ...identity
}: ReasonIdentity & {
  readonly command: 'SUSPEND' | 'REINSTATE';
  readonly label: string;
  readonly hint: string;
  readonly submitLabel: string;
  readonly pendingLabel: string;
  readonly tone: 'primary' | 'secondary';
  readonly actionFor: typeof submitSuspendSupplier;
}): ReactNode {
  function locked(reply: ReasonReply): boolean {
    if (identity.held) return true;
    // A hold, a stale proof or a lost reply requires reading the record again.
    return !(
      reply.kind === 'IDLE' ||
      reply.kind === 'INVALID' ||
      (reply.kind === 'FAILED' && reply.status !== UNAUTHORIZED_STATUS)
    );
  }

  function advance(current: ReasonStep, intent: ReasonIntent): ReasonStep | Promise<ReasonStep> {
    // A second press queued by the same render cannot confirm or retry a command.
    if (intent.from !== current || locked(current.reply)) return current;
    if (intent.kind === 'CANCEL') return { ...current, phase: 'EDIT', values: EMPTY_REASON_FORM };
    if (intent.kind === 'EDIT') return { ...current, phase: 'EDIT' };

    const { submissionId } = current;
    const reason = proofRefusal(intent.form, identity, submissionId);
    if (reason) {
      return {
        phase: 'EDIT',
        submissionId,
        reply: { kind: 'REFUSED', reason },
        values: EMPTY_REASON_FORM,
      };
    }

    if (current.phase !== 'REVIEW') {
      const values = reasonFormValues(intent.form);
      const parse = command === 'SUSPEND' ? parseSuspendForm : parseReinstateForm;
      const parsed = parse(values);
      if (!parsed.ok) {
        return {
          phase: 'EDIT',
          submissionId,
          values,
          reply: {
            kind: 'INVALID',
            submissionId,
            values,
            fieldErrors: parsed.fieldErrors,
            message: null,
          },
        };
      }
      return { phase: 'REVIEW', submissionId, values: parsed.body, reply: IDLE_SUPPLIER_FORM };
    }

    // Only the reviewed text and the original proofs cross the action boundary.
    const request = new FormData();
    request.set(CSRF_FIELD, identity.csrfToken);
    request.set(SUBMISSION_FIELD, submissionId);
    request.set(BASELINE_FIELD, identity.baseline);
    request.set('reason', current.values.reason);
    return actionFor(identity.supplierId, IDLE_SUPPLIER_FORM, request).then((reply) => ({
      phase: 'EDIT' as const,
      reply,
      submissionId: submissionOf(reply, submissionId),
      values:
        reply.kind === 'INVALID'
          ? reply.values
          : locked(reply)
            ? EMPTY_REASON_FORM
            : current.values,
    }));
  }

  const [step, dispatch, pending] = useActionState<ReasonStep, ReasonIntent>(advance, {
    phase: 'INITIAL',
    reply: IDLE_SUPPLIER_FORM,
    submissionId: identity.submissionId,
    values: EMPTY_REASON_FORM,
  });
  const { reply: state, submissionId, values } = step;
  const disabled = pending || locked(state);

  function submit(form: FormData): void {
    if (!disabled) dispatch({ from: step, kind: 'SUBMIT', form });
  }

  function leaveReview(kind: 'EDIT' | 'CANCEL'): void {
    startTransition(() => dispatch({ from: step, kind }));
  }

  if (state.kind === 'UNCONFIRMED' && state.recoveryToken) {
    return (
      <div className="flex min-w-0 flex-col gap-4" dir="rtl">
        <h3 ref={focusStep} tabIndex={-1} className="font-bold">
          {command === 'SUSPEND' ? 'پیگیری تعلیق تأمین‌کننده' : 'پیگیری رفع تعلیق تأمین‌کننده'}
        </h3>
        <Alert tone="warning">
          <SupplierWriteWarning correlationId={state.correlationId} lookup="suspension" />
        </Alert>
        <SuspensionReceiptLookup
          supplierId={identity.supplierId}
          command={command}
          csrfToken={identity.csrfToken}
          recoveryToken={state.recoveryToken}
        />
      </div>
    );
  }

  if (step.phase === 'REVIEW') {
    return (
      <form
        key="review"
        action={submit}
        dir="rtl"
        aria-busy={pending}
        className="flex min-w-0 flex-col gap-4"
      >
        <Hidden {...identity} submissionId={submissionId} />
        <h3 ref={focusStep} tabIndex={-1} className="font-bold">
          بازبینی {submitLabel}
        </h3>
        <dl className="flex min-w-0 flex-col gap-3 rounded-md border border-border p-4">
          <div>
            <dt className="text-sm text-content-muted">تأمین‌کننده</dt>
            <dd className="flex flex-col [overflow-wrap:anywhere]">
              <IsolatedText>{supplierName}</IsolatedText>
              <Identifier>{identity.supplierId}</Identifier>
            </dd>
          </div>
          <div>
            <dt className="text-sm text-content-muted">{label}</dt>
            <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
              <IsolatedText>{values.reason}</IsolatedText>
            </dd>
          </div>
        </dl>
        <Consequence command={command} />
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <Button
            type="button"
            tone="secondary"
            disabled={disabled}
            onClick={() => leaveReview('EDIT')}
          >
            ویرایش دلیل
          </Button>
          <Button
            type="button"
            tone="secondary"
            disabled={disabled}
            onClick={() => leaveReview('CANCEL')}
          >
            لغو
          </Button>
          <Button type="submit" tone={tone} disabled={disabled}>
            {pending ? pendingLabel : submitLabel}
          </Button>
        </div>
      </form>
    );
  }

  const errors = state.kind === 'INVALID' ? state.fieldErrors : {};

  return (
    <form
      key={locked(state) ? 'closed' : 'editor'}
      action={submit}
      dir="rtl"
      aria-busy={pending}
      className="flex flex-col gap-3"
    >
      <Hidden {...identity} submissionId={submissionId} />
      <Banner state={state} />
      <Consequence command={command} />
      <Field label={label} required error={errors.reason} hint={hint}>
        {(control) => (
          <textarea
            {...control}
            ref={step.phase === 'EDIT' ? focusStep : undefined}
            name="reason"
            rows={2}
            disabled={disabled}
            defaultValue={values.reason}
            maxLength={MAX_REASON_LENGTH}
            className={controlClassName}
          />
        )}
      </Field>
      <div>
        <Button type="submit" tone={tone} disabled={disabled}>
          بازبینی {submitLabel}
        </Button>
      </div>
    </form>
  );
}

export function SuspendSupplierForm(identity: ReasonIdentity): ReactNode {
  return (
    <ReasonForm
      key={reasonFormScope(identity)}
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

export function ReinstateSupplierForm(identity: ReasonIdentity): ReactNode {
  return (
    <ReasonForm
      key={reasonFormScope(identity)}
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
