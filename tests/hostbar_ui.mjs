// v54, in a real browser: the top host bar lists only hosts that are answering and not hidden; an x on the picked chip hides one (kept on the
// phone, never sent to the host); the Hosts tab still lists every host, hidden and offline ones too, with Show/Hide. Starts its OWN server on
// port 8747 with an empty herdr socket, so no real machine and no real agent is asked.   node tests/hostbar_ui.mjs
import { createRequire } from 'module';
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
const pw = [process.env.PW_PATH, (process.env.HOME || '') + '/.local/share/mise/installs/npm-playwright/latest/node_modules/', '/usr/local/lib/node_modules/', '/usr/lib/node_modules/']
  .filter(Boolean).map((d) => { try { return createRequire(d)('playwright'); } catch { return null; } }).find(Boolean);
if (!pw) { console.error('playwright not found: npm i -g playwright, or set PW_PATH to its node_modules directory'); process.exit(1); }
const { chromium, devices } = pw;

const PORT = 8747, BASE = `http://localhost:${PORT}`;
const here = new URL('.', import.meta.url).pathname;
const SERVER = path.join(here, '..', 'server.py');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'shepr-hostbar-ui-'));
const STATE = path.join(TMP, 'state');
fs.mkdirSync(STATE, { mode: 0o700 });
const ENV = { ...process.env, SHEPR_STATE: STATE, SHEPR_URL: BASE, SHEPR_LOCAL_ONLY: '1',
              SHEPR_LABEL: 'hub', SHEPR_POLL: '3', SHEPR_WATCH: '0', SHEPR_USAGE: '0', SHEPR_AUTOADD: '', SHEPR_SCAN_NETS: '',
              HERDR_SOCKET_PATH: path.join(TMP, 'no-herdr.sock') };
const srv = spawn('python3', [SERVER, String(PORT)], { env: ENV, stdio: ['ignore', 'ignore', 'pipe'] });
let srvErr = ''; srv.stderr.on('data', (d) => { srvErr += d; });
const ok = []; const errs = [];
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
  try { if ((await fetch(BASE + '/ping')).ok) break; } catch { /* not up yet */ }
  if (i > 60) { console.log('server did not start:\n' + srvErr); await finish(); }
  await new Promise((r) => setTimeout(r, 250));
}

const code = JSON.parse(execFileSync('python3', [SERVER, 'pair', '--no-wait', '--json'], { env: ENV, encoding: 'utf8' })).code;
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const ctx = await browser.newContext({ ...devices['iPhone 14'], serviceWorkers: 'block' });
await ctx.addInitScript(() => { try { localStorage.setItem('shepr.splash', String(Date.now())); } catch (e) { /* ignore */ } });
const page = await ctx.newPage();
page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
await page.goto(BASE + '/');
await page.waitForSelector('#pair:not([hidden])', { timeout: 15000 });
await page.click('#pcode'); await page.fill('#pcodein', code.toLowerCase().replace(/-/g, '')); await page.fill('#pname', 'Test iPhone'); await page.click('#pgo');
await page.waitForSelector('#pdone:not([hidden])', { timeout: 15000 });


await page.waitForFunction(() => window.shepr.S.q && window.shepr.S.hello, null, { timeout: 30000 });
await page.waitForSelector('#splash', { state: 'detached', timeout: 12000 }).catch(() => {});
await page.evaluate(() => { window.shepr.prefs.set('refresh', 'manual'); localStorage.removeItem('shepr.hiddenhosts'); });   // the poll must not repaint under the checks

const posts = []; page.on('request', (r) => { if (r.method() === 'POST') posts.push(r.url()); });
const H = (id, status, extra) => Object.assign({ id, kind: 'remote', status, counts: {}, asleep: 0, enabled: status !== 'disabled' }, extra || {});
const GUS = { id: 'gus', kind: 'local', status: 'ok', counts: {}, asleep: 0, enabled: true };
const READ = () => ({ hidden: document.getElementById('hostbar').hidden, chips: [...document.querySelectorAll('#hostbar .chip')].map((c) => c.dataset.host || 'ALL'),
  on: [...document.querySelectorAll('#hostbar .chip.on')].map((c) => c.dataset.host || 'ALL'), xs: [...document.querySelectorAll('#hostbar .chip s.hx')].map((x) => x.parentNode.dataset.host),
  bad: document.querySelectorAll('#hostbar .chip.bad').length, text: document.getElementById('hostbar').textContent, host: window.shepr.S.host, store: localStorage.getItem('shepr.hiddenhosts') });
const bar = () => page.evaluate(READ);
const setBar = async (list, host = null) => { await page.evaluate(([list, host]) => { const S = window.shepr; S.S.q.hosts.splice(0, S.S.q.hosts.length, ...list); S.S.tab = 'waiting'; S.S.host = host; S.paintHostbar(); }, [list, host]); return bar(); };
const click = (sel, n = 1, gap = 90) => page.evaluate(({ sel, n, gap }) => new Promise((res) => {
  const node = document.querySelector(sel), r = node.getBoundingClientRect();
  const o = { bubbles: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0 };
  let i = 0; const go = () => { node.dispatchEvent(new PointerEvent('pointerdown', o)); node.dispatchEvent(new PointerEvent('pointerup', o)); if (++i < n) setTimeout(go, gap); else res(); }; go(); }), { sel, n, gap });
const hold = (sel, ms) => page.evaluate(({ sel, ms }) => new Promise((res) => {
  const node = document.querySelector(sel), r = node.getBoundingClientRect();
  const o = { bubbles: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0 };
  node.dispatchEvent(new PointerEvent('pointerdown', o)); setTimeout(() => { node.dispatchEvent(new PointerEvent('pointerup', o)); res(); }, ms); }), { sel, ms });
const tabOf = () => page.evaluate(() => window.shepr.S.tab);
const OUTD = path.join(os.tmpdir(), 'shepr-hostbar-shots'); fs.mkdirSync(OUTD, { recursive: true });

// ---- only hosts that are answering and not hidden are in the bar
let b = await setBar([GUS, H('vic', 'ok'), H('lab', 'down'), H('old', 'disabled')]);
console.log('   bar:', JSON.stringify(b));
check('a host that is down and a host that is switched off are NOT in the top bar', JSON.stringify(b.chips) === JSON.stringify(['ALL', 'gus', 'vic']) && b.bad === 0);
check('no "down" or "off" chip text, and no x on any chip until one is picked', !/down|off/.test(b.text) && b.xs.length === 0 && b.hidden === false);
await page.screenshot({ path: path.join(OUTD, 'bar-online-only.png') });
b = await setBar([GUS, H('vic', 'ok'), H('lab', 'down')], 'lab'); const keptHost = await page.evaluate(() => localStorage.getItem('shepr.host'));
check('a filter left on a host that is not in the bar is cleared, here and in storage (no stale filter)', b.host === null && JSON.parse(keptHost) === null);
b = await setBar([GUS, H('vic', 'ok'), H('lab', 'ok'), H('old', 'disabled')]);
check('a host that comes back online reappears on the next paint', JSON.stringify(b.chips) === JSON.stringify(['ALL', 'gus', 'vic', 'lab']));

// ---- tap, double-tap and hold keep their meanings
await click('#hostbar .chip[data-host="vic"]'); b = await bar();
check('tap on a chip still filters to that host and lights it', b.host === 'vic' && JSON.stringify(b.on) === JSON.stringify(['vic']));
check('the picked chip, and only it, carries the x', JSON.stringify(b.xs) === JSON.stringify(['vic']));
await page.screenshot({ path: path.join(OUTD, 'bar-x-on-picked.png') });
await click('#hostbar .chip[data-host="vic"]', 2, 90); b = await bar();
check('double-tap still clears the filter (and the x goes with it)', b.host === null && b.xs.length === 0);
await click('#hostbar .chip[data-host="vic"]'); await click('#hostbar .chip[data-host="vic"]'); b = await bar();
check('a second tap on the picked chip still un-picks it', b.host === null);
await hold('#hostbar .chip[data-host="vic"]', 700); b = await bar();
check('hold still means Waiting + only this host', b.host === 'vic' && (await tabOf()) === 'waiting');

// ---- the x takes it off the bar, on this phone only
const before = posts.length;
await click('#hostbar .chip[data-host="vic"] s.hx'); b = await bar();
check('the x takes the host off the bar, clears the filter and remembers it on the phone', !b.chips.includes('vic') && b.host === null && JSON.parse(b.store).includes('vic'));
check('hiding is a display choice only: nothing was sent to the host (no prepare, no host_disable)', posts.length === before);
await page.screenshot({ path: path.join(OUTD, 'bar-after-hide.png') });

// ---- the Hosts tab still lists every host and the scan's peers; the hidden one says so and has Show
const saved = [GUS, H('vic', 'ok'), H('lab', 'down', { error: 'no route' }), H('old', 'disabled')];
const rowsNow = () => page.evaluate(([hs]) => { const S = window.shepr; S.S.hosts = { saved: hs, scan: { running: false, at: Date.now() / 1000, peers: [{ name: 'newpeer', os: 'linux', ip: '100.64.0.9', state: 'ready', detail: 'herdr is running' }] }, writes: true, hub: 'gus', enroll: null };
  S.S.tab = 'hosts'; S.paintMain(); S.paintHostbar();
  return [...document.querySelectorAll('#main .hrow')].map((r) => ({ id: r.dataset.host || null, text: r.textContent, btns: [...r.querySelectorAll('button')].map((x) => x.textContent), hidden: r.classList.contains('hidden-host') })); }, [saved]);
let rs = await rowsNow(); const row = (id) => rs.find((r) => r.id === id);
console.log('   hosts tab:', JSON.stringify(rs.map((r) => [r.id, r.hidden, r.btns])));
check('the Hosts tab still lists every host: online, hidden, offline and switched off', ['gus', 'vic', 'lab', 'old'].every((id) => !!row(id)));
check('...and the scan\'s not-yet-added peer, with its Add button', rs.some((r) => /newpeer/.test(r.text) && r.btns.includes('Add')));
check('the hidden host is marked HIDDEN with a Show button; the others offer Hide', !!row('vic') && row('vic').hidden && /vic · hidden from bar/.test(row('vic').text) && row('vic').btns.includes('Show')
  && ['gus', 'lab', 'old'].every((id) => !row(id).hidden && row(id).btns.includes('Hide')));
check('offline and off hosts are still described there: down with the reason, and switched off', /no route/.test(row('lab').text) && /switched off/.test(row('old').text));
check('Turn on / Turn off is still there for a remote host, next to Hide', row('old').btns.includes('Turn on') && row('vic').btns.includes('Show'));
await page.screenshot({ path: path.join(OUTD, 'hosts-tab.png') });

// ---- the hide survives a reload
await page.reload(); await page.waitForFunction(() => window.shepr && window.shepr.S.q, null, { timeout: 20000 });
await page.evaluate(() => window.shepr.prefs.set('refresh', 'manual'));
b = await setBar([GUS, H('vic', 'ok'), H('lab', 'ok')]);
check('the hide survives a reload: vic stays off the bar while online, lab is on it', !b.chips.includes('vic') && b.chips.includes('lab') && JSON.parse(b.store).includes('vic'));

// ---- Show brings it back
rs = await rowsNow();
await page.evaluate(() => { document.querySelector('#main .hrow[data-host="vic"] button.hidebtn').click(); });
const afterShow = await page.evaluate(() => ({ store: localStorage.getItem('shepr.hiddenhosts'), marked: !!document.querySelector('#main .hrow[data-host="vic"].hidden-host') }));
check('Show on the Hosts tab un-hides it: the row loses its mark and the phone forgets the hide', JSON.parse(afterShow.store).length === 0 && !afterShow.marked);
b = await setBar([GUS, H('vic', 'ok'), H('lab', 'ok')]);
check('...and it is back on the bar', b.chips.includes('vic'));
rs = await rowsNow();
await page.evaluate(() => { document.querySelector('#main .hrow[data-host="lab"] button.hidebtn').click(); });
check('Hide on the Hosts tab hides a host too', JSON.parse(await page.evaluate(() => localStorage.getItem('shepr.hiddenhosts'))).includes('lab'));
await page.evaluate(() => localStorage.removeItem('shepr.hiddenhosts'));

// ---- the bar is not drawn when it would only be noise; the "ONLY X IS SHOWN" notice still works with a visible chip
b = await setBar([GUS, H('vic', 'down')]);
check('one answering host left (the other down): no bar at all', b.hidden === true);
await page.evaluate(() => localStorage.setItem('shepr.hiddenhosts', JSON.stringify(['vic']))); b = await setBar([GUS, H('vic', 'ok')]);
check('two online hosts but one hidden: no bar', b.hidden === true);
await page.evaluate(() => localStorage.removeItem('shepr.hiddenhosts')); b = await setBar([GUS, H('vic', 'ok')]);
check('two online hosts, none hidden: the bar is there with All hosts + both', b.hidden === false && b.chips.length === 3);
const strip = await page.evaluate(() => { const S = window.shepr; S.S.q.agents.splice(0, S.S.q.agents.length, { host: 'vic', pane: 'w1:p1', status: 'blocked', wlabel: 'vic-session', seq: 1, agent: 'claude', cwd: '/x' }, { host: 'gus', pane: 'w2:p1', status: 'blocked', wlabel: 'gus-session', seq: 1, agent: 'claude', cwd: '/y' });
  S.S.host = 'gus'; S.S.tab = 'waiting'; S.paintMain(); const s = document.getElementById('filterstrip'); return s ? s.textContent : null; });
check('a visible chip that hides waiting sessions still says "ONLY GUS IS SHOWN, 1 more needs you on vic"', !!strip && /ONLY GUS IS SHOWN/.test(strip) && /1 more needs you on vic/.test(strip));

// VIPs are per workspace, even when a sibling tab needs attention or only a shell remains.
const beforeVIP = posts.length;
await page.waitForSelector('#gtoast', { state: 'hidden' });
await page.waitForSelector('#splash', { state: 'detached' });
await setBar([{ ...GUS, asleep: 2, asleep_vips: [{ workspace_id: 'w4', label: 'Archive' }] }, H('desk', 'ok')]);
await page.evaluate(() => {
  const { S, safeRender } = window.shepr;
  S.q.agents = [
    { host: 'desk', pane: 'w1:p1', wlabel: 'Release', status: 'blocked', title: 'Review the plan' },
    { host: 'gus', pane: 'w1:p1', wlabel: 'Zulu', pinned: true, status: 'working', title: 'Building' },
    { host: 'gus', pane: 'w2:p1', wlabel: 'alpha', pinned: true, status: 'idle', tabs: [
      { pane: 'w2:p1', status: 'idle', label: 'Shell' }, { pane: 'w2:p2', status: 'blocked', label: 'Review' }] },
    { host: 'desk', pane: 'w3:p1', wlabel: 'Design 10', status: 'done', pinned: true, title: 'Ready to review' },
    { host: 'desk', pane: 'w5:p1', wlabel: 'Design 2', status: 'idle', pinned: true, title: 'Ready' },
    { host: 'desk', pane: 'w6:p1', wlabel: 'Roadmap', status: 'idle', pinned: true, title: 'Ready' },
  ];
  S.q.writes = true;
  document.querySelector('#main').scrollTop = 0;
  safeRender();
});
const vipKeys = () => page.$$eval('#vips .item', rows => rows.map(r => r.dataset.key || 'asleep'));
check('VIPs above ordinary items with input, working, unread, idle, then shell',
  (await vipKeys()).join() === 'gus|w2:p2,gus|w1:p1,desk|w3:p1,desk|w5:p1,desk|w6:p1,asleep' &&
  await page.evaluate(() => document.querySelector('#main .item').dataset.key === 'gus|w2:p2' &&
    document.querySelectorAll('#main .item').length === 7 && document.querySelector('#main > .item').dataset.key === 'desk|w1:p1'));
for (const [width, height] of [[390, 844], [320, 568], [1600, 1000], [1920, 1080]]) {
  await page.setViewportSize({ width, height });
  await page.waitForTimeout(150);
  check('VIP list scrolls in place and fits at ' + width, await page.evaluate(() => {
    const list = document.getElementById('vips');
    list.scrollTop = 60;
    window.shepr.paintMain();
    const fresh = document.getElementById('vips');
    const fits = n => n.scrollWidth <= n.clientWidth && n.getBoundingClientRect().right <= innerWidth;
    return fresh.scrollTop > 0 && [fresh, document.body, document.getElementById('main'), document.querySelector('.vip-heading')].every(fits)
      && document.documentElement.scrollHeight <= innerHeight && document.querySelector('.tabs').getBoundingClientRect().bottom <= innerHeight + 1;
  }));
  await page.evaluate(() => { document.getElementById('vips').scrollTop = 0; });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(OUTD, 'vip-' + width + '.png'), scale: 'css' });
}
await page.setViewportSize({ width: 390, height: 844 });
await hold('.tab[data-view="waiting"]', 700);
await page.fill('#sheet .search', 'vip');
check('Go To finds all VIPs, including the shell, with no other projects',
  await page.locator('#sheet .item').count() === 6 && await page.locator('#sheet .item.asleep').count() === 1);
await page.click('#sheet .btns button');
await click('#hostbar .chip[data-host="gus"]');
check('host filter includes sleeping VIPs and a waiting tab once', (await vipKeys()).join() === 'gus|w2:p2,gus|w1:p1,asleep' &&
  await page.textContent('#count') === '2' && await page.locator('#main .empty').count() === 0);
await page.route('**/api/asleep', route => route.fulfill({ json: { items: [
  { host: 'desk', workspace_id: 'w4', pane: 'w4:p1', label: 'Archive', cwd: '/other' },
  { host: 'gus', workspace_id: 'w4', pane: 'w4:p2', label: 'Archive', cwd: '/right', pinned: true },
  { host: 'gus', workspace_id: 'w8', pane: 'w8:p1', label: 'Archive', cwd: '/duplicate' },
] } }));
await page.click('#vips .asleep button');
await page.waitForSelector('#sheet .wake');
check('Wake rechecks the exact host and workspace, without sending', await page.locator('#sheet .wake').count() === 1 &&
  (await page.textContent('#sheet .wake')).includes('/right') && posts.length === beforeVIP);
await page.click('#sheet .btns button');
const vipQueue = await page.evaluate(() => window.shepr.S.q);
await page.route('**/api/queue*', r => r.fulfill({ json: vipQueue }));
await page.route('**/api/pane*', r => {
  const uri = new URL(r.request().url()), pane = uri.searchParams.get('pane');
  return r.fulfill({ json: { agent: { host: uri.searchParams.get('host'), pane, status: 'working', agent: 'claude' },
    text: pane, menu: null } });
});
await page.route('**/api/history*', r => r.fulfill({ json: { source: 'pane', text: '' } }));
await page.click('.vip-heading button:first-of-type');
await page.waitForSelector('#detail:not([hidden])');
check('VIP waiting shortcut opens the blocked sibling tab',
  await page.evaluate(() => window.shepr.S.cur.host === 'gus' && window.shepr.S.cur.pane === 'w2:p2'));
await page.click('#dnext');
check('next VIP follows visible order and skips the shell',
  await page.evaluate(() => window.shepr.S.cur.host === 'gus' && window.shepr.S.cur.pane === 'w1:p1'));
await Promise.all([page.waitForResponse('**/api/queue*'), page.click('#dback')]);
await page.waitForFunction(() => !document.getElementById('mini').classList.contains('busy'));
await page.evaluate(() => {
  const { S, paintMain } = window.shepr;
  S.q.writes = false; paintMain();
});
check('read-only VIP has no Wake control', await page.locator('#vips .asleep button').count() === 0);
await page.evaluate(() => {
  const { S, paintMain } = window.shepr;
  S.q.hosts[0].asleep_vips = []; S.q.agents.forEach(a => { a.pinned = false; });
  S.q.writes = true; paintMain();
});
check('unpin restores ordinary sections with no empty VIP header', await page.locator('#vips, .vip-heading').count() === 0 &&
  await page.locator('#main .item').count() === 2);

// Unsorted on purpose. Reading, repinning and changing tabs must all use the same
// per-project decision. Event sequences from different hosts are incomparable.
const ordered = await page.evaluate(() => {
  const { S, safeRender, seenStore } = window.shepr;
  S.host = null;
  S.q.hosts[0].asleep_projects = [{ workspace_id: 'w20', label: 'Shell 2' }];
  const agent = (id, wlabel, status, extra = {}) =>
    ({ host: 'gus', pane: 'w' + id + ':p1', wlabel, status, seq: id, title: wlabel, ...extra });
  S.q.agents = [
    agent(1, 'Zulu', 'working', { quiet_s: 2000 }),
    agent(2, 'Newer', 'done', { since: 90 }),
    agent(3, 'Shell 10', 'idle', { ssh: true }),
    agent(4, 'Map 10', 'done', { completion_seq: 44 }),
    agent(5, 'Map 2', 'idle', { host: 'desk' }),
    agent(6, 'alpha', 'idle', { tabs: [
      { pane: 'w6:p1', status: 'idle', label: 'Main' },
      { pane: 'w6:p2', status: 'done', seq: 42, completion_seq: 20, since: 80, label: 'Result' },
      { pane: 'w6:p3', status: 'working', label: 'Build' },
      { pane: 'w6:p4', status: 'done', seq: 43, completion_seq: 30, since: 80, label: 'Result two' }] }),
    agent(7, 'Apple', 'blocked', { since: 60, seq: 1 }),
    agent(8, 'Zoo', 'blocked', { since: 70, tabs: [
      { pane: 'w8:p1', status: 'blocked', since: 70, seq: 8, label: 'Main' },
      { pane: 'w8:p2', status: 'blocked', since: 40, seq: 15, label: 'Older' }] }),
    agent(9, 'Zebra', 'blocked', { since: 60, seq: 999, host: 'desk' }),
    agent(10, 'Oldest', 'done', { since: 10, ssh: true }),
  ];
  seenStore.mark('gus|w4:p1', 44);
  const order = () => {
    safeRender();
    return [...document.querySelectorAll('#main .item')].map(n => n.dataset.key || 'shell').join();
  };
  const ordinary = order();
  for (const a of S.q.agents) a.pinned = true;
  const h = S.q.hosts[0];
  h.asleep_vips = h.asleep_projects; h.asleep_projects = [];
  const vip = order();
  const build = S.q.agents.find(a => a.pane === 'w6:p1');
  build.tabs[2].status = 'idle';
  const stopped = order();
  seenStore.mark('gus|w6:p2', 20);
  const viewed = order();
  seenStore.mark('gus|w6:p4', 30);
  const both = order();
  build.tabs[1].completion_seq = 50;
  const fresh = order();
  return { ordinary, vip, stopped, viewed, both, fresh };
});
const expected = 'gus|w8:p2,desk|w9:p1,gus|w7:p1,gus|w6:p3,gus|w1:p1,gus|w10:p1,gus|w2:p1,desk|w5:p1,gus|w4:p1,shell,gus|w3:p1';
check('ordinary rows use oldest request, working A-Z, oldest new, viewed + idle A-Z, shell + SSH A-Z', ordered.ordinary === expected);
check('repinning preserves identical order and completion history', ordered.vip === expected);
check('working sibling leaves results unread, using completion sequence to break a tie',
  ordered.stopped.includes('gus|w10:p1,gus|w6:p2,gus|w2:p1'));
check('reading one result leaves the sibling new', ordered.viewed.includes('gus|w10:p1,gus|w6:p4,gus|w2:p1'));
check('reading both restores name order until a new completion',
  ordered.both.includes('gus|w2:p1,gus|w6:p2,desk|w5:p1') && ordered.fresh === ordered.stopped);
await hold('.tab[data-view="waiting"]', 700);
check('Go To shares the project order, including SSH and shell rows',
  await page.$$eval('#sheet .item', rows => rows.map(r => r.dataset.key || 'shell').join()) === ordered.fresh);
await page.route('**/api/pane*', r => {
  const pane = new URL(r.request().url()).searchParams.get('pane');
  return r.fulfill({ json: { agent: { host: 'gus', pane, status: 'done', agent: 'claude',
    seq: pane === 'w10:p1' ? 10 : 42, completion_seq: pane === 'w10:p1' ? 10 : 50 }, text: pane, menu: null } });
});
await page.click('#sheet .item[data-key="gus|w10:p1"]');
await page.waitForFunction(() => window.shepr.seenStore.all()['gus|w10:p1']?.seq === 10);
await page.click('#dnext');
check('reading an SSH result does not skip the next unread project when the first moves to viewed',
  await page.evaluate(() => window.shepr.S.cur?.pane === 'w6:p2'));
await page.waitForFunction(() => window.shepr.seenStore.all()['gus|w6:p2']?.seq === 50);
check('the tab opened from Go To records only its own completion sequence',
  await page.evaluate(() => window.shepr.seenStore.all()['gus|w6:p4']?.seq === 30));
await Promise.all([page.waitForResponse('**/api/queue*'), page.click('#dback')]);
await page.waitForFunction(() => !document.getElementById('mini').classList.contains('busy'));

// ---- a host name is data, never markup (Law 12)
b = await setBar([GUS, H('<i id=pwn2>x</i>', 'ok')], '<i id=pwn2>x</i>');
await page.evaluate(() => { const S = window.shepr; S.S.hosts = { saved: [{ id: '<i id=pwn2>x</i>', kind: 'remote', status: 'ok', counts: {}, enabled: true }], scan: { running: false, peers: [] }, writes: true, hub: 'gus' }; });
check('a host name with markup is text in the bar, with its x, never markup', await page.evaluate(() => !document.getElementById('pwn2') && [...document.querySelectorAll('#hostbar .chip')].some((c) => c.textContent.includes('<i id=pwn2>')) && !!document.querySelector('#hostbar .chip.on s.hx')));
rs = await rowsNow().catch(() => []);
check('...and in the Hosts tab', await page.evaluate(() => { window.shepr.S.tab = 'hosts'; window.shepr.paintMain(); return !document.getElementById('pwn2'); }));
check('and nothing came out of the server to say it broke, nor out of the page', !/Traceback/.test(srvErr) && errs.length === 0);
await finish(browser);
