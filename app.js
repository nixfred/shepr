/* Shepr app.js
   Template jobs (service worker, reachability) plus: the device key, QR pairing, the attention
   queue, the session view, gesture navigation, hosts, and the confirm-first send flow.

   Rules this file keeps:
     1. Text that came from a pane or a host is DATA. It only ever goes through textContent.
     2. Nothing is sent without the preview sheet. Taps, double-taps and long-presses only NAVIGATE.
     3. No timer, retry or "auto" anything ever sends. A failed send is reported, never repeated.
     4. The private key never leaves the phone: it is generated non-extractable and only signs. */
'use strict';
const BUILD = 'v80';   // keep equal to sw.js VERSION: shown in Settings and logged by the host, so you can see which app a phone is running

// ---------------------------------------------------------------------------
// 1. Service worker. Without this, a dead tailnet shows Safari's error page and
//    the user thinks YOUR app is broken.
// ---------------------------------------------------------------------------
if ('serviceWorker' in navigator) {
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('sw.js').catch(function (e) {
      console.warn('[shepr] service worker not registered:', e.message);
    });
  });
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode: fine */ } },
};
// Hosts Fred took off the top bar (v54). A pure display filter kept on this phone: it never disables or removes the machine, never touches
// herdr, sends or pairing, and the Hosts tab still lists it (marked hidden, with a Show button).
const hiddenHosts = {
  all() { const a = store.get('shepr.hiddenhosts', []); return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []; },
  has(id) { return this.all().includes(id); },
  set(id, hide) { const a = this.all().filter((x) => x !== id); if (hide) a.push(id); store.set('shepr.hiddenhosts', a); },
};
// Unsent text in a session's message box, kept per session so moving to another project and back finds it again. It lives
// on this phone only (localStorage) and is never sent anywhere until you press Send.
const DRAFT_MAX = 30, DRAFT_DAYS = 14;
const drafts = {
  all() { const d = store.get('shepr.drafts', {}); return d && typeof d === 'object' && !Array.isArray(d) ? d : {}; },
  get(k) { const e = this.all()[k]; return e && typeof e.t === 'string' ? e.t : ''; },
  put(k, text) {
    const d = this.all(), now = Date.now();
    if (!text.trim()) delete d[k]; else d[k] = { t: text.slice(0, 4000), at: now };
    Object.keys(d).forEach((x) => { if (!d[x] || typeof d[x].t !== 'string' || now - (d[x].at || 0) > DRAFT_DAYS * 86400000) delete d[x]; });
    const keys = Object.keys(d).sort((x, y) => d[y].at - d[x].at);
    keys.slice(DRAFT_MAX).forEach((x) => delete d[x]);
    store.set('shepr.drafts', d);
  },
  has(k) { return !!this.get(k); },
};
// ---- Settings: small choices kept on this phone (localStorage), each one wired to something real. See Settings > Display.
const PREFS = {
  splash:  { def: 'full',   opts: [['full', 'Full'], ['short', 'Short'], ['off', 'Off']] },
  motion:  { def: 'on',     opts: [['on', 'On'], ['off', 'Off']] },
  open:    { def: 'last',   opts: [['last', 'Last'], ['waiting', 'Queue'], ['all', 'Radar'], ['subs', 'Subs']] },
  refresh: { def: 'normal', opts: [['fast', 'Fast'], ['normal', 'Normal'], ['slow', 'Slow'], ['manual', 'Manual']] },
  slash:   { def: 'show',   opts: [['show', 'Show'], ['hide', 'Hide']] },
};
const REFRESH_MS = { fast: [5000, 3000], normal: [10000, 6000], slow: [30000, 15000], manual: [0, 0] };   // [the queue, the open session]
const prefs = {
  get(k) { const all = store.get('shepr.prefs', {}), v = all && typeof all === 'object' ? all[k] : undefined; return PREFS[k].opts.some((o) => o[0] === v) ? v : PREFS[k].def; },
  set(k, v) { const all = store.get('shepr.prefs', {}); store.set('shepr.prefs', Object.assign({}, all && typeof all === 'object' ? all : {}, { [k]: v })); },
};
const osReduced = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
let REDUCED = osReduced() || prefs.get('motion') === 'off';   // the iPhone's own Reduce Motion, or Settings > Animations off
function applyMotion() { document.documentElement.dataset.motion = prefs.get('motion'); }
applyMotion();
const clock = (sec) => new Date(sec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const keyOf = (a) => a.host + '|' + a.pane;
const localHost = () => (S.q && S.q.host) || (S.hello && S.hello.name) || '';
// What a session is CALLED everywhere: the name Fred gave its herdr workspace (the sidebar name, "Shepr"), or its
// project directory when the workspace has no name. Never herdr's session title, which is a summary of the last
// conversation and changes under you. Two sessions with one name on one host get their pane id added.
const nm = (a) => a.wlabel || a.project || a.pane || '?';
function label(a) {
  const same = (S.q ? S.q.agents : []).filter((x) => x.host === a.host && nm(x) === nm(a));
  return same.length > 1 ? nm(a) + ' · ' + a.pane : nm(a);
}
// No pinch zoom and no sideways scrolling. iOS ignores user-scalable=no, so also stop the gesture itself (the old Safari
// gesture events, any multi-finger move, a trackpad pinch that arrives as ctrl+wheel), and snap any sideways scroll back.
['gesturestart', 'gesturechange', 'gestureend'].forEach((ev) => document.addEventListener(ev, (e) => e.preventDefault(), { passive: false }));
document.addEventListener('touchmove', (e) => { if (e.touches && e.touches.length > 1) e.preventDefault(); }, { passive: false });
document.addEventListener('wheel', (e) => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
document.addEventListener('scroll', (e) => {
  const t = e.target === document ? document.scrollingElement : e.target;
  if (t && t.scrollLeft && !t.classList.contains('project-tabs')) t.scrollLeft = 0;
}, true);
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode.apply(null, new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hex = (buf) => Array.prototype.map.call(new Uint8Array(buf), (x) => x.toString(16).padStart(2, '0')).join('');

function fmtAge(s, exact) {
  const lead = exact === false ? '≥' : '';
  if (s < 60) return { main: 'now', sub: '' };   // no ≥ here: under a minute is not worth hedging
  const m = Math.floor(s / 60);
  if (m < 60) return { main: lead + m + 'm', sub: '' };
  const h = Math.floor(m / 60);
  if (h < 24) return { main: lead + h + 'h', sub: String(m % 60).padStart(2, '0') + 'm' };
  return { main: lead + Math.floor(h / 24) + 'd', sub: (h % 24) + 'h' };
}
const ageClass = (s) => (s >= 3600 ? 'hot' : s >= 600 ? 'warm' : '');
const STATE_LABEL = { blocked: 'BLOCKED', working: 'WORKING', idle: 'IDLE', done: 'DONE', unknown: 'UNKNOWN' };

const S = {
  q: null,            // last /api/queue
  hello: null,        // /api/hello
  dev: null,          // {id, key, jwk, name}: this phone's identity
  skew: 0,            // server clock minus phone clock, ms
  tab: store.get('shepr.tab', 'waiting'),
  host: store.get('shepr.all2') ? store.get('shepr.host', null) : null,   // host filter; the saved one is dropped once, so the Queue starts combined (Fred, 2026-10-10)
  hosts: null,        // /api/hosts
  cur: null,          // {host, pane} of the open session
  prevKey: null,      // the session you were on before this one (hold the title to flip back)
  ctx: 'waiting',     // which list the open session came from; prev/next walk it
  navSeen: null,        // read history when the list was opened, so Next doesn't skip a result
  idx: 0,
  keybuf: [],
  tailText: null,
  sheetOpen: false,
  menu: null,
  agent: null,
  shown: new Set(),   // rows already animated in, so a poll does not replay the entrance
  carTabsOn: false,
  talkDraft: '',
  talkSending: false,
  talkKeyBusy: false,
  talkStepBusy: false,
  talkFlash: '',
  talkFlashUntil: 0,
  talkFlashTimer: null,
  pendingCarApprove: null,
  rebindTried: false,
};
if (S.tab === 'go') S.tab = 'waiting';
if (S.tab === 'keys') S.tab = 'settings';   // the Keys tab is now Settings
if (prefs.get('open') !== 'last') S.tab = prefs.get('open');   // Settings > Open on

// ---------------------------------------------------------------------------
// 2. The device key. ECDSA P-256, generated non-extractable: the phone can sign with it and
//    nothing, not even this script, can read it back out. Kept in IndexedDB (a CryptoKey cannot
//    go in localStorage). The host holds only the public half, like an authorized_keys entry.
// ---------------------------------------------------------------------------
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('shepr', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function kv(mode, k, v) {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction('kv', mode === 'get' ? 'readonly' : 'readwrite');
    const st = tx.objectStore('kv');
    const q = mode === 'get' ? st.get(k) : mode === 'set' ? st.put(v, k) : st.delete(k);
    // A write is only done when the transaction COMPLETES: a request can succeed and its transaction still abort.
    tx.oncomplete = () => { db.close(); res(q.result); };
    tx.onerror = () => { db.close(); rej(tx.error || q.error); };
    tx.onabort = () => { db.close(); rej(tx.error || new Error('storage write was aborted')); };
  });
}
const loadDevice = () => kv('get', 'device');
const saveDevice = (d) => kv('set', 'device', d);
const forgetDevice = () => kv('del', 'device');

async function newKey() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const j = await crypto.subtle.exportKey('jwk', kp.publicKey);
  return { key: kp.privateKey, jwk: { kty: j.kty, crv: j.crv, x: j.x, y: j.y } };
}

// Every request to the host is signed over: time, a fresh nonce, the method, the exact path and
// a hash of the body. Replaying it, or changing any part of it, fails on the host.
async function signHeaders(method, path, body) {
  const u = new URL(path, location.href);
  const ts = String(Math.round(Date.now() + S.skew));
  const nonce = b64u(crypto.getRandomValues(new Uint8Array(12)));
  const bh = hex(await crypto.subtle.digest('SHA-256', body instanceof Uint8Array ? body : enc.encode(body || '')));
  const msg = [ts, nonce, method, u.pathname + u.search, bh].join('\n');
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, S.dev.key, enc.encode(msg));
  return { 'X-Shepr-Device': S.dev.id, 'X-Shepr-Ts': ts, 'X-Shepr-Nonce': nonce, 'X-Shepr-Sig': b64u(sig) };
}

const AUTH_CODES = ['unpaired', 'unknown_device', 'bad_signature'];
async function api(path, opts) {
  opts = opts || {};
  const method = (opts.method || 'GET').toUpperCase();
  const body = opts.body || '';
  const headers = Object.assign({}, opts.headers);
  if (!opts.public) {
    if (!S.dev) { const e = new Error('This phone is not paired yet.'); e.code = 'unpaired'; e.status = 401; throw e; }
    Object.assign(headers, await signHeaders(method, path, body));
  }
  // A READ gives up after a while: when the tunnel to the host is down (Tailscale stuck on the phone), iOS lets a fetch
  // hang for a minute or more, and the app sat on the splash and then a blank page. A write never times out here: one that
  // timed out may still have landed, and writes are never retried.
  const extSig = opts.signal || null;
  if (extSig && extSig.aborted) { const a = new Error('Request cancelled.'); a.code = 'aborted'; throw a; }
  const ctl = method === 'GET' && typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false, extAborted = false;
  const onExtAbort = () => { extAborted = true; if (ctl) ctl.abort(); };
  if (extSig && ctl) extSig.addEventListener('abort', onExtAbort, { once: true });
  const tmo = ctl ? setTimeout(() => { timedOut = true; ctl.abort(); }, opts.public ? 8000 : 25000) : null;
  let r, j;
  try {
    r = await fetch(path, { method, headers, body: body || undefined, cache: 'no-store', signal: ctl ? ctl.signal : (extSig || undefined) });
    if (r.ok) {
      j = await r.json();
    } else {
      j = await r.json().catch(() => ({ error: 'bad_response', message: 'HTTP ' + r.status }));
    }
  } catch (e) {
    if (extAborted || (extSig && extSig.aborted)) { const a = new Error('Request cancelled.'); a.code = 'aborted'; throw a; }
    if (timedOut || (ctl && ctl.signal.aborted)) { const t = new Error('The host did not answer in time.'); t.code = 'timeout'; throw t; }
    // Safari drops pooled keep-alive TLS sockets with TypeError("Load failed"). Retry read-only GET once with fresh headers; never retry writes.
    if (method === 'GET' && !opts.netRetried) {
      await new Promise((res) => setTimeout(res, 250));
      if (extSig && extSig.aborted) { const a = new Error('Request cancelled.'); a.code = 'aborted'; throw a; }
      return api(path, Object.assign({}, opts, { netRetried: true }));
    }
    throw e;
  } finally {
    if (tmo) clearTimeout(tmo);
    if (extSig && ctl) extSig.removeEventListener('abort', onExtAbort);
  }
  if (!r.ok || (j && j.error)) {
    const e = new Error((j && j.message) || ('HTTP ' + r.status));
    e.code = j && j.error; e.status = r.status;
    // The phone clock drifted: learn the host's time and try a READ once more. Never a write.
    if (e.code === 'stale' && method === 'GET' && !opts.retried) {
      await syncClock();
      return api(path, Object.assign({}, opts, { retried: true }));
    }
    if (!opts.public && AUTH_CODES.indexOf(e.code) >= 0) {
      if (method === 'GET' && !opts.rebound && (e.code === 'unpaired' || e.code === 'unknown_device')) {
        if (!S.hello) { try { await syncClock(); } catch (err) { /* offline */ } }
        if (S.hello && S.hello.can_rebind && await tryAutoRebind()) {
          return api(path, Object.assign({}, opts, { rebound: true }));
        }
      }
      showPair(e.code === 'unknown_device'
        ? 'This phone is not authorised on the host any more. Pair it again.' : null);
    }
    throw e;
  }
  return j;
}
function post(path, body, extra) {
  return api(path, Object.assign({ method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shepr': '1' },
                                   body: JSON.stringify(body) }, extra));
}
async function syncClock() {
  const t0 = Date.now();
  const h = await api('api/hello', { public: true, headers: { 'X-Shepr-Build': BUILD } });
  S.hello = h; S.skew = h.t * 1000 - (t0 + Date.now()) / 2;
  if (S.dev) appIsStale(h.build);
}

// ---------------------------------------------------------------------------
// 3. Reachability. navigator.onLine only tells you the RADIO is up, so we ask the host.
// ---------------------------------------------------------------------------
const netDot = $('net'), banner = $('offline');
let online = true;
function ping() {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;   // a dead tunnel must read as "can't reach", not hang
  const tmo = ctl ? setTimeout(() => ctl.abort(), 8000) : null;
  return fetch('ping?t=' + Date.now(), { cache: 'no-store', signal: ctl ? ctl.signal : undefined }).then((r) => r.ok).catch(() => false)
    .finally(() => { if (tmo) clearTimeout(tmo); });
}
function setOnline(up) {
  const was = online;
  online = up;
  netDot.classList.toggle('off', !up);
  paintBanner();
  if (up && !was && !S.hello) syncClock().catch(() => {});
}
function paintBanner() {
  const q = S.q;
  const stale = q && q.age_s != null && q.age_s > 3 * (q.poll_s || 15);
  banner.hidden = online && !stale;
  if (banner.hidden) return;
  banner.textContent = '';
  const at = el('b', null, q ? clock(q.now) : '--:--');
  if (online) banner.append('herdr has not answered for ' + Math.round(q.age_s / 60) + ' min. Showing what I knew at ', at, '.');
  else banner.append("Can't reach ", el('b', null, location.hostname || 'home'), '. Showing what I knew at ', at, '.');
}
function checkNet() { ping().then(setOnline); }
setInterval(() => { if (!document.hidden) checkNet(); }, 20000);
window.addEventListener('online', checkNet);
window.addEventListener('offline', () => setOnline(false));
const standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

// ---------------------------------------------------------------------------
// 4. Gestures. Tap, double-tap and long-press are how you MOVE; none of them ever writes.
//    h = { tap, dbl, long, instant }. With `dbl` and not `instant`, tap waits DBL_MS to see
//    whether a second one follows (so a double-tap does not also fire the single-tap action).
// ---------------------------------------------------------------------------
const LONG_MS = 450, DBL_MS = 260, SLOP = 10;
function gesture(node, h) {
  let x0 = 0, y0 = 0, down = false, moved = false, fired = false;
  let longT = null, pressT = null, tapT = null, lastUp = 0, lastX = 0, lastY = 0;
  const clear = () => { clearTimeout(longT); clearTimeout(pressT); node.classList.remove('pressing'); };
  node.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    down = true; moved = false; fired = false; x0 = e.clientX; y0 = e.clientY;
    if (h.long) {
      pressT = setTimeout(() => { if (node.isConnected) node.classList.add('pressing'); }, 140);
      longT = setTimeout(() => {
        if (!node.isConnected || !down) return;
        fired = true; clear();
        node.classList.add('pressed'); setTimeout(() => node.classList.remove('pressed'), 250);
        h.long();
      }, LONG_MS);
    }
  });
  node.addEventListener('pointermove', (e) => {
    if (down && Math.hypot(e.clientX - x0, e.clientY - y0) > SLOP) { moved = true; clear(); }
  });
  node.addEventListener('pointercancel', () => { down = false; moved = true; clear(); clearTimeout(tapT); tapT = null; });
  node.addEventListener('pointerup', (e) => {
    if (!down) return;
    down = false; clear();
    if (fired || moved || !node.isConnected) return;
    const now = performance.now(), near = Math.hypot(e.clientX - lastX, e.clientY - lastY) < 30;
    const second = h.dbl && now - lastUp < DBL_MS && near;
    lastX = e.clientX; lastY = e.clientY;
    if (!h.dbl) { h.tap && h.tap(e); return; }
    if (h.instant) {
      lastUp = second ? 0 : now;
      if (second) h.dbl(e); else h.tap && h.tap(e);
      return;
    }
    if (second) { clearTimeout(tapT); tapT = null; lastUp = 0; h.dbl(e); return; }
    lastUp = now;
    tapT = setTimeout(() => { tapT = null; if (node.isConnected && h.tap) h.tap(e); }, DBL_MS);
  });
  // WHY: a long-press on iOS raises its own context menu; ours is the navigation gesture.
  node.addEventListener('contextmenu', (e) => e.preventDefault());
  // Keyboard and assistive tech produce click with detail 0.
  node.addEventListener('click', (e) => { if (e.detail === 0 && h.tap) h.tap(e); });
}

// ---------------------------------------------------------------------------
// 5. Queue data
// ---------------------------------------------------------------------------
// The host says which build is current. A Home Screen app stays alive in iOS memory for days, so without this a phone
// keeps running old code until you fully close it. Reload at the first SAFE moment (list view, nothing typed, no sheet
// open); otherwise offer it. Never reload under someone's thumb.
function appIsStale(serverBuild) {
  if (!serverBuild || serverBuild === BUILD) return;
  const busy = ($('msg') && $('msg').value.trim()) || ($('talkbox') && $('talkbox').value.trim()) || S.sheetOpen || S.keybuf.length || !$('pair').hidden;
  // One automatic reload per advertised build. If the page still comes back old (a cached shell, a half-finished
  // deploy), asking again would loop forever, so the second time it is the Update button.
  let tried = null;
  try { tried = sessionStorage.getItem('shepr.reloadedFor'); } catch (e) { /* storage may be blocked */ }
  if (!busy && !S.cur && tried !== serverBuild) {
    try { sessionStorage.setItem('shepr.reloadedFor', serverBuild); } catch (e) { /* ignore */ }
    location.reload(); return;
  }
  if (S.staleNotified === serverBuild) return;
  S.staleNotified = serverBuild;
  notify('A new version of Shepr (' + serverBuild + ') is ready.', false, ['Update', () => location.reload()], true);
}
// One read at a time. A fresh read asked for while one is in flight (Send, pull to refresh) is not dropped: the read in flight
// may have left before the change it needs to show, so it runs again once that one is back.
let fetching = null, fetchAgain = false, carGen = 0;
function carRevOf(c) { return c && typeof c.rev === 'number' ? c.rev : -1; }
function fetchQueue(fresh) {
  if (!S.dev) return Promise.resolve();
  if (fetching) { if (fresh) fetchAgain = true; return fetching; }
  $('mini').classList.add('busy');
  const qGen = carGen;
  const qStartedBusy = !!(S.talkStepBusy || S.talkScreenBusy);
  const statusAtStart = carStatusSeq;
  fetching = api('api/queue' + (fresh ? '?fresh=1' : '')).then((q) => {
    const qRev = carRevOf(S.q && S.q.car);
    const incRev = carRevOf(q && q.car);
    const keepLocalCar = (qStartedBusy || qGen !== carGen || statusAtStart !== carStatusSeq || S.talkStepBusy || S.talkScreenBusy || (incRev >= 0 && qRev >= 0 && incRev < qRev)) && S.q && S.q.car;
    const newerCar = keepLocalCar ? S.q.car : null;
    S.q = q;
    if (newerCar && S.q) S.q.car = newerCar;
    observeQueue(q);
    setOnline(!q.cached); safeRender(); if (!q.cached) { appIsStale(q.build); updateBadge(); if (!S.ledgerAt || Date.now() - S.ledgerAt > 60000) loadLedger(); loadActivity(false); afterQueue(); }
    // The app files can be newer than the server process behind them (files are served live, the server only changes when
    // it restarts). New buttons then fail in confusing ways, so say it plainly once.
    if (!q.cached && q.server_build && q.build && q.server_build !== q.build && !S.skewShown) {
      S.skewShown = true;
      notify('This host is running Shepr ' + q.server_build + ' but the app is ' + q.build + '. Restart Shepr on the host, or newer buttons will fail.', true);
    }
  }).catch((e) => { console.warn('queue fetch failed:', e && e.message, e && e.stack && e.stack.split('\n').slice(0, 3).join(' | ')); if (!e.status) setOnline(false); if (!S.q) paintMain(); })
    .finally(() => { fetching = null; setTimeout(() => $('mini').classList.remove('busy'), 400); if (fetchAgain) { fetchAgain = false; fetchQueue(true); } });
  return fetching;
}
// Drawing is not fetching: a mistake while drawing must say so, and never be taken for a host that cannot be reached.
function safeRender() {
  try { render(); } catch (e) {
    console.warn('[shepr] could not draw:', e);   // a warning in the console: the person is told in a toast, which is the report that matters
    if (!S.drawErr) { S.drawErr = true; notify('Shepr could not draw this screen (' + ((e && e.message) || 'error') + '). Reload Shepr; if it stays, the app and the host may be different versions.', true, ['Reload', () => location.reload()], true); }
  }
}
const byKey = (k) => agents().find((a) => keyOf(a) === k);
if (!store.get('shepr.all2')) { store.set('shepr.all2', true); store.set('shepr.host', null); }
const inHost = (a) => !S.host || a.host === S.host;
// Every machine has its own colour (never an amber, green or red: those mean a session's state), shown as a pill wherever a session is named.
const HOST_COLORS = ['#4dd0ff', '#c084fc', '#f472b6', '#5eead4', '#93c5fd', '#fdba74'];
function hostColor(id) { const hs = (S.q && S.q.hosts) || [], i = hs.findIndex((h) => h.id === id); return HOST_COLORS[(i < 0 ? 0 : i) % HOST_COLORS.length]; }
function hostPill(id) { const p = el('span', 'hpill', id); p.style.setProperty('--hc', hostColor(id)); return p; }
// A finished session you have opened is "looked at": it stays listed, but no longer says it is unread. Kept on this phone, per finish
// using Herdr's completion sequence, with the old state sequence as a fallback (covers both done and working -> idle finishes).
const seenStore = {
  all() { const d = store.get('shepr.seen', {}); return d && typeof d === 'object' && !Array.isArray(d) ? d : {}; },
  mark(k, seq) { const d = this.all(); if (d[k] && d[k].seq === seq) return false; d[k] = { seq, at: Date.now() }; const ks = Object.keys(d).sort((x, y) => d[y].at - d[x].at); ks.slice(200).forEach((x) => delete d[x]); store.set('shepr.seen', d); this.mirror(d); return true; },
  // The notification worker cannot read localStorage, so the same record is kept in IndexedDB for it: the lock screen then names only the
  // finished sessions this list calls unread. Best effort: without it the lock screen counts every finished session, as it used to.
  mirror(d) { kv('set', 'seen', d || this.all()).catch(() => {}); },
};
seenStore.mirror();   // once at start, so what was opened before this build reaches the worker too
// Monotonic last-worked timestamps per project ("host|workspace_id"): projects retired from Active or opened float to the top of Standby.
const workedStore = {
  all() { const d = store.get('shepr.worked', {}); return d && typeof d === 'object' && !Array.isArray(d) ? d : {}; },
  get(k) { const v = this.all()[k]; return typeof v === 'number' && Number.isFinite(v) ? v : 0; },
  touch(k, now = Date.now()) {
    if (!k) return 0;
    const d = this.all();
    let floor = 0;
    for (const v of Object.values(d)) if (typeof v === 'number' && v > floor) floor = v;
    const t = Math.max(now, floor + 1);
    d[k] = t;
    const ks = Object.keys(d).sort((x, y) => (d[y] || 0) - (d[x] || 0));
    ks.slice(300).forEach((x) => delete d[x]);
    store.set('shepr.worked', d);
    return t;
  },
};
// Client-side working/blocked -> idle completion tracker so unseen idle finishes stay in Active until viewed.
const idleDoneStore = {
  all() { const d = store.get('shepr.idledone', {}); return d && typeof d === 'object' && !Array.isArray(d) ? d : {}; },
  set(k, seq, at = Date.now()) {
    const d = this.all();
    d[k] = { seq, at };
    const ks = Object.keys(d).sort((x, y) => (d[y]?.at || 0) - (d[x]?.at || 0));
    ks.slice(200).forEach((x) => delete d[x]);
    store.set('shepr.idledone', d);
  },
  clear(k) { const d = this.all(); if (k in d) { delete d[k]; store.set('shepr.idledone', d); } },
  matches(a) {
    if (!a || a.status !== 'idle') return false;
    const e = this.all()[keyOf(a)];
    return !!(e && e.seq === a.seq);
  },
};
const completion = a => a.completion_seq ?? a.seq;
const isSeen = (a, seen = seenStore.all()) => a.status === 'done' && completion(a) != null &&
  seen[keyOf(a)]?.seq === completion(a);
const isUnseenIdleFinish = (a, seen = seenStore.all()) => {
  if (!a || a.status !== 'idle') return false;
  if (!(a.idle_finished || idleDoneStore.matches(a))) return false;
  return a.seq != null ? seen[keyOf(a)]?.seq !== a.seq : true;
};
const isUnseenFinish = (a, seen = seenStore.all()) =>
  (a.status === 'done' && !isSeen(a, seen)) || isUnseenIdleFinish(a, seen);

// Nixr Command / Active / Standby ordering. Compare event clocks across hosts,
// and only compare Herdr sequence numbers on the host that issued them.
const GROUP = { input: 0, working: 1, unread: 2, other: 3, prompt: 4 };
const names = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const projectID = a => a.workspace_id || a.pane?.split(':')[0] || '';
const projectKey = a => (a.host || '') + '|' + projectID(a);
const isCommand = a => a?.command === true;
const isBossActiveRow = (a) => {
  if (!a || isCommand(a)) return false;
  if (a.boss_active) return true;
  const list = S.q && Array.isArray(S.q.boss_active) ? S.q.boss_active : null;
  return !!(list && a.repo_key && list.includes(String(a.repo_key).toLowerCase()));
};
const isActiveProject = (a) => !isCommand(a) && (
  a.group === GROUP.input || a.group === GROUP.working || a.group === GROUP.unread || isBossActiveRow(a)
);
const byName = (a, b) => names.compare(nm(a), nm(b)) || a.host.localeCompare(b.host) ||
  projectID(a).localeCompare(projectID(b));
const since = a => a.since ?? (a.for_s != null ? (S.q.now || 0) - a.for_s : Infinity);
const eventSeq = a => (a.status === 'done' ? completion(a) : a.seq) || Infinity;
const byEvent = (a, b) => since(a) - since(b) || a.host.localeCompare(b.host) || eventSeq(a) - eventSeq(b);
const workedAt = (a, wmap = workedStore.all()) => {
  const local = Number(wmap[projectKey(a)]) || 0;
  const remote = a.worked_at ? Number(a.worked_at) * 1000 : 0;
  return Math.max(local, remote);
};
function compareRows(a, b) {
  return a.group - b.group ||
    ((a.group === GROUP.input || a.group === GROUP.unread) && byEvent(a, b)) || byName(a, b);
}
function standbyOrdered(list, wmap = workedStore.all()) {
  return list.slice().sort((a, b) => {
    const wa = workedAt(a, wmap), wb = workedAt(b, wmap);
    if (wa !== wb) return wb - wa;
    return a.group - b.group || byName(a, b);
  });
}
function tabRow(a, t) {
  if (t.pane === a.pane) return a;
  return { ...t, host: a.host, tabs: a.tabs, wlabel: a.wlabel, project: a.project,
    workspace: a.workspace, workspace_id: a.workspace_id, readonly: a.readonly,
    command: a.command, boss_active: a.boss_active, repo_key: a.repo_key, worked_at: a.worked_at,
    title: t.status === 'blocked' ? t.label + ' is waiting for input' : t.label, agent: t.label };
}
function projectRow(a, seen) {
  // The selected pane stays intact for details, drafts and sends. Only the
  // list chooses a representative, and reading one tab leaves its siblings new.
  const rows = [a];
  for (const t of a.tabs || []) if (t.pane !== a.pane) rows.push(tabRow(a, t));
  const request = rows.filter(t => t.status === 'blocked').sort(byEvent)[0];
  if (request) return { ...request, group: GROUP.input };
  const busy = rows.find(t => t.status === 'working');
  if (busy) return { ...busy, group: GROUP.working };
  const unread = rows.filter(t => isUnseenFinish(t, seen)).sort(byEvent)[0];
  if (unread) return { ...unread, group: GROUP.unread };
  const done = rows.filter(t => t.status === 'done');
  const prompt = a.ssh || a.agent === 'tmux' || a.agent === 'ssh';
  return { ...(done[0] || a), group: prompt ? GROUP.prompt : GROUP.other };
}
function agents(seen = seenStore.all()) {
  return (S.q?.agents || []).map(a => projectRow(a, seen)).sort(compareRows);
}
const finished = () => agents().filter(a => a.group === GROUP.unread && inHost(a));
const finishedSeen = () => agents().filter(a => a.status === 'done' && a.group !== GROUP.unread && inHost(a));
const sleeping = () => agents().filter(a => a.status === 'idle' && !a.readonly && a.group !== GROUP.prompt && inHost(a));
function partitionProjects(allHosts = false, seen = seenStore.all()) {
  const rows = agents(seen).filter(a => allHosts || inHost(a));
  const seenWs = new Set(rows.map(projectKey));
  for (const h of S.q?.hosts || []) {
    if (h.status !== 'ok' || (!allHosts && S.host && h.id !== S.host)) continue;
    for (const list of [h.asleep_projects, h.asleep_vips]) {
      for (const w of list || []) {
        const pk = h.id + '|' + w.workspace_id;
        if (seenWs.has(pk)) continue;
        seenWs.add(pk);
        rows.push({
          host: h.id, workspace_id: w.workspace_id, wlabel: w.label, status: 'asleep',
          command: !!w.command, boss_active: !!w.boss_active, repo_key: w.repo_key, worked_at: w.worked_at,
          group: GROUP.prompt,
        });
      }
    }
  }
  const command = rows.find(isCommand) || null;
  const active = rows.filter(a => !isCommand(a) && isActiveProject(a)).sort(compareRows);
  const standby = standbyOrdered(rows.filter(a => !isCommand(a) && !isActiveProject(a)));
  return { command, active, standby };
}
function projectList(allHosts = false, seen = seenStore.all()) {
  const { command, active, standby } = partitionProjects(allHosts, seen);
  return (command ? [command] : []).concat(active, standby);
}

// Observe poll transitions: capture client-side working/blocked -> idle finishes and touch workedStore
// whenever a project retires from Active into Standby so Standby orders by Last Worked.
const prevPaneStatus = {};
let prevActiveSet = null;
function observeQueue(q) {
  if (!q || !Array.isArray(q.agents)) return;
  const now = Date.now();
  const liveKeys = new Set();
  const seen = seenStore.all();
  for (const a of q.agents) {
    const panes = [a];
    for (const t of a.tabs || []) if (t.pane !== a.pane) panes.push(tabRow(a, t));
    for (const p of panes) {
      const k = keyOf(p);
      liveKeys.add(k);
      const prev = prevPaneStatus[k];
      if (p.status === 'idle') {
        if (prev && (prev.status === 'working' || prev.status === 'blocked')) {
          idleDoneStore.set(k, p.seq, now);
          workedStore.touch(projectKey(p), now);
        } else if (p.idle_finished) {
          idleDoneStore.set(k, p.seq, (p.since ? p.since * 1000 : now));
        } else if (!idleDoneStore.matches(p)) {
          idleDoneStore.clear(k);
        }
      } else {
        idleDoneStore.clear(k);
        if (prev && prev.status !== p.status && (p.status === 'working' || p.status === 'blocked' || p.status === 'done')) {
          workedStore.touch(projectKey(p), now);
        }
      }
      prevPaneStatus[k] = { status: p.status, seq: p.seq };
    }
  }
  for (const k of Object.keys(prevPaneStatus)) if (!liveKeys.has(k)) delete prevPaneStatus[k];
  const { active, standby } = partitionProjects(true, seen);
  const curActive = new Set(active.map(projectKey));
  if (prevActiveSet) {
    for (const p of standby) {
      const pk = projectKey(p);
      if (prevActiveSet.has(pk)) workedStore.touch(pk, now);
    }
  }
  prevActiveSet = curActive;
}

// ---------------------------------------------------------------------------
// 6. Icon tab bar
// ---------------------------------------------------------------------------
const ICON = {
  waiting: '<path d="M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7"/><path d="M10 19a2 2 0 0 0 4 0"/>',
  talk: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3M8.5 21h7"/>',
  all: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.8"/><path d="M12 12 18.4 5.6"/><circle cx="16.2" cy="15.4" r="1.1" fill="currentColor" stroke="none"/>',
  subs: '<path d="M3.5 17a8.5 8.5 0 0 1 17 0"/><path d="m12 17 4.2-5.4"/><circle cx="12" cy="17" r="1.3" fill="currentColor" stroke="none"/><path d="M6.2 12.6l1 .7M17.8 12.6l-1 .7M12 8.5v1.2"/>',
  hosts: '<rect x="3.5" y="4" width="17" height="6.5" rx="2"/><rect x="3.5" y="13.5" width="17" height="6.5" rx="2"/><path d="M7 7.25h.01M7 16.75h.01"/>',
  settings: '<path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>',
};
const TABS = [
  { id: 'waiting', label: 'Queue' }, { id: 'all', label: 'Radar' }, { id: 'subs', label: 'Subs' },
  { id: 'hosts', label: 'Hosts' }, { id: 'settings', label: 'Settings' },
];
function activeTabs() {
  if (!(S.q && S.q.car && S.q.car.enabled)) return TABS;
  return [TABS[0], { id: 'talk', label: 'Talk' }].concat(TABS.slice(1));
}
function buildTabs() {
  const tabs = activeTabs();
  S.carTabsOn = tabs.some((t) => t.id === 'talk');
  const nav = $('tabs');
  nav.textContent = '';
  const ind = el('div', 'tab-ind'); ind.id = 'tabind'; ind.style.width = (100 / tabs.length) + '%';
  nav.append(ind);
  tabs.forEach((t) => {
    const b = el('button', 'tab' + (t.action ? ' go' : '')); b.dataset.view = t.id; b.type = 'button';
    b.setAttribute('aria-label', t.label);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.innerHTML = ICON[t.id];   // constant markup defined above, never data
    b.append(svg, el('span', null, t.label));
    if (t.id === 'waiting') { const bd = el('span', 'badge'); bd.id = 'badge'; bd.hidden = true; b.append(bd); }
    gesture(b, {
      instant: true,
      tap: () => (t.action ? openGoTo('') : switchTab(t.id)),
      dbl: () => { $('main').scrollTop = 0; fetchQueue(true); if (S.tab === 'hosts' || S.tab === 'settings') loadHosts(); },
      long: () => openGoTo(''),
    });
    nav.append(b);
  });
}
function switchTab(id) {
  if (id !== S.tab) { S.shown.clear(); $('main').scrollTop = 0; }
  S.tab = id; store.set('shepr.tab', id);
  const b = document.querySelector('.tab[data-view="' + id + '"]');
  if (b) { b.classList.remove('bump'); void b.offsetWidth; b.classList.add('bump'); }
  render();
  if (id === 'hosts' || id === 'settings') loadHosts();
  if (id === 'talk') pollCarStatus();
}
function paintTabs() {
  let i = 0;
  document.querySelectorAll('.tab').forEach((t, n) => {
    const on = t.dataset.view === S.tab;
    t.classList.toggle('on', on);
    if (on) i = n;
  });
  $('tabind').style.transform = 'translateX(' + (i * 100) + '%)';
}

// ---------------------------------------------------------------------------
// 7. Main screen
// ---------------------------------------------------------------------------
function ageBox(a) {
  const box = el('div', 'age');
  const unread = a.group === GROUP.unread;
  const state = unread ? 'new' : (a.status === 'done' ? 'seen' : a.status);
  if (a.for_s != null && (a.status === 'blocked' || a.status === 'done' || unread)) {
    const f = fmtAge(a.for_s, a.exact);
    box.textContent = f.main;
    const c = ageClass(a.for_s); if (c) box.classList.add(c);
    box.append(el('small', null, unread || a.status === 'done' ? state : (f.sub || state)));
  } else if (a.status === 'working' && (isQuiet(a) || a.work_s != null)) {
    // A turn Shepr watched begin says how long it has run; one that has written nothing for a while says THAT instead, in amber.
    const quiet = isQuiet(a), f = fmtAge(quiet ? a.quiet_s : a.work_s, true);
    box.textContent = f.main; box.classList.add(quiet ? 'quiet' : 'busy');
    box.append(el('small', null, quiet ? 'quiet' : 'working'));
  } else {
    box.append(el('span', 'sdot ' + (unread ? 'done' : a.status)), el('small', null, state));
  }
  return box;
}
// "Quiet": working, and its session has written nothing for longer than the host's threshold. The agent may be on a long step,
// or stuck: either way it is worth a look, which is all this says.
const isQuiet = (a) => a.status === 'working' && a.quiet_s != null && S.q && a.quiet_s >= (S.q.quiet_min || 15) * 60;
const shortWhat = (w) => String(w || '').replace(/\s*\(.*$/, '');
function riskLine(a) {
  const r = a.risk; if (!r) return null;
  const mins = Math.max(0, Math.round(((S.q ? S.q.now : Date.now() / 1000) - r.t) / 60));
  return el('div', 'sub risk ' + (r.level === 'danger' ? 'danger' : 'note'), '\u26a0 ' + shortWhat(r.what) + ' \u00b7 ' + (mins < 1 ? 'just now' : mins + 'm ago'));
}

// One line saying what is waiting in a session's message box: your first words, and how many photos are with them.
function draftGlance(text) {
  if (!text || !text.trim()) return '';
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean), isPath = (l) => /\/uploads\/[^\s]+\.(png|jpe?g|gif|webp|pdf|txt|md|log|json|csv)$/i.test(l);
  const photos = lines.filter(isPath).length, words = lines.filter((l) => !isPath(l) && !/^Photo \d+: /.test(l))[0] || (lines.find((l) => /^Photo \d+: /.test(l)) || '').replace(/^Photo \d+: /, '');
  const tail = photos ? ' (+' + photos + (photos === 1 ? ' file)' : ' files)') : '';
  return ((words.length > 60 ? words.slice(0, 59) + '\u2026' : words) || 'unsent') + tail;
}
function itemNode(a, ctx, compact, idx) {
  const n = el('div', 'item ' + (a.group === GROUP.unread ? 'done' : a.status) + (compact ? ' compact' : '') + (isCommand(a) ? ' cmd' : ''));
  n.dataset.key = keyOf(a);
  const k = ctx + '/' + keyOf(a);
  if (!S.shown.has(k) && !REDUCED) { n.classList.add('enter'); n.style.setProperty('--i', Math.min(idx || 0, 9)); }
  S.shown.add(k);
  if (compact) {
    const d = el('div', 'age'); d.append(el('span', 'sdot ' + (a.group === GROUP.unread ? 'done' : a.status))); d.style.flexBasis = '18px';
    n.append(d);
  } else n.append(ageBox(a));
  const m = el('div', 'meta');
  const t = el('div', 'ttl');
  if (S.q && S.q.hosts.length > 1) t.append(hostPill(a.host));
  t.append(label(a));
  if (isCommand(a)) t.append(el('span', 'atag cmd-tag', 'COMMAND'));
  else if (isBossActiveRow(a) && a.group >= GROUP.other) t.append(el('span', 'atag boss-tag', 'BOSS'));
  if (a.agent && a.agent !== 'claude' && a.agent !== '?') t.append(el('span', 'atag', a.agent));   // Claude is the default; anything else says what it is
  let sub = el('div', 'sub', a.title);
  if (a.status === 'blocked' && a.ask) {   // say WHAT it is waiting on, so a wrong "waiting" is obvious at a glance
    sub = a.ask.menu && a.ask.q ? el('div', 'sub ask', a.ask.q + (a.ask.n > 1 ? '  \u00b7  ' + a.ask.n + ' options' : ''))
                                : el('div', 'sub nomenu', 'Blocked, but no question is on screen. Open it to look.');
  }
  m.append(t, sub);
  const rl = riskLine(a); if (rl) m.append(rl);   // something it ran in the last hour that you would want to know about
  const dg = draftGlance(drafts.get(keyOf(a)));   // words you typed here and did not send
  if (dg) m.append(el('div', 'sub draft', '\u270e ' + dg));
  n.append(m, el('div', 'chev', '\u203a'));
  gesture(n, { tap: () => openDetail(a.host, a.pane, ctx), long: () => openPeek(a, ctx) });
  return n;
}

function shellRow(a) {
  const n = el('div', 'item asleep' + (isCommand(a) ? ' cmd' : '')), meta = el('div', 'meta'), t = el('div', 'ttl');
  if (S.q.hosts.length > 1) t.append(hostPill(a.host));
  t.append(nm(a));
  if (isCommand(a)) t.append(el('span', 'atag cmd-tag', 'COMMAND'));
  else if (isBossActiveRow(a)) t.append(el('span', 'atag boss-tag', 'BOSS'));
  meta.append(t, el('div', 'sub', 'No agent running'));
  n.append(ageBox(a), meta);
  if (S.q.writes) n.append(btn('Wake…', 'mini-btn', () => openAsleep(a)));
  return n;
}

gesture($('count'), { tap: () => nextWaiting() });

function render() {
  const q = S.q;
  if (!q) return;
  const totalWaiting = agents().filter((a) => a.status === 'blocked').length;
  const c = $('count');
  c.hidden = false; c.textContent = totalWaiting; c.classList.toggle('none', totalWaiting === 0);
  c.setAttribute('aria-label', totalWaiting ? 'Open what is waiting on you (' + totalWaiting + ')' : 'Nothing is waiting on you');
  const b = $('badge');
  if (b) {
    const was = b.textContent;
    b.hidden = totalWaiting === 0; b.textContent = totalWaiting;
    if (was !== String(totalWaiting) && totalWaiting) { b.classList.remove('pop'); void b.offsetWidth; b.classList.add('pop'); }
  }
  document.title = (totalWaiting ? '(' + totalWaiting + ') ' : '') + 'Shepr';
  const carOn = !!(q.car && q.car.enabled);
  if (!carOn && S.tab === 'talk') { S.tab = 'waiting'; store.set('shepr.tab', 'waiting'); }
  if (carOn !== S.carTabsOn) {
    buildTabs();
  }
  paintBanner();
  paintHostbar();
  paintTabs();
  paintMain();
  if (S.cur) paintDetailChrome();
}

// The bar lists only machines that are answering right now and that Fred has not hidden: an offline or switched-off host is not shown
// as "down" or "off" (the Hosts tab still lists every one of them), and it comes back by itself on the next paint once it answers.
function paintHostbar() {
  const hb = $('hostbar'), hid = hiddenHosts.all();
  const hosts = S.q.hosts.filter((h) => h.status === 'ok' && !hid.includes(h.id));
  hb.hidden = hosts.length < 2 || (S.tab !== 'waiting' && S.tab !== 'all');
  hb.textContent = '';
  if (S.host && !hosts.some((h) => h.id === S.host)) { S.host = null; store.set('shepr.host', null); }
  const setHostTo = (id) => { S.host = id; store.set('shepr.host', id); S.shown.clear(); render(); };
  if (hosts.length > 1) {
    const all = el('button', 'chip all' + (S.host ? '' : ' on')); all.append('All hosts');
    gesture(all, { instant: true, tap: () => setHostTo(null) });
    hb.append(all);
  }
  hosts.forEach((h) => {
    const c = el('button', 'chip' + (S.host === h.id ? ' on' : '')); c.style.setProperty('--hc', hostColor(h.id)); c.dataset.host = h.id;
    c.append(el('u'), h.id);
    const blocked = agents().filter(a => a.host === h.id && a.status === 'blocked').length;
    if (blocked) c.append(el('i', null, blocked));
    const setHost = setHostTo;
    gesture(c, {
      instant: true,
      tap: () => setHost(S.host === h.id ? null : h.id),
      dbl: () => setHost(null),
      long: () => { S.tab = 'waiting'; store.set('shepr.tab', S.tab); setHost(h.id); },
    });
    if (S.host === h.id) {
      // Taking a host off the bar: pick its chip, then the x on it. (Tap, double-tap and hold keep their meanings.) The pointer events stop
      // here so the chip underneath never sees them as a tap.
      const x = el('s', 'hx', '\u00d7'); x.setAttribute('role', 'button'); x.tabIndex = 0; x.setAttribute('aria-label', 'Remove ' + h.id + ' from this bar');
      let hxDown = false;
      const eat = (e) => e.stopPropagation();
      const doHide = () => {
        hiddenHosts.set(h.id, true); S.host = null; store.set('shepr.host', null); S.shown.clear();
        notify(h.id + ' is off the top bar. The Hosts tab still lists it: tap Show there to bring it back.');
        render();
      };
      x.addEventListener('pointerdown', (e) => { e.stopPropagation(); hxDown = true; });
      ['pointermove', 'contextmenu'].forEach((t) => x.addEventListener(t, eat));
      x.addEventListener('pointercancel', (e) => { e.stopPropagation(); hxDown = false; });
      x.addEventListener('pointerup', (e) => { e.stopPropagation(); if (!hxDown) return; hxDown = false; doHide(); });
      x.addEventListener('click', (e) => { e.stopPropagation(); if (e.detail === 0) doHide(); });
      c.append(x);
    }
    hb.append(c);
  });
}

function section(text, n) {
  const s = el('div', 'sec', text);
  if (n != null) s.append(' ', el('b', null, '(' + n + ')'));
  return s;
}

// No queue has ever arrived (the host was not reachable when the app opened). The polls keep trying, so the page fills in
// by itself once the phone can reach the host again.
function noDataNode() {
  const e = el('div', 'empty nodata'); e.id = 'nodata';
  const r = el('div', 'radar tiny'); r.append(el('i'), el('i'), el('i'), el('b'));
  const host = (S.hello && S.hello.name) || location.hostname.split('.')[0] || 'the host';
  e.append(r, el('b', null, online ? 'Reading ' + host + '\u2026' : "Can't reach " + host));
  if (!online) e.append(el('p', null, 'This phone cannot get to it. Check Tailscale on this phone: open the Tailscale app, switch it off, then on again.'),
                        btn('Try again', 'mini-btn', () => { checkNet(); fetchQueue(true); }));
  return e;
}
function paintMain() {
  const m = $('main');
  document.body.classList.toggle('on-talk', S.tab === 'talk');
  if (S.tab === 'talk' && $('talkbox')) {
    m.classList.remove('radarpage', 'setpage');
    m.classList.add('talkpage');
    updateTalkChrome();
    return;
  }
  const keep = m.scrollTop;
  m.textContent = '';
  m.classList.toggle('radarpage', S.tab === 'all');   // the radar page is one fixed screen: the numbers on top, the radar filling the rest
  m.classList.toggle('setpage', S.tab === 'settings');   // Settings is one fixed screen too: four sections behind a bar, each fitting without scrolling
  m.classList.toggle('talkpage', S.tab === 'talk');
  if (S.tab !== 'talk') m.classList.remove('auq-on');
  if (S.tab !== 'subs') BUD.fresh = true;   // the Subs page animates in each time you arrive, not on every refresh
  if (!S.q && S.tab !== 'settings') { m.append(noDataNode()); return; }   // never a blank page: say the host could not be reached
  if (S.tab === 'talk') {
    paintTalk(m);
    return;
  }
  if (S.tab === 'waiting') {
    const { command, active, standby } = partitionProjects(false);
    const row = (a, i) => a.pane ? itemNode(a, 'waiting', false, i) : shellRow(a);
    if (S.q && S.q.writes) {   // the one big button: a brand-new project (name, folder, the start command)
      const nb = btn('', 'newbig', openNewProject); nb.id = 'newproject';
      nb.append(el('span', 'plus', '+'), el('span', 'lbl', 'Start new'), el('span', 'sub2', 'a new project'));
      m.append(nb);
      const lg = ledgerStrip(); if (lg) m.append(lg);
    }
    [filterStrip(), stoppedStrip(), catchUpCard(), pushNudge(), activityStrip()].forEach((n) => { if (n) m.append(n); });
    // 1. Sticky COMMAND slot pinned above Active and Standby
    if (command) {
      const slot = el('div', 'cmd-slot'); slot.id = 'cmdslot';
      slot.setAttribute('role', 'region'); slot.setAttribute('aria-label', 'Command project');
      const chead = section('Command'); chead.classList.add('cmd-heading');
      slot.append(chead, row(command, 0));
      m.append(slot);
    }
    // 2. ACTIVE section: Needs input > Working > Finished unseen > Boss Active (hugs natural height)
    const ahead = section('Active', active.length); ahead.id = 'active-head'; ahead.classList.add('active-heading');
    const pending = active.filter(a => a.status === 'blocked');
    if (pending.length) ahead.append(btn(pending.length + ' waiting', 'mini-btn', () =>
      openDetail(pending[0].host, pending[0].pane, 'waiting')));
    m.append(ahead);
    if (active.length) {
      const alist = el('div', 'active-list'); alist.id = 'active-list';
      alist.setAttribute('role', 'region'); alist.setAttribute('aria-label', 'Active projects');
      active.forEach((a, i) => alist.append(row(a, i)));
      m.append(alist);
    } else {
      const e = el('div', 'empty active-empty');
      const r = el('div', 'radar tiny'); r.append(el('i'), el('i'), el('i'), el('b'));
      e.append(r, el('b', null, 'Nothing needs you' + (S.host ? ' on ' + S.host : '') + '.'));
      m.append(e);
    }
    // 3. Matte divider + STANDBY section ordered by Last Worked recency
    if (standby.length) {
      const div = el('div', 'as-divider'); div.setAttribute('aria-hidden', 'true');
      m.append(div);
      const shead = section('Standby', standby.length); shead.id = 'standby-head'; shead.classList.add('standby-heading');
      shead.append(el('span', 'sec-meta', 'Last worked'));
      const hasIdle = standby.some(a => a.pane && a.status === 'idle' && !a.readonly && a.group !== GROUP.prompt);
      const hasShell = standby.some(a => !a.pane);
      if (S.q.writes && (hasIdle || hasShell)) {
        shead.append(btn('Wake…', 'mini-btn', hasIdle ? openWake : () => openAsleep()));
      }
      m.append(shead);
      const slist = el('div', 'standby-list'); slist.id = 'standby-list';
      slist.setAttribute('role', 'region'); slist.setAttribute('aria-label', 'Standby projects');
      standby.forEach((a, i) => slist.append(row(a, i)));
      m.append(slist);
    }
  } else if (S.tab === 'all') {
    m.append(radarNode(agents().filter(inHost)));   // the Queue already lists every session by state; this shows the fleet at a glance
  } else if (S.tab === 'subs') {
    const root = el('div', 'subs' + (BUD.fresh ? ' enter' : '')); root.id = 'budget'; m.append(root);
    if (BUD.fresh) { BUD.fresh = false; setTimeout(() => root.classList.remove('enter'), 2600); }
    paintBudget(); fetchBudget(false);
  } else if (S.tab === 'hosts') {
    paintHostsView(m);
  } else {
    paintSettingsView(m);
  }
  m.scrollTop = keep;
}

$('refresh').addEventListener('click', () => { fetchQueue(true); if (S.tab === 'hosts' || S.tab === 'settings') loadHosts(); });

// Pull down from the top of any list to refresh. Reads only: it never writes, and it never navigates.
(function pullToRefresh() {
  const m = $('main'), ind = el('div', 'ptr'); ind.setAttribute('aria-hidden', 'true');
  ind.innerHTML = '<svg viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.6-5.9M20 4v5h-5"/></svg>';   // constant markup, never data
  document.body.append(ind);
  const LIMIT = 70;
  let y0 = null, pull = 0;
  const paint = (p, spin) => {
    ind.style.top = (m.getBoundingClientRect().top + 6) + 'px';
    ind.style.opacity = p ? Math.min(1, p / LIMIT) : 0;
    ind.style.transform = 'translateY(' + Math.min(p, LIMIT) * 0.6 + 'px) rotate(' + (p * 4) + 'deg)';
    ind.classList.toggle('spin', !!spin);
  };
  m.addEventListener('touchstart', (e) => {
    y0 = (m.scrollTop <= 0 && !e.target.closest('.vip-list') && !S.sheetOpen && !S.cur && S.tab !== 'talk' && e.touches.length === 1) ? e.touches[0].clientY : null; pull = 0;
  }, { passive: true });
  m.addEventListener('touchmove', (e) => {
    if (y0 == null) return;
    pull = Math.max(0, e.touches[0].clientY - y0);
    if (m.scrollTop > 0) { y0 = null; paint(0); return; }
    paint(pull);
  }, { passive: true });
  const end = () => {
    if (y0 == null) return;
    const go = pull >= LIMIT; y0 = null;
    if (!go) { paint(0); return; }
    paint(LIMIT, true);
    Promise.all([fetchQueue(true), (S.tab === 'hosts' || S.tab === 'settings') ? loadHosts() : null]).finally(() => setTimeout(() => paint(0), 400));
  };
  m.addEventListener('touchend', end, { passive: true });
  m.addEventListener('touchcancel', () => { y0 = null; paint(0); }, { passive: true });
})();

// ---- subscriptions (the Subs tab). Burn Bar measures each plan on the host; this lists all of them at once. Budget means an even spend
// across the plan's window: if you have used less than the clock has, the difference is BANKED; more, and you are BEHIND, with a
// countdown to when the clock catches up if you stop. Same rules as Burn Bar's own panel, so the two always agree.
const BUD = { data: null, at: 0, busy: false, ticks: [], err: '', fresh: true };
const serverNow = () => Date.now() + (S.skew || 0);   // the host's clock: the resets are in its time
const two = (n) => String(n).padStart(2, '0');
function clockSpan(ms) { const t = Math.max(0, Math.floor(ms / 1000)), d = Math.floor(t / 86400), h = Math.floor(t % 86400 / 3600), m = Math.floor(t % 3600 / 60), sec = t % 60; return (d ? d + 'd ' + two(h) : String(h)) + ':' + two(m) + ':' + two(sec); }
function spanWords(ms) { const m = Math.round(ms / 60000), d = Math.floor(m / 1440), h = Math.floor(m % 1440 / 60); return d ? d + 'd ' + h + 'h' : h ? h + 'h ' + (m % 60) + 'm' : m + 'm'; }
// Where one window stands right now. Pure: the clock keeps moving between host readings, so elapsed comes from the reset and `now`.
function paceLive(used, resetsMs, windowMs, now) {
  if (!(used >= 0) || !(resetsMs > 0) || !(windowMs > 0) || !(now > 0) || now >= resetsMs) return null;
  const p = Math.min(1, used), left = resetsMs - now, e = Math.max(0, Math.min(1, 1 - left / windowMs));
  const o = { used: p, elapsed: e, leftMs: left, banked: 0, bankedMs: 0, behind: 0, over: false, comeBackMs: 0, spent: p >= 0.995 };
  if (o.spent) { o.behind = Math.max(0, p - e); o.over = true; o.comeBackMs = left; }
  else if (e > p) { o.banked = e - p; o.bankedMs = o.banked * windowMs; }
  else if (p > e) { o.behind = p - e; o.over = o.behind > 0.01 && (e <= 0 || p / e > 1.05); o.comeBackMs = Math.max(0, Math.min(resetsMs, resetsMs - windowMs * (1 - p)) - now); }
  return o;
}
function budgetVerdict(live, rough) {
  if (!live) return { tone: 'dim', word: 'NO PACE YET', line: 'Not enough of this window has passed to judge.' };
  const t = rough ? '~' : '';
  if (live.spent) return { tone: 'hot', word: 'SPENT', line: 'Back at the reset in ' + clockSpan(live.leftMs) };
  if (live.over) return { tone: 'hot', word: 'BEHIND', line: 'Come back in ' + clockSpan(live.comeBackMs) + ' if you stop · ' + t + Math.round(live.behind * 100) + '% over' };
  if (live.banked >= 0.01) return { tone: 'ok', word: 'BANKED ' + t + Math.round(live.banked * 100) + '%', line: clockSpan(live.bankedMs) + ' in the bank' };
  return { tone: 'accent', word: 'ON PACE', line: 'Even with the clock. Carry on.' };
}
// Which subscription to reach for, by Burn Bar's rules: only one that is AHEAD of an even spend and not blocked by a full 5-hour window; a snapshot
// (Grok) needs a bigger margin because it is not re-measured; the winner has the most plan left against the clock it has left, which compares a
// week and a month on one scale and becomes earliest-deadline-first as a reset nears. Needs two subscriptions with data, or there is nothing to choose.
function budgetGuidance(agents, now) {
  const rows = agents.map((ag) => {
    const rs = ag.rows.slice().sort((x, y) => (y.window_ms - x.window_ms) || (y.used - x.used)), prim = rs[0]; if (!prim) return null;
    const live = paceLive(prim.used, prim.resets_ms, prim.window_ms, now); if (!live) return null;
    const short = rs.find((r) => r.window_ms > 0 && r.window_ms <= 6 * 3600000 && r.used >= 0.95);
    return { ag, prim, live, rough: !ag.live, short, room: live.elapsed < 1 ? (1 - live.used) / (1 - live.elapsed) : 0 };
  }).filter(Boolean);
  if (rows.length < 2) return null;
  const resting = rows.filter((r) => r.live.over || r.live.spent || r.short).map((r) => ({ name: r.ag.name, ms: r.short ? Math.max(0, r.short.resets_ms - now) : r.live.comeBackMs, spent: r.live.spent }));
  const ok = rows.filter((r) => !r.live.spent && !r.live.over && !r.short && r.live.banked >= (r.rough ? 0.25 : 0.05)).sort((x, y) => y.room - x.room);
  if (!ok.length) return { kind: 'none', rest: resting };
  const w = ok[0];
  return { kind: w.live.leftMs <= 24 * 3600000 && w.live.banked >= 0.10 ? 'now' : 'next', id: w.ag.id, name: w.ag.name, rough: w.rough, banked: w.live.banked, bankedMs: w.live.bankedMs, leftMs: w.live.leftMs,
           span: w.prim.window_ms >= 20 * 86400000 ? 'month' : w.prim.window_ms >= 5 * 86400000 ? 'week' : 'window', rest: resting };
}
function subGuide(d) {
  const box = el('div', 'sg'), t = el('div', 'sg-t'), w = el('div', 'sg-w'); box.append(t, w);
  const paint = () => {
    const g = budgetGuidance(d.agents, serverNow()); box.hidden = !g; if (!g) return;
    const tag = g.rough ? '~' : '';
    box.dataset.tone = g.kind === 'none' ? 'hot' : g.kind === 'now' ? 'warn' : 'ok';
    box.dataset.id = g.id || '';
    t.textContent = g.kind === 'none' ? 'NOTHING HAS ROOM' : 'USE ' + g.name.toUpperCase() + (g.kind === 'now' ? ' NOW' : ' NEXT');
    w.textContent = g.kind === 'none' ? 'Every subscription is at or past an even spend.'
      : (g.kind === 'now' ? 'Use it or lose it: ' : '') + tag + Math.round(g.banked * 100) + '% of its ' + g.span + ' banked \u00b7 ' + spanWords(g.bankedMs) + ' ahead \u00b7 resets in ' + spanWords(g.leftMs);
  };
  paint(); BUD.ticks.push(paint);
  return box;
}
function budgetRowName(l) { return l.replace(/\s*\(([^)]*)\)/, ' $1').replace(/\bWeekly 7-day\b/, 'Week').replace(/\bSession 5-hour\b/, '5-hour session').replace(/\bMonthly total\b/, 'Month'); }
const GW = 260, GH = 50;
function budgetGraph(row, live, tone, gid) {
  const NS = 'http://www.w3.org/2000/svg', mk = (t, a) => { const n = document.createElementNS(NS, t); Object.keys(a || {}).forEach((k) => n.setAttribute(k, a[k])); return n; };
  const X0 = 4, X1 = GW - 4, Y0 = GH - 4, Y1 = 4, X = (e) => (X0 + Math.max(0, Math.min(1, e)) * (X1 - X0)).toFixed(1), Y = (u) => (Y0 - Math.max(0, Math.min(1, u)) * (Y0 - Y1)).toFixed(1);
  const svg = mk('svg', { viewBox: '0 0 ' + GW + ' ' + GH, class: 'bd-svg', preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Burn-down: plan used against the clock' });
  const col = 'var(--' + tone + ')';
  const defs = mk('defs'), grad = mk('linearGradient', { id: gid, x1: 0, y1: 0, x2: 0, y2: 1 });
  grad.append(mk('stop', { offset: '0%', 'stop-color': col, 'stop-opacity': '.55' }), mk('stop', { offset: '100%', 'stop-color': col, 'stop-opacity': '0' })); defs.append(grad); svg.append(defs);
  [0.25, 0.5, 0.75].forEach((u) => svg.append(mk('line', { x1: X0, x2: X1, y1: Y(u), y2: Y(u), class: 'bd-grid' })));
  svg.append(mk('line', { x1: X0, y1: Y(0), x2: X1, y2: Y(1), class: 'bd-even' }));   // an even spend is the diagonal; above it is over
  const pts = (row.series || []).filter((q) => q[0] <= (live ? live.elapsed : 1) + 0.0001).map((q) => [q[0], q[1]]);
  if (live) pts.push([live.elapsed, live.used]);
  if (pts.length >= 2) {
    const line = pts.map((q, i) => (i ? 'L' : 'M') + X(q[0]) + ' ' + Y(q[1])).join(' ');
    svg.append(mk('path', { d: line + ' L' + X(pts[pts.length - 1][0]) + ' ' + Y(0) + ' L' + X(pts[0][0]) + ' ' + Y(0) + ' Z', fill: 'url(#' + gid + ')', class: 'bd-area' }));
    svg.append(mk('path', { d: line, class: 'bd-line', stroke: col, pathLength: '1' }));
  }
  if (live) {
    svg.append(mk('line', { x1: X(live.elapsed), x2: X(live.elapsed), y1: Y1, y2: Y0, class: 'bd-now' }));
    if (row.projected > 0 && live.elapsed < 0.995) {   // where the current rate lands at the reset
      const pj = Math.min(1.15, row.projected), over = row.projected > 1;
      svg.append(mk('line', { x1: X(live.elapsed), y1: Y(live.used), x2: X1, y2: Y(pj), class: 'bd-proj' + (over ? ' over' : '') }));
    }
    svg.append(mk('circle', { cx: X(live.elapsed), cy: Y(live.used), r: 5, fill: 'none', stroke: col, 'stroke-width': 1.5, class: 'bd-ping' }), mk('circle', { cx: X(live.elapsed), cy: Y(live.used), r: 3.4, fill: col, stroke: '#05080c', 'stroke-width': 1.2 }));
  }
  return svg;
}
// A number that climbs to its value, once, when the page arrives. Reduce Motion goes straight to the answer.
function countUp(node, to, prefix, ms) {
  if (REDUCED) { node.textContent = prefix + to; return; }
  const t0 = performance.now();
  (function step(t) { const k = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - k, 3); node.textContent = prefix + Math.round(to * e); if (k < 1) requestAnimationFrame(step); })(t0);
}
// One subscription, everything visible: the verdict, the burn-down, the clock and every window as a bar with a marker for the clock.
function subCard(ag, i, enter) {
  const rows = ag.rows.slice().sort((a, b) => (b.window_ms - a.window_ms) || (b.used - a.used));
  const prim = rows[0], rough = !ag.live;
  const card = el('div', 'sc'); card.dataset.id = ag.id; card.style.setProperty('--i', i);
  const head = el('div', 'sc-h'), nm = el('span', 'sc-n', ag.id === 'google' ? 'Google · Gemini' : ag.name), vd = el('span', 'sc-v'); head.append(nm, vd); card.append(head);
  if (ag.id === 'claude') head.insertBefore(whoBtn(), vd);   // which sessions are spending this plan: a sheet, so the four cards still fit one screen
  if (!prim) {   // installed but not measurable: say NO DATA, why in plain words, then what to do as its own dim line
    card.style.setProperty('--tone', 'var(--dim)'); vd.textContent = 'NO DATA';
    const why = ag.status || 'No plan limits reported.', fix = /\s/.test(ag.help || '') ? ag.help : '';   // a help text is a sentence; a bare token is a code, not advice
    card.append(el('div', 'sc-l wrap plain', why)); if (fix) card.append(el('div', 'sc-note fix', fix));
    return card;
  }
  const mid = el('div', 'sc-m'), big = el('div', 'sc-pct'), num = el('span', 'sc-num'), gwrap = el('div', 'sc-g'), line = el('div', 'sc-l');
  big.append(num, el('small', null, '% used')); mid.append(big, gwrap); card.append(mid, line);
  const bars = rows.map((r) => { const w = el('div', 'sc-r'), nmx = el('span', 'sc-rn', budgetRowName(r.label)), tr = el('span', 'sc-bar'), fill = el('i'), tick = el('b'), tx = el('span', 'sc-rt'); tr.append(fill, tick); w.append(nmx, tr, tx); card.append(w); return { r, fill, tick, tx, w }; });
  const note = el('div', 'sc-note'); card.append(note);
  const gid = 'scg-' + ag.id, prefix = rough ? '~' : '';
  function paint(first) {
    const now = serverNow(), live = paceLive(prim.used, prim.resets_ms, prim.window_ms, now), v = budgetVerdict(live, rough);
    card.style.setProperty('--tone', 'var(--' + v.tone + ')'); card.dataset.tone = v.tone; vd.textContent = v.word; line.textContent = v.line;
    if (first) { if (enter) countUp(num, Math.round(prim.used * 100), prefix, 900); else num.textContent = prefix + Math.round(prim.used * 100); gwrap.textContent = ''; gwrap.append(budgetGraph(prim, live, v.tone, gid)); }
    bars.forEach((x) => { const lv = paceLive(x.r.used, x.r.resets_ms, x.r.window_ms, now), sv = budgetVerdict(lv, rough); x.fill.style.width = Math.round(Math.min(1, x.r.used) * 100) + '%'; x.tick.style.left = lv ? Math.round(lv.elapsed * 100) + '%' : '0%'; x.tick.hidden = !lv; x.w.style.setProperty('--tone', 'var(--' + sv.tone + ')'); x.tx.textContent = Math.round(x.r.used * 100) + '% · ' + sv.word.toLowerCase(); });
    const age = ag.measured_at ? now - ag.measured_at : 0;
    note.textContent = rough ? 'A snapshot from ' + (ag.measured_at ? new Date(ag.measured_at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : 'when it last started') + ', so the numbers are rough.'
      : (age > 20 * 60000 ? 'Last measured ' + spanWords(age) + ' ago.' : '');
    note.hidden = !note.textContent;
  }
  paint(true); BUD.ticks.push(() => paint(false));
  return card;
}
// Which subscriptions to track (Claude and Grok until chosen). The host saves it: an untracked plan is not shown and not even measured.
// Shown at the foot of the Subs tab and in Settings > Display, the same buttons both places.
async function toggleTracked(id) {
  const d = BUD.data; if (!d || !d.providers || BUD.saving) return;
  const ids = d.providers.filter((p) => (p.id === id ? !p.tracked : p.tracked)).map((p) => p.id);
  BUD.saving = true;
  BUD.gen = (BUD.gen || 0) + 1;
  try { BUD.data = await post('api/usage/tracked', { ids }); BUD.at = Date.now(); BUD.err = ''; }
  catch (e) { notify('Could not save: ' + (e && e.message || 'failed'), true); }
  finally { BUD.saving = false; }
  render();
}
function trackChips() {
  const row = el('div', 'trackrow');
  const d = BUD.data;
  if (!d || !d.providers) { row.append(el('span', 'sub', BUD.err ? 'Unavailable: ' + BUD.err : 'Reading\u2026')); return row; }
  if (d.meter_off) { row.append(el('span', 'sub', 'The meter is switched off on this host.')); return row; }
  d.providers.forEach((p) => {
    const b = btn(p.name, 'mini-btn' + (p.tracked ? ' on' : ' dim'), () => toggleTracked(p.id));
    b.dataset.provider = p.id; b.setAttribute('aria-pressed', String(!!p.tracked)); row.append(b);
  });
  return row;
}
function trackFoot() {
  const f = el('div', 'trackfoot');
  f.append(el('div', 'sec', 'Tracking'), trackChips());
  return f;
}
function paintBudget() {
  const host = $('budget'); if (!host) return;
  const offset = host.querySelector('.sc-list')?.scrollTop || 0;
  BUD.ticks = []; host.textContent = '';
  const d = BUD.data, enter = host.classList.contains('enter');
  if (!d) { host.append(el('div', 'bd-empty', BUD.err ? 'Subscription budget unavailable: ' + BUD.err : 'Reading your subscriptions…')); return; }
  if (!d.available) { host.append(el('div', 'bd-empty', d.reason || 'No subscription data on this host.')); host.append(whoStrip(), trackFoot()); return; }
  host.append(subGuide(d));
  const cards = el('div', 'sc-list');
  d.agents.forEach((ag, i) => cards.append(subCard(ag, i + 1, enter)));
  host.append(cards);
  if (!d.agents.some((a) => a.id === 'claude')) host.append(whoStrip());   // no Claude plan card to carry the chip: a strip instead
  host.append(trackFoot());
  cards.scrollTop = offset;
}
async function fetchBudget(force) {
  if (BUD.busy || BUD.saving || !S.dev || (!force && Date.now() - BUD.at < (BUD.data && BUD.data.available ? 20000 : 3000))) return;
  BUD.busy = true;
  const gen = BUD.gen || 0;
  try {
    const d = await api('api/budget');
    if (gen === (BUD.gen || 0)) { BUD.data = d; BUD.err = ''; }
  } catch (e) {
    if (gen === (BUD.gen || 0)) BUD.err = e.message || 'failed';
  } finally {
    BUD.at = Date.now();
    BUD.busy = false;
  }
  paintBudget();
}
setInterval(() => { if (S.tab === 'subs' && !document.hidden && $('detail').hidden && !S.sheetOpen && $('pair').hidden && S.dev) fetchBudget(true); }, 30000);
setInterval(() => { if ($('burncard') && !document.hidden) fetchBurn(true); }, 30000);   // only while the sheet that shows it is open
setInterval(() => { if (S.tab === 'subs' && !document.hidden && $('detail').hidden) BUD.ticks.forEach((f) => f()); }, 1000);

// ---- the fleet radar. Centre = needs you. Rings outward: waiting, finished, working, idle. Each host owns a sector. Blocked
// dots pulse and swell the longer they wait. Tap a dot to open that session. Every part of it carries a state.
const RAD = { cx: 180, cy: 180, ring: { blocked: 62, done: 98, working: 134, idle: 166 } };
function radarNode(list) {
  list = list.map((a) => (isSeen(a) ? Object.assign({}, a, { status: 'idle' }) : a));   // looked at: no longer "to read"
  const NS = 'http://www.w3.org/2000/svg', mk = (t, a, txt) => { const n = document.createElementNS(NS, t); Object.keys(a || {}).forEach((k) => n.setAttribute(k, a[k])); if (txt != null) n.textContent = txt; return n; };
  const wrap = el('div', 'radarwrap');
  const svg = mk('svg', { viewBox: '-14 -14 388 388', class: 'radar', role: 'group', 'aria-label': 'Fleet radar' });
  Object.entries(RAD.ring).forEach(([st, r]) => { svg.append(mk('circle', { cx: RAD.cx, cy: RAD.cy, r, class: 'rring' })); svg.append(mk('text', { x: RAD.cx + 4, y: RAD.cy - r + 10, class: 'rringlbl' }, st === 'blocked' ? 'WAITING' : st.toUpperCase())); });
  for (let a = 0; a < 360; a += 30) { const t = a * Math.PI / 180; svg.append(mk('line', { x1: RAD.cx, y1: RAD.cy, x2: RAD.cx + 176 * Math.sin(t), y2: RAD.cy - 176 * Math.cos(t), class: 'rspoke' })); }
  const sweep = mk('g', { class: 'rsweep' }); sweep.append(mk('path', { d: 'M180 180 L180 4 A176 176 0 0 1 305 55 Z', class: 'rwedge' })); svg.append(sweep);
  const hosts = [...new Set(list.map((a) => a.host))].sort();
  const n = Math.max(1, hosts.length), span = 2 * Math.PI / n;
  const dots = [];
  hosts.forEach((h, hi) => {
    const a0 = hi * span;
    if (n > 1) { const t = a0; svg.append(mk('line', { x1: RAD.cx, y1: RAD.cy, x2: RAD.cx + 178 * Math.sin(t), y2: RAD.cy - 178 * Math.cos(t), class: 'rsector' })); }
    const mid = a0 + span / 2;
    svg.append(mk('text', { x: RAD.cx + 188 * Math.sin(mid), y: RAD.cy - 188 * Math.cos(mid) + 4, class: 'rhost', 'text-anchor': Math.sin(mid) > 0.3 ? 'end' : Math.sin(mid) < -0.3 ? 'start' : 'middle' }, h));
    ['blocked', 'done', 'working', 'idle'].forEach((st, ri) => {
      const grp = list.filter((a) => a.host === h && (a.status === st || (st === 'idle' && !['blocked', 'done', 'working'].includes(a.status))));
      grp.forEach((a, k) => {
        // Each ring is shifted by a different fraction of the gap between its dots, so dots on neighbouring rings do not line up on one spoke.
        const f = (k + 0.5 + ([0, 0.5, 0.25, 0.75][ri] - 0.375) * 0.6) / grp.length, ang = a0 + span * (0.12 + 0.76 * Math.min(1, Math.max(0, f))), r = RAD.ring[st];
        dots.push({ a, st, ang, x: RAD.cx + r * Math.sin(ang), y: RAD.cy - r * Math.cos(ang) });
      });
    });
  });
  // Every dot carries its name, and no two names, dots or ring captions overlap: each label tries the right, left, above, below and the four corners
  // of its dot, in that order, and takes the first free one. The loudest states choose first.
  const big = (d) => d.st === 'blocked' || d.st === 'done';
  const nameOf = (d) => { const max = big(d) ? 12 : 10, t = nm(d.a); return t.length > max ? t.slice(0, max - 1) + '…' : t; };
  const keepOut = [{ x0: 144, y0: 146, x1: 216, y1: 208 }];   // the number in the middle
  Object.values(RAD.ring).forEach((r) => keepOut.push({ x0: RAD.cx + 2, y0: RAD.cy - r + 1, x1: RAD.cx + 52, y1: RAD.cy - r + 14 }));   // IDLE / WORKING / DONE / WAITING
  const placed = [], hit = (b, c, pad) => b.x0 < c.x1 + pad && b.x1 > c.x0 - pad && b.y0 < c.y1 + pad && b.y1 > c.y0 - pad;
  const dotBox = (d) => ({ x0: d.x - 8, y0: d.y - 8, x1: d.x + 8, y1: d.y + 8 });
  const order = { blocked: 0, done: 1, working: 2, idle: 3 };
  dots.slice().sort((p, q) => order[p.st] - order[q.st]).forEach((d) => {
    const txt = nameOf(d), bg = big(d), w = txt.length * (bg ? 6.6 : 5.6), h = bg ? 12 : 11, pad = bg ? 13 : 10, right = Math.sin(d.ang) >= 0;
    const at = (ax, ay, anchor) => ({ anchor, x: ax, y: ay, box: { x0: anchor === 'start' ? ax : anchor === 'end' ? ax - w : ax - w / 2, x1: anchor === 'start' ? ax + w : anchor === 'end' ? ax : ax + w / 2, y0: ay - h + 3, y1: ay + 3 } });
    const cands = [at(d.x + pad, d.y + 4, 'start'), at(d.x - pad, d.y + 4, 'end'), at(d.x, d.y - pad + 1, 'middle'), at(d.x, d.y + pad + h - 2, 'middle'),
                   at(d.x + pad - 3, d.y - pad + 4, 'start'), at(d.x - pad + 3, d.y - pad + 4, 'end'), at(d.x + pad - 3, d.y + pad + 6, 'start'), at(d.x - pad + 3, d.y + pad + 6, 'end')];
    [-13, 13, -26, 26].forEach((dy) => { cands.push(at(d.x + pad, d.y + 4 + dy, 'start'), at(d.x - pad, d.y + 4 + dy, 'end')); });   // a row up or down, when the side is taken
    [-34, 34].forEach((dx) => { cands.push(at(d.x + dx, d.y - pad + 1, 'middle'), at(d.x + dx, d.y + pad + h - 2, 'middle')); });
    if (!right) { const t = cands[0]; cands[0] = cands[1]; cands[1] = t; }
    const score = (c) => {
      let s = 0; const b = c.box;
      if (b.x0 < -12 || b.x1 > 372 || b.y0 < -12 || b.y1 > 372) s += 1000;
      keepOut.forEach((k) => { if (hit(b, k, 1)) s += 300; });
      dots.forEach((o) => { if (o !== d && hit(b, dotBox(o), 1)) s += 300; });
      placed.forEach((p) => { if (hit(b, p, 2)) s += 400; });
      return s;
    };
    let best = cands[0], bs = Infinity;
    for (const c of cands) { const s = score(c); if (s < bs) { best = c; bs = s; if (s === 0) break; } }
    placed.push(best.box); d.label = { txt, best, bg };
  });
  dots.forEach((d) => {
    const { a, st } = d, g = mk('g', { class: 'rdot ' + st + (isQuiet(a) ? ' quiet' : ''), tabindex: '0', role: 'button', 'aria-label': nm(a) + ', ' + (isQuiet(a) ? 'QUIET' : (STATE_LABEL[a.status] || a.status)) });
    g.dataset.key = keyOf(a);
    if (st === 'blocked') {
      const mins = Math.min(240, Math.round((a.for_s || 0) / 60));
      g.append(mk('circle', { cx: d.x, cy: d.y, r: 9 + Math.min(9, mins / 8), class: 'rpulse' }));
      g.append(mk('circle', { cx: d.x, cy: d.y, r: 7 + Math.min(7, mins / 12), class: 'rcore' }));
    } else g.append(mk('circle', { cx: d.x, cy: d.y, r: st === 'done' ? 6 : 4.5, class: 'rcore' }));
    g.append(mk('circle', { cx: d.x, cy: d.y, r: 17, class: 'rhit' }));
    g.append(mk('text', { x: d.label.best.x, y: d.label.best.y, class: 'rlbl' + (d.label.bg ? '' : ' sm'), 'text-anchor': d.label.best.anchor }, d.label.txt));
    gesture(g, { tap: () => openDetail(a.host, a.pane, 'all') });
    svg.append(g);
  });
  const waiting = list.filter((a) => a.status === 'blocked').length;
  const centre = mk('g', { class: 'rcentre', role: 'button', tabindex: '0', 'aria-label': 'Open what is waiting on you' });
  centre.append(mk('circle', { cx: RAD.cx, cy: RAD.cy, r: 38, class: 'rhit' }));
  gesture(centre, { tap: () => nextWaiting() });
  svg.append(centre);
  svg.append(mk('text', { x: RAD.cx, y: RAD.cy + 8, class: 'rnum' + (waiting ? ' hot' : ''), 'text-anchor': 'middle' }, String(waiting)));
  svg.append(mk('text', { x: RAD.cx, y: RAD.cy + 26, class: 'rcap', 'text-anchor': 'middle' }, 'WAITING'));
  // The numbers above the radar: also its legend (each tile is the colour of its dots), and how long the longest wait has been.
  const by = (st) => list.filter((a) => a.status === st), longest = Math.max(0, ...by('blocked').map((a) => a.for_s || 0));
  const stats = el('div', 'rstats');
  [['blocked', 'Waiting', longest ? 'longest ' + fmtAge(longest, true).main : 'nothing'], ['done', 'Finished', 'to read'], ['working', 'Working', 'busy now'], ['idle', 'Idle', 'free']].forEach(([st, lbl, sub], k) => {
    const t = el('div', 'rstat ' + st), n = el('b', null, String(by(st).length)); t.style.setProperty('--k', k);
    t.append(n, el('span', 'rl', lbl), el('span', 'rs', sub)); stats.append(t);
  });
  wrap.append(stats);
  wrap.append(svg);
  if (!list.length) wrap.append(el('div', 'empty', 'No sessions.'));
  return wrap;
}

// ---- the waiting ledger: how long agents sat blocked on you. A slim strip under Start new, and a sheet with the detail.
const fmtDur = (s) => { s = Math.round(s); if (s < 60) return '<1m'; const m = Math.floor(s / 60); return m < 60 ? m + 'm' : Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm'; };
function loadLedger() {
  return api('api/ledger').then((l) => { S.ledger = l; S.ledgerAt = Date.now(); if (S.tab === 'waiting' && !S.sheetOpen && !S.cur) paintMain(); }).catch(() => { /* a missing ledger just hides the strip */ });
}
function ledgerBars(days, w, h, gap) {
  const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h); svg.setAttribute('aria-hidden', 'true');
  const max = Math.max(1, ...days.map((d) => d.secs)), bw = (w - gap * (days.length - 1)) / days.length;
  days.forEach((d, i) => {
    const bh = d.secs ? Math.max(2, Math.round((h - 2) * d.secs / max)) : 2;
    const r = document.createElementNS(NS, 'rect');
    r.setAttribute('x', String(i * (bw + gap))); r.setAttribute('y', String(h - bh)); r.setAttribute('width', String(bw)); r.setAttribute('height', String(bh)); r.setAttribute('rx', '1.5');
    r.setAttribute('class', i === days.length - 1 ? 'today' : 'past');
    svg.append(r);
  });
  return svg;
}
function currentLedger() {
  // History is cached for a minute. Current counts come from the same snapshot
  // as the badge. Do not claim an elapsed total for tabs without a start time.
  if (!S.ledger || !S.q) return S.ledger;
  const rows = agents().filter(a => a.status === 'blocked');
  const secs = rows.every(a => Number.isFinite(a.for_s)) ? rows.reduce((n, a) => n + a.for_s, 0) : null;
  return { ...S.ledger, now: { n: rows.length, secs } };
}
function ledgerStrip() {
  const L = currentLedger();
  if (!L || !(L.today.n || L.now.n || L.days.some((d) => d.n))) return null;
  const b = btn('', 'ledger', openLedger); b.id = 'ledger';
  const t = el('div', 'lt');
  t.append(el('div', 'l1', L.now.n ? 'WAITING NOW  ' + L.now.n + (L.now.secs == null ? '' : ' · ' + fmtDur(L.now.secs)) : 'TODAY  ' + L.today.n + (L.today.n === 1 ? ' wait' : ' waits') + ' · ' + fmtDur(L.today.secs)),
           el('div', 'l2', L.now.n ? 'today so far: ' + L.today.n + (L.today.n === 1 ? ' wait' : ' waits') + ' · ' + fmtDur(L.today.secs) : (L.today.longest ? 'longest ' + fmtDur(L.today.longest.secs) + ' · ' + L.today.longest.label : 'nothing waited on you yet')));
  if (L.now.n) t.firstChild.classList.add('hot');
  b.append(t, ledgerBars(L.days, 70, 28, 4));
  return b;
}
function openLedger() {
  const L = currentLedger(); if (!L) return;
  const box = el('div');
  box.append(el('h3', null, 'Waiting on you'), el('div', 'sub', 'How long agents sat blocked on a question. Only waits Shepr watched from the first moment to the last are counted.'));
  const chart = el('div', 'lchart');
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const max = Math.max(1, ...L.days.map((d) => d.secs));
  L.days.forEach((d, i) => {
    const col = el('div', 'lcol' + (i === L.days.length - 1 ? ' today' : ''));
    const bar = el('div', 'lbar'); bar.style.height = (d.secs ? Math.max(4, Math.round(70 * d.secs / max)) : 2) + 'px';
    col.append(el('div', 'ln', d.n ? String(d.n) : ''), bar, el('div', 'ld', i === L.days.length - 1 ? 'today' : names[new Date(d.d + 'T12:00:00').getDay()]), el('div', 'lt2', d.secs ? fmtDur(d.secs) : ''));
    chart.append(col);
  });
  box.append(chart);
  if (L.now.n) box.append(el('div', 'warnbox', L.now.n + (L.now.n === 1 ? ' project is' : ' projects are') + ' waiting on you right now' + (L.now.secs == null ? '.' : ', ' + fmtDur(L.now.secs) + ' in all.')));
  if (L.today.top.length) {
    box.append(el('div', 'sec', 'Longest waits today'));
    const list = el('div', 'devbox');
    L.today.top.forEach((w) => { const r = el('div', 'hrow'); const m = el('div', 'meta'); m.append(el('div', 'ttl', w.label), el('div', 'sub', w.host)); r.append(m, el('b', 'ldur', fmtDur(w.secs))); list.append(r); });
    box.append(list);
  }
  const row = el('div', 'btns'); row.style.marginTop = '8px'; row.append(btn('Close', '', closeSheet)); box.append(row);
  openSheet(box);
}

// ---------------------------------------------------------------------------
// 7b. The watch: what the agents have been doing, on top of whether they wait. Everything here READS. Nothing in it sends.
// ---------------------------------------------------------------------------
const fmtTok = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n || 0)));
const awayWords = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? m + ' min' : m < 1440 ? Math.floor(m / 60) + 'h ' + two(m % 60) + 'm' : Math.floor(m / 1440) + 'd ' + Math.floor(m % 1440 / 60) + 'h'; };
function strip(cls, id) { const n = el('aside', 'strip ' + cls); if (id) n.id = id; return n; }   // an aside, not a div: a notice beside the list, not a row of it

// ---- everything has stopped: nothing is working any more, and something is waiting on you
function stoppedStrip() {
  const f = S.q && S.q.fleet;
  if (!f || f.working || !f.stopped_at || !(f.blocked || f.done)) return null;
  const n = strip('stopped', 'stopped'), secs = Math.max(0, S.q.now - f.stopped_at);
  n.append(el('b', null, 'EVERYTHING HAS STOPPED'), el('span', null, (secs >= 60 ? fmtAge(secs, true).main + ' ago · ' : '') + [f.blocked ? f.blocked + ' waiting on you' : '', f.done ? f.done + ' finished' : ''].filter(Boolean).join(', ')));
  return n;
}

// ---- a host chip is on and it hides sessions that wait on you. The filter is remembered between launches, so without this the list
// said "Nothing needs you" while the badge said 2 (one chip left on by accident looks like an empty Queue).
function filterStrip() {
  if (!S.host || !S.q) return null;
  const hid = agents().filter((a) => a.status === 'blocked' && !inHost(a));
  if (!hid.length) return null;
  const n = strip('nudge', 'filterstrip'), t = el('div', 'st');
  t.append(el('b', null, 'ONLY ' + S.host.toUpperCase() + ' IS SHOWN'), el('span', null, hid.length + ' more ' + (hid.length === 1 ? 'needs' : 'need') + ' you on ' + [...new Set(hid.map((a) => a.host))].join(', ')));
  n.append(t, btn('Show all', 'mini-btn', () => { S.host = null; store.set('shepr.host', null); S.shown.clear(); render(); }));
  return n;
}

// ---- notifications are off on this phone: say so once in a while, where it will be seen (a re-paired phone starts with none)
const NUDGE_DAYS = 7;
function pushNudge() {
  // Only in the Home Screen app: that is the one place an iPhone allows notifications at all, so anywhere else the button could do nothing.
  if (!S.q || S.q.push_on !== false || !standalone || !pushOK() || (typeof Notification !== 'undefined' && Notification.permission === 'denied')) return null;
  if (Date.now() - store.get('shepr.nudgeAt', 0) < NUDGE_DAYS * 86400000) return null;
  const n = strip('nudge', 'pushnudge'), t = el('div', 'st');
  t.append(el('b', null, 'NO NOTIFICATIONS ON THIS PHONE'), el('span', null, 'An agent can wait an hour before you know.'));
  const on = btn('Turn on', 'mini-btn', () => { store.set('shepr.nudgeAt', Date.now()); pushOn().then(() => fetchQueue(true)); });
  const no = btn('Not now', 'mini-btn dimb', () => { store.set('shepr.nudgeAt', Date.now()); paintMain(); });
  n.append(t, on, no);
  return n;
}

// ---- activity: what the fleet did. A slim strip in the Queue (the last 24 hours as ticks), and a sheet with the list.
const ACT = { data: null, at: 0, busy: false };
const ACT_KIND = {
  blocked: ['asked', 'warn'], answered: ['answered', 'ok'], done: ['finished', 'ok'], quiet: ['went quiet', 'warn'], stopped: ['all stopped', 'hot'],
  risk: ['ran', 'hot'], sent: ['you sent', 'accent'], send_failed: ['send failed', 'hot'], host_down: ['host down', 'hot'], host_up: ['host back', 'ok'],
};
function loadActivity(force) {
  if (ACT.busy || !S.dev || (!force && Date.now() - ACT.at < 60000)) return Promise.resolve();
  ACT.busy = true;
  return api('api/activity?limit=300').then((d) => { ACT.data = d; ACT.at = Date.now(); if (S.tab === 'waiting' && !S.sheetOpen && !S.cur) paintMain(); })
    .catch(() => { /* an older host has no activity: the strip simply stays away */ }).finally(() => { ACT.busy = false; });
}
function actTone(e) { return e.ev === 'risk' ? (e.level === 'danger' ? 'hot' : 'warn') : (ACT_KIND[e.ev] || ['', 'dim'])[1]; }
function activityStrip() {
  const d = ACT.data; if (!d || !d.items.length) return null;
  const b = btn('', 'ledger act', () => openActivity()); b.id = 'activity';
  const s = d.summary, bits = [];
  if (s.risk_danger) bits.push(s.risk_danger + ' risky');
  if (s.done) bits.push(s.done + ' finished');
  if (s.blocked) bits.push(s.blocked + (s.blocked === 1 ? ' question' : ' questions'));
  if (s.sent) bits.push(s.sent + ' sent');
  if (s.quiet) bits.push(s.quiet + ' quiet');
  const t = el('div', 'lt'), l1 = el('div', 'l1', 'ACTIVITY  24 h'); if (s.risk_danger) l1.classList.add('hot');
  t.append(l1, el('div', 'l2', bits.join(' · ') || d.total + ' events'));
  // The last 24 hours, left to right, one tick per event, coloured by what it was. A risky command is taller.
  const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'), W = 110, H = 28, span = 86400;
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('class', 'ticks');
  d.items.slice().reverse().forEach((e) => {
    const x = Math.max(0, Math.min(1, 1 - (d.now - e.t) / span)) * (W - 2) + 1, tall = e.ev === 'risk' && e.level === 'danger';
    const r = document.createElementNS(NS, 'rect');
    r.setAttribute('x', x.toFixed(1)); r.setAttribute('y', tall ? '2' : '11'); r.setAttribute('width', '1.6'); r.setAttribute('height', tall ? '24' : '12'); r.setAttribute('class', 't-' + actTone(e));
    svg.append(r);
  });
  b.append(t, svg);
  return b;
}
const ACT_FILTERS = [['all', 'All'], ['asks', 'Questions'], ['done', 'Finished'], ['risk', 'Risky'], ['sent', 'Sent']];
const ACT_MATCH = { all: () => true, asks: (e) => e.ev === 'blocked' || e.ev === 'answered', done: (e) => e.ev === 'done', risk: (e) => e.ev === 'risk', sent: (e) => e.ev === 'sent' || e.ev === 'send_failed' };
function actRow(e) {
  const r = el('div', 'arow' + (e.open ? ' open' : '')), kind = ACT_KIND[e.ev] || [e.ev, 'dim'];
  r.dataset.ev = e.ev; r.style.setProperty('--tone', 'var(--' + actTone(e) + ')');
  const when = new Date(e.t * 1000), today = new Date().toDateString() === when.toDateString();
  r.append(el('div', 'at', (today ? '' : when.toLocaleDateString([], { weekday: 'short' }) + ' ') + when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
  const m = el('div', 'am'), top = el('div', 'a1');
  if (e.host && S.q && S.q.hosts.length > 1 && e.ev !== 'stopped') top.append(hostPill(e.host));
  top.append(el('b', null, e.ev === 'stopped' ? 'Everything stopped' : (e.label || e.host || '')), el('i', null, e.ev === 'stopped' ? '' : kind[0]));
  m.append(top);
  // What is shown under it is DATA from the host (a question, your own words, a command an agent ran): text only, always.
  const more = e.ev === 'blocked' ? e.q : e.ev === 'answered' ? 'after ' + fmtDur(e.wait || 0) : e.ev === 'quiet' ? 'no output for ' + (e.mins || '?') + ' min'
    : e.ev === 'stopped' ? [e.blocked ? e.blocked + ' waiting' : '', e.done ? e.done + ' finished' : ''].filter(Boolean).join(', ')
    : e.ev === 'risk' ? shortWhat(e.what) + (e.helper ? ' (a helper)' : '') : (e.ev === 'sent' || e.ev === 'send_failed') ? e.text : e.ev === 'host_down' ? e.why : '';
  if (more) m.append(el('div', 'a2', more));
  if (e.ev === 'risk' && e.cmd) m.append(el('div', 'acmd selectable', e.cmd));
  r.append(m);
  if (e.open) gesture(r, { tap: () => { closeSheet(); openDetail(e.host, e.pane, 'all'); } });
  return r;
}
function openActivity(since, filter) {
  const box = el('div'); box.style.cssText = 'display:flex;flex-direction:column;min-height:0';
  const title = el('h3', null, 'Activity'), sub = el('div', 'sub', since ? 'What happened since you last looked.' : 'What your agents did, newest first. Tap one that is still open to go to it.');
  const seg = el('div', 'seg actseg'), list = el('div', 'golist actlist'); list.id = 'actlist';
  let cur = filter || 'all', data = null;
  const draw = () => {
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.f === cur));
    list.textContent = '';
    if (!data) { list.append(el('div', 'empty', 'Reading…')); return; }
    const hits = data.items.filter(ACT_MATCH[cur]);
    if (!hits.length) list.append(el('div', 'empty', cur === 'all' ? 'Nothing has happened yet.' : 'Nothing of that kind.'));
    hits.forEach((e) => list.append(actRow(e)));
    if (data.watch === false && (cur === 'all' || cur === 'risk')) list.append(el('div', 'dim fine', 'The watch is switched off on this host, so commands are not looked at.'));
  };
  ACT_FILTERS.forEach(([f, text]) => { const b = btn(text, 'mini-btn', () => { cur = f; draw(); }); b.dataset.f = f; seg.append(b); });
  const row = el('div', 'btns'); row.style.marginTop = '8px'; row.append(btn('Close', '', closeSheet));
  box.append(title, sub, seg, list, row);
  openSheet(box); draw();
  api('api/activity?limit=300' + (since ? '&since=' + encodeURIComponent(since) : '')).then((d) => { data = d; if (!since) { ACT.data = d; ACT.at = Date.now(); } draw(); })
    .catch((e) => { list.textContent = ''; list.append(el('div', 'empty', 'Could not read the activity: ' + e.message)); });
}

// ---- since you last looked: open the app after a while away and the first thing you see is what changed meanwhile
const AWAY_MS = 20 * 60000;
let lookTimer = null;
function noteLook() { if (!S.catchUp) store.set('shepr.lastLook', Date.now()); }
function checkAway() {
  const last = store.get('shepr.lastLook', 0), away = Date.now() - last;
  if (!S.dev || S.catchUp || !last || away < AWAY_MS) { noteLook(); return; }
  const since = (last + (S.skew || 0)) / 1000;
  api('api/activity?limit=300&since=' + encodeURIComponent(since.toFixed(1))).then((d) => {
    const s = d.summary, n = (s.done || 0) + (s.blocked || 0) + (s.risk || 0) + (s.quiet || 0) + (s.stopped || 0) + (s.host_down || 0);
    if (!n) { noteLook(); return; }
    S.catchUp = { since, away, summary: s };
    if (S.tab === 'waiting' && !S.sheetOpen && !S.cur) paintMain();
  }).catch(() => noteLook());
}
function catchUpCard() {
  const c = S.catchUp; if (!c) return null;
  const s = c.summary, n = strip('catchup', 'catchup'), t = el('div', 'st'), chips = el('div', 'cchips');
  t.append(el('b', null, 'WHILE YOU WERE AWAY · ' + awayWords(c.away)));
  // The three that matter most, then a count of the rest: the card is a glance, the sheet behind See it has all of it.
  let shown = 0, rest = 0;
  const chip = (num, one, many, tone) => { if (!num) return; if (shown >= 3) { rest += 1; return; } shown += 1; const x = el('span', 'cchip', num + ' ' + (num === 1 ? one : many)); x.style.setProperty('--tone', 'var(--' + tone + ')'); chips.append(x); };
  chip(s.risk_danger, 'risky command', 'risky commands', 'hot'); chip(Math.max(0, (s.risk || 0) - (s.risk_danger || 0)), 'flagged command', 'flagged commands', 'warn'); chip(s.done, 'finished', 'finished', 'ok'); chip(s.blocked, 'new question', 'new questions', 'warn');
  chip(s.answered, 'answered', 'answered', 'dim'); chip(s.quiet, 'went quiet', 'went quiet', 'warn'); chip(s.stopped, 'full stop', 'full stops', 'hot'); chip(s.host_down, 'host dropped', 'hosts dropped', 'hot');
  if (rest) { const x = el('span', 'cchip', '+' + rest + ' more'); x.style.setProperty('--tone', 'var(--dim)'); chips.append(x); }
  t.append(chips);
  const done = () => { S.catchUp = null; noteLook(); };
  n.append(t, btn('See it', 'mini-btn', () => { const since = c.since; done(); paintMain(); openActivity(since); }), btn('✕', 'mini-btn dimb x', () => { done(); paintMain(); }));
  return n;
}
function afterQueue() {   // once per good queue read: start the away check on the first one, then keep "last looked" current
  if (S.lookStarted) return;
  S.lookStarted = true;
  checkAway();
  lookTimer = setInterval(() => { if (!document.hidden) noteLook(); }, 30000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.lookStarted) checkAway(); else if (document.hidden) noteLook(); });

// ---- who is burning it: each session's share of this host's token use, by Claude Code's own counts (the Subs tab)
const BURN = { data: null, at: 0, busy: false, seq: 0, span: ['1h', '5h', '24h'].indexOf(store.get('shepr.burnspan', '5h')) >= 0 ? store.get('shepr.burnspan', '5h') : '5h', err: '' };
const SPAN_WORDS = { '1h': 'the last hour', '5h': 'the last 5 hours', '24h': 'the last 24 hours' };
function fetchBurn(force) {
  if (!S.dev || (!force && (BURN.busy || Date.now() - BURN.at < 30000))) return;
  const seq = ++BURN.seq;
  BURN.busy = true;
  api('api/burn?span=' + BURN.span).then((d) => { if (seq !== BURN.seq) return; BURN.data = d; BURN.err = ''; })
    .catch((e) => { if (seq !== BURN.seq) return; BURN.err = e.status === 404 ? 'old' : (e.message || 'failed'); })
    .finally(() => {
      if (seq !== BURN.seq) return;
      BURN.busy = false; BURN.at = Date.now(); paintBurn();
      if (BURN.data && BURN.data.available && !BURN.data.ready && $('burncard')) setTimeout(() => { if ($('burncard')) fetchBurn(true); }, 2500);
    });
}
function burnSpark(series) {
  const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'), W = 260, H = 26, n = series.length, bw = W / n;
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('class', 'bn-spark'); svg.setAttribute('aria-hidden', 'true');
  series.forEach((v, i) => { const h = Math.max(1, Math.round(v * (H - 2))), r = document.createElementNS(NS, 'rect'); r.setAttribute('x', (i * bw + 0.6).toFixed(1)); r.setAttribute('y', String(H - h)); r.setAttribute('width', (bw - 1.2).toFixed(1)); r.setAttribute('height', String(h)); if (v >= 0.999) r.setAttribute('class', 'peak'); svg.append(r); });
  return svg;
}
function burnCard() {
  const card = el('div', 'bn'); card.id = 'burncard';   // looks like a subscription card, but is not one: `.sc` means a plan card
  card.style.setProperty('--tone', 'var(--accent)'); card.style.setProperty('--i', 7);
  const head = el('div', 'sc-h'), chips = el('div', 'bn-spans');
  ['1h', '5h', '24h'].forEach((sp) => { const b = btn(sp, 'bn-span' + (BURN.span === sp ? ' on' : ''), () => { BURN.span = sp; store.set('shepr.burnspan', sp); BURN.data = null; paintBurn(); fetchBurn(true); }); b.dataset.span = sp; chips.append(b); });
  head.append(el('span', 'sc-n', SPAN_WORDS[BURN.span]), chips); card.append(head);
  const d = BURN.data, say = (t) => card.append(el('div', 'sc-l wrap plain', t));
  if (BURN.err === 'old') { say('This host runs an older Shepr that does not measure this yet. Restart Shepr on the host.'); return card; }
  if (!d) { say(BURN.err ? 'Could not read it: ' + BURN.err : 'Reading the sessions on this host…'); return card; }
  if (!d.available) { say(d.reason || 'Not measured on this host.'); return card; }
  if (!d.ready) { say('Reading the sessions on ' + (d.host || 'this host') + '…'); return card; }
  if (!d.rows.length) { say('No Claude session on ' + (d.host || 'this host') + ' used any tokens in ' + SPAN_WORDS[d.span] + '.'); return card; }
  const g = el('div', 'bn-g'); g.append(burnSpark(d.series || [])); card.append(g);
  const top = d.rows[0].share || 1;
  d.rows.forEach((r) => {
    const row = el('div', 'bn-r' + (r.open ? ' open' : '')), nm = el('span', 'bn-n'), bar = el('span', 'sc-bar'), fill = el('i'), tx = el('span', 'sc-rt');
    row.dataset.sid = r.sid;
    nm.append(el('b', null, r.label), el('i', 'bn-m ' + r.model, r.model));
    fill.style.width = Math.max(2, Math.round(r.share / top * 100)) + '%'; bar.append(fill);
    tx.textContent = Math.round(r.share * 100) + '%';
    const sub = el('span', 'bn-s', fmtTok(r.out) + ' out · ' + fmtTok(r.ctx) + ' read · ' + r.replies + (r.replies === 1 ? ' reply' : ' replies') + (r.helpers >= 0.1 ? ' · ' + Math.round(r.helpers * 100) + '% helpers' : '') + (r.open ? '' : ' · closed'));
    row.append(nm, bar, tx, sub);
    if (r.open) gesture(row, { tap: () => { closeSheet(); openDetail(r.host, r.pane, 'all'); } });
    card.append(row);
  });
  if (d.others && d.others.n) card.append(el('div', 'sc-note', d.others.n + ' more ' + (d.others.n === 1 ? 'session' : 'sessions') + ': ' + Math.round(d.others.share * 100) + '% between them.'));
  card.append(el('div', 'sc-note', d.sessions + (d.sessions === 1 ? ' session' : ' sessions') + ' on ' + (d.host || 'this host') + ' in ' + SPAN_WORDS[d.span] + ', ' + fmtTok(d.out) + ' tokens written. A share is an estimate from Claude Code’s own counts; other machines are not counted.'));
  return card;
}
function paintBurn() { const old = $('burncard'); if (old && old.parentNode) old.replaceWith(burnCard()); }
function whoBtn() {
  const b = btn('WHO \u203a', 'who', (e) => { e.stopPropagation(); openBurn(); }); b.id = 'burnbtn';
  b.setAttribute('aria-label', 'Who is burning it: each session\u2019s share of the tokens used'); return b;
}
function whoStrip() {
  const b = btn('', 'ledger', openBurn), t = el('div', 'lt'); b.id = 'burnbtn';
  t.append(el('div', 'l1', 'WHO IS BURNING IT'), el('div', 'l2', 'each Claude session\u2019s share of the tokens used on this host')); b.append(t); return b;
}
function openBurn() {
  const box = el('div'); box.style.cssText = 'display:flex;flex-direction:column;min-height:0';
  const list = el('div', 'golist bnlist'); list.append(burnCard());   // the one part that scrolls, in its own box
  const row = el('div', 'btns'); row.style.marginTop = '8px'; row.append(btn('Close', '', closeSheet));
  box.append(el('h3', null, 'Who is burning it'), el('div', 'sub', 'Each Claude session\u2019s share of the tokens used on this host. Tap one that is still open to go to it.'), list, row);
  openSheet(box); fetchBurn(true);
}

// ---- changes: what git says about the project a session runs in (this machine only). Read only.
const CHG_MARK = { M: 'changed', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', U: 'conflict', '?': 'new' };
function openChanges() {
  if (!S.cur) return;
  const at = { host: S.cur.host, pane: S.cur.pane }, q = 'host=' + encodeURIComponent(at.host) + '&pane=' + encodeURIComponent(at.pane);
  const box = el('div'); box.style.cssText = 'display:flex;flex-direction:column;min-height:0';
  const title = el('h3', null, 'Changes'), sub = el('div', 'sub', 'What git says about this project. Nothing here changes anything.'), body = el('div', 'chg'); body.id = 'chg';
  const row = el('div', 'btns'); row.style.marginTop = '8px';
  const back = btn('‹ Files', '', () => list()), close = btn('Close', '', closeSheet); back.hidden = true; row.append(back, close);
  box.append(title, sub, body, row);
  let data = null, viewSeq = 0;
  const fail = (e, seq) => { if (seq !== undefined && seq !== viewSeq) return; body.textContent = ''; body.append(el('div', 'empty', e.message)); };
  const list = () => {
    viewSeq += 1;
    back.hidden = true; body.textContent = ''; body.className = 'chg';
    const d = data; if (!d) { body.append(el('div', 'empty', 'Reading…')); return; }
    if (!d.git) { title.textContent = d.folder; sub.textContent = 'This folder is not a git project, so there is nothing to compare.'; return; }
    title.textContent = d.folder;
    const pills = el('div', 'chg-p');
    pills.append(el('span', 'pill ' + (d.detached ? 'warn' : ''), d.detached ? 'detached' : d.branch));
    if (d.ahead) pills.append(el('span', 'pill warn', d.ahead + ' not pushed'));
    if (d.behind) pills.append(el('span', 'pill', d.behind + ' behind'));
    if (d.upstream == null && !d.detached) pills.append(el('span', 'pill', 'no upstream'));
    pills.append(el('span', 'pill ' + (d.files.length ? 'warn' : 'ok'), d.files.length ? (d.files.length + d.more) + (d.files.length + d.more === 1 ? ' file changed' : ' files changed') : 'clean'));
    sub.textContent = d.files.length ? '+' + d.added + ' −' + d.deleted + ' lines not committed. Tap a file to read its changes.' : 'Nothing uncommitted.';
    body.append(pills);
    const files = el('div', 'golist chg-f'); files.id = 'chgfiles';
    d.files.forEach((f) => {
      const r = el('div', 'crow'), code = f.untracked ? '?' : (f.x !== ' ' ? f.x : f.y);
      r.dataset.path = f.path;
      r.append(el('span', 'cx c-' + (code === '?' ? 'new' : code), CHG_MARK[code] || code), el('span', 'cp', f.path),
               el('span', 'cn', f.add == null && f.del == null ? '' : '+' + (f.add || 0) + ' −' + (f.del || 0)));
      gesture(r, { tap: () => diff(f.path) });
      files.append(r);
    });
    if (d.more) files.append(el('div', 'dim fine', 'and ' + d.more + ' more files.'));
    if (d.files.length) body.append(files);
    if (d.commits.length) {
      body.append(el('div', 'sec', 'Latest commits'));
      const cl = el('div', 'golist chg-c');
      d.commits.forEach((c) => { const r = el('div', 'crow com' + (c.unpushed ? ' un' : '')); r.append(el('span', 'ch', c.h.slice(0, 7)), el('span', 'cp', c.s), el('span', 'cn', c.unpushed ? 'not pushed' : agoText(c.t).replace(' ago', ''))); cl.append(r); });
      body.append(cl);
    }
  };
  const diff = (path) => {
    const seq = ++viewSeq;
    back.hidden = false; body.textContent = ''; body.className = 'chg diffing';
    sub.textContent = path;
    const pre = el('div', 'dview selectable'); pre.id = 'dview'; pre.append(el('div', 'empty', 'Reading…')); body.append(pre);
    api('api/changes/diff?' + q + '&path=' + encodeURIComponent(path)).then((r) => {
      if (seq !== viewSeq) return;
      pre.textContent = '';
      if (r.binary) { pre.append(el('div', 'empty', 'A binary file: nothing to read.')); return; }
      if (!r.text) { pre.append(el('div', 'empty', 'No text changes to show.')); return; }
      // Each line is DATA from a file on the host: text only. The first character decides its colour, nothing else is read from it.
      r.text.split('\n').forEach((l) => { pre.append(el('div', 'dl ' + (l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : l.slice(0, 2) === '@@' ? 'hunk' : ''), l || ' ')); });
      if (r.truncated) pre.append(el('div', 'dim fine', 'Cut here: the rest is too long for a phone.'));
    }).catch((e) => fail(e, seq));
  };
  openSheet(box); list();
  const initSeq = viewSeq;
  api('api/changes?' + q).then((d) => { if (initSeq !== viewSeq) return; data = d; list(); }).catch((e) => fail(e, initSeq));
}

// ---- notifications: the host pushes "something changed", the service worker asks what and shows it
const pushOK = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const keyBytes = (b64) => { const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - b64.length % 4) % 4)); return Uint8Array.from(s, (c) => c.charCodeAt(0)); };
function loadPush() {
  if (S.pushLoading) return S.pushLoading;
  S.pushLoading = api('api/push/config').then((c) => { S.push = c; if (S.tab === 'settings') paintMain(); }).catch(() => { /* the banner says what is wrong */ })
    .finally(() => { S.pushLoading = null; });
  return S.pushLoading;
}
async function pushOn() {
  try {
    if (!S.push) await loadPush();
    if (!S.push) throw new Error('the host did not answer');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { notify('Notifications are blocked for Shepr. Turn them on in the iPhone Settings, under Notifications.', true); paintMain(); return; }
    const reg = await navigator.serviceWorker.ready;
    const old = await reg.pushManager.getSubscription();
    if (old) await old.unsubscribe();   // a subscription is tied to one host key: always start fresh
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(S.push.key) });
    S.push = await post('api/push/subscribe', { subscription: sub.toJSON(), prefs: { blocked: true, done: false } });
    notify('Notifications are on.', false);
  } catch (e) { notify('Could not turn notifications on: ' + e.message, true); }
  paintMain();
}
async function pushOff() {
  try {
    const reg = await navigator.serviceWorker.ready; const s = await reg.pushManager.getSubscription(); if (s) await s.unsubscribe();
    S.push = await post('api/push/unsubscribe', {});
    if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
  } catch (e) { notify(e.message, true); }
  paintMain();
}
function pushPref(k, v) { post('api/push/prefs', Object.assign({}, S.push.prefs, { [k]: v })).then((c) => { S.push = c; paintMain(); }).catch((e) => { notify(e.message, true); paintMain(); }); }
function notifyCard() {
  const c = el('div', 'card'); c.id = 'notifycard';
  c.append(el('h2', null, 'Notifications'));
  if (!S.push && S.dev) loadPush();
  if (!pushOK()) { c.append(el('p', 'dim', 'iPhone only allows notifications for apps on the Home Screen. Tap Share, then Add to Home Screen, and open Shepr from there.')); return c; }
  if (typeof Notification !== 'undefined' && Notification.permission === 'denied') { c.append(el('p', 'dim', 'Notifications are blocked for Shepr. Turn them on in the iPhone Settings, under Notifications, then come back.')); return c; }
  if (!S.push || !S.push.subscribed) {
    c.append(el('p', 'dim', 'Get a buzz when an agent is waiting on you, so you do not find out an hour late. The host only says "something changed"; this phone then asks it what, so nothing about your sessions passes through Apple.'));
    const b = btn('Turn on notifications', 'mini-btn', pushOn); b.id = 'pushon'; c.append(b);
    return c;
  }
  const row = (label, key) => { const r = el('label', 'chk'); const cb = el('input'); cb.type = 'checkbox'; cb.checked = !!S.push.prefs[key]; cb.addEventListener('change', () => pushPref(key, cb.checked));
    const m = el('div', 'meta'); m.append(el('div', 'ttl', label)); r.append(cb, m); return r; };
  c.append(row('An agent is waiting on me', 'blocked'), row('An agent finished', 'done'), row('Everything has stopped', 'stopped'),
           row('An agent has gone quiet (' + ((S.q && S.q.quiet_min) || 15) + ' min with no output)', 'quiet'), row('An agent ran something risky', 'risk'));
  if (S.push.last) {   // what the push service said to the last push: "accepted" means Apple has it, so a silent phone is a phone setting
    const L = S.push.last, ok = L.code >= 200 && L.code < 300;
    c.append(el('p', 'dim', 'Last push ' + new Date(L.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + ' (' + L.why + '): Apple answered ' + L.code + (ok ? ', so it reached Apple. If nothing showed, check Focus (the moon or bed icon) and Settings, Notifications, Shepr.' : '. It did not go through.')));
  }
  const acts = el('div', 'btns'); acts.style.marginTop = '8px';
  acts.append(btn('Send a test', '', () => post('api/push/test', {}).then((r) => { notify(r.ok ? 'Apple accepted it. If nothing appears in a few seconds, check Focus and Settings, Notifications, Shepr.' : 'The push service answered ' + r.status + '.', !r.ok); loadPush(); }).catch((e) => notify(e.message, true))), btn('Turn off', '', pushOff));
  c.append(acts);
  return c;
}
function updateBadge() {
  if (!('setAppBadge' in navigator)) return;
  const n = agents().filter((a) => a.status === 'blocked').length;   // every host: a filter on the Queue must not shrink the badge
  (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => { /* needs notification permission */ });
}
function publishedPane(host, pane) {
  const exact = byKey(host + '|' + pane);
  if (exact) return exact;
  const project = projectFor(host, pane);
  if (project) return { ...project, pane };
  const wsPrefix = pane && pane.indexOf(':') > 0 ? pane.slice(0, pane.indexOf(':') + 1) : '';
  if (!wsPrefix) return null;
  return agents().find((a) => a.host === host && a.pane && a.pane.indexOf(wsPrefix) === 0) || null;
}
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'open' && e.data.host && S.dev) {
    if (S.sheetOpen) closeSheet();
    const hit = publishedPane(e.data.host, e.data.pane);
    openDetail(e.data.host, hit ? hit.pane : e.data.pane, 'all');
  }
});

// ---------------------------------------------------------------------------
// 8. Hosts and keys views
// ---------------------------------------------------------------------------
let hostsTimer = null, hostsBusy = false;
function loadHosts() {
  if (hostsBusy) return Promise.resolve();
  hostsBusy = true;
  clearTimeout(hostsTimer);
  return api('api/hosts').then((h) => {
    S.hosts = h;
    if (S.tab === 'hosts' || S.tab === 'settings') paintMain();
    // Keep watching a running scan, but only while you are looking at it, and only ever one timer.
    if (h.scan && h.scan.running && (S.tab === 'hosts' || S.tab === 'settings')) hostsTimer = setTimeout(loadHosts, 1500);
  }).catch(() => { /* the banner already says what is wrong */ })
    .finally(() => { hostsBusy = false; });
}

function copyText(text, what) {
  const done = () => notify('Copied ' + (what || 'it') + '.', false);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
  } else fallbackCopy(text, done);
}
function fallbackCopy(text, done) {
  const t = el('textarea'); t.value = text; t.style.cssText = 'position:fixed;opacity:0;left:-1000px';
  document.body.append(t); t.select();
  try { document.execCommand('copy'); done(); } catch (e) { notify('Could not copy: select it by hand.', true); }
  t.remove();
}

function hostRow(h) {
  const r = el('div', 'hrow');
  const m = el('div', 'meta');
  const counts = Object.keys(h.counts || {}).map((k) => h.counts[k] + ' ' + k).join(', ');
  const isHid = hiddenHosts.has(h.id);
  m.append(el('div', 'ttl', h.id + (h.kind === 'local' ? ' · this machine' : h.kind === 'session' ? ' · a herdr session here' : h.kind === 'tmux' ? ' · tmux over ssh, read only' : '') + (isHid ? ' · hidden from bar' : '')),
           el('div', 'sub' + (h.status !== 'ok' && h.enabled ? ' bad' : ''), h.status === 'ok' ? (counts || 'no sessions') : !h.enabled ? 'saved, switched off'
             : ((h.error || 'not answering').slice(0, 90) + (h.last_ok ? '  \u00b7  last seen ' + agoText(h.last_ok) : '  \u00b7  not seen since Shepr started'))));
  r.append(m);
  const st = h.kind === 'local' ? 'ok' : !h.enabled ? 'off' : h.status === 'ok' ? 'ok' : 'bad';
  r.append(el('span', 'pill ' + (st === 'ok' ? 'ok' : st === 'bad' ? 'bad' : ''), st === 'ok' ? 'on' : st === 'off' ? 'off' : 'down'));
  r.dataset.host = h.id; r.classList.toggle('hidden-host', isHid);
  // A display choice on this phone only (never a herdr or host change), so it needs no confirm and works with a read-only host too.
  const hb = btn(isHid ? 'Show' : 'Hide', 'mini-btn hidebtn' + (isHid ? '' : ' dim'), () => {
    hiddenHosts.set(h.id, !isHid);
    notify(isHid ? h.id + ' is back on the top bar when it is answering.' : h.id + ' is off the top bar. Show brings it back.');
    paintMain(); paintHostbar();
  });
  hb.setAttribute('aria-label', (isHid ? 'Show ' : 'Hide ') + h.id + ' on the top bar'); hb.title = isHid ? 'Show on the top bar' : 'Hide from the top bar';
  r.append(hb);
  if (h.kind === 'remote' && S.hosts && S.hosts.writes) {
    r.append(btn(h.enabled ? 'Turn off' : 'Turn on', 'mini-btn' + (h.enabled ? ' warn' : ''),
      () => prepare({ kind: h.enabled ? 'host_disable' : 'host_enable', id: h.id })));
  }
  return r;
}

const PEER_STATE = {
  ready: ['ready', 'ok'], nokey: ['needs key', 'warn'], hostkey: ['first connect', 'warn'],
  noherdr: ['no herdr', ''], down: ['unreachable', 'bad'],
};
function peerRow(p) {
  const r = el('div', 'hrow');
  const m = el('div', 'meta');
  m.append(el('div', 'ttl', p.name), el('div', 'sub', p.os + ' · ' + p.ip + ' · ' + p.detail));
  const ps = PEER_STATE[p.state] || [p.state, ''];
  r.append(m, el('span', 'pill ' + ps[1], ps[0]));
  if (p.state === 'ready' && S.hosts.writes) r.append(btn('Add', 'mini-btn', () => prepare({ kind: 'host_add', name: p.name })));
  if (p.state === 'nokey' && S.hosts.enroll) {
    r.append(btn('Copy key', 'mini-btn warn', () => copyText(S.hosts.enroll, 'the one-line command. Paste it on ' + p.name)));
  }
  if (p.state === 'hostkey') r.append(btn('Copy', 'mini-btn warn', () => copyText('ssh ' + p.name, 'ssh ' + p.name)));
  return r;
}

function paintHostsView(m) {
  const H = S.hosts;
  if (!H) { m.append(el('div', 'empty', 'Loading hosts…')); return; }
  m.append(section('Hosts herdr can reach', H.saved.length));
  H.saved.forEach((h) => m.append(hostRow(h)));

  m.append(section('Find hosts on your tailnet'));
  const c = el('div', 'card hscan');
  const r = el('div', 'radar sm' + (H.scan.running ? ' scan' : '')); r.append(el('i'), el('i'), el('i'), el('b'));
  const side = el('div', 'side');
  side.append(el('p', 'dim', H.scan.running ? "Looking\u2026 trying ssh with this host's key, never prompting."
    : H.scan.at ? 'Scanned ' + clock(H.scan.at) + ': ' + H.scan.peers.length + ' machine' + (H.scan.peers.length === 1 ? '' : 's') + ' of yours found, not yet added.'
    : 'Only machines that belong to you are tried. Shared-in nodes are never touched.'));
  const sb = btn(H.scan.running ? 'Scanning\u2026' : 'Scan tailnet', 'bigbtn', startScan);
  sb.disabled = H.scan.running || !H.writes;
  side.append(sb);
  c.append(r, side);
  m.append(c);
  H.scan.peers.forEach((p) => m.append(peerRow(p)));
  if (H.scan.peers.some((p) => p.state === 'nokey')) {
    const k = el('div', 'card');
    k.append(el('h2', null, 'Why "needs key"'));
    k.append(el('p', null, H.hub + " cannot ssh there yet. Copy the one-line command and run it once on that machine; it adds " + H.hub + "'s public key to authorized_keys. Then Scan again."));
    m.append(k);
  }
}

function startScan() {
  post('api/hosts/scan', {}).then(() => loadHosts())
    .catch((e) => notify(e.message, true));
}

// ---- Settings: four sections behind a bar so each one fits a screen (Law 17: the page never scrolls). Display is a set of
// choices kept on this phone; Alerts and Phones are the host's lists; About holds the build, and the two links sit at the bottom.
const SET_SEGS = [['display', 'Display'], ['alerts', 'Alerts'], ['subs', 'Subs'], ['phones', 'Phones'], ['about', 'About']];
let setSeg = store.get('shepr.setseg', 'display');
const REFRESH_NOTE = { fast: 'queue every 5 s, an open session every 3 s', normal: 'queue every 10 s, an open session every 6 s', slow: 'queue every 30 s, an open session every 15 s',
                       manual: 'only when you pull down, tap refresh, or come back to the app' };
function setRow(label, hint, ctl) {
  const r = el('div', 'setrow'); r.dataset.set = label.toLowerCase().replace(/[^a-z]+/g, '-');
  r.append(el('div', 'ttl', label), ctl);
  if (hint != null) { r._hint = el('div', 'sub', hint); r.append(r._hint); }
  return r;
}
function setChoice(key, after) {   // a row of choices from PREFS, the chosen one lit
  const c = el('div', 'segc'); c.dataset.pref = key;
  PREFS[key].opts.forEach(([v, text]) => {
    const b = btn(text, 'segb' + (prefs.get(key) === v ? ' on' : ''), () => {
      prefs.set(key, v);
      c.querySelectorAll('.segb').forEach((x) => x.classList.toggle('on', x === b));
      if (after) after(v);
    });
    b.dataset.v = v; c.append(b);
  });
  return c;
}
function setStep(bump, text) {   // a minus, the value, a plus
  const c = el('div', 'stepc'), val = el('span', 'val', text());
  const go = (d) => () => { bump(d); val.textContent = text(); };
  c.append(btn('−', 'segb', go(-1)), val, btn('+', 'segb', go(1)));
  return c;
}
function setDisplay(b) {
  const refresh = setRow('Refresh', REFRESH_NOTE[prefs.get('refresh')], el('div'));
  refresh.replaceChild(setChoice('refresh', (v) => { refresh._hint.textContent = REFRESH_NOTE[v]; startPolls(); }), refresh.children[1]);
  b.append(
    setRow('Text size', null, setStep((d) => bumpTfs(d), () => String(tfs))),
    setRow('Splash screen', null, setChoice('splash')),
    setRow('Animations', null, setChoice('motion', () => { REDUCED = osReduced() || prefs.get('motion') === 'off'; applyMotion(); })),
    setRow('Open on', null, setChoice('open')),
    refresh,
    setRow('Slash commands', null, setChoice('slash', () => paintSlash())),
    setRow('Top spacing', 'The phone reports ' + reportedInset() + 'px at the top', setStep((d) => { topx = Math.max(0, Math.min(80, topx + d * 4)); applyTopx(true); }, () => topx + 'px')),
  );
}
// Settings > Subs: which subscriptions the Subs tab tracks. One row each, all on this one page. The host keeps the choice and an untracked
// plan is not even measured (so Kimi's key is not used unless Kimi is on).
const SUB_NOTE = { claude: 'Claude Code plan: the 5-hour and weekly windows', codex: 'Codex plan limits, read from its own session files',
                   kimi: 'Needs a KIMI_API_KEY on the host', grok: 'Grok credit usage, read from its own log',
                   google: 'Gemini in Antigravity · 5-hour and weekly limits' };
function setSubs(b) {
  if (!BUD.data && !BUD.err) fetchBudget(false).then(() => { if (S.tab === 'settings' && (BUD.data || BUD.err)) render(); });   // the rows need the host's list of subscriptions
  const d = BUD.data;
  if (!d || !d.providers) {
    b.append(el('div', 'bd-empty', BUD.err ? 'Unavailable: ' + BUD.err : 'Reading\u2026'));
    if (BUD.err) b.append(btn('Retry', 'mini-btn', () => { BUD.err = ''; render(); fetchBudget(true).then(() => { if (S.tab === 'settings') render(); }); }));
    return;
  }
  if (d.meter_off) { b.append(el('div', 'bd-empty', 'The subscription meter is switched off on this host (SHEPR_USAGE=0).')); return; }
  d.providers.forEach((p) => {
    const bt = btn(p.tracked ? 'Tracked' : 'Off', 'mini-btn' + (p.tracked ? ' on' : ' dim'), () => toggleTracked(p.id));
    bt.dataset.provider = p.id; bt.setAttribute('aria-pressed', String(!!p.tracked));
    b.append(setRow(p.name, SUB_NOTE[p.id] || null, bt));
  });
}
function setPhones(b) {
  const H = S.hosts, q = S.q;
  const me = el('div', 'card');
  me.append(el('h2', null, 'This phone'),
            el('p', null, (S.dev ? S.dev.name : '?') + ' is paired with ' + ((q && q.host) || (S.hello && S.hello.name) || 'the host') + '.'));
  const mine = H && H.devices.find((d) => d.you);
  if (mine) me.append(el('div', 'code selectable', mine.fp));
  b.append(me);
  if (H) {
    b.append(section('Phones the host trusts', H.devices.length));
    const box = el('div', 'devbox');   // the one list here: it takes the spare room and scrolls in place
    H.devices.forEach((d) => {
      const r = el('div', 'hrow'); const mm = el('div', 'meta');
      mm.append(el('div', 'ttl', d.name + (d.you ? ' (this phone)' : '')),
                el('div', 'sub', d.fp.slice(0, 20) + '… · seen ' + (d.last_seen ? agoText(d.last_seen) : 'never')));
      r.append(mm);
      if (H.writes) r.append(btn('Revoke', 'mini-btn bad', () => prepare({ kind: 'device_revoke', id: d.id })));
      box.append(r);
    });
    b.append(box);
    const more = () => box.classList.toggle('more', box.scrollTop + box.clientHeight < box.scrollHeight - 2);   // a soft fade at the bottom says there is more to scroll to
    box.addEventListener('scroll', more); requestAnimationFrame(more);
  }
  const add = el('div', 'hrow'), am = el('div', 'meta');
  am.append(el('div', 'ttl', 'Pair another phone'), el('div', 'sub', 'On the host run: shepr pair, then tap Scan'));
  add.append(am); b.append(add);
  if (q && q.car && q.car.active) {
    const cr = el('div', 'hrow'), cm = el('div', 'meta');
    const carDesc = isCodexView(q.car) ? 'Codex' : q.car.screen === 'core'
      ? ((q.car.screen_label || 'Core') + (q.car.core_view ? ' \u00b7 ' + q.car.core_view : ''))
      : (q.car.label || q.car.pane || 'connected');
    cm.append(el('div', 'ttl', 'Car screen'), el('div', 'sub', 'Active \u00b7 ' + carDesc));
    cr.append(cm, btn('End car session', 'mini-btn bad', endCarSession));
    b.append(cr);
  }
  const row = el('div', 'btns'); row.append(btn('Forget this phone…', 'bad', forgetThisPhone)); b.append(row);
}
function setAbout(b) {
  const q = S.q, n = Object.keys(drafts.all()).length;
  const c = el('div', 'card');
  c.append(el('h2', null, 'Shepr ' + BUILD),
           el('p', null, 'Host ' + ((q && q.host) || (S.hello && S.hello.name) || '?') + (q && q.server_build ? ' runs ' + q.server_build : '')
             + (q && q.writes ? '. Sends always preview first; Shepr never approves anything by itself.' : '. Read-only host.')),
           el('p', 'dim', 'The private key stays in this app and signs every request.' + (standalone ? '' : ' Add Shepr to the Home Screen so iOS keeps it.')),
           el('p', 'dim', 'Blocked time is watched every ' + ((q && q.poll_s) || 15) + ' s; ≥ means it was already blocked when watching began.'));
  b.append(c);
  const r1 = el('div', 'btns'); r1.append(btn('Gestures', '', openHelp), btn('Reload Shepr', '', () => location.reload()));
  const clr = btn('Clear unsent drafts' + (n ? ' (' + n + ')' : ''), '', () => { store.set('shepr.drafts', {}); notify('Unsent drafts cleared.', false); paintMain(); });
  clr.disabled = !n;
  const r2 = el('div', 'btns'); r2.append(clr);
  b.append(r1, r2);
}
function settingsFoot() {   // the two links, always at the very bottom of Settings
  const f = el('div', 'setfoot');
  const link = (href, text) => { const a = el('a', null, text); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; };
  f.append(link('https://nixfred.com', 'nixfred.com'), link('https://github.com/nixfred/shepr', 'Shepr on GitHub'));
  return f;
}
function paintSettingsView(m) {
  const seg = SET_SEGS.some((x) => x[0] === setSeg) ? setSeg : 'display';
  const bar = el('div', 'setseg'); bar.id = 'setseg';
  SET_SEGS.forEach(([id, text]) => { const bt = btn(text, 'mini-btn' + (id === seg ? ' on' : ''), () => { setSeg = id; store.set('shepr.setseg', id); paintMain(); }); bt.dataset.seg = id; bar.append(bt); });
  const body = el('div', 'setbody'); body.id = 'setbody';
  ({ display: setDisplay, alerts: (x) => x.append(notifyCard()), subs: setSubs, phones: setPhones, about: setAbout })[seg](body);
  m.append(bar, body, settingsFoot());
}

function openHelp() {
  const box = el('div');
  box.append(el('h3', null, 'Moving around'), el('div', 'sub', 'Tap, double-tap and hold. None of them ever sends anything.'));
  const kv = el('div', 'kv');
  [['Queue row', 'tap opens \u00b7 hold peeks at the last lines'],
   ['Session title', 'tap = Go To \u00b7 double-tap = next waiting \u00b7 hold = previous session'],
   ['\u25c0  \u25b6', 'tap steps \u00b7 hold jumps to first or last'],
   ['Tab', 'tap switches \u00b7 double-tap refreshes \u00b7 hold = Go To'],
   ['Host chip', 'tap filters \u00b7 double-tap clears \u00b7 hold = only that host']]
    .forEach((r) => { kv.append(el('div', 'k', r[0]), el('div', 'v', r[1])); });
  box.append(kv);
  const row = el('div', 'btns'); row.append(btn('Got it', 'go', closeSheet)); box.append(row);
  openSheet(box);
}

function forgetThisPhone() {
  const box = el('div');
  box.append(el('h3', null, 'Forget this phone?'),
             el('div', 'sub', 'Deletes the key from this app. The host keeps trusting it until you revoke it there.'));
  const row = el('div', 'btns');
  row.append(btn('Cancel', '', closeSheet), btn('Forget', 'go appr', () => {
    forgetDevice().then(() => { S.dev = null; S.q = null; closeSheet(); showPair('This phone forgot its key. Pair again to continue.'); })
      .catch((e) => { closeSheet(); notify('Could not delete the key from this phone: ' + (e && e.message || 'storage error') + '. It is still paired.', true); });
  }));
  box.append(row); openSheet(box);
}

// ---------------------------------------------------------------------------
// 9. Sheet (one at a time): confirm / peek / go to
// ---------------------------------------------------------------------------
let sheetTimer = null, sheetOnClose = null;
function openSheet(node, onClose) {
  clearTimeout(sheetTimer);
  const prev = sheetOnClose; sheetOnClose = onClose || null;
  if (prev) prev();
  const sh = $('sheet');
  sh.textContent = ''; sh.append(node);
  $('shade').hidden = false; sh.hidden = false; S.sheetOpen = true;
}
function closeSheet() {
  clearTimeout(sheetTimer);
  const cb = sheetOnClose; sheetOnClose = null;
  $('shade').hidden = true; $('sheet').hidden = true; $('sheet').textContent = ''; S.sheetOpen = false;
  if (cb) cb();
}
$('shade').addEventListener('click', closeSheet);

function btn(text, cls, fn) {
  const b = el('button', cls, text); b.type = 'button'; b.addEventListener('click', fn); return b;
}

// ---- peek (hold a row): the last lines without leaving the list
function openPeek(a, ctx) {
  const box = el('div');
  box.append(el('h3', null, label(a)), el('div', 'sub', [a.title, a.host, STATE_LABEL[a.status] || a.status].filter(Boolean).join(' · ')));
  const pre = el('div', 'peek selectable', 'reading…');
  box.append(pre);
  const row = el('div', 'btns');
  row.append(btn('Close', '', closeSheet),
             btn('Project', '', () => { closeSheet(); openGoTo(a.project); }),
             btn('Open', 'go', () => { closeSheet(); openDetail(a.host, a.pane, ctx); }));
  box.append(row);
  openSheet(box);
  api('api/pane?host=' + encodeURIComponent(a.host) + '&pane=' + encodeURIComponent(a.pane) + '&lines=14')
    .then((r) => {
      const info = sessionStatus(r.agent || a, r.text);
      box.querySelector('.sub').textContent = info.summary;
      renderBlocks(pre, info.body); pre.scrollTop = pre.scrollHeight;
    })
    .catch((e) => { pre.textContent = sessionMissing(e) ? 'That session is gone.' : 'Could not read: ' + e.message; });
}

// ---- Go To: every session on every host, searchable
function openGoTo(prefill) {
  const box = el('div');
  box.style.cssText = 'display:flex;flex-direction:column;min-height:0';
  const inp = el('input', 'search'); inp.type = 'search'; inp.placeholder = 'Go to project, session or host';
  inp.value = prefill || ''; inp.autocomplete = 'off'; inp.autocapitalize = 'off'; inp.spellcheck = false;
  const list = el('div', 'golist');
  box.append(inp, list);
  const row = el('div', 'btns'); row.style.marginTop = '8px';
  row.append(btn('Close', '', closeSheet));
  box.append(row);
  const draw = () => {
    list.textContent = '';
    const toks = inp.value.toLowerCase().split(/\s+/).filter(Boolean);
    const { command, active, standby } = partitionProjects(true);
    const match = (a, bucket) => {
      const hay = [bucket, a.boss_active ? 'boss' : '', a.host, a.wlabel, a.project, a.title, a.workspace, a.pane, a.agent, a.status, a.cwd].join(' ').toLowerCase();
      return toks.every((t) => hay.indexOf(t) >= 0);
    };
    const buckets = [
      ['Command', command && match(command, 'command') ? [command] : []],
      ['Active', active.filter((a) => match(a, 'active'))],
      ['Standby', standby.filter((a) => match(a, 'standby'))],
    ];
    let total = 0;
    for (const [title, hits] of buckets) {
      if (!hits.length) continue;
      total += hits.length;
      list.append(section(title, title === 'Command' ? null : hits.length));
      hits.forEach((a) => {
        if (!a.pane) { list.append(shellRow(a)); return; }
        const n = itemNode(a, 'all', false, 0).cloneNode(true);   // clone drops the list gestures
        n.classList.remove('enter');
        gesture(n, { tap: () => { closeSheet(); openDetail(a.host, a.pane, 'go'); } });
        list.append(n);
      });
    }
    if (!total) list.append(el('div', 'empty', 'Nothing matches.'));
  };
  inp.addEventListener('input', draw);
  draw();
  openSheet(box);
}

// ---- Start new: a brand-new project. Ask for the name that goes on the herdr title bar and the folder under ~/Projects,
// then (after you confirm) herdr makes the project, the folder is made, and the start command is typed in it.
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const DIR_OK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
function openNewProject() {
  const box = el('div'); box.style.cssText = 'display:flex;flex-direction:column;min-height:0';
  let tab = store.get('shepr.newtab', 'new') === 'existing' ? 'existing' : 'new';
  const sub = el('div', 'sub'), seg = el('div', 'seg'), body = el('div');
  seg.id = 'np-tabs'; body.style.cssText = 'display:flex;flex-direction:column;min-height:0;flex:1 1 auto';
  const bNew = btn('New project', 'mini-btn', () => show('new')), bOld = btn('Existing folder', 'mini-btn', () => show('existing'));
  bNew.dataset.tab = 'new'; bOld.dataset.tab = 'existing'; seg.append(bNew, bOld);
  box.append(el('h3', null, 'Start a project'), sub, seg, body);
  const show = (t, first) => {
    tab = t; store.set('shepr.newtab', t);
    bNew.classList.toggle('on', t === 'new'); bOld.classList.toggle('on', t === 'existing');
    body.textContent = '';
    if (t === 'new') { sub.textContent = 'Makes a new herdr project, creates its folder in ~/Projects, and starts your chosen agent in it. You confirm first.'; newProjectForm(body, first); }
    else { sub.textContent = 'Opens a folder you already have as a herdr project. Nothing in it is created or changed. You confirm first.'; existingFolderPicker(body); }
  };
  openSheet(box);
  show(tab, true);
}

function newProjectForm(box, focusIt) {
  const field = (label, input) => { const f = el('div', 'npf'); f.append(el('div', 'k', label), input); return f; };
  const mk = (ph, max) => { const i = el('input', 'search'); i.type = 'text'; i.placeholder = ph; i.maxLength = max; i.autocomplete = 'off'; i.autocapitalize = 'off'; i.spellcheck = false; return i; };
  const defAgent = START_AGENTS.some(([k]) => k === (S.hello && S.hello.new_agent)) ? S.hello.new_agent : 'claude';
  const savedAgent = store.get('shepr.newagent', '');
  let agent = START_AGENTS.some(([k]) => k === savedAgent) ? savedAgent : defAgent;
  const name = mk('shows on the herdr title bar', 60), dir = mk('folder-name', 80), first = mk('optional: what should ' + agentName(agent) + ' start on?', 500);
  name.id = 'np-name'; dir.id = 'np-dir'; first.id = 'np-msg';
  const aseg = el('div', 'seg'); aseg.id = 'np-agent';
  const abtns = START_AGENTS.map(([k, lbl]) => {
    const b = btn(lbl, 'mini-btn', () => { agent = k; store.set('shepr.newagent', k); syncAgent(); });
    b.dataset.agent = k; aseg.append(b); return b;
  });
  const syncAgent = () => {
    abtns.forEach((b) => b.classList.toggle('on', b.dataset.agent === agent));
    first.placeholder = 'optional: what should ' + agentName(agent) + ' start on?';
  };
  const hostsOk = ((S.q && S.q.hosts) || []).filter((h) => h.status === 'ok' && h.kind !== 'tmux');
  let sel = null;
  if (hostsOk.length > 1) {
    sel = el('select', 'search'); sel.id = 'np-host';
    const lh = localHost();
    hostsOk.forEach((h) => { const o = el('option', null, h.id); o.value = h.id; if (lh && h.id === lh) o.selected = true; sel.append(o); });
  }
  const where = el('div', 'dim'); where.style.cssText = 'font-size:14.5px;margin:2px 2px 10px;overflow-wrap:anywhere';
  let touched = false;
  const go = btn('Review', 'go', () => prepare({ kind: 'new_project', host: sel ? sel.value : localHost() || (hostsOk[0] && hostsOk[0].id), agent, name: name.value.trim(), dir: dir.value.trim(), message: first.value.trim() || undefined }));
  const upd = () => {
    where.textContent = dir.value ? '~/Projects/' + dir.value : '';
    go.disabled = !(name.value.trim() && DIR_OK.test(dir.value.trim()) && !dir.value.trim().endsWith('.'));
    dir.style.borderColor = dir.value && go.disabled ? 'var(--hot)' : '';
  };
  name.addEventListener('input', () => { if (!touched) dir.value = slug(name.value); upd(); });
  dir.addEventListener('input', () => { touched = true; upd(); });
  const fields = el('div'); fields.style.cssText = 'flex:1 1 auto;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch';
  fields.append(field('Project name', name), field('Folder in ~/Projects', dir), field('Agent', aseg), field('First message (optional)', first), ...(sel ? [field('Host', sel)] : []), where);
  const row = el('div', 'btns'); row.style.flex = 'none';
  row.append(btn('Cancel', '', closeSheet), go);
  box.append(fields, row);
  syncAgent();
  upd();
  if (focusIt) setTimeout(() => name.focus(), 50);
}

// ---- Existing folder: a folder you already have, opened as a herdr project. The host lists the folders in ~/Projects that herdr has no
// terminal in (newest conversation first); you pick Claude, Codex or Antigravity, resume or fresh, and see the exact command. Nothing is created.
function existingFolderPicker(box) {
  const local = localHost;
  let mode = store.get('shepr.openmode', 'continue') === 'fresh' ? 'fresh' : 'continue';
  const seg = el('div', 'seg');
  const bR = btn('Resume last', 'mini-btn', () => setMode('continue')), bN = btn('Fresh session', 'mini-btn', () => setMode('fresh'));
  seg.append(bR, bN);
  const inp = el('input', 'search'); inp.id = 'ex-search'; inp.type = 'search'; inp.placeholder = 'Search folders'; inp.autocomplete = 'off'; inp.autocapitalize = 'off'; inp.spellcheck = false;
  const count = el('div', 'dim'); count.id = 'ex-count'; count.style.cssText = 'font-size:13.5px;margin:0 2px 6px';
  const list = el('div', 'golist'); list.id = 'ex-list';
  list.append(el('div', 'empty', 'Looking…'));
  box.append(seg, inp, count, list);
  const row = el('div', 'btns'); row.style.marginTop = '8px'; row.append(btn('Close', '', closeSheet)); box.append(row);
  let all = [], info = null;
  const setMode = (m) => { mode = m; store.set('shepr.openmode', m); draw(); };
  const draw = () => {
    bR.classList.toggle('on', mode === 'continue'); bN.classList.toggle('on', mode === 'fresh');
    list.textContent = '';
    if (!info) return;
    const toks = inp.value.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = all.filter((i) => toks.every((t) => i.dir.toLowerCase().indexOf(t) >= 0));
    count.textContent = all.length + (all.length === 1 ? ' folder' : ' folders') + ' without a herdr project' + (info.open ? ', ' + info.open + ' already open' : '');
    if (!hits.length) list.append(el('div', 'empty', all.length ? 'Nothing matches.' : 'Every folder in ' + info.base + ' is already a herdr project.'));
    hits.slice(0, 80).forEach((it) => {
      const r = el('div', 'hrow wake'); r.dataset.dir = it.dir;
      const meta = el('div', 'meta'), tt = el('div', 'ttl');
      tt.append(it.dir); if (it.git) tt.append(el('span', 'exgit', 'git'));
      const seen = START_AGENTS.filter(([ag]) => it[ag]).map(([ag, name]) => name + ' ' + agoText(it[ag])).join(' · ');
      meta.append(tt, el('div', 'sub', seen || 'No conversations yet'));
      r.append(meta);
      START_AGENTS.forEach(([agent, name]) => {
        const b = btn(name, 'mini-btn', () => prepare({ kind: 'open_folder', host: local(), dir: it.dir, mode, agent }));
        if (mode === 'continue' && !it[agent]) { b.disabled = true; b.title = 'no ' + name + ' conversation here to resume'; }   // resuming needs something to resume
        r.append(b);
      });
      list.append(r);
    });
    if (hits.length > 80) { const more = el('div', 'dim', 'Showing 80 of ' + hits.length + '. Search to narrow the list.'); more.style.cssText = 'font-size:13.5px;padding:6px 2px'; list.append(more); }
  };
  inp.addEventListener('input', draw);
  draw();
  api('api/folders?host=' + encodeURIComponent(local())).then((r) => { all = r.items || []; info = r; draw(); })
    .catch((e) => { list.textContent = ''; list.append(el('div', 'empty', 'Could not list folders: ' + e.message)); });
}

// The agents Shepr can start, as herdr names them, with the name shown on their button. herdr calls Antigravity "agy".
const START_AGENTS = [['claude', 'Claude'], ['codex', 'Codex'], ['agy', 'Antigravity']];
const agentName = (a) => (START_AGENTS.find(([k]) => k === a) || [a, a])[1];
// ---- wake a PROJECT: start Claude in a terminal that has no agent in it. Pick, then confirm the exact command.
const agoText = (ts) => {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  for (const [n, u] of [[2592000, 'month'], [604800, 'week'], [86400, 'day'], [3600, 'hour'], [60, 'minute']]) if (s >= n) { const k = Math.floor(s / n); return k + ' ' + u + (k === 1 ? '' : 's') + ' ago'; }
  return 'just now';
};
function openAsleep(target = null) {
  const box = el('div');
  box.style.cssText = 'display:flex;flex-direction:column;min-height:0';
  box.append(el('h3', null, 'Wake a project'),
             el('div', 'sub', 'Starts Claude, Codex or Antigravity in that project’s terminal. You see the exact command before anything runs.'));
  let mode = store.get('shepr.wakemode', 'continue') === 'fresh' ? 'fresh' : 'continue';
  const seg = el('div', 'seg');
  const bR = btn('Resume last', 'mini-btn', () => setMode('continue')), bN = btn('Fresh session', 'mini-btn', () => setMode('fresh'));
  seg.append(bR, bN);
  const inp = el('input', 'search'); inp.type = 'search'; inp.placeholder = 'Search projects'; inp.autocomplete = 'off'; inp.autocapitalize = 'off'; inp.spellcheck = false;
  const list = el('div', 'golist');
  list.append(el('div', 'empty', 'Looking…'));
  inp.hidden = !!target;
  box.append(seg, inp, list);
  const row = el('div', 'btns'); row.style.marginTop = '8px';
  row.append(btn('Close', '', closeSheet));
  box.append(row);
  let all = [];
  const multiHost = () => new Set(all.map((i) => i.host)).size > 1;
  const local = localHost;
  const setMode = (m) => { mode = m; store.set('shepr.wakemode', m); draw(); };
  const draw = () => {
    bR.classList.toggle('on', mode === 'continue'); bN.classList.toggle('on', mode === 'fresh');
    list.textContent = '';
    const toks = inp.value.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = all.filter((i) => { const hay = (i.label + ' ' + i.cwd + ' ' + i.host).toLowerCase(); return toks.every((t) => hay.indexOf(t) >= 0); });
    if (!hits.length) list.append(el('div', 'empty', target ? 'Project unavailable or already awake. Refresh the Queue.' :
      all.length ? 'Nothing matches.' : 'Nothing is asleep.'));
    hits.slice(0, 80).forEach((it) => {
      const r = el('div', 'hrow wake');
      const meta = el('div', 'meta');
      const seen = START_AGENTS.filter(([ag]) => it[ag]).map(([ag, name]) => name + ' ' + agoText(it[ag])).join(' · ');
      const tt = el('div', 'ttl'); if (target || multiHost()) tt.append(hostPill(it.host)); tt.append(it.label);
      if (it.command) tt.append(el('span', 'atag cmd-tag', 'COMMAND'));
      else if (it.boss_active) tt.append(el('span', 'atag boss-tag', 'BOSS'));
      meta.append(tt,
                  el('div', 'sub', (seen ? seen + ' · ' : '') + it.cwd.replace(/^\/home\/[^/]+/, '~')));
      r.append(meta);
      START_AGENTS.forEach(([agent, name]) => {
        const b = btn(name, 'mini-btn', () => prepare({ kind: 'start', host: it.host, pane: it.pane, mode, agent }));
        // Resuming needs something to resume. That is known for this host; for another host it is unknown, so offered.
        if (mode === 'continue' && it.host === local() && !it[agent]) { b.disabled = true; b.title = 'no ' + name + ' conversation here to resume'; }
        // Antigravity is resumed by the id of its conversation, which Shepr reads from its own host's files only
        else if (mode === 'continue' && agent === 'agy' && it.host !== local()) { b.disabled = true; b.title = 'resume Antigravity on ' + it.host + ' from its own terminal (/resume)'; }
        r.append(b);
      });
      list.append(r);
    });
  };
  inp.addEventListener('input', draw);
  openSheet(box);
  api('api/asleep').then((r) => {
    all = (r.items || []).filter(i => target ? i.host === target.host && i.workspace_id === target.workspace_id : inHost(i))
      .sort((a, b) => Number(!!b.command) - Number(!!a.command) || Number(!!b.boss_active) - Number(!!a.boss_active) ||
        (Number(b.worked_at) || 0) - (Number(a.worked_at) || 0) || names.compare(a.label, b.label) ||
        a.host.localeCompare(b.host) || projectID(a).localeCompare(projectID(b)));
    draw();
  })
    .catch((e) => { list.textContent = ''; list.append(el('div', 'empty', 'Could not list projects: ' + e.message)); });
}

// ---- wake: one message to each sleeping session you pick, confirm first
function openWake() {
  const list = sleeping();
  if (!list.length) { notify('Nothing is sleeping.', false); return; }
  const box = el('div');
  box.append(el('h3', null, 'Wake sleeping sessions'),
             el('div', 'sub', 'Each picked session gets this one message. You see exactly what goes where before anything is sent.'));
  const rows = el('div', 'golist');
  const boxes = [];
  list.forEach((a) => {
    const r = el('label', 'chk');
    const cb = el('input'); cb.type = 'checkbox'; cb.checked = true; boxes.push([cb, a]);
    const tt = el('div', 'ttl'); if (S.q && S.q.hosts.length > 1) tt.append(hostPill(a.host)); tt.append(label(a));
    const m = el('div', 'meta'); m.append(tt, el('div', 'sub', a.title));
    r.append(cb, m);
    rows.append(r);
  });
  const msg = el('input', 'wakemsg'); msg.type = 'text'; msg.maxLength = 1000; msg.autocomplete = 'off';
  msg.value = store.get('shepr.wake', 'Continue where you left off.');
  const row = el('div', 'btns');
  const go = btn('Review', 'go', () => {
    const targets = boxes.filter((x) => x[0].checked).map((x) => ({ host: x[1].host, pane: x[1].pane }));
    if (!targets.length) { notify('Pick at least one.', true); return; }
    if (!msg.value.trim()) { notify('Write the message first.', true); return; }
    store.set('shepr.wake', msg.value.trim());
    prepare({ kind: 'wake', targets, text: msg.value.trim() });
  });
  row.append(btn('Cancel', '', closeSheet), go);
  box.append(rows, msg, row);
  openSheet(box);
}

// ---- confirm a send (or a host change)
const HOST_KINDS = ['host_enable', 'host_disable', 'host_add', 'device_revoke'];
function showPlan(plan) {
  const t = plan.target;
  const opening = plan.openQuestion;
  const isHost = HOST_KINDS.indexOf(plan.kind) >= 0;
  const isWake = plan.kind === 'wake', isStart = plan.kind === 'start', isNew = plan.kind === 'new_project', isOpen = plan.kind === 'open_folder';
  const box = el('div');
  box.append(el('h3', null, opening ? 'Open this question?' : plan.approves ? 'This approves it. Send?' : isWake ? 'Wake these sessions?' : isStart ? 'Wake this project?' : isNew ? 'Start this new project?' : isOpen ? 'Open this project?' : isHost ? 'Make this change?' : 'Send this?'),
             el('div', 'sub', [t.host, t.title, t.pane].filter(Boolean).join(' · ') + (t.status ? ' · ' + (STATE_LABEL[t.status] || t.status) : '')));
  if (plan.approves) box.append(el('div', 'warnbox', 'The option you picked reads like an approval. Check it is what you mean.'));
  if (plan.risk) { const rb = el('div', 'warnbox risk', 'What it allows looks like: ' + shortWhat(plan.risk.what).toUpperCase() + '. Read the command before you send.'); rb.id = 'planrisk'; box.append(rb); }
  const kv = el('div', 'kv selectable');
  plan.lines.forEach((l) => { kv.append(el('div', 'k', l.k), el('div', 'v', l.v)); });
  const review = el('div', 'plan-review');
  while (box.children.length > 1) review.append(box.children[1]);
  review.append(kv); box.append(review);
  const go = btn(opening ? 'Open' : isWake ? 'Wake them' : isStart ? 'Start it' : isNew ? 'Create it' : isOpen ? 'Open it' : isHost ? 'Do it' : 'Send', 'go' + (plan.approves ? ' appr' : ''), () => commit(plan, go));
  // WHY: the sheet appears under the thumb that just tapped Send in the dock. A short dead time
  // stops a double-tap or a late touch from confirming something nobody has read yet.
  go.disabled = true;
  const row = el('div', 'btns');
  row.append(btn('Cancel', '', closeSheet), go);
  box.append(row);
  openSheet(box);
  sheetTimer = setTimeout(() => { go.disabled = false; }, plan.risk ? 2500 : 700);   // a risky approval gets time to be read (armed AFTER openSheet clears prior timer)
}

function commit(plan, goBtn) {
  goBtn.disabled = true; goBtn.textContent = 'Working…';
  // The plan's target, not the session you stand in now: a push tapped while this sheet is open can have moved you.
  const sentTo = plan.target && plan.target.host ? plan.target.host + '|' + plan.target.pane : (S.cur ? S.cur.host + '|' + S.cur.pane : null);
  const beforeSend = sentTo && drafts.get(sentTo);
  post('api/send/commit', { nonce: plan.nonce }).then((r) => {
    closeSheet();
    if (plan.kind === 'new_project' || plan.kind === 'open_folder') {
      notify(plan.kind === 'open_folder' ? 'Opened ' + plan.target.title + '. It is starting there.' : 'Created ' + plan.target.title + '. Claude is starting there.', false);
      fetchQueue(true); setTimeout(() => fetchQueue(true), 3000); setTimeout(() => fetchQueue(true), 8000);
      return;
    }
    if (plan.kind === 'start') {
      notify('Starting ' + plan.target.title + '. It appears in the queue in a few seconds.', false);
      fetchQueue(true); setTimeout(() => fetchQueue(true), 3000); setTimeout(() => fetchQueue(true), 8000);
      return;
    }
    if (plan.kind === 'wake') {
      const bits = ['Woke ' + r.woke.length];
      if (r.skipped.length) bits.push(r.skipped.length + ' skipped (they had moved on)');
      if (r.failed.length) bits.push(r.failed.length + ' failed: ' + r.failed[0]);
      notify(bits.join(', ') + '.', r.failed.length > 0);
      fetchQueue(true);
      return;
    }
    if (HOST_KINDS.indexOf(plan.kind) >= 0) {
      notify('Done.', false); loadHosts(); fetchQueue(true);
      return;
    }
    if (S.cur && S.cur.host + '|' + S.cur.pane === sentTo && ['choose','multi'].includes(plan.kind)) {
      S.selSig = null; S.freeText = ''; askRender = '';
    }
    // The answer can arrive after you moved to another session: only clear the draft of the one it was for.
    const fromBox = (plan.kind === 'text' && !plan.from_talk) || plan.from_box === true;   // words typed in the box that went in as an answer are used up too (never wipe detail draft on Talk sends)
    const clearDraft = fromBox && sentTo && drafts.get(sentTo) === beforeSend;
    if (clearDraft) drafts.put(sentTo, '');
    if (S.cur && S.cur.host + '|' + S.cur.pane === sentTo) {
      S.keybuf = []; paintStage();
      if (clearDraft && $('msg').value === beforeSend) { $('msg').value = ''; autosize(); paintSlash(); }
    }
    if (plan.from_talk && plan.kind === 'text') finishTalkDraft(plan.talkDraft, plan.talk_label || plan.target.pane);
    if (plan.kind === 'text') noteSlashUse(plan.target.host, S.lastText);
    notify(plan.openQuestion ? 'Opening question…' : 'Sent to ' + (plan.target.title || plan.target.pane), false);
    setTimeout(() => loadTail(true), 450);
    setTimeout(loadTail, 1400);
    fetchQueue(true);
  }).catch((e) => {
    closeSheet();
    const rawMsg = (e && e.message) || 'Send failed.';
    const msg = (!e || !e.status) && !/may still have landed/i.test(rawMsg)
      ? rawMsg + ' A failed write may still have landed: read the pane before trying again.'
      : rawMsg;
    notify(msg, true);
    if (S.cur) loadTail();
  });
}

function prepare(body) {
  if (body.kind === 'text') S.lastText = body.text;
  const isHost = HOST_KINDS.indexOf(body.kind) >= 0 || body.kind === 'wake' || body.kind === 'start' || body.kind === 'new_project' || body.kind === 'open_folder';
  if (!isHost && !(body.host && body.pane) && !S.cur) return;
  const b = isHost ? body : Object.assign(S.cur ? { host: S.cur.host, pane: S.cur.pane } : {}, body);
  const target = isHost ? null : { host: b.host, pane: b.pane };
  const pendingDraft = b.talkDraft;
  if (pendingDraft) delete b.talkDraft;
  post('api/send/prepare', b).then((p) => {
    p.kind = p.kind || body.kind;
    p.openQuestion = body.kind === 'keys' && body.keys?.[0] === 'shift+left';
    if (body.from_talk) { p.from_talk = true; p.talkDraft = pendingDraft; }
    if (body.talk_label) p.talk_label = body.talk_label;
    showPlan(p);
  })
    .catch((e) => {
      // Words a numbered question would read as keystrokes can never be typed into it. Do not just refuse: keep them, and offer the way forward.
      if (body.kind === 'text' && !body.skip && SKIPPABLE.indexOf(e.code) >= 0) {
        if (!target || (S.cur && S.cur.host === target.host && S.cur.pane === target.pane)) { openSkipSheet(body.text, target); return; }
      }
      notify(e.message, true);
    });
}
const SKIPPABLE = ['menu_text', 'blocked_text'];
function openSkipSheet(text, target, opts) {
  const box = el('div', 'skipsheet'), mid = el('div', 'skipmid');   // the words scroll on a short screen; the buttons stay on screen
  mid.append(el('h3', null, 'A question is waiting'),
             el('div', 'sub', 'Your words cannot be typed into it: a numbered question reads typed characters as keystrokes. Your message stays in the box either way.'));
  const quote = el('div', 'skipmsg selectable'); quote.textContent = text;   // your own words, as text
  mid.append(quote, el('div', 'sub', 'Or skip the question. Shepr presses Esc, which closes the whole question without answering anything. If it is one of several questions in a form, every answer you already gave to it is thrown away. Then it sends your message as a normal prompt. You review it first.'));
  const row = el('div', 'btns');
  row.append(btn('Answer it first', '', closeSheet), btn('Skip and send\u2026', 'go appr', () => { closeSheet(); prepare(Object.assign({ kind: 'text', text, skip: true }, target || {}, opts || {})); }));
  box.append(mid, row);
  openSheet(box);
}

// ---------------------------------------------------------------------------
// 10. Session view
// ---------------------------------------------------------------------------
function navList() {
  const allHosts = S.ctx === 'go' || (S.cur && S.host && S.cur.host !== S.host);
  return projectList(allHosts, S.navSeen || seenStore.all()).filter(a => !!a.pane);
}
function projectFor(host, pane) {
  return S.q?.agents.find(a => a.host === host && (a.pane === pane || a.tabs?.some(t => t.pane === pane)));
}

function paintProjectTabs(row, tabs, selected, choose, busy = false) {
  if (!row) return;
  row.hidden = !tabs || tabs.length < 2;
  const sig = JSON.stringify([tabs, selected]);
  if (row.dataset.sig !== sig) {
    row.dataset.sig = sig;
    row.replaceChildren();
    if (!row.hidden) {
      for (const t of tabs) {
        const b = btn(t.label, 'project-tab', () => choose(t.pane));
        b.dataset.pane = t.pane;
        b.dataset.status = t.status;
        b.setAttribute('aria-pressed', String(t.pane === selected));
        b.setAttribute('aria-label', [t.label, t.status, t.pane].join(', '));
        row.append(b);
      }
      const active = row.querySelector('[aria-pressed=true]');
      if (active) row.scrollLeft = active.offsetLeft - (row.clientWidth - active.offsetWidth) / 2;
    }
  }
  for (const b of row.children) b.disabled = busy || b.dataset.pane === selected;
}

function position() {
  const l = navList(), i = l.findIndex(a => S.cur && a.host === S.cur.host &&
    (a.pane === S.cur.pane || a.tabs?.some(t => t.pane === S.cur.pane)));
  if (i >= 0) S.idx = i;
  return { l, i };
}

function openDetail(host, pane, ctx) {
  const k = host + '|' + pane;
  if (S.cur) drafts.put(S.cur.host + '|' + S.cur.pane, $('msg').value);   // what you typed here and did not send waits for you
  if (S.cur && (S.cur.host + '|' + S.cur.pane) !== k) S.prevKey = S.cur.host + '|' + S.cur.pane;
  if (tailCtl) { tailCtl.abort(); tailCtl = null; }
  clearTimeout(syncTimer);
  if (!S.cur) S.navSeen = seenStore.all();
  S.cur = { host, pane }; S.ctx = ctx || S.ctx;
  const openedProj = projectFor(host, pane);
  workedStore.touch(projectKey(openedProj || { host, pane }));
  S.tailText = null; S.menu = null; S.agent = null; S.keybuf = []; S.selSig = null; S.hist = null;
  try { history.replaceState(null, '', '#' + encodeURIComponent(host) + '/' + encodeURIComponent(pane)); } catch (e) { /* ignore */ }
  const d = $('detail');
  if (d.hidden) { d.hidden = false; } else { d.style.animation = 'none'; void d.offsetWidth; d.style.animation = S.slideFrom === 'left' ? 'slideinl .28s cubic-bezier(.2,.9,.3,1)' : ''; }
  S.slideFrom = null;
  $('tail').textContent = 'reading…'; S.tailAt = 0; S.stick = true; paintTailAge();
  $('toast').hidden = true;
  const g = $('gtoast'); if (g) g.hidden = true;   // a toast left over from the list must not cover this session's buttons
  S.slashOpen = false; S.keysOpen = false; $('msg').value = drafts.get(k); autosize(); paintStage(); paintDock(); paintDetailChrome();
  loadCmds(host);
  tailSeq += 1; tailBusy = false; tailWanted = false;
  loadTail(true);
}

function closeDetail() {
  if (S.cur) drafts.put(S.cur.host + '|' + S.cur.pane, $('msg').value);
  if (tailCtl) { tailCtl.abort(); tailCtl = null; }
  clearTimeout(syncTimer);
  tailSeq += 1; tailBusy = false; tailWanted = false;
  S.hist = null; S.keybuf = []; S.keysOpen = false; $('msg').value = ''; paintStage();
  $('detail').hidden = true; S.cur = null; S.navSeen = null;
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
  fetchQueue(true);
}


// ---- model and effort. Claude Code takes "/model opus" and "/effort high" as plain arguments, so this only sends those two lines
// (after the usual confirm sheet), and only to a Claude session that is waiting for its next prompt. Claude Code also saves the
// choice as the default for new sessions on that host, and the confirm sheet says so.
const MODELS = [['fable', 'Fable'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']];
const EFFORTS = [['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max']];
// What the session says it is running, read off the screen: the status line ("Opus 5.5·high") or the banner ("Opus 5.5 with high effort").
function currentModel() {
  const find = (t) => {
    const all = (re) => { let m, last = null; const g = new RegExp(re.source, 'gi'); while ((m = g.exec(t))) last = m; return last; };
    return all(/\b(Fable|Opus|Sonnet|Haiku)\b[^\n·]{0,8}·\s*(low|medium|high|xhigh|max)\b/) || all(/\b(Fable|Opus|Sonnet|Haiku)\b [\d.]+ with (low|medium|high|xhigh|max) effort/);
  };
  // Raw tail text first (statusZone splits status fields into chips without the middle dot), then the DOM as fallback.
  const live = $('live'), m = find(S.tailText || '') || (live && find(live.textContent || '')) || find($('tail').textContent || '');
  return m ? { model: m[1].toLowerCase(), effort: m[2].toLowerCase() } : null;
}
function paintChangesBtn(a) {
  const b = $('dchanges'); if (!b) return;
  const h = a && S.q && S.q.hosts.find((x) => x.id === a.host);
  b.hidden = !(h && h.kind === 'local');   // the files are on the machine Shepr runs on: that is the only place git can be asked
}
function paintModelChip(a) {
  const b = $('dmodel'); if (!b) return;
  const ok = !!(a && a.agent === 'claude' && (a.status === 'idle' || a.status === 'done') && S.q && S.q.writes);
  b.hidden = !ok; if (!ok) return;
  const cur = currentModel();
  b.textContent = cur ? cur.model.charAt(0).toUpperCase() + cur.model.slice(1) + '·' + cur.effort : 'Model';
}
function openModelSheet() {
  if (!S.cur) return;
  const target = { host: S.cur.host, pane: S.cur.pane };
  const cur = currentModel(), box = el('div');
  box.append(el('h3', null, 'Model and effort'), el('div', 'sub', (cur ? 'Running ' + cur.model + ' at ' + cur.effort + ' effort. ' : '') + 'You see the exact line before it is sent. Claude Code also makes it the default for new sessions.'));
  const grp = (title, list, kind, now) => {
    box.append(el('div', 'mdl-t', title));
    const r = el('div', 'mdl-row'); r.style.gridTemplateColumns = 'repeat(' + list.length + ', 1fr)';
    list.forEach(([v, t]) => { const b = btn(t, 'mdl-b' + (now === v ? ' on' : ''), () => { closeSheet(); prepare({ kind, value: v, host: target.host, pane: target.pane }); }); b.dataset.value = v; r.append(b); });
    box.append(r);
  };
  grp('Model', MODELS, 'model', cur && cur.model); grp('Effort', EFFORTS, 'effort', cur && cur.effort);
  const row = el('div', 'btns'); row.append(btn('Cancel', '', closeSheet)); box.append(row);
  openSheet(box);
}
$('dmodel').addEventListener('click', openModelSheet);
$('dchanges').addEventListener('click', openChanges);
if ($('dkeys')) $('dkeys').addEventListener('click', () => {
  S.keysOpen = !S.keysOpen;
  if (!S.keysOpen) { S.keybuf = []; paintStage(); }
  paintDock();
});

// Full-screen agents can draw several status rows without a prompt divider.
// Only recognize a footer near the bottom. Never carry fields between panes.
function sessionStatus(a, text) {
  const lines = (text || '').split('\n');
  let start = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 10); i--) {
    const line = lines[i];
    if (/^\s*Status line timed out\b/i.test(line) ||
        (/\s│\s/.test(line) && /\bctx\b|\bcontext\b/i.test(line) &&
         /\b(?:gpt|gemini|opus|sonnet|haiku|fable|codex|grok|kimi)\b/i.test(line))) {
      start = i;
      break;
    }
  }
  const fields = (start < 0 ? [] : lines.slice(start)).flatMap(line => line.trim().split(/\s+[│|]\s+/))
    .filter(v => v && !/shortcuts$/.test(v));
  const model = fields.find(v => /^(?:gpt[- ]|gemini |opus\b|sonnet\b|haiku\b|fable\b|grok\b|kimi\b)/i.test(v));
  const ctx = fields.find(v => /^(?:ctx|context)\b/i.test(v))?.match(/\b\d{1,3}%/);
  const agent = agentName(a.agent) || 'Session';
  const summary = [ctx && 'Ctx ' + ctx[0], model || agent, a.title || a.host].filter(Boolean).join(' · ');
  return {summary, fields, body:start < 0 ? text : lines.slice(0,start).join('\n').trimEnd()};
}
$('dstate').addEventListener('click', () => {
  const a = S.agent;
  if (!a || !S.cur) return;
  const {fields} = sessionStatus(a, S.tailText);
  const box = el('div'), list = el('div','session-fields selectable');
  box.append(el('h3',null,'Session status'), list);
  const items = [[agentName(a.agent), a.host, a.pane, STATE_LABEL[a.status] || a.status].filter(Boolean).join(' · '),
    a.title, a.cwd, ...fields];
  for (const value of new Set(items.filter(Boolean))) list.append(el('div',null,value));
  const row = el('div','btns');
  row.append(btn('Close','go',closeSheet)); box.append(row); openSheet(box);
});

function paintDetailChrome() {
  if (!S.cur) return;
  const project = projectFor(S.cur.host, S.cur.pane);
  const selected = project?.tabs?.find(t => t.pane === S.cur.pane);
  const qA = selected ? tabRow(project, selected) : project;
  paintProjectTabs($('detailtabs'), project?.tabs, S.cur.pane, (pane) => {
    if (!S.sheetOpen && S.cur && projectFor(S.cur.host, pane) === projectFor(S.cur.host, S.cur.pane)) openDetail(S.cur.host, pane);
  });
  const a = qA && S.agent ? Object.assign({}, qA, S.agent, { wlabel: S.agent.wlabel || qA.wlabel, for_s: S.agent.status === qA.status ? qA.for_s : null, exact: S.agent.status === qA.status ? qA.exact : null }) : (S.agent || qA);
  const { l, i } = position();
  $('dstate').disabled = !S.agent;
  if (a) {
    $('dtitle').textContent = '';
    if (S.q && S.q.hosts.length > 1) $('dtitle').append(hostPill(a.host));
    $('dtitle').append(label(a));
    $('dsub').textContent = sessionStatus(a, S.tailText).summary;
    const st = $('dstate');
    let txt = STATE_LABEL[a.status] || a.status;
    if (a.for_s != null) txt += ' ' + fmtAge(a.for_s, a.exact).main + (fmtAge(a.for_s, a.exact).sub || '');
    st.textContent = txt; st.className = 'state ' + a.status;
    st.setAttribute('aria-label', txt + ', show session status');
  } else {
    $('dtitle').textContent = '';
    if (S.q && S.q.hosts.length > 1) $('dtitle').append(hostPill(S.cur.host));
    $('dtitle').append(S.cur.pane);
    $('dsub').textContent = '';
    $('dstate').removeAttribute('aria-label');
    $('dstate').textContent = (tailBusy && S.tailText === null) ? 'LOADING' : 'GONE'; $('dstate').className = 'state';
  }
  if (S.agent && a) {
    const seq = a.status === 'done' ? completion(a) : (isUnseenIdleFinish(a) ? a.seq : null);
    if (seq != null && seenStore.mark(keyOf(S.cur), seq)) {
      idleDoneStore.clear(keyOf(S.cur));
      workedStore.touch(projectKey(project || a));
    }
  }
  paintModelChip(a); paintChangesBtn(a);
  $('dpos').textContent = i >= 0 ? (i + 1) + '/' + l.length : '–/' + l.length;
  $('dprev').disabled = !(l.length && (i > 0 || (i < 0 && S.idx > 0)));
  $('dnext').disabled = !(l.length && (i >= 0 ? i < l.length - 1 : S.idx < l.length));
}

function stepTo(delta, edge) {
  if (!S.cur) return false;
  const { l, i } = position();
  if (!l.length) return false;
  let j;
  if (edge === 'first') j = 0;
  else if (edge === 'last') j = l.length - 1;
  else j = (i >= 0 ? i : (delta > 0 ? S.idx - 1 : S.idx)) + delta;
  j = Math.max(0, Math.min(l.length - 1, j));
  if (l[j] && keyOf(l[j]) !== S.cur.host + '|' + S.cur.pane) { openDetail(l[j].host, l[j].pane); return true; }
  return false;
}
// Swipe left or right anywhere in a session to step to the next or previous open project, in the same order as the
// arrow buttons. Navigation only: it never sends anything. Starts in the dock or a text box are ignored, as are
// slow drags, mostly-vertical drags and anything while text is selected.
(function swipeBetweenSessions() {
  const d = $('detail');
  let id = null, x0 = 0, y0 = 0, t0 = 0;
  d.addEventListener('pointerdown', (e) => {
    id = null;
    if (!e.isPrimary || e.pointerType === 'mouse' || S.sheetOpen || e.target.closest('.dock, .project-tabs, textarea, input')) return;
    id = e.pointerId; x0 = e.clientX; y0 = e.clientY; t0 = performance.now();
  });
  d.addEventListener('pointercancel', () => { id = null; });
  d.addEventListener('pointerup', (e) => {
    if (e.pointerId !== id) return;
    id = null;
    const dx = e.clientX - x0, dy = e.clientY - y0;
    if (performance.now() - t0 > 800 || Math.abs(dx) < 70 || Math.abs(dx) < 2 * Math.abs(dy)) return;
    if (window.getSelection && String(window.getSelection()).length) return;
    S.slideFrom = dx < 0 ? 'right' : 'left';   // a left swipe pulls the next one in from the right
    if (!stepTo(dx < 0 ? 1 : -1)) { S.slideFrom = null; notify(dx < 0 ? 'That is the last open project.' : 'That is the first open project.', false); }
  });
})();

function nextWaiting() {
  if (!S.cur) { const w = agents().filter((a) => a.status === 'blocked'); if (w[0]) openDetail(w[0].host, w[0].pane, 'waiting'); else notify('Nothing is waiting on you.', false); return; }
  const cur = S.cur.host + '|' + S.cur.pane;
  const w = agents().filter((a) => a.status === 'blocked' && keyOf(a) !== cur);
  if (!w.length) { notify('Nothing else is waiting on you.', false); return; }
  openDetail(w[0].host, w[0].pane, 'waiting');
}

function flipPrevious() {
  const [host, pane] = (S.prevKey || '').split('|');
  if (!pane || !projectFor(host, pane)) { notify('No previous session yet.', false); return; }
  openDetail(host, pane);
}

gesture($('dprev'), { tap: () => stepTo(-1), long: () => stepTo(0, 'first') });
gesture($('dnext'), { tap: () => stepTo(1), long: () => stepTo(0, 'last') });
gesture($('dhead'), { tap: () => openGoTo(''), dbl: nextWaiting, long: flipPrevious });
$('dback').addEventListener('click', closeDetail);
$('drefresh').addEventListener('click', () => { loadTail(true); if (S.hist) scheduleSync(); });

// Session text size: big by default (it is the thing you read), A- / A+ to taste, remembered.
// Top spacing: the phone's safe-area inset is the right number when iOS reports it, but a Home Screen app has
// been seen clipping the header anyway, so there is a floor (see app.css) plus this nudge, remembered.
let topx = Math.max(0, Math.min(80, store.get('shepr.topx2', 26)));   // saved only when you change it, so a better default can reach you
function applyTopx(save) { document.documentElement.style.setProperty('--topx', topx + 'px'); if (save) store.set('shepr.topx2', topx); }
applyTopx(false);
function reportedInset() {
  const p = document.createElement('div');
  p.style.cssText = 'position:fixed;left:0;top:0;width:0;height:env(safe-area-inset-top,0px);visibility:hidden';
  document.body.append(p); const h = Math.round(p.getBoundingClientRect().height); p.remove(); return h;
}
let tfs = Math.max(13, Math.min(28, store.get('shepr.tfs', 18)));
function applyTfs() { document.documentElement.style.setProperty('--tfs', tfs + 'px'); store.set('shepr.tfs', tfs); }
applyTfs();
$('fsm').addEventListener('click', () => { tfs = Math.max(13, tfs - 1); applyTfs(); });
$('fsp').addEventListener('click', () => { tfs = Math.min(28, tfs + 1); applyTfs(); });
function bumpTfs(d) { tfs = Math.max(13, Math.min(28, tfs + d)); applyTfs(); }   // Settings > Text size

// ---------------------------------------------------------------------------
// Terminal text, made readable on a phone. A terminal is 100+ columns of fixed-width cells, so at phone width the
// raw text wraps mid-line with no alignment. Instead each LINE becomes a block: prose reflows in the normal font
// with a hanging indent (bullets and numbered lines stay aligned), code / tables / box art stay fixed-width,
// rules become thin dividers, and the status-bar block under the prompt becomes chips. Text only ever goes
// through textContent: it is data, never markup.
// ---------------------------------------------------------------------------
const RULE = /^[\s─-╿\-_=|]{8,}$/;
const BOX = /[─-╿▀-▟]/;
const BULLET = /^(?:[•·▸▶►❯>*\-]\s+|\d{1,2}[.)]\s+|[☐☑✓✗✔✘⏺⎿]\s*)/;
const CODEISH = /[{}<>=`\\]|\w\/\w|^\$ |\.(?:js|ts|py|md|json|sh|css|html|toml|yaml|yml|lock)\b/;
function tidy(text) {
  return text.split('\n').map((l) => (RULE.test(l) ? '────────────' : l)).join('\n');
}
// The status bar under the prompt is a dozen segments; on a phone it should be a glance, not a page. These are the
// ones worth the room, in the order they appear: model, context, banked / weekly subscription, 5h window,
// branch, permission mode. Everything else is one tap away ("+N").
const STATUS_KEEP = [
  /\b(?:fable|opus|sonnet|haiku|gpt|gemini|kimi|grok|codex)\b|xhigh/i,
  /^ctx\b/i,
  /banked|\bweek\b/i,
  /^\d+h\s*\d+%/i,
  /⌥|\b(?:master|main)\b/,
  /bypass|permission|accept edits|plan mode/i,
];
function statusZone(segs) {
  const wrap = el('div', 'chips compact');
  const clean = (s) => s.replace(/\s*\((?:shift\+tab|esc)[^)]*\)/i, '').replace(/(?:\s*[·←])+\s*\d+ agents?$/i, '').replace(/\s*·$/, '').trim();
  const keep = segs.map((s) => STATUS_KEEP.some((re) => re.test(s)));
  if (!keep.some(Boolean)) segs.slice(0, 5).forEach((_, i) => { keep[i] = true; });
  let shown = 0;
  segs.forEach((s, i) => { if (keep[i] && ++shown > 6) keep[i] = false; });
  segs.forEach((s, i) => { const c = el('span', keep[i] ? null : 'x', clean(s)); wrap.append(c); });
  const extra = keep.filter((k) => !k).length;
  if (extra) {
    const more = el('span', 'more', '+' + extra);
    more.addEventListener('click', () => { const open = wrap.classList.toggle('compact'); more.textContent = open ? '+' + extra : 'less'; });
    wrap.append(more);
  }
  return wrap;
}

function renderBlocks(box, text) {
  box.textContent = '';
  const lines = text.replace(/\t/g, '    ').split('\n');
  // The status zone is whatever sits below the LAST rule near the bottom (Claude Code: prompt box, then status lines).
  let ruleAt = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 20); i--) { if (RULE.test(lines[i])) { ruleAt = i; break; } }
  const frag = document.createDocumentFragment();
  const segs = [];
  let blank = 0, prevRule = false, skipRule = false;
  lines.forEach((raw, i) => {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) { if (++blank === 1 && !prevRule) frag.append(el('div', 'tl gap')); return; }
    blank = 0;
    if (RULE.test(line)) {
      if (skipRule) { skipRule = false; return; }      // the closing rule of an empty prompt box: one divider is enough
      frag.append(el('div', 'tl rule')); prevRule = true; return;
    }
    // An empty prompt box (rule, bare ❯, rule) is three lines of nothing: keep one divider.
    if (prevRule && /^\s*[❯>]\s*$/.test(line)) { skipRule = true; prevRule = false; return; }
    prevRule = false;
    if (ruleAt >= 0 && i > ruleAt) {                                   // status zone: collect, render once
      const parts = line.trim().split(/\s+[│|]\s+/).filter(Boolean);
      parts.forEach((p) => segs.push(p));
      return;
    }
    const m = /^(\s*)(.*)$/.exec(line);
    const ind = m[1].length, body = m[2];
    const bm = BULLET.exec(body);
    const mono = BOX.test(line) || ind >= 4 || CODEISH.test(body) || /^⎿/.test(body);   // tool output stays fixed-width, all of it
    const d = el('div', 'tl' + (mono ? ' mono' : '') + (/^❯/.test(body) ? ' sel' : ''));
    d.style.setProperty('--ind', ind);
    if (bm) {
      // The marker gets a box exactly --hang cells wide, so the text after it starts where a wrapped line will.
      // A marker with no space after it (the record dot, a checkbox) is a wide glyph: give it one more cell.
      d.style.setProperty('--hang', bm[0].length + (/[^\x00-\x7f]/.test(bm[0]) ? 1 : 0) + (/\s$/.test(bm[0]) ? 0 : 1));
      d.append(el('span', 'bm', bm[0].trimEnd()), body.slice(bm[0].length));
    } else d.append(body);
    frag.append(d);
  });
  if (segs.length) frag.append(statusZone(segs));
  box.append(frag);
}

// Stay at the bottom while the content under you reflows (the status chips, fonts, history arriving above), unless you have scrolled up to read.
// Without this the tail was pinned only at the moment it rendered, and a later reflow left the last line hidden behind the message bar.
S.stick = true;
$('tail').addEventListener('scroll', () => { const t = $('tail'); S.stick = t.scrollHeight - t.scrollTop - t.clientHeight < 60; }, { passive: true });
const tailRO = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { const t = $('tail'); if (S.stick && S.cur) t.scrollTop = t.scrollHeight; }) : null;
function renderTail(text) {
  const t = $('tail');
  const near = t.scrollHeight - t.scrollTop - t.clientHeight < 60;
  renderBlocks(tailDom(), sessionStatus(S.agent, text).body);
  return near;
}

function sessionMissing(e) {
  return e && (e.code === 'agent_not_found' || e.code === 'pane_not_found' || e.code === 'no_pane' || e.code === 'not_found');
}
let tailBusy = false, tailSeq = 0, tailWanted = false, tailCtl = null;
// How old what you are reading is: "live" while the refresh is keeping up, amber once it has stopped (a stale screen must not look current).
function paintTailAge() {
  const n = $('dtime'); if (!n || !S.cur) return;
  if (!S.tailAt) { n.textContent = ''; n.className = 'dim grow'; return; }
  const s = Math.max(0, Math.round((Date.now() - S.tailAt) / 1000));
  n.textContent = s < 9 ? 'live' : s < 60 ? s + 's ago' : Math.floor(s / 60) + 'm ago';
  n.className = 'dim grow ' + (s < 9 ? 'live' : s >= 30 ? 'stale' : '');
}
setInterval(() => { if (S.cur && !document.hidden) paintTailAge(); }, 1000);
function loadTail(force) {
  if (!S.cur) return;
  if (tailBusy) {
    if (force && tailCtl) { tailCtl.abort(); tailCtl = null; tailBusy = false; }
    else { if (force) tailWanted = true; return; }
  }
  const at = S.cur, seq = ++tailSeq;
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  tailCtl = ctl;
  tailBusy = true;
  api('api/pane?host=' + encodeURIComponent(at.host) + '&pane=' + encodeURIComponent(at.pane) + '&lines=40', { signal: ctl ? ctl.signal : undefined })
    .then((r) => {
      if (seq !== tailSeq || !S.cur || S.cur.host !== at.host || S.cur.pane !== at.pane) return;
      S.agent = r.agent; S.menu = r.menu; S.queued = !!r.queued;
      const missingDom = !$('live') || $('live').parentNode !== $('tail');
      const changed = r.text !== S.tailText;
      if (changed || force || missingDom) {
        const first = S.tailText === null || missingDom;
        const stick = renderTail(r.text);
        S.tailText = r.text;
        if (first || force || stick) $('tail').scrollTop = $('tail').scrollHeight;
        if (!S.hist) startHistory(); else scheduleSync();
      }
      S.tailAt = Date.now(); paintTailAge();
      paintDock(); paintDetailChrome();
    })
    .catch((e) => {
      if (e && e.code === 'aborted') return;
      if (seq === tailSeq && S.cur && S.cur.pane === at.pane && S.cur.host === at.host) {
        if (sessionMissing(e)) { closeDetail(); notify('That session is gone.', false); return; }
        const hasLive = S.tailText !== null && $('live') && $('live').parentNode === $('tail');
        if (hasLive) {
          // Keep the last rendered screen intact on transient network/keep-alive drops so the next poll recovers cleanly.
          paintTailAge();
          if (force || e.code === 'bad_host') {
            notify(e.code === 'bad_host' ? 'That host is not reachable right now.' : 'Refresh failed: ' + e.message, true);
          }
          return;
        }
        clearTimeout(syncTimer);
        S.tailText = null; S.hist = null; S.agent = null;
        $('tail').textContent = e.code === 'bad_host' ? 'That host is not reachable.' : 'Could not read this session: ' + e.message;
        paintDock(); paintDetailChrome();
      }
    })
    .finally(() => {
      if (tailCtl === ctl) tailCtl = null;
      if (seq !== tailSeq) return;
      tailBusy = false;
      if (tailWanted && S.cur) { tailWanted = false; loadTail(true); }
    });
}
// (an open session's refresh is started together with the queue's: startPolls, at the end of the file)

// ---- the whole session, one scroll. The live text stays at the bottom exactly as before; ABOVE it sits the entire
// conversation. herdr keeps ~1,000 lines, the Claude transcript keeps everything, so the host serves it a page at a time
// (newest first) and each older page is added above what you are reading, without moving it.
const alnum = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const stamp = (ts) => { const d = new Date(ts); return isNaN(d) ? '' : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); };
const sigOf = (e) => e.r + '|' + (e.ts || '') + '|' + (e.x || '').slice(0, 60);
function histNode(e) {
  const n = el('div', 'hent h-' + e.r + (e.err ? ' err' : ''));
  if (e.r === 'user' || e.r === 'assistant') {
    const body = el('div', 'hbody'); body.textContent = e.x;   // DATA: text only
    n.append(el('div', 'hwho', (e.r === 'user' ? 'YOU' : 'CLAUDE') + (e.ts ? '   ' + stamp(e.ts) : '')), body);
  } else n.textContent = e.x;
  return n;
}
// The scroll box holds, top to bottom: a status line, the history, a "now" rule, and the live text.
function tailDom() {
  const t = $('tail');
  let live = $('live');
  if (!live || live.parentNode !== t) {
    t.textContent = '';
    S.hist = null;   // the box was (re)built empty, so whatever history state existed no longer matches the page
    const mark = el('div', 'hmark'); mark.id = 'hmark';
    const hist = el('div'); hist.id = 'hist';
    const now = el('div', 'hnow', 'now'); now.id = 'hnow'; now.hidden = true;
    live = el('div'); live.id = 'live';
    t.append(mark, hist, now, live);
    if (tailRO) { tailRO.disconnect(); tailRO.observe(t); tailRO.observe(hist); tailRO.observe(live); }
  }
  return live;
}
// The newest entries are what the live text below already shows. Find where they start so nothing appears twice.
function liveCut(entries) {
  const pane = alnum(S.tailText);
  let cut = entries.length, gap = 0, found = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const k = alnum(entries[i].x).slice(0, 40);
    if (k.length >= 20 && pane.includes(k)) { cut = i; found = true; gap = 0; } else if (++gap > (found ? 6 : 12)) break;
  }
  return cut;
}
// Add nodes above or below the history without moving what you are looking at.
function histInsert(nodes, atTop) {
  const t = $('tail'), hist = $('hist'), hnow = $('hnow');
  if (!t || !hist || !hnow) return;
  const prevH = t.scrollHeight, prevTop = t.scrollTop, histBottom = hist.offsetTop + hist.offsetHeight;
  const near = prevH - prevTop - t.clientHeight < 60;
  const frag = document.createDocumentFragment(); nodes.forEach((n) => frag.append(n));
  if (atTop) hist.prepend(frag); else hist.append(frag);
  hnow.hidden = !hist.firstChild;
  if (atTop || prevTop >= histBottom - 5) t.scrollTop = prevTop + (t.scrollHeight - prevH);   // you were below the change: stay put
  if (!atTop && near) t.scrollTop = t.scrollHeight;
}
function startHistory() {
  if (!S.cur || S.hist) return;
  S.hist = { before: null, done: false, loading: false, mode: null, lastSig: null, syncing: false, at: S.cur };
  loadOlder(true);
}
function loadOlder(first) {
  const h = S.hist;
  if (!h || h.loading || h.done || !S.cur || $('detail').hidden) return;
  h.loading = true;
  const at = h.at;
  api('api/history?host=' + encodeURIComponent(at.host) + '&pane=' + encodeURIComponent(at.pane) + (h.before != null ? '&before=' + h.before : ''))
    .then((r) => {
      if (S.hist !== h || !S.cur || $('detail').hidden) return;   // you moved to another session or closed detail
      h.loading = false;
      const mark = $('hmark');
      if (r.source === 'pane') {
        h.mode = 'pane'; h.done = true;
        paintPaneHistory(r.text);
        if (mark) mark.textContent = r.note || 'start of what herdr keeps';
      } else {
        h.mode = 'transcript';
        let es = r.entries;
        if (first) { es = es.slice(0, liveCut(es)); }
        if (first && es.length) h.lastSig = sigOf(es[es.length - 1]);
        histInsert(es.map(histNode), !first);
        h.before = r.before; h.done = r.before == null;
        if (mark) mark.textContent = h.done ? 'start of this session' + (r.note ? ' (' + r.note + ')' : '') : '';
        if (first && !es.length && !h.done) { h.mode = 'transcript'; }
      }
      const t = $('tail');
      if (!h.done && S.cur && !$('detail').hidden && t.clientHeight > 0 && t.scrollHeight <= t.clientHeight + 300) loadOlder(false);   // a short page: fetch the next straight away
    })
    .catch((e) => {
      if (S.hist !== h) return;
      h.loading = false;
      const mark = $('hmark');
      if (!mark) return;
      mark.textContent = 'Could not load older history: ' + e.message + '. Tap here to retry.';
      mark.onclick = () => { mark.onclick = null; mark.textContent = ''; loadOlder(first); };
    });
}
// No transcript (another host, or an agent that is not Claude): the ~1,000 lines herdr keeps, minus the last 40 the live text shows.
function paintPaneHistory(text) {
  const t = $('tail'), hist = $('hist'), hnow = $('hnow');
  if (!t || !hist || !hnow) return;
  const prevH = t.scrollHeight, prevTop = t.scrollTop, histBottom = hist.offsetTop + hist.offsetHeight;
  const lines = text.split('\n');
  const box = el('div', 'hpane');
  renderBlocks(box, lines.slice(0, Math.max(0, lines.length - 40)).join('\n'));
  hist.textContent = ''; hist.append(box);
  hnow.hidden = !box.firstChild;
  if (prevTop >= histBottom - 5 || prevH - prevTop - t.clientHeight < 60) t.scrollTop = prevTop + (t.scrollHeight - prevH);
}
// The session keeps growing while you read it: pull in what is new so there is never a gap above the live text.
let syncTimer = null;
function scheduleSync() { clearTimeout(syncTimer); syncTimer = setTimeout(syncHistory, 1500); }
function syncHistory() {
  const h = S.hist;
  if (!h || !h.mode || h.syncing || h.loading) return;
  h.syncing = true;
  const at = h.at;
  api('api/history?host=' + encodeURIComponent(at.host) + '&pane=' + encodeURIComponent(at.pane))
    .then((r) => {
      if (S.hist !== h) return;
      if (r.source === 'pane') { paintPaneHistory(r.text); return; }
      const es = r.entries;
      let idx = -1;
      if (h.lastSig) for (let i = es.length - 1; i >= 0; i--) { if (sigOf(es[i]) === h.lastSig) { idx = i; break; } }
      const fresh = es.slice(idx + 1);
      const add = fresh.slice(0, liveCut(fresh));
      if (!add.length) return;
      const nodes = add.map(histNode);
      if (h.lastSig && idx < 0) nodes.unshift(el('div', 'hent h-divider', 'earlier entries are not shown here'));
      histInsert(nodes, false);
      h.lastSig = sigOf(add[add.length - 1]);
    })
    .catch(() => { /* the next change tries again */ })
    .finally(() => { h.syncing = false; });
}
$('tail').addEventListener('scroll', () => {
  const h = S.hist;
  if (h && !h.done && !h.loading && h.mode && $('tail').scrollTop < 700) loadOlder(false);
}, { passive: true });

// ---- dock: options, keys, compose
const KEYS = [['↑', 'up'], ['↓', 'down'], ['⏎', 'enter'], ['Esc', 'esc'], ['Tab', 'tab'], ['␣', 'space']];
const KEYNAME = {}; KEYS.forEach((k) => { KEYNAME[k[1]] = k[0]; });

// The live terminal keeps updating underneath. Collapsing the card never sends Esc.
let askId = '', askCollapsed = false, askRender = '';
function questionMode() {
  const open = !$('askpanel').hidden && !askCollapsed;
  $('askbody').hidden = !open;
  $('asktoggle').textContent = open ? 'Terminal' : 'View question';
  $('asktoggle').setAttribute('aria-expanded', String(open));
  $('detail').classList.toggle('reading-ask', open);
  if (!open && S.stick) $('tail').scrollTop = $('tail').scrollHeight;
}
$('asktoggle').addEventListener('click', () => {
  askCollapsed = !askCollapsed;
  questionMode();
});
function choiceLabel(b, o, mark) {
  b.replaceChildren(el('span', 'choice-mark', mark));
  const copy = el('span', 'choice-copy');
  copy.append(el('span', 'choice-name', o.free ? 'Write an answer' : o.label));
  if (o.detail) copy.append(el('span', 'choice-detail', o.detail));
  b.append(copy);
}
function paintQuestion(m, target, ro, st) {
  const opt = $('optrow'), panel = $('askpanel'), foot = $('askfoot');
  const waiting = !ro && st === 'blocked';
  const id = waiting ? JSON.stringify([target, m?.question, m?.pending, m?.options.map(o => [o.n, o.label, o.detail])]) : '';
  const changed = id !== askId;
  if (changed) {
    askId = id;
    askCollapsed = !m || !!m.manual || document.activeElement === $('msg');
    S.selSig = null;
    S.freeText = '';
    S.keybuf = [];
    paintStage();
  }
  panel.hidden = !waiting;
  const sig = JSON.stringify([id, m, S.sel ? Array.from(S.sel) : [], S.freeText]);
  if (sig === askRender) return;
  const list = $('asklist'), offset = changed ? 0 : list.scrollTop;
  const focused = opt.contains(document.activeElement) ? Array.from(opt.children).indexOf(document.activeElement) : -1;
  opt.replaceChildren(); foot.replaceChildren(); foot.hidden = true;
  opt.hidden = !waiting || !m?.options.length;
  $('askkind').textContent = m?.pending ? 'Queued question' : m?.multi ? 'Select all that apply' :
    m?.form ? 'Question in a form' : m?.risk ? 'Approval required' : 'Question waiting';
  $('asktitle').textContent = m?.question || 'Check the terminal prompt';
  $('askhint').textContent = m?.pending ? 'Open the picker to see the current choices. This does not answer.' :
    !m || m.manual ? 'The full choices are not visible. Check the terminal or refresh before answering.' :
    m.risk ? 'Review the command in Terminal before approving.' :
    m.multi ? m.options.length + ' choices · Tap to select or clear.' : 'Tap an answer to review it.';
  if (waiting && m?.pending) {
    foot.hidden = false;
    foot.append(btn('Open question', 'askprimary', () => prepare({...target, revision:m.revision, kind:'keys', keys:['shift+left']})));
  } else if (waiting && (!m || m.manual)) {
    foot.hidden = false;
    foot.append(btn('Refresh question', 'askprimary', () => loadTail(true)));
  }
  if (!opt.hidden) {
    const curTarget = {...target, revision:m.revision};
    if (m.multi) paintMulti(opt, m, curTarget);
    else m.options.forEach((o) => {
      const b = btn('', (o.n === m.current ? 'cur ' : '') + (o.free ? 'free' : o.approves ? 'appr' : ''), () => {
        const pick = {...curTarget, kind:'choose', option:o.n};
        if (o.free) openTypeSheet({title:'Your answer', sub:m.question || o.label, cta:'Review',
          initial:S.freeText, onDone:text => {
            if (askId !== id) { notify('Question changed. Check the session.', true); return; }
            S.freeText = text;
            prepare({...pick, text});
          }});
        else prepare(pick);
      });
      choiceLabel(b, o, o.free ? '✎' : String(o.n));
      opt.append(b);
    });
  }
  askRender = JSON.stringify([id, m, S.sel ? Array.from(S.sel) : [], S.freeText]);
  questionMode();
  if (!changed && focused >= 0) opt.children[focused]?.focus({preventScroll:true});
  list.scrollTop = offset;
}

function paintDock() {
  const st = S.agent ? S.agent.status : null;
  const key = $('keyrow');
  key.textContent = '';
  const curRow = S.cur ? byKey(S.cur.host + '|' + S.cur.pane) : null;
  const ro = !!((S.agent && S.agent.readonly) || (curRow && curRow.readonly));   // a tmux pane: Shepr shows its text and sends nothing, so nothing that sends is drawn
  $('compose').hidden = ro;
  const m = S.menu;
  const curTarget = S.cur ? { host: S.cur.host, pane: S.cur.pane } : null;
  paintQuestion(m, curTarget, ro, st);
  const autoKeys = st === 'blocked' || st === 'working';
  const canManualKeys = !ro && !autoKeys && !!(S.agent && S.q && S.q.writes);
  const dk = $('dkeys');
  if (dk) {
    dk.hidden = !canManualKeys;
    dk.classList.toggle('on', canManualKeys && !!S.keysOpen);
    dk.setAttribute('aria-pressed', String(canManualKeys && !!S.keysOpen));
  }
  key.hidden = ro || !(autoKeys || (canManualKeys && S.keysOpen));
  if (!key.hidden) {
    (st === 'working' ? [KEYS[3]] : KEYS).forEach((k) => key.append(btn(k[0], '', () => stageKey(k[1]))));
  }
  // A message waiting behind running work: Claude Code's own "ctrl+enter to send now", as a button (the hint line itself is hidden).
  const q = $('qrow'); q.textContent = '';
  q.hidden = ro || !(S.queued && S.agent && S.agent.agent === 'claude' && S.q && S.q.writes);
  if (!q.hidden) q.append(el('span', 'qtxt', 'A message is queued behind the current work.'), btn('Send now', 'qgo', () => prepare(Object.assign({ kind: 'sendnow' }, curTarget || {}))));
  // Short on purpose: the box is narrow now (the / button), and a placeholder that wraps makes the box grow.
  $('msg').placeholder = m?.pending ? 'Open question first' : st === 'blocked' ?
    (m?.options.some(o => o.free) ? 'Your answer' : 'Message') :
    st === 'working' ? 'Queue a message' : 'Message ' + (S.agent ? agentName(S.agent.agent) : '');
  $('send').disabled = !S.agent || !!m?.pending;
  paintSlash();
}

// A "tick all that apply" question. Tapping a number only changes the buttons on your phone; nothing is sent until
// Submit / Next, which shows exactly what will be ticked and pressed and waits for you to confirm.
function paintMulti(opt, m, curTarget) {
  const id = askId;
  const tog = m.options.filter((o) => o.checked !== null && !o.free && o.n <= 9);
  // Key on the question + option labels/state rather than state_change_seq so a seq-only bump never wipes local ticks.
  const sig = JSON.stringify([m.question || '', m.options.map((o) => [o.n, o.label, o.checked])]);
  if (S.selSig !== sig) { S.selSig = sig; S.freeText = ''; S.sel = new Set(tog.filter((o) => o.checked).map((o) => o.n)); }
  tog.forEach((o) => {
    const on = S.sel.has(o.n);
    const b = btn('', 'tog' + (on ? ' on' : ''), () => {
      if (S.sel.has(o.n)) S.sel.delete(o.n); else S.sel.add(o.n);
      paintDock();
    });
    choiceLabel(b, o, on ? '✓ ' + o.n : String(o.n));
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.setAttribute('aria-label', (on ? 'Ticked' : 'Not ticked') + ', option ' + o.n + ': ' + o.label);
    opt.append(b);
  });
  const free = m.options.find((o) => o.free);
  if (free) {
    const fb = btn('', 'tog free' + (S.freeText ? ' on' : ''), () => openTypeSheet({ title: 'Type your own answer', sub: m.question || free.label, initial: S.freeText, cta: 'Done',
      onDone: (text) => {
        if (askId !== id) { notify('Question changed. Check the session.', true); return; }
        S.freeText = text; closeSheet(); paintDock();
      } }));
    fb.setAttribute('aria-label', 'Type your own answer' + (S.freeText ? ' (written)' : ''));
    choiceLabel(fb, {...free, detail:S.freeText}, S.freeText ? '✎ ✓' : '✎');
    opt.append(fb);
  }
  const go = btn('', 'tog-go', () => prepare(Object.assign({ kind: 'multi', picks: Array.from(S.sel).sort((a, b) => a - b), advance: true, text: S.freeText || undefined }, curTarget || {})));
  const count = S.sel.size + (S.freeText ? 1 : 0);
  go.textContent = 'Review answers (' + count + ')';
  $('askfoot').hidden = false;
  $('askfoot').append(go);
}

// ---- your own words for a "Type something" row: one line, written here, sent only after the confirm sheet
function openTypeSheet(o) {
  const box = el('div', 'answer-sheet');
  box.append(el('h3', null, o.title), el('div', 'sub', o.sub));
  const ta = el('textarea', 'typebox'); ta.id = 'typebox'; ta.rows = 4; ta.maxLength = 1000; ta.placeholder = 'Your own words'; ta.value = o.initial || '';
  ta.autocomplete = 'off'; ta.spellcheck = true;
  const one = () => ta.value.replace(/\s*[\r\n\t]+\s*/g, ' ').trim();   // a line break would send it early, a tab would move the cursor
  const go = btn(o.cta, 'go', () => { const t = one(); if (t) o.onDone(t); });
  const upd = () => { go.disabled = !one(); };
  ta.addEventListener('input', upd);
  const row = el('div', 'btns'); row.append(btn('Cancel', '', closeSheet), go);
  ta.setAttribute('aria-label', 'Your answer');
  box.append(ta, row);
  openSheet(box); upd();
  ta.focus();
}

// ---- photos and files: resize on the phone, upload to the host, and put the saved path in the message box.
// Uploading sends nothing to an agent: you add a note and Send, and the confirm sheet shows the exact text.
async function prepareUpload(file) {
  const isImg = /^image\//.test(file.type) || /\.(heic|heif|jpe?g|png|gif|webp)$/i.test(file.name);
  if (isImg) {
    if (file.type === 'image/png' && file.size > 0 && file.size <= 4 * 1024 * 1024) return { bytes: new Uint8Array(await file.arrayBuffer()), ext: 'png' };   // keep screenshots crisp
    const bmp = await createImageBitmap(file);   // Safari decodes HEIC here, so a camera photo becomes an ordinary JPEG
    const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(bmp.width * scale)); c.height = Math.max(1, Math.round(bmp.height * scale));
    try { c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); } finally { if (bmp.close) bmp.close(); }
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.85));
    if (!blob) throw new Error('Could not convert photo.');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (!bytes.length) throw new Error('That photo was empty.');
    return { bytes, ext: 'jpg' };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!bytes.length) throw new Error('That file is empty.');
  return { bytes, ext: (file.name.split('.').pop() || '').toLowerCase() };
}
// ---- attach: pick one or several photos or files, add a comment to each, and they go into the message box as paths. Nothing
// reaches the agent until you press Send and confirm. Claude Code turns a path on its own line into an image and keeps the
// lines after it, so each photo's comment stays next to it (checked on Claude Code 2.1.293).
const ATT_MAX = 10;
const ATT = { items: [], to: null, busy: false, urls: [], gen: 0 };
$('filepick').multiple = true;
// A tap on the camera button opens the picker. Touching and holding it (a little under half a second) opens "Paste a photo", for a picture
// you copied (in Photos, a screenshot, an image in Safari). An iPhone does not always offer Paste in a plain text box when only a picture
// is on the clipboard, so that sheet has a box iOS does let you paste a picture into, and a button that reads the clipboard directly.
let attHeld = false, attTimer = null;
$('attachbtn').addEventListener('pointerdown', () => { attHeld = false; clearTimeout(attTimer); attTimer = setTimeout(() => { attTimer = null; if (S.cur && !ATT.busy) { attHeld = true; openPasteSheet(); } }, 450); });
['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => $('attachbtn').addEventListener(ev, () => { clearTimeout(attTimer); attTimer = null; }));
$('attachbtn').addEventListener('click', () => { if (attHeld) { attHeld = false; return; } if (S.cur) { ATT.add = false; $('filepick').click(); } });
// One way in for every source of files (the picker, and a paste into the message box): they join the batch and the sheet opens.
function attAdd(files) {
  if (!files.length || !S.cur) return;
  if (!ATT.add || !ATT.to) { attDrop(); ATT.to = { host: S.cur.host, pane: S.cur.pane }; }
  const room = Math.max(0, ATT_MAX - ATT.items.length);
  files.slice(0, room).forEach((f) => ATT.items.push({ file: f, comment: '', path: null, url: null }));
  if (files.length > room) notify('Up to ' + ATT_MAX + ' at a time.', true);
  openAttachSheet();
}
$('filepick').addEventListener('change', () => { const files = Array.from($('filepick').files || []); $('filepick').value = ''; attAdd(files); });
// Paste a photo into the message box: copy it in Photos, take a screenshot, or copy an image in Safari, then long-press the box and
// tap Paste. It opens the same sheet as the camera button, so the comment, the upload and "nothing is sent until you press Send"
// are the same. A paste of text is left alone, and so is an image that arrives with real text (rich text from Notes or a web page).
const PASTE_OK = (f) => /^image\//.test(f.type) || f.type === 'application/pdf' || /\.(heic|heif|jpe?g|png|gif|webp|pdf|txt|md|log|json|csv)$/i.test(f.name || '');
function pastedFiles(dt) {
  if (!dt) return [];
  let files = Array.from(dt.files || []);
  if (!files.length && dt.items) files = Array.from(dt.items).filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
  return files.filter(PASTE_OK);
}
$('msg').addEventListener('paste', (e) => {
  const files = pastedFiles(e.clipboardData);
  if (!files.length || !S.cur) return;
  const text = (e.clipboardData.getData('text/plain') || '').trim();
  if (text && !/^(https?:\/\/\S+|\S+\.(heic|heif|jpe?g|png|gif|webp))$/i.test(text)) return;   // a copied image can carry its URL or file name as text
  e.preventDefault();
  ATT.add = false; attAdd(files);
});
function openPasteSheet() {
  if (!S.cur) return;
  const box = el('div', 'attsheet'), pad = el('div', 'pastebox', 'Touch and hold here, then tap Paste');
  box.append(el('h3', null, 'Paste a photo'), el('div', 'sub', 'Copy a photo or a screenshot first. It goes into the message box as a file, and nothing is sent until you press Send.'), pad);
  pad.contentEditable = 'true'; pad.setAttribute('role', 'textbox'); pad.setAttribute('aria-label', 'Paste a photo here'); pad.setAttribute('inputmode', 'none');   // no keyboard
  pad.addEventListener('beforeinput', (e) => { if (e.inputType !== 'insertFromPaste') e.preventDefault(); });   // nothing can be typed into it, only pasted
  pad.addEventListener('paste', (e) => {
    e.preventDefault();
    const files = pastedFiles(e.clipboardData);
    if (!files.length) { notify('That was not a photo.', true); return; }
    closeSheet(); ATT.add = false; attAdd(files);
  });
  const row = el('div', 'btns');
  row.append(btn('Cancel', '', closeSheet));
  if (navigator.clipboard && navigator.clipboard.read) row.append(btn('Paste from clipboard', 'go', pasteFromClipboard));
  box.append(row); openSheet(box);
}
// Reads the clipboard directly (iOS asks you to allow the paste). It must run from a tap, which is why it is a button.
async function pasteFromClipboard() {
  try {
    const files = [];
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find((t) => /^image\//.test(t));
      if (type) { const b = await item.getType(type); files.push(new File([b], 'image.' + (type.split('/')[1] || 'png').replace('jpeg', 'jpg'), { type })); }
    }
    if (!files.length) { notify('There is no photo on the clipboard.', true); return; }
    closeSheet(); ATT.add = false; attAdd(files);
  } catch (e) { notify(e && e.name === 'NotAllowedError' ? 'Allow Paste when iOS asks, then try again.' : 'Could not read the clipboard.', true); }
}
// A thumbnail holds the whole photo in memory until its object URL is revoked, so every way the photos go (cancelled, replaced,
// attached) revokes them; a few cancelled camera photos would otherwise stay in memory until the page reloads.
function attDrop() { ATT.gen += 1; ATT.busy = false; ATT.to = null; ATT.add = false; ATT.items = []; ATT.urls.forEach((u) => { try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ } }); ATT.urls = []; const b = $('attachbtn'); if (b) b.classList.remove('on'); }
function attName(f) { return (f.name || 'photo').replace(/^image\./, 'photo.'); }
function attThumb(it) {
  const box = el('span', 'at-th');
  const isImg = /^image\//.test(it.file.type) || /\.(jpe?g|png|gif|webp)$/i.test(it.file.name || '');
  if (isImg) {
    try { if (!it.url) { it.url = URL.createObjectURL(it.file); ATT.urls.push(it.url); } } catch (e) { it.url = null; }
    if (it.url) { const im = el('img'); im.alt = ''; im.src = it.url; im.addEventListener('error', () => { im.remove(); box.textContent = 'IMG'; }); box.append(im); return box; }
  }
  box.textContent = (/\.pdf$/i.test(it.file.name || '') ? 'PDF' : 'FILE');
  return box;
}
function openAttachSheet() {
  const box = el('div', 'attsheet'), n = ATT.items.length;
  box.append(el('h3', null, n === 1 ? 'Attach 1 photo' : 'Attach ' + n + ' photos'), el('div', 'sub', 'Add a comment to each if you like. They go into the message box; nothing is sent until you press Send.'));
  const list = el('div', 'at-list'), grows = [], cap = n === 1 ? 6 : 4;   // a lone photo gets a taller box
  ATT.items.forEach((it, i) => {
    const row = el('div', 'at-row'), ci = el('textarea', 'at-c'), rm = btn('×', 'at-x', () => { const [gone] = ATT.items.splice(i, 1); if (gone && gone.url) { try { URL.revokeObjectURL(gone.url); } catch (e) { /* ignore */ } ATT.urls = ATT.urls.filter((u) => u !== gone.url); } if (!ATT.items.length) { closeSheet(); return; } sheetOnClose = null; openAttachSheet(); });
    ci.rows = 1; ci.maxLength = 300; ci.placeholder = 'Comment on this photo'; ci.value = it.comment; ci.autocomplete = 'off'; ci.enterKeyHint = 'done';
    ci.addEventListener('input', () => { it.comment = ci.value; fitBox(ci, cap); });   // grows to show everything you type, up to four lines
    ci.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ci.blur(); } });   // one paragraph per photo; Done closes the keyboard
    grows.push(ci);
    rm.setAttribute('aria-label', 'Remove ' + attName(it.file)); rm.disabled = ATT.busy;
    const mid = el('span', 'at-mid'); mid.append(el('span', 'at-n', (n > 1 ? (i + 1) + '. ' : '') + attName(it.file) + (it.path ? '  ✓' : '')), ci);
    row.append(attThumb(it), mid, rm); list.append(row);
  });
  const more = btn('+ Add more', 'at-more', () => { ATT.add = true; $('filepick').click(); }); more.disabled = ATT.busy || n >= ATT_MAX;
  const status = el('div', 'at-status'); status.id = 'at-status';
  const go = btn(n === 1 ? 'Attach' : 'Attach ' + n, 'go', async () => { await attachAll(go, status); }); go.id = 'at-go'; go.disabled = ATT.busy;
  const row = el('div', 'btns'); row.append(btn('Cancel', '', closeSheet), go);
  box.append(list, more, status, row);
  if (sheetOnClose === attDrop) sheetOnClose = null;   // refreshing the attach sheet in place must not clear ATT
  openSheet(box, attDrop);
  grows.forEach((t) => fitBox(t, cap)); setTimeout(() => grows.forEach((t) => fitBox(t, cap)), 90);   // once it is on screen to measure, and again after it has slid up
}
// Shrink and upload each file in turn, then write the paths and comments into that session's message box.
async function attachAll(go, status) {
  if (ATT.busy || !ATT.items.length || !ATT.to) return;
  const to = ATT.to, gen = ATT.gen, batch = ATT.items.slice();
  const lockUI = (on) => {
    go.disabled = on;
    const sh = $('sheet');
    if (sh) sh.querySelectorAll('.at-x,.at-more').forEach((b) => { b.disabled = on || (b.classList.contains('at-more') && ATT.items.length >= ATT_MAX); });
  };
  ATT.busy = true; lockUI(true); $('attachbtn').classList.add('on');
  try {
    for (let i = 0; i < batch.length; i++) {
      if (gen !== ATT.gen) return;
      const it = batch[i]; if (it.path) continue;
      status.textContent = 'Uploading ' + (i + 1) + ' of ' + batch.length + '…';
      const { bytes, ext } = await prepareUpload(it.file);
      if (gen !== ATT.gen) return;
      if (bytes.length > 8 * 1024 * 1024) throw new Error(attName(it.file) + ' is over 8 MB even after shrinking it.');
      const r = await api('api/upload?host=' + encodeURIComponent(to.host) + '&ext=' + encodeURIComponent(ext),
        { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Shepr': '1' }, body: bytes });
      if (gen !== ATT.gen) return;
      it.path = r.path;
    }
    if (gen !== ATT.gen) return;
    const many = batch.length > 1, lines = [];
    batch.forEach((it, i) => { lines.push(it.path); const c = it.comment.replace(/\s+/g, ' ').trim(); if (c) lines.push((many ? 'Photo ' + (i + 1) + ': ' : '') + c); });
    const block = lines.join('\n'), key = to.host + '|' + to.pane, count = batch.length;
    if (S.cur && S.cur.host === to.host && S.cur.pane === to.pane) {
      const m = $('msg'); m.value = (m.value.trim() ? m.value.replace(/\s*$/, '\n') : '') + block + '\n'; autosize(); drafts.put(key, m.value);
      notify('Attached ' + count + (count === 1 ? ' file' : ' files') + '. Add a note if you like, then Send.', false);
    } else {   // you moved to another session while it uploaded: the draft of the one it was for gets it
      const d = drafts.get(key); drafts.put(key, (d.trim() ? d.replace(/\s*$/, '\n') : '') + block + '\n');
      notify('Attached ' + count + ' to the message waiting in ' + to.pane + '.', false);
    }
    closeSheet();   // triggers attDrop via sheetOnClose
  } catch (e) { if (gen === ATT.gen) { status.textContent = e.message; status.classList.add('err'); lockUI(false); notify(e.message, true); } }
  finally { if (gen === ATT.gen) { ATT.busy = false; $('attachbtn').classList.remove('on'); } }
}

function stageKey(k) {
  if (S.keybuf.length >= 8) return;
  S.keybuf.push(k); paintStage();
}
function paintStage() {
  const st = $('stage');
  st.textContent = ''; st.hidden = S.keybuf.length === 0;
  if (st.hidden) return;
  const lab = el('div', 'dim', 'Keys: ' + S.keybuf.map((k) => KEYNAME[k] || k).join(' '));
  lab.style.cssText = 'flex:1 1 auto;align-self:center;font-weight:700;color:#fff';
  const clear = btn('Clear', '', () => { S.keybuf = []; paintStage(); });
  const target = S.cur ? { host: S.cur.host, pane: S.cur.pane } : null;
  const send = btn('Send keys', '', () => prepare(Object.assign({ kind: 'keys', keys: S.keybuf.slice() }, target || {})));
  clear.style.flex = '0 0 auto';
  send.style.cssText = 'flex:0 0 auto;padding:0 14px;color:#04141a;background:var(--accent);border-color:var(--accent)';
  st.append(lab, clear, send);
}

// Grow a text box to what is typed, up to maxLines WHOLE lines. A box that ends part-way through a line is how you lose sight of what you
// are typing. Collapsing to "auto" to measure resets the scroll on iOS, so the position is put back (or kept at the end while you type there).
function fitBox(t, maxLines) {
  const cs = getComputedStyle(t), lh = parseFloat(cs.lineHeight) || 22;
  const padV = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom), edge = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
  const keep = t.scrollTop, atEnd = t.selectionStart === t.value.length;
  t.style.height = 'auto';
  const lines = Math.max(1, Math.min(maxLines, Math.round((t.scrollHeight - padV) / lh)));
  t.style.height = Math.ceil(lines * lh + padV + edge) + 'px';
  t.scrollTop = atEnd ? t.scrollHeight : keep;
}
function autosize() { fitBox($('msg'), 5); }
$('msg').addEventListener('input', autosize);
$('msg').addEventListener('input', () => { if (S.cur) drafts.put(S.cur.host + '|' + S.cur.pane, $('msg').value); });
$('compose').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('msg').value.trim();
  if (!text) return;
  if (S.menu?.multi && S.menu.options.some(o => o.free) && S.sel) {
    prepare({kind:'multi', picks:Array.from(S.sel), advance:true, text, from_box:true, revision:S.menu.revision});
  } else prepare({ kind: 'text', text, revision:S.menu?.revision });
});

// ---- slash row: the last 6 skills/commands you used, tappable; MORE opens a searchable list of every one.
// Tapping only FILLS the box with "/name ". Nothing is sent: it still goes through the preview sheet like any prompt.
S.cmds = {};          // host -> {at, data}
S.cmdsBusy = {};      // host -> in-flight promise
S.slashOpen = false;
const cmdKey = (h) => 'shepr.slash.' + h;
function loadCmds(host) {
  const c = S.cmds[host];
  if (c && Date.now() - c.at < 5 * 60 * 1000) return Promise.resolve(c.data);
  if (S.cmdsBusy[host]) return S.cmdsBusy[host];
  const p = api('api/commands?host=' + encodeURIComponent(host)).then((d) => { S.cmds[host] = { at: Date.now(), data: d }; paintSlash(); return d; })
    .catch(() => null)
    .finally(() => { if (S.cmdsBusy[host] === p) delete S.cmdsBusy[host]; });
  S.cmdsBusy[host] = p;
  return p;
}
// What to show: this phone's own recent picks first (they are instant), then the host's history, no duplicates.
function recentCmds(host, data) {
  const mine = store.get(cmdKey(host), []);
  const byName = {}; ((data && data.all) || []).forEach((c) => { byName[c.name] = c; });
  const names = [];
  mine.concat(((data && data.recent) || []).map((c) => c.name)).forEach((n) => { if (n && names.indexOf(n) < 0) names.push(n); });
  return names.slice(0, 6).map((n) => byName[n] || { name: n, desc: '', kind: 'used' });
}
function noteSlashUse(host, text) {
  const m = /^\/([A-Za-z][\w:.-]*)(?:\s|$)/.exec(text || '');
  if (!m) return;
  const l = store.get(cmdKey(host), []).filter((x) => x !== m[1]); l.unshift(m[1]); store.set(cmdKey(host), l.slice(0, 12));
}
function fillCmd(name) {
  const t = $('msg'); t.value = '/' + name + ' '; autosize();
  if (S.cur) drafts.put(S.cur.host + '|' + S.cur.pane, t.value);
  S.slashOpen = false; paintSlash();
  t.focus(); try { t.setSelectionRange(t.value.length, t.value.length); } catch (e) { /* ignore */ }
}
function paintSlash() {
  const row = $('slashrow'), btn_ = $('slashbtn');
  const st = S.agent ? S.agent.status : null;
  // A session sitting at a dialog takes typed text INTO the dialog: a slash command makes no sense there.
  const allowed = !!S.cur && !!S.agent && !S.agent.readonly && st !== 'blocked' && prefs.get('slash') === 'show';   // Settings > Slash commands
  btn_.hidden = !allowed;
  const v = $('msg').value;
  const typing = /^\/\S*$/.test(v);
  const show = allowed && (S.slashOpen || typing);
  btn_.classList.toggle('on', show);
  row.hidden = !show; row.textContent = '';
  if (!show) return;
  const data = (S.cmds[S.cur.host] || {}).data;
  let list;
  if (typing && v.length > 1) {
    const q = v.slice(1).toLowerCase();
    const all = (data && data.all) || [];
    list = all.filter((c) => c.name.toLowerCase().startsWith(q)).concat(all.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q))).slice(0, 6);
  } else list = recentCmds(S.cur.host, data);
  list.forEach((c) => { const b = el('button', null, '/' + c.name); b.type = 'button'; b.addEventListener('click', () => fillCmd(c.name)); row.append(b); });
  if (!list.length) row.append(el('span', 'none', data ? 'No match' : 'Loading…'));
  const more = el('button', 'more', 'MORE'); more.type = 'button';
  more.addEventListener('click', () => openSlashSheet(typing ? v.slice(1) : ''));
  row.append(more);
}
function openSlashSheet(prefill) {
  const host = S.cur ? S.cur.host : null;
  if (!host) return;
  const box = el('div');
  box.style.cssText = 'display:flex;flex-direction:column;min-height:0';
  const inp = el('input', 'search'); inp.type = 'search'; inp.placeholder = 'Search skills and commands';
  inp.value = prefill || ''; inp.autocomplete = 'off'; inp.autocapitalize = 'off'; inp.spellcheck = false;
  const list = el('div', 'golist');
  const closeRow = el('div', 'btns'); closeRow.style.marginTop = '8px'; closeRow.append(btn('Close', '', closeSheet));
  box.append(inp, list, closeRow);
  const draw = (data) => {
    list.textContent = '';
    if (!data) { list.append(el('div', 'empty', 'Could not read the list from this host.')); return; }
    const recent = recentCmds(host, data).map((c) => c.name);
    const toks = inp.value.toLowerCase().replace(/^\//, '').split(/\s+/).filter(Boolean);
    const hits = data.all.filter((c) => toks.every((t) => (c.name + ' ' + c.desc).toLowerCase().includes(t)))
      .sort((a, b) => (recent.indexOf(a.name) < 0 ? 99 : recent.indexOf(a.name)) - (recent.indexOf(b.name) < 0 ? 99 : recent.indexOf(b.name)) || a.name.localeCompare(b.name));
    if (!hits.length) list.append(el('div', 'empty', 'Nothing matches.'));
    hits.slice(0, 80).forEach((c) => {
      const b = el('button', 'cmd' + (recent.indexOf(c.name) >= 0 ? ' rec' : '')); b.type = 'button';
      b.append(el('span', 'k', c.kind), el('span', 'n', '/' + c.name), el('span', 'd', c.desc || ' '));
      b.addEventListener('click', () => { closeSheet(); fillCmd(c.name); });
      list.append(b);
    });
    if (data.note) list.append(el('div', 'dim fine', data.note));
  };
  inp.addEventListener('input', () => { const c = S.cmds[host]; if (c) draw(c.data); });
  openSheet(box);
  list.append(el('div', 'empty', 'Loading…'));
  loadCmds(host).then(draw);
}
$('slashbtn').addEventListener('click', () => {
  S.slashOpen = !S.slashOpen; paintSlash();
  if (S.cur) loadCmds(S.cur.host);
});
$('msg').addEventListener('input', () => { paintSlash(); if (S.cur && /^\//.test($('msg').value)) loadCmds(S.cur.host); });

// ---- toasts: inside the session view, or floating above the tab bar elsewhere
let toastDetailT = null, toastGlobalT = null;
function notify(msg, isErr, action, sticky) {
  const inDetail = !$('detail').hidden && !S.sheetOpen;
  let t = inDetail ? $('toast') : $('gtoast');
  if (!t) { t = el('div', 'toast gtoast'); t.id = 'gtoast'; $('app').append(t); }
  t.textContent = ''; t.className = 'toast' + (inDetail ? '' : ' gtoast') + (isErr ? ' err' : ''); t.hidden = false;
  t.append(el('span', 'grow', msg));
  if (inDetail && !isErr && S.cur) {
    const nxt = agents().filter((a) => a.status === 'blocked' && keyOf(a) !== S.cur.host + '|' + S.cur.pane);
    if (nxt.length) t.append(btn('Next waiting (' + nxt.length + ')', '', nextWaiting));
  }
  if (action) t.append(btn(action[0], '', action[1]));
  if (inDetail) { clearTimeout(toastDetailT); toastDetailT = sticky ? null : setTimeout(() => { t.hidden = true; }, isErr ? 12000 : 7000); }
  else { clearTimeout(toastGlobalT); toastGlobalT = sticky ? null : setTimeout(() => { t.hidden = true; }, isErr ? 12000 : 7000); }
  if (isErr) t.append(btn('✕', '', () => { t.hidden = true; }));
}

// ---------------------------------------------------------------------------
// 11. Pairing: scan the QR the host shows, or type the code
// ---------------------------------------------------------------------------
const pairState = { stream: null, raf: 0, scanning: false, gen: 0 };
function pairErr(msg) { const e = $('perr'); e.hidden = !msg; e.textContent = msg || ''; }
function defaultName() {
  const ua = navigator.userAgent || '';
  return store.get('shepr.name', /iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : 'Browser');
}
function showPair(reason, code) {
  const alreadyOpen = !$('pair').hidden;
  $('pair').hidden = false;
  const host = (S.hello && S.hello.name) || location.hostname;
  $('ptitle').textContent = 'Pair with ' + host;
  if (alreadyOpen && !code && (pairState.scanning || !$('pscanner').hidden || !$('pform').hidden)) {
    if (reason) pairErr(reason);
    return;
  }
  stopScanner();
  pairErr(reason);
  $('pbtns').hidden = false; $('pform').hidden = true; $('pdone').hidden = true;
  if (code) showForm(code);
}
function showForm(code) {
  $('pbtns').hidden = true; $('pform').hidden = false;
  $('pcodein').value = code || '';
  $('pname').value = defaultName();
  setTimeout(() => (code ? $('pname') : $('pcodein')).focus(), 50);
}
$('pcmd').addEventListener('click', () => {
  const c = $('pcmd'); copyText('shepr pair', 'shepr pair');
  c.classList.add('copied'); setTimeout(() => c.classList.remove('copied'), 1200);
});
$('pcode').addEventListener('click', () => showForm(''));
$('pscan').addEventListener('click', startScanner);
$('pstop').addEventListener('click', () => { stopScanner(); $('pbtns').hidden = false; });
$('pcodein').addEventListener('input', (e) => {
  const raw = e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 12);
  e.target.value = raw.replace(/(.{4})(?=.)/g, '$1-');
});

function parsePair(t) {
  t = String(t).trim();
  try {
    const u = new URL(t);
    const m = /shepr-pair=([A-Za-z0-9-]+)/.exec(u.hash || '');
    if (!m) return { err: 'That QR is not a Shepr pairing code.' };
    if (u.origin !== location.origin) return { err: 'That QR is for ' + u.host + ' but this app is served from ' + location.host + '.' };
    return { code: m[1] };
  } catch (e) { /* not a URL: maybe a bare code */ }
  const c = t.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  return c.length === 12 ? { code: c.replace(/(.{4})(?=.)/g, '$1-') } : { err: 'That does not look like a pairing code.' };
}

function loadScript(src) {
  return new Promise((res, rej) => {
    if (window.jsQR) return res();
    const s = document.createElement('script'); s.src = src;
    s.onload = () => (window.jsQR ? res() : rej(new Error('scanner failed to load')));
    s.onerror = () => rej(new Error('scanner failed to load'));
    document.head.append(s);
  });
}

async function startScanner() {
  const gen = ++pairState.gen;
  pairErr(null);
  $('pbtns').hidden = true; $('pscanner').hidden = false; $('pscanner').classList.remove('hit');
  $('pscanmsg').textContent = 'Starting the camera…';
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
  } catch (e) {
    if (gen !== pairState.gen) return;
    stopScanner();
    pairErr('The camera is not available (' + (e.name || 'error') + '). Allow it in Settings, or type the code.');
    showForm('');
    return;
  }
  if (gen !== pairState.gen) { stream.getTracks().forEach((t) => t.stop()); return; }
  pairState.stream = stream;
  const v = $('pvideo');
  v.srcObject = stream;
  try { await v.play(); } catch (e) { /* autoplay quirks: the stream still decodes */ }
  if (gen !== pairState.gen) { stopScanner(); return; }
  const det = 'BarcodeDetector' in window ? new BarcodeDetector({ formats: ['qr_code'] }) : null;
  if (!det) {
    try { await loadScript('vendor/jsQR.js'); } catch (e) { if (gen !== pairState.gen) return; stopScanner(); pairErr(e.message); showForm(''); return; }
  }
  if (gen !== pairState.gen) { stopScanner(); return; }
  $('pscanmsg').textContent = 'Point at the QR on your host';
  const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
  pairState.scanning = true;
  const tick = async () => {
    if (!pairState.scanning || gen !== pairState.gen) return;
    if (v.readyState >= 2 && v.videoWidth) {
      const w = Math.min(640, v.videoWidth), h = Math.round(w * v.videoHeight / v.videoWidth);
      cv.width = w; cv.height = h; cx.drawImage(v, 0, 0, w, h);
      let text = null;
      try {
        if (det) { const r = await det.detect(cv); text = r[0] && r[0].rawValue; }
        else { const r = window.jsQR(cx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' }); text = r && r.data; }
      } catch (e) { /* a bad frame: try the next */ }
      if (!pairState.scanning || gen !== pairState.gen) return;
      if (text) {
        const p = parsePair(text);
        if (p.err) { $('pscanmsg').textContent = p.err; }
        else {
          pairState.scanning = false;
          $('pscanner').classList.add('hit'); $('pscanmsg').textContent = 'Got it';
          pairState.raf = setTimeout(() => { if (gen !== pairState.gen) return; stopScanner(); showForm(p.code); }, 450);
          return;
        }
      }
    }
    if (!pairState.scanning || gen !== pairState.gen) return;
    pairState.raf = setTimeout(tick, 110);
  };
  tick();
}
function stopScanner() {
  pairState.gen += 1; pairState.scanning = false; clearTimeout(pairState.raf);
  if (pairState.stream) { pairState.stream.getTracks().forEach((t) => t.stop()); pairState.stream = null; }
  $('pvideo').srcObject = null; $('pscanner').hidden = true;
}
document.addEventListener('visibilitychange', () => { if (document.hidden && (pairState.scanning || pairState.stream || !$('pscanner').hidden)) { stopScanner(); $('pbtns').hidden = false; } });

$('pform').addEventListener('submit', async (e) => {
  e.preventDefault();
  pairErr(null);
  const code = $('pcodein').value, name = $('pname').value.trim() || 'iPhone';
  if (code.replace(/-/g, '').length !== 12) { pairErr('The code is 12 characters: XXXX-XXXX-XXXX.'); return; }
  $('pgo').disabled = true; $('pgo').textContent = 'Pairing…';
  try {
    if (!(window.crypto && crypto.subtle)) throw new Error('This browser has no secure crypto: open the HTTPS address, not http.');
    const k = await newKey();
    const res = await api('api/pair', { method: 'POST', public: true, headers: { 'Content-Type': 'application/json', 'X-Shepr': '1' },
                                        body: JSON.stringify({ code, jwk: k.jwk, name }) });
    S.dev = { id: res.device, key: k.key, jwk: k.jwk, name, host: res.host };
    await saveDevice(S.dev);
    store.set('shepr.name', name);
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (x) { /* optional */ }
    $('pdonemsg').textContent = 'Paired with ' + res.host;
    $('pdone').hidden = false;
    setTimeout(() => {
      $('pair').hidden = true; $('pdone').hidden = true;
      fetchQueue(true).then(() => {
        if (S.pendingCarApprove) { const cid = S.pendingCarApprove; S.pendingCarApprove = null; openCarApprove(cid); }
      });
      switchTab('waiting');
    }, REDUCED ? 300 : 1700);
  } catch (err) {
    pairErr(err.message);
  } finally {
    $('pgo').disabled = false; $('pgo').textContent = 'Pair';
  }
});

let rebindPromise = null;
async function tryAutoRebind() {
  if (rebindPromise) return rebindPromise;
  if (S.rebindTried || !(S.hello && S.hello.can_rebind)) return false;
  if (!(window.crypto && crypto.subtle)) return false;
  S.rebindTried = true;
  rebindPromise = (async () => {
    try {
      const k = await newKey();
      const name = defaultName();
      const res = await api('api/pair/rebind', {
        method: 'POST', public: true,
        headers: { 'Content-Type': 'application/json', 'X-Shepr': '1' },
        body: JSON.stringify({ jwk: k.jwk, name }),
      });
      S.dev = { id: res.device, key: k.key, jwk: k.jwk, name, host: res.host };
      S.rebindTried = false;
      try { await saveDevice(S.dev); } catch (e) { /* Private mode: keep in memory for this session */ }
      try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* optional */ }
      return true;
    } catch (e) {
      return false;
    } finally {
      rebindPromise = null;
    }
  })();
  return rebindPromise;
}

// ---------------------------------------------------------------------------
// 11b. Talk section & Car screen approval (opt-in when host configures SHEPR_CAR_SOCK)
// ---------------------------------------------------------------------------
// Dictation belongs to its actual target. Keep it in memory, never in the
// car session, and never erase edits that landed during a slow commit.
const talkDrafts = new Map();
const isCodexView = car => car?.screen === 'core' && car.core_view === 'Codex';
let talkTarget = '', carStatusSeq = 0;
function syncTalkDraft(car, box) {
  if (!box || !car?.active) return;
  const key = isCodexView(car) ? 'codex' : car.screen === 'core' ? 'core' : car.pane && (car.host || localHost()) + '|' + car.pane;
  if (!key || key === talkTarget) return;
  if (talkTarget) {
    S.talkDraft = talkDrafts.get(key)?.text || '';
    box.value = S.talkDraft;
  } else if (S.talkDraft) talkDrafts.set(key, { key, text: S.talkDraft });
  talkTarget = key;
  S.talkFlash = '';
}
function finishTalkDraft(draft, label) {
  if (!draft || talkDrafts.get(draft.key) !== draft) return;
  talkDrafts.delete(draft.key);
  if (draft.key !== talkTarget) return;
  S.talkDraft = '';
  const box = $('talkbox');
  if (box) box.value = '';
  flashTalkSent(label);
}
function flashTalkSent(lbl) {
  S.talkFlash = '\u2713 ' + lbl;
  S.talkFlashUntil = Date.now() + 1600;
  clearTimeout(S.talkFlashTimer);
  updateTalkChrome();
  S.talkFlashTimer = setTimeout(() => { S.talkFlash = ''; S.talkFlashUntil = 0; updateTalkChrome(); }, 1650);
}
function updateTalkChrome() {
  const car = (S.q && S.q.car) || null;
  const st = $('talkstat'), endBtn = $('talkend'), sendBtn = $('talksend'), pairBar = $('talkpair');
  const prevBtn = $('talkprev'), nextBtn = $('talknext'), box = $('talkbox'), modeBtn = $('talkmode');
  const auq = $('talkauq'), auqH = $('talkauqh'), main = $('main');
  const isCore = !!(car && car.active && car.screen === 'core');
  const codex = isCore && isCodexView(car);
  if ($('codexhelp')) $('codexhelp').hidden = !codex;
  const coreLbl = (car && car.screen_label) || 'Core';
  const pulse = (car && car.core_pulse) || null;
  const blockedCnt = Number((car && car.blocked_count) || 0);
  const tabs = !isCore && car?.active ? car.tabs : null;
  const selected = tabs?.find(t => t.pane === car.pane);
  const offline = car?.active && (!car.car_online || !car.relay_connected);
  const busy = !!(offline || S.talkSending || S.talkKeyBusy || S.talkStepBusy || S.talkScreenBusy);
  syncTalkDraft(car, box);
  paintProjectTabs($('talktabs'), tabs, car?.pane, pane => stepCarPane(0, pane), busy);
  const shortcuts = $('coreviews');
  if (shortcuts) {
    shortcuts.hidden = !isCore;
    for (const b of shortcuts.children) {
      b.disabled = busy;
      b.setAttribute('aria-pressed', String(b.dataset.view === car?.core_view));
    }
  }
  const auqOn = !!(!isCore && car && car.active && car.pane && (car.status === 'blocked' || car.needs_input));
  if (main && S.tab === 'talk') {
    main.classList.toggle('auq-on', auqOn);
    main.classList.toggle('core-on', isCore);
  }
  if ($('talkQuestion')) {
    $('talkQuestion').hidden = !auqOn;
    $('talkQuestion').disabled = busy;
    st.hidden = auqOn;
  }
  if (st) {
    st.classList.toggle('core', isCore);
    if (isCore) {
      const scoreTag = pulse && typeof pulse.score === 'number'
        ? (pulse.red > 0 ? (' \u00b7 ' + pulse.red + ' RED') : (' \u00b7 ' + pulse.score + '%'))
        : '';
      const view = car.core_view ? (' \u00b7 ' + car.core_view) : '';
      st.textContent = (codex ? 'Codex' : coreLbl.toUpperCase() + scoreTag + view) + (offline ? ' (reconnecting)' : '');
      st.classList.add('on');
    } else if (car && car.active) {
      const cnt = (car.count && car.count > 1) ? (' (' + car.count + ')') : '';
      st.textContent = (car.label || car.pane || 'Car') + (auqOn ? ' \u00b7 QUESTION' : cnt) + (car.car_online === false ? ' (reconnecting)' : '');
      st.classList.add('on');
    } else if (car && !car.relay_connected) {
      st.textContent = 'Car bridge offline';
      st.classList.remove('on');
    } else {
      st.textContent = 'No car screen';
      st.classList.remove('on');
    }
  }
  if (modeBtn) {
    modeBtn.hidden = !(car && car.active);
    modeBtn.disabled = busy;
    if (isCore) {
      modeBtn.textContent = blockedCnt > 0 ? ('Herdr (' + blockedCnt + ')') : 'Herdr';
      modeBtn.classList.toggle('bad', blockedCnt > 0);
    } else {
      modeBtn.textContent = (pulse && pulse.red > 0) ? ('Core (' + pulse.red + ' RED)') : 'Core';
      modeBtn.classList.toggle('bad', !!(pulse && pulse.red > 0));
    }
  }
  if (box) {
    box.hidden = box.disabled = codex;
    box.placeholder = isCore ? ('Dictate or type a command for ' + coreLbl + '\u2026') : 'Dictate or type your message\u2026';
  }
  const navBusy = !!(offline || S.talkSending || S.talkKeyBusy || S.talkScreenBusy);
  if (prevBtn) { prevBtn.hidden = !(car && car.active) || isCore; prevBtn.disabled = navBusy; }
  if (nextBtn) { nextBtn.hidden = !(car && car.active) || isCore; nextBtn.disabled = navBusy; }
  if (endBtn) endBtn.hidden = !(car && car.active);
  if (pairBar) pairBar.hidden = !!(car && car.active) || !(car && car.relay_connected);
  if (auq) {
    auq.hidden = !auqOn;
    if (auqH) auqH.textContent = (car && car.question) ? ('QUESTION: ' + car.question) : 'QUESTION WAITING \u00b7 ARROWS + SELECT';
    auq.querySelectorAll('button').forEach((b) => { b.disabled = busy || !auqOn; });
  }
  if (sendBtn) {
    const flashing = S.talkFlash && Date.now() < S.talkFlashUntil;
    sendBtn.classList.toggle('ok', !!flashing);
    sendBtn.classList.toggle('core', isCore && !flashing);
    const setSendLabel = (mainText, hintText) => {
      sendBtn.textContent = '';
      sendBtn.append(el('span', 'tsend-main', mainText));
      if (hintText) sendBtn.append(el('span', 'tsend-hint', hintText));
    };
    sendBtn.hidden = codex;
    if (codex) {
      sendBtn.disabled = true;
      setSendLabel('Read only', '');
    } else if (offline) {
      sendBtn.disabled = true;
      setSendLabel('Reconnecting…', 'Draft kept on this phone');
    } else if (flashing) {
      sendBtn.disabled = true;
      setSendLabel(S.talkFlash, '');
    } else if (isCore) {
      sendBtn.disabled = !!(S.talkSending || S.talkKeyBusy || S.talkStepBusy || S.talkScreenBusy);
      setSendLabel(S.talkSending ? 'Sending\u2026' : ('SEND \u2192 ' + coreLbl),
                   S.talkSending ? '' : (coreLbl + ' active on car screen'));
    } else if (car && car.active && car.pane) {
      sendBtn.disabled = !!(S.talkSending || S.talkKeyBusy || S.talkStepBusy || S.talkScreenBusy);
      setSendLabel(S.talkSending ? 'Sending\u2026' : ('SEND \u2192 ' + (car.label || car.pane) + (selected ? ' · ' + selected.label : '')),
                   S.talkSending ? '' : '\u2039 swipe to switch project \u203a');
    } else if (car && car.active) {
      sendBtn.disabled = true;
      setSendLabel('No active pane', '');
    } else {
      sendBtn.disabled = true;
      setSendLabel('No car screen', '');
    }
  }
}
function parseCarApproveUrl(t) {
  try {
    const u = new URL(String(t || '').trim());
    const m = /^#?car-approve=([0-9a-f]{32})$/.exec(u.hash || '');
    return m ? m[1] : null;
  } catch (e) { return null; }
}
function openCarQrScanner() {
  let alive = true, stream = null, raf = null;
  const stop = () => {
    alive = false; clearTimeout(raf);
    if (stream) { stream.getTracks().forEach((tr) => tr.stop()); stream = null; }
  };
  const box = el('div');
  box.append(el('h3', null, 'Scan car QR'));
  const msg = el('div', 'sub', 'Starting the camera\u2026');
  const vid = el('video', 'carscan-v'); vid.playsInline = true; vid.muted = true;
  const row = el('div', 'btns'); row.append(btn('Cancel', '', closeSheet));
  box.append(msg, vid, row);
  openSheet(box, stop);
  (async () => {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      if (!alive) { s.getTracks().forEach((tr) => tr.stop()); return; }
      stream = s; vid.srcObject = s;
      try { await vid.play(); } catch (e) { /* ignore */ }
      const det = 'BarcodeDetector' in window ? new BarcodeDetector({ formats: ['qr_code'] }) : null;
      if (!det) await loadScript('vendor/jsQR.js');
      if (!alive) return;
      msg.textContent = 'Point at the QR on the car screen';
      const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
      const tick = async () => {
        if (!alive) return;
        if (vid.readyState >= 2 && vid.videoWidth) {
          const w = Math.min(640, vid.videoWidth), h = Math.round(w * vid.videoHeight / vid.videoWidth);
          cv.width = w; cv.height = h; cx.drawImage(vid, 0, 0, w, h);
          let text = null;
          try {
            if (det) { const r = await det.detect(cv); text = r[0] && r[0].rawValue; }
            else { const r = window.jsQR(cx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' }); text = r && r.data; }
          } catch (e) { /* retry next frame */ }
          if (text) {
            const cid = parseCarApproveUrl(text);
            if (cid) { closeSheet(); openCarApprove(cid); return; }
            msg.textContent = 'That QR is not a car screen login code.';
          }
        }
        raf = setTimeout(tick, 120);
      };
      tick();
    } catch (e) {
      if (!alive) return;
      msg.textContent = 'Camera unavailable (' + (e.name || 'error') + '). Type the 4 letters instead.';
    }
  })();
}
function paintTalk(m) {
  const head = el('div', 'talkhead'); head.id = 'talkhead';
  const prevBtn = btn('\u2039', 'mini-btn tstep', () => stepCarPane(-1)); prevBtn.id = 'talkprev'; prevBtn.setAttribute('aria-label', 'Previous project');
  const st = el('span', 'tstat'); st.id = 'talkstat';
  const nextBtn = btn('\u203a', 'mini-btn tstep', () => stepCarPane(1)); nextBtn.id = 'talknext'; nextBtn.setAttribute('aria-label', 'Next project');
  const modeBtn = btn('Core', 'mini-btn', () => toggleCarScreenMode()); modeBtn.id = 'talkmode'; modeBtn.setAttribute('aria-label', 'Switch car screen between Herdr and Core dashboard');
  const endBtn = btn('End car', 'mini-btn bad', confirmEndCarSession); endBtn.id = 'talkend';
  const question = btn('Answer', 'talk-question', () => {
    const car = S.q?.car;
    if (car?.active && car.screen !== 'core' && car.pane && (car.status === 'blocked' || car.needs_input))
      openDetail(car.host || localHost(), car.pane, 'all');
  });
  question.id = 'talkQuestion'; question.hidden = true;
  question.setAttribute('aria-label', 'Read and answer the current question');
  head.append(prevBtn, st, question, nextBtn, modeBtn, endBtn);
  const tabs = el('nav', 'project-tabs'); tabs.id = 'talktabs'; tabs.hidden = true;
  tabs.setAttribute('aria-label', 'Car project tabs');
  const views = el('nav', 'project-tabs'); views.id = 'coreviews'; views.hidden = true;
  views.setAttribute('aria-label', 'Show on car screen');
  for (const view of ['Home', 'Codex', 'Status', 'Fixes', 'History', 'Talk']) {
    const b = btn(view === 'Status' ? 'Fleet' : view, 'project-tab', () => toggleCarScreenMode(view));
    b.dataset.view = view;
    views.append(b);
  }
  const pairBar = el('form', 'talkpair'); pairBar.id = 'talkpair';
  const cin = el('input', 'carcodein'); cin.id = 'carcodein'; cin.maxLength = 4;
  cin.autocomplete = 'off'; cin.autocorrect = 'off'; cin.autocapitalize = 'characters'; cin.spellcheck = false;
  cin.placeholder = '4-LETTER CODE'; cin.setAttribute('aria-label', '4-letter code shown on car screen');
  cin.addEventListener('input', () => { cin.value = cin.value.toUpperCase().replace(/[^A-Z2-9]/g, '').slice(0, 4); });
  const cgo = el('button', 'mini-btn on', 'Connect'); cgo.id = 'carcodego'; cgo.type = 'submit';
  const cscan = btn('Scan QR', 'mini-btn', openCarQrScanner); cscan.id = 'carscan';
  pairBar.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = cin.value.toUpperCase().replace(/[^A-Z2-9]/g, '');
    if (code.length !== 4) { notify('Enter the 4 letters shown on the car screen.', true); return; }
    cgo.disabled = true; cgo.textContent = '\u2026';
    post('api/car/approve', { code }).then(() => {
      cin.value = '';
      notify('Car screen approved for 24h.', false);
      pollCarStatus(); fetchQueue(true);
    }).catch((err) => notify(err.message, true))
      .finally(() => { cgo.disabled = false; cgo.textContent = 'Connect'; });
  });
  pairBar.append(cin, cgo, cscan);
  const box = el('textarea', 'talkbox'); box.id = 'talkbox';
  box.placeholder = 'Dictate or type your message\u2026';
  box.setAttribute('aria-label', 'Message to send to the pane on the car screen');
  box.value = S.talkDraft;
  box.addEventListener('input', () => {
    S.talkDraft = box.value;
    if (box.value) talkDrafts.set(talkTarget, { key: talkTarget, text: box.value });
    else talkDrafts.delete(talkTarget);
  });

  // Popup AUQ arrow + select pad: shown automatically whenever the active car pane is blocked / asking a question
  const auq = el('div', 'talkauq'); auq.id = 'talkauq'; auq.hidden = true;
  const auqH = el('div', 'auq-h', 'QUESTION WAITING \u00b7 ARROWS + SELECT'); auqH.id = 'talkauqh';
  const grid = el('div', 'auq-grid');
  const mkKey = (label, key, cls, aria) => {
    const b = el('button', cls, label); b.type = 'button'; b.dataset.key = key; b.setAttribute('aria-label', aria);
    b.addEventListener('click', () => sendTalkKey(key, b));
    return b;
  };
  grid.append(
    mkKey('\u25c0', 'left', 'auq-k', 'Left arrow'),
    mkKey('\u25b2', 'up', 'auq-k', 'Up arrow'),
    mkKey('\u25b6', 'right', 'auq-k', 'Right arrow'),
    mkKey('Esc', 'esc', 'auq-k subk esc', 'Escape'),
    mkKey('\u25bc', 'down', 'auq-k', 'Down arrow'),
    mkKey('Space', 'space', 'auq-k subk', 'Space toggle')
  );
  const selBtn = mkKey('SELECT \u23ce', 'enter', 'auq-sel', 'Select highlighted option'); selBtn.id = 'auqselect';
  auq.append(auqH, grid, selBtn);

  const sendBtn = el('button', 'talksend'); sendBtn.id = 'talksend'; sendBtn.type = 'button';
  sendBtn.addEventListener('click', sendTalk);
  const help = el('section', 'codex-help'); help.id = 'codexhelp'; help.hidden = true;
  help.append(el('strong', null, 'Codex on the car screen'),
    el('p', null, 'To reply or approve, open Codex in the ChatGPT app on your phone and select the same project.'));
  m.append(head, pairBar, tabs, views, help, box, auq, sendBtn);
  updateTalkChrome();
}
let talkStepQueue = [];
let talkSwipeSuppressClickUntil = 0;
async function stepCarPane(dir, pane = null) {
  const car = S.q && S.q.car;
  if (!car || !car.active || car.screen === 'core' || S.talkSending || S.talkKeyBusy || S.talkScreenBusy) return;
  if (pane && (S.talkStepBusy || !car.tabs?.some(t => t.pane === pane))) return;
  const step = pane || (dir > 0 ? 1 : -1);
  if (S.talkStepBusy) {
    if (talkStepQueue.length < 5) talkStepQueue.push(step);
    return;
  }
  S.talkStepBusy = true;
  carGen += 1;
  updateTalkChrome();
  try {
    let cur = step;
    while (cur !== 0) {
      const stepGen = ++carGen;
      const next = await post('api/car/select', typeof cur === 'string' ? { pane: cur } : { dir: cur });
      if (stepGen !== carGen) { talkStepQueue = []; break; }
      if (S.q && next) { S.q.car = next; carGen += 1; }
      S.talkFlash = ''; S.talkFlashUntil = 0;
      updateTalkChrome();
      const b = $('talksend');
      if (b) {
        const cls = cur > 0 ? 'sw-l' : 'sw-r';
        b.classList.remove('sw-l', 'sw-r'); void b.offsetWidth; b.classList.add(cls);
        setTimeout(() => b.classList.remove(cls), 240);
      }
      cur = talkStepQueue.length ? talkStepQueue.shift() : 0;
    }
  } catch (e) {
    talkStepQueue = [];
    notify(e.message, true);
  } finally {
    S.talkStepBusy = false;
    updateTalkChrome();
  }
}
// Horizontal swipe anywhere on Talk (header, text box, AUQ pad, or giant SEND button) switches projects on both phone and car.
// Uses non-passive touchmove + preventDefault() once horizontal intent locks so iOS Safari/PWA never cancels the gesture on
// <textarea>, never triggers edge-back, never pops the keyboard on swipe, and never fires an accidental click on SEND.
(function bindTalkSwipe() {
  const app = $('app');
  const COMMIT_DX = 36;
  const FLICK_DX = 24;
  const FLICK_MS = 240;
  let mode = 'idle'; // 'idle' | 'pending' | 'swipe' | 'scroll'
  let src = '';      // 'touch' | 'pointer'
  let pid = null;
  let sx = 0, sy = 0, lastX = 0, lastY = 0, st = 0;
  let onBox = false, boxWasFocused = false;
  let lastTouchAt = 0;

  const canSwipe = (target) => {
    if (S.tab !== 'talk' || S.sheetOpen || S.cur || !$('pair').hidden) return false;
    const car = S.q && S.q.car;
    if (!car || !car.active || car.screen === 'core') return false;
    if (target && target.closest && target.closest('.tabs, .project-tabs, #talkpair, #carcodein')) return false;
    return true;
  };

  const applyDragVisual = (dx) => {
    const head = $('talkhead'), send = $('talksend');
    const tx = Math.max(-84, Math.min(84, dx * 0.55));
    [head, send].forEach((node) => {
      if (!node) return;
      node.classList.add('talk-dragging');
      node.style.transform = 'translateX(' + tx.toFixed(1) + 'px)';
    });
    if (send) {
      send.classList.toggle('drag-next', dx <= -COMMIT_DX);
      send.classList.toggle('drag-prev', dx >= COMMIT_DX);
    }
  };

  const clearDragVisual = () => {
    const head = $('talkhead'), send = $('talksend');
    [head, send].forEach((node) => {
      if (!node) return;
      node.classList.remove('talk-dragging', 'drag-next', 'drag-prev');
      node.style.transform = '';
    });
  };

  const begin = (kind, x, y, target, pointerId) => {
    if (!canSwipe(target)) { mode = 'idle'; return; }
    src = kind; pid = pointerId;
    sx = lastX = x; sy = lastY = y; st = Date.now();
    onBox = !!(target && target.closest && target.closest('#talkbox'));
    boxWasFocused = onBox && document.activeElement === $('talkbox');
    mode = 'pending';
  };

  const move = (kind, x, y, e) => {
    if (src !== kind || mode === 'idle' || mode === 'scroll') return;
    lastX = x; lastY = y;
    const dx = lastX - sx, dy = lastY - sy;
    const adx = Math.abs(dx), ady = Math.abs(dy);
    if (mode === 'pending') {
      if (onBox) {
        const tb = $('talkbox');
        if (tb && tb.selectionStart !== tb.selectionEnd) { mode = 'scroll'; return; }
      }
      if (adx < 8 && ady < 8) return;
      if (adx > ady * 1.05) {
        mode = 'swipe';
      } else if (onBox && ady > adx * 1.35) {
        mode = 'scroll';
        return;
      } else {
        return;
      }
    }
    if (mode === 'swipe') {
      if (e && e.cancelable) e.preventDefault();
      applyDragVisual(dx);
    }
  };

  const finish = (kind, cancelled) => {
    if (src !== kind || mode === 'idle') return;
    const wasSwipe = mode === 'swipe';
    const dx = lastX - sx, dy = lastY - sy;
    const adx = Math.abs(dx), ady = Math.abs(dy);
    const dt = Date.now() - st;
    const wasBox = onBox, wasFocused = boxWasFocused;
    mode = 'idle'; src = ''; pid = null;
    clearDragVisual();
    if (!wasSwipe) return;
    const okDist = adx >= COMMIT_DX || (!cancelled && adx >= FLICK_DX && dt <= FLICK_MS);
    if (!cancelled && (okDist || adx >= 16)) talkSwipeSuppressClickUntil = Date.now() + 450;
    if (wasBox && !wasFocused) {
      const tb = $('talkbox');
      if (tb && document.activeElement === tb) tb.blur();
    }
    if (okDist && adx > ady * 1.05 && dt <= 1400) {
      stepCarPane(dx < 0 ? 1 : -1);
    }
  };

  // Capture-phase click suppressor so a swipe across SEND, End car, AUQ keys, or ‹/› never also fires click.
  app.addEventListener('click', (e) => {
    if (Date.now() < talkSwipeSuppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  // Touch path (primary on iPhone Safari + Standalone PWA)
  app.addEventListener('touchstart', (e) => {
    lastTouchAt = Date.now();
    if (!e.touches || e.touches.length !== 1) { mode = 'idle'; clearDragVisual(); return; }
    begin('touch', e.touches[0].clientX, e.touches[0].clientY, e.target, null);
  }, { passive: true });
  app.addEventListener('touchmove', (e) => {
    if (src !== 'touch' || !e.touches || e.touches.length !== 1) return;
    move('touch', e.touches[0].clientX, e.touches[0].clientY, e);
  }, { passive: false });
  app.addEventListener('touchend', (e) => {
    lastTouchAt = Date.now();
    if (src === 'touch' && e.changedTouches && e.changedTouches[0]) {
      lastX = e.changedTouches[0].clientX;
      lastY = e.changedTouches[0].clientY;
    }
    finish('touch', false);
  }, { passive: true });
  app.addEventListener('touchcancel', () => {
    finish('touch', true);
  }, { passive: true });

  // Non-touch pointer fallback (desktop browsers / trackpad / automated verification)
  app.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch' || !e.isPrimary || e.button !== 0 || Date.now() - lastTouchAt < 600) return;
    begin('pointer', e.clientX, e.clientY, e.target, e.pointerId);
  });
  app.addEventListener('pointermove', (e) => {
    if (src !== 'pointer' || e.pointerId !== pid) return;
    move('pointer', e.clientX, e.clientY, e);
  });
  app.addEventListener('pointerup', (e) => {
    if (src !== 'pointer' || e.pointerId !== pid) return;
    lastX = e.clientX; lastY = e.clientY;
    finish('pointer', false);
  });
  app.addEventListener('pointercancel', (e) => {
    if (src !== 'pointer' || e.pointerId !== pid) return;
    finish('pointer', true);
  });
})();
async function sendTalkKey(key, btnEl) {
  const car = S.q && S.q.car;
  if (!car || !car.active || car.screen === 'core' || !car.pane || S.talkSending || S.talkKeyBusy || S.talkStepBusy || S.talkScreenBusy) return;
  const host = car.host || localHost();
  const pane = car.pane;
  const sendGen = carGen;
  S.talkKeyBusy = true;
  updateTalkChrome();
  try {
    const plan = await post('api/send/prepare', { host, pane, kind: 'keys', keys: [key], from_talk: true });
    const nowCar = S.q && S.q.car;
    if (carGen !== sendGen || !nowCar || !nowCar.active || nowCar.screen === 'core' || nowCar.pane !== pane) {
      notify('Car target changed; key press cancelled.', true);
      return;
    }
    plan.kind = plan.kind || 'keys';
    // Safety floor: if Enter lands on an approval or risky command, open the confirm sheet instead of 1-tapping.
    if (plan.approves || plan.risk) {
      S.talkKeyBusy = false;
      updateTalkChrome();
      showPlan(plan);
      return;
    }
    await post('api/send/commit', { nonce: plan.nonce });
    if (btnEl) {
      btnEl.classList.add('ok');
      setTimeout(() => btnEl.classList.remove('ok'), 260);
    }
    if (key === 'enter' || key === 'esc') {
      setTimeout(() => { pollCarStatus(); fetchQueue(true); }, 350);
    }
  } catch (e) {
    notify(e.message, true);
  } finally {
    S.talkKeyBusy = false;
    updateTalkChrome();
  }
}
async function sendTalk() {
  const car = S.q && S.q.car;
  if (isCodexView(car)) return;
  if (!car || !car.active || S.talkSending || S.talkKeyBusy || S.talkStepBusy || S.talkScreenBusy) return;
  const isCore = car.screen === 'core';
  if (!isCore && !car.pane) return;
  const text = S.talkDraft.trim();
  const draft = talkDrafts.get(talkTarget);
  if (!draft || draft.key !== (isCore ? 'core' : (car.host || localHost()) + '|' + car.pane)) {
    notify('Check the selected tab and enter a message.', true);
    return;
  }
  if (text.length > 4000) { notify('Shorten the message to 4000 characters or fewer.', true); return; }
  if (!text) { notify('Dictate or type a message first.', true); return; }
  const sendGen = carGen;
  if (isCore) {
    const coreLbl = car.screen_label || 'Core';
    S.talkSending = true;
    S.lastText = text;
    updateTalkChrome();
    try {
      await post('api/car/core-command', { text, active_panel: car.core_view || '' });
      finishTalkDraft(draft, coreLbl);
    } catch (e) {
      notify(e.message, true);
    } finally {
      S.talkSending = false;
      updateTalkChrome();
    }
    return;
  }
  const host = car.host || localHost();
  const pane = car.pane;
  const tab = car.tabs?.find(t => t.pane === pane);
  const lbl = (car.label || pane) + (tab ? ' · ' + tab.label : '');
  S.talkSending = true;
  S.lastText = text;
  updateTalkChrome();
  try {
    const plan = await post('api/send/prepare', { host, pane, kind: 'text', text, from_talk: true });
    const nowCar = S.q && S.q.car;
    if (carGen !== sendGen || !nowCar || !nowCar.active || nowCar.screen === 'core' || nowCar.pane !== pane) {
      notify('Car target changed while sending. Check the target and tap SEND again.', true);
      return;
    }
    plan.kind = plan.kind || 'text';
    plan.from_talk = true;
    plan.talkDraft = draft;
    plan.talk_label = lbl;
    // Safety floor: never 1-tap an approval or risky command. Normal prompts commit straight away.
    if (plan.approves || plan.risk) {
      S.talkSending = false;
      updateTalkChrome();
      showPlan(plan);
      return;
    }
    await post('api/send/commit', { nonce: plan.nonce });
    noteSlashUse(host, text);
    finishTalkDraft(draft, lbl);
    fetchQueue(true);
  } catch (e) {
    if (SKIPPABLE.indexOf(e.code) >= 0) {
      openSkipSheet(text, { host, pane }, { from_talk: true, talk_label: lbl, talkDraft: draft });
    } else {
      notify(e.message, true);
    }
  } finally {
    S.talkSending = false;
    updateTalkChrome();
  }
}
async function toggleCarScreenMode(view) {
  const car = S.q && S.q.car;
  if (!car || !car.active || S.talkSending || S.talkKeyBusy || S.talkStepBusy || S.talkScreenBusy) return;
  const nextScreen = !view && car.screen === 'core' ? 'panes' : 'core';
  S.talkScreenBusy = true;
  const g = ++carGen;
  updateTalkChrome();
  try {
    const r = await post('api/car/screen', { screen: nextScreen, view: nextScreen === 'core' ? (view || 'Home') : '' });
    if (g === carGen && S.q && r) { S.q.car = r; carGen += 1; }
    updateTalkChrome();
  } catch (e) {
    notify(e.message, true);
  } finally {
    S.talkScreenBusy = false;
    updateTalkChrome();
  }
}
function confirmEndCarSession() {
  const box = el('div');
  box.append(el('h3', null, 'End car screen session?'),
             el('div', 'sub', 'Signs out the Tesla browser immediately. You will need to scan or enter a new 4-letter code to reconnect it.'));
  const row = el('div', 'btns');
  row.append(btn('Cancel', '', closeSheet), btn('End car session', 'go appr', () => { closeSheet(); endCarSession(); }));
  box.append(row);
  openSheet(box);
}
function endCarSession() {
  const g = ++carGen;
  return post('api/car/end', {}).then((r) => {
    if (g === carGen && S.q && S.q.car) {
      S.q.car.active = false; S.q.car.car_online = false; S.q.car.expires = null;
      if (r && r.status) Object.assign(S.q.car, {
        active: !!r.status.active, car_online: !!r.status.car_online, expires: r.status.expires || null,
        pane: r.status.active_pane || null, label: r.status.active_label || null,
      });
      carGen += 1;
    }
    updateTalkChrome();
    if (S.tab === 'settings') paintMain();
    notify('Car session ended.', false);
    fetchQueue(true);
  }).catch((e) => notify(e.message, true));
}
let carPolling = false;
function pollCarStatus() {
  if (carPolling || S.talkStepBusy || S.talkScreenBusy || !S.dev || !S.q || !S.q.car || !S.q.car.enabled) return;
  carPolling = true;
  const g = carGen;
  api('api/car/status').then((c) => {
    const curRev = carRevOf(S.q?.car);
    if (g !== carGen || S.talkStepBusy || S.talkScreenBusy) return;
    const incRev = carRevOf(c);
    if (incRev >= 0 && curRev >= 0 && incRev < curRev) return;
    if (S.q && c) { carStatusSeq++; S.q.car = c; updateTalkChrome(); }
  }).catch(() => {}).finally(() => { carPolling = false; });
}
function openCarApprove(id) {
  if (!id || !/^[0-9a-f]{32}$/.test(id)) { notify('That is not a valid car login code.', true); return; }
  const box = el('div');
  box.append(el('h3', null, 'Approve car screen?'));
  const sub = el('div', 'sub', 'Checking code with the host\u2026');
  const codeEl = el('div', 'carcode', '\u2022 \u2022 \u2022 \u2022');
  const note = el('div', 'sub', 'Unified car screen (Herdr panes + Core dashboard) for 24 hours. End it anytime from Talk or Settings.');
  const go = btn('Approve', 'go', () => {
    go.disabled = true; go.textContent = 'Approving\u2026';
    post('api/car/approve', { id }).then(() => {
      closeSheet();
      notify('Car screen approved for 24h.', false);
      fetchQueue(true).then(() => { if (S.q && S.q.car && S.q.car.enabled) switchTab('talk'); });
    }).catch((e) => {
      go.disabled = false; go.textContent = 'Approve';
      notify(e.message, true);
    });
  });
  go.disabled = true;
  const row = el('div', 'btns');
  row.append(btn('Cancel', '', closeSheet), go);
  box.append(sub, codeEl, note, row);
  openSheet(box);
  api('api/car/challenge?id=' + encodeURIComponent(id)).then((r) => {
    if (!r || !r.code) throw new Error('The car login code expired. Reload the car screen.');
    codeEl.textContent = String(r.code).split('').join(' ');
    sub.textContent = 'Confirm these 4 letters match the car screen before tapping Approve.';
    go.disabled = false;
  }).catch((e) => {
    codeEl.textContent = 'EXPIRED';
    sub.textContent = e.message || 'Could not load the car login code.';
    go.disabled = true;
  });
}
function checkCarApproveHash() {
  let hash = '';
  try { hash = decodeURIComponent(location.hash.slice(1)); } catch (e) { hash = ''; }
  const cm = /^car-approve=([0-9a-f]{32})$/.exec(hash);
  if (!cm) return false;
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
  if (!S.dev) { S.pendingCarApprove = cm[1]; return true; }
  openCarApprove(cm[1]);
  return true;
}
window.addEventListener('hashchange', checkCarApproveHash);

// ---------------------------------------------------------------------------
// 12. Keyboard: the on-screen keyboard shrinks the VISUAL viewport on iOS but not the layout
//     viewport, so the dock would sit underneath it. Follow visualViewport instead.
// ---------------------------------------------------------------------------
if (window.visualViewport) {
  const vv = window.visualViewport;
  const fit = () => {
    document.documentElement.style.setProperty('--vvh', vv.height + 'px');
    // WHY: media queries see the iOS layout viewport even with a keyboard open.
    document.body.classList.toggle('compact', vv.height < 650);
    document.body.classList.toggle('tight', vv.height < 420);
    document.body.classList.toggle('typing', innerHeight - vv.height > 100);
    document.documentElement.style.setProperty('--vvt', vv.offsetTop + 'px');
    window.scrollTo(0, 0);   // WHY: iOS pans the locked page to reveal a focused field; pan it back.
    if (S.stick && S.cur && !$('detail').hidden) { const t = $('tail'); if (t) t.scrollTop = t.scrollHeight; }
  };
  vv.addEventListener('resize', fit); vv.addEventListener('scroll', fit); fit();
}

// ---------------------------------------------------------------------------
// 13. Splash and boot
// ---------------------------------------------------------------------------
const splash = $('splash');
const t0 = performance.now();
const lastSplash = store.get('shepr.splash', 0);
const splashPref = prefs.get('splash');   // Settings > Splash screen: Full, Short or Off
const quick = splashPref === 'short' || REDUCED || Date.now() - lastSplash < 20 * 60 * 1000;   // seen it recently: keep it short
if (quick) splash.classList.add('quick');
store.set('shepr.splash', Date.now());
const sver = $('sver'); if (sver) sver.textContent = BUILD;
let splashGone = false;
if (splashPref === 'off') { splashGone = true; splash.remove(); }
function hideSplash(force) {
  if (splashGone) return;
  const min = force ? 0 : quick ? 650 : 4000;   // the full one finishes typing its tagline at about 3.1 s: hold a little past that, not long
  const wait = Math.max(0, min - (performance.now() - t0));
  splashGone = true;
  setTimeout(() => { splash.classList.add('out'); setTimeout(() => splash.remove(), 600); }, wait);
}
splash.addEventListener('pointerdown', () => { splashGone = false; hideSplash(true); });

document.addEventListener('visibilitychange', () => { if (!document.hidden && S.dev && $('pair').hidden) { checkNet(); fetchQueue(true); loadTail(); if (S.tab === 'talk') pollCarStatus(); } });
let queueTimer = null, tailTimer = null, carTimer = null;
function startPolls() {   // Settings > Refresh sets how often the queue and an open session are re-read
  clearInterval(queueTimer); clearInterval(tailTimer); clearInterval(carTimer);
  const [qms, tms] = REFRESH_MS[prefs.get('refresh')];
  if (qms) queueTimer = setInterval(() => { if (!document.hidden && !S.sheetOpen && S.dev && $('pair').hidden) fetchQueue(false); }, qms);
  if (tms) tailTimer = setInterval(() => { if (S.cur && !S.sheetOpen && !document.hidden && S.dev && $('pair').hidden) loadTail(); }, tms);
  carTimer = setInterval(() => { if (S.tab === 'talk' && !document.hidden && !S.sheetOpen && S.dev && $('pair').hidden) pollCarStatus(); }, 2000);
}
startPolls();

async function boot() {
  buildTabs();
  try { await syncClock(); } catch (e) { setOnline(false); }
  try { S.dev = await loadDevice(); } catch (e) { S.dev = null; }
  if (!S.dev && S.hello && S.hello.can_rebind) {
    await tryAutoRebind();
  }
  let hash = '';
  try { hash = decodeURIComponent(location.hash.slice(1)); } catch (e) { hash = ''; }
  const pm = /^shepr-pair=([A-Za-z0-9-]+)$/.exec(hash);
  const cm = /^car-approve=([0-9a-f]{32})$/.exec(hash);
  if (pm) {
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
    showPair(null, pm[1]);
  } else if (!S.dev) {
    if (cm) { S.pendingCarApprove = cm[1]; try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ } }
    showPair(S.hello ? null : 'Cannot reach the host. Is Tailscale on?');
  } else {
    if (S.hello) await fetchQueue(true); else { fetchQueue(true); paintMain(); }   // host unreachable: show that now, keep trying behind it
    if (cm) {
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
      openCarApprove(cm[1]);
    } else {
      // A link like #gus/w4E:p1 opens that session directly (or its workspace's published main pane), only when reachable.
      const m = hash.match(/^(.+)\/(w[0-9A-Za-z]+:p[0-9A-Za-z]+)$/);
      if (m && S.hello) {
        const hit = publishedPane(m[1], m[2]);
        if (!S.q || S.q.cached || hit) openDetail(m[1], hit ? hit.pane : m[2], 'all');
        else try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
      }
    }
  }
  hideSplash(false);
}
boot();
window.shepr = { openBurn, ACT, BURN, isQuiet, fmtTok, awayWords, checkAway, noteLook, openActivity, openChanges, burnCard, fetchBurn, loadActivity, safeRender, S, ping, fetchQueue, standalone, signHeaders, renderBlocks, appIsStale, BUILD, liveCut, syncHistory, prepareUpload, loadLedger, fmtDur, paceLive, budgetVerdict, drafts, prefs, PREFS, currentModel, seenStore, workedStore, idleDoneStore, isSeen, isUnseenFinish, isCommand, isActiveProject, standbyOrdered, partitionProjects, observeQueue, finished, finishedSeen, paintMain, paintHostbar, budgetGuidance, hostRow, paintTailAge, subCard, switchTab, api, openAsleep, openNewProject, openCarApprove, endCarSession, sendTalk, sendTalkKey, stepCarPane, pollCarStatus };
