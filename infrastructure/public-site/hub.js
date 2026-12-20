(() => {
  'use strict';
  const hub = document.getElementById('service-hub');
  if (!hub || hub.childElementCount) return;

  function element(tag, className = '', text = '', attrs = {}) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  }

  const paths = {
    village:
      'M2 11l7-6 7 6M4 10v10h10V10M8 20v-6h3v6M18 20v-5m-2-2c0-3 2-9 3-9s3 6 3 9a3 3 0 0 1-6 0',
    box: 'M3 7l9-5 9 5v10l-9 5-9-5ZM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5V13',
    list: 'M8 5H4v16h16V5h-4M8 3h8v4H8ZM8 12h8M8 16h5',
    search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6M7 10h6',
    quote: 'M3 4h18v13H10l-5 4v-4H3ZM7 9h10M7 13h6',
    truck:
      'M3 17V5h11v12H9m5-9h4l4 5v4h-1m-7 0h2M9 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Zm12 0a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z',
    compare: 'M4 20V10h4v10Zm6 0V4h4v16Zm6 0v-7h4v7Z',
    check: 'M21 12a9 9 0 1 1-9-9q2 0 4 1M8 11l4 4 9-10',
    arrow: 'M21 12H3m7-7-7 7 7 7',
    calc: 'M7 2h10q3 0 3 3v14q0 3-3 3H7q-3 0-3-3V5q0-3 3-3ZM8 7h8M8 12h.2M12 12h.2M16 12h.2M8 17h.2M12 17h.2M16 17h.2',
    chevron: 'M5 9l7 7 7-7',
  };
  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', paths[name]);
    svg.append(path);
    return svg;
  }

  const audiences = [
    {
      id: 'village',
      name: 'دهیاری‌ها',
      title: 'تأمین قطعات ناوگان دهیاری',
      description:
        'برای خرید قطعه، قیمت و موجودی را بررسی کنید. اگر چند واحد به همان قطعه نیاز دارند، می‌توانید درخواست‌ها را در یک سفارش تجمیع کنید.',
      steps: [
        ['search', 'جست‌وجوی قطعه و بررسی موجودی'],
        ['quote', 'استعلام قیمت برای کل سفارش'],
        ['truck', 'پیگیری ارسال و تأیید تحویل'],
      ],
    },
    {
      id: 'supplier',
      symbol: 'box',
      name: 'تأمین‌کنندگان',
      title: 'پاسخ به استعلام‌های خرید',
      description:
        'برای استعلام‌هایی که به آن‌ها دعوت شده‌اید، مشخصات فنی و تعداد درخواستی را بررسی کنید و پیشنهاد خود را بر اساس شرایط سفارش ارائه دهید.',
      steps: [
        ['list', 'بررسی مشخصات قطعه و تعداد'],
        ['box', 'تطبیق درخواست با موجودی'],
        ['quote', 'اعلام قیمت و شرایط تحویل'],
      ],
    },
    {
      id: 'manager',
      symbol: 'list',
      name: 'مدیران خرید',
      title: 'مقایسهٔ پیشنهادها و مدیریت سفارش',
      description:
        'نیازهای مشترک واحدها را یکجا بررسی کنید و پیشنهادها را با احتساب هزینهٔ ارسال بسنجید. سهم هر واحد از سفارش تجمیعی مشخص می‌ماند.',
      steps: [
        ['list', 'تجمیع درخواست‌های مشابه'],
        ['compare', 'مقایسهٔ هزینهٔ نهایی پیشنهادها'],
        ['check', 'بررسی تحویل به هر واحد'],
      ],
    },
  ];
  hub.setAttribute('aria-labelledby', 'hub-title');
  const head = element('div', 'hub-head');
  const title = element('h2', '', 'خدمات متناسب با نقش شما', { id: 'hub-title' });
  const tablist = element('div', 'hub-tabs', '', { role: 'tablist', 'aria-label': 'گروه مخاطبان' });
  head.append(title, tablist);
  const card = element('div', 'hub-card');

  const views = audiences.map(({ id, symbol = id, name, title, description, steps }, index) => {
    const tab = element('button', '', '', {
      type: 'button',
      role: 'tab',
      id: 'hub-tab-' + id,
      'aria-controls': 'hub-panel-' + id,
    });
    tab.append(icon(symbol), element('span', '', name));
    tab.addEventListener('click', () => select(index));
    tablist.append(tab);

    const panel = element('div', 'hub-panel', '', {
      role: 'tabpanel',
      id: 'hub-panel-' + id,
      'aria-labelledby': tab.id,
      tabindex: '0',
    });
    const copy = element('div', 'hub-copy');
    const actions = element('div', 'hub-actions');
    const contact = element('a', 'hub-primary', 'درخواست جلسهٔ معرفی', { href: '#contact' });
    const forms = element('a', 'hub-link', 'مشاهدهٔ فرم‌ها', { href: '#forms' });
    forms.append(icon('arrow'));
    actions.append(contact, forms);
    copy.append(element('h3', '', title), element('p', '', description), actions);
    const route = element('ol', 'hub-route');
    for (const [symbol, text] of steps) {
      const item = element('li');
      const badge = element('span', 'hub-badge');
      badge.append(icon(symbol));
      item.append(badge, element('span', '', text));
      route.append(item);
    }
    panel.append(copy, route);
    card.append(panel);
    return { tab, panel };
  });

  function select(index) {
    views.forEach(({ tab, panel }, i) => {
      tab.setAttribute('aria-selected', String(i === index));
      tab.tabIndex = i === index ? 0 : -1;
      panel.hidden = i !== index;
    });
  }
  select(0);
  tablist.addEventListener('keydown', (event) => {
    const i = views.findIndex((view) => view.tab === event.target);
    if (i < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
    const count = views.length;
    const next = {
      ArrowLeft: (i + 1) % count,
      ArrowRight: (i + count - 1) % count,
      Home: 0,
      End: count - 1,
    }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    select(next);
    views[next].tab.focus();
  });

  const toggle = element('button', 'hub-toggle', '', {
    type: 'button',
    id: 'hub-toggle',
    'aria-expanded': 'false',
    'aria-controls': 'hub-calculator',
  });
  const caption = element('span', 'hub-caption');
  caption.append(
    element('strong', '', 'محاسبهٔ صرفه‌جویی خرید تجمیعی'),
    element('span', '', 'مقایسهٔ هزینهٔ دو روش خرید با احتساب ارسال'),
  );
  toggle.append(icon('calc'), caption, icon('chevron'));
  const calculator = element('div', 'hub-calculator', '', {
    id: 'hub-calculator',
    role: 'region',
    'aria-labelledby': toggle.id,
  });
  calculator.hidden = true;
  function expand(open) {
    calculator.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  }
  toggle.addEventListener('click', () => expand(calculator.hidden));
  hub.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    // Keep the site's menu shortcut from moving focus out of this section.
    event.stopPropagation();
    if (!calculator.hidden) {
      expand(false);
      toggle.focus();
    }
  });

  const fields = element('div', 'hub-fields');
  const note = element(
    'p',
    'hub-note',
    'تعداد کل قطعات در هر دو روش یکسان است. هزینهٔ ارسال را برای کل خرید وارد کنید. اگر این قسمت را خالی بگذارید، هزینهٔ ارسال صفر در نظر گرفته می‌شود.',
    { id: 'hub-note' },
  );
  const inputs = [
    ['quantity', 'تعداد کل قطعات', 'عدد'],
    ['single', 'قیمت واحد در خرید جداگانه', 'ریال'],
    ['group', 'قیمت واحد در خرید تجمیعی', 'ریال'],
    ['single-fee', 'مجموع هزینهٔ ارسال جداگانه', 'ریال', true],
    ['group-fee', 'هزینهٔ ارسال تجمیعی', 'ریال', true],
  ].map(([key, label, unit, optional]) => {
    const id = 'hub-' + key;
    const field = element('div', 'hub-field');
    const box = element('div', 'hub-box');
    const input = element('input', '', '', {
      id,
      type: 'text',
      inputmode: 'numeric',
      dir: 'ltr',
      autocomplete: 'off',
      'aria-describedby': id + '-unit ' + id + '-error' + (optional ? ' hub-note' : ''),
    });
    input.required = !optional;
    const error = element('span', 'hub-error', '', { id: id + '-error' });
    box.append(input, element('span', 'hub-unit', unit, { id: id + '-unit' }));
    field.append(element('label', '', label, { for: id }), box, error);
    fields.append(field);
    return { input, error, optional };
  });
  const controls = element('div', 'hub-actions');
  const calculate = element('button', 'hub-primary', 'محاسبه و مقایسه', {
    type: 'button',
    id: 'hub-calculate',
  });
  const reset = element('button', 'hub-link', 'پاک کردن', { type: 'button', id: 'hub-reset' });
  controls.append(calculate, reset);
  const result = element('div', 'hub-result', '', {
    id: 'hub-result',
    role: 'status',
    'aria-atomic': 'true',
  });
  const editor = element('div');
  editor.append(note, fields, controls);
  calculator.append(editor, result);
  card.append(toggle, calculator);
  hub.append(head, card);

  const numbers = new Intl.NumberFormat('fa-IR');
  function parse(field) {
    const raw = field.input.value
      .trim()
      .replace(/[۰-۹٠-٩]/g, (digit) => String(digit.charCodeAt(0) & 15));
    if (!raw) return field.optional ? 0n : null;
    if (!/^(?:\d{1,30}|\d{1,3}(?:[,٬، \u00a0\u202f]\d{3}){1,9})$/.test(raw)) return null;
    const value = BigInt(raw.replace(/\D/g, ''));
    return value === 0n && !field.optional ? null : value;
  }

  function clearResult() {
    result.removeAttribute('data-outcome');
    result.replaceChildren(
      element('p', '', 'پس از محاسبه، هزینهٔ نهایی هر روش و اختلاف آن‌ها را اینجا می‌بینید.'),
    );
  }
  clearResult();

  function compare() {
    const values = inputs.map((field) => {
      const value = parse(field);
      const invalid = value === null;
      field.input.setAttribute('aria-invalid', String(invalid));
      let message = field.optional
        ? 'صفر یا عدد صحیح مثبت وارد کنید.'
        : 'عدد صحیح بزرگ‌تر از صفر وارد کنید.';
      if (field.input.value.replace(/[^0-9۰-۹٠-٩]/g, '').length > 30)
        message = 'حداکثر ۳۰ رقم وارد کنید.';
      field.error.textContent = invalid ? message : '';
      return value;
    });
    const firstError = values.indexOf(null);
    if (firstError !== -1) {
      clearResult();
      inputs[firstError].input.focus();
      return;
    }
    const [quantity, single, group, singleFee, groupFee] = values;
    const separate = quantity * single + singleFee;
    const combined = quantity * group + groupFee;
    const difference = separate - combined;
    const amount = difference < 0n ? -difference : difference;
    const row = (title, value) => {
      const line = element('div', 'hub-total');
      line.append(
        element('span', '', title),
        element('strong', '', numbers.format(value) + ' ریال'),
      );
      return line;
    };
    const outcome = difference > 0n ? 'saving' : difference < 0n ? 'increase' : 'equal';
    result.setAttribute('data-outcome', outcome);
    const summary = element('div', 'hub-summary');
    const text = {
      saving: 'صرفه‌جویی در خرید تجمیعی',
      increase: 'هزینهٔ بیشتر در خرید تجمیعی',
      equal: 'هزینهٔ دو روش برابر است',
    };
    summary.append(
      element('strong', '', text[outcome]),
      element('b', '', numbers.format(amount) + ' ریال'),
    );
    if (difference) {
      // Round to the nearest tenth of a percent without converting rial totals to floats.
      const tenths = (amount * 1000n + separate / 2n) / separate;
      const percent =
        tenths === 0n
          ? 'کمتر از ۰٫۱'
          : difference > 0n && tenths === 1000n
            ? 'بیش از ۹۹٫۹'
            : numbers.format(tenths / 10n) +
              (tenths % 10n ? '٫' + numbers.format(tenths % 10n) : '');
      summary.append(
        element(
          'span',
          '',
          (difference > 0n ? 'کاهش هزینه به میزان ' : 'افزایش هزینه به میزان ') + percent + '٪',
        ),
      );
    }
    result.replaceChildren(row('خرید جداگانه', separate), row('خرید تجمیعی', combined), summary);
    result.scrollIntoView({ block: 'nearest' });
  }

  for (const field of inputs) {
    const { input, error } = field;
    input.addEventListener('input', () => {
      error.textContent = '';
      input.removeAttribute('aria-invalid');
      if (result.hasAttribute('data-outcome')) clearResult();
    });
    input.addEventListener('blur', () => {
      const value = parse(field);
      if (input.value.trim() && value !== null) input.value = numbers.format(value);
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        calculate.focus();
        compare();
      }
    });
  }
  calculate.addEventListener('click', compare);
  reset.addEventListener('click', () => {
    for (const { input, error } of inputs) {
      input.value = '';
      input.removeAttribute('aria-invalid');
      error.textContent = '';
    }
    clearResult();
    inputs[0].input.focus();
  });
})();
