// ==UserScript==
// @name         Night Camp Auto Quest
// @namespace    nightcamp-auto-quest
// @version      3.86
// @description  Auto accept/submit quests in Night Camp (human-like) with Premium-like features + auto-craft + auto-gather (wood/mine/farm)
// @match        https://play.nightcamp.app/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ─── Timing config (all in ms) ───
  const TICK_BASE = 2200;
  const TICK_JITTER = 1800;
  const REACT_MIN = 400;
  const REACT_MAX = 1800;
  const DIALOG_CLICK_MIN = 300;
  const DIALOG_CLICK_MAX = 900;
  const HANDIN_MIN = 800;
  const HANDIN_MAX = 2200;
  const TAKE_MIN = 600;
  const TAKE_MAX = 1800;

  // ─── Break config ───
  const MICRO_BREAK_CHANCE = 0.04;
  const MICRO_BREAK_MIN = 3000;
  const MICRO_BREAK_MAX = 12000;
  const LONG_BREAK_INTERVAL_MIN = 20;
  const LONG_BREAK_INTERVAL_MAX = 45;
  const LONG_BREAK_DURATION_MIN = 60;
  const LONG_BREAK_DURATION_MAX = 300;

  // ─── Retreat/recovery config ───
  const HP_RESUME_RATIO = 0.8;
  const SP_RETREAT_RATIO = 0.1;
  const RETREAT_TIMEOUT_MS = 120000; // the walk home from the graveyard runs past 30 s: it gave up halfway at 30% HP

  // ─── Potion config ───
  const POT_CHECK_INTERVAL = 3000;

  // ─── Inventory config ───
  // the game's own bands (NC.Weight.RULES.bands): 90% stops AUTO and pickups, 100% slows walking — go store before that
  const WEIGHT_SELL_PCT = 80;
  const SHOP_FALLBACK = { x: 1604, y: 2562, talk: 240 }; // Uncle Coco (NC.Shop.npc) in the middle of camp
  const DAILY_CHECK_INTERVAL = 120000;

  // ─── Auto-craft config ───
  const CRAFT_CHECK_INTERVAL = 2500;

  // ─── Hesitation ───
  const SKIP_TICK_CHANCE = 0.06;

  // ─── State ───
  let running = false;
  let timeoutId = null;
  let statusEl = null;
  let logEl = null;

  let nextLongBreak = 0;
  let onBreak = false;
  let breakStartedAt = 0;
  const BREAK_SAFETY_MS = (LONG_BREAK_DURATION_MAX + 30) * 1000;
  let wasDead = false;
  let diedAt = 0;
  const PARTY_RAISE_WAIT_MS = 11000;
  let retreating = false;
  let retreatStartedAt = 0;
  let lastDailyCheck = 0;
  let lastPotCheck = 0;
  let farmMapId = null;
  let selling = false;
  let sellStartedAt = 0;
  const SELL_TIMEOUT_MS = 4 * 60000; // walking back across maps can take a few minutes
  let weekClaimed = 0; // the week number whose chest was already asked for (this session)
  let lastCraftCheck = 0;
  let lastQuestTask = '';

  // ─── Sprint (Shift) ───
  // Holding Shift while moving runs faster (≈344 → 440 px/s, no SP cost). Held only while the game's own travel
  // drives the hero, released the moment it stops so it never leaks into combat or the player's own input.
  const SPRINT_CHECK_MS = 200;
  const POT_GUARD_MS = 200; // every guard tick: the drink decision needs the HP it just sampled
  // gathering reacts faster than questing: a short tick and short pauses (mobs respawn while we dawdle)
  // THREAT_R stays inside CLEAR_R (400): the game's AUTO only chases within its radius, so a threat counted
  // further out was never killed and clearArea() looped until its timeout while mobs kept respawning
  const THREAT_R = 280, THREAT_CLOSE_R = 160;
  const GATHER_TICK_MIN = 400, GATHER_TICK_MAX = 900;
  const GATHER_REACT_MIN = 120, GATHER_REACT_MAX = 380;
  let gatherActive = false; // a gather mode or a quest's life objective is driving the hero
  let clearing = false;     // clearArea() running
  let huntActive = false;
  let underLvHunt = false;
  let brokeHunt = false;    // quest mode borrowing the hunt loop: no red potion and no coins to buy one → loot an easy map first
  const BROKE_POT_N = 30;   // the easy-map loot run ends when junk + coins buy this many of the cheapest red  // quest mode borrowing the hunt loop: the next main quest is above the hero's level
  const QUEST_LV_SLACK = 2; // take a quest up to this many levels above the hero   // hunt mode is driving the hero
  let fightNow = false;     // guardWatch saw a threat
  const BREAK_MOB_R = 400; // no idling with a monster this close
  // Shift is the game's Dash (dash.js): one tap = a 300-unit hop toward the mouse (no WASD held), cooldown 1.8–3 s.
  // The game sets mouse.active on the first mousemove over the view and never clears it, so the hop always follows the
  // mouse: like a player, the bot first points the mouse a little ahead of where the hero is walking (a mousemove on the
  // game's view), then taps Shift — only on a steady straight run out of a fight, with a human pause after the cooldown
  // and now and then not at all. Never while the player's own hand was on the mouse / keys in the last few seconds.
  const DASH_MIN_SPEED = 150, DASH_STEADY_MS = 500, DASH_HEADING_MAX = 0.42, DASH_FIGHT_R = 420, HAND_QUIET_MS = 4000;
  let sprintTimer = null;
  let dashNextAt = 0, dashKeyDown = false, lastHandAt = 0;
  const moveTrail = []; // [t, x, y] of the hero, the last second
  for (const ev of ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart'])
    window.addEventListener(ev, e => { if (e.isTrusted) lastHandAt = Date.now(); }, { capture: true, passive: true });
  function tapShift() {
    const o = (down) => ({ key: 'Shift', code: 'ShiftLeft', keyCode: 16, which: 16, shiftKey: down, bubbles: true });
    dashKeyDown = true;
    window.dispatchEvent(new KeyboardEvent('keydown', o(true)));
    setTimeout(() => { window.dispatchEvent(new KeyboardEvent('keyup', o(false))); dashKeyDown = false; }, humanDelay(55, 140));
  }
  // the mouse over the world point (wx, wy): the game reads wx = cam.x + sx / scale, sx = clientX · view.width / innerWidth
  function pointMouseAt(g, wx, wy) {
    const cv = document.getElementById('view');
    if (!cv || !g.cam || !g.scale) return false;
    const cx = (wx - g.cam.x) * g.scale * innerWidth / cv.width, cy = (wy - g.cam.y) * g.scale * innerHeight / cv.height;
    if (!(cx > 4 && cy > 4 && cx < innerWidth - 4 && cy < innerHeight - 4)) return false;
    cv.dispatchEvent(new MouseEvent('mousemove', { clientX: cx, clientY: cy, bubbles: true }));
    return true;
  }
  function setSprint(on) {
    const g = gm(), p = g?.player, now = Date.now();
    if (!p) return;
    moveTrail.push([now, p.x, p.y]);
    while (moveTrail.length && moveTrail[0][0] < now - 1000) moveTrail.shift();
    if (!on || dashKeyDown || now < dashNextAt || now - lastHandAt < HAND_QUIET_MS) return;
    const D = nc()?.DASH;
    if (!D || (p.cd && p.cd.dash > 0) || p.dash || p.casting || p.channel || p.lifeAct || p.sit || g.paused || g.input?.mx || g.input?.my) return;
    if (p.dead > 0 || Escape.active()) return; // (the escape dashes on its own)
    if (!passingThrough(g) && (g.enemies || []).some(e => e && e.hp > 0 && !e.dead && Math.hypot(e.x - p.x, e.y - p.y) < DASH_FIGHT_R)) return;
    // a steady run: the last DASH_STEADY_MS in one direction, fast enough
    const old = moveTrail.find(t => t[0] >= now - DASH_STEADY_MS - 120);
    const mid = moveTrail.find(t => t[0] >= now - DASH_STEADY_MS / 2);
    if (!old || !mid || now - old[0] < DASH_STEADY_MS * 0.8) return;
    const vx = (p.x - old[1]) / ((now - old[0]) / 1000), vy = (p.y - old[2]) / ((now - old[0]) / 1000), sp = Math.hypot(vx, vy);
    if (sp < DASH_MIN_SPEED) return;
    const ux = p.x - mid[1], uy = p.y - mid[2], un = Math.hypot(ux, uy);
    if (!un || Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (un * sp)))) > DASH_HEADING_MAX) return; // still turning
    dashNextAt = now + humanDelay(300, 1500);
    if (Math.random() < 0.2) return; // a player doesn't dash at every chance
    const ahead = humanDelay(260, 420);
    if (!pointMouseAt(g, p.x + (vx / sp) * ahead, p.y - 60 + (vy / sp) * ahead)) return;
    dashKeyDown = true; // (held until the tap is done)
    setTimeout(() => { dashKeyDown = false; tapShift(); SysCount.bump('dash'); }, humanDelay(70, 180)); // the hand on the mouse, then the key
  }
  // Runs every SPRINT_CHECK_MS while the bot is on, independent of the slow tick: sprint + potions.
  // (potions only every 3 s from the tick let a mob pack take a full HP bar in between)
  function guardWatch() {
    setSprint(running && !(gm()?.player?.dead > 0));
    if (running) { PotionBrain.sample(); PotionBrain.holdAutoLines(); }
    if (running) Escape.tick();
    if (running && !Escape.active()) StuckWatch.tick();
    if (running) Danger.tick();
    if (running && Date.now() - lastPotCheck > POT_GUARD_MS) { lastPotCheck = Date.now(); checkPotions(); }
    // a monster chasing us (or right next to us) while gathering → drop everything and fight now,
    // instead of noticing on the next slow tick or only after HP drops
    if (running && gatherActive && !clearing && !Escape.active() && threatNear() && !leavingByPortal(gm())) fightNow = true; // (gathering: clear them first, even on the way to a node)
    if (running) PortalWatch.tick();
    // hunt mode (party follow included): a monster after us on the way → stop walking and fight it (walking on with
    // AUTO off let a pack follow and kill the hero on the way to the leader); huntTick resumes the trip after
    else if (running && huntActive && !retreating && !selling && !Escape.active() && threatNear() && !leavingByPortal(gm()) && !passingThrough(gm()) && !walkingOn(gm())) {
      fightNow = true;
      const g = gm(), N = nc();
      try { if (N?.Travel?.on) N.Travel.stop(); } catch {}
      try { if (N?.Auto && !N.Auto.on) { N.Auto.setRange(g, 'near', CLEAR_R); N.Auto.toggle(g); huntRangeKey = ''; } } catch {}
    }
  }

  // a live monster that has picked a target (chase / windup / dash) within THREAT_R, or any within THREAT_CLOSE_R
  // a monster's tgt is the online user id of the hero it chases (NC.Online.userId); offline any target counts
  // Is this monster after us? Online the monsters carry no target id (e.tgt is empty: 0 of 13 round a death were seen
  // "after me"), only their own state; offline e.tgt is the actor (or the hero's id). So: a target that is us, else a
  // monster in an attacking state (chase / windup / dash / leap / swoop / attack…) close enough that it is us it wants
  // — in a party the nearest hero is a fair guess, and a monster that close is a danger either way.
  const CALM_STATES = new Set(['idle', 'wander', 'return', 'home', 'sleep', 'asleep', 'dead', 'spawn', 'rest']);
  const AFTER_R = 520;
  function isAfterMe(e, p) {
    p = p || gm()?.player;
    if (!e || !p) return false;
    const t = e.tgt;
    if (t) {
      if (t === p) return true;
      const me = nc()?.Online?.userId;
      if (typeof t === 'string' || typeof t === 'number') return !me || String(t) === String(me);
      if (typeof t === 'object') return false; // a teammate (offline party)
    }
    const st = e.state;
    if (!st || CALM_STATES.has(st)) return false;
    const d = Math.hypot(e.x - p.x, e.y - p.y);
    if (d > AFTER_R) return false;
    // another hero (a teammate) nearer to it than we are: it is after him
    try {
      for (const r of nc()?.Online?.remotes?.values?.() || []) {
        if (r && !(r.dead > 0) && Number.isFinite(r.x) && Math.hypot(e.x - r.x, e.y - r.y) < d - 60) return false;
      }
    } catch {}
    return true;
  }

  function threatNear() {
    const g = gm(), p = g?.player;
    if (!p || p.dead > 0) return false;
    for (const e of g.enemies || []) {
      if (!e || !(e.hp > 0) || e.dead) continue;
      const d = Math.hypot(e.x - p.x, e.y - p.y);
      if (d < THREAT_CLOSE_R || (d < THREAT_R && isAfterMe(e, p))) return true;
    }
    return false;
  }

  // ─── Auto-stop timer ───
  let stopAt = 0;

  // ─── Stats tracking ───
  const stats = {
    startTime: 0,
    questsDone: 0,
    dailyClaimed: 0,
    deaths: 0,
    potsDrunk: 0,
    sellTrips: 0,
    gathered: 0,
  };

  // ─── Random helpers ───
  function rand(min, max) { return min + Math.random() * (max - min); }
  function randInt(min, max) { return Math.floor(rand(min, max + 1)); }
  function gaussRand(mean, stddev) {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.max(0, mean + Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v) * stddev);
  }
  function humanDelay(min, max) {
    const mean = (min + max) / 2, stddev = (max - min) / 4;
    return Math.max(min, Math.min(max, gaussRand(mean, stddev)));
  }
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
  function fmtTime(ms) {
    const s = Math.floor(ms / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60);
    if (h > 0) return `${h}h${(m % 60).toString().padStart(2, '0')}m`;
    return `${m}m${(s % 60).toString().padStart(2, '0')}s`;
  }

  // ─── Game accessors ───
  function nc() { return window.NC; }
  function gm() { return window.__nc?.game; }

  function questInfo() {
    const Q = nc()?.Quests;
    if (!Q) return null;
    const q = Q.cur();
    if (!q) return null;
    const prog = Q.state?.prog;
    const objs = q.obj?.map((o, i) => ({
      name: o.name || o.id, need: o.n,
      have: prog?.[i] ?? 0, done: o.ok || (prog?.[i] >= o.n),
    }));
    // ready = the game's own hand-in test (questauto.js dueQuest: q.ok && state.on && Q.ready(q, p)); q.ok only means
    // the quest is open, state.on that it was taken — a quest not taken yet can't be handed in, however its goals read
    const p = gm()?.player, taken = !!Q.state?.on;
    let ready = false;
    try { ready = !!(q.ok && taken && Q.ready && p && Q.ready(q, p)); } catch {}
    return { title: q.title, map: q.map, lv: q.lv, ok: q.ok, taken, ready, objs, id: q.id };
  }

  function nearNPC() {
    const g = gm(), N = nc();
    if (!N?.questTalk || !g || !N.Quests) return false;
    const q = N.Quests.cur();
    if (!q) return false;
    return N.questTalk(g, q);
  }

  // ─── Simulated mouse click ───
  function simClick(el) {
    if (!el) return Promise.resolve();
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width * (0.3 + Math.random() * 0.4);
    const cy = rect.top + rect.height * (0.3 + Math.random() * 0.4);
    const opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    return new Promise(resolve => {
      setTimeout(() => {
        el.dispatchEvent(new PointerEvent('pointerup', opts));
        el.dispatchEvent(new MouseEvent('mouseup', opts));
        el.dispatchEvent(new MouseEvent('click', opts));
        resolve();
      }, randInt(40, 140));
    });
  }

  // ─── Quest actions ───
  // Take / hand in, then wait for the quest book to move. Online the call only sends a request (online/quests.js) and
  // the server's answer writes NC.Quests.state a beat later (st.on, st.i) — or never, when it refuses (out of reach,
  // level too low). These used to report success right away: a refused hand-in was logged as "submitted", and the
  // take sent straight after it went out with the old quest's id, so the server turned it down too.
  const QUEST_ANSWER_MS = 5000;
  async function waitQuest(test, ms = QUEST_ANSWER_MS) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try { if (test(nc()?.Quests)) return true; } catch {}
      await sleep(250);
    }
    return false;
  }
  async function handIn() {
    const Q = nc()?.Quests, g = gm();
    if (!Q?.handIn || !g || !Q.state?.on) return false;
    const was = Q.cur()?.id;
    try { Q.handIn(g); } catch { return false; }
    return waitQuest(Qn => !Qn.state?.on || Qn.cur()?.id !== was);
  }
  async function takeQuest() {
    const Q = nc()?.Quests, g = gm();
    if (!Q?.take || !g || !Q.cur() || Q.state?.on) return false;
    try { Q.take(g); } catch { return false; }
    return waitQuest(Qn => !!Qn.state?.on);
  }
  function ensureAuto() {
    if (gatherMode() !== 'quest') return; // the other modes drive the hero themselves; quest AUTO would walk him off
    const N = nc(); if (N?.QuestAuto && !N.QuestAuto.on) N.QuestAuto.start();
  }

  // ─── Navigation ───
  function goHome() { goToMap('camp'); } // (the same way as any map: warp at the portal, else the game's travel)

  // Portals (the game's own crossing, js/game.js): the hero warps after standing INSIDE the portal's ellipse (70 × 42)
  // for 0.55 s — and never while the fight AUTO is on: AUTO marks the portal "cool" and a cool portal waits until he
  // steps out of it. The bot used to send the warp itself from 180 px away (outside the ellipse: refused without a word)
  // and could switch AUTO on at the gate — he stood by the warp while monsters beat him. Now: AUTO off on the way, the
  // game's travel walks into the portal, a portal gone cool is stepped out of and back into, and nothing stops him to
  // fight within EXIT_PORTAL_R of the gate he is leaving by (crossing is the way out).
  const PORTAL_IN_X = 70, PORTAL_IN_Y = 42, EXIT_PORTAL_R = 320, PORTAL_STUCK_MS = 2500;
  let goingTo = null, portalWaitAt = 0, stepOutUntil = 0;
  const inPortal = (p, pt) => ((p.x - pt.x) / PORTAL_IN_X) ** 2 + ((p.y - pt.y) / PORTAL_IN_Y) ** 2 < 1;
  function nearestPortal(g, r) {
    const p = g?.player;
    if (!p || !Array.isArray(g.portals)) return null;
    let best = null, bd = r;
    for (const pt of g.portals) { const d = Math.hypot(p.x - pt.x, p.y - pt.y); if (d < bd) { bd = d; best = pt; } }
    return best;
  }
  // on the way out of this map and close to a gate: fighting here only holds him at the gate
  const PASS_STUCK_MS = 3000, PASS_MOVE_PX = 60;
  let passPos = null, passMovedAt = 0;
  function passingThrough(g) {
    const p = g?.player;
    if (!p || !goingTo || goingTo.map === g.mapId || Date.now() - goingTo.at > 180000) { passPos = null; return false; }
    const now = Date.now();
    if (!passPos || Math.hypot(p.x - passPos.x, p.y - passPos.y) > PASS_MOVE_PX) { passPos = { x: p.x, y: p.y }; passMovedAt = now; }
    if (now - passMovedAt > PASS_STUCK_MS) return false; // boxed in: fight our way out
    return true;
  }
  // walking anywhere (the game's travel on): a monster after us is outrun, not fought — unless boxed in (not moved
  // PASS_MOVE_PX in PASS_STUCK_MS), then fight our way out. Low HP still goes to Escape / the potions.
  let walkPos = null, walkMovedAt = 0;
  function walkingOn(g) {
    const p = g?.player;
    if (!p || !nc()?.Travel?.on) { walkPos = null; return false; }
    const now = Date.now();
    if (!walkPos || Math.hypot(p.x - walkPos.x, p.y - walkPos.y) > PASS_MOVE_PX) { walkPos = { x: p.x, y: p.y }; walkMovedAt = now; }
    return now - walkMovedAt <= PASS_STUCK_MS;
  }
  function leavingByPortal(g) {
    if (!g || !goingTo || goingTo.map === g.mapId || Date.now() - goingTo.at > 20000) return false;
    return !!nearestPortal(g, EXIT_PORTAL_R);
  }
  function goToMap(mapId) {
    const g = gm(), N = nc();
    if (!g || !N || g.mapId === mapId) { goingTo = null; return; }
    goingTo = { map: mapId, at: Date.now() };
    const A = N.Auto, p = g.player;
    try { if (A?.on) A.stop(g); } catch {} // (AUTO on holds every portal cool)
    if (Date.now() < stepOutUntil) return;  // stepping out of a cool portal
    const pt = nearestPortal(g, 160);
    if (pt && inPortal(p, pt)) {
      if (!portalWaitAt) portalWaitAt = Date.now();
      // inside and still here: the portal went cool (AUTO was on) — step out, the travel walks back in
      if (Date.now() - portalWaitAt > PORTAL_STUCK_MS) {
        portalWaitAt = 0; stepOutUntil = Date.now() + 1500;
        try { if (N.Travel?.on) N.Travel.stop(); } catch {}
        try { N.Travel?.go?.(g, { map: g.mapId, x: pt.x + (p.x >= pt.x ? 1 : -1) * 150, y: pt.y + 60, r: 25, clickMove: true }); } catch {}
        log('ยืนในประตูวาปแล้วไม่วาป · ก้าวออกแล้วเดินเข้าใหม่');
      }
      return;
    }
    portalWaitAt = 0;
    if (N.Travel?.go) { if (!N.Travel.on) { passMovedAt = Date.now(); passPos = null; N.Travel.go(g, { map: mapId, x: 0, y: 0, r: 99999 }); } return; }
    try { N.Maps.go(g, mapId); } catch {}
  }

  // Any mode (the quest AUTO's own walks too): the game's travel heading to another map, the hero standing inside a
  // portal and not taken for PORTAL_STUCK_MS — the fight AUTO holds it cool. AUTO off and a step out; the travel (the
  // game's or ours) walks back in and the warp fires.
  const PortalWatch = (() => {
    let since = 0, lastAt = 0;
    function tick() {
      const g = gm(), N = nc(), p = g?.player, T = N?.Travel;
      if (!p || p.dead > 0 || !T?.on || !T.target || !T.target.map || T.target.map === g.mapId) { since = 0; return; }
      const pt = nearestPortal(g, 160);
      if (!pt || !inPortal(p, pt) || !pt.cool) { since = 0; return; }
      if (!since) since = Date.now();
      if (Date.now() - since < PORTAL_STUCK_MS || Date.now() - lastAt < 4000) return;
      since = 0; lastAt = Date.now();
      try { if (N.Auto?.on) N.Auto.stop ? N.Auto.stop(g) : N.Auto.toggle(g); } catch {}
      const dir = p.x >= pt.x ? 1 : -1;
      try { if (g.input) { g.input.mx = dir; g.input.my = 0.6; setTimeout(() => { g.input.mx = 0; g.input.my = 0; }, humanDelay(350, 550)); } } catch {}
      log('ค้างในประตูวาป (AUTO สู้ล็อกประตู) · ปิด AUTO แล้วก้าวออกเข้าใหม่');
    }
    return { tick };
  })();

  // ─── Repair: worn gear mended at ป๋าหมูหริ่ง's forge (the game's own ซ่อมทั้งหมด) ───
  // Season 2 gear wears; an empty bar halves the piece's stats (NC.durK). The game's durability UI (NC.DurUI) gives the
  // bars the server sent (rows: { slot, pct }), the server's quote ({ coins, n }), whether the hero is near the forge
  // and repairAll() — the same press as the forge's button; the server prices it, checks the reach and takes the coins.
  // A worn piece at settings.junk.fix % sends the trip to camp by itself; on every visit to Uncle Coco, anything worn is
  // mended (after the potions: they come first).
  const REPAIR_LINES = [0, 10, 20, 30, 50];
  const REPAIR_WALK_MS = 30000;
  const Repair = (() => {
    let failedAt = 0;
    const D = () => nc()?.DurUI;
    function lowest() {
      try { const rows = D()?.rows?.() || []; return rows.filter(r => r && r.slot).reduce((m, r) => Math.min(m, r.pct), 101); } catch { return 101; }
    }
    function quote() { try { return D()?.quote?.() || { coins: 0, n: 0 }; } catch { return { coins: 0, n: 0 }; } }
    // a worn piece at the line (and not just refused: no coins), so the trip goes now
    function due() {
      const at = settings.junk?.fix | 0;
      if (!at || !D()?.repairAll || Date.now() - failedAt < 10 * 60000) return false;
      return lowest() <= at && quote().n > 0;
    }
    async function visit() {
      const N = nc(), g = gm(), F = N?.Forge?.npc, Dm = D();
      if (!(settings.junk?.fix | 0) || !g || !Dm?.repairAll) return;
      const q = quote();
      if (!(q.n > 0)) return;
      const p = g.player;
      if ((p.coins || 0) < q.coins) { failedAt = Date.now(); log(`เหรียญไม่พอซ่อม (ต้องใช้ ${q.coins} มี ${p.coins || 0}) · ไม่ซ่อมรอบนี้`); return; }
      if (!F) { failedAt = Date.now(); log('ไม่พบป๋าหมูหริ่ง · ไม่ได้ซ่อม'); return; }
      setStatus('ไปซ่อมของที่ป๋าหมูหริ่ง'); log(`แวะซ่อมของ ${q.n} ชิ้นที่ป๋าหมูหริ่ง (${q.coins} เหรียญ)`);
      const t0 = Date.now();
      while (running && Date.now() - t0 < REPAIR_WALK_MS && !(Dm.near ? Dm.near(g) : Math.hypot(p.x - F.x, p.y - F.y) < 150)) {
        try { if (!N.Travel?.on) N.Travel?.go?.(g, { map: 'camp', x: F.x - 30, y: F.y + 60, r: 40, name: 'ป๋าหมูหริ่ง', clickMove: true }); } catch {}
        await sleep(400);
      }
      try { N.Travel?.on && N.Travel.stop(); } catch {}
      if (!running) return;
      if (Dm.near && !Dm.near(g)) { failedAt = Date.now(); log('เดินไปไม่ถึงป๋าหมูหริ่ง · ไม่ได้ซ่อม'); return; }
      await sleep(humanDelay(REACT_MIN, REACT_MAX));
      const before = p.coins || 0;
      try { Dm.repairAll(); } catch {}
      await sleep(1600);
      const paid = Math.max(0, before - (p.coins || 0));
      if (paid > 0) log(`ซ่อมของ ${q.n} ชิ้น · ${paid} เหรียญ`);
      else { failedAt = Date.now(); log('กดซ่อมแล้วแต่ไม่เสียเหรียญ (เซิร์ฟเวอร์ไม่รับ?) · ลองใหม่ใน 10 นาที'); }
    }
    return { due, visit, lowest, quote };
  })();

  // ─── Status checks ───
  function isExhausted() {
    const p = gm()?.player, N = nc();
    if (!p) return false;
    return (p.sp / p.maxSp) < SP_RETREAT_RATIO && (N?.POT?.count?.(p, 'blue') ?? 999) === 0;
  }

  // carried weight the way the game's bag shows it (NC.Weight.of: p.load from the server, else counted locally)
  function weightOf() {
    const p = gm()?.player, W = nc()?.Weight;
    if (!p || !W?.of) return null;
    try { const L = W.of(p); return L && L.cap > 0 ? L : null; } catch { return null; }
  }
  function isOverweight() {
    const L = weightOf();
    return !!L && L.pct >= WEIGHT_SELL_PCT;
  }

  // Storage only works standing next to Uncle Coco (the game's nearShop: within S.talk + 40 of NC.Shop.npc)
  function shopSpot() {
    const S = nc()?.Shop;
    return S?.npc ? { x: S.npc.x, y: S.npc.y, talk: S.talk || SHOP_FALLBACK.talk } : SHOP_FALLBACK;
  }
  function nearShop() {
    const g = gm(), sp = shopSpot();
    return !!g && g.mapId === 'camp' && Math.hypot(g.player.x - sp.x, g.player.y - sp.y) < sp.talk;
  }
  // walk (across maps if needed) to Uncle Coco with the game's own travel
  // A clickMove trip only lives inside one map (the game's travel stops it the moment the map isn't its own), so it
  // was cancelled on every farm map and the hero stood still: a plain trip across maps instead. Still not walking
  // after a few tries (no route found) → the warp / map change to camp, the way goHome() does it.
  let shopTries = 0, tripCooldownUntil = 0, junkTrip = false;
  function goToShop() {
    const g = gm(), N = nc(), sp = shopSpot();
    if (!g || !N?.Travel?.go || N.Travel.on) return;
    shopTries++;
    if (shopTries > 3 && g.mapId !== 'camp') { log(`เดินไปลุงโกโก้ไม่ได้${N.Travel.note ? ` (${N.Travel.note})` : ''} ลองวาร์ปกลับค่าย`); shopTries = 0; goHome(); return; }
    try { N.Travel.go(g, { map: 'camp', x: sp.x, y: sp.y, r: Math.max(60, sp.talk - 80), name: 'ลุงโกโก้' }); } catch { goHome(); }
  }

  // ─── Potion drinking: worked out from the fight, not a fixed line ───
  // Where the potions went: the bot drank by a fixed line (HP 50% / SP 30%) at any time — walking, sitting at camp to
  // heal, between fights — and the game's AUTO drank as well by its own lines (whichever came first). Now:
  //   red  — only in a fight (a monster after us, hurt in the last 3 s, or swinging). The line is what the fight needs:
  //          room for two of the biggest blows seen this minute plus 1.5 s of the damage coming in now (35–65% of max
  //          HP); the HP the next 0.6 s will take already counts. A bottle goes only when the HP missing is at least 70%
  //          of what it heals (the game picks the size: NC.POT.pick) — under 25% HP that check is skipped.
  //   blue — only in a fight, and only under two casts of the dearest skill AUTO uses (page 1 of the bar); a bar that
  //          costs no SP never drinks blue. The same 70% rule.
  //   out of a fight nothing is drunk: HP / SP come back by themselves, and sitting in camp is free.
  // "line" mode: the fixed lines of the pot tab, still only in a fight.
  // While the bot runs it holds the game's AUTO potion lines at 0 (one decision, not two) and puts them back when it
  // stops; they are kept in localStorage as well, so a tab closed mid-run gets them back when the script loads again.
  const PotionBrain = (() => {
    const HURT_WIN = 3000, BIG_WIN = 60000, LEAD_S = 0.6, FIGHT_R = 420, AUTO_KEY = 'aq-autopot-saved';
    let hpWas = null, hurt = [], lastHurtAt = 0, drunk = { red: 0, blue: 0 }, held = false, redAt = [];
    function sample() {
      const p = gm()?.player;
      if (!p || p.dead > 0) { hpWas = null; return; }
      const now = Date.now();
      if (hpWas != null && p.hp < hpWas - 0.5) { hurt.push([now, hpWas - p.hp]); lastHurtAt = now; }
      hpWas = p.hp;
      while (hurt.length && hurt[0][0] < now - BIG_WIN) hurt.shift();
    }
    const rate = () => { const t = Date.now() - HURT_WIN; return hurt.filter(h => h[0] >= t).reduce((s, h) => s + h[1], 0) / (HURT_WIN / 1000); };
    const bigHit = () => hurt.reduce((m, h) => Math.max(m, h[1]), 0);
    function fighting(g, p) {
      if (Date.now() - lastHurtAt < HURT_WIN || p.atk?.on || p.skillLock > 0 || p.channel) return true;
      const me = nc()?.Online?.userId;
      return (g.enemies || []).some(e => {
        if (!e || !(e.hp > 0) || e.dead) return false;
        const d = Math.hypot(e.x - p.x, e.y - p.y);
        return d < THREAT_CLOSE_R || (d < FIGHT_R && isAfterMe(e, p));
      });
    }
    // the SP of the dearest skill AUTO may press (page 1 of the bar, learned, not switched off in AUTO's skill page)
    function spNeed(p) {
      const N = nc();
      let need = 0;
      try {
        const keys = N.Auto?.barKeys?.(p) || [], hb = N.hotbarOf?.(p) || {}, off = N.Auto?.set?.slots || {};
        for (const k of keys) {
          const id = hb[k] || N.skillForKey?.(p, k), S = id && N.SKILLS?.[id];
          if (!S || off[k] === false) continue;
          const lv = learnedLv(p, id);
          if (lv < 1) continue;
          const c = N.skillCost ? N.skillCost(p, id, lv) : (typeof S.sp === 'function' ? S.sp(lv) : S.sp);
          if (c > need) need = c;
        }
      } catch {}
      return need | 0;
    }
    function lines(p) {
      const D = settings.drink || {};
      if (D.mode === 'line') return { hp: ((D.hp | 0) / 100) * p.maxHp, sp: ((D.sp | 0) / 100) * p.maxSp, need: 0, manual: true };
      const hp = Math.max(0.35, Math.min(0.65, (bigHit() * 2 + rate() * 1.5) / p.maxHp)) * p.maxHp;
      const need = spNeed(p);
      return { hp, sp: need ? Math.min(p.maxSp * 0.6, need * 2) : 0, need, manual: false };
    }
    const smallestHeal = (p, color) => {
      try { const P = nc().POT, L = (P.SIZES?.[color] || []).filter(q => (p[q.key] | 0) > 0).map(q => P.heal(p, q)); return L.length ? Math.min(...L) : healOf(p, color); } catch { return healOf(p, color); }
    };
    const healOf = (p, color) => { try { const q = nc().POT.pick(p, color); return q ? nc().POT.heal(p, q) : 0; } catch { return 0; } };
    // the bottle for what is missing (and coming in): the game's own pick looks only at the HP missing now and took the
    // small one (60 HP) in a fight that took 40 HP a second, with 57 medium and 50 large in the bag. Now: the largest
    // size in stock that the gap fills to at least 75% (no large bottle on a scratch); under 25% HP the largest there is.
    function sizeFor(p, color) {
      const P = nc()?.POT, list = P?.SIZES?.[color];
      if (!Array.isArray(list)) return undefined;
      const max = color === 'red' ? p.maxHp : p.maxSp, cur = color === 'red' ? p.hp : p.sp;
      const gap = max - cur + (color === 'red' ? rate() * LEAD_S * 2 : 0);
      const have = list.filter(q => (p[q.key] | 0) > 0).map(q => ({ q, heal: (() => { try { return P.heal(p, q); } catch { return q.amt; } })() }))
        .sort((a, b) => a.heal - b.heal);
      if (!have.length) return undefined;
      if (color === 'red' && cur < max * 0.25) return have[have.length - 1].q.size;
      let pick = have[0];
      for (const h of have) if (h.heal * 0.75 <= gap) pick = h;
      return pick.q.size;
    }
    function drink(g, p, color) {
      let ok = false;
      const size = sizeFor(p, color);
      try { ok = !!nc().POT.drink(g, p, color, size); } catch {}
      if (ok) { drunk[color]++; stats.potsDrunk++; if (color === 'red') redAt.push(Date.now()); }
      return ok;
    }
    function check() {
      const N = nc(), g = gm(), p = g?.player;
      if (!N?.POT?.drink || !p || p.dead > 0 || p.sit) return;
      if (!fighting(g, p)) return;
      const L = lines(p);
      if (L.hp > 0 && N.POT.count(p, 'red') > 0 && !(p.cd?.pot > 0) && (p.hp < L.hp || p.hp - rate() * LEAD_S < L.hp)) {
        if (p.hp < p.maxHp * 0.25 || p.maxHp - p.hp >= smallestHeal(p, 'red') * 0.7) drink(g, p, 'red');
      }
      if (L.sp > 0 && p.sp < L.sp && N.POT.count(p, 'blue') > 0 && !(p.cd?.sppot > 0)) {
        if (p.maxSp - p.sp >= smallestHeal(p, 'blue') * 0.7) drink(g, p, 'blue');
      }
    }
    // ── the game's AUTO lines ──
    const readSaved = () => { try { return JSON.parse(heroGet(AUTO_KEY) || 'null'); } catch { return null; } };
    const pct = v => `${Math.round((v || 0) * 100)}%`;
    function holdAutoLines() {
      const S = nc()?.Auto?.set;
      if (!S || (!(S.hpPot > 0) && !(S.spPot > 0))) return;
      const saved = { hpPot: 0, spPot: 0, ...(readSaved() || {}) };
      if (S.hpPot > 0) saved.hpPot = S.hpPot;
      if (S.spPot > 0) saved.spPot = S.spPot;
      heroSet(AUTO_KEY, JSON.stringify(saved));
      log(held ? 'บอทคุมการดื่มยาอยู่ ค่าที่เพิ่งตั้งใน AUTO เกมจะใช้หลังหยุดบอท'
        : `ปิดการดื่มยาของ AUTO เกมไว้ระหว่างบอททำงาน (เดิม HP ${pct(saved.hpPot)} SP ${pct(saved.spPot)}) จะคืนให้ตอนหยุด`);
      S.hpPot = 0; S.spPot = 0; held = true;
    }
    function restoreAutoLines() {
      held = false;
      const saved = readSaved(), A = nc()?.Auto, S = A?.set;
      if (!saved || !S) return;
      if (!(S.hpPot > 0) && saved.hpPot > 0) S.hpPot = saved.hpPot;
      if (!(S.spPot > 0) && saved.spPot > 0) S.spPot = saved.spPot;
      try { A.saveSet?.(); } catch {}
      heroDel(AUTO_KEY); lsDel(AUTO_KEY);
      log(`คืนการดื่มยาของ AUTO เกม (HP ${pct(S.hpPot)} SP ${pct(S.spPot)})`);
    }
    function reset() { hurt = []; hpWas = null; lastHurtAt = 0; drunk = { red: 0, blue: 0 }; }
    function view(p) {
      const L = lines(p);
      return { hp: Math.round((L.hp / p.maxHp) * 100), sp: Math.round(L.sp), need: L.need, manual: L.manual,
        rate: Math.round(rate()), big: Math.round(bigHit()), redHeal: healOf(p, 'red'), blueHeal: healOf(p, 'blue'), drunk: { ...drunk }, held };
    }
    // reds drunk in the last ms (a spot that eats a bottle every few seconds is too hot to stay at)
    function redsIn(ms) { const t = Date.now() - ms; redAt = redAt.filter(x => x >= t - 60000); return redAt.filter(x => x >= t).length; }
    return { sample, check, holdAutoLines, restoreAutoLines, reset, view, redsIn };
  })();
  function checkPotions() { PotionBrain.check(); }

  // ─── Auto-sell: store materials then return ───
  // any material in the bag the storage would take (the game's "put all" leaves out what it keeps itself)
  function hasMaterials() {
    const p = gm()?.player;
    return !!p && Object.values(p.mats || {}).some(n => (n | 0) > 0);
  }
  function tryStoreMaterials() {
    const N = nc();
    if (!N?.MatStore?.send || !nearShop()) return false;
    try { return N.MatStore.send('putall') !== false; } catch { return false; }
  }


  // ─── Gear into the storage (Uncle Coco) ───
  // Pieces worth keeping leave the bag on every trip: graded at/above settings.junk.keepGear (epic: epic + legend), and
  // any lower piece the junk sale keeps for a reason of its own (refined, 2+ option rows). Never a worn, bound-letter or
  // fashion piece. Sent the way the bag's ฝากคลัง button sends it (NC.invActs 'gb:put:<uid>': the game checks the reach,
  // the worn piece and the storage's room itself), one piece at a time with a player's pause.
  const KEEP_RANK = { common: 0, rare: 1, epic: 2, legend: 3 };
  const GearStore = (() => {
    function wanted(p) {
      const N = nc(), G = N?.GEAR, line = KEEP_RANK[settings.junk?.keepGear];
      if (!G?.bag || line === undefined) return [];
      let worn = new Set(); try { worn = G.wornUids(p); } catch { return []; }
      return G.bag(p).filter(c => {
        const it = c && N.ITEMS?.[c.id];
        if (!it || !JUNK_SLOTS.includes(it.slot) || worn.has(c.u) || c.lk) return false;
        const r = KEEP_RANK[it.rarity];
        if (r === undefined) return false; // fashion and the like
        return r >= line || c.ref > 0 || ((c.rows && c.rows.length) || 0) >= 2;
      });
    }
    function send(g, u) {
      const acts = nc()?.invActs;
      if (!Array.isArray(acts)) return false;
      for (const f of acts) { try { if (f(g, `gb:put:${u}`)) return true; } catch {} }
      return false;
    }
    async function putAll() {
      const g = gm(), p = g?.player, G = nc()?.GEAR;
      if (!p || !G || !nearShop()) return 0;
      const list = wanted(p);
      if (!list.length) return 0;
      const cap = G.storeCap ? G.storeCap(p) : G.STORE_MAX;
      let room = Math.max(0, cap - G.store(p).length), n = 0;
      if (!room) { log(`คลังอุปกรณ์เต็ม (${cap} ชิ้น) ฝากอุปกรณ์ไม่ได้`); return 0; }
      for (const c of list.slice(0, room)) {
        if (!running) break;
        if (send(g, c.u)) n++;
        await sleep(humanDelay(350, 900));
      }
      // the server moves the pieces with its next snapshot
      for (let i = 0; i < 20 && wanted(p).length > list.length - n; i++) await sleep(250);
      if (n) log(`ฝากอุปกรณ์เข้าคลัง ${n} ชิ้น (เกรด${settings.junk.keepGear === 'legend' ? 'ตำนาน' : 'มหากาพย์'}ขึ้นไป / ตีบวก / มีออปชั่น)`);
      if (list.length > room) log(`คลังอุปกรณ์ใกล้เต็ม ฝากได้ ${room} จาก ${list.length} ชิ้น`);
      return n;
    }
    return { putAll, count: () => { const p = gm()?.player; return p ? wanted(p).length : 0; } };
  })();

  // ─── Reward claiming ───
  // The game's own claim (quests.js claimDaily / the quest book): NC.Quests.online('daily', game, dayKey, index).
  // Its day keys are the Bangkok date (YYYYMMDD); every day it still holds is looked at, as its book does.
  // A daily sent once isn't sent again this session (the server's answer may come back after the next check).
  const dailySent = new Set();
  async function claimDailyRewards() {
    const N = nc(), g = gm();
    if (!N?.Quests?.online || !g) return false;
    const st = N.Quests.state;
    if (!st?.daily) return false;
    let claimed = 0;
    for (const dk of Object.keys(st.daily)) {
      const quests = st.daily[dk];
      if (!Array.isArray(quests)) continue;
      for (let i = 0; i < quests.length; i++) {
        const d = quests[i];
        if (!d || !d.sid || d.done || dailySent.has(d.sid) || !((d.n || 0) >= d.need)) continue;
        await sleep(humanDelay(REACT_MIN, REACT_MAX));
        if (!running) return claimed > 0;
        let ok = false;
        try { ok = N.Quests.online('daily', g, dk, i) !== false; } catch {}
        if (!ok) continue;
        dailySent.add(d.sid); claimed++; stats.dailyClaimed++;
        log(`รับรางวัลรายวัน: ${d.label || d.sid}`);
      }
    }
    if (claimed > 0) { await sleep(humanDelay(REACT_MIN, REACT_MAX)); await clickQtOk(); }
    return claimed > 0;
  }

  // The week's chest (quests.js weekChest): this week (the game's week number), 5 days of dailies done, not opened yet.
  // Checked again on every daily check — not given up for the session when the week isn't full yet.
  const weekNo = () => Math.floor((Date.now() / 86400000 + 3) / 7);
  async function claimWeeklyReward() {
    const N = nc(), g = gm(), w = N?.Quests?.state?.week, wk = weekNo();
    if (!N?.Quests?.online || !g || !w || weekClaimed === wk) return false;
    const days = Array.isArray(w[wk]) ? w[wk].length : 0;
    if (days < 5 || w['got' + wk]) return false;
    let ok = false;
    try { ok = N.Quests.online('week', g) !== false; } catch {}
    if (!ok) return false;
    weekClaimed = wk;
    log('รับหีบรายสัปดาห์');
    await sleep(humanDelay(REACT_MIN, REACT_MAX)); await clickQtOk();
    return true;
  }

  // ─── Dialog/button helpers ───
  async function closeQuestPanel() {
    for (const btn of document.querySelectorAll('button')) {
      if (btn.offsetParent !== null && btn.textContent?.trim() === 'ปิด') {
        const panel = btn.closest('[class*="qt"], [class*="panel"], [class*="book"]');
        if (panel) { await simClick(btn); return true; }
      }
    }
    return false;
  }

  // Lessons (NC.Lessons, the "สมุดนักเดินทาง" tutor): a lesson that is on holds the next story quest — its giver only
  // says "lesson N first" and the quest's take button stays disabled. Steps the bot can do itself:
  //   go: walk out to that map · warphome: from outside camp, the guiding wisp home (NC.Econ.warp, in-game coins)
  let lessonAt = 0, lessonAutoAt = 0, lessonAutoId = '';
  async function lessonTick(g, N) {
    const L = N?.Lessons;
    if (!L?.active?.() || N.Quests?.state?.on || Date.now() - lessonAt < 4000) return false;
    let st = null, cur = null;
    try { cur = L.cur(); st = L.step(); } catch {}
    if (!cur) return false;
    lessonAt = Date.now();
    if (st?.ev === 'warphome') {
      if (g.mapId === 'camp') { setStatus(`บทเรียน ${cur.title}: ออกนอกค่ายก่อนวาร์ปกลับ`); goToMap('meadow'); return true; }
      if (N.Travel?.on) N.Travel.stop();
      log(`บทเรียน "${cur.title}": วาร์ปกลับค่ายด้วยลูกไฟนำทาง (เหรียญในเกม)`);
      try { N.Econ?.warp?.(g, 'camp', { auto: true }); } catch {}
      return true;
    }
    // a gathering step ("เก็บของอาชีพเสริม N ครั้ง"): the game's AUTO doesn't gather for it — chop wood on its map
    if (st?.ev === 'life') {
      try { N.QuestAuto?.on && N.QuestAuto.stop(); } catch {}
      if (st.go && g.mapId !== st.go) { setStatus(`บทเรียน ${cur.title}: ไป ${st.go} เพื่อตัดไม้`); goToMap(st.go); return true; }
      gatherActive = true;
      setStatus(`บทเรียน ${cur.title}: ${st.t}`);
      lessonAt = 0; // (the chopping is the work: no wait between turns)
      await lifeNodeTick('wood');
      return true;
    }
    // the game's lesson AUTO (pressed from the giver's window) is doing a step: leave it alone for a while
    if (st && lessonAutoId === cur.id && Date.now() - lessonAutoAt < 90000) { setStatus(`บทเรียน ${cur.title}: ${st.t}`); return false; }
    // talk to the giver (the game's talk works from across the map; else walk up) and press the window's own button:
    // ส่งเควส (done) / รับ (offered) / AUTO พาไปทำ (the steps) — the window may be filled but not shown (qa hold)
    let opened = false;
    try { opened = !!L.talk(g, cur.giver); } catch {}
    if (!opened) {
      const npc = N.StoryNPC?.byId?.(cur.giver), p = g.player;
      if (npc && Number.isFinite(npc.x) && !N.Travel?.on) N.Travel?.go?.(g, { map: g.mapId, x: npc.x, y: npc.y + 40, r: 60, clickMove: true });
      setStatus(`บทเรียน ${cur.title}: เดินไปหาผู้สอน`); return true;
    }
    await sleep(humanDelay(300, 600));
    const d = document.getElementById('qdlg');
    const btn = d?.querySelector(['in', 'sin', 'take', 'staken', 'auto'].map(k => `[data-qd="${k}"]:not([disabled])`).join(', '));
    if (!btn) { setStatus(`บทเรียน ${cur.title}: ${st?.t || 'รอผู้สอน'}`); return false; }
    log(`บทเรียน "${cur.title}": กด ${btn.textContent.trim()}`);
    if (btn.dataset.qd === 'auto') { lessonAutoAt = Date.now(); lessonAutoId = cur.id; }
    btn.click();
    return true;
  }

  async function advanceJourney() { try { nc()?.Journey?.storyAuto(gm()); } catch {} }

  // ─── Auto-craft: detect quest-highlighted buttons & journey craft steps ───
  const CRAFT_KEYWORDS = ['ต้มยา', 'ต้ม', 'ทำอาหาร', 'ตีอาวุธ', 'ตีบวก', 'หลอม', 'สกัด', 'ขัดเกรด'];

  function isSafeCraftBtn(el) {
    if (el.classList?.contains('tu-buy')) return false;
    if (el.classList?.contains('cs-signup')) return false;
    if (el.closest?.('#aq-panel')) return false;
    return el.offsetParent !== null;
  }

  function getJourneyCraftStep() {
    const row = document.querySelector('.ls-row.cur.on, .ls-row.cur');
    if (!row) return null;
    const small = row.querySelector('small[data-qa-base]');
    const text = small?.getAttribute('data-qa-base') || small?.textContent?.trim() || '';
    if (!text) return null;
    for (const kw of CRAFT_KEYWORDS) { if (text.includes(kw)) return text.slice(0, 60); }
    return null;
  }

  async function checkCraftQuest() {
    const N = nc();
    if (!N) return false;
    const craftOpen = N.SQ?.isOpen?.('craft');

    // 1) Craft panel open → find gold/armed buttons or quest-triggered craft spans
    if (craftOpen) {
      const craftEl = N.SQ?.el?.('craft');
      if (!craftEl) return false;

      // 1a) Gold-highlighted / yellow-glow / armed buttons (quest indicators)
      const goldBtns = craftEl.querySelectorAll(
        '.kw-btn.gold:not(:disabled), .iv-btn.gold:not(:disabled), [data-armed]:not(:disabled)'
      );
      for (const btn of goldBtns) {
        if (!isSafeCraftBtn(btn)) continue;
        log(`auto-craft: ${btn.textContent?.trim()}`);
        await simClick(btn);
        await sleep(humanDelay(REACT_MIN, REACT_MAX));
        await clickQtOk();
        return true;
      }

      // 1a2) Detect yellow-glow box-shadow on craft items (quest-highlighted rows)
      for (const it of craftEl.querySelectorAll('.it, .sg')) {
        if (it.offsetParent === null) continue;
        const bs = getComputedStyle(it).boxShadow || '';
        if (!/rgba?\(2[0-5]\d,\s*2[0-2]\d,\s*[1-9]\d/.test(bs)) continue;
        const sp = it.querySelector('[data-brewn], [data-smgo], [data-cook]');
        if (!sp || sp.style.cursor === 'not-allowed') continue;
        if (!isSafeCraftBtn(sp)) continue;
        log(`glow-craft: ${sp.textContent?.trim()}`);
        await simClick(sp);
        await sleep(humanDelay(REACT_MIN, REACT_MAX));
        await clickQtOk();
        return true;
      }

      // 1b) Journey step requires crafting → click first available craft span
      const jStep = getJourneyCraftStep();
      if (jStep) {
        const spans = craftEl.querySelectorAll('[data-brewn], [data-smgo], [data-cook]');
        for (const sp of spans) {
          if (sp.offsetParent === null) continue;
          if (sp.style.cursor === 'not-allowed') continue;
          log(`journey-craft: ${sp.textContent?.trim()} (${jStep})`);
          await simClick(sp);
          await sleep(humanDelay(REACT_MIN, REACT_MAX));
          await clickQtOk();
          return true;
        }
      }
    }

    // 2) Skill window armed button (e.g. forge/refine quest step)
    const skillWin = document.getElementById('skillwin');
    if (skillWin && !skillWin.hidden) {
      const armed = skillWin.querySelectorAll('[data-armed]:not(:disabled)');
      for (const btn of armed) {
        if (btn.offsetParent === null) continue;
        log(`auto-action: ${btn.textContent?.trim()}`);
        await simClick(btn);
        await sleep(humanDelay(REACT_MIN, REACT_MAX));
        return true;
      }
    }

    // 3) Craft panel not open but journey says craft → open it
    if (!craftOpen) {
      const jStep = getJourneyCraftStep();
      if (jStep && N.CraftGo?.ok?.(gm())) {
        const key = jStep.includes('ต้ม') ? 'brew' : jStep.includes('ทำอาหาร') ? 'cook' : jStep.includes('ตี') ? 'make' : jStep.includes('หลอม') ? 'smelt' : jStep.includes('สกัด') ? 'refine' : jStep.includes('ขัดเกรด') ? 'grade' : null;
        if (key) {
          log(`opening craft: ${key} (${jStep})`);
          N.SQ.craftGo(key);
          return true;
        }
      }
    }

    return false;
  }

  // ─── Auto-gather: wood / mine / farm (walks + presses like a player; no premium gate touched) ───
  const GATHER_ENEMY_R = 320;          // skip nodes with a live monster this close
  const GATHER_ENEMY_LV_GAP = 8;       // ...unless it is this many levels (or more) below us
  const GATHER_BLOCK_MS = 10 * 60000;  // node refused (level too low / blocked) → skip for 10 min
  const GATHER_UNREACH_MS = 2 * 60000; // couldn't walk there → skip for 2 min
  const GATHER_WALK_TIMEOUT = 20000;
  const GATHER_ACT_TIMEOUT = 45000;
  const GATHER_HP_ABORT = 0.3;
  const CLEAR_R = 400;                 // game's AUTO "near" radius has a 400 minimum
  const CLEAR_TIMEOUT = 60000;
  const FARM_PLOT_IDLE_MS = 5 * 60000;
  const FARM_VERBS = ['เก็บเกี่ยว', 'รดน้ำ', 'ปลูกผัก', 'พรวนดิน'];
  const QUEST_LIFE_SKILLS = ['wood', 'mine', 'farm']; // fishing: not yet
  const TALK_WAIT_MS = 5000;     // the game's own talk-window count is 3 s
  const QUEST_STUCK_MS = 12000;  // hero idle this long while quest AUTO should be driving → press AUTO again
  const MOONWOOD = 'lf_moonwood';
  const MOONWOOD_MAP = 'meadow'; // any field works at night; the meadow is next to camp and safe
  const gatherBlock = new Map(); // node key → blocked-until (ms)

  function gatherMode() { return document.getElementById('aq-mode')?.value || 'quest'; }

  function angDist(a, b) {
    const d = (((a - b) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    return Math.min(d, 2 * Math.PI - d);
  }

  // only monsters close to our level count: a pack of Lv 14 frogs killed an idle Lv 21 hero, Lv 5–12 quarry mobs don't
  function enemyNear(g, x, y, r) {
    const minLv = (g.player?.lv || 1) - GATHER_ENEMY_LV_GAP;
    for (const e of g.enemies || []) {
      if (e && e.hp > 0 && !e.dead && (e.lv || 0) >= minLv && Math.hypot(e.x - x, e.y - y) < r) return true;
    }
    return false;
  }

  // any live monster (any level) near a spot — these get cleared before we stand still to gather
  function mobsNear(g, x, y, r) {
    let n = 0;
    for (const e of g.enemies || []) {
      if (e && e.hp > 0 && !e.dead && Math.hypot(e.x - x, e.y - y) < r) n++;
    }
    return n;
  }
  // only the awake ones (chasing / attacking): an idle monster by the tree never comes at us — killing every idle
  // pumpkin round a node at night (10 at a time) took longer than the chopping
  function awakeNear(g, x, y, r) {
    let n = 0;
    for (const e of g.enemies || []) {
      if (e && e.hp > 0 && !e.dead && !CALM_STATES.has(e.state) && Math.hypot(e.x - x, e.y - y) < r) n++;
    }
    return n;
  }

  // Clear monsters around (x, y) with the game's own combat AUTO limited to a small radius, then switch it off.
  async function clearArea(x, y) {
    const g = gm(), N = nc(), A = N?.Auto;
    fightNow = false;
    if (!g || !A?.toggle || (!awakeNear(g, x, y, CLEAR_R) && !threatNear())) return true;
    clearing = true;
    try { return await clearAreaRun(g, N, A, x, y); } finally { clearing = false; fightNow = false; }
  }

  async function clearAreaRun(g, N, A, x, y) {
    log(`เคลียร์มอน ${Math.max(1, awakeNear(g, x, y, CLEAR_R))} ตัว`);
    try { A.setRange(g, 'near', CLEAR_R); } catch {}
    if (!A.on) { try { A.toggle(g); } catch {} }
    try { A.setHome(x, y); } catch {}
    const t0 = Date.now();
    while (running && g.player.dead <= 0 && Date.now() - t0 < CLEAR_TIMEOUT) {
      const left = awakeNear(g, x, y, CLEAR_R);
      if (!left && !threatNear()) break;
      setStatus(`เคลียร์มอน (เหลือ ${left})...`);
      if (Date.now() - lastPotCheck > POT_CHECK_INTERVAL) { lastPotCheck = Date.now(); checkPotions(); }
      if (Escape.active()) { await sleep(200); continue; }
      if (!A.on) { try { A.toggle(g); A.setHome(x, y); } catch {} }
      await sleep(200);
    }
    try { A.stop(g); } catch {}
    try { if (N.Travel?.on) N.Travel.stop(); } catch {}
    const cleared = !awakeNear(g, x, y, CLEAR_R);
    if (!cleared) log('เคลียร์มอนไม่หมด ข้ามจุดนี้');
    await sleep(humanDelay(GATHER_REACT_MIN, GATHER_REACT_MAX));
    return cleared;
  }

  async function walkTo(x, y) {
    const g = gm(), N = nc();
    if (!N?.Travel?.go || !g) return false;
    N.Travel.go(g, { map: g.mapId, x, y, r: 20, clickMove: true });
    const t0 = Date.now();
    while (running && N.Travel.on && Date.now() - t0 < GATHER_WALK_TIMEOUT) {
      if (fightNow) { try { N.Travel.stop(); } catch {} return false; }
      await sleep(100);
    }
    return running;
  }

  // The game's perfect-strike test (js life module, judge()): ring → |angle − notch| < half;
  // glint → b = (1 − cos(t/per·2π))/2 > thr and t > per·0.2. A perfect strike does double damage.
  // aim (0.25–0.8) pulls the press inside the window, so it isn't always the same frame.
  function onBeat(mg, aim) {
    if (!mg) return true;
    if (mg.kind === 'ring') return angDist(mg.ang, mg.notch) < mg.half * aim;
    if (mg.kind === 'glint') {
      const b = (1 - Math.cos((mg.t / mg.per) * 2 * Math.PI)) / 2;
      return mg.t > mg.per * 0.2 && b > mg.thr + (1 - mg.thr) * (1 - aim) * 0.6;
    }
    return true;
  }

  async function strikeLoop(n) {
    const g = gm(), p = g.player, N = nc();
    const t0 = Date.now();
    let hits = 0, hp = p.hp, waitFrom = Date.now();
    // one decision per press: aim somewhere inside the window, or (rarely) press off-beat like a person
    let aim = rand(0.25, 0.8), sloppyAt = Math.random() < 0.08 ? Date.now() + randInt(120, 600) : 0;
    while (running && p.lifeAct && p.dead <= 0 && Date.now() - t0 < GATHER_ACT_TIMEOUT) {
      if (p.hp / p.maxHp < GATHER_HP_ABORT) { try { N.Life.stopWork(g, p, ''); } catch {} log('HP ต่ำ หยุดเก็บ'); return { hits, hurt: true }; }
      // hit by a monster mid-gather → drop the tool and fight (the next tick clears the spot first)
      if (fightNow || (p.hp < hp - 1 && mobsNear(g, p.x, p.y, 300))) { try { N.Life.stopWork(g, p, ''); } catch {} log('มอนเข้ามา หยุดไปเคลียร์ก่อน'); fightNow = true; return { hits, hurt: true }; }
      hp = Math.max(hp, p.hp);
      const a = p.lifeAct, mg = a.mg;
      if (a.cd > 0) { await sleep(30); continue; }
      const inWindow = onBeat(mg, aim);
      const stuck = Date.now() - waitFrom > 3000; // window never came: press anyway
      if (inWindow || stuck || (sloppyAt && Date.now() >= sloppyAt)) {
        try { N.Life.strike(g, p); hits++; } catch { return { hits, hurt: false }; }
        aim = rand(0.25, 0.8);
        sloppyAt = Math.random() < 0.08 ? Date.now() + randInt(120, 600) : 0;
        await sleep(humanDelay(60, 160)); // the game's own STRIKE_CD (0.46 s) paces the presses
        waitFrom = Date.now();
        if (Date.now() - lastPotCheck > POT_CHECK_INTERVAL) { lastPotCheck = Date.now(); checkPotions(); }
      } else {
        await sleep(randInt(18, 35));
      }
    }
    return { hits, hurt: false };
  }

  // want: optional Set of material ids (a quest's objective) — only nodes that drop one of them count,
  // and when this map has none of them we travel to one that does
  async function lifeNodeTick(mode, want) {
    const g = gm(), p = g.player, N = nc();
    if ((fightNow || threatNear()) && !leavingByPortal(g)) { await clearArea(p.x, p.y); return; }
    const myLv = N.Life?.lvOf?.(p, mode) || 1;
    const all = (mode === 'wood' ? g.world?.lfTrees : g.world?.lfVeins) || [];
    const nodes = want ? all.filter(n => want.has(nodeMat(n))) : all;
    const label = mode === 'wood' ? 'ต้นไม้' : 'สายแร่';
    if (!nodes.length) {
      if (want?.has(MOONWOOD)) {
        // moonwood grows on some trees in every field, at night only (Life.isNight: before 05:00 / from 19:30)
        if (!N.Life?.isNight?.(g)) {
          const h = N.Life?.hour?.(g) ?? 0;
          if (g.mapId !== 'camp') { goHome(); return; } // wait somewhere no monster can reach
          setStatus(`รอกลางคืนที่ค่ายเพื่อตัดไม้จันทร์ (ตอนนี้ ${Math.floor(h)}:${String(Math.floor((h % 1) * 60)).padStart(2, '0')})`);
          return;
        }
        if (g.mapId !== MOONWOOD_MAP) { log('กลางคืนแล้ว ไปตัดไม้จันทร์'); goToMap(MOONWOOD_MAP); return; }
        setStatus('รอต้นไม้จันทร์เกิดใหม่...'); return;
      }
      if (want) {
        const dest = mapsForMats(mode, want, myLv).find(id => id !== g.mapId);
        if (dest) { setStatus(`ไป ${N.MAPS[dest]?.name || dest} เพื่อเก็บของเควส`); log(`เควสต้องการ ${[...want].join(',')} → ไป ${dest}`); goToMap(dest); return; }
        setStatus('ไม่รู้ว่าของเควสนี้อยู่แมพไหน'); return;
      }
      setStatus(mode === 'wood' ? 'แมพนี้ไม่มีต้นไม้' : 'แมพนี้ไม่มีสายแร่ (เข้าเหมืองก่อน)'); return;
    }
    const now = Date.now();
    const usable = nodes.filter(n => (!n.ok || n.ok()) && !(n.lv > myLv) && !(gatherBlock.get(n.key) > now) && !enemyNear(g, n.x, n.y, GATHER_ENEMY_R));
    const free = settings.crowd.avoid ? usable.filter(n => !heroesNear(g, n.x, n.y, GATHER_CROWD_R)) : usable;
    const cands = free.sort((a, b) => Math.hypot(p.x - a.x, p.y - a.y) - Math.hypot(p.x - b.x, p.y - b.y));
    if (!cands.length && usable.length) {
      if (!gatherCrowdSince) gatherCrowdSince = now;
      if (now - gatherCrowdSince > GATHER_CROWD_MS && await moveChannel(`มีคนอื่นเก็บ${label}อยู่ทุกจุด`)) return;
      setStatus(`มีคนอื่นเก็บ${label}อยู่ รอว่าง...`); return;
    }
    gatherCrowdSince = 0;
    if (!cands.length) {
      // waiting for a respawn: don't stand there and get mobbed
      if (mobsNear(g, p.x, p.y, 300)) { await clearArea(p.x, p.y); return; }
      setStatus(`รอ${label}เกิดใหม่...`); return;
    }
    const n = cands[0];
    const reach = n.reach || 130;
    if (Math.hypot(p.x - n.x, p.y - n.y) > reach * 0.8) {
      setStatus(`เดินไป${label}...`);
      const side = p.x < n.x ? -1 : 1;
      await walkTo(n.x + side * 60, n.y + 10);
      if (!running) return;
      if (Math.hypot(p.x - n.x, p.y - n.y) > reach) { gatherBlock.set(n.key, Date.now() + GATHER_UNREACH_MS); return; }
    }
    if (!(await clearArea(n.x, n.y))) { gatherBlock.set(n.key, Date.now() + GATHER_UNREACH_MS); return; }
    if (!running || p.dead > 0) return;
    // the fight may have pulled us away from the spot
    if (Math.hypot(p.x - n.x, p.y - n.y) > reach * 0.8) {
      const side = p.x < n.x ? -1 : 1;
      await walkTo(n.x + side * 60, n.y + 10);
      if (!running || Math.hypot(p.x - n.x, p.y - n.y) > reach) return;
    }
    if (n.ok && !n.ok()) return; // someone else took it while we fought
    if (fightNow) return;
    await sleep(humanDelay(GATHER_REACT_MIN, GATHER_REACT_MAX));
    try { N.Life.work(g, p, n); } catch {}
    for (let i = 0; i < 12 && !p.lifeAct; i++) await sleep(50);
    if (!p.lifeAct) {
      if (mobsNear(g, p.x, p.y, 300)) return; // refused because we're under attack, not because of level
      gatherBlock.set(n.key, Date.now() + GATHER_BLOCK_MS); log(`ข้าม${label} (เลเวลไม่ถึง/ใช้ไม่ได้)`); return;
    }
    setStatus(`${n.verb || 'เก็บ'}...`);
    const { hits } = await strikeLoop(n);
    if (hits > 0 && (!n.ok || !n.ok())) { stats.gathered++; log(`${n.verb || 'เก็บ'}เสร็จ (${hits} ครั้ง)`); }
  }

  // wantCrop: optional crop key (e.g. 'carrot') a quest asks for; planted first when its seed is available
  async function farmTick(wantCrop) {
    const g = gm(), p = g.player, N = nc();
    if (g.mapId !== 'homefarm') {
      setStatus('กำลังไปแปลงผัก...');
      if (!N.Travel?.on) N.Travel?.go?.(g, { map: 'homefarm', x: 0, y: 0, r: 99999 });
      return;
    }
    const now = Date.now();
    const plots = (g.world?.lfPlots || []).filter(n => n.ok() && FARM_VERBS.includes(n.verb) && !(gatherBlock.get('plot' + n.plot.i) > now));
    if (!plots.length) { setStatus('รอผักโต...'); return; }
    plots.sort((a, b) => FARM_VERBS.indexOf(a.verb) - FARM_VERBS.indexOf(b.verb));
    const n = plots[0], verb = n.verb, key = 'plot' + n.plot.i;
    const before = JSON.stringify(p.life?.garden?.plots?.[n.plot.i]);
    if (Math.hypot(p.x - n.x, p.y - n.y) > (n.reach || 130) * 0.8) {
      setStatus(`เดินไปแปลง ${n.plot.i + 1}...`);
      await walkTo(n.x, n.y + 40);
      if (!running) return;
    }
    await sleep(humanDelay(REACT_MIN, REACT_MAX));
    try { N.Life.work(g, p, n); } catch {}
    await sleep(humanDelay(600, 1000));
    if (verb === 'ปลูกผัก') {
      const seeds = [...document.querySelectorAll('button[data-seed]')].filter(b => b.offsetParent !== null && !b.disabled);
      const pick = seeds.find(b => b.dataset.seed === wantCrop) || seeds[seeds.length - 1]; // quest crop, else highest-level seed
      if (pick) { await simClick(pick); await sleep(humanDelay(400, 800)); }
    }
    try { N.Life.closePop(); } catch {}
    const after = JSON.stringify(p.life?.garden?.plots?.[n.plot.i]);
    if (after === before) { gatherBlock.set(key, Date.now() + FARM_PLOT_IDLE_MS); log(`แปลง ${n.plot.i + 1}: ${verb} ไม่สำเร็จ ข้ามไปก่อน`); return; }
    stats.gathered++;
    log(`แปลง ${n.plot.i + 1}: ${verb}`);
  }

  async function gatherTick(mode, task) {
    gatherActive = true;
    if (nc()?.Travel?.on) { setStatus('กำลังเดินทาง...'); return; } // let a cross-map trip finish first
    if (mode === 'farm') return farmTick(task?.crop);
    return lifeNodeTick(mode, task?.mats);
  }

  // ─── Hunt mode: a map whose monsters suit the hero's level, a spot where they gather, the game's AUTO fights ───
  // Map levels are the game's own (MAPS[id].lv: { monster: [min, max] }, weighted by MAPS[id].spawns).
  const HUNT_R_MIN = 200, HUNT_R_MAX = 2000, HUNT_R_STEP = 100; // the game's AUTO radius limits
  const huntR = () => Math.max(HUNT_R_MIN, Math.min(HUNT_R_MAX, settings.hunt.r || 600));
  const spotR = () => Math.max(300, Math.min(900, huntR())); // monsters counted around a spot
  const HUNT_EMPTY_MS = 20000;        // no monster near the spot this long → pick another
  const HUNT_TRAVEL_MS = 90000;       // still not on the map after this → skip that map for a while
  const HUNT_SKIP_MS = 15 * 60000;
  const CROWD_WAIT_MS = 8000;         // another hero near the spot this long → move
  const CHANNEL_RETRY_MS = 90000;
  const GATHER_CROWD_R = 220;         // a node with another hero this close is theirs
  const GATHER_CROWD_MS = 60000;      // every node taken this long → another channel
  let huntRangeKey = '';
  const HUNT_ROAM_MS = 90000;        // no suitable monster seen while roaming the map this long → another map
  let huntRoamSince = 0;
  // stay mode: the first spot on a map is the anchor; later spots stay within STAY_R of it, an emptied spot is waited at
  // (the respawns come back to the same place) and "nothing in sight" stands at the anchor instead of roaming the map
  const STAY_R = 1000, STAY_EMPTY_MS = 90000;
  let huntAnchor = null;
  const staying = () => settings.hunt.stay !== false && !settings.hunt.whole;
  const anchorHere = (g) => huntAnchor && huntAnchor.map === g.mapId ? { x: huntAnchor.x, y: huntAnchor.y, r: STAY_R } : null;
  let huntHome = null, huntTravel = null, crowdSince = 0, lastChannelTry = 0, gatherCrowdSince = 0, potHotAt = 0;
  const POT_HOT_N = 6, POT_HOT_MS = 60000; // more reds than this in a minute: the spot is too hot
  const huntSkip = new Map();         // mapId → until (unreachable / crowded)

  // ─── Wiki data (the game's own wiki, same site: /wiki/data/wiki_en.js — window.WIKI as JSON) ───
  // Per map the real species with their levels (maps[].mons + mlv), per monster element / race / armour / HP / EXP,
  // region pins and pictures. Read as JSON (no eval); if it can't be had, the game's own MAPS data is used.
  let WIKI = null, wikiLoading = null, wikiError = '';
  const WM = new Map(), WMON = new Map(), WFACE = new Map(), WMAT = new Map(), wikiMapCache = new Map();
  function loadWiki() {
    if (WIKI) return Promise.resolve(WIKI);
    if (wikiLoading) return wikiLoading;
    const get = url => fetch(url, { cache: 'force-cache' }).then(r => (r.ok ? r.text() : Promise.reject(new Error(`${url} HTTP ${r.status}`))));
    // wiki_en.js is the English text; the wiki's Thai is i18n_th.js, a dictionary { english: thai } (the game's own Thai)
    wikiLoading = Promise.all([get('/wiki/data/wiki_en.js'), get('/wiki/data/i18n_th.js').catch(() => '')])
      .then(([t, th]) => {
        const W = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
        let dict = {};
        try { const o = JSON.parse(th.slice(th.indexOf('(') + 1, th.lastIndexOf(')'))); dict = o.data || o; } catch {}
        const tr = x => (typeof x === 'string' && dict[x]) || x;
        for (const m of W.monsters || []) m.n = tr(m.n);
        for (const m of W.maps || []) { m.n = tr(m.n); m.zones = (m.zones || []).map(tr); }
        for (const m of W.materials || []) m.n = tr(m.n);
        for (const r of W.regions || []) r.n = tr(r.n);
        for (const k of Object.keys(W.races || {})) W.races[k] = tr(W.races[k]);
        for (const k of Object.keys(W.elements || {})) W.elements[k] = tr(W.elements[k]);
        for (const m of W.maps || []) WM.set(m.id, m);
        for (const m of W.monsters || []) WMON.set(m.id, m);
        (W.atlas?.mons || []).forEach((id, i) => WFACE.set(id, i));
        for (const m of W.materials || []) WMAT.set(m.id, m.n);
        WIKI = W; wikiError = ''; wikiMapCache.clear();
        return W;
      })
      .catch(e => { wikiError = e?.message || String(e); wikiLoading = null; return null; });
    return wikiLoading;
  }
  // a map as the wiki tells it: species (bosses apart), level spread, EXP for the HP you chew through, what they are
  function wikiMap(id) {
    if (!WIKI) return null;
    if (wikiMapCache.has(id)) return wikiMapCache.get(id);
    const m = WM.get(id);
    let out = null;
    const sp = (m?.mons || []).map(sid => WMON.get(sid)).filter(Boolean)
      .map(x => ({ ...x, range: m.mlv?.[x.id] || [x.lv, x.lv] }));
    if (sp.length) { // (a map whose listed monsters the wiki has no entry for: the game's own numbers instead)
      const field = sp.filter(x => !x.boss), use = field.length ? field : sp;
      const count = key => use.reduce((o, x) => (x[key] ? (o[x[key]] = (o[x[key]] || 0) + 1, o) : o), {});
      const hp = use.reduce((n, x) => n + (x.hp || 0), 0), exp = use.reduce((n, x) => n + (x.exp || 0), 0);
      const parent = m.parent && WM.get(m.parent);
      const pin = m.pin || parent?.pin || null;
      out = {
        name: m.n, kind: m.kind, zones: m.zones || [], parent: m.parent || '', pin, region: pin ? pin[0] : '',
        species: sp, bosses: sp.filter(x => x.boss),
        lo: Math.min(...use.map(x => x.range[0])), hi: Math.max(...use.map(x => x.range[1])),
        mid: use.reduce((n, x) => n + (x.range[0] + x.range[1]) / 2, 0) / use.length,
        expRate: hp ? (exp / hp) * 100 : 0, avgExp: exp / use.length, avgJexp: use.reduce((n, x) => n + (x.jexp || 0), 0) / use.length,
        elCount: count('el'), raceCount: count('race'), armCount: count('arm'),
        text: [m.n, ...(m.zones || []), ...sp.map(x => x.n), ...sp.flatMap(x => (x.mats || []).map(([mid]) => WMAT.get(mid) || ''))].join(' ').toLowerCase(),
      };
    }
    wikiMapCache.set(id, out);
    return out;
  }
  // weapon → damage type → the armour it beats (×1.25), as the wiki's stats page lists them
  const WT_DMG = { sword: 'slash', gsword: 'slash', axe: 'slash', gaxe: 'slash', huuma: 'slash', dsword: 'slash', scythe: 'slash', sickle: 'slash', wire: 'slash', whip: 'slash',
    spear: 'pierce', lance: 'pierce', dagger: 'pierce', katar: 'pierce', bow: 'pierce', xbow: 'pierce', pistol: 'pierce',
    hammer: 'blunt', mace: 'blunt', book: 'blunt', knuckle: 'blunt', qstaff: 'blunt', torch: 'blunt', instrument: 'blunt', shotgun: 'blunt', puppet: 'blunt',
    staff: 'magic', orb: 'magic', lantern: 'magic', bell: 'magic' };
  const DMG_BEATS = { slash: 'flesh', pierce: 'hide', blunt: 'heavy', magic: 'spirit' };
  const DMG_NAME = { slash: 'ฟัน', pierce: 'เจาะ', blunt: 'ทุบ', magic: 'เวท' };
  const ARM_NAME = { flesh: 'เนื้อ', hide: 'หนัง', spirit: 'ภูต', heavy: 'เกราะหนัก' };
  function myDamageType(p) {
    const N = nc();
    try { const it = N?.ITEMS?.[p?.equip?.weapon]; return WT_DMG[N?.wtypeOf ? N.wtypeOf(it) : it?.wtype] || null; } catch { return null; }
  }
  function armorAdvantage(info, dmg) {
    if (!info?.armCount || !dmg) return 0;
    const total = Object.values(info.armCount).reduce((a, b) => a + b, 0);
    return total ? (info.armCount[DMG_BEATS[dmg]] || 0) / total : 0;
  }

  function gameMapLevel(id) {
    const m = nc()?.MAPS?.[id];
    if (!m?.lv) return null;
    const ranges = Object.entries(m.lv), spawn = Object.fromEntries((m.spawns || []).map(([k, n]) => [k, n || 1]));
    if (!ranges.length) return null;
    let w = 0, sum = 0;
    for (const [k, [a, b]] of ranges) { const n = spawn[k] || 1; w += n; sum += n * (a + b) / 2; }
    return { id, name: m.name || id, lo: Math.min(...ranges.map(r => r[1][0])), hi: Math.max(...ranges.map(r => r[1][1])),
      mid: sum / w, n: (m.spawns || []).reduce((t, x) => t + (x[1] || 0), 0), dungeon: !!m.dungeon };
  }
  // the game's map (where it is, spawn count) with the wiki's species on top when it has them
  function mapLevelInfo(id) {
    const g = gameMapLevel(id), w = wikiMap(id);
    if (!w) return g;
    if (!g && !nc()?.MAPS?.[id]) return null; // the bot can only go where the game has a map
    return { ...(g || { id, n: w.species.length * 6, dungeon: false }), ...w, id, name: w.name || g?.name || id,
      n: g?.n || w.species.length * 6, dungeon: !!(g?.dungeon || w.kind === 'dungeon') };
  }
  // ─── Danger tuning: dying in hunt mode lowers the monster level it picks, for a while ───
  // Every hunt-mode death in the last DANGER_WIN_MS takes 1 off "monsters above me" (down to DANGER_FLOOR under my own
  // level at the most); they drop off one by one as they age out. DANGER_MAP_N deaths on one map within DANGER_MAP_MS
  // → that map is skipped for DANGER_SKIP_MS (not a map locked in the panel: there it only says so). Read from the death
  // log, so it carries over a reload.
  const DANGER_WIN_MS = 45 * 60000, DANGER_MAX_CUT = 4, DANGER_FLOOR = 3;
  const DANGER_MAP_N = 2, DANGER_MAP_MS = 30 * 60000, DANGER_SKIP_MS = 60 * 60000;
  // Heavy potion use counts too: each time a hunt spot ate POT_HOT_N reds in a minute (the guard in huntTick), one more
  // level off for DANGER_HOT_MS — at most one such step every DANGER_HOT_GAP_MS. Kept in localStorage (aq-hot).
  const DANGER_HOT_MS = 20 * 60000, DANGER_HOT_GAP_MS = 3 * 60000, HOT_KEY = 'aq-hot';
  const Danger = (() => {
    let shownCut = 0;
    const readHots = () => { try { return (JSON.parse(heroGet(HOT_KEY) || '[]') || []).filter(t => typeof t === 'number'); } catch { return []; } };
    let hots = readHots();
    const huntDeaths = (ms) => DeathLog.list().filter(d => d.mode === 'hunt' && Date.now() - d.t < ms);
    const liveHots = () => hots.filter(t => Date.now() - t < DANGER_HOT_MS);
    const deathCut = () => huntDeaths(DANGER_WIN_MS).length;
    function cut() { return Math.min(DANGER_MAX_CUT, deathCut() + liveHots().length); }
    // monsters above my level allowed now (may go under 0: below my level)
    function above() { return Math.max(-DANGER_FLOOR, (settings.hunt.above | 0) - cut()); }
    // when the next level comes back (the oldest death or potion step to age out)
    function nextEase() {
      const ends = [...huntDeaths(DANGER_WIN_MS).map(d => d.t + DANGER_WIN_MS), ...liveHots().map(t => t + DANGER_HOT_MS)];
      return ends.length ? Math.max(0, Math.min(...ends) - Date.now()) : 0;
    }
    function why() {
      const d = deathCut(), h = liveHots().length;
      return [d ? `ตาย ${d} ครั้ง` : '', h ? `ใช้ยาเยอะ ${h} ครั้ง` : ''].filter(Boolean).join(' + ');
    }
    function announce() {
      const c = cut();
      if (c !== shownCut) {
        shownCut = c;
        log(`ลดเลเวลมอนที่เลือกลง ${c} (${why()}) · มอนสูงกว่าเราได้ไม่เกิน ${above()} · ค่อยๆ คืนเอง`);
        huntTravel = null; // the target map is chosen again with the new band
      }
    }
    function onDeath(mapId, mapName) {
      if (gatherMode() !== 'hunt' && !underLvHunt && !brokeHunt) return;
      announce();
      const here = huntDeaths(DANGER_MAP_MS).filter(d => d.mapId === mapId).length;
      if (here >= DANGER_MAP_N) {
        if (settings.hunt.map === mapId) log(`ตายที่ ${mapName} ${here} ครั้งใน ${DANGER_MAP_MS / 60000} นาที (แมพที่ล็อกไว้ ไม่ข้าม ลองปลดล็อกหรือเลือกแมพที่ง่ายขึ้น)`);
        else { huntSkip.set(mapId, Date.now() + DANGER_SKIP_MS); huntHome = null; huntTravel = null; log(`ตายที่ ${mapName} ${here} ครั้งใน ${DANGER_MAP_MS / 60000} นาที · ข้ามแมพนี้ ${DANGER_SKIP_MS / 60000} นาที`); }
      }
    }
    // a spot that ate too many reds: one level off (no more often than DANGER_HOT_GAP_MS); true when it stepped
    function onHot() {
      const now = Date.now();
      if (hots.some(t => now - t < DANGER_HOT_GAP_MS) || cut() >= DANGER_MAX_CUT) return false;
      hots = [...liveHots(), now];
      heroSet(HOT_KEY, JSON.stringify(hots));
      announce();
      return true;
    }
    function tick() { const c = cut(); if (c < shownCut) { shownCut = c; huntTravel = null; log(c ? `คืนเลเวลมอน 1 ระดับ (ยังลดอยู่ ${c}: ${why()})` : 'กลับไปใช้ช่วงเลเวลมอนเดิมแล้ว'); } }
    function note() { const c = cut(); return c ? `ลดเลเวลมอนลง ${c} (${why()}) · คืน 1 ระดับในอีก ${Math.ceil(nextEase() / 60000)} นาที` : ''; }
    function clear() { hots = []; heroSet(HOT_KEY, '[]'); }
    function reload() { hots = readHots(); shownCut = 0; }
    return { cut, above, onDeath, onHot, tick, note, clear, reload };
  })();

  // maps whose typical monster sits within [lv − below, lv + above]; ranked by: level just under the hero's, more EXP
  // for the HP spent (wiki), monsters whose armour his weapon beats (×1.25), more spawns
  function huntCandidates(p) {
    const H = settings.hunt, lv = p.lv || 1, now = Date.now(), out = [], dmg = myDamageType(p);
    for (const [id, m] of Object.entries(nc()?.MAPS || {})) {
      if (m.pvp || m.mine || m.s2mine || m.arena || m.gwar || /^(tower_|root_|pvp_)/.test(id) || id === 'camp' || id === 'homefarm') continue;
      const L = mapLevelInfo(id);
      if (!L || (L.dungeon && !H.dungeon)) continue;
      if (L.mid < lv - H.below - Danger.cut() || L.mid > lv + Danger.above()) continue;
      out.push({ ...L, skip: huntSkip.get(id) > now, adv: armorAdvantage(L, dmg) });
    }
    const best = Math.max(0, ...out.map(c => c.expRate || 0));
    for (const c of out) c.score = Math.abs(c.mid - (lv - 1 - Danger.cut())) * 0.6 - (best ? ((c.expRate || 0) / best) * 4 : 0) - c.adv * 2 - c.n / 60;
    return out.sort((a, b) => a.skip - b.skip || a.score - b.score);
  }
  function huntTarget(p) {
    // broke (no red, no coins): the easiest map around, the lock ignored — monsters a few levels under the hero
    if (brokeHunt) {
      const lv = p.lv || 1, L = huntCandidates(p).filter(c => !c.skip && c.mid <= lv - 6);
      const all = L.length ? L : Object.keys(nc()?.MAPS || {}).map(mapLevelInfo).filter(m => m && !m.dungeon && m.mid <= lv - 6 && m.id !== 'camp');
      const pick = all.sort((a, b) => Math.abs(a.mid - (lv - 9)) - Math.abs(b.mid - (lv - 9)))[0];
      if (pick) return pick;
    }
    // a locked map far above the hero (a lock carried over from another hero) is a death trap: pick by level instead
    if (settings.hunt.map) { const L = mapLevelInfo(settings.hunt.map); if (L && !(L.mid > (p.lv || 1) + Danger.above() + 6)) return L; }
    return huntCandidates(p).find(c => !c.skip) || null;
  }
  const inBand = (p, e) => (e.lv || 0) >= (p.lv || 1) - settings.hunt.below - 4 && (e.lv || 0) <= (p.lv || 1) + Danger.above() + 2;

  // other heroes on this map and channel (the game's own list of them), party members left out
  // The online party (NC.PartyNet: roster().lead / .mem, where(id) → map and spot). NC.Party is the game's other,
  // local party (always empty online) — reading that one made teammates count as strangers: the crowd rules then
  // moved the spot, the channel or the map away from them.
  function partyInfo() {
    const P = nc()?.PartyNet;
    try {
      if (!P?.inParty?.()) return null;
      const R = P.roster();
      if (!R) return null;
      return { lead: R.lead, isLeader: !!P.isLeader(), mem: new Set(R.mem || []), where: id => { try { return P.where(id); } catch { return null; } } };
    } catch { return null; }
  }
  function otherHeroes(g) {
    const N = nc(), R = N?.Online?.remotes;
    if (!R?.entries) return [];
    const party = partyInfo();
    return [...R.entries()].filter(([id, r]) => r && Number.isFinite(r.x) && Number.isFinite(r.y) && !(r.dead > 0) && !(party && party.mem.has(id))).map(([, r]) => r);
  }
  function heroesNear(g, x, y, r) { return otherHeroes(g).filter(h => Math.hypot(h.x - x, h.y - y) < r).length; }

  // the place on this map with the most suitable monsters and no other hero near it
  const BOSS_AVOID_R = 900;   // no hunt spot this close to a live boss
  const PACK_MAX = 4;          // monsters (weighted) a hunt spot should hold at most
  const REST_BELOW = 0.55, REST_UNTIL = 0.85; // out of a fight under this HP share: sit until this before the next pack
  function huntSpot(g, p, avoidX, avoidY, lim) {
    const live = (g.enemies || []).filter(e => e && e.hp > 0 && !e.dead && !e.boss);
    const mobs = live.filter(e => inBand(p, e));
    const crowdR = settings.crowd.avoid ? settings.crowd.r : 0;
    let best = null, bestScore = -Infinity;
    const bosses = (g.enemies || []).filter(e => e && e.hp > 0 && !e.dead && e.boss);
    for (const e of mobs) {
      if (lim && Math.hypot(e.x - lim.x, e.y - lim.y) > lim.r) continue;
      if (bosses.some(b => Math.hypot(b.x - e.x, b.y - e.y) < BOSS_AVOID_R)) continue;
      if (crowdR && heroesNear(g, e.x, e.y, crowdR)) continue;
      if (avoidX != null && Math.hypot(e.x - avoidX, e.y - avoidY) < crowdR) continue;
      // every live monster there joins the fight, not only the ones in our level band (counting only those let the bot
      // walk into 11 at once: the others stood round the same spot)
      const around = live.filter(o => Math.hypot(o.x - e.x, o.y - e.y) < spotR());
      const near = around.length;
      // weight: a monster over our level counts double; past PACK_MAX the spot gets worse, not better (a pack that
      // big swarmed the hero the moment he walked in)
      const weight = around.reduce((w, o) => w + ((o.lv || 0) > (p.lv || 1) ? 2 : 1), 0);
      const score = Math.min(weight, PACK_MAX) * 10 - Math.max(0, weight - PACK_MAX) * 15 - Math.hypot(e.x - p.x, e.y - p.y) / 400;
      if (score > bestScore) { bestScore = score; best = { x: e.x, y: e.y, mobs: near }; }
    }
    return best;
  }

  // another channel of this map with the fewest heroes (the game's channel list and its own move)
  async function moveChannel(why) {
    const N = nc(), C = N?.OnlineChannels, g = gm();
    if (!settings.crowd.channel || !C?.loads || !C?.to || !g) return false;
    if (partyInfo()) return false; // a channel of its own would leave the party behind
    if (Date.now() - lastChannelTry < CHANNEL_RETRY_MS) return false;
    lastChannelTry = Date.now();
    let L;
    try { L = await C.loads(g.mapId); } catch (e) { log(`อ่านรายชื่อแชแนลไม่ได้: ${e?.message || e}`); return false; }
    const cur = String(C.current?.() || '');
    const opts = (L?.channels || []).filter(c => String(c.ch) !== cur && !c.full).sort((a, b) => (a.heroes | 0) - (b.heroes | 0));
    for (const c of opts.slice(0, 3)) {
      const no = C.why?.(String(c.ch));
      if (no) { if (/รออีก|กำลังย้าย/.test(no)) { log(`ย้ายแชแนลยังไม่ได้: ${no}`); return false; } continue; }
      try { N.Auto?.on && N.Auto.stop(g); } catch {}
      try { N.Life?.stopWork?.(g, g.player, ''); } catch {}
      log(`${why} · ย้ายไปแชแนล ${c.ch} (${c.heroes | 0} คน)`);
      let ok = false;
      try { ok = (await C.to(String(c.ch))) !== false; } catch {}
      if (ok) { huntHome = null; crowdSince = 0; gatherCrowdSince = 0; return true; }
    }
    log('ไม่มีแชแนลอื่นที่ย้ายไปได้');
    return false;
  }

  // A party member who isn't the leader hunts where the leader is: his map, around him (the spot moves when he does).
  // A support job: 'fight' hunts too (the game's AUTO heals/buffs first, then fights in the range set here);
  // 'heal' leaves the position to the game's own support AUTO.
  const inSafeZone = (m, x, y) => { const r = m?.safe; if (!Array.isArray(r) || !Number.isFinite(x) || !Number.isFinite(y)) return false;
    for (let i = 0; i + 3 < r.length; i += 4) if (x >= r[i] && x <= r[i + 2] && y >= r[i + 1] && y <= r[i + 3]) return true; return false; };
  // a map with no monsters that isn't PvP / guild war: camp, a town, home farm — where one refills
  const isRefillMap = (id) => { const M = nc()?.MAPS?.[id]; return !!M && !(M.spawns?.length) && !M.pvp && !M.gwar && !/^(pvp|gw)_/.test(id); };
  const partyDist = () => Math.max(PARTY_DIST_MIN, Math.min(PARTY_DIST_MAX, settings.party?.dist || 500));
  const fightingNow = (g, p) => (g.enemies || []).some(e => e && e.hp > 0 && !e.dead && Math.hypot(e.x - p.x, e.y - p.y) < 300);
  function keepAutoOn(g, A) { if (!A.on) { try { A.toggle(g); } catch {} } }

  async function partyFollowTick(g, p, N, A, party, now) {
    const L = party.where(party.lead);
    const who = L?.name ? ` (${L.name})` : '';
    if (!L || !L.map) { keepAutoOn(g, A); setStatus('อยู่ในปาร์ตี้ ไม่เห็นหัวหน้า ล่าตรงนี้'); return; }
    // the leader fainted: he goes back to camp or gets raised — don't run after him, hunt here
    if (L.dead) { keepAutoOn(g, A); setStatus(`หัวหน้าปาร์ตี้${who} หมดแรง ล่ารอตรงนี้`); return; }
    // the leader gone to refill (a map with no monsters, or a map's safe zone): keep hunting here, don't follow
    if (isRefillMap(L.map) || (L.map === g.mapId && inSafeZone(nc()?.MAPS?.[L.map], L.x, L.y))) {
      if (!isRefillMap(g.mapId)) { keepAutoOn(g, A); setStatus(`หัวหน้าปาร์ตี้${who} กลับไปเติมของ ล่ารอตรงนี้`); return; }
      setStatus(`หัวหน้าปาร์ตี้${who} อยู่ในเมือง รอเขาออกไปฟาร์ม`); return; // both in town: wait for him to head out
    }
    if (L.map !== g.mapId) {
      try { A.on && A.stop(g); } catch {}
      huntHome = null; huntRangeKey = '';
      setStatus(`ตามหัวหน้าปาร์ตี้${who} ไป ${nc()?.MAPS?.[L.map]?.name || L.map}`);
      if (!N.Travel?.on) goToMap(L.map);
      return;
    }
    const supMode = !!N.PartySupport?.supportMode?.(g);
    if (supMode && settings.party?.sup === 'heal') {
      keepAutoOn(g, A); huntHome = null; huntRangeKey = '';
      setStatus(`ปาร์ตี้${who}: ฮีลอย่างเดียว ตำแหน่งให้ AUTO ซัพพอร์ตของเกมคุม`);
      return;
    }
    const dist = partyDist(), R = Math.min(huntR(), dist);
    if (Number.isFinite(L.x) && Number.isFinite(L.y)) {
      const off = huntHome && huntHome.map === g.mapId ? Math.hypot(huntHome.x - L.x, huntHome.y - L.y) : Infinity;
      // move the spot after the leader — not for every step he takes mid-fight (setRange drops AUTO's target)
      if (off > Math.max(250, dist * 0.6) && (!fightingNow(g, p) || off > dist * 1.5)) huntHome = { x: L.x, y: L.y, map: g.mapId, at: now, seen: now };
    }
    if (!huntHome) { keepAutoOn(g, A); setStatus(`ปาร์ตี้: ล่าใกล้หัวหน้า${who}`); return; }
    const far = Math.hypot(p.x - huntHome.x, p.y - huntHome.y);
    if (far > dist * 1.4 && !fightingNow(g, p)) {
      try { A.on && A.stop(g); } catch {}
      huntRangeKey = '';
      setStatus(`เดินไปหาหัวหน้าปาร์ตี้${who} (${Math.round(far)} px)`);
      await walkTo(huntHome.x, huntHome.y); return;
    }
    const want = `near|${R}|${Math.round(huntHome.x)},${Math.round(huntHome.y)}`;
    if (want !== huntRangeKey || !A.on) {
      try { A.setRange(g, 'near', R); A.setHome(huntHome.x, huntHome.y); } catch {}
      huntRangeKey = want;
    }
    keepAutoOn(g, A);
    setStatus(`ปาร์ตี้: ล่าใกล้หัวหน้า${who} ระยะ ${R}${L.far ? ' · หัวหน้าอยู่คนละแชแนล' : ''}${supMode ? ' · ซัพพอร์ต+ตี' : ''}`);
  }

  // The leader about to leave a hunt map: the members still elsewhere (refilling, fainted, on the way) — waited for up to
  // settings.party.waitS, hunting here meanwhile. '' = go.
  let partyWaitSince = 0, partyWaitFor = '';
  function membersBehind(g, party) {
    const me = nc()?.PartyNet?.me?.();
    const out = [];
    for (const id of party.mem) {
      if (id === me) continue;
      const w = party.where(id);
      if (!w) continue;
      if (w.dead || w.map !== g.mapId) out.push(`${w.name || 'สมาชิก'}${w.dead ? ' หมดแรง' : ''}`);
    }
    return out;
  }
  function leaderHold(g, party, to, now) {
    if (!settings.party?.wait || isRefillMap(g.mapId) || !nc()?.MAPS?.[g.mapId]?.spawns?.length) { partyWaitSince = 0; return ''; }
    const behind = membersBehind(g, party);
    if (!behind.length) { if (partyWaitSince) log('สมาชิกมาครบแล้ว ย้ายแมพได้'); partyWaitSince = 0; return ''; }
    if (partyWaitFor !== to) { partyWaitFor = to; partyWaitSince = 0; }
    if (!partyWaitSince) { partyWaitSince = now; log(`รอสมาชิก (${behind.join(', ')}) ก่อนย้ายไป ${nc()?.MAPS?.[to]?.name || to}`); }
    const left = (settings.party.waitS || 90) * 1000 - (now - partyWaitSince);
    if (left <= 0) { log(`รอสมาชิกครบ ${settings.party.waitS} วิแล้ว ย้ายแมพเลย`); return ''; }
    return `รอสมาชิก ${behind.join(', ')} (อีก ${Math.ceil(left / 1000)} วิ)`;
  }

  // out of a fight with HP low: sit (the game's rest) until it is back, instead of walking into the next pack half dead
  let resting = false;
  async function huntRest(g, p, N, A, quest = false) {
    const hp = p.maxHp ? p.hp / p.maxHp : 1;
    const busy = (g.enemies || []).some(e => e && e.hp > 0 && !e.dead && Math.hypot(e.x - p.x, e.y - p.y) < 450);
    if (resting) {
      if (hp >= REST_UNTIL || busy) {
        resting = false;
        try { if (p.sit) N.Rest?.standUp?.(g); } catch {}
        if (!busy) { log(`พักเสร็จ HP ${Math.round(hp * 100)}%`); await sleep(humanDelay(REACT_MIN, REACT_MAX)); }
        if (quest) ensureAuto();
        return false;
      }
      setStatus(`นั่งพักก่อนตีชุดต่อไป HP ${Math.round(hp * 100)}%`);
      try { if (!p.sit) N.Rest?.sitDown?.(g); } catch {}
      return true;
    }
    if (hp >= REST_BELOW || busy || !N.Rest?.sitDown || g.mapId === 'camp') return false;
    if (N.Travel?.on && !quest) return false; // (quest AUTO walks with the travel too: it is stopped below)
    resting = true;
    if (quest) { try { N.QuestAuto?.on && N.QuestAuto.stop(); } catch {} try { N.Travel?.on && N.Travel.stop(); } catch {} }
    try { if (A?.on) A.stop(g); } catch {}
    huntRangeKey = '';
    log(`HP ${Math.round(hp * 100)}% นั่งพักถึง ${Math.round(REST_UNTIL * 100)}% ก่อนไปตีต่อ`);
    await sleep(humanDelay(REACT_MIN, REACT_MAX));
    try { N.Rest.sitDown(g); } catch {}
    return true;
  }

  async function huntTick() {
    const g = gm(), p = g.player, N = nc(), A = N?.Auto, now = Date.now();
    if (!A?.toggle) { setStatus('เกมไม่มีระบบ AUTO ต่อสู้'); return; }
    if (!huntHome && !partyInfo() && now - potHotAt > POT_HOT_MS && PotionBrain.redsIn(POT_HOT_MS) >= POT_HOT_N) {
      potHotAt = now;
      if (Danger.onHot()) { const T2 = huntTarget(p); log(`ยาแดงหมดไป ${PotionBrain.redsIn(POT_HOT_MS)} ขวดใน ${POT_HOT_MS / 1000} วินาทีระหว่างทาง${T2 ? ` · เป้าหมายใหม่: ${T2.name}` : ''}`); }
    }
    if (threatNear() && !leavingByPortal(g) && !passingThrough(g) && !walkingOn(g)) {
      try { if (N.Travel?.on) N.Travel.stop(); } catch {}
      if (!A.on) { try { A.setRange(g, 'near', CLEAR_R); A.toggle(g); } catch {} huntRangeKey = ''; }
      setStatus('มีมอนตามมา สู้ก่อนแล้วค่อยเดินต่อ'); return;
    }
    fightNow = false;
    if (await huntRest(g, p, N, A)) return;
    // a trip left over from before (another target, an old quest walk) with no path: it holds the hunt still forever
    {
      const to = N.Travel?.on ? N.Travel.target?.map : '', Tn = to ? huntTarget(p) : null;
      if (to && Tn && to !== Tn.id && to !== g.mapId && to !== 'camp' && !selling && !retreating) {
        try { N.Travel.stop(); } catch {}
        log(`ยกเลิกการเดินทางเก่าไป ${N.MAPS?.[to]?.name || to} · เป้าหมายตอนนี้ ${Tn.name}`);
      }
    }
    if (N.Travel?.on) { setStatus(threatNear() ? 'เดินหนี ไม่หยุดสู้ (มอนตามอยู่)' : 'กำลังเดินทางไปจุดฟาร์ม...'); return; }
    const party = partyInfo();
    if (party && !party.isLeader) return partyFollowTick(g, p, N, A, party, now);
    const T = huntTarget(p);
    if (!T) { setStatus(`ไม่มีแมพที่มอนเลเวลเหมาะกับ Lv ${p.lv} (ลองขยายช่วงเลเวลในแผง)`); return; }

    if (g.mapId !== T.id && party && party.isLeader && !huntTravel) {
      const hold = leaderHold(g, party, T.id, now);
      if (hold) { keepAutoOn(g, A); setStatus(`ปาร์ตี้ (หัวหน้า): ${hold}`); return; }
    }
    if (g.mapId !== T.id) {
      try { A.on && A.stop(g); } catch {}
      partyWaitSince = 0;
      if (huntTravel?.to === T.id && now - huntTravel.at > HUNT_TRAVEL_MS) {
        huntSkip.set(T.id, now + HUNT_SKIP_MS); huntTravel = null;
        log(`ไป${T.name}ไม่ได้ ข้ามไป 15 นาที`); return;
      }
      if (huntTravel?.to !== T.id) { huntTravel = { to: T.id, at: now }; log(`ไปล่ามอนที่ ${T.name} (มอน Lv ${T.lo}–${T.hi})`); }
      setStatus(`กำลังไป ${T.name}...`);
      goToMap(T.id); return;
    }
    huntTravel = null;

    // a support job leading a party: 'fight' hunts like any job (the game's AUTO still heals and buffs first)
    if (party && settings.party?.sup === 'heal' && N.PartySupport?.supportMode?.(g)) {
      keepAutoOn(g, A); huntHome = null; huntRangeKey = '';
      setStatus(`ปาร์ตี้ (หัวหน้า): ฮีลอย่างเดียวที่ ${T.name}`); return;
    }

    // someone else at our spot → another spot, else another channel, else another map
    if (settings.crowd.avoid && huntHome) {
      const n = heroesNear(g, huntHome.x, huntHome.y, settings.crowd.r);
      if (!n) crowdSince = 0;
      else if (!crowdSince) crowdSince = now;
      else if (now - crowdSince > CROWD_WAIT_MS) {
        crowdSince = 0;
        const alt = huntSpot(g, p, huntHome.x, huntHome.y);
        if (alt) { log(`มีคนอื่น ${n} คนใกล้จุดฟาร์ม ย้ายจุด`); huntHome = { ...alt, map: g.mapId, at: now, seen: now }; try { A.stop(g); } catch {} }
        else if (await moveChannel(`มีคนอื่น ${n} คนใกล้จุดฟาร์ม`)) return;
        else if (!settings.hunt.map) { huntSkip.set(g.mapId, now + HUNT_SKIP_MS); huntHome = null; log(`${T.name} คนเยอะ ไปแมพอื่น`); try { A.stop(g); } catch {} return; }
      }
    }

    // the spot eats potions (POT_HOT_N reds within POT_HOT_MS: a pack too big for us) → leave it for another, else the map
    if (huntHome && now - potHotAt > POT_HOT_MS && PotionBrain.redsIn(POT_HOT_MS) >= POT_HOT_N) {
      potHotAt = now;
      if (Danger.onHot() && !settings.hunt.map) {
        const T2 = huntTarget(p);
        if (T2 && T2.id !== g.mapId) { huntHome = null; huntAnchor = null; try { A.stop(g); } catch {} log(`ยาแดงหมดไป ${PotionBrain.redsIn(POT_HOT_MS)} ขวดใน ${POT_HOT_MS / 1000} วินาที · ไปแมพที่มอนเบากว่า: ${T2.name}`); return; }
      }
      const alt = huntSpot(g, p, huntHome.x, huntHome.y);
      if (alt && Math.hypot(alt.x - huntHome.x, alt.y - huntHome.y) > 600) {
        log(`ยาแดงหมดไป ${PotionBrain.redsIn(POT_HOT_MS)} ขวดใน ${POT_HOT_MS / 1000} วินาที · มอนแน่นเกิน ย้ายจุด`);
        huntHome = { ...alt, map: g.mapId, at: now, seen: now }; huntRangeKey = ''; huntAnchor = { map: g.mapId, x: alt.x, y: alt.y };
      } else if (!settings.hunt.map) {
        huntSkip.set(g.mapId, now + HUNT_SKIP_MS); huntHome = null;
        log(`ยาแดงหมดไป ${PotionBrain.redsIn(POT_HOT_MS)} ขวดใน ${POT_HOT_MS / 1000} วินาที · ${T.name} มอนแน่นเกิน ไปแมพอื่น`);
        try { A.stop(g); } catch {} return;
      } else log(`ยาแดงหมดเร็ว (${PotionBrain.redsIn(POT_HOT_MS)} ขวดใน ${POT_HOT_MS / 1000} วินาที) แต่ล็อกแมพไว้ · ลองเลือกแมพที่ง่ายกว่า`);
    }

    // spot: keep it while monsters stay around it
    if (huntHome && huntHome.map === g.mapId) {
      if ((g.enemies || []).some(e => e && e.hp > 0 && !e.dead && inBand(p, e) && Math.hypot(e.x - huntHome.x, e.y - huntHome.y) < huntR() + 200)) huntHome.seen = now;
      else if (now - huntHome.seen > (staying() ? STAY_EMPTY_MS : HUNT_EMPTY_MS)) huntHome = null;
    } else huntHome = null;
    if (!huntHome) {
      const sp = huntSpot(g, p, null, null, staying() ? anchorHere(g) : null);
      if (!sp) {
        // Online the game only sends the monsters near the hero: none in sight is not none on the map. Standing here
        // waited forever — let the game's AUTO roam the whole map until some come into sight; a map that stays
        // empty that long (and isn't the one locked in the panel) is skipped for a while.
        if (!huntRoamSince) huntRoamSince = now;
        if (now - huntRoamSince > HUNT_ROAM_MS && !settings.hunt.map) {
          huntRoamSince = 0; huntSkip.set(g.mapId, now + HUNT_SKIP_MS);
          log(`${T.name} ไม่เจอมอนที่เหมาะ ${HUNT_ROAM_MS / 1000} วินาที ไปแมพอื่น`);
          try { A.on && A.stop(g); } catch {}
          return;
        }
        const anc = staying() ? anchorHere(g) : null;
        if (anc) {
          if (!A.on && Math.hypot(p.x - anc.x, p.y - anc.y) > spotR()) { setStatus('กลับไปจุดปักหลัก...'); await walkTo(anc.x, anc.y); return; }
          if (huntRangeKey !== 'stay' || !A.on) {
            try { A.setRange(g, 'near', huntR()); A.setHome(anc.x, anc.y); if (!A.on) A.toggle(g); } catch {}
            huntRangeKey = 'stay';
          }
          setStatus(`ปักหลักรอมอนเกิดใน ${T.name} (${Math.round((now - huntRoamSince) / 1000)} วิ)`);
          return;
        }
        if (huntRangeKey !== 'roam' || !A.on) {
          try { A.setRange(g, 'map', huntR()); if (!A.on) A.toggle(g); } catch {}
          huntRangeKey = 'roam';
        }
        setStatus(`ไม่เห็นมอนที่เหมาะใน ${T.name} · เดินหาทั่วแมพ (${Math.round((now - huntRoamSince) / 1000)} วิ)`);
        return;
      }
      huntRoamSince = 0;
      huntHome = { ...sp, map: g.mapId, at: now, seen: now };
      if (!anchorHere(g)) huntAnchor = { map: g.mapId, x: sp.x, y: sp.y };
      log(`จุดฟาร์มใหม่ใน ${T.name} (มอนแถวนั้น ${sp.mobs} ตัว)`);
      try { A.on && A.stop(g); } catch {}
    }
    if (!A.on && Math.hypot(p.x - huntHome.x, p.y - huntHome.y) > spotR()) { setStatus('เดินไปจุดฟาร์ม...'); await walkTo(huntHome.x, huntHome.y); return; }
    // AUTO's range: only when it changes — setRange drops AUTO's target and path, every tick it never settled
    const want = `${settings.hunt.whole ? 'map' : 'near'}|${huntR()}|${Math.round(huntHome.x)},${Math.round(huntHome.y)}`;
    if (want !== huntRangeKey || !A.on) {
      try { A.setRange(g, settings.hunt.whole ? 'map' : 'near', huntR()); A.setHome(huntHome.x, huntHome.y); } catch {}
      huntRangeKey = want;
    }
    if (!A.on) { try { A.toggle(g); A.setHome(huntHome.x, huntHome.y); } catch {} }
    const near = (g.enemies || []).filter(e => e && e.hp > 0 && !e.dead && (settings.hunt.whole || Math.hypot(e.x - huntHome.x, e.y - huntHome.y) < huntR())).length;
    setStatus(`ล่ามอนที่ ${T.name} (มอนแถวนี้ ${near} ตัว${settings.crowd.avoid ? `, คนอื่นใกล้ๆ ${heroesNear(g, huntHome.x, huntHome.y, settings.crowd.r)}` : ''})`);
  }

  // ─── Quest → life skill routing ───
  // material id → skill ('wood' | 'mine' | 'farm' | 'fish'), from the game's own life guide and crop table
  let matSkillCache = null;
  function skillOfMat(id) {
    if (!matSkillCache) {
      const L = nc()?.Life || {};
      matSkillCache = new Map();
      for (const sk of Object.keys(L.GUIDE || {})) for (const r of L.GUIDE[sk] || []) if (r.mat) matSkillCache.set(r.mat, sk);
      for (const c of Object.values(L.CROPS || {})) if (c.mat) matSkillCache.set(c.mat, 'farm');
      for (const fid of Object.keys(L.FISH || {})) matSkillCache.set(fid, 'fish');
    }
    if (matSkillCache.has(id)) return matSkillCache.get(id);
    if (/^lf_(apple|pear|nest|sap|mangrove)/.test(id)) return 'wood';
    return null;
  }

  function nodeMat(n) {
    const t = n.prop || {};
    if (n.skill === 'mine') return nc()?.Life?.ORE?.[t._ore]?.mat;
    if (t._lf === 'moon') return 'lf_moonwood';
    return 'lf_' + String(t._base || t.name || '').replace(/^[a-z]+_/, '');
  }

  // maps that have `mats`: mines from MAPS[id].ores (gated by mineLv), the rest by matching the guide's
  // "where" text against map names (dungeon floors skipped for wood)
  function mapsForMats(skill, mats, myLv) {
    const N = nc(), out = [];
    if (skill === 'mine') {
      for (const [id, m] of Object.entries(N.MAPS || {})) {
        if (!Array.isArray(m.ores) || (m.mineLv || 1) > myLv) continue;
        if (m.ores.some(([ore]) => mats.has(N.Life?.ORE?.[ore]?.mat))) out.push(id);
      }
    }
    for (const r of N.Life?.GUIDE?.[skill] || []) {
      if (!mats.has(r.mat) || (r.lv || 1) > myLv) continue;
      for (const part of String(r.where || '').split(/\s*[·,]\s*/)) {
        const base = part.replace(/\(.*?\)/g, '').replace(/\s*(ชั้น|B\d).*$/, '').trim();
        if (!base) continue;
        for (const [id, m] of Object.entries(N.MAPS || {})) {
          if (out.includes(id) || !String(m.name || '').startsWith(base)) continue;
          if (skill === 'wood' && m.dungeon) continue;
          if (m.mineLv && m.mineLv > myLv) continue;
          out.push(id);
        }
      }
    }
    return out;
  }

  // The current quest's first unfinished life objective, as { skill, mats, crop, text } — or null.
  // Objectives look like { k:'life', ids:['lf_copper'], n:40 } or { k:'mat', id:'lf_oak', n:10 }.
  function questLifeTask() {
    const N = nc(), Q = N?.Quests, p = gm()?.player;
    const q = Q?.cur?.(), st = Q?.state;
    if (!q || !p || !Array.isArray(q.obj)) return null;
    // not taken yet: a life goal's count only runs once it is (gathering before that counted nothing, and kept the
    // hero away from the giver for good) — quest AUTO walks over and takes it first
    if (!st?.on) return null;
    if (Q.ready && Q.ready(q, p)) return null;
    for (let k = 0; k < q.obj.length; k++) {
      const o = q.obj[k];
      let ids = null;
      if (o.k === 'life' && ((st?.prog?.[k]) || 0) < o.n) ids = o.ids || [];
      else if (o.k === 'mat' && /^lf_/.test(o.id || '') && ((p.mats?.[o.id]) || 0) < o.n) ids = [o.id];
      if (!ids?.length) continue;
      const skill = skillOfMat(ids[0]);
      if (!skill || !QUEST_LIFE_SKILLS.includes(skill)) continue;
      const crop = skill === 'farm' ? Object.entries(N.Life?.CROPS || {}).find(([, c]) => ids.includes(c.mat))?.[0] : null;
      // lowest level any of the wanted materials needs (guide rows for wood/mine, crop table for farm)
      const lvs = skill === 'farm'
        ? Object.values(N.Life?.CROPS || {}).filter(c => ids.includes(c.mat)).map(c => c.lv || 1)
        : (N.Life?.GUIDE?.[skill] || []).filter(r => ids.includes(r.mat)).map(r => r.lv || 1);
      const needLv = lvs.length ? Math.min(...lvs) : 1;
      const myLv = N.Life?.lvOf?.(p, skill) || 1;
      return { skill, mats: new Set(ids), crop, needLv, tooLow: needLv > myLv, text: o.text || o.name || ids.join(',') };
    }
    return null;
  }


  // ─── Character progression presets (filled in the panel's "ตั้งค่าตัวละคร" section, saved in localStorage) ───
  // Permanent choices the player decided up front: stat ratio, skill points, next job, story choices, quest fees.
  const SETTINGS_KEY = 'aq-settings-v1';
  const STAT_KEYS = ['str', 'agi', 'vit', 'int', 'dex', 'luk'];
  const POT_IDS = ['red', 'red_m', 'red_l', 'blue', 'blue_m', 'blue_l']; // NC.Shop.POTIONS ids
  const POT_NAMES = { red: 'ยาแดงเล็ก', red_m: 'ยาแดงกลาง', red_l: 'ยาแดงใหญ่', blue: 'ยาฟ้าเล็ก', blue_m: 'ยาฟ้ากลาง', blue_l: 'ยาฟ้าใหญ่' };
  function potId(color, size) { return size === 's' ? color : `${color}_${size}`; }
  const PROGRESS_CHECK_MS = 8000;
  const RAISE_MAX_PER_CHECK = 30;
  const PARTY_DIST_MIN = 200, PARTY_DIST_MAX = 1500;
  const DEFAULT_SETTINGS = {
    statPlan: [],     // [{ k, to }] — raise stat `k` up to `to`, step by step in this order
    skillPlan: [],    // [{ id, to }] — raise skill `id` up to Lv `to`, step by step in this order
    job: '',          // '' = don't change job; else a job id from NC.nextJobs(p)
    choice: 'stop',   // story choices: 'first' | 'random' | 'stop'
    pay: false,       // hand in quests that cost in-game coins
    // hunt mode: map by monster level; crowd: other heroes near the spot → another spot, another channel, another map
    hunt: { map: '', below: 6, above: 2, dungeon: false, r: 600, whole: false, stay: true }, // r: AUTO's radius (game: 200–2000 by 100); whole: the whole map
    crowd: { avoid: true, r: 500, channel: true },
    // party: sup — a support job 'fight' (hunts too) or 'heal' (the game's support AUTO alone); dist — a member keeps
    // within this of the leader; wait — the leader waits up to waitS for the members before leaving a hunt map
    party: { sup: 'fight', dist: 500, wait: true, waitS: 90 },
    eco: { idle: 0 },     // power saving: enter by itself after this many minutes without mouse / keyboard while running (0 = never)
    drink: { mode: 'smart', hp: 50, sp: 30 }, // potions: 'smart' = worked out from the fight (PotionBrain); 'line' = these fixed %
    // junk sale at Uncle Coco: materials under this base price, gear at/under this rarity ('' = none; common by the
    // player's pick), from the storage too, on every trip to Uncle Coco before the bag is stored; keep: never sold
    // keepGear: gear at/above this grade goes into the storage on every trip to Uncle Coco ('' = never)
    junk: { mat: 50, gear: 'rare', store: true, auto: true, keep: [], keepGear: 'epic', fix: 20, v: 2 },
    // potion restock at Uncle Coco (in-game coins, NC.Shop.buy): go when a potion is at/below `at`, buy up to `to`;
    // a potion whose `to` isn't above `at` isn't bought — nothing set = no buying
    pot: { items: {
      red: { at: 0, to: 0 }, red_m: { at: 0, to: 0 }, red_l: { at: 0, to: 0 },
      blue: { at: 0, to: 0 }, blue_m: { at: 0, to: 0 }, blue_l: { at: 0, to: 0 },
    } },
  };
  let settings = loadSettings();
  let lastProgressCheck = 0;
  const progressBroken = { stat: false, skill: false }; // a call that didn't spend the point: stop retrying this session

  function loadSettings() {
    try {
      const own = heroScope() ? lsGet(hk(SETTINGS_KEY)) : null;
      const raw = JSON.parse(own || lsGet(SETTINGS_KEY) || '{}');
      // a hero with no settings of his own takes the shared ones as a start — but never another hero's build:
      // the skill / stat plan, the next job and the story choices are his own decisions (points can't be taken back)
      if (heroScope() && own == null) { raw.statPlan = []; raw.skillPlan = []; raw.job = ''; raw.choice = 'stop'; }
      const skillPlan = Array.isArray(raw.skillPlan)
        ? raw.skillPlan.filter(st => st && typeof st.id === 'string' && st.to > 0).map(st => ({ id: st.id, to: st.to | 0 })) : [];
      const statPlan = Array.isArray(raw.statPlan)
        ? raw.statPlan.filter(st => st && STAT_KEYS.includes(st.k) && st.to > 0).map(st => ({ k: st.k, to: st.to | 0 })) : [];
      const hunt = { ...DEFAULT_SETTINGS.hunt, ...(raw.hunt || {}) }, crowd = { ...DEFAULT_SETTINGS.crowd, ...(raw.crowd || {}) };
      const eco = { ...DEFAULT_SETTINGS.eco, ...(raw.eco || {}) };
      const pt = { ...DEFAULT_SETTINGS.party, ...(raw.party || {}) };
      const party = { sup: pt.sup === 'heal' ? 'heal' : 'fight', dist: Math.max(PARTY_DIST_MIN, Math.min(PARTY_DIST_MAX, pt.dist | 0 || 500)),
        wait: pt.wait !== false, waitS: Math.max(15, Math.min(300, pt.waitS | 0 || 90)) };
      const dr = { ...DEFAULT_SETTINGS.drink, ...(raw.drink || {}) };
      const drink = { mode: dr.mode === 'line' ? 'line' : 'smart', hp: Math.max(0, Math.min(95, dr.hp | 0)), sp: Math.max(0, Math.min(95, dr.sp | 0)) };
      const jk = { ...DEFAULT_SETTINGS.junk, ...(raw.junk || {}) };
      const junk = { mat: Math.max(0, Math.min(1000, jk.mat | 0)), gear: ['common', 'rare', 'epic'].includes(jk.gear) ? jk.gear : '',
        store: jk.store !== false, auto: jk.auto !== false, keep: Array.isArray(jk.keep) ? jk.keep.filter(id => typeof id === 'string').slice(0, 300) : [],
        keepGear: ['epic', 'legend'].includes(jk.keepGear) ? jk.keepGear : jk.keepGear === '' ? '' : 'epic',
        fix: REPAIR_LINES.includes(jk.fix | 0) ? jk.fix | 0 : 20, v: 2 };
      if ((jk.v | 0) < 2 && junk.gear === 'common') junk.gear = 'rare'; // (v3.66: sell up to rare, keep epic+ in the storage)
      return { ...DEFAULT_SETTINGS, ...raw, statPlan, pot: loadPot(raw.pot), skillPlan, hunt, crowd, party, eco, drink, junk };
    } catch { return { ...DEFAULT_SETTINGS, pot: loadPot(null), skillPlan: [], statPlan: [] }; }
  }
  // saved potion settings over the defaults; the older one-row-per-colour form ({ red: { at, to, size } }) carried over
  function loadPot(rp) {
    const items = {};
    for (const id of POT_IDS) items[id] = { ...DEFAULT_SETTINGS.pot.items[id], ...(rp?.items?.[id] || {}) };
    for (const color of ['red', 'blue']) {
      const old = rp?.[color];
      if (old && !rp.items) {
        for (const sz of ['s', 'm', 'l']) items[potId(color, sz)] = { at: 0, to: 0 };
        items[potId(color, old.size || 's')] = { at: old.at | 0, to: old.to | 0 };
      }
    }
    // before there was no on/off switch: a saved "off" means nothing was being bought — keep it that way
    if (rp && rp.on === false) for (const id of POT_IDS) items[id] = { at: 0, to: 0 };
    return { items };
  }
  function saveSettings(next) {
    settings = next;
    heroSet(SETTINGS_KEY, JSON.stringify(next));
  }

  // ─── Stat plan (filled in the stat planner) ───
  // In order, like the skill plan: the first step not reached gets the points; when its next point costs more
  // than what's left, the points are kept for it (the game's cost grows every 10: NC.statCost).
  function statMax() { return nc()?.STAT_MAX || 99; }
  function statCostOf(x) { const N = nc(); return N?.statCost ? N.statCost(x) : Math.floor((x - 1) / 10) + 2; }
  function nextStatStep(p) {
    return (settings.statPlan || []).find(st => (p.base?.[st.k] | 0) < Math.min(st.to, statMax())) || null;
  }
  let statNote = '';
  async function spendStatByPlan(N, p) {
    if (progressBroken.stat || !N.raiseStat || !N.statusLeft) return;
    for (let i = 0; i < RAISE_MAX_PER_CHECK; i++) {
      const st = nextStatStep(p);
      if (!st) { statNote = (settings.statPlan || []).length ? 'ทำตามแผนครบแล้ว' : ''; return; }
      const cost = statCostOf(p.base[st.k] | 0), left = N.statusLeft(p);
      if (left < cost) { statNote = left > 0 ? `เก็บแต้มไว้ อัป ${st.k.toUpperCase()} ครั้งต่อไปใช้ ${cost} แต้ม` : ''; return; }
      const before = left;
      try { N.raiseStat(p, st.k); } catch {}
      if (N.statusLeft(p) >= before) { progressBroken.stat = true; log(`ลงแต้ม ${st.k.toUpperCase()} ไม่สำเร็จ หยุดลงแต้มสถานะ`); return; }
      statNote = '';
      log(`ลงแต้ม ${st.k.toUpperCase()} → ${p.base?.[st.k]} (แผน ${st.to})`);
      await sleep(humanDelay(250, 600));
    }
  }

  // points are spent only by the plans; no plan = the player spends them
  async function spendStatPoints(N, p) {
    if ((settings.statPlan || []).length) return spendStatByPlan(N, p);
  }
  async function spendSkillPoints(N, p) {
    if (!(settings.skillPlan || []).length) return;
    await spendByPlan(N, p);
    try { syncHotbar(N, p); } catch {}
  }

  // ─── Skill plan (filled in the skill planner) ───
  // Steps run strictly in order: the first step not yet reached gets the point. A step whose skill belongs to a
  // job not reached yet, or whose requirement isn't met, waits — points are kept for it rather than spent elsewhere.
  function learnedLv(p, id) {
    const N = nc();
    try { return (N.skillRaw || N.skillLv)(p, id) | 0; } catch { return p?.skills?.[id] | 0; }
  }
  function skillReachable(p, id) {
    const N = nc();
    try {
      if ((N.SHARED_SKILLS || []).includes(id)) return true;
      if ((N.jobSkills?.(p) || []).includes(id)) return true;
      return (N.jobLine?.(p.job) || []).includes(N.skillJob?.(id));
    } catch { return false; }
  }
  function nextPlanStep(p) {
    const SK = nc()?.SKILLS || {};
    return (settings.skillPlan || []).find(st => SK[st.id] && learnedLv(p, st.id) < Math.min(st.to, SK[st.id].max || 10)) || null;
  }
  let planNote = '';
  async function spendByPlan(N, p) {
    if (progressBroken.skill || !N.raiseSkill || !N.skillLeft) return;
    for (let i = 0; i < RAISE_MAX_PER_CHECK && N.skillLeft(p) > 0; i++) {
      const st = nextPlanStep(p);
      if (!st) { planNote = (settings.skillPlan || []).length ? 'ทำตามแผนครบแล้ว' : ''; return; }
      const S = N.SKILLS[st.id];
      if (!skillReachable(p, st.id)) { planNote = `รอเปลี่ยนเป็น${N.JOBS?.[N.skillJob?.(st.id)]?.name || 'อาชีพถัดไป'} เพื่ออัป${S.name}`; return; }
      let met = true; try { met = N.skillReqMet ? N.skillReqMet(p, st.id) : true; } catch {}
      if (!met) { planNote = `${S.name} ยังขาดเงื่อนไข (${skillReqText(st.id)})`; return; }
      const before = N.skillLeft(p);
      try { N.raiseSkill(p, st.id); } catch {}
      if (N.skillLeft(p) >= before) { progressBroken.skill = true; log(`ลงแต้มสกิล ${S.name} ไม่สำเร็จ หยุดลงแต้มสกิล`); return; }
      planNote = '';
      log(`ลงแต้มสกิล ${S.name} → Lv ${learnedLv(p, st.id)} (แผน ${st.to})`);
      await sleep(humanDelay(250, 600));
    }
  }
  function skillReqText(id) {
    const SK = nc()?.SKILLS || {}, S = SK[id];
    if (!S?.req?.length) return '';
    return S.req.map(([r, l]) => `${SK[r]?.name || r} Lv ${l}`).join(S.reqAny ? ' หรือ ' : ', ');
  }

  function changeJobIfReady(N, p) {
    const id = settings.job;
    if (!id || !N.canChangeJob?.(p)) return;
    const next = N.nextJobs?.(p) || [];
    if (!next.includes(id)) { setStatus(`พร้อมเปลี่ยนอาชีพ แต่ "${id}" ไม่อยู่ในตัวเลือก (${next.join(', ')}) · ตั้งค่าใหม่ในแผง`); return; }
    log(`เปลี่ยนอาชีพเป็น ${N.JOBS?.[id]?.name || id}`);
    try { N.HUD?.changeJob ? N.HUD.changeJob(id) : N.changeJob(p, id); } catch {}
    // done: clear the pick so the next tier (a different list) is chosen by the player, not left stale
    if (p.job === id) saveSettings({ ...settings, job: '' });
    else log('เปลี่ยนอาชีพไม่สำเร็จ');
    refreshJobSelect(true);
  }

  async function autoProgress() {
    if (Date.now() - lastProgressCheck < PROGRESS_CHECK_MS) return;
    lastProgressCheck = Date.now();
    const N = nc(), p = gm()?.player;
    if (!N || !p || p.dead > 0) return;
    await spendStatPoints(N, p);
    await spendSkillPoints(N, p);
    changeJobIfReady(N, p);
  }

  // quest fee objectives ({ k:'pay', n }) are handed in only when the player allowed it
  function questNeedsFee() {
    const q = nc()?.Quests?.cur?.();
    return (q?.obj || []).some(o => o.k === 'pay');
  }

  // Story choice: 2+ answer buttons inside a quest/story dialog. Only the game's dialog boxes are looked at —
  // never shop / top-up windows (those have look-alike option buttons for real money).
  // (not [class*="story"]: that also matches the chat history box "cw-history" and journey rows)
  const CHOICE_SCOPES = '.qt-box, .jn-dlg, #jn-top';
  const NOT_A_CHOICE = /^(ปิด|ตกลง|ถัดไป|ข้าม|รับเควส|รับรางวัล|×|x)$/i;
  async function handleStoryChoice() {
    for (const box of document.querySelectorAll(CHOICE_SCOPES)) {
      if (box.offsetParent === null || box.closest('#aq-panel') || box.querySelector('.tu-buy')) continue;
      if (box.closest('[class*="topup"], [class*="shop"], [class*="gacha"]')) continue;
      const opts = [...box.querySelectorAll('button, [data-choice], [data-opt]')]
        .filter(b => b.offsetParent !== null && !b.disabled && !b.classList.contains('tu-buy') && !NOT_A_CHOICE.test(b.textContent.trim()));
      if (opts.length < 2) continue;
      if (settings.choice === 'stop') {
        log(`รอคุณเลือก: ${opts.map(b => b.textContent.trim()).join(' / ')}`);
        alertPlayer();
        stopBot();
        setStatus('หยุดรอให้เลือกตัวเลือกเนื้อเรื่อง');
        return true;
      }
      const pick = settings.choice === 'random' ? opts[randInt(0, opts.length - 1)] : opts[0];
      await sleep(humanDelay(REACT_MIN, REACT_MAX));
      log(`เลือก: ${pick.textContent.trim()}`);
      await simClick(pick);
      return true;
    }
    return false;
  }

  // The story card (.sp-pop, quests.js panel()) comes up when a quest is taken or handed in, online too (the server's
  // 'taken' / 'done' answer). It pauses the game, and the game's quest AUTO waits while one is open — and nothing pressed
  // it, so the hero stood still after a hand-in until the player clicked through it by hand. Read it to the end like a
  // player (a beat per line); its last line may be a choice (two buttons, data-c a / b) — the same rule as the others.
  // On a PC the card itself is kept out of sight (display:none, html.dc-look) and the S2 story window shows its lines
  // and presses the card's [data-c] buttons — so "open" is its hidden flag, the very test quest AUTO waits on, never
  // whether it takes up room on screen (a card with no box was missed, and AUTO kept waiting on it).
  const STORY_CARD_LINES_MAX = 20;
  const storyCard = () => document.querySelector('.sp-pop:not([hidden])');
  async function handleStoryCard() {
    for (let i = 0; i < STORY_CARD_LINES_MAX && running; i++) {
      const pop = storyCard();
      if (!pop) return i > 0;
      const next = pop.querySelector('[data-c="next"]');
      if (next) {
        setStatus(`อ่านเนื้อเรื่อง ${pop.querySelector('.sp-count')?.textContent ?? ''}`);
        await sleep(humanDelay(DIALOG_CLICK_MIN * 2, DIALOG_CLICK_MAX * 2));
        if (running && storyCard() === pop) await simClick(next);
        continue;
      }
      const opts = [...pop.querySelectorAll('[data-c="a"], [data-c="b"]')];
      if (!opts.length) return true;
      if (settings.choice === 'stop') {
        log(`รอคุณเลือก: ${opts.map(b => b.textContent.trim()).join(' / ')}`);
        alertPlayer(); stopBot(); setStatus('หยุดรอให้เลือกตัวเลือกเนื้อเรื่อง');
        return true;
      }
      const pick = settings.choice === 'random' ? opts[randInt(0, opts.length - 1)] : opts[0];
      await sleep(humanDelay(REACT_MIN, REACT_MAX));
      log(`เลือก: ${pick.textContent.trim()}`);
      await simClick(pick); // (a bubbling click: online/quests.js hears the choice on document and tells the server)
      return true;
    }
    return true;
  }

  function alertPlayer() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const o = ctx.createOscillator(), gn = ctx.createGain();
      o.frequency.value = 880; gn.gain.value = 0.15; o.connect(gn); gn.connect(ctx.destination);
      o.start(); o.stop(ctx.currentTime + 0.6);
    } catch {}
  }

  // in-game art for the panel (served by the game itself, same paths its own windows use)
  const ICON = {
    quest: 'assets/bible/ic_rank.png', hunt: 'assets/ic_sword.png', wood: 'assets/life/lf_birch.png', mine: 'assets/life/ore_copper.png', farm: 'assets/life/lf_carrot.png',
    work: 'assets/auto/ic_auto.png', pot: 'assets/ic_potion.png', char: 'assets/ic_status.png', log: 'assets/bible/ic_journal.png',
    hp: 'assets/ic_potion.png', sp: 'assets/ic_sppotion.png', bag: 'assets/ic_bag.png', coin: 'assets/shop/ic_coin.png',
  };
  const POT_ICON = {
    red: 'assets/ic_potion.png', red_m: 'assets/ic_potion_m.png', red_l: 'assets/ic_potion_l.png',
    blue: 'assets/ic_sppotion.png', blue_m: 'assets/ic_sppotion_m.png', blue_l: 'assets/ic_sppotion_l.png',
  };
  const MODES = [
    { id: 'quest', name: 'เควส' }, { id: 'hunt', name: 'ล่ามอน' }, { id: 'wood', name: 'ตัดไม้' }, { id: 'mine', name: 'ขุดแร่' }, { id: 'farm', name: 'ทำสวน' },
  ];
  const img = (src, cls = '') => `<img src="${src}" alt=""${cls ? ` class="${cls}"` : ''} draggable="false">`;

  function charHtml() {
    return `
      <div id="aq-prog" class="aq-pane" data-pane="char" hidden>
        <h4>แต้มสถานะ</h4>
        <button type="button" id="aq-build-open" class="aq-wide">${img('assets/bible/ic_rank.png', 'aq-ic')}<span>แนะนำการอัปตามสาย<small>เลือกสายสกิลกับสไตล์สถานะ แล้วให้ทำแผนให้</small></span></button>
        <button type="button" id="aq-splan-open" class="aq-wide">${img('assets/ic_status.png', 'aq-ic')}<span>วางแผนอัปสถานะ<small id="aq-splan-sum"></small></span></button>
        <h4>อาวุธและอุปกรณ์แนะนำ</h4>
        <div id="aq-gear" class="aq-gear"></div>
        <h4>วิชามอนแนะนำ</h4>
        <div id="aq-arts" class="aq-gear"></div>
        <h4>สกิลและอาชีพ</h4>
        <button type="button" id="aq-plan-open" class="aq-wide">${img('assets/ic_skills.png', 'aq-ic')}<span>วางแผนอัปสกิล<small id="aq-plan-sum"></small></span></button>
        <select id="aq-job" hidden></select>
        <button type="button" id="aq-job-open" class="aq-wide">${img('assets/kui/mn_tryjob.png', 'aq-ic')}<span>เลือกอาชีพถัดไป<small id="aq-job-now"></small></span></button>
        <h4>เนื้อเรื่องและเควส</h4>
        <div class="aq-row"><label for="aq-choice">ตัวเลือกเนื้อเรื่อง</label><select id="aq-choice">
          <option value="first">เลือกข้อแรก</option><option value="random">สุ่ม</option><option value="stop">หยุดรอให้ฉันเลือก</option></select></div>
        <label class="aq-row aq-check"><input id="aq-pay" type="checkbox"><span>จ่ายเหรียญค่าผ่านด่านของเควส</span></label>
      </div>`;
  }

  function potHtml() {
    return `
      <div class="aq-pane" data-pane="pot" hidden>
        <h4>ดื่มยาอัตโนมัติ</h4>
        <div class="aq-row"><label for="aq-drink-mode">วิธีดื่มยา</label><select id="aq-drink-mode">
          <option value="smart">คำนวณจากการต่อสู้</option><option value="line">ตั้งเส้นเอง</option></select></div>
        <div id="aq-drink-lines">
          <div class="aq-row">${img(ICON.hp, 'aq-ic')}<label for="aq-hp">ดื่มยาแดงเมื่อ HP ต่ำกว่า (0 = ไม่ดื่ม)</label><input class="aq-num" id="aq-hp" type="number" min="0" max="95" step="5" value="${settings.drink.hp}"><span class="aq-unit">%</span></div>
          <div class="aq-row">${img(ICON.sp, 'aq-ic')}<label for="aq-sp">ดื่มยาฟ้าเมื่อ SP ต่ำกว่า (0 = ไม่ดื่ม)</label><input class="aq-num" id="aq-sp" type="number" min="0" max="95" step="5" value="${settings.drink.sp}"><span class="aq-unit">%</span></div>
        </div>
        <p class="aq-hint" id="aq-drink-now" style="white-space:pre-line; margin-top:4px"></p>
        <h4>ซื้อยา</h4>
        <button type="button" id="aq-pot-open" class="aq-wide">${img('assets/shop/ic_pouch.png', 'aq-ic')}<span>ตั้งค่าซื้อยา<small id="aq-pot-sum"></small></span></button>
      </div>`;
  }

  function bindPotUI() {
    document.getElementById('aq-pot-open').addEventListener('click', () => PotWindow.open());
    const mode = document.getElementById('aq-drink-mode');
    mode.value = settings.drink.mode;
    const read = () => {
      const v = id => Math.max(0, Math.min(95, parseInt(document.getElementById(id).value) || 0));
      saveSettings({ ...settings, drink: { mode: mode.value === 'line' ? 'line' : 'smart', hp: v('aq-hp'), sp: v('aq-sp') } });
      paintDrinkUI();
    };
    for (const id of ['aq-drink-mode', 'aq-hp', 'aq-sp']) document.getElementById(id).addEventListener('change', read);
    paintDrinkUI();
  }
  // what the drinking does right now, in numbers (the pot tab)
  function paintDrinkUI() {
    const box = document.getElementById('aq-drink-lines'), now = document.getElementById('aq-drink-now'), p = gm()?.player;
    if (!box || !now) return;
    box.hidden = settings.drink.mode !== 'line';
    if (!p?.maxHp) { now.textContent = ''; return; }
    const V = PotionBrain.view(p);
    const red = V.hp > 0 ? `ยาแดง: ดื่มตอนสู้เมื่อ HP ต่ำกว่า ${V.hp}%` + (V.manual ? '' : V.big ? ` (โดนหนักสุด ${V.big} ต่อจังหวะ, ตอนนี้ ${V.rate}/วิ)` : ' (ยังไม่โดนตี ใช้ขั้นต่ำ)') + ` ขวดหนึ่งฟื้น ${V.redHeal || '-'}`
      : 'ยาแดง: ไม่ดื่ม';
    const blue = V.sp > 0 ? `ยาฟ้า: ดื่มตอนสู้เมื่อ SP ต่ำกว่า ${V.sp}` + (V.manual ? '' : ` (สกิลแพงสุดบนแถบใช้ ${V.need})`) + ` ขวดหนึ่งฟื้น ${V.blueHeal || '-'}`
      : V.manual ? 'ยาฟ้า: ไม่ดื่ม' : 'ยาฟ้า: ไม่ดื่ม (สกิลบนแถบไม่ใช้ SP)';
    const tail = [`นอกการต่อสู้ไม่ดื่ม ให้ฟื้นเอง`, `รอบนี้ดื่มแดง ${V.drunk.red} ฟ้า ${V.drunk.blue} ขวด`, V.held ? 'ปิดการดื่มยาของ AUTO เกมไว้ จะคืนให้ตอนหยุดบอท' : ''].filter(Boolean);
    const txt = [red, blue, ...tail].join('\n');
    if (now.textContent !== txt) now.textContent = txt;
  }

  // The list follows the hero's job as it is now. Before a server is entered the game holds a placeholder
  // (traveler Lv1, whose "next" is every first job) — the list was built from that and never refreshed, so a
  // mage saw the first jobs, their own among them. It's rebuilt whenever the job or the choices change.
  let jobListKey = '';
  function refreshJobSelect(force) {
    const sel = document.getElementById('aq-job');
    const N = nc(), p = gm()?.player;
    if (!sel || !N || !p) return;
    if (!force && document.activeElement === sel) return; // don't rebuild under an open dropdown
    // a pick that is the job we already have is done (changed by hand, or the placeholder fooled us) — clear it
    if (settings.job && settings.job === p.job) saveSettings({ ...settings, job: '' });
    const next = (N.nextJobs?.(p) || []).filter(id => id !== p.job);
    const key = `${p.job}|${next.join(',')}|${settings.job}`;
    if (!force && key === jobListKey) return;
    jobListKey = key;
    const name = id => N.JOBS?.[id]?.name || id;
    const stale = settings.job && !next.includes(settings.job);
    sel.innerHTML = `<option value="">ไม่เปลี่ยน</option>` +
      next.map(id => `<option value="${id}">${name(id)}</option>`).join('') +
      (stale ? `<option value="${settings.job}">${name(settings.job)} (เปลี่ยนจาก${name(p.job)}ไม่ได้)</option>` : '');
    sel.value = settings.job || '';
    sel.disabled = !next.length && !stale;
    sel.title = `ตอนนี้: ${name(p.job)}` + (next.length ? '' : ' · ไม่มีอาชีพถัดไปให้เลือก');
    const cur = document.getElementById('aq-job-now');
    if (cur) cur.textContent = `ตอนนี้เป็น${name(p.job)}` + (settings.job ? ` จะเปลี่ยนเป็น${name(settings.job)}` + (stale ? ' (เปลี่ยนไม่ได้)' : '') : next.length ? ' ยังไม่ได้เลือก' : ' ไม่มีอาชีพถัดไป');
  }

  function bindProgressUI() {
    const read = () => {
      saveSettings({
        ...settings,
        job: document.getElementById('aq-job').value,
        choice: document.getElementById('aq-choice').value,
        pay: document.getElementById('aq-pay').checked,
      });
    };
    document.getElementById('aq-choice').value = settings.choice;
    document.getElementById('aq-pay').checked = !!settings.pay;
    refreshJobSelect();
    document.getElementById('aq-prog').addEventListener('change', read);
    document.getElementById('aq-plan-open').addEventListener('click', () => SkillPlanner.open());
    document.getElementById('aq-splan-open').addEventListener('click', () => StatPlanner.open());
    document.getElementById('aq-job-open').addEventListener('click', () => JobPicker.open());
    document.getElementById('aq-build-open').addEventListener('click', () => BuildAdvisor.open());
    bindPotUI();
  }

  function planSummary(p) {
    const plan = settings.skillPlan || [], SK = nc()?.SKILLS || {};
    if (!plan.length) return 'ยังไม่มีแผน บอทจะไม่ลงแต้มสกิลให้';
    const st = nextPlanStep(p);
    if (!st) return `${plan.length} ขั้น ทำครบแล้ว`;
    return `${plan.length} ขั้น ถัดไป: ${SK[st.id]?.name || st.id} Lv ${st.to}` + (planNote ? ` (${planNote})` : '');
  }


  // ─── Skill planner window: the game's own skill window look (#sq: white, navy title bar, tabs, skill rows, +1) ───
  // ─── Tooltips (all the windows): a skill's own text from the game at its level now and at the planned level, its
  // kind, SP and cooldown; a stat's effects one by one with what they come to now and with the plan (soft cap at 40%)
  const TIP_KIND = { active: ['แอคทีฟ', 'a'], buff: ['บัฟ', 'b'], passive: ['พาสซีฟ', 'p'] };
  const TIP_TYPE = { phys: 'กายภาพ', magic: 'เวท', heal: 'ฮีล', buff: 'บัฟ', debuff: 'ดีบัฟ' };
  const TIP_EL = { fire: 'ไฟ', water: 'น้ำ', wind: 'ลม', earth: 'ดิน', holy: 'ศักดิ์สิทธิ์', dark: 'มืด', shadow: 'เงา', poison: 'พิษ', neutral: 'ไม่มีธาตุ' };
  const tipEsc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  // the game's skill window says it this way: an active skill's text gets its damage % (mul × 100 × RO_DMG)
  function skillDescAt(id, l) {
    const N = nc(), S = N?.SKILLS?.[id];
    if (!S?.desc) return '';
    try {
      const txt = typeof S.desc !== 'function' ? S.desc
        : S.active && typeof S.mul === 'function' ? S.desc(l, Math.round(S.mul(l) * 100 * ((N.RO_DMG && N.RO_DMG[id]) || 1))) : S.desc(l);
      return String(txt).replace(/<[^>]+>/g, '');
    } catch { return ''; }
  }
  function skillTipHtml(id, to) {
    const N = nc(), S = N?.SKILLS?.[id], p = gm()?.player;
    if (!S || !p) return '';
    const lv = learnedLv(p, id), max = S.max || 10, kind = N.kindOf ? N.kindOf(S) : (S.active ? 'active' : 'passive');
    const tag = S.ult ? ['อัลติ (ท่าใหญ่)', 'u'] : TIP_KIND[kind] || TIP_KIND.active;
    const at = Math.max(1, to > lv ? to : lv);
    let sp = null, cd = null;
    try { sp = typeof S.sp === 'function' ? S.sp(at) : S.sp; } catch {}
    try { cd = N.skillCdOf ? N.skillCdOf(S, at) : S.cd; } catch {}
    const meta = [TIP_TYPE[S.type], S.element && TIP_EL[S.element] ? `ธาตุ${TIP_EL[S.element]}` : '', sp ? `SP ${sp}` : '', cd ? `คูลดาวน์ ${(+cd).toFixed(1)} วิ` : ''].filter(Boolean).join(', ');
    const lines = [];
    if (lv > 0) lines.push([`Lv ${lv} (ตอนนี้)`, skillDescAt(id, lv)]);
    if (to > lv) lines.push([`Lv ${to} (ตามแผน)`, skillDescAt(id, to)]);
    if (lv > 0 && !(to > lv) && lv < max) lines.push([`Lv ${lv + 1} (ถัดไป)`, skillDescAt(id, lv + 1)]);
    if (!lines.length) lines.push(['Lv 1', skillDescAt(id, 1)]);
    const top = Math.max(lv, to > lv ? to : 0);
    if (top < max && max > 1) lines.push([`Lv ${max} (สูงสุด)`, skillDescAt(id, max)]);
    const req = skillReqText(id);
    return `<h6><span class="kd ${tag[1]}">${tag[0]}</span>${tipEsc(S.name)}<small>Lv ${lv}/${max}</small></h6>
      ${meta ? `<div class="meta">${tipEsc(meta)}</div>` : ''}
      ${lines.map(([h, d]) => `<div class="lvl"><b>${tipEsc(h)}</b>${tipEsc(d || '-')}</div>`).join('')}
      ${req ? `<div class="req">ต้องมี ${tipEsc(req)}</div>` : ''}`;
  }
  function statTipHtml(k, to) {
    const N = nc(), p = gm()?.player, info = N?.STAT_INFO?.[k] || {};
    if (!p?.base) return '';
    const now = p.base[k] | 0, cap = Math.min(80, Math.floor(30 + 0.55 * (p.lv || 1)));
    to = to > now ? to : now;
    const eff = v => Math.min(v, cap) + Math.max(0, v - cap) * 0.4; // above the soft cap a point works at 40%
    const n = x => +x.toFixed(x < 10 ? 2 : 1);
    const parts = String(info.desc || '').split(' · ').filter(t => !/เพดาน/.test(t));
    const items = parts.map(t => {
      const m = t.match(/([\d.]+)(%?)\s*ต่อแต้ม/);
      if (!m) return `<li>${tipEsc(t)}</li>`;
      const per = +m[1], unit = m[2];
      return `<li>${tipEsc(t)}<span class="v">ตอนนี้ +${n(per * eff(now))}${unit}${to > now ? ` → ตามแผน +${n(per * eff(to))}${unit}` : ''}</span></li>`;
    });
    const over = Math.max(0, to - cap);
    return `<h6>${k.toUpperCase()} ${tipEsc(info.th || '')}<small>${now}${to > now ? ` → ${to}` : ''}</small></h6>
      <div class="meta">เพดานตอนนี้ ${cap} (Lv ${p.lv})${over ? `, เกินเพดาน ${over} แต้ม นับ 40%` : ''}</div>
      <ul>${items.join('')}</ul>`;
  }
  // one floating box per window, filled from data-tip-skill / data-tip-stat (+ data-tip-to: the planned level)
  function attachTips(root) {
    const tip = document.createElement('div');
    tip.className = 'tip'; tip.hidden = true;
    root.appendChild(tip);
    let cur = null;
    const place = e => {
      const w = tip.offsetWidth, h = tip.offsetHeight;
      let x = e.clientX + 14, y = e.clientY + 16;
      if (x + w > innerWidth - 8) x = e.clientX - w - 14;
      if (y + h > innerHeight - 8) y = Math.max(8, e.clientY - h - 12);
      tip.style.left = `${Math.max(8, x)}px`; tip.style.top = `${y}px`;
    };
    root.addEventListener('mouseover', e => {
      const el = e.target.closest?.('[data-tip-skill], [data-tip-stat]');
      if (el === cur) return;
      cur = el;
      if (!el) { tip.hidden = true; return; }
      const to = +el.dataset.tipTo || 0;
      const html = el.dataset.tipSkill ? skillTipHtml(el.dataset.tipSkill, to) : statTipHtml(el.dataset.tipStat, to);
      if (!html) { tip.hidden = true; return; }
      tip.innerHTML = html; tip.hidden = false; place(e);
    });
    root.addEventListener('mousemove', e => { if (!tip.hidden) place(e); });
    root.addEventListener('click', () => { cur = null; tip.hidden = true; });
  }

  // the frame both planners share: the game's skill / status window look (#sq)
  const PLANNER_CSS = `
      :host { all:initial; }
      .bg { position:fixed; inset:0; z-index:1000000; display:flex; align-items:center; justify-content:center; padding:16px;
        background:rgba(6,8,28,.55); font:700 16px/1.15 "Baloo 2","Noto Sans Thai",sans-serif; color:#262B46; text-align:left; }
      :host([hidden]) { display:none !important; } [hidden] { display:none !important; }
      .tip { position:fixed; z-index:1000001; max-width:360px; pointer-events:none; padding:9px 11px; background:#1D2B55; color:#EEF2FA;
        box-shadow:0 0 0 1px #0E1838, 0 6px 16px rgba(6,8,28,.45); font:500 11.5px/1.5 "Noto Sans Thai",sans-serif; text-align:left; }
      .tip[hidden] { display:none !important; }
      .tip h6 { display:flex; align-items:center; gap:6px; margin:0 0 4px; font:700 13px "Noto Sans Thai",sans-serif; color:#fff; }
      .tip h6 small { margin-left:auto; font:700 11px "Baloo 2",sans-serif; color:#A9B9DE; white-space:nowrap; }
      .tip .meta { margin-bottom:5px; color:#A9B9DE; font-size:10.5px; }
      .tip .lvl { margin-top:5px; }
      .tip .lvl b { display:block; color:#FFC93C; font:700 10.5px "Noto Sans Thai",sans-serif; }
      .tip .req { margin-top:5px; color:#FF9DAE; font-size:10.5px; }
      .tip ul { margin:4px 0 0; padding:0 0 0 14px; }
      .tip li { margin:2px 0; }
      .tip li .v { display:block; color:#9FE0B0; font:700 10.5px "Noto Sans Thai",sans-serif; }
      .tip .kd { font:700 9px/14px "Noto Sans Thai",sans-serif; padding:0 5px; color:#fff; }
      .tip .kd.a { background:#3F7FD6; } .tip .kd.b { background:#2F9A55; } .tip .kd.p { background:#8C62C9; } .tip .kd.u { background:#D98A12; }
      [data-tip-skill], [data-tip-stat] { cursor:help; }
      img[data-tip-skill] { pointer-events:auto; }
      * { box-sizing:border-box; }
      img { pointer-events:none; flex:none; }
      button { font-family:"Noto Sans Thai",sans-serif; cursor:pointer; }
      button:focus-visible { outline:2px solid #FFC93C; outline-offset:1px; }
      .win { width:100%; height:100%; max-width:1280px; display:flex; flex-direction:column; overflow:hidden; background:#fff;
        box-shadow:0 0 0 2px #1D2B55, 0 8px 22px rgba(8,14,40,.5); }
      .tb { display:flex; align-items:center; gap:8px; height:38px; padding:0 8px 0 13px; flex:none; background:#1D3D8C;
        border-bottom:2px solid #1D2B55; color:#fff; font:700 14.5px "Noto Sans Thai",sans-serif; text-shadow:0 1px 0 rgba(6,14,50,.6); }
      .tb > img { width:22px; height:22px; object-fit:contain; }
      .tb .sub { color:#CFDCF7; font:600 12px "Baloo 2","Noto Sans Thai",sans-serif; text-shadow:none; }
      .tb .pts { margin-left:auto; display:flex; align-items:center; gap:6px; font:600 12px "Noto Sans Thai",sans-serif; color:#CFDCF7; text-shadow:none; }
      .tb .pts b { font:700 13px "Baloo 2",sans-serif; padding:0 7px; line-height:20px; background:#FFC93C; color:#3B2A00; }
      .bt { display:inline-flex; align-items:center; justify-content:center; gap:5px; height:26px; padding:0 11px; border:0;
        background:linear-gradient(#fff,#E4E9F2); box-shadow:inset 0 0 0 1px #A9B4C9; color:#262B46; font-weight:600; font-size:12px; }
      .bt:hover { background:#fff; }
      .bt.pr { background:#FFC93C; color:#3B2A00; box-shadow:inset 0 0 0 1.5px #1D2B55; font-weight:700; }
      .tb .bt { text-shadow:none; }
      .tabs { display:flex; align-items:flex-end; gap:3px; height:33px; padding:0 9px; flex:none; background:#EEF1F6; border-bottom:1px solid #CFD6E3; }
      .tab { display:flex; align-items:center; gap:5px; height:27px; padding:0 12px; border:0; background:#E2E7F0; box-shadow:inset 0 0 0 1px #CFD6E3;
        color:#6B748C; font-weight:600; font-size:12px; }
      .tab b { font:700 10.5px "Baloo 2",sans-serif; padding:0 5px; line-height:14px; background:#DFE5F0; color:#4A5578; }
      .tab.on { background:#fff; color:#262B46; box-shadow:inset 1px 0 0 #CFD6E3, inset -1px 0 0 #CFD6E3, inset 0 2px 0 #2586DC; }
      .tab.on b { background:#2586DC; color:#fff; }
      .tab.later { color:#A86400; }
      .main { flex:1; min-height:0; display:grid; grid-template-columns:minmax(0,1fr) 340px; }
      .list { overflow-y:auto; padding:10px 12px 14px; display:grid; grid-template-columns:repeat(auto-fill,minmax(300px,1fr)); gap:12px 14px; align-content:start; }
      .grp { min-width:0; }
      .ln { display:flex; align-items:center; gap:6px; height:26px; padding:0 8px; background:#F1F4F9; box-shadow:inset 0 0 0 1px #DBE0EA;
        font:700 12px "Noto Sans Thai",sans-serif; position:relative; }
      .ln::after { content:""; position:absolute; left:6px; right:6px; bottom:1px; height:3px; background:var(--el,#DDE2EC); }
      .sk { display:grid; grid-template-columns:30px minmax(0,1fr) auto 62px; grid-template-rows:17px 15px; column-gap:7px; align-items:center;
        height:38px; padding:0 6px; border-top:1px dotted #E3E8F1; }
      .ln + .sk { border-top-color:transparent; }
      .sk.pl { background:#FFF7DA; }
      .sk.nx { background:#E4F3FF; box-shadow:inset 0 0 0 1.5px #6DB7F0; }
      .sk > .ic { grid-row:1/3; width:30px; height:30px; position:relative; }
      .sk > .ic img { width:30px; height:30px; display:block; }
      .sk.lk > .ic img { opacity:.42; }
      .sk > .n { font:600 12px "Noto Sans Thai",sans-serif; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; align-self:end; }
      .sk.lk > .n { color:#7D859C; }
      .sk > .lv { font-size:12.5px; text-align:right; align-self:end; white-space:nowrap; }
      .sk > .lv small { font-size:10px; font-weight:600; color:#8088A0; }
      .sk > .lv .to { color:#C77700; }
      .sk > .q { grid-column:2/4; display:flex; align-items:center; gap:4px; min-width:0; font:500 10px "Noto Sans Thai",sans-serif; color:#A2475C;
        white-space:nowrap; overflow:hidden; text-overflow:ellipsis; align-self:start; }
      .sk > .q.ok { color:#6B748C; }
      .kd { font:700 9px/14px "Noto Sans Thai",sans-serif; padding:0 5px; color:#fff; flex:none; }
      .kd.a { background:#3F7FD6; } .kd.b { background:#2F9A55; } .kd.p { background:#8C62C9; } .kd.u { background:#D98A12; }
      .sk > .pm { grid-row:1/3; grid-column:4; display:flex; gap:3px; }
      .pm button { width:28px; height:24px; padding:0; border:0; color:#fff; font:700 12px "Baloo 2",sans-serif;
        background:linear-gradient(#5DB0F2,#2586DC); box-shadow:inset 0 0 0 1px #1B6FBD; }
      .pm button.m { background:linear-gradient(#fff,#E4E9F2); color:#4A5578; box-shadow:inset 0 0 0 1px #A9B4C9; }
      .pm button:disabled { background:#EEF1F6; box-shadow:inset 0 0 0 1px #D3D9E5; color:#B3BACB; cursor:default; }

      .plan { display:flex; flex-direction:column; min-height:0; border-left:1px solid #CFD6E3; background:#F7F9FC; }
      .ph { padding:9px 12px 7px; border-bottom:1px solid #DBE0EA; font:700 13px "Noto Sans Thai",sans-serif; }
      .ph small { display:block; margin-top:2px; font:500 11px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .ph small b { font:700 12px "Baloo 2",sans-serif; color:#262B46; }
      .ph small b.bad { color:#C7334A; }
      ol { list-style:none; margin:0; padding:4px 0; flex:1; overflow-y:auto; counter-reset:st; }
      ol li { display:grid; grid-template-columns:22px 26px minmax(0,1fr) auto; grid-template-rows:16px 14px; column-gap:6px; align-items:center;
        padding:4px 8px 4px 6px; border-bottom:1px dotted #E3E8F1; counter-increment:st; }
      ol li::before { content:counter(st); grid-row:1/3; text-align:right; font:700 11px "Baloo 2",sans-serif; color:#8088A0; }
      ol li > img { grid-row:1/3; width:26px; height:26px; }
      ol li .n { font:600 12px "Noto Sans Thai",sans-serif; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      ol li .n b { font:700 12.5px "Baloo 2",sans-serif; }
      ol li .s { grid-column:3; font:500 10px "Noto Sans Thai",sans-serif; color:#6B748C; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      ol li.done { opacity:.55; } ol li.done .s { color:#2F9A55; }
      ol li.cur { background:#E4F3FF; box-shadow:inset 3px 0 0 #2586DC; } ol li.cur .s { color:#1B6FBD; }
      ol li.wait .s { color:#A86400; } ol li.bad .s { color:#C7334A; }
      ol li .ac { grid-row:1/3; grid-column:4; display:flex; gap:2px; }
      ol li .ac button { width:22px; height:22px; padding:0; border:0; background:linear-gradient(#fff,#E4E9F2); box-shadow:inset 0 0 0 1px #A9B4C9;
        color:#4A5578; font:700 11px "Baloo 2",sans-serif; }
      ol li .ac button:disabled { opacity:.35; cursor:default; }
      .empty { padding:18px 14px; font:500 12px/1.5 "Noto Sans Thai",sans-serif; color:#6B748C; }
      .pf { display:flex; gap:6px; align-items:center; padding:8px 10px; border-top:1px solid #DBE0EA; background:#fff; }
      .pf .bt { flex:1; }
      @media (max-width:760px) {
        .bg { padding:6px; }
        .main { grid-template-columns:1fr; grid-template-rows:minmax(0,1.3fr) minmax(0,1fr); }
        .plan { border-left:0; border-top:2px solid #CFD6E3; }
        .list { grid-template-columns:1fr; }
      }`;

  const SkillPlanner = (() => {
    const CSS = PLANNER_CSS;
    const KIND = { active: ['แอคทีฟ', 'a'], buff: ['บัฟ', 'b'], passive: ['พาสซีฟ', 'p'] };
    const EL = { fire: '#E2643B', water: '#4AA3DF', wind: '#9AC94B', earth: '#B98A4A', holy: '#E8C34A', dark: '#7B5CB8', poison: '#7DBA4A', neutral: '#C5CCDA' };
    let host = null, root = null, tab = '', timer = 0;
    const N = () => nc() || {}, SK = () => N().SKILLS || {};
    const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const iconOf = k => (N().ASSET_MANIFEST || {})[k]?.src || '';
    const lockSrc = () => iconOf('ui_lock');
    const plan = () => settings.skillPlan || [];
    const save = next => { saveSettings({ ...settings, skillPlan: next }); render(); };

    // the hero's level for `id` after the steps before index `upto` (all steps when upto is undefined)
    function plannedLv(p, id, upto) {
      let lv = learnedLv(p, id);
      plan().slice(0, upto ?? plan().length).forEach(st => { if (st.id === id && st.to > lv) lv = st.to; });
      return lv;
    }
    // the requirement a step at index i would still lack, by the current levels plus the steps before it
    function missingReq(p, id, i) {
      const S = SK()[id];
      if (!S?.req?.length) return null;
      const lack = S.req.filter(([r, l]) => plannedLv(p, r, i) < l);
      if (S.reqAny ? lack.length < S.req.length : !lack.length) return null;
      return S.reqAny ? S.req : lack;
    }
    function pointsNeeded(p) {
      const lv = {};
      let n = 0;
      for (const st of plan()) {
        const cur = lv[st.id] ?? learnedLv(p, st.id);
        if (st.to > cur) { n += st.to - cur; lv[st.id] = st.to; }
      }
      return n;
    }

    // +1: one more level on the plan — merged into the last step when that step is the same skill; anything the
    // skill requires that the plan doesn't reach yet goes in first (the first option of an "either" requirement)
    function addLevel(p, id, next, depth = 0) {
      const S = SK()[id];
      if (!S || depth > 6) return next;
      const target = Math.min((S.max || 10), plannedLvIn(p, id, next) + 1);
      return addTo(p, id, target, next, depth);
    }
    function plannedLvIn(p, id, list) {
      let lv = learnedLv(p, id);
      list.forEach(st => { if (st.id === id && st.to > lv) lv = st.to; });
      return lv;
    }
    function addTo(p, id, target, list, depth) {
      const S = SK()[id];
      if (plannedLvIn(p, id, list) >= target) return list;
      let next = list;
      const reqs = S.req || [];
      const lacking = reqs.filter(([r, l]) => plannedLvIn(p, r, next) < l);
      if (lacking.length && !(S.reqAny && lacking.length < reqs.length)) {
        for (const [r, l] of (S.reqAny ? [lacking[0]] : lacking)) if (SK()[r]) next = addTo(p, r, l, next, depth + 1);
      }
      const last = next[next.length - 1];
      return last && last.id === id ? [...next.slice(0, -1), { id, to: target }] : [...next, { id, to: target }];
    }
    // −1: one level off the last step of that skill (the step goes when it no longer raises anything)
    function removeLevel(p, id) {
      const list = plan();
      const i = list.map(st => st.id).lastIndexOf(id);
      if (i < 0) return list;
      const floor = Math.max(learnedLv(p, id), ...list.slice(0, i).filter(st => st.id === id).map(st => st.to));
      const to = list[i].to - 1;
      return to > floor ? list.map((st, k) => (k === i ? { id, to } : st)) : list.filter((_, k) => k !== i);
    }

    function tabsOf(p) {
      const J = N().JOBS || {}, shared = N().SHARED_SKILLS || [];
      const line = [...(N().jobLine?.(p.job) || [p.job])].reverse();
      if (settings.job && J[settings.job] && !line.includes(settings.job)) line.push(settings.job);
      const out = [{ id: 'shared', name: 'ทั่วไป', skills: shared.filter(id => SK()[id]) }];
      for (const j of line) {
        if (!J[j]) continue;
        out.push({ id: j, name: J[j].name || j, later: j === settings.job && j !== p.job, skills: (J[j].skills || []).filter(id => SK()[id] && !shared.includes(id)) });
      }
      return out.filter(t => t.skills.length);
    }

    function rowHtml(p, id, nextId) {
      const S = SK()[id], lv = learnedLv(p, id), to = plannedLv(p, id), max = S.max || 10;
      let met = true; try { met = N().skillReqMet ? N().skillReqMet(p, id) : true; } catch {}
      const k = KIND[N().kindOf?.(S)] || KIND.active;
      const tag = `<span class="kd ${S.ult ? 'u' : k[1]}">${S.ult ? 'อัลติ' : k[0]}</span>`;
      const reach = skillReachable(p, id);
      const need = !reach ? `ได้เมื่อเป็น${esc(N().JOBS?.[N().skillJob?.(id)]?.name || 'อาชีพถัดไป')}` : !met ? `ต้องมี ${esc(skillReqText(id))}` : '';
      const lockImg = need && lockSrc() ? `<img src="${esc(lockSrc())}" alt="" style="width:9px;height:9px">` : '';
      return `<div class="sk${met && reach ? '' : ' lk'}${to > lv ? ' pl' : ''}${id === nextId ? ' nx' : ''}" data-tip-skill="${esc(id)}" data-tip-to="${to}">
        <span class="ic"><img src="${esc(iconOf(S.icon))}" alt=""></span>
        <span class="n">${esc(S.name)}</span>
        <span class="lv">${lv}${to > lv ? ` <span class="to">→ ${to}</span>` : ''}<small>/${max}</small></span>
        <span class="q${need ? '' : ' ok'}">${tag}${lockImg}${need}</span>
        <span class="pm"><button type="button" class="m" data-act="minus" data-id="${esc(id)}" ${to > lv ? '' : 'disabled'} title="ลดในแผน 1 เลเวล">−1</button><button type="button" data-act="plus" data-id="${esc(id)}" ${to < max ? '' : 'disabled'} title="เพิ่มในแผน 1 เลเวล">+1</button></span>
      </div>`;
    }

    function listHtml(p, t, nextId) {
      const J = N().JOBS?.[t.id], groups = new Map();
      for (const L of J?.lines || []) groups.set(L.id, { name: L.name, el: L.el, ids: [] });
      for (const id of t.skills) {
        const key = groups.has(SK()[id].line) ? SK()[id].line : '_';
        if (!groups.has(key)) groups.set(key, { name: t.id === 'shared' ? 'ทุกอาชีพ' : 'อื่นๆ', ids: [] });
        groups.get(key).ids.push(id);
      }
      return [...groups.values()].filter(g => g.ids.length).map(g =>
        `<div class="grp"><div class="ln" style="--el:${EL[g.el] || '#DDE2EC'}">${esc(g.name)}</div>${g.ids.map(id => rowHtml(p, id, nextId)).join('')}</div>`).join('');
    }

    function stepsHtml(p) {
      const list = plan();
      if (!list.length) return `<div class="empty">ยังไม่มีขั้นตอน กด +1 ที่สกิลทางซ้ายตามลำดับที่อยากให้อัป
        กดสกิลเดิมติดกันจะรวมเป็นขั้นเดียว ถ้าสกิลต้องมีสกิลอื่นก่อน จะเพิ่มขั้นนั้นให้เอง ถ้าไม่มีแผน บอทจะไม่ลงแต้มสกิลให้</div>`;
      const nx = nextPlanStep(p);
      return `<ol>${list.map((st, i) => {
        const S = SK()[st.id];
        if (!S) return `<li class="bad"><span></span><span class="n">${esc(st.id)}</span><span class="s">ไม่พบสกิลนี้ในเกม</span><span class="ac"><button type="button" data-act="del" data-i="${i}" title="ลบ">✕</button></span></li>`;
        const from = Math.max(learnedLv(p, st.id), ...list.slice(0, i).filter(x => x.id === st.id).map(x => x.to));
        const done = learnedLv(p, st.id) >= Math.min(st.to, S.max || 10);
        const lack = missingReq(p, st.id, i);
        const reach = skillReachable(p, st.id);
        let cls = '', note = '';
        if (done) { cls = 'done'; note = 'ทำแล้ว'; }
        else if (lack) { cls = 'bad'; note = `ต้องอัป ${lack.map(([r, l]) => `${SK()[r]?.name || r} Lv ${l}`).join(SK()[st.id].reqAny ? ' หรือ ' : ', ')} ก่อนขั้นนี้`; }
        else if (!reach) { cls = 'wait'; note = `รอเปลี่ยนเป็น${N().JOBS?.[N().skillJob?.(st.id)]?.name || 'อาชีพถัดไป'}`; }
        else if (nx === st) { cls = 'cur'; note = `ขั้นถัดไป (ตอนนี้ Lv ${learnedLv(p, st.id)})`; }
        else note = `ใช้ ${Math.max(0, st.to - from)} แต้ม`;
        return `<li class="${cls}" data-tip-skill="${esc(st.id)}" data-tip-to="${st.to}"><img src="${esc(iconOf(S.icon))}" alt="">
          <span class="n">${esc(S.name)} <b>${from} → ${st.to}</b></span>
          <span class="s">${esc(note)}</span>
          <span class="ac"><button type="button" data-act="up" data-i="${i}" ${i ? '' : 'disabled'} title="เลื่อนขึ้น">▲</button><button type="button" data-act="down" data-i="${i}" ${i < list.length - 1 ? '' : 'disabled'} title="เลื่อนลง">▼</button><button type="button" data-act="del" data-i="${i}" title="ลบขั้นนี้">✕</button></span></li>`;
      }).join('')}</ol>`;
    }

    function render() {
      if (!root || host.hidden) return;
      const p = gm()?.player;
      if (!p || !SK()) return;
      const tabs = tabsOf(p);
      if (!tabs.some(t => t.id === tab)) tab = (tabs.find(t => t.id === p.job) || tabs[0])?.id || '';
      const t = tabs.find(x => x.id === tab);
      const left = N().skillLeft ? N().skillLeft(p) : 0, need = pointsNeeded(p);
      const job = N().JOBS?.[p.job]?.name || p.job;
      const nx = nextPlanStep(p);
      const scroll = root.querySelector('.list')?.scrollTop || 0, scroll2 = root.querySelector('.plan ol')?.scrollTop || 0;
      root.querySelector('.sub').textContent = `${job} Job Lv ${p.jobLv ?? '-'}`;
      root.querySelector('.pts b').textContent = left;
      root.querySelector('.tabs').innerHTML = tabs.map(x =>
        `<button type="button" class="tab${x.id === tab ? ' on' : ''}${x.later ? ' later' : ''}" data-act="tab" data-tab="${esc(x.id)}">${esc(x.name)}${x.later ? ' (ถัดไป)' : ''}<b>${x.skills.length}</b></button>`).join('');
      root.querySelector('.list').innerHTML = t ? listHtml(p, t, nx?.id) : '';
      root.querySelector('.ph').innerHTML = `ลำดับการอัป<small>${plan().length} ขั้น ใช้ทั้งหมด <b class="${need > left ? 'bad' : ''}">${need}</b> แต้ม ตอนนี้มี <b>${left}</b> แต้ม${need > left ? ' (ที่เหลือรอได้แต้มจากการเก็บ Job Lv)' : ''}</small>`;
      root.querySelector('.steps').innerHTML = stepsHtml(p);
      root.querySelector('.list').scrollTop = scroll;
      const ol = root.querySelector('.plan ol'); if (ol) ol.scrollTop = scroll2;
    }

    function build() {
      host = document.createElement('div');
      host.id = 'aq-sk';
      host.hidden = true;
      // a shadow root: the game's own CSS (it has rules for short names like .pm) can't reach in
      root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${CSS}</style>
        <div class="bg"><div class="win" role="dialog" aria-label="วางแผนอัปสกิล">
          <div class="tb"><img src="assets/ic_skills.png" alt="">วางแผนอัปสกิล<span class="sub"></span>
            <span class="pts">แต้มสกิลเหลือ <b>0</b></span><button type="button" class="bt" data-act="close">ปิด</button></div>
          <div class="tabs"></div>
          <div class="main">
            <div class="list"></div>
            <div class="plan"><div class="ph"></div><div class="steps" style="flex:1;min-height:0;display:flex;flex-direction:column"></div>
              <div class="pf"><button type="button" class="bt pr" data-act="advise">แผนแนะนำตามสาย</button><button type="button" class="bt" data-act="clear">ล้างแผน</button></div></div>
          </div>
        </div></div>`;
      document.body.appendChild(host);
      attachTips(root);
      root.addEventListener('click', e => {
        if (e.target.classList?.contains('bg')) return close();
        const b = e.target.closest('[data-act]');
        if (!b) return;
        if (b.dataset.act === 'advise') { close(); return BuildAdvisor.open(); }
        const p = gm()?.player, list = plan(), i = +b.dataset.i;
        if (!p) return;
        switch (b.dataset.act) {
          case 'close': return close();
          case 'tab': tab = b.dataset.tab; return render();
          case 'plus': return save(addLevel(p, b.dataset.id, list));
          case 'minus': return save(removeLevel(p, b.dataset.id));
          case 'up': if (i > 0) { const n = [...list]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; save(n); } return;
          case 'down': if (i < list.length - 1) { const n = [...list]; [n[i + 1], n[i]] = [n[i], n[i + 1]]; save(n); } return;
          case 'del': return save(list.filter((_, k) => k !== i));
          case 'clear': if (list.length && confirm('ล้างแผนอัปสกิลทั้งหมด?')) save([]); return;
        }
      });
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && host && !host.hidden) close(); });
    }
    function open() { if (!root) build(); host.hidden = false; render(); root.querySelector('[data-act="close"]').focus(); }
    function close() { if (host) host.hidden = true; document.getElementById('aq-plan-open')?.focus(); }
    // live levels / points while open, every 2 s
    function tick() { if (root && !host.hidden && Date.now() - timer > 2000) { timer = Date.now(); render(); } }
    return { open, close, tick };
  })();

  function statPlanSummary(p) {
    const plan = settings.statPlan || [];
    if (!plan.length) return 'ยังไม่มีแผน บอทจะไม่ลงแต้มสถานะให้';
    const st = nextStatStep(p);
    if (!st) return `${plan.length} ขั้น ทำครบแล้ว`;
    return `${plan.length} ขั้น ถัดไป: ${st.k.toUpperCase()} ${st.to}` + (statNote ? ` (${statNote})` : '');
  }

  // ─── Stat planner window: same frame as the skill planner, rows like the game's status window (.sr) ───
  const StatPlanner = (() => {
    const CSS = PLANNER_CSS + `
      .info { display:flex; align-items:center; gap:14px; flex-wrap:wrap; min-height:33px; padding:4px 13px; flex:none; background:#EEF1F6;
        border-bottom:1px solid #CFD6E3; font:500 11.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .info b { font:700 13px "Baloo 2",sans-serif; color:#262B46; }
      .info i { display:inline-block; width:2px; height:12px; background:#C7334A; vertical-align:-1px; margin-right:4px; }
      .list.stats { grid-template-columns:1fr; gap:0; padding:6px 12px 14px; }
      .sr { display:grid; grid-template-columns:40px minmax(0,1fr) 92px 128px auto; grid-template-rows:22px 18px; column-gap:10px; align-items:center;
        padding:7px 6px; border-top:1px dotted #E3E8F1; }
      .sr:first-child { border-top-color:transparent; }
      .sr.nx { background:#E4F3FF; box-shadow:inset 0 0 0 1.5px #6DB7F0; }
      .sr.pl { background:#FFF7DA; }
      .sr .key { grid-row:1/3; font:700 15px "Baloo 2",sans-serif; text-align:center; }
      .sr .nm { font:600 12.5px "Noto Sans Thai",sans-serif; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .sr .nm small { margin-left:6px; font-weight:500; font-size:10.5px; color:#6B748C; }
      .sr .v { font-size:15px; text-align:right; white-space:nowrap; }
      .sr .v .to { color:#C77700; } .sr .v small { font-size:10px; color:#8088A0; }
      .sr .cs { font:500 10.5px "Noto Sans Thai",sans-serif; color:#8088A0; white-space:nowrap; }
      .sr .cs.over { color:#C7334A; }
      .sr .pm { grid-row:1/3; grid-column:5; display:flex; gap:3px; }
      .sr .pm button { width:34px; }
      .sr .bar { grid-column:2/5; position:relative; height:8px; background:#E4E9F2; box-shadow:inset 0 0 0 1px #CFD6E3; }
      .sr .bar .c { position:absolute; left:0; top:0; bottom:0; background:#2586DC; }
      .sr .bar .p { position:absolute; top:0; bottom:0; background:#FFC93C; }
      .sr .bar .cap { position:absolute; top:-3px; bottom:-3px; width:2px; background:#C7334A; }
      ol li > .kb { grid-row:1/3; width:26px; height:26px; display:flex; align-items:center; justify-content:center; background:#1D3D8C; color:#fff;
        font:700 10px "Baloo 2",sans-serif; }
      @media (max-width:760px) {
        .sr { grid-template-columns:34px minmax(0,1fr) auto; grid-template-rows:20px 16px 12px 28px; row-gap:2px; }
        .sr .key { grid-row:1/3; }
        .sr .cs { grid-column:2/4; grid-row:2; }
        .sr .bar { grid-column:2/4; grid-row:3; align-self:center; }
        .sr .pm { grid-row:4; grid-column:2/4; justify-self:end; align-self:center; }
        .sr .nm small { display:none; }
      }`;
    const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    let host = null, root = null, timer = 0;
    const N = () => nc() || {};
    const plan = () => settings.statPlan || [];
    const save = next => { saveSettings({ ...settings, statPlan: next }); render(); };
    const base = (p, k) => p.base?.[k] | 0;
    // the soft cap the game names in every stat's text: points above 30 + 0.55 × Lv (80 at most) work at 40%
    const softCap = p => Math.min(80, Math.floor(30 + 0.55 * (p.lv || 1)));
    const costRange = (from, to) => { let n = 0; for (let x = from; x < to; x++) n += statCostOf(x); return n; };
    function plannedIn(p, k, list) { let v = base(p, k); list.forEach(st => { if (st.k === k && st.to > v) v = st.to; }); return v; }
    function add(p, k, n) {
      const list = plan(), target = Math.min(statMax(), plannedIn(p, k, list) + n);
      if (target <= plannedIn(p, k, list)) return list;
      const last = list[list.length - 1];
      return last && last.k === k ? [...list.slice(0, -1), { k, to: target }] : [...list, { k, to: target }];
    }
    function remove(p, k) {
      const list = plan(), i = list.map(st => st.k).lastIndexOf(k);
      if (i < 0) return list;
      const floor = Math.max(base(p, k), ...list.slice(0, i).filter(st => st.k === k).map(st => st.to));
      const to = list[i].to - 1;
      return to > floor ? list.map((st, j) => (j === i ? { k, to } : st)) : list.filter((_, j) => j !== i);
    }
    // the level at which `points` more than what's spent today are all earned (NC.statusPointsAt: points by level)
    function levelFor(p, extra) {
      const at = N().statusPointsAt, left = N().statusLeft ? N().statusLeft(p) : 0;
      if (!at) return null;
      if (extra <= left) return p.lv;
      const total = at(p.lv) - left + extra;
      for (let L = p.lv + 1; L <= 300; L++) if (at(L) >= total) return L;
      return null;
    }

    function rowHtml(p, k, nx) {
      const info = N().STAT_INFO?.[k] || {}, v = base(p, k), to = plannedIn(p, k, plan()), max = statMax(), cap = softCap(p);
      const cost = v < max ? statCostOf(v) : 0;
      const over = Math.max(0, to - cap);
      const cs = over ? `เกินเพดาน ${over} แต้ม (ได้ผล 40%)` : v < max ? `เพิ่ม 1 ใช้ ${cost} แต้ม` : 'สูงสุดแล้ว';
      const pct = x => `${(x / max) * 100}%`;
      return `<div class="sr${to > v ? ' pl' : ''}${nx === k ? ' nx' : ''}" data-tip-stat="${k}" data-tip-to="${to}">
        <span class="key">${k.toUpperCase()}</span>
        <span class="nm">${esc(info.th || k)}<small>${esc((info.desc || '').split(' · ')[0])}</small></span>
        <span class="v">${v}${to > v ? ` <span class="to">→ ${to}</span>` : ''}<small>/${max}</small></span>
        <span class="cs${over ? ' over' : ''}">${esc(cs)}</span>
        <span class="pm"><button type="button" class="m" data-act="minus" data-k="${k}" ${to > v ? '' : 'disabled'} title="ลดในแผน 1">−1</button><button type="button" data-act="add" data-n="1" data-k="${k}" ${to < max ? '' : 'disabled'}>+1</button><button type="button" data-act="add" data-n="5" data-k="${k}" ${to < max ? '' : 'disabled'}>+5</button><button type="button" data-act="add" data-n="10" data-k="${k}" ${to < max ? '' : 'disabled'}>+10</button></span>
        <span class="bar"><span class="c" style="width:${pct(v)}"></span>${to > v ? `<span class="p" style="left:${pct(v)};width:${pct(to - v)}"></span>` : ''}<span class="cap" style="left:${pct(cap)}" title="เพดาน ${cap}"></span></span>
      </div>`;
    }

    function stepsHtml(p) {
      const list = plan();
      if (!list.length) return `<div class="empty">ยังไม่มีขั้นตอน กด +1 / +5 / +10 ที่สถานะทางซ้ายตามลำดับที่อยากให้อัป
        กดสถานะเดิมติดกันจะรวมเป็นขั้นเดียว เส้นแดงบนแถบคือเพดาน แต้มที่เกินเพดานได้ผลแค่ 40% ถ้าไม่มีแผน บอทจะไม่ลงแต้มสถานะให้</div>`;
      const nx = nextStatStep(p), lv = {};
      let cum = 0;
      return `<ol>${list.map((st, i) => {
        const from = lv[st.k] ?? base(p, st.k), cost = st.to > from ? costRange(from, st.to) : 0;
        lv[st.k] = Math.max(from, st.to);
        const done = base(p, st.k) >= Math.min(st.to, statMax());
        if (!done) cum += costRange(Math.max(from, base(p, st.k)), st.to);
        let cls = '', note = '';
        if (done) { cls = 'done'; note = 'ทำแล้ว'; }
        else {
          const L = levelFor(p, cum);
          if (nx === st) cls = 'cur';
          note = `ใช้ ${cost} แต้ม` + (L == null ? '' : L <= p.lv ? (nx === st ? ' ขั้นถัดไป แต้มพอแล้ว' : ' แต้มพอแล้ว') : ` ครบประมาณ Lv ${L}`);
        }
        return `<li class="${cls}" data-tip-stat="${st.k}" data-tip-to="${st.to}"><span class="kb">${st.k.toUpperCase()}</span>
          <span class="n">${esc(N().STAT_INFO?.[st.k]?.th || st.k)} <b>${from} → ${st.to}</b></span>
          <span class="s">${esc(note)}</span>
          <span class="ac"><button type="button" data-act="up" data-i="${i}" ${i ? '' : 'disabled'} title="เลื่อนขึ้น">▲</button><button type="button" data-act="down" data-i="${i}" ${i < list.length - 1 ? '' : 'disabled'} title="เลื่อนลง">▼</button><button type="button" data-act="del" data-i="${i}" title="ลบขั้นนี้">✕</button></span></li>`;
      }).join('')}</ol>`;
    }

    function totalCost(p) {
      const lv = {};
      let n = 0;
      for (const st of plan()) { const from = lv[st.k] ?? base(p, st.k); if (st.to > from) { n += costRange(from, st.to); lv[st.k] = st.to; } }
      return n;
    }

    function render() {
      if (!root || host.hidden) return;
      const p = gm()?.player;
      if (!p?.base) return;
      const left = N().statusLeft ? N().statusLeft(p) : 0, need = totalCost(p), nx = nextStatStep(p)?.k;
      const all = levelFor(p, need);
      const scroll = root.querySelector('.list')?.scrollTop || 0, scroll2 = root.querySelector('.plan ol')?.scrollTop || 0;
      root.querySelector('.sub').textContent = `Lv ${p.lv}`;
      root.querySelector('.pts b').textContent = left;
      root.querySelector('.info').innerHTML = `<span><i></i>เพดานตอนนี้ <b>${softCap(p)}</b> แต้มที่เกินได้ผล 40% (เพดานขึ้นตามเลเวล สูงสุด 80)</span>
        <span>ค่าอัปเพิ่มขึ้นทุก 10 แต้ม เช่น จาก 50 ใช้ <b>${statCostOf(50)}</b> แต้มต่อ 1</span>`;
      root.querySelector('.list').innerHTML = STAT_KEYS.map(k => rowHtml(p, k, nx)).join('');
      root.querySelector('.ph').innerHTML = `ลำดับการอัป<small>${plan().length} ขั้น ใช้ทั้งหมด <b class="${need > left ? 'bad' : ''}">${need}</b> แต้ม ตอนนี้มี <b>${left}</b> แต้ม${need > left && all ? ` ครบทั้งแผนประมาณ Lv <b>${all}</b>` : ''}</small>`;
      root.querySelector('.steps').innerHTML = stepsHtml(p);
      root.querySelector('.list').scrollTop = scroll;
      const ol = root.querySelector('.plan ol'); if (ol) ol.scrollTop = scroll2;
    }

    function build() {
      host = document.createElement('div');
      host.id = 'aq-st';
      host.hidden = true;
      root = host.attachShadow({ mode: 'open' }); // the game's CSS can't reach in
      root.innerHTML = `<style>${CSS}</style>
        <div class="bg"><div class="win" role="dialog" aria-label="วางแผนอัปสถานะ">
          <div class="tb"><img src="assets/ic_status.png" alt="">วางแผนอัปสถานะ<span class="sub"></span>
            <span class="pts">แต้มสถานะเหลือ <b>0</b></span><button type="button" class="bt" data-act="close">ปิด</button></div>
          <div class="info"></div>
          <div class="main">
            <div class="list stats"></div>
            <div class="plan"><div class="ph"></div><div class="steps" style="flex:1;min-height:0;display:flex;flex-direction:column"></div>
              <div class="pf"><button type="button" class="bt pr" data-act="advise">แผนแนะนำตามสาย</button><button type="button" class="bt" data-act="clear">ล้างแผน</button></div></div>
          </div>
        </div></div>`;
      document.body.appendChild(host);
      attachTips(root);
      root.addEventListener('click', e => {
        if (e.target.classList?.contains('bg')) return close();
        const b = e.target.closest('[data-act]');
        if (!b) return;
        if (b.dataset.act === 'advise') { close(); return BuildAdvisor.open(); }
        const p = gm()?.player, list = plan(), i = +b.dataset.i;
        if (!p?.base) return;
        switch (b.dataset.act) {
          case 'close': return close();
          case 'add': return save(add(p, b.dataset.k, +b.dataset.n || 1));
          case 'minus': return save(remove(p, b.dataset.k));
          case 'up': if (i > 0) { const n = [...list]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; save(n); } return;
          case 'down': if (i < list.length - 1) { const n = [...list]; [n[i + 1], n[i]] = [n[i], n[i + 1]]; save(n); } return;
          case 'del': return save(list.filter((_, k) => k !== i));
          case 'clear': if (list.length && confirm('ล้างแผนอัปสถานะทั้งหมด?')) save([]); return;
        }
      });
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && host && !host.hidden) close(); });
    }
    function open() { if (!root) build(); host.hidden = false; render(); root.querySelector('[data-act="close"]').focus(); }
    function close() { if (host) host.hidden = true; document.getElementById('aq-splan-open')?.focus(); }
    function tick() { if (root && !host.hidden && Date.now() - timer > 2000) { timer = Date.now(); render(); } }
    return { open, close, tick };
  })();

  // ─── Job picker: same frame; the pictures are the game's own (NC.drawAvatar in the job's outfit, as its job page) ───
  const JobPicker = (() => {
    const CSS = PLANNER_CSS + `
      .info { display:flex; align-items:center; gap:16px; flex-wrap:wrap; min-height:33px; padding:4px 13px; flex:none; background:#EEF1F6;
        border-bottom:1px solid #CFD6E3; font:500 11.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .info .rq { display:flex; align-items:center; gap:5px; }
      .info .rq b { font:700 13px "Baloo 2",sans-serif; color:#262B46; }
      .info .rq i { width:16px; height:16px; display:inline-flex; align-items:center; justify-content:center; font-style:normal; font-size:11px; color:#fff; background:#C7334A; }
      .info .rq.ok i { background:#2F9A55; }
      .main.job { grid-template-columns:minmax(260px,360px) minmax(0,1fr); }
      .jobs { overflow-y:auto; padding:8px 10px; display:flex; flex-direction:column; gap:6px; border-right:1px solid #CFD6E3; }
      .jr { display:grid; grid-template-columns:44px minmax(0,1fr); grid-template-rows:18px 30px; column-gap:9px; align-items:center; padding:5px 8px;
        border:0; background:#fff; box-shadow:inset 0 0 0 1px #DBE0EA; text-align:left; color:#262B46; }
      .jr:hover { background:#F7F9FC; }
      .jr.on { background:#E4F3FF; box-shadow:inset 0 0 0 1.5px #6DB7F0; }
      .jr canvas { grid-row:1/3; width:44px; height:44px; background:#EEF3FB; box-shadow:inset 0 0 0 1px #DBE0EA; }
      .jr .nm { font:700 13px "Noto Sans Thai",sans-serif; display:flex; gap:6px; align-items:center; }
      .jr .nm em { font:700 9.5px/14px "Noto Sans Thai",sans-serif; font-style:normal; padding:0 5px; background:#FFC93C; color:#3B2A00; }
      .jr .ds { font:500 10.5px/1.35 "Noto Sans Thai",sans-serif; color:#6B748C; overflow:hidden; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; }
      .jr.none { grid-template-rows:auto; } .jr.none .ic0 { width:44px; height:28px; display:flex; align-items:center; justify-content:center; font:700 16px "Baloo 2"; color:#8088A0; }
      .jobs .hd { font:700 12px "Noto Sans Thai",sans-serif; color:#6B748C; margin:4px 2px 0; }
      .det { overflow-y:auto; display:grid; grid-template-columns:minmax(180px,260px) minmax(0,1fr); grid-template-rows:auto 1fr; gap:0; }
      .stage { grid-row:1/3; position:relative; background:linear-gradient(#F1F6FD,#E2EAF6); border-right:1px solid #DBE0EA; min-height:320px; }
      .stage canvas { position:absolute; inset:10px 10px 40px; width:calc(100% - 20px); height:calc(100% - 50px); }
      .stage .tier { position:absolute; left:10px; right:10px; bottom:10px; text-align:center; font:600 11px "Noto Sans Thai",sans-serif; color:#4A5578; }
      .about { padding:12px 16px 16px; }
      .about h3 { margin:0 0 2px; font:700 20px "Noto Sans Thai",sans-serif; }
      .about .grow { font:500 11px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .about .grow b { font:700 13px "Baloo 2",sans-serif; color:#262B46; }
      .about p { margin:10px 0 12px; font:500 12px/1.6 "Noto Sans Thai",sans-serif; color:#3A4160; }
      .about h4 { margin:12px 0 6px; font:700 12px "Noto Sans Thai",sans-serif; color:#262B46; }
      .lines { display:flex; flex-wrap:wrap; gap:4px; }
      .lines span { font:600 11px/22px "Noto Sans Thai",sans-serif; padding:0 8px; background:#F1F4F9; box-shadow:inset 0 0 0 1px #DBE0EA; border-bottom:3px solid var(--el,#DDE2EC); }
      .sks { display:flex; flex-wrap:wrap; gap:4px; }
      .sks img { width:34px; height:34px; background:#F1F4F9; box-shadow:inset 0 0 0 1px #DBE0EA; pointer-events:auto; }
      .kids { display:flex; flex-wrap:wrap; gap:6px; }
      .kid { display:flex; align-items:center; gap:6px; padding:3px 9px 3px 3px; background:#fff; box-shadow:inset 0 0 0 1px #DBE0EA; font:600 11.5px "Noto Sans Thai",sans-serif; }
      .kid canvas { width:34px; height:34px; background:#EEF3FB; }
      .pf .note { flex:2; font:500 11px "Noto Sans Thai",sans-serif; color:#6B748C; }
      @media (max-width:760px) {
        .main.job { display:block; overflow-y:auto; }
        .jobs { overflow:visible; border-right:0; border-bottom:2px solid #CFD6E3; }
        .det { overflow:visible; grid-template-columns:1fr; } .stage { grid-row:auto; min-height:220px; border-right:0; }
      }`;
    const EL = { fire: '#E2643B', water: '#4AA3DF', wind: '#9AC94B', earth: '#B98A4A', holy: '#E8C34A', dark: '#7B5CB8', poison: '#7DBA4A', neutral: '#C5CCDA', multi: '#B07CE0' };
    const TIER = ['เริ่มต้น', 'อาชีพขั้น 1', 'อาชีพขั้น 2', 'อาชีพขั้น 3'];
    const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    let host = null, root = null, pick = '', timer = 0, paintTimers = [];
    const N = () => nc() || {}, J = () => N().JOBS || {};
    const name = id => J()[id]?.name || id;
    const iconOf = k => (N().ASSET_MANIFEST || {})[k]?.src || '';

    // the job's look on the player's own hero (as the game's job page dresses him: NC.CLASSES pieces, his own hair)
    function outfitOf(p, id) {
      const j = J()[id], C = j && (N().CLASSES || []).find(c => c.id === j.cls);
      const eq = { ...(p.equip || {}) };
      if (C?.items) for (const [slot, it] of Object.entries(C.items)) if (slot !== 'hair') eq[slot] = it;
      return eq;
    }
    function paint(cv, p) {
      const eq = outfitOf(p, cv.dataset.job), r = cv.getBoundingClientRect(), d = Math.min(2, window.devicePixelRatio || 1);
      const W = Math.round(r.width * d), H = Math.round(r.height * d);
      if (!W || !H || !N().drawAvatar || !N().headSpot) return;
      if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
      const c = cv.getContext('2d');
      c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, W, H);
      try {
        const hs = N().headSpot(eq);
        if (cv.dataset.pic === 'head') {
          const k = (W * 0.62) / hs.w;
          N().drawAvatar(c, eq, W / 2 - hs.x * k, H * 0.56 - hs.y * k, k, 1, { noWeapon: true });
        } else {
          const tall = Math.max(60, -(hs.y - hs.w * 0.75)), k = Math.min((H * 0.84) / tall, (W * 0.8) / Math.max(30, hs.w * 1.6));
          c.fillStyle = 'rgba(29,43,85,.16)'; c.beginPath(); c.ellipse(W / 2, H * 0.9, 30 * k, 7 * k, 0, 0, Math.PI * 2); c.fill();
          N().drawAvatar(c, eq, W / 2, H * 0.9, k, 1, {});
        }
      } catch {} // an outfit piece still loading: painted again shortly
    }
    // outfit pieces load the first time they're drawn: paint now and a few more times
    function paintAll() {
      paintTimers.forEach(clearTimeout);
      const go = () => { const p = gm()?.player; if (p && root) root.querySelectorAll('canvas[data-job]').forEach(cv => paint(cv, p)); };
      go();
      paintTimers = [300, 900, 2000, 4000].map(ms => setTimeout(go, ms));
    }

    function choices(p) { return (N().nextJobs?.(p) || []).filter(id => id !== p.job && J()[id]); }

    function reqHtml(p, id) {
      const out = [];
      const jm = N().jobMax ? N().jobMax(p) : 50, jl = p.jobLv | 0;
      out.push(`<span class="rq${jl >= jm ? ' ok' : ''}"><i>${jl >= jm ? '✓' : '✕'}</i>Job Lv <b>${jl}/${jm}</b></span>`);
      if (id && J()[id]?.tier === 3) {
        const need = N().CLASS3_BASE_LV || 80;
        out.push(`<span class="rq${p.lv >= need ? ' ok' : ''}"><i>${p.lv >= need ? '✓' : '✕'}</i>Base Lv <b>${p.lv}/${need}</b></span>`);
      }
      out.push(`<span>บอทจะเปลี่ยนให้เองเมื่อครบทุกข้อ</span>`);
      return out.join('');
    }

    function rowHtml(id) {
      const j = J()[id];
      return `<button type="button" class="jr${id === pick ? ' on' : ''}" data-act="pick" data-id="${esc(id)}">
        <canvas data-job="${esc(id)}" data-pic="head"></canvas>
        <span class="nm">${esc(j.name)}${settings.job === id ? '<em>ตั้งไว้</em>' : ''}</span>
        <span class="ds">${esc((j.desc || '').split(' · ')[0])}</span></button>`;
    }

    function detailHtml(p, id) {
      if (!id) return `<div class="about" style="grid-column:1/3"><h3>ไม่เปลี่ยนอาชีพ</h3><p>บอทจะไม่เปลี่ยนอาชีพให้ ถึง Job Lv จะครบแล้วก็ตาม เลือกอาชีพทางซ้ายถ้าอยากให้เปลี่ยนเอง</p></div>`;
      const j = J()[id], shared = N().SHARED_SKILLS || [];
      const kids = Object.keys(J()).filter(k => J()[k].from === id);
      const sks = (j.skills || []).filter(s => N().SKILLS?.[s] && !shared.includes(s));
      return `<div class="stage"><canvas data-job="${esc(id)}" data-pic="body"></canvas><div class="tier">${TIER[j.tier] || ''} ต่อจาก${esc(name(j.from || p.job))}</div></div>
        <div class="about">
          <h3>${esc(j.name)}</h3>
          <div class="grow">ต่อ Job Lv: HP <b>+${j.hp}</b> SP <b>+${j.sp}</b> Job Lv สูงสุด <b>${j.maxJob}</b></div>
          <p>${esc(j.desc || '')}</p>
          ${j.lines?.length ? `<h4>สายสกิล</h4><div class="lines">${j.lines.map(L => `<span style="--el:${EL[L.el] || '#DDE2EC'}">${esc(L.name)}</span>`).join('')}</div>` : ''}
          ${sks.length ? `<h4>สกิล ${sks.length} อย่าง</h4><div class="sks">${sks.map(s => `<img src="${esc(iconOf(N().SKILLS[s].icon))}" alt="${esc(N().SKILLS[s].name)}" data-tip-skill="${esc(s)}">`).join('')}</div>` : ''}
          ${kids.length ? `<h4>ต่อยอดเป็น</h4><div class="kids">${kids.map(k => `<span class="kid"><canvas data-job="${esc(k)}" data-pic="head"></canvas>${esc(name(k))}</span>`).join('')}</div>` : ''}
        </div>`;
    }

    function render() {
      if (!root || host.hidden) return;
      const p = gm()?.player;
      if (!p) return;
      const list = choices(p);
      if (pick && !list.includes(pick)) pick = '';
      root.querySelector('.sub').textContent = `ตอนนี้เป็น${name(p.job)} Job Lv ${p.jobLv ?? '-'}`;
      root.querySelector('.info').innerHTML = reqHtml(p, pick || settings.job);
      root.querySelector('.jobs').innerHTML = list.length
        ? `<div class="hd">อาชีพที่เปลี่ยนต่อจาก${esc(name(p.job))}ได้</div>${list.map(rowHtml).join('')}
           <button type="button" class="jr none${!pick ? ' on' : ''}" data-act="pick" data-id=""><span class="ic0">—</span><span class="nm">ไม่เปลี่ยนอาชีพ${!settings.job ? '<em>ตั้งไว้</em>' : ''}</span></button>`
        : `<div class="empty">${esc(name(p.job))}เป็นอาชีพขั้นสุดท้ายแล้ว ไม่มีอาชีพถัดไปให้เลือก</div>`;
      root.querySelector('.det').innerHTML = list.length ? detailHtml(p, pick) : '';
      const btn = root.querySelector('[data-act="set"]');
      btn.hidden = !list.length;
      btn.disabled = (pick || '') === (settings.job || '');
      btn.textContent = pick ? `ตั้ง${name(pick)}เป็นอาชีพถัดไป` : 'ไม่ต้องเปลี่ยนอาชีพ';
      root.querySelector('.note').textContent = settings.job ? `ตอนนี้ตั้งไว้: ${name(settings.job)}` : 'ตอนนี้ยังไม่ได้ตั้ง';
      paintAll();
    }

    function build() {
      host = document.createElement('div');
      host.id = 'aq-jb';
      host.hidden = true;
      root = host.attachShadow({ mode: 'open' }); // the game's CSS can't reach in
      root.innerHTML = `<style>${CSS}</style>
        <div class="bg"><div class="win" role="dialog" aria-label="เลือกอาชีพถัดไป">
          <div class="tb"><img src="assets/kui/mn_tryjob.png" alt="">เลือกอาชีพถัดไป<span class="sub"></span>
            <span class="pts"></span><button type="button" class="bt" data-act="close">ปิด</button></div>
          <div class="info"></div>
          <div class="main job"><div class="jobs"></div><div class="det"></div></div>
          <div class="pf"><span class="note"></span><button type="button" class="bt pr" data-act="set">ตั้งเป็นอาชีพถัดไป</button></div>
        </div></div>`;
      document.body.appendChild(host);
      attachTips(root);
      root.addEventListener('click', e => {
        if (e.target.classList?.contains('bg')) return close();
        const b = e.target.closest('[data-act]');
        if (!b) return;
        switch (b.dataset.act) {
          case 'close': return close();
          case 'pick': pick = b.dataset.id; return render();
          case 'set': {
            saveSettings({ ...settings, job: pick });
            const sel = document.getElementById('aq-job');
            if (sel) refreshJobSelect(true);
            log(pick ? `ตั้งอาชีพถัดไป: ${name(pick)}` : 'ไม่เปลี่ยนอาชีพ');
            return render();
          }
        }
      });
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && host && !host.hidden) close(); });
    }
    function open() {
      if (!root) build();
      host.hidden = false;
      const p = gm()?.player;
      pick = settings.job || (p ? choices(p)[0] || '' : '');
      render();
      root.querySelector('[data-act="close"]').focus();
    }
    function close() { if (host) host.hidden = true; paintTimers.forEach(clearTimeout); document.getElementById('aq-job-open')?.focus(); }
    // re-render only when the job or the setting changed (repainting the pictures every tick isn't needed)
    let lastKey = '';
    function tick() {
      if (!root || host.hidden || Date.now() - timer < 2000) return;
      timer = Date.now();
      const p = gm()?.player, key = p ? `${p.job}|${p.jobLv}|${p.lv}|${settings.job}` : '';
      if (key !== lastKey) { lastKey = key; render(); }
    }
    return { open, close, tick };
  })();

  // ─── Build advisor: plans made from the game's own data (skill lines, requirements, stat formulas) ───
  // Stat styles per first job (what each stat does: NC.STAT_INFO — STR melee, DEX bow/gun + cast speed, INT magic/heal,
  // AGI attack speed/flee, VIT HP/defence, LUK crit). A line can name the style that suits it.
  const STAT_STYLES = {
    knight: [
      { tiers: [['str', 1], ['agi', 0.6], ['vit', 0.4], ['agi', 1], ['vit', 0.7]], fill: ['vit', 'luk', 'dex'], id: 'dps', name: 'ดาเมจ', w: { str: 3, agi: 2, vit: 1 }, why: 'ตีแรงและตีเร็ว ฟาร์มไว' },
      { tiers: [['vit', 1], ['str', 0.7], ['str', 1], ['agi', 0.4]], fill: ['agi', 'luk'], id: 'tank', name: 'ถึก', w: { vit: 3, str: 2, agi: 1 }, why: 'HP เยอะ ลดดาเมจ ยืนรับมอนหลายตัวได้' },
      { tiers: [['str', 1], ['luk', 0.7], ['agi', 0.5], ['luk', 1], ['agi', 1]], fill: ['vit', 'dex'], id: 'crit', name: 'คริ', w: { str: 2, luk: 2, agi: 1 }, why: 'คริบ่อย ดาเมจคริแรง' },
    ],
    mage: [
      { tiers: [['int', 1], ['dex', 0.6], ['vit', 0.4], ['dex', 1], ['vit', 1]], fill: ['luk', 'agi'], id: 'nuke', name: 'เวทแรง', w: { int: 3, dex: 2, vit: 1 }, why: 'พลังเวทสูง ร่ายเร็วพอประมาณ' },
      { tiers: [['int', 0.8], ['dex', 1], ['int', 1], ['vit', 0.5], ['vit', 1]], fill: ['luk', 'agi'], id: 'cast', name: 'ร่ายไว', w: { int: 2, dex: 3, vit: 1 }, why: 'ร่ายเร็วมาก ยิงเวทได้ถี่' },
      { tiers: [['int', 1], ['vit', 0.7], ['dex', 0.5], ['vit', 1], ['dex', 1]], fill: ['luk', 'agi'], id: 'safe', name: 'อึด', w: { int: 3, vit: 2, dex: 1 }, why: 'HP เยอะขึ้น ตายยากตอนฟาร์มคนเดียว' },
    ],
    archer: [
      { tiers: [['dex', 1], ['agi', 0.6], ['luk', 0.4], ['agi', 1], ['vit', 0.5]], fill: ['luk', 'vit'], id: 'dps', name: 'ยิงแรง', w: { dex: 3, agi: 2, luk: 1 }, why: 'พลังธนูสูง ยิงเร็ว' },
      { tiers: [['dex', 1], ['luk', 0.7], ['agi', 0.5], ['luk', 1], ['agi', 1]], fill: ['vit', 'str'], id: 'crit', name: 'คริ', w: { dex: 2, luk: 2, agi: 1 }, why: 'คริบ่อย ดาเมจคริแรง' },
      { tiers: [['dex', 1], ['vit', 0.6], ['agi', 0.5], ['vit', 1], ['agi', 1]], fill: ['luk', 'str'], id: 'safe', name: 'อึด', w: { dex: 3, vit: 2, agi: 1 }, why: 'HP เยอะขึ้น ยิงไปถอยไปได้นาน' },
    ],
    rogue: [
      { tiers: [['agi', 1], ['str', 0.8], ['luk', 0.4], ['str', 1], ['vit', 0.5]], fill: ['luk', 'vit'], id: 'dps', name: 'ตีไว', w: { agi: 3, str: 2, luk: 1 }, why: 'ตีเร็วมาก หลบเก่ง' },
      { tiers: [['luk', 1], ['agi', 0.8], ['str', 0.5], ['agi', 1], ['str', 1]], fill: ['vit', 'dex'], id: 'crit', name: 'คริ', w: { luk: 3, agi: 2, str: 1 }, why: 'คริบ่อย ติดสถานะ (พิษ) ง่าย' },
      { tiers: [['agi', 1], ['vit', 0.7], ['str', 0.6], ['vit', 1], ['str', 1]], fill: ['luk', 'dex'], id: 'safe', name: 'อึด', w: { agi: 2, str: 2, vit: 2 }, why: 'สมดุล ตายยากขึ้น' },
    ],
    priest: [
      { tiers: [['int', 1], ['vit', 0.7], ['dex', 0.4], ['vit', 1], ['dex', 1]], fill: ['luk', 'agi'], id: 'heal', name: 'ฮีล', w: { int: 3, vit: 2, dex: 1 }, why: 'ฮีลแรง SP เยอะ ตายยาก' },
      { tiers: [['int', 1], ['dex', 0.7], ['vit', 0.4], ['dex', 1], ['vit', 1]], fill: ['luk', 'agi'], id: 'holy', name: 'เวทแสง', w: { int: 3, dex: 2, vit: 1 }, why: 'เวทแสงแรง ร่ายเร็ว' },
      { tiers: [['str', 1], ['vit', 0.7], ['agi', 0.5], ['vit', 1], ['agi', 1]], fill: ['luk', 'int'], id: 'battle', name: 'พระนักสู้', w: { str: 3, vit: 2, agi: 1 }, why: 'ตีด้วยกระบองระยะประชิด' },
    ],
    traveler: [
      { tiers: [['str', 1], ['vit', 0.6], ['agi', 0.5], ['vit', 1], ['agi', 1]], fill: ['luk', 'dex'], id: 'bal', name: 'สมดุล', w: { str: 2, vit: 2, agi: 1 }, why: 'ใช้ได้ก่อนเลือกอาชีพ' },
    ],
  };
  // a line that clearly wants one style (the rest: the first style of the class)
  const LINE_STYLE = { guard: 'tank', berserk: 'dps', heal: 'heal', bless: 'heal', light: 'holy', battle: 'battle', venom: 'crit', rapid: 'dps' };
  // shared passives by style: weapon mastery for hitters, focus for casters, body for the sturdy ones
  const STYLE_PASSIVE = { dps: 'mastery', crit: 'mastery', tank: 'body', battle: 'mastery', nuke: 'mind', cast: 'mind', heal: 'mind', holy: 'mind', safe: 'body', bal: 'body' };
  const LV_MAX = () => nc()?.LV_MAX || 99;

  // the first job of a hero's line (or of the chosen next job when he has none yet)
  function firstJobOf(p) {
    const J = nc()?.JOBS || {};
    let j = p.job;
    if (!J[j] || J[j].tier === 0) j = settings.job && J[settings.job]?.tier === 1 ? settings.job : 'traveler';
    for (let i = 0; i < 4 && J[j]?.tier > 1 && J[j].from; i++) j = J[j].from;
    return STAT_STYLES[j] ? j : 'traveler';
  }

  // Stat plan: the levels from now to LV_MAX played forward with the game's own rules — points per level
  // (NC.statusPointsAt: 48 at Lv 1, then 3 a level and one more every 5), cost per point (NC.statCost: 2 up to 10,
  // then +1 every 10), the soft cap the game and its wiki state (30 + 0.55 × Lv, at most 80; points above it work at
  // 40%). What a player does: keep the main stat AT the cap as it rises, then the next stats in the style's order up to
  // their share of the cap; a point the next priority can't afford yet is kept for it, not spent on something cheaper.
  // Leftovers go to the style's spare stats while they're under the cap (full value), and only then above the cap.
  // Every 5 levels becomes a step of the plan.
  const softCapAt = L => Math.min(80, Math.floor(30 + 0.55 * L));
  function styleTiers(style, hints) {
    const tiers = [...(style.tiers || STAT_KEYS.filter(k => style.w?.[k]).map(k => [k, 1]))];
    // a stat the picked lines' own skills grow with (fire mage: cast speed per VIT) → half the cap right after the main
    for (const k of hints?.keys?.() || []) if (!tiers.slice(0, 2).some(([t]) => t === k)) tiers.splice(1, 0, [k, 0.5]);
    return tiers;
  }
  function simulateStats(p, style, hints) {
    const N = nc(), at = N?.statusPointsAt;
    if (!at || !p?.base) return { steps: [], marks: [], tiers: [] };
    const tiers = styleTiers(style, hints), fill = style.fill || [];
    const order = [...new Set([...tiers.map(([k]) => k), ...fill])];
    const base = { ...p.base }, steps = [], marks = [];
    let pts = N.statusLeft ? N.statusLeft(p) : 0, snap = { ...base };
    const raise = (k, target) => {
      target = Math.min(statMax(), target);
      while (base[k] < target) {
        const cost = statCostOf(base[k]);
        if (cost > pts) return false; // keep the points for this one
        pts -= cost; base[k]++;
      }
      return true;
    };
    for (let L = p.lv; L <= LV_MAX(); L++) {
      if (L > p.lv) pts += at(L) - at(L - 1);
      const cap = softCapAt(L);
      let ok = true;
      for (const [k, share] of tiers) { if (!(ok = raise(k, Math.ceil(share * cap)))) break; }
      if (ok) for (const k of fill) if (!raise(k, cap)) { ok = false; break; }
      if (ok) for (const k of order) if (!raise(k, statMax())) break; // everything at the cap: above it, main first
      if (L % 5 === 0 || L === LV_MAX() || L === p.lv) {
        for (const k of order) if (base[k] > snap[k]) steps.push({ k, to: base[k] });
        snap = { ...base };
        if (L === p.lv || L % 10 === 0 || L === LV_MAX()) marks.push({ lv: L, cap, base: { ...base } });
      }
    }
    return { steps, marks, tiers, order };
  }

  function skillsOfLine(job, line) {
    const N = nc(), SK = N?.SKILLS || {}, shared = N?.SHARED_SKILLS || [];
    const ids = (N?.JOBS?.[job]?.skills || []).filter(id => SK[id] && !shared.includes(id) && SK[id].line === line);
    const depth = (id, d = 0) => d > 6 ? d : Math.max(0, ...(SK[id]?.req || []).map(([r]) => 1 + depth(r, d + 1)));
    return ids.sort((a, b) => depth(a) - depth(b));
  }
  // What a skill is for, from the game's own data (kind, damage type, ultimate flag): what the plan spends on first.
  // Utility (taunt, steal, hide, raise the dead) is only learned when something better needs it.
  const ROLE_SCORE = { ult: 11, attack: 10, passive: 7, buff: 5, shared: 1.5, utility: 0 };
  function skillRole(id) {
    const N = nc(), S = N?.SKILLS?.[id];
    if (!S) return 'utility';
    if ((N.SHARED_SKILLS || []).includes(id)) return 'shared';
    if (S.ult) return 'ult';
    const kind = N.kindOf ? N.kindOf(S) : (S.active ? 'active' : 'passive');
    if (kind === 'active' && (S.type === 'phys' || S.type === 'magic')) return 'attack';
    if (kind === 'passive') return 'passive';
    if (kind === 'buff') return 'buff';
    return 'utility';
  }

  // Skill points per job: what's left now plus the rest of this job's Job Lv; the next job (when picked) its whole run.
  function skillBudgets(p, picks) {
    const N = nc(), J = N?.JOBS || {}, out = [];
    const now = (N?.skillLeft?.(p) ?? 0) + Math.max(0, (J[p.job]?.maxJob || 50) - (p.jobLv || 1));
    const next = settings.job && J[settings.job] && settings.job !== p.job && picks.some(x => x.job === settings.job) ? settings.job : null;
    // a traveler's points carry into his first job (NC.travelerPoints): one budget, spent once he has it
    if (next && !(J[p.job]?.tier > 0)) return [{ job: next, budget: now + (J[next].maxJob || 50) - 1 }];
    out.push({ job: p.job, budget: now });
    if (next) out.push({ job: next, budget: (J[next].maxJob || 50) - 1 });
    return out;
  }

  // The skill plan, one point at a time in the order a player levelling up would spend them: each point goes to the
  // skill worth most right now — role score, less as its level climbs (so points spread: attack to 3–4, a passive,
  // back), the line's first attack skill counted double until Lv 5. Requirements are paid for first. Each job's
  // points are its own budget; whatever doesn't fit is reported, not planned. Skills the chosen lines unlock outside
  // them (an ultimate that needs a heart at 5) are in; the style's shared passive only takes leftovers.
  function planSkills(p, picks, styleId) {
    const N = nc(), SK = N?.SKILLS || {}, J = N?.JOBS || {}, shared = N?.SHARED_SKILLS || [];
    const reached = new Set(N?.jobLine?.(p.job) || [p.job]);
    const jobOfSkill = id => (shared.includes(id) ? null : N?.skillJob?.(id));
    const base = id => {
      const lv = learnedLv(p, id), j = jobOfSkill(id);
      return j && !reached.has(j) ? Math.max(lv, N?.freeSkillLv?.(id) | 0) : lv; // a new job's skills start at their free level
    };
    const lv = {};
    const L = id => lv[id] ?? base(id);
    const max = id => SK[id]?.max || 10;

    // the order lines were picked in counts: the first line's skills weigh more than the second's
    const PICK_W = [1.25, 1, 0.85, 0.75];
    const cand = new Set(), weight = {};
    picks.forEach(({ job, line }, i) => {
      for (const id of skillsOfLine(job, line)) { cand.add(id); weight[id] = Math.max(weight[id] || 0, PICK_W[i] ?? 0.7); }
    });
    for (const job of new Set(picks.map(x => x.job))) {
      const lines = (J[job]?.lines || []).map(l => l.id);
      for (const id of J[job]?.skills || []) {
        const S = SK[id];
        if (!S || shared.includes(id) || cand.has(id) || lines.includes(S.line)) continue;
        const reqs = S.req || [];
        if (reqs.length ? reqs.some(([r]) => cand.has(r)) : S.ult) { cand.add(id); weight[id] = Math.max(...reqs.map(([r]) => weight[r] || 0), 1); }
      }
    }
    const passive = STYLE_PASSIVE[styleId];
    if (passive && SK[passive]) cand.add(passive);
    // the opener: the first picked line's attack skill that needs nothing; a line without one (a guard line) → the next
    let first = null;
    for (const { job, line } of picks) {
      first = skillsOfLine(job, line).find(id => skillRole(id) === 'attack' && !(SK[id].req || []).length);
      if (first) break;
    }

    // the levels a skill's requirements still need, cheapest way (an "either" requirement: its cheapest option)
    const need = (id, allowed, depth = 0) => {
      const S = SK[id];
      if (!S || depth > 6) return null;
      const reqs = S.req || [], lack = reqs.filter(([r, l]) => L(r) < l);
      if (!lack.length || (S.reqAny && lack.length < reqs.length)) return [];
      const opt = ([r, l]) => {
        if (!SK[r] || !allowed(r)) return null;
        const sub = need(r, allowed, depth + 1);
        return sub ? [...sub, [r, l]] : null;
      };
      const cost = steps => steps.reduce((n, [r, l]) => n + Math.max(0, l - L(r)), 0);
      if (S.reqAny) {
        const opts = lack.map(opt).filter(Boolean).sort((a, b) => cost(a) - cost(b));
        return opts[0] || null;
      }
      const all = [];
      for (const q of lack) { const o = opt(q); if (!o) return null; all.push(...o); }
      return all;
    };

    const seq = [], phases = [];
    let carry = 0; // points a job didn't use stay for the next one
    const budgets = skillBudgets(p, picks);
    budgets.forEach((ph, pi) => {
      const line = new Set(N?.jobLine?.(ph.job) || [ph.job]);
      // shared passives only soak up the last job's leftovers; before that, spare points carry on
      const allowed = id => (shared.includes(id) ? pi === budgets.length - 1 : line.has(jobOfSkill(id)));
      let left = ph.budget + carry, used = 0;
      for (;;) {
        let best = null, bestVal = 0;
        for (const id of cand) {
          if (!allowed(id) || L(id) >= max(id)) continue;
          const score = ROLE_SCORE[skillRole(id)] || 0;
          if (!score) continue;
          const pre = need(id, allowed);
          if (!pre) continue;
          const preCost = pre.reduce((n, [r, l]) => n + Math.max(0, l - L(r)), 0);
          if (preCost + 1 > left) continue;
          const boost = id === first && L(id) < 5 ? 2 : 1;
          const val = (score * boost * (weight[id] || 1)) / (1 + 0.12 * L(id)) / (1 + 0.15 * preCost);
          if (val > bestVal) { bestVal = val; best = { id, pre }; }
        }
        if (!best) break;
        for (const [r, l] of best.pre) while (L(r) < l) { lv[r] = L(r) + 1; seq.push(r); left--; used++; }
        lv[best.id] = L(best.id) + 1; seq.push(best.id); left--; used++;
      }
      phases.push({ job: ph.job, budget: ph.budget + carry, used });
      carry = left;
    });
    const list = [], run = {};
    for (const id of seq) {
      run[id] = (run[id] ?? base(id)) + 1;
      const last = list[list.length - 1];
      if (last && last.id === id) last.to = run[id]; else list.push({ id, to: run[id] });
    }
    const dropped = [...cand].filter(id => skillRole(id) !== 'shared' && skillRole(id) !== 'utility' && L(id) < max(id))
      .map(id => ({ id, lv: L(id), max: max(id) }));
    return { list, phases, dropped };
  }
  function buildSkillPlan(p, picks, styleId) { return planSkills(p, picks, styleId).list; }

  // The game's AUTO only uses skills on page 1 of the bar (NC.Auto.barKeys). Planned attack skills, ultimates and buffs
  // the hero has learned go into an empty slot there; a full bar only gives up a slot whose skill isn't in the plan and
  // is worth less — the player's own picks stay. Same calls as the game's skill window: assignSlot, then saveGame.
  function syncHotbar(N, p) {
    if (!N?.assignSlot || !N.hotbarOf || !N.Auto?.barKeys) return;
    const keys = N.Auto.barKeys(p) || [];
    const planned = [...new Set((settings.skillPlan || []).map(st => st.id))];
    // a skill planned only as another planned skill's requirement (kept below its max, e.g. a low heal for the speed
    // buff) is not something AUTO should press: it would spend SP and the basic-hit time on a weak cast
    const planTo = {};
    for (const st of settings.skillPlan || []) planTo[st.id] = Math.max(planTo[st.id] || 0, st.to | 0);
    const prereqOnly = (id) => {
      const S = N.SKILLS?.[id];
      if (!S || planTo[id] >= (S.max || 10)) return false;
      if (planned.some(o => o !== id && (N.SKILLS?.[o]?.req || []).some(r => Array.isArray(r) && r[0] === id && planTo[id] <= (r[1] | 0)))) return true;
      // an attack skill the plan keeps below its max is there for something else (a mage's fireball 7: the fire orb's
      // spell for the auto-cast), not to be pressed by AUTO
      return skillRole(id) === 'attack';
    };
    const want = planned.filter(id => {
      const S = N.SKILLS?.[id];
      if (!S || learnedLv(p, id) < 1 || !['attack', 'ult', 'buff'].includes(skillRole(id)) || prereqOnly(id)) return false;
      try { return (!N.skillSlottable || N.skillSlottable(S)) && (!N.skillUsable || N.skillUsable(p, id)); } catch { return false; }
    }).sort((a, b) => ROLE_SCORE[skillRole(b)] - ROLE_SCORE[skillRole(a)]);
    let changed = false;
    for (const id of want) {
      const hb = N.hotbarOf(p) || {};
      if (keys.some(k => hb[k] === id)) continue;
      let slot = keys.find(k => !hb[k]);
      if (!slot) {
        let worst = null, ws = Infinity;
        for (const k of keys) {
          const cur = hb[k];
          if (!cur || planned.includes(cur)) continue;
          const sc = ROLE_SCORE[skillRole(cur)] ?? 0;
          if (sc < ws) { ws = sc; worst = k; }
        }
        if (worst && ws < ROLE_SCORE[skillRole(id)]) slot = worst;
      }
      if (!slot) continue;
      try { N.assignSlot(p, slot, id); changed = true; } catch { continue; }
      log(`วาง ${N.SKILLS[id].name} ลงแถบสกิลช่อง ${N.Bar?.label?.(slot) || String(slot).toUpperCase()} ให้ AUTO ใช้`);
    }
    if (changed) { try { N.saveGame?.(gm()); } catch {} try { N.HUD?.updateHotbar?.(p); } catch {} }
  }

  // stats a picked line's own skills grow with (their text says "… per VIT 1": e.g. a fire mage's forge heart) → a bit
  // more of those in the stat plan
  function statHints(picks) {
    const N = nc(), SK = N?.SKILLS || {}, out = new Map();
    for (const { job, line } of picks) for (const id of skillsOfLine(job, line)) {
      let d = ''; try { d = String(typeof SK[id].desc === 'function' ? SK[id].desc(SK[id].max || 1) : SK[id].desc || ''); } catch {}
      for (const m of d.matchAll(/(?:ต่อ|per)\s*(STR|AGI|VIT|INT|DEX|LUK)/gi)) out.set(m[1].toLowerCase(), SK[id].name);
    }
    return out; // stat → the skill that asks for it
  }

  function skillPlanCost(p, list) {
    const lv = {};
    let n = 0;
    for (const st of list) { const from = lv[st.id] ?? learnedLv(p, st.id); if (st.to > from) { n += st.to - from; lv[st.id] = st.to; } }
    return n;
  }

  // ─── Ready-made builds (research/บิลด์ทุกอาชีพ.md; the 13 after paladin_holy come from tools/gen_presets.py): the whole line's skill plan and stat plan in one press ───
  // Steps are in order and fill each job's points (1st job 58 with the traveler's 9, 2nd 49, 3rd 49); a step of a job not
  // reached yet waits for the job change (spendByPlan). Stats: the main stat at the soft cap first, the other two after it.
  const statPath = (a, b, c) => [[a, 30], [c, 20], [b, 20], [a, 45], [b, 35], [c, 30], [a, 55], [b, 50], [c, 40], [a, 65], [b, 60],
    [c, 50], [a, 74], [b, 70], [c, 60], [a, 80], [b, 80], [c, 80]].map(([k, to]) => ({ k, to }));
  const BUILD_PRESETS = [
    { id: 'mage_auto', wtypes: ['staff', 'orb'],
      gear: { W: ['matk', 'aspd', 'mpen', 'skill', 'stat:int', 'stat:agi', 'proc', 'spLeech'], D: ['hpPct', 'stat:vit', 'stat:int', 'resRange', 'resMelee', 'spPct'],
        H: ['hpPct', 'stat:int', 'stat:agi', 'spPct'], A: ['aspdAcc', 'stat:int', 'stat:agi', 'spReg', 'hpPct', 'cast'] },
      name: 'จอมเวทร่ายอัตโนมัติ', path: ['mage', 'archmage', 'astral'], weapon: 'คทาหรือออร์บ (คทาโบนัสสกิลสูงกว่า)',
      why: 'ตีปกติแล้วร่ายเวทเอง วนธาตุลม-ไฟจนเกิดปฏิกิริยา · INT → AGI → VIT',
      skills: [['mg_staffmastery', 3], ['mg_autospell', 5], ['thunder', 5], ['mg_stormheart', 5], ['mg_staffmastery', 10], ['mg_autospell', 10],
        ['thunder', 10], ['mg_stormheart', 10], ['fireball', 7], ['mg_sprecovery', 10], ['body', 3],
        ['am_orbwind', 10], ['am_arcaneflux', 10], ['am_orbfire', 10], ['am_doublecast', 10], ['am_convergence', 5], ['am_chainreact', 4],
        ['ax_planets', 10], ['ax_awaken', 5], ['ax_orbs', 10], ['am_chain', 5], ['ax_chain', 10], ['am_chainreact', 5], ['mind', 9]],
      stats: statPath('int', 'agi', 'vit') },
    { id: 'bishop_battle', wtypes: ['staff'],
      gear: { W: ['matk', 'aspd', 'mpen', 'elDmg:holy', 'skill', 'stat:int', 'proc'], D: ['hpPct', 'stat:vit', 'resMelee', 'resRange', 'heal', 'hpReg'],
        H: ['hpPct', 'stat:int', 'stat:vit'], A: ['aspdAcc', 'stat:int', 'hpPct', 'heal', 'spReg'] },
      name: 'พระนักสู้ร่ายแสง (INT)', path: ['priest', 'bishop', 'starsaint'], weapon: 'คทา (ยิงไกล)',
      why: 'ตีปกติแล้วติดลงทัณฑ์กับมือเมตตา คิดจาก MATK · INT → VIT → AGI',
      skills: [['pr_macemastery', 3], ['pr_duple', 10], ['pr_heal', 3], ['pr_macemastery', 5], ['blessing', 5], ['pr_protect', 10], ['pr_agi', 10],
        ['blessing', 10], ['body', 10], ['mind', 2],
        ['bi_battlehymn', 10], ['bi_barrier', 5], ['bi_mercy', 10], ['bi_heal', 10], ['bi_barrier', 10], ['bi_canto', 10],
        ['ss_faith', 10], ['ss_awaken', 5], ['ss_heal', 10], ['bi_sanctuary', 7], ['ss_sanct', 10], ['mind', 10]],
      stats: statPath('int', 'vit', 'agi') },
    { id: 'archer_rapid', wtypes: ['bow'],
      gear: { W: ['atk', 'aspd', 'crit', 'critDmg', 'pen', 'stat:dex', 'stat:agi'], D: ['hpPct', 'stat:vit', 'resMelee', 'resRange', 'flee'],
        H: ['hpPct', 'stat:dex', 'flee'], A: ['aspdAcc', 'stat:dex', 'stat:agi', 'hpPct', 'pdodge'] },
      name: 'นักธนูยิงรัว', path: ['archer', 'ranger', 'moonsniper'], weapon: 'ธนู',
      why: 'ยิงเบิ้ล ยิงเพิ่ม 2–4 ดอก คริยิงซ้ำ · DEX → AGI → VIT',
      skills: [['ar_bowmastery', 10], ['ar_doubleshot', 10], ['ar_owl', 10], ['ar_concentrate', 5], ['shower', 10], ['ar_multishot', 10], ['body', 4],
        ['rg_fearbreeze', 10], ['rg_truesight', 10], ['rg_eagle', 5], ['rg_focus', 5], ['rg_triple', 10], ['body', 10], ['mind', 4],
        ['ms_still', 10], ['ms_awaken', 5], ['ms_triple', 10], ['gale', 5], ['rg_piercer', 10], ['ms_piercer', 10], ['mind', 5]],
      stats: statPath('dex', 'agi', 'vit') },
    { id: 'assassin_crit', wtypes: ['katar', 'dagger'],
      gear: { W: ['atk', 'crit', 'critDmg', 'aspd', 'pen', 'stat:agi', 'stat:str', 'stat:luk', 'leech'], D: ['hpPct', 'flee', 'stat:vit', 'resMelee'],
        H: ['hpPct', 'flee', 'stat:agi'], A: ['aspdAcc', 'stat:agi', 'stat:luk', 'pdodge', 'hpPct'] },
      name: 'นักฆ่าคริมีดคู่', path: ['rogue', 'assassin', 'eclipse'], weapon: 'มีดคู่',
      why: 'ตีเบิ้ล คริฟันซ้ำ คริสะสมความมืด · AGI → STR → VIT',
      skills: [['ro_dagger', 10], ['ro_double', 10], ['ro_vital', 10], ['ro_venomheart', 10], ['body', 10], ['mastery', 8],
        ['as_haste', 10], ['as_lethal', 10], ['as_katar', 5], ['as_twin', 10], ['as_meteor', 10], ['as_edp', 5],
        ['ec_dark', 10], ['ec_awaken', 5], ['ec_twin', 10], ['ec_meteor', 10], ['as_venom', 5], ['mastery', 10], ['mind', 8]],
      stats: statPath('agi', 'str', 'vit') },
    { id: 'puppet_wire', wtypes: ['wire', 'dagger'],
      gear: { W: ['atk', 'skill', 'cdr', 'crit', 'critDmg', 'pen', 'stat:str', 'aspd'], D: ['hpPct', 'stat:vit', 'resMelee', 'resRange', 'hpReg'],
        H: ['hpPct', 'stat:str', 'stat:vit'], A: ['cdr', 'stat:str', 'hpPct', 'aspdAcc', 'acd'] },
      name: 'นักเชิดหุ่นสายด้าย', path: ['rogue', 'puppeteer', 'showmaster'], weapon: 'ด้ายเหล็ก (ขั้นโจรใช้มีดไปก่อน)',
      why: 'ขั้นโจรเก็บเลเวลด้วยสายพิษ · นักเชิดหุ่นขึงด้ายเหล็กเต็มจอ รัดด้ายลากมอนมารวม โรงละครตรึงทั้งวง หุ่นรบตีด้วย · STR สุด DEX 30 แล้ว VIT',
      skills: [['ro_dagger', 3], ['envenom', 10], ['venomdust', 10], ['ro_venomheart', 10], ['shadowstep', 3], ['ro_hide', 1], ['body', 10], ['mastery', 10], ['mind', 1],
        ['pp_edge', 10], ['pp_stretch', 10], ['pp_bind', 5], ['pp_puppet', 5], ['pp_dance', 5], ['pp_theatre', 5], ['pp_bind', 10], ['pp_control', 3], ['pp_guide', 1],
        ['so_stretch', 10], ['so_bind', 10], ['so_acts', 10], ['so_awaken', 5], ['pp_puppet', 10], ['pp_guide', 10]],
      // (the teacher's stats, live 2026: STR to the top, DEX about 30 and no more; the rest to VIT for the hits a close-range weaver takes)
      stats: [['str', 30], ['dex', 30], ['vit', 20], ['str', 45], ['vit', 30], ['str', 55], ['vit', 40], ['str', 65], ['vit', 50], ['str', 74], ['vit', 60],
        ['str', 80], ['vit', 70], ['agi', 40], ['vit', 80], ['dex', 50], ['agi', 60]].map(([k, to]) => ({ k, to })) },
    { id: 'monk_combo', wtypes: ['knuckle', 'qstaff'],
      gear: { W: ['atk', 'aspd', 'crit', 'pen', 'stat:str', 'stat:agi', 'leech'], D: ['hpPct', 'stat:vit', 'resMelee', 'hpReg'],
        H: ['hpPct', 'stat:str', 'stat:vit'], A: ['aspdAcc', 'stat:str', 'stat:agi', 'hpPct', 'lowGuard'] },
      name: 'หมัดคอมโบ', path: ['priest', 'monk', 'meteorfist'], weapon: 'สนับมือ / ไม้พลอง',
      why: 'ตีปกติติดหมัดสามดาว ทุก 20 ฮิตดาวตก · STR → AGI → VIT',
      skills: [['pr_macemastery', 10], ['pr_duple', 10], ['pr_heal', 3], ['pr_agi', 10], ['blessing', 10], ['body', 10], ['mastery', 7],
        ['mo_triple', 10], ['mo_ironfist', 10], ['mo_fury', 5], ['mo_chi', 3], ['mo_palms', 3], ['mo_combo', 10], ['mo_dodge', 9],
        ['mf_combo', 10], ['mf_awaken', 5], ['mf_storm', 10], ['mo_ironbody', 5], ['mo_palms', 10], ['mf_palms', 10], ['mo_dodge', 10], ['mastery', 9]],
      stats: statPath('str', 'agi', 'vit') },
    { id: 'paladin_holy', wtypes: ['sword', 'gsword', 'mace'],
      gear: { W: ['atk', 'aspd', 'crit', 'pen', 'leech', 'stat:str', 'stat:agi', 'elDmg:holy'], D: ['hpPct', 'stat:vit', 'resMelee', 'lowGuard', 'hpReg'],
        H: ['hpPct', 'stat:str', 'stat:vit'], A: ['aspdAcc', 'stat:str', 'hpPct', 'lowGuard'] },
      name: 'พาลาดินดาบศักดิ์สิทธิ์', path: ['knight', 'paladin', 'dawnwarden'], weapon: 'ดาบ',
      why: 'ตีเร็ว ฟันกวาด ดาบแสงสถิต ฮีลตัวเองจากการตี · STR → AGI → VIT',
      skills: [['kn_swordmastery', 10], ['kn_quicken', 10], ['kn_cleave', 10], ['kn_aurablade', 5], ['kn_berserk', 5], ['kn_ironskin', 10], ['body', 8],
        ['pal_holyblade', 10], ['pal_zeal', 10], ['pal_faithblade', 5], ['pal_faith', 10], ['guard', 5], ['pal_aegis', 5], ['pal_strike', 6],
        ['dw_dawn', 10], ['dw_awaken', 5], ['dw_strike', 10], ['pal_strike', 10], ['pal_shieldchain', 10], ['dw_chain', 10], ['body', 9]],
      stats: statPath('str', 'agi', 'vit') },
    { id: 'dk_flame', wtypes: ['lance', 'spear'],
      gear: { W: ['atk', 'skill', 'elDmg:fire', 'pen', 'cdr', 'stat:str', 'crit'], D: ['hpPct', 'stat:vit', 'resMelee', 'resRange', 'hpReg'], H: ['hpPct', 'stat:str', 'stat:vit'], A: ['cdr', 'stat:str', 'hpPct', 'acd'] },
      name: 'อัศวินหอกเพลิงมังกร', path: ['knight', 'dragonknight', 'dragonbound'], weapon: 'หอกยาว',
      why: 'สกิลไฟวงกว้าง ลมหายใจมังกร มังกรคำราม ไวเวิร์นช่วยยิง · STR → VIT → AGI',
      skills: [['magnum', 10], ['kn_pierce', 10], ['guard', 10], ['kn_ironskin', 10], ['mastery', 10], ['body', 8], ['dk_spearmastery', 10], ['dk_thrust', 10], ['dk_breath', 10], ['dk_blood', 5], ['dk_roar', 5], ['dk_wyvern', 9], ['db_ember', 10], ['db_awaken', 5], ['db_thrust', 10], ['db_breath', 10], ['dk_leap', 5], ['db_leap', 9]],
      stats: statPath('str', 'vit', 'agi') },
    { id: 'sm_twin', wtypes: ['dsword'],
      gear: { W: ['atk', 'aspd', 'crit', 'critDmg', 'pen', 'stat:str', 'stat:agi'], D: ['hpPct', 'stat:vit', 'resMelee', 'flee'], H: ['hpPct', 'stat:str', 'stat:agi'], A: ['aspdAcc', 'stat:str', 'stat:agi', 'hpPct'] },
      name: 'นักดาบคู่รอยดาบ', path: ['knight', 'swordmaster', 'starblade'], weapon: 'ดาบคู่',
      why: 'ตีสองมือทิ้งรอยดาบเอง ครบห้ารอยระเบิดเป็นดาว · STR → AGI → VIT',
      skills: [['kn_swordmastery', 10], ['kn_quicken', 10], ['kn_cleave', 10], ['kn_aurablade', 5], ['guard', 5], ['kn_ironskin', 10], ['body', 8], ['sm_twin', 10], ['sm_moondance', 10], ['sm_bladerain', 10], ['sm_thousand', 5], ['sm_eye', 10], ['sm_wave', 1], ['sm_iai', 3], ['sb_stars', 10], ['sb_awaken', 5], ['sb_rain', 10], ['sb_thousand', 10], ['sm_iai', 10], ['sb_iai', 7]],
      stats: statPath('str', 'agi', 'vit') },
    { id: 'bk_axe', wtypes: ['gaxe'],
      gear: { W: ['atk', 'aspd', 'crit', 'pen', 'leech', 'stat:str', 'lowDmg'], D: ['hpPct', 'stat:vit', 'resMelee', 'lowGuard', 'hpReg'], H: ['hpPct', 'stat:str', 'stat:vit'], A: ['aspdAcc', 'stat:str', 'hpPct', 'lowGuard'] },
      name: 'เบอร์เซิร์กเกอร์ขวานยักษ์', path: ['knight', 'berserker', 'bloodmoon'], weapon: 'ขวานยักษ์',
      why: 'เลือดเดือดตีเบิ้ล เก็บโทสะแล้วฟันประหาร ไม่ลงบ้าคลั่ง · STR → VIT → AGI',
      skills: [['kn_swordmastery', 10], ['kn_quicken', 10], ['kn_cleave', 10], ['kn_aurablade', 5], ['guard', 10], ['kn_ironskin', 10], ['body', 3], ['bk_frenzy', 10], ['bk_pact', 5], ['bk_crosscut', 10], ['bk_guillotine', 10], ['bk_warcry', 10], ['bk_roar', 1], ['bk_smash', 3], ['bm_moon', 10], ['bm_awaken', 5], ['bm_cross', 10], ['bm_guillotine', 10], ['bk_smash', 10], ['bm_smash', 7]],
      stats: statPath('str', 'vit', 'agi') },
    { id: 'wl_lantern', wtypes: ['lantern'],
      gear: { W: ['matk', 'aspd', 'mpen', 'skill', 'stat:int', 'stat:agi', 'proc', 'spLeech'], D: ['hpPct', 'stat:vit', 'resMelee', 'resRange', 'spPct'], H: ['hpPct', 'stat:int', 'stat:agi'], A: ['aspdAcc', 'stat:int', 'stat:agi', 'spReg', 'hpPct'] },
      name: 'วอร์ล็อกตะเกียงภูตถาวร', path: ['mage', 'warlock', 'hexlord'], weapon: 'ตะเกียง',
      why: 'ตีปกติติดเผา ดูดเลือดเป็นบาเรีย ภูตตะเกียงอยู่ถาวร · INT → AGI → VIT',
      skills: [['mg_staffmastery', 10], ['mg_autospell', 10], ['fireball', 7], ['mg_fireheart', 10], ['mg_sprecovery', 10], ['body', 10], ['mind', 1], ['wl_swing', 10], ['wl_drain', 10], ['wl_blaze', 5], ['wl_wisps', 3], ['wl_lantern', 10], ['wl_lanternmastery', 5], ['wl_soulfire', 6], ['hx_contagion', 10], ['hx_awaken', 5], ['wl_soulfire', 10], ['hx_soulfire', 10], ['wl_soulburn', 10], ['hx_soulburn', 10]],
      stats: statPath('int', 'agi', 'vit') },
    { id: 'fm_orb', wtypes: ['orb'],
      gear: { W: ['matk', 'aspd', 'elDmg:fire', 'mpen', 'skill', 'stat:int', 'stat:agi'], D: ['hpPct', 'stat:vit', 'resRange', 'resMelee', 'spPct'], H: ['hpPct', 'stat:int', 'stat:agi'], A: ['aspdAcc', 'stat:int', 'cast', 'spReg', 'hpPct'] },
      name: 'จอมเวทไฟลูกไฟตีปกติ', path: ['mage', 'firemage', 'starcore'], weapon: 'ออร์บ',
      why: 'ตีปกติเป็นลูกไฟ ความร้อนเกิน 80 ฟื้นเลือด ระบายเป็นซูเปอร์โนวา · INT → AGI → VIT',
      skills: [['fireball', 10], ['mg_firewall', 5], ['mg_fireheart', 10], ['mg_staffmastery', 10], ['mg_autospell', 10], ['mg_sprecovery', 10], ['body', 3], ['fm_orbfire', 10], ['fm_spread', 10], ['fm_seek', 5], ['fm_gauge', 10], ['fm_vent', 10], ['fm_pillar', 3], ['fm_sea', 1], ['sc_core', 10], ['sc_awaken', 5], ['sc_vent', 10], ['fm_sea', 10], ['sc_sea', 10], ['fm_master', 5]],
      stats: statPath('int', 'agi', 'vit') },
    { id: 'im_bastion', wtypes: ['orb'],
      gear: { W: ['matk', 'elDmg:water', 'mpen', 'skill', 'cast', 'stat:int'], D: ['hpPct', 'stat:vit', 'resMelee', 'resRange', 'hpReg'], H: ['hpPct', 'stat:int', 'stat:vit'], A: ['cast', 'stat:int', 'hpPct', 'spReg', 'cdr'] },
      name: 'จอมเวทน้ำแข็งสายทน', path: ['mage', 'icemage', 'winterlord'], weapon: 'ออร์บ + โล่',
      why: 'ร่ายอัตโนมัติแช่แข็ง เกราะน้ำแข็งฟื้นเอง ทุบน้ำแข็งเป็นลูกโซ่ · INT → VIT → DEX',
      skills: [['frostdiver', 10], ['mg_frostnova', 5], ['mg_iceheart', 10], ['mg_staffmastery', 10], ['mg_autospell', 10], ['mg_sprecovery', 10], ['body', 3], ['im_winter', 10], ['im_armor', 10], ['im_shatter', 10], ['im_zero', 5], ['im_blizzard', 10], ['im_aura', 4], ['wn_statue', 10], ['wn_awaken', 5], ['wn_armor', 10], ['wn_blizzard', 10], ['im_lance', 10], ['wn_lance', 4]],
      stats: statPath('int', 'vit', 'dex') },
    { id: 'wh_wolf', wtypes: ['bow'],
      gear: { W: ['atk', 'aspd', 'crit', 'pen', 'stat:dex', 'skill'], D: ['hpPct', 'stat:vit', 'resMelee', 'resRange', 'flee'], H: ['hpPct', 'stat:dex', 'stat:vit'], A: ['aspdAcc', 'stat:dex', 'hpPct', 'cdr'] },
      name: 'นักล่าคู่หมาป่า', path: ['archer', 'wolfhunter', 'packalpha'], weapon: 'ธนู',
      why: 'หมาป่าถาวรรับดาเมจแทน หมาป่าวิญญาณพุ่งเอง · DEX → VIT → AGI',
      skills: [['ar_bowmastery', 10], ['ar_doubleshot', 10], ['ar_owl', 10], ['ar_concentrate', 5], ['shower', 10], ['ar_multishot', 3], ['body', 10], ['wh_wolf', 10], ['wh_alpha', 5], ['wh_bond', 10], ['wh_howl', 5], ['wh_pack', 5], ['wh_command', 10], ['wh_huntmastery', 4], ['pa_howl', 10], ['pa_awaken', 5], ['pa_command', 10], ['pa_pack', 10], ['wh_huntmastery', 10], ['wh_wolfrush', 8]],
      stats: statPath('dex', 'vit', 'agi') },
    { id: 'bd_song', wtypes: ['instrument'],
      gear: { W: ['atk', 'aspd', 'skill', 'pen', 'stat:dex', 'stat:int', 'spLeech'], D: ['hpPct', 'stat:vit', 'spPct', 'resRange', 'resMelee'], H: ['hpPct', 'stat:dex', 'stat:int', 'spPct'], A: ['spReg', 'aspdAcc', 'stat:dex', 'spCost', 'hpPct'] },
      name: 'นักกวีเพลงค้างโน้ตเด้ง', path: ['archer', 'bard', 'maestro'], weapon: 'เครื่องดนตรี',
      why: 'เปิดสองเพลงค้าง (ฮีลตัวเอง) ตีปกติยิงโน้ตเด้ง วงดนตรีสัตว์ป่ายิงเอง · DEX → INT → VIT',
      skills: [['double', 10], ['ar_owl', 10], ['shower', 10], ['ar_multishot', 10], ['gale', 5], ['body', 10], ['mind', 3], ['bd_tempo', 10], ['bd_warm', 10], ['bd_band', 5], ['bd_note', 10], ['bd_groove', 5], ['bd_noterain', 9], ['mt_band', 10], ['mt_awaken', 5], ['mt_note', 10], ['mt_rain', 10], ['bd_noterain', 10], ['bd_stars', 10], ['mind', 6]],
      stats: statPath('dex', 'int', 'vit') },
    { id: 'gs_pistol', wtypes: ['pistol'],
      gear: { W: ['atk', 'aspd', 'crit', 'critDmg', 'pen', 'stat:dex', 'stat:agi'], D: ['hpPct', 'stat:vit', 'resRange', 'resMelee', 'flee'], H: ['hpPct', 'stat:dex', 'stat:agi'], A: ['aspdAcc', 'stat:dex', 'stat:agi', 'hpPct'] },
      name: 'มือปืนพกรัว', path: ['archer', 'gunslinger', 'outlaw'], weapon: 'ปืนพก',
      why: 'ยิงซ้ำฟรี นัดที่หกคริ ครบ 12 นัดยิงห้าเป้าเอง · DEX → AGI → VIT',
      skills: [['ar_owl', 10], ['ar_concentrate', 5], ['double', 10], ['shower', 10], ['ar_multishot', 10], ['body', 10], ['mastery', 3], ['gs_mastery', 10], ['gs_rapid', 10], ['gs_sixth', 10], ['gs_eye', 5], ['gs_spin', 3], ['gs_special', 10], ['gs_triple', 1], ['ol_deadeye', 10], ['ol_awaken', 5], ['gs_triple', 10], ['ol_triple', 10], ['gs_ricochet', 5], ['ol_ricochet', 10]],
      stats: statPath('dex', 'agi', 'vit') },
    { id: 'sh_huuma', wtypes: ['huuma', 'dagger'],
      gear: { W: ['atk', 'skill', 'cdr', 'pen', 'crit', 'stat:str'], D: ['hpPct', 'stat:vit', 'flee', 'resMelee', 'spPct'], H: ['hpPct', 'stat:str', 'flee'], A: ['cdr', 'stat:str', 'spReg', 'hpPct', 'acd'] },
      name: 'นินจาดาวยักษ์คอมโบ', path: ['rogue', 'shinobi', 'shadowlord'], weapon: 'ดาวยักษ์ (ขั้นโจรใช้มีด)',
      why: 'ซัดดาวยักษ์ต่อกันเป็นคอมโบ ร่างเงาทำซ้ำทุกสกิล · STR → AGI → VIT',
      skills: [['ro_double', 3], ['shadowstep', 10], ['ro_hide', 5], ['ro_venomheart', 10], ['mastery', 10], ['body', 10], ['mind', 10], ['sh_throwing', 10], ['sh_huuma', 10], ['sh_fan', 10], ['sh_ninjamastery', 5], ['sh_windblade', 10], ['sh_kunai', 3], ['sh_katon', 1], ['sl_legion', 10], ['sl_awaken', 5], ['sl_huuma', 10], ['sl_wind', 10], ['sh_katon', 10], ['sl_katon', 5]],
      stats: statPath('str', 'agi', 'vit') },
    { id: 'rp_sickle', wtypes: ['sickle', 'katar', 'dagger'],
      gear: { W: ['atk', 'aspd', 'crit', 'pen', 'leech', 'stat:str', 'stat:agi'], D: ['hpPct', 'stat:vit', 'resMelee', 'flee', 'hpReg'], H: ['hpPct', 'stat:str', 'stat:agi'], A: ['aspdAcc', 'stat:str', 'stat:agi', 'hpPct'] },
      name: 'ยมทูตเคียวคู่', path: ['rogue', 'reaper', 'harvester'], weapon: 'เคียวคู่ (ขั้นโจรใช้มีดคู่)',
      why: 'เก็บวิญญาณ 20 ดวง ATK +60% ตีเร็ว ล้มแล้วฟื้นได้ · STR → AGI → VIT',
      skills: [['ro_double', 10], ['ro_dagger', 10], ['ro_vital', 10], ['ro_venomheart', 10], ['body', 10], ['mastery', 8], ['rp_souls', 10], ['rp_twin', 10], ['rp_return', 10], ['rp_hook', 5], ['rp_shroud', 5], ['rp_death', 5], ['rp_sweep', 4], ['hv_phase', 10], ['hv_awaken', 5], ['hv_return', 10], ['hv_hook', 10], ['rp_sweep', 10], ['hv_sweep', 8]],
      stats: statPath('str', 'agi', 'vit') },
    { id: 'lk_torch', wtypes: ['torch', 'mace'],
      gear: { W: ['matk', 'atk', 'elDmg:holy', 'aspd', 'skill', 'stat:int', 'stat:str'], D: ['hpPct', 'stat:vit', 'resMelee', 'heal', 'hpReg'], H: ['hpPct', 'stat:int', 'stat:str'], A: ['aspdAcc', 'stat:int', 'hpPct', 'heal', 'spReg'] },
      name: 'ผู้จุดตะเกียงคบเพลิง', path: ['priest', 'lightkeeper', 'beacon'], weapon: 'คบเพลิง (ขั้นพระใช้กระบอง)',
      why: 'ยืนในเขตแสงฟื้นเลือด ลำแสงประภาคารหมุนเผาเอง · INT → STR → VIT',
      skills: [['pr_macemastery', 10], ['pr_duple', 10], ['holylight', 3], ['pr_protect', 10], ['blessing', 10], ['pr_heal', 3], ['pr_agi', 10], ['pr_angelus', 2], ['lk_radiance', 10], ['lk_lighthouse', 5], ['lk_torchmastery', 10], ['lk_faith', 10], ['lk_swing', 10], ['lk_plant', 3], ['lk_flash', 1], ['bc_beam', 10], ['bc_awaken', 5], ['bc_swing', 10], ['bc_flash', 10], ['lk_flash', 10], ['lk_wick', 5]],
      stats: statPath('int', 'str', 'vit') },
    { id: 'ws_bell', wtypes: ['bell', 'mace'],
      gear: { W: ['matk', 'aspd', 'mpen', 'skill', 'elDmg:holy', 'stat:int', 'stat:agi'], D: ['hpPct', 'stat:vit', 'resRange', 'resMelee', 'heal'], H: ['hpPct', 'stat:int', 'stat:agi'], A: ['aspdAcc', 'stat:int', 'stat:agi', 'spReg', 'hpPct'] },
      name: 'ผู้เลี้ยงดวงไฟกระดิ่ง', path: ['priest', 'wisp', 'starshepherd'], weapon: 'กระดิ่ง (ขั้นพระใช้กระบอง)',
      why: 'ตีปกติส่งดวงไฟ ดวงไฟยิงเองตามความเร็วโจมตี หลอมเป็นดาวใหญ่ · INT → AGI → VIT',
      skills: [['pr_macemastery', 10], ['pr_duple', 10], ['pr_heal', 10], ['blessing', 10], ['pr_agi', 10], ['pr_protect', 8], ['ws_flock', 10], ['ws_swarm', 10], ['ws_call', 10], ['ws_rush', 10], ['ws_heart', 5], ['ws_swift', 4], ['st_merge', 10], ['st_awaken', 5], ['st_rush', 10], ['ws_mark', 5], ['st_mark', 10], ['ws_swift', 10], ['ws_latch', 3]],
      stats: statPath('int', 'agi', 'vit') },
  ];
  // the presets on this hero's line (a traveler sees them all); the one whose path holds his job first
  function presetsFor(p) {
    const N = nc(), line = (() => { try { return N.jobLine(p.job) || [p.job]; } catch { return [p.job]; } })();
    const first = line[line.length - 1];
    // (a 1st job sees every build that starts from it; from the 2nd job on, only the builds that go through his job)
    const tier = N?.JOBS?.[p.job]?.tier || 0;
    return BUILD_PRESETS.filter(b => p.job === 'traveler' || first === 'traveler' || (tier >= 2 ? b.path.includes(p.job) : b.path[0] === first))
      .filter(b => b.skills.every(([id]) => N?.SKILLS?.[id]));
  }

  const BuildAdvisor = (() => {
    const CSS = PLANNER_CSS + `
      .info { display:flex; align-items:center; gap:14px; flex-wrap:wrap; min-height:33px; padding:4px 13px; flex:none; background:#EEF1F6;
        border-bottom:1px solid #CFD6E3; font:500 11.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .main.adv { grid-template-columns:minmax(0,1.4fr) minmax(0,1fr) 320px; }
      .pre { display:flex; gap:8px; flex-wrap:wrap; align-items:stretch; padding:8px 13px; flex:none; background:#FFFBEF; border-bottom:1px solid #E8D9A8; }
      .pre h5 { width:100%; margin:0; font:700 12px "Noto Sans Thai",sans-serif; color:#7A5B12; }
      .pre h5 small { font:500 11px "Noto Sans Thai",sans-serif; color:#8C7A4E; margin-left:6px; }
      .pb { flex:1 1 220px; max-width:360px; padding:7px 10px; border:0; text-align:left; background:#fff; box-shadow:inset 0 0 0 1px #E3D3A0; color:#262B46; }
      .pb:hover { background:#FFF4D2; }
      .pb b { display:block; font:700 12.5px "Noto Sans Thai",sans-serif; }
      .pb span { display:block; font:500 10.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .col { overflow-y:auto; padding:10px 12px 14px; border-right:1px solid #CFD6E3; min-height:0; }
      .col h4 { margin:2px 0 8px; font:700 13px "Noto Sans Thai",sans-serif; }
      .col h4 small { display:block; font:500 11px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .job { margin:10px 0 4px; font:700 11.5px "Noto Sans Thai",sans-serif; color:#4A5578; }
      .lc { position:relative; display:block; width:100%; margin:0 0 6px; padding:8px 10px 8px 12px; border:0; text-align:left; background:#fff;
        box-shadow:inset 0 0 0 1px #DBE0EA; border-left:4px solid var(--el,#DDE2EC); color:#262B46; }
      .lc:hover { background:#F7F9FC; }
      .lc.on { background:#E4F3FF; box-shadow:inset 0 0 0 1.5px #6DB7F0; }
      .lc .nm { font:700 13px "Noto Sans Thai",sans-serif; }
      .lc .nm small { margin-left:6px; font:500 10.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .lc .ics { display:flex; flex-wrap:wrap; gap:3px; margin-top:5px; }
      .lc .ics img { width:26px; height:26px; background:#F1F4F9; }
      .lc .no { position:absolute; right:8px; top:8px; min-width:20px; height:20px; padding:0 5px; background:#2586DC; color:#fff;
        font:700 12px/20px "Baloo 2",sans-serif; text-align:center; }
      .sc { display:block; width:100%; margin:0 0 8px; padding:9px 11px; border:0; text-align:left; background:#fff; box-shadow:inset 0 0 0 1px #DBE0EA; color:#262B46; }
      .sc:hover { background:#F7F9FC; }
      .sc.on { background:#FFF7DA; box-shadow:inset 0 0 0 1.5px #E0B03A; }
      .sc .nm { display:flex; align-items:center; gap:6px; font:700 14px "Noto Sans Thai",sans-serif; }
      .sc .nm em { font:700 9.5px/15px "Noto Sans Thai",sans-serif; font-style:normal; padding:0 5px; background:#2F9A55; color:#fff; }
      .sc .why { margin:2px 0 6px; font:500 11px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .sc .wb { display:grid; grid-template-columns:34px 1fr; gap:2px 6px; align-items:center; font:700 11px "Baloo 2",sans-serif; }
      .sc .wb i { display:block; height:7px; background:#2586DC; }
      .pv { overflow-y:auto; padding:10px 12px 14px; background:#F7F9FC; }
      .pv h4 { margin:2px 0 6px; font:700 13px "Noto Sans Thai",sans-serif; }
      .pv .row { display:flex; justify-content:space-between; gap:8px; padding:4px 0; border-bottom:1px dotted #E3E8F1; font:500 12px "Noto Sans Thai",sans-serif; }
      .pv .row b { font:700 13px "Baloo 2",sans-serif; }
      .pv .row b.bad { color:#C7334A; }
      .pv table { width:100%; border-collapse:collapse; margin-top:4px; font:700 12px "Baloo 2",sans-serif; text-align:center; }
      .pv th { font:600 10.5px "Noto Sans Thai",sans-serif; color:#6B748C; padding:3px 0; }
      .pv td { padding:3px 0; border-top:1px dotted #E3E8F1; }
      .pv td:first-child { color:#6B748C; }
      .pv .sks { display:flex; flex-wrap:wrap; gap:3px; margin-top:4px; }
      .pv .sks span { position:relative; }
      .pv .sks img { width:28px; height:28px; background:#F1F4F9; }
      .pv .sks b { position:absolute; right:-2px; bottom:-2px; font:700 9px/12px "Baloo 2",sans-serif; padding:0 2px; background:#262B46; color:#fff; }
      .pv .note { margin-top:10px; font:500 11px/1.5 "Noto Sans Thai",sans-serif; color:#6B748C; }
      .pf { flex-wrap:wrap; }
      @media (max-width:900px) {
        .main.adv { display:block; overflow-y:auto; }
        .col, .pv { overflow:visible; border-right:0; border-bottom:2px solid #CFD6E3; }
      }`;
    const EL = { fire: '#E2643B', water: '#4AA3DF', wind: '#9AC94B', earth: '#B98A4A', holy: '#E8C34A', dark: '#7B5CB8', shadow: '#5A4C7A', poison: '#7DBA4A', neutral: '#C5CCDA', multi: '#B07CE0' };
    const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    let host = null, root = null, picks = [], style = '', lastKey = '', timer = 0;
    const N = () => nc() || {}, J = () => N().JOBS || {};
    const iconOf = k => (N().ASSET_MANIFEST || {})[k]?.src || '';

    // the jobs whose lines can be picked: the hero's line so far, then the next job he has chosen
    function jobsOf(p) {
      const line = [...(N().jobLine?.(p.job) || [p.job])].reverse().filter(j => J()[j]?.lines?.length);
      if (settings.job && J()[settings.job]?.lines?.length && !line.includes(settings.job)) line.push(settings.job);
      return line;
    }
    const styles = p => STAT_STYLES[firstJobOf(p)] || STAT_STYLES.traveler;
    function suitedStyle(p) {
      const st = styles(p), first = picks[0];
      const want = first && LINE_STYLE[first.line];
      return (st.find(x => x.id === want) || st[0]).id;
    }

    function linesHtml(p) {
      const jobs = jobsOf(p);
      if (!jobs.length) return `<div class="empty">ยังไม่มีอาชีพ เลือกอาชีพถัดไปก่อน แล้วสายสกิลของอาชีพนั้นจะขึ้นที่นี่</div>`;
      return jobs.map(j => `<div class="job">${esc(J()[j].name)}${j === settings.job && j !== p.job ? ' (อาชีพถัดไปที่ตั้งไว้)' : ''}</div>` +
        J()[j].lines.map(L => {
          const ids = skillsOfLine(j, L.id), i = picks.findIndex(x => x.job === j && x.line === L.id);
          if (!ids.length) return '';
          return `<button type="button" class="lc${i >= 0 ? ' on' : ''}" data-act="line" data-job="${esc(j)}" data-line="${esc(L.id)}" style="--el:${EL[L.el] || '#DDE2EC'}">
            <span class="nm">${esc(L.name)}<small>${ids.length} สกิล${L.auto ? ' ร่าย/ตีอัตโนมัติ' : ''}</small></span>
            <span class="ics">${ids.map(id => `<img src="${esc(iconOf(N().SKILLS[id].icon))}" alt="" data-tip-skill="${esc(id)}">`).join('')}</span>
            ${i >= 0 ? `<span class="no">${i + 1}</span>` : ''}</button>`;
        }).join('')).join('');
    }

    function stylesHtml(p) {
      const suit = suitedStyle(p);
      return styles(p).map(x => {
        const max = Math.max(...Object.values(x.w));
        return `<button type="button" class="sc${x.id === style ? ' on' : ''}" data-act="style" data-style="${x.id}">
          <span class="nm">${esc(x.name)}${x.id === suit && picks.length ? '<em>เข้ากับสายที่เลือก</em>' : ''}</span>
          <div class="why">${esc(x.why)}</div>
          <div class="wb">${STAT_KEYS.filter(k => x.w[k]).sort((a, b) => x.w[b] - x.w[a]).map(k =>
            `<span data-tip-stat="${k}">${k.toUpperCase()}</span><i style="width:${(x.w[k] / max) * 100}%"></i>`).join('')}</div></button>`;
      }).join('');
    }

    function previewHtml(p) {
      const st = styles(p).find(x => x.id === style) || styles(p)[0];
      const plan = planSkills(p, picks, st.id), sk = plan.list;
      const hints = statHints(picks);
      const sim = simulateStats(p, st, hints);
      const keys = sim.order.filter(k => sim.marks.some(m => m.base[k] > (p.base?.[k] ?? 0)));
      const prio = sim.tiers.map(([k, sh]) => `${k.toUpperCase()} ${sh >= 1 ? 'เต็มเพดาน' : `${Math.round(sh * 100)}% ของเพดาน`}`).join(' → ');
      return `<h4>แผนสกิล</h4>
        ${picks.length ? `${plan.phases.map(ph => `<div class="row"><span>แต้ม${esc(J()[ph.job]?.name || ph.job)}</span><b>${ph.used} / ${ph.budget}</b></div>`).join('')}
          <div class="sks">${sk.map(x => `<span data-tip-skill="${esc(x.id)}" data-tip-to="${x.to}"><img src="${esc(iconOf(N().SKILLS[x.id]?.icon))}" alt=""><b>${x.to}</b></span>`).join('')}</div>
          <p class="note">ลงทีละแต้มตามลำดับนี้ (เรียงจากซ้ายไปขวา) สกิลโจมตีกับอัลติมาก่อน แล้วพาสซีฟของสาย บัฟ ส่วนสกิลเสริมอย่างยั่วยุหรือขโมยจะลงเฉพาะที่เป็นเงื่อนไข สกิลโจมตีที่เรียนแล้วบอทจะวางลงแถบสกิลให้ AUTO ใช้</p>
          ${plan.dropped.length ? `<p class="note" style="color:#A2475C">แต้มไม่พอลงเต็ม: ${plan.dropped.map(d => `${esc(N().SKILLS[d.id]?.name)} ${d.lv}/${d.max}`).join(', ')}</p>` : ''}`
        : '<p class="note">เลือกสายสกิลทางซ้ายก่อน เลือกได้หลายสาย สายที่กดก่อนจะได้ก่อน</p>'}
        <h4 style="margin-top:14px">แผนสถานะ: ${esc(st.name)}</h4>
        <p class="note" style="margin-top:0">ลำดับ: ${esc(prio)} แล้วแต้มที่เหลือลง ${esc((st.fill || []).map(k => k.toUpperCase()).join(', '))} จนถึงเพดาน</p>
        <table><tr><th>Lv</th><th>เพดาน</th>${keys.map(k => `<th data-tip-stat="${k}" data-tip-to="${sim.marks[sim.marks.length - 1]?.base[k] || 0}">${k.toUpperCase()}</th>`).join('')}</tr>
          ${sim.marks.map(m => `<tr><td>${m.lv === p.lv ? `${m.lv} ตอนนี้` : m.lv}</td><td>${m.cap}</td>${keys.map(k => `<td style="${m.base[k] > m.cap ? 'color:#C7334A' : m.base[k] === m.cap ? 'color:#2F9A55' : ''}">${m.base[k]}</td>`).join('')}</tr>`).join('')}</table>
        ${hints.size ? `<p class="note">${[...hints].map(([k, sk]) => `สกิล ${esc(sk)} ได้ผลจาก ${k.toUpperCase()}`).join(', ')} จึงเอา ${[...hints.keys()].map(k => k.toUpperCase()).join(', ')} ขึ้นมาเป็นอันดับสอง (ครึ่งเพดาน)</p>` : ''}
        <p class="note">ตัวเลขสีเขียว = เต็มเพดานพอดี สีแดง = เกินเพดาน (แต้มส่วนเกินได้ผล 40%) คิดจากสูตรของเกม: แต้มต่อเลเวล ค่าอัปที่แพงขึ้นทุก 10 แต้ม และเพดาน 30 + 0.55 × เลเวล (ไม่เกิน 80) ถ้าแต้มไม่พอสำหรับลำดับถัดไป จะเก็บแต้มไว้รอ ไม่เอาไปลงตัวอื่น ได้แผน ${sim.steps.length} ขั้น (ทุก 5 เลเวล)</p>`;
    }

    function render(force) {
      if (!root || host.hidden) return;
      const p = gm()?.player;
      if (!p) return;
      if (!styles(p).some(x => x.id === style)) style = suitedStyle(p);
      const key = `${p.job}|${p.lv}|${p.jobLv}|${settings.job}|${picks.map(x => x.job + x.line).join(',')}|${style}`;
      if (!force && key === lastKey) return;
      lastKey = key;
      root.querySelector('.sub').textContent = `${J()[p.job]?.name || p.job} Lv ${p.lv} Job Lv ${p.jobLv ?? '-'}`;
      root.querySelector('.pre').innerHTML = presetsHtml(p);
      root.querySelector('.lines').innerHTML = linesHtml(p);
      root.querySelector('.styles').innerHTML = stylesHtml(p);
      root.querySelector('.pv').innerHTML = previewHtml(p);
      root.querySelector('[data-act="useSkill"]').disabled = !picks.length;
      root.querySelector('[data-act="useBoth"]').disabled = !picks.length;
    }

    function presetsHtml(p) {
      const list = presetsFor(p);
      if (!list.length) return '<h5>บิลด์สำเร็จรูป<small>ยังไม่มีบิลด์สำหรับสายอาชีพนี้</small></h5>';
      return '<h5>บิลด์สำเร็จรูป<small>กดทีเดียวได้ทั้งแผนสกิลและแผนสถานะตลอดสายอาชีพ (อาชีพที่ยังไม่ถึง บอทจะเก็บแต้มรอ)</small></h5>' +
        list.map(b => `<button type="button" class="pb" data-act="preset" data-id="${esc(b.id)}"><b>${esc(b.name)}</b>
          <span>${esc(b.path.map(j => J()[j]?.name || j).join(' → '))} · อาวุธ: ${esc(b.weapon)}</span><span>${esc(b.why)}</span></button>`).join('');
    }
    function applyPreset(id) {
      const p = gm()?.player, b = BUILD_PRESETS.find(x => x.id === id);
      if (!p || !b) return;
      const had = [(settings.skillPlan || []).length ? 'แผนสกิล' : '', (settings.statPlan || []).length ? 'แผนสถานะ' : ''].filter(Boolean);
      if (had.length && !confirm(`แทนที่${had.join('และ')}ที่มีอยู่ด้วยบิลด์ "${b.name}"?`)) return;
      saveSettings({ ...settings, skillPlan: b.skills.map(([sid, to]) => ({ id: sid, to })), statPlan: b.stats.map(x => ({ ...x })) });
      log(`ใช้บิลด์สำเร็จรูป: ${b.name} (สกิล ${b.skills.length} ขั้น · สถานะ ${b.stats.length} ขั้น)`);
      root.querySelector('.done').textContent = `บันทึกบิลด์ "${b.name}" แล้ว · อาวุธที่ควรใช้: ${b.weapon}`;
    }

    function apply(what) {
      const p = gm()?.player;
      if (!p) return;
      const st = styles(p).find(x => x.id === style) || styles(p)[0];
      const next = { ...settings };
      const replacing = [];
      if (what !== 'stat') { next.skillPlan = buildSkillPlan(p, picks, st.id); if ((settings.skillPlan || []).length) replacing.push('แผนสกิล'); }
      if (what !== 'skill') { next.statPlan = simulateStats(p, st, statHints(picks)).steps; if ((settings.statPlan || []).length) replacing.push('แผนสถานะ'); }
      if (replacing.length && !confirm(`แทนที่${replacing.join('และ')}ที่มีอยู่ด้วยแผนแนะนำ?`)) return;
      saveSettings(next);
      const lines = picks.map(x => J()[x.job]?.lines?.find(L => L.id === x.line)?.name).filter(Boolean).join(' + ');
      log(`ใช้แผนแนะนำ: ${what !== 'stat' ? `สกิล ${lines} ` : ''}${what !== 'skill' ? `สถานะ ${st.name}` : ''}`.trim());
      root.querySelector('.done').textContent = 'บันทึกแผนแล้ว เปิดหน้าวางแผนเพื่อดูหรือแก้ทีละขั้นได้';
    }

    function build() {
      host = document.createElement('div');
      host.id = 'aq-bd';
      host.hidden = true;
      root = host.attachShadow({ mode: 'open' }); // the game's CSS can't reach in
      root.innerHTML = `<style>${CSS}</style>
        <div class="bg"><div class="win" role="dialog" aria-label="แนะนำการอัปตามสาย">
          <div class="tb"><img src="assets/bible/ic_rank.png" alt="">แนะนำการอัปตามสาย<span class="sub"></span>
            <span class="pts"></span><button type="button" class="bt" data-act="close">ปิด</button></div>
          <div class="pre"></div>
          <div class="info">หรือเลือกสายสกิลเอง (ได้หลายสาย กดตามลำดับที่อยากอัป) กับสไตล์สถานะ แล้วกดใช้ แผนที่ได้แก้ต่อได้ในหน้าวางแผน</div>
          <div class="main adv">
            <div class="col"><h4>สายสกิล<small>ของอาชีพตอนนี้และอาชีพถัดไปที่ตั้งไว้</small></h4><div class="lines"></div></div>
            <div class="col"><h4>สไตล์สถานะ<small>ตามอาชีพหลัก</small></h4><div class="styles"></div></div>
            <div class="pv"></div>
          </div>
          <div class="pf"><span class="done" style="flex:2;font:500 11px 'Noto Sans Thai',sans-serif;color:#2F9A55"></span>
            <button type="button" class="bt" data-act="useSkill">ใช้กับแผนสกิล</button>
            <button type="button" class="bt" data-act="useStat">ใช้กับแผนสถานะ</button>
            <button type="button" class="bt pr" data-act="useBoth">ใช้ทั้งสองแผน</button></div>
        </div></div>`;
      document.body.appendChild(host);
      attachTips(root);
      root.addEventListener('click', e => {
        if (e.target.classList?.contains('bg')) return close();
        const b = e.target.closest('[data-act]');
        if (!b) return;
        root.querySelector('.done').textContent = '';
        switch (b.dataset.act) {
          case 'close': return close();
          case 'line': {
            const i = picks.findIndex(x => x.job === b.dataset.job && x.line === b.dataset.line);
            const wasSuited = style === suitedStyle(gm().player);
            picks = i >= 0 ? picks.filter((_, k) => k !== i) : [...picks, { job: b.dataset.job, line: b.dataset.line }];
            if (wasSuited) style = suitedStyle(gm().player); // follow the line's style until the player picks one himself
            return render(true);
          }
          case 'style': style = b.dataset.style; return render(true);
          case 'preset': return applyPreset(b.dataset.id);
          case 'useSkill': return apply('skill');
          case 'useStat': return apply('stat');
          case 'useBoth': return apply('both');
        }
      });
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && host && !host.hidden) close(); });
    }
    function open() { if (!root) build(); host.hidden = false; lastKey = ''; render(true); root.querySelector('[data-act="close"]').focus(); }
    function close() { if (host) host.hidden = true; document.getElementById('aq-build-open')?.focus(); }
    function tick() { if (root && !host.hidden && Date.now() - timer > 2000) { timer = Date.now(); render(); } }
    return { open, close, tick };
  })();

  // ─── Hunt window: the wiki's maps and monsters — search, filters, a list or the region map, a map's monsters ───
  const HuntWindow = (() => {
    const CSS = PLANNER_CSS + `
      .tb .wk { margin-left:8px; font:600 11px "Noto Sans Thai",sans-serif; padding:1px 7px; background:#2F9A55; color:#fff; text-shadow:none; }
      .tb .wk.off { background:#A2475C; }
      .bar1, .bar2 { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:7px 12px; flex:none; background:#F3F5FA; border-bottom:1px solid #DBE0EA; }
      .bar2 { padding:5px 12px 7px; background:#FAFBFD; }
      .search { flex:1 1 260px; display:flex; align-items:center; gap:6px; height:32px; padding:0 10px; background:#fff; box-shadow:inset 0 0 0 1.5px #A9B4C9; }
      .search:focus-within { box-shadow:inset 0 0 0 2px #2586DC; }
      .search input { flex:1; border:0; outline:0; font:500 13px "Noto Sans Thai",sans-serif; color:#262B46; background:transparent; }
      .search svg { width:16px; height:16px; flex:none; }
      .grp { display:flex; align-items:center; gap:4px; flex-wrap:wrap; }
      .grp > span { font:600 11px "Noto Sans Thai",sans-serif; color:#6B748C; margin-right:2px; }
      .chip { display:inline-flex; align-items:center; gap:4px; height:26px; padding:0 9px; border:0; background:#fff; box-shadow:inset 0 0 0 1px #CFD6E3;
        color:#4A5578; font:600 11.5px "Noto Sans Thai",sans-serif; border-radius:13px; }
      .chip img { width:16px; height:16px; }
      .chip:hover { box-shadow:inset 0 0 0 1px #6DB7F0; }
      .chip[aria-pressed="true"] { background:#2586DC; color:#fff; box-shadow:none; }
      .num { width:46px; height:26px; border:0; box-shadow:inset 0 0 0 1px #A9B4C9; text-align:center; font:700 12px "Baloo 2",sans-serif; color:#262B46; -moz-appearance:textfield; }
      .num::-webkit-inner-spin-button, .num::-webkit-outer-spin-button { -webkit-appearance:none; margin:0; }
      select.sel { height:26px; border:0; box-shadow:inset 0 0 0 1px #A9B4C9; background:#fff; font:600 11.5px "Noto Sans Thai",sans-serif; color:#262B46; padding:0 6px; }
      .seg { display:inline-flex; box-shadow:inset 0 0 0 1px #A9B4C9; }
      .seg button { height:26px; padding:0 11px; border:0; border-right:1px solid #A9B4C9; background:linear-gradient(#fff,#E4E9F2); color:#4A5578; font-weight:600; font-size:11.5px; }
      .seg button:last-child { border-right:0; }
      .seg button[aria-pressed="true"] { background:#2586DC; color:#fff; }
      .count { margin-left:auto; font:600 11.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .main.hw { grid-template-columns:minmax(0,1fr) 400px; }
      .area { overflow-y:auto; min-height:0; padding:10px 12px 14px; background:#EEF1F6; }
      .cards { display:grid; grid-template-columns:repeat(auto-fill,minmax(300px,1fr)); gap:8px; }
      .mc { position:relative; display:grid; grid-template-columns:auto minmax(0,1fr); gap:10px; align-items:center; padding:10px 12px; border:0; text-align:left;
        background:#fff; box-shadow:0 1px 2px rgba(29,43,85,.12); color:#262B46; border-radius:10px; }
      .mc:hover { box-shadow:0 0 0 1.5px #6DB7F0, 0 3px 8px rgba(29,43,85,.12); }
      .mc.on { box-shadow:0 0 0 2px #2586DC, 0 3px 8px rgba(29,43,85,.15); }
      .mc.fit::before { content:""; position:absolute; left:0; top:10px; bottom:10px; width:4px; border-radius:0 3px 3px 0; background:#2F9A55; }
      .mc.dim { opacity:.6; }
      .faces { display:grid; grid-template-columns:repeat(2,34px); gap:2px; }
      .face { display:block; flex:none; border-radius:8px; background-color:#F1F4F9; }
      .mc .t { display:flex; align-items:baseline; gap:6px; font:700 14px "Noto Sans Thai",sans-serif; min-width:0; }
      .mc .t b { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .mc .t .lv { margin-left:auto; flex:none; font:700 12px "Baloo 2",sans-serif; color:#fff; background:#4A5578; padding:0 7px; border-radius:9px; }
      .mc.fit .t .lv { background:#2F9A55; }
      .tags { display:flex; flex-wrap:wrap; gap:4px; margin-top:3px; }
      .tag { font:600 10px/16px "Noto Sans Thai",sans-serif; padding:0 6px; border-radius:8px; background:#EEF1F6; color:#4A5578; white-space:nowrap; }
      .tag.dg { background:#EFE6FA; color:#6B3FA8; } .tag.boss { background:#FDEBD2; color:#A86400; } .tag.adv { background:#E2F5E8; color:#1E7A3D; }
      .tag.tg { background:#2586DC; color:#fff; } .tag.sk { background:#FBE3E8; color:#A2475C; } .tag.set { background:#FFC93C; color:#3B2A00; }
      .els { display:flex; gap:3px; margin-top:5px; align-items:center; }
      .els img { width:18px; height:18px; }
      .rate { display:flex; align-items:center; gap:6px; margin-top:5px; font:600 10.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .rate i { flex:1; height:6px; border-radius:3px; background:#E4E9F2; overflow:hidden; }
      .rate i b { display:block; height:100%; background:linear-gradient(90deg,#FFC93C,#E0802E); border-radius:3px; }
      .wmap { position:relative; width:100%; max-width:1100px; margin:0 auto; border-radius:12px; overflow:hidden; box-shadow:0 2px 10px rgba(29,43,85,.2); }
      .wmap img.bgm { display:block; width:100%; height:auto; pointer-events:none; }
      .pin { position:absolute; transform:translate(-50%,-50%); width:16px; height:16px; padding:0; border:2px solid #fff; border-radius:50%; background:#8088A0;
        box-shadow:0 1px 4px rgba(0,0,0,.45); }
      .pin.fit { background:#2F9A55; width:20px; height:20px; }
      .pin.on { background:#2586DC; width:24px; height:24px; z-index:2; }
      .pin.tgt::after { content:""; position:absolute; inset:-7px; border:2px solid #FFC93C; border-radius:50%; }
      .pin.dim { opacity:.35; }
      .pin .lb { position:absolute; left:50%; bottom:calc(100% + 5px); transform:translateX(-50%); white-space:nowrap; padding:2px 7px; border-radius:6px;
        background:rgba(29,43,85,.92); color:#fff; font:600 11px "Noto Sans Thai",sans-serif; pointer-events:none; display:none; }
      .pin:hover .lb, .pin.on .lb { display:block; }
      .rtabs { display:flex; gap:6px; flex-wrap:wrap; margin:0 auto 10px; max-width:1100px; }
      .side { display:flex; flex-direction:column; min-height:0; border-left:1px solid #CFD6E3; background:#fff; }
      .stabs { display:flex; flex:none; border-bottom:1px solid #DBE0EA; }
      .stabs button { flex:1; height:36px; border:0; background:#F3F5FA; color:#6B748C; font:700 12.5px "Noto Sans Thai",sans-serif; box-shadow:inset 0 -1px 0 #DBE0EA; }
      .stabs button[aria-selected="true"] { background:#fff; color:#262B46; box-shadow:inset 0 -3px 0 #2586DC; }
      .sbody { flex:1; overflow-y:auto; min-height:0; }
      .det { padding:12px 14px 16px; }
      .det h3 { margin:0; font:700 18px "Noto Sans Thai",sans-serif; }
      .det .sub3 { margin:2px 0 8px; font:500 11.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .tiles { display:grid; grid-template-columns:repeat(3,1fr); gap:6px; margin:10px 0; }
      .tile { padding:7px 8px; border-radius:8px; background:#F3F5FA; }
      .tile b { display:block; font:700 16px "Baloo 2",sans-serif; color:#262B46; }
      .tile span { font:500 10.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .tile.good { background:#E2F5E8; } .tile.good b { color:#1E7A3D; }
      .mons { display:flex; flex-direction:column; gap:6px; margin-top:6px; }
      .mon { display:grid; grid-template-columns:56px minmax(0,1fr); gap:9px; padding:7px; border-radius:10px; background:#F7F9FC; box-shadow:inset 0 0 0 1px #E3E8F1; }
      .mon.boss { background:#FFF7E8; box-shadow:inset 0 0 0 1px #F1D9A6; }
      .mon .nm { display:flex; align-items:center; gap:5px; font:700 13px "Noto Sans Thai",sans-serif; }
      .mon .nm small { margin-left:auto; font:700 11.5px "Baloo 2",sans-serif; color:#4A5578; }
      .mon .at { display:flex; flex-wrap:wrap; gap:4px; margin-top:3px; }
      .mon .at span { display:inline-flex; align-items:center; gap:3px; font:600 10.5px/18px "Noto Sans Thai",sans-serif; padding:0 6px; border-radius:9px; background:#fff; box-shadow:inset 0 0 0 1px #E3E8F1; color:#4A5578; }
      .mon .at img { width:14px; height:14px; }
      .mon .at span.adv { background:#E2F5E8; box-shadow:none; color:#1E7A3D; }
      .mon .ns { display:flex; gap:10px; margin-top:4px; font:500 10.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .mon .ns b { font:700 11.5px "Baloo 2",sans-serif; color:#262B46; }
      .mon .dr { margin-top:3px; font:500 10.5px "Noto Sans Thai",sans-serif; color:#8088A0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .acts { display:flex; gap:6px; margin-top:12px; }
      .acts .bt { flex:1; height:32px; }
      .hint2 { margin:8px 0 0; font:500 11px/1.5 "Noto Sans Thai",sans-serif; color:#6B748C; }
      .set section { padding:12px 14px; border-bottom:1px solid #E3E8F1; }
      .set h4 { margin:0 0 8px; font:700 13px "Noto Sans Thai",sans-serif; }
      .set .r { display:flex; align-items:center; justify-content:space-between; gap:8px; min-height:32px; font:500 12px "Noto Sans Thai",sans-serif; }
      .step { display:flex; align-items:center; }
      .step button { width:26px; height:26px; padding:0; border:0; background:linear-gradient(#fff,#E4E9F2); box-shadow:inset 0 0 0 1px #A9B4C9; color:#4A5578; font:700 13px "Baloo 2",sans-serif; }
      .step b { min-width:52px; height:26px; line-height:26px; text-align:center; font:700 13px "Baloo 2",sans-serif; box-shadow:inset 0 0 0 1px #A9B4C9; background:#fff; }
      .empty2 { padding:30px 10px; text-align:center; font:500 12.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      @media (max-width:900px) {
        .main.hw { display:block; overflow-y:auto; }
        .area, .sbody { overflow:visible; }
        .side { border-left:0; border-top:2px solid #CFD6E3; }
      }`;
    const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const UI_KEY = 'aq-hunt-ui';
    const blankUi = () => ({ view: 'list', region: '', q: '', lvMin: '', lvMax: '', els: [], races: [], arms: [], fit: false, kind: 'all', sort: 'fit', sel: '', tab: 'detail' });
    let ui = (() => { try { return { ...blankUi(), ...(JSON.parse(lsGet(UI_KEY) || '{}')) }; } catch { return blankUi(); } })();
    let host = null, root = null, timer = 0, lastKey = '', typing = 0;
    const N = () => nc() || {};
    const saveUi = () => lsSet(UI_KEY, JSON.stringify({ ...ui, q: ui.q }));
    const setHunt = patch => { saveSettings({ ...settings, ...patch }); huntHome = null; huntTravel = null; huntRangeKey = ''; render(true); };
    const elIcon = el => `/wiki/assets/el/${el || 'neutral'}.webp`;
    const armIcon = a => `/wiki/assets/s2/arm_${a}.webp`;
    const elName = el => WIKI?.elements?.[el] || el;
    const raceName = r => WIKI?.races?.[r] || r;

    // a monster's face out of the wiki's sheet (every monster is on it); its own picture when the sheet lacks it
    function face(id, size) {
      const i = WFACE.get(id), M = WIKI?.atlas?.meta?.mons;
      if (i == null || !M) return `<img class="face" src="/wiki/assets/m/${esc(id)}.webp" alt="" style="width:${size}px;height:${size}px;object-fit:contain">`;
      const rows = Math.ceil(M.n / M.cols), v = String(WIKI.at || '').replace(/\D/g, '');
      return `<i class="face" style="width:${size}px;height:${size}px;background:url(/wiki/data/wiki_mons.webp?v=${v}) ${-(i % M.cols) * size}px ${-Math.floor(i / M.cols) * size}px/${M.cols * size}px ${rows * size}px no-repeat"></i>`;
    }

    // every map the bot can go to, with the wiki's numbers
    function allMaps() {
      const out = [];
      for (const id of Object.keys(N().MAPS || {})) {
        if (id === 'camp' || id === 'homefarm' || /^(tower_|root_|pvp_)/.test(id)) continue;
        const L = mapLevelInfo(id);
        if (L) out.push(L);
      }
      return out;
    }
    function filtered(p) {
      const fit = new Set(huntCandidates(p).map(c => c.id)), q = ui.q.trim().toLowerCase();
      const lvMin = parseInt(ui.lvMin), lvMax = parseInt(ui.lvMax), dmg = myDamageType(p);
      let list = allMaps().map(L => ({ ...L, fit: fit.has(L.id), adv: armorAdvantage(L, dmg) }));
      list = list.filter(L =>
        (!q || (L.text || L.name.toLowerCase()).includes(q)) &&
        (!ui.region || L.region === ui.region) &&
        (ui.kind === 'all' || (ui.kind === 'dungeon') === !!L.dungeon) &&
        (!ui.fit || L.fit) &&
        (isNaN(lvMin) || L.hi >= lvMin) && (isNaN(lvMax) || L.lo <= lvMax) &&
        (!ui.els.length || ui.els.some(e => L.elCount?.[e])) &&
        (!ui.races.length || ui.races.some(r => L.raceCount?.[r])) &&
        (!ui.arms.length || ui.arms.some(a => L.armCount?.[a])));
      const cand = huntCandidates(p), rank = new Map(cand.map((c, i) => [c.id, i]));
      const by = {
        fit: (a, b) => (rank.has(a.id) ? rank.get(a.id) : 999) - (rank.has(b.id) ? rank.get(b.id) : 999) || Math.abs(a.mid - p.lv) - Math.abs(b.mid - p.lv),
        exp: (a, b) => (b.expRate || 0) - (a.expRate || 0), lv: (a, b) => a.mid - b.mid, name: (a, b) => a.name.localeCompare(b.name, 'th'),
      };
      return list.sort(by[ui.sort] || by.fit);
    }

    function card(L, target, best) {
      const sp = (L.species || []).filter(x => !x.boss).slice(0, 4);
      const els = Object.keys(L.elCount || {});
      const skip = Math.ceil(((huntSkip.get(L.id) || 0) - Date.now()) / 60000);
      return `<button type="button" class="mc${L.fit ? ' fit' : ''}${ui.sel === L.id ? ' on' : ''}${skip > 0 ? ' dim' : ''}" data-act="sel" data-id="${esc(L.id)}">
        <span class="faces">${sp.length ? sp.map(x => face(x.id, 34)).join('') : ''}</span>
        <span><span class="t"><b>${esc(L.name)}</b><span class="lv">Lv ${L.lo}–${L.hi}</span></span>
          <span class="tags">${target === L.id ? '<span class="tag tg">เป้าหมายตอนนี้</span>' : ''}${settings.hunt.map === L.id ? '<span class="tag set">ล็อกไว้</span>' : ''}${L.dungeon ? '<span class="tag dg">ดันเจี้ยน</span>' : ''}${L.bosses?.length ? '<span class="tag boss">มีบอส</span>' : ''}${L.adv >= 0.5 ? '<span class="tag adv">อาวุธได้เปรียบ</span>' : ''}${skip > 0 ? `<span class="tag sk">ข้ามอีก ${skip} นาที</span>` : ''}</span>
          ${els.length ? `<span class="els">${els.map(e => `<img src="${elIcon(e)}" alt="" title="${esc(elName(e))}">`).join('')}<span style="margin-left:4px;font:500 10.5px 'Noto Sans Thai';color:#6B748C">${Object.keys(L.raceCount || {}).map(raceName).join(', ')}</span></span>` : ''}
          ${L.expRate ? `<span class="rate">EXP/HP<i><b style="width:${Math.min(100, (L.expRate / best) * 100)}%"></b></i>${L.expRate.toFixed(1)}</span>` : ''}</span>
      </button>`;
    }

    function mapView(list, target) {
      const regions = WIKI?.regions || [];
      if (!regions.length) return '<div class="empty2">มุมมองแผนที่ใช้ข้อมูลจากวิกิ ยังโหลดไม่ได้</div>';
      const reg = ui.region || regions[0].id;
      const shown = new Set(list.map(L => L.id));
      const pins = allMaps().filter(L => L.pin && L.region === reg);
      const seen = new Map();
      return `<div class="rtabs">${regions.map(r => `<button type="button" class="chip" data-act="region" data-v="${esc(r.id)}" aria-pressed="${reg === r.id}">${esc(r.n)}</button>`).join('')}</div>
        <div class="wmap"><img class="bgm" src="/wiki/assets/wm/${esc(reg)}.webp" alt="">
        ${pins.map(L => {
          const k = `${L.pin[1]},${L.pin[2]}`, n = seen.get(k) || 0; seen.set(k, n + 1); // dungeons sit on their entrance map: fan them out
          const x = L.pin[1] + n * 2.2, y = L.pin[2] + n * 2.2;
          const fitSet = list.find(m => m.id === L.id)?.fit;
          return `<button type="button" class="pin${fitSet ? ' fit' : ''}${ui.sel === L.id ? ' on' : ''}${target === L.id ? ' tgt' : ''}${shown.has(L.id) ? '' : ' dim'}" style="left:${x}%;top:${y}%" data-act="sel" data-id="${esc(L.id)}" aria-label="${esc(L.name)}"><span class="lb">${esc(L.name)} Lv ${L.lo}–${L.hi}</span></button>`;
        }).join('')}</div>`;
    }

    function detailHtml(p, target) {
      const id = ui.sel || target;
      const L = id && mapLevelInfo(id);
      if (!L) return `<div class="det"><p class="hint2">เลือกแมพจากรายการหรือจากแผนที่เพื่อดูมอนในแมพนั้น</p></div>`;
      const dmg = myDamageType(p), beat = dmg && DMG_BEATS[dmg], adv = armorAdvantage(L, dmg);
      const cand = huntCandidates(p), fit = cand.some(c => c.id === L.id);
      const region = WIKI?.regions?.find(r => r.id === L.region)?.n;
      const mons = (L.species || []).slice().sort((a, b) => a.boss - b.boss || a.range[0] - b.range[0]);
      return `<div class="det">
        <h3>${esc(L.name)}</h3>
        <div class="sub3">${[region, L.dungeon ? 'ดันเจี้ยน' : 'สนาม', L.parent ? `ทางเข้าจาก${esc(WM.get(L.parent)?.n || L.parent)}` : '', (L.zones || []).join(', ')].filter(Boolean).map(esc).join(' / ')}</div>
        <div class="tags">${fit ? '<span class="tag adv">เลเวลเหมาะกับคุณ</span>' : ''}${target === L.id ? '<span class="tag tg">เป้าหมายตอนนี้</span>' : ''}${settings.hunt.map === L.id ? '<span class="tag set">ล็อกไว้</span>' : ''}${L.bosses?.length ? `<span class="tag boss">บอส: ${L.bosses.map(b => esc(b.n)).join(', ')}</span>` : ''}</div>
        <div class="tiles">
          <div class="tile"><b>${L.lo}–${L.hi}</b><span>เลเวลมอน</span></div>
          <div class="tile"><b>${L.expRate ? L.expRate.toFixed(1) : '-'}</b><span>EXP ต่อ 100 HP</span></div>
          <div class="tile"><b>${L.avgExp ? Math.round(L.avgExp) : '-'}</b><span>EXP เฉลี่ยต่อตัว</span></div>
          <div class="tile"><b>${Math.round(L.n || 0)}</b><span>มอนเกิดในแมพ</span></div>
          <div class="tile"><b>${(L.species || []).filter(x => !x.boss).length || '-'}</b><span>ชนิดมอน</span></div>
          <div class="tile${adv >= 0.5 ? ' good' : ''}"><b>${dmg ? `${Math.round(adv * 100)}%` : '-'}</b><span>${dmg ? `มอนเกราะ${esc(ARM_NAME[beat])} (${esc(DMG_NAME[dmg])} ×1.25)` : 'อาวุธได้เปรียบ'}</span></div>
        </div>
        ${mons.length ? `<div class="mons">${mons.map(m => {
          const mats = (m.mats || []).slice(0, 3).map(([mid, ch]) => `${WMAT.get(mid) || mid} ${ch >= 0.01 ? Math.round(ch * 100) : (ch * 100).toFixed(2)}%`).join(', ');
          return `<div class="mon${m.boss ? ' boss' : ''}">${face(m.id, 56)}
            <div><div class="nm">${esc(m.n)}${m.boss ? '<span class="tag boss">บอส</span>' : ''}<small>Lv ${m.range[0]}${m.range[1] !== m.range[0] ? `–${m.range[1]}` : ''}</small></div>
              <div class="at"><span><img src="${elIcon(m.el)}" alt="">${esc(elName(m.el))}</span><span>${esc(raceName(m.race))}</span>${m.arm ? `<span class="${m.arm === beat ? 'adv' : ''}"><img src="${armIcon(m.arm)}" alt="">${esc(ARM_NAME[m.arm] || m.arm)}</span>` : ''}</div>
              <div class="ns"><span>HP <b>${(m.hp || 0).toLocaleString('th-TH')}</b></span><span>EXP <b>${m.exp || 0}</b></span><span>EXP อาชีพ <b>${m.jexp || 0}</b></span></div>
              ${mats ? `<div class="dr" title="${esc(mats)}">ดรอป: ${esc(mats)}</div>` : ''}</div></div>`;
        }).join('')}</div>` : `<p class="hint2">${WIKI ? 'วิกิไม่มีรายชื่อมอนของแมพนี้' : 'ยังไม่ได้ข้อมูลมอนจากวิกิ'}</p>`}
        <div class="acts">${settings.hunt.map === L.id ? '<button type="button" class="bt" data-act="auto">เลิกล็อก ให้เลือกแมพเอง</button>'
          : `<button type="button" class="bt pr" data-act="lock" data-id="${esc(L.id)}">ฟาร์มที่แมพนี้</button>${settings.hunt.map ? '<button type="button" class="bt" data-act="auto">ให้เลือกแมพเอง</button>' : ''}`}</div>
        <p class="hint2">ค่าพลังมอนเป็นค่าที่เลเวลพื้นฐานของมอนตามวิกิ EXP ต่อ 100 HP ยิ่งมากยิ่งเก็บเลเวลได้เร็ว (นับเฉพาะมอนทั่วไป ไม่รวมบอส)</p>
      </div>`;
    }

    function settingsHtml(p) {
      const H = settings.hunt, C = settings.crowd, T = huntTarget(p), gg = gm();
      const PT = settings.party || DEFAULT_SETTINGS.party;
      const seg = (act, on, a, b) => `<span class="seg"><button type="button" data-act="${act}" data-v="0" aria-pressed="${!on}">${a}</button><button type="button" data-act="${act}" data-v="1" aria-pressed="${!!on}">${b}</button></span>`;
      const step = (act, v, unit = '') => `<span class="step"><button type="button" data-act="${act}" data-d="-1">−</button><b>${v}${unit}</b><button type="button" data-act="${act}" data-d="1">+</button></span>`;
      const skipped = [...huntSkip].filter(([, t]) => t > Date.now());
      const others = gg && T && gg.mapId === T.id ? otherHeroes(gg).length : null;
      const dmg = myDamageType(p);
      return `<div class="set">
        <section><h4>เลือกแมพอัตโนมัติ</h4>
          <div class="r">มอนต่ำกว่าเราได้ไม่เกิน ${step('below', H.below)}</div>
          <div class="r">มอนสูงกว่าเราได้ไม่เกิน ${step('above', H.above)}</div>
          <div class="r">แมพดันเจี้ยน ${seg('dg', H.dungeon, 'ไม่ไป', 'ไปด้วย')}</div>
          <p class="hint2">คิดจาก: เลเวลมอนต่ำกว่าเราเล็กน้อย, EXP ต่อ HP ของมอน (วิกิ), มอนเกราะที่อาวุธคุณได้เปรียบ${dmg ? ` (ตอนนี้ถือ${esc(DMG_NAME[dmg])} ได้เปรียบเกราะ${esc(ARM_NAME[DMG_BEATS[dmg]])})` : ''} และจำนวนมอนที่เกิด</p></section>
        <section><h4>รัศมีการล่า</h4>
          <div class="r">ล่าแค่ไหน ${seg('whole', H.whole, 'รอบจุดฟาร์ม', 'ทั้งแมพ')}</div>
          ${H.whole ? '' : `<div class="r">ย้ายจุด ${seg('stay', H.stay !== false, 'เดินหาทั่วแมพ', 'ปักหลักรอมอนเกิด')}</div>`}
          ${H.whole || H.stay === false ? '' : `<p class="hint2">ปักหลัก: อยู่ในย่านเดียวของแมพ (ไม่เกิน ${STAY_R} หน่วยจากจุดแรก) รอมอนเกิดใหม่ตรงนั้น ไม่เดินผ่านฝูงมอนทั้งแมพ ปลอดภัยกว่าสำหรับตัวที่เลือดน้อย</p>`}
          ${H.whole ? '' : `<div class="r">รัศมีรอบจุดฟาร์ม ${step('hr', H.r || 600, '')}</div>`}
          <p class="hint2">${H.whole ? 'AUTO ของเกมจะไล่ตีมอนทั้งแมพ ไม่ยึดจุด (เดินไกล แต่ไม่ต้องรอมอนเกิด)' : `AUTO ของเกมจะตีมอนในวงนี้รอบจุดฟาร์ม แล้วเดินกลับเมื่อหลุดวง ปรับได้ ${HUNT_R_MIN}–${HUNT_R_MAX} หน่วย ทีละ ${HUNT_R_STEP} (ค่าเดียวกับแถบรัศมีใน AUTO ของเกม) วงเล็กปลอดภัยกว่า วงใหญ่มีมอนให้ตีมากกว่า`}</p></section>
        <section><h4>หลบคนอื่น</h4>
          <div class="r">มีคนอยู่ใกล้ ${seg('avoid', C.avoid, 'ไม่หลบ', 'ย้ายจุด')}</div>
          <div class="r">ใกล้แค่ไหนถึงนับ ${step('r', C.r, ' px')}</div>
          <div class="r">ไม่มีจุดว่าง ${seg('channel', C.channel, 'ไปแมพอื่น', 'ย้ายแชแนล')}</div>
          <p class="hint2">มีคนอื่นอยู่ใกล้จุดฟาร์มเกิน 8 วินาที จะย้ายจุดในแมพก่อน ไม่มีจุดว่างจะย้ายไปแชแนลที่คนน้อยที่สุด (หรือไปแมพอื่น) ตัดไม้/ขุดแร่จะข้ามจุดที่มีคนยืนอยู่ ไม่นับเพื่อนในปาร์ตี้</p></section>
        <section><h4>ปาร์ตี้</h4>
          <div class="r">สายซัพพอร์ต (พระ ฯลฯ) ${seg('psup', PT.sup === 'heal', 'ตีด้วย', 'ฮีลอย่างเดียว')}</div>
          <div class="r">ลูกตี้อยู่ห่างหัวหน้าไม่เกิน ${step('pdist', PT.dist, ' px')}</div>
          <div class="r">หัวหน้าย้ายแมพ ${seg('pwait', PT.wait, 'ไปเลย', 'รอสมาชิก')}</div>
          ${PT.wait ? `<div class="r">รอนานสุด ${step('pwaits', PT.waitS, ' วิ')}</div>` : ''}
          <p class="hint2">ลูกตี้ตีมอนในระยะนี้รอบหัวหน้า ห่างเกินจะเดินตาม หัวหน้าที่จะย้ายแมพจะล่าที่เดิมรอสมาชิกที่ยังอยู่แมพอื่นหรือหมดแรงอยู่ ครบเวลาแล้วไปเลย ลูกตี้ไม่ตามหัวหน้าเข้าเมืองตอนเติมของ</p></section>
        <section><h4>ตอนนี้</h4>
          <div class="r"><span>เป้าหมาย</span><b>${T ? `${esc(T.name)} (Lv ${T.lo}–${T.hi})` : 'ไม่มีแมพที่เหมาะ'}</b></div>
          ${others != null ? `<div class="r"><span>คนอื่นในแมพนี้</span><b>${others} คน</b></div>` : ''}
          ${Danger.cut() ? `<div class="r"><span>ลดเลเวลมอน</span><b>${esc(Danger.note())}</b></div>` : ''}
          ${skipped.length ? `<div class="r"><span>ข้ามไว้</span><b>${skipped.map(([id, t]) => `${esc(mapLevelInfo(id)?.name || id)} ${Math.ceil((t - Date.now()) / 60000)} นาที`).join(', ')}</b></div>` : ''}
        </section></div>`;
    }

    function chipsHtml() {
      if (!WIKI) return '';
      const chip = (kind, v, label, icon) => `<button type="button" class="chip" data-act="f-${kind}" data-v="${esc(v)}" aria-pressed="${ui[kind].includes(v)}">${icon ? `<img src="${icon}" alt="">` : ''}${esc(label)}</button>`;
      return `<span class="grp"><span>ธาตุ</span>${Object.keys(WIKI.elements || {}).map(e => chip('els', e, elName(e), elIcon(e))).join('')}</span>
        <span class="grp"><span>เผ่า</span>${Object.keys(WIKI.races || {}).map(r => chip('races', r, raceName(r))).join('')}</span>
        <span class="grp"><span>เกราะ</span>${Object.keys(ARM_NAME).map(a => chip('arms', a, ARM_NAME[a], armIcon(a))).join('')}</span>`;
    }

    function render(force) {
      if (!root || host.hidden) return;
      const p = gm()?.player;
      if (!p) return;
      if (document.activeElement === host && Date.now() - typing < 400 && !force) return;
      const key = `${p.lv}|${gm().mapId}|${!!WIKI}|${JSON.stringify(ui)}|${JSON.stringify(settings.hunt)}|${JSON.stringify(settings.crowd)}|${JSON.stringify(settings.party)}|${[...huntSkip].join()}`;
      if (!force && key === lastKey) return;
      lastKey = key;
      const wk = root.querySelector('.wk');
      wk.textContent = WIKI ? 'ข้อมูลจากวิกิ' : wikiLoading ? 'กำลังโหลดข้อมูลวิกิ...' : `ใช้ข้อมูลในเกม (วิกิ: ${wikiError || 'ยังไม่โหลด'})`;
      wk.classList.toggle('off', !WIKI && !wikiLoading);
      root.querySelector('.sub').textContent = `Lv ${p.lv}${myDamageType(p) ? ` อาวุธ${DMG_NAME[myDamageType(p)]}` : ''}`;
      const chips = root.querySelector('.chips');
      if (chips.dataset.ready !== String(!!WIKI)) { chips.innerHTML = chipsHtml(); chips.dataset.ready = String(!!WIKI); }
      for (const b of root.querySelectorAll('[data-act^="f-"]')) b.setAttribute('aria-pressed', String(ui[b.dataset.act.slice(2)].includes(b.dataset.v)));
      for (const b of root.querySelectorAll('[data-act="view"]')) b.setAttribute('aria-pressed', String(ui.view === b.dataset.v));
      for (const b of root.querySelectorAll('[data-act="kind"]')) b.setAttribute('aria-pressed', String(ui.kind === b.dataset.v));
      root.querySelector('[data-act="fit"]').setAttribute('aria-pressed', String(ui.fit));
      const list = filtered(p), target = huntTarget(p)?.id || '';
      const best = Math.max(1, ...list.map(L => L.expRate || 0));
      root.querySelector('.count').textContent = `${list.length} แมพ`;
      const area = root.querySelector('.area'), scroll = area.scrollTop;
      area.innerHTML = ui.view === 'map' ? mapView(list, target)
        : list.length ? `<div class="cards">${list.map(L => card(L, target, best)).join('')}</div>` : '<div class="empty2">ไม่มีแมพที่ตรงกับตัวกรอง ลองล้างตัวกรอง</div>';
      area.scrollTop = scroll;
      for (const b of root.querySelectorAll('.stabs button')) b.setAttribute('aria-selected', String(ui.tab === b.dataset.v));
      root.querySelector('.sbody').innerHTML = ui.tab === 'settings' ? settingsHtml(p) : detailHtml(p, target);
    }

    function build() {
      host = document.createElement('div');
      host.id = 'aq-hn';
      host.hidden = true;
      root = host.attachShadow({ mode: 'open' }); // the game's CSS can't reach in
      root.innerHTML = `<style>${CSS}</style>
        <div class="bg"><div class="win" role="dialog" aria-label="ตั้งค่าล่ามอน">
          <div class="tb"><img src="assets/ic_sword.png" alt="">ตั้งค่าล่ามอน<span class="sub"></span><span class="wk"></span>
            <span class="pts"></span><button type="button" class="bt" data-act="close">ปิด</button></div>
          <div class="bar1">
            <label class="search"><svg viewBox="0 0 24 24" fill="none" stroke="#6B748C" stroke-width="2.4"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
              <input type="search" placeholder="ค้นหาแมพ มอน หรือของดรอป เช่น ผึ้ง, ขนนก" value="${esc(ui.q)}" aria-label="ค้นหา"></label>
            <span class="grp"><span>เลเวลมอน</span><input class="num" data-in="lvMin" type="number" min="1" max="99" placeholder="ต่ำสุด" value="${esc(ui.lvMin)}">–<input class="num" data-in="lvMax" type="number" min="1" max="99" placeholder="สูงสุด" value="${esc(ui.lvMax)}"></span>
            <span class="seg"><button type="button" data-act="kind" data-v="all">ทั้งหมด</button><button type="button" data-act="kind" data-v="field">สนาม</button><button type="button" data-act="kind" data-v="dungeon">ดันเจี้ยน</button></span>
            <button type="button" class="chip" data-act="fit">เหมาะกับเลเวลฉัน</button>
            <select class="sel" data-in="sort" aria-label="เรียง"><option value="fit">เรียง: เหมาะสุด</option><option value="exp">เรียง: EXP ต่อ HP</option><option value="lv">เรียง: เลเวลมอน</option><option value="name">เรียง: ชื่อ</option></select>
            <span class="seg"><button type="button" data-act="view" data-v="list">รายการ</button><button type="button" data-act="view" data-v="map">แผนที่</button></span>
            <button type="button" class="bt" data-act="clear">ล้างตัวกรอง</button>
          </div>
          <div class="bar2"><span class="chips"></span><span class="count"></span></div>
          <div class="main hw"><div class="area"></div>
            <div class="side"><div class="stabs"><button type="button" data-act="tab" data-v="detail">รายละเอียดแมพ</button><button type="button" data-act="tab" data-v="settings">ตั้งค่าการล่า</button></div>
              <div class="sbody"></div></div></div>
        </div></div>`;
      document.body.appendChild(host);
      root.querySelector('[data-in="sort"]').value = ui.sort;
      const onInput = e => {
        const t = e.target;
        if (t.type === 'search') ui.q = t.value;
        else if (t.dataset.in) ui[t.dataset.in] = t.value;
        else return;
        typing = Date.now(); saveUi(); render(true);
      };
      root.addEventListener('input', onInput);
      root.addEventListener('change', onInput);
      root.addEventListener('click', e => {
        if (e.target.classList?.contains('bg')) return close();
        const b = e.target.closest('[data-act]');
        if (!b) return;
        const H = settings.hunt, C = settings.crowd, PT = settings.party || DEFAULT_SETTINGS.party, d = +b.dataset.d || 0, v = b.dataset.v === '1', a = b.dataset.act;
        if (a.startsWith('f-')) {
          const k = a.slice(2), val = b.dataset.v;
          ui[k] = ui[k].includes(val) ? ui[k].filter(x => x !== val) : [...ui[k], val];
          saveUi(); return render(true);
        }
        switch (a) {
          case 'close': return close();
          case 'sel': ui.sel = b.dataset.id; ui.tab = 'detail'; saveUi(); return render(true);
          case 'view': ui.view = b.dataset.v; saveUi(); return render(true);
          case 'kind': ui.kind = b.dataset.v; saveUi(); return render(true);
          case 'fit': ui.fit = !ui.fit; saveUi(); return render(true);
          case 'region': ui.region = b.dataset.v; saveUi(); return render(true);
          case 'tab': ui.tab = b.dataset.v; saveUi(); return render(true);
          case 'clear': {
            ui = { ...blankUi(), view: ui.view, sel: ui.sel, tab: ui.tab };
            root.querySelector('input[type="search"]').value = '';
            for (const inp of root.querySelectorAll('[data-in]')) inp.value = inp.dataset.in === 'sort' ? 'fit' : '';
            saveUi(); return render(true);
          }
          case 'lock': log(`ล่ามอนที่ ${mapLevelInfo(b.dataset.id)?.name || b.dataset.id}`); return setHunt({ hunt: { ...H, map: b.dataset.id } });
          case 'auto': log('ล่ามอน: เลือกแมพอัตโนมัติ'); return setHunt({ hunt: { ...H, map: '' } });
          case 'below': return setHunt({ hunt: { ...H, below: Math.max(0, Math.min(40, H.below + d)) } });
          case 'above': return setHunt({ hunt: { ...H, above: Math.max(0, Math.min(20, H.above + d)) } });
          case 'dg': return setHunt({ hunt: { ...H, dungeon: v } });
          case 'whole': return setHunt({ hunt: { ...H, whole: v } });
          case 'stay': huntAnchor = null; return setHunt({ hunt: { ...H, stay: v } });
          case 'hr': return setHunt({ hunt: { ...H, r: Math.max(HUNT_R_MIN, Math.min(HUNT_R_MAX, (H.r || 600) + d * HUNT_R_STEP)) } });
          case 'avoid': return setHunt({ crowd: { ...C, avoid: v } });
          case 'r': return setHunt({ crowd: { ...C, r: Math.max(150, Math.min(1500, C.r + d * 50)) } });
          case 'channel': return setHunt({ crowd: { ...C, channel: v } });
          case 'psup': return setHunt({ party: { ...PT, sup: v ? 'heal' : 'fight' } });
          case 'pdist': return setHunt({ party: { ...PT, dist: Math.max(PARTY_DIST_MIN, Math.min(PARTY_DIST_MAX, PT.dist + d * 100)) } });
          case 'pwait': return setHunt({ party: { ...PT, wait: v } });
          case 'pwaits': return setHunt({ party: { ...PT, waitS: Math.max(15, Math.min(300, PT.waitS + d * 15)) } });
        }
      });
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && host && !host.hidden) close(); });
    }
    function open() {
      if (!root) build();
      host.hidden = false; lastKey = ''; render(true);
      if (!WIKI) loadWiki().then(() => render(true));
      root.querySelector('input[type="search"]').focus();
    }
    function close() { if (host) host.hidden = true; document.getElementById('aq-hunt-open')?.focus(); }
    function tick() { if (root && !host.hidden && Date.now() - timer > 2000) { timer = Date.now(); render(); } }
    return { open, close, tick };
  })();

  // ─── Power saving: the game's own (js/powersave.js, a phone-only black screen) brought to the PC ───
  // The game stops drawing whenever NC.PowerSave.on is true (game.js: background) and keeprun.js steps it without
  // frames — the hero, AUTO, this bot and the server's traffic go on. PowerSave.on is the game's read-only getter
  // (true only for its phone screen), so NC.PowerSave is wrapped: `on` is also true while this mode is on. Nothing of
  // the game's rules changes and the server never hears of it. Our own screen (the game's night-camp art, the time, the run so far) shows what matters; a press and a
  // swipe to the right (anywhere on the screen, the knob at the bottom follows it) or Esc brings the game back — a stray
  // click or a bump of the mouse doesn't.
  const EcoMode = (() => {
    const SWIPE_PX = 220; // how far the swipe goes before the game comes back
    let on = false, wrapped = false, el = null, since = 0, xp0 = null, lv0 = 0, coins0 = 0, quests0 = 0, lastInput = Date.now(), drag = null, drift = 0, paint = 0;
    function wrap() {
      const N = nc();
      if (wrapped || !N?.PowerSave) return !!wrapped;
      const orig = N.PowerSave;
      try {
        N.PowerSave = new Proxy(orig, {
          get(t, k) {
            if (k === 'on') return t.on || on;
            const v = Reflect.get(t, k);
            return typeof v === 'function' ? v.bind(t) : v;
          },
        });
        wrapped = true;
      } catch { wrapped = false; }
      return wrapped;
    }
    const pct = (a, b) => (b > 0 ? Math.max(0, Math.min(100, (a / b) * 100)) : 0);
    const clock = ms => { const m = Math.floor(ms / 60000), h = Math.floor(m / 60); return h ? `${h} ชม. ${m % 60} นาที` : `${m} นาที`; };
    const short = n => { n = Math.round(n || 0); const a = Math.abs(n); return a >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : a >= 1e4 ? `${(n / 1e3).toFixed(1)}K` : n.toLocaleString('th-TH'); };
    const two = n => String(n).padStart(2, '0');
    // The screen: the game's own night-camp painting in a soft round window, the time over it, what the run has made so
    // far down the left, the hero's level / HP / SP bottom left and the potions bottom centre — all in the game's art.
    const ECO_ART = 'assets/charsel/camp_bg.jpg';
    const ECO_IC = {
      map: 'assets/ic_map.png', exp: 'assets/ic_status.png', coin: 'assets/shop/ic_coin.png', time: 'assets/shop/mat_vp_hourglass_sand.png',
      bag: 'assets/ic_bag.png', quest: 'assets/bible/ic_rank.png', red: 'assets/ic_potion.png', blue: 'assets/ic_sppotion.png',
    };
    const ECO_CSS = `
      #aq-eco { position:fixed; inset:0; z-index:2147483001; display:none; overflow:hidden; user-select:none; cursor:default;
        background:radial-gradient(ellipse at 50% 46%, #1b1712 0%, #100d0a 45%, #060504 100%); color:#cbbf9f;
        font:15px/1.45 "Mitr","Noto Sans Thai",system-ui,sans-serif; touch-action:none; }
      #aq-eco .lay { position:absolute; inset:0; transition:transform 3s ease; }
      #aq-eco .stats { position:absolute; left:28px; top:26px; display:grid; gap:14px; }
      #aq-eco .st { display:flex; align-items:center; gap:14px; font-size:17px; color:#d8ccb0; }
      #aq-eco .st i { width:38px; height:38px; border-radius:50%; display:grid; place-items:center; background:#1d1913; box-shadow:inset 0 0 0 1px #3a3225; }
      #aq-eco .st img { width:26px; height:26px; object-fit:contain; opacity:.85; }
      #aq-eco .st small { color:#7d735f; font-size:13px; margin-left:4px; }
      #aq-eco .top { position:absolute; left:50%; top:7vh; transform:translateX(-50%); text-align:center; }
      #aq-eco .clk { font-size:clamp(44px, 7.4vh, 78px); line-height:1; color:#e2cfa2; letter-spacing:.02em; font-variant-numeric:tabular-nums; }
      #aq-eco .hint { margin-top:12px; color:#8f8570; font-size:15px; }
      #aq-eco .date { color:#b9ad92; font-size:13px; margin-top:2px; }
      #aq-eco .swipe { width:220px; height:2px; margin:10px auto 0; background:#2a241b; border-radius:1px; overflow:hidden; }
      #aq-eco .swipe b { display:block; height:100%; width:0; background:#d7b56d; }
      #aq-eco .mid { position:absolute; left:50%; top:54%; transform:translate(-50%,-50%); text-align:center; }
      #aq-eco .art { width:min(46vh, 40vw); aspect-ratio:1; margin:0 auto; background:url("${ECO_ART}") 46% 62% / cover no-repeat;
        filter:sepia(.35) saturate(.75) brightness(.78);
        -webkit-mask-image:radial-gradient(circle closest-side, #000 62%, rgba(0,0,0,.55) 82%, transparent 100%);
        mask-image:radial-gradient(circle closest-side, #000 62%, rgba(0,0,0,.55) 82%, transparent 100%); }
      #aq-eco .cap { display:inline-block; margin-top:-3.5vh; position:relative; padding:7px 30px; font-size:20px; color:#efe4c8;
        border-top:1px solid #6b5c40; border-bottom:1px solid #6b5c40; background:linear-gradient(90deg, transparent, rgba(10,8,6,.85) 18%, rgba(10,8,6,.85) 82%, transparent); }
      #aq-eco .cap.warn { color:#e08a68; }
      #aq-eco .sub { margin-top:10px; color:#7d735f; font-size:13px; max-width:520px; }
      #aq-eco .hero { position:absolute; left:28px; bottom:22px; display:grid; grid-template-columns:auto 230px; column-gap:16px; align-items:center; }
      #aq-eco .lv { font-size:54px; line-height:1; color:#efe4c8; grid-row:span 2; }
      #aq-eco .bar { position:relative; height:13px; background:#1a1612; box-shadow:inset 0 0 0 1px #2e2820; margin:2px 0; }
      #aq-eco .bar b { position:absolute; inset:0 auto 0 0; }
      #aq-eco .bar span { position:absolute; inset:0; text-align:center; font-size:11px; line-height:13px; color:#f4ead2; text-shadow:0 1px 1px #000; }
      #aq-eco .hp b { background:linear-gradient(#c0463a, #7a231b); }
      #aq-eco .sp b { background:linear-gradient(#3f9fd6, #1d5f8c); }
      #aq-eco .xp { grid-column:1 / -1; font-size:13px; color:#b9ad92; margin-top:4px; }
      #aq-eco .pots { position:absolute; left:50%; bottom:22px; transform:translateX(-50%); display:flex; gap:22px; }
      #aq-eco .pot { position:relative; width:52px; height:52px; border-radius:50%; display:grid; place-items:center; background:#1a1612; box-shadow:inset 0 0 0 1px #3a3225; }
      #aq-eco .pot img { width:34px; height:34px; object-fit:contain; }
      #aq-eco .pot span { position:absolute; right:-6px; bottom:-4px; font-size:13px; color:#efe4c8; text-shadow:0 1px 2px #000; }
      #aq-eco .pot.out span { color:#e08a68; }
      @media (max-height:640px) { #aq-eco .stats { gap:8px; } #aq-eco .st i { width:30px; height:30px; } #aq-eco .st img { width:20px; height:20px; } }
    `;
    function build() {
      el = document.createElement('div');
      el.id = 'aq-eco';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', 'โหมดประหยัดพลังงาน');
      const st = (f, ic) => `<div class="st"><i><img src="${ECO_IC[ic]}" alt=""></i><span data-f="${f}">-</span></div>`;
      el.innerHTML = `<style>${ECO_CSS}</style><div class="lay" data-f="lay">` +
        `<div class="stats">${st('map', 'map')}${st('exp', 'exp')}${st('coin', 'coin')}${st('quest', 'quest')}${st('bag', 'bag')}${st('time', 'time')}</div>` +
        '<div class="top"><div class="clk" data-f="clk">--:--:--</div>' +
        '<div class="hint" data-f="txt">กดค้างแล้วปัดไปทางขวา เพื่อกลับเข้าเกม</div><div class="swipe"><b data-f="knob"></b></div>' +
        '<div class="date" data-f="date"></div></div>' +
        '<div class="mid"><div class="art"></div><div class="cap" data-f="cap"></div><div class="sub" data-f="sub"></div></div>' +
        '<div class="hero"><div class="lv" data-f="lv"></div>' +
        '<div class="bar hp"><b data-f="hpb"></b><span data-f="hp"></span></div><div class="bar sp"><b data-f="spb"></b><span data-f="sp"></span></div>' +
        '<div class="xp" data-f="xp"></div></div>' +
        `<div class="pots"><div class="pot" data-f="redp"><img src="${ECO_IC.red}" alt="ยาแดง"><span data-f="red"></span></div>` +
        `<div class="pot" data-f="bluep"><img src="${ECO_IC.blue}" alt="ยาฟ้า"><span data-f="blue"></span></div></div>` +
        '</div>';
      document.body.appendChild(el);
      const f = n => el.querySelector(`[data-f="${n}"]`);
      el._aqF = f;
      const knob = f('knob'), txt = f('txt');
      // the swipe shows as a thin gold line filling under the hint; let go before the end and it runs back
      const setKnob = (dx, ease) => {
        knob.style.transition = ease ? 'width .25s' : 'none';
        knob.style.width = `${(dx / SWIPE_PX) * 100}%`;
        txt.style.color = dx >= SWIPE_PX * 0.8 ? '#d7b56d' : '';
      };
      el._aqKnob = setKnob;
      // press anywhere and drag to the right: the line follows; let go before the end and it slides back
      el.addEventListener('pointerdown', e => {
        e.preventDefault(); e.stopPropagation();
        drag = { x0: e.clientX, id: e.pointerId };
        try { el.setPointerCapture(e.pointerId); } catch {}
      });
      el.addEventListener('pointermove', e => {
        if (!drag || e.pointerId !== drag.id) return;
        e.preventDefault();
        const dx = Math.max(0, Math.min(SWIPE_PX, e.clientX - drag.x0));
        setKnob(dx);
        if (dx >= SWIPE_PX) { drag = null; exit(); }
      });
      const up = e => {
        e.preventDefault(); e.stopPropagation();
        if (!drag) return;
        drag = null; setKnob(0, true);
      };
      for (const k of ['pointerup', 'pointercancel']) el.addEventListener(k, up);
      for (const k of ['click', 'contextmenu', 'wheel']) el.addEventListener(k, e => { e.preventDefault(); e.stopPropagation(); }, { passive: false });
    }
    const setT = (node, v) => { if (node && node.textContent !== v) node.textContent = v; };
    function draw() {
      if (!on || !el) return;
      const f = el._aqF, now = new Date();
      setT(f('clk'), `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`);
      const off = -now.getTimezoneOffset() / 60;
      setT(f('date'), `${two(now.getDate())}.${two(now.getMonth() + 1)} ${two(now.getHours())}:${two(now.getMinutes())} (UTC${off >= 0 ? '+' : ''}${off})`);
      const N = nc(), g = gm(), p = g?.player;
      if (!p) { setT(f('cap'), 'โหมดประหยัดพลังงาน'); return; }
      // what the run has made since the mode came on
      const need = N?.xpNext ? N.xpNext(p.lv) : 0;
      const gain = p.lv === lv0 && xp0 != null ? pct(p.xp - xp0, need) : null;
      setT(f('map'), N?.MAPS?.[g.mapId]?.name || g.mapId || '-');
      setT(f('exp'), p.lv > lv0 ? `เลเวลขึ้น ${p.lv - lv0}` : gain != null ? `+${gain.toFixed(gain < 1 ? 3 : 2)}%` : '-');
      setT(f('coin'), `+${short((p.coins || 0) - coins0)}`);
      setT(f('quest'), `ส่งเควส ${Math.max(0, stats.questsDone - quests0)}`);
      const w = weightOf();
      setT(f('bag'), w ? `${w.pct}%` : '-');
      setT(f('time'), clock(Date.now() - since));
      // the hero
      setT(f('lv'), String(p.lv));
      f('hpb').style.width = `${pct(p.hp, p.maxHp)}%`;
      f('spb').style.width = `${pct(p.sp, p.maxSp)}%`;
      setT(f('hp'), `${Math.round(p.hp)} / ${p.maxHp}`);
      setT(f('sp'), `${Math.round(p.sp)} / ${p.maxSp}`);
      setT(f('xp'), need ? `EXP ${pct(p.xp, need).toFixed(3)}%` : '');
      const red = potCountOf(p, 'red'), blue = potCountOf(p, 'blue');
      setT(f('red'), short(red)); f('redp').classList.toggle('out', !red);
      setT(f('blue'), short(blue)); f('bluep').classList.toggle('out', !blue);
      // what the bot is doing
      const modeName = MODES.find(m => m.id === gatherMode())?.name || 'เควส';
      const cap = p.dead > 0 ? 'ตัวละครหมดแรง' : running ? `${modeName}อัตโนมัติ กำลังทำงาน` : 'บอทหยุดอยู่';
      setT(f('cap'), cap);
      f('cap').classList.toggle('warn', p.dead > 0 || !running);
      setT(f('sub'), statusEl?.textContent || '');
      // the whole screen drifts a few pixels now and then so nothing burns into an OLED screen
      if (Date.now() - drift > 60000) { drift = Date.now(); f('lay').style.transform = `translate(${randInt(-6, 6)}px, ${randInt(-6, 6)}px)`; }
    }
    function enter(why) {
      if (on) return true;
      const g = gm(), p = g?.player;
      if (!p || !wrap()) { log('เข้าโหมดประหยัดพลังงานไม่ได้ (เกมยังไม่พร้อม)'); return false; }
      if (!el) build();
      on = true; since = Date.now(); xp0 = p.xp; lv0 = p.lv; coins0 = p.coins || 0; quests0 = stats.questsDone; drag = null; drift = 0;
      el._aqKnob?.(0);
      el.style.display = 'block';
      draw();
      paint = setInterval(draw, 1000); // (the clock's seconds: a few words change, the game itself draws nothing)
      log(`เข้าโหมดประหยัดพลังงาน${why ? ` (${why})` : ''} เกมหยุดวาดภาพ แต่บอทยังทำงานต่อ`);
      paintButton();
      return true;
    }
    function exit() {
      if (!on) return false;
      on = false; lastInput = Date.now();
      clearInterval(paint); paint = 0;
      drag = null;
      if (el) { el.style.display = 'none'; el._aqKnob?.(0); }
      log(`ออกจากโหมดประหยัดพลังงาน (อยู่ไป ${clock(Date.now() - since)})`);
      paintButton();
      return true;
    }
    function paintButton() {
      const b = document.getElementById('aq-eco-btn');
      if (b) { b.setAttribute('aria-pressed', on ? 'true' : 'false'); b.title = on ? 'ออกจากโหมดประหยัดพลังงาน' : 'โหมดประหยัดพลังงาน: เกมหยุดวาดภาพ บอททำงานต่อ'; }
    }
    // the player's own mouse / keyboard: the idle clock; Esc leaves the mode
    // Only real input (isTrusted): the bot's own events — the Shift it holds while walking (setSprint), its simClick on
    // the game's windows — kept resetting the clock, so the mode almost never came on by itself.
    for (const k of ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart']) {
      window.addEventListener(k, e => {
        if (!e.isTrusted) return;
        if (on) { if (k === 'keydown' && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); exit(); } return; }
        lastInput = Date.now();
      }, true);
    }
    function tick() {
      const idle = (settings.eco?.idle | 0) * 60000;
      if (!on && running && idle > 0 && Date.now() - lastInput > idle) enter(`ไม่ได้ใช้เมาส์/คีย์บอร์ด ${settings.eco.idle} นาที`);
    }
    return { enter, exit, tick, get on() { return on; }, toggle: () => (on ? exit() : enter('กดปุ่ม')) };
  })();

  const potSet = id => { const c = settings.pot.items[id]; return !!c && c.to > c.at; };
  function potSummary(p) {
    const on = POT_IDS.filter(potSet);
    if (!on.length) return 'ยังไม่ได้ตั้ง บอทจะไม่ซื้อยา';
    const due = on.filter(id => potHave(p, id) <= settings.pot.items[id].at);
    return on.map(id => `${POT_NAMES[id]} ${potHave(p, id)}/${settings.pot.items[id].to}`).join(' ') +
      (due.length ? ' (ถึงเวลาซื้อแล้ว)' : '');
  }

  // ─── Potion buying window: same frame; a row per potion like the game's shop (icon, what it does, price) ───
  const PotWindow = (() => {
    const CSS = PLANNER_CSS + `
      .info { display:flex; align-items:center; gap:14px; flex-wrap:wrap; min-height:33px; padding:4px 13px; flex:none; background:#EEF1F6;
        border-bottom:1px solid #CFD6E3; font:500 11.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .info b { font:700 13px "Baloo 2",sans-serif; color:#262B46; }
      .list.pots { grid-template-columns:1fr; gap:12px; padding:10px 12px 14px; }
      .hdr { display:grid; grid-template-columns:44px minmax(0,1fr) 64px 118px 118px 110px; column-gap:10px; padding:0 8px 2px;
        font:600 10.5px "Noto Sans Thai",sans-serif; color:#8088A0; }
      .hdr span:nth-child(n+3) { text-align:center; }
      .pr { display:grid; grid-template-columns:44px minmax(0,1fr) 64px 118px 118px 110px; column-gap:10px; align-items:center;
        min-height:52px; padding:5px 8px; border-top:1px dotted #E3E8F1; }
      .ln + .pr { border-top-color:transparent; }
      .pr.on { background:#FFF7DA; }
      .pr.due { background:#E4F3FF; box-shadow:inset 0 0 0 1.5px #6DB7F0; }
      .pr > img { width:40px; height:40px; object-fit:contain; }
      .pr .nm { font:700 13px "Noto Sans Thai",sans-serif; min-width:0; }
      .pr .nm small { display:block; font:500 10.5px "Noto Sans Thai",sans-serif; color:#6B748C; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .pr .nm small b { font:700 11px "Baloo 2",sans-serif; color:#A86400; }
      .pr .have { text-align:center; font:700 17px "Baloo 2",sans-serif; }
      .pr .have.low { color:#C7334A; }
      .step { display:flex; align-items:center; justify-content:center; }
      .step button { width:26px; height:26px; padding:0; border:0; background:linear-gradient(#fff,#E4E9F2); box-shadow:inset 0 0 0 1px #A9B4C9;
        color:#4A5578; font:700 13px "Baloo 2",sans-serif; }
      .step input { width:52px; height:26px; border:0; box-shadow:inset 0 0 0 1px #A9B4C9; text-align:center; font:700 13px "Baloo 2",sans-serif;
        color:#262B46; -moz-appearance:textfield; }
      .step input::-webkit-inner-spin-button, .step input::-webkit-outer-spin-button { -webkit-appearance:none; margin:0; }
      .step input:focus { outline:2px solid #FFC93C; outline-offset:-1px; }
      .pr .cs { text-align:right; font:500 10.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .pr .cs b { font:700 12px "Baloo 2",sans-serif; color:#262B46; }
      .pr .cs.bad { color:#C7334A; }
      .sum { flex:1; overflow-y:auto; padding:8px 12px; font:500 12px/1.5 "Noto Sans Thai",sans-serif; color:#3A4160; }
      .sum .row { display:flex; justify-content:space-between; gap:8px; padding:5px 0; border-bottom:1px dotted #E3E8F1; }
      .sum .row b { font:700 13px "Baloo 2",sans-serif; color:#262B46; }
      .sum .row b.bad { color:#C7334A; }
      .sum h5 { margin:12px 0 4px; font:700 12px "Noto Sans Thai",sans-serif; }
      .sum .due { display:flex; align-items:center; gap:6px; padding:3px 0; }
      .sum .due img { width:22px; height:22px; }
      .sum .note { margin-top:12px; font-size:11px; color:#6B748C; }
      @media (max-width:860px) {
        .hdr { display:none; }
        .pr { grid-template-columns:40px minmax(0,1fr) 52px; grid-template-rows:auto auto auto; row-gap:4px; }
        .pr > img { grid-row:1/3; }
        .pr .at, .pr .to { grid-column:2/4; justify-content:flex-start; gap:4px; }
        .pr .at::before { content:"เหลือ ≤"; font:600 11px "Noto Sans Thai",sans-serif; color:#6B748C; width:56px; }
        .pr .to::before { content:"ซื้อถึง"; font:600 11px "Noto Sans Thai",sans-serif; color:#6B748C; width:56px; }
        .pr .cs { grid-column:2/4; text-align:left; }
      }`;
    const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const STEP = 10;
    let host = null, root = null, timer = 0;
    const N = () => nc() || {};
    const item = id => (N().Shop?.POTIONS || []).find(q => q.id === id) || null;
    const coin = n => (n | 0).toLocaleString('th-TH');

    function setItem(id, k, v) {
      const items = {};
      for (const x of POT_IDS) items[x] = { ...settings.pot.items[x] };
      items[id][k] = Math.max(0, Math.min(999, v | 0));
      saveSettings({ ...settings, pot: { items } });
      render();
    }

    function rowsHtml() {
      const group = (title, color, ids) => `<div class="grp"><div class="ln" style="--el:${color}">${title}</div>${ids.map(id => {
        const it = item(id);
        return `<div class="pr" data-id="${id}">
          <img src="${esc(POT_ICON[id])}" alt="">
          <span class="nm">${esc(it?.name || POT_NAMES[id])}<small>${esc((it?.what || '').split(' · ')[0])} ราคา <b>${it ? coin(it.price) : '-'}</b> เหรียญ</small></span>
          <span class="have">-</span>
          <span class="step at"><button type="button" data-act="dec" data-k="at">−</button><input type="number" min="0" max="999" data-k="at" aria-label="${esc(POT_NAMES[id])} เหลือ"><button type="button" data-act="inc" data-k="at">+</button></span>
          <span class="step to"><button type="button" data-act="dec" data-k="to">−</button><input type="number" min="0" max="999" data-k="to" aria-label="${esc(POT_NAMES[id])} ซื้อถึง"><button type="button" data-act="inc" data-k="to">+</button></span>
          <span class="cs"></span>
        </div>`;
      }).join('')}</div>`;
      return `<div class="hdr"><span></span><span>ยา</span><span>มีอยู่</span><span>กลับไปซื้อเมื่อเหลือ ≤</span><span>ซื้อจนมีครบ</span><span style="text-align:right">ซื้อเต็มรอบละ</span></div>` +
        group('ยาแดง ฟื้น HP', '#E2643B', POT_IDS.filter(id => id.startsWith('red'))) +
        group('ยาฟ้า ฟื้น SP', '#4AA3DF', POT_IDS.filter(id => id.startsWith('blue')));
    }

    // live parts only: counts, costs, the summary; an input being typed in is left alone
    function render() {
      if (!root || host.hidden) return;
      const p = gm()?.player;
      if (!p) return;
      let refill = 0, now = 0;
      const due = [];
      for (const id of POT_IDS) {
        const row = root.querySelector(`.pr[data-id="${id}"]`), c = settings.pot.items[id], it = item(id), have = potHave(p, id), on = potSet(id);
        for (const inp of row.querySelectorAll('input')) if (root.activeElement !== inp) inp.value = c[inp.dataset.k];
        const hv = row.querySelector('.have');
        hv.textContent = have; hv.classList.toggle('low', on && have <= c.at);
        row.classList.toggle('on', on);
        row.classList.toggle('due', on && have <= c.at);
        const cs = row.querySelector('.cs');
        if (!c.to && !c.at) { cs.className = 'cs'; cs.textContent = 'ไม่ซื้อ'; }
        else if (!on) { cs.className = 'cs bad'; cs.textContent = '"ซื้อจนมีครบ" ต้องมากกว่า "เหลือ"'; }
        else {
          const full = (c.to - c.at) * (it?.price || 0);
          refill += full;
          cs.className = 'cs'; cs.innerHTML = `<b>${coin(full)}</b> เหรียญ`;
          if (have <= c.at) due.push(id);
        }
      }
      // a trip tops up every set potion: what the next one buys
      const topUp = POT_IDS.filter(potSet).map(id => ({ id, n: Math.max(0, settings.pot.items[id].to - potHave(p, id)) })).filter(x => x.n > 0)
        .map(x => ({ ...x, cost: x.n * (item(x.id)?.price || 0), due: due.includes(x.id) }));
      now = topUp.reduce((n, x) => n + x.cost, 0);
      const coins = p.coins | 0, set = POT_IDS.filter(potSet).length;
      root.querySelector('.sub').textContent = set ? `ตั้งไว้ ${set} ชนิด` : 'ยังไม่ได้ตั้ง บอทจะไม่ซื้อยา';
      root.querySelector('.pts b').textContent = coin(coins);
      root.querySelector('.sum').innerHTML = `
        <div class="row"><span>เหรียญที่มี</span><b>${coin(coins)}</b></div>
        <div class="row"><span>ซื้อเต็มทุกชนิดรอบหนึ่งใช้ประมาณ</span><b class="${refill > coins ? 'bad' : ''}">${coin(refill)}</b></div>
        ${topUp.length ? `<h5>${due.length ? 'ถึงเวลาซื้อแล้ว' : 'ยังไม่ถึงเวลาซื้อ'} รอบที่กลับไปจะเติมทุกชนิดให้ครบ (${coin(now)} เหรียญ)</h5>${topUp.map(d =>
          `<div class="due"><img src="${esc(POT_ICON[d.id])}" alt="">${esc(POT_NAMES[d.id])} ${d.n} ขวด${d.due ? ' (ถึงเกณฑ์)' : ''} <b style="margin-left:auto;font:700 12px 'Baloo 2'">${coin(d.cost)}</b></div>`).join('')}` : ''}
        <p class="note">ยาชนิดไหนเหลือถึงเกณฑ์ บอทจะกลับไปที่ลุงโกโก้ แล้วเติมยาทุกชนิดที่ตั้งไว้ให้ครบตาม "ซื้อจนมีครบ" ในรอบเดียว (ชนิดที่ถึงเกณฑ์ซื้อก่อน ถ้าเหรียญไม่พอ) ด้วยเหรียญในเกมเท่านั้น ครั้งละไม่เกิน 100 ขวด
          ถ้าเหรียญไม่พอซื้อสักขวด จะไม่กลับไปอีก 10 นาที ถ้าน้ำหนักกระเป๋าเกิน 50% จะฝากวัสดุไปด้วย</p>`;
    }

    function build() {
      host = document.createElement('div');
      host.id = 'aq-pt';
      host.hidden = true;
      root = host.attachShadow({ mode: 'open' }); // the game's CSS can't reach in
      root.innerHTML = `<style>${CSS}</style>
        <div class="bg"><div class="win" role="dialog" aria-label="ตั้งค่าซื้อยา">
          <div class="tb"><img src="assets/shop/ic_pouch.png" alt="">ตั้งค่าซื้อยา<span class="sub"></span>
            <span class="pts">เหรียญ <b>0</b></span><button type="button" class="bt" data-act="close">ปิด</button></div>
          <div class="info">ยาเหลือถึงช่อง "เหลือ ≤" บอทจะกลับไปซื้อจนมีครบตามช่อง "ซื้อจนมีครบ" ถ้าใส่ 0 ทั้งสองช่อง บอทจะไม่ซื้อยานั้น</div>
          <div class="main">
            <div class="list pots">${rowsHtml()}</div>
            <div class="plan"><div class="ph">สรุป</div><div class="sum"></div>
              <div class="pf"><button type="button" class="bt" data-act="clear">ไม่ซื้อยาเลย (ล้างทั้งหมด)</button></div></div>
          </div>
        </div></div>`;
      document.body.appendChild(host);
      root.addEventListener('change', e => {
        const inp = e.target.closest('input[data-k]'), row = e.target.closest('.pr');
        if (inp && row) setItem(row.dataset.id, inp.dataset.k, parseInt(inp.value) || 0);
      });
      root.addEventListener('click', e => {
        if (e.target.classList?.contains('bg')) return close();
        const b = e.target.closest('[data-act]');
        if (!b) return;
        const row = b.closest('.pr');
        switch (b.dataset.act) {
          case 'close': return close();
          case 'inc': case 'dec': {
            const id = row.dataset.id, k = b.dataset.k, cur = settings.pot.items[id][k] | 0;
            const next = b.dataset.act === 'inc' ? (Math.floor(cur / STEP) + 1) * STEP : Math.max(0, Math.ceil(cur / STEP) * STEP - STEP);
            return setItem(id, k, next);
          }
          case 'clear': {
            if (!POT_IDS.some(potSet) || !confirm('ล้างการตั้งค่าซื้อยาทั้งหมด บอทจะไม่ซื้อยา?')) return;
            const items = {}; for (const id of POT_IDS) items[id] = { at: 0, to: 0 };
            saveSettings({ ...settings, pot: { items } }); log('ไม่ซื้อยา'); return render();
          }
        }
      });
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && host && !host.hidden) close(); });
    }
    function open() { if (!root) build(); host.hidden = false; render(); root.querySelector('[data-act="close"]').focus(); }
    function close() { if (host) host.hidden = true; document.getElementById('aq-pot-open')?.focus(); }
    function tick() { if (root && !host.hidden && Date.now() - timer > 1000) { timer = Date.now(); render(); } }
    return { open, close, tick };
  })();

  // ─── Potion restock (in-game coins at Uncle Coco: NC.Shop.buy, the same call the shop window's buy button makes) ───
  const POT_NO_COIN_COOLDOWN_MS = 10 * 60000; // couldn't afford any → don't walk back for this long
  const POT_BUY_WAIT_MS = 4000;               // the server's answer to one buy
  let potNoCoinUntil = 0;

  // the cheapest red potion's price; coins + what the junk sells for
  function redPrice() { const L = ['red', 'red_m', 'red_l'].map(potItem).filter(Boolean).map(x => x.price || 0).filter(x => x > 0); return L.length ? Math.min(...L) : 0; }
  function junkCoins(p) { try { return JunkSale.list(p).reduce((n, x) => n + (x.price || 0), 0); } catch { return 0; } }
  function potItem(id) { return (nc()?.Shop?.POTIONS || []).find(q => q.id === id) || null; }
  function potHave(p, id) { const it = potItem(id); return it ? (p[it.key] | 0) : 0; }
  function potCountOf(p, color) { try { return nc()?.POT?.count?.(p, color) ?? 0; } catch { return 0; } }

  // a colour the bot drinks is gone and nothing will buy it (not set, or no coins for it): say so, every 5 min
  let potWarnAt = 0;
  function potionWarn(p) {
    if (Date.now() - potWarnAt < 5 * 60000) return;
    const N = nc(), out = [];
    for (const [color, label] of [['red', 'ยาแดง'], ['blue', 'ยาฟ้า']]) {
      if (potCountOf(p, color) > 0) continue;
      const ids = POT_IDS.filter(id => id.startsWith(color) && potSet(id));
      if (!ids.length) { out.push(`${label}หมดแล้ว แต่ยังไม่ได้ตั้งค่าซื้อยา (แท็บยา → ตั้งค่าซื้อยา)`); continue; }
      const cheapest = Math.min(...ids.map(id => potItem(id)?.price || Infinity));
      if ((p.coins || 0) < cheapest) out.push(`${label}หมดแล้ว แต่เหรียญไม่พอซื้อ (มี ${p.coins || 0})`);
      else if (Date.now() < potNoCoinUntil) out.push(`${label}หมดแล้ว รอซื้อรอบถัดไป`);
    }
    if (!out.length) return;
    potWarnAt = Date.now();
    for (const m of out) log(m);
    setStatus(out[0]);
  }

  // potion ids at/below their "go buy" line that we could afford at least one of
  function potsToBuy() {
    const p = gm()?.player, N = nc(), P = settings.pot;
    if (!p || !N?.Shop?.buy || Date.now() < potNoCoinUntil) return [];
    return POT_IDS.filter(id => {
      const c = P.items[id], it = potItem(id);
      // worth the walk only when the coins buy a real batch (5 bottles, or all that's missing) — a new hero with a
      // few coins walked to camp every few minutes for one bottle
      const want = Math.max(1, Math.min(5, c.to - potHave(p, id)));
      return !!it && c.to > c.at && potHave(p, id) <= c.at && (p.coins || 0) >= it.price * want;
    });
  }

  // standing at Uncle Coco: top each low potion up to its "buy up to" number (100 per buy is the shop's limit)
  // At Uncle Coco every set potion is topped up to its "buy up to", not only the one that called the trip — one walk
  // instead of another one soon after. The ones at/below their line go first, in case the coins run short.
  async function buyPotions() {
    const g = gm(), N = nc(), p = g?.player, P = settings.pot;
    if (!P || !p || !N?.Shop?.buy) return;
    let bought = 0;
    const order = POT_IDS.filter(potSet).sort((a, b) => (potHave(p, a) <= P.items[a].at ? 0 : 1) - (potHave(p, b) <= P.items[b].at ? 0 : 1));
    for (const id of order) {
      const c = P.items[id], item = potItem(id);
      if (!item || potHave(p, id) >= c.to) continue;
      for (let tries = 0; tries < 6 && running; tries++) {
        const have = potHave(p, id);
        const need = Math.min(N.Shop.BUY_MAX || 100, 100, c.to - have, Math.floor((p.coins || 0) / item.price));
        if (need < 1) {
          if (have < c.to) { log(`เหรียญไม่พอซื้อ${item.name} (มี ${p.coins || 0})`); potNoCoinUntil = Date.now() + POT_NO_COIN_COOLDOWN_MS; }
          break;
        }
        await sleep(humanDelay(REACT_MIN, REACT_MAX));
        if (!N.Shop.buy(g, id, need)) { log(`ซื้อ${item.name}ไม่ได้`); break; }
        const t0 = Date.now();
        while (potHave(p, id) <= have && Date.now() - t0 < POT_BUY_WAIT_MS) await sleep(200);
        const got = potHave(p, id) - have;
        if (got <= 0) { log(`ซื้อ${item.name}ไม่สำเร็จ`); break; }
        bought += got;
        log(`ซื้อ${item.name} ${got} ขวด (มี ${potHave(p, id)})`);
      }
    }
    if (bought) stats.potsBought = (stats.potsBought || 0) + bought;
  }

  // ─── Junk sale at Uncle Coco: the bag's and the storage's junk, sold with the hand's own calls ───
  // The same calls the game's own AUTO Premium round sells with (js/autopremium.js trade()): NC.GEAR.sellMany for gear
  // pieces, NC.Econ.sell for materials (it only quotes and books the sale: the coins and the count are put right here,
  // as that round does, and the page's bridge sends the trade). The storage gives back with the storage window's own
  // calls: NC.MatStore.send('take', id, n) for materials, { action: 'store', kind: 'take', copyId } for a piece.
  // Junk, as that round's sale filter has it:
  //   materials — plain monster parts (mat_) whose base price is under the line (the game's own junk line is 50), never a
  //     valuable part (mat_vp_), a rare one, a kept one, one Uncle Coco won't buy, a stone / rune / card / key, one the
  //     player locked in the bag, one a quest or a daily delivery still asks for, nor one marked "keep" here; the free
  //     units only (bound ones can't be sold to Uncle Coco)
  //   gear — a piece at or under the rarity line, not worn, not refined, not moonlit, bound, locked or protected, with
  //     fewer than 2 option rows, never a legend or fashion (and hair / life tools are in no group)
  const JUNK_SLOTS = ['weapon', 'hat', 'top', 'robe', 'pants', 'shoes', 'cape', 'shield', 'acc', 'glasses'];
  const JUNK_RANK = { common: 0, rare: 1, epic: 2 };
  const JUNK_MAT_LINES = [0, 5, 10, 20, 50, 100, 200];
  const JUNK_TAKE_WAIT_MS = 6000;
  const JUNK_CARRY_PCT = 0.85; // a batch out of the storage fills the bag up to this share of what he can carry (90%: AUTO stops)
  const JunkSale = (() => {
    let busy = false, walkWatch = 0;
    const MAT = () => nc()?.MATERIALS || {};
    const S = () => settings.junk;
    const free = (p, id) => { const B = nc()?.Bound; try { return B ? (B.npcFree || B.free)(p, 'mat:' + id) | 0 : p.mats?.[id] | 0; } catch { return p.mats?.[id] | 0; } };
    const storeFree = (p, id) => {
      const total = p.matStore?.[id] | 0, M = MAT()[id], B = nc()?.Bound;
      if (!total || M?.bound) return { n: 0, part: 0 };
      let part = 0; try { part = B?.part ? Math.min(total, B.part(p, 'mat:' + id, 'store') | 0) : 0; } catch {}
      return { n: total - part, part };
    };
    function questWants(p, id) {
      const N = nc();
      try { if (N.questMatGap && N.questMatGap(p, id, 0.5) === 1) return true; } catch {}
      const daily = N.Quests?.state?.daily;
      if (daily) for (const k in daily) for (const d of daily[k] || []) if (d && d.kind === 'deliver' && d.id === id && !d.done) return true;
      return false;
    }
    function junkMat(p, id) {
      const N = nc(), M = MAT()[id], line = S().mat | 0;
      if (!line || !M || id.slice(0, 4) !== 'mat_' || /^mat_vp_/.test(id) || M.rare || M.keep || M.noNpc || M.bound) return false;
      if (id === 'mat_opt_stone' || id === 'mat_polish' || /^bl_(rune|card)_/.test(id) || /(^|_)key(_|$)/.test(id)) return false;
      if ((N.LootFilter?.RULES?.always || []).includes(id) || (S().keep || []).includes(id)) return false;
      try { if (N.invLocked && N.invLocked(id)) return false; } catch {}
      const base = M.base != null ? M.base : M.price || 0;
      return base > 0 && base < line && !questWants(p, id);
    }
    // a gear piece within the rarity line: '' when it's junk, else why it stays (shown in the window); null = not in the line
    function gearWhy(p, c) {
      const N = nc(), G = N.GEAR, it = c && N.ITEMS?.[c.id], top = JUNK_RANK[S().gear];
      if (top === undefined || !it || !JUNK_SLOTS.includes(it.slot)) return null;
      const r = JUNK_RANK[it.rarity];
      if (r === undefined || r > top) return null; // (legend, fashion: never)
      try { if (G.wornUids(p).has(c.u)) return 'สวมอยู่'; } catch { return 'อ่านข้อมูลไม่ได้'; }
      if (c.ref > 0) return `ตีบวก +${c.ref}`;
      const rows = (c.rows && c.rows.length) || 0;
      if (rows >= 2) return `มีออปชั่น ${rows} แถว`;
      if (c.bd) return 'ผูกตัว';
      if (c.lk) return 'ล็อกไว้';
      if (c.sh) return 'ของแสงจันทร์';
      try { if (G.kept && G.kept(c)) return 'ล็อกไว้ในกระเป๋า'; if (G.noSale && G.noSale(c)) return 'เกมห้ามขาย'; } catch {}
      return '';
    }
    const junkGear = (p, c) => gearWhy(p, c) === '';
    // gear the game keeps as a kind, not a piece (p.owned: most glasses and shields): sold whole by NC.KindSale
    function junkKind(p, id) {
      const N = nc(), it = N.ITEMS?.[id], top = JUNK_RANK[S().gear], r = it && JUNK_RANK[it.rarity];
      if (top === undefined || r === undefined || r > top || !JUNK_SLOTS.includes(it.slot)) return false;
      try { return !!N.KindSale?.can?.(p, id); } catch { return false; }
    }
    const kindPrice = id => { try { return nc().KindSale.price(id) | 0; } catch { return 0; } };
    // the pieces within the line that stay, and why (the window lists them)
    function skipped(p) {
      const G = nc()?.GEAR, out = [];
      if (!p || !G) return out;
      const look = (cs, where) => { for (const c of cs || []) { const w = gearWhy(p, c); if (w) out.push({ id: c.id, where, why: w }); } };
      look(G.bag?.(p), 'bag');
      if (S().store) look(G.store?.(p), 'store');
      return out;
    }
    const matPrice = (p, id, n) => { try { return nc().Econ.quote(id, n, p) | 0; } catch { return 0; } };
    const gearPrice = c => { try { return nc().GEAR.salePrice(c) | 0; } catch { return 0; } };
    // what would be sold now: [{ kind: 'mat' | 'gear', where: 'bag' | 'store', id, n, price, c }]
    function list(p) {
      const out = [];
      if (!p) return out;
      for (const id of Object.keys(p.mats || {}).sort()) {
        const n = free(p, id);
        if (n > 0 && junkMat(p, id)) out.push({ kind: 'mat', where: 'bag', id, n, price: matPrice(p, id, n) });
      }
      const G = nc()?.GEAR;
      for (const c of (G?.bag?.(p) || [])) if (junkGear(p, c)) out.push({ kind: 'gear', where: 'bag', id: c.id, n: 1, c, price: gearPrice(c) });
      if (p.owned && typeof p.owned[Symbol.iterator] === 'function') {
        for (const id of p.owned) if (junkKind(p, id)) out.push({ kind: 'gear', where: 'kind', id, n: 1, price: kindPrice(id) });
      }
      if (S().store) {
        for (const id of Object.keys(p.matStore || {}).sort()) {
          const { n } = storeFree(p, id);
          if (n > 0 && junkMat(p, id)) out.push({ kind: 'mat', where: 'store', id, n, price: matPrice(p, id, n) });
        }
        for (const c of (G?.store?.(p) || [])) if (junkGear(p, c)) out.push({ kind: 'gear', where: 'store', id: c.id, n: 1, c, price: gearPrice(c) });
      }
      return out;
    }
    const canTrade = g => { try { return !!nc()?.Shop?.canTrade?.(g); } catch { return false; } };
    const online = () => !!nc()?.OnlineWorld?.ready;

    // sell one material stack from the bag: Econ.sell books it, the count and the coins are put right here
    function sellMat(g, p, id, n) {
      const got = nc().Econ.sell(g, id, n) | 0;
      if (got <= 0) return 0;
      p.mats[id] = Math.max(0, (p.mats[id] | 0) - n);
      p.coins = (p.coins || 0) + got;
      return got;
    }
    // how many pieces of `id` fit in the bag before it gets heavy (NC.Weight: every piece weighs, the storage doesn't)
    function carryRoom(p, id) {
      const W = nc()?.Weight;
      let L = null, unit = 1;
      try { L = W?.of?.(p); unit = Math.max(1, W?.matUnit?.(id) || 1); } catch {}
      if (!L || !(L.cap > 0)) return 2000;
      return Math.max(0, Math.floor((L.cap * JUNK_CARRY_PCT - L.w) / unit));
    }
    async function takeMat(g, p, id, n, part) {
      const N = nc(), before = p.mats?.[id] | 0;
      try { if (N.matFull && N.matFull(p, id, n)) n = Math.max(0, 9999 - before); } catch {}
      n = Math.min(n, carryRoom(p, id));
      if (n <= 0) return 0;
      if (!N.MatStore.send('take', id, n, part > 0 ? 'o' : undefined)) return 0;
      const t0 = Date.now();
      while ((p.mats?.[id] | 0) <= before && Date.now() - t0 < JUNK_TAKE_WAIT_MS) await sleep(150);
      return Math.max(0, (p.mats?.[id] | 0) - before);
    }
    async function takeGear(g, p, cs) {
      const N = nc(), G = N.GEAR;
      let room = 0; try { room = Math.max(0, G.bagCap(p) - G.bag(p).filter(c => !G.wornUids(p).has(c.u)).length); } catch {}
      const want = cs.slice(0, room);
      if (!want.length) return [];
      for (const c of want) {
        if (online()) N.OnlineWorld.send({ action: 'store', kind: 'take', copyId: c.u });
        else { try { G.withdraw(g, c.u); } catch {} }
      }
      const t0 = Date.now(), has = () => new Set(G.bag(p).map(c => c.u));
      while (want.some(c => !has().has(c.u)) && Date.now() - t0 < JUNK_TAKE_WAIT_MS + want.length * 300) await sleep(200);
      const now = has();
      return want.filter(c => now.has(c.u)).map(c => c.u);
    }

    // standing at Uncle Coco: everything junk in the bag, then (when set) in the storage. → { coins, mats, gear }
    async function sellNow(why, auto) {
      const g = gm(), p = g?.player, N = nc();
      const out = { coins: 0, mats: 0, gear: 0 };
      if (busy || !p || !N?.Econ?.sell || !N.GEAR) return out;
      if (!canTrade(g)) { log('ขายขยะได้เฉพาะตอนยืนข้างลุงโกโก้'); return out; }
      busy = true;
      try {
        const start = list(p);
        if (!start.length) { log(`${why ? `${why}: ` : ''}ไม่มีขยะให้ขาย`); return out; }
        log(`${why ? `${why}: ` : ''}ขายขยะ ${start.length} อย่าง`);
        // the bag's gear
        const uids = start.filter(x => x.kind === 'gear' && x.where === 'bag').map(x => x.c.u);
        if (uids.length) {
          const r = N.GEAR.sellMany(g, uids) || {};
          out.gear += r.n | 0; out.coins += r.got | 0;
          await sleep(1600);
        }
        // the bag's materials
        const bagMats = start.filter(x => x.kind === 'mat' && x.where === 'bag');
        for (const x of bagMats) {
          if (!canTrade(g)) break;
          const got = sellMat(g, p, x.id, Math.min(x.n, free(p, x.id)));
          if (got > 0) { out.mats += x.n; out.coins += got; }
        }
        if (bagMats.length) { try { N.saveGame?.(g); } catch {} await sleep(1800 + 300 * bagMats.length); }
        // the storage: a batch out (as much as the bag carries without getting heavy: a stack of thousands at once was more
        // than a hero can carry, and nothing came out), sold, the next batch, the next stack
        for (const x of start.filter(y => y.kind === 'mat' && y.where === 'store')) {
          const name = MAT()[x.id]?.name || x.id;
          for (let batch = 0; batch < 40; batch++) {
            if (!canTrade(g) || (auto && !running)) break;
            const sf = storeFree(p, x.id);
            if (sf.n <= 0) break;
            if (carryRoom(p, x.id) < 1) { log(`กระเป๋าหนักเกินจะเบิก${name} (ฝากของก่อนแล้วกดขายอีกครั้ง)`); break; }
            const took = await takeMat(g, p, x.id, sf.n, sf.part);
            if (!took) { log(`เบิก${name}จากคลังไม่ได้ (เหลือในคลัง ${sf.n.toLocaleString('th-TH')} ชิ้น · ดูข้อความของเกมว่าเพราะอะไร)`); break; }
            await sleep(humanDelay(250, 500));
            const got = sellMat(g, p, x.id, Math.min(took, free(p, x.id)));
            if (got > 0) { out.mats += took; out.coins += got; }
            else { log(`ขาย${name}ไม่ได้`); break; }
            try { N.saveGame?.(g); } catch {}
            await sleep(humanDelay(1200, 1800)); // (the page's bridge sends the sale before the next batch comes out)
          }
        }
        // the kinds (one sale each, the server pays: online only)
        for (const x of start.filter(y => y.where === 'kind')) {
          if (!canTrade(g)) break;
          let ok = false; try { ok = !!N.KindSale.sell(g, x.id); } catch {}
          if (ok) { out.gear++; out.coins += x.price; } else log(`ขาย${N.ITEMS?.[x.id]?.name || x.id}ไม่ได้`);
          await sleep(humanDelay(400, 700));
        }
        const storeGear = start.filter(x => x.kind === 'gear' && x.where === 'store').map(x => x.c);
        for (let i = 0; i < storeGear.length && canTrade(g);) {
          const got = await takeGear(g, p, storeGear.slice(i));
          if (!got.length) { log('เบิกอุปกรณ์จากคลังไม่ได้ (กระเป๋าอุปกรณ์เต็ม?)'); break; }
          i += got.length;
          await sleep(humanDelay(300, 600));
          const r = N.GEAR.sellMany(g, got) || {};
          out.gear += r.n | 0; out.coins += r.got | 0;
          await sleep(1600);
        }
        stats.junkCoins = (stats.junkCoins || 0) + out.coins;
        log(`ขายขยะแล้ว: วัสดุ ${out.mats.toLocaleString('th-TH')} ชิ้น อุปกรณ์ ${out.gear} ชิ้น ได้ ${out.coins.toLocaleString('th-TH')} เหรียญ`);
        return out;
      } catch (e) {
        log(`ขายขยะสะดุด: ${e?.message || e}`);
        return out;
      } finally { busy = false; }
    }

    // the button: sell at once next to Uncle Coco; else the bot's trip (running) or a walk there and a sale on arrival
    let wanted = false;
    function request() {
      const g = gm(), N = nc();
      if (!g?.player) return;
      if (canTrade(g)) { sellNow('กดขายขยะ'); return; }
      if (running) { wanted = true; log('จะไปขายขยะที่ลุงโกโก้ในรอบถัดไป'); return; }
      if (!N?.Travel?.go) { log('เดินไปลุงโกโก้ไม่ได้'); return; }
      const sp = shopSpot();
      try { N.Travel.go(g, { map: 'camp', x: sp.x, y: sp.y, r: Math.max(60, sp.talk - 80), name: 'ลุงโกโก้' }); } catch { log('เดินไปลุงโกโก้ไม่ได้'); return; }
      log('เดินไปขายขยะที่ลุงโกโก้');
      clearInterval(walkWatch);
      const t0 = Date.now();
      walkWatch = setInterval(() => {
        const gg = gm();
        if (canTrade(gg)) { clearInterval(walkWatch); try { if (nc().Travel.on) nc().Travel.stop(); } catch {} sellNow('กดขายขยะ'); }
        else if (Date.now() - t0 > SELL_TIMEOUT_MS || (!nc()?.Travel?.on && Date.now() - t0 > 5000 && !nearShop())) { clearInterval(walkWatch); log('ไปไม่ถึงลุงโกโก้ ยกเลิกการขายขยะ'); }
      }, 700);
    }
    const takeWanted = () => { const w = wanted; wanted = false; return w; };
    return { list, skipped, sellNow, request, takeWanted, get wanted() { return wanted; }, get busy() { return busy; } };
  })();
  function junkSummary(p) {
    if (!p) return '';
    const L = JunkSale.list(p), J = settings.junk;
    const rule = `วัสดุราคาต่ำกว่า ${J.mat || '-'}${J.gear ? ` + อุปกรณ์${({ common: 'ธรรมดา', rare: 'หายากลงไป', epic: 'มหากาพย์ลงไป' })[J.gear]}` : ''}`;
    if (!J.mat && !J.gear) return 'ยังไม่ได้ตั้ง บอทจะไม่ขายอะไร';
    if (!L.length) return `${rule} · ตอนนี้ไม่มีขยะ`;
    return `${rule} · ขายได้ ${L.length} อย่าง ราว ${L.reduce((n, x) => n + x.price, 0).toLocaleString('th-TH')} เหรียญ`;
  }

  // ─── Junk window: same frame; what would be sold now, where it is, what it pays; the rules; sell now ───
  const JunkWindow = (() => {
    const CSS = PLANNER_CSS + `
      .info { display:flex; align-items:center; gap:14px; flex-wrap:wrap; min-height:33px; padding:4px 13px; flex:none; background:#EEF1F6;
        border-bottom:1px solid #CFD6E3; font:500 11.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .list.junk { grid-template-columns:1fr; gap:0; padding:6px 12px 14px; }
      .jr { display:grid; grid-template-columns:34px minmax(0,1fr) 70px 90px 64px; column-gap:10px; align-items:center; min-height:42px; padding:4px 6px;
        border-top:1px dotted #E3E8F1; font:600 12px "Noto Sans Thai",sans-serif; }
      .jr img { width:30px; height:30px; object-fit:contain; }
      .jr .nm small { display:block; font:500 10.5px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .jr .n, .jr .pr2 { text-align:right; font:700 12.5px "Baloo 2",sans-serif; }
      .jr .wh { font:600 10.5px/18px "Noto Sans Thai",sans-serif; text-align:center; padding:0 6px; background:#F1F4F9; color:#4A5578; }
      .jr .wh.st { background:#FFF7DA; color:#A86400; }
      .jr button { height:24px; padding:0 8px; border:0; background:linear-gradient(#fff,#E4E9F2); box-shadow:inset 0 0 0 1px #A9B4C9; color:#4A5578; font:600 11px "Noto Sans Thai",sans-serif; }
      .hd2 { display:grid; grid-template-columns:34px minmax(0,1fr) 70px 90px 64px; column-gap:10px; padding:2px 6px; font:600 10.5px "Noto Sans Thai",sans-serif; color:#8088A0; }
      .hd2 span:nth-child(n+3) { text-align:right; }
      .side2 { flex:1; overflow-y:auto; padding:10px 12px; font:500 12px/1.5 "Noto Sans Thai",sans-serif; color:#3A4160; }
      .side2 h5 { margin:12px 0 6px; font:700 12px "Noto Sans Thai",sans-serif; } .side2 h5:first-child { margin-top:0; }
      .seg2 { display:flex; flex-wrap:wrap; gap:3px; }
      .seg2 button { height:26px; padding:0 9px; border:0; background:#fff; box-shadow:inset 0 0 0 1px #A9B4C9; color:#4A5578; font:600 11.5px "Noto Sans Thai",sans-serif; }
      .seg2 button[aria-pressed="true"] { background:#2586DC; color:#fff; box-shadow:inset 0 0 0 1px #1B6FBD; }
      .row2 { display:flex; justify-content:space-between; gap:8px; padding:5px 0; border-bottom:1px dotted #E3E8F1; }
      .row2 b { font:700 13px "Baloo 2",sans-serif; }
      .kp { display:flex; flex-wrap:wrap; gap:4px; }
      .kp button { display:inline-flex; align-items:center; gap:4px; height:24px; padding:0 7px; border:0; background:#E2F5E8; color:#1E7A3D; font:600 11px "Noto Sans Thai",sans-serif; }
      .kp img { width:16px; height:16px; }
      .note2 { margin-top:10px; font-size:11px; color:#6B748C; }
      .sk2 { margin-top:14px; } .sk2 h6 { margin:0 0 2px; padding:0 6px; font:700 12px "Noto Sans Thai",sans-serif; color:#6B748C; }
      .jr.dim { opacity:.75; } .jr.dim .nm small { color:#A86400; }
      @media (max-width:860px) { .jr, .hd2 { grid-template-columns:30px minmax(0,1fr) 56px 64px; } .jr .wh, .hd2 .whh { display:none; } }`;
    const esc = tipEsc;
    let host = null, root = null, timer = 0, lastKey = '';
    const N = () => nc() || {};
    const save = patch => { saveSettings({ ...settings, junk: { ...settings.junk, ...patch } }); render(true); };
    const iconCache = new Map();
    function icon(x) {
      const k = x.kind + ':' + x.id;
      if (!iconCache.has(k)) {
        let src = '';
        try { src = x.kind === 'mat' ? N().matIcon(x.id) || '' : N().itemIcon(x.id, 48).toDataURL(); } catch {}
        iconCache.set(k, src);
      }
      return iconCache.get(k);
    }
    const nameOf = x => (x.kind === 'mat' ? N().MATERIALS?.[x.id]?.name : N().ITEMS?.[x.id]?.name) || x.id;
    const rarTh = id => N().RARITY?.[N().ITEMS?.[id]?.rarity]?.th || '';

    function render(force) {
      if (!root || host.hidden) return;
      const g = gm(), p = g?.player;
      if (!p) return;
      const L = JunkSale.list(p), J = settings.junk;
      const key = JSON.stringify([J, L.map(x => [x.kind, x.where, x.id, x.n, x.price]), JunkSale.busy, p.coins | 0]);
      if (!force && key === lastKey) return;
      lastKey = key;
      const total = L.reduce((n, x) => n + x.price, 0), near = !!N().Shop?.canTrade?.(g);
      root.querySelector('.sub').textContent = L.length ? `${L.length} อย่าง ราว ${total.toLocaleString('th-TH')} เหรียญ` : 'ไม่มีขยะ';
      root.querySelector('.pts').innerHTML = `เหรียญ <b>${(p.coins | 0).toLocaleString('th-TH')}</b>`;
      const rows = L.map(x => `<div class="jr"><img src="${esc(icon(x))}" alt="">
          <span class="nm">${esc(nameOf(x))}<small>${x.kind === 'gear' ? `อุปกรณ์${rarTh(x.id) ? ` · ${esc(rarTh(x.id))}` : ''}` : `วัสดุ · ราคาตั้งต้น ${N().MATERIALS?.[x.id]?.base ?? '-'}`}</small></span>
          <span class="wh${x.where === 'store' ? ' st' : ''}">${x.where === 'store' ? 'ในคลัง' : 'ในตัว'}</span>
          <span class="pr2">${x.price.toLocaleString('th-TH')}${x.n > 1 ? `<small style="display:block;font:500 10px 'Noto Sans Thai',sans-serif;color:#6B748C">${x.n.toLocaleString('th-TH')} ชิ้น</small>` : ''}</span>
          ${x.kind === 'mat' ? `<button type="button" data-act="keep" data-id="${esc(x.id)}" title="ไม่ขายวัสดุนี้">เก็บไว้</button>` : '<span></span>'}</div>`).join('');
      const skip = JunkSale.skipped(p);
      const skipHtml = skip.length ? `<div class="sk2"><h6>อุปกรณ์ในเกรดที่ตั้ง แต่ไม่ขาย (${skip.length} ชิ้น)</h6>${skip.map(x =>
        `<div class="jr dim"><img src="${esc(icon({ kind: 'gear', id: x.id }))}" alt=""><span class="nm">${esc(nameOf({ kind: 'gear', id: x.id }))}<small>${esc(x.why)}</small></span><span class="wh${x.where === 'store' ? ' st' : ''}">${x.where === 'store' ? 'ในคลัง' : 'ในตัว'}</span><span></span><span></span></div>`).join('')}</div>` : '';
      root.querySelector('.list').innerHTML = `<div class="hd2"><span></span><span>ของ</span><span class="whh">อยู่ที่</span><span>ได้ (เหรียญ)</span><span></span></div>` +
        (rows || `<div class="empty">ไม่มีของที่เข้าเกณฑ์ขยะ ${J.mat || J.gear ? 'ลองปรับเกณฑ์ทางขวา' : 'ตั้งเกณฑ์ทางขวาก่อน'}</div>`) + skipHtml;
      const seg = (act, cur, opts) => `<div class="seg2">${opts.map(([v, t]) => `<button type="button" data-act="${act}" data-v="${v}" aria-pressed="${String(cur) === String(v)}">${t}</button>`).join('')}</div>`;
      const keep = (J.keep || []).filter(id => N().MATERIALS?.[id]);
      root.querySelector('.side2').innerHTML = `
        <h5>วัสดุจากมอน: ขายถ้าราคาตั้งต้นต่ำกว่า</h5>
        ${seg('mat', J.mat, JUNK_MAT_LINES.map(v => [v, v ? `${v}` : 'ไม่ขาย']))}
        <h5>อุปกรณ์: ขายถ้าเกรดไม่เกิน</h5>
        ${seg('gear', J.gear, [['', 'ไม่ขาย'], ['common', 'ธรรมดา'], ['rare', 'หายาก'], ['epic', 'มหากาพย์']])}
        <h5>อุปกรณ์: ฝากเข้าคลังถ้าเกรดตั้งแต่</h5>
        ${seg('keepGear', J.keepGear || '', [['', 'ไม่ฝาก'], ['epic', 'มหากาพย์'], ['legend', 'ตำนาน']])}
        <h5>ซ่อมอุปกรณ์ที่ป๋าหมูหริ่ง เมื่อความทนเหลือไม่เกิน</h5>
        ${seg('fix', J.fix | 0, REPAIR_LINES.map(v => [v, v ? `${v}%` : 'ไม่ซ่อม']))}
        <h5>ดึงของจากคลังมาขายด้วย</h5>
        ${seg('store', J.store ? 1 : 0, [[1, 'ดึงมาขาย'], [0, 'ขายแค่ในตัว']])}
        <h5>ขายเองตอนกลับไปลุงโกโก้</h5>
        ${seg('auto', J.auto ? 1 : 0, [[1, 'ขายก่อนฝากของ'], [0, 'ไม่ขายเอง']])}
        ${keep.length ? `<h5>วัสดุที่ตั้งว่าเก็บไว้ (กดเพื่อขายได้อีก)</h5><div class="kp">${keep.map(id => `<button type="button" data-act="unkeep" data-id="${esc(id)}"><img src="${esc(icon({ kind: 'mat', id }))}" alt="">${esc(N().MATERIALS[id].name)} ✕</button>`).join('')}</div>` : ''}
        <div class="row2" style="margin-top:12px"><span>ขายได้ประมาณ</span><b>${total.toLocaleString('th-TH')}</b></div>
        <p class="note2">ไม่ขายเด็ดขาด: ของที่สวมอยู่ ของตีบวก ของล็อก ของผูกตัว ของมีออปชั่น 2 แถวขึ้นไป ของระดับตำนานหรือแฟชั่น วัสดุมีค่า (vp) วัสดุหายาก หินออฟ หินขัดเกรด รูน การ์ด กุญแจ และของที่เควสหรือรายวันยังต้องใช้
          ขายด้วยเหรียญในเกมที่ลุงโกโก้เท่านั้น ราคาจริงขึ้นกับตลาดวันนั้น อุปกรณ์ขายได้ราคาเต็มแค่ 15 ชิ้นแรกของวัน</p>`;
      const go = root.querySelector('[data-act="sell"]');
      go.disabled = !L.length || JunkSale.busy;
      go.textContent = JunkSale.busy ? 'กำลังขาย...' : near ? `ขายเลย (${total.toLocaleString('th-TH')} เหรียญ)` : 'ไปขายที่ลุงโกโก้';
    }

    function build() {
      host = document.createElement('div');
      host.id = 'aq-jk';
      host.hidden = true;
      root = host.attachShadow({ mode: 'open' }); // the game's CSS can't reach in
      root.innerHTML = `<style>${CSS}</style>
        <div class="bg"><div class="win" role="dialog" aria-label="ขายขยะ">
          <div class="tb"><img src="assets/shop/ic_coin.png" alt="">ขายขยะ<span class="sub"></span>
            <span class="pts"></span><button type="button" class="bt" data-act="close">ปิด</button></div>
          <div class="info">ของที่เข้าเกณฑ์ขยะตอนนี้ ทั้งในตัวและในคลัง กด "เก็บไว้" ที่วัสดุที่ไม่อยากขาย</div>
          <div class="main">
            <div class="list junk"></div>
            <div class="plan"><div class="ph">เกณฑ์ขยะ</div><div class="side2"></div>
              <div class="pf"><button type="button" class="bt pr" data-act="sell">ขายเลย</button></div></div>
          </div>
        </div></div>`;
      document.body.appendChild(host);
      root.addEventListener('click', e => {
        if (e.target.classList?.contains('bg')) return close();
        const b = e.target.closest('[data-act]');
        if (!b) return;
        const J = settings.junk, v = b.dataset.v;
        switch (b.dataset.act) {
          case 'close': return close();
          case 'mat': return save({ mat: +v || 0 });
          case 'gear': return save({ gear: JUNK_RANK[v] !== undefined ? v : '' });
          case 'store': return save({ store: v === '1' });
          case 'keepGear': return save({ keepGear: ['epic', 'legend'].includes(v) ? v : '' });
          case 'auto': return save({ auto: v === '1' });
          case 'fix': return save({ fix: REPAIR_LINES.includes(+v) ? +v : 0 });
          case 'keep': return save({ keep: [...new Set([...(J.keep || []), b.dataset.id])] });
          case 'unkeep': return save({ keep: (J.keep || []).filter(id => id !== b.dataset.id) });
          case 'sell': JunkSale.request(); setTimeout(() => render(true), 300); return;
        }
      });
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && host && !host.hidden) close(); });
    }
    function open() { if (!root) build(); host.hidden = false; lastKey = ''; render(true); root.querySelector('[data-act="close"]').focus(); }
    function close() { if (host) host.hidden = true; document.getElementById('aq-junk-open')?.focus(); }
    function tick() { if (root && !host.hidden && Date.now() - timer > 1000) { timer = Date.now(); render(); } }
    return { open, close, tick };
  })();

  // The quest talk window (#qdlg): the game's AUTO presses its big button itself after 3 s, and a mousedown anywhere
  // in it stops that count for good (questauto.js talkCount) — the hero then stood still until the player walked on.
  // So no simClick ever lands inside it; handleTalkWindow() steps in only when the count is held or overdue.
  function inTalkWindow(el) { return !!el?.closest?.('#qdlg'); }

  async function clickDialogs() {
    const targets = [document.getElementById('jn-top'), document.querySelector('.jn-dlg'), document.getElementById('jn-spirit')];
    for (const el of targets) {
      if (el && el.offsetParent !== null && !inTalkWindow(el) && (!el.textContent || el.textContent.trim())) { await simClick(el); return true; }
    }
    return false;
  }

  async function clickQtOk() {
    const el = [...document.querySelectorAll('.qt-box .ok')].find(e => !inTalkWindow(e));
    if (el) { await simClick(el); return true; }
    return false;
  }

  async function clickRewardBtn() {
    for (const btn of document.querySelectorAll('button.ghost.bt.pr')) {
      if (btn.offsetParent !== null && !inTalkWindow(btn) && btn.textContent?.trim() === 'รับรางวัล') { await simClick(btn); return true; }
    }
    return false;
  }

  async function clickAcceptBtn() {
    for (const btn of document.querySelectorAll('button.ghost.bt.pr')) {
      if (btn.offsetParent === null || inTalkWindow(btn) || btn.textContent?.trim() !== 'รับเควส') continue;
      // disabled: the quest is taken from its giver in person (e.g. ตาลูเมน in camp) — press the game's own
      // "พาไปหา…" (data-qgo) beside it instead; a disabled button pressed every 4 s did nothing (story boss MQ15)
      if (btn.disabled) {
        const go = btn.parentElement?.querySelector('button[data-qgo]:not([disabled])');
        if (go && Date.now() - giverGoAt > 20000 && !nc()?.Travel?.on) {
          giverGoAt = Date.now();
          log(`รับเควสได้ที่ผู้ให้เควสเท่านั้น · กด "${go.textContent.trim()}"`);
          await simClick(go);
        }
        continue;
      }
      await simClick(btn); return true;
    }
    return false;
  }
  let giverGoAt = 0;

  let talkSeenAt = 0;
  // let the game press the talk window's button; press it ourselves (a plain .click(), no mousedown) when its count
  // was stopped or it has waited too long, or close a window that only offers "AUTO / go"
  async function handleTalkWindow() {
    const d = document.getElementById('qdlg');
    if (!d || d.hidden || d.offsetParent === null) { talkSeenAt = 0; return false; }
    if (!talkSeenAt) talkSeenAt = Date.now();
    const held = !!d.dataset.qaHold || !nc()?.QuestAuto?.on;
    if (!held && Date.now() - talkSeenAt < TALK_WAIT_MS) { setStatus('รอหน้าต่างเควสกดเอง...'); return true; }
    const btn = d.querySelector('[data-qd="in"]:not([disabled]), [data-qd="sin"]:not([disabled]), [data-qd="take"]:not([disabled]), [data-qd="staken"]:not([disabled])');
    const close = document.getElementById('qd-x');
    if (btn) {
      const handIn = btn.dataset.qd === 'in' || btn.dataset.qd === 'sin';
      if (handIn && questNeedsFee() && !settings.pay) { setStatus('เควสต้องจ่ายเหรียญ · ปิดหน้าต่างไว้ก่อน'); close?.click(); talkSeenAt = 0; return true; }
      await sleep(humanDelay(REACT_MIN, REACT_MAX));
      log(`กด ${btn.textContent.trim().replace(/\s*\(\d+\)$/, '')}`);
      btn.click();
      talkSeenAt = 0; lastMoveAt = Date.now();
      return true;
    }
    if (close && Date.now() - talkSeenAt > TALK_WAIT_MS) { close.click(); talkSeenAt = 0; return true; }
    return false;
  }

  // Stuck watchdog: quest AUTO "on" but the hero hasn't moved for QUEST_STUCK_MS with nothing going on → press AUTO
  // again (what the player did by hand). Fighting, walking, gathering, a window or a dialog all count as busy.
  let lastMoveAt = Date.now(), lastPos = null, handInFails = 0;
  function trackMovement(p) {
    if (!lastPos || Math.hypot(p.x - lastPos.x, p.y - lastPos.y) > 8) { lastPos = { x: p.x, y: p.y }; lastMoveAt = Date.now(); }
  }
  function questLooksStuck(g, N) {
    const p = g.player;
    // QuestAuto.busy(): walking, a job (garden wait, gathering) or the farm — the game is doing something on purpose
    let busy = false;
    try { busy = !!N.QuestAuto?.busy?.(); } catch {}
    if (busy || N.Travel?.on || N.Auto?.on || p.lifeAct || p.sit || g.paused || g.hold) { lastMoveAt = Date.now(); return false; }
    const d = document.getElementById('qdlg');
    if (d && !d.hidden && d.offsetParent !== null) return false;
    return Date.now() - lastMoveAt > QUEST_STUCK_MS;
  }
  async function kickQuestAuto(N, why) {
    log(`AUTO เควสค้าง${why ? ` (${why})` : ''} · กดใหม่`);
    try { N.QuestAuto?.stop?.(); } catch {}
    await sleep(humanDelay(300, 700));
    try { N.QuestAuto?.start?.(); } catch {}
    lastMoveAt = Date.now();
  }



  // ─── Low-HP escape ───
  // HP under ESCAPE_HP with a monster after us and no red potion to drink now (none left, or its cooldown still
  // running) → stop fighting, walk away from the monsters (a click on the ground, the game's own travel), dash once
  // the hero faces that way, and keep going until HP is back over ESCAPE_DONE_HP, the monsters are left behind or
  // ESCAPE_MAX_MS is over. With no red potion at all and still in danger after an escape → back to camp.
  const Escape = (() => {
    const SWARM_N = 3, SWARM_HP = 0.4;
    const ESCAPE_HP = 0.25, ESCAPE_DONE_HP = 0.45, ESCAPE_MAX_MS = 6000, ESCAPE_GAP_MS = 8000;
    const AFTER_R = 420, CLEAR_OF_R = 520, RUN_DIST = 550;
    let on = false, until = 0, nextOk = 0, dashAt = 0, runs = 0, mode = '', runTo = null;
    const me = () => nc()?.Online?.userId;
    const chasers = (g, p, r) => (g.enemies || []).filter(e => e && e.hp > 0 && !e.dead && Math.hypot(e.x - p.x, e.y - p.y) < r
      && (Math.hypot(e.x - p.x, e.y - p.y) < THREAT_CLOSE_R || isAfterMe(e, p)));
    function spot(g, p, mobs) {
      let ax = 0, ay = 0;
      for (const e of mobs) { const d = Math.max(40, Math.hypot(p.x - e.x, p.y - e.y)); ax += (p.x - e.x) / d; ay += (p.y - e.y) / d; }
      const n = Math.hypot(ax, ay) || 1;
      ax /= n; ay /= n;
      const M = nc()?.MAPS?.[g.mapId] || {};
      // a safe zone not behind the monsters is better than open ground
      const r = Array.isArray(M.safe) ? M.safe : [];
      for (let i = 0; i + 3 < r.length; i += 4) {
        const cx = (r[i] + r[i + 2]) / 2, cy = (r[i + 1] + r[i + 3]) / 2, d = Math.hypot(cx - p.x, cy - p.y);
        if (d < 1600 && ((cx - p.x) * ax + (cy - p.y) * ay) / d > 0.2) return { x: cx, y: cy };
      }
      const W = M.W || 1e5, H = M.H || 1e5, pad = 80;
      return { x: Math.max(pad, Math.min(W - pad, p.x + ax * RUN_DIST)), y: Math.max(pad, Math.min(H - pad, p.y + ay * RUN_DIST)) };
    }
    function potReady(p) { return potCountOf(p, 'red') > 0 && !(p.cd?.pot > 0.8); }
    function start(g, p, mobs) {
      const N = nc(), A = N?.Auto;
      on = true; until = Date.now() + ESCAPE_MAX_MS; runs++; mode = gatherMode();
      try { if (A?.on) A.stop(g); } catch {}
      try { if (N?.QuestAuto?.on) N.QuestAuto.stop(); } catch {}
      try { if (p.lifeAct) N?.Life?.stopWork?.(g, p, ''); } catch {}
      const to = spot(g, p, mobs); runTo = to;
      try { N?.Travel?.go?.(g, { map: g.mapId, x: to.x, y: to.y, r: 30, clickMove: true }); } catch {}
      dashAt = Date.now() + humanDelay(160, 380);
      log(`เลือดเหลือ ${Math.round(p.hp / p.maxHp * 100)}% ${potCountOf(p, 'red') ? 'ยายังติดคูลดาวน์' : 'ยาแดงหมด'} · ถอยหนีมอน ${mobs.length} ตัว`);
    }
    function finish(g, p, why) {
      on = false; nextOk = Date.now() + ESCAPE_GAP_MS;
      const N = nc();
      try { if (N?.Travel?.on) N.Travel.stop(); } catch {}
      log(`ถอยเสร็จ (${why}) · HP ${Math.round(p.hp / p.maxHp * 100)}%`);
      if (!potCountOf(p, 'red') && p.hp < p.maxHp * ESCAPE_DONE_HP && chasers(g, p, CLEAR_OF_R).length && g.mapId !== 'camp') {
        log('ยาแดงหมดและยังโดนตาม · กลับค่าย');
        retreating = true; retreatStartedAt = Date.now(); goHome(); return;
      }
      if (mode === 'quest') { try { N?.QuestAuto?.start?.(); } catch {} }
      // hunt / gather: their own tick turns the fight back on
    }
    function tick() {
      const g = gm(), p = g?.player;
      if (!running || !p || p.dead > 0) { if (on) on = false; return; }
      const now = Date.now();
      if (on) {
        setStatus(`ถอยหนี... HP ${Math.round(p.hp / p.maxHp * 100)}%`);
        if (dashAt && now >= dashAt) { dashAt = 0; const D = nc()?.DASH; if (D && !(p.cd?.dash > 0) && !p.dash && runTo && pointMouseAt(g, runTo.x, runTo.y - 60)) setTimeout(tapShift, humanDelay(60, 140)); }
        if (p.hp >= p.maxHp * ESCAPE_DONE_HP) return finish(g, p, 'เลือดกลับมาแล้ว');
        if (!chasers(g, p, CLEAR_OF_R).length) return finish(g, p, 'พ้นมอนแล้ว');
        if (now > until) return finish(g, p, 'หมดเวลาหนี');
        if (!nc()?.Travel?.on) { const m = chasers(g, p, CLEAR_OF_R); try { const to = spot(g, p, m); nc()?.Travel?.go?.(g, { map: g.mapId, x: to.x, y: to.y, r: 30, clickMove: true }); } catch {} }
        return;
      }
      if (now < nextOk || g.mapId === 'camp' || retreating) return;
      if (p.hp >= p.maxHp * Math.max(ESCAPE_HP, SWARM_HP)) return;
      if (p.hp >= p.maxHp * ESCAPE_HP && chasers(g, p, AFTER_R).length < SWARM_N) return;
      const mobs = chasers(g, p, AFTER_R);
      // swarmed: 3+ on us under 40% HP — a bottle won't outheal that, leave even with one ready (the brain still drinks)
      const swarmed = mobs.length >= SWARM_N && p.hp < p.maxHp * SWARM_HP;
      if (potReady(p) && !swarmed) return; // the potion brain drinks instead
      if (mobs.length) start(g, p, mobs);
    }
    return { tick, active: () => on, runs: () => runs };
  })();

  // ─── Stuck watchdog (every mode) ───
  // Progress = the hero moved, EXP / job EXP / coins / quests / gathered went up, or a fight / gathering / resting is on.
  // No progress for STUCK_MS → step 1, then each STUCK_STEP_MS without progress the next step:
  //   1 stop the travel, restart AUTO (and the quest AUTO in quest mode)
  //   2 forget the spot (hunt: skip this map for 15 min unless in a party; quest: press AUTO again)
  //   3 go back to camp (the retreat flow brings the hero back out)
  // Runs from the guard timer, so a tick hung inside an await is caught as well. Every step goes to the log.
  const StuckWatch = (() => {
    const STUCK_MS = 150000, STUCK_STEP_MS = 60000, CHECK_MS = 1000, MOVE_PX = 30;
    let lastAt = Date.now(), pos = null, sig = '', level = 0, checkAt = 0, acting = false;
    const signature = (p) => [p.lv, p.xp, p.jobLv, p.jobXp, p.coins, stats.questsDone, stats.gathered, stats.deaths].join('|');
    function progress() { lastAt = Date.now(); if (level) log(`หายค้างแล้ว (ถึงขั้นที่ ${level})`); level = 0; }
    function reset() { lastAt = Date.now(); pos = null; sig = ''; level = 0; }
    function busy(g, p) {
      const A = nc()?.Auto;
      if (onBreak || p.dead > 0 || p.lifeAct || p.channel || p.casting) return true;
      if (p.sit) return true; // resting (camp, or a rest between packs)
      if (A?.on && (g.enemies || []).some(e => e && e.hp > 0 && !e.dead && Math.hypot(e.x - p.x, e.y - p.y) < 350)) return true; // fighting
      return false;
    }
    async function act(g) {
      const N = nc(), A = N?.Auto, mode = gatherMode();
      const why = `${Math.round((Date.now() - lastAt) / 1000)} วิไม่คืบหน้า · ${curStatus || '-'}`;
      if (level === 1) {
        log(`ค้าง ขั้น 1: เริ่ม AUTO ใหม่ (${why})`);
        try { if (N?.Travel?.on) N.Travel.stop(); } catch {}
        try { if (A?.on) A.stop(g); } catch {}
        huntRangeKey = '';
        await sleep(humanDelay(400, 900));
        if (mode === 'quest') await kickQuestAuto(N, 'ค้าง');
        else { try { if (A && !A.on) A.toggle(g); } catch {} }
      } else if (level === 2) {
        log(`ค้าง ขั้น 2: เปลี่ยนจุด (${why})`);
        huntHome = null; huntRangeKey = ''; huntTravel = null; crowdSince = 0;
        if (mode === 'hunt' && !partyInfo() && g.mapId !== 'camp') huntSkip.set(g.mapId, Date.now() + HUNT_SKIP_MS);
        if (mode === 'quest') await kickQuestAuto(N, 'ค้างซ้ำ');
      } else if (partyInfo()) { // in a party camp would leave the party: find the leader again instead
        log(`ค้าง ขั้น 3 (ปาร์ตี้): หาหัวหน้าใหม่ (${why})`);
        huntHome = null; huntRangeKey = ''; huntTravel = null;
        try { if (N?.Travel?.on) N.Travel.stop(); } catch {}
        level = 2; lastAt = Date.now() - STUCK_MS - STUCK_STEP_MS;
      } else {
        log(`ค้าง ขั้น 3: กลับค่ายแล้วเริ่มใหม่ (${why})`);
        try { if (A?.on) A.stop(g); } catch {}
        try { N?.QuestAuto?.stop?.(); } catch {}
        selling = false; retreating = true; retreatStartedAt = Date.now();
        goHome();
        level = 2; lastAt = Date.now() - STUCK_MS - STUCK_STEP_MS; // step 3 again only after another STUCK_STEP_MS
      }
    }
    function tick() {
      const now = Date.now();
      if (now < checkAt || acting) return;
      checkAt = now + CHECK_MS;
      const g = gm(), p = g?.player;
      if (!running || !p) { reset(); return; }
      const sg = signature(p);
      if (!pos || Math.hypot(p.x - pos.x, p.y - pos.y) > MOVE_PX || sg !== sig || busy(g, p)) {
        pos = { x: p.x, y: p.y }; sig = sg; progress(); return;
      }
      const idle = now - lastAt;
      const want = idle < STUCK_MS ? 0 : 1 + Math.floor((idle - STUCK_MS) / STUCK_STEP_MS);
      if (want > level) {
        level = want; acting = true;
        act(g).catch(e => log(`แก้ค้างไม่สำเร็จ: ${e?.message || e}`)).finally(() => { acting = false; });
      }
    }
    return { tick, reset };
  })();

  // ─── Death log: where, doing what, and by what (last DEATH_MAX, kept across reloads) ───
  const DeathLog = (() => {
    const KEY = 'aq-deaths', DEATH_MAX = 15;
    let list = [];
    const readList = () => { try { const l = JSON.parse(heroGet(KEY) || '[]'); return Array.isArray(l) ? l : []; } catch { return []; } };
    list = readList();
    const mobName = (e) => String(e.name || e.nm || e.kind || e.type || e.sp || 'มอน').slice(0, 30);
    const dist = (e, p) => Math.hypot(e.x - p.x, e.y - p.y);
    function record(g, p) {
      const N = nc(), me = N?.Online?.userId;
      const near = (g.enemies || []).filter(e => e && e.hp > 0 && !e.dead && dist(e, p) < 450);
      const onMe = near.filter(e => isAfterMe(e, p));
      const k = (onMe.length ? onMe : near).slice().sort((a, b) => dist(a, p) - dist(b, p))[0];
      const killer = k ? `${mobName(k)}${k.lv ? ` Lv ${k.lv}` : ''}${k.boss ? ' (บอส)' : ''}` : 'ไม่เห็นมอนใกล้ๆ';
      const doing = (N?.Travel?.on ? `เดินทาง · ${curStatus || ''}` : (curStatus || '-')).slice(0, 90);
      const entry = { t: Date.now(), map: N?.MAPS?.[g.mapId]?.name || g.mapId, mapId: g.mapId, mode: gatherMode(), lv: p.lv, doing, killer,
        mobs: near.length, onMe: onMe.length, party: !!partyInfo(), pots: potCountOf(p, 'red') };
      list = [entry, ...list].slice(0, DEATH_MAX);
      heroSet(KEY, JSON.stringify(list));
      log(`หมดแรงที่ ${entry.map} · ${killer} · มอนรอบตัว ${entry.mobs} ตัว`);
      paint();
      try { Danger.onDeath(entry.mapId, entry.map); } catch {}
    }
    function paint() {
      const el = document.getElementById('aq-deaths');
      if (!el) return;
      el.replaceChildren(...(list.length ? list : [null]).map(d => {
        const li = document.createElement('li');
        if (!d) { li.textContent = 'ยังไม่มีบันทึก'; return li; }
        const t = document.createElement('time');
        t.textContent = new Date(d.t).toLocaleString('th-TH', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
        li.append(t, document.createTextNode(`${d.map} · ${d.killer} · มอน ${d.mobs} ตัว (ตามเรา ${d.onMe}) · ยาแดงเหลือ ${d.pots}${d.party ? ' · ในปาร์ตี้' : ''} · ตอน: ${d.doing}`));
        return li;
      }));
    }
    function clear() { list = []; heroSet(KEY, '[]'); paint(); }
    function reload() { list = readList(); try { paint(); } catch {} }
    return { record, paint, clear, reload, list: () => list };
  })();

  // ─── Run report: how often each system acted, and what each map gave (since START) ───
  // SysCount: counted from the bot's own log lines (one place, no hooks in every module) plus dashes (they log nothing).
  // MapTally: sampled once a second — time on the map, EXP (as % of a level, level-ups included), coins earned (spending
  // not taken off: the shop's prices are not the map's fault), items that came into the bag, deaths there.
  const SYS_RULES = [
    ['dash', 'พุ่งตัว (Shift)', null],
    ['escape', 'ถอยหนีตอนเลือดต่ำ', /ถอยหนีมอน/],
    ['hot', 'ย้ายจุดเพราะใช้ยาเปลือง', /^ยาแดงหมดไป/],
    ['rest', 'นั่งพักในสนาม', /นั่งพักถึง/],
    ['portal', 'ค้างประตูวาป', /ประตูวาป/],
    ['stuck', 'ค้าง (แก้เอง)', /^ค้าง ขั้น/],
    ['trip', 'กลับลุงโกโก้', /^ถึงลุงโกโก้/],
    ['repair', 'ซ่อมของ', /^ซ่อมของ \d/],
    ['store', 'ฝากอุปกรณ์', /^ฝากอุปกรณ์เข้าคลัง/],
    ['danger', 'ลดเลเวลมอน (ตาย/ใช้ยาเยอะ)', /^ลดเลเวลมอนที่เลือกลง/],
  ];
  const SysCount = (() => {
    let n = {}, last = {};
    function bump(k) { n[k] = (n[k] || 0) + 1; last[k] = Date.now(); }
    function fromLog(msg) { if (!running) return; for (const [k, , re] of SYS_RULES) if (re && re.test(msg)) bump(k); }
    function reset() { n = {}; last = {}; }
    function rows() { return SYS_RULES.map(([k, name]) => ({ k, name, n: n[k] || 0, last: last[k] || 0 })); }
    return { bump, fromLog, reset, rows };
  })();

  const MapTally = (() => {
    let maps = {}, prev = null;
    const itemsOf = (p) => (Array.isArray(p.bag) ? p.bag.length : 0) + Object.values(p.mats || {}).reduce((a, v) => a + (v | 0), 0);
    function reset() { maps = {}; prev = null; }
    function sample() {
      const g = gm(), N = nc(), p = g?.player;
      if (!running || !p || !g.mapId) { prev = null; return; }
      const now = Date.now(), cur = { t: now, map: g.mapId, lv: p.lv | 0, xp: +p.xp || 0, coins: p.coins || 0, items: itemsOf(p) };
      if (prev && prev.map === cur.map && now - prev.t < 5000) {
        const m = maps[cur.map] || (maps[cur.map] = { ms: 0, xpPct: 0, coins: 0, items: 0 });
        m.ms += now - prev.t;
        const need = (lv) => { try { return N?.xpNext ? N.xpNext(lv) : 0; } catch { return 0; } };
        if (cur.lv === prev.lv) { const nd = need(cur.lv); if (nd > 0 && cur.xp > prev.xp) m.xpPct += (cur.xp - prev.xp) / nd * 100; }
        else if (cur.lv > prev.lv) {
          const n0 = need(prev.lv), n1 = need(cur.lv);
          m.xpPct += (n0 > 0 ? Math.max(0, n0 - prev.xp) / n0 * 100 : 0) + (cur.lv - prev.lv - 1) * 100 + (n1 > 0 ? cur.xp / n1 * 100 : 0);
        }
        if (cur.coins > prev.coins) m.coins += cur.coins - prev.coins;
        if (cur.items > prev.items) m.items += cur.items - prev.items;
      }
      prev = cur;
    }
    function rows() {
      const N = nc(), since = stats.startTime || 0, deaths = {};
      try { for (const d of DeathLog.list()) if (d.t >= since && d.mapId) deaths[d.mapId] = (deaths[d.mapId] || 0) + 1; } catch {}
      const ids = new Set([...Object.keys(maps), ...Object.keys(deaths)]);
      return [...ids].map(id => {
        const m = maps[id] || { ms: 0, xpPct: 0, coins: 0, items: 0 }, h = m.ms / 3600000;
        return { id, name: N?.MAPS?.[id]?.name || id, ms: m.ms, xpPct: m.xpPct, coins: m.coins, items: m.items, deaths: deaths[id] || 0,
          xpH: h > 0.02 ? m.xpPct / h : null, coinsH: h > 0.02 ? m.coins / h : null };
      }).sort((a, b) => b.ms - a.ms);
    }
    return { sample, rows, reset };
  })();

  const escR = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function paintReport() {
    const sys = document.getElementById('aq-sys'), mt = document.getElementById('aq-maps');
    if (sys) {
      const ago = (t) => { if (!t) return ''; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'เมื่อกี้' : `${m} นาทีก่อน`; };
      const html = SysCount.rows().map(r => `<li${r.n ? '' : ' class="zero"'}><span>${escR(r.name)}</span><b>${r.n}</b><small>${ago(r.last)}</small></li>`).join('');
      if (sys.innerHTML !== html) sys.innerHTML = html;
    }
    if (mt) {
      const R = MapTally.rows(), f1 = (v) => v == null ? '-' : v.toFixed(v < 10 ? 2 : 1);
      const k = (v) => v == null ? '-' : v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v));
      const mins = (ms) => `${Math.round(ms / 60000)} น.`;
      const body = R.length ? R.map(r => `<tr><th>${escR(r.name)}</th><td>${mins(r.ms)}</td><td>${f1(r.xpH)}</td><td>${k(r.coinsH)}</td><td>${r.items}</td><td${r.deaths ? ' class="bad"' : ''}>${r.deaths}</td></tr>`).join('')
        : '<tr><td colspan="6" class="empty">กด START แล้วจะเริ่มนับ</td></tr>';
      const html = `<thead><tr><th>แมพ</th><th>เวลา</th><th>EXP%/ชม.</th><th>เหรียญ/ชม.</th><th>ของเข้า</th><th>ตาย</th></tr></thead><tbody>${body}</tbody>`;
      if (mt.innerHTML !== html) mt.innerHTML = html;
    }
  }

  // ─── Gear advice (character tab): the build the plan follows, its weapon, and each worn piece's option rows marked ───
  const GEAR_KIND = (slot) => slot === 'weapon' ? 'W' : slot === 'hat' || slot === 'glasses' ? 'H' : /^acc/.test(slot) ? 'A' : 'D';
  const GEAR_SLOTS = [['weapon', 'อาวุธ'], ['hat', 'หมวก'], ['glasses', 'แว่น'], ['top', 'เสื้อ'], ['pants', 'กางเกง'], ['robe', 'เสื้อคลุม'],
    ['cape', 'ผ้าคลุม'], ['shield', 'โล่'], ['acc1', 'เครื่องประดับ 1'], ['acc2', 'เครื่องประดับ 2']];
  const WTYPE_TH = { staff: 'คทา', orb: 'ออร์บ', bow: 'ธนู', katar: 'มีดคู่', dagger: 'มีด', knuckle: 'สนับมือ', qstaff: 'ไม้พลอง', sword: 'ดาบ',
    gsword: 'ดาบใหญ่', mace: 'กระบอง', book: 'คัมภีร์', wire: 'ด้ายเหล็ก', puppet: 'ไม้เชิด',
    spear: 'หอก', lance: 'หอกยาว', axe: 'ขวาน', gaxe: 'ขวานยักษ์', hammer: 'ค้อนยักษ์', dsword: 'ดาบคู่', lantern: 'ตะเกียง', xbow: 'หน้าไม้',
    instrument: 'เครื่องดนตรี', whip: 'แส้', pistol: 'ปืนพก', shotgun: 'ลูกซอง', huuma: 'ดาวยักษ์', scythe: 'เคียวใหญ่', sickle: 'เคียวคู่',
    torch: 'คบเพลิง', bell: 'กระดิ่ง', rod: 'ไม้' };
  // the preset the skill plan was made from (its steps in order), else the first one on this hero's line
  function currentPreset(p) {
    const plan = (settings.skillPlan || []).map(x => x.id + ':' + x.to).join(',');
    const same = BUILD_PRESETS.find(b => b.skills.map(([id, to]) => id + ':' + to).join(',') === plan);
    return { b: same || presetsFor(p)[0] || null, exact: !!same };
  }
  const rowKey = (r) => r.sub ? `${r.k}:${r.sub}` : r.k;
  function optWish(k) {
    const [key, sub] = k.split(':'), O = nc()?.WOPTS?.[key];
    if (!O) return k;
    let st = ''; try { st = sub && O.subTh ? O.subTh(sub) : sub ? sub.toUpperCase() : ''; } catch { st = sub || ''; }
    return st ? `${O.th} ${st}` : O.th;
  }
  function rowText(r) { const O = nc()?.WOPTS?.[r.k]; try { return O?.text ? O.text(r) : `${O?.th || r.k} ${r.v}`; } catch { return `${O?.th || r.k} ${r.v}`; } }
  let gearPaintAt = 0;
  function paintGear() {
    const el = document.getElementById('aq-gear');
    if (!el || el.offsetParent === null || Date.now() - gearPaintAt < 3000) return;
    gearPaintAt = Date.now();
    const N = nc(), p = gm()?.player;
    if (!p) return;
    const { b, exact } = currentPreset(p);
    if (!b || !b.gear) { el.innerHTML = '<p class="aq-hint">ยังไม่มีคำแนะนำอุปกรณ์สำหรับสายอาชีพนี้</p>'; return; }
    const w = N.ITEMS?.[p.equip?.weapon], wt = w?.wtype, okW = b.wtypes.includes(wt);
    let h = `<p class="aq-gnote">บิลด์: <b>${escR(b.name)}</b>${exact ? '' : ' (แนะนำตามสายอาชีพ · ยังไม่ได้ใช้บิลด์นี้ในแผน)'}</p>
      <p class="aq-gnote">อาวุธที่เหมาะ: <b>${escR(b.wtypes.map(t => WTYPE_TH[t] || t).join(' / '))}</b> · ที่ถืออยู่: ${escR(w?.name || 'ไม่มี')}
        <span class="${okW ? 'ok' : 'bad'}">${okW ? '✔ เข้าสาย' : '✘ ไม่ใช่อาวุธของสายนี้'}</span></p><ul class="aq-gl">`;
    for (const [slot, th] of GEAR_SLOTS) {
      const id = p.equip?.[slot];
      if (!id) continue;
      let inst = null; try { inst = N.GEAR?.wornIn?.(p, slot); } catch {}
      const want = b.gear[GEAR_KIND(slot)] || [];
      const rows = (inst?.rows || []).map(r => {
        const good = want.includes(rowKey(r)) || want.includes(r.k);
        return `<span class="${good ? 'ok' : 'meh'}">${good ? '✔' : '–'} ${escR(rowText(r))}</span>`;
      });
      h += `<li><b>${escR(th)}</b> ${escR(N.ITEMS?.[id]?.name || id)}${inst?.ref ? ` +${inst.ref}` : ''}<div>${rows.length ? rows.join('') : '<span class="meh">ไม่มีออฟชัน</span>'}</div></li>`;
    }
    h += '</ul><p class="aq-gnote">ออฟที่ควรหา (เรียงจากสำคัญ):</p><ul class="aq-gl">' +
      [['W', 'อาวุธ'], ['D', 'ชุด / โล่'], ['H', 'หมวก / แว่น'], ['A', 'เครื่องประดับ']].map(([k, th]) =>
        `<li><b>${th}</b> ${escR((b.gear[k] || []).map(optWish).join(' · '))}</li>`).join('') + '</ul>';
    if (el.innerHTML !== h) el.innerHTML = h;
  }

  // ─── Monster arts advice (character tab): the arts (วิชามอน, NC.BL.arts) that fit the hero, from the lines his skill points went into ───
  // Every job and line works the same way: a line's facts (melee/ranged/caster, its elements, auto-attack, crit, area, support, tank)
  // come from its own skills, so a new job needs no table. Arts hit with the higher of ATK/MATK, so the damage kind does not matter here.
  const ART_STYLE = { knight: 'melee', mage: 'caster', archer: 'ranged', rogue: 'melee', priest: 'caster', paladin: 'melee', dragonknight: 'melee',
    archmage: 'caster', warlock: 'caster', ranger: 'ranged', wolfhunter: 'ranged', assassin: 'melee', shinobi: 'ranged', bishop: 'caster', monk: 'melee',
    swordmaster: 'melee', berserker: 'melee', firemage: 'caster', icemage: 'caster', bard: 'ranged', gunslinger: 'ranged', reaper: 'melee',
    puppeteer: 'ranged', lightkeeper: 'caster', wisp: 'caster' };
  const ART_SUPPORT_LINES = new Set(['heal', 'bless', 'team', 'ward', 'mend', 'songs', 'praise']);
  const ART_TANK_LINES = new Set(['guard', 'shield', 'iron', 'bastion']);
  // each family's worth: d damage, a crowds, c control, s staying alive, m moving; and its marks (pull, push, one target, team heal, holy)
  const ART_FAM = { split: { d: 2, a: 1, c: 1, s: 2 }, bomb: { d: 3, a: 3 }, heal: { s: 4, sup: 2 }, shield: { d: 1, s: 4 }, summon: { d: 2, s: 1 },
    shoot: { d: 2, a: 1, rng: 1 }, burrow: { d: 2, s: 2, m: 1 }, sonic: { d: 1, a: 2, c: 3 }, spore: { d: 1, a: 2, c: 2, s: 1 }, swoop: { d: 2, a: 1, m: 3 },
    leap: { d: 2, a: 2, m: 2 }, charge: { d: 2, a: 1, c: 1, m: 2, push: 1 }, poison: { d: 2, a: 3 }, flame: { d: 2, a: 2, m: 1 },
    thread: { d: 1, a: 1, c: 2, pull: 1 }, star: { d: 3, a: 2, holy: 1 }, hex: { d: 5, a: 2 }, phase: { d: 2, a: 2, s: 3 }, quake: { d: 2, a: 3, c: 2 },
    wave: { d: 2, a: 2, c: 1, push: 1 }, gust: { d: 2, a: 3, c: 2, pull: 1 }, strike: { d: 3, one: 1 }, boss: { d: 5, a: 3 } };
  const ART_ROLE_W = { melee: { d: 1, a: 1, c: 1, s: 1.3, m: 1 }, ranged: { d: 1, a: 1, c: 1.2, s: 0.8, m: 0.6 }, caster: { d: 1, a: 1.3, c: 1.2, s: 0.8, m: 0.5 } };
  const ART_FLAGS = ['magic', 'crit', 'area', 'auto', 'support', 'tank'];
  const artStyleOf = (job) => { const N = nc(); for (const j of (N?.jobLine?.(job) || [job])) if (ART_STYLE[j]) return ART_STYLE[j]; return 'melee'; };
  function artLineFacts(job, line) {
    const N = nc(), J = N.JOBS[job], ids = (J?.skills || []).filter((id) => N.SKILLS[id]?.line === line.id);
    let magic = 0, phys = 0, crit = 0, area = 0;
    const els = {};
    for (const id of ids) {
      const S = N.SKILLS[id];
      if (S.type === 'magic') magic++; else if (S.type === 'phys') phys++;
      if (S.element && S.element !== 'neutral') els[S.element] = (els[S.element] || 0) + 1;
      let d = ''; try { d = typeof S.desc === 'function' ? S.desc(10, 100) : String(S.desc || ''); } catch {}
      if (/คริ/.test(d)) crit++;
      if (/วง|รอบตัว|ทุกตัว|ระเบิด|กระจาย/.test(d)) area++;
    }
    if (line.el === 'multi') for (const e of ['fire', 'water', 'wind']) els[e] = (els[e] || 0) + 2;
    else if (line.el && line.el !== 'neutral') els[line.el] = (els[line.el] || 0) + 2;
    const n = Math.max(1, ids.length);
    return { magic: magic / ((magic + phys) || 1), crit: Math.min(1, crit / n * 2), area: Math.min(1, area / n * 1.5), els,
      auto: line.auto ? 1 : 0, support: ART_SUPPORT_LINES.has(line.id) ? 1 : 0, tank: ART_TANK_LINES.has(line.id) ? 1 : 0 };
  }
  // parts: [{ job, line, w }] (w = the weight of that line: the hero's points in it)
  function artProfile(parts) {
    const P = { style: { melee: 0, ranged: 0, caster: 0 }, els: {}, react: 0 };
    for (const k of ART_FLAGS) P[k] = 0;
    let W = 0;
    for (const { job, line, w } of parts) {
      if (!(w > 0)) continue;
      const f = artLineFacts(job, line);
      W += w; P.style[artStyleOf(job)] += w;
      for (const k of ART_FLAGS) P[k] += f[k] * w;
      for (const [e, c] of Object.entries(f.els)) P.els[e] = (P.els[e] || 0) + c * w;
    }
    if (!W) return null;
    for (const k in P.style) P.style[k] /= W;
    for (const k of ART_FLAGS) P[k] /= W;
    const tot = Object.values(P.els).reduce((a, b) => a + b, 0) || 1;
    for (const e in P.els) P.els[e] /= tot;
    const pairs = nc()?.BL?.arts?.LV?.elPairs || [];
    P.react = pairs.some(([a, b]) => (P.els[a] || 0) > 0.15 && (P.els[b] || 0) > 0.15) ? 1 : 0;
    P.when = { dash: 0.3, first: 0.8, hit: 0.5 + P.auto * 0.9, far: P.style.ranged + P.style.caster, kill: 0.8,
      hurt: 0.4 + P.style.melee * 0.6 + P.tank * 0.4, crowd: 0.6 + P.area * 0.5, low: 0.6, skill: 1.1 - P.auto * 0.6 };
    P.does = { spirit: 1, dmg: 1, haste: 0.8 + P.auto * 0.5, status: 0.5, guard: 0.5 + P.style.melee * 0.4 + P.tank * 0.4, heal: 0.6 + P.style.melee * 0.3 };
    return P;
  }
  // the hero's lines weighted by the skill points in them (none spent yet: his top job's lines alike)
  function artHeroParts(p) {
    const N = nc(), chain = N.jobLine?.(p.job) || [p.job], parts = [];
    for (const job of chain) for (const line of (N.JOBS[job]?.lines || [])) {
      const w = (N.JOBS[job].skills || []).filter((id) => N.SKILLS[id]?.line === line.id).reduce((s, id) => s + (N.skillLv?.(p, id) || 0), 0);
      parts.push({ job, line, w });
    }
    if (!parts.some((x) => x.w > 0)) for (const x of parts) if (x.job === chain[0]) x.w = 1;
    return parts;
  }
  function artFamScore(fam, P) {
    const F = ART_FAM[fam] || ART_FAM.boss;
    let v = 0;
    for (const [st, w] of Object.entries(P.style)) { const R = ART_ROLE_W[st]; for (const k in R) v += w * (F[k] || 0) * R[k]; }
    return v + (F.s || 0) * (P.tank * 0.6 + P.support * 0.4) + (F.sup || 0) * P.support * 2 + (F.pull || 0) * (P.area + P.style.melee) * 1.2
      - (F.push || 0) * P.style.melee * 1.5 + (F.rng || 0) * P.style.ranged + (F.one || 0) * P.crit * 1.5 + (F.holy || 0) * (P.els.holy || 0) * 2;
  }
  const artFamOf = (a) => (a.boss ? 'boss' : a.fam);
  const artScore = (a, P) => artFamScore(artFamOf(a), P) + (P.els[a.el] || 0) * 3 + (a.lv || 0) / 40;
  function artPairBonus(a, b) {
    if (!a || !b || a.t === b.t) return -99;
    let v = 0;
    if (!a.boss && !b.boss && a.fam === b.fam) v += 1; // (cooldown −10%)
    if (a.el === b.el) v += 0.5; // (status chance up)
    else if ((nc()?.BL?.arts?.LV?.elPairs || []).some(([x, y]) => (a.el === x && b.el === y) || (a.el === y && b.el === x))) v += 1.5; // (reaction +30%)
    return v;
  }
  function artPartValue(part, el, P) {
    const ty = part[1], n = +part[part.length - 1] || 0;
    if (part[0] === 'P') return (P.when[ty] ?? 0.5) * (P.does[part[2]] ?? 0.5);
    switch (ty) {
      case 'amp': return (P.els[el] || 0) * 1.6 * n / 5;
      case 'est': return (P.els[el] || 0) * 0.6 * n / 10;
      case 'sp': return (P.style.caster + P.support) * 0.8 * n / 3;
      case 'dbl': return P.auto * 1.5 * n / 4;
      case 'boss': return 0.4 * n / 6;
      case 'cast': return P.magic * 1.2 * n / 5;
      case 'cdr': return (1 - P.auto * 0.7) * 1.1 * n / 2.5;
      case 'res': return 0.3 * n / 8;
      case 'hp': return (0.7 + P.style.melee * 0.5 + P.tank * 0.5) * n / 4.5;
      case 'leech': return (P.style.melee + P.auto * 0.5) * 0.9 * n / 1.4;
      case 'area': return P.area * n / 4.5;
      case 'react': return P.react * 1.4 * n / 8;
      case 'critd': return P.crit * 1.3 * n / 9;
      default: return 0.2;
    }
  }
  const artPartKey = (part, el) => part[0] === 'P' ? `P:${part[1]}:${part[2]}` : /^(amp|est|res)$/.test(part[1]) ? `A:${part[1]}:${el}` : `A:${part[1]}`;
  function artPasScore(t, P) {
    const A = nc().BL.arts, a = A.artOf(t), row = A.apRow(t) || [];
    return row.reduce((s, part) => s + artPartValue(part, a.el || 'neutral', P), 0);
  }
  // the three passives worth the slots, by what each adds on top of those already picked (the same row twice takes only the higher)
  function artPickPas(list, P, n = 3) {
    const A = nc().BL.arts, keys = new Set(), out = [];
    const rows = list.map((a) => ({ a, parts: (A.apRow(a.t) || []).map((part) => ({ k: artPartKey(part, a.el || 'neutral'), v: artPartValue(part, a.el || 'neutral', P) })) }))
      .filter((x) => x.parts.length);
    while (out.length < n) {
      let best = null;
      for (const x of rows) {
        if (out.includes(x)) continue;
        const v = x.parts.reduce((s, q) => s + (keys.has(q.k) ? 0 : q.v), 0);
        if (!best || v > best.v) best = { x, v };
      }
      if (!best || best.v <= 0) break;
      best.x.parts.forEach((q) => keys.add(q.k)); best.x.v = best.v; out.push(best.x);
    }
    return out;
  }
  function artBestPair(list, P) {
    let best = null;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const v = artScore(list[i], P) + artScore(list[j], P) + artPairBonus(list[i], list[j]);
      if (!best || v > best.v) best = { v, a: list[i], b: list[j] };
    }
    return best;
  }
  // P: the profile; reach: the highest monster level worth hunting cards from (null = any)
  function artAdvice(P, reach) {
    const A = nc().BL.arts, all = A.bookTypes().map((t) => A.artOf(t)).filter((a) => a && a.n);
    const known = all.filter((a) => (A.levelOf?.(a.t) || 0) > 0), inBag = (t) => { try { return !!A.haveCard?.(t); } catch { return false; } };
    const near = all.filter((a) => reach == null || (a.lv || 0) <= reach);
    // (a family's element: the best its monsters in reach offer the hero's elements, as any one of them can be the one learned)
    const elFit = (f) => near.reduce((m, a) => (!a.boss && a.fam === f ? Math.max(m, (P.els[a.el] || 0) * 3) : m), 0);
    const fams = Object.keys(ART_FAM).filter((f) => f !== 'boss').map((f) => ({ f, v: artFamScore(f, P) + elFit(f) })).sort((x, y) => y.v - x.v);
    const famTop = fams.map(({ f, v }) => ({ f, v, src: near.filter((a) => !a.boss && a.fam === f).sort((x, y) => artScore(y, P) - artScore(x, P)).slice(0, 3) }))
      .filter((x) => x.src.length).slice(0, 4); // (a family with no card in reach is left for later)
    return { fams, famTop, pairNow: artBestPair(known, P), pasNow: artPickPas(known, P), pasHunt: artPickPas(near.filter((a) => !a.boss), P),
      known, inBag };
  }
  // the whole book for every job and line (research doc; window.__aqArtAdvisor.docAll())
  function artDocAll() {
    const N = nc(), out = [], A = N.BL.arts, book = A.bookTypes().map((t) => A.artOf(t)).filter((a) => a && a.n && !a.boss);
    const earlySrc = (f, P) => book.filter((a) => a.fam === f && (a.lv || 0) <= 40).sort((x, y) => artScore(y, P) - artScore(x, P)).slice(0, 3);
    for (const [job, J] of Object.entries(N.JOBS)) {
      if (!(J.tier === 1 || J.tier === 2)) continue;
      for (const line of J.lines || []) {
        const P = artProfile([{ job, line, w: 1 }]);
        if (!P) continue;
        const a = artAdvice(P, null), early = artAdvice(P, 40);
        const pick = (x) => ({ t: x.a.t, mon: x.a.mon, lv: x.a.lv, el: x.a.el, rows: N.BL.arts.apWords(x.a.t).map((w) => w.join(' · ')) });
        out.push({ job, jobName: J.name, tier: J.tier, from: J.from || null, line: line.id, lineName: line.name, el: line.el, auto: !!line.auto,
          style: artStyleOf(job), fams: a.famTop.map((x) => ({ f: x.f, name: N.BL.arts.FAM[x.f]?.[0], v: +x.v.toFixed(2),
            src: x.src.map((m) => ({ mon: m.mon, lv: m.lv, el: m.el })), early: earlySrc(x.f, P).map((m) => ({ mon: m.mon, lv: m.lv, el: m.el })) })),
          pas: a.pasHunt.map(pick), pasEarly: early.pasHunt.map(pick) });
      }
    }
    return out;
  }
  let artsPaintAt = 0;
  function paintArts() {
    const el = document.getElementById('aq-arts');
    if (!el || el.offsetParent === null || Date.now() - artsPaintAt < 10000) return;
    artsPaintAt = Date.now();
    const N = nc(), p = gm()?.player, A = N?.BL?.arts;
    if (!p || !A?.artOf || !A.bookTypes) { el.innerHTML = '<p class="aq-hint">ยังเปิดสมุดวิชามอนไม่ได้</p>'; return; }
    const P = artProfile(artHeroParts(p));
    if (!P) return;
    const reach = (p.lv || 1) + 10, R = artAdvice(P, reach);
    const elTh = (e) => N.ELEMENT_INFO?.[e]?.th || e, famTh = (f) => A.FAM[f]?.[0] || f;
    const tag = (a) => (A.levelOf?.(a.t) || 0) > 0 ? ' <span class="ok">✔ เรียนแล้ว</span>' : R.inBag(a.t) ? ' <span class="ok">มีการ์ด</span>' : '';
    const mon = (a) => `${escR(a.mon || a.n)} Lv ${a.lv}${tag(a)}`;
    const styleTh = { melee: 'ประชิด', ranged: 'ระยะไกล', caster: 'สายเวท' }, st = Object.entries(P.style).sort((x, y) => y[1] - x[1])[0][0];
    const els = Object.entries(P.els).sort((x, y) => y[1] - x[1]).filter(([, v]) => v >= 0.15).map(([e]) => elTh(e));
    const marks = [styleTh[st], els.length ? 'ธาตุ' + els.join('/') : 'ไม่มีธาตุ', P.auto >= 0.4 ? 'เน้นตีปกติ' : 'เน้นสกิล',
      P.crit >= 0.4 ? 'คริ' : '', P.area >= 0.4 ? 'ตีหมู่' : '', P.support >= 0.3 ? 'ซัพพอร์ต' : '', P.tank >= 0.3 ? 'แทงค์' : ''].filter(Boolean);
    let h = `<p class="aq-gnote">อ่านจากแต้มสกิลที่อัปไว้: <b>${escR(marks.join(' · '))}</b></p>`;
    if (R.pairNow) h += `<p class="aq-gnote">ช่องกดใช้ตอนนี้ (จากที่เรียนแล้ว): <b>${escR(R.pairNow.a.n)}</b> (${mon(R.pairNow.a)}) + <b>${escR(R.pairNow.b.n)}</b> (${mon(R.pairNow.b)})</p>`;
    else h += `<p class="aq-gnote">${R.known.length ? 'เรียนวิชาไว้ 1 วิชา ใส่ช่องกดใช้ได้เลย · ' : 'ยังไม่ได้เรียนวิชามอน · '}การ์ดดรอป 0.01% จากมอนตัวนั้น</p>`;
    if (R.pasNow.length) h += `<p class="aq-gnote">ช่องติดตัวตอนนี้: ${R.pasNow.map((x) => `<b>${escR(x.a.mon)}</b>`).join(' · ')}</p>`;
    h += '<p class="aq-gnote">วิชากดใช้ที่เข้าสาย (เรียงจากเหมาะสุด) · การ์ดจากมอนไม่เกิน Lv ' + reach + ':</p><ul class="aq-gl">' +
      R.famTop.map((x) => `<li><b>${escR(famTh(x.f))}</b> <span class="meh">${escR((x.src[0]?.d || '').slice(0, 90))}</span>
        <div>${x.src.length ? x.src.map((a) => `<span>${mon(a)} · ${escR(elTh(a.el))}</span>`).join('') : '<span class="meh">ยังไม่มีมอนในช่วงเลเวลนี้</span>'}</div></li>`).join('') + '</ul>';
    h += '<p class="aq-gnote">วิชาติดตัวที่ควรหา (3 ช่อง ค่าซ้ำกันไม่บวกเพิ่ม):</p><ul class="aq-gl">' +
      R.pasHunt.map((x) => `<li>${mon(x.a)} · ${escR(famTh(x.a.fam))}<div>${A.apWords(x.a.t).map((w) => `<span>${escR(w.join(' · '))}</span>`).join('')}</div></li>`).join('') + '</ul>';
    h += '<p class="aq-hint">จับคู่ช่องกดใช้: ตระกูลเดียวกันคนละตัว คูลดาวน์ −10% · ธาตุคู่ปฏิกิริยา (น้ำ+ไฟ น้ำ+ลม ลม+ไฟ พิษ+ไฟ มืด+ศักดิ์สิทธิ์) แรงขึ้น · บอทยังไม่กดวิชาให้</p>';
    if (el.innerHTML !== h) el.innerHTML = h;
  }
  try { window.__aqArtAdvisor = { artProfile, artHeroParts, artAdvice, artDocAll, artFamScore }; } catch {}

  // ─── Logging ───
  function log(msg) {
    const ts = new Date().toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const last = document.getElementById('aq-last');
    if (last) last.textContent = msg;
    try { SysCount.fromLog(msg); } catch {}
    if (!logEl) return;
    const li = document.createElement('li'), t = document.createElement('time');
    t.textContent = ts;
    li.append(t, document.createTextNode(msg));
    logEl.prepend(li);
    while (logEl.children.length > LOG_MAX) logEl.lastChild.remove();
  }
  let curStatus = '';
  function setStatus(text) { curStatus = text; if (statusEl) statusEl.textContent = text; }

  const LOG_MAX = 40;
  const setText = (id, v) => { const el = document.getElementById(id); if (el && el.textContent !== String(v)) el.textContent = v; };
  function setBar(id, pct, hot) {
    const el = document.getElementById(id);
    if (!el) return;
    el.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    el.classList.toggle('hot', !!hot);
  }

  // vitals, potion counts and the session tally — refreshed every second whether or not the bot runs
  let disposed = false;
  function updateStats() {
    if (disposed) return;
    try { MapTally.sample(); paintReport(); } catch {}
    const p = gm()?.player;
    if (p) {
      const hp = p.maxHp ? p.hp / p.maxHp * 100 : 0, sp = p.maxSp ? p.sp / p.maxSp * 100 : 0, L = weightOf();
      setBar('aq-b-hp', hp); setText('aq-v-hp', `${Math.floor(hp)}%`);
      setBar('aq-b-sp', sp); setText('aq-v-sp', `${Math.floor(sp)}%`);
      setBar('aq-b-bag', L ? L.pct : 0, L && L.pct >= WEIGHT_SELL_PCT); setText('aq-v-bag', L ? `${L.pct}%` : '-');
      setText('aq-v-coin', (p.coins || 0).toLocaleString('th-TH'));
      setText('aq-pot-sum', potSummary(p));
    }
    refreshJobSelect();
    if (p) setText('aq-plan-sum', planSummary(p));
    setText('aq-hunt-now', huntNowText());
    if (p) setText('aq-junk-sum', junkSummary(p));
    if (p) setText('aq-splan-sum', statPlanSummary(p));
    try { paintGear(); } catch {}
    try { paintArts(); } catch {}
    SkillPlanner.tick();
    StatPlanner.tick();
    JobPicker.tick();
    EcoMode.tick();
    paintDrinkUI();
    PotWindow.tick();
    HuntWindow.tick();
    JunkWindow.tick();
    BuildAdvisor.tick();
    const on = !!stats.startTime;
    setText('aq-k-time', on ? fmtTime(Date.now() - stats.startTime) : '-');
    setText('aq-k-quest', stats.questsDone || 0);
    setText('aq-k-gather', stats.gathered || 0);
    setText('aq-k-death', stats.deaths || 0);
    setText('aq-k-pot', stats.potsBought || 0);
    setText('aq-k-trip', stats.sellTrips || 0);
    setText('aq-k-stop', stopAt > 0 ? `หยุดเองในอีก ${fmtTime(Math.max(0, stopAt - Date.now()))}` : '');
  }

  // ─── Break system ───
  function scheduleNextLongBreak() { nextLongBreak = Date.now() + rand(LONG_BREAK_INTERVAL_MIN, LONG_BREAK_INTERVAL_MAX) * 60000; }

  function mobsAroundMe() {
    const g = gm(), p = g?.player;
    return p ? mobsNear(g, p.x, p.y, BREAK_MOB_R) : 0;
  }

  // Idle for `dur`, but get up the moment a monster comes close (an idle hero in a mine got killed mid-break)
  async function breakSleep(dur) {
    const end = Date.now() + dur;
    while (running && Date.now() < end) {
      if (mobsAroundMe()) { log('มีมอนเข้ามา เลิกพัก'); return; }
      await sleep(500);
    }
  }

  async function maybeMicroBreak() {
    if (Math.random() < MICRO_BREAK_CHANCE && !mobsAroundMe()) {
      const dur = humanDelay(MICRO_BREAK_MIN, MICRO_BREAK_MAX);
      onBreak = true; breakStartedAt = Date.now();
      setStatus(`idling ${(dur / 1000).toFixed(0)}s...`);
      log(`micro break ${(dur / 1000).toFixed(0)}s`);
      await breakSleep(dur); onBreak = false; breakStartedAt = 0; return true;
    }
    return false;
  }

  async function maybeLongBreak() {
    if (Date.now() < nextLongBreak || mobsAroundMe()) return false;
    const dur = rand(LONG_BREAK_DURATION_MIN, LONG_BREAK_DURATION_MAX) * 1000;
    onBreak = true; breakStartedAt = Date.now();
    log(`long break ${(dur / 1000 / 60).toFixed(1)} min`);
    setStatus(`AFK ${(dur / 1000 / 60).toFixed(1)} min...`);
    try { nc()?.QuestAuto?.stop(); } catch {}
    await breakSleep(dur); onBreak = false; breakStartedAt = 0;
    scheduleNextLongBreak(); log('back from break'); return true;
  }

  // ─── Main tick ───
  async function tick() {
    if (!running) return;

    // auto-stop timer
    if (stopAt > 0 && Date.now() >= stopAt) {
      log(`auto-stop (timer ${fmtTime(Date.now() - stats.startTime)})`);
      stopBot(); return;
    }

    updateStats();

    if (onBreak) {
      if (breakStartedAt > 0 && Date.now() - breakStartedAt > BREAK_SAFETY_MS) { onBreak = false; breakStartedAt = 0; log('break recovery (timeout)'); }
      else return;
    }

    const N = nc(), g = gm();
    if (!N || !g || !g.player) { setStatus('waiting for game...'); return; }
    const p = g.player;

    // potion auto-drink
    if (Date.now() - lastPotCheck > POT_CHECK_INTERVAL) { lastPotCheck = Date.now(); checkPotions(); }

    // remember farm map (any non-camp map while questing)
    // (not while travelling: maps passed through on the way are not the farm spot)
    if (g.mapId !== 'camp' && !retreating && !selling && !wasDead && !N.Travel?.on) { farmMapId = g.mapId; }

    // ─── Death detection ───
    if (p.dead > 0) {
      if (!wasDead && Date.now() - stats.startTime < 6000) { wasDead = true; diedAt = Date.now(); log('หมดแรงอยู่แล้วตอนกดเริ่ม (ไม่นับเป็นการตายของบอท)'); }
      if (!wasDead) { stats.deaths++; diedAt = Date.now(); try { DeathLog.record(g, p); } catch (e) { log(`บันทึกการหมดแรงไม่ได้: ${e?.message || e}`); } }
      wasDead = true;
      // in a party the game waits 10 s for a support job's raise: don't press "back to camp" before that
      if (partyInfo() && Date.now() - diedAt < PARTY_RAISE_WAIT_MS) { setStatus('หมดแรง... รอเพื่อนในปาร์ตี้ชุบ'); return; }
      try { N.QuestAuto?.stop(); } catch {}
      setStatus(`หมดแรง... รอฟื้น (${p.dead.toFixed(0)}s)`);
      // the game waits for "กลับค่าย" (back to camp) after a fall; press it like a player would
      const back = [...document.querySelectorAll('button[data-a="go"]')].find(b => b.offsetParent !== null && b.textContent?.includes('กลับค่าย'));
      if (back) { await sleep(humanDelay(1500, 4000)); if (running) { log('กด กลับค่าย'); await simClick(back); } }
      return;
    }

    // just revived → retreat to camp
    if (wasDead && partyInfo() && g.mapId !== 'camp') {
      wasDead = false; log('เพื่อนชุบแล้ว ล่าต่อกับปาร์ตี้'); // raised where we fell: stay with the party
      return;
    }
    if (wasDead) {
      wasDead = false; retreating = true; retreatStartedAt = Date.now();
      log('revived, going to camp');
      await sleep(humanDelay(REACT_MIN, REACT_MAX)); goHome(); return;
    }

    if (Escape.active()) return; // the escape drives the hero (guard timer)

    potionWarn(p);

    // SP exhausted → retreat (unless potions are due: the shop trip goes to camp anyway and buys them)
    if (!retreating && !selling && isExhausted() && !potsToBuy().length) {
      retreating = true; retreatStartedAt = Date.now();
      log('SP exhausted, going to camp'); goHome(); return;
    }

    // ─── Sell trip: overweight → go to camp, store mats, then return ───
    const lowPots = !retreating && !selling && Date.now() > tripCooldownUntil ? potsToBuy() : [];
    const junkAsked = !retreating && !selling && JunkSale.takeWanted();
    const fixDue = !retreating && !selling && Date.now() > tripCooldownUntil && Repair.due();
    if (!retreating && !selling && (isOverweight() || lowPots.length || junkAsked || fixDue)) {
      selling = true; sellStartedAt = Date.now(); stats.sellTrips++; shopTries = 0; junkTrip = junkAsked;
      if (junkAsked) log('กลับไปขายขยะที่ลุงโกโก้');
      else if (fixDue && !isOverweight() && !lowPots.length) log(`ความทนอุปกรณ์เหลือ ${Repair.lowest()}% · กลับไปซ่อมที่ป๋าหมูหริ่ง`);
      else if (isOverweight()) log(`ของหนัก ${weightOf().pct}% · กลับไปขายขยะและฝากคลังที่ลุงโกโก้`);
      else log(`ยาใกล้หมด (${lowPots.map(id => `${POT_NAMES[id]} ${potHave(p, id)}`).join(', ')}) · กลับไปซื้อที่ลุงโกโก้`);
      try { N.QuestAuto?.on && N.QuestAuto.stop(); } catch {}
      try { N.Auto?.on && N.Auto.stop(g); } catch {}
      try { if (p.lifeAct) N.Life?.stopWork?.(g, p, ''); } catch {}
      goToShop(); return;
    }

    // quest mode: the fight AUTO hunting a quest's monsters over the whole map — the game's quest AUTO already keeps only
    // the quest's kinds on (Auto.set.off), and a 400 px circle (left by clearArea, or the saved range) waited minutes
    // for respawns with the right monsters 700 px away
    if (gatherMode() === 'quest' && !brokeHunt && !underLvHunt && !selling && !retreating && !clearing && N.Auto?.on && N.Auto.set?.range !== 'map') {
      try { N.Auto.setRange(g, 'map', 2000); log('ตั้งระยะ AUTO เป็นทั้งแมพ (ล่ามอนของเควส)'); } catch {}
    }

    if (selling) {
      if (nearShop()) {
        try { N.Travel?.on && N.Travel.stop(); } catch {}
        await sleep(humanDelay(REACT_MIN, REACT_MAX));
        // every errand on every visit, whatever brought him here: junk first (its coins pay for the potions, and what's
        // left to store is lighter), then gear into the storage, materials into the storage, potions topped up
        log('ถึงลุงโกโก้: ขายขยะ · ฝากอุปกรณ์ · ฝากวัสดุ · ซื้อยา · ซ่อมของ');
        if (settings.junk.auto || junkTrip) { await JunkSale.sellNow(junkTrip ? 'กดขายขยะ' : 'ก่อนฝากของ', true); await sleep(humanDelay(REACT_MIN, REACT_MAX)); }
        junkTrip = false;
        if (GearStore.count()) { await GearStore.putAll(); await sleep(humanDelay(REACT_MIN, REACT_MAX)); }
        const before = weightOf()?.pct ?? 0;
        if (hasMaterials()) {
          if (tryStoreMaterials()) {
            for (let i = 0; i < 20 && (weightOf()?.pct ?? 0) >= before && before > 0; i++) await sleep(200);
            log(`ฝากวัสดุแล้ว · น้ำหนัก ${before}% → ${weightOf()?.pct ?? '?'}%`);
          } else log('ฝากคลังไม่ได้');
          await sleep(humanDelay(REACT_MIN, REACT_MAX));
        }
        await buyPotions();
        await sleep(humanDelay(REACT_MIN, REACT_MAX));
        await Repair.visit();
        selling = false;
        // quest mode: the quest AUTO knows where the next step is — the map we left is not where it wants to go
        if (farmMapId && farmMapId !== 'camp' && gatherMode() !== 'quest') {
          log(`กลับไปที่แมพเดิม ${farmMapId}`);
          goToMap(farmMapId);
        } else {
          ensureAuto();
        }
        return;
      }
      if (Date.now() - sellStartedAt > SELL_TIMEOUT_MS) {
        selling = false; tripCooldownUntil = Date.now() + 3 * 60000;
        log(`ไปลุงโกโก้ไม่ถึงใน ${SELL_TIMEOUT_MS / 60000} นาที${N.Travel?.note ? ` (${N.Travel.note})` : ''} กลับไปทำต่อ แล้วลองใหม่ใน 3 นาที`);
        ensureAuto(); return;
      }
      setStatus(`กำลังไปลุงโกโก้ (น้ำหนัก ${weightOf()?.pct ?? '?'}% · ยาแดง ${potCountOf(p, 'red')} ยาฟ้า ${potCountOf(p, 'blue')})`); goToShop(); return;
    }

    // ─── Retreat/recovery flow ───
    if (retreating) {
      if (g.mapId === 'camp') {
        const hpRatio = p.hp / p.maxHp;
        if (hpRatio >= HP_RESUME_RATIO) {
          retreating = false;
          try { N.Rest?.standUp?.(g); } catch {}
          await sleep(humanDelay(REACT_MIN, REACT_MAX));
          // in camp already: by Uncle Coco every time (sell, store, potions) — the trip goes back out after
          selling = true; sellStartedAt = Date.now(); stats.sellTrips++; shopTries = 0;
          log('ฟื้นแล้ว แวะลุงโกโก้ก่อนออกไปต่อ');
          goToShop(); return;
        }
        setStatus(`resting at camp... HP ${(hpRatio * 100).toFixed(0)}%`);
        try { if (!p.sit) N.Rest?.sitDown?.(g); } catch {}
        return;
      }
      if (Date.now() - retreatStartedAt > RETREAT_TIMEOUT_MS) {
        retreating = false; log('camp unreachable, resuming here'); ensureAuto(); return;
      }
      setStatus('returning to camp...'); goHome(); return;
    }

    // random skip
    if (Math.random() < SKIP_TICK_CHANCE) return;

    // breaks
    if (await maybeLongBreak()) return;
    if (await maybeMicroBreak()) return;

    // character presets: stat / skill points, job change
    await autoProgress();

    // a story card left open pauses the whole game (any mode): read it through first
    if (await handleStoryCard()) return;

    // ─── Gather modes (wood / mine / farm) replace the quest loop ───
    const mode = gatherMode();
    gatherActive = mode !== 'quest' && mode !== 'hunt'; // quest mode: set again by gatherTick() while a life objective runs
    huntActive = mode === 'hunt' || underLvHunt || brokeHunt;
    if (mode === 'hunt') { await huntTick(); return; }
    if (mode !== 'quest') { await gatherTick(mode); return; }

    // story choices (per preset), then plain dialog advance
    trackMovement(p);
    if (await handleTalkWindow()) return;
    if (await handleStoryChoice()) return;
    if (await clickDialogs()) {
      setStatus('reading dialog...');
      await sleep(humanDelay(DIALOG_CLICK_MIN, DIALOG_CLICK_MAX));
      await clickDialogs(); return;
    }

    // ─── Quest logic ───
    // HP low out of a fight: sit it back up before the quest AUTO walks into the next monsters
    if (!retreating && !selling && await huntRest(g, p, N, N.Auto, true)) return;

    // the next main quest is far above the hero (MQ24 asks Lv 34 at Lv 26): its maps ate ~900 potions and every coin in
    // two hours. Level up on a map of the hero's own level first (the hunt picker), then come back to the quest.
    {
      const pr = redPrice(), reds = potCountOf(p, 'red');
      const broke = pr > 0 && (brokeHunt ? (p.coins || 0) + junkCoins(p) < pr * BROKE_POT_N : reds < 5 && (p.coins || 0) < pr * 5);
      if (brokeHunt && !broke) {
        brokeHunt = false; huntTravel = null; huntHome = null;
        if (!retreating && !selling) { selling = true; sellStartedAt = Date.now(); stats.sellTrips++; shopTries = 0; junkTrip = true;
          log(`ขยะพอแล้ว (ราว ${junkCoins(p)} เหรียญ) · กลับไปขายแล้วซื้อยา ก่อนทำเควสต่อ`); goToShop(); return; }
      } else if (broke && !brokeHunt) {
        brokeHunt = true; huntTravel = null; huntHome = null;
        try { N.QuestAuto?.stop?.(); } catch {} try { N.Travel?.on && N.Travel.stop(); } catch {}
        log(`ยาแดงเหลือ ${reds} ขวด มีแค่ ${p.coins || 0} เหรียญ · ไปเก็บของขายในแมพง่ายๆ ก่อน (ต้องการราว ${pr * BROKE_POT_N} เหรียญ)`);
      }
      if (brokeHunt) { huntActive = true; await huntTick(); setStatus(`หาเงินซื้อยา: มี ${p.coins || 0} + ขยะราว ${junkCoins(p)} / ${pr * BROKE_POT_N} เหรียญ`); return; }
    }
    {
      const qn = questInfo(), need = qn?.lv || 0;
      const under = need > 0 && (p.lv || 0) + QUEST_LV_SLACK < need && !(qn.taken && qn.ready);
      if (under !== underLvHunt) {
        underLvHunt = under; huntTravel = null; huntHome = null;
        if (under) { try { N.QuestAuto?.stop?.(); } catch {} try { N.Travel?.on && N.Travel.stop(); } catch {} log(`เควส "${qn.title}" ต้อง Lv ${need} (ตอนนี้ Lv ${p.lv}) · ไปล่ามอนเก็บเลเวลก่อน`); }
        else log('เลเวลถึงแล้ว กลับไปทำเควสต่อ');
      }
      if (under) { huntActive = true; await huntTick(); setStatus(`เก็บเลเวลก่อนทำเควส (Lv ${p.lv}/${need - QUEST_LV_SLACK}) · ${document.getElementById('aq-last')?.textContent || ''}`.slice(0, 120)); return; }
    }
    const qi = questInfo();
    if (qi) {
      const objStr = qi.objs?.map(o => `${o.name}: ${o.have}/${o.need}${o.done ? ' ✓' : ''}`).join(' | ') ?? '';
      if (qi.ready && questNeedsFee() && !settings.pay) {
        setStatus(`เควส "${qi.title}" ต้องจ่ายเหรียญ · เปิด "จ่ายเหรียญค่าผ่านด่าน" ในตั้งค่าถ้าจะให้จ่าย`);
      } else if (qi.ready) {
        if (nearNPC()) {
          // (not QuestAuto.press(): while AUTO still walks or farms, a press turns it OFF — "ปิด AUTO")
          setStatus('กำลังส่งเควส...');
          await sleep(humanDelay(HANDIN_MIN, HANDIN_MAX));
          if (await handIn()) {
            handInFails = 0;
            stats.questsDone++;
            log(`ส่งเควสแล้ว: ${qi.title}`);
            await handleStoryCard();
            await sleep(humanDelay(HANDIN_MIN, HANDIN_MAX));
            if (await clickRewardBtn()) { log('claimed reward'); }
            await sleep(humanDelay(TAKE_MIN, TAKE_MAX));
            // the next quest's giver may stand elsewhere (the server says no): quest AUTO walks there and takes it
            if (await takeQuest()) {
              log(`รับเควส: ${questInfo()?.title ?? 'เควสถัดไป'}`);
              await handleStoryCard();
            }
            await sleep(humanDelay(REACT_MIN, REACT_MAX));
            ensureAuto(); await advanceJourney();
          } else {
            handInFails++;
            log(`ส่งเควส "${qi.title}" ไม่ผ่าน (ครั้งที่ ${handInFails})${N.QuestAuto?.note ? ` · ${N.QuestAuto.note}` : ''}`);
            // twice refused here: the spot looks close enough to us but not to the server → let AUTO walk up again
            if (handInFails >= 2) { handInFails = 0; await kickQuestAuto(N, 'ส่งไม่ผ่าน'); }
            else ensureAuto();
          }
        } else {
          setStatus(`ครบแล้ว กำลังไปส่ง: ${qi.title}`);
          if (!N.QuestAuto?.on) ensureAuto();
          else if (questLooksStuck(g, N)) await kickQuestAuto(N, 'ไม่เดินไปส่ง');
        }
      } else {
        // a woodcutting / mining / farming objective: the game's quest AUTO won't do these without Premium,
        // so the gather systems take over until the objective is met
        const task = questLifeTask();
        if (task) {
          if (N.QuestAuto?.on) { try { N.QuestAuto.stop(); } catch {} }
          if (lastQuestTask !== task.text) { lastQuestTask = task.text; log(`เควสอาชีพ: ${task.text} → ${task.skill}`); }
          if (task.tooLow) {
            // can't be done yet — say so and stand safe at camp instead of walking to nodes that refuse us
            setStatus(`เควส "${task.text}" ต้องอาชีพ Lv ${task.needLv} (ยังไม่ถึง) · ไปฝึกอาชีพก่อน`);
            if (g.mapId !== 'camp') goHome();
            return;
          }
          await gatherTick(task.skill, task);
          return;
        }
        lastQuestTask = '';
        gatherActive = false;
        setStatus(qi.taken ? `farming: ${qi.title} [${objStr}]` : `ไปรับเควส: ${qi.title}`);
        if (!N.QuestAuto?.on) ensureAuto();
        else if (questLooksStuck(g, N)) await kickQuestAuto(N, 'ยืนนิ่ง');
      }
    } else {
      const jCur = typeof nc()?.Journey?.cur === 'function' ? nc().Journey.cur() : null;
      if (jCur) { setStatus(`journey: ${jCur.title}`); await advanceJourney(); }
      else { setStatus('looking for quest...'); await sleep(humanDelay(REACT_MIN, REACT_MAX)); await takeQuest(); ensureAuto(); }
    }

    if (gatherMode() === 'quest' && await lessonTick(g, N)) return;
    await clickQtOk();

    // auto-craft: detect and click quest-highlighted craft buttons
    if (Date.now() - lastCraftCheck > CRAFT_CHECK_INTERVAL) {
      lastCraftCheck = Date.now();
      if (await checkCraftQuest()) return;
    }

    // catch stray buttons
    if (await clickRewardBtn()) { log('claimed stray reward'); await sleep(humanDelay(REACT_MIN, REACT_MAX)); }
    if (await clickAcceptBtn()) { log('accepted stray quest'); await sleep(humanDelay(REACT_MIN, REACT_MAX)); }

    // daily/weekly
    if (Date.now() - lastDailyCheck > DAILY_CHECK_INTERVAL) {
      lastDailyCheck = Date.now();
      await claimDailyRewards(); await claimWeeklyReward();
      await closeQuestPanel();
    }
  }

  // ─── Scheduler ───
  // One chain of ticks per start. A tick can take seconds (a hand-in, a shop visit, clearing mobs); stopped and started
  // again inside one, the old chain used to schedule its next tick too — two chains drove the hero at once. Each start
  // gets its own run number: a chain whose number is no longer current ends, and a new chain's tick waits for a tick
  // still finishing from before.
  let runId = 0, tickBusy = null;
  function scheduleNext(id) {
    if (!running || id !== runId) return;
    timeoutId = setTimeout(async () => {
      if (tickBusy) { try { await tickBusy; } catch {} }
      if (!running || id !== runId) return;
      const mine = tickBusy = tick().catch(() => {});
      await mine;
      if (tickBusy === mine) tickBusy = null;
      scheduleNext(id);
    }, gatherActive ? humanDelay(GATHER_TICK_MIN, GATHER_TICK_MAX) : humanDelay(TICK_BASE, TICK_BASE + TICK_JITTER));
  }

  // ─── UI ───
  // A notice pinned in camp: the game's own window look (parchment, ink border, Mitr) so it sits in the game,
  // vitals always in view, settings sorted into tabs. Minimized it keeps only the header, start button and status.
  const PANEL_CSS = `
    #aq-panel { position:fixed; top:10px; right:10px; z-index:999999; width:300px; max-width:calc(100vw - 20px);
      background:#F7EFDC; color:#2A2435; border:3px solid #2A2435; border-radius:14px; overflow:hidden;
      box-shadow:0 4px 0 rgba(42,36,53,.35), 0 10px 24px rgba(0,0,0,.35);
      font:12.5px/1.45 "Source Sans 3","Noto Sans Thai","Source Sans 3",Mitr,sans-serif; user-select:none; box-sizing:border-box; text-align:left; }
    #aq-panel * { box-sizing:border-box; }
    #aq-panel img { flex:none; pointer-events:none; }
    #aq-panel h4 { margin:10px 0 4px; font:600 13px "Source Sans 3",Mitr,sans-serif; color:#2A2435; }
    #aq-panel .aq-pane > h4:first-child { margin-top:2px; }
    #aq-panel .aq-hint { margin:0 0 6px; color:#6E6479; font-size:11px; line-height:1.4; }
    #aq-panel :focus-visible { outline:2px solid #E9A93B; outline-offset:1px; }

    #aq-panel .aq-hd { display:flex; align-items:center; gap:6px; padding:5px 6px 5px 10px; background:#2A2435; color:#F7EFDC; cursor:move; }
    #aq-panel .aq-hd b { font:600 14px "Source Sans 3",Mitr,sans-serif; color:#E9A93B; }
    #aq-panel .aq-hd small { color:#A79DB4; font-size:11px; flex:1; }
    #aq-panel #aq-min { width:24px; height:24px; padding:0; border-radius:7px; border:1.5px solid #6E6479; background:transparent;
      color:#F7EFDC; font:600 15px/1 "Source Sans 3",Mitr,sans-serif; cursor:pointer; }
    #aq-panel #aq-min:hover { background:#3D3549; }
    #aq-panel #aq-eco-btn { width:24px; height:24px; padding:0; border-radius:7px; border:1.5px solid #6E6479; background:transparent;
      color:#E9A93B; font:600 14px/1 "Source Sans 3",sans-serif; cursor:pointer; }
    #aq-panel #aq-eco-btn:hover { background:#3D3549; }

    #aq-panel .aq-run { padding:8px 10px 7px; }
    #aq-panel #aq-t { width:100%; height:36px; display:flex; align-items:center; justify-content:center; gap:8px;
      border-radius:10px; border:2px solid #2A2435; background:#2A2435; color:#F7EFDC; font:600 14.5px "Source Sans 3",Mitr,sans-serif;
      cursor:pointer; box-shadow:0 3px 0 #120F18; transition:transform .06s; }
    #aq-panel #aq-t:active { transform:translateY(2px); box-shadow:0 1px 0 #120F18; }
    #aq-panel #aq-t i { width:9px; height:9px; border-radius:50%; background:#B9473D; }
    #aq-panel #aq-t.is-on { background:#4E8C4A; border-color:#2F5C2C; box-shadow:0 3px 0 #2F5C2C; }
    #aq-panel #aq-t.is-on i { background:#DDF5CB; animation:aq-pulse 1.6s ease-in-out infinite; }
    @keyframes aq-pulse { 50% { opacity:.3; } }
    @media (prefers-reduced-motion:reduce) { #aq-panel #aq-t.is-on i { animation:none; } }
    #aq-panel #aq-s { margin-top:7px; font:600 12.5px/1.4 "Source Sans 3",Mitr,sans-serif; word-break:break-word; }
    #aq-panel #aq-last { color:#6E6479; font-size:11.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }

    #aq-panel .aq-vit { display:grid; grid-template-columns:1fr 1fr; gap:5px 12px; padding:7px 10px 8px; border-top:2px dashed #D8C9A6; }
    #aq-panel .aq-bar { display:flex; align-items:center; gap:5px; min-width:0; }
    #aq-panel .aq-bar img { width:18px; height:18px; }
    #aq-panel .aq-tr { flex:1; height:8px; border-radius:4px; background:#E2D4B4; overflow:hidden; box-shadow:inset 0 0 0 1px rgba(42,36,53,.22); }
    #aq-panel .aq-tr span { display:block; height:100%; width:0; transition:width .4s; }
    #aq-panel #aq-b-hp { background:#B9473D; } #aq-panel #aq-b-sp { background:#3B78B8; }
    #aq-panel #aq-b-bag { background:#C08A2E; } #aq-panel #aq-b-bag.hot { background:#B9473D; }
    #aq-panel .aq-bar em { min-width:34px; text-align:right; font:600 11.5px "Source Sans 3",Mitr,sans-serif; font-style:normal; }
    #aq-panel .aq-coin em { flex:1; text-align:left; }

    #aq-panel .aq-tabs { display:flex; background:#EBDFC3; border-top:2px solid #2A2435; border-bottom:2px solid #2A2435; }
    #aq-panel .aq-tabs button { flex:1; display:flex; flex-direction:column; align-items:center; gap:1px; padding:5px 0 4px;
      background:none; border:0; border-right:1.5px solid #D2C29E; color:#6E6479; font:600 11.5px "Source Sans 3",Mitr,sans-serif; cursor:pointer; }
    #aq-panel .aq-tabs button:last-child { border-right:0; }
    #aq-panel .aq-tabs img { width:22px; height:22px; opacity:.5; filter:grayscale(.7); }
    #aq-panel .aq-tabs button[aria-selected="true"] { background:#F7EFDC; color:#2A2435; }
    #aq-panel .aq-tabs button[aria-selected="true"] img { opacity:1; filter:none; }
    #aq-panel .aq-body { max-height:min(50vh,360px); overflow-y:auto; padding:9px 10px 11px; user-select:text; }
    #aq-panel .aq-body::-webkit-scrollbar { width:8px; } #aq-panel .aq-body::-webkit-scrollbar-thumb { background:#D2C29E; border-radius:4px; }
    #aq-panel .aq-pane[hidden] { display:none; }

    #aq-panel .aq-row { display:flex; align-items:center; gap:7px; min-height:30px; }
    #aq-panel .aq-row > label, #aq-panel .aq-row > span:not(.aq-unit) { flex:1; }
    #aq-panel .aq-sub { display:block; color:#6E6479; font-size:11px; }
    #aq-panel .aq-gear { font-size:11.5px; }
    #aq-panel .aq-gnote { margin:4px 0; }
    #aq-panel .aq-gl { list-style:none; margin:0 0 6px; padding:0; }
    #aq-panel .aq-gl li { padding:3px 0; border-bottom:1px dashed #D8C9A6; }
    #aq-panel .aq-gl li div { display:flex; flex-wrap:wrap; gap:2px 10px; margin-top:1px; }
    #aq-panel .aq-gear .ok { color:#2F7D3A; font-weight:600; }
    #aq-panel .aq-gear .bad { color:#B3261E; font-weight:600; }
    #aq-panel .aq-gear .meh { color:#8A8094; }
    #aq-panel .aq-wide { width:100%; display:flex; align-items:center; gap:8px; margin:4px 0 2px; padding:6px 8px; cursor:pointer; text-align:left;
      border:2px solid #2A2435; border-radius:10px; background:#FFFBF0; color:#2A2435; font:600 12.5px "Source Sans 3",Mitr,sans-serif; box-shadow:0 2px 0 #2A2435; }
    #aq-panel .aq-wide:hover { background:#FCE7B8; }
    #aq-panel .aq-wide small { display:block; color:#6E6479; font-size:11px; font-weight:400; }
    #aq-panel .aq-unit { color:#6E6479; margin-left:-3px; }
    #aq-panel .aq-ic { width:22px; height:22px; }
    #aq-panel .aq-check { cursor:pointer; }
    #aq-panel input[type="checkbox"] { width:16px; height:16px; margin:0; accent-color:#4E8C4A; cursor:pointer; }
    #aq-panel .aq-num { width:48px; height:25px; padding:0 2px; border:1.5px solid #B9A57E; border-radius:6px; background:#FFFBF0;
      color:#2A2435; font:600 12.5px "Source Sans 3",Mitr,sans-serif; text-align:center; -moz-appearance:textfield; }
    #aq-panel .aq-num::-webkit-inner-spin-button, #aq-panel .aq-num::-webkit-outer-spin-button { -webkit-appearance:none; margin:0; }
    #aq-panel select { height:27px; max-width:165px; padding:0 4px; border:1.5px solid #B9A57E; border-radius:6px; background:#FFFBF0;
      color:#2A2435; font:12.5px "Source Sans 3","Noto Sans Thai",sans-serif; cursor:pointer; }

    #aq-panel .aq-modes { display:grid; grid-template-columns:repeat(5,1fr); gap:5px; }
    #aq-panel .aq-modes .aq-mode span { font-size:11.5px; white-space:nowrap; }
    #aq-panel #aq-hunt-open { margin-top:8px; }
    #aq-panel .aq-mode { display:flex; flex-direction:column; align-items:center; gap:2px; padding:6px 0 4px; cursor:pointer;
      border:2px solid #D2C29E; border-radius:10px; background:#FFFBF0; color:#6E6479; font:600 12px "Source Sans 3",Mitr,sans-serif; }
    #aq-panel .aq-mode img { width:30px; height:30px; object-fit:contain; }
    #aq-panel .aq-mode:hover { border-color:#B9A57E; }
    #aq-panel .aq-mode[aria-pressed="true"] { border-color:#2A2435; background:#FCE7B8; color:#2A2435; box-shadow:0 2px 0 #2A2435; }
    #aq-panel .aq-tally { display:grid; grid-template-columns:repeat(3,1fr); gap:6px; }
    #aq-panel .aq-tally div { background:#EBDFC3; border-radius:8px; padding:4px 7px 3px; }
    #aq-panel .aq-tally b { display:block; font:600 15px/1.3 "Source Sans 3",Mitr,sans-serif; }
    #aq-panel .aq-tally span { color:#6E6479; font-size:10.5px; }
    #aq-panel #aq-k-stop { margin:6px 0 0; color:#6E6479; font-size:11px; }
    #aq-panel #aq-k-stop:empty { display:none; }

    #aq-panel .aq-stats { display:grid; grid-template-columns:repeat(6,1fr); gap:4px; }
    #aq-panel .aq-stat { display:flex; flex-direction:column; align-items:center; gap:1px; font:600 10.5px "Source Sans 3",Mitr,sans-serif; color:#6E6479; }
    #aq-panel .aq-stat .aq-num { width:100%; }

    #aq-panel #aq-l { list-style:none; margin:0; padding:0; font-size:11.5px; }
    #aq-panel #aq-l li { padding:3px 0; border-bottom:1px dashed #D8C9A6; word-break:break-word; }
    #aq-panel #aq-l time { margin-right:6px; color:#6E6479; font:600 10.5px "Source Sans 3",Mitr,sans-serif; }
    #aq-panel .aq-sys { list-style:none; margin:0; padding:0; display:grid; grid-template-columns:1fr 1fr; gap:3px 10px; font-size:11.5px; }
    #aq-panel .aq-sys li { display:grid; grid-template-columns:1fr auto; column-gap:6px; border-bottom:1px dashed #D8C9A6; padding:2px 0; }
    #aq-panel .aq-sys li b { font:600 12px "Source Sans 3",Mitr,sans-serif; text-align:right; }
    #aq-panel .aq-sys li small { grid-column:1 / -1; color:#6E6479; font-size:10px; min-height:0; }
    #aq-panel .aq-sys li.zero { color:#8A8094; }
    #aq-panel .aq-mapwrap { overflow-x:auto; }
    #aq-panel .aq-maps { width:100%; border-collapse:collapse; font-size:11px; }
    #aq-panel .aq-maps th, #aq-panel .aq-maps td { padding:3px 4px; text-align:right; border-bottom:1px dashed #D8C9A6; white-space:nowrap; }
    #aq-panel .aq-maps th:first-child { text-align:left; font-weight:600; white-space:normal; }
    #aq-panel .aq-maps thead th { color:#6E6479; font-weight:500; font-size:10px; }
    #aq-panel .aq-maps td.bad { color:#B3261E; font-weight:600; }
    #aq-panel .aq-maps td.empty { text-align:center; color:#6E6479; }
    #aq-panel .aq-deaths { list-style:none; margin:0; padding:0; font-size:11px; max-height:160px; overflow:auto; }
    #aq-panel .aq-deaths li { padding:3px 0; border-bottom:1px dashed #D8C9A6; word-break:break-word; }
    #aq-panel .aq-deaths time { margin-right:6px; color:#6E6479; font:600 10.5px "Source Sans 3",Mitr,sans-serif; }
    #aq-panel .aq-dclr { float:right; border:0; background:none; color:#6E6479; font-size:11px; text-decoration:underline; cursor:pointer; padding:0; }
    #aq-panel #aq-l:empty::before { content:"ยังไม่มีอะไร กดเริ่มทำงานแล้วบันทึกจะขึ้นที่นี่"; color:#6E6479; }

    #aq-panel.mini .aq-vit, #aq-panel.mini .aq-tabs, #aq-panel.mini .aq-body { display:none; }
    #aq-panel.mini { display:none; }
    #aq-icon { position:fixed; top:10px; right:10px; z-index:999999; width:52px; height:52px; padding:0; border-radius:50%;
      border:3px solid #2A2435; background:#F7EFDC; box-shadow:0 3px 0 rgba(42,36,53,.35), 0 6px 14px rgba(0,0,0,.35);
      cursor:pointer; touch-action:none; transition:opacity .6s ease; display:flex; align-items:center; justify-content:center; }
    #aq-icon[hidden] { display:none; }
    #aq-icon img { width:38px; height:38px; pointer-events:none; }
    #aq-icon::after { content:""; position:absolute; right:-2px; bottom:-2px; width:13px; height:13px; border-radius:50%;
      border:2px solid #2A2435; background:#9A90A8; }
    #aq-icon.on::after { background:#4FBF6A; }
    #aq-icon.faded { opacity:.35; }
    #aq-icon:hover, #aq-icon:focus-visible { opacity:1; }
    #aq-icon:focus-visible { outline:3px solid #E2B04A; outline-offset:2px; }
    @media (max-width:600px) { #aq-panel { width:auto; left:8px; right:8px; } }
  `;

  function workHtml() {
    return `
      <div class="aq-pane" data-pane="work">
        <h4>ให้ทำอะไร</h4>
        <div class="aq-modes" role="group" aria-label="โหมด">
          ${MODES.map(m => `<button type="button" class="aq-mode" data-mode="${m.id}" aria-pressed="false">${img(ICON[m.id])}<span>${m.name}</span></button>`).join('')}
        </div>
        <select id="aq-mode" hidden>${MODES.map(m => `<option value="${m.id}">${m.name}</option>`).join('')}</select>
        <button type="button" id="aq-junk-open" class="aq-wide">${img(ICON.coin, 'aq-ic')}<span>ขายขยะ<small id="aq-junk-sum"></small></span></button>
        <button type="button" id="aq-hunt-open" class="aq-wide" hidden>${img('assets/ic_sword.png', 'aq-ic')}<span id="aq-hunt-title">ตั้งค่าล่ามอน<small id="aq-hunt-now"></small></span></button>
        <div class="aq-row" style="margin-top:6px"><label for="aq-eco-idle">ประหยัดพลังงานเองเมื่อไม่ได้ใช้เมาส์/คีย์บอร์ด (0 = ไม่เข้าเอง)</label>
          <input class="aq-num" id="aq-eco-idle" type="number" min="0" max="120" step="1" value="${settings.eco?.idle | 0}"><span class="aq-unit">นาที</span></div>
        <div class="aq-row"><label for="aq-timer">หยุดเองหลังทำงานไป (0 = ไม่หยุด)</label>
          <input class="aq-num" id="aq-timer" type="number" min="0" max="24" step="0.5" value="0"><span class="aq-unit">ชม.</span></div>
        <h4>รอบนี้</h4>
        <div class="aq-tally">
          <div><b id="aq-k-time">-</b><span>ทำงานมา</span></div>
          <div><b id="aq-k-quest">0</b><span>ส่งเควส</span></div>
          <div><b id="aq-k-gather">0</b><span>เก็บของ</span></div>
          <div><b id="aq-k-death">0</b><span>หมดแรง</span></div>
          <div><b id="aq-k-pot">0</b><span>ซื้อยา (ขวด)</span></div>
          <div><b id="aq-k-trip">0</b><span>กลับไปลุงโกโก้</span></div>
        </div>
        <p id="aq-k-stop"></p>
        <h4>ระบบที่ทำงาน (รอบนี้)</h4>
        <ul id="aq-sys" class="aq-sys"></ul>
        <h4>สรุปแต่ละแมพ (รอบนี้)</h4>
        <div class="aq-mapwrap"><table id="aq-maps" class="aq-maps"></table></div>
        <h4>หมดแรงล่าสุด <button type="button" id="aq-deaths-clear" class="aq-dclr">ล้าง</button></h4>
        <ol id="aq-deaths" class="aq-deaths"></ol>
      </div>`;
  }

  // panel memory (tab, mode, minimized) — storage can be blocked, the panel must still work
  function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch {} }
  function lsDel(k) { try { localStorage.removeItem(k); } catch {} }

  // ─── Several tabs: the game lets each tab play its own account (sessionStorage tabacct), but localStorage is shared
  // by every tab. So what belongs to a character (settings, plans, deaths, potion heat, the saved AUTO lines) is kept
  // under "key@account~hero"; a key not yet saved that way falls back to the old shared one (carried over once).
  // The same hero in two tabs: a lock (heartbeat in localStorage) lets only one of them run the bot.
  function heroScope() {
    try {
      const uid = window.NC?.Online?.userId, name = window.__nc?.game?.player?.name;
      return uid && name && name !== '…' ? `${uid}~${name}` : '';
    } catch { return ''; }
  }
  function hk(k) { const sc = heroScope(); return sc ? `${k}@${sc}` : k; } // (a declaration: loadSettings runs before this line)
  function heroGet(k) { const v = lsGet(hk(k)); return v != null ? v : lsGet(k); }
  function heroSet(k, v) { lsSet(hk(k), v); }
  function heroDel(k) { lsDel(hk(k)); }
  const TAB_ID = Math.random().toString(36).slice(2, 10), LOCK_KEY = 'aq-lock', LOCK_FRESH_MS = 8000;
  function lockHeldElsewhere() {
    try { const L = JSON.parse(lsGet(hk(LOCK_KEY)) || 'null'); return !!(L && L.tab !== TAB_ID && Date.now() - L.at < LOCK_FRESH_MS); } catch { return false; }
  }
  function lockBeat() { lsSet(hk(LOCK_KEY), JSON.stringify({ tab: TAB_ID, at: Date.now() })); }
  function lockFree() { try { const L = JSON.parse(lsGet(hk(LOCK_KEY)) || 'null'); if (L && L.tab === TAB_ID) lsDel(hk(LOCK_KEY)); } catch {} }
  window.addEventListener('pagehide', () => lockFree());
  // the hero this tab's data was loaded for; a new one (logged in / switched character) → load his own
  let loadedScope = null;
  function syncHeroScope() {
    const sc = heroScope();
    if (!sc || sc === loadedScope) { if (running && sc) lockBeat(); return; }
    const first = loadedScope === null;
    if (!first && running) stopBot();
    loadedScope = sc;
    settings = loadSettings();
    try { DeathLog.reload(); Danger.reload(); } catch {}
    if (!first) log('สลับตัวละครแล้ว · โหลดหน้าใหม่ (F5) เพื่อให้ช่องตั้งค่าในแผงแสดงค่าของตัวนี้');
    if (!first || lsGet(`${SETTINGS_KEY}@${sc}`) != null) log(`ใช้การตั้งค่าของตัวละคร ${sc.split('~').pop()}`);
  }

  function huntNowText() {
    const g = gm(), p = g?.player, mode = gatherMode();
    if (!p) return '';
    if (mode !== 'hunt') return settings.crowd.avoid ? `หลบคนอื่นในระยะ ${settings.crowd.r} px${settings.crowd.channel ? ' ย้ายแชแนลได้' : ''}` : 'ไม่หลบคนอื่น';
    const T = huntTarget(p);
    if (!T) return `ไม่มีแมพที่มอนเลเวลเหมาะกับ Lv ${p.lv}`;
    const others = g.mapId === T.id ? otherHeroes(g).length : null;
    return `เป้าหมาย: ${T.name} มอน Lv ${T.lo}–${T.hi}` + (others != null ? ` คนอื่นในแมพนี้ ${others} คน` : '') + (Danger.cut() ? ` · ${Danger.note()}` : '');
  }

  function paintRunButton() {
    const btn = document.getElementById('aq-t');
    if (!btn) return;
    btn.classList.toggle('is-on', running);
    btn.innerHTML = `<i></i>${running ? 'กำลังทำงาน (กดเพื่อหยุด)' : 'เริ่มทำงาน'}`;
    btn.setAttribute('aria-pressed', running ? 'true' : 'false');
  }

  function createUI() {
    const panel = document.createElement('div');
    panel.id = 'aq-panel';
    panel.innerHTML = `
      <style>${PANEL_CSS}</style>
      <div class="aq-hd"><b>AQ</b><small>ผู้ช่วยแคมป์ v3.86</small><button id="aq-eco-btn" type="button" aria-label="โหมดประหยัดพลังงาน" aria-pressed="false">☾</button><button id="aq-min" type="button" title="ย่อ / ขยาย" aria-label="ย่อแผง">–</button></div>
      <div class="aq-run">
        <button id="aq-t" type="button"></button>
        <div id="aq-s">พร้อม</div>
        <div id="aq-last"></div>
      </div>
      <div class="aq-vit">
        <div class="aq-bar" title="HP">${img(ICON.hp)}<div class="aq-tr"><span id="aq-b-hp"></span></div><em id="aq-v-hp">-</em></div>
        <div class="aq-bar" title="SP">${img(ICON.sp)}<div class="aq-tr"><span id="aq-b-sp"></span></div><em id="aq-v-sp">-</em></div>
        <div class="aq-bar" title="น้ำหนักกระเป๋า (ถึง ${WEIGHT_SELL_PCT}% จะกลับไปฝากของ)">${img(ICON.bag)}<div class="aq-tr"><span id="aq-b-bag"></span></div><em id="aq-v-bag">-</em></div>
        <div class="aq-bar aq-coin" title="เหรียญ">${img(ICON.coin)}<em id="aq-v-coin">-</em></div>
      </div>
      <div class="aq-tabs" role="tablist">
        <button type="button" role="tab" data-tab="work">${img(ICON.work)}งาน</button>
        <button type="button" role="tab" data-tab="pot">${img(ICON.pot)}ยา</button>
        <button type="button" role="tab" data-tab="char">${img(ICON.char)}ตัวละคร</button>
        <button type="button" role="tab" data-tab="log">${img(ICON.log)}บันทึก</button>
      </div>
      <div class="aq-body">
        ${workHtml()}
        ${potHtml()}
        ${charHtml()}
        <div class="aq-pane" data-pane="log" hidden><ol id="aq-l"></ol></div>
      </div>
    `;
    document.body.appendChild(panel);

    statusEl = document.getElementById('aq-s');
    logEl = document.getElementById('aq-l');
    DeathLog.paint();
    document.getElementById('aq-deaths-clear')?.addEventListener('click', () => DeathLog.clear());

    bindProgressUI();

    // tabs (remembered)
    const showTab = id => {
      for (const b of panel.querySelectorAll('[data-tab]')) b.setAttribute('aria-selected', b.dataset.tab === id ? 'true' : 'false');
      for (const p of panel.querySelectorAll('[data-pane]')) p.hidden = p.dataset.pane !== id;
      lsSet('aq-tab', id);
    };
    panel.querySelector('.aq-tabs').addEventListener('click', e => { const b = e.target.closest('[data-tab]'); if (b) showTab(b.dataset.tab); });
    showTab(lsGet('aq-tab') || 'work');

    // mode tiles drive the (hidden) select gatherMode() reads; remembered
    const modeSel = document.getElementById('aq-mode');
    const setMode = id => {
      modeSel.value = id;
      for (const b of panel.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', b.dataset.mode === id ? 'true' : 'false');
      const hb = document.getElementById('aq-hunt-open');
      if (hb) {
        hb.hidden = !['hunt', 'wood', 'mine'].includes(id);
        hb.querySelector('#aq-hunt-title').firstChild.textContent = id === 'hunt' ? 'ตั้งค่าล่ามอน' : 'ตั้งค่าหลบคนอื่น';
      }
      huntHome = null; huntTravel = null;
      lsSet('aq-mode', id);
    };
    panel.querySelector('.aq-modes').addEventListener('click', e => { const b = e.target.closest('[data-mode]'); if (b) setMode(b.dataset.mode); });
    document.getElementById('aq-hunt-open').addEventListener('click', () => HuntWindow.open());
    document.getElementById('aq-junk-open').addEventListener('click', () => JunkWindow.open());
    document.getElementById('aq-eco-btn').addEventListener('click', () => EcoMode.toggle());
    document.getElementById('aq-eco-idle').addEventListener('change', e => {
      saveSettings({ ...settings, eco: { ...settings.eco, idle: Math.max(0, Math.min(120, parseInt(e.target.value) || 0)) } });
    });
    setMode(MODES.some(m => m.id === lsGet('aq-mode')) ? lsGet('aq-mode') : 'quest');

    // minimize (remembered): the panel gives way to the game's AUTO icon; after ICON_FADE_MS untouched it fades
    const ICON_FADE_MS = 10000;
    const minBtn = document.getElementById('aq-min');
    const icon = document.createElement('button');
    icon.id = 'aq-icon'; icon.type = 'button'; icon.hidden = true;
    icon.setAttribute('aria-label', 'เปิดแผงผู้ช่วยแคมป์');
    icon.innerHTML = '<img src="assets/auto/ic_auto.png" alt="" draggable="false">';
    document.body.appendChild(icon);
    let fadeTimer = null;
    const wake = () => {
      icon.classList.remove('faded');
      clearTimeout(fadeTimer);
      fadeTimer = setTimeout(() => icon.classList.add('faded'), ICON_FADE_MS);
    };
    const paintIcon = () => {
      icon.classList.toggle('on', running);
      icon.title = running ? 'บอทกำลังทำงาน · กดเพื่อเปิดแผง' : 'บอทหยุดอยู่ · กดเพื่อเปิดแผง';
    };
    const setMini = on => {
      if (on) { // the icon where the panel's corner was
        const r = panel.getBoundingClientRect();
        if (r.width) { icon.style.left = `${Math.max(0, r.right - 52)}px`; icon.style.top = `${Math.max(0, r.top)}px`; icon.style.right = 'auto'; }
      } else if (icon.style.left) {
        const r = icon.getBoundingClientRect();
        panel.style.left = `${Math.max(0, Math.min(window.innerWidth - 300, r.right - 300))}px`; panel.style.right = 'auto';
        panel.style.top = `${Math.max(0, Math.min(window.innerHeight - 60, r.top))}px`;
      }
      panel.classList.toggle('mini', on);
      icon.hidden = !on;
      minBtn.setAttribute('aria-label', 'ย่อแผง');
      lsSet('aq-mini', on ? '1' : '');
      if (on) { paintIcon(); wake(); } else clearTimeout(fadeTimer);
    };
    setMini(lsGet('aq-mini') === '1');
    minBtn.addEventListener('click', () => { setMini(true); icon.focus(); });
    setInterval(paintIcon, 1000);
    icon.addEventListener('pointerenter', wake);
    icon.addEventListener('focus', wake);
    // drag the icon; a press that hardly moved is a click (opens the panel)
    let iconDrag = null;
    icon.addEventListener('pointerdown', e => {
      const r = icon.getBoundingClientRect();
      iconDrag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, ox: e.clientX - r.left, oy: e.clientY - r.top, moved: false };
      icon.setPointerCapture(e.pointerId); wake();
    });
    icon.addEventListener('pointermove', e => {
      if (!iconDrag || e.pointerId !== iconDrag.id) return;
      if (!iconDrag.moved && Math.hypot(e.clientX - iconDrag.x0, e.clientY - iconDrag.y0) < 6) return;
      iconDrag.moved = true;
      icon.style.left = `${Math.max(0, Math.min(window.innerWidth - 52, e.clientX - iconDrag.ox))}px`;
      icon.style.top = `${Math.max(0, Math.min(window.innerHeight - 52, e.clientY - iconDrag.oy))}px`;
      icon.style.right = 'auto';
    });
    icon.addEventListener('pointerup', e => {
      if (!iconDrag || e.pointerId !== iconDrag.id) return;
      const moved = iconDrag.moved; iconDrag = null;
      if (!moved) setMini(false); else wake();
    });
    icon.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setMini(false); minBtn.focus(); } });

    paintRunButton();
    document.getElementById('aq-t').addEventListener('click', () => { if (running) stopBot(); else startBot(); paintRunButton(); });

    updateStats();
    setInterval(updateStats, 1000);
    loadWiki(); // monster / map data for hunting (in the background)
    PotionBrain.restoreAutoLines(); // a run cut short (tab closed): the game's AUTO potion lines back

    // drag by the header
    let d = false, dx = 0, dy = 0;
    panel.querySelector('.aq-hd').addEventListener('mousedown', e => {
      if (e.target.closest('button')) return;
      d = true; dx = e.clientX - panel.offsetLeft; dy = e.clientY - panel.offsetTop; e.preventDefault();
    });
    document.addEventListener('mousemove', e => {
      if (!d) return;
      const x = Math.max(0, Math.min(window.innerWidth - 60, e.clientX - dx)), y = Math.max(0, Math.min(window.innerHeight - 30, e.clientY - dy));
      panel.style.left = x + 'px'; panel.style.right = 'auto'; panel.style.top = y + 'px';
    });
    document.addEventListener('mouseup', () => { d = false; });
  }

  function readConfig() {
    const timerH = parseFloat(document.getElementById('aq-timer')?.value) || 0;
    stopAt = timerH > 0 ? Date.now() + timerH * 3600000 : 0;
  }

  function startBot() {
    if (running) return;
    syncHeroScope();
    if (lockHeldElsewhere()) { setStatus('ตัวละครนี้กำลังรันบอทอยู่ในอีกแท็บ'); log('ไม่เริ่ม: ตัวละครนี้รันบอทอยู่ในแท็บอื่นแล้ว (หยุดแท็บนั้นก่อน หรือปิดแท็บนั้น)'); return; }
    lockBeat();
    running = true;
    wasDead = false; retreating = false; selling = false;
    farmMapId = gm()?.mapId || null;
    SysCount.reset(); MapTally.reset();
    Object.assign(stats, { startTime: Date.now(), questsDone: 0, dailyClaimed: 0, deaths: 0, potsDrunk: 0, sellTrips: 0, gathered: 0, potsBought: 0 });
    readConfig();
    PotionBrain.reset();
    scheduleNextLongBreak();
    if (!sprintTimer) sprintTimer = setInterval(guardWatch, SPRINT_CHECK_MS);
    log(`เริ่มทำงาน: ${MODES.find(m => m.id === gatherMode())?.name || gatherMode()}${stopAt > 0 ? ` (หยุดเองในอีก ${fmtTime(stopAt - Date.now())})` : ''}`);
    runId++;
    scheduleNext(runId);
  }

  function stopBot() {
    running = false;
    lockFree();
    if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }
    if (sprintTimer) { clearInterval(sprintTimer); sprintTimer = null; }
    setSprint(false);
    PotionBrain.restoreAutoLines();
    const elapsed = stats.startTime ? fmtTime(Date.now() - stats.startTime) : '0s';
    setStatus('หยุดแล้ว');
    log(`หยุดทำงาน (ทำไป ${elapsed} ส่งเควส ${stats.questsDone} หมดแรง ${stats.deaths} ดื่มยา ${stats.potsDrunk} ขวด)`);
    updateStats();
    paintRunButton();
  }

  // ─── Init ───
  function init() {
    const w = setInterval(() => {
      if (window.__nc?.game?.player && window.NC) {
        clearInterval(w);
        syncHeroScope();
        createUI();
        setInterval(() => { if (!disposed) syncHeroScope(); }, 2000);
        log('พร้อมใช้งาน v3.86');
      }
    }, 1000);
  }

  if (document.readyState === 'complete') init();
  else window.addEventListener('load', init);

  // expose for hotswap
  // a newer copy loaded into the same page (hot swap) calls this: stop, and every timer of this copy goes quiet —
  // an old copy kept painting the new panel with its own (stale) settings and planning with them
  window.__aqStop = () => { if (running) stopBot(); disposed = true; };
})();
