const TOKEN_KEYS = ['token'];

function getToken() {
  for (const k of TOKEN_KEYS) {
    const v = localStorage.getItem(k);
    if (v && v.startsWith('eyJ')) return v;
  }
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    const v = localStorage.getItem(k);
    if (v && v.startsWith('eyJ') && v.split('.').length === 3) return v;
  }
  return null;
}

function decodeJwtPayload(token) {
  try {
    const b64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const decoded = atob(b64);
    return JSON.parse(decodeURIComponent(
      decoded.split('').map(c =>
        '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)
      ).join('')
    ));
  } catch { return null; }
}

// ================== ЧТЕНИЕ ВЫДЕЛЕНИЯ ИЗ СТРАНИЦЫ ==================
function readSelectionViaBridge() {
  return new Promise((resolve) => {
    const id = 'pixbi_' + Math.random().toString(36).slice(2);
    let done = false;
    function onMsg(e) {
      if (e.source !== window) return;
      if (!e.data || e.data.__pixbi_resp !== id) return;
      done = true;
      window.removeEventListener('message', onMsg);
      resolve(e.data.payload || { selected: [], unknown: [], total: 0 });
    }
    window.addEventListener('message', onMsg);
    window.postMessage({ __pixbi_req: id }, '*');
    setTimeout(() => {
      if (done) return;
      window.removeEventListener('message', onMsg);
      resolve({ selected: [], unknown: [], total: 0, hookTimeout: true });
    }, 1500);
  });
}

// ================== ОБРАБОТЧИК СООБЩЕНИЙ ==================
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'GET_TOKEN') {
    const token = getToken();
    const payload = token ? decodeJwtPayload(token) : null;
    const leftMs = payload?.exp ? payload.exp * 1000 - Date.now() : null;
    sendResponse({
      token,
      ok: !!token && (leftMs == null || leftMs > 30_000),
      expiresInMs: leftMs,
      username: payload?.username || payload?.displayName || payload?.unique_name || payload?.name || payload?.sub,
    });
    return true;
  }

  if (msg.type === 'GET_SELECTION') {
    readSelectionViaBridge()
      .then(payload => sendResponse({ ok: true, ...payload }))
      .catch(err => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
});