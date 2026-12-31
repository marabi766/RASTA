import { render } from '@testing-library/react';
import { StrictMode } from 'react';

import { PortalIntro } from './PortalIntro';

const originalMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');
const originalNavigation = Object.getOwnPropertyDescriptor(window, 'navigation');

beforeEach(() => {
  jest.useFakeTimers();
  setNavigation('navigate');
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  sessionStorage.clear();
  if (originalNavigation) Object.defineProperty(window, 'navigation', originalNavigation);
  else Reflect.deleteProperty(window, 'navigation');
  if (originalMedia) Object.defineProperty(window, 'matchMedia', originalMedia);
  else Reflect.deleteProperty(window, 'matchMedia');
});

function setNavigation(type: NavigationTimingType): void {
  Object.defineProperties(performance, {
    timeOrigin: { configurable: true, value: Date.now() },
    getEntriesByType: { configurable: true, value: () => [{ type }] },
  });
}

function loadPage(): void {
  window.dispatchEvent(new Event('load'));
  jest.advanceTimersByTime(40);
}

function openPage(): ReturnType<typeof render> {
  const view = render(
    <StrictMode>
      <PortalIntro />
    </StrictMode>,
  );
  loadPage();
  return view;
}

function clickPrivateLink(
  attributes: React.AnchorHTMLAttributes<HTMLAnchorElement> = {},
  options: MouseEventInit = {},
): Event {
  const view = render(
    <a href="/suppliers/reviews?status=pending" referrerPolicy="no-referrer" {...attributes}>
      <span>ارزیابی تأمین‌کنندگان</span>
    </a>,
  );
  // Dispatch a bubbling click without invoking jsdom's unimplemented document navigation.
  const click = Object.assign(new Event('click', { bubbles: true, cancelable: true }), {
    button: 0,
    ...options,
  });
  view.getByText('ارزیابی تأمین‌کنندگان').dispatchEvent(click);
  view.unmount();
  return click;
}

function leavePage(view: ReturnType<typeof render>): void {
  window.dispatchEvent(new PageTransitionEvent('pagehide'));
  view.unmount();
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

it.each(['/suppliers/reviews', '?status=pending', '/suppliers/reviews/example'])(
  'skips only the next no-referrer document after following %s in this tab',
  (href) => {
    const writes = jest.spyOn(Storage.prototype, 'setItem');
    const view = openPage();
    expect(document.referrer).toBe('');
    expect(clickPrivateLink({ href }).defaultPrevented).toBe(false);
    expect(writes).not.toHaveBeenCalled();
    setNavigation('navigate');
    jest.advanceTimersByTime(100);
    leavePage(view);
    const departure = String(Date.now());
    const destination = openPage();
    expect(document.documentElement.dataset.rastaIntro).toBeUndefined();
    expect(writes.mock.calls).toEqual([['rasta.portal.departure', departure]]);
    expect(writes.mock.contexts[0]).toBe(sessionStorage);
    expect(sessionStorage.length).toBe(0);
    leavePage(destination);
    openPage();
    expect(document.documentElement.dataset.rastaIntro).toBe('active');
  },
);

it('plays the full intro on each reload even with a link handoff and a same-origin referrer', () => {
  const view = openPage();
  clickPrivateLink();
  leavePage(view);
  jest.spyOn(document, 'referrer', 'get').mockReturnValue(window.location.origin + '/login');
  for (let reload = 0; reload < 2; reload++) {
    setNavigation('reload');
    const current = openPage();
    expect(sessionStorage.length).toBe(0);
    jest.advanceTimersByTime(5000);
    expect(document.documentElement.dataset.rastaIntro).toBe('active');
    jest.advanceTimersByTime(400);
    expect(document.documentElement.dataset.rastaIntro).toBeUndefined();
    leavePage(current);
  }
});

it('skips history traversal even without a referrer', () => {
  setNavigation('back_forward');
  openPage();
  expect(document.documentElement.dataset.rastaIntro).toBeUndefined();
});

it.each([
  ['different origin', { href: 'https://other.invalid/private' }, {}],
  ['new tab', { target: '_blank' }, {}],
  ['named tab', { target: 'other' }, {}],
  ['download', { download: '' }, {}],
  ['fragment', { href: '#details' }, {}],
  ['middle button', {}, { button: 1 }],
  ['Ctrl', {}, { ctrlKey: true }],
  ['Meta', {}, { metaKey: true }],
  ['Shift', {}, { shiftKey: true }],
  ['Alt', {}, { altKey: true }],
] as const)('leaves no handoff for a %s click', (_label, attributes, options) => {
  const view = openPage();
  clickPrivateLink();
  expect(clickPrivateLink(attributes, options).defaultPrevented).toBe(false);
  leavePage(view);
  expect(sessionStorage.length).toBe(0);
});

it('discards a click cancelled by a later listener', () => {
  const view = openPage();
  window.addEventListener('click', (event) => event.preventDefault(), { once: true });
  expect(clickPrivateLink().defaultPrevented).toBe(true);
  leavePage(view);
  expect(sessionStorage.length).toBe(0);
});

it('rechecks the target if a later click listener opens a new tab', () => {
  const view = openPage();
  window.addEventListener(
    'click',
    ({ target }) => {
      if (target instanceof Element) target.closest('a')?.setAttribute('target', '_blank');
    },
    { once: true },
  );
  clickPrivateLink();
  leavePage(view);
  expect(sessionStorage.length).toBe(0);
});

it('respects a base target even when a separate base supplies the href', () => {
  const source = document.createElement('base');
  source.href = '/';
  const target = document.createElement('base');
  target.target = '_blank';
  document.head.append(source, target);
  try {
    const view = openPage();
    clickPrivateLink();
    leavePage(view);
    expect(sessionStorage.length).toBe(0);
  } finally {
    source.remove();
    target.remove();
  }
});

it.each([0, 1, 2])(
  'discards a stale departure on mouse button %i without consuming the event',
  (button) => {
    const view = openPage();
    clickPrivateLink();
    const press = new MouseEvent('mousedown', { button, bubbles: true, cancelable: true });
    window.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(false);
    leavePage(view);
    expect(sessionStorage.length).toBe(0);
  },
);

it.each(['contextmenu', 'submit', 'hashchange', 'popstate', 'keydown'])(
  'discards a pending click after %s',
  (type) => {
    const view = openPage();
    clickPrivateLink();
    window.dispatchEvent(
      type === 'keydown' ? new KeyboardEvent(type, { key: 'Escape' }) : new Event(type),
    );
    leavePage(view);
    expect(sessionStorage.length).toBe(0);
  },
);

it('expires an uncommitted click before an unrelated departure', () => {
  const view = openPage();
  clickPrivateLink();
  jest.advanceTimersByTime(30_000);
  leavePage(view);
  expect(sessionStorage.length).toBe(0);
});

it.each([
  'confirmed',
  'aborted',
  'different destination',
  'same document',
  'missing',
  'superseded',
])('checks the browser navigation when available (%s)', (outcome) => {
  const navigation = new EventTarget();
  Object.defineProperty(window, 'navigation', { configurable: true, value: navigation });
  const view = openPage();
  clickPrivateLink();
  const controller = new AbortController();
  const navigate = Object.assign(new Event('navigate'), {
    navigationType: 'push',
    signal: controller.signal,
    destination: {
      sameDocument: outcome === 'same document',
      url:
        location.origin +
        (outcome === 'different destination' ? '/other' : '/suppliers/reviews?status=pending'),
    },
  });
  if (outcome !== 'missing') navigation.dispatchEvent(navigate);
  if (outcome === 'aborted') controller.abort();
  if (outcome === 'superseded') navigation.dispatchEvent(navigate);
  leavePage(view);
  expect(sessionStorage.length).toBe(outcome === 'confirmed' ? 1 : 0);
  openPage();
  expect(document.documentElement.dataset.rastaIntro).toBe(
    outcome === 'confirmed' ? undefined : 'active',
  );
});

it.each(['getItem', 'setItem', 'removeItem'] as const)(
  'plays safely when storage denies %s',
  (method) => {
    const view = openPage();
    jest.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw new DOMException('Denied', 'SecurityError');
    });
    expect(clickPrivateLink().defaultPrevented).toBe(false);
    leavePage(view);
    openPage();
    expect(document.documentElement.dataset.rastaIntro).toBe('active');
  },
);

it.each(['invalid', 'expired', 'future'])(
  'plays the intro and discards a marker that is %s',
  (kind) => {
    const timestamp = Date.now() + (kind === 'future' ? 60_000 : 0);
    sessionStorage.setItem(
      'rasta.portal.departure',
      kind === 'invalid' ? 'unknown' : String(timestamp),
    );
    sessionStorage.setItem('unrelated', 'unchanged');
    if (kind === 'expired') jest.advanceTimersByTime(60_000);
    openPage();
    expect(document.documentElement.dataset.rastaIntro).toBe('active');
    expect(sessionStorage.length).toBe(1);
    expect(sessionStorage.getItem('unrelated')).toBe('unchanged');
  },
);

it('ignores a handoff left by a previous document even if the next visit is immediate', () => {
  const view = openPage();
  clickPrivateLink();
  leavePage(view);
  jest.advanceTimersByTime(10);
  setNavigation('navigate');
  openPage();
  expect(document.documentElement.dataset.rastaIntro).toBe('active');
  expect(sessionStorage.length).toBe(0);
});

it.each([true, false])(
  'does not resume the intro from the back/forward cache (loaded=%s)',
  (loaded) => {
    render(<PortalIntro />);
    if (loaded) loadPage();
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    loadPage();
    expect(document.documentElement.dataset.rastaIntro).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  },
);

it('respects reduced motion before scheduling animation', () => {
  sessionStorage.setItem('rasta.portal.departure', String(Date.now()));
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }),
  });
  render(<PortalIntro />);
  loadPage();
  expect(document.documentElement.dataset.rastaIntro).toBeUndefined();
  expect(jest.getTimerCount()).toBe(0);
  expect(sessionStorage.length).toBe(0);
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
