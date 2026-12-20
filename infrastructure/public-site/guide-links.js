(() => {
  'use strict';

  // The public article renderer must supply the verified ID on its own button.
  // Titles, images and card order cannot establish identity.
  function uniqueCard(library, id) {
    if (!/^[1-9][0-9]{0,15}$/.test(id) || !Number.isSafeInteger(Number(id))) return;
    const cards = library.querySelectorAll('button.story[data-guide-id="' + id + '"]');
    if (cards.length === 1) return cards[0];
  }

  function controls(reader, id) {
    const url = new URL('/site/', location.origin);
    url.searchParams.set('guide', id);
    url.hash = 'guides';

    const group = document.createElement('div');
    group.className = 'guide-links';
    const link = document.createElement('a');
    link.href = url.href;
    link.referrerPolicy = 'no-referrer';
    link.textContent = 'پیوند مستقیم مطلب';

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = 'کپی پیوند';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    const manual = document.createElement('input');
    manual.readOnly = true;
    manual.hidden = true;
    manual.dir = 'ltr';
    manual.value = url.href;
    manual.setAttribute('aria-label', 'پیوند مطلب برای کپی دستی');
    group.append(link, copy, status, manual);

    copy.addEventListener('click', async () => {
      status.textContent = '';
      try {
        await navigator.clipboard.writeText(url.href);
        manual.hidden = true;
        status.textContent = 'پیوند مطلب کپی شد.';
      } catch {
        if (!reader.open || !group.isConnected) return;
        status.textContent = 'کپی خودکار انجام نشد. پیوند زیر را کپی کنید.';
        manual.hidden = false;
        if (document.activeElement === copy) {
          manual.focus();
          manual.select();
        }
      }
    });
    return group;
  }

  function init() {
    const library = document.querySelector('#guides #library');
    const reader = document.querySelector('#reader');
    const reading = reader?.querySelector('#reading');
    if (!library || !reading) return;

    // The existing story handler opens the dialog and replaces #reading
    // synchronously. Its next render (including a form) removes these controls.
    library.addEventListener('click', (event) => {
      const card = event.target.closest('button.story[data-guide-id]');
      if (!card || !reader.open || reading.querySelector('form, .guide-links')) return;
      const id = card.dataset.guideId;
      if (uniqueCard(library, id) === card) reading.prepend(controls(reader, id));
    });

    const params = new URLSearchParams(location.search);
    const ids = params.getAll('guide');
    if (params.has('form') || location.hash !== '#guides' || ids.length !== 1) return;

    const initialURL = location.href;
    function openRequested() {
      if (!library.querySelector('button.story')) return;
      observer.disconnect();
      const card = uniqueCard(library, ids[0]);
      if (
        !card ||
        card.disabled ||
        card.closest('[hidden]') ||
        reader.open ||
        location.href !== initialURL ||
        document.activeElement !== document.body
      )
        return;

      // showModal remembers this button for native focus return on close.
      card.focus();
      card.click();
    }

    // stories.js appends the entire public list in one synchronous loop.
    const observer = new MutationObserver(openRequested);
    observer.observe(library, { childList: true });
    openRequested();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
