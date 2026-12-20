(() => {
  const el = (tag, txt = '', cls = '') => {
    const a = document.createElement(tag);
    a.textContent = txt;
    a.className = cls;
    return a;
  };
  const q = (s) => document.querySelector(s),
    fa = (n) => n.toLocaleString('fa-IR');
  const api = async (path, data) => {
    const policy = { mode: 'same-origin', redirect: 'error', cache: 'no-store' };
    const r = await fetch(
      '/site/' + path,
      data
        ? {
            ...policy,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
          }
        : policy,
    );
    const j = await r.json();
    if (!r.ok)
      throw Object.assign(Error(j.error || 'ثبت اطلاعات انجام نشد.'), {
        stale: j.code === 'STALE_FORM' || r.status === 401 || r.status === 404,
      });
    return j;
  };
  const dialog = q('#reader'),
    body = q('#reading');
  function open(title) {
    body.replaceChildren();
    q('#topic').textContent = title;
    dialog.showModal();
    dialog.scrollTop = 0;
    document.body.classList.add('reading');
  }
  dialog.onclose = () => document.body.classList.remove('reading');
  q('#dismiss').onclick = () => dialog.close();
  const image = (src) => {
    const i = el('img');
    i.src = src.startsWith('/site/media/')
      ? src
      : '/site/' + (src === 'road' ? 'scene' : src) + '.svg';
    i.alt = '';
    i.loading = 'lazy';
    return i;
  };
  const submitted = new WeakSet();
  function reloadPrompt(target, message) {
    const reload = el('button', 'بارگذاری دوبارهٔ صفحه', 'button');
    reload.onclick = () => location.reload();
    target.replaceChildren(el('p', message), reload);
  }
  function viewForm(f) {
    open(f.title);
    if (submitted.has(f))
      return reloadPrompt(body, 'برای ارسال پاسخ جدید، صفحه را دوباره بارگذاری کنید.');
    body.append(el('small', f.group), el('p', f.description));
    const form = el('form');
    form.method = 'post';
    form.action = '/site/answers';
    const entries = [];
    for (const field of f.fields) {
      const { type, label, options, required } = field;
      const line = el('fieldset');
      line.append(el('legend', label + (required ? ' *' : '')));
      const els = [];
      if (['radio', 'checkbox'].includes(type)) {
        for (const choice of options) {
          const l = el('label', '', 'pick'),
            c = el('input');
          c.type = type;
          c.value = choice;
          c.name = 'answer_' + field.key;
          c.required = type === 'radio' && required;
          l.append(c, document.createTextNode(choice));
          line.append(l);
          els.push(c);
        }
      } else {
        const c = el(['select', 'textarea'].includes(type) ? type : 'input');
        if (type === 'select') {
          c.add(new Option('انتخاب کنید', ''));
          for (const option of options) c.add(new Option(option, option));
        } else if (type === 'textarea') {
          c.rows = 4;
          c.maxLength = 4000;
        } else {
          c.type = type === 'number' ? 'text' : type;
          if (type === 'number') c.inputMode = 'decimal';
          c.maxLength = 512;
          if (type === 'tel') {
            c.dir = 'ltr';
            c.pattern = '[+0-9۰-۹٠-٩ ()\\-]{7,32}';
          }
        }
        c.required = required;
        c.setAttribute('aria-label', label);
        line.append(c);
        els.push(c);
      }
      form.append(line);
      entries.push({ field, els });
    }
    const note = el('div', 'ستاره (*) نشان‌دهندهٔ فیلدهای الزامی است.', 'hint'),
      send = el('button', 'ثبت و ارسال', 'button'),
      status = el('div', '', 'result');
    status.setAttribute('role', 'status');
    form.prepend(note);
    form.append(send, status);
    body.append(form);
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (send.disabled) return;
      const answers = Object.create(null);
      for (const { field, els } of entries) {
        const selected = els.filter((i) => i.checked).map((i) => i.value);
        const val =
          field.type === 'checkbox'
            ? selected
            : field.type === 'radio'
              ? selected[0] || ''
              : els[0].value.trim();
        if (field.required && !val.length) {
          els[0].focus();
          status.textContent = 'تکمیل «' + field.label + '» الزامی است.';
          return;
        }
        answers[field.key] = val;
      }
      send.disabled = true;
      status.textContent = 'در حال ثبت اطلاعات…';
      try {
        const result = await api('answers', { formId: f.id, answers, website: '', nonce: f.nonce });
        if (!result.ok || (f.nonce && !result.reference)) throw Error('ثبت پاسخ تأیید نشد.');
        if (f.nonce) submitted.add(f);
        if (!body.contains(form)) return;
        body.replaceChildren(el('p', 'پاسخ شما با موفقیت ثبت شد.', 'success'));
        dialog.scrollTop = 0;
      } catch (err) {
        if (err.stale) {
          const message = 'فرم یا دسترسی شما تغییر کرده است. صفحه را دوباره بارگذاری کنید.';
          const groups = q('#groups');
          groups.onchange = null;
          groups.replaceChildren();
          groups.disabled = true;
          reloadPrompt(q('#formlist'), message);
          if (body.querySelector('form')) {
            q('#topic').textContent = 'فرم‌ها';
            reloadPrompt(body, message);
          }
          return;
        }
        status.textContent = /[آ-ی]/.test(err.message)
          ? err.message
          : 'ثبت پاسخ انجام نشد. لطفاً اتصال به اینترنت را بررسی کنید.';
        send.disabled = false;
      }
    };
  }
  api('articles')
    .then(({ articles }) => {
      if (!articles.length) return;
      q('#guides').hidden = false;
      for (const a of articles) {
        const b = el('button', '', 'story');
        if (Number.isSafeInteger(a.id) && a.id > 0) b.dataset.guideId = String(a.id);
        b.append(image(a.image), el('strong', a.title), el('span', 'مطالعهٔ مطلب'));
        b.onclick = () => {
          open(a.title);
          body.append(image(a.image));
          for (const s of a.body.split(/\n+/)) if (s.trim()) body.append(el('p', s));
        };
        q('#library').append(b);
      }
    })
    .catch(() => (q('#guides').hidden = true));
  api('forms')
    .then(({ forms, signedIn }) => {
      const groups = q('#groups'),
        list = q('#formlist');
      const requested = new URLSearchParams(location.search).get('form');
      if (!signedIn) {
        const login = el('a', 'ورود برای مشاهدهٔ فرم‌های اختصاصی', 'text');
        login.href =
          '/auth/login?returnTo=' +
          encodeURIComponent(
            '/site/' + (/^[0-9]+$/.test(requested || '') ? '?form=' + requested : '') + '#forms',
          );
        list.after(login);
      }
      const chosen = forms.find((f) => String(f.id) === requested);
      function render() {
        list.replaceChildren();
        for (const f of forms.filter((f) => !groups.value || groups.value === f.group)) {
          const b = el('button', '', 'formrow');
          b.append(
            el('span', f.group + (f.restricted ? ' · اختصاصی' : '')),
            el('strong', f.title),
            el('small', fa(f.fields.length) + ' پرسش'),
            el('b', 'تکمیل فرم'),
          );
          b.onclick = () => viewForm(f);
          list.append(b);
        }
        if (!forms.length) list.append(el('p', 'در حال حاضر فرمی برای تکمیل منتشر نشده است.'));
      }
      for (const g of new Set(forms.map((f) => f.group).filter(Boolean)))
        groups.add(new Option(g, g));
      groups.onchange = render;
      render();
      if (chosen) viewForm(chosen);
      else if (requested)
        list.prepend(el('p', 'فرم درخواستی در دسترس نیست یا مجوز مشاهدهٔ آن را ندارید.'));
    })
    .catch(
      () =>
        (q('#formlist').textContent =
          'دریافت فهرست فرم‌ها مقدور نیست. لطفاً صفحه را دوباره بارگذاری کنید.'),
    );
})();
