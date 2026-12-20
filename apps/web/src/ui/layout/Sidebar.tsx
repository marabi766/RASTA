'use client';

import { ChevronDown, Menu, PanelRightClose, PanelRightOpen } from 'lucide-react';
import {
  Fragment,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from 'react';

import { cn } from '../cn';

export interface SidebarItem {
  readonly href: string;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly group?: string;
}

/**
 * The application's primary navigation.
 *
 * Three things here are accessibility requirements rather than preferences,
 * and each is the kind that is invisible until someone cannot use the product:
 *
 *   - `<nav aria-label>`. A page has more than one navigation landmark, and an
 *     unlabelled one is announced as "navigation" with no way to tell which.
 *   - `aria-current="page"`. Colour alone marks the active item for everyone
 *     who can see it and for nobody who cannot.
 *   - `aria-hidden` on the icon. It repeats the label beside it, and a screen
 *     reader that reads both says everything twice.
 *
 * ## Collapsing on a phone
 *
 * Below the `md` breakpoint the shell stacks the navigation above the page,
 * and sixteen links in a column filled the whole first screen of every page
 * (demo run 2026-10-24). There the list sits behind a disclosure button; from
 * `md` up it is always shown and the button is not drawn.
 *
 * **Without JavaScript the list is simply visible.** The server renders the
 * links with no button and no `hidden` class; the button and the collapsed
 * state appear only once the component has hydrated (`useHydrated`), so a
 * browser that never runs the script keeps a complete, reachable navigation
 * instead of a closed menu it cannot open.
 *
 * The button is a real `<button>` with a fixed accessible name,
 * `aria-expanded` and `aria-controls`; the closed list is `display: none`, so
 * it is also out of the tab order and the accessibility tree. Escape closes an
 * open menu from anywhere inside it and returns focus to the button, so
 * a keyboard user is never left on a link that has just disappeared. The
 * links are the same `items` in the same order whatever the state: what a
 * person is offered is decided by the caller (`portalNavForSession`), not here.
 *
 * The border sits on the inline-start edge through a logical property, so it
 * lands on the right in this Persian document and on the left in a Latin one
 * without the component knowing which it is in.
 */
export function Sidebar({
  items,
  currentHref,
  label = 'ناوبری اصلی',
  className,
  collapsible = false,
}: {
  items: readonly SidebarItem[];
  /** The route being shown. Compared exactly; the caller owns the matching. */
  currentHref?: string;
  label?: string;
  className?: string;
  collapsible?: boolean;
}): React.JSX.Element {
  const hydrated = useHydrated();
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const compactPreference = useSyncExternalStore(subscribeCompact, readCompact, expandedRail);
  const supportsCompact =
    collapsible && items.length > 0 && items.every(({ icon }) => Boolean(icon));
  const compact = supportsCompact && compactPreference;

  // Collapsed only when there is a button to open it again.
  const collapsed = hydrated && !open;

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'Escape' || !open) return;
    event.stopPropagation();
    setOpen(false);
    toggle.current?.focus();
  }

  const groups = new Map<string | undefined, SidebarItem[]>();
  for (const item of items) {
    const siblings = groups.get(item.group);
    if (siblings) siblings.push(item);
    else groups.set(item.group, [item]);
  }

  return (
    // Escape is handled where the keystroke bubbles to, so it works from the
    // button and from any link in the list; the element itself is not interactive.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <nav
      aria-label={label}
      data-rail={supportsCompact ? (compact ? 'compact' : 'expanded') : undefined}
      onKeyDown={onKeyDown}
      className={cn(
        'flex flex-col gap-1 border-b border-border bg-surface-raised p-3 md:border-b-0 md:border-e',
        collapsible && 'md:w-56 md:shrink-0',
        compact && 'md:w-[4.75rem]! md:px-2!',
        className,
      )}
    >
      {hydrated ? (
        <button
          ref={toggle}
          type="button"
          aria-expanded={open}
          aria-controls={LIST_ID}
          onClick={() => setOpen((value) => !value)}
          className="flex items-center justify-between gap-2 rounded-md border border-border-strong px-3 py-2 text-sm font-medium text-content focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus md:hidden"
        >
          {collapsible ? (
            <>
              <span className="flex items-center gap-2">
                <Menu size={18} aria-hidden="true" />
                منوی ناوبری
              </span>
              <ChevronDown
                size={16}
                aria-hidden="true"
                className={cn('shrink-0', open && 'rotate-180')}
              />
            </>
          ) : (
            <>
              منوی ناوبری
              <span aria-hidden="true">{open ? '▴' : '▾'}</span>
            </>
          )}
        </button>
      ) : null}
      {hydrated && supportsCompact ? (
        <button
          type="button"
          aria-label="نمای فشردهٔ منو"
          aria-pressed={compact}
          aria-controls={LIST_ID}
          title={compact ? 'بازکردن نوار ناوبری' : 'جمع‌کردن نوار ناوبری'}
          className="mb-2 hidden min-h-11 w-full items-center justify-center rounded-xl border border-border text-content-muted hover:bg-surface-sunken hover:text-content md:flex"
          onClick={() => writeCompact(!compact)}
        >
          {!compact ? (
            <span aria-hidden="true" className="text-sm font-semibold">
              منوی اصلی
            </span>
          ) : null}
          {compact ? (
            <PanelRightOpen size={19} aria-hidden="true" className="ltr:-scale-x-100" />
          ) : (
            <PanelRightClose size={19} aria-hidden="true" className="ltr:-scale-x-100" />
          )}
        </button>
      ) : null}
      <div
        id={LIST_ID}
        className={cn(
          'flex-col gap-1 md:flex',
          collapsed ? 'hidden' : 'flex',
          collapsible && 'pt-2 md:gap-4 md:pt-0',
        )}
      >
        {[...groups].map(([group, groupItems]) => {
          const links = groupItems.map((item) => {
            const current = item.href === currentHref;
            return (
              <a
                key={item.href}
                href={item.href}
                aria-current={current ? 'page' : undefined}
                title={compact ? item.label : undefined}
                className={cn(
                  'flex items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors',
                  collapsible && 'min-h-11 rounded-xl',
                  compact && 'md:justify-center md:px-2',
                  current
                    ? 'bg-accent text-accent-text font-medium'
                    : 'text-content-muted hover:bg-surface-sunken hover:text-content',
                )}
              >
                {item.icon ? (
                  <span aria-hidden="true" className="flex shrink-0 items-center">
                    {item.icon}
                  </span>
                ) : null}
                {compact ? <span className="md:sr-only">{item.label}</span> : item.label}
              </a>
            );
          });

          return group ? (
            <div key={group} role="group" aria-label={group} className="flex flex-col gap-1">
              <p
                aria-hidden="true"
                className={cn(
                  'px-3 pt-2 text-xs font-semibold text-content-muted md:pt-0',
                  compact && 'md:hidden',
                )}
              >
                {group}
              </p>
              {links}
            </div>
          ) : (
            <Fragment key="ungrouped">{links}</Fragment>
          );
        })}
      </div>
    </nav>
  );
}

/** One primary navigation per page (the shell has a single sidebar slot), so one fixed id. */
const LIST_ID = 'sidebar-links';

const subscribeNever = () => () => undefined;

/** False on the server and during hydration, true once the client has taken over. */
function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
}

const COMPACT_KEY = 'rasta.portal.navigation.compact';
const COMPACT_CHANGE = 'rasta:portal-navigation-compact';
let inMemoryCompact = false;

const expandedRail = (): boolean => false;

function readCompact(): boolean {
  try {
    return window.localStorage.getItem(COMPACT_KEY) === 'true';
  } catch {
    return inMemoryCompact;
  }
}

function writeCompact(compact: boolean): void {
  inMemoryCompact = compact;
  try {
    window.localStorage.setItem(COMPACT_KEY, String(compact));
  } catch {
    // Keep the preference for this page when storage is unavailable.
  }
  window.dispatchEvent(new Event(COMPACT_CHANGE));
}

function subscribeCompact(onChange: () => void): () => void {
  window.addEventListener('storage', onChange);
  window.addEventListener(COMPACT_CHANGE, onChange);
  return () => {
    window.removeEventListener('storage', onChange);
    window.removeEventListener(COMPACT_CHANGE, onChange);
  };
}
