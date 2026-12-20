'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type ComponentProps, type FormEvent } from 'react';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { AggregationCancelFields, CancelResult } from '@/server/aggregation-cancel';
import { Alert, Button, Field, Identifier, Section, controlClassName } from '@/ui';
import { IssueForm } from './IssueForm';
import { submitAggregationCancel } from './cancel-actions';

type Lock = 'pending' | 'locked' | null;

export function AggregationActions({
  issue,
  cancel,
}: {
  issue: Omit<ComponentProps<typeof IssueForm>, 'onLockChange'> | null;
  cancel: AggregationCancelFields | null;
}): React.JSX.Element {
  const [issuing, setIssuing] = useState<Lock>(null);
  const [cancelling, setCancelling] = useState<Lock>(null);
  return (
    <>
      {issue && cancelling !== 'locked' && (
        <fieldset disabled={!!cancelling} hidden={!!cancelling} className="min-w-0">
          <Section
            headingId="issue-rfq"
            title="صدور استعلام محرمانه"
            description="فقط سازمان‌های دعوت‌شده می‌توانند پیشنهاد بدهند. معیارها پس از صدور ثابت می‌مانند."
          >
            <IssueForm {...issue} onLockChange={setIssuing} />
          </Section>
        </fieldset>
      )}
      {cancel && issuing !== 'locked' && (
        <fieldset disabled={!!issuing} hidden={!!issuing} className="min-w-0">
          <Section
            headingId="cancel-aggregation"
            title="لغو خرید تجمیعی"
            description="پس از لغو این خرید تجمیعی، دیگر نمی‌توان برای آن استعلام صادر کرد."
          >
            <CancelForm fields={cancel} onLockChange={setCancelling} />
          </Section>
        </fieldset>
      )}
    </>
  );
}

function CancelForm({
  fields,
  onLockChange,
}: {
  fields: AggregationCancelFields;
  onLockChange: (state: Lock) => void;
}): React.JSX.Element {
  const router = useRouter();
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const [result, setResult] = useState<CancelResult | null>(null);
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const held = useRef<FormData | null>(null);
  const retry = result?.kind === 'UNCONFIRMED' ? result : null;
  const [waited, setWaited] = useState<typeof retry>(null);
  const waiting = !!retry?.retryAfterSeconds && waited !== retry;
  useEffect(() => {
    if (!retry?.retryAfterSeconds) return;
    const timer = setTimeout(() => setWaited(retry), retry.retryAfterSeconds * 1000);
    return () => clearTimeout(timer);
  }, [retry]);

  async function send(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!ready || sending.current || waiting) return;
    const post = held.current ?? new FormData(event.currentTarget);
    sending.current = true;
    setPending(true);
    onLockChange('pending');
    let response: CancelResult;
    try {
      response = await submitAggregationCancel(retry, post);
    } catch {
      response = retry ?? { kind: 'UNCONFIRMED', correlationId: '-' };
    } finally {
      sending.current = false;
      setPending(false);
    }
    held.current = response.kind === 'UNCONFIRMED' ? post : null;
    setResult(response.kind === 'UNCONFIRMED' && !response.digest && retry ? retry : response);
    onLockChange(response.kind === 'INVALID' ? null : 'locked');
    if (response.kind === 'CONFIRMED') router.refresh();
  }

  if (result?.kind === 'CONFIRMED') return <Alert tone="success">لغو خرید تجمیعی تأیید شد.</Alert>;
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
      {retry ? (
        <Alert tone="warning">
          نتیجهٔ لغو هنوز تأیید نشده است.{' '}
          {waiting ? 'کمی صبر کنید.' : 'فقط همین درخواست را دوباره بررسی کنید.'}
          {retry.correlationId !== '-' && (
            <>
              {' '}
              شناسه پیگیری <Identifier>{retry.correlationId}</Identifier>
            </>
          )}
        </Alert>
      ) : (
        <fieldset disabled={!ready || pending}>
          <input type="hidden" name={CSRF_FIELD} value={fields.csrfToken} />
          <input type="hidden" name={BASELINE_FIELD} value={fields.baseline} />
          <Field
            label="دلیل لغو خرید تجمیعی"
            hint="۸ تا ۵۰۰ نویسه"
            required
            error={result?.kind === 'INVALID' ? result.message : undefined}
          >
            {(control) => (
              <textarea
                {...control}
                name="reason"
                className={controlClassName}
                rows={3}
                required
                minLength={8}
              />
            )}
          </Field>
        </fieldset>
      )}
      <Button tone="secondary" type="submit" disabled={!ready || pending || waiting}>
        {pending ? 'در حال بررسی…' : retry ? 'بررسی دوباره همین درخواست' : 'لغو خرید تجمیعی'}
      </Button>
    </form>
  );
}
