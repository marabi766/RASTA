(() => {
  'use strict';

  const numbers = new Intl.NumberFormat('fa-IR');
  const clean = (value) => value.replace(/\s+/gu, ' ').trim();
  const hasText = (value) => /[\p{L}\p{N}]/u.test(value);

  function element(tag, className, text = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  function update(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function excerpt(text, limit) {
    const chars = Array.from(text);
    if (chars.length <= limit) return text;
    const start = chars.slice(0, limit - 1).join('');
    const space = start.lastIndexOf(' ');
    return (space > limit * 0.75 ? start.slice(0, space) : start) + '…';
  }

  // The article model has no category. Prefer a topic in the title.
  function suggestTopic(title, body) {
    const topics = [
      ['خرید تجمیعی', /خرید\s*تجمیعی|خرید\s*گروهی/],
      ['استعلام قیمت', /استعلام|مناقصه/],
      ['قطعات', /قطعه|قطعات|لوازم یدکی/],
      ['ناوگان', /ناوگان|خودرو|ماشین‌آلات|کامیون/],
    ];
    for (const text of [title, body]) {
      const normalized = text.replace(/ي/g, 'ی').replace(/ك/g, 'ک');
      const match = topics.find(([, pattern]) => pattern.test(normalized));
      if (match) return match[0];
    }
    return '';
  }

  function mount(form) {
    if (!form || form.querySelector('.editorial')) return;
    const picker = form.querySelector('.b-thumb select[aria-label="تصویر مطلب"]');
    const photo = form.querySelector('.b-thumb img');
    const title = form.querySelector('fieldset > label > input:not([type="file"])');
    const body = form.querySelector('fieldset > label > textarea');
    const save = form.querySelector('.b-save');
    if (!picker || !photo || !title || !body || !save) return;

    const panel = element('details', 'editorial');
    panel.lang = 'fa';
    panel.dir = 'rtl';
    panel.open = true;
    const summary = element('summary', 'ed-summary', 'آمادگی انتشار');
    const status = element('span', 'ed-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-atomic', 'true');
    summary.append(status);

    const grid = element('div', 'ed-grid');
    const preview = element('div', 'ed-preview');
    const address = element('bdi', 'ed-address', location.host + '/site/#guides');
    address.dir = 'ltr';
    const headline = element('div', 'ed-title');
    const snippet = element('div', 'ed-snippet');
    headline.dir = snippet.dir = 'auto';
    preview.append(
      element('h3', 'ed-heading', 'پیش‌نمایش نتیجهٔ جست‌وجو'),
      address,
      headline,
      snippet,
      element(
        'p',
        'ed-note',
        'نشانی بخش راهنماها نمایش داده شده است. عنوان و خلاصهٔ واقعی در جست‌وجو ممکن است متفاوت باشند.',
      ),
    );

    const list = element('ul', 'ed-list');
    function check(label, field) {
      const item = element('li', 'ed-item');
      const name = element(field ? 'button' : 'strong', 'ed-label', label);
      if (field) {
        name.type = 'button';
        name.setAttribute('aria-label', 'رفتن به ' + label + ' مطلب');
        name.addEventListener('click', () => field.focus());
      }
      const message = element('span', 'ed-message');
      item.append(name, message);
      list.append(item);
      return (text, review = false) => {
        item.classList.toggle('ed-review', review);
        update(message, text);
      };
    }
    const showTitle = check('عنوان', title);
    const showBody = check('متن', body);
    const showImage = check('تصویر', picker);
    const showTopic = check('دسته‌بندی');
    grid.append(preview, list);
    panel.append(
      summary,
      grid,
      element(
        'p',
        'ed-foot',
        'این پیشنهادها مانع ذخیره یا انتشار نمی‌شوند. برای ویرایش، عنوان، متن یا تصویر را انتخاب کنید.',
      ),
    );
    save.before(panel);

    function render() {
      const heading = clean(title.value);
      const content = clean(body.value);
      const length = Array.from(heading).length;
      const words = content.split(' ').filter(hasText).length;
      update(headline, hasText(heading) ? excerpt(heading, 60) : 'عنوان مطلب');
      update(snippet, words ? excerpt(content, 155) : 'خلاصه از ابتدای متن مطلب ساخته می‌شود.');

      const titleTip = !hasText(heading)
        ? 'عنوانی روشن بنویسید.'
        : length < 30
          ? 'موضوع یا فایدهٔ مطلب را دقیق‌تر بیان کنید.'
          : length > 60
            ? 'برای نمایش کامل‌تر، عنوان را کوتاه کنید.'
            : '';
      showTitle(
        numbers.format(length) +
          ' نویسه · ' +
          (titleTip || 'طول مناسب') +
          (titleTip ? ' (پیشنهاد ۳۰ تا ۶۰ نویسه)' : ''),
        !!titleTip,
      );

      const bodyTip = !words
        ? 'با نکتهٔ اصلی مطلب شروع کنید.'
        : content === heading
          ? 'متن را فراتر از عنوان توضیح دهید.'
          : words < 80
            ? 'برای توضیح بیشتر، یک مثال یا نکتهٔ کاربردی بیاورید.'
            : !/\n\s*\S/.test(body.value.trim())
              ? 'برای خوانایی بهتر، متن را بندبندی کنید.'
              : '';
      showBody(numbers.format(words) + ' واژه · ' + (bodyTip || 'متن چندبندی است.'), !!bodyTip);

      const selected = picker.selectedOptions[0];
      const imageTip =
        !picker.value || !selected
          ? 'تصویری انتخاب کنید.'
          : photo.complete && !photo.naturalWidth
            ? 'تصویر نمایش داده نشد. تصویر دیگری انتخاب کنید.'
            : picker.value === 'road'
              ? 'تناسب تصویر پیش‌فرض «جاده و ناوگان» را با موضوع بررسی کنید.'
              : '';
      showImage(imageTip || 'انتخاب شده · ' + selected.textContent, !!imageTip);

      const topic = suggestTopic(heading, content);
      showTopic(
        topic
          ? 'بر اساس متن، «' + topic + '» پیشنهاد می‌شود. این دسته ذخیره نمی‌شود.'
          : 'پیشنهادی پیدا نشد. بررسی کنید که عنوان، موضوع مطلب را نشان دهد. دسته‌بندی ذخیره نمی‌شود.',
        !topic,
      );

      const count = list.querySelectorAll('.ed-review').length;
      update(status, count ? numbers.format(count) + ' مورد برای بررسی' : 'بررسی‌ها کامل شد');
    }

    form.addEventListener('input', render);
    picker.addEventListener('change', render);
    photo.addEventListener('load', render);
    photo.addEventListener('error', render);
    // selectPhoto() adds an option and sets the value without a change event.
    new MutationObserver(render).observe(picker, { childList: true });
    render();
  }

  function start() {
    // builder.js replaces the view's direct children on each navigation.
    const view = document.querySelector('main > section.builder > .b-alert + div');
    if (!view) return;
    const refresh = () => mount(view.querySelector(':scope > form'));
    new MutationObserver(refresh).observe(view, { childList: true });
    refresh();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else start();
})();
