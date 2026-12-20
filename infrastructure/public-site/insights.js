(() => {
  'use strict';

  const number = new Intl.NumberFormat('fa-IR');

  async function summarize(kind) {
    const response = await fetch('/site/manage-' + kind, {
      method: 'GET',
      mode: 'same-origin',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (data?.error || !Array.isArray(data?.[kind])) return null;

    const counts = { drafts: 0, published: 0, public: 0, restricted: 0 };
    for (const item of data[kind]) {
      if (typeof item?.published !== 'boolean') return null;
      if (!item.published) {
        counts.drafts++;
        continue;
      }
      counts.published++;
      if (kind === 'forms') {
        const mode = item.access === undefined ? 'public' : item.access?.mode;
        if (mode !== 'public' && mode !== 'restricted') return null;
        counts[mode]++;
      }
    }
    return counts;
  }

  function node(tag, text = '') {
    const element = document.createElement(tag);
    element.textContent = text;
    return element;
  }

  function addRow(body, label, tab, counts) {
    const row = body.insertRow();
    const header = node('th');
    header.scope = 'row';
    const action = node('button', label);
    action.type = 'button';
    action.addEventListener('click', () => {
      tab.click();
      tab.focus({ preventScroll: true });
    });
    header.append(action);
    row.append(header);
    row.insertCell().textContent = number.format(counts.drafts);
    row.insertCell().textContent = number.format(counts.published);
  }

  function overview(articles, forms, articleTab, formTab) {
    const panel = node('section');
    panel.id = 'cms-insights';
    panel.setAttribute('aria-labelledby', 'cms-insights-title');
    const table = node('table');
    const heading = node('h2', 'وضعیت انتشار');
    heading.id = 'cms-insights-title';
    table.createCaption().append(heading);
    const headers = table.createTHead().insertRow();
    for (const label of ['محتوا', 'پیش‌نویس', 'منتشرشده']) {
      const cell = node('th', label);
      cell.scope = 'col';
      headers.append(cell);
    }
    const body = table.createTBody();
    addRow(body, 'مدیریت مطالب', articleTab, articles);
    addRow(body, 'مدیریت فرم‌ها', formTab, forms);

    const access = node('p');
    access.append(
      node('span', 'دسترسی به فرم‌های منتشرشده'),
      node('strong', 'عمومی ' + number.format(forms.public)),
      node('strong', 'محدود ' + number.format(forms.restricted)),
    );
    panel.append(table, access);
    return panel;
  }

  async function start() {
    const dashboard = document.getElementById('dashboard');
    const articleTab = document.getElementById('article-builder');
    const formTab = document.getElementById('form-builder');
    if (!dashboard || !articleTab || !formTab) return;
    const canMount = () =>
      dashboard.isConnected && !dashboard.hidden && !dashboard.querySelector('#cms-insights');
    if (!canMount()) return;

    try {
      const [articles, forms] = await Promise.all([summarize('articles'), summarize('forms')]);
      if (!articles || !forms || !canMount()) return;
      dashboard.insertBefore(
        overview(articles, forms, articleTab, formTab),
        dashboard.querySelector(':scope > .desk-art'),
      );
    } catch {
      // Leave the existing dashboard intact if either request fails.
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else start();
})();
