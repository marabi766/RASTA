'use client';

import { plainText } from '@rasta/contracts';
import { useState } from 'react';
import { CSRF_FIELD } from '@/lib/form-fields';
import { formatMoney } from '@/lib/format';
import { roleLabel } from '@/lib/organization-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { ApprovalPreviewState } from '@/server/rfq-approval-preview';
import { Alert, Button, Field, Identifier, IsolatedText, controlClassName } from '@/ui';
import { Fact, formatCount } from '../../ProcurementFacts';
import { submitRfqApprovalPreview } from './selection-actions';

// Match procurement selection's canonical text and visible-content test (ADR-070 §6).
const MAX_JUSTIFICATION_LENGTH = 2000;
const justification = plainText()
  .overwrite((text) => text.replace(/\r\n?/g, '\n').normalize('NFC'))
  .refine((text) => Array.from(text).length <= MAX_JUSTIFICATION_LENGTH)
  .transform((text) =>
    /[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{C}\p{M}]/u.test(text) ? text : '',
  );

interface DraftProps {
  context: string;
  quotationTag: string;
  version: number;
  required: boolean;
}

export function RfqSelectionDraft(props: DraftProps): React.JSX.Element {
  // Remount before rendering a different tenant, ranked bid or frozen revision.
  const { context, quotationTag, version } = props;
  return <Editor key={`${context}:${quotationTag}:${version}`} {...props} />;
}

function Editor({ required, ...selection }: DraftProps): React.JSX.Element {
  const [text, setText] = useState('');
  const [review, setReview] = useState(false);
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
            value={text}
            onChange={(event) => edit(event.currentTarget.value)}
          />
        )}
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={() => setReview(true)}>
          پیش‌نمایش دلیل
        </Button>
        <Button type="button" tone="quiet" onClick={() => edit('')}>
          پاک کردن پیش‌نویس
        </Button>
      </div>
      <div role="status" className="whitespace-pre-wrap break-words">
        {review && !error && <bdi>{parsed.data || 'بدون دلیل انتخاب'}</bdi>}
      </div>
      {review && !error && parsed.success && (
        <ApprovalPreview {...selection} reason={parsed.data} />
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

// Editing the reason unmounts this panel, including any pending reply.
function ApprovalPreview({
  context,
  quotationTag,
  version,
  reason,
}: Omit<DraftProps, 'required'> & { reason: string }): React.JSX.Element {
  const [state, setState] = useState<ApprovalPreviewState | { kind: 'LOADING' } | null>(null);
  const pending = state?.kind === 'LOADING';

  async function check(): Promise<void> {
    const form = previewForm();
    if (!form) {
      setState({ kind: 'UNAVAILABLE' });
      return;
    }
    form.set('context', context);
    form.set('quotationTag', quotationTag);
    form.set('version', String(version));
    form.set('justification', reason);
    setState({ kind: 'LOADING' });
    try {
      setState(await submitRfqApprovalPreview(form));
    } catch {
      setState({ kind: 'UNAVAILABLE' });
    }
  }

  return (
    <div className="flex flex-col gap-3">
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
          <Alert tone="warning">
            پیش‌نمایش در دسترس نیست. صفحه را تازه کنید و پیشنهاد را دوباره بررسی کنید.
          </Alert>
        )}
        {state?.kind === 'PREVIEW' && <Terms data={state.data} />}
      </div>
    </div>
  );
}

function Terms({
  data,
}: {
  data: Extract<ApprovalPreviewState, { kind: 'PREVIEW' }>['data'];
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
        <Fact label="شناسه پیشنهاد">
          <Identifier>{data.quotationId}</Identifier>
        </Fact>
        <Fact label="نسخه پیشنهاد">{formatCount(data.revision)}</Fact>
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
