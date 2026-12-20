const q = (s) => document.querySelector(s),
  menu = q('nav'),
  toggle = q('#toggle');
function show(on) {
  menu.classList.toggle('show', on);
  toggle.setAttribute('aria-expanded', String(on));
}
toggle.onclick = () => show(!menu.classList.contains('show'));
document.addEventListener('click', (e) => {
  if (!toggle.contains(e.target)) show(false);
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
const paths = [
  q('#symbol').getAttribute('d'),
  'M-40-54H28L40-42V54H-40ZM-24-30H18M-24-10H9M-21 17L-8 30L21 1',
  'M0-57L27-42V-12L0 3L-27-12V-42ZM-30-3L-3 12V42L-30 57L-57 42V12ZM30-3L57 12V42L30 57L3 42V12Z',
  'M-60-34H14V24H-60ZM14-15H40L59 6V24H14ZM-26 30a11 11 0 1 1-22 0a11 11 0 1 1 22 0M48 30a11 11 0 1 1-22 0a11 11 0 1 1 22 0',
];
const items = document.querySelectorAll('details');
items.forEach(
  (d, i) =>
    (d.ontoggle = () => {
      if (d.open) {
        items.forEach((x) => {
          if (x !== d) x.open = false;
        });
        q('#symbol').setAttribute('d', paths[i]);
      }
    }),
);
const form = q('form'),
  out = q('output'),
  send = q('form button');
form.onsubmit = async (e) => {
  e.preventDefault();
  if (send.disabled) return;
  send.disabled = true;
  out.textContent = 'در حال ارسال…';
  out.className = '';
  try {
    const data = Object.fromEntries(new FormData(form));
    data.phone = data.phone.replace(/[\s-]/g, '');
    const r = await fetch('/site/contact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const result = await r.json();
    if (!r.ok || !result.ok) throw Error(result.error || 'ثبت درخواست انجام نشد.');
    form.reset();
    out.textContent = 'درخواست شما ثبت شد. برای هماهنگی با شما تماس می‌گیریم.';
  } catch (err) {
    out.className = 'error';
    out.textContent = /[آ-ی]/.test(err.message)
      ? err.message
      : 'ارتباط برقرار نشد. لطفاً دوباره تلاش کنید.';
  } finally {
    send.disabled = false;
  }
};
