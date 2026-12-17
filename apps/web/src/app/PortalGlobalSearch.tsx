'use client';

import { Search } from 'lucide-react';
import Link from 'next/link';
import { useEffect } from 'react';

export function PortalGlobalSearch(): React.JSX.Element {
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 'k')
        return;
      event.preventDefault();
      if (window.location.pathname === '/search') document.getElementById('portal-search')?.focus();
      else window.location.assign('/search');
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  return (
    <Link
      href="/search"
      aria-label="جست‌وجوی سراسری"
      title="جست‌وجوی سراسری (Ctrl+K)"
      aria-keyshortcuts="Control+K Meta+K"
      className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-lg px-3 text-sm font-bold text-content hover:bg-surface-sunken"
    >
      <Search className="size-5" aria-hidden="true" />
      <span className="hidden lg:inline">جست‌وجو</span>
    </Link>
  );
}
