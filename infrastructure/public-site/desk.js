(() => {
  const get = (id) => document.getElementById(id);
  const dash = get('dashboard'),
    menu = document.querySelector('.tabs'),
    home = menu.querySelector('a');
  function show(active) {
    dash.hidden = !active;
    home.classList.toggle('on', active);
    if (active) {
      get('contacts').hidden = get('editor').hidden = get('notice').hidden = true;
      get('inbox').setAttribute('aria-pressed', 'false');
    }
  }
  show(true);
  menu.addEventListener('click', (e) => {
    const target = e.target.closest('button');
    if (!target) return;
    show(false);
    get('pageTitle').textContent = target.textContent;
    if (!['form-builder', 'article-builder'].includes(target.id)) get('notice').hidden = false;
    window.scrollTo(0, 0);
  });
  get('goForms').onclick = () => get('form-builder').click();
  get('goNews').onclick = () => get('article-builder').click();
  fetch('/site/summary')
    .then(async (r) => {
      if (!r.ok) throw Error();
      return r.json();
    })
    .then((stats) => {
      for (const [id, title, link] of [
        ['contacts', 'درخواست تماس جدید', 'inbox'],
        ['answers', 'پاسخ جدید', 'form-builder'],
        ['forms', 'فرم منتشرشده', 'form-builder'],
        ['articles', 'مطلب منتشرشده', 'article-builder'],
      ]) {
        const b = document.createElement('button'),
          n = document.createElement('strong');
        n.textContent = (stats[id] || 0).toLocaleString('fa');
        b.append(n, title);
        b.onclick = () => get(link).click();
        get('metrics').append(b);
      }
    })
    .catch(() => (get('metrics').textContent = 'دریافت آمار مقدور نیست.'));
})();
document.getElementById('cmsLogout').onclick = async function () {
  if (!confirm('با خروج از حساب، نشست شما در سامانه و مدیریت محتوا پایان می‌یابد. ادامه می‌دهید؟'))
    return;
  this.disabled = true;
  try {
    const r = await fetch('/platform', { cache: 'no-store', redirect: 'error' });
    if (!r.ok) throw Error();
    const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
    const input = doc.querySelector('form[action="/auth/logout"] input[name="csrf"]');
    if (!input?.value) throw Error();
    const f = document.createElement('form');
    f.method = 'post';
    f.action = '/auth/logout';
    const c = document.createElement('input');
    c.type = 'hidden';
    c.name = 'csrf';
    c.value = input.value;
    f.append(c);
    document.body.append(f);
    f.submit();
  } catch {
    this.disabled = false;
    alert('خروج تأیید نشد. لطفاً صفحه را دوباره بارگذاری کنید.');
  }
};
(() => {
  const ids = ['inbox', 'edit', 'form-builder', 'article-builder'];
  document.querySelector('.tabs').addEventListener('click', (e) => {
    const id = e.target.closest('button')?.id;
    if (ids.includes(id)) history.replaceState(null, '', '#' + id);
  });
  const tab = location.hash.slice(1);
  if (ids.includes(tab)) document.getElementById(tab).click();
})();
