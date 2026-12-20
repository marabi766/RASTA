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
  let groupDirty = false,
    article = false,
    dirty = false,
    saving = false,
    version = 0;
  const tabs = [btn('فرم‌ساز', () => enter(false)), btn('مطالب سایت', () => enter(true))];
  tabs[0].id = 'form-builder';
  tabs[1].id = 'article-builder';
  const groupTab = btn('گروه‌های سایت', () => enter('groups'));
  groupTab.id = 'site-groups';
  tabs.push(groupTab);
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
    if (dirty || groupDirty || saving) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  tabbar.addEventListener(
    'click',
    (e) => {
      if (!e.target.closest('button') || root.hidden) return;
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
    article = isArticle === true;
    dirty = false;
    for (const id of ['contacts', 'editor', 'notice']) $('#' + id).hidden = true;
    root.hidden = false;
    tabbar
      .querySelectorAll('button')
      .forEach((t) =>
        t.setAttribute(
          'aria-pressed',
          String(t === (isArticle === 'groups' ? groupTab : tabs[+article])),
        ),
      );
    if (isArticle === 'groups') groupIndex();
    else index();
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
          'هنگام ویرایش هر فرم، دسترسی عمومی یا محدود را تعیین کنید. عنوان دسته‌بندی صرفاً برای جست‌وجو است.',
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
          if (!article)
            box.append(
              node('strong', x.access?.mode === 'restricted' ? 'دسترسی محدود · ' : 'عمومی · '),
            );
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
  const normalizeSearch = (s) =>
    String(s || '')
      .trim()
      .toLowerCase()
      .replaceAll('ي', 'ی')
      .replaceAll('ك', 'ک')
      .replace(/[\s\u200c]/g, '');
  const blankGroup = () => ({ name: '', orgs: [], members: [] });
  function fieldText(label, value, limit) {
    const input = node('input');
    input.maxLength = limit;
    input.value = value;
    input.placeholder = label;
    input.setAttribute('aria-label', label);
    return input;
  }
  async function groupIndex(note = '') {
    const stamp = ++version;
    dirty = false;
    notify(note);
    const list = node('div'),
      load = node('p', 'در حال دریافت فهرست گروه‌ها…');
    view.replaceChildren(load);
    try {
      const data = await api('audiences');
      if (stamp !== version) return;
      const orgNames = new Map(data.organizations.map((x) => [x.id, x.name]));
      const edit = (item) => manageGroup(item, data, () => groupIndex('گروه ذخیره شد.'));
      const query = fieldText('جست‌وجوی گروه، عضو یا سازمان', '', 160);
      query.type = 'search';
      const draw = () => {
        list.replaceChildren();
        const term = normalizeSearch(query.value);
        for (const item of data.groups) {
          const members = item.members || [];
          if (
            ![
              item.name,
              ...members.flatMap((m) => [m.label, m.code]),
              ...item.orgs.map((id) => orgNames.get(id)),
            ].some((v) => normalizeSearch(v).includes(term))
          )
            continue;
          const heading = node('h3', item.name);
          const box = node('article', '', 'site-group');
          const summary = wrap(
            'b-actions',
            node('span', num(members.length) + ' عضو مستقیم', 'b-live'),
            node('small', num(item.orgs.length) + ' سازمان', 'b-muted'),
          );
          box.append(
            wrap(
              'b-row',
              heading,
              btn('ویرایش گروه', () => edit(item)),
            ),
            summary,
          );
          const names = [
            ...members.map((m) => m.label || m.code),
            ...item.orgs.map((id) => orgNames.get(id) || 'سازمان خارج از فهرست'),
          ];
          if (names.length)
            box.append(
              node(
                'p',
                names.slice(0, 4).join('، ') +
                  (names.length > 4 ? ' و ' + num(names.length - 4) + ' مورد دیگر' : ''),
                'b-muted',
              ),
            );
          list.append(box);
        }
        if (!list.childElementCount)
          list.append(
            node(
              'article',
              data.groups.length
                ? 'گروهی با این مشخصات یافت نشد.'
                : 'برای تعیین مخاطبان فرم، نخست یک گروه بسازید.',
            ),
          );
      };
      query.oninput = draw;
      view.replaceChildren(
        wrap(
          'b-row',
          node('h2', 'مدیریت اعضا'),
          btn('＋ گروه جدید', () => edit(blankGroup()), 'publish'),
        ),
        node(
          'p',
          'می‌توانید افراد را با کد عضویت به گروه بیفزایید یا یک سازمان را انتخاب کنید تا همهٔ اعضای آن به گروه دسترسی داشته باشند. در فرم‌ساز، دسترسی محدود را برای گروه دلخواه فعال کنید.',
          'b-muted',
        ),
        query,
        list,
      );
      draw();
    } catch (e) {
      if (stamp === version) {
        error(e);
        view.replaceChildren(btn('تلاش دوباره', () => groupIndex()));
      }
    }
  }
  function manageGroup(item, data, onSaved) {
    const dlg = node('dialog', '', 'builder b-preview group-dialog');
    const heading = item.id ? 'ویرایش گروه' : 'گروه جدید';
    dlg.setAttribute('aria-label', heading);
    document.body.append(dlg);
    const fieldset = node('fieldset');
    const name = fieldText('نام گروه', item.name, 100),
      code = fieldText('کد عضویت', '', 14),
      label = fieldText('عنوان عضو (اختیاری)', '', 80);
    code.dir = 'ltr';
    code.autocomplete = 'off';
    code.placeholder = 'R-XXXXXXXXXXXX';
    code.spellcheck = false;
    const selected = new Set(item.orgs),
      members = new Map((item.members || []).map((m) => [m.code, { ...m }]));
    const selectedOrgs = node('div', '', 'b-actions'),
      people = node('div', '', 'group-members'),
      orgSearch = fieldText('جست‌وجوی سازمان', '', 160),
      options = node('div', '', 'acl-list'),
      err = node('div', '', 'b-alert b-error'),
      stats = node('small', '', 'b-muted');
    const orgMap = new Map(data.organizations.map((org) => [org.id, org.name]));
    err.setAttribute('role', 'alert');
    stats.setAttribute('aria-live', 'polite');
    const update = () => {
      stats.textContent = num(members.size) + ' عضو مستقیم و ' + num(selected.size) + ' سازمان';
      err.textContent = '';
    };
    const touch = () => {
      groupDirty = true;
      err.textContent = '';
    };
    const issue = (msg, ctrl) => {
      err.textContent = msg;
      ctrl?.focus();
      err.scrollIntoView({ block: 'nearest' });
      return false;
    };
    const drawMembers = () => {
      people.replaceChildren();
      for (const m of members.values()) {
        const id = node('bdi', m.code);
        id.dir = 'ltr';
        const remove = btn(
          'حذف',
          () => {
            members.delete(m.code);
            touch();
            drawMembers();
          },
          'b-remove',
        );
        remove.setAttribute('aria-label', 'حذف عضو ' + m.code);
        people.append(
          wrap('b-row', wrap('member-caption', id, node('span', m.label || '')), remove),
        );
      }
      update();
    };
    function add() {
      const key = code.value.trim().toUpperCase();
      if (!/^R-[A-Z0-9]{12}$/.test(key))
        return issue(
          'کد عضویت باید با R- شروع شود و پس از آن ۱۲ حرف یا رقم انگلیسی قرار گیرد.',
          code,
        );
      if (members.has(key)) return issue('این عضو پیش‌تر به گروه افزوده شده است.', code);
      members.set(key, { code: key, label: label.value.trim() });
      touch();
      code.value = '';
      label.value = '';
      drawMembers();
      code.focus();
      return true;
    }
    code.oninput = label.oninput = name.oninput = touch;
    for (const el of [code, label])
      el.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          add();
        }
      };
    const drawChosen = () => {
      selectedOrgs.replaceChildren();
      for (const id of selected) {
        const text = orgMap.get(id) || 'سازمان خارج از فهرست';
        const remove = btn(
          text + ' ×',
          () => {
            selected.delete(id);
            touch();
            drawOrgs();
          },
          'b-accent',
        );
        remove.setAttribute('aria-label', 'حذف سازمان ' + text);
        selectedOrgs.append(remove);
      }
      update();
    };
    function drawOrgs() {
      options.replaceChildren();
      const term = normalizeSearch(orgSearch.value);
      for (const org of data.organizations) {
        if (!normalizeSearch(org.name).includes(term)) continue;
        const l = node('label', '', 'acl-check'),
          c = node('input');
        c.type = 'checkbox';
        c.value = org.id;
        c.checked = selected.has(org.id);
        c.onchange = () => {
          if (c.checked) selected.add(org.id);
          else selected.delete(org.id);
          touch();
          drawChosen();
        };
        l.append(c, document.createTextNode(org.name));
        options.append(l);
      }
      if (!options.childElementCount) options.append(node('small', 'سازمانی یافت نشد.'));
      drawChosen();
    }
    orgSearch.type = 'search';
    orgSearch.oninput = drawOrgs;
    drawOrgs();
    drawMembers();
    const close = () => {
      if (
        !saving &&
        (!groupDirty || confirm('تغییرات گروه ذخیره نشده است. از ویرایش خارج می‌شوید؟'))
      ) {
        groupDirty = false;
        dlg.close();
      }
    };
    dlg.oncancel = (e) => {
      e.preventDefault();
      close();
    };
    dlg.onclose = () => dlg.remove();
    const save = btn(
      'ذخیرهٔ گروه',
      async () => {
        if (!name.value.trim()) return issue('نام گروه را وارد کنید.', name);
        if ((code.value.trim() || label.value.trim()) && !add()) return;
        if (!members.size && !selected.size)
          return issue('دست‌کم یک عضو یا سازمان به گروه اضافه کنید.', code);
        if (
          item.id &&
          !confirm('تغییر اعضای این گروه بر همهٔ فرم‌های مرتبط اثر می‌گذارد. ادامه می‌دهید؟')
        )
          return;
        fieldset.disabled = saving = true;
        try {
          const r = await api('audiences', {
            id: item.id,
            name: name.value.trim(),
            orgs: [...selected],
            members: [...members.values()],
          });
          groupDirty = false;
          dlg.close();
          await onSaved(r);
        } catch (e) {
          issue(
            /[آ-ی]/.test(e.message) ? e.message : 'ذخیرهٔ گروه انجام نشد. اتصال را بررسی کنید.',
          );
        } finally {
          fieldset.disabled = saving = false;
        }
      },
      'publish',
    );
    const nameLabel = node('label', 'نام گروه');
    nameLabel.append(name);
    const codeLabel = node('label', 'کد عضویت');
    codeLabel.append(code);
    const orgSection = node('details');
    orgSection.open = selected.size > 0;
    orgSection.append(
      node('summary', 'افزودن سازمان (اختیاری)'),
      node('p', 'همهٔ اعضای سازمان‌های انتخاب‌شده نیز عضو این گروه خواهند بود.', 'b-muted'),
      orgSearch,
      options,
    );
    fieldset.append(
      wrap('b-row', node('h3', heading), btn('انصراف', close)),
      nameLabel,
      node('h3', 'عضویت مستقیم'),
      node(
        'p',
        'کد عضویت هر فرد را از صفحهٔ «فرم‌های من» دریافت کنید. عضویت مستقیم به انتخاب سازمان نیازی ندارد.',
        'b-muted',
      ),
      wrap('group-entry', codeLabel, label, btn('افزودن عضو', add, 'b-accent')),
      people,
      selectedOrgs,
      orgSection,
      err,
      wrap('b-row group-save', stats, save),
    );
    dlg.append(fieldset);
    dlg.showModal();
    name.focus();
  }

  function audiencePanel(obj, controls) {
    const box = node('section', '', 'access-panel'),
      zone = node('div'),
      choicesBox = node('div'),
      info = node('p', 'در حال دریافت فهرست دسترسی‌ها…');
    const acl = obj.access ?? { mode: 'public', roles: [], groups: [] };
    obj.access = acl;
    let ready = false;
    const mode = choices(
      { public: 'عمومی — همهٔ بازدیدکنندگان', restricted: 'محدود — اعضای مجاز سامانه' },
      acl.mode,
      (value) => {
        acl.mode = value;
        zone.hidden = value === 'public';
      },
      'نوع دسترسی',
    );
    zone.hidden = acl.mode === 'public';
    box.append(node('h3', 'دسترسی به مشاهده و تکمیل فرم'), mode, zone);
    zone.append(
      node(
        'p',
        'در هر بخش انتخاب یک مورد کافی است. اگر گروه و نقش را هم‌زمان انتخاب کنید، کاربر باید عضو یکی از گروه‌ها باشد و یکی از نقش‌های انتخابی را در حساب فعال خود داشته باشد.',
      ),
      info,
      choicesBox,
    );
    controls.append(box);
    function render(data) {
      const rows = wrap('access-columns');
      for (const [field, title, values] of [
        ['groups', 'گروه‌های سایت', data.groups],
        ['roles', 'نقش‌های مجاز', Object.entries(data.roles).map(([id, name]) => ({ id, name }))],
      ]) {
        const pane = node('div');
        pane.append(node('strong', title));
        for (const item of values) {
          const c = node('input');
          c.type = 'checkbox';
          c.checked = acl[field].includes(item.id);
          c.value = item.id;
          c.dataset.field = field;
          c.onchange = () => {
            acl[field] = c.checked
              ? [...acl[field], item.id]
              : acl[field].filter((v) => v !== item.id);
          };
          const l = node('label', '', 'acl-check');
          l.append(c, document.createTextNode(item.name));
          if (item.orgs)
            pane.append(
              wrap(
                'acl-line',
                l,
                btn('ویرایش', () => groupEditor(item)),
              ),
            );
          else pane.append(l);
        }
        if (field === 'groups')
          pane.append(btn('＋ گروه جدید', () => groupEditor({ name: '', orgs: [] })));
        rows.append(pane);
      }
      choicesBox.replaceChildren(rows);
      info.hidden = true;
      ready = true;
      function groupEditor(item) {
        manageGroup(item, data, async (r) => {
          if (!item.id) {
            acl.groups.push(r.id);
            dirty = true;
          }
          await load();
        });
      }
    }
    async function load() {
      ready = false;
      info.hidden = false;
      try {
        render(await api('audiences'));
      } catch (e) {
        info.textContent = e.message;
      }
    }
    load();
    return () => {
      if (acl.mode === 'public') return { mode: 'public', groups: [], roles: [] };
      if (!ready || (!acl.groups.length && !acl.roles.length)) return null;
      return acl;
    };
  }

  function editor(obj) {
    let getAccess;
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
      getAccess = audiencePanel(obj, controls);
      controls.append(
        input(obj, 'group', 'عنوان دسته‌بندی فرم', 100),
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
        data.access = getAccess();
        if (!data.access)
          return notify('برای دسترسی محدود، دست‌کم یک گروه یا نقش را انتخاب کنید.', true);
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
        if (row.reference) box.append(node('p', 'کد پیگیری ' + row.reference));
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
