'use client';

import { unstable_rethrow } from 'next/navigation';
import { useState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES, type SessionRefusal } from '@/lib/session-refusal';
import { Button } from '@/ui/action/Button';
import { type IssuanceRevocationsActionResult, submitIssuanceRevocations } from './actions';
import { IssuanceLookup } from './IssuanceLookup';
import { useIssuanceRefreshPending } from './IssuanceRefresh';
import { points } from './PurchasePointsOverview';

type Position = { token: string; offset: number };
type Result = IssuanceRevocationsActionResult | { kind: 'loading' };

const messages = {
  forbidden: 'دسترسی به فهرست ابطال‌ها تأیید نشد. صفحهٔ پاداش‌ها را دوباره باز کنید.',
  stale: 'این صفحه از فهرست ابطال‌ها دیگر معتبر نیست. از صفحهٔ اول شروع کنید.',
  unavailable: 'دریافت فهرست ابطال‌ها ممکن نشد. کمی بعد دوباره تلاش کنید.',
  malformed: 'پاسخ فهرست ابطال‌ها معتبر نبود. کمی بعد دوباره تلاش کنید.',
};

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
  const [view, setView] = useState<{ pages: Position[]; result: Result } | null>(null);
  const pages = view?.pages ?? [];
  const result = view?.result;
  const refreshing = useIssuanceRefreshPending();
  const loading = result?.kind === 'loading';

  function accessLost(reason?: SessionRefusal): void {
    // A row's recheck can finish after this page has been closed or replaced.
    setView((current) =>
      current === view
        ? { pages: [], result: reason ? { kind: 'REFUSED', reason } : { kind: 'forbidden' } }
        : current,
    );
  }

  async function load(positions: Position[]): Promise<void> {
    if (refreshing || loading) return;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    form.set('issuanceScope', scope);
    const position = positions.at(-1);
    if (position) form.set('revocationPage', position.token);
    setView({ pages: positions, result: { kind: 'loading' } });
    try {
      const response = await submitIssuanceRevocations(form);
      const keepPositions = response.kind === 'found' || canRetry(response);
      setView({ pages: keepPositions ? positions : [], result: response });
    } catch (error) {
      unstable_rethrow(error);
      setView({ pages: positions, result: { kind: 'unavailable' } });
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
      صفحهٔ قبلی ابطال‌ها
    </Button>
  );
  return (
    <div
      role="region"
      dir="rtl"
      aria-labelledby="issuance-revocations"
      className="space-y-3 rounded-lg bg-surface-sunken p-4"
    >
      <h3 id="issuance-revocations" className="font-bold">
        ابطال‌های پیش از ثبت امتیاز صدور
      </h3>
      <p className="text-sm text-content-muted">
        در این نوع ابطال امتیازی اضافه نمی‌شود. اصلاح امتیاز فقط برای صدوری است که پیش‌تر امتیاز
        گرفته است.
      </p>
      {!result ? (
        <Button type="button" tone="secondary" onClick={() => void load([])}>
          نمایش ابطال‌ها بدون شناسهٔ صدور
        </Button>
      ) : result.kind === 'loading' ? (
        <p role="status">در حال دریافت فهرست ابطال‌ها…</p>
      ) : result.kind === 'found' ? (
        <>
          <p role="status">
            {result.revocations.length
              ? `صفحهٔ ${points(pages.length + 1)} از فهرست ابطال‌ها`
              : 'برای شما ابطالی پیش از ثبت امتیاز صدور ثبت نشده است.'}
          </p>
          {result.revocations.length > 0 && (
            <ol className="space-y-2">
              {result.revocations.map(({ recheckRef }, index) => {
                const number = points(offset + index + 1);
                return (
                  <li key={recheckRef} className="space-y-2 rounded-lg bg-surface-base p-3">
                    <IssuanceLookup
                      csrf={csrf}
                      submission={submission}
                      row={{ number, recheckRef, revocation: { onAccessLost: accessLost } }}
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
                صفحهٔ بعدی ابطال‌ها
              </Button>
            )}
            <Button type="button" tone="quiet" onClick={() => void load(pages)}>
              به‌روزرسانی فهرست ابطال‌ها
            </Button>
            <Button type="button" tone="quiet" onClick={() => setView(null)}>
              بستن فهرست ابطال‌ها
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
                دریافت دوبارهٔ فهرست ابطال‌ها
              </Button>
              {previous}
            </div>
          )}
          {result.kind === 'stale' && (
            <Button type="button" tone="secondary" onClick={() => void load([])}>
              صفحهٔ اول ابطال‌ها
            </Button>
          )}
        </>
      )}
    </div>
  );
}
