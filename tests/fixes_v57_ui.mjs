// Regression suite for v57 web PWA, service worker, and CSS fixes (WEB-01..WEB-16).
// Starts its OWN isolated server on port 8750 with a fake tmux ssh stub and empty herdr socket.
// Run: node tests/fixes_v57_ui.mjs
import { createRequire } from 'module';
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const pw = [process.env.PW_PATH, (process.env.HOME || '') + '/.local/share/mise/installs/npm-playwright/latest/node_modules/', '/usr/local/lib/node_modules/', '/usr/lib/node_modules/']
  .filter(Boolean).map((d) => { try { return createRequire(d)('playwright'); } catch { return null; } }).find(Boolean);
if (!pw) { console.error('playwright not found: npm i -g playwright, or set PW_PATH to its node_modules directory'); process.exit(1); }
const { chromium, devices } = pw;

const PORT = 8750, BASE = `http://localhost:${PORT}`;
const here = new URL('.', import.meta.url).pathname;
const SERVER = path.join(here, '..', 'server.py');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'shepr-v57-ui-'));
const FAKE = path.join(TMP, 'fake'), STATE = path.join(TMP, 'state');
fs.mkdirSync(FAKE); fs.mkdirSync(STATE, { mode: 0o700 });
const NOW = Math.floor(Date.now() / 1000);
fs.writeFileSync(path.join(FAKE, 'state.json'), JSON.stringify({ now: NOW, fail: null, sessions: { work: { windows: [
  { id: 1, name: 'main', activity: NOW - 2, panes: [{ id: 1, path: '/srv/app', cmd: 'node', text: 'tmux pane line\n' }] }] } } }));
fs.writeFileSync(path.join(STATE, 'tmux_hosts.json'), JSON.stringify({ hosts: [{ id: 'lab', target: 'labbox', sessions: ['work'] }] }), { mode: 0o600 });

const ENV = { ...process.env, SHEPR_STATE: STATE, SHEPR_URL: BASE, SHEPR_SSH: path.join(here, 'fake_tmux_ssh.py'), FAKE_TMUX_DIR: FAKE,
              SHEPR_LOCAL_ONLY: '1', SHEPR_LABEL: 'hub', SHEPR_POLL: '60', SHEPR_WATCH: '0', SHEPR_USAGE: '0', SHEPR_AUTOADD: '',
              SHEPR_SCAN_NETS: '', HERDR_SOCKET_PATH: path.join(TMP, 'no-herdr.sock') };
const srv = spawn('python3', [SERVER, String(PORT)], { env: ENV, stdio: ['ignore', 'ignore', 'pipe'] });
let srvErr = ''; srv.stderr.on('data', (d) => { srvErr += d; });
const ok = [], errs = [];
const check = (name, cond) => { ok.push([name, !!cond]); console.log((cond ? 'PASS ' : 'FAIL ') + name); };
const finish = async (browser) => {
  if (browser) await browser.close().catch(() => {});
  srv.kill();
  fs.rmSync(TMP, { recursive: true, force: true });
  const failed = ok.filter((x) => !x[1]);
  if (errs.length) console.log(errs.join('\n'));
  console.log(failed.length ? `\n${failed.length} FAILED` : '\nALL PASSED');
  process.exit(failed.length ? 1 : 0);
};
for (let i = 0; ; i++) {
  try { if ((await fetch(BASE + '/ping')).ok) break; } catch { /* starting */ }
  if (i > 60) { console.log('server did not start:\n' + srvErr); await finish(); }
  await new Promise((r) => setTimeout(r, 250));
}

const code = JSON.parse(execFileSync('python3', [SERVER, 'pair', '--no-wait', '--json'], { env: ENV, encoding: 'utf8' })).code;
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox','--disable-gpu'] });

try {
  // ---- WEB-09: malformed hash #%E0%A4%A boots cleanly with zero pageerror
  const ctx = await browser.newContext({ ...devices['iPhone 14'], serviceWorkers: 'allow' });
  await ctx.addInitScript(() => { try { localStorage.setItem('shepr.splash', String(Date.now())); } catch (e) {} });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  await page.goto(BASE + '/#%E0%A4%A');
  await page.waitForSelector('#pair:not([hidden])', { timeout: 15000 });
  check('WEB-09: malformed percent-encoded hash boots cleanly without pageerror', errs.length === 0);

  // ---- WEB-13: cancelling QR scanner before getUserMedia resolves stops late-arriving camera tracks
  const tracksStopped = await page.evaluate(async () => {
    let stopped = 0;
    let resolveGUM;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: () => new Promise((res) => {
          resolveGUM = () => res({ getTracks: () => [{ stop: () => { stopped += 1; } }] });
        }),
      },
    });
    document.getElementById('pscan').click();
    await new Promise((r) => setTimeout(r, 30));
    document.getElementById('pstop').click();
    resolveGUM();
    await new Promise((r) => setTimeout(r, 50));
    return stopped;
  });
  check('WEB-13: late getUserMedia after Stop immediately stops camera tracks', tracksStopped === 1);

  // Pair the browser
  await page.click('#pcode'); await page.fill('#pcodein', code.toLowerCase().replace(/-/g, '')); await page.fill('#pname', 'v57Test'); await page.click('#pgo');
  await page.waitForSelector('#pdone:not([hidden])', { timeout: 15000 });
  await page.waitForFunction(() => window.shepr && window.shepr.S.q && /^v\d+$/.test(window.shepr.BUILD), null, { timeout: 20000 });
  await page.waitForSelector('#splash', { state: 'detached', timeout: 12000 }).catch(() => {});

  // ---- WEB-03 & WEB-04: SW normalizes /api/queue?fresh=1 cache and does not serve index.html for failed non-navigate assets
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) {
      await navigator.serviceWorker.ready;
      const regs = await navigator.serviceWorker.getRegistrations();
      if (regs.length && !navigator.serviceWorker.controller) await new Promise((r) => setTimeout(r, 400));
    }
  });
  await page.reload();
  await page.waitForFunction(() => window.shepr && window.shepr.S.q, null, { timeout: 20000 });
  const swRes = await page.evaluate(async () => {
    const keys = await caches.keys();
    const cname = 'shepr-' + window.shepr.BUILD;
    const hasCur = keys.includes(cname);
    const c = hasCur ? await caches.open(cname) : null;
    const hit = c ? await c.match('/api/queue') : null;
    return { hasCur, hasNormalizedQueue: !!hit };
  });
  check('WEB-03: sw.js caches /api/queue?fresh=1 under normalized /api/queue key', swRes.hasCur && swRes.hasNormalizedQueue);
  await ctx.setOffline(true);
  const offlineRes = await page.evaluate(async () => {
    const q = await fetch('/api/queue').then((r) => r.json()).catch(() => null);
    let assetRejected = false, assetHtml = false;
    try {
      const r = await fetch('/vendor/jsQR.js');
      const t = await r.text();
      assetHtml = /<!doctype html/i.test(t);
    } catch { assetRejected = true; }
    return { cached: !!(q && q.cached), assetRejected, assetHtml };
  });
  await ctx.setOffline(false);
  check('WEB-03: offline /api/queue hits normalized cache and marks cached=true', offlineRes.cached);
  check('WEB-04: offline uncached script asset fails instead of returning index.html', offlineRes.assetRejected && !offlineRes.assetHtml);

  // ---- WEB-01: rapid session switch clears dock & loads new session; tmux pane keeps compose hidden on /api/pane error
  await page.route('**/api/pane*', async (route) => {
    const u = new URL(route.request().url());
    const pane = u.searchParams.get('pane');
    if (u.searchParams.get('host') === 'lab') {
      return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'error', message: 'ssh down' }) });
    }
    if (pane === 'w1:p1') {
      await new Promise((r) => setTimeout(r, 400));
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        text: 'pane A text\nOpus 5.5 · high\n❯ 1. Yes\n  2. No\n',
        agent: { host: 'hub', pane: 'w1:p1', status: 'blocked', agent: 'claude', seq: 1 },
        menu: { current: 1, cur_idx: 0, multi: false, options: [{ n: 1, label: 'Yes', approves: true, checked: null, free: false }, { n: 2, label: 'No', approves: false, checked: null, free: false }] },
      }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      text: 'pane B text\nSonnet 5.5 · medium\n',
      agent: { host: 'hub', pane: 'w2:p1', status: 'done', agent: 'claude', seq: 2 },
      menu: null,
    }) });
  });
  await page.route('**/api/history*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ source: 'pane', text: '' }) }));
  await page.evaluate(() => {
    const S = window.shepr.S;
    S.q.hosts = [
      { id: 'hub', kind: 'local', status: 'ok', counts: { blocked: 1, done: 1 } },
      { id: 'lab', kind: 'tmux', status: 'ok', counts: { working: 1 } },
    ];
    S.q.agents = [
      { host: 'hub', pane: 'w1:p1', status: 'blocked', agent: 'claude', wlabel: 'projA', project: 'projA', seq: 1 },
      { host: 'hub', pane: 'w2:p1', status: 'done', agent: 'claude', wlabel: 'projB', project: 'projB', seq: 2 },
      { host: 'lab', pane: 'w1:p1', status: 'working', agent: 'tmux', readonly: true, wlabel: 'work', project: 'work', seq: 3 },
    ];
    window.shepr.paintMain();
  });
  // Click projA (slow 400ms), immediately click next to projB before projA resolves
  await page.click('.item[data-key="hub|w1:p1"]');
  await page.waitForSelector('#detail:not([hidden])');
  await page.click('#dnext');
  await page.waitForFunction(() => /pane B text/.test(document.getElementById('tail').textContent), null, { timeout: 5000 });
  await page.waitForTimeout(450);   // wait past projA's slow response to verify it does NOT overwrite projB
  const afterSwitch = await page.evaluate(() => ({
    tail: document.getElementById('tail').textContent,
    optsHidden: document.getElementById('optrow').hidden,
    model: window.shepr.currentModel(),
  }));
  check('WEB-01: rapid session switch loads new session and ignores slow previous response', /pane B text/.test(afterSwitch.tail) && afterSwitch.optsHidden);
  check('WEB-06: currentModel() detects Sonnet·medium from S.tailText', afterSwitch.model && afterSwitch.model.model === 'sonnet' && afterSwitch.model.effort === 'medium');

  const footer = {text:'Session output\n▸ ~/project │ ● Ready │ GPT-6 · high │ ctx ■□□ 33%\nWorkspace │ hooks 4/4 │ weekly 85% left',
    agent:{host:'hub',pane:'w2:p1',agent:'codex',status:'idle',title:'Example',cwd:'/project'}};
  const footerRoute = route => route.fulfill({json:footer});
  await page.route('**/api/pane*', footerRoute);
  const refreshStatus = async expected => {
    await page.evaluate(()=>document.querySelector('#drefresh').click());
    await page.waitForFunction(t=>document.querySelector('#dsub').textContent.includes(t),expected,{timeout:5000});
  };
  await refreshStatus('33%');
  check('Codex footer moves into the statusline', (await page.textContent('#dsub')).includes('GPT-6') &&
    (await page.textContent('#live')).includes('Session output') && !(await page.textContent('#live')).includes('hooks'));
  if (process.env.SHEPR_SHOTS) await page.screenshot({path:path.join(process.env.SHEPR_SHOTS,'session-status.png'),scale:'css'});
  await page.click('#dstate');
  check('Session status includes the current pane and quota', (await page.textContent('.session-fields')).includes('weekly 85% left') &&
    (await page.textContent('.session-fields')).includes('w2:p1'));
  await page.click('#sheet .go');
  footer.agent.agent='agy';
  footer.text='Reply\n● Ready │ Gemini Neon │ ctx 47%\n▸ ~/project │ hooks 3/3';
  await refreshStatus('47%');
  check('Antigravity refresh replaces Codex fields', (await page.textContent('#dsub')).includes('Gemini') &&
    !(await page.textContent('#dsub')).includes('GPT-6'));
  footer.text='Reply\nStatus line timed out · /statusline';
  await refreshStatus('Antigravity');
  check('Missing footer keeps session identity and clears stale context', !(await page.textContent('#dsub')).includes('47%'));
  await page.unroute('**/api/pane*',footerRoute);
  // Phone questions must stay usable even when the keyboard takes most of the screen.
  const menu = {question:'Which changes should we include in the release?', multi:true, current:1,
    action:{label:'Submit'}, options:[
      {n:1,label:'Keep the current layout', detail:'Retain the existing navigation and spacing.',checked:false},
      {n:2,label:'Update the question viewer', detail:'Show the full question and every answer.',checked:true},
      {n:3,label:'Type something',free:true,checked:false}]};
  const questionRoute = route => route.fulfill({json:{text:'terminal context',menu,
    agent:{host:'hub',pane:'w1:p1',agent:'claude',status:'blocked',seq:4}}});
  await page.route('**/api/pane*', questionRoute);
  await page.click('#dprev');
  await page.waitForSelector('#optrow .tog');
  for (const [width,height] of [[440,540],[320,568],[320,315]]) {
    await page.setViewportSize({width,height});
    await page.waitForTimeout(350);
    const fits = await page.evaluate(() => {
      const onScreen = id => { const r=document.querySelector(id).getBoundingClientRect();
        return r.height>0 && r.top>=0 && r.right<=innerWidth+1 && r.bottom<=innerHeight+1; };
      const list=document.querySelector('#asklist');
      return onScreen('#dsub') && onScreen('#dstate') && onScreen('#asktitle') && onScreen('#asktoggle') && onScreen('#askfoot button') &&
        list.clientHeight>65 && list.scrollWidth<=list.clientWidth && document.documentElement.scrollHeight<=innerHeight+1;
    });
    check('Question, terminal switch and review fit '+width+'x'+height, fits);
    if (process.env.SHEPR_SHOTS) await page.screenshot({path:path.join(process.env.SHEPR_SHOTS,'ask-'+height+'.png'),scale:'css'});
  }
  await page.click('#optrow .tog');
  check('Checks stay local until review',await page.locator('#optrow [aria-pressed=true]').count()===2 && await page.isHidden('#sheet'));
  await page.click('#optrow .free');
  await page.fill('#typebox','A new answer');
  await page.waitForTimeout(420);
  check('Writing a custom answer keeps Done visible', await page.$eval('#sheet .go',b=>b.getBoundingClientRect().bottom<=innerHeight+1));
  if (process.env.SHEPR_SHOTS) await page.screenshot({path:path.join(process.env.SHEPR_SHOTS,'typing.png'),scale:'css'});
  await page.click('#sheet .go');
  await page.click('#asktoggle');
  await page.fill('#msg','Keep my draft');
  check('Question still reachable with keyboard and draft',await page.isVisible('#asktoggle'));
  await page.click('#asktoggle');
  check('Switching views preserves ticks, custom words and draft', await page.locator('#optrow .on').count()===3 &&
    (await page.textContent('#optrow')).includes('A new answer') && await page.inputValue('#msg')==='Keep my draft');
  const requests = [];
  await page.route('**/api/send/prepare',route=>{
    const body = route.request().postDataJSON();
    requests.push(body);
    return route.fulfill({json:{target:body,lines:[{k:'Question',v:menu.question}]}});
  });
  Object.assign(menu,{question:'Which build?',multi:false,pending:true,revision:'queued',options:[]});
  await page.evaluate(()=>document.querySelector('#drefresh').click());
  await page.click('#askfoot .askprimary');
  await page.waitForSelector('#sheet .go');
  check('Opening only previews the shortcut',requests.length===1 && requests[0].keys.join()==='shift+left' && requests[0].revision==='queued');
  await page.click('#sheet .btns button:first-child');
  Object.assign(menu,{pending:false,revision:'focused',options:[{n:1,label:'Current build'},{n:2,label:'Other',free:true}]});
  await page.evaluate(()=>document.querySelector('#drefresh').click());
  await page.click('#optrow .free');
  await page.fill('#typebox','Previous version');
  await page.click('#sheet .go');
  await page.waitForSelector('.plan-review');
  check('Custom answer gets a separate review on the focused revision',requests.length===2 &&
    requests[1].option===2 && requests[1].revision==='focused' && requests[1].text==='Previous version');
  await page.click('#sheet .btns button:first-child');
  await page.unroute('**/api/send/prepare');
  await page.setViewportSize({width:390,height:844});
  await page.unroute('**/api/pane*', questionRoute);
  await page.click('#dnext');
  await page.waitForSelector('#askpanel',{state:'hidden'});

  // Switch to read-only tmux pane whose /api/pane returns 502: compose MUST stay hidden
  await page.click('#dnext');
  await page.waitForFunction(() => /ssh down/.test(document.getElementById('tail').textContent), null, { timeout: 5000 });
  const tmuxComposeHidden = await page.evaluate(() => document.getElementById('compose').hidden && document.getElementById('optrow').hidden && document.getElementById('keyrow').hidden);
  check('WEB-01: read-only tmux pane keeps compose/opts/keys hidden even after /api/pane error', tmuxComposeHidden);

  // ---- WEB-14: .navrow #dtime visible alongside Sonnet·medium + #dchanges at 390px, and Settings tabs fit 320px
  await page.click('#dprev');
  await page.waitForFunction(() => /pane B text/.test(document.getElementById('tail').textContent), null, { timeout: 5000 });
  const navFit = await page.evaluate(() => {
    const dt = document.getElementById('dtime').getBoundingClientRect();
    const nr = document.querySelector('.navrow').getBoundingClientRect();
    return { dtW: dt.width, overflow: document.querySelector('.navrow').scrollWidth > nr.width + 1 };
  });
  check('WEB-14: #dtime remains visible (>= 30px) in .navrow with model chip + changes button', navFit.dtW >= 30 && !navFit.overflow);

  // ---- WEB-02: Attach sheet cancel via #shade revokes URL and aborts in-flight upload; WEB-07 toast above sheet
  let uploadResolve;
  await page.route('**/api/upload*', async (route) => {
    await new Promise((res) => { uploadResolve = res; });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, path: '/tmp/late.png' }) });
  });
  const attCheck = await page.evaluate(async () => {
    let revoked = 0;
    const origRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (u) => { revoked += 1; return origRevoke.call(URL, u); };
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])], 'shot.png', { type: 'image/png' }));
    const fp = document.getElementById('filepick');
    fp.files = dt.files;
    fp.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 60));
    // Start upload, verify .at-x disabled, then dismiss via #shade
    document.getElementById('at-go').click();
    await new Promise((r) => setTimeout(r, 60));
    const rmDisabled = document.querySelector('.at-x')?.disabled;
    document.getElementById('shade').click();
    await new Promise((r) => setTimeout(r, 40));
    URL.revokeObjectURL = origRevoke;
    return { revoked, rmDisabled };
  });
  if (uploadResolve) uploadResolve();
  await page.waitForTimeout(100);
  const msgAfterCancel = await page.inputValue('#msg');
  check('WEB-02: attach disables remove during upload, #shade revokes ObjectURL and cancels late upload', attCheck.rmDisabled && attCheck.revoked >= 1 && msgAfterCancel === '');

  // WEB-07: toast triggered while a sheet is open inside detail uses #gtoast (visible above sheet)
  await page.unroute('**/api/upload*');
  await page.route('**/api/upload*', (r) => r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'bad_type', message: 'toast above sheet' }) }));
  await page.evaluate(async () => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])], 'shot2.png', { type: 'image/png' }));
    const fp = document.getElementById('filepick');
    fp.files = dt.files;
    fp.dispatchEvent(new Event('change'));
  });
  await page.waitForSelector('#at-go');
  await page.click('#at-go');
  await page.waitForTimeout(180);
  const gtoastVisible = await page.evaluate(() => {
    const g = document.getElementById('gtoast');
    return !!(g && !g.hidden && /toast above sheet/.test(g.textContent) && window.shepr.S.sheetOpen);
  });
  check('WEB-07: notify() while sheet is open shows #gtoast above the sheet', gtoastVisible);
  await page.click('#shade', { position: { x: 10, y: 10 } });
  await page.click('#dback');

  // ---- WEB-05 & WEB-10: New project omits tmux host, Existing folder works when S.hello === null
  await page.route('**/api/folders*', (r) => {
    const u = new URL(r.request().url());
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ host: u.searchParams.get('host'), base: '~/Projects', open: 0, items: [] }) });
  });
  const npCheck = await page.evaluate(async () => {
    const S = window.shepr.S;
    const savedHello = S.hello;
    S.hello = null;
    S.q.host = 'hub';
    S.q.hosts = [
      { id: 'hub', kind: 'local', status: 'ok', counts: {} },
      { id: 'vic', kind: 'remote', status: 'ok', counts: {} },
      { id: 'lab', kind: 'tmux', status: 'ok', counts: {} },
    ];
    localStorage.setItem('shepr.newtab', JSON.stringify('new'));
    window.shepr.openNewProject();
    await new Promise((r) => setTimeout(r, 80));
    const opts = [...document.querySelectorAll('#np-host option')].map((o) => o.value);
    document.querySelector('#np-tabs [data-tab=existing]').click();
    await new Promise((r) => setTimeout(r, 120));
    const exText = document.getElementById('ex-count')?.textContent || '';
    document.getElementById('shade').click();
    S.hello = savedHello;
    return { opts, exText };
  });
  check('WEB-10: New project host selector omits read-only tmux hosts', npCheck.opts.join(',') === 'hub,vic');
  check('WEB-05: Existing folder falls back to S.q.host when S.hello is null', /0 folders/.test(npCheck.exText));

  // ---- WEB-11: fetchBurn(true) supersedes slow span request cleanly
  await page.route('**/api/burn*', async (route) => {
    const sp = new URL(route.request().url()).searchParams.get('span');
    if (sp === '1h') await new Promise((r) => setTimeout(r, 350));
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      available: true, ready: true, span: sp, span_s: 3600, host: 'hub', rows: [], sessions: 0, replies: 0, out: 0, ctx: 0, series: [], models: {}, now: NOW,
    }) });
  });
  const burnSpan = await page.evaluate(async () => {
    window.shepr.BURN.span = '1h';
    window.shepr.fetchBurn(true);
    await new Promise((r) => setTimeout(r, 40));
    window.shepr.BURN.span = '24h';
    window.shepr.fetchBurn(true);
    await new Promise((r) => setTimeout(r, 450));
    return window.shepr.BURN.data && window.shepr.BURN.data.span;
  });
  check('WEB-11: rapid fetchBurn span switch supersedes slow earlier request', burnSpan === '24h');

  // ---- WEB-15: catchUpCard with note-only risk (risk: 1, risk_danger: 0) renders a chip
  const cuChips = await page.evaluate(() => {
    window.shepr.S.tab = 'waiting';
    window.shepr.S.catchUp = { since: 1, away: 1800000, summary: { risk: 1, risk_danger: 0, done: 0, blocked: 0, answered: 0, quiet: 0, stopped: 0, host_down: 0 } };
    window.shepr.paintMain();
    const chips = [...document.querySelectorAll('.cchips .cchip')].map((c) => c.textContent);
    window.shepr.S.catchUp = null;
    return chips;
  });
  check('WEB-15: catchUpCard shows flagged command chip when only note-level risk occurred', cuChips.includes('1 flagged command'));

  // ---- WEB-14 narrow 320px checks: Settings #setseg fits with no horizontal overflow
  await page.setViewportSize({ width: 320, height: 568 });
  await page.evaluate(() => window.shepr.switchTab('settings'));
  await page.waitForSelector('#setseg');
  const setFit = await page.evaluate(() => {
    const s = document.getElementById('setseg');
    return { overflow: s.scrollWidth > s.clientWidth + 1, pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1 };
  });
  check('WEB-14: Settings tab bar fits 320px width with zero horizontal overflow', !setFit.overflow && !setFit.pageOverflow);

  // ---- v63 Talk swipe: real iPhone touch swipes across textarea, SEND button, header, touchcancel, rapid queue, & pollCarStatus race
  await page.setViewportSize({ width: 390, height: 844 });
  const panes = [
    { pane: 'w1:p1', label: 'Shepr', project: 'shepr' },
    { pane: 'w2:p1', label: 'Alpha', project: 'alpha' },
    { pane: 'w3:p1', label: 'Beta', project: 'beta' },
    { pane: 'w4:p1', label: 'Gamma', project: 'gamma' },
  ];
  let carIdx = 0;
  let selectDelayMs = 0;
  let sendPrepareCount = 0;
  const selectDirs = [];
  let carMode = {};
  const makeCar = (idx) => ({
    enabled: true, relay_connected: true, active: true, car_online: true, expires: Date.now() + 3600000,
    pane: panes[idx].pane, label: panes[idx].label, project: panes[idx].project, status: 'idle',
    host: 'hub', count: panes.length, needs_input: false, multi: false, question: null, ...carMode,
  });
  await page.route('**/api/car/select', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    selectDirs.push(body.dir);
    if (selectDelayMs) await new Promise((r) => setTimeout(r, selectDelayMs));
    carIdx = (carIdx + (body.dir === -1 ? -1 : 1) + panes.length) % panes.length;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeCar(carIdx)) });
  });
  let statusDelayMs = 0;
  await page.route('**/api/car/status', async (route) => {
    const snap = makeCar(carIdx);
    if (statusDelayMs) await new Promise((r) => setTimeout(r, statusDelayMs));
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(snap) });
  });
  await page.route('**/api/send/prepare', async (route) => {
    sendPrepareCount += 1;
    return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'unexpected_send', message: 'should not send on swipe' }) });
  });

  await page.evaluate((initialCar) => {
    window.shepr.S.q.car = initialCar;
    window.shepr.switchTab('talk');
  }, makeCar(0));
  await page.waitForSelector('#talkbox');
  await page.waitForSelector('#talksend');

  const dispatchTouchSwipe = async (selector, dx, dy = 4, opts = {}) => {
    return page.evaluate(({ selector, dx, dy, cancel, withClick }) => {
      const target = document.querySelector(selector);
      const rect = target.getBoundingClientRect();
      const x0 = rect.left + rect.width * 0.5;
      const y0 = rect.top + rect.height * 0.5;
      const mkTouch = (x, y) => new Touch({ identifier: 1, target, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y });
      const fire = (type, x, y, cancelable = true) => {
        const t = mkTouch(x, y);
        const ev = new TouchEvent(type, {
          bubbles: true, cancelable,
          touches: (type === 'touchend' || type === 'touchcancel') ? [] : [t],
          targetTouches: (type === 'touchend' || type === 'touchcancel') ? [] : [t],
          changedTouches: [t],
        });
        target.dispatchEvent(ev);
        return ev.defaultPrevented;
      };
      fire('touchstart', x0, y0, false);
      let prevented = false;
      const steps = 6;
      for (let i = 1; i <= steps; i++) {
        if (fire('touchmove', x0 + (dx * i) / steps, y0 + (dy * i) / steps, true)) prevented = true;
      }
      fire(cancel ? 'touchcancel' : 'touchend', x0 + dx, y0 + dy, false);
      if (withClick) target.click();
      return { prevented, activeId: document.activeElement && document.activeElement.id };
    }, { selector, dx, dy, cancel: !!opts.cancel, withClick: !!opts.withClick });
  };

  // 1. Swipe left across <textarea id="talkbox"> -> advances Shepr -> Alpha, prevents default, does not focus textarea
  const rBox = await dispatchTouchSwipe('#talkbox', -110, 6);
  await page.waitForFunction(() => (document.querySelector('#talksend')?.textContent || '').includes('Alpha'), null, { timeout: 5000 });
  check('TALK-SWIPE-01: touch swipe left on #talkbox switches to Alpha with preventDefault and no keyboard focus',
        rBox.prevented && rBox.activeId !== 'talkbox' && carIdx === 1);

  // 2. Swipe right across <button id="talksend"> with drafted text + synthetic trailing click -> steps back to Shepr, ZERO send
  await page.evaluate(() => { window.shepr.S.talkDraft = 'draft msg'; document.getElementById('talkbox').value = 'draft msg'; });
  const rSend = await dispatchTouchSwipe('#talksend', 110, 5, { withClick: true });
  await page.waitForFunction(() => (document.querySelector('#talksend')?.textContent || '').includes('Shepr'), null, { timeout: 5000 });
  check('TALK-SWIPE-02: touch swipe right on #talksend switches back to Shepr and suppresses click/send',
        rSend.prevented && carIdx === 0 && sendPrepareCount === 0);

  // 3. Swipe left on top <header class="bar"> -> switches Shepr -> Alpha
  await dispatchTouchSwipe('header.bar', -95, 4);
  await page.waitForFunction(() => (document.querySelector('#talksend')?.textContent || '').includes('Alpha'), null, { timeout: 5000 });
  check('TALK-SWIPE-03: touch swipe left on top header bar switches project', carIdx === 1);

  // 4. iOS Safari touchcancel mid-swipe after 80px horizontal drag -> still commits switch Alpha -> Beta
  await dispatchTouchSwipe('#talkbox', -80, 4, { cancel: true });
  await page.waitForFunction(() => (document.querySelector('#talksend')?.textContent || '').includes('Beta'), null, { timeout: 5000 });
  check('TALK-SWIPE-04: touchcancel after horizontal drag still commits project switch', carIdx === 2);

  // 5. Rapid double-swipe while first select is in flight + stale pollCarStatus resolving late -> steps Beta -> Gamma -> Shepr
  selectDelayMs = 140;
  statusDelayMs = 260;
  await page.evaluate(() => window.shepr.pollCarStatus());
  await new Promise((r) => setTimeout(r, 20));
  await dispatchTouchSwipe('#talksend', -100, 3);
  await new Promise((r) => setTimeout(r, 30));
  await dispatchTouchSwipe('#talksend', -100, 3);
  await page.waitForFunction(() => (document.querySelector('#talksend')?.textContent || '').includes('Shepr'), null, { timeout: 5000 });
  await new Promise((r) => setTimeout(r, 300));
  const afterStalePoll = await page.evaluate(() => document.querySelector('#talksend')?.textContent || '');
  selectDelayMs = 0; statusDelayMs = 0;
  check('TALK-SWIPE-05: rapid double-swipe queues both steps and ignores stale pollCarStatus response',
        carIdx === 0 && afterStalePoll.includes('Shepr') && selectDirs.slice(-2).join(',') === '1,1');

  // 6. Vertical drag inside #talkbox does NOT trigger a project switch
  const beforeVert = selectDirs.length;
  const rVert = await dispatchTouchSwipe('#talkbox', 8, -110);
  await new Promise((r) => setTimeout(r, 80));
  check('TALK-SWIPE-06: vertical drag inside #talkbox scrolls normally without switching projects',
        !rVert.prevented && selectDirs.length === beforeVert);

  // 7. v64 auto-detect car screen switch (panes -> core -> panes) and route Talk send to /api/car/core-command
  let coreCmdPayloads = [];
  await page.route('**/api/car/core-command', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    coreCmdPayloads.push(body);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, accepted: true, status: 'thinking' }) });
  });
  carMode = {screen:'core', screen_label:'CoreDash', core_view:'Proxmox'};
  await page.evaluate(() => window.shepr.pollCarStatus());
  await page.waitForSelector('#talksend.core');
  const coreUi = await page.evaluate(() => ({
    stat: document.getElementById('talkstat')?.textContent || '',
    send: document.getElementById('talksend')?.textContent || '',
    hasCoreClass: document.getElementById('talksend')?.classList.contains('core'),
    prevHidden: document.getElementById('talkprev')?.hidden,
    placeholder: document.getElementById('talkbox')?.placeholder || '',
  }));
  check('TALK-CORE-01: Talk auto-switches UI to CoreDash when car.screen === core',
        coreUi.stat.includes('COREDASH') && coreUi.stat.includes('Proxmox')
        && coreUi.send.includes('SEND → CoreDash') && coreUi.hasCoreClass && coreUi.prevHidden
        && coreUi.placeholder.includes('CoreDash'));

  // Swiping while on Core must NOT call /api/car/select
  const beforeCoreSwipe = selectDirs.length;
  await dispatchTouchSwipe('#talksend', -110, 4);
  await new Promise((r) => setTimeout(r, 60));
  check('TALK-CORE-02: horizontal swipe is suppressed while car screen is in Core mode', selectDirs.length === beforeCoreSwipe);

  // Sending a command in Core mode routes to /api/car/core-command (never /api/send/prepare) and flashes checkmark
  await page.fill('#talkbox','Why is Proxmox yellow?');
  await page.click('#talksend');
  await page.waitForFunction(() => document.querySelector('#talksend').textContent.includes('✓ CoreDash'), null,
    {timeout:5000}).catch(async e => {
      console.error(coreCmdPayloads,errs,await page.evaluate(()=>[window.shepr.S.q.car,document.querySelector('#talksend').textContent,window.shepr.S.talkDraft]));
      throw e;
    });
  const boxCleared = await page.evaluate(() => document.getElementById('talkbox').value === '');
  check('TALK-CORE-03: SEND in Core mode posts to /api/car/core-command with active_panel and clears box',
        coreCmdPayloads.length === 1 && coreCmdPayloads[0].text === 'Why is Proxmox yellow?'
        && coreCmdPayloads[0].active_panel === 'Proxmox' && boxCleared && sendPrepareCount === 0);

  carMode = {};
  // Flipping back to panes auto-switches Talk right back to SEND -> Shepr
  await page.evaluate(() => {
    window.shepr.S.talkFlash = ''; window.shepr.S.talkFlashUntil = 0;
    window.shepr.S.q.car = Object.assign({}, window.shepr.S.q.car, {
      screen: 'panes', screen_label: null, core_view: null, pane: 'w1:p1', label: 'Shepr',
    });
    window.shepr.paintMain();
  });
  const backUi = await page.evaluate(() => ({
    send: document.getElementById('talksend')?.textContent || '',
    hasCoreClass: document.getElementById('talksend')?.classList.contains('core'),
    prevHidden: document.getElementById('talkprev')?.hidden,
  }));
  check('TALK-CORE-04: flipping back to panes auto-restores SEND -> Shepr and stepper controls',
        backUi.send.includes('SEND → Shepr') && !backUi.hasCoreClass && !backUi.prevHidden);

  carMode = {status:'blocked',needs_input:true,question:'Which version?'};
  await page.setViewportSize({width:320,height:315});
  await page.evaluate(() => window.shepr.pollCarStatus());
  await page.fill('#talkbox','Still writing');
  await page.click('#talkQuestion');
  check('Answer opens the right session without sending the Talk draft',sendPrepareCount===0 &&
    await page.evaluate(()=>window.shepr.S.cur?.pane==='w1:p1' && window.shepr.S.cur.host==='hub' &&
      window.shepr.S.talkDraft==='Still writing'));
  // Clean up test draft & routes
  await page.evaluate(() => { window.shepr.S.talkDraft = ''; document.getElementById('talkbox').value = ''; });
  await page.unroute('**/api/car/core-command');
  await page.unroute('**/api/car/select');
  await page.unroute('**/api/car/status');
  await page.unroute('**/api/send/prepare');

  check('zero pageerrors across entire v57 suite', errs.length === 0);
} catch (e) {
  errs.push('uncaught: ' + (e && e.stack ? e.stack : String(e)));
  check('suite completed without error', false);
} finally {
  await finish(browser);
}
