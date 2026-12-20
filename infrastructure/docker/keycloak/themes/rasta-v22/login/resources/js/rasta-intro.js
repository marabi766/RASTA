(() => {
  'use strict';

  function showIntro() {
    const navigation = performance.getEntriesByType('navigation')[0];
    if (navigation?.type !== 'reload') return;

    const splash = document.createElement('div');
    splash.className = 'rasta-kc-splash';
    splash.setAttribute('aria-hidden', 'true');

    const stage = document.createElement('div');
    stage.className = 'rasta-kc-splash-stage';

    const logo = document.createElement('div');
    logo.className = 'rasta-kc-splash-logo';
    const name = document.createElement('span');
    name.textContent = 'رستا';
    const graph = document.createElement('div');
    graph.className = 'rasta-kc-splash-network';

    stage.append(logo, name, graph);
    splash.append(stage);
    document.body.prepend(splash);
    document.dispatchEvent(new Event('rasta:splash-ready'));

    splash.addEventListener('animationend', (event) => {
      if (event.target === splash) splash.remove();
    });
  }

  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', showIntro, { once: true });
  else showIntro();
})();
