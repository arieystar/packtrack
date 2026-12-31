(function () {
  const scriptEl = document.currentScript;
  const source = (scriptEl && scriptEl.getAttribute('data-source')) || 'frontend-ui';
  let lastSent = 0;

  function sendClientLog(msg, stack, code) {
    const now = Date.now();
    if (now - lastSent < 3000) return;
    lastSent = now;
    try {
      fetch('/api/logs/client', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: source,
          level: 'ERROR',
          event_code: code || 'CLIENT_JS_ERROR',
          message: String(msg || 'Unknown JS Error'),
          stack: String(stack || ''),
          url: location.pathname
        })
      }).catch(function () { });
    } catch (e) { }
  }

  window.addEventListener('error', function (e) {
    const msg = e.message || 'Uncaught error';
    const stack = (e.error && e.error.stack) ? e.error.stack : (e.filename + ':' + e.lineno);
    sendClientLog(msg, stack, 'CLIENT_JS_ERROR');
  });

  window.addEventListener('unhandledrejection', function (e) {
    const r = e.reason;
    const msg = (r && r.message) ? r.message : String(r);
    const stack = (r && r.stack) ? r.stack : '';
    sendClientLog(msg, stack, 'CLIENT_PROMISE_REJECTION');
  });
})();
