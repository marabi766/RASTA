(() => {
  'use strict';

  const symbols = [
    '0',
    '1',
    'A',
    'F',
    '{',
    '}',
    '[',
    ']',
    '(',
    ')',
    '<',
    '>',
    '=>',
    '::',
    '//',
    ';',
    '=',
    '+',
    '*',
    '&',
    '%',
    '#',
    '_',
    '!',
    '|',
    '?',
  ];

  function startRain(panel, variant, grid = false) {
    if (panel.querySelector(':scope > canvas.rasta-rain-layer')) return;
    const canvas = document.createElement('canvas');
    canvas.className =
      'rasta-rain-layer' +
      (grid ? ' rasta-rain-grid' : '') +
      (variant === 'intro' ? ' rasta-rain-gutter' : '');
    canvas.setAttribute('aria-hidden', 'true');
    const context = canvas.getContext('2d', { alpha: true });
    if (!context) return;

    panel.classList.add('rasta-rain-panel');
    panel.prepend(canvas);

    const isIntro = variant === 'intro';
    const columnSpacing = isIntro ? 25 : 30;
    const rowSpacing = isIntro ? 20 : 30;
    const ink = variant === 'green' ? '23,126,100' : '255,255,255';
    const size = { width: 0, height: 0 };
    let columns = [];
    let clickWaves = [];
    let previous = 0;
    let active = true;

    function resize() {
      const bounds = canvas.getBoundingClientRect();
      const scale = Math.min(window.devicePixelRatio || 1, 1.5);
      size.width = Math.round(bounds.width);
      size.height = Math.round(bounds.height);
      canvas.width = Math.round(size.width * scale);
      canvas.height = Math.round(size.height * scale);
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.font = '12px ui-monospace, Consolas, monospace';
      context.textAlign = 'center';
      columns = Array.from({ length: Math.ceil(size.width / columnSpacing) }, (_, index) => ({
        x: 12 + index * columnSpacing,
        y: Math.random() * (size.height + (isIntro ? 350 : 0)),
        speed: 57 + Math.random() * 106,
        tail: isIntro
          ? 7 + Math.floor(Math.random() * 11)
          : Math.ceil(size.height / rowSpacing) + 1,
        seed: Math.floor(Math.random() * symbols.length),
      }));
    }

    function clickRipple(event) {
      if (event.button !== 0 || event.target.closest('input, button, a, select, textarea, label'))
        return;
      const box = canvas.getBoundingClientRect();
      const x = event.clientX - box.left;
      const y = event.clientY - box.top;
      if (x < 0 || y < 0 || x > box.width || y > box.height) return;
      clickWaves.push({ x, y, time: performance.now() });
      if (clickWaves.length > 4) clickWaves.shift();
    }

    function paint(now) {
      if (!active || !panel.isConnected) return;
      requestAnimationFrame(paint);
      if (document.hidden || now - previous < 29 || !size.width || !size.height) return;
      const elapsed = previous ? Math.min((now - previous) / 1000, 0.075) : 0;
      previous = now;
      context.clearRect(0, 0, size.width, size.height);
      clickWaves = clickWaves.filter(({ time }) => now - time < 1250);
      const waves = clickWaves.map(({ x, y, time }) => {
        const lived = (now - time) / 1000;
        return { x, y, radius: 11 + lived * 265, strength: 1 - lived / 1.25 };
      });
      for (const column of columns) {
        const track = size.height + (isIntro ? column.tail * rowSpacing : 0);
        column.y = (column.y + column.speed * elapsed) % track;
        for (let index = 0; index < column.tail; index++) {
          const raw = column.y - index * rowSpacing;
          const y = isIntro ? raw : ((raw % size.height) + size.height) % size.height;
          if (y < 0 || y > size.height) continue;
          const character =
            symbols[
              (column.seed + index * 7 + (index === 0 ? Math.floor(now / 220) : 0)) % symbols.length
            ];
          const bright = variant === 'green' ? 0.27 : 0.43;
          let shiftX = 0;
          let shiftY = 0;
          let highlight = 0;
          for (const ripple of waves) {
            const dx = column.x - ripple.x;
            const dy = y - ripple.y;
            const length = Math.max(1, Math.hypot(dx, dy));
            const distanceFromRing = length - ripple.radius;
            if (Math.abs(distanceFromRing) > 42) continue;
            const strength = Math.exp(-Math.pow(distanceFromRing / 25, 2)) * ripple.strength;
            const push = strength * 27;
            shiftX += (dx / length) * push;
            shiftY += (dy / length) * push;
            highlight += strength * 0.35;
          }
          const opacity = Math.min(0.8, 0.035 + bright * (1 - index / column.tail) + highlight);
          context.fillStyle = 'rgba(' + ink + ',' + opacity + ')';
          context.fillText(character, column.x + shiftX, y + shiftY);
        }
      }
      for (const wave of waves) {
        context.beginPath();
        context.arc(wave.x, wave.y, wave.radius, 0, Math.PI * 2);
        context.strokeStyle = 'rgba(' + ink + ',' + wave.strength * 0.23 + ')';
        context.lineWidth = 1;
        context.stroke();
      }
    }

    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    resize();
    panel.addEventListener('click', clickRipple, { passive: true });
    requestAnimationFrame(paint);

    if (variant === 'intro') {
      window.setTimeout(() => {
        active = false;
        observer.disconnect();
        panel.removeEventListener('click', clickRipple);
        canvas.remove();
      }, 5400);
    }
  }

  function mount() {
    const keycloak = document.querySelector('#keycloak-bg .pf-v5-c-login__container');
    const keycloakBrand = keycloak?.querySelector('#kc-header');
    if (keycloak && keycloakBrand) {
      startRain(keycloak, 'green', true);
      startRain(keycloakBrand, 'white');
    }

    const portalBrand = document.querySelector('main > aside[aria-label="پورتال رستا"]');
    if (portalBrand?.previousElementSibling) {
      startRain(portalBrand.previousElementSibling, 'green');
      startRain(portalBrand, 'white');
    }

    const splash = document.querySelector(
      'html[data-rasta-intro="active"] [data-rasta-intro-overlay], .rasta-kc-splash',
    );
    if (splash && getComputedStyle(splash).visibility !== 'hidden') startRain(splash, 'intro');
  }

  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
  document.addEventListener('rasta:splash-ready', mount);
})();
