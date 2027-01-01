'use client';

import { createContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { ButtonLink } from '@/ui';
import { replaceDecisionPage } from './decision-navigation';

// Allow a normal gateway timeout and a short window for the cookie-triggered
// page update. Neither clock depends on React committing the action's reply.
const PENDING_MS = 16_000;
const UNCONFIRMED_MS = 1_000;

type Attempt = { timer: number; navigating: boolean };
export type BeginDecision = () => ((unconfirmed: boolean) => void) | null;
export const DecisionRecoveryContext = createContext<{
  begin: BeginDecision;
  busy: boolean;
} | null>(null);

// The page keys this boundary by its private read target. Fresh submission
// ids retire the editors beneath it, without retiring an outstanding send.
export function DecisionRecovery({
  href,
  children,
}: {
  href: string | null;
  children: ReactNode;
}): ReactNode {
  const active = useRef<Attempt | null>(null);
  const [busy, setBusy] = useState(false);
  const [showLink, setShowLink] = useState(false);

  useLayoutEffect(() => {
    return () => {
      if (active.current) window.clearTimeout(active.current.timer);
      active.current = null;
    };
  }, [href]);

  if (!href) return children;
  const target = href;

  const begin: BeginDecision = () => {
    if (active.current) return null;
    const { pathname, search } = window.location;
    const attempt: Attempt = { timer: window.setTimeout(recover, PENDING_MS), navigating: false };
    active.current = attempt;
    // Leave the action's transition so replacement editors show the lock even
    // while React is still waiting for the original reply. The ref locks now.
    queueMicrotask(() => {
      if (active.current === attempt) setBusy(true);
    });

    function recover(): void {
      if (active.current !== attempt || attempt.navigating) return;
      if (window.location.pathname !== pathname || window.location.search !== search) return;
      attempt.navigating = true;
      setShowLink(true);
      replaceDecisionPage(target);
    }

    return (unconfirmed) => {
      if (active.current !== attempt || attempt.navigating) return;
      window.clearTimeout(attempt.timer);
      if (unconfirmed) {
        attempt.timer = window.setTimeout(recover, UNCONFIRMED_MS);
      } else {
        active.current = null;
        setBusy(false);
      }
    };
  };

  return (
    <DecisionRecoveryContext.Provider value={{ begin, busy }}>
      {showLink ? (
        <ButtonLink href={href} tone="secondary" referrerPolicy="no-referrer">
          بررسی وضعیت تصمیم در پروندهٔ تأمین‌کننده
        </ButtonLink>
      ) : null}
      {children}
    </DecisionRecoveryContext.Provider>
  );
}
