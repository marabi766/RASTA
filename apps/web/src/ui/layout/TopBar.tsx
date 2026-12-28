import { PortalGlobalSearch } from '@/app/PortalGlobalSearch';
import { SWITCH_ACCOUNT_HREF } from '@/lib/switch-account';
import { ArrowLeftRight, LogOut } from 'lucide-react';
import type { ReactNode } from 'react';

import { Button, ButtonLink } from '../action/Button';
import { cn } from '../cn';
import { ThemeSwitch } from '../theme/ThemeSwitch';
import { RastaMark } from './RastaMark';

/**
 * The bar across the top of the application shell.
 *
 * `<header role="banner">` is implicit for a header that is not inside another
 * landmark, and it is what lets assistive technology offer "skip to the
 * banner". The organisation name lives here because every screen in a
 * multi-tenant product has to answer "whose data am I looking at" without the
 * user having to go and check.
 */
export function TopBar({
  organizationName,
  logoutCsrfToken,
  children,
  className,
}: {
  /** Which tenant's data is on screen. */
  organizationName?: ReactNode;
  logoutCsrfToken?: string;
  /** Account menu, notifications, search. The light / dark switch is always first. */
  children?: ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <header
      data-workspace-topbar
      className={cn(
        'flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-raised px-4 py-3 md:flex-nowrap md:gap-3',
        className,
      )}
    >
      <div className="flex shrink-0 items-center gap-2 md:gap-3">
        <RastaMark size={34} />
        <span data-workspace-brand className="shrink-0 text-base font-bold text-content">
          رستا
        </span>
        {organizationName ? (
          <span aria-hidden="true" className="hidden text-content-subtle md:inline">
            /
          </span>
        ) : null}
      </div>
      {organizationName ? (
        <span
          data-workspace-tenant
          className="order-last min-w-0 basis-full wrap-anywhere text-sm text-content-muted md:order-none md:basis-auto"
        >
          {organizationName}
        </span>
      ) : null}
      <div className="ms-auto flex flex-wrap items-center gap-2 md:shrink-0">
        {logoutCsrfToken !== undefined ? <PortalGlobalSearch /> : null}
        <ThemeSwitch iconOnly />
        {logoutCsrfToken !== undefined ? (
          <ButtonLink
            href={SWITCH_ACCOUNT_HREF}
            tone="secondary"
            aria-label="تغییر حساب"
            title="ورود با حساب دیگر"
            className="min-h-11 min-w-11 shrink-0 rounded-xl px-0 text-accent-on-surface lg:px-3"
          >
            <ArrowLeftRight size={19} aria-hidden="true" />
            <span className="hidden lg:inline">تغییر حساب</span>
          </ButtonLink>
        ) : null}
        {children}
        {logoutCsrfToken !== undefined ? (
          <form method="post" action="/auth/logout">
            <input type="hidden" name="csrf" value={logoutCsrfToken} />
            <Button
              type="submit"
              tone="secondary"
              aria-label="خروج"
              title="خروج"
              className="size-11 rounded-xl p-0"
            >
              <LogOut size={20} aria-hidden className="rtl:-scale-x-100" />
            </Button>
          </form>
        ) : null}
      </div>
    </header>
  );
}
