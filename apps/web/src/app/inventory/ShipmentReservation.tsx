'use client';

import { startTransition, useActionState, useEffect, useState, type ReactElement } from 'react';

import { CSRF_FIELD, REPLAY_FIELD } from '@/lib/form-fields';
import { formatQuantity } from '@/lib/inventory-fields';
import { Alert, Button, ButtonLink, Identifier } from '@/ui';

import {
  issueShipmentReservation,
  reviewShipmentReservation,
  submitShipmentReservation,
  type ReceiptRow,
  type ShipmentIssueResult,
  type ShipmentReservationResult,
} from './shipment-reservation-action';

const MS_PER_SECOND = 1000;
const RESERVE_LABEL = 'رزرو همهٔ اقلام سفارش';
const SENT = '1';

type Result = ShipmentReservationResult | ShipmentIssueResult;
type State<R extends Result> = { result: R; retry?: FormData } | null;
type Retry = { retryOf: Result };

// Each retry belongs to exactly the response that offered it. A queued click
// must not skip the next response's Retry-After or send a new submission.
function retryPacket(previous: State<Result>, request: Retry): FormData | undefined {
  return previous?.result === request.retryOf ? previous.retry : undefined;
}

// If the browser loses the entire HTTP response, it also loses the server's
// proof. This opaque flag can only block a fresh send, never authorize a retry.
function tabGuard(marker: string, start: boolean): State<ShipmentReservationResult> {
  try {
    if (window.sessionStorage.getItem(marker) !== null) return { result: { kind: 'UNCONFIRMED' } };
    if (start) window.sessionStorage.setItem(marker, SENT);
    return null;
  } catch {
    return {
      result: {
        kind: 'REFUSED',
        message: 'ذخیرهٔ وضعیت درخواست در مرورگر ممکن نیست. درخواست رزرو ارسال نشد.',
      },
    };
  }
}

async function send(
  marker: string,
  previous: State<ShipmentReservationResult>,
  request: FormData | Retry,
): Promise<State<ShipmentReservationResult>> {
  if (previous && request instanceof FormData) return previous;
  const packet = request instanceof FormData ? request : retryPacket(previous, request);
  if (!packet) return previous;
  if (!previous) {
    const blocked = tabGuard(marker, true);
    if (blocked) return blocked;
  }
  const result = await submitShipmentReservation(packet, 'selectable').catch(
    (): ShipmentReservationResult => ({
      kind: 'UNCONFIRMED',
    }),
  );
  // A later refusal says nothing about whether the original request committed.
  if (previous && result.kind === 'REFUSED') return { result: { kind: 'UNCONFIRMED' } };
  if (result.kind === 'UNCONFIRMED') return { result, retry: packet };
  try {
    window.sessionStorage.removeItem(marker);
  } catch {
    // A storage error must not hide a confirmed receipt.
  }
  return { result };
}

function useRetryDelay(result: Result | undefined): boolean {
  const [elapsed, setElapsed] = useState<Result | null>(null);
  useEffect(() => {
    if (result?.kind !== 'UNCONFIRMED' || !result.retryAfterSeconds) return;
    const timer = setTimeout(() => setElapsed(result), result.retryAfterSeconds * MS_PER_SECOND);
    return () => clearTimeout(timer);
  }, [result]);
  return result?.kind === 'UNCONFIRMED' && Boolean(result.retryAfterSeconds) && elapsed !== result;
}

type IssueState = State<ShipmentIssueResult>;
type IssueStep = 'review' | 'cancel' | 'issue' | Retry;

async function sendIssue(
  csrfToken: string,
  select: string,
  previous: IssueState,
  step: IssueStep,
): Promise<IssueState> {
  const result = previous?.result;
  if (step === 'cancel') return result?.kind === 'READY' ? null : previous;
  if (step === 'review') {
    if (result && result.kind !== 'REFUSED') return previous;
    const form = new FormData();
    form.set(CSRF_FIELD, csrfToken);
    form.set(REPLAY_FIELD, select);
    return {
      result: await reviewShipmentReservation(form).catch((): ShipmentIssueResult => ({
        kind: 'REFUSED',
        message: 'بررسی رزرو ممکن نشد. دوباره تلاش کنید.',
      })),
    };
  }

  // A queued review cannot confirm a write. Only an explicit retry can reuse one.
  let packet: FormData | undefined;
  if (step === 'issue') {
    if (result?.kind !== 'READY') return previous;
    packet = new FormData();
    packet.set(CSRF_FIELD, csrfToken);
    packet.set(REPLAY_FIELD, result.replay);
  } else if (result?.kind === 'UNCONFIRMED') packet = retryPacket(previous, step);
  if (!packet) return previous;
  const attempt = step === 'issue' ? 'issue' : 'retry';
  const outcome = await issueShipmentReservation(packet, attempt).catch(
    (): ShipmentIssueResult => ({ kind: 'UNCONFIRMED' }),
  );
  if (attempt === 'retry' && outcome.kind === 'REFUSED') return { result: { kind: 'UNCONFIRMED' } };
  return outcome.kind === 'UNCONFIRMED' ? { result: outcome, retry: packet } : { result: outcome };
}

export function IssueReservation({
  csrfToken,
  select,
  id,
  quantity,
}: {
  csrfToken: string;
  select: string;
  id: string;
  quantity: number;
}): ReactElement {
  const [state, submit, pending] = useActionState(sendIssue.bind(null, csrfToken, select), null);
  const result = state?.result;
  const waiting = useRetryDelay(result);
  const run = (step: IssueStep): void => startTransition(() => submit(step));
  if (result?.kind === 'ISSUED')
    return <p role="status">خروج {formatQuantity(quantity)} واحد از انبار ثبت شد.</p>;
  return (
    <div
      role="group"
      aria-label={`خروج رزرو ${id}`}
      className="mt-2 flex flex-wrap items-center gap-2"
    >
      {result?.kind === 'REFUSED' && <Alert tone="danger">{result.message}</Alert>}
      {result?.kind === 'UNCONFIRMED' ? (
        <>
          <Alert tone="warning">
            نتیجهٔ خروج مشخص نیست. درخواست تازه نفرستید. وضعیت این رزرو را در انبار بررسی کنید.
            {!state?.retry && ' پیگیری از این فرم دیگر ممکن نیست.'}
          </Alert>
          {state?.retry && (
            <Button
              type="button"
              disabled={pending || waiting}
              onClick={() => run({ retryOf: result })}
            >
              {pending || waiting ? 'در حال بررسی خروج…' : 'پیگیری همان درخواست خروج'}
            </Button>
          )}
        </>
      ) : result?.kind === 'READY' ? (
        <>
          <p role="status" className="w-full">
            رزرو فعال است. با تأیید خروج، {formatQuantity(quantity)} واحد از موجودی این انبار کم
            می‌شود. وضعیت محموله تغییر نمی‌کند.
          </p>
          <Button type="button" disabled={pending} onClick={() => run('issue')}>
            {pending ? 'در حال ثبت خروج…' : 'تأیید خروج از انبار'}
          </Button>
          <Button type="button" tone="secondary" disabled={pending} onClick={() => run('cancel')}>
            انصراف
          </Button>
        </>
      ) : (
        <Button type="button" tone="secondary" disabled={pending} onClick={() => run('review')}>
          {pending ? 'در حال بررسی رزرو…' : 'بررسی رزرو برای خروج'}
        </Button>
      )}
    </div>
  );
}

export function ShipmentReservation({
  csrfToken,
  marker,
  replay,
  existing,
  retryAfterSeconds,
  warehouseHref,
}: {
  csrfToken: string;
  marker: string;
  replay: string | null;
  existing?: ReceiptRow[] | null;
  retryAfterSeconds?: number;
  warehouseHref: string;
}): ReactElement {
  // A reload may restore the original request, never dispatch it automatically.
  const [restored] = useState<State<ShipmentReservationResult>>(() => {
    if (!replay || retryAfterSeconds === undefined) {
      const guard = tabGuard(marker, false);
      // A read-only view needs no storage, but still honors an unresolved tab marker.
      return !replay && guard?.result.kind === 'REFUSED' ? null : guard;
    }
    const retry = new FormData();
    retry.set(CSRF_FIELD, csrfToken);
    retry.set(REPLAY_FIELD, replay);
    return { result: { kind: 'UNCONFIRMED', retryAfterSeconds }, retry };
  });
  const [state, submit, pending] = useActionState(send.bind(null, marker), restored);
  const result = state?.result;
  const waiting = useRetryDelay(result);
  const review = (
    <ButtonLink tone="quiet" href={warehouseHref} referrerPolicy="no-referrer">
      بررسی رزروهای انبار
    </ButtonLink>
  );

  const receipt = result?.kind === 'RECEIPT';
  const rows = receipt ? result.reservations : !state && existing;
  if (rows && rows.length > 0) {
    return (
      <div className="text-sm" dir="rtl">
        <div role="status">
          <h3 className="font-medium">
            {receipt ? 'رسید ثبت رزرو اقلام سفارش' : 'رزرو فعال اقلام سفارش'}
          </h3>
        </div>
        <ul className="my-2 divide-y divide-border">
          {rows.map(({ id, stockItemId, quantity, select }) => (
            <li key={id} className="wrap-anywhere py-2">
              شناسهٔ رزرو <Identifier>{id}</Identifier>، قلم انبار{' '}
              <Identifier>{stockItemId}</Identifier>، تعداد {formatQuantity(quantity)}
              {select && (
                <IssueReservation
                  csrfToken={csrfToken}
                  select={select}
                  id={id}
                  quantity={quantity}
                />
              )}
            </li>
          ))}
        </ul>
        <p>
          {receipt
            ? 'این رسید مربوط به زمان ثبت رزروهاست.'
            : 'این اقلام قبلاً در همین انبار رزرو شده‌اند.'}{' '}
          برای خروج هر قلم، ابتدا همان رزرو را بررسی کنید.
        </p>
        {review}
      </div>
    );
  }
  if (result?.kind === 'REFUSED') return <Alert tone="danger">{result.message}</Alert>;
  if (state)
    return (
      <div className="flex flex-col items-start gap-2">
        <Alert tone="warning">
          نتیجهٔ رزرو مشخص نیست. درخواست تازه نفرستید. رزروهای انبار را بررسی کنید.
          {!state.retry && ' پیگیری از این فرم دیگر ممکن نیست.'}
        </Alert>
        {review}
        {state.retry && (
          <Button
            type="button"
            disabled={pending || waiting}
            onClick={() => startTransition(() => submit({ retryOf: state.result }))}
          >
            {pending || waiting ? 'در حال بررسی رزرو…' : 'پیگیری همان درخواست رزرو'}
          </Button>
        )}
      </div>
    );
  if (existing === null)
    return (
      <div className="flex flex-col items-start gap-2">
        <Alert tone="warning">
          بررسی کامل رزروهای این سفارش ممکن نیست. پیش از رزرو دوباره، رزروهای انبار را بررسی کنید.
        </Alert>
        {review}
      </div>
    );
  if (!replay)
    return (
      <div className="flex flex-col items-start gap-2">
        <p className="text-sm text-content-muted">
          رزرو یک‌جای سفارش فقط با موجودی آزاد و تأییدشده برای همهٔ اقلام ممکن است.
        </p>
        {review}
      </div>
    );

  return (
    <form action={submit} aria-label={RESERVE_LABEL} className="flex flex-col items-start gap-2">
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={REPLAY_FIELD} value={replay} />
      <p className="text-sm">
        با رزرو، تعداد مورد نیاز همهٔ اقلام از موجودی آزاد همین انبار کنار گذاشته می‌شود. رزرو باعث
        ایجاد یا ارسال محموله نمی‌شود.
      </p>
      <p className="text-sm">
        اگر نتیجهٔ درخواست قبلی مشخص نیست، ابتدا رزروهای فعال انبار را بررسی کنید. درخواست تازه ممکن
        است همان اقلام را دوباره رزرو کند.
      </p>
      {review}
      <Button type="submit" disabled={pending}>
        {pending ? 'در حال بررسی رزرو…' : RESERVE_LABEL}
      </Button>
    </form>
  );
}
