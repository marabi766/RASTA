'use client';

import {
  Archive,
  ArrowLeft,
  Building2,
  FileText,
  FolderKanban,
  Handshake,
  Inbox,
  LayoutGrid,
  Package,
  Search,
  ShoppingCart,
  Tags,
  Truck,
} from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';

import { toPersianDigits } from '@/lib/format';
import { Alert, EmptyState, Identifier, Section } from '@/ui';

import { isCommercialRecord, MAX_SEARCH_LENGTH, searchEntries } from './match';
import type { SearchRecordCoverage, SearchResultEntry } from './records';

const GROUPS = [
  { id: 'module', title: 'بخش‌ها', Icon: LayoutGrid },
  { id: 'organization', title: 'سازمان‌ها', Icon: Building2 },
  { id: 'product', title: 'کالاها و خدمات', Icon: Package },
  { id: 'order', title: 'سفارش‌های خرید', Icon: ShoppingCart },
  { id: 'buyerRfq', title: 'استعلام‌های خرید', Icon: FileText },
  { id: 'supplierOrder', title: 'سفارش‌های دریافتی', Icon: Inbox },
  { id: 'sellerOffer', title: 'پیشنهادهای فروش سازمان', Icon: Tags },
  { id: 'supplier', title: 'تأمین‌کنندگان', Icon: Handshake },
  { id: 'asset', title: 'ماشین‌آلات', Icon: Truck },
  { id: 'project', title: 'پروژه‌ها', Icon: FolderKanban },
  { id: 'warehouse', title: 'انبارها', Icon: Archive },
] as const;

function searchPlaceholder(loaded: readonly SearchRecordCoverage[]): string {
  if (loaded.some(({ group }) => group === 'sellerOffer'))
    return 'مثلاً شناسهٔ پیشنهاد فروش، شناسهٔ سفارش یا کد کالا';
  if (loaded.some(({ group }) => group === 'order'))
    return 'مثلاً شناسهٔ سفارش خرید، نام یا کد کالا';
  if (loaded.some(({ group }) => group === 'product'))
    return 'مثلاً نام یا کد کالا، ماشین یا سازمان';
  if (loaded.some(({ group }) => group === 'supplier')) return 'مثلاً نام یا شناسهٔ تأمین‌کننده';
  return 'مثلاً نام یک ماشین، پروژه یا سازمان';
}

function ProductDemandLink({ entry }: { entry: SearchResultEntry }): React.JSX.Element | null {
  if (entry.group !== 'product' || !entry.demandHref) return null;
  return (
    <Link
      href={entry.demandHref}
      prefetch={false}
      className="inline-flex min-h-11 items-center self-start px-4 text-sm font-medium text-accent-on-surface underline underline-offset-4"
    >
      بررسی نیاز بدون تعهد خرید
      <span className="sr-only">
        {' '}
        برای <bdi>{entry.title}</bdi>
      </span>
    </Link>
  );
}

export function SearchPanel({
  entries,
  organizationsAvailable,
  recordCoverage = [],
}: {
  entries: readonly SearchResultEntry[];
  organizationsAvailable: boolean;
  recordCoverage?: readonly SearchRecordCoverage[];
}): React.JSX.Element {
  const [query, setQuery] = useState('');
  const results = searchEntries(entries, query);
  const unavailable = recordCoverage.filter(({ state }) => state === 'UNAVAILABLE');
  const loaded = recordCoverage.filter(({ state }) => state === 'READY');

  return (
    <>
      <div role="search" aria-label="جست‌وجوی بخش‌ها، سازمان‌ها و رکوردها">
        <label htmlFor="portal-search" className="relative block max-w-3xl">
          <span id="portal-search-label" className="mb-2 block text-sm font-bold text-content">
            نام بخش، سازمان یا شناسهٔ رکورد
          </span>
          <Search
            className="pointer-events-none absolute inset-s-4 bottom-4 size-5 text-content-muted"
            aria-hidden="true"
          />
          <input
            id="portal-search"
            aria-labelledby="portal-search-label"
            type="search"
            enterKeyHint="search"
            autoComplete="off"
            maxLength={MAX_SEARCH_LENGTH}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={searchPlaceholder(loaded)}
            className="w-full rounded-xl border border-border-strong bg-surface-raised py-3 ps-12 pe-4 text-base text-content placeholder:text-content-muted"
          />
        </label>
        <p className="mt-3 text-sm text-content-muted" aria-live="polite" aria-atomic="true">
          {query.trim() ? `${toPersianDigits(String(results.length))} نتیجه` : null}
        </p>
      </div>
      {!organizationsAvailable ? (
        <Alert tone="warning">
          فهرست سازمان‌ها بارگیری نشد. جست‌وجوی بخش‌ها همچنان در دسترس است.
        </Alert>
      ) : null}
      {unavailable.length > 0 ? (
        <Alert tone="warning">
          {unavailable.map(({ label }) => label).join('، ')} بارگیری نشد. جست‌وجو در منابع دیگر در
          دسترس است.
        </Alert>
      ) : null}
      {loaded.length > 0 ? (
        <div className="space-y-2 text-sm text-content-muted">
          <p>جست‌وجوی رکوردها به نخستین صفحه از هر فهرست محدود است.</p>
          <ul className="flex flex-wrap gap-x-4 gap-y-1">
            {loaded.map(({ group, label, href, count, limited }) => (
              <li key={group}>
                {results.some((entry) => entry.group === 'module' && entry.href === href) ? (
                  label
                ) : (
                  <Link
                    href={href}
                    prefetch={isCommercialRecord(group) ? false : null}
                    className="font-medium text-accent-on-surface underline underline-offset-4"
                  >
                    {label}
                  </Link>
                )}
                {' · '}
                {toPersianDigits(String(count))} رکورد{limited ? ' از فهرست' : ''}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {results.length === 0 ? (
        <EmptyState
          title="نتیجه‌ای پیدا نشد"
          description="نام یا شناسهٔ دیگری را امتحان کنید. برای رکوردهای بیشتر، فهرست همان بخش را باز کنید."
          icon={<Search className="size-8" />}
        />
      ) : (
        GROUPS.map(({ id, title, Icon }) => {
          const entries = results.filter((entry) => entry.group === id);
          return entries.length > 0 ? (
            <Section key={id} headingId={`search-group-${id}`} title={title}>
              <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {entries.map((entry) => (
                  <li key={entry.id} className="flex min-w-0 flex-col gap-1">
                    <Link
                      href={entry.href}
                      prefetch={isCommercialRecord(entry.group) ? false : null}
                      className="flex min-h-16 flex-1 items-center gap-3 rounded-xl border border-border px-4 py-3 hover:border-border-strong hover:bg-surface-sunken"
                    >
                      <Icon className="size-5 shrink-0 text-accent-on-surface" aria-hidden="true" />
                      <span className="min-w-0 flex-1 break-words">
                        <span className="block font-bold text-content" dir="auto">
                          {entry.title}
                        </span>
                        {entry.description ? (
                          <span className="block text-sm text-content-muted">
                            {entry.description}
                          </span>
                        ) : null}
                        {entry.identifier ? (
                          <span className="block break-all text-xs text-content-muted">
                            <Identifier>{entry.identifier}</Identifier>
                          </span>
                        ) : null}
                      </span>
                      <ArrowLeft
                        className="size-4 shrink-0 text-content-muted"
                        aria-hidden="true"
                      />
                    </Link>
                    <ProductDemandLink entry={entry} />
                  </li>
                ))}
              </ul>
            </Section>
          ) : null;
        })
      )}
    </>
  );
}
