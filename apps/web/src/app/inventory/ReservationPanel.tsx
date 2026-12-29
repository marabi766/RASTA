'use client';

import { useActionState, useEffect, useState, type ReactElement } from 'react';

import { CSRF_FIELD, REPLAY_FIELD } from '@/lib/form-fields';
import { QUANTITY_FIELD } from '@/lib/inventory-commands';
import { formatQuantity } from '@/lib/inventory-fields';
import { Alert, Button, Field, Identifier, controlClassName } from '@/ui';

import { submitStockReservation } from './inventory-actions';
import {
  RESERVATION_ACTION_FIELD,
  RESERVATION_ID_FIELD,
  type ReservationForms,
  type ReservationResult,
} from './reservation-form-state';

type PanelState = { result: ReservationResult; retry?: FormData; lastId?: string } | null;
const MS_PER_SECOND = 1000;

// Keep exactly the same signed submission and inputs across transport failures.
// A later refusal cannot establish what happened to the first write.
async function send(previous: PanelState, form: FormData): Promise<PanelState> {
  const packet = previous?.retry ?? form;
  const result = await submitStockReservation(packet).catch((): ReservationResult =>
    packet.get(RESERVATION_ACTION_FIELD) === 'lookup'
      ? { kind: 'REFUSED', message: 'بررسی رزرو ممکن نشد. دوباره تلاش کنید.' }
      : { kind: 'UNCONFIRMED' },
  );
  if (result.kind === 'CONFIRMED') return { result, lastId: result.id };
  const lastId = packet.get(RESERVATION_ACTION_FIELD) === 'reserve' ? undefined : previous?.lastId;
  if (result.kind === 'UNCONFIRMED') return { result, retry: packet, lastId };
  if (previous?.retry) return { result: { kind: 'UNCONFIRMED' }, retry: packet, lastId };
  return { result, lastId };
}

const STATUS = {
  ACTIVE:
    'رزرو فعال است. شناسهٔ رزرو را برای پیگیری نگه دارید. خروج، کل تعداد رزروشده را از انبار کم می‌کند. آزادسازی آن را به موجودی آزاد برمی‌گرداند.',
  CONSUMED: 'خروج کالای رزروشده ثبت شده است.',
  RELEASED: 'رزرو آزاد شده است.',
  EXPIRED: 'رزرو منقضی شده است.',
  UNVERIFIED: 'رزرو ثبت شده است. وضعیت فعلی را با شناسهٔ رزرو دوباره بررسی کنید.',
};

function Retry({
  result,
}: {
  result: Extract<ReservationResult, { kind: 'UNCONFIRMED' }>;
}): ReactElement {
  const [elapsed, setElapsed] = useState<ReservationResult | null>(null);
  useEffect(() => {
    if (!result.retryAfterSeconds) return;
    const timer = setTimeout(() => setElapsed(result), result.retryAfterSeconds * MS_PER_SECOND);
    return () => clearTimeout(timer);
  }, [result]);
  const waiting = Boolean(result.retryAfterSeconds && elapsed !== result);
  return (
    <>
      <Alert tone="warning">
        نتیجهٔ درخواست هنوز مشخص نیست. درخواست تازه نفرستید. تا روشن شدن نتیجه، این صفحه را باز نگه
        دارید.
      </Alert>
      <Button type="submit" disabled={waiting}>
        {waiting ? 'در حال پردازش…' : 'پیگیری همان درخواست'}
      </Button>
    </>
  );
}

export function ReservationPanel({
  csrfToken,
  forms,
}: {
  csrfToken: string;
  forms: ReservationForms;
}): ReactElement {
  const [state, submit, pending] = useActionState(send, null);
  const result = state?.result;
  const csrf = <input type="hidden" name={CSRF_FIELD} value={csrfToken} />;
  const row = result?.kind === 'CONFIRMED' ? result : null;
  return (
    <fieldset
      dir="rtl"
      disabled={pending}
      aria-busy={pending}
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-surface-raised p-4 text-sm"
    >
      <legend className="px-1 text-base font-medium">رزرو موجودی انبار</legend>
      {pending ? <p role="status">در حال بررسی درخواست…</p> : null}
      {result?.kind === 'REFUSED' ? <Alert tone="danger">{result.message}</Alert> : null}
      {result?.kind === 'UNCONFIRMED' ? (
        <form action={submit} className="flex flex-col items-start gap-3">
          {state?.lastId ? (
            <p className="wrap-anywhere">
              شناسهٔ رزرو <Identifier>{state.lastId}</Identifier>
            </p>
          ) : null}
          <Retry result={result} />
        </form>
      ) : (
        <>
          {row ? (
            <div className="flex flex-col gap-2 wrap-anywhere" aria-live="polite">
              <p>
                شناسهٔ رزرو <Identifier>{row.id}</Identifier>، ردیف موجودی{' '}
                <Identifier>{row.stockItemId}</Identifier>، تعداد {formatQuantity(row.quantity)}
              </p>
              <p>
                {row.status === 'ACTIVE' && !row.ends
                  ? 'مهلت یا مجوز تغییر این رزرو معتبر نیست.'
                  : STATUS[row.status]}
              </p>
              {row.ends ? (
                <div className="flex flex-wrap gap-2">
                  {(['issue', 'release'] as const).map((action) => (
                    <form key={action} action={submit}>
                      {csrf}
                      <input type="hidden" name={RESERVATION_ACTION_FIELD} value={action} />
                      <input type="hidden" name={REPLAY_FIELD} value={row.ends?.[action]} />
                      <Button type="submit" tone={action === 'issue' ? 'primary' : 'secondary'}>
                        {action === 'issue' ? 'ثبت خروج کالای رزروشده' : 'آزادسازی رزرو'}
                      </Button>
                    </form>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {forms.choices.length ? (
            <form action={submit} className="flex flex-wrap items-end gap-3">
              {csrf}
              <input type="hidden" name={RESERVATION_ACTION_FIELD} value="reserve" />
              <Field label="کالا و موجودی آزاد" className="min-w-0 flex-auto" required>
                {(control) => (
                  <select
                    {...control}
                    name={REPLAY_FIELD}
                    required
                    defaultValue=""
                    className={controlClassName}
                  >
                    <option value="">کالا را برگزینید</option>
                    {forms.choices.map((choice) => (
                      <option key={choice.stockItemId} value={choice.token}>
                        {choice.productId} — آزاد {formatQuantity(choice.availableQuantity)}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field label="تعداد رزرو" required>
                {(control) => (
                  <input
                    {...control}
                    name={QUANTITY_FIELD}
                    required
                    inputMode="numeric"
                    dir="ltr"
                    autoComplete="off"
                    className={controlClassName}
                  />
                )}
              </Field>
              <Button type="submit">رزرو کالا</Button>
            </form>
          ) : (
            <p className="text-content-muted">در این صفحه موجودی آزاد برای رزرو وجود ندارد.</p>
          )}
          <form action={submit} className="flex flex-wrap items-end gap-3">
            {csrf}
            <input type="hidden" name={RESERVATION_ACTION_FIELD} value="lookup" />
            <input type="hidden" name={REPLAY_FIELD} value={forms.lookup} />
            <Field label="شناسهٔ رزرو این انبار" required className="min-w-0 flex-auto">
              {(control) => (
                <input
                  {...control}
                  key={state?.lastId}
                  defaultValue={state?.lastId}
                  name={RESERVATION_ID_FIELD}
                  required
                  dir="ltr"
                  autoComplete="off"
                  className={controlClassName}
                />
              )}
            </Field>
            <Button type="submit" tone="secondary">
              بررسی رزرو
            </Button>
          </form>
        </>
      )}
    </fieldset>
  );
}
