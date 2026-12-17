(() => {
  function returnToPortal() {
    const link = document.getElementById('rasta-logout-recovery');
    const path = location.pathname;
    if (
      !link ||
      !(
        path.endsWith('/openid-connect/logout') ||
        path.endsWith('/openid-connect/logout/logout-confirm')
      )
    )
      return;
    if (new URL(link.href).origin !== location.origin) return;
    window.setTimeout(() => location.replace(link.href), 1400);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', returnToPortal, { once: true });
  } else {
    returnToPortal();
  }
})();
