'use client';

import { unstable_rethrow } from 'next/navigation';
import { useState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Button } from '@/ui/action/Button';
import { type IssuanceRevocationsActionResult, submitIssuanceRevocations } from './actions';
import { IssuanceLookup } from './IssuanceLookup';
import { useIssuanceRefreshPending } from './IssuanceRefresh';
import { points } from './PurchasePointsOverview';

const lists = [
  {
    view: 'outcomes',
    id: 'issuance-outcomes',
    title: 'همهٔ نتایج صدور بیمه‌نامه',
    description:
      'امتیازهای باقی‌مانده و ابطال‌های پیش و پس از ثبت امتیاز را یکجا ببینید. این امتیازها آزمایشی‌اند و قابل خرج یا تبدیل به اعتبار نیستند.',
    open: 'نمایش همهٔ نتایج صدور',
    empty: 'برای شما نتیجه‌ای از صدور بیمه‌نامه ثبت نشده است.',
  },
  {
    view: 'all',
    id: 'issuance-revoked-outcomes',
    title: 'همهٔ ابطال‌های صدور بیمه‌نامه',
    description:
      'ابطال‌های پیش و پس از ثبت امتیاز را یکجا ببینید. این امتیازها آزمایشی‌اند و قابل خرج یا تبدیل به اعتبار نیستند.',
    open: 'نمایش همهٔ ابطال‌های صدور',
    empty: 'برای شما ابطال صدوری ثبت نشده است.',
  },
  {
    view: 'preAward',
    id: 'issuance-revocations',
    title: 'ابطال‌های پیش از ثبت امتیاز صدور',
    description:
      'در این نوع ابطال امتیازی اضافه نمی‌شود. اصلاح امتیاز فقط برای صدوری است که پیش‌تر امتیاز گرفته است.',
    open: 'نمایش ابطال‌ها بدون شناسهٔ صدور',
    empty: 'برای شما ابطالی پیش از ثبت امتیاز صدور ثبت نشده است.',
  },
] as const;
type List = (typeof lists)[number];
type Position = { token: string; offset: number };
type Result = IssuanceRevocationsActionResult | { kind: 'loading' };
type View = { list: List; pages: Position[]; result: Result };

function canRetry(result: IssuanceRevocationsActionResult): boolean {
  return (
    result.kind === 'unavailable' ||
    result.kind === 'malformed' ||
    (result.kind === 'REFUSED' && result.reason === 'SESSION_UNAVAILABLE')
  );
}

export function IssuanceRevocations({
  csrf,
  submission,
  scope,
}: {
  csrf: string;
  submission: string;
  scope: string;
}): React.JSX.Element | null {
  // Keep only sealed positions for previous pages. Always reread their rows from the owner.
  const [view, setView] = useState<View | null>(null);
  const allIssuances = view?.list.view === 'outcomes';
  const label = allIssuances ? 'نتایج صدور' : 'ابطال‌ها';
  const messages = {
    forbidden: `دسترسی به فهرست ${label} تأیید نشد. صفحهٔ پاداش‌ها را دوباره باز کنید.`,
    stale: `این صفحه از فهرست ${label} دیگر معتبر نیست. از صفحهٔ اول شروع کنید.`,
    unavailable: `دریافت فهرست ${label} ممکن نشد. کمی بعد دوباره تلاش کنید.`,
    malformed: `پاسخ فهرست ${label} معتبر نبود. کمی بعد دوباره تلاش کنید.`,
  };
  const pages = view?.pages ?? [];
  const result = view?.result;
  const refreshing = useIssuanceRefreshPending();
  const loading = result?.kind === 'loading';

  function rowFailure(failure: Exclude<IssuanceRevocationsActionResult, { kind: 'found' }>): void {
    // A row's recheck can finish after this page has been closed or replaced.
    setView((current) =>
      current && current === view
        ? { list: current.list, pages: canRetry(failure) ? pages : [], result: failure }
        : current,
    );
  }

  async function load(positions: Position[], list = view?.list): Promise<void> {
    if (!list || refreshing || loading) return;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    form.set('issuanceScope', scope);
    if (list.view !== 'preAward') form.set('revocationView', list.view);
    const position = positions.at(-1);
    if (position) form.set('revocationPage', position.token);
    setView({ list, pages: positions, result: { kind: 'loading' } });
    try {
      const response = await submitIssuanceRevocations(form);
      const keepPositions = response.kind === 'found' || canRetry(response);
      setView({ list, pages: keepPositions ? positions : [], result: response });
    } catch (error) {
      unstable_rethrow(error);
      setView({ list, pages: positions, result: { kind: 'unavailable' } });
    }
  }

  if (refreshing) return null;
  const offset = pages.at(-1)?.offset ?? 0;
  const next =
    result?.kind === 'found' && result.nextPage
      ? { token: result.nextPage, offset: offset + result.revocations.length }
      : null;
  const previous = pages.length > 0 && (
    <Button type="button" tone="secondary" onClick={() => void load(pages.slice(0, -1))}>
      صفحهٔ قبلی {label}
    </Button>
  );
  const list =
    !view || !result ? null : result.kind === 'loading' ? (
      <p role="status">در حال دریافت فهرست {label}…</p>
    ) : result.kind === 'found' ? (
      <>
        <p role="status">
          {result.revocations.length
            ? `صفحهٔ ${points(pages.length + 1)} از فهرست ${label}`
            : view.list.empty}
        </p>
        {result.revocations.length > 0 && (
          <ol className="space-y-2">
            {result.revocations.map(({ recheckRef, outcome }, index) => {
              const number = points(offset + index + 1);
              return (
                <li key={recheckRef} className="space-y-2 rounded-lg bg-surface-base p-3">
                  <IssuanceLookup
                    csrf={csrf}
                    submission={submission}
                    row={{
                      number,
                      recheckRef,
                      ...(allIssuances &&
                        outcome &&
                        'compensationPoints' in outcome && {
                          compensationPoints: outcome.compensationPoints,
                        }),
                      listing: { allIssuances, outcome, onFailure: rowFailure },
                    }}
                  />
                </li>
              );
            })}
          </ol>
        )}
        <div className="flex flex-wrap gap-2">
          {previous}
          {next && (
            <Button type="button" tone="secondary" onClick={() => void load([...pages, next])}>
              صفحهٔ بعدی {label}
            </Button>
          )}
          <Button type="button" tone="quiet" onClick={() => void load(pages)}>
            به‌روزرسانی فهرست {label}
          </Button>
          <Button type="button" tone="quiet" onClick={() => setView(null)}>
            بستن فهرست {label}
          </Button>
        </div>
      </>
    ) : (
      <>
        <p role="alert">
          {result.kind === 'REFUSED'
            ? SESSION_REFUSAL_MESSAGES[result.reason]
            : messages[result.kind]}
        </p>
        {canRetry(result) && (
          <div className="flex flex-wrap gap-2">
            <Button type="button" tone="secondary" onClick={() => void load(pages)}>
              دریافت دوبارهٔ فهرست {label}
            </Button>
            {previous}
          </div>
        )}
        {result.kind === 'stale' && (
          <Button type="button" tone="secondary" onClick={() => void load([])}>
            صفحهٔ اول {label}
          </Button>
        )}
        {(canRetry(result) || result.kind === 'stale') && (
          <Button type="button" tone="quiet" onClick={() => setView(null)}>
            بستن فهرست {label}
          </Button>
        )}
      </>
    );
  return (
    <div dir="rtl" className="space-y-3 rounded-lg bg-surface-sunken p-4">
      {lists.map((option) =>
        view && view.list.view !== option.view ? null : (
          <div
            key={option.view}
            role="region"
            aria-labelledby={option.id}
            dir="rtl"
            className="space-y-3"
          >
            <h3 id={option.id} className="font-bold">
              {option.title}
            </h3>
            <p className="text-sm text-content-muted">{option.description}</p>
            {view ? (
              list
            ) : (
              <Button type="button" tone="secondary" onClick={() => void load([], option)}>
                {option.open}
              </Button>
            )}
          </div>
        ),
      )}
    </div>
  );
}
