(() => {
  'use strict';

  const editor = document.getElementById('editor');
  const edit = document.getElementById('edit');
  const fields = editor.querySelector('fieldset');
  const defaults = {
    headline: 'بازارگاه تأمین کالا و تجهیزات',
    description:
      'دهیاری‌ها، شهرداری‌ها و دیگر سازمان‌ها می‌توانند در رستا قیمت کالا را استعلام کنند، پیشنهادهای تأمین‌کنندگان را مقایسه کنند و سفارش‌ها را تا تحویل پیگیری کنند.',
    about:
      'شرکت رستا نوآور انفورماتیک، رستا را برای مدیریت خرید و تأمین کالا و تجهیزات سازمانی طراحی کرده است. در این سامانه، واحدهای متقاضی، کارشناسان تدارکات و تأمین‌کنندگان متناسب با مسئولیت خود به سوابق درخواست، استعلام، سفارش و تحویل دسترسی دارند.',
  };
  const keys = Object.keys(defaults);
  const number = (value) => value.toLocaleString('fa-IR');
  const tehran = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
    dateStyle: 'long',
    timeStyle: 'medium',
    timeZone: 'Asia/Tehran',
  });

  let state = null;
  let busy = false;
  let conflict = false;
  let working = null;

  function make(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
  }

  function box(className, ...children) {
    const element = make('div', className);
    element.append(...children);
    return element;
  }

  function button(action, label, handler) {
    const element = make('button', '', label);
    element.type = 'button';
    element.dataset.action = action;
    element.onclick = handler;
    return element;
  }

  const badge = make('span', 'st-badge');
  badge.setAttribute('role', 'status');
  const save = button('draft', 'ذخیرهٔ پیش‌نویس', () => sync('draft'));
  const publish = button('publish', 'انتشار تغییرات', null);
  publish.type = 'submit';
  publish.className = 'publish';
  const toolbar = box('st-card st-row st-tools', badge, box('st-actions', save, publish));

  const message = make('p', 'st-message');
  message.setAttribute('role', 'status');
  const retry = button('reload', 'تلاش دوباره', () => sync());
  retry.hidden = true;
  const feedback = box('st-feedback', message, retry);

  const controls = {};
  const counts = {};
  const output = {};
  fields.className = 'st-card st-fields';
  fields.setAttribute('aria-label', 'متن‌های صفحهٔ اصلی');
  fields.querySelector('button').remove();
  const hint = make('p', 'st-note', 'برای نمایش متن پیش‌فرض رستا، کادر را خالی بگذارید.');
  hint.id = 'studioHint';
  const jump = button('preview', 'دیدن پیش‌نمایش', () => screen.focus());
  fields.prepend(box('st-row', make('h2', '', 'متن‌های صفحه'), jump), hint);
  for (const key of keys) {
    const input = (controls[key] = editor.elements.namedItem(key));
    const label = input.closest('label');
    const count = (counts[key] = make('small', 'st-count'));
    count.id = 'studioCount-' + key;
    count.dir = 'ltr';
    input.setAttribute('aria-describedby', hint.id + ' ' + count.id);
    input.placeholder = defaults[key];
    input.autocomplete = 'off';
    const caption = make('span', 'st-row');
    const title = make('span', '', label.textContent.trim());
    title.id = 'studioLabel-' + key;
    input.setAttribute('aria-labelledby', title.id);
    caption.append(title, count);
    label.replaceChildren(caption, input);
    output[key] = make(key === 'headline' ? 'strong' : 'p', 'st-' + key);
    output[key].dataset.preview = key;
    input.onfocus = () => reveal(key);
    input.oninput = () => {
      if (!state || busy) return;
      working[key] = input.value;
      if (!conflict && retry.hidden) message.textContent = '';
      render();
      reveal(key);
    };
  }
  const reset = button('reset', 'بازنشانی ویرایش‌ها', () => {
    if (!confirm('تغییرات ذخیره‌نشده کنار گذاشته شود؟')) return;
    fill(saved());
    notify('آخرین متن ذخیره‌شده به ویرایشگر بازگشت.');
  });
  const discard = button('discard', 'حذف پیش‌نویس', () => {
    if (
      confirm('پیش‌نویس ذخیره‌شده و ویرایش‌های فعلی حذف شوند؟ متن منتشرشده در سایت تغییر نمی‌کند.')
    ) {
      sync('discard');
    }
  });
  fields.append(box('st-row st-reset', reset, discard));

  // The preview contains only the two editable sections of the public page.
  const logo = make('img');
  logo.src = '/brand/rasta.svg';
  logo.alt = '';
  const mast = box(
    'st-row st-mast',
    box('st-mark', logo, 'رستا'),
    make('span', 'st-login', 'ورود به سامانه'),
  );
  const hero = box(
    'st-hero',
    mast,
    box(
      'st-copy',
      make('span', 'st-key', 'سامانه تأمین و خرید سازمانی'),
      make('span', 'st-name', 'رستا'),
      output.headline,
      output.description,
      box('st-links', make('span', '', 'درخواست جلسهٔ معرفی'), make('span', '', 'معرفی خدمات')),
    ),
  );
  const about = box(
    'st-story',
    box('', make('span', 'st-key', 'دربارهٔ ما'), make('strong', '', 'رستا نوآور انفورماتیک')),
    output.about,
  );
  const screen = box('st-screen', hero, about);
  screen.id = 'studioPreview';
  screen.tabIndex = 0;
  screen.setAttribute('role', 'region');
  screen.setAttribute('aria-label', 'پیش‌نمایش صفحهٔ اصلی');
  function reveal(key) {
    const target = output[key].getBoundingClientRect();
    const frame = screen.getBoundingClientRect();
    if (key === 'headline') screen.scrollTop = 0;
    else if (target.top < frame.top || target.bottom > frame.bottom) {
      screen.scrollTop += target.top - frame.top - 48;
    }
  }
  const modes = box('st-modes');
  modes.setAttribute('role', 'group');
  modes.setAttribute('aria-label', 'اندازهٔ پیش‌نمایش');
  function setMode(mode) {
    screen.dataset.device = mode;
    screen.scrollTop = 0;
    for (const option of modes.children) {
      option.setAttribute('aria-pressed', String(option.dataset.action === mode));
    }
  }
  for (const [mode, title] of [
    ['desktop', 'رایانه'],
    ['mobile', 'موبایل'],
  ]) {
    const option = button(mode, title, () => setMode(mode));
    option.setAttribute('aria-controls', screen.id);
    modes.append(option);
  }
  setMode(window.matchMedia?.('(max-width: 560px)').matches ? 'mobile' : 'desktop');
  const back = button('edit', 'بازگشت به ویرایش', () => controls.headline.focus());
  const preview = box(
    'st-card st-preview',
    box('st-row st-heading', make('h2', '', 'پیش‌نمایش زنده'), modes),
    box('st-stage', screen),
    back,
  );

  const versions = make('ol', 'st-list');
  versions.id = 'studioHistory';
  const historyTitle = make('h2', '', 'تاریخچهٔ انتشار');
  const historyPanel = box(
    'st-card st-history',
    box('st-row', historyTitle, make('small', '', 'زمان‌ها به وقت تهران')),
    versions,
  );
  editor.classList.add('studio');
  editor.action = '/site/studio';
  editor.replaceChildren(toolbar, feedback, box('st-grid', fields, preview), historyPanel);

  function saved() {
    return state.draft || state.published;
  }

  function dirty() {
    return !!state && keys.some((key) => working[key] !== saved()[key]);
  }

  function fill(content) {
    working = { ...content };
    for (const key of keys) controls[key].value = working[key];
    render();
  }

  function render() {
    for (const key of keys) {
      const text = working?.[key] || '';
      counts[key].textContent = number(text.length) + ' / ' + number(controls[key].maxLength);
      output[key].textContent = text || defaults[key];
    }
    const changed = dirty();
    const status = busy
      ? 'در حال ارتباط…'
      : conflict
        ? 'نسخهٔ جدید موجود است'
        : !state
          ? 'در انتظار دریافت متن'
          : changed
            ? 'تغییرات ذخیره‌نشده'
            : state.draft
              ? 'پیش‌نویس ذخیره شده'
              : 'نسخهٔ منتشرشده';
    if (badge.textContent !== status) badge.textContent = status;
    badge.classList.toggle('st-unsaved', changed || conflict);
    fields.disabled = !state || busy;
    save.disabled = publish.disabled = !state || busy || conflict;
    reset.disabled = !changed || conflict;
    discard.hidden = !state?.draft;
    discard.disabled = conflict;
    retry.disabled = busy;
    back.disabled = !state || busy;
    for (const control of versions.querySelectorAll('button')) control.disabled = busy || conflict;
    for (const option of modes.children) option.disabled = busy;
  }

  function renderHistory() {
    const rows = state.history.map((version) => {
      const date = new Date(version.created * 1000);
      const time = make('time', '', tehran.format(date));
      time.dateTime = date.toISOString();
      const title = version.content.headline || defaults.headline;
      const restore = button('restore', 'بازیابی در ویرایشگر', () => {
        if (dirty() && !confirm('این نسخه جایگزین ویرایش‌های ذخیره‌نشده شود؟')) return;
        fill(version.content);
        notify('نسخهٔ انتخابی در ویرایشگر باز شد. محتوای سایت تغییر نکرده است.');
        controls.headline.focus();
      });
      restore.dataset.version = version.id;
      restore.setAttribute('aria-label', 'بازیابی در ویرایشگر، ' + time.textContent);
      const row = make('li', 'st-row');
      row.append(box('st-version', make('strong', '', title), time), restore);
      return row;
    });
    versions.replaceChildren(...rows);
    if (!rows.length)
      versions.append(make('li', 'st-note', 'هنوز نسخه‌ای در تاریخچه ثبت نشده است.'));
  }

  function notify(text, error = false) {
    message.textContent = text;
    feedback.classList.toggle('st-error', error);
    if (!editor.hidden && text) feedback.scrollIntoView?.({ block: 'nearest' });
  }

  function validContent(content) {
    return content && keys.every((key) => typeof content[key] === 'string');
  }

  async function sync(action) {
    if (busy || (action && (!state || conflict))) return;
    const previousFocus = document.activeElement;
    const keep = !action && state && (dirty() || conflict);
    busy = true;
    retry.hidden = true;
    render();
    notify(action ? 'در حال ثبت تغییرات…' : 'در حال دریافت محتوا…');
    try {
      // Keep the HTTP status so a conflict can be resolved without a blind retry.
      const response = await fetch(
        '/site/studio',
        action
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action, revision: state.revision, content: working }),
            }
          : { cache: 'no-store' },
      );
      const data = await response.json().catch(() => null);
      if (response.status === 409) conflict = true;
      if (!response.ok || data?.error) {
        throw new Error(data?.error || 'درخواست انجام نشد.');
      }
      if (
        !Number.isFinite(data?.revision) ||
        !validContent(data.published) ||
        !(data.draft === null || validContent(data.draft)) ||
        !Array.isArray(data.history) ||
        !data.history.every(
          (item) =>
            Number.isFinite(item?.created) &&
            Number.isFinite(new Date(item.created * 1000).getTime()) &&
            validContent(item.content),
        )
      ) {
        throw new Error('پاسخ سرویس معتبر نیست.');
      }
      state = data;
      conflict = false;
      if (!keep) fill(saved());
      renderHistory();
      const notes = {
        publish: 'تغییرات در صفحهٔ اصلی منتشر شد.',
        draft: 'پیش‌نویس ذخیره شد. سایت تغییری نکرد.',
        discard: 'پیش‌نویس حذف شد و متن منتشرشده به ویرایشگر بازگشت.',
      };
      notify(
        notes[action] ||
          (keep
            ? 'نسخهٔ تازه دریافت شد. ویرایش‌های شما حفظ شد. برای دیدن متن ذخیره‌شده، ویرایش‌ها را بازنشانی کنید.'
            : ''),
      );
    } catch (error) {
      const reason = /[آ-ی]/.test(error.message) ? error.message : 'ارتباط با سامانه برقرار نشد.';
      retry.hidden = !!state && !conflict;
      retry.textContent = state ? 'دریافت نسخهٔ تازه با حفظ ویرایش‌ها' : 'تلاش دوباره';
      notify(
        reason +
          (conflict
            ? ' محتوا تغییر کرده است. پیش از ثبت دوباره، نسخهٔ تازه را دریافت کنید.'
            : state
              ? ' ویرایش‌های شما حفظ شد.'
              : ''),
        true,
      );
    } finally {
      busy = false;
      render();
      if (
        !editor.hidden &&
        editor.contains(previousFocus) &&
        document.activeElement === document.body
      ) {
        const next = !retry.hidden
          ? retry
          : previousFocus.hidden
            ? controls.headline
            : previousFocus;
        next.focus({ preventScroll: true });
      }
    }
  }

  edit.onclick = () => {
    tab(true);
    if (!state) return sync();
  };
  editor.onsubmit = (event) => {
    event.preventDefault();
    if (
      !busy &&
      state &&
      !conflict &&
      confirm(
        'این متن‌ها جایگزین محتوای فعلی صفحهٔ اصلی شوند؟ تغییرات برای همهٔ بازدیدکنندگان قابل مشاهده خواهد بود.',
      )
    ) {
      return sync('publish');
    }
  };
  window.addEventListener('beforeunload', (event) => {
    if (dirty() || (busy && state)) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  // On a direct #edit load, desk.js may already have started the legacy GET.
  // Its last operation enables the first fieldset. Observe a disabled sentinel
  // so even a response after the real controls are enabled signals completion.
  if (!editor.hidden) {
    if (typeof loaded !== 'undefined' && !loaded) {
      const sentinel = make('fieldset');
      sentinel.hidden = sentinel.disabled = true;
      editor.prepend(sentinel);
      const pending = new MutationObserver(() => {
        pending.disconnect();
        sentinel.remove();
        for (const key of keys) controls[key].value = working?.[key] || '';
      });
      pending.observe(sentinel, { attributes: true, attributeFilter: ['disabled'] });
    }
    edit.onclick();
  }
})();
