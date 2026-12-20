(() => {
  'use strict';

  const root = document.documentElement;
  const attribute = 'data-rasta-theme';
  if (root.hasAttribute(attribute)) return;

  const key = 'rasta.public.theme';
  const system = window.matchMedia?.('(prefers-color-scheme: dark)');
  const valid = (value) => value === 'light' || value === 'dark';
  let preference;
  let button;

  try {
    const saved = window.localStorage.getItem(key);
    if (valid(saved)) preference = saved;
  } catch {
    // Storage may be unavailable even when reading the property.
  }

  function apply() {
    const theme = preference || (system?.matches ? 'dark' : 'light');
    root.setAttribute(attribute, theme);
    if (!button) return;
    const dark = theme === 'dark';
    button.setAttribute('aria-pressed', String(dark));
    button.title = dark ? 'تغییر به حالت روشن' : 'تغییر به حالت تاریک';
  }

  // Set the palette before first paint when loaded in the public page head.
  apply();

  function icon(name, drawing) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', name);
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', drawing);
    svg.append(path);
    return svg;
  }

  function mount() {
    const menuButton = document.querySelector('#home.hero > header > #toggle');
    if (!menuButton) {
      root.removeAttribute(attribute);
      return;
    }

    button = document.createElement('button');
    button.id = 'rasta-theme';
    button.type = 'button';
    button.setAttribute('aria-label', 'حالت تاریک');
    button.append(
      icon('moon', 'M10 2.8A9.4 9.4 0 1 0 21.2 14 8.2 8.2 0 0 1 10 2.8Z M17.5 3.5v5 M15 6h5'),
      icon(
        'sun',
        'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0Z M12 1.5v3 M12 19.5v3 M1.5 12h3 M19.5 12h3 M5 5l1.5 1.5 M17.5 17.5 19 19 M5 19l1.5-1.5 M17.5 6.5 19 5',
      ),
    );

    button.addEventListener('click', () => {
      preference = root.getAttribute(attribute) === 'dark' ? 'light' : 'dark';
      apply();
      try {
        window.localStorage.setItem(key, preference);
      } catch {
        // Keep the explicit choice in memory for this page.
      }
    });

    system?.addEventListener?.('change', () => {
      if (!preference) apply();
    });
    apply();
    menuButton.before(button);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
})();
