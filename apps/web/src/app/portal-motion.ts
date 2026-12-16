import { startRain } from './matrix-rain';

// Allow the five-second CSS fade to finish before releasing the overlay.
const INTRO_CLEANUP_MS = 5400;

function shouldPlayIntro(): boolean {
  const navigation = performance.getEntriesByType?.('navigation')[0] as
    PerformanceNavigationTiming | undefined;
  const sameSitePage = document.referrer.startsWith(window.location.origin + '/');
  return navigation?.type === 'reload' || (!sameSitePage && navigation?.type !== 'back_forward');
}

export function startPortalMotion(): (() => void) | undefined {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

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
    if (!overlay || !shouldPlayIntro()) return;
    document.documentElement.dataset.rastaIntro = 'active';
    timer = window.setTimeout(finishIntro, INTRO_CLEANUP_MS);
    stopIntro = startRain(overlay, 'intro');
  }

  function afterPageLoad(): void {
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(start);
    });
  }

  if (document.readyState === 'complete') afterPageLoad();
  else window.addEventListener('load', afterPageLoad, { once: true });

  return () => {
    window.removeEventListener('load', afterPageLoad);
    window.cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    finishIntro();
    stopForm?.();
    stopBrand?.();
  };
}
