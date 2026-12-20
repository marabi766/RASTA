(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const node = (tag, txt = '', cls = '') => {
    const n = document.createElement(tag);
    n.textContent = txt;
    if (cls) n.className = cls;
    return n;
  };
  const wrap = (cls, ...children) => {
    const n = node('div', '', cls);
    n.append(...children);
    return n;
  };
  const btn = (label, fn, cls = '') => {
    const b = node('button', label, cls);
    b.type = 'button';
    b.onclick = fn;
    return b;
  };
  const num = (n) => n.toLocaleString('fa-IR');
  const types = {
    text: 'متن کوتاه',
    textarea: 'متن بلند',
    tel: 'شماره تماس',
    email: 'ایمیل',
    number: 'عدد',
    date: 'تاریخ',
    select: 'فهرست کشویی',
    radio: 'تک‌گزینه‌ای',
    checkbox: 'چندگزینه‌ای',
  };
  const multiple = (t) => ['select', 'radio', 'checkbox'].includes(t);
  const images = {
    road: 'جاده و ناوگان',
    parts: 'قطعات',
    group: 'خرید تجمیعی',
    quote: 'استعلام',
    fleet: 'ناوگان',
  };
  const states = { new: 'جدید', following: 'در حال پیگیری', closed: 'پایان‌یافته' };
  const date = (n) =>
    new Intl.DateTimeFormat('fa-IR', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'Asia/Tehran',
    }).format(n * 1000);
  const key = () => 'f' + crypto.randomUUID().replaceAll('-', '');
  const fresh = (label = '', type = 'text') => ({
    key: key(),
    label,
    type,
    options: [],
    required: true,
  });
  const tabbar = $('.tabs'),
    root = node('section', '', 'builder'),
    msg = node('div', '', 'b-alert'),
    view = node('div');
  msg.setAttribute('role', 'status');
  root.append(msg, view);
  $('main').append(root);
  root.hidden = true;
  const dialog = node('dialog', '', 'builder b-preview');
  dialog.setAttribute('aria-label', 'پیش‌نمایش');
  document.body.append(dialog);
  let article = false,
    dirty = false,
    saving = false,
    version = 0;
  const tabs = [btn('فرم‌ساز', () => enter(false)), btn('مطالب سایت', () => enter(true))];
  tabs[0].id = 'form-builder';
  tabs[1].id = 'article-builder';
  tabbar.append(...tabs);
  const notify = (txt, failed = false) => {
    msg.textContent = txt;
    msg.classList.toggle('b-error', failed);
    if (txt) msg.scrollIntoView({ block: 'nearest' });
  };
  const error = (e) =>
    notify(
      /[آ-ی]/.test(e.message) ? e.message : 'ارتباط با سامانه برقرار نشد. دوباره تلاش کنید.',
      true,
    );
  async function api(path, data) {
    const r = await fetch(
      '/site/' + path,
      data
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
          }
        : { cache: 'no-store' },
    );
    if (r.status === 403) throw Error('نشست مدیر معتبر نیست. دوباره وارد شوید.');
    const result = await r.json();
    if (!r.ok || result.error) throw Error(result.error || 'عملیات انجام نشد.');
    return result;
  }
  const leave = () =>
    !saving && (!dirty || confirm('تغییرات ذخیره نشده‌اند. از ویرایش خارج می‌شوید؟'));
  window.addEventListener('beforeunload', (e) => {
    if (dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  tabbar.addEventListener(
    'click',
    (e) => {
      if (!e.target.closest('#edit,#inbox') || root.hidden) return;
      if (!leave()) {
        e.stopImmediatePropagation();
        return;
      }
      version++;
      dirty = false;
      root.hidden = true;
      view.replaceChildren();
      $('#notice').hidden = false;
      tabs.forEach((t) => t.setAttribute('aria-pressed', 'false'));
    },
    true,
  );
  function enter(isArticle) {
    if (!leave()) return;
    article = isArticle;
    dirty = false;
    for (const id of ['contacts', 'editor', 'notice']) $('#' + id).hidden = true;
    root.hidden = false;
    tabbar
      .querySelectorAll('button')
      .forEach((t) => t.setAttribute('aria-pressed', String(t === tabs[+article])));
    index();
  }
  function choices(opts, val, fn, label) {
    const n = node('select');
    n.setAttribute('aria-label', label);
    for (const [k, t] of Object.entries(opts)) n.add(new Option(t, k));
    n.value = val;
    n.onchange = () => fn(n.value);
    return n;
  }
  function input(obj, k, title, limit, rows = 0, required = true) {
    const l = node('label', title),
      n = node(rows ? 'textarea' : 'input');
    n.value = obj[k] || '';
    n.maxLength = limit;
    n.required = required;
    if (rows) n.rows = rows;
    n.oninput = () => {
      obj[k] = n.value;
    };
    l.append(n);
    return l;
  }
  const imageFor = (item) => {
    const i = node('img');
    i.alt = images[item.image] || '';
    i.src = /^\/site\/media\/[a-f0-9]{64}\.webp$/.test(item.image)
      ? item.image
      : '/site/' + (item.image === 'road' ? 'scene' : item.image) + '.svg';
    return i;
  };
  const labelOf = (x) => (article ? 'مطلب' : 'فرم');
  const endpoint = () => (article ? 'manage-articles' : 'manage-forms');
  async function index(note = '') {
    const stamp = ++version;
    dirty = false;
    notify(note);
    const title = article ? 'مطالب سایت' : 'فرم‌های مخاطبان';
    const add = btn(
      article ? '＋ مطلب جدید' : '＋ فرم جدید',
      () =>
        editor(
          article
            ? { title: '', image: 'road', body: '' }
            : {
                title: '',
                group: '',
                description: '',
                fields: [fresh('نام و نام خانوادگی'), fresh('شماره تماس', 'tel')],
              },
        ),
      'publish',
    );
    const list = node('div');
    view.replaceChildren(wrap('b-row', node('h2', title), add), list);
    if (!article)
      list.append(
        node(
          'p',
          'گروه مخاطب برای دسته‌بندی است. همهٔ بازدیدکنندگان می‌توانند فرم منتشرشده را ببینند و تکمیل کنند.',
          'b-muted',
        ),
      );
    const load = node('p', 'در حال دریافت…');
    list.append(load);
    try {
      const data = await api(endpoint());
      if (stamp !== version) return;
      load.remove();
      const records = article ? data.articles : data.forms;
      if (!records.length) {
        list.append(
          node(
            'article',
            article ? 'هنوز مطلبی ثبت نشده است.' : 'برای شروع «فرم جدید» را انتخاب کنید.',
          ),
        );
        return;
      }
      const query = node('input');
      query.type = 'search';
      query.placeholder = article ? 'جست‌وجوی عنوان مطلب' : 'جست‌وجوی عنوان یا گروه';
      query.setAttribute('aria-label', query.placeholder);
      const entries = node('div');
      list.append(query, entries);
      const filter = () => {
        entries.replaceChildren();
        for (const x of records.filter((x) =>
          (x.title + ' ' + (x.group || '')).includes(query.value.trim()),
        )) {
          const box = node('article'),
            tools = wrap('b-actions'),
            title = node('h3', x.title),
            flag = node(
              'span',
              x.published ? 'منتشر شده' : 'پیش‌نویس',
              x.published ? 'b-live' : 'b-muted',
            );
          box.append(wrap('b-row', title, flag));
          if (article) box.append(wrap('b-thumb', imageFor(x), node('span', x.body.slice(0, 105))));
          else box.append(node('small', x.group + ' · ' + num(x.fields.length) + ' فیلد'));
          tools.append(
            btn('ویرایش', () => editor(structuredClone(x))),
            btn('پیش‌نمایش', () => preview(x)),
            btn('ساخت کپی', () =>
              editor({
                ...structuredClone(x),
                id: undefined,
                published: false,
                title: ('کپی ' + x.title).slice(0, 160),
              }),
            ),
          );
          if (!article) {
            tools.append(btn('پاسخ‌ها', () => answers(x, 1), 'b-accent'));
            if (x.published) {
              const url = location.origin + '/site/?form=' + x.id + '#forms';
              tools.append(
                btn('کپی پیوند', async () => {
                  try {
                    await navigator.clipboard.writeText(url);
                    notify('پیوند فرم کپی شد.');
                  } catch {
                    prompt('پیوند فرم', url);
                  }
                }),
              );
            }
          }
          box.append(tools);
          entries.append(box);
        }
        if (!entries.childElementCount) entries.append(node('p', 'موردی پیدا نشد.'));
      };
      query.oninput = filter;
      filter();
    } catch (e) {
      if (stamp === version) {
        load.remove();
        error(e);
      }
    }
  }
  function preview(obj) {
    const body = node('div');
    body.append(node('h2', obj.title || 'بدون عنوان'));
    if (article) body.append(imageFor(obj), node('p', obj.body));
    else {
      body.append(node('small', obj.group), node('p', obj.description));
      for (const f of obj.fields) {
        const g = node('fieldset'),
          name = f.label + (f.required ? ' *' : '');
        g.append(node('legend', name));
        if (f.type === 'select')
          g.append(
            choices(Object.fromEntries(f.options.map((t, i) => [i, t])), '', () => {}, name),
          );
        else if (multiple(f.type))
          for (const t of f.options) {
            const l = node('label', t, 'b-check'),
              n = node('input');
            n.type = f.type;
            n.name = f.key;
            l.prepend(n);
            g.append(l);
          }
        else {
          const i = node(f.type === 'textarea' ? 'textarea' : 'input');
          if (f.type !== 'textarea') i.type = f.type;
          i.setAttribute('aria-label', name);
          g.append(i);
        }
        body.append(g);
      }
    }
    dialog.replaceChildren(
      wrap(
        'b-row',
        node('strong', 'پیش‌نمایش'),
        btn('بستن', () => dialog.close()),
      ),
      body,
    );
    dialog.showModal();
    dialog.scrollTop = 0;
  }
  function editor(obj) {
    version++;
    notify('');
    dirty = !obj.id;
    const form = node('form'),
      controls = node('fieldset'),
      fields = node('div');
    form.oninput = form.onchange = () => {
      dirty = true;
    };
    form.onsubmit = (e) => e.preventDefault();
    form.append(controls);
    const back = btn('بازگشت به فهرست', () => {
      if (leave()) index();
    });
    view.replaceChildren(
      wrap('b-row', node('h2', (obj.id ? 'ویرایش ' : 'ساخت ') + labelOf()), back),
      form,
    );
    controls.append(input(obj, 'title', 'عنوان ' + labelOf(), 160));
    if (article) {
      const img = imageFor(obj),
        picker = choices(
          images,
          obj.image,
          (v) => {
            obj.image = v;
            img.src = imageFor(obj).src;
          },
          'تصویر مطلب',
        );
      function selectPhoto(path) {
        for (const option of Array.from(picker.options))
          if (option.value.startsWith('/site/media/')) option.remove();
        picker.add(new Option('تصویر بارگذاری‌شده', path));
        picker.value = obj.image = path;
        img.src = path;
      }
      if (obj.image.startsWith('/site/media/')) selectPhoto(obj.image);
      const upload = node('input'),
        caption = node('label', 'یا بارگذاری تصویر دلخواه');
      upload.type = 'file';
      upload.accept = 'image/jpeg,image/png,image/webp';
      caption.append(upload);
      upload.onchange = async () => {
        const f = upload.files[0];
        if (!f) return;
        upload.value = '';
        if (!upload.accept.split(',').includes(f.type) || f.size > 3 * 1024 * 1024)
          return notify('فرمت یا حجم فایل مجاز نیست.', true);
        saving = controls.disabled = true;
        notify('در حال بارگذاری تصویر…');
        try {
          const data = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(Error('خواندن فایل ممکن نشد.'));
            reader.readAsDataURL(f);
          });
          const result = await api('upload', { data });
          if (!/^\/site\/media\/[a-f0-9]{64}\.webp$/.test(result.image))
            throw Error('نشانی تصویر معتبر نیست.');
          selectPhoto(result.image);
          dirty = true;
          notify('تصویر بارگذاری شد. برای ثبت تصویر، مطلب را ذخیره کنید.');
        } catch (e) {
          error(e);
        } finally {
          saving = controls.disabled = false;
        }
      };
      controls.append(
        wrap('b-thumb', img, picker),
        node('small', 'تصویر ثابت JPEG، PNG یا WebP تا ۳ مگابایت و ۸ مگاپیکسل', 'b-muted'),
        caption,
        input(obj, 'body', 'متن مطلب', 20000, 12),
      );
    } else {
      controls.append(
        input(obj, 'group', 'گروه مخاطب (دسته‌بندی عمومی)', 100),
        input(obj, 'description', 'توضیحات (اختیاری)', 1500, 3, false),
        node('h3', 'فیلدها'),
        fields,
      );
      function draw(focusIndex) {
        dirty = true;
        fields.replaceChildren();
        obj.fields.forEach((f, i) => {
          const card = node('section', '', 'b-field'),
            actions = wrap('b-actions');
          function move(by) {
            obj.fields.splice(i, 1);
            obj.fields.splice(i + by, 0, f);
            draw(i + by);
          }
          const up = btn('↑', () => move(-1)),
            down = btn('↓', () => move(1));
          up.disabled = !i;
          down.disabled = i === obj.fields.length - 1;
          up.setAttribute('aria-label', 'انتقال به بالا');
          down.setAttribute('aria-label', 'انتقال به پایین');
          const clone = btn('کپی', () => {
            if (obj.fields.length >= 40) return notify('حداکثر ۴۰ فیلد مجاز است.', true);
            obj.fields.splice(i + 1, 0, { ...structuredClone(f), key: key() });
            draw(i + 1);
          });
          const del = btn(
            'حذف',
            () => {
              if (!f.label || confirm('این فیلد حذف شود؟')) {
                obj.fields.splice(i, 1);
                draw(i);
              }
            },
            'b-remove',
          );
          actions.append(up, down, clone, del);
          const req = node('label', 'پاسخ الزامی', 'b-check'),
            check = node('input');
          check.type = 'checkbox';
          check.checked = f.required;
          check.onchange = () => {
            f.required = check.checked;
          };
          req.prepend(check);
          const type = choices(
            types,
            f.type,
            (v) => {
              f.type = v;
              draw(i);
            },
            'نوع فیلد ' + num(i + 1),
          );
          card.append(
            wrap('b-row', node('strong', 'فیلد ' + num(i + 1)), actions),
            input(f, 'label', 'متن پرسش', 160),
            wrap('b-row', type, req),
          );
          if (multiple(f.type)) {
            const options = node('label', 'گزینه‌ها (هر گزینه در یک سطر)'),
              n = node('textarea');
            n.rows = 4;
            n.required = true;
            n.value = f.options.join('\n');
            n.oninput = () => {
              f.options = n.value
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean);
            };
            options.append(n);
            card.append(options);
          }
          fields.append(card);
        });
        if (focusIndex != null) fields.children[focusIndex]?.querySelector('input')?.focus();
      }
      draw();
      dirty = !obj.id;
      controls.append(
        btn(
          '＋ افزودن فیلد',
          () => {
            if (obj.fields.length >= 40) return notify('حداکثر ۴۰ فیلد مجاز است.', true);
            obj.fields.push(fresh());
            draw(obj.fields.length - 1);
          },
          'b-add',
        ),
      );
    }
    async function save(published) {
      if (!form.reportValidity() || saving) return;
      const data = { ...obj, published };
      if (!article) {
        if (!obj.fields.length) return notify('حداقل یک پرسش اضافه کنید.', true);
        data.fields = obj.fields.map((f) => ({ ...f, options: multiple(f.type) ? f.options : [] }));
        for (const f of data.fields)
          if (
            multiple(f.type) &&
            (f.options.length < (f.type === 'checkbox' ? 1 : 2) ||
              f.options.length > 60 ||
              new Set(f.options).size !== f.options.length ||
              f.options.some((o) => o.length > 140))
          )
            return notify(
              'برای «' +
                f.label +
                '» تا ۶۰ گزینهٔ متفاوت (حداقل دو گزینه برای فهرست یا تک‌گزینه‌ای) با حداکثر ۱۴۰ حرف وارد کنید.',
              true,
            );
      }
      if (
        obj.published &&
        !published &&
        !confirm('با بازگشت به پیش‌نویس نمایش عمومی متوقف می‌شود. ادامه می‌دهید؟')
      )
        return;
      saving = controls.disabled = true;
      try {
        await api(endpoint(), data);
        await index(published ? 'تغییرات منتشر شد.' : 'پیش‌نویس ذخیره شد.');
      } catch (e) {
        error(e);
      } finally {
        saving = controls.disabled = false;
      }
    }
    controls.append(
      wrap(
        'b-actions b-save',
        btn('پیش‌نمایش', () => preview(obj)),
        btn(obj.published ? 'بازگشت به پیش‌نویس' : 'ذخیره پیش‌نویس', () => save(false)),
        btn(obj.published ? 'ذخیره و انتشار' : 'انتشار', () => save(true), 'publish'),
      ),
    );
    view.scrollIntoView({ block: 'start' });
  }
  function printable(value) {
    return Array.isArray(value) ? value.join('، ') : String(value ?? '');
  }
  function download(rows) {
    const cell = (v) => {
      let s = printable(v);
      if (
        /^[\s\u0000-\u001f\u200b-\u200f\ufeff]*[=+@\-＝＋＠－\t\r\n]/u.test(s) ||
        /^0\d+$/.test(s)
      )
        s = "'" + s;
      return '"' + s.replaceAll('"', '""') + '"';
    };
    const lines = [['شماره پاسخ', 'زمان', 'وضعیت', 'عنوان فرم', 'گروه', 'پرسش', 'پاسخ']];
    for (const row of rows)
      for (const f of row.form.fields)
        lines.push([
          row.id,
          date(row.created),
          states[row.status],
          row.form.title,
          row.form.group,
          f.label,
          row.answers[f.key],
        ]);
    const a = node('a');
    a.href = URL.createObjectURL(
      new Blob(['\ufeff', lines.map((l) => l.map(cell).join(',')).join('\r\n')], {
        type: 'text/csv;charset=utf-8',
      }),
    );
    a.download = 'rasta-responses.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  async function answers(obj, page) {
    const stamp = ++version;
    notify('');
    const tools = wrap(
      'b-actions',
      btn('بازگشت به فرم‌ها', () => index()),
      btn('تازه‌سازی', () => answers(obj, 1)),
    );
    view.replaceChildren(node('h2', 'پاسخ‌های ' + obj.title), tools);
    try {
      const { rows, more } = await api('answers?formId=' + obj.id + '&page=' + page);
      if (stamp !== version) return;
      if (!rows.length) {
        view.append(node('article', 'پاسخی برای این فرم ثبت نشده است.'));
        return;
      }
      tools.append(btn('خروجی CSV این صفحه', () => download(rows)));
      for (const row of rows) {
        const box = node('article'),
          select = choices(
            states,
            row.status,
            async (status) => {
              select.disabled = true;
              try {
                await api('answer-status', { id: row.id, status });
                row.status = select.dataset.state = status;
                if (version === stamp) notify('وضعیت ذخیره شد.');
              } catch (e) {
                select.value = row.status;
                if (version === stamp) error(e);
              } finally {
                select.disabled = false;
              }
            },
            'وضعیت پاسخ ' + num(row.id),
          );
        select.dataset.state = row.status;
        box.append(
          wrap('b-row', node('strong', 'پاسخ ' + num(row.id)), select),
          node('small', row.form.group + ' · ' + date(row.created)),
        );
        for (const f of row.form.fields)
          box.append(node('dt', f.label), node('dd', printable(row.answers[f.key]) || '—'));
        view.append(box);
      }
      const prev = btn('قبلی', () => answers(obj, page - 1)),
        next = btn('بعدی', () => answers(obj, page + 1));
      prev.disabled = page === 1;
      next.disabled = !more;
      view.append(wrap('b-row', prev, node('span', 'صفحهٔ ' + num(page)), next));
      view.scrollIntoView({ block: 'start' });
    } catch (e) {
      if (stamp === version) error(e);
    }
  }
})();
