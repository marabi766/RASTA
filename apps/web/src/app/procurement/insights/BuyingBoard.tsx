'use client';
import { useId, useRef, useState, type JSX } from 'react';
import { ArrowLeft, Boxes, CalendarClock, Search } from 'lucide-react';
import Link from 'next/link';
import { aggregationStatusLabel } from '@/lib/labels';
import { formatJalaliDateTime } from '@/lib/format';
import type { BuyWindow } from '@/server/work-insights';
import { fa } from '../../activity-center/dates';
import s from '../../activity-center/workspace.module.css';

export function BuyingBoard({
  groups,
  now,
  entries,
}: {
  groups: BuyWindow[];
  now: number;
  entries: number;
}): JSX.Element {
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('closing');
  const searchId = useId();
  const searchLabelId = `${searchId}-label`;
  const searchInput = useRef<HTMLInputElement>(null);

  function resetFilters(): void {
    setSearch('');
    setStatus('');
    searchInput.current?.focus();
  }
  const states = [...new Set(groups.map((g) => g.status))];
  const rows = groups
    .filter(
      (g) =>
        (!status || status === g.status) &&
        (g.title + ' ' + g.product).toLowerCase().includes(search.trim().toLowerCase()),
    )
    .sort((a, b) => {
      if (sort === 'count') return b.needs - a.needs;
      if (sort === 'newest') return Date.parse(b.opened) - Date.parse(a.opened);
      return (
        Number(b.status === 'OPEN') - Number(a.status === 'OPEN') ||
        Date.parse(a.closes) - Date.parse(b.closes)
      );
    });
  const open = groups.filter((g) => g.status === 'OPEN');
  const upcoming = open
    .filter((g) => Date.parse(g.closes) >= now)
    .sort((a, b) => Date.parse(a.closes) - Date.parse(b.closes))[0];
  const ratio = groups.length ? Math.round((open.length * 100) / groups.length) : 0;
  const stats: [string, number][] = [
    ['نیاز ثبت‌شده', entries],
    ['کالای متمایز', new Set(groups.map((g) => g.product)).size],
    ['گروه باز', groups.filter((g) => g.status === 'OPEN').length],
    ['آماده استعلام', groups.filter((g) => g.status === 'READY').length],
  ];
  return (
    <div className={s.wrap}>
      <div className={s.metrics}>
        {stats.map(([label, value]) => (
          <div key={label}>
            <strong>{fa(value)}</strong>
            <span>{label}</span>
          </div>
        ))}
      </div>
      {groups.length > 0 && (
        <div className={s.flow}>
          <svg viewBox="0 0 120 120" aria-hidden="true">
            <circle cx="60" cy="60" r="48" stroke="var(--line)" strokeWidth="13" fill="none" />
            <circle
              cx="60"
              cy="60"
              r="48"
              stroke="currentColor"
              strokeWidth="13"
              pathLength="100"
              strokeDasharray={String(ratio) + ' 100'}
              fill="none"
            />
            <text
              transform="rotate(90 60 60)"
              x="60"
              y="67"
              textAnchor="middle"
              fill="currentColor"
              fontWeight="800"
              fontSize="22"
            >
              {fa(ratio)}٪
            </text>
          </svg>
          <div>
            <b>سهم گروه‌های باز</b>
            <p>
              {fa(open.length)} از {fa(groups.length)} گروه در وضعیت باز قرار دارد.
            </p>
          </div>
          {upcoming && (
            <div>
              <b>نزدیک‌ترین مهلت خرید</b>
              <p>{formatJalaliDateTime(upcoming.closes)}</p>
              <Link href={upcoming.href} prefetch={false}>
                {upcoming.title}
              </Link>
            </div>
          )}
        </div>
      )}
      <div className={s.content}>
        <div className={s.head}>
          <h2>گروه‌های خرید</h2>
          <span>{fa(rows.length)} گروه</span>
        </div>
        <div className={s.tabs}>
          <button aria-pressed={!status} onClick={() => setStatus('')}>
            همه
          </button>
          {states.map((k) => (
            <button key={k} aria-pressed={status === k} onClick={() => setStatus(k)}>
              {aggregationStatusLabel(k)} · {fa(groups.filter((g) => g.status === k).length)}
            </button>
          ))}
        </div>
        <div className={s.filters}>
          <label htmlFor={searchId}>
            <Search size={17} aria-hidden="true" />
            <span className="sr-only" id={searchLabelId}>
              جست‌وجوی گروه خرید
            </span>
            <input
              id={searchId}
              ref={searchInput}
              aria-labelledby={searchLabelId}
              placeholder="شرح نیاز یا شناسه کالا"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <select aria-label="ترتیب گروه‌ها" value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="closing">نزدیک‌ترین مهلت</option>
            <option value="newest">جدیدترین گروه</option>
            <option value="count">بیشترین تعداد نیاز</option>
          </select>
        </div>
        {rows.map((g) => (
          <article key={g.id} data-buy-window="" className={s.item}>
            <span className={s.icon}>
              <Boxes size={21} />
            </span>
            <div className={s.info}>
              <small>
                {aggregationStatusLabel(g.status)} · {fa(g.needs)} نیاز
              </small>
              <h3>{g.title}</h3>
              <p>
                مقدار تجمیع‌شده {fa(g.amount)} ·{' '}
                {g.threshold ? 'حدنصاب ' + fa(g.threshold) : 'بدون حدنصاب تعدادی'}
              </p>
              {g.threshold > 0 && (
                <progress
                  aria-label="پیشرفت تا حدنصاب"
                  max={g.threshold}
                  value={Math.min(g.amount, g.threshold)}
                />
              )}
              <p>
                <CalendarClock size={15} /> پایان مهلت {formatJalaliDateTime(g.closes)}{' '}
                {g.status === 'OPEN' && Date.parse(g.closes) < now ? ' · مهلت گذشته' : ''}
              </p>
            </div>
            <Link href={g.href} prefetch={false}>
              جزئیات <ArrowLeft size={16} />
            </Link>
          </article>
        ))}
        {groups.length === 0 && <p className={s.blank}>گروه خریدی برای نمایش وجود ندارد.</p>}
        {groups.length > 0 && rows.length === 0 && (
          <div className={s.blank}>
            <p>هیچ گروه خریدی با جست‌وجو و وضعیت انتخابی مطابقت ندارد.</p>
            <button type="button" className={s.more} onClick={resetFilters}>
              پاک کردن فیلترها
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
