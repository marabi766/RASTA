'use client';

import { useRouter } from 'next/navigation';
import {
  startTransition,
  useActionState,
  useEffect,
  useRef,
  useState,
  type ReactElement,
} from 'react';

import { CSRF_FIELD, REPLAY_FIELD } from '@/lib/form-fields';
import { formatJalaliDateTime } from '@/lib/format';
import { QUANTITY_FIELD } from '@/lib/inventory-commands';
import { formatQuantity } from '@/lib/inventory-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Alert, Button, Field, Identifier, controlClassName } from '@/ui';

import { submitStockReservation } from './inventory-actions';
import {
  RESERVATION_ACTION_FIELD,
  RESERVATION_ID_FIELD,
  type ReservationForms,
  type ReservationResult,
} from './reservation-form-state';

export interface ReservationPanelForms extends ReservationForms {
  activeChoices: readonly {
    stockItemId: string;
    productId: string;
    reservedQuantity: number;
    token: string;
  }[];
}

type Result = Awaited<ReturnType<typeof submitStockReservation>>;
type Confirmed = Extract<ReservationResult, { kind: 'CONFIRMED' }>;
type Unconfirmed = Extract<ReservationResult, { kind: 'UNCONFIRMED' }>;
type Pending = {
  result: Unconfirmed;
  retry: FormData;
  target?: Pick<Confirmed, 'id' | 'stockItemId' | 'quantity'> & {
    expected: 'CONSUMED' | 'RELEASED';
  };
};
type PanelState =
  | Pending
  | {
      result: Exclude<Result, Unconfirmed>;
      retry?: never;
      lastId?: string;
      reconciled?: boolean;
    }
  | null;
const MS_PER_SECOND = 1000;

// A read has its own warehouse signature. Never replace the saved write with
// the lookup or with fresh command tokens returned for a still-active hold.
async function reconcile(pending: Pending, csrfToken: string, lookup: string): Promise<PanelState> {
  const { target } = pending;
  if (!target) return pending;
  const form = new FormData();
  form.set(CSRF_FIELD, csrfToken);
  form.set(RESERVATION_ACTION_FIELD, 'lookup');
  form.set(REPLAY_FIELD, lookup);
  form.set(RESERVATION_ID_FIELD, target.id);
  const row = await submitStockReservation(form).catch(() => null);
  if (
    row?.kind !== 'CONFIRMED' ||
    row.id !== target.id ||
    row.stockItemId !== target.stockItemId ||
    row.quantity !== target.quantity ||
    row.status !== target.expected
  )
    return pending;
  return { result: row, lastId: row.id, reconciled: true };
}

// Keep exactly the same signed submission and inputs across transport failures.
// A later refusal cannot establish what happened to the first write.
async function send(
  csrfToken: string,
  lookup: string,
  previous: PanelState,
  request: FormData | 'check' | 'retry' | 'change-item',
): Promise<PanelState> {
  if (request === 'check')
    return previous?.retry ? reconcile(previous, csrfToken, lookup) : previous;
  if (previous?.retry && request !== 'retry') return previous;
  if (request === 'change-item') return null;
  const packet = request === 'retry' ? previous?.retry : request;
  if (!packet) return previous;
  // A second submit while the fieldset is disabled has no successful
  // controls. Do not let that empty dispatch replace the first receipt.
  if (packet.keys().next().done) return previous;
  const action = packet.get(RESERVATION_ACTION_FIELD);
  let target = previous?.retry ? previous.target : undefined;
  if (!previous?.retry && (action === 'issue' || action === 'release')) {
    const row = previous?.result;
    if (row?.kind !== 'CONFIRMED' || row.ends?.[action] !== packet.get(REPLAY_FIELD))
      return previous;
    const { id, stockItemId, quantity } = row;
    target = { id, stockItemId, quantity, expected: action === 'issue' ? 'CONSUMED' : 'RELEASED' };
  }
  const result = await submitStockReservation(packet).catch((): ReservationResult =>
    action === 'lookup' || action === 'list' || action === 'select'
      ? { kind: 'REFUSED', message: 'بررسی رزرو ممکن نشد. دوباره تلاش کنید.' }
      : { kind: 'UNCONFIRMED' },
  );
  if (result.kind === 'CONFIRMED') return { result, lastId: result.id };
  if (result.kind === 'UNCONFIRMED')
    return reconcile({ result, retry: packet, target }, csrfToken, lookup);
  if (previous?.retry) return previous;
  return { result, lastId: action === 'reserve' ? undefined : previous?.lastId };
}

const STATUS = {
  ACTIVE:
    'رزرو فعال است. خروج، کل تعداد رزروشده را از انبار کم می‌کند. آزادسازی آن را به موجودی آزاد برمی‌گرداند.',
  CONSUMED: 'خروج کالای رزروشده ثبت شده است.',
  RELEASED: 'رزرو آزاد شده است.',
  EXPIRED: 'رزرو منقضی شده است.',
  UNVERIFIED: 'رزرو ثبت شده است. وضعیت فعلی را با شناسهٔ رزرو دوباره بررسی کنید.',
};

function Retry({
  state: { result, target },
  submit,
}: {
  state: Pending;
  submit: (request: 'check' | 'retry') => void;
}): ReactElement {
  const [elapsed, setElapsed] = useState<Unconfirmed | null>(null);
  useEffect(() => {
    if (!result.retryAfterSeconds) return;
    const timer = setTimeout(() => setElapsed(result), result.retryAfterSeconds * MS_PER_SECOND);
    return () => clearTimeout(timer);
  }, [result]);
  const waiting = Boolean(result.retryAfterSeconds && elapsed !== result);
  return (
    <div className="flex flex-col items-start gap-3">
      {target ? (
        <p className="wrap-anywhere">
          شناسهٔ رزرو <Identifier>{target.id}</Identifier>
        </p>
      ) : null}
      <Alert tone="warning">
        نتیجهٔ درخواست هنوز مشخص نیست. درخواست تازه نفرستید. تا روشن شدن نتیجه، این صفحه را باز نگه
        دارید.
        {target
          ? ' بررسی وضعیت تغییری در رزرو نمی‌دهد. با پیگیری، همان درخواست قبلی دوباره فرستاده می‌شود.'
          : null}
      </Alert>
      {target ? (
        <form action={() => submit('check')}>
          <Button type="submit" tone="secondary">
            بررسی وضعیت رزرو
          </Button>
        </form>
      ) : null}
      <form
        action={() => {
          if (!waiting) submit('retry');
        }}
      >
        <Button type="submit" disabled={waiting}>
          {waiting ? 'در حال پردازش…' : 'پیگیری همان درخواست'}
        </Button>
      </form>
    </div>
  );
}

function ActiveReservations({
  csrf,
  choices,
  page,
  onChange,
  submit,
}: {
  csrf: ReactElement;
  choices: ReservationPanelForms['activeChoices'];
  page: Extract<Result, { kind: 'ACTIVE_PAGE' }> | null;
  onChange: () => void;
  submit: (request: FormData) => void;
}): ReactElement {
  const [stockItemId, setStockItemId] = useState('');
  const choice = choices.find((item) => item.stockItemId === stockItemId);
  return (
    <>
      <form action={submit} className="flex flex-wrap items-end gap-3">
        {csrf}
        <input type="hidden" name={RESERVATION_ACTION_FIELD} value="list" />
        <Field label="کالای دارای رزرو" className="min-w-0 flex-auto" required>
          {(control) => (
            <select
              {...control}
              name={REPLAY_FIELD}
              required
              value={choice?.token ?? ''}
              onChange={({ currentTarget }) => {
                const next = choices.find((item) => item.token === currentTarget.value);
                setStockItemId(next?.stockItemId ?? '');
                onChange();
              }}
              className={controlClassName}
            >
              <option value="">کالا را برگزینید</option>
              {choices.map((item) => (
                <option key={item.stockItemId} value={item.token}>
                  {item.productId} — رزروشده {formatQuantity(item.reservedQuantity)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Button type="submit" tone="secondary">
          نمایش رزروهای فعال
        </Button>
      </form>
      {page && choice?.stockItemId === page.stockItemId ? (
        <div className="flex flex-col items-start gap-2 wrap-anywhere">
          <p role="status">
            کالای <Identifier>{choice.productId}</Identifier>، ردیف موجودی{' '}
            <Identifier>{page.stockItemId}</Identifier> —{' '}
            {page.items.length ? 'رزروهای فعال این صفحه' : 'رزرو فعالی در این صفحه پیدا نشد.'}
          </p>
          <ul className="w-full divide-y divide-border">
            {page.items.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div id={`reservation-${item.id}`} className="min-w-0">
                  <p>
                    شناسهٔ رزرو <Identifier>{item.id}</Identifier>، تعداد{' '}
                    {formatQuantity(item.quantity)}
                  </p>
                  <p className="text-content-muted">
                    ثبت {formatJalaliDateTime(item.createdAt)}،{' '}
                    {item.expiresAt
                      ? `انقضا ${formatJalaliDateTime(item.expiresAt)}`
                      : 'بدون انقضا'}
                  </p>
                </div>
                <form action={submit}>
                  {csrf}
                  <input type="hidden" name={RESERVATION_ACTION_FIELD} value="select" />
                  <input type="hidden" name={REPLAY_FIELD} value={item.token} />
                  <Button
                    type="submit"
                    tone="secondary"
                    aria-describedby={`reservation-${item.id}`}
                  >
                    بررسی این رزرو
                  </Button>
                </form>
              </li>
            ))}
          </ul>
          {page.next ? (
            <form action={submit}>
              {csrf}
              <input type="hidden" name={RESERVATION_ACTION_FIELD} value="list" />
              <input type="hidden" name={REPLAY_FIELD} value={page.next} />
              <Button type="submit" tone="secondary">
                صفحهٔ بعدی رزروها
              </Button>
            </form>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export function ReservationPanel({
  csrfToken,
  forms,
}: {
  csrfToken: string;
  forms: ReservationPanelForms;
}): ReactElement {
  const router = useRouter();
  const [state, submit, pending] = useActionState(send.bind(null, csrfToken, forms.lookup), null);
  const refreshed = useRef<PanelState>(null);
  // Ordinary writes return the inventory snapshot in the same action.
  // Only a later read that resolves an uncertain write needs a client refresh.
  useEffect(() => {
    if (pending || !state || state.retry || !state.reconciled || refreshed.current === state)
      return;
    refreshed.current = state;
    router.refresh();
  }, [pending, router, state]);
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
      {result?.kind === 'REFUSED' ? (
        <Alert tone="danger">
          {'reason' in result ? SESSION_REFUSAL_MESSAGES[result.reason] : result.message}
        </Alert>
      ) : null}
      {state?.retry ? (
        <Retry state={state} submit={submit} />
      ) : (
        <>
          {forms.activeChoices.length ? (
            <ActiveReservations
              csrf={csrf}
              choices={forms.activeChoices}
              page={result?.kind === 'ACTIVE_PAGE' ? result : null}
              onChange={() => {
                if (row?.ends || result?.kind === 'ACTIVE_PAGE')
                  startTransition(() => submit('change-item'));
              }}
              submit={submit}
            />
          ) : null}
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
              {state?.reconciled ? <p>وضعیت رزرو از انبار خوانده شد.</p> : null}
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
