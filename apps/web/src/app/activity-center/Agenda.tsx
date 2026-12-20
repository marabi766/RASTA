'use client';

import { useState } from 'react';

import { toPersianDigits } from '@/lib/format';
import {
  canonicalDateInput,
  displayJalaliInput,
  jalaliDaysInMonth,
  JALALI_MONTHS,
} from '@/lib/format/jalali-input';
import { contextHref } from '@/lib/page-context';
import { Button, ButtonLink, IsolatedText, Section } from '@/ui';

export interface AgendaItem {
  key: string;
  title: string;
  body: string;
  date: string;
  stamp: string;
  unread?: boolean;
  priority?: boolean;
  count?: number;
  detail?: { href: string; label: React.ReactNode };
  action?: React.ReactNode;
}

export type JalaliDay = [number, number, number];
const WEEK = ['ش', 'ی', 'د', 'س', 'چ', 'پ', 'ج'];
const PAGE_SIZE = 12;
const fa = (n: number): string => toPersianDigits(String(n));

function monthStart(year: number, month: number): number | null {
  const iso = canonicalDateInput(displayJalaliInput(year, month, 1), false);
  if (!iso) return null;
  return (new Date(iso + 'T12:00:00Z').getUTCDay() + 1) % WEEK.length;
}

export function Agenda({
  context,
  items,
  personal,
  calendar,
  today,
  initialDate,
  unreadOnly = false,
}: {
  context: string;
  items: AgendaItem[];
  personal: boolean;
  calendar: boolean;
  today: JalaliDay;
  initialDate?: JalaliDay;
  unreadOnly?: boolean;
}): React.JSX.Element {
  const [[year, month, day], setDate] = useState<JalaliDay>(initialDate ?? [today[0], today[1], 0]);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const counts = new Map<string, number>();
  for (const { date, count = 1 } of items) counts.set(date, (counts.get(date) ?? 0) + count);
  const previous: JalaliDay = month === 1 ? [year - 1, 12, 0] : [year, month - 1, 0];
  const next: JalaliDay = month === 12 ? [year + 1, 1, 0] : [year, month + 1, 0];
  const monthLabel = JALALI_MONTHS[month - 1] + ' ' + fa(year);
  const selected = displayJalaliInput(year, month, day || 1);
  const visible = calendar
    ? items.filter((item) =>
        day ? item.date === selected : item.date.startsWith(selected.slice(0, -2)),
      )
    : items;
  const date = (day ? [year, month, day] : [year, month])
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, '0'))
    .join('-');

  function select(value: JalaliDay): void {
    setDate(value);
    setLimit(PAGE_SIZE);
  }

  return (
    <div dir="rtl" className={calendar ? 'grid items-start gap-5 lg:grid-cols-2' : undefined}>
      {calendar && (
        <Section headingId="calendar-month" title={monthLabel} className="min-w-0">
          <div className="flex flex-wrap justify-between gap-2">
            <Button
              type="button"
              tone="secondary"
              disabled={monthStart(previous[0], previous[1]) === null}
              onClick={() => select(previous)}
            >
              ماه قبل
            </Button>
            <Button type="button" tone="quiet" onClick={() => select(today)}>
              امروز
            </Button>
            <Button
              type="button"
              tone="secondary"
              disabled={monthStart(next[0], next[1]) === null}
              onClick={() => select(next)}
            >
              ماه بعد
            </Button>
          </div>
          <div className="grid grid-cols-7 gap-1 text-center">
            {WEEK.map((label) => (
              <span className="text-sm text-content-muted" key={label}>
                {label}
              </span>
            ))}
            {Array.from({ length: jalaliDaysInMonth(year, month) }, (_, index) => {
              const n = index + 1;
              const date = displayJalaliInput(year, month, n);
              const count = counts.get(date) ?? 0;
              return (
                <button
                  type="button"
                  key={date}
                  style={
                    index === 0
                      ? { gridColumnStart: (monthStart(year, month) ?? 0) + 1 }
                      : undefined
                  }
                  aria-pressed={day === n}
                  aria-current={date === displayJalaliInput(...today) ? 'date' : undefined}
                  aria-label={fa(n) + ' ' + monthLabel + '، ' + fa(count) + ' مورد'}
                  className="flex min-h-14 flex-col items-center justify-center rounded-lg border border-current/15 hover:bg-current/5 aria-pressed:ring-2 aria-pressed:text-accent-on-surface aria-[current=date]:font-bold"
                  onClick={() => select([year, month, day === n ? 0 : n])}
                >
                  {fa(n)}
                  {count > 0 && (
                    <span className="text-xs font-bold text-accent-on-surface">• {fa(count)}</span>
                  )}
                </button>
              );
            })}
          </div>
          <Button
            type="button"
            tone="quiet"
            aria-pressed={!day}
            onClick={() => select([year, month, 0])}
          >
            کل ماه
          </Button>
        </Section>
      )}
      <Section
        headingId="agenda"
        className="min-w-0"
        title={
          calendar
            ? (day ? fa(day) + ' ' : '') + monthLabel
            : personal
              ? 'اعلان‌های من'
              : 'درخواست‌های ثبت‌نام'
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span aria-live="polite">
            {fa(visible.reduce((sum, item) => sum + (item.count ?? 1), 0))} مورد
          </span>
          {personal && calendar && (
            <ButtonLink
              tone="secondary"
              href={contextHref(context, '/calendar', {
                date,
                state: unreadOnly ? undefined : 'UNREAD',
              })}
            >
              {unreadOnly ? 'همهٔ اعلان‌ها' : 'فقط خوانده‌نشده‌ها'}
            </ButtonLink>
          )}
        </div>
        {!visible.length && <p className="text-content-muted">موردی برای نمایش وجود ندارد.</p>}
        {visible.slice(0, limit).map((item) => (
          <article
            key={item.key}
            className="grid gap-2 border-t border-current/15 py-3 [overflow-wrap:anywhere]"
          >
            <div className="flex flex-wrap gap-3 text-sm text-content-muted">
              <bdi dir="ltr">{item.stamp}</bdi>
              {item.unread && <strong className="text-accent-on-surface">خوانده‌نشده</strong>}
              {item.priority && <strong>مهم</strong>}
            </div>
            <h3 className="font-bold">
              <IsolatedText>{item.title}</IsolatedText>
            </h3>
            <p className="whitespace-pre-line">
              <IsolatedText>{item.body}</IsolatedText>
            </p>
            {(item.detail || item.action) && (
              <div className="flex flex-wrap items-center gap-2">
                {item.detail && (
                  <ButtonLink href={item.detail.href} tone="secondary" referrerPolicy="no-referrer">
                    {item.detail.label}
                  </ButtonLink>
                )}
                {item.action}
              </div>
            )}
          </article>
        ))}
        {visible.length > limit && (
          <Button type="button" tone="secondary" onClick={() => setLimit(limit + PAGE_SIZE)}>
            نمایش بیشتر
          </Button>
        )}
      </Section>
    </div>
  );
}
