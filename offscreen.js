// Offscreen document: единственное место в MV3, где есть URL.createObjectURL.
// Создаёт blob: URL и возвращает его в background — chrome.downloads
// доступен только в контексте background/расширения, но не в offscreen.

const pending = new Map();      // id -> { parts: Uint8Array[], mime, received, size }
const createdUrls = [];         // blob: URL для отложенного revoke

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return;

  if (msg.type === 'INIT_DOWNLOAD') {
    pending.set(msg.id, {
      parts: [],
      mime: msg.mime || 'application/octet-stream',
      received: 0,
      size: msg.size,
    });
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'CHUNK_B64') {
    const rec = pending.get(msg.id);
    if (!rec) { sendResponse({ ok: false, error: 'no-init' }); return true; }
    try {
      const bin = atob(msg.b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      rec.parts.push(u8);
      rec.received += u8.length;
      sendResponse({ ok: true });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
    return true;
  }

  if (msg.type === 'FINALIZE') {
    const rec = pending.get(msg.id);
    pending.delete(msg.id);
    if (!rec) { sendResponse({ ok: false, error: 'no-init' }); return true; }
    try {
      const blob = new Blob(rec.parts, { type: rec.mime });
      const url = URL.createObjectURL(blob);
      createdUrls.push(url);
      // background сам вызовет chrome.downloads.download.
      sendResponse({ ok: true, url, size: rec.received });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
    return true;
  }

  if (msg.type === 'REVOKE') {
    try { URL.revokeObjectURL(msg.url); } catch {}
    const i = createdUrls.indexOf(msg.url);
    if (i >= 0) createdUrls.splice(i, 1);
    sendResponse({ ok: true });
    return true;
  }
});