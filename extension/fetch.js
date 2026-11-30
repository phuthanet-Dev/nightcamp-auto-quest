// Isolated world: fetch the newest bot from GitHub (the extension's own host permission — the game page's CSP
// can't block it), keep the last good copy, and hand the code to page.js in the page's world.
// Order: GitHub → last good copy (chrome.storage) → the copy bundled with the extension (aq.js).
(async () => {
  const MARK = '==UserScript==';
  const send = (code, from) => window.postMessage({ aqExt: 'code', code, from }, location.origin);
  const verOf = (code) => (code.match(/@version\s+([\d.]+)/) || [])[1] || '?';

  let url = '';
  try { url = (await chrome.storage.sync.get('aqUrl')).aqUrl || AQ_DEFAULT_URL; } catch { url = AQ_DEFAULT_URL; }

  if (url) {
    try {
      const r = await fetch(url + (url.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
      const code = r.ok ? await r.text() : '';
      if (code.includes(MARK)) {
        try { await chrome.storage.local.set({ aqCode: code }); } catch {}
        return send(code, `GitHub v${verOf(code)}`);
      }
      console.warn('[AQ ext] GitHub ตอบกลับไม่ใช่สคริปต์บอท', r.status);
    } catch (e) { console.warn('[AQ ext] โหลดจาก GitHub ไม่ได้', e); }
  }
  try {
    const { aqCode } = await chrome.storage.local.get('aqCode');
    if (aqCode && aqCode.includes(MARK)) return send(aqCode, `สำเนาล่าสุด v${verOf(aqCode)} (ออฟไลน์)`);
  } catch {}
  try {
    const code = await (await fetch(chrome.runtime.getURL('aq.js'))).text();
    send(code, `ตัวที่มากับส่วนขยาย v${verOf(code)}`);
  } catch (e) { console.error('[AQ ext] ไม่มีสคริปต์บอทให้โหลด', e); }
})();
