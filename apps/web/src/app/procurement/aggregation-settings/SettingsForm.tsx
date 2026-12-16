'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { MAX_WINDOW_HOURS, SHORTFALL_OPTIONS } from '@/lib/aggregation-settings';
import { MAX_QUANTITY } from '@/lib/demand-commands';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { toPersianDigits } from '@/lib/format';
import { shortfallPolicyLabel } from '@/lib/labels';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { AggregationSetting, SettingResult } from '@/server/aggregation-settings';
import { Alert, Button, Field, Identifier, controlClassName } from '@/ui';
import { formatCount } from '../ProcurementFacts';
import { submitAggregationSetting } from './setting-actions';

export function SettingsForm({
  setting,
  csrfToken,
  baseline,
}: {
  setting: AggregationSetting;
  csrfToken: string;
  baseline: string;
}): React.JSX.Element {
  const router = useRouter();
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const [result, setResult] = useState<SettingResult | null>(null);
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
    try {
      const response = await submitAggregationSetting(retry, post);
      held.current = response.kind === 'UNCONFIRMED' ? post : null;
      setResult(response.kind === 'UNCONFIRMED' && !response.digest && retry ? retry : response);
    } catch {
      held.current = post;
      setResult(retry ?? { kind: 'UNCONFIRMED', correlationId: '-' });
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  if (result?.kind === 'REFUSED')
    return <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[result.reason]}</Alert>;
  const refresh = (
    <Button type="button" tone="secondary" disabled={pending} onClick={() => router.refresh()}>
      خواندن آخرین تنظیمات
    </Button>
  );
  if (result?.kind === 'CONFIRMED' || result?.kind === 'RELOAD')
    return (
      <div className="flex flex-col gap-4">
        {result.kind === 'CONFIRMED' ? (
          <Alert tone="success">
            ثبت نسخه {formatCount(result.version)} تأیید شد. برای دیدن نسخه جاری، آخرین تنظیمات را
            بخوانید.
          </Alert>
        ) : (
          <Alert tone="danger">{result.message}</Alert>
        )}
        {refresh}
      </div>
    );

  return (
    <form
      dir="rtl"
      method="post"
      autoComplete="off"
      onSubmit={send}
      className="flex flex-col gap-4"
    >
      {result?.kind === 'INVALID' && <Alert tone="danger">{result.message}</Alert>}
      {retry ? (
        <Alert tone="warning">
          نتیجه ثبت هنوز تأیید نشده است.{' '}
          {waiting ? 'کمی صبر کنید.' : 'فقط همین درخواست را دوباره بررسی کنید.'}
          {retry.correlationId !== '-' && (
            <>
              {' '}
              شناسه پیگیری <Identifier>{retry.correlationId}</Identifier>
            </>
          )}
        </Alert>
      ) : (
        <fieldset disabled={!ready || pending} className="grid min-w-0 gap-4 md:grid-cols-3">
          <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
          <input type="hidden" name={BASELINE_FIELD} value={baseline} />
          <Field
            label="طول پنجره (ساعت)"
            hint={`عدد صحیح از ۱ تا ${formatCount(MAX_WINDOW_HOURS)}`}
            required
          >
            {(control) => (
              <input
                {...control}
                name="windowHours"
                inputMode="numeric"
                dir="ltr"
                className={controlClassName}
                defaultValue={toPersianDigits(String(setting.windowHours))}
                required
              />
            )}
          </Field>
          <Field
            label="حداقل مقدار"
            hint={`عدد صحیح از ۰ تا ${formatCount(MAX_QUANTITY)} به واحد پایه کالا. صفر یعنی بدون آستانه.`}
            required
          >
            {(control) => (
              <input
                {...control}
                name="minQuantity"
                inputMode="numeric"
                dir="ltr"
                className={controlClassName}
                defaultValue={toPersianDigits(String(setting.minQuantity))}
                required
              />
            )}
          </Field>
          <Field
            label="تصمیم هنگام کمبود"
            hint="اگر در پایان پنجره مقدار به آستانه نرسید."
            required
          >
            {(control) => (
              <select
                {...control}
                name="shortfallPolicy"
                className={controlClassName}
                defaultValue={setting.shortfallPolicy}
                required
              >
                {SHORTFALL_OPTIONS.map((policy) => (
                  <option key={policy} value={policy}>
                    {shortfallPolicyLabel(policy)}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </fieldset>
      )}
      <Button type="submit" disabled={!ready || pending || waiting}>
        {pending ? 'در حال بررسی…' : retry ? 'بررسی دوباره همین درخواست' : 'ثبت تنظیمات جدید'}
      </Button>
      {retry && refresh}
    </form>
  );
}
