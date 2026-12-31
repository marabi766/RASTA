'use client';

import { useState, type ReactElement } from 'react';

import { formatJalaliDateLong } from '@/lib/format';
import { CSRF_FIELD } from '@/lib/form-fields';
import { HELD_IN_PROGRESS_MESSAGE } from '@/lib/supplier-commands';
import {
  qualificationStateLabel,
  supplierCapabilityLabel,
  supplierStatusLabel,
} from '@/lib/supplier-fields';
import { UNCONFIRMED_WRITE_MESSAGE } from '@/lib/unconfirmed-write';
import type { QualificationLookup } from '@/server/supplier-commands';
import { Button, StatusBadge } from '@/ui';
import { ReceiptIdentifier } from '@/ui/text/Identifier';

import { readQualificationSubmission } from './supplier-actions';

/** Both the immediate response and the reloaded page keep the write on hold. */
export function SupplierWriteWarning({
  correlationId,
  inFlight = false,
  lookupAvailable = false,
}: {
  correlationId: string;
  inFlight?: boolean;
  lookupAvailable?: boolean;
}): ReactElement {
  return (
    <>
      <p>
        {lookupAvailable
          ? 'هنگام ارسال، نتیجه درخواست صلاحیت روشن نبود. پیش از تازه کردن صفحه، رسید را همین‌جا بررسی کنید.'
          : UNCONFIRMED_WRITE_MESSAGE}{' '}
        کد پیگیری: <ReceiptIdentifier value={correlationId} />
      </p>
      {inFlight ? <p>{HELD_IN_PROGRESS_MESSAGE}</p> : null}
      <p>
        تا زمانی که این درخواست روشن نشود، درخواست تازه‌ای برای این پرونده فرستاده نمی‌شود، چون این
        سرویس کلید تکرار ندارد و ارسال دوباره می‌تواند رکورد دوم بسازد.
      </p>
    </>
  );
}

/** No submission fields or release proof. The reference stays in this form's memory. */
export function QualificationReceiptLookup({
  supplierId,
  recoveryToken,
  csrfToken,
}: {
  supplierId: string;
  recoveryToken: string;
  csrfToken: string;
}): ReactElement {
  const [result, setResult] = useState<QualificationLookup | 'PENDING' | null>(null);
  const pending = result === 'PENDING';

  async function lookup(): Promise<void> {
    if (pending) return;
    setResult('PENDING');
    const proof = new FormData();
    proof.set(CSRF_FIELD, csrfToken);
    try {
      setResult(await readQualificationSubmission(supplierId, recoveryToken, proof));
    } catch {
      setResult({ kind: 'UNAVAILABLE' });
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Button
        type="button"
        className="sm:self-start"
        disabled={pending}
        onClick={() => void lookup()}
      >
        {pending ? 'در حال بررسی رسید…' : 'بررسی رسید درخواست صلاحیت'}
      </Button>
      <div role="status" aria-busy={pending} className="min-w-0">
        {!pending && result?.kind === 'FOUND' ? (
          <div className="flex flex-col gap-2 rounded-md border border-border p-4">
            <p className="font-bold">رسید ثبت درخواست صلاحیت</p>
            <p>
              شناسه درخواست: <ReceiptIdentifier value={result.receipt.id} />
            </p>
            <div className="flex flex-wrap items-baseline gap-2">
              <span>{supplierCapabilityLabel(result.receipt.capability)}</span>
              <StatusBadge
                status={result.receipt.state}
                label={qualificationStateLabel(result.receipt.state)}
              />
            </div>
            <p>
              {result.receipt.current
                ? 'این صلاحیت در حال حاضر معتبر است.'
                : 'این صلاحیت در حال حاضر معتبر نیست.'}
            </p>
            <p>وضعیت تأمین‌کننده: {supplierStatusLabel(result.receipt.supplierStatus)}</p>
            <p>تاریخ ارسال: {formatJalaliDateLong(result.receipt.submittedAt)}</p>
          </div>
        ) : !pending && result?.kind === 'UNAVAILABLE' ? (
          <p>نتوانستیم رسید این درخواست را تأیید کنیم. ممکن است درخواست ثبت شده باشد.</p>
        ) : null}
      </div>
      <p className="text-sm text-content-muted">
        بررسی رسید، درخواست را دوباره نمی‌فرستد. برای رفع محدودیت ارسال، صفحه را تازه کنید، پرونده
        را دوباره بخوانید و بررسی خود را جداگانه تأیید کنید.
      </p>
    </div>
  );
}
