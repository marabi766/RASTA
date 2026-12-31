import { startRain } from './matrix-rain';

// Allow the five-second CSS fade to finish before releasing the overlay.
const INTRO_CLEANUP_MS = 5400;
const DEPARTURE_KEY = 'rasta.portal.departure';
const HANDOFF_MS = 10_000;
// A new press cancels a stale departure before a middle click or context menu.
// Only the set-aside link owns the non-primary activation of a fenced form.
const CANCEL_EVENTS = [
  'mousedown',
  'contextmenu',
  'keydown',
  'submit',
  'hashchange',
  'popstate',
] as const;

function consumeDeparture(): boolean {
  try {
    const raw = sessionStorage.getItem(DEPARTURE_KEY);
    if (raw === null) return false;
    sessionStorage.removeItem(DEPARTURE_KEY);
    const departure = Number(raw);
    const age = Date.now() - departure;
    // This navigation must already have started when the previous page went away.
    // A later direct visit cannot reuse a leftover timestamp, even within the timeout.
    return (
      Number.isSafeInteger(departure) &&
      String(departure) === raw &&
      departure >= Math.floor(performance.timeOrigin) &&
      age >= 0 &&
      age <= HANDOFF_MS
    );
  } catch {
    return false;
  }
}

function internalLink(event: MouseEvent): HTMLAnchorElement | undefined {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    !(event.target instanceof Element)
  )
    return;
  const link = event.target.closest('a[href]');
  if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download')) return;
  const target = link.target || document.querySelector<HTMLBaseElement>('base[target]')?.target;
  if (target && target.toLowerCase() !== '_self') return;
  if (link.origin !== location.origin || link.protocol !== location.protocol) return;
  if (link.pathname === location.pathname && link.search === location.search) return;
  return link;
}

// The Navigation API is optional and is not in this project's DOM typings yet.
type LinkNavigation = Event & {
  destination: { url: string; sameDocument: boolean };
  navigationType: NavigationType;
  signal: AbortSignal;
};

function trackDepartures(): () => void {
  const navigation = (window as Window & { navigation?: EventTarget }).navigation;
  let click: MouseEvent | undefined;
  let signal: AbortSignal | undefined;
  let expiry: number | undefined;

  function discard(): void {
    window.clearTimeout(expiry);
    click = undefined;
    signal = undefined;
  }

  function onClick(event: MouseEvent): void {
    discard();
    if (!internalLink(event)) return;
    click = event;
    expiry = window.setTimeout(discard, HANDOFF_MS);
  }

  function onNavigate(event: Event): void {
    if (!click) return;
    const next = event as LinkNavigation;
    if (
      signal ||
      next.destination?.sameDocument !== false ||
      (next.navigationType !== 'push' && next.navigationType !== 'replace') ||
      next.destination.url !== internalLink(click)?.href
    )
      return discard();
    signal = next.signal;
  }

  function onHide(): void {
    // A listener later in the click path can still cancel or retarget the link.
    if (click && internalLink(click) && (!navigation || signal?.aborted === false)) {
      try {
        sessionStorage.setItem(DEPARTURE_KEY, String(Date.now()));
      } catch {
        // Storage can be disabled. Leave native navigation and referrer policy alone.
      }
    }
    discard();
  }

  window.addEventListener('click', onClick, true);
  for (const type of CANCEL_EVENTS) window.addEventListener(type, discard, true);
  window.addEventListener('pagehide', onHide);
  navigation?.addEventListener('navigate', onNavigate);
  return () => {
    discard();
    window.removeEventListener('click', onClick, true);
    for (const type of CANCEL_EVENTS) window.removeEventListener(type, discard, true);
    window.removeEventListener('pagehide', onHide);
    navigation?.removeEventListener('navigate', onNavigate);
  };
}

function shouldPlayIntro(): boolean {
  const fromLink = consumeDeparture();
  const navigation = performance.getEntriesByType?.('navigation')[0] as
    PerformanceNavigationTiming | undefined;
  const sameSitePage = document.referrer.startsWith(window.location.origin + '/');
  if (navigation?.type === 'reload') return true;
  if (navigation?.type === 'back_forward' || sameSitePage) return false;
  return navigation?.type !== 'navigate' || !fromLink;
}

export function startPortalMotion(): (() => void) | undefined {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    consumeDeparture();
    return;
  }

  const stopTracking = trackDepartures();
  let frame: number;
  let timer: number | undefined;
  let stopIntro: (() => void) | undefined;
  let stopForm: (() => void) | undefined;
  let stopBrand: (() => void) | undefined;

  function finishIntro(): void {
    stopIntro?.();
    stopIntro = undefined;
    delete document.documentElement.dataset.rastaIntro;
  }

  function start(): void {
    const brand = document.querySelector<HTMLElement>('main > aside[aria-label="پورتال رستا"]');
    if (brand?.previousElementSibling instanceof HTMLElement) {
      stopForm = startRain(brand.previousElementSibling, 'green');
      stopBrand = startRain(brand, 'white');
    }

    const overlay = document.querySelector<HTMLElement>('[data-rasta-intro-overlay]');
    if (!shouldPlayIntro() || !overlay) return;
    document.documentElement.dataset.rastaIntro = 'active';
    timer = window.setTimeout(finishIntro, INTRO_CLEANUP_MS);
    stopIntro = startRain(overlay, 'intro');
  }

  function afterPageLoad(): void {
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(start);
    });
  }

  function cancelIntro(): void {
    window.removeEventListener('load', afterPageLoad);
    window.cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    finishIntro();
  }

  // A back/forward cache restore resumes this same document, including pending frames.
  window.addEventListener('pagehide', cancelIntro);
  if (document.readyState === 'complete') afterPageLoad();
  else window.addEventListener('load', afterPageLoad, { once: true });

  return () => {
    stopTracking();
    window.removeEventListener('pagehide', cancelIntro);
    cancelIntro();
    stopForm?.();
    stopBrand?.();
  };
}
