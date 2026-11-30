// Page world: run the bot code fetch.js sends (once per page load). The bot needs the page's own window (NC, __nc).
(() => {
  let ran = false;
  window.addEventListener('message', (ev) => {
    if (ran || ev.source !== window || ev.data?.aqExt !== 'code' || typeof ev.data.code !== 'string') return;
    ran = true;
    try {
      (0, eval)(ev.data.code + '\n//# sourceURL=nightcamp-auto-quest.user.js');
      console.info('[AQ ext] โหลดบอทแล้ว:', ev.data.from);
    } catch (e) { console.error('[AQ ext] รันบอทไม่ได้', e); }
  });
})();
