(() => {
  'use strict';

  const nonce = document.currentScript?.nonce;
  const navigation = performance.getEntriesByType('navigation')[0];
  const sameSitePage = document.referrer.startsWith(location.origin + '/');
  const playIntro = navigation?.type === 'reload' || (!sameSitePage && navigation?.type !== 'back_forward');

  function start() {
    if (document.querySelector('link[data-rasta-motion]')) return;
    const style = document.createElement('link');
    style.rel = 'stylesheet';
    style.href = '/brand/motion-v18.css';
    style.dataset.rastaMotion = '';
    style.addEventListener('load', () => {
      if (playIntro) document.documentElement.dataset.rastaIntro = 'active';
      const rain = document.createElement('script');
      rain.src = '/brand/matrix-rain.js?v=4';
      if (nonce) rain.nonce = nonce;
      document.head.append(rain);
    }, { once: true });
    document.head.append(style);
  }

  function afterPageLoad() {
    window.requestAnimationFrame(() => window.requestAnimationFrame(start));
  }

  if (document.readyState === 'complete') afterPageLoad();
  else window.addEventListener('load', afterPageLoad, { once: true });
})();
