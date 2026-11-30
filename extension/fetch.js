// Isolated world: fetch the newest bot from GitHub (the extension's own host permission — the game page's CSP
// can't block it), keep the last good copy, and hand the code to page.js in the page's world.
// Order: GitHub → last good copy (chrome.storage) → the copy bundled with the extension (aq.js).
(async () => {
  const MARK = '==UserScript==';
  const send = (code, from) => window.postMessage({ aqExt: 'code', code, from }, location.origin);
  const verOf = (code) => (code.match(/@version\s+([\d.]+)/) || [])[1] || '?';

  let url = '';
  try { url = (await chrome.storage.sync.get('aqUrl')).aqUrl || AQ_DEFAULT_URL; } catch { url = AQ_DEFAULT_URL; }

  // raw.githubusercontent.com caches a branch file for 5 minutes whatever the query string: a push followed by a
  // refresh still got the old bot. The newest commit's id (GitHub API, not cached that way) gives a link that is
  // never stale: .../<commit>/dist/... ; any failure falls back to the branch link.
  async function freshUrl(u) {
    const m = u.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/);
    if (!m) return u;
    try {
      const r = await fetch(`https://api.github.com/repos/${m[1]}/${m[2]}/commits/${m[3]}`, { cache: 'no-store', headers: { Accept: 'application/vnd.github.sha' } });
      const sha = r.ok ? (await r.text()).trim() : '';
      if (/^[0-9a-f]{40}$/.test(sha)) return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${sha}/${m[4]}`;
    } catch {}
    return u;
  }

  if (url) {
    try {
      const fresh = await freshUrl(url);
      const r = await fetch(fresh + (fresh.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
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
