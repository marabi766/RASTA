'use client';

import { useRef, useState, type ReactElement } from 'react';

import { formatJalaliDateLong, formatJalaliDateTime } from '@/lib/format';
import { CSRF_FIELD } from '@/lib/form-fields';
import { HELD_IN_PROGRESS_MESSAGE } from '@/lib/supplier-commands';
import {
  qualificationStateLabel,
  supplierCapabilityLabel,
  supplierStatusLabel,
} from '@/lib/supplier-fields';
import { UNCONFIRMED_WRITE_MESSAGE } from '@/lib/unconfirmed-write';
import type {
  QualificationLookup,
  RegistrationLookup,
  SuspensionLookup,
} from '@/server/supplier-commands';
import { Button, StatusBadge } from '@/ui';
import { ReceiptIdentifier } from '@/ui/text/Identifier';

import {
  readQualificationDecision,
  readQualificationSubmission,
  readSupplierRegistration,
  readSupplierSuspension,
} from './supplier-actions';
import type { DecisionRead } from './supplier-decision-recovery';
import type { RegistrationReference } from './supplier-registration-notice';
import type { SubmissionReference } from './supplier-submission-notice';

const RECEIPT_WARNINGS = {
  registration:
    'هنگام ارسال، نتیجهٔ ثبت پروندهٔ تأمین‌کننده روشن نبود. رسید همین درخواست را اینجا بررسی کنید.',
  qualification:
    'هنگام ارسال، نتیجهٔ درخواست صلاحیت روشن نبود. رسید همین درخواست را اینجا بررسی کنید.',
  suspension:
    'هنگام ارسال، نتیجهٔ درخواست روشن نبود. پیش از تازه کردن صفحه، رسید همین درخواست را بررسی کنید.',
};

/** Both the immediate response and the reloaded page keep the write on hold. */
export function SupplierWriteWarning({
  correlationId,
  inFlight = false,
  lookup,
}: {
  correlationId: string;
  inFlight?: boolean;
  lookup?: keyof typeof RECEIPT_WARNINGS;
}): ReactElement {
  return (
    <>
      <p>
        {lookup ? RECEIPT_WARNINGS[lookup] : UNCONFIRMED_WRITE_MESSAGE} کد پیگیری:{' '}
        <ReceiptIdentifier value={correlationId} />
      </p>
      {inFlight ? <p>{HELD_IN_PROGRESS_MESSAGE}</p> : null}
      <p>
        تا زمانی که این درخواست روشن نشود، درخواست تازه‌ای برای این پرونده فرستاده نمی‌شود، چون این
        سرویس کلید تکرار ندارد و ارسال دوباره می‌تواند رکورد دوم بسازد.
      </p>
    </>
  );
}

/** A lookup never serializes the editor, a submission id or the reconciliation form. */
function useReceipt<
  T extends RegistrationLookup | QualificationLookup | SuspensionLookup | DecisionRead,
>(
  csrfToken: string,
  read: (proof: FormData) => Promise<T>,
): {
  result: T | { kind: 'UNAVAILABLE' } | null;
  pending: boolean;
  lookup: () => Promise<void>;
} {
  const [result, setResult] = useState<T | { kind: 'UNAVAILABLE' } | 'PENDING' | null>(null);
  const busy = useRef(false);
  const pending = result === 'PENDING';

  async function lookup(): Promise<void> {
    if (busy.current) return;
    busy.current = true;
    setResult('PENDING');
    const proof = new FormData();
    proof.set(CSRF_FIELD, csrfToken);
    try {
      setResult(await read(proof));
    } catch {
      setResult({ kind: 'UNAVAILABLE' });
    } finally {
      busy.current = false;
    }
  }
  return { result: pending ? null : result, pending, lookup };
}

export function RegistrationReceiptLookup({
  reference,
  csrfToken,
}: {
  reference: RegistrationReference;
  csrfToken: string;
}): ReactElement {
  const { result, pending, lookup } = useReceipt(csrfToken, (proof) =>
    readSupplierRegistration(reference, proof),
  );

  return (
    <div className="flex min-w-0 flex-col gap-3" dir="rtl">
      <Button
        type="button"
        className="sm:self-start"
        disabled={pending}
        onClick={() => void lookup()}
      >
        {pending ? 'در حال بررسی رسید…' : 'بررسی رسید ثبت تأمین‌کننده'}
      </Button>
      <div role="status" aria-busy={pending} className="min-w-0">
        {result?.kind === 'FOUND' ? (
          <div className="flex flex-col gap-2 rounded-md border border-border p-4">
            <p className="font-bold">رسید ثبت پروندهٔ تأمین‌کننده</p>
            <p>
              شناسهٔ تأمین‌کننده: <ReceiptIdentifier value={result.receipt.supplierId} />
            </p>
            <p>تاریخ ثبت: {formatJalaliDateLong(result.receipt.registeredAt)}</p>
            <p>وضعیت تأمین‌کننده: {supplierStatusLabel(result.receipt.supplierStatus)}</p>
            <p>این رسید به معنی تأیید صلاحیت نیست.</p>
          </div>
        ) : result?.kind === 'UNAVAILABLE' ? (
          <p>نتوانستیم رسید ثبت را تأیید کنیم. ممکن است پرونده ثبت شده باشد.</p>
        ) : null}
      </div>
      <p className="text-sm text-content-muted">
        با بررسی رسید، درخواست ثبت دوباره ارسال نمی‌شود.{' '}
        {typeof reference === 'string'
          ? 'برای رفع محدودیت ارسال، صفحه را تازه کنید و پروندهٔ سازمان خود را بررسی کنید.'
          : 'محدودیت ارسال همچنان برقرار است.'}{' '}
        تنها پس از روشن شدن نتیجه، اجازهٔ ارسال تازه را تأیید کنید.
      </p>
    </div>
  );
}

export function SuspensionReceiptLookup({
  supplierId,
  command,
  recoveryToken,
  csrfToken,
}: {
  supplierId: string;
  command: 'SUSPEND' | 'REINSTATE';
  recoveryToken: string;
  csrfToken: string;
}): ReactElement {
  const { result, pending, lookup } = useReceipt(csrfToken, (proof) =>
    readSupplierSuspension(supplierId, command, recoveryToken, proof),
  );

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Button
        type="button"
        className="sm:self-start"
        disabled={pending}
        onClick={() => void lookup()}
      >
        {pending
          ? 'در حال بررسی رسید…'
          : command === 'SUSPEND'
            ? 'بررسی رسید تعلیق'
            : 'بررسی رسید رفع تعلیق'}
      </Button>
      <div role="status" aria-busy={pending} className="min-w-0">
        {result?.kind === 'FOUND' ? (
          <div className="flex flex-col gap-2 rounded-md border border-border p-4">
            <p className="font-bold">
              {result.receipt.command === 'SUSPEND' ? 'رسید ثبت تعلیق' : 'رسید ثبت رفع تعلیق'}
            </p>
            <p>
              شناسهٔ دورهٔ تعلیق: <ReceiptIdentifier value={result.receipt.suspensionId} />
            </p>
            <p>زمان ثبت این درخواست: {formatJalaliDateTime(result.receipt.occurredAt)}</p>
            <p>
              وضعیت تأمین‌کننده هنگام بررسی رسید:{' '}
              {supplierStatusLabel(result.receipt.supplierStatus)}
            </p>
            <p>ممکن است وضعیت پس از این درخواست تغییر کرده باشد. این رسید مجوز ثبت سفارش نیست.</p>
          </div>
        ) : result?.kind === 'UNAVAILABLE' ? (
          <p>نتوانستیم رسید این درخواست را تأیید کنیم. ممکن است درخواست ثبت شده باشد.</p>
        ) : null}
      </div>
      <p className="text-sm text-content-muted">
        بررسی رسید، درخواست را دوباره ارسال نمی‌کند و محدودیت ارسال را برنمی‌دارد. صفحه را تازه کنید
        و پیش از تأیید اجازهٔ ارسال تازه، سابقهٔ تعلیق را در پرونده بررسی کنید.
      </p>
    </div>
  );
}

export function QualificationDecisionReceipt({
  supplierId,
  tag,
  csrfToken,
}: {
  supplierId: string;
  tag: string;
  csrfToken: string;
}): ReactElement {
  const { result, pending, lookup } = useReceipt(csrfToken, (proof) =>
    readQualificationDecision(supplierId, tag, proof),
  );
  const found = result?.kind === 'FOUND' ? result : null;
  return (
    <div className="flex min-w-0 flex-col gap-3" dir="rtl">
      <p>
        بررسی رسید، تصمیم را دوباره نمی‌فرستد و محدودیت ارسال را برنمی‌دارد. پس از خواندن پرونده،
        بررسی خود را جداگانه تأیید کنید.
      </p>
      <Button
        type="button"
        className="sm:self-start"
        disabled={pending}
        onClick={() => void lookup()}
      >
        {pending
          ? 'در حال بررسی رسید…'
          : result
            ? 'بررسی دوبارهٔ رسید تصمیم'
            : 'بررسی رسید تصمیم صلاحیت'}
      </Button>
      <div role="status" aria-busy={pending} className="flex min-w-0 flex-col gap-2">
        {found ? (
          <>
            <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border p-4">
              <p className="font-bold">رسید تصمیم شما برای درخواست اصلی</p>
              <p>
                شناسه درخواست اصلی: <ReceiptIdentifier value={found.receipt.id} />
              </p>
              <div className="flex flex-wrap items-baseline gap-2">
                <span>{supplierCapabilityLabel(found.receipt.capability)}</span>
                <StatusBadge
                  status={found.receipt.state}
                  label={qualificationStateLabel(found.receipt.state)}
                />
              </div>
              <p>تاریخ تصمیم: {formatJalaliDateLong(found.receipt.decidedAt)}</p>
              <p>وضعیت کنونی تأمین‌کننده: {supplierStatusLabel(found.receipt.supplierStatus)}</p>
              {found.receipt.state === 'APPROVED' ? (
                <p>
                  {found.receipt.current
                    ? 'این تأیید اکنون معتبر است.'
                    : 'این تأیید اکنون معتبر نیست.'}
                </p>
              ) : null}
            </div>
            {found.newer ? (
              <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border p-4">
                <p className="font-bold">آخرین درخواست همین صلاحیت</p>
                <p>رسید بالا مربوط به این درخواست تازه نیست.</p>
                <p>
                  شناسه درخواست تازه: <ReceiptIdentifier value={found.newer.id} />
                </p>
                <div className="flex flex-wrap items-baseline gap-2">
                  <StatusBadge
                    status={found.newer.state}
                    label={qualificationStateLabel(found.newer.state)}
                  />
                  <span>تاریخ ارسال: {formatJalaliDateLong(found.newer.submittedAt)}</span>
                </div>
              </div>
            ) : null}
          </>
        ) : !pending && result ? (
          <p>
            نتوانستیم رسید این تصمیم را تأیید کنیم. ممکن است تصمیم ثبت شده باشد. دوباره بررسی کنید.
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** Send only the immediate signed reference or the reloaded notice's read-only tag. */
export function QualificationReceiptLookup({
  supplierId,
  recoveryToken,
  csrfToken,
}: {
  supplierId: string;
  recoveryToken: SubmissionReference;
  csrfToken: string;
}): ReactElement {
  const { result, pending, lookup } = useReceipt(csrfToken, (proof) =>
    readQualificationSubmission(supplierId, recoveryToken, proof),
  );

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
            {result.receipt.state === 'SUBMITTED' ? (
              <p>درخواست در انتظار بررسی است. نیازی به ارسال دوباره نیست.</p>
            ) : result.receipt.state === 'REJECTED' ? (
              <p>دلیل رد درخواست را در پرونده بخوانید.</p>
            ) : null}
          </div>
        ) : !pending && result?.kind === 'UNAVAILABLE' ? (
          <p>
            نتوانستیم رسید این درخواست را تأیید کنیم. ممکن است درخواست ثبت شده باشد. تا روشن شدن
            نتیجه، درخواست را دوباره نفرستید و بررسی را تأیید نکنید. صفحه را تازه کنید و دوباره رسید
            را بررسی کنید.
          </p>
        ) : null}
      </div>
      <p className="text-sm text-content-muted">
        بررسی رسید، درخواست را دوباره نمی‌فرستد و محدودیت ارسال را برنمی‌دارد.
        {result?.kind === 'FOUND'
          ? ' برای رفع محدودیت ارسال، صفحه را تازه کنید، پرونده را دوباره بخوانید و بررسی خود را جداگانه تأیید کنید.'
          : null}
      </p>
    </div>
  );
}
