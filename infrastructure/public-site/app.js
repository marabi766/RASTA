/* global document, fetch, sessionStorage, AbortController, setTimeout, clearTimeout, FormData, crypto, Node, HTMLDetailsElement, MouseEvent */
/** @param {string} selector */
function q(selector) {
  const element = document.querySelector(selector);
  if (!element) throw Error('Missing page element');
  return element;
}
const menu = q('nav'),
  toggle = /** @type {HTMLButtonElement} */ (q('#toggle'));
/** @param {boolean} on */
function show(on) {
  menu.classList.toggle('show', on);
  toggle.setAttribute('aria-expanded', String(on));
}
toggle.onclick = () => show(!menu.classList.contains('show'));
document.addEventListener('click', (e) => {
  if (e.target instanceof Node && !toggle.contains(e.target)) show(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    show(false);
    toggle.focus();
  }
});
fetch('/site/content')
  .then((r) => r.json())
  .then((data) => {
    for (const k of ['headline', 'description', 'about'])
      if (data[k]) q('#' + k).textContent = data[k];
  })
  .catch(() => {});
const serviceLinks = document.querySelectorAll('.service-index a');
const serviceDetails = document.querySelectorAll('#services details');
const symbol = q('#symbol');
/** @param {HTMLDetailsElement} active */
function describeService(active) {
  for (const other of serviceDetails) {
    if (other !== active && other.hasAttribute('open')) other.removeAttribute('open');
  }
  symbol.setAttribute('href', '#icon-' + active.id.slice('service-'.length));
}
/** @param {string} hash @param {boolean} focus */
function visitService(hash, focus) {
  const panel = document.getElementById(hash.slice(1));
  if (!(panel instanceof HTMLDetailsElement) || !panel.matches('#services details')) return;
  panel.open = true;
  describeService(panel);
  if (focus) panel.querySelector('summary')?.focus({ preventScroll: true });
  const area = q('#services .two');
  const viewport = document.documentElement.clientHeight;
  const target = area.getBoundingClientRect().height + 48 <= viewport ? area : panel;
  target.scrollIntoView?.({ block: target === panel ? 'start' : 'center' });
}
for (const el of serviceDetails) {
  el.addEventListener('toggle', () => {
    if (el instanceof HTMLDetailsElement && el.open) describeService(el);
  });
}
for (const link of serviceLinks) {
  link.addEventListener('click', (event) => {
    if (
      !(event instanceof MouseEvent) ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey ||
      event.button !== 0
    )
      return;
    const hash = link.getAttribute('href');
    if (!hash) return;
    event.preventDefault();
    if (document.location.hash !== hash) document.defaultView?.history.pushState(null, '', hash);
    visitService(hash, true);
  });
}
function followServiceHash() {
  if (document.location.hash.startsWith('#service-')) visitService(document.location.hash, false);
}
document.defaultView?.addEventListener('hashchange', followServiceHash);
followServiceHash();

const form = /** @type {HTMLFormElement} */ (q('#contact form')),
  out = q('#contact form output'),
  send = /** @type {HTMLButtonElement} */ (q('#contact form button')),
  fields = /** @type {NodeListOf<HTMLInputElement | HTMLTextAreaElement>} */ (
    form.querySelectorAll('input, textarea')
  );
const contactSlot = 'rasta.contact.pending';
const contactTimeoutMs = 30000;
/** @type {string | null} */
let pendingKey = null;
try {
  pendingKey = sessionStorage.getItem(contactSlot);
} catch {
  // Storage may be blocked. Same-page retries still use the in-memory key.
}
/** @param {string | null} key */
function rememberContact(key) {
  pendingKey = key;
  try {
    if (key) sessionStorage.setItem(contactSlot, key);
    else sessionStorage.removeItem(contactSlot);
  } catch {
    // Never persist contact details or fall back to shared local storage.
  }
}
const uncertain = 'ثبت درخواست تأیید نشد. برای بررسی و تلاش دوباره، همان اطلاعات را ارسال کنید.';
if (pendingKey) out.textContent = uncertain;

const startNew = document.createElement('button');
startNew.type = 'button';
startNew.className = 'button';
startNew.textContent = 'شروع درخواست جدید';
startNew.onclick = () => {
  rememberContact(null);
  startNew.remove();
  out.className = '';
  out.textContent = 'برای ثبت درخواست جدید، اطلاعات را بررسی و دوباره ارسال کنید.';
  send.focus();
};

/** @param {SubmitEvent} e */
form.onsubmit = async (e) => {
  e.preventDefault();
  if (send.disabled) return;
  send.disabled = true;
  startNew.remove();
  fields.forEach((field) => (field.readOnly = true));
  out.textContent = 'در حال ارسال…';
  out.className = '';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), contactTimeoutMs);
  try {
    const data = Object.fromEntries(new FormData(form));
    data.phone = String(data.phone).replace(/[\s-]/g, '');
    const key = pendingKey || crypto.randomUUID();
    if (!pendingKey) rememberContact(key);
    const r = await fetch('/site/contact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(data),
      signal: controller.signal,
      redirect: 'error',
    });
    const result = await r.json();
    if (r.status !== 201 || result?.ok !== true) {
      out.className = 'error';
      out.textContent =
        [400, 403, 409, 429].includes(r.status) && typeof result?.error === 'string'
          ? result.error
          : uncertain;
      if (r.status === 409) out.after(startNew);
      return;
    }
    rememberContact(null);
    form.reset();
    out.textContent = 'درخواست شما ثبت شد. برای هماهنگی با شما تماس می‌گیریم.';
  } catch {
    out.className = 'error';
    out.textContent = uncertain;
  } finally {
    clearTimeout(timeout);
    fields.forEach((field) => (field.readOnly = false));
    send.disabled = false;
  }
};
