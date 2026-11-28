// v56, in a real browser: the Wake and Existing folder pickers offer Antigravity beside Claude and Codex, the rows still fit a phone,
// and Resume is only offered where it can work. The host's answers are faked in the page (api/asleep, api/folders), so no herdr
// and no agent is needed. Starts its OWN server on port 8749 with an empty HOME.   node tests/agy_ui.mjs [outdir]
import { createRequire } from 'module';
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
const pw = [process.env.PW_PATH, (process.env.HOME || '') + '/.local/share/mise/installs/npm-playwright/latest/node_modules/', '/usr/local/lib/node_modules/', '/usr/lib/node_modules/']
  .filter(Boolean).map((d) => { try { return createRequire(d)('playwright'); } catch { return null; } }).find(Boolean);
if (!pw) { console.error('playwright not found: npm i -g playwright, or set PW_PATH to its node_modules directory'); process.exit(1); }
const { chromium, devices } = pw;

const PORT = 8749, BASE = `http://localhost:${PORT}`;
const here = new URL('.', import.meta.url).pathname;
const SERVER = path.join(here, '..', 'server.py');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'shepr-agy-ui-'));
const OUT = process.argv[2] || path.join(TMP, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const STATE = path.join(TMP, 'state');
fs.mkdirSync(STATE, { mode: 0o700 });
const ENV = { ...process.env, SHEPR_STATE: STATE, SHEPR_URL: BASE, SHEPR_LOCAL_ONLY: '1',
              SHEPR_LABEL: 'hub', SHEPR_POLL: '3', SHEPR_WATCH: '0', HOME: TMP, CLAUDE_HOME: path.join(TMP, 'nope'), SHEPR_AUTOADD: '', SHEPR_SCAN_NETS: '',
              HERDR_SOCKET_PATH: path.join(TMP, 'no-herdr.sock') };
const srv = spawn('python3', [SERVER, String(PORT)], { env: ENV, stdio: ['ignore', 'ignore', 'pipe'] });
let srvErr = ''; srv.stderr.on('data', (d) => { srvErr += d; });
const ok = [];
const check = (name, cond) => { ok.push([name, !!cond]); console.log((cond ? 'PASS ' : 'FAIL ') + name); };
const finish = async (browser) => {
  if (browser) await browser.close().catch(() => {});
  srv.kill();
  if (!process.argv[2]) fs.rmSync(TMP, { recursive: true, force: true });
  const failed = ok.filter((x) => !x[1]);
  console.log(failed.length ? `\n${failed.length} FAILED` : '\nALL PASSED');
  process.exit(failed.length ? 1 : 0);
};
for (let i = 0; ; i++) {
  try { if ((await fetch(BASE + '/ping')).ok) break; } catch { /* not up yet */ }
  if (i > 60) { console.log('server did not start:\n' + srvErr); await finish(); }
  await new Promise((r) => setTimeout(r, 250));
}
const now = Date.now() / 1000;
const ASLEEP = { items: [
  { host: 'hub', pane: 'w1:p1', label: 'infomarchy.2.0', cwd: '/home/u/Projects/infomarchy.2.0', claude: now - 7200, codex: null, agy: now - 300, last: now - 300 },
  { host: 'hub', pane: 'w2:p1', label: 'subwave', cwd: '/home/u/Projects/subwave', claude: now - 86400, codex: now - 90000, agy: null, last: now - 86400 },
  { host: 'vic', pane: 'w3:p1', label: 'a-project-with-a-rather-long-name-on-another-host', cwd: '/home/u/Projects/a-project-with-a-rather-long-name-on-another-host', claude: null, codex: null, agy: null, last: null },
], errors: [], at: now };
const FOLDERS = { base: '~/Projects', total: 2, open: 3, at: now, items: [
  { dir: 'gamma', git: true, claude: null, codex: null, agy: now - 600, last: now - 600 },
  { dir: 'delta-is-a-long-folder-name-too', git: false, claude: now - 4000, codex: null, agy: null, last: now - 4000 },
] };

let browser = null;
try {
  browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ ...devices['iPhone 13'], serviceWorkers: 'block' });
  await ctx.addInitScript(() => { try { localStorage.setItem('shepr.splash', String(Date.now())); } catch (e) { /* ignore */ } });
  const page = await ctx.newPage();
  await page.route('**/api/asleep*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ASLEEP) }));
  await page.route('**/api/folders*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(FOLDERS) }));
  await page.goto(BASE + '/');
  const code = JSON.parse(execFileSync('python3', [SERVER, 'pair', '--no-wait', '--json'], { env: ENV, encoding: 'utf8' })).code;
  await page.waitForSelector('#pair:not([hidden])', { timeout: 15000 });
  await page.click('#pcode'); await page.fill('#pcodein', code.toLowerCase().replace(/-/g, '')); await page.fill('#pname', 'Test iPhone'); await page.click('#pgo');
  await page.waitForSelector('#pdone:not([hidden])', { timeout: 15000 });
  await page.waitForFunction(() => window.shepr.S.q && window.shepr.S.hello, null, { timeout: 30000 });
  await page.waitForSelector('#splash', { state: 'detached', timeout: 12000 }).catch(() => {});
  for (const [dev, w, h] of [['iPhone 13', 390, 664], ['iPhone SE', 375, 553]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.evaluate(() => { localStorage.setItem('shepr.wakemode', 'continue'); localStorage.setItem('shepr.openmode', 'continue'); localStorage.setItem('shepr.newtab', 'existing'); });
    const rows = async () => page.$$eval('#sheet .hrow', (rs) => rs.map((r) => ({
      sub: r.querySelector('.sub').textContent, btns: [...r.querySelectorAll('button')].map((b) => [b.textContent, b.disabled]),
      fits: r.scrollWidth <= r.clientWidth + 1 && r.getBoundingClientRect().right <= innerWidth + 1 })));
    const sheetFits = async () => page.evaluate(() => { const s = document.querySelector('#sheet'); return s.scrollWidth <= s.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth; });

    await page.evaluate(() => window.shepr.openAsleep());
    await page.waitForSelector('#sheet .hrow');
    let r = await rows();
    check(`${dev}: wake offers Claude, Codex and Antigravity on every project`, r.length === 3 && r.every((x) => x.btns.map((b) => b[0]).join() === 'Claude,Codex,Antigravity'));
    check(`${dev}: wake says when Antigravity last ran`, /Antigravity 5 minutes ago/.test(r[0].sub));
    check(`${dev}: resume: Antigravity enabled where it ran here, off where it did not`, r[0].btns[2][1] === false && r[1].btns[2][1] === true);
    check(`${dev}: resume: Antigravity off on another host (its conversations are read on this host only)`, r[2].btns[2][1] === true && r[2].btns[0][1] === false);
    check(`${dev}: every wake row fits ${w}px, no sideways scroll`, r.every((x) => x.fits) && await sheetFits());
    await page.screenshot({ path: `${OUT}/agy-wake-${w}.png` });
    await page.click('#sheet .seg button:nth-child(2)');   // Fresh session
    r = await rows();
    check(`${dev}: fresh: every Antigravity button is enabled`, r.every((x) => x.btns[2][1] === false));
    await page.evaluate(() => document.querySelector('#sheet .btns button').click());   // Close

    await page.evaluate(() => window.shepr.openNewProject());
    await page.click('#np-tabs button[data-tab="existing"]');
    await page.waitForSelector('#sheet .hrow');
    await page.click('#sheet .seg:not(#np-tabs) button:first-child');   // Resume last
    r = await rows();
    check(`${dev}: existing folder offers Antigravity too, enabled for resume only where it ran`,
          r.length === 2 && r[0].btns.map((b) => b[0]).join() === 'Claude,Codex,Antigravity' && r[0].btns[2][1] === false && r[1].btns[2][1] === true);
    check(`${dev}: every folder row fits ${w}px`, r.every((x) => x.fits) && await sheetFits());
    await page.screenshot({ path: `${OUT}/agy-folders-${w}.png` });
    await page.evaluate(() => document.querySelector('#sheet .btns button').click());
  }
} catch (e) {
  check('no exception: ' + e.message, false);
}
await finish(browser);
