import Link from 'next/link';

import type { CurrentUserResult } from '@/server/identity';
import type { WebSession } from '@/server/session';
import { Alert, Button, ErrorState, PageHeader, Section, ThemeSwitch } from '@/ui';

import { ContextField } from './ContextField';
import { PageThemeOwner } from './PageThemeOwner';
import { portalNavAppearance, type PortalItem } from './nav';

export function OrganizationActions({
  navigation,
  hasPendingApprovals,
}: {
  navigation: readonly PortalItem[];
  hasPendingApprovals: boolean;
}): React.JSX.Element | null {
  if (!navigation.length) {
    // A verified, pending approval has its own context-bound shortcut above.
    if (hasPendingApprovals) return null;
    return (
      <Alert tone="info" title="در این سازمان کاری برای شما در دسترس نیست">
        از مدیر سازمان بخواهید عضویت، نقش شما و بخش‌های فعال سازمان را بررسی کند. اگر دسترسی شما
        تغییر کرده است، خارج شوید و دوباره وارد شوید.{' '}
        <Link href="/help" className="font-semibold underline underline-offset-4">
          راهنمای دسترسی
        </Link>
      </Alert>
    );
  }

  const groups = new Map<string, PortalItem[]>();
  for (const item of navigation) {
    const group = portalNavAppearance(item.destination ?? item.href)?.group ?? 'سایر بخش‌ها';
    const items = groups.get(group) ?? [];
    items.push(item);
    groups.set(group, items);
  }

  return (
    <Section
      headingId="organization-actions"
      title="کارهای در دسترس شما در این سازمان"
      description="این فهرست بر اساس نقش‌های شما و بخش‌های فعال برای سازمان انتخاب‌شده است."
    >
      {Array.from(groups, ([group, items]) => (
        <div key={group} className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold text-content-muted">{group}</h3>
          <ul className="flex flex-wrap gap-2">
            {items.map(({ destination, href, label }) => (
              <li key={destination ?? href}>
                <Link
                  href={href}
                  prefetch={false}
                  className="inline-flex min-h-11 items-center rounded-lg border border-border px-3 text-sm font-medium text-content hover:underline focus-visible:underline"
                >
                  {label}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </Section>
  );
}

export function MembershipRecovery({
  context,
  session,
  result,
}: {
  context: string;
  session: Pick<WebSession, 'subject' | 'csrfToken'>;
  result: CurrentUserResult;
}): React.JSX.Element {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-6 p-6">
      <PageThemeOwner subject={session.subject} />
      <PageHeader title="بررسی دسترسی به سازمان" />
      {result.kind === 'USER' ? (
        <Alert tone="warning" title="عضویت فعالی در سازمان انتخاب‌شده پیدا نشد">
          از مدیر سازمان بخواهید عضویت شما را بررسی کند. برای ورود به سازمان دیگری که در آن عضویت
          دارید، از حساب خارج شوید و دوباره وارد شوید.
        </Alert>
      ) : (
        <>
          <Alert tone="warning">بررسی عضویت ممکن نشد. دوباره تلاش کنید.</Alert>
          <ErrorState
            correlationId={result.correlationId}
            code={result.kind === 'UNAVAILABLE' ? `UPSTREAM_${result.status}` : 'CONTRACT_MISMATCH'}
          />
        </>
      )}
      <form method="get" action="/">
        <ContextField context={context} />
        <Button type="submit" className="w-full">
          بررسی دوبارهٔ عضویت
        </Button>
      </form>
      <form method="post" action="/auth/logout">
        <input type="hidden" name="csrf" value={session.csrfToken} />
        <Button type="submit" tone="secondary" className="w-full">
          خروج از حساب
        </Button>
      </form>
      <ThemeSwitch />
    </main>
  );
}
