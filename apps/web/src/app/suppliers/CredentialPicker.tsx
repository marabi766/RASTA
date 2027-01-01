import { useRouter } from 'next/navigation';
import { useState, useTransition, type ReactNode } from 'react';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { formatJalaliDateLong, toPersianDigits } from '@/lib/format';
import {
  EVIDENCE_ID_PREFIX,
  EVIDENCE_LABEL_PREFIX,
  MAX_DOCUMENT_ID_LENGTH,
  MAX_EVIDENCE_ITEMS,
  MAX_EVIDENCE_LABEL_LENGTH,
  type EvidenceRowValues,
} from '@/lib/supplier-commands';
import type { SupplierCapability } from '@/lib/supplier-fields';
import type {
  SupplierCredentialOption,
  SupplierCredentialOptionsResult,
} from '@/server/supplier-credential-options';
import { Alert, Button, Field, Identifier, IsolatedText, controlClassName } from '@/ui';

import { readMoreSupplierCredentials } from './supplier-actions';

export interface CredentialPicker {
  readonly supplierId: string;
  readonly context: string;
  readonly href: string;
  readonly links: readonly { readonly capability: SupplierCapability; readonly href: string }[];
  readonly capability?: SupplierCapability;
  readonly result: SupplierCredentialOptionsResult | null;
}

interface CredentialView {
  /** A null target refreshes the URL that supplied this scope. */
  readonly href: string | null;
  readonly result: SupplierCredentialOptionsResult | null;
  readonly interrupted: boolean;
  readonly resumed?: boolean;
}

const PAGE_SIZE = 5;
const EMPTY_ROW: EvidenceRowValues = { documentId: '', label: '' };

type Refusal = 'INVALID_QUERY' | 'FORBIDDEN' | 'SUSPENDED';
type Resume = (showPage: (page: number) => void) => void;

interface CredentialPages {
  readonly picker?: CredentialView;
  readonly reading: boolean;
  readonly resume?: Resume;
  readonly refusal?: Refusal;
  readonly interruptedCursor?: string;
}

// Keep the list in the scoped qualification editor, including during review.
// Only the interrupted position can travel with a draft across a refresh.
export function useCredentialPages(
  picker: CredentialPicker | undefined,
  identity: { csrfToken: string; baseline: string },
  capability: string,
  correction?: { readonly interruptedCursor?: string },
): CredentialPages {
  const [chain, setChain] = useState<{
    capability: string;
    continued?: SupplierCredentialOptionsResult | null;
    interruptedCursor?: string;
    resumed?: boolean;
  }>({ capability, interruptedCursor: correction?.interruptedCursor });
  const [reading, startRead] = useTransition();
  // Even switching back to the original capability requires a new first window.
  if (chain.capability !== capability) {
    setChain({ capability, continued: null });
    return { reading };
  }
  if (!picker) return { reading };
  const link = picker.links.find((item) => item.capability === capability);
  if (capability && !link) return { reading };
  const { continued } = chain;
  if (continued && continued.kind !== 'OK' && continued.kind !== 'UNAVAILABLE') {
    return { reading, refusal: continued.kind };
  }
  const loaded = picker.result !== null && picker.capability === link?.capability;
  const result = continued !== undefined ? continued : loaded ? picker.result : null;
  const interrupted = chain.interruptedCursor !== undefined;
  const current = {
    reading,
    picker: {
      href: loaded ? null : (link?.href ?? picker.href),
      result,
      interrupted,
      resumed: chain.resumed,
    },
  };
  if (result?.kind === 'UNAVAILABLE')
    return { ...current, interruptedCursor: chain.interruptedCursor };
  if (result?.kind !== 'OK' || !result.data.truncated || !result.data.nextCursor) return current;
  const { items, nextCursor } = result.data;
  const cursor = chain.interruptedCursor ?? nextCursor;
  const { supplierId } = picker;

  function setContinued(next: SupplierCredentialOptionsResult): void {
    // A fresh first window already provides the first continuation. For deeper
    // reads retry the signed cursor directly, even after a filtered-empty window.
    const retry =
      correction !== undefined &&
      next.kind === 'UNAVAILABLE' &&
      (continued?.kind === 'OK' || interrupted);
    setChain((active) =>
      active === chain
        ? {
            capability,
            continued: next,
            interruptedCursor: retry ? cursor : undefined,
            resumed: next.kind === 'OK' && (chain.resumed || interrupted),
          }
        : active,
    );
  }

  function resume(showPage: (page: number) => void): void {
    if (reading) return;
    startRead(async () => {
      const proof = new FormData();
      proof.set(CSRF_FIELD, identity.csrfToken);
      proof.set(BASELINE_FIELD, identity.baseline);
      let next: SupplierCredentialOptionsResult;
      try {
        next = await readMoreSupplierCredentials(supplierId, cursor, proof, link?.capability);
      } catch {
        next = { kind: 'UNAVAILABLE' };
      }
      if (next.kind !== 'OK') {
        setContinued(next);
        return;
      }
      if (next.data.nextCursor === cursor || next.data.nextCursor === nextCursor) {
        setContinued({ kind: 'INVALID_QUERY' });
        return;
      }
      const merged = new Map(items.map((item) => [item.documentId, item]));
      for (const item of next.data.items) {
        if (!merged.has(item.documentId)) merged.set(item.documentId, item);
      }
      setContinued({ kind: 'OK', data: { ...next.data, items: [...merged.values()] } });
      if (merged.size > items.length) showPage(Math.floor(items.length / PAGE_SIZE));
    });
  }

  return { ...current, resume };
}

export function CredentialRefusal({ reason }: { reason: Refusal }): ReactNode {
  const router = useRouter();
  return (
    <div dir="rtl" className="flex flex-col items-start gap-3">
      <Alert tone="warning">
        {reason === 'INVALID_QUERY'
          ? 'ادامه فهرست اسناد دیگر معتبر نیست.'
          : reason === 'SUSPENDED'
            ? 'تأمین‌کننده تعلیق شده است.'
            : 'دسترسی به اسناد این تأمین‌کننده دیگر مجاز نیست.'}{' '}
        درخواستی ارسال نشد. پرونده را دوباره دریافت کنید.
      </Alert>
      <Button type="button" tone="secondary" onClick={() => router.refresh()}>
        دریافت دوباره پرونده
      </Button>
    </div>
  );
}

export function CredentialName({ option }: { option?: SupplierCredentialOption }): ReactNode {
  if (!option) return null;
  return (
    <span className="flex min-w-0 flex-wrap gap-2 text-sm [overflow-wrap:anywhere]">
      <IsolatedText>{option.filename}</IsolatedText>
      <time className="text-content-muted" dateTime={option.createdAt}>
        {formatJalaliDateLong(option.createdAt)}
      </time>
    </span>
  );
}

interface ReadControls {
  readonly disabled: boolean;
  readonly reading: boolean;
  readonly resume?: Resume;
  readonly focusResult?: (node: HTMLDivElement | null) => void;
  readonly request: (navigate: () => void) => void;
}

function CredentialList({
  picker,
  documents,
  previous,
  selected,
  choose,
  disabled,
  reading,
  resume,
  focusResult,
  request,
}: ReadControls & {
  picker: CredentialView;
  documents: readonly SupplierCredentialOption[];
  previous: readonly string[];
  selected: readonly string[];
  choose: (documentId: string) => void;
}): ReactNode {
  const router = useRouter();
  const [page, setPage] = useState(0);
  const pages = Math.ceil(documents.length / PAGE_SIZE);
  const { result } = picker;
  const start = page * PAGE_SIZE;
  const full = selected.length >= MAX_EVIDENCE_ITEMS;

  function read(): void {
    request(() => {
      if (picker.href !== null) router.replace(picker.href, { scroll: false });
      else router.refresh();
    });
  }

  return (
    <div
      className="flex min-w-0 flex-col gap-3 rounded-md border border-border p-3 text-sm"
      aria-busy={reading}
    >
      <div>
        <Button type="button" tone="secondary" disabled={disabled} onClick={read}>
          {result ? 'به‌روزرسانی فهرست اسناد' : 'نمایش اسناد من'}
        </Button>
      </div>
      <div ref={focusResult} role="status" tabIndex={-1} className="text-content-muted">
        {reading ? (
          'در حال دریافت فهرست اسناد…'
        ) : result === null ? (
          'از میان اسناد صلاحیت سازمان خود انتخاب کنید یا شناسه را دستی وارد کنید.'
        ) : result.kind === 'FORBIDDEN' ? (
          'دسترسی به فهرست اسناد برای شما مجاز نیست.'
        ) : result.kind === 'SUSPENDED' ? (
          'در زمان تعلیق تأمین‌کننده، فهرست اسناد در دسترس نیست.'
        ) : result.kind === 'UNAVAILABLE' && picker.interrupted ? (
          'دریافت فهرست اسناد ممکن نشد. برای ادامه از محل توقف، فهرست اسناد را به‌روز کنید.'
        ) : result.kind !== 'OK' ? (
          'دریافت فهرست اسناد ممکن نشد. دوباره تلاش کنید یا شناسه را دستی وارد کنید.'
        ) : (
          <>
            {documents.length === 0 ? (
              <p>در فهرست دریافت‌شده سند قابل انتخابی پیدا نشد.</p>
            ) : (
              <p>
                {toPersianDigits(String(documents.length))} سند در فهرست. انتخاب سند به معنی تأیید
                محتوای آن نیست.
              </p>
            )}
            {picker.interrupted && resume ? (
              <p>
                برای ادامه از محل توقف، «دریافت اسناد بیشتر» را بزنید. برای شروع از ابتدا، فهرست را
                دوباره به‌روز کنید.
              </p>
            ) : result.data.truncated ? (
              <p>
                فهرست کامل نیست.{' '}
                {resume
                  ? 'برای دیدن ادامه فهرست، «دریافت اسناد بیشتر» را بزنید.'
                  : 'اگر سند خود را نمی‌بینید، شناسه را دستی وارد کنید.'}
              </p>
            ) : null}
            {picker.resumed ? (
              <p>
                جست‌وجو از محل توقف ادامه یافت. برای دیدن اسناد بخش‌های قبلی، فهرست را به‌روز کنید.
              </p>
            ) : null}
            {full ? <p>برای انتخاب سند دیگر، ابتدا یک ردیف را خالی کنید.</p> : null}
          </>
        )}
      </div>
      {documents.length > 0 ? (
        <ul aria-label="اسناد صلاحیت" className="flex min-w-0 flex-col gap-3">
          {documents.slice(start, start + PAGE_SIZE).map((option) => {
            const { documentId, filename } = option;
            const rejected = previous.includes(documentId);
            const chosen = selected.includes(documentId);
            return (
              <li
                key={documentId}
                className="flex min-w-0 flex-col gap-2 border-t border-border pt-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <CredentialName option={option} />
                  <Identifier>{documentId}</Identifier>
                </div>
                {rejected ? (
                  <span className="text-content-muted">
                    در درخواست ردشده این دسته استفاده شده است.
                  </span>
                ) : (
                  <Button
                    type="button"
                    tone={chosen ? 'quiet' : 'secondary'}
                    className="shrink-0"
                    disabled={disabled || (full && !chosen)}
                    aria-disabled={chosen || undefined}
                    aria-label={`${chosen ? 'انتخاب شده' : 'انتخاب سند'} ${filename}، ${documentId}`}
                    onClick={chosen ? undefined : () => choose(documentId)}
                  >
                    {chosen ? 'انتخاب شده' : 'انتخاب سند'}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {pages > 1 ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            type="button"
            tone="quiet"
            disabled={disabled || page === 0}
            onClick={() => setPage(page - 1)}
          >
            اسناد قبلی
          </Button>
          <span aria-live="polite">{toPersianDigits(`صفحه ${page + 1} از ${pages}`)}</span>
          <Button
            type="button"
            tone="quiet"
            disabled={disabled || page + 1 >= pages}
            onClick={() => setPage(page + 1)}
          >
            اسناد بعدی
          </Button>
        </div>
      ) : null}
      {resume ? (
        <div>
          <Button
            type="button"
            tone="secondary"
            disabled={disabled}
            onClick={() => resume(setPage)}
          >
            دریافت اسناد بیشتر
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function EvidenceFields({
  picker,
  initial,
  rows,
  addRow,
  previous,
  error,
  ...controls
}: ReadControls & {
  picker?: CredentialView;
  initial: readonly EvidenceRowValues[];
  rows: number;
  addRow: () => void;
  previous?: readonly string[];
  error?: string;
}): ReactNode {
  const [evidence, setEvidence] = useState(initial);
  const documents =
    !controls.reading && picker?.result?.kind === 'OK' ? picker.result.data.items : [];
  const entries = Array.from({ length: rows }, (_, index) => evidence[index] ?? EMPTY_ROW);
  const empty = entries.findIndex(({ documentId, label }) => !documentId && !label);
  const selected = entries
    .filter(({ documentId, label }) => documentId || label)
    .map(({ documentId }) => documentId.trim());

  function update(index: number, entry: EvidenceRowValues): void {
    const next = [...entries];
    next[index] = entry;
    setEvidence(next);
  }

  function choose(documentId: string): void {
    if (controls.disabled || previous?.includes(documentId) || selected.includes(documentId))
      return;
    // Never replace a partial manual entry, including one with only a label.
    if (empty === -1) {
      if (rows >= MAX_EVIDENCE_ITEMS) return;
      addRow();
    }
    update(empty === -1 ? rows : empty, { documentId, label: '' });
  }

  return (
    <fieldset dir="rtl" className="flex min-w-0 flex-col gap-3" disabled={controls.disabled}>
      <legend className="text-sm font-medium">
        {previous ? 'سند تازه (الزامی)' : 'سند پیوست (اختیاری)'}
      </legend>
      <p className="text-xs text-content-muted">
        فقط شناسه سند در سرویس اسناد را بنویسید؛ این صفحه سند را نمی‌گشاید.{' '}
        {previous
          ? 'دست‌کم یک سند تازه وارد کنید.'
          : 'هیچ سندی اجباری نیست و بازبین تصمیم می‌گیرد چه چیزی کافی است.'}{' '}
        حداکثر {toPersianDigits(String(MAX_EVIDENCE_ITEMS))} سند.
      </p>
      {picker ? (
        <CredentialList
          key={picker.href}
          {...controls}
          picker={picker}
          documents={documents}
          previous={previous ?? []}
          selected={selected}
          choose={choose}
        />
      ) : null}
      {entries.map((row, index) => (
        <div key={index} className="flex min-w-0 flex-col gap-2">
          <CredentialName
            option={documents.find((item) => item.documentId === row.documentId.trim())}
          />
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <Field label={`شناسه سند ${index + 1}`}>
              {(control) => (
                <input
                  {...control}
                  name={`${EVIDENCE_ID_PREFIX}${index}`}
                  value={row.documentId}
                  onChange={(event) =>
                    update(index, { ...row, documentId: event.currentTarget.value })
                  }
                  maxLength={MAX_DOCUMENT_ID_LENGTH}
                  dir="ltr"
                  className={controlClassName}
                />
              )}
            </Field>
            <Field label={`برچسب سند ${index + 1}`}>
              {(control) => (
                <input
                  {...control}
                  name={`${EVIDENCE_LABEL_PREFIX}${index}`}
                  value={row.label}
                  onChange={(event) => update(index, { ...row, label: event.currentTarget.value })}
                  maxLength={MAX_EVIDENCE_LABEL_LENGTH}
                  className={controlClassName}
                />
              )}
            </Field>
          </div>
          {row.documentId || row.label ? (
            <div>
              <Button type="button" tone="quiet" onClick={() => update(index, EMPTY_ROW)}>
                حذف سند {toPersianDigits(String(index + 1))}
              </Button>
            </div>
          ) : null}
        </div>
      ))}
      {error ? (
        <p role="alert" className="text-xs text-danger-text">
          {error}
        </p>
      ) : null}
      {rows < MAX_EVIDENCE_ITEMS ? (
        <div>
          <Button type="button" tone="quiet" onClick={addRow}>
            افزودن سند
          </Button>
        </div>
      ) : null}
    </fieldset>
  );
}
