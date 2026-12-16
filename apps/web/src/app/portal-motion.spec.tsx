import { render } from '@testing-library/react';
import { StrictMode } from 'react';

import { PortalIntro } from './PortalIntro';

const originalMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  if (originalMedia) Object.defineProperty(window, 'matchMedia', originalMedia);
  else Reflect.deleteProperty(window, 'matchMedia');
});

function loadPage(): void {
  window.dispatchEvent(new Event('load'));
  jest.advanceTimersByTime(40);
}

it('plays once after load under Strict Mode and clears the intro after the fade', () => {
  render(
    <StrictMode>
      <PortalIntro />
    </StrictMode>,
  );
  expect(document.documentElement.dataset.rastaIntro).toBeUndefined();
  loadPage();
  expect(document.documentElement.dataset.rastaIntro).toBe('active');
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersByTime(5400);
  expect(document.documentElement.dataset.rastaIntro).toBeUndefined();
  expect(jest.getTimerCount()).toBe(0);
});

it.each([true, false])('releases pending frames and timers on unmount (loaded=%s)', (loaded) => {
  const view = render(<PortalIntro />);
  if (loaded) loadPage();
  view.unmount();
  loadPage();
  expect(document.documentElement.dataset.rastaIntro).toBeUndefined();
  expect(jest.getTimerCount()).toBe(0);
});

it('skips the intro during internal navigation', () => {
  jest.spyOn(document, 'referrer', 'get').mockReturnValue(window.location.origin + '/login');
  render(<PortalIntro />);
  loadPage();
  expect(document.documentElement.dataset.rastaIntro).toBeUndefined();
});

it('respects reduced motion before scheduling animation', () => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }),
  });
  render(<PortalIntro />);
  loadPage();
  expect(document.documentElement.dataset.rastaIntro).toBeUndefined();
  expect(jest.getTimerCount()).toBe(0);
});

it('disconnects each canvas and animation frame when the portal unmounts', () => {
  const originalObserver = Object.getOwnPropertyDescriptor(window, 'ResizeObserver');
  const disconnect = jest.fn();
  const observe = jest.fn();
  Object.defineProperty(window, 'ResizeObserver', {
    configurable: true,
    value: jest.fn(() => ({ observe, disconnect })),
  });
  const drawing: Pick<CanvasRenderingContext2D, 'setTransform'> = { setTransform: jest.fn() };
  jest
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue(drawing as CanvasRenderingContext2D);

  try {
    const view = render(
      <>
        <PortalIntro />
        <main>
          <div />
          <aside aria-label="پورتال رستا" />
        </main>
      </>,
    );
    loadPage();
    const canvases = view.container.querySelectorAll('canvas[aria-hidden="true"]');
    expect(canvases).toHaveLength(3);
    expect(observe).toHaveBeenCalledTimes(3);
    view.unmount();
    expect(disconnect).toHaveBeenCalledTimes(3);
    canvases.forEach((canvas) => expect(canvas.parentElement).toBeNull());
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    if (originalObserver) Object.defineProperty(window, 'ResizeObserver', originalObserver);
    else Reflect.deleteProperty(window, 'ResizeObserver');
  }
});
