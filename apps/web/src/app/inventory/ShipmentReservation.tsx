'use client';

import { startTransition, useActionState, useEffect, useState, type ReactElement } from 'react';

import { CSRF_FIELD, REPLAY_FIELD } from '@/lib/form-fields';
import { formatQuantity } from '@/lib/inventory-fields';
import { Alert, Button, ButtonLink, Identifier } from '@/ui';

import {
  submitShipmentReservation,
  type ShipmentReservationResult,
} from './shipment-reservation-action';

const MS_PER_SECOND = 1000;
const RESERVE_LABEL = 'رزرو همهٔ اقلام سفارش';

type State = { result: ShipmentReservationResult; retry?: FormData } | null;

async function send(previous: State, request: FormData | 'retry'): Promise<State> {
  // Only an explicit retry can reuse a pending submission. Ignore queued
  // submits, even if the server has since rendered a fresh form.
  if (previous && request !== 'retry') return previous;
  const packet = request === 'retry' ? previous?.retry : request;
  if (!packet) return previous;
  const result = await submitShipmentReservation(packet).catch((): ShipmentReservationResult => ({
    kind: 'UNCONFIRMED',
  }));
  // A later refusal says nothing about whether the original request committed.
  if (previous && result.kind === 'REFUSED') return { result: { kind: 'UNCONFIRMED' } };
  return result.kind === 'UNCONFIRMED' ? { result, retry: packet } : { result };
}

export function ShipmentReservation({
  csrfToken,
  replay,
  warehouseHref,
}: {
  csrfToken: string;
  replay: string | null;
  warehouseHref: string;
}): ReactElement {
  const [state, submit, pending] = useActionState(send, null);
  const result = state?.result;
  const [elapsed, setElapsed] = useState<ShipmentReservationResult | null>(null);
  useEffect(() => {
    if (result?.kind !== 'UNCONFIRMED' || !result.retryAfterSeconds) return;
    const timer = setTimeout(() => setElapsed(result), result.retryAfterSeconds * MS_PER_SECOND);
    return () => clearTimeout(timer);
  }, [result]);
  const waiting =
    result?.kind === 'UNCONFIRMED' && Boolean(result.retryAfterSeconds) && elapsed !== result;
  const review = (
    <ButtonLink tone="quiet" href={warehouseHref} referrerPolicy="no-referrer">
      بررسی رزروهای انبار
    </ButtonLink>
  );

  if (result?.kind === 'RECEIPT') {
    return (
      <div role="status" className="text-sm">
        <h3 className="font-medium">رسید ثبت رزرو اقلام سفارش</h3>
        <ul className="my-2 divide-y divide-border">
          {result.reservations.map(({ id, stockItemId, quantity }) => (
            <li key={id} className="wrap-anywhere py-2">
              شناسهٔ رزرو <Identifier>{id}</Identifier>، قلم انبار{' '}
              <Identifier>{stockItemId}</Identifier>، تعداد {formatQuantity(quantity)}
            </li>
          ))}
        </ul>
        <p>
          این رسید وضعیت فعلی رزروها را نشان نمی‌دهد. برای بررسی هر رزرو از شناسهٔ آن استفاده کنید.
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
            onClick={() => startTransition(() => submit('retry'))}
          >
            {pending || waiting ? 'در حال بررسی رزرو…' : 'پیگیری همان درخواست رزرو'}
          </Button>
        )}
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
