'use client';

import { Building2, Clock3, Users } from 'lucide-react';
import { useId, useState } from 'react';

import { normalizePersianText, toPersianDigits, withoutBidiControls } from '@/lib/format';
import type { ProvinceSnapshot } from '@/server/province-overview';
import { Button, ButtonLink, controlClassName, IsolatedText, Section } from '@/ui';

import { YazdMap } from './YazdMap';

const PAGE_SIZE = 8;
type Office = ProvinceSnapshot['offices'][number];

function number(value: number): string {
  return toPersianDigits(String(value));
}

function gradeLabel(grade: number | null): string {
  return grade === null ? 'بدون درجه' : 'درجه ' + number(grade);
}

export function ProvinceBoard({
  data,
  compact = false,
}: {
  data: ProvinceSnapshot | null;
  compact?: boolean;
}): React.JSX.Element {
  return (
    <Section headingId="province-board" title="نمای دهیاری‌های استان" className="min-w-0">
      {data?.offices.length ? (
        <Distribution data={data} compact={compact} />
      ) : (
        <p className="text-sm text-content-muted">
          {data
            ? 'دهیاری با مشخصات این استان در فهرست پیدا نشد.'
            : 'فهرست کامل سازمان‌ها در دسترس نیست.'}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <ButtonLink href="/platform/organizations" tone="secondary">
          <Building2 size={18} aria-hidden /> همه سازمان‌ها {data && number(data.total)}
        </ButtonLink>
        {compact && (
          <ButtonLink href="/platform" tone="quiet">
            مدیریت سامانه
          </ButtonLink>
        )}
      </div>
    </Section>
  );
}

function Distribution({
  data,
  compact,
}: {
  data: ProvinceSnapshot;
  compact: boolean;
}): React.JSX.Element {
  const searchId = useId();
  const [showMap, setShowMap] = useState(false);
  const [byGrade, setByGrade] = useState(false);
  const [group, setGroup] = useState('');
  const [onlyPending, setOnlyPending] = useState(false);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);

  const label = (office: Office): string => (byGrade ? gradeLabel(office.grade) : office.county);
  const totals = new Map<string, number>();
  for (const office of data.offices) {
    const key = label(office);
    totals.set(key, (totals.get(key) ?? 0) + 1);
  }
  const groups = [...totals].sort((a, b) => b[1] - a[1]);
  const maximum = groups[0]?.[1] ?? 1;
  const counties = new Set(data.offices.map((office) => office.county));
  const query = normalizePersianText(withoutBidiControls(search));
  const pending = onlyPending && data.pending !== null;
  const filtered = data.offices.filter(
    (office) =>
      (!group || label(office) === group) &&
      (!pending || office.pending) &&
      [office.name, office.county, office.district].some((value) => value.includes(query)),
  );
  const pages = Math.ceil(filtered.length / PAGE_SIZE);
  const current = Math.max(0, Math.min(page, pages - 1));
  const rows = filtered.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE);

  function choose(key: string): void {
    setGroup(group === key ? '' : key);
    setPage(0);
  }

  function reset(): void {
    setSearch('');
    setGroup('');
    setOnlyPending(false);
    setPage(0);
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="font-semibold text-content">
          <strong className="text-2xl text-accent-on-surface">{number(data.offices.length)}</strong>{' '}
          دهیاری در {number(counties.size)} شهرستان
        </p>
        <div className="flex flex-wrap gap-1" role="group" aria-label="دسته‌بندی نمودار">
          {data.map === 'yazd' && !byGrade && (
            <Button
              type="button"
              tone="secondary"
              aria-pressed={showMap}
              onClick={() => setShowMap(!showMap)}
            >
              نقشه شهرستان‌ها
            </Button>
          )}
          {['شهرستان', 'درجه مصوب'].map((title, index) => {
            const grade = index === 1;
            return (
              <Button
                key={title}
                type="button"
                aria-pressed={byGrade === grade}
                tone={byGrade === grade ? 'primary' : 'quiet'}
                onClick={() => {
                  reset();
                  setByGrade(grade);
                }}
              >
                {title}
              </Button>
            );
          })}
        </div>
      </div>
      {data.map === 'yazd' && showMap && !byGrade && (
        <YazdMap counts={totals} selected={group} choose={choose} />
      )}
      <div role="group" aria-label="فیلتر دهیاری‌ها" className="flex gap-2 overflow-x-auto p-1">
        {groups.map(([key, count]) => (
          <button
            type="button"
            key={key}
            aria-pressed={group === key}
            aria-label={key + '، ' + number(count) + ' دهیاری'}
            onClick={() => choose(key)}
            className="flex min-w-20 shrink-0 grow flex-col items-center gap-1 rounded-md border border-border px-2 py-3 text-sm text-content hover:bg-surface-sunken focus-visible:outline-2 focus-visible:outline-focus aria-pressed:border-accent aria-pressed:bg-surface-sunken"
          >
            <span className="flex h-24 flex-col items-center justify-end gap-1 font-bold text-accent-on-surface">
              {number(count)}
              <svg aria-hidden width="28" height={Math.max(3, Math.round((68 * count) / maximum))}>
                <rect width="100%" height="100%" rx="3" fill="currentColor" />
              </svg>
            </span>
            <bdi className="whitespace-nowrap">{key}</bdi>
          </button>
        ))}
      </div>
      {data.pending === null ? (
        <p className="text-sm text-content-muted">وضعیت درخواست‌های عضویت در دسترس نیست.</p>
      ) : (
        <Button
          type="button"
          tone={pending ? 'primary' : 'secondary'}
          className="self-start"
          aria-pressed={pending}
          onClick={() => {
            reset();
            setOnlyPending(!pending);
          }}
        >
          <Clock3 size={18} aria-hidden /> درخواست‌های عضویت دهیاری‌ها در انتظار بررسی{' '}
          {number(data.pending)}
        </Button>
      )}
      {(!compact || group || pending || search) && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <span aria-live="polite" className="text-sm font-bold text-content">
              {group && <bdi>{group} · </bdi>}
              {number(filtered.length)} دهیاری
            </span>
            <label htmlFor={searchId} className="min-w-0 grow sm:max-w-sm">
              <span className="sr-only">جست‌وجوی دهیاری</span>
              <input
                id={searchId}
                aria-label="جست‌وجوی دهیاری"
                type="search"
                className={controlClassName}
                value={search}
                placeholder="نام دهیاری، بخش یا شهرستان"
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(0);
                }}
              />
            </label>
            {(group || pending || search) && (
              <Button type="button" tone="quiet" onClick={reset}>
                پاک کردن فیلترها
              </Button>
            )}
          </div>
          {!rows.length && (
            <p className="text-sm text-content-muted">دهیاری با این مشخصات پیدا نشد.</p>
          )}
          <ul className="divide-y divide-border" aria-label="فهرست دهیاری‌ها">
            {rows.map((office) => (
              <li
                key={office.id}
                className="grid items-center gap-2 py-3 text-sm text-content [overflow-wrap:anywhere] sm:grid-cols-2 lg:grid-cols-[2fr_1fr_2fr_auto]"
              >
                <div>
                  <strong>
                    <IsolatedText>{office.name}</IsolatedText>
                  </strong>
                  <p className="text-content-muted">
                    <bdi>{office.county}</bdi>
                    {office.district && (
                      <>
                        {' '}
                        / <bdi>{office.district}</bdi>
                      </>
                    )}
                  </p>
                </div>
                <span>{gradeLabel(office.grade)}</span>
                <span>
                  {office.pending === null
                    ? 'نامشخص'
                    : office.pending
                      ? number(office.pending) + ' درخواست در انتظار بررسی'
                      : 'بدون درخواست در انتظار بررسی'}
                </span>
                <ButtonLink
                  href={'/platform/organizations/' + encodeURIComponent(office.id) + '/members'}
                  aria-label={'اعضای ' + office.name}
                  tone="quiet"
                >
                  <Users size={16} aria-hidden /> اعضا
                </ButtonLink>
              </li>
            ))}
          </ul>
          {pages > 1 && (
            <nav
              aria-label="صفحه‌بندی دهیاری‌ها"
              className="flex flex-wrap items-center justify-center gap-2 text-sm text-content"
            >
              <Button
                type="button"
                tone="secondary"
                disabled={!current}
                onClick={() => setPage(current - 1)}
              >
                صفحه قبل
              </Button>
              <span aria-live="polite">
                {number(current + 1)} از {number(pages)}
              </span>
              <Button
                type="button"
                tone="secondary"
                disabled={current + 1 === pages}
                onClick={() => setPage(current + 1)}
              >
                صفحه بعد
              </Button>
            </nav>
          )}
        </>
      )}
    </>
  );
}
