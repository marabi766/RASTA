(() => {
  'use strict';

  function normalize(text) {
    return text
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[\p{M}\p{Cf}ـ]/gu, '')
      .replace(/[يى]/g, 'ی')
      .replace(/ك/g, 'ک')
      .replace(/[ةە]/g, 'ه')
      .replace(/[۰-۹]/g, (digit) => digit.charCodeAt(0) - 0x06f0)
      .replace(/[٠-٩]/g, (digit) => digit.charCodeAt(0) - 0x0660)
      .trim();
  }

  // stories.js exposes the title but no category on its buttons.
  function categoryFor(card, title) {
    const category = card.dataset.category?.trim();
    if (category) return category;
    if (/تجمیع|خرید گروهی/.test(title)) return 'خرید تجمیعی';
    if (/استعلام|مناقصه|مقایسه قیمت/.test(title)) return 'استعلام و قیمت';
    if (/سفارش|ارسال|تحویل|حمل و نقل/.test(title)) return 'سفارش و تحویل';
    if (/ناوگان|نگهداری|تعمیر/.test(title)) return 'ناوگان و نگهداری';
    if (/قطعه|قطعات|لوازم یدکی/.test(title)) return 'قطعات';
    if (/خرید|تامین|تدارکات/.test(title)) return 'خرید و تأمین';
    return 'سایر مطالب';
  }

  function enhance() {
    const guides = document.getElementById('guides');
    const list = guides?.querySelector('#library');
    if (!list || guides.querySelector('.library-tools') || !window.MutationObserver) return;

    function element(tag, text = '') {
      const node = document.createElement(tag);
      node.textContent = text;
      return node;
    }

    function field(label, control) {
      const wrapper = element('label', label);
      control.setAttribute('aria-controls', 'library');
      wrapper.append(control);
      return wrapper;
    }

    const tools = element('div');
    tools.className = 'library-tools';
    tools.setAttribute('role', 'search');
    tools.setAttribute('aria-label', 'جست‌وجوی مطالب');
    const search = element('input');
    search.type = 'search';
    search.placeholder = 'عنوان یا بخشی از آن را بنویسید';
    const category = element('select');
    const reset = element('button', 'پاک کردن فیلترها');
    reset.type = 'button';
    const status = element('div');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('aria-atomic', 'true');
    tools.append(
      field('جست‌وجو در عنوان مطالب', search),
      field('دسته‌بندی', category),
      reset,
      status,
    );
    list.before(tools);

    const numbers = new Intl.NumberFormat('fa-IR');
    let entries = [];

    function filter() {
      const terms = normalize(search.value).split(/\s+/);
      const selected = category.value;
      let count = 0;
      for (const { card, title, group } of entries) {
        const hide =
          (selected !== '' && selected !== group) || terms.some((term) => !title.includes(term));
        if (card.hidden !== hide) card.hidden = hide;
        if (!hide) count++;
      }
      reset.disabled = !search.value && !selected;
      const total = numbers.format(entries.length);
      const message =
        count === entries.length
          ? total + ' مطلب'
          : numbers.format(count) + ' از ' + total + ' مطلب';
      const result = count
        ? message
        : message + ' — مطلبی پیدا نشد. عبارت جست‌وجو یا دسته‌بندی را تغییر دهید.';
      if (status.textContent !== result) status.textContent = result;
    }

    function refresh() {
      const current = guides.querySelector('#library');
      entries = [];
      const groups = new Set();
      if (current) {
        if (current.previousElementSibling !== tools) current.before(tools);
        for (const card of current.querySelectorAll('button.story')) {
          const title = normalize(card.querySelector('strong')?.textContent || '');
          const group = categoryFor(card, title);
          groups.add(group);
          // Ignore word spacing in titles so spaced and joined Persian forms match.
          entries.push({ card, group, title: title.replace(/\s+/g, '') });
        }
      }
      tools.hidden = !entries.length;
      if (!entries.length) return;

      const selected = category.value;
      const all = element('option', 'همهٔ دسته‌ها');
      all.value = '';
      category.replaceChildren(all);
      for (const group of groups) {
        const option = element('option', group);
        option.value = group;
        category.append(option);
      }
      category.value = groups.has(selected) ? selected : '';
      filter();
    }

    search.addEventListener('input', filter);
    category.addEventListener('change', filter);
    reset.addEventListener('click', () => {
      search.value = category.value = '';
      filter();
      search.focus();
    });

    refresh();
    // Watch the section so replacing the whole list also refreshes the index.
    const observer = new MutationObserver((records) => {
      if (records.some((record) => !tools.contains(record.target))) refresh();
    });
    observer.observe(guides, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ['data-category'],
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', enhance, { once: true });
  } else {
    enhance();
  }
})();
