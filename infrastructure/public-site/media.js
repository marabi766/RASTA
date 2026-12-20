(() => {
  'use strict';

  const mediaPath = /^\/site\/media\/[0-9a-f]{64}\.webp$/;
  const number = new Intl.NumberFormat('fa-IR');
  const normalize = (text) =>
    text
      .toLowerCase()
      .replace(/ي/g, 'ی')
      .replace(/ك/g, 'ک')
      .replace(/[\s\u200c]+/g, ' ')
      .trim();

  function element(tag, className, text = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  function collect(articles) {
    const images = new Map();
    for (const article of articles) {
      const path = article?.image;
      if (typeof path !== 'string' || !mediaPath.test(path)) continue;
      if (![true, false, 1, 0].includes(article.published)) continue;
      const title = (typeof article.title === 'string' && article.title.trim()) || 'بدون عنوان';
      const source = {
        title,
        key: normalize(title),
        status: article.published ? 'منتشرشده' : 'پیش‌نویس',
      };
      if (!images.has(path)) images.set(path, []);
      images.get(path).push(source);
    }
    return images;
  }

  function mount(select, upload, images, signal) {
    const panel = element('details', 'cms-media');
    panel.dir = 'rtl';
    panel.lang = 'fa';
    const summary = element('summary', 'media-summary', 'انتخاب از تصاویر مطالب');
    summary.append(element('span', 'media-count', number.format(images.size) + ' تصویر'));
    const label = element('label', 'media-label', 'جست‌وجو در عنوان مطالب');
    const search = element('input', 'media-search');
    search.type = 'search';
    search.autocomplete = 'off';
    label.append(search);
    const status = element('div', 'media-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-atomic', 'true');
    const grid = element('div', 'media-grid');
    panel.append(summary, label, status, grid);

    // Keep searches out of the editor's form-wide dirty and submit handlers.
    for (const type of ['input', 'change']) {
      search.addEventListener(type, (event) => event.stopPropagation());
    }
    search.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
    });

    let addedOption;
    function choose(path, title) {
      if (select.matches(':disabled') || select.value === path) return;
      // Preserve the builder's built-in and uploaded options.
      if (addedOption) addedOption.remove();
      if (!Array.from(select.options).some((option) => option.value === path)) {
        addedOption = new Option('تصویر مطلب «' + title + '»', path);
        select.add(addedOption);
      }
      select.value = path;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }

    const cards = [];
    for (const [path, sources] of images) {
      const button = element('button', 'media-card');
      button.type = 'button';
      const thumbnail = element('img', 'media-image');
      thumbnail.alt = '';
      thumbnail.loading = 'lazy';
      thumbnail.src = path;
      const title = element('bdi', 'media-title');
      const badge = element('span', 'media-source');
      button.append(thumbnail, title, badge);
      button.addEventListener('click', () => choose(path, title.textContent));
      grid.append(button);
      cards.push({ path, sources, button, title, badge });
    }

    function filter() {
      const query = normalize(search.value);
      let count = 0;
      for (const card of cards) {
        // A shared image is searchable by every article that uses it.
        const match = card.sources.find((source) => source.key.includes(query));
        card.button.hidden = !match;
        if (!match) continue;
        card.title.textContent = match.title;
        card.badge.textContent = match.status;
        count++;
      }
      grid.scrollTop = 0;
      status.textContent = count ? number.format(count) + ' تصویر یافت شد' : 'تصویری پیدا نشد.';
    }

    function sync() {
      for (const card of cards) {
        card.button.setAttribute('aria-pressed', String(card.path === select.value));
      }
    }

    search.addEventListener('input', filter);
    select.addEventListener('change', sync, { signal });
    // The existing upload handler replaces options without firing change.
    const options = new MutationObserver(sync);
    options.observe(select, { childList: true });
    signal.addEventListener('abort', () => options.disconnect(), { once: true });
    filter();
    sync();
    upload.after(panel);
  }

  async function load(form, signal) {
    const select = form.querySelector('fieldset > .b-thumb > select[aria-label="تصویر مطلب"]');
    const upload = form.querySelector('fieldset > label > input[type="file"]')?.parentElement;
    if (!select || !upload || form.querySelector('.cms-media')) return;

    let data;
    try {
      const response = await fetch('/site/manage-articles', {
        method: 'GET',
        mode: 'same-origin',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal,
      });
      if (!response.ok) return;
      data = await response.json();
    } catch {
      return; // The native controls remain available offline or after session expiry.
    }
    if (signal.aborted || !form.isConnected || data?.error || !Array.isArray(data?.articles))
      return;
    const images = collect(data.articles);
    if (images.size && !form.querySelector('.cms-media')) mount(select, upload, images, signal);
  }

  function start() {
    const view = document.querySelector('main > section.builder > .b-alert + div');
    if (!view) return;
    let activeForm;
    let controller;
    function refresh() {
      const form = view.querySelector(':scope > form');
      if (form === activeForm) return;
      controller?.abort();
      activeForm = form;
      if (!form) return;
      controller = new AbortController();
      load(form, controller.signal);
    }
    new MutationObserver(refresh).observe(view, { childList: true });
    refresh();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else start();
})();
