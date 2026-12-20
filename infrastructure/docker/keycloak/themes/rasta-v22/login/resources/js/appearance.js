(() => {
  'use strict';

  const html = document.documentElement;
  const isPersian = html.lang.startsWith('fa');
  const pref = document.cookie.split('; ').find((value) => value.startsWith('rasta_theme='));
  const darkStart = pref === 'rasta_theme=dark';
  html.dataset.rastaTheme = darkStart ? 'dark' : 'light';

  function mount() {
    const login = document.querySelector('.pf-v5-c-login__container');
    if (!login || login.querySelector('.rasta-appearance')) return;

    const toolbar = document.createElement('div');
    toolbar.className = 'rasta-appearance';
    const locale = document.getElementById('login-select-toggle');

    if (locale) {
      const original = locale.closest('.pf-v5-c-form-control');
      const language = document.createElement('div');
      language.className = 'rasta-control rasta-language';
      language.title = isPersian ? 'زبان' : 'Language';
      language.append(locale);
      toolbar.append(language);
      original?.parentElement?.remove();
    }

    const theme = document.createElement('button');
    theme.type = 'button';
    theme.className = 'rasta-control rasta-theme-toggle';
    theme.setAttribute('aria-label', isPersian ? 'حالت تیره' : 'Dark mode');
    theme.title = isPersian ? 'تغییر تم' : 'Change theme';
    theme.setAttribute('aria-pressed', String(darkStart));
    theme.addEventListener('click', () => {
      const dark = html.dataset.rastaTheme !== 'dark';
      html.dataset.rastaTheme = dark ? 'dark' : 'light';
      theme.setAttribute('aria-pressed', String(dark));
      document.cookie =
        'rasta_theme=' +
        html.dataset.rastaTheme +
        '; Path=/; Max-Age=31536000; SameSite=Lax; Secure';
    });
    toolbar.append(theme);
    login.append(toolbar);

    const footer = document.createElement('footer');
    footer.className = 'rasta-site-footer';
    const year = new Date().getUTCFullYear();
    const persianYear = new Intl.NumberFormat('fa-IR', { useGrouping: false }).format(year);
    const persian = document.createElement('p');
    persian.lang = 'fa';
    persian.dir = 'rtl';
    persian.textContent = '© ' + persianYear + ' شرکت رستا نوآور انفورماتیک. تمامی حقوق محفوظ است.';
    const english = document.createElement('p');
    english.lang = 'en';
    english.dir = 'ltr';
    english.textContent = '© ' + year + ' Rasta Noavar Informatics Co. All rights reserved.';
    footer.append(persian, english);
    document.body.append(footer);
  }

  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})();
