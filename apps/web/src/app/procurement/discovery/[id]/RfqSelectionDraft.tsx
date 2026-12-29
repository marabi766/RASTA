'use client';

import { plainText } from '@rasta/contracts';
import { useId, useRef, useState } from 'react';
import { CSRF_FIELD } from '@/lib/form-fields';
import { formatMoney } from '@/lib/format';
import { roleLabel } from '@/lib/organization-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { ApprovalRequestState, ApprovalReview } from '@/server/rfq-approval-request';
import { Alert, Button, ButtonLink, Field, Identifier, IsolatedText, controlClassName } from '@/ui';
import { Fact, formatCount } from '../../ProcurementFacts';
import {
  submitRfqApprovalReceiptLookup,
  submitRfqApprovalPreview,
  submitRfqApprovalRequest,
} from './selection-actions';

// Match procurement selection's canonical text and visible-content test (ADR-070 §6).
const MAX_JUSTIFICATION_LENGTH = 2000;
const justification = plainText()
  .overwrite((text) => text.replace(/\r\n?/g, '\n').normalize('NFC'))
  .refine((text) => Array.from(text).length <= MAX_JUSTIFICATION_LENGTH)
  .transform((text) =>
    /[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{C}\p{M}]/u.test(text) ? text : '',
  );

interface DraftProps {
  approvalHref: string | null;
  recoveryHref: string | null;
  context: string;
  quotationTag: string;
  version: number;
  required: boolean;
}

type DraftMode = 'EDITING' | 'LOCKED' | 'SELECTION_EXISTS' | 'UNAVAILABLE';

function RefreshDecision({ recoveryHref }: Pick<DraftProps, 'recoveryHref'>): React.JSX.Element {
  return recoveryHref ? (
    <ButtonLink tone="quiet" href={recoveryHref}>
      تازه‌سازی و مشاهده وضعیت ثبت‌شده
    </ButtonLink>
  ) : (
    <p>صفحه استعلام را تازه کنید و دسترسی خود را بررسی کنید.</p>
  );
}

export function RfqSelectionDraft(props: DraftProps): React.JSX.Element {
  // Remount before rendering a different tenant, ranked bid or frozen revision.
  const { context, quotationTag, version } = props;
  return <Editor key={`${context}:${quotationTag}:${version}`} {...props} />;
}

function Editor({ required, ...selection }: DraftProps): React.JSX.Element {
  const [text, setText] = useState('');
  const [review, setReview] = useState(false);
  const [mode, setMode] = useState<DraftMode>('EDITING');
  const locked = mode === 'LOCKED';
  const parsed = justification.safeParse(text);
  const error = !parsed.success
    ? 'دلیل باید حداکثر ۲٬۰۰۰ نویسه باشد و نویسه‌های کنترل جهت متن نداشته باشد.'
    : required && !parsed.data
      ? 'برای این پیشنهاد دلیل انتخاب را بنویسید.'
      : undefined;

  function edit(value: string): void {
    setText(value);
    setReview(false);
  }

  if (mode === 'SELECTION_EXISTS' || mode === 'UNAVAILABLE')
    return (
      <div dir="rtl" className="my-3 flex flex-col gap-3">
        <Alert tone="warning">
          {mode === 'SELECTION_EXISTS'
            ? 'برای این استعلام قبلاً انتخابی ثبت شده است. پیش‌نویس شما جایگزین آن نشد.'
            : 'امکان ارسال درخواست نیست. پیش از انتخاب دوباره، وضعیت ثبت‌شده استعلام را بررسی کنید.'}
        </Alert>
        <RefreshDecision recoveryHref={selection.recoveryHref} />
      </div>
    );

  return (
    <div dir="rtl" className="my-3 flex flex-col gap-3">
      <Field
        label="پیش‌نویس دلیل انتخاب"
        required={required}
        hint="پیش‌نمایش دلیل فقط در همین صفحه است. برای دیدن مراحل تأیید، دلیل را برای بررسی به سامانه می‌فرستید."
        error={review ? error : undefined}
      >
        {(props) => (
          <textarea
            {...props}
            className={controlClassName}
            rows={4}
            autoComplete="off"
            spellCheck={false}
            disabled={locked}
            value={text}
            onChange={(event) => edit(event.currentTarget.value)}
          />
        )}
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={locked} onClick={() => setReview(true)}>
          پیش‌نمایش دلیل
        </Button>
        <Button type="button" tone="quiet" disabled={locked} onClick={() => edit('')}>
          پاک کردن پیش‌نویس
        </Button>
      </div>
      <div role="status" className="whitespace-pre-wrap break-words">
        {review && !error && <bdi>{parsed.data || 'بدون دلیل انتخاب'}</bdi>}
      </div>
      {review && !error && parsed.success && (
        <ApprovalPreview {...selection} reason={parsed.data} setMode={setMode} />
      )}
    </div>
  );
}

// The detail page exposes its session CSRF field through TopBar. Copy only
// that field, never submit the surrounding form or infer a token from a URL.
function previewForm(): FormData | null {
  const rfqId = /^\/procurement\/discovery\/([^/]+)\/?$/.exec(window.location.pathname)?.[1];
  const tokens = document.querySelectorAll<HTMLInputElement>(
    `[data-workspace-topbar] form[action="/auth/logout"][method="post"] input[type="hidden"][name="${CSRF_FIELD}"]`,
  );
  const token = tokens.length === 1 && tokens[0]?.value;
  if (!rfqId || !token) return null;
  const form = new FormData();
  form.set(CSRF_FIELD, token);
  form.set('rfqId', rfqId);
  return form;
}

type ReviewedBid = Pick<
  Extract<ApprovalReview, { kind: 'PREVIEW' }>['data'],
  'quotationId' | 'revision'
>;

function BidFacts({ bid }: { bid: ReviewedBid }): React.JSX.Element {
  return (
    <>
      <Fact label="شناسه پیشنهاد">
        <Identifier>{bid.quotationId}</Identifier>
      </Fact>
      <Fact label="نسخه پیشنهاد">{formatCount(bid.revision)}</Fact>
    </>
  );
}

type UncertainSubmission = { kind: 'UNKNOWN_OUTCOME'; form: FormData; bid: ReviewedBid };

function RequestReceipt({
  approvalHref,
  children,
}: Pick<DraftProps, 'approvalHref'> & { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex flex-col items-start gap-3">
      <p role="status">{children}</p>
      {approvalHref ? (
        <ButtonLink tone="quiet" href={approvalHref}>
          پیگیری مراحل تأیید این استعلام
        </ButtonLink>
      ) : (
        <p>پیگیری مراحل تأیید این استعلام در دسترس نیست.</p>
      )}
    </div>
  );
}

function ReceiptCheck({
  form,
  bid,
  approvalHref,
}: UncertainSubmission & Pick<DraftProps, 'approvalHref'>): React.JSX.Element {
  const [status, setStatus] = useState<'IDLE' | 'CHECKING' | 'MISSING' | { approvalId: string }>(
    'IDLE',
  );
  const checking = useRef(false);

  function samePage(): boolean {
    const page = previewForm();
    return (
      !!page &&
      page.get('rfqId') === form.get('rfqId') &&
      page.get(CSRF_FIELD) === form.get(CSRF_FIELD)
    );
  }

  async function recover(): Promise<void> {
    if (checking.current || typeof status === 'object') return;
    if (!samePage()) {
      setStatus('MISSING');
      return;
    }
    checking.current = true;
    setStatus('CHECKING');
    try {
      const result = await submitRfqApprovalReceiptLookup(form);
      if (result.kind === 'SUBMITTED' && samePage()) {
        setStatus(result);
        return;
      }
    } catch {
      // A lookup failure leaves the original submission unresolved.
    } finally {
      checking.current = false;
    }
    setStatus('MISSING');
  }

  if (typeof status === 'object')
    return (
      <RequestReceipt approvalHref={approvalHref}>
        رسید ثبت درخواست <Identifier>{status.approvalId}</Identifier> دریافت شد. این رسید فقط ثبت
        درخواست را نشان می‌دهد و به معنی تأیید خرید یا صدور سفارش نیست.
      </RequestReceipt>
    );
  return (
    <div className="flex flex-col gap-3">
      <Alert tone="warning">
        نتیجه ارسال مشخص نیست. تا روشن شدن وضعیت درخواست، دوباره ارسال نکنید.
      </Alert>
      <dl aria-label="پیشنهاد بررسی‌شده برای این درخواست" className="grid gap-3 sm:grid-cols-2">
        <BidFacts bid={bid} />
      </dl>
      <Button type="button" disabled={status === 'CHECKING'} onClick={() => void recover()}>
        بررسی رسید درخواست
      </Button>
      <p role="status">
        {status === 'CHECKING' && 'در حال بررسی رسید…'}
        {status === 'MISSING' && 'رسید در دسترس نیست. نتیجه ارسال همچنان نامشخص است.'}
      </p>
    </div>
  );
}

type Submission =
  | Exclude<ApprovalRequestState, { kind: 'UNKNOWN_OUTCOME' | 'UNAVAILABLE' | 'SELECTION_EXISTS' }>
  | { kind: 'SENDING' }
  | UncertainSubmission;

// Editing the reason unmounts this panel, including any pending reply.
function ApprovalPreview({
  approvalHref,
  recoveryHref,
  context,
  quotationTag,
  version,
  reason,
  setMode,
}: Omit<DraftProps, 'required'> & {
  reason: string;
  setMode: (mode: DraftMode) => void;
}): React.JSX.Element {
  const [state, setState] = useState<ApprovalReview | { kind: 'LOADING' } | null>(null);
  const confirmationId = useId();
  const [confirmed, setConfirmed] = useState(false);
  const [request, setRequest] = useState<Submission | null>(null);
  const sending = useRef(false);
  const pending = state?.kind === 'LOADING';

  function selectionForm(): FormData | null {
    const form = previewForm();
    if (!form) return null;
    form.set('context', context);
    form.set('quotationTag', quotationTag);
    form.set('version', String(version));
    form.set('justification', reason);
    return form;
  }

  async function check(): Promise<void> {
    if (sending.current || pending) return;
    setConfirmed(false);
    setRequest(null);
    const form = selectionForm();
    if (!form) {
      setState({ kind: 'UNAVAILABLE' });
      return;
    }
    setState({ kind: 'LOADING' });
    setMode('LOCKED');
    try {
      const result = await submitRfqApprovalPreview(form);
      if (result.kind === 'SELECTION_EXISTS') {
        setMode(result.kind);
        return;
      }
      setState(result);
    } catch {
      setState({ kind: 'UNAVAILABLE' });
    }
    setMode('EDITING');
  }

  async function send(): Promise<void> {
    if (sending.current || !confirmed || state?.kind !== 'PREVIEW' || !state.confirmation) return;
    const form = selectionForm();
    setState(null);
    setConfirmed(false);
    if (!form || form.get('rfqId') !== state.data.rfqId) {
      setMode('UNAVAILABLE');
      return;
    }
    form.set('confirmed', 'yes');
    form.set('confirmation', state.confirmation);
    const { quotationId, revision } = state.data;
    const uncertain: UncertainSubmission = {
      kind: 'UNKNOWN_OUTCOME',
      form,
      bid: { quotationId, revision },
    };
    sending.current = true;
    setMode('LOCKED');
    setRequest({ kind: 'SENDING' });
    try {
      const result = await submitRfqApprovalRequest(form);
      if (result.kind === 'UNAVAILABLE' || result.kind === 'SELECTION_EXISTS') {
        setMode(result.kind);
        return;
      }
      setRequest(result.kind === 'UNKNOWN_OUTCOME' ? uncertain : result);
      if (result.kind === 'REFUSED') {
        sending.current = false;
        setMode('EDITING');
      }
    } catch {
      setRequest(uncertain);
    }
  }

  if (request?.kind === 'SENDING') return <p role="status">در حال ارسال درخواست تأیید…</p>;
  if (request?.kind === 'PENDING')
    return (
      <RequestReceipt approvalHref={approvalHref}>
        درخواست <Identifier>{request.approvalId}</Identifier> در انتظار تأیید است. سفارش خریدی صادر
        نشده است.
      </RequestReceipt>
    );
  if (request?.kind === 'UNKNOWN_OUTCOME')
    return <ReceiptCheck {...request} approvalHref={approvalHref} />;

  return (
    <div className="flex flex-col gap-3">
      {request?.kind === 'REFUSED' && (
        <Alert tone="warning">{SESSION_REFUSAL_MESSAGES[request.reason]}</Alert>
      )}
      <p className="text-sm">
        این بررسی انتخاب را ثبت نمی‌کند، درخواست تأیید نمی‌فرستد و سفارش خریدی صادر نمی‌کند.
      </p>
      <Button type="button" disabled={pending} onClick={() => void check()}>
        {pending ? 'در حال بررسی شرایط…' : 'پیش‌نمایش مراحل تأیید'}
      </Button>
      <div aria-live="polite" aria-busy={pending}>
        {state?.kind === 'REFUSED' && (
          <Alert tone="warning">{SESSION_REFUSAL_MESSAGES[state.reason]}</Alert>
        )}
        {state?.kind === 'UNAVAILABLE' && (
          <>
            <Alert tone="warning">
              پیش‌نمایش در دسترس نیست. پیش از انتخاب دوباره، وضعیت استعلام را بررسی کنید.
            </Alert>
            <RefreshDecision recoveryHref={recoveryHref} />
          </>
        )}
        {state?.kind === 'PREVIEW' && (
          <div className="flex flex-col gap-3">
            <Terms data={state.data} />
            {state.confirmation ? (
              <label htmlFor={confirmationId} className="flex items-start gap-2">
                <input
                  id={confirmationId}
                  aria-labelledby={`${confirmationId}-text`}
                  type="checkbox"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.currentTarget.checked)}
                />
                <span id={`${confirmationId}-text`}>
                  شرایط ثابت پیشنهاد، مبلغ کل، دلیل انتخاب و مراحل تأیید را بررسی کردم و ارسال
                  درخواست را تأیید می‌کنم.
                </span>
              </label>
            ) : (
              <p className="text-sm">ارسال درخواست تأیید هنوز فعال نیست.</p>
            )}
            <Button
              type="button"
              disabled={!state.confirmation || !confirmed}
              onClick={() => void send()}
            >
              ارسال درخواست تأیید خرید
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function Terms({
  data,
}: {
  data: Extract<ApprovalReview, { kind: 'PREVIEW' }>['data'];
}): React.JSX.Element {
  return (
    <section
      className="flex flex-col gap-3 rounded-lg border p-3"
      aria-label="پیش‌نمایش تأیید خرید"
    >
      <h4 className="font-semibold">شرایط ثابت پیشنهاد انتخابی</h4>
      <dl className="grid gap-3 sm:grid-cols-2">
        <Fact label="شناسه استعلام">
          <Identifier>{data.rfqId}</Identifier>
        </Fact>
        <Fact label="نسخه استعلام">{formatCount(data.rfqVersion)}</Fact>
        <BidFacts bid={data} />
        <Fact label="شناسه تأمین‌کننده">
          <Identifier>{data.supplierOrganizationId}</Identifier>
        </Fact>
        <Fact label="مقدار">{formatCount(data.quantity)}</Fact>
        <Fact label="قیمت واحد">
          <bdi>{formatMoney(data.unitPriceMinor)}</bdi>
        </Fact>
        <Fact label="مبلغ کل">
          <bdi>{formatMoney(data.amountMinor)}</bdi>
        </Fact>
      </dl>
      <h4 className="font-semibold">مراحل لازم به ترتیب تأیید</h4>
      <ol className="space-y-3">
        {data.steps.map((step) => (
          <li key={step.stepOrder} value={step.stepOrder} className="border-t pt-2 wrap-anywhere">
            <p className="font-medium">
              مرحله {formatCount(step.stepOrder)} — <IsolatedText>{step.label}</IsolatedText>
            </p>
            <p>
              {roleLabel(step.role)} در سازمان{' '}
              <Identifier>{step.authorityOrganizationId}</Identifier>
            </p>
          </li>
        ))}
      </ol>
    </section>
  );
}
