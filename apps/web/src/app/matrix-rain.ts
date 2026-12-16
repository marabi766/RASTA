type Column = { x: number; y: number; speed: number; tail: number; seed: number };
type Wave = { x: number; y: number; time: number };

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

export function startRain(
  panel: HTMLElement,
  variant: 'intro' | 'green' | 'white',
): (() => void) | undefined {
  if (
    typeof ResizeObserver === 'undefined' ||
    panel.querySelector(':scope > canvas.rasta-rain-layer')
  )
    return;
  const isIntro = variant === 'intro';
  const canvas = document.createElement('canvas');
  canvas.className = isIntro
    ? 'rasta-rain-layer rasta-rain-gutter'
    : 'rasta-rain-layer rasta-rain-sparse';
  canvas.setAttribute('aria-hidden', 'true');
  const drawing = canvas.getContext('2d', { alpha: true });
  if (!drawing) return;
  const context = drawing;
  panel.classList.add('rasta-rain-panel');
  panel.prepend(canvas);
  const columnSpacing = isIntro ? 25 : 52;
  const rowSpacing = isIntro ? 20 : 34;
  const ink = variant === 'green' ? '23,126,100' : '255,255,255';
  const size = { width: 0, height: 0 };
  let columns: Column[] = [];
  let clickWaves: Wave[] = [];
  let previous = 0;
  let frame: number;

  function resize(): void {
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
      y: Math.random() * (size.height + 350),
      speed: 57 + Math.random() * 106,
      tail: isIntro ? 7 + Math.floor(Math.random() * 11) : 5 + Math.floor(Math.random() * 5),
      seed: Math.floor(Math.random() * symbols.length),
    }));
  }

  function clickRipple(event: MouseEvent): void {
    if (
      event.button !== 0 ||
      !(event.target instanceof Element) ||
      event.target.closest('input, button, a, select, textarea, label')
    )
      return;
    const box = canvas.getBoundingClientRect();
    const x = event.clientX - box.left;
    const y = event.clientY - box.top;
    if (x < 0 || y < 0 || x > box.width || y > box.height) return;
    clickWaves.push({ x, y, time: performance.now() });
    if (clickWaves.length > 4) clickWaves.shift();
  }

  function paint(now: number): void {
    if (!panel.isConnected) {
      stop();
      return;
    }
    frame = window.requestAnimationFrame(paint);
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
      const track = size.height + column.tail * rowSpacing;
      column.y = (column.y + column.speed * elapsed) % track;
      for (let index = 0; index < column.tail; index++) {
        const y = column.y - index * rowSpacing;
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
        context.fillText(character ?? '', column.x + shiftX, y + shiftY);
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

  frame = window.requestAnimationFrame(paint);

  function stop(): void {
    window.cancelAnimationFrame(frame);
    observer.disconnect();
    panel.removeEventListener('click', clickRipple);
    canvas.remove();
    panel.classList.remove('rasta-rain-panel');
  }
  return stop;
}
